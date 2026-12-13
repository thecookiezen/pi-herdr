/**
 * Herdr Core's wire vocabulary: the JSON-RPC methods and records this extension speaks, mirrored by hand from its
 * OpenRPC document (herdr-core's schema/hc.openrpc.json: core 0.1.23, protocol generation 1) and reduced to the
 * fields this extension reads. Herdr Core's API only grows, so a newer core answers these calls unchanged. Re-sync
 * this file against `hc schema` when a method it lists gains something the operations should use; a method missing
 * from `Calls` stays reachable through the raw `herdr` tool.
 */

/** A JSON value: Herdr Core's results are known in full only at run time. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type Params = Record<string, Json>;

/**
 * How a terminal is named in a call: its id (`t7`), its unique live name (`review`), or `machine/t7` for one on
 * another machine.
 */
export type Address = string;

/** What a terminal's program said about itself, in its own words: usually `idle`, `working`, `done`, `blocked` or `error`. */
export type Status = {
	state: string;
	title?: string;
	msg?: string;
	app?: string;
	kind?: string | null;
	progress?: number | null;
};

/** What runs in a terminal right now; absent once the terminal has finished. */
export type Foreground = {
	pid: number;
	name: string;
	argv: string[];
	cwd: string;
};

/** Whether a template's first message reached the agent. Herdr Core keeps it for later inspection, even after a restart. */
export type FirstMessage = {
	sent: boolean;
	reason?: string | null;
	started?: boolean | null;
	turn?: number | null;
};

/**
 * A program running under Herdr Core in a terminal that stays alive: `live` while its program runs, `finished` once
 * the program ended. Herdr Core sends more fields than these; they are left as they are.
 */
export type Terminal = {
	/** `t7`: this terminal for as long as this core keeps its record. */
	address: Address;
	/** Unique among the live terminals when set. */
	name?: string | null;
	/** The program's process id while running; absent when finished or lost. */
	pid?: number | null;
	/** The program and its arguments as it was started; for a template, the agent it starts. */
	argv: string[];
	/** The folder the program started in. */
	cwd: string;
	state: string;
	created_ms: number;
	finished_ms?: number | null;
	/** Why the program ended (`exited`, `killed`, `server_stop`, ...), or `spawn_pending` while its first start is unresolved. */
	reason?: string | null;
	exit_code?: number | null;
	signal?: number | null;
	title?: string;
	labels?: Record<string, string>;
	/** The terminal that started this one, fixed at its start. */
	parent?: string | null;
	template?: string | null;
	first_message?: FirstMessage | null;
	/** Whether Herdr Core brings it back in place after it is lost. */
	keep?: boolean;
	/** Whether its parent is told about its news. */
	notify?: boolean;
	/** Whether the program ever reported a status. */
	reported?: boolean;
	status?: Status | null;
	status_ms?: number | null;
	/** Goes up each time the status leaves `working`. */
	turn?: number;
	foreground?: Foreground | null;
};

/** A machine as `terminal.list` shows it: its profile and the state of its line now. */
export type MachineView = {
	id: string;
	name: string;
	host: string;
	target: string;
	state: string;
	version: string;
	temporary?: boolean;
	/** Why its line is in the state it is, when that needs a word. */
	why?: string | null;
};

export type ListResult = {
	terminals: Terminal[];
	machines: MachineView[];
	hidden_finished: number;
};

export type ReadResult = {
	text: string;
	/** False when part of what was asked for may be missing. */
	complete: boolean;
	/** `screen`, `history`, or `stitched`: a full-screen app, read by scrolling it. */
	how: string;
	/** `working`, `blocked` or `error`: only the screen is read meanwhile. `gap` or `unaligned`: a stitched read lost rows. */
	why?: string | null;
};

/**
 * Why a wait ended. `status`: the program stopped working. `exit`: it ended. `output`: it printed the awaited text.
 * `timeout`: a check-in, with `ended` false. `not_started`: a send did not start a turn. `message`: someone messaged
 * the waiter. `children`: the result holds one line per child, each `status`, `exit` or `running`.
 */
export type WaitReason = "status" | "exit" | "output" | "timeout" | "not_started" | "message" | "children" | "running";

