import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	agentDirs,
	ensureAgentTools,
	ensureAgentToolsInAgentHomes,
	type AgentToolsIo,
} from "../src/lib/codegraph-agent-tools.ts";

const LF = String.fromCharCode(10);
const CRLF = String.fromCharCode(13, 10);
const OWN_TOOL = "codegraph";
/** The server prefix the launcher expands: mcp__<server> becomes codemode, tool_search and the matching mcp__<server>__* tools. */
const MCP_TOOL = "mcp__codegraph";
/** The fully-qualified name an earlier version wrote; the launcher drops it, so it never counts as the prefix. */
const LEGACY_MCP_TOOL = "mcp__codegraph__codegraph_explore";
const OWN_LINE = "  - " + OWN_TOOL;
const MCP_LINE = "  - " + MCP_TOOL;

/** In-memory io: the files a test starts with, every write it saw, and directory listings derived from those files. */
function harness(files: Record<string, string>): { io: AgentToolsIo; files: Record<string, string>; writes: Map<string, string> } {
	const writes = new Map<string, string>();
	return {
		files,
		writes,
		io: {
			read: (path) => (path in files ? files[path] : undefined),
			write: (path, text) => {
				writes.set(path, text);
				files[path] = text;
			},
			list: (dir) => {
				const prefix = dir + "/";
				const names = Object.keys(files)
					.filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/"))
					.map((path) => path.slice(prefix.length));
				return names.length === 0 ? undefined : names;
			},
		},
	};
}

/** The text without the given whole lines: proves a rewrite added those lines and changed nothing else. */
function withoutLines(text: string, lines: string[]): string {
	return text.split(LF).filter((line) => !lines.includes(line)).join(LF);
}

/** An agent definition in the installed shape: frontmatter, `tools` as a block sequence, optional keys after it, a body. */
function agent(name: string, tools: string[], afterTools: string[] = []): string {
	const frontmatter = ["---", "name: " + name, "description: Agent " + name + ".", "tools:", ...tools.map((tool) => "  - " + tool), ...afterTools, "---"];
	return frontmatter.join(LF) + LF + "Prompt body." + LF;
}

test("ensureAgentTools: adds codegraph after find and the MCP tool last when neither is listed, and is then idempotent", () => {
	const path = "/h/.pi/agent/agents/gentle-ai-explore.md";
	const { io, writes } = harness({ [path]: agent("gentle-ai-explore", ["read", "grep", "find", "web_enable", "web_search"]) });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.equal(writes.get(path), agent("gentle-ai-explore", ["read", "grep", "find", OWN_TOOL, "web_enable", "web_search", MCP_TOOL]));
	assert.equal(
		withoutLines(writes.get(path)!, [OWN_LINE, MCP_LINE]),
		agent("gentle-ai-explore", ["read", "grep", "find", "web_enable", "web_search"]),
		"only the two tool lines are new",
	);
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "present" });
	assert.equal(writes.size, 1, "the second run writes nothing");
});

test("ensureAgentTools: a definition that already lists both tools is present and is not rewritten", () => {
	const path = "/h/.gentle-shell/agent/agents/gentle-ai-explore.md";
	const listed = ["read", "grep", "find", OWN_TOOL, "web_enable", "web_search", "source_check", "fetch_content", "get_search_content", MCP_TOOL];
	const { io, writes } = harness({ [path]: agent("gentle-ai-explore", listed) });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "present" });
	assert.equal(writes.size, 0);
});

test("ensureAgentTools: a definition patched with the retired fully-qualified name gains the server prefix last and keeps the old entry", () => {
	const path = "/h/.pi/agent/agents/gentle-ai-worker.md";
	const listed = ["read", "grep", "find", OWN_TOOL, "bash", LEGACY_MCP_TOOL];
	const { io, writes } = harness({ [path]: agent("gentle-ai-worker", listed) });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.equal(writes.get(path), agent("gentle-ai-worker", [...listed, MCP_TOOL]));
	assert.equal(withoutLines(writes.get(path)!, [MCP_LINE]), agent("gentle-ai-worker", listed), "the retired entry is left in place");
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "present" });
	assert.equal(writes.size, 1, "the second run writes nothing");
});

