import { randomBytes } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { FileKindSchema, ProviderSchema, TRASH_ID, type ProviderId, type ReasonCode, type TrashEntry } from "../shared/schema";
import type { PlannedFile } from "./artifacts";
import type { AgentRoot } from "./roots";
import { assertContained, assertRestorable, mapConcurrent, resolveRelative, treeSize, UnsafePathError } from "./safety";
import { restoreToAntigravityIndex, restoreToCodexIndex, restoreToIndex, type BatchIndexSession } from "./sessions-index";

/**
 * Recoverable deletion across Claude Code, Codex, and Antigravity. Each deleted session becomes
 * `<trash>/<trash id>/` holding `manifest.json` and `payload/<n>` for every moved file or
 * directory. The manifest records each item's path relative to its provider directory; restore
 * re-validates those paths against the provider's allowlist, so an edited manifest cannot write
 * outside a configured agent directory.
 */

const SAFE_SCOPE = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/-]{1,255}$/;

const ManifestSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  provider: ProviderSchema.default("claude"),
  trashId: z.string().regex(TRASH_ID),
  status: z.enum(["pending", "complete"]),
  key: z.string(),
  sessionId: z.string(),
  title: z.string(),
  cwd: z.string(),
  rootPath: z.string(),
  projectDir: z.string().regex(SAFE_SCOPE),
  deletedAt: z.string(),
  items: z.array(z.object({ rel: z.string(), kind: FileKindSchema, bytes: z.number(), stored: z.string().regex(/^\d{1,6}$/) })),
  indexEntries: z.array(z.unknown()),
});
export type Manifest = z.infer<typeof ManifestSchema>;

