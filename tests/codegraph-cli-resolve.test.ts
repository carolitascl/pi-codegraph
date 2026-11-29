import assert from "node:assert/strict";
import test from "node:test";
import { clearCodegraphResolveCache, resolveCodegraphEntry, resolveCodegraphShimState, shouldSkipUncEntry, type ResolveCodegraphIo } from "../src/lib/codegraph-cli-resolve.ts";

/** A backslash without a backslash literal: keeps this file clear of escape-transport mangling. */
const BS = String.fromCharCode(92);

/** One npm global bin directory and the files an npm install of codegraph leaves in it. */
const BIN = ["C:", "npm-bin"].join(BS);
const NODE_EXE = [BIN, "node.exe"].join(BS);
const SCRIPT_REL = ["node_modules", "@colbymchenry", "codegraph", "dist", "cli.js"].join(BS);
const SCRIPT = [BIN, SCRIPT_REL].join(BS);

/** The unreachable UNC PATH entry from finding F5: never in the file table, so only the
 * win32 UNC skip stands between it and an existsSync probe that would block on SMB name
 * resolution. */
const UNC_ENTRY = [BS, BS, "offline-bench-share", "bin"].join(BS);

/** One npm cmd-shim's text. `tail` is the final invocation line: the modern cmd-shim ships the
 * `endLocal & goto #_undefined_#` form (npm 9+), older npm the plain line — both invoke
 * `%_prog%` with one quoted `%dp0%`-anchored script and forward `%*`. */
/** The stock npm selection block: node.exe beside the shim in the IF branch, the bare node
 * otherwise. A shim that trades those two assignments selects a different executable behind
 * the same invocation line, which is what the swapped-selection test below pins. */
const stockSelection = (): readonly string[] => [
		'IF EXIST "%dp0%' + BS + 'node.exe" (',
		'  SET "_prog=%dp0%' + BS + 'node.exe"',
		") ELSE (",
		'  SET "_prog=node"',
		"  SET PATHEXT=%PATHEXT:;.JS;=;%",
		")",
];

function npmCmdShim(scriptRel: string, tail: (rel: string) => string, selection: readonly string[] = stockSelection()): string {
	return [
		"@ECHO off",
		"GOTO start",
		":find_dp0",
		"SET dp0=%~dp0",
		"EXIT /b",
		":start",
		"SETLOCAL",
		"CALL :find_dp0",
		"",
		...selection,
		"",
		tail(scriptRel),
	].join("\n");
}

const modernTail = (rel: string): string =>
	'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% | "%_prog%"  "%dp0%' + BS + rel + '" %*';
const plainTail = (rel: string): string => '"%_prog%"  "%dp0%' + BS + rel + '" %*';

/** An in-memory world: the platform, the architecture, PATH, a file table, and the symbolic
 * links between them (a macOS launcher is a link to its package's shim). A null text means the
 * file exists but cannot be read. Every resolution starts from a cleared cache (the process-
 * lifetime memo is shared state under test, not a per-test fixture). */
function fakeWorld(input: { platform?: NodeJS.Platform; arch?: string; path?: string; files: Array<[string, string | null]>; links?: Array<[string, string]> }): {
	io: ResolveCodegraphIo;
	probes: { path: number; exists: string[]; realpaths: string[] };
} {
	const table = new Map(input.files);
	const links = new Map(input.links ?? []);
	const probes = { path: 0, exists: [] as string[], realpaths: [] as string[] };
	const io: ResolveCodegraphIo = {
		platform: () => input.platform ?? "win32",
		arch: () => input.arch ?? "arm64",
		pathEnv: () => {
			probes.path += 1;
			return input.path ?? "";
		},
		exists: (path) => {
			probes.exists.push(path);
			return table.has(path) || links.has(path);
		},
		read: (path) => {
			const text = table.get(path);
			if (typeof text !== "string") throw new Error(`unreadable fixture: ${path}`);
			return text;
		},
		realpath: (path) => {
			probes.realpaths.push(path);
			const target = links.get(path);
			// A link answers its target and any other existing file is its own real path, as
			// realpathSync.native would answer; nothing else resolves.
			if (target !== undefined) return target;
			if (table.has(path)) return path;
			throw new Error("unresolvable fixture: " + path);
		},
	};
	return { io, probes };
}

test("resolveCodegraphEntry: a modern npm cmd-shim resolves to node.exe beside it and the entrypoint", () => {
	clearCodegraphResolveCache();
	const { io } = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(io), { node: NODE_EXE, script: SCRIPT });
});

test("resolveCodegraphEntry: the older npm cmd-shim shape resolves identically", () => {
	clearCodegraphResolveCache();
	const { io } = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, plainTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(io), { node: NODE_EXE, script: SCRIPT });
});

test("resolveCodegraphEntry: a shim without node.exe beside it resolves the bare node", () => {
	clearCodegraphResolveCache();
	const { io } = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(io), { node: "node", script: SCRIPT });
});

