import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  EXTENSION_KINDS,
  type ExtensionItem,
  type ExtensionKindFilter,
  type ExtensionListInput,
  type ExtensionStatusFilter,
} from "../shared/extensions-schema";
import type { ProviderFilter } from "../shared/schema";
import { BackupModal } from "./backup-modal";
import { ExtensionDetail } from "./extension-detail";
import { useExtensionsList, useToggleExtension } from "./extensions-data";
import { errorText, formatTime } from "./format";
import { messages } from "./messages";
import {
  Badge,
  Banner,
  Button,
  ProviderBar,
  ProviderTag,
  SearchBox,
  Select,
  Switch,
  TelemetryDivider,
  TelemetryItem,
  TelemetryStrip,
  providerBrandColor,
  type SelectOption,
} from "./ui";

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export function ExtensionsView({
  theme,
  hostId,
  mode,
  extraWide,
  initialKind,
}: {
  theme: PluginTheme;
  hostId: string;
  mode: "compact" | "medium" | "wide";
  extraWide: boolean;
  initialKind?: ExtensionKindFilter;
}) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const c = theme.colors;

  const [provider, setProvider] = useState<ProviderFilter>("all");
  const [kind, setKind] = useState<ExtensionKindFilter>(initialKind ?? "all");
  const [projectPath, setProjectPath] = useState<string | null>(null);
  const [status, setStatus] = useState<ExtensionStatusFilter>("all");
  const [search, setSearch] = useState("");
  const [searchResetToken, setSearchResetToken] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [backupsOpen, setBackupsOpen] = useState(false);

  const input: ExtensionListInput = useMemo(
    () => ({ provider, kind, projectPath, status, search }),
    [provider, kind, projectPath, status, search],
  );
  const query = useExtensionsList(hostId, input, true);
  const toggle = useToggleExtension(hostId);

  const data = query.data;
  const items = useMemo(() => data?.items ?? [], [data?.items]);
  const stats = data?.stats;
  const wide = mode === "wide";
  const compact = mode === "compact";
  const px = compact ? 12 : 16;

  const activeItem = useMemo(() => (activeId ? items.find((item) => item.id === activeId) ?? null : null), [activeId, items]);

  const commitSearch = useCallback((value: string) => {
    setSearch((current) => (current === value ? current : value));
  }, []);

  const resetFilters = useCallback(() => {
    setProvider("all");
    setKind("all");
    setProjectPath(null);
    setStatus("all");
    setSearch("");
    setSearchResetToken((token) => token + 1);
  }, []);

  const hasActiveFilters = provider !== "all" || kind !== "all" || Boolean(projectPath) || status !== "all" || Boolean(search);

  const handleToggle = useCallback(
    async (item: ExtensionItem, nextEnabled: boolean) => {
      if (!item.canToggle) return;
      setBusyId(item.id);
      try {
        const res = await toggle.mutateAsync({
          id: item.id,
          enabled: nextEnabled,
          revision: item.revision,
          projectPath,
        });
        if (res.ok) {
          const hint = res.restartHint ? t(`ext.restart.${res.restartHint}`) : "";
          toast.show(
            nextEnabled ? t("ext.toggledOn", { name: item.displayName, hint }) : t("ext.toggledOff", { name: item.displayName, hint }),
            { variant: "success" },
          );
        } else {
          const reason = res.reason ? t(`extReason.${res.reason}`) : t("ext.toggleFailed");
          toast.error(reason);
        }
      } catch (err) {
        toast.error(errorText(err));
      } finally {
        setBusyId((cur) => (cur === item.id ? null : cur));
      }
    },
    [projectPath, t, toast, toggle],
  );

  const providerLabels = useMemo<Record<ProviderFilter, string>>(
    () => ({
      all: t("provider.all"),
      claude: t("provider.claude"),
      codex: t("provider.codex"),
      antigravity: t("provider.antigravity"),
    }),
    [t],
  );

  const scopeOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: "", label: t("ext.scopeGlobalOnly") },
      ...(data?.projects ?? []).map((p) => ({ value: p, label: baseName(p), hint: p })),
    ],
    [data?.projects, t],
  );

  const statusOptions = useMemo<SelectOption<ExtensionStatusFilter>[]>(
    () => [
      { value: "all", label: t("ext.statusAll") },
      { value: "enabled", label: t("ext.enabled") },
      { value: "disabled", label: t("ext.disabled") },
    ],
    [t],
  );

  const detail = <ExtensionDetail theme={theme} item={activeItem} busy={Boolean(activeItem && busyId === activeItem.id)} onToggle={handleToggle} onSelectId={setActiveId} />;

  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      {/* Band 2: Pure-Text Telemetry Strip (exact same 34px geometry as Sessions & Trash) */}
      <TelemetryStrip theme={theme} compact={compact}>
        <TelemetryItem theme={theme} label={t("ext.telemetryEnabled")} value={`${stats?.enabled ?? 0}/${stats?.total ?? 0}`} valueColor={c.statusSuccess} mono />
        <TelemetryDivider theme={theme} />
        <TelemetryItem theme={theme} label={t("ext.kind.skill")} value={String(stats?.byKind.skill ?? 0)} />
        <TelemetryDivider theme={theme} />
        <TelemetryItem theme={theme} label={t("ext.kind.mcp")} value={String(stats?.byKind.mcp ?? 0)} />
        <TelemetryDivider theme={theme} />
        <TelemetryItem theme={theme} label={t("ext.kind.plugin")} value={String(stats?.byKind.plugin ?? 0)} />
        <TelemetryDivider theme={theme} />
        <TelemetryItem theme={theme} label={t("ext.snapshotsCount")} value={String(stats?.backupCount ?? 0)} mono />
        <View style={{ flex: 1 }} />
        {data?.scannedAt ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {t("status.updated", { time: formatTime(data.scannedAt, locale) })}
          </Text>
        ) : null}
      </TelemetryStrip>

      {/* Band 3: 2-Row Filter Toolbar (exact same coordinates as Sessions & Trash) */}
      <View style={{ gap: 8, paddingHorizontal: px, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: c.border, backgroundColor: c.surface0 }}>
        <View style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center", gap: 8 }}>
          <ProviderBar
            theme={theme}
            value={provider}
            total={stats?.total ?? 0}
            counts={stats?.byProvider}
            onChange={setProvider}
            labels={providerLabels}
          />
          <SearchBox
            theme={theme}
            compact={compact}
            placeholder={t("ext.searchPlaceholder")}
            clearLabel={t("toolbar.clearSearch")}
            resetToken={searchResetToken}
            onCommit={commitSearch}
          />
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 6, alignItems: "center" }}>
          <KindBar
            theme={theme}
            value={kind}
            stats={stats}
            onChange={setKind}
            labels={{
              all: t("ext.kindAll"),
              skill: t("ext.kind.skill"),
              mcp: t("ext.kind.mcp"),
              plugin: t("ext.kind.plugin"),
            }}
          />
          <Select
            theme={theme}
            compact
            label={t("ext.scopeLabel")}
            value={projectPath ?? ""}
            options={scopeOptions}
            highlighted={Boolean(projectPath)}
            onChange={(val) => setProjectPath(val || null)}
          />
          <Select<ExtensionStatusFilter>
            theme={theme}
            compact
            label={t("ext.statusLabel")}
            value={status}
            options={statusOptions}
            highlighted={status !== "all"}
            onChange={(next) => setStatus(next)}
          />
          <Button
            theme={theme}
            compact
            icon="History"
            label={t("ext.backupsButton", { count: stats?.backupCount ?? 0 })}
            onPress={() => setBackupsOpen(true)}
          />
          {hasActiveFilters ? <Button theme={theme} compact variant="ghost" icon="X" label={t("filter.reset")} onPress={resetFilters} /> : null}
        </ScrollView>

        {query.isError ? (
          <Banner
            theme={theme}
            tone="danger"
            text={t("ext.loadError", { message: errorText(query.error) })}
            action={<Button theme={theme} compact label={t("status.retry")} onPress={() => void query.refetch()} />}
          />
        ) : null}

        {data?.warnings.length ? (
          <Banner
            theme={theme}
            tone="warning"
            text={data.warnings
              .slice(0, 3)
              .map((w) => t(`extWarning.${w.code}`, { provider: t(`provider.${w.provider}`), path: w.path }))
              .join("\n")}
          />
        ) : null}
      </View>

      {/* Band 4: Main Content Workspace */}
      {query.isPending && !data ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={c.foregroundMuted} />
        </View>
      ) : (
        <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
          <View style={{ flex: 1, minHeight: 0 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: compact ? 10 : 14,
                paddingVertical: 7,
                borderBottomWidth: 1,
                borderBottomColor: c.border,
                backgroundColor: c.surface1,
              }}
            >
              <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {t("ext.showing", { shown: items.length, total: stats?.total ?? items.length })}
              </Text>
              {projectPath ? (
                <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", maxWidth: "55%" }}>
                  {projectPath}
                </Text>
              ) : null}
            </View>
            <ScrollView style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1 }}>
              {items.length === 0 ? (
                <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 36, gap: 8 }}>
                  <Icon name="Blocks" size={24} color={c.foregroundMuted} />
                  <Text style={{ color: c.foregroundMuted, fontSize: 13, textAlign: "center" }}>
                    {hasActiveFilters ? t("ext.emptyFiltered") : t("ext.emptyHost")}
                  </Text>
                </View>
              ) : (
                items.map((item) => (
                  <ExtensionRow
                    key={item.id}
                    theme={theme}
                    compact={compact}
                    item={item}
                    active={activeId === item.id}
                    busy={busyId === item.id}
                    onOpen={setActiveId}
                    onToggle={handleToggle}
                  />
                ))
              )}
            </ScrollView>
          </View>

          {wide ? (
            <View style={{ width: extraWide ? 428 : 376, borderLeftWidth: 1, borderLeftColor: c.border, backgroundColor: c.surface0 }}>
              <ScrollView style={{ flex: 1 }}>{detail}</ScrollView>
            </View>
          ) : null}
        </View>
      )}

      {!wide ? (
        <Modal title={t("ext.detailTitle")} open={Boolean(activeItem)} onOpenChange={(open) => (open ? undefined : setActiveId(null))}>
          <Modal.Content contentContainerStyle={{ padding: 0, gap: 0 }}>{detail}</Modal.Content>
        </Modal>
      ) : null}

      <BackupModal theme={theme} hostId={hostId} open={backupsOpen} onClose={() => setBackupsOpen(false)} />
    </View>
  );
}

