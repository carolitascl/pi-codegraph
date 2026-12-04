import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clearCodegraphResolveCache, resolveCodegraphShimState } from "../src/lib/codegraph-cli-resolve.ts";
import { MAX_REPLY_CHARS, resetDaemonRegistryMemo, type DaemonCallResult } from "../src/lib/codegraph-daemon.ts";
import { acquireInitLock, leaseHostIdentity, leaseMachineIdentity, lockPathFor } from "../src/lib/codegraph-lease.ts";
import type { EnsureExposureIo } from "../src/lib/codegraph-mcp-exposure.ts";
import { GROUP_GONE_CAP_MS, INIT_RETRY_COUNT, KILL_ESCALATE_MS, SYNC_RETRY_DELAY_MS, SYNC_TIMEOUT_MS, WARMUP_TIMEOUT_MS, maybeRewarm, type CodegraphRun, type IndexState } from "../src/lib/codegraph-readiness.ts";
import codeGraphTools, {
	armCodegraphEntryResolverForTest,
	armCodegraphExecForTest,
	armExposureEnsureForTest,
	armReadinessChecksForTest,
	armIndexStateForTest,
	armStartupDaemonSkipForTest,
	clearSearchWindow,
	createCodeGraphTool,
	codeGraphNodeScript,
	codegraphSyncFailureNotice,
	findCodeGraphNodeScriptOnPath,
	isSameDirectory,
	isWorkspaceProjectRoot,
	rebuildTargetDirForTest,
	awaitSearchSync,
	consultCodegraphForMemoryGate,
	warmNotice,
	indexStartNotice,
	reindexDeferredNotice,
	indexedNotice,
	START_NOTICE_DELAY_MS,
	SYNC_FRESH_WINDOW_MS,
	DAEMON_SKIP_MS,
	type CodeGraphRunner,
	type CodeGraphToolParameters,
	type DaemonExplore,
} from "../src/extensions/codegraph-tools.ts";

/** The host PATH as this file loaded, before any fixture replaces it: a workspace's git init
 * must keep resolving on POSIX hosts, where the win32 PATH fixtures scrub process.env.PATH
 * outright (the win32 branch appends the host PATH instead, so git resolves there unaided). */
const hostPath = process.env.PATH ?? "";

function workspace(t: test.TestContext): string {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-")));
	execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore", env: { ...process.env, PATH: hostPath, Path: hostPath } });
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	return cwd;
}

/** Lets a detached background job settle before its effects are asserted. */
function settled(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 10));
}

/** A daemon that always answers, so a test never warms or spawns anything real. */
const daemonOk: DaemonExplore = async () => ({ status: "ok", text: "daemon answer" });

/** A lazy re-warm that starts nothing real: tests injecting the query seams never warm a daemon. */
const noRewarm = (): void => {};

/** A syncRun that starts nothing real; tests count its calls when they care. */
const syncNothing = async (): Promise<boolean> => true;

/** The search every CLI-fallback fixture runs. */
const symbolQuery = { operation: "query", query: "symbol" } as const;

/** The arguments a symbol query hands the CLI runner: what a spawn cascade under test carries. */
function queryArguments(cwd: string): string[] {
	return ["query", "--path", cwd, "--limit", "10", "--", "symbol"];
}

/** The options that drive a search to its CLI fallback, so a test of the default runner observes
 * it the way a query reaches it when no daemon can serve it. */
const cliFallbackSearch: NonNullable<Parameters<typeof createCodeGraphTool>[1]> = {
	daemonExplore: async () => ({ status: "unavailable" }),
	warm: async () => true,
	rewarm: noRewarm,
	syncRun: syncNothing,
	awaitedRetryWarm: false,
};

/** A fresh Git workspace the runtime initializes on demand: a project marker sits next to the Git
 * root, committed, so a status below reflects only what the test itself changes. */
function markedWorkspace(t: test.TestContext): string {
	const cwd = workspace(t);
	writeFileSync(join(cwd, "package.json"), "{}\n");
	execFileSync("git", ["add", "package.json"], { cwd, stdio: "ignore" });
	execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "marker"], { cwd, stdio: "ignore" });
	return cwd;
}

/** Points HOME at a fresh temp directory for the test's lifetime, so the real init lease an
 * on-demand index bring-up takes lives and dies in the test's own scratch. */
function withTempHome(t: test.TestContext): void {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-home-")));
	const previousHome = process.env.HOME;
	const previousProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	t.after(() => {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previousProfile;
		rmSync(home, { recursive: true, force: true });
	});
}

/** Arms the install and update checks an on-demand index bring-up consults with counting no-ops —
 * no fixture installs codegraph or probes the registry — and reports how often each was asked. */
function armNoInstallChecks(t: test.TestContext): { installs: () => number; updates: () => number } {
	let installs = 0;
	let updates = 0;
	const restore = armReadinessChecksForTest({
		installCheck: async () => {
			installs += 1;
			return { installed: true };
		},
		updateCheck: async () => {
			updates += 1;
			return { ran: false };
		},
	});
	t.after(restore);
	return { installs: () => installs, updates: () => updates };
}

/**
 * The test runner may itself be flagged as a subagent child (GENTLE_PI_AGENTS_CHILD=1), which
 * suppresses the sync; tests that assert triggering run as a plain parent session.
 */
function withoutChildEnv(t: test.TestContext): void {
	const previous = process.env.GENTLE_PI_AGENTS_CHILD;
	delete process.env.GENTLE_PI_AGENTS_CHILD;
	t.after(() => {
		if (previous === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
		else process.env.GENTLE_PI_AGENTS_CHILD = previous;
	});
}

/** Pins process.platform for the test's lifetime, so the win32-gated paths (S11) are exercised on any host. */
function withPlatform(t: test.TestContext, platform: string): void {
	const previous = process.platform;
	Object.defineProperty(process, "platform", { configurable: true, value: platform });
	t.after(() => Object.defineProperty(process, "platform", { configurable: true, value: previous }));
}

/** Registers one test per platform, titled `<platform>: <title>`: the sync freshness window is
 * one rule on win32, linux and darwin (S1), so a window test proves it on all three wherever
 * the suite runs. The body pins the platform itself through withPlatform. */
function testOnEveryPlatform(title: string, body: (t: test.TestContext, platform: "win32" | "linux" | "darwin") => Promise<void>): void {
	for (const platform of ["win32", "linux", "darwin"] as const) {
		test(`${platform}: ${title}`, async (t) => body(t, platform));
	}
}

/** The endpoint a test daemon binds on the native platform: on Windows the daemon's IPC is a
 * named pipe, not a filesystem socket, so the fixture asks the platform before binding —
 * withPlatform cannot change what an already-listening server answers on. */
function nativeSocketPath(home: string): string {
	// The Windows named-pipe prefix built from char codes: a backslash-dense literal is
	// corruption-prone in generated source.
	const backslash = String.fromCharCode(92);
	const pipePrefix = backslash + backslash + "." + backslash + "pipe" + backslash;
	return process.platform === "win32"
		? pipePrefix + "gentle-shell-codegraph-" + randomUUID()
		: join(home, "daemon.sock");
}

/** A fake daemon socket server answering initialize and tools/call like the real daemon.
 * `initializeDelayMs` holds the initialize reply back so a test can interleave work (a newer
 * session starting) while a warm-up against the socket is still pending. The optional
 * handshake holds the initialize reply until the test releases it: onInitialize fires when
 * that request arrives, onCall when the client sends its first post-initialize request. */
interface DaemonServerHandshake {
	onInitialize?: () => void;
	releaseInitialize?: Promise<void>;
	onCall?: () => void;
}

function fakeDaemonServer(initializeDelayMs = 0, handshake: DaemonServerHandshake = {}): net.Server {
	return net.createServer((socket) => {
		socket.on("error", () => {});
		socket.write(JSON.stringify({ codegraph: "1.6.0", protocol: 1 }) + "\n");
		let buffer = "";
		socket.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			let newline: number;
			while ((newline = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line.length === 0) continue;
				const message = JSON.parse(line) as { id?: number; method?: string };
				const reply = (result: unknown): void => {
					socket.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n");
				};
				if (message.method === "initialize") {
					const greeting = { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "0" } };
					handshake.onInitialize?.();
					if (handshake.releaseInitialize) void handshake.releaseInitialize.then(() => reply(greeting));
					else if (initializeDelayMs === 0) reply(greeting);
					else setTimeout(() => reply(greeting), initializeDelayMs);
					continue;
				}
				if (message.method === "tools/call") {
					handshake.onCall?.();
					reply({ content: [{ type: "text", text: "daemon answer" }], isError: false });
				}
			}
		});
	});
}

test("CodeGraph tool rejects non-project, nested-project, HOME, and temporary workspaces before searching", async (t) => {
	const nonProject = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-non-project-")));
	t.after(() => rmSync(nonProject, { recursive: true, force: true }));
	const root = workspace(t);
	const nested = join(root, "nested");
	mkdirSync(nested);
	let calls = 0;
	const tool = createCodeGraphTool(async () => {
		calls += 1;
		return { stdout: "unexpected", stderr: "" };
	});
	for (const cwd of [nonProject, nested, homedir(), tmpdir()]) {
		await assert.rejects(
			() => tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext),
			/real Git project root equal to the current workspace/i,
		);
	}
	assert.equal(calls, 0);
});

test("CodeGraph workspace guard compares directories by identity, not path spelling (#2558)", (t) => {
	// A mapped drive and its UNC form name one directory; an alias reproduces that without a network share.
	const root = workspace(t);
	const holder = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-alias-")));
	t.after(() => rmSync(holder, { recursive: true, force: true }));
	const alias = join(holder, "root");
	symlinkSync(root, alias, "junction");
	t.after(() => rmSync(alias, { force: true }));
	const nested = join(root, "nested");
	mkdirSync(nested);
	assert.notEqual(alias, root);
	assert.equal(isSameDirectory(alias, root), true);
	assert.equal(isSameDirectory(root, nested), false);
	assert.equal(isSameDirectory(root, join(root, "missing")), false);
});
test("readiness treats a workspace symlinked to a valid Git root as that project root", (t) => {
	const root = workspace(t);
	const holder = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-root-alias-")));
	t.after(() => rmSync(holder, { recursive: true, force: true }));
	const alias = join(holder, "root");
	symlinkSync(root, alias, "junction");
	t.after(() => rmSync(alias, { force: true }));
	const nested = join(root, "nested");
	mkdirSync(nested);
	const nonProject = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-non-project-")));
	t.after(() => rmSync(nonProject, { recursive: true, force: true }));

	assert.equal(isWorkspaceProjectRoot(root), true, "the root itself validates");
	assert.equal(isWorkspaceProjectRoot(alias), true, "a different spelling of the same directory validates too");
	assert.equal(isWorkspaceProjectRoot(nested), false, "a subdirectory of the root is not the project root");
	assert.equal(isWorkspaceProjectRoot(nonProject), false, "a directory outside any repository is not a project root");
	assert.equal(isWorkspaceProjectRoot(homedir()), false, "HOME is never a project root");
});


test("CodeGraph tool accepts the Git root reached through a different spelling of the same directory (#2558)", async (t) => {
	withoutChildEnv(t);
	// A mapped drive is one such spelling; on a case-insensitive filesystem a different letter case is another.
	const root = workspace(t);
	const respelled = [...root].map((char) => (char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase())).join("");
	if (respelled === root || !existsSync(respelled)) {
		t.skip("case-sensitive filesystem: no second spelling of the same directory");
		return;
	}
	const cwds: string[] = [];
	const tool = createCodeGraphTool(
		async () => ({ stdout: "ok", stderr: "" }),
		{
			daemonExplore: async (cwd) => {
				cwds.push(cwd);
				return { status: "ok", text: "daemon answer" };
			},
			rewarm: noRewarm,
			syncRun: syncNothing,
		},
	);
	await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd: respelled } as ExtensionContext);
	assert.deepEqual(cwds, [realpathSync(respelled)]);
});

test("CodeGraph workspace rejection names the compared paths and Git's own error (#2558)", async (t) => {
	const nonProject = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-non-project-")));
	t.after(() => rmSync(nonProject, { recursive: true, force: true }));
	const root = workspace(t);
	const nested = join(root, "nested");
	mkdirSync(nested);
	let calls = 0;
	const tool = createCodeGraphTool(async () => {
		calls += 1;
		return { stdout: "unexpected", stderr: "" };
	});
	const rejection = async (cwd: string): Promise<string> => {
		try {
			await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);
		} catch (error) {
			return (error as Error).message;
		}
		assert.fail(`expected ${cwd} to be rejected`);
	};

	assert.equal(
		await rejection(nested),
		`CodeGraph requires a real Git project root equal to the current workspace.\n  workspace: ${nested}\n  git toplevel: ${root}`,
	);

	const [prefix, workspaceLine, gitLine, ...rest] = (await rejection(nonProject)).split("\n");
	assert.equal(prefix, "CodeGraph requires a real Git project root equal to the current workspace.");
	assert.equal(workspaceLine, `  workspace: ${nonProject}`);
	// Git's stderr, not Node's "Command failed" wrapper; Git may localize the text itself.
	assert.match(gitLine, /^  git: \S/);
	assert.doesNotMatch(gitLine, /Command failed/);
	for (const line of rest) assert.match(line, /^    /);
	assert.equal(calls, 0);
});

test("an on-demand index bring-up is never bounded by the query timeout; only the caller's signal ends the wait (#1901)", async (t) => {
	withoutChildEnv(t);
	withTempHome(t);
	armNoInstallChecks(t);
	// The on-demand init is the legitimately slow first index: a run slower than the whole query
	// budget still completes, and only then does the search answer.
	let initBudgetMs: number | undefined;
	const slowIndex: CodegraphRun = async (args, cwd, timeoutMs) => {
		if (args[0] !== "init") return true;
		initBudgetMs = timeoutMs;
		await new Promise((resolve) => setTimeout(resolve, 60));
		await writeIndex([...args], { cwd, maxBuffer: 1 });
		return true;
	};
	const slow = createCodeGraphTool(undefined, { ...cliFallbackSearch, daemonExplore: daemonOk, syncRun: slowIndex, queryTimeoutMs: 20 });
	const answered = await slow.execute("test", symbolQuery, undefined, undefined, { cwd: markedWorkspace(t) } as ExtensionContext);
	assert.deepEqual(answered.content, [{ type: "text", text: "daemon answer" }], "the search waits the init out instead of timing out");
	assert.ok(initBudgetMs !== undefined && initBudgetMs > 20, `the init carries its own budget (${initBudgetMs}), never the query timeout`);
	assert.equal((answered.details as { indexCreated?: true }).indexCreated, true);

	// A user cancellation is a failure, not a timeout: the caller's signal ends the wait while the
	// init run itself is left to settle on its own.
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	t.after(() => release?.());
	let daemonCalls = 0;
	const hangingIndex: CodegraphRun = async (args) => {
		if (args[0] === "init") await gate;
		return true;
	};
	const user = new AbortController();
	const cancelled = createCodeGraphTool(undefined, {
		...cliFallbackSearch,
		queryTimeoutMs: 60_000,
		daemonExplore: async () => {
			daemonCalls += 1;
			return { status: "ok", text: "daemon answer" };
		},
		syncRun: hangingIndex,
	}).execute("test", symbolQuery, user.signal, undefined, { cwd: markedWorkspace(t) } as ExtensionContext);
	user.abort();
	const result = await cancelled;
	assert.doesNotMatch(result.content[0].text, /timed out/);
	assert.match(result.content[0].text, /CodeGraph failed to run/);
	assert.equal(daemonCalls, 0, "a cancelled wait never starts the search");
	// The abandoned run is released and the pass it held is allowed to end here, inside the
	// test, so its lease goes back before the fixture's scratch home does.
	release?.();
	for (let settle = 0; settle < 5; settle += 1) await settled();
});

test("a hung CLI query fallback is bounded by the query timeout, not the user's patience (#1901)", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	const ctx = { cwd } as ExtensionContext;
	// Behaves like execFile: settles only when its signal aborts, then rejects with AbortError —
	// and records the fallback's own lifecycle, so the bounds below prove the fallback ran
	// and was aborted, not just that execute failed fast.
	let fallbackStartedAt: number | undefined;
	let abortSeenAt: number | undefined;
	const hanging: CodeGraphRunner = (_args, options) => new Promise((_resolve, reject) => {
		fallbackStartedAt = Date.now();
		options.signal?.addEventListener("abort", () => {
			abortSeenAt = Date.now();
			reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" }));
		}, { once: true });
	});
	// The caller eventually aborts, so an unbounded RED run fails the elapsed assertion instead of hanging.
	const caller = new AbortController();
	const callerTimer = setTimeout(() => caller.abort(), 2_000);
	const started = Date.now();
	const search = createCodeGraphTool(hanging, {
		queryTimeoutMs: 50,
		daemonExplore: async () => ({ status: "timeout" as const }),
		warm: async () => false,
		rewarm: noRewarm,
		syncRun: syncNothing,
	}).execute("test", { operation: "query", query: "symbol" }, caller.signal, undefined, ctx);
	let result: Awaited<typeof search>;
	try {
		result = await search;
	} finally {
		clearTimeout(callerTimer);
	}
	const elapsed = Date.now() - started;
	assert.match(result.content[0].text, /CodeGraph failed to run/);
	assert.equal((result.details as { status?: string }).status, "failed");
	assert.ok(elapsed < 500, `the hung CLI fallback must be bounded by the query timeout, took ${elapsed} ms`);
	assert.ok(fallbackStartedAt !== undefined && fallbackStartedAt - started < 2_000, "the CLI fallback actually started before the caller's deadline");
	assert.ok(abortSeenAt !== undefined && abortSeenAt - started < 2_000, "the CLI fallback received its abort signal before the caller's deadline");
});

/** A real fake `codegraph`, first on PATH for the test's lifetime — the POSIX fake-bin pattern
 * the readiness suite uses — so the REAL runner spawns it: the armed exec seam would replace the
 * spawn and hide the teardown. The script publishes its own pid to FAKE_PIDFILE; the hook ends
 * the fake by that pid before its directory goes, so a failed assertion never leaks it. */
function armFakeCodegraph(t: test.TestContext, name: string, script: string): { bin: string; pidFile: string } {
	const bin = realpathSync(mkdtempSync(join(tmpdir(), `gentle-pi-codegraph-${name}-`)));
	const pidFile = join(bin, "child.pid");
	writeFileSync(join(bin, "codegraph"), script);
	chmodSync(join(bin, "codegraph"), 0o755);
	const previousPath = process.env.PATH;
	process.env.FAKE_PIDFILE = pidFile;
	process.env.PATH = `${bin}:${previousPath}`;
	t.after(() => {
		killFakePid(fakePidFromFile(pidFile));
		rmSync(bin, { recursive: true, force: true });
		process.env.PATH = previousPath;
		delete process.env.FAKE_PIDFILE;
	});
	return { bin, pidFile };
}

/** The pid an armed fake published, or undefined until its file holds a positive integer: the
 * file can be read between its truncation and the write that names the pid. */
function fakePidFromFile(pidFile: string): number | undefined {
	if (!existsSync(pidFile)) return undefined;
	const pid = Number(readFileSync(pidFile, "utf8").trim());
	return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/** Ends a fake by the pid it published; a pid never read as a positive integer names nothing. */
function killFakePid(pid: number | undefined): void {
	if (pid === undefined) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		/* already gone */
	}
}

/** The pid an armed fake published, polled for a moment so a search still in flight has spawned
 * and announced it. */
async function publishedFakePid(pidFile: string): Promise<number> {
	// A cold or loaded runtime can take a few hundred ms to start the fake — the process's first
	// async spawn is the slowest — so the wait is long enough that a slow start never masks the
	// assertions below.
	const deadline = Date.now() + 10_000;
	for (;;) {
		const pid = fakePidFromFile(pidFile);
		if (pid !== undefined) return pid;
		assert.ok(Date.now() < deadline, "the fake spawned and published its pid");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** The errno of a signal-0 probe on pid, or undefined while the pid still answers: only ESRCH
 * proves it gone. */
function signalZeroErrno(pid: number): string | undefined {
	try {
		process.kill(pid, 0);
		return undefined;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code;
	}
}

test("a CLI fallback child that ignores SIGTERM is dead when the search returns its timeout (F7)", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	// trap '' TERM: the shell and every sleep it runs survive the abort's SIGTERM, so only the
	// SIGKILL escalation can end it — the child scenario S8c caught alive after its search returned.
	const { bin, pidFile } = armFakeCodegraph(t, "fallback-term-ignore", `#!/bin/sh
trap '' TERM
echo "$$" > "$FAKE_PIDFILE"
while :; do sleep 0.2; done

	`);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	// Small against the 180 s default, yet wide enough for the fake to be up and immune before the
	// timeout fires: this runtime's first async spawn of a process can take a few hundred ms to
	// reach the script's first line, and a SIGTERM landing before the trap would end the fake
	// before it ever published its pid.
	const queryTimeoutMs = 1_000;
	const started = Date.now();
	const search = createCodeGraphTool(undefined, { ...cliFallbackSearch, queryTimeoutMs }).execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);
	// Sampled in the promise's first reaction, so at the settlement itself: a probe taken after
	// the await could observe a death that landed only after the search had returned.
	let fakePid: number | undefined;
	let pidErrnoAtReturn: string | undefined;
	const sampled = search.then((result) => {
		pidErrnoAtReturn = fakePid === undefined ? "unspawned" : signalZeroErrno(fakePid);
		return result;
	});
	fakePid = await publishedFakePid(pidFile);
	assert.ok(Date.now() - started < queryTimeoutMs, `premise: the fake published its pid before the timeout could fire, ${Date.now() - started} ms in`);
	const argumentsOfRunningProcesses = (): string => spawnSync("ps", ["-axo", "args="], { encoding: "utf8" }).stdout;
	assert.ok(argumentsOfRunningProcesses().includes(bin), "premise: the running fake is listed under its script path");
	const result = await sampled;
	const elapsed = Date.now() - started;
	assert.match(result.content[0].text, /CodeGraph failed to run/);
	assert.equal((result.details as { status?: string }).status, "failed");
	assert.equal(pidErrnoAtReturn, "ESRCH", "the fake's pid answers ESRCH the moment the search returns its timeout");
	// SIGTERM is ignored, so the death cannot precede the SIGKILL that ends the escalation grace —
	// and it never outlives the query timeout plus the escalation cap (the margin is scheduling slack).
	assert.ok(elapsed >= queryTimeoutMs + KILL_ESCALATE_MS, `the search returned only after the SIGKILL past the SIGTERM grace: ${elapsed} ms`);
	assert.ok(elapsed < queryTimeoutMs + KILL_ESCALATE_MS + GROUP_GONE_CAP_MS + 1_000, `the search stayed inside the query timeout plus the escalation cap: ${elapsed} ms`);
	assert.ok(!argumentsOfRunningProcesses().includes(bin), `no process runs the fake ${bin} once the search returned`);
});

test("a CLI fallback child that obeys SIGTERM ends the search at its close, with no kill escalation", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	// trap 'exit 0' TERM: the fake answers the abort's SIGTERM with a clean exit, so its close
	// lands inside the escalation grace — the grace and the SIGKILL exist for a child that
	// survives its SIGTERM only, and an obedient one keeps the search at its query timeout.
	const { pidFile } = armFakeCodegraph(t, "fallback-term-obey", `#!/bin/sh
trap 'exit 0' TERM
echo "$$" > "$FAKE_PIDFILE"
while :; do sleep 0.1; done

	`);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const queryTimeoutMs = 200;
	const started = Date.now();
	const search = createCodeGraphTool(undefined, { ...cliFallbackSearch, queryTimeoutMs }).execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);
	const fakePid = await publishedFakePid(pidFile);
	const result = await search;
	const elapsed = Date.now() - started;
	assert.match(result.content[0].text, /CodeGraph failed to run/);
	assert.equal((result.details as { status?: string }).status, "failed");
	assert.ok(elapsed >= queryTimeoutMs, `the obedient child still ends the search at its query timeout: ${elapsed} ms`);
	assert.ok(elapsed < queryTimeoutMs + KILL_ESCALATE_MS, `a child that closed inside the grace settles at its close, never at the SIGKILL: ${elapsed} ms`);
	assert.equal(signalZeroErrno(fakePid), "ESRCH", "the obedient child is gone when the search returns");
});

test("a caller-aborted search whose CLI fallback child ignores SIGTERM fails with the abort and the child is dead at return", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	// trap "" TERM: the child survives the abort SIGTERM, so only the shared escalation can end it.
	const { pidFile } = armFakeCodegraph(t, "fallback-abort-term-ignore", `#!/bin/sh
trap "" TERM
echo "$$" > "$FAKE_PIDFILE"
while :; do sleep 0.2; done

	`);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const caller = new AbortController();
	const search = createCodeGraphTool(undefined, { ...cliFallbackSearch, queryTimeoutMs: 30_000 }).execute("test", symbolQuery, caller.signal, undefined, { cwd } as ExtensionContext);
	const fakePid = await publishedFakePid(pidFile);
	assert.equal(signalZeroErrno(fakePid), undefined, "premise: the fake is alive before the abort");
	const abortedAt = Date.now();
	caller.abort();
	const result = await search;
	const elapsed = Date.now() - abortedAt;
	assert.match(result.content[0].text, /CodeGraph failed to run/);
	assert.equal((result.details as { status?: string }).status, "failed");
	assert.ok(elapsed >= KILL_ESCALATE_MS, `the aborted search returned only after the SIGKILL past the SIGTERM grace: ${elapsed} ms`);
	assert.ok(elapsed < KILL_ESCALATE_MS + GROUP_GONE_CAP_MS + 1_000, `the aborted search stayed inside the escalation cap: ${elapsed} ms`);
	assert.equal(signalZeroErrno(fakePid), "ESRCH", "the SIGTERM-ignoring child is dead once the aborted search returns");
});

test("a real CLI fallback child that exits non-zero settles the search at once with the standard failure", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	armFakeCodegraph(t, "fallback-exit-nonzero", `#!/bin/sh
echo "boom on stderr" >&2
exit 3

	`);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const started = Date.now();
	const result = await createCodeGraphTool(undefined, { ...cliFallbackSearch, queryTimeoutMs: 30_000 }).execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);
	const elapsed = Date.now() - started;
	assert.match(result.content[0].text, /CodeGraph failed to run/);
	assert.equal((result.details as { status?: string }).status, "failed");
	assert.ok(elapsed < KILL_ESCALATE_MS, `a non-zero exit settles at its close, never at the escalation grace: ${elapsed} ms`);
});

test("a real CLI fallback with no codegraph on PATH settles at once as unavailable", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	// git stays reachable from the system directories while codegraph, a user install, is not.
	const previousPath = process.env.PATH;
	process.env.PATH = "/usr/bin:/bin";
	t.after(() => { process.env.PATH = previousPath; });
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const started = Date.now();
	const result = await createCodeGraphTool(undefined, { ...cliFallbackSearch, queryTimeoutMs: 30_000 }).execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);
	const elapsed = Date.now() - started;
	assert.match(result.content[0].text, /CodeGraph is unavailable/);
	assert.equal((result.details as { status?: string }).status, "unavailable");
	assert.ok(elapsed < KILL_ESCALATE_MS, `a missing binary settles at once, never at the escalation grace: ${elapsed} ms`);
});

test("a search at search time in an indexed workspace with no codegraph on PATH answers through a live daemon, and fails cleanly without one", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX PATH harness");
	withoutChildEnv(t);
	// The live-daemon refresh claims a cross-session lease: it must live in the test's own scratch.
	withTempHome(t);
	// git stays reachable from the system directories while codegraph, a user install, is not:
	// a search at search time needs no binary while a daemon serves, and consults neither the
	// install nor the update check that would look for it — both belong to session start (S3).
	const previousPath = process.env.PATH;
	process.env.PATH = "/usr/bin:/bin";
	t.after(() => { process.env.PATH = previousPath; });
	const checks = armNoInstallChecks(t);
	// The registry dir rides the tool option: a runner that snapshots homedir() at process
	// start never sees a HOME redirect made inside the test.
	const home = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-nopath-sockhome-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const registryDir = join(home, ".codegraph", "daemons");
	mkdirSync(registryDir, { recursive: true });
	t.after(() => resetDaemonRegistryMemo());
	const tool = createCodeGraphTool(undefined, { registryDir, warm: async () => false, rewarm: noRewarm, syncRun: syncNothing });

	// With a live daemon the search is served over its socket: the missing binary never matters.
	const served = workspace(t);
	await writeIndex(["init", served], { cwd: served, maxBuffer: 1 });
	const socketPath = nativeSocketPath(home);
	const server = fakeDaemonServer();
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	writeFileSync(join(registryDir, "record.json"), JSON.stringify({ root: served, socketPath, startedAt: 1, pid: process.pid }));
	resetDaemonRegistryMemo();
	const answered = await tool.execute("test", symbolQuery, undefined, undefined, { cwd: served } as ExtensionContext);
	assert.deepEqual(answered.content, [{ type: "text", text: "daemon answer" }], "the search is answered through the live daemon");
	assert.equal((answered.details as { viaDaemon?: boolean }).viaDaemon, true, "no CLI process took part");

	// Without a daemon the real runner must spawn codegraph, which is not there: the search
	// settles at once as unavailable, never as a timeout or a crash.
	const bare = workspace(t);
	await writeIndex(["init", bare], { cwd: bare, maxBuffer: 1 });
	const started = Date.now();
	const failed = await tool.execute("test", symbolQuery, undefined, undefined, { cwd: bare } as ExtensionContext);
	const elapsed = Date.now() - started;
	assert.match(failed.content[0].text, /CodeGraph is unavailable/);
	assert.equal((failed.details as { status?: string }).status, "unavailable");
	assert.ok(elapsed < KILL_ESCALATE_MS, `a missing binary settles at once, never at the escalation grace: ${elapsed} ms`);
	assert.equal(checks.installs() + checks.updates(), 0, "a search at search time consults neither check, with or without a daemon");
});

test("a caller-aborted search stops paying for daemon attempts instead of running out the budget", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	const ctx = { cwd } as ExtensionContext;
	let attempts = 0;
	const never: DaemonExplore = async () => {
		attempts += 1;
		return await new Promise<DaemonCallResult>(() => {
			/* never settles: a wedged daemon socket */
		});
	};
	const caller = new AbortController();
	setTimeout(() => caller.abort(), 10);
	const started = Date.now();
	const result = await Promise.race([
		createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
			daemonExplore: never,
			warm: async () => true,
			rewarm: noRewarm,
			syncRun: syncNothing,
		}).execute("test", { operation: "query", query: "symbol" }, caller.signal, undefined, ctx),
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("execute did not return after caller abort")), 3_000)),
	]);
	const elapsed = Date.now() - started;
	assert.ok(result, "execute returned after the caller aborted");
	assert.ok(elapsed < 2_500, `the aborted call must not run out the daemon budget, took ${elapsed} ms`);
});

