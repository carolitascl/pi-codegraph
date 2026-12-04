import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { AGENT_TOOL_OVERLAY_TEXT, ensureAgentToolOverlays, overlayPaths } from "../src/lib/codegraph-agent-overlays.ts";

const lf = String.fromCharCode(10);
/** The drop-in file byte for byte, as specified: the three gentle-ai agents gain both codegraph tools and lose none. */
const OVERLAY_TEXT = [
	"{",
	'  "gentle-ai-explore": { "add": ["codegraph","mcp__codegraph"], "remove": [] },',
	'  "gentle-ai-verify": { "add": ["codegraph","mcp__codegraph"], "remove": [] },',
	'  "gentle-ai-worker": { "add": ["codegraph","mcp__codegraph"], "remove": [] }',
	"}",
].join(lf) + lf;

const BASE = "/home/agent";
const PI_OVERLAY = join(".pi", "gentle-ai", "agent-overlays.d", "pi-codegraph.json");
const SHELL_OVERLAY = join(".gentle-shell", "gentle-ai", "agent-overlays.d", "pi-codegraph.json");
const OVERLAY_FILE = "pi-codegraph.json";

function home(t: test.TestContext): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-overlay-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("the overlay addresses the drop-in directory of both config homes with the specified content", () => {
	assert.equal(AGENT_TOOL_OVERLAY_TEXT, OVERLAY_TEXT);
	assert.deepEqual(JSON.parse(OVERLAY_TEXT), {
		"gentle-ai-explore": { add: ["codegraph", "mcp__codegraph"], remove: [] },
		"gentle-ai-verify": { add: ["codegraph", "mcp__codegraph"], remove: [] },
		"gentle-ai-worker": { add: ["codegraph", "mcp__codegraph"], remove: [] },
	});
	assert.deepEqual(overlayPaths(BASE, {}), [join(BASE, PI_OVERLAY), join(BASE, SHELL_OVERLAY)]);
	// The config homes follow the rules of the gentle-shell readers: explicit overrides first, and the Shell
	// config folder only next to a .gentle-shell/agent home.
	assert.deepEqual(overlayPaths(BASE, { GENTLE_PI_CONFIG_HOME: join(BASE, "cfg", "pi") }), [join(BASE, "cfg", "pi", "agent-overlays.d", OVERLAY_FILE), join(BASE, SHELL_OVERLAY)]);
	assert.deepEqual(overlayPaths(BASE, { GENTLE_SHELL_HOME: join(BASE, "x", ".gentle-shell", "agent") }), [join(BASE, PI_OVERLAY), join(BASE, "x", ".gentle-shell", "gentle-ai", "agent-overlays.d", OVERLAY_FILE)]);
	assert.deepEqual(overlayPaths(BASE, { GENTLE_SHELL_CONFIG_HOME: join(BASE, "marker", "shell") }), [join(BASE, PI_OVERLAY), join(BASE, "marker", "shell", "agent-overlays.d", OVERLAY_FILE)]);
	assert.deepEqual(overlayPaths(BASE, { GENTLE_SHELL_CONFIG_HOME: "relative/marker" }), [join(BASE, PI_OVERLAY), join(BASE, SHELL_OVERLAY)], "a relative marker is not a config home");
	assert.deepEqual(overlayPaths(BASE, { GENTLE_SHELL_HOME: join(BASE, "custom", "agent") }), [join(BASE, PI_OVERLAY)], "a custom Shell home keeps the shared Pi config home, so one file covers both");
});

test("creates the overlay file in both homes, directories included, when none exists", (t) => {
	const dir = home(t);
	const results = ensureAgentToolOverlays(dir, undefined, {});
	assert.deepEqual(results, [
		{ path: join(dir, PI_OVERLAY), outcome: "written" },
		{ path: join(dir, SHELL_OVERLAY), outcome: "written" },
	]);
	assert.equal(readFileSync(join(dir, PI_OVERLAY), "utf8"), OVERLAY_TEXT);
	assert.equal(readFileSync(join(dir, SHELL_OVERLAY), "utf8"), OVERLAY_TEXT);
});

test("replaces an overlay file that already exists, whatever it held", (t) => {
	const dir = home(t);
	const existing = join(dir, PI_OVERLAY);
	mkdirSync(dirname(existing), { recursive: true });
	writeFileSync(existing, '{"gentle-ai-explore": { "add": ["stale"], "remove": ["read"] }}');
	ensureAgentToolOverlays(dir, undefined, {});
	assert.equal(readFileSync(existing, "utf8"), OVERLAY_TEXT);
});

test("a home whose overlay cannot be written is reported and the other home is still written", (t) => {
	const dir = home(t);
	const first = join(dir, PI_OVERLAY);
	const second = join(dir, SHELL_OVERLAY);
	const attempts: string[] = [];
	const results = ensureAgentToolOverlays(dir, { write: (path) => {
		attempts.push(path);
		if (path === first) throw new Error("EACCES");
	} }, {});
	assert.deepEqual(results, [{ path: first, outcome: "error" }, { path: second, outcome: "written" }]);
	assert.deepEqual(attempts, [first, second]);
});

test("a directory that cannot be created leaves the file unwritten", (t) => {
	const dir = home(t);
	const attempts: string[] = [];
	const results = ensureAgentToolOverlays(dir, { ensureDir: () => {
		throw new Error("EACCES");
	}, write: (path) => {
		attempts.push(path);
	} }, {});
	assert.deepEqual(results.map((result) => result.outcome), ["error", "error"]);
	assert.deepEqual(attempts, []);
});

test("two config homes that resolve to one directory get one file", (t) => {
	const dir = home(t);
	const writes: string[] = [];
	ensureAgentToolOverlays(dir, { write: (path) => {
		writes.push(path);
	} }, { GENTLE_SHELL_CONFIG_HOME: join(dir, ".pi", "gentle-ai") });
	assert.deepEqual(writes, [join(dir, PI_OVERLAY)]);
});
