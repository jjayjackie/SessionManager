import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Modal as NativeModal,
  Pressable,
  Text,
  View,
  useWindowDimensions,
  type ScrollView as NativeScrollView,
} from "react-native";
import type {
  ConversationContentField,
  ConversationOrder,
  ConversationRoleFilter,
  ConversationSourceFile,
  ConversationStep,
  ConversationStepKind,
  ConversationStepStatus,
  ConversationTurn,
} from "../shared/conversation-schema";
import { formatBytes } from "../shared/format";
import type { DetailOutput, ProviderId, SessionState } from "../shared/schema";
import {
  useConversationContent,
  useSessionConversation,
  useTurnSteps,
} from "./conversation-data";
import {
  errorText,
  formatCompactCount,
  formatDateTime,
  formatDurationHuman,
  formatInteger,
  reasonFromError,
} from "./format";
import { MarkdownView } from "./markdown-view";
import { messages } from "./messages";
import { Badge, Banner, Button, ProviderLogo, ProviderTag, providerBrandColor, toneColor, type Tone } from "./ui";
import { webFocuslessInputStyle } from "./web";

/**
 * CCSwitch & Magpie-inspired zero-omission conversation viewer.
 * Features server-side full-session search, single-window O(1)-memory revision- & generation-bound
 * cursor pagination (`CONVERSATION_PAGE_SIZE = 40`), role/tool/error filtering, Thinking toggle,
 * Magpie-style collapsible execution trace accordions backed by single-window `useTurnSteps`
 * (`sm.sessions.conversation-steps`), append-stable on-demand full content expansion
 * (`sm.sessions.conversation-content`), Markdown rendering via MarkdownView, fallback preview
 * rendering when rich parsing yields 0 turns, and a bounded Full-Width Reader Modal.
 */

export type FallbackPreviewMessage = DetailOutput["preview"][number];

export interface ConversationViewProps {
  theme: PluginTheme;
  hostId: string;
  sessionKey: string;
  sessionTitle: string;
  provider: ProviderId;
  sessionState: SessionState;
  fallbackPreview?: readonly FallbackPreviewMessage[];
  active?: boolean;
}

const ROLE_FILTERS: readonly ConversationRoleFilter[] = ["all", "user", "assistant", "tools", "errors"];

function stepKindIcon(kind: ConversationStepKind): string {
  switch (kind) {
    case "thinking":
      return "Sparkles";
    case "tool":
      return "Wrench";
    case "command":
      return "Terminal";
    case "file_change":
      return "FileText";
    case "commentary":
      return "MessageSquareText";
    case "compaction":
      return "Minimize2";
    case "error":
      return "CircleAlert";
  }
}

function stepKindTone(kind: ConversationStepKind, status: ConversationStepStatus): Tone {
  if (status === "error" || kind === "error") return "danger";
  if (status === "aborted" || kind === "compaction") return "warning";
  if (status === "running") return "warning";
  if (kind === "thinking" || kind === "file_change") return "accent";
  return "neutral";
}

function stepStatusTone(status: ConversationStepStatus, exitCode: number | null): Tone {
  if (status === "error" || (exitCode !== null && exitCode !== 0)) return "danger";
  if (status === "aborted" || status === "running") return "warning";
  return "success";
}

function useCopiedFeedback(): { copied: boolean; copy: (text: string) => Promise<void> } {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const copy = useCallback(
    async (text: string) => {
      try {
        await copyText(text);
        setCopied(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1800);
      } catch {
        toast.error(t("detail.copyFailed"));
      }
    },
    [t, toast],
  );

  return { copied, copy };
}

/** Synced debounced search input that stays consistent across inline pane and full-width reader modal. */
const ConversationSearchInput = memo(function ConversationSearchInput({
  theme,
  value,
  placeholder,
  clearLabel,
  accentColor,
  onCommit,
}: {
  theme: PluginTheme;
  value: string;
  placeholder: string;
  clearLabel: string;
  accentColor: string;
  onCommit(next: string): void;
}) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);
  const c = theme.colors;

  useEffect(() => {
    setDraft((prev) => (prev.trim() === value ? prev : value));
  }, [value]);

  useEffect(() => {
    const timer = setTimeout(() => {
      onCommit(draft.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [draft, onCommit]);

  return (
    <View
      style={{
        flex: 1,
        minWidth: 140,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 30,
        paddingHorizontal: 8,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: focused || draft ? accentColor : c.border,
        backgroundColor: c.surface1,
        overflow: "hidden",
      }}
    >
      <Icon name="Search" size={13} color={c.foregroundMuted} />
      <TextInput
        value={draft}
        onChangeText={setDraft}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholder={placeholder}
        placeholderTextColor={c.foregroundMuted}
        accessibilityLabel={placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        style={[
          { flex: 1, minWidth: 0, color: c.foreground, fontSize: 12, paddingVertical: 4 },
          webFocuslessInputStyle(),
        ]}
      />
      {draft ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={clearLabel}
          hitSlop={8}
          onPress={() => {
            setDraft("");
            onCommit("");
          }}
        >
          <Icon name="X" size={13} color={c.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );
});

/**
 * Monospace expandable payload box for step Arguments / Output with Copy + generation-stable full load.
 * Preserves expanded content across ordinary EOF appends (`generation` + `turnRevision` unchanged).
 */
interface StepPayloadBoxProps {
  theme: PluginTheme;
  hostId: string;
  sessionKey: string;
  revision: string;
  generation: string;
  turnRevision: string;
  turnId: string;
  stepId: string;
  field: ConversationContentField;
  label: string;
  preview: string | null;
  truncated: boolean;
  lineCount: number;
  markdownMode?: boolean;
  accentColor: string;
  onReanchor(): void;
}

/** Pure presentational payload box — mounts zero TanStack Query observers when collapsed. */
const StepPayloadBoxBody = memo(function StepPayloadBoxBody({
  theme,
  label,
  activeText,
  effectiveLines,
  truncated,
  lineCount,
  markdownMode,
  accentColor,
  copied,
  onCopy,
  expandedFull,
  isPending,
  isStale,
  error,
  truncatedAtCap,
  totalBytes,
  onExpand,
  onCollapse,
  onRetry,
  onReanchor,
}: {
  theme: PluginTheme;
  label: string;
  activeText: string;
  effectiveLines: number;
  truncated: boolean;
  lineCount: number;
  markdownMode?: boolean;
  accentColor: string;
  copied: boolean;
  onCopy(text: string): void;
  expandedFull: boolean;
  isPending: boolean;
  isStale: boolean;
  error: unknown;
  truncatedAtCap: boolean;
  totalBytes: number;
  onExpand(): void;
  onCollapse(): void;
  onRetry(): void;
  onReanchor(): void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;

  return (
    <View
      style={{
        borderRadius: 4,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface0,
        overflow: "hidden",
        minWidth: 0,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
          backgroundColor: c.surface2,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0, flexShrink: 1 }}>
          <Text
            numberOfLines={1}
            style={{
              color: c.foregroundMuted,
              fontSize: 10,
              fontWeight: "700",
              letterSpacing: 0.5,
              textTransform: "uppercase",
            }}
          >
            {label}
          </Text>
          {effectiveLines > 0 ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 10, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {t("conv.linesCount", { count: effectiveLines })}
            </Text>
          ) : null}
        </View>
        {activeText ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={copied ? t("detail.copied") : t("detail.copy")}
            hitSlop={6}
            onPress={() => onCopy(activeText)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              paddingHorizontal: 5,
              paddingVertical: 1.5,
              borderRadius: 3,
              borderWidth: 1,
              borderColor: copied ? c.statusSuccess : c.border,
              backgroundColor: c.surface1,
              opacity: pressed ? 0.72 : 1,
            })}
          >
            <Icon name={copied ? "Check" : "Copy"} size={10} color={copied ? c.statusSuccess : c.foregroundMuted} />
            <Text style={{ color: copied ? c.statusSuccess : c.foregroundMuted, fontSize: 10, fontWeight: "600" }}>
              {copied ? t("detail.copied") : t("detail.copy")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {markdownMode ? (
        <View style={{ paddingHorizontal: 8, paddingVertical: 6, minWidth: 0 }}>
          <MarkdownView theme={theme} text={activeText} accentColor={accentColor} compact />
        </View>
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ paddingHorizontal: 8, paddingVertical: 6 }}>
          <Text
            selectable
            style={{
              color: c.foreground,
              fontFamily: "monospace",
              fontSize: 11,
              lineHeight: 16,
              fontVariant: ["tabular-nums"],
            }}
          >
            {activeText}
          </Text>
        </ScrollView>
      )}

      {truncated ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: c.border,
            backgroundColor: c.surface1,
            paddingHorizontal: 8,
            paddingVertical: 5,
            gap: 4,
          }}
        >
          {!expandedFull ? (
            <Pressable
              accessibilityRole="button"
              onPress={onExpand}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
                opacity: pressed ? 0.7 : 1,
              })}
            >
              <Icon name="ChevronDown" size={12} color={accentColor} />
              <Text style={{ color: accentColor, fontSize: 11, fontWeight: "600" }}>
                {t("conv.showAllLines", { count: Math.max(1, lineCount) })}
              </Text>
            </Pressable>
          ) : isPending ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6 }}>
              <ActivityIndicator size="small" color={c.foregroundMuted} />
              <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{t("conv.loadingFull")}</Text>
            </View>
          ) : isStale ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text numberOfLines={2} style={{ color: c.statusWarning, fontSize: 11, flex: 1, minWidth: 0 }}>
                {t("conv.staleRevision")}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  onCollapse();
                  onReanchor();
                }}
                hitSlop={6}
              >
                <Text style={{ color: accentColor, fontSize: 11, fontWeight: "600" }}>{t("conv.reload")}</Text>
              </Pressable>
            </View>
          ) : error ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text numberOfLines={1} style={{ color: c.statusDanger, fontSize: 11, flex: 1, minWidth: 0 }}>
                {errorText(error)}
              </Text>
              <Pressable accessibilityRole="button" onPress={onRetry} hitSlop={6}>
                <Text style={{ color: accentColor, fontSize: 11, fontWeight: "600" }}>{t("conv.retry")}</Text>
              </Pressable>
            </View>
          ) : (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              {truncatedAtCap ? (
                <Text style={{ color: c.statusWarning, fontSize: 10.5, flexShrink: 1 }}>
                  {t("conv.truncatedCap", { size: formatBytes(totalBytes) })}
                </Text>
              ) : (
                <View />
              )}
              <Pressable
                accessibilityRole="button"
                onPress={onCollapse}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, opacity: pressed ? 0.7 : 1 })}
              >
                <Icon name="ChevronUp" size={12} color={c.foregroundMuted} />
                <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>{t("conv.collapseContent")}</Text>
              </Pressable>
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
});