test("resolveCodegraphEntry: off win32 nothing is resolved and PATH is never read", () => {
	clearCodegraphResolveCache();
	const { io, probes } = fakeWorld({ platform: "linux", path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
	] });
	assert.equal(resolveCodegraphEntry(io), null, "the resolver is a win32-only consultation");
	assert.equal(probes.path, 0, "the platform gate returns before PATH is touched");
	assert.deepEqual(probes.exists, [], "no file is probed off win32");
});

test("resolveCodegraphEntry: the first codegraph.cmd on PATH wins and later entries are never probed", () => {
	clearCodegraphResolveCache();
	const laterBin = ["C:", "other-bin"].join(BS);
	const laterScript = [laterBin, SCRIPT_REL].join(BS);
	const { io, probes } = fakeWorld({ path: [BIN, laterBin].join(";"), files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
		[[laterBin, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, plainTail)],
		[[laterBin, "node.exe"].join(BS), ""],
		[laterScript, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(io), { node: NODE_EXE, script: SCRIPT }, "PATH order decides, exactly like cmd.exe");
	const shimProbes = probes.exists.filter((probe) => probe.endsWith("codegraph.cmd"));
	assert.deepEqual(shimProbes, [[BIN, "codegraph.cmd"].join(BS)], "the scan stops at the first shim cmd.exe would run");
});

test("resolveCodegraphEntry: an unprovable first shim fails closed even when a later entry is good", () => {
	clearCodegraphResolveCache();
	const goodBin = ["C:", "good-bin"].join(BS);
	const goodScript = [goodBin, SCRIPT_REL].join(BS);
	const { io } = fakeWorld({ path: [BIN, goodBin].join(";"), files: [
		[[BIN, "codegraph.cmd"].join(BS), "not a shim at all"],
		[[goodBin, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[goodScript, "cli"],
	] });
	assert.equal(resolveCodegraphEntry(io), null, "the resolver never diverges from the shim cmd.exe itself would run");
});

test("resolveCodegraphEntry: quoted and empty PATH entries behave like cmd.exe", () => {
	clearCodegraphResolveCache();
	const quotedBin = ["C:", "Program Files", "nodejs"].join(BS);
	const quotedScript = [quotedBin, SCRIPT_REL].join(BS);
	const path = ["", '"' + quotedBin + '"', "", BIN + BS, ""].join(";");
	const { io } = fakeWorld({ path, files: [
		[[quotedBin, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[quotedScript, "cli"],
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(io), { node: "node", script: quotedScript }, "quotes are stripped, empty entries skipped, trailing separators tolerated");
});

test("resolveCodegraphEntry: no codegraph.cmd anywhere on PATH is null", () => {
	clearCodegraphResolveCache();
	const { io } = fakeWorld({ path: [["C:", "a"].join(BS), ["C:", "b"].join(BS)].join(";"), files: [] });
	assert.equal(resolveCodegraphEntry(io), null);
});

/** Pins process.platform for the test's lifetime: the network-entry skip reads it directly. */
function withProcessPlatform(t: test.TestContext, platform: NodeJS.Platform): void {
	const previous = process.platform;
	Object.defineProperty(process, "platform", { configurable: true, value: platform });
	t.after(() => Object.defineProperty(process, "platform", { configurable: true, value: previous }));
}

test("resolveCodegraphEntry: a network PATH entry is never probed — a valid shim behind it loses to the first local one", (t) => {
	withProcessPlatform(t, "win32");
	clearCodegraphResolveCache();
	const share = BS + BS + "host" + BS + "share";
	const { io, probes } = fakeWorld({ path: [share, '"' + share + '"', "//host/share", BIN].join(";"), files: [
		[[share, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[[share, SCRIPT_REL].join(BS), "cli"],
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(io), { node: NODE_EXE, script: SCRIPT }, "the scan steps over every network spelling — UNC, quoted UNC, forward-slash UNC — and stops at the first local shim");
	assert.deepEqual(probes.exists, [[BIN, "codegraph.cmd"].join(BS), [BIN, "codegraph.exe"].join(BS), SCRIPT, NODE_EXE], "no path under a network entry is ever probed: a dead share has nothing to stall");
});

test("resolveCodegraphEntry: a drive letter — mapped or not — and a relative entry carrying a backslash are still probed", (t) => {
	withProcessPlatform(t, "win32");
	clearCodegraphResolveCache();
	const mapped = ["Z:", "mapped"].join(BS);
	const relative = ["relative", "bin"].join(BS);
	const { io, probes } = fakeWorld({ path: [mapped, relative].join(";"), files: [] });
	assert.equal(resolveCodegraphEntry(io), null);
	assert.deepEqual(probes.exists, [[mapped, "codegraph.cmd"].join(BS), [relative, "codegraph.cmd"].join(BS)], "only a network spelling is skipped: drive letters and relative entries are probed exactly as before");
});

test("resolveCodegraphShimState: a proven shim carries its entry", () => {
	clearCodegraphResolveCache();
	const { io } = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphShimState(io), { status: "entry", entry: { node: NODE_EXE, script: SCRIPT } });
	clearCodegraphResolveCache();
});

test("resolveCodegraphShimState: an unprovable first shim is rejected, not a miss", () => {
	clearCodegraphResolveCache();
	const { io } = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), "rem not an npm cmd-shim"],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphShimState(io), { status: "rejected" }, "the first shim exists; its invocation is simply unprovable");
	assert.equal(resolveCodegraphEntry(io), null, "the entry projection keeps failing closed on a rejected shim");
	clearCodegraphResolveCache();
	const unreadable = fakeWorld({ path: BIN, files: [[[BIN, "codegraph.cmd"].join(BS), null]] });
	assert.deepEqual(resolveCodegraphShimState(unreadable.io), { status: "rejected" }, "a shim that cannot be read is rejected too");
	clearCodegraphResolveCache();
});

test("resolveCodegraphShimState: no codegraph.cmd on PATH — and off win32 — is a miss", () => {
	clearCodegraphResolveCache();
	const empty = fakeWorld({ path: [["C:", "a"].join(BS), ["C:", "b"].join(BS)].join(";"), files: [] });
	assert.deepEqual(resolveCodegraphShimState(empty.io), { status: "miss" });
	clearCodegraphResolveCache();
	const posix = fakeWorld({ platform: "linux", path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphShimState(posix.io), { status: "miss" }, "off win32 there is no shim to reject");
	clearCodegraphResolveCache();
});

test("resolveCodegraphEntry: unknown shim shapes fail closed", () => {
	const cases: Array<[string, string]> = [
		["garbage text", "total noise"],
		["empty file", ""],
		["pnpm-style shim", [
			'@IF EXIST "%~dp0' + BS + 'node.exe" (',
			'  "%~dp0' + BS + 'node.exe"  "%~dp0%' + BS + SCRIPT_REL + '" %*',
			") ELSE (",
			"  node  " + '"%~dp0%' + BS + SCRIPT_REL + '"' + " %*",
			")",
		].join("\n")],
		["two dp0 spans on the invocation line", npmCmdShim(SCRIPT_REL, (rel) =>
			'"%_prog%"  "%dp0%' + BS + rel + '" "%dp0%' + BS + rel + '" %*')],
		["invocation without a dp0-anchored script", npmCmdShim(SCRIPT_REL, () =>
			'"%_prog%"  "' + ["C:", "elsewhere", "cli.js"].join(BS) + '" %*')],
		["missing dp0 mechanism", npmCmdShim(SCRIPT_REL, modernTail).replaceAll("SET dp0=%~dp0", "REM no dp0 here")],
		["missing node selection block", npmCmdShim(SCRIPT_REL, modernTail).split("\n").filter((line) => !line.includes("node.exe")).join("\n")],
		["a fixed argument after the script", npmCmdShim(SCRIPT_REL, (rel) =>
			'"%_prog%"  "%dp0%' + BS + rel + '" --profile local %*')],
		["a fixed argument before the script", npmCmdShim(SCRIPT_REL, (rel) =>
			'"%_prog%" --profile local "%dp0%' + BS + rel + '" %*')],
		["extra tokens after %*", npmCmdShim(SCRIPT_REL, (rel) =>
			'"%_prog%"  "%dp0%' + BS + rel + '" %* extra')],
	];
	for (const [name, text] of cases) {
		clearCodegraphResolveCache();
		const { io } = fakeWorld({ path: BIN, files: [
			[[BIN, "codegraph.cmd"].join(BS), text],
			[NODE_EXE, ""],
			[SCRIPT, "cli"],
		] });
		assert.equal(resolveCodegraphEntry(io), null, `${name}: an unprovable shape keeps the cmd.exe fallback`);
	}
});

test("resolveCodegraphEntry: an unreadable shim fails closed", () => {
	clearCodegraphResolveCache();
	const { io } = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), null],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
	] });
	assert.equal(resolveCodegraphEntry(io), null);
});

test("resolveCodegraphEntry: the entrypoint must exist, a missing one fails closed", () => {
	clearCodegraphResolveCache();
	const { io } = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[NODE_EXE, ""],
	] });
	assert.equal(resolveCodegraphEntry(io), null, "a shim pointing at a vanished script is unprovable");
});

test("resolveCodegraphEntry: a relative PATH directory fails closed even with a valid shim in it", () => {
	clearCodegraphResolveCache();
	const relBin = "." + BS + "tools";
	const relScript = [relBin, SCRIPT_REL].join(BS);
	const { io } = fakeWorld({ path: relBin, files: [
		[[relBin, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[relScript, "cli"],
	] });
	assert.equal(resolveCodegraphEntry(io), null, "a cwd-dependent target is not a stable process-lifetime resolution");
});

test("resolveCodegraphEntry: a %dp0%-relative .. traversal substitutes textually, unnormalized", () => {
	clearCodegraphResolveCache();
	const traversalRel = ["..", "..", "lib", "codegraph-cli.js"].join(BS);
	const traversalScript = [BIN, traversalRel].join(BS);
	const { io } = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(traversalRel, modernTail)],
		[traversalScript, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(io), { node: "node", script: traversalScript }, "the shim's own spelling reaches node, which resolves the dots");
});

test("resolveCodegraphEntry: the resolution is memoized for the process until cleared", () => {
	clearCodegraphResolveCache();
	const first = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(first.io), { node: NODE_EXE, script: SCRIPT });

	// The world changes around the shim entirely, yet the process-lifetime memo holds while
	// the installation is unchanged: the cached script still exists, so the cache hit
	// revalidates only that existence, never PATH or the shim file.
	const otherScript = [BIN, "other.js"].join(BS);
	const second = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim("other.js", plainTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
		[otherScript, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(second.io), { node: NODE_EXE, script: SCRIPT }, "a cache hit answers without re-reading PATH or the shim");

	clearCodegraphResolveCache();
	assert.deepEqual(resolveCodegraphEntry(second.io), { node: NODE_EXE, script: otherScript }, "clearing re-reads the shim");

	// Null is memoized just the same: a resolution that failed does not retry per spawn.
	clearCodegraphResolveCache();
	const empty = fakeWorld({ path: "", files: [] });
	assert.equal(resolveCodegraphEntry(empty.io), null);
	const laterGood = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[SCRIPT, "cli"],
	] });
	assert.equal(resolveCodegraphEntry(laterGood.io), null, "a failed resolution stays cached for the process");
	clearCodegraphResolveCache();
	assert.deepEqual(resolveCodegraphEntry(laterGood.io), { node: "node", script: SCRIPT });
});

