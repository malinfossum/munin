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

An imported file's name has three parts: 8 characters that stand for the path above the transcript's folder, the folder's name, and the transcript's own file name. The same transcript always gets the same name, also when you reorder `importSources`.

Claude Code names that folder after the project's path, which can hold your username. Search results show that part of the name as `~`, also with `--json`. The file on disk keeps its full name.

## Removing imported text

`munin import` never deletes an imported file, because it can be the only copy left. You remove text in one of two ways:

- **Part of a session:** put the text in `<private>` tags in the transcript, or remove it there. Each message needs its own opening and closing tag, inside its text. The next `munin import` writes the session again without it. If it also names an old file in a warning, check that one too: it can still hold the text.
- **A whole session:** mark all of its text private and run `munin import`. It names the old file in a warning, and you delete that file from `imported/`. If you only delete the file, it can come back, for example when the transcript changes. The warning shows the part of the name that can hold your username as `~`, so find the file by the session ID at the end.

Then run `munin index`. Until then, the old text stays searchable.

The warning comes back on every import until the file is gone. A transcript that is empty, or damaged so that no message can be read, gives the same warning. Check the file before you delete it. The warning goes by the transcript's file name. Claude Code names transcripts by session ID, so a match is a copy of the same session. If you name transcripts yourself, it can also be another session, and a file you delete by mistake is not written again until its transcript changes.

Three cases give no warning:

- **The transcript no longer exists:** its imported file stays.
- **You have removed its folder from `importSources`:** the transcript is no longer read, so its imported file stays.
- **You have renamed the transcript:** its old file keeps the old name and stays.

### Old files with another name

Munin 0.8.2 and older named imported files in another way, and a transcript you move to another folder also gets a new name. The old file stays until you delete it, and it can hold text you have since marked private.

When a session has a file with the new name, `munin import` names the old one in a warning. Check it, delete it from `imported/`, and run `munin index`. Until then, the session can show up twice in search. The first 8 characters tell the two files apart: the one to keep starts with the 8 characters that stand for its path. A session that has not changed keeps its old file as the only copy, so there is no warning for it yet.

This warning also goes by the transcript's file name. If you have several transcripts with the same file name, the old file can be the only copy of another session, so check whose text it holds before you delete it.

## What is imported

Only conversation text. Tool output, tool calls and Claude's thinking are dropped.

**Transcripts contain other people's words too:** collaborators, quoted web content. Imported text stays on your machine and ranks below your curated memory.

## Secret scrubbing

Before anything is written, key-shaped strings are replaced with `[scrubbed]`. Long opaque tokens like git SHAs are scrubbed too, by design. Norwegian fødselsnummer, D-nummer, kontonummer and card numbers are scrubbed when they pass their checksum (mod 11 or Luhn).

Older imports keep the scrubbing they were written with. One that `munin index` leaves out for its encoding can also hold secrets the scrubbing missed. To convert old imports again:

1. Delete `.sentinel.json` in the `imported/` folder and run `munin import`. This reaches only sessions whose transcript is still in an import source. Files from Munin 0.8.2 and older have other names, so the import names them in a warning. Delete those.
2. For any other session, delete its file in `imported/` if you no longer want it.
3. Run `munin index`. Until then, the old text stays searchable.

## How imported text ranks

`minScore` is judged on the relevance before weighting, so a strong imported match is not hidden by its low weight. It sorts below every curated hit that also cleared the bar.

Curated hits usually fill every slot, so up to `importedTopK` imported results are added after them instead of competing with them. Imported text must clear the higher `importedMinScore` to appear at all. A question your notes cannot answer therefore still gets "No confident match." and not transcript chatter.
