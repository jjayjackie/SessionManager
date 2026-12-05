import type { BigIntStats, Dirent } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProviderId } from "../shared/schema";

/**
 * Filesystem guards. The plugin only ever moves paths it computed itself from a fixed, per-provider
 * allowlist of session artifact locations, and each of those passes through these checks first.
 */

export class UnsafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafePathError";
  }
}

/** Identifiers that become path segments: no separators, no dot segments. */
export const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/** Top-level folders of each provider directory that may hold session data. Nothing else is ever touched. */
export const MANAGED_TOP_LEVEL: Record<ProviderId, ReadonlySet<string>> = {
  claude: new Set(["projects", "todos", "file-history", "session-env", "debug", "tasks"]),
  codex: new Set(["sessions", "archived_sessions", "tui-thread-reference-capabilities", "shell_snapshots"]),
  antigravity: new Set(["conversations", "brain", "annotations", "presence"]),
};

function managedTop(provider: ProviderId, root: string, absolute: string): string {
  if (!isInside(root, absolute)) throw new UnsafePathError(`Outside the ${provider} directory: ${absolute}`);
  const segments = relative(root, absolute).split(sep);
  if (segments.length < 2 || !MANAGED_TOP_LEVEL[provider].has(segments[0])) {
    throw new UnsafePathError(`Not a managed ${provider} session location: ${absolute}`);
  }
  return join(root, segments[0]);
}

function within(base: string, path: string): boolean {
  return path === base || isInside(base, path);
}

/** Runs `fn` over `items` with bounded concurrency while preserving input order. */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export function sameBigIntStat(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Visits one level at a time with at most 24 filesystem operations in flight per walk. */
export async function walkTree(
  root: string,
  visit: (path: string, depth: number) => Promise<Dirent[] | undefined>,
): Promise<void> {
  let paths = [root];
  for (let depth = 0; paths.length > 0; depth += 1) {
    const children: string[] = [];
    let failed = false;
    await mapConcurrent(paths, 24, async (path) => {
      if (failed) return;
      try {
        const entries = await visit(path, depth);
        if (entries) {
          for (const entry of entries) children.push(join(path, entry.name));
        }
      } catch (error) {
        failed = true;
        throw error;
      }
    });
    paths = children;
  }
}

function cachedRealpath(target: string, cache?: Map<string, Promise<string>>): Promise<string> {
  if (!cache) return realpath(target);
  const hit = cache.get(target);
  if (hit) return hit;
  const promise = realpath(target).catch((error) => {
    cache.delete(target);
    throw error;
  });
  cache.set(target, promise);
  return promise;
}

/**
 * Asserts `absolute` lies below one of the managed top-level folders of `root` (a resolved
 * physical path) and is not itself a symbolic link. The top-level folder may be a symbolic link
 * (for example `projects` moved to another disk); no other link is followed.
 */
export async function assertContained(
  root: string,
  absolute: string,
  provider: ProviderId = "claude",
  realpathCache?: Map<string, Promise<string>>,
): Promise<void> {
  const path = resolve(absolute);
  const base = await cachedRealpath(managedTop(provider, root, path), realpathCache);
  const parent = await cachedRealpath(dirname(path), realpathCache);
  if (!within(base, parent)) throw new UnsafePathError(`Parent escapes the ${provider} directory: ${absolute}`);
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new UnsafePathError(`Symbolic link refused: ${absolute}`);
}

/** Asserts a restore target's existing ancestors stay inside the managed folder before any directory is created. */
export async function assertRestorable(
  root: string,
  absolute: string,
  provider: ProviderId = "claude",
  realpathCache?: Map<string, Promise<string>>,
): Promise<void> {
  const path = resolve(absolute);
  const top = managedTop(provider, root, path);
  let base: string;
  try {
    base = await cachedRealpath(top, realpathCache);
  } catch {
    if ((await cachedRealpath(root, realpathCache)) !== root) throw new UnsafePathError(`${provider} directory moved: ${root}`);
    return; // The folder is gone entirely; it is recreated as a plain directory.
  }
  let ancestor = dirname(path);
  for (;;) {
    try {
      const real = await cachedRealpath(ancestor, realpathCache);
      if (!within(base, real)) throw new UnsafePathError(`Parent escapes the ${provider} directory: ${absolute}`);
      return;
    } catch (error) {
      if (error instanceof UnsafePathError) throw error;
      if (ancestor === top) return;
      ancestor = dirname(ancestor);
    }
  }
}

/** Converts a stored relative path back to an absolute path under `root`, refusing traversal. */
export function resolveRelative(root: string, rel: string): string {
  if (!rel || isAbsolute(rel) || rel.includes("\0")) throw new UnsafePathError(`Invalid stored path: ${rel}`);
  const segments = rel.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new UnsafePathError(`Invalid stored path: ${rel}`);
  }
  const absolute = join(root, ...segments);
  if (!isInside(root, absolute)) throw new UnsafePathError(`Invalid stored path: ${rel}`);
  return absolute;
}