/** Mounted ONLY while `expandedFull === true` so collapsing destroys the TanStack `QueryObserver` completely. */
const ExpandedStepPayloadBox = memo(function ExpandedStepPayloadBox({
  theme,
  hostId,
  sessionKey,
  revision,
  generation,
  turnRevision,
  turnId,
  stepId,
  field,
  label,
  preview,
  truncated,
  lineCount,
  markdownMode,
  accentColor,
  copied,
  onCopy,
  onCollapse,
  onReanchor,
}: StepPayloadBoxProps & {
  copied: boolean;
  onCopy(text: string): void;
  onCollapse(): void;
}) {
  const contentInput = useMemo(
    () => ({
      key: sessionKey,
      turnId,
      stepId,
      field,
      ...(revision ? { revision } : {}),
      ...(generation ? { generation } : {}),
      ...(turnRevision ? { turnRevision } : {}),
    }),
    [field, generation, revision, sessionKey, stepId, turnId, turnRevision],
  );
  const fullQuery = useConversationContent(hostId, contentInput, true);

  const isStale = Boolean(fullQuery.data?.staleRevision);
  const hasFreshFull = Boolean(fullQuery.data && !fullQuery.data.staleRevision);
  const activeText = hasFreshFull && fullQuery.data ? fullQuery.data.content : (preview ?? "");
  const effectiveLines = hasFreshFull && fullQuery.data ? fullQuery.data.totalLines : lineCount;

  const { refetch } = fullQuery;
  const handleRetry = useCallback(() => {
    void refetch();
  }, [refetch]);

  return (
    <StepPayloadBoxBody
      theme={theme}
      label={label}
      activeText={activeText}
      effectiveLines={effectiveLines}
      truncated={truncated}
      lineCount={lineCount}
      markdownMode={markdownMode}
      accentColor={accentColor}
      copied={copied}
      onCopy={onCopy}
      expandedFull
      isPending={fullQuery.isPending}
      isStale={isStale}
      error={fullQuery.isError ? fullQuery.error : null}
      truncatedAtCap={Boolean(fullQuery.data?.truncated)}
      totalBytes={fullQuery.data?.totalBytes ?? 0}
      onExpand={onCollapse}
      onCollapse={onCollapse}
      onRetry={handleRetry}
      onReanchor={onReanchor}
    />
  );
});

const StepPayloadBox = memo(function StepPayloadBox(props: StepPayloadBoxProps) {
  const { copied, copy } = useCopiedFeedback();
  const [expandedFull, setExpandedFull] = useState(false);

  // Collapse expansion ONLY when file generation or this specific turn's content changes — never on ordinary EOF appends.
  const stableScope = `${props.generation}::${props.turnId}::${props.turnRevision}`;
  const prevStableScopeRef = useRef(stableScope);
  useEffect(() => {
    if (prevStableScopeRef.current !== stableScope) {
      prevStableScopeRef.current = stableScope;
      setExpandedFull(false);
    }
  }, [stableScope]);

  const handleCopy = useCallback(
    (text: string) => {
      void copy(text);
    },
    [copy],
  );
  const handleExpand = useCallback(() => setExpandedFull(true), []);
  const handleCollapse = useCallback(() => setExpandedFull(false), []);

  if (expandedFull) {
    return (
      <ExpandedStepPayloadBox
        {...props}
        copied={copied}
        onCopy={handleCopy}
        onCollapse={handleCollapse}
      />
    );
  }

  return (
    <StepPayloadBoxBody
      theme={props.theme}
      label={props.label}
      activeText={props.preview ?? ""}
      effectiveLines={props.lineCount}
      truncated={props.truncated}
      lineCount={props.lineCount}
      markdownMode={props.markdownMode}
      accentColor={props.accentColor}
      copied={copied}
      onCopy={handleCopy}
      expandedFull={false}
      isPending={false}
      isStale={false}
      error={null}
      truncatedAtCap={false}
      totalBytes={0}
      onExpand={handleExpand}
      onCollapse={handleCollapse}
      onRetry={handleExpand}
      onReanchor={props.onReanchor}
    />
  );
});

