// Verify the built export and Pi's real manifest-based extension discovery without a Herdr Core.
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import herdrExtension, * as entry from "../dist/index.js";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const toolNames = [
	"herdr",
	"herdr_doc_get",
	"herdr_doc_set",
	"herdr_get",
	"herdr_kill",
	"herdr_list",
	"herdr_read",
	"herdr_run",
	"herdr_send",
	"herdr_wait",
];

const eventNames = ["before_agent_start", "session_shutdown", "session_start", "turn_end"];

test("the built ESM export registers the tools, the command, and the hooks", () => {
	// The factory is exported beside the default that binds production.
	assert.equal(typeof entry.createExtension, "function");
	const tools = [];
	const commands = [];
	const events = [];
	herdrExtension({
		registerTool: (tool) => tools.push(tool.name),
		registerCommand: (name) => commands.push(name),
		on: (name) => events.push(name),
	});
	assert.deepEqual(tools.sort(), toolNames);
	assert.deepEqual(commands, ["herdr"]);
	assert.deepEqual(events.sort(), eventNames);
});

test("Pi discovers and loads the source manifest and the compiled entry", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "pi-herdr-package-"));
	try {
		const manifest = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
		assert.equal(manifest.name, "@thecookiezen/pi-herdr");
		assert.equal(manifest.license, "MIT");
		assert.deepEqual(manifest.pi.extensions, ["./src/index.ts"]);
		// Pi supplies its own packages to extensions: a physical copy would shadow them.
		assert.equal(manifest.dependencies, undefined);
		assert.equal(manifest.peerDependencies["@earendil-works/pi-coding-agent"], "*");
		assert.equal(manifest.peerDependencies.typebox, "*");
		await access(path.join(packageRoot, manifest.main));
		await access(path.join(packageRoot, manifest.types));
		for (const entryPath of [packageRoot, path.join(packageRoot, manifest.main)]) {
			const loaded = await discoverAndLoadExtensions([entryPath], root, path.join(root, "agent"));
			assert.deepEqual(loaded.errors, []);
			assert.equal(loaded.extensions.length, 1);
			const extension = loaded.extensions[0];
			assert.deepEqual([...extension.tools.keys()].sort(), toolNames);
			assert.deepEqual([...extension.commands.keys()], ["herdr"]);
			assert.deepEqual([...extension.handlers.keys()].sort(), eventNames);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
