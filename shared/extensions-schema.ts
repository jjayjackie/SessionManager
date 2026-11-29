import { z } from "zod";
import { ProviderCountsSchema, ProviderFilterSchema, ProviderSchema } from "./schema";

/**
 * Language-neutral schemas for managing native Claude Code, Codex, and Antigravity
 * Skills, MCP servers, and Plugins. Secret values (env values, HTTP header values,
 * OAuth credentials, tokens) are strictly redacted on the server and never included here.
 */

export const EXTENSION_KINDS = ["skill", "mcp", "plugin"] as const;
export const ExtensionKindSchema = z.enum(EXTENSION_KINDS);
export type ExtensionKind = z.infer<typeof ExtensionKindSchema>;

export const ExtensionKindFilterSchema = z.enum(["all", ...EXTENSION_KINDS]);
export type ExtensionKindFilter = z.infer<typeof ExtensionKindFilterSchema>;

export const ExtensionScopeSchema = z.enum(["global", "project", "local", "builtin", "plugin"]);
export type ExtensionScope = z.infer<typeof ExtensionScopeSchema>;

export const ExtensionMechanismSchema = z.enum([
  "native-config", // Native declarative config flag (settings.json, config.toml, config.json, mcp_config.json)
  "native-exclude", // Antigravity skills.json manifest exclude list
  "stash-dir", // Standalone global skill moved atomically to controlled plugin stash dir
  "stash-mcp", // Claude top-level ~/.claude.json MCP server stashed atomically in 0600 store
  "permissions-deny", // Claude project skill disabled via .claude/settings.local.json permissions.deny
  "plugin-bundled", // Provided by a parent plugin; follows parent plugin state
  "readonly", // Read-only built-in or protected item
]);
export type ExtensionMechanism = z.infer<typeof ExtensionMechanismSchema>;

export const ExtensionRestartHintSchema = z.enum(["new-session", "reload-skills", "reload-mcp", "immediate"]);
export type ExtensionRestartHint = z.infer<typeof ExtensionRestartHintSchema>;

export const ExtensionStatusFilterSchema = z.enum(["all", "enabled", "disabled"]);
export type ExtensionStatusFilter = z.infer<typeof ExtensionStatusFilterSchema>;

export const ExtensionReadonlyReasonSchema = z.enum(["builtin", "plugin_bundled", "project_git_readonly", "corrupt_config", ""]);
export type ExtensionReadonlyReason = z.infer<typeof ExtensionReadonlyReasonSchema>;

export const ExtensionReasonCodeSchema = z.enum([
  "not_found",
  "readonly",
  "conflict",
  "unsafe_path",
  "corrupt_config",
  "io_error",
  "backup_not_found",
]);
export type ExtensionReasonCode = z.infer<typeof ExtensionReasonCodeSchema>;

export const ExtensionWarningSchema = z.object({
  code: z.enum(["corrupt_config", "unreadable_config", "features_disabled"]),
  provider: ProviderSchema,
  path: z.string(),
  detail: z.string().optional(),
});
export type ExtensionWarning = z.infer<typeof ExtensionWarningSchema>;

export const ExtensionMetaSchema = z.object({
  description: z.string(),
  version: z.string(),
  author: z.string(),
  marketplace: z.string(),
  transport: z.enum(["stdio", "http", ""]).default(""),
  command: z.string(),
  endpoint: z.string(),
  envKeys: z.array(z.string()),
  headerKeys: z.array(z.string()),
  enabledTools: z.array(z.string()),
  disabledTools: z.array(z.string()),
  bundledSkills: z.array(z.string()),
  bundledMcps: z.array(z.string()),
  managedByPluginId: z.string().nullable(),
  managedByPluginName: z.string().nullable(),
});
export type ExtensionMeta = z.infer<typeof ExtensionMetaSchema>;

export const ExtensionItemSchema = z.object({
  id: z.string(),
  provider: ProviderSchema,
  kind: ExtensionKindSchema,
  name: z.string(),
  displayName: z.string(),
  scope: ExtensionScopeSchema,
  projectPath: z.string().nullable(),
  enabled: z.boolean(),
  canToggle: z.boolean(),
  readonlyReason: ExtensionReadonlyReasonSchema.default(""),
  mechanism: ExtensionMechanismSchema,
  restartHint: ExtensionRestartHintSchema,
  configPath: z.string(),
  sourcePath: z.string(),
  revision: z.string(),
  meta: ExtensionMetaSchema,
});
export type ExtensionItem = z.infer<typeof ExtensionItemSchema>;

export const ExtensionListInputSchema = z.object({
  provider: ProviderFilterSchema.default("all"),
  kind: ExtensionKindFilterSchema.default("all"),
  projectPath: z.string().max(600).nullable().default(null),
  status: ExtensionStatusFilterSchema.default("all"),
  search: z.string().max(200).default(""),
  refresh: z.boolean().default(false),
});
export type ExtensionListInput = z.input<typeof ExtensionListInputSchema>;
export type ExtensionListQuery = z.output<typeof ExtensionListInputSchema>;

