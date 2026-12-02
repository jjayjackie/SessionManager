import { z } from "zod";

export const PROVIDERS = ["claude", "codex", "antigravity"] as const;
export const ProviderSchema = z.enum(PROVIDERS);
export const ProviderFilterSchema = z.enum(["all", ...PROVIDERS]);
export const SessionStateSchema = z.enum(["running", "recent", "idle"]);
export const ProviderCountsSchema = z.object({ claude: z.number(), codex: z.number(), antigravity: z.number() });

const count = z.number().int().nonnegative();
const measurement = z.number().nonnegative().nullable();
const nullableString = z.string().nullable();
const pricingCoverage = z.enum(["full", "partial", "none"]);
const speedGranularity = z.enum(["generation", "turn"]);

export const TokenBreakdownSchema = z.object({
  input: count.nullable(),
  cacheWrite: count.nullable(),
  cacheRead: count.nullable(),
  output: count.nullable(),
  reasoning: count.nullable(),
  total: count.nullable(),
  cacheSplitKnown: z.boolean(),
});
export type TokenBreakdown = z.infer<typeof TokenBreakdownSchema>;

export const CompactionEventSchema = z.object({
  timestamp: nullableString, preTokens: measurement, postTokens: measurement, model: nullableString,
});
export type CompactionEvent = z.infer<typeof CompactionEventSchema>;

export const SpeedPointSchema = z.object({
  id: z.string().optional(),
  index: count, timestamp: nullableString, model: nullableString, tokensPerSec: z.number().nonnegative(),
  outputTokens: count, durationMs: z.number().positive(), ttftMs: measurement, granularity: speedGranularity,
});
export type SpeedPoint = z.infer<typeof SpeedPointSchema>;

export const CONTEXT_CATEGORY_KEYS = [
  "user_messages",
  "agent_responses",
  "tool_calls",
  "system_prompt",
  "system_tools",
  "rules",
  "skills",
  "subagents",
  "mcp_tools",
  "system_messages",
] as const;
export const ContextCategoryKeySchema = z.enum(CONTEXT_CATEGORY_KEYS);
export type ContextCategoryKey = z.infer<typeof ContextCategoryKeySchema>;

export const ContextCategoryItemSchema = z.object({
  key: ContextCategoryKeySchema,
  tokens: z.number().nonnegative(),
  percentOfWindow: measurement,
  exact: z.boolean().default(false),
});
export type ContextCategoryItem = z.infer<typeof ContextCategoryItemSchema>;

export const ContextRoleKindSchema = z.enum(["planner", "executor", "main", "subagent", "advisor"]);
export type ContextRoleKind = z.infer<typeof ContextRoleKindSchema>;

export const ContextRoleSnapshotSchema = z.object({
  role: z.string(),
  roleKind: ContextRoleKindSchema.default("main"),
  displayLabel: nullableString.default(null),
  model: nullableString,
  active: z.boolean(),
  usedTokens: measurement,
  windowTokens: measurement,
  windowEstimated: z.boolean(),
  usedPercent: measurement,
  cacheReadTokens: measurement,
  newInputTokens: measurement,
  updatedAt: nullableString,
});
export type ContextRoleSnapshot = z.infer<typeof ContextRoleSnapshotSchema>;

export const QuotaWindowSchema = z.object({
  windowMinutes: measurement, usedPercent: measurement, remainingPercent: measurement, resetsAt: nullableString,
});
export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;
export const QuotaGroupSnapshotSchema = z.object({
  label: z.string(), current: z.boolean(), fiveHour: QuotaWindowSchema.nullable(), weekly: QuotaWindowSchema.nullable(),
  observedAt: nullableString,
});
export type QuotaGroupSnapshot = z.infer<typeof QuotaGroupSnapshotSchema>;

export const StatusEventSchema = z.object({
  timestamp: nullableString, kind: z.enum(["started", "turn_complete", "turn_aborted", "compacted", "error", "status_snapshot"]),
  model: nullableString, detail: nullableString, durationMs: measurement, ttftMs: measurement, errorStatus: measurement,
});
export type StatusEvent = z.infer<typeof StatusEventSchema>;

