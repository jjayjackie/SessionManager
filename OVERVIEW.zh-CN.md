统一管理每台 Paseo 主机上的 Claude Code、Codex 与 Antigravity 原生历史会话、父子/蜂群子会话树、跨引擎用量统计（含交互式日期时间选择器与自适应全宽 GitHub 风格活跃热力图）、实时与历史 `/context` 与 `/status` 遥测，以及三大 Agent 各自的 Skills、MCP 服务与插件开关。支持跨引擎按工作目录分组、列表内联展开子会话与 Swarm Workers、克制单色「全部」与三品牌隔离视图切换（Claude Code、Codex、Antigravity）、10 类上下文窗口构成与速度曲线检视、一键复制原生恢复命令，以及基于原子暂存与校验和的回收站恢复与永久清理。

插件会自动扫描目标主机上已配置的各引擎目录：
- Claude Code：`CLAUDE_CONFIG_DIR`、`~/.claude`、`~/.claude.json` 以及 Paseo Provider 配置目录（含嵌套 `<sessionId>/subagents/` 与旧版 `agent-*.jsonl`）。
- Codex：`CODEX_HOME`、`~/.codex` 以及 Paseo Provider 配置目录（含 `thread_spawn` / `forked_from_id` 子线程与 `state_*.sqlite` 派生边）。
- Antigravity：`ANTIGRAVITY_DATA_DIR`、`ANTIGRAVITY_CLI_DIR`、`~/.gemini/antigravity-cli`、`~/.gemini/antigravity`、`~/.gemini/config` 以及 Paseo Provider 配置目录（含 `subagents` 元数据与 `transcript.jsonl` / `transcript_full.jsonl` 蜂群委派记录）。

每台主机独立维护各自的回收站、配置快照与停用暂存区（位于 `$PASEO_HOME/plugin-data/session-manager/`），可通过 Paseo 主机选择器切换主机。所有数据仅保留在对应主机与已连接的 Paseo 客户端之间。

用量统计（`用量`）与单会话 `/context` + `/status` 遥测完全以只读方式从本地原生会话日志与数据库解析（包含 Claude JSONL 流式请求去重、Codex Token/限额/耗时快照解析，以及 Antigravity SQLite 步骤元数据的零依赖 Protobuf 解码）。时间范围通过锚定式日期时间选择器配置，支持夏令时安全边界、结束时间跟随当前时刻、自动按小时/按天分桶、「全部」模式下的全宽自适应活跃热力图与单日引擎构成微条、「全部」下统一的按应用堆叠趋势图，以及单一引擎下的纯品牌色单柱视图。费用估算基于官方静态 API 参考单价，绝不读取登录凭据或请求外部账单接口。

删除会话仅移动白名单内的会话专属文件，全程使用原子无覆盖暂存、`O_NOFOLLOW | O_NONBLOCK` 完整性校验与持久化库存日志：Claude 会话记录、子目录、旧版子 Agent 与按 ID 存放的文件；Codex Rollout 记录、能力标记与 Shell 快照；Antigravity 对话数据库（含伴生 WAL 文件）、Brain 目录、批注与锁文件。正被活跃 Claude Code 进程、打开中的 Antigravity WAL 数据库或运行中的 Paseo Agent 使用，或最近 90 秒内有写入的会话无法删除。记录在 `history.jsonl` 中的异常中断 Antigravity 会话会自动召回显示，未启动的预分配空壳支持按需展开清理。

扩展开关仅管理 Claude Code、Codex 与 Antigravity 各自原生的 Skills、MCP 服务与 Agent 插件（绝不读取或修改 Paseo 自身插件）：
- Claude Code：在 `settings.json` / `.claude/settings*.json` 切换 `enabledPlugins`；在 `.claude/settings.local.json` 通过 `disabledMcpjsonServers` 开关项目 `.mcp.json`、通过 `permissions.deny` 禁用项目 Skill；在 `~/.claude.json` 按项目读写 `disabledMcpServers`，全局顶层 MCP 与全局独立 Skill 采用受保护的可逆暂存区。
- Codex：保注释、保排版局部更新 `config.toml` 中的 `[[skills.config]]`、`[mcp_servers.<name>].enabled` 与 `[plugins."<id>"].enabled`。
- Antigravity：读写 `~/.gemini/config/config.json` 的 `plugins.<dir>.enabled`、`mcp_config.json` 的 `disabled`、`skills.json` 的 `exclude`，并对全局独立 Skill 提供可逆暂存开关。

每次修改配置文件前均会执行路径白名单与符号链接校验、拒绝写入损坏的 JSON/TOML、加文件串行锁，并自动保存 `0600` 权限快照支持一键回滚。所有敏感字段（环境变量值、HTTP 请求头值、OAuth 信息与 URL 查询令牌）均在服务端脱敏剥离，绝不下发客户端。登录凭据（`auth.json`、`.credentials.json`、系统钥匙串）、共享数据库、项目记忆和项目源码绝不会被改动。

需要 Paseo 0.13.0 或更高版本。界面支持英文和简体中文，跟随客户端语言设置。配置与开发说明请参阅仓库 README。
