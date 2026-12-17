---
name: codegraph-first
description: "Trigger: any task in an indexed workspace that needs symbols, structure, call paths, or a file and pattern search. Use before every workspace search and before reading persistent memory."
license: Apache-2.0
metadata:
  author: carolitascl
  version: "0.2.0"
---

# Codegraph first

The `codegraph` extension enforces the rules below at run time; this skill explains what each block means and what to do next. Every rule resets at each user prompt.

## Search with codegraph first

- Call the `codegraph` tool before every workspace search: `query` for symbols, `explore` for source plus call paths.
- Searches are never blocked: `grep`, `find` and `ls` calls and bash commands that run rg, grep, fd, find, ag or ack are admitted, never refused. Every one runs only after codegraph did: a `query` or `explore` of your own covers exactly the search that follows it, and any other search waits for the gate's own consult (the index refresh the first query of a prompt runs, then a minimal explore through the daemon, silently and fail-open), so codegraph comes first for every search, not only the prompt's first.
- The gate applies only in a workspace that has `.codegraph/codegraph.db`. Without an index nothing is blocked.
- For the MCP server, call `mcp__codegraph__codegraph_explore` with `maxFiles` at most 4: a direct call is not clamped, and larger results exceed Pi's 20 KB MCP limit. For a wider explore, call it from a codemode script.

## Memory comes after codegraph

- `mem_context`, `mem_search` and `mem_get_observation` are blocked only beside a graph execution: while a query or explore is in flight, or when the same turn's tool batch also lists a graph execution of any kind (the `codegraph` tool, an `mcp__codegraph__*` call, or a bash-run `codegraph` command, whatever the operation), in which case every memory read of that batch is refused whatever its position. Issue the read in its own batch after that call finalizes. A prompt that searched the workspace needs no credit from you: the gate itself consults codegraph once before the first memory read - the index refresh the first query of a prompt runs, then a minimal explore through the daemon, silently and fail-open - admits the read only once that consult settled, and never repeats it within the prompt. A memory-only prompt is never gated, and a new user prompt starts the window over.
- The memory gate applies only in a workspace that has `.codegraph/codegraph.db`; the probe re-runs on every read, so an index created mid-session starts gating at the next read, and any error fails open: an unindexed workspace's memory reads are never blocked.
- Only `query` and `explore` earn credit: the session tool by its `operation` argument, the MCP surface by a name ending in `_query` or `_explore`; anything else never credits. A `codegraph query` or `explore` run through bash is a graph execution too: it blocks memory reads beside it and earns credit once its result proves it ran. The gate's own consult credits the prompt the same way, once per searched prompt.

## The index is maintained for you

- The first `query` or `explore` of a prompt syncs the index first — or, beside a live, serving daemon, credits its auto-syncing watcher instead of spawning a sync; later searches inside a short freshness window reuse the synced index. A failed refresh is announced and the query then reads the previous index; a refresh skipped because another session holds the lease reports nothing. The extension never runs `codegraph unlock`.
- A symlinked `.codegraph` is another checkout's index: the tool refuses it, and the automatic refresh never writes into it.
- The `codegraph` tool has no `init` operation. When `.codegraph/codegraph.db` is absent and the workspace is a project root (a `.git` directory plus a marker file such as `package.json`, `go.mod` or `Cargo.toml`), the first `query` or `explore` creates the index; anywhere else the search runs without one.
- Init is allowed only when `.codegraph/codegraph.db` does not exist. Never run `codegraph index` or `codegraph init` from bash while an index exists: a rebuild kills the shared daemon, and the call is blocked. `GENTLE_CODEGRAPH_ALLOW_INDEX=1` is the explicit override.
- The index directory ignores itself: `.codegraph/.gitignore` holds `*` and `!.gitignore`, so no root `.gitignore` change is needed, and a tracked `.gitignore` is never edited.
- A linked git worktree without an index is seeded from its main checkout at session start.
- A subagent child never creates, syncs or exposes an index: it queries through `mcp__codegraph__codegraph_explore` with `projectPath` set to its own cwd, and an init refusal there is expected. No sync runs in a child, so symbol hits can lag edits made since the parent's last search, while explore's source text is always re-read from disk.
- When the codegraph binary was updated, `.codegraph` is deleted and rebuilt once, by the session that holds the init lease after the project's daemons stopped. A session start also detects an index whose `indexed_with_version` stamp in `project_metadata` differs from the running binary (a binary another process updated) and runs the same rebuild; an unreadable stamp rebuilds nothing.
- The session start says what happened: `CodeGraph updated <from> → <to>`, then, for either trigger, `updating project CodeGraph index to latest version <to>...` and `CodeGraph index rebuilt for <to>`; a check that could not run says `CodeGraph update skipped: <reason>`, and a start with nothing due says nothing.
- At session start, a missing codegraph binary is installed automatically (bun, then npm, then pnpm) and kept at the latest release; the registry is checked on every start, so a release published since the last check is still picked up.

## Environment overrides

- `GENTLE_CODEGRAPH_MEMORY_GATE=1` forces the gates on, `0` turns them off.
- `GENTLE_CODEGRAPH_ALLOW_INDEX=1` allows a rebuild from bash.