test("resolveCodegraphEntry: a cached entry whose script vanished is resolved again", () => {
	clearCodegraphResolveCache();
	const first = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(first.io), { node: NODE_EXE, script: SCRIPT });

	// An update replaced the entrypoint and removed the old script: the cached entry must not
	// keep serving the vanished path (node would start, fail the module load, and the caller
	// would never fall back), so the resolution finds the updated installation instead.
	const movedScript = [BIN, "moved.js"].join(BS);
	const updated = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim("moved.js", plainTail)],
		[NODE_EXE, ""],
		[movedScript, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(updated.io), { node: NODE_EXE, script: movedScript }, "the vanished script invalidates the cached entry and resolves the updated installation");
	assert.deepEqual(resolveCodegraphEntry(updated.io), { node: NODE_EXE, script: movedScript }, "the re-resolved entry is memoized while its script exists");
});
test("resolveCodegraphEntry: a cached entry whose selected node executable vanished is resolved again", () => {
	clearCodegraphResolveCache();
	const first = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(first.io), { node: NODE_EXE, script: SCRIPT });

	// An update removed the colocated node.exe while leaving the entrypoint: serving the cached
	// entry would spawn the removed executable, while the shim itself now selects the bare node
	// from PATH, so the resolution must follow the shim selection again.
	const updated = fakeWorld({ path: BIN, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(updated.io), { node: "node", script: SCRIPT }, "the vanished node executable invalidates the cached entry and re-selects the bare node");
	assert.deepEqual(resolveCodegraphEntry(updated.io), { node: "node", script: SCRIPT }, "the re-resolved entry is memoized while its targets exist");
});

