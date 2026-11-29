import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isNetworkPathEntry, pathEnvWithoutNetworkEntries } from "../src/lib/win32-network-path.ts";
import { clearCodegraphResolveCache, resolveCodegraphShimState, type ResolveCodegraphIo } from "../src/lib/codegraph-cli-resolve.ts";
import { WARM_UP_DAEMON_IDLE_TIMEOUT_MS, warmUpDaemonEnv } from "../src/lib/codegraph-readiness.ts";
import { defaultGitRunOptions, findCodeGraphNodeScriptOnPath } from "../src/extensions/codegraph-tools.ts";

const BS = String.fromCharCode(92);
const SHARE = BS + BS + "host" + BS + "share";
const LOCAL = ["C:", "local"].join(BS);
const TOOLS = ["D:", "tools"].join(BS);
const QUOTED_SLASHED = "  " + '"' + "//host/share" + '"' + "  ";

/** The tests that already hold a platform pin: one restore hook per test, registered by its first
 * pin. The runner plays a test's after hooks in registration order, so nested pins would restore
 * one another's values and strand the last fake platform in every later test file. */
const pinned = new WeakSet<test.TestContext>();

function withPlatform(t: test.TestContext, platform: NodeJS.Platform): void {
  if (pinned.has(t)) {
    Object.defineProperty(process, "platform", { configurable: true, value: platform });
    return;
  }
  pinned.add(t);
  const previous = process.platform;
  Object.defineProperty(process, "platform", { configurable: true, value: platform });
  t.after(() => Object.defineProperty(process, "platform", { configurable: true, value: previous }));
}

function setPath(path: string): void {
  process.env.Path = path;
  process.env.PATH = path;
}

function restorePathAfter(t: test.TestContext): void {
  const previousPosix = process.env.PATH;
  const previousWindows = process.env.Path;
  t.after(() => {
    if (previousPosix === undefined) delete process.env.PATH;
    else process.env.PATH = previousPosix;
    if (previousWindows === undefined) delete process.env.Path;
    else process.env.Path = previousWindows;
  });
}

function recordingIo(path: string): { io: ResolveCodegraphIo; probed: string[] } {
  const probed: string[] = [];
  return {
    probed,
    io: {
      platform: () => "win32",
      arch: () => "x64",
      pathEnv: () => path,
      exists: (candidate) => {
        probed.push(candidate);
        return false;
      },
      read: () => "",
      realpath: (candidate) => candidate,
    },
  };
}

/** An npm global bin directory fixture: the cmd shim plus the package its script lives in. */
function binFixture(root: string, name: string): { dir: string; script: string } {
  const dir = realpathSync(mkdtempSync(join(root, name + "-")));
  const pkg = join(dir, "node_modules", "@colbymchenry", "codegraph");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@colbymchenry/codegraph", bin: "cli.js" }));
  writeFileSync(join(pkg, "cli.js"), "process.stdout.write('fixture');");
  writeFileSync(join(dir, "codegraph.cmd"), "@echo off");
  return { dir, script: join(pkg, "cli.js") };
}

/** The PATH the real environment carries, with one network entry first and a non-network extra first of all. */
function realPathWithNetworkFirst(extraFirst: string): { original: string; network: string } {
  const original = process.env.Path ?? process.env.PATH ?? "";
  const network = [BS, BS, "r402-dead-share", BS, "bin"].join("");
  setPath([extraFirst, network, ...original.split(";")].join(";"));
  return { original, network };
}

test("R402 probe: the network predicate on win32 - every spelling skipped, every spelling kept", (t) => {
  withPlatform(t, "win32");
  const skipped = [SHARE, BS + BS + "host", SHARE + BS + "bin", "//host/share", "//host/share/bin", BS + BS + "?" + BS + ["C:", "x"].join(BS), '"' + SHARE + '"', "  " + SHARE + "  ", QUOTED_SLASHED];
  const kept = [["C:", ""].join(BS), "C:", ["D:", "tools"].join(BS), "relative" + BS + "dir", ["C:", "Program Files", "nodejs"].join(BS), ["C:", "x", BS, "y"].join(BS), ["C:", "", "host", "share"].join(BS), BS + "host" + BS + "share", "/host/share", "", "   ", '"', '""'];
  for (const entry of skipped) assert.equal(isNetworkPathEntry(entry), true, JSON.stringify(entry));
  for (const entry of kept) assert.equal(isNetworkPathEntry(entry), false, JSON.stringify(entry));
});

test("R402 probe: off win32 no spelling is a network entry and the filter answers the very object", (t) => {
  for (const platform of ["linux", "darwin", "freebsd"] as const) {
    withPlatform(t, platform);
    for (const entry of [SHARE, "//host/share", '"' + SHARE + '"']) assert.equal(isNetworkPathEntry(entry), false, platform + " " + JSON.stringify(entry));
    const env = { PATH: "//host/share:" + LOCAL };
    assert.strictEqual(pathEnvWithoutNetworkEntries(env), env, platform);
  }
});

