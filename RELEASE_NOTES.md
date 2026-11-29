SessionManager 0.3.0 for Paseo: Skill / MCP / Plugin toggle manager for Claude Code, Codex, and Antigravity, plus Antigravity missing-session recovery and WAL improvements.

### What's New
- **Unified Extensions Manager (`Sessions | Extensions | Trash`)**:
  - Toggle native **Skills**, **MCP servers**, and **agent Plugins** for **Claude Code**, **Codex**, and **Antigravity** directly from Paseo (strictly scoped to the three agents — Paseo's own plugins are never read or touched).
  - **Claude Code**: native `enabledPlugins` (including `@builtin` plugins and bundled component links), native project `.mcp.json` (`disabledMcpjsonServers`), per-project user MCP toggle (`projects[cwd].disabledMcpServers`), reversible `0600` Shadow stash for top-level `~/.claude.json` MCPs, project skill `permissions.deny` in `.claude/settings.local.json`, and reversible stash for global standalone skills.
  - **Codex**: zero-dependency, comment-preserving surgical `config.toml` updater covering `[[skills.config]]`, `[mcp_servers.<name>].enabled`, and `[plugins."<id>"].enabled` (discovering `.codex-plugin/plugin.json` metadata).
  - **Antigravity**: native `~/.gemini/config/config.json` (`plugins.<dir>.enabled`, including built-in `swarm`), `mcp_config.json` (`disabled: true`, gracefully handling 0-byte files), `skills.json` (`exclude`), and reversible global skill stash.
  - **Safety, Redaction & Rollback**: allowlist & symlink guards, corrupt JSON/TOML write refusal, per-file serialization lock, optimistic revision conflict checks, strict server-side secret redaction (zero env values, header values, OAuth fields, or URL query tokens sent to client), and automatic `0600` pre-write snapshots with one-click rollback.
  - Added Command Center shortcut (`Open Extensions`) via `openScreen({ screenId: "manager", params: { tab: "extensions" } })`.
- **Antigravity Missing-Session Fix & Shell Controls**:
  - Reads `<root>/history.jsonl` to recover aborted 0-step conversations (such as prompts sent while region-restricted or before step 1 completed) with real prompt titles, workspace grouping, and synthesized preview.
  - Hardens `server/sqlite.ts` WAL read-only access with immutable URI fallback (`?mode=ro&immutable=1`) and pulls `conversations_fts.user_body` for short sessions without `transcript.jsonl`.
  - Adds an optional **Shells** filter toggle in the Sessions view showing unstarted pre-allocated shell counts & disk usage so users can inspect and batch-clean them on demand.
  - Includes companion `conversations/<id>.db-wal` and `.db-shm` files when moving Antigravity sessions to and from Trash.

Install: `paseo plugin add git:jjayjackie/SessionManager`, or extract the archive below on the daemon machine and run `paseo plugin install <path>`.
Verify downloads with `SHA256SUMS.txt`.
