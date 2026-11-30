SessionManager 0.4.0 for Paseo: multi-agent Usage Analytics, live & historical `/context` + `/status` session telemetry, zero-dependency telemetry parsers, and extension deduplication + scroll stability fixes.

- **Multi-agent Usage Analytics (`Usage` / `用量` tab, `sm.usage.query`)**:
  - Cross-agent request and token analytics across Claude Code, Codex, and Antigravity, accessible from the top navigation bar, Command Center (`⌘K` / `Ctrl+K`), or per-session drill-down buttons.
  - KPI summary cards for static reference API cost, deduplicated requests, total tokens, and cache hit rate, paired with an interactive Bar / By-App Stacked trend chart (Auto, Hourly, Daily, Weekly buckets) and Model / Application distribution bars.
  - Paginated drill-down tables (`Request logs` with expandable token, TTFT, and latency details, plus `Vendors`, `Models`, and `Projects`) and single-session usage filtering.
- **Live & Historical `/context` + `/status` Session Telemetry**:
  - Redesigned session inspector with segmented sub-tabs (`Context & Status` · `Conversation` · `Files & Meta`), compact status pill strip, and adaptive polling while inspecting running/recent sessions.
  - Context window composition bar (`Cached context`, `Cache write`, `New input`, `Remaining space`) with multi-orchestrator model breakdown for Antigravity, generation/turn `tok/s` speed sparkline, TTFT & model/tool timing, observed local rate-limit quota windows (credentials are never read and external billing APIs are never queried), and a compaction/status timeline.
  - Inline session-row indicators showing active model, context window `%`, compact token total, and compaction count.
- **Zero-dependency Multi-agent Telemetry Parsers**:
  - Streaming Claude JSONL deduplication (`message.id` + `requestId`) with subagent rollups, Codex cumulative/legacy `token_count` delta reconstruction + `rate_limits` snapshots, and zero-dependency protobuf wire-format decoding (`server/antigravity-protobuf.ts`) for Antigravity `conversations/<id>.db` (`steps.metadata`, `gen_metadata.data`, `model_Context`) with `(mtimeMs, size)` incremental caching.
- **Extension Deduplication & ScrollView Stability**:
  - Canonical path and ID deduplication across active, stashed, symlinked, and global/project skill & plugin registrations (`claude`, `codex`, `antigravity`), plus scoped `ScrollView` re-keying across Sessions, Extensions, and Trash views to eliminate stale view retention.

Install: `paseo plugin add git:jjayjackie/SessionManager`, or extract the archive below on the daemon machine and run `paseo plugin install <path>`.
Verify downloads with `SHA256SUMS.txt`.
