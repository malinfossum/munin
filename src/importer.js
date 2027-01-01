import { createHash } from "node:crypto"
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { homeFolderNames } from "./config.js"
import { scrubSecrets, stripPrivate } from "./scrub.js"

const SENTINEL = ".sentinel.json"
// Linux stops at 255 bytes, Windows and macOS at 255 characters.
const MAX_NAME_BYTES = 255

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
// The hash covers what the name leaves out: the path above the folder, and the
// end of a long folder name. It comes first because the index skips names that
// start with a dot. The username is masked wherever a folder name starts with it:
// nothing could hide it in the output later, and a hash can confirm a guess.
export function importedName(filePath, userNames = homeFolderNames()) {
	// Longest first, or the rest of a longer name would stay readable.
	const names = userNames.toSorted((a, b) => b.length - a.length)
	const mask = (part) => {
		const found = names.find((name) => part.toLowerCase().startsWith(name))
		return found ? `~${part.slice(found.length)}` : part
	}
	const transcriptName = path.basename(filePath)
	const folder = mask(path.basename(path.dirname(filePath)))
	const above = path
		.normalize(path.dirname(path.dirname(filePath)))
		.split(path.sep)
		.map(mask)
		.join("/")
	const nameWith = (hash, shown) => `${hash}--${shown}--${transcriptName}.md`
	const taken = Buffer.byteLength(`${nameWith("12345678", "")}.tmp`)
	const shown = cutToBytes(folder, Math.max(0, MAX_NAME_BYTES - taken))
	const hash = createHash("sha256")
		.update(JSON.stringify([above, folder.slice(shown.length)]))
		.digest("hex")
		.slice(0, 8)
	return nameWith(hash, shown)
}

function cutToBytes(text, maxBytes) {
	// "stream" leaves out a character that was cut in half.
	return new TextDecoder().decode(Buffer.from(text).subarray(0, maxBytes), { stream: true })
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
	const files = { ...previous }
	const stats = { written: 0, skipped: 0, unchanged: 0, kept: [], replaced: [], failed: [] }
	// Imported name to transcript name, for the sessions that still have text.
	const current = new Map()
	const emptied = new Set()
	// Imported name to the real path of the transcript that has it.
	const owners = new Map()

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
			const outName = importedName(realPath)
			const owner = owners.get(outName)
			// Overlapping sources find the same transcript twice.
			if (owner === realPath) continue
			// Two transcripts with one name: the second must not replace the first.
			if (owner) {
				stats.failed.push(relPath)
				continue
			}
			owners.set(outName, realPath)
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

function isFileOf(name, transcriptNames) {
	return [...transcriptNames].some((own) => name === `${own}.md` || name.endsWith(`--${own}.md`))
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
