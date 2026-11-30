Manage native Claude Code, Codex, and Antigravity session history, inspect multi-agent usage analytics and live/historical `/context` & `/status` telemetry, and toggle each agent's Skills, MCP servers, and native plugins on each Paseo host. Browse sessions grouped by working directory across providers, switch between All, Claude Code, Codex, and Antigravity views, search titles, prompts, replies, paths, and IDs, inspect metadata, telemetry, and disk artifacts, copy native resume commands, and move sessions to a per-host trash from which they can be restored or deleted permanently.

The plugin scans configured agent directories on the selected host:
- Claude Code: `CLAUDE_CONFIG_DIR`, `~/.claude`, `~/.claude.json`, and Paseo provider profiles.
- Codex: `CODEX_HOME`, `~/.codex`, and Paseo provider profiles.
- Antigravity: `ANTIGRAVITY_DATA_DIR`, `ANTIGRAVITY_CLI_DIR`, `~/.gemini/antigravity-cli`, `~/.gemini/antigravity`, `~/.gemini/config`, and Paseo provider profiles.

Each host runs its own scan and maintains its own trash, configuration snapshots, and disabled-item stashes under `$PASEO_HOME/plugin-data/session-manager/`. Use Paseo's host picker to switch hosts. All data remains local to each host and its connected Paseo clients.

Usage Analytics (`Usage`) and per-session `/context` + `/status` telemetry are computed read-only from native local session transcripts and databases (including streaming Claude JSONL deduplication, Codex rollout token/rate-limit snapshots, and zero-dependency protobuf decoding of Antigravity SQLite step metadata). Costs use static reference API pricing; agent credentials are never read and external billing APIs are never queried.

Session deletion moves only allowlisted per-session files: Claude transcripts, session folders, legacy subagents, and per-ID artifacts; Codex rollouts, capability markers, and shell snapshots; Antigravity conversation databases (including companion WAL files), brain directories, annotations, and presence locks. Sessions used by a live Claude Code process, an open Antigravity WAL database, a running Paseo agent, or written in the last 90 seconds cannot be deleted. Aborted zero-step Antigravity conversations recorded in `history.jsonl` are surfaced automatically, while unstarted pre-allocated shells can be revealed on demand.

Extension toggling manages only Claude Code, Codex, and Antigravity Skills, MCP servers, and native agent plugins (Paseo's own plugins are never read or modified):
- Claude Code: `enabledPlugins` in `settings.json` / `.claude/settings*.json`, project `.mcp.json` via `disabledMcpjsonServers`, per-project MCP disabling via `~/.claude.json` `projects[cwd].disabledMcpServers`, reversible 0600 shadow stash for top-level `~/.claude.json` MCP servers, project skill `permissions.deny` in `.claude/settings.local.json`, and reversible stash for standalone global skills.
- Codex: comment-preserving edits to `config.toml` (`[[skills.config]]`, `[mcp_servers.<name>].enabled`, `[plugins."<id>"].enabled`).
- Antigravity: `~/.gemini/config/config.json` (`plugins.<dir>.enabled`), `mcp_config.json` (`mcpServers.<name>.disabled`), `skills.json` (`exclude`), and reversible stash for standalone global skills.

Before writing any configuration file, the plugin checks allowlists, refuses symbolic links and malformed JSON or TOML, acquires a per-file lock, and saves a 0600 snapshot supporting one-click rollback. Secret values (environment variable values, HTTP header values, OAuth fields, and URL query tokens) are stripped on the server and never sent to the client. Agent credentials (`auth.json`, `.credentials.json`, system keyrings), shared SQLite databases, project memory, and source code are never modified.

Requires Paseo 0.13.0 or later. Supports English and Simplified Chinese following the Paseo app language. See the repository README for setup and development details.