test("resolveCodegraphEntry: a rewritten Node selection fails closed behind the stock invocation", () => {
	const stock = npmCmdShim(SCRIPT_REL, modernTail);
	const customNode = 'SET "_prog=' + ["C:", "tools", "node.exe"].join(BS) + '"';
	const extraAssignment = [stock, 'SET "_prog=node"'].join("\n");
	const cases: Array<[string, string, boolean]> = [
		["a custom executable in the ELSE branch", stock.replace('SET "_prog=node"', customNode), false],
		["a custom executable in the IF branch", stock.replace('SET "_prog=%dp0%' + BS + 'node.exe"', customNode), true],
		["an unquoted bare-node assignment", stock.replace('SET "_prog=node"', "SET _prog=node"), false],
		["a second assignment after the selection block", extraAssignment, true],
	];
	for (const [name, text, nodeBesideShim] of cases) {
		clearCodegraphResolveCache();
		const files: Array<[string, string | null]> = [
			[[BIN, "codegraph.cmd"].join(BS), text],
			[SCRIPT, "cli"],
		];
		if (nodeBesideShim) files.push([NODE_EXE, ""]);
		const { io } = fakeWorld({ path: BIN, files });
		assert.equal(resolveCodegraphEntry(io), null, `${name}: an unproven Node selection keeps the cmd.exe fallback`);
	}
});

