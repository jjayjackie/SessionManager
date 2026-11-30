import type { ProviderId } from "../shared/schema";
import type { TokenBreakdown } from "../shared/usage-schema";

// Static standard API reference rates (USD per million tokens).
// Format: [contextWindow, newInput, output, cacheWrite, cacheRead]
// Claude: standard Anthropic Platform rates (5m cache write = 1.25x input; cache read = published discount).
// Codex / OpenAI: standard API rates (GPT-5/5.4/6.2 standard short-context schedule).
// Antigravity / Google Gemini: standard Gemini API rates (Dec 1, 2026 standard schedule for Gemini 4; >200k tier for Gemini 2.5/3 Pro).
const reference = new Map<string, readonly [number, number, number, number, number]>([
  // Claude Code (Anthropic)
  ["claude-haiku-3-5", [200_000, 0.8, 4, 1, 0.08]],
  ["claude-3-5-haiku", [200_000, 0.8, 4, 1, 0.08]],
  ["claude-haiku-4-5", [200_000, 1, 5, 1.25, 0.1]],
  ["claude-haiku-5-5", [1_000_000, 0.1, 0.5, 0.125, 0.01]],
  ["claude-3-5-sonnet", [200_000, 3, 15, 3.75, 0.3]],
  ["claude-3-7-sonnet", [200_000, 3, 15, 3.75, 0.3]],
  ["claude-sonnet-4", [200_000, 3, 15, 3.75, 0.3]],
  ["claude-sonnet-4-5", [200_000, 3, 15, 3.75, 0.3]],
  ["claude-sonnet-4-6", [1_000_000, 3, 15, 3.75, 0.3]],
  ["claude-sonnet-5", [1_000_000, 2, 10, 2.5, 0.2]],
  ["claude-sonnet-5-5", [1_000_000, 2, 10, 2.5, 0.1]],
  ["claude-fable-5", [1_000_000, 10, 50, 12.5, 1]],
  ["claude-fable-5-1", [1_000_000, 10, 50, 12.5, 0.25]],
  ["claude-fable-5-2", [1_000_000, 8, 40, 10, 0.2]],
  ["claude-3-opus", [200_000, 15, 75, 18.75, 1.5]],
  ["claude-opus-4", [200_000, 15, 75, 18.75, 1.5]],
  ["claude-opus-4-1", [200_000, 15, 75, 18.75, 1.5]],
  ["claude-opus-4-5", [200_000, 5, 25, 6.25, 0.5]],
  ["claude-opus-4-6", [1_000_000, 5, 25, 6.25, 0.5]],
  ["claude-opus-4-7", [1_000_000, 5, 25, 6.25, 0.5]],
  ["claude-opus-4-8", [1_000_000, 5, 25, 6.25, 0.5]],
  ["claude-opus-5", [1_000_000, 5, 25, 6.25, 0.5]],
  ["claude-opus-5-5", [1_000_000, 4, 20, 5, 0.2]],

  // Codex (OpenAI)
  ["gpt-5", [400_000, 1.25, 10, 1.25, 0.125]],
  ["gpt-5-codex", [400_000, 1.25, 10, 1.25, 0.125]],
  ["gpt-5-mini", [400_000, 0.25, 2, 0.25, 0.025]],
  ["gpt-5-nano", [400_000, 0.05, 0.4, 0.05, 0.005]],
  ["gpt-5.1", [400_000, 1.25, 10, 1.25, 0.125]],
  ["gpt-5.1-codex", [400_000, 1.25, 10, 1.25, 0.125]],
  ["gpt-5.1-codex-max", [400_000, 1.25, 10, 1.25, 0.125]],
  ["gpt-5.1-codex-mini", [400_000, 0.25, 2, 0.25, 0.025]],
  ["gpt-5.2", [400_000, 1.75, 14, 1.75, 0.175]],
  ["gpt-5.2-codex", [400_000, 1.75, 14, 1.75, 0.175]],
  ["gpt-5.3", [400_000, 1.75, 14, 1.75, 0.175]],
  ["gpt-5.3-codex", [400_000, 1.75, 14, 1.75, 0.175]],
  ["gpt-5.4", [1_050_000, 2.5, 15, 2.5, 0.25]],
  ["gpt-5.4-mini", [400_000, 0.75, 4.5, 0.75, 0.075]],
  ["gpt-6.2-sol", [1_050_000, 2, 10, 2.5, 0.1]],
  ["gpt-6-astra", [1_050_000, 10, 50, 12.5, 1]],
  ["gpt-6.2-astra", [1_050_000, 8, 40, 10, 0.4]],
  ["codex-mini", [200_000, 1.5, 6, 1.5, 0.375]],
  ["o3", [200_000, 2, 8, 2, 0.5]],
  ["o3-mini", [200_000, 1.1, 4.4, 1.1, 0.275]],
  ["o4-mini", [200_000, 1.1, 4.4, 1.1, 0.275]],

  // Antigravity (Google Gemini)
  ["gemini-2.5-flash-lite", [1_048_576, 0.1, 0.4, 0, 0.01]],
  ["gemini-2.5-flash", [1_048_576, 0.3, 2.5, 0, 0.03]],
  ["gemini-2.5-pro", [1_048_576, 1.25, 10, 0, 0.125]],
  ["gemini-3-flash", [1_048_576, 0.5, 3, 0, 0.05]],
  ["gemini-3.1-flash", [1_048_576, 0.5, 3, 0, 0.05]],
  ["gemini-3-pro", [1_048_576, 2, 12, 0, 0.2]],
  ["gemini-3.1-pro", [1_048_576, 2, 12, 0, 0.2]],
  ["gemini-4-hydrogen", [1_048_576, 1.5, 7.5, 0, 0.075]],
  ["gemini-4-hydrogen-tiered", [1_048_576, 1.5, 7.5, 0, 0.075]],
  ["gemini-4-neon", [1_048_576, 3, 15, 0, 0.15]],
  ["gemini-4-carbon", [1_048_576, 4, 20, 0, 0.2]],
]);