test("a daemon attempt the caller aborts mid-flight is discarded without paying for the CLI fallback", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	const ctx = { cwd } as ExtensionContext;
	let attempts = 0;
	let warmCalls = 0;
	let runnerCalls = 0;
	let startedResolve: () => void = () => {};
	const attemptStarted = new Promise<void>((resolve) => {
		startedResolve = resolve;
	});
	// A wedged daemon socket: the attempt never settles, so the abort — not the attempt — ends
	// the wait. Cancelling at that point must leave the discarded answer unpaid for: no warm-up,
	// and never a CLI fallback run whose success result would mask the cancellation.
	const wedged: DaemonExplore = () => {
		attempts += 1;
		startedResolve();
		return new Promise<DaemonCallResult>(() => {
			/* never settles: a wedged daemon socket */
		});
	};
	const caller = new AbortController();
	const search = createCodeGraphTool(async () => {
		runnerCalls += 1;
		return { stdout: "cli answer", stderr: "" };
	}, {
		daemonExplore: wedged,
		rewarm: noRewarm,
		warm: async () => {
			warmCalls += 1;
			return true;
		},
		syncRun: syncNothing,
	}).execute("test", { operation: "query", query: "symbol" }, caller.signal, undefined, ctx);
	void attemptStarted.then(() => caller.abort());
	const result = await Promise.race([
		search,
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("execute did not return after the aborted attempt")), 3_000)),
	]);
	assert.equal(attempts, 1, "exactly one daemon attempt started before the abort");
	assert.equal(warmCalls, 0, "the aborted search never enters the warm-up stage");
	assert.equal(runnerCalls, 0, "an aborted daemon attempt must not fall through to the CLI runner");
	assert.match(result.content[0].text, /CodeGraph failed to run/);
	assert.equal((result.details as { status?: string }).status, "failed");
});
test("a cancellation that lands during the sync wait never starts the first daemon attempt", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const ctx = { cwd } as ExtensionContext;
	let attempts = 0;
	let runnerCalls = 0;
	let refreshStarted: (() => void) | undefined;
	const started = new Promise<void>((resolve) => {
		refreshStarted = resolve;
	});
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tool = createCodeGraphTool(async () => {
		runnerCalls += 1;
		return { stdout: "cli answer", stderr: "" };
	}, {
		daemonExplore: async () => {
			attempts += 1;
			return { status: "ok", text: "daemon answer" };
		},
		rewarm: noRewarm,
		warm: async () => true,
		// A gated refresh over a real index: the abort below lands while the sync is still in
		// flight, not before it starts.
		syncRun: async () => {
			refreshStarted?.();
			await gate;
			return true;
		},
	});
	const caller = new AbortController();

	const search = tool.execute("test", { operation: "query", query: "symbol" }, caller.signal, undefined, ctx);
	// The deadline bounds the whole sequence, awaiting the refresh start included: a regression
	// that never calls syncRun cannot park the test at `await started` before any deadline exists.
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		deadlineTimer = setTimeout(() => reject(new Error("the refresh never started or the aborted search never returned")), 3_000);
	});
	try {
		await Promise.race([started, deadline]);
		caller.abort();
		const result = await Promise.race([search, deadline]);
		assert.equal(attempts, 0, "a search cancelled mid-refresh must not open a daemon socket whose answer nobody waits for");
		assert.equal(runnerCalls, 0, "a search cancelled mid-refresh must not pay for the CLI fallback");
		assert.match(result.content[0].text, /CodeGraph failed to run/);
		assert.equal((result.details as { status?: string }).status, "failed");
	} finally {
		// The gate is released on every exit — success, timeout, or assertion failure — and the
		// deadline is cleared: a settled race never leaves a referenced timer behind.
		clearTimeout(deadlineTimer);
		release?.();
		// The abandoned search settles against the released gate; a deadline that fired first
		// must not turn its eventual rejection into an unhandled one.
		void search.catch(() => { /* already reported by the deadline or the assertions */ });
		await settled();
	}
});

test("an already-aborted caller returns the abort failure before the re-warm, background sync, and first daemon attempt", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const ctx = { cwd } as ExtensionContext;
	let attempts = 0;
	let rewarms = 0;
	let syncs = 0;
	// A wedged daemon socket: the attempt never settles, so any wait for it shows up as elapsed time.
	const never: DaemonExplore = async () => {
		attempts += 1;
		return await new Promise<DaemonCallResult>(() => {
			/* never settles: a wedged daemon socket */
		});
	};
	const caller = new AbortController();
	caller.abort(); // the caller cancelled before the search even started
	const started = Date.now();
	const result = await Promise.race([
		createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
			daemonExplore: never,
			warm: async () => true,
			rewarm: () => {
				rewarms += 1;
			},
			syncRun: async () => {
				syncs += 1;
				return true;
			},
		}).execute("test", { operation: "query", query: "symbol" }, caller.signal, undefined, ctx),
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("execute did not return after an already-aborted caller")), 3_000)),
	]);
	const elapsed = Date.now() - started;
	assert.ok(result, "execute returned for an already-aborted caller");
	assert.ok(elapsed < 2_500, `the cancelled call must not wait on the daemon, took ${elapsed} ms`);
	assert.equal(rewarms, 0, "prior cancellation must not re-warm");
	assert.equal(syncs, 0, "prior cancellation must not trigger the background sync");
	assert.equal(attempts, 0, "prior cancellation must not start the first daemon attempt");
	assert.match(result.content[0].text, /CodeGraph failed to run/);
	assert.equal((result.details as { status?: string }).status, "failed");

	// A daemon that would answer ok cannot turn a cancelled call into a success either.
	const leaked = await createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
		daemonExplore: async () => ({ status: "ok", text: "daemon answer" }),
		rewarm: () => {
			rewarms += 1;
		},
		syncRun: syncNothing,
	}).execute("test", { operation: "query", query: "symbol" }, caller.signal, undefined, ctx);
	assert.match(leaked.content[0].text, /CodeGraph failed to run/);
	assert.equal((leaked.details as { status?: string }).status, "failed");
});


test("CodeGraph tool has no init operation: query and explore run fixed cwd-scoped commands, and a call that still asks for init runs nothing", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	const runnerCalls: Array<{ args: readonly string[]; cwd: string }> = [];
	const daemonCalls: string[] = [];
	const tool = createCodeGraphTool(
		async (args, options) => {
			runnerCalls.push({ args, cwd: options.cwd });
			return { stdout: "unexpected", stderr: "" };
		},
		{
			daemonExplore: async (_cwd, parameters) => {
				daemonCalls.push(parameters.operation);
				return { status: "ok", text: "daemon answer" };
			},
			rewarm: noRewarm,
			syncRun: syncNothing,
		},
	);
	const ctx = { cwd } as ExtensionContext;

	// A caller that ignores the schema and asks for the retired operation gets the tool's
	// ordinary error result: the explanation replaces whatever init used to run.
	const retired = await tool.execute("test", { operation: "init" } as unknown as CodeGraphToolParameters, undefined, undefined, ctx);
	assert.deepEqual(retired.content, [{
		type: "text",
		text: "CodeGraph has no init operation: the tool creates the index itself before a query or an explore when the workspace has none.",
	}]);
	assert.deepEqual(retired.details, {
		status: "failed",
		operation: "init",
		cwd,
		fallback: "Use read, grep, and find for this exploration.",
	});

	for (const parameters of [
		{ operation: "query", query: "buildGentlePrompt", limit: 4 },
		{ operation: "explore", query: "review gate", limit: 3 },
	] as const) {
		const result = await tool.execute("test", parameters, undefined, undefined, ctx);
		assert.deepEqual(result.content, [{ type: "text", text: "daemon answer" }]);
	}

	assert.deepEqual(runnerCalls, [], "nothing asks the CLI runner: init is no longer an operation and the daemon serves both searches");
	assert.deepEqual(daemonCalls, ["query", "explore"], "query and explore go through the daemon");
});

test("CodeGraph tool rejects pre-existing .codegraph symlinks and non-directories", async (t) => {
	for (const kind of ["symlink", "file"] as const) {
		const cwd = workspace(t);
		const indexPath = join(cwd, ".codegraph");
		if (kind === "symlink") {
			const outside = join(cwd, "outside");
			mkdirSync(outside);
			symlinkSync(outside, indexPath);
		} else {
			writeFileSync(indexPath, "not an index directory");
		}
		let calls = 0;
		const tool = createCodeGraphTool(async () => {
			calls += 1;
			return { stdout: "unexpected", stderr: "" };
		});

		await assert.rejects(
			() => tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext),
			/must be a real directory/i,
		);
		assert.equal(calls, 0, `${kind} index must not execute CodeGraph`);
	}
});

test("CodeGraph tool accepts hyphen-leading queries after the option terminator", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	const seen: Array<{ operation: string; query?: string }> = [];
	const tool = createCodeGraphTool(
		async () => ({ stdout: "safe", stderr: "" }),
		{
			daemonExplore: async (_cwd, parameters) => {
				seen.push({ operation: parameters.operation, query: parameters.query });
				return { status: "ok", text: "safe" };
			},
			rewarm: noRewarm,
			syncRun: syncNothing,
		},
	);
	const ctx = { cwd } as ExtensionContext;

	const result = await tool.execute("test", { operation: "query", query: "--help" }, undefined, undefined, ctx);

	assert.deepEqual(seen, [{ operation: "query", query: "--help" }]);
	assert.deepEqual((result.details as { args: string[] }).args, [
		"query", "--path", cwd, "--limit", "10", "--", "--help",
	]);
});

test("CodeGraph search falls back to one CLI process when the daemon cannot serve it", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const runnerCalls: Array<{ args: readonly string[]; cwd: string }> = [];
	const tool = createCodeGraphTool(
		async (args, options) => {
			runnerCalls.push({ args, cwd: options.cwd });
			return { stdout: "cli answer", stderr: "" };
		},
		{
			daemonExplore: async () => ({ status: "unavailable" }),
			warm: async () => true,
			rewarm: noRewarm,
			syncRun: syncNothing,
		},
	);
	const ctx = { cwd } as ExtensionContext;

	const result = await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, ctx);

	assert.deepEqual(result.content, [{ type: "text", text: "cli answer" }]);
	assert.deepEqual(runnerCalls, [
		{ args: ["query", "--path", cwd, "--limit", "10", "--", "symbol"], cwd },
	], "the daemon could not serve, so exactly one CLI process answered");
	assert.equal((result.details as { viaDaemon?: boolean }).viaDaemon, false);
	assert.equal((result.details as { syncTriggered?: boolean }).syncTriggered, true);
});

test("CodeGraph tool asks git once per cwd per turn, not once per search", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	mkdirSync(join(cwd, ".codegraph"));
	writeFileSync(join(cwd, ".codegraph", "codegraph.db"), "index");
	const gitCalls: string[] = [];
	const gitRun = (args: readonly string[], at: string): string => {
		gitCalls.push(args.join(" "));
		if (args.includes("--show-toplevel")) return at;
		if (args.includes("--is-inside-work-tree")) return "true";
		if (args.includes("--git-path")) return ".git/info/exclude";
		throw new Error(`unexpected git interrogation: ${args.join(" ")}`);
	};
	const tool = createCodeGraphTool(async () => ({ stdout: "unused", stderr: "" }), {
		daemonExplore: daemonOk,
		warm: async () => true,
		rewarm: noRewarm,
		syncRun: syncNothing,
		gitRun,
	});
	const ctx = { cwd } as ExtensionContext;

	await tool.execute("test", { operation: "query", query: "first" }, undefined, undefined, ctx);
	const firstSearch = gitCalls.length;
	assert.ok(firstSearch > 0, "the first search of a turn asks git");
	await tool.execute("test", { operation: "query", query: "second" }, undefined, undefined, ctx);
	assert.equal(gitCalls.length, firstSearch, "a later search in the same turn asks git nothing");

	clearSearchWindow();
	await tool.execute("test", { operation: "query", query: "third" }, undefined, undefined, ctx);
	assert.equal(gitCalls.length, firstSearch * 2, "a new turn asks git again, exactly once");
});

test("a cached workspace validation survives only while the checkout keeps its Git root", async (t) => {
	const cwd = workspace(t);
	const tool = createCodeGraphTool(async () => ({ stdout: "unused", stderr: "" }), {
		daemonExplore: daemonOk,
		rewarm: noRewarm,
		syncRun: syncNothing,
	});
	const ctx = { cwd } as ExtensionContext;

	await tool.execute("test", { operation: "query", query: "first" }, undefined, undefined, ctx);

	// The checkout loses its .git mid-prompt: realpath and the directory check still pass,
	// so only a revalidated cache can keep the Git-root requirement honest.
	rmSync(join(cwd, ".git"), { recursive: true, force: true });
	await assert.rejects(
		() => tool.execute("test", { operation: "query", query: "second" }, undefined, undefined, ctx),
		/real Git project root equal to the current workspace/i,
	);
});
test("a cached workspace validation dies with a replaced .git directory, even an empty one", async (t) => {
	const cwd = workspace(t);
	const tool = createCodeGraphTool(async () => ({ stdout: "unused", stderr: "" }), {
		daemonExplore: daemonOk,
		rewarm: noRewarm,
		syncRun: syncNothing,
	});
	const ctx = { cwd } as ExtensionContext;

	await tool.execute("test", { operation: "query", query: "first" }, undefined, undefined, ctx);

	// The whole .git directory is replaced by a fresh empty one mid-prompt: the marker
	// still exists as a directory, but it is no longer the repository the validation ran
	// against — a cache keyed on the marker's existence alone dispatches into a
	// non-repository.
	rmSync(join(cwd, ".git"), { recursive: true, force: true });
	mkdirSync(join(cwd, ".git"));
	await assert.rejects(
		() => tool.execute("test", { operation: "query", query: "second" }, undefined, undefined, ctx),
		/real Git project root equal to the current workspace/i,
	);
});

test("a cached linked-worktree validation dies with the gitdir its .git file names", (t) => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-wtbase-")));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const git = (args: readonly string[], at: string): void => {
		execFileSync("git", args, { cwd: at, stdio: "ignore" });
	};
	const main = join(base, "main");
	mkdirSync(main);
	git(["init", "-b", "main"], main);
	git(["config", "user.email", "codegraph-test@example.com"], main);
	git(["config", "user.name", "codegraph-test"], main);
	writeFileSync(join(main, "file.txt"), "content");
	git(["add", "."], main);
	git(["-c", "commit.gpgsign=false", "commit", "-m", "seed"], main);
	const linked = join(base, "linked");
	git(["worktree", "add", linked, "-b", "worktree-branch"], main);

	assert.equal(isWorkspaceProjectRoot(linked), true, "the linked worktree validates and caches as a project root");

	// The main checkout moves away: the worktree's .git file survives, but the gitdir it names
	// is gone — a cache hit that trusts the file's presence alone dispatches into a
	// non-repository.
	renameSync(main, join(base, "main-moved"));

	assert.equal(isWorkspaceProjectRoot(linked), false, "the stale cached root is rejected once the .git file's gitdir target is gone");
});

test("a cached validation dies with a non-regular .git marker instead of reading it", (t) => {
	if (process.platform === "win32") {
		t.skip("the FIFO fixture is POSIX-only");
		return;
	}
	const cwd = workspace(t);
	assert.equal(isWorkspaceProjectRoot(cwd), true, "the workspace validates and caches first");

	// A FIFO replaces the directory marker while a writer holds the pipe ready with a
	// well-formed gitdir line naming an existing directory: a check that reads the marker
	// would consume that line and keep the cache alive — and with no writer at all the same
	// synchronous read would block the whole session.
	rmSync(join(cwd, ".git"), { recursive: true, force: true });
	const marker = join(cwd, ".git");
	execFileSync("mkfifo", [marker]);
	const gitdir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-gitdir-")));
	t.after(() => rmSync(gitdir, { recursive: true, force: true }));
	const writer = spawn("sh", ["-c", 'echo "gitdir: $1" > "$2"', "sh", gitdir, marker]);
	t.after(() => writer.kill());

	assert.equal(isWorkspaceProjectRoot(cwd), false, "a non-regular marker is not a repository marker, whatever it would say");
});

test("a search in a workspace without an index reports a failed index creation with the failure's first line, and never pretends to have searched", async (t) => {
	withoutChildEnv(t);
	withTempHome(t);
	armNoInstallChecks(t);
	const cwd = markedWorkspace(t);
	const ctx = { cwd } as ExtensionContext;
	// The runtime's init run fails every time, as it does when the codegraph binary cannot run:
	// the pass retries silently inside its lease and then reports the exhausted failure.
	const initRuns: string[][] = [];
	let daemonCalls = 0;
	let cliCalls = 0;
	const tool = createCodeGraphTool(async () => {
		cliCalls += 1;
		return { stdout: "unexpected answer", stderr: "" };
	}, {
		...cliFallbackSearch,
		daemonExplore: async () => {
			daemonCalls += 1;
			return { status: "ok", text: "unexpected answer" };
		},
		syncRun: async (args) => {
			initRuns.push([...args]);
			return false;
		},
	});

	const result = await tool.execute("test", symbolQuery, undefined, undefined, ctx);

	assert.deepEqual(result.content, [{
		type: "text",
		text: `CodeGraph could not create the index before searching: codegraph init failed in ${cwd} after ${INIT_RETRY_COUNT} retries; run "codegraph init" manually`,
	}]);
	assert.deepEqual(result.details, {
		status: "failed",
		operation: "query",
		cwd,
		fallback: "Use read, grep, and find for this exploration.",
	});
	assert.deepEqual(initRuns, Array.from({ length: INIT_RETRY_COUNT + 1 }, () => ["init", "-y"]), "one initial run plus the silent retries, each the runtime's own init invocation");
	assert.equal(daemonCalls, 0, "no daemon is asked once the bring-up failed");
	assert.equal(cliCalls, 0, "no CLI search runs");
	assert.equal(existsSync(join(cwd, ".codegraph")), false, "the failed creation leaves no index behind");
});

test("CodeGraph tool configures a process buffer above the returned-output truncation threshold", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	let maxBuffer = 0;
	const tool = createCodeGraphTool(async (_args, options) => {
		maxBuffer = options.maxBuffer;
		return { stdout: "x".repeat(100_001), stderr: "" };
	}, cliFallbackSearch);
	const ctx = { cwd } as ExtensionContext;

	const result = await tool.execute("test", symbolQuery, undefined, undefined, ctx);

	assert.ok(maxBuffer > 100_000);
	assert.ok(maxBuffer >= MAX_REPLY_CHARS, "the CLI process buffer accepts what the daemon path accepts");
	assert.ok((result.content[0]?.text ?? "").endsWith("[CodeGraph output truncated]"));
});

test("the CLI process buffer is a byte budget covering the character cap at maximum UTF-8 width", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	let maxBuffer = 0;
	const tool = createCodeGraphTool(async (_args, options) => {
		maxBuffer = options.maxBuffer;
		return { stdout: "x", stderr: "" };
	}, cliFallbackSearch);
	const ctx = { cwd } as ExtensionContext;

	await tool.execute("test", symbolQuery, undefined, undefined, ctx);

	// maxBuffer counts UTF-8 bytes while MAX_REPLY_CHARS counts UTF-16 code units, and the widest
	// UTF-8 encoding of a code unit is 3 bytes (a surrogate pair's 4-byte sequence spans two
	// units): 400k CJK characters are ~1.2 MB, and Node kills an overrunning child before
	// truncateOutput could bound it, so the byte budget must cover the character cap.
	assert.ok(maxBuffer >= 3 * MAX_REPLY_CHARS, `maxBuffer ${maxBuffer} cannot hold ${MAX_REPLY_CHARS} characters at 3 bytes each`);
});

test("module evaluation survives an unresolvable HOME and TMP: registration never breaks", async (t) => {
	// Environment overrides can point HOME/TMP at missing directories; resolving them must happen
	// inside the guarded workspace check, never at module evaluation — a throw there would keep
	// the extension from registering its tool and startup hooks at all.
	const holder = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-nohome-")));
	t.after(() => rmSync(holder, { recursive: true, force: true }));
	const missing = join(holder, "gone");
	const script = join(holder, "import-check.mjs");
	// The child first proves the overrides took effect: Node reads HOME on POSIX and
	// USERPROFILE on Windows for homedir(), and TMPDIR/TEMP/TMP for tmpdir() — all five are
	// pointed at the missing path, so neither resolution can fall back to a real directory
	// before the module is imported.
	const childScript = [
		"import { homedir, tmpdir } from \"node:os\";",
		`const missing = ${JSON.stringify(missing)};`,
		"if (homedir() !== missing || tmpdir() !== missing) {",
		"  console.error(\"overrides ineffective: home=\" + homedir() + \" tmp=\" + tmpdir());",
		"  process.exit(1);",
		"}",
		`await import(${JSON.stringify(new URL("../src/extensions/codegraph-tools.ts", import.meta.url).href)});`,
		"console.log(\"codegraph-tools loaded\");",
	].join("\n") + "\n";
	writeFileSync(script, childScript);
	const child = spawnSync(process.execPath, ["--experimental-strip-types", script], {
		encoding: "utf8",
		env: { ...process.env, HOME: missing, USERPROFILE: missing, TMPDIR: missing, TEMP: missing, TMP: missing },
		timeout: 60_000,
	});
	assert.equal(child.status, 0, `the module must evaluate with a missing HOME/TMP; stderr: ${child.stderr}`);
	assert.match(child.stdout, /codegraph-tools loaded/);
});

test("the lazy re-warm is an injected seam: query seams never reach the real daemon spawn", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	const rewarmCalls: string[] = [];
	const tool = createCodeGraphTool(async () => ({ stdout: "cli", stderr: "" }), {
		daemonExplore: daemonOk,
		rewarm: (project: string) => {
			rewarmCalls.push(project);
		},
		syncRun: syncNothing,
	});

	await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);

	assert.deepEqual(rewarmCalls, [cwd], "the injected adapter is what the search calls, once, with the resolved cwd");
});

test("CodeGraph tool rejects incomplete or oversized query requests before running a process", async (t) => {
	const cwd = workspace(t);
	let calls = 0;
	const tool = createCodeGraphTool(async () => {
		calls += 1;
		return { stdout: "unexpected", stderr: "" };
	});
	const ctx = { cwd } as ExtensionContext;

	await assert.rejects(
		() => tool.execute("test", { operation: "query" }, undefined, undefined, ctx),
		/query is required/i,
	);
	await assert.rejects(
		() => tool.execute("test", { operation: "explore", query: "x", limit: 21 }, undefined, undefined, ctx),
		/between 1 and 20/i,
	);
	assert.equal(calls, 0);
});

test("the default query path speaks codegraph_search over the socket: the name the daemon dispatches", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	// A socket-level daemon mirroring the real one's dispatch table: codegraph_search is a
	// registered tool (query + limit), while any other name gets the same "Unknown tool"
	// isError reply the real daemon's default case builds — so the tool name on the wire
	// decides whether the socket can ever serve a query.
	const home = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-sockhome-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const registryDir = join(home, ".codegraph", "daemons");
	mkdirSync(registryDir, { recursive: true });
	// The endpoint binds on the native platform: on Windows the daemon IPC is a named pipe,
	// not a filesystem socket, so the fixture asks the platform before binding.
	const socketPath = nativeSocketPath(home);
	const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
	const server = net.createServer((socket) => {
		socket.on("error", () => {});
		socket.write(JSON.stringify({ codegraph: "1.6.0", protocol: 1 }) + "\n");
		let buffer = "";
		socket.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			let newline: number;
			while ((newline = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line.length === 0) continue;
				const message = JSON.parse(line) as { id?: number; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
				if (message.method === "initialize") {
					socket.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "0" } } }) + "\n");
					continue;
				}
				if (message.method === "tools/call") {
					const name = String(message.params?.name);
					calls.push({ name, args: message.params?.arguments ?? {} });
					const result = name === "codegraph_search"
						? { content: [{ type: "text", text: "daemon answer" }], isError: false }
						: { content: [{ type: "text", text: "Error: Unknown tool: " + name }], isError: true };
					socket.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n");
				}
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	writeFileSync(join(registryDir, "record.json"), JSON.stringify({ root: cwd, socketPath, startedAt: 1, pid: process.pid }));
	// The registry dir rides the tool option: a runner that snapshots homedir() at process
	// start never sees a HOME redirect made inside the test.
	t.after(() => resetDaemonRegistryMemo());
	resetDaemonRegistryMemo();

	// daemonExplore left at its default: the production queryViaDaemon is the code under test.
	const tool = createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
		registryDir,
		rewarm: noRewarm,
		warm: async () => true,
		syncRun: syncNothing,
	});
	const result = await tool.execute("test", { operation: "query", query: "symbol", limit: 4 }, undefined, undefined, { cwd } as ExtensionContext);

	assert.deepEqual(result.content, [{ type: "text", text: "daemon answer" }], "a registered tool name is served by the socket");
	assert.deepEqual(calls, [{ name: "codegraph_search", args: { query: "symbol", limit: 4 } }], "the query operation speaks the daemon's registered codegraph_search tool");
});

test("a daemon only the project's pid file names serves the search: no re-warm spawn, no CLI fallback (F2)", async (t) => {
	withoutChildEnv(t);
	// The live-daemon sync path claims a cross-session lease: it must live in the test's own scratch.
	withTempHome(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	// The registry stays empty: the daemon is named by the .codegraph/daemon.pid the CLI writes beside
	// its socket, the state report F2 caught, where every search answered "unavailable" from the daemon
	// path, spawned a doomed serve --mcp -p re-warm and fell back to the CLI.
	const home = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-pidfile-sockhome-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const registryDir = join(home, ".codegraph", "daemons");
	mkdirSync(registryDir, { recursive: true });
	const socketPath = nativeSocketPath(home);
	const server = fakeDaemonServer();
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	writeFileSync(join(cwd, ".codegraph", "daemon.pid"), JSON.stringify({ pid: process.pid, version: "fixture", socketPath, startedAt: 1 }));
	// The registry dir rides the tool option: a runner that snapshots homedir() at process
	// start never sees a HOME redirect made inside the test.
	t.after(() => resetDaemonRegistryMemo());
	resetDaemonRegistryMemo();
	
	const rewarmWarms: string[] = [];
	let warmCalls = 0;
	let runnerCalls = 0;
	const tool = createCodeGraphTool(async () => {
		runnerCalls += 1;
		return { stdout: "cli", stderr: "" };
	}, {
		registryDir,
		// The production lazy re-warm decision, with the serve --mcp -p it would spawn counted in its place.
		rewarm: (project) => maybeRewarm(project, async (daemonProject) => {
			rewarmWarms.push(daemonProject);
			return true;
		}, registryDir),
		warm: async () => {
			warmCalls += 1;
			return true;
		},
		syncRun: syncNothing,
		// daemonExplore stays at its default: the production queryViaDaemon is the code under test.
	});
	
	const result = await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);
	
	assert.deepEqual(result.content, [{ type: "text", text: "daemon answer" }], "the search is answered through the pid file's daemon");
	assert.equal((result.details as { viaDaemon?: boolean }).viaDaemon, true);
	assert.deepEqual(rewarmWarms, [], "the daemon is alive, so the lazy re-warm spawns no serve --mcp -p");
	assert.equal(warmCalls, 0, "no warm-up stands between two daemon attempts");
	assert.equal(runnerCalls, 0, "no CLI fallback process is spawned");
});

test("CodeGraph tool registration exposes a single constrained custom tool", () => {
	const tools: Array<{ name: string; renderShell?: string; description?: string; promptSnippet?: string; promptGuidelines?: string[]; parameters: Record<string, unknown> }> = [];
	const pi = {
		registerTool(tool: { name: string; parameters: Record<string, unknown> }) {
			tools.push(tool);
		},
	} as unknown as ExtensionAPI;

	codeGraphTools(pi);

	assert.equal(tools.length, 1);
	assert.equal(tools[0]?.name, "codegraph");
	assert.equal(tools[0]?.renderShell, "self", "CodeGraph must not inherit Pi's painted Box");
	assert.deepEqual(tools[0]?.parameters, {
		type: "object",
		additionalProperties: false,
		required: ["operation"],
		properties: {
			operation: { type: "string", enum: ["query", "explore"] },
			query: { type: "string", minLength: 1, maxLength: 2_000 },
			limit: { type: "integer", minimum: 1, maximum: 20 },
		},
	});
	// The tool's own prompt states the contract its code enforces: two operations, and the
	// index brought up by the tool itself — never an init the model is asked to run.
	assert.doesNotMatch(tools[0]?.description ?? "", /init/i);
	assert.doesNotMatch(tools[0]?.promptSnippet ?? "", /init/i);
	const guidelines = tools[0]?.promptGuidelines ?? [];
	assert.ok(guidelines.length > 0);
	for (const guideline of guidelines) {
		assert.match(guideline, /codegraph/, "every guideline names the tool it refers to");
		assert.doesNotMatch(guideline, /this tool/i, 'no guideline says "this tool"');
	}
	assert.ok(guidelines.some((guideline) => /operation query for symbol search and operation explore for source plus call paths/.test(guideline)), "query is for symbols, explore for source plus call paths");
	assert.ok(guidelines.some((guideline) => /creates the index itself/.test(guideline)), "the tool creates the index itself when the workspace has none");
	assert.ok(guidelines.some((guideline) => /never run codegraph init or codegraph index from bash while an index exists/i.test(guideline)), "no bash re-index while an index exists");
});

