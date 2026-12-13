// Terminal records as Herdr Core sends them, reduced to the fields this extension reads, and the script a core
// answers them from: a person's shell, an agent started from a template, a build that has ended. The suites that
// render or route terminals share them. Ages are relative to NOW.

import type { Address, DocGetResult, HelloResult, Terminal } from "../src/protocol.ts";
import { refusal, type Script } from "./core-fixture.ts";

export const NOW = 1_800_000_000_000;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

export const CALLER = "t3";

/** The labels Herdr's window gives the terminals of its tabs: the caller's tab here is space s1, tab b1. */
export const WINDOW_LABELS = { "herdr.space": "s1", "herdr.tab": "b1" };

/** The terminal Pi runs in: a login shell that reports no status. */
export const shell: Terminal = {
	address: "t3",
	argv: ["/bin/zsh"],
	cwd: "/home/me",
	state: "live",
	created_ms: NOW - 3 * HOUR,
	title: "zsh",
	labels: {},
	parent: null,
	template: null,
	keep: false,
	notify: false,
	reported: false,
	turn: 0,
	status: null,
	status_ms: null,
	exit_code: null,
	signal: null,
	reason: null,
	finished_ms: null,
	first_message: null,
	foreground: { pid: 4242, name: "zsh", argv: ["/bin/zsh"], cwd: "/home/me" },
};

/** An agent this Pi started from a template, working on its task. */
export const review: Terminal = {
	address: "t7",
	name: "review",
	argv: ["claude", "Review only src/x.rs. Read-only; no subagents."],
	cwd: "/home/me/repo",
	state: "live",
	created_ms: NOW - 2 * MINUTE,
	title: "review",
	labels: { role: "review" },
	parent: "t3",
	template: "reviewer",
	keep: false,
	notify: true,
	reported: true,
	turn: 3,
	status: { state: "working", title: "Review" },
	status_ms: NOW - 40 * SECOND,
	exit_code: null,
	signal: null,
	reason: null,
	finished_ms: null,
	first_message: { sent: true },
	foreground: { pid: 5100, name: "claude", argv: ["claude"], cwd: "/home/me/repo" },
};

/** A build this Pi started in the background, which has ended. */
export const build: Terminal = {
	address: "t9",
	name: "build",
	argv: ["cargo", "build", "--release"],
	cwd: "/home/me/repo",
	state: "finished",
	created_ms: NOW - 5 * MINUTE,
	finished_ms: NOW - MINUTE,
	exit_code: 0,
	signal: null,
	reason: "exited",
	title: "build",
	labels: {},
	parent: "t3",
	template: null,
	keep: false,
	notify: false,
	reported: false,
	turn: 0,
	status: null,
	status_ms: null,
	first_message: null,
	foreground: null,
};

export const hello: HelloResult = {
	core: { id: "c1", name: "default" },
	version: "0.1.23",
	generation: 1,
	features: ["automatic_input", "size_control"],
	methods: ["hello", "machine.exec", "terminal.get", "terminal.kill", "terminal.list", "terminal.wait"],
};

/** A reviewer's findings, as a child keeps them in a document and `doc.get` answers for them. */
export const findings: DocGetResult = {
	value: { branch: "main", findings: ["src/x.rs:12: borrows twice"] },
	version: 2,
};

/** The sample terminal an address names, by address or by name; a refusal as the core gives it otherwise. */
export function terminal(address: Address | undefined): Terminal | ReturnType<typeof refusal> {
	const found = [shell, review, build].find((candidate) => candidate.address === address || candidate.name === address);
	return found ?? refusal("not_found", `no terminal ${address}`, "hc ls lists the live terminals");
}

/** What a core holding the sample terminals answers, before a test overrides a method. */
export function script(overrides: Script = {}): Script {
	return {
		hello,
		"terminal.list": (params) => ({
			terminals: params.all ? [shell, review, build] : [shell, review],
			machines: [],
			hidden_finished: 2,
		}),
		"terminal.get": (params) => terminal(params.terminal as Address),
		"terminal.read": { text: "$ hc ls\nt7  review  working\n", complete: true, how: "screen" },
		"terminal.run": { ...review, turn: 1, created_ms: NOW },
		"terminal.send": { turn: 4, started: true, status: "working" },
		"terminal.wait": { terminal: "t7", ended: true, reason: "status", status: "done", turn: 4 },
		"terminal.kill": { ...build, reason: "killed", exit_code: null, signal: 15 },
		"terminal.rm": { removed: "t9" },
		// As the core answers: a name it keeps nothing under reads as version 0, and a write answers with the version it moved the document to.
		"doc.get": (params) => (params.name === "review-main" ? findings : { value: null, version: 0 }),
		"doc.set": { version: findings.version + 1 },
		"events.subscribe": (params) => ({
			channel: null,
			seq: 1,
			terminals: params.children_of ? [review, build] : [shell, review, build],
		}),
		...overrides,
	};
}
