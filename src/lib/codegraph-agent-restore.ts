import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { codegraphMcpPaths } from "./codegraph-mcp-exposure.ts";

/**
 * Earlier versions of this extension spliced `codegraph` entries into the `tools` list of the
 * gentle-ai agent definitions in the user homes. Those definitions are gentle-shell shipped
 * assets, and the extension now states its tools as an overlay (codegraph-agent-overlays.ts), so
 * a gentle-ai definition that still carries such an entry is restored to the pristine upstream
 * asset: when the version-update check runs, each agent home whose gentle-ai definitions list
 * codegraph is fetched anew from the gentle-shell repository and its files replaced, per home,
 * once a marked definition the upstream listing names proves the home really holds a patched
 * file. Connectivity is confirmed first, and every failure is silent: a home left stale is found
 * again at the next check.
 */

/** The GitHub contents listing of the agent definitions gentle-shell ships. */
export const PRISTINE_AGENTS_LISTING_URL = "https://api.github.com/repos/Gentleman-Programming/gentle-shell/contents/assets/agents";
/** The host every request goes to; a HEAD to its root is the connectivity check. */
export const CONNECTIVITY_PROBE_URL = "https://api.github.com/";
const PROBE_TIMEOUT_MS = 3_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** GitHub answers a request without a User-Agent with a refusal. */
const REQUEST_HEADERS = { Accept: "application/vnd.github+json", "User-Agent": "pi-codegraph" };
const FRONTMATTER_DELIMITER = "---";
const TOOLS_KEY = "tools:";
const ITEM_PREFIX = "- ";
const DEFINITION_SUFFIX = ".md";
/** Only the definitions the retired version patched are candidates: the gentle-ai agents. */
const AGENT_NAME_PREFIX = "gentle-ai-";
/** The entry earlier versions spliced in, and the marker of a definition that still carries it. */
const STALE_TOOL_MARKER = "codegraph";
const MISSING_PATH_CODE = "ENOENT";
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;

export interface RestoreIo {
	/** The names in directory `dir`, or undefined when there is no such directory; absent means the home cannot be enumerated and is skipped. */
	list?(dir: string): string[] | undefined;
	/** The file current text, or undefined when it does not exist. */
	read(path: string): string | undefined;
	/** Replaces the file whole content. */
	write(path: string, text: string): void;
	/** One request with the given method, bounded by `timeoutMs`; absent means the network cannot be reached. */
	fetch?(url: string, method: "HEAD" | "GET", timeoutMs: number): Promise<Response>;
}

export type RestoreOutcome =
	/** At least one marked definition is an upstream file and the home files were replaced with the upstream ones. */
	| "restored"
	/** No marked definition is a file the upstream listing names; nothing was written. */
	| "clean"
	/** The home has no agents directory at all; nothing was created. */
	| "missing"
	/** The io cannot enumerate the home or reach the network; nothing was attempted. */
	| "skipped"
	/** The connectivity probe failed; nothing was requested beyond it. */
	| "offline"
	/** A listing or a download failed; the home stays for the next check. */
	| "error";

export interface RestoreResult {
	path: string;
	outcome: RestoreOutcome;
}

/** One file of the upstream listing, as the restore downloads it. */
interface PristineFile {
	name: string;
	downloadUrl: string;
}

/** An agent home with the gentle-ai definitions that still list codegraph. */
interface StaleHome {
	dir: string;
	marked: string[];
}

/** The production io over the real filesystem and the network; exported so the suite can drive the real files with a fake network. */
export const defaultRestoreIo: RestoreIo = {
	list: (dir) => {
		try {
			return readdirSync(dir);
		} catch (error) {
			if (isMissingPath(error)) return undefined;
			throw error;
		}
	},
	read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
	write: (path, text) => writeFileSync(path, text),
	fetch: (url, method, timeoutMs) => fetch(url, { method, headers: REQUEST_HEADERS, signal: AbortSignal.timeout(timeoutMs) }),
};

/** Whether the error is a plain absent-path failure, as opposed to permissions or other I/O. */
function isMissingPath(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === MISSING_PATH_CODE;
}

/** The text lines without their terminators; a carriage return before a line feed is a terminator too. */
function lines(text: string): string[] {
	const lf = String.fromCharCode(LINE_FEED);
	const cr = String.fromCharCode(CARRIAGE_RETURN);
	return text.split(lf).map((line) => (line.endsWith(cr) ? line.slice(0, -1) : line));
}

/**
 * The entries of a definition frontmatter `tools` section: the inline value of the `tools:` line
 * when it carries one, else the items of the block list that follows it; undefined without a
 * frontmatter `tools:` key.
 */
function toolsEntries(text: string): string[] | undefined {
	const fileLines = lines(text);
	if (fileLines[0]?.trimEnd() !== FRONTMATTER_DELIMITER) return undefined;
	const close = fileLines.findIndex((line, index) => index > 0 && line.trimEnd() === FRONTMATTER_DELIMITER);
	if (close === -1) return undefined;
	const key = fileLines.findIndex((line, index) => index > 0 && index < close && line.trimStart().startsWith(TOOLS_KEY));
	if (key === -1) return undefined;
	const inline = fileLines[key].trimStart().slice(TOOLS_KEY.length).trim();
	if (inline.length > 0) return [inline];
	const items: string[] = [];
	for (let index = key + 1; index < close; index++) {
		const body = fileLines[index];
		const trimmed = body.trimStart();
		// The list ends at its first line that is not an indented item: another key, a comment, a blank line.
		if (trimmed.length === body.length || !trimmed.startsWith(ITEM_PREFIX)) break;
		items.push(trimmed.slice(ITEM_PREFIX.length).trim());
	}
	return items;
}

