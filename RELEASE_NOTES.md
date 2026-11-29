SessionManager 0.3.1 for Paseo: unified industrial workbench chrome across Sessions, Extensions, and Trash, plus clearer Antigravity shell indicators.

- **Unified Top Command Bar & Refresh control**: placed a single consistent **Refresh** button in the top-right command bar across all three tabs (`Sessions | Extensions | Trash`), dispatching to the active tab's query with synchronized loading state and removing the duplicate refresh button from the Extensions telemetry strip.
- **Unified Telemetry Strip & Industrial List Layout**:
  - Standardized Band 2 (`TelemetryStrip`) across all three tabs — Trash now displays Trash entries, reclaimable disk space, and copyable trash path instead of Sessions telemetry, while Extensions displays enabled counts, Snapshots button, and last-updated timestamp.
  - Refactored `ExtensionsView` rows from floating cards into flat full-width industrial rows with brand-color active border indicators and a matching `Showing N of M` sub-header bar.
  - Aligned `TrashView` bulk-action controls and flat list scrolling with `Sessions` and `Extensions`.
- **Clearer Antigravity Shell identification**: added a dedicated `Shell` (`空壳`) badge in the session list and an explanatory notice banner in the detail inspector distinguishing pre-allocated 0-step Antigravity workspace shells from real aborted conversations.

Install: `paseo plugin add git:jjayjackie/SessionManager`, or extract the archive below on the daemon machine and run `paseo plugin install <path>`.
Verify downloads with `SHA256SUMS.txt`.
