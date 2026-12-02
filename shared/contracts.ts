import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  PaseoAgentControlInputSchema,
  PaseoAgentControlOutputSchema,
  PaseoAgentsDeleteInputSchema,
  PaseoAgentsDeleteOutputSchema,
  PaseoAgentsListInputSchema,
  PaseoAgentsListOutputSchema,
} from "./agents-schema";
import {
  ConversationContentInputSchema,
  ConversationContentOutputSchema,
  ConversationInputSchema,
  ConversationOutputSchema,
  ConversationStepsInputSchema,
  ConversationStepsOutputSchema,
} from "./conversation-schema";
import {
  ExtensionListInputSchema,
  ExtensionListOutputSchema,
  ListBackupsOutputSchema,
  RollbackBackupInputSchema,
  RollbackBackupOutputSchema,
  ToggleExtensionInputSchema,
  ToggleExtensionOutputSchema,
} from "./extensions-schema";
import {
  DeleteInputSchema,
  DetailOutputSchema,
  ListInputSchema,
  ListOutputSchema,
  MatchingKeysOutputSchema,
  OperationOutputSchema,
  PreviewInputSchema,
  PreviewOutputSchema,
  PurgeInputSchema,
  RestoreInputSchema,
  TrashListOutputSchema,
} from "./schema";
import { PreferencesSchema } from "./settings";
import { SwarmStatusInputSchema, SwarmStatusOutputSchema } from "./swarm-schema";
import {
  AgentTelemetryInputSchema,
  AgentTelemetryOutputSchema,
  UsageOutputSchema,
  UsageQueryInputSchema,
} from "./usage-schema";

/**
 * Plugin RPCs. Paseo routes each call to the daemon of the host selected in the screen header,
 * so every scan, read, delete, restore, and extension toggle runs on that host.
 */
export const listSessions = defineRpc({ name: "sm.sessions.list", input: ListInputSchema, output: ListOutputSchema });
export const queryUsage = defineRpc({ name: "sm.usage.query", input: UsageQueryInputSchema, output: UsageOutputSchema });

export const listSessionKeys = defineRpc({ name: "sm.sessions.keys", input: ListInputSchema, output: MatchingKeysOutputSchema });

export const sessionDetail = defineRpc({
  name: "sm.sessions.detail",
  input: z.object({ key: z.string().min(1).max(600) }),
  output: DetailOutputSchema,
});

export const sessionConversation = defineRpc({
  name: "sm.sessions.conversation",
  input: ConversationInputSchema,
  output: ConversationOutputSchema,
});

export const sessionConversationContent = defineRpc({
  name: "sm.sessions.conversation-content",
  input: ConversationContentInputSchema,
  output: ConversationContentOutputSchema,
});

export const sessionConversationSteps = defineRpc({
  name: "sm.sessions.conversation-steps",
  input: ConversationStepsInputSchema,
  output: ConversationStepsOutputSchema,
});

export const previewDelete = defineRpc({ name: "sm.sessions.preview-delete", input: PreviewInputSchema, output: PreviewOutputSchema });

export const deleteSessions = defineRpc({ name: "sm.sessions.delete", input: DeleteInputSchema, output: OperationOutputSchema });

export const listTrash = defineRpc({ name: "sm.trash.list", input: z.object({}), output: TrashListOutputSchema });

export const restoreTrash = defineRpc({ name: "sm.trash.restore", input: RestoreInputSchema, output: OperationOutputSchema });

export const purgeTrash = defineRpc({ name: "sm.trash.purge", input: PurgeInputSchema, output: OperationOutputSchema });

export const listExtensions = defineRpc({
  name: "sm.extensions.list",
  input: ExtensionListInputSchema,
  output: ExtensionListOutputSchema,
});

export const toggleExtension = defineRpc({
  name: "sm.extensions.toggle",
  input: ToggleExtensionInputSchema,
  output: ToggleExtensionOutputSchema,
});

export const listExtensionBackups = defineRpc({
  name: "sm.extensions.backups",
  input: z.object({}),
  output: ListBackupsOutputSchema,
});

export const rollbackExtensionBackup = defineRpc({
  name: "sm.extensions.rollback",
  input: RollbackBackupInputSchema,
  output: RollbackBackupOutputSchema,
});

export const watchPreferences = defineSubscription({
  name: "sm.settings.watch",
  input: z.object({}),
  event: PreferencesSchema,
});

export const agentTelemetry = defineRpc({
  name: "sm.agent.telemetry",
  input: AgentTelemetryInputSchema,
  output: AgentTelemetryOutputSchema,
});

export const agentSwarm = defineRpc({
  name: "sm.agent.swarm",
  input: SwarmStatusInputSchema,
  output: SwarmStatusOutputSchema,
});

export const listPaseoAgents = defineRpc({
  name: "sm.agents.list",
  input: PaseoAgentsListInputSchema,
  output: PaseoAgentsListOutputSchema,
});

export const controlPaseoAgent = defineRpc({
  name: "sm.agents.control",
  input: PaseoAgentControlInputSchema,
  output: PaseoAgentControlOutputSchema,
});

export const deletePaseoAgents = defineRpc({
  name: "sm.agents.delete",
  input: PaseoAgentsDeleteInputSchema,
  output: PaseoAgentsDeleteOutputSchema,
});
