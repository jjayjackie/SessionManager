SessionManager 0.4.3 for Paseo: responsive full-width Usage Heatmap polish, distinct unified `All`-provider accent color eliminating visual collision with Codex, and refreshed v0.4.3 bilingual documentation & visual showcase gallery.

- **Responsive Full-Width Activity Heatmap & Hover Preview (`client/charts.tsx`)**:
  - Dynamically scales heatmap cell size (`13–26px`) and gap (`3–4px`) to fill the Usage card width cleanly on desktop screens, centers gracefully on ultrawide monitors, and preserves smooth horizontal scrolling on narrow panes.
  - Frames the grid inside a recessed `surface0` panel with aligned weekday rows, collision-free clamped month labels, scaled legend squares, a crisp readout badge, and live hover inspection (`onHoverIn`/`onHoverOut`) alongside pinned day selection.
- **Distinct `All`-Providers Accent Color (`client/icons/brands.ts`, `client/ui.tsx`, `client/charts.tsx`, `client/usage-view.tsx`)**:
  - Introduced a dedicated unified-view violet accent (`ALL_PROVIDERS_ACCENT = "#8B5CF6"`) when viewing **All** providers together, eliminating visual collision between `All` and **Codex** emerald (`#10A37F`) across `ProviderBar`, KPI cards, `DateRangePicker`, `UsageHeatmap`, `BarTrendChart`, distribution bars, and drill-down rows.
- **Refreshed Bilingual Docs & Showcase Screenshots (`README.md`, `README.zh-CN.md`, `OVERVIEW.md`, `OVERVIEW.zh-CN.md`, `paseo-plugin.json`, `assets/screenshots/`)**:
  - Re-rendered all English and Simplified Chinese showcase previews (`sessions-en-dark/light`, `sessions-zh-dark/light`, `usage-en/zh-dark`, `extensions-en/zh-dark`) highlighting parent–subagent/swarm session trees, 10-category `/context` & speed sparklines, responsive all-time heatmaps, the anchored Date-Time Range Picker, and the unified Extensions manager.
  - Updated `README.md`, `README.zh-CN.md`, `OVERVIEW.md`, `OVERVIEW.zh-CN.md`, and `paseo-plugin.json` media listings to reflect every feature shipped in `v0.4.x`.

Install: `paseo plugin add git:jjayjackie/SessionManager`, or extract the archive below on the daemon machine and run `paseo plugin install <path>`.
Verify downloads with `SHA256SUMS.txt`.
