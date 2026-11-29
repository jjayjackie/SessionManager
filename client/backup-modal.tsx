import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import type { ConfigBackupEntry } from "../shared/extensions-schema";
import { formatBytes } from "../shared/format";
import { useExtensionBackups, useRollbackBackup } from "./extensions-data";
import { errorText, formatTime } from "./format";
import { messages } from "./messages";
import { Badge, Banner, Button, ProviderTag } from "./ui";

export function BackupModal({
  theme,
  hostId,
  open,
  onClose,
}: {
  theme: PluginTheme;
  hostId: string;
  open: boolean;
  onClose(): void;
}) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const c = theme.colors;
  const backups = useExtensionBackups(hostId, open);
  const rollback = useRollbackBackup(hostId);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const handleRollback = async (entry: ConfigBackupEntry) => {
    try {
      const res = await rollback.mutateAsync(entry.backupId);
      setConfirmId(null);
      if (res.ok) {
        toast.show(t("ext.rollbackDone", { name: entry.itemName }), { variant: "success" });
      } else {
        const msg = res.reason ? t(`extReason.${res.reason}`) : t("ext.rollbackFailed");
        toast.error(msg);
      }
    } catch (err) {
      setConfirmId(null);
      toast.error(errorText(err));
    }
  };

  return (
    <Modal title={t("ext.backupsTitle")} open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <Modal.Content contentContainerStyle={{ padding: 14, gap: 10 }}>
        {backups.data?.dir ? (
          <Text selectable style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace" }}>
            {t("ext.backupsLocation", { path: backups.data.dir })}
          </Text>
        ) : null}

        {backups.isPending ? (
          <View style={{ padding: 24, alignItems: "center" }}>
            <ActivityIndicator color={c.foregroundMuted} />
          </View>
        ) : backups.isError ? (
          <Banner theme={theme} tone="danger" text={errorText(backups.error)} />
        ) : !backups.data?.entries.length ? (
          <View style={{ padding: 24, alignItems: "center", gap: 6 }}>
            <Icon name="History" size={20} color={c.foregroundMuted} />
            <Text style={{ color: c.foregroundMuted, fontSize: 12.5 }}>{t("ext.backupsEmpty")}</Text>
          </View>
        ) : (
          <View style={{ gap: 8 }}>
            {backups.data.entries.map((entry) => {
              const confirming = confirmId === entry.backupId;
              return (
                <View
                  key={entry.backupId}
                  style={{
                    padding: 10,
                    borderRadius: 5,
                    borderWidth: 1,
                    borderColor: c.border,
                    backgroundColor: c.surface1,
                    gap: 6,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <ProviderTag theme={theme} provider={entry.provider} />
                    <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: 13, fontWeight: "600" }}>
                      {entry.itemName}
                    </Text>
                    <Badge theme={theme} label={t(`ext.backupAction.${entry.action}`)} tone="neutral" />
                  </View>
                  <Text selectable numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace" }}>
                    {entry.targetPath}
                  </Text>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace" }}>
                      {formatTime(entry.createdAt, locale)} · {formatBytes(entry.bytes)}
                    </Text>
                    {confirming ? (
                      <View style={{ flexDirection: "row", gap: 6 }}>
                        <Button theme={theme} compact variant="ghost" label={t("delete.cancel")} onPress={() => setConfirmId(null)} />
                        <Button
                          theme={theme}
                          compact
                          variant="primary"
                          label={t("ext.rollbackConfirm")}
                          busy={rollback.isPending}
                          onPress={() => void handleRollback(entry)}
                        />
                      </View>
                    ) : (
                      <Button
                        theme={theme}
                        compact
                        icon="RotateCcw"
                        label={t("ext.rollback")}
                        onPress={() => setConfirmId(entry.backupId)}
                      />
                    )}
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </Modal.Content>
    </Modal>
  );
}
