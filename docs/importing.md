# Importing session transcripts

`munin import` converts Claude Code session transcripts (`*.jsonl`) into dated Markdown, which then indexes at the lowest source weight. Nothing is imported by default. Add the folders to `importSources` in [your config](configuration.md), then run the import and refresh the index:

```json
{
	"importSources": ["~/.claude/projects"],
	"importedWeight": 0.25
}
```

```bash
munin import
munin index
```

The text lands in `imported/` in your data folder (`data/imported/` in a checkout). Re-runs are incremental, and the import ledger is written only after a fully successful run.

Imported files are named after the project's path, which can hold your username. Search results show that part of the name as `~`, also with `--json`. The file on disk keeps its full name.

## What is imported

Only conversation text. Tool output, tool calls and Claude's thinking are dropped.

**Transcripts contain other people's words too:** collaborators, quoted web content. Imported text stays on your machine and ranks below your curated memory.

## Secret scrubbing

Before anything is written, key-shaped strings are replaced with `[scrubbed]`. Long opaque tokens like git SHAs are scrubbed too, by design. Norwegian fødselsnummer, D-nummer, kontonummer and card numbers are scrubbed when they pass their checksum (mod 11 or Luhn).

Older imports keep the scrubbing they were written with. To scrub them again, delete `.sentinel.json` in the `imported/` folder and run `munin import`. That only reaches sessions whose transcript still exists. For the rest, delete the session's file in `imported/` if you no longer want it.

## How imported text ranks

`minScore` is judged on the relevance before weighting, so a strong imported match is not hidden by its low weight. It sorts below every curated hit that also cleared the bar.

Curated hits usually fill every slot, so up to `importedTopK` imported results are added after them instead of competing with them. Imported text must clear the higher `importedMinScore` to appear at all. A question your notes cannot answer therefore still gets "No confident match." and not transcript chatter.
