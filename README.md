<div align="center">

<img src="./assets/icon.png" alt="SessionManager icon" width="96" height="96" />

# SessionManager

**Manage native Claude Code, Codex, and Antigravity sessions, subagent & swarm trees, usage analytics & heatmaps, live `/context` & `/status` telemetry, Skills, MCP servers, and agent plugins from [Paseo](https://paseo.sh).**

English · [简体中文](./README.zh-CN.md)

[![CI](https://github.com/jjayjackie/SessionManager/actions/workflows/ci.yml/badge.svg)](https://github.com/jjayjackie/SessionManager/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/jjayjackie/SessionManager)](https://github.com/jjayjackie/SessionManager/releases)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A50.13.0-6e7bff)](https://paseo.sh)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](./LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/screenshots/sessions-en-dark.png">
  <img alt="SessionManager workbench: unified projects, expandable parent-child swarm/subagent session trees, and live /context & /status inspector" src="./assets/screenshots/sessions-en-light.png" width="100%">
</picture>

<sub>Sessions workbench with expandable parent–subagent trees and live <code>/context</code> &amp; <code>/status</code> telemetry (sample data).</sub>

</div>

## Features

- 🧩 **Multi-agent native support**: manages **Claude Code**, **Codex**, and **Antigravity** sessions in one unified workbench — including native CLI sessions started outside Paseo and aborted zero-step Antigravity turns recovered from `history.jsonl`.
- 🌳 **Parent ↔ Subagent & Swarm Session Trees**: automatically nests Antigravity swarm workers, Claude Code subagents (`<sessionId>/subagents/` & legacy `agent-*.jsonl`), and Codex spawned/forked child threads under their parent coordinator sessions with expandable inline rows, search-match auto-expansion, orphan preservation, cycle protection, and zero double-counting of disk usage or telemetry.
- 📊 **Multi-agent Usage Analytics & GitHub-Style Heatmap (`Usage`)**: aggregates deduplicated requests, tokens, cache hit rate, official static reference API pricing (Claude, Codex, Antigravity + custom gateways), and per-request TTFT / `tok/s` speed strictly from local logs — featuring an anchored **Date-Time Range Picker** (presets, calendar, DST-safe bounds, live `End follows current time`), smart automatic bucketing (`≤24h` hourly, `>24h` daily, `All time` → responsive full-width **Activity Heatmap** with inline 3-provider day breakdown and multi-year tabs), unified **By-App Stacked** charts under `All` (`Cost`, `Requests`, `Tokens`), pure brand-colored single-provider bars when scoped to one agent, and bounded `Request logs` / `Vendors` / `Models` / `Projects` drill-downs.
- 🧭 **Live & Historical `/context` · `/status` Telemetry**: inspects 10-category context window breakdowns, Antigravity multi-orchestrator contexts, `tok/s` speed sparklines with stable request identity, TTFT & model/tool timing, local rate-limit snapshots, and compaction/status timelines without ever reading credentials or querying external billing APIs.
- 🎛️ **Skills, MCP & Agent Plugin Manager (`Extensions`)**: toggle native **Skills**, **MCP servers**, and **agent Plugins** across Claude Code, Codex, and Antigravity (Paseo's own plugins remain Paseo-managed and are never touched), with automatic `0600` pre-write snapshots, one-click rollback, comment-preserving TOML editing, and strict server-side secret redaction.
- 🎨 **Architectural Monochrome `All` + Pure Brand Isolation**: crisp Paseo industrial UI in light and dark modes where **All** uses calm high-contrast monochrome ink with a subtle 3-dot brand spectrum mark (eliminating both Codex green collision and competing fourth neon colors) so only **Claude Code** (terracotta `#D97757`), **Codex** (emerald `#10A37F`), and **Antigravity** (cobalt `#4285F4`) carry chromatic signal — paired with anchored dropdowns and bounded single-line truncation for long prompts.
- 🗂️ **Unified project grouping & fast search**: merges sessions sharing a working directory across all three engines, inherits live ancestor project paths for workers, searches across titles, prompts, replies, roles, paths, branches, and IDs, and supports revision-checked bulk selection.
- 📋 **One-tap resume**: copies the exact native CLI resume command (`claude --resume`, `codex resume`, or `agy --conversation`) with safe shell quoting and custom config directory env vars when needed.
- 🗑️ **Atomic recoverable Trash**: two-step preview with SHA-256 file fingerprint verification, per-host trash with atomic no-overwrite staging, `O_NOFOLLOW | O_NONBLOCK` integrity checks, byte-identical restore, partial-batch recovery notices, permanent purge, and resume-index synchronization.
- 🛡️ **Live session protection**: skips sessions held by a live Claude Code PID, an open Antigravity SQLite WAL, a running Paseo agent, or writes within the last 90 s.
- 🌐 **Multi-host native**: every scan, preview, delete, and restore executes on the selected Paseo host's daemon via official plugin RPC.

## Visual Tour

### Usage Analytics, Activity Heatmap & Date-Time Range Picker

<img alt="Composite showcase of SessionManager Usage views: KPI cards, responsive GitHub-style all-time Activity Heatmap with labeled provider shares, unified By-App stacked trend chart, anchored Date-Time Range Picker, and bounded Request Logs" src="./assets/screenshots/usage-en-dark.png" width="100%">

<sub>Composite showcase of the Usage views (the live UI displays either the Activity Heatmap or the By-App Stacked trend chart at a time): architectural monochrome <code>All</code> view with 3-dot brand spectrum mark, responsive full-width heatmap with labeled per-day provider attribution, unified By-App stacked chart, interactive date-time range picker, and bounded request logs (sample data).</sub>

### Skills, MCP Servers & Native Agent Plugins

<img alt="SessionManager Extensions tab: unified Skills, MCP servers, and agent plugins toggle workbench with redacted config inspector and 0600 pre-write snapshots" src="./assets/screenshots/extensions-en-dark.png" width="100%">

<sub>Unified Skills, MCP, and Plugins manager with comment-preserving TOML editing, server-side secret redaction, and automatic <code>0600</code> snapshots (sample data).</sub>

## Supported agents

| Agent | Discovered directories | Resume command | Moved to trash (Sessions) | Managed configs (Extensions) | Never touched |
| --- | --- | --- | --- | --- | --- |
| **Claude Code** | `$CLAUDE_CONFIG_DIR`, `~/.claude`, `~/.claude.json`, Paseo provider profiles | `claude --resume <id>` | `projects/<dir>/<id>.jsonl`, `<id>/` (incl. `subagents/`), legacy `agent-*.jsonl`, per-ID `todos/`, `file-history/`, `session-env/`, `debug/`, `tasks/`¹ | `settings.json` / `.claude/settings*.json` (`enabledPlugins`, `disabledMcpjsonServers`, `permissions.deny`), `~/.claude.json` (`projects[cwd].disabledMcpServers`, reversible `0600` top-level MCP stash), reversible global skill stash | Credentials (`.credentials.json`), `history.jsonl`, `CLAUDE.md`, `memory/`, source code, Paseo plugins |
| **Codex** | `$CODEX_HOME`, `~/.codex`, Paseo provider profiles | `codex resume <id>` | `sessions/.../rollout-...-<id>.jsonl`, `archived_sessions/rollout-...`, per-ID `tui-thread-reference-capabilities/`, `shell_snapshots/`¹ | Comment-preserving `config.toml` (`[[skills.config]]`, `[mcp_servers.<name>].enabled`, `[plugins."<id>"].enabled`) | `auth.json`, `history.jsonl`, `state_*.sqlite`, `models_cache.json`, source code, Paseo plugins |
| **Antigravity** | `$ANTIGRAVITY_DATA_DIR`, `$ANTIGRAVITY_CLI_DIR`, `~/.gemini/antigravity-cli`, `~/.gemini/antigravity`, `~/.gemini/config`, Paseo provider profiles | `agy --conversation <id>` | `conversations/<id>.db` (+ `-wal`/`-shm`), `brain/<id>/`, `annotations/<id>.pbtxt`, `presence/<id>.lock` | `~/.gemini/config/config.json` (`plugins.<dir>.enabled`), `mcp_config.json` (`disabled`), `skills.json` (`exclude`), reversible global skill stash | `settings.json`, `builtin/skills/`, `bin/`, `history.jsonl`, `conversation_summaries.db`, auth cache, source code, Paseo plugins |

¹ Retained automatically while another session record in the same root still references the same session ID.

## Install

Requires Paseo **0.13.0+**, with **Settings → Plugins → Enable plugins** turned on. Install on every host you want to manage:

```bash
paseo plugin add git:jjayjackie/SessionManager
paseo --host <url> plugin add git:jjayjackie/SessionManager   # a remote host
```

Then open **SessionManager** in the sidebar, or press <kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd>.

<details>
<summary>Install from a release archive instead</summary>

```bash
curl -fsSLO https://github.com/jjayjackie/SessionManager/releases/download/v0.4.4/SHA256SUMS.txt && \
curl -fsSLO https://github.com/jjayjackie/SessionManager/releases/download/v0.4.4/session-manager-0.4.4.tar.gz && \
shasum -a 256 -c SHA256SUMS.txt --ignore-missing && \
mkdir -p ~/paseo-plugins && \
tar -xzf session-manager-0.4.4.tar.gz -C ~/paseo-plugins && \
paseo plugin install ~/paseo-plugins/session-manager && \
paseo plugin ls   # should report "running"
```

</details>

## How deleting works

```mermaid
flowchart LR
  A[Select sessions] --> B[Host previews<br/>files + fingerprint]
  B --> C{In use?}
  C -- yes --> D[Skipped with a reason]
  C -- no --> E[Confirm]
  E --> F{Changed since preview?}
  F -- yes --> D
  F -- no --> G[Atomic claim & move to trash<br/>resume index synced]
  G --> H[Verified restore] & I[Delete permanently]
```

The trash is stored on the same host in `$PASEO_HOME/plugin-data/session-manager/trash/`. Paths are checked against a fixed per-provider allowlist, symbolic links are never followed (`O_NOFOLLOW | O_NONBLOCK`), manifests publish atomically with inventory checksums, and only one mutation runs at a time per host.

## Multiple hosts

```mermaid
flowchart LR
  App[Paseo app] -- host picker --> H1[Host A daemon<br/>scan · trash] & H2[Host B daemon<br/>scan · trash]
  H1 --- C1[(Claude · Codex · Antigravity)]
  H2 --- C2[(Claude · Codex · Antigravity)]
```

All work runs on the selected host through Paseo's plugin RPC. The plugin opens no extra ports. Data from one host is never shown for another, and an offline host keeps its last view until it reconnects.

## Development

Installs, boundary audits, type checks, linting, tests, bundling, CodeQL, packaging, and releases all run in [GitHub Actions](./.github/workflows/ci.yml) on GitHub-hosted runners. Tags `v*` publish a [release](https://github.com/jjayjackie/SessionManager/releases). Tests use isolated synthetic sessions for Claude Code, Codex, and Antigravity.

## Acknowledgements

- Built on [**Session usage**](https://paseo.sh/plugins/panrafal/session-usage) from [panrafal/paseo-plugins](https://github.com/panrafal/paseo-plugins) (MIT). Directory discovery and Paseo agent-record reading are adapted from it.
- [Paseo](https://github.com/getpaseo/paseo) and its [plugin guide](https://paseo.sh/docs/plugins), [SDK reference](https://paseo.sh/docs/plugins/reference), and [plugin registry](https://github.com/getpaseo/plugins).
- [GitHub Actions](https://docs.github.com/en/actions) for cloud-hosted verification, packaging, and releases.

## License

[MIT](./LICENSE). © panrafal (original work) and jjayjackie.
