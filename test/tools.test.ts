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
	SessionShutdownEvent,
	SessionStartEvent,
	ToolDefinition,
	TurnEndEvent,
	TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { AbortedError, createCore } from "../src/core.ts";
import { createExtension } from "../src/index.ts";
import { lines, listen, refusal, type Script, type ScriptedCore, startCore } from "./core-fixture.ts";
import { CALLER, findings, review, script, shell, WINDOW_LABELS } from "./sample.ts";

describe("Herdr tools and Pi wiring", () => {
	let scripted: ScriptedCore;
	let tools: Map<string, ToolDefinition>;
	let commands: Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>;
	let beforeAgentStart: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>;
	let sessionStart: ExtensionHandler<SessionStartEvent> | undefined;
	let sessionShutdown: ExtensionHandler<SessionShutdownEvent> | undefined;
	let turnEnd: ExtensionHandler<TurnEndEvent, TurnEndEventResult> | undefined;
	let notified: Array<{ text: string; level: string | undefined }>;
	let statuses: Array<{ key: string; text: string | undefined }>;

	async function core(overrides: Script = {}): Promise<ScriptedCore> {
		scripted = await startCore(script(overrides));
		return scripted;
	}

	/** Loads the extension for Pi running in `caller`, or in no terminal at all for null. */
	function load(core: ScriptedCore, caller: string | null = CALLER) {
		tools = new Map();
		commands = new Map();
		sessionStart = undefined;
		sessionShutdown = undefined;
		turnEnd = undefined;
		notified = [];
		statuses = [];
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
			on: (event: string, handler: unknown) => {
				// The registration name decides the handler's event and result types.
				if (event === "before_agent_start") {
					beforeAgentStart = handler as ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>;
				} else if (event === "session_start") {
					sessionStart = handler as ExtensionHandler<SessionStartEvent>;
				} else if (event === "session_shutdown") {
					sessionShutdown = handler as ExtensionHandler<SessionShutdownEvent>;
				} else if (event === "turn_end") {
					turnEnd = handler as ExtensionHandler<TurnEndEvent, TurnEndEventResult>;
				}
				return () => {};
			},
		} as unknown as ExtensionAPI);
	}

	afterEach(async () => {
		await scripted?.close();
	});

	const tool = (name: string): ToolDefinition => {
		const found = tools.get(name);
		if (!found) throw new Error(`No tool named ${name}`);
		return found;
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
	const emitTurnEnd = (ctx = uiContext()) => {
		if (!turnEnd) throw new Error("No handler registered for turn_end");
		return turnEnd({} as TurnEndEvent, ctx);
	};
	const emitSessionStart = (ctx = uiContext()) => {
		if (!sessionStart) throw new Error("No handler registered for session_start");
		return sessionStart({} as SessionStartEvent, ctx);
	};
	const emitSessionShutdown = (ctx = uiContext()) => {
		if (!sessionShutdown) throw new Error("No handler registered for session_shutdown");
		return sessionShutdown({} as SessionShutdownEvent, ctx);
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

		const run = tool("herdr_run");
		const told = [run.description, ...(run.promptGuidelines ?? []), JSON.stringify(run.parameters)].join(" ");

		// Where the model chooses how to start an agent, the start that shows it working and the ones that hide it are each named.
		expect(told).toMatch(/argv: \["pi", "the task"\]/);
		expect(told).toMatch(/one-shot print mode \(`pi -p`, `claude -p`\)/);
		expect(told).toMatch(/`line` that pipes or redirects/);
		expect(told).toMatch(/blank while the agent works/);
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
		const silent = { ...(await listen((socket) => lines(socket, () => {}))), requests: [] };
		scripted = silent;
		load(silent);
		const controller = new AbortController();

		const call = execute("herdr_wait", { terminal: "t7" }, controller.signal);
		setTimeout(() => controller.abort(), 20);

		await expect(call).rejects.toBeInstanceOf(AbortedError);
	});

	it("names the terminal Pi runs in, in the system prompt", async () => {
		load(await core());

		const result = await beforeAgentStart(
			{ systemPrompt: "You are Pi." } as BeforeAgentStartEvent,
			{} as ExtensionContext,
		);

		expect(result?.systemPrompt).toBe(
			"You are Pi.\n\nThis Pi runs inside Herdr Core, as terminal t3. Start, talk to and wait for other programs and agents with the herdr_run, herdr_send, herdr_wait, herdr_read and herdr_list tools, and pass documents between agents with herdr_doc_get and herdr_doc_set: they reach Herdr Core from the host, where the shell may be sandboxed and lack the hc command. To open another Pi on screen, herdr_run with argv pi and place split, beside this one in its tab; with place tab, in a new tab.",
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

	it("shows the Caller's live children in Pi's footer on turn_end and clears it when none remain", async () => {
		const blocked = {
			...review,
			address: "t10",
			name: "tests",
			status: { state: "blocked", kind: "permission" },
		};
		let terminals = [shell, review, blocked];
		load(
			await core({
				"terminal.list": () => ({ terminals, machines: [], hidden_finished: 0 }),
			}),
		);

		await emitTurnEnd();
		terminals = [shell];
		await emitTurnEnd();

		expect(requests()).toEqual([
			{ method: "terminal.list", params: {} },
			{ method: "terminal.list", params: {} },
		]);
		expect(statuses).toEqual([
			{
				key: "herdr",
				text: expect.stringMatching(/^\[warning\]t10 tests blocked\[\/warning\] · t7 review working \S+$/),
			},
			{ key: "herdr", text: undefined },
		]);
	});

	it("populates the footer on session_start so existing children appear before the first turn", async () => {
		load(await core());

		await emitSessionStart();

		expect(requests()).toEqual([{ method: "terminal.list", params: {} }]);
		expect(statuses).toEqual([{ key: "herdr", text: expect.stringMatching(/^t7 review working \S+$/) }]);
	});

	it("draws nothing and makes no Core call when ctx.hasUI is false", async () => {
		load(await core());

		await emitSessionStart(uiContext(false));
		await emitTurnEnd(uiContext(false));

		expect(requests()).toEqual([]);
		expect(statuses).toEqual([]);
	});

	it("draws nothing and makes no Core call outside a Herdr Core terminal", async () => {
		load(await core(), null);

		await emitSessionStart();
		await emitTurnEnd();

		expect(requests()).toEqual([]);
		expect(statuses).toEqual([]);
	});

	it("clears the footer quietly when the Core is unreachable, without failing the turn", async () => {
		const up = await core();
		load(up);
		await emitSessionStart();
		await up.close();

		await expect(emitTurnEnd()).resolves.toBeUndefined();

		expect(statuses).toEqual([
			{ key: "herdr", text: expect.stringMatching(/^t7 review working \S+$/) },
			{ key: "herdr", text: undefined },
		]);
	});

	it("drops an in-flight footer refresh when superseded or on session_shutdown", async () => {
		const arrived = new Map<number, () => void>();
		const waitFor = (id: number) =>
			new Promise<void>((resolve) => {
				arrived.set(id, resolve);
			});
		const slow = await listen((socket) => {
			lines(socket, (line) => {
				const request = JSON.parse(line) as { id: number };
				arrived.get(request.id)?.();
				// Answer only the second refresh; leave the first and third hanging until aborted.
				if (request.id === 2) {
					socket.write(
						`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { terminals: [shell, review], machines: [], hidden_finished: 0 } })}\n`,
					);
				}
			});
		});
		scripted = { ...slow, requests: [] };
		load(scripted);

		const firstSent = waitFor(1);
		const stale = emitSessionStart();
		await firstSent;
		const fresh = emitTurnEnd();
		await Promise.all([stale, fresh]);

		expect(statuses).toEqual([{ key: "herdr", text: expect.stringMatching(/^t7 review working \S+$/) }]);

		// Start another hanging refresh, then shut the session down: it settles quietly and leaves the footer alone.
		const thirdSent = waitFor(3);
		const duringShutdown = emitTurnEnd();
		await thirdSent;
		await emitSessionShutdown();
		await expect(duringShutdown).resolves.toBeUndefined();
		expect(statuses).toHaveLength(1);
	});
});
