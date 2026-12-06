// A scripted Herdr Core listening on a real socket in a temporary directory: the test adapter for the Endpoint,
// shared by the suites that drive the Core client (core.test.ts), the operations (operations.test.ts) and the tools
// wired to them (tools.test.ts). A scripted method answers with its result, or with an error when told to; a method
// it does not know is answered as the real core answers it. Every call lands in `requests` as it arrived.

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Json, Params } from "../src/protocol.ts";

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

/** Listens on a fresh socket and hands every connection to `handle`; close() ends the connections still open. */
export async function listen(handle: (socket: Socket) => void): Promise<Listener> {
	const directory = await mkdtemp(path.join(tmpdir(), "pi-herdr-"));
	const endpoint = path.join(directory, "core.sock");
	const open = new Set<Socket>();
	let accepted = 0;
	const server: Server = createServer((socket) => {
		accepted += 1;
		open.add(socket);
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
			await rm(directory, { recursive: true, force: true });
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
};

/** A core that answers each method from `script`, as JSON-RPC, one line per call. */
export async function startCore(script: Script): Promise<ScriptedCore> {
	const requests: Request[] = [];
	const listener = await listen((socket) => {
		lines(socket, (line) => {
			const request = JSON.parse(line) as Request;
			requests.push(request);
			socket.write(`${JSON.stringify(answer(request, script[request.method]))}\n`);
		});
	});
	return { ...listener, requests };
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
