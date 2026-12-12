/**
 * The operations behind the tools: what an agent does with Herdr Core, each as one call with the Caller attached and
 * its answer rendered for the model (a placed run first finds the Caller's tab). The tools call these and nothing
 * below them; the raw tool shares only the Core. The rendering lives here because what the model should read of a
 * terminal is a decision about Herdr Core's records, not about Pi.
 */
import { randomBytes } from "node:crypto";
import { type Core, CoreError } from "./core.ts";
import type {
	Address,
	DocGetResult,
	DocSetResult,
	FirstMessage,
	Json,
	MachineView,
	RunParams,
	RunResult,
	SendResult,
	Terminal,
	WaitReason,
	WaitResult,
} from "./protocol.ts";

/** What an operation returns: the text the model reads, and Herdr Core's own result for logs. */
export type Report = { text: string; result: unknown };

export type OperationsOptions = {
	core: Core;
	/** The terminal Pi runs in. A call that needs a terminal and is given none uses it; without one, it says so. */
	caller?: Address;
	/** The clock ages are read from; tests fix it. */
	now?: () => number;
};

/** Where Herdr's window shows a started program: a pane beside the caller in its tab, or a new tab of its space. */
export type Place = "split" | "tab";

/** A program to start in a new terminal. Give either `argv` or a shell `line`; a template is named by `argv[0]`, its task following. */
export type RunSpec = {
	argv?: string[];
	line?: string;
	/** A name unique among the live terminals. */
	name?: string;
	cwd?: string;
	/** Another machine, as `machine.list` names it. */
	on?: string;
	labels?: Record<string, string>;
	/** Bring the terminal back in place after it is lost. */
	keep?: boolean;
	/** Keep it running when the caller's program ends; by default a child ends with its parent. */
	outliveParent?: boolean;
	/** Keep Herdr Core from typing notes about it into its parent. */
	noNotify?: boolean;
	/** Remove it once it has exited and the caller has its exit code. */
	removeAfterExit?: boolean;
	/** Have Herdr's window show it: `split`, a pane beside this Pi in its tab; `tab`, a new tab of this Pi's space. It then outlives this Pi. */
	place?: Place;
	/** Wait until it is not working, and return how that ended; by default the call returns once it runs. */
	wait?: boolean;
	/** Seconds before that wait checks in; Herdr Core's default is 180. */
	timeout?: number;
};

export type SendOptions = {
	/** Type even while the program is blocked: it may answer its dialog. Never use it to bypass a permission decision. */
	force?: boolean;
	/** Only type if the status is exactly this word. */
	onlyIf?: "idle" | "working";
	/** Then wait for the turn this send starts. */
	wait?: boolean;
	/** Seconds before that wait checks in. */
	timeout?: number;
};

export type WaitTarget = { terminal: Address } | { children: "any" | "all" };

export type WaitOptions = {
	/** For a program without a status: end once it printed this text after the wait started. */
	output?: string;
	/** Seconds before the wait checks in; Herdr Core's default is 180. */
	timeout?: number;
};

export type DocOptions = {
	/** Another machine, as `machine.list` names it. */
	on?: string;
};

/** What an agent does with Herdr Core. A call whose signal aborts ends at once, without an answer. */
export type Operations = {
	/** The live terminals, or every terminal, one line each. */
	list(options?: { all?: boolean }, signal?: AbortSignal): Promise<Report>;
	/** One terminal in detail: the one named, else the caller's own. */
	get(terminal?: Address, signal?: AbortSignal): Promise<Report>;
	/** A terminal's screen, and `lines` lines of history above it. */
	read(terminal?: Address, lines?: number, signal?: AbortSignal): Promise<Report>;
	/** A program started in a new terminal, a child of the caller's; with `place`, shown by Herdr's window beside the caller or in a new tab. */
	run(spec: RunSpec, signal?: AbortSignal): Promise<Report>;
	/** Text pasted into a terminal and submitted, as a person would type it. */
	send(terminal: Address, text: string, options?: SendOptions, signal?: AbortSignal): Promise<Report>;
	/** Until a terminal is no longer working, or until news comes from the caller's children. */
	wait(target: WaitTarget, options?: WaitOptions, signal?: AbortSignal): Promise<Report>;
	/** A terminal's program ended; the terminal removed too when asked and finished. The caller's own is refused, whichever way it is named. */
	kill(terminal: Address, options?: { remove?: boolean }, signal?: AbortSignal): Promise<Report>;
	/** A document by name with its version, which its next write carries. */
	docGet(name: string, options?: DocOptions, signal?: AbortSignal): Promise<Report>;
	/** A document written whole, or deleted with `null`, while its version is still the one read; one that moved on is a `conflict` refusal. */
	docSet(name: string, value: Json, version: number, options?: DocOptions, signal?: AbortSignal): Promise<Report>;
};

