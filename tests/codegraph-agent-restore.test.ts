import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { CONNECTIVITY_PROBE_URL, PRISTINE_AGENTS_LISTING_URL, defaultRestoreIo, hasCodegraphInTools, restorePristineAgentDefinitions, type RestoreIo } from "../src/lib/codegraph-agent-restore.ts";

const lf = String.fromCharCode(10);
const crlf = String.fromCharCode(13, 10);
const HOME = "/restore-home";
const PI_AGENTS = join(HOME, ".pi", "agent", "agents");
const SHELL_AGENTS = join(HOME, ".gentle-shell", "agent", "agents");
const PRISTINE = "pristine" + lf;
const EXPLORE_URL = "https://raw.test/gentle-ai-explore.md";
const VERIFY_URL = "https://raw.test/gentle-ai-verify.md";
/** What the upstream listing returns: two definitions and one directory entry, the way the GitHub contents API lists a folder. */
const LISTING = [
	{ name: "gentle-ai-explore.md", type: "file", download_url: EXPLORE_URL },
	{ name: "gentle-ai-verify.md", type: "file", download_url: VERIFY_URL },
	{ name: "assets", type: "dir", download_url: null },
];
const PROBED_AND_LISTED = [`HEAD ${CONNECTIVITY_PROBE_URL}`, `GET ${PRISTINE_AGENTS_LISTING_URL}`];

const definition = (...tools: string[]): string => ["---", "name: explore", "tools:", ...tools.map((tool) => "  - " + tool), "---", "codegraph is mentioned in this prompt, outside the tools list."].join(lf) + lf;

type Respond = (url: string, method: "HEAD" | "GET") => Response | Promise<Response>;
const online: Respond = (url, method) => method === "HEAD" ? new Response(null, { status: 200 }) : url === PRISTINE_AGENTS_LISTING_URL ? new Response(JSON.stringify(LISTING), { status: 200 }) : new Response(PRISTINE, { status: 200 });

/** An in-memory agent world: the io the restore runs with, plus every request it made and every write it attempted. */
function world(dirs: Record<string, Record<string, string>>, respond: Respond = online) {
	const requests: string[] = [];
	const writes: Array<{ path: string; text: string }> = [];
	const io: RestoreIo = {
		list: (dir) => (dirs[dir] === undefined ? undefined : Object.keys(dirs[dir])),
		read: (path) => dirs[dirname(path)]?.[basename(path)],
		write: (path, text) => {
			writes.push({ path, text });
		},
		fetch: async (url, method) => {
			requests.push(`${method} ${url}`);
			return respond(url, method);
		},
	};
	return { requests, writes, io };
}

/** One stale Pi home: its only gentle-ai definition lists codegraph. */
const staleWorld = (respond?: Respond) => world({ [PI_AGENTS]: { "gentle-ai-explore.md": definition("codegraph") } }, respond);

const outcomes = (results: Array<{ path: string; outcome: string }>): Record<string, string> => Object.fromEntries(results.map((result) => [result.path, result.outcome]));

test("a tools entry that names codegraph marks the definition; a mention elsewhere does not", () => {
	assert.equal(hasCodegraphInTools(definition("read", "codegraph")), true);
	assert.equal(hasCodegraphInTools(definition("read", "mcp__codegraph")), true);
	assert.equal(hasCodegraphInTools(definition("read", "find")), false, "the prompt body mention is not a tools entry");
	assert.equal(hasCodegraphInTools(["---", "name: inline", "tools: [read, codegraph]", "---", "Prompt."].join(lf) + lf), true, "an inline list is a tools section too");
	assert.equal(hasCodegraphInTools("No frontmatter: codegraph"), false);
});

test("the parser reads a tools section whatever its line endings or spacing, and only inside the frontmatter", () => {
	assert.equal(hasCodegraphInTools(definition("read", "codegraph").split(lf).join(crlf)), true, "CRLF line endings");
	assert.equal(hasCodegraphInTools(definition("read", "codegraph").replace("tools:", "tools:   ")), true, "trailing spaces after the key");
	assert.equal(hasCodegraphInTools(definition("read", "mcp__codegraph__codegraph_explore")), true, "a fully-qualified MCP entry marks too");
	assert.equal(hasCodegraphInTools(["---", "name: body", "model: x", "---", "tools:", "  - codegraph", "Prompt."].join(lf) + lf), false, "a tools list in the prompt body is not a frontmatter key");
	assert.equal(hasCodegraphInTools(["---", "tools:", "---", "Prompt."].join(lf) + lf), false, "an empty tools list");
});

