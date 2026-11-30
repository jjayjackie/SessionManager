import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionMeta, ExtensionWarning } from "../../shared/extensions-schema";
import { clip } from "../../shared/format";
import type { ConfigPaths } from "../roots";
import { assertSafeConfigFile, mapConcurrent, SAFE_SEGMENT } from "../safety";
import { parseToml, TomlSyntaxError, upsertCodexSkillConfig, upsertTomlTableBoolean, type TomlTable } from "../toml";
import { atomicWriteFile, bufferRevision, ExtensionOpError, fileRevision, readJsonObjectSafe, type ExtensionStore } from "./backup";
import type { AdapterScanResult, ManagedExtension } from "./claude";
import { formatCommandSummary, parseSkillFrontmatter, redactEndpoint } from "./frontmatter";

function asTable(value: unknown): TomlTable {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as TomlTable) : {};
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

interface ParsedTomlFile {
  ok: boolean;
  existed: boolean;
  raw: string;
  data: TomlTable;
  rev: string;
}

async function readTomlSafe(path: string): Promise<ParsedTomlFile> {
  let buf: Buffer;
  try {
    buf = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: true, existed: false, raw: "", data: {}, rev: "missing" };
    }
    return { ok: false, existed: true, raw: "", data: {}, rev: "unreadable" };
  }
  const rev = bufferRevision(buf);
  const raw = buf.toString("utf8");
  try {
    return { ok: true, existed: true, raw, data: parseToml(raw), rev };
  } catch (error) {
    if (error instanceof TomlSyntaxError) {
      return { ok: false, existed: true, raw, data: {}, rev };
    }
    return { ok: false, existed: true, raw, data: {}, rev };
  }
}

function redactCodexMcp(entry: TomlTable): Partial<ExtensionMeta> {
  const command = asString(entry.command);
  const url = asString(entry.url);
  const transport = url ? "http" : command ? "stdio" : "";
  const envKeys = [...new Set([...Object.keys(asTable(entry.env)), ...asStringArray(entry.env_vars)])].sort();
  const headerKeys = [
    ...new Set([
      ...Object.keys(asTable(entry.http_headers)),
      ...Object.keys(asTable(entry.env_http_headers)),
      ...(asString(entry.bearer_token_env_var) ? [asString(entry.bearer_token_env_var)] : []),
    ]),
  ].sort();
  return {
    transport,
    command: command ? formatCommandSummary(command, entry.args) : "",
    endpoint: url ? redactEndpoint(url) : "",
    envKeys,
    headerKeys,
    enabledTools: asStringArray(entry.enabled_tools),
    disabledTools: asStringArray(entry.disabled_tools),
  };
}

interface SkillDiskEntry {
  dirName: string;
  name: string;
  description: string;
  skillMd: string;
  skillMdReal: string;
}

async function scanSkillsFolder(rootDir: string): Promise<SkillDiskEntry[]> {
  let dirs;
  try {
    dirs = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates = dirs.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && SAFE_SEGMENT.test(entry.name));
  if (candidates.length === 0) return [];
  let rootReal: string | null = null;
  try {
    rootReal = await realpath(rootDir);
  } catch {
    rootReal = null;
  }
  const loaded = await mapConcurrent(candidates, 16, async (entry): Promise<SkillDiskEntry | null> => {
    const skillMd = join(rootDir, entry.name, "SKILL.md");
    try {
      const info = await lstat(skillMd);
      if (!info.isFile()) return null;
      const content = await readFile(skillMd, "utf8");
      const fm = parseSkillFrontmatter(content);
      let skillMdReal = rootReal ? join(rootReal, entry.name, "SKILL.md") : skillMd;
      if (!rootReal) {
        try {
          skillMdReal = await realpath(skillMd);
        } catch {
          // Keep logical path if realpath fails.
        }
      }
      return {
        dirName: entry.name,
        name: fm.name || entry.name,
        description: fm.description,
        skillMd,
        skillMdReal,
      };
    } catch {
      return null;
    }
  });
  return loaded.filter((item): item is SkillDiskEntry => item !== null);
}

function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

function evaluateCodexSkillEnabled(configs: unknown[], skill: SkillDiskEntry): boolean {
  let enabled = true;
  const targets = new Set([normalizePath(skill.skillMd), normalizePath(skill.skillMdReal)]);
  for (const raw of configs) {
    const cfg = asTable(raw);
    const cfgPath = asString(cfg.path);
    const cfgName = asString(cfg.name);
    const matchesPath = Boolean(cfgPath && targets.has(normalizePath(cfgPath)));
    const matchesName = Boolean(cfgName && (cfgName === skill.name || cfgName === skill.dirName));
    if ((matchesPath || matchesName) && typeof cfg.enabled === "boolean") {
      enabled = cfg.enabled;
    }
  }
  return enabled;
}

