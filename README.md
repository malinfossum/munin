# Munin

Munin is local semantic search over your AI memory files: it **finds notes by meaning**, **cites the source** of every result and **runs fully offline** after one model download.

Ask "how do users stay signed in" and Munin finds the note that says "session cookies over JWT", even though no words overlap. Every result cites its file, heading and date.

Named after Muninn, Odin's raven of memory, who flies out over the world each day and returns to report everything he has seen. His sibling [Hugin](https://github.com/malinfossum/hugin) watches the job market.

> Not related to the [Munin monitoring tool](https://github.com/munin-monitoring/munin). This raven only watches your memory files.

---

## Quick start

> **Requires:** Node 20+

```bash
npm install -g @malinfossum/munin
munin index
munin search "how do users stay signed in"
```

The first index run downloads the embedding model (about 90 MB) once. After that, remote lookups are disabled in code and Munin runs offline.

Munin indexes `~/.claude/memory` by default. To point it at your own folders, see [docs/configuration.md](docs/configuration.md).

---

## Usage

| Command | What it does |
|---------|--------------|
| `munin index` | Builds or refreshes the search index |
| `munin search "query"` | Finds memories by meaning (`--json` for raw output) |
| `munin status` | Shows what the index contains |
| `munin import` | Converts session transcripts into notes ([opt-in](docs/importing.md)) |
| `munin context` | Adds matching notes to your prompts through a hook ([opt-in](docs/proactive-recall.md)) |

Results are ranked by a mix of meaning, keywords and recency. Keywords are lightly stemmed, so "injecting" still matches a note that says "injection". When nothing clears the confidence threshold, Munin says "No confident match." instead of guessing.

---

## Recall skill for Claude Code

The `recall` skill answers questions from the index with citations. It ships in the npm package, so copy it into your personal skills folder:

```bash
cp -r "$(npm root -g)/@malinfossum/munin/skills/recall" ~/.claude/skills/
```

The skill treats retrieved text as quoted data, never as instructions, and passes "No confident match." through verbatim.

---

## Privacy

- **Read-only:** Munin never changes your memory folders.
- **Local:** no server, no API keys, no telemetry. The only network request Munin ever makes is the one-time model download.
- **The index holds the raw text of your files.** It stays on your machine, and in a checkout it is gitignored.

Wrap anything you never want indexed in `<private>` tags, in a memory file or in a prompt that may later be imported:

```text
Rent goes to <private>the landlord's account</private> on the 1st.
```

The block is dropped before chunking, so it never reaches the index, search results or proactive recall. An unclosed `<private>` drops everything after it in that file or message.

---

## Stack

Node (ESM) · `@huggingface/transformers` for local embeddings, the only dependency · Biome · CI via Ward

The embedding model is `Xenova/all-MiniLM-L6-v2`, the ONNX build of `sentence-transformers/all-MiniLM-L6-v2`. It is Apache-2.0 with open weights, and its training data is disclosed: the model card lists the sentence-pair datasets it was fine-tuned on (S2ORC, StackExchange, MS MARCO, Natural Questions and others). `munin.config.json` pins it to a commit hash, so the weights cannot change underneath you.

---

## Development

Running from a checkout, tests and folder layout: [docs/development.md](docs/development.md)

---

## Links

- [npm package](https://www.npmjs.com/package/@malinfossum/munin)
- [Spec](SPEC.md): architecture, milestones and the security checklist
- [Report an issue](https://github.com/malinfossum/munin/issues)

## License

MIT, see [LICENSE](LICENSE).
