# Configuration

The shipped `munin.config.json` indexes `~/.claude/memory`. To change anything, put your own `munin.config.json` in the config folder below. It only needs the options you want to override.

## Where your config and index live

An installed copy keeps both outside the package folder, because `npm update` replaces its contents and would otherwise destroy an index that takes minutes to rebuild:

| | Windows | macOS / Linux |
|---|---|---|
| Your config (`munin.config.json`) | `%APPDATA%\munin` | `$XDG_CONFIG_HOME/munin`, else `~/.config/munin` |
| Index, model and imported text | `%LOCALAPPDATA%\munin` | `$XDG_DATA_HOME/munin`, else `~/.local/share/munin` |

Without a home folder, for example in some containers, set these folders yourself and write full paths in your config. Relative `XDG_` paths are ignored.

In a git checkout, create `munin.config.local.json` next to the committed `munin.config.json` instead. It is gitignored, and while it exists the index stays in the repo under `data/`. Working on Munin therefore never touches an installed copy's index, and your personal paths never enter the repo.

## Sources

`sources` is an array of folders to index. Each entry is either `"~/path"` or `{ "path": "~/path", "weight": 0.5 }`:

```json
{
	"sources": ["~/.claude/memory", { "path": "~/notes", "weight": 0.5 }]
}
```

- **Weight:** a source with a lower weight ranks below your curated memory. A changed weight takes effect after the next `munin index`.
- **Single files:** an entry may name one `.md` file, which is how you index a project's own docs without pulling in the rest of its repo. Pointing a source at a repo root would sweep up build output, `node_modules` and any imported transcripts under it.
- **Links:** a source folder that is itself a link is followed. Links found inside one are not.
- **Encoding:** files must be UTF-8 without NUL characters. `munin index` names any other file in a warning and leaves it out. In Windows PowerShell 5.1, `>` and `>>` write UTF-16, and `>>` onto a UTF-8 file mixes the two: retype the added part, then save as UTF-8. For an imported session, see [Secret scrubbing](importing.md#secret-scrubbing).

## Search options

| Option | Default | What it does |
|---|---|---|
| `topK` | 5 | Most results returned |
| `minScore` | 0.3 | Below this, Munin says "No confident match." |
| `semanticWeight` | 0.7 | Weight of meaning (cosine similarity) in the ranking |
| `keywordWeight` | 0.3 | Weight of keyword (IDF) matching in the ranking |
| `recencyWeight` | 0.05 | Weight of the recency boost |
| `recencyHalfLifeDays` | 90 | How fast the recency boost fades, in days |

## Model options

| Option | Shipped value | What it does |
|---|---|---|
| `model` | `Xenova/all-MiniLM-L6-v2` | The embedding model: a name on the Hugging Face hub, or a folder of your own. After a change, run `munin index` again |
| `modelRevision` | a pinned commit hash | Stops upstream changes from silently swapping the weights. If you set another `model` without it, `main` is used. Not used for a folder of your own |

A model folder can be written any way a path can: absolute, relative, or starting with `~`.

- **Relative folders** start from the folder your config file is in, not from where you run Munin.
- **`vendor/model`** fits both a hub name and a folder. It means the folder if one exists, otherwise the hub name. Write `./vendor/model` to always mean the folder. Munin never downloads anything for it.
- **Replaced model files** are noticed by their size and time. Munin then asks you to run `munin index` again, and proactive recall stays silent until you do.

## Import and proactive recall options

| Option | Default | What it does |
|---|---|---|
| `importSources` | `[]` | Folders `munin import` scans for session transcripts |
| `importedWeight` | 0.25 | Source weight for imported sessions, the lowest in the index |
| `importedMinScore` | 0.5 | The bar imported text must clear, never below `minScore`. It is higher because transcript prose matches loosely |
| `importedTopK` | 2 | Extra result slots for imported text, added after the `topK` curated hits. 0 leaves imported text out entirely |
| `contextMinScore` | 0.45 | The bar for proactive recall, higher than `minScore` |
| `contextMaxChunks` | 3 | Most chunks proactive recall adds to one prompt |
| `contextIncludeImported` | `false` | Lets proactive recall use imported text |

How they work together: [importing.md](importing.md) and [proactive-recall.md](proactive-recall.md).
