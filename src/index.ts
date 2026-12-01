import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import codegraphFirstGate from "./extensions/codegraph-first-gate.ts";
import codegraphSkillWarmup from "./extensions/codegraph-skill-warmup.ts";
import codeGraphTools from "./extensions/codegraph-tools.ts";
import { startSessionExposureChain, stopSessionExposureChain } from "./lib/codegraph-mcp-exposure.ts";
import { CHILD_ENV } from "./lib/codegraph-readiness.ts";

/**
 * pi-codegraph entry point: the codegraph-first gates, then the codegraph tool with its
 * session wiring, then the warmup that injects the codegraph-first skill into the first
 * run's system prompt. Handlers run in registration order, so this keeps the order the two
 * extensions had when Pi discovered them side by side in gentle-shell.
 */
export default function piCodegraph(pi: ExtensionAPI): void {
  codegraphFirstGate(pi);
  codeGraphTools(pi);
  // Puts the packaged codegraph-first skill into the first run's system prompt: Pi starts
  // every skill as metadata only, so the rules are otherwise present only when the model
  // reads the skill on demand.
  codegraphSkillWarmup(pi);
  // The session's `serve --mcp` chain is session-scoped — it serves this session's project
  // path — so it must not outlive the session (the study's F11 finding). Only a chain the
  // session started through the module's start seam is recorded and stopped, with the
  // exposure module's confirmed process-tree kill, when the runtime tears the session down
  // (quit, reload, or session replacement). That seam's default starts nothing — Pi's own MCP
  // client spawns the session's chain and exposes no pid — so the stop signals nothing. It is
  // fail-open and bounded: a teardown that cannot run never surfaces into a host that is
  // already shutting down. A subagent child never owns the session's chain, so it records and
  // stops nothing.
  pi.on?.("session_start", (_event, ctx) => {
    if (process.env[CHILD_ENV] === "1") return;
    startSessionExposureChain(ctx.cwd);
  });
  pi.on?.("session_shutdown", (_event, ctx) => {
    if (process.env[CHILD_ENV] === "1") return;
    void stopSessionExposureChain(ctx.cwd).catch(() => {
      /* fail-open: the session is already ending */
    });
  });
}