test("ensureAgentTools: a bare tool name never counts as the server prefix", () => {
	const path = "/h/.pi/agent/agents/gentle-ai-worker.md";
	const listed = ["read", "find", OWN_TOOL, "codegraph_explore"];
	const { io, writes } = harness({ [path]: agent("gentle-ai-worker", listed) });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.equal(writes.get(path), agent("gentle-ai-worker", [...listed, MCP_TOOL]), "the bare name stays and the prefix is added last");
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "present" });
	assert.equal(writes.size, 1, "the second run writes nothing");
});

test("ensureAgentTools: adds only codegraph when the MCP tool is listed, which never counts as codegraph", () => {
	const path = "/h/.gentle-shell/agent/agents/gentle-ai-verify.md";
	const { io, writes } = harness({ [path]: agent("gentle-ai-verify", ["read", "grep", "find", "bash", MCP_TOOL]) });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.equal(writes.get(path), agent("gentle-ai-verify", ["read", "grep", "find", OWN_TOOL, "bash", MCP_TOOL]));
});

test("ensureAgentTools: adds only the MCP tool when codegraph is listed, and leaves the existing order alone", () => {
	const path = "/h/.pi/agent/agents/worker.md";
	const { io, writes } = harness({ [path]: agent("worker", ["read", OWN_TOOL, "grep"]) });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.equal(writes.get(path), agent("worker", ["read", OWN_TOOL, "grep", MCP_TOOL]));
});

test("ensureAgentTools: a deny-by-default list keeps its quoted key and gains both tools", () => {
	const path = "/h/.pi/agent/agents/review-risk.md";
	const { io, writes } = harness({ [path]: agent("review-risk", ['"*": false', "read", "grep", "find", "gentle_review_scope"]) });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.equal(writes.get(path), agent("review-risk", ['"*": false', "read", "grep", "find", OWN_TOOL, "gentle_review_scope", MCP_TOOL]));
});

test("ensureAgentTools: the MCP tool is the last list item, not the last frontmatter line, when another key follows tools", () => {
	const path = "/h/.pi/agent/agents/a.md";
	const { io, writes } = harness({ [path]: agent("a", ["read", "find"], ["model: glm"]) });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.equal(writes.get(path), agent("a", ["read", "find", OWN_TOOL, MCP_TOOL], ["model: glm"]));
});

test("ensureAgentTools: without a find entry, codegraph follows the last item too", () => {
	const path = "/h/.pi/agent/agents/a.md";
	const { io, writes } = harness({ [path]: agent("a", ["read", "bash"]) });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.equal(writes.get(path), agent("a", ["read", "bash", OWN_TOOL, MCP_TOOL]));
});

test("ensureAgentTools: a CRLF definition keeps CRLF on the inserted lines", () => {
	const path = "/h/.pi/agent/agents/a.md";
	const { io, writes } = harness({ [path]: agent("a", ["read", "find"]).split(LF).join(CRLF) });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.equal(writes.get(path), agent("a", ["read", "find", OWN_TOOL, MCP_TOOL]).split(LF).join(CRLF));
});

test("ensureAgentTools: a definition whose last line has no terminator keeps it unterminated", () => {
	const path = "/h/.pi/agent/agents/a.md";
	const { io, writes } = harness({ [path]: agent("a", ["read", "find"]).trimEnd() });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.equal(writes.get(path), agent("a", ["read", "find", OWN_TOOL, MCP_TOOL]).trimEnd());
});

test("ensureAgentTools: a definition whose tools list cannot be read is skipped and never written", () => {
	const noList: Record<string, string> = {
		"no frontmatter": "Prompt only." + LF,
		"no tools key": ["---", "name: a", "---", "Prompt."].join(LF) + LF,
		"an inline tools form": ["---", "name: a", "tools: read, grep", "---", "Prompt."].join(LF) + LF,
		"an empty tools list": ["---", "name: a", "tools:", "---", "Prompt."].join(LF) + LF,
		"a nested tools key": ["---", "name: a", "agent:", "  tools:", "    - read", "---", "Prompt."].join(LF) + LF,
		"an unterminated frontmatter": ["---", "name: a", "tools:", "  - read", "Prompt."].join(LF) + LF,
		"an empty file": "",
	};
	for (const [label, text] of Object.entries(noList)) {
		const path = "/h/.pi/agent/agents/" + label + ".md";
		const { io, writes } = harness({ [path]: text });
		assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "skipped" }, label);
		assert.equal(writes.size, 0, label + ": nothing is written");
	}
});

