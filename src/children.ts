/**
 * The Caller's live children, formatted into a single compact line for Pi's footer:
 * Blocked children come first so narrow terminals do not truncate them away, and each
 * entry takes its tone from the status its program reported.
 */
import type { Address, Terminal } from "./protocol.ts";

/** The emphasis an entry carries in the footer, mapped onto Pi's theme by the caller. */
export type Tone = "warning" | "error" | "dim";

export type Styler = (tone: Tone, text: string) => string;

export type ChildrenLineOptions = {
	now?: number;
	style?: Styler;
};

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const UNITS: ReadonlyArray<readonly [unit: string, length: number]> = [
	["d", DAY],
	["h", HOUR],
	["m", MINUTE],
	["s", SECOND],
];

const TONES: Record<string, Tone | undefined> = {
	blocked: "warning",
	error: "error",
	idle: "dim",
	done: "dim",
};

const isBlocked = (terminal: Terminal): boolean => terminal.status?.state === "blocked";

function elapsed(then: number, now: number): string {
	const ms = Math.max(0, now - then);
	for (const [unit, length] of UNITS) {
		if (ms >= length) return `${Math.floor(ms / length)}${unit}`;
	}
	return "0s";
}

function entry(child: Terminal, now: number, style: Styler | undefined): string {
	const state = child.status?.state || undefined;
	const parts = [child.address];
	if (child.name) parts.push(child.name);
	if (state) {
		parts.push(state);
		if (state === "working") {
			parts.push(elapsed(child.status_ms ?? child.created_ms, now));
		}
	} else {
		// A live program that never reported a status works until it exits.
		parts.push("running", elapsed(child.created_ms, now));
	}
	const text = parts.join(" ");
	const tone = state ? TONES[state] : undefined;
	return tone && style ? style(tone, text) : text;
}

export function childrenLine(
	terminals: readonly Terminal[],
	caller: Address,
	options: ChildrenLineOptions = {},
): string | undefined {
	const now = options.now ?? Date.now();
	const children = terminals.filter((terminal) => terminal.parent === caller && terminal.state === "live");
	if (children.length === 0) return undefined;
	const ordered = [...children.filter(isBlocked), ...children.filter((child) => !isBlocked(child))];
	return ordered.map((child) => entry(child, now, options.style)).join(" · ");
}
