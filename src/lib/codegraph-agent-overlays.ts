import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

/**
 * A subagent reaches the codegraph runtime only through the tools its definition lists, and the
 * gentle-ai definitions are gentle-shell shipped assets, not files this extension edits. So the
 * extension states its tools the way gentle-shell composes them: a tool overlay drop-in,
 * `<config home>/agent-overlays.d/pi-codegraph.json` as gentle-shell `lib/agent-tool-overlay.ts`
 * reads it, that adds `codegraph` and the MCP server prefix `mcp__codegraph` to the three
 * gentle-ai agents. The file is this extension own and is rewritten whole at every session
 * start, so a stale or hand-edited copy never outlives one start.
 */

/** The drop-in file name in every config home. */
export const OVERLAY_FILE_NAME = "pi-codegraph.json";
const OVERLAY_DIR_NAME = "agent-overlays.d";

/**
 * The config-home rules of the gentle-shell readers (`lib/gentle-shell-bundled.ts`,
 * `lib/gentle-shell-launcher.ts`), mirrored so the file lands where the loader looks.
 */
const PI_CONFIG_HOME_ENV = "GENTLE_PI_CONFIG_HOME";
const SHELL_CONFIG_HOME_ENV = "GENTLE_SHELL_CONFIG_HOME";
const SHELL_HOME_ENV = "GENTLE_SHELL_HOME";
const PI_HOME_DIR_NAMES = [".pi", "gentle-ai"];
const SHELL_HOME_DIR_NAME = ".gentle-shell";
const SHELL_AGENT_DIR_NAME = "agent";
const SHELL_CONFIG_DIR_NAME = "gentle-ai";

const LINE_FEED = 10;
const lf = String.fromCharCode(LINE_FEED);

/** The drop-in text, exactly: per agent name, the tools added to and removed from the definition own list. */
export const AGENT_TOOL_OVERLAY_TEXT = [
	"{",
	'  "gentle-ai-explore": { "add": ["codegraph","mcp__codegraph"], "remove": [] },',
	'  "gentle-ai-verify": { "add": ["codegraph","mcp__codegraph"], "remove": [] },',
	'  "gentle-ai-worker": { "add": ["codegraph","mcp__codegraph"], "remove": [] }',
	"}",
].join(lf) + lf;

export interface OverlayIo {
	/** Creates the drop-in directory when it does not exist; absent means the target directory already exists. */
	ensureDir?(dir: string): void;
	/** Replaces the file whole content. */
	write(path: string, text: string): void;
}

const defaultOverlayIo: OverlayIo = {
	ensureDir: (dir) => mkdirSync(dir, { recursive: true }),
	write: (path, text) => writeFileSync(path, text),
};

export type OverlayOutcome =
	/** The drop-in was written whole. */
	| "written"
	/** The directory or the file could not be written; the next session start tries again. */
	| "error";

export interface EnsureOverlayResult {
	path: string;
	outcome: OverlayOutcome;
}

/**
 * The Pi config home: an explicit `GENTLE_PI_CONFIG_HOME`, else `~/.pi/gentle-ai`. The launcher
 * marker `GENTLE_SHELL_CONFIG_HOME` is deliberately not consulted here: the loader folds this
 * home into the Shell home whenever the marker is set, and both homes always get the file.
 */
function piConfigHome(home: string, env: NodeJS.ProcessEnv): string {
	return env[PI_CONFIG_HOME_ENV] || join(home, ...PI_HOME_DIR_NAMES);
}

/**
 * The Gentle Shell config home: the launcher marker when it is absolute, else the gentle-ai
 * folder next to the Shell agent dir, `~/.gentle-shell/agent/gentle-ai` by default. Only a
 * `.gentle-shell/agent` home owns that sibling folder: a custom `GENTLE_SHELL_HOME` keeps the
 * shared Pi config home, the way the launcher decides it, so one file then covers both.
 */
function shellConfigHome(home: string, env: NodeJS.ProcessEnv): string {
	const marker = env[SHELL_CONFIG_HOME_ENV];
	if (marker !== undefined && isAbsolute(marker)) return marker;
	const agentHome = env[SHELL_HOME_ENV] || join(home, SHELL_HOME_DIR_NAME, SHELL_AGENT_DIR_NAME);
	if (basename(agentHome) !== SHELL_AGENT_DIR_NAME || basename(dirname(agentHome)) !== SHELL_HOME_DIR_NAME) return piConfigHome(home, env);
	return join(dirname(agentHome), SHELL_CONFIG_DIR_NAME);
}

/** The drop-in paths of the two config homes, Pi first, each once. */
export function overlayPaths(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
	return [...new Set([piConfigHome(home, env), shellConfigHome(home, env)])].map((configHome) => join(configHome, OVERLAY_DIR_NAME, OVERLAY_FILE_NAME));
}

/**
 * Writes the overlay into every config home, whole, replacing whatever file sits there. A home
 * that cannot be written is reported as `"error"` and the next session start tries again.
 */
export function ensureAgentToolOverlays(home: string = homedir(), io: OverlayIo = defaultOverlayIo, env: NodeJS.ProcessEnv = process.env): EnsureOverlayResult[] {
	const results: EnsureOverlayResult[] = [];
	for (const path of overlayPaths(home, env)) {
		try {
			io.ensureDir?.(dirname(path));
			io.write(path, AGENT_TOOL_OVERLAY_TEXT);
			results.push({ path, outcome: "written" });
		} catch {
			results.push({ path, outcome: "error" });
		}
	}
	return results;
}
