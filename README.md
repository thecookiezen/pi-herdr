# Pi Herdr

[![CI](https://github.com/thecookiezen/pi-herdr/actions/workflows/ci.yml/badge.svg)](https://github.com/thecookiezen/pi-herdr/actions/workflows/ci.yml)

A standalone [Pi](https://github.com/earendil-works/pi) extension through which the agent operates [Herdr Core](https://github.com/herdrdev/herdr-core): it starts programs and other agents in terminals that stay alive, sends them work, waits for them, and reads what they wrote. It talks to the core over its local socket, from the Pi process, with typed tools for the common flow and one raw tool for the rest of the API. When Pi runs in a tab of the Herdr app, it also opens what it starts beside itself, or in a new tab.

It covers the Herdr desktop app as well as the bare core: the window arranges terminals, the core runs them.

## Why over the socket

- **It works where the shell does not.** With [Pi Ironbox](https://github.com/thecookiezen/pi-ironbox) or any other extension that runs the shell inside a VM, neither the `hc` command nor its Unix socket exists in the sandbox. An extension runs in the Pi process on the host, where both are.
- **The model gets answers it can act on.** Results are rendered for it, a terminal's status is never guessed from its screen, a timeout is named as the check-in it is, and a refusal keeps the kind and hint Herdr Core gave it.
- **Calls can be cancelled.** Aborting a tool call drops its connection at once.

The decision is recorded in [docs/adr/0001-herdr-core-socket-over-its-cli.md](docs/adr/0001-herdr-core-socket-over-its-cli.md).

## Requirements

- Node.js 24 or newer.
- Herdr Core installed and running. Start Pi inside one of its terminals (`hc run --bg pi`) so the tools know which terminal they act from. Outside a Herdr Core terminal the tools still reach a running core, but what they start has no parent, and there are no children to wait for.

## Installation

Install directly from GitHub:

```bash
pi install git:github.com/thecookiezen/pi-herdr
```

For reproducible installs, pin a Git tag, for example `git:github.com/thecookiezen/pi-herdr@v0.1.0`.

To use a local checkout:

```bash
cd /path/to/pi-herdr
npm ci --ignore-scripts
npm run build

cd /path/to/project
pi -e /path/to/pi-herdr
```

Run `/herdr` to see the endpoint in use, the terminal Pi runs in, the core's version, and how many terminals are live. `/herdr methods` lists every method the core answers.

## The tools

| Tool | Does | Herdr Core method |
| --- | --- | --- |
| `herdr_list` | Lists the live terminals, or every one with `all` | `terminal.list` |
| `herdr_get` | Shows one terminal in detail; without an argument, the one Pi runs in | `terminal.get` |
| `herdr_read` | Reads a terminal's screen, and `lines` lines of history above it | `terminal.read` |
| `herdr_run` | Starts a program, an agent, or a template in a new terminal; returns at once unless `wait` is set; with `place`, the Herdr app shows it beside this Pi or in a new tab | `terminal.run` |
| `herdr_send` | Pastes text into a terminal and presses Enter; with `wait`, returns once that turn ended | `terminal.send` |
| `herdr_wait` | Waits until a terminal is no longer working, or for news from Pi's children (`children: any` or `all`) | `terminal.wait` |
| `herdr_kill` | Ends a terminal's program, never the one Pi runs in; with `remove`, removes the finished terminal's record | `terminal.kill`, `terminal.rm` |
| `herdr_doc_get` | Reads the JSON document kept under a name, with its version; `on` names another machine | `doc.get` |
| `herdr_doc_set` | Writes that document whole, with the version it was read at; `value: null` deletes it | `doc.set` |
| `herdr` | Calls any other method with `method` and `params`, and returns the raw result as JSON | any |

- Every call about a terminal carries the address of the terminal Pi runs in, so terminals the agent starts are children of it, end with it unless started with `outliveParent`, and report back to it. A document is no terminal's: its calls carry no caller.
- A wait needs a target: one terminal, or children. A program that reports no status is working until it exits.
- `herdr_kill` never guesses: it is always given the terminal to end, and refuses the one Pi runs in, by address or by name, as ending it would end Pi.
- `herdr_doc_get` and `herdr_doc_set` state the version in every answer, so a compare-and-set is two calls with nothing held between them: a write on a version that has moved is refused with the core's `conflict` and hint.
- The tools are registered whether or not a core is reachable. When none answers, they fail with the endpoint they tried and what to check.

## Putting a new Pi on the screen

Herdr's core runs terminals and draws nothing: a terminal started with `herdr_run` is a child of this Pi, listed under it in the Herdr app's agents list, with no pane of its own. To have the app show it, pass `place`:

- `place: "split"`: a pane beside this Pi, in its tab.
- `place: "tab"`: a new tab in this Pi's space.

Placement goes through the core alone, with the labels the app gives its own terminals, `herdr.space` and `herdr.tab`, copied from this Pi's tab (or the one up its chain of parents): the app adopts a terminal that carries them, whenever it next sees it, so the app need not be open at the time. A placed program outlives the Pi that started it and starts in its folder. This needs Pi to run in a tab of the app, or as a child of a tab's terminal; anywhere else, `place` is refused and says why.

## What a child shows

A child shows what its program draws. An agent started interactively shows its own screen, so the person can watch it work and step in. One started in a one-shot print mode (`pi -p`, `claude -p`) or with its output piped or redirected to a file draws nothing: it looks empty under its parent while it works, and still reports back. So the tools tell the model to start agents interactively, with the task as the agent's argument.

When Pi runs inside a Herdr Core terminal, the extension holds one `events.subscribe` connection (`children_of` set to the Caller) for the session:

- When a child transitions to `blocked`, `error`, `finished`, or `lost` (a kept child whose program died), Pi injects one line naming the child's address and status (`pi.sendMessage` with `triggerTurn: true` and `deliverAs: "steer"`), starting a turn on its own. An agent that completes its task does none of these: it reports `idle` and stays live, so no turn starts for it. The system prompt says so, and tells the model to wait for children with `herdr_wait` (`children: all`), which ends once none is working; a Wait is how a fan-out of agents is collected, where ending the turn would leave every idle agent unnoticed. Messages sent by a child (`terminal.send`) continue to arrive through Herdr Core's terminal input delivery, as Herdr Core 0.1.23 emits no `message` event on `events.subscribe`.
- When UI is enabled (`ctx.hasUI`), Pi's footer shows its live children (`t10 tests blocked · t9 review working 2m`), updated live as events arrive, refreshed on `turn_end` for elapsed durations without another request, and cleared when none remain or while disconnected. Blocked children come first and are highlighted so a child that needs a person stands out without opening the agents list; nothing is drawn when `ctx.hasUI` is false or outside a Herdr Core terminal (headless sessions inside Herdr Core still subscribe for wakes).

## Documents between agents

Herdr Core keeps opaque JSON documents by name (`doc.get`, `doc.set`), on this core or on a machine, and moves a document's version on with every write. Between agents started from one Pi, that is the place for what a screen is bad at: a reviewer's findings, one document per branch; a plan for a child to follow; the parts of a fan-out as they come in. The alternatives ask more of the agents: a file needs a path and a format agreed beforehand, and a read of a child's screen gives text meant for a person.

- `herdr_doc_get` reads a document with its version; `herdr_doc_set` writes it, replacing it whole, with that version. A write on a version that has moved is refused with `conflict`, so no write lands on a document it did not read, and no lock is held between the two calls. Name the document and what goes in it in each task, for the children that write to it.
- `value: null` deletes a document and keeps its version: a name never written reads as no document at version 0, a deleted one as no document at a later version.
- A name follows the terminal name rules, as Herdr Core states them when it refuses one: 1–32 of `a-z 0-9 - _ .`, starting with a letter or digit, not shaped like an address (`t7`). A branch goes in with a dash, as in `review-main`; `review/main` is refused.
- A document is at most 1 MiB of JSON. Every write emits a doc event, which `hc events --doc <name>` follows.

## How it finds the core

Herdr Core derives its endpoint from a session name and a runtime directory, and puts two variables into the terminals it runs: the endpoint of the core that owns the terminal, and the terminal's own address. This extension resolves, in order:

1. `HC_SOCKET`, when it names a core;
2. `HC_TERMINAL_SOCKET`, the core that owns the terminal Pi runs in;
3. the session's own endpoint: `HC_SESSION` or `default`, as `$XDG_RUNTIME_DIR/herdr-core/<session>.sock`, else `/run/user/<uid>/herdr-core/<session>.sock` when that directory exists, else the session's state directory. On Windows, the pipe named after the account and the session.

The terminal Pi runs in is `HC_TERMINAL_ID`, trusted only when it belongs to the core being addressed: an address means nothing to another core. The `socket` setting in Herdr Core's `config.toml` is not read; set `HC_SOCKET` to point elsewhere.

Every `call` opens a connection of its own, writes one JSON-RPC line and reads one line back, as the `hc` CLI does. For child events, `Core.events` holds one dedicated plain-mode `events.subscribe` connection for the session (see [docs/adr/0003-subscribe-to-child-events-in-plain-mode.md](docs/adr/0003-subscribe-to-child-events-in-plain-mode.md)): it detects disconnects and missed heartbeats, reconnects with backoff, diffs each fresh snapshot against what it had before, and tears down cleanly on `session_shutdown`.

## What the model is told

- When Pi runs inside a Herdr Core terminal, one line of the system prompt says which terminal that is and names the tools.
- `herdr_run`, `herdr_send`, `herdr_wait` and `herdr_doc_set` carry the guidelines that matter most: start agents in the background with a name and an exact scope, interactively with the task as the agent's argument, never in a one-shot print mode or with its output piped or redirected, since such a terminal is blank while the agent works; for work that splits across children, start every child first with a name and its task (`wait` unset), then wait once with `herdr_wait` (`children: all`) instead of waiting on one child at a time, then collect with `herdr_read` or `herdr_doc_get`; wait with `herdr_wait`, never by sleeping or polling, one wait per call; a send's `wait` is for an agent's turn, which a program without status never has; clean up what was started; a Pi for the person to use at the same time gets a `place`, a child working for it does not; between agents, what a screen is bad at goes in a document, not in a file or on a screen.
- Answers say what a program reported about itself, or that it never did. A read that may be missing something says so first. A send that started nothing says to read before resending, and a template's first message that was not sent says so too. A document's answer states its version, and says when there is no document and why.

## Security boundaries

- This extension runs in the Pi process, with its permissions. Herdr Core is not a sandbox or a permission broker: anyone who can connect to it can run commands with your account. These tools give the model that reach, through Pi's ordinary tool-call flow, and nothing here sandboxes it.
- A blocked program is one that needs a person. Sends to it are refused by Herdr Core unless `force` is set; use that only to answer a dialog, never to bypass a permission decision.
- A read returns what a program drew, which may include secrets. A raw `herdr` call reaches every method the core answers, on every machine it knows. A document is the core's, not this Pi's or its children's: anyone who can reach the core reads and writes any of them by name, whatever an agent put in it.

This package is maintained independently by thecookiezen and is not an official Herdr project. Herdr Core calls its API a preview (protocol generation 1); `src/protocol.ts` mirrors its OpenRPC document as of herdr-core 0.1.23.

## Development

```bash
npm ci --ignore-scripts
npm run check
npm run build
npm test
npm pack --dry-run --ignore-scripts
```

`npm run check` runs Biome and TypeScript. `npm test` builds, runs the Vitest suite, and validates the compiled entry and manifest using Pi's actual extension loader. The suite needs no Herdr Core: a scripted one listens on a real socket in a temporary directory, so the client's framing and failures are exercised as they happen.

## Package structure

```text
pi-herdr/
├── package.json             # Pi manifest, peer dependencies, build scripts
├── src/
│   ├── index.ts             # Pi wiring: the tools, the raw tool, /herdr, the prompt line, live footer and child wakes
│   ├── operations.ts        # What an agent does with Herdr Core: one call each, with the caller, rendered for the model
│   ├── children.ts          # The Caller's live children, formatted into one line for Pi's footer
│   ├── watch.ts             # Held child event watcher: snapshot tracking, missed/reconnect diffing, wake lines, heartbeats
│   ├── core.ts              # The Core client: JSON-RPC calls and plain-mode events.subscribe; refusals, unreachable, aborts
│   ├── endpoint.ts          # Where the core listens, and which terminal Pi runs in, from the environment
│   └── protocol.ts          # Herdr Core's wire vocabulary, mirrored from its OpenRPC document
├── test/
│   ├── endpoint.test.ts     # Endpoint and caller discovery from supplied environments
│   ├── core.test.ts         # The client against real sockets: calls, event subscriptions, refusals, failures, aborts
│   ├── operations.test.ts   # Each operation's call and rendering over a scripted core, placement included
│   ├── children.test.ts     # Filtering, ordering, styling and formatting of the Caller's live children for the footer
│   ├── watch.test.ts        # Child watcher: event application, missed/seq filtering, reconnect diffing, heartbeats, stop
│   ├── tools.test.ts        # Pi wiring: the tools, the raw tool, /herdr, child wakes, live footer, and the system prompt
│   ├── core-fixture.ts      # The scripted core on a real socket, shared by the suites
│   ├── sample.ts            # Terminal records and a document as Herdr Core sends them, and the script that answers them
│   └── package.test.mjs     # Compiled export and real Pi loader tests
├── GLOSSARY.md              # The language of this extension
├── docs/adr/                # Decisions worth keeping
├── .github/workflows/ci.yml
├── tsconfig.json
├── tsconfig.build.json
├── vitest.config.ts
├── biome.json
├── CHANGELOG.md
├── README.md
└── LICENSE
```

Pi loads `src/index.ts` through the `pi.extensions` manifest, so Git installs work without a build hook. The separate build emits `dist/index.js` and declarations for the package's standard ESM export. Pi and `typebox` are peer dependencies: Pi supplies both to extensions, and a physical copy would shadow them.

## License

MIT.