test("ensureAgentTools: a file that does not exist is missing, and nothing is written", () => {
	const path = "/h/.pi/agent/agents/none.md";
	const { io, writes } = harness({});
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "missing" });
	assert.equal(writes.size, 0);
});

test("ensureAgentTools: a lock another writer holds is busy, before anything is read", () => {
	const path = "/h/.pi/agent/agents/a.md";
	const { io: memory } = harness({ [path]: agent("a", ["read", "find"]) });
	let reads = 0;
	let released = 0;
	const io: AgentToolsIo = {
		...memory,
		read: (target) => {
			reads++;
			return memory.read(target);
		},
		acquireLock: () => false,
		releaseLock: () => {
			released++;
		},
	};
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "busy" });
	assert.equal(reads, 0);
	assert.equal(released, 0, "a lock that was never acquired is never released");
});

test("ensureAgentTools: holds the lock for the whole update and releases it after the publish", () => {
	const path = "/h/.pi/agent/agents/a.md";
	const { io: memory } = harness({ [path]: agent("a", ["read", "find"]) });
	const events: string[] = [];
	let locked = false;
	const io: AgentToolsIo = {
		...memory,
		read: (target) => {
			events.push("read");
			return memory.read(target);
		},
		write: (target, text) => {
			events.push(locked ? "write under lock" : "write without lock");
			memory.write(target, text);
		},
		acquireLock: () => {
			locked = true;
			events.push("acquire");
			return true;
		},
		releaseLock: () => {
			locked = false;
			events.push("release");
		},
		ownsLock: () => {
			events.push("owns");
			return locked;
		},
	};
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.deepEqual(events, ["acquire", "read", "read", "owns", "write under lock", "release"]);
});

test("ensureAgentTools: a file changed between the verified read and the publish is a conflict, never overwritten", () => {
	const path = "/h/.pi/agent/agents/a.md";
	const first = agent("a", ["read", "find"]);
	const changed = agent("a", ["read", "find", "edit"]);
	let reads = 0;
	let released = 0;
	const writes: string[] = [];
	const io: AgentToolsIo = {
		read: () => (++reads === 1 ? first : changed),
		write: (target) => {
			writes.push(target);
		},
		acquireLock: () => true,
		releaseLock: () => {
			released++;
		},
		ownsLock: () => true,
	};
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "conflict" });
	assert.deepEqual(writes, []);
	assert.equal(released, 1, "the lock is released after the refused publish");
});

test("ensureAgentTools: a file replaced at the same path after the verified read is a conflict", () => {
	const path = "/h/.pi/agent/agents/a.md";
	let identities = 0;
	const io: AgentToolsIo = {
		read: () => agent("a", ["read", "find"]),
		write: () => assert.fail("a replaced file is never written"),
		identityOf: () => "identity-" + ++identities,
	};
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "conflict" });
});

test("ensureAgentToolsInAgentHomes: updates every markdown definition of both homes in name order, leaving other entries alone", () => {
	const files: Record<string, string> = {
		"/h/pi/agents/.DS_Store": "not a definition",
		"/h/pi/agents/gentle-ai-b-second.md": agent("b", ["read", "find"]),
		"/h/pi/agents/gentle-ai-a-first.md": agent("a", ["read", "find"]),
		"/h/sh/agents/gentle-ai-c-third.md": agent("c", ["read", "find"]),
	};
	const { io, writes } = harness(files);
	const env = { GENTLE_PI_AGENT_HOME: "/h/pi", GENTLE_SHELL_HOME: "/h/sh" };
	assert.deepEqual(agentDirs("/h", env), ["/h/pi/agents", "/h/sh/agents"]);
	const results = ensureAgentToolsInAgentHomes("/h", io, env);
	assert.deepEqual(
		results.map((result) => [result.path, result.outcome]),
		[
			["/h/pi/agents/gentle-ai-a-first.md", "added"],
			["/h/pi/agents/gentle-ai-b-second.md", "added"],
			["/h/sh/agents/gentle-ai-c-third.md", "added"],
		],
	);
	assert.equal(writes.size, 3);
	assert.equal(files["/h/pi/agents/.DS_Store"], "not a definition");
});

