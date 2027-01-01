import { createHmac, randomBytes } from "node:crypto"
import {
	link,
	mkdir,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises"
import path from "node:path"
import { scrubSecrets, stripPrivate } from "./scrub.js"

const SENTINEL = ".sentinel.json"
const KEY = ".key"

// Proactive-recall injections land in transcripts; importing them back would
// let injected chunks boost their own future ranking (spec M5: no
// re-import feedback loop). An unclosed block strips to the end of the
// turn — safer to drop too much than to re-index injected memory.
// Case-sensitive on purpose: Munin only ever emits exact lowercase tags, and
// escapeWrapperTags neutralizes any cased variant before it can reach a block.
export function stripInjectedBlocks(text) {
	return text
		.replaceAll(/<recalled-background source="munin">[\s\S]*?(<\/recalled-background>|$)/g, "")
		.trim()
}

// Converts one Claude Code session transcript (JSONL) into dated markdown.
// Only user text and assistant text blocks survive: thinking, tool calls,
// tool results, images, sidechain (subagent) and meta lines are dropped
// before scrubbing, so pasted keys in terminal output never reach the
// pipeline. Every turn is prefixed with its date so sub-chunk windows
// keep an honest inline date (recency must not come from import mtime).
export function transcriptToMarkdown(jsonlText, { name }) {
	const turns = []
	let sessionDate = null
	for (const raw of jsonlText.split("\n")) {
		if (!raw.trim()) continue
		let entry
		try {
			entry = JSON.parse(raw)
		} catch {
			continue
		}
		if (entry?.type !== "user" && entry?.type !== "assistant") continue
		if (entry.isSidechain === true || entry.isMeta === true) continue
		// Without the NULs of pasted UTF-16, so tags and secrets are recognized.
		const content = extractText(entry.message?.content).replaceAll("\0", "")
		const text = stripPrivate(stripInjectedBlocks(content)).trim()
		if (!text) continue
		const date = String(entry.timestamp ?? "").slice(0, 10) || null
		if (sessionDate === null && date) sessionDate = date
		const speaker = entry.type === "user" ? "User" : "Claude"
		// Escape markdown headings inside turns: a quoted "# title" must not
		// become a real chunk heading downstream (it would strand the window
		// under a fake heading with no inline date).
		const safe = scrubSecrets(text).replaceAll(/^(#{1,4}\s)/gm, "\\$1")
		turns.push(`${date ? `${date} — ` : ""}**${speaker}:** ${safe}`)
	}
	if (turns.length === 0) return null
	const heading = `# Session ${name}${sessionDate ? ` — ${sessionDate}` : ""}`
	return `${heading}\n\n${turns.join("\n\n")}\n`
}

// One transcript always gets the same name, however the sources are ordered.
// The first part stands for the folder's path, which can hold the username. The
// key keeps anyone who sees the name from testing a guess against it.
export function importedName(filePath, key) {
	const folder = path.dirname(filePath).replaceAll("\\", "/")
	const mark = createHmac("sha256", key).update(folder).digest("hex").slice(0, 8)
	return `${mark}--${path.basename(filePath)}.md`
}

// One-time-with-resume import: unchanged files (per the sentinel) are
// skipped; the sentinel is rewritten only after a fully successful run,
// so a crashed import redoes its work instead of half-counting it.
// Imported files are never deleted, since one can be the only copy left.
export async function runImport(config) {
	if (config.importSources.length === 0) {
		throw new Error(
			'no import sources configured — add "importSources" to munin.config.json (import is opt-in)'
		)
	}
	await mkdir(config.importedDir, { recursive: true })
	const sentinelPath = path.join(config.importedDir, SENTINEL)
	const previous = await readSentinel(sentinelPath)
	const key = await readOrMakeKey(path.join(config.importedDir, KEY))
	const files = { ...previous }
	const stats = { written: 0, skipped: 0, unchanged: 0, kept: [], replaced: [], failed: [] }
	// Imported name to transcript name, for the sessions that still have text.
	const current = new Map()
	const emptied = new Set()
	const seen = new Set()

	for (const source of config.importSources) {
		let transcripts
		let realSource
		try {
			// Some virtual drives can be read but not resolved.
			realSource = await realpath(source.path).catch(() => path.resolve(source.path))
			transcripts = await findTranscripts(source.path)
		} catch {
			throw new Error(`import source not found or unreadable: ${source.path}`)
		}
		for (const filePath of transcripts) {
			const ledgerKey = filePath.replaceAll("\\", "/")
			const relPath = path.relative(source.path, filePath).replaceAll("\\", "/")
			const transcriptName = path.basename(filePath)
			const realPath = path.join(realSource, path.relative(source.path, filePath))
			// Overlapping sources find the same transcript twice.
			if (seen.has(realPath)) continue
			seen.add(realPath)
			const outName = importedName(realPath, key)
			current.set(outName, transcriptName)
			try {
				const { size, mtimeMs } = await stat(filePath)
				if (previous[ledgerKey]?.size === size && previous[ledgerKey]?.mtimeMs === mtimeMs) {
					stats.unchanged++
					continue
				}
				const markdown = transcriptToMarkdown(await readFile(filePath, "utf8"), {
					name: path.basename(transcriptName, ".jsonl").slice(0, 8),
				})
				if (!markdown) {
					delete files[ledgerKey]
					current.delete(outName)
					emptied.add(transcriptName)
					stats.skipped++
					continue
				}
				const outPath = path.join(config.importedDir, outName)
				await writeFile(`${outPath}.tmp`, markdown, "utf8")
				await rename(`${outPath}.tmp`, outPath)
				files[ledgerKey] = { size, mtimeMs }
				stats.written++
			} catch {
				stats.failed.push(relPath)
			}
		}
	}
	// Files from an older Munin, or from before a transcript moved, have another
	// name. They are matched on the transcript's own name, which stays the same.
	// Two sessions can share that name, so a match does not prove whose file it is.
	const onDisk = new Set(await readdir(config.importedDir))
	const replaced = new Set()
	for (const [name, own] of current) if (onDisk.has(name)) replaced.add(own)
	for (const name of onDisk) {
		if (current.has(name)) continue
		if (isFileOf(name, emptied)) stats.kept.push(name)
		else if (isFileOf(name, replaced)) stats.replaced.push(name)
	}
	if (stats.failed.length === 0) {
		await writeFile(
			`${sentinelPath}.tmp`,
			JSON.stringify({ importedAt: new Date().toISOString(), files }, null, "\t"),
			"utf8"
		)
		await rename(`${sentinelPath}.tmp`, sentinelPath)
	}
	return stats
}

// An old name is the transcript's own name, alone or after "--". A folder name can
// hold dashes too, so every possible ending is tried.
function isFileOf(name, transcriptNames) {
	if (!name.endsWith(".md")) return false
	const own = name.slice(0, -".md".length)
	return [...own.matchAll(/(?<=^|--)/g)].some(({ index }) => transcriptNames.has(own.slice(index)))
}

// Transcripts sit at the top of each import source or one directory down
// (Claude Code keeps them per-project); links are never followed.
async function findTranscripts(dir) {
	const found = []
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name)
		if (entry.isFile() && entry.name.endsWith(".jsonl")) found.push(full)
		else if (entry.isDirectory()) {
			for (const sub of await readdir(full, { withFileTypes: true })) {
				if (sub.isFile() && sub.name.endsWith(".jsonl")) found.push(path.join(full, sub.name))
			}
		}
	}
	return found
}

// Kept apart from the ledger, which can be deleted to import everything again.
// A new key gives every session a new name, so a damaged one is never replaced.
export async function readOrMakeKey(keyPath) {
	const saved = await readKey(keyPath)
	if (saved) return saved
	// Saved in full under another name first, so a run that is cut off leaves no damaged key.
	const tempPath = `${keyPath}.${randomBytes(4).toString("hex")}.tmp`
	try {
		await writeFile(tempPath, randomBytes(32).toString("hex"), {
			mode: 0o600,
			flush: true,
		})
		await publish(tempPath, keyPath)
	} catch (error) {
		// Another import was faster, so its key counts.
		if (error.code !== "EEXIST") throw error
	} finally {
		await rm(tempPath, { force: true }).catch(() => {})
	}
	const key = await readKey(keyPath)
	if (key) return key
	throw new Error(
		`${keyPath} links to a file that is gone. Restore that file, or delete the link to get a new key. Sessions then get new names.`
	)
}

// A link never replaces the key of another import that runs at the same time.
async function publish(tempPath, filePath) {
	try {
		await link(tempPath, filePath)
	} catch (error) {
		if (error.code === "EEXIST") throw error
		// Some drives, such as exFAT, have no links. A rename can replace another
		// import's key there, but the key is never half written.
		await rename(tempPath, filePath)
	}
}

async function readKey(keyPath) {
	let saved
	try {
		saved = (await readFile(keyPath, "utf8")).trim()
	} catch (error) {
		if (error.code === "ENOENT") return null
		throw error
	}
	if (/^[0-9a-f]{64}$/.test(saved)) return saved
	throw new Error(
		`${keyPath} is damaged. Restore it, or delete it to get a new one. Sessions then get new names.`
	)
}

async function readSentinel(sentinelPath) {
	try {
		return JSON.parse(await readFile(sentinelPath, "utf8")).files ?? {}
	} catch {
		return {}
	}
}

function extractText(content) {
	if (typeof content === "string") return content.trim()
	if (!Array.isArray(content)) return ""
	return content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim()
}
