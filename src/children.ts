/**
 * The Caller's live children, formatted into a single compact line for Pi's footer:
 * Blocked children come first so narrow terminals do not truncate them away, and each
 * entry takes its tone from the Status its program reported.
 */
import { elapsed } from "./operations.ts";
import type { Address, Terminal } from "./protocol.ts";

/** The emphasis an entry carries in the footer, mapped onto Pi's theme by `style`. */
export type Tone = "warning" | "error" | "dim";

export type Styler = (tone: Tone, text: string) => string;

export type ChildrenLineOptions = {
	now?: number;
	style?: Styler;
};

const TONES = new Map<string, Tone>([
	["blocked", "warning"],
	["error", "error"],
	["idle", "dim"],
	["done", "dim"],
]);

const isBlocked = (terminal: Terminal): boolean => terminal.status?.state === "blocked";

function entry(child: Terminal, now: number, style: Styler | undefined): string {
	const status = child.status?.state || undefined;
	const parts = [child.address];
	if (child.name) parts.push(child.name);
	if (status) {
		parts.push(status);
		if (status === "working") {
			parts.push(elapsed(child.status_ms ?? child.created_ms, now));
		}
	} else {
		// A live program that never reported a Status works until it exits.
		parts.push("running", elapsed(child.created_ms, now));
	}
	const text = parts.join(" ");
	const tone = status ? TONES.get(status) : undefined;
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