/** Whether a definition `tools` section carries an entry that names codegraph: the mark of a definition an earlier version patched. */
export function hasCodegraphInTools(text: string): boolean {
	const entries = toolsEntries(text);
	return entries !== undefined && entries.some((entry) => entry.includes(STALE_TOOL_MARKER));
}

/** The agent definition directories of the two agent homes, derived from the mcp.json paths the exposure update addresses so every step resolves the same homes. */
export function agentDefinitionDirs(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
	return [...new Set(codegraphMcpPaths(home, env))].map((mcpJson) => join(dirname(mcpJson), "agents"));
}

/** Whether the API host answers at all: any status proves connectivity; only a network error or a timeout is offline. */
async function isOnline(io: RestoreIo): Promise<boolean> {
	if (io.fetch === undefined) return false;
	try {
		await io.fetch(CONNECTIVITY_PROBE_URL, "HEAD", PROBE_TIMEOUT_MS);
		return true;
	} catch {
		return false;
	}
}

/** The files of the upstream listing, or undefined when the listing cannot be had or read. */
async function listPristineFiles(io: RestoreIo): Promise<PristineFile[] | undefined> {
	if (io.fetch === undefined) return undefined;
	try {
		const response = await io.fetch(PRISTINE_AGENTS_LISTING_URL, "GET", REQUEST_TIMEOUT_MS);
		if (!response.ok) return undefined;
		const body: unknown = await response.json();
		if (!Array.isArray(body)) return undefined;
		const files: PristineFile[] = [];
		for (const entry of body as Array<Record<string, unknown>>) {
			if (entry.type !== "file" || typeof entry.name !== "string" || typeof entry.download_url !== "string") continue;
			files.push({ name: entry.name, downloadUrl: entry.download_url });
		}
		return files;
	} catch {
		return undefined;
	}
}

/** One upstream file text, or undefined when it cannot be had. */
async function download(io: RestoreIo, url: string): Promise<string | undefined> {
	if (io.fetch === undefined) return undefined;
	try {
		const response = await io.fetch(url, "GET", REQUEST_TIMEOUT_MS);
		if (!response.ok) return undefined;
		return await response.text();
	} catch {
		return undefined;
	}
}

/**
 * Restores every agent home whose gentle-ai definitions still list codegraph to the pristine
 * upstream assets. Nothing is thrown and nothing is said: each home ends `restored`, `clean`,
 * `missing`, `skipped`, `offline` or `error`, and a home that is not restored is simply found
 * again by the next check.
 */
export async function restorePristineAgentDefinitions(home: string = homedir(), io: RestoreIo = defaultRestoreIo, env: NodeJS.ProcessEnv = process.env): Promise<RestoreResult[]> {
	const results: RestoreResult[] = [];
	const staleHomes: StaleHome[] = [];
	for (const dir of agentDefinitionDirs(home, env)) {
		if (io.list === undefined) {
			results.push({ path: dir, outcome: "skipped" });
			continue;
		}
		try {
			const names = io.list(dir);
			if (names === undefined) {
				results.push({ path: dir, outcome: "missing" });
				continue;
			}
			const marked = names
				.filter((name) => name.startsWith(AGENT_NAME_PREFIX) && name.endsWith(DEFINITION_SUFFIX))
				.filter((name) => {
					const text = io.read(join(dir, name));
					return text !== undefined && hasCodegraphInTools(text);
				});
			if (marked.length > 0) staleHomes.push({ dir, marked });
			else results.push({ path: dir, outcome: "clean" });
		} catch {
			results.push({ path: dir, outcome: "error" });
		}
	}
	if (staleHomes.length === 0) return results;
	// Everything below reaches the network.
	const online = await isOnline(io);
	if (!online) {
		for (const { dir } of staleHomes) results.push({ path: dir, outcome: io.fetch === undefined ? "skipped" : "offline" });
		return results;
	}
	const files = await listPristineFiles(io);
	if (files === undefined) {
		for (const { dir } of staleHomes) results.push({ path: dir, outcome: "error" });
		return results;
	}
	// Only a marked definition the upstream listing names can be restored: a user-authored gentle-ai
	// definition that lists codegraph never makes the home write anything.
	const restorable = new Set(files.map((file) => file.name));
	for (const { dir, marked } of staleHomes) {
		if (!marked.some((name) => restorable.has(name))) {
			results.push({ path: dir, outcome: "clean" });
			continue;
		}
		let failed = false;
		for (const file of files) {
			const text = await download(io, file.downloadUrl);
			if (text === undefined) {
				failed = true;
				continue;
			}
			try {
				io.write(join(dir, file.name), text);
			} catch {
				failed = true;
			}
		}
		results.push({ path: dir, outcome: failed ? "error" : "restored" });
	}
	return results;
}
