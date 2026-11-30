import type { ProviderId } from "../shared/schema";
import type { TokenBreakdown } from "../shared/usage-schema";

// Static standard API reference rates (USD per million tokens). Claude writes use the 5-minute TTL.
// Model aliases without a verified public API equivalent are intentionally absent.
const reference = new Map<string, readonly [ProviderId | null, number, number, number, number, number]>([
  // Model: source, window, new input, output, cache write, cache read
  ["claude-haiku-4-5", [null, 200_000, 1, 5, 1.25, 0.1]],
  ["claude-sonnet-4", [null, 200_000, 3, 15, 3.75, 0.3]],
  ["claude-sonnet-4-5", [null, 200_000, 3, 15, 3.75, 0.3]],
  ["claude-sonnet-4-6", [null, 200_000, 3, 15, 3.75, 0.3]],
  ["claude-opus-4-5", [null, 200_000, 5, 25, 6.25, 0.5]],
  ["claude-opus-4-6", [null, 200_000, 5, 25, 6.25, 0.5]],
  ["gpt-5", ["codex", 400_000, 1.25, 10, 1.25, 0.125]],
  ["gpt-5-codex", ["codex", 400_000, 1.25, 10, 1.25, 0.125]],
  ["gpt-5.1-codex", ["codex", 400_000, 1.25, 10, 1.25, 0.125]],
  ["gpt-5.1-codex-mini", ["codex", 400_000, 0.25, 2, 0.25, 0.025]],
  ["gpt-5.2", ["codex", 400_000, 1.75, 14, 1.75, 0.175]],
  ["gpt-5.2-codex", ["codex", 400_000, 1.75, 14, 1.75, 0.175]],
  ["gemini-2.5-flash", ["antigravity", 1_048_576, 0.3, 2.5, 0, 0.03]],
  ["gemini-2.5-pro", ["antigravity", 1_048_576, 1.25, 10, 0, 0.125]],
]);

export function normalizeModelId(raw: string): string {
  const model = raw.trim().toLowerCase().replace(/^(anthropic|openai|google)\//, "");
  const unversioned = model.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest)$/, "");
  return reference.has(unversioned) ? unversioned : model;
}

export function referenceContextWindow(model: string | null): number | null {
  return model ? reference.get(normalizeModelId(model))?.[1] ?? null : null;
}

export function estimateCostUsd(provider: ProviderId, vendor: string, model: string | null, tokens: TokenBreakdown): number | null {
  if (!model) return null;
  const pricing = reference.get(model);
  if (!pricing || (pricing[0] !== null && pricing[0] !== provider) || (vendor !== "session_log" && vendor !== "openai")) return null;
  const { input, output, cacheWrite, cacheRead } = tokens;
  if (input === null || output === null) return null;
  if (model.startsWith("claude-") && cacheRead === null && cacheWrite === null) {
    return (input * pricing[2] + output * pricing[3]) / 1_000_000;
  }
  if (!tokens.cacheSplitKnown || cacheRead === null || (cacheWrite === null && pricing[4] !== 0 && pricing[4] !== pricing[2])) return null;
  if (model === "gemini-2.5-pro" && input + cacheRead + (cacheWrite ?? 0) > 200_000) {
    return (input * 2.5 + output * 15 + cacheRead * 0.25) / 1_000_000;
  }
  return (input * pricing[2] + output * pricing[3] + (cacheWrite ?? 0) * pricing[4] + cacheRead * pricing[5]) / 1_000_000;
}
