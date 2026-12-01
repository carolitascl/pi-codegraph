import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import codegraphSkillWarmup, {
	CODEGRAPH_FIRST_SKILL_SECTION,
	armSkillWarmupForTest,
	defaultSkillWarmupIo,
	type SkillWarmupIo,
} from "../src/extensions/codegraph-skill-warmup.ts";

type Handler = (event: unknown, ctx?: unknown) => unknown;

/** The io answers one warmup test drives: the packaged skill text and the two scope questions. */
interface WarmupScope {
	skill?: string;
	indexed?: boolean;
	projectRoot?: boolean;
}

/** Installs the warmup on a fake pi with the given scope and returns its before_agent_start handler. */
function installWarmup(scope: WarmupScope): Handler {
	armSkillWarmupForTest({
		readSkill: () => scope.skill,
		indexExists: () => scope.indexed ?? false,
		isProjectRoot: () => scope.projectRoot ?? false,
	});
	const handlers = new Map<string, Handler>();
	const pi = {
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	codegraphSkillWarmup(pi);
	const handler = handlers.get("before_agent_start");
	assert.ok(typeof handler === "function", "the warmup registers a before_agent_start handler");
	return handler;
}

/** Fires one captured warmup handler for a workspace and returns the sections it mutated. */
function fire(handler: Handler, cwd = "/workspace"): Record<string, string> {
	const sections: Record<string, string> = {};
	handler({ messageType: "user", systemPromptOptions: { sections } }, { cwd });
	return sections;
}

test("(a) an indexed workspace gets the skill text verbatim as its prompt section", () => {
	const handler = installWarmup({ skill: "SKILL BODY", indexed: true });
	assert.equal(fire(handler)[CODEGRAPH_FIRST_SKILL_SECTION], "SKILL BODY");
});

test("(b) an unindexed project root gets the section too: readiness may initialize there", () => {
	const handler = installWarmup({ skill: "SKILL BODY", projectRoot: true });
	assert.equal(fire(handler)[CODEGRAPH_FIRST_SKILL_SECTION], "SKILL BODY");
});

test("(c) a workspace outside the gates' scope is left alone", () => {
	const handler = installWarmup({ skill: "SKILL BODY" });
	assert.deepEqual(fire(handler), {});
});

test("(d) an unreadable skill file injects nothing and never throws", () => {
	const handler = installWarmup({ indexed: true, skill: undefined });
	assert.deepEqual(fire(handler), {});
});

test("(e) the section is stable across runs: same text, no growth", () => {
	const handler = installWarmup({ skill: "SKILL BODY", indexed: true });
	const first = fire(handler);
	const second = fire(handler);
	assert.equal(second[CODEGRAPH_FIRST_SKILL_SECTION], "SKILL BODY");
	assert.deepEqual(Object.keys(second), [CODEGRAPH_FIRST_SKILL_SECTION]);
	assert.deepEqual(Object.keys(first), Object.keys(second));
});

test("(f) the packaged skill file exists and the default io reads it", () => {
	armSkillWarmupForTest(undefined);
	const text = defaultSkillWarmupIo.readSkill();
	assert.ok(text !== undefined, "the packaged skills/codegraph-first/SKILL.md is readable");
	assert.ok(text.includes("# Codegraph first"), "the read text is the codegraph-first skill itself");
});