testOnEveryPlatform("the first search of a prompt syncs and a later one inside the freshness window is served by it; only the search-window caches reset per prompt", async (t, platform) => {
	withoutChildEnv(t);
	withPlatform(t, platform);
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = {
		registerTool() {
			/* the registered tool's shape is covered above */
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => void) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;

	codeGraphTools(pi);

	assert.ok(handlers.has("before_agent_start"), "the search-window reset lives at the user-prompt boundary");
	assert.ok(handlers.has("session_start"), "session_start still prepares readiness");

	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const calls: string[][] = [];
	const syncRun = async (args: readonly string[]): Promise<boolean> => {
		calls.push([...args]);
		return true;
	};
	const ctx = { cwd } as ExtensionContext;
	assert.equal(await awaitSearchSync(cwd, ctx, syncRun), true);
	assert.equal(await awaitSearchSync(cwd, ctx, syncRun), false, "a search inside the freshness window is served by the prompt's last settled sync");
	assert.deepEqual(calls, [["sync", "-q"]]);
});

test("session_start ensures direct mcp exposure once per process, and a child session never does", (t) => {
	withoutChildEnv(t);
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = {
		registerTool() {
			/* the registered tool's shape is covered above */
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => void) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;

	codeGraphTools(pi);

	const sessionStart = handlers.get("session_start") as (event: unknown, ctx: unknown) => void;
	// A fresh git repo with no index and no marker: readiness plans nothing, so firing the
	// handler never spawns a real CodeGraph command.
	const ctx = { cwd: workspace(t) } as ExtensionContext;
	const exposureIo = (): { reads: string[]; writes: string[]; io: EnsureExposureIo } => {
		const reads: string[] = [];
		const writes: string[] = [];
		return {
			reads,
			writes,
			io: {
				read: (path) => {
					reads.push(path);
					return JSON.stringify({ mcpServers: { codegraph: { command: "codegraph", args: ["serve", "--mcp"] } } });
				},
				write: (path) => {
					writes.push(path);
				},
			},
		};
	};
	t.after(() => armExposureEnsureForTest(undefined));

	// Two distinct fixture agent homes: the read/write counts below hold only while the Pi
	// agent home and the Gentle Shell home resolve to different directories — a runner
	// environment that maps both overrides onto one directory collapses the two mcp.json
	// targets into one update.
	const piAgentHome = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-pihome-")));
	const shellAgentHome = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-shellhome-")));
	t.after(() => {
		rmSync(piAgentHome, { recursive: true, force: true });
		rmSync(shellAgentHome, { recursive: true, force: true });
	});
	const previousPiAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const previousShellAgentHome = process.env.GENTLE_SHELL_HOME;
	process.env.GENTLE_PI_AGENT_HOME = piAgentHome;
	process.env.GENTLE_SHELL_HOME = shellAgentHome;
	t.after(() => {
		if (previousPiAgentHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousPiAgentHome;
		if (previousShellAgentHome === undefined) delete process.env.GENTLE_SHELL_HOME;
		else process.env.GENTLE_SHELL_HOME = previousShellAgentHome;
	});

	// One armed spy spans both phases: re-arming between them resets the once-per-process
	// flag and would hide a child session that incorrectly consumed the parent's only
	// exposure attempt — with one spy, the parent counts prove the child consumed nothing.
	const exposure = exposureIo();
	armExposureEnsureForTest(exposure.io);
	// "reload" is the index-work-skipping event: the hook exists for the exposure ensure,
	// and a "startup" event would run the real install and update checks in the background
	// before readiness decides anything about this workspace.
	process.env.GENTLE_PI_AGENTS_CHILD = "1";
	sessionStart({ reason: "reload" }, ctx);
	sessionStart({ reason: "reload" }, ctx);
	assert.equal(exposure.reads.length, 0, "a child session never reads an agent mcp.json");
	delete process.env.GENTLE_PI_AGENTS_CHILD;

	// The parent session ensures exactly once against the SAME armed state: the first parent
	// start performs the only update attempt and the second is a per-process no-op.
	sessionStart({ reason: "reload" }, ctx);
	sessionStart({ reason: "reload" }, ctx);
	assert.equal(exposure.reads.length, 4, "each agent-home mcp.json is read once per update attempt (initial read plus the pre-publish re-verify)");
	assert.equal(exposure.writes.filter((path) => path.endsWith("mcp.json")).length, 2, "each agent-home mcp.json is written exactly once");
});

test("session_start writes the agent tool overlay into every config home once per process, and a child session never does", (t) => {
	withoutChildEnv(t);
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = {
		registerTool() {
			/* the registered tool shape is covered above */
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => void) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	codeGraphTools(pi);
	const sessionStart = handlers.get("session_start") as (event: unknown, ctx: unknown) => void;
	// A fresh git repo with no index and no marker: readiness plans nothing, so firing the
	// handler never spawns a real CodeGraph command.
	const ctx = { cwd: workspace(t) } as ExtensionContext;

	// Two distinct overlay homes: the Pi config home, and the Gentle Shell home, whose overlay
	// home is the gentle-ai folder next to its agent dir. The launcher marker is cleared so the
	// Shell home derives from GENTLE_SHELL_HOME alone.
	const piConfigHome = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-piconfig-")));
	const shellHome = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-shellhome-")));
	t.after(() => {
		rmSync(piConfigHome, { recursive: true, force: true });
		rmSync(shellHome, { recursive: true, force: true });
	});
	const previousPiConfigHome = process.env.GENTLE_PI_CONFIG_HOME;
	const previousShellHome = process.env.GENTLE_SHELL_HOME;
	const previousShellConfigHome = process.env.GENTLE_SHELL_CONFIG_HOME;
	process.env.GENTLE_PI_CONFIG_HOME = piConfigHome;
	process.env.GENTLE_SHELL_HOME = join(shellHome, ".gentle-shell", "agent");
	delete process.env.GENTLE_SHELL_CONFIG_HOME;
	t.after(() => {
		if (previousPiConfigHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previousPiConfigHome;
		if (previousShellHome === undefined) delete process.env.GENTLE_SHELL_HOME;
		else process.env.GENTLE_SHELL_HOME = previousShellHome;
		if (previousShellConfigHome === undefined) delete process.env.GENTLE_SHELL_CONFIG_HOME;
		else process.env.GENTLE_SHELL_CONFIG_HOME = previousShellConfigHome;
	});

	// The armed io answers the mcp.json read with no codegraph entry, so the only writes the
	// session start can attempt are those of the overlay.
	const writes: string[] = [];
	armExposureEnsureForTest({ read: () => "{}", write: (path) => { writes.push(path); } });
	t.after(() => armExposureEnsureForTest(undefined));

	// A child session never writes an overlay: the parent session owns the config.
	process.env.GENTLE_PI_AGENTS_CHILD = "1";
	sessionStart({ reason: "reload" }, ctx);
	sessionStart({ reason: "reload" }, ctx);
	delete process.env.GENTLE_PI_AGENTS_CHILD;
	assert.deepEqual(writes, [], "a child session never writes an overlay");

	// The parent session writes the overlay of each home exactly once; its second start is a no-op.
	sessionStart({ reason: "reload" }, ctx);
	sessionStart({ reason: "reload" }, ctx);
	const overlay = join("agent-overlays.d", "pi-codegraph.json");
	assert.deepEqual(writes, [join(piConfigHome, overlay), join(shellHome, ".gentle-shell", "gentle-ai", overlay)], "the overlay of each home is written exactly once, the Pi home first");
});

/** One stale Pi agent home behind an armed io that records every request and every definition write; the network answers from a one-file listing. Call after armSessionStartWiring, whose io it replaces. */
function armStaleAgentHome(t: test.TestContext): { agentHome: string; requests: string[]; restored: string[] } {
	const agentHome = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-stale-")));
	t.after(() => rmSync(agentHome, { recursive: true, force: true }));
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	process.env.GENTLE_PI_AGENT_HOME = agentHome;
	t.after(() => {
		if (previousAgentHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
	});
	const lf = String.fromCharCode(10);
	const stale = ["---", "name: explore", "tools:", "  - read", "  - codegraph", "---", "Prompt."].join(lf) + lf;
	const listing = JSON.stringify([{ name: "gentle-ai-explore.md", type: "file", download_url: "https://raw.test/gentle-ai-explore.md" }]);
	const requests: string[] = [];
	const restored: string[] = [];
	armExposureEnsureForTest({
		read: (path) => (path.endsWith(".md") ? stale : "{}"),
		write: (path, text) => {
			if (path.endsWith(".md")) restored.push(path + "=" + text);
		},
		list: (dir) => (dir === join(agentHome, "agents") ? ["gentle-ai-explore.md"] : undefined),
		fetch: async (url, method) => {
			requests.push(`${method} ${url}`);
			if (method === "HEAD") return new Response(null, { status: 200 });
			return new Response(url.endsWith("contents/assets/agents") ? listing : "pristine" + lf, { status: 200 });
		},
	});
	return { agentHome, requests, restored };
}

test("the version-update check restores an agent home whose definitions still list codegraph, after a connectivity probe", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	const cwd = workspace(t);
	const lf = String.fromCharCode(10);
	writeFileSync(join(cwd, "package.json"), "{}" + lf);
	const harness = armSessionStartWiring(t);
	// One stale Pi agent home: its only definition still carries the entry an earlier version
	// spliced in. The Shell home is not enumerated at all: the io reports it missing.
	const { agentHome, requests, restored } = armStaleAgentHome(t);
	const { notices } = harness.fire(cwd);
	await untilLine(restored, /=pristine/, 5_000);
	assert.deepEqual(requests, ["HEAD https://api.github.com/", "GET https://api.github.com/repos/Gentleman-Programming/gentle-shell/contents/assets/agents", "GET https://raw.test/gentle-ai-explore.md"], "connectivity is probed before the listing, and the listing before the download");
	assert.deepEqual(restored, [join(agentHome, "agents", "gentle-ai-explore.md") + "=pristine" + lf], "the upstream file replaces the stale definition in place");
	await awaitWarmTail(notices);
});

test("the pristine-restore check still runs when the version-update check itself fails", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	const cwd = workspace(t);
	const lf = String.fromCharCode(10);
	writeFileSync(join(cwd, "package.json"), "{}" + lf);
	const harness = armSessionStartWiring(t, {
		updateCheck: async () => {
			throw new Error("registry unreachable");
		},
	});
	const { requests, restored } = armStaleAgentHome(t);
	const { notices } = harness.fire(cwd);
	await untilLine(restored, /=pristine/, 5_000);
	assert.equal(restored.length, 1, "a failed version check never holds the restore back");
	assert.deepEqual(requests.slice(0, 2), ["HEAD https://api.github.com/", "GET https://api.github.com/repos/Gentleman-Programming/gentle-shell/contents/assets/agents"]);
	await awaitWarmTail(notices);
});

test("a child session never runs the pristine-restore check, even with a stale home armed", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	const cwd = workspace(t);
	const lf = String.fromCharCode(10);
	writeFileSync(join(cwd, "package.json"), "{}" + lf);
	const harness = armSessionStartWiring(t);
	const { requests, restored } = armStaleAgentHome(t);
	// The harness fires the handler as a parent; the child flag marks this one start.
	process.env.GENTLE_PI_AGENTS_CHILD = "1";
	harness.fire(cwd);
	delete process.env.GENTLE_PI_AGENTS_CHILD;
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.deepEqual(requests, [], "a child session never probes or fetches");
	assert.deepEqual(restored, [], "a child session never writes a definition");
});

test("a restore that fails inside the update-check callback never surfaces as an unhandled rejection", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	const cwd = workspace(t);
	const lf = String.fromCharCode(10);
	writeFileSync(join(cwd, "package.json"), "{}" + lf);
	const harness = armSessionStartWiring(t);
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	t.after(() => process.off("unhandledRejection", onUnhandled));
	armExposureEnsureForTest({ read: () => "{}", write: () => {}, list: () => {
		throw new Error("EACCES");
	} });
	const { notices } = harness.fire(cwd);
	await awaitWarmTail(notices);
	assert.deepEqual(unhandled, []);
});

test("the mcp.json exposure patch runs before the overlay is written", (t) => {
	withoutChildEnv(t);
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = {
		registerTool() {
			/* the registered tool shape is covered above */
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => void) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	codeGraphTools(pi);
	const sessionStart = handlers.get("session_start") as (event: unknown, ctx: unknown) => void;
	const ctx = { cwd: workspace(t) } as ExtensionContext;

	// Distinct homes, so each of the four writes names a different file: the two mcp.json
	// targets, then the two overlays.
	const piHome = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-pihome-")));
	const shellHome = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-shellhome-")));
	t.after(() => {
		rmSync(piHome, { recursive: true, force: true });
		rmSync(shellHome, { recursive: true, force: true });
	});
	const names = ["GENTLE_PI_AGENT_HOME", "GENTLE_PI_CONFIG_HOME", "GENTLE_SHELL_HOME", "GENTLE_SHELL_CONFIG_HOME"] as const;
	const previous = names.map((name) => process.env[name]);
	process.env.GENTLE_PI_AGENT_HOME = piHome;
	process.env.GENTLE_PI_CONFIG_HOME = piHome;
	process.env.GENTLE_SHELL_HOME = join(shellHome, ".gentle-shell", "agent");
	delete process.env.GENTLE_SHELL_CONFIG_HOME;
	t.after(() => {
		names.forEach((name, index) => {
			if (previous[index] === undefined) delete process.env[name];
			else process.env[name] = previous[index];
		});
	});

	// An mcp.json that still lacks the exposure field, so the exposure patch writes both of them.
	const mcpConfig = JSON.stringify({ mcpServers: { codegraph: { command: "codegraph", args: ["serve", "--mcp"] } } });
	const writes: string[] = [];
	armExposureEnsureForTest({ read: () => mcpConfig, write: (path) => { writes.push(path); } });
	t.after(() => armExposureEnsureForTest(undefined));

	sessionStart({ reason: "reload" }, ctx);
	const overlay = join("agent-overlays.d", "pi-codegraph.json");
	assert.deepEqual(writes, [
		join(piHome, "mcp.json"),
		join(shellHome, ".gentle-shell", "agent", "mcp.json"),
		join(piHome, overlay),
		join(shellHome, ".gentle-shell", "gentle-ai", overlay),
	], "each mcp.json is patched before either overlay is written");
});

test("a refresh already in flight is awaited, never duplicated", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	let runs = 0;
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const syncRun = async (): Promise<boolean> => {
		runs += 1;
		await gate;
		return true;
	};
	const ctx = { cwd } as ExtensionContext;
	const first = awaitSearchSync(cwd, ctx, syncRun);
	const second = awaitSearchSync(cwd, ctx, syncRun);
	release?.();
	assert.equal(await first, true);
	assert.equal(await second, true, "the second caller awaits the same in-flight refresh");
	assert.equal(runs, 1, "one refresh covers both callers");
});

testOnEveryPlatform("searches inside the sync freshness window pay one sync; an expired window syncs again", async (t, platform) => {
	withoutChildEnv(t);
	withPlatform(t, platform);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const calls: string[][] = [];
	const syncRun = async (args: readonly string[]): Promise<boolean> => {
		calls.push([...args]);
		return true;
	};
	// The window arithmetic is observable without one real minute of waiting: the clock moves
	// exactly as far as the window is long, the way the readiness budget tests drive it.
	let now = Date.now();
	const realNow = Date.now;
	Date.now = () => now;
	t.after(() => {
		Date.now = realNow;
	});
	const tool = createCodeGraphTool(async () => ({ stdout: "cli", stderr: "" }), {
		daemonExplore: daemonOk,
		rewarm: noRewarm,
		syncRun,
	});
	const ctx = { cwd } as ExtensionContext;

	const first = await tool.execute("test", { operation: "query", query: "one" }, undefined, undefined, ctx);
	assert.equal((first.details as { syncTriggered?: boolean }).syncTriggered, true, "the first search refreshes");
	const second = await tool.execute("test", { operation: "explore", query: "two" }, undefined, undefined, ctx);
	assert.equal((second.details as { syncTriggered?: boolean }).syncTriggered, undefined, "a search inside the window runs no sync of its own");
	assert.deepEqual(calls, [["sync", "-q"]], "one sync covers both searches inside the window");

	now += SYNC_FRESH_WINDOW_MS;
	const third = await tool.execute("test", { operation: "query", query: "three" }, undefined, undefined, ctx);
	assert.equal((third.details as { syncTriggered?: boolean }).syncTriggered, true, "the expired window refreshes again");
	assert.deepEqual(calls, [["sync", "-q"], ["sync", "-q"]]);
});

testOnEveryPlatform("a new user prompt ends the freshness window, so the first search of the next prompt syncs again", async (t, platform) => {
	withoutChildEnv(t);
	withPlatform(t, platform);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const calls: string[][] = [];
	const syncRun = async (args: readonly string[]): Promise<boolean> => {
		calls.push([...args]);
		return true;
	};
	const tool = createCodeGraphTool(async () => ({ stdout: "cli", stderr: "" }), {
		daemonExplore: daemonOk,
		rewarm: noRewarm,
		syncRun,
	});
	const ctx = { cwd } as ExtensionContext;

	const first = await tool.execute("test", { operation: "query", query: "one" }, undefined, undefined, ctx);
	assert.equal((first.details as { syncTriggered?: boolean }).syncTriggered, true, "the first search of a prompt refreshes");
	const second = await tool.execute("test", { operation: "query", query: "two" }, undefined, undefined, ctx);
	assert.equal((second.details as { syncTriggered?: boolean }).syncTriggered, undefined, "a later search of the same prompt stays inside the window");

	clearSearchWindow();
	const next = await tool.execute("test", { operation: "query", query: "three" }, undefined, undefined, ctx);
	assert.equal((next.details as { syncTriggered?: boolean }).syncTriggered, true, "the first search of the next prompt refreshes again");
	assert.deepEqual(calls, [["sync", "-q"], ["sync", "-q"]], "one sync per prompt boundary, not one per search");
});

test("the first search of a prompt beside a live, serving daemon spawns no sync; the daemon answers", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	// A live, answering daemon registered for this project: the same fixture the warm gate's
	// health probe speaks to, so the freshness gate's daemon answer is observable end to end.
	const home = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-daemonfresh-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const registryDir = join(home, ".codegraph", "daemons");
	mkdirSync(registryDir, { recursive: true });
	const socketPath = nativeSocketPath(home);
	const server = fakeDaemonServer();
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	writeFileSync(join(registryDir, "record.json"), JSON.stringify({ root: cwd, socketPath, startedAt: 1, pid: process.pid }));
	// The registry dir rides the tool option: a runner that snapshots homedir() at process
	// start never sees a HOME redirect made inside the test.
	t.after(() => resetDaemonRegistryMemo());
	resetDaemonRegistryMemo();
	let syncRuns = 0;
	const syncRun = async (args: readonly string[]): Promise<boolean> => {
		syncRuns += 1;
		return true;
	};
	const tool = createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
		registryDir,
		daemonExplore: daemonOk,
		rewarm: noRewarm,
		syncRun,
	});
	const ctx = { cwd } as ExtensionContext;

	// The prompt-first search: the per-prompt window was cleared, the daemon is live and serves,
	// and its recursive watcher already auto-syncs every save — no `sync -q` spawn may pay for it.
	const first = await tool.execute("test", { operation: "query", query: "one" }, undefined, undefined, ctx);
	assert.equal(syncRuns, 0, "a live, serving daemon answers the freshness miss: no sync spawn");
	assert.match(first.content[0].text, /daemon answer/);
	assert.equal((first.details as { viaDaemon?: boolean }).viaDaemon, true, "the search still answers through the daemon");
	assert.equal((first.details as { syncTriggered?: boolean }).syncTriggered, undefined, "no refresh of its own ran");

	// The daemon's answered health opened the freshness window: a second search of the same
	// prompt is served by that stamp even once the daemon is gone — no probe, no sync, no spawn.
	rmSync(join(registryDir, "record.json"), { force: true });
	resetDaemonRegistryMemo();
	const second = await tool.execute("test", { operation: "query", query: "two" }, undefined, undefined, ctx);
	assert.equal(syncRuns, 0, "the daemon-paid freshness window serves the rest of the prompt");
	assert.match(second.content[0].text, /daemon answer/);
});

test("the first search of a prompt with no live daemon still pays exactly one sync spawn", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	let syncRuns = 0;
	const syncRun = async (args: readonly string[]): Promise<boolean> => {
		syncRuns += 1;
		return true;
	};
	const tool = createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
		// A registry dir with no record: no daemon answers the freshness miss, so the sync runs
		// exactly as it did before the daemon gate existed.
		registryDir: join(cwd, "no-registry"),
		daemonExplore: daemonOk,
		rewarm: noRewarm,
		syncRun,
	});
	const ctx = { cwd } as ExtensionContext;

	const first = await tool.execute("test", { operation: "query", query: "one" }, undefined, undefined, ctx);
	assert.equal(syncRuns, 1, "no daemon to answer the freshness miss: exactly one sync spawn, as before");
	assert.match(first.content[0].text, /daemon answer/);
	assert.equal((first.details as { syncTriggered?: boolean }).syncTriggered, true, "the refresh covered the search");
});

test("the first search of a prompt beside a registered daemon whose pid is dead still pays exactly one sync spawn", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	// A registry record for this project whose process no longer exists: the record's pid is
	// dead, so the freshness credit answers not-alive and the refresh runs exactly as before.
	const home = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-deadpid-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const registryDir = join(home, ".codegraph", "daemons");
	mkdirSync(registryDir, { recursive: true });
	const deadPid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
	assert.ok(deadPid !== undefined);
	assert.throws(() => process.kill(deadPid, 0), "the fixture pid is dead");
	writeFileSync(join(registryDir, "record.json"), JSON.stringify({ root: cwd, socketPath: nativeSocketPath(home), startedAt: 1, pid: deadPid }));
	t.after(() => resetDaemonRegistryMemo());
	resetDaemonRegistryMemo();
	let syncRuns = 0;
	const syncRun = async (): Promise<boolean> => {
		syncRuns += 1;
		return true;
	};
	const tool = createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), { registryDir, daemonExplore: daemonOk, rewarm: noRewarm, syncRun });
	const ctx = { cwd } as ExtensionContext;

	const first = await tool.execute("test", { operation: "query", query: "one" }, undefined, undefined, ctx);
	assert.equal(syncRuns, 1, "a dead pid answers no freshness credit: exactly one sync spawn");
	assert.equal((first.details as { syncTriggered?: boolean }).syncTriggered, true, "the refresh covered the search");
});

test("consultCodegraphForMemoryGate: beside a live, serving daemon the consult's refresh is the daemon's, and the explore still runs", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const home = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-gatedaemon-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const registryDir = join(home, ".codegraph", "daemons");
	mkdirSync(registryDir, { recursive: true });
	const socketPath = nativeSocketPath(home);
	const server = fakeDaemonServer();
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	writeFileSync(join(registryDir, "record.json"), JSON.stringify({ root: cwd, socketPath, startedAt: 1, pid: process.pid }));
	t.after(() => resetDaemonRegistryMemo());
	resetDaemonRegistryMemo();
	let refreshes = 0;
	let explores = 0;
	const explore: DaemonExplore = async () => {
		explores += 1;
		return { status: "ok", text: "daemon answer" };
	};
	await consultCodegraphForMemoryGate(cwd, { cwd } as ExtensionContext, {
		registryDir,
		run: async () => {
			refreshes += 1;
			return true;
		},
		explore,
	});
	assert.equal(refreshes, 0, "the live daemon's answered probe pays the consult's freshness: no refresh spawn");
	assert.equal(explores, 1, "the minimal explore still runs");
});

testOnEveryPlatform("an index replaced inside the freshness window is refreshed again, not served by the old generation", async (t, platform) => {
	withoutChildEnv(t);
	withPlatform(t, platform);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const calls: string[][] = [];
	const syncRun = async (args: readonly string[]): Promise<boolean> => {
		calls.push([...args]);
		return true;
	};
	const tool = createCodeGraphTool(async () => ({ stdout: "cli", stderr: "" }), {
		daemonExplore: daemonOk,
		rewarm: noRewarm,
		syncRun,
	});
	const ctx = { cwd } as ExtensionContext;

	await tool.execute("test", { operation: "query", query: "one" }, undefined, undefined, ctx);

	// The index is rebuilt wholesale mid-prompt (a readiness reindex after an update, an
	// explicit override rebuild): the new .codegraph directory is a different generation,
	// and freshness paid against the replaced one must not serve it.
	rmSync(join(cwd, ".codegraph"), { recursive: true, force: true });
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const second = await tool.execute("test", { operation: "query", query: "two" }, undefined, undefined, ctx);
	assert.equal((second.details as { syncTriggered?: boolean }).syncTriggered, true, "the search over the replaced index refreshes it again");
	assert.deepEqual(calls, [["sync", "-q"], ["sync", "-q"]], "the replaced generation's settled sync buys no window");
});

testOnEveryPlatform("a sync settling after its index was replaced buys no freshness window", async (t, platform) => {
	withoutChildEnv(t);
	withPlatform(t, platform);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const noDaemon = { registryDir: join(cwd, "no-registry") };
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const held = async (): Promise<boolean> => {
		await gate;
		return true;
	};
	const ctx = { cwd } as ExtensionContext;

	const inFlight = awaitSearchSync(cwd, ctx, held, noDaemon);
	await settled();
	// The index directory is replaced wholesale while the sync is still settling: whatever
	// that sync wrote answered the old generation.
	rmSync(join(cwd, ".codegraph"), { recursive: true, force: true });
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	release?.();
	assert.equal(await inFlight, true, "the replaced-generation sync still covered the search it served");

	let runs = 0;
	const counting = async (): Promise<boolean> => {
		runs += 1;
		return true;
	};
	assert.equal(await awaitSearchSync(cwd, ctx, counting, noDaemon), true, "the next search refreshes: the obsolete completion opened no window");
	assert.equal(runs, 1, "exactly one more sync ran");
});

testOnEveryPlatform("a failed sync never marks the window fresh; the next search refreshes again", async (t, platform) => {
	withoutChildEnv(t);
	withPlatform(t, platform);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const noDaemon = { registryDir: join(cwd, "no-registry") };
	let mode: "fail" | "throw" | "ok" = "fail";
	const runs: string[] = [];
	const syncRun = async (): Promise<boolean> => {
		runs.push(mode);
		if (mode === "fail") return false;
		if (mode === "throw") throw new Error("refresh exploded");
		return true;
	};
	const ctx = { cwd } as ExtensionContext;

	assert.equal(await awaitSearchSync(cwd, ctx, syncRun, noDaemon), true, "the failed refresh still covered its search");
	assert.equal(await awaitSearchSync(cwd, ctx, syncRun, noDaemon), true, "a failed sync buys no freshness: the next search refreshes again");
	assert.deepEqual(runs, ["fail", "fail"]);

	mode = "throw";
	assert.equal(await awaitSearchSync(cwd, ctx, syncRun, noDaemon), true, "the exploding refresh still covered its search");
	assert.deepEqual(runs, ["fail", "fail", "throw"], "an unexpected exception never marks fresh either");

	mode = "ok";
	assert.equal(await awaitSearchSync(cwd, ctx, syncRun, noDaemon), true, "the first successful sync refreshes");
	assert.equal(await awaitSearchSync(cwd, ctx, syncRun, noDaemon), false, "only a settled successful sync opens the window");
	assert.deepEqual(runs, ["fail", "fail", "throw", "ok"], "exactly one sync inside the fresh window");
});

testOnEveryPlatform("a caller that joins a failing in-flight refresh inherits its verdict, not freshness", async (t, platform) => {
	withoutChildEnv(t);
	withPlatform(t, platform);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const noDaemon = { registryDir: join(cwd, "no-registry") };
	let runs = 0;
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const syncRun = async (): Promise<boolean> => {
		runs += 1;
		await gate;
		return false;
	};
	const ctx = { cwd } as ExtensionContext;

	const first = awaitSearchSync(cwd, ctx, syncRun, noDaemon);
	const second = awaitSearchSync(cwd, ctx, syncRun, noDaemon);
	await settled();
	release?.();
	assert.equal(await first, true);
	assert.equal(await second, true, "the joiner awaits the same in-flight refresh");
	assert.equal(runs, 1, "one refresh covers both callers");

	assert.equal(await awaitSearchSync(cwd, ctx, syncRun, noDaemon), true, "the failed shared refresh bought no freshness for either caller");
	assert.equal(runs, 2, "the next search syncs again");
});

testOnEveryPlatform("a refresh that ran no sync of its own buys no freshness window", async (t, platform) => {
	withoutChildEnv(t);
	withPlatform(t, platform);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	// CodeGraph itself is writing this index right now (a live pid in its own writer lock):
	// the refresh runs no sync here and reports no failure — an outcome this session never
	// confirmed (the writer may still fail) must not open the freshness window, exactly like
	// a sync lease held by another session that ran nothing here either.
	writeFileSync(join(cwd, ".codegraph", "codegraph.lock"), String(process.pid));
	const runs: number[] = [];
	const syncRun = async (): Promise<boolean> => {
		runs.push(runs.length);
		return true;
	};
	const ctx = { cwd } as ExtensionContext;
	const noDaemon = { registryDir: join(cwd, "no-registry") };

	assert.equal(await awaitSearchSync(cwd, ctx, syncRun, noDaemon), true, "the writing-state refresh still covered its search");
	assert.equal(runs.length, 0, "another writer's live lock means this session runs no sync of its own");
	assert.equal(await awaitSearchSync(cwd, ctx, syncRun, noDaemon), true, "an unconfirmed refresh buys no freshness: the next search refreshes again");
	assert.equal(runs.length, 0, "the second search still runs nothing while the writer holds the lock");
});

test("awaitSearchSync: an unindexed workspace starts no doomed sync", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	const calls: string[][] = [];
	const syncRun = async (args: readonly string[]): Promise<boolean> => {
		calls.push([...args]);
		return true;
	};
	const ctx = { cwd } as ExtensionContext;
	assert.equal(await awaitSearchSync(cwd, ctx, syncRun), false, "nothing to refresh without an index");
	assert.equal(await awaitSearchSync(cwd, ctx, syncRun), false, "still nothing on a second call");
	await settled();
	assert.deepEqual(calls, [], "no sync, no doomed CLI processes per turn");
});

test("awaitSearchSync: an unexpected exception notifies instead of vanishing", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const notices: Array<{ text: string; level: string }> = [];
	const ctx = {
		cwd,
		hasUI: true,
		ui: { notify: (text: string, level: string) => notices.push({ text, level }) },
	} as unknown as ExtensionContext;
	await awaitSearchSync(cwd, ctx, async () => {
		throw new Error("boom: refresh exploded");
	});
	assert.equal(notices.length, 1, "one warning for one unexpected failure");
	assert.match(notices[0].text, /boom: refresh exploded/);
	assert.equal(notices[0].level, "warning");
});

test("the tool_call guard blocks bash codegraph index/init when an index exists and allows everything else", async (t) => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		registerTool() {
			/* the registered tool's shape is covered above */
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	codeGraphTools(pi);
	const guard = handlers.get("tool_call");
	assert.ok(typeof guard === "function", "the extension registers a tool_call guard");

	const indexed = workspace(t);
	await writeIndex(["init", indexed], { cwd: indexed, maxBuffer: 1 });
	const ctx = { cwd: indexed } as ExtensionContext;
	const previousOverride = process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	t.after(() => {
		if (previousOverride === undefined) delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
		else process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = previousOverride;
	});
	const verdict = (command: string, toolName = "bash") =>
		(guard as (event: unknown, ctx: unknown) => unknown)({ toolName, input: { command } }, ctx);

	for (const [command, toolName] of [
		["codegraph index .", "bash"],
		["codegraph init", "bash"],
		["  FOO=1 codegraph index", "bash"],
		["FOO=1 codegraph init", "bash_background"],
		["FOO=\"a b\" codegraph index .", "bash"],
		["cd . && codegraph index .", "bash"],
		["cd .; codegraph init", "bash"],
		["cd .\ncodegraph index .", "bash"],
	] as const) {
		const blocked = verdict(command, toolName) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blocked?.block, true, `${toolName}: ${command} is blocked`);
		assert.match(blocked?.reason ?? "", /an index already exists/);
		assert.match(blocked?.reason ?? "", /GENTLE_CODEGRAPH_ALLOW_INDEX=1/);
	}

	for (const command of ["codegraph sync", "codegraph unlock", "codegraph status", "codegraph indexer .", "rg foo", "FOO=\"a b\" codegraph sync", "echo \"codegraph index .\"", "cd . && codegraph status"]) {
		assert.equal(verdict(command), undefined, `${command} is allowed`);
	}
	assert.equal(verdict("codegraph index .", "read"), undefined, "only bash tools are guarded");

	const bare = workspace(t);
	assert.equal(
		(guard as (event: unknown, ctx: unknown) => unknown)({ toolName: "bash", input: { command: "codegraph index" } }, { cwd: bare } as ExtensionContext),
		undefined,
		"no index database: the first index is the legitimate init path",
	);

	// The literal leading assignment is the inline form of the override, recognized in the
	// detected command itself rather than only the parent process environment.
	assert.equal(verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=1 codegraph index ."), undefined, "the inline leading override allows the deliberate rebuild");
	assert.equal(verdict("FOO=1 GENTLE_CODEGRAPH_ALLOW_INDEX=1 codegraph init"), undefined, "the override counts anywhere in the leading assignment run");
	const refused = verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=0 codegraph index .") as { block?: boolean } | undefined;
	assert.equal(refused?.block, true, "only the exact =1 value overrides");
	assert.equal(verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=\"1\" codegraph index ."), undefined, "a quoted =1 is the same override value");
	const refusedQuoted = verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=\"0\" codegraph index .") as { block?: boolean } | undefined;
	assert.equal(refusedQuoted?.block, true, "only the exact quoted value 1 overrides");
	assert.equal(verdict("cd . && GENTLE_CODEGRAPH_ALLOW_INDEX=1 codegraph index ."), undefined, "the override on the rebuild command itself counts after a separator");
	const siblingOverride = verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=1 cd . && codegraph index .") as { block?: boolean } | undefined;
	assert.equal(siblingOverride?.block, true, "an override on an earlier command never leaks onto the rebuild after a separator");
	process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = "1";
	assert.equal(verdict("codegraph index ."), undefined, "the explicit override allows a deliberate rebuild");
});

test("the tool_call guard blocks re-index from a subdirectory session of an indexed repo", async (t) => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		registerTool() {
			/* the registered tool's shape is covered above */
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	codeGraphTools(pi);
	const guard = handlers.get("tool_call");
	assert.ok(typeof guard === "function", "the extension registers a tool_call guard");

	const root = workspace(t);
	await writeIndex(["init", root], { cwd: root, maxBuffer: 1 });
	const subdir = join(root, "packages", "inner");
	mkdirSync(subdir, { recursive: true });
	const previousOverride = process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	t.after(() => {
		if (previousOverride === undefined) delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
		else process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = previousOverride;
	});

	const verdictFrom = (cwd: string, command = "codegraph index") =>
		(guard as (event: unknown, ctx: unknown) => unknown)({ toolName: "bash", input: { command } }, { cwd } as ExtensionContext);

	const blocked = verdictFrom(subdir) as { block?: boolean; reason?: string } | undefined;
	assert.equal(blocked?.block, true, "a subdirectory session cannot rebuild the repo-root index");
	assert.match(blocked?.reason ?? "", /an index already exists/);

	process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = "1";
	assert.equal(verdictFrom(subdir), undefined, "the explicit override allows a deliberate rebuild from a subdirectory");
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;

	const bare = workspace(t);
	const bareSub = join(bare, "packages", "inner");
	mkdirSync(bareSub, { recursive: true });
	assert.equal(verdictFrom(bareSub), undefined, "no index anywhere: the first index stays the legitimate init path");
});

