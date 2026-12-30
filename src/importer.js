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

// One-time-with-resume import: unchanged files (per the sentinel) are
// skipped; its "files" move on only after a fully successful run, so a
// crashed import redoes its work instead of half-counting it. Its "outputs"
// name the transcript that last wrote each imported file. They are saved
// after a failed run too, because deleting depends on them.
export async function runImport(config) {
	if (config.importSources.length === 0) {
		throw new Error(
			'no import sources configured — add "importSources" to munin.config.json (import is opt-in)'
		)
	}
	await mkdir(config.importedDir, { recursive: true })
	const sentinelPath = path.join(config.importedDir, SENTINEL)
	const { files: previous, outputs } = await readSentinel(sentinelPath)
	const files = { ...previous }
	const onDisk = await readdir(config.importedDir)
	const stats = { written: 0, skipped: 0, unchanged: 0, removed: 0, kept: [], failed: [] }

	// A session without text may have been marked private since its last import.
	const removeOutputs = async (ledgerKey, flat, isReadable) => {
		const own = onDisk.filter((name) => outputs[name] === ledgerKey)
		// From Munin 0.8.2 and older, which saved no file names.
		const unowned = onDisk.filter(
			(name) => !outputs[name] && name.replace(/^src\d+--/, "") === flat
		)
		const isOnlyOwner = previous[ledgerKey] && !hasRival(Object.keys(previous), ledgerKey, flat)
		const removable = isReadable ? [...own, ...(isOnlyOwner ? unowned : [])] : []
		for (const name of removable) {
			await rm(path.join(config.importedDir, name), { force: true })
			onDisk.splice(onDisk.indexOf(name), 1)
			delete outputs[name]
			stats.removed++
		}
		const kept = [...own, ...unowned].filter((name) => !removable.includes(name))
		stats.kept.push(...kept.filter((name) => !stats.kept.includes(name)))
		if (kept.length === 0) delete files[ledgerKey]
	}

	for (const [sourceIndex, source] of config.importSources.entries()) {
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
				const flat = `${relPath.replaceAll("/", "--")}.md`
				if (!markdown) {
					await removeOutputs(ledgerKey, flat, hasReadableLine(jsonlText))
					stats.skipped++
					continue
				}
				const outName = sourceIndex === 0 ? flat : `src${sourceIndex}--${flat}`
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
	}
	const ledger = {
		importedAt: new Date().toISOString(),
		files: stats.failed.length === 0 ? files : previous,
		outputs,
	}
	await writeFile(`${sentinelPath}.tmp`, JSON.stringify(ledger, null, "\t"), "utf8")
	await rename(`${sentinelPath}.tmp`, sentinelPath)
	return stats
}

// Whether another transcript can have written the same file name.
function hasRival(ledgerKeys, ledgerKey, flat) {
	return ledgerKeys.some(
		(key) => key !== ledgerKey && `${key.replaceAll("/", "--")}.md`.endsWith(`--${flat}`)
	)
}

// False for an emptied or damaged file, which says nothing about what the
// session's text should be now.
function hasReadableLine(jsonlText) {
	return jsonlText.split("\n").some((line) => {
		try {
			return typeof JSON.parse(line)?.type === "string"
		} catch {
			return false
		}
	})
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
