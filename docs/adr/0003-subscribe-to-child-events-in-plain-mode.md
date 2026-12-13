---
status: accepted
---

# Subscribe to child events on a dedicated plain-mode connection

Pi Herdr holds one `events.subscribe` connection (filtered with `children_of`) for the session so Pi can wake the
model when a Child becomes Blocked, hits an error, finishes, or loses its program (`pi.sendMessage` with
`triggerTurn: true` and `deliverAs: "steer"`), and keep Pi's footer updated live. That subscription uses Herdr Core's
plain mode on a dedicated socket behind `Core.events`, while `Core.call` keeps ADR 0001's one plain connection per
Request.

Plain mode is what `hc events` itself speaks: one JSON-RPC line sends `events.subscribe`, the Core replies with the
snapshot (`seq` and matching Terminals), and the same socket then carries only JSON-RPC notification lines (`event`,
`heartbeat` every 15 s, and `missed` with a fresh snapshot). Keeping `call` isolated on per-Request connections means
a dropped or reconnecting event line never interrupts tool calls, and the client needs no binary framing, channel-0
correlation, or stream credit bookkeeping until an operation that requires framed mode (`terminal.attach`, chunked
puts) is added.

Because this connection outlives a single Request, the child watcher (`src/watch.ts`) watches for disconnects and
silent lines (missing heartbeats), reconnects with exponential backoff, ignores stale sequences after `missed`, diffs
every reconnect or `missed` snapshot against the state it held before, and closes its socket and timers on
`session_shutdown`.

Herdr Core 0.1.23 emits no `message` event on `events.subscribe`: a Message from a Child (`terminal.send` to the
Caller) is pasted directly into the Caller's terminal input by the Core, where Pi already receives it. Automatic
wakes from the subscription therefore cover `blocked`, `error`, `finished`, and `lost` (a kept Child whose program
died, which Herdr Core treats like `finished` for waits).

## Considered options

- **Framed mode (`hello` with `framed: true`) on a single shared connection.** Multiplexes `call` on channel 0 and
  `events.subscribe` on a credited event channel. Deferred: plain mode already covers `events.subscribe` with the
  exact line framing `src/core.ts` uses, avoids binary frame encoding/decoding and flow-control credit state, and
  leaves `Core.call` completely unaffected by subscription reconnects. Framed mode can still be introduced behind the
  same `Core` interface when attach streams or chunked uploads are needed.
- **Keep polling `terminal.list` for the footer alongside a separate wake subscription.** Rejected: the held
  `events.subscribe` snapshot already tracks the Caller's children live, so driving the footer from it removes
  per-turn polling and highlights Blocked children as soon as they block.
