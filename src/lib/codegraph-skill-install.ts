import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * What happened when the bundled skills were installed into a user skill
 * directory the skill registry scans.
 */
export type SkillInstallOutcome =
	/** Every bundled skill already matched the destination byte for byte. */
	| "up-to-date"
	/** At least one skill file was created or replaced. */
	| "installed"
	/** The source skill files were not found beside this module (unexpected layout). */
	| "source-missing"
	/** The destination could not be written (permissions, disk, unexpected environment). */
	| "unavailable";

export interface SkillInstallOptions {
	/** Absolute source directory holding the bundled SKILL.md files. Defaults to the ../../skills sibling of this module. */
	sourceDir?: string;
	/** Absolute destination directory; defaults to ~/.agents/skills. */
	destRoot?: string;
	/** Subdirectory names under sourceDir to install; defaults to every direct child directory containing SKILL.md. */
	skills?: string[];
	/** Override only in tests. */
	home?: string;
}

const SKILL_FILE = "SKILL.md";

/** Destination layout matches Pi's and the registry's Agents-Skills discovery: <root>/<skill-name>/SKILL.md. */
function destSkillDir(options: SkillInstallOptions, skill: string): string {
	const root = options.destRoot ?? join(options.home ?? homedir(), ".agents", "skills");
	return join(root, skill);
}

/** Read the whole file or undefined when absent; a read error other than absence is a real failure. */
async function readOptional(path: string): Promise<Buffer | undefined> {
	try {
		return await readFile(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** Direct child directories of sourceDir that contain a SKILL.md, sorted for deterministic install order. */
async function bundledSkillNames(options: SkillInstallOptions): Promise<string[] | undefined> {
	let names: Dirent[];
	try {
		names = await readdir(options.sourceDir!, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const skills: string[] = [];
	for (const entry of names) {
		if (!entry.isDirectory()) continue;
		if (await readOptional(join(options.sourceDir!, entry.name, SKILL_FILE))) skills.push(entry.name);
	}
	return skills.sort();
}

/**
 * Install the bundled skills into the user skill directory. Idempotent, replace-on-differs:
 * an existing SKILL.md identical to the bundled one is left untouched (no mtime churn),
 * a different or missing one is overwritten so updated package versions propagate.
 * Never throws: a failure is reported as `unavailable` and left to the caller's notice,
 * because a skill that cannot be copied must never break the session it starts.
 */
export async function installCodegraphSkills(options: SkillInstallOptions = {}): Promise<SkillInstallOutcome> {
	try {
		const sourceDir = options.sourceDir ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");
		const skills = options.skills ?? await bundledSkillNames({ ...options, sourceDir });
		if (!skills || skills.length === 0) return "source-missing";
		let installed = false;
		for (const skill of skills) {
			const source = join(sourceDir, skill, SKILL_FILE);
			const content = await readFile(source);
			const target = join(destSkillDir(options, skill), SKILL_FILE);
			const current = await readOptional(target);
			if (current?.equals(content)) continue;
			await mkdir(dirname(target), { recursive: true });
			// Write beside the target, then rename: a torn copy never leaves a half-written SKILL.md
			// where the registry's readers expect parseable frontmatter.
			const staged = `${target}.${process.pid}.tmp`;
			await writeFile(staged, content);
			try {
				await rename(staged, target);
			} catch (error) {
				await rm(staged, { force: true });
				throw error;
			}
			installed = true;
		}
		return installed ? "installed" : "up-to-date";
	} catch {
		return "unavailable";
	}
}
