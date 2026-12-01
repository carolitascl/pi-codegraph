# pi-codegraph

Pi extension package that provides CodeGraph, wired into both agent homes (~/.pi/agent and ~/.gentle-shell/agent). It updates the binary to the latest release, re-inits the index when the version changes, inits a project without an index, warms up the daemon at session start, and syncs before a query. A search outside a worktree gets an index created on demand in the project root, and a linked worktree is seeded from its main checkout instead. Subagents get CodeGraph search in both cases, through the shared index.

## Install

- Install from GitHub
```bash
pi install git:github.com/carolitascl/pi-codegraph 
```
```bash
gentle-shell install git:github.com/carolitascl/pi-codegraph
```
- As an alternative clone it and add cloned directory to `packages` in `~/.pi/agent/settings.json` and `~/.gentle-shell/agent/settings.json`, or try it for one session with `pi -e <this directory>`.

## Layout

- `src/index.ts`: extension entry point (the `pi.extensions` manifest entry).
- `src/extensions/codegraph-tools.ts`: the `codegraph` tool and its session wiring.
- `src/extensions/codegraph-first-gate.ts`: the codegraph-first gates.
- `src/extensions/codegraph-skill-warmup.ts`: the warmup that injects the packaged skill into the first run's system prompt.
- `src/lib/`: the runtime modules (daemon, leases, readiness, seeding, update, mcp.json exposure, agent tools, canonical roots, CLI resolution, worktree identity, win32 taskkill path).
- `tests/`: behavior tests, run with `bun test`.
- `skills/codegraph-first/`: the `codegraph-first` skill the model reads (the `pi.skills` manifest entry).

## What it enforces

The rules below are applied at run time and reset at every user prompt. The `codegraph-first` skill in this package explains each one to the model, and its text is injected verbatim into the system prompt at each session's first run in a workspace the gates themselves would touch (an index present or a project root), so the rules are present even when the skill is not loaded on demand.

- **Searches are never blocked**: `grep`, `find` and `ls` calls and bash commands running rg, grep, fd, find, ag or ack are admitted, never refused. Every one runs only after codegraph did: a `query` or `explore` of your own covers exactly the search that follows it, and any other search waits for the gate's own consult (the index refresh the first query of a prompt runs, then a minimal explore through the daemon, silently and fail-open), so codegraph comes first for every search, not only the prompt's first.
- **Codegraph before memory**: `mem_context`, `mem_search` and `mem_get_observation` are blocked only beside a codegraph call: while one is in flight, or when the tool batch of a turn lists the read beside a codegraph call. A prompt that searched the workspace needs no credit from the model: the gate consults codegraph once before the first memory read (the index refresh the first query of a prompt runs — or, beside a live, serving daemon, its answered health probe — then a minimal explore through the daemon, silently and fail-open), admits the read once that consult settled, and never repeats it within the prompt. A memory-only prompt is never gated, and nothing is gated in a workspace without `.codegraph/codegraph.db`.
- **MCP explore**: a direct `mcp__codegraph__codegraph_explore` call is not clamped: pass `maxFiles` 4 or fewer, because larger results exceed Pi's 20 KB MCP limit.
- **The index is maintained for you**: the first search of each prompt syncs — or, beside a live, serving daemon, credits its auto-syncing watcher instead of spawning a sync — and later searches inside a short freshness window reuse the synced index; the tool has no `init` operation and creates the index on demand when it is absent in a project root (`.git` plus a marker file such as `package.json`); a linked worktree is seeded from its main checkout (a `VACUUM INTO` snapshot validated by a quiet sync, published through hard links, with a staging-copy fallback when a share refuses them); a symlinked `.codegraph` — another checkout's index — is refused; `codegraph index` or `init` from bash is blocked while an index exists (`GENTLE_CODEGRAPH_ALLOW_INDEX=1` overrides); a codegraph update deletes and rebuilds `.codegraph` once.
- **Automatic updates**: a missing codegraph binary is installed (bun, npm, then pnpm) and updated to the latest release at session start; the registry is checked once per process, at the process's first session start (not from a cached answer), and the session announces the update and the index rebuild that follows, naming the version it rebuilt for.
- **Daemon lifetime**: the server the extension warms up for a project exits 60 seconds after its last request (the CLI's own idle timeout, which the extension sets on that spawn unless the environment already sets `CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS`); servers started by the CLI itself or by an MCP host keep the CLI's defaults, 300 seconds idle and 600 seconds for a project held by an MCP server. The warm-up itself runs at session start and again lazily at query time: an MCP `initialize` plus one `codegraph_explore`, so the daemon opens its DB and read worker, with a 120-second handshake budget. A query the daemon cannot serve in time — a 30-second attempt, a warm retry, then a 60-second daemon bypass — falls back to a direct CLI process, and sync never uses the daemon: it is always a `codegraph sync -q` CLI child, while a daemon-less refresh coordinates through CodeGraph's own `codegraph.lock`.
- **MCP exposure**: an existing `codegraph` entry in `~/.pi/agent/mcp.json` (and in `~/.gentle-shell/agent/mcp.json`, when that file exists) gets `"exposure": "direct"`; no entry is ever created.
- **Agent tools**: every `gentle-ai-*.md` agent definition in `~/.pi/agent/agents` and in `~/.gentle-shell/agent/agents` (when that directory exists) gets `codegraph` and the MCP server prefix `mcp__codegraph` in its `tools` list, each only when missing: `codegraph` right after `find`, the prefix as the last item; a definition without a `tools` block list is never rewritten, and a definition whose file name does not start with `gentle-ai-` is never read or rewritten. The prefix is the form the subagent launcher expands (`mcp__<server>` becomes `codemode`, `tool_search` and the matching `mcp__codegraph__*` tools); a fully-qualified name such as `mcp__codegraph__codegraph_explore`, or a bare MCP tool name, in a definition is dropped before the child starts.

- **Network shares**: UNC entries are skipped in the CLI shim scan and network PATH entries are kept off spawned children (win32); the win32 realpath is memoized to cut SMB round trips; worktree seeding publishes through hard links and falls back to a staging copy when a share refuses them. These are avoidance measures for slow shares — no indexer setting is keyed on a share location.

Environment overrides: `GENTLE_CODEGRAPH_MEMORY_GATE=1|0`, `GENTLE_CODEGRAPH_ALLOW_INDEX=1`; `GENTLE_PI_AGENTS_CHILD=1` marks a subagent child, which never runs the session-start index work, an on-demand init or the pre-search sync, and never patches user config (its queries still use the shared index and can trigger a lazy daemon warm-up); `GENTLE_PI_AGENT_HOME` (then `PI_CODING_AGENT_DIR`) and `GENTLE_SHELL_HOME` move the Pi agent home and the Gentle Shell home that mcp.json and the agent definitions are read from.

## Development

- `bun install` installs the development dependencies (the Pi host package is pinned to the running Pi version for type checking).
- `bun run typecheck` runs `tsc --noEmit`.
- `bun test` runs the suite.