test("the tool_call guard judges a rebuild at the command's own target, not the caller's checkout", async (t) => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		registerTool() {
			/* the registered tool's shape is covered above */
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	codeGraphTools(pi);
	const guard = handlers.get("tool_call");
	assert.ok(typeof guard === "function", "the extension registers a tool_call guard");
	// The fixtures sit under a directory whose name has a space and every positional is
	// quoted: the target parse must keep each path one shell word, and a spaceless runner
	// temporary could never expose a half-parsed path.
	const { indexed, fresh } = await spacedWorkspaces(t);
	const previousOverride = process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	t.after(() => {
		if (previousOverride === undefined) delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
		else process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = previousOverride;
	});
	const shellQuoted = (path: string) => "'" + path + "'";
	const verdict = (command: string) =>
		(guard as (event: unknown, ctx: unknown) => unknown)({ toolName: "bash", input: { command } }, { cwd: indexed } as ExtensionContext);

	assert.equal(verdict("codegraph init " + shellQuoted(fresh)), undefined, "a positional target naming another checkout initializes that checkout, not this index");
	assert.equal(verdict("codegraph index " + shellQuoted(fresh)), undefined, "the index rebuild form takes the same positional target");
	assert.equal(verdict("codegraph init -y " + shellQuoted(fresh)), undefined, "flags come before the positional path");
	assert.equal((verdict("codegraph init") as { block?: boolean } | undefined)?.block, true, "a bare rebuild still targets the caller's indexed checkout");
	assert.equal((verdict("codegraph init " + shellQuoted(indexed)) as { block?: boolean } | undefined)?.block, true, "an explicit this-checkout target is the rebuild the guard exists for");
	const nested = join(indexed, "packages", "inner");
	mkdirSync(nested, { recursive: true });
	assert.equal((verdict("codegraph index " + shellQuoted(nested)) as { block?: boolean } | undefined)?.block, true, "a target inside this repo resolves to this repo's initialized index");
});

test("the guard reads a quoted positional target as one shell word", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);
	const { fresh } = await spacedWorkspaces(t);
	// Assembled from char codes: backslash literals are corruption-prone in generated code.
	const dquote = String.fromCharCode(34);
	const backslash = String.fromCharCode(92);
	assert.equal(verdict("codegraph init " + dquote + fresh + dquote), undefined, "a double-quoted path with spaces is one shell word naming the fresh checkout");
	assert.equal(
		verdict("codegraph init " + fresh.split(" ").join(backslash + " ")),
		undefined,
		"a backslash-escaped space keeps the target one word",
	);
	const unterminated = verdict("codegraph init '" + fresh) as { block?: boolean } | undefined;
	assert.equal(unterminated?.block, true, "an unterminated quote is a form the parser cannot place: it is judged at the caller's indexed checkout");
});

test("the rebuild target parse keeps a win32 path's separators and reads it as absolute", () => {
	// Assembled from char codes: backslash literals are corruption-prone in generated source.
	const backslash = String.fromCharCode(92);
	const winPath = (...parts: string[]): string => parts.join(backslash);
	const targetOf = (positional: string) => rebuildTargetDirForTest("codegraph index " + positional, undefined, "win32");

	const drive = winPath("C:", "Users", "me", "proj", "packages", "inner");
	assert.equal(targetOf(drive), drive, "an unquoted drive-absolute target keeps every separator and is placed without a caller directory");
	const unc = winPath("", "", "srv", "sh", "p");
	assert.equal(targetOf(unc), unc, "a UNC target is absolute on its own");
	const rooted = winPath("", "pkg", "inner");
	assert.equal(targetOf(rooted), rooted, "a target rooted to the current drive is absolute");
	assert.equal(targetOf("C:" + "inner"), undefined, "a drive-relative target is not absolute, and no caller directory leaves it unplaceable");
});

test("the rebuild target parse keeps POSIX escapes and quoted spaces intact on both path flavors", () => {
	// Assembled from char codes: backslash and quote literals are corruption-prone in source.
	const backslash = String.fromCharCode(92);
	const dquote = String.fromCharCode(34);
	const escapedSpace = "/tmp/a" + backslash + " b/c";
	assert.equal(
		rebuildTargetDirForTest("codegraph index " + escapedSpace, undefined, "linux"),
		"/tmp/a b/c",
		"POSIX still reads a backslash as an escape: an escaped space keeps the target one word",
	);
	const posixQuoted = "/tmp/a b/c";
	assert.equal(
		rebuildTargetDirForTest("codegraph init " + dquote + posixQuoted + dquote, undefined, "linux"),
		posixQuoted,
		"a double-quoted POSIX path with spaces is one shell word",
	);
	const winQuoted = "C:" + backslash + "Program Files" + backslash + "Gentle App";
	assert.equal(
		rebuildTargetDirForTest("codegraph init " + dquote + winQuoted + dquote, undefined, "win32"),
		winQuoted,
		"a double-quoted Windows path with spaces is one shell word and stays absolute",
	);
	const winUnquoted = "C:" + backslash + "Users" + backslash + "me";
	assert.equal(
		rebuildTargetDirForTest("codegraph index " + winUnquoted, undefined, "linux"),
		undefined,
		"the same unquoted tail parsed as POSIX stays a relative word: the POSIX escape is unchanged",
	);
});

test("the tool_call guard judges a rebuild by CodeGraph's own target rules, not the Git root", async (t) => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		registerTool() {
			/* the registered tool's shape is covered above */
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	codeGraphTools(pi);
	const guard = handlers.get("tool_call");
	assert.ok(typeof guard === "function", "the extension registers a tool_call guard");
	// The index lives in a subdirectory and the Git root above it carries none: the CLI
	// resolves `index [path]` exactly and a bare `index` at the caller's cwd, walking up
	// for the nearest initialized ancestor — never down or sideways from the Git root.
	const root = workspace(t);
	const sub = join(root, "packages", "inner");
	mkdirSync(sub, { recursive: true });
	await writeIndex(["init", sub], { cwd: sub, maxBuffer: 1 });
	const previousOverride = process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	t.after(() => {
		if (previousOverride === undefined) delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
		else process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = previousOverride;
	});
	const verdictFrom = (cwd: string, command: string) =>
		(guard as (event: unknown, ctx: unknown) => unknown)({ toolName: "bash", input: { command } }, { cwd } as ExtensionContext);

	assert.equal((verdictFrom(sub, "codegraph index") as { block?: boolean } | undefined)?.block, true, "a bare index from the initialized subdirectory resolves that subdirectory, not the unindexed Git root");
	assert.equal((verdictFrom(root, "codegraph index " + sub) as { block?: boolean } | undefined)?.block, true, "an explicit initialized target below the Git root is rebuilt exactly there");
	assert.equal((verdictFrom(sub, "codegraph init") as { block?: boolean } | undefined)?.block, true, "a bare init from the initialized subdirectory is judged at that same target");
	assert.equal(verdictFrom(root, "codegraph index"), undefined, "a bare index from the unindexed root finds no initialized ancestor above it: nothing existing is rebuilt");
	assert.equal(verdictFrom(root, "codegraph init"), undefined, "an init of the unindexed root creates the first index there: no existing index is rebuilt");
	const nonGit = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-nogit-")));
	t.after(() => rmSync(nonGit, { recursive: true, force: true }));
	await writeIndex(["init", nonGit], { cwd: nonGit, maxBuffer: 1 });
	assert.equal((verdictFrom(root, "codegraph index " + nonGit) as { block?: boolean } | undefined)?.block, true, "an initialized target outside any Git repository is rebuilt exactly there too");
});

/** The tool_call guard's verdict function over an indexed workspace, with the launch override
 * cleared for the test's lifetime: the guard's domain (existing index, no override). */
async function guardOnIndexedWorkspace(t: test.TestContext): Promise<(command: string, toolName?: string) => unknown> {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		registerTool() {
			/* the registered tool's shape is covered above */
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	codeGraphTools(pi);
	const guard = handlers.get("tool_call");
	const indexed = workspace(t);
	await writeIndex(["init", indexed], { cwd: indexed, maxBuffer: 1 });
	const previousOverride = process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	t.after(() => {
		if (previousOverride === undefined) delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
		else process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = previousOverride;
	});
	const ctx = { cwd: indexed } as ExtensionContext;
	return (command: string, toolName = "bash") =>
		(guard as (event: unknown, ctx: unknown) => unknown)({ toolName, input: { command } }, ctx);
}

/** A pair of Git workspaces under a directory whose name contains a space — the indexed one
 * carries a written index, the fresh one none. Rebuild-guard tests quote their positional
 * paths, and the space makes every quote load-bearing: a spaceless runner temporary could
 * never tell a parsed path from a half-parsed one. */
async function spacedWorkspaces(t: test.TestContext): Promise<{ indexed: string; fresh: string }> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-spaced-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const under = (name: string): string => {
		const dir = join(root, name);
		mkdirSync(dir, { recursive: true });
		execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
		return dir;
	};
	const indexed = under("indexed checkout");
	await writeIndex(["init", indexed], { cwd: indexed, maxBuffer: 1 });
	return { indexed, fresh: under("fresh checkout") };
}

test("the tool_call guard judges a rebuild from the directory the command list changed into", async (t) => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	codeGraphTools({
		registerTool() { /* the registered tool's shape is covered above */ },
		on(event, handler) { handlers.set(event, handler); },
	} as unknown as ExtensionAPI);
	const guard = handlers.get("tool_call");
	const { indexed, fresh } = await spacedWorkspaces(t);
	const previousOverride = process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	t.after(() => {
		if (previousOverride === undefined) delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
		else process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = previousOverride;
	});
	const verdictFrom = (cwd: string, command: string) =>
		(guard as (event: unknown, ctx: unknown) => unknown)({ toolName: "bash", input: { command } }, { cwd } as ExtensionContext);
	const shellQuoted = (path: string) => "'" + path + "'";

	assert.equal(verdictFrom(indexed, "cd " + shellQuoted(fresh) + " && codegraph init"), undefined, "an init run inside the unindexed sibling is that sibling's legitimate first init");
	assert.equal(verdictFrom(indexed, "cd " + shellQuoted(fresh) + " && codegraph index"), undefined, "the index form finds no initialized target at or above the sibling either");
	const reversed = verdictFrom(fresh, "cd " + shellQuoted(indexed) + " && codegraph init") as { block?: boolean; reason?: string } | undefined;
	assert.equal(reversed?.block, true, "an init run inside the indexed sibling would rebuild its index");
	assert.match(reversed?.reason ?? "", /an index already exists/);
	const unknowable = verdictFrom(fresh, "cd $TARGET && codegraph init") as { block?: boolean } | undefined;
	assert.equal(unknowable?.block, true, "a cd this walk cannot follow never leaves the caller's directory as proof the target is unindexed");
	assert.equal(verdictFrom(fresh, "cd $TARGET && GENTLE_CODEGRAPH_ALLOW_INDEX=1 codegraph init"), undefined, "the override on the rebuild itself still authorizes it");
});

test("the guard treats cd - as a directory change it cannot name", async (t) => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	codeGraphTools({
		registerTool() { /* the registered tool's shape is covered above */ },
		on(event, handler) { handlers.set(event, handler); },
	} as unknown as ExtensionAPI);
	const guard = handlers.get("tool_call");
	const indexed = workspace(t);
	await writeIndex(["init", indexed], { cwd: indexed, maxBuffer: 1 });
	const previousOverride = process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	t.after(() => {
		if (previousOverride === undefined) delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
		else process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = previousOverride;
	});
	const verdictFrom = (command: string) =>
		(guard as (event: unknown, ctx: unknown) => unknown)({ toolName: "bash", input: { command } }, { cwd: indexed } as ExtensionContext);

	// `cd -` means OLDPWD — a directory this walk cannot establish, never a child spelled "-":
	// an unknown directory never proves the target unindexed, so the rebuild is blocked.
	const verdict = verdictFrom("cd - && codegraph init") as { block?: boolean; reason?: string } | undefined;
	assert.equal(verdict?.block, true, "an OLDPWD cd leaves the rebuild's directory unknowable, not a child spelled -");
	assert.match(verdict?.reason ?? "", /an index already exists/);
});

test("the guard keeps the caller's directory when a conditional list skips its cd", async (t) => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	codeGraphTools({
		registerTool() { /* the registered tool's shape is covered above */ },
		on(event, handler) { handlers.set(event, handler); },
	} as unknown as ExtensionAPI);
	const guard = handlers.get("tool_call");
	const { indexed, fresh } = await spacedWorkspaces(t);
	const previousOverride = process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	t.after(() => {
		if (previousOverride === undefined) delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
		else process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = previousOverride;
	});
	const verdictFrom = (cwd: string, command: string) =>
		(guard as (event: unknown, ctx: unknown) => unknown)({ toolName: "bash", input: { command } }, { cwd } as ExtensionContext);
	const destination = "'" + indexed + "'";

	// An OR list whose left command certainly succeeds skips its cd: the init runs in the
	// caller's fresh checkout, and the skipped destination must not block that first init.
	assert.equal(verdictFrom(fresh, "true || cd " + destination + " && codegraph init"), undefined, "a skipped branch's destination is not the effective directory of the rebuild");
	// The branch that does run is still judged at its destination.
	const runs = verdictFrom(fresh, "false || cd " + destination + " && codegraph init") as { block?: boolean } | undefined;
	assert.equal(runs?.block, true, "a cd its branch reaches still moves the rebuild's directory");
	// An AND list whose left command certainly fails skips its cd — and the guarded rebuild with it.
	assert.equal(verdictFrom(fresh, "false && cd " + destination + " && codegraph init"), undefined, "a cd its branch skips moves nothing");
	// A branch this walk cannot evaluate leaves the directory unknowable, never the destination.
	const unknowable = verdictFrom(fresh, "grep -q x file || cd " + destination + " && codegraph init") as { block?: boolean } | undefined;
	assert.equal(unknowable?.block, true, "an unknowable branch never proves the rebuild unindexed");
	// The unconditional form is unchanged.
	const unconditional = verdictFrom(fresh, "cd " + destination + " && codegraph init") as { block?: boolean } | undefined;
	assert.equal(unconditional?.block, true, "the successful cd && form still judges the destination");
});

test("the guard judges a cd's failure path too, because a cd can fail and leave the shell where it was", async (t) => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	codeGraphTools({
		registerTool() { /* the registered tool's shape is covered above */ },
		on(event, handler) { handlers.set(event, handler); },
	} as unknown as ExtensionAPI);
	const guard = handlers.get("tool_call");
	const { indexed, fresh } = await spacedWorkspaces(t);
	const previousOverride = process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	t.after(() => {
		if (previousOverride === undefined) delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
		else process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = previousOverride;
	});
	const verdictFrom = (cwd: string, command: string) =>
		(guard as (event: unknown, ctx: unknown) => unknown)({ toolName: "bash", input: { command } }, { cwd } as ExtensionContext);
	const shellQuoted = (path: string) => "'" + path + "'";
	// A destination that is not there when the guard runs: whether it appears (or is created
	// by an earlier command) before the cd runs is beyond this walk, so neither outcome is
	// disproven and both paths stay live.
	const missing = join(fresh, "missing checkout");

	// The cd fails at run time, so bash stays in the caller's checkout and runs the ||
	// fallback there: an indexed caller is never proven safe by the missing destination.
	const fallback = verdictFrom(indexed, "cd " + shellQuoted(missing) + " || codegraph init") as { block?: boolean; reason?: string } | undefined;
	assert.equal(fallback?.block, true, "a cd that fails leaves the shell in the indexed checkout, where the || fallback rebuilds it");
	assert.match(fallback?.reason ?? "", /an index already exists/);
	// An unconditional separator reaches the next command on both paths - the destination when
	// the cd succeeded, the caller's checkout when it failed - so both are judged.
	const separated = verdictFrom(indexed, "cd " + shellQuoted(missing) + "; codegraph init") as { block?: boolean } | undefined;
	assert.equal(separated?.block, true, "a semicolon-reached rebuild is judged in every directory the cd can leave the shell in");
	// The same failed cd in an unindexed caller leaves the fallback a legitimate first init.
	assert.equal(verdictFrom(fresh, "cd " + shellQuoted(missing) + " || codegraph init"), undefined, "a failed cd keeps the shell in the unindexed checkout, so its fallback init is that checkout's first");
	// A || fallback behind a cd that does succeed never runs at all, and the failure path it
	// would owe is the caller's own unindexed checkout.
	assert.equal(verdictFrom(fresh, "cd " + shellQuoted(indexed) + " || codegraph init"), undefined, "the || fallback of a successful cd runs only in the caller's checkout, which holds no index here");
	// The && continuation runs only behind a cd that succeeded, so it is judged at the
	// destination alone: a missing destination still holds no index.
	assert.equal(verdictFrom(indexed, "cd " + shellQuoted(missing) + " && codegraph init"), undefined, "a cd that could fail never runs its && rebuild in the caller's checkout");
	// A cd into a fresh checkout that does succeed keeps judging (and allowing) its own init.
	assert.equal(verdictFrom(indexed, "cd " + shellQuoted(fresh) + " && codegraph init"), undefined, "a successful directory change into a fresh checkout still authorizes the first init there");
});

test("the guard keeps a pipeline's status unknowable unless every stage agrees", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);

	// Without pipefail the last stage's success is the pipeline's status; with it the earlier
	// failure decides. Both readings are live, so the || fallback is reachable and the indexed
	// checkout behind it must be checked.
	const mixed = verdict("false | true || codegraph init") as { block?: boolean; reason?: string } | undefined;
	assert.equal(mixed?.block, true, "a pipeline whose stages disagree has no provable status, so its || branch is reachable");
	assert.match(mixed?.reason ?? "", /an index already exists/);
	// A pipeline whose every stage holds the same status reports it under either reading, so
	// the branch behind it stays provably unreachable.
	assert.equal(verdict("true | true || codegraph init"), undefined, "an all-successful pipeline fails nowhere, so its || branch never runs");
	// Standalone commands keep pruning by their own certain status.
	assert.equal(verdict("true || codegraph init"), undefined, "a certain success still makes its || branch unreachable");
	const reached = verdict("false || codegraph init") as { block?: boolean } | undefined;
	assert.equal(reached?.block, true, "a certain failure still makes its || branch reach the rebuild");
});

/** The tool_call guard's verdict function over a spaced indexed/fresh checkout pair, with the
 * launch override cleared for the test's lifetime: the callers the pipeline and branch tests
 * judge a command list against. */
async function guardVerdicts(t: test.TestContext): Promise<{
	verdictFrom: (cwd: string, command: string) => unknown;
	indexed: string;
	fresh: string;
}> {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	codeGraphTools({
		registerTool() { /* the registered tool's shape is covered above */ },
		on(event, handler) { handlers.set(event, handler); },
	} as unknown as ExtensionAPI);
	const guard = handlers.get("tool_call");
	const { indexed, fresh } = await spacedWorkspaces(t);
	const previousOverride = process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	t.after(() => {
		if (previousOverride === undefined) delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
		else process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = previousOverride;
	});
	return {
		indexed,
		fresh,
		verdictFrom: (cwd, command) =>
			(guard as (event: unknown, ctx: unknown) => unknown)({ toolName: "bash", input: { command } }, { cwd } as ExtensionContext),
	};
}

test("the guard reads an adjacent |& as one pipeline separator", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);

	// `|&` pipes stderr into the next stage as well, so the stages are one pipeline: its first
	// stage certainly fails, no other reading proves the group's status, and the || continuation
	// therefore runs in the indexed checkout.
	const piped = verdict("false |& true | true || codegraph init") as { block?: boolean; reason?: string } | undefined;
	assert.equal(piped?.block, true, "a stage joined by |& belongs to the same pipeline, whose failure reaches the || continuation");
	assert.match(piped?.reason ?? "", /an index already exists/);
	// The two-stage form folds the same way.
	const direct = verdict("false |& true || codegraph init") as { block?: boolean } | undefined;
	assert.equal(direct?.block, true, "an adjacent |& folds both stages, so the failed first stage keeps the group's status unproven");
	// A lone & is still a background separator: the second true is a command of its own, and
	// its certain success makes the || branch unreachable.
	assert.equal(verdict("true & true || codegraph init"), undefined, "a separate background separator never joins a pipeline");
});

test("the guard decides a pipeline's reachability once, not stage by stage", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);

	// false fails, so the shell skips the whole && pipeline: none of its stages runs, and the
	// init joined to it by | never reaches any directory.
	assert.equal(verdict("false && true | codegraph init"), undefined, "a skipped pipeline runs none of its stages, whatever separator joins them");
	// A pipeline whose guard this walk cannot evaluate is still judged in full.
	const reached = verdict("grep -q x file && true | codegraph init") as { block?: boolean } | undefined;
	assert.equal(reached?.block, true, "an unknowable guard leaves the whole pipeline running, so its rebuild is judged");
});

test("the guard keeps a pipeline stage's cd out of the parent shell's directory", async (t) => {
	const { verdictFrom, indexed, fresh } = await guardVerdicts(t);
	const shellQuoted = (path: string) => "'" + path + "'";

	// Every stage of a pipeline runs in its own subshell, so without lastpipe the cd of the
	// last stage never moves the parent: the && init still runs in the indexed caller.
	const piped = verdictFrom(indexed, "true | cd " + shellQuoted(fresh) + " && codegraph init") as { block?: boolean; reason?: string } | undefined;
	assert.equal(piped?.block, true, "a cd inside a pipeline stage leaves the parent's indexed directory in place for the && rebuild");
	assert.match(piped?.reason ?? "", /an index already exists/);
	// A command outside any pipeline is the parent shell itself, so its cd still moves it.
	assert.equal(verdictFrom(indexed, "cd " + shellQuoted(fresh) + " && codegraph init"), undefined, "a cd outside a pipeline still moves the parent shell");
	// With lastpipe the stage's cd can reach the parent, so the destination stays a possible
	// directory for the continuation rather than being dropped.
	const lastpipe = verdictFrom(fresh, "true | cd " + shellQuoted(indexed) + " && codegraph init") as { block?: boolean } | undefined;
	assert.equal(lastpipe?.block, true, "a last-stage cd that lastpipe applies in the parent keeps the destination live");
});

test("the guard carries a skipped branch's directory and status forward", async (t) => {
	const { verdictFrom, indexed, fresh } = await guardVerdicts(t);
	const shellQuoted = (path: string) => "'" + path + "'";
	const missing = join(fresh, "missing checkout");

	// The cd fails at run time, so its && continuation never runs and the shell stays in the
	// indexed caller for the unconditional init after the semicolon.
	const skipped = verdictFrom(indexed, "cd " + shellQuoted(missing) + " && true; codegraph init") as { block?: boolean; reason?: string } | undefined;
	assert.equal(skipped?.block, true, "a skipped && command leaves the failed cd's directory live for the command after it");
	assert.match(skipped?.reason ?? "", /an index already exists/);
	// The skipped state keeps its own directory instead of inheriting the branch destination.
	const destination = verdictFrom(indexed, "cd " + shellQuoted(fresh) + " && true; codegraph init") as { block?: boolean } | undefined;
	assert.equal(destination?.block, true, "the cd's failure path keeps the indexed caller reachable for the unconditional init");
	// The && continuation alone still runs at the destination only, which holds no index.
	assert.equal(verdictFrom(indexed, "cd " + shellQuoted(missing) + " && codegraph init"), undefined, "a cd that could fail never runs its && rebuild in the caller's checkout");
});

test("the guard forms a conditional operator only from adjacent separators", async (t) => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	codeGraphTools({
		registerTool() { /* the registered tool's shape is covered above */ },
		on(event, handler) { handlers.set(event, handler); },
	} as unknown as ExtensionAPI);
	const guard = handlers.get("tool_call");
	const { indexed, fresh } = await spacedWorkspaces(t);
	const previousOverride = process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	t.after(() => {
		if (previousOverride === undefined) delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
		else process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = previousOverride;
	});
	const verdictFrom = (cwd: string, command: string) =>
		(guard as (event: unknown, ctx: unknown) => unknown)({ toolName: "bash", input: { command } }, { cwd } as ExtensionContext);
	const shellQuoted = (path: string) => "'" + path + "'";

	// Two background separators with a command between them are two separate `&`: the second
	// one introduces the cd, which runs unconditionally, and the init lands in the fresh
	// checkout behind the genuinely adjacent `&&` at the end of the list.
	assert.equal(
		verdictFrom(indexed, "true & false & cd " + shellQuoted(fresh) + " && codegraph init"),
		undefined,
		"the second & of `& cmd &` never combines with the first into &&",
	);
	// Control: a genuinely adjacent && still gates the branch — the cd runs behind the
	// certainly-failed false and the init is judged at the indexed destination.
	const gated = verdictFrom(fresh, "false || cd " + shellQuoted(indexed) + " && codegraph init") as { block?: boolean } | undefined;
	assert.equal(gated?.block, true, "an adjacent && after a running cd still forms the conditional");
});

test("a rebuild the walker proves unreachable never reaches the guard", async (t) => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	codeGraphTools({
		registerTool() { /* the registered tool's shape is covered above */ },
		on(event, handler) { handlers.set(event, handler); },
	} as unknown as ExtensionAPI);
	const guard = handlers.get("tool_call");
	const { indexed } = await spacedWorkspaces(t);
	const previousOverride = process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	t.after(() => {
		if (previousOverride === undefined) delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
		else process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = previousOverride;
	});
	const verdictFrom = (cwd: string, command: string) =>
		(guard as (event: unknown, ctx: unknown) => unknown)({ toolName: "bash", input: { command } }, { cwd } as ExtensionContext);

	// A rebuild its branch provably skips never runs, so it is not the caller's rebuild.
	assert.equal(verdictFrom(indexed, "false && codegraph init"), undefined, "an init behind a certainly-failed command cannot run");
	// A branch this walk cannot evaluate stays checked: the rebuild may still run.
	const unknownBranch = verdictFrom(indexed, "grep -q x file && codegraph init") as { block?: boolean } | undefined;
	assert.equal(unknownBranch?.block, true, "an unknowable branch never proves the rebuild unindexed");
});

test("the walker carries the last executed status past a branch the shell skips", async (t) => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	codeGraphTools({
		registerTool() { /* the registered tool's shape is covered above */ },
		on(event, handler) { handlers.set(event, handler); },
	} as unknown as ExtensionAPI);
	const guard = handlers.get("tool_call");
	const { indexed, fresh } = await spacedWorkspaces(t);
	const previousOverride = process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
	t.after(() => {
		if (previousOverride === undefined) delete process.env.GENTLE_CODEGRAPH_ALLOW_INDEX;
		else process.env.GENTLE_CODEGRAPH_ALLOW_INDEX = previousOverride;
	});
	const verdictFrom = (cwd: string, command: string) =>
		(guard as (event: unknown, ctx: unknown) => unknown)({ toolName: "bash", input: { command } }, { cwd } as ExtensionContext);
	const shellQuoted = (path: string) => "'" + path + "'";

	// The skipped false keeps the success of the true before it: the cd and the init both
	// run, and the first init in the fresh checkout must not be judged at the indexed caller.
	assert.equal(
		verdictFrom(indexed, "true || false && cd " + shellQuoted(fresh) + " && codegraph init"),
		undefined,
		"a skipped command's status never gates the branch after it",
	);
	// The same walk with the indexed destination: the cd runs there and the init is blocked.
	const atIndexed = verdictFrom(fresh, "true || false && cd " + shellQuoted(indexed) + " && codegraph init") as { block?: boolean; reason?: string } | undefined;
	assert.equal(atIndexed?.block, true, "the cd the skipped branch leaves running still moves the rebuild");
	assert.match(atIndexed?.reason ?? "", /an index already exists/);
});

test("the guard's inline override honors the last GENTLE_CODEGRAPH_ALLOW_INDEX assignment", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);
	const superseded = verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=1 GENTLE_CODEGRAPH_ALLOW_INDEX=0 codegraph index .") as { block?: boolean; reason?: string } | undefined;
	assert.equal(superseded?.block, true, "a trailing =0 leaves no override: the shell applies the last assignment, so the rebuild is blocked");
	assert.match(superseded?.reason ?? "", /an index already exists/);
	assert.equal(verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=0 GENTLE_CODEGRAPH_ALLOW_INDEX=1 codegraph index ."), undefined, "a trailing =1 is the override the command actually runs with");
});

test("the guard requires the inline override on every rebuild command in the list", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);
	const leaked = verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=1 codegraph index .; codegraph init .") as { block?: boolean; reason?: string } | undefined;
	assert.equal(leaked?.block, true, "the second rebuild carries no override of its own, so the whole shell call is blocked");
	assert.match(leaked?.reason ?? "", /an index already exists/);
	assert.equal(
		verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=1 codegraph index .; GENTLE_CODEGRAPH_ALLOW_INDEX=1 codegraph init ."),
		undefined,
		"a list where every rebuild carries its own override is the deliberate rebuild the override exists for",
	);
});

test("a rebuild carrying its own override is excluded from the target check", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);
	const fresh = workspace(t);
	assert.equal(
		verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=1 codegraph index .; codegraph init " + fresh),
		undefined,
		"the fresh init carries no override but rebuilds no index: the authorized sibling rebuild pays for itself",
	);
	const leaky = verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=1 codegraph index .; codegraph init .") as { block?: boolean } | undefined;
	assert.equal(leaky?.block, true, "a sibling rebuild without an override still blocks the list at its own indexed target");
});

test("the guard still detects rebuild commands hidden behind backslash-escaped quotes", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);
	// An escaped quote passes a literal quote to echo: the shell opens no quoted section, so
	// the semicolon after it separates a real second command. The pair is assembled from char
	// codes because a backslash-before-quote literal is corruption-prone in generated code.
	const escapedQuote = `${String.fromCharCode(92)}${String.fromCharCode(34)}`;
	const hidden = verdict(`echo ${escapedQuote} ; codegraph index .`) as { block?: boolean; reason?: string } | undefined;
	assert.equal(hidden?.block, true, "the rebuild behind the escaped quote is detected and blocked");
	assert.match(hidden?.reason ?? "", /an index already exists/);
	assert.equal(verdict(`echo ${escapedQuote} ; codegraph status`), undefined, "a non-rebuild command behind an escaped quote stays allowed");
});

test("the guard's inline override survives an unrelated assignment after it", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);
	assert.equal(
		verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=1 FOO=bar codegraph index ."),
		undefined,
		"an unrelated assignment between the override and the rebuild changes nothing: the authorized rebuild stays allowed",
	);
	const throughFoo = verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=1 FOO=bar GENTLE_CODEGRAPH_ALLOW_INDEX=0 codegraph init .") as { block?: boolean } | undefined;
	assert.equal(throughFoo?.block, true, "a trailing =0 reached through an unrelated assignment still removes the override: the last assignment to the variable wins");
	const superseded = verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=1 FOO=bar GENTLE_CODEGRAPH_ALLOW_INDEX=0 codegraph index .") as { block?: boolean; reason?: string } | undefined;
	assert.equal(superseded?.block, true, "a later assignment to the override variable itself still wins through the unrelated one");
	assert.match(superseded?.reason ?? "", /an index already exists/);
});

test("the guard strips shell line continuations before locating rebuild commands", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);
	// A backslash-newline pair is removed by the shell before parsing, so the scanner must
	// drop it too. Assembled from char codes because a backslash-before-newline literal
	// is corruption-prone in generated code.
	const continuation = String.fromCharCode(92) + String.fromCharCode(10);
	const bare = verdict("codegraph " + continuation + "index .") as { block?: boolean; reason?: string } | undefined;
	assert.equal(bare?.block, true, "a continued rebuild command is detected and blocked");
	assert.match(bare?.reason ?? "", /an index already exists/);
	const assigned = verdict("FOO=1 " + continuation + "codegraph index .") as { block?: boolean; reason?: string } | undefined;
	assert.equal(assigned?.block, true, "a continuation between a leading assignment and the rebuild verb is removed too");
	assert.equal(verdict("codegraph " + continuation + "status"), undefined, "a continued non-rebuild command stays allowed");
	const quoted = verdict("echo 'foo " + continuation + "bar'; codegraph index .") as { block?: boolean; reason?: string } | undefined;
	assert.equal(quoted?.block, true, "a backslash-newline inside single quotes stays content: the rebuild after the separator is still detected");
});
test("the guard keeps a pending operator across a continuation newline", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);
	const newline = String.fromCharCode(10);
	assert.equal(
		verdict("false &&" + newline + "codegraph init ."),
		undefined,
		"an init behind a provably-failed command never runs: the continuation newline keeps the && and the rebuild stays out of the walk",
	);
	assert.equal(
		verdict("true ||" + newline + "codegraph init ."),
		undefined,
		"an init behind a provably-skipped || branch never runs either: the continuation newline keeps the ||",
	);
	const ran = verdict("true &&" + newline + "codegraph init .") as { block?: boolean; reason?: string } | undefined;
	assert.equal(ran?.block, true, "an init behind a provably-run && branch runs: the continuation newline changes reachability, never the operator");
	assert.match(ran?.reason ?? "", /an index already exists/);
});

