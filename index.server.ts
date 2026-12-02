import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { paseoAgentsDeleteStatusRpc, paseoAgentsPreviewDeleteRpc } from "./shared/agents-schema";
import {
  agentSwarm,
  agentTelemetry,
  controlPaseoAgent,
  deletePaseoAgents,
  deleteSessions,
  listExtensionBackups,
  listExtensions,
  listPaseoAgents,
  listSessionKeys,
  listSessions,
  listTrash,
  previewDelete,
  purgeTrash,
  queryUsage,
  restoreTrash,
  rollbackExtensionBackup,
  sessionConversation,
  sessionConversationContent,
  sessionConversationSteps,
  sessionDetail,
  toggleExtension,
  watchPreferences,
} from "./shared/contracts";
import {
  DEFAULT_PREFERENCES,
  preferencesSettings,
  type Preferences,
  type PreferencesSchema,
} from "./shared/settings";
import { ExtensionManager } from "./server/extensions/service";
import { PaseoAgentService } from "./server/paseo-agents";
import { SessionManager } from "./server/service";

function extractPreferences(state: PluginSettingsState<typeof PreferencesSchema>): Preferences {
  return state.status === "ready" ? state.values : DEFAULT_PREFERENCES;
}

/**
 * Runs in the daemon subprocess of the host the plugin is installed on. Each host has its own
 * installation, catalog, trash, settings, and extension configuration manager; nothing is shared between hosts.
 */
export default function contribute(server: PluginServerContext) {
  const manager = new SessionManager();
  const extensions = new ExtensionManager({ projectPaths: () => manager.knownProjectPaths() });
  const paseoAgents = new PaseoAgentService({
    lookupSession: async (provider, sessionId, cwd, providerProfile, providerProfileDir) => {
      const stats = await manager.lookupCatalogTreeStats(provider, sessionId, cwd, providerProfile, providerProfileDir);
      if (!stats.key || !stats.provider) return null;
      return {
        sessionKey: stats.key,
        provider: stats.provider,
        linkedSessionCount: stats.linkedSessionCount,
        linkedSubagentCount: stats.linkedSubagentCount,
        hasSwarm: stats.hasSwarm,
      };
    },
    deleteSessionTree: (input) => manager.deleteSessionTreeForAgent(input),
    deleteSessionTrees: (targets, options) => manager.deleteSessionTreesBatch(targets, options),
    previewSessionTrees: (targets) => manager.previewSessionTreesForAgents(targets),
  });
  const preferences = server.registerSettings(preferencesSettings);

  server.handle(watchPreferences, (_input, { push, signal }) => {
    if (signal.aborted) return;
    let unsubscribe: (() => void) | null = null;
    const cleanup = () => {
      const fn = unsubscribe;
      unsubscribe = null;
      fn?.();
    };
    signal.addEventListener("abort", cleanup, { once: true });
    unsubscribe = preferences.subscribe((state) => {
      if (signal.aborted) return;
      void push(extractPreferences(state)).catch(() => undefined);
    });
    void preferences
      .read()
      .then((state) => {
        if (signal.aborted) return;
        return push(extractPreferences(state));
      })
      .catch(() => undefined);
  });

  server.handle(listSessions, (input) => manager.list(input));
  server.handle(queryUsage, (input) => manager.queryUsage(input));
  server.handle(listSessionKeys, (input) => manager.listMatchingKeys(input));
  server.handle(sessionDetail, ({ key }) => manager.detail(key));
  server.handle(sessionConversation, (input) => manager.conversation(input));
  server.handle(sessionConversationContent, (input) => manager.conversationContent(input));
  server.handle(sessionConversationSteps, (input) => manager.conversationSteps(input));
  server.handle(previewDelete, ({ keys }) => manager.previewDelete(keys));
  server.handle(deleteSessions, ({ items }) => manager.deleteSessions(items));
  server.handle(listTrash, () => manager.listTrash());
  server.handle(restoreTrash, ({ trashIds }) => manager.restore(trashIds));
  server.handle(purgeTrash, ({ trashIds, all }) => manager.purge(trashIds, all));

  server.handle(agentTelemetry, (input, { paseo }) => manager.agentTelemetry(input, paseo));
  server.handle(agentSwarm, (input, { paseo }) => manager.agentSwarm(input, paseo));

  server.handle(listPaseoAgents, (input, { paseo }) => paseoAgents.list(paseo, input));
  server.handle(controlPaseoAgent, (input, { paseo }) => paseoAgents.control(paseo, input));
  server.handle(paseoAgentsPreviewDeleteRpc, (input, { paseo }) => paseoAgents.previewDeleteArchived(paseo, input));
  server.handle(deletePaseoAgents, (input, { paseo }) => paseoAgents.deleteArchived(paseo, input));
  server.handle(paseoAgentsDeleteStatusRpc, ({ operationId }) => paseoAgents.getDeleteOperationStatus(operationId));

  server.handle(listExtensions, (input) => extensions.list(input));
  server.handle(toggleExtension, (input) => extensions.toggle(input));
  server.handle(listExtensionBackups, () => extensions.listBackups());
  server.handle(rollbackExtensionBackup, ({ backupId }) => extensions.rollback(backupId));

  return () => manager.dispose();
}
