/**
 * The Core client: JSON-RPC calls over plain connections to its Endpoint, plus dedicated plain-mode event
 * subscriptions (`events.subscribe`).
 *
 * Herdr Core speaks JSON-RPC 2.0 with one message per line, its plain mode. Every Request via `call` opens its own
 * connection, writes one line and reads one line back: nothing is held between calls. `events` opens one plain
 * connection, subscribes, returns the snapshot, and yields `event`, `heartbeat` and `missed` notifications until
 * aborted or the connection drops. Both end with the same errors: CoreError for a Refusal, UnreachableError when
 * nothing at the Endpoint gave a usable answer, and AbortedError when the AbortSignal fires.
 */
import { createConnection } from "node:net";
import type { Endpoint } from "./endpoint.ts";
import type {
	EventNotification,
	Json,
	Method,
	Params,
	ParamsOf,
	ResultOf,
	SubscribeParams,
	SubscribeResult,
	Terminal,
	TerminalEvent,
} from "./protocol.ts";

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

/** A live `events.subscribe` stream: its initial snapshot, then ordered notifications until aborted or dropped. */
export type EventStream = AsyncIterable<EventNotification> & {
	readonly seq: number;
	readonly terminals: Terminal[];
};

/** Herdr Core as this process reaches it. */
export type Core = {
	call<M extends Method>(method: M, params: ParamsOf<M>, signal?: AbortSignal): Promise<ResultOf<M>>;
	call(method: string, params?: Params, signal?: AbortSignal): Promise<Json>;
	events(params?: SubscribeParams, signal?: AbortSignal): Promise<EventStream>;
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
	const events = async (params: SubscribeParams = {}, signal?: AbortSignal): Promise<EventStream> => {
		if (signal?.aborted) throw new AbortedError();
		const defined = Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined));
		const request = JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "events.subscribe", params: defined });
		return subscribe(endpoint, `${request}\n`, signal);
	};
	return { call, events } as Core;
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

/** Connects, subscribes in plain mode, settles with the snapshot, and streams notifications on the same socket. */
function subscribe(endpoint: Endpoint, request: string, signal: AbortSignal | undefined): Promise<EventStream> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(endpoint);
		let pending = "";
		let subscribed = false;
		let closed = false;
		let failure: Error | undefined;
		const queue: EventNotification[] = [];
		let waiter:
			| { resolve: (result: IteratorResult<EventNotification>) => void; reject: (error: Error) => void }
			| undefined;

		const teardown = () => {
			if (closed) return;
			closed = true;
			signal?.removeEventListener("abort", onAbort);
			socket.destroy();
		};

		const fail = (error: Error) => {
			if (closed) return;
			if (!subscribed) {
				subscribed = true;
				teardown();
				reject(error);
				return;
			}
			if (failure) return;
			failure = error;
			teardown();
			if (waiter) {
				const pendingWaiter = waiter;
				waiter = undefined;
				pendingWaiter.reject(error);
			}
		};

		const onAbort = () => {
			const error = new AbortedError();
			if (!subscribed) {
				fail(error);
				return;
			}
			// Abort supersedes queued notifications and any prior close error.
			queue.length = 0;
			failure = error;
			teardown();
			if (waiter) {
				const pendingWaiter = waiter;
				waiter = undefined;
				pendingWaiter.reject(error);
			}
		};

		const pushLine = (line: string) => {
			if (!subscribed) {
				subscribed = true;
				try {
					const snapshot = snapshotOf(endpoint, answerOf(endpoint, line));
					resolve(streamFor(snapshot));
				} catch (error) {
					teardown();
					reject(error);
				}
				return;
			}
			let notice: EventNotification;
			try {
				notice = notificationOf(endpoint, line);
			} catch (error) {
				fail(error instanceof Error ? error : new UnreachableError(endpoint, String(error)));
				return;
			}
			if (waiter) {
				const pendingWaiter = waiter;
				waiter = undefined;
				pendingWaiter.resolve({ value: notice, done: false });
			} else {
				queue.push(notice);
			}
		};

		const streamFor = (snapshot: SubscribeResult): EventStream => ({
			seq: snapshot.seq,
			terminals: snapshot.terminals,
			[Symbol.asyncIterator](): AsyncIterator<EventNotification> {
				return {
					next(): Promise<IteratorResult<EventNotification>> {
						if (signal?.aborted) {
							teardown();
							return Promise.reject(new AbortedError());
						}
						const next = queue.shift();
						if (next !== undefined) return Promise.resolve({ value: next, done: false });
						if (failure) return Promise.reject(failure);
						if (closed) return Promise.resolve({ value: undefined, done: true });
						return new Promise((res, rej) => {
							waiter = { resolve: res, reject: rej };
						});
					},
					return(): Promise<IteratorResult<EventNotification>> {
						queue.length = 0;
						teardown();
						if (waiter) {
							const pendingWaiter = waiter;
							waiter = undefined;
							pendingWaiter.resolve({ value: undefined, done: true });
						}
						return Promise.resolve({ value: undefined, done: true });
					},
				};
			},
		});

		socket.setEncoding("utf8");
		socket.on("error", (error: NodeJS.ErrnoException) => {
			fail(new UnreachableError(endpoint, `${error.code ?? error.name}: ${error.message}`, { cause: error }));
		});
		socket.on("data", (chunk: string) => {
			if (closed) return;
			pending += chunk;
			for (let newline = pending.indexOf("\n"); newline !== -1; newline = pending.indexOf("\n")) {
				const line = pending.slice(0, newline);
				pending = pending.slice(newline + 1);
				pushLine(line);
				if (closed) return;
			}
		});
		socket.on("close", () => {
			fail(
				new UnreachableError(
					endpoint,
					subscribed ? "the core closed the event connection" : "the core closed the connection without answering",
				),
			);
		});
		socket.on("connect", () => socket.write(request));
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort);
	});
}

function snapshotOf(endpoint: Endpoint, result: Json): SubscribeResult {
	if (!isRecord(result) || typeof result.seq !== "number" || !Array.isArray(result.terminals)) {
		throw new UnreachableError(endpoint, "its reply is not an event snapshot");
	}
	return result as unknown as SubscribeResult;
}

function notificationOf(endpoint: Endpoint, line: string): EventNotification {
	const message = parsed(endpoint, line);
	if (!isRecord(message)) throw new UnreachableError(endpoint, "its notification is not JSON-RPC");
	const method = word(message, "method");
	const params = isRecord(message.params) ? message.params : undefined;
	if (!method || !params || typeof params.seq !== "number") {
		throw new UnreachableError(endpoint, "its notification is not a valid event");
	}
	if (method === "heartbeat") return { method: "heartbeat", params: { seq: params.seq } };
	if (method === "missed") {
		if (!Array.isArray(params.terminals)) {
			throw new UnreachableError(endpoint, "its missed notification has no terminal snapshot");
		}
		return { method: "missed", params: { seq: params.seq, terminals: params.terminals as unknown as Terminal[] } };
	}
	if (method === "event") {
		if (typeof params.type !== "string") {
			throw new UnreachableError(endpoint, "its event notification has no event type");
		}
		return { method: "event", params: params as unknown as TerminalEvent };
	}
	throw new UnreachableError(endpoint, `its notification method ${JSON.stringify(method)} is unknown`);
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
