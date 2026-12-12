// The Caller's live children formatted into one line for Pi's footer: only direct live children of the Caller,
// Blocked children first and highlighted, compact durations while working or running, and undefined when none live.

import { describe, expect, it } from "vitest";
import { childrenLine, type Styler } from "../src/children.ts";
import type { Terminal } from "../src/protocol.ts";
import { build, CALLER, NOW, review, shell } from "./sample.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const tagged: Styler = (tone, text) => `[${tone}]${text}[/${tone}]`;

function child(overrides: Partial<Terminal>): Terminal {
	return { ...review, ...overrides };
}

describe("the Caller's children in the footer", () => {
	it("shows only direct live children of the Caller, with address, name, status and working duration", () => {
		const unrelated: Terminal = { ...review, address: "t4", name: "other", parent: "t1" };
		const grandchild: Terminal = { ...review, address: "t8", name: "nested", parent: "t7" };

		const line = childrenLine([shell, unrelated, review, grandchild, build], CALLER, { now: NOW });

		expect(line).toBe("t7 review working 40s");
	});

	it("returns undefined when the Caller has no live children, so the footer clears", () => {
		expect(childrenLine([], CALLER, { now: NOW })).toBeUndefined();
		expect(childrenLine([shell, build], CALLER, { now: NOW })).toBeUndefined();
	});

	it("puts Blocked children first, highlights them in warning, and preserves order within each group", () => {
		const working = child({
			address: "t9",
			name: "review",
			status: { state: "working" },
			status_ms: NOW - 2 * MINUTE,
		});
		const blockedFirst = child({
			address: "t10",
			name: "tests",
			status: { state: "blocked", kind: "permission" },
			status_ms: NOW - MINUTE,
		});
		const blockedSecond = child({
			address: "t11",
			name: "deploy",
			status: { state: "blocked", kind: "question" },
		});

		const line = childrenLine([working, blockedFirst, blockedSecond], CALLER, { now: NOW, style: tagged });

		expect(line).toBe(
			"[warning]t10 tests blocked[/warning] · [warning]t11 deploy blocked[/warning] · t9 review working 2m",
		);
	});

	it("styles error in error tone and idle or done in dim, leaving other statuses unstyled", () => {
		const broken = child({ address: "t10", name: "lint", status: { state: "error" } });
		const finishedTurn = child({ address: "t11", name: "check", status: { state: "done" } });
		const resting = child({ address: "t12", name: "agent", status: { state: "idle" } });
		const custom = child({ address: "t13", name: "sync", status: { state: "thinking" } });
		const proto = child({ address: "t14", name: "proto", status: { state: "toString" } });

		const line = childrenLine([broken, finishedTurn, resting, custom, proto], CALLER, { now: NOW, style: tagged });

		expect(line).toBe(
			"[error]t10 lint error[/error] · [dim]t11 check done[/dim] · [dim]t12 agent idle[/dim] · t13 sync thinking · t14 proto toString",
		);
	});

	it("omits missing names and shows a program without a status as running since its start", () => {
		const unnamed = child({ address: "t7", name: null });
		const unreported = child({
			address: "t8",
			name: null,
			reported: false,
			status: null,
			status_ms: null,
			created_ms: NOW - MINUTE,
		});
		const namedUnreported = child({
			address: "t9",
			name: "build",
			reported: false,
			status: null,
			status_ms: null,
			created_ms: NOW - 2 * MINUTE,
		});

		const line = childrenLine([unnamed, unreported, namedUnreported], CALLER, { now: NOW, style: tagged });

		expect(line).toBe("t7 working 40s · t8 running 1m · t9 build running 2m");
	});

	it("falls back to created_ms when a working child has no status_ms, formats each duration unit, and keeps another Machine's Address", () => {
		const children = [
			child({ address: "t1", name: null, status: { state: "working" }, status_ms: null, created_ms: NOW + 5 * SECOND }),
			child({ address: "t2", name: null, status: { state: "working" }, status_ms: NOW - 3 * HOUR }),
			child({ address: "vps/t3", name: "bench", status: { state: "working" }, status_ms: NOW - 2 * DAY }),
		];

		const line = childrenLine(children, CALLER, { now: NOW });

		expect(line).toBe("t1 working 0s · t2 working 3h · vps/t3 bench working 2d");
	});
});
