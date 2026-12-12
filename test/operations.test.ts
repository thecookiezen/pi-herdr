// The operations over a scripted core: each is one call with the caller attached, and each answer is rendered for
// the model. What the core answers is sample.ts; what reached it is in the core's requests.

import { afterEach, describe, expect, it } from "vitest";
import { createCore } from "../src/core.ts";
import { createOperations, type Operations } from "../src/operations.ts";
import type { ReadResult, WaitResult } from "../src/protocol.ts";
import { refusal, type Script, type ScriptedCore, startCore } from "./core-fixture.ts";
import { build, CALLER, NOW, review, script, shell, WINDOW_LABELS } from "./sample.ts";

describe("the operations", () => {
	let scripted: ScriptedCore | undefined;
	afterEach(async () => {
		await scripted?.close();
	});

	/** Operations for Pi running in `caller`, over a core answering the sample script with `overrides`. */
	async function over(options: { caller?: string | null; overrides?: Script } = {}): Promise<Operations> {
		scripted = await startCore(script(options.overrides));
		const caller = options.caller === null ? undefined : (options.caller ?? CALLER);
		return createOperations({ core: createCore(scripted.endpoint), caller, now: () => NOW });
	}
	const requests = () => scripted?.requests.map(({ method, params }) => ({ method, params }));

	it("lists the live terminals one per line, and the finished ones only when asked", async () => {
		const operations = await over();

		const live = await operations.list();
		const all = await operations.list({ all: true });

		expect(live.text).toBe(
			[
				"2 live terminals:",
				"- t3 · live, started 3h ago · no status · /bin/zsh · /home/me",
				'- t7 "review" · live, started 2m ago · working (turn 3) · template reviewer · claude "Review only src/x.rs. Read-only; no subagents." · /home/me/repo · child of t3',
				"(2 finished, not shown; all: true lists them)",
			].join("\n"),
		);
		expect(all.text).toBe(
			[
				"3 terminals:",
				"- t3 · live, started 3h ago · no status · /bin/zsh · /home/me",
				'- t7 "review" · live, started 2m ago · working (turn 3) · template reviewer · claude "Review only src/x.rs. Read-only; no subagents." · /home/me/repo · child of t3',
				'- t9 "build" · finished: exited (code 0), 1m ago · cargo build --release · /home/me/repo · child of t3',
			].join("\n"),
		);
		expect(requests()).toEqual([
			{ method: "terminal.list", params: { all: false } },
			{ method: "terminal.list", params: { all: true } },
		]);
		expect(live.result).toEqual({ terminals: [shell, review], machines: [], hidden_finished: 2 });
	});

	it("names the machines a listing includes, with why their line is as it is", async () => {
		const operations = await over({
			overrides: {
				"terminal.list": {
					terminals: [],
					hidden_finished: 0,
					machines: [
						{ id: "m1", name: "vps", host: "vps", target: "vps", state: "connected", version: "0.1.23" },
						{
							id: "m2",
							name: "box",
							host: "box",
							target: "box",
							state: "needs_login",
							version: "0.1.23",
							why: "login failed",
						},
					],
				},
			},
		});

		expect((await operations.list()).text).toBe("No live terminals.\nMachines: vps (connected) · box (login failed)");
	});

	it("shows one terminal in detail, and the caller's own when none is named", async () => {
		const operations = await over();

		const own = await operations.get();
		const other = await operations.get("review");

		expect(requests()).toEqual([
			{ method: "terminal.get", params: { terminal: "t3", caller: "t3" } },
			{ method: "terminal.get", params: { terminal: "review", caller: "t3" } },
		]);
		expect(other.text).toBe(
			[
				't7 "review" · live, started 2m ago · working (turn 3) · template reviewer · claude "Review only src/x.rs. Read-only; no subagents." · /home/me/repo · child of t3',
				'Program: claude "Review only src/x.rs. Read-only; no subagents."',
				"Folder: /home/me/repo",
				"Relations: parent t3 · labels role=review",
				'Status: working, "Review", set 40s ago',
			].join("\n"),
		);
		expect(own.text).toBe(
			[
				"t3 · live, started 3h ago · no status · /bin/zsh · /home/me",
				"Program: /bin/zsh",
				"Folder: /home/me",
				"Status: none reported",
			].join("\n"),
		);
	});

	it("names no terminal and sends nothing when there is no terminal to default to", async () => {
		const operations = await over({ caller: null });

		await expect(operations.get()).rejects.toThrow(/Name a terminal/);
		await expect(operations.read()).rejects.toThrow(/Name a terminal/);
		expect(requests()).toEqual([]);
	});

	it("reads a terminal's screen and history, marking first what may be missing", async () => {
		const operations = await over({
			overrides: {
				"terminal.read": (params): ReadResult =>
					params.lines
						? { text: "history\nscreen", complete: false, how: "history", why: "gap" }
						: { text: "screen", complete: true, how: "screen" },
			},
		});

		const history = await operations.read("t7", 40);

		expect(history.text).toBe(
			"[incomplete: it scrolled past blank rows taller than the screen, so rows in between may be missing]\nhistory\nscreen",
		);
		expect((await operations.read()).text).toBe("screen");
		expect(requests()).toEqual([
			{ method: "terminal.read", params: { terminal: "t7", lines: 40, caller: "t3" } },
			{ method: "terminal.read", params: { terminal: "t3", caller: "t3" } },
		]);
	});

	it("starts a program in a new terminal of the caller's and says whether its first message was sent", async () => {
		const operations = await over();

		const started = await operations.run({ argv: ["claude"], name: "review", cwd: "/home/me/repo" });

		expect(requests()).toEqual([
			{ method: "terminal.run", params: { argv: ["claude"], name: "review", cwd: "/home/me/repo", caller: "t3" } },
		]);
		expect(started.text).toBe(
			[
				'Started t7 "review" · live, started 0s ago · working (turn 1) · template reviewer · claude "Review only src/x.rs. Read-only; no subagents." · /home/me/repo · child of t3',
				"First message: sent",
			].join("\n"),
		);
	});

	it("says when a template's first message did not reach the agent, and what to do about it", async () => {
		const operations = await over({
			overrides: { "terminal.run": { ...review, first_message: { sent: false, reason: "agent not ready" } } },
		});

		const report = await operations.run({ argv: ["reviewer", "Review src/x.rs"] });

		expect(report.text).toContain("First message: NOT sent (agent not ready). Read t7, resolve its readiness");
	});

	it("waits for a program it started when asked, returning how that ended and what it printed", async () => {
		// As Herdr Core answers it: the record taken at the start, still `live`, beside the wait's own account of the end.
		const operations = await over({
			overrides: {
				"terminal.run": {
					...build,
					state: "live",
					reason: null,
					exit_code: null,
					finished_ms: null,
					wait: { terminal: "t9", ended: true, reason: "exit", turn: 0, exit_code: 0 },
					output: "Compiling\nDone",
				},
			},
		});

		const report = await operations.run({ line: "cargo build --release", name: "build", wait: true, timeout: 30 });

		expect(requests()).toEqual([
			{
				method: "terminal.run",
				params: { line: "cargo build --release", name: "build", wait: true, timeout: 30, caller: "t3" },
			},
		]);
		expect(report.text).toBe(
			[
				'Started t9 "build" · cargo build --release · /home/me/repo · child of t3',
				"t9 · ended (code 0), turn 0",
				"Output:",
				"Compiling",
				"Done",
			].join("\n"),
		);
	});

	it("leaves where a waited run stands to the wait's line, for an agent too", async () => {
		const operations = await over({
			overrides: {
				"terminal.run": { ...review, wait: { terminal: "t7", ended: true, reason: "status", status: "done", turn: 4 } },
			},
		});

		const report = await operations.run({ argv: ["claude"], name: "review", wait: true });

		expect(report.text).toBe(
			[
				'Started t7 "review" · template reviewer · claude "Review only src/x.rs. Read-only; no subagents." · /home/me/repo · child of t3',
				"First message: sent",
				"t7 · done (turn 4)",
			].join("\n"),
		);
	});

	it("refuses a program given both as argv and as a shell line, and starts nothing", async () => {
		const operations = await over();

		await expect(operations.run({ argv: ["ls"], line: "ls -l" })).rejects.toThrow(/either argv or a shell line/);
		expect(requests()).toEqual([]);
	});

	/** A core whose `terminal.get` answers the sample shell in the window's tab, with Pi in its folder `repo`. */
	const IN_A_TAB: Script = {
		"terminal.get": (params) =>
			params.terminal === "t3"
				? { ...shell, labels: WINDOW_LABELS, foreground: { pid: 4242, name: "pi", argv: ["pi"], cwd: "/home/me/repo" } }
				: { ...review },
	};

	it("places a split beside this Pi through the labels of its tab: same space and tab, in this Pi's folder, outliving this Pi", async () => {
		const operations = await over({ overrides: IN_A_TAB });

		const report = await operations.run({ argv: ["pi"], name: "peer", place: "split", labels: { role: "peer" } });

		expect(requests()).toEqual([
			{ method: "terminal.get", params: { terminal: "t3", caller: "t3" } },
			{
				method: "terminal.run",
				params: {
					argv: ["pi"],
					name: "peer",
					cwd: "/home/me/repo",
					labels: { role: "peer", ...WINDOW_LABELS },
					outlive_parent: true,
					caller: "t3",
				},
			},
		]);
		expect(report.text).toContain("Herdr's window shows it beside this Pi, in the same tab.");
	});

	it("finds the tab up the chain of parents when this Pi is a child of the tab's own terminal", async () => {
		const operations = await over({
			caller: "t7",
			overrides: {
				"terminal.get": (params) => (params.terminal === "t3" ? { ...shell, labels: WINDOW_LABELS } : review),
			},
		});

		await operations.run({ argv: ["pi"], place: "split" });

		expect(requests()?.map(({ method, params }) => ({ method, params }))).toEqual([
			{ method: "terminal.get", params: { terminal: "t7", caller: "t7" } },
			{ method: "terminal.get", params: { terminal: "t3", caller: "t7" } },
			{
				method: "terminal.run",
				params: { argv: ["pi"], cwd: "/home/me/repo", labels: WINDOW_LABELS, outlive_parent: true, caller: "t7" },
			},
		]);
	});

	it("places it in a new tab: the space of this Pi's tab, and a tab id of its own that the window has not seen", async () => {
		const operations = await over({ overrides: IN_A_TAB });

		const report = await operations.run({ argv: ["pi"], name: "review", place: "tab" });

		expect(requests()?.[1].params.labels).toEqual({
			"herdr.space": "s1",
			"herdr.tab": expect.stringMatching(/^pi-[0-9a-f]{10}$/),
		});
		expect(report.text).toContain("Herdr's window shows it in a new tab of this Pi's space.");
	});

	it("gives each new tab an id of its own", async () => {
		const operations = await over({ overrides: IN_A_TAB });

		await operations.run({ argv: ["pi"], place: "tab" });
		await operations.run({ argv: ["pi"], place: "tab" });

		const runs = requests()?.filter(({ method }) => method === "terminal.run") ?? [];
		const tabs = runs.map(({ params }) => (params.labels as Record<string, string>)["herdr.tab"]);
		expect(new Set(tabs).size).toBe(2);
	});

	it("refuses to place it when no terminal up the chain is in a window tab, starting nothing", async () => {
		const operations = await over({
			overrides: { "terminal.get": (params) => (params.terminal === "t3" ? shell : review) },
		});

		await expect(operations.run({ argv: ["pi"], place: "tab" })).rejects.toThrow(/in no tab of Herdr's window/);
		expect(requests()?.map((request) => request.method)).toEqual(["terminal.get"]);
	});

	it("refuses to place it outside a Herdr Core terminal", async () => {
		const operations = await over({ caller: null });

		await expect(operations.run({ argv: ["pi"], place: "split" })).rejects.toThrow(/no tab to place it in/);
		expect(requests()).toEqual([]);
	});

	it("refuses a child told not to outlive it, and labels that compete with place, starting nothing", async () => {
		const operations = await over({ overrides: IN_A_TAB });

		await expect(operations.run({ argv: ["pi"], place: "tab", outliveParent: false })).rejects.toThrow(
			/does not go with place/,
		);
		await expect(operations.run({ argv: ["pi"], place: "split", labels: WINDOW_LABELS })).rejects.toThrow(/not both/);
		expect(requests()).toEqual([]);
	});

	it("sends text and reports the turn it started, or that it did not start one", async () => {
		const operations = await over({
			overrides: {
				"terminal.send": {
					turn: 4,
					started: true,
					status: "working",
					wait: { terminal: "t7", ended: true, reason: "status", status: "done", turn: 4 },
				},
			},
		});

		const report = await operations.send("t7", "Focus on the first bug", {
			onlyIf: "working",
			wait: true,
			timeout: 60,
		});

		expect(requests()).toEqual([
			{
				method: "terminal.send",
				params: {
					terminal: "t7",
					text: "Focus on the first bug",
					if: "working",
					wait: true,
					timeout: 60,
					caller: "t3",
				},
			},
		]);
		expect(report.text).toBe("Sent to t7: working (turn 4)\nt7 · done (turn 4)");
	});

	it("warns when a send did not start a turn, so the model reads before resending", async () => {
		const operations = await over({ overrides: { "terminal.send": { turn: 4, started: false, status: "idle" } } });

		expect((await operations.send("t7", "go on")).text).toBe(
			"Sent to t7: idle (turn 4); it has not started working, so read its screen before resending",
		);
	});

	it("lets a refusal through as the error it is, kind and hint kept", async () => {
		const operations = await over({
			overrides: {
				"terminal.send": refusal(
					"blocked",
					"review is blocked: a person is needed",
					"read its screen and ask your user",
				),
			},
		});

		await expect(operations.send("t7", "just answer yes")).rejects.toMatchObject({
			kind: "blocked",
			hint: "read its screen and ask your user",
		});
	});

	const WAITS: Array<[string, WaitResult, string]> = [
		["on a status", { terminal: "t7", ended: true, reason: "status", status: "done", turn: 4 }, "t7 · done (turn 4)"],
		[
			"on an exit",
			{ terminal: "t9", ended: true, reason: "exit", turn: 1, exit_code: 0 },
			"t9 · ended (code 0), turn 1",
		],
		[
			"on a signal",
			{ terminal: "t9", ended: true, reason: "exit", turn: 1, signal: 15 },
			"t9 · ended (signal 15), turn 1",
		],
		[
			"on a timeout",
			{ terminal: "t7", ended: false, reason: "timeout", status: "working", turn: 3 },
			"t7 · still working (turn 3): the wait timed out, a check-in and not a failure; wait again in a new call",
		],
		[
			"on output",
			{ terminal: "t9", ended: true, reason: "output", status: null, turn: 0 },
			't9 · printed "ready": read it for the output (now running)',
		],
		[
			"on a send that started nothing",
			{ terminal: "t7", ended: true, reason: "not_started", status: "idle", turn: 3 },
			"t7 · the send did not start a turn (now idle): read its screen before deciding, and do not blindly resend",
		],
		[
			"on a message",
			{ terminal: "t3", ended: false, reason: "message", from: "t7", turn: 0 },
			"A message from t7 ended the wait; it arrives as your next input.",
		],
	];

	it.each(WAITS)("waits on one terminal and renders how it ended %s", async (_case, wait, expected) => {
		const operations = await over({ overrides: { "terminal.wait": wait } });

		const report = await operations.wait({ terminal: wait.terminal }, { output: "ready", timeout: 5 });

		expect(requests()).toEqual([
			{ method: "terminal.wait", params: { terminal: wait.terminal, output: "ready", timeout: 5, caller: "t3" } },
		]);
		expect(report.text).toBe(expected);
	});

	it("waits on the caller's children and renders each", async () => {
		const waiting: WaitResult = {
			terminal: "t3",
			ended: false,
			reason: "children",
			turn: 0,
			children: [
				{ terminal: "t7", ended: true, reason: "status", status: "done", turn: 4 },
				{ terminal: "t8", ended: false, reason: "running", turn: 2 },
			],
		};
		const operations = await over({ overrides: { "terminal.wait": waiting } });

		const report = await operations.wait({ children: "all" });

		expect(requests()).toEqual([
			{ method: "terminal.wait", params: { terminal: "t3", children: "all", caller: "t3" } },
		]);
		expect(report.text).toBe(
			[
				"The children of t3 are still working: wait again in a new call",
				"  t7 · done (turn 4)",
				"  t8 · still working (turn 2)",
			].join("\n"),
		);
	});

	it("renders a wait on children that checked in as the children's, a line each, as Herdr Core reports it", async () => {
		// Herdr Core ends a children's wait that timed out with reason `timeout`, still with one line per child.
		const waiting: WaitResult = {
			terminal: "t3",
			ended: false,
			reason: "timeout",
			status: null,
			turn: 0,
			children: [
				{ terminal: "t7", ended: false, reason: "running", status: null, turn: 3, exit_code: null, signal: null },
				{ terminal: "t8", ended: false, reason: "running", status: null, turn: 0, exit_code: null, signal: null },
			],
		};
		const operations = await over({ overrides: { "terminal.wait": waiting } });

		const all = await operations.wait({ children: "all" }, { timeout: 3 });
		const any = await operations.wait({ children: "any" }, { timeout: 3 });

		expect(requests()).toEqual([
			{ method: "terminal.wait", params: { terminal: "t3", children: "all", timeout: 3, caller: "t3" } },
			{ method: "terminal.wait", params: { terminal: "t3", children: "any", timeout: 3, caller: "t3" } },
		]);
		expect(all.text).toBe(
			[
				"The children of t3 are still working: the wait timed out, a check-in and not a failure; wait again in a new call",
				"  t7 · still working (turn 3)",
				"  t8 · still working (turn 0)",
			].join("\n"),
		);
		expect(any.text).toBe(
			[
				"No news yet from the children of t3: the wait timed out, a check-in and not a failure; wait again in a new call",
				"  t7 · still working (turn 3)",
				"  t8 · still working (turn 0)",
			].join("\n"),
		);
	});

	it.each([
		["all", "None of the children of t3 is working"],
		["any", "News from the children of t3"],
	] as const)("says when a children wait over %s has ended", async (mode, expected) => {
		const operations = await over({
			overrides: { "terminal.wait": { terminal: "t3", ended: true, reason: "children", turn: 0, children: [] } },
		});

		expect((await operations.wait({ children: mode })).text).toBe(expected);
	});

	it("has no children to wait for outside a Herdr Core terminal, and says so", async () => {
		const operations = await over({ caller: null });

		await expect(operations.wait({ children: "any" })).rejects.toThrow(/no children to wait for/);
		expect(requests()).toEqual([]);
	});

	it("ends a terminal's program and removes its record when asked, having looked up which terminal that is", async () => {
		const operations = await over();

		const ended = await operations.kill("t9", { remove: true });

		expect(requests()).toEqual([
			{ method: "terminal.get", params: { terminal: "t9" } },
			{ method: "terminal.kill", params: { terminal: "t9", caller: "t3" } },
			{ method: "terminal.rm", params: { terminal: "t9", caller: "t3" } },
		]);
		expect(ended.text).toBe(
			't9 "build" · finished: killed (signal 15), 1m ago · cargo build --release · /home/me/repo · child of t3 · removed',
		);
	});

	it("leaves a terminal that is still live after a kill in place", async () => {
		const operations = await over({ overrides: { "terminal.kill": review } });

		const report = await operations.kill("t7", { remove: true });

		expect(report.text).toBe(
			't7 "review" · live, started 2m ago · working (turn 3) · template reviewer · claude "Review only src/x.rs. Read-only; no subagents." · /home/me/repo · child of t3 · not removed: still live',
		);
		expect(requests()?.map((request) => request.method)).toEqual(["terminal.get", "terminal.kill"]);
	});

	it("never ends the terminal Pi runs in, by address or by name, and sends nothing but the lookups", async () => {
		// A core that knows that terminal as t3, and by a name.
		const operations = await over({
			overrides: { "terminal.get": (params) => (params.terminal === "t7" ? review : { ...shell, name: "home" }) },
		});

		await expect(operations.kill("t3")).rejects.toThrow(
			"t3 is the terminal this Pi runs in: ending it would end this Pi.",
		);
		await expect(operations.kill("home")).rejects.toThrow("home is the terminal this Pi runs in");

		expect(requests()).toEqual([
			{ method: "terminal.get", params: { terminal: "t3" } },
			{ method: "terminal.get", params: { terminal: "home" } },
		]);
	});

	it("ends a terminal the core keeps no record of only as far as the core lets it", async () => {
		const gone = refusal("not_found", "no terminal t404", "hc ls lists the live terminals");
		const operations = await over({ overrides: { "terminal.get": gone, "terminal.kill": gone } });

		await expect(operations.kill("t404")).rejects.toMatchObject({ kind: "not_found" });

		expect(requests()?.map((request) => request.method)).toEqual(["terminal.get", "terminal.kill"]);
	});

	it("asks nothing about the target outside a Herdr Core terminal, where there is none this Pi runs in", async () => {
		const operations = await over({ caller: null });

		await operations.kill("t9");

		expect(requests()).toEqual([{ method: "terminal.kill", params: { terminal: "t9" } }]);
	});

	it("reads a document with the version its next write carries", async () => {
		const plan = { steps: ["read src/x.rs"], owner: "t7" };
		const operations = await over({ overrides: { "doc.get": { value: plan, version: 3 } } });

		const report = await operations.docGet("plan");

		expect(requests()).toEqual([{ method: "doc.get", params: { name: "plan" } }]);
		expect(report.text).toBe('plan at version 3:\n{\n  "steps": [\n    "read src/x.rs"\n  ],\n  "owner": "t7"\n}');
		expect(report.result).toEqual({ value: plan, version: 3 });
	});

	it("says of a name never written that there is no document, and which version writes it", async () => {
		const operations = await over({ overrides: { "doc.get": { value: null, version: 0 } } });

		expect((await operations.docGet("plan")).text).toBe(
			"plan at version 0: no document, never written. A first write carries version 0.",
		);
	});

	it("says of a deleted document that it is gone, and that its version is kept for the next write", async () => {
		const operations = await over({ overrides: { "doc.get": { value: null, version: 4 } } });

		expect((await operations.docGet("plan")).text).toBe(
			"plan at version 4: no document, deleted. To write it again, carry version 4.",
		);
	});

	it.each([
		[
			"an object",
			{ steps: ["read src/x.rs"], owner: "t7" },
			'{\n  "steps": [\n    "read src/x.rs"\n  ],\n  "owner": "t7"\n}',
		],
		["an array", ["t7", "t8"], '[\n  "t7",\n  "t8"\n]'],
		["a string", "review src/x.rs", '"review src/x.rs"'],
		["a number", 3, "3"],
		["false", false, "false"],
	])("renders a document that is %s as the JSON it is", async (_shape, value, shown) => {
		const operations = await over({ overrides: { "doc.get": { value, version: 1 } } });

		expect((await operations.docGet("plan")).text).toBe(`plan at version 1:\n${shown}`);
	});

	it("reads a document on a machine, naming it", async () => {
		const operations = await over({ overrides: { "doc.get": { value: ["t7"], version: 2 } } });

		const report = await operations.docGet("fanout", { on: "vps" });

		expect(requests()).toEqual([{ method: "doc.get", params: { name: "fanout", on: "vps" } }]);
		expect(report.text).toBe('fanout on vps at version 2:\n[\n  "t7"\n]');
	});

	it("writes a document with the version it read, and says the version its next write carries", async () => {
		const operations = await over({ overrides: { "doc.set": { version: 4 } } });

		const report = await operations.docSet("plan", { steps: ["read src/x.rs"] }, 3);

		expect(requests()).toEqual([
			{ method: "doc.set", params: { name: "plan", value: { steps: ["read src/x.rs"] }, version: 3 } },
		]);
		expect(report.text).toBe("Wrote plan, now at version 4: its next write carries version 4.");
		expect(report.result).toEqual({ version: 4 });
	});

	it("deletes a document with null, and says that its version is kept for the next write", async () => {
		const operations = await over({ overrides: { "doc.set": { version: 5 } } });

		const report = await operations.docSet("plan", null, 4);

		expect(requests()).toEqual([{ method: "doc.set", params: { name: "plan", value: null, version: 4 } }]);
		expect(report.text).toBe("Deleted plan, now at version 5 with no document: to write it again, carry version 5.");
	});

	it("writes a document on a machine, naming it", async () => {
		const operations = await over({ overrides: { "doc.set": { version: 1 } } });

		const report = await operations.docSet("fanout", { parts: ["t7"] }, 0, { on: "vps" });

		expect(requests()).toEqual([
			{ method: "doc.set", params: { name: "fanout", value: { parts: ["t7"] }, version: 0, on: "vps" } },
		]);
		expect(report.text).toBe("Wrote fanout on vps, now at version 1: its next write carries version 1.");
	});

	it("lets a write on a version that moved on through as the refusal it is, kind and hint kept", async () => {
		const operations = await over({
			overrides: {
				"doc.set": refusal(
					"conflict",
					'document "plan" is at version 4, not 3',
					"read doc.get and retry with its version",
				),
			},
		});

		await expect(operations.docSet("plan", { steps: [] }, 3)).rejects.toMatchObject({
			kind: "conflict",
			hint: "read doc.get and retry with its version",
		});
	});
});
