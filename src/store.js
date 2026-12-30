import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"

const INDEX_FILE = "index.json"

// Its own type, because a rebuild repairs a corrupt index but not a locked one.
export class CorruptIndexError extends Error {
	constructor() {
		super('the index file is corrupt: run "munin index" to rebuild it')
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
	if (!isIndex(index)) throw new CorruptIndexError()
	return index
}

function isIndex(value) {
	if (!value?.meta || !Array.isArray(value.chunks)) return false
	const size = value.chunks[0]?.vector?.length
	return value.chunks.every((chunk) => isVector(chunk?.vector, size))
}

// One bad number would silently skew every score it touches.
export function isVector(value, size = value?.length) {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.length === size &&
		value.every(Number.isFinite)
	)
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