test("the guard keeps both outcomes of an unknown command for the branches behind it", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);
	const reachable = verdict("make build && true || codegraph init .") as { block?: boolean; reason?: string } | undefined;
	assert.equal(reachable?.block, true, "the init behind || can run (the unknown command may fail and skip the && stage): it is blocked");
	assert.match(reachable?.reason ?? "", /an index already exists/);
	const maybe = verdict("make build && codegraph init .") as { block?: boolean } | undefined;
	assert.equal(maybe?.block, true, "an init behind && after an unknown command can run too: still blocked");
});

test("the guard keeps literal quotes inside quoted override values", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);
	// Assembled from char codes: a quote-inside-quotes literal is corruption-prone.
	const dquote = String.fromCharCode(34);
	const squote = String.fromCharCode(39);
	const innerQuoted = "GENTLE_CODEGRAPH_ALLOW_INDEX=" + dquote + squote + "1" + squote + dquote + " codegraph index .";
	const blocked = verdict(innerQuoted) as { block?: boolean; reason?: string } | undefined;
	assert.equal(blocked?.block, true, "an override value of '1' (quotes included) is not the exact value 1: the rebuild stays blocked");
	assert.match(blocked?.reason ?? "", /an index already exists/);
	assert.equal(verdict("GENTLE_CODEGRAPH_ALLOW_INDEX=" + dquote + "1" + dquote + " codegraph index ."), undefined, "a plain quoted 1 is still the exact value 1 and authorizes");
});

test("the guard does not classify here-document bodies as rebuild commands", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);
	assert.equal(verdict("cat <<'EOF'\ncodegraph init\ncodegraph index .\nEOF"), undefined, "heredoc body lines are the command's input, not rebuilds");
	assert.equal(verdict("cat <<EOF\ncodegraph init\n"), undefined, "an unclosed heredoc body runs to the end of the input");
	assert.equal(verdict("cat <<-EOF\n\tcodegraph init\n\tEOF\ncodegraph status"), undefined, "a <<- delimiter with tab-indented body lines closes the body");
	assert.equal((verdict("cat <<EOF\nbody\nEOF\ncodegraph index .") as { block?: boolean } | undefined)?.block, true, "commands after the closing delimiter are still inspected");
	assert.equal((verdict("cat <<EOF; codegraph index .\nbody\nEOF") as { block?: boolean } | undefined)?.block, true, "a rebuild after the operator on the introducing line is still detected");
	assert.equal(verdict("cat <<< codegraph init"), undefined, "a here-string is one word of one command, never split into commands");
});

test("the guard ignores here-document operators inside Bash comments", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);
	assert.equal(
		(verdict("# uses <<EOF\ncodegraph index .") as { block?: boolean } | undefined)?.block,
		true,
		"a comment's << opens no here-document: the next line's rebuild still runs and is blocked",
	);
	assert.equal(
		(verdict("# don't <<EOF\ncodegraph index .") as { block?: boolean } | undefined)?.block,
		true,
		"quotes inside a comment are comment text: they open no quoted section and hide no rebuild",
	);
	assert.equal(
		(verdict("cat <<EOF # a trailing comment <<X\nbody\nEOF\ncodegraph index .") as { block?: boolean } | undefined)?.block,
		true,
		"a second << named only in a trailing comment reads no second body: the rebuild after the closing delimiter is seen",
	);
	assert.equal(verdict("echo codegraph # <<EOF"), undefined, "a comment after a non-rebuild command neither hides nor blocks anything");
	assert.equal(verdict("echo foo#bar <<EOF\ncodegraph index .\nEOF"), undefined, "a # mid-word starts no comment: the here-document body stays the command's input");
});

test("the guard keeps an escaped space inside the word: # after it starts no comment", async (t) => {
	const verdict = await guardOnIndexedWorkspace(t);
	// Assembled from char codes: a backslash-before-space literal is corruption-prone in generated code.
	const escapedSpace = String.fromCharCode(92) + " ";
	const newline = String.fromCharCode(10);
	// The escaped space keeps the word open, so the # after it is a literal argument and the
	// <<'EOF' operator is real: the body's example rebuild is the command's input, never a command.
	const escaped = verdict("cat foo" + escapedSpace + "#note <<'EOF'" + newline + "codegraph index ." + newline + "EOF");
	assert.equal(escaped, undefined, "an escaped space is not a comment boundary: the here-document body stays data");
	// The unescaped form is a real comment: its << opens nothing, so the next line's rebuild is a command.
	const commented = verdict("cat foo #note <<'EOF'" + newline + "codegraph index ." + newline + "EOF") as { block?: boolean } | undefined;
	assert.equal(commented?.block, true, "a real comment's operator opens nothing: the following rebuild runs and is blocked");
});

function writeCodeGraphPackage(binDir: string, scriptSource = "#!/usr/bin/env node\n"): string {
	const pkgRoot = join(binDir, "node_modules", "@colbymchenry", "codegraph");
	mkdirSync(pkgRoot, { recursive: true });
	const scriptTarget = join(pkgRoot, "npm-shim.js");
	writeFileSync(scriptTarget, scriptSource);
	writeFileSync(
		join(pkgRoot, "package.json"),
		JSON.stringify({
			name: "@colbymchenry/codegraph",
			version: "1.0.0",
			bin: { codegraph: "npm-shim.js" },
		}),
	);
	writeFileSync(
		join(binDir, "codegraph.cmd"),
		"@ECHO off\nnode \"%~dp0\\node_modules\\@colbymchenry\\codegraph\\npm-shim.js\" %*\n",
	);
	return scriptTarget;
}

/** Whether a PATH directory exposes a CodeGraph installation in any form the launcher cascade
 * consults: a native executable, a .cmd/.bat/.ps1 shim, or the npm package behind a shim. */
function exposesCodeGraphInstall(dir: string): boolean {
	if (["codegraph.exe", "codegraph.cmd", "codegraph.bat", "codegraph.ps1"].some((name) => existsSync(join(dir, name)))) return true;
	return existsSync(join(dir, "node_modules", "@colbymchenry", "codegraph"));
}

/** The host PATH without a single directory a CodeGraph installation could be resolved from, so
 * the fixture directory is the only place the cascade can find one. Every other directory stays:
 * the fixtures keep the host PATH on win32 because their shims are POSIX shell scripts there, and
 * the real `git` spawn every execute makes has to keep resolving from it. */
function hostPathWithoutCodeGraph(source: string): string {
	return source
		.split(";")
		.map((entry) => entry.trim().replace(/^"/, "").replace(/"$/, ""))
		.filter((entry) => entry.length > 0 && !exposesCodeGraphInstall(entry))
		.join(";");
}

function withWindowsPath(t: test.TestContext, path: string): void {
	const previousPath = process.env.PATH;
	const previousWindowsPath = process.env.Path;
	// POSIX keeps the fixture entries as the whole PATH. win32 cannot clobber it outright — the
	// fixture shims are POSIX shell scripts and `git` must keep resolving — so the host PATH is
	// appended only after every directory a host-installed CodeGraph could be resolved from is
	// dropped: a native codegraph.exe or npm shim left behind would preempt or outrank the entry
	// a fixture arms, which is exactly what these fixtures assert cannot happen.
	const windowsPath = process.platform === "win32"
		? [path, hostPathWithoutCodeGraph(previousWindowsPath ?? previousPath ?? "")].filter((entry) => entry.length > 0).join(";")
		: path;
	process.env.Path = windowsPath;
	process.env.PATH = windowsPath;
	t.after(() => {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
		if (previousWindowsPath === undefined) delete process.env.Path;
		else process.env.Path = previousWindowsPath;
	});
}

test("Windows shim helpers skip stale PATH shims before resolving the npm script", (t) => {
	const staleBinDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-stale-bin-")));
	const validBinDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-valid-bin-")));
	t.after(() => rmSync(staleBinDir, { recursive: true, force: true }));
	t.after(() => rmSync(validBinDir, { recursive: true, force: true }));
	writeFileSync(join(staleBinDir, "codegraph.cmd"), "@ECHO off\n");
	const stalePkgRoot = join(staleBinDir, "node_modules", "@colbymchenry", "codegraph");
	mkdirSync(stalePkgRoot, { recursive: true });
	writeFileSync(join(stalePkgRoot, "package.json"), JSON.stringify({ bin: { codegraph: "." } }));
	const scriptTarget = writeCodeGraphPackage(validBinDir);

	withWindowsPath(t, `${staleBinDir};${validBinDir}`);

	assert.equal(codeGraphNodeScript(join(staleBinDir, "codegraph.cmd")), undefined);
	assert.equal(findCodeGraphNodeScriptOnPath(), scriptTarget);
});

/** A backslash without a backslash literal: keeps the network-entry fixtures transport-safe. */
const NETWORK_BS = String.fromCharCode(92);

/** The UNC spelling of a local directory: the device-less prefix Windows resolves with no share
 * behind it, so a fixture behind it is genuinely reachable through a network-prefixed PATH entry
 * while no network is touched — the skip is under test, not the dead-share stall itself. */
function uncSpelling(dir: string): string {
	return NETWORK_BS + NETWORK_BS + "?" + NETWORK_BS + dir;
}

/** The PATH a spawn handed its child, whichever spelling the environment carries. */
function pathOfEnv(env: NodeJS.ProcessEnv | undefined): string | undefined {
	return env?.Path ?? env?.PATH;
}

/** Three fixture directories for the network-entry tests: a native executable, an npm shim package
 * answering "network", and a later local package echoing its argv. */
function networkSkipFixtures(t: test.TestContext): { nativeDir: string; shimDir: string; shimScript: string; localDir: string; localScript: string } {
	const nativeDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-unc-native-bin-")));
	const shimDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-unc-shim-bin-")));
	const localDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-unc-local-bin-")));
	for (const dir of [nativeDir, shimDir, localDir]) t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(nativeDir, "codegraph.exe"), "native-binary-placeholder");
	const shimScript = writeCodeGraphPackage(shimDir, "process.stdout.write('network entry answered');");
	const localScript = writeCodeGraphPackage(localDir, "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
	return { nativeDir, shimDir, shimScript, localDir, localScript };
}

/** The git interrogations a win32 PATH fixture's search still makes: the fixture scrubs
 * process.env.PATH, so the default git runner cannot resolve git on a POSIX host — the
 * fixture's subject is the resolver scan and the child's PATH, not the git interrogation. */
const fixtureGitRun = (args: readonly string[], at: string): string => {
	if (args.includes("--show-toplevel")) return at;
	if (args.includes("--is-inside-work-tree")) return "true";
	if (args.includes("--git-path")) return ".git/info/exclude";
	throw new Error("unexpected git interrogation: " + args.join(" "));
};

test("win32: a network PATH entry is never scanned — the native executable, shim and package behind it lose to a later local entry", async (t) => {
	withoutChildEnv(t);
	const { nativeDir, shimDir, localDir, localScript } = networkSkipFixtures(t);
	// The network entries come first: without the skip the native executable preempts everything and
	// the shim's package answers the scan — a different binary than a machine whose share is
	// reachable would ever run from the later local entry.
	withWindowsPath(t, [uncSpelling(nativeDir), uncSpelling(shimDir), localDir].join(";"));
	withPlatform(t, "win32");
	assert.equal(findCodeGraphNodeScriptOnPath(), localScript, "the package scan steps over both network entries and finds the local package");

	const cwd = workspace(t);
	clearCodegraphResolveCache();
	t.after(() => clearCodegraphResolveCache());
	const restore = armCodegraphEntryResolverForTest(() => ({ status: "miss" }));
	t.after(restore);
	const attempts: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
	const restoreExec = armCodegraphExecForTest((async (file: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
		attempts.push({ file, args, env: options.env });
		return { stdout: "answered", stderr: "" };
	}) as unknown as Parameters<typeof armCodegraphExecForTest>[0]);
	t.after(restoreExec);

	const result = await createCodeGraphTool(undefined, { ...cliFallbackSearch, gitRun: fixtureGitRun }).execute(
		"test",
		symbolQuery,
		undefined,
		undefined,
		{ cwd } as ExtensionContext,
	);
	assert.equal(result.content[0].text, "answered");
	assert.deepEqual(attempts.map((attempt) => [attempt.file, attempt.args[0]]), [[process.execPath, localScript]], "the native executable behind the network entry never preempts and the network package never serves: the local package script runs through the current executable");
	assert.deepEqual(
		(pathOfEnv(attempts[0]?.env) ?? "").split(";"),
		(process.env.Path ?? "").split(";").filter((entry) => !entry.startsWith(NETWORK_BS + NETWORK_BS)),
		"the run hands its child the PATH minus its network entries — nothing else drops, the order stays — so no bare-name lookup of the child can reach the share",
	);
});

test("win32: the same fixtures behind local PATH entries still win by PATH order — the skip touches network spellings only", async (t) => {
	withoutChildEnv(t);
	const { nativeDir, shimDir, shimScript, localDir } = networkSkipFixtures(t);
	withWindowsPath(t, [nativeDir, shimDir, localDir].join(";"));
	withPlatform(t, "win32");
	assert.equal(findCodeGraphNodeScriptOnPath(), shimScript, "the earlier local shim's package is found exactly as before");

	const cwd = workspace(t);
	clearCodegraphResolveCache();
	t.after(() => clearCodegraphResolveCache());
	const restore = armCodegraphEntryResolverForTest(() => ({ status: "miss" }));
	t.after(restore);
	const attempts: string[] = [];
	const restoreExec = armCodegraphExecForTest((async (file: string) => {
		attempts.push(file);
		return { stdout: "answered", stderr: "" };
	}) as unknown as Parameters<typeof armCodegraphExecForTest>[0]);
	t.after(restoreExec);

	const result = await createCodeGraphTool(undefined, { ...cliFallbackSearch, gitRun: fixtureGitRun }).execute(
		"test",
		symbolQuery,
		undefined,
		undefined,
		{ cwd } as ExtensionContext,
	);
	assert.equal(result.content[0].text, "answered");
	assert.deepEqual(attempts, [join(nativeDir, "codegraph.exe")], "the earlier local native executable preempts the local shim exactly as before");
});

test("Windows shim helpers resolve quoted PATH entries in order without stripping unmatched quotes", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-quoted-bin-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const firstBin = join(root, "Program Files", "nodejs");
	const secondBin = join(root, "other-bin");
	const firstScript = writeCodeGraphPackage(firstBin);
	const secondScript = writeCodeGraphPackage(secondBin);
	withWindowsPath(t, `"${firstBin}";${secondBin}`);

	assert.equal(findCodeGraphNodeScriptOnPath(), firstScript);
	for (const [path, expected] of [
		[`${firstBin};"${secondBin}"`, firstScript],
		[`"${firstBin};${secondBin}`, secondScript],
		[`${firstBin}";${secondBin}`, secondScript],
		[`${secondBin};"${firstBin}"`, secondScript],
	]) {
		process.env.Path = path;
		process.env.PATH = path;
		assert.equal(findCodeGraphNodeScriptOnPath(), expected);
	}
});

test("Windows launcher passes command metacharacters as one literal argv value", async (t) => {
	withoutChildEnv(t);
	const binDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-bin-")));
	t.after(() => rmSync(binDir, { recursive: true, force: true }));
	const entryScript = writeCodeGraphPackage(binDir, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
	// A workspace path carrying a literal metacharacter: "&" splits a command under any
	// shell reinterpretation, so the child receiving the path as ONE argv value is the
	// no-shell proof the test title names.
	const metacharHolder = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-metachar-")));
	t.after(() => rmSync(metacharHolder, { recursive: true, force: true }));
	const cwd = join(metacharHolder, "a&b");
	mkdirSync(cwd);
	execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore" });
	if (process.platform !== "win32") {
		const gitShim = join(binDir, "git");
		writeFileSync(gitShim, "#!/bin/sh\nprintf '%s\\n' \"$PWD\"\n");
		chmodSync(gitShim, 0o755);
	}
	withWindowsPath(t, binDir);

	const previousPlatform = process.platform;
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	t.after(() => Object.defineProperty(process, "platform", { configurable: true, value: previousPlatform }));
	// The pinned entry keeps the real process boundary under test on every host: the resolver
	// answers process.execPath + the fixture's npm-shim.js, so no CodeGraph installation is
	// needed and the handcrafted .cmd's rejection cannot skip the spawn.
	const restoreResolver = armCodegraphEntryResolverForTest(() => ({ status: "entry", entry: { node: process.execPath, script: entryScript } }));
	t.after(restoreResolver);

	const result = await createCodeGraphTool(undefined, cliFallbackSearch).execute(
		"test",
		{ operation: "query", query: "symbol" },
		undefined,
		undefined,
		{ cwd } as ExtensionContext,
	);

	assert.deepEqual(result.content, [{
		type: "text",
		text: JSON.stringify(queryArguments(cwd)),
	}]);
	assert.equal(existsSync(join(cwd, "shell-injection.txt")), false);
});

/** The POSIX-host stand-in for git under a clobbered PATH: every git interrogation answers with
 * the cwd itself, the way the Windows-launcher fixture above does. */
function writePwdGitShim(binDir: string): void {
	if (process.platform === "win32") return;
	writeFileSync(join(binDir, "git"), "#!/bin/sh\nprintf '%s\\n' \"$PWD\"\n");
	chmodSync(join(binDir, "git"), 0o755);
}

/** Two fixture bin directories in Windows PATH order without breaking real spawns: the
 * Windows scans read env.Path (";"-joined, the fixture order under test), while real
 * process spawning keeps working — native Windows appends the host PATH after the
 * fixtures, POSIX keeps its own host PATH untouched for git and the test seam stubs
 * every codegraph spawn. */
function withWindowsOrderedBins(t: test.TestContext, nativeDir: string, shimDir: string): void {
	const previousPath = process.env.PATH;
	const previousWindowsPath = process.env.Path;
	if (process.platform === "win32") {
		process.env.Path = `${nativeDir};${shimDir};${previousWindowsPath ?? previousPath ?? ""}`;
		process.env.PATH = process.env.Path;
	} else {
		process.env.Path = `${nativeDir};${shimDir}`;
	}
	t.after(() => {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
		if (previousWindowsPath === undefined) delete process.env.Path;
		else process.env.Path = previousWindowsPath;
	});
}
/** A bin dir whose two spawn targets answer differently, so which path ran is one observable
 * string: the package-scan target (npm-shim.js) prints scan:<argv>, while the direct-entry
 * target (dist/cli.js, the file T1's resolver proves) prints direct:<argv>. */
function writeCompetingTargetsBin(t: test.TestContext): { binDir: string; entryScript: string } {
	const binDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-compete-bin-")));
	t.after(() => rmSync(binDir, { recursive: true, force: true }));
	const pkgRoot = join(binDir, "node_modules", "@colbymchenry", "codegraph");
	mkdirSync(join(pkgRoot, "dist"), { recursive: true });
	const echo = (prefix: string) => "process.stdout.write(" + JSON.stringify(prefix) + " + JSON.stringify(process.argv.slice(2)));\n";
	const entryScript = join(pkgRoot, "dist", "cli.js");
	writeFileSync(entryScript, echo("direct:"));
	writeFileSync(join(pkgRoot, "npm-shim.js"), echo("scan:"));
	writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ bin: { codegraph: "npm-shim.js" } }));
	// A scan anchor the per-call fallback can find; the armed resolver bypasses its parsing, so
	// any plain non-npm content serves.
	writeFileSync(join(binDir, "codegraph.cmd"), "rem scan-anchor shim\n");
	return { binDir, entryScript };
}

test("win32: the ENOENT fallback spawns the resolver's entry directly, ahead of the package scan", async (t) => {
	withoutChildEnv(t);
	const { binDir, entryScript } = writeCompetingTargetsBin(t);
	writePwdGitShim(binDir);
	const cwd = workspace(t);
	// The PATH is clobbered while the platform is still the host's own, like the launcher test
	// above: a win32-pinned clobber would join PATH with ";" and leave the host's real codegraph
	// reachable through the intact later ":"-entries.
	withWindowsPath(t, binDir);
	withPlatform(t, "win32");
	const restore = armCodegraphEntryResolverForTest(() => ({ status: "entry", entry: { node: process.execPath, script: entryScript } }));
	t.after(restore);

	const result = await createCodeGraphTool(undefined, cliFallbackSearch).execute(
		"test",
		{ operation: "query", query: "symbol" },
		undefined,
		undefined,
		{ cwd } as ExtensionContext,
	);

	assert.equal(result.content[0].text, "direct:" + JSON.stringify(queryArguments(cwd)), "the resolved entry answers, not the package-scan target");
});

test("win32: repeated ENOENT fallbacks consult the resolver, never a fresh PATH scan", async (t) => {
	withoutChildEnv(t);
	// No codegraph.cmd and no package anywhere on this PATH: the per-call scan can never answer,
	// so only the resolver's (process-lifetime cached, T1) entry can — a rescan cannot succeed.
	const binDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-empty-bin-")));
	t.after(() => rmSync(binDir, { recursive: true, force: true }));
	writePwdGitShim(binDir);
	const cwd = workspace(t);
	withWindowsPath(t, binDir);
	withPlatform(t, "win32");
	const entryScript = join(binDir, "direct-entry.js");
	writeFileSync(entryScript, "process.stdout.write(\"stable answer\");\n");
	let consultations = 0;
	const restore = armCodegraphEntryResolverForTest(() => {
		consultations += 1;
		return { status: "entry", entry: { node: process.execPath, script: entryScript } };
	});
	t.after(restore);

	const tool = createCodeGraphTool(undefined, cliFallbackSearch);
	const ctx = { cwd } as ExtensionContext;
	for (let run = 1; run <= 3; run += 1) {
		const result = await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, ctx);
		assert.equal(result.content[0].text, "stable answer", `fallback ${run} is answered by the resolver entry`);
	}
	assert.equal(consultations, 3, "every failure consults the resolver; the once-per-process scan lives inside its cache");
});

test("win32: a rejected first shim never falls through to the package scan", async (t) => {
	withoutChildEnv(t);
	const binDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-rejected-bin-")));
	t.after(() => rmSync(binDir, { recursive: true, force: true }));
	writeCodeGraphPackage(binDir, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
	writePwdGitShim(binDir);
	const cwd = workspace(t);
	withWindowsPath(t, binDir);
	withPlatform(t, "win32");
	clearCodegraphResolveCache();
	t.after(() => clearCodegraphResolveCache());

	// What the real resolver proves on win32 for a shim shaped like writeCodeGraphPackage's
	// (an invocation line npm never writes): the first shim exists and nothing about it can
	// be reproduced — a rejection, not a miss. Armed because the real resolution needs a
	// Windows filesystem to see the shim at all; the lib suite pins the rejection itself.
	const restore = armCodegraphEntryResolverForTest(() => ({ status: "rejected" }));
	t.after(restore);
	// The bare spawn is stubbed too: withWindowsPath keeps the host PATH after the fixture
	// directory, so a host-installed codegraph.exe must never actually run — the seam
	// records the attempted commands and answers the runtime-level miss itself.
	const attempts: string[] = [];
	const restoreExec = armCodegraphExecForTest((async (file: string) => {
		attempts.push(file);
		throw Object.assign(new Error("spawn codegraph ENOENT"), { code: "ENOENT" });
	}) as unknown as Parameters<typeof armCodegraphExecForTest>[0]);
	t.after(restoreExec);

	const result = await createCodeGraphTool(undefined, cliFallbackSearch).execute(
	"test",
	{ operation: "query", query: "symbol" },
	undefined,
	undefined,
	{ cwd } as ExtensionContext,
	);
	// The package beside the rejected shim would happily answer the scan — substituting it
	// would drop the shim's own invocation — so the cascade must refuse it and end at the
	// bare spawn, which stays a runtime-level miss nothing turns into an answer.
	assert.match(result.content[0].text, /CodeGraph is unavailable/);
	assert.equal((result.details as { status?: string }).status, "unavailable");
	assert.deepEqual(attempts, ["codegraph"], "the rejected shim ends the cascade at the bare codegraph spawn, which stays a miss");
});
test("win32: the first matching executable on PATH wins — a native codegraph.exe over a later npm shim", async (t) => {
	withoutChildEnv(t);
	const nativeDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-native-bin-")));
	const shimDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-later-shim-bin-")));
	t.after(() => rmSync(nativeDir, { recursive: true, force: true }));
	t.after(() => rmSync(shimDir, { recursive: true, force: true }));
	// A native install and an npm shim that would answer differently: which binary runs
	// must follow PATH order, not the cascade's shape. The exec seam answers, so no
	// fixture binary ever executes on any host.
	writeFileSync(join(nativeDir, "codegraph.exe"), "native-binary-placeholder\n");
	const script = writeCodeGraphPackage(shimDir, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
	const cwd = workspace(t);
	withWindowsOrderedBins(t, nativeDir, shimDir);
	withPlatform(t, "win32");
	clearCodegraphResolveCache();
	t.after(() => clearCodegraphResolveCache());
	const restore = armCodegraphEntryResolverForTest(() => ({
		status: "entry",
		entry: { node: process.execPath, script },
	}));
	t.after(restore);
	const attempts: string[] = [];
	const restoreExec = armCodegraphExecForTest((async (file: string) => {
		attempts.push(file);
		return { stdout: "answered", stderr: "" };
	}) as unknown as Parameters<typeof armCodegraphExecForTest>[0]);
	t.after(restoreExec);

	const result = await createCodeGraphTool(undefined, cliFallbackSearch).execute(
		"test",
		{ operation: "query", query: "symbol" },
		undefined,
		undefined,
		{ cwd } as ExtensionContext,
	);
	assert.equal(result.content[0].text, "answered");
	assert.deepEqual(attempts, [join(nativeDir, "codegraph.exe")], "the earlier native executable serves the command; the npm shim behind it never runs");
});

test("win32: a valid npm shim in an earlier directory still outranks a later native codegraph.exe", async (t) => {
	withoutChildEnv(t);
	const nativeDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-later-native-bin-")));
	const shimDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-shim-bin-")));
	t.after(() => rmSync(nativeDir, { recursive: true, force: true }));
	t.after(() => rmSync(shimDir, { recursive: true, force: true }));
	writeFileSync(join(nativeDir, "codegraph.exe"), "native-binary-placeholder\n");
	const script = writeCodeGraphPackage(shimDir, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
	const cwd = workspace(t);
	withWindowsOrderedBins(t, shimDir, nativeDir);
	withPlatform(t, "win32");
	clearCodegraphResolveCache();
	t.after(() => clearCodegraphResolveCache());
	const restore = armCodegraphEntryResolverForTest(() => ({
		status: "entry",
		entry: { node: process.execPath, script },
	}));
	t.after(restore);
	const attempts: string[] = [];
	const restoreExec = armCodegraphExecForTest((async (file: string) => {
		attempts.push(file);
		return { stdout: "answered", stderr: "" };
	}) as unknown as Parameters<typeof armCodegraphExecForTest>[0]);
	t.after(restoreExec);

	const result = await createCodeGraphTool(undefined, cliFallbackSearch).execute(
		"test",
		{ operation: "query", query: "symbol" },
		undefined,
		undefined,
		{ cwd } as ExtensionContext,
	);
	assert.equal(result.content[0].text, "answered");
	assert.deepEqual(
		attempts,
		[process.execPath],
		"the earlier shim's resolved entry serves the command; the later native executable never preempts it",
	);
});

test("win32: a genuine miss keeps the cascade: no shim, no scan anchor, unavailable", async (t) => {
	withoutChildEnv(t);
	const binDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-miss-bin-")));
	t.after(() => rmSync(binDir, { recursive: true, force: true }));
	// The package without its shim: no codegraph.cmd anywhere on the fixture PATH, so the
	// resolution is a genuine miss (nothing was rejected) and the per-call scan keeps its
	// turn, finding no anchor to expand.
	writeCodeGraphPackage(binDir, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
	rmSync(join(binDir, "codegraph.cmd"));
	writePwdGitShim(binDir);
	const cwd = workspace(t);
	withWindowsPath(t, binDir);
	withPlatform(t, "win32");
	clearCodegraphResolveCache();
	t.after(() => clearCodegraphResolveCache());
	// The miss is asserted on an isolated PATH a developer's installed shim can never
	// enter, so the assertion means the same thing on every host.
	assert.equal(
		resolveCodegraphShimState({ platform: () => "win32", pathEnv: () => binDir, arch: () => process.arch, realpath: (path) => realpathSync.native(path), exists: (path) => existsSync(path), read: (path) => readFileSync(path, "utf8") }).status,
		"miss",
		"no shim on the isolated PATH resolves to a miss",
	);
	// The exec seam records every spawn the cascade attempts without ever launching an
	// executable a host PATH could still expose.
	let attempts = 0;
	const restoreExec = armCodegraphExecForTest((async () => {
		attempts += 1;
		throw Object.assign(new Error("spawn codegraph ENOENT"), { code: "ENOENT" });
	}) as unknown as Parameters<typeof armCodegraphExecForTest>[0]);
	t.after(restoreExec);

	const result = await createCodeGraphTool(undefined, cliFallbackSearch).execute(
	"test",
	{ operation: "query", query: "symbol" },
	undefined,
	undefined,
	{ cwd } as ExtensionContext,
	);
	assert.match(result.content[0].text, /CodeGraph is unavailable/);
	assert.equal((result.details as { status?: string }).status, "unavailable");
	assert.ok(attempts >= 1, "the cascade did attempt its spawns; the armed seam launched nothing");
});

test("POSIX: a bare-codegraph ENOENT stays unavailable — no resolver consultation, no package scan", async (t) => {
	withoutChildEnv(t);
	// The pinned platform only steers the branch; the bare spawn itself must still ENOENT the
	// way it does on a real POSIX host — the seam makes that observable under any runtime (bun
	// on Windows would otherwise run the fixture shim through cmd.exe and answer).
	const restoreExec = armCodegraphExecForTest((async () => {
		throw Object.assign(new Error("spawn codegraph ENOENT"), { code: "ENOENT" });
	}) as unknown as Parameters<typeof armCodegraphExecForTest>[0]);
	t.after(restoreExec);
	const binDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-posix-bin-")));
	t.after(() => rmSync(binDir, { recursive: true, force: true }));
	writeCodeGraphPackage(binDir, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
	writePwdGitShim(binDir);
	const cwd = workspace(t);
	withWindowsPath(t, binDir);
	withPlatform(t, "linux");
	const restore = armCodegraphEntryResolverForTest(() => {
		throw new Error("the resolver is a win32-only consultation (S11)");
	});
	t.after(restore);

	const result = await createCodeGraphTool(undefined, cliFallbackSearch).execute(
		"test",
		{ operation: "query", query: "symbol" },
		undefined,
		undefined,
		{ cwd } as ExtensionContext,
	);

	assert.match(result.content[0].text, /CodeGraph is unavailable/);
	assert.equal((result.details as { status?: string }).status, "unavailable");
});

/** The leading flags the macOS bundle's own bin/codegraph passes to its node (S4). */
const MAC_NODE_ARGS = ["--liftoff-only", "--disable-warning=ExperimentalWarning", "--max-semi-space-size=16"];

/** Sets CODEGRAPH_HOST_PPID for the test's lifetime and restores the host's value after. */
function withHostPpid(t: test.TestContext, value: string | undefined): void {
	const previous = process.env.CODEGRAPH_HOST_PPID;
	if (value === undefined) delete process.env.CODEGRAPH_HOST_PPID;
	else process.env.CODEGRAPH_HOST_PPID = value;
	t.after(() => {
		if (previous === undefined) delete process.env.CODEGRAPH_HOST_PPID;
		else process.env.CODEGRAPH_HOST_PPID = previous;
	});
}

/** The first key whose value in `env` differs from the spawning process's environment plus
 * `hostPid` under CODEGRAPH_HOST_PPID — undefined when there is none. Compared key by key so a
 * mismatch names the key and never prints the environment's values. */
function envMismatch(env: NodeJS.ProcessEnv | undefined, hostPid: string): string | undefined {
	if (env === undefined) return "(no environment was handed to the spawn)";
	const expected: NodeJS.ProcessEnv = { ...process.env, CODEGRAPH_HOST_PPID: hostPid };
	for (const key of new Set([...Object.keys(expected), ...Object.keys(env)])) {
		if (env[key] !== expected[key]) return key;
	}
	return undefined;
}

/** One spawn the CLI fallback's exec performed, as the armed seam saw it. */
interface RecordedExec {
	file: string;
	args: string[];
	options: { env?: NodeJS.ProcessEnv };
}

/** Arms the exec seam to record every spawn and answer each with `answer`, launching nothing. */
function recordingExec(t: test.TestContext, answer: string): RecordedExec[] {
	const spawns: RecordedExec[] = [];
	const restore = armCodegraphExecForTest((async (file: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
		spawns.push({ file, args: [...args], options });
		return { stdout: answer, stderr: "" };
	}) as unknown as Parameters<typeof armCodegraphExecForTest>[0]);
	t.after(restore);
	return spawns;
}

test("darwin: the CLI fallback starts the resolver's entry directly — the bundled node, the launcher's leading flags, the entry script, then the arguments", async (t) => {
	withoutChildEnv(t);
	withHostPpid(t, undefined);
	const cwd = workspace(t);
	withPlatform(t, "darwin");
	const entry = { node: process.execPath, nodeArgs: MAC_NODE_ARGS, script: join(cwd, "npm-shim-entry.js") };
	const restoreResolver = armCodegraphEntryResolverForTest(() => ({ status: "entry", entry }));
	t.after(restoreResolver);
	const spawns = recordingExec(t, "direct answer");

	const result = await createCodeGraphTool(undefined, cliFallbackSearch).execute(
		"test",
		symbolQuery,
		undefined,
		undefined,
		{ cwd } as ExtensionContext,
	);

	assert.equal(spawns.length, 1, "the launcher is never spawned once the entry resolves");
	assert.equal(spawns[0].file, entry.node, "the bundled node replaces the shim node, sh launcher, bundled node chain");
	assert.deepEqual(spawns[0].args, [...MAC_NODE_ARGS, entry.script, ...queryArguments(cwd)], "the leading flags, then the entry script, then the CLI arguments");
	assert.equal(envMismatch(spawns[0].options.env, String(process.pid)), undefined, "the spawning process's environment plus the host pid the shim would have set");
	assert.equal(result.content[0].text, "direct answer");
});

test("darwin: a direct start keeps an inherited CODEGRAPH_HOST_PPID, and an entry without leading flags starts the script first", async (t) => {
	withoutChildEnv(t);
	withHostPpid(t, "4242");
	const cwd = workspace(t);
	withPlatform(t, "darwin");
	const entry = { node: process.execPath, script: join(cwd, "npm-shim-entry.js") };
	const restoreResolver = armCodegraphEntryResolverForTest(() => ({ status: "entry", entry }));
	t.after(restoreResolver);
	const spawns = recordingExec(t, "direct answer");

	await createCodeGraphTool(undefined, cliFallbackSearch).execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);

	assert.equal(spawns.length, 1);
	assert.ok(spawns[0].options.env === process.env, "an inherited value rides today's environment object unchanged");
	assert.equal(spawns[0].options.env?.CODEGRAPH_HOST_PPID, "4242");
	assert.deepEqual(spawns[0].args, [entry.script, ...queryArguments(cwd)], "no leading flags, so the script leads the argument vector");
});

test("darwin: a resolver miss keeps the bare launcher spawn exactly", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	withPlatform(t, "darwin");
	const restoreResolver = armCodegraphEntryResolverForTest(() => ({ status: "miss" }));
	t.after(restoreResolver);
	const spawns = recordingExec(t, "launcher answer");

	const result = await createCodeGraphTool(undefined, cliFallbackSearch).execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);

	assert.equal(spawns.length, 1);
	assert.equal(spawns[0].file, "codegraph", "the launcher itself, as before");
	assert.deepEqual(spawns[0].args, queryArguments(cwd));
	assert.equal("env" in spawns[0].options, false, "the launcher path keeps today's environment: the spawn inherits one, it is handed none");
	assert.equal(result.content[0].text, "launcher answer");
});

test("darwin: an entry that cannot be spawned fails as unavailable with the standard text, never a crash", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	withPlatform(t, "darwin");
	const restoreResolver = armCodegraphEntryResolverForTest(() => ({ status: "entry", entry: { node: join(cwd, "no-such-node"), script: join(cwd, "npm-shim-entry.js") } }));
	t.after(restoreResolver);

	const result = await createCodeGraphTool(undefined, cliFallbackSearch).execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);

	assert.match(result.content[0].text, /CodeGraph is unavailable because the codegraph binary was not found/);
});

