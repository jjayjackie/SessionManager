import { randomBytes } from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Keeps provider-native session indexes synchronized with deletes and restores:
 * - Claude Code:  `projects/<dir>/sessions-index.json` (`{ entries: [{ sessionId, ... }] }`)
 * - Codex:        `<root>/session_index.jsonl` (JSONL with `{ id, ... }`)
 * - Antigravity:  `<root>/cache/conversation_metadata.json` (`{ conversations: { [id]: ... } }`)
 *                 and `<root>/cache/last_conversations.json` (`{ [cwd]: id }`)
 *
 * Unknown fields are preserved. Malformed files are left untouched.
 */

export const SESSIONS_INDEX = "sessions-index.json";
export const CODEX_SESSION_INDEX = "session_index.jsonl";

export type IndexStatus = "absent" | "unchanged" | "updated" | "invalid";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readJsonFile(path: string): Promise<{ data: Record<string, unknown> } | "absent" | "invalid"> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) return "invalid";
  } catch {
    return "absent";
  }
  try {
    const data: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isRecord(data)) return "invalid";
    return { data };
  } catch {
    return "invalid";
  }
}

async function writeAtomically(path: string, content: string): Promise<void> {
  const temporary = `${path}.sm-${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", flag: "wx" });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Claude Code: projects/<dir>/sessions-index.json
// ---------------------------------------------------------------------------

async function readClaudeIndex(projectPath: string): Promise<{ data: Record<string, unknown>; entries: unknown[] } | "absent" | "invalid"> {
  const result = await readJsonFile(join(projectPath, SESSIONS_INDEX));
  if (result === "absent" || result === "invalid") return result;
  if (!Array.isArray(result.data.entries)) return "invalid";
  return { data: result.data, entries: result.data.entries };
}

function entrySessionId(entry: unknown): string {
  return isRecord(entry) && typeof entry.sessionId === "string" ? entry.sessionId : "";
}

export async function removeFromIndex(projectPath: string, sessionId: string): Promise<{ status: IndexStatus; removed: unknown[] }> {
  const index = await readClaudeIndex(projectPath);
  if (index === "absent" || index === "invalid") return { status: index, removed: [] };
  const removed = index.entries.filter((entry) => entrySessionId(entry) === sessionId);
  if (!removed.length) return { status: "unchanged", removed };
  const kept = index.entries.filter((entry) => entrySessionId(entry) !== sessionId);
  await writeAtomically(join(projectPath, SESSIONS_INDEX), `${JSON.stringify({ ...index.data, entries: kept }, null, 2)}\n`);
  return { status: "updated", removed };
}

export async function restoreToIndex(projectPath: string, sessionId: string, entries: unknown[]): Promise<IndexStatus> {
  if (!entries.length) return "unchanged";
  const index = await readClaudeIndex(projectPath);
  if (index === "invalid") return "invalid";
  // A missing index is rebuilt by Claude Code from the transcripts; do not create one.
  if (index === "absent") return "absent";
  if (index.entries.some((entry) => entrySessionId(entry) === sessionId)) return "unchanged";
  const restored = entries.filter((entry) => entrySessionId(entry) === sessionId);
  if (!restored.length) return "unchanged";
  await writeAtomically(join(projectPath, SESSIONS_INDEX), `${JSON.stringify({ ...index.data, entries: [...index.entries, ...restored] }, null, 2)}\n`);
  return "updated";
}

// ---------------------------------------------------------------------------
// Codex: <root>/session_index.jsonl
// ---------------------------------------------------------------------------

export async function removeFromCodexIndex(rootPath: string, sessionId: string): Promise<{ status: IndexStatus; removed: unknown[] }> {
  const path = join(rootPath, CODEX_SESSION_INDEX);
  let raw: string;
  try {
    const info = await lstat(path);
    if (!info.isFile()) return { status: "invalid", removed: [] };
    raw = await readFile(path, "utf8");
  } catch {
    return { status: "absent", removed: [] };
  }
  const kept: string[] = [];
  const removed: unknown[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed) && parsed.id === sessionId) {
        removed.push(parsed);
        continue;
      }
      kept.push(line);
    } catch {
      kept.push(line);
    }
  }
  if (!removed.length) return { status: "unchanged", removed };
  await writeAtomically(path, kept.length ? `${kept.join("\n")}\n` : "");
  return { status: "updated", removed };
}

export async function restoreToCodexIndex(rootPath: string, sessionId: string, entries: unknown[]): Promise<IndexStatus> {
  if (!entries.length) return "unchanged";
  const path = join(rootPath, CODEX_SESSION_INDEX);
  let raw: string;
  try {
    const info = await lstat(path);
    if (!info.isFile()) return "invalid";
    raw = await readFile(path, "utf8");
  } catch {
    return "absent";
  }
  const existingLines = raw.split("\n").filter((line) => line.trim());
  for (const line of existingLines) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed) && parsed.id === sessionId) return "unchanged";
    } catch {
      // ignore
    }
  }
  const toAdd = entries.filter((entry) => isRecord(entry) && entry.id === sessionId).map((entry) => JSON.stringify(entry));
  if (!toAdd.length) return "unchanged";
  await writeAtomically(path, `${[...existingLines, ...toAdd].join("\n")}\n`);
  return "updated";
}

// ---------------------------------------------------------------------------
// Antigravity: <root>/cache/conversation_metadata.json + last_conversations.json
// ---------------------------------------------------------------------------

interface AntigravityIndexEntry {
  kind: "antigravity-meta" | "antigravity-last";
  sessionId: string;
  value?: unknown;
  workspaces?: string[];
}

export async function removeFromAntigravityIndex(rootPath: string, sessionId: string): Promise<{ status: IndexStatus; removed: unknown[] }> {
  const removed: AntigravityIndexEntry[] = [];
  let updated = false;

  const metaPath = join(rootPath, "cache", "conversation_metadata.json");
  const meta = await readJsonFile(metaPath);
  if (meta !== "absent" && meta !== "invalid" && isRecord(meta.data.conversations)) {
    const conversations = { ...meta.data.conversations };
    if (Object.prototype.hasOwnProperty.call(conversations, sessionId)) {
      removed.push({ kind: "antigravity-meta", sessionId, value: conversations[sessionId] });
      delete conversations[sessionId];
      await writeAtomically(metaPath, `${JSON.stringify({ ...meta.data, conversations }, null, 2)}\n`);
      updated = true;
    }
  }

  const lastPath = join(rootPath, "cache", "last_conversations.json");
  const last = await readJsonFile(lastPath);
  if (last !== "absent" && last !== "invalid") {
    const next = { ...last.data };
    const workspaces: string[] = [];
    for (const [ws, id] of Object.entries(next)) {
      if (id === sessionId) {
        workspaces.push(ws);
        delete next[ws];
      }
    }
    if (workspaces.length) {
      removed.push({ kind: "antigravity-last", sessionId, workspaces });
      await writeAtomically(lastPath, `${JSON.stringify(next, null, 2)}\n`);
      updated = true;
    }
  }

  return { status: updated ? "updated" : "unchanged", removed };
}

export async function restoreToAntigravityIndex(rootPath: string, sessionId: string, entries: unknown[]): Promise<IndexStatus> {
  if (!entries.length) return "unchanged";
  let updated = false;
  for (const rawEntry of entries) {
    if (!isRecord(rawEntry) || rawEntry.sessionId !== sessionId) continue;
    if (rawEntry.kind === "antigravity-meta" && rawEntry.value !== undefined) {
      const metaPath = join(rootPath, "cache", "conversation_metadata.json");
      const meta = await readJsonFile(metaPath);
      if (meta !== "absent" && meta !== "invalid" && isRecord(meta.data.conversations)) {
        if (!Object.prototype.hasOwnProperty.call(meta.data.conversations, sessionId)) {
          const conversations = { ...meta.data.conversations, [sessionId]: rawEntry.value };
          await writeAtomically(metaPath, `${JSON.stringify({ ...meta.data, conversations }, null, 2)}\n`);
          updated = true;
        }
      }
    } else if (rawEntry.kind === "antigravity-last" && Array.isArray(rawEntry.workspaces)) {
      const lastPath = join(rootPath, "cache", "last_conversations.json");
      const last = await readJsonFile(lastPath);
      if (last !== "absent" && last !== "invalid") {
        const next = { ...last.data };
        let changed = false;
        for (const ws of rawEntry.workspaces) {
          if (typeof ws === "string" && !Object.prototype.hasOwnProperty.call(next, ws)) {
            next[ws] = sessionId;
            changed = true;
          }
        }
        if (changed) {
          await writeAtomically(lastPath, `${JSON.stringify(next, null, 2)}\n`);
          updated = true;
        }
      }
    }
  }
  return updated ? "updated" : "unchanged";
}

// ---------------------------------------------------------------------------
// Batched Index Session (O(N) single-read / single-flush across bulk ops)
// ---------------------------------------------------------------------------

type ClaudeBatchState =
  | { status: "loaded"; path: string; data: Record<string, unknown>; entries: unknown[]; dirty: boolean }
  | { status: "absent" | "invalid" };

type CodexBatchState =
  | { status: "loaded"; path: string; lines: { id: string | null; raw: string }[]; dirty: boolean }
  | { status: "absent" | "invalid" };

type AgyMetaBatchState =
  | { status: "loaded"; path: string; data: Record<string, unknown>; conversations: Record<string, unknown>; dirty: boolean }
  | { status: "absent" | "invalid" };

type AgyLastBatchState =
  | { status: "loaded"; path: string; data: Record<string, unknown>; dirty: boolean }
  | { status: "absent" | "invalid" };

/**
 * Loads each touched provider index file at most once per bulk operation, applies in-memory
 * mutations synchronously under concurrency, and flushes each modified file atomically once.
 */
export class BatchIndexSession {
  private readonly claude = new Map<string, Promise<ClaudeBatchState>>();
  private readonly codex = new Map<string, Promise<CodexBatchState>>();
  private readonly agyMeta = new Map<string, Promise<AgyMetaBatchState>>();
  private readonly agyLast = new Map<string, Promise<AgyLastBatchState>>();

  private loadClaude(projectPath: string): Promise<ClaudeBatchState> {
    const path = join(projectPath, SESSIONS_INDEX);
    const cached = this.claude.get(path);
    if (cached) return cached;
    const promise = (async (): Promise<ClaudeBatchState> => {
      const index = await readClaudeIndex(projectPath);
      if (index === "absent" || index === "invalid") return { status: index };
      return { status: "loaded", path, data: index.data, entries: [...index.entries], dirty: false };
    })();
    this.claude.set(path, promise);
    return promise;
  }

  private loadCodex(rootPath: string): Promise<CodexBatchState> {
    const path = join(rootPath, CODEX_SESSION_INDEX);
    const cached = this.codex.get(path);
    if (cached) return cached;
    const promise = (async (): Promise<CodexBatchState> => {
      let raw: string;
      try {
        const info = await lstat(path);
        if (!info.isFile()) return { status: "invalid" };
        raw = await readFile(path, "utf8");
      } catch {
        return { status: "absent" };
      }
      const lines: { id: string | null; raw: string }[] = [];
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        let id: string | null = null;
        try {
          const parsed: unknown = JSON.parse(line);
          if (isRecord(parsed) && typeof parsed.id === "string") id = parsed.id;
        } catch {
          // Preserve unparseable lines untouched.
        }
        lines.push({ id, raw: line });
      }
      return { status: "loaded", path, lines, dirty: false };
    })();
    this.codex.set(path, promise);
    return promise;
  }

  private loadAgyMeta(rootPath: string): Promise<AgyMetaBatchState> {
    const path = join(rootPath, "cache", "conversation_metadata.json");
    const cached = this.agyMeta.get(path);
    if (cached) return cached;
    const promise = (async (): Promise<AgyMetaBatchState> => {
      const meta = await readJsonFile(path);
      if (meta === "absent" || meta === "invalid") return { status: meta };
      if (!isRecord(meta.data.conversations)) return { status: "invalid" };
      return {
        status: "loaded",
        path,
        data: meta.data,
        conversations: { ...meta.data.conversations },
        dirty: false,
      };
    })();
    this.agyMeta.set(path, promise);
    return promise;
  }

  private loadAgyLast(rootPath: string): Promise<AgyLastBatchState> {
    const path = join(rootPath, "cache", "last_conversations.json");
    const cached = this.agyLast.get(path);
    if (cached) return cached;
    const promise = (async (): Promise<AgyLastBatchState> => {
      const last = await readJsonFile(path);
      if (last === "absent" || last === "invalid") return { status: last };
      return { status: "loaded", path, data: { ...last.data }, dirty: false };
    })();
    this.agyLast.set(path, promise);
    return promise;
  }

  async removeClaude(projectPath: string, sessionId: string): Promise<{ status: IndexStatus; removed: unknown[] }> {
    const state = await this.loadClaude(projectPath);
    if (state.status !== "loaded") return { status: state.status, removed: [] };
    const removed = state.entries.filter((entry) => entrySessionId(entry) === sessionId);
    if (!removed.length) return { status: "unchanged", removed };
    state.entries = state.entries.filter((entry) => entrySessionId(entry) !== sessionId);
    state.dirty = true;
    return { status: "updated", removed };
  }

  async restoreClaude(projectPath: string, sessionId: string, entries: unknown[]): Promise<IndexStatus> {
    if (!entries.length) return "unchanged";
    const state = await this.loadClaude(projectPath);
    if (state.status !== "loaded") return state.status;
    if (state.entries.some((entry) => entrySessionId(entry) === sessionId)) return "unchanged";
    const restored = entries.filter((entry) => entrySessionId(entry) === sessionId);
    if (!restored.length) return "unchanged";
    state.entries.push(...restored);
    state.dirty = true;
    return "updated";
  }

  async removeCodex(rootPath: string, sessionId: string): Promise<{ status: IndexStatus; removed: unknown[] }> {
    const state = await this.loadCodex(rootPath);
    if (state.status !== "loaded") return { status: state.status, removed: [] };
    const kept: { id: string | null; raw: string }[] = [];
    const removed: unknown[] = [];
    for (const item of state.lines) {
      if (item.id === sessionId) {
        try {
          removed.push(JSON.parse(item.raw));
        } catch {
          // ignore
        }
        continue;
      }
      kept.push(item);
    }
    if (!removed.length) return { status: "unchanged", removed };
    state.lines = kept;
    state.dirty = true;
    return { status: "updated", removed };
  }

  async restoreCodex(rootPath: string, sessionId: string, entries: unknown[]): Promise<IndexStatus> {
    if (!entries.length) return "unchanged";
    const state = await this.loadCodex(rootPath);
    if (state.status !== "loaded") return state.status;
    if (state.lines.some((item) => item.id === sessionId)) return "unchanged";
    const toAdd = entries.filter((entry) => isRecord(entry) && entry.id === sessionId);
    if (!toAdd.length) return "unchanged";
    for (const entry of toAdd) state.lines.push({ id: sessionId, raw: JSON.stringify(entry) });
    state.dirty = true;
    return "updated";
  }

  async removeAntigravity(rootPath: string, sessionId: string): Promise<{ status: IndexStatus; removed: unknown[] }> {
    const [meta, last] = await Promise.all([this.loadAgyMeta(rootPath), this.loadAgyLast(rootPath)]);
    const removed: AntigravityIndexEntry[] = [];
    let updated = false;

    if (meta.status === "loaded" && Object.prototype.hasOwnProperty.call(meta.conversations, sessionId)) {
      removed.push({ kind: "antigravity-meta", sessionId, value: meta.conversations[sessionId] });
      delete meta.conversations[sessionId];
      meta.dirty = true;
      updated = true;
    }

    if (last.status === "loaded") {
      const workspaces: string[] = [];
      for (const [ws, id] of Object.entries(last.data)) {
        if (id === sessionId) {
          workspaces.push(ws);
          delete last.data[ws];
        }
      }
      if (workspaces.length) {
        removed.push({ kind: "antigravity-last", sessionId, workspaces });
        last.dirty = true;
        updated = true;
      }
    }

    return { status: updated ? "updated" : "unchanged", removed };
  }

  async restoreAntigravity(rootPath: string, sessionId: string, entries: unknown[]): Promise<IndexStatus> {
    if (!entries.length) return "unchanged";
    let updated = false;
    for (const rawEntry of entries) {
      if (!isRecord(rawEntry) || rawEntry.sessionId !== sessionId) continue;
      if (rawEntry.kind === "antigravity-meta" && rawEntry.value !== undefined) {
        const meta = await this.loadAgyMeta(rootPath);
        if (meta.status === "loaded" && !Object.prototype.hasOwnProperty.call(meta.conversations, sessionId)) {
          meta.conversations[sessionId] = rawEntry.value;
          meta.dirty = true;
          updated = true;
        }
      } else if (rawEntry.kind === "antigravity-last" && Array.isArray(rawEntry.workspaces)) {
        const last = await this.loadAgyLast(rootPath);
        if (last.status === "loaded") {
          for (const ws of rawEntry.workspaces) {
            if (typeof ws === "string" && !Object.prototype.hasOwnProperty.call(last.data, ws)) {
              last.data[ws] = sessionId;
              last.dirty = true;
              updated = true;
            }
          }
        }
      }
    }
    return updated ? "updated" : "unchanged";
  }

  async flush(): Promise<void> {
    const writes: Promise<void>[] = [];
    for (const promise of this.claude.values()) {
      const state = await promise;
      if (state.status === "loaded" && state.dirty) {
        writes.push(
          writeAtomically(state.path, `${JSON.stringify({ ...state.data, entries: state.entries }, null, 2)}\n`).then(() => {
            state.dirty = false;
          }),
        );
      }
    }
    for (const promise of this.codex.values()) {
      const state = await promise;
      if (state.status === "loaded" && state.dirty) {
        writes.push(
          writeAtomically(state.path, state.lines.length ? `${state.lines.map((line) => line.raw).join("\n")}\n` : "").then(() => {
            state.dirty = false;
          }),
        );
      }
    }
    for (const promise of this.agyMeta.values()) {
      const state = await promise;
      if (state.status === "loaded" && state.dirty) {
        writes.push(
          writeAtomically(state.path, `${JSON.stringify({ ...state.data, conversations: state.conversations }, null, 2)}\n`).then(() => {
            state.dirty = false;
          }),
        );
      }
    }
    for (const promise of this.agyLast.values()) {
      const state = await promise;
      if (state.status === "loaded" && state.dirty) {
        writes.push(
          writeAtomically(state.path, `${JSON.stringify(state.data, null, 2)}\n`).then(() => {
            state.dirty = false;
          }),
        );
      }
    }
    if (writes.length) await Promise.allSettled(writes);
  }
}
