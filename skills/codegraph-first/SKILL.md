---
name: codegraph-first
description: "Trigger: any task in an indexed workspace that needs symbols, structure, call paths, or a file and pattern search. Use before the first search of a prompt and before reading persistent memory."
license: Apache-2.0
metadata:
  author: gentleman-programming
  version: "0.1.0"
---

# Codegraph first

The `codegraph` extension enforces the rules below at run time; this skill explains what each block means and what to do next. Every rule resets at each user prompt.

## Search with codegraph first

- Call the `codegraph` tool before the first search of a prompt: `query` for symbols, `explore` for source plus call paths.
- Until a query or explore has finished in this prompt, the `grep` and `find` tools are blocked, and so are bash commands that run rg, grep, fd, find, ag or ack. The block reason names the tool to run; run it, then search.
- A failed query or explore still counts: searches are allowed afterwards.
- The gate applies only in a workspace that has `.codegraph/codegraph.db`. Without an index nothing is blocked.
- `ls` is never blocked.
- For the MCP server, call `mcp__codegraph__codegraph_explore` with `maxFiles` at most 4. A direct call with a larger or omitted `maxFiles` is clamped to 4, because larger results exceed Pi's 20 KB MCP limit. For a wider explore, call it from a codemode script, which is not clamped.

## Memory comes after codegraph

- `mem_context`, `mem_search` and `mem_get_observation` are blocked while a query or explore is in flight, when the same tool batch mixes them with a graph call, and in a prompt that searched before any query or explore finished.

## The index is maintained for you

- The first search of every prompt refreshes the index. The extension never runs `codegraph unlock`.
- The `codegraph` tool has no `init` operation. When `.codegraph/codegraph.db` is absent and the workspace is a project root (a `.git` directory plus a marker file such as `package.json`, `go.mod` or `Cargo.toml`), the first `query` or `explore` creates the index; anywhere else the search runs without one.
- Init is allowed only when `.codegraph/codegraph.db` does not exist. Never run `codegraph index` or `codegraph init` from bash while an index exists: a rebuild kills the shared daemon, and the call is blocked. `GENTLE_CODEGRAPH_ALLOW_INDEX=1` is the explicit override.
- A linked git worktree without an index is seeded from its main checkout at session start.
- When the codegraph binary was updated, `.codegraph` is deleted and rebuilt once, by the session that holds the init lease after the project's daemons stopped.
- A missing codegraph binary is installed automatically (bun, then npm, then pnpm) and kept at the latest release.

## Environment overrides

- `GENTLE_CODEGRAPH_MEMORY_GATE=1` forces the gates on, `0` turns them off.
- `GENTLE_CODEGRAPH_ALLOW_INDEX=1` allows a rebuild from bash.
