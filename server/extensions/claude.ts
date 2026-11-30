import { lstat, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ExtensionItem, ExtensionMeta, ExtensionWarning } from "../../shared/extensions-schema";
import { clip } from "../../shared/format";
import type { ConfigPaths } from "../roots";
import { assertSafeConfigFile, assertSafeSkillDir, mapConcurrent, SAFE_SEGMENT } from "../safety";
import {
  atomicWriteFile,
  ExtensionOpError,
  fileRevision,
  hashStrings,
  readJsonObjectSafe,
  type ExtensionStore,
} from "./backup";
import { formatCommandSummary, parseSkillFrontmatter, redactEndpoint } from "./frontmatter";

export interface ManagedExtension {
  item: ExtensionItem;
  toggle?: (enabled: boolean, expectedRevision: string) => Promise<{ backupId: string | null }>;
}

export interface AdapterScanResult {
  entries: ManagedExtension[];
  warnings: ExtensionWarning[];
  allowedParents: string[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function emptyMeta(): ExtensionMeta {
  return {
    description: "",
    version: "",
    author: "",
    marketplace: "",
    transport: "",
    command: "",
    endpoint: "",
    envKeys: [],
    headerKeys: [],
    enabledTools: [],
    disabledTools: [],
    bundledSkills: [],
    bundledMcps: [],
    managedByPluginId: null,
    managedByPluginName: null,
  };
}

function redactClaudeMcp(entry: Record<string, unknown>): Partial<ExtensionMeta> {
  const command = asString(entry.command);
  const url = asString(entry.url) || asString(entry.serverUrl);
  const transport = url ? "http" : command ? "stdio" : "";
  const envKeys = Object.keys(asRecord(entry.env)).sort();
  const headerKeys = Object.keys(asRecord(entry.headers)).sort();
  return {
    transport,
    command: command ? formatCommandSummary(command, entry.args) : "",
    endpoint: url ? redactEndpoint(url) : "",
    envKeys,
    headerKeys,
  };
}

async function readSkillDir(dir: string): Promise<{ name: string; description: string; skillMd: string } | null> {
  const skillMd = join(dir, "SKILL.md");
  try {
    const info = await lstat(skillMd);
    if (!info.isFile()) return null;
    const content = await readFile(skillMd, "utf8");
    const fm = parseSkillFrontmatter(content);
    return { name: fm.name, description: fm.description, skillMd };
  } catch {
    return null;
  }
}

async function listSubdirSkills(skillsRoot: string): Promise<Array<{ dirName: string; dir: string; name: string; description: string; skillMd: string }>> {
  let entries;
  try {
    entries = await readdir(skillsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && SAFE_SEGMENT.test(entry.name));
  const loaded = await mapConcurrent(candidates, 16, async (entry) => {
    const dir = join(skillsRoot, entry.name);
    const parsed = await readSkillDir(dir);
    return parsed ? { dirName: entry.name, dir, ...parsed } : null;
  });
  return loaded.filter((item): item is { dirName: string; dir: string; name: string; description: string; skillMd: string } => item !== null);
}

function skillDenyMatches(rule: string, skillName: string, dirName: string): boolean {
  const norm = rule.trim();
  return (
    norm === `Skill(${skillName})` ||
    norm === `Skill(skill:${skillName})` ||
    norm === `Skill(${dirName})` ||
    norm === `Skill(skill:${dirName})`
  );
}

/**
 * Discovers and toggles Claude Code native Plugins, MCP servers, and Skills.
 * Never touches Paseo's own plugins or Claude credentials.
 */
export async function scanClaudeExtensions(
  paths: ConfigPaths,
  store: ExtensionStore,
  projectPath: string | null,
): Promise<AdapterScanResult> {
  const entries: ManagedExtension[] = [];
  const warnings: ExtensionWarning[] = [];
  const allowedParents = [paths.home, paths.claudeDir];
  if (projectPath) {
    allowedParents.push(projectPath, join(projectPath, ".claude"));
  }

  const userSettingsPath = join(paths.claudeDir, "settings.json");
  const claudeJsonPath = paths.claudeJson;
  const installedPluginsPath = join(paths.claudeDir, "plugins", "installed_plugins.json");
  const projectSettingsPath = projectPath ? join(projectPath, ".claude", "settings.json") : null;
  const projectLocalSettingsPath = projectPath ? join(projectPath, ".claude", "settings.local.json") : null;
  const projectMcpJsonPath = projectPath ? join(projectPath, ".mcp.json") : null;

  const [userSettingsRes, claudeJsonRes, installedRes, projSettingsRes, projLocalRes, projMcpRes] = await Promise.all([
    readJsonObjectSafe(userSettingsPath),
    readJsonObjectSafe(claudeJsonPath),
    readJsonObjectSafe(installedPluginsPath),
    projectSettingsPath ? readJsonObjectSafe(projectSettingsPath) : Promise.resolve(null),
    projectLocalSettingsPath ? readJsonObjectSafe(projectLocalSettingsPath) : Promise.resolve(null),
    projectMcpJsonPath ? readJsonObjectSafe(projectMcpJsonPath) : Promise.resolve(null),
  ]);

  if (!userSettingsRes.ok) warnings.push({ code: "corrupt_config", provider: "claude", path: userSettingsPath });
  if (!claudeJsonRes.ok) warnings.push({ code: "corrupt_config", provider: "claude", path: claudeJsonPath });
  if (projSettingsRes && !projSettingsRes.ok) warnings.push({ code: "corrupt_config", provider: "claude", path: projectSettingsPath! });
  if (projLocalRes && !projLocalRes.ok) warnings.push({ code: "corrupt_config", provider: "claude", path: projectLocalSettingsPath! });
  if (projMcpRes && !projMcpRes.ok) warnings.push({ code: "corrupt_config", provider: "claude", path: projectMcpJsonPath! });

  const userSettingsRev = userSettingsRes.rev;
  const claudeJsonRev = claudeJsonRes.rev;
  const projSettingsRev = projSettingsRes?.rev ?? "missing";
  const projLocalRev = projLocalRes?.rev ?? "missing";

  // ---------------------------------------------------------------------------
  // 1. Claude Code Plugins (installed marketplace plugins + @builtin plugins)
  // ---------------------------------------------------------------------------
  const userEnabledPlugins = asRecord(userSettingsRes.data.enabledPlugins);
  const projEnabledPlugins = asRecord(projSettingsRes?.data.enabledPlugins);
  const localEnabledPlugins = asRecord(projLocalRes?.data.enabledPlugins);
  const installedPluginsMap = asRecord(installedRes.data.plugins);
  const pluginUsageMap = asRecord(claudeJsonRes.data.pluginUsage);

  const pluginIds = new Set<string>([
    ...Object.keys(installedPluginsMap),
    ...Object.keys(userEnabledPlugins),
    ...Object.keys(projEnabledPlugins),
    ...Object.keys(localEnabledPlugins),
    ...Object.keys(pluginUsageMap).filter((id) => id.endsWith("@builtin")),
  ]);

  const sortedPluginIds = [...pluginIds].sort();
  const pluginEntryGroups = await mapConcurrent(sortedPluginIds, 12, async (pluginId): Promise<ManagedExtension[]> => {
    const group: ManagedExtension[] = [];
    const records = Array.isArray(installedPluginsMap[pluginId]) ? (installedPluginsMap[pluginId] as Record<string, unknown>[]) : [];
    const matchingProjectRec = projectPath
      ? records.find((rec) => {
          const scope = asString(rec.scope);
          const p = asString(rec.projectPath);
          return (scope === "project" || scope === "local") && (!p || resolve(p) === resolve(projectPath));
        })
      : undefined;
    const userRec = records.find((rec) => asString(rec.scope) === "user") ?? records[0];
    const activeRec = matchingProjectRec ?? userRec;

    const isBuiltin = pluginId.endsWith("@builtin");
    const [shortName, marketplace = ""] = pluginId.split("@");
    const installPath = asString(activeRec?.installPath);
    const scopeRaw = asString(activeRec?.scope);
    const scope: ExtensionItem["scope"] = isBuiltin
      ? "builtin"
      : scopeRaw === "project" && projectPath
        ? "project"
        : scopeRaw === "local" && projectPath
          ? "local"
          : "global";

    // Read plugin manifest & bundled components in parallel if installed locally.
    let displayName = shortName || pluginId;
    let description = "";
    let version = asString(activeRec?.version);
    let author = "";
    const bundledSkillEntries: Array<{ dirName: string; name: string; description: string; skillMd: string }> = [];
    const bundledMcpEntries: Array<{ name: string; entry: Record<string, unknown>; path: string }> = [];

    if (installPath) {
      const pluginMcpPath = join(installPath, ".mcp.json");
      const [manifestRes, skillsList, pluginMcpRes] = await Promise.all([
        readJsonObjectSafe(join(installPath, ".claude-plugin", "plugin.json")),
        listSubdirSkills(join(installPath, "skills")),
        readJsonObjectSafe(pluginMcpPath),
      ]);
      if (manifestRes.ok && manifestRes.existed) {
        displayName = asString(manifestRes.data.name) || displayName;
        description = clip(asString(manifestRes.data.description), 400);
        version = asString(manifestRes.data.version) || version;
        const auth = manifestRes.data.author;
        author = typeof auth === "string" ? auth : asString(asRecord(auth).name);
      }
      for (const sk of skillsList) bundledSkillEntries.push(sk);
      if (pluginMcpRes.ok && pluginMcpRes.existed) {
        const servers = asRecord(pluginMcpRes.data.mcpServers ?? pluginMcpRes.data);
        for (const [mName, mVal] of Object.entries(servers)) {
          if (mVal && typeof mVal === "object" && !Array.isArray(mVal)) {
            bundledMcpEntries.push({ name: mName, entry: mVal as Record<string, unknown>, path: pluginMcpPath });
          }
        }
      }
    }

    const targetSettingsPath =
      scope === "local" && projectLocalSettingsPath
        ? projectLocalSettingsPath
        : scope === "project" && projectSettingsPath
          ? projectSettingsPath
          : userSettingsPath;
    const targetSettingsOk =
      targetSettingsPath === projectLocalSettingsPath
        ? Boolean(projLocalRes?.ok)
        : targetSettingsPath === projectSettingsPath
          ? Boolean(projSettingsRes?.ok)
          : userSettingsRes.ok;
    const targetRev =
      targetSettingsPath === projectLocalSettingsPath
        ? projLocalRev
        : targetSettingsPath === projectSettingsPath
          ? projSettingsRev
          : userSettingsRev;

    // Resolve effective enabled state (local > project > user; default true for installed/builtin unless false).
    let enabled: boolean;
    if (projectPath && typeof localEnabledPlugins[pluginId] === "boolean") enabled = localEnabledPlugins[pluginId] as boolean;
    else if (projectPath && typeof projEnabledPlugins[pluginId] === "boolean") enabled = projEnabledPlugins[pluginId] as boolean;
    else if (typeof userEnabledPlugins[pluginId] === "boolean") enabled = userEnabledPlugins[pluginId] as boolean;
    else enabled = true;

    const itemId = `claude:plugin:${scope}:${pluginId}`;
    const pluginItem: ExtensionItem = {
      id: itemId,
      provider: "claude",
      kind: "plugin",
      name: pluginId,
      displayName,
      scope,
      projectPath: scope === "project" || scope === "local" ? projectPath : null,
      enabled,
      canToggle: targetSettingsOk,
      readonlyReason: targetSettingsOk ? "" : "corrupt_config",
      mechanism: "native-config",
      restartHint: "new-session",
      configPath: targetSettingsPath,
      sourcePath: installPath || installedPluginsPath,
      revision: targetRev,
      meta: {
        ...emptyMeta(),
        description,
        version,
        author,
        marketplace,
        bundledSkills: bundledSkillEntries.map((s) => s.name || s.dirName),
        bundledMcps: bundledMcpEntries.map((m) => m.name),
      },
    };

    group.push({
      item: pluginItem,
      toggle: async (nextEnabled, expectedRevision) => {
        const safePath = await assertSafeConfigFile(targetSettingsPath, allowedParents);
        return store.withLock(safePath, async () => {
          const currentRev = await fileRevision(safePath);
          if (currentRev !== expectedRevision) throw new ExtensionOpError("conflict");
          const current = await readJsonObjectSafe(safePath);
          if (!current.ok) throw new ExtensionOpError("corrupt_config");
          const backupId = await store.createBackup(
            { provider: "claude", kind: "plugin", itemName: pluginId, action: nextEnabled ? "enable" : "disable" },
            safePath,
          );
          const nextData = { ...current.data };
          const enabledMap = { ...asRecord(nextData.enabledPlugins), [pluginId]: nextEnabled };
          nextData.enabledPlugins = enabledMap;
          await atomicWriteFile(safePath, `${JSON.stringify(nextData, null, 2)}\n`, 0o644);
          return { backupId };
        });
      },
    });

    // Emit plugin-bundled Skills and MCP servers as linked read-only items.
    for (const sk of bundledSkillEntries) {
      group.push({
        item: {
          id: `claude:skill:plugin:${pluginId}:${sk.dirName}`,
          provider: "claude",
          kind: "skill",
          name: `${shortName}:${sk.name || sk.dirName}`,
          displayName: sk.name || sk.dirName,
          scope: "plugin",
          projectPath: pluginItem.projectPath,
          enabled,
          canToggle: false,
          readonlyReason: "plugin_bundled",
          mechanism: "plugin-bundled",
          restartHint: "new-session",
          configPath: targetSettingsPath,
          sourcePath: sk.skillMd,
          revision: targetRev,
          meta: {
            ...emptyMeta(),
            description: sk.description,
            managedByPluginId: itemId,
            managedByPluginName: displayName,
          },
        },
      });
    }
    for (const mcp of bundledMcpEntries) {
      group.push({
        item: {
          id: `claude:mcp:plugin:${pluginId}:${mcp.name}`,
          provider: "claude",
          kind: "mcp",
          name: mcp.name,
          displayName: mcp.name,
          scope: "plugin",
          projectPath: pluginItem.projectPath,
          enabled,
          canToggle: false,
          readonlyReason: "plugin_bundled",
          mechanism: "plugin-bundled",
          restartHint: "new-session",
          configPath: targetSettingsPath,
          sourcePath: mcp.path,
          revision: targetRev,
          meta: {
            ...emptyMeta(),
            ...redactClaudeMcp(mcp.entry),
            managedByPluginId: itemId,
            managedByPluginName: displayName,
          },
        },
      });
    }
    return group;
  });
  for (const group of pluginEntryGroups) entries.push(...group);

  // ---------------------------------------------------------------------------
  // 2. Claude Code MCP Servers & Standalone Skills (loaded concurrently)
  // ---------------------------------------------------------------------------
  const globalSkillsRoot = join(paths.claudeDir, "skills");
  const [stashedMcps, stashRev, activeGlobalSkills, stashedGlobalSkills, projSkills] = await Promise.all([
    store.readStashedClaudeMcps(),
    fileRevision(store.stashedMcpFile),
    listSubdirSkills(globalSkillsRoot),
    store.listStashedSkills("claude", "global"),
    projectPath && projectLocalSettingsPath ? listSubdirSkills(join(projectPath, ".claude", "skills")) : Promise.resolve([]),
  ]);
  const topMcps = asRecord(claudeJsonRes.data.mcpServers);
  const allProjectsMap = asRecord(claudeJsonRes.data.projects);
  const projKey = projectPath ? resolve(projectPath) : null;
  const projState = projKey ? asRecord(allProjectsMap[projKey] ?? allProjectsMap[projectPath!]) : {};
  const projDisabledMcps = new Set(asStringArray(projState.disabledMcpServers));

  // 2a. User-level top MCPs (active in ~/.claude.json OR paused in 0600 stash)
  const userMcpNames = new Set([...Object.keys(topMcps), ...Object.keys(stashedMcps)]);
  for (const name of [...userMcpNames].sort()) {
    const activeEntry = topMcps[name];
    const stashedEntry = stashedMcps[name];
    const rawEntry = asRecord(activeEntry ?? stashedEntry);
    const isStashed = !activeEntry && Boolean(stashedEntry);

    if (projectPath) {
      // In project scope: toggle per-project native `projects[cwd].disabledMcpServers` unless globally stashed.
      const enabled = !isStashed && !projDisabledMcps.has(name);
      const rev = hashStrings([claudeJsonRev, stashRev]);
      entries.push({
        item: {
          id: `claude:mcp:project-user:${name}`,
          provider: "claude",
          kind: "mcp",
          name,
          displayName: name,
          scope: "global",
          projectPath,
          enabled,
          canToggle: claudeJsonRes.ok && !isStashed,
          readonlyReason: !claudeJsonRes.ok ? "corrupt_config" : "",
          mechanism: isStashed ? "stash-mcp" : "native-config",
          restartHint: "reload-mcp",
          configPath: claudeJsonPath,
          sourcePath: isStashed ? store.stashedMcpFile : claudeJsonPath,
          revision: rev,
          meta: { ...emptyMeta(), ...redactClaudeMcp(rawEntry) },
        },
        toggle: async (nextEnabled, expectedRevision) => {
          const safePath = await assertSafeConfigFile(claudeJsonPath, allowedParents);
          return store.withLock(safePath, async () => {
            const curRev = hashStrings([await fileRevision(safePath), await fileRevision(store.stashedMcpFile)]);
            if (curRev !== expectedRevision) throw new ExtensionOpError("conflict");
            const current = await readJsonObjectSafe(safePath);
            if (!current.ok) throw new ExtensionOpError("corrupt_config");
            const backupId = await store.createBackup(
              { provider: "claude", kind: "mcp", itemName: name, action: nextEnabled ? "enable" : "disable" },
              safePath,
            );
            const nextData = { ...current.data };
            const projects = { ...asRecord(nextData.projects) };
            const existingKey = projects[projKey!] ? projKey! : projectPath!;
            const projObj = { ...asRecord(projects[existingKey]) };
            const disabledSet = new Set(asStringArray(projObj.disabledMcpServers));
            if (nextEnabled) disabledSet.delete(name);
            else disabledSet.add(name);
            projObj.disabledMcpServers = [...disabledSet].sort();
            projects[existingKey] = projObj;
            nextData.projects = projects;
            await atomicWriteFile(safePath, `${JSON.stringify(nextData, null, 2)}\n`, 0o600);
            return { backupId };
          });
        },
      });
    } else {
      // Global scope: Shadow-stash top-level ~/.claude.json mcpServers entry in 0600 store.
      const enabled = !isStashed;
      const rev = hashStrings([claudeJsonRev, stashRev]);
      entries.push({
        item: {
          id: `claude:mcp:global:${name}`,
          provider: "claude",
          kind: "mcp",
          name,
          displayName: name,
          scope: "global",
          projectPath: null,
          enabled,
          canToggle: claudeJsonRes.ok,
          readonlyReason: claudeJsonRes.ok ? "" : "corrupt_config",
          mechanism: "stash-mcp",
          restartHint: "reload-mcp",
          configPath: claudeJsonPath,
          sourcePath: isStashed ? store.stashedMcpFile : claudeJsonPath,
          revision: rev,
          meta: { ...emptyMeta(), ...redactClaudeMcp(rawEntry) },
        },
        toggle: async (nextEnabled, expectedRevision) => {
          const safePath = await assertSafeConfigFile(claudeJsonPath, allowedParents);
          return store.withLock(safePath, async () => {
            const curRev = hashStrings([await fileRevision(safePath), await fileRevision(store.stashedMcpFile)]);
            if (curRev !== expectedRevision) throw new ExtensionOpError("conflict");
            const current = await readJsonObjectSafe(safePath);
            if (!current.ok) throw new ExtensionOpError("corrupt_config");
            const backupId = await store.createBackup(
              { provider: "claude", kind: "mcp", itemName: name, action: nextEnabled ? "enable" : "disable" },
              safePath,
            );
            const nextData = { ...current.data };
            const mcpServers = { ...asRecord(nextData.mcpServers) };
            const stash = await store.readStashedClaudeMcps();

            if (!nextEnabled) {
              const target = mcpServers[name];
              if (target && typeof target === "object" && !Array.isArray(target)) {
                stash[name] = target as Record<string, unknown>;
                await store.writeStashedClaudeMcps(stash);
                delete mcpServers[name];
                nextData.mcpServers = mcpServers;
                await atomicWriteFile(safePath, `${JSON.stringify(nextData, null, 2)}\n`, 0o600);
              }
            } else {
              const restored = stash[name];
              if (restored) {
                mcpServers[name] = restored;
                nextData.mcpServers = mcpServers;
                await atomicWriteFile(safePath, `${JSON.stringify(nextData, null, 2)}\n`, 0o600);
                delete stash[name];
                await store.writeStashedClaudeMcps(stash);
              }
            }
            return { backupId };
          });
        },
      });
    }
  }

  // 2b. Project-local MCPs in ~/.claude.json projects[cwd].mcpServers
  if (projectPath) {
    const projLocalMcps = asRecord(projState.mcpServers);
    for (const [name, raw] of Object.entries(projLocalMcps).sort(([a], [b]) => a.localeCompare(b))) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const enabled = !projDisabledMcps.has(name);
      entries.push({
        item: {
          id: `claude:mcp:local:${name}`,
          provider: "claude",
          kind: "mcp",
          name,
          displayName: name,
          scope: "local",
          projectPath,
          enabled,
          canToggle: claudeJsonRes.ok,
          readonlyReason: claudeJsonRes.ok ? "" : "corrupt_config",
          mechanism: "native-config",
          restartHint: "reload-mcp",
          configPath: claudeJsonPath,
          sourcePath: claudeJsonPath,
          revision: claudeJsonRev,
          meta: { ...emptyMeta(), ...redactClaudeMcp(raw as Record<string, unknown>) },
        },
        toggle: async (nextEnabled, expectedRevision) => {
          const safePath = await assertSafeConfigFile(claudeJsonPath, allowedParents);
          return store.withLock(safePath, async () => {
            if ((await fileRevision(safePath)) !== expectedRevision) throw new ExtensionOpError("conflict");
            const current = await readJsonObjectSafe(safePath);
            if (!current.ok) throw new ExtensionOpError("corrupt_config");
            const backupId = await store.createBackup(
              { provider: "claude", kind: "mcp", itemName: name, action: nextEnabled ? "enable" : "disable" },
              safePath,
            );
            const nextData = { ...current.data };
            const projects = { ...asRecord(nextData.projects) };
            const existingKey = projects[projKey!] ? projKey! : projectPath;
            const projObj = { ...asRecord(projects[existingKey]) };
            const disabledSet = new Set(asStringArray(projObj.disabledMcpServers));
            if (nextEnabled) disabledSet.delete(name);
            else disabledSet.add(name);
            projObj.disabledMcpServers = [...disabledSet].sort();
            projects[existingKey] = projObj;
            nextData.projects = projects;
            await atomicWriteFile(safePath, `${JSON.stringify(nextData, null, 2)}\n`, 0o600);
            return { backupId };
          });
        },
      });
    }

    // 2c. Project shared .mcp.json servers (native disabledMcpjsonServers in .claude/settings.local.json)
    if (projMcpRes?.ok && projMcpRes.existed && projectLocalSettingsPath) {
      const sharedMcps = asRecord(projMcpRes.data.mcpServers);
      const disabledMcpjson = new Set([
        ...asStringArray(userSettingsRes.data.disabledMcpjsonServers),
        ...asStringArray(projSettingsRes?.data.disabledMcpjsonServers),
        ...asStringArray(projLocalRes?.data.disabledMcpjsonServers),
      ]);
      for (const [name, raw] of Object.entries(sharedMcps).sort(([a], [b]) => a.localeCompare(b))) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const enabled = !disabledMcpjson.has(name);
        entries.push({
          item: {
            id: `claude:mcp:project:${name}`,
            provider: "claude",
            kind: "mcp",
            name,
            displayName: name,
            scope: "project",
            projectPath,
            enabled,
            canToggle: Boolean(projLocalRes?.ok),
            readonlyReason: projLocalRes?.ok ? "" : "corrupt_config",
            mechanism: "native-config",
            restartHint: "reload-mcp",
            configPath: projectLocalSettingsPath,
            sourcePath: projectMcpJsonPath!,
            revision: projLocalRev,
            meta: { ...emptyMeta(), ...redactClaudeMcp(raw as Record<string, unknown>) },
          },
          toggle: async (nextEnabled, expectedRevision) => {
            const safePath = await assertSafeConfigFile(projectLocalSettingsPath, allowedParents);
            return store.withLock(safePath, async () => {
              if ((await fileRevision(safePath)) !== expectedRevision) throw new ExtensionOpError("conflict");
              const current = await readJsonObjectSafe(safePath);
              if (!current.ok) throw new ExtensionOpError("corrupt_config");
              const backupId = await store.createBackup(
                { provider: "claude", kind: "mcp", itemName: name, action: nextEnabled ? "enable" : "disable" },
                safePath,
              );
              const nextData = { ...current.data };
              const disabledSet = new Set(asStringArray(nextData.disabledMcpjsonServers));
              const enabledSet = new Set(asStringArray(nextData.enabledMcpjsonServers));
              if (nextEnabled) {
                disabledSet.delete(name);
                enabledSet.add(name);
              } else {
                disabledSet.add(name);
                enabledSet.delete(name);
              }
              nextData.disabledMcpjsonServers = [...disabledSet].sort();
              if (enabledSet.size > 0 || nextData.enabledMcpjsonServers !== undefined) {
                nextData.enabledMcpjsonServers = [...enabledSet].sort();
              }
              await atomicWriteFile(safePath, `${JSON.stringify(nextData, null, 2)}\n`, 0o644);
              return { backupId };
            });
          },
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Claude Code Standalone Skills
  // ---------------------------------------------------------------------------
  const seenGlobalSkillIds = new Set<string>();
  for (const sk of activeGlobalSkills) {
    const id = `claude:skill:global:${sk.dirName}`;
    seenGlobalSkillIds.add(id);
    const rev = hashStrings(["enabled", sk.dir]);
    entries.push({
      item: {
        id,
        provider: "claude",
        kind: "skill",
        name: sk.name || sk.dirName,
        displayName: sk.name || sk.dirName,
        scope: "global",
        projectPath: null,
        enabled: true,
        canToggle: true,
        readonlyReason: "",
        mechanism: "stash-dir",
        restartHint: "new-session",
        configPath: sk.dir,
        sourcePath: sk.skillMd,
        revision: rev,
        meta: { ...emptyMeta(), description: sk.description },
      },
      toggle: async (nextEnabled, expectedRevision) => {
        if (nextEnabled) return { backupId: null };
        return store.withLock(sk.dir, async () => {
          if (hashStrings(["enabled", sk.dir]) !== expectedRevision) throw new ExtensionOpError("conflict");
          const safeDir = await assertSafeSkillDir(sk.dir, globalSkillsRoot);
          await store.stashSkill("claude", "global", sk.dirName, safeDir, globalSkillsRoot);
          return { backupId: null };
        });
      },
    });
  }

  const stashedParsed = await mapConcurrent(stashedGlobalSkills, 16, async (stashed) => ({
    stashed,
    parsed: await readSkillDir(stashed.dir),
  }));
  for (const { stashed, parsed } of stashedParsed) {
    const dirName = stashed.meta.name;
    const id = `claude:skill:global:${dirName}`;
    if (seenGlobalSkillIds.has(id)) continue;
    seenGlobalSkillIds.add(id);
    const targetDir = join(globalSkillsRoot, dirName);
    const rev = hashStrings(["disabled", targetDir]);
    entries.push({
      item: {
        id,
        provider: "claude",
        kind: "skill",
        name: parsed?.name || dirName,
        displayName: parsed?.name || dirName,
        scope: "global",
        projectPath: null,
        enabled: false,
        canToggle: true,
        readonlyReason: "",
        mechanism: "stash-dir",
        restartHint: "new-session",
        configPath: targetDir,
        sourcePath: parsed?.skillMd ?? stashed.dir,
        revision: rev,
        meta: { ...emptyMeta(), description: parsed?.description ?? "" },
      },
      toggle: async (nextEnabled, expectedRevision) => {
        if (!nextEnabled) return { backupId: null };
        return store.withLock(targetDir, async () => {
          if (hashStrings(["disabled", targetDir]) !== expectedRevision) throw new ExtensionOpError("conflict");
          await store.unstashSkill("claude", "global", dirName, targetDir);
          return { backupId: null };
        });
      },
    });
  }

  // Project skills (.claude/skills/<name>) toggled via .claude/settings.local.json permissions.deny
  if (projectPath && projectLocalSettingsPath) {
    const denyRules = [
      ...asStringArray(asRecord(projSettingsRes?.data.permissions).deny),
      ...asStringArray(asRecord(projLocalRes?.data.permissions).deny),
    ];
    for (const sk of projSkills) {
      const skillName = sk.name || sk.dirName;
      const denied = denyRules.some((rule) => skillDenyMatches(rule, skillName, sk.dirName));
      entries.push({
        item: {
          id: `claude:skill:project:${sk.dirName}`,
          provider: "claude",
          kind: "skill",
          name: skillName,
          displayName: skillName,
          scope: "project",
          projectPath,
          enabled: !denied,
          canToggle: Boolean(projLocalRes?.ok),
          readonlyReason: projLocalRes?.ok ? "" : "corrupt_config",
          mechanism: "permissions-deny",
          restartHint: "new-session",
          configPath: projectLocalSettingsPath,
          sourcePath: sk.skillMd,
          revision: projLocalRev,
          meta: { ...emptyMeta(), description: sk.description },
        },
        toggle: async (nextEnabled, expectedRevision) => {
          const safePath = await assertSafeConfigFile(projectLocalSettingsPath, allowedParents);
          return store.withLock(safePath, async () => {
            if ((await fileRevision(safePath)) !== expectedRevision) throw new ExtensionOpError("conflict");
            const current = await readJsonObjectSafe(safePath);
            if (!current.ok) throw new ExtensionOpError("corrupt_config");
            const backupId = await store.createBackup(
              { provider: "claude", kind: "skill", itemName: skillName, action: nextEnabled ? "enable" : "disable" },
              safePath,
            );
            const nextData = { ...current.data };
            const perms = { ...asRecord(nextData.permissions) };
            const existingDeny = asStringArray(perms.deny).filter((rule) => !skillDenyMatches(rule, skillName, sk.dirName));
            if (!nextEnabled) existingDeny.push(`Skill(${skillName})`);
            perms.deny = existingDeny;
            nextData.permissions = perms;
            await atomicWriteFile(safePath, `${JSON.stringify(nextData, null, 2)}\n`, 0o644);
            return { backupId };
          });
        },
      });
    }
  }

  return { entries, warnings, allowedParents };
}