const StepRow = memo(function StepRow({
  theme,
  hostId,
  sessionKey,
  revision,
  generation,
  turnRevision,
  turnId,
  step,
  locale,
  accentColor,
  onReanchor,
}: {
  theme: PluginTheme;
  hostId: string;
  sessionKey: string;
  revision: string;
  generation: string;
  turnRevision: string;
  turnId: string;
  step: ConversationStep;
  locale: string;
  accentColor: string;
  onReanchor(): void;
}) {
  const { t } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  const c = theme.colors;

  const hasArgs = step.argsPreview !== null || step.argsTruncated;
  const hasOutput = step.outputPreview !== null || step.outputTruncated;
  const expandable = hasArgs || hasOutput || step.summary.length > 72 || step.summary.includes("\n");

  const kindLabel = (() => {
    switch (step.kind) {
      case "thinking":
        return t("conv.stepKind.thinking");
      case "tool":
        return t("conv.stepKind.tool");
      case "command":
        return t("conv.stepKind.command");
      case "file_change":
        return t("conv.stepKind.file_change");
      case "commentary":
        return t("conv.stepKind.commentary");
      case "compaction":
        return t("conv.stepKind.compaction");
      case "error":
        return t("conv.stepKind.error");
    }
  })();

  const statusLabel = (() => {
    if (step.exitCode !== null) return t("conv.exitCode", { code: step.exitCode });
    switch (step.status) {
      case "ok":
        return t("conv.stepStatus.ok");
      case "error":
        return t("conv.stepStatus.error");
      case "running":
        return t("conv.stepStatus.running");
      case "aborted":
        return t("conv.stepStatus.aborted");
    }
  })();

  const kTone = stepKindTone(step.kind, step.status);
  const sTone = stepStatusTone(step.status, step.exitCode);
  const showStatusPill = step.kind === "command" || step.exitCode !== null || step.status !== "ok";
  const showName = Boolean(step.name) && step.name.toLowerCase() !== step.kind && step.kind !== "thinking" && step.kind !== "commentary";

  return (
    <View
      style={{
        borderRadius: 5,
        borderWidth: 1,
        borderColor: step.status === "error" || step.kind === "error" ? c.statusDanger : c.border,
        backgroundColor: c.surface1,
        overflow: "hidden",
        minWidth: 0,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: expandable ? open : undefined }}
        disabled={!expandable}
        onPress={() => setOpen((prev) => !prev)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 8,
          paddingVertical: 6,
          backgroundColor: pressed && expandable ? c.surface2 : "transparent",
          minWidth: 0,
        })}
      >
        {expandable ? (
          <Icon name={open ? "ChevronDown" : "ChevronRight"} size={12} color={c.foregroundMuted} />
        ) : (
          <View style={{ width: 12 }} />
        )}
        <Icon name={stepKindIcon(step.kind)} size={12} color={toneColor(theme, kTone)} />
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexWrap: "wrap", minWidth: 0 }}>
            <Text
              numberOfLines={1}
              style={{
                color: toneColor(theme, kTone),
                fontSize: 10,
                fontWeight: "700",
                letterSpacing: 0.3,
                textTransform: "uppercase",
              }}
            >
              {kindLabel}
            </Text>
            {showName ? (
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={{
                  color: c.foreground,
                  fontSize: 11.5,
                  fontWeight: "600",
                  fontFamily: "monospace",
                  flexShrink: 1,
                  minWidth: 0,
                }}
              >
                {step.name}
              </Text>
            ) : null}
          </View>
          {step.summary ? (
            <Text
              numberOfLines={open ? undefined : 1}
              ellipsizeMode="tail"
              style={{
                color: c.foregroundMuted,
                fontSize: 11,
                fontFamily: step.kind === "command" || step.kind === "file_change" ? "monospace" : undefined,
              }}
            >
              {step.summary}
            </Text>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}>
          {showStatusPill ? <Badge theme={theme} label={statusLabel} tone={sTone} /> : null}
          {step.durationMs !== null && step.durationMs > 0 ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {formatDurationHuman(step.durationMs, locale)}
            </Text>
          ) : null}
        </View>
      </Pressable>

      {open ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: c.border,
            padding: 8,
            gap: 6,
            backgroundColor: c.surface0,
            minWidth: 0,
          }}
        >
          {hasArgs ? (
            <StepPayloadBox
              theme={theme}
              hostId={hostId}
              sessionKey={sessionKey}
              revision={revision}
              generation={generation}
              turnRevision={turnRevision}
              turnId={turnId}
              stepId={step.id}
              field="args"
              label={t("conv.stepArgs")}
              preview={step.argsPreview}
              truncated={step.argsTruncated}
              lineCount={step.argsLines}
              accentColor={accentColor}
              onReanchor={onReanchor}
            />
          ) : null}
          {hasOutput ? (
            <StepPayloadBox
              theme={theme}
              hostId={hostId}
              sessionKey={sessionKey}
              revision={revision}
              generation={generation}
              turnRevision={turnRevision}
              turnId={turnId}
              stepId={step.id}
              field="output"
              label={step.kind === "thinking" ? t("conv.stepKind.thinking") : t("conv.stepOutput")}
              preview={step.outputPreview}
              truncated={step.outputTruncated}
              lineCount={step.outputLines}
              markdownMode={step.kind === "thinking" || step.kind === "commentary"}
              accentColor={accentColor}
              onReanchor={onReanchor}
            />
          ) : null}
          {!hasArgs && !hasOutput && step.summary ? (
            <Text selectable style={{ color: c.foreground, fontSize: 11.5, lineHeight: 17 }}>
              {step.summary}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

/**
 * Expanded execution trace body — mounted ONLY while `ExecutionTraceAccordion` is expanded so
 * collapsing destroys `useTurnSteps` and its TanStack `QueryObserver` completely (0 retained step
 * pages or observer references while the turn card stays mounted).
 */
const ExpandedTracePanel = memo(function ExpandedTracePanel({
  theme,
  hostId,
  sessionKey,
  revision,
  generation,
  includeThinking,
  turn,
  locale,
  accentColor,
  hasErrors,
  onReanchor,
}: {
  theme: PluginTheme;
  hostId: string;
  sessionKey: string;
  revision: string;
  generation: string;
  includeThinking: boolean;
  turn: ConversationTurn;
  locale: string;
  accentColor: string;
  hasErrors: boolean;
  onReanchor(): void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;

  const turnSteps = useTurnSteps(hostId, {
    key: sessionKey,
    turnId: turn.id,
    revision: revision || undefined,
    generation: generation || undefined,
    turnRevision: turn.turnRevision || undefined,
    includeThinking,
    inlineSteps: turn.steps,
    totalStepCount: turn.totalStepCount,
    stepsTruncated: turn.stepsTruncated,
    enabled: true,
  });

  const showStepPager = turnSteps.hasPrev || turnSteps.hasNext;

  return (
    <View
      style={{
        borderLeftWidth: 1.5,
        borderLeftColor: hasErrors ? c.statusDanger : c.border,
        marginLeft: 8,
        paddingLeft: 10,
        gap: 5,
        minWidth: 0,
      }}
    >
      {turnSteps.steps.map((step) => (
        <StepRow
          key={step.id}
          theme={theme}
          hostId={hostId}
          sessionKey={sessionKey}
          revision={revision}
          generation={generation}
          turnRevision={turn.turnRevision}
          turnId={turn.id}
          step={step}
          locale={locale}
          accentColor={accentColor}
          onReanchor={onReanchor}
        />
      ))}

      {turnSteps.steps.length === 0 && turnSteps.loading ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 6 }}>
          <ActivityIndicator size="small" color={c.foregroundMuted} />
          <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{t("conv.loadingFull")}</Text>
        </View>
      ) : null}

      {turnSteps.staleRevision ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 8,
            paddingVertical: 6,
            borderRadius: 5,
            borderWidth: 1,
            borderColor: c.statusWarning,
            backgroundColor: c.surface0,
          }}
        >
          <Text style={{ color: c.statusWarning, fontSize: 11, flex: 1, minWidth: 0 }}>
            {t("conv.staleRevision")}
          </Text>
          <Button theme={theme} compact label={t("conv.reload")} onPress={onReanchor} />
        </View>
      ) : null}

      {turnSteps.error ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 8,
            paddingVertical: 6,
            borderRadius: 5,
            borderWidth: 1,
            borderColor: c.statusDanger,
            backgroundColor: c.surface0,
          }}
        >
          <Text numberOfLines={1} style={{ color: c.statusDanger, fontSize: 11, flex: 1, minWidth: 0 }}>
            {errorText(turnSteps.error)}
          </Text>
          <Button theme={theme} compact label={t("conv.retry")} onPress={turnSteps.retry} />
        </View>
      ) : null}

      {showStepPager && turnSteps.steps.length > 0 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
            paddingTop: 4,
          }}
        >
          <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {t("conv.showingRange", {
              start: turnSteps.windowOffset + 1,
              end: turnSteps.windowOffset + turnSteps.steps.length,
              total: turnSteps.totalStepCount,
            })}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Button
              theme={theme}
              compact
              icon="ChevronLeft"
              label={t("conv.prevPage")}
              disabled={!turnSteps.hasPrev || turnSteps.loading}
              onPress={turnSteps.goPrev}
            />
            <Button
              theme={theme}
              compact
              icon="ChevronRight"
              label={t("conv.nextPage")}
              disabled={!turnSteps.hasNext}
              busy={turnSteps.loading}
              onPress={turnSteps.goNext}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
});