const KindBar = memo(function KindBar({
  theme,
  value,
  stats,
  onChange,
  labels,
}: {
  theme: PluginTheme;
  value: ExtensionKindFilter;
  stats?: { total: number; byKind: { skill: number; mcp: number; plugin: number } };
  onChange(next: ExtensionKindFilter): void;
  labels: Record<ExtensionKindFilter, string>;
}) {
  const c = theme.colors;
  const options: Array<{ key: ExtensionKindFilter; count: number; icon: string }> = [
    { key: "all", count: stats?.total ?? 0, icon: "LayoutGrid" },
    ...EXTENSION_KINDS.map((k) => ({
      key: k as ExtensionKindFilter,
      count: stats?.byKind[k] ?? 0,
      icon: k === "skill" ? "Sparkles" : k === "mcp" ? "Plug" : "Puzzle",
    })),
  ];

  return (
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
      {options.map((opt) => {
        const active = value === opt.key;
        return (
          <Pressable
            key={opt.key}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(opt.key)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 4,
              backgroundColor: active ? c.surface2 : pressed ? c.surface0 : "transparent",
              borderWidth: 1,
              borderColor: active ? c.border : "transparent",
            })}
          >
            <Icon name={opt.icon} size={12} color={active ? c.accent : c.foregroundMuted} />
            <Text style={{ color: active ? c.foreground : c.foregroundMuted, fontSize: 12, fontWeight: active ? "700" : "500" }}>
              {labels[opt.key]}
            </Text>
            <Text style={{ color: active ? c.foreground : c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {opt.count}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
});

const ExtensionRow = memo(function ExtensionRow({
  theme,
  compact,
  item,
  active,
  busy,
  onOpen,
  onToggle,
}: {
  theme: PluginTheme;
  compact: boolean;
  item: ExtensionItem;
  active: boolean;
  busy: boolean;
  onOpen(id: string): void;
  onToggle(item: ExtensionItem, next: boolean): void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;

  const subtitle =
    item.meta.description ||
    (item.kind === "mcp"
      ? [item.meta.transport ? item.meta.transport.toUpperCase() : "", item.meta.command || item.meta.endpoint].filter(Boolean).join(" · ")
      : item.kind === "plugin"
        ? [
            item.meta.version ? `v${item.meta.version}` : "",
            item.meta.marketplace,
            item.meta.bundledSkills.length ? t("ext.bundledSkillsCount", { count: item.meta.bundledSkills.length }) : "",
            item.meta.bundledMcps.length ? t("ext.bundledMcpsCount", { count: item.meta.bundledMcps.length }) : "",
          ]
            .filter(Boolean)
            .join(" · ")
        : item.configPath);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={() => onOpen(item.id)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: compact ? 10 : 14,
        paddingVertical: 11,
        borderBottomWidth: 1,
        borderBottomColor: c.border,
        borderLeftWidth: 2.5,
        borderLeftColor: active ? providerBrandColor(item.provider) : "transparent",
        backgroundColor: active ? c.surface2 : pressed ? c.surface1 : "transparent",
        opacity: item.enabled ? 1 : 0.74,
      })}
    >
      <ProviderTag theme={theme} provider={item.provider} />

      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 13.5, fontWeight: "600", flexShrink: 1 }}>
            {item.displayName}
          </Text>
          <Badge theme={theme} label={t(`ext.kind.${item.kind}`)} tone="neutral" />
          <Badge
            theme={theme}
            label={item.meta.managedByPluginName ? t("ext.viaPlugin", { name: item.meta.managedByPluginName }) : t(`ext.scope.${item.scope}`)}
            tone={item.scope === "project" || item.scope === "local" ? "accent" : "neutral"}
          />
          {!item.enabled ? <Badge theme={theme} label={t("ext.disabled")} tone="warning" /> : null}
        </View>
        {subtitle ? (
          <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 12 }}>
            {subtitle}
          </Text>
        ) : null}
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
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 6 }}>
          <Icon name="Lock" size={13} color={c.foregroundMuted} />
        </View>
      )}
    </Pressable>
  );
});
