import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { buildIndex, findMarkdownFiles } from "../src/indexer.js"
import { loadIndex } from "../src/store.js"

async function makeTree() {
	const dir = await mkdtemp(path.join(tmpdir(), "munin-walk-"))
	await writeFile(path.join(dir, "top.md"), "# Top")
	await writeFile(path.join(dir, "ignore.txt"), "not markdown")
	await writeFile(path.join(dir, ".hidden.md"), "# Hidden")
	await mkdir(path.join(dir, "sub"))
	await writeFile(path.join(dir, "sub", "nested.md"), "# Nested")
	return dir
}

test("finds markdown recursively, ignores dotfiles and non-markdown", async (t) => {
	const dir = await makeTree()
	t.after(() => rm(dir, { recursive: true, force: true }))

	const { files, skipped } = await findMarkdownFiles(dir)
	assert.deepEqual(files.map((file) => path.relative(dir, file)).sort(), [
		path.join("sub", "nested.md"),
		"top.md",
	])
	assert.deepEqual(skipped, [])
})

// A source may name one markdown file, not just a folder: pointing at a
// repo root would drag in data/ and node_modules, and re-index imported
// transcripts as curated — the exact provenance mix-up M5 guards against.
test("a single markdown file works as a source", async (t) => {
	const dir = await makeTree()
	t.after(() => rm(dir, { recursive: true, force: true }))

	const { files, skipped } = await findMarkdownFiles(path.join(dir, "top.md"))
	assert.deepEqual(files, [path.join(dir, "top.md")])
	assert.deepEqual(skipped, [])
})

// ~/.claude/memory is a junction, so a source root that is itself a link
// must still be walked — only links found inside a source are skipped.
test("a linked source root is still walked", async (t) => {
	const dir = await makeTree()
	t.after(() => rm(dir, { recursive: true, force: true }))
	const link = path.join(path.dirname(dir), `${path.basename(dir)}-link`)
	try {
		await symlink(dir, link, "junction")
	} catch {
		t.skip("cannot create links in this environment")
		return
	}
	t.after(() => rm(link, { recursive: true, force: true }))

	const { files } = await findMarkdownFiles(link)
	assert.equal(files.length, 2)
})

test("a non-markdown file as a source contributes nothing", async (t) => {
	const dir = await makeTree()
	t.after(() => rm(dir, { recursive: true, force: true }))

	const { files } = await findMarkdownFiles(path.join(dir, "ignore.txt"))
	assert.deepEqual(files, [])
})

test("a file source names its chunks by basename", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "munin-file-source-"))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const doc = path.join(dir, "SPEC.md")
	await writeFile(doc, "# Spec\nthe rules")
	const config = {
		model: "test-model",
		modelRevision: "main",
		dataDir: path.join(dir, "data"),
		sources: [{ path: doc, weight: 1 }],
	}
	await buildIndex(config, async (texts) => texts.map(() => [1, 0]))
	const index = JSON.parse(await readFile(path.join(dir, "data", "index.json"), "utf8"))
	assert.deepEqual(
		index.chunks.map((chunk) => chunk.file),
		["SPEC.md"]
	)
})

test("links are reported as skipped, not followed", async (t) => {
	const dir = await makeTree()
	t.after(() => rm(dir, { recursive: true, force: true }))

	try {
		await symlink(path.join(dir, "sub"), path.join(dir, "linked"), "junction")
	} catch {
		t.skip("cannot create links in this environment")
		return
	}

	const { files, skipped } = await findMarkdownFiles(dir)
	assert.equal(
		files.some((file) => file.includes("linked")),
		false
	)
	assert.deepEqual(
		skipped.map((entry) => path.relative(dir, entry)),
		["linked"]
	)
})