/**
 * Magpie-style collapsible execution trace accordion. Mounts `ExpandedTracePanel` (and its
 * `useTurnSteps` observer) ONLY while expanded so collapsed traces retain zero observers/pages.
 */
const ExecutionTraceAccordion = memo(function ExecutionTraceAccordion({
  theme,
  hostId,
  sessionKey,
  revision,
  generation,
  includeThinking,
  turn,
  locale,
  accentColor,
  allExpanded,
  expandEpoch,
  defaultExpanded,
  onReanchor,
}: {
  theme: PluginTheme;
  hostId: string;
  sessionKey: string;
  revision: string;
  generation: string;
  includeThinking: boolean;
  turn: ConversationTurn;
  locale: string;
  accentColor: string;
  allExpanded: boolean;
  expandEpoch: number;
  defaultExpanded: boolean;
  onReanchor(): void;
}) {
  const { t } = useTranslation(messages);
  const [expanded, setExpanded] = useState(allExpanded || defaultExpanded);
  const lastEpochRef = useRef(expandEpoch);
  const c = theme.colors;

  useEffect(() => {
    if (expandEpoch !== lastEpochRef.current) {
      lastEpochRef.current = expandEpoch;
      setExpanded(allExpanded);
    }
  }, [allExpanded, expandEpoch]);

  useEffect(() => {
    if (defaultExpanded) setExpanded(true);
  }, [defaultExpanded]);

  const hasAnySteps = turn.steps.length > 0 || turn.totalStepCount > 0 || turn.stepsTruncated;
  if (!hasAnySteps) return null;

  const stats = turn.stepStats;
  const hasErrors = stats.errorCount > 0;
  const headerStepCount = Math.max(stats.totalSteps, turn.totalStepCount, turn.steps.length);
  const summaryParts: string[] = [t("conv.stepCount", { count: headerStepCount })];
  if (stats.thinkingCount > 0) summaryParts.push(t("conv.thinkingCount", { count: stats.thinkingCount }));
  if (stats.commandCount > 0) summaryParts.push(t("conv.commandCount", { count: stats.commandCount }));
  if (stats.totalDurationMs !== null && stats.totalDurationMs > 0) {
    summaryParts.push(formatDurationHuman(stats.totalDurationMs, locale));
  }

  return (
    <View style={{ gap: 6, minWidth: 0 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((prev) => !prev)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 9,
          paddingVertical: 6,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: hasErrors ? c.statusDanger : c.border,
          backgroundColor: pressed ? c.surface2 : c.surface0,
          minWidth: 0,
        })}
      >
        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={13} color={c.foregroundMuted} />
        <Icon name={hasErrors ? "AlertTriangle" : "Layers"} size={12} color={hasErrors ? c.statusDanger : accentColor} />
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 11.5, fontWeight: "600" }}
        >
          {`${t("conv.execution")} · ${summaryParts.join(" · ")}`}
        </Text>
        {hasErrors ? (
          <Badge theme={theme} label={t("conv.errorCount", { count: stats.errorCount })} tone="danger" />
        ) : null}
      </Pressable>

      {expanded ? (
        <ExpandedTracePanel
          theme={theme}
          hostId={hostId}
          sessionKey={sessionKey}
          revision={revision}
          generation={generation}
          includeThinking={includeThinking}
          turn={turn}
          locale={locale}
          accentColor={accentColor}
          hasErrors={hasErrors}
          onReanchor={onReanchor}
        />
      ) : null}
    </View>
  );
});

/**
 * Mounted ONLY while `showFullText && turn.textTruncated` is true so collapsed turn cards mount
 * zero TanStack `QueryObserver` instances and retain zero full-text payload references.
 */
const ExpandedTurnTextSection = memo(function ExpandedTurnTextSection({
  theme,
  hostId,
  sessionKey,
  revision,
  generation,
  turn,
  wide,
  roleAccent,
  hasSteps,
  fullTextRef,
  onCollapse,
  onReanchor,
}: {
  theme: PluginTheme;
  hostId: string;
  sessionKey: string;
  revision: string;
  generation: string;
  turn: ConversationTurn;
  wide: boolean;
  roleAccent: string;
  hasSteps: boolean;
  fullTextRef: { current: string | null };
  onCollapse(): void;
  onReanchor(): void;
}) {
  const { t } = useTranslation(messages);
  const c = theme.colors;

  const textContentInput = useMemo(
    () => ({
      key: sessionKey,
      turnId: turn.id,
      field: "text" as const,
      ...(revision ? { revision } : {}),
      ...(generation ? { generation } : {}),
      ...(turn.turnRevision ? { turnRevision: turn.turnRevision } : {}),
    }),
    [generation, revision, sessionKey, turn.id, turn.turnRevision],
  );
  const fullTextQuery = useConversationContent(hostId, textContentInput, true);

  const isTextStale = Boolean(fullTextQuery.data?.staleRevision);
  const hasFreshText = Boolean(fullTextQuery.data && !fullTextQuery.data.staleRevision);
  const fullContent = hasFreshText && fullTextQuery.data ? fullTextQuery.data.content : null;
  const displayedText = fullContent ?? turn.text;

  useEffect(() => {
    fullTextRef.current = fullContent;
  }, [fullContent, fullTextRef]);

  useEffect(
    () => () => {
      fullTextRef.current = null;
    },
    [fullTextRef],
  );

  return (
    <>
      {displayedText ? (
        <MarkdownView theme={theme} text={displayedText} accentColor={roleAccent} compact={!wide} />
      ) : !hasSteps ? (
        <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontStyle: "italic" }}>{t("conv.emptyTurn")}</Text>
      ) : null}

      <View
        style={{
          borderRadius: 5,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface0,
          paddingHorizontal: 9,
          paddingVertical: 6,
          gap: 4,
        }}
      >
        {fullTextQuery.isPending ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6 }}>
            <ActivityIndicator size="small" color={c.foregroundMuted} />
            <Text style={{ color: c.foregroundMuted, fontSize: 11.5 }}>{t("conv.loadingFull")}</Text>
          </View>
        ) : isTextStale ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text numberOfLines={2} style={{ color: c.statusWarning, fontSize: 11.5, flex: 1, minWidth: 0 }}>
              {t("conv.staleRevision")}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                onCollapse();
                onReanchor();
              }}
              hitSlop={6}
            >
              <Text style={{ color: roleAccent, fontSize: 11.5, fontWeight: "600" }}>{t("conv.reload")}</Text>
            </Pressable>
          </View>
        ) : fullTextQuery.isError ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text numberOfLines={1} style={{ color: c.statusDanger, fontSize: 11.5, flex: 1, minWidth: 0 }}>
              {errorText(fullTextQuery.error)}
            </Text>
            <Pressable accessibilityRole="button" onPress={() => void fullTextQuery.refetch()} hitSlop={6}>
              <Text style={{ color: roleAccent, fontSize: 11.5, fontWeight: "600" }}>{t("conv.retry")}</Text>
            </Pressable>
          </View>
        ) : (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            {fullTextQuery.data?.truncated ? (
              <Text style={{ color: c.statusWarning, fontSize: 11, flexShrink: 1 }}>
                {t("conv.truncatedCap", { size: formatBytes(fullTextQuery.data.totalBytes) })}
              </Text>
            ) : (
              <View />
            )}
            <Pressable
              accessibilityRole="button"
              onPress={onCollapse}
              style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, opacity: pressed ? 0.72 : 1 })}
            >
              <Icon name="ChevronUp" size={13} color={c.foregroundMuted} />
              <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontWeight: "600" }}>{t("conv.collapseContent")}</Text>
            </Pressable>
          </View>
        )}
      </View>
    </>
  );
});

