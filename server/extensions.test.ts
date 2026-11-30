import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { compareExtensionItems, ExtensionListInputSchema } from "../shared/extensions-schema";
import { ExtensionManager } from "./extensions/service";
import type { ConfigPaths } from "./roots";

async function writeDeep(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

async function makeSandbox(): Promise<{
  base: string;
  project: string;
  paths: ConfigPaths;
  cleanup: () => Promise<void>;
}> {
  const base = await mkdtemp(join(tmpdir(), "sm-ext-test-"));
  const home = join(base, "home");
  const paseoHome = join(base, "paseo");
  const project = join(base, "work", "demo-app");
  await mkdir(home, { recursive: true });
  await mkdir(paseoHome, { recursive: true });
  await mkdir(project, { recursive: true });

  const paths: ConfigPaths = {
    home,
    paseoHome,
    claudeDir: join(home, ".claude"),
    claudeJson: join(home, ".claude.json"),
    codexDir: join(home, ".codex"),
    antigravityConfigDir: join(home, ".gemini", "config"),
    antigravityCliDir: join(home, ".gemini", "antigravity-cli"),
    antigravityLegacySkillsDir: join(home, ".gemini", "skills"),
  };

  // Seed Paseo's own plugins folder to guarantee SessionManager NEVER touches or lists Paseo plugins.
  await writeDeep(join(paseoHome, "plugins", "paseo-own-plugin", "paseo-plugin.json"), JSON.stringify({ id: "paseo-own-plugin" }));
  await writeDeep(join(paseoHome, "config.json"), JSON.stringify({ plugins: { enabled: ["paseo-own-plugin"] } }));

  return {
    base,
    project,
    paths,
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

describe("ExtensionManager (Claude Code, Codex, Antigravity)", () => {
  it("lists one row per skill across active, stashed and canonical registrations", async () => {
    const sb = await makeSandbox();
    try {
      const skill = "---\nname: shared-skill\n---\n# Sample skill\n";
      const claude = join(sb.paths.claudeDir, "skills", "shared-skill");
      const stashed = join(sb.paths.paseoHome, "plugin-data", "session-manager", "disabled-skills", "claude", "global", "shared-skill");
      await writeDeep(join(claude, "SKILL.md"), skill);
      await writeDeep(join(stashed, "skill", "SKILL.md"), skill);
      await writeDeep(join(stashed, "meta.json"), JSON.stringify({ name: "shared-skill", originalDir: claude }));

      const agySkills = join(sb.paths.antigravityConfigDir, "skills");
      const agyAlias = join(sb.paths.antigravityCliDir, "skills");
      await writeDeep(join(agySkills, "shared-skill", "SKILL.md"), skill);
      await mkdir(dirname(agyAlias), { recursive: true });
      await symlink(agySkills, agyAlias, "dir");
      await writeDeep(join(sb.paths.antigravityConfigDir, "skills.json"), JSON.stringify({ entries: [{ path: agyAlias }] }));

      const codexSkills = join(sb.paths.codexDir, "skills");
      await writeDeep(join(codexSkills, "shared-skill", "SKILL.md"), skill);
      await mkdir(join(sb.project, ".agents"), { recursive: true });
      await symlink(codexSkills, join(sb.project, ".agents", "skills"), "dir");

      const manager = new ExtensionManager({ paths: sb.paths });
      for (const provider of ["all", "codex", "antigravity", "claude", "codex", "all"] as const) {
        const { items } = await manager.list(ExtensionListInputSchema.parse({ provider, kind: "skill" }));
        assert.equal(new Set(items.map((item) => item.id)).size, items.length);
        assert.equal(items.length, provider === "all" ? 3 : 1);
        assert.ok(items.every((item) => item.enabled && (provider === "all" || item.provider === provider)));
      }
      const scoped = ExtensionListInputSchema.parse({ provider: "codex", kind: "skill", projectPath: sb.project });
      const { items } = await manager.list(scoped);
      assert.equal(items.length, 2);
      const globalSkill = items.find((item) => item.scope === "global");
      const projectSkill = items.find((item) => item.scope === "project");
      assert.ok(globalSkill && projectSkill);
      assert.notEqual(globalSkill.id, projectSkill.id);
      assert.ok(globalSkill.canToggle && projectSkill.canToggle);
      const disabled = await manager.toggle({ id: projectSkill.id, enabled: false, revision: projectSkill.revision, projectPath: sb.project });
      assert.equal(disabled.ok, true);
      const updated = await manager.list(scoped);
      assert.equal(updated.items.find((item) => item.id === projectSkill.id)?.enabled, false);
      assert.equal(updated.items.find((item) => item.id === globalSkill.id)?.enabled, true);
    } finally {
      await sb.cleanup();
    }
  });

  it("manages Claude plugins, MCPs (global shadow stash + project native), and skills while redacting secrets", async () => {
    const sb = await makeSandbox();
    try {
      const secretEnvVal = "synth-secret-env-987654";
      const secretHeaderVal = "Bearer synth-header-token-5555";
      const secretOauth = "synth-oauth-email@example.invalid";

      // Installed Claude plugin with bundled skill + MCP
      const pluginInstall = join(sb.paths.claudeDir, "plugins", "cache", "demo-mp", "helper", "1.0.0");
      await writeDeep(
        join(pluginInstall, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "helper", version: "1.0.0", description: "Helper plugin", author: { name: "Acme" } }),
      );
      await writeDeep(
        join(pluginInstall, "skills", "lint-fix", "SKILL.md"),
        "---\nname: lint-fix\ndescription: Fix lint issues\n---\n# Lint fix\n",
      );
      await writeDeep(
        join(pluginInstall, ".mcp.json"),
        JSON.stringify({ mcpServers: { bundled: { command: "npx", args: ["bundled-mcp"], env: { SECRET_KEY: secretEnvVal } } } }),
      );
      await writeDeep(
        join(sb.paths.claudeDir, "plugins", "installed_plugins.json"),
        JSON.stringify({
          version: 2,
          plugins: { "helper@demo-mp": [{ scope: "user", installPath: pluginInstall, version: "1.0.0" }] },
        }),
      );
      await writeDeep(
        join(sb.paths.claudeDir, "settings.json"),
        JSON.stringify({ model: "opus", enabledPlugins: { "helper@demo-mp": true } }),
      );
      await writeDeep(
        sb.paths.claudeJson,
        JSON.stringify({
          oauthAccount: { emailAddress: secretOauth },
          pluginUsage: { "cc-plugin-agents-md@builtin": { usageCount: 1 } },
          mcpServers: {
            remoteApi: {
              url: "https://mcp.example.com/v1/mcp?token=synth-query-secret-111",
              headers: { Authorization: secretHeaderVal },
              env: { API_TOKEN: secretEnvVal },
            },
          },
          projects: { [sb.project]: { disabledMcpServers: [] } },
        }),
      );
      await writeDeep(
        join(sb.paths.claudeDir, "skills", "global-skill", "SKILL.md"),
        "---\nname: global-skill\ndescription: Global helper skill\n---\n# Global\n",
      );
      await writeDeep(
        join(sb.project, ".claude", "skills", "proj-skill", "SKILL.md"),
        "---\nname: proj-skill\ndescription: Project workflow skill\n---\n# Project\n",
      );
      await writeDeep(
        join(sb.project, ".mcp.json"),
        JSON.stringify({ mcpServers: { repoDb: { command: "sqlite-mcp", args: ["--token", secretEnvVal] } } }),
      );

      const mgr = new ExtensionManager({ paths: sb.paths, projectPaths: () => [sb.project] });

      // 1. Global list + strict secret redaction check + never exposes Paseo plugins
      const globalList = await mgr.list(ExtensionListInputSchema.parse({}));
      const serialized = JSON.stringify(globalList);
      assert.equal(serialized.includes(secretEnvVal), false, "env secret leaked");
      assert.equal(serialized.includes(secretHeaderVal), false, "header secret leaked");
      assert.equal(serialized.includes(secretOauth), false, "oauthAccount leaked");
      assert.equal(serialized.includes("synth-query-secret-111"), false, "URL query secret leaked");
      assert.equal(serialized.includes("paseo-own-plugin"), false, "Paseo plugin must never be listed");

      const pluginItem = globalList.items.find((i) => i.provider === "claude" && i.kind === "plugin" && i.name === "helper@demo-mp")!;
      assert.ok(pluginItem);
      assert.equal(pluginItem.enabled, true);
      assert.deepEqual(pluginItem.meta.bundledSkills, ["lint-fix"]);
      assert.deepEqual(pluginItem.meta.bundledMcps, ["bundled"]);

      const builtinPlugin = globalList.items.find((i) => i.name === "cc-plugin-agents-md@builtin");
      assert.ok(builtinPlugin, "Claude @builtin plugin should be discovered");

      const remoteMcp = globalList.items.find((i) => i.provider === "claude" && i.kind === "mcp" && i.name === "remoteApi")!;
      assert.equal(remoteMcp.meta.endpoint, "https://mcp.example.com/v1/mcp");
      assert.deepEqual(remoteMcp.meta.envKeys, ["API_TOKEN"]);
      assert.deepEqual(remoteMcp.meta.headerKeys, ["Authorization"]);

      // 2. Toggle Claude plugin off -> settings.json updated preserving unknown keys
      const plugOff = await mgr.toggle({ id: pluginItem.id, enabled: false, revision: pluginItem.revision, projectPath: null });
      assert.equal(plugOff.ok, true);
      assert.equal(plugOff.item?.enabled, false);
      const settingsAfter = JSON.parse(await readFile(join(sb.paths.claudeDir, "settings.json"), "utf8")) as Record<string, unknown>;
      assert.equal(settingsAfter.model, "opus");
      assert.equal((settingsAfter.enabledPlugins as Record<string, boolean>)["helper@demo-mp"], false);

      // 3. Global Claude MCP Shadow stash disable -> re-enable restores original env & headers verbatim!
      const mcpOff = await mgr.toggle({ id: remoteMcp.id, enabled: false, revision: remoteMcp.revision, projectPath: null });
      assert.equal(mcpOff.ok, true);
      assert.equal(mcpOff.item?.enabled, false);
      const claudeJsonAfterOff = JSON.parse(await readFile(sb.paths.claudeJson, "utf8")) as Record<string, unknown>;
      assert.equal((claudeJsonAfterOff.mcpServers as Record<string, unknown>).remoteApi, undefined);
      assert.equal((claudeJsonAfterOff.oauthAccount as Record<string, string>).emailAddress, secretOauth);

      const mcpOn = await mgr.toggle({ id: remoteMcp.id, enabled: true, revision: mcpOff.item!.revision, projectPath: null });
      assert.equal(mcpOn.ok, true);
      assert.equal(mcpOn.item?.enabled, true);
      const claudeJsonRestored = JSON.parse(await readFile(sb.paths.claudeJson, "utf8")) as { mcpServers: { remoteApi: { headers: { Authorization: string }; env: { API_TOKEN: string } } } };
      assert.equal(claudeJsonRestored.mcpServers.remoteApi.headers.Authorization, secretHeaderVal);
      assert.equal(claudeJsonRestored.mcpServers.remoteApi.env.API_TOKEN, secretEnvVal);

      // 4. Global Claude standalone skill stash off & back on
      const gSkill = globalList.items.find((i) => i.provider === "claude" && i.kind === "skill" && i.name === "global-skill")!;
      const skOff = await mgr.toggle({ id: gSkill.id, enabled: false, revision: gSkill.revision, projectPath: null });
      assert.equal(skOff.ok, true);
      assert.equal(skOff.item?.enabled, false);
      const skOn = await mgr.toggle({ id: gSkill.id, enabled: true, revision: skOff.item!.revision, projectPath: null });
      assert.equal(skOn.ok, true);
      assert.equal(skOn.item?.enabled, true);

      // 5. Project scope: .mcp.json disabledMcpjsonServers + project skill permissions.deny
      const projList = await mgr.list(ExtensionListInputSchema.parse({ projectPath: sb.project }));
      const repoDb = projList.items.find((i) => i.name === "repoDb" && i.scope === "project")!;
      assert.ok(repoDb);
      assert.equal(repoDb.meta.command.includes(secretEnvVal), false);
      const repoOff = await mgr.toggle({ id: repoDb.id, enabled: false, revision: repoDb.revision, projectPath: sb.project });
      assert.equal(repoOff.ok, true);
      assert.equal(repoOff.item?.enabled, false);

      const projList2 = await mgr.list(ExtensionListInputSchema.parse({ projectPath: sb.project }));
      const projSkill = projList2.items.find((i) => i.name === "proj-skill" && i.scope === "project")!;
      assert.ok(projSkill);
      const pSkOff = await mgr.toggle({ id: projSkill.id, enabled: false, revision: projSkill.revision, projectPath: sb.project });
      assert.equal(pSkOff.ok, true);
      assert.equal(pSkOff.item?.enabled, false);
      const localSettings = JSON.parse(await readFile(join(sb.project, ".claude", "settings.local.json"), "utf8")) as {
        disabledMcpjsonServers: string[];
        permissions: { deny: string[] };
      };
      assert.deepEqual(localSettings.disabledMcpjsonServers, ["repoDb"]);
      assert.deepEqual(localSettings.permissions.deny, ["Skill(proj-skill)"]);
    } finally {
      await sb.cleanup();
    }
  });

  it("manages Codex plugins, MCPs, and skills in config.toml while preserving comments and rejecting corrupt TOML", async () => {
    const sb = await makeSandbox();
    try {
      const secretVal = "synth-codex-secret-7777";
      await writeDeep(
        join(sb.paths.codexDir, "config.toml"),
        [
          "# Codex settings",
          'model = "gpt-5.3-codex"',
          "",
          "[mcp_servers.docs]",
          'command = "docs-server"',
          `env = { "API_KEY" = "${secretVal}" }`,
          "enabled = true # keep comment",
          "",
        ].join("\n"),
      );
      await writeDeep(
        join(sb.paths.codexDir, "skills", "pdf", "SKILL.md"),
        "---\nname: pdf\ndescription: Handle PDFs\n---\n# PDF\n",
      );
      await writeDeep(
        join(sb.paths.codexDir, "plugins", "cache", "openai-curated-remote", "openai-templates", "0.1.1", ".codex-plugin", "plugin.json"),
        JSON.stringify({
          name: "openai-templates",
          version: "0.1.1",
          interface: { displayName: "Default templates", shortDescription: "Official templates", developerName: "OpenAI" },
        }),
      );

      const mgr = new ExtensionManager({ paths: sb.paths });
      const list = await mgr.list(ExtensionListInputSchema.parse({ provider: "codex" }));
      assert.equal(JSON.stringify(list).includes(secretVal), false, "Codex secret leaked");

      const plugin = list.items.find((i) => i.kind === "plugin" && i.name === "openai-templates@openai-curated-remote")!;
      assert.equal(plugin.displayName, "Default templates");
      assert.equal(plugin.enabled, true);

      const mcp = list.items.find((i) => i.kind === "mcp" && i.name === "docs")!;
      assert.deepEqual(mcp.meta.envKeys, ["API_KEY"]);

      const skill = list.items.find((i) => i.kind === "skill" && i.name === "pdf")!;

      // Sequential toggles
      const r1 = await mgr.toggle({ id: plugin.id, enabled: false, revision: plugin.revision, projectPath: null });
      assert.equal(r1.ok, true);
      assert.equal(r1.item?.enabled, false);

      const after1 = await mgr.list(ExtensionListInputSchema.parse({ provider: "codex" }));
      const mcpNow = after1.items.find((i) => i.id === mcp.id)!;
      const r2 = await mgr.toggle({ id: mcpNow.id, enabled: false, revision: mcpNow.revision, projectPath: null });
      assert.equal(r2.ok, true);

      const after2 = await mgr.list(ExtensionListInputSchema.parse({ provider: "codex" }));
      const skillNow = after2.items.find((i) => i.id === skill.id)!;
      const r3 = await mgr.toggle({ id: skillNow.id, enabled: false, revision: skillNow.revision, projectPath: null });
      assert.equal(r3.ok, true);

      const finalToml = await readFile(join(sb.paths.codexDir, "config.toml"), "utf8");
      assert.ok(finalToml.includes("# Codex settings"));
      assert.ok(finalToml.includes("enabled = false # keep comment"));
      assert.ok(finalToml.includes('[plugins."openai-templates@openai-curated-remote"]'));
      assert.ok(finalToml.includes("[[skills.config]]"));

      // Backup & rollback restores previous config.toml cleanly
      const backups = await mgr.listBackups();
      assert.ok(backups.entries.length >= 3);
      const rb = await mgr.rollback(r1.backupId!);
      assert.equal(rb.ok, true);
      const rolledToml = await readFile(join(sb.paths.codexDir, "config.toml"), "utf8");
      assert.equal(rolledToml.includes('[plugins."openai-templates@openai-curated-remote"]'), false);

      // Corrupt TOML refuses modification and emits warning
      await writeFile(join(sb.paths.codexDir, "config.toml"), '[broken\nmodel = "x"\n', "utf8");
      const corruptList = await mgr.list(ExtensionListInputSchema.parse({ provider: "codex" }));
      assert.ok(corruptList.warnings.some((w) => w.code === "corrupt_config" && w.provider === "codex"));
      const lockedPlugin = corruptList.items.find((i) => i.id === plugin.id)!;
      assert.equal(lockedPlugin.canToggle, false);
    } finally {
      await sb.cleanup();
    }
  });

  it("keeps bundled items of same-name global and project Antigravity plugins", async () => {
    const sb = await makeSandbox();
    try {
      for (const dir of [join(sb.paths.antigravityConfigDir, "plugins"), join(sb.project, ".agents", "plugins")]) {
        const plugin = join(dir, "shared");
        await writeDeep(join(plugin, "plugin.json"), JSON.stringify({ name: "shared" }));
        await writeDeep(join(plugin, "skills", "review", "SKILL.md"), "---\nname: review\n---\n# Review\n");
        await writeDeep(join(plugin, "mcp_config.json"), JSON.stringify({ mcpServers: { index: { command: "index" } } }));
      }
      const manager = new ExtensionManager({ paths: sb.paths });
      const { items } = await manager.list(ExtensionListInputSchema.parse({ provider: "antigravity", projectPath: sb.project }));
      assert.equal(items.length, 6);
      assert.equal(new Set(items.map(({ id }) => id)).size, 6);
      for (const scope of ["global", "project"]) {
        const parent = `antigravity:plugin:${scope}:shared`;
        assert.ok(items.some(({ id }) => id === parent));
        assert.deepEqual(items.filter((item) => item.meta.managedByPluginId === parent).map(({ id }) => id).sort(), [
          `antigravity:mcp:plugin:${scope}:shared:index`, `antigravity:skill:plugin:${scope}:shared:review`,
        ]);
      }
    } finally {
      await sb.cleanup();
    }
  });

  it("manages Antigravity plugins (including builtin swarm), MCPs (including 0-byte file), skills.json exclude, and global skill stash", async () => {
    const sb = await makeSandbox();
    try {
      const secretHeader = "synth-agy-bearer-3333";
      // Built-in swarm plugin (default enabled) + user plugin shipping disabled: true
      await writeDeep(
        join(sb.paths.antigravityCliDir, "builtin", "plugins", "swarm", "plugin.json"),
        JSON.stringify({ name: "swarm", displayName: "Swarm", description: "Agent swarms" }),
      );
      await writeDeep(
        join(sb.paths.antigravityConfigDir, "plugins", "custom-pack", "plugin.json"),
        JSON.stringify({ name: "custom-pack", disabled: true, description: "Custom pack" }),
      );
      // 0-byte mcp_config.json edge case first
      await writeDeep(join(sb.paths.antigravityConfigDir, "mcp_config.json"), "");
      await writeDeep(
        join(sb.paths.antigravityConfigDir, "skills", "docx", "SKILL.md"),
        "---\nname: docx\ndescription: Word docs\n---\n# Docx\n",
      );
      await writeDeep(
        join(sb.paths.antigravityCliDir, "builtin", "skills", "guide", "SKILL.md"),
        "---\nname: guide\ndescription: Built-in guide\n---\n# Guide\n",
      );
      // Manifest-declared skill via skills.json
      const sharedSkillsDir = join(sb.base, "team-skills");
      await writeDeep(join(sharedSkillsDir, "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Team deploy\n---\n# Deploy\n");
      await writeDeep(
        join(sb.paths.antigravityConfigDir, "skills.json"),
        JSON.stringify({ entries: [{ path: sharedSkillsDir }] }),
      );

      const mgr = new ExtensionManager({ paths: sb.paths });
      const list0 = await mgr.list(ExtensionListInputSchema.parse({ provider: "antigravity" }));
      assert.equal(list0.warnings.length, 0, "0-byte mcp_config.json must not produce corrupt_config warning");

      const swarm = list0.items.find((i) => i.kind === "plugin" && i.name === "swarm")!;
      assert.equal(swarm.enabled, true);
      const customPack = list0.items.find((i) => i.kind === "plugin" && i.name === "custom-pack")!;
      assert.equal(customPack.enabled, false, "plugin.json disabled: true should default to disabled");

      // Enable custom-pack via config.json override & disable swarm
      const enPack = await mgr.toggle({ id: customPack.id, enabled: true, revision: customPack.revision, projectPath: null });
      assert.equal(enPack.ok, true);
      assert.equal(enPack.item?.enabled, true);

      const list1 = await mgr.list(ExtensionListInputSchema.parse({ provider: "antigravity" }));
      const swarmNow = list1.items.find((i) => i.id === swarm.id)!;
      const disSwarm = await mgr.toggle({ id: swarmNow.id, enabled: false, revision: swarmNow.revision, projectPath: null });
      assert.equal(disSwarm.ok, true);
      assert.equal(disSwarm.item?.enabled, false);

      // Populate mcp_config.json and test native disabled toggle + secret redaction
      await writeDeep(
        join(sb.paths.antigravityConfigDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            remote: {
              serverUrl: "https://agy.example.com/mcp?api_key=synth-qs-secret",
              headers: { Authorization: secretHeader },
            },
          },
        }),
      );
      const list2 = await mgr.list(ExtensionListInputSchema.parse({ provider: "antigravity" }));
      assert.equal(JSON.stringify(list2).includes(secretHeader), false);
      assert.equal(JSON.stringify(list2).includes("synth-qs-secret"), false);
      const agyMcp = list2.items.find((i) => i.kind === "mcp" && i.name === "remote")!;
      const mcpDis = await mgr.toggle({ id: agyMcp.id, enabled: false, revision: agyMcp.revision, projectPath: null });
      assert.equal(mcpDis.ok, true);
      assert.equal(mcpDis.item?.enabled, false);
      const mcpFileAfter = JSON.parse(await readFile(join(sb.paths.antigravityConfigDir, "mcp_config.json"), "utf8")) as {
        mcpServers: { remote: { disabled?: boolean; headers: { Authorization: string } } };
      };
      assert.equal(mcpFileAfter.mcpServers.remote.disabled, true);
      assert.equal(mcpFileAfter.mcpServers.remote.headers.Authorization, secretHeader);

      // skills.json exclude toggle
      const deploySk = list2.items.find((i) => i.kind === "skill" && i.name === "deploy")!;
      const depOff = await mgr.toggle({ id: deploySk.id, enabled: false, revision: deploySk.revision, projectPath: null });
      assert.equal(depOff.ok, true);
      assert.equal(depOff.item?.enabled, false);

      // Global standalone skill stash toggle
      const docxSk = list2.items.find((i) => i.kind === "skill" && i.name === "docx")!;
      const docxOff = await mgr.toggle({ id: docxSk.id, enabled: false, revision: docxSk.revision, projectPath: null });
      assert.equal(docxOff.ok, true);
      assert.equal(docxOff.item?.enabled, false);
      const docxOn = await mgr.toggle({ id: docxSk.id, enabled: true, revision: docxOff.item!.revision, projectPath: null });
      assert.equal(docxOn.ok, true);
      assert.equal(docxOn.item?.enabled, true);

      // Built-in skill stays read-only
      const builtinSk = list2.items.find((i) => i.kind === "skill" && i.name === "guide")!;
      assert.equal(builtinSk.canToggle, false);
      const builtinAttempt = await mgr.toggle({ id: builtinSk.id, enabled: false, revision: builtinSk.revision, projectPath: null });
      assert.equal(builtinAttempt.ok, false);
      assert.equal(builtinAttempt.reason, "readonly");
    } finally {
      await sb.cleanup();
    }
  });

  it("refuses symlinked configs and detects optimistic concurrency conflicts", async () => {
    const sb = await makeSandbox();
    try {
      const outside = join(sb.base, "outside-target.json");
      await writeDeep(outside, JSON.stringify({ enabledPlugins: { "p@m": true } }));
      await mkdir(sb.paths.claudeDir, { recursive: true });
      await symlink(outside, join(sb.paths.claudeDir, "settings.json"));

      const mgr = new ExtensionManager({ paths: sb.paths });
      const list = await mgr.list(ExtensionListInputSchema.parse({ provider: "claude" }));
      const item = list.items.find((i) => i.name === "p@m")!;
      const res = await mgr.toggle({ id: item.id, enabled: false, revision: item.revision, projectPath: null });
      assert.equal(res.ok, false);
      assert.equal(res.reason, "unsafe_path");

      // Replace symlink with real file and test revision conflict
      await rm(join(sb.paths.claudeDir, "settings.json"));
      await writeDeep(join(sb.paths.claudeDir, "settings.json"), JSON.stringify({ enabledPlugins: { "p@m": true } }));
      const list2 = await mgr.list(ExtensionListInputSchema.parse({ provider: "claude" }));
      const item2 = list2.items.find((i) => i.name === "p@m")!;
      const conflict = await mgr.toggle({ id: item2.id, enabled: false, revision: "stale-rev", projectPath: null });
      assert.equal(conflict.ok, false);
      assert.equal(conflict.reason, "conflict");
    } finally {
      await sb.cleanup();
    }
  });

  it("scopes stats to selected provider, sorts by unified actionability tiers, links parent plugins, and validates stat cache", async () => {
    const sb = await makeSandbox();
    try {
      // Seed Claude: 1 plugin with 1 bundled skill + 1 global skill + 1 global MCP = 4 items
      const claudePluginDir = join(sb.paths.claudeDir, "plugins", "cache", "demo", "pack-a", "1.0.0");
      await writeDeep(join(claudePluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "Pack A", version: "1.0.0" }));
      await writeDeep(join(claudePluginDir, "skills", "aaa-bundled", "SKILL.md"), "---\nname: aaa-bundled\ndescription: Bundled skill\n---\n");
      await writeDeep(
        join(sb.paths.claudeDir, "plugins", "installed_plugins.json"),
        JSON.stringify({ version: 2, plugins: { "pack-a@demo": [{ scope: "user", installPath: claudePluginDir, version: "1.0.0" }] } }),
      );
      await writeDeep(join(sb.paths.claudeDir, "settings.json"), JSON.stringify({ enabledPlugins: { "pack-a@demo": true } }));
      await writeDeep(sb.paths.claudeJson, JSON.stringify({ mcpServers: { cMcp: { command: "mcp-a" } } }));
      await writeDeep(join(sb.paths.claudeDir, "skills", "z-global-enabled", "SKILL.md"), "---\nname: z-global-enabled\n---\n");

      // Seed Codex: 1 enabled plugin with 2 bundled skills + 1 enabled global skill + 1 disabled global skill + 1 enabled builtin skill + 1 disabled builtin skill
      const codexPluginDir = join(sb.paths.codexDir, "plugins", "cache", "curated", "templates", "0.1.0");
      await writeDeep(
        join(codexPluginDir, ".codex-plugin", "plugin.json"),
        JSON.stringify({ name: "templates", interface: { displayName: "Default templates" } }),
      );
      await writeDeep(join(codexPluginDir, "skills", "artifact-a", "SKILL.md"), "---\nname: artifact-a\n---\n");
      await writeDeep(join(codexPluginDir, "skills", "artifact-b", "SKILL.md"), "---\nname: artifact-b\n---\n");
      await writeDeep(join(sb.paths.codexDir, "skills", "user-on", "SKILL.md"), "---\nname: user-on\n---\n");
      await writeDeep(join(sb.paths.codexDir, "skills", "user-off", "SKILL.md"), "---\nname: user-off\n---\n");
      await writeDeep(join(sb.paths.codexDir, "skills", ".system", "sys-on", "SKILL.md"), "---\nname: sys-on\n---\n");
      await writeDeep(join(sb.paths.codexDir, "skills", ".system", "sys-off", "SKILL.md"), "---\nname: sys-off\n---\n");
      await writeDeep(
        join(sb.paths.codexDir, "config.toml"),
        [
          "[[skills.config]]",
          'name = "user-off"',
          "enabled = false",
          "",
          "[[skills.config]]",
          'name = "sys-off"',
          "enabled = false",
          "",
        ].join("\n"),
      );

      // Seed Antigravity: 1 enabled global skill + 1 builtin readonly skill + 1 plugin with 1 bundled skill
      await writeDeep(join(sb.paths.antigravityConfigDir, "skills", "agy-user", "SKILL.md"), "---\nname: agy-user\n---\n");
      await writeDeep(join(sb.paths.antigravityCliDir, "builtin", "skills", "agy-builtin", "SKILL.md"), "---\nname: agy-builtin\n---\n");
      const agyPluginDir = join(sb.paths.antigravityConfigDir, "plugins", "agy-pack");
      await writeDeep(join(agyPluginDir, "plugin.json"), JSON.stringify({ name: "agy-pack", displayName: "AGY Pack" }));
      await writeDeep(join(agyPluginDir, "skills", "agy-bundled", "SKILL.md"), "---\nname: agy-bundled\n---\n");

      const mgr = new ExtensionManager({ paths: sb.paths });

      // 1. Agent-scoped stats: global byProvider stays intact while total/byKind/enabled reflect selected agent.
      const allList = await mgr.list(ExtensionListInputSchema.parse({}));
      assert.deepEqual(allList.stats.byProvider, { claude: 4, codex: 7, antigravity: 4 });
      assert.equal(allList.stats.total, 15);

      const claudeList = await mgr.list(ExtensionListInputSchema.parse({ provider: "claude" }));
      assert.deepEqual(claudeList.stats.byProvider, { claude: 4, codex: 7, antigravity: 4 });
      assert.equal(claudeList.stats.total, 4);
      assert.deepEqual(claudeList.stats.byKind, { skill: 2, mcp: 1, plugin: 1 });

      const codexSkills = await mgr.list(ExtensionListInputSchema.parse({ provider: "codex", kind: "skill" }));
      assert.equal(codexSkills.stats.total, 7);
      assert.deepEqual(codexSkills.stats.byKind, { skill: 6, mcp: 0, plugin: 1 });

      // 2. Unified tiered sorting for Codex skills:
      // Enabled global -> Enabled builtin -> Disabled global -> Disabled builtin -> Plugin-bundled (readonly)
      assert.deepEqual(
        codexSkills.items.map((item) => item.name),
        ["user-on", "sys-on", "user-off", "sys-off", "artifact-a", "artifact-b"],
      );

      // Verify Antigravity skills order: Enabled global -> Enabled builtin (read-only) -> Plugin-bundled
      const agySkills = await mgr.list(ExtensionListInputSchema.parse({ provider: "antigravity", kind: "skill" }));
      assert.deepEqual(
        agySkills.items.map((item) => item.displayName),
        ["agy-user", "agy-builtin", "agy-bundled"],
      );

      // Verify shared comparator matches server ordering verbatim.
      const reSorted = [...allList.items].sort(compareExtensionItems);
      assert.deepEqual(
        reSorted.map((i) => i.id),
        allList.items.map((i) => i.id),
      );

      // 3. Every plugin-bundled skill/MCP has managedByPluginId matching an actual plugin item ID.
      const allIds = new Set(allList.items.map((item) => item.id));
      const bundledItems = allList.items.filter((item) => item.scope === "plugin");
      assert.equal(bundledItems.length, 4);
      for (const bundled of bundledItems) {
        assert.ok(bundled.meta.managedByPluginId, `expected managedByPluginId on ${bundled.id}`);
        assert.ok(allIds.has(bundled.meta.managedByPluginId!), `parent plugin ${bundled.meta.managedByPluginId} missing`);
      }

      // 4. Single-provider toggle updates cache cleanly without dropping other providers.
      const codexPlugin = allList.items.find((item) => item.provider === "codex" && item.kind === "plugin")!;
      const toggled = await mgr.toggle({ id: codexPlugin.id, enabled: false, revision: codexPlugin.revision, projectPath: null });
      assert.equal(toggled.ok, true);
      const afterToggle = await mgr.list(ExtensionListInputSchema.parse({}));
      assert.deepEqual(afterToggle.stats.byProvider, { claude: 4, codex: 7, antigravity: 4 });
      assert.equal(afterToggle.items.find((i) => i.id === codexPlugin.id)?.enabled, false);
      assert.equal(afterToggle.items.find((i) => i.name === "artifact-a")?.enabled, false);
    } finally {
      await sb.cleanup();
    }
  });
});
