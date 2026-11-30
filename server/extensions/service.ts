import { lstat, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  compareExtensionItems,
  extensionSearchTerms,
  matchesExtensionSearch,
  type ExtensionListOutput,
  type ExtensionListQuery,
  type ExtensionReasonCode,
  type ExtensionWarning,
  type ListBackupsOutput,
  type RollbackBackupOutput,
  type ToggleExtensionInput,
  type ToggleExtensionOutput,
} from "../../shared/extensions-schema";
import type { ProviderId } from "../../shared/schema";
import { resolveConfigPaths, type ConfigPaths, type RootOptions } from "../roots";
import { UnsafePathError } from "../safety";
import { scanAntigravityExtensions } from "./antigravity";
import { ExtensionOpError, ExtensionStore } from "./backup";
import { scanClaudeExtensions, type AdapterScanResult, type ManagedExtension } from "./claude";
import { scanCodexExtensions } from "./codex";

const EXT_CACHE_MS = 15_000;
const MAX_CACHED_SCOPES = 8;

export interface ExtensionManagerOptions {
  paths?: ConfigPaths;
  rootOptions?: RootOptions;
  projectPaths?: () => string[];
  now?: () => number;
}

interface CachedExtensionScan {
  claude: AdapterScanResult;
  codex: AdapterScanResult;
  antigravity: AdapterScanResult;
  backupCount: number;
  signature: string;
  scannedAt: number;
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

async function statToken(path: string): Promise<string> {
  try {
    const info = await lstat(path);
    const kind = info.isSymbolicLink() ? "L" : info.isDirectory() ? "D" : "F";
    return `${kind}:${Math.trunc(info.mtimeMs)}:${info.size}`;
  } catch {
    return "-";
  }
}

function flattenScan(scan: CachedExtensionScan): {
  entries: ManagedExtension[];
  warnings: ExtensionWarning[];
} {
  const unique = new Map<string, ManagedExtension>();
  for (const entry of [...scan.claude.entries, ...scan.codex.entries, ...scan.antigravity.entries]) {
    if (!unique.has(entry.item.id)) unique.set(entry.item.id, entry);
  }
  return {
    entries: [...unique.values()],
    warnings: [...scan.claude.warnings, ...scan.codex.warnings, ...scan.antigravity.warnings],
  };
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
  private readonly cache = new Map<string, CachedExtensionScan>();
  private readonly inflightScans = new Map<string, Promise<CachedExtensionScan>>();

  constructor(options: ExtensionManagerOptions = {}) {
    this.paths = options.paths ?? resolveConfigPaths(options.rootOptions);
    this.now = options.now ?? Date.now;
    this.store = new ExtensionStore(this.paths.paseoHome, this.now);
    this.projectPathsSource = options.projectPaths ?? (() => []);
  }

  get backupsDir(): string {
    return this.store.backupsDir;
  }

  private watchedPaths(projectPath: string | null): string[] {
    const paths = [
      join(this.paths.claudeDir, "settings.json"),
      this.paths.claudeJson,
      join(this.paths.claudeDir, "plugins", "installed_plugins.json"),
      join(this.paths.claudeDir, "skills"),
      join(this.paths.codexDir, "config.toml"),
      join(this.paths.codexDir, "skills"),
      join(this.paths.codexDir, "skills", ".system"),
      join(this.paths.codexDir, "plugins", "cache"),
      join(this.paths.antigravityConfigDir, "config.json"),
      join(this.paths.antigravityConfigDir, "mcp_config.json"),
      join(this.paths.antigravityConfigDir, "skills.json"),
      join(this.paths.antigravityConfigDir, "plugins"),
      join(this.paths.antigravityConfigDir, "skills"),
      join(this.paths.antigravityCliDir, "skills"),
      this.paths.antigravityLegacySkillsDir,
      join(this.paths.antigravityCliDir, "builtin", "plugins"),
      join(this.paths.antigravityCliDir, "builtin", "skills"),
      this.store.backupsDir,
      this.store.stashedMcpFile,
      this.store.disabledSkillsDir,
      join(this.store.disabledSkillsDir, "claude", "global"),
      join(this.store.disabledSkillsDir, "antigravity", "config"),
      join(this.store.disabledSkillsDir, "antigravity", "cli"),
      join(this.store.disabledSkillsDir, "antigravity", "legacy"),
    ];
    if (projectPath) {
      paths.push(
        join(projectPath, ".claude", "settings.json"),
        join(projectPath, ".claude", "settings.local.json"),
        join(projectPath, ".mcp.json"),
        join(projectPath, ".claude", "skills"),
        join(projectPath, ".codex", "config.toml"),
        join(projectPath, ".codex", "skills"),
        join(projectPath, ".agents", "skills"),
        join(projectPath, ".agents", "mcp_config.json"),
        join(projectPath, ".agents", "skills.json"),
        join(projectPath, ".agents", "plugins"),
      );
    }
    return paths;
  }

  private async computeStatSignature(projectPath: string | null): Promise<string> {
    const tokens = await Promise.all(this.watchedPaths(projectPath).map((target) => statToken(target)));
    return tokens.join("|");
  }

  private setCache(scopeKey: string, value: CachedExtensionScan): void {
    this.cache.delete(scopeKey);
    this.cache.set(scopeKey, value);
    if (this.cache.size > MAX_CACHED_SCOPES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }

  private scanProvider(provider: ProviderId, projectPath: string | null): Promise<AdapterScanResult> {
    if (provider === "claude") return scanClaudeExtensions(this.paths, this.store, projectPath);
    if (provider === "codex") return scanCodexExtensions(this.paths, this.store, projectPath);
    return scanAntigravityExtensions(this.paths, this.store, projectPath);
  }

  private async scanAllFresh(projectPath: string | null): Promise<CachedExtensionScan> {
    const scopeKey = projectPath ?? "";
    const existing = this.inflightScans.get(scopeKey);
    if (existing) return existing;

    const promise = (async (): Promise<CachedExtensionScan> => {
      const [claude, codex, antigravity, backups, signature] = await Promise.all([
        scanClaudeExtensions(this.paths, this.store, projectPath),
        scanCodexExtensions(this.paths, this.store, projectPath),
        scanAntigravityExtensions(this.paths, this.store, projectPath),
        this.store.listBackups(),
        this.computeStatSignature(projectPath),
      ]);
      const result: CachedExtensionScan = {
        claude,
        codex,
        antigravity,
        backupCount: backups.length,
        signature,
        scannedAt: this.now(),
      };
      this.setCache(scopeKey, result);
      return result;
    })().finally(() => {
      if (this.inflightScans.get(scopeKey) === promise) this.inflightScans.delete(scopeKey);
    });

    this.inflightScans.set(scopeKey, promise);
    return promise;
  }

  private async getScan(projectPath: string | null, forceRefresh: boolean): Promise<CachedExtensionScan> {
    const scopeKey = projectPath ?? "";
    if (!forceRefresh) {
      const cached = this.cache.get(scopeKey);
      if (cached && this.now() - cached.scannedAt < EXT_CACHE_MS) {
        const signature = await this.computeStatSignature(projectPath);
        if (signature === cached.signature) return cached;
      }
    }
    return this.scanAllFresh(projectPath);
  }

  async list(query: ExtensionListQuery): Promise<ExtensionListOutput> {
    const projectPath = await normalizeProjectPath(query.projectPath);
    if (projectPath) this.seenProjects.add(projectPath);
    const scan = await this.getScan(projectPath, query.refresh);
    const { entries, warnings } = flattenScan(scan);

    const allItems = entries.map((entry) => entry.item);
    const byProvider = { claude: 0, codex: 0, antigravity: 0 };
    for (const item of allItems) {
      byProvider[item.provider] += 1;
    }

    // Scope kind/enabled/total stats to the selected agent so KindBar & TelemetryStrip stay consistent.
    const providerScoped = query.provider === "all" ? allItems : allItems.filter((item) => item.provider === query.provider);
    const byKind = { skill: 0, mcp: 0, plugin: 0 };
    let enabledCount = 0;
    let disabledCount = 0;
    for (const item of providerScoped) {
      byKind[item.kind] += 1;
      if (item.enabled) enabledCount += 1;
      else disabledCount += 1;
    }

    const terms = extensionSearchTerms(query.search);
    const filtered = providerScoped
      .filter((item) => {
        if (query.kind !== "all" && item.kind !== query.kind) return false;
        if (query.status === "enabled" && !item.enabled) return false;
        if (query.status === "disabled" && item.enabled) return false;
        return matchesExtensionSearch(item, terms);
      })
      .sort(compareExtensionItems);

    const knownProjects = new Set(this.projectPathsSource());
    if (projectPath) knownProjects.add(projectPath);

    return {
      items: filtered,
      stats: {
        total: providerScoped.length,
        enabled: enabledCount,
        disabled: disabledCount,
        byKind,
        byProvider,
        backupCount: scan.backupCount,
      },
      projects: [...knownProjects].sort(),
      warnings,
      scannedAt: new Date(scan.scannedAt).toISOString(),
    };
  }

  async toggle(input: ToggleExtensionInput): Promise<ToggleExtensionOutput> {
    const projectPath = await normalizeProjectPath(input.projectPath);
    if (projectPath) this.seenProjects.add(projectPath);
    const scan = await this.getScan(projectPath, false);
    const { entries } = flattenScan(scan);
    const target = entries.find((entry) => entry.item.id === input.id);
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
      // Re-scan ONLY the mutated provider and patch the cached scope in place.
      const provider = target.item.provider;
      const [refreshedProvider, backups, signature] = await Promise.all([
        this.scanProvider(provider, projectPath),
        this.store.listBackups(),
        this.computeStatSignature(projectPath),
      ]);
      const nextScan: CachedExtensionScan = {
        ...scan,
        [provider]: refreshedProvider,
        backupCount: backups.length,
        signature,
        scannedAt: this.now(),
      };
      this.setCache(projectPath ?? "", nextScan);
      const updated = refreshedProvider.entries.find((entry) => entry.item.id === input.id)?.item ?? null;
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
      this.cache.clear();
      return { ok: true, reason: null, restoredPath };
    } catch (error) {
      return { ok: false, reason: reasonOf(error), restoredPath: null };
    }
  }
}
