# pi-codegraph

Standalone local Pi package: the CodeGraph runtime, the `codegraph` tool and the codegraph-first gates, carried out of Gentle Shell (`gentle-pi`, branch `repair/slice-9`).

## Install (local)

- Add this directory to `packages` in `~/.pi/agent/settings.json`, or try it for one session with `pi -e <this directory>`.
- The Pi host package is a peer dependency and is never bundled; Pi supplies it at load time.

## Layout

- `src/index.ts`: extension entry point (the `pi.extensions` manifest entry).
- `src/extensions/codegraph-tools.ts`: the `codegraph` tool and its session wiring.
- `src/extensions/codegraph-first-gate.ts`: the codegraph-first gates.
- `src/lib/`: the runtime modules (daemon, leases, readiness, seeding, update, mcp.json exposure, canonical roots, CLI resolution, worktree identity).
- `tests/`: behavior tests, run with `bun test`.

## What it enforces

The rules below are applied at run time and reset at every user prompt. The `codegraph-first` skill in this package explains each one to the model.

- **Codegraph before search**: until a `codegraph` query or explore has finished in the prompt, the `grep` and `find` tools and bash commands running rg, grep, fd, find, ag or ack are blocked. A failed query still counts. Nothing is blocked in a workspace without `.codegraph/codegraph.db`.
- **Codegraph before memory**: `mem_context`, `mem_search` and `mem_get_observation` wait for the prompt's first query or explore and never interleave a running graph call.
- **MCP explore cap**: a direct `mcp__codegraph__codegraph_explore` call is clamped to `maxFiles` 4, because larger results exceed Pi's 20 KB MCP limit; codemode scripts are not clamped.
- **The index is maintained for you**: the first search of each prompt syncs; the tool has no `init` operation and creates the index on demand when it is absent in a project root (`.git` plus a marker file such as `package.json`); a linked worktree is seeded from its main checkout; `codegraph index` or `init` from bash is blocked while an index exists (`GENTLE_CODEGRAPH_ALLOW_INDEX=1` overrides); a codegraph update deletes and rebuilds `.codegraph` once.
- **Automatic updates**: a missing codegraph binary is installed (bun, npm, then pnpm) and updated to the latest release at session start.
- **MCP exposure**: an existing `codegraph` entry in `~/.pi/agent/mcp.json` (and in `~/.gentle-shell/agent/mcp.json`, when that file exists) gets `"exposure": "direct"`; no entry is ever created.

Environment overrides: `GENTLE_CODEGRAPH_MEMORY_GATE=1|0`, `GENTLE_CODEGRAPH_ALLOW_INDEX=1`.

## Development

- `bun install` installs the development dependencies (the Pi host package is pinned to the running Pi version for type checking).
- `bun run typecheck` runs `tsc --noEmit`.
- `bun test` runs the suite.
