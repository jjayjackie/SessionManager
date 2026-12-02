import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { FileKind } from "../shared/schema";
import { sessionIdLookupKey, type CatalogSession, type ScanResult } from "./scanner";
import { SAFE_SEGMENT, toRelative, treeSize } from "./safety";

/**
 * The complete, fixed list of locations a session may own, per provider. Nothing outside this
 * list is ever moved: settings, credentials, prompt history, skills, plugins, MCP configuration,
 * project memory, shared SQLite databases, and source trees are out of reach by construction.
 *
 * Claude Code:
 *   Per transcript: projects/<dir>/<id>.jsonl, projects/<dir>/<id>/, projects/<dir>/agent-*.jsonl
 *   Per session ID: todos/<id>*.json, file-history/<id>/, session-env/<id>/, debug/<id>.txt, tasks/<id>/
 *
 * Codex:
 *   Per rollout:    sessions/.../rollout-...-<id>.jsonl (or archived_sessions/rollout-...-<id>.jsonl)
 *   Per session ID: tui-thread-reference-capabilities/<id>, shell_snapshots/<id>*.sh
 *
 * Antigravity:
 *   Per conversation: conversations/<id>.db, brain/<id>/, annotations/<id>.pbtxt, presence/<id>.lock
 */

export interface PlannedFile {
  absolute: string;
  rel: string;
  kind: FileKind;
  bytes: number;
  newestMs: number;
}

export interface Plan {
  files: PlannedFile[];
  /** Shared files kept because a duplicate transcript still uses this session ID. */
  keptShared: PlannedFile[];
  fingerprint: string;
}

export interface PlanContext {
  dirNames: Map<string, Promise<ReadonlySet<string> | null>>;
  claudeTodoIndex: Map<string, Promise<ReadonlyMap<string, readonly string[]> | null>>;
  codexSnapshotIndex: Map<string, Promise<ReadonlyMap<string, readonly string[]> | null>>;
}

export function createPlanContext(): PlanContext {
  return {
    dirNames: new Map(),
    claudeTodoIndex: new Map(),
    codexSnapshotIndex: new Map(),
  };
}

function listDirNames(dirPath: string, context?: PlanContext): Promise<ReadonlySet<string> | null> {
  if (!context) {
    return readdir(dirPath)
      .then((names) => new Set<string>(names))
      .catch(() => null);
  }
  const cached = context.dirNames.get(dirPath);
  if (cached) return cached;
  const promise = readdir(dirPath)
    .then((names) => new Set<string>(names))
    .catch(() => null);
  context.dirNames.set(dirPath, promise);
  return promise;
}

function buildClaudeTodoIndex(names: ReadonlySet<string>): ReadonlyMap<string, readonly string[]> {
  const index = new Map<string, string[]>();
  const add = (key: string, fileName: string) => {
    const bucket = index.get(key);
    if (bucket) bucket.push(fileName);
    else index.set(key, [fileName]);
  };
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const stem = name.slice(0, -5);
    if (stem) add(stem, name);
    let pos = stem.indexOf("-agent-");
    while (pos > 0) {
      add(stem.slice(0, pos), name);
      pos = stem.indexOf("-agent-", pos + 1);
    }
  }
  return index;
}

function getClaudeTodoIndex(
  dirPath: string,
  context?: PlanContext,
): Promise<ReadonlyMap<string, readonly string[]> | null> {
  if (!context) {
    return listDirNames(dirPath).then((names) => (names ? buildClaudeTodoIndex(names) : null));
  }
  const cached = context.claudeTodoIndex.get(dirPath);
  if (cached) return cached;
  const promise = listDirNames(dirPath, context).then((names) => (names ? buildClaudeTodoIndex(names) : null));
  context.claudeTodoIndex.set(dirPath, promise);
  return promise;
}

