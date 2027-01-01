import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { cp, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const repo = fileURLToPath(new URL("..", import.meta.url))

// A copy of Munin inside its own home folder, so the checkout's config and
// index are never touched. A stand-in replaces the embedding library.
async function makeHome(t, config) {
	const home = await mkdtemp(path.join(tmpdir(), "munin-cli-"))
	t.after(() => rm(home, { recursive: true, force: true }))
	const app = path.join(home, "app")
	await cp(path.join(repo, "src"), path.join(app, "src"), { recursive: true })
	await writeFile(path.join(app, "package.json"), '{ "type": "module" }')
	await writeFile(
		path.join(app, "munin.config.json"),
		JSON.stringify({ sources: ["~/notes"], model: "./my-model" })
	)
	await writeFile(path.join(app, "munin.config.local.json"), JSON.stringify(config))

	const library = path.join(app, "node_modules", "@huggingface", "transformers")
	await mkdir(library, { recursive: true })
	await writeFile(path.join(library, "package.json"), '{ "type": "module", "main": "index.js" }')
	await writeFile(
		path.join(library, "index.js"),
		`export const env = {}
export const pipeline = async () => async (texts) => ({ tolist: () => texts.map(() => [1, 0]) })
`
	)

	const model = path.join(app, "my-model")
	await mkdir(path.join(model, "onnx"), { recursive: true })
	await writeFile(path.join(model, "tokenizer_config.json"), "{}")
	await writeFile(path.join(model, "onnx", "model.onnx"), "weights")
	await mkdir(path.join(home, "notes"))
	await writeFile(path.join(home, "notes", "note.md"), "# Tea\n\nGreen tea at 80 degrees.\n")
	return { home, app, model }
}

function munin({ home, app, env }, ...args) {
	return new Promise((resolve) => {
		execFile(
			process.execPath,
			[path.join(app, "src", "cli.js"), ...args],
			{ env: { ...process.env, HOME: home, USERPROFILE: home, ...env } },
			(error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })
		)
	})
}

test("an error shows the home folder as ~", async (t) => {
	const home = await makeHome(t, { importSources: ["~/gone"] })
	const { code, stderr } = await munin(home, "import")
	assert.equal(code, 1)
	assert.match(stderr, /import source not found or unreadable: ~[\\/]gone/)
	assert.ok(!stderr.includes(home.home))
})

test("a skipped link shows the home folder as ~", async (t) => {
	const home = await makeHome(t, {})
	// A junction needs no admin rights on Windows. Elsewhere the type is ignored.
	await symlink(home.model, path.join(home.home, "notes", "linked"), "junction")
	const { code, stderr } = await munin(home, "index")
	assert.equal(code, 0)
	assert.match(stderr, /skipped link \(not followed\): ~[\\/]notes[\\/]linked/)
	assert.ok(!stderr.includes(home.home))
})

test("index says so when it replaces a corrupt index", async (t) => {
	const home = await makeHome(t, {})
	const first = await munin(home, "index")
	assert.equal(first.stderr, "")
	await writeFile(path.join(home.app, "data", "index.json"), "{")
	const { code, stderr } = await munin(home, "index")
	assert.equal(code, 0)
	assert.match(stderr, /the old index was corrupt, so it was rebuilt from scratch/)
})

test("index names a file it leaves out for its encoding", async (t) => {
	const home = await makeHome(t, {})
	await writeFile(path.join(home.home, "notes", "bad.md"), Buffer.from("no mark", "utf16le"))
	const { code, stderr } = await munin(home, "index")
	assert.equal(code, 0)
	assert.match(stderr, /left out, not plain UTF-8 text: ~[\\/]notes[\\/]bad\.md/)
})

test("an installed copy runs without a home folder", async (t) => {
	const home = await makeHome(t, {})
	const noHome = path.join(home.home, "no-home.mjs")
	await writeFile(
		noHome,
		`import os from "node:os"
import { syncBuiltinESMExports } from "node:module"
os.homedir = () => { throw new Error("no home folder") }
syncBuiltinESMExports()
`
	)
	const settings = path.join(home.home, "settings")
	await mkdir(path.join(settings, "munin"), { recursive: true })
	const config = path.join(settings, "munin", "munin.config.json")
	await rename(path.join(home.app, "munin.config.local.json"), config)
	await writeFile(config, JSON.stringify({ sources: [path.join(home.home, "notes")] }))
	home.env = {
		NODE_OPTIONS: `--import ${pathToFileURL(noHome)}`,
		APPDATA: settings,
		LOCALAPPDATA: path.join(home.home, "data"),
		XDG_CONFIG_HOME: settings,
		XDG_DATA_HOME: path.join(home.home, "data"),
	}
	for (const args of [["index"], ["status"], ["search", "tea"]]) {
		const { code, stderr } = await munin(home, ...args)
		assert.equal(code, 0, stderr)
	}
})

