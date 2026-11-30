# Fix run-4 macOS perf findings: R4-1 prompt-first sync, R4-4 launcher resolver

Post-run-4 (tmp/codegraph-macos-perf/report.md) fix work on the extension code only,
user-approved scope T1+T2. Detection ruled out everything else for this repo.

## Specs

- S1: "plan to address r4-1 and other findings" (user request, verbatim).
- S2: "R4-1 + resolver (T1+T2)" (user's approved scope, verbatim from the structured prompt: "Also extend the darwin launcher resolver to pnpm/npm layouts to kill the launcher hop on non-bun installs.").
- S3: R4-1 measured evidence — the first search of every prompt pays a `sync -q` even beside a live, serving daemon: warm repo 300.1/308.4 p50/p95 ms; gentle-clone (21.5k files) query 917.5/927.6 and explore 1094.5/1132.5, overhead p95 925.8/1098.3 vs the 500 ms budget — the only budget FAIL. Same-prompt searches are 0.8–37 ms.
- S4: R4-4/run-3-R5 measured evidence — PATH launcher `codegraph --version` 142.5 ms vs 43.8 ms direct bundle-node (x3.2); run 3 measured 432/733 ms first search on pnpm layouts because `resolveDarwinLauncherWith` (src/lib/codegraph-cli-resolve.ts:223-241) only recognizes the bun-global npm-shim layout and misses pnpm.

## Tasks

- T1 (S1-S3): Remove the win32-only guard on the live-daemon freshness credit in `awaitSearchSync` (src/extensions/codegraph-tools.ts:1735) so darwin/Linux also skip the prompt-first sync when `daemonFor().alive && daemonHealth() === "ok"`; keep fail-closed (anything short of a live daemon with an answered probe still syncs). Route: inline, test-first (RED on pinned darwin), differential check for the shared `awaitSearchSync` (memory-gate consult), independent verifier (Risk item 3). Commit: 82342d4 (RED observed: 1 sync spawn beside a serving daemon on darwin; after: 0; fail-closed test still 1; suite 761/5/3 vs base 759/5/5 — same 5 pre-existing failures, +2 passes).
- T2 (S1, S2, S4): Extend the darwin launcher resolution in src/lib/codegraph-cli-resolve.ts to the pnpm (and npm -g if it does not already resolve) layout, verified against the real installs on this machine, so CLI fallback and daemon start use the direct bundle-node entry there too. Route: inline, test-first (fake layouts), preserve-tests for the bun layout and the miss path, independent verifier. Commit: cdda051 (RED: pnpm cmd-shim resolved to miss before, entry after; fail-closed cases pinned; suite 763/5/3, same 5 pre-existing failures). The real pnpm v11 layout on this machine: bin `codegraph` is pnpm's own sh cmd-shim whose trailing `# cmd-shim-target=` marker names the store's npm-shim.js; the marker's target reaches the exact same NPM_SHIM_LAYOUT + bundle checks. npm -g has no codegraph on this machine; the existing layout match already covers a standard npm global install.
- T3 (S1-S4): Closing verification — full suite + typecheck, one differential script for both shared helpers, re-run the run-4 harness S5 first-of-prompt batches (warm root + a fresh gentle clone) for before/after evidence, update any doc/skill text that describes the freshness behavior, independent gentle-ai-verify, and the verifier's three regression probes. Commits: b720b8b (docs), 50b8175 (probes + remaining win32 qualifier comments + the consult's registryDir seam).

## Final state (2026-11-30)

- Commits on fix/codegraph-macos-perf-r4 (base 1cc7299): 82342d4 (T1), cdda051 (T2), b720b8b (docs), 50b8175 (probes). Nothing pushed; push/PR are the user's decision.
- Suite after 50b8175: 764 pass / 7 fail / 3 skip. Five failures reproduce identically at base 1cc7299 (pre-existing: two win32-pinned PATH fixtures lose `git` on a POSIX host; three live-daemon lock-loser budget tests expect 20x250 ms polls but get one 300 ms retry). The two extra failures (runCodegraph kill-race tests) pass in isolation and fail only under full-suite load — flaky, unrelated to this diff (verified by isolated rerun).
- Differential (tmp/r4-fixes/differential.txt): only the two approved differences (consult seam and tool first search beside a live daemon: 1 sync -> 0; pnpm cmd-shim: miss -> entry); fail-closed and the real bun layout byte-identical.
- Re-measure (tmp/r4-fixes/compare-s5.txt, post-fix rows in results/s5-hot.json, pre-fix preserved in s5-hot-pre-fix.json): warm first-of-prompt 300.1/308.4 -> 27.6/29.9 ms (query) and 303.0/321.8 -> 29.8/30.4 ms (explore); gentle-clone 917.5/927.6 -> 46.3/189.8 (query) and 1094.5/1132.5 -> 78.0/79.0 (explore); fresh-process 348 -> 33.0/37.4 (warm) and 960.9 -> 51.9/54.7 (gentle); same-prompt paths unchanged (0.8-34.8). The run-4 hot-budget FAIL (overhead p95 925.8/1098.3 vs 500) is resolved.
- Independent verifier (gentle-ai-verify, task mx2h6o5i-5-m2xo): PASS on all checks for both commits; its three probes and the stale-comment advisory landed in 50b8175. Its "live mutation" of README/SKILL was this session's b720b8b docs commit landing mid-verification — explained, no defect. Its advisory on the marker regex (whitespace-bearing targets truncate -> miss, fail-closed) accepted as-is; real-pnpm-layout verification stayed with the parent (tmp/t2-pnpm-target.txt).

## Log

- L1: "plan to address r4-1 and other findings" (user, 2026-11-29).
- L2: Plan presented (T1 freshness credit; T2 resolver pnpm/npm layouts; T3 update-chain rework declined for now — measured worst case ~856 ms passes the 1 s budget; R4-3/engine findings and upstream issues out of scope for this repo). User selected "R4-1 + resolver (T1+T2)". Branch fix/codegraph-macos-perf-r4 created from main @ 1cc7299.
- L3: Evidence base: tmp/codegraph-macos-perf/report.md (run 4) and tmp/codegraph-macos-perf/run3-baseline.md; anchor ground truth tmp/codegraph-macos-perf/results/anchor-check.json (corrected lines: awaitSearchSync branch at tools.ts:1735; cli-resolve.ts:223-241).
- L4: Commits: 82342d4 (T1, RED->GREEN observed), cdda051 (T2, RED->GREEN observed), b720b8b (docs). Suite after T2: 763 pass / 5 fail / 3 skip; base 1cc7299: 759 pass / 5 fail / 5 skip — the 5 failures are pre-existing and identical on both (two win32-pinned PATH fixtures lose `git` on a POSIX host; three live-daemon lock-loser budget tests expect 20x250 ms polls but get one 300 ms retry). Reported to the user, not fixed (outside the approved scope).
- L5: Differential check (tmp/r4-fixes/differential.txt, single script over base worktree vs change): the only differences are the two requested changes (consult seam and tool first search beside a live daemon: 1 sync -> 0; pnpm cmd-shim: miss -> entry); fail-closed (no daemon) and the real bun layout are byte-identical.
