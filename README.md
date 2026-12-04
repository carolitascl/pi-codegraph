# pi-codegraph

Pi extension package that provides CodeGraph, wired into both agent homes (~/.pi/agent and ~/.gentle-shell/agent). It updates the binary to the latest release, re-inits the index when the version changes, inits a project without an index, warms up the daemon at session start, and syncs before a query. A search outside a worktree gets an index created on demand in the project root, and a linked worktree is seeded from its main checkout instead. Subagents get CodeGraph search in both cases, through the shared index.

## Prerequisites

- gentle-pi >= 5.0.0 — the Pi runtime this package runs inside; the session wiring (session start, tool registration, skill warmup) executes in the host process.
- gentle-shell >= 5.0.0 — its agent loader reads the `agent-overlays.d` drop-ins this package writes, and its subagent launcher expands the `mcp__<server>` prefix into `codemode`, `tool_search` and the matching `mcp__codegraph__*` tools.
- A `codegraph` binary on PATH, or one of `bun`, `npm`, `pnpm` — the extension installs the missing binary itself, trying bun, then npm, then pnpm.
- Network access to GitHub and the npm registry, for the update check and the pristine agent-definition restore.

## Install

- Install from GitHub
```bash
pi install git:github.com/carolitascl/pi-codegraph 
```
```bash
gentle-shell install git:github.com/carolitascl/pi-codegraph
```
- As an alternative clone it and add cloned directory to `packages` in `~/.pi/agent/settings.json` and `~/.gentle-shell/agent/settings.json`, or try it for one session with `pi -e <this directory>`.

## Uninstall

Uninstall the package from each home, then delete the overlay files it wrote (while the package is installed, every session start rewrites them, so remove the package first):

```bash
pi uninstall git:github.com/carolitascl/pi-codegraph
```
```bash
gentle-shell uninstall git:github.com/carolitascl/pi-codegraph
```

Then delete these two files:

- `~/.pi/gentle-ai/agent-overlays.d/pi-codegraph.json`
- `~/.gentle-shell/gentle-ai/agent-overlays.d/pi-codegraph.json`

## Layout

- `src/index.ts`: extension entry point (the `pi.extensions` manifest entry).
- `src/extensions/codegraph-tools.ts`: the `codegraph` tool and its session wiring.
- `src/extensions/codegraph-first-gate.ts`: the codegraph-first gates.
- `src/extensions/codegraph-skill-warmup.ts`: the warmup that injects the packaged skill into the first run's system prompt.
- `src/lib/`: the runtime modules (daemon, leases, readiness, seeding, update, mcp.json exposure, agent tool overlay, pristine agent restore, canonical roots, CLI resolution, worktree identity, win32 taskkill path).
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
- **Agent tool overlay**: the three gentle-ai agents (`gentle-ai-explore`, `gentle-ai-verify`, `gentle-ai-worker`) get `codegraph` and the MCP server prefix `mcp__codegraph` the way gentle-shell composes tools, never by editing their definitions: at the process's first session start the extension writes `pi-codegraph.json` into `~/.pi/gentle-ai/agent-overlays.d/` and `~/.gentle-shell/gentle-ai/agent-overlays.d/` (`GENTLE_PI_CONFIG_HOME`, `GENTLE_SHELL_CONFIG_HOME` and `GENTLE_SHELL_HOME` move those homes; a `GENTLE_SHELL_HOME` that does not point at a `<parent>/.gentle-shell/agent` directory keeps the shared Pi home, so one file covers both), always whole, replacing whatever file sits there. The prefix is the form the subagent launcher expands (`mcp__<server>` becomes `codemode`, `tool_search` and the matching `mcp__codegraph__*` tools); a fully-qualified name such as `mcp__codegraph__codegraph_explore`, or a bare MCP tool name, is dropped before the child starts.
- **Pristine agent restore**: earlier versions spliced `codegraph` entries into the `gentle-ai-*.md` definitions of `~/.pi/agent/agents` and `~/.gentle-shell/agent/agents`. When the version-update check runs, each of those directories whose `gentle-ai-*.md` definitions still list `codegraph` in their `tools` section is restored from the upstream gentle-shell assets (the GitHub contents listing of `assets/agents`, then each file, through `fetch`, after a connectivity probe), and only when one of those marked definitions is a file the listing names, so a user-authored definition never causes a write; every failure is silent and the directory is retried at the next check.
- **Network shares**: UNC entries are skipped in the CLI shim scan and network PATH entries are kept off spawned children (win32); the win32 realpath is memoized to cut SMB round trips; worktree seeding publishes through hard links and falls back to a staging copy when a share refuses them. These are avoidance measures for slow shares — no indexer setting is keyed on a share location.

Environment overrides: `GENTLE_CODEGRAPH_MEMORY_GATE=1|0`, `GENTLE_CODEGRAPH_ALLOW_INDEX=1`; `GENTLE_PI_AGENTS_CHILD=1` marks a subagent child, which never runs the session-start index work, an on-demand init or the pre-search sync, and never patches user config (its queries still use the shared index and can trigger a lazy daemon warm-up); `GENTLE_PI_AGENT_HOME` (then `PI_CODING_AGENT_DIR`) and `GENTLE_SHELL_HOME` move the Pi agent home and the Gentle Shell home that mcp.json and the agent definitions are read from.

## Why use this extension

The figures below are point-in-time measurements from the development setup — indicative, not guarantees.

 - It's the cheapest wiring for the hottest tool. codegraph is a "call FIRST for almost any question" tool — tens of calls per session. At 11 ms vs 38 ms (raw
   MCP) per call, the extension pays for itself every turn; the CLI-per-call path (232 ms + a 180 MB throwaway process per search) is not viable at that call
   rate.
 - It eliminates redundant per-session servers. The raw wiring starts a 2-process, ~118 MB serve --mcp pair in every session — today that's 24 processes / ~1.4
   GB doing the same job 12 times over. The extension runs in-process (+0 servers) and shares the project daemon.
 - It keeps the index correct without you thinking about it. Without it, nothing syncs: the index rots silently (measured: 3-month-stale index → 27.2 s catch-up
   stall and stale answers until then). The extension syncs before the first search of each prompt, credits the daemon's live file-watcher, and brings up an
   index on demand when a workspace has none.
 - It keeps the daemon alive and self-healing. Lazy re-warm when the daemon dies, 60 s idle self-shutdown with socket cleanup (verified), wedged-daemon bypass
   with CLI fallback — a search never dead-ends because a process died.
 - It protects the shared state. Blocks codegraph index/init rebuilds while an index exists (a full rebuild kills the daemon every session shares) and refuses
   index creation from subagent children.
 - It makes the model actually use it. The injected codegraph-first skill + prompt guidelines + memory-ordering gate (13 ms/prompt) route searches through one
   15 KB explore instead of multi-step rg/read round trips — that's the biggest real-time saving, and it only exists with the extension.

## Development

- `bun install` installs the development dependencies (the Pi host package is pinned to the running Pi version for type checking).
- `bun run typecheck` runs `tsc --noEmit`.
- `bun test` runs the suite.
- `bunfig.toml` scopes `bun test` to `tests/`, so scratch copies under `tmp/` never run with this suite.
