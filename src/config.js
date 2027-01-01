import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { NotUtf8Error, readText } from "./text.js"

const projectRoot = fileURLToPath(new URL("..", import.meta.url))

const SET_FOLDERS = "set XDG_CONFIG_HOME and XDG_DATA_HOME to full paths"

// Where a user's own config and index live once Munin is installed as a
// package. They must not sit inside the package directory: npm update
// replaces its contents, which would wipe an index that takes minutes to
// build. Platform arguments are injected so the rules stay testable.
// The home folder is only looked up when it is needed, because a container user
// can lack one.
export function userConfigDir(env = process.env, platform = process.platform, home) {
	if (platform === "win32" && env.APPDATA) return path.join(env.APPDATA, "munin")
	if (isFullPath(env.XDG_CONFIG_HOME)) return path.join(env.XDG_CONFIG_HOME, "munin")
	return path.join(home ?? requireHome(SET_FOLDERS), ".config", "munin")
}

export function userDataDir(env = process.env, platform = process.platform, home) {
	if (platform === "win32" && env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, "munin")
	if (isFullPath(env.XDG_DATA_HOME)) return path.join(env.XDG_DATA_HOME, "munin")
	return path.join(home ?? requireHome(SET_FOLDERS), ".local", "share", "munin")
}

// The XDG spec says to ignore relative paths. They would also start from the
// working directory, and let a project supply the config.
function isFullPath(folder) {
	return folder !== undefined && path.isAbsolute(folder)
}

function requireHome(advice) {
	const home = orNull(homedir)
	if (!home) throw new Error(`no home folder found: ${advice}`)
	return home
}

// munin.config.json is the committed default. The override is
// munin.config.local.json next to it in a git checkout, or
// munin.config.json in the user config dir for an installed copy — and
// the presence of the checkout file is what picks between them, so
// working on Munin never reads or writes the installed copy's index.
export async function loadConfig(root = projectRoot) {
	const base = await readConfigFile(path.join(root, "munin.config.json"))
	if (!base) throw new Error("munin.config.json not found in the project root")
	const checkoutLocal = path.join(root, "munin.config.local.json")
	const isCheckout = entryExists(checkoutLocal)
	const localPath = isCheckout ? checkoutLocal : path.join(userConfigDir(), "munin.config.json")
	const local = await readConfigFile(localPath)
	const config = { ...base, ...local }

	if (!Array.isArray(config.sources) || config.sources.length === 0) {
		throw new Error('config needs at least one entry in "sources"')
	}
	if (typeof config.model !== "string" || config.model.length === 0) {
		throw new Error('config needs a "model" name')
	}

	config.model = resolveModel(config.model, local?.model ? path.dirname(localPath) : root)
	config.sources = config.sources.map(normalizeSource)
	config.topK = config.topK ?? 5
	config.minScore = config.minScore ?? 0.3
	config.semanticWeight = config.semanticWeight ?? 0.7
	config.keywordWeight = config.keywordWeight ?? 0.3
	config.recencyWeight = config.recencyWeight ?? 0.05
	config.recencyHalfLifeDays = config.recencyHalfLifeDays ?? 90
	// The shipped pin is a commit of the shipped model and exists nowhere else.
	const revision = config.model === base.model ? config.modelRevision : local?.modelRevision
	config.modelRevision = path.isAbsolute(config.model)
		? fingerprintModel(config.model)
		: (revision ?? "main")
	config.importSources = (config.importSources ?? []).map(normalizeImportSource)
	config.importedWeight = config.importedWeight ?? 0.25
	config.contextMinScore = config.contextMinScore ?? 0.45
	config.contextMaxChunks = config.contextMaxChunks ?? 3
	config.importedMinScore = config.importedMinScore ?? 0.5
	config.importedTopK = config.importedTopK ?? 2
	config.contextIncludeImported = config.contextIncludeImported === true
	config.dataDir = isCheckout ? path.join(root, "data") : userDataDir()
	config.importedDir = path.join(config.dataDir, "imported")
	if (existsSync(config.importedDir)) {
		config.sources.push({ path: config.importedDir, weight: config.importedWeight, imported: true })
	}
	return config
}

