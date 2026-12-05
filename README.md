<div align="center">

<img src="./assets/icon.png" alt="SessionManager icon" width="96" height="96" />

# SessionManager

**Manage native Claude Code, Codex, and Antigravity sessions, customizable auto-splitting Paseo Agent composer pills & `/swarm` widgets, 3-pane Paseo `Agent` management with cascade Trash cleanup, rich Markdown conversation previews, usage analytics & cache-hit logs, and Skills, MCP servers, and agent plugins from [Paseo](https://paseo.sh).**

English · [简体中文](./README.zh-CN.md)

[![CI](https://github.com/jjayjackie/SessionManager/actions/workflows/ci.yml/badge.svg)](https://github.com/jjayjackie/SessionManager/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/jjayjackie/SessionManager)](https://github.com/jjayjackie/SessionManager/releases)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A50.16.0-6e7bff)](https://paseo.sh)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](./LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/screenshots/sessions-en-dark.png">
  <img alt="SessionManager Sessions workbench: 5-tab navigation bar (Sessions, Agent, Usage, Extensions, Trash), unified projects, expandable parent-child subagent/swarm session trees, and Rich Conversation Preview with Markdown code blocks and collapsible execution traces" src="./assets/screenshots/sessions-en-light.png" width="100%">
</picture>

<sub>Sessions workbench with <code>Sessions | Agent | Usage | Extensions | Trash</code> navigation, expandable parent–subagent/swarm trees, and CCSwitch &amp; Magpie-style Rich Conversation Preview (sample data).</sub>

</div>

## Features

- ⚡ **Customizable Auto-Splitting Companion Composer Pills**: adds a dynamic `currentColor` radial SVG context ring and 6 customizable live metrics above the Paseo Agent composer (`pillShowContextSize` & `pillShowSpeed` default ON → e.g. `236k · 44 tok/s`; `pillShowContextPercent`, `pillShowCacheHit`, `pillShowCost`, `pillShowTotalTokens` default OFF), automatically bin-packing and splitting across 1–3 companion pills (`session-context`, `session-context-stats`, `session-context-cost`) to eliminate `...` clipping under Paseo's 160px pill cap, complete with a WYSIWYG live preview in **Settings → SessionManager Preferences** across **Claude Code**, **Codex**, **Antigravity (AGY)**, and custom Paseo provider profiles (`extends` chains & directory env-key hints).
- 🪟 **Single-Scroll Popovers, Liquid-Glass `+` FAB & Dual Full-Panel Mode**: clean single-scroll Context & Swarm popovers (redundant footer bars and double scrollbars removed) featuring a floating bottom-right translucent **liquid-glass circular `+` FAB** on web (1-tap top-right `+` on native) that opens full telemetry or Swarm details in user-selectable **In-Chat Overlay Modal** (`modal`, default) or **Right Explorer Sidebar** (`explorer`) mode (`fullPanelMode`), alongside dedicated **`Context & Stats`** and **`Swarm`** companion agent panels (`addAgentPanel` in `explorer` and `workspace` locations) showing 10-category context breakdowns, orchestrator/model context, session stats, reference cost, and `tok/s` speed sparklines.
- 🐝 **Antigravity Native `/swarm` Status Viewer**: displays a conditional live `Swarm <working>/<live>` composer pill, single-scroll popover with liquid-glass `+` FAB, and dedicated **`Swarm`** panel whenever an Antigravity agent is in a native `/swarm` — inspecting swarm goal & task threads (`plan.json`), member roster (`members.json`) with pinned models, `Working` / `Waiting` / `Stopped` / `Killed` states, workspace modes, step counts, unread board count badges, one-click native session jumps, and recent message board posts (`board.jsonl`) via an O(1) read-only tail reader.
- 🤖 **3-Pane `Agent` Master-Detail Workbench & Cascade Native Session Cleanup (`Agent`)**: top tabs ordered **Sessions | Agent | Usage | Extensions | Trash (N)** (no count badge on `Agent`), organized into a calm 3-pane layout — Left **`Projects`** sidebar | Center clean **`Agent`** rows (no repetitive row-end button walls) | Right **`AgentDetailPane`** (modal on narrow screens) with a grouped Action Strip (`Open`, `Stop`, `Mark read`, `Archive` / `Unarchive`, `View session`, `Delete permanently`) and copyable Metadata Card. A streamlined 2-row toolbar pairs Provider + Search on Row 1 with Status / Sort / Per-page dropdowns + **Select all archived** + **Delete selected archived** on Row 2 (redundant archived banner, duplicate composer telemetry switch, and `Purge all archived` removed), with Web `SearchBox` focus-outline overlap fixed across all views.
- 🧹 **Cascade Native Session Tree Deletion (Claude Code, Codex, Antigravity)**: permanent deletion of archived Paseo agents runs strictly through Paseo's native daemon RPC (never unlinking `~/.paseo/agents` directly) and now defaults in the UI (`deleteSessions: true`; safe `false` default on legacy RPC) to moving linked native session trees (main session + embedded/standalone subagents + Antigravity native `/swarm` members) safely into recoverable Trash — backed by fresh server-deduplicated preview (`sm.agents.preview-delete` with `treesByRootKey` + server-side `previewToken`), strict canonical profile-root matching, commit / pre-rename / post-claim liveness & writer-lock guards (fail-closed on unreadable locks/DBs), durable `operationId` + `sm.agents.delete-status` recovery, deadline-bounded read-only preparation, and incremental catalog updates with coalesced assembly.
- 💬 **Rich Conversation Preview (CCSwitch & Magpie Style)**: full zero-omission conversation preview inside `Sessions` plus a **Full-Width Reader Modal** — featuring a zero-dependency linear-time O(N) Markdown renderer (H1–H4 headings, nested & task lists, scrollable GFM tables, fenced code blocks with language badge & copy), collapsible Magpie-style execution traces (`thinking`, `tool`, `command`, `file_change`, `commentary`, `compaction`, `error`) that unmount step observers on collapse, server-side full-session search & role/tool/error filters, single-window O(1)-memory cursor pagination, live compaction with coalesced disjoint-span hydration, and strict UTF-8 wire budgets.
- 📊 **Multi-Agent Usage Analytics, Activity Heatmap & Cache Hit % Logs (`Usage`)**: aggregates deduplicated requests, tokens, cache hit rate, official static reference API pricing, and TTFT / `tok/s` speed strictly from local logs — featuring an anchored **Date-Time Range Picker** (keyboard time entry, DST-safe bounds, live `End follows current time`), automatic hourly/daily/weekly bucketing, a responsive full-width **Activity Heatmap** for `All time`, architectural monochrome `All` By-App stacked charts vs. pure brand-colored single-provider bars, and rebalanced 12-column **Request Logs** with per-request **Hit %** and null-last `cacheHit` sorting.
- 🌳 **Native Multi-Agent Sessions & Parent ↔ Subagent / Swarm Trees (`Sessions`)**: unifies **Claude Code**, **Codex**, and **Antigravity** sessions (including external CLI runs and aborted zero-step Antigravity turns recovered from `history.jsonl`), automatically nesting subagents, forked child threads, and swarm workers under their parent sessions with inline expansion, unified project grouping, live/historical `/context` & `/status` telemetry, and shell-quoted CLI resume commands (`claude --resume`, `codex resume`, `agy --conversation`).
- 🎛️ **Skills, MCP & Native Agent Plugin Manager (`Extensions`)**: toggle native **Skills**, **MCP servers**, and **agent Plugins** across Claude Code, Codex, and Antigravity (Paseo's own plugins remain Paseo-managed and are never touched), with comment-preserving TOML editing, automatic `0600` pre-write snapshots, one-click rollback, and server-side secret redaction.
- 🗑️ **Atomic Recoverable Trash, Live Protection & Multi-Host Native (`Trash`)**: two-step SHA-256 fingerprint preview, per-host atomic no-overwrite staging, `O_NOFOLLOW | O_NONBLOCK` integrity checks, byte-identical restore, live protection (active Claude Code PIDs, open Antigravity WAL databases, running Paseo agents, or writes within 90 s), and isolated per-host plugin RPC execution.

## Visual Tour

### Auto-Splitting Composer Pills, Liquid-Glass `+` FAB Popover & In-Chat Full-Panel Modal

<img alt="Paseo Agent view showing SessionManager auto-splitting companion composer pills with dynamic radial SVG context ring, single-scroll Context & Stats popover with bottom-right liquid-glass + FAB, and the In-Chat Full-Panel Modal displaying Context & Stats alongside Antigravity native /swarm status" src="./assets/screenshots/agent-widget-en-dark.png" width="100%">

<sub>Customizable auto-splitting companion composer pills (<code>236k · 44 tok/s</code> + companion metrics + conditional <code>Swarm</code> pill) with dynamic radial SVG ring, single-scroll popover with floating liquid-glass <code>+</code> FAB (no footer bar or double scrollbars), and the dual-mode In-Chat Overlay Modal / Right Explorer Sidebar view (sample data).</sub>

### 3-Pane `Agent` Master-Detail Workbench & Cascade Native Session Cleanup (`Agent`)

<img alt="SessionManager 3-pane Agent tab: Left Projects sidebar, Center clean Agent rows with streamlined 2-row toolbar (Select all archived and Delete selected archived), and Right AgentDetailPane with grouped Action Strip, copyable Metadata Card, and Cascade Trash Cleanup preview" src="./assets/screenshots/agents-en-dark.png" width="100%">

<sub>3-pane <code>Agent</code> master-detail workbench (<code>Projects</code> sidebar | clean <code>Agent</code> rows | right <code>AgentDetailPane</code>) with streamlined 2-row toolbar, grouped Action Strip, copyable Metadata Card, and default-ON Cascade Trash Cleanup for linked Claude Code, Codex, and Antigravity session trees (sample data).</sub>

### Usage Analytics, Activity Heatmap & Cache Hit % Request Logs (`Usage`)

<img alt="SessionManager Usage view: v0.5.1 top bar, KPI cards, GitHub-style Activity Heatmap, unified By-App stacked chart, Date-Time Range Picker, and rebalanced 12-column Request Logs with Cache Hit % column and sort" src="./assets/screenshots/usage-en-dark.png" width="100%">

<sub>Usage analytics with architectural monochrome <code>All</code> view, full-width Activity Heatmap, unified By-App stacked chart, interactive Date-Time Range Picker, and rebalanced 12-column Request Logs featuring per-request <code>Hit %</code> and null-last <code>Cache hit %</code> sorting (sample data).</sub>

### Skills, MCP Servers & Native Agent Plugins (`Extensions`)

<img alt="SessionManager Extensions tab: v0.5.1 top bar, unified Skills, MCP servers, and agent plugins toggle workbench with redacted config inspector and 0600 pre-write snapshots" src="./assets/screenshots/extensions-en-dark.png" width="100%">

<sub>Unified Skills, MCP, and Plugins manager with comment-preserving TOML editing, server-side secret redaction, and automatic <code>0600</code> pre-write snapshots (sample data).</sub>

## Agent Widget Preferences & Shortcuts

Configure composer widgets, full-panel mode, and pill metrics per host under **Settings → SessionManager Preferences** (changes stream immediately via `sm.preferences.watch`, with a live WYSIWYG pill preview and one-click **Restore default preferences**):

| Setting key | Default | Description |
| --- | --- | --- |
| `showAgentContextBar` | `true` | Shows the live **Context Window & Session Stats** composer pill(s) with dynamic radial SVG ring above the Paseo Agent composer. |
| `showAgentSwarmBadge` | `true` | Shows the live **Antigravity `/swarm`** status pill above the composer when an Antigravity agent is in an active `/swarm`. |
| `fullPanelMode` | `"modal"` | Chooses how the floating `+` FAB opens full telemetry or Swarm details: `"modal"` (**In-chat modal**, default) or `"explorer"` (**Right Explorer sidebar**). |
| `pillShowContextSize` | `true` | Shows current context window token usage in the composer pill (e.g., `236k` or `236k / 1M`). |
| `pillShowSpeed` | `true` | Shows recent output throughput in tokens/sec (e.g., `44 tok/s`). Combined with `pillShowContextSize` by default → `236k · 44 tok/s`. |
| `pillShowContextPercent` | `false` | Shows current context window fill percentage (e.g., `24%`). |
| `pillShowCacheHit` | `false` | Shows prompt cache hit rate (e.g., `Hit 96%`). |
| `pillShowCost` | `false` | Shows reference API session cost estimate (e.g., `$1.84`). |
| `pillShowTotalTokens` | `false` | Shows cumulative tokens processed across all turns in the session (e.g., `Σ639M`). |

When enabled metrics exceed a single pill's proportional width budget under Paseo's 160px limit, SessionManager automatically splits them across 1–3 companion pills (`session-context`, `session-context-stats`, `session-context-cost`) with zero `...` clipping; turning all 6 metrics off falls back cleanly to context window size.

Both companion agent panels — **`Context & Stats`** and **`Swarm`** (`addAgentPanel`, available in `explorer` and `workspace` locations) — and all Command Center shortcuts (<kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd> → *Open SessionManager*, *Open Paseo Agents*, *Open Usage Analytics*, *Open Extensions (Skills, MCP & Plugins)*, *Open Context Window & Session Stats Sidebar*, *Open Antigravity Swarm Sidebar*) remain accessible regardless of composer pill visibility.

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

Then open **SessionManager** in the sidebar, press <kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd>, or open any Paseo Agent to see the live companion composer pills, single-scroll popovers, and full **`Context & Stats`** / **`Swarm`** panels.

<details>
<summary>Install from a release archive instead</summary>

```bash
curl -fsSLO https://github.com/jjayjackie/SessionManager/releases/download/v0.5.1/SHA256SUMS.txt && \
curl -fsSLO https://github.com/jjayjackie/SessionManager/releases/download/v0.5.1/session-manager-0.5.1.tar.gz && \
shasum -a 256 -c SHA256SUMS.txt --ignore-missing && \
mkdir -p ~/paseo-plugins && \
tar -xzf session-manager-0.5.1.tar.gz -C ~/paseo-plugins && \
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

- **Session Trash (`Sessions` / `Trash`)**: stored on the same host in `$PASEO_HOME/plugin-data/session-manager/trash/`. Paths are checked against a fixed per-provider allowlist, symbolic links are never followed (`O_NOFOLLOW | O_NONBLOCK`), manifests publish atomically with inventory checksums, and only one mutation runs at a time per host. Same-volume child directories move via reserved-target `rename` (preserving atomic `EEXIST` conflict checks with identity-verified rollback), directory size/readability walks run with bounded concurrency, warm catalog refreshes reuse prior telemetry summaries/usage for unchanged sessions, and strict Antigravity liveness checks read cleanly closed WAL `conversation_summaries.db` files (no `-wal`/`-shm`) via verified read-only immutable reads without creating sidecars while failing closed on uncheckpointed `-wal` without `-shm`, orphan `-shm`, symlinked sidecars, or unreadable databases.
- **Archived Paseo Agent Deletion & Cascade Tree Cleanup (`Agent`)**: strictly limited to **Archived** Paseo agents and executed exclusively via Paseo's host daemon (`delete_agent_request` with CLI fallback). In the UI, cascade session cleanup defaults ON (`deleteSessions: true`; legacy RPC calls default safely to `false`) to move linked **Claude Code**, **Codex**, and **Antigravity** native session trees (main session + embedded/standalone subagents + Antigravity native `/swarm` members) safely into recoverable Trash rather than erasing them. Every delete is guarded by frozen confirmation snapshots, fresh server-deduplicated preview (`sm.agents.preview-delete` with `treesByRootKey` + server-side `previewToken`), strict canonical profile-root matching (preserving ambiguous multi-root matches), exact-ID & `archivedAt` pre-flight verification, commit / pre-rename / post-claim liveness & writer-lock guards (fail-closed on unreadable locks/DBs), deadline-bounded read-only preparation, durable `operationId` + `sm.agents.delete-status` recovery, post-delete absence verification, and incremental catalog updates with coalesced assembly.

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
