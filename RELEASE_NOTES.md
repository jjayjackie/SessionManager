SessionManager 0.3.2 for Paseo: unlimited chunked bulk delete, one-click Select All Matching, sticky pagination/actions, and pixel-aligned top layout across all three tabs.

- **Fixed >500 bulk delete error (`too_big` on `keys`) & 50× faster large-batch deletion**:
  - Raised `MAX_BATCH` from `500` to `2000` and added automatic 300-item client-side batch chunking in `previewDelete`, `deleteSessions`, `restoreTrash`, and `purgeTrash`, so deleting 1,400+ Antigravity shells or thousands of sessions works smoothly without RPC size errors.
  - Cached per-root liveness checks (`liveSessionIds` + `paseoAgents`) once per batch instead of once per session in `previewDelete` and `deleteSessions`.
  - Added `sm.sessions.keys` RPC and a one-click **Select all {{count}}** (`选中全部 N 项`) button in the Sessions bar so users can select all matching sessions or shells in a single click without paging.
- **Sticky selection, action & pagination bars (zero scroll-back)**:
  - Made the top selection/action/inline-pagination bar and bottom pagination/quick-action bar sticky inside `SessionList`, with only the session rows scrolling and automatic scroll-to-top on page change.
- **Pixel-aligned top chrome across Sessions, Extensions & Trash**:
  - Standardized Band 2 (`TelemetryStrip`) as pure text at a fixed `34px` height across all three tabs (moving Extensions' `Snapshots (N)` and Trash's `Copy path` buttons into Band 3 Row 2).
  - Unified Band 3 to the exact same 2-row geometry across all three tabs (Row 1: `ProviderBar` + `SearchBox`, adding provider filtering and instant search to Trash; Row 2: compact tab-specific controls), eliminating vertical layout shift when switching tabs.

Install: `paseo plugin add git:jjayjackie/SessionManager`, or extract the archive below on the daemon machine and run `paseo plugin install <path>`.
Verify downloads with `SHA256SUMS.txt`.
