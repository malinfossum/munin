import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"

const INDEX_FILE = "index.json"

// Its own type, because a rebuild repairs a corrupt index but not a locked one.
export class CorruptIndexError extends Error {
	constructor() {
		super('the index file is corrupt — run "munin index" to rebuild it')
	}
}

export async function loadIndex(dataDir) {
	let raw
	try {
		raw = await readFile(path.join(dataDir, INDEX_FILE), "utf8")
	} catch (error) {
		if (error.code === "ENOENT") return null
		throw new Error(`could not read the index (${error.code})`)
	}
	const index = parseOrNull(raw)
	if (!index?.meta || !Array.isArray(index.chunks)) throw new CorruptIndexError()
	return index
}

function parseOrNull(raw) {
	try {
		return JSON.parse(raw)
	} catch {
		return null
	}
}

// Write-then-rename so a crash mid-write can never corrupt the existing index.
export async function saveIndex(dataDir, meta, chunks) {
	await mkdir(dataDir, { recursive: true })
	const target = path.join(dataDir, INDEX_FILE)
	const temp = `${target}.tmp`
	await writeFile(temp, JSON.stringify({ meta, chunks }))
	await rename(temp, target)
}
