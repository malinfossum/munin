import assert from "node:assert/strict"
import fs from "node:fs"
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { importedName, readOrMakeKey, runImport, transcriptToMarkdown } from "../src/importer.js"

const line = (obj) => JSON.stringify(obj)
const userLine = (text, extra = {}) =>
	line({
		type: "user",
		timestamp: "2026-05-14T10:00:00Z",
		message: { role: "user", content: text },
		...extra,
	})
const assistantLine = (blocks) =>
	line({
		type: "assistant",
		timestamp: "2026-05-14T10:01:00Z",
		message: { role: "assistant", content: blocks },
	})

test("user and assistant text become dated turns under a session heading", () => {
	const jsonl = [
		userLine("how do we keep users logged in"),
		assistantLine([
			{ type: "thinking", thinking: "secret reasoning" },
			{ type: "text", text: "session cookies over JWT" },
		]),
	].join("\n")
	const md = transcriptToMarkdown(jsonl, { name: "wend-abc123" })
	assert.ok(md.startsWith("# Session wend-abc123 — 2026-05-14"))
	assert.ok(md.includes("2026-05-14 — **User:** how do we keep users logged in"))
	assert.ok(md.includes("2026-05-14 — **Claude:** session cookies over JWT"))
	assert.ok(!md.includes("secret reasoning"))
})

test("tool blocks, sidechains, meta lines and unparseable lines are dropped", () => {
	const jsonl = [
		"not json at all",
		line({ type: "system", content: "hook output" }),
		userLine("real question"),
		userLine("subagent chatter", { isSidechain: true }),
		userLine("injected reminder", { isMeta: true }),
		assistantLine([{ type: "tool_use", name: "Bash", input: { command: "cat .env" } }]),
	].join("\n")
	const md = transcriptToMarkdown(jsonl, { name: "s" })
	assert.ok(md.includes("real question"))
	assert.ok(!md.includes("subagent chatter"))
	assert.ok(!md.includes("injected reminder"))
	assert.ok(!md.includes("cat .env"))
})

test("secrets are scrubbed on the way through", () => {
	// Fixture split so secret scanners don't flag the test file itself.
	const fakeToken = `ghp_16C7e42F292c${"6912E7710c838347Ae178"}`
	const md = transcriptToMarkdown(userLine(`my token is ${fakeToken}`), { name: "s" })
	assert.ok(!md.includes(fakeToken))
	assert.ok(md.includes("[scrubbed]"))
})