/** A shim whose two SET lines trade branches: one assignment of each shape, the stock
 * invocation and the stock guard, but the IF branch — the one that runs when node.exe sits
 * beside the shim — selects the bare node. */
const swappedSelection = (): readonly string[] => [
	'IF EXIST "%dp0%' + BS + 'node.exe" (',
	'  SET "_prog=node"',
	') ELSE (',
	'  SET "_prog=%dp0%' + BS + 'node.exe"',
	')',
];

test("resolveCodegraphShimState: a swapped Node selection behind the stock invocation stays unproven", () => {
	clearCodegraphResolveCache();
	const text = npmCmdShim(SCRIPT_REL, modernTail, swappedSelection());
	// The fixture must carry the stock guard and both stock assignment spellings as single
	// lines: only then does the rejection asserted below exercise branch validation, not the
	// guard check an embedded newline would trip first.
	assert.ok(text.includes('IF EXIST "%dp0%' + BS + 'node.exe" ('), "the stock one-line guard is intact");
	assert.ok(text.includes('SET "_prog=%dp0%' + BS + 'node.exe"'), "the beside-shim assignment is one line");
	const { io } = fakeWorld({
		path: BIN,
		files: [
			[[BIN, "codegraph.cmd"].join(BS), text],
			[NODE_EXE, ""],
			[SCRIPT, "cli"],
		],
	});
	// A proven entry would spawn the colocated executable; this shape runs the bare node and
	// must keep the cmd.exe fallback deciding.
	assert.deepEqual(resolveCodegraphShimState(io), { status: "rejected" });
});

