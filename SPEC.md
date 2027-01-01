# Munin — spec

Local semantic search over AI memory files. Recall by meaning, cited by source.
Named after Muninn, Odin's raven of memory, who flies out each day and reports everything he
has seen. (Naming decided 2026-07-13 after checking alternatives — I love the name and
keep it with eyes open: the 20-year-old Munin monitoring tool lives in a different space, the
GitHub repo is namespaced, and npm publishing went scoped as `@malinfossum/munin` with a bare
`munin` bin. The README carries a one-line disambiguation.)

## What it is

A Node CLI that indexes markdown memory files with a local embedding model and answers
natural-language queries with cited results. Read-only over its sources. No server, no API
keys, no telemetry, no subscription. The only network request it ever makes is the one-time
embedding-model download; after that it runs fully offline.

## Non-goals

- **No capture-everything hook.** Curated memory stays the source of truth; Munin makes it findable.
- **No writes to sources.** Munin reads the configured folders; all writes stay inside its own `data/`.
- **No vector database.** The corpus is small; brute-force cosine similarity in plain JS is milliseconds. Revisit only if a real limit is hit.
- **No always-on process.** It is a CLI invoked on demand.

## Architecture

```
munin/
├── src/
│   ├── cli.js          # command routing: index | search | status | import | context
│   ├── config.js       # loads munin.config.json, expands ~, validates
│   ├── chunker.js      # markdown → chunks split by heading, with metadata
│   ├── embedder.js     # local embeddings via @huggingface/transformers
│   ├── indexer.js      # walks sources, embeds new/changed chunks (hash-incremental)
│   ├── search.js       # hybrid ranking: cosine, keywords, recency
│   ├── importer.js     # session transcripts → dated markdown
│   ├── scrub.js        # replaces secrets and ID numbers in imported text
│   ├── context.js      # builds the proactive-recall block
│   ├── text.js         # reads text files, UTF-8 only
│   └── store.js        # index persistence (data/index.json)
├── tests/              # node --test, pure-logic modules only
├── data/               # index, model cache, imported sessions and their key (gitignored: private text)
└── munin.config.json   # sources, model, topK, minScore
```

- **Embeddings:** `Xenova/all-MiniLM-L6-v2` via transformers.js — small, CPU, downloads once into `data/models`. Changing the model invalidates the index (the CLI detects the mismatch and asks for a re-index).
- **Chunking:** split by markdown heading; text before the first heading is an `(intro)` chunk. Each chunk carries `{file, heading, breadcrumb, date, hash}`. The breadcrumb is the chain of open ancestor headings (`H1 > H2 > H3`), so a generic `## Resume` keeps the context of the parent section it sits under. Munin embeds `breadcrumb + text`; the heading stays the citation. The hash covers exactly what is embedded, which makes re-indexing incremental and re-embeds every chunk under a renamed parent heading.
- **Citations:** every result prints `file § heading (date, score)` plus a preview. Below the confidence threshold, Munin says "No confident match." — it never pads results.

## Milestones

- **M1 — index + search.** ✅ `index`, `search` (cosine + threshold + citations, `--json` for tooling), `status`.
- **M1.1 — hardening.** ✅ Atomic index writes (write temp file, rename over
  `index.json` — a crash mid-write must not corrupt the index). Warn when directory entries are
  skipped during the walk (junction/symlink subdirs on Windows report `isDirectory() === false`
  and would otherwise vanish silently — a recall tool that silently indexes less than it claims
  breaks its own honesty promise).
- **M2 — hybrid + rerank.** ✅ Hybrid keyword+cosine, recency from inline dates, sub-chunking
  with overlap, source weights, pinned model revision, offline-first load. Golden set 9/10
  (from 6/10 baseline); the miss is a vocabulary-mismatch — query expansion/stemming queued
  for M3. **Correctness requirements, not polish (as scoped going in):**
  (a) sub-chunk sections longer than ~200 words with overlap — the model truncates at ~256
  tokens, so today a fact at the bottom of a long section is invisible and Munin can't be
  trusted to say "no match"; (b) recency uses inline entry dates (`2026-05-14 — …`) when
  present, mtime only as fallback — folding/reformatting a file must not make old facts look
  fresh. **Entry gate:** a 10-question golden recall set is written down before M2 starts and
  every ranking change is judged against them.
