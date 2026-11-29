import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { BACKUP_ID, type ConfigBackupEntry, type ExtensionKind, type ExtensionReasonCode } from "../../shared/extensions-schema";
import type { ProviderId } from "../../shared/schema";
import { assertSafeConfigFile, mapConcurrent, SAFE_SEGMENT, UnsafePathError } from "../safety";

/**
 * Manages per-host configuration backups, atomic file writes, per-path serialization locks,
 * stashed global standalone skills, and stashed Claude top-level MCP entries under
 * `$PASEO_HOME/plugin-data/session-manager/`. Sensitive backup/stash files use mode 0600.
 */

const MAX_BACKUPS = 30;

export class ExtensionOpError extends Error {
  constructor(
    readonly reason: ExtensionReasonCode,
    message?: string,
  ) {
    super(message ?? reason);
    this.name = "ExtensionOpError";
  }
}

export interface BackupMeta {
  provider: ProviderId;
  kind: ExtensionKind;
  itemName: string;
  action: "enable" | "disable" | "rollback";
}

interface StoredBackupManifest extends ConfigBackupEntry {
  existed: boolean;
}

export interface JsonReadResult {
  ok: boolean;
  data: Record<string, unknown>;
  existed: boolean;
  empty: boolean;
  raw: string;
  rev: string;
  error?: string;
}

export interface StashedSkillMeta {
  provider: ProviderId;
  bucket: string;
  name: string;
  originalDir: string;
  skillsRoot: string;
  disabledAt: string;
}

export function bufferRevision(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex").slice(0, 24);
}

export async function readJsonObjectSafe(filePath: string): Promise<JsonReadResult> {
  let buf: Buffer;
  try {
    buf = await readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: true, data: {}, existed: false, empty: true, raw: "", rev: "missing" };
    }
    return { ok: false, data: {}, existed: true, empty: false, raw: "", rev: "unreadable", error: String(error) };
  }
  const rev = bufferRevision(buf);
  const raw = buf.toString("utf8");
  if (!raw.trim()) {
    // Gracefully treat 0-byte or whitespace-only config files (such as empty mcp_config.json) as {}.
    return { ok: true, data: {}, existed: true, empty: true, raw, rev };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, data: {}, existed: true, empty: false, raw, rev, error: "JSON root is not an object" };
    }
    return { ok: true, data: parsed as Record<string, unknown>, existed: true, empty: false, raw, rev };
  } catch (error) {
    return { ok: false, data: {}, existed: true, empty: false, raw, rev, error: String(error) };
  }
}

