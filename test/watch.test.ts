// The Child watcher against scripted Herdr Cores on real sockets: subscribes to the Caller's children, applies
// fact-change events in order, ignores stale sequences after `missed`, reconnects and diffs against what it had,
// formats one wake line for blocked/error/finished/lost children, and shuts down cleanly on stop().

import { afterEach, describe, expect, it } from "vitest";
import { createCore } from "../src/core.ts";
import type { EventNotification, Terminal } from "../src/protocol.ts";
import { type ChildWake, type ChildWatcher, watchChildren } from "../src/watch.ts";
import { type Listener, type Script, type ScriptedCore, startCore, waitUntil, withEndpoint } from "./core-fixture.ts";
import { build, CALLER, review, script } from "./sample.ts";

describe("watching the Caller's children", () => {
	const open: Listener[] = [];
	const watchers: ChildWatcher[] = [];

	afterEach(async () => {
		for (const watcher of watchers.splice(0)) await watcher.stop();
		for (const listener of open.splice(0)) await listener.close();
	});

	async function start(overrides: Script = {}): Promise<ScriptedCore> {
		const core = await startCore(script(overrides));
		open.push(core);
		return core;
	}

	it("subscribes with children_of, reports the initial snapshot, and does not wake on pre-existing states", async () => {
		const blocked: Terminal = {
			...review,
			address: "t10",
			name: "tests",
			status: { state: "blocked", kind: "permission" },
		};
		const errored: Terminal = { ...review, address: "t11", name: "lint", status: { state: "error", msg: "boom" } };
		const lost: Terminal = { ...review, address: "t12", name: "kept", keep: true, pid: null, reason: "signaled" };
		const initial = [review, blocked, errored, build, lost];
		const scripted = await start({
			"events.subscribe": { channel: null, seq: 5, terminals: initial },
		});

		const wakes: ChildWake[] = [];
		const snapshots: Array<readonly Terminal[] | undefined> = [];
		const watcher = watchChildren({
			core: createCore(scripted.endpoint),
			caller: CALLER,
			onWake: (wake) => wakes.push(wake),
			onChildren: (terminals) => snapshots.push(terminals),
		});
		watchers.push(watcher);

		await waitUntil(() => snapshots.length === 1);

		expect(scripted.requests.map(({ method, params }) => ({ method, params }))).toEqual([
			{ method: "events.subscribe", params: { children_of: CALLER } },
		]);
		expect(snapshots).toEqual([initial]);
		expect(wakes).toEqual([]);
	});

	it("wakes with one line on blocked, error, finished and lost, and deduplicates staying in the same state", async () => {
		const scripted = await start({
			"events.subscribe": { channel: null, seq: 10, terminals: [review] },
		});

		const wakes: ChildWake[] = [];
		const watcher = watchChildren({
			core: createCore(scripted.endpoint),
			caller: CALLER,
			onWake: (wake) => wakes.push(wake),
		});
		watchers.push(watcher);
		await scripted.waitForSubscriber();

		// 1. Blocked with kind, then a duplicate blocked status update (e.g. progress/child record) -> only 1 wake.
		scripted.push({
			method: "event",
			params: {
				seq: 11,
				type: "status",
				terminal: "t7",
				data: { status: { state: "blocked", kind: "permission" }, reported: true, status_ms: 1000 },
			},
		});
		scripted.push({
			method: "event",
			params: {
				seq: 12,
				type: "status",
				terminal: "t7",
				data: { status: { state: "blocked", kind: "permission", progress: 50 }, reported: true, status_ms: 1000 },
			},
		});
		// 2. Leaves blocked -> working (no wake), then hits error with multiline msg -> 1-line wake.
		scripted.push({
			method: "event",
			params: { seq: 13, type: "status", terminal: "t7", data: { status: { state: "working" }, status_ms: 2000 } },
		});
		scripted.push({
			method: "event",
			params: {
				seq: 14,
				type: "status",
				terminal: "t7",
				data: { status: { state: "error", msg: "rate limited\ntry again later" }, status_ms: 3000 },
			},
		});
		// 3. New unnamed child created, finishes with exit code 1 -> wake.
		const runner: Terminal = {
			...review,
			address: "t15",
			name: null,
			status: null,
			status_ms: null,
			reported: false,
		};
		scripted.push({ method: "event", params: { seq: 15, type: "created", terminal: "t15", data: runner } });
		scripted.push({
			method: "event",
			params: {
				seq: 16,
				type: "finished",
				terminal: "t15",
				data: { reason: "exited", exit_code: 1, signal: null, finished_ms: 4000 },
			},
		});
		// 4. Kept child loses its program (lost), restarts, and loses it again -> wakes on each loss.
		const kept: Terminal = {
			...review,
			address: "t16",
			name: "shell",
			keep: true,
			pid: 500,
			status: null,
			status_ms: null,
		};
		scripted.push({ method: "event", params: { seq: 17, type: "created", terminal: "t16", data: kept } });
		scripted.push({
			method: "event",
			params: {
				seq: 18,
				type: "lost",
				terminal: "t16",
				data: { reason: "signaled", exit_code: null, signal: 9, finished_ms: null },
			},
		});
		scripted.push({
			method: "event",
			params: { seq: 19, type: "restarted", terminal: "t16", data: { ...kept, pid: 501 } },
		});
		scripted.push({
			method: "event",
			params: {
				seq: 20,
				type: "lost",
				terminal: "t16",
				data: { reason: "holder_lost", exit_code: null, signal: null, finished_ms: null },
			},
		});

		await waitUntil(() => wakes.length === 5);

		expect(wakes.map((w) => ({ address: w.address, reason: w.reason, line: w.line }))).toEqual([
			{ address: "t7", reason: "blocked", line: 't7 "review" · blocked (permission)' },
			{ address: "t7", reason: "error", line: 't7 "review" · error: rate limited' },
			{ address: "t15", reason: "finished", line: "t15 · finished (code 1)" },
			{ address: "t16", reason: "lost", line: 't16 "shell" · lost (signaled)' },
			{ address: "t16", reason: "lost", line: 't16 "shell" · lost (holder_lost)' },
		]);
		for (const wake of wakes) expect(wake.line).not.toContain("\n");
	});

	it("applies event updates to the tracked children, preserves omitted status_ms, and skips noisy events for onChildren", async () => {
		const scripted = await start({
			"events.subscribe": { channel: null, seq: 1, terminals: [review] },
		});

		const snapshots: Array<readonly Terminal[] | undefined> = [];
		const watcher = watchChildren({
			core: createCore(scripted.endpoint),
			caller: CALLER,
			onWake: () => {},
			onChildren: (terminals) => snapshots.push(terminals),
		});
		watchers.push(watcher);
		await waitUntil(() => snapshots.length === 1);

		// Older peer omits status_ms: keep the previous status_ms.
		scripted.push({
			method: "event",
			params: { seq: 2, type: "status", terminal: "t7", data: { status: { state: "done" }, reported: true } },
		});
		// Heartbeat and foreground updates should not trigger footer redraws.
		scripted.push({ method: "heartbeat", params: { seq: 2 } });
		scripted.push({
			method: "event",
			params: {
				seq: 3,
				type: "foreground",
				terminal: "t7",
				data: { pid: 5101, name: "git", argv: ["git"], cwd: "/tmp" },
			},
		});
		// Removal clears the child from tracked terminals.
		scripted.push({ method: "event", params: { seq: 4, type: "removed", terminal: "t7", data: {} } });

		await waitUntil(() => snapshots.length === 3);

		expect(snapshots[1]?.[0]?.status).toEqual({ state: "done" });
		expect(snapshots[1]?.[0]?.status_ms).toBe(review.status_ms);
		expect(snapshots[2]).toEqual([]);
	});

	it("diffs a missed snapshot against prior state, drops stale seq events, and never lets heartbeat drop queued events", async () => {
		const alreadyBlocked: Terminal = {
			...review,
			address: "t10",
			name: "unchanged",
			status: { state: "blocked", kind: "question" },
			status_ms: 1000,
		};
		const reblocked: Terminal = {
			...review,
			address: "t11",
			name: "again",
			status: { state: "blocked", kind: "permission" },
			status_ms: 1000,
		};
		const scripted = await start({
			"events.subscribe": { channel: null, seq: 10, terminals: [review, alreadyBlocked, reblocked, build] },
		});

		const wakes: ChildWake[] = [];
		const snapshots: Array<readonly Terminal[] | undefined> = [];
		const watcher = watchChildren({
			core: createCore(scripted.endpoint),
			caller: CALLER,
			onWake: (wake) => wakes.push(wake),
			onChildren: (terminals) => snapshots.push(terminals),
		});
		watchers.push(watcher);
		await waitUntil(() => snapshots.length === 1);

		// A plain-mode heartbeat can carry a seq ahead of an already-queued event: must not drop seq 11.
		scripted.push({ method: "heartbeat", params: { seq: 12 } });
		scripted.push({
			method: "event",
			params: {
				seq: 11,
				type: "status",
				terminal: "t7",
				data: { status: { state: "working" }, status_ms: 1500 },
			},
		});

		// Fall behind: missed snapshot at seq 50 shows t7 finished, t10 unchanged blocked, t11 re-blocked at new status_ms, build unchanged finished.
		const reviewFinished: Terminal = {
			...review,
			state: "finished",
			status: null,
			reason: "exited",
			exit_code: 0,
			finished_ms: 5000,
		};
		const reblockedAgain: Terminal = { ...reblocked, status_ms: 2000 };
		scripted.push({
			method: "missed",
			params: { seq: 50, terminals: [reviewFinished, alreadyBlocked, reblockedAgain, build] },
		});

		// Stale event at seq 50 (not above missed.seq) must be ignored; seq 51 must be applied.
		scripted.push({
			method: "event",
			params: {
				seq: 50,
				type: "status",
				terminal: "t10",
				data: { status: { state: "error", msg: "stale" }, status_ms: 1100 },
			},
		});
		scripted.push({
			method: "event",
			params: {
				seq: 51,
				type: "status",
				terminal: "t10",
				data: { status: { state: "error", msg: "fresh" }, status_ms: 3000 },
			},
		});

		await waitUntil(() => wakes.length === 3);

		expect(wakes.map((w) => ({ address: w.address, reason: w.reason, line: w.line }))).toEqual([
			{ address: "t7", reason: "finished", line: 't7 "review" · finished (code 0)' },
			{ address: "t11", reason: "blocked", line: 't11 "again" · blocked (permission)' },
			{ address: "t10", reason: "error", line: 't10 "unchanged" · error: fresh' },
		]);
		// Snapshot at index 1 came from seq 11 (not dropped by heartbeat seq 12).
		expect(snapshots[1]?.find((t) => t.address === "t7")?.status_ms).toBe(1500);
	});

	it("notices a Core restart, clears children while disconnected, reconnects, and diffs the new snapshot against what it had", async () => {
		await withEndpoint(async (endpoint) => {
			let first: ScriptedCore | undefined;
			let second: ScriptedCore | undefined;
			try {
				first = await startCore(
					script({
						"events.subscribe": { channel: null, seq: 40, terminals: [review, build] },
					}),
					endpoint,
				);

				const wakes: ChildWake[] = [];
				const snapshots: Array<readonly Terminal[] | undefined> = [];
				const watcher = watchChildren({
					core: createCore(endpoint),
					caller: CALLER,
					retryMs: 10,
					maxRetryMs: 30,
					onWake: (wake) => wakes.push(wake),
					onChildren: (terminals) => snapshots.push(terminals),
				});
				watchers.push(watcher);
				await waitUntil(() => snapshots.length === 1);

				// Core stops: watcher sees disconnect and clears children via undefined.
				await first.close();
				first = undefined;
				await waitUntil(() => snapshots.at(-1) === undefined);

				// Core restarts at the same endpoint with seq reset to 1, review now blocked, a new finished child t20, and build still finished.
				const reviewBlocked: Terminal = {
					...review,
					status: { state: "blocked", kind: "auth" },
					status_ms: 9000,
				};
				const newFinished: Terminal = {
					...build,
					address: "t20",
					name: "migrate",
					exit_code: 2,
				};
				second = await startCore(
					script({
						"events.subscribe": { channel: null, seq: 1, terminals: [reviewBlocked, newFinished, build] },
					}),
					endpoint,
				);

				await waitUntil(() => wakes.length === 2);

				// Subsequent event at seq 2 (lower than old Core's seq 40) is accepted because seq reset with the new Core.
				second.push({
					method: "event",
					params: {
						seq: 2,
						type: "status",
						terminal: "t7",
						data: { status: { state: "error", msg: "expired" }, status_ms: 9500 },
					},
				});
				await waitUntil(() => wakes.length === 3);

				expect(wakes.map((w) => ({ address: w.address, reason: w.reason, line: w.line }))).toEqual([
					{ address: "t7", reason: "blocked", line: 't7 "review" · blocked (auth)' },
					{ address: "t20", reason: "finished", line: 't20 "migrate" · finished (code 2)' },
					{ address: "t7", reason: "error", line: 't7 "review" · error: expired' },
				]);
			} finally {
				for (const watcher of watchers.splice(0)) await watcher.stop();
				await first?.close();
				await second?.close();
			}
		});
	});

	it("reconnects when a silent line misses heartbeats, and stays connected while heartbeats arrive", async () => {
		const scripted = await start({
			"events.subscribe": { channel: null, seq: 1, terminals: [review] },
		});

		const watcher = watchChildren({
			core: createCore(scripted.endpoint),
			caller: CALLER,
			retryMs: 10,
			maxRetryMs: 20,
			heartbeatTimeoutMs: 60,
			onWake: () => {},
		});
		watchers.push(watcher);
		await scripted.waitForSubscriber(1);

		// Keep the first connection alive with heartbeats every 25 ms over 90 ms -> still 1 connection.
		for (let i = 0; i < 3; i++) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			scripted.push({ method: "heartbeat", params: { seq: 1 } });
		}
		expect(scripted.connections()).toBe(1);

		// Stop sending heartbeats -> silence watchdog drops and reconnects.
		await scripted.waitForSubscriber(2);
		expect(scripted.connections()).toBe(2);
	});

	it("waits quietly when the Core is initially unreachable, then connects when it comes up", async () => {
		await withEndpoint(async (endpoint) => {
			let late: ScriptedCore | undefined;
			try {
				const wakes: ChildWake[] = [];
				const snapshots: Array<readonly Terminal[] | undefined> = [];
				const watcher = watchChildren({
					core: createCore(endpoint),
					caller: CALLER,
					retryMs: 10,
					maxRetryMs: 25,
					onWake: (wake) => wakes.push(wake),
					onChildren: (terminals) => snapshots.push(terminals),
				});
				watchers.push(watcher);

				await waitUntil(() => snapshots.length === 1);
				expect(snapshots).toEqual([undefined]);

				late = await startCore(
					script({ "events.subscribe": { channel: null, seq: 3, terminals: [review, build] } }),
					endpoint,
				);
				await waitUntil(() => snapshots.length === 2);
				expect(snapshots[1]).toEqual([review, build]);
				expect(wakes).toEqual([]);
			} finally {
				for (const watcher of watchers.splice(0)) await watcher.stop();
				await late?.close();
			}
		});
	});

	it("stops immediately both while streaming and while waiting to reconnect, dropping the socket", async () => {
		const scripted = await start({
			"events.subscribe": { channel: null, seq: 1, terminals: [review] },
		});
		const wakes: ChildWake[] = [];
		const watcher = watchChildren({
			core: createCore(scripted.endpoint),
			caller: CALLER,
			retryMs: 60_000,
			onWake: (wake) => wakes.push(wake),
		});
		await scripted.waitForSubscriber(1);
		expect(scripted.activeSubscribers()).toBe(1);

		await watcher.stop();
		await waitUntil(() => scripted.activeSubscribers() === 0);

		// Also verify stop() cancels a long reconnect backoff timer immediately.
		const gone = await start();
		await gone.close();
		const disconnected: Array<readonly Terminal[] | undefined> = [];
		const retrying = watchChildren({
			core: createCore(gone.endpoint),
			caller: CALLER,
			retryMs: 60_000,
			onWake: () => {},
			onChildren: (terminals) => disconnected.push(terminals),
		});
		await waitUntil(() => disconnected.length === 1);
		const started = Date.now();
		await retrying.stop();
		expect(Date.now() - started).toBeLessThan(200);
	});

	it("does not treat spawn_pending as lost, and formats minimal wake lines cleanly", async () => {
		const pending: Terminal = {
			...review,
			address: "t10",
			name: null,
			pid: null,
			reason: "spawn_pending",
			status: null,
			status_ms: null,
		};
		const scripted = await start({
			"events.subscribe": { channel: null, seq: 1, terminals: [] },
		});
		const wakes: ChildWake[] = [];
		const watcher = watchChildren({
			core: createCore(scripted.endpoint),
			caller: CALLER,
			onWake: (wake) => wakes.push(wake),
		});
		watchers.push(watcher);
		await scripted.waitForSubscriber();

		// spawn_pending is not lost -> no wake.
		scripted.push({ method: "event", params: { seq: 2, type: "created", terminal: "t10", data: pending } });
		// Unnamed blocked without kind, error without msg, finished by signal, finished by reason only.
		scripted.push({
			method: "event",
			params: { seq: 3, type: "status", terminal: "t10", data: { status: { state: "blocked" }, status_ms: 100 } },
		});
		scripted.push({
			method: "event",
			params: { seq: 4, type: "status", terminal: "t10", data: { status: { state: "error" }, status_ms: 200 } },
		});
		scripted.push({
			method: "event",
			params: {
				seq: 5,
				type: "finished",
				terminal: "t10",
				data: { reason: "killed", exit_code: null, signal: 15, finished_ms: 300 },
			},
		});
		const onMachine: Terminal = { ...review, address: "vps/t3", name: "bench", state: "live" };
		scripted.push({ method: "event", params: { seq: 6, type: "created", terminal: "vps/t3", data: onMachine } });
		scripted.push({
			method: "event",
			params: {
				seq: 7,
				type: "finished",
				terminal: "vps/t3",
				data: { reason: "holder_lost", exit_code: null, signal: null, finished_ms: 400 },
			},
		});

		await waitUntil(() => wakes.length === 4);

		expect(wakes.map((w) => w.line)).toEqual([
			"t10 · blocked",
			"t10 · error",
			"t10 · finished (signal 15)",
			'vps/t3 "bench" · finished (holder_lost)',
		]);
	});

	it("ignores unknown future event types without dropping the connection, clears status on lost, and wakes on vanished live children", async () => {
		const blockedKept: Terminal = {
			...review,
			address: "t10",
			name: "kept",
			keep: true,
			pid: 400,
			status: { state: "blocked", kind: "permission" },
			status_ms: 1000,
		};
		const scripted = await start({
			"events.subscribe": { channel: null, seq: 1, terminals: [review, blockedKept, build] },
		});
		const wakes: ChildWake[] = [];
		const snapshots: Array<readonly Terminal[] | undefined> = [];
		const watcher = watchChildren({
			core: createCore(scripted.endpoint),
			caller: CALLER,
			onWake: (wake) => wakes.push(wake),
			onChildren: (terminals) => snapshots.push(terminals),
		});
		watchers.push(watcher);
		await waitUntil(() => snapshots.length === 1);

		// Unknown future event type must be ignored on the same connection.
		scripted.push({
			method: "event",
			params: { seq: 2, type: "future_fact", terminal: "t7", data: { extra: true } },
		} as unknown as EventNotification);

		// A `lost` event with null reason still wakes and clears stale blocked status so the footer does not stay blocked.
		scripted.push({
			method: "event",
			params: {
				seq: 3,
				type: "lost",
				terminal: "t10",
				data: { reason: null, exit_code: null, signal: null, finished_ms: null },
			},
		});

		// A `missed` snapshot where live child t7 vanished (e.g. rm: true exited while behind), already-finished build was pruned (no wake),
		// and t10 was lost again with a different reason -> wakes for t7 finished and t10 lost.
		scripted.push({
			method: "missed",
			params: {
				seq: 20,
				terminals: [{ ...blockedKept, pid: null, status: null, status_ms: null, reason: "holder_lost" }],
			},
		});

		await waitUntil(() => wakes.length === 3);

		expect(scripted.connections()).toBe(1);
		expect(snapshots[1]?.find((t) => t.address === "t10")?.status).toBeNull();
		expect(wakes.map((w) => ({ address: w.address, reason: w.reason, line: w.line }))).toEqual([
			{ address: "t10", reason: "lost", line: 't10 "kept" · lost' },
			{ address: "t10", reason: "lost", line: 't10 "kept" · lost (holder_lost)' },
			{ address: "t7", reason: "finished", line: 't7 "review" · finished' },
		]);
	});
});