test("chunks carry imported provenance and the index reports schema 2", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "munin-index-"))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const curated = path.join(dir, "memory")
	const imported = path.join(dir, "imported")
	await mkdir(curated)
	await mkdir(imported)
	await writeFile(path.join(curated, "notes.md"), "# Notes\nfacts")
	await writeFile(path.join(imported, "session.md"), "# Session\nchatter")
	const config = {
		model: "test-model",
		modelRevision: "main",
		dataDir: path.join(dir, "data"),
		sources: [
			{ path: curated, weight: 1 },
			{ path: imported, weight: 0.25, imported: true },
		],
	}
	const embed = async (texts) => texts.map(() => [1, 0])
	await buildIndex(config, embed)
	const index = JSON.parse(await readFile(path.join(dir, "data", "index.json"), "utf8"))
	assert.equal(index.meta.schema, 2)
	const byFile = Object.fromEntries(index.chunks.map((chunk) => [chunk.file, chunk.imported]))
	assert.equal(byFile["notes.md"], false)
	assert.equal(byFile["session.md"], true)
})

test("private blocks in curated files are never indexed", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "munin-private-"))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const doc = path.join(dir, "notes.md")
	await writeFile(doc, "# Notes\npublic fact\n<private>\nhidden fact\n</private>\nanother fact")
	const config = {
		model: "test-model",
		modelRevision: "main",
		dataDir: path.join(dir, "data"),
		sources: [{ path: doc, weight: 1 }],
	}
	const embedded = []
	await buildIndex(config, async (texts) => {
		embedded.push(...texts)
		return texts.map(() => [1, 0])
	})
	const raw = await readFile(path.join(dir, "data", "index.json"), "utf8")
	assert.ok(!raw.includes("hidden fact"))
	assert.ok(!embedded.join("\n").includes("hidden fact"))
	assert.ok(raw.includes("public fact") && raw.includes("another fact"))
})

// Windows PowerShell 5.1 can add the mark, and it would hide the first heading.
test("a file saved with a byte order mark keeps its first heading", async (t) => {
	const config = await makeNotesConfig(t)
	await writeFile(config.sources[0].path, "\uFEFF# Atlas\nfacts")
	await buildIndex(config, async (texts) => texts.map(() => [1, 0]))
	assert.equal((await loadIndex(config.dataDir)).chunks[0].heading, "Atlas")
})

// Read as UTF-8, or as UTF-16, some part of these would hide its <private> tag.
test("a file that is not all UTF-8 is left out and reported", async (t) => {
	const config = await makeNotesConfig(t)
	const doc = config.sources[0].path
	const text = "# Notes\n<private>hidden</private>\n"
	const utf16 = Buffer.from(text, "utf16le")
	const mark = Buffer.from([0xff, 0xfe])
	for (const [kind, bytes] of [
		["UTF-16 with a mark", Buffer.concat([mark, utf16])],
		["UTF-16 without a mark", utf16],
		["UTF-16 after UTF-8", Buffer.concat([Buffer.from(text), utf16])],
		["UTF-8 after UTF-16", Buffer.concat([mark, utf16, Buffer.from(text)])],
		["ANSI", Buffer.from("# Blåbær", "latin1")],
		["Cyrillic UTF-16 without a mark", Buffer.from("# Заметки мои\nпривет\n", "utf16le")],
	]) {
		await writeFile(doc, bytes)
		const result = await buildIndex(config, async (texts) => texts.map(() => [1, 0]))
		assert.deepEqual(result.notUtf8, [doc], kind)
		assert.equal(result.files, 0, kind)
		assert.deepEqual((await loadIndex(config.dataDir)).chunks, [], kind)
	}
})

// An older Munin wrote these when a transcript held pasted UTF-16.
test("an imported file with NULs in it is indexed without them", async (t) => {
	const config = await makeNotesConfig(t)
	config.sources[0].imported = true
	const spaced = [..."<private>secret</private>hello"].join("\0")
	await writeFile(config.sources[0].path, `# Session\n${spaced}`)
	const result = await buildIndex(config, async (texts) => texts.map(() => [1, 0]))
	assert.deepEqual(result.notUtf8, [])
	assert.equal((await loadIndex(config.dataDir)).chunks[0].text, "hello")
})

