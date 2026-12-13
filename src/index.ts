/**
 * The Pi wiring: Herdr Core's operations as tools, the raw `herdr` tool for every other method, the /herdr command,
 * the prompt line that tells the model which terminal it runs in, the live footer showing the Caller's live children,
 * and automatic turns when a Child blocks, errors, finishes or loses its program. The Core's protocol is protocol.ts,
 * reached through core.ts; the endpoint and the caller come from endpoint.ts; what an agent can do is operations.ts;
 * how live children read in the footer is children.ts; the held event subscription and wake logic live in watch.ts.
 */

import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	RegisteredCommand,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

import { childrenLine } from "./children.ts";
import { type Core, createCore } from "./core.ts";
import { type Endpoint, type Environment, localHost, resolveCaller, resolveEndpoint } from "./endpoint.ts";
import {
	createOperations,
	type Operations,
	type Report,
	type RunSpec,
	type SendOptions,
	type WaitOptions,
	type WaitTarget,
} from "./operations.ts";
import type { Address, HelloResult, Json, Params, Terminal } from "./protocol.ts";
import { type ChildWatcher, watchChildren } from "./watch.ts";

export type ExtensionDependencies = {
	resolveEndpoint: (env: Environment) => Endpoint;
	/** The terminal Pi runs in, when the endpoint is the core that owns it. */
	resolveCaller: (env: Environment, endpoint: Endpoint) => Address | undefined;
	createCore: (endpoint: Endpoint) => Core;
};

function productionDependencies(): ExtensionDependencies {
	return {
		resolveEndpoint: (env) => resolveEndpoint(env, localHost()),
		resolveCaller,
		createCore: (endpoint) => createCore(endpoint),
	};
}

