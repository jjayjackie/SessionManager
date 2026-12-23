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
      client.workspaceLayout(workspaceId).open({ panelId: AGENT_PANEL_ID, params: { agentId } }, { placement: { type: "explorer" } });
    },
    openSwarmSidebar(workspaceId, agentId) {
      client.workspaceLayout(workspaceId).open({ panelId: AGENT_SWARM_PANEL_ID, params: { agentId } }, { placement: { type: "explorer" } });
    },
    openScreen(params) {
      client.openScreen({ screenId: SCREEN, params });
    },
    openSettings() {
      client.openSettings(SETTINGS_ID);
    },
  });

  const actions = [
    client.addAction({ id: "open-session-manager", title: messages.message("app.open"), icon: SESSION_MANAGER_ICON, context: "global", run: () => client.openScreen({ screenId: SCREEN }) }),
    client.addAction({ id: "open-paseo-agents", title: messages.message("app.openAgents"), icon: "Bot", context: "global", run: () => client.openScreen({ screenId: SCREEN, params: { tab: "paseoAgents" } }) }),
    client.addAction({ id: "open-usage-analytics", title: messages.message("app.openUsage"), icon: "BarChart3", context: "global", run: () => client.openScreen({ screenId: SCREEN, params: { tab: "usage" } }) }),
    client.addAction({ id: "open-extensions-manager", title: messages.message("app.openExtensions"), icon: "Blocks", context: "global", run: () => client.openScreen({ screenId: SCREEN, params: { tab: "extensions" } }) }),
    client.addAction({ id: "open-agent-telemetry", title: messages.message("agentWidget.commandOpenPanel"), icon: CONTEXT_RING_STATIC_ICON, context: "agent", run: ({ agent, workspaceLayout }) => { workspaceLayout.open({ panelId: AGENT_PANEL_ID, params: { agentId: agent.id } }, { placement: { type: "explorer" } }); } }),
    client.addAction({ id: "open-agent-swarm", title: messages.message("agentWidget.commandOpenSwarmPanel"), icon: "Users", context: "agent", run: ({ agent, workspaceLayout }) => { workspaceLayout.open({ panelId: AGENT_SWARM_PANEL_ID, params: { agentId: agent.id } }, { placement: { type: "explorer" } }); } }),
  ];
  const removers = [
    ...actions,
    client.addScreen({ id: SCREEN, title: messages.message("app.title"), Component: SessionManagerScreen }),
    client.addSidebarHeaderItem({ id: "session-manager", title: messages.message("app.sidebar"), Component: SidebarItem }),
    client.addAgentPanel({
      id: AGENT_PANEL_ID,
      title: messages.message("agentWidget.contextPanelTitle"),
      icon: CONTEXT_RING_STATIC_ICON,
      locations: ["explorer", "workspace"],
      minWidth: 340,
      Component: agentWidgets.ContextSidebarPanel,
    }),
    client.addAgentPanel({
      id: AGENT_SWARM_PANEL_ID,
      title: messages.message("agentWidget.swarmPanelTitle"),
      icon: "Users",
      locations: ["explorer", "workspace"],
      minWidth: 340,
      Component: agentWidgets.SwarmSidebarPanel,
    }),
    client.addSettingsScreen({
      id: SETTINGS_ID,
      title: messages.message("settings.title"),
      icon: "SlidersHorizontal",
      Component: SettingsScreen,
    }),
    client.addCommandCenterItem({ id: "cc-open-session-manager", action: "open-session-manager",
      keywords: ["session", "sessions", "manager", "claude", "codex", "antigravity", "agy", "history", "resume", "trash", "会话", "历史", "回收站"],
    }),
    client.addCommandCenterItem({
      id: "cc-open-paseo-agents", action: "open-paseo-agents",
      keywords: ["agent", "agents", "paseo", "archived", "delete", "stop", "running", "claude", "codex", "antigravity", "归档", "运行中", "清理"],
    }),
    client.addCommandCenterItem({
      id: "cc-open-usage-analytics", action: "open-usage-analytics",
      keywords: ["usage", "tokens", "cost", "stats", "analytics", "ccswitch", "claude", "codex", "antigravity", "agy", "用量", "统计", "成本", "缓存"],
    }),
    client.addCommandCenterItem({
      id: "cc-open-extensions-manager", action: "open-extensions-manager",
      keywords: ["skill", "skills", "mcp", "plugin", "plugins", "extensions", "claude", "codex", "antigravity", "agy", "扩展", "技能", "插件"],
    }),
    client.addCommandCenterItem({
      id: "cc-open-agent-telemetry", action: "open-agent-telemetry",
      keywords: ["context", "window", "stats", "telemetry", "tokens", "cost", "speed", "claude", "codex", "antigravity", "agy", "上下文", "统计", "速度"],
    }),
    client.addCommandCenterItem({
      id: "cc-open-agent-swarm", action: "open-agent-swarm",
      keywords: ["swarm", "agy", "antigravity", "workers", "board", "roster", "蜂群", "协作", "成员"],
    }),
  ];
  return async () => {
    await agentWidgets.dispose();
    for (let i = removers.length - 1; i >= 0; i -= 1) await removers[i]();
  };
}