test("win32: a genuine non-ENOENT failure from the resolver entry surfaces as failed, never unavailable", async (t) => {
	withoutChildEnv(t);
	const binDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-winfail-bin-")));
	t.after(() => rmSync(binDir, { recursive: true, force: true }));
	writePwdGitShim(binDir);
	const cwd = workspace(t);
	withWindowsPath(t, binDir);
	withPlatform(t, "win32");
	const entryScript = join(binDir, "direct-entry.js");
	writeFileSync(entryScript, "process.stdout.write(\"never\")\n");
	const restoreResolver = armCodegraphEntryResolverForTest(() => ({ status: "entry", entry: { node: process.execPath, script: entryScript } }));
	t.after(restoreResolver);
	let scanRan = false;
	const restoreExec = armCodegraphExecForTest((async (file: string, args: readonly string[]) => {
		// The armed entry is the one exact pair the resolver hands the cascade: the runtime and the
		// fixture script. Any other spawn — the package scan, the bare codegraph, or a host
		// codegraph.exe the machine still exposes — is a fall-through past the entry, counted as
		// one before the runtime-level miss is answered.
		if (file === process.execPath && String(args[0]) === entryScript) throw Object.assign(new Error("codegraph exited with status 1"), { code: 1 });
		scanRan = true;
		throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
	}) as unknown as Parameters<typeof armCodegraphExecForTest>[0]);
	t.after(restoreExec);
	const result = await createCodeGraphTool(undefined, cliFallbackSearch).execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);
	assert.match(result.content[0].text, /CodeGraph failed to run/);
	assert.equal((result.details as { status?: string }).status, "failed");
	assert.equal(scanRan, false, "a genuine failure never falls through to the scan");
});

test("win32: a total miss reports unavailable from the fabricated not-found", async (t) => {
	withoutChildEnv(t);
	const binDir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-winmiss-bin-")));
	t.after(() => rmSync(binDir, { recursive: true, force: true }));
	writePwdGitShim(binDir);
	const cwd = workspace(t);
	withWindowsPath(t, binDir);
	withPlatform(t, "win32");
	const restoreResolver = armCodegraphEntryResolverForTest(() => ({ status: "miss" }));
	t.after(restoreResolver);
	const restoreExec = armCodegraphExecForTest((async () => {
		throw Object.assign(new Error("spawn codegraph ENOENT"), { code: "ENOENT" });
	}) as unknown as Parameters<typeof armCodegraphExecForTest>[0]);
	t.after(restoreExec);
	const result = await createCodeGraphTool(undefined, cliFallbackSearch).execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);
	assert.match(result.content[0].text, /CodeGraph is unavailable/);
	assert.equal((result.details as { status?: string }).status, "unavailable");
});

// Real CodeGraph writes .codegraph/.gitignore with `*` and `!.gitignore`, so the
// .gitignore itself stays untracked and would otherwise enter every diff.
const writeIndex: CodeGraphRunner = async (_args, options) => {
	mkdirSync(join(options.cwd, ".codegraph"), { recursive: true });
	writeFileSync(join(options.cwd, ".codegraph", ".gitignore"), "*\n!.gitignore\n");
	writeFileSync(join(options.cwd, ".codegraph", "codegraph.db"), "index");
	return { stdout: "indexed", stderr: "" };
};

/** A syncRun that serves an on-demand index bring-up the way the real runner serves `init -y`:
 * it writes the index, so the pass confirms the database and the search proceeds on it. */
const indexingSyncRun: CodegraphRun = async (args, cwd) => {
	if (args[0] === "init") await writeIndex([...args], { cwd, maxBuffer: 1 });
	return true;
};

function gitOutput(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function excludeFile(cwd: string): string {
	return realpathSync(resolve(cwd, gitOutput(cwd, "rev-parse", "--git-path", "info/exclude")));
}

function excludeLines(cwd: string): string[] {
	return readFileSync(excludeFile(cwd), "utf8").split("\n").filter((line) => line.trim() === ".codegraph/");
}

test("a search that creates the index on demand keeps the whole .codegraph index out of git through the local exclude file, idempotently", async (t) => {
	withoutChildEnv(t);
	withTempHome(t);
	armNoInstallChecks(t);
	const cwd = markedWorkspace(t);
	writeFileSync(join(cwd, "tracked.txt"), "tracked\n");
	execFileSync("git", ["add", "tracked.txt"], { cwd });
	const tool = createCodeGraphTool(writeIndex, { daemonExplore: daemonOk, rewarm: noRewarm, syncRun: indexingSyncRun });
	const ctx = { cwd } as ExtensionContext;

	const first = await tool.execute("test", symbolQuery, undefined, undefined, ctx);
	// The idempotence witness is a real second SUCCESSFUL search over the same exclude state: a
	// duplicate append would fail it.
	const second = await tool.execute("test", symbolQuery, undefined, undefined, ctx);

	assert.deepEqual(first.content, [{ type: "text", text: "daemon answer" }]);
	assert.equal((first.details as { indexCreated?: true }).indexCreated, true, "the first search records the index it created");
	assert.equal(second.content[0].text, "daemon answer");
	assert.equal((second.details as { indexCreated?: true }).indexCreated, undefined, "the second search created nothing");
	assert.equal(gitOutput(cwd, "status", "--porcelain", "--untracked-files=all"), "A  tracked.txt");
	assert.deepEqual(excludeLines(cwd), [".codegraph/"], "exactly one exclude line after the creation and a second successful search");
	assert.equal(existsSync(join(cwd, ".gitignore")), false, "never creates or edits a tracked .gitignore");
	assert.deepEqual((first.details as { localExclude?: unknown }).localExclude, { status: "added", path: excludeFile(cwd) });
	assert.deepEqual((second.details as { localExclude?: unknown }).localExclude, { status: "present", path: excludeFile(cwd) });
});

test("CodeGraph exclusion appends on a new line and recognizes an equivalent existing pattern", async (t) => {
	withoutChildEnv(t);
	withTempHome(t);
	armNoInstallChecks(t);
	const search = createCodeGraphTool(writeIndex, { daemonExplore: daemonOk, rewarm: noRewarm, syncRun: indexingSyncRun });

	const appended = markedWorkspace(t);
	writeFileSync(excludeFile(appended), "# local\n*.log");
	await search.execute("test", symbolQuery, undefined, undefined, { cwd: appended } as ExtensionContext);
	assert.equal(readFileSync(excludeFile(appended), "utf8"), "# local\n*.log\n.codegraph/\n");

	const equivalent = markedWorkspace(t);
	writeFileSync(excludeFile(equivalent), "/.codegraph\n");
	const result = await search.execute("test", symbolQuery, undefined, undefined, { cwd: equivalent } as ExtensionContext);
	assert.equal(readFileSync(excludeFile(equivalent), "utf8"), "/.codegraph\n");
	assert.equal((result.details as { localExclude?: { status: string } }).localExclude?.status, "present");
	assert.equal(gitOutput(equivalent, "status", "--porcelain", "--untracked-files=all"), "");
});

test("CodeGraph exclusion uses the exclude file git resolves for a linked worktree", async (t) => {
	withoutChildEnv(t);
	withTempHome(t);
	armNoInstallChecks(t);
	const base = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-worktree-")));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const primary = join(base, "primary");
	const linked = join(base, "linked");
	mkdirSync(primary);
	execFileSync("git", ["init", "-b", "main"], { cwd: primary, stdio: "ignore" });
	// The marker makes the linked worktree one the runtime initializes on demand; it is committed
	// so the worktree's status below reflects only what the exclusion changes.
	writeFileSync(join(primary, "package.json"), "{}\n");
	execFileSync("git", ["add", "package.json"], { cwd: primary, stdio: "ignore" });
	execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "fixture"], { cwd: primary, stdio: "ignore" });
	execFileSync("git", ["worktree", "add", "-b", "feature", linked], { cwd: primary, stdio: "ignore" });

	const result = await createCodeGraphTool(writeIndex, { daemonExplore: daemonOk, rewarm: noRewarm, syncRun: indexingSyncRun }).execute("test", symbolQuery, undefined, undefined, { cwd: linked } as ExtensionContext);

	assert.deepEqual(result.content, [{ type: "text", text: "daemon answer" }]);
	assert.equal(gitOutput(linked, "status", "--porcelain", "--untracked-files=all"), "");
	assert.deepEqual(excludeLines(linked), [".codegraph/"]);
	assert.equal((result.details as { localExclude?: { path: string } }).localExclude?.path, excludeFile(linked));
	assert.equal(existsSync(join(linked, ".git", "info")), false, "the linked worktree's .git file is never treated as a directory");
});

test("CodeGraph query excludes an index that already exists, and leaves the exclude file alone without one", async (t) => {
	withoutChildEnv(t);
	const indexed = workspace(t);
	await writeIndex(["init", indexed], { cwd: indexed, maxBuffer: 1 });
	const daemonFound: DaemonExplore = async () => ({ status: "ok", text: "found" });
	await createCodeGraphTool(async () => ({ stdout: "found", stderr: "" }), { daemonExplore: daemonFound, syncRun: syncNothing, rewarm: noRewarm }).execute(
		"test",
		{ operation: "query", query: "symbol" },
		undefined,
		undefined,
		{ cwd: indexed } as ExtensionContext,
	);
	assert.deepEqual(excludeLines(indexed), [".codegraph/"]);
	assert.equal(gitOutput(indexed, "status", "--porcelain", "--untracked-files=all"), "");

	const bare = workspace(t);
	const result = await createCodeGraphTool(async () => ({ stdout: "found", stderr: "" }), { daemonExplore: daemonFound, syncRun: syncNothing, rewarm: noRewarm }).execute(
		"test",
		{ operation: "query", query: "symbol" },
		undefined,
		undefined,
		{ cwd: bare } as ExtensionContext,
	);
	assert.deepEqual(excludeLines(bare), []);
	assert.equal((result.details as { localExclude?: unknown }).localExclude, undefined);
});

test("CodeGraph query does not treat a .codegraph directory without codegraph.db as an index", async (t) => {
	withoutChildEnv(t);
	const partial = workspace(t);
	mkdirSync(join(partial, ".codegraph"));
	writeFileSync(join(partial, ".codegraph", ".gitignore"), "*\n!.gitignore\n");
	const result = await createCodeGraphTool(
		async () => ({ stdout: "found", stderr: "" }),
		{ daemonExplore: async () => ({ status: "ok", text: "found" }), syncRun: syncNothing, rewarm: noRewarm },
	).execute(
		"test",
		{ operation: "query", query: "symbol" },
		undefined,
		undefined,
		{ cwd: partial } as ExtensionContext,
	);
	assert.deepEqual(result.content, [{ type: "text", text: "found" }]);
	assert.deepEqual(excludeLines(partial), [], "a directory without the database file is not an index");
	assert.equal((result.details as { localExclude?: unknown }).localExclude, undefined);
});
test("a search that waited on the daemon or the CLI still excludes an index published meanwhile", async (t) => {
	withoutChildEnv(t);
	// The daemon path: session readiness publishes the index while the search awaits the daemon's answer.
	const daemonCwd = workspace(t);
	const viaDaemon = await createCodeGraphTool(async () => ({ stdout: "found", stderr: "" }), {
		daemonExplore: async () => {
			await writeIndex(["init", daemonCwd], { cwd: daemonCwd, maxBuffer: 1 });
			return { status: "ok" as const, text: "found" };
		},
		rewarm: noRewarm,
		syncRun: syncNothing,
	}).execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd: daemonCwd } as ExtensionContext);
	assert.match(viaDaemon.content[0].text, /found/);
	assert.equal(((viaDaemon.details as { localExclude?: { status: string } }).localExclude)?.status, "added", "the daemon path excludes an index published during its wait");
	assert.equal(gitOutput(daemonCwd, "status", "--porcelain", "--untracked-files=all"), "");

	// The CLI fallback path: the index appears while the search runs its one CLI process.
	const cliCwd = workspace(t);
	const viaCli = await createCodeGraphTool(async () => {
		await writeIndex(["init", cliCwd], { cwd: cliCwd, maxBuffer: 1 });
		return { stdout: "found", stderr: "" };
	}, {
		daemonExplore: async () => ({ status: "unavailable" as const }),
		warm: async () => true,
		rewarm: noRewarm,
		syncRun: syncNothing,
	}).execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd: cliCwd } as ExtensionContext);
	assert.match(viaCli.content[0].text, /found/);
	assert.equal(((viaCli.details as { localExclude?: { status: string } }).localExclude)?.status, "added", "the CLI path excludes an index published during its wait");
	assert.equal(gitOutput(cliCwd, "status", "--porcelain", "--untracked-files=all"), "");
});


test("CodeGraph query prefers the daemon socket and never spawns the CLI", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	let runnerCalls = 0;
	const tool = createCodeGraphTool(
		async () => {
			runnerCalls += 1;
			return { stdout: "cli", stderr: "" };
		},
		{ daemonExplore: daemonOk, syncRun: syncNothing, rewarm: noRewarm },
	);
	const result = await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);
	assert.deepEqual(result.content, [{ type: "text", text: "daemon answer" }]);
	assert.equal(runnerCalls, 0, "the daemon answered, so no CLI process was spawned");
	assert.equal((result.details as { viaDaemon?: boolean }).viaDaemon, true);
});

test("a daemon that never answers tries twice, warms once, then answers through the CLI", async (t) => {
	withoutChildEnv(t);
	withPlatform(t, "linux");
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	let daemonCalls = 0;
	let warmCalls = 0;
	let runnerCalls = 0;
	const tool = createCodeGraphTool(
		async () => {
			runnerCalls += 1;
			return { stdout: "cli", stderr: "" };
		},
		{
			daemonExplore: async () => {
				daemonCalls += 1;
				return { status: "unavailable" };
			},
			rewarm: noRewarm,
			warm: async () => {
				warmCalls += 1;
				return true;
			},
			syncRun: syncNothing,
		},
	);
	const ctx = { cwd } as ExtensionContext;

	const first = await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, ctx);

	assert.deepEqual(first.content, [{ type: "text", text: "cli" }]);
	assert.equal((first.details as { viaDaemon?: boolean }).viaDaemon, false);
	assert.equal((first.details as { syncTriggered?: boolean }).syncTriggered, true);
	assert.equal(daemonCalls, 2, "one attempt, then exactly one more after the warm-up");
	assert.equal(warmCalls, 1);
	assert.equal(runnerCalls, 1, "the CLI answers as the last resort");

	const second = await tool.execute("test", { operation: "explore", query: "symbol" }, undefined, undefined, ctx);

	assert.equal((second.details as { syncTriggered?: boolean }).syncTriggered, undefined, "a later search inside the freshness window runs no sync of its own; only the daemon bypass persists per turn");
	assert.equal(daemonCalls, 2, "an unavailable daemon is skipped for the rest of the turn, not re-paid per query");
	assert.equal(warmCalls, 1);
	assert.equal(runnerCalls, 2);
});

test("a hung daemon also falls back to the CLI", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	let runnerCalls = 0;
	const tool = createCodeGraphTool(
		async () => {
			runnerCalls += 1;
			return { stdout: "cli", stderr: "" };
		},
		{
			daemonExplore: async () => ({ status: "timeout" }),
			warm: async () => true,
			rewarm: noRewarm,
			syncRun: syncNothing,
		},
	);

	const result = await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);

	assert.deepEqual(result.content, [{ type: "text", text: "cli" }]);
	assert.equal((result.details as { viaDaemon?: boolean }).viaDaemon, false);
	assert.equal(runnerCalls, 1);
});

testOnEveryPlatform("a wedged daemon's first-attempt timeout skips the warm-up and the second attempt, and still records the bypass", async (t, platform) => {
	withoutChildEnv(t);
	withPlatform(t, platform);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	let daemonCalls = 0;
	let warmCalls = 0;
	let runnerCalls = 0;
	// The daemon accepted the socket and stayed silent through the hello timeout: wedged. It is
	// alive, so a warm-up's health probe would only pay that timeout again and revive nothing.
	const tool = createCodeGraphTool(async () => {
		runnerCalls += 1;
		return { stdout: "cli answer", stderr: "" };
	}, {
		daemonExplore: async () => {
			daemonCalls += 1;
			return { status: "timeout" };
		},
		rewarm: noRewarm,
		warm: async () => {
			warmCalls += 1;
			return true;
		},
		syncRun: syncNothing,
	});
	const ctx = { cwd } as ExtensionContext;

	const first = await tool.execute("test", { operation: "query", query: "q1" }, undefined, undefined, ctx);
	assert.deepEqual(first.content, [{ type: "text", text: "cli answer" }]);
	assert.equal((first.details as { viaDaemon?: boolean }).viaDaemon, false);
	assert.equal(daemonCalls, 1, "a wedged first attempt is the verdict: no second attempt");
	assert.equal(warmCalls, 0, "a wedged daemon is never warmed on the query path");
	assert.equal(runnerCalls, 1, "the CLI fallback answers");

	// The failed first attempt alone records the bypass: the next search of the prompt runs no
	// daemon attempt at all.
	const second = await tool.execute("test", { operation: "query", query: "q2" }, undefined, undefined, ctx);
	assert.deepEqual(second.content, [{ type: "text", text: "cli answer" }]);
	assert.equal((second.details as { viaDaemon?: boolean }).viaDaemon, false);
	assert.equal(daemonCalls, 1, "the recorded bypass skips the daemon attempt entirely");
	assert.equal(warmCalls, 0);
	assert.equal(runnerCalls, 2);
});

test("a dead daemon's failed chain (attempt, warm, attempt) bypasses the daemon across prompt boundaries", async (t) => {
	withoutChildEnv(t);
	withPlatform(t, "linux");
	const cwd = workspace(t);
	let daemonCalls = 0;
	let runnerCalls = 0;
	// "unavailable" — nothing answered, the daemon is dead — is the failure that still warms and
	// retries: a wedged first attempt ("timeout") skips that chain (the test above).
	const tool = createCodeGraphTool(
		async () => {
			runnerCalls += 1;
			return { stdout: "cli answer", stderr: "" };
		},
		{
			daemonExplore: async () => {
				daemonCalls += 1;
				return { status: "unavailable" };
			},
			rewarm: noRewarm,
			warm: async () => true,
			syncRun: syncNothing,
		},
	);
	const ctx = { cwd } as ExtensionContext;

	// q1: one full failed chain (attempt, warm, attempt), then the CLI answers.
	const first = await tool.execute("test", { operation: "query", query: "q1" }, undefined, undefined, ctx);
	assert.deepEqual(first.content, [{ type: "text", text: "cli answer" }]);
	assert.equal((first.details as { viaDaemon?: boolean }).viaDaemon, false);
	assert.equal(daemonCalls, 2, "one attempt, then exactly one more after the warm-up");
	assert.equal(runnerCalls, 1);

	// q2, same turn: the daemon is skipped, so the CLI answers directly.
	const second = await tool.execute("test", { operation: "query", query: "q2" }, undefined, undefined, ctx);
	assert.deepEqual(second.content, [{ type: "text", text: "cli answer" }]);
	assert.equal((second.details as { viaDaemon?: boolean }).viaDaemon, false);
	assert.equal(daemonCalls, 2, "the failed chain is not repeated this turn");
	assert.equal(runnerCalls, 2);

	// q3, a new user prompt: clearSearchWindow (what before_agent_start fires) keeps the unexpired
	// bypass — it expires on its own DAEMON_SKIP_MS clock, not per prompt — so the CLI still answers
	// directly instead of re-paying attempt, warm, attempt on every prompt.
	clearSearchWindow();
	const third = await tool.execute("test", { operation: "query", query: "q3" }, undefined, undefined, ctx);
	assert.deepEqual(third.content, [{ type: "text", text: "cli answer" }]);
	assert.equal((third.details as { viaDaemon?: boolean }).viaDaemon, false);
	assert.equal(daemonCalls, 2, "the unexpired bypass survives the prompt boundary: no daemon attempt");
	assert.equal(runnerCalls, 3);
});

test("clearSearchWindow keeps an unexpired daemon bypass and drops an expired one, while still ending the sync freshness", async (t) => {
	withoutChildEnv(t);
	withPlatform(t, "linux");
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	// The bypass's own clock is driven by hand: a prompt boundary lands inside its lifetime, then
	// past its deadline, without a real DAEMON_SKIP_MS wait.
	let now = Date.now();
	const realNow = Date.now;
	Date.now = () => now;
	t.after(() => {
		Date.now = realNow;
	});
	let daemonCalls = 0;
	const tool = createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
		daemonExplore: async () => {
			daemonCalls += 1;
			return { status: "unavailable" };
		},
		rewarm: noRewarm,
		warm: async () => true,
		syncRun: syncNothing,
	});
	const ctx = { cwd } as ExtensionContext;

	// A dead daemon's failed chain records the bypass; the prompt's first search syncs.
	const first = await tool.execute("test", { operation: "query", query: "first" }, undefined, undefined, ctx);
	assert.equal(daemonCalls, 2, "one full chain: attempt, warm, attempt");
	assert.equal((first.details as { syncTriggered?: boolean }).syncTriggered, true, "the first search of the prompt syncs");

	// A prompt boundary inside the bypass's lifetime: the daemon stays bypassed, but the sync
	// freshness still ends with the prompt.
	clearSearchWindow();
	const second = await tool.execute("test", { operation: "query", query: "second" }, undefined, undefined, ctx);
	assert.equal(daemonCalls, 2, "an unexpired bypass survives clearSearchWindow: no daemon attempt");
	assert.equal((second.details as { syncTriggered?: boolean }).syncTriggered, true, "syncFreshAt is still cleared at the prompt boundary");

	// Past the deadline, the boundary drops the bypass: the next search asks the daemon again.
	now += DAEMON_SKIP_MS + 1;
	clearSearchWindow();
	const third = await tool.execute("test", { operation: "query", query: "third" }, undefined, undefined, ctx);
	assert.equal(daemonCalls, 4, "an expired bypass is dropped: the daemon chain runs again");
});

test("a startup wedge verdict survives the first prompt boundary until its own expiry", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	const restore = armStartupDaemonSkipForTest(cwd);
	t.after(restore);
	let attempts = 0;
	const tool = createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
		daemonExplore: async () => {
			attempts += 1;
			return { status: "ok", text: "daemon answer" };
		},
		rewarm: noRewarm,
		syncRun: syncNothing,
	});

	// What before_agent_start fires between the startup detection and the first search: the
	// startup's verdict is kept, only prompt-scoped failures reset.
	clearSearchWindow();
	const result = await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);

	assert.deepEqual(result.content, [{ type: "text", text: "cli answer" }]);
	assert.equal(attempts, 0, "the startup's CLI bypass still spans the first search after the boundary");
});

test("a startup wedge recorded through a symlink spelling still bypasses the daemon", async (t) => {
	withoutChildEnv(t);
	const root = workspace(t);
	const holder = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-skip-alias-")));
	t.after(() => rmSync(holder, { recursive: true, force: true }));
	const alias = join(holder, "root");
	symlinkSync(root, alias, "junction");
	t.after(() => rmSync(alias, { force: true }));
	const restore = armStartupDaemonSkipForTest(alias);
	t.after(restore);
	let attempts = 0;
	const tool = createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
		daemonExplore: async () => {
			attempts += 1;
			return { status: "ok", text: "daemon answer" };
		},
		rewarm: noRewarm,
		syncRun: syncNothing,
	});

	const result = await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd: alias } as ExtensionContext);

	assert.deepEqual(result.content, [{ type: "text", text: "cli answer" }]);
	assert.equal(attempts, 0, "the verdict is recorded under the same canonical key the query reads");
});

test("an older search's daemon failure never demotes an unexpired startup bypass", async (t) => {
	withoutChildEnv(t);
	withPlatform(t, "linux");
	const cwd = workspace(t);
	const ctx = { cwd } as ExtensionContext;
	let attempts = 0;
	// The first attempt is in flight when session start records the wedge: a search that
	// started before startup can only publish its failure afterward. The started signal is
	// what guarantees that ordering — execute() yields at its first await, so arming without
	// it would land before the attempt ever began.
	let releaseAttempt: (() => void) | undefined;
	const inFlight = new Promise<DaemonCallResult>((resolve) => {
		releaseAttempt = () => resolve({ status: "unavailable" });
	});
	let attemptStarted: (() => void) | undefined;
	const firstAttemptInFlight = new Promise<void>((resolve) => {
		attemptStarted = resolve;
	});
	const daemonExplore: DaemonExplore = async () => {
		attempts += 1;
		if (attempts === 1) {
			attemptStarted?.();
			return inFlight;
		}
		return { status: "unavailable" };
	};
	const tool = createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
		daemonExplore,
		rewarm: noRewarm,
		warm: async () => true,
		syncRun: syncNothing,
	});

	const search = tool.execute("test", { operation: "query", query: "old" }, undefined, undefined, ctx);
	await firstAttemptInFlight;
	const restore = armStartupDaemonSkipForTest(cwd);
	t.after(restore);
	releaseAttempt?.();
	const result = await search;
	assert.match(result.content[0].text, /cli answer/);
	assert.equal(attempts, 2, "the older search ran its full attempt-warm-attempt chain");

	// What before_agent_start fires between the startup detection and the next search: an
	// unexpired startup verdict is kept, not demoted to a prompt-scoped failure.
	clearSearchWindow();
	const next = await tool.execute("test", { operation: "query", query: "new" }, undefined, undefined, ctx);
	assert.match(next.content[0].text, /cli answer/);
	assert.equal(attempts, 2, "the next search runs no daemon attempt after the older search published its failure");
});

test("an expired startup bypass makes way for a fresh prompt-scoped one in the same prompt", async (t) => {
	withoutChildEnv(t);
	withPlatform(t, "linux");
	const cwd = workspace(t);
	const restore = armStartupDaemonSkipForTest(cwd);
	t.after(restore);
	// The startup verdict's own clock runs out mid-prompt: the frozen now advances past the
	// deadline without the prompt boundary that would otherwise clear the entry.
	let now = Date.now();
	const realNow = Date.now;
	Date.now = () => now;
	t.after(() => {
		Date.now = realNow;
	});
	let attempts = 0;
	const tool = createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
		daemonExplore: async () => {
			attempts += 1;
			return { status: "unavailable" as const };
		},
		rewarm: noRewarm,
		warm: async () => true,
		syncRun: syncNothing,
	});

	now += DAEMON_SKIP_MS + 1;
	const first = await tool.execute("test", { operation: "query", query: "first" }, undefined, undefined, { cwd } as ExtensionContext);
	assert.match(first.content[0].text, /cli answer/);
	assert.equal(attempts, 2, "the expired entry lets the search run the full chain again");

	// The chain's failure must re-arm the bypass for the rest of the prompt: a later search
	// answers through the CLI without paying attempt, warm-up, and attempt again.
	const second = await tool.execute("test", { operation: "query", query: "second" }, undefined, undefined, { cwd } as ExtensionContext);
	assert.match(second.content[0].text, /cli answer/);
	assert.equal((second.details as { viaDaemon?: boolean }).viaDaemon, false);
	assert.equal(attempts, 2, "an expired startup entry no longer blocks the prompt-scoped bypass");
});