/** What went wrong, for the UI: this extension's errors already say what to do about it. */
const failure = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const ADDRESS = Type.String({ description: "The terminal: its address such as t7, its name, or machine/t7." });
const MACHINE = Type.String({ description: "Another machine, as Herdr Core names it." });
const SECONDS = (description: string) => Type.Number({ description });
const ListParams = Type.Object({
	all: Type.Optional(Type.Boolean({ description: "Include finished terminals." })),
});
const GetParams = Type.Object({
	terminal: Type.Optional(ADDRESS),
});
const ReadParams = Type.Object({
	terminal: Type.Optional(ADDRESS),
	lines: Type.Optional(Type.Integer({ minimum: 0, description: "Lines of history to include above the screen." })),
});
const RunParams = Type.Object({
	argv: Type.Optional(
		Type.Array(Type.String(), {
			description:
				'The program and its arguments: an agent with its task as its argument (["pi", "the task"]) starts interactively on it; or a template\'s name followed by its task.',
		}),
	),
	line: Type.Optional(
		Type.String({
			description:
				"A shell line instead of argv, for programs. An agent belongs in argv: run from a line in a one-shot print mode, or with its output piped or redirected, it draws nothing while it works.",
		}),
	),
	name: Type.Optional(Type.String({ description: "A name unique among the live terminals: 1-32 of a-z 0-9 - _ ." })),
	cwd: Type.Optional(Type.String({ description: "The folder to start in; by default the core's." })),
	on: Type.Optional(MACHINE),
	labels: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Labels, key and value." })),
	keep: Type.Optional(Type.Boolean({ description: "Bring the terminal back in place after it is lost." })),
	outliveParent: Type.Optional(
		Type.Boolean({
			description: "Keep it running when this Pi's program ends; a child ends with its parent by default.",
		}),
	),
	noNotify: Type.Optional(
		Type.Boolean({ description: "Keep Herdr Core from typing notes about it into this Pi's terminal." }),
	),
	removeAfterExit: Type.Optional(
		Type.Boolean({ description: "Remove it once it has exited and this Pi has its exit code." }),
	),
	place: Type.Optional(
		Type.Union([Type.Literal("split"), Type.Literal("tab")], {
			description:
				"Have Herdr's window show it: split, a pane beside this Pi in its tab; tab, a new tab of this Pi's space. It then outlives this Pi. Needs this Pi to run in a tab of Herdr's window.",
		}),
	),
	wait: Type.Optional(
		Type.Boolean({ description: "Wait until it is not working and return how that ended, with its output." }),
	),
	timeout: Type.Optional(SECONDS("Seconds before that wait checks in (Herdr Core's default is 180).")),
});
const SendParams = Type.Object({
	terminal: ADDRESS,
	text: Type.String({ description: "The text to paste, then submit with Enter." }),
	force: Type.Optional(
		Type.Boolean({
			description:
				"Type even while the program is blocked: it may answer its dialog. Never use it to bypass a permission decision.",
		}),
	),
	onlyIf: Type.Optional(
		Type.Union([Type.Literal("idle"), Type.Literal("working")], {
			description: "Only type if the status is exactly this.",
		}),
	),
	wait: Type.Optional(Type.Boolean({ description: "Then wait for the turn this send starts." })),
	timeout: Type.Optional(SECONDS("Seconds before that wait checks in (Herdr Core's default is 180).")),
});
const WaitParams = Type.Object({
	terminal: Type.Optional(ADDRESS),
	children: Type.Optional(
		Type.Union([Type.Literal("any"), Type.Literal("all")], {
			description:
				"any: the next news from this Pi's children, or a message to it. all: until none of them is working.",
		}),
	),
	output: Type.Optional(
		Type.String({ description: "For a program without a status: end once it printed this after the wait started." }),
	),
	timeout: Type.Optional(
		SECONDS("Seconds before the wait checks in (Herdr Core's default is 180); a check-in is not a failure."),
	),
});
const KillParams = Type.Object({
	terminal: ADDRESS,
	remove: Type.Optional(Type.Boolean({ description: "Also remove the finished terminal's record." })),
});
const DOC_NAME = Type.String({
	description:
		"The document's name, under the terminal name rules: 1-32 of a-z 0-9 - _ . starting with a lowercase letter or digit, and not shaped like an address (t7). So review-main, not review/main.",
});
const DOC_ON = Type.Optional(MACHINE);
const DocGetParams = Type.Object({
	name: DOC_NAME,
	on: DOC_ON,
});
const DocSetParams = Type.Object({
	name: DOC_NAME,
	value: Type.Unknown({
		description:
			"The document: any JSON value, passed as JSON itself and not as a string of JSON, at most 1 MiB. null deletes the document and keeps its version.",
	}),
	version: Type.Integer({
		minimum: 0,
		description:
			"The version herdr_doc_get stated, 0 for a name never written. The write is refused (conflict) when the document has moved on since: read it again, then decide.",
	}),
	on: DOC_ON,
});
const RawParams = Type.Object({
	method: Type.String({
		description: "The Herdr Core API method, such as terminal.label or machine.exec; /herdr methods lists them.",
	}),
	params: Type.Optional(
		Type.Object({}, { additionalProperties: Type.Unknown(), description: "The method's named parameters." }),
	),
});

const waitTarget = (params: Static<typeof WaitParams>): WaitTarget => {
	if (params.terminal && params.children) {
		throw new Error("Wait on one terminal or on children, not both.");
	}
	if (params.children) return { children: params.children };
	if (params.terminal) return { terminal: params.terminal };
	throw new Error("Wait on a terminal or on children: name the terminal, or pass children any or all.");
};

/** What the model reads of an operation, with Herdr Core's own result kept for logs. */
const answer = (report: Report) => ({
	content: [{ type: "text" as const, text: report.text }],
	details: report.result,
});

