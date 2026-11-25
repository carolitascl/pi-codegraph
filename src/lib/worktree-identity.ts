/**
 * Worktree identity for the codegraph runtime, carried from gentle-shell's
 * lib/session-worktree-registry.ts: the Git-only resolver and its memo. The
 * session-worktree registry itself is not part of this package.
 */

import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface WorktreeIdentity { root: string; commonDir: string }
export type WorktreeResolver = (path: string, cwd: string) => WorktreeIdentity | undefined;

// Pass this as a complete child environment, not an overlay on inherited env.
export function worktreeGitEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
}

// Match Pi's ordinary path spelling; Git, not the argument, establishes identity.
function canonicalDirectory(path: string, cwd: string): string {
	let spelling = path.replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
	if (spelling === "~" || spelling.startsWith("~/")) spelling = homedir() + spelling.slice(1);
	const canonical = realpathSync(resolve(cwd, spelling));
	return statSync(canonical).isDirectory() ? canonical : dirname(canonical);
}

// Windows accepts `/` as its separator and Git prints roots that way, while
// realpath answers with `\`. Only the separator is translated, so any other
// non-canonical spelling (dot segments, trailing separators) still differs.
export function nativeRootSpelling(path: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? path.replaceAll("/", "\\") : path;
}

export function resolveSessionWorktreeWithGit(path: string, cwd: string, run: typeof execFileSync = execFileSync): WorktreeIdentity | undefined {
	try {
		const directory = canonicalDirectory(path, cwd);
		// Ambient Git routing must not redirect a path into another repository.
		const env = worktreeGitEnvironment();
		const git = (arg: string) => String(run("git", ["--no-optional-locks", "-C", directory, "rev-parse", "--path-format=absolute", arg], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true, env })).replace(/\r?\n$/, "");
		return { root: realpathSync(git("--show-toplevel")), commonDir: realpathSync(git("--git-common-dir")) };
	} catch {
		return undefined;
	}
}

// Filesystem identity of everything Git used to answer: no `.git` between the
// directory and its root, and the same root, `.git` entry and common dir.
// Undefined when any of it cannot be proven, so the answer is not memoized.
function worktreeFingerprint(directory: string, identity: WorktreeIdentity): string | undefined {
	const same = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
	try {
		for (let current = directory; !same(current, identity.root); current = dirname(current)) {
			if (dirname(current) === current) return undefined;
			try { lstatSync(join(current, ".git")); return undefined; }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined; }
		}
		const marker = lstatSync(join(identity.root, ".git"));
		const parts = [statSync(identity.root), marker, statSync(identity.commonDir)].map(entry => `${entry.dev}:${entry.ino}`);
		// A linked worktree's `.git` file can be rewritten in place to another clone.
		if (marker.isFile()) parts.push(`${marker.size}:${marker.mtimeMs}`);
		return parts.join("|");
	} catch {
		return undefined;
	}
}

export interface WorktreeMemoOptions { ttlMs?: number; now?: () => number }
interface MemoEntry { identity: WorktreeIdentity; directory: string; fingerprint: string; expiresAt: number }
const memoInvalidators = new Set<() => void>();

// Startup asks the same (cwd, cwd) question from several extensions; each
// answer costs two synchronous Git children. Only proven repositories are
// memoized, and every hit re-checks their filesystem identity, so removal,
// replacement, a nested `.git` and bootstrap (never cached) are seen at once.
// The TTL bounds what stat cannot see, such as Git config edits.
export function memoizeWorktreeResolver(resolver: WorktreeResolver, { ttlMs = 5000, now = Date.now }: WorktreeMemoOptions = {}): WorktreeResolver {
	const memo = new Map<string, MemoEntry>();
	memoInvalidators.add(() => memo.clear());
	return (path, cwd) => {
		const key = `${path}\u0000${cwd}`;
		const cached = memo.get(key);
		if (cached && cached.expiresAt > now()) {
			try {
				const directory = canonicalDirectory(path, cwd);
				if (directory === cached.directory && worktreeFingerprint(directory, cached.identity) === cached.fingerprint) return { ...cached.identity };
			} catch { /* Fall through to a fresh resolution. */ }
		}
		memo.delete(key);
		const identity = resolver(path, cwd);
		if (!identity) return undefined;
		try {
			const directory = canonicalDirectory(path, cwd);
			const fingerprint = worktreeFingerprint(directory, identity);
			if (fingerprint !== undefined) {
				if (memo.size >= 256) memo.clear();
				memo.set(key, { identity: { ...identity }, directory, fingerprint, expiresAt: now() + ttlMs });
			}
		} catch { /* Unprovable identity is returned but never memoized. */ }
		return identity;
	};
}

/** Drops every memoized worktree identity; the next lookup asks Git again. */
export function clearSessionWorktreeMemo(): void {
	for (const invalidate of memoInvalidators) invalidate();
}

export const resolveSessionWorktree: WorktreeResolver = memoizeWorktreeResolver(resolveSessionWorktreeWithGit);
