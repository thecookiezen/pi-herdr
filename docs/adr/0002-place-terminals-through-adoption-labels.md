---
status: accepted
---

# Place a started program on screen through adoption labels, on the core's socket

Pi Herdr puts a program it starts into a pane of the Herdr app with `place` on `herdr_run`, and does it on the core's
socket alone: the terminal is started with the labels the app gives its own terminals, `herdr.space` and
`herdr.tab`, copied from the tab this Pi runs in (or the one up its chain of parents, since Pi started with
`hc run --bg pi` is a child of the tab's terminal), with a fresh tab id for `tab`. The app documents this as the way
a terminal started with `hc` joins the window, and it needs no window to be open: the app adopts the terminal when it
next sees it. The core still draws nothing; it carries the request, and the window acts on it.

This keeps the extension on one transport, the one ADR 0001 chose, with no dependency on the app's binary or its
socket, and lets the common case work from a sandboxed shell with the app closed. What it gives up is real: the
side a split takes is the app's choice, and a tab created from a label is called by its number until a person names
it ([herdr-app#313](https://github.com/herdrdev/herdr-app/issues/313), open). A pane for a second Pi is still worth
more than the side it opens on.

## Considered options

- **The app's control socket for what labels cannot say.** `$HERDR_APP_HOME/herdr-app.sock`, the one `herdr-app do`
  speaks, one JSON line each way: `terminal.keep` with a `place` for the side, `tab.rename` for the name. Built, then
  removed: Herdr does not document that socket, so its client is a guess kept in step by hand; it needs the app
  running, where labels do not; the app learns of a new terminal a moment after the core starts it, so every ask
  needs a retry; and a placed program then has two routes to the screen, chosen by reachability, which is one more
  thing for the model to predict. It is the right door if the app ever documents a `herdr.place` label or the socket,
  and the operations are shaped so that it can be added behind `place` without touching the tools.
- **Only `herdr-app do`, run as a command.** Rejected for the same reasons as `hc` in ADR 0001, and for needing the
  app running, where labels do not.
