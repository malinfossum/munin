# Development

How to run Munin from a checkout and test it. What it does is in the [README](../README.md), and the reasons behind the design are in the [spec](../SPEC.md).

## Run from a checkout

`node src/cli.js` and the installed `munin` command are the same entry point:

```bash
git clone https://github.com/malinfossum/munin.git
cd munin
npm install
node src/cli.js index
```

Create `munin.config.local.json` first if you also have an installed copy. That file keeps the checkout's index in `data/`, apart from the installed one ([configuration](configuration.md#where-your-config-and-index-live)).

To use the checkout as the global `munin` command, run `npm link` once in the repo.

## Tests and lint

```bash
npm test
npm run lint
```

Two more checks run real questions through the CLI. They need question files that quote private memory, so those files are gitignored and every checkout needs its own:

| Command | Reads | Checks |
|---|---|---|
| `node tools/golden.mjs` | `data/golden-questions.json` | Search finds the right note for each question |
| `node tools/probes.mjs` | `data/context-probes.json` | Proactive recall adds the expected note, and nothing when nothing fits |

## Folder layout

| Path | Responsibility |
|---|---|
| `src/cli.js` | Command routing |
| `src/config.js` | Loads the config, expands `~`, validates |
| `src/text.js` | Reads a text file and rejects anything but UTF-8 |
| `src/chunker.js` | Splits Markdown into chunks by heading |
| `src/embedder.js` | Loads the model and turns text into vectors |
| `src/indexer.js` | Walks the sources and embeds new or changed chunks |
| `src/search.js` | Ranking |
| `src/store.js` | Saves and loads the index |
| `src/importer.js` | Converts session transcripts into Markdown |
| `src/scrub.js` | Replaces secrets and ID numbers in imported text |
| `src/context.js` | Builds the block proactive recall adds to a prompt |
| `skills/recall/` | The Claude Code skill |
| `data/` | Index, model and imported text in a checkout (gitignored) |