test("a changed vector size is noticed when no note has changed", async (t) => {
	const config = await makeNotesConfig(t)
	await buildIndex(config, async (texts) => texts.map(() => [1, 0]))
	const result = await buildIndex(config, async (texts) => texts.map(() => [1, 0, 0]))
	assert.equal(result.embedded, 1)
	assert.equal((await loadIndex(config.dataDir)).chunks[0].vector.length, 3)
})

// An unpinned hub model can change under the same name.
test("everything is embedded again when the vector size changes", async (t) => {
	const config = await makeNotesConfig(t)
	const doc = config.sources[0].path
	await writeFile(doc, "# Notes\n## A\nfacts")
	await buildIndex(config, async (texts) => texts.map(() => [1, 0]))
	await writeFile(doc, "# Notes\n## A\nfacts\n## B\nmore")
	const result = await buildIndex(config, async (texts) => texts.map(() => [1, 0, 0]))
	assert.equal(result.embedded, 2)
	assert.equal((await loadIndex(config.dataDir)).chunks.length, 2)
})

// Saved, the index would be refused on every load, and a rebuild would repeat it.
test("an unusable vector stops the build and keeps the old index", async (t) => {
	const config = await makeNotesConfig(t)
	await buildIndex(config, async (texts) => texts.map(() => [1, 0]))
	await writeFile(config.sources[0].path, "# Notes\nnew facts")
	await assert.rejects(
		buildIndex(config, async (texts) => texts.map(() => [Number.NaN, 0])),
		{ message: "the model returned an unusable vector for notes.md" }
	)
	assert.equal((await loadIndex(config.dataDir)).chunks[0].text, "facts")
})

test("the embedded text leads with the breadcrumb, and a parent rename re-embeds", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "munin-crumb-"))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const doc = path.join(dir, "notes.md")
	const config = {
		model: "test-model",
		modelRevision: "main",
		dataDir: path.join(dir, "data"),
		sources: [{ path: doc, weight: 1 }],
	}
	let embedded = []
	const embed = async (texts) => {
		embedded.push(...texts)
		return texts.map(() => [1, 0])
	}
	await writeFile(doc, "# Wend\n## Naming\nthe decision")
	await buildIndex(config, embed)
	assert.deepEqual(embedded, ["Wend > Naming\nthe decision"])
	embedded = []
	await writeFile(doc, "# Munin\n## Naming\nthe decision")
	const result = await buildIndex(config, embed)
	assert.equal(result.embedded, 1)
})

// Search tells the user to run "munin index" when the index is corrupt, so that
// command has to get past the broken file.
for (const [kind, broken] of [
	["cut off", '{"meta":{"model":"test-model"'],
	["valid JSON without an index in it", "{}"],
]) {
	test(`a corrupt index is rebuilt: ${kind}`, async (t) => {
		const config = await makeNotesConfig(t)
		await writeFile(path.join(config.dataDir, "index.json"), broken)

		const result = await buildIndex(config, async (texts) => texts.map(() => [1, 0]))

		assert.equal(result.embedded, 1)
		assert.equal(result.replacedCorrupt, true)
		const index = await loadIndex(config.dataDir)
		assert.deepEqual(
			index.chunks.map((chunk) => chunk.file),
			["notes.md"]
		)
	})
}

// A locked index may be fine, so it is reported before minutes of embedding.
test("an index that cannot be read stops the build before embedding", async (t) => {
	const config = await makeNotesConfig(t)
	// A folder in the file's place fails to read on every platform.
	await mkdir(path.join(config.dataDir, "index.json"))
	const embed = t.mock.fn(async (texts) => texts.map(() => [1, 0]))

	await assert.rejects(buildIndex(config, embed), /could not read the index \(EISDIR\)/)
	assert.equal(embed.mock.callCount(), 0)
})

async function makeNotesConfig(t) {
	const dir = await mkdtemp(path.join(tmpdir(), "munin-broken-"))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const doc = path.join(dir, "notes.md")
	await writeFile(doc, "# Notes\nfacts")
	const dataDir = path.join(dir, "data")
	await mkdir(dataDir)
	return {
		model: "test-model",
		modelRevision: "main",
		dataDir,
		sources: [{ path: doc, weight: 1 }],
	}
}