function buildCodexSnapshotIndex(names: ReadonlySet<string>): ReadonlyMap<string, readonly string[]> {
  const index = new Map<string, string[]>();
  const add = (key: string, fileName: string) => {
    const bucket = index.get(key);
    if (bucket) bucket.push(fileName);
    else index.set(key, [fileName]);
  };
  for (const name of names) {
    if (!name.endsWith(".sh")) continue;
    const stem = name.slice(0, -3);
    if (stem) add(stem, name);
    let dot = stem.indexOf(".");
    while (dot > 0) {
      add(stem.slice(0, dot), name);
      dot = stem.indexOf(".", dot + 1);
    }
  }
  return index;
}

function getCodexSnapshotIndex(
  dirPath: string,
  context?: PlanContext,
): Promise<ReadonlyMap<string, readonly string[]> | null> {
  if (!context) {
    return listDirNames(dirPath).then((names) => (names ? buildCodexSnapshotIndex(names) : null));
  }
  const cached = context.codexSnapshotIndex.get(dirPath);
  if (cached) return cached;
  const promise = listDirNames(dirPath, context).then((names) => (names ? buildCodexSnapshotIndex(names) : null));
  context.codexSnapshotIndex.set(dirPath, promise);
  return promise;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

async function entry(root: string, absolute: string, kind: FileKind): Promise<PlannedFile | null> {
  let info;
  try {
    info = await lstat(absolute);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    // Non-ENOENT errors (e.g. EACCES/EPERM) on a Claude `session-dir` MUST NOT silently drop the
    // directory from the move plan (which would otherwise allow the parent transcript to move alone!).
    if (kind === "session-dir") {
      return { absolute, rel: toRelative(root, absolute), kind, bytes: 0, newestMs: 0 };
    }
    return null;
  }
  // Symbolic links are never followed or moved, and a Claude `session-dir` MUST be a real directory
  // (never emit a regular file or symlink as `"session-dir"` so `assertClaudeSessionDirConfirmedAbsent` fails closed!).
  if (info.isSymbolicLink()) return null;
  if (kind === "session-dir" && !info.isDirectory()) return null;
  if (!info.isDirectory()) {
    return { absolute, rel: toRelative(root, absolute), kind, bytes: info.size, newestMs: info.mtimeMs };
  }
  try {
    const size = await treeSize(absolute);
    return { absolute, rel: toRelative(root, absolute), kind, bytes: size.bytes, newestMs: size.newestMs };
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    // Directory exists (`lstat` succeeded) but `treeSize`/`readdir` failed (e.g. EACCES on chmod 0o000):
    // preserve it in the plan so delete/Trash pre-claim readability guards NEVER silently omit it!
    return { absolute, rel: toRelative(root, absolute), kind, bytes: info.size, newestMs: info.mtimeMs };
  }
}

async function claudeSharedArtifacts(root: string, sessionId: string, context?: PlanContext): Promise<PlannedFile[]> {
  if (!SAFE_SEGMENT.test(sessionId)) return [];
  const todoDir = join(root, "todos");
  const todoIndex = await getClaudeTodoIndex(todoDir, context);
  const checks: Promise<PlannedFile | null>[] = [];
  const matchedTodos = todoIndex?.get(sessionId);
  if (matchedTodos) {
    for (const name of matchedTodos) {
      checks.push(entry(root, join(todoDir, name), "todo"));
    }
  }
  checks.push(
    entry(root, join(root, "file-history", sessionId), "file-history"),
    entry(root, join(root, "session-env", sessionId), "session-env"),
    entry(root, join(root, "debug", `${sessionId}.txt`), "debug"),
    entry(root, join(root, "tasks", sessionId), "tasks"),
  );
  return (await Promise.all(checks)).filter((item): item is PlannedFile => Boolean(item));
}

async function codexSharedArtifacts(root: string, sessionId: string, context?: PlanContext): Promise<PlannedFile[]> {
  if (!SAFE_SEGMENT.test(sessionId)) return [];
  const snapshotsDir = join(root, "shell_snapshots");
  const snapshotIndex = await getCodexSnapshotIndex(snapshotsDir, context);
  const checks: Promise<PlannedFile | null>[] = [
    entry(root, join(root, "tui-thread-reference-capabilities", sessionId), "codex-capabilities"),
  ];
  const matchedSnapshots = snapshotIndex?.get(sessionId);
  if (matchedSnapshots) {
    for (const name of matchedSnapshots) {
      checks.push(entry(root, join(snapshotsDir, name), "shell-snapshot"));
    }
  }
  return (await Promise.all(checks)).filter((item): item is PlannedFile => Boolean(item));
}

export function fingerprintOf(files: PlannedFile[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => a.rel.localeCompare(b.rel))) {
    hash.update(`${file.rel}\0${file.kind}\0${file.bytes}\0${Math.trunc(file.newestMs)}\n`);
  }
  return hash.digest("hex");
}

