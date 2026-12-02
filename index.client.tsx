import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import {
  AGENT_PANEL_ID,
  AGENT_SWARM_PANEL_ID,
  CONTEXT_RING_STATIC_ICON,
  attachAgentWidgets,
} from "./client/agent-context-widget";
import { SESSION_MANAGER_ICON } from "./client/icons/brands";
import { messages } from "./client/messages";
import { SessionManagerScreen } from "./client/screen";
import { SettingsScreen } from "./client/settings-screen";

/**
 * Must NOT contain "sessions": Paseo's built-in History sidebar row checks
 * `pathname.includes("/sessions")`, so a screen ID of "sessions" causes both History and
 * SessionManager to highlight at the same time.
 */
const SCREEN = "manager";
const SETTINGS_ID = "preferences";

function SidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon={SESSION_MANAGER_ICON}
      active={currentScreen?.screenId === SCREEN}
      onPress={() => openScreen({ screenId: SCREEN })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const agentWidgets = attachAgentWidgets(client, {
    openContextSidebar(workspaceId, agentId) {
      client.openPanel(AGENT_PANEL_ID, { workspaceId, agentId, location: "explorer" });
    },
    openSwarmSidebar(workspaceId, agentId) {
      client.openPanel(AGENT_SWARM_PANEL_ID, { workspaceId, agentId, location: "explorer" });
    },
    openScreen(params) {
      client.openScreen({ screenId: SCREEN, params });
    },
    openSettings() {
      client.openSettings(SETTINGS_ID);
    },
  });

  const removers = [
    client.addScreen({ id: SCREEN, title: messages.message("app.title"), Component: SessionManagerScreen }),
    client.addSidebarHeaderItem({ id: "session-manager", title: messages.message("app.sidebar"), Component: SidebarItem }),
    client.addAgentPanel({
      id: AGENT_PANEL_ID,
      title: messages.message("agentWidget.contextPanelTitle"),
      icon: CONTEXT_RING_STATIC_ICON,
      locations: ["explorer", "workspace"],
      Component: agentWidgets.ContextSidebarPanel,
    }),
    client.addAgentPanel({
      id: AGENT_SWARM_PANEL_ID,
      title: messages.message("agentWidget.swarmPanelTitle"),
      icon: "Users",
      locations: ["explorer", "workspace"],
      Component: agentWidgets.SwarmSidebarPanel,
    }),
    client.addSettingsScreen({
      id: SETTINGS_ID,
      title: messages.message("settings.title"),
      icon: "SlidersHorizontal",
      Component: SettingsScreen,
    }),
    client.addCommandCenterItem({
      id: "open-session-manager",
      title: messages.message("app.open"),
      icon: SESSION_MANAGER_ICON,
      context: "global",
      keywords: ["session", "sessions", "manager", "claude", "codex", "antigravity", "agy", "history", "resume", "trash", "会话", "历史", "回收站"],
      onSelect({ openScreen }) {
        openScreen({ screenId: SCREEN });
      },
    }),
    client.addCommandCenterItem({
      id: "open-paseo-agents",
      title: messages.message("app.openAgents"),
      icon: "Bot",
      context: "global",
      keywords: ["agent", "agents", "paseo", "archived", "delete", "stop", "running", "claude", "codex", "antigravity", "归档", "运行中", "清理"],
      onSelect({ openScreen }) {
        openScreen({ screenId: SCREEN, params: { tab: "paseoAgents" } });
      },
    }),
    client.addCommandCenterItem({
      id: "open-usage-analytics",
      title: messages.message("app.openUsage"),
      icon: "BarChart3",
      context: "global",
      keywords: ["usage", "tokens", "cost", "stats", "analytics", "ccswitch", "claude", "codex", "antigravity", "agy", "用量", "统计", "成本", "缓存"],
      onSelect({ openScreen }) {
        openScreen({ screenId: SCREEN, params: { tab: "usage" } });
      },
    }),
    client.addCommandCenterItem({
      id: "open-extensions-manager",
      title: messages.message("app.openExtensions"),
      icon: "Blocks",
      context: "global",
      keywords: ["skill", "skills", "mcp", "plugin", "plugins", "extensions", "claude", "codex", "antigravity", "agy", "扩展", "技能", "插件"],
      onSelect({ openScreen }) {
        openScreen({ screenId: SCREEN, params: { tab: "extensions" } });
      },
    }),
    client.addCommandCenterItem({
      id: "open-agent-telemetry",
      title: messages.message("agentWidget.commandOpenPanel"),
      icon: CONTEXT_RING_STATIC_ICON,
      context: "agent",
      keywords: ["context", "window", "stats", "telemetry", "tokens", "cost", "speed", "claude", "codex", "antigravity", "agy", "上下文", "统计", "速度"],
      onSelect({ openPanel }) {
        openPanel(AGENT_PANEL_ID, { location: "explorer" });
      },
    }),
    client.addCommandCenterItem({
      id: "open-agent-swarm",
      title: messages.message("agentWidget.commandOpenSwarmPanel"),
      icon: "Users",
      context: "agent",
      keywords: ["swarm", "agy", "antigravity", "workers", "board", "roster", "蜂群", "协作", "成员"],
      onSelect({ openPanel }) {
        openPanel(AGENT_SWARM_PANEL_ID, { location: "explorer" });
      },
    }),
  ];
  return async () => {
    await agentWidgets.dispose();
    for (const remove of removers) await remove();
  };
}
