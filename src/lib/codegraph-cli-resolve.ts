import { existsSync, readFileSync, realpathSync } from "node:fs";
import { posix } from "node:path";
import { isNetworkPathEntry } from "./win32-network-path.ts";

/** A backslash without a backslash literal, so this file never mangles in tool transport. */
const BS = String.fromCharCode(92);

/** The npm cmd-shim file the resolver targets: exactly the file cmd.exe finds for bare `codegraph`. */
const SHIM_NAME = "codegraph.cmd";

/** The launcher file the darwin resolution targets on PATH: the bare `codegraph` a POSIX spawn
 * finds first. */
const POSIX_LAUNCHER_NAME = "codegraph";
/** The launcher layout verified on this machine, in a bun global install and — through pnpm's
 * global cmd-shim marker — in a pnpm global store: the launcher package under
 * `node_modules/@colbymchenry/codegraph`, its npm-shim.js reached as `codegraph` (linked
 * directly, or named by pnpm's embedded cmd-shim-target), spawning the launcher of the platform
 * bundle that sits in the sibling directory. Only this layout is proven: a launcher that does
 * not resolve to it, both bundle files beside the package, is a miss. */
const NPM_SHIM_LAYOUT = "node_modules/@colbymchenry/codegraph/npm-shim.js";
/** The leading arguments the bundle's own bin/codegraph passes to its node, in its order. */
const DARWIN_NODE_ARGS = ["--liftoff-only", "--disable-warning=ExperimentalWarning", "--max-semi-space-size=16"] as const;

/** The direct-spawn target of a resolved launcher: npm's cmd-shim, or the macOS npm-shim package. */
export interface CodegraphEntry {
	/** The node executable to run: `%dp0%\node.exe` beside the shim when one exists, else the bare "node". */
	node: string;
	/** The arguments the launcher itself passes to node before the script — the flags the macOS
	 * bundle's own launcher execs it with; absent when the launcher passes none, as npm's
	 * cmd-shim does. */
	nodeArgs?: readonly string[];
	/** The JS entrypoint the shim invokes, in the shim's own `%dp0%`-substituted spelling. */
	script: string;
}

/** What the resolution proved about the first launcher a bare `codegraph` runs — the first
 * `codegraph.cmd` cmd.exe finds, or on darwin the first `codegraph` on PATH: a proven
 * direct-spawn entry; a first shim that exists but cannot be proven (rejected — its
 * invocation carries something a direct spawn cannot reproduce, or a same-directory
 * codegraph.exe takes precedence for bare `codegraph`, so a consumer must keep the shim's
 * own spawn and never substitute another target for it); or no launcher the resolution
 * handles on PATH at all (miss — on darwin every launcher but the npm shim, linked or named
 * by pnpm's cmd-shim marker, is one too). */
export type CodegraphShimResolution =
	| { status: "entry"; entry: CodegraphEntry }
	| { status: "rejected" }
	| { status: "miss" };

/** The process view the resolution needs; injectable so tests resolve off a Windows or macOS host. */
export interface ResolveCodegraphIo {
	/** The platform: "win32" and "darwin" resolve; on any other platform resolveCodegraphShimState
	 * answers a miss and resolveCodegraphEntry null, both before PATH is touched. */
	platform(): NodeJS.Platform;
	/** The architecture, which names the macOS platform bundle beside the launcher package. */
	arch(): string;
	/** The PATH variable (either Windows spelling); split on ";" with cmd.exe's tolerance, or on ":" like a POSIX shell. */
	pathEnv(): string | undefined;
	/** Whether a path exists; every existence question the resolution asks goes through here. */
	exists(path: string): boolean;
	/** The shim file's text; may throw when unreadable, which the resolution treats as unprovable. */
	read(path: string): string;
	/** A path with its symbolic links resolved, the way the launcher itself finds its directory;
	 * may throw when it cannot be resolved, which the darwin resolution treats as a miss. */
	realpath(path: string): string;
}

const defaultIo: ResolveCodegraphIo = {
	platform: () => process.platform,
	arch: () => process.arch,
	pathEnv: () => process.env.Path ?? process.env.PATH,
	exists: (path) => existsSync(path),
	read: (path) => readFileSync(path, "utf8"),
	realpath: (path) => realpathSync.native(path),
};

