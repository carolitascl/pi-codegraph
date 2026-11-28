import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { codegraphMcpPaths, defaultIo, type EnsureExposureIo } from "./codegraph-mcp-exposure.ts";

/**
 * A subagent reaches the codegraph runtime only through the tools its definition lists, so a
 * definition that omits them cannot use the index at all. This module adds `codegraph` and the
 * MCP server prefix `mcp__codegraph` to the `tools` list of every `gentle-ai-*` agent definition
 * — only the entries missing, never reordering or removing an entry, and never rewriting a file
 * whose list it cannot read. A definition whose file name lacks the prefix is never addressed.
 */

const FRONTMATTER_DELIMITER = "---";
const TOOLS_KEY = "tools:";
const ITEM_PREFIX = "- ";
const AGENT_FILE_SUFFIX = ".md";
/** Only the gentle-ai-* definitions are addressed; every other definition in a home is left alone. */
const AGENT_NAME_PREFIX = "gentle-ai-";
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;

/**
 * The extension's own tool, and the MCP server prefix. The subagent launcher (gentle-shell
 * `lib/agents-runner.ts`, `expandChildTools`) expands a `mcp__<server>` entry into `codemode`,
 * `tool_search` and the matching `mcp__<server>__*` tools of the parent session. A fully-qualified
 * name such as `mcp__codegraph__codegraph_explore` is read there as the prefix of a longer name,
 * matches nothing and is dropped, so a definition carries the prefix instead.
 */
const OWN_TOOL = "codegraph";
const MCP_TOOL = "mcp__codegraph";

/** The entry the own tool follows when it is listed; otherwise the own tool follows the last item too. */
const OWN_TOOL_AFTER = "find";

/**
 * The file access the ensure needs: the exposure io, plus the one thing it lacks — a directory's
 * entries. `list` is optional, so an io that cannot enumerate reports nothing to update instead of
 * failing.
 */
export interface AgentToolsIo extends EnsureExposureIo {
	/** The names in directory `dir`, or undefined when there is no such directory. */
	list?(dir: string): string[] | undefined;
}

