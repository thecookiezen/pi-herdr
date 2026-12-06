// The Core client against cores on real sockets: one JSON-RPC line out and one line back, on a connection of its
// own for every call. The failures are real ones too: a path nothing listens at, a connection closed before an
// answer, a reply that is not JSON-RPC, and a call aborted while it waits.

import { afterEach, describe, expect, it } from "vitest";
import { AbortedError, type Core, CoreError, createCore } from "../src/core.ts";
import { type Listener, lines, listen, refusal, type Script, type ScriptedCore, startCore } from "./core-fixture.ts";
import { hello } from "./sample.ts";

describe("the Core client", () => {
	const open: Array<Listener | ScriptedCore> = [];
	afterEach(async () => {
		for (const listener of open.splice(0)) await listener.close();
	});

	async function clientFor(script: Script): Promise<{ core: Core; scripted: ScriptedCore }> {
		const scripted = await startCore(script);
		open.push(scripted);
		return { core: createCore(scripted.endpoint), scripted };
	}

	it("writes one JSON-RPC 2.0 line and takes the line that answers it as the result", async () => {
		const wire: string[] = [];
		const listener = await listen((socket) => {
			lines(socket, (line) => {
				wire.push(line);
				socket.write('{"jsonrpc":"2.0","id":1,"result":{"terminals":[]}}\n');
			});
		});
		open.push(listener);

		await expect(createCore(listener.endpoint).call("terminal.list", { all: true })).resolves.toEqual({
			terminals: [],
		});
		expect(wire).toEqual(['{"jsonrpc":"2.0","id":1,"method":"terminal.list","params":{"all":true}}']);
	});

	it("keeps reading until the line is complete", async () => {
		const listener = await listen((socket) => {
			lines(socket, () => {
				socket.write('{"jsonrpc":"2.0","id":1,"res');
				setTimeout(() => socket.write('ult":{"generation":1}}\n'), 20);
			});
		});
		open.push(listener);

		await expect(createCore(listener.endpoint).call("hello", {})).resolves.toEqual({ generation: 1 });
	});

	it("numbers its calls in order and gives each a connection of its own", async () => {
		const { core, scripted } = await clientFor({ hello });

		await core.call("hello", {});
		await core.call("hello", {});

		expect(scripted.requests.map((request) => request.id)).toEqual([1, 2]);
		expect(scripted.connections()).toBe(2);
	});

	it("carries a refusal as a CoreError with the kind, the message and the hint the core gave", async () => {
		const { core } = await clientFor({
			"terminal.get": refusal("not_found", "no terminal t9", "hc ls lists the live terminals"),
		});

		const call = core.call("terminal.get", { terminal: "t9" });

		await expect(call).rejects.toSatisfy((error: unknown) => error instanceof CoreError);
		await expect(call).rejects.toMatchObject({
			name: "CoreError",
			kind: "not_found",
			hint: "hc ls lists the live terminals",
			code: -32000,
			message: "Herdr Core answered with not_found: no terminal t9 (hc ls lists the live terminals)",
		});
	});

	it("fills in what a refusal leaves out, as Herdr Core's own clients do", async () => {
		const { core } = await clientFor({
			"terminal.get": { error: { message: "something broke" } },
			"terminal.list": {
				error: { code: -32601, message: 'unknown method "terminal.list"', data: { kind: "unknown_method" } },
			},
		});

		await expect(core.call("terminal.get", { terminal: "t7" })).rejects.toMatchObject({
			kind: "internal",
			code: -32603,
			hint: undefined,
			message: "Herdr Core answered with internal: something broke",
		});
		await expect(core.call("terminal.list", {})).rejects.toMatchObject({ kind: "unknown_method", code: -32601 });
	});

	it("reports an endpoint nothing listens at as unreachable, with the system's reason", async () => {
		const endpoint = "/run/user/0/nowhere/herdr-core/default.sock";

		await expect(createCore(endpoint).call("hello", {})).rejects.toMatchObject({
			name: "UnreachableError",
			endpoint,
			reason: expect.stringMatching(/^ENOENT: /),
			message: expect.stringContaining(`Herdr Core is unreachable at ${endpoint}: ENOENT: `),
		});
	});

	it("reports a core that closes the connection without answering as unreachable", async () => {
		const silent = await listen((socket) => lines(socket, () => socket.destroy()));
		const cut = await listen((socket) => socket.destroy());
		open.push(silent, cut);

		await expect(createCore(silent.endpoint).call("hello", {})).rejects.toMatchObject({
			name: "UnreachableError",
			reason: "the core closed the connection without answering",
		});
		// A connection cut before the request is even written fails the way the system reports it.
		await expect(createCore(cut.endpoint).call("hello", {})).rejects.toMatchObject({
			name: "UnreachableError",
			reason: expect.stringMatching(/^E(PIPE|CONNRESET): /),
		});
	});

	it("reports a reply that is not JSON-RPC as unreachable, saying what came instead", async () => {
		const garbage = await listen((socket) => lines(socket, () => socket.write("not json\n")));
		const partial = await listen((socket) => lines(socket, () => socket.write('{"id":1}\n')));
		open.push(garbage, partial);

		await expect(createCore(garbage.endpoint).call("hello", {})).rejects.toMatchObject({
			name: "UnreachableError",
			reason: expect.stringMatching(/^its reply is not JSON \(/),
		});
		await expect(createCore(partial.endpoint).call("hello", {})).rejects.toMatchObject({
			reason: "its reply is not JSON-RPC",
		});
	});

	it("rejects an aborted call at once and drops its connection", async () => {
		let dropped = () => {};
		const closed = new Promise<void>((resolve) => {
			dropped = resolve;
		});
		const silent = await listen((socket) => {
			lines(socket, () => {});
			socket.on("close", dropped);
		});
		open.push(silent);
		const controller = new AbortController();

		const call = createCore(silent.endpoint).call("terminal.wait", { terminal: "t7" }, controller.signal);
		setTimeout(() => controller.abort(), 20);

		await expect(call).rejects.toBeInstanceOf(AbortedError);
		await closed;
	});

	it("refuses to call at all on a signal that is already aborted", async () => {
		const { core, scripted } = await clientFor({ hello });
		const controller = new AbortController();
		controller.abort();

		await expect(core.call("hello", {}, controller.signal)).rejects.toBeInstanceOf(AbortedError);
		expect(scripted.requests).toEqual([]);
	});

	it("lets calls run side by side, each answered on its own connection", async () => {
		const listener = await listen((socket) => {
			lines(socket, (line) => {
				const request = JSON.parse(line) as { id: number; params: { terminal: string } };
				const answer = JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { address: request.params.terminal } });
				setTimeout(() => socket.write(`${answer}\n`), request.params.terminal === "slow" ? 40 : 5);
			});
		});
		open.push(listener);
		const core = createCore(listener.endpoint);

		const [slow, fast] = await Promise.all([
			core.call("terminal.get", { terminal: "slow" }),
			core.call("terminal.get", { terminal: "fast" }),
		]);

		expect(slow.address).toBe("slow");
		expect(fast.address).toBe("fast");
		expect(listener.connections()).toBe(2);
	});
});
