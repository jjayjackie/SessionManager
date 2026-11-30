import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  deleteSessions,
  listExtensionBackups,
  listExtensions,
  listSessionKeys,
  listSessions,
  listTrash,
  previewDelete,
  purgeTrash,
  queryUsage,
  restoreTrash,
  rollbackExtensionBackup,
  sessionDetail,
  toggleExtension,
} from "./shared/contracts";
import { ExtensionManager } from "./server/extensions/service";
import { SessionManager } from "./server/service";

/**
 * Runs in the daemon subprocess of the host the plugin is installed on. Each host has its own
 * installation, catalog, trash, and extension configuration manager; nothing is shared between hosts.
 */
export default function contribute(server: PluginServerContext) {
  const manager = new SessionManager();
  const extensions = new ExtensionManager({ projectPaths: () => manager.knownProjectPaths() });

  server.handle(listSessions, (input) => manager.list(input));
  server.handle(queryUsage, (input) => manager.queryUsage(input));
  server.handle(listSessionKeys, (input) => manager.listMatchingKeys(input));
  server.handle(sessionDetail, ({ key }) => manager.detail(key));
  server.handle(previewDelete, ({ keys }) => manager.previewDelete(keys));
  server.handle(deleteSessions, ({ items }) => manager.deleteSessions(items));
  server.handle(listTrash, () => manager.listTrash());
  server.handle(restoreTrash, ({ trashIds }) => manager.restore(trashIds));
  server.handle(purgeTrash, ({ trashIds, all }) => manager.purge(trashIds, all));

  server.handle(listExtensions, (input) => extensions.list(input));
  server.handle(toggleExtension, (input) => extensions.toggle(input));
  server.handle(listExtensionBackups, () => extensions.listBackups());
  server.handle(rollbackExtensionBackup, ({ backupId }) => extensions.rollback(backupId));

  return () => manager.dispose();
}
