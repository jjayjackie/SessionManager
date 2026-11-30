import { querySqliteReadOnlyBatch } from "./sqlite";

type Field = number | Uint8Array;

function fields(blob: unknown): Map<number, Field> {
  if (!(blob instanceof Uint8Array) || blob.length > 4 * 1024 * 1024) return new Map();
  const result = new Map<number, Field>();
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
      if (!Number.isSafeInteger(tag) || field < 1 || field > 0x1fffffff) return new Map();
      switch (tag % 8) {
        case 0:
          result.set(field, varint());
          break;
        case 1:
          result.set(field, data.getFloat64(offset, true));
          offset += 8;
          break;
        case 2: {
          const length = varint();
          if (!Number.isSafeInteger(length) || length > blob.length - offset) return new Map();
          result.set(field, blob.subarray(offset, offset + length));
          offset += length;
          break;
        }
        case 5:
          result.set(field, data.getFloat32(offset, true));
          offset += 4;
          break;
        default:
          return new Map();
      }
    }
    return result;
  } catch {
    return new Map();
  }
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
    return /^[a-z\d][a-z\d._/-]{0,127}$/i.test(text) ? text : null;
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : null;
}

export interface AntigravityGeneration {
  model: string | null;
  tier: string | null;
  ttftMs: number | null;
  durationMs: number | null;
}

export function generationRef(blob: unknown): number | null {
  const ref = fields(fields(blob).get(20)).get(3);
  return typeof ref === "number" && Number.isSafeInteger(ref) && ref >= 0 ? ref : null;
}

export function decodeGeneration(blob: unknown): AntigravityGeneration | null {
  const data = fields(fields(blob).get(1));
  if (!data.size) return null;
  const model = modelTag(data.get(19));
  return {
    model: model && /^\d+$/.test(model) ? `native_model_${model}` : model,
    tier: modelTag(data.get(21)),
    ttftMs: durationMs(data.get(11)),
    durationMs: durationMs(data.get(12)),
  };
}

export async function readAntigravityGenerations(path: string): Promise<Map<number, AntigravityGeneration>> {
  const { results: [steps, generations] } = await querySqliteReadOnlyBatch(path, [
    "SELECT idx, metadata FROM steps WHERE step_type = 15 AND metadata IS NOT NULL AND length(metadata) <= 4194304",
    "SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL AND length(data) <= 4194304",
  ]);
  const byGeneration = new Map(generations?.map((row) => [row.idx, row.data]));
  const result = new Map<number, AntigravityGeneration>();
  for (const step of steps ?? []) {
    if (typeof step.idx !== "number") continue;
    const ref = generationRef(step.metadata);
    const generation = ref === null ? null : decodeGeneration(byGeneration.get(ref));
    if (generation) result.set(step.idx, generation);
  }
  return result;
}
