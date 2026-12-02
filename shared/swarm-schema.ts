import { z } from "zod";

const count = z.number().int().nonnegative();
const nullableString = z.string().nullable();

export const SwarmMemberStateSchema = z.enum(["working", "waiting", "stopped", "killed"]);
export type SwarmMemberState = z.infer<typeof SwarmMemberStateSchema>;

export const SwarmMemberRoleSchema = z.enum(["coordinator", "worker"]);
export type SwarmMemberRole = z.infer<typeof SwarmMemberRoleSchema>;

export const SwarmPostKindSchema = z.enum(["brief", "message"]);
export type SwarmPostKind = z.infer<typeof SwarmPostKindSchema>;

export const SwarmPlanGoalSchema = z.object({
  title: z.string(),
  line: z.string(),
});
export type SwarmPlanGoal = z.infer<typeof SwarmPlanGoalSchema>;

export const SwarmPlanThreadSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string(),
  tasks: z.array(z.string()),
});
export type SwarmPlanThread = z.infer<typeof SwarmPlanThreadSchema>;

export const SwarmPlanSchema = z.object({
  goal: SwarmPlanGoalSchema.nullable(),
  tasks: z.record(z.string(), z.string()),
  threads: z.array(SwarmPlanThreadSchema),
});
export type SwarmPlan = z.infer<typeof SwarmPlanSchema>;

export const SwarmCountsSchema = z.object({
  total: count,
  working: count,
  waiting: count,
  stopped: count,
  killed: count,
});
export type SwarmCounts = z.infer<typeof SwarmCountsSchema>;

export const SwarmMemberSchema = z.object({
  name: z.string(),
  conversationId: z.string(),
  sessionKey: nullableString,
  role: SwarmMemberRoleSchema,
  state: SwarmMemberStateSchema,
  wakeMode: z.string(),
  model: nullableString,
  workspaceMode: z.string(),
  waitSince: count,
  lastReadSeq: count,
  unreadCount: count.nullable(),
  task: nullableString,
  stepCount: count.nullable(),
  lastActiveAt: nullableString,
  lastPostSeq: count.nullable(),
  lastPostTime: nullableString,
});
export type SwarmMember = z.infer<typeof SwarmMemberSchema>;

export const SwarmPostSchema = z.object({
  seq: count,
  agent: z.string(),
  kind: SwarmPostKindSchema,
  time: z.string(),
  text: z.string(),
  truncated: z.boolean(),
});
export type SwarmPost = z.infer<typeof SwarmPostSchema>;

export const SwarmStatusInputSchema = z.object({
  agentId: z.string().min(1).max(200).optional(),
  sessionId: z.string().min(1).max(200).optional(),
  provider: z.string().min(1).max(120).optional(),
  boardLimit: z.number().int().min(1).max(100).default(20),
});
export type SwarmStatusInput = z.input<typeof SwarmStatusInputSchema>;
export type SwarmStatusQuery = z.output<typeof SwarmStatusInputSchema>;

export const SwarmStatusOutputSchema = z.object({
  active: z.boolean(),
  swarmId: nullableString,
  title: nullableString,
  createdAt: nullableString,
  coordinatorSessionId: nullableString,
  viewerMemberName: nullableString,
  headSeq: count.nullable(),
  headSeqUnknown: z.boolean().default(false),
  counts: SwarmCountsSchema,
  plan: SwarmPlanSchema.nullable(),
  members: z.array(SwarmMemberSchema),
  recentPosts: z.array(SwarmPostSchema),
});
export type SwarmStatusOutput = z.infer<typeof SwarmStatusOutputSchema>;
