SessionManager 0.4.5 for Paseo: responsive full-range bar charts for date ranges over 30 days, keyboard time entry in the Date-Time Range Picker, and cross-year / DST / accessibility polish.

- **Responsive >30-Day Bar Charts & Timeline Clarity (`client/charts.tsx`, `client/usage-view.tsx`, `server/usage.ts`, `client/format.ts`)**:
  - Replaced the hardcoded `> 32`-bucket horizontal-scroll cutoff in `BarTrendChart` with viewport-aware fit-first sizing so 60–180+ day custom ranges display completely in-view without clipping active bars off-screen.
  - Kept a single persistent `<ScrollView>` across scrollable and non-scrollable layouts so resizes never drop keyboard focus; when ultra-long ranges or narrow viewports still overflow, shows a visible scrollbar, a named scroll region, and auto-scrolls to reveal the active/peak bucket while preserving manual scroll and focus across live refreshes.
  - Added accessible `‹` / `›` interval navigation controls (with Web/Android polite live-region updates and native iOS VoiceOver announcements), cross-year `YYYY-MM-DD` endpoint and January rollover axis labels, automatic weekly bucketing above 995 days, dashed gap dividers + legend for omitted inactive periods, and visible explicit `23:59` exclusive ends in toolbar range summaries.
- **Keyboard Time Entry & DST-Safe Stepping in DateRangePicker (`client/date-range-picker.tsx`, `client/web.ts`)**:
  - Replaced static hour/minute labels inside the expanded time panel with editable `<TimePartInput>` fields supporting direct digit typing from any caret/selection position, full-width IME digits, consistent overflow clamping, and `ArrowUp`/`ArrowDown`/`Enter`.
  - Upgraded the top date and `HH:MM` inputs with bordered field affordance, lifted rigid `maxLength` lockouts, Chinese full-width `：` / `／` / `－` normalization, `1430 → 14:30` auto-formatting, blur and direct-confirm normalization, Web initial-click select-all with canceled-gesture cleanup, and UTC-instant `stepDateTime` (carrying dates across midnight, stepping blank full-day ends from next midnight, and preserving DST offsets across edits and steps).

Install: `paseo plugin add git:jjayjackie/SessionManager`, or extract the archive below on the daemon machine and run `paseo plugin install <path>`.
Verify downloads with `SHA256SUMS.txt`.
