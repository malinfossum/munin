import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import os, { homedir, tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
	fingerprintModel,
	hideHome,
	hideUserName,
	loadConfig,
	normalizeImportSource,
	normalizeSource,
	resolveModel,
	userConfigDir,
	userDataDir,
} from "../src/config.js"

// A container user without an account entry has no home folder, and Node throws.
function removeHome(t) {
	t.mock.method(os, "homedir", () => {
		throw new Error("no home folder")
	})
	syncBuiltinESMExports()
	t.after(() => {
		t.mock.restoreAll()
		syncBuiltinESMExports()
	})
}

test("a plain string source gets weight 1", () => {
	const source = normalizeSource("C:/memory")
	assert.equal(source.path, "C:/memory")
	assert.equal(source.weight, 1)
})

test("an object source keeps its weight", () => {
	assert.equal(normalizeSource({ path: "C:/imported", weight: 0.5 }).weight, 0.5)
})

test("a source without a path is rejected", () => {
	assert.throws(() => normalizeSource({ weight: 2 }), /path/)
})

test("importSources entries normalize like sources but carry no weight", () => {
	assert.equal(normalizeImportSource("C:/transcripts").path, "C:/transcripts")
	assert.equal(normalizeImportSource({ path: "C:/transcripts" }).weight, undefined)
	assert.throws(() => normalizeImportSource({}), /path/)
})

test("a source marked imported keeps its flag through normalization", () => {
	assert.equal(normalizeSource({ path: "C:/transcripts", imported: true }).imported, true)
	assert.equal(normalizeSource("C:/memory").imported, false)
})

// Installed as a package, Munin must keep the user's config and index
// outside node_modules — npm update replaces package contents, and that
// would silently destroy an index that took minutes to build.
test("windows puts config in APPDATA and the index in LOCALAPPDATA", () => {
	const env = { APPDATA: "C:/Users/x/AppData/Roaming", LOCALAPPDATA: "C:/Users/x/AppData/Local" }
	assert.equal(userConfigDir(env, "win32", "C:/Users/x"), path.join(env.APPDATA, "munin"))
	assert.equal(userDataDir(env, "win32", "C:/Users/x"), path.join(env.LOCALAPPDATA, "munin"))
})

test("XDG variables win on other platforms", () => {
	const env = { XDG_CONFIG_HOME: "/home/x/cfg", XDG_DATA_HOME: "/home/x/data" }
	assert.equal(userConfigDir(env, "linux", "/home/x"), path.join("/home/x/cfg", "munin"))
	assert.equal(userDataDir(env, "linux", "/home/x"), path.join("/home/x/data", "munin"))
})

test("without XDG variables the spec defaults apply", () => {
	assert.equal(userConfigDir({}, "linux", "/home/x"), path.join("/home/x", ".config", "munin"))
	assert.equal(
		userDataDir({}, "linux", "/home/x"),
		path.join("/home/x", ".local", "share", "munin")
	)
})

test("the configured folders work without a home folder", (t) => {
	removeHome(t)
	const xdg = { XDG_CONFIG_HOME: "/cfg", XDG_DATA_HOME: "/data" }
	assert.equal(userConfigDir(xdg, "linux"), path.join("/cfg", "munin"))
	assert.equal(userDataDir(xdg, "linux"), path.join("/data", "munin"))
	const windows = { APPDATA: "C:/Roaming", LOCALAPPDATA: "C:/Local" }
	assert.equal(userConfigDir(windows, "win32"), path.join("C:/Roaming", "munin"))
	assert.equal(userDataDir(windows, "win32"), path.join("C:/Local", "munin"))
})

test("a missing home folder is explained when it is needed", (t) => {
	removeHome(t)
	assert.throws(() => userConfigDir({}, "linux"), /no home folder.*XDG_CONFIG_HOME/)
	assert.throws(() => userDataDir({}, "linux"), /no home folder.*XDG_DATA_HOME/)
	assert.throws(() => normalizeSource("~/notes"), /"~\/notes".*full path/)
})

// A project must not be able to supply the config, and with it the model.
test("a relative XDG folder is ignored, like the XDG spec says", () => {
	const env = { XDG_CONFIG_HOME: ".config", XDG_DATA_HOME: "data" }
	assert.equal(userConfigDir(env, "linux", "/home/x"), path.join("/home/x", ".config", "munin"))
	assert.equal(
		userDataDir(env, "linux", "/home/x"),
		path.join("/home/x", ".local", "share", "munin")
	)
})