/** One PATH entry with cmd.exe's tolerance: surrounding whitespace and one pair of quotes off. */
function stripPathEntry(entry: string): string {
	const trimmed = entry.trim();
	if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1);
	return trimmed;
}

/** Whether the PATH scan skips this directory spelling as a UNC path (the leading
 * server-share prefix, `BS + BS`): win32-only, because existsSync on an unreachable UNC
 * entry blocks the process's first resolution on SMB name resolution (~1.5 s, finding F5),
 * so the scan never probes one — reachable or not. POSIX PATH cannot carry the spelling,
 * so the skip never fires there and the scan is untouched. Exported for its unit test: the
 * resolver's own platform gate keeps non-win32 calls away from PATH entirely, so the
 * predicate is the only seam where a non-win32 platform can be shown not to filter the
 * entry. */
export function shouldSkipUncEntry(dir: string, platform: NodeJS.Platform): boolean {
	return platform === "win32" && dir.startsWith(BS + BS);
}

/** A directory spelling with its trailing separator off, so substitution cannot double it. A
 * bare drive root (`C:\`) keeps its separator: the separator IS the path. */
function withoutTrailingSeparator(dir: string): string {
	if (dir.length === 3 && dir.charCodeAt(1) === 58) return dir; // C:\
	while (dir.length > 1 && (dir.endsWith(BS) || dir.endsWith("/")) && !(dir.length === 3 && dir.charCodeAt(1) === 58)) {
		dir = dir.slice(0, -1);
	}
	return dir;
}

/** Whether a Windows path is its own target regardless of any process's cwd: drive-anchored
 * (`C:\proj`) or UNC (`\\server\share\proj`). A rooted-but-drive-relative path (`\proj`) and
 * every relative spelling resolve against whatever cwd the child gets, so they are not stable. */
function isCwdIndependentPath(path: string): boolean {
	if (path.startsWith(BS + BS) || path.startsWith("//")) return true;
	return path.length >= 3 && path.charAt(1) === ":" && (path.charAt(2) === BS || path.charAt(2) === "/");
}

/** The exact prefix npm 9+ cmd-shims put on the invocation line before "%_prog%"; older npm
 * ships the same invocation without it. */
const MODERN_INVOCATION_PREFIX = "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% |";

/** The one invocation shape a direct spawn reproduces, parsed token by token: npm's modern
 * prefix (optional), "%_prog%", exactly one quoted "%dp0%"-anchored script span, then the
 * forwarding %* and nothing else. A wrapper that inserts a fixed argument — a --profile flag
 * before or after the script — or any extra token returns undefined, so the caller keeps
 * spawning the shim through cmd.exe exactly as before. Whitespace between the tokens is free;
 * the tokens themselves are not. */
function parseInvocationLine(line: string): string | undefined {
	let rest = line.trim();
	if (rest.startsWith(MODERN_INVOCATION_PREFIX)) rest = rest.slice(MODERN_INVOCATION_PREFIX.length).trim();
	const progToken = '"%_prog%"';
	if (!rest.startsWith(progToken)) return undefined;
	rest = rest.slice(progToken.length).trim();
	const scriptOpen = '"%dp0%';
	if (!rest.startsWith(scriptOpen)) return undefined;
	const closeQuote = rest.indexOf('"', scriptOpen.length);
	if (closeQuote < 0) return undefined;
	const scriptSpan = rest.slice(1, closeQuote);
	rest = rest.slice(closeQuote + 1).trim();
	if (rest !== "%*" || scriptSpan.length === 0) return undefined;
	return scriptSpan;
}

/**
 * Parses one npm cmd-shim's text into its direct-spawn target. Every npm-generated codegraph.cmd
 * since npm 5.6 shares the shape the resolution accepts: a `SET dp0=%~dp0` mechanism that expands
 * `%dp0%` to the shim's own directory, an `IF EXIST "%dp0%\node.exe"` selection that runs a node
 * beside the shim when present and the bare `node` otherwise (`%_prog%`), and exactly one
 * invocation line forwarding `%*` to `"%_prog%"` with exactly one quoted `%dp0%`-anchored script.
 * The parse mirrors that logic literally, accepting only npm's own invocation tokens in order
 * — the modern `endLocal` prefix where npm ships it — with free whitespace between them;
 * anything else — pnpm-style shims, hand-written wrappers, a rewritten Node-selection
 * assignment, a fixed argument the spawn cannot reproduce, a `..`-traversal or missing
 * target, an unstable relative spelling — is unprovable and returns null, so the caller
 * keeps spawning the shim through cmd.exe exactly as before.
 */
