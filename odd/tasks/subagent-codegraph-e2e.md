# Subagent CodeGraph e2e — live runs (recreated for run 14)

Live e2e of the CodeGraph runtime through a real subagent child session in
the main checkout (no worktree). Runs 1-13 used a prior document that was
removed from disk together with docs/ and tmp/; their record is Engram
observation 4612. This recreation starts at run 14.

## Specs

- S15: "run e2e codegraph test using only subagents not worktrees. check if codegraph init, unlock and sync were run, if engram were queried, name of agent that was used and if .codegraph folder were copied from the parent and codegraph queried, mark with PASS or NOT PASS"
- S16: "Grade the seven checks literally: PASS only on observable evidence; expected design outcomes stated alongside each verdict." (approved plan, run 14)

## Tasks

- T12, S15: dispatch one gentle-ai-worker child in the main checkout (subagent_run, no workspace_root, Spec-admitted) and collect baseline, watcher, ps-sampler and child evidence under tmp/e2e/run-14/. Commit: none (verification run, no source edits). Status: done (L32).
- T13, S16: grade the seven checks into tmp/e2e/run-14/live-verdict.txt, flip these task rows to done, update the Engram mirror (obs 4612) and render the HTML diff report. Commit: none. Status: done (L33).
- T14, S15: dispatch one gentle-ai-worker child in the main checkout (subagent_run, no workspace_root, Spec-admitted) and collect baseline, watcher, ps-sampler and child evidence under tmp/e2e/run-15/. Commit: none (verification run, no source edits). Status: done (L35).

## Log

- L30: "run e2e codegraph test using only subagents not worktrees. check if codegraph init, unlock and sync were run, if engram were queried, name of agent that was used and if .codegraph folder were copied from the parent and codegraph queried, mark with PASS or NOT PASS"
- L31: 2026-11-29T20:35Z — user approved the run-14 plan ("Continue (Recommended)") and consented to one read-only probe of the child's session log outside the workspace ("Allow the read (Recommended)"). Prior-document history (runs 9-13) is Engram obs 4612.
- L32: 2026-11-29T20:46Z — run 14 executed: child gentle-ai-worker (task mx2axfqa-1-l3ou, session 01a22907-f0e3-7294-9cd9-36d46bfeb566) ran S1-S7 in the main checkout 20:40:03Z-20:41:30Z; watcher one frame, zero .codegraph changes in-window; all five baseline-vs-after diffs empty; evidence under tmp/e2e/run-14/.
- L33: 2026-11-29T20:46Z — verdict (tmp/e2e/run-14/live-verdict.txt): init NOT PASS, unlock NOT PASS, sync NOT PASS, engram queried NOT PASS, agent used PASS (gentle-ai-worker), .codegraph copied NOT PASS, codegraph queried PASS. HTML diff report path recorded in tmp/e2e/run-14/diff-report-path.txt; Engram mirror obs 4612 updated.
- L34: 2026-11-30Z — the user repeated the S15 request verbatim for run 15 and chose the ODD-spec route for the writer subject ("gentle-ai-worker via ODD task spec") after the launcher refused an organic writer dispatch; subject runs in the main checkout, no worktree, evidence under tmp/e2e/run-15/.
- L35: 2026-11-30T15:16Z — run 15 executed: child gentle-ai-worker (task mx3er6um-1-7kj4, session 2026-11-30T15-13-29-206Z) ran S1-S7 in the main checkout 15:13:36Z-15:14:58Z; watcher 15:09:48Z-15:15:03Z with one changed frame at 15:10:48Z (pre-child lock + WAL 12392->20632->12392, parent-side, db unchanged); all five baseline-vs-after diffs and status-diff empty. Verdict (tmp/e2e/run-15/live-verdict.txt): init NOT PASS, unlock NOT PASS, sync NOT PASS (child window), engram queried NOT PASS, agent used PASS (gentle-ai-worker), .codegraph copied NOT PASS, codegraph queried PASS (codegraph tool 9 hits, MCP explore 62 symbols/1 file, CLI exit 0, all resolving src/extensions/codegraph-tools.ts).