// Claude Code names a project folder after its path, username included.
test("import and search show the home folder in a project name as ~", async (t) => {
	const home = await makeHome(t, { importSources: ["~/projects"], minScore: 0 })
	const dashed = home.home.replaceAll(/[^a-z0-9]/gi, "-")
	const project = path.join(home.home, "projects", `${dashed}-code`)
	await mkdir(project, { recursive: true })
	const turn = { type: "user", timestamp: "2026-12-01", message: { content: "Tea is ready" } }
	await writeFile(path.join(project, "good.jsonl"), JSON.stringify(turn))
	await writeFile(path.join(project, "bad.jsonl"), JSON.stringify(turn))
	await munin(home, "import")
	const imported = path.join(home.app, "data", "imported")
	const [blocked] = (await readdir(imported)).filter((name) => name.endsWith("--bad.jsonl.md"))
	// A folder where the converted file should go makes that one session fail.
	await rm(path.join(imported, blocked))
	await mkdir(path.join(imported, blocked))
	await rm(path.join(imported, ".sentinel.json"))
	// Left by an older Munin, which named files without the hash.
	await writeFile(path.join(imported, `${dashed}-code--good.jsonl.md`), "# Old\n\nTea was ready\n")

	const failed = await munin(home, "import")
	assert.match(failed.stderr, /failed to import: ~-code\/bad\.jsonl/)
	assert.match(failed.stderr, /only copy.*[\\/]imported.*: ~-code--good\.jsonl\.md/)
	assert.ok(!failed.stderr.includes(dashed))

	await munin(home, "index")
	for (const args of [["tea"], ["tea", "--json"]]) {
		const { stdout } = await munin(home, "search", ...args)
		assert.match(stdout, /[0-9a-f]{8}--good\.jsonl\.md/)
		assert.ok(!stdout.includes(dashed))
	}
})

// A backup of another home folder has the username outside the home folder's path.
test("import hides the username in a folder outside the home folder", async (t) => {
	const home = await makeHome(t, {})
	const user = path.basename(home.home)
	const backup = path.join(home.app, "backup")
	await writeFile(
		path.join(home.app, "munin.config.local.json"),
		JSON.stringify({ importSources: [backup] })
	)
	const imported = path.join(home.app, "data", "imported")
	await mkdir(imported, { recursive: true })
	const turn = { type: "user", message: { content: "Tea is ready" } }
	// The last one starts like a new name: 8 characters that can be hex, and two dashes.
	for (const folder of [user, `old-${user}`, `20260514--${user}`]) {
		await mkdir(path.join(backup, folder), { recursive: true })
		await writeFile(path.join(backup, folder, "abc.jsonl"), JSON.stringify(turn))
		await writeFile(path.join(imported, `${folder}--abc.jsonl.md`), "# Old\n")
	}
	const first = await munin(home, "import")
	assert.match(first.stderr, /: ~--abc\.jsonl\.md/)
	assert.match(first.stderr, /: old-~--abc\.jsonl\.md/)
	assert.match(first.stderr, /: 20260514--~--abc\.jsonl\.md/)
	assert.ok(!first.stderr.includes(user), first.stderr)

	await rm(path.join(imported, ".sentinel.json"))
	for (const name of await readdir(imported)) {
		if (!/^[0-9a-f]{8}--abc/.test(name)) continue
		await rm(path.join(imported, name))
		await mkdir(path.join(imported, name))
	}
	const failed = await munin(home, "import")
	assert.match(failed.stderr, /failed to import: ~\/abc\.jsonl/)
	assert.match(failed.stderr, /failed to import: old-~\/abc\.jsonl/)
	assert.match(failed.stderr, /failed to import: 20260514--~\/abc\.jsonl/)
	assert.ok(!failed.stderr.includes(user), failed.stderr)
})

test("import names the file of a session without text left, and its folder", async (t) => {
	const home = await makeHome(t, { importSources: ["~/projects"] })
	const project = path.join(home.home, "projects", "tea")
	await mkdir(project, { recursive: true })
	const turn = (content) => JSON.stringify({ type: "user", message: { content } })
	await writeFile(path.join(project, "hidden.jsonl"), turn("Tea is ready"))
	await munin(home, "import")

	await writeFile(path.join(project, "hidden.jsonl"), turn("<private>Tea</private>"))
	const { code, stderr } = await munin(home, "import")
	assert.equal(code, 0, stderr)
	assert.match(stderr, /no text left.*[\\/]imported.*: [0-9a-f]{8}--hidden\.jsonl\.md/)
})

test("replaced model files make search ask for a new index", async (t) => {
	const home = await makeHome(t, {})
	assert.match((await munin(home, "index")).stdout, /1 embedded, 0 reused/)
	assert.match((await munin(home, "index")).stdout, /0 embedded, 1 reused/)
	assert.match((await munin(home, "search", "tea")).stdout, /note\.md/)

	await writeFile(path.join(home.model, "onnx", "model.onnx"), "other weights")
	assert.match((await munin(home, "search", "tea")).stderr, /run "munin index" to rebuild/)
	assert.match((await munin(home, "index")).stdout, /1 embedded, 0 reused/)

	await rm(home.model, { recursive: true })
	assert.match((await munin(home, "search", "tea")).stderr, /model folder not found: ~/)
})
