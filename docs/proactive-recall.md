# Proactive recall

A `UserPromptSubmit` hook can pipe every prompt you type to `munin context`. It searches the index and, only on a confident match, adds up to 3 chunks as labeled background context before the prompt reaches Claude.

## Turning it on

It is off by default, and `munin.config.json` has no switch for it. Registering the hook in a project's `.claude/settings.json` turns it on, and removing the hook turns it off:

```json
{
	"hooks": {
		"UserPromptSubmit": [
			{
				"hooks": [
					{
						"type": "command",
						"command": "node C:\\path\\to\\munin\\src\\cli.js context",
						"timeout": 5
					}
				]
			}
		]
	}
}
```

- **Call `node …\src\cli.js` directly.** Never use the `munin` command or the npm `.cmd` shim here. They force a shell on Windows, and raw prompt text must never touch a shell.
- **Finding the file:** a global install sits under the npm prefix, for example `%APPDATA%\npm\node_modules\@malinfossum\munin\src\cli.js`. `npm root -g` prints the folder.
- **Keep the `timeout`,** so a hang can never ride the default 60 seconds.

## Curated sources only

Imported transcript text is never added to a prompt by default. Two things enforce it:

- Each chunk gets an `imported` flag at index time, which excludes it regardless of weight.
- Imported chunks also carry the lowest source weight, well below the bar for proactive recall.

Set `"contextIncludeImported": true` in your config to opt in. It is off because other people's words (a collaborator's message, quoted web content) shouldn't silently steer a future session.

## When it stays silent

`munin context` always exits 0 and prints nothing on any failure: a missing index, a model that is not downloaded yet, a config error, or an old index that does not track which chunks were imported. It is just as silent after you change the model or replace its files, until you run `munin index` again. It never downloads the model and never blocks the prompt. At worst the prompt goes through untouched, as if the hook weren't registered.

Prompts under about 15 words and slash commands (`/…`) are always skipped, because they give too little to search on.

With a warm model and index, the median added time was 0.803 seconds per prompt.

## Privacy

Registering the hook makes your configured memory folders ambient in that project's sessions: recalled text can surface on any prompt. The added block tells Claude that recalled text is private context, never to be quoted or paraphrased into public artifacts such as commits, PRs and READMEs.

## Tuning

`contextMinScore` sets the bar for a match and `contextMaxChunks` the most chunks per prompt. Both are in [configuration.md](configuration.md#import-and-proactive-recall-options).
