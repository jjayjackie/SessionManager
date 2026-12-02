<div align="center">

<img src="./assets/icon.png" alt="SessionManager icon" width="96" height="96" />

# SessionManager

**Manage native Claude Code, Codex, and Antigravity sessions, live Paseo Agent context & `/swarm` widgets, 5-state Paseo Agent lifecycle, rich Markdown conversation previews, usage analytics & cache-hit logs, and Skills, MCP servers, and agent plugins from [Paseo](https://paseo.sh).**

English · [简体中文](./README.zh-CN.md)

[![CI](https://github.com/jjayjackie/SessionManager/actions/workflows/ci.yml/badge.svg)](https://github.com/jjayjackie/SessionManager/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/jjayjackie/SessionManager)](https://github.com/jjayjackie/SessionManager/releases)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A50.16.0-6e7bff)](https://paseo.sh)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](./LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/screenshots/sessions-en-dark.png">
  <img alt="SessionManager Sessions workbench: 5-tab navigation bar, unified projects, expandable parent-child subagent/swarm session trees, and Rich Conversation Preview with Markdown code blocks and collapsible execution traces" src="./assets/screenshots/sessions-en-light.png" width="100%">
</picture>

<sub>Sessions workbench with 5-tab navigation, expandable parent–subagent trees, and CCSwitch &amp; Magpie-style Rich Conversation Preview (sample data).</sub>

</div>

## Features

- ⚡ **Paseo Agent Live Context Window & Session Stats**: adds a compact live composer pill (`addComposerPill`, e.g., `Ctx 23% · $0.42`) above the composer in active Paseo Agent views with a click-to-expand popover and a companion **`Context & Swarm`** agent panel (`addAgentPanel` in `workspace` and `explorer` locations) showing segmented context usage, 10-category breakdowns, orchestrator/model context, session stats, reference cost, and `tok/s` speed sparklines across **Claude Code**, **Codex**, **Antigravity (AGY)**, and custom Paseo provider profiles (`extends` chains & directory env-key hints).
- 🐝 **Antigravity Native `/swarm` Status Viewer**: displays a live `Swarm <working>/<live>` composer pill, quick popover, and dedicated Swarm card inside Paseo's Agent view whenever an Antigravity agent is in a native `/swarm` — inspecting swarm goal & task threads (`plan.json`), member roster (`members.json`) with pinned models, `Working` / `Waiting` / `Stopped` / `Killed` states, workspace modes, step counts, unread board count badges, one-click native session jumps, and recent message board posts (`board.jsonl`) via an O(1) read-only tail reader.
- 🤖 **Paseo Agent 5-State Management & Safe Archived Deletion (`Agent`)**: manages every Paseo agent on the selected host across all 5 states — **Needs input**, **Running**, **Needs review**, **Completed**, and **Archived** — with open, stop, mark-read, archive, unarchive, and native-session jump controls. Archived agents support single and multi-select bulk (**Select all archived** + **Delete selected**) permanent deletion routed strictly through Paseo's native daemon RPC (never unlinking `~/.paseo/agents` files directly), protected by frozen confirmation snapshots, exact-ID & `archivedAt` pre-flight verification, bounded batch deadlines, post-delete absence verification, and optional (on-by-default) recoverable Trash cleanup for linked native Claude Code, Codex, and Antigravity session trees (subagents & swarm workers) with active-process protection.
- 💬 **Rich Conversation Preview (CCSwitch & Magpie Style)**: full zero-omission conversation preview inside `Sessions` plus a **Full-Width Reader Modal** — featuring a zero-dependency linear-time O(N) Markdown renderer (H1–H4 headings, nested & task lists, scrollable GFM tables, fenced code blocks with language badge & copy), collapsible Magpie-style execution traces (`thinking`, `tool`, `command`, `file_change`, `commentary`, `compaction`, `error`) that unmount step observers on collapse, server-side full-session search & role/tool/error filters, single-window O(1)-memory cursor pagination, live compaction with coalesced disjoint-span hydration, and strict UTF-8 wire budgets.
- 📊 **Multi-Agent Usage Analytics, Activity Heatmap & Cache Hit % Logs (`Usage`)**: aggregates deduplicated requests, tokens, cache hit rate, official static reference API pricing, and TTFT / `tok/s` speed strictly from local logs — featuring an anchored **Date-Time Range Picker** (keyboard time entry, DST-safe bounds, live `End follows current time`), automatic hourly/daily/weekly bucketing, a responsive full-width **Activity Heatmap** for `All time`, architectural monochrome `All` By-App stacked charts vs. pure brand-colored single-provider bars, and rebalanced 12-column **Request Logs** with per-request **Hit %** and null-last `cacheHit` sorting.
- 🌳 **Native Multi-Agent Sessions & Parent ↔ Subagent / Swarm Trees (`Sessions`)**: unifies **Claude Code**, **Codex**, and **Antigravity** sessions (including external CLI runs and aborted zero-step Antigravity turns recovered from `history.jsonl`), automatically nesting subagents, forked child threads, and swarm workers under their parent sessions with inline expansion, unified project grouping, live/historical `/context` & `/status` telemetry, and shell-quoted CLI resume commands (`claude --resume`, `codex resume`, `agy --conversation`).
- 🎛️ **Skills, MCP & Native Agent Plugin Manager (`Extensions`)**: toggle native **Skills**, **MCP servers**, and **agent Plugins** across Claude Code, Codex, and Antigravity (Paseo's own plugins remain Paseo-managed and are never touched), with comment-preserving TOML editing, automatic `0600` pre-write snapshots, one-click rollback, and server-side secret redaction.
- 🗑️ **Atomic Recoverable Trash, Live Protection & Multi-Host Native (`Trash`)**: two-step SHA-256 fingerprint preview, per-host atomic no-overwrite staging, `O_NOFOLLOW | O_NONBLOCK` integrity checks, byte-identical restore, live protection (active Claude Code PIDs, open Antigravity WAL databases, running Paseo agents, or writes within 90 s), and isolated per-host plugin RPC execution.

## Visual Tour

### Paseo Agent Live Context Window, Session Stats & Antigravity `/swarm`

<img alt="Paseo Agent view with SessionManager composer pills opened into the live Context Window and Session Stats popover alongside the Antigravity native /swarm status viewer" src="./assets/screenshots/agent-widget-en-dark.png" width="100%">

<sub>Live composer pills (<code>addComposerPill</code>) above Paseo's Agent composer expanding into segmented context usage, session stats &amp; speed sparkline, alongside the Antigravity native <code>/swarm</code> goal, member roster, unread counts, and recent board posts (sample data).</sub>

### Paseo Agent 5-State Management & Safe Archived Cleanup (`Agent`)

<img alt="SessionManager Agent tab showing Paseo agents grouped across 5 states (Needs input, Running, Needs review, Completed, Archived) with archive/unarchive controls and safe archived bulk deletion" src="./assets/screenshots/agents-en-dark.png" width="100%">

<sub><code>Agent</code> tab managing host Paseo agents across Needs input, Running, Needs review, Completed, and Archived states, with safe archived single and multi-select bulk permanent deletion (sample data).</sub>

### Usage Analytics, Activity Heatmap & Cache Hit % Request Logs (`Usage`)

<img alt="SessionManager Usage view: KPI cards, GitHub-style Activity Heatmap, unified By-App stacked chart, Date-Time Range Picker, and rebalanced 12-column Request Logs with Cache Hit % column and sort" src="./assets/screenshots/usage-en-dark.png" width="100%">

<sub>Usage analytics with architectural monochrome <code>All</code> view, full-width Activity Heatmap, unified By-App stacked chart, interactive Date-Time Range Picker, and rebalanced 12-column Request Logs featuring per-request <code>Hit %</code> and null-last <code>Cache hit %</code> sorting (sample data).</sub>

### Skills, MCP Servers & Native Agent Plugins (`Extensions`)

<img alt="SessionManager Extensions tab: unified Skills, MCP servers, and agent plugins toggle workbench with redacted config inspector and 0600 pre-write snapshots" src="./assets/screenshots/extensions-en-dark.png" width="100%">

<sub>Unified Skills, MCP, and Plugins manager with comment-preserving TOML editing, server-side secret redaction, and automatic <code>0600</code> pre-write snapshots (sample data).</sub>

## Agent Widget Settings & Shortcuts

Configure live composer widgets per host under **Settings → SessionManager Preferences** (changes stream immediately via `sm.preferences.watch`):

| Setting key | Default | Description |
| --- | --- | --- |
| `showAgentContextBar` | `true` | Shows the live **Context Window & Session Stats** pill above the Paseo Agent composer (also mirrored by the `Agent composer bar` switch in the `Agents` tab). |
| `showAgentSwarmBadge` | `true` | Shows the live **Antigravity `/swarm`** status pill above the composer when an Antigravity agent is in an active `/swarm`. |

The full companion **`Context & Swarm`** panel (`addAgentPanel`, available in both `workspace` and `explorer` locations) and all Command Center shortcuts (<kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd> → *Open SessionManager*, *Open Paseo Agents*, *Open Usage Analytics*, *Open Extensions*, *Open Context Window & Swarm Panel*) stay accessible regardless of composer pill visibility.

## Supported agents

| Agent | Discovered directories | Resume command | Moved to trash (Sessions) | Managed configs (Extensions) | Never touched |
| --- | --- | --- | --- | --- | --- |
| **Claude Code** | `$CLAUDE_CONFIG_DIR`, `~/.claude`, `~/.claude.json`, Paseo provider profiles (`extends`) | `claude --resume <id>` | `projects/<dir>/<id>.jsonl`, `<id>/` (incl. `subagents/`), legacy `agent-*.jsonl`, per-ID `todos/`, `file-history/`, `session-env/`, `debug/`, `tasks/`¹ | `settings.json` / `.claude/settings*.json` (`enabledPlugins`, `disabledMcpjsonServers`, `permissions.deny`), `~/.claude.json` (`projects[cwd].disabledMcpServers`, reversible `0600` top-level MCP stash), reversible global skill stash | Credentials (`.credentials.json`), `history.jsonl`, `CLAUDE.md`, `memory/`, source code, Paseo plugins |
| **Codex** | `$CODEX_HOME`, `~/.codex`, Paseo provider profiles (`extends`) | `codex resume <id>` | `sessions/.../rollout-...-<id>.jsonl`, `archived_sessions/rollout-...`, per-ID `tui-thread-reference-capabilities/`, `shell_snapshots/`¹ | Comment-preserving `config.toml` (`[[skills.config]]`, `[mcp_servers.<name>].enabled`, `[plugins."<id>"].enabled`) | `auth.json`, `history.jsonl`, `state_*.sqlite`, `models_cache.json`, source code, Paseo plugins |
| **Antigravity** | `$ANTIGRAVITY_DATA_DIR`, `$ANTIGRAVITY_CLI_DIR`, `~/.gemini/antigravity-cli`, `~/.gemini/antigravity`, `~/.gemini/config`, Paseo provider profiles (`extends`) | `agy --conversation <id>` | `conversations/<id>.db` (+ `-wal`/`-shm`), `brain/<id>/`, `annotations/<id>.pbtxt`, `presence/<id>.lock` | `~/.gemini/config/config.json` (`plugins.<dir>.enabled`), `mcp_config.json` (`disabled`), `skills.json` (`exclude`), reversible global skill stash | `settings.json`, `builtin/skills/`, `bin/`, `history.jsonl`, `conversation_summaries.db`, auth cache, source code, Paseo plugins |

¹ Retained automatically while another session record in the same root still references the same session ID.

## Install

Requires Paseo **0.16.0+**, with **Settings → Plugins → Enable plugins** turned on. Install on every host you want to manage:

```bash
paseo plugin add git:jjayjackie/SessionManager
paseo --host <url> plugin add git:jjayjackie/SessionManager   # a remote host
```

Then open **SessionManager** in the sidebar, press <kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd>, or open any Paseo Agent to see the live composer pills and **`Context & Swarm`** panel.

<details>
<summary>Install from a release archive instead</summary>

```bash
curl -fsSLO https://github.com/jjayjackie/SessionManager/releases/download/v0.5.0/SHA256SUMS.txt && \
curl -fsSLO https://github.com/jjayjackie/SessionManager/releases/download/v0.5.0/session-manager-0.5.0.tar.gz && \
shasum -a 256 -c SHA256SUMS.txt --ignore-missing && \
mkdir -p ~/paseo-plugins && \
tar -xzf session-manager-0.5.0.tar.gz -C ~/paseo-plugins && \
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

- **Session Trash (`Sessions` / `Trash`)**: stored on the same host in `$PASEO_HOME/plugin-data/session-manager/trash/`. Paths are checked against a fixed per-provider allowlist, symbolic links are never followed (`O_NOFOLLOW | O_NONBLOCK`), manifests publish atomically with inventory checksums, and only one mutation runs at a time per host.
- **Archived Paseo Agent Deletion (`Agent`)**: strictly limited to **Archived** Paseo agents and executed exclusively via Paseo's host daemon (`delete_agent_request` with CLI fallback) using frozen confirmation snapshots, fresh server-deduplicated preview tokens, exact-ID and `archivedAt` pre-flight verification, bounded batch deadlines, and post-delete verification. Linked native Claude Code, Codex, and Antigravity session trees (including subagents and swarm workers) are optionally moved safely to recoverable Trash when checked in the confirmation dialog (never permanently erased; active/locked sessions remain protected).

## Multiple hosts

```mermaid
flowchart LR
  App[Paseo app] -- host picker --> H1[Host A daemon<br/>scan · agents · trash] & H2[Host B daemon<br/>scan · agents · trash]
  H1 --- C1[(Claude · Codex · Antigravity)]
  H2 --- C2[(Claude · Codex · Antigravity)]
```

All work runs on the selected host through Paseo's plugin RPC. The plugin opens no extra ports. Data and preferences from one host are never shown for another, and an offline host keeps its last view until it reconnects.

## Development

Installs, boundary audits, type checks, linting, tests, bundling, CodeQL, packaging, and releases all run in [GitHub Actions](./.github/workflows/ci.yml) on GitHub-hosted runners. Tags `v*` publish a [release](https://github.com/jjayjackie/SessionManager/releases). Tests use isolated synthetic sessions, agents, and swarms for Claude Code, Codex, and Antigravity.

## Acknowledgements

- Built on [**Session usage**](https://paseo.sh/plugins/panrafal/session-usage) from [panrafal/paseo-plugins](https://github.com/panrafal/paseo-plugins) (MIT). Directory discovery and Paseo agent-record reading are adapted from it.
- [Paseo](https://github.com/getpaseo/paseo) and its [plugin guide](https://paseo.sh/docs/plugins), [SDK reference](https://paseo.sh/docs/plugins/reference), and [plugin registry](https://github.com/getpaseo/plugins).
- [GitHub Actions](https://docs.github.com/en/actions) for cloud-hosted verification, packaging, and releases.

## License

[MIT](./LICENSE). © panrafal (original work) and jjayjackie.