test("restores each home whose gentle-ai definitions list codegraph from the upstream listing, every listed file in place", async () => {
	const { requests, writes, io } = world({
		[PI_AGENTS]: { "gentle-ai-explore.md": definition("read", "codegraph"), "review-risk.md": definition("read") },
		[SHELL_AGENTS]: { "gentle-ai-verify.md": definition("read", "mcp__codegraph") },
	});
	const results = await restorePristineAgentDefinitions(HOME, io, {});
	assert.deepEqual(outcomes(results), { [PI_AGENTS]: "restored", [SHELL_AGENTS]: "restored" });
	assert.deepEqual(requests, [...PROBED_AND_LISTED, `GET ${EXPLORE_URL}`, `GET ${VERIFY_URL}`, `GET ${EXPLORE_URL}`, `GET ${VERIFY_URL}`], "connectivity first, one listing for every stale home, then the downloads of each home in listing order");
	assert.deepEqual(writes, [
		{ path: join(PI_AGENTS, "gentle-ai-explore.md"), text: PRISTINE },
		{ path: join(PI_AGENTS, "gentle-ai-verify.md"), text: PRISTINE },
		{ path: join(SHELL_AGENTS, "gentle-ai-explore.md"), text: PRISTINE },
		{ path: join(SHELL_AGENTS, "gentle-ai-verify.md"), text: PRISTINE },
	], "each file entry replaces the same-named definition; a directory entry is never written");
});

test("a definition outside gentle-ai-* never marks a home, whatever its tools list", async () => {
	const { requests, writes, io } = world({ [PI_AGENTS]: { "review-risk.md": definition("read", "codegraph"), "gentle-ai-worker.md": definition("read") } });
	const results = await restorePristineAgentDefinitions(HOME, io, {});
	assert.deepEqual(outcomes(results), { [PI_AGENTS]: "clean", [SHELL_AGENTS]: "missing" });
	assert.deepEqual(requests, []);
	assert.deepEqual(writes, []);
});

test("a gentle-ai definition the upstream listing does not name never causes a write", async () => {
	const { requests, writes, io } = world({ [PI_AGENTS]: { "gentle-ai-mine.md": definition("codegraph"), "gentle-ai-worker.md": definition("read") } });
	const results = await restorePristineAgentDefinitions(HOME, io, {});
	assert.deepEqual(outcomes(results), { [PI_AGENTS]: "clean", [SHELL_AGENTS]: "missing" });
	assert.deepEqual(requests, PROBED_AND_LISTED, "the listing is consulted once to learn which names are restorable; nothing is downloaded");
	assert.deepEqual(writes, []);
});

test("a definition the home lists but cannot read is not a mark", async () => {
	const requests: string[] = [];
	const io: RestoreIo = {
		list: (dir) => (dir === PI_AGENTS ? ["gentle-ai-explore.md"] : undefined),
		read: () => undefined,
		write: () => {
			assert.fail("nothing is written");
		},
		fetch: async (url, method) => {
			requests.push(`${method} ${url}`);
			return online(url, method);
		},
	};
	const results = await restorePristineAgentDefinitions(HOME, io, {});
	assert.deepEqual(outcomes(results), { [PI_AGENTS]: "clean", [SHELL_AGENTS]: "missing" });
	assert.deepEqual(requests, []);
});

test("without a codegraph entry nothing is requested or written, and a missing home is reported, never created", async () => {
	const { requests, writes, io } = world({ [PI_AGENTS]: { "gentle-ai-worker.md": definition("read", "find"), "notes.txt": "codegraph" } });
	const results = await restorePristineAgentDefinitions(HOME, io, {});
	assert.deepEqual(outcomes(results), { [PI_AGENTS]: "clean", [SHELL_AGENTS]: "missing" });
	assert.deepEqual(requests, []);
	assert.deepEqual(writes, []);
});