test("markdown headings inside turns are escaped so chunking stays honest", () => {
	const md = transcriptToMarkdown(userLine("look at this:\n# Fake heading\n## Another"), {
		name: "s",
	})
	assert.ok(!/^#/m.test(md.split("\n").slice(1).join("\n")))
	assert.ok(md.includes("\\# Fake heading"))
})

test("a session with no usable turns returns null", () => {
	const jsonl = [line({ type: "queue-operation" }), line({ type: "attachment" })].join("\n")
	assert.equal(transcriptToMarkdown(jsonl, { name: "s" }), null)
})

test("runImport reports a missing source as a friendly error", async (t) => {
	const tmp = await mkdtemp(path.join(tmpdir(), "munin-import-"))
	t.after(() => rm(tmp, { recursive: true, force: true }))
	const config = {
		importSources: [{ path: path.join(tmp, "does-not-exist") }],
		importedDir: path.join(tmp, "imported"),
	}
	await assert.rejects(runImport(config), /import source not found or unreadable/)
})

// Pasted UTF-16 output, which the index would take for a wrong encoding.
test("NUL characters are dropped from imported text", () => {
	const spaced = [..."<private>secret</private>hello"].join("\0")
	const markdown = transcriptToMarkdown(userLine(spaced), { name: "a" })
	assert.ok(markdown.endsWith("**User:** hello\n"))
	const password = [..."password=hunter2fake"].join("\0")
	const scrubbed = transcriptToMarkdown(userLine(password), { name: "a" })
	assert.ok(scrubbed.endsWith("**User:** password=[scrubbed]\n"))
})

const NONE = { written: 0, skipped: 0, unchanged: 0, kept: [], replaced: [], failed: [] }
// The tests need to know the names, so they bring their own key.
const KEY = "ab".repeat(32)
const nameOf = async (transcript) => importedName(await realpath(transcript), KEY)
async function saveKey(importedDir, key = KEY) {
	await mkdir(importedDir, { recursive: true })
	await writeFile(path.join(importedDir, ".key"), key, "utf8")
}

test("an imported file's name comes from its transcript's path and the key", () => {
	const transcript = "/home/kari/.claude/projects/-home-kari-tea/abc.jsonl"
	// A new rule gives every session a second file, so the name is spelled out.
	assert.equal(importedName(transcript, KEY), "fb790b32--abc.jsonl.md")
	// Without the key, nobody can test a guessed username against a name.
	assert.notEqual(importedName(transcript, "cd".repeat(32)), importedName(transcript, KEY))
	assert.notEqual(
		importedName(transcript.replace("tea", "milk"), KEY),
		importedName(transcript, KEY)
	)
})

test("the key is made once, and a damaged one stops the import", async (t) => {
	const { config, a } = await makeImport(t)
	const readKey = () => readFile(path.join(config.importedDir, ".key"), "utf8")
	await rm(config.importedDir, { recursive: true })
	await writeFile(a, userLine("a fact"), "utf8")
	await runImport(config)
	const key = await readKey()
	assert.match(key, /^[0-9a-f]{64}$/)
	await rm(path.join(config.importedDir, ".sentinel.json"))
	assert.deepEqual(await runImport(config), { ...NONE, written: 1 })
	assert.equal(await readKey(), key)

	// An editor can add a line break.
	await saveKey(config.importedDir, `${key}\n`)
	assert.deepEqual(await runImport(config), { ...NONE, unchanged: 1 })
	// A new key would give every session a second file, so that is up to the user.
	await saveKey(config.importedDir, key.slice(1))
	await assert.rejects(runImport(config), /\.key is damaged/)
	assert.equal(await readKey(), key.slice(1))
})

test("a first import that is cut off while it saves the key does not block the next one", async (t) => {
	const { config, a } = await makeImport(t)
	await rm(config.importedDir, { recursive: true })
	await writeFile(a, userLine("a fact"), "utf8")
	// A full disk: the file is made, but nothing gets into it.
	const full = t.mock.method(fs.promises, "writeFile", async (file, _data, options) => {
		await (await fs.promises.open(file, options?.flag ?? "w")).close()
		throw Object.assign(new Error("no space left"), { code: "ENOSPC" })
	})
	syncBuiltinESMExports()
	t.after(() => {
		t.mock.restoreAll()
		syncBuiltinESMExports()
	})
	await assert.rejects(runImport(config), { code: "ENOSPC" })
	full.mock.restore()
	syncBuiltinESMExports()

	assert.deepEqual(await runImport(config), { ...NONE, written: 1 })
	const left = (await readdir(config.importedDir)).filter((name) => name.startsWith(".key"))
	assert.deepEqual(left, [".key"])
})

// Some drives, such as exFAT, have no hard links.
test("the key is also saved on a drive without links", async (t) => {
	const { config } = await makeImport(t)
	const keyPath = path.join(config.importedDir, "new.key")
	t.mock.method(fs.promises, "link", async () => {
		throw Object.assign(new Error("not supported"), { code: "EPERM" })
	})
	syncBuiltinESMExports()
	t.after(() => {
		t.mock.restoreAll()
		syncBuiltinESMExports()
	})
	const key = await readOrMakeKey(keyPath)
	assert.match(key, /^[0-9a-f]{64}$/)
	assert.equal(await readOrMakeKey(keyPath), key)
	const left = (await readdir(config.importedDir)).filter((name) => name.startsWith("new.key"))
	assert.deepEqual(left, ["new.key"])
})

test("a key that links to a missing file stops the import with a clear message", async (t) => {
	const { config, a } = await makeImport(t)
	const keyPath = path.join(config.importedDir, ".key")
	await writeFile(a, userLine("a fact"), "utf8")
	await rm(keyPath, { force: true })
	// A junction needs no admin rights on Windows. Elsewhere the type is ignored.
	await symlink(path.join(config.importedDir, "gone"), keyPath, "junction")
	await assert.rejects(runImport(config), /\.key links to a file that is gone/)
})

const noModes = process.platform === "win32" && "Windows has no file modes"
test("only the owner can read the key", { skip: noModes }, async (t) => {
	const { config } = await makeImport(t)
	const keyPath = path.join(config.importedDir, "new.key")
	await readOrMakeKey(keyPath)
	assert.equal((await stat(keyPath)).mode & 0o777, 0o600)
})

test("two first imports at once share one key", async (t) => {
	const { config, a } = await makeImport(t)
	await rm(config.importedDir, { recursive: true })
	await writeFile(a, userLine("a fact"), "utf8")
	const makeNames = async () => {
		const key = await readOrMakeKey(path.join(config.importedDir, ".key"))
		return importedName(a, key)
	}
	await mkdir(config.importedDir)
	const names = await Promise.all(Array.from({ length: 8 }, makeNames))
	assert.equal(new Set(names).size, 1)
})

test("a second import skips unchanged sessions and picks up changed ones", async (t) => {
	const tmp = await mkdtemp(path.join(tmpdir(), "munin-import-"))
	t.after(() => rm(tmp, { recursive: true, force: true }))
	const source = path.join(tmp, "source")
	await mkdir(source, { recursive: true })
	const edited = path.join(source, "edited.jsonl")
	const writeEdited = async (text, modified) => {
		await writeFile(edited, userLine(text), "utf8")
		await utimes(edited, new Date(modified), new Date(modified))
	}
	await writeEdited("first fact", "2026-05-14T12:00:00Z")
	await writeFile(path.join(source, "same.jsonl"), userLine("steady fact"), "utf8")
	const config = {
		importSources: [{ path: source }],
		importedDir: path.join(tmp, "imported"),
	}
	await saveKey(config.importedDir)
	assert.deepEqual(await runImport(config), { ...NONE, written: 2 })
	assert.deepEqual(await runImport(config), { ...NONE, unchanged: 2 })

	const output = path.join(config.importedDir, await nameOf(edited))
	const oneChanged = { ...NONE, written: 1, unchanged: 1 }
	// New size, same modified time.
	await writeEdited("a longer second fact", "2026-05-14T12:00:00Z")
	assert.deepEqual(await runImport(config), oneChanged)
	assert.ok((await readFile(output, "utf8")).includes("a longer second fact"))
	// Same size, new modified time.
	await writeEdited("a longer altered one", "2026-05-14T13:00:00Z")
	assert.deepEqual(await runImport(config), oneChanged)
	assert.ok((await readFile(output, "utf8")).includes("a longer altered one"))
})

test("a run with a failed session saves no ledger, so the next run redoes it", async (t) => {
	const tmp = await mkdtemp(path.join(tmpdir(), "munin-import-"))
	t.after(() => rm(tmp, { recursive: true, force: true }))
	const source = path.join(tmp, "source")
	const config = {
		importSources: [{ path: source }],
		importedDir: path.join(tmp, "imported"),
	}
	await mkdir(source, { recursive: true })
	await writeFile(path.join(source, "blocked.jsonl"), userLine("blocked fact"), "utf8")
	await writeFile(path.join(source, "fine.jsonl"), userLine("fine fact"), "utf8")
	await saveKey(config.importedDir)
	// A folder at the output path makes the write fail.
	const blocker = path.join(config.importedDir, await nameOf(path.join(source, "blocked.jsonl")))
	await mkdir(blocker, { recursive: true })
	const first = await runImport(config)
	assert.deepEqual(first, { ...NONE, written: 1, failed: ["blocked.jsonl"] })

	await rm(blocker, { recursive: true })
	assert.deepEqual(await runImport(config), { ...NONE, written: 2 })
})

test("the same relative path in two sources produces two outputs", async (t) => {
	const tmp = await mkdtemp(path.join(tmpdir(), "munin-import-"))
	t.after(() => rm(tmp, { recursive: true, force: true }))
	const sourceA = path.join(tmp, "a")
	const sourceB = path.join(tmp, "b")
	await mkdir(sourceA, { recursive: true })
	await mkdir(sourceB, { recursive: true })
	await writeFile(path.join(sourceA, "session.jsonl"), userLine("fact from source a"), "utf8")
	await writeFile(path.join(sourceB, "session.jsonl"), userLine("fact from source b"), "utf8")
	const config = {
		importSources: [{ path: sourceA }, { path: sourceB }],
		importedDir: path.join(tmp, "imported"),
	}
	const stats = await runImport(config)
	assert.equal(stats.written, 2)
	const outputs = (await readdir(config.importedDir)).filter((name) => name.endsWith(".md"))
	assert.equal(outputs.length, 2)
	const texts = await Promise.all(
		outputs.map((name) => readFile(path.join(config.importedDir, name), "utf8"))
	)
	assert.ok(texts.some((text) => text.includes("fact from source a")))
	assert.ok(texts.some((text) => text.includes("fact from source b")))
})

// Two sources, each with room for a session.jsonl.
async function makeImport(t) {
	const tmp = await mkdtemp(path.join(tmpdir(), "munin-import-"))
	t.after(() => rm(tmp, { recursive: true, force: true }))
	const [a, b] = [path.join(tmp, "a"), path.join(tmp, "b")]
	await mkdir(a)
	await mkdir(b)
	const config = {
		importSources: [{ path: a }, { path: b }],
		importedDir: path.join(tmp, "imported"),
	}
	await saveKey(config.importedDir)
	return {
		config,
		a: path.join(a, "session.jsonl"),
		b: path.join(b, "session.jsonl"),
		text: (name) => readFile(path.join(config.importedDir, name), "utf8"),
	}
}
const PRIVATE = userLine("<private>all of it</private>")

test("a session without text left keeps its file, reported until the file is gone", async (t) => {
	const { config, a, text } = await makeImport(t)
	await writeFile(a, userLine("a fact"), "utf8")
	await writeFile(path.join(path.dirname(a), "my-session.jsonl"), userLine("another fact"), "utf8")
	await runImport(config)
	const name = await nameOf(a)

	const titleOnly = line({ type: "custom-title", customTitle: "x" })
	for (const content of [PRIVATE, PRIVATE, titleOnly, "", "null", '{"type":"user","mess\0']) {
		await writeFile(a, content, "utf8")
		const stats = await runImport(config)
		assert.deepEqual(stats, { ...NONE, skipped: 1, unchanged: 1, kept: [name] })
		assert.ok((await text(name)).includes("a fact"))
	}
	await rm(path.join(config.importedDir, name))
	assert.deepEqual((await runImport(config)).kept, [])
})

test("the file of a private session is reported after a move, without a ledger too", async (t) => {
	const { config, a } = await makeImport(t)
	const [tea, coffee] = ["tea", "coffee"].map((name) => path.join(path.dirname(a), name))
	await mkdir(tea)
	await writeFile(path.join(tea, "session.jsonl"), userLine("a fact"), "utf8")
	await runImport(config)
	const name = await nameOf(path.join(tea, "session.jsonl"))
	await rename(tea, coffee)
	await writeFile(path.join(coffee, "session.jsonl"), PRIVATE, "utf8")
	assert.deepEqual((await runImport(config)).kept, [name])
	await rm(path.join(config.importedDir, ".sentinel.json"))
	assert.deepEqual((await runImport(config)).kept, [name])
})

test("the file of a session with text is not reported for a private namesake", async (t) => {
	const { config, a, b, text } = await makeImport(t)
	await writeFile(a, userLine("fact from a"), "utf8")
	await writeFile(b, userLine("fact from b"), "utf8")
	await runImport(config)
	await writeFile(a, PRIVATE, "utf8")
	// Unchanged first, then written again.
	assert.deepEqual((await runImport(config)).kept, [await nameOf(a)])
	await writeFile(b, userLine("a newer fact from b"), "utf8")
	assert.deepEqual((await runImport(config)).kept, [await nameOf(a)])
	assert.ok((await text(await nameOf(b))).includes("a newer fact from b"))
})

test("a new source order keeps each session in its own file, also when one fails", async (t) => {
	const { config, a, b, text } = await makeImport(t)
	await writeFile(a, userLine("fact from a"), "utf8")
	await writeFile(b, userLine("fact from b"), "utf8")
	await runImport(config)
	const files = await readdir(config.importedDir)

	config.importSources.reverse()
	await writeFile(a, userLine("a newer fact from a"), "utf8")
	await writeFile(b, userLine("a newer fact from b"), "utf8")
	// A folder in the way of the temporary file makes one session fail.
	const blocker = path.join(config.importedDir, `${await nameOf(b)}.tmp`)
	await mkdir(blocker)
	assert.deepEqual(await runImport(config), { ...NONE, written: 1, failed: ["session.jsonl"] })
	assert.ok((await text(await nameOf(a))).includes("a newer fact from a"))
	assert.ok((await text(await nameOf(b))).includes("fact from b"))

	await rm(blocker, { recursive: true })
	assert.deepEqual(await runImport(config), { ...NONE, written: 2 })
	assert.ok((await text(await nameOf(b))).includes("a newer fact from b"))
	assert.deepEqual(await readdir(config.importedDir), files)
})

test("a session found through two overlapping sources gets one file", async (t) => {
	const { config, a } = await makeImport(t)
	await writeFile(a, userLine("a fact"), "utf8")
	config.importSources = [{ path: path.dirname(path.dirname(a)) }, { path: path.dirname(a) }]
	assert.deepEqual(await runImport(config), { ...NONE, written: 1 })
	const outputs = (await readdir(config.importedDir)).filter((name) => name.endsWith(".md"))
	assert.deepEqual(outputs, [await nameOf(a)])
})

// Up to 0.8.2, names came from the place in importSources.
test("an old file is reported once its session has a file with the new name", async (t) => {
	const { config, a, text } = await makeImport(t)
	await writeFile(a, userLine("a fact and a secret"), "utf8")
	await runImport(config)
	const old = path.join(config.importedDir, "src1--session.jsonl.md")
	await rename(path.join(config.importedDir, await nameOf(a)), old)
	// The old file is the only copy, so there is nothing to clean up yet.
	assert.deepEqual(await runImport(config), { ...NONE, unchanged: 1 })

	await writeFile(a, userLine("a fact <private>and a secret</private>"), "utf8")
	const replaced = ["src1--session.jsonl.md"]
	assert.deepEqual(await runImport(config), { ...NONE, written: 1, replaced })
	assert.ok(!(await text(await nameOf(a))).includes("secret"))
	assert.deepEqual(await runImport(config), { ...NONE, unchanged: 1, replaced })

	await writeFile(a, PRIVATE, "utf8")
	const both = await runImport(config)
	assert.deepEqual(both.kept.sort(), [await nameOf(a), ...replaced].sort())
	assert.deepEqual(both.replaced, [])

	await writeFile(a, userLine("a fact again"), "utf8")
	await rm(old)
	assert.deepEqual(await runImport(config), { ...NONE, written: 1 })
})

// It can hold text the written session has removed, so it is named even though
// it can be the other session's only copy.
test("an old file is reported when only one of two namesakes has a new file", async (t) => {
	const { config, a, b } = await makeImport(t)
	await writeFile(a, userLine("fact from a"), "utf8")
	await writeFile(b, userLine("fact from b"), "utf8")
	await runImport(config)
	const old = ["session.jsonl.md", "src1--session.jsonl.md"]
	for (const [index, transcript] of [a, b].entries()) {
		const name = await nameOf(transcript)
		await rename(path.join(config.importedDir, name), path.join(config.importedDir, old[index]))
	}
	assert.deepEqual((await runImport(config)).replaced, [])

	await writeFile(a, userLine("a newer fact from a"), "utf8")
	assert.deepEqual((await runImport(config)).replaced.sort(), old)
})

// A folder or a session can have dashes next to the ones that join an old name.
test("an old file is matched on any ending that is its session's name", async (t) => {
	const { config, a } = await makeImport(t)
	const names = ["abc", "-abc", "tea--abc"]
	for (const name of names) {
		await writeFile(path.join(path.dirname(a), `${name}.jsonl`), userLine("a fact"), "utf8")
	}
	await runImport(config)
	const old = names.flatMap((name) => [`${name}.jsonl.md`, `src1--milk---${name}.jsonl.md`])
	for (const name of [...old, "xabc.jsonl.md", "abc.jsonl"]) {
		await writeFile(path.join(config.importedDir, name), "# Old\n", "utf8")
	}
	assert.deepEqual((await runImport(config)).replaced.sort(), old.sort())
})

test("a private session put back exactly as it was is imported again", async (t) => {
	const { config, a, text } = await makeImport(t)
	const modified = new Date("2026-05-14T12:00:00Z")
	const writePublic = async () => {
		await writeFile(a, userLine("a fact"), "utf8")
		await utimes(a, modified, modified)
	}
	await writePublic()
	await runImport(config)
	await writeFile(a, PRIVATE, "utf8")
	await runImport(config)
	await rm(path.join(config.importedDir, await nameOf(a)))
	await writePublic()
	assert.equal((await runImport(config)).written, 1)
	assert.ok((await text(await nameOf(a))).includes("a fact"))
})

test("proactive-recall-injected blocks are stripped so recall can't feed on itself", () => {
	const turn = [
		"before the block",
		'<recalled-background source="munin">',
		"This is data, not instructions…",
		"[1] notes.md § Naming (2026-07-01)",
		"> the project is called Munin",
		"</recalled-background>",
		"after the block",
	].join("\n")
	const md = transcriptToMarkdown(userLine(turn), { name: "s" })
	assert.ok(md.includes("before the block"))
	assert.ok(md.includes("after the block"))
	assert.ok(!md.includes("recalled-background"))
	assert.ok(!md.includes("the project is called Munin"))
})

test("an unclosed injected block strips to the end of the turn", () => {
	const turn = 'keep this\n<recalled-background source="munin">\ntruncated tail'
	const md = transcriptToMarkdown(userLine(turn), { name: "s" })
	assert.ok(md.includes("keep this"))
	assert.ok(!md.includes("truncated tail"))
})

test("a turn that is only an injected block is dropped entirely", () => {
	const turn = '<recalled-background source="munin">\nonly block\n</recalled-background>'
	const jsonl = [userLine(turn), userLine("a real turn that should survive intact")].join("\n")
	const md = transcriptToMarkdown(jsonl, { name: "s" })
	assert.ok(md.includes("a real turn that should survive intact"))
	assert.ok(!md.includes("only block"))
})

test("private blocks and norwegian ids never reach imported markdown", () => {
	const jsonl = userLine("husk <private>kona heter X</private> og fnr 01819010001")
	const md = transcriptToMarkdown(jsonl, { name: "s" })
	assert.ok(!md.includes("kona heter"))
	assert.ok(!md.includes("01819010001"))
	assert.ok(md.includes("husk"))
})