test("ensureAgentToolsInAgentHomes: only gentle-ai-* definitions are addressed; any other definition is neither read, written nor reported", () => {
	const files: Record<string, string> = {
		"/h/pi/agents/gentle-ai-explore.md": agent("gentle-ai-explore", ["read", "find"]),
		"/h/pi/agents/user-reviewer.md": agent("user-reviewer", ["read", "find"]),
		"/h/sh/agents/user-worker.md": agent("user-worker", ["read", "find"]),
	};
	const { io: memory, writes } = harness(files);
	const reads: string[] = [];
	const io: AgentToolsIo = {
		...memory,
		read: (path) => {
			reads.push(path);
			return memory.read(path);
		},
	};
	assert.deepEqual(ensureAgentToolsInAgentHomes("/h", io, { GENTLE_PI_AGENT_HOME: "/h/pi", GENTLE_SHELL_HOME: "/h/sh" }), [
		{ path: "/h/pi/agents/gentle-ai-explore.md", outcome: "added" },
	]);
	assert.equal(reads.includes("/h/pi/agents/user-reviewer.md"), false, "a definition outside the prefix is never read");
	assert.equal(reads.includes("/h/sh/agents/user-worker.md"), false, "a definition outside the prefix is never read in the other home either");
	assert.deepEqual([...writes.keys()], ["/h/pi/agents/gentle-ai-explore.md"], "only the gentle-ai definition is written");
	assert.equal(files["/h/pi/agents/user-reviewer.md"], agent("user-reviewer", ["read", "find"]), "the user definition stays byte-identical");
	assert.equal(files["/h/sh/agents/user-worker.md"], agent("user-worker", ["read", "find"]), "the other home user definition stays byte-identical");
});

test("ensureAgentToolsInAgentHomes: two overrides naming one home update it once", () => {
	const { io, writes } = harness({ "/h/same/agents/gentle-ai-a.md": agent("a", ["read", "find"]) });
	const results = ensureAgentToolsInAgentHomes("/h", io, { GENTLE_PI_AGENT_HOME: "/h/same", GENTLE_SHELL_HOME: "/h/same" });
	assert.deepEqual(results, [{ path: "/h/same/agents/gentle-ai-a.md", outcome: "added" }]);
	assert.equal(writes.size, 1);
});

test("ensureAgentToolsInAgentHomes: a file whose read fails is an error that never blocks its neighbors", () => {
	const files: Record<string, string> = {
		"/h/pi/agents/gentle-ai-a.md": agent("a", ["read", "find"]),
		"/h/pi/agents/gentle-ai-b.md": agent("b", ["read", "find"]),
	};
	const { io: memory, writes } = harness(files);
	const io: AgentToolsIo = {
		...memory,
		read: (path) => {
			if (path.endsWith("/gentle-ai-b.md")) throw new Error("EACCES: permission denied");
			return memory.read(path);
		},
	};
	const results = ensureAgentToolsInAgentHomes("/h", io, { GENTLE_PI_AGENT_HOME: "/h/pi", GENTLE_SHELL_HOME: "/h/none" });
	assert.deepEqual(
		results.map((result) => [result.path, result.outcome]),
		[
			["/h/pi/agents/gentle-ai-a.md", "added"],
			["/h/pi/agents/gentle-ai-b.md", "error"],
			["/h/none/agents", "missing"],
		],
	);
	assert.equal(writes.size, 1);
});