export const SessionTelemetrySummarySchema = z.object({
  latestModel: nullableString, totalTokens: measurement, contextUsedPercent: measurement, contextUsedTokens: measurement,
  contextWindowTokens: measurement, compactionCount: count, estimatedCostUsd: measurement, cacheHitRate: measurement,
  avgSpeedTokPerSec: measurement,
});
export type SessionTelemetrySummary = z.infer<typeof SessionTelemetrySummarySchema>;

export const SessionContextStatusSchema = z.object({
  observedAt: nullableString,
  source: z.enum(["live", "history"]),
  context: z.object({
    usedTokens: measurement, windowTokens: measurement, windowEstimated: z.boolean(), usedPercent: measurement,
    remainingTokens: measurement, cacheReadTokens: measurement, cacheWriteTokens: measurement, newInputTokens: measurement,
    cacheReusePercent: measurement, compactionCount: count, compactions: z.array(CompactionEventSchema),
    roles: z.array(ContextRoleSnapshotSchema), latestModel: nullableString, categoryBreakdownSupported: z.boolean(),
    categories: z.array(ContextCategoryItemSchema).default([]),
    autoCompactTokens: measurement.default(null),
    checkpointBufferTokens: measurement.default(null),
  }),
  stats: z.object({
    turns: measurement, steps: measurement, requests: count, tokens: TokenBreakdownSchema, estimatedCostUsd: measurement,
    pricingCoverage, cacheHitRate: measurement, avgSpeedTokPerSec: measurement, peakSpeedTokPerSec: measurement,
    latestSpeedTokPerSec: measurement, speedGranularity: speedGranularity.nullable(), speedSeries: z.array(SpeedPointSchema),
    modelTimeMs: measurement, toolTimeMs: measurement, avgTtftMs: measurement, latestTtftMs: measurement, errorCount: count,
  }),
  status: z.object({
    currentState: SessionStateSchema, lastOutcome: z.enum(["running", "completed", "aborted", "error", "idle", "unknown"]),
    quotas: z.array(QuotaGroupSnapshotSchema), timeline: z.array(StatusEventSchema),
  }),
});
export type SessionContextStatus = z.infer<typeof SessionContextStatusSchema>;

export const UsageRangeSchema = z.enum(["today", "24h", "7d", "14d", "30d", "month", "all", "custom"]);
export type UsageRange = z.infer<typeof UsageRangeSchema>;
export const UsageGranularitySchema = z.enum(["auto", "hour", "day", "week"]);
export const UsageSortKeySchema = z.enum(["time", "tokens", "cost", "speed", "ttft", "cacheHit"]);
export type UsageSortKey = z.infer<typeof UsageSortKeySchema>;
const customDate = z.iso.datetime({ offset: true }).nullable().default(null);
export const UsageQueryInputSchema = z.object({
  range: UsageRangeSchema.default("today"),
  startIso: customDate,
  endIso: customDate,
  granularity: UsageGranularitySchema.default("auto"),
  /** Browser Date.getTimezoneOffset() sign convention, in minutes. */
  tzOffsetMinutes: z.number().int().min(-840).max(840).default(0),
  timeZone: z.string().max(100).nullable().default(null),
  provider: ProviderFilterSchema.default("all"),
  vendor: z.string().max(200).nullable().default(null),
  model: z.string().max(200).nullable().default(null),
  projectKey: z.string().max(600).nullable().default(null),
  sessionKey: z.string().max(600).nullable().default(null),
  statusFilter: z.enum(["all", "ok", "error"]).default("all"),
  search: z.string().max(200).default(""),
  sort: UsageSortKeySchema.default("time"),
  direction: z.enum(["asc", "desc"]).default("desc"),
  page: count.max(100_000).default(0),
  pageSize: count.min(5).max(200).default(50),
  refresh: z.boolean().default(false),
}).refine(({ range, startIso, endIso }) => range !== "custom" || (
  startIso !== null && (endIso === null || Date.parse(startIso) < Date.parse(endIso))
), { path: ["endIso"], message: "invalid_custom_range" });
export type UsageInput = z.input<typeof UsageQueryInputSchema>;
export type UsageQuery = z.output<typeof UsageQueryInputSchema>;

