SessionManager 0.5.2 for Paseo: Paseo 0.22.4 compatibility and SDK adoption, Context & Swarm popover scroll fix, Antigravity closed-WAL deletion fix, and preview/trash performance improvements. Requires Paseo 0.22.4+.

- **Context & Swarm Popover Scrolling Fix (`client/agent-context-widget.tsx`, `client/web.ts`)**:
  - Updated `AgentContextPopoverBody` and `AgentSwarmPopoverBody` for Paseo 0.22.4's raw bounded `PluginPopoverSurface` (`scrollable={false}`, `maxHeight={440}`): the outer container uses bounded flex layout (`flex: 1, minHeight: 0, overflow: "hidden"`), the header stays fixed, the body scrolls smoothly inside Paseo's `@getpaseo/plugin/client/ui` `ScrollView` (desktop popovers and compact sheets alike), and the liquid-glass `+` expand FAB stays pinned cleanly at the bottom-right without clipping cards.
- **Paseo 0.22.4 Client SDK Adoption (`index.client.tsx`, `client/agent-context-widget.tsx`, `client/screen.tsx`, `package.json`, `paseo-plugin.json`)**:
  - Upgraded `@getpaseo/client`, `@getpaseo/plugin`, and `@getpaseo/protocol` to `0.22.4` and raised `requirements.paseo` to `>=0.22.4`.
  - Replaced deprecated `openPanel` calls with `workspaceLayout(workspaceId).open({ panelId, params: { agentId } }, { placement: { type: "explorer" } })`.
  - Added `minWidth: 340` to both `addAgentPanel` registrations and dynamic `tab.setTitle(...)` updates (reset on unmount) for Explorer/Workspace tabs.
  - Registered all 6 navigation commands as first-class Paseo Actions (`client.addAction`) bound to Command Center items (`PluginCommandCenterActionItem`) so users can customize keyboard shortcuts in **Settings → Shortcuts**, with reverse-order cleanup on plugin unload.
  - Passed `serverId: host.id` and `focusHost: true` (when `navigation.supportsFocusHost` is present) from `openAgent` for reliable multi-host navigation.
- **Antigravity Closed-WAL Deletion & Preview/Trash Speedups (`server/sqlite.ts`, `server/live.ts`, `server/safety.ts`, `server/trash.ts`, `server/service.ts`, `server/telemetry.ts`)**:
  - Fixed idle Antigravity sessions being blocked as `"running"` when cleanly closed WAL-mode `conversation_summaries.db` files have no `-wal`/`-shm` sidecars, via verified read-only `immutable` reads without creating sidecars while still failing closed on unsafe/unreadable states.
  - Accelerated preview and move-to-trash via same-volume reserved-target subdirectory `rename`, bounded 24-worker directory walks, batch-scoped Antigravity liveness caching, and warm catalog telemetry reuse for unchanged sessions.

Install: `paseo plugin add git:jjayjackie/SessionManager`, or extract the archive below on the daemon machine and run `paseo plugin install <path>`.
Verify downloads with `SHA256SUMS.txt`.