test("nothing is requested while the connectivity probe fails; the stale home waits for the next check", async () => {
	const { requests, writes, io } = staleWorld(() => {
		throw new Error("offline");
	});
	const results = await restorePristineAgentDefinitions(HOME, io, {});
	assert.deepEqual(outcomes(results), { [PI_AGENTS]: "offline", [SHELL_AGENTS]: "missing" });
	assert.deepEqual(requests, [`HEAD ${CONNECTIVITY_PROBE_URL}`]);
	assert.deepEqual(writes, []);
});

test("any answer to the connectivity probe counts as online, even a refused status", async () => {
	const { writes, io } = staleWorld((url, method) => (method === "HEAD" ? new Response(null, { status: 503 }) : online(url, method)));
	const results = await restorePristineAgentDefinitions(HOME, io, {});
	assert.deepEqual(outcomes(results), { [PI_AGENTS]: "restored", [SHELL_AGENTS]: "missing" });
	assert.deepEqual(writes.map((write) => write.path), [join(PI_AGENTS, "gentle-ai-explore.md"), join(PI_AGENTS, "gentle-ai-verify.md")]);
});

test("a failed download is skipped without a word: nothing throws and the other files are still written", async () => {
	const { writes, io } = staleWorld((url, method) => {
		if (method === "HEAD") return new Response(null, { status: 200 });
		if (url === PRISTINE_AGENTS_LISTING_URL) return new Response(JSON.stringify([LISTING[0], LISTING[1]]), { status: 200 });
		if (url === EXPLORE_URL) return new Response("gone", { status: 500 });
		return new Response(PRISTINE, { status: 200 });
	});
	const results = await restorePristineAgentDefinitions(HOME, io, {});
	assert.deepEqual(outcomes(results), { [PI_AGENTS]: "error", [SHELL_AGENTS]: "missing" });
	assert.deepEqual(writes, [{ path: join(PI_AGENTS, "gentle-ai-verify.md"), text: PRISTINE }]);
});

test("a download whose body breaks off mid-transfer is skipped like a refused status; the other files are still written", async () => {
	const { writes, io } = staleWorld((url, method) => {
		if (method === "HEAD") return new Response(null, { status: 200 });
		if (url === PRISTINE_AGENTS_LISTING_URL) return new Response(JSON.stringify(LISTING), { status: 200 });
		if (url === EXPLORE_URL) return new Response(new ReadableStream({ pull: (controller) => controller.error(new Error("connection reset")) }), { status: 200 });
		return new Response(PRISTINE, { status: 200 });
	});
	const results = await restorePristineAgentDefinitions(HOME, io, {});
	assert.deepEqual(outcomes(results), { [PI_AGENTS]: "error", [SHELL_AGENTS]: "missing" });
	assert.deepEqual(writes, [{ path: join(PI_AGENTS, "gentle-ai-verify.md"), text: PRISTINE }]);
});

test("a listing that fails after the probe leaves every stale home for the next check, whatever the failure", async () => {
	const refusals: Array<[string, Respond]> = [
		["a refused status", (url, method) => (method === "HEAD" ? new Response(null, { status: 200 }) : new Response("gone", { status: 500 }))],
		["a rejected request", (url, method) => {
			if (method === "HEAD") return new Response(null, { status: 200 });
			throw new Error("connection reset");
		}],
		["a body that is not JSON", (url, method) => (method === "HEAD" ? new Response(null, { status: 200 }) : new Response("<html>", { status: 200 }))],
	];
	for (const [label, respond] of refusals) {
		const { requests, writes, io } = staleWorld(respond);
		const results = await restorePristineAgentDefinitions(HOME, io, {});
		assert.deepEqual(outcomes(results), { [PI_AGENTS]: "error", [SHELL_AGENTS]: "missing" }, label);
		assert.deepEqual(requests, PROBED_AND_LISTED, label);
		assert.deepEqual(writes, [], label);
	}
});

test("a write that fails marks the home error and the remaining files are still written", async () => {
	const { writes, io } = staleWorld();
	const refusing = { ...io, write: (path: string, text: string) => {
		if (path.endsWith("gentle-ai-explore.md")) throw new Error("EACCES");
		io.write(path, text);
	} };
	const results = await restorePristineAgentDefinitions(HOME, refusing, {});
	assert.deepEqual(outcomes(results), { [PI_AGENTS]: "error", [SHELL_AGENTS]: "missing" });
	assert.deepEqual(writes, [{ path: join(PI_AGENTS, "gentle-ai-verify.md"), text: PRISTINE }]);
});

