import assert from "node:assert/strict";
import test from "node:test";
import { isNetworkPathEntry, pathEnvWithoutNetworkEntries } from "../src/lib/win32-network-path.ts";

/** A backslash without a backslash literal: keeps the network fixtures transport-safe. */
const BS = String.fromCharCode(92);
const UNC_PREFIX = BS + BS;
const SHARE = UNC_PREFIX + "host" + BS + "share";
const LOCAL = ["C:", "local"].join(BS);
const TOOLS = ["D:", "tools"].join(BS);
const HOME = ["C:", "home"].join(BS);

/** Pins process.platform for the test's lifetime: the predicate and the filter read it directly. */
function withPlatform(t: test.TestContext, platform: NodeJS.Platform): void {
  const previous = process.platform;
  Object.defineProperty(process, "platform", { configurable: true, value: platform });
  t.after(() => Object.defineProperty(process, "platform", { configurable: true, value: previous }));
}

test("isNetworkPathEntry: a UNC spelling — backslashes or forward slashes, quoted or padded — names a network location", (t) => {
  withPlatform(t, "win32");
  const devicePath = UNC_PREFIX + "?" + BS + ["C:", "x"].join(BS);
  for (const entry of [SHARE, "//host/share", devicePath, '"' + SHARE + '"', "  " + SHARE + "  "]) {
    assert.equal(isNetworkPathEntry(entry), true, JSON.stringify(entry));
  }
});

test("isNetworkPathEntry: a drive letter, a bare drive, a relative entry, an empty entry and a lone quote are not network locations", (t) => {
  withPlatform(t, "win32");
  // A mapped drive is the accepted residual: the letter hides the network behind it, and a local
  // drive must keep resolving.
  for (const entry of [["C:", "x"].join(BS), "C:", "relative" + BS + "dir", ["Z:", "mapped"].join(BS), '"' + ["C:", "Program Files"].join(BS) + '"', "", '"']) {
    assert.equal(isNetworkPathEntry(entry), false, JSON.stringify(entry));
  }
});

test("isNetworkPathEntry: off win32 nothing is a network location, not even a UNC share", (t) => {
  withPlatform(t, "darwin");
  assert.equal(isNetworkPathEntry(SHARE), false);
  assert.equal(isNetworkPathEntry("//host/share"), false);
});

test("pathEnvWithoutNetworkEntries: off win32 the environment is the very object", (t) => {
  withPlatform(t, "linux");
  const env = { Path: SHARE + ";" + LOCAL };
  assert.strictEqual(pathEnvWithoutNetworkEntries(env), env);
});

test("pathEnvWithoutNetworkEntries: without a network entry the environment is the very object", (t) => {
  withPlatform(t, "win32");
  const env = { PATH: [LOCAL, TOOLS, '"C:' + BS + 'Program Files' + BS + 'git"'].join(";"), HOME };
  assert.strictEqual(pathEnvWithoutNetworkEntries(env), env, "nothing to drop: the spawning process's object rides unchanged");
});

test("pathEnvWithoutNetworkEntries: a network entry is dropped from the PATH spelling the environment carries, and from nothing else", (t) => {
  withPlatform(t, "win32");
  const path = [SHARE, LOCAL, "//host/share", TOOLS].join(";");
  const env = { Path: path, HOME };
  const filtered = pathEnvWithoutNetworkEntries(env);
  assert.notStrictEqual(filtered, env, "a copy: the spawning process's own environment is never mutated");
  assert.deepEqual(Object.keys(filtered), ["Path", "HOME"], "the spelling that was present, and no key added");
  assert.equal(filtered.Path, [LOCAL, TOOLS].join(";"), "the network entries are dropped; the rest keep their order and spelling");
  assert.equal(filtered.HOME, HOME, "every other variable is untouched");
  assert.equal(env.Path, path, "the input keeps its PATH");
});

test("pathEnvWithoutNetworkEntries: both spellings are filtered when both are present", (t) => {
  withPlatform(t, "win32");
  const filtered = pathEnvWithoutNetworkEntries({ PATH: "//host/share;" + LOCAL, Path: '"' + SHARE + '";' + TOOLS, OTHER: "x" });
  assert.deepEqual(filtered, { PATH: LOCAL, Path: TOOLS, OTHER: "x" });
});

test("pathEnvWithoutNetworkEntries: a network entry alone leaves an empty PATH; the empty remainders go with it", (t) => {
  withPlatform(t, "win32");
  assert.deepEqual(pathEnvWithoutNetworkEntries({ Path: SHARE }), { Path: "" }, "no entry is left, and the variable itself stays");
  assert.deepEqual(pathEnvWithoutNetworkEntries({ Path: SHARE + ";;" + LOCAL + ";" }), { Path: LOCAL }, "the empty entries drop together with the network entry");
});
