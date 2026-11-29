import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { formatBytes } from "../shared/format";
import type { OperationOutput, ProviderCounts, ProviderFilter, TrashEntry } from "../shared/schema";
import { usePurge, useRestore, useTrash } from "./data";
import { errorText, formatDateTime } from "./format";
import { messages } from "./messages";
import {
  Badge,
  Banner,
  Button,
  Checkbox,
  ProviderBar,
  ProviderTag,
  SearchBox,
  TelemetryDivider,
  TelemetryItem,
  TelemetryStrip,
} from "./ui";

interface Props {
  theme: PluginTheme;
  hostId: string;
  compact: boolean;
}

export function TrashView({ theme, hostId, compact }: Props) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const trash = useTrash(hostId, true);
  const restore = useRestore(hostId);
  const purge = usePurge(hostId);
  const [provider, setProvider] = useState<ProviderFilter>("all");
  const [search, setSearch] = useState("");
  const [searchResetToken, setSearchResetToken] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [purgeTarget, setPurgeTarget] = useState<{ ids: string[]; all: boolean } | null>(null);
  const c = theme.colors;
  const allEntries = useMemo(() => trash.data?.entries ?? [], [trash.data?.entries]);
  const busy = restore.isPending || purge.isPending;
  const px = compact ? 12 : 16;

  const byProvider = useMemo<ProviderCounts>(() => {
    const counts: ProviderCounts = { claude: 0, codex: 0, antigravity: 0 };
    for (const entry of allEntries) counts[entry.provider] += 1;
    return counts;
  }, [allEntries]);

  const entries = useMemo(() => {
    const terms = search
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    return allEntries.filter((entry) => {
      if (provider !== "all" && entry.provider !== provider) return false;
      if (terms.length === 0) return true;
      const haystack = `${entry.title}\n${entry.cwd}\n${entry.sessionId}\n${entry.trashId}\n${entry.provider}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [allEntries, provider, search]);

  const commitSearch = useCallback((value: string) => {
    setSearch((current) => (current === value ? current : value));
  }, []);

  const resetFilters = useCallback(() => {
    setProvider("all");
    setSearch("");
    setSearchResetToken((token) => token + 1);
  }, []);

  const hasActiveFilters = provider !== "all" || Boolean(search);

  const providerLabels = useMemo<Record<ProviderFilter, string>>(
    () => ({
      all: t("provider.all"),
      claude: t("provider.claude"),
      codex: t("provider.codex"),
      antigravity: t("provider.antigravity"),
    }),
    [t],
  );

  function prune(result: OperationOutput) {
    const done = new Set(result.results.filter((item) => item.ok).map((item) => item.id));
    setSelected((current) => new Set([...current].filter((id) => !done.has(id))));
  }

  async function runRestore(ids: string[]) {
    try {
      const result = await restore.mutateAsync(ids);
      const ok = result.results.filter((item) => item.ok).length;
      const failed = result.results.length - ok;
      if (failed) {
        const reason = result.results.find((item) => !item.ok)?.reason;
        toast.show(`${t("trash.restorePartial", { ok, failed })}${reason ? ` ${t(`reason.${reason}`)}` : ""}`, { variant: "warning", durationMs: 5000 });
      } else toast.show(t("trash.restored", { count: ok }), { variant: "success" });
      prune(result);
    } catch (error) {
      toast.error(errorText(error));
    }
  }

  async function runPurge() {
    if (!purgeTarget) return;
    try {
      const result = await purge.mutateAsync({ trashIds: purgeTarget.ids, all: purgeTarget.all });
      const ok = result.results.filter((item) => item.ok).length;
      toast.show(t("trash.purged", { count: ok }), { variant: ok ? "success" : "warning" });
      prune(result);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setPurgeTarget(null);
    }
  }

  async function copyPath(path: string) {
    try {
      await copyText(path);
      toast.show(t("detail.copied"), { variant: "success" });
    } catch {
      toast.error(t("detail.copyFailed"));
    }
  }

  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const allVisibleSelected = entries.length > 0 && entries.every((entry) => selected.has(entry.trashId));
  const visibleSelectedCount = entries.filter((entry) => selected.has(entry.trashId)).length;
  const purgeEntries = purgeTarget ? (purgeTarget.all ? allEntries : allEntries.filter((entry) => purgeTarget.ids.includes(entry.trashId))) : [];
  const purgeBytes = purgeEntries.reduce((sum, entry) => sum + entry.bytes, 0);

  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      {/* Band 2: Pure-Text Telemetry Strip (exact same 34px geometry as Sessions & Extensions) */}
      <TelemetryStrip theme={theme} compact={compact}>
        <TelemetryItem theme={theme} label={t("trash.entries")} value={String(allEntries.length)} />
        <TelemetryDivider theme={theme} />
        <TelemetryItem theme={theme} label={t("trash.storage")} value={formatBytes(trash.data?.bytes ?? 0)} mono />
        <View style={{ flex: 1 }} />
        {trash.data?.path ? (
          <Text selectable numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", maxWidth: compact ? "100%" : "55%" }}>
            {t("trash.location", { path: trash.data.path })}
          </Text>
        ) : null}
      </TelemetryStrip>

      {/* Band 3: 2-Row Filter & Action Toolbar (exact same coordinates as Sessions & Extensions) */}
      <View style={{ gap: 8, paddingHorizontal: px, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: c.border, backgroundColor: c.surface0 }}>
        <View style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center", gap: 8 }}>
          <ProviderBar
            theme={theme}
            value={provider}
            total={allEntries.length}
            counts={byProvider}
            onChange={setProvider}
            labels={providerLabels}
          />
          <SearchBox
            theme={theme}
            compact={compact}
            placeholder={t("trash.searchPlaceholder")}
            clearLabel={t("toolbar.clearSearch")}
            resetToken={searchResetToken}
            onCommit={commitSearch}
          />
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 6, alignItems: "center" }}>
          <Checkbox
            theme={theme}
            checked={allVisibleSelected}
            mixed={visibleSelectedCount > 0 && !allVisibleSelected}
            label={t("trash.selectAll")}
            disabled={!entries.length}
            onToggle={() =>
              setSelected((current) => {
                const next = new Set(current);
                for (const entry of entries) {
                  if (allVisibleSelected) next.delete(entry.trashId);
                  else next.add(entry.trashId);
                }
                return next;
              })
            }
          />
          <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "600", marginRight: 4, fontVariant: ["tabular-nums"] }}>
            {selected.size ? t("list.selected", { count: selected.size }) : t("trash.selectAll")}
          </Text>
          <Button theme={theme} compact icon="RotateCcw" label={t("trash.restoreSelected")} disabled={!selected.size || busy} busy={restore.isPending} onPress={() => void runRestore([...selected])} />
          <Button theme={theme} compact icon="Trash2" variant="danger" label={t("trash.purgeSelected")} disabled={!selected.size || busy} onPress={() => setPurgeTarget({ ids: [...selected], all: false })} />
          <Button theme={theme} compact icon="Flame" variant="danger" label={t("trash.purgeAll")} disabled={!allEntries.length || busy} onPress={() => setPurgeTarget({ ids: [], all: true })} />
          {trash.data?.path ? (
            <Button theme={theme} compact icon="Copy" label={t("trash.copyPath")} onPress={() => void copyPath(trash.data!.path)} />
          ) : null}
          {hasActiveFilters ? <Button theme={theme} compact variant="ghost" icon="X" label={t("filter.reset")} onPress={resetFilters} /> : null}
        </ScrollView>

        {trash.isError ? <Banner theme={theme} tone="danger" text={t("status.error", { message: errorText(trash.error) })} /> : null}
      </View>

      {/* Band 4: Flat Industrial List */}
      {trash.isPending ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={c.foregroundMuted} />
        </View>
      ) : (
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
              {t("list.showing", { shown: entries.length, total: allEntries.length })}
            </Text>
          </View>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1 }}>
            {entries.length ? (
              entries.map((entry) => (
                <TrashRow
                  key={entry.trashId}
                  theme={theme}
                  compact={compact}
                  entry={entry}
                  locale={locale}
                  selected={selected.has(entry.trashId)}
                  busy={busy}
                  onToggle={() => toggle(entry.trashId)}
                  onRestore={() => void runRestore([entry.trashId])}
                  onPurge={() => setPurgeTarget({ ids: [entry.trashId], all: false })}
                />
              ))
            ) : (
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 44, gap: 10 }}>
                <Icon name="Trash" size={26} color={c.foregroundMuted} />
                <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>
                  {hasActiveFilters ? t("trash.emptyFiltered") : t("trash.empty")}
                </Text>
              </View>
            )}
          </ScrollView>
        </View>
      )}

      <Modal
        title={t("trash.purgeTitle")}
        icon={<Icon name="TriangleAlert" size={18} color={c.statusDanger} />}
        open={Boolean(purgeTarget)}
        onOpenChange={(open) => {
          if (!open && !purge.isPending) setPurgeTarget(null);
        }}
      >
        <Modal.Content>
          <Text style={{ color: c.foreground, fontSize: 13.5 }}>{t("trash.purgeBody", { count: purgeEntries.length, size: formatBytes(purgeBytes) })}</Text>
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
            <Button theme={theme} label={t("delete.cancel")} disabled={purge.isPending} onPress={() => setPurgeTarget(null)} />
            <Button theme={theme} variant="danger" icon="Trash2" label={t("trash.purge")} busy={purge.isPending} disabled={!purgeEntries.length} onPress={() => void runPurge()} />
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

function TrashRow({
  theme,
  compact,
  entry,
  locale,
  selected,
  busy,
  onToggle,
  onRestore,
  onPurge,
}: {
  theme: PluginTheme;
  compact: boolean;
  entry: TrashEntry;
  locale: string;
  selected: boolean;
  busy: boolean;
  onToggle(): void;
  onRestore(): void;
  onPurge(): void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const title = entry.title || entry.sessionId || entry.trashId;
  return (
    <View
      style={{
        flexDirection: "row",
        gap: 10,
        paddingHorizontal: compact ? 10 : 14,
        paddingVertical: 11,
        alignItems: "flex-start",
        borderBottomWidth: 1,
        borderBottomColor: c.border,
        backgroundColor: selected ? c.surface1 : "transparent",
        flexWrap: "wrap",
      }}
    >
      <View style={{ paddingTop: 3 }}>
        <Checkbox theme={theme} checked={selected} label={t("list.select", { title })} onToggle={onToggle} />
      </View>
      <View style={{ flex: 1, minWidth: 200, gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <ProviderTag theme={theme} provider={entry.provider} />
          <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: 13.5, fontWeight: "600" }}>
            {title}
          </Text>
        </View>
        {entry.cwd ? (
          <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace" }}>
            {entry.cwd}
          </Text>
        ) : null}
        <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace" }}>{t("trash.deletedAt", { date: formatDateTime(entry.deletedAt, locale) })}</Text>
          <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontVariant: ["tabular-nums"] }}>{t("trash.files", { count: entry.files })}</Text>
          <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>{formatBytes(entry.bytes)}</Text>
          {entry.status === "incomplete" ? <Badge theme={theme} tone="warning" label={t("trash.incomplete")} /> : null}
          {entry.status === "invalid" ? <Badge theme={theme} tone="danger" label={t("trash.invalid")} /> : null}
        </View>
      </View>
      <View style={{ flexDirection: "row", gap: 6 }}>
        <Button theme={theme} compact icon="RotateCcw" label={t("trash.restore")} disabled={busy || entry.status === "invalid"} onPress={onRestore} />
        <Button theme={theme} compact iconOnly icon="Trash2" variant="danger" label={t("trash.purge")} disabled={busy} onPress={onPurge} />
      </View>
    </View>
  );
}