test("a home that cannot be listed is an error of its own; the other home is still restored", async () => {
	const { writes, io } = world({
		[PI_AGENTS]: { "gentle-ai-explore.md": definition("codegraph") },
		[SHELL_AGENTS]: { "gentle-ai-verify.md": definition("codegraph") },
	});
	const refusing = { ...io, list: (dir: string) => {
		if (dir === PI_AGENTS) throw new Error("EACCES");
		return io.list?.(dir);
	} };
	const results = await restorePristineAgentDefinitions(HOME, refusing, {});
	assert.deepEqual(outcomes(results), { [PI_AGENTS]: "error", [SHELL_AGENTS]: "restored" });
	assert.deepEqual(writes.map((write) => write.path), [join(SHELL_AGENTS, "gentle-ai-explore.md"), join(SHELL_AGENTS, "gentle-ai-verify.md")]);
});

test("an io that cannot enumerate or reach the network reports skipped and touches nothing", async () => {
	const reads: string[] = [];
	const blind: RestoreIo = {
		read: (path) => {
			reads.push(path);
			return undefined;
		},
		write: () => {
			assert.fail("nothing is written");
		},
	};
	assert.deepEqual((await restorePristineAgentDefinitions(HOME, blind, {})).map((result) => result.outcome), ["skipped", "skipped"]);
	assert.deepEqual(reads, []);
	const { io } = staleWorld();
	const noNetwork: RestoreIo = { list: io.list, read: io.read, write: io.write };
	assert.deepEqual(outcomes(await restorePristineAgentDefinitions(HOME, noNetwork, {})), { [PI_AGENTS]: "skipped", [SHELL_AGENTS]: "missing" });
});

test("one listing serves both homes, and two overrides that name one home are one home", async () => {
	const SHARED = join(HOME, "shared", "agent");
	const { requests, writes, io } = world({ [join(SHARED, "agents")]: { "gentle-ai-explore.md": definition("codegraph") } });
	const results = await restorePristineAgentDefinitions(HOME, io, { GENTLE_PI_AGENT_HOME: SHARED, GENTLE_SHELL_HOME: SHARED });
	assert.deepEqual(outcomes(results), { [join(SHARED, "agents")]: "restored" });
	assert.deepEqual(requests, [...PROBED_AND_LISTED, `GET ${EXPLORE_URL}`, `GET ${VERIFY_URL}`]);
	assert.equal(writes.length, 2);
});

test("the real filesystem io restores a stale definition on disk and reports a home that was never provisioned", async (t) => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-codegraph-restore-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const agents = join(home, ".pi", "agent", "agents");
	mkdirSync(agents, { recursive: true });
	writeFileSync(join(agents, "gentle-ai-explore.md"), definition("read", "codegraph"));
	writeFileSync(join(agents, "gentle-ai-worker.md"), definition("read"));
	const requests: string[] = [];
	const results = await restorePristineAgentDefinitions(home, { ...defaultRestoreIo, fetch: async (url, method) => {
		requests.push(`${method} ${url}`);
		return online(url, method);
	} }, {});
	assert.deepEqual(outcomes(results), { [agents]: "restored", [join(home, ".gentle-shell", "agent", "agents")]: "missing" });
	assert.equal(readFileSync(join(agents, "gentle-ai-explore.md"), "utf8"), PRISTINE, "the stale definition is replaced");
	assert.equal(readFileSync(join(agents, "gentle-ai-verify.md"), "utf8"), PRISTINE, "a listed definition the home lacked is created");
	assert.equal(readFileSync(join(agents, "gentle-ai-worker.md"), "utf8"), definition("read"), "a definition the listing does not name is left as it was");
	assert.deepEqual(requests, [...PROBED_AND_LISTED, `GET ${EXPLORE_URL}`, `GET ${VERIFY_URL}`]);
});

test("the production fetch wrapper gives up at its bound when a host never answers", async (t) => {
	const server = createServer(() => {
		/* never answers */
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections?.();
		server.close();
	});
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : 0;
	const started = Date.now();
	await assert.rejects(defaultRestoreIo.fetch(`http://127.0.0.1:${port}/`, "GET", 200), /Timeout|abort/i);
	assert.ok(Date.now() - started < 5_000, "the bound is honoured");
});