/** The parameters to send: the given ones without their undefined entries, so Herdr Core applies its own defaults. */
function sent<T extends Record<string, Json | undefined>>(parameters: T): T {
	return Object.fromEntries(Object.entries(parameters).filter(([, value]) => value !== undefined)) as T;
}

/** Narrows a list of optional parts to those present, for joining. */
const present = <T>(part: T | undefined): part is T => part !== undefined;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The units an age is given in, largest first: the first one the elapsed time fills is the one used. */
const AGES: ReadonlyArray<readonly [unit: string, length: number]> = [
	["d", DAY],
	["h", HOUR],
	["m", MINUTE],
	["s", 1000],
];

/** A compact duration in one unit: `0s`, `40s`, `2m`, `3h`, `2d`. */
export function elapsed(then: number, now: number): string {
	const ms = Math.max(0, now - then);
	for (const [unit, length] of AGES) {
		if (ms >= length) return `${Math.floor(ms / length)}${unit}`;
	}
	return "0s";
}

/** An age in one unit: `40s ago`, `2m ago`, `3h ago`, `2d ago`. */
const ago = (then: number, now: number): string => `${elapsed(then, now)} ago`;

const typed = (argument: string): string => (/[\s"]/.test(argument) ? JSON.stringify(argument) : argument);

function command(argv: string[], limit = 100): string {
	const line = argv.map(typed).join(" ");
	return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

const titled = (terminal: Terminal): string => `${terminal.address}${terminal.name ? ` "${terminal.name}"` : ""}`;

function ending(code: number | null | undefined, signal: number | null | undefined): string {
	if (code !== null && code !== undefined) return `code ${code}`;
	if (signal !== null && signal !== undefined) return `signal ${signal}`;
	return "no code";
}

/** `live` and since when, or how the program ended and when. */
function life(terminal: Terminal, now: number): string {
	if (terminal.state !== "finished") return `live, started ${ago(terminal.created_ms, now)}`;
	const detail =
		terminal.exit_code != null || terminal.signal != null ? ` (${ending(terminal.exit_code, terminal.signal)})` : "";
	return `finished: ${terminal.reason ?? "ended"}${detail}, ${ago(terminal.finished_ms ?? terminal.created_ms, now)}`;
}

/** What the program said it is doing, or that it never said: a program without a status works until it exits. */
function standing(terminal: Terminal): string | undefined {
	if (terminal.status) return `${terminal.status.state} (turn ${terminal.turn ?? 0})`;
	return terminal.state === "live" ? "no status" : undefined;
}

function described(terminal: Terminal): Array<string | undefined> {
	return [
		terminal.template ? `template ${terminal.template}` : undefined,
		command(terminal.argv),
		terminal.cwd,
		terminal.parent ? `child of ${terminal.parent}` : undefined,
	];
}

function summary(terminal: Terminal, now: number): string {
	return [titled(terminal), life(terminal, now), standing(terminal), ...described(terminal)]
		.filter(present)
		.join(" · ");
}

function started(terminal: Terminal): string {
	return [titled(terminal), ...described(terminal)].filter(present).join(" · ");
}

function folder(terminal: Terminal): string {
	const current = terminal.foreground?.cwd;
	return current && current !== terminal.cwd ? `${terminal.cwd} (now ${current})` : terminal.cwd;
}

function labels(labels: Record<string, string> | undefined): string | undefined {
	if (!labels) return undefined;
	const pairs = Object.entries(labels).map(([key, value]) => `${key}=${value}`);
	return pairs.length > 0 ? `labels ${pairs.join(", ")}` : undefined;
}

function relations(terminal: Terminal): string | undefined {
	const parts = [
		terminal.parent ? `parent ${terminal.parent}` : undefined,
		labels(terminal.labels),
		terminal.keep ? "kept" : undefined,
		terminal.parent && terminal.notify === false ? "no notes to its parent" : undefined,
	].filter(present);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

function standingDetail(terminal: Terminal, now: number): string {
	const status = terminal.status;
	if (!status) return "Status: none reported";
	const parts = [
		status.state,
		status.title ? `"${status.title}"` : undefined,
		status.msg,
		terminal.status_ms ? `set ${ago(terminal.status_ms, now)}` : undefined,
	].filter(present);
	return `Status: ${parts.join(", ")}`;
}

function line(label: string, value: string | undefined): string | undefined {
	return value === undefined ? undefined : `${label}: ${value}`;
}

function detail(terminal: Terminal, now: number): string {
	return [
		summary(terminal, now),
		`Program: ${command(terminal.argv, 400)}`,
		`Folder: ${folder(terminal)}`,
		line("Relations", relations(terminal)),
		standingDetail(terminal, now),
	]
		.filter(present)
		.join("\n");
}

/** Why a read Herdr Core marked incomplete may be missing something, by the word it gave. */
const LACKS: Record<string, string | undefined> = {
	working: "only the screen is read while the program is working",
	blocked: "only the screen is read while the program is blocked",
	error: "only the screen is read while the program is in error",
	gap: "it scrolled past blank rows taller than the screen, so rows in between may be missing",
	unaligned: "it lost its place while scrolling, so older output is missing",
};

function lack(why: string | null | undefined): string {
	const known = why ? LACKS[why] : undefined;
	return known ?? `part of what was asked for may be missing${why ? ` (${why})` : ""}`;
}

function firstMessage(message: FirstMessage, address: Address): string {
	if (message.sent) return "First message: sent";
	return `First message: NOT sent (${message.reason ?? "no reason given"}). Read ${address}, resolve its readiness (a dialog may need an answer), then send the task; do not blindly resend.`;
}

type WaitContext = { output?: string; timeout?: number | undefined; children?: "any" | "all" };
type Outcome = (wait: WaitResult, context: WaitContext) => string;

function childrenOutcome(wait: WaitResult, context: WaitContext): string {
	const children = (wait.children ?? []).map((child) => `  ${outcome(child, {})}`);
	return [childrenHead(wait, context.children), ...children].join("\n");
}

function childrenHead(wait: WaitResult, mode: "any" | "all" | undefined): string {
	if (!wait.ended) {
		const subject =
			mode === "all"
				? `The children of ${wait.terminal} are still working`
				: `No news yet from the children of ${wait.terminal}`;
		const checkIn = wait.reason === "timeout" ? "the wait timed out, a check-in and not a failure; " : "";
		return `${subject}: ${checkIn}wait again in a new call`;
	}
	return mode === "all"
		? `None of the children of ${wait.terminal} is working`
		: `News from the children of ${wait.terminal}`;
}

/** How each way a wait ended reads, by the reason Herdr Core gave. A reason it adds reads as it is. */
const OUTCOMES = new Map<WaitReason, Outcome>([
	["status", (wait) => `${wait.terminal} · ${wait.status ?? "not working"} (turn ${wait.turn})`],
	["exit", (wait) => `${wait.terminal} · ended (${ending(wait.exit_code, wait.signal)}), turn ${wait.turn}`],
	[
		"output",
		(wait, context) =>
			`${wait.terminal} · printed ${JSON.stringify(context.output ?? "")}: read it for the output (now ${wait.status ?? "running"})`,
	],
	[
		"timeout",
		(wait) =>
			`${wait.terminal} · still ${wait.status ?? "running"} (turn ${wait.turn}): the wait timed out, a check-in and not a failure; wait again in a new call`,
	],
	[
		"not_started",
		(wait) =>
			`${wait.terminal} · the send did not start a turn (now ${wait.status ?? "without a status"}): read its screen before deciding, and do not blindly resend`,
	],
	["message", (wait) => `A message from ${wait.from ?? "a person"} ended the wait; it arrives as your next input.`],
	["children", childrenOutcome],
	["running", (wait) => `${wait.terminal} · still working (turn ${wait.turn})`],
]);

function outcome(wait: WaitResult, context: WaitContext): string {
	const render =
		context.children && (wait.reason === "children" || wait.reason === "timeout")
			? childrenOutcome
			: (OUTCOMES.get(wait.reason) ??
				((other) => `${other.terminal} · ${other.reason}${other.status ? ` (${other.status})` : ""}`));
	return render(wait, context);
}

function heading(count: number, all: boolean): string {
	const scope = all ? "" : "live ";
	if (count === 0) return `No ${scope}terminals.`;
	return `${count} ${scope}terminal${count === 1 ? "" : "s"}:`;
}

function hiddenFinished(count: number): string | undefined {
	return count > 0 ? `(${count} finished, not shown; all: true lists them)` : undefined;
}

function machineLine(machines: MachineView[]): string | undefined {
	if (machines.length === 0) return undefined;
	return `Machines: ${machines.map((machine) => `${machine.name} (${machine.why ?? machine.state})`).join(" · ")}`;
}

/** The labels Herdr's window marks its own terminals with, and adopts a started terminal by: its space, and the tab it shows in. */
const SPACE = "herdr.space";
const TAB = "herdr.tab";
/** How far up a chain of parents to look for a terminal the window shows: Pi started with `hc run --bg pi` is a child of the tab's own terminal, shown under it. */
const ADOPTION_HOPS = 5;

/** An id for a tab this extension names in a label, that the window has not seen: it then makes the tab, called by its number. */
function freshTabId(): string {
	return `pi-${randomBytes(5).toString("hex")}`;
}

/** How a started program reaches the screen, decided before it starts and told to the model after. */
type Placement = {
	/** The labels the window adopts the terminal by. */
	labels: Record<string, string>;
	/** Whether they name a tab of its own, which the window then makes, or the caller's tab, which it joins as a split. */
	newTab: boolean;
	/** The folder this Pi runs in, which the program starts in unless told otherwise. */
	cwd: string;
};

/** The labels of a terminal the window shows, when it has both of them. */
function shownIn(terminal: Terminal | undefined): Record<string, string> | undefined {
	const space = terminal?.labels?.[SPACE];
	const tab = terminal?.labels?.[TAB];
	return space && tab ? { [SPACE]: space, [TAB]: tab } : undefined;
}

/** A terminal's folder now: where its program is, else where it started. */
function folderOf(terminal: Terminal): string {
	return terminal.foreground?.cwd ?? terminal.cwd;
}

/** What to say of a placement: what the window is asked to do with the labels. */
function placed(placement: Placement): string {
	return placement.newTab
		? "Herdr's window shows it in a new tab of this Pi's space."
		: "Herdr's window shows it beside this Pi, in the same tab.";
}

/** What `terminal.run` is given: the spec as the model gave it, placed as asked, with the caller attached. */
function runParams(spec: RunSpec, caller: Address | undefined, placement: Placement | undefined): RunParams {
	const labels = { ...spec.labels, ...placement?.labels };
	return sent({
		argv: spec.argv?.length ? spec.argv : undefined,
		line: spec.line,
		name: spec.name,
		cwd: spec.cwd ?? placement?.cwd,
		on: spec.on,
		labels: Object.keys(labels).length > 0 ? labels : undefined,
		keep: spec.keep,
		outlive_parent: placement ? true : spec.outliveParent,
		no_notify: spec.noNotify,
		rm: spec.removeAfterExit,
		wait: spec.wait,
		timeout: spec.timeout,
		caller,
	});
}

function runReport(result: RunResult, spec: RunSpec, now: number, shown?: string): string {
	const lines = [
		`Started ${result.wait ? started(result) : summary(result, now)}`,
		shown,
		result.first_message ? firstMessage(result.first_message, result.address) : undefined,
		result.wait ? outcome(result.wait, { timeout: spec.timeout }) : undefined,
		result.output ? `Output:\n${result.output}` : undefined,
	];
	return lines.filter(present).join("\n");
}

function sendReport(result: SendResult, terminal: Address, options: SendOptions): string {
	const state = result.status ? `${result.status} (turn ${result.turn})` : `turn ${result.turn}`;
	const idle = result.started === false ? "; it has not started working, so read its screen before resending" : "";
	const lines = [
		`Sent to ${terminal}: ${state}${idle}`,
		result.wait ? outcome(result.wait, { timeout: options.timeout }) : undefined,
	];
	return lines.filter(present).join("\n");
}

function whereKept(name: string, on: string | undefined): string {
	return on ? `${name} on ${on}` : name;
}

function docGetReport(name: string, result: DocGetResult, on: string | undefined): string {
	const { version } = result;
	const heading = `${whereKept(name, on)} at version ${version}:`;
	if (result.value !== null) return `${heading}\n${JSON.stringify(result.value, null, 2)}`;
	// Zero is a name never written; a later version with nothing under it is a deletion, which keeps the version.
	const gone =
		version === 0
			? "no document, never written. A first write carries version 0."
			: `no document, deleted. To write it again, carry version ${version}.`;
	return `${heading} ${gone}`;
}

function docSetReport(name: string, value: Json, result: DocSetResult, on: string | undefined): string {
	const { version } = result;
	if (value === null) {
		return `Deleted ${whereKept(name, on)}, now at version ${version} with no document: to write it again, carry version ${version}.`;
	}
	return `Wrote ${whereKept(name, on)}, now at version ${version}: its next write carries version ${version}.`;
}

export function createOperations(options: OperationsOptions): Operations {
	const { core } = options;
	const caller = options.caller;
	const now = options.now ?? Date.now;

	const target = (terminal: Address | undefined): Address => {
		if (terminal) return terminal;
		if (caller) return caller;
		throw new Error(
			"Name a terminal, its address (t7) or its name: this Pi runs in no Herdr Core terminal to default to.",
		);
	};
	const requireCaller = (): Address => {
		if (caller) return caller;
		throw new Error("This Pi runs in no Herdr Core terminal, so it has no children to wait for: name a terminal.");
	};
	/** Removes a killed terminal's record; a live one has none to remove yet, as a kept one waits for its new shell. */
	const remove = async (terminal: Terminal, signal: AbortSignal | undefined): Promise<string> => {
		if (terminal.state !== "finished") return "not removed: still live";
		await core.call("terminal.rm", sent({ terminal: terminal.address, caller }), signal);
		return "removed";
	};

	/** The terminal an address names, as `by` asks for it; undefined when the core keeps no record of it. */
	const record = async (
		address: Address,
		by: Address | undefined,
		signal: AbortSignal | undefined,
	): Promise<Terminal | undefined> => {
		try {
			return await core.call("terminal.get", sent({ terminal: address, caller: by }), signal);
		} catch (error) {
			if (error instanceof CoreError && error.kind === "not_found") return undefined;
			throw error;
		}
	};

	/** The caller's terminal, and the tab of Herdr's window it is in: its own, or the one up its chain of parents that the window shows. */
	const placeable = async (
		signal: AbortSignal | undefined,
	): Promise<{ own: Terminal; beside?: { labels: Record<string, string> } }> => {
		if (!caller) {
			throw new Error("This Pi runs in no Herdr Core terminal, so Herdr's window has no tab to place it in.");
		}
		const own = await record(caller, caller, signal);
		if (!own) {
			throw new Error(`Herdr Core has no record of this Pi's terminal ${caller}, so there is no tab to place it in.`);
		}
		let current: Terminal | undefined = own;
		for (let hops = 0; current && !shownIn(current) && hops < ADOPTION_HOPS; hops++) {
			current = current.parent ? await record(current.parent, caller, signal) : undefined;
		}
		const labels = current ? shownIn(current) : undefined;
		return { own, beside: labels ? { labels } : undefined };
	};

	/** How the program reaches the screen as asked, decided before anything starts: what it needs is in hand by the time it answers. */
	const placementOf = async (spec: RunSpec, signal: AbortSignal | undefined): Promise<Placement | undefined> => {
		if (!spec.place) return undefined;
		if (spec.outliveParent === false) {
			throw new Error(
				"A placed program is on screen for the person to use, not a child working for this Pi: it outlives this Pi, so outliveParent false does not go with place.",
			);
		}
		if (spec.labels?.[SPACE] || spec.labels?.[TAB]) {
			throw new Error(
				"place chooses the herdr.space and herdr.tab labels for Herdr's window: pass place, or those labels, not both.",
			);
		}
		const { own, beside } = await placeable(signal);
		if (!beside) {
			throw new Error(
				"This Pi's terminal is in no tab of Herdr's window, so there is none to place it in: start Pi in a tab of the window, or leave place unset: it stays a child of this Pi, shown under it.",
			);
		}
		const newTab = spec.place === "tab";
		return {
			labels: { ...beside.labels, [TAB]: newTab ? freshTabId() : beside.labels[TAB] },
			newTab,
			cwd: folderOf(own),
		};
	};

	return {
		async list(options = {}, signal) {
			const all = options.all === true;
			const result = await core.call("terminal.list", { all }, signal);
			const lines = [
				heading(result.terminals.length, all),
				...result.terminals.map((terminal) => `- ${summary(terminal, now())}`),
				all ? undefined : hiddenFinished(result.hidden_finished),
				machineLine(result.machines),
			];
			return { text: lines.filter(present).join("\n"), result };
		},

		async get(terminal, signal) {
			const result = await core.call("terminal.get", sent({ terminal: target(terminal), caller }), signal);
			return { text: detail(result, now()), result };
		},

		async read(terminal, lines, signal) {
			const result = await core.call("terminal.read", sent({ terminal: target(terminal), caller, lines }), signal);
			const note = result.complete ? "" : `[incomplete: ${lack(result.why)}]\n`;
			return { text: note + result.text, result };
		},

		async run(spec, signal) {
			if (spec.argv?.length && spec.line) {
				throw new Error("Start a program with either argv or a shell line, not both.");
			}
			const placement = await placementOf(spec, signal);
			const result = await core.call("terminal.run", runParams(spec, caller, placement), signal);
			const shown = placement ? placed(placement) : undefined;
			return { text: runReport(result, spec, now(), shown), result };
		},

		async send(terminal, text, options = {}, signal) {
			const params = sent({
				terminal,
				text,
				caller,
				force: options.force,
				if: options.onlyIf,
				wait: options.wait,
				timeout: options.timeout,
			});
			const result = await core.call("terminal.send", params, signal);
			return { text: sendReport(result, terminal, options), result };
		},

		async wait(target, options = {}, signal) {
			// With `children`, whose children: the caller's own.
			const children = "children" in target ? target.children : undefined;
			const terminal = "children" in target ? requireCaller() : target.terminal;
			const params = sent({ terminal, children, output: options.output, timeout: options.timeout, caller });
			const result = await core.call("terminal.wait", params, signal);
			const context: WaitContext = { output: options.output, timeout: options.timeout, children };
			return { text: outcome(result, context), result };
		},

		async kill(terminal, options = {}, signal) {
			// Never the terminal Pi runs in, whichever way it is named: ending it would end this Pi. Asked for as no one, so the core counts no news as seen.
			if (caller) {
				const named = await record(terminal, undefined, signal);
				if (named?.address === caller) {
					throw new Error(`${terminal} is the terminal this Pi runs in: ending it would end this Pi.`);
				}
			}
			const result = await core.call("terminal.kill", sent({ terminal, caller }), signal);
			const removal = options.remove ? ` · ${await remove(result, signal)}` : "";
			return { text: `${summary(result, now())}${removal}`, result };
		},

		async docGet(name, options = {}, signal) {
			const result = await core.call("doc.get", sent({ name, on: options.on }), signal);
			return { text: docGetReport(name, result, options.on), result };
		},

		async docSet(name, value, version, options = {}, signal) {
			const result = await core.call("doc.set", sent({ name, value, version, on: options.on }), signal);
			return { text: docSetReport(name, value, result, options.on), result };
		},
	};
}
