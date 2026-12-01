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
}

export function createPlanContext(): PlanContext {
  return { dirNames: new Map() };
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

async function entry(root: string, absolute: string, kind: FileKind): Promise<PlannedFile | null> {
  try {
    const info = await lstat(absolute);
    // Symbolic links are never followed or moved.
    if (info.isSymbolicLink()) return null;
    const size = info.isDirectory() ? await treeSize(absolute) : { bytes: info.size, newestMs: info.mtimeMs };
    return { absolute, rel: toRelative(root, absolute), kind, bytes: size.bytes, newestMs: size.newestMs };
  } catch {
    return null;
  }
}

async function claudeSharedArtifacts(root: string, sessionId: string, context?: PlanContext): Promise<PlannedFile[]> {
  if (!SAFE_SEGMENT.test(sessionId)) return [];
  const todoNames = await listDirNames(join(root, "todos"), context);
  const checks: Promise<PlannedFile | null>[] = [];
  if (todoNames) {
    for (const name of todoNames) {
      if (name === `${sessionId}.json` || (name.startsWith(`${sessionId}-agent-`) && name.endsWith(".json"))) {
        checks.push(entry(root, join(root, "todos", name), "todo"));
      }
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
  const snapshotNames = await listDirNames(join(root, "shell_snapshots"), context);
  const checks: Promise<PlannedFile | null>[] = [
    entry(root, join(root, "tui-thread-reference-capabilities", sessionId), "codex-capabilities"),
  ];
  if (snapshotNames) {
    for (const name of snapshotNames) {
      if (name === `${sessionId}.sh` || (name.startsWith(`${sessionId}.`) && name.endsWith(".sh"))) {
        checks.push(entry(root, join(root, "shell_snapshots", name), "shell-snapshot"));
      }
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