test("windows falls back to the home directory when APPDATA is unset", () => {
	assert.equal(
		userConfigDir({}, "win32", "C:/Users/x"),
		path.join("C:/Users/x", ".config", "munin")
	)
	assert.equal(
		userDataDir({}, "win32", "C:/Users/x"),
		path.join("C:/Users/x", ".local", "share", "munin")
	)
})

async function makeConfigDir(t) {
	const configDir = await mkdtemp(path.join(tmpdir(), "munin-config-"))
	t.after(() => rm(configDir, { recursive: true, force: true }))
	return configDir
}

test("a hub name stays a hub name", async (t) => {
	const configDir = await makeConfigDir(t)
	for (const name of ["Xenova/all-MiniLM-L6-v2", "gpt2", "org/model.v1_5"]) {
		assert.equal(resolveModel(name, configDir), name)
	}
})

test("a relative model folder resolves from the config folder, however it is written", async (t) => {
	const configDir = await makeConfigDir(t)
	const written = [
		".",
		"..",
		"./my-model",
		"../my-model",
		"models/vendor/my-model",
		"my-model/",
		"my model",
		".models/my-model",
		"modeller/språk",
	]
	for (const folder of written) {
		assert.equal(resolveModel(folder, configDir), path.resolve(configDir, folder))
	}
})

test("an absolute model folder is kept", async (t) => {
	const configDir = await makeConfigDir(t)
	const folder = path.join(configDir, "elsewhere", "my-model")
	assert.equal(resolveModel(folder, configDir), folder)
	assert.equal(resolveModel(folder + path.sep, configDir), folder)
})

test("a model folder may start with ~", async (t) => {
	const configDir = await makeConfigDir(t)
	assert.equal(resolveModel("~/my-model", configDir), path.join(homedir(), "my-model"))
	assert.equal(resolveModel("~", configDir), homedir())
})

test("a model name that also fits a folder means the folder when it exists", async (t) => {
	const configDir = await makeConfigDir(t)
	assert.equal(resolveModel("vendor/my-model", configDir), "vendor/my-model")
	const folder = path.join(configDir, "vendor", "my-model")
	await mkdir(folder, { recursive: true })
	assert.equal(resolveModel("vendor/my-model", configDir), folder)
})

const onWindows = { skip: process.platform !== "win32" && "Windows path forms" }

test("every Windows way to write a model folder works", onWindows, () => {
	const configDir = "C:\\cfg"
	assert.equal(resolveModel("vendor\\my-model", configDir), "C:\\cfg\\vendor\\my-model")
	assert.equal(resolveModel(".\\my-model", configDir), "C:\\cfg\\my-model")
	assert.equal(resolveModel("~\\my-model", configDir), path.join(homedir(), "my-model"))
	assert.equal(resolveModel("D:/models/my-model", configDir), "D:\\models\\my-model")
	assert.equal(
		resolveModel("\\\\server\\share\\my-model", configDir),
		"\\\\server\\share\\my-model"
	)
	assert.equal(resolveModel("\\\\?\\D:\\my-model", configDir), "D:\\my-model")
	assert.equal(
		resolveModel("\\\\?\\UNC\\server\\share\\my-model", configDir),
		"\\\\server\\share\\my-model"
	)
	assert.equal(resolveModel("//?/D:/my-model", configDir), "D:\\my-model")
	assert.equal(
		resolveModel("//?/UNC/server/share/my-model", configDir),
		"\\\\server\\share\\my-model"
	)
})

// \\?\Volume{...} takes no forward slashes, \\.\Volume{...} does.
test("a Windows volume path gets the form that takes forward slashes", onWindows, () => {
	const folder = "\\\\?\\Volume{0a1b2c3d-0000-0000-0000-100000000000}\\my-model"
	assert.equal(resolveModel(folder, "C:\\cfg"), folder.replace("?", "."))
})

async function makeModelFolder(t) {
	const folder = path.join(await makeConfigDir(t), "my-model")
	await mkdir(path.join(folder, "onnx"), { recursive: true })
	await writeFile(path.join(folder, "config.json"), "{}")
	await writeFile(path.join(folder, "onnx", "model.onnx"), "weights")
	return folder
}

