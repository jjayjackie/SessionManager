SessionManager 0.4.4 for Paseo: architectural monochrome `All`-view design system, unified By-App stacked charts under `All`, clean single-provider bar charts without redundant stack toggles, and per-provider bucket cost attribution.

- **Single-Provider & Unified `All` Chart Modes (`shared/usage-schema.ts`, `server/usage.ts`, `client/usage-view.tsx`, `client/charts.tsx`)**:
  - Removed the redundant `Bars | By app` toggle and 3-provider legend whenever a specific provider (Claude Code, Codex, or Antigravity) or a single session is selected — single-provider views now render pure brand-colored bars directly (and `Heatmap | Bars` under `All time`).
  - Unified `All`-provider stackable metrics (`Cost`, `Requests`, `Tokens`) onto **By-App Stacked** charts (`按应用堆叠`), removing the redundant single-color `Bars` mode under `All` (with `Heatmap | By app` under `All time`, while keeping non-additive `Cache hit rate` as a restrained monochrome rate bar chart).
  - Added `costByProvider` (`ProviderCostSchema`) to `UsageBucketSchema` and `server/usage.ts` bucket aggregation so `Cost` stacks accurately across Claude Code, Codex, and Antigravity.
- **Architectural Monochrome `All` + Semantic Brand Isolation (`client/icons/brands.ts`, `client/ui.tsx`, `client/date-range-picker.tsx`, `client/charts.tsx`)**:
  - Replaced the loud electric violet `#8B5CF6` with calm high-contrast architectural monochrome ink (`theme.colors.foreground` + automatic WCAG-calibrated `contrastInkForFill` button/calendar ink) and a refined 3-dot brand spectrum mark on the `All` tab — reserving chromatic hues exclusively for the three official provider brands (Claude terracotta `#D97757`, Codex emerald `#10A37F`, Antigravity cobalt `#4285F4`).
  - Added a WCAG-calibrated monochrome luminance ramp (`0.50 → 0.96`) with inset selected cell rings and an inline 3-provider proportional micro-bar & labeled share breakdown in the `UsageHeatmap` day readout under `All`.
- **Refreshed Showcase Previews & Bilingual Docs (`README.md`, `README.zh-CN.md`, `OVERVIEW.md`, `OVERVIEW.zh-CN.md`, `assets/screenshots/`)**:
  - Re-rendered all 8 showcase previews and updated documentation to reflect the monochrome `All` design, 3-dot brand spectrum mark, and unified stacked chart rules.

Install: `paseo plugin add git:jjayjackie/SessionManager`, or extract the archive below on the daemon machine and run `paseo plugin install <path>`.
Verify downloads with `SHA256SUMS.txt`.