/** What the model is told about its place in Herdr Core, when it runs inside a terminal. */
function situated(caller: Address): string {
	return [
		`This Pi runs inside Herdr Core, as terminal ${caller}.`,
		"Start, talk to and wait for other programs and agents with the herdr_run, herdr_send, herdr_wait, herdr_read and herdr_list tools, and pass documents between agents with herdr_doc_get and herdr_doc_set:",
		"they reach Herdr Core from the host, where the shell may be sandboxed and lack the hc command.",
		"When a child blocks, hits an error, exits or loses its program, a turn starts for you on its own; an agent that finishes its task only goes idle, and starts no turn. Wait for children with herdr_wait (children: all), which ends once none is working.",
		"To open another Pi on screen, herdr_run with argv pi and place split, beside this one in its tab; with place tab, in a new tab.",
	].join(" ");
}

function listTool(operations: Operations): ToolDefinition {
	return {
		name: "herdr_list",
		label: "Herdr: list terminals",
		description:
			"List the terminals of the Herdr Core this Pi runs under: the live ones, or every one with all. Each line gives the address, name, status, program, folder, parent and age.",
		promptSnippet: "List Herdr terminals: address, status, program (herdr_list).",
		parameters: ListParams,
		async execute(_id, params: Static<typeof ListParams>, signal) {
			return answer(await operations.list({ all: params.all }, signal));
		},
	};
}

function getTool(operations: Operations): ToolDefinition {
	return {
		name: "herdr_get",
		label: "Herdr: inspect a terminal",
		description:
			"Show one terminal in detail: its status and who reported it, its program, its folder, its parent and labels. Without a terminal, the one this Pi runs in.",
		promptSnippet: "Inspect one Herdr terminal in detail (herdr_get).",
		parameters: GetParams,
		async execute(_id, params: Static<typeof GetParams>, signal) {
			return answer(await operations.get(params.terminal, signal));
		},
	};
}

function readTool(operations: Operations): ToolDefinition {
	return {
		name: "herdr_read",
		label: "Herdr: read a terminal",
		description:
			"Read a terminal's screen, and `lines` lines of history above it. The text is what the program drew; a status is never guessed from it, and a read that may be missing something says so first.",
		promptSnippet: "Read a Herdr terminal's screen and history (herdr_read).",
		parameters: ReadParams,
		async execute(_id, params: Static<typeof ReadParams>, signal) {
			return answer(await operations.read(params.terminal, params.lines, signal));
		},
	};
}

function runTool(operations: Operations): ToolDefinition {
	return {
		name: "herdr_run",
		label: "Herdr: start a terminal",
		description:
			'Start a program, an agent or a template in a new Herdr terminal that outlives this call, and return its address. It becomes a child of this Pi\'s terminal, listed under it in Herdr\'s agents list. An agent goes in `argv` with its task as its argument, as `["pi", "the task"]`: started interactively, it works on that task at once, where the person can watch and step in. With `place`, Herdr\'s window shows it: beside this Pi in its tab (`split`) or in a new tab (`tab`). With `wait`, return once it is not working, with its exit and output; without, come back at once and use herdr_wait and herdr_read.',
		promptSnippet: "Start a program, agent or template in a new Herdr terminal (herdr_run).",
		promptGuidelines: [
			'Start agents in the background with `herdr_run` (leave `wait` unset), give each a name and an exact scope, and put the task in the run as the agent\'s own argument: `argv: ["pi", "the task"]` starts a Pi on it at once, and a template takes its task after its name. A send to a booting agent can be dropped.',
			"Start agents interactively, through `herdr_run` with `argv`: never in a one-shot print mode (`pi -p`, `claude -p`), never through a `line` that pipes or redirects what they write. Such a terminal stays blank while the agent works, so under this Pi in Herdr's agents list there is nothing for the person to watch or step into, and a print mode leaves no agent for a second turn.",
			"For work that splits across children, start every child first with `herdr_run` (each with a `name` and its task, `wait` unset), then wait once with `herdr_wait` (`children: all`) instead of waiting on one child at a time, then collect from each with `herdr_read` or `herdr_doc_get`.",
			"Run anything slow in a Herdr terminal and wait with `herdr_wait`, so you stay reachable, and clean up what you started: `herdr_kill`, with `remove` once you have the result.",
			"For a Pi the person will use at the same time, pass place: split beside this Pi, or tab for a new tab. A child that works for this Pi needs no place: it shows under this Pi.",
		],
		parameters: RunParams,
		async execute(_id, params: Static<typeof RunParams>, signal) {
			return answer(await operations.run(runSpec(params), signal));
		},
	};
}

