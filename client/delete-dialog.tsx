import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { formatBytes } from "../shared/format";
import type { OperationOutput } from "../shared/schema";
import { ChunkedDeleteError, useDeletePreview, useDeleteSessions } from "./data";
import { errorText } from "./format";
import { messages } from "./messages";
import { Banner, Button, ProviderTag } from "./ui";

interface Props {
  theme: PluginTheme;
  hostId: string;
  keys: string[] | null;
  onClose(): void;
  onDeleted(result: OperationOutput, nextKeys?: string[] | null): void;
}

/**
 * Two-step deletion: the host computes exactly which files each session owns and whether it is in
 * use; confirming sends back the preview's fingerprints, so the host refuses any session that
 * changed in between.
 */
export function DeleteDialog({ theme, hostId, keys, onClose, onDeleted }: Props) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const [committing, setCommitting] = useState(false);
  const [recoveryTrashIds, setRecoveryTrashIds] = useState<string[]>([]);
  const [finalRecovery, setFinalRecovery] = useState(false);
  const [chunkNotice, setChunkNotice] = useState<{ committed: number; remaining: number; message: string } | null>(null);
  const remove = useDeleteSessions(hostId);
  const showingFinalRecovery = finalRecovery && recoveryTrashIds.length > 0;
  const preview = useDeletePreview(hostId, keys, !committing && !remove.isPending && !showingFinalRecovery);
  const c = theme.colors;
  const data = preview.data;
  const deletable = useMemo(() => data?.items.filter((item) => !item.blocked) ?? [], [data?.items]);
  const blocked = useMemo(() => data?.items.filter((item) => item.blocked) ?? [], [data?.items]);

  useEffect(() => {
    setCommitting(false);
    if (!keys) {
      setRecoveryTrashIds([]);
      setFinalRecovery(false);
      setChunkNotice(null);
    }
  }, [keys]);

  async function confirm() {
    setCommitting(true);
    setFinalRecovery(false);
    setChunkNotice(null);
    try {
      const result = await remove.mutateAsync(deletable.map((item) => ({ key: item.key, fingerprint: item.fingerprint })));
      const ok = result.results.filter((item) => item.ok).length;
      const failed = result.results.length - ok;
      const partialTrashIds = result.results
        .filter((item) => !item.ok && item.trashId)
        .map((item) => item.trashId)
        .filter((id): id is string => Boolean(id));
      const mergedRecovery = [...new Set([...recoveryTrashIds, ...partialTrashIds])];
      if (partialTrashIds.length > 0) {
        setRecoveryTrashIds(mergedRecovery);
        setFinalRecovery(true);
        setCommitting(false);
        toast.show(t("delete.partialTrashNotice", { ids: mergedRecovery.join(", ") }), { variant: "warning" });
        onDeleted(result, keys);
        return;
      }
      if (!ok) toast.error(t("delete.failed"));
      else if (failed) toast.show(t("delete.partial", { ok, failed }), { variant: "warning" });
      else toast.show(t("delete.done", { count: ok }), { variant: "success" });
      if (mergedRecovery.length > 0) {
        setFinalRecovery(true);
        setCommitting(false);
        onDeleted(result, keys);
        return;
      }
      onDeleted(result, null);
    } catch (error) {
      if (error instanceof ChunkedDeleteError) {
        const committedOk = error.committed.filter((item) => item.ok).length;
        const partialTrashIds = error.committed
          .filter((item) => !item.ok && item.trashId)
          .map((item) => item.trashId)
          .filter((id): id is string => Boolean(id));
        const remainingKeys = error.remainingKeys;
        const message = errorText(error.causeError);
        setChunkNotice({ committed: committedOk, remaining: remainingKeys.length, message });
        if (partialTrashIds.length > 0) {
          setRecoveryTrashIds((current) => [...new Set([...current, ...partialTrashIds])]);
        }
        setCommitting(false);
        toast.show(t("delete.chunkInterrupted", { committed: committedOk, remaining: remainingKeys.length }), { variant: "warning" });
        onDeleted({ results: error.committed }, remainingKeys.length > 0 ? remainingKeys : null);
        return;
      }
      setCommitting(false);
      toast.error(errorText(error));
    }
  }

  return (
    <Modal
      title={t("delete.title")}
      icon={<Icon name="Trash2" size={18} color={c.statusDanger} />}
      open={Boolean(keys)}
      onOpenChange={(open) => {
        if (!open && !remove.isPending) onClose();
      }}
    >
      <Modal.Content>
        {recoveryTrashIds.length > 0 ? (
          <Banner theme={theme} tone="warning" text={t("delete.partialTrashNotice", { ids: recoveryTrashIds.join(", ") })} />
        ) : null}
        {showingFinalRecovery ? null : preview.isPending ? (
          <View style={{ gap: 10 }}>
            {chunkNotice ? (
              <Banner
                theme={theme}
                tone="warning"
                text={`${t("delete.chunkInterrupted", { committed: chunkNotice.committed, remaining: chunkNotice.remaining })} (${chunkNotice.message})`}
              />
            ) : null}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <ActivityIndicator color={c.foregroundMuted} />
              <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>{t("delete.checking")}</Text>
            </View>
          </View>
        ) : preview.isError || !data ? (
          <View style={{ gap: 10 }}>
            {chunkNotice ? (
              <Banner
                theme={theme}
                tone="warning"
                text={`${t("delete.chunkInterrupted", { committed: chunkNotice.committed, remaining: chunkNotice.remaining })} (${chunkNotice.message})`}
              />
            ) : null}
            <Banner theme={theme} tone="danger" text={t("status.error", { message: errorText(preview.error) })} />
          </View>
        ) : (
          <View style={{ gap: 12 }}>
            {chunkNotice ? (
              <Banner
                theme={theme}
                tone="warning"
                text={`${t("delete.chunkInterrupted", { committed: chunkNotice.committed, remaining: chunkNotice.remaining })} (${chunkNotice.message})`}
              />
            ) : null}
            {deletable.length ? (
              <Text style={{ color: c.foreground, fontSize: 13.5, fontWeight: "600" }}>
                {t("delete.summary", { count: data.deletable, files: data.files, size: formatBytes(data.bytes) })}
              </Text>
            ) : (
              <Banner theme={theme} tone="warning" text={t("delete.nothing")} />
            )}
            <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("delete.note")}</Text>
            {deletable.length && deletable.length <= 8 ? (
              <View style={{ borderRadius: 5, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, overflow: "hidden" }}>
                {deletable.map((item, index) => (
                  <View
                    key={item.key}
                    style={{
                      flexDirection: "row",
                      gap: 8,
                      alignItems: "center",
                      paddingHorizontal: 10,
                      paddingVertical: 7,
                      borderBottomWidth: index === deletable.length - 1 ? 0 : 1,
                      borderBottomColor: c.border,
                    }}
                  >
                    <ProviderTag theme={theme} provider={item.provider} />
                    <Text numberOfLines={1} ellipsizeMode="tail" style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 12 }}>
                      {item.title || t("list.untitled")}
                    </Text>
                    <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>{formatBytes(item.bytes)}</Text>
                  </View>
                ))}
              </View>
            ) : null}
            {blocked.length ? (
              <View style={{ gap: 6 }}>
                <Text style={{ color: c.statusWarning, fontSize: 11, fontWeight: "700", letterSpacing: 0.5, textTransform: "uppercase" }}>
                  {t("delete.skipped")} ({blocked.length})
                </Text>
                <View style={{ borderRadius: 5, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, overflow: "hidden" }}>
                  {blocked.slice(0, 20).map((item, index) => (
                    <View
                      key={item.key}
                      style={{
                        gap: 2,
                        paddingHorizontal: 10,
                        paddingVertical: 7,
                        borderBottomWidth: index === Math.min(blocked.length, 20) - 1 ? 0 : 1,
                        borderBottomColor: c.border,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <ProviderTag theme={theme} provider={item.provider} />
                        <Text numberOfLines={1} ellipsizeMode="tail" style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 12, fontWeight: "600" }}>
                          {item.title || item.key}
                        </Text>
                      </View>
                      {item.blocked ? <Text style={{ color: c.foregroundMuted, fontSize: 11.5 }}>{t(`reason.${item.blocked}`)}</Text> : null}
                    </View>
                  ))}
                </View>
              </View>
            ) : null}
          </View>
        )}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
          {showingFinalRecovery ? (
            <Button theme={theme} variant="primary" label={t("delete.close")} onPress={onClose} disabled={remove.isPending} />
          ) : (
            <>
              <Button theme={theme} label={t("delete.cancel")} onPress={onClose} disabled={remove.isPending} />
              <Button
                theme={theme}
                variant="danger"
                icon="Trash2"
                label={t("delete.confirm", { count: deletable.length })}
                disabled={!deletable.length || preview.isPending || preview.isFetching}
                busy={remove.isPending}
                onPress={() => void confirm()}
              />
            </>
          )}
        </View>
      </Modal.Content>
    </Modal>
  );
}
