import type { ContextCategoryKey } from "../shared/usage-schema";
import { querySqliteReadOnly } from "./sqlite";

type Field = number | Uint8Array;
type FieldEntry = readonly [number, Field];

function parseEntries(blob: unknown, maxBytes = 4 * 1024 * 1024): FieldEntry[] {
  if (!(blob instanceof Uint8Array) || blob.length > maxBytes) return [];
  const entries: FieldEntry[] = [];
  const data = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  let offset = 0;
  const varint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 70 && offset < blob.length; shift += 7) {
      const byte = blob[offset++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new RangeError("invalid varint");
  };
  try {
    while (offset < blob.length) {
      const tag = varint();
      const field = Math.floor(tag / 8);
      if (!Number.isSafeInteger(tag) || field < 1 || field > 0x1fffffff) return [];
      switch (tag % 8) {
        case 0:
          entries.push([field, varint()]);
          break;
        case 1:
          entries.push([field, data.getFloat64(offset, true)]);
          offset += 8;
          break;
        case 2: {
          const length = varint();
          if (!Number.isSafeInteger(length) || length > blob.length - offset) return [];
          entries.push([field, blob.subarray(offset, offset + length)]);
          offset += length;
          break;
        }
        case 5:
          entries.push([field, data.getFloat32(offset, true)]);
          offset += 4;
          break;
        default:
          return [];
      }
    }
    return entries;
  } catch {
    return [];
  }
}

function fields(blob: unknown, maxBytes = 4 * 1024 * 1024): Map<number, Field> {
  const result = new Map<number, Field>();
  for (const [field, value] of parseEntries(blob, maxBytes)) result.set(field, value);
  return result;
}

function nonnegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
}

function durationMs(value: Field | undefined): number | null {
  // Latencies can be encoded as a google.protobuf.Duration.
  if (value instanceof Uint8Array) {
    if (!value.length) return 0;
    const duration = fields(value);
    if (!duration.has(1) && !duration.has(2)) return null;
    const seconds = nonnegative(duration.get(1) ?? 0);
    const nanos = nonnegative(duration.get(2) ?? 0);
    return seconds === null || seconds > 315_576_000_000 || nanos === null || nanos >= 1e9 ? null : seconds * 1_000 + nanos / 1e6;
  }
  return nonnegative(value);
}

