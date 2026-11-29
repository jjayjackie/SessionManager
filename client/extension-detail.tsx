import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { ExtensionItem } from "../shared/extensions-schema";
import { messages } from "./messages";
import { Badge, Banner, Button, Divider, Field, ProviderTag, SectionHeader, Switch } from "./ui";

export function ExtensionDetail({
  theme,
  item,
  busy,
  onToggle,
  onSelectId,
}: {
  theme: PluginTheme;
  item: ExtensionItem | null;
  busy: boolean;
  onToggle(item: ExtensionItem, enabled: boolean): void;
  onSelectId(id: string): void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const c = theme.colors;

  if (!item) {
    return (
      <View style={{ padding: 24, alignItems: "center", justifyContent: "center", gap: 8, minHeight: 220 }}>
        <Icon name="SlidersHorizontal" size={22} color={c.foregroundMuted} />
        <Text style={{ color: c.foregroundMuted, fontSize: 12.5, textAlign: "center" }}>{t("ext.detailPlaceholder")}</Text>
      </View>
    );
  }

  const copyPath = async (value: string) => {
    try {
      await copyText(value);
      toast.show(t("detail.copied"), { variant: "success" });
    } catch {
      toast.error(t("detail.copyFailed"));
    }
  };

  const kindLabel = t(`ext.kind.${item.kind}`);
  const scopeLabel = t(`ext.scope.${item.scope}`);
  const mechanismText = t(`ext.mechanism.${item.mechanism}`);
  const restartText = t(`ext.restart.${item.restartHint}`);

  return (
    <View style={{ padding: 14, gap: 14 }}>
      {/* Header */}
      <View style={{ gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap", flex: 1 }}>
            <ProviderTag theme={theme} provider={item.provider} label={t(`provider.${item.provider}`)} />
            <Badge theme={theme} label={kindLabel} tone="neutral" />
            <Badge theme={theme} label={scopeLabel} tone={item.scope === "project" || item.scope === "local" ? "accent" : "neutral"} />
          </View>
          {item.canToggle ? (
            <Switch
              theme={theme}
              value={item.enabled}
              busy={busy}
              label={item.displayName}
              onValueChange={(next) => onToggle(item, next)}
            />
          ) : (
            <Badge theme={theme} label={t("ext.readonly")} tone="warning" icon="Lock" />
          )}
        </View>

        <View style={{ gap: 4 }}>
          <Text selectable style={{ color: c.foreground, fontSize: 15, fontWeight: "700" }}>
            {item.displayName}
          </Text>
          {item.name !== item.displayName ? (
            <Text selectable style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace" }}>
              {item.name}
            </Text>
          ) : null}
          {item.meta.description ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 12.5, lineHeight: 18 }}>{item.meta.description}</Text>
          ) : null}
        </View>

        {!item.canToggle && item.readonlyReason ? (
          <Banner
            theme={theme}
            tone="warning"
            text={t(`ext.readonlyReason.${item.readonlyReason}`)}
            action={
              item.meta.managedByPluginId ? (
                <Button
                  theme={theme}
                  compact
                  label={t("ext.openParentPlugin")}
                  onPress={() => onSelectId(item.meta.managedByPluginId!)}
                />
              ) : undefined
            }
          />
        ) : (
          <Banner theme={theme} tone="neutral" text={`${mechanismText} · ${restartText}`} />
        )}
      </View>

      <Divider theme={theme} />

      {/* Metadata fields */}
      <View style={{ gap: 10 }}>
        <SectionHeader theme={theme} title={t("ext.detailMeta")} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 14 }}>
          <Field theme={theme} label={t("ext.statusLabel")} value={item.enabled ? t("ext.enabled") : t("ext.disabled")} />
          {item.meta.version ? <Field theme={theme} label={t("ext.version")} value={item.meta.version} mono /> : null}
          {item.meta.author ? <Field theme={theme} label={t("ext.author")} value={item.meta.author} /> : null}
          {item.meta.marketplace ? <Field theme={theme} label={t("ext.marketplace")} value={item.meta.marketplace} mono /> : null}
          {item.meta.transport ? <Field theme={theme} label={t("ext.transport")} value={item.meta.transport.toUpperCase()} mono /> : null}
        </View>

        {item.meta.command ? <Field theme={theme} label={t("ext.command")} value={item.meta.command} mono /> : null}
        {item.meta.endpoint ? <Field theme={theme} label={t("ext.endpoint")} value={item.meta.endpoint} mono /> : null}

        {item.meta.envKeys.length > 0 ? (
          <Field theme={theme} label={t("ext.envKeys")}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5, marginTop: 3 }}>
              {item.meta.envKeys.map((key) => (
                <Badge key={key} theme={theme} label={key} tone="neutral" />
              ))}
            </View>
          </Field>
        ) : null}

        {item.meta.headerKeys.length > 0 ? (
          <Field theme={theme} label={t("ext.headerKeys")}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5, marginTop: 3 }}>
              {item.meta.headerKeys.map((key) => (
                <Badge key={key} theme={theme} label={key} tone="neutral" />
              ))}
            </View>
          </Field>
        ) : null}

        {item.meta.enabledTools.length > 0 ? (
          <Field theme={theme} label={t("ext.enabledTools")} value={item.meta.enabledTools.join(", ")} mono />
        ) : null}
        {item.meta.disabledTools.length > 0 ? (
          <Field theme={theme} label={t("ext.disabledTools")} value={item.meta.disabledTools.join(", ")} mono />
        ) : null}

        {item.meta.managedByPluginName ? (
          <Field theme={theme} label={t("ext.parentPlugin")}>
            <Pressable
              accessibilityRole="button"
              onPress={() => (item.meta.managedByPluginId ? onSelectId(item.meta.managedByPluginId) : undefined)}
              style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingTop: 2 }}
            >
              <Icon name="Puzzle" size={12} color={c.accent} />
              <Text style={{ color: c.accent, fontSize: 12.5, fontWeight: "600" }}>{item.meta.managedByPluginName}</Text>
            </Pressable>
          </Field>
        ) : null}
      </View>

      {/* Plugin bundled inventory */}
      {item.meta.bundledSkills.length > 0 || item.meta.bundledMcps.length > 0 ? (
        <>
          <Divider theme={theme} />
          <View style={{ gap: 8 }}>
            <SectionHeader theme={theme} title={t("ext.bundledComponents")} />
            {item.meta.bundledSkills.length > 0 ? (
              <Field theme={theme} label={t("ext.kind.skill")}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5, marginTop: 3 }}>
                  {item.meta.bundledSkills.map((sk) => (
                    <Badge key={sk} theme={theme} label={sk} tone="neutral" />
                  ))}
                </View>
              </Field>
            ) : null}
            {item.meta.bundledMcps.length > 0 ? (
              <Field theme={theme} label={t("ext.kind.mcp")}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5, marginTop: 3 }}>
                  {item.meta.bundledMcps.map((mcp) => (
                    <Badge key={mcp} theme={theme} label={mcp} tone="neutral" />
                  ))}
                </View>
              </Field>
            ) : null}
          </View>
        </>
      ) : null}

      <Divider theme={theme} />

      {/* Paths */}
      <View style={{ gap: 10 }}>
        <SectionHeader theme={theme} title={t("ext.paths")} />
        <PathRow theme={theme} label={t("ext.configPath")} path={item.configPath} copyLabel={t("detail.copy")} onCopy={copyPath} />
        {item.sourcePath && item.sourcePath !== item.configPath ? (
          <PathRow theme={theme} label={t("ext.sourcePath")} path={item.sourcePath} copyLabel={t("detail.copy")} onCopy={copyPath} />
        ) : null}
      </View>
    </View>
  );
}

function PathRow({
  theme,
  label,
  path,
  copyLabel,
  onCopy,
}: {
  theme: PluginTheme;
  label: string;
  path: string;
  copyLabel: string;
  onCopy(value: string): void;
}) {
  const c = theme.colors;
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ color: c.foregroundMuted, fontSize: 10, fontWeight: "700", letterSpacing: 0.5, textTransform: "uppercase" }}>{label}</Text>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 9,
          paddingVertical: 7,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
        }}
      >
        <Text selectable numberOfLines={2} style={{ flex: 1, color: c.foreground, fontSize: 11.5, fontFamily: "monospace" }}>
          {path}
        </Text>
        <Button theme={theme} compact iconOnly icon="Copy" label={copyLabel} onPress={() => onCopy(path)} />
      </View>
    </View>
  );
}
