import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { clearCodegraphResolveCache } from "../src/lib/codegraph-cli-resolve.ts";
import { tryAcquireSyncLease } from "../src/lib/codegraph-lease.ts";
import { SYNC_RETRY_DELAY_MS, SYNC_TIMEOUT_MS, prepareReadiness, runCodegraph, syncBeforeSearch, type ReadinessInput } from "../src/lib/codegraph-readiness.ts";

type Report = { ok: boolean; exitCode?: number | null; stderrTail?: string };

/** The ceiling the spec sets on the retry backoff beside a live daemon. */
const BACKOFF_CEILING_MS = 500;
/** Real-clock headroom over that ceiling before a wait counts as the old flat 2 s. */
const REAL_CLOCK_SLACK_MS = 500;

function scratch(t: test.TestContext, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `t1-verifier-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An indexed project: the index plan answers sync for it. */
function indexedProject(t: test.TestContext, name: string): string {
  const cwd = scratch(t, name);
  mkdirSync(join(cwd, ".codegraph"));
  writeFileSync(join(cwd, ".codegraph", "codegraph.db"), "index");
  return cwd;
}

/** A daemon registry holding one live daemon for cwd, so the daemon-live sync branch runs. */
function liveRegistry(t: test.TestContext, cwd: string, name: string): string {
  const registry = scratch(t, `${name}-registry`);
  const socket = join(registry, "live.sock");
  writeFileSync(socket, "");
  writeFileSync(join(registry, "record.json"), JSON.stringify({ root: cwd, socketPath: socket, startedAt: 1, pid: process.pid }));
  return registry;
}

/** What one refresh ran: command vectors, backoffs, budgets and failure reports. */
function trace() {
  return {
    calls: [] as string[],
    sleeps: [] as number[],
    budgets: [] as number[],
    failures: [] as Array<{ stage: string; info: Record<string, unknown> }>,
  };
}

/** The lock refusal a real sync beside a live daemon reports. */
const LOCK_REFUSED: Report = { ok: false, exitCode: 1, stderrTail: "database is locked by another process (PID = daemon)" };

/** A readiness input whose only seams are the injected ones; nothing real is spawned. */
function input(cwd: string, registry: string, overrides: Partial<ReadinessInput>): ReadinessInput {
  return {
    cwd,
    registryDir: registry,
    env: {},
    reason: "startup",
    isProjectRoot: () => true,
    run: async () => true,
    warm: async () => true,
    installCheck: async () => ({ installed: true }),
    updateCheck: async () => ({ ran: false }),
    ...overrides,
  };
}

test("S1: the sync retry backoff is 300 ms and one refused sync beside a live daemon costs one real backoff under the 500 ms ceiling", async (t) => {
  assert.equal(SYNC_RETRY_DELAY_MS, 300, "sized to the daemon lock window, not the old flat 2 s");
  const cwd = indexedProject(t, "s1-clock");
  const registry = liveRegistry(t, cwd, "s1-clock");
  const seen = trace();
  const started = Date.now();
  await syncBeforeSearch({
    cwd,
    registryDir: registry,
    run: async (args, _cwd, _timeoutMs, _onSpawn, onInfo) => {
      seen.calls.push(args.join(" "));
      if (seen.calls.length === 1) onInfo?.(LOCK_REFUSED);
      return seen.calls.length > 1;
    },
    onFailed: (stage, info) => {
      seen.failures.push({ stage, info: { ...info } });
    },
  });
  const elapsed = Date.now() - started;
  assert.deepEqual(seen.calls, ["sync -q", "sync -q"], "still exactly one retry");
  assert.deepEqual(seen.failures, [], "the retry succeeded, so nothing is reported");
  assert.ok(elapsed >= SYNC_RETRY_DELAY_MS, `the real backoff was waited: ${elapsed} ms`);
  assert.ok(elapsed < BACKOFF_CEILING_MS + REAL_CLOCK_SLACK_MS, `one refused sync costs the daemon lock window backoff, not the old flat 2 s: ${elapsed} ms`);
});

test("S1: both attempts and the backoff still draw on one SYNC_TIMEOUT_MS budget", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const quick = indexedProject(t, "s1-budget-quick-fail");
  const seen = trace();
  await syncBeforeSearch({
    cwd: quick,
    registryDir: liveRegistry(t, quick, "s1-budget-quick-fail"),
    sleep: async (ms) => {
      seen.sleeps.push(ms);
      now += ms;
    },
    run: async (args, _cwd, timeoutMs, _onSpawn, onInfo) => {
      seen.calls.push(args.join(" "));
      seen.budgets.push(timeoutMs);
      if (seen.calls.length === 1) onInfo?.(LOCK_REFUSED);
      return seen.calls.length > 1;
    },
  });
  assert.deepEqual(seen.sleeps, [SYNC_RETRY_DELAY_MS], "exactly one backoff separates the attempts");
  assert.deepEqual(seen.budgets, [SYNC_TIMEOUT_MS, SYNC_TIMEOUT_MS - SYNC_RETRY_DELAY_MS], "the retry gets only what the first attempt and the backoff left of the budget");

  const slow = indexedProject(t, "s1-budget-spent");
  const spent = trace();
  await syncBeforeSearch({
    cwd: slow,
    registryDir: liveRegistry(t, slow, "s1-budget-spent"),
    sleep: async (ms) => {
      spent.sleeps.push(ms);
    },
    run: async (args, _cwd, timeoutMs, _onSpawn, onInfo) => {
      spent.calls.push(args.join(" "));
      spent.budgets.push(timeoutMs);
      if (spent.calls.length === 1) {
        onInfo?.(LOCK_REFUSED);
        now += SYNC_TIMEOUT_MS;
      }
      return spent.calls.length > 1;
    },
    onFailed: (stage, info) => {
      spent.failures.push({ stage, info: { ...info } });
    },
  });
  assert.deepEqual(spent.calls, ["sync -q"], "a first attempt that spent the whole budget buys no retry");
  assert.deepEqual(spent.sleeps, [], "and waits no backoff");
  assert.deepEqual(spent.failures, [{ stage: "sync", info: { daemonAlive: true, exitCode: 1, stderrTail: LOCK_REFUSED.stderrTail } }], "the first failure is what gets reported");
});

test("S3: a sync the CLI never ran fails at once beside a live daemon: one attempt, no backoff, the same failure report", async (t) => {
  const cwd = indexedProject(t, "s3-never-ran");
  const seen = trace();
  await syncBeforeSearch({
    cwd,
    registryDir: liveRegistry(t, cwd, "s3-never-ran"),
    sleep: async (ms) => {
      seen.sleeps.push(ms);
    },
    run: async (args, _cwd, _timeoutMs, _onSpawn, onInfo) => {
      seen.calls.push(args.join(" "));
      // The runner report for a refused spawn: the command never started, so it carries no exit code.
      onInfo?.({ ok: false, stderrTail: "spawn codegraph ENOENT" });
      return false;
    },
    onFailed: (stage, info) => {
      seen.failures.push({ stage, info: { ...info } });
    },
  });
  assert.deepEqual(seen.calls, ["sync -q"], "no retry: the same spawn fails the same way");
  assert.deepEqual(seen.sleeps, [], "no backoff precedes a retry that cannot help");
  assert.deepEqual(seen.failures, [{ stage: "sync", info: { daemonAlive: true, exitCode: undefined, stderrTail: "spawn codegraph ENOENT" } }], "the first failure is reported once with its command info");
});

test("S3: only a missing exit code means the command never ran; a killed run, a zero exit, an unreported failure and a lock refusal keep the single retry", async (t) => {
  const cases: Array<[string, Report | undefined]> = [
    ["killed", { ok: false, exitCode: null }],
    ["zero-exit", { ok: false, exitCode: 0 }],
    ["unreported", undefined],
    ["refused", LOCK_REFUSED],
  ];
  for (const [name, report] of cases) {
    const cwd = indexedProject(t, `s3-${name}`);
    const seen = trace();
    await syncBeforeSearch({
      cwd,
      registryDir: liveRegistry(t, cwd, `s3-${name}`),
      sleep: async (ms) => {
        seen.sleeps.push(ms);
      },
      run: async (args, _cwd, _timeoutMs, _onSpawn, onInfo) => {
        seen.calls.push(args.join(" "));
        if (seen.calls.length === 1 && report !== undefined) onInfo?.(report);
        return seen.calls.length > 1;
      },
      onFailed: () => {
        assert.fail(`${name}: the retry succeeds, so nothing is reported`);
      },
    });
    assert.deepEqual(seen.calls, ["sync -q", "sync -q"], `${name}: exactly one retry`);
    assert.deepEqual(seen.sleeps, [SYNC_RETRY_DELAY_MS], `${name}: exactly one backoff`);
  }
});

test("S3: prepareReadiness keeps its whole verdict for a never-run sync: failed, one report, the index still warmed", async (t) => {
  const cwd = indexedProject(t, "s3-readiness");
  const registry = liveRegistry(t, cwd, "s3-readiness");
  const seen = trace();
  const events: unknown[] = [];
  const warms: string[] = [];
  const result = await prepareReadiness(input(cwd, registry, {
    sleep: async (ms) => {
      seen.sleeps.push(ms);
    },
    run: async (args, _cwd, _timeoutMs, _onSpawn, onInfo) => {
      seen.calls.push(args.join(" "));
      onInfo?.({ ok: false });
      return false;
    },
    warm: async () => {
      warms.push("warm");
      return true;
    },
    onIndexed: (indexed) => {
      events.push({ ...indexed });
    },
  }));
  assert.deepEqual(result, { action: "sync", ok: false, warm: "ok" }, "a failed sync still leaves an index to warm");
  assert.deepEqual(seen.calls, ["sync -q"], "one attempt");
  assert.deepEqual(seen.sleeps, [], "no backoff");
  assert.deepEqual(events, [{ action: "sync", ok: false, daemonAlive: true, exitCode: undefined, stderrTail: undefined }], "the report keeps its shape");
  assert.deepEqual(warms, ["warm"], "the warm-up still runs once");
});

test("S3: the daemon-live sync lease is free again after a never-run sync", async (t) => {
  const cwd = indexedProject(t, "s3-lease");
  const locksDir = scratch(t, "s3-locks");
  await syncBeforeSearch({
    cwd,
    registryDir: liveRegistry(t, cwd, "s3-lease"),
    locksDir,
    run: async (_args, _cwd, _timeoutMs, _onSpawn, onInfo) => {
      onInfo?.({ ok: false });
      return false;
    },
  });
  const again = tryAcquireSyncLease(cwd, locksDir);
  assert.ok(again !== undefined, "a later refresh can claim the sync lease again: nothing stays held behind a spawn that never ran");
  again?.release();
});

test("S3: with no codegraph launcher to spawn, a search-time sync beside a live daemon spawns once and waits no backoff", async (t) => {
  if (process.platform === "win32") {
    t.skip("cmd.exe answers a missing launcher with its own exit code");
    return;
  }
  const cwd = indexedProject(t, "s3-real-spawn");
  const registry = liveRegistry(t, cwd, "s3-real-spawn");
  const realPath = process.env.PATH;
  process.env.PATH = "";
  t.after(() => {
    process.env.PATH = realPath;
    clearCodegraphResolveCache();
  });
  clearCodegraphResolveCache();
  const seen = trace();
  const started = Date.now();
  await syncBeforeSearch({
    cwd,
    registryDir: registry,
    // The real runner: its own spawn fails, the way a missing binary does.
    run: async (args, cwdArg, timeoutMs, onSpawn, onInfo) => {
      seen.calls.push(args.join(" "));
      return runCodegraph(args, cwdArg, timeoutMs, onSpawn, onInfo);
    },
    onFailed: (stage, info) => {
      seen.failures.push({ stage, info: { ...info } });
    },
  });
  const elapsed = Date.now() - started;
  assert.deepEqual(seen.calls, ["sync -q"], "one spawn attempt");
  assert.deepEqual(seen.failures, [{ stage: "sync", info: { daemonAlive: true, exitCode: undefined, stderrTail: undefined } }], "the spawn failure is reported once");
  assert.ok(elapsed < BACKOFF_CEILING_MS + REAL_CLOCK_SLACK_MS, `a missing binary no longer costs the flat 2 s backoff: ${elapsed} ms`);
});