export const UsageSummarySchema = z.object({
  requests: count, errorRequests: count, pricedRequests: count, tokens: TokenBreakdownSchema, costUsd: measurement,
  pricingCoverage, cacheHitRate: measurement, avgSpeedTokPerSec: measurement, avgTtftMs: measurement,
});
export type UsageSummary = z.infer<typeof UsageSummarySchema>;

export const ProviderCostSchema = z.object({
  claude: z.number().nonnegative(),
  codex: z.number().nonnegative(),
  antigravity: z.number().nonnegative(),
});
export type ProviderCost = z.infer<typeof ProviderCostSchema>;

export const UsageBucketSchema = z.object({
  key: z.string(), label: z.string(), startIso: z.string(), endIso: z.string(),
  requests: count, tokens: TokenBreakdownSchema, costUsd: measurement, pricedRequests: count, cacheHitRate: measurement,
  byProvider: ProviderCountsSchema, tokensByProvider: ProviderCountsSchema,
  costByProvider: ProviderCostSchema.default({ claude: 0, codex: 0, antigravity: 0 }),
});
export type UsageBucket = z.infer<typeof UsageBucketSchema>;

export const UsageBreakdownRowSchema = UsageSummarySchema.omit({ pricedRequests: true }).extend({
  id: z.string(), label: z.string(), sublabel: nullableString, provider: ProviderSchema.nullable(), sharePercent: z.number().nonnegative(),
});
export type UsageBreakdownRow = z.infer<typeof UsageBreakdownRowSchema>;

export const UsageRequestLogSchema = z.object({
  id: z.string(), timestamp: nullableString, provider: ProviderSchema, vendor: z.string(), model: nullableString, normalizedModel: nullableString,
  sessionKey: z.string(), sessionTitle: z.string(), projectPath: z.string(), isSubagent: z.boolean(),
  tokens: TokenBreakdownSchema, cacheHitRate: measurement.default(null), costUsd: measurement, speedTokPerSec: measurement, speedGranularity: speedGranularity.nullable(),
  ttftMs: measurement, durationMs: measurement, statusCode: measurement, isError: z.boolean(),
});
export type UsageRequestLog = z.infer<typeof UsageRequestLogSchema>;

export const AgentTelemetryInputSchema = z.object({
  agentId: z.string().min(1).max(200).optional(),
  provider: z.string().min(1).max(120).optional(),
  sessionId: z.string().min(1).max(200).optional(),
  cwd: z.string().max(1000).optional(),
});
export type AgentTelemetryInput = z.input<typeof AgentTelemetryInputSchema>;
export type AgentTelemetryQuery = z.output<typeof AgentTelemetryInputSchema>;

export const AgentTelemetryOutputSchema = z.object({
  found: z.boolean(),
  sessionKey: nullableString,
  provider: ProviderSchema.nullable(),
  sessionId: nullableString,
  state: SessionStateSchema,
  models: z.array(z.string()),
  telemetry: SessionContextStatusSchema.nullable(),
  summary: SessionTelemetrySummarySchema.nullable(),
  hasSwarm: z.boolean().default(false),
});
export type AgentTelemetryOutput = z.infer<typeof AgentTelemetryOutputSchema>;

const facet = z.object({ id: z.string(), label: z.string(), requests: count });
export const UsageOutputSchema = z.object({
  summary: UsageSummarySchema, resolvedGranularity: z.enum(["hour", "day", "week"]),
  rangeStartIso: nullableString, rangeEndIso: z.string(), buckets: z.array(UsageBucketSchema),
  byApp: z.array(UsageBreakdownRowSchema), byVendor: z.array(UsageBreakdownRowSchema),
  byModel: z.array(UsageBreakdownRowSchema), byProject: z.array(UsageBreakdownRowSchema),
  requests: z.array(UsageRequestLogSchema), totalRequests: count, page: count, pageSize: count,
  facets: z.object({
    byProvider: ProviderCountsSchema, vendors: z.array(facet), models: z.array(facet), projects: z.array(facet),
  }),
  scannedAt: nullableString, scanning: z.object({ done: count, total: count }).nullable(),
});
export type UsageOutput = z.infer<typeof UsageOutputSchema>;
