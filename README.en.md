# dsh-progress-chip

English | [中文](README.md)

A DeepSeek Harness plugin. When a conversation keeps running tool steps without
ever showing the user anything, the plugin reminds the model once, the model
writes three short sentences, and those sentences become one clickable card in
the Chat view.

![Progress chip](icon.svg)

## What it does

1. **Counts steps.** One step is one finished tool batch. Any assistant text the
   user can read resets the count; pure thinking never triggers a reminder.
2. **Reminds on a fixed rhythm.** After `firstAt` (default 16) counted steps the
   model receives one short, skippable reminder, then one more every `gap`
   (default 16) steps. There is no per-turn cap unless you turn `capNudges` on.
3. **Turns the answer into a card.** The model calls `progress_report` with
   `done` / `doing` / `next`. The call renders as a full-width card with a brand
   rail, the current line visible while collapsed, the three sections inside,
   and a small red dot until that card has been opened.
4. **Keeps the read marks with the conversation.** A mark is one small sidecar
   file beside the Session's own persisted log, so a reload does not resurrect
   the dots, a fork starts unread, and nothing enters the model's context.

The reminder is queue-only: it joins the next admitted step as one extra user
message, the same seam the built-in `skill` tool uses to inject a loaded skill
body. It is never appended from inside a session-event callback.

## Subagents never see it

The skill, the tool and the step listener are registered on each **root**
agent's own scoped context. A subagent gets none of them, and the counting path
ignores any Session that has a parent.

## Requirements

- DeepSeek Harness with the Web GUI.
- Host services: `tools`, `skills`, `agents`, `sessions`, `sessionPersistence`,
  `connection`. The plugin stays inactive when one is missing.

## Install

From the repository directory:

```sh
dsh plugin add .
```

Or, in the Web GUI, open **Plugins** → **Add plugin** and point it at this
directory. The bundle row ships with `firstAt: 16`, `gap: 16`, `capNudges:
false`; the settings page overrides them at runtime and persists to
`settings.json` in this package directory (git-ignored).

## Configure

**Settings → 进度卡 / Progress chip**:

| Field | Default | Meaning |
|---|---|---|
| `firstAt` | `16` | Counted steps before the first reminder |
| `gap` | `16` | Counted steps between later reminders |
| `capNudges` | `false` | Cap reminders per turn; off means no limit |
| `maxNudges` | `2` | Reminders per turn, used only while `capNudges` is on |
| `enabled` | `true` | Master switch |

The same values, written by the settings page, live in `settings.json` beside
`index.js`; the shipped row stays the fallback.

## Files

| File | Role |
|---|---|
| `index.js` | Host half: counting, reminder injection, skill and tool registration, read marks, settings route |
| `client.js` | Web half: the card and the settings page |
| `cordis.patch.yml` | Bundle row and default configuration |
| `locale/*.json` | Plugin-list title and description |
| `icon.svg` | Plugin artwork |

## Known limitations

- One very long single tool call counts as one step, so a single 20-minute
  command may not reach the threshold.
- Read marks are a sidecar file, not part of the Session log itself: exporting
  the log alone does not carry them.
- The card is a Web-GUI surface. Other clients show the plain tool result.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).