function runSpec(params: Static<typeof RunParams>): RunSpec {
	return {
		argv: params.argv,
		line: params.line,
		name: params.name,
		cwd: params.cwd,
		on: params.on,
		labels: params.labels,
		keep: params.keep,
		outliveParent: params.outliveParent,
		noNotify: params.noNotify,
		removeAfterExit: params.removeAfterExit,
		place: params.place,
		wait: params.wait,
		timeout: params.timeout,
	};
}

function sendTool(operations: Operations): ToolDefinition {
	return {
		name: "herdr_send",
		label: "Herdr: send text",
		description:
			"Paste `text` into a terminal and press Enter, as a person would type it, and report the turn it started. With `wait`, return once that turn ended: an agent's turn, as a program that reports no status is working until it exits, so on one the wait ends at its exit or at `timeout`. Refused while the program is blocked, as a person is needed then, unless `force`.",
		promptSnippet: "Type text into a Herdr terminal and submit it (herdr_send).",
		promptGuidelines: [
			"Wait after a send for an agent's turn only: a program that reports no status has none and works until it exits, so `wait` on one holds until it exits or `timeout` checks in (Herdr Core's default is 180 s). Read such a program's screen, or wait with `herdr_wait` and `output`.",
		],
		parameters: SendParams,
		async execute(_id, params: Static<typeof SendParams>, signal) {
			const options: SendOptions = {
				force: params.force,
				onlyIf: params.onlyIf,
				wait: params.wait,
				timeout: params.timeout,
			};
			return answer(await operations.send(params.terminal, params.text, options, signal));
		},
	};
}

function waitTool(operations: Operations): ToolDefinition {
	return {
		name: "herdr_wait",
		label: "Herdr: wait",
		description:
			"Wait until a terminal is no longer working, or for news from this Pi's children (`children: any`) or for all of them to stop (`children: all`). It returns when the program changes status, ends, prints `output`, a message arrives, or the timeout checks in. One wait per call; never sleep or poll instead.",
		promptSnippet: "Wait for a Herdr terminal to stop working, or for children's news (herdr_wait).",
		promptGuidelines: [
			"Wait with `herdr_wait`, never with sleep or polling; one wait per tool call, then read its result.",
		],
		parameters: WaitParams,
		async execute(_id, params: Static<typeof WaitParams>, signal) {
			const options: WaitOptions = { output: params.output, timeout: params.timeout };
			return answer(await operations.wait(waitTarget(params), options, signal));
		},
	};
}

function killTool(operations: Operations): ToolDefinition {
	return {
		name: "herdr_kill",
		label: "Herdr: end a terminal",
		description:
			"End a terminal's program, by hangup and then escalation, and report how it ended. With `remove`, remove its record once it has finished. The terminal this Pi itself runs in is refused, by address or by name, as ending it would end this Pi; only terminals this Pi started are yours to end.",
		promptSnippet: "End a Herdr terminal's program (herdr_kill).",
		parameters: KillParams,
		async execute(_id, params: Static<typeof KillParams>, signal) {
			// Without a terminal there is nothing to end: this tool never guesses. The operation refuses the one Pi runs in when it is named.
			if (!params.terminal) {
				throw new Error(
					"Name the terminal to end: this tool never guesses, as the one Pi runs in is not yours to end.",
				);
			}
			return answer(await operations.kill(params.terminal, { remove: params.remove }, signal));
		},
	};
}

