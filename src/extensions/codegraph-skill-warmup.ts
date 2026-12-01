import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { indexExists, isWorkspaceProjectRoot } from "./codegraph-tools.ts";

/**
 * The warmup that puts this package's codegraph-first skill into the system prompt. Pi starts
 * every skill as metadata only — name, description, path (docs/skills.md: "At startup, Pi scans
 * configured skill locations and adds each skill's name, description, and path to the system
 * prompt. It does not add the full instructions.") — so whether the model ever reads SKILL.md
 * depends on routing, and the rules are sometimes absent exactly when a search or a
 * persistent-memory read happens. This extension closes that gap deterministically: at the
 * first run of a session (before_agent_start, the only documented system-prompt mutation
 * point), it writes the packaged skill's text verbatim into a prompt section.
 */

/** The prompt section tag the warmup writes: Pi wraps the section in a tag of this name, and a
 * later write to the same tag replaces it in place, so constant content patches exactly once. */
export const CODEGRAPH_FIRST_SKILL_SECTION = "codegraph-first-skill";

/** This package's own codegraph-first skill: the exact file the `pi.skills` manifest entry serves. */
export const CODEGRAPH_FIRST_SKILL_PATH = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"skills",
	"codegraph-first",
	"SKILL.md",
);

/** The file and scope view the warmup needs; injectable so tests never read the real package or
 * run git. Production reads the packaged skill and asks the two scope questions the gates
 * themselves key on. */
export interface SkillWarmupIo {
	/** The packaged skill's text, or undefined when it cannot be read. */
	readSkill(): string | undefined;
	/** Whether the workspace holds an index database (.codegraph/codegraph.db). */
	indexExists(cwd: string): boolean;
	/** Whether the workspace validates as a project root readiness may initialize. */
	isProjectRoot(cwd: string): boolean;
}

/** The packaged skill read once per process: the section's content stays constant across a
 * session, so Pi's section diff appends one patch message and never re-sends it. */
let skillMemo: string | undefined;
let skillReadAttempted = false;

function readPackagedSkill(): string | undefined {
	if (skillReadAttempted) return skillMemo;
	skillReadAttempted = true;
	try {
		skillMemo = readFileSync(CODEGRAPH_FIRST_SKILL_PATH, "utf8");
	} catch {
		skillMemo = undefined;
	}
	return skillMemo;
}

/** The production view: the packaged skill file and the tools module's own scope answers. */
export const defaultSkillWarmupIo: SkillWarmupIo = {
	readSkill: readPackagedSkill,
	indexExists,
	isProjectRoot: isWorkspaceProjectRoot,
};

/** The io the installed handler answers through; swapped by the suite, restored by undefined. */
let activeIo: SkillWarmupIo = defaultSkillWarmupIo;

/** Test seam for the warmup's file and scope view; undefined restores the production one. */
export function armSkillWarmupForTest(replacement: SkillWarmupIo | undefined): void {
	activeIo = replacement ?? defaultSkillWarmupIo;
}

/**
 * Registers the warmup: one before_agent_start handler that injects the packaged
 * codegraph-first skill verbatim, but only into a workspace the gates themselves would touch —
 * one holding an index, or a project root readiness may initialize — because anywhere else the
 * skill's rules govern nothing and the text would be pure context cost. Every failure is
 * fail-open: a scope question that throws or a skill file that cannot be read leaves the prompt
 * untouched, and the run-time gates keep enforcing the rules either way.
 */
export default function codegraphSkillWarmup(pi: ExtensionAPI): void {
	pi.on?.("before_agent_start", (event, ctx) => {
		try {
			if (!activeIo.indexExists(ctx.cwd) && !activeIo.isProjectRoot(ctx.cwd)) return;
			const text = activeIo.readSkill();
			if (text === undefined) return;
			event.systemPromptOptions.sections[CODEGRAPH_FIRST_SKILL_SECTION] = text;
		} catch {
			/* fail-open: a warmup that cannot run leaves the prompt untouched */
		}
	});
}
