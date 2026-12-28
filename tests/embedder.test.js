import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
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
function fakeLibrary() {
	const calls = []
	const env = { allowRemoteModels: true }
	async function pipeline(task, name) {
		calls.push({ task, name, remote: env.allowRemoteModels })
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
		/not in the local cache/
	)
	assert.deepEqual(calls, [])
})