function modelTag(value: Field | undefined): string | null {
  if (value instanceof Uint8Array) {
    const text = Buffer.from(value).toString("utf8");
    return /^[a-z\d][a-z\d._/ ()-]{0,127}$/i.test(text) ? text.trim() : null;
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : null;
}

function modelIdTag(value: Field | undefined): string | null {
  if (value instanceof Uint8Array) {
    const text = Buffer.from(value).toString("utf8");
    return /^[a-z\d][a-z\d._/-]{0,127}$/i.test(text) ? text : null;
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : null;
}

export interface AntigravityGeneration {
  model: string | null;
  tier: string | null;
  ttftMs: number | null;
  durationMs: number | null;
  genRef?: number;
  nativePromptTokens?: number | null;
}

export interface AntigravityContextBreakdown {
  exact: boolean;
  totalUsedTokens: number | null;
  tokensByCategory: Partial<Record<ContextCategoryKey, number>>;
}

export interface AntigravityDbTelemetry {
  generations: Map<number, AntigravityGeneration>;
  latestGenRef: number | null;
}

export function generationRef(blob: unknown): number | null {
  const ref = fields(fields(blob).get(20)).get(3);
  return typeof ref === "number" && Number.isSafeInteger(ref) && ref >= 0 ? ref : null;
}

export function decodeGeneration(blob: unknown): AntigravityGeneration | null {
  const data = fields(fields(blob, 16 * 1024 * 1024).get(1), 16 * 1024 * 1024);
  if (!data.size) return null;
  const model = modelIdTag(data.get(19));
  const ttftMs = durationMs(data.get(11));
  const streamMs = durationMs(data.get(12));
  // Real Antigravity gen_metadata records field 4 (usage) where thinking tokens occur during f11 (TTFT)
  // and buffered tool calls flush in a few ms during f12. End-to-end generation time is f11 + f12.
  const f4Raw = data.get(4);
  const hasUsageSubmessage = f4Raw instanceof Uint8Array;
  let nativePromptTokens: number | null = null;
  if (hasUsageSubmessage) {
    const f4 = fields(f4Raw, 64 * 1024);
    const input = nonnegative(f4.get(2)) ?? 0;
    const cacheRead = nonnegative(f4.get(5)) ?? 0;
    if (input + cacheRead > 0) nativePromptTokens = input + cacheRead;
  }
  let totalDurationMs: number | null;
  if (hasUsageSubmessage) {
    totalDurationMs = ttftMs !== null && streamMs !== null ? ttftMs + streamMs : null;
  } else if (streamMs !== null && streamMs <= 250 && ttftMs !== null) {
    totalDurationMs = ttftMs + streamMs;
  } else {
    totalDurationMs = streamMs;
  }
  return {
    model: model && /^\d+$/.test(model) ? `native_model_${model}` : model,
    tier: modelTag(data.get(21)),
    ttftMs,
    durationMs: totalDurationMs,
    nativePromptTokens,
  };
}

function xmlTagBytes(xml: string, tag: string): number {
  const pattern = new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${tag}>`, "gi");
  let bytes = 0;
  for (const match of xml.matchAll(pattern)) {
    bytes += Buffer.byteLength(match[0], "utf8");
  }
  return bytes;
}

export function decodeAntigravityContextBreakdown(blob: unknown): AntigravityContextBreakdown | null {
  const outer = fields(blob, 16 * 1024 * 1024);
  const innerRaw = outer.get(1);
  if (!(innerRaw instanceof Uint8Array)) return null;
  const innerEntries = parseEntries(innerRaw, 16 * 1024 * 1024);
  if (!innerEntries.length) return null;

  let systemXml = "";
  let f4Raw: Uint8Array | null = null;
  let mcpToolBytes = 0;
  let systemToolBytes = 0;
  const msgTokens: Record<"user_messages" | "agent_responses" | "tool_calls" | "system_messages", number> = {
    user_messages: 0,
    agent_responses: 0,
    tool_calls: 0,
    system_messages: 0,
  };
  let hasMessageEntries = false;

  for (const [fn, val] of innerEntries) {
    if (fn === 1 && val instanceof Uint8Array) {
      systemXml = Buffer.from(val).toString("utf8");
    } else if (fn === 4 && val instanceof Uint8Array) {
      f4Raw = val;
    } else if (fn === 8 && val instanceof Uint8Array) {
      const toolFields = fields(val, 256 * 1024);
      const nameRaw = toolFields.get(1);
      const name = nameRaw instanceof Uint8Array ? Buffer.from(nameRaw).toString("utf8").toLowerCase() : "";
      if (name.startsWith("mcp_") || name.includes(":")) mcpToolBytes += val.length;
      else systemToolBytes += val.length;
    } else if (fn === 2 && val instanceof Uint8Array) {
      hasMessageEntries = true;
      const msgEntries = parseEntries(val, 4 * 1024 * 1024);
      let role = 0;
      let tokens = 0;
      let hasToolCall = false;
      let textPrefix = "";
      for (const [mfn, mval] of msgEntries) {
        if (mfn === 2 && typeof mval === "number") role = mval;
        else if (mfn === 4 && typeof mval === "number" && Number.isFinite(mval) && mval >= 0) tokens = mval;
        else if (mfn === 6) hasToolCall = true;
        else if (mfn === 3 && mval instanceof Uint8Array && !textPrefix) {
          textPrefix = Buffer.from(mval.subarray(0, Math.min(160, mval.length))).toString("utf8");
        }
      }
      if (tokens <= 0) continue;
      if (role === 4 || hasToolCall) {
        msgTokens.tool_calls += tokens;
      } else if (role === 2) {
        msgTokens.agent_responses += tokens;
      } else if (role === 1) {
        if (textPrefix.includes("<SYSTEM_MESSAGE>") || textPrefix.includes("<EPHEMERAL_MESSAGE>")) {
          msgTokens.system_messages += tokens;
        } else {
          msgTokens.user_messages += tokens;
        }
      }
    }
  }

  if (!hasMessageEntries && !systemXml && systemToolBytes === 0 && mcpToolBytes === 0) return null;

  let totalUsedTokens: number | null = null;
  if (f4Raw) {
    const f4 = fields(f4Raw, 64 * 1024);
    const input = nonnegative(f4.get(2)) ?? 0;
    const cacheRead = nonnegative(f4.get(5)) ?? 0;
    if (input + cacheRead > 0) totalUsedTokens = input + cacheRead;
  }

  const msgSum = msgTokens.user_messages + msgTokens.agent_responses + msgTokens.tool_calls + msgTokens.system_messages;
  const rulesBytes = xmlTagBytes(systemXml, "user_rules");
  const skillsBytes = xmlTagBytes(systemXml, "skills");
  const subagentsBytes = xmlTagBytes(systemXml, "subagents");
  const mcpPromptBytes = xmlTagBytes(systemXml, "mcp_servers");
  const systemXmlBytes = Buffer.byteLength(systemXml, "utf8");
  const coreSystemBytes = Math.max(0, systemXmlBytes - rulesBytes - skillsBytes - subagentsBytes - mcpPromptBytes);
  const overheadWeights: Array<readonly [ContextCategoryKey, number]> = [
    ["system_prompt", coreSystemBytes],
    ["system_tools", systemToolBytes],
    ["rules", rulesBytes],
    ["skills", skillsBytes],
    ["subagents", subagentsBytes],
    ["mcp_tools", mcpPromptBytes + mcpToolBytes],
  ];
  const overheadWeightSum = overheadWeights.reduce((sum, [, weight]) => sum + weight, 0);

  const tokensByCategory: Partial<Record<ContextCategoryKey, number>> = {};
  for (const [key, value] of Object.entries(msgTokens) as Array<[ContextCategoryKey, number]>) {
    if (value > 0) tokensByCategory[key] = value;
  }

  const overheadTokens =
    totalUsedTokens !== null
      ? Math.max(0, totalUsedTokens - msgSum)
      : overheadWeightSum > 0
        ? Math.round(overheadWeightSum / 3.5)
        : 0;

  let apportionedOverhead = false;
  if (overheadTokens > 0 && overheadWeightSum > 0) {
    const shares = allocateLargestRemainder(overheadTokens, overheadWeights);
    for (const [key, share] of shares) {
      tokensByCategory[key] = (tokensByCategory[key] ?? 0) + share;
      apportionedOverhead = true;
    }
  }

  if (Object.keys(tokensByCategory).length === 0) return null;
  return {
    exact: hasMessageEntries && totalUsedTokens !== null && !apportionedOverhead && msgSum === totalUsedTokens,
    // Keep totalUsedTokens strictly tied to measured field-4 prompt counts (null when f4 is absent).
    totalUsedTokens,
    tokensByCategory,
  };
}

/** Largest-remainder (Hamilton) integer apportionment whose shares sum exactly to `budget`. */
export function allocateLargestRemainder<K extends string>(
  budget: number,
  weights: readonly (readonly [K, number])[],
): Map<K, number> {
  const out = new Map<K, number>();
  const target = Math.max(0, Math.round(budget));
  const positive = weights.filter(([, weight]) => Number.isFinite(weight) && weight > 0);
  if (target <= 0 || positive.length === 0) return out;
  const totalWeight = positive.reduce((sum, [, weight]) => sum + weight, 0);
  if (totalWeight <= 0) return out;

  const shares = positive.map(([key, weight], index) => {
    const exact = (target * weight) / totalWeight;
    const base = Math.floor(exact);
    return { key, index, base, remainder: exact - base };
  });
  let leftover = target - shares.reduce((sum, item) => sum + item.base, 0);
  const byRemainder = [...shares].sort((a, b) => (b.remainder !== a.remainder ? b.remainder - a.remainder : a.index - b.index));
  for (let i = 0; i < byRemainder.length && leftover > 0; i += 1) {
    byRemainder[i].base += 1;
    leftover -= 1;
  }
  for (const item of shares) {
    if (item.base > 0) out.set(item.key, item.base);
  }
  return out;
}

const STEP_FETCH_PAGE_SIZE = 64;
const GEN_FETCH_BATCH_SIZE = 8;

export async function readAntigravityContextBreakdown(path: string, genRef: number): Promise<AntigravityContextBreakdown | null> {
  if (!Number.isSafeInteger(genRef) || genRef < 0) return null;
  const rows = await querySqliteReadOnly(
    path,
    `SELECT data FROM gen_metadata WHERE idx = ${genRef} AND data IS NOT NULL AND length(data) <= 16777216 LIMIT 1`,
  );
  const rawBlob = rows?.[0]?.data;
  return rawBlob ? decodeAntigravityContextBreakdown(rawBlob) : null;
}

export async function readAntigravityDbTelemetry(path: string): Promise<AntigravityDbTelemetry> {
  const stepRefs: Array<{ stepIdx: number; genRef: number }> = [];
  const uniqueRefs = new Set<number>();
  let latestStepIdx = -1;
  let latestGenRef: number | null = null;
  // Page steps by idx so large metadata blobs are released between pages instead of materialized all at once.
  let cursorIdx = -1;
  for (let page = 0; page < 10_000; page += 1) {
    const steps = await querySqliteReadOnly(
      path,
      `SELECT idx, metadata FROM steps WHERE step_type = 15 AND metadata IS NOT NULL AND length(metadata) <= 4194304 AND idx > ${cursorIdx} ORDER BY idx ASC LIMIT ${STEP_FETCH_PAGE_SIZE}`,
    );
    if (!steps || steps.length === 0) break;
    let advanced = false;
    for (const step of steps) {
      if (typeof step.idx !== "number" || !Number.isSafeInteger(step.idx)) continue;
      if (step.idx > cursorIdx) {
        cursorIdx = step.idx;
        advanced = true;
      }
      const ref = generationRef(step.metadata);
      if (ref === null) continue;
      stepRefs.push({ stepIdx: step.idx, genRef: ref });
      uniqueRefs.add(ref);
      if (step.idx >= latestStepIdx) {
        latestStepIdx = step.idx;
        latestGenRef = ref;
      }
    }
    if (steps.length < STEP_FETCH_PAGE_SIZE || !advanced) break;
  }
  const decodedByRef = new Map<number, AntigravityGeneration>();
  const refList = [...uniqueRefs];
  for (let offset = 0; offset < refList.length; offset += GEN_FETCH_BATCH_SIZE) {
    const chunk = refList.slice(offset, offset + GEN_FETCH_BATCH_SIZE);
    const rows = await querySqliteReadOnly(
      path,
      `SELECT idx, data FROM gen_metadata WHERE idx IN (${chunk.join(",")}) AND data IS NOT NULL AND length(data) <= 16777216`,
    );
    for (const row of rows ?? []) {
      if (typeof row.idx !== "number" || !Number.isSafeInteger(row.idx)) continue;
      const gen = decodeGeneration(row.data);
      if (gen) decodedByRef.set(row.idx, { ...gen, genRef: row.idx });
    }
  }
  const result = new Map<number, AntigravityGeneration>();
  for (const { stepIdx, genRef } of stepRefs) {
    const gen = decodedByRef.get(genRef);
    if (gen) result.set(stepIdx, gen);
  }
  return { generations: result, latestGenRef };
}

export async function readAntigravityGenerations(path: string): Promise<Map<number, AntigravityGeneration>> {
  return (await readAntigravityDbTelemetry(path)).generations;
}
