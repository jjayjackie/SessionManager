import { useSettings, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { preferencesSettings } from "../shared/settings";
import { messages } from "./messages";

export function SettingsScreen(props: PluginSurfaceProps) {
  return <PreferencesSettingsBody key={props.host.id} {...props} />;
}

function PreferencesSettingsBody({ theme, host }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(preferencesSettings);
  const c = theme.colors;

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
                error={settings.saveError}
                value={settings.values.showAgentContextBar}
                disabled={settings.saving}
                onValueChange={(next) => {
                  void settings.save(
                    { ...settings.values, showAgentContextBar: next },
                    settings.revision,
                  );
                }}
              />
              <SettingsSwitch
                label={t("settings.showAgentSwarmBadge.label")}
                hint={t("settings.showAgentSwarmBadge.hint")}
                value={settings.values.showAgentSwarmBadge}
                disabled={settings.saving}
                onValueChange={(next) => {
                  void settings.save(
                    { ...settings.values, showAgentSwarmBadge: next },
                    settings.revision,
                  );
                }}
              />
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title={t("settings.defaultsTitle")}>
            <SettingsCard>
              <SettingsAction
                label={t("settings.resetDefaultsLabel")}
                hint={t("settings.resetDefaultsHint")}
                actionLabel={t("settings.reset")}
                disabled={settings.saving}
                onPress={() => void settings.reset()}
              />
            </SettingsCard>
          </SettingsSection>
        </>
      )}
    </View>
  );
}
