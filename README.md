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

## Development

- `bun install` installs the development dependencies (the Pi host package is pinned to the running Pi version for type checking).
- `bun run typecheck` runs `tsc --noEmit`.
- `bun test` runs the suite.
