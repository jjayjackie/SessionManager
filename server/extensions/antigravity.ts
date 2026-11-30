import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { ExtensionMeta, ExtensionWarning } from "../../shared/extensions-schema";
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
import type { AdapterScanResult, ManagedExtension } from "./claude";
import { formatCommandSummary, parseSkillFrontmatter, redactEndpoint } from "./frontmatter";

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

function redactAgyMcp(entry: Record<string, unknown>): Partial<ExtensionMeta> {
  const command = asString(entry.command);
  const url = asString(entry.serverUrl) || asString(entry.url);
  const transport = url ? "http" : command ? "stdio" : "";
  const envKeys = Object.keys(asRecord(entry.env)).sort();
  const headerKeys = Object.keys(asRecord(entry.headers)).sort();
  return {
    transport,
    command: command ? formatCommandSummary(command, entry.args) : "",
    endpoint: url ? redactEndpoint(url) : "",
    envKeys,
    headerKeys,
    enabledTools: asStringArray(entry.enabledTools),
    disabledTools: asStringArray(entry.disabledTools),
  };
}

interface DiskSkill {
  dirName: string;
  dir: string;
  name: string;
  description: string;
  skillMd: string;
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

async function listSkillsFolder(rootDir: string): Promise<DiskSkill[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && SAFE_SEGMENT.test(entry.name));
  const loaded = await mapConcurrent(candidates, 16, async (entry): Promise<DiskSkill | null> => {
    const dir = join(rootDir, entry.name);
    const parsed = await readSkillDir(dir);
    return parsed ? { dirName: entry.name, dir, name: parsed.name || entry.name, description: parsed.description, skillMd: parsed.skillMd } : null;
  });
  return loaded.filter((item): item is DiskSkill => item !== null);
}

function resolveManifestEntryPath(rawPath: string, baseDir: string, homeDir: string): string {
  if (rawPath.startsWith("~/")) return resolve(join(homeDir, rawPath.slice(2)));
  if (isAbsolute(rawPath)) return resolve(rawPath);
  return resolve(baseDir, rawPath);
}

/**
 * Discovers and toggles Antigravity native Plugins (`~/.gemini/config/config.json`),
 * MCP servers (`mcp_config.json` `disabled`), and Skills (`skills.json` `exclude` or
 * controlled stash directory for global standalone skills).
 */