test("R402 probe: identity when nothing matches, an equal-key copy that leaves its input alone when something does", (t) => {
  withPlatform(t, "win32");
  const quiet = { Path: [LOCAL, "", TOOLS, '"', "   "].join(";"), HOME: ["C:", "home"].join(BS) };
  assert.strictEqual(pathEnvWithoutNetworkEntries(quiet), quiet, "no network entry: the very object, whatever else the PATH holds");
  const odd: NodeJS.ProcessEnv = { Path: undefined, X: "1" };
  assert.strictEqual(pathEnvWithoutNetworkEntries(odd), odd, "an undefined PATH is nothing to filter");

  const loud = { HOME: ["C:", "home"].join(BS), Path: [SHARE, LOCAL, "", '"' + SHARE + '"', TOOLS, ""].join(";"), OTHER: "x" };
  const loudSnapshot = JSON.stringify(loud);
  const filtered = pathEnvWithoutNetworkEntries(loud);
  assert.notStrictEqual(filtered, loud, "a network entry: a copy");
  assert.equal(JSON.stringify(loud), loudSnapshot, "the input is never mutated");
  assert.deepEqual(Object.keys(filtered), Object.keys(loud), "same keys, same order; none added, none dropped");
  assert.equal(filtered.Path, [LOCAL, TOOLS].join(";"), "network entries and the empty remainders drop; the rest keep order and spelling");
  assert.equal(filtered.HOME, loud.HOME);
  assert.equal(filtered.OTHER, "x");

  const realPath = process.env.Path ?? process.env.PATH ?? "";
  assert.equal(pathEnvWithoutNetworkEntries(process.env) === process.env, !realPath.split(";").some(isNetworkPathEntry), "the real environment: the very object exactly when its PATH has no network entry");
});

test("R402 probe: filtering the real environment adds no key, changes nothing in the input, and drops only the network entries", (t) => {
  withPlatform(t, "win32");
  restorePathAfter(t);
  const original = process.env.Path ?? process.env.PATH ?? "";
  setPath([original, SHARE].join(";"));
  const keysBefore = Object.keys(process.env).join("|");
  const posixBefore = process.env.PATH;
  const filtered = pathEnvWithoutNetworkEntries(process.env);
  assert.notStrictEqual(filtered, process.env, "a copy");
  assert.equal(process.env.Path, [original, SHARE].join(";"), "the input's PATH is untouched");
  assert.equal(process.env.PATH, posixBefore, "the input's other spelling is untouched");
  assert.equal(Object.keys(process.env).join("|"), keysBefore, "no key added to the input");
  assert.deepEqual(Object.keys(filtered), Object.keys(process.env), "the copy carries exactly the input's keys");
  const expected = original.split(";").filter((entry) => entry.trim().length > 0);
  assert.deepEqual((filtered.Path ?? filtered.PATH ?? "").split(";"), expected, "the copy's PATH is the original minus its network entry (and its empty entries)");
  assert.equal((filtered.PATH ?? "").split(";").includes(SHARE), false, "both spellings are filtered");
});

test("R402 probe: the resolver's win32 scan steps over every network spelling before anything under it is asked", (t) => {
  withPlatform(t, "win32");
  clearCodegraphResolveCache();
  t.after(clearCodegraphResolveCache);
  const { io, probed } = recordingIo([SHARE, '"' + SHARE + '"', "//host/share", LOCAL].join(";"));
  assert.deepEqual(resolveCodegraphShimState(io), { status: "miss" });
  assert.deepEqual(probed, [[LOCAL, "codegraph.cmd"].join(BS)], "only the local entry is asked, once");
});

test("R402 probe: the package scan steps over a network-spelled directory and keeps PATH order for local ones", (t) => {
  withPlatform(t, "win32");
  restorePathAfter(t);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "r402-probe-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = binFixture(root, "first");
  const second = binFixture(root, "second");
  setPath([[BS, BS, "?", BS].join("") + first.dir, second.dir].join(";"));
  assert.equal(findCodeGraphNodeScriptOnPath(), second.script, "the network spelling is never scanned; the local entry behind it is found");
  setPath([first.dir, second.dir].join(";"));
  assert.equal(findCodeGraphNodeScriptOnPath(), first.script, "two local entries keep their PATH order");
});

test("R402 durable: defaultGitRun's git child is handed the PATH without its network entries", (t) => {
  withPlatform(t, "win32");
  restorePathAfter(t);
  const original = process.env.Path ?? process.env.PATH ?? "";
  const network = [BS, BS, "r402-dead-share", BS, "bin"].join("");
  setPath([network, ...original.split(";")].join(";"));
  const options = defaultGitRunOptions("C:" + BS);
  assert.notStrictEqual(options.env, process.env, "a copy, never the spawning process's own object");
  assert.deepEqual((options.env?.Path ?? options.env?.PATH ?? "").split(";"), original.split(";").filter((entry) => entry.trim().length > 0), "the git child's PATH is the original without the network entry");
  assert.equal(options.env?.HOME, process.env.HOME, "every other variable rides along");
  setPath(original);
  assert.strictEqual(defaultGitRunOptions("C:" + BS).env, process.env, "no network entry: the very object");
});

test("R402 durable: warmUpDaemonEnv hands the warm-up child the PATH without its network entries, with and without the idle floor", (t) => {
  withPlatform(t, "win32");
  restorePathAfter(t);
  const previousFloor = process.env.CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS;
  t.after(() => {
    if (previousFloor === undefined) delete process.env.CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS;
    else process.env.CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS = previousFloor;
  });
  delete process.env.CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS;
  const { network } = realPathWithNetworkFirst(["C:", "first"].join(BS));
  const env = warmUpDaemonEnv();
  assert.notStrictEqual(env, process.env, "the warm-up never hands the spawning process's own object while a network entry is on PATH");
  assert.equal((env.Path ?? env.PATH ?? "").split(";").includes(network), false, "without the user's idle floor");
  assert.equal(env.CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS, String(WARM_UP_DAEMON_IDLE_TIMEOUT_MS), "the floor still rides");
  process.env.CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS = "120000";
  const kept = warmUpDaemonEnv();
  assert.equal((kept.Path ?? kept.PATH ?? "").split(";").includes(network), false, "the user's own idle value rides, and still without the network entry");
  assert.equal(kept.CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS, "120000");
});