function typedTools(operations: Operations): ToolDefinition[] {
	return [
		listTool(operations),
		getTool(operations),
		readTool(operations),
		runTool(operations),
		sendTool(operations),
		waitTool(operations),
		killTool(operations),
		docGetTool(operations),
		docSetTool(operations),
	];
}

function docGetTool(operations: Operations): ToolDefinition {
	return {
		name: "herdr_doc_get",
		label: "Herdr: read a document",
		description:
			"Read the JSON document Herdr Core keeps under a name, with its version: on this core, or on a machine with `on`. The version is what a write carries: pass it to `herdr_doc_set` to change the document; that write is refused when the document moved on since. Version 0 with no document means never written; a later version with no document means deleted.",
		promptSnippet: "Read a document Herdr Core keeps by name, with its version (herdr_doc_get).",
		parameters: DocGetParams,
		async execute(_id, params: Static<typeof DocGetParams>, signal) {
			return answer(await operations.docGet(params.name, { on: params.on }, signal));
		},
	};
}

function docSetTool(operations: Operations): ToolDefinition {
	return {
		name: "herdr_doc_set",
		label: "Herdr: write a document",
		description:
			"Write a JSON document under a name, replacing it whole, while `version` is still the one `herdr_doc_get` stated: `value: null` deletes it and keeps its version. Answers with the new version, which its next write carries. When the document was written in between, the write is refused with `conflict`: read again, then decide. At most 1 MiB; every write emits a doc event.",
		promptSnippet: "Write a document Herdr Core keeps by name, with the version it was read at (herdr_doc_set).",
		promptGuidelines: [
			"Between agents, keep what a screen is bad at in a document, written with `herdr_doc_set` and read with `herdr_doc_get`: a reviewer's findings, a plan for a child to follow, the parts of a fan-out as they come in. A file needs a path and a format agreed beforehand, and a read of a child's screen gives text meant for a person.",
		],
		parameters: DocSetParams,
		async execute(_id, params: Static<typeof DocSetParams>, signal) {
			// A document is opaque: the value crosses as the model gave it, for the core to keep as it is or refuse.
			const value = params.value as Json;
			return answer(await operations.docSet(params.name, value, params.version, { on: params.on }, signal));
		},
	};
}

function rawTool(core: Core): ToolDefinition {
	return {
		name: "herdr",
		label: "Herdr: call the API",
		description:
			"Call any Herdr Core API method directly, for what the typed herdr_ tools do not cover. `method` is the API method (/herdr methods lists them; `hc schema` documents them) and `params` its named parameters. Returns the raw result as JSON; a refusal keeps Herdr Core's kind and hint.",
		promptSnippet: "Call a Herdr Core API method directly (herdr).",
		parameters: RawParams,
		async execute(_id, params: Static<typeof RawParams>, signal) {
			// The raw tool is where what the model wrote crosses into the wire: it is sent as it is, for the core to judge.
			const named = (params.params ?? {}) as Params;
			const result = await core.call(params.method, named, signal);
			return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }], details: result };
		},
	};
}

function statusReport(
	hello: HelloResult,
	facts: { endpoint: Endpoint; caller: Address | undefined; live: string },
): string {
	const terminal = facts.caller
		? `This terminal: ${facts.caller}`
		: "This terminal: none, so Pi runs outside Herdr Core and what it starts has no parent";
	return [
		`Herdr Core ${hello.version} (generation ${hello.generation}), core ${hello.core.name}`,
		`Endpoint: ${facts.endpoint}`,
		terminal,
		`Live terminals: ${facts.live}`,
		`Methods: ${hello.methods.length} (/herdr methods)`,
	].join("\n");
}

function methodsReport(hello: HelloResult): string {
	return `Herdr Core ${hello.version} methods (${hello.methods.length}): ${hello.methods.join(", ")}`;
}