test("ensureAgentToolsInAgentHomes: an io that cannot list a directory skips it without reading or writing", () => {
	let reads = 0;
	let writes = 0;
	const io: AgentToolsIo = {
		read: () => {
			reads++;
			return undefined;
		},
		write: () => {
			writes++;
		},
	};
	assert.deepEqual(ensureAgentToolsInAgentHomes("/h", io, { GENTLE_PI_AGENT_HOME: "/h/pi", GENTLE_SHELL_HOME: "/h/sh" }), [
		{ path: "/h/pi/agents", outcome: "skipped" },
		{ path: "/h/sh/agents", outcome: "skipped" },
	]);
	assert.equal(reads, 0);
	assert.equal(writes, 0);
});

test("ensureAgentToolsInAgentHomes: the real io updates the agent files of both homes and leaves no lock or temporary file behind", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "codegraph-agent-tools-homes-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const piAgents = join(dir, "pi", "agents");
	const shellAgents = join(dir, "shell", "agents");
	mkdirSync(piAgents, { recursive: true });
	mkdirSync(shellAgents, { recursive: true });
	writeFileSync(join(piAgents, "gentle-ai-worker.md"), agent("worker", ["read", "find"]), "utf8");
	writeFileSync(join(shellAgents, "gentle-ai-judge.md"), agent("judge", ["read", "find", "bash"]), "utf8");
	const env = { GENTLE_PI_AGENT_HOME: join(dir, "pi"), GENTLE_SHELL_HOME: join(dir, "shell") };

	const results = ensureAgentToolsInAgentHomes("/h", undefined, env);
	assert.deepEqual(
		results.map((result) => [result.path, result.outcome]),
		[
			[join(piAgents, "gentle-ai-worker.md"), "added"],
			[join(shellAgents, "gentle-ai-judge.md"), "added"],
		],
	);
	assert.equal(readFileSync(join(piAgents, "gentle-ai-worker.md"), "utf8"), agent("worker", ["read", "find", OWN_TOOL, MCP_TOOL]));
	assert.equal(readFileSync(join(shellAgents, "gentle-ai-judge.md"), "utf8"), agent("judge", ["read", "find", OWN_TOOL, "bash", MCP_TOOL]));
	assert.deepEqual(readdirSync(piAgents), ["gentle-ai-worker.md"]);
	assert.deepEqual(readdirSync(shellAgents), ["gentle-ai-judge.md"]);

	const again = ensureAgentToolsInAgentHomes("/h", undefined, env);
	assert.deepEqual(
		again.map((result) => result.outcome),
		["present", "present"],
	);
});

test("ensureAgentToolsInAgentHomes: a home without an agents directory is missing, and nothing is created", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "codegraph-agent-tools-fresh-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const env = { GENTLE_PI_AGENT_HOME: join(dir, "pi"), GENTLE_SHELL_HOME: join(dir, "shell") };
	assert.deepEqual(ensureAgentToolsInAgentHomes("/h", undefined, env), [
		{ path: join(dir, "pi", "agents"), outcome: "missing" },
		{ path: join(dir, "shell", "agents"), outcome: "missing" },
	]);
	assert.deepEqual(readdirSync(dir), [], "no directory, lock, or file appears");
});

test("ensureAgentTools: an entry that merely contains a tool name never counts as it", () => {
	const path = "/h/.pi/agent/agents/a.md";
	const { io, writes } = harness({ [path]: agent("a", ["read", "find", "codegraph_explore", "Codegraph"]) });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.equal(writes.get(path), agent("a", ["read", "find", OWN_TOOL, "codegraph_explore", "Codegraph", MCP_TOOL]));
});

test("ensureAgentTools: an inserted line takes the indentation of the item it follows", () => {
	const path = "/h/.pi/agent/agents/a.md";
	const fourSpaces = (text: string): string => text.split("  - ").join("    - ");
	const { io, writes } = harness({ [path]: fourSpaces(agent("a", ["read", "find"])) });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.equal(writes.get(path), fourSpaces(agent("a", ["read", "find", OWN_TOOL, MCP_TOOL])));
});

test("ensureAgentTools: a lock the update no longer owns before the publish is busy, and nothing is written", () => {
	const path = "/h/.pi/agent/agents/a.md";
	const { io: memory } = harness({ [path]: agent("a", ["read", "find"]) });
	const writes: string[] = [];
	const io: AgentToolsIo = {
		...memory,
		write: (target) => {
			writes.push(target);
		},
		acquireLock: () => true,
		ownsLock: () => false,
	};
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "busy" });
	assert.deepEqual(writes, []);
});