export const ExtensionKindCountsSchema = z.object({
  skill: z.number(),
  mcp: z.number(),
  plugin: z.number(),
});
export type ExtensionKindCounts = z.infer<typeof ExtensionKindCountsSchema>;

export const ExtensionStatsSchema = z.object({
  total: z.number(),
  enabled: z.number(),
  disabled: z.number(),
  byKind: ExtensionKindCountsSchema,
  byProvider: ProviderCountsSchema,
  backupCount: z.number(),
});
export type ExtensionStats = z.infer<typeof ExtensionStatsSchema>;

export const ExtensionListOutputSchema = z.object({
  items: z.array(ExtensionItemSchema),
  stats: ExtensionStatsSchema,
  projects: z.array(z.string()),
  warnings: z.array(ExtensionWarningSchema),
  scannedAt: z.string(),
});
export type ExtensionListOutput = z.infer<typeof ExtensionListOutputSchema>;

export const ToggleExtensionInputSchema = z.object({
  id: z.string().min(1).max(600),
  enabled: z.boolean(),
  revision: z.string().min(1).max(128),
  projectPath: z.string().max(600).nullable().default(null),
});
export type ToggleExtensionInput = z.input<typeof ToggleExtensionInputSchema>;

export const ToggleExtensionOutputSchema = z.object({
  ok: z.boolean(),
  reason: ExtensionReasonCodeSchema.nullable(),
  item: ExtensionItemSchema.nullable(),
  restartHint: ExtensionRestartHintSchema.nullable(),
  backupId: z.string().nullable(),
});
export type ToggleExtensionOutput = z.infer<typeof ToggleExtensionOutputSchema>;

export const BACKUP_ID = /^[0-9]{13}-[0-9a-f]{12}$/;

export const ConfigBackupEntrySchema = z.object({
  backupId: z.string(),
  createdAt: z.string(),
  provider: ProviderSchema,
  kind: ExtensionKindSchema,
  itemName: z.string(),
  action: z.enum(["enable", "disable", "rollback"]),
  targetPath: z.string(),
  bytes: z.number(),
});
export type ConfigBackupEntry = z.infer<typeof ConfigBackupEntrySchema>;

export const ListBackupsOutputSchema = z.object({
  entries: z.array(ConfigBackupEntrySchema),
  dir: z.string(),
});
export type ListBackupsOutput = z.infer<typeof ListBackupsOutputSchema>;

export const RollbackBackupInputSchema = z.object({
  backupId: z.string().regex(BACKUP_ID),
});
export type RollbackBackupInput = z.input<typeof RollbackBackupInputSchema>;

export const RollbackBackupOutputSchema = z.object({
  ok: z.boolean(),
  reason: ExtensionReasonCodeSchema.nullable(),
  restoredPath: z.string().nullable(),
});
export type RollbackBackupOutput = z.infer<typeof RollbackBackupOutputSchema>;

const EXTENSION_KIND_ORDER: Record<ExtensionKind, number> = { plugin: 0, mcp: 1, skill: 2 };

/**
 * Unified priority tier for Extensions across Skills, MCP, Plugins, and All:
 *  0-1: Enabled toggleable Project/Local -> Global
 *  2-3: Enabled Built-in (toggleable -> read-only)
 *  4-5: Disabled toggleable Project/Local -> Global
 *    6: Disabled Built-in
 *  7-8: Other read-only (enabled -> disabled, e.g. project_git_readonly / corrupt_config)
 * 9-10: Plugin-bundled non-toggleable items (enabled -> disabled, clustered by parent plugin)
 */
export function extensionSortTier(item: ExtensionItem): number {
  if (item.scope === "plugin" || item.mechanism === "plugin-bundled") {
    return item.enabled ? 9 : 10;
  }
  if (item.scope === "builtin") {
    if (item.enabled) return item.canToggle ? 2 : 3;
    return 6;
  }
  if (!item.canToggle) {
    return item.enabled ? 7 : 8;
  }
  if (item.enabled) {
    return item.scope === "project" || item.scope === "local" ? 0 : 1;
  }
  return item.scope === "project" || item.scope === "local" ? 4 : 5;
}

export function compareExtensionItems(a: ExtensionItem, b: ExtensionItem): number {
  const tierA = extensionSortTier(a);
  const tierB = extensionSortTier(b);
  if (tierA !== tierB) return tierA - tierB;
  if (tierA >= 9) {
    const pluginCmp = (a.meta.managedByPluginName ?? "").localeCompare(b.meta.managedByPluginName ?? "", undefined, {
      sensitivity: "base",
    });
    if (pluginCmp !== 0) return pluginCmp;
  }
  const kindDiff = EXTENSION_KIND_ORDER[a.kind] - EXTENSION_KIND_ORDER[b.kind];
  if (kindDiff !== 0) return kindDiff;
  return (
    a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" }) ||
    a.displayName.localeCompare(b.displayName) ||
    a.provider.localeCompare(b.provider) ||
    a.id.localeCompare(b.id)
  );
}

export function extensionSearchTerms(search: string): string[] {
  return search
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 12);
}

export function matchesExtensionSearch(item: ExtensionItem, terms: readonly string[]): boolean {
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
