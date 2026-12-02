在每台 Paseo 主机上统一管理 Claude Code、Codex 与 Antigravity 的原生会话、可自定义自动拆分 Paseo Agent 输入栏联动胶囊与 `/swarm` 组件、三栏 Paseo `Agent` 管理与级联回收站清理、富文本 Markdown 对话预览、跨引擎用量统计与热力图，以及三大引擎各自的 Skills、MCP 服务与插件开关。

在活跃的 Paseo Agent 界面中，SessionManager 提供可自定义输入栏联动胶囊（`addComposerPill`）、带液态玻璃 `+` 悬浮按钮的单滚动浮层，以及配套的「上下文与统计」和「Swarm 协作」面板（`addAgentPanel`，支持 `explorer` 与 `workspace` 位置）：
- 可自定义自动拆分联动胶囊：结合动态环形 SVG 上下文进度环与 6 项可自定义指标（`pillShowContextSize` 与 `pillShowSpeed` 默认开启，如 `236k · 44 tok/s`；`pillShowContextPercent`、`pillShowCacheHit`、`pillShowCost`、`pillShowTotalTokens` 默认关闭），按比例字宽自动拆分到 1–3 个联动胶囊（`session-context`、`session-context-stats`、`session-context-cost`），避免 Paseo 160px 单胶囊上限下的 `...` 截断，全面支持 Claude Code、Codex、Antigravity 及通过 `extends` 或目录环境变量配置的自定义 Paseo Provider。
- 单滚动浮层、液态玻璃 `+` 悬浮按钮与双模式完整面板：移除上下文与 Swarm 浮层冗余底栏及双滚动条，Web 端右下角悬浮半透明液态玻璃圆形 `+` 按钮（原生端右上角一键 `+`），按 `fullPanelMode` 偏好在会话内弹窗（`modal`，默认）或右侧 Explorer 侧边栏（`explorer`）展开 10 类上下文构成、Orchestrator/模型上下文、会话统计、API 参考成本、`tok/s` 速度曲线及 Swarm 详情。
- Antigravity 原生 `/swarm` 状态查看器：在参与原生 `/swarm` 的 Antigravity Agent 中自动显示协作胶囊、单滚动浮层与独立 `Swarm 协作` 面板，呈现协作目标与任务线程（`plan.json`）、成员列表（`members.json`，含角色、模型、`执行中 / 等待中 / 已停止 / 已终止` 状态、工作区模式、步数、未读留言数与一键跳转原生会话）以及近期留言板动态（`board.jsonl`），服务端采用 O(1) 只读尾部读取与路径隔离校验。
- 主机级偏好设置（`设置 → SessionManager 偏好设置`）：集中配置胶囊开关（`showAgentContextBar`、`showAgentSwarmBadge`）、完整面板打开方式（`fullPanelMode`）及全部 6 项胶囊指标，提供所见即所得实时预览与一键恢复默认，并通过 `sm.preferences.watch` 实时推送到客户端。