function parseCmdShim(text: string, shimDir: string, exists: (path: string) => boolean): CodegraphEntry | null {
	if (!text.includes("SET dp0=%~dp0")) return null;
	if (!text.includes('IF EXIST "%dp0%' + BS + 'node.exe"')) return null;
	// The Node selection behind %_prog% must be npm's own, not merely present: exactly the
	// quoted beside-shim assignment inside the IF EXIST branch, exactly the quoted bare-node
	// assignment inside the ELSE branch, and no other mention of _prog beyond an invocation
	// line (one carrying both "%_prog%" and %*, proven token for token below). A wrapper
	// that keeps the IF EXIST guard and the stock invocation but rewrites either assignment,
	// trades the two branches, or adds an assignment outside its own branch picks an
	// executable the direct spawn would not reproduce — the IF branch selecting the bare
	// node while a colocated node.exe exists, or the reverse — so each stock line counts
	// only inside its own branch.
	const ifBranchOpen = 'IF EXIST "%dp0%' + BS + 'node.exe" (';
	const elseBranchOpen = ") ELSE (";
	const branchClose = ")";
	let besideShimAssignments = 0;
	let bareNodeAssignments = 0;
	let branch: "before-if" | "if" | "else" | "closed" = "before-if";
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (branch === "before-if" && trimmed === ifBranchOpen) {
			branch = "if";
			continue;
		}
		if (branch === "if" && trimmed === elseBranchOpen) {
			branch = "else";
			continue;
		}
		if (branch === "else" && trimmed === branchClose) {
			branch = "closed";
			continue;
		}
		if (!line.includes("_prog")) continue;
		if (trimmed === 'SET "_prog=%dp0%' + BS + 'node.exe"') {
			if (branch !== "if") return null;
			besideShimAssignments += 1;
		} else if (trimmed === 'SET "_prog=node"') {
			if (branch !== "else") return null;
			bareNodeAssignments += 1;
		} else if (!(line.includes('"%_prog%"') && line.includes("%*"))) {
			return null;
		}
	}
	if (besideShimAssignments !== 1 || bareNodeAssignments !== 1) return null;
	// Exactly one invocation line may exist, and it must be the one supported shape token for
	// token: a second invocation line, a missing script, or a wrapper's fixed argument are all
	// shapes the direct spawn cannot prove it reproduces.
	let invocationLine: string | undefined;
	let invocationLines = 0;
	for (const line of text.split(/\r?\n/)) {
		if (!line.includes('"%_prog%"') || !line.includes("%*")) continue;
		invocationLines += 1;
		invocationLine = line;
	}
	if (invocationLines !== 1 || invocationLine === undefined) return null;
	const scriptSpan = parseInvocationLine(invocationLine);
	if (scriptSpan === undefined) return null;
	const script = shimDir + scriptSpan.slice("%dp0%".length);
	if (!isCwdIndependentPath(script) || !exists(script)) return null;
	// The same IF EXIST the shim runs: node.exe beside the shim wins, else the bare node, whose
	// PATH search the spawn itself performs.
	const nodeBesideShim = shimDir + BS + "node.exe";
	return { node: exists(nodeBesideShim) ? nodeBesideShim : "node", script };
}

/** pnpm's global bin leaves `codegraph` as pnpm's own POSIX cmd-shim: a regular sh file whose
 * trailing `# cmd-shim-target=` marker names the file the shim execs — the launcher package's
 * npm-shim.js in pnpm's global store. The marker is pnpm's machine-readable tail; a launcher
 * without it is just another unproven wrapper. */
const PNPM_CMD_SHIM_TARGET = /# cmd-shim-target=(\S+)/;

/** The target pnpm's cmd-shim names, or undefined when the text carries no marker. */
function pnpmCmdShimTarget(text: string): string | undefined {
	return PNPM_CMD_SHIM_TARGET.exec(text)?.[1];
}

