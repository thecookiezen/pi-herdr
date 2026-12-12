# Changelog

## Unreleased

- Pi's footer shows the Caller's live children via `ctx.ui.setStatus`, refreshed from `terminal.list` on `session_start` and `turn_end` and cleared when none remain. Blocked children come first and stand out in the theme's warning color; nothing is drawn when `ctx.hasUI` is false or outside a Herdr Core terminal.

## 0.1.2

- `herdr_doc_get` and `herdr_doc_set` read and write the JSON documents Herdr Core keeps by name, each answer stating the version, so a compare-and-set is two calls with nothing held between them. A write on a version that has moved on is refused with the core's `conflict` and hint; `null` deletes a document and keeps its version. A name follows the terminal name rules, so a branch goes in with a dash (`review-main`).

## 0.1.0

- Typed tools over Herdr Core: `herdr_list`, `herdr_get`, `herdr_read`, `herdr_run`, `herdr_send`, `herdr_wait` and `herdr_kill`, and the raw `herdr` tool for any other method.
- `herdr_run` puts what it starts on screen with `place`, through the core's adoption labels: `split`, a pane beside this Pi in its tab, or `tab`, a new tab of its space. A placed program outlives the Pi that started it and starts in its folder.
- `herdr_run` tells the model to start agents interactively, their task as their argument, never in a one-shot print mode or with their output piped or redirected: such a terminal is blank in the agents list while the agent works, which is how a sub-agent could look empty and still report back.
- `/herdr` shows the endpoint, the terminal Pi runs in, and the core; `/herdr methods` lists every method the core answers.
- The system prompt names the terminal Pi runs in, when Pi runs inside a Herdr Core terminal.
- `herdr_kill` refuses the terminal Pi runs in, by address or by name: ending it would end Pi. A run that was waited on is not called `live` once it has ended, and a wait on children that checks in names each child.
