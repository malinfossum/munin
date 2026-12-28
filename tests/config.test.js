import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import os, { homedir, tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
	hideHome,
	normalizeImportSource,
	normalizeSource,
	resolveModel,
	userConfigDir,
	userDataDir,
} from "../src/config.js"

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

// A container user without an account entry has no home folder, and Node throws.
test("the configured folders work without a home folder", (t) => {
	t.mock.method(os, "homedir", () => {
		throw new Error("no home folder")
	})
	syncBuiltinESMExports()
	t.after(() => {
		t.mock.restoreAll()
		syncBuiltinESMExports()
	})
	const xdg = { XDG_CONFIG_HOME: "/cfg", XDG_DATA_HOME: "/data" }
	assert.equal(userConfigDir(xdg, "linux"), path.join("/cfg", "munin"))
	assert.equal(userDataDir(xdg, "linux"), path.join("/data", "munin"))
	const windows = { APPDATA: "C:/Roaming", LOCALAPPDATA: "C:/Local" }
	assert.equal(userConfigDir(windows, "win32"), path.join("C:/Roaming", "munin"))
	assert.equal(userDataDir(windows, "win32"), path.join("C:/Local", "munin"))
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
})

test("hideHome replaces the home folder in any case and with either slash", () => {
	const home = "C:\\Users\\Kari"
	assert.equal(hideHome("not found in C:\\Users\\Kari\\m", home), "not found in ~\\m")
	assert.equal(hideHome('open "c:/users/kari/m"', home), 'open "~/m"')
	assert.equal(hideHome("C:\\Users\\Kari.", home), "~.")
	assert.equal(hideHome("at /home/kari/m and /home/kari", "/home/kari/"), "at ~/m and ~")
})

test("hideHome leaves other folders alone", () => {
	assert.equal(hideHome("/home/karianne/m", "/home/kari"), "/home/karianne/m")
	assert.equal(hideHome("/mnt/home/kari/m", "/home/kari"), "/mnt/home/kari/m")
	assert.equal(hideHome("/srv/m", "/"), "/srv/m")
	assert.equal(hideHome("C:\\m", "C:\\"), "C:\\m")
})
