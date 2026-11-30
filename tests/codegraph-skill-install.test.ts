import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installCodegraphSkills } from "../src/lib/codegraph-skill-install.ts";

function dir(t: test.TestContext, name: string): string {
	const cwd = mkdtempSync(join(tmpdir(), `gentle-codegraph-skillinstall-${name}-`));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	return cwd;
}

test("installCodegraphSkills: creates a missing skill from the bundled source", async (t) => {
	const home = dir(t, "home");
	const source = dir(t, "source");
	mkdirSync(join(source, "codegraph-first"), { recursive: true });
	writeFileSync(join(source, "codegraph-first", "SKILL.md"), "---\nname: codegraph-first\n---\n");
	assert.equal(await installCodegraphSkills({ sourceDir: source, destRoot: undefined, home }), "installed");
	assert.equal(
		readFileSync(join(home, ".agents", "skills", "codegraph-first", "SKILL.md"), "utf8"),
		"---\nname: codegraph-first\n---\n",
	);
});

test("installCodegraphSkills: an identical destination is left up-to-date, a stale one is replaced", async (t) => {
	const home = dir(t, "home");
	const source = dir(t, "source");
	mkdirSync(join(source, "codegraph-first"), { recursive: true });
	writeFileSync(join(source, "codegraph-first", "SKILL.md"), "v2\n");

	// First run seeds the destination.
	assert.equal(await installCodegraphSkills({ sourceDir: source, home }), "installed");
	const target = join(home, ".agents", "skills", "codegraph-first", "SKILL.md");
	assert.equal(readFileSync(target, "utf8"), "v2\n");

	// An unchanged second run reports up-to-date and leaves the bytes alone.
	assert.equal(await installCodegraphSkills({ sourceDir: source, home }), "up-to-date");
	assert.equal(readFileSync(target, "utf8"), "v2\n");

	// A destination diverging from the bundled version is replaced, not kept.
	writeFileSync(target, "locally edited\n");
	assert.equal(await installCodegraphSkills({ sourceDir: source, home }), "installed");
	assert.equal(readFileSync(target, "utf8"), "v2\n");
});

test("installCodegraphSkills: a missing or skill-less source reports source-missing without touching the destination", async (t) => {
	const home = dir(t, "home");
	mkdirSync(join(home, "empty"), { recursive: true });
	assert.equal(await installCodegraphSkills({ sourceDir: join(home, "nowhere"), home }), "source-missing");
	assert.equal(await installCodegraphSkills({ sourceDir: join(home, "empty"), home }), "source-missing");
	assert.throws(() => readFileSync(join(home, ".agents", "skills", "codegraph-first", "SKILL.md")), /ENOENT/);
});
