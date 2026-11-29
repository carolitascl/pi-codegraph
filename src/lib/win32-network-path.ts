/** A backslash without a backslash literal, so this file never mangles in tool transport. */
const BS = String.fromCharCode(92);
/** How a UNC path begins: two backslashes, or two forward slashes as a shell may spell it. */
const UNC_PREFIXES: readonly string[] = [BS + BS, "//"];
const PATH_SEPARATOR = ";";

/** One PATH entry with the tolerance the PATH scans read it with: surrounding whitespace and
 * one matched pair of double quotes off. */
function pathEntryDir(entry: string): string {
  const trimmed = entry.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1);
  return trimmed;
}

/** Whether an environment key is the PATH variable: its name is case-insensitive on Windows and
 * a plain-object environment may carry either spelling, so every casing counts. */
function isPathKey(key: string): boolean {
  return key.toLowerCase() === "path";
}

/** Whether a PATH entry names a network location: a UNC path — a share (two backslashes, a host,
 * a share name) or a device-less drive spelling (backslash, backslash, question mark, backslash) —
 * or its forward-slash spelling (two forward slashes). Only the two leading separators are looked
 * at, so a drive-anchored, rooted or relative entry is never matched, whatever backslashes it
 * carries. Windows resolves such an entry against the network at every existence probe and again
 * at a child's process creation, so one dead share costs each lookup many seconds (R4-02). win32
 * only: every other platform answers false, whatever the entry. A mapped drive letter is NOT a
 * network entry by this rule — the letter hides the share behind it — so an offline mapped drive
 * stays an accepted residual. */
export function isNetworkPathEntry(entry: string): boolean {
  if (process.platform !== "win32") return false;
  const dir = pathEntryDir(entry);
  return UNC_PREFIXES.some((prefix) => dir.startsWith(prefix));
}

/** The environment a child is spawned with. Off win32, and whenever no PATH entry is a network
 * location, it is env itself — the very object. Otherwise it is a copy in which every PATH
 * variable the input carries holds the PATH without its network entries: the empty remainders drop
 * with them, every other entry keeps its order and spelling, no key that was absent is added, and
 * every other variable is byte-identical; the input itself is never mutated. The children this
 * extension starts then cannot reach a dead share through their own bare-name lookup, which
 * Windows resolves at process creation — where no in-process guard can help (R4-02). */
export function pathEnvWithoutNetworkEntries(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return env;
  const pathKeys = Object.keys(env).filter(isPathKey);
  const entriesOf = (key: string): string[] => (env[key] ?? "").split(PATH_SEPARATOR);
  if (!pathKeys.some((key) => entriesOf(key).some(isNetworkPathEntry))) return env;
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const key of pathKeys) {
    copy[key] = entriesOf(key).filter((entry) => {
      const dir = pathEntryDir(entry);
      return dir.length > 0 && !isNetworkPathEntry(entry);
    }).join(PATH_SEPARATOR);
  }
  return copy;
}