test("a model folder keeps its fingerprint until a model file changes", async (t) => {
	const folder = await makeModelFolder(t)
	const before = fingerprintModel(folder)
	assert.match(before, /^local-[0-9a-f]{12}$/)
	await writeFile(path.join(folder, ".DS_Store"), "x")
	await writeFile(path.join(folder, "trainer_state.json"), "{}")
	await writeFile(path.join(folder, "onnx", ".DS_Store"), "x")
	assert.equal(fingerprintModel(folder), before)

	await writeFile(path.join(folder, "onnx", "model.onnx"), "longer weights")
	const resized = fingerprintModel(folder)
	assert.notEqual(resized, before)

	// Same size, new time: a retrained model often has exactly as many bytes.
	await utimes(path.join(folder, "config.json"), new Date(0), new Date(0))
	assert.notEqual(fingerprintModel(folder), resized)
})

test("weights in a separate file count, also behind an unreadable entry", async (t) => {
	const folder = await makeModelFolder(t)
	// A dangling link, first in the folder. Tools leave these in model caches.
	await symlink(path.join(folder, "gone"), path.join(folder, "onnx", "a.onnx"), "junction")
	for (const name of ["model.onnx.data", "model.onnx_data_1", "model.data", "weights.bin"]) {
		await writeFile(path.join(folder, "onnx", name), "old")
		const before = fingerprintModel(folder)
		await writeFile(path.join(folder, "onnx", name), "newer")
		assert.notEqual(fingerprintModel(folder), before, name)
	}
})

test("a missing model folder has a fingerprint too, so the embedder can report it", async (t) => {
	const configDir = await makeConfigDir(t)
	assert.match(fingerprintModel(path.join(configDir, "gone")), /^local-/)
})

test("loadConfig pins a model folder by its files and a hub model by modelRevision", async (t) => {
	const folder = await makeModelFolder(t)
	const root = path.dirname(folder)
	const base = { sources: ["~/notes"], model: "org/model", modelRevision: "abc123" }
	await writeFile(path.join(root, "munin.config.json"), JSON.stringify(base))
	await writeFile(path.join(root, "munin.config.local.json"), "{}")
	assert.equal((await loadConfig(root)).modelRevision, "abc123")

	// The shipped pin is a commit of the shipped model, so it can't follow along.
	const localConfig = path.join(root, "munin.config.local.json")
	await writeFile(localConfig, JSON.stringify({ model: "org/other" }))
	assert.equal((await loadConfig(root)).modelRevision, "main")
	await writeFile(localConfig, JSON.stringify({ model: "org/other", modelRevision: "def456" }))
	assert.equal((await loadConfig(root)).modelRevision, "def456")

	await writeFile(localConfig, JSON.stringify({ model: "./my-model", modelRevision: "def456" }))
	const config = await loadConfig(root)
	assert.equal(config.model, folder)
	assert.equal(config.modelRevision, fingerprintModel(folder))
})

// Indexing the default folder instead would read a folder the user did not pick.
test("a config that cannot be read is an error, not a missing config", async (t) => {
	const { root, localConfig } = await makeCheckout(t)
	// A folder in the file's place fails to read on every platform.
	await mkdir(localConfig)
	// The full path, because the shipped config and the user's share a name.
	await assert.rejects(loadConfig(root), { message: `could not read ${localConfig} (EISDIR)` })
})

test("a config behind a broken link is an error, not a missing config", async (t) => {
	const { root, localConfig } = await makeCheckout(t)
	try {
		await symlink(path.join(root, "gone"), localConfig, "junction")
	} catch {
		t.skip("cannot create links in this environment")
		return
	}
	await assert.rejects(loadConfig(root), { message: `could not read ${localConfig} (ENOENT)` })
})

// The user's own config is there, only out of reach.
test("a config folder behind a broken link is an error, not a missing config", async (t) => {
	const { root } = await makeCheckout(t)
	const { APPDATA, XDG_CONFIG_HOME } = process.env
	t.after(() => setEnv({ APPDATA, XDG_CONFIG_HOME }))
	const configHome = path.join(root, "home")
	await mkdir(configHome)
	try {
		await symlink(path.join(root, "gone"), path.join(configHome, "munin"), "junction")
	} catch {
		t.skip("cannot create links in this environment")
		return
	}
	setEnv({ APPDATA: configHome, XDG_CONFIG_HOME: configHome })
	const config = path.join(configHome, "munin", "munin.config.json")
	await assert.rejects(loadConfig(root), { message: `could not read ${config} (ENOENT)` })
})

test("a config that is not a JSON object is an error", async (t) => {
	const { root, localConfig } = await makeCheckout(t)
	for (const content of ["null", "false", '["~/mine"]', '"~/mine"', "{"]) {
		await writeFile(localConfig, content)
		await assert.rejects(
			loadConfig(root),
			{ message: `${localConfig} is not a valid JSON object` },
			`content: ${content}`
		)
	}
})