// Only a missing file means "no config". Any other failure is reported, because
// the defaults would index a folder the user did not pick. ENOTDIR is a path
// that runs through a file, like a home folder set to /dev/null.
async function readConfigFile(filePath) {
	let raw
	try {
		raw = await readText(filePath)
	} catch (error) {
		if (error instanceof NotUtf8Error) throw error
		const isMissing =
			error.code === "ENOTDIR" || (error.code === "ENOENT" && !isBehindBrokenLink(filePath))
		if (isMissing) return null
		throw new Error(`could not read ${filePath} (${error.code})`)
	}
	const config = parseObject(raw)
	if (!config) throw new Error(`${filePath} is not a valid JSON object`)
	return config
}

// Unlike existsSync, this also sees a link whose target is gone.
function entryExists(filePath) {
	return lstatSync(filePath, { throwIfNoEntry: false }) !== undefined
}

// The link can be the path itself or any folder above it.
function isBehindBrokenLink(target) {
	let nearest = target
	while (!entryExists(nearest) && nearest !== path.dirname(nearest)) nearest = path.dirname(nearest)
	return entryExists(nearest) && !existsSync(nearest)
}

function parseObject(raw) {
	const value = orNull(() => JSON.parse(raw))
	return typeof value === "object" && !Array.isArray(value) ? value : null
}

function expandHome(sourcePath) {
	if (sourcePath.startsWith("~")) {
		return path.join(
			requireHome(`write "${sourcePath}" as a full path in your config`),
			sourcePath.slice(1)
		)
	}
	return sourcePath
}

// Hub names follow the library's own rule (isValidHfModelId in
// @huggingface/transformers), so both agree on what is a name and what is a
// folder path.
function isHubName(name) {
	return (
		/^(\b[\w\-.]+\b\/)?\b[\w\-.]{1,96}\b$/.test(name) &&
		!name.includes("..") &&
		!name.includes("--") &&
		!name.endsWith(".git") &&
		!name.endsWith(".ipynb")
	)
}

// "model" is a hub name or a folder of the user's own, written in any way a
// path can be. A folder comes back absolute, and that is how the embedder
// tells the two apart. Relative folders resolve from the config file's folder,
// never the working directory: proactive recall runs from any project, and a
// project must not be able to supply the model. "vendor/model" fits both, so
// it means the folder when there is one.
export function resolveModel(model, configDir) {
	// Windows' long-path prefix (\\?\) allows no forward slashes, and the
	// library adds them, so an equal form that does allow them is used instead.
	const plain = model
		.replace(/^[\\/]{2}\?[\\/]UNC[\\/]/i, "\\\\")
		.replace(/^[\\/]{2}\?[\\/](?=[a-z]:)/i, "")
		.replace(/^[\\/]{2}\?[\\/]/, "\\\\.\\")
	const folder = path.resolve(configDir, expandHome(plain))
	if (!isHubName(model)) return folder
	return statSync(folder, { throwIfNoEntry: false })?.isDirectory() ? folder : model
}

// A folder has no pinned commit, so its files stand in for one: replacing them
// makes the index ask for a rebuild. Every file in onnx/ counts, because weights
// can be split into files of any name. Size and time instead of contents, because
// proactive recall runs this on every prompt. Nothing here may throw: the
// embedder reports a broken folder better.
export function fingerprintModel(folder) {
	const hash = createHash("sha256")
	const modelFiles = [
		[folder, /^(config|tokenizer|tokenizer_config)\.json$/],
		[path.join(folder, "onnx"), /^[^.]/],
	]
	for (const [dir, counts] of modelFiles) {
		for (const name of orNull(() => readdirSync(dir).sort()) ?? []) {
			if (!counts.test(name)) continue
			const info = orNull(() => statSync(path.join(dir, name)))
			hash.update(JSON.stringify([name, info?.size, info?.mtimeMs]))
		}
		hash.update("\n")
	}
	return `local-${hash.digest("hex").slice(0, 12)}`
}

function orNull(read) {
	try {
		return read()
	} catch {
		return null
	}
}

// Output may end up in a public issue, so the home folder, which holds the
// username, is shown as "~" (spec: no absolute paths leak to users). Libraries
// rewrite slashes and Windows ignores case, so both may differ from homedir().
// They also follow links, so the folder behind a linked home is hidden too.
export function hideHome(text, home = orNull(homedir)) {
	return homeFolders(home).reduce(hideFolder, text)
}

