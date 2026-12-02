import type { ProviderId } from "./schema";
import type { TokenBreakdown } from "./usage-schema";

/** Plain helpers shared by the app and the daemon. No runtime-specific imports. */

/**
 * Per-request or aggregate cache hit rate on a 0–100 scale.
 * Matches `summarizeUsage` in `server/usage.ts` across Claude Code, Codex, and Antigravity.
 */
export function computeCacheHitRate(tokens: TokenBreakdown): number | null {
  if (!tokens.cacheSplitKnown || tokens.input === null || tokens.cacheRead === null) return null;
  const totalInput = tokens.input + tokens.cacheRead + (tokens.cacheWrite ?? 0);
  return totalInput > 0 ? (tokens.cacheRead / totalInput) * 100 : null;
}

/** POSIX single-quote a shell word. */
export function shellQuote(value: string): string {
  if (value !== "" && /^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface ResumeTarget {
  provider: ProviderId;
  sessionId: string;
  cwd: string;
  /** Provider configuration/data directory holding the session. */
  rootPath: string;
  isDefaultRoot: boolean;
}

/**
 * Builds the CLI command that reopens a session in its native coding agent.
 * - Claude Code: `cd <cwd> && [CLAUDE_CONFIG_DIR=<root>] claude --resume <id>`
 * - Codex:       `cd <cwd> && [CODEX_HOME=<root>] codex resume <id>`
 * - Antigravity: `cd <cwd> && agy --conversation <id>`
 */
export function resumeCommand(target: ResumeTarget): string {
  const parts: string[] = [];
  if (target.cwd) parts.push(`cd ${shellQuote(target.cwd)} &&`);
  if (target.provider === "claude") {
    if (!target.isDefaultRoot) parts.push(`CLAUDE_CONFIG_DIR=${shellQuote(target.rootPath)}`);
    parts.push("claude", "--resume", shellQuote(target.sessionId));
  } else if (target.provider === "codex") {
    if (!target.isDefaultRoot) parts.push(`CODEX_HOME=${shellQuote(target.rootPath)}`);
    parts.push("codex", "resume", shellQuote(target.sessionId));
  } else {
    parts.push("agy", "--conversation", shellQuote(target.sessionId));
  }
  return parts.join(" ");
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

function validMeasurement(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value >= 0;
}

export function formatTokens(value: number | null | undefined, locale?: string): string {
  return validMeasurement(value) ? new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(value) : "—";
}

export function formatUsd(value: number | null | undefined, locale?: string): string {
  return validMeasurement(value) ? new Intl.NumberFormat(locale, {
    style: "currency", currency: "USD", maximumFractionDigits: value > 0 && value < 0.01 ? 6 : 2,
  }).format(value) : "—";
}

/** Percent values on the wire are on a 0–100 scale. */
export function formatPercent(value: number | null | undefined, locale?: string): string {
  return validMeasurement(value) ? new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 }).format(value / 100) : "—";
}

export function formatDurationMs(value: number | null | undefined, locale?: string): string {
  if (!validMeasurement(value)) return "—";
  const [amount, unit] = value < 1_000 ? [value, "ms"] : value < 60_000 ? [value / 1_000, "s"] : [value / 60_000, "min"];
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(amount)} ${unit}`;
}

export function formatSpeed(value: number | null | undefined, locale?: string): string {
  return validMeasurement(value) ? `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value)} tok/s` : "—";
}

/**
 * Query keys always start with the host ID, so cached data from one host is never shown for
 * another, even if the app shares a cache between installations.
 */
export function hostKey(hostId: string, ...parts: readonly unknown[]): readonly unknown[] {
  return ["session-manager", hostId, ...parts];
}

/** Collapse whitespace and cut to `max` code points with an ellipsis. */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}