export function toRelative(root: string, absolute: string): string {
  return relative(root, absolute).split(sep).join("/");
}

const FORBIDDEN_CONFIG_NAMES = new Set([
  "auth.json",
  ".credentials.json",
  "credentials.json",
  "acp-auth-state.json",
]);

/**
 * Asserts a configuration file path stays inside one of `allowedParents`, never targets a
 * credential file, and is not a symbolic link. Allows creating a missing file inside an
 * allowed parent whose existing ancestors stay contained.
 */
export async function assertSafeConfigFile(targetPath: string, allowedParents: readonly string[]): Promise<string> {
  const resolved = resolve(targetPath);
  const name = basename(resolved);
  if (!name || name === "." || name === ".." || resolved.includes("\0")) {
    throw new UnsafePathError(`Invalid configuration path: ${targetPath}`);
  }
  if (FORBIDDEN_CONFIG_NAMES.has(name.toLowerCase())) {
    throw new UnsafePathError(`Credential file refused: ${targetPath}`);
  }

  const resolvedParents: string[] = [];
  for (const parent of allowedParents) {
    if (!parent) continue;
    try {
      resolvedParents.push(await realpath(parent));
    } catch {
      resolvedParents.push(resolve(parent));
    }
  }

  let parentReal: string | null = null;
  let cursor = dirname(resolved);
  for (;;) {
    try {
      parentReal = await realpath(cursor);
      break;
    } catch {
      const next = dirname(cursor);
      if (next === cursor) break;
      cursor = next;
    }
  }
  if (!parentReal) throw new UnsafePathError(`Unresolvable parent directory: ${targetPath}`);
  const tail = relative(cursor, resolved);
  const physicalTarget = tail ? join(parentReal, tail) : parentReal;

  const contained = resolvedParents.some((base) => within(base, physicalTarget) && within(base, parentReal as string));
  if (!contained) {
    throw new UnsafePathError(`Configuration file outside allowlist: ${targetPath}`);
  }

  try {
    const info = await lstat(resolved);
    if (info.isSymbolicLink()) throw new UnsafePathError(`Symbolic link refused: ${targetPath}`);
    if (!info.isFile()) throw new UnsafePathError(`Not a regular file: ${targetPath}`);
  } catch (error) {
    if (error instanceof UnsafePathError) throw error;
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new UnsafePathError(`Cannot inspect configuration file: ${targetPath}`);
    }
  }
  return resolved;
}

/** Asserts a standalone skill folder sits directly inside `allowedSkillsRoot` and is a plain directory. */
export async function assertSafeSkillDir(dirPath: string, allowedSkillsRoot: string): Promise<string> {
  const resolved = resolve(dirPath);
  const name = basename(resolved);
  if (!SAFE_SEGMENT.test(name)) throw new UnsafePathError(`Unsafe skill folder name: ${name}`);
  const rootReal = await realpath(allowedSkillsRoot);
  const parentReal = await realpath(dirname(resolved));
  if (parentReal !== rootReal) throw new UnsafePathError(`Skill folder escapes skills directory: ${dirPath}`);
  const info = await lstat(resolved);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new UnsafePathError(`Skill target is not a plain directory: ${dirPath}`);
  }
  return resolved;
}

export const TREE_SIZE_MAX_DIR_DEPTH = 32;

/** Total size of a file or directory tree, never following symbolic links. */
export async function treeSize(path: string, checkDeadline?: () => void): Promise<{ bytes: number; files: number; newestMs: number }> {
  let bytes = 0;
  let files = 0;
  let newestMs = -Infinity;
  await walkTree(path, async (child, depth) => {
    checkDeadline?.();
    let entries: Dirent[] | undefined;
    try {
      const info = await lstat(child);
      if (info.isDirectory() && depth <= TREE_SIZE_MAX_DIR_DEPTH) {
        entries = await readdir(child, { withFileTypes: true });
      } else {
        bytes += info.isSymbolicLink() ? 0 : info.size;
        files += 1;
      }
      newestMs = Math.max(newestMs, info.mtimeMs);
    } catch (error) {
      if (depth === 0) throw error;
      // A child may vanish while measuring.
    }
    checkDeadline?.();
    return entries;
  });
  return { bytes, files, newestMs };
}
