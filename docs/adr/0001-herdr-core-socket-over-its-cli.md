---
status: accepted
---

# Speak to Herdr Core over its socket, not through its CLI

Pi Herdr talks to Herdr Core with its JSON-RPC protocol over the core's socket, from the Pi process, instead of running the `hc` command for every action. The `hc` CLI is the supported, portable front door (it starts a stopped core, captures the login environment, and maps errors to exit codes), but each call would spawn a process and return text or JSON made for people, and what this extension needs is cancellation, structured refusals, and working where the shell is sandboxed and has no `hc`: under Pi Ironbox the shell is a VM without the binary or the socket, while an extension runs on the host. Herdr Core documents its protocol as one that only grows within a protocol generation (`hello.generation`), so the cost is keeping `protocol.ts` in step with `hc schema`.

## Considered options

- **Run `hc --json` for each call.** No protocol to maintain, and every CLI improvement for free. Rejected for the process per call, for errors that arrive as exit codes and stderr text, and for depending on a binary on the Pi process's PATH.
- **One persistent connection, framed mode, and event subscriptions.** A single connection with pushed events. Deferred: plain mode with a connection per call is what the core's own CLI does, needs no reconnect logic, and covers every operation here. `events.subscribe` can be added behind the same Core interface when something needs push.
