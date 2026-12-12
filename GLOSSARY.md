# Pi Herdr

Pi Herdr is a Pi extension through which an agent operates Herdr Core: it starts, talks to, waits for and reads the terminals of the core Pi runs under.

## Language

**Herdr Core**:
The service that runs programs in terminals that stay alive, and that this extension operates. Its command is `hc`. It is not `herdr`, the older terminal multiplexer, nor the Herdr desktop app, which is a window over it.
_Avoid_: herdr, hc (that is its command), the app, the server, the daemon

**Core**:
The one Herdr Core being addressed, as seen from this process.
_Avoid_: instance, session (a session names a core's state, not the core)

**Endpoint**:
Where a Core listens for connections.
_Avoid_: socket, pipe, socket path, address (an address names a Terminal)

**Terminal**:
A program running under a Core in a terminal that outlives whoever started it: `live` while the program runs, `finished` once the program ended.
_Avoid_: pane, tab, session, process, agent (an agent is one kind of program)

**Address**:
How a Terminal is named in a Request: its id (`t7`), its unique live name (`review`), or `machine/t7` for one on another Machine.
_Avoid_: id, terminal id, name (a name is one kind of Address), path

**Caller**:
The Terminal Pi itself runs in, when it belongs to the Core being addressed. Terminals the agent starts are its children, and it is the Terminal a Message ends a Wait for.
_Avoid_: parent (a parent is any Terminal that started another), home terminal, current terminal, HC_TERMINAL_ID

**Child**:
A Terminal started from another one, its parent. It ends with its parent unless it was started to outlive it.
_Avoid_: worker, helper, sub-agent, subprocess

**Status**:
What a Terminal's program reports about itself, in its own words: usually `idle`, `working`, `done`, `blocked` or `error`. It is the only account of what a program is doing; a Read is never taken for one.
_Avoid_: state (a Terminal is live or finished), agent state, screen

**Blocked**:
The Status of a Terminal whose program needs a person, for a permission or an answer. A Send to it is refused unless forced.
_Avoid_: stuck, waiting, paused

**Send**:
Text pasted into a Terminal and submitted, as a person would type it.
_Avoid_: write, input, keys, message

**Message**:
Text that arrives in a Terminal's input from another Terminal, as when a Child reports to its parent. A Message to the Caller ends a Wait.
_Avoid_: note, report, notification, ping

**Document**:
An opaque JSON value the Core keeps by name, on this Core or on a Machine, and changes only whole: a write replaces or deletes it, and carries the Version it read. Between agents, the place for what a screen is bad at.
_Avoid_: doc (outside a method or a tool name), file, note, blob, store

**Version**:
What a Document is at: zero when never written, moved on by every write, kept by a deletion. A write carries the Version it read, and is refused when the Document has moved on since.
_Avoid_: revision, tag, counter, generation (a protocol generation is the Core's)

**Wait**:
Staying on a Terminal, or on the Caller's children, until it is no longer working, ends, prints given text, or a Message arrives.
_Avoid_: poll, sleep, block, watch

**Read**:
The screen of a Terminal, and the history above it, as Herdr Core sees it.
_Avoid_: output, log, tail, attach, capture

**Machine**:
Another computer with its own Core that the local Core reaches; its Terminals take `machine/t7` Addresses.
_Avoid_: host, remote, node, server

**Template**:
A named role for an agent: the command that starts it and the instructions its Task is appended to.
_Avoid_: preset, persona, skill, recipe

**Task**:
The first Message given to an agent when it is started.
_Avoid_: prompt, instruction, brief

**Request**:
One call on a Core: a method and its named parameters, answered by a result or a Refusal.
_Avoid_: RPC, call (a tool call is what the model makes; a Request is what reaches the Core), query

**Refusal**:
A Request that Herdr Core refused or could not complete, with a stable kind (`not_found`, `blocked`, `unavailable`, ...) and a hint.
_Avoid_: error (an Unreachable core is an error that is not a Refusal), exception, failure

**Unreachable**:
A Core that gave no usable answer at its Endpoint: nothing listens there, the connection closed before a reply, or the reply was not understood.
_Avoid_: offline, down, timeout

**Window**:
Herdr's desktop app, whose command is `herdr-app`: the spaces, tabs and panes in which a person sees the Core's Terminals. It adopts a Terminal by its labels, and owns what labels cannot say: a split's side, a Tab's name.
_Avoid_: app, herdr-app (that is its command), GUI, Herdr (that is the whole product, and the older multiplexer)

**Tab**:
A piece of work in a space of the Window: one or more Panes. A Terminal started with `place: tab` gets one of its own; with `place: split`, a Pane of the Caller's Tab.
_Avoid_: using it for a Terminal, which is the Core's and may have no Tab at all

**Pane**:
A Terminal's place in a Tab. A split adds one beside another, to the right or below; a Terminal without one is still a Child, shown under its parent.
_Avoid_: view, frame, window, split (a split is how a Pane is added)
