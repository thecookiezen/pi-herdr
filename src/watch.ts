/**
 * Watches the Caller's children over a held `events.subscribe` stream: maintains a local snapshot, applies
 * fact-change events in order, diffs `missed` and reconnect snapshots against what it had, wakes Pi when a Child
 * newly becomes Blocked, errored, finished or lost, and reconnects after a disconnect or silent line.
 */
import type { Core } from "./core.ts";
import type { Address, Terminal, TerminalEvent } from "./protocol.ts";

export type WakeReason = "blocked" | "error" | "finished" | "lost";

export type ChildWake = {
	address: Address;
	reason: WakeReason;
	line: string;
	terminal: Terminal;
};

export type WatchTiming = {
	retryMs?: number;
	maxRetryMs?: number;
	heartbeatTimeoutMs?: number;
};

export type WatchChildrenOptions = WatchTiming & {
	core: Core;
	caller: Address;
	onWake: (wake: ChildWake) => void;
	onChildren?: (terminals: readonly Terminal[] | undefined) => void;
};

export type ChildWatcher = {
	stop(): Promise<void>;
};

const isLost = (terminal: Terminal): boolean =>
	terminal.state === "live" && terminal.pid == null && Boolean(terminal.reason) && terminal.reason !== "spawn_pending";

function wakeReason(terminal: Terminal): WakeReason | undefined {
	if (terminal.state === "finished") return "finished";
	if (isLost(terminal)) return "lost";
	const status = terminal.status?.state;
	if (status === "blocked" || status === "error") return status;
	return undefined;
}

/** Whether transitioning from `before` to `after` enters a wake condition not already announced. */
function transitioned(before: Terminal | undefined, after: Terminal): WakeReason | undefined {
	const next = wakeReason(after);
	if (!next) return undefined;
	const prev = before ? wakeReason(before) : undefined;
	if (next !== prev) return next;
	if (before && before.created_ms !== after.created_ms) return next;
	// Re-entering blocked or error while disconnected/missed leaves the status word the same but moves status_ms on.
	if (
		(next === "blocked" || next === "error") &&
		before?.status_ms != null &&
		after.status_ms != null &&
		before.status_ms !== after.status_ms
	) {
		return next;
	}
	if (
		next === "finished" &&
		before?.finished_ms != null &&
		after.finished_ms != null &&
		before.finished_ms !== after.finished_ms
	) {
		return next;
	}
	if (next === "lost" && before?.reason !== after.reason) return next;
	return undefined;
}

const MAX_ERROR_MSG = 200;

function firstLine(text: string | undefined): string | undefined {
	if (!text) return undefined;
	for (const raw of text.split(/\r?\n/)) {
		const trimmed = raw.trim();
		if (trimmed) return trimmed.length > MAX_ERROR_MSG ? `${trimmed.slice(0, MAX_ERROR_MSG - 1)}…` : trimmed;
	}
	return undefined;
}

function finishDetail(terminal: Terminal): string | undefined {
	if (terminal.exit_code != null) return `code ${terminal.exit_code}`;
	if (terminal.signal != null) return `signal ${terminal.signal}`;
	return terminal.reason || undefined;
}

function wakeLine(terminal: Terminal, reason: WakeReason): string {
	const head = `${terminal.address}${terminal.name ? ` "${terminal.name}"` : ""}`;
	switch (reason) {
		case "blocked": {
			const kind = terminal.status?.kind?.trim();
			return `${head} · blocked${kind ? ` (${kind})` : ""}`;
		}
		case "error": {
			const detail = firstLine(terminal.status?.msg);
			return `${head} · error${detail ? `: ${detail}` : ""}`;
		}
		case "finished": {
			const detail = finishDetail(terminal);
			return `${head} · finished${detail ? ` (${detail})` : ""}`;
		}
		case "lost": {
			const detail = terminal.reason || undefined;
			return `${head} · lost${detail ? ` (${detail})` : ""}`;
		}
	}
}

/** Applies one fact-change event to `known`; returns whether visible children changed and any wake to emit. */
function applyEvent(
	known: Map<Address, Terminal>,
	event: TerminalEvent,
): { visibleChanged: boolean; wake?: ChildWake } {
	if (event.type === "doc") return { visibleChanged: false };
	const address = event.terminal;
	const prev = known.get(address);

	const update = (
		next: Terminal,
		visibleChanged: boolean,
		forcedReason?: WakeReason,
	): { visibleChanged: boolean; wake?: ChildWake } => {
		known.set(address, next);
		const reason = forcedReason ?? transitioned(prev, next);
		return {
			visibleChanged,
			wake: reason ? { address, reason, line: wakeLine(next, reason), terminal: next } : undefined,
		};
	};

	switch (event.type) {
		case "created":
		case "restarted":
			return update(event.data, true);
		case "removed":
			return { visibleChanged: known.delete(address) };
		case "lost": {
			if (!prev) return { visibleChanged: false };
			const next: Terminal = {
				...prev,
				pid: null,
				status: null,
				status_ms: null,
				reason: event.data.reason ?? prev.reason,
				exit_code: event.data.exit_code ?? null,
				signal: event.data.signal ?? null,
				finished_ms: null,
				foreground: null,
			};
			// A `lost` event always signals program loss even if a peer omits `reason`.
			return update(next, true, !isLost(prev) ? "lost" : undefined);
		}
		case "finished":
			if (!prev) return { visibleChanged: false };
			return update(
				{
					...prev,
					state: "finished",
					pid: null,
					status: null,
					status_ms: null,
					reason: event.data.reason ?? prev.reason,
					exit_code: event.data.exit_code ?? null,
					signal: event.data.signal ?? null,
					finished_ms: event.data.finished_ms ?? prev.finished_ms,
					foreground: null,
				},
				true,
			);
		case "status":
			if (!prev) return { visibleChanged: false };
			return update(
				{
					...prev,
					status: event.data.status,
					reported: event.data.reported ?? prev.reported,
					status_ms: "status_ms" in event.data ? event.data.status_ms : prev.status_ms,
				},
				true,
			);
		case "turn":
			if (!prev) return { visibleChanged: false };
			known.set(address, { ...prev, turn: event.data.turn });
			return { visibleChanged: false };
		case "title":
			if (!prev) return { visibleChanged: false };
			known.set(address, { ...prev, title: event.data.title });
			return { visibleChanged: false };
		case "keep":
			if (!prev) return { visibleChanged: false };
			known.set(address, { ...prev, keep: event.data.keep });
			return { visibleChanged: false };
		case "labels":
			if (event.data.record) return update(event.data.record, true);
			if (!prev) return { visibleChanged: false };
			known.set(address, { ...prev, labels: event.data.labels });
			return { visibleChanged: false };
		case "foreground":
			if (!prev) return { visibleChanged: false };
			known.set(address, { ...prev, foreground: event.data });
			return { visibleChanged: false };
		case "size":
			return { visibleChanged: false };
		default:
			// Herdr Core's API only grows: ignore unknown future event types without dropping the subscription.
			return { visibleChanged: false };
	}
}

