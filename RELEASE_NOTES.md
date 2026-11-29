SessionManager 0.3.4 for Paseo: agent-scoped extension counts, unified actionability sorting, fixed parent-plugin navigation, persistent tab/filter memory, and comprehensive server + client performance optimization.

- **Agent-scoped counts in Extensions**:
  - Selecting a specific agent (`Claude Code`, `Codex`, or `Antigravity`) in `ProviderBar` now updates Band 2 (`TelemetryStrip`) and Band 3 Row 2 (`KindBar`: `All`, `Skills`, `MCP`, `Plugins`) plus the list header totals to reflect that agent's breakdown, while `ProviderBar` continues showing host-wide per-agent counts.
- **Unified tiered sorting across Skills, MCP, Plugins, and All**:
  - Added shared `compareExtensionItems` ordering: Enabled Project/Local → Enabled Global → Enabled Built-in (toggleable then read-only) → Disabled Project/Local → Disabled Global → Disabled Built-in → Other Read-only → Plugin-bundled non-toggleable items (clustered cleanly by parent plugin, enabled before disabled).
- **Fixed "Inspect plugin" (`查看所属插件`) navigation**:
  - Clicking **Inspect plugin** (or the parent plugin link) on any plugin-bundled Skill or MCP now automatically relaxes conflicting filters (`kind`, `status`, `search`, `provider`), switches to the parent plugin, jumps pagination to its page, and opens its inspector with the toggle switch immediately.
- **Persistent tab & view memory (`会话 | 扩展 | 回收站`)**:
  - Added guarded browser-storage persistence (`client/web.ts`) paired with per-host in-memory state so switching away from SessionManager or reloading Paseo remembers the active top tab (`Sessions` / `Extensions` / `Trash`) as well as Sessions, Extensions, and Trash filter selections.
- **Comprehensive end-to-end performance optimization**:
  - **Extensions**: Single-fetch `(hostId, projectPath)` query with 0ms client-side filtering/sorting/pagination (50 rows/page), stat-validated server scan cache with in-flight deduplication, single-provider partial cache refresh on `toggle()`, single-read `Buffer` hashing (eliminating double reads of `~/.claude.json`, `config.toml`, etc.), and `mapConcurrent` across plugin/skill/backup scanners.
  - **Sessions & Liveness**: Single-open SQLite batch queries (`querySqliteReadOnlyBatch`), parallelized `conversation_metadata.json` + `history.jsonl` `(mtimeMs, size)` caching, concurrent `paseoAgents` with per-file stat cache, parallel Claude discovery & directory size measurement, O(1) `indexedByKey` lookup, and paused 30s `Sessions` polling while viewing `Extensions` or `Trash`.

Install: `paseo plugin add git:jjayjackie/SessionManager`, or extract the archive below on the daemon machine and run `paseo plugin install <path>`.
Verify downloads with `SHA256SUMS.txt`.
