import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { scrubSecrets, stripPrivate } from "./scrub.js"

const SENTINEL = ".sentinel.json"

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

// Incremental import: sessions unchanged since the sentinel's "files" are
// skipped, and one that failed is not listed there, so the next run retries
// it. The sentinel's "outputs" name the transcript that last wrote each
// imported file. Deleting depends on them, so they are saved after a run
// with failures too.
export async function runImport(config) {
	if (config.importSources.length === 0) {
		throw new Error(
			'no import sources configured — add "importSources" to munin.config.json (import is opt-in)'
		)
	}
	const sessions = await findSessions(config.importSources)
	await mkdir(config.importedDir, { recursive: true })
	const sentinelPath = path.join(config.importedDir, SENTINEL)
	const ledger = await readSentinel(sentinelPath)
	const { files: previous, outputs } = ledger
	const files = { ...previous }
	const found = new Set(sessions.map((session) => session.ledgerKey))
	const onDisk = new Set(await readdir(config.importedDir))
	// Text a stopped import left behind.
	for (const name of onDisk) {
		if (name.endsWith(".jsonl.md.tmp")) await rm(path.join(config.importedDir, name))
	}
	const stats = { written: 0, skipped: 0, unchanged: 0, removed: 0, kept: [], failed: [] }

	for (const session of sessions) {
		const { filePath, ledgerKey, relPath, outName } = session
		try {
			const { size, mtimeMs } = await stat(filePath)
			if (previous[ledgerKey]?.size === size && previous[ledgerKey]?.mtimeMs === mtimeMs) {
				stats.unchanged++
				continue
			}
			const jsonlText = await readFile(filePath, "utf8")
			const markdown = transcriptToMarkdown(jsonlText, {
				name: path.basename(filePath, ".jsonl").slice(0, 8),
			})
			if (!markdown) {
				// The text may have been marked private since the last import.
				const removable = isIntact(jsonlText) ? findOwnFiles(session, onDisk, ledger) : []
				for (const name of removable) {
					await rm(path.join(config.importedDir, name))
					onDisk.delete(name)
					delete outputs[name]
					stats.removed++
				}
				const kept = findPossibleFiles(session, onDisk, outputs, found)
				stats.kept.push(...kept.filter((name) => !stats.kept.includes(name)))
				if (removable.length > 0 || kept.length === 0) delete files[ledgerKey]
				stats.skipped++
				continue
			}
			const outPath = path.join(config.importedDir, outName)
			await writeFile(`${outPath}.tmp`, markdown, "utf8")
			await rename(`${outPath}.tmp`, outPath)
			outputs[outName] = ledgerKey
			files[ledgerKey] = { size, mtimeMs }
			stats.written++
		} catch {
			stats.failed.push(relPath)
		}
	}
	const importedAt = new Date().toISOString()
	await writeFile(
		`${sentinelPath}.tmp`,
		JSON.stringify({ importedAt, files, outputs }, null, "\t"),
		"utf8"
	)
	await rename(`${sentinelPath}.tmp`, sentinelPath)
	return stats
}

// Every session in every source, listed before anything is changed, so a
// missing source can't stop an import halfway.
async function findSessions(importSources) {
	const sessions = []
	for (const [index, source] of importSources.entries()) {
		let transcripts
		try {
			transcripts = await findTranscripts(source.path)
		} catch {
			throw new Error(`import source not found or unreadable: ${source.path}`)
		}
		for (const filePath of transcripts) {
			// The ledger keys on the full path and outputs are prefixed per
			// source, so the same relative path in two sources cannot collide.
			const ledgerKey = filePath.replaceAll("\\", "/")
			const relPath = path.relative(source.path, filePath).replaceAll("\\", "/")
			const flat = `${relPath.replaceAll("/", "--")}.md`
			const outName = index === 0 ? flat : `src${index}--${flat}`
			sessions.push({ filePath, ledgerKey, relPath, flat, outName })
		}
	}
	return sessions
}

// The imported files that hold only this session's text.
function findOwnFiles({ ledgerKey, flat, outName }, onDisk, { files, outputs }) {
	const own = [...onDisk].filter((name) => outputs[name] === ledgerKey)
	// Munin 0.8.2 and older saved no owners. The name decides then, unless
	// another transcript can have written it.
	const hasRival = Object.keys(files).some(
		(key) => key !== ledgerKey && `${key.replaceAll("/", "--")}.md`.endsWith(`--${flat}`)
	)
	const isOlderImport = files[ledgerKey] && onDisk.has(outName) && !outputs[outName]
	return isOlderImport && !hasRival ? [...own, outName] : own
}

// The imported files that hold this session's text, or may hold it: no owner
// is known, or the owner's transcript is gone and had the same file name.
function findPossibleFiles({ filePath, ledgerKey, flat }, onDisk, outputs, found) {
	const baseName = `${path.basename(filePath)}.md`
	return [...onDisk].filter((name) => {
		const owner = outputs[name]
		if (!owner) return name === flat || name.replace(/^src\d+--/, "") === flat
		if (owner === ledgerKey) return true
		return !found.has(owner) && (name === baseName || name.endsWith(`--${baseName}`))
	})
}

// False for an emptied or damaged transcript, which says nothing about what
// the session's text should be now.
function isIntact(jsonlText) {
	const lines = jsonlText.split("\n").filter((line) => line.trim())
	try {
		return lines.map((line) => JSON.parse(line)).some((entry) => typeof entry?.type === "string")
	} catch {
		return false
	}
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
		const { files, outputs } = JSON.parse(await readFile(sentinelPath, "utf8"))
		return { files: files ?? {}, outputs: outputs ?? {} }
	} catch {
		return { files: {}, outputs: {} }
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