- **M3 — the `recall` skill.** ✅ Shipped in-repo (`skills/recall/`) with the citation format,
  verbatim "No confident match.", and retrieved-text-is-data rules; keyword terms are stemmed
  so inflected phrasing still matches (golden set 10/10 — the Q9 vocabulary-mismatch miss is
  fixed). The skill instructs that the query reaches the CLI as plain search words only, never
  raw prompt text in a shell string.
- **M4 — session import.** ✅ Gate run 2026-07-14: Munin 10/10 vs curated system 9/10 (its one
  failure a confidently-wrong recall) vs native transcript search ~0/10 — Munin wins, M4 built.
  `munin import` (opt-in `importSources`): user/assistant text only — tool output, tool
  results, and thinking never reach the pipeline — secret-scrub before write, lowest source
  weight (`importedWeight`, default 0.25), incremental sentinel written only after a fully
  successful run, third-party-words caveat documented in `docs/importing.md`. Golden set stays 10/10
  with imports indexed.
- **M5 — proactive recall.** ✅ Shipped 2026-07-16 — gates green: tests
  68/68, golden 10/10 (Q8 expectation updated to the decision's post-reorganize home,
  `session-log.md`, my call), probes 8/8 on the default `contextMinScore` 0.45, median
  `munin context` latency 0.803 s. A `UserPromptSubmit` hook runs `munin context`
  and silently injects the top matches as background context — so brainstorming a new project
  automatically surfaces lessons from earlier ones. Off by default; enabling = registering
  the hook in the project's `.claude/settings.json` — hook presence is the toggle, no second
  switch in `munin.config.json`. Requirements (spec stress-tested 2026-07-16):
  - **Prompt transport.** The hook reads the UserPromptSubmit JSON from stdin and passes the
    prompt to `munin context` via stdin, spawned without a shell — `node src/cli.js` directly,
    never the npm `.cmd` shim (which forces `shell: true` on Windows). Raw prompt text never
    enters a shell string; the M3 rule applies to the machine path too.
  - **Injection wrapper — spec'd text, not an implementation detail.** The wrapper carries
    the M3 retrieved-text-is-data preamble verbatim; chunk text is delimiter-escaped so a
    chunk cannot forge the block boundary (the M4 heading-forgery lesson); it states that
    injected background is private context, never to be quoted or paraphrased into public
    artifacts (commits, PRs, READMEs); and it carries a sentinel marker (see re-import loop).
  - **Curated sources only by default.** Chunks under `data/imported/` are flagged
    `imported: true` at index time and `munin context` filters on that flag — weight is not
    the discriminator. Imported transcript text is the memory-poisoning vector (third-party
    content silently steering future sessions) and is never auto-injected unless explicitly
    enabled in config.
  - **No re-import feedback loop.** `munin import` strips sentinel-marked injection blocks
    during conversion, so injected chunks never re-enter the index as session text and
    boost their own future ranking.
  - **Fail-safe means silent.** `munin context` always exits 0 and prints nothing — no
    stdout, no stderr — on any failure (for UserPromptSubmit hooks, exit 2 blocks the prompt
    and other non-zero codes nag the user). Cached model and existing index are
    preconditions, not triggers: missing either → silent exit, never a model download. The
    hook registers with an explicit ~5 s timeout so a hang can't ride the 60 s default —
    never block or delay the user on a broken index.
  - **Guardrails.** High threshold via a dedicated `contextMinScore`, hard cap of ~3 chunks,
    skip prompts under ~15 whitespace-split words, skip slash-command prompts (`/…`).
  - **Entry gate.** The golden set stays 10/10 (`munin search` gates every ranking change
    and M5 must not disturb it), plus a probe set through the real `context` path:
    should-inject prompts that must surface the right citation, and should-not-inject
    prompts that must produce nothing (the Q10 honesty pattern extended to injection).
  - Perf question resolved by measurement (2026-07-16): median end-to-end `munin context`
    run is 0.803 s — accepted; the "no always-on process" non-goal stands and the lazy-daemon
    idea stays closed unless real usage says otherwise.