export async function planSession(session: CatalogSession, scan: ScanResult, context?: PlanContext): Promise<Plan> {
  const root = session.root.real;
  const files: PlannedFile[] = [];
  const lookup = sessionIdLookupKey(session.provider, session.sessionId);
  const siblings = (scan.bySessionId.get(lookup) ?? []).filter(
    (key) => key !== session.key && scan.sessions.get(key)?.root.id === session.root.id,
  );

  if (session.provider === "claude") {
    if (session.embedded) {
      const embeddedChecks: Promise<PlannedFile | null>[] = [entry(root, session.transcript.path, "legacy-subagent")];
      if (session.metaFile) embeddedChecks.push(entry(root, session.metaFile.path, "legacy-subagent"));
      for (const item of await Promise.all(embeddedChecks)) if (item) files.push(item);
      return { files, keptShared: [], fingerprint: fingerprintOf(files) };
    }
    const primaryChecks: Promise<PlannedFile | null>[] = [entry(root, session.transcript.path, "transcript")];
    if (session.metaFile) primaryChecks.push(entry(root, session.metaFile.path, "legacy-subagent"));
    if (session.sessionDir) primaryChecks.push(entry(root, session.sessionDir, "session-dir"));
    for (const legacy of session.legacyAgents) primaryChecks.push(entry(root, legacy.path, "legacy-subagent"));
    const [primary, shared] = await Promise.all([Promise.all(primaryChecks), claudeSharedArtifacts(root, session.sessionId, context)]);
    for (const item of primary) if (item) files.push(item);
    const keptShared = siblings.length ? shared : [];
    if (!siblings.length) files.push(...shared);
    return { files, keptShared, fingerprint: fingerprintOf(files) };
  }

  if (session.provider === "codex") {
    const [rollout, shared] = await Promise.all([
      entry(root, session.transcript.path, "rollout"),
      codexSharedArtifacts(root, session.sessionId, context),
    ]);
    if (rollout) files.push(rollout);
    const keptShared = siblings.length ? shared : [];
    if (!siblings.length) files.push(...shared);
    return { files, keptShared, fingerprint: fingerprintOf(files) };
  }

  // Antigravity
  if (SAFE_SEGMENT.test(session.sessionId)) {
    const [annotationNames, presenceNames] = context
      ? await Promise.all([listDirNames(join(root, "annotations"), context), listDirNames(join(root, "presence"), context)])
      : [undefined, undefined];
    const checks: Promise<PlannedFile | null>[] = [
      entry(root, join(root, "conversations", `${session.sessionId}.db`), "conversation-db"),
      entry(root, join(root, "conversations", `${session.sessionId}.db-wal`), "conversation-db"),
      entry(root, join(root, "conversations", `${session.sessionId}.db-shm`), "conversation-db"),
      entry(root, join(root, "brain", session.sessionId), "brain-dir"),
    ];
    const annotationName = `${session.sessionId}.pbtxt`;
    if (annotationNames === undefined || annotationNames?.has(annotationName)) {
      checks.push(entry(root, join(root, "annotations", annotationName), "annotation"));
    }
    const presenceName = `${session.sessionId}.lock`;
    if (presenceNames === undefined || presenceNames?.has(presenceName)) {
      checks.push(entry(root, join(root, "presence", presenceName), "presence"));
    }
    for (const item of await Promise.all(checks)) {
      if (item) files.push(item);
    }
  }
  return { files, keptShared: [], fingerprint: fingerprintOf(files) };
}