// Windows PowerShell 5.1 puts a byte order mark first when it saves as UTF-8.
test("a config saved with a byte order mark is read", async (t) => {
	const { root, localConfig } = await makeCheckout(t)
	await writeFile(localConfig, '\uFEFF{"sources": ["/mine"]}')
	assert.equal((await loadConfig(root)).sources[0].path, "/mine")
})

// Windows PowerShell 5.1 saves as UTF-16 with >, and as ANSI with Set-Content.
test("a config in another encoding is an error that says so", async (t) => {
	const { root, localConfig } = await makeCheckout(t)
	const text = '{"sources": ["/blåbær"]}'
	for (const encoding of ["utf16le", "latin1"]) {
		await writeFile(localConfig, Buffer.from(text, encoding))
		await assert.rejects(
			loadConfig(root),
			{ message: `${localConfig} is not saved as UTF-8` },
			encoding
		)
	}
})

// Containers can set the home folder to /dev/null, and no path under a file exists.
test("the defaults apply when there is no config of the user's own", async (t) => {
	const { root, baseConfig } = await makeCheckout(t)
	const { APPDATA, XDG_CONFIG_HOME } = process.env
	t.after(() => setEnv({ APPDATA, XDG_CONFIG_HOME }))
	for (const configHome of [path.join(root, "gone"), baseConfig]) {
		setEnv({ APPDATA: configHome, XDG_CONFIG_HOME: configHome })
		assert.equal((await loadConfig(root)).sources[0].path, "/notes")
	}
})

async function makeCheckout(t) {
	const root = await makeConfigDir(t)
	const baseConfig = path.join(root, "munin.config.json")
	await writeFile(baseConfig, JSON.stringify({ sources: ["/notes"], model: "org/model" }))
	return { root, baseConfig, localConfig: path.join(root, "munin.config.local.json") }
}

function setEnv(values) {
	for (const [name, value] of Object.entries(values)) {
		if (value === undefined) delete process.env[name]
		else process.env[name] = value
	}
}

test("hideHome replaces the home folder in any case and with either slash", () => {
	const home = "C:\\Users\\Kari"
	assert.equal(hideHome("not found in C:\\Users\\Kari\\m", home), "not found in ~\\m")
	assert.equal(hideHome('open "c:/users/kari/m"', home), 'open "~/m"')
	assert.equal(hideHome("C:\\Users\\Kari.", home), "~.")
	assert.equal(hideHome("C:\\Users\\Kari... Try again", home), "~... Try again")
	assert.equal(hideHome("at /home/kari/m and /home/kari", "/home/kari/"), "at ~/m and ~")
})

test("hideHome hides the username in a sibling folder but keeps the path apart", () => {
	assert.equal(hideHome("/home/kari.old/m", "/home/kari"), "/home/~.old/m")
	assert.equal(hideHome("C:/Users/Kari.WORK/m", "C:\\Users\\Kari"), "C:/Users/~.WORK/m")
	assert.equal(hideHome("C:\\Users\\Kari-old\\m", "C:\\Users\\Kari"), "C:\\Users\\~-old\\m")
	assert.equal(hideHome("/home/kari_x/m", "/home/kari"), "/home/~_x/m")
	assert.equal(hideHome("/home/kari-/m", "/home/kari"), "/home/~-/m")
	assert.equal(hideHome("/home/kari.-old/m", "/home/kari"), "/home/~.-old/m")
	assert.equal(hideHome("/home/karianne/m", "/home/kari"), "/home/~anne/m")
	assert.equal(hideHome("C:\\Users\\Kari2", "C:\\Users\\Kari"), "C:\\Users\\~2")
})