interface DiscoveredCodexPlugin {
  id: string;
  marketplace: string;
  pluginDir: string;
  displayName: string;
  description: string;
  version: string;
  author: string;
  bundledSkills: SkillDiskEntry[];
}

async function discoverCodexCachedPlugins(codexDir: string): Promise<DiscoveredCodexPlugin[]> {
  const cacheRoot = join(codexDir, "plugins", "cache");
  let marketplaces;
  try {
    marketplaces = (await readdir(cacheRoot, { withFileTypes: true })).filter((d) => d.isDirectory() && !d.name.startsWith("."));
  } catch {
    return [];
  }
  const pluginCandidates: Array<{ mpName: string; plName: string; plDir: string }> = [];
  await mapConcurrent(marketplaces, 8, async (mp) => {
    const mpDir = join(cacheRoot, mp.name);
    try {
      const plugins = await readdir(mpDir, { withFileTypes: true });
      for (const pl of plugins) {
        if (pl.isDirectory() && !pl.name.startsWith(".")) {
          pluginCandidates.push({ mpName: mp.name, plName: pl.name, plDir: join(mpDir, pl.name) });
        }
      }
    } catch {
      // Ignore unreadable marketplace cache folder.
    }
  });

  const loaded = await mapConcurrent(pluginCandidates, 12, async ({ mpName, plName, plDir }): Promise<DiscoveredCodexPlugin | null> => {
    let versions;
    try {
      versions = (await readdir(plDir, { withFileTypes: true })).filter((d) => d.isDirectory() && !d.name.startsWith("."));
    } catch {
      return null;
    }
    versions.sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
    let chosenDir = "";
    let manifestData: Record<string, unknown> = {};
    for (const ver of versions) {
      const candidate = join(plDir, ver.name);
      const manifest = await readJsonObjectSafe(join(candidate, ".codex-plugin", "plugin.json"));
      if (manifest.ok && manifest.existed) {
        chosenDir = candidate;
        manifestData = manifest.data;
        break;
      }
    }
    if (!chosenDir && versions[0]) chosenDir = join(plDir, versions[0].name);
    if (!chosenDir) return null;

    const iface = asTable(manifestData.interface);
    const auth = manifestData.author;
    const author = typeof auth === "string" ? auth : asString(asTable(auth).name) || asString(iface.developerName);
    const skillsRel = asString(manifestData.skills) || "./skills";
    const bundledSkills = await scanSkillsFolder(join(chosenDir, skillsRel));

    return {
      id: `${plName}@${mpName}`,
      marketplace: mpName,
      pluginDir: chosenDir,
      displayName: asString(iface.displayName) || asString(manifestData.name) || plName,
      description: clip(asString(iface.shortDescription) || asString(manifestData.description), 400),
      version: asString(manifestData.version) || versions[0]?.name || "",
      author,
      bundledSkills,
    };
  });
  return loaded.filter((item): item is DiscoveredCodexPlugin => item !== null);
}

/**
 * Discovers and toggles Codex native Plugins, MCP servers, and Skills directly in `config.toml`
 * while preserving comments, blank lines, and root-level scalar key order.
 */
