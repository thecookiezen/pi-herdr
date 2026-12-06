// The endpoint and the caller as functions of the environment: where Herdr Core listens, by its own rules, and
// which of its terminals this Pi is, when it is one. The host is a handful of facts a test supplies; nothing is read
// from the machine running the suite.

import { describe, expect, it } from "vitest";
import {
	type Environment,
	type Host,
	resolveCaller,
	resolveEndpoint,
	sessionEndpoint,
	sessionOf,
} from "../src/endpoint.ts";

const home: Host = { platform: "linux", homedir: "/home/me", username: "me", uid: 1000, exists: () => false };
const runtime: Host = { ...home, exists: (directory) => directory === "/run/user/1000" };
const OWN = "/run/user/1000/herdr-core/default.sock";

describe("the session's endpoint", () => {
	it("is the default session's socket in the runtime directory Herdr Core uses", () => {
		expect(sessionEndpoint({ XDG_RUNTIME_DIR: "/run/user/1000" }, home)).toBe("/run/user/1000/herdr-core/default.sock");
	});

	it("is another session's socket when HC_SESSION names one", () => {
		expect(sessionEndpoint({ XDG_RUNTIME_DIR: "/run/user/1000", HC_SESSION: "scratch" }, home)).toBe(
			"/run/user/1000/herdr-core/scratch.sock",
		);
	});

	it("is under /run/user/<uid> when the runtime directory is unset and that directory exists", () => {
		expect(sessionEndpoint({}, runtime)).toBe(OWN);
	});

	it("is in the session's state directory when there is no runtime directory at all", () => {
		expect(sessionEndpoint({}, home)).toBe("/home/me/.local/state/herdr-core/default/default.sock");
		expect(sessionEndpoint({ XDG_STATE_HOME: "/state" }, home)).toBe("/state/herdr-core/default/default.sock");
	});

	it("is a named pipe on Windows, named after the account and the session", () => {
		const windows: Host = { ...home, platform: "win32", username: "Ann D.-0" };
		expect(sessionEndpoint({ HC_SESSION: "scratch" }, windows)).toBe("\\\\.\\pipe\\herdr-core-AnnD0-scratch");
	});

	it("treats a blank variable as unset", () => {
		expect(sessionEndpoint({ XDG_RUNTIME_DIR: "  ", HC_SESSION: " " }, runtime)).toBe(OWN);
	});

	it("refuses a session that cannot name a folder, as its state directory is named after it", () => {
		expect(() => sessionOf({ HC_SESSION: "a/b" })).toThrow(/cannot be a session name/);
		expect(() => sessionOf({ HC_SESSION: ".." })).toThrow(/cannot be a session name/);
		expect(() => sessionOf({ HC_SESSION: "a\u007fb" })).toThrow(/cannot be a session name/);
		expect(sessionOf({ HC_SESSION: "ok-name_1.x" })).toBe("ok-name_1.x");
	});
});

describe("the endpoint this extension addresses", () => {
	it("is the session's own outside a Herdr Core terminal", () => {
		expect(resolveEndpoint({ XDG_RUNTIME_DIR: "/run/user/1000" }, home)).toBe(OWN);
	});

	it("is the core that owns the terminal Pi runs in", () => {
		const inside: Environment = { HC_TERMINAL_SOCKET: "/elsewhere/core.sock", HC_TERMINAL_ID: "t7" };
		expect(resolveEndpoint(inside, home)).toBe("/elsewhere/core.sock");
	});

	it("lets HC_SOCKET choose another core, as Herdr Core's own clients do", () => {
		expect(resolveEndpoint({ HC_SOCKET: "/other.sock", HC_TERMINAL_SOCKET: "/elsewhere/core.sock" }, home)).toBe(
			"/other.sock",
		);
	});
});

describe("the caller", () => {
	it("is the terminal Pi runs in, when the endpoint is its own core", () => {
		expect(resolveCaller({ HC_TERMINAL_ID: "t7", HC_TERMINAL_SOCKET: OWN }, OWN)).toBe("t7");
	});

	it("is unset for a core other than the terminal's own: an address means nothing to another core", () => {
		expect(resolveCaller({ HC_TERMINAL_ID: "t7", HC_TERMINAL_SOCKET: OWN }, "/other.sock")).toBeUndefined();
	});

	it("is trusted when no owning core is named, as Herdr Core's own clients trust it", () => {
		expect(resolveCaller({ HC_TERMINAL_ID: "t7" }, OWN)).toBe("t7");
	});

	it("is unset outside a Herdr Core terminal", () => {
		expect(resolveCaller({ XDG_RUNTIME_DIR: "/run/user/1000" }, OWN)).toBeUndefined();
	});
});
