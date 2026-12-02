import {
  useSettings,
  useTranslation,
  type PluginIcon,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import {
  PILL_METRIC_KEYS,
  formatContextPillPlan,
  preferencesSettings,
  type ContextPillMetrics,
  type ContextPillPlan,
  type PillMetricKey,
  type Preferences,
} from "../shared/settings";
import { messages } from "./messages";

type EditTarget = keyof Preferences | "reset" | null;

const PREVIEW_PILL_METRICS: ContextPillMetrics = {
  usedTokens: 236_000,
  windowTokens: 1_000_000,
  usedPercent: 24,
  speedTokPerSec: 44,
  cacheHitRate: 96,
  costUsd: 1.84,
  totalTokens: 639_000_000,
};

const PREVIEW_FALLBACK_LABEL = "236k / 1M";

/** Circular context-usage ring matching the 24% (236k / 1M) live composer pill preview. */
const CONTEXT_RING_PREVIEW_ICON: PluginIcon = {
  svg:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
    '<circle cx="8" cy="8" r="5.5" stroke-opacity="0.22"/>' +
    '<path d="M8 2.5A5.5 5.5 0 0 1 13.49 7.65"/>' +
    "</svg>",
};

function buildPillPreview(values: Pick<Preferences, PillMetricKey>): ContextPillPlan {
  const plan = formatContextPillPlan(PREVIEW_PILL_METRICS, values);
  if (plan.pills.length > 0) return plan;
  return {
    pills: [{ slot: "context", icon: "ring", label: PREVIEW_FALLBACK_LABEL }],
    fullLabel: PREVIEW_FALLBACK_LABEL,
    split: false,
    usingFallback: true,
  };
}

export function SettingsScreen(props: PluginSurfaceProps) {
  return <PreferencesSettingsBody key={props.host.id} {...props} />;
}

function PreferencesSettingsBody({ theme, host }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(preferencesSettings);
  const [lastEditedTarget, setLastEditedTarget] = useState<EditTarget>(null);
  const c = theme.colors;

  const updatePreference = <K extends keyof Preferences>(key: K, next: Preferences[K]) => {
    if (settings.status !== "ready") return;
    setLastEditedTarget(key);
    const nextValues: Preferences = { ...settings.values, [key]: next };
    void settings.save(nextValues, settings.revision);
  };

  const errorFor = (key: keyof Preferences): string | undefined => {
    if (settings.status !== "ready" || !settings.saveError) return undefined;
    if (lastEditedTarget === key) return settings.saveError;
    if (lastEditedTarget === null && key === "showAgentContextBar") return settings.saveError;
    return undefined;
  };

  const contextBarEnabled = settings.status === "ready" ? settings.values.showAgentContextBar : true;
  const preview = settings.status === "ready" ? buildPillPreview(settings.values) : null;
  const previewNote = !preview
    ? ""
    : !contextBarEnabled
      ? t("settings.pillPreviewDisabledNote")
      : preview.usingFallback
        ? t("settings.pillPreviewFallbackNote")
        : preview.split
          ? t("settings.pillPreviewSplitNote")
          : t("settings.pillPreviewHint");

  return (
    <View style={{ gap: 14 }}>
      <View style={{ paddingHorizontal: 4 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
          {t("settings.hostScope", { host: host.label })}
        </Text>
      </View>

      {settings.status === "loading" ? (
        <SettingsSection title={t("settings.agentWidgetsTitle")}>
          <SettingsCard>
            <SettingsRow label={t("settings.loading")} />
          </SettingsCard>
        </SettingsSection>
      ) : settings.status !== "ready" ? (
        <SettingsSection title={t("settings.agentWidgetsTitle")}>
          <SettingsCard>
            <SettingsRow
              label={settings.status === "invalid" ? t("settings.invalid") : t("settings.loadFailed")}
              error={settings.error}
            />
            <SettingsAction
              label={t("settings.reloadLabel")}
              actionLabel={t("settings.reload")}
              disabled={settings.saving}
              onPress={() => void settings.reload()}
            />
            {settings.status === "invalid" ? (
              <SettingsAction
                label={t("settings.resetLabel")}
                actionLabel={t("settings.reset")}
                disabled={settings.saving}
                onPress={() => void settings.reset()}
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>
      ) : (
        <>
          <SettingsSection
            title={t("settings.agentWidgetsTitle")}
            info={t("settings.agentWidgetsInfo")}
          >
            <SettingsCard>
              <SettingsSwitch
                label={t("settings.showAgentContextBar.label")}
                hint={t("settings.showAgentContextBar.hint")}
                error={errorFor("showAgentContextBar")}
                value={settings.values.showAgentContextBar}
                disabled={settings.saving}
                onValueChange={(next) => updatePreference("showAgentContextBar", next)}
              />
              <SettingsSwitch
                label={t("settings.showAgentSwarmBadge.label")}
                hint={t("settings.showAgentSwarmBadge.hint")}
                error={errorFor("showAgentSwarmBadge")}
                value={settings.values.showAgentSwarmBadge}
                disabled={settings.saving}
                onValueChange={(next) => updatePreference("showAgentSwarmBadge", next)}
              />
              <SettingsSelect
                label={t("settings.fullPanelMode.label")}
                hint={t("settings.fullPanelMode.hint")}
                error={errorFor("fullPanelMode")}
                value={settings.values.fullPanelMode}
                disabled={
                  settings.saving ||
                  (!settings.values.showAgentContextBar && !settings.values.showAgentSwarmBadge)
                }
                options={[
                  { value: "modal", label: t("settings.fullPanelMode.modal") },
                  { value: "explorer", label: t("settings.fullPanelMode.explorer") },
                ]}
                onValueChange={(next) => {
                  if (next === "modal" || next === "explorer") {
                    updatePreference("fullPanelMode", next);
                  }
                }}
              />
            </SettingsCard>
          </SettingsSection>

          <SettingsSection
            title={t("settings.pillMetricsTitle")}
            info={t("settings.pillMetricsInfo")}
          >
            <SettingsCard>
              {preview ? (
                <View
                  style={{
                    paddingHorizontal: 16,
                    paddingVertical: 12,
                    gap: 8,
                    borderBottomWidth: 1,
                    borderBottomColor: c.border,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: 8,
                    }}
                  >
                    <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>
                      {t("settings.pillPreviewLabel")}
                    </Text>

                    <View
                      accessible
                      accessibilityLabel={`${t("settings.pillPreviewLabel")}: ${preview.fullLabel ?? PREVIEW_FALLBACK_LABEL}`}
                      style={{
                        flexDirection: "row",
                        flexWrap: "wrap",
                        alignItems: "center",
                        justifyContent: "flex-end",
                        gap: 6,
                        flexShrink: 1,
                      }}
                    >
                      {preview.pills.map((pill) => (
                        <View
                          key={pill.slot}
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 5,
                            paddingHorizontal: 9,
                            paddingVertical: 5,
                            borderRadius: 999,
                            borderWidth: 1,
                            borderColor: c.border,
                            backgroundColor: c.surface2,
                            opacity: contextBarEnabled ? 1 : 0.45,
                            maxWidth: 160,
                            overflow: "hidden",
                          }}
                        >
                          <View style={{ flexShrink: 0 }}>
                            {pill.icon === "ring" ? (
                              <Icon
                                icon={CONTEXT_RING_PREVIEW_ICON}
                                size={14}
                                color={
                                  contextBarEnabled && !preview.usingFallback
                                    ? c.accent
                                    : c.foregroundMuted
                                }
                              />
                            ) : (
                              <Icon
                                name={pill.icon}
                                size={14}
                                color={c.foregroundMuted}
                              />
                            )}
                          </View>
                          <Text
                            numberOfLines={1}
                            ellipsizeMode="tail"
                            style={{
                              color: preview.usingFallback ? c.foregroundMuted : c.foreground,
                              fontSize: 12,
                              fontWeight: "600",
                              fontVariant: ["tabular-nums"],
                              flexShrink: 1,
                              minWidth: 0,
                            }}
                          >
                            {pill.label}
                          </Text>
                          <View style={{ flexShrink: 0 }}>
                            <Icon name="ChevronUp" size={12} color={c.foregroundMuted} />
                          </View>
                        </View>
                      ))}
                    </View>
                  </View>

                  <Text
                    style={{
                      color: c.foregroundMuted,
                      fontSize: 12,
                      lineHeight: 16,
                    }}
                  >
                    {previewNote}
                  </Text>
                </View>
              ) : null}

              {PILL_METRIC_KEYS.map((key) => (
                <SettingsSwitch
                  key={key}
                  label={t(`settings.${key}.label`)}
                  hint={t(`settings.${key}.hint`)}
                  error={errorFor(key)}
                  value={settings.values[key]}
                  disabled={settings.saving || !contextBarEnabled}
                  onValueChange={(next) => updatePreference(key, next)}
                />
              ))}
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title={t("settings.defaultsTitle")}>
            <SettingsCard>
              <SettingsAction
                label={t("settings.resetDefaultsLabel")}
                hint={t("settings.resetDefaultsHint")}
                actionLabel={t("settings.reset")}
                disabled={settings.saving}
                onPress={() => {
                  setLastEditedTarget("reset");
                  void settings.reset();
                }}
              />
              {lastEditedTarget === "reset" && settings.saveError ? (
                <View style={{ paddingHorizontal: 16, paddingBottom: 12 }}>
                  <Text accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: 12 }}>
                    {settings.saveError}
                  </Text>
                </View>
              ) : null}
            </SettingsCard>
          </SettingsSection>
        </>
      )}
    </View>
  );
}
