import { z } from "zod";
import { ProviderSchema } from "./usage-schema";

const count = z.number().int().nonnegative();
const nullableString = z.string().nullable();

export const PASEO_AGENT_BUCKETS = [
  "needs_input",
  "running",
  "attention",
  "done",
  "archived",
] as const;

export const PaseoAgentBucketSchema = z.enum(PASEO_AGENT_BUCKETS);
export type PaseoAgentBucket = z.infer<typeof PaseoAgentBucketSchema>;

export const PaseoAgentStatusSchema = z.enum(["initializing", "idle", "running", "error", "closed"]);
export type PaseoAgentStatus = z.infer<typeof PaseoAgentStatusSchema>;

export const PaseoAttentionReasonSchema = z.enum(["finished", "error", "permission"]);
export type PaseoAttentionReason = z.infer<typeof PaseoAttentionReasonSchema>;

export const PaseoAgentBucketCountsSchema = z.object({
  total: count,
  needs_input: count,
  running: count,
  attention: count,
  done: count,
  archived: count,
});
export type PaseoAgentBucketCounts = z.infer<typeof PaseoAgentBucketCountsSchema>;

export const PaseoAgentItemSchema = z.object({
  id: z.string(),
  workspaceId: nullableString,
  title: nullableString,
  provider: z.string(),
  resolvedProvider: ProviderSchema.nullable(),
  model: nullableString,
  cwd: z.string(),
  status: PaseoAgentStatusSchema,
  bucket: PaseoAgentBucketSchema,
  requiresAttention: z.boolean(),
  attentionReason: PaseoAttentionReasonSchema.nullable(),
  pendingPermissionCount: count,
  backgroundRunningCount: count,
  lastError: nullableString,
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUserMessageAt: nullableString,
  archivedAt: nullableString,
  sessionId: nullableString,
  sessionKey: nullableString,
  labels: z.record(z.string(), z.string()).default({}),
  background: z.boolean().default(false),
});
export type PaseoAgentItem = z.infer<typeof PaseoAgentItemSchema>;

export const PaseoAgentsListInputSchema = z.object({
  includeBackground: z.boolean().default(false),
});
export type PaseoAgentsListInput = z.input<typeof PaseoAgentsListInputSchema>;
export type PaseoAgentsListQuery = z.output<typeof PaseoAgentsListInputSchema>;

export const PaseoAgentsListOutputSchema = z.object({
  items: z.array(PaseoAgentItemSchema),
  counts: PaseoAgentBucketCountsSchema,
  fetchedAt: z.string(),
});
export type PaseoAgentsListOutput = z.infer<typeof PaseoAgentsListOutputSchema>;

export const PaseoAgentControlActionSchema = z.enum(["stop", "markRead", "archive", "unarchive"]);
export type PaseoAgentControlAction = z.infer<typeof PaseoAgentControlActionSchema>;

export const PaseoAgentControlInputSchema = z.object({
  agentId: z.string().min(1).max(200),
  action: PaseoAgentControlActionSchema,
});
export type PaseoAgentControlInput = z.input<typeof PaseoAgentControlInputSchema>;

export const PaseoAgentControlOutputSchema = z.object({
  agentId: z.string(),
  action: PaseoAgentControlActionSchema,
  ok: z.boolean(),
  error: nullableString,
});
export type PaseoAgentControlOutput = z.infer<typeof PaseoAgentControlOutputSchema>;

/** Exact Paseo agent ID: no whitespace, >= 8 chars (rejects ambiguous short prefixes or titles). */
export const EXACT_AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
export const ExactAgentIdSchema = z.string().regex(EXACT_AGENT_ID_PATTERN, "Exact agent ID required");

export const PaseoAgentDeleteTargetSchema = z.object({
  id: ExactAgentIdSchema,
  expectedArchivedAt: z.string().trim().min(1, "expectedArchivedAt is required"),
});
export type PaseoAgentDeleteTarget = z.infer<typeof PaseoAgentDeleteTargetSchema>;

export const PaseoAgentsDeleteInputSchema = z.object({
  targets: z.array(PaseoAgentDeleteTargetSchema).min(1).max(500),
  confirm: z.literal(true),
});
export type PaseoAgentsDeleteInput = z.input<typeof PaseoAgentsDeleteInputSchema>;

export const PaseoAgentDeleteReasonSchema = z.enum([
  "not_found",
  "not_archived",
  "conflict",
  "running",
  "id_mismatch",
  "timeout_budget",
  "daemon_unavailable",
  "failed",
]);
export type PaseoAgentDeleteReason = z.infer<typeof PaseoAgentDeleteReasonSchema>;

export const PaseoAgentDeleteOutcomeSchema = z.enum(["deleted", "skipped", "deferred", "failed"]);
export type PaseoAgentDeleteOutcome = z.infer<typeof PaseoAgentDeleteOutcomeSchema>;

export const PaseoAgentDeleteResultSchema = z.object({
  agentId: z.string(),
  ok: z.boolean(),
  outcome: PaseoAgentDeleteOutcomeSchema.default("failed"),
  reason: PaseoAgentDeleteReasonSchema.nullable(),
  error: nullableString,
});
export type PaseoAgentDeleteResult = z.infer<typeof PaseoAgentDeleteResultSchema>;

/**
 * Partition invariant: `deletedCount + skippedCount + deferredCount + failedCount === results.length`.
 * `failedCount` counts only hard failures (`outcome === "failed"`).
 */
export const PaseoAgentsDeleteOutputSchema = z.object({
  results: z.array(PaseoAgentDeleteResultSchema),
  deletedCount: count,
  skippedCount: count.default(0),
  deferredCount: count.default(0),
  failedCount: count,
});
export type PaseoAgentsDeleteOutput = z.infer<typeof PaseoAgentsDeleteOutputSchema>;