export async function scanAntigravityExtensions(
  paths: ConfigPaths,
  store: ExtensionStore,
  projectPath: string | null,
): Promise<AdapterScanResult> {
  const entries: ManagedExtension[] = [];
  const warnings: ExtensionWarning[] = [];
  const allowedParents = [paths.antigravityConfigDir, paths.antigravityCliDir, paths.antigravityLegacySkillsDir];
  if (projectPath) allowedParents.push(projectPath, join(projectPath, ".agents"));

  const configJsonPath = join(paths.antigravityConfigDir, "config.json");
  const globalMcpPath = join(paths.antigravityConfigDir, "mcp_config.json");
  const globalSkillsJsonPath = join(paths.antigravityConfigDir, "skills.json");
  const projectMcpPath = projectPath ? join(projectPath, ".agents", "mcp_config.json") : null;
  const projectSkillsJsonPath = projectPath ? join(projectPath, ".agents", "skills.json") : null;

  const [configRes, globalMcpRes, globalSkillsJsonRes, projMcpRes, projSkillsJsonRes] = await Promise.all([
    readJsonObjectSafe(configJsonPath),
    readJsonObjectSafe(globalMcpPath),
    readJsonObjectSafe(globalSkillsJsonPath),
    projectMcpPath ? readJsonObjectSafe(projectMcpPath) : Promise.resolve(null),
    projectSkillsJsonPath ? readJsonObjectSafe(projectSkillsJsonPath) : Promise.resolve(null),
  ]);

  if (!configRes.ok) warnings.push({ code: "corrupt_config", provider: "antigravity", path: configJsonPath });
  if (!globalMcpRes.ok) warnings.push({ code: "corrupt_config", provider: "antigravity", path: globalMcpPath });
  if (!globalSkillsJsonRes.ok) warnings.push({ code: "corrupt_config", provider: "antigravity", path: globalSkillsJsonPath });
  if (projMcpRes && !projMcpRes.ok) warnings.push({ code: "corrupt_config", provider: "antigravity", path: projectMcpPath! });
  if (projSkillsJsonRes && !projSkillsJsonRes.ok) warnings.push({ code: "corrupt_config", provider: "antigravity", path: projectSkillsJsonPath! });

  const configRev = configRes.rev;
  const globalMcpRev = globalMcpRes.rev;
  const projMcpRev = projMcpRes?.rev ?? "missing";

  // ---------------------------------------------------------------------------
  // 1. Antigravity Plugins (global, workspace, and built-in e.g. swarm)
  // ---------------------------------------------------------------------------
  const configPluginsMap = asRecord(configRes.data.plugins);
  const pluginRoots: Array<{ dir: string; scope: "global" | "project" | "builtin"; projPath: string | null }> = [
    { dir: join(paths.antigravityConfigDir, "plugins"), scope: "global", projPath: null },
    { dir: join(paths.antigravityCliDir, "builtin", "plugins"), scope: "builtin", projPath: null },
  ];
  if (projectPath) {
    pluginRoots.push({ dir: join(projectPath, ".agents", "plugins"), scope: "project", projPath: projectPath });
  }

  const pluginRootListings = await Promise.all(
    pluginRoots.map(async (root) => {
      try {
        return { root, dirEntries: await readdir(root.dir, { withFileTypes: true }) };
      } catch {
        return { root, dirEntries: [] };
      }
    }),
  );

  const seenPluginDirs = new Set<string>();
  const pluginTargets: Array<{ root: (typeof pluginRoots)[number]; pluginDirName: string; pluginDir: string }> = [];
  for (const { root, dirEntries } of pluginRootListings) {
    for (const dirEntry of dirEntries) {
      if (!dirEntry.isDirectory() || dirEntry.name.startsWith(".") || !SAFE_SEGMENT.test(dirEntry.name)) continue;
      const pluginDirName = dirEntry.name;
      const dedupeKey = `${root.scope}:${pluginDirName}`;
      if (seenPluginDirs.has(dedupeKey)) continue;
      seenPluginDirs.add(dedupeKey);
      pluginTargets.push({ root, pluginDirName, pluginDir: join(root.dir, pluginDirName) });
    }
  }

  const pluginEntryGroups = await mapConcurrent(pluginTargets, 12, async ({ root, pluginDirName, pluginDir }): Promise<ManagedExtension[]> => {
    const manifestPath = join(pluginDir, "plugin.json");
    const bundledMcpPath = join(pluginDir, "mcp_config.json");
    const manifestRes = await readJsonObjectSafe(manifestPath);
    if (!manifestRes.ok || !manifestRes.existed) return [];

    const [bundledSkills, bundledMcpRes] = await Promise.all([
      listSkillsFolder(join(pluginDir, "skills")),
      readJsonObjectSafe(bundledMcpPath),
    ]);

    const group: ManagedExtension[] = [];
    const manifest = manifestRes.data;
    const displayName = asString(manifest.displayName) || asString(manifest.name) || pluginDirName;
    const description = clip(asString(manifest.description), 400);
    const version = asString(manifest.version);
    const auth = manifest.author;
    const author = typeof auth === "string" ? auth : asString(asRecord(auth).name);

    // Precedence: ~/.gemini/config/config.json wins over plugin.json `disabled: true`.
    const cfgEntry = asRecord(configPluginsMap[pluginDirName]);
    const enabled = typeof cfgEntry.enabled === "boolean" ? cfgEntry.enabled : manifest.disabled !== true;

    const bundledMcpServers = bundledMcpRes.ok ? asRecord(bundledMcpRes.data.mcpServers) : {};
    const bundledMcpNames = Object.keys(bundledMcpServers).sort();

    const itemId = `antigravity:plugin:${root.scope}:${pluginDirName}`;
    group.push({
      item: {
        id: itemId,
        provider: "antigravity",
        kind: "plugin",
        name: pluginDirName,
        displayName,
        scope: root.scope,
        projectPath: root.projPath,
        enabled,
        canToggle: configRes.ok,
        readonlyReason: configRes.ok ? "" : "corrupt_config",
        mechanism: "native-config",
        restartHint: "new-session",
        configPath: configJsonPath,
        sourcePath: manifestPath,
        revision: configRev,
        meta: {
          ...emptyMeta(),
          description,
          version,
          author,
          bundledSkills: bundledSkills.map((s) => s.name),
          bundledMcps: bundledMcpNames,
        },
      },
      toggle: async (nextEnabled, expectedRevision) => {
        const safePath = await assertSafeConfigFile(configJsonPath, allowedParents);
        return store.withLock(safePath, async () => {
          if ((await fileRevision(safePath)) !== expectedRevision) throw new ExtensionOpError("conflict");
          const current = await readJsonObjectSafe(safePath);
          if (!current.ok) throw new ExtensionOpError("corrupt_config");
          const backupId = await store.createBackup(
            { provider: "antigravity", kind: "plugin", itemName: pluginDirName, action: nextEnabled ? "enable" : "disable" },
            safePath,
          );
          const nextData = { ...current.data };
          const plugins = { ...asRecord(nextData.plugins) };
          plugins[pluginDirName] = { ...asRecord(plugins[pluginDirName]), enabled: nextEnabled };
          nextData.plugins = plugins;
          await atomicWriteFile(safePath, `${JSON.stringify(nextData, null, 2)}\n`, 0o644);
          return { backupId };
        });
      },
    });

    for (const sk of bundledSkills) {
      group.push({
        item: {
          id: `antigravity:skill:plugin:${root.scope}:${pluginDirName}:${sk.dirName}`,
          provider: "antigravity",
          kind: "skill",
          name: `${pluginDirName}:${sk.name}`,
          displayName: sk.name,
          scope: "plugin",
          projectPath: root.projPath,
          enabled,
          canToggle: false,
          readonlyReason: "plugin_bundled",
          mechanism: "plugin-bundled",
          restartHint: "new-session",
          configPath: configJsonPath,
          sourcePath: sk.skillMd,
          revision: configRev,
          meta: {
            ...emptyMeta(),
            description: sk.description,
            managedByPluginId: itemId,
            managedByPluginName: displayName,
          },
        },
      });
    }

    for (const mName of bundledMcpNames) {
      const mVal = asRecord(bundledMcpServers[mName]);
      group.push({
        item: {
          id: `antigravity:mcp:plugin:${root.scope}:${pluginDirName}:${mName}`,
          provider: "antigravity",
          kind: "mcp",
          name: mName,
          displayName: mName,
          scope: "plugin",
          projectPath: root.projPath,
          enabled: enabled && mVal.disabled !== true,
          canToggle: false,
          readonlyReason: "plugin_bundled",
          mechanism: "plugin-bundled",
          restartHint: "new-session",
          configPath: configJsonPath,
          sourcePath: bundledMcpPath,
          revision: configRev,
          meta: {
            ...emptyMeta(),
            ...redactAgyMcp(mVal),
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
  // 2. Antigravity MCP Servers (`mcp_config.json` `disabled: true | false`)
  // ---------------------------------------------------------------------------
  const addMcpsFromFile = (
    res: Awaited<ReturnType<typeof readJsonObjectSafe>>,
    mcpPath: string,
    rev: string,
    scope: "global" | "project",
    projPath: string | null,
  ) => {
    if (!res.ok) return;
    const servers = asRecord(res.data.mcpServers);
    for (const [name, raw] of Object.entries(servers).sort(([a], [b]) => a.localeCompare(b))) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const enabled = entry.disabled !== true;
      entries.push({
        item: {
          id: `antigravity:mcp:${scope}:${name}`,
          provider: "antigravity",
          kind: "mcp",
          name,
          displayName: name,
          scope,
          projectPath: projPath,
          enabled,
          canToggle: true,
          readonlyReason: "",
          mechanism: "native-config",
          restartHint: "reload-mcp",
          configPath: mcpPath,
          sourcePath: mcpPath,
          revision: rev,
          meta: { ...emptyMeta(), ...redactAgyMcp(entry) },
        },
        toggle: async (nextEnabled, expectedRevision) => {
          const safePath = await assertSafeConfigFile(mcpPath, allowedParents);
          return store.withLock(safePath, async () => {
            if ((await fileRevision(safePath)) !== expectedRevision) throw new ExtensionOpError("conflict");
            const current = await readJsonObjectSafe(safePath);
            if (!current.ok) throw new ExtensionOpError("corrupt_config");
            const backupId = await store.createBackup(
              { provider: "antigravity", kind: "mcp", itemName: name, action: nextEnabled ? "enable" : "disable" },
              safePath,
            );
            const nextData = { ...current.data };
            const nextServers = { ...asRecord(nextData.mcpServers) };
            const serverObj = { ...asRecord(nextServers[name]) };
            if (nextEnabled) delete serverObj.disabled;
            else serverObj.disabled = true;
            nextServers[name] = serverObj;
            nextData.mcpServers = nextServers;
            await atomicWriteFile(safePath, `${JSON.stringify(nextData, null, 2)}\n`, 0o600);
            return { backupId };
          });
        },
      });
    }
  };

  addMcpsFromFile(globalMcpRes, globalMcpPath, globalMcpRev, "global", null);
  if (projMcpRes && projectMcpPath) addMcpsFromFile(projMcpRes, projectMcpPath, projMcpRev, "project", projectPath);

  // ---------------------------------------------------------------------------
  // 3. Antigravity Skills (all buckets, manifests, builtin, and project loaded concurrently)
  // ---------------------------------------------------------------------------
  const globalSkillBuckets: Array<{ bucket: string; root: string }> = [
    { bucket: "config", root: join(paths.antigravityConfigDir, "skills") },
    { bucket: "cli", root: join(paths.antigravityCliDir, "skills") },
    { bucket: "legacy", root: paths.antigravityLegacySkillsDir },
  ];

  const loadManifestEntries = async (
    res: Awaited<ReturnType<typeof readJsonObjectSafe>>,
    manifestPath: string,
    baseDir: string,
    scope: "global" | "project",
    projPath: string | null,
  ): Promise<ManagedExtension[]> => {
    if (!res.ok || !res.existed) return [];
    const rev = res.rev;
    const list = Array.isArray(res.data.entries) ? res.data.entries : [];
    const groups = await mapConcurrent(list, 8, async (rawEntry, idx): Promise<ManagedExtension[]> => {
      const entry = asRecord(rawEntry);
      const rawPath = asString(entry.path);
      if (!rawPath) return [];
      const entryDir = resolveManifestEntryPath(rawPath, baseDir, paths.home);
      const excludeSet = new Set(asStringArray(entry.exclude));
      const skills = await listSkillsFolder(entryDir);
      return skills.map((sk) => {
        const excluded = excludeSet.has(sk.dirName) || excludeSet.has(sk.name);
        return {
          item: {
            id: `antigravity:skill:manifest:${scope}:${idx}:${sk.dirName}`,
            provider: "antigravity",
            kind: "skill",
            name: sk.name,
            displayName: sk.name,
            scope,
            projectPath: projPath,
            enabled: !excluded,
            canToggle: true,
            readonlyReason: "",
            mechanism: "native-exclude",
            restartHint: "reload-skills",
            configPath: manifestPath,
            sourcePath: sk.skillMd,
            revision: rev,
            meta: { ...emptyMeta(), description: sk.description },
          },
          toggle: async (nextEnabled, expectedRevision) => {
            const safePath = await assertSafeConfigFile(manifestPath, allowedParents);
            return store.withLock(safePath, async () => {
              if ((await fileRevision(safePath)) !== expectedRevision) throw new ExtensionOpError("conflict");
              const current = await readJsonObjectSafe(safePath);
              if (!current.ok) throw new ExtensionOpError("corrupt_config");
              const backupId = await store.createBackup(
                { provider: "antigravity", kind: "skill", itemName: sk.dirName, action: nextEnabled ? "enable" : "disable" },
                safePath,
              );
              const nextData = { ...current.data };
              const nextEntries = Array.isArray(nextData.entries) ? [...nextData.entries] : [];
              const target = { ...asRecord(nextEntries[idx]) };
              const excludes = new Set(asStringArray(target.exclude));
              if (nextEnabled) {
                excludes.delete(sk.dirName);
                excludes.delete(sk.name);
              } else {
                excludes.add(sk.dirName);
              }
              if (excludes.size > 0) target.exclude = [...excludes].sort();
              else delete target.exclude;
              nextEntries[idx] = target;
              nextData.entries = nextEntries;
              await atomicWriteFile(safePath, `${JSON.stringify(nextData, null, 2)}\n`, 0o644);
              return { backupId };
            });
          },
        };
      });
    });
    return groups.flat();
  };

  const [bucketResults, globalManifestEntries, projManifestEntries, builtinSkills, projectSkills] = await Promise.all([
    Promise.all(
      globalSkillBuckets.map(async ({ bucket, root }) => {
        const [activeSkills, stashedRaw] = await Promise.all([listSkillsFolder(root), store.listStashedSkills("antigravity", bucket)]);
        const stashedSkills = await mapConcurrent(stashedRaw, 16, async (stashed) => ({
          stashed,
          parsed: await readSkillDir(stashed.dir),
        }));
        return { bucket, root, activeSkills, stashedSkills };
      }),
    ),
    loadManifestEntries(globalSkillsJsonRes, globalSkillsJsonPath, paths.antigravityConfigDir, "global", null),
    projSkillsJsonRes && projectSkillsJsonPath && projectPath
      ? loadManifestEntries(projSkillsJsonRes, projectSkillsJsonPath, projectPath, "project", projectPath)
      : Promise.resolve([]),
    listSkillsFolder(join(paths.antigravityCliDir, "builtin", "skills")),
    projectPath ? listSkillsFolder(join(projectPath, ".agents", "skills")) : Promise.resolve([]),
  ]);

  const seenGlobalSkillKeys = new Set<string>();
  for (const { bucket, root, activeSkills, stashedSkills } of bucketResults) {
    for (const sk of activeSkills) {
      const id = `antigravity:skill:global:${bucket}:${sk.dirName}`;
      seenGlobalSkillKeys.add(id);
      const rev = hashStrings(["enabled", sk.dir]);
      entries.push({
        item: {
          id,
          provider: "antigravity",
          kind: "skill",
          name: sk.name,
          displayName: sk.name,
          scope: "global",
          projectPath: null,
          enabled: true,
          canToggle: true,
          readonlyReason: "",
          mechanism: "stash-dir",
          restartHint: "reload-skills",
          configPath: sk.dir,
          sourcePath: sk.skillMd,
          revision: rev,
          meta: { ...emptyMeta(), description: sk.description },
        },
        toggle: async (nextEnabled, expectedRevision) => {
          if (nextEnabled) return { backupId: null };
          return store.withLock(sk.dir, async () => {
            if (hashStrings(["enabled", sk.dir]) !== expectedRevision) throw new ExtensionOpError("conflict");
            const safeDir = await assertSafeSkillDir(sk.dir, root);
            await store.stashSkill("antigravity", bucket, sk.dirName, safeDir, root);
            return { backupId: null };
          });
        },
      });
    }

    for (const { stashed, parsed } of stashedSkills) {
      const dirName = stashed.meta.name;
      const id = `antigravity:skill:global:${bucket}:${dirName}`;
      if (seenGlobalSkillKeys.has(id)) continue;
      const targetDir = join(root, dirName);
      const rev = hashStrings(["disabled", targetDir]);
      entries.push({
        item: {
          id,
          provider: "antigravity",
          kind: "skill",
          name: parsed?.name || dirName,
          displayName: parsed?.name || dirName,
          scope: "global",
          projectPath: null,
          enabled: false,
          canToggle: true,
          readonlyReason: "",
          mechanism: "stash-dir",
          restartHint: "reload-skills",
          configPath: targetDir,
          sourcePath: parsed?.skillMd ?? stashed.dir,
          revision: rev,
          meta: { ...emptyMeta(), description: parsed?.description ?? "" },
        },
        toggle: async (nextEnabled, expectedRevision) => {
          if (!nextEnabled) return { backupId: null };
          return store.withLock(targetDir, async () => {
            if (hashStrings(["disabled", targetDir]) !== expectedRevision) throw new ExtensionOpError("conflict");
            await store.unstashSkill("antigravity", bucket, dirName, targetDir);
            return { backupId: null };
          });
        },
      });
    }
  }

  entries.push(...globalManifestEntries, ...projManifestEntries);

  // 3c. Built-in Antigravity skills (read-only)
  for (const sk of builtinSkills) {
    entries.push({
      item: {
        id: `antigravity:skill:builtin:${sk.dirName}`,
        provider: "antigravity",
        kind: "skill",
        name: sk.name,
        displayName: sk.name,
        scope: "builtin",
        projectPath: null,
        enabled: true,
        canToggle: false,
        readonlyReason: "builtin",
        mechanism: "readonly",
        restartHint: "immediate",
        configPath: sk.dir,
        sourcePath: sk.skillMd,
        revision: "builtin",
        meta: { ...emptyMeta(), description: sk.description },
      },
    });
  }

  // 3d. Project .agents/skills/ (read-only by default so Git working trees are never dirtied unexpectedly)
  if (projectPath) {
    for (const sk of projectSkills) {
      entries.push({
        item: {
          id: `antigravity:skill:project:${sk.dirName}`,
          provider: "antigravity",
          kind: "skill",
          name: sk.name,
          displayName: sk.name,
          scope: "project",
          projectPath,
          enabled: true,
          canToggle: false,
          readonlyReason: "project_git_readonly",
          mechanism: "readonly",
          restartHint: "reload-skills",
          configPath: sk.dir,
          sourcePath: sk.skillMd,
          revision: "project-readonly",
          meta: { ...emptyMeta(), description: sk.description },
        },
      });
    }
  }

  const skillPaths = new Set<string>();
  const unique = await mapConcurrent(entries, 16, async (entry) => ({
    entry,
    path: entry.item.kind === "skill" ? await realpath(entry.item.sourcePath).catch(() => entry.item.sourcePath) : null,
  }));
  return {
    entries: unique.flatMap(({ entry, path }) => {
      // A project registration has a different toggle target from the global installation.
      const key = path === null ? null : JSON.stringify([entry.item.projectPath, path]);
      if (key === null) return [entry];
      if (skillPaths.has(key)) return [];
      skillPaths.add(key);
      return [entry];
    }),
    warnings, allowedParents,
  };
}
