<div align="center">

<img src="./assets/icon.png" alt="SessionManager 图标" width="96" height="96" />

# SessionManager

**在 [Paseo](https://paseo.sh) 中统一管理 Claude Code、Codex 与 Antigravity 的原生历史会话、用量统计、实时 `/context` 与 `/status` 遥测，以及 Skills、MCP 服务与插件开关。**

[English](./README.md) · 简体中文

[![CI](https://github.com/jjayjackie/SessionManager/actions/workflows/ci.yml/badge.svg)](https://github.com/jjayjackie/SessionManager/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/jjayjackie/SessionManager)](https://github.com/jjayjackie/SessionManager/releases)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A50.13.0-6e7bff)](https://paseo.sh)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](./LICENSE)

<img alt="SessionManager 简洁工业风工作台：左侧统一项目导航、中间多引擎会话列表、右侧技术详情检视面板" src="./assets/screenshots/sessions-zh-light.png" width="100%">

<sub>示例数据预览图。</sub>

</div>

## 功能

- 🧩 **多引擎原生适配**：在同一界面统一管理 **Claude Code**、**Codex** 与 **Antigravity** 的原生会话记录，包括在 Paseo 之外直接通过终端启动的会话，并自动从 `history.jsonl` 召回因地区/网络报错中断的 Antigravity 会话。
- 📊 **跨引擎用量统计（`用量`）**：直接从本地原生会话日志汇总去重请求数、Token 消耗、缓存命中率与静态 API 参考成本，提供交互式柱状 / 按应用堆叠趋势图、模型与应用分布，以及请求日志、供应商、模型和项目分页下钻视图。
- 🧭 **实时与历史 `/context` · `/status` 遥测**：在会话详情面板展示上下文窗口占比与缓存构成、Antigravity 多模型上下文、生成速度曲线（`tok/s`）、首字延迟与模型/工具耗时、本地限额快照以及压缩/状态事件时间线；全程只读本地日志，绝不读取登录凭据或请求外部账单接口。
- 🎛️ **Skills / MCP / Agent 插件统一开关**：集中管理 Claude Code、Codex 与 Antigravity 各自原生的 Skills、MCP 服务与插件开关（绝不介入 Paseo 自身插件），内置零依赖保注释 TOML 编辑、写前 `0600` 自动快照与一键回滚，以及服务端严格脱敏。
- 🗂️ **跨引擎统一项目分组**：共享同一工作目录的各引擎会话自动合并至同一项目条目，带引擎色标指示，并支持顶部一键切换（`全部` · `Claude Code` · `Codex` · `Antigravity`）。
- 🔎 **高速检索与筛选**：全文搜索标题、提问、回复、工作目录、分支与会话 ID；支持状态、完整性、来源及未启动空壳按需筛选，以及排序和分页。
- 🏭 **简洁工业风界面**：完全采用 Paseo 原生主题 Token（支持深浅色），顶部集成指标状态带、分段引擎切换栏，右侧采用 2×2 结构化数据卡片、等宽参数面板与终端恢复指令区，适配桌面与移动端。
- 📋 **一键复制恢复命令**：按引擎自动生成带安全引号转义的 CLI 恢复命令（`claude --resume`、`codex resume`、`agy --conversation`），非默认配置目录自动补全环境变量。
- 🗑️ **安全可恢复删除**：两步预览并校验 SHA-256 文件指纹，每台主机独立回收站支持字节级原样恢复与永久清除，并同步维护各引擎的会话索引。
- 🛡️ **运行中自动保护**：正在被活跃 Claude Code 进程、打开中的 Antigravity WAL 数据库、运行中 Paseo Agent 使用，或 90 秒内有写入的会话自动跳过。
- 🌐 **原生多主机架构**：所有扫描、预览、删除和恢复均通过 Paseo 插件 RPC 在目标主机守护进程内完成，主机间数据严格隔离。

## 支持的 Agent

| Agent | 扫描目录 | 恢复命令 | 移入回收站（会话） | 受控管理配置（扩展开关） | 绝不改动 |
| --- | --- | --- | --- | --- | --- |
| **Claude Code** | `$CLAUDE_CONFIG_DIR`、`~/.claude`、`~/.claude.json`、Paseo Provider 配置 | `claude --resume <id>` | `projects/<目录>/<id>.jsonl`、`<id>/`、旧版 `agent-*.jsonl`；该 ID 在 `todos/`、`file-history/`、`session-env/`、`debug/`、`tasks/` 中的条目¹ | `settings.json` / `.claude/settings*.json`（`enabledPlugins`、`disabledMcpjsonServers`、`permissions.deny`）、`~/.claude.json`（项目 `disabledMcpServers` 与可逆 `0600` 顶层 MCP 暂存）、全局独立 Skill 可逆暂存 | 登录凭据（`.credentials.json`）、`history.jsonl`、`CLAUDE.md`、`memory/`、项目源码、Paseo 自身插件 |
| **Codex** | `$CODEX_HOME`、`~/.codex`、Paseo Provider 配置 | `codex resume <id>` | `sessions/.../rollout-...-<id>.jsonl`、`archived_sessions/rollout-...`；该 ID 在 `tui-thread-reference-capabilities/`、`shell_snapshots/` 中的条目¹ | 保注释局部编辑 `config.toml`（`[[skills.config]]`、`[mcp_servers.<name>].enabled`、`[plugins."<id>"].enabled`） | `auth.json`、`history.jsonl`、`state_*.sqlite`、`models_cache.json`、项目源码、Paseo 自身插件 |
| **Antigravity** | `$ANTIGRAVITY_DATA_DIR`、`~/.gemini/antigravity-cli`、`~/.gemini/antigravity`、`~/.gemini/config`、Paseo Provider 配置 | `agy --conversation <id>` | `conversations/<id>.db`（含 `-wal`/`-shm`）、`brain/<id>/`、`annotations/<id>.pbtxt`、`presence/<id>.lock` | `~/.gemini/config/config.json`（`plugins.<dir>.enabled`）、`mcp_config.json`（`disabled`）、`skills.json`（`exclude`）、全局独立 Skill 可逆暂存 | `settings.json`、`builtin/skills/`、`bin/`、`history.jsonl`、`conversation_summaries.db`、登录缓存、项目源码、Paseo 自身插件 |

¹ 当同一根目录下仍有其他记录共用该会话 ID 时自动保留共享文件。

## 安装

需要 Paseo **0.13.0+**，并在 **设置 → 插件** 中打开 **启用插件**。在每台需要管理的主机上安装：

```bash
paseo plugin add git:jjayjackie/SessionManager
paseo --host <地址> plugin add git:jjayjackie/SessionManager   # 远程主机
```

安装后在侧边栏打开 **SessionManager**，或按 <kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd> 快速搜索。

<details>
<summary>改用 Release 压缩包安装</summary>

```bash
curl -LO https://github.com/jjayjackie/SessionManager/releases/latest/download/SHA256SUMS.txt
curl -LO https://github.com/jjayjackie/SessionManager/releases/download/v0.4.1/session-manager-0.4.1.tar.gz
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
mkdir -p ~/paseo-plugins && tar -xzf session-manager-0.4.1.tar.gz -C ~/paseo-plugins
paseo plugin install ~/paseo-plugins/session-manager
paseo plugin ls   # 状态应为 running
```

</details>

## 删除流程

```mermaid
flowchart LR
  A[选择会话] --> B[主机生成预览<br/>文件 + 指纹]
  B --> C{正在使用？}
  C -- 是 --> D[跳过并说明原因]
  C -- 否 --> E[确认]
  E --> F{预览后有变化？}
  F -- 是 --> D
  F -- 否 --> G[移入回收站<br/>同步清理索引]
  G --> H[恢复] & I[永久删除]
```

回收站保存在同一主机的 `$PASEO_HOME/plugin-data/session-manager/trash/`。所有路径均按引擎白名单严格校验，绝不跟随符号链接，每台主机同一时间仅执行一个修改操作。

## 多主机

```mermaid
flowchart LR
  App[Paseo 客户端] -- 主机选择器 --> H1[主机 A 守护进程<br/>扫描 · 回收站] & H2[主机 B 守护进程<br/>扫描 · 回收站]
  H1 --- C1[(Claude · Codex · Antigravity)]
  H2 --- C2[(Claude · Codex · Antigravity)]
```

所有操作均通过 Paseo 插件 RPC 在所选主机上执行，不额外开放端口。不同主机的数据互不混用；主机离线时保留最后加载的视图，重连后自动刷新。

## 开发

依赖安装、边界审计、类型检查、Lint、单元测试、esbuild 打包检查、CodeQL、产物归档与 Release 发布全部在 [GitHub Actions](./.github/workflows/ci.yml) 的云端托管 Runner 上完成。推送 `v*` 标签自动发布 [Release](https://github.com/jjayjackie/SessionManager/releases)。测试全部使用隔离的 Claude Code、Codex 与 Antigravity 模拟会话数据。

## 致谢

- 基于 [panrafal/paseo-plugins](https://github.com/panrafal/paseo-plugins) 中的 [**Session usage**](https://paseo.sh/plugins/panrafal/session-usage)（MIT）演进而来，目录发现与 Paseo Agent 记录读取逻辑改编自该项目。
- [Paseo](https://github.com/getpaseo/paseo) 及其[插件开发指南](https://paseo.sh/docs/plugins)、[SDK 与国际化参考](https://paseo.sh/docs/plugins/reference)、[插件注册表](https://github.com/getpaseo/plugins)。
- [GitHub Actions](https://docs.github.com/en/actions) 提供云端持续验证、打包与发布能力。

## 许可证

[MIT](./LICENSE)。© panrafal（原始作品）与 jjayjackie。