export type WaitResult = {
	terminal: Address;
	/** False on a timeout: the terminal is still running. */
	ended: boolean;
	reason: WaitReason;
	status?: string | null;
	turn: number;
	exit_code?: number | null;
	signal?: number | null;
	/** With `children`: one result per child reported on. */
	children?: WaitResult[];
	/** With a message: who sent it; absent when a person did. */
	from?: string | null;
};

export type SendResult = {
	turn: number;
	/** Whether it went `working` within a few seconds; absent when it reports no status. */
	started?: boolean | null;
	/** Its status word when the text went in; absent when it never said. */
	status?: string | null;
	wait?: WaitResult | null;
};

export type RunResult = Terminal & {
	wait?: WaitResult | null;
	output?: string | null;
};

export type RemoveResult = {
	removed: Address;
};

/** What `doc.get` answers: the document under a name, and its version. A name never written reads as null at version 0; a deletion keeps its version. */
export type DocGetResult = {
	/** Any JSON value; null when nothing is under the name. */
	value: Json;
	/** Goes up with every write, a deletion included. The next write carries it. */
	version: number;
};

/** What `doc.set` answers: the version the write left the document at, which its next write carries. */
export type DocSetResult = {
	version: number;
};

export type CoreInfo = {
	id: string;
	name: string;
};

export type HelloResult = {
	core: CoreInfo;
	version: string;
	/** The protocol generation, which a client must speak. */
	generation: number;
	features: string[];
	methods: string[];
};

/** What `terminal.run` takes. Without `argv` and `line`, the machine's own shell starts. */
export type RunParams = {
	/** The program and its arguments, or a template's name followed by its task. */
	argv?: string[];
	/** A shell line instead of `argv`. */
	line?: string | null;
	caller?: Address;
	cwd?: string | null;
	env?: Record<string, string>;
	labels?: Record<string, string>;
	/** Unique among the live terminals: 1-32 of a-z 0-9 - _ */
	name?: string | null;
	/** Another machine, as `machine.list` names it; the terminal's address is then `machine/t7`. */
	on?: string | null;
	no_parent?: boolean;
	outlive_parent?: boolean;
	no_notify?: boolean;
	/** Remove the terminal once it has exited and the caller has its exit code. */
	rm?: boolean;
	keep?: boolean;
	/** Seconds before a wait checks in, leaving the terminal running. */
	timeout?: number | null;
	/** Wait until the program is not working, like `terminal.wait`. */
	wait?: boolean;
};

export type SendParams = {
	terminal: Address;
	text: string;
	caller?: Address;
	/** Type even while the program is blocked: it may answer its dialog. */
	force?: boolean;
	/** Only type if the status is exactly this word. */
	if?: "idle" | "working" | null;
	wait?: boolean;
	/** Seconds before that wait checks in. */
	timeout?: number | null;
};

export type WaitParams = {
	/** The terminal; with `children`, whose children (default: the caller). */
	terminal?: Address | null;
	/** `all`: until none of the children is working. `any`: the next news, or a message to the caller. */
	children?: "any" | "all" | null;
	/** For programs without a status: end when output printed after the wait started contains this text. */
	output?: string | null;
	/** Seconds before the wait checks in (Herdr Core's default is 180). */
	timeout?: number | null;
	caller?: Address;
};

/** A call on one terminal. `caller` lets the core count what the caller has seen and parent what it starts. */
export type Targeted = {
	terminal: Address;
	caller?: Address;
};

/** A document by name: this core's, or a machine's with `on`. Documents are the core's, not a terminal's, so no caller goes with them. */
export type DocParams = {
	/** Under the terminal name rules: 1-32 of a-z 0-9 - _ ., starting with a lowercase letter or digit, not shaped like an address (`t7`). */
	name: string;
	/** Another machine, as `machine.list` names it; omitted for this core. */
	on?: string | null;
};

/** What `doc.set` takes: a document, and the version it was read at. */
export type DocSetParams = DocParams & {
	/** Any JSON value, at most 1 MiB when serialized; null deletes the document, keeping its version. */
	value: Json;
	/** The version `doc.get` gave: the write is refused (`conflict`) unless the document is still at it. Zero for a name never written. */
	version: number;
};