test("ensureAgentTools: a destination that resolves elsewhere after the verified read is a conflict", () => {
	const path = "/h/.pi/agent/agents/a.md";
	const writes: string[] = [];
	let resolutions = 0;
	const io: AgentToolsIo = {
		read: () => agent("a", ["read", "find"]),
		write: (target) => {
			writes.push(target);
		},
		resolve: () => (++resolutions === 1 ? path : "/elsewhere/a.md"),
	};
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "conflict" });
	assert.deepEqual(writes, []);
});

test("ensureAgentToolsInAgentHomes: a publish that throws reaches the direct caller and is an error for that file alone", () => {
	const files: Record<string, string> = {
		"/h/pi/agents/gentle-ai-a.md": agent("a", ["read", "find"]),
		"/h/pi/agents/gentle-ai-b.md": agent("b", ["read", "find"]),
	};
	const { io: memory, writes } = harness(files);
	const io: AgentToolsIo = {
		...memory,
		write: (target, text) => {
			if (target.endsWith("/gentle-ai-a.md")) throw new Error("EACCES: permission denied");
			memory.write(target, text);
		},
	};
	assert.throws(() => ensureAgentTools("/h/pi/agents/gentle-ai-a.md", io), /EACCES/, "the direct caller sees the failure");
	assert.deepEqual(
		ensureAgentToolsInAgentHomes("/h", io, { GENTLE_PI_AGENT_HOME: "/h/pi", GENTLE_SHELL_HOME: "/h/sh" }).map((result) => [result.path, result.outcome]),
		[
			["/h/pi/agents/gentle-ai-a.md", "error"],
			["/h/pi/agents/gentle-ai-b.md", "added"],
			["/h/sh/agents", "missing"],
		],
	);
	assert.deepEqual([...writes.keys()], ["/h/pi/agents/gentle-ai-b.md"], "only the healthy file is written");
});

test("ensureAgentToolsInAgentHomes: a definition the retired version patched gains the prefix after its last item through the real io, once, and nothing else changes", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "codegraph-agent-tools-retired-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const agents = join(dir, "pi", "agents");
	mkdirSync(agents, { recursive: true });
	const path = join(agents, "gentle-ai-worker.md");
	const listed = ["read", "grep", "find", OWN_TOOL, "web_enable", "web_search", "source_check", "fetch_content", "get_search_content", LEGACY_MCP_TOOL];
	writeFileSync(path, agent("worker", listed, ["model: glm"]), "utf8");
	const env = { GENTLE_PI_AGENT_HOME: join(dir, "pi"), GENTLE_SHELL_HOME: join(dir, "shell") };
	assert.deepEqual(ensureAgentToolsInAgentHomes(dir, undefined, env).map((result) => [result.path, result.outcome]), [
		[path, "added"],
		[join(dir, "shell", "agents"), "missing"],
	]);
	assert.equal(readFileSync(path, "utf8"), agent("worker", [...listed, MCP_TOOL], ["model: glm"]), "the prefix follows the last item, ahead of the key after tools");
	assert.deepEqual(readdirSync(agents), ["gentle-ai-worker.md"], "no lock or temporary file stays behind");
	assert.deepEqual(ensureAgentToolsInAgentHomes(dir, undefined, env).map((result) => result.outcome), ["present", "missing"]);
	assert.equal(readFileSync(path, "utf8"), agent("worker", [...listed, MCP_TOOL], ["model: glm"]), "the second run leaves the file byte-identical");
});

test("ensureAgentTools: a prefix listed in the middle is neither moved nor duplicated when only codegraph is missing", () => {
	const path = "/h/.pi/agent/agents/a.md";
	const { io, writes } = harness({ [path]: agent("a", ["read", MCP_TOOL, "grep"]) });
	assert.deepEqual(ensureAgentTools(path, io), { path, outcome: "added" });
	assert.equal(writes.get(path), agent("a", ["read", MCP_TOOL, "grep", OWN_TOOL]));
});
