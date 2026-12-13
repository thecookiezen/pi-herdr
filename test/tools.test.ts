// Exercise the extension as Pi loads it, without a Herdr Core process: the typed tools reach the operations and the
// core behind them with the caller attached, the raw tool passes a call through as it is, /herdr reports what the
// core says of itself, and the system prompt names the terminal Pi runs in. The core is core-fixture.ts's scripted
// one behind the real Core client; nothing is mocked at the module.

import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionHandler,
	ExtensionToolContext,
	RegisteredCommand,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { AbortedError, createCore } from "../src/core.ts";
import { createExtension } from "../src/index.ts";
import {
	type Listener,
	lines,
	listen,
	refusal,
	type Script,
	type ScriptedCore,
	startCore,
	waitUntil,
	withEndpoint,
} from "./core-fixture.ts";
import { build, CALLER, findings, review, script, shell, WINDOW_LABELS } from "./sample.ts";

describe("Herdr tools and Pi wiring", () => {
	let scripted: ScriptedCore;
	const open: Listener[] = [];
	let tools: Map<string, ToolDefinition>;
	let commands: Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>;
	let beforeAgentStart: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>;
	let handlers: Map<string, (event: unknown, ctx: ExtensionContext) => unknown>;
	let notified: Array<{ text: string; level: string | undefined }>;
	let statuses: Array<{ key: string; text: string | undefined }>;
	let sentMessages: Array<{
		message: { customType: string; content: unknown; display: boolean; details?: unknown };
		options?: { triggerTurn?: boolean; deliverAs?: string };
	}>;

	async function core(overrides: Script = {}): Promise<ScriptedCore> {
		scripted = await startCore(script(overrides));
		open.push(scripted);
		return scripted;
	}

	/** Loads the extension for Pi running in `caller`, or in no terminal at all for null. */
	function load(core: Listener, caller: string | null = CALLER) {
		tools = new Map();
		commands = new Map();
		handlers = new Map();
		notified = [];
		statuses = [];
		sentMessages = [];
		createExtension({
			resolveEndpoint: () => core.endpoint,
			resolveCaller: () => (caller === null ? undefined : caller),
			createCore: (endpoint) => createCore(endpoint),
		})({
			registerTool: (tool: ToolDefinition) => {
				tools.set(tool.name, tool);
			},
			registerCommand: (name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">) => {
				commands.set(name, options);
			},
			sendMessage: (
				message: { customType: string; content: unknown; display: boolean; details?: unknown },
				options?: { triggerTurn?: boolean; deliverAs?: string },
			) => {
				sentMessages.push({ message, options });
			},
			on: (event: string, handler: unknown) => {
				// The registration name decides the handler's event and result types.
				if (event === "before_agent_start") {
					beforeAgentStart = handler as ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>;
				}
				handlers.set(event, handler as (event: unknown, ctx: ExtensionContext) => unknown);
				return () => {};
			},
		} as unknown as ExtensionAPI);
	}

	afterEach(async () => {
		if (handlers?.has("session_shutdown")) await emit("session_shutdown");
		for (const listener of open.splice(0)) await listener.close();
	});

	const tool = (name: string): ToolDefinition => {
		const found = tools.get(name);
		if (!found) throw new Error(`No tool named ${name}`);
		return found;
	};
	const toldAbout = (name: string): string => {
		const found = tool(name);
		return [found.description, ...(found.promptGuidelines ?? []), JSON.stringify(found.parameters)].join(" ");
	};
	const execute = (name: string, params: Record<string, unknown>, signal?: AbortSignal) =>
		tool(name).execute("test-call", params, signal, undefined, undefined as unknown as ExtensionToolContext);
	const text = (result: { content: Array<{ type: string; text?: string }> }) => {
		const block = result.content[0];
		if (block.type !== "text" || block.text === undefined) throw new Error("Expected text output");
		return block.text;
	};
	const requests = () => scripted.requests.map(({ method, params }) => ({ method, params }));
	const command = (args: string) => {
		const registered = commands.get("herdr");
		if (!registered) throw new Error("No command named herdr");
		return registered.handler(args, {
			ui: { notify: (text: string, level?: string) => notified.push({ text, level }) },
		} as unknown as ExtensionCommandContext);
	};
	const uiContext = (hasUI = true): ExtensionContext =>
		({
			hasUI,
			ui: {
				setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
				theme: { fg: (color: string, text: string) => `[${color}]${text}[/${color}]` },
			},
		}) as unknown as ExtensionContext;
	const emit = (event: "session_start" | "turn_end" | "session_shutdown", ctx = uiContext()) => {
		const handler = handlers.get(event);
		if (!handler) throw new Error(`No handler registered for ${event}`);
		return handler({}, ctx);
	};

	it("registers a typed tool per operation and the raw tool, each saying what it is for", async () => {
		load(await core());

		expect([...tools.keys()].sort()).toEqual([
			"herdr",
			"herdr_doc_get",
			"herdr_doc_set",
			"herdr_get",
			"herdr_kill",
			"herdr_list",
			"herdr_read",
			"herdr_run",
			"herdr_send",
			"herdr_wait",
		]);
		for (const tool of tools.values()) {
			expect(tool.label).toMatch(/^Herdr: /);
			expect(tool.description).not.toBe("");
			expect(tool.promptSnippet).toBeDefined();
		}
	});

	it("registers /herdr and no other command", async () => {
		load(await core());

		expect([...commands.keys()]).toEqual(["herdr"]);
	});

	it.each([
		["herdr_list", { all: true }, "terminal.list", { all: true }],
		["herdr_get", {}, "terminal.get", { terminal: "t3", caller: "t3" }],
		["herdr_read", { terminal: "t7", lines: 40 }, "terminal.read", { terminal: "t7", lines: 40, caller: "t3" }],
		[
			"herdr_run",
			{ argv: ["cargo", "test"], name: "tests" },
			"terminal.run",
			{ argv: ["cargo", "test"], name: "tests", caller: "t3" },
		],
		[
			"herdr_send",
			{ terminal: "t7", text: "go on", wait: true },
			"terminal.send",
			{ terminal: "t7", text: "go on", wait: true, caller: "t3" },
		],
		["herdr_wait", { children: "all" }, "terminal.wait", { terminal: "t3", children: "all", caller: "t3" }],
	])("routes %s to %s with the caller attached", async (tool, params, method, expected) => {
		load(await core());

		await execute(tool, params);

		expect(requests()).toEqual([{ method, params: expected }]);
	});

	it("ends a terminal and removes it when asked, having looked up which terminal that is", async () => {
		load(await core());

		await execute("herdr_kill", { terminal: "t9", remove: true });

		expect(requests()).toEqual([
			{ method: "terminal.get", params: { terminal: "t9" } },
			{ method: "terminal.kill", params: { terminal: "t9", caller: "t3" } },
			{ method: "terminal.rm", params: { terminal: "t9", caller: "t3" } },
		]);
	});

	it("refuses to end the terminal Pi runs in, sending nothing but the lookup", async () => {
		load(await core());

		await expect(execute("herdr_kill", { terminal: "t3" })).rejects.toThrow(
			"t3 is the terminal this Pi runs in: ending it would end this Pi.",
		);

		expect(requests()).toEqual([{ method: "terminal.get", params: { terminal: "t3" } }]);
	});

	it("tells the model that a send's wait is for an agent's turn", async () => {
		load(await core());

		expect(tool("herdr_send").promptGuidelines?.join(" ")).toMatch(/a program that reports no status has none/);
	});

	it("tells the model to start an agent interactively, since any other start leaves its terminal blank", async () => {
		load(await core());

		const told = toldAbout("herdr_run");

		// Where the model chooses how to start an agent, the start that shows it working and the ones that hide it are each named.
		expect(told).toMatch(/argv: \["pi", "the task"\]/);
		expect(told).toMatch(/one-shot print mode \(`pi -p`, `claude -p`\)/);
		expect(told).toMatch(/`line` that pipes or redirects/);
		expect(told).toMatch(/blank while the agent works/);
	});

	it("tells the model how to fan out across children: start every child first, wait once on children: all, then collect", async () => {
		load(await core());

		const told = toldAbout("herdr_run");

		// The fan-out pattern names all three steps in order, and steers clear of the false starts: runs that wait, nameless children, and one-by-one waits.
		expect(told).toMatch(/start every child first.*children: all.*collect/i);
		expect(told).toMatch(/`name`.*task.*`wait` unset/i);
		expect(told).toMatch(/wait once with `herdr_wait` \(`children: all`\)/i);
		expect(told).toMatch(/one child at a time/i);
		expect(told).toMatch(/`herdr_read` or `herdr_doc_get`/);
	});

	it("places a run beside this Pi in its tab through the window's labels, when asked", async () => {
		load(
			await core({
				"terminal.get": (params) => (params.terminal === "t3" ? { ...shell, labels: WINDOW_LABELS } : review),
			}),
		);

		const result = await execute("herdr_run", { argv: ["pi"], name: "peer", place: "split" });

		expect(requests()).toEqual([
			{ method: "terminal.get", params: { terminal: "t3", caller: "t3" } },
			{
				method: "terminal.run",
				params: {
					argv: ["pi"],
					name: "peer",
					cwd: "/home/me",
					labels: WINDOW_LABELS,
					outlive_parent: true,
					caller: "t3",
				},
			},
		]);
		expect(text(result)).toContain("Herdr's window shows it beside this Pi, in the same tab.");
	});

	it("returns to the model what the operations rendered", async () => {
		load(await core());

		const listed = text(await execute("herdr_list", {}));
		const read = text(await execute("herdr_read", { terminal: "t7" }));

		// Ages come from the real clock here; their shape is operations.test.ts's to pin.
		expect(listed.split("\n")).toEqual([
			"2 live terminals:",
			expect.stringMatching(/^- t3 · live, started \S+ ago · no status · \/bin\/zsh · \/home\/me$/),
			expect.stringMatching(
				/^- t7 "review" · live, started \S+ ago · working \(turn 3\) · template reviewer · claude "Review only/,
			),
			"(2 finished, not shown; all: true lists them)",
		]);
		expect(read).toBe("$ hc ls\nt7  review  working\n");
	});

	it("passes a raw call through as it is and returns the raw result as JSON", async () => {
		const machines = {
			machines: [{ id: "m1", name: "vps", host: "vps", target: "vps", state: "connected", version: "0.1.23" }],
		};
		load(await core({ "machine.list": machines }));

		const result = await execute("herdr", { method: "machine.list", params: { on: "vps" } });

		expect(requests()).toEqual([{ method: "machine.list", params: { on: "vps" } }]);
		expect(text(result)).toBe(JSON.stringify(machines, null, 2));
		expect(result.details).toEqual(machines);
	});

	it("needs a target for a wait, one terminal or children, and sends nothing without one", async () => {
		load(await core());

		await expect(execute("herdr_wait", {})).rejects.toThrow(/Wait on a terminal or on children/);
		await expect(execute("herdr_wait", { terminal: "t7", children: "any" })).rejects.toThrow(/not both/);

		expect(requests()).toEqual([]);
	});

	it("never guesses which terminal to end", async () => {
		load(await core());

		await expect(execute("herdr_kill", {})).rejects.toThrow(/Name the terminal to end/);

		expect(requests()).toEqual([]);
	});

	it.each([
		["herdr_doc_get", "doc.get", { name: "review-main" }],
		["herdr_doc_get", "doc.get", { name: "review-main", on: "vps" }],
		["herdr_doc_set", "doc.set", { name: "review-main", value: { findings: [] }, version: 2 }],
		["herdr_doc_set", "doc.set", { name: "review-main", value: null, version: 2, on: "vps" }],
	])("sends %s to %s as it is, with no caller attached: a document is no terminal's", async (tool, method, params) => {
		load(await core());

		await execute(tool, params);

		expect(requests()).toEqual([{ method, params }]);
	});

	it("returns to the model a document with its version, and the version a write left it at", async () => {
		load(await core());

		const read = await execute("herdr_doc_get", { name: "review-main" });
		const written = await execute("herdr_doc_set", { name: "review-main", value: { findings: [] }, version: 2 });
		const absent = await execute("herdr_doc_get", { name: "plan" });

		expect(text(read)).toBe(
			'review-main at version 2:\n{\n  "branch": "main",\n  "findings": [\n    "src/x.rs:12: borrows twice"\n  ]\n}',
		);
		expect(read.details).toEqual(findings);
		expect(text(written)).toBe("Wrote review-main, now at version 3: its next write carries version 3.");
		expect(written.details).toEqual({ version: 3 });
		expect(text(absent)).toBe("plan at version 0: no document, never written. A first write carries version 0.");
	});

	it("has a write carry the version it read, and a value of any JSON", async () => {
		load(await core());

		const write = tool("herdr_doc_set").parameters as unknown as {
			required: string[];
			properties: Record<string, Record<string, unknown>>;
		};
		const read = tool("herdr_doc_get").parameters as unknown as typeof write;

		expect(write.required).toEqual(["name", "value", "version"]);
		expect(write.properties.value.type).toBeUndefined();
		expect(write.properties.version).toMatchObject({ type: "integer", minimum: 0 });
		expect(read.required).toEqual(["name"]);
	});

	it("tells the model of a write on a version that moved on, with the kind and hint the core gave", async () => {
		load(
			await core({
				"doc.set": refusal(
					"conflict",
					'document "review-main" is at version 3, not 2',
					"read doc.get and retry with its version",
				),
			}),
		);

		await expect(execute("herdr_doc_set", { name: "review-main", value: null, version: 2 })).rejects.toMatchObject({
			name: "CoreError",
			kind: "conflict",
			message:
				'Herdr Core answered with conflict: document "review-main" is at version 3, not 2 (read doc.get and retry with its version)',
		});
	});

	it("tells the model what a document is for, between agents", async () => {
		load(await core());

		const told = [tool("herdr_doc_set").promptGuidelines ?? []].join(" ");

		expect(told).toMatch(/herdr_doc_set/);
		expect(told).toMatch(/herdr_doc_get/);
		expect(told).toMatch(/a read of a child's screen gives text meant for a person/);
	});

	it("tells the model what a refusal said, with its kind and hint", async () => {
		load(await core({ "terminal.get": refusal("not_found", "no terminal t9", "hc ls lists the live terminals") }));

		await expect(execute("herdr_get", { terminal: "t9" })).rejects.toMatchObject({
			name: "CoreError",
			kind: "not_found",
			message: "Herdr Core answered with not_found: no terminal t9 (hc ls lists the live terminals)",
		});
	});

	it("tells the model when no core can be reached, and where it looked", async () => {
		const gone = await core();
		load(gone);
		await gone.close();

		await expect(execute("herdr_list", {})).rejects.toMatchObject({
			name: "UnreachableError",
			endpoint: gone.endpoint,
			message: expect.stringContaining(`Herdr Core is unreachable at ${gone.endpoint}`),
		});
	});

	it("drops a waiting call when Pi aborts it", async () => {
		const silent = await listen((socket) => lines(socket, () => {}));
		open.push(silent);
		load(silent);
		const controller = new AbortController();

		const call = execute("herdr_wait", { terminal: "t7" }, controller.signal);
		setTimeout(() => controller.abort(), 20);

		await expect(call).rejects.toBeInstanceOf(AbortedError);
	});

	it("names the terminal Pi runs in, and says which child events start a turn on their own and that an agent going idle is not one of them, in the system prompt", async () => {
		load(await core());

		const result = await beforeAgentStart(
			{ systemPrompt: "You are Pi." } as BeforeAgentStartEvent,
			{} as ExtensionContext,
		);

		expect(result?.systemPrompt).toBe(
			"You are Pi.\n\nThis Pi runs inside Herdr Core, as terminal t3. Start, talk to and wait for other programs and agents with the herdr_run, herdr_send, herdr_wait, herdr_read and herdr_list tools, and pass documents between agents with herdr_doc_get and herdr_doc_set: they reach Herdr Core from the host, where the shell may be sandboxed and lack the hc command. When a child blocks, hits an error, exits or loses its program, a turn starts for you on its own; an agent that finishes its task only goes idle, and starts no turn. Wait for children with herdr_wait (children: all), which ends once none is working. To open another Pi on screen, herdr_run with argv pi and place split, beside this one in its tab; with place tab, in a new tab.",
		);
	});

	it("adds nothing to the system prompt outside a Herdr Core terminal", async () => {
		load(await core(), null);

		expect(
			await beforeAgentStart({ systemPrompt: "You are Pi." } as BeforeAgentStartEvent, {} as ExtensionContext),
		).toBeUndefined();
	});

	it("/herdr shows the endpoint, the terminal and the core", async () => {
		const up = await core();
		load(up);

		await command("");

		expect(notified).toEqual([
			{
				text: [
					"Herdr Core 0.1.23 (generation 1), core default",
					`Endpoint: ${up.endpoint}`,
					"This terminal: t3",
					"Live terminals: 2",
					"Methods: 6 (/herdr methods)",
				].join("\n"),
				level: "info",
			},
		]);
	});

	it("/herdr names no terminal outside Herdr Core", async () => {
		load(await core(), null);

		await command("");

		expect(notified[0]?.text).toContain(
			"This terminal: none, so Pi runs outside Herdr Core and what it starts has no parent",
		);
	});

	it("/herdr methods lists every method the core answers", async () => {
		load(await core());

		await command("methods");

		expect(notified).toEqual([
			{
				text: "Herdr Core 0.1.23 methods (6): hello, machine.exec, terminal.get, terminal.kill, terminal.list, terminal.wait",
				level: "info",
			},
		]);
	});

	it("/herdr reports a core it cannot reach", async () => {
		const gone = await core();
		load(gone);
		await gone.close();

		await command("");

		expect(notified).toEqual([{ text: expect.stringContaining("Herdr Core is unreachable at"), level: "error" }]);
	});

	it("/herdr explains the argument it understands and asks the core for nothing else", async () => {
		load(await core());

		await command("rebuild");

		expect(notified).toEqual([{ text: "Usage: /herdr [methods]", level: "warning" }]);
		expect(requests()).toEqual([]);
	});

	it("populates the footer on session_start, updates live as child events arrive, refreshes on turn_end without polling, and clears when none remain", async () => {
		const blocked = {
			...review,
			address: "t10",
			name: "tests",
			status: { state: "blocked", kind: "permission" },
		};
		const up = await core({
			"events.subscribe": { channel: null, seq: 1, terminals: [review] },
		});
		load(up);

		emit("session_start");
		await waitUntil(() => statuses.length === 1);

		// A new Blocked child arrives -> footer updates live with Blocked first and highlighted.
		up.push({ method: "event", params: { seq: 2, type: "created", terminal: "t10", data: blocked } });
		await waitUntil(() => statuses.length === 2);

		// turn_end re-renders elapsed durations from the held snapshot without sending another Request.
		emit("turn_end");

		// Both children finish -> footer clears.
		up.push({
			method: "event",
			params: {
				seq: 3,
				type: "finished",
				terminal: "t10",
				data: { reason: "exited", exit_code: 0, signal: null, finished_ms: 1 },
			},
		});
		up.push({
			method: "event",
			params: {
				seq: 4,
				type: "finished",
				terminal: "t7",
				data: { reason: "exited", exit_code: 0, signal: null, finished_ms: 2 },
			},
		});
		await waitUntil(() => statuses.length === 5);

		expect(requests()).toEqual([{ method: "events.subscribe", params: { children_of: CALLER } }]);
		expect(statuses).toEqual([
			{ key: "herdr", text: expect.stringMatching(/^t7 review working \S+$/) },
			{
				key: "herdr",
				text: expect.stringMatching(/^\[warning\]t10 tests blocked\[\/warning\] · t7 review working \S+$/),
			},
			{
				key: "herdr",
				text: expect.stringMatching(/^\[warning\]t10 tests blocked\[\/warning\] · t7 review working \S+$/),
			},
			{ key: "herdr", text: expect.stringMatching(/^t7 review working \S+$/) },
			{ key: "herdr", text: undefined },
		]);
	});

	it("draws nothing in the footer when ctx.hasUI is false, while still waking Pi on child events", async () => {
		const up = await core({
			"events.subscribe": { channel: null, seq: 1, terminals: [review] },
		});
		load(up);

		emit("session_start", uiContext(false));
		await up.waitForSubscriber();
		up.push({
			method: "event",
			params: {
				seq: 2,
				type: "status",
				terminal: "t7",
				data: { status: { state: "error", msg: "crash" }, status_ms: 1000 },
			},
		});
		await waitUntil(() => sentMessages.length === 1);
		emit("turn_end", uiContext(false));

		expect(statuses).toEqual([]);
		expect(sentMessages[0]?.message.content).toBe('t7 "review" · error: crash');
	});

	it("draws nothing and sends no Request outside a Herdr Core terminal", async () => {
		load(await core(), null);

		await emit("session_start");
		await emit("turn_end");

		expect(requests()).toEqual([]);
		expect(statuses).toEqual([]);
	});

	it("clears the footer quietly when the Core drops, without failing the session", async () => {
		const up = await core({
			"events.subscribe": { channel: null, seq: 1, terminals: [review] },
		});
		load(up);
		emit("session_start");
		await waitUntil(() => statuses.length === 1);

		await up.close();
		await waitUntil(() => statuses.length === 2);

		expect(statuses).toEqual([
			{ key: "herdr", text: expect.stringMatching(/^t7 review working \S+$/) },
			{ key: "herdr", text: undefined },
		]);
	});

	it("reconnects after a Core restart and wakes Pi for child changes missed while down", async () => {
		await withEndpoint(async (endpoint) => {
			let first: ScriptedCore | undefined;
			let second: ScriptedCore | undefined;
			try {
				first = await startCore(
					script({ "events.subscribe": { channel: null, seq: 10, terminals: [review, build] } }),
					endpoint,
				);
				load(first);
				emit("session_start");
				await waitUntil(() => statuses.length === 1);

				await first.close();
				first = undefined;
				await waitUntil(() => statuses.at(-1)?.text === undefined);

				const blocked = { ...review, status: { state: "blocked", kind: "question" }, status_ms: 5000 };
				second = await startCore(
					script({ "events.subscribe": { channel: null, seq: 1, terminals: [blocked, build] } }),
					endpoint,
				);
				await waitUntil(() => sentMessages.length === 1);

				expect(sentMessages).toEqual([
					{
						message: {
							customType: "herdr-child",
							content: 't7 "review" · blocked (question)',
							display: true,
							details: expect.objectContaining({ address: "t7", reason: "blocked" }),
						},
						options: { triggerTurn: true, deliverAs: "steer" },
					},
				]);
				expect(statuses.at(-1)).toEqual({
					key: "herdr",
					text: "[warning]t7 review blocked[/warning]",
				});
			} finally {
				await emit("session_shutdown");
				await first?.close();
				await second?.close();
			}
		});
	});

	it("drops the held event connection on session_shutdown and emits nothing afterward", async () => {
		const up = await core({
			"events.subscribe": { channel: null, seq: 1, terminals: [review] },
		});
		load(up);

		emit("session_start");
		await up.waitForSubscriber(1);
		await waitUntil(() => statuses.length === 1);

		// A second session_start replaces the previous watcher cleanly.
		emit("session_start");
		await up.waitForSubscriber(2);
		await waitUntil(() => up.activeSubscribers() === 1);

		await emit("session_shutdown");
		await waitUntil(() => up.activeSubscribers() === 0);

		expect(sentMessages).toEqual([]);
	});

	it("wakes Pi with a single steer line when a Child blocks, errors, finishes, or is lost", async () => {
		const up = await core({
			"events.subscribe": { channel: null, seq: 1, terminals: [review, build] },
		});
		load(up);

		await emit("session_start");
		await up.waitForSubscriber();

		up.push({
			method: "event",
			params: {
				seq: 2,
				type: "status",
				terminal: "t7",
				data: { status: { state: "blocked", kind: "permission" }, reported: true, status_ms: 1000 },
			},
		});
		up.push({
			method: "event",
			params: {
				seq: 3,
				type: "finished",
				terminal: "t7",
				data: { reason: "exited", exit_code: 0, signal: null, finished_ms: 2000 },
			},
		});

		await waitUntil(() => sentMessages.length === 2);

		expect(sentMessages).toEqual([
			{
				message: {
					customType: "herdr-child",
					content: 't7 "review" · blocked (permission)',
					display: true,
					details: expect.objectContaining({ address: "t7", reason: "blocked" }),
				},
				options: { triggerTurn: true, deliverAs: "steer" },
			},
			{
				message: {
					customType: "herdr-child",
					content: 't7 "review" · finished (code 0)',
					display: true,
					details: expect.objectContaining({ address: "t7", reason: "finished" }),
				},
				options: { triggerTurn: true, deliverAs: "steer" },
			},
		]);
	});
});
