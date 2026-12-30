import { createHash } from "node:crypto"
import { readdir, stat } from "node:fs/promises"
import path from "node:path"
import { chunkMarkdown } from "./chunker.js"
import { stripPrivate } from "./scrub.js"
import { CorruptIndexError, isVector, loadIndex, saveIndex } from "./store.js"
import { NotUtf8Error, readText } from "./text.js"

const EMBED_BATCH = 16

// Reads every markdown file under the configured sources, chunks them,
// embeds new or changed chunks (unchanged ones reuse their stored vector),
// and writes the result to data/index.json. Sources are only ever read.
export async function buildIndex(config, embed) {
	const { previous, replacedCorrupt } = await loadPreviousIndex(config.dataDir)
	const reusable = new Map()
	if (
		previous?.meta.model === config.model &&
		previous?.meta.modelRevision === config.modelRevision
	) {
		for (const chunk of previous.chunks) reusable.set(chunk.hash, chunk.vector)
	}

	const chunks = []
	const skipped = []
	const notUtf8 = []
	let fileCount = 0
	for (const source of config.sources) {
		const found = await findMarkdownFiles(source.path)
		skipped.push(...found.skipped)
		for (const filePath of found.files) {
			const raw = await readTextOrNull(filePath, { dropNuls: source.imported === true })
			if (raw === null) {
				notUtf8.push(filePath)
				continue
			}
			fileCount++
			const text = stripPrivate(raw)
			const { mtime } = await stat(filePath)
			const chunkMeta = {
				file: relativeName(source.path, filePath),
				date: mtime.toISOString().slice(0, 10),
			}
			for (const chunk of chunkMarkdown(text, chunkMeta)) {
				chunk.hash = hashChunk(chunk)
				chunk.weight = source.weight
				// Provenance travels with the chunk: proactive recall (spec M5) must
				// exclude imported text without guessing from paths or weights.
				chunk.imported = source.imported === true
				chunks.push(chunk)
			}
		}
	}

	let embedded = await fillVectors(chunks, reusable, embed)
	// An unpinned model can change its vector size under the same name, and
	// vectors of two sizes can't be compared. With nothing new to embed, one chunk
	// is embedded to see the size.
	const isAllReused = embedded === 0 && chunks.length > 0
	const [current] = isAllReused ? await embed([embedText(chunks[0])]) : [chunks[0]?.vector]
	if (chunks.some((chunk) => chunk.vector.length !== current?.length)) {
		embedded = await fillVectors(chunks, new Map(), embed)
	}

	const meta = {
		schema: 2,
		model: config.model,
		modelRevision: config.modelRevision,
		indexedAt: new Date().toISOString(),
		files: fileCount,
		chunks: chunks.length,
	}
	await saveIndex(config.dataDir, meta, chunks)
	return {
		files: fileCount,
		chunks: chunks.length,
		embedded,
		skipped,
		notUtf8,
		replacedCorrupt,
	}
}

// Reuses the stored vectors that still fit and returns how many were embedded.
async function fillVectors(chunks, reusable, embed) {
	for (const chunk of chunks) chunk.vector = reusable.get(chunk.hash)
	const pending = chunks.filter((chunk) => !chunk.vector)
	let size
	for (let i = 0; i < pending.length; i += EMBED_BATCH) {
		const batch = pending.slice(i, i + EMBED_BATCH)
		const vectors = await embed(batch.map(embedText))
		size ??= vectors[0]?.length
		batch.forEach((chunk, j) => {
			// Saved, it would make every later load call the index corrupt.
			if (!isVector(vectors[j], size)) {
				throw new Error(`the model returned an unusable vector for ${chunk.file}`)
			}
			chunk.vector = vectors[j]
		})
	}
	return pending.length
}

async function readTextOrNull(filePath, options) {
	try {
		return await readText(filePath, options)
	} catch (error) {
		if (error instanceof NotUtf8Error) return null
		throw error
	}
}

// The rebuild replaces a corrupt index, so it counts as having none.
async function loadPreviousIndex(dataDir) {
	try {
		return { previous: await loadIndex(dataDir), replacedCorrupt: false }
	} catch (error) {
		if (error instanceof CorruptIndexError) return { previous: null, replacedCorrupt: true }
		throw error
	}
}

// A source may name one file rather than a folder, and then
// path.relative() is empty — fall back to the basename so citations
// stay readable.
function relativeName(sourcePath, filePath) {
	const relative = path.relative(sourcePath, filePath)
	return (relative || path.basename(filePath)).replaceAll("\\", "/")
}

// The hash covers exactly what is embedded, so renaming a parent heading
// re-embeds every chunk under it.
function embedText(chunk) {
	return `${chunk.breadcrumb}\n${chunk.text}`
}

function hashChunk(chunk) {
	return createHash("sha256").update(embedText(chunk)).digest("hex")
}

// Links are reported as skipped, not followed — following them risks
// walking into loops or out of the configured sources.
export async function findMarkdownFiles(dir) {
	// A source may point at a single markdown file. Naming a whole repo
	// root instead would drag in data/ and node_modules — and re-index
	// imported transcripts as curated, the provenance mix-up M5 guards
	// against — so one file has to be addressable on its own.
	// stat, not lstat: a configured source root may itself be a junction
	// (~/.claude/memory is one) and must still be walked. Links found
	// *inside* a source are skipped by the entry loop below.
	const info = await stat(dir)
	if (!info.isDirectory()) {
		return { files: dir.endsWith(".md") ? [dir] : [], skipped: [] }
	}
	const files = []
	const skipped = []
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		if (entry.name.startsWith(".")) continue
		const fullPath = path.join(dir, entry.name)
		if (entry.isSymbolicLink()) {
			skipped.push(fullPath)
		} else if (entry.isDirectory()) {
			const nested = await findMarkdownFiles(fullPath)
			files.push(...nested.files)
			skipped.push(...nested.skipped)
		} else if (entry.name.endsWith(".md")) {
			files.push(fullPath)
		}
	}
	return { files, skipped }
}
