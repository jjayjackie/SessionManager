import { z } from "zod";
import { TokenBreakdownSchema } from "./usage-schema";

const count = z.number().int().nonnegative();
const measurement = z.number().nonnegative().nullable();
const nullableString = z.string().nullable();

export const ConversationRoleSchema = z.enum(["user", "assistant", "system"]);
export type ConversationRole = z.infer<typeof ConversationRoleSchema>;

export const ConversationRoleFilterSchema = z.enum(["all", "user", "assistant", "tools", "errors"]);
export type ConversationRoleFilter = z.infer<typeof ConversationRoleFilterSchema>;

export const ConversationOrderSchema = z.enum(["asc", "desc"]);
export type ConversationOrder = z.infer<typeof ConversationOrderSchema>;

export const ConversationSourceFileSchema = z.enum(["full", "compact", "fallback"]);
export type ConversationSourceFile = z.infer<typeof ConversationSourceFileSchema>;

export const ConversationStepKindSchema = z.enum([
  "thinking",
  "tool",
  "command",
  "file_change",
  "commentary",
  "compaction",
  "error",
]);
export type ConversationStepKind = z.infer<typeof ConversationStepKindSchema>;

export const ConversationStepStatusSchema = z.enum(["ok", "error", "running", "aborted"]);
export type ConversationStepStatus = z.infer<typeof ConversationStepStatusSchema>;

export const ConversationStepSchema = z.object({
  id: z.string(),
  index: count,
  kind: ConversationStepKindSchema,
  name: z.string(),
  summary: z.string(),
  status: ConversationStepStatusSchema,
  exitCode: z.number().int().nullable(),
  durationMs: measurement,
  timestamp: nullableString,
  argsPreview: nullableString,
  argsTruncated: z.boolean(),
  argsLines: count,
  outputPreview: nullableString,
  outputTruncated: z.boolean(),
  outputLines: count,
});
export type ConversationStep = z.infer<typeof ConversationStepSchema>;

export const ConversationStepStatsSchema = z.object({
  totalSteps: count,
  thinkingCount: count,
  toolCount: count,
  commandCount: count,
  errorCount: count,
  totalDurationMs: measurement,
});
export type ConversationStepStats = z.infer<typeof ConversationStepStatsSchema>;

export const ConversationTurnSchema = z.object({
  id: z.string(),
  index: count,
  turnIndex: count,
  turnRevision: z.string().default(""),
  role: ConversationRoleSchema,
  timestamp: nullableString,
  endTimestamp: nullableString,
  model: nullableString,
  text: z.string(),
  textTruncated: z.boolean(),
  textLength: count,
  tokens: TokenBreakdownSchema.nullable(),
  durationMs: measurement,
  steps: z.array(ConversationStepSchema),
  totalStepCount: count.default(0),
  stepsTruncated: z.boolean().default(false),
  stepStats: ConversationStepStatsSchema,
});
export type ConversationTurn = z.infer<typeof ConversationTurnSchema>;

export const ConversationInputSchema = z.object({
  key: z.string().min(1).max(600),
  offset: count.max(100_000).default(0),
  limit: z.number().int().min(1).max(100).default(30),
  order: ConversationOrderSchema.default("asc"),
  search: z.string().max(200).default(""),
  roleFilter: ConversationRoleFilterSchema.default("all"),
  includeThinking: z.boolean().default(true),
  revision: z.string().max(120).optional(),
  generation: z.string().max(120).optional(),
  beforeTurnIndex: count.optional(),
  afterTurnIndex: count.optional(),
  cursorAnchorHash: z.string().max(120).optional(),
  maxInlineSteps: z.number().int().min(0).max(200).default(40),
});
export type ConversationInput = z.input<typeof ConversationInputSchema>;
export type ConversationQuery = z.output<typeof ConversationInputSchema>;

export const ConversationOutputSchema = z.object({
  revision: z.string(),
  generation: z.string().default(""),
  staleRevision: z.boolean().default(false),
  turns: z.array(ConversationTurnSchema),
  totalTurns: count,
  matchedTurns: count,
  offset: count,
  limit: count,
  hasMore: z.boolean(),
  nextBeforeTurnIndex: count.nullable().default(null),
  nextAfterTurnIndex: count.nullable().default(null),
  nextBeforeAnchorHash: z.string().nullable().default(null),
  nextAfterAnchorHash: z.string().nullable().default(null),
  totalSteps: count,
  totalCommands: count,
  totalErrors: count,
  sourceFile: ConversationSourceFileSchema,
});
export type ConversationOutput = z.infer<typeof ConversationOutputSchema>;

export const ConversationContentFieldSchema = z.enum(["text", "args", "output"]);
export type ConversationContentField = z.infer<typeof ConversationContentFieldSchema>;

export const ConversationContentInputSchema = z.object({
  key: z.string().min(1).max(600),
  turnId: z.string().min(1).max(120),
  stepId: z.string().min(1).max(120).optional(),
  field: ConversationContentFieldSchema,
  revision: z.string().max(120).optional(),
  generation: z.string().max(120).optional(),
  turnRevision: z.string().max(120).optional(),
});
export type ConversationContentInput = z.input<typeof ConversationContentInputSchema>;
export type ConversationContentQuery = z.output<typeof ConversationContentInputSchema>;

export const ConversationContentOutputSchema = z.object({
  content: z.string(),
  truncated: z.boolean(),
  totalBytes: count,
  totalLines: count,
  revision: z.string().default(""),
  generation: z.string().default(""),
  staleRevision: z.boolean().default(false),
});
export type ConversationContentOutput = z.infer<typeof ConversationContentOutputSchema>;

export const ConversationStepsInputSchema = z.object({
  key: z.string().min(1).max(600),
  turnId: z.string().min(1).max(120),
  revision: z.string().max(120).optional(),
  generation: z.string().max(120).optional(),
  turnRevision: z.string().max(120).optional(),
  offset: count.max(100_000).default(0),
  limit: z.number().int().min(1).max(100).default(40),
  includeThinking: z.boolean().default(true),
});
export type ConversationStepsInput = z.input<typeof ConversationStepsInputSchema>;
export type ConversationStepsQuery = z.output<typeof ConversationStepsInputSchema>;

export const ConversationStepsOutputSchema = z.object({
  turnId: z.string(),
  revision: z.string(),
  generation: z.string().default(""),
  staleRevision: z.boolean().default(false),
  steps: z.array(ConversationStepSchema),
  totalStepCount: count,
  offset: count,
  nextOffset: count.default(0),
  hasMore: z.boolean(),
});
export type ConversationStepsOutput = z.infer<typeof ConversationStepsOutputSchema>;
