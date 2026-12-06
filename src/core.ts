/**
 * The Core client: one JSON-RPC call over a fresh connection to its Endpoint.
 *
 * Herdr Core speaks JSON-RPC 2.0 with one message per line, its plain mode. As its own CLI does, every call opens
 * its own connection, writes one line and reads one line back: nothing is held between calls, so a core that
 * restarts, updates or stops is simply met again on the next call. A call ends one of three ways: with the result;
 * with a CoreError, when the core answered with an error; or with an UnreachableError, when nothing at the endpoint
 * gave a usable answer. An aborted call rejects at once and drops its connection.
 */
import { createConnection } from "node:net";
import type { Endpoint } from "./endpoint.ts";
import type { Json, Method, Params, ParamsOf, ResultOf } from "./protocol.ts";

/** A call Herdr Core refused or could not complete. `kind` is stable (`not_found`, `blocked`, `unavailable`, ...); `hint` says what to do. */
export class CoreError extends Error {
	readonly kind: string;
	readonly hint: string | undefined;
	readonly code: number;
	constructor(kind: string, message: string, hint?: string, code = -32000) {
		super(`Herdr Core answered with ${kind}: ${message}${hint ? ` (${hint})` : ""}`);
		this.name = "CoreError";
		this.kind = kind;
		this.hint = hint;
		this.code = code;
	}
}

/**
 * Nothing at the endpoint gave a usable answer: no core listens there, the connection closed before a reply, or the
 * reply was not JSON-RPC.
 */
export class UnreachableError extends Error {
	readonly endpoint: Endpoint;
	readonly reason: string;
	constructor(endpoint: Endpoint, reason: string, options?: ErrorOptions) {
		super(
			`Herdr Core is unreachable at ${endpoint}: ${reason}. This tool runs on the host, outside any sandbox: check that herdr-core is installed and running (hc server status), or that the endpoint is right.`,
			options,
		);
		this.name = "UnreachableError";
		this.endpoint = endpoint;
		this.reason = reason;
	}
}

/** The call's AbortSignal fired. */
export class AbortedError extends Error {
	constructor() {
		super("The Herdr Core call was aborted");
		this.name = "AbortedError";
	}
}

/** Herdr Core as this process reaches it. */
export type Core = {
	call<M extends Method>(method: M, params: ParamsOf<M>, signal?: AbortSignal): Promise<ResultOf<M>>;
	call(method: string, params?: Params, signal?: AbortSignal): Promise<Json>;
};

export function createCore(endpoint: Endpoint): Core {
	let nextId = 1;
	// One implementation serves both signatures: the types are erased before anything runs.
	const call = async (method: string, params: Params = {}, signal?: AbortSignal): Promise<Json> => {
		if (signal?.aborted) throw new AbortedError();
		const request = JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params });
		const reply = await exchange(endpoint, `${request}\n`, signal);
		return answerOf(endpoint, reply);
	};
	return { call } as Core;
}

function once<T>(act: (outcome: T) => void): (outcome: T) => void {
	let done = false;
	return (outcome) => {
		if (done) return;
		done = true;
		act(outcome);
	};
}

/** Connects, writes one line, and settles with the first line that comes back, an UnreachableError, or an abort. */
function exchange(endpoint: Endpoint, request: string, signal: AbortSignal | undefined): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(endpoint);
		let received = "";
		const settle = once<string | Error>((outcome) => {
			signal?.removeEventListener("abort", abort);
			socket.destroy();
			if (typeof outcome === "string") resolve(outcome);
			else reject(outcome);
		});
		const abort = () => settle(new AbortedError());
		const firstLine = (): string | undefined => {
			const newline = received.indexOf("\n");
			return newline === -1 ? undefined : received.slice(0, newline);
		};
		socket.setEncoding("utf8");
		socket.on("error", (error: NodeJS.ErrnoException) => {
			settle(new UnreachableError(endpoint, `${error.code ?? error.name}: ${error.message}`, { cause: error }));
		});
		socket.on("data", (chunk: string) => {
			received += chunk;
			const line = firstLine();
			if (line !== undefined) settle(line);
		});
		socket.on("close", () =>
			settle(new UnreachableError(endpoint, "the core closed the connection without answering")),
		);
		socket.on("connect", () => socket.write(request));
		if (signal?.aborted) abort();
		else signal?.addEventListener("abort", abort);
	});
}

function answerOf(endpoint: Endpoint, line: string): Json {
	const reply = parsed(endpoint, line);
	const error = isRecord(reply) ? reply.error : undefined;
	if (isRecord(error)) throw refusalOf(error);
	if (isRecord(reply) && "result" in reply) return reply.result;
	throw new UnreachableError(endpoint, "its reply is not JSON-RPC");
}

function parsed(endpoint: Endpoint, line: string): Json {
	try {
		return JSON.parse(line) as Json;
	} catch (error) {
		throw new UnreachableError(
			endpoint,
			`its reply is not JSON (${error instanceof Error ? error.message : String(error)})`,
		);
	}
}

function refusalOf(error: { [key: string]: Json }): CoreError {
	const data = isRecord(error.data) ? error.data : undefined;
	return new CoreError(
		word(data, "kind") ?? "internal",
		word(error, "message") ?? "",
		word(data, "hint"),
		number(error, "code") ?? -32603,
	);
}

function isRecord(value: Json | undefined): value is { [key: string]: Json } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function word(record: { [key: string]: Json } | undefined, key: string): string | undefined {
	const value = record?.[key];
	return typeof value === "string" ? value : undefined;
}

function number(record: { [key: string]: Json }, key: string): number | undefined {
	const value = record[key];
	return typeof value === "number" ? value : undefined;
}