const LONG_CONTEXT_GEMINI_PRO = new Set(["gemini-3-pro", "gemini-3.1-pro"]);
const LONG_CONTEXT_OPENAI_272K = new Set(["gpt-5.4", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.2-astra"]);
const PROVIDER_PREFIX = /^(?:anthropic|openai|google|models|codex-config-guard|claude-config-guard)\//;
const VERSION_SUFFIX = /(?:@\d{8}|-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest|preview|exp))$/;
const EFFORT_SUFFIX = /-(?:low|medium|high|xhigh|max|ultra|minimal|thinking)$/;

export function normalizeModelId(raw: string): string {
  const model = raw.trim().toLowerCase().replace(PROVIDER_PREFIX, "");
  if (reference.has(model)) return model;
  const unversioned = model.replace(VERSION_SUFFIX, "");
  if (reference.has(unversioned)) return unversioned;
  const withoutEffort = unversioned.replace(EFFORT_SUFFIX, "");
  if (reference.has(withoutEffort)) return withoutEffort;
  const withoutEffortAndVersion = withoutEffort.replace(VERSION_SUFFIX, "");
  if (reference.has(withoutEffortAndVersion)) return withoutEffortAndVersion;
  return unversioned;
}

export function referenceContextWindow(model: string | null): number | null {
  return model ? reference.get(normalizeModelId(model))?.[0] ?? null : null;
}

export function estimateCostUsd(
  _provider: ProviderId,
  _vendor: string,
  model: string | null,
  tokens: TokenBreakdown,
): number | null {
  if (!model) return null;
  const normalized = normalizeModelId(model);
  const pricing = reference.get(normalized);
  if (!pricing) return null;
  const { input, output, cacheWrite, cacheRead } = tokens;
  if (input === null || output === null) return null;
  const [, inputRate, outputRate, cacheWriteRate, cacheReadRate] = pricing;
  const isClaude = normalized.startsWith("claude-");
  if (isClaude && cacheRead === null && cacheWrite === null) {
    if (normalized === "claude-haiku-5-5" && input > 100_000) {
      return (input * inputRate * 5 + output * outputRate * 5) / 1_000_000;
    }
    return (input * inputRate + output * outputRate) / 1_000_000;
  }
  if (!tokens.cacheSplitKnown || cacheRead === null || (isClaude && cacheWrite === null && cacheWriteRate !== 0 && cacheWriteRate !== inputRate)) {
    return null;
  }
  const promptTokens = input + cacheRead + (cacheWrite ?? 0);
  if (normalized === "claude-haiku-5-5" && promptTokens > 100_000) {
    return (
      (input * inputRate + output * outputRate + (cacheWrite ?? 0) * cacheWriteRate + cacheRead * cacheReadRate) * 5
    ) / 1_000_000;
  }
  if (LONG_CONTEXT_OPENAI_272K.has(normalized) && promptTokens > 272_000) {
    return (
      input * inputRate * 2 +
      output * outputRate * 1.5 +
      (cacheWrite ?? 0) * cacheWriteRate * 2 +
      cacheRead * cacheReadRate * 2
    ) / 1_000_000;
  }
  if (normalized === "gemini-2.5-pro" && promptTokens > 200_000) {
    return (input * 2.5 + output * 15 + cacheRead * 0.25) / 1_000_000;
  }
  if (LONG_CONTEXT_GEMINI_PRO.has(normalized) && promptTokens > 200_000) {
    return (input * 4 + output * 18 + cacheRead * 0.4) / 1_000_000;
  }
  return (input * inputRate + output * outputRate + (cacheWrite ?? 0) * cacheWriteRate + cacheRead * cacheReadRate) / 1_000_000;
}
