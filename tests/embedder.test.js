import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { createEmbedder } from "../src/embedder.js"

const model = "org/model"
const modelRevision = "abc123"

async function makeDataDir(t, { cached }) {
	const dataDir = await mkdtemp(path.join(tmpdir(), "munin-embedder-"))
	t.after(() => rm(dataDir, { recursive: true, force: true }))
	if (cached) {
		const folder = path.join(dataDir, "models", modelRevision, model)
		await mkdir(folder, { recursive: true })
		await writeFile(path.join(folder, "tokenizer_config.json"), "{}")
	}
	return dataDir
}

// Stands in for @huggingface/transformers and records how it was called.
// Each entry in failures makes one call throw, in order.
// An allowed download writes the tokenizer file, like the real library does.
function fakeLibrary({ failures = [], hasTokenizer = true } = {}) {
	const calls = []
	const env = { allowRemoteModels: true }
	async function pipeline(task, name) {
		calls.push({ task, name, remote: env.allowRemoteModels })
		const failure = failures[calls.length - 1]
		if (failure) throw new Error(failure)
		if (env.allowRemoteModels && hasTokenizer) {
			await mkdir(path.join(env.cacheDir, name), { recursive: true })
			await writeFile(path.join(env.cacheDir, name, "tokenizer_config.json"), "{}")
		}
		return async () => ({ tolist: () => [[1, 0]] })
	}
	return { calls, env, loadLibrary: async () => ({ env, pipeline }) }
}

test("createEmbedder stays offline when the pinned model is cached", async (t) => {
	const dataDir = await makeDataDir(t, { cached: true })
	const { calls, loadLibrary } = fakeLibrary()
	const embed = await createEmbedder({ model, modelRevision, dataDir }, { loadLibrary })
	assert.deepEqual(await embed(["hi"]), [[1, 0]])
	assert.deepEqual(calls, [{ task: "feature-extraction", name: model, remote: false }])
})

test("createEmbedder downloads from the pinned revision on a cold cache", async (t) => {
	const dataDir = await makeDataDir(t, { cached: false })
	const { calls, env, loadLibrary } = fakeLibrary()
	await createEmbedder({ model, modelRevision, dataDir }, { loadLibrary })
	assert.deepEqual(calls, [{ task: "feature-extraction", name: model, remote: true }])
	assert.equal(env.remotePathTemplate, "{model}/resolve/abc123/")
	assert.equal(env.cacheDir, path.join(dataDir, "models", modelRevision))
})

test("createEmbedder treats a changed pin as a cold cache", async (t) => {
	const dataDir = await makeDataDir(t, { cached: true })
	const { calls, loadLibrary } = fakeLibrary()
	await createEmbedder({ model, modelRevision: "def456", dataDir }, { loadLibrary })
	assert.equal(calls[0].remote, true)
})

test("createEmbedder never downloads when offlineOnly is set", async (t) => {
	const dataDir = await makeDataDir(t, { cached: false })
	const { calls, loadLibrary } = fakeLibrary()
	await assert.rejects(
		createEmbedder({ model, modelRevision, dataDir }, { offlineOnly: true, loadLibrary }),
		/tokenizer_config.json not found in/
	)
	assert.deepEqual(calls, [])
})

test("createEmbedder fetches the missing files when the cached model is incomplete", async (t) => {
	const dataDir = await makeDataDir(t, { cached: true })
	const { calls, loadLibrary } = fakeLibrary({ failures: ["model.onnx not found"] })
	await createEmbedder({ model, modelRevision, dataDir }, { loadLibrary })
	assert.deepEqual(
		calls.map((call) => call.remote),
		[false, true]
	)
})

test("createEmbedder names the cause and the folder when the retry fails too", async (t) => {
	const dataDir = await makeDataDir(t, { cached: true })
	const { loadLibrary } = fakeLibrary({ failures: ["bad file", "bad file"] })
	await assert.rejects(
		createEmbedder({ model, modelRevision, dataDir }, { loadLibrary }),
		(error) =>
			error.message.includes("bad file") &&
			error.message.includes(path.join("models", modelRevision, model)) &&
			!error.message.includes(homedir())
	)
})

test("createEmbedder never retries online when offlineOnly is set", async (t) => {
	const dataDir = await makeDataDir(t, { cached: true })
	const { calls, loadLibrary } = fakeLibrary({ failures: ["bad file"] })
	await assert.rejects(
		createEmbedder({ model, modelRevision, dataDir }, { offlineOnly: true, loadLibrary }),
		/bad file/
	)
	assert.equal(calls.length, 1)
})

test("createEmbedder loads a model from a local folder without going online", async (t) => {
	const dataDir = await makeDataDir(t, { cached: false })
	const localModel = path.join(dataDir, "my-model")
	await mkdir(localModel)
	await writeFile(path.join(localModel, "tokenizer_config.json"), "{}")
	const { calls, loadLibrary } = fakeLibrary()
	await createEmbedder(
		{ model: localModel, modelRevision, dataDir },
		{ offlineOnly: true, loadLibrary }
	)
	assert.deepEqual(calls, [{ task: "feature-extraction", name: localModel, remote: false }])
})

test("createEmbedder never goes online for a broken local folder", async (t) => {
	const dataDir = await makeDataDir(t, { cached: false })
	const { calls, loadLibrary } = fakeLibrary()
	await assert.rejects(
		createEmbedder({ model: path.join(dataDir, "gone"), modelRevision, dataDir }, { loadLibrary }),
		/^Error: model folder not found: /
	)
	const empty = path.join(dataDir, "empty")
	await mkdir(empty)
	await assert.rejects(
		createEmbedder({ model: empty, modelRevision, dataDir }, { loadLibrary }),
		/tokenizer_config.json not found in/
	)
	assert.deepEqual(calls, [])
})

test("createEmbedder only suggests deleting a model folder that was already there", async (t) => {
	const failures = ["not found"]
	const cold = await makeDataDir(t, { cached: false })
	await assert.rejects(
		createEmbedder({ model, modelRevision, dataDir: cold }, fakeLibrary({ failures })),
		(error) =>
			/"model" in your config.*"modelRevision"/.test(error.message) && !/delete/.test(error.message)
	)

	// A download that stopped halfway leaves a folder without a tokenizer.
	const half = await makeDataDir(t, { cached: false })
	await mkdir(path.join(half, "models", modelRevision, model), { recursive: true })
	await assert.rejects(
		createEmbedder({ model, modelRevision, dataDir: half }, fakeLibrary({ failures })),
		/delete .*model and try again/
	)
})

test("createEmbedder says so when a downloaded model has no tokenizer", async (t) => {
	const dataDir = await makeDataDir(t, { cached: false })
	const { loadLibrary } = fakeLibrary({ hasTokenizer: false })
	await assert.rejects(
		createEmbedder({ model, modelRevision, dataDir }, { loadLibrary }),
		/tokenizer_config.json not found/
	)
})
