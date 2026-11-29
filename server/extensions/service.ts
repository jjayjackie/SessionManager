import { stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type {
  ExtensionItem,
  ExtensionListOutput,
  ExtensionListQuery,
  ExtensionReasonCode,
  ExtensionWarning,
  ListBackupsOutput,
  RollbackBackupOutput,
  ToggleExtensionInput,
  ToggleExtensionOutput,
} from "../../shared/extensions-schema";
import { resolveConfigPaths, type ConfigPaths, type RootOptions } from "../roots";
import { UnsafePathError } from "../safety";
import { scanAntigravityExtensions } from "./antigravity";
import { ExtensionOpError, ExtensionStore } from "./backup";
import { scanClaudeExtensions, type ManagedExtension } from "./claude";
import { scanCodexExtensions } from "./codex";

export interface ExtensionManagerOptions {
  paths?: ConfigPaths;
  rootOptions?: RootOptions;
  projectPaths?: () => string[];
  now?: () => number;
}

function reasonOf(error: unknown): ExtensionReasonCode {
  if (error instanceof ExtensionOpError) return error.reason;
  if (error instanceof UnsafePathError) return "unsafe_path";
  return "io_error";
}

async function normalizeProjectPath(raw: string | null | undefined): Promise<string | null> {
  if (!raw || !raw.trim() || raw.includes("\0")) return null;
  const resolved = resolve(raw.trim());
  if (!isAbsolute(resolved)) return null;
  try {
    const info = await stat(resolved);
    return info.isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function matchesSearch(item: ExtensionItem, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const haystack = [
    item.name,
    item.displayName,
    item.provider,
    item.kind,
    item.scope,
    item.meta.description,
    item.meta.marketplace,
    item.meta.author,
    item.meta.command,
    item.meta.endpoint,
    item.meta.managedByPluginName ?? "",
    item.configPath,
  ]
    .join("\n")
    .toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

function compareItems(a: ExtensionItem, b: ExtensionItem): number {
  const kindOrder = { plugin: 0, mcp: 1, skill: 2 };
  const ka = kindOrder[a.kind];
  const kb = kindOrder[b.kind];
  if (ka !== kb) return ka - kb;
  if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
  return a.displayName.localeCompare(b.displayName) || a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id);
}

/**
 * Coordinates discovery, toggling, backup, and rollback of native Claude Code, Codex, and
 * Antigravity Skills, MCP servers, and Plugins on the local host daemon. Never reads or
 * modifies Paseo's own plugins or agent credentials.
 */
export class ExtensionManager {
  private readonly paths: ConfigPaths;
  private readonly store: ExtensionStore;
  private readonly projectPathsSource: () => string[];
  private readonly seenProjects = new Set<string>();
  private readonly now: () => number;

  constructor(options: ExtensionManagerOptions = {}) {
    this.paths = options.paths ?? resolveConfigPaths(options.rootOptions);
    this.now = options.now ?? Date.now;
    this.store = new ExtensionStore(this.paths.paseoHome, this.now);
    this.projectPathsSource = options.projectPaths ?? (() => []);
  }

  get backupsDir(): string {
    return this.store.backupsDir;
  }

  private async scanAll(projectPath: string | null): Promise<{
    entries: ManagedExtension[];
    warnings: ExtensionWarning[];
    allowedParents: string[];
  }> {
    const [claude, codex, antigravity] = await Promise.all([
      scanClaudeExtensions(this.paths, this.store, projectPath),
      scanCodexExtensions(this.paths, this.store, projectPath),
      scanAntigravityExtensions(this.paths, this.store, projectPath),
    ]);
    return {
      entries: [...claude.entries, ...codex.entries, ...antigravity.entries],
      warnings: [...claude.warnings, ...codex.warnings, ...antigravity.warnings],
      allowedParents: [...claude.allowedParents, ...codex.allowedParents, ...antigravity.allowedParents],
    };
  }

  async list(query: ExtensionListQuery): Promise<ExtensionListOutput> {
    const projectPath = await normalizeProjectPath(query.projectPath);
    if (projectPath) this.seenProjects.add(projectPath);
    const [{ entries, warnings }, backups] = await Promise.all([this.scanAll(projectPath), this.store.listBackups()]);

    const allItems = entries.map((entry) => entry.item);
    const byProvider = { claude: 0, codex: 0, antigravity: 0 };
    const byKind = { skill: 0, mcp: 0, plugin: 0 };
    let enabledCount = 0;
    let disabledCount = 0;

    for (const item of allItems) {
      byProvider[item.provider] += 1;
      byKind[item.kind] += 1;
      if (item.enabled) enabledCount += 1;
      else disabledCount += 1;
    }

    const terms = query.search
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 12);

    const filtered = allItems
      .filter((item) => {
        if (query.provider !== "all" && item.provider !== query.provider) return false;
        if (query.kind !== "all" && item.kind !== query.kind) return false;
        if (query.status === "enabled" && !item.enabled) return false;
        if (query.status === "disabled" && item.enabled) return false;
        return matchesSearch(item, terms);
      })
      .sort(compareItems);

    const knownProjects = new Set(this.projectPathsSource());
    if (projectPath) knownProjects.add(projectPath);

    return {
      items: filtered,
      stats: {
        total: allItems.length,
        enabled: enabledCount,
        disabled: disabledCount,
        byKind,
        byProvider,
        backupCount: backups.length,
      },
      projects: [...knownProjects].sort(),
      warnings,
      scannedAt: new Date(this.now()).toISOString(),
    };
  }

  async toggle(input: ToggleExtensionInput): Promise<ToggleExtensionOutput> {
    const projectPath = await normalizeProjectPath(input.projectPath);
    if (projectPath) this.seenProjects.add(projectPath);
    const scan = await this.scanAll(projectPath);
    const target = scan.entries.find((entry) => entry.item.id === input.id);
    if (!target) {
      return { ok: false, reason: "not_found", item: null, restartHint: null, backupId: null };
    }
    if (!target.item.canToggle || !target.toggle) {
      return {
        ok: false,
        reason: target.item.readonlyReason === "corrupt_config" ? "corrupt_config" : "readonly",
        item: target.item,
        restartHint: null,
        backupId: null,
      };
    }

    try {
      const { backupId } = await target.toggle(input.enabled, input.revision);
      const after = await this.scanAll(projectPath);
      const updated = after.entries.find((entry) => entry.item.id === input.id)?.item ?? null;
      return {
        ok: true,
        reason: null,
        item: updated,
        restartHint: updated?.restartHint ?? target.item.restartHint,
        backupId,
      };
    } catch (error) {
      return {
        ok: false,
        reason: reasonOf(error),
        item: target.item,
        restartHint: null,
        backupId: null,
      };
    }
  }

  async listBackups(): Promise<ListBackupsOutput> {
    const entries = await this.store.listBackups();
    return { entries, dir: this.store.backupsDir };
  }

  async rollback(backupId: string): Promise<RollbackBackupOutput> {
    const allowedParents = [
      this.paths.home,
      this.paths.claudeDir,
      this.paths.codexDir,
      this.paths.antigravityConfigDir,
      this.paths.antigravityCliDir,
      this.paths.antigravityLegacySkillsDir,
    ];
    for (const proj of new Set([...this.projectPathsSource(), ...this.seenProjects])) {
      allowedParents.push(proj, join(proj, ".claude"), join(proj, ".codex"), join(proj, ".agents"));
    }
    try {
      const restoredPath = await this.store.rollbackBackup(backupId, allowedParents);
      return { ok: true, reason: null, restoredPath };
    } catch (error) {
      return { ok: false, reason: reasonOf(error), restoredPath: null };
    }
  }
}