const ConversationTurnCard = memo(function ConversationTurnCard({
  theme,
  hostId,
  sessionKey,
  revision,
  generation,
  includeThinking,
  provider,
  providerName,
  turn,
  locale,
  wide,
  allExpanded,
  expandEpoch,
  autoExpandTrace,
  onReanchor,
}: {
  theme: PluginTheme;
  hostId: string;
  sessionKey: string;
  revision: string;
  generation: string;
  includeThinking: boolean;
  provider: ProviderId;
  providerName: string;
  turn: ConversationTurn;
  locale: string;
  wide: boolean;
  allExpanded: boolean;
  expandEpoch: number;
  autoExpandTrace: boolean;
  onReanchor(): void;
}) {
  const { t } = useTranslation(messages);
  const { copied, copy } = useCopiedFeedback();
  const [showFullText, setShowFullText] = useState(false);
  const fullTextRef = useRef<string | null>(null);
  const c = theme.colors;
  const brandAccent = providerBrandColor(provider);

  // Preserve expanded turn text across ordinary EOF appends (`generation` + `turnRevision` unchanged).
  const stableScope = `${generation}::${turn.id}::${turn.turnRevision}`;
  const prevStableScopeRef = useRef(stableScope);
  useEffect(() => {
    if (prevStableScopeRef.current !== stableScope) {
      prevStableScopeRef.current = stableScope;
      setShowFullText(false);
    }
  }, [stableScope]);

  const handleCollapseFullText = useCallback(() => setShowFullText(false), []);

  const isUser = turn.role === "user";
  const isSystem = turn.role === "system";
  const roleAccent = isUser ? c.accent : isSystem ? c.statusWarning : brandAccent;

  const hasSteps = turn.steps.length > 0 || turn.totalStepCount > 0 || turn.stepsTruncated;

  const copyPayload = useMemo(() => {
    if (turn.text) return turn.text;
    if (turn.steps.length > 0) {
      return turn.steps
        .map((s) => [s.name || s.kind, s.summary].filter(Boolean).join(": "))
        .filter(Boolean)
        .join("\n");
    }
    return "";
  }, [turn.steps, turn.text]);

  const totalTokens = turn.tokens?.total ?? null;
  const displayIndex = turn.turnIndex + 1;

  return (
    <View
      style={{
        gap: wide ? 10 : 8,
        paddingHorizontal: wide ? 14 : 10,
        paddingVertical: wide ? 12 : 9,
        borderRadius: 6,
        backgroundColor: isUser ? c.surface2 : c.surface1,
        borderWidth: 1,
        borderColor: c.border,
        borderLeftWidth: 3,
        borderLeftColor: roleAccent,
        minWidth: 0,
      }}
    >
      {/* Turn Header */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          minWidth: 0,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap", flex: 1, minWidth: 0 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: 10, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {`#${displayIndex}`}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            {isUser ? (
              <Icon name="MessageSquareText" size={11} color={c.accent} />
            ) : isSystem ? (
              <Icon name="Info" size={11} color={c.statusWarning} />
            ) : (
              <ProviderLogo provider={provider} size={12} />
            )}
            <Text
              style={{
                color: isUser ? c.accent : isSystem ? c.statusWarning : c.foreground,
                fontSize: 10.5,
                fontWeight: "700",
                letterSpacing: 0.4,
                textTransform: "uppercase",
              }}
            >
              {isUser ? t("conv.roleUser") : isSystem ? t("conv.roleSystem") : providerName}
            </Text>
          </View>

          {turn.model ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 3,
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: c.surface0,
                maxWidth: wide ? 240 : 150,
              }}
            >
              <Icon name="Cpu" size={10} color={c.foregroundMuted} />
              <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foregroundMuted, fontSize: 10, fontFamily: "monospace", flexShrink: 1 }}>
                {turn.model}
              </Text>
            </View>
          ) : null}

          {totalTokens !== null && totalTokens > 0 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 3,
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: c.surface0,
              }}
            >
              <Icon name="Coins" size={10} color={c.foregroundMuted} />
              <Text style={{ color: c.foregroundMuted, fontSize: 10, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {formatCompactCount(totalTokens, locale)}
              </Text>
            </View>
          ) : null}

          {turn.durationMs !== null && turn.durationMs > 0 ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
              <Icon name="Clock" size={10} color={c.foregroundMuted} />
              <Text style={{ color: c.foregroundMuted, fontSize: 10, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
                {formatDurationHuman(turn.durationMs, locale)}
              </Text>
            </View>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {turn.timestamp ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {formatDateTime(turn.timestamp, locale)}
            </Text>
          ) : null}
          {copyPayload ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={copied ? t("detail.copied") : t("conv.copyMessage")}
              hitSlop={6}
              onPress={() => void copy(fullTextRef.current || copyPayload)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 3,
                paddingHorizontal: 5,
                paddingVertical: 2,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: copied ? c.statusSuccess : c.border,
                backgroundColor: c.surface0,
                opacity: pressed ? 0.72 : 1,
              })}
            >
              <Icon name={copied ? "Check" : "Copy"} size={11} color={copied ? c.statusSuccess : c.foregroundMuted} />
              {wide ? (
                <Text style={{ color: copied ? c.statusSuccess : c.foregroundMuted, fontSize: 10.5, fontWeight: "600" }}>
                  {copied ? t("detail.copied") : t("detail.copy")}
                </Text>
              ) : null}
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Collapsible Magpie-Style Execution Trace Accordion */}
      {hasSteps ? (
        <ExecutionTraceAccordion
          theme={theme}
          hostId={hostId}
          sessionKey={sessionKey}
          revision={revision}
          generation={generation}
          includeThinking={includeThinking}
          turn={turn}
          locale={locale}
          accentColor={roleAccent}
          allExpanded={allExpanded}
          expandEpoch={expandEpoch}
          defaultExpanded={autoExpandTrace}
          onReanchor={onReanchor}
        />
      ) : null}

      {/* Turn Markdown Body & On-Demand Full Message Expansion (observer mounted ONLY while expanded) */}
      {showFullText && turn.textTruncated ? (
        <ExpandedTurnTextSection
          theme={theme}
          hostId={hostId}
          sessionKey={sessionKey}
          revision={revision}
          generation={generation}
          turn={turn}
          wide={wide}
          roleAccent={roleAccent}
          hasSteps={hasSteps}
          fullTextRef={fullTextRef}
          onCollapse={handleCollapseFullText}
          onReanchor={onReanchor}
        />
      ) : (
        <>
          {turn.text ? (
            <MarkdownView theme={theme} text={turn.text} accentColor={roleAccent} compact={!wide} />
          ) : !hasSteps ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontStyle: "italic" }}>{t("conv.emptyTurn")}</Text>
          ) : null}

          {turn.textTruncated ? (
            <View
              style={{
                borderRadius: 5,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: c.surface0,
                paddingHorizontal: 9,
                paddingVertical: 6,
                gap: 4,
              }}
            >
              <Pressable
                accessibilityRole="button"
                onPress={() => setShowFullText(true)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 5,
                  opacity: pressed ? 0.72 : 1,
                })}
              >
                <Icon name="ChevronDown" size={13} color={roleAccent} />
                <Text style={{ color: roleAccent, fontSize: 11.5, fontWeight: "600" }}>
                  {t("conv.showFullMessage", { chars: formatInteger(turn.textLength, locale) })}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </>
      )}
    </View>
  );
});

