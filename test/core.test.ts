// The Core client against cores on real sockets: one JSON-RPC line out and one line back, on a connection of its
// own for every call. The failures are real ones too: a path nothing listens at, a connection closed before an
// answer, a reply that is not JSON-RPC, and a call aborted while it waits.

import { afterEach, describe, expect, it } from "vitest";
import { AbortedError, type Core, CoreError, createCore } from "../src/core.ts";
import type { EventNotification } from "../src/protocol.ts";
import { type Listener, lines, listen, refusal, type Script, type ScriptedCore, startCore } from "./core-fixture.ts";
import { hello, review } from "./sample.ts";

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

	it("subscribes to events, returns the snapshot, and yields notifications in order on that connection", async () => {
		const wire: string[] = [];
		const listener = await listen((socket) => {
			lines(socket, (line) => {
				wire.push(line);
				// Send the snapshot and the first event together in one chunk, then split the next lines across chunks.
				const snap = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { channel: null, seq: 10, terminals: [review] } });
				const status = JSON.stringify({
					jsonrpc: "2.0",
					method: "event",
					params: {
						seq: 11,
						type: "status",
						terminal: "t7",
						data: { status: { state: "blocked", kind: "permission" } },
					},
				});
				const beat = JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: { seq: 11 } });
				const missed = JSON.stringify({ jsonrpc: "2.0", method: "missed", params: { seq: 20, terminals: [] } });
				socket.write(`${snap}\n${status}\n${beat.slice(0, 18)}`);
				setTimeout(() => socket.write(`${beat.slice(18)}\n${missed}\n`), 10);
			});
		});
		open.push(listener);

		const stream = await createCore(listener.endpoint).events({ children_of: "t3" });

		expect(wire).toEqual(['{"jsonrpc":"2.0","id":1,"method":"events.subscribe","params":{"children_of":"t3"}}']);
		expect(stream.seq).toBe(10);
		expect(stream.terminals).toEqual([review]);

		const received: EventNotification[] = [];
		for await (const notice of stream) {
			received.push(notice);
			if (received.length === 3) break;
		}

		expect(received).toEqual([
			{
				method: "event",
				params: { seq: 11, type: "status", terminal: "t7", data: { status: { state: "blocked", kind: "permission" } } },
			},
			{ method: "heartbeat", params: { seq: 11 } },
			{ method: "missed", params: { seq: 20, terminals: [] } },
		]);
		expect(listener.connections()).toBe(1);
	});

	it("reports a refused subscription as CoreError and drops its connection", async () => {
		let dropped = () => {};
		const closed = new Promise<void>((resolve) => {
			dropped = resolve;
		});
		const listener = await listen((socket) => {
			socket.on("close", dropped);
			lines(socket, () => {
				socket.write(
					`${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "no terminal t9", data: { kind: "not_found", hint: "see `hc ls --all`" } } })}\n`,
				);
			});
		});
		open.push(listener);

		await expect(createCore(listener.endpoint).events({ children_of: "t9" })).rejects.toMatchObject({
			name: "CoreError",
			kind: "not_found",
			hint: "see `hc ls --all`",
		});
		await closed;
	});

	it("reports an unreachable Core or invalid subscription snapshot as UnreachableError", async () => {
		const missing = "/run/user/0/nowhere/herdr-core/default.sock";
		const silent = await listen((socket) => lines(socket, () => socket.destroy()));
		const badSnapshot = await listen((socket) =>
			lines(socket, () => socket.write('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n')),
		);
		open.push(silent, badSnapshot);

		await expect(createCore(missing).events()).rejects.toMatchObject({
			name: "UnreachableError",
			endpoint: missing,
			reason: expect.stringMatching(/^ENOENT: /),
		});
		await expect(createCore(silent.endpoint).events()).rejects.toMatchObject({
			name: "UnreachableError",
			reason: "the core closed the connection without answering",
		});
		await expect(createCore(badSnapshot.endpoint).events()).rejects.toMatchObject({
			name: "UnreachableError",
			reason: "its reply is not an event snapshot",
		});
	});

	it("drains buffered notifications before surfacing UnreachableError when the Core closes or sends invalid lines", async () => {
		const burst = await listen((socket) => {
			lines(socket, () => {
				const snap = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { seq: 1, terminals: [] } });
				const beat = JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: { seq: 1 } });
				socket.end(`${snap}\n${beat}\n`);
			});
		});
		const corrupt = await listen((socket) => {
			lines(socket, () => {
				const snap = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { seq: 1, terminals: [] } });
				socket.write(`${snap}\nnot json\n`);
			});
		});
		open.push(burst, corrupt);

		const seen: EventNotification[] = [];
		const stream = await createCore(burst.endpoint).events();
		await expect(
			(async () => {
				for await (const notice of stream) seen.push(notice);
			})(),
		).rejects.toMatchObject({
			name: "UnreachableError",
			reason: "the core closed the event connection",
		});
		expect(seen).toEqual([{ method: "heartbeat", params: { seq: 1 } }]);

		const badStream = await createCore(corrupt.endpoint).events();
		await expect(badStream[Symbol.asyncIterator]().next()).rejects.toMatchObject({
			name: "UnreachableError",
			reason: expect.stringMatching(/^its reply is not JSON \(/),
		});
	});

	it("aborts a subscription before connect, during handshake, or while waiting, and drops its connection on break", async () => {
		const { core, scripted } = await clientFor({ hello });
		const preAborted = new AbortController();
		preAborted.abort();
		await expect(core.events({}, preAborted.signal)).rejects.toBeInstanceOf(AbortedError);
		expect(scripted.connections()).toBe(0);

		const closed: Array<() => void> = [];
		const waitClosed = () =>
			new Promise<void>((resolve) => {
				closed.push(resolve);
			});
		let connection = 0;
		const listener = await listen((socket) => {
			const idx = connection++;
			socket.on("close", () => closed[idx]?.());
			lines(socket, () => {
				if (idx === 0) return; // Handshake hangs until aborted.
				socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { seq: 1, terminals: [] } })}\n`);
				if (idx === 2) {
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: { seq: 1 } })}\n`);
				}
			});
		});
		open.push(listener);

		// Abort during handshake.
		const handshakeClosed = waitClosed();
		const handshake = new AbortController();
		const pending = createCore(listener.endpoint).events({}, handshake.signal);
		setTimeout(() => handshake.abort(), 15);
		await expect(pending).rejects.toBeInstanceOf(AbortedError);
		await handshakeClosed;

		// Abort while awaiting notifications.
		const streamingClosed = waitClosed();
		const streaming = new AbortController();
		const stream = await createCore(listener.endpoint).events({}, streaming.signal);
		const waiting = stream[Symbol.asyncIterator]().next();
		setTimeout(() => streaming.abort(), 15);
		await expect(waiting).rejects.toBeInstanceOf(AbortedError);
		await streamingClosed;

		// Breaking out of for-await closes the connection and leaves the iterator done without a spurious error.
		const brokenClosed = waitClosed();
		const breakable = await createCore(listener.endpoint).events();
		const iterator = breakable[Symbol.asyncIterator]();
		await expect(iterator.next()).resolves.toEqual({
			value: { method: "heartbeat", params: { seq: 1 } },
			done: false,
		});
		await expect(iterator.return?.()).resolves.toEqual({ value: undefined, done: true });
		await brokenClosed;
		await expect(iterator.next()).resolves.toEqual({ value: undefined, done: true });
	});
});
