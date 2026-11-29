import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatTomlPath,
  parseToml,
  TomlSyntaxError,
  upsertCodexSkillConfig,
  upsertTomlTableBoolean,
} from "./toml";

describe("server/toml", () => {
  it("parses root scalars, dotted tables, quoted keys, arrays, inline tables, and array-of-tables", () => {
    const src = [
      "# Top comment",
      'model = "gpt-5.3-codex"',
      "sandbox_mode = 'workspace-write' # inline comment",
      "",
      "[features]",
      "plugins = true",
      "remote_plugin = false",
      "",
      "[mcp_servers.docs]",
      'command = "docs-mcp"',
      "args = [",
      '  "--port",',
      '  "4000", # port comment',
      "]",
      'env = { "API_KEY" = "demo-val", MODE = "ro" }',
      "enabled = true",
      "",
      '[plugins."openai-templates@openai-curated-remote"]',
      "enabled = false",
      "",
      "[[skills.config]]",
      'path = "/home/u/.codex/skills/pdf/SKILL.md"',
      "enabled = false",
      "",
      "[[skills.config]]",
      'name = "review"',
      "enabled = true",
    ].join("\n");

    const parsed = parseToml(src);
    assert.equal(parsed.model, "gpt-5.3-codex");
    assert.equal(parsed.sandbox_mode, "workspace-write");
    assert.deepEqual(parsed.features, { plugins: true, remote_plugin: false });
    const mcpServers = parsed.mcp_servers as Record<string, Record<string, unknown>>;
    assert.equal(mcpServers.docs.command, "docs-mcp");
    assert.deepEqual(mcpServers.docs.args, ["--port", "4000"]);
    assert.deepEqual(mcpServers.docs.env, { API_KEY: "demo-val", MODE: "ro" });
    const plugins = parsed.plugins as Record<string, Record<string, unknown>>;
    assert.equal(plugins["openai-templates@openai-curated-remote"].enabled, false);
    const skills = parsed.skills as { config: Array<Record<string, unknown>> };
    assert.equal(skills.config.length, 2);
    assert.equal(skills.config[0].path, "/home/u/.codex/skills/pdf/SKILL.md");
    assert.equal(skills.config[0].enabled, false);
    assert.equal(skills.config[1].name, "review");
    assert.equal(skills.config[1].enabled, true);
  });

  it("throws TomlSyntaxError on malformed input", () => {
    assert.throws(() => parseToml('[mcp_servers.broken\ncommand = "x"'), TomlSyntaxError);
    assert.throws(() => parseToml('model = "unterminated'), TomlSyntaxError);
    assert.throws(() => parseToml("not_an_assignment"), TomlSyntaxError);
  });

  it("surgically updates existing tables while preserving comments and root-level scalar order", () => {
    const src = [
      "# User Codex config",
      'model = "o3"',
      "",
      "[mcp_servers.docs] # keep header comment",
      'command = "docs-mcp"',
      "enabled = true # keep inline comment",
      "",
      '[plugins."my-plug@market"]',
      "enabled = true",
      "",
    ].join("\n");

    const afterMcp = upsertTomlTableBoolean(src, ["mcp_servers", "docs"], "enabled", false);
    assert.ok(afterMcp.includes("# User Codex config"));
    assert.ok(afterMcp.includes("enabled = false # keep inline comment"));
    assert.ok(afterMcp.indexOf('model = "o3"') < afterMcp.indexOf("[mcp_servers.docs]"));

    // Adding a brand new plugin table appends at EOF (never above root scalars).
    const afterNew = upsertTomlTableBoolean(afterMcp, ["plugins", "other@remote"], "enabled", false);
    assert.ok(afterNew.indexOf('model = "o3"') < afterNew.indexOf('[plugins."other@remote"]'));
    const reparsed = parseToml(afterNew);
    assert.equal((reparsed.mcp_servers as Record<string, Record<string, unknown>>).docs.enabled, false);
    assert.equal((reparsed.plugins as Record<string, Record<string, unknown>>)["other@remote"].enabled, false);
  });

  it("upserts [[skills.config]] entries idempotently without duplicating blocks", () => {
    const base = 'model = "o3"\n';
    const disabled = upsertCodexSkillConfig(base, { path: "/tmp/skills/pdf/SKILL.md", name: "pdf" }, false);
    const reenabled = upsertCodexSkillConfig(disabled, { path: "/tmp/skills/pdf/SKILL.md", name: "pdf" }, true);
    const parsed = parseToml(reenabled);
    const entries = (parsed.skills as { config: Array<Record<string, unknown>> }).config;
    assert.equal(entries.length, 1);
    assert.equal(entries[0].path, "/tmp/skills/pdf/SKILL.md");
    assert.equal(entries[0].enabled, true);
  });

  it("formats TOML paths quoting special characters only when needed", () => {
    assert.equal(formatTomlPath(["mcp_servers", "docs"]), "mcp_servers.docs");
    assert.equal(formatTomlPath(["plugins", "a@b.c"]), 'plugins."a@b.c"');
  });
});