/** Fallback preview card used if rich conversation parsing yields 0 turns while `detail.preview` has messages. */
const FallbackPreviewCard = memo(function FallbackPreviewCard({
  theme,
  provider,
  providerName,
  message,
  index,
  locale,
  wide,
}: {
  theme: PluginTheme;
  provider: ProviderId;
  providerName: string;
  message: FallbackPreviewMessage;
  index: number;
  locale: string;
  wide: boolean;
}) {
  const { t } = useTranslation(messages);
  const { copied, copy } = useCopiedFeedback();
  const c = theme.colors;
  const isUser = message.role === "user";
  const roleAccent = isUser ? c.accent : providerBrandColor(provider);

  return (
    <View
      style={{
        gap: wide ? 8 : 6,
        paddingHorizontal: wide ? 14 : 10,
        paddingVertical: wide ? 11 : 8,
        borderRadius: 6,
        backgroundColor: isUser ? c.surface2 : c.surface1,
        borderWidth: 1,
        borderColor: c.border,
        borderLeftWidth: 3,
        borderLeftColor: roleAccent,
        minWidth: 0,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: 10, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {`#${index + 1}`}
          </Text>
          {isUser ? (
            <Icon name="MessageSquareText" size={11} color={c.accent} />
          ) : (
            <ProviderLogo provider={provider} size={12} />
          )}
          <Text
            style={{
              color: isUser ? c.accent : c.foreground,
              fontSize: 10.5,
              fontWeight: "700",
              letterSpacing: 0.4,
              textTransform: "uppercase",
            }}
          >
            {isUser ? t("conv.roleUser") : providerName}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {message.timestamp ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {formatDateTime(message.timestamp, locale)}
            </Text>
          ) : null}
          {message.text ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={copied ? t("detail.copied") : t("conv.copyMessage")}
              hitSlop={6}
              onPress={() => void copy(message.text)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 3,
                paddingHorizontal: 5,
                paddingVertical: 2,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: copied ? c.statusSuccess : c.border,
                backgroundColor: c.surface0,
                opacity: pressed ? 0.72 : 1,
              })}
            >
              <Icon name={copied ? "Check" : "Copy"} size={11} color={copied ? c.statusSuccess : c.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
      </View>
      <MarkdownView theme={theme} text={message.text} accentColor={roleAccent} compact={!wide} />
    </View>
  );
});

interface ConversationControlsProps {
  theme: PluginTheme;
  provider: ProviderId;
  search: string;
  roleFilter: ConversationRoleFilter;
  order: ConversationOrder;
  includeThinking: boolean;
  allStepsExpanded: boolean;
  totalTurns: number;
  matchedTurns: number;
  totalSteps: number;
  totalCommands: number;
  totalErrors: number;
  sourceFile: ConversationSourceFile;
  isFetching: boolean;
  wide: boolean;
  onSearch(next: string): void;
  onRoleFilter(next: ConversationRoleFilter): void;
  onToggleOrder(): void;
  onToggleThinking(): void;
  onToggleExpandAll(): void;
  onOpenReader?: () => void;
}

const ConversationToolbar = memo(function ConversationToolbar({
  theme,
  provider,
  search,
  roleFilter,
  order,
  includeThinking,
  allStepsExpanded,
  totalTurns,
  matchedTurns,
  totalSteps,
  totalCommands,
  totalErrors,
  sourceFile,
  isFetching,
  wide,
  onSearch,
  onRoleFilter,
  onToggleOrder,
  onToggleThinking,
  onToggleExpandAll,
  onOpenReader,
}: ConversationControlsProps) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const brandAccent = providerBrandColor(provider);

  const filterLabel = (filter: ConversationRoleFilter): string => {
    switch (filter) {
      case "all":
        return t("conv.filterAll");
      case "user":
        return t("conv.filterUser");
      case "assistant":
        return t("conv.filterAssistant");
      case "tools":
        return t("conv.filterTools");
      case "errors":
        return t("conv.filterErrors");
    }
  };

  const sourceLabel = (() => {
    switch (sourceFile) {
      case "full":
        return t("conv.sourceFull");
      case "compact":
        return t("conv.sourceCompact");
      case "fallback":
        return t("conv.sourceFallback");
    }
  })();

  const isFiltered = Boolean(search) || roleFilter !== "all";

  return (
    <View style={{ gap: 8, minWidth: 0 }}>
      {/* Row 1: Search + Quick Controls */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0 }}>
        <ConversationSearchInput
          theme={theme}
          value={search}
          placeholder={t("conv.searchPlaceholder")}
          clearLabel={t("toolbar.clearSearch")}
          accentColor={brandAccent}
          onCommit={onSearch}
        />
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
          <Button
            theme={theme}
            compact
            icon={order === "asc" ? "ChevronDown" : "ChevronUp"}
            label={order === "asc" ? t("conv.orderOldest") : t("conv.orderNewest")}
            iconOnly={!wide}
            onPress={onToggleOrder}
          />
          {totalSteps > 0 ? (
            <Button
              theme={theme}
              compact
              icon={allStepsExpanded ? "ChevronUp" : "ChevronDown"}
              label={allStepsExpanded ? t("conv.collapseAllSteps") : t("conv.expandAllSteps")}
              onPress={onToggleExpandAll}
            />
          ) : null}
          {onOpenReader ? (
            <Button
              theme={theme}
              compact
              icon="Maximize2"
              label={t("conv.openReader")}
              onPress={onOpenReader}
            />
          ) : null}
        </View>
      </View>

      {/* Row 2: Role Filter Pills + Thinking Toggle */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ flexGrow: 0, minWidth: 0 }}
        contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 5 }}
      >
        {ROLE_FILTERS.map((filter) => {
          const active = roleFilter === filter;
          const isErrorPill = filter === "errors";
          const pillAccent = isErrorPill && totalErrors > 0 ? c.statusDanger : brandAccent;
          return (
            <Pressable
              key={filter}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onPress={() => onRoleFilter(filter)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: active ? pillAccent : c.border,
                backgroundColor: active ? c.surface2 : pressed ? c.surface0 : c.surface1,
              })}
            >
              <Text
                style={{
                  color: active ? c.foreground : isErrorPill && totalErrors > 0 ? c.statusDanger : c.foregroundMuted,
                  fontSize: 11.5,
                  fontWeight: active ? "700" : "500",
                }}
              >
                {filterLabel(filter)}
              </Text>
              {isErrorPill && totalErrors > 0 ? (
                <Text
                  style={{
                    color: c.statusDanger,
                    fontSize: 10.5,
                    fontFamily: "monospace",
                    fontWeight: "700",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {totalErrors}
                </Text>
              ) : null}
            </Pressable>
          );
        })}

        <View style={{ width: 1, height: 14, backgroundColor: c.border, marginHorizontal: 2 }} />

        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: includeThinking }}
          onPress={onToggleThinking}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 8,
            paddingVertical: 4,
            borderRadius: 4,
            borderWidth: 1,
            borderColor: includeThinking ? c.accent : c.border,
            backgroundColor: includeThinking ? c.surface2 : pressed ? c.surface0 : c.surface1,
          })}
        >
          <Icon name="Sparkles" size={11} color={includeThinking ? c.accent : c.foregroundMuted} />
          <Text
            style={{
              color: includeThinking ? c.foreground : c.foregroundMuted,
              fontSize: 11.5,
              fontWeight: includeThinking ? "600" : "500",
            }}
          >
            {t("conv.thinkingToggle")}
          </Text>
        </Pressable>
      </ScrollView>

      {/* Row 3: Summary Telemetry Bar */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {isFiltered
              ? t("conv.matchedTurns", { matched: matchedTurns, total: totalTurns })
              : t("conv.turnCount", { count: totalTurns })}
          </Text>
          {totalSteps > 0 ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {`· ${t("conv.stepCount", { count: totalSteps })}`}
            </Text>
          ) : null}
          {totalCommands > 0 ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
              {`· ${t("conv.commandCount", { count: totalCommands })}`}
            </Text>
          ) : null}
          {totalErrors > 0 ? (
            <Text style={{ color: c.statusDanger, fontSize: 11, fontFamily: "monospace", fontWeight: "700", fontVariant: ["tabular-nums"] }}>
              {`· ${t("conv.errorCount", { count: totalErrors })}`}
            </Text>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {isFetching ? <ActivityIndicator size="small" color={c.foregroundMuted} /> : null}
          <Badge theme={theme} label={sourceLabel} tone={sourceFile === "fallback" ? "warning" : "neutral"} />
        </View>
      </View>
    </View>
  );
});