插件主工作台包含五个标签页（`会话`、`Agent`、`用量`、`扩展`、`回收站`）：
- 会话与富文本对话预览（`会话`）：跨引擎按工作目录统一分组，内联展开父子/蜂群子会话树且零重复统计，提供实时/历史 `/context` 与 `/status` 遥测及一键复制原生恢复命令；内置 CCSwitch 与 Magpie 风格无省略对话预览器，配备零依赖 O(N) 线性时间 Markdown 渲染器（标题、列表、GFM 表格、带语言标签与一键复制的代码块）、可折叠执行过程手风琴、服务端全文检索与角色/工具/错误筛选、宽屏阅读弹窗、单窗口 O(1) 内存分页、大历史实时压缩与不连续字节区间回填及严格 UTF-8 传输预算。
- 三栏 Paseo `Agent` 主从工作台与级联回收站清理（`Agent`）：按**待输入 / 运行中 / 待查看 / 已完成 / 归档**五态统一管理主机上的 Paseo Agent，采用左侧 `项目` 边栏 | 中间简洁 `Agent` 列表 | 右侧 `AgentDetailPane`（含分组操作栏与可复制元数据卡，窄屏弹窗）三栏主从布局及精简两行工具栏（含 `全选归档` + `永久删除已选归档`）。已归档 Agent 永久删除严格经由 Paseo 守护进程原生删除 RPC 执行（绝不直接删除 `~/.paseo/agents` 文件），界面默认勾选级联清理（`deleteSessions: true`；旧版 RPC 默认安全值 `false`），将关联的 Claude Code、Codex 与 Antigravity 原生会话树（主会话 + 嵌入式/独立子代理 + Antigravity 原生 `/swarm` 成员）安全移入可恢复回收站；具备服务端实时去重预览（`sm.agents.preview-delete`，含 `treesByRootKey` 与服务端 `previewToken`）、严格规范 Profile 根目录匹配、精确 ID 与 `archivedAt` 删前复核、提交/重命名前/认领后三重活跃与写锁守卫（锁或数据库不可读时安全失败拒绝）、超时有界只读预检、持久化 `operationId` + `sm.agents.delete-status` 恢复机制，以及合并组装的增量目录更新。
- 用量统计（`用量`）：全程只读本地日志，提供锚定式日期时间选择器（夏令时安全边界、`结束时间跟随当前时刻`）、智能按小时/按天/按周分桶、自适应全宽 GitHub 风格活跃热力图、架构级单色「全部」按应用堆叠趋势图与单引擎纯品牌色柱图、官方静态参考 API 定价，以及重平衡 12 列宽度的请求日志（含逐请求「命中率」列、空值置后的 `cacheHit` 排序与准确的「缓存读取」中文术语）。
- 扩展开关（`扩展`）：仅管理 Claude Code、Codex 与 Antigravity 各自原生的 Skills、MCP 服务与插件开关（绝不读取或修改 Paseo 自身插件），支持 Codex 保注释 `config.toml` 局部编辑、受保护 `0600` 可逆暂存、文件串行锁、写前 `0600` 快照一键回滚及服务端严格脱敏。
- 可恢复回收站（`回收站`）：仅移动白名单内的会话专属文件，具备 SHA-256 指纹预检、原子无覆盖暂存、`O_NOFOLLOW | O_NONBLOCK` 校验、持久化库存日志与字节级原样恢复；自动保护活跃 Claude Code 进程、打开中的 Antigravity WAL 数据库、运行中的 Paseo Agent 及 90 秒内写入的会话。

每台主机扫描的目录范围：
- Claude Code：`CLAUDE_CONFIG_DIR`、`~/.claude`、`~/.claude.json` 与 Paseo Provider 配置目录（含嵌套 `<sessionId>/subagents/` 与旧版 `agent-*.jsonl`）。
- Codex：`CODEX_HOME`、`~/.codex` 与 Paseo Provider 配置目录（含 `thread_spawn` / `forked_from_id` 子线程与 `state_*.sqlite` 派生边）。
- Antigravity：`ANTIGRAVITY_DATA_DIR`、`ANTIGRAVITY_CLI_DIR`、`~/.gemini/antigravity-cli`、`~/.gemini/antigravity`、`~/.gemini/config` 与 Paseo Provider 配置目录（含 `subagents` 元数据、`transcript.jsonl` / `transcript_full.jsonl` 蜂群记录与 `.system_generated/swarm/` 状态文件）。

每台主机独立维护回收站、配置快照与停用暂存区（`$PASEO_HOME/plugin-data/session-manager/`）。登录凭据（`auth.json`、`.credentials.json`、系统钥匙串）、外部账单接口、共享数据库、项目记忆和项目源码绝不会被读取敏感值或改动。

需要 Paseo 0.16.0 或更高版本。界面支持英文和简体中文，跟随客户端语言设置。安装与开发说明请参阅仓库 README。