function reconcileSnapshot(known: Map<Address, Terminal>, terminals: readonly Terminal[], diff: boolean): ChildWake[] {
	const wakes: ChildWake[] = [];
	const next = new Map<Address, Terminal>();
	for (const terminal of terminals) {
		next.set(terminal.address, terminal);
		if (!diff) continue;
		const reason = transitioned(known.get(terminal.address), terminal);
		if (reason) wakes.push({ address: terminal.address, reason, line: wakeLine(terminal, reason), terminal });
	}
	if (diff) {
		for (const [address, prev] of known) {
			if (next.has(address) || prev.state !== "live") continue;
			const vanished: Terminal = {
				...prev,
				state: "finished",
				pid: null,
				status: null,
				status_ms: null,
				reason: null,
				exit_code: null,
				signal: null,
				foreground: null,
			};
			wakes.push({ address, reason: "finished", line: wakeLine(vanished, "finished"), terminal: vanished });
		}
	}
	known.clear();
	for (const [address, terminal] of next) known.set(address, terminal);
	return wakes;
}

const DEFAULT_RETRY_MS = 200;
const DEFAULT_MAX_RETRY_MS = 5_000;
/** Three times Herdr Core's 15 s heartbeat interval: long enough for brief stalls, short enough to notice a dead line. */
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;

function pause(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

export function watchChildren(options: WatchChildrenOptions): ChildWatcher {
	const controller = new AbortController();
	const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
	const maxRetryMs = options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS;
	const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
	const known = new Map<Address, Terminal>();
	let established = false;
	let reportedDisconnected = false;

	const markDisconnected = () => {
		if (controller.signal.aborted || reportedDisconnected) return;
		reportedDisconnected = true;
		options.onChildren?.(undefined);
	};

	const applySnapshot = (terminals: readonly Terminal[], diff: boolean) => {
		const wakes = reconcileSnapshot(known, terminals, diff);
		options.onChildren?.([...known.values()]);
		for (const wake of wakes) {
			if (controller.signal.aborted) return;
			options.onWake(wake);
		}
	};

	const run = async (): Promise<void> => {
		let delay = retryMs;
		while (!controller.signal.aborted) {
			const attempt = new AbortController();
			const forwardAbort = () => attempt.abort();
			controller.signal.addEventListener("abort", forwardAbort, { once: true });
			let watchdog: ReturnType<typeof setTimeout> | undefined;
			const armWatchdog = () => {
				if (watchdog) clearTimeout(watchdog);
				watchdog = setTimeout(() => attempt.abort(), heartbeatTimeoutMs);
			};

			try {
				armWatchdog();
				const stream = await options.core.events({ children_of: options.caller }, attempt.signal);
				if (controller.signal.aborted) return;
				armWatchdog();
				delay = retryMs;
				reportedDisconnected = false;

				let minSeq = stream.seq;
				applySnapshot(stream.terminals, established);
				established = true;

				for await (const notice of stream) {
					if (controller.signal.aborted) return;
					armWatchdog();
					if (notice.method === "heartbeat") continue;
					if (notice.method === "missed") {
						minSeq = notice.params.seq;
						applySnapshot(notice.params.terminals, true);
						continue;
					}
					if (notice.params.seq <= minSeq) continue;
					minSeq = notice.params.seq;
					const { visibleChanged, wake } = applyEvent(known, notice.params);
					if (visibleChanged) options.onChildren?.([...known.values()]);
					if (wake) options.onWake(wake);
				}
			} catch {
				// Any connection error, Refusal, or watchdog abort retries after backoff unless stopped.
				if (controller.signal.aborted) return;
			} finally {
				if (watchdog) clearTimeout(watchdog);
				controller.signal.removeEventListener("abort", forwardAbort);
			}

			if (controller.signal.aborted) return;
			markDisconnected();
			await pause(delay, controller.signal);
			delay = Math.min(maxRetryMs, delay * 2);
		}
	};

	const done = run();
	return {
		stop() {
			controller.abort();
			return done;
		},
	};
}