export async function scanCodexExtensions(
  paths: ConfigPaths,
  store: ExtensionStore,
  projectPath: string | null,
): Promise<AdapterScanResult> {
  const entries: ManagedExtension[] = [];
  const warnings: ExtensionWarning[] = [];
  const allowedParents = [paths.codexDir];
  if (projectPath) allowedParents.push(projectPath, join(projectPath, ".codex"));

  const globalConfigPath = join(paths.codexDir, "config.toml");
  const projectConfigPath = projectPath ? join(projectPath, ".codex", "config.toml") : null;

  const [globalToml, projToml, cachedPlugins] = await Promise.all([
    readTomlSafe(globalConfigPath),
    projectConfigPath ? readTomlSafe(projectConfigPath) : Promise.resolve(null),
    discoverCodexCachedPlugins(paths.codexDir),
  ]);

  if (!globalToml.ok) warnings.push({ code: "corrupt_config", provider: "codex", path: globalConfigPath });
  if (projToml && !projToml.ok) warnings.push({ code: "corrupt_config", provider: "codex", path: projectConfigPath! });

  const features = asTable(globalToml.data.features);
  if (features.plugins === false || features.remote_plugin === false) {
    warnings.push({
      code: "features_disabled",
      provider: "codex",
      path: globalConfigPath,
      detail: features.plugins === false ? "features.plugins=false" : "features.remote_plugin=false",
    });
  }

  // ---------------------------------------------------------------------------
  // 1. Codex Plugins (`~/.codex/plugins/cache/...` + `[plugins."<id>"]`)
  // ---------------------------------------------------------------------------
  const configPlugins = asTable(globalToml.data.plugins);
  const pluginById = new Map<string, DiscoveredCodexPlugin>();
  for (const pl of cachedPlugins) pluginById.set(pl.id, pl);
  for (const id of Object.keys(configPlugins)) {
    if (!pluginById.has(id)) {
      const [name, marketplace = ""] = id.split("@");
      pluginById.set(id, {
        id,
        marketplace,
        pluginDir: globalConfigPath,
        displayName: name || id,
        description: "",
        version: "",
        author: "",
        bundledSkills: [],
      });
    }
  }

  for (const [id, pl] of [...pluginById.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const cfg = asTable(configPlugins[id]);
    const enabled = cfg.enabled !== false;
    const itemId = `codex:plugin:global:${id}`;
    entries.push({
      item: {
        id: itemId,
        provider: "codex",
        kind: "plugin",
        name: id,
        displayName: pl.displayName,
        scope: "global",
        projectPath: null,
        enabled,
        canToggle: globalToml.ok,
        readonlyReason: globalToml.ok ? "" : "corrupt_config",
        mechanism: "native-config",
        restartHint: "new-session",
        configPath: globalConfigPath,
        sourcePath: pl.pluginDir,
        revision: globalToml.rev,
        meta: {
          ...emptyMeta(),
          description: pl.description,
          version: pl.version,
          author: pl.author,
          marketplace: pl.marketplace,
          bundledSkills: pl.bundledSkills.map((s) => s.name),
        },
      },
      toggle: async (nextEnabled, expectedRevision) => {
        const safePath = await assertSafeConfigFile(globalConfigPath, allowedParents);
        return store.withLock(safePath, async () => {
          if ((await fileRevision(safePath)) !== expectedRevision) throw new ExtensionOpError("conflict");
          const current = await readTomlSafe(safePath);
          if (!current.ok) throw new ExtensionOpError("corrupt_config");
          const backupId = await store.createBackup(
            { provider: "codex", kind: "plugin", itemName: id, action: nextEnabled ? "enable" : "disable" },
            safePath,
          );
          const updated = upsertTomlTableBoolean(current.raw, ["plugins", id], "enabled", nextEnabled);
          await atomicWriteFile(safePath, updated, 0o600);
          return { backupId };
        });
      },
    });

    for (const sk of pl.bundledSkills) {
      entries.push({
        item: {
          id: `codex:skill:plugin:${id}:${sk.dirName}`,
          provider: "codex",
          kind: "skill",
          name: sk.name,
          displayName: sk.name,
          scope: "plugin",
          projectPath: null,
          enabled,
          canToggle: false,
          readonlyReason: "plugin_bundled",
          mechanism: "plugin-bundled",
          restartHint: "new-session",
          configPath: globalConfigPath,
          sourcePath: sk.skillMd,
          revision: globalToml.rev,
          meta: {
            ...emptyMeta(),
            description: sk.description,
            managedByPluginId: itemId,
            managedByPluginName: pl.displayName,
          },
        },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Codex MCP Servers (`[mcp_servers.<name>]` global & project)
  // ---------------------------------------------------------------------------
  const addMcpsFromToml = (
    toml: ParsedTomlFile,
    configPath: string,
    scope: "global" | "project",
    projPath: string | null,
  ) => {
    const servers = asTable(toml.data.mcp_servers);
    for (const [name, raw] of Object.entries(servers).sort(([a], [b]) => a.localeCompare(b))) {
      const table = asTable(raw);
      const enabled = table.enabled !== false;
      entries.push({
        item: {
          id: `codex:mcp:${scope}:${name}`,
          provider: "codex",
          kind: "mcp",
          name,
          displayName: name,
          scope,
          projectPath: projPath,
          enabled,
          canToggle: toml.ok,
          readonlyReason: toml.ok ? "" : "corrupt_config",
          mechanism: "native-config",
          restartHint: "new-session",
          configPath,
          sourcePath: configPath,
          revision: toml.rev,
          meta: { ...emptyMeta(), ...redactCodexMcp(table) },
        },
        toggle: async (nextEnabled, expectedRevision) => {
          const safePath = await assertSafeConfigFile(configPath, allowedParents);
          return store.withLock(safePath, async () => {
            if ((await fileRevision(safePath)) !== expectedRevision) throw new ExtensionOpError("conflict");
            const current = await readTomlSafe(safePath);
            if (!current.ok) throw new ExtensionOpError("corrupt_config");
            const backupId = await store.createBackup(
              { provider: "codex", kind: "mcp", itemName: name, action: nextEnabled ? "enable" : "disable" },
              safePath,
            );
            const updated = upsertTomlTableBoolean(current.raw, ["mcp_servers", name], "enabled", nextEnabled);
            await atomicWriteFile(safePath, updated, 0o600);
            return { backupId };
          });
        },
      });
    }
  };

  addMcpsFromToml(globalToml, globalConfigPath, "global", null);
  if (projToml && projectConfigPath) addMcpsFromToml(projToml, projectConfigPath, "project", projectPath);

  // ---------------------------------------------------------------------------
  // 3. Codex Skills (native `[[skills.config]]` in config.toml)
  // ---------------------------------------------------------------------------
  const globalSkillConfigs = Array.isArray(asTable(globalToml.data.skills).config)
    ? (asTable(globalToml.data.skills).config as unknown[])
    : [];
  const projSkillConfigs =
    projToml && Array.isArray(asTable(projToml.data.skills).config)
      ? (asTable(projToml.data.skills).config as unknown[])
      : [];
  const seenSkillIds = new Set<string>();
  const seenSkillPaths = new Set<string>();

  const addSkills = (
    skills: SkillDiskEntry[],
    scope: "global" | "project" | "builtin",
    targetToml: ParsedTomlFile,
    targetConfigPath: string,
    effectiveConfigs: unknown[],
    projPath: string | null,
  ) => {
    for (const sk of skills) {
      const id = `codex:skill:${scope}:${sk.dirName}`;
      const pathKey = `${targetConfigPath}\0${sk.skillMdReal}`;
      if (seenSkillIds.has(id) || seenSkillPaths.has(pathKey)) continue;
      seenSkillIds.add(id);
      seenSkillPaths.add(pathKey);
      const enabled = evaluateCodexSkillEnabled(effectiveConfigs, sk);
      entries.push({
        item: {
          id,
          provider: "codex",
          kind: "skill",
          name: sk.name,
          displayName: sk.name,
          scope,
          projectPath: projPath,
          enabled,
          canToggle: targetToml.ok,
          readonlyReason: targetToml.ok ? "" : "corrupt_config",
          mechanism: "native-config",
          restartHint: "new-session",
          configPath: targetConfigPath,
          sourcePath: sk.skillMd,
          revision: targetToml.rev,
          meta: { ...emptyMeta(), description: sk.description },
        },
        toggle: async (nextEnabled, expectedRevision) => {
          const safePath = await assertSafeConfigFile(targetConfigPath, allowedParents);
          return store.withLock(safePath, async () => {
            if ((await fileRevision(safePath)) !== expectedRevision) throw new ExtensionOpError("conflict");
            const current = await readTomlSafe(safePath);
            if (!current.ok) throw new ExtensionOpError("corrupt_config");
            const backupId = await store.createBackup(
              { provider: "codex", kind: "skill", itemName: sk.name, action: nextEnabled ? "enable" : "disable" },
              safePath,
            );
            const updated = upsertCodexSkillConfig(current.raw, { path: sk.skillMdReal, name: sk.name }, nextEnabled);
            await atomicWriteFile(safePath, updated, 0o600);
            return { backupId };
          });
        },
      });
    }
  };

  const [userSkills, systemSkills] = await Promise.all([
    scanSkillsFolder(join(paths.codexDir, "skills")),
    scanSkillsFolder(join(paths.codexDir, "skills", ".system")),
  ]);
  addSkills(userSkills, "global", globalToml, globalConfigPath, globalSkillConfigs, null);
  addSkills(systemSkills, "builtin", globalToml, globalConfigPath, globalSkillConfigs, null);

  if (projectPath && projToml && projectConfigPath) {
    const [projCodexSkills, projAgentsSkills] = await Promise.all([
      scanSkillsFolder(join(projectPath, ".codex", "skills")),
      scanSkillsFolder(join(projectPath, ".agents", "skills")),
    ]);
    const seen = new Set<string>();
    const combined: SkillDiskEntry[] = [];
    for (const sk of [...projCodexSkills, ...projAgentsSkills]) {
      if (seen.has(sk.dirName)) continue;
      seen.add(sk.dirName);
      combined.push(sk);
    }
    addSkills(combined, "project", projToml, projectConfigPath, [...globalSkillConfigs, ...projSkillConfigs], projectPath);
  }

  return { entries, warnings, allowedParents };
}