test("when the daemon and the CLI both fail, the search reports the standard failure", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	const daemonDown: DaemonExplore = async () => ({ status: "unavailable" });
	const warmOk = async () => true;

	const failed = await createCodeGraphTool(
		async () => {
			throw new Error("CodeGraph exited with status 1");
		},
		{ daemonExplore: daemonDown, warm: warmOk, syncRun: syncNothing, rewarm: noRewarm },
	).execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);
	assert.deepEqual(failed.content, [{ type: "text", text: "CodeGraph failed to run. Use read, grep, and find for this exploration." }]);
	assert.equal((failed.details as { status?: string }).status, "failed");

	const missingBinary = Object.assign(new Error("spawn codegraph ENOENT"), { code: "ENOENT" });
	const unavailable = await createCodeGraphTool(
		async () => {
			throw missingBinary;
		},
		{ daemonExplore: daemonDown, warm: warmOk, syncRun: syncNothing, rewarm: noRewarm },
	).execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);
	assert.deepEqual(unavailable.content, [{ type: "text", text: "CodeGraph is unavailable because the codegraph binary was not found. Use read, grep, and find for this exploration." }]);
	assert.equal((unavailable.details as { status?: string }).status, "unavailable");
});

test("a daemon miss recovers after one warm-up attempt", async (t) => {
	withoutChildEnv(t);
	withPlatform(t, "linux");
	const cwd = workspace(t);
	const answers: Array<{ status: "ok"; text: string } | { status: "unavailable" }> = [
		{ status: "unavailable" },
		{ status: "ok", text: "daemon answer" },
	];
	let warmCalls = 0;
	let runnerCalls = 0;
	const tool = createCodeGraphTool(
		async () => {
			runnerCalls += 1;
			return { stdout: "cli", stderr: "" };
		},
		{
			daemonExplore: async () => answers.shift() ?? { status: "unavailable" },
			rewarm: noRewarm,
			warm: async () => {
				warmCalls += 1;
				return true;
			},
			syncRun: syncNothing,
		},
	);

	const result = await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);

	assert.deepEqual(result.content, [{ type: "text", text: "daemon answer" }]);
	assert.equal((result.details as { viaDaemon?: boolean }).viaDaemon, true);
	assert.equal(answers.length, 0, "exactly two daemon attempts");
	assert.equal(warmCalls, 1);
	assert.equal(runnerCalls, 0);
});

test("win32: a daemon-death search returns through the CLI without waiting for the warm-up", async (t) => {
	withoutChildEnv(t);
	withPlatform(t, "win32");
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	let release: (() => void) | undefined;
	const warmGate = new Promise<boolean>((resolve) => {
		release = () => resolve(true);
	});
	let warmCalls = 0;
	let daemonCalls = 0;
	let runnerCalls = 0;
	const tool = createCodeGraphTool(async () => {
		runnerCalls += 1;
		return { stdout: "cli answer", stderr: "" };
	}, {
		daemonExplore: async () => {
			daemonCalls += 1;
			return { status: "unavailable" };
		},
		rewarm: noRewarm,
		warm: () => {
			warmCalls += 1;
			return warmGate;
		},
		syncRun: syncNothing,
	});
	const ctx = { cwd } as ExtensionContext;

	const result = await Promise.race([
		tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, ctx),
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the query blocked on the warm-up")), 3_000)),
	]);
	assert.deepEqual(result.content, [{ type: "text", text: "cli answer" }]);
	assert.equal((result.details as { viaDaemon?: boolean }).viaDaemon, false);
	assert.equal(daemonCalls, 1, "one daemon attempt: no second behind a warm-up the query never waits for");
	assert.equal(warmCalls, 1, "the warm-up is still triggered, in the background");
	assert.equal(runnerCalls, 1, "the CLI answers immediately");

	// The DAEMON_SKIP_MS bypass keeps its meaning: the failed chain still skips the daemon this turn.
	const second = await tool.execute("test", { operation: "query", query: "again" }, undefined, undefined, ctx);
	assert.deepEqual(second.content, [{ type: "text", text: "cli answer" }]);
	assert.equal(daemonCalls, 1, "the turn bypass is unchanged");
	assert.equal(warmCalls, 1, "a bypassed daemon is not re-warmed per query");
	assert.equal(runnerCalls, 2);

	release?.();
	await settled();
});

test("win32: a fast warm failure still skips the second daemon attempt and answers through the CLI", async (t) => {
	withoutChildEnv(t);
	withPlatform(t, "win32");
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	let daemonCalls = 0;
	let warmCalls = 0;
	let runnerCalls = 0;
	const tool = createCodeGraphTool(async () => {
		runnerCalls += 1;
		return { stdout: "cli", stderr: "" };
	}, {
		daemonExplore: async () => {
			daemonCalls += 1;
			// A dead daemon: the failure that still enters the backgrounded-warm branch — a wedged
			// first attempt ("timeout") no longer warms on the query path.
			return { status: "unavailable" };
		},
		rewarm: noRewarm,
		warm: async () => {
			warmCalls += 1;
			return false;
		},
		syncRun: syncNothing,
	});
	const ctx = { cwd } as ExtensionContext;

	const result = await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, ctx);

	assert.deepEqual(result.content, [{ type: "text", text: "cli" }]);
	assert.equal((result.details as { viaDaemon?: boolean }).viaDaemon, false);
	assert.equal(daemonCalls, 1, "no second daemon attempt after a fast warm failure");
	assert.equal(warmCalls, 1);
	assert.equal(runnerCalls, 1, "the CLI answers as the last resort");
});

test("POSIX: a later search inside the freshness window reuses the prompt's first sync, and the daemon chain keeps its attempt, warm, attempt order", async (t) => {
	withoutChildEnv(t);
	withPlatform(t, "linux");
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const calls: string[][] = [];
	const syncRun = async (args: readonly string[]): Promise<boolean> => {
		calls.push([...args]);
		return true;
	};
	const ctx = { cwd } as ExtensionContext;
	const noDaemon = { registryDir: join(cwd, "no-registry") };

	assert.equal(await awaitSearchSync(cwd, ctx, syncRun, noDaemon), true);
	assert.equal(await awaitSearchSync(cwd, ctx, syncRun, noDaemon), false, "a search inside the freshness window runs no sync of its own");
	assert.deepEqual(calls, [["sync", "-q"]], "one sync covers the searches inside the window");

	let daemonCalls = 0;
	let warmCalls = 0;
	let runnerCalls = 0;
	const tool = createCodeGraphTool(async () => {
		runnerCalls += 1;
		return { stdout: "cli", stderr: "" };
	}, {
		daemonExplore: async () => {
			daemonCalls += 1;
			return { status: "unavailable" };
		},
		rewarm: noRewarm,
		warm: async () => {
			warmCalls += 1;
			return false;
		},
		syncRun: syncNothing,
	});

	// The next search opens a new prompt, whose first search syncs again before the daemon chain runs.
	clearSearchWindow();
	const result = await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, ctx);

	assert.match(result.content[0].text, /cli/);
	assert.equal(daemonCalls, 2, "the warm-up is still awaited between the two attempts");
	assert.equal(warmCalls, 1);
	assert.equal(runnerCalls, 1);
	assert.equal((result.details as { syncTriggered?: boolean }).syncTriggered, true, "the first search of a prompt still runs the pre-query sync");
});

test("POSIX: a warm slower than the attempt budget keeps running while the query answers via the CLI", async (t) => {
	withoutChildEnv(t);
	withPlatform(t, "linux");
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	let release: (() => void) | undefined;
	const warmGate = new Promise<boolean>((resolve) => {
		release = () => resolve(true);
	});
	const warmTimeouts: number[] = [];
	let daemonCalls = 0;
	const tool = createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
		daemonExplore: async () => {
			daemonCalls += 1;
			return { status: "unavailable" };
		},
		rewarm: noRewarm,
		warm: (_project: string, timeoutMs: number) => {
			warmTimeouts.push(timeoutMs);
			return warmGate;
		},
		syncRun: syncNothing,
		daemonAttemptTimeoutMs: 50,
	});
	const ctx = { cwd } as ExtensionContext;

	const result = await Promise.race([
		tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, ctx),
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the query blocked on the warm-up")), 3_000)),
	]);

	assert.match(result.content[0].text, /cli answer/);
	assert.equal(daemonCalls, 2, "the second daemon attempt still runs after the raced warm window closes");
	assert.deepEqual(warmTimeouts, [WARMUP_TIMEOUT_MS], "the warm carries the session-start budget, never the attempt budget");
	assert.ok(WARMUP_TIMEOUT_MS > 50, "the raced wait window is the attempt budget, not the warm's own");

	release?.();
	await settled();
});

test("a query retry that warms a daemon announces the same ready line as the lazy re-warm", async (t) => {
	withoutChildEnv(t);
	// The session_start wiring owns the ready-notice say handle: a non-project session
	// start captures it while readiness plans nothing.
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	codeGraphTools({
		registerTool() { /* the registered tool's shape is covered above */ },
		on(event, handler) { handlers.set(event, handler); },
	} as unknown as ExtensionAPI);
	const sessionStart = handlers.get("session_start") as (event: unknown, ctx: unknown) => void;
	const notices: Array<{ text: string; level: string }> = [];
	const nonProject = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-notice-")));
	t.after(() => rmSync(nonProject, { recursive: true, force: true }));
	armExposureEnsureForTest({ read: () => "{}", write: () => { /* isolated by the fake io */ } });
	t.after(() => armExposureEnsureForTest(undefined));
	// "reload" is the index-work-skipping event: the hook exists to capture the ready-notice
	// say handle, and a "startup" event would run the real install and update checks in
	// the background even for a non-project workspace.
	sessionStart({ reason: "reload" }, {
		cwd: nonProject,
		hasUI: true,
		ui: { notify: (text: string, level: string) => notices.push({ text, level }) },
	} as unknown as ExtensionContext);

	// A live, answering daemon: the query retry's default warm resolves ok through the
	// health probe without spawning anything.
	const cwd = workspace(t);
	const home = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-warmhome-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const registryDir = join(home, ".codegraph", "daemons");
	mkdirSync(registryDir, { recursive: true });
	const socketPath = nativeSocketPath(home);
	const server = fakeDaemonServer();
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	writeFileSync(join(registryDir, "record.json"), JSON.stringify({ root: cwd, socketPath, startedAt: 1, pid: process.pid }));
	// The registry dir rides the tool option: a runner that snapshots homedir() at process
	// start never sees a HOME redirect made inside the test.
	t.after(() => resetDaemonRegistryMemo());
	resetDaemonRegistryMemo();

	// The awaited retry flow is pinned through the tool, not process.platform: daemon
	// discovery must keep the native platform's endpoint probe — a pinned platform would
	// blind the Windows pipe probe to the fixture it must recognize.
	const tool = createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
		registryDir,
		daemonExplore: async () => ({ status: "unavailable" as const }),
		rewarm: noRewarm,
		syncRun: syncNothing,
		awaitedRetryWarm: true,
		// warm stays at its default: the adapter under test.
	});

	// The deadline is cleared when the race settles — either side winning leaves no referenced
	// timer behind to keep the test worker alive.
	const search = tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	let result: Awaited<typeof search>;
	try {
		result = await Promise.race([
			search,
			new Promise<never>((_, reject) => {
				deadlineTimer = setTimeout(() => reject(new Error("the query never settled")), 20_000);
			}),
		]);
	} finally {
		clearTimeout(deadlineTimer);
	}

	assert.match(result.content[0].text, /cli answer/);
	assert.ok(
		notices.some((notice) => notice.text === "CodeGraph ready in " + cwd && notice.level === "info"),
		"the retry warm's success rides the same ready notice as the lazy re-warm",
	);
	assert.ok(
		!notices.some((notice) => /warm-up failed|not answering/.test(notice.text)),
		"a best-effort query retry never emits failure notices",
	);
});

test("a retry warm-up's ready notice never rides a session that started after it", async (t) => {
	withoutChildEnv(t);
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	codeGraphTools({
		registerTool() { /* the registered tool's shape is covered above */ },
		on(event, handler) { handlers.set(event, handler); },
	} as unknown as ExtensionAPI);
	const sessionStart = handlers.get("session_start") as (event: unknown, ctx: unknown) => void;
	armExposureEnsureForTest({ read: () => "{}", write: () => { /* isolated by the fake io */ } });
	t.after(() => armExposureEnsureForTest(undefined));
	const nonProject = (name: string): string => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-notice-" + name + "-")));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		return dir;
	};
	// Session A starts first and will start the warm-up; session B starts while it is pending.
	const noticesA: Array<{ text: string; level: string }> = [];
	const noticesB: Array<{ text: string; level: string }> = [];
	// "reload" keeps the index work — and its real install and update checks — out of A's
	// start; capturing the say handle happens before readiness either way.
	sessionStart({ reason: "reload" }, {
		cwd: nonProject("a"),
		hasUI: true,
		ui: { notify: (text: string, level: string) => noticesA.push({ text, level }) },
	} as unknown as ExtensionContext);

	// A live, answering daemon whose initialize reply is held until the test releases it:
	// session B starts while the warm-up is provably pending, and the release then lets the
	// warm-up succeed.
	const cwd = workspace(t);
	const home = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-warmhome-b-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const registryDir = join(home, ".codegraph", "daemons");
	mkdirSync(registryDir, { recursive: true });
	const socketPath = nativeSocketPath(home);
	let initializeSeen: (() => void) | undefined;
	const initializeArrived = new Promise<void>((resolve) => {
		initializeSeen = resolve;
	});
	let callSeen: (() => void) | undefined;
	const callArrived = new Promise<void>((resolve) => {
		callSeen = resolve;
	});
	let releaseInitialize: (() => void) | undefined;
	const initializeHeld = new Promise<void>((resolve) => {
		releaseInitialize = resolve;
	});
	const server = fakeDaemonServer(0, {
		onInitialize: () => initializeSeen?.(),
		releaseInitialize: initializeHeld,
		onCall: () => callSeen?.(),
	});
	// Every accepted connection, so a failing assertion can drop them: the fixture's close hook
	// waits for open sockets, and the held reply's own socket stays open until it is released.
	const sockets: net.Socket[] = [];
	server.on("connection", (socket) => sockets.push(socket));
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	writeFileSync(join(registryDir, "record.json"), JSON.stringify({ root: cwd, socketPath, startedAt: 1, pid: process.pid }));
	// The registry dir rides the tool option: a runner that snapshots homedir() at process
	// start never sees a HOME redirect made inside the test.
	t.after(() => resetDaemonRegistryMemo());
	resetDaemonRegistryMemo();

	// The awaited retry flow is pinned through the tool, not process.platform: daemon
	// discovery must keep the native platform's endpoint probe — a pinned platform would
	// blind the Windows pipe probe to the fixture it must recognize.
	const tool = createCodeGraphTool(async () => ({ stdout: "cli answer", stderr: "" }), {
		registryDir,
		daemonExplore: async () => ({ status: "unavailable" as const }),
		rewarm: noRewarm,
		syncRun: syncNothing,
		awaitedRetryWarm: true,
		// warm stays at its default: the session-bound notice delivery is the code under test.
	});

	const search = tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);
	// One deadline covers both handshake waits and the search itself: a warm-up that never
	// sends its initialize request, or a client that initializes and never calls, would
	// otherwise park this test forever - before the old search-only deadline even existed -
	// with the fixture server still listening. It stays under the runner's own per-test limit
	// so this report wins the race against a runtime timeout, whose rejection lands on
	// whichever test runs next.
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		deadlineTimer = setTimeout(() => reject(new Error("the warm-up handshake and the query never settled")), 4_000);
	});
	const withinDeadline = <T>(work: Promise<T>): Promise<T> => Promise.race([work, deadline]);
	try {
		// B's start lands while the retry warm-up is provably pending: the first daemon attempt
		// settles at once, the warm then holds on the initialize reply, and B starts only after
		// the daemon saw the warm-up's initialize request — a timer could fire before the warm-up
		// reached the daemon and leave the assertions below vacuous.
		await withinDeadline(initializeArrived);
		// "reload" keeps the index work out of B's start too; the say-handle replacement this
		// test drives happens before readiness either way.
		sessionStart({ reason: "reload" }, {
			cwd: nonProject("b"),
			hasUI: true,
			ui: { notify: (text: string, level: string) => noticesB.push({ text, level }) },
		} as unknown as ExtensionContext);
		// The held reply goes out only after B replaced A; the warm-up then completes its
		// handshake, and its post-initialize request is the proof it succeeded.
		releaseInitialize?.();
		await withinDeadline(callArrived);
		const result = await withinDeadline(search);
		assert.match(result.content[0].text, /cli answer/);
	} finally {
		// Every exit path — a timed-out handshake, a failed assertion — releases the held reply
		// and drops the fixture's sockets, so a regression is reported instead of hanging the run.
		clearTimeout(deadlineTimer);
		releaseInitialize?.();
		for (const socket of sockets) socket.destroy();
	}

	// The negative assertions are about a warm-up that provably succeeded — the fixture saw
	// its post-initialize request after session B had replaced A — so the discarded ready
	// notice was real, not a warm-up that never reached the daemon behind a quiet fallback.
	assert.ok(!noticesB.some((notice) => /CodeGraph ready/.test(notice.text)), "a newer session never receives another session's ready notice");
	assert.ok(!noticesA.some((notice) => /CodeGraph ready/.test(notice.text)), "a superseded session's completion notice is discarded, not re-routed");
	assert.ok(!noticesB.some((notice) => /warm-up failed|not answering/.test(notice.text)), "no failure notice leaks either");
	await settled();
});
test("a superseded session's index notices are discarded, not delivered through the older session", { timeout: 30_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	const wiring = armSessionStartWiring(t);
	// Session A: an indexed workspace whose readiness runs the fake-CLI sync that settles
	// long after session B has replaced the notice owner.
	const indexed = workspace(t);
	await writeIndex(["init", indexed], { cwd: indexed, maxBuffer: 1 });
	const a = wiring.fire(indexed);
	const fresh = workspace(t);
	// planIndexAction initialises a fresh project only when it carries a marker file.
	writeFileSync(join(fresh, "package.json"), "{}\n");
	const b = wiring.fire(fresh);

	// The deferred start line lands after the fixture's index flow settles its first
	// steps; both waits stay generous the way the wiring tests' own waits are.
	await untilNotice(b.notices, /initializing current repo/, 20_000);
	await untilNotice(b.notices, /CodeGraph index created/, 20_000);
	// A's sync (started microseconds before B's init, same fake-CLI delay) has settled
	// by the time B's creation notice is in; the settles absorb the callback turn.
	for (let settle = 0; settle < 5; settle += 1) await settled();
	assert.equal(
		a.notices.length,
		0,
		"the superseded session's deferred start line and index completion are discarded while the newer session owns the say handle",
	);
	await awaitWarmTail(b.notices);
});

test("a query or an explore in a workspace without an index brings the index up through the runtime's seed-or-init path, then answers", async (t) => {
	withoutChildEnv(t);
	withTempHome(t);
	const checks = armNoInstallChecks(t);
	const cwd = markedWorkspace(t);
	// The runtime's own commands, in the order they run: the init the readiness pass runs for a
	// workspace without an index, then the refresh every search awaits. The init writes the
	// database the way the real CLI leaves one.
	const runs: Array<{ args: string[]; cwd: string }> = [];
	const syncRun: CodegraphRun = async (args, at) => {
		runs.push({ args: [...args], cwd: at });
		if (args[0] === "init") await writeIndex([...args], { cwd: at, maxBuffer: 1 });
		return true;
	};
	const tool = createCodeGraphTool(async () => ({ stdout: "unexpected cli answer", stderr: "" }), { daemonExplore: daemonOk, rewarm: noRewarm, syncRun });

	const queried = await tool.execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);

	assert.deepEqual(queried.content, [{ type: "text", text: "daemon answer" }]);
	assert.deepEqual(runs, [
		{ args: ["init", "-y"], cwd },
		{ args: ["sync", "-q"], cwd },
	], "the readiness pass initializes first; the search's own refresh runs only once the index exists");
	assert.ok(existsSync(join(cwd, ".codegraph", "codegraph.db")), "the index exists once the search answered");
	assert.equal(checks.installs(), 0, "a search runs no install check, not even for the cold init it triggers: the check belongs to session start (S3)");
	assert.equal(checks.updates(), 0, "a search runs no update check, not even for the cold init it triggers: no npm view ever runs at search time (S3, S6)");
	assert.equal(existsSync(lockPathFor(cwd, "init")), false, "the init lease the pass took is released once it ended");
	assert.deepEqual(queried.details, {
		operation: "query",
		cwd,
		args: queryArguments(cwd),
		viaDaemon: true,
		syncTriggered: true,
		indexCreated: true,
		localExclude: { status: "added", path: excludeFile(cwd) },
	});

	// An explore takes the same path: created on demand, refreshed, then answered.
	const explored = markedWorkspace(t);
	runs.length = 0;
	const result = await tool.execute("test", { operation: "explore", query: "symbol" }, undefined, undefined, { cwd: explored } as ExtensionContext);

	assert.deepEqual(result.content, [{ type: "text", text: "daemon answer" }]);
	assert.deepEqual(runs, [
		{ args: ["init", "-y"], cwd: explored },
		{ args: ["sync", "-q"], cwd: explored },
	]);
	assert.ok(existsSync(join(explored, ".codegraph", "codegraph.db")));
	assert.equal(checks.installs() + checks.updates(), 0, "the explore's own on-demand bring-up consulted neither check either");
	assert.deepEqual(result.details, {
		operation: "explore",
		cwd: explored,
		args: ["explore", "--path", explored, "--max-files", "10", "--", "symbol"],
		viaDaemon: true,
		syncTriggered: true,
		indexCreated: true,
		localExclude: { status: "added", path: excludeFile(explored) },
	});
});
test("the on-demand init runs under the cross-session init lock: it waits out a lock another session holds and releases its own once the search ran", async (t) => {
	withoutChildEnv(t);
	withTempHome(t);
	armNoInstallChecks(t);
	const cwd = markedWorkspace(t);
	// Another session's live init lease on this workspace: the readiness pass must wait for it
	// instead of starting a second init beside the holder.
	const held = await acquireInitLock(cwd);
	assert.equal(held.outcome, "acquired", "the fixture holds the init lease");
	let released = false;
	const releaseHeld = (): void => {
		if (released) return;
		released = true;
		if (held.outcome === "acquired") held.release();
	};
	t.after(releaseHeld);
	const events: string[] = [];
	const tool = createCodeGraphTool(undefined, {
		daemonExplore: async () => {
			events.push("query");
			return { status: "ok", text: "daemon answer" };
		},
		rewarm: noRewarm,
		syncRun: async (args, at) => {
			events.push([...args].join(" "));
			if (args[0] === "init") await writeIndex([...args], { cwd: at, maxBuffer: 1 });
			return true;
		},
	});

	const search = tool.execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		deadlineTimer = setTimeout(() => reject(new Error("the search never settled once the held lock was released")), 4_000);
	});
	let result: Awaited<typeof search>;
	try {
		// Long after the pass has reached the lease, and well inside one poll of its wait loop:
		// nothing may run while the other session holds the lock.
		await new Promise<void>((resolve) => setTimeout(resolve, 100));
		assert.deepEqual(events, [], "no index command starts beside the holder");
		releaseHeld();
		result = await Promise.race([search, deadline]);
	} finally {
		// Every exit path releases the fixture's lease and drops the deadline: a failed assertion
		// must neither park the pass on a lock nothing opens nor leave a timer whose stray
		// rejection would fail whichever test runs next.
		releaseHeld();
		clearTimeout(deadlineTimer);
		void search.catch(() => { /* already reported by the deadline or the assertions */ });
	}
	assert.deepEqual(result.content, [{ type: "text", text: "daemon answer" }]);
	assert.deepEqual(events, ["init -y", "sync -q", "query"], "the init runs only once the holder released; then the search refreshes and answers");
	assert.equal(existsSync(lockPathFor(cwd, "init")), false, "the lease the pass took is released once the search ran");
});



test("a workspace that already has an index syncs, then searches, with no index brought up on the side", async (t) => {
	withoutChildEnv(t);
	withTempHome(t);
	const checks = armNoInstallChecks(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const events: string[] = [];
	const tool = createCodeGraphTool(async () => ({ stdout: "unexpected cli answer", stderr: "" }), {
		daemonExplore: async () => {
			events.push("query");
			return { status: "ok", text: "daemon answer" };
		},
		rewarm: noRewarm,
		syncRun: async (args) => {
			events.push([...args].join(" "));
			return true;
		},
	});

	const result = await tool.execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);

	assert.deepEqual(result.content, [{ type: "text", text: "daemon answer" }]);
	assert.deepEqual(events, ["sync -q", "query"], "the refresh runs before the search, and nothing else runs");
	assert.equal(checks.installs(), 0, "an indexed workspace never starts the readiness pass");
	assert.equal(checks.updates(), 0);
	assert.equal((result.details as { syncTriggered?: boolean }).syncTriggered, true);
	assert.equal((result.details as { indexCreated?: true }).indexCreated, undefined, "no index was created for this search");
});




test("a search in a workspace whose index state is unknown brings no index up: nothing initializes on a guess", async (t) => {
	withoutChildEnv(t);
	withTempHome(t);
	const checks = armNoInstallChecks(t);
	const cwd = markedWorkspace(t);
	// The "unknown" index state — an unreadable .codegraph — reached through the injected
	// reader: no filesystem fixture fails a stat on every runner (a self-referential symlink
	// needs privileges on Windows), and indexExists() alone treats unknown as no index, so an
	// unfenced on-demand bring-up would initialize on a guess.
	const restoreIndexState = armIndexStateForTest((): IndexState => "unknown");
	t.after(restoreIndexState);
	const runs: string[][] = [];
	const tool = createCodeGraphTool(async () => {
		runs.push(["cli"]);
		return { stdout: "cli answer", stderr: "" };
	}, {
		daemonExplore: daemonOk,
		rewarm: noRewarm,
		syncRun: async (args) => {
			runs.push([...args]);
			return true;
		},
	});

	const result = await tool.execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);

	assert.deepEqual(result.content, [{ type: "text", text: "daemon answer" }], "the search itself proceeds exactly as it does without an index");
	assert.deepEqual(runs, [], "neither an init nor a sync runs on a guess");
	assert.equal(checks.installs(), 0, "no readiness pass starts for an unknown state");
	assert.equal(existsSync(join(cwd, ".codegraph")), false, "nothing was created");
	assert.equal((result.details as { syncTriggered?: boolean }).syncTriggered, undefined);
});

testOnEveryPlatform("the first search of a prompt awaits its refresh before the query runs, and a later one inside the freshness window goes straight to the query", async (t, platform) => {
	withoutChildEnv(t);
	withPlatform(t, platform);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const events: string[] = [];
	const gates: Array<() => void> = [];
	const tool = createCodeGraphTool(
		async () => ({ stdout: "cli", stderr: "" }),
		{
			daemonExplore: async () => {
				events.push("query");
				return { status: "ok", text: "daemon answer" };
			},
			rewarm: noRewarm,
			syncRun: async (args) => {
				events.push("sync-start");
				await new Promise<void>((resolve) => gates.push(resolve));
				events.push("sync-end");
				return true;
			},
		},
	);
	const ctx = { cwd } as ExtensionContext;

	const first = tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, ctx);
	try {
		// The first refresh must have STARTED before its gate is released: a fixed sleep
		// races the scheduler, and an assertion that runs before the entry leaves a gate the
		// failed test never releases — the refresh then parks on a gate nothing opens. The
		// spin is bounded, so a refresh that never starts still fails.
		for (let spin = 0; spin < 200 && events.length < 1; spin += 1) await settled();
		assert.deepEqual(events, ["sync-start"], "the query waits behind its refresh");

		gates[0]?.();
		const settledFirst = await first;
		assert.equal((settledFirst.details as { syncTriggered?: boolean }).syncTriggered, true);
		assert.deepEqual(events, ["sync-start", "sync-end", "query"], "the query runs only after the refresh settled");

		const second = tool.execute("test", { operation: "explore", query: "symbol" }, undefined, undefined, ctx);
		await Promise.race([
			second,
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the second search never settled")), 3_000)),
		]);
		assert.deepEqual(
			events,
			["sync-start", "sync-end", "query", "query"],
			"a later search inside the freshness window is served from the first's settled sync",
		);
	} finally {
		// Every exit path releases every gate the fixtures created: a failed assertion must
		// not park a refresh on a gate nothing ever opens.
		for (const gate of gates) gate();
	}
});

