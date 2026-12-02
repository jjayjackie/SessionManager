在每台 Paseo 主机上统一管理 Claude Code、Codex 与 Antigravity 的原生会话、Paseo Agent 实时上下文与 `/swarm` 组件、Paseo Agent 五态管理与安全归档清理、富文本 Markdown 对话预览、跨引擎用量统计与热力图，以及三大引擎各自的 Skills、MCP 服务与插件开关。

在活跃的 Paseo Agent 界面中，SessionManager 提供输入栏实时遥测胶囊（`addComposerPill`）与配套「上下文与 Swarm」侧边面板（`addAgentPanel`，支持 `workspace` 与 `explorer` 位置）：
- 上下文窗口与会话统计：在输入栏上方实时展示精简上下文占比、Token 与参考成本，点击弹出完整遥测卡片（含 10 类上下文构成、Orchestrator/模型上下文、会话统计与 `tok/s` 速度曲线），全面支持 Claude Code、Codex、Antigravity 及通过 `extends` 或目录环境变量配置的自定义 Paseo Provider。
- Antigravity 原生 `/swarm` 状态查看器：在参与原生 `/swarm` 的 Antigravity Agent 中自动显示协作胶囊与面板卡片，呈现协作目标与任务线程（`plan.json`）、成员列表（`members.json`，含角色、模型、`执行中 / 等待中 / 已停止 / 已终止` 状态、工作区模式、步数、未读留言数与一键跳转原生会话）以及近期留言板动态（`board.jsonl`），服务端采用 O(1) 只读尾部读取与路径隔离校验。
- 主机级偏好设置（`设置 → SessionManager 偏好设置`）：提供两个默认开启的开关（`showAgentContextBar` 与 `showAgentSwarmBadge`）及一键恢复默认，并通过流式 RPC 实时推送到客户端。

插件主工作台包含五个标签页（`会话`、`Agent`、`用量`、`扩展`、`回收站`）：
- 会话与富文本对话预览（`会话`）：跨引擎按工作目录统一分组，内联展开父子/蜂群子会话树且零重复统计，提供实时/历史 `/context` 与 `/status` 遥测及一键复制原生恢复命令；内置 CCSwitch 与 Magpie 风格无省略对话预览器，配备零依赖 O(N) 线性时间 Markdown 渲染器（标题、列表、GFM 表格、带语言标签与一键复制的代码块）、可折叠执行过程手风琴、服务端全文检索与角色/工具/错误筛选、宽屏阅读弹窗、单窗口 O(1) 内存分页、大历史实时压缩与不连续字节区间回填及严格 UTF-8 传输预算。
- Paseo Agent 五态管理（`Agent`）：按**待输入 / 运行中 / 待查看 / 已完成 / 归档**五种状态统一管理主机上的 Paseo Agent，支持打开、停止、标为已读、归档、取消归档与跳转原生会话；针对已归档 Agent 提供单条、批量与清空全部归档的永久删除功能，严格通过 Paseo 守护进程原生删除 RPC 执行（绝不直接删除 `~/.paseo/agents` 文件），配合冻结确认快照、精确 ID 与 `archivedAt` 删前复核、18 秒有界批处理预算与删后不存在校验，同时保留磁盘上的原生会话记录文件。
- 用量统计（`用量`）：全程只读本地日志，提供锚定式日期时间选择器（夏令时安全边界、`结束时间跟随当前时刻`）、智能按小时/按天/按周分桶、自适应全宽 GitHub 风格活跃热力图、架构级单色「全部」按应用堆叠趋势图与单引擎纯品牌色柱图、官方静态参考 API 定价，以及重平衡 12 列宽度的请求日志（含逐请求「命中率」列、空值置后的 `cacheHit` 排序与准确的「缓存读取」中文术语）。
- 扩展开关（`扩展`）：仅管理 Claude Code、Codex 与 Antigravity 各自原生的 Skills、MCP 服务与插件开关（绝不读取或修改 Paseo 自身插件），支持 Codex 保注释 `config.toml` 局部编辑、受保护 `0600` 可逆暂存、文件串行锁、写前 `0600` 快照一键回滚及服务端严格脱敏。
- 可恢复回收站（`回收站`）：仅移动白名单内的会话专属文件，具备 SHA-256 指纹预检、原子无覆盖暂存、`O_NOFOLLOW | O_NONBLOCK` 校验、持久化库存日志与字节级原样恢复；自动保护活跃 Claude Code 进程、打开中的 Antigravity WAL 数据库、运行中的 Paseo Agent 及 90 秒内写入的会话。

每台主机扫描的目录范围：
- Claude Code：`CLAUDE_CONFIG_DIR`、`~/.claude`、`~/.claude.json` 与 Paseo Provider 配置目录（含嵌套 `<sessionId>/subagents/` 与旧版 `agent-*.jsonl`）。
- Codex：`CODEX_HOME`、`~/.codex` 与 Paseo Provider 配置目录（含 `thread_spawn` / `forked_from_id` 子线程与 `state_*.sqlite` 派生边）。
- Antigravity：`ANTIGRAVITY_DATA_DIR`、`ANTIGRAVITY_CLI_DIR`、`~/.gemini/antigravity-cli`、`~/.gemini/antigravity`、`~/.gemini/config` 与 Paseo Provider 配置目录（含 `subagents` 元数据、`transcript.jsonl` / `transcript_full.jsonl` 蜂群记录与 `.system_generated/swarm/` 状态文件）。

每台主机独立维护回收站、配置快照与停用暂存区（`$PASEO_HOME/plugin-data/session-manager/`）。登录凭据（`auth.json`、`.credentials.json`、系统钥匙串）、外部账单接口、共享数据库、项目记忆和项目源码绝不会被读取敏感值或改动。

需要 Paseo 0.16.0 或更高版本。界面支持英文和简体中文，跟随客户端语言设置。安装与开发说明请参阅仓库 README。