/** The darwin resolution: the first `codegraph` on PATH — the one a bare spawn runs — proven
 * as the npm launcher package's own shim script, reached either through its symbolic link (a
 * bun or npm global install) or through pnpm's own cmd-shim, whose embedded cmd-shim-target
 * marker names that same npm-shim.js in pnpm's global store. The proven target's sibling
 * platform bundle must hold both the node and the entry script the bundle's launcher execs.
 * Anything else is a miss, so the caller keeps the launcher exactly as before: no launcher on
 * PATH; a launcher of another shape at the first hit — a plain script, a link straight to a
 * bundle's own bin/codegraph, a shim whose marker names anything but the package layout —
 * where the scan stops because the spawn runs that one, never a later directory's shim; a
 * bundle piece missing, which only the shim itself can fetch and start. Never throws. */
function resolveDarwinLauncherWith(io: ResolveCodegraphIo): CodegraphShimResolution {
	for (const entry of (io.pathEnv() ?? "").split(":")) {
		const dir = stripPathEntry(entry);
		if (dir.length === 0) continue;
		const launcherPath = posix.join(dir, POSIX_LAUNCHER_NAME);
		if (!io.exists(launcherPath)) continue;
		try {
			let shim = io.realpath(launcherPath);
			if (!shim.endsWith("/" + NPM_SHIM_LAYOUT)) {
				// pnpm's global bin leaves `codegraph` as a regular sh file, not a link: its own
				// cmd-shim, whose trailing marker names the real target. The marker's target gets
				// the same validation a linked launcher's realpath does; a launcher without the
				// marker (any other wrapper, a plain script) is unproven and stays a miss.
				const marked = pnpmCmdShimTarget(io.read(launcherPath));
				if (marked === undefined) return { status: "miss" };
				shim = io.realpath(marked);
			}
			if (!shim.endsWith("/" + NPM_SHIM_LAYOUT)) return { status: "miss" };
			const bundle = posix.join(posix.dirname(posix.dirname(shim)), "codegraph-" + io.platform() + "-" + io.arch());
			const node = posix.join(bundle, "node");
			const script = posix.join(bundle, "lib", "dist", "bin", "codegraph.js");
			if (!io.exists(node) || !io.exists(script)) return { status: "miss" };
			return { status: "entry", entry: { node, nodeArgs: DARWIN_NODE_ARGS, script } };
		} catch {
			return { status: "miss" };
		}
	}
	return { status: "miss" };
}

/** The resolution proper: darwin and win32 only — the first launcher on PATH proven, rejected
 * (win32), or a miss; on win32 UNC entries are skipped unprobed (see shouldSkipUncEntry). Never throws. */
function resolveCodegraphEntryWith(io: ResolveCodegraphIo): CodegraphShimResolution {
	const platform = io.platform();
	if (platform === "darwin") return resolveDarwinLauncherWith(io);
	if (platform !== "win32") return { status: "miss" };
	const entries = (io.pathEnv() ?? "").split(";");
	for (const entry of entries) {
		// A network entry is stepped over before anything touches the filesystem: one existence probe
		// on a dead share costs many seconds, and cmd.exe would wait on the very same share for its
		// own lookup (R4-02). win32 only: this loop never runs on another platform.
		if (isNetworkPathEntry(entry)) continue;
		const dir = stripPathEntry(entry);
		if (dir.length === 0) continue;
		// An unreachable UNC entry at the front of PATH blocks the process's first
		// resolution ~1.5 s inside existsSync on SMB name resolution (finding F5), so the
		// scan skips UNC entries before any probe: the shim, a shadowing codegraph.exe, and
		// the shim text all sit below this continue, so a skipped entry receives none of
		// them. The skip is win32-only (POSIX PATH cannot carry the spelling), matching the
		// resolution's own platform gate.
		if (shouldSkipUncEntry(dir, platform)) continue;
		const shimDir = withoutTrailingSeparator(dir);
		const shimPath = shimDir + BS + SHIM_NAME;
		// cmd.exe runs the FIRST codegraph.cmd on PATH, never a later one, so the scan stops at
		// the first hit: an unprovable first shim is a REJECTED resolution (the caller keeps the
		// shim's own spawn) rather than a silent divergence to a different installation.
		if (!io.exists(shimPath)) continue;
		// Bare `codegraph` resolves a same-directory codegraph.exe first under the default
		// PATHEXT order, so a shim beside one is not the command that actually runs: reporting
		// its entry would spawn a script the shim spawn never reaches. Rejected — the caller
		// keeps the bare spawn, which runs the executable — never a miss: a shim does exist on
		// PATH, and no later directory's .cmd can run while this executable shadows it.
		if (io.exists(shimDir + BS + "codegraph.exe")) return { status: "rejected" };
		try {
			const parsed = parseCmdShim(io.read(shimPath), shimDir, io.exists);
			return parsed === null ? { status: "rejected" } : { status: "entry", entry: parsed };
		} catch {
			return { status: "rejected" };
		}
	}
	return { status: "miss" };
}