export class OperationError extends Error {
  constructor(readonly reason: ReasonCode, message?: string) {
    super(message ?? reason);
    this.name = "OperationError";
  }
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "";
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

/** Rename, falling back to copy-and-remove across filesystems. Never overwrites. */
export async function movePath(source: string, target: string): Promise<void> {
  if (await exists(target)) throw new OperationError("conflict", `Target exists: ${target}`);
  try {
    await rename(source, target);
  } catch (error) {
    if (errorCode(error) !== "EXDEV") throw error;
    await cp(source, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
    await rm(source, { recursive: true, force: true });
  }
}

export interface TrashMeta {
  key: string;
  provider: ProviderId;
  sessionId: string;
  title: string;
  cwd: string;
  root: AgentRoot;
  projectDir: string;
}

export interface RestoreOptions {
  indexBatch?: BatchIndexSession;
  realpathCache?: Map<string, Promise<string>>;
}

export class Trash {
  private dirReady = false;
  private readonly entryCache = new Map<string, { entry: TrashEntry; mtimeMs: number; size: number }>();

  constructor(readonly dir: string, private readonly now: () => number = Date.now) {}

  private async ensureDir(): Promise<void> {
    if (this.dirReady) return;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    this.dirReady = true;
  }

  private manifestToEntry(name: string, manifest: Manifest): TrashEntry {
    return {
      trashId: name,
      provider: manifest.provider,
      sessionId: manifest.sessionId,
      title: manifest.title,
      cwd: manifest.cwd,
      rootPath: manifest.rootPath,
      projectDirectory: manifest.projectDir,
      deletedAt: manifest.deletedAt,
      bytes: manifest.items.reduce((sum, item) => sum + item.bytes, 0),
      files: manifest.items.length,
      status: manifest.status === "complete" ? "complete" : "incomplete",
    };
  }

  private entryDir(trashId: string): string {
    if (!TRASH_ID.test(trashId)) throw new OperationError("not_found");
    return join(this.dir, trashId);
  }

  private async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
    await writeFile(join(this.entryDir(trashId), "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  }

  async readManifest(trashId: string): Promise<Manifest> {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(this.entryDir(trashId), "manifest.json"), "utf8"));
    } catch (error) {
      if (errorCode(error) === "ENOENT" && !(await exists(this.entryDir(trashId)))) throw new OperationError("not_found");
      throw new OperationError("manifest_invalid");
    }
    const parsed = ManifestSchema.safeParse(raw);
    if (!parsed.success || parsed.data.trashId !== trashId) throw new OperationError("manifest_invalid");
    return parsed.data;
  }

  /**
   * Moves `files` into a new trash entry. Every path is checked against the provider allowlist
   * before anything moves; a failure part-way moves the already-moved items back. `afterMove` runs
   * once all items are in the trash and returns index entries to keep for a later restore.
   */
  async moveIn(
    meta: TrashMeta,
    files: PlannedFile[],
    afterMove: () => Promise<unknown[]>,
    realpathCache?: Map<string, Promise<string>>,
  ): Promise<string> {
    for (const file of files) await assertContained(meta.root.real, file.absolute, meta.provider, realpathCache);
    const trashId = `${this.now()}-${randomBytes(6).toString("hex")}`;
    const entryDir = this.entryDir(trashId);
    await this.ensureDir();
    await mkdir(join(entryDir, "payload"), { recursive: true, mode: 0o700 });
    const manifest: Manifest = {
      version: 2,
      provider: meta.provider,
      trashId,
      status: "pending",
      key: meta.key,
      sessionId: meta.sessionId,
      title: meta.title,
      cwd: meta.cwd,
      rootPath: meta.root.real,
      projectDir: meta.projectDir,
      deletedAt: new Date(this.now()).toISOString(),
      items: files.map((file, index) => ({ rel: file.rel, kind: file.kind, bytes: file.bytes, stored: String(index) })),
      indexEntries: [],
    };
    await this.writeManifest(trashId, manifest);
    const moved: { from: string; to: string }[] = [];
    try {
      for (const [index, file] of files.entries()) {
        const to = join(entryDir, "payload", String(index));
        await movePath(file.absolute, to);
        moved.push({ from: file.absolute, to });
      }
    } catch (error) {
      for (const item of moved.reverse()) {
        try {
          await movePath(item.to, item.from);
        } catch {
          // Leave the entry in place so nothing is lost; it lists as incomplete and can be restored.
          throw error;
        }
      }
      await rm(entryDir, { recursive: true, force: true });
      throw error;
    }
    let indexEntries: unknown[] = [];
    try {
      indexEntries = await afterMove();
    } catch {
      // The session files are already safely in trash; agents rebuild stale indexes on their own.
    }
    const finalManifest: Manifest = { ...manifest, status: "complete", indexEntries };
    await this.writeManifest(trashId, finalManifest);
    try {
      const stat = await lstat(join(entryDir, "manifest.json"));
      if (stat.isFile()) {
        this.entryCache.set(trashId, { entry: this.manifestToEntry(trashId, finalManifest), mtimeMs: stat.mtimeMs, size: stat.size });
      }
    } catch {
      // Cache population is best-effort.
    }
    return trashId;
  }

  async list(): Promise<{ entries: TrashEntry[]; bytes: number }> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      this.entryCache.clear();
      return { entries: [], bytes: 0 };
    }
    const validNames = names.filter((name) => TRASH_ID.test(name));
    const validSet = new Set(validNames);
    for (const cachedId of this.entryCache.keys()) {
      if (!validSet.has(cachedId)) this.entryCache.delete(cachedId);
    }
    const loaded = await mapConcurrent(validNames, 32, async (name): Promise<TrashEntry | null> => {
      const manifestPath = join(this.dir, name, "manifest.json");
      const cached = this.entryCache.get(name);
      if (cached) {
        try {
          const stat = await lstat(manifestPath);
          if (stat.isFile() && stat.mtimeMs === cached.mtimeMs && stat.size === cached.size) {
            return cached.entry;
          }
        } catch {
          // Fall through to full read/invalid detection.
        }
        this.entryCache.delete(name);
      }
      try {
        const manifest = await this.readManifest(name);
        const entry = this.manifestToEntry(name, manifest);
        if (manifest.status === "complete") {
          try {
            const stat = await lstat(manifestPath);
            if (stat.isFile()) this.entryCache.set(name, { entry, mtimeMs: stat.mtimeMs, size: stat.size });
          } catch {
            // Cache population is best-effort.
          }
        }
        return entry;
      } catch {
        this.entryCache.delete(name);
        let bytes = 0;
        try {
          bytes = (await treeSize(join(this.dir, name))).bytes;
        } catch {
          // Vanished while listing.
          return null;
        }
        const deletedAt = new Date(Number(name.slice(0, 13))).toISOString();
        return {
          trashId: name,
          provider: "claude",
          sessionId: "",
          title: "",
          cwd: "",
          rootPath: "",
          projectDirectory: "",
          deletedAt,
          bytes,
          files: 0,
          status: "invalid",
        };
      }
    });
    const entries = loaded.filter((entry): entry is TrashEntry => entry !== null);
    entries.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
    return { entries, bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0) };
  }

  /** Restores every item of an entry, or nothing when any target already exists. */
  async restore(trashId: string, roots: AgentRoot[], options: RestoreOptions = {}): Promise<Manifest> {
    let manifest: Manifest;
    try {
      manifest = await this.readManifest(trashId);
    } catch (error) {
      this.entryCache.delete(trashId);
      throw error;
    }
    const root = roots.find((candidate) => candidate.provider === manifest.provider && candidate.real === manifest.rootPath);
    if (!root) throw new OperationError("root_unavailable");
    const entryDir = this.entryDir(trashId);
    const plan: { from: string; to: string }[] = [];
    for (const item of manifest.items) {
      let target: string;
      try {
        target = resolveRelative(root.real, item.rel);
        await assertRestorable(root.real, target, manifest.provider, options.realpathCache);
      } catch {
        throw new OperationError("unsafe_path");
      }
      const from = join(entryDir, "payload", item.stored);
      if (!(await exists(from))) continue; // An incomplete entry holds only what was moved.
      if (await exists(target)) throw new OperationError("conflict");
      plan.push({ from, to: target });
    }
    const moved: { from: string; to: string }[] = [];
    try {
      for (const item of plan) {
        await assertRestorable(root.real, item.to, manifest.provider, options.realpathCache);
        await mkdir(dirname(item.to), { recursive: true });
        await movePath(item.from, item.to);
        moved.push(item);
      }
    } catch (error) {
      for (const item of moved.reverse()) {
        try {
          await movePath(item.to, item.from);
        } catch {
          break;
        }
      }
      if (error instanceof OperationError) throw error;
      throw new OperationError(error instanceof UnsafePathError ? "unsafe_path" : "io_error", String(error));
    }
    try {
      const batch = options.indexBatch;
      if (manifest.provider === "claude") {
        const projectPath = join(root.real, "projects", manifest.projectDir);
        if (batch) await batch.restoreClaude(projectPath, manifest.sessionId, manifest.indexEntries);
        else await restoreToIndex(projectPath, manifest.sessionId, manifest.indexEntries);
      } else if (manifest.provider === "codex") {
        if (batch) await batch.restoreCodex(root.real, manifest.sessionId, manifest.indexEntries);
        else await restoreToCodexIndex(root.real, manifest.sessionId, manifest.indexEntries);
      } else {
        if (batch) await batch.restoreAntigravity(root.real, manifest.sessionId, manifest.indexEntries);
        else await restoreToAntigravityIndex(root.real, manifest.sessionId, manifest.indexEntries);
      }
    } catch {
      // Native tools rebuild stale indexes from session files when needed.
    }
    await rm(entryDir, { recursive: true, force: true });
    this.entryCache.delete(trashId);
    return manifest;
  }

  async purge(trashId: string): Promise<void> {
    const entryDir = this.entryDir(trashId);
    if (!(await exists(entryDir))) {
      this.entryCache.delete(trashId);
      throw new OperationError("not_found");
    }
    await rm(entryDir, { recursive: true, force: true });
    this.entryCache.delete(trashId);
  }

  async ids(): Promise<string[]> {
    try {
      return (await readdir(this.dir)).filter((name) => TRASH_ID.test(name));
    } catch {
      return [];
    }
  }
}