test("a subagent child never triggers the background sync", async (t) => {
	const cwd = workspace(t);
	// An index is what makes the sync reachable at all: without one the unindexed-workspace
	// guard would return false before the child-session guard ever mattered.
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const calls: string[][] = [];
	const tool = createCodeGraphTool(
		async () => ({ stdout: "cli", stderr: "" }),
		{
			daemonExplore: daemonOk,
			rewarm: noRewarm,
			syncRun: async (args) => {
				calls.push([...args]);
				return true;
			},
		},
	);
	const previous = process.env.GENTLE_PI_AGENTS_CHILD;
	process.env.GENTLE_PI_AGENTS_CHILD = "1";
	t.after(() => {
		if (previous === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
		else process.env.GENTLE_PI_AGENTS_CHILD = previous;
	});

	const result = await tool.execute("test", { operation: "query", query: "symbol" }, undefined, undefined, { cwd } as ExtensionContext);

	assert.deepEqual(result.content, [{ type: "text", text: "daemon answer" }]);
	assert.equal((result.details as { syncTriggered?: boolean }).syncTriggered, undefined);
	await settled();
	assert.deepEqual(calls, []);
});

test("a subagent child's search in a workspace without an index is refused: index creation is parent-session-owned", async (t) => {
	withTempHome(t);
	const checks = armNoInstallChecks(t);
	const cwd = markedWorkspace(t);
	const runs: string[][] = [];
	let daemonCalls = 0;
	const tool = createCodeGraphTool(undefined, {
		daemonExplore: async () => {
			daemonCalls += 1;
			return { status: "ok", text: "daemon answer" };
		},
		rewarm: noRewarm,
		syncRun: async (args) => {
			runs.push([...args]);
			return true;
		},
	});
	const ctx = { cwd } as ExtensionContext;
	const previous = process.env.GENTLE_PI_AGENTS_CHILD;
	process.env.GENTLE_PI_AGENTS_CHILD = "1";
	t.after(() => {
		if (previous === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
		else process.env.GENTLE_PI_AGENTS_CHILD = previous;
	});

	// The child guard refuses before anything is brought up: no pass, no index command, no
	// search, and no partial index.
	const refused = await tool.execute("test", symbolQuery, undefined, undefined, ctx);
	assert.deepEqual(refused.content, [{
		type: "text",
		text: "CodeGraph init is refused in a subagent child: index creation is parent-session-owned. Query and explore the shared index instead; the parent session owns init.",
	}]);
	assert.deepEqual(refused.details, {
		status: "failed",
		operation: "query",
		cwd,
		fallback: "Use read, grep, and find for this exploration.",
	});
	assert.equal(checks.installs(), 0, "the child guard refuses before any readiness pass starts");
	assert.deepEqual(runs, [], "the child guard refuses before any index command could run");
	assert.equal(daemonCalls, 0, "a refused search never asks the daemon");
	assert.equal(existsSync(join(cwd, ".codegraph")), false, "the refusal builds no partial index");

	// Without the child flag the same search brings the index up itself: the parent session owns it.
	delete process.env.GENTLE_PI_AGENTS_CHILD;
	const allowed = await tool.execute("test", symbolQuery, undefined, undefined, ctx);
	assert.deepEqual(allowed.content, [{ type: "text", text: "daemon answer" }]);
	assert.equal(checks.installs(), 0, "the parent session's on-demand pass consults no install check: both checks belong to session start (S3)");
	assert.deepEqual(runs, [["init", "-y"]], "the parent session's pass runs the init the child was refused");
});

test("(t6c) a child's call that still asks for init gets the retired-operation reason first and runs nothing", async (t) => {
	withTempHome(t);
	const checks = armNoInstallChecks(t);
	const cwd = markedWorkspace(t);
	const calls: string[] = [];
	const tool = createCodeGraphTool(undefined, {
		daemonExplore: async () => {
			calls.push("daemon");
			return { status: "ok", text: "unexpected answer" };
		},
		rewarm: noRewarm,
		syncRun: async (args) => {
			calls.push([...args].join(" "));
			return true;
		},
	});
	const previous = process.env.GENTLE_PI_AGENTS_CHILD;
	process.env.GENTLE_PI_AGENTS_CHILD = "1";
	t.after(() => {
		if (previous === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
		else process.env.GENTLE_PI_AGENTS_CHILD = previous;
	});

	const result = await tool.execute("test", { operation: "init" } as unknown as CodeGraphToolParameters, undefined, undefined, { cwd } as ExtensionContext);

	assert.deepEqual(result.content, [{ type: "text", text: "CodeGraph has no init operation: the tool creates the index itself before a query or an explore when the workspace has none." }], "the retired operation is answered, not run");
	assert.deepEqual(calls, [], "neither an index command nor a search runs");
	assert.equal(checks.installs(), 0, "the retired operation never reaches the readiness pass");
	assert.equal(existsSync(join(cwd, ".codegraph")), false, "nothing is created");
});

test("(t6d) a parent search in an unindexed workspace without a project marker runs no readiness pass and no index command", async (t) => {
	withoutChildEnv(t);
	withTempHome(t);
	const checks = armNoInstallChecks(t);
	const cwd = workspace(t);
	const runs: string[][] = [];
	const tool = createCodeGraphTool(undefined, {
		daemonExplore: daemonOk,
		rewarm: noRewarm,
		syncRun: async (args) => {
			runs.push([...args]);
			return true;
		},
	});

	const result = await tool.execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);

	assert.deepEqual(result.content, [{ type: "text", text: "daemon answer" }], "the search proceeds as it always did without an index");
	assert.deepEqual(runs, [], "neither an init nor a sync runs");
	assert.equal(checks.installs(), 0, "no readiness pass starts where the runtime would not initialize");
	assert.equal(existsSync(join(cwd, ".codegraph")), false);
	assert.equal((result.details as { indexCreated?: true }).indexCreated, undefined, "no index was created");
});

test("a search that created the index on demand still answers and reports when git is unavailable for the local exclusion", async (t) => {
	withoutChildEnv(t);
	withTempHome(t);
	armNoInstallChecks(t);
	const cwd = markedWorkspace(t);
	const empty = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-nogit-")));
	const originalPath = process.env.PATH;
	t.after(() => {
		process.env.PATH = originalPath;
		rmSync(empty, { recursive: true, force: true });
	});
	const tool = createCodeGraphTool(undefined, {
		daemonExplore: daemonOk,
		rewarm: noRewarm,
		syncRun: async (args, at) => {
			if (args[0] === "init") await writeIndex([...args], { cwd: at, maxBuffer: 1 });
			process.env.PATH = empty; // git disappears once the index exists
			return true;
		},
	});
	const result = await tool.execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);
	process.env.PATH = originalPath;

	assert.ok((result.content[0]?.text ?? "").startsWith("daemon answer" + String.fromCharCode(10) + String.fromCharCode(10)), "the search answered through the daemon");
	assert.ok((result.content[0]?.text ?? "").includes(".codegraph/ is not excluded from git locally"), "the failed exclusion is reported beside the answer");
	assert.match(result.content[0]?.text ?? "", /keep .*codegraph.* out of the change/i);
	assert.equal((result.details as { indexCreated?: true }).indexCreated, true, "the index was created before the exclusion was attempted");
	assert.equal((result.details as { localExclude?: { status: string } }).localExclude?.status, "failed");
	assert.deepEqual(excludeLines(cwd), []);
});

test("a failed index creation still excludes the index files it left behind, without changing the failure text", async (t) => {
	withoutChildEnv(t);
	withTempHome(t);
	armNoInstallChecks(t);
	const cwd = markedWorkspace(t);
	const result = await createCodeGraphTool(undefined, {
		daemonExplore: daemonOk,
		rewarm: noRewarm,
		// The runtime's init writes the index and then fails, every attempt: what it left behind
		// is still this workspace's .codegraph, which must stay out of the change.
		syncRun: async (args, at) => {
			if (args[0] === "init") await writeIndex([...args], { cwd: at, maxBuffer: 1 });
			return false;
		},
	}).execute("test", symbolQuery, undefined, undefined, { cwd } as ExtensionContext);

	assert.deepEqual(result.content, [{
		type: "text",
		text: `CodeGraph could not create the index before searching: codegraph init failed in ${cwd} after ${INIT_RETRY_COUNT} retries; run "codegraph init" manually`,
	}]);
	assert.equal((result.details as { status: string }).status, "failed");
	assert.equal((result.details as { localExclude?: { status: string } }).localExclude?.status, "added");
	assert.equal(gitOutput(cwd, "status", "--porcelain", "--untracked-files=all"), "");
});

test("codegraphSyncFailureNotice: beside a live daemon the note is info with the self-heal hint; otherwise a warning with diagnostics", () => {
	assert.deepEqual(codegraphSyncFailureNotice("/repo", "sync", { daemonAlive: true }), {
		text: "codegraph sync failed in /repo (daemon alive; its file watcher keeps the index fresh)",
		level: "info",
	});
	assert.deepEqual(codegraphSyncFailureNotice("/repo", "sync", { daemonAlive: false, exitCode: 3, stderrTail: "lock busy" }), {
		text: "codegraph sync failed in /repo — exit 3: lock busy",
		level: "warning",
	});
	assert.deepEqual(codegraphSyncFailureNotice("/repo", "lease", {}), {
		text: "codegraph sync skipped in /repo: the cross-session sync lease is not acquirable",
		level: "warning",
	});
	assert.deepEqual(codegraphSyncFailureNotice("/repo", "sync", { daemonAlive: true, exitCode: null }), {
		text: "codegraph sync failed in /repo (daemon alive; its file watcher keeps the index fresh) — killed (timeout)",
		level: "info",
	});
});

test("warmNotice: every warm outcome carries its one notice - the ready line on any ok, wedged and failure warnings otherwise", () => {
	assert.deepEqual(warmNotice({ ok: true }, "/repo"), { text: "CodeGraph ready in /repo", level: "info" });
	assert.deepEqual(warmNotice({ ok: true, adopted: true }, "/repo"), { text: "CodeGraph ready in /repo", level: "info" });
	assert.deepEqual(warmNotice({ ok: false, wedged: true }, "/repo"), {
		text: "CodeGraph daemon in /repo is not answering; queries use the CLI fallback for now",
		level: "warning",
	});
	assert.deepEqual(warmNotice({ ok: false }, "/repo"), { text: "CodeGraph warm-up failed in /repo", level: "warning" });
});

test("indexStartNotice: init announces initialization in the approved wording; sync keeps its line", () => {
	assert.deepEqual(indexStartNotice("init"), { text: "initializing current repo for CodeGraph...", level: "info" });
	assert.deepEqual(indexStartNotice("sync"), { text: "syncing the CodeGraph index...", level: "info" });
});

test("reindexDeferredNotice: every deferred rebuild says why and that the rebuild waits for a later pass", () => {
	assert.deepEqual(reindexDeferredNotice("daemon-registry-unreadable", "/repo"), {
		text: "CodeGraph index rebuild deferred in /repo — the daemon registry is unreadable; the rebuild waits for a later pass",
		level: "info",
	});
	assert.deepEqual(reindexDeferredNotice("daemon-stop-unconfirmed", "/repo"), {
		text: "CodeGraph index rebuild deferred in /repo — a running daemon could not be confirmed stopped; the rebuild waits for a later pass",
		level: "info",
	});
	assert.deepEqual(reindexDeferredNotice("index-removal-failed", "/repo"), {
		text: "CodeGraph index rebuild deferred in /repo — the old index folder could not be removed; the rebuild waits for a later pass",
		level: "info",
	});
});

test("indexedNotice: a main-busy stand-down reports deferred initialization, never a created index", () => {
	assert.deepEqual(indexedNotice({ action: "init", ok: true }, "/repo"), { text: "CodeGraph index created", level: "info" });
	assert.deepEqual(indexedNotice({ action: "sync", ok: true }, "/repo"), { text: "CodeGraph index synced", level: "info" });
	assert.deepEqual(indexedNotice({ action: "init", ok: true, stoodDown: true }, "/repo"), {
		text: "CodeGraph index creation deferred in /repo: the main checkout is creating its index",
		level: "info",
	});
	assert.deepEqual(
		indexedNotice({ action: "sync", ok: true, stoodDown: true }, "/repo"),
		{ text: "CodeGraph index synced", level: "info" },
		"a sync stand-down keeps its synced line: another session's refresh covered the index",
	);
	assert.deepEqual(
		indexedNotice({ action: "init", ok: false, initAttempts: 4 }, "/repo"),
		{ text: 'codegraph init failed in /repo after 3 retries; run "codegraph init" manually', level: "warning" },
	);
	assert.deepEqual(indexedNotice({ action: "init", ok: false }, "/repo"), { text: "codegraph init failed in /repo", level: "warning" });
	assert.deepEqual(
		indexedNotice({ action: "sync", ok: false, daemonAlive: true, exitCode: 1 }, "/repo"),
		codegraphSyncFailureNotice("/repo", "sync", { daemonAlive: true, exitCode: 1 }),
	);
});

test("indexedNotice: an unconfirmed teardown never offers the manual init while a writer may still run", () => {
	const notice = indexedNotice({ action: "init", ok: false, initAttempts: 2, initStop: "teardown-unconfirmed" }, "/repo");
	const unconfirmedTeardown = {
		text: "codegraph init failed in /repo: the previous attempt could not be confirmed stopped, so init was not retried; retry later once no codegraph writer is running",
		level: "warning",
	} as const;
	assert.deepEqual(notice, unconfirmedTeardown, "the stop reason replaces the exhausted-retry instruction");
	assert.doesNotMatch(
		notice?.text ?? "",
		/run "codegraph init" manually/,
		"a writer that may still be running is never met by a second one the notice asks for",
	);
	assert.deepEqual(
		indexedNotice({ action: "init", ok: false, initAttempts: 1, initStop: "teardown-unconfirmed" }, "/repo"),
		unconfirmedTeardown,
		"the sequence can stop on the first attempt, so the attempt count alone never selects this notice",
	);
});

test("awaitSearchSync: a failing sync beside a live daemon notifies info, a daemon-less one keeps the warning", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const registry = join(cwd, "registry");
	mkdirSync(registry);
	const socket = join(registry, "live.sock");
	writeFileSync(socket, "");
	writeFileSync(join(registry, "record.json"), JSON.stringify({ root: cwd, socketPath: socket, startedAt: 1, pid: process.pid }));
	const notices: Array<{ text: string; level: "info" | "warning" }> = [];
	const ctx = {
		cwd,
		hasUI: true,
		ui: { notify: (text: string, level: "info" | "warning") => notices.push({ text, level }) },
	} as unknown as ExtensionContext;
	const alwaysFails = async (): Promise<boolean> => false;
	const instant = async (): Promise<void> => {};

	await awaitSearchSync(cwd, ctx, alwaysFails, { registryDir: registry, sleep: instant });
	assert.equal(notices.length, 1, "one notify for one failed refresh");
	assert.equal(notices[0].level, "info", "a live daemon self-heals the index: no warning");
	assert.match(notices[0].text, /\(daemon alive/);

	const deadCwd = workspace(t);
	await writeIndex(["init", deadCwd], { cwd: deadCwd, maxBuffer: 1 });
	const deadCtx = { cwd: deadCwd, hasUI: true, ui: { notify: (text: string, level: "info" | "warning") => notices.push({ text, level }) } } as unknown as ExtensionContext;
	const deadRun = async (): Promise<boolean> => false;
	await awaitSearchSync(deadCwd, deadCtx, deadRun, { registryDir: join(deadCwd, "no-registry"), sleep: instant });
	assert.equal(notices.length, 2);
	assert.equal(notices[1].level, "warning", "without a daemon the failure stays a warning");
	assert.equal(notices[1].text, `codegraph sync failed in ${deadCwd}`);
});

test("one budget covers the whole live-daemon refresh: the retry and its backoff draw on what the first attempt left", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const registry = join(cwd, "registry");
	mkdirSync(registry);
	const socket = join(registry, "live.sock");
	writeFileSync(socket, "");
	writeFileSync(join(registry, "record.json"), JSON.stringify({ root: cwd, socketPath: socket, startedAt: 1, pid: process.pid }));
	// The busy window that never clears: the concurrent writer (the daemon's own auto-sync) grabs
	// the lock as the first attempt fails against it and stays live for the whole backoff, so the
	// one bounded backoff runs its full delay and the retry draws on the budget that survives it. The lock
	// appears with that failure, never before the call: a writer already live when the refresh
	// starts is a refresh in progress, which the claim-then-adopt pre-check answers by running
	// nothing here — no attempt, no wait, no retry.
	let attempts = 0;
	const budgets: number[] = [];
	const sleeps: number[] = [];
	// The module's clock is driven only by the injected seams, so the budget arithmetic is
	// observable without one real 120-second wait: the sleep advances the clock exactly the
	// way the real wait would.
	let now = Date.now();
	const realNow = Date.now;
	Date.now = () => now;
	t.after(() => {
		Date.now = realNow;
	});
	const ctx = { cwd } as ExtensionContext;

	const refreshed = await awaitSearchSync(cwd, ctx, async (_args, _cwd, timeoutMs) => {
		budgets.push(timeoutMs);
		attempts += 1;
		if (attempts === 1) writeFileSync(join(cwd, ".codegraph", "codegraph.lock"), String(process.pid));
		return false;
	}, {
		registryDir: registry,
		sleep: async (ms) => {
			sleeps.push(ms);
			now += ms;
		},
	});

	assert.equal(refreshed, true, "a refresh covered the search even though the sync failed");
	assert.deepEqual(sleeps, [SYNC_RETRY_DELAY_MS], "the backoff before the one retry is the single bounded sync-retry delay");
	assert.equal(budgets.length, 2, "the failing sync beside a live daemon is retried once");
	assert.equal(budgets[0], SYNC_TIMEOUT_MS, "the first attempt gets the whole sync budget");
	assert.equal(budgets[1], SYNC_TIMEOUT_MS - SYNC_RETRY_DELAY_MS, "a fast-failing first attempt leaves the budget minus the bounded backoff for the retry");
	assert.ok(budgets[1] + sleeps.reduce((total, ms) => total + ms, 0) <= SYNC_TIMEOUT_MS, "attempt plus wait plus retry stay inside one sync budget");
});

test("a refresh whose first attempt spent the whole budget ends there: no backoff, no second attempt", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const registry = join(cwd, "registry");
	mkdirSync(registry);
	const socket = join(registry, "live.sock");
	writeFileSync(socket, "");
	writeFileSync(join(registry, "record.json"), JSON.stringify({ root: cwd, socketPath: socket, startedAt: 1, pid: process.pid }));
	const budgets: number[] = [];
	const sleeps: number[] = [];
	// The first attempt runs to its timeout, spending exactly the budget it was granted.
	let now = Date.now();
	const realNow = Date.now;
	Date.now = () => now;
	t.after(() => {
		Date.now = realNow;
	});
	const ctx = { cwd } as ExtensionContext;

	const refreshed = await awaitSearchSync(cwd, ctx, async (_args, _cwd, timeoutMs) => {
		budgets.push(timeoutMs);
		now += timeoutMs;
		return false;
	}, {
		registryDir: registry,
		sleep: async (ms) => {
			sleeps.push(ms);
			now += ms;
		},
	});

	assert.equal(refreshed, true, "the budget-exhausted refresh still settled before the search");
	assert.deepEqual(budgets, [SYNC_TIMEOUT_MS], "the whole-budget refresh makes exactly one attempt");
	assert.deepEqual(sleeps, [], "no wait fits what the first attempt already spent");
});

/** Drives the REAL session_start wiring end to end: a fake codegraph CLI first on PATH, the
 * mcp.json exposure armed on a fake io, and a captured ctx.ui.notify — everything else, from
 * workspace validation through prepareReadiness to the index run and the daemon warm, is the
 * real path (its cross-session lease tokens are acquired and released per project digest, the
 * same transient state a real session start writes). POSIX-only: the fake CLI is a shell script. */
function armSessionStartWiring(t: test.TestContext, checks: { updateCheck?: () => Promise<{ ran: boolean; version?: string; from?: string; to?: string; reason?: string }> } = {}): {
	fire: (cwd: string, hasUI?: boolean) => {
		notices: Array<{ text: string; level: string }>;
		stderr: string[];
		syncCapture: Array<{ text: string; level: string }>;
		calls: () => string[];
	};
} {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	codeGraphTools({
		registerTool() { /* the registered tool's shape is covered above */ },
		on(event, handler) { handlers.set(event, handler); },
	} as unknown as ExtensionAPI);
	const sessionStart = handlers.get("session_start") as (event: unknown, ctx: unknown) => void;
	// A headless run has no notify surface: the wiring writes its notices to stderr instead, so the
	// test captures console.error for the whole arm and restores it when the test ends.
	const stderr: string[] = [];
	const originalError = console.error;
	console.error = (...args: unknown[]) => {
		stderr.push(args.map((arg) => String(arg)).join(" "));
	};
	t.after(() => {
		console.error = originalError;
	});

	const bin = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-ss-bin-")));
	const callsLog = join(bin, "calls.log");
	// The index commands take a visible moment — the real init runs for seconds — so the
	// deferred start notice lands while the run is still in flight, exactly as it does live.
	writeFileSync(join(bin, "codegraph"), [
		"#!/bin/sh",
		'printf "%s\\n" "$1" >> "$GENTLE_SS_CALLS"',
		'case "$1" in',
		"  init|sync)",
		"    sleep 0.7",
		"    ;;",
		"esac",
		'case "$1" in',
		'  init)',
		'    if [ -n "$GENTLE_SS_INIT_FAIL" ]; then sleep 0.3; exit 1; fi',
		'    mkdir -p "$3/.codegraph"',
		'    printf "index" > "$3/.codegraph/codegraph.db"',
		"    ;;",
		"esac",
		"exit 0",
	].join("\n"));
	chmodSync(join(bin, "codegraph"), 0o755);

	const previousPath = process.env.PATH;
	const previousCalls = process.env.GENTLE_SS_CALLS;
	const previousChild = process.env.GENTLE_PI_AGENTS_CHILD;
	process.env.PATH = `${bin}:${previousPath}`;
	process.env.GENTLE_SS_CALLS = callsLog;
	delete process.env.GENTLE_PI_AGENTS_CHILD;
	// The startup fixtures' install and update checks are no-ops: the wiring under test is
	// the index and notice flow, and the real registry probe's latency (or an offline
	// runner's unreachable registry) must never gate it.
	const restoreChecks = armReadinessChecksForTest({
		installCheck: async () => ({ installed: true }),
		updateCheck: checks.updateCheck ?? (async () => ({ ran: false })),
	});
	t.after(restoreChecks);
	armExposureEnsureForTest({ read: () => "{}", write: () => { /* isolated by the fake io */ } });
	t.after(() => {
		process.env.PATH = previousPath;
		if (previousCalls === undefined) delete process.env.GENTLE_SS_CALLS;
		else process.env.GENTLE_SS_CALLS = previousCalls;
		if (previousChild === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
		else process.env.GENTLE_PI_AGENTS_CHILD = previousChild;
		armExposureEnsureForTest(undefined);
		rmSync(bin, { recursive: true, force: true });
	});

	return {
		fire: (cwd: string, hasUI = true) => {
			const notices: Array<{ text: string; level: string }> = [];
			const ctx = {
				cwd,
				hasUI,
				ui: { notify: (text: string, level: string) => notices.push({ text, level }) },
			} as unknown as ExtensionContext;
			sessionStart({ reason: "startup" }, ctx);
			// The start say is deferred past the session_start notify window, so handler-return
			// time is the dispatch baseline: the captured notices prove nothing was said yet.
			const syncCapture = notices.map((notice) => ({ ...notice }));
			return {
				notices,
				stderr,
				syncCapture,
				calls: () => (existsSync(callsLog) ? readFileSync(callsLog, "utf8").trim().split("\n") : []),
			};
		},
	};
}

/** Awaits the wiring's warm tail: the fake serve exits at once, so the adoption poll fails
 * after its bounded 5s window and the warm-up-failed warning is the flow's last notice. */
async function awaitWarmTail(notices: Array<{ text: string; level: string }>): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline && !notices.some((notice) => /warm-up failed/.test(notice.text))) {
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

/** Waits until a notice matching `pattern` lands in `notices`, bounded by `deadlineMs`. */
async function untilNotice(notices: Array<{ text: string; level: string }>, pattern: RegExp, deadlineMs: number): Promise<void> {
	const deadline = Date.now() + deadlineMs;
	while (Date.now() < deadline && !notices.some((notice) => pattern.test(notice.text))) {
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	assert.ok(notices.some((notice) => pattern.test(notice.text)), `expected a notice matching ${pattern}`);
}

/** Waits until a line matching `pattern` lands in `lines`, bounded by `deadlineMs`. */
async function untilLine(lines: string[], pattern: RegExp, deadlineMs: number): Promise<void> {
	const deadline = Date.now() + deadlineMs;
	while (Date.now() < deadline && !lines.some((line) => pattern.test(line))) {
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	assert.ok(lines.some((line) => pattern.test(line)), `expected a line matching ${pattern}`);
}

test("session_start defers the init start notice past the notify window and says it exactly once", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	const cwd = workspace(t);
	writeFileSync(join(cwd, "package.json"), "{}\n");
	const harness = armSessionStartWiring(t);

	const { notices, syncCapture, calls } = harness.fire(cwd);
	assert.deepEqual(
		syncCapture,
		[],
		"nothing is said at dispatch time: the start say is deferred past the session_start notify window so the TUI paints it",
	);

	await untilNotice(notices, /initializing current repo for CodeGraph/, 5_000);
	assert.ok(calls().includes("init"), "the real readiness path ran codegraph init while the deferred say was pending");
	assert.equal(
		notices.filter((notice) => notice.text === "initializing current repo for CodeGraph...").length,
		1,
		"the deferred start say emits exactly once with the approved wording",
	);

	await awaitWarmTail(notices);
	assert.ok(existsSync(join(cwd, ".codegraph", "codegraph.db")), "the fake init created the database");
	assert.deepEqual(notices, [
		{ text: "initializing current repo for CodeGraph...", level: "info" },
		{ text: "CodeGraph index created", level: "info" },
		{ text: "warming up CodeGraph...", level: "info" },
		{ text: `CodeGraph warm-up failed in ${cwd}`, level: "warning" },
	], "the deferred start line still precedes the created/warm notices in the chain");
});

test("session_start writes its notices to stderr when the run has no UI", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	const cwd = workspace(t);
	writeFileSync(join(cwd, "package.json"), "{}\n");
	const harness = armSessionStartWiring(t);
	const { notices, stderr } = harness.fire(cwd, false);
	await untilLine(stderr, /^\[codegraph\] initializing current repo for CodeGraph\.\.\.$/, 5_000);
	assert.deepEqual(notices, [], "a headless run has no notify surface to receive the line");
	await untilLine(stderr, /^\[codegraph\] CodeGraph index created$/, 10_000);
});
test("session_start announces a codegraph update the check ran", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	const cwd = workspace(t);
	writeFileSync(join(cwd, "package.json"), "{}\n");
	const harness = armSessionStartWiring(t, { updateCheck: async () => ({ ran: true, version: "1.6.3", from: "1.6.3", to: "1.6.4" }) });
	const { notices } = harness.fire(cwd);
	await untilNotice(notices, /^CodeGraph updated 1\.6\.3 → 1\.6\.4$/, 5_000);
	assert.ok(!notices.some((notice) => /update skipped/i.test(notice.text)), "a check that ran says nothing about skipping");
});

test("session_start says nothing about updates when none is due", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	const cwd = workspace(t);
	writeFileSync(join(cwd, "package.json"), "{}\n");
	const harness = armSessionStartWiring(t);
	const { notices } = harness.fire(cwd);
	await untilNotice(notices, /initializing current repo for CodeGraph/, 5_000);
	assert.ok(!notices.some((notice) => /CodeGraph updated|update skipped/i.test(notice.text)), "the ordinary start never narrates the update check");
});

test("session_start announces sync through the real path with the existing wording", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	const cwd = workspace(t);
	writeFileSync(join(cwd, "package.json"), "{}\n");
	mkdirSync(join(cwd, ".codegraph"));
	writeFileSync(join(cwd, ".codegraph", "codegraph.db"), "index");
	const harness = armSessionStartWiring(t);

	const { notices, syncCapture, calls } = harness.fire(cwd);
	assert.deepEqual(
		syncCapture,
		[],
		"the sync start say rides the same deferred emission: nothing is said at dispatch time",
	);

	await untilNotice(notices, /syncing the CodeGraph index/, 5_000);
	assert.equal(
		notices.filter((notice) => notice.text === "syncing the CodeGraph index...").length,
		1,
		"the deferred sync say emits exactly once with the existing wording",
	);

	await awaitWarmTail(notices);
	assert.ok(calls().includes("sync"), "the real readiness path ran the sync");
	assert.deepEqual(notices, [
		{ text: "syncing the CodeGraph index...", level: "info" },
		{ text: "CodeGraph index synced", level: "info" },
		{ text: "warming up CodeGraph...", level: "info" },
		{ text: `CodeGraph warm-up failed in ${cwd}`, level: "warning" },
	], "the sync branch's notice chain is unchanged by the deferred emission");
});

test("session_start tells the user to run init manually after the silent retries are exhausted", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	const cwd = workspace(t);
	writeFileSync(join(cwd, "package.json"), "{}\n");
	const harness = armSessionStartWiring(t);
	process.env.GENTLE_SS_INIT_FAIL = "1";
	t.after(() => {
		delete process.env.GENTLE_SS_INIT_FAIL;
	});

	const { notices, calls } = harness.fire(cwd);
	await untilNotice(notices, /run "codegraph init" manually/, 10_000);
	assert.deepEqual(notices, [
		{ text: "initializing current repo for CodeGraph...", level: "info" },
		{ text: `codegraph init failed in ${cwd} after 3 retries; run "codegraph init" manually`, level: "warning" },
	], "the exhaustion notice names the manual action and the retry count after the start line");
	assert.equal(
		calls().filter((call) => call === "init").length,
		4,
		"one initial run plus three silent retries through the real session-start path",
	);
	assert.ok(!existsSync(join(cwd, ".codegraph", "codegraph.db")), "the failing init created no database");
});

test("session_start reports a main-busy seed stand-down as deferred initialization", { timeout: 20_000 }, async (t) => {
	if (process.platform === "win32") return t.skip("POSIX fake-bin harness");
	withoutChildEnv(t);
	// A linked worktree whose main checkout holds a live init lease: the seed stands down
	// with main-busy (ok, nothing copied), and the notice must report deferral, not creation.
	const home = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-busyhome-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const previousHome = process.env.HOME;
	const previousProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	t.after(() => {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previousProfile;
	});
	const base = join(home, "repos");
	mkdirSync(base);
	const main = join(base, "main");
	mkdirSync(main);
	execFileSync("git", ["init", "-b", "main"], { cwd: main, stdio: "ignore" });
	execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "fixture"], { cwd: main, stdio: "ignore" });
	const linked = join(base, "linked");
	execFileSync("git", ["worktree", "add", "-b", "feature", linked], { cwd: main, stdio: "ignore" });
	writeFileSync(join(linked, "package.json"), "{}\n");
	// The main checkout's init lease, held live by this process: the fixture token carries
	// the real host and machine identities so the verdict reads held-live on any host.
	const now = Date.now();
	const host = leaseHostIdentity();
	const machine = leaseMachineIdentity();
	mkdirSync(join(home, ".codegraph", "locks"), { recursive: true });
	writeFileSync(lockPathFor(main, "init"), JSON.stringify({
		kind: "init",
		pid: process.pid,
		startedAt: now,
		expiresAt: now + 600_000,
		nonce: "main-busy-fixture",
		...(host === null ? {} : { host }),
		...(machine === null ? {} : { machine }),
	}));

	const harness = armSessionStartWiring(t);
	const { notices, calls } = harness.fire(linked);
	await untilNotice(notices, /CodeGraph index creation deferred/, 10_000);
	assert.ok(!notices.some((notice) => notice.text === "CodeGraph index created"), "the stand-down never claims a created index");
	assert.ok(!notices.some((notice) => /warming up CodeGraph/.test(notice.text)), "a stand-down warms nothing");
	assert.ok(!calls().includes("init"), "no init runs: the main checkout owns index creation right now");
	assert.equal(existsSync(join(linked, ".codegraph", "codegraph.db")), false, "the worktree still has no database");
	await settled();
});


test("(t10a) a delayed start notice drops its line on a stale session ctx instead of crashing the process", async (t) => {
	// POSIX-only: the fake CLI is a shell script.
	if (process.platform === "win32") return t.skip("POSIX-only: the fake CLI is a shell script");
	withoutChildEnv(t);
	withTempHome(t);
	armNoInstallChecks(t);
	const bin = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-stale-bin-")));
	writeFileSync(join(bin, "codegraph"), "#!/bin/sh\nsleep 0.6\nexit 0\n");
	chmodSync(join(bin, "codegraph"), 0o755);
	const previousPath = process.env.PATH;
	process.env.PATH = `${bin}:${previousPath}`;
	t.after(() => {
		process.env.PATH = previousPath;
		rmSync(bin, { recursive: true, force: true });
	});
	// An indexed project plans the sync, whose start notice is the one the timer defers.
	const cwd = markedWorkspace(t);
	mkdirSync(join(cwd, ".codegraph"));
	writeFileSync(join(cwd, ".codegraph", "codegraph.db"), "index");

	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	codeGraphTools({
		registerTool() {
			/* the registered tool's shape is covered above */
		},
		on(event, handler) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI);
	const sessionStart = handlers.get("session_start") as (event: unknown, ctx: unknown) => void;

	// Pi throws from ctx.hasUI once a session was replaced or reloaded; a notice that outlives
	// its session by even one timer tick must drop the line, never raise out of the timer.
	const crashes: unknown[] = [];
	const onCrash = (reason: unknown): void => {
		crashes.push(reason);
	};
	process.on("uncaughtException", onCrash);
	t.after(() => {
		process.off("uncaughtException", onCrash);
	});
	const stale = {
		cwd,
		get hasUI(): boolean {
			throw new Error("This extension ctx is stale after session replacement or reload.");
		},
	} as unknown as ExtensionContext;
	sessionStart({ reason: "startup" }, stale);
	await new Promise((resolve) => setTimeout(resolve, START_NOTICE_DELAY_MS + 250));
	assert.deepEqual(crashes, [], "a stale ctx drops its notice instead of crashing the process");
});

test("consultCodegraphForMemoryGate: the memory gate's consult is one refresh then one minimal explore, and a failing explore never throws", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	const explores: Array<{ cwd: string; parameters: unknown; timeoutMs: number }> = [];
	const explore: DaemonExplore = async (at, parameters, timeoutMs) => {
		explores.push({ cwd: at, parameters: { ...parameters }, timeoutMs });
		return undefined;
	};
	// An unindexed workspace refreshes nothing, so the consult's only observable step is the explore.
	await consultCodegraphForMemoryGate(cwd, { cwd } as ExtensionContext, { explore });
	assert.deepEqual(explores, [{ cwd, parameters: { operation: "explore", query: "codegraph" }, timeoutMs: 5_000 }], "one minimal explore, bounded, for the gate's workspace");
	explores.length = 0;
	await consultCodegraphForMemoryGate(cwd, { cwd } as ExtensionContext, { explore: async () => {
		throw new Error("daemon unavailable");
	} });
	assert.deepEqual(explores, [], "a rejected explore settles the consult without throwing");
});

test("consultCodegraphForMemoryGate: a failing refresh reaches no UI, unlike the tool's own refresh", async (t) => {
	withoutChildEnv(t);
	const cwd = workspace(t);
	await writeIndex(["init", cwd], { cwd, maxBuffer: 1 });
	const notices: Array<{ text: string; level: string }> = [];
	const ctx = {
		cwd,
		hasUI: true,
		ui: { notify: (text: string, level: string) => notices.push({ text, level }) },
	} as unknown as ExtensionContext;
	let syncs = 0;
	await consultCodegraphForMemoryGate(cwd, ctx, {
		run: async () => {
			syncs += 1;
			throw new Error("boom: refresh exploded");
		},
		explore: async () => undefined,
	});
	assert.equal(syncs, 1, "the refresh ran once for the indexed workspace");
	assert.deepEqual(notices, [], "silent: the consult asks for no UI line");
});