// For a name that holds only a part of a path, such as "backup/kari". There is
// no home folder to find in it, so every word that starts with the username counts.
export function hideUserName(text, home = orNull(homedir)) {
	return (
		homeFolders(home)
			.filter(hasNeighborsToHide)
			.map((folder) => path.posix.basename(folder))
			.flatMap((name) => [name, dashed(name)])
			// A name without a-z or 0-9 is only dashes, and those are everywhere.
			.filter((name) => /[^-]/.test(name))
			.sort((a, b) => b.length - a.length)
			.map(escapeRegExp)
			.reduce(
				(from, name) => from.replace(new RegExp(`(?<![\\p{L}\\p{N}])${name}`, "giu"), "~"),
				text
			)
	)
}

// The home folder and, when it is a link, the folder behind it.
function homeFolders(home) {
	// A container user without an account entry has no home folder to hide.
	if (!home) return []
	const real = orNull(() => realpathSync.native(home)) ?? home
	// Longest first: with "kari" before "kari-nordmann", the rest of the longer
	// name would stay readable. Spare slashes must not count as length.
	return [real, home]
		.map((folder) => folder.replace(/[\\/]+$/, "").replace(/[\\/]+/g, "/"))
		.sort((a, b) => b.length - a.length)
}

// "kari-old" and "karianne" are other folders than "kari", but they can hold the
// username too. Directly under the root ("/app") the neighbors are ordinary folders.
function hasNeighborsToHide(folder) {
	return folder.slice(0, Math.max(0, folder.lastIndexOf("/"))).includes("/")
}

// Claude Code names a project folder after its path, with a dash for every
// character that is not a letter or digit.
function dashed(text) {
	return text.replace(/[^a-z0-9]/gi, "-")
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function hideFolder(text, folder) {
	// A home that is a drive or filesystem root names nobody.
	if (folder === "" || /^[a-z]:$/i.test(folder)) return text
	const nameStart = folder.lastIndexOf("/") + 1
	const parent = folder.slice(0, nameStart)
	const name = folder.slice(nameStart)
	// Only the name is hidden in a neighbor, so the path stays true.
	const hideNeighbors = hasNeighborsToHide(folder)

	const hide = (from, { toPattern, notBefore, nameGoesOn }) =>
		from.replace(
			new RegExp(
				`(?<!${notBefore})(${toPattern(parent)})${toPattern(name)}(?=(${nameGoesOn})?)`,
				"giu"
			),
			(match, parentText, isNeighbor) => {
				if (!isNeighbor) return "~"
				return hideNeighbors ? `${parentText}~` : match
			}
		)

	const hidden = hide(text, {
		toPattern: (part) => escapeRegExp(part).replaceAll("/", "[\\\\/]+"),
		notBefore: "[\\p{L}\\p{N}_-]",
		// Dots need more of the name after them, because "kari." can end a sentence.
		nameGoesOn: "\\.*[\\p{L}\\p{N}_-]",
	})
	// "-app" would match inside ordinary file names.
	if (parent.length <= 1) return hidden
	// Imported files from Munin 0.8.2 and older keep the project folder's name.
	return hide(hidden, {
		toPattern: dashed,
		notBefore: "[\\p{L}\\p{N}]",
		nameGoesOn: "[\\p{L}\\p{N}]",
	})
}

// A source is "~/path" or { "path": "~/path", "weight": 0.8 } — curated
// memory outranks imported material via the weight multiplier (spec M2/M4).
export function normalizeSource(entry) {
	const source = typeof entry === "string" ? { path: entry } : { ...entry }
	if (typeof source.path !== "string" || source.path.length === 0) {
		throw new Error('each source needs a "path"')
	}
	return {
		path: expandHome(source.path),
		weight: source.weight ?? 1,
		imported: source.imported === true,
	}
}

// Import sources are opt-in and weightless — imported chunks always rank
// at config.importedWeight, the lowest weight in the index (spec M4).
export function normalizeImportSource(entry) {
	const source = typeof entry === "string" ? { path: entry } : { ...entry }
	if (typeof source.path !== "string" || source.path.length === 0) {
		throw new Error('each import source needs a "path"')
	}
	return { path: expandHome(source.path) }
}
