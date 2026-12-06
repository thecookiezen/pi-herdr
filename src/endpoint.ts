/**
 * Where Herdr Core listens, and which of its terminals Pi runs in.
 *
 * Herdr Core derives its endpoint from a session name and a runtime directory (herdr-core's paths.rs and
 * platform/unix.rs). The terminals it runs get two variables: the endpoint of the core that owns the terminal and the
 * terminal's own address (its api/run.rs); its own clients trust that address only when it belongs to the core being
 * addressed (its client.rs). Everything here is a pure function of the environment and of a few facts about the host,
 * so it is decided when the extension loads and never looked at again.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Address } from "./protocol.ts";

/** Where one Herdr Core listens: a Unix socket, or a named pipe on Windows. */
export type Endpoint = string;

/** The environment variables discovery reads: a view of `process.env`, supplied by tests. */
export type Environment = Readonly<Record<string, string | undefined>>;

export type Host = {
	platform: NodeJS.Platform;
	homedir: string;
	/** The account name, which names the pipe on Windows. */
	username?: string;
	/** The numeric user id, which owns the runtime directory on Linux. */
	uid?: number;
	exists: (directory: string) => boolean;
};

export function localHost(): Host {
	return {
		platform: process.platform,
		homedir: homedir(),
		username: process.env.USERNAME,
		uid: process.getuid?.(),
		exists: existsSync,
	};
}

function setting(env: Environment, name: string): string | undefined {
	return env[name]?.trim() || undefined;
}

export function sessionOf(env: Environment): string {
	const name = setting(env, "HC_SESSION") ?? "default";
	if (!isFolderName(name)) {
		throw new Error(`HC_SESSION ${JSON.stringify(name)} cannot be a session name: use letters, digits, - _ .`);
	}
	return name;
}

/** Whether Herdr Core can name a state folder this way: the session is the name of one. */
function isFolderName(name: string): boolean {
	const control = [...name].some((character) => {
		const code = character.codePointAt(0) ?? 0;
		return code < 32 || (code >= 127 && code <= 159);
	});
	return name !== "." && name !== ".." && !/[/\\:*?"<>|]/.test(name) && !control;
}

export function sessionEndpoint(env: Environment, host: Host): Endpoint {
	const session = sessionOf(env);
	if (host.platform === "win32") {
		const account = [...(host.username ?? "")].filter((character) => /[a-zA-Z0-9]/.test(character)).join("");
		return `\\\\.\\pipe\\herdr-core-${account}-${session}`;
	}
	return path.join(runtimeDirectory(env, host, session), `${session}.sock`);
}

function runtimeDirectory(env: Environment, host: Host, session: string): string {
	const runtime = setting(env, "XDG_RUNTIME_DIR");
	if (runtime) return path.join(runtime, "herdr-core");
	if (host.uid !== undefined && host.exists(`/run/user/${host.uid}`)) {
		return path.join("/run/user", String(host.uid), "herdr-core");
	}
	const stateHome = setting(env, "XDG_STATE_HOME") ?? path.join(host.homedir, ".local", "state");
	return path.join(stateHome, "herdr-core", session);
}

export function resolveEndpoint(env: Environment, host: Host): Endpoint {
	return setting(env, "HC_SOCKET") ?? setting(env, "HC_TERMINAL_SOCKET") ?? sessionEndpoint(env, host);
}

/**
 * The terminal Pi runs in: `HC_TERMINAL_ID`, when it belongs to the core being addressed. An address means nothing
 * to another core, so a core chosen through `HC_SOCKET` that is not the terminal's own leaves the caller unset.
 */
export function resolveCaller(env: Environment, endpoint: Endpoint): Address | undefined {
	const id = setting(env, "HC_TERMINAL_ID");
	const own = setting(env, "HC_TERMINAL_SOCKET");
	if (!id || (own && own !== endpoint)) return undefined;
	return id;
}