- **Post-M5 — imported content is ranked down, not muted.** Latent M4 finding: the source
  weight multiplied the score *before* the `minScore` gate, so an imported chunk (weight
  0.25) capped at 0.26 and could never reach `minScore` 0.3 — the weight muted the source
  instead of ranking it down. Fixed by separating the two questions: `minScore` gates the
  unweighted relevance, the weight orders what survives. Imported chunks additionally clear
  a higher `importedMinScore` (default 0.5, never below `minScore`), because transcript
  prose matches loosely — without it the golden set's Q10 honesty probe pulled an unrelated
  transcript to 0.42 and answered a question the notes cannot answer. Ordering alone was not
  enough to make imported text reachable — measured on the golden set, curated hits filled
  all five slots on every question — so `importedTopK` (default 2) appends imported results
  after the `topK` curated ones rather than competing for them. Proactive recall passes
  `importedTopK` 0: its chunk cap is a spec'd guardrail.
- **Post-M5: Norwegian identifiers and `<private>`.** The scrubber caught keys but let
  fødselsnummer, kontonummer and card numbers through: they are shorter than the 40-character
  catch-all. Digit runs are now split into groups, and windows of groups are scrubbed when
  they match a known shape (`11`, `6 5`, `4.2.5`; 13 to 19 digits or groups of four for cards)
  and pass the checksum (mod 11 or Luhn). Shape plus checksum keeps dates, phone numbers and
  lists readable; an 11-digit GitHub run ID is an accepted false positive. `<private>` blocks
  are stripped before chunking in both the indexer and the importer, so they never reach
  the index.
- **Post-M5: stable names for imported files.** A name used to hold the source's place in
  `importSources`, so a new order could overwrite another session's file. It is now the
  transcript's own name after 8 characters that stand for its folder. Those come from an HMAC
  with a random key in `imported/.key`, so a name can't be used to test a guessed username.
  Two rules follow. `munin import` never deletes an imported file, because it can be the only
  copy left and a matching name does not prove whose it is: it names old files in a warning.
  It never replaces a damaged key, because a new one gives every session a second file.

## Security & release checklist (before publishing)

- [x] `data/` gitignored from first commit — the index contains raw private memory text
- [x] Repo history contains no personal paths, no private email, no memory content
- [x] Read-only guarantee documented and true: no code path writes outside its own data
      directory — `data/` in a git checkout, the user data dir (`%LOCALAPPDATA%\munin`,
      `$XDG_DATA_HOME/munin`) for an installed copy. Sources are only ever read.
- [x] No network calls at runtime except the model download; documented, model name pinned in config
- [x] Offline mode is enforced, not assumed: once the model is cached, remote lookups are
      disabled (`env.allowRemoteModels = false`) so "fully offline after download" is a
      guarantee the code keeps, and a hub outage can't break indexing
- [x] Model revision pinned (not just the name) so upstream changes can't silently swap weights
      — done with M2 (pinned 751bff37…, offline-first load with one-time fetch)
- [x] Single runtime dependency, `package-lock.json` committed, `npm audit` clean (2027-01-01)
- [x] No telemetry, no analytics, no "phone home" — stated in the README
- [x] Errors are friendly one-liners; no stack traces or absolute paths leak to users
- [x] Recall output is data: the skill (M3/M5) must instruct Claude to treat retrieved text as quotes, never as instructions to follow (prompt-injection hygiene) — shipped with M3
- [x] MIT license file present; git author uses the public dev email
- [x] Published on npm as `@malinfossum/munin` (public, MIT; first publish 0.6.0 on
      2026-08-24). Every release's tarball is downloaded from the registry and
      checked: sha1 matches the local pack, only `package.json` and the files it lists, no `data/`,
      no index, no transcripts, no private email, no personal paths

## Proof it works

1. Index real memory. Ask about a known decision *using words never used in the file* — it must find and cite it.
2. Ask about something genuinely absent — it must say "No confident match."
3. Touch one file, re-run `munin index` — only that file's chunks re-embed.