export const ConversationView = memo(function ConversationView({
  theme,
  hostId,
  sessionKey,
  sessionTitle,
  provider,
  sessionState,
  fallbackPreview,
  active = true,
}: ConversationViewProps) {
  const { t, locale } = useTranslation(messages);
  const { width: winWidth } = useWindowDimensions();
  const c = theme.colors;
  const providerName = t(`provider.${provider}`);

  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<ConversationRoleFilter>("all");
  const [order, setOrder] = useState<ConversationOrder>("asc");
  const [includeThinking, setIncludeThinking] = useState(true);
  const [allStepsExpanded, setAllStepsExpanded] = useState(false);
  const [expandEpoch, setExpandEpoch] = useState(0);
  const [readerOpen, setReaderOpen] = useState(false);
  const readerScrollRef = useRef<NativeScrollView | null>(null);

  const conv = useSessionConversation(hostId, {
    key: sessionKey,
    order,
    search,
    roleFilter,
    includeThinking,
    enabled: active || readerOpen,
    sessionState,
  });

  const scrollReaderTop = useCallback(() => {
    readerScrollRef.current?.scrollTo({ y: 0, animated: false });
  }, []);

  const handleToggleOrder = useCallback(() => {
    setOrder((prev) => (prev === "asc" ? "desc" : "asc"));
  }, []);

  const handleToggleThinking = useCallback(() => {
    setIncludeThinking((prev) => !prev);
  }, []);

  const handleToggleExpandAll = useCallback(() => {
    setAllStepsExpanded((prev) => !prev);
    setExpandEpoch((prev) => prev + 1);
  }, []);

  const handleResetFilters = useCallback(() => {
    setSearch("");
    setRoleFilter("all");
    setIncludeThinking(true);
  }, []);

  const { reanchor: reanchorConversation, goPrev: goPrevPage, goNext: goNextPage } = conv;

  const handleReanchor = useCallback(() => {
    scrollReaderTop();
    reanchorConversation();
  }, [reanchorConversation, scrollReaderTop]);

  const handlePrevPage = useCallback(
    (inReader: boolean) => {
      goPrevPage();
      if (inReader) scrollReaderTop();
    },
    [goPrevPage, scrollReaderTop],
  );

  const handleNextPage = useCallback(
    (inReader: boolean) => {
      goNextPage();
      if (inReader) scrollReaderTop();
    },
    [goNextPage, scrollReaderTop],
  );

  const isFiltered = Boolean(search) || roleFilter !== "all";
  const hasFallbackPreview = Boolean(fallbackPreview && fallbackPreview.length > 0);
  const effectiveSourceFile: ConversationSourceFile =
    !conv.isPending && conv.turns.length === 0 && !isFiltered && hasFallbackPreview ? "fallback" : conv.sourceFile;
  const effectiveTotalTurns =
    !conv.isPending && conv.turns.length === 0 && !isFiltered && hasFallbackPreview
      ? fallbackPreview?.length ?? 0
      : conv.totalTurns;

  const renderTurnList = (wide: boolean, inReader: boolean) => {
    if (conv.isPending && conv.turns.length === 0) {
      return (
        <View accessibilityLabel={t("conv.loading")} style={{ paddingVertical: 28, alignItems: "center", gap: 8 }}>
          <ActivityIndicator color={c.foregroundMuted} />
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("conv.loading")}</Text>
        </View>
      );
    }

    if (conv.turns.length === 0) {
      const errorBanner = conv.isError ? (
        <Banner
          theme={theme}
          tone="danger"
          text={(() => {
            const reason = reasonFromError(conv.error);
            return reason ? t(`reason.${reason}`) : t("status.error", { message: errorText(conv.error) });
          })()}
          action={<Button theme={theme} compact label={t("conv.retry")} onPress={() => void conv.refetch()} />}
        />
      ) : null;

      if (!isFiltered && fallbackPreview && fallbackPreview.length > 0) {
        return (
          <View style={{ gap: wide ? 12 : 8, minWidth: 0 }}>
            {errorBanner}
            {fallbackPreview.map((message, index) => (
              <FallbackPreviewCard
                key={`fallback-${index}-${message.timestamp ?? ""}`}
                theme={theme}
                provider={provider}
                providerName={providerName}
                message={message}
                index={index}
                locale={locale}
                wide={wide}
              />
            ))}
          </View>
        );
      }

      if (errorBanner) return errorBanner;

      if (conv.staleRevision) {
        return (
          <Banner
            theme={theme}
            tone="warning"
            text={t("conv.staleRevision")}
            action={<Button theme={theme} compact label={t("conv.reload")} onPress={handleReanchor} />}
          />
        );
      }

      return (
        <View
          style={{
            paddingVertical: 22,
            paddingHorizontal: 14,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: c.border,
            backgroundColor: c.surface1,
            alignItems: "center",
            gap: 8,
          }}
        >
          <Icon name="MessageSquareText" size={18} color={c.foregroundMuted} />
          <Text style={{ color: c.foregroundMuted, fontSize: 12, textAlign: "center" }}>
            {isFiltered ? t("conv.emptyFiltered") : t("detail.noPreview")}
          </Text>
          {isFiltered ? (
            <Button theme={theme} compact label={t("conv.resetFilters")} onPress={handleResetFilters} />
          ) : null}
        </View>
      );
    }

    const effectiveTotal = Math.max(conv.matchedTurns, conv.displayStart + conv.turns.length);

    return (
      <View style={{ gap: wide ? 12 : 8, minWidth: 0 }}>
        {conv.staleRevision ? (
          <Banner
            theme={theme}
            tone="warning"
            text={t("conv.staleRevision")}
            action={<Button theme={theme} compact label={t("conv.reload")} onPress={handleReanchor} />}
          />
        ) : conv.newerAvailable ? (
          <Banner
            theme={theme}
            tone="accent"
            text={t("conv.newerAvailable")}
            action={<Button theme={theme} compact label={t("conv.reload")} onPress={handleReanchor} />}
          />
        ) : null}

        {conv.turns.map((turn) => (
          <ConversationTurnCard
            key={turn.id}
            theme={theme}
            hostId={hostId}
            sessionKey={sessionKey}
            revision={conv.revision}
            generation={conv.generation}
            includeThinking={includeThinking}
            provider={provider}
            providerName={providerName}
            turn={turn}
            locale={locale}
            wide={wide}
            allExpanded={allStepsExpanded}
            expandEpoch={expandEpoch}
            autoExpandTrace={
              (roleFilter === "errors" && turn.stepStats.errorCount > 0) ||
              (roleFilter === "tools" && (turn.steps.length > 0 || turn.totalStepCount > 0 || turn.stepsTruncated))
            }
            onReanchor={handleReanchor}
          />
        ))}

        {conv.isError && conv.turns.length > 0 ? (
          <Banner
            theme={theme}
            tone="danger"
            text={t("status.error", { message: errorText(conv.error) })}
            action={<Button theme={theme} compact label={t("conv.retry")} onPress={() => void conv.refetch()} />}
          />
        ) : null}

        {/* Single-Window Pager Footer — O(1) memory & strictly bounded mounted turns */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
            paddingTop: 6,
            paddingHorizontal: 2,
          }}
        >
          <Text style={{ color: c.foregroundMuted, fontSize: 11.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] }}>
            {t("conv.showingRange", {
              start: conv.displayStart + 1,
              end: conv.displayStart + conv.turns.length,
              total: effectiveTotal,
            })}
          </Text>
          {conv.hasPrev || conv.hasNext ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <Button
                theme={theme}
                compact
                icon="ChevronLeft"
                label={t("conv.prevPage")}
                disabled={!conv.hasPrev || conv.isSwitchingPage}
                onPress={() => handlePrevPage(inReader)}
              />
              <Button
                theme={theme}
                compact
                icon="ChevronRight"
                label={t("conv.nextPage")}
                disabled={!conv.hasNext}
                busy={conv.isSwitchingPage}
                onPress={() => handleNextPage(inReader)}
              />
            </View>
          ) : null}
        </View>
      </View>
    );
  };

  const compactViewport = winWidth < 720;

  return (
    <View style={{ gap: 10, minWidth: 0 }}>
      {readerOpen ? (
        <Banner
          theme={theme}
          tone="accent"
          text={t("conv.readingInModal")}
          action={<Button theme={theme} compact label={t("conv.closeReader")} onPress={() => setReaderOpen(false)} />}
        />
      ) : (
        <>
          <ConversationToolbar
            theme={theme}
            provider={provider}
            search={search}
            roleFilter={roleFilter}
            order={order}
            includeThinking={includeThinking}
            allStepsExpanded={allStepsExpanded}
            totalTurns={effectiveTotalTurns}
            matchedTurns={conv.matchedTurns}
            totalSteps={conv.totalSteps}
            totalCommands={conv.totalCommands}
            totalErrors={conv.totalErrors}
            sourceFile={effectiveSourceFile}
            isFetching={conv.isFetching && !conv.isSwitchingPage}
            wide={false}
            onSearch={setSearch}
            onRoleFilter={setRoleFilter}
            onToggleOrder={handleToggleOrder}
            onToggleThinking={handleToggleThinking}
            onToggleExpandAll={handleToggleExpandAll}
            onOpenReader={() => setReaderOpen(true)}
          />
          {renderTurnList(false, false)}
        </>
      )}

      {/* Full-Width Reader Modal — mounted ONLY while open so hidden duplicate turn cards never mount */}
      {readerOpen ? (
        <NativeModal
          visible
          transparent
          animationType="fade"
          onRequestClose={() => setReaderOpen(false)}
        >
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: compactViewport ? 0 : 18 }}>
            {/* Theme-aware dimmed backdrop (zero hardcoded colors) */}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("conv.closeReader")}
              onPress={() => setReaderOpen(false)}
              style={{
                position: "absolute",
                top: 0,
                right: 0,
                bottom: 0,
                left: 0,
                backgroundColor: c.surface0,
                opacity: 0.88,
              }}
            />
            <View
              style={{
                width: "100%",
                maxWidth: 1040,
                height: compactViewport ? "100%" : "92%",
                borderRadius: compactViewport ? 0 : 8,
                borderWidth: compactViewport ? 0 : 1,
                borderColor: c.border,
                backgroundColor: c.surface0,
                overflow: "hidden",
                elevation: 12,
              }}
            >
              {/* Reader Modal Header */}
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  paddingHorizontal: compactViewport ? 12 : 18,
                  paddingVertical: 11,
                  borderBottomWidth: 1,
                  borderBottomColor: c.border,
                  backgroundColor: c.surface1,
                  minWidth: 0,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
                  <ProviderTag theme={theme} provider={provider} label={compactViewport ? undefined : providerName} />
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="tail"
                    style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 14, fontWeight: "700" }}
                  >
                    {sessionTitle || t("list.untitled")}
                  </Text>
                </View>
                <Button
                  theme={theme}
                  compact
                  icon="X"
                  label={t("delete.close")}
                  onPress={() => setReaderOpen(false)}
                />
              </View>

              {/* Sticky Reader Toolbar */}
              <View
                style={{
                  paddingHorizontal: compactViewport ? 12 : 18,
                  paddingVertical: 10,
                  borderBottomWidth: 1,
                  borderBottomColor: c.border,
                  backgroundColor: c.surface0,
                }}
              >
                <ConversationToolbar
                  theme={theme}
                  provider={provider}
                  search={search}
                  roleFilter={roleFilter}
                  order={order}
                  includeThinking={includeThinking}
                  allStepsExpanded={allStepsExpanded}
                  totalTurns={effectiveTotalTurns}
                  matchedTurns={conv.matchedTurns}
                  totalSteps={conv.totalSteps}
                  totalCommands={conv.totalCommands}
                  totalErrors={conv.totalErrors}
                  sourceFile={effectiveSourceFile}
                  isFetching={conv.isFetching && !conv.isSwitchingPage}
                  wide={!compactViewport}
                  onSearch={setSearch}
                  onRoleFilter={setRoleFilter}
                  onToggleOrder={handleToggleOrder}
                  onToggleThinking={handleToggleThinking}
                  onToggleExpandAll={handleToggleExpandAll}
                />
              </View>

              {/* Reader Scrollable Body */}
              <ScrollView
                ref={readerScrollRef}
                style={{ flex: 1 }}
                contentContainerStyle={{
                  paddingHorizontal: compactViewport ? 12 : 18,
                  paddingVertical: 14,
                }}
              >
                {renderTurnList(!compactViewport, true)}
              </ScrollView>
            </View>
          </View>
        </NativeModal>
      ) : null}
    </View>
  );
});
