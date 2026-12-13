// A scripted Herdr Core listening on a real socket in a temporary directory: the test adapter for the Endpoint,
// shared by the suites that drive the Core client (core.test.ts), the operations (operations.test.ts) and the tools
// wired to them (tools.test.ts). A scripted method answers with its result, or with an error when told to; a method
// it does not know is answered as the real core answers it. Every call lands in `requests` as it arrived.

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { EventNotification, Json, Params } from "../src/protocol.ts";

/** A refusal as the core sends it. `code` and `data` are optional the way its protocol errors are. */
export type Refusal = { error: { code?: number; message: string; data?: { kind?: string; hint?: string } } };

export type Answer = Json | Refusal;

/** A call as it arrived at the core. */
export type Request = { id: number; method: string; params: Params };

/** What each method answers: a fixed answer, or one decided from the call it received. */
export type Script = Record<string, Answer | ((params: Params, request: Request) => Answer)>;

export function refusal(kind: string, message: string, hint?: string, code = -32000): Refusal {
	return { error: { code, message, data: { kind, hint } } };
}

export type Listener = {
	endpoint: string;
	/** Connections accepted so far. */
	connections: () => number;
	close: () => Promise<void>;
};

/** Listens on a fresh socket (or an existing Endpoint when restarting a Core) and hands every connection to `handle`. */
export async function listen(handle: (socket: Socket) => void, existingEndpoint?: string): Promise<Listener> {
	const directory = existingEndpoint ? undefined : await mkdtemp(path.join(tmpdir(), "pi-herdr-"));
	const endpoint = existingEndpoint ?? path.join(directory as string, "core.sock");
	const open = new Set<Socket>();
	let accepted = 0;
	const server: Server = createServer((socket) => {
		accepted += 1;
		open.add(socket);
		socket.on("error", () => {});
		socket.on("close", () => open.delete(socket));
		handle(socket);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(endpoint, () => resolve());
	});
	return {
		endpoint,
		connections: () => accepted,
		close: async () => {
			for (const socket of open) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			if (directory) await rm(directory, { recursive: true, force: true });
			else await rm(endpoint, { force: true });
		},
	};
}

/** Calls `onLine` for every line `socket` receives, without its newline. */
export function lines(socket: Socket, onLine: (line: string) => void): void {
	socket.setEncoding("utf8");
	let pending = "";
	socket.on("data", (chunk: string) => {
		pending += chunk;
		for (let newline = pending.indexOf("\n"); newline !== -1; newline = pending.indexOf("\n")) {
			onLine(pending.slice(0, newline));
			pending = pending.slice(newline + 1);
		}
	});
}

export type ScriptedCore = Listener & {
	/** The calls as they arrived, in order. */
	requests: Request[];
	/** Pushes one JSON-RPC notification line to every open `events.subscribe` connection. */
	push: (notification: EventNotification) => void;
	/** Resolves once at least `count` (default 1) `events.subscribe` requests have been answered. */
	waitForSubscriber: (count?: number) => Promise<void>;
	/** Number of currently open `events.subscribe` connections. */
	activeSubscribers: () => number;
};

/** Resolves once `check()` returns true, so real-socket events settle without fixed sleeps. */
export async function waitUntil(check: () => boolean, timeoutMs = 1500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** Provides a temporary Endpoint path for restart/late-start Core tests and removes its folder afterwards. */
export async function withEndpoint(run: (endpoint: string) => Promise<void>): Promise<void> {
	const directory = await mkdtemp(path.join(tmpdir(), "pi-herdr-"));
	try {
		await run(path.join(directory, "core.sock"));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

/** A core that answers each method from `script`, as JSON-RPC, one line per call. */
export async function startCore(script: Script, existingEndpoint?: string): Promise<ScriptedCore> {
	const requests: Request[] = [];
	const subscribers = new Set<Socket>();
	let subscribedCount = 0;
	const waiters: Array<{ target: number; resolve: () => void }> = [];
	const notifyWaiters = () => {
		for (let i = waiters.length - 1; i >= 0; i--) {
			if (subscribedCount >= waiters[i].target) {
				const [done] = waiters.splice(i, 1);
				done.resolve();
			}
		}
	};
	const listener = await listen((socket) => {
		socket.on("close", () => subscribers.delete(socket));
		lines(socket, (line) => {
			const request = JSON.parse(line) as Request;
			requests.push(request);
			const reply = answer(request, script[request.method]);
			socket.write(`${JSON.stringify(reply)}\n`);
			if (
				request.method === "events.subscribe" &&
				typeof reply === "object" &&
				reply !== null &&
				!Array.isArray(reply) &&
				"result" in reply
			) {
				subscribers.add(socket);
				subscribedCount += 1;
				notifyWaiters();
			}
		});
	}, existingEndpoint);
	return {
		...listener,
		requests,
		push: (notification) => {
			const wire = `${JSON.stringify({ jsonrpc: "2.0", ...notification })}\n`;
			for (const socket of subscribers) socket.write(wire);
		},
		waitForSubscriber: (count = 1) =>
			subscribedCount >= count
				? Promise.resolve()
				: new Promise((resolve) => {
						waiters.push({ target: count, resolve });
					}),
		activeSubscribers: () => subscribers.size,
	};
}

function answer(request: Request, scripted: Script[string] | undefined): Json {
	const reply =
		scripted === undefined
			? refusal("unknown_method", `unknown method ${JSON.stringify(request.method)}`, "see `hc schema`", -32601)
			: typeof scripted === "function"
				? scripted(request.params, request)
				: scripted;
	if (typeof reply === "object" && reply !== null && !Array.isArray(reply) && "error" in reply) {
		return { jsonrpc: "2.0", id: request.id, error: reply.error };
	}
	return { jsonrpc: "2.0", id: request.id, result: reply };
}