// Claude Code names a project folder after its path, with a dash for every
// character that is not a letter or digit.
test("hideHome hides the home folder in a dashed project name", () => {
	const home = "C:\\Users\\Kari"
	assert.equal(hideHome("C--Users-Kari-code/a.jsonl", home), "~-code/a.jsonl")
	assert.equal(hideHome("src1--c--users-kari--a.jsonl.md", home), "src1--~--a.jsonl.md")
	assert.equal(hideHome("backup-C--Users-Kari-code", home), "backup-~-code")
	assert.equal(hideHome("old_C--Users-Kari-code", home), "old_~-code")
	assert.equal(hideHome("C--Users-Karianne-code", home), "C--Users-~anne-code")
	assert.equal(hideHome("C--Users-Kari-N-code", "C:\\Users\\Kari.N"), "~-code")
	assert.equal(hideHome("C--Users-K-re-code", "C:\\Users\\Kåre"), "~-code")
	assert.equal(
		hideHome("/home/kari/.claude/projects/-home-kari-code", "/home/kari/"),
		"~/.claude/projects/~-code"
	)
	assert.equal(hideHome("src1---home-kari-code--a.md", "/home/kari"), "src1--~-code--a.md")
	assert.equal(hideHome("stay-at-home-kari", "/home/kari"), "stay-at-home-kari")
})

// For names that hold only a part of a path, such as "backup/kari".
test("hideUserName hides the home folder's own name at the start of a word", () => {
	const hide = (text) => hideUserName(text, "/home/kari")
	assert.equal(hide("kari/a"), "~/a")
	assert.equal(hide("src1--backup-Kari"), "src1--backup-~")
	assert.equal(hide(".kari-old"), ".~-old")
	assert.equal(hide("karianne"), "~anne")
	assert.equal(hide("sakari"), "sakari")
	assert.equal(hideUserName("kari.n/a", "C:\\Users\\Kari.N"), "~/a")
	// Claude Code writes a dash for every character that is not a letter or digit.
	assert.equal(hideUserName("D--backup-Kari-N-tea", "C:\\Users\\Kari.N"), "D--backup-~-tea")
	assert.equal(hideUserName("-mnt-k-re-tea", "/home/kåre"), "-mnt-~-tea")
	assert.equal(hideUserName("-mnt--tea", "/home/李明"), "-mnt--tea")
	// As in hideHome, a home directly under the root names nobody.
	assert.equal(hideUserName("application", "/app"), "application")
})

// Libraries follow links, so an error can name the folder behind a linked home.
test("hideHome also hides the folder a linked home points to", async (t) => {
	const dir = await realpath(await makeConfigDir(t))
	const real = path.join(dir, "disk", "kari")
	const home = path.join(dir, "home")
	await mkdir(real, { recursive: true })
	await symlink(real, home, "junction")
	assert.equal(
		hideHome(`${path.join(real, "m")} and ${path.join(home, "m")}`, home),
		`~${path.sep}m and ~${path.sep}m`
	)
})

test("hideUserName hides the longer name first, also when its path is shorter", async (t) => {
	const dir = await realpath(await makeConfigDir(t))
	const real = path.join(dir, "a-long-folder-name", "kari")
	const home = path.join(dir, "kari-nordmann")
	await mkdir(real, { recursive: true })
	await symlink(real, home, "junction")
	assert.equal(hideUserName("old-kari-nordmann-tea", home), "old-~-tea")
})

// Hiding "kari" first would leave the rest of "kari-nordmann" readable.
test("hideHome hides the whole name when a linked home extends the real one", async (t) => {
	const dir = await realpath(await makeConfigDir(t))
	const real = path.join(dir, "kari")
	const home = path.join(dir, "kari-nordmann")
	await mkdir(real)
	await symlink(real, home, "junction")
	assert.equal(
		hideHome(`${path.join(real, "m")} and ${path.join(home, "m")}`, home),
		`~${path.sep}m and ~${path.sep}m`
	)
})

test("hideHome is not fooled by extra slashes in a linked home", async (t) => {
	const dir = await realpath(await makeConfigDir(t))
	const real = path.join(dir, "kari-n")
	const home = path.join(dir, "kari")
	await mkdir(real)
	await symlink(real, home, "junction")
	assert.equal(hideHome(path.join(real, "m"), `${home}///`), `~${path.sep}m`)
})

test("hideHome leaves the text alone when there is no home folder", (t) => {
	removeHome(t)
	assert.equal(hideHome("/srv/m not found"), "/srv/m not found")
})

test("hideHome leaves other folders alone", () => {
	assert.equal(hideHome("/mnt/home/kari/m", "/home/kari"), "/mnt/home/kari/m")
	assert.equal(hideHome("/srv/m", "/"), "/srv/m")
	assert.equal(hideHome("C:\\m", "C:\\"), "C:\\m")
	// Directly under the root there is no folder of homes, only neighbors.
	assert.equal(hideHome("/app/m and /apps/m and /app-old", "/app"), "~/m and /apps/m and /app-old")
	assert.equal(hideHome("notes--app.md", "/app"), "notes--app.md")
})
