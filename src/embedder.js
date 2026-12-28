import { existsSync } from "node:fs"
import path from "node:path"

// Loads the embedding model once and returns an embed function.
// Offline-first: loading from the local cache is always tried with remote
// lookups disabled, so a hub outage can never break indexing. Only when the
// offline load fails (first run, a changed pin, or a damaged cache) is the
// one-time download allowed. After that, runs are fully offline again. This
// keeps the spec's guarantee: the only network request Munin ever makes is
// the model download.
// loadLibrary is injected so the loading rules stay testable without a model.
export async function createEmbedder(
	{ model, modelRevision, dataDir },
	{ offlineOnly = false, loadLibrary = () => import("@huggingface/transformers") } = {}
) {
	const { env, pipeline } = await loadLibrary()
	// The pin lives in the download address and the cache folder, not in the
	// library's revision option: transformers 4.3 drops that option for
	// config.json and the tokenizer check. Those then came from "main", and
	// offline the tokenizer was never found, so every run after the first
	// one crashed.
	env.remotePathTemplate = `{model}/resolve/${encodeURIComponent(modelRevision)}/`
	env.cacheDir = path.join(dataDir, "models", modelRevision)
	env.allowRemoteModels = false

	let extractor
	try {
		// Without its tokenizer the library loads a broken extractor instead of
		// failing, so a missing file has to count as a cold cache here.
		if (!existsSync(path.join(env.cacheDir, model, "tokenizer_config.json"))) {
			throw new Error("the model is not in the local cache")
		}
		extractor = await pipeline("feature-extraction", model)
	} catch (error) {
		// The hook path (spec M5) must never trigger the one-time download:
		// a cold cache means silent no-injection upstream, not a 90 MB fetch
		// riding a prompt.
		if (offlineOnly) throw error
		console.warn(
			"munin: model not in local cache — fetching the pinned revision (one-time download)"
		)
		env.allowRemoteModels = true
		extractor = await pipeline("feature-extraction", model)
	}

	return async function embed(texts) {
		const output = await extractor(texts, { pooling: "mean", normalize: true })
		return output.tolist()
	}
}
