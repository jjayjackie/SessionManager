import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { formatBytes, resumeCommand } from "../shared/format";
import type { DetailOutput, FileKind, ProviderId } from "../shared/schema";
import { useSessionDetail } from "./data";
import { errorText, formatDateTime, reasonFromError } from "./format";
import { messages } from "./messages";
import { buildSessionBadges } from "./session-list";
import { SessionStatusPillBar, SessionTelemetryCards } from "./session-telemetry";
import { DetailParentBanner, DetailSubSessionsCard, RoleChip, relationBadgeKey } from "./session-tree";
import { Badge, Banner, Button, Divider, Field, MetricCard, ProviderLogo, ProviderTag, SectionHeader, providerBrandColor } from "./ui";

interface Props {
  theme: PluginTheme;
  hostId: string;
  sessionKey: string | null;
  active?: boolean;
  onDelete(key: string): void;
  onDeleteMany?: (keys: string[]) => void;
  onOpenSession(key: string): void;
  onOpenUsage?: (sessionKey: string, sessionTitle?: string, provider?: ProviderId) => void;
  openAgent?: (agentId: string) => void;
}

type DetailTab = "context" | "preview" | "meta";

const FOLDER_KINDS = new Set<FileKind>(["session-dir", "file-history", "session-env", "tasks", "brain-dir"]);

export const DetailPane = memo(function DetailPane({ theme, hostId, sessionKey, active = true, onDelete, onDeleteMany, onOpenSession, onOpenUsage, openAgent }: Props) {
  const { t } = useTranslation(messages);
  const query = useSessionDetail(hostId, sessionKey, active);
  const c = theme.colors;
  if (!sessionKey) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 28, gap: 10 }}>
        <View
          style={{
            width: 42,
            height: 42,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: c.border,
            backgroundColor: c.surface1,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name="PanelRight" size={20} color={c.foregroundMuted} />
        </View>
        <Text style={{ color: c.foregroundMuted, fontSize: 12.5, textAlign: "center" }}>{t("detail.placeholder")}</Text>
      </View>
    );
  }
  if (query.isPending) {
    return (
      <View accessibilityLabel={t("detail.loading")} style={{ padding: 28, alignItems: "center" }}>
        <ActivityIndicator color={c.foregroundMuted} />
      </View>
    );
  }
  if (query.isError || !query.data) {
    const reason = reasonFromError(query.error);
    return (
      <View style={{ padding: 16 }}>
        <Banner theme={theme} tone="danger" text={reason ? t(`reason.${reason}`) : t("status.error", { message: errorText(query.error) })} />
      </View>
    );
  }
  return (
    <DetailBody
      theme={theme}
      detail={query.data}
      onDelete={onDelete}
      onDeleteMany={onDeleteMany}
      onOpenSession={onOpenSession}
      onOpenUsage={onOpenUsage}
      openAgent={openAgent}
    />
  );
});

