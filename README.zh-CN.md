<div align="center">

<img src="./assets/icon.png" alt="SessionManager 图标" width="96" height="96" />

# SessionManager

**在 [Paseo](https://paseo.sh) 中统一管理 Claude Code、Codex 与 Antigravity 的原生会话、可自定义自动拆分输入栏联动胶囊与 `/swarm` 组件、三栏 Paseo `Agent` 管理与级联回收站清理、富文本 Markdown 对话预览、用量统计与缓存命中率日志，以及 Skills、MCP 服务与插件开关。**

[English](./README.md) · 简体中文

[![CI](https://github.com/jjayjackie/SessionManager/actions/workflows/ci.yml/badge.svg)](https://github.com/jjayjackie/SessionManager/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/jjayjackie/SessionManager)](https://github.com/jjayjackie/SessionManager/releases)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A50.16.0-6e7bff)](https://paseo.sh)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](./LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/screenshots/sessions-zh-dark.png">
  <img alt="SessionManager 会话工作台：5 标签导航栏（会话、Agent、用量、扩展、回收站）、统一项目列表、可展开父子/蜂群会话树，以及带 Markdown 代码块与可折叠执行过程的富文本对话预览" src="./assets/screenshots/sessions-zh-light.png" width="100%">
</picture>

<sub>会话管理工作台：<code>会话 | Agent | 用量 | 扩展 | 回收站</code> 顶栏导航、可展开父子/蜂群会话树与 CCSwitch &amp; Magpie 风格富文本对话预览（示例数据预览）。</sub>

</div>

## 功能

- ⚡ **可自定义自动拆分输入栏联动胶囊**：在活跃的 Paseo Agent 输入栏上方嵌入动态 `currentColor` 环形 SVG 上下文进度环与 6 项可自定义实时指标（`pillShowContextSize` 与 `pillShowSpeed` 默认开启，如 `236k · 44 tok/s`；`pillShowContextPercent`、`pillShowCacheHit`、`pillShowCost`、`pillShowTotalTokens` 默认关闭），按比例字宽自动拆分到 1–3 个联动胶囊（`session-context`、`session-context-stats`、`session-context-cost`），彻底消除 Paseo 160px 单胶囊上限下的 `...` 截断，并在 **设置 → SessionManager 偏好设置** 中提供所见即所得实时预览；全面支持 **Claude Code**、**Codex**、**Antigravity（AGY）** 及通过 `extends` 与目录环境变量配置的自定义 Paseo Provider。
- 🪟 **单滚动浮层、液态玻璃 `+` 悬浮按钮与双模式完整面板**：移除上下文与 Swarm 浮层的冗余底栏及双滚动条，Web 端在浮层右下角悬浮半透明**液态玻璃圆形 `+` 按钮**（原生端为右上角一键 `+`），按 `fullPanelMode` 偏好以**会话内弹窗**（`modal`，默认）或**右侧 Explorer 侧边栏**（`explorer`）展开完整面板；配套独立的 **`上下文与统计`** 和 **`Swarm 协作`** Agent 面板（`addAgentPanel`，支持 `explorer` 与 `workspace` 位置），展示 10 类上下文构成、Orchestrator/模型上下文、会话统计、API 参考成本与 `tok/s` 速度曲线。
- 🐝 **Antigravity 原生 `/swarm` 状态查看器**：当 Antigravity Agent 处于原生 `/swarm` 协作时，自动在输入栏上方展示 `Swarm <执行中>/<活跃>` 实时胶囊、带液态玻璃 `+` 按钮的单滚动浮层及独立 **`Swarm 协作`** 面板，呈现协作目标与任务线程（`plan.json`）、成员列表（`members.json`，含绑定模型、`执行中 / 等待中 / 已停止 / 已终止` 状态、工作区模式、步数、未读留言徽章与一键跳转原生会话）及近期留言板动态（`board.jsonl`），服务端采用 O(1) 只读尾部读取与路径隔离校验。
- 🤖 **三栏 `Agent` 主从工作台与精简工具栏（`Agent`）**：顶栏统一排序为 **会话 | Agent | 用量 | 扩展 | 回收站 (N)**（`Agent` 标签页不显示数字徽章），采用清爽三栏布局——左侧 **`项目`** 边栏 | 中间简洁 **`Agent`** 列表（去除重复行尾按钮墙）| 右侧 **`AgentDetailPane`**（窄屏自动切换弹窗），集成单一分组操作栏（打开、停止、标为已读、归档/取消归档、查看会话、永久删除）与可复制元数据卡；两行精简工具栏将提供方筛选 + 搜索置于第 1 行，状态/排序/每页下拉 + **全选归档** + **永久删除已选归档** 置于第 2 行（移除冗余归档提示条、重复的输入栏遥测开关与 `清空全部归档`），并修复全部视图的 Web `SearchBox` 焦点外框重叠问题。
- 🧹 **已归档 Agent 级联原生会话树清理（Claude Code / Codex / Antigravity）**：永久删除已归档 Paseo Agent 严格经由 Paseo 宿主守护进程原生删除 RPC 执行（绝不直接删除 `~/.paseo/agents` 文件），界面默认勾选关联原生会话树清理（`deleteSessions: true`；旧版 RPC 默认 `false` 保持向后安全），将主会话、嵌入式/独立子代理及 Antigravity 原生 `/swarm` 成员安全移入可恢复回收站；具备服务端实时去重预览（`sm.agents.preview-delete`，含 `treesByRootKey` 与服务端 `previewToken`）、严格规范 Profile 根目录匹配（多根目录冲突自动保留）、提交/重命名前/认领后三重活跃与写锁守卫（锁或数据库不可读时安全失败拒绝）、持久化 `operationId` 与 `sm.agents.delete-status` 恢复机制、超时有界只读预检，以及合并组装的增量目录更新。
- 💬 **富文本对话预览（CCSwitch & Magpie 风格）**：在 `会话` 详情中提供零省略完整对话阅读体验并支持**宽屏阅读弹窗**——内置零依赖 O(N) 线性时间 Markdown 渲染器（H1–H4 标题、嵌套/任务列表、横向滚动 GFM 表格、带语言标签与一键复制的代码块）、可折叠 Magpie 风格执行过程手风琴（`思考 / 工具 / 命令 / 文件变更 / 说明 / 上下文压缩 / 错误`，收起即彻底卸载步骤查询以零内存残留）、服务端全文检索与角色/工具/错误筛选、单窗口 O(1) 内存游标分页、大历史实时压缩与不连续字节区间回填及严格 UTF-8 传输预算。
- 📊 **跨引擎用量统计、活跃热力图与缓存命中率日志（`用量`）**：全程只读本地日志，汇总去重请求数、Token 消耗、缓存命中率、官方静态参考 API 定价与首字延迟 / `tok/s` 速度；提供锚定式**日期时间选择器**（键盘时间输入、夏令时安全边界、`结束时间跟随当前时刻`）、智能按小时/按天/按周分桶、自适应全宽 **GitHub 风格活跃热力图**、架构级单色「全部」按应用堆叠趋势图与单引擎纯品牌色柱图，以及 12 列软上限重平衡的**请求日志**（含逐请求**命中率**列、空值置后的**缓存命中率**排序与准确的**缓存读取**列名）。
- 🌳 **多引擎原生会话与父子/蜂群层级树（`会话`）**：统一管理 **Claude Code**、**Codex** 与 **Antigravity** 原生会话（含终端启动会话及从 `history.jsonl` 召回的异常中断 Antigravity 会话），自动将子 Agent、分支子线程与 Swarm Workers 收纳至父会话下，支持跨引擎项目分组、内联展开、零重复统计、实时/历史 `/context` · `/status` 遥测与安全转义的一键 CLI 恢复命令（`claude --resume`、`codex resume`、`agy --conversation`）。
- 🎛️ **Skills / MCP / 原生插件统一开关（`扩展`）**：集中管理 Claude Code、Codex 与 Antigravity 原生 Skills、MCP 服务与插件开关（绝不介入 Paseo 自身插件），支持保注释 TOML 局部编辑、写前 `0600` 自动快照、一键回滚与服务端敏感字段脱敏。
- 🗑️ **原子可恢复回收站、运行中保护与原生多主机（`回收站`）**：两步 SHA-256 指纹预览、每台主机独立原子无覆盖暂存、`O_NOFOLLOW | O_NONBLOCK` 完整性校验、字节级原样恢复、自动保护活跃 Claude Code 进程 / 打开中的 Antigravity WAL / 运行中 Paseo Agent / 90 秒内写入会话，并通过 Paseo 插件 RPC 实现多主机严格隔离。

## 界面一览

### 自动拆分输入栏联动胶囊、液态玻璃 `+` 悬浮按钮与会话内完整面板弹窗

<img alt="Paseo Agent 界面展示 SessionManager 带动态环形 SVG 进度环的自动拆分输入栏联动胶囊、右下角液态玻璃 + 悬浮按钮的单滚动上下文与统计浮层，以及展示上下文与 Antigravity 原生 /swarm 状态的会话内完整面板弹窗" src="./assets/screenshots/agent-widget-zh-dark.png" width="100%">

<sub>带动态环形 SVG 进度环的可自定义自动拆分输入栏联动胶囊（<code>236k · 44 tok/s</code> + 联动指标 + 条件 <code>Swarm</code> 胶囊）、带右下角液态玻璃 <code>+</code> 悬浮按钮的单滚动浮层（无冗余底栏与双滚动条），以及可切换的会话内弹窗 / 右侧 Explorer 侧边栏完整面板（示例数据预览）。</sub>

### 三栏 `Agent` 主从工作台与级联原生会话清理（`Agent`）

<img alt="SessionManager 三栏 Agent 标签页：左侧项目边栏、中间清爽 Agent 列表与两行精简工具栏（含全选归档与永久删除已选归档），以及右侧含分组操作栏、可复制元数据卡和级联回收站清理预览的 AgentDetailPane" src="./assets/screenshots/agents-zh-dark.png" width="100%">

<sub>三栏 <code>Agent</code> 主从工作台（<code>项目</code> 边栏 | 清爽 <code>Agent</code> 列表 | 右侧 <code>AgentDetailPane</code>），配备两行精简工具栏、分组操作栏、可复制元数据卡与默认开启的 Claude Code / Codex / Antigravity 关联原生会话树级联回收站清理预览（示例数据预览）。</sub>

### 用量统计、活跃热力图与缓存命中率请求日志（`用量`）

<img alt="SessionManager 用量页面：v0.5.1 统一顶栏、KPI 指标卡、活跃热力图、按应用堆叠趋势图、日期时间选择器，以及含命中率列与缓存读取列名的 12 列重平衡请求日志" src="./assets/screenshots/usage-zh-dark.png" width="100%">

<sub>跨引擎用量统计：架构级单色中性「全部」视图、全宽活跃热力图、按应用堆叠趋势图、交互式日期时间选择器，以及配备逐请求<code>命中率</code>列、空值置后<code>缓存命中率</code>排序与<code>缓存读取</code>准确术语的 12 列请求日志（示例数据预览）。</sub>

### Skills、MCP 服务与原生插件统一管理（`扩展`）

<img alt="SessionManager 扩展页面：v0.5.1 统一顶栏、跨引擎 Skills、MCP 服务与插件开关工作台、脱敏配置检视面板与 0600 写前快照保护" src="./assets/screenshots/extensions-zh-dark.png" width="100%">

<sub>跨引擎 Skills、MCP 与 Plugins 开关工作台，支持保注释 TOML 局部编辑、服务端敏感字段脱敏与写前 <code>0600</code> 自动快照（示例数据预览）。</sub>

## Agent 组件偏好设置与快捷入口

可在 **设置 → SessionManager 偏好设置** 中按主机配置输入栏胶囊、完整面板打开方式与展示指标（变更通过 `sm.preferences.watch` 实时生效，内置所见即所得实时预览与一键**恢复默认设置**）：

| 设置键 | 默认值 | 说明 |
| --- | --- | --- |
| `showAgentContextBar` | `true` | 在 Paseo Agent 输入栏上方显示带动态环形 SVG 进度环的**上下文窗口与会话统计胶囊**。 |
| `showAgentSwarmBadge` | `true` | 当 Antigravity Agent 处于活跃 `/swarm` 时，在输入栏上方显示 **Antigravity `/swarm` 实时状态胶囊**。 |
| `fullPanelMode` | `"modal"` | 选择点击悬浮 `+` 按钮时打开完整面板的方式：`"modal"`（**会话内弹窗**，默认）或 `"explorer"`（**右侧 Explorer 侧边栏**）。 |
| `pillShowContextSize` | `true` | 在胶囊中显示当前上下文窗口 Token 占用量（如 `236k` 或 `236k / 1M`）。 |
| `pillShowSpeed` | `true` | 在胶囊中显示近期输出生成速率（如 `44 tok/s`）。默认与 `pillShowContextSize` 组合显示为 `236k · 44 tok/s`。 |
| `pillShowContextPercent` | `false` | 在胶囊中显示上下文窗口填充百分比（如 `24%`）。 |
| `pillShowCacheHit` | `false` | 在胶囊中显示提示缓存命中率（如 `Hit 96%`）。 |
| `pillShowCost` | `false` | 在胶囊中显示当前会话的参考 API 成本估算（如 `$1.84`）。 |
| `pillShowTotalTokens` | `false` | 在胶囊中显示会话全部轮次累计处理的 Token 总量（如 `Σ639M`）。 |

当已选指标超出 Paseo 单胶囊 160px 宽度预算时，SessionManager 会按比例字宽自动拆分到 1–3 个联动胶囊（`session-context`、`session-context-stats`、`session-context-cost`），避免任何 `...` 截断；若 6 项指标全部关闭，则自动回退显示上下文占用量。

无论输入栏胶囊是否开启，配套的 **`上下文与统计`** 与 **`Swarm 协作`** 两个 Agent 面板（`addAgentPanel`，均支持 `explorer` 与 `workspace` 位置）以及命令面板快捷指令（<kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd> → *打开 SessionManager*、*打开 Paseo Agent 管理*、*打开用量统计*、*打开扩展管理（Skills / MCP / Plugins）*、*打开上下文窗口与统计侧边栏*、*打开 Antigravity Swarm 侧边栏*）均可随时呼出。

## 支持的 Agent

| Agent | 扫描目录 | 恢复命令 | 移入回收站（会话） | 受控管理配置（扩展开关） | 绝不改动 |
| --- | --- | --- | --- | --- | --- |
| **Claude Code** | `$CLAUDE_CONFIG_DIR`、`~/.claude`、`~/.claude.json`、Paseo Provider 配置（含 `extends`） | `claude --resume <id>` | `projects/<目录>/<id>.jsonl`、`<id>/`（含 `subagents/`）、旧版 `agent-*.jsonl`；该 ID 在 `todos/`、`file-history/`、`session-env/`、`debug/`、`tasks/` 中的条目¹ | `settings.json` / `.claude/settings*.json`（`enabledPlugins`、`disabledMcpjsonServers`、`permissions.deny`）、`~/.claude.json`（项目 `disabledMcpServers` 与可逆 `0600` 顶层 MCP 暂存）、全局独立 Skill 可逆暂存 | 登录凭据（`.credentials.json`）、`history.jsonl`、`CLAUDE.md`、`memory/`、项目源码、Paseo 自身插件 |
| **Codex** | `$CODEX_HOME`、`~/.codex`、Paseo Provider 配置（含 `extends`） | `codex resume <id>` | `sessions/.../rollout-...-<id>.jsonl`、`archived_sessions/rollout-...`；该 ID 在 `tui-thread-reference-capabilities/`、`shell_snapshots/` 中的条目¹ | 保注释局部编辑 `config.toml`（`[[skills.config]]`、`[mcp_servers.<name>].enabled`、`[plugins."<id>"].enabled`） | `auth.json`、`history.jsonl`、`state_*.sqlite`、`models_cache.json`、项目源码、Paseo 自身插件 |
| **Antigravity** | `$ANTIGRAVITY_DATA_DIR`、`$ANTIGRAVITY_CLI_DIR`、`~/.gemini/antigravity-cli`、`~/.gemini/antigravity`、`~/.gemini/config`、Paseo Provider 配置（含 `extends`） | `agy --conversation <id>` | `conversations/<id>.db`（含 `-wal`/`-shm`）、`brain/<id>/`、`annotations/<id>.pbtxt`、`presence/<id>.lock` | `~/.gemini/config/config.json`（`plugins.<dir>.enabled`）、`mcp_config.json`（`disabled`）、`skills.json`（`exclude`）、全局独立 Skill 可逆暂存 | `settings.json`、`builtin/skills/`、`bin/`、`history.jsonl`、`conversation_summaries.db`、登录缓存、项目源码、Paseo 自身插件 |

¹ 当同一根目录下仍有其他记录共用该会话 ID 时自动保留共享文件。

## 安装

需要 Paseo **0.16.0+**，并在 **设置 → 插件** 中打开 **启用插件**。在每台需要管理的主机上安装：

```bash
paseo plugin add git:jjayjackie/SessionManager
paseo --host <地址> plugin add git:jjayjackie/SessionManager   # 远程主机
```

安装后在侧边栏打开 **SessionManager**、按 <kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd> 快速搜索，或直接进入任意 Paseo Agent 查看输入栏联动胶囊、单滚动浮层与完整 **`上下文与统计`** / **`Swarm 协作`** 面板。

<details>
<summary>改用 Release 压缩包安装</summary>

```bash
curl -fsSLO https://github.com/jjayjackie/SessionManager/releases/download/v0.5.1/SHA256SUMS.txt && \
curl -fsSLO https://github.com/jjayjackie/SessionManager/releases/download/v0.5.1/session-manager-0.5.1.tar.gz && \
shasum -a 256 -c SHA256SUMS.txt --ignore-missing && \
mkdir -p ~/paseo-plugins && \
tar -xzf session-manager-0.5.1.tar.gz -C ~/paseo-plugins && \
paseo plugin install ~/paseo-plugins/session-manager && \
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
  F -- 否 --> G[原子暂存并移入回收站<br/>同步清理索引]
  G --> H[校验后恢复] & I[永久删除]
```

- **会话回收站（`会话` / `回收站`）**：保存在同一主机的 `$PASEO_HOME/plugin-data/session-manager/trash/`。所有路径均按引擎白名单严格校验，绝不跟随符号链接（`O_NOFOLLOW | O_NONBLOCK`），清单文件原子落盘并附带完整库存校验和，每台主机同一时间仅执行一个修改操作。同卷子目录采用预留目标名 `rename` 移动（保留原子 `EEXIST` 防覆盖与基于 inode 的回滚校验），目录统计与可读性校验采用有界并发遍历，热刷新会按输入文件签名复用未变更会话的遥测摘要与用量记录；Antigravity 严格活跃检查对已正常关闭且无 `-wal`/`-shm` 的 WAL 模式 `conversation_summaries.db` 执行前后校验的只读 `immutable` 查询（不生成 sidecar 文件），对未 checkpoint 的孤立 `-wal`、孤立 `-shm`、符号链接 sidecar 或不可读数据库继续 fail closed 保护。
- **已归档 Paseo Agent 永久删除与级联清理（`Agent`）**：仅限**归档**状态的 Paseo Agent，全程通过 Paseo 宿主守护进程原生删除 RPC（附带 CLI 回退）执行。界面默认勾选级联原生会话清理（`deleteSessions: true`；旧版 RPC 默认安全值 `false`），将关联的 **Claude Code**、**Codex** 与 **Antigravity** 原生会话树（主会话 + 嵌入式/独立子代理 + Antigravity 原生 `/swarm` 成员）安全移入可恢复回收站而绝不直接永久抹除。每次删除均受冻结确认快照、服务端实时去重预览（`sm.agents.preview-delete`，含 `treesByRootKey` 与服务端 `previewToken`）、严格规范 Profile 根目录匹配（多根目录冲突自动保留）、精确 ID 与 `archivedAt` 删前复核、提交/重命名前/认领后三重活跃与写锁守卫（锁或数据库不可读时安全失败拒绝）、超时有界只读预检、持久化 `operationId` + `sm.agents.delete-status` 状态恢复、删后不存在校验，以及合并组装的增量目录更新层层保护。

## 多主机

```mermaid
flowchart LR
  App[Paseo 客户端] -- 主机选择器 --> H1[主机 A 守护进程<br/>扫描 · Agent · 回收站] & H2[主机 B 守护进程<br/>扫描 · Agent · 回收站]
  H1 --- C1[(Claude · Codex · Antigravity)]
  H2 --- C2[(Claude · Codex · Antigravity)]
```

所有操作均通过 Paseo 插件 RPC 在所选主机上执行，不额外开放端口。不同主机的数据与偏好设置互不混用；主机离线时保留最后加载的视图，重连后自动刷新。

## 开发

依赖安装、边界审计、类型检查、Lint、单元测试、esbuild 打包检查、CodeQL、产物归档与 Release 发布全部在 [GitHub Actions](./.github/workflows/ci.yml) 的云端托管 Runner 上完成。推送 `v*` 标签自动发布 [Release](https://github.com/jjayjackie/SessionManager/releases)。测试全部使用隔离的 Claude Code、Codex 与 Antigravity 模拟会话、Agent 与 Swarm 数据。

## 致谢

- 基于 [panrafal/paseo-plugins](https://github.com/panrafal/paseo-plugins) 中的 [**Session usage**](https://paseo.sh/plugins/panrafal/session-usage)（MIT）演进而来，目录发现与 Paseo Agent 记录读取逻辑改编自该项目。
- [Paseo](https://github.com/getpaseo/paseo) 及其[插件开发指南](https://paseo.sh/docs/plugins)、[SDK 与国际化参考](https://paseo.sh/docs/plugins/reference)、[插件注册表](https://github.com/getpaseo/plugins)。
- [GitHub Actions](https://docs.github.com/en/actions) 提供云端持续验证、打包与发布能力。

## 许可证

[MIT](./LICENSE)。© panrafal（原始作品）与 jjayjackie。