/** Whether the error is a plain absent-path failure, as opposed to permissions or other I/O. */
function isMissingPath(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** The production io: the exposure io's lock, identity and staged replacement, plus directory listings. */
const defaultAgentToolsIo: AgentToolsIo = {
	...defaultIo,
	list: (dir) => {
		try {
			return readdirSync(dir);
		} catch (error) {
			if (isMissingPath(error)) return undefined;
			throw error;
		}
	},
};

export type AgentToolsOutcome =
	/** At least one of the two tools was inserted; the file was rewritten. */
	| "added"
	/** Both tools were already listed; nothing was written. */
	| "present"
	/** The file has no `tools` block sequence this update can extend: no frontmatter, no top-level `tools:` key, an inline form, or an empty list. Nothing was written. */
	| "skipped"
	/** The file, or its directory, does not exist; nothing was created. */
	| "missing"
	/** Another writer holds the file's config lock when the update starts, or the update no longer owns it before the publish; nothing was written. */
	| "busy"
	/** The file changed between the verified read and the publish; nothing was written, and the next session start tries again. */
	| "conflict"
	/** The update threw; the homes helper reports it and isolates it to the one file. */
	| "error";

export interface EnsureAgentToolsResult {
	path: string;
	outcome: AgentToolsOutcome;
}

/** One line with its terminator taken off: the text, and the terminator itself ("" when the text ends without one). */
function splitLine(line: string): { text: string; eol: string } {
	let end = line.length;
	while (end > 0 && (line.charCodeAt(end - 1) === LINE_FEED || line.charCodeAt(end - 1) === CARRIAGE_RETURN)) end--;
	return { text: line.slice(0, end), eol: line.slice(end) };
}

/** The text as its lines, each keeping its terminator: joining them gives the text back byte for byte. */
function lines(text: string): string[] {
	const split: string[] = [];
	let start = 0;
	for (let at = 0; at < text.length; at++) {
		if (text.charCodeAt(at) === LINE_FEED) {
			split.push(text.slice(start, at + 1));
			start = at + 1;
		}
	}
	if (start < text.length) split.push(text.slice(start));
	return split;
}

interface ToolItem {
	/** The item's line among the definition's lines. */
	line: number;
	/** The item's indentation, copied onto a line inserted after it. */
	indent: string;
	/** The item's value: an exact tool name, or another listing such as a quoted wildcard. */
	value: string;
}

/**
 * The `tools` block sequence of a definition's frontmatter, with the definition's lines, or
 * undefined when the definition has no list this update can extend.
 */
function toolsList(text: string): { lines: string[]; items: ToolItem[] } | undefined {
	const fileLines = lines(text);
	const first = fileLines[0];
	if (first === undefined || splitLine(first).text !== FRONTMATTER_DELIMITER) return undefined;
	const close = fileLines.findIndex((line, index) => index > 0 && splitLine(line).text === FRONTMATTER_DELIMITER);
	if (close === -1) return undefined;
	const key = fileLines.findIndex((line, index) => index > 0 && index < close && splitLine(line).text === TOOLS_KEY);
	if (key === -1) return undefined;
	const items: ToolItem[] = [];
	for (let index = key + 1; index < close; index++) {
		const body = splitLine(fileLines[index]).text;
		const trimmed = body.trimStart();
		// The list ends at its first line that is not an indented item: another key, a comment, a blank line.
		if (trimmed.length === body.length || !trimmed.startsWith(ITEM_PREFIX)) break;
		items.push({ line: index, indent: body.slice(0, body.length - trimmed.length), value: trimmed.slice(ITEM_PREFIX.length).trim() });
	}
	return items.length === 0 ? undefined : { lines: fileLines, items };
}

/** What one update does with a definition's text. */
type AgentToolsPlan = { kind: "skipped" } | { kind: "present" } | { kind: "splice"; text: string };

/**
 * The text with the missing tools inserted as whole lines: the own tool right after its anchor
 * (or after the last item when the anchor is not listed), the MCP tool after the last item. The
 * splice only inserts lines, so every other byte is the original's.
 */
function planAgentTools(text: string): AgentToolsPlan {
	const list = toolsList(text);
	if (list === undefined) return { kind: "skipped" };
	const listed = new Set(list.items.map((item) => item.value));
	if (listed.has(OWN_TOOL) && listed.has(MCP_TOOL)) return { kind: "present" };
	const last = list.items[list.items.length - 1];
	const anchor = list.items.find((item) => item.value === OWN_TOOL_AFTER) ?? last;
	// Insertions keyed by the line they follow. The own tool goes in first, so that when it
	// shares the last item's line with the MCP tool it still comes in front.
	const inserted = new Map<number, string[]>();
	const after = (item: ToolItem, value: string): void => {
		const line = item.indent + ITEM_PREFIX + value + splitLine(list.lines[item.line]).eol;
		inserted.set(item.line, [...(inserted.get(item.line) ?? []), line]);
	};
	if (!listed.has(OWN_TOOL)) after(anchor, OWN_TOOL);
	if (!listed.has(MCP_TOOL)) after(last, MCP_TOOL);
	const spliced: string[] = [];
	list.lines.forEach((line, index) => {
		spliced.push(line, ...(inserted.get(index) ?? []));
	});
	const splicedText = spliced.join("");
	// The spliced text is read back the way the original was: only a list that now holds exactly
	// the original entries plus the missing tools, in order, is published.
	const expected = list.items.map((item) => item.value);
	if (!listed.has(OWN_TOOL)) expected.splice(list.items.indexOf(anchor) + 1, 0, OWN_TOOL);
	if (!listed.has(MCP_TOOL)) expected.push(MCP_TOOL);
	const verified = toolsList(splicedText)?.items.map((item) => item.value);
	const published = verified !== undefined && verified.length === expected.length && verified.every((value, index) => value === expected[index]);
	return published ? { kind: "splice", text: splicedText } : { kind: "skipped" };
}

/**
 * Adds the two codegraph tools to one agent definition's `tools` list, only the ones missing.
 * The publish runs the guards the mcp.json exposure update runs — the config lock for the whole
 * read-modify-write, a verified read, the destination identity, the lock ownership, and the
 * staged replacement — in one attempt rather than that update's bounded retries: a definition
 * changed underneath the update is a conflict that the next session start tries again. A publish
 * the staged replacement refuses throws to the caller like any write failure, and the homes helper
 * reports it as an error; nothing is published either way.
 */
export function ensureAgentTools(path: string, io: AgentToolsIo = defaultAgentToolsIo): EnsureAgentToolsResult {
	let target: string;
	try {
		target = io.resolve?.(path) ?? path;
	} catch (error) {
		if (isMissingPath(error)) return { path, outcome: "missing" };
		throw error;
	}
	if (io.acquireLock !== undefined && !io.acquireLock(target)) return { path, outcome: "busy" };
	try {
		const raw = io.read(target);
		if (raw === undefined) return { path, outcome: "missing" };
		const plan = planAgentTools(raw);
		if (plan.kind !== "splice") return { path, outcome: plan.kind };
		const verifiedIdentity = io.identityOf?.(target);
		if (io.read(target) !== raw) return { path, outcome: "conflict" };
		if (io.resolve !== undefined && io.resolve(target) !== target) return { path, outcome: "conflict" };
		const observedIdentity = io.identityOf?.(target);
		if (io.identityOf !== undefined && (verifiedIdentity === undefined || observedIdentity === undefined || observedIdentity !== verifiedIdentity)) {
			return { path, outcome: "conflict" };
		}
		if (io.acquireLock !== undefined && io.ownsLock !== undefined && !io.ownsLock(target)) return { path, outcome: "busy" };
		io.write(target, plan.text, verifiedIdentity);
		return { path, outcome: "added" };
	} finally {
		io.releaseLock?.(target);
	}
}

/**
 * The agent definition directories of the two agent homes, derived from the mcp.json paths the
 * exposure update addresses so that the two updates always resolve the same homes.
 */
export function agentDirs(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
	return [...new Set(codegraphMcpPaths(home, env))].map((mcpJson) => join(dirname(mcpJson), "agents"));
}

/**
 * Ensures the tools in every `gentle-ai-*` agent definition of every agent home (see
 * {@link agentDirs}), each file in name order; a definition whose name lacks the prefix is not
 * addressed — not read, not written, not reported. An I/O failure on one file is isolated to it —
 * reported as `"error"`, every remaining file still attempted. A home that was never provisioned —
 * no agents directory at all — is reported as `"missing"`, not an error; an io that cannot list
 * leaves the home `"skipped"`.
 */
export function ensureAgentToolsInAgentHomes(home: string = homedir(), io: AgentToolsIo = defaultAgentToolsIo, env: NodeJS.ProcessEnv = process.env): EnsureAgentToolsResult[] {
	const results: EnsureAgentToolsResult[] = [];
	for (const dir of agentDirs(home, env)) {
		if (io.list === undefined) {
			results.push({ path: dir, outcome: "skipped" });
			continue;
		}
		let names: string[] | undefined;
		try {
			names = io.list(dir);
		} catch {
			results.push({ path: dir, outcome: "error" });
			continue;
		}
		if (names === undefined) {
			results.push({ path: dir, outcome: "missing" });
			continue;
		}
		for (const name of names.filter((entry) => entry.startsWith(AGENT_NAME_PREFIX) && entry.endsWith(AGENT_FILE_SUFFIX)).sort()) {
			const path = join(dir, name);
			try {
				results.push(ensureAgentTools(path, io));
			} catch {
				results.push({ path, outcome: "error" });
			}
		}
	}
	return results;
}
