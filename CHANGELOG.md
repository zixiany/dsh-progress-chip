# Changelog

All notable changes to this package.

## 0.1.1 — 2026-12-01

- The Chinese README is now `README.md`, so GitHub and npm show it first; the English
  text moved to `README.en.md`.

## 0.1.0

First release.

- Counts finished tool batches per root conversation; any assistant text resets
  the count, so thinking alone never triggers a reminder.
- Queues one short, skippable reminder at the first threshold and a second after
  the configured gap, capped per turn; the reminder joins the next admitted step
  as one extra user message instead of being appended from a session-event
  callback.
- Registers a `progress-report` skill and a `progress_report` tool on each root
  agent's own scope, so subagents cannot see or call either.
- Renders the report as a full-width card in Chat: brand rail, the current line
  while collapsed, three sections inside, and a red dot until the card is
  opened.
- Stores read marks in a sidecar file beside the Session's own persisted log.
- Serves the step thresholds through a settings page and `settings.json`, with
  the bundle row as fallback.