export async function fileRevision(filePath: string): Promise<string> {
  try {
    return bufferRevision(await readFile(filePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "missing";
    return "unreadable";
  }
}

export function hashStrings(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return hash.digest("hex").slice(0, 24);
}

/**
 * Atomic write via temp sibling + rename. Preserves existing file permissions when available,
 * or applies `defaultMode` (defaults to `0o600` for sensitive agent configs).
 */
export async function atomicWriteFile(filePath: string, content: string, defaultMode = 0o600): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  let mode = defaultMode;
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) throw new UnsafePathError(`Symbolic link refused: ${filePath}`);
    mode = info.mode & 0o777;
  } catch (error) {
    if (error instanceof UnsafePathError) throw error;
    // File does not exist yet; use defaultMode.
  }
  const tmp = join(dir, `.sm-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    await writeFile(tmp, content, { encoding: "utf8", mode });
    try {
      await chmod(tmp, mode);
    } catch {
      // Best-effort chmod on platforms where permissions differ.
    }
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export class ExtensionStore {
  readonly baseDir: string;
  readonly backupsDir: string;
  readonly disabledSkillsDir: string;
  readonly stashedMcpFile: string;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly now: () => number;

  constructor(paseoHomeDir: string, now: () => number = Date.now) {
    this.baseDir = join(paseoHomeDir, "plugin-data", "session-manager");
    this.backupsDir = join(this.baseDir, "config-backups");
    this.disabledSkillsDir = join(this.baseDir, "disabled-skills");
    this.stashedMcpFile = join(this.baseDir, "stashed-mcp", "claude.json");
    this.now = now;
  }

  /** Serializes concurrent writes targeting the same file path so rapid UI toggles never race. */
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const norm = resolve(key);
    const prev = this.locks.get(norm) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.locks.set(norm, tail);
    void tail.finally(() => {
      if (this.locks.get(norm) === tail) this.locks.delete(norm);
    });
    return next;
  }

  async createBackup(meta: BackupMeta, targetPath: string): Promise<string> {
    const resolved = resolve(targetPath);
    await mkdir(this.backupsDir, { recursive: true, mode: 0o700 });
    const backupId = `${String(this.now()).padStart(13, "0")}-${randomBytes(6).toString("hex")}`;
    const entryDir = join(this.backupsDir, backupId);
    await mkdir(entryDir, { recursive: true, mode: 0o700 });

    let existed = false;
    let bytes = 0;
    try {
      const content = await readFile(resolved);
      existed = true;
      bytes = content.byteLength;
      await writeFile(join(entryDir, "snapshot"), content, { mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }

    const manifest: StoredBackupManifest = {
      backupId,
      createdAt: new Date(this.now()).toISOString(),
      provider: meta.provider,
      kind: meta.kind,
      itemName: meta.itemName,
      action: meta.action,
      targetPath: resolved,
      bytes,
      existed,
    };
    await writeFile(join(entryDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await this.pruneBackups();
    return backupId;
  }

  private async pruneBackups(): Promise<void> {
    let entries: string[];
    try {
      entries = (await readdir(this.backupsDir)).filter((name) => BACKUP_ID.test(name)).sort().reverse();
    } catch {
      return;
    }
    for (const stale of entries.slice(MAX_BACKUPS)) {
      await rm(join(this.backupsDir, stale), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async listBackups(): Promise<ConfigBackupEntry[]> {
    let dirs: string[];
    try {
      dirs = (await readdir(this.backupsDir)).filter((name) => BACKUP_ID.test(name)).sort().reverse();
    } catch {
      return [];
    }
    const loaded = await mapConcurrent(dirs, 16, async (id): Promise<ConfigBackupEntry | null> => {
      try {
        const raw = JSON.parse(await readFile(join(this.backupsDir, id, "manifest.json"), "utf8")) as StoredBackupManifest;
        if (!raw || typeof raw.targetPath !== "string") return null;
        return {
          backupId: raw.backupId || id,
          createdAt: raw.createdAt,
          provider: raw.provider,
          kind: raw.kind,
          itemName: raw.itemName,
          action: raw.action,
          targetPath: raw.targetPath,
          bytes: raw.bytes,
        };
      } catch {
        return null;
      }
    });
    return loaded.filter((entry): entry is ConfigBackupEntry => entry !== null);
  }

  async rollbackBackup(backupId: string, allowedParents: readonly string[]): Promise<string> {
    if (!BACKUP_ID.test(backupId)) throw new ExtensionOpError("backup_not_found");
    const entryDir = join(this.backupsDir, backupId);
    let manifest: StoredBackupManifest;
    try {
      manifest = JSON.parse(await readFile(join(entryDir, "manifest.json"), "utf8")) as StoredBackupManifest;
    } catch {
      throw new ExtensionOpError("backup_not_found");
    }
    const targetPath = await assertSafeConfigFile(manifest.targetPath, allowedParents);
    return this.withLock(targetPath, async () => {
      // Snapshot current state before rolling back so rollback itself is reversible.
      await this.createBackup(
        {
          provider: manifest.provider,
          kind: manifest.kind,
          itemName: manifest.itemName,
          action: "rollback",
        },
        targetPath,
      );
      if (manifest.existed) {
        const snapshot = await readFile(join(entryDir, "snapshot"), "utf8");
        await atomicWriteFile(targetPath, snapshot, 0o600);
      } else {
        await rm(targetPath, { force: true });
      }
      return targetPath;
    });
  }

  /** Reads stashed top-level Claude MCP server entries (stored in 0600 file, never sent raw to client). */
  async readStashedClaudeMcps(): Promise<Record<string, Record<string, unknown>>> {
    const res = await readJsonObjectSafe(this.stashedMcpFile);
    if (!res.ok) return {};
    const servers = res.data.mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return {};
    const out: Record<string, Record<string, unknown>> = {};
    for (const [k, v] of Object.entries(servers as Record<string, unknown>)) {
      if (v && typeof v === "object" && !Array.isArray(v)) out[k] = v as Record<string, unknown>;
    }
    return out;
  }

  async writeStashedClaudeMcps(servers: Record<string, Record<string, unknown>>): Promise<void> {
    await mkdir(dirname(this.stashedMcpFile), { recursive: true, mode: 0o700 });
    await atomicWriteFile(this.stashedMcpFile, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`, 0o600);
  }

  stashDirFor(provider: ProviderId, bucket: string, name: string): string {
    if (!SAFE_SEGMENT.test(bucket) || !SAFE_SEGMENT.test(name)) {
      throw new UnsafePathError(`Invalid stash segment: ${bucket}/${name}`);
    }
    return join(this.disabledSkillsDir, provider, bucket, name);
  }

  async listStashedSkills(provider: ProviderId, bucket: string): Promise<Array<{ dir: string; meta: StashedSkillMeta }>> {
    const root = join(this.disabledSkillsDir, provider, bucket);
    let entries: string[];
    try {
      entries = (await readdir(root)).filter((name) => SAFE_SEGMENT.test(name));
    } catch {
      return [];
    }
    const loaded = await mapConcurrent(entries, 16, async (name): Promise<{ dir: string; meta: StashedSkillMeta } | null> => {
      const container = join(root, name);
      try {
        const [rawText, info] = await Promise.all([
          readFile(join(container, "meta.json"), "utf8"),
          stat(join(container, "skill")),
        ]);
        const raw = JSON.parse(rawText) as StashedSkillMeta;
        if (info.isDirectory() && raw.name) return { dir: join(container, "skill"), meta: raw };
        return null;
      } catch {
        return null;
      }
    });
    return loaded.filter((item): item is { dir: string; meta: StashedSkillMeta } => item !== null);
  }

  async stashSkill(provider: ProviderId, bucket: string, name: string, sourceDir: string, skillsRoot: string): Promise<void> {
    const container = this.stashDirFor(provider, bucket, name);
    const destSkillDir = join(container, "skill");
    try {
      await lstat(destSkillDir);
      throw new ExtensionOpError("conflict", `Skill stash already exists for ${name}`);
    } catch (error) {
      if (error instanceof ExtensionOpError) throw error;
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    await mkdir(container, { recursive: true, mode: 0o700 });
    await rename(sourceDir, destSkillDir);
    const meta: StashedSkillMeta = {
      provider,
      bucket,
      name,
      originalDir: sourceDir,
      skillsRoot,
      disabledAt: new Date(this.now()).toISOString(),
    };
    await writeFile(join(container, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  }

  async unstashSkill(provider: ProviderId, bucket: string, name: string, targetDir: string): Promise<void> {
    const container = this.stashDirFor(provider, bucket, name);
    const stashedDir = join(container, "skill");
    try {
      const info = await lstat(stashedDir);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new ExtensionOpError("not_found");
    } catch (error) {
      if (error instanceof ExtensionOpError) throw error;
      throw new ExtensionOpError("not_found");
    }
    try {
      await lstat(targetDir);
      throw new ExtensionOpError("conflict", `Skill already exists at ${targetDir}`);
    } catch (error) {
      if (error instanceof ExtensionOpError) throw error;
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    await mkdir(dirname(targetDir), { recursive: true });
    await rename(stashedDir, targetDir);
    await rm(container, { recursive: true, force: true }).catch(() => undefined);
  }
}