function liveCount(core: Core): Promise<string> {
	return core.call("terminal.list", {}).then(
		(listed) => String(listed.terminals.length),
		() => "unknown",
	);
}

function herdrCommand(context: {
	core: Core;
	endpoint: Endpoint;
	caller: Address | undefined;
}): Omit<RegisteredCommand, "name" | "sourceInfo"> {
	return {
		description:
			"Show Herdr Core status: the endpoint, the terminal Pi runs in, and the core; `/herdr methods` lists every API method",
		async handler(args, ctx: ExtensionCommandContext) {
			const subcommand = args.trim();
			if (subcommand && subcommand !== "methods") {
				ctx.ui.notify("Usage: /herdr [methods]", "warning");
				return;
			}
			let hello: HelloResult;
			try {
				hello = await context.core.call("hello", {});
			} catch (error) {
				ctx.ui.notify(failure(error), "error");
				return;
			}
			if (subcommand === "methods") {
				ctx.ui.notify(methodsReport(hello), "info");
				return;
			}
			const live = await liveCount(context.core);
			ctx.ui.notify(statusReport(hello, { endpoint: context.endpoint, caller: context.caller, live }), "info");
		},
	};
}

const FOOTER_KEY = "herdr";
const WAKE_TYPE = "herdr-child";

function sessionMonitor(core: Core, caller: Address | undefined, pi: ExtensionAPI) {
	let watcher: ChildWatcher | undefined;
	let uiCtx: ExtensionContext | undefined;
	let latest: readonly Terminal[] | undefined;

	const render = (ctx: ExtensionContext, terminals: readonly Terminal[] | undefined) => {
		if (!caller || !ctx.hasUI) return;
		const line = terminals
			? childrenLine(terminals, caller, {
					style: (tone, text) => ctx.ui.theme.fg(tone, text),
				})
			: undefined;
		ctx.ui.setStatus(FOOTER_KEY, line);
	};

	const start = (ctx: ExtensionContext) => {
		if (!caller) return;
		const previous = watcher;
		watcher = undefined;
		void previous?.stop();
		uiCtx = ctx;
		latest = undefined;
		watcher = watchChildren({
			core,
			caller,
			onChildren(terminals) {
				latest = terminals;
				if (uiCtx) render(uiCtx, terminals);
			},
			onWake(wake) {
				pi.sendMessage(
					{
						customType: WAKE_TYPE,
						content: wake.line,
						display: true,
						details: { address: wake.address, reason: wake.reason, terminal: wake.terminal },
					},
					{ triggerTurn: true, deliverAs: "steer" },
				);
			},
		});
	};

	const refresh = (ctx: ExtensionContext) => {
		uiCtx = ctx;
		if (latest !== undefined) render(ctx, latest);
	};

	const stop = (): Promise<void> | undefined => {
		uiCtx = undefined;
		latest = undefined;
		const active = watcher;
		watcher = undefined;
		return active?.stop();
	};

	return { start, refresh, stop };
}

export function createExtension(deps: ExtensionDependencies): ExtensionFactory {
	return (pi) => {
		const env = process.env;
		const endpoint = deps.resolveEndpoint(env);
		const caller = deps.resolveCaller(env, endpoint);
		const core = deps.createCore(endpoint);
		const operations = createOperations({ core, caller });
		const monitor = sessionMonitor(core, caller, pi);

		for (const tool of typedTools(operations)) pi.registerTool(tool);
		pi.registerTool(rawTool(core));
		pi.registerCommand("herdr", herdrCommand({ core, endpoint, caller }));
		pi.on("before_agent_start", (event) =>
			caller ? { systemPrompt: `${event.systemPrompt}\n\n${situated(caller)}` } : undefined,
		);
		pi.on("session_start", (_event, ctx) => monitor.start(ctx));
		pi.on("turn_end", (_event, ctx) => monitor.refresh(ctx));
		pi.on("session_shutdown", () => monitor.stop());
	};
}

export default createExtension(productionDependencies());