test("resolveCodegraphShimState: the stock selection behind the same invocation stays proven", () => {
	clearCodegraphResolveCache();
	const { io } = fakeWorld({
		path: BIN,
		files: [
			[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
			[NODE_EXE, ""],
			[SCRIPT, "cli"],
		],
	});
	assert.deepEqual(resolveCodegraphShimState(io), { status: "entry", entry: { node: NODE_EXE, script: SCRIPT } });
});

test("resolveCodegraphShimState: a colocated codegraph.exe preempts the shim and is never bypassed", () => {
	clearCodegraphResolveCache();
	const { io } = fakeWorld({
		path: BIN,
		files: [
			[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
			[[BIN, "codegraph.exe"].join(BS), ""],
			[NODE_EXE, ""],
			[SCRIPT, "cli"],
		],
	});
	// A bare `codegraph` resolves codegraph.exe first under the default PATHEXT order, so the
	// .cmd is not what actually runs and must not be reported as a proven entry.
	assert.deepEqual(resolveCodegraphShimState(io), { status: "rejected" });
});

/** One macOS installation as a bare spawn meets it: a bin directory whose `codegraph` links to
 * the launcher package's npm-shim.js, and the platform bundle beside that package holding the
 * node and the entry script the bundle's own bin/codegraph execs. In memory only. */
const MAC_BIN = "/fixture/bin";
const MAC_SCOPE = "/fixture/node_modules/@colbymchenry";
const MAC_SHIM = MAC_SCOPE + "/codegraph/npm-shim.js";
const MAC_BUNDLE = MAC_SCOPE + "/codegraph-darwin-arm64";
const MAC_NODE = MAC_BUNDLE + "/node";
const MAC_SCRIPT = MAC_BUNDLE + "/lib/dist/bin/codegraph.js";
/** The flags the bundle's own bin/codegraph execs its node with, in its order. */
const MAC_NODE_ARGS = ["--liftoff-only", "--disable-warning=ExperimentalWarning", "--max-semi-space-size=16"];
const MAC_ENTRY = { node: MAC_NODE, nodeArgs: MAC_NODE_ARGS, script: MAC_SCRIPT };

/** The files of an intact installation: the shim and both bundle files. */
const macFiles = (): Array<[string, string | null]> => [[MAC_SHIM, "#!/usr/bin/env node"], [MAC_NODE, ""], [MAC_SCRIPT, "cli"]];
/** The launcher on PATH: a link to the package's shim, the way a global install leaves it. */
const MAC_LAUNCHER: Array<[string, string]> = [[MAC_BIN + "/codegraph", MAC_SHIM]];

test("resolveCodegraphShimState: on darwin the npm-shim launcher resolves to the platform bundle's node and entry script", () => {
	clearCodegraphResolveCache();
	const { io, probes } = fakeWorld({ platform: "darwin", path: "/usr/bin:" + MAC_BIN, files: macFiles(), links: MAC_LAUNCHER });
	assert.deepEqual(resolveCodegraphShimState(io), { status: "entry", entry: MAC_ENTRY }, "the bundle's node, the launcher's leading flags in its order, and the entry script");
	assert.deepEqual(probes.realpaths, [MAC_BIN + "/codegraph"], "the launcher's real path — not its PATH spelling — names the package");
	assert.deepEqual(probes.exists, ["/usr/bin/codegraph", MAC_BIN + "/codegraph", MAC_NODE, MAC_SCRIPT], "the scan passes the launcher-less entry, then asks for both bundle files");
	clearCodegraphResolveCache();

	// The bundle is the one named after the running architecture, exactly as the shim computes it.
	const x64 = MAC_SCOPE + "/codegraph-darwin-x64";
	const x64Files: Array<[string, string | null]> = [[MAC_SHIM, "shim"], [x64 + "/node", ""], [x64 + "/lib/dist/bin/codegraph.js", "cli"]];
	const intel = fakeWorld({ platform: "darwin", arch: "x64", path: MAC_BIN, files: x64Files, links: MAC_LAUNCHER });
	assert.deepEqual(resolveCodegraphEntry(intel.io), { node: x64 + "/node", nodeArgs: MAC_NODE_ARGS, script: x64 + "/lib/dist/bin/codegraph.js" });
	clearCodegraphResolveCache();
});

/** A pnpm global installation as a bare spawn meets it: pnpm's bin directory holds `codegraph`
 * as pnpm's own cmd-shim — a regular POSIX sh file whose trailing `# cmd-shim-target=` marker
 * names the launcher package's npm-shim.js in pnpm's global store — with the platform bundle
 * beside that package exactly as in any npm layout. In memory only. */
const PNPM_BIN = "/fixture/pnpm-bin";
const PNPM_SCOPE = "/fixture/pnpm-global/v11/77/node_modules/@colbymchenry";
const PNPM_SHIM = PNPM_SCOPE + "/codegraph/npm-shim.js";
const PNPM_BUNDLE = PNPM_SCOPE + "/codegraph-darwin-arm64";
const PNPM_NODE = PNPM_BUNDLE + "/node";
const PNPM_SCRIPT = PNPM_BUNDLE + "/lib/dist/bin/codegraph.js";
const PNPM_ENTRY = { node: PNPM_NODE, nodeArgs: MAC_NODE_ARGS, script: PNPM_SCRIPT };
/** pnpm's cmd-shim text: the shape the resolver meets, with its embedded target marker. */
const pnpmShimText = (target: string): string => [
	"#!/bin/sh",
	"exec node $basedir/../global/v11/77/node_modules/@colbymchenry/codegraph/npm-shim.js $@",
	`# cmd-shim-target=${target}`,
].join("\n");
const pnpmFiles = (shimText: string): Array<[string, string | null]> => [
	[PNPM_BIN + "/codegraph", shimText],
	[PNPM_SHIM, "#!/usr/bin/env node"],
	[PNPM_NODE, ""],
	[PNPM_SCRIPT, "cli"],
];

test("resolveCodegraphShimState: on darwin pnpm's cmd-shim resolves through its embedded cmd-shim-target to the bundle entry", () => {
	clearCodegraphResolveCache();
	// The intact pnpm install first on PATH: the regular-file launcher is read for its marker,
	// whose target is resolved and validated exactly like a symlinked npm-shim.
	const { io, probes } = fakeWorld({ platform: "darwin", path: "/usr/bin:" + PNPM_BIN, files: pnpmFiles(pnpmShimText(PNPM_SHIM)) });
	assert.deepEqual(resolveCodegraphShimState(io), { status: "entry", entry: PNPM_ENTRY }, "the bundle's node, the launcher's leading flags, and the entry script behind the pnpm shim");
	assert.deepEqual(probes.realpaths, [PNPM_BIN + "/codegraph", PNPM_SHIM], "the launcher resolves to itself (a regular file), then its marker's target resolves to the package");
	clearCodegraphResolveCache();
});

test("resolveCodegraphShimState: on darwin a pnpm cmd-shim that cannot be proven keeps the launcher's own spawn", () => {
	const cases: Array<[string, string]> = [
		["no cmd-shim-target marker", pnpmShimText(PNPM_SHIM).split("\n").slice(0, 2).join("\n")],
		["a marker naming a non-layout path", pnpmShimText("/fixture/somewhere/else/codegraph.js")],
		["a marker naming a missing path", pnpmShimText(PNPM_SCOPE + "/codegraph/vanished.js")],
	];
	for (const [name, shimText] of cases) {
		clearCodegraphResolveCache();
		const { io } = fakeWorld({ platform: "darwin", path: PNPM_BIN, files: pnpmFiles(shimText) });
		assert.deepEqual(resolveCodegraphShimState(io), { status: "miss" }, name + ": an unproven pnpm shim keeps the launcher spawn");
	}
	clearCodegraphResolveCache();
	// An unreadable launcher is a miss too, exactly like an unresolvable symlink.
	clearCodegraphResolveCache();
	const unreadable = fakeWorld({ platform: "darwin", path: PNPM_BIN, files: [[PNPM_BIN + "/codegraph", null], ...pnpmFiles(pnpmShimText(PNPM_SHIM)).slice(1)] });
	assert.deepEqual(resolveCodegraphShimState(unreadable.io), { status: "miss" }, "a launcher that cannot be read keeps its own spawn");
	clearCodegraphResolveCache();
	// A bundle piece missing behind a proven marker is a miss, exactly like the symlinked layout.
	clearCodegraphResolveCache();
	const noNode = fakeWorld({ platform: "darwin", path: PNPM_BIN, files: pnpmFiles(pnpmShimText(PNPM_SHIM)).filter(([p]) => p !== PNPM_NODE) });
	assert.deepEqual(resolveCodegraphShimState(noNode.io), { status: "miss" }, "the pnpm store's missing bundle node keeps the launcher spawn");
	clearCodegraphResolveCache();
});

test("resolveCodegraphShimState: on darwin a pnpm cmd-shim whose marker names an existing non-layout file is a miss", () => {
	clearCodegraphResolveCache();
	const other = "/fixture/pnpm-global/v11/77/node_modules/@other/codegraph.js";
	const { io, probes } = fakeWorld({ platform: "darwin", path: PNPM_BIN, files: [...pnpmFiles(pnpmShimText(other)), [other, "cli"]] });
	assert.deepEqual(resolveCodegraphShimState(io), { status: "miss" }, "a marker target outside the package layout keeps the launcher spawn");
	assert.deepEqual(probes.realpaths, [PNPM_BIN + "/codegraph", other], "the target resolves and is rejected by the layout check, not by an unresolvable path");
	clearCodegraphResolveCache();
});

test("resolveCodegraphShimState: on darwin a missing piece of the platform bundle is a miss", () => {
	const cases: Array<[string, Array<[string, string | null]>]> = [
		["the bundle's node is absent", [[MAC_SHIM, "shim"], [MAC_SCRIPT, "cli"]]],
		["the entry script is absent", [[MAC_SHIM, "shim"], [MAC_NODE, ""]]],
	];
	for (const [name, files] of cases) {
		clearCodegraphResolveCache();
		const { io } = fakeWorld({ platform: "darwin", path: MAC_BIN, files, links: MAC_LAUNCHER });
		assert.deepEqual(resolveCodegraphShimState(io), { status: "miss" }, name + ": only the launcher can fetch and start what is missing, so the launcher keeps the spawn");
	}
	clearCodegraphResolveCache();
});

test("resolveCodegraphShimState: on darwin any launcher but the package's npm-shim.js is a miss, and the first PATH hit decides", () => {
	const laterBin = "/fixture/other-bin";
	const cases: Array<[string, string, Array<[string, string]>]> = [
		["a plain script named codegraph", MAC_BIN + "/codegraph", []],
		["a link straight to a bundle's own bin/codegraph", MAC_BUNDLE + "/bin/codegraph", [[MAC_BIN + "/codegraph", MAC_BUNDLE + "/bin/codegraph"]]],
		["a link to another script of the package", MAC_SCOPE + "/codegraph/cli.js", [[MAC_BIN + "/codegraph", MAC_SCOPE + "/codegraph/cli.js"]]],
	];
	for (const [name, real, links] of cases) {
		clearCodegraphResolveCache();
		// An intact installation sits later on PATH: the spawn runs the FIRST launcher, so the
		// resolution must not borrow the later shim's entry.
		const { io, probes } = fakeWorld({ platform: "darwin", path: MAC_BIN + ":" + laterBin, files: [...macFiles(), [real, ""]], links: [...links, [laterBin + "/codegraph", MAC_SHIM]] });
		assert.deepEqual(resolveCodegraphShimState(io), { status: "miss" }, name + ": an unrecognized launcher keeps its own spawn");
		assert.equal(probes.realpaths.includes(laterBin + "/codegraph"), false, name + ": the scan stops at the first launcher on PATH");
	}
	clearCodegraphResolveCache();
});

test("resolveCodegraphShimState: on darwin a PATH without a launcher is a miss, memoized like every other answer", () => {
	clearCodegraphResolveCache();
	const { io, probes } = fakeWorld({ platform: "darwin", path: "/usr/bin:/fixture/empty-bin", files: macFiles(), links: MAC_LAUNCHER });
	assert.deepEqual(resolveCodegraphShimState(io), { status: "miss" });
	assert.deepEqual(resolveCodegraphShimState(io), { status: "miss" });
	assert.equal(probes.path, 1, "a miss is memoized for the process: PATH is read once");
	assert.deepEqual(probes.realpaths, [], "nothing was resolved");
	clearCodegraphResolveCache();
});

test("resolveCodegraphShimState: on darwin a memoized entry whose node or script vanished re-resolves to a miss that then stays memoized", () => {
	clearCodegraphResolveCache();
	let files = new Set(macFiles().map(([path]) => path));
	const links = new Map(MAC_LAUNCHER);
	const io: ResolveCodegraphIo = {
		platform: () => "darwin",
		arch: () => "arm64",
		pathEnv: () => "/usr/bin:" + MAC_BIN,
		exists: (path) => files.has(path) || links.has(path),
		read: () => "",
		realpath: (path) => {
			const target = links.get(path);
			if (target !== undefined) return target;
			if (files.has(path)) return path;
			throw new Error("unresolvable fixture: " + path);
		},
	};
	assert.deepEqual(resolveCodegraphShimState(io), { status: "entry", entry: MAC_ENTRY });
	files = new Set([MAC_SHIM, MAC_SCRIPT]);
	assert.deepEqual(resolveCodegraphShimState(io), { status: "miss" }, "a vanished bundle node is never served: the launcher keeps the spawn and can self-heal");
	files = new Set(macFiles().map(([path]) => path));
	assert.deepEqual(resolveCodegraphShimState(io), { status: "miss" }, "the miss stays memoized for the process, as on win32");
	clearCodegraphResolveCache();
});

test("resolveCodegraphEntry: an unreachable UNC PATH entry is never probed and later entries still resolve", () => {
	clearCodegraphResolveCache();
	// Finding F5: a leading unreachable UNC entry made the process's first resolution block
	// ~1.5 s inside existsSync on SMB name resolution before the scan ever reached a local
	// entry. The win32 scan must skip UNC entries before any probe, without touching how
	// non-UNC entries are scanned.
	const path = [UNC_ENTRY, '"' + UNC_ENTRY + '"', BIN].join(";");
	const { io, probes } = fakeWorld({ path, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(io), { node: NODE_EXE, script: SCRIPT }, "the UNC entries are skipped, so the later local installation still resolves");
	assert.ok(probes.exists.every((probe) => !probe.startsWith(UNC_ENTRY)), "the UNC entry — quoted or bare — is never passed to existsSync");
	const shimProbes = probes.exists.filter((probe) => probe.endsWith("codegraph.cmd"));
	assert.deepEqual(shimProbes, [[BIN, "codegraph.cmd"].join(BS)], "the scan probes the first non-UNC shim and stops there");
	// The skip is win32-only: with the platform simulated non-win32 the UNC entry is NOT
	// filtered — the resolution still returns before PATH is ever read, exactly as it
	// always has off win32. The win32 gate on the skip itself is pinned by
	// shouldSkipUncEntry's unit test.
	clearCodegraphResolveCache();
	const posix = fakeWorld({ platform: "linux", path, files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphShimState(posix.io), { status: "miss" }, "off win32 nothing is resolved, UNC entry or not");
	assert.equal(posix.probes.path, 0, "PATH is never read off win32");
	assert.deepEqual(posix.probes.exists, [], "nothing is probed off win32, so the UNC entry is not filtered there");
	clearCodegraphResolveCache();
});

test("resolveCodegraphEntry: a missing non-UNC entry is still probed and PATH order is preserved", () => {
	clearCodegraphResolveCache();
	// The UNC skip must not reorder, truncate, or otherwise alter how non-UNC entries are
	// scanned: a local entry whose shim is absent is still probed exactly as before, and
	// the scan keeps walking PATH in order to the first shim cmd.exe would run.
	const missingBin = ["C:", "missing-bin"].join(BS);
	const { io, probes } = fakeWorld({ path: [missingBin, BIN].join(";"), files: [
		[[BIN, "codegraph.cmd"].join(BS), npmCmdShim(SCRIPT_REL, modernTail)],
		[NODE_EXE, ""],
		[SCRIPT, "cli"],
	] });
	assert.deepEqual(resolveCodegraphEntry(io), { node: NODE_EXE, script: SCRIPT }, "a missing non-UNC entry is skipped by existsSync alone, exactly as before");
	const shimProbes = probes.exists.filter((probe) => probe.endsWith("codegraph.cmd"));
	assert.deepEqual(shimProbes, [[missingBin, "codegraph.cmd"].join(BS), [BIN, "codegraph.cmd"].join(BS)], "every non-UNC entry is still visited, in PATH order");
	clearCodegraphResolveCache();
});

test("shouldSkipUncEntry: the PATH scan's UNC skip is a win32-only gate", () => {
	// The predicate is the only seam where a non-win32 platform can reach the skip decision:
	// the resolver's own platform gate returns before PATH is ever read off win32, so the
	// non-win32 platform simulation for the gate lives here, on the predicate itself.
	assert.equal(shouldSkipUncEntry(UNC_ENTRY, "win32"), true, "win32: a UNC entry is skipped before any probe");
	assert.equal(shouldSkipUncEntry(UNC_ENTRY, "linux"), false, "non-win32: the UNC entry is not filtered");
	assert.equal(shouldSkipUncEntry(UNC_ENTRY, "darwin"), false, "non-win32: the UNC entry is not filtered");
	assert.equal(shouldSkipUncEntry(BIN, "win32"), false, "a drive-anchored entry is never filtered");
	assert.equal(shouldSkipUncEntry("." + BS + "tools", "win32"), false, "a relative entry is never filtered");
});

