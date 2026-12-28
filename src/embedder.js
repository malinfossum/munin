import { existsSync } from "node:fs"
import path from "node:path"

// Loads the embedding model once and returns an embed function.
// Offline-first: loading from the local cache is always tried with remote
// lookups disabled, so a hub outage can never break indexing. Only when the
// offline load fails (first run, a changed pin, or missing files) is the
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

	// An absolute path is a model folder of the user's own. The library reads
	// it in place, so it never shows up in the cache and is never downloaded.
	const isLocalFolder = path.isAbsolute(model)
	const folder = isLocalFolder ? model : path.join(env.cacheDir, model)

	let extractor
	try {
		// Without its tokenizer the library loads a broken extractor instead of
		// failing, so a missing file has to count as a failed load here.
		if (!existsSync(path.join(folder, "tokenizer_config.json"))) {
			throw new Error(`no model files in ${folder}`)
		}
		extractor = await pipeline("feature-extraction", model)
	} catch (error) {
		// The hook path (spec M5) must never trigger the one-time download:
		// a cold cache means silent no-injection upstream, not a 90 MB fetch
		// riding a prompt.
		if (offlineOnly || isLocalFolder) throw error
		console.warn(
			`munin: fetching the missing model files from the pinned revision, a one-time download (${error.message})`
		)
		env.allowRemoteModels = true
		try {
			extractor = await pipeline("feature-extraction", model)
		} catch (retryError) {
			// A damaged file is never replaced, because the library reads its
			// cache before it downloads. Only deleting the folder clears it.
			throw new Error(
				`could not load the embedding model (${retryError.message}). If you are online and this keeps happening, delete ${folder} and try again`,
				{ cause: retryError }
			)
		}
	}

	return async function embed(texts) {
		const output = await extractor(texts, { pooling: "mean", normalize: true })
		return output.tolist()
	}
}