/** Filter parameters for `events.subscribe`. Naming anything narrows what the subscription hears. */
export type SubscribeParams = {
	/** Only this terminal. */
	terminal?: Address | null;
	/** Only children of this terminal. */
	children_of?: Address | null;
	/** Only terminals carrying all of these labels. */
	labels?: Record<string, string>;
	/** Documents by name; a name ending in `*` is a prefix. */
	docs?: string[];
};

/** Initial snapshot answered by `events.subscribe`, before notifications follow. */
export type SubscribeResult = {
	/** Events after this sequence follow. After a `missed` snapshot, ignore events whose seq is not above it. */
	seq: number;
	/** Matching terminals here and on connected machines (`machine/t7`). */
	terminals: Terminal[];
	/** Framed mode: the channel events arrive on; plain mode: null. */
	channel?: number | null;
};

/** Fact-change payloads carried in `event` notifications, keyed by `type`. */
export type EventData = {
	created: Terminal;
	restarted: Terminal;
	lost: {
		reason?: string | null;
		exit_code?: number | null;
		signal?: number | null;
		finished_ms?: number | null;
	};
	finished: {
		reason?: string | null;
		exit_code?: number | null;
		signal?: number | null;
		finished_ms?: number | null;
	};
	removed: Record<string, never>;
	keep: { keep: boolean };
	status: {
		status: Status | null;
		records?: Record<string, Status>;
		reported?: boolean;
		status_ms?: number | null;
	};
	turn: { turn: number; state?: string | null };
	title: { title: string };
	labels: { labels: Record<string, string>; record?: Terminal };
	size: { cols: number; rows: number };
	foreground: Foreground | null;
	doc: { name: string; version: number };
};

export type TerminalEvent =
	| { seq: number; type: "created"; terminal: Address; data: EventData["created"] }
	| { seq: number; type: "restarted"; terminal: Address; data: EventData["restarted"] }
	| { seq: number; type: "lost"; terminal: Address; data: EventData["lost"] }
	| { seq: number; type: "finished"; terminal: Address; data: EventData["finished"] }
	| { seq: number; type: "removed"; terminal: Address; data: EventData["removed"] }
	| { seq: number; type: "keep"; terminal: Address; data: EventData["keep"] }
	| { seq: number; type: "status"; terminal: Address; data: EventData["status"] }
	| { seq: number; type: "turn"; terminal: Address; data: EventData["turn"] }
	| { seq: number; type: "title"; terminal: Address; data: EventData["title"] }
	| { seq: number; type: "labels"; terminal: Address; data: EventData["labels"] }
	| { seq: number; type: "size"; terminal: Address; data: EventData["size"] }
	| { seq: number; type: "foreground"; terminal: Address; data: EventData["foreground"] }
	| { seq: number; type: "doc"; machine?: string; data: EventData["doc"] };

/** A JSON-RPC notification arriving on a subscribed connection after its snapshot. */
export type EventNotification =
	| { method: "event"; params: TerminalEvent }
	| { method: "heartbeat"; params: { seq: number } }
	| { method: "missed"; params: { seq: number; terminals: Terminal[] } };

export type Calls = {
	hello: { params: { framed?: boolean }; result: HelloResult };
	"terminal.list": { params: { all?: boolean }; result: ListResult };
	"terminal.get": { params: Targeted; result: Terminal };
	"terminal.read": { params: Targeted & { lines?: number }; result: ReadResult };
	"terminal.run": { params: RunParams; result: RunResult };
	"terminal.send": { params: SendParams; result: SendResult };
	"terminal.wait": { params: WaitParams; result: WaitResult };
	"terminal.kill": { params: Targeted; result: Terminal };
	"terminal.rm": { params: Targeted; result: RemoveResult };
	"doc.get": { params: DocParams; result: DocGetResult };
	"doc.set": { params: DocSetParams; result: DocSetResult };
	"events.subscribe": { params: SubscribeParams; result: SubscribeResult };
};

/** A method this extension calls with typed parameters. Any other method is a plain string. */
export type Method = keyof Calls;

export type ParamsOf<M extends Method> = Calls[M]["params"];

export type ResultOf<M extends Method> = Calls[M]["result"];

/** A failure as Herdr Core reports it. `kind` is stable (`not_found`, `blocked`, `unavailable`, ...); the hint says what to do. */
export interface Refusal {
	code: number;
	message: string;
	kind: string;
	hint: string;
}
