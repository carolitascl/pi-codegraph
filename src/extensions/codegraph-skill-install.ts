import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installCodegraphSkills } from "../lib/codegraph-skill-install.ts";

/**
 * Publishes the bundled skills (skills/codegraph-first) into ~/.agents/skills so Pi
 * and the skill registry discover them from any workspace, not only through this
 * package's own manifest. A real extension rather than a call from src/index.ts:
 * when the user's settings point this package at its src/ directory, Pi's
 * conventional discovery registers only src/extensions/*.ts — index.ts never
 * loads, and an installer wired there would never run.
 */
export default function codegraphSkillInstall(pi: ExtensionAPI): void {
  pi.on?.("session_start", (_event, ctx) => {
    // Never awaited: a slow copy must not delay session start, and a failed copy is
    // reported as a notice without touching the session itself.
    void installCodegraphSkills().then((outcome) => {
      if (outcome !== "installed" && outcome !== "unavailable") return;
      const message = outcome === "installed"
        ? "codegraph skills installed to ~/.agents/skills"
        : "codegraph skills could not be installed to ~/.agents/skills";
      const level = outcome === "installed" ? "info" : "warning";
      try {
        if (ctx.hasUI) ctx.ui.notify(message, level);
      } catch {
        // Pi throws from a ctx made stale by reload, replacement or teardown;
        // a notice that outlives its session must drop, not raise.
      }
    }).catch(() => { /* fail-open: a skill copy must never break the session */ });
  });
}