function DetailBody({
  theme,
  detail,
  onDelete,
  onDeleteMany,
  onOpenSession,
  onOpenUsage,
  openAgent,
}: {
  theme: PluginTheme;
  detail: DetailOutput;
  onDelete(key: string): void;
  onDeleteMany?: (keys: string[]) => void;
  onOpenSession(key: string): void;
  onOpenUsage?: (sessionKey: string, sessionTitle?: string, provider?: ProviderId) => void;
  openAgent?: (agentId: string) => void;
}) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const [subTab, setSubTab] = useState<DetailTab>("context");
  const badges = useMemo(() => buildSessionBadges(detail.session, (key) => t(key as never)), [detail.session, t]);
  const c = theme.colors;
  const s = detail.session;
  const brandAccent = providerBrandColor(s.provider);
  const agent = s.paseo;
  const providerName = t(`provider.${s.provider}`);
  const standaloneChildKeys = useMemo(
    () => detail.children.filter((child) => !child.embedded).map((child) => child.key),
    [detail.children],
  );
  const usageTargetKey = s.embedded && detail.parent ? detail.parent.key : s.key;
  const usageTargetTitle = s.embedded && detail.parent ? detail.parent.title || undefined : s.title || undefined;
  const command = resumeCommand({
    provider: s.provider,
    sessionId: s.sessionId,
    cwd: s.cwd,
    rootPath: detail.rootPath,
    isDefaultRoot: detail.isDefaultRoot,
  });

  async function copy(text: string) {
    try {
      await copyText(text);
      toast.show(t("detail.copied"), { variant: "success" });
    } catch {
      toast.error(t("detail.copyFailed"));
    }
  }

  const tabs: Array<{ key: DetailTab; label: string; icon: string; count?: number }> = [
    { key: "context", label: t("detail.tabContext"), icon: "Gauge" },
    { key: "preview", label: t("detail.tabPreview"), icon: "MessageSquareText", count: detail.preview.length },
    { key: "meta", label: t("detail.tabMeta"), icon: "FolderGit2", count: detail.files.length },
  ];

  const resumeBox = s.embedded ? null : (
    <View style={{ gap: 6, minWidth: 0 }}>
      <SectionHeader theme={theme} title={t("detail.resume", { provider: providerName })} />
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface2,
          minWidth: 0,
        }}
      >
        <Icon name="Terminal" size={13} color={c.foregroundMuted} />
        <Text selectable style={{ flex: 1, minWidth: 0, flexShrink: 1, color: c.foreground, fontSize: 11.5, fontFamily: "monospace" }}>
          {command}
        </Text>
        <Button theme={theme} compact iconOnly icon="Copy" label={t("detail.copy")} onPress={() => void copy(command)} />
      </View>
      {!s.cwd ? <Text style={{ color: c.foregroundMuted, fontSize: 11.5 }}>{t("detail.resumeUnavailable")}</Text> : null}
    </View>
  );

  return (
    <View style={{ padding: 14, gap: 12, minWidth: 0 }}>
      {/* Parent navigation breadcrumb when inspecting a child / swarm / subagent session */}
      <DetailParentBanner theme={theme} parent={detail.parent} parentSessionId={s.parentSessionId} onOpenSession={onOpenSession} />

      {/* Inspector Header */}
      <View style={{ gap: 8, minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0 }}>
          <ProviderTag theme={theme} provider={s.provider} label={providerName} />
          {s.agentRole ? <RoleChip theme={theme} role={s.agentRole} relation={s.relation} accentColor={brandAccent} /> : null}
          {badges.map((badge) => (
            <Badge key={badge.key} theme={theme} label={badge.label} tone={badge.tone} icon={badge.icon} />
          ))}
        </View>
        <Text selectable style={{ color: c.foreground, fontSize: 15, fontWeight: "700", lineHeight: 20, flexShrink: 1 }}>
          {s.title || t("list.untitled")}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingTop: 2 }}>
          <Button theme={theme} compact icon="Copy" label={t("detail.copyId")} onPress={() => void copy(s.sessionId)} />
          {agent && !agent.archived && openAgent ? (
            <Button theme={theme} compact icon="ExternalLink" label={t("detail.openAgent")} onPress={() => openAgent(agent.agentId)} />
          ) : null}
          {onOpenUsage ? (
            <Button theme={theme} compact icon="BarChart3" label={t("detail.openUsage")} onPress={() => onOpenUsage(usageTargetKey, usageTargetTitle, s.provider)} />
          ) : null}
          <Button theme={theme} compact icon="Trash2" variant="danger" label={t("detail.delete")} disabled={Boolean(detail.blocked)} onPress={() => onDelete(s.key)} />
          {standaloneChildKeys.length > 0 && onDeleteMany ? (
            <Button
              theme={theme}
              compact
              icon="Trash2"
              variant="danger"
              label={t("detail.deleteWithChildren", { count: standaloneChildKeys.length })}
              disabled={Boolean(detail.blocked)}
              onPress={() => onDeleteMany([s.key, ...standaloneChildKeys])}
            />
          ) : null}
        </View>
      </View>

      {/* Compact /context & /status Pill Strip */}
      <SessionStatusPillBar theme={theme} telemetry={detail.telemetry} fallbackModel={detail.models[0]} locale={locale} />

      {s.embedded ? (
        <Banner theme={theme} tone="neutral" text={t("detail.embeddedNotice")} />
      ) : detail.blocked ? (
        <Banner theme={theme} tone="warning" text={t(`reason.${detail.blocked}`)} />
      ) : null}
      {s.badLines ? <Banner theme={theme} tone="danger" text={t("detail.damaged", { count: s.badLines })} /> : null}
      {s.isShell ? <Banner theme={theme} tone="neutral" text={t("detail.shellNotice")} /> : null}

      {/* Attached Sub-sessions / Swarm Workers */}
      <DetailSubSessionsCard key={`children:${s.key}`} theme={theme} childrenList={detail.children} locale={locale} onOpenSession={onOpenSession} />

      {/* Inspector Segmented Sub-tabs */}
      <View
        accessibilityRole="tablist"
        style={{
          flexDirection: "row",
          padding: 2,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
          gap: 2,
        }}
      >
        {tabs.map((tab) => {
          const active = subTab === tab.key;
          return (
            <Pressable
              key={tab.key}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onPress={() => setSubTab(tab.key)}
              style={({ pressed }) => ({
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 4,
                paddingHorizontal: 6,
                paddingVertical: 6,
                borderRadius: 4,
                backgroundColor: active ? c.surface2 : pressed ? c.surface0 : "transparent",
                borderWidth: 1,
                borderColor: active ? c.border : "transparent",
              })}
            >
              <Icon name={tab.icon} size={12} color={active ? brandAccent : c.foregroundMuted} />
              <Text numberOfLines={1} style={{ color: active ? c.foreground : c.foregroundMuted, fontSize: 11.5, fontWeight: active ? "700" : "500" }}>
                {tab.label}
              </Text>
              {tab.count != null && tab.count > 0 ? (
                <Text style={{ color: active ? c.foreground : c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                  {tab.count}
                </Text>
              ) : null}
            </Pressable>
          );
        })}
      </View>

      {/* Sub-tab 1: /context & /status */}
      {subTab === "context" ? (
        <SessionTelemetryCards
          key={s.key}
          theme={theme}
          provider={s.provider}
          sessionKey={usageTargetKey}
          telemetry={detail.telemetry}
          locale={locale}
          onOpenUsage={onOpenUsage ? () => onOpenUsage(usageTargetKey, usageTargetTitle, s.provider) : undefined}
        />
      ) : null}

      {/* Sub-tab 2: Conversation Preview (consistent with existing Sessions dialogue look) */}
      {subTab === "preview" ? (
        <View style={{ gap: 10, minWidth: 0 }}>
          {resumeBox}
          {resumeBox ? <Divider theme={theme} /> : null}
          <View style={{ gap: 8, minWidth: 0 }}>
            <SectionHeader theme={theme} title={t("detail.preview")} right={detail.preview.length ? String(detail.preview.length) : undefined} />
            {detail.preview.length ? (
              detail.preview.map((message, index) => (
                <View
                  key={`${index}-${message.timestamp ?? ""}`}
                  style={{
                    gap: 4,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    borderRadius: 5,
                    backgroundColor: message.role === "user" ? c.surface2 : c.surface1,
                    borderWidth: 1,
                    borderColor: c.border,
                    borderLeftWidth: 2.5,
                    borderLeftColor: message.role === "user" ? c.accent : providerBrandColor(s.provider),
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                      {message.role === "assistant" ? <ProviderLogo provider={s.provider} size={11} /> : null}
                      <Text style={{ color: message.role === "user" ? c.accent : c.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.5, textTransform: "uppercase" }}>
                        {message.role === "user" ? t("detail.you") : providerName}
                      </Text>
                    </View>
                    {message.timestamp ? (
                      <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace" }}>{formatDateTime(message.timestamp, locale)}</Text>
                    ) : null}
                  </View>
                  <Text selectable style={{ color: c.foreground, fontSize: 12, lineHeight: 17 }}>
                    {message.text}
                  </Text>
                </View>
              ))
            ) : (
              <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("detail.noPreview")}</Text>
            )}
          </View>
        </View>
      ) : null}

      {/* Sub-tab 3: Files & Technical Metadata */}
      {subTab === "meta" ? (
        <View style={{ gap: 12, minWidth: 0 }}>
          {resumeBox}

          {/* Industrial 2x2 Metric Grid */}
          <View style={{ gap: 6, minWidth: 0 }}>
            <View style={{ flexDirection: "row", gap: 6, minWidth: 0 }}>
              <MetricCard theme={theme} label={t("detail.started")} value={formatDateTime(s.startedAt, locale)} />
              <MetricCard theme={theme} label={t("detail.updated")} value={formatDateTime(s.updatedAt, locale)} />
            </View>
            <View style={{ flexDirection: "row", gap: 6, minWidth: 0 }}>
              <MetricCard theme={theme} label={t("detail.messages")} value={t("detail.messagesValue", { user: s.userMessages, assistant: s.assistantMessages })} />
              <MetricCard theme={theme} label={t("detail.size")} value={formatBytes(s.bytes)} />
            </View>
          </View>

          {/* Technical Metadata Spec */}
          <View style={{ borderRadius: 5, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: 10, gap: 10, minWidth: 0 }}>
            <Field theme={theme} label={t("detail.sessionId")} value={s.sessionId} mono />
            {s.relation ? <Field theme={theme} label={t("detail.relation")} value={t(relationBadgeKey(s.relation))} /> : null}
            {s.agentRole ? <Field theme={theme} label={t("detail.agentRole")} value={s.agentRole} mono /> : null}
            {s.swarmId ? <Field theme={theme} label={t("detail.swarmId")} value={s.swarmId} mono /> : null}
            <Field theme={theme} label={t("detail.project")} value={s.cwd} mono />
            {s.gitBranch ? <Field theme={theme} label={t("detail.branch")} value={s.gitBranch} mono /> : null}
            {detail.version ? <Field theme={theme} label={t("detail.version", { provider: providerName })} value={detail.version} mono /> : null}
            {detail.models.length ? <Field theme={theme} label={t("detail.models")} value={detail.models.join(", ")} mono /> : null}
            <Field theme={theme} label={t("detail.configDir")} value={detail.rootPath} mono />
          </View>

          {/* Files Manifest */}
          <View style={{ gap: 6, minWidth: 0 }}>
            <SectionHeader theme={theme} title={t("detail.files")} right={String(detail.files.length)} />
            <View style={{ borderRadius: 5, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, overflow: "hidden", minWidth: 0 }}>
              {detail.files.map((file, index) => (
                <View
                  key={file.path}
                  style={{
                    flexDirection: "row",
                    gap: 8,
                    alignItems: "center",
                    paddingHorizontal: 10,
                    paddingVertical: 7,
                    borderBottomWidth: index === detail.files.length - 1 ? 0 : 1,
                    borderBottomColor: c.border,
                    minWidth: 0,
                  }}
                >
                  <Icon name={FOLDER_KINDS.has(file.kind) ? "Folder" : "File"} size={12} color={c.foregroundMuted} />
                  <Text selectable numberOfLines={2} ellipsizeMode="tail" style={{ flex: 1, minWidth: 0, flexShrink: 1, color: c.foreground, fontSize: 11.5, fontFamily: "monospace" }}>
                    {file.path}
                  </Text>
                  <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"], flexShrink: 0 }}>{formatBytes(file.bytes)}</Text>
                </View>
              ))}
            </View>
            {detail.keptShared.length ? (
              <View style={{ gap: 4, paddingTop: 2 }}>
                <Text style={{ color: c.statusWarning, fontSize: 11.5 }}>{t("detail.keptShared")}</Text>
                {detail.keptShared.map((file) => (
                  <Text key={file.path} selectable style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace" }}>
                    {file.path}
                  </Text>
                ))}
              </View>
            ) : null}
          </View>

          {detail.duplicates.length || detail.related.length || detail.duplicateUuids ? (
            <>
              <Divider theme={theme} />
              <View style={{ gap: 8 }}>
                {detail.duplicates.length ? (
                  <View style={{ gap: 4 }}>
                    <SectionHeader theme={theme} title={t("detail.duplicates")} right={String(detail.duplicates.length)} />
                    {detail.duplicates.map((key) => (
                      <Text key={key} selectable style={{ color: c.foreground, fontSize: 11.5, fontFamily: "monospace" }}>
                        {key}
                      </Text>
                    ))}
                  </View>
                ) : null}
                {detail.related.length ? (
                  <View style={{ gap: 4 }}>
                    <SectionHeader theme={theme} title={t("detail.related")} right={String(detail.related.length)} />
                    {detail.related.map((item) => (
                      <Button
                        key={item.key}
                        theme={theme}
                        compact
                        variant="ghost"
                        icon="GitFork"
                        label={`${item.title || t("list.untitled")} · ${t("detail.shared", { count: item.shared })}`}
                        onPress={() => onOpenSession(item.key)}
                        style={{ justifyContent: "flex-start" }}
                      />
                    ))}
                  </View>
                ) : null}
                {detail.duplicateUuids ? <Text style={{ color: c.foregroundMuted, fontSize: 11.5 }}>{t("detail.duplicateUuids", { count: detail.duplicateUuids })}</Text> : null}
              </View>
            </>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
