# Run 5 — fresh execution of docs/macos-perf-test.md

Detection-only performance measurement of CodeGraph on native macOS, run 5, on
the current tree `fix/codegraph-macos-perf-r4` @ 50b8175 (R4-1 prompt-first-sync
fix + pnpm resolver fix in; `main` still at 1cc7299). Deliverable: a fresh
`tmp/codegraph-macos-perf/report.md`. No source changes.

## Specs

- S1: "run a fresh docs/macos-perf-test.md" — execute the whole task document
  fresh (new measurements, new report), reusing the run-4 bench infrastructure
  under `tmp/codegraph-macos-perf/bench/`.
- S2: "This is a detection task: diagnose, measure, report, propose. Do NOT
  change source code, config, PATH, Spotlight, Gatekeeper, SIP or power
  settings; ask before anything that alters the machine state." (task doc)
- S3: "No fixes; no config, PATH, Spotlight, Gatekeeper, SIP or power changes;
  no codegraph index or init while an index exists; never kill daemons that
  belong to other sessions. Instrument only through scratch scripts under tmp/
  and already-exported test seams." (task doc)
- S4: Budgets (task doc, verbatim): extension overhead p95 <= 500 ms on top of
  engine time (hot query/explore, live daemon); first search of a prompt, warm
  index, no daemon p95 <= 3 s; first search, cold (no index) <= 30 s for this
  repo, report scaling for the large repo; session start when everything is
  current p95 <= 1 s; no orphaned codegraph or node processes, zombies or stale
  socket files 60 s after the last session ends.
- S5: "Write tmp/codegraph-macos-perf/report.md with: environment table;
  cost-model table (step, file:line, macOS behaviour, cache, bound, measured);
  scenario results against the budgets; ranked findings; non-findings (checked
  and fine); what could not be measured and why; the top 5 fixes by
  impact/effort. Close with a one-paragraph executive summary." (task doc)
- S6: User decision (2026-11-30): large consumer repo = gentle-shell via clone —
  "Reuse run-4's target: clone /Users/admin/Dev/gentle-prog/main/gentle-shell
  into roots/gentle-clone with an APFS copy of node_modules." Original repo
  stays untouched; measurements happen only on the clone under
  `tmp/codegraph-macos-perf/roots/`.

## Tasks

- T1 (S1, S2): Archive run-4 outputs into `tmp/codegraph-macos-perf/bak-run4/`
  (move, never delete), write a fresh STATE.md, full environment capture.
  Route: inline. Commit: n/a (detection-only; tmp/ deliverable).
- T2 (S1, S3): Re-verify cost-model anchors against current bytes (tree moved
  1cc7299 -> 50b8175), read the changed steps, re-run micro primitives.
  Route: inline. Commit: n/a.
- T3 (S1, S3): Rebuild `roots/` (gentle-clone + node_modules APFS copy + warm
  index) and the detached worktree `roots/wt`. Route: inline. Commit: n/a.
- T4 (S1, S4): Scenarios S1, S3–S5 plus engine-alone split with fresh N
  (>= 20 hot, >= 5 cold). Route: inline. Commit: n/a.
- T5 (S1, S4): Scenarios S6–S10 plus memory-gate consult delay. Route: inline.
  Commit: n/a.
- T6 (S5, S6): Summarize vs budgets, re-judge run-4 findings (R4-1 expected
  resolved), write the fresh report.md and the closing diff-report HTML.
  Route: inline. Commit: n/a.

## Log

- L1 (2026-11-30): "run a fresh docs/macos-perf-test.md"
- L2 (2026-11-30): Approval — "Continue (Recommended)" on the run-5 plan;
  large-repo choice "gentle-shell via clone (Recommended)".
- L3 (2026-11-30): Planning facts — clean tree `fix/codegraph-macos-perf-r4`
  @ 50b8175; run-4 report, 30 bench scripts, stale STATE.md and cleaned roots/
  present; macOS 27.2.1 (26B131), Apple M3 Max (16 cores, 128 GiB), node
  26.13.1, bun 1.4.5, codegraph 1.6.5 at ~/.bun/bin; prior report preserved.
- L4 (2026-11-30): T1 done — run-4 outputs archived to bak-run4/ (13 items, moved
  not deleted); fresh environment.txt (2026-11-30T00:17Z). T2 anchors: 90 rows shifted
  by bench/patch-anchors-run5.mjs + 2 re-pointed by hand (A367 -> tools.ts:1738
  daemon-freshness credit; A433 -> tools.ts:1810 gate-consult sync); anchor-check
  436/436 PASS. T2 remainder (micro, cost-model delta), T3, T4, T5 delegated to
  gentle-ai-worker mx2ixlrf-2-bs3p (background; edit surfaces
  tmp/codegraph-macos-perf/** and tmp/run5-*.txt).
- L5 (2026-11-30T00:50Z): run 5 COMPLETE. T2-T5 executed by worker mx2ixlrf-2-bs3p; parent verified
  (raw-JSON spot-checks of s5-hot/s8-teardown, cited src regions cli-resolve.ts:228-266 and
  daemon.ts:594-619 vs current bytes, git status clean). T6 done by parent: bench/summarize.mjs
  relabeled run 5 and run (58 rows, 0 FAIL verdicts), report.md written (markdownlint clean),
  diff-report.mjs patched via count-asserted script (tmp/run5-patch-diffreport.mjs) and run ->
  tmp/diff-report-20261130T0050Z-macos-perf-run5.html (76 created files; roots/ and bak-run4/
  excluded). Verdicts: 5/5 budgets PASS including the large repo (first such run); R4-1 RESOLVED
  (first-of-prompt overhead p95 26.1 warm / 48.7 gentle; 0 sync runs beside a live daemon); new
  finding R5-2 (the credit path's wedged-shape worst case: +412 ms measured, +5 s code bound);
  R5-3/R5-4/R5-5/R5-6 carried from run 4. Roots left in place; cleanup.sh on request.