/** The process-lifetime memo: undefined means "not resolved yet"; anything else is the
 * memoized resolution, an entry, a rejection, or a miss alike. */
let cached: CodegraphShimResolution | undefined;

/**
 * Resolves what the first `codegraph` launcher on PATH proves — cmd.exe's `codegraph.cmd`, or on
 * darwin the npm-shim launcher — once per process: a proven shim's direct-spawn entry, a
 * rejection when the first shim exists but cannot be proven, or a miss when no launcher the
 * resolution handles is on PATH (and on every other platform). The memo holds for the whole process and
 * covers rejections and misses alike, so a PATH or shim that changes mid-run cannot produce
 * two different answers — with two exceptions: a memoized entry whose script has since
 * vanished is re-resolved, because serving it would start node on a removed entrypoint (a
 * module-load exit the caller cannot tell from a spawn ENOENT and so never retries
 * around), and so is a memoized absolute node executable that has vanished, because the
 * shim IF EXIST would now select the bare node while the served entry keeps spawning the
 * removed file.
 * UNC PATH entries are never probed: a win32-only skip (see shouldSkipUncEntry), because an
 * unreachable share would otherwise block the process's first resolution on SMB name resolution.
 */
export function resolveCodegraphShimState(io: ResolveCodegraphIo = defaultIo): CodegraphShimResolution {
	// A cached entry survives only while both of its spawn targets still exist; a rejection
	// or miss has nothing to revalidate and stays memoized. The bare "node" is a PATH search
	// the spawn itself performs, so only an absolute executable has a file to re-check.
	if (cached?.status === "entry") {
		const vanishedScript = !io.exists(cached.entry.script);
		const vanishedNode = cached.entry.node !== "node" && !io.exists(cached.entry.node);
		if (vanishedScript || vanishedNode) cached = undefined;
	}
	if (cached !== undefined) return cached;
	try {
		cached = resolveCodegraphEntryWith(io);
	} catch {
		cached = { status: "miss" };
	}
	return cached;
}

/**
 * The entry projection of resolveCodegraphShimState: the proven direct-spawn target, or null.
 * Callers that only need "can I spawn directly" treat null as "keep the launcher's own spawn"; a caller
 * that must not substitute anything for the launcher cmd.exe would run consults the state, whose
 * rejection says the first shim exists while its invocation stays unproven.
 */
export function resolveCodegraphEntry(io: ResolveCodegraphIo = defaultIo): CodegraphEntry | null {
	const state = resolveCodegraphShimState(io);
	return state.status === "entry" ? state.entry : null;
}

/** The argument vector a direct start hands the entry's node: the launcher's own leading
 * arguments, the entry script, then the CLI arguments — the argv the launcher itself builds. */
export function codegraphEntryArgs(entry: CodegraphEntry, args: readonly string[]): string[] {
	return [...(entry.nodeArgs ?? []), entry.script, ...args];
}

/** The environment of a direct start: the spawning process's own, plus the host pid the npm
 * launcher would have set — its parent's, which for a direct start is the spawning process
 * itself — unless the variable is already set (non-empty, as the bundle's own launcher reads
 * it: an empty value is no host pid). The engine's orphan watchdog polls that pid. */
export function codegraphDirectStartEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return env.CODEGRAPH_HOST_PPID ? env : { ...env, CODEGRAPH_HOST_PPID: String(process.pid) };
}

/** Drops the process-lifetime memo; the next resolution re-reads the platform, PATH, and shim. */
export function clearCodegraphResolveCache(): void {
	cached = undefined;
}
