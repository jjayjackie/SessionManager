import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { computeCacheHitRate } from "../shared/format";
import { DetailOutputSchema } from "../shared/schema";
import { UsageOutputSchema, UsageQueryInputSchema, type UsageInput } from "../shared/usage-schema";
import { decodeGeneration, generationRef } from "./antigravity-protobuf";
import { Scanner } from "./scanner";
import { TelemetryReader } from "./telemetry";
import { makeHost, manager, query as listQuery, writeFileDeep, writeTranscript } from "./testkit";

const created = "2026-01-18T19:30:00.000Z";
const later = "2026-01-18T19:32:00.000Z";
const now = () => Date.parse("2026-01-18T21:00:00.000Z");
const query = (input: UsageInput = {}) => UsageQueryInputSchema.parse({ range: "all", ...input });
const jsonl = (items: object[]) => items.map((item) => JSON.stringify(item)).join("\n") + "\n";

it("refreshes detail telemetry and activity for one session after an append", async (t) => {
  const host = await makeHost("detail-refresh");
  t.after(host.cleanup);
  const id = randomUUID();
  const otherId = randomUUID();
  const frame = (sessionId: string, input: number, timestamp: string) => ({
    type: "assistant", sessionId, requestId: `request-${input}`, timestamp,
    message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: input, output_tokens: 5 } },
  });
  const path = await writeTranscript(host, "project", id, [frame(id, 10, created)]);
  const otherPath = await writeTranscript(host, "project", otherId, [frame(otherId, 30, created)]);
  const oldMtime = new Date(created);
  await utimes(path, oldMtime, oldMtime);
  await utimes(otherPath, oldMtime, oldMtime);

  let scans = 0;
  let alive = false;
  const service = manager(host, { now, recentMs: 90_000, alive: (pid) => alive && pid === 1234, roots: async () => {
    scans += 1;
    return host.roots;
  } });
  const { keys } = await service.listMatchingKeys(listQuery());
  const key = keys.find((item) => item.endsWith(id));
  assert.ok(key);
  const before = await service.detail(key);
  assert.equal(before.session.state, "idle");
  assert.equal(before.telemetry?.context.usedTokens, 10);

  const { sessions } = await new Scanner().scan(host.roots);
  const other = [...sessions.values()].find((session) => session.sessionId === otherId);
  const target = sessions.get(key);
  assert.ok(other && target);
  const reader = new TelemetryReader();
  const cached = await reader.scan([...sessions.values()]);
  const otherRequest = cached.get(other.key)?.context.request;
  assert.ok(otherRequest);

  const appendedAt = new Date(now() - 1_000);
  await appendFile(path, jsonl([frame(id, 70, appendedAt.toISOString())]));
  await utimes(path, appendedAt, appendedAt);
  await writeFileDeep(join(host.claude, "sessions", "1234.json"), JSON.stringify({ sessionId: id }));
  alive = true;
  const detail = DetailOutputSchema.parse(await service.detail(key));
  assert.equal(detail.session.state, "running");
  assert.equal(detail.blocked, "running");
  assert.equal(detail.session.updatedAt, appendedAt.toISOString());
  assert.equal(detail.telemetry?.context.usedTokens, 70);
  assert.equal(detail.telemetry?.stats.requests, 2);
  assert.equal(detail.session.telemetry?.contextUsedTokens, 70);
  assert.equal(detail.session.telemetry?.totalTokens, 90);
  assert.equal(detail.telemetry?.status.currentState, "running");

  alive = false;
  const recent = await service.detail(key);
  assert.equal(recent.session.state, "recent");
  assert.equal(recent.blocked, "recent");
  assert.equal(scans, 1);
  assert.equal((await reader.readSession(target)).data?.requests.length, 2);
  assert.strictEqual((await reader.readSession(other)).data?.context.request, otherRequest);
});

it("deduplicates Claude frames and includes subagents, timing, compaction and native errors", async (t) => {
  const host = await makeHost("claude-usage");
  t.after(host.cleanup);
  const sessionId = randomUUID();
  const frame = (id: string, output: number, model = "claude-sonnet-4-5", stamp = created) => ({
    type: "assistant", sessionId, requestId: id, timestamp: stamp, cwd: "/work/app",
    message: {
      id: `message-${id}`, role: "assistant", model, content: [{ type: "text", text: "Sample result." }],
      usage: { input_tokens: 10, cache_read_input_tokens: 80, cache_creation_input_tokens: 10, output_tokens: output },
    },
  });
  await writeTranscript(host, "project", sessionId, [
    frame("first", 10),
    frame("first", 20),
    frame("synthetic", 100, "<synthetic>"),
    { type: "system", subtype: "turn_duration", durationMs: 2_000, timestamp: later },
    { type: "system", subtype: "compact_boundary", compactMetadata: { preTokens: 100, postTokens: 40 }, timestamp: later },
    { ...frame("failed", 100, "<synthetic>", later), apiErrorStatus: 429 },
  ]);
  await writeFileDeep(join(host.claude, "projects", "project", sessionId, "subagents", "agent-1.jsonl"), jsonl([frame("child", 5)]));
  await writeFileDeep(join(host.claude, "projects", "project", "agent-legacy.jsonl"), jsonl([frame("legacy", 2)]));
  const service = manager(host, { now });
  const usage = UsageOutputSchema.parse(await service.queryUsage(query()));
  assert.equal(usage.totalRequests, 4);
  assert.equal(usage.summary.tokens.total, 327);
  assert.equal(usage.summary.cacheHitRate, 80);
  assert.equal(usage.summary.pricedRequests, 3);
  assert.equal(usage.summary.pricingCoverage, "partial");
  assert.equal(usage.requests.filter((row) => row.isSubagent).length, 2);
  assert.equal(usage.requests.filter((row) => row.speedTokPerSec !== null).length, 0);
  const errors = await service.queryUsage(query({ statusFilter: "error" }));
  assert.equal(errors.requests[0].statusCode, 429);
  assert.ok(usage.facets.models.some((model) => model.id === "unknown" && model.requests === 1));
  const unknown = await service.queryUsage(query({ model: "unknown" }));
  assert.equal(unknown.totalRequests, 1);
  assert.equal(unknown.requests[0].id, errors.requests[0].id);
  assert.equal(unknown.byModel[0].id, "unknown");
  const detail = DetailOutputSchema.parse(await service.detail(usage.requests[0].sessionKey));
  assert.equal(detail.telemetry?.context.usedTokens, 40);
  assert.equal(detail.telemetry?.context.compactions[0].preTokens, 100);
  assert.equal(detail.telemetry?.stats.speedSeries[0].tokensPerSec, 10);
  assert.equal(detail.telemetry?.stats.speedGranularity, "turn");
  assert.equal(detail.telemetry?.status.lastOutcome, "error");
  assert.equal(detail.session.telemetry?.totalTokens, 327);
});

it("keeps absent Claude cache counts unknown and prices uncached input and output", async (t) => {
  const host = await makeHost("claude-uncached");
  t.after(host.cleanup);
  const sessionId = randomUUID();
  await writeTranscript(host, "project", sessionId, [{
    type: "assistant", sessionId, requestId: "read-only", timestamp: created,
    message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 10, cache_read_input_tokens: 40, output_tokens: 20 } },
  }, {
    type: "assistant", sessionId, requestId: "uncached", timestamp: later,
    message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 100, output_tokens: 20 } },
  }]);
  const service = manager(host, { now });
  const output = await service.queryUsage(query({ search: "uncached" }));
  assert.equal(output.summary.tokens.input, 100);
  assert.equal(output.summary.tokens.total, 120);
  assert.equal(output.summary.tokens.cacheWrite, null);
  assert.equal(output.summary.cacheHitRate, null);
  assert.equal(output.summary.costUsd, 600 / 1_000_000);
  const cached = await service.queryUsage(query({ search: "read-only" }));
  assert.equal(cached.summary.tokens.total, 70);
  assert.equal(cached.summary.cacheHitRate, 80);
  assert.equal(cached.summary.costUsd, null);
  const detail = await service.detail(output.requests[0].sessionKey);
  assert.equal(detail.telemetry?.context.usedTokens, 100);
  assert.equal(detail.telemetry?.context.cacheWriteTokens, null);
});

it("uses Codex response identity across archive copies and keeps legacy counts and turn timings separate", async (t) => {
  const host = await makeHost("codex-usage");
  t.after(host.cleanup);
  const id = randomUUID();
  const row = (type: string, payload: object, timestamp = created) => ({ timestamp, type, payload });
  const usage = (input: number, output: number, cached = 0) => ({
    input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output,
  });
  const event = (type: string, fields: object = {}, at = created) => row("event_msg", { type, ...fields }, at);
  const records = [
    row("session_meta", { id, cwd: "/work/app", model_provider: "openai" }),
    row("turn_context", { turn_id: "old", model: "gpt-5.2-codex" }),
    event("token_count", { info: { last_token_usage: usage(10, 5), total_token_usage: usage(10, 5) } }),
    event("token_count", { info: { last_token_usage: usage(10, 5), total_token_usage: usage(10, 5) } }),
    row("compacted", { window_id: "window-1", latest_token_usage_record: { usage: usage(10, 5) } }),
    event("token_count", { info: { last_token_usage: usage(10, 5), total_token_usage: usage(10, 5) } }),
    event("task_started", { turn_id: "new", model_context_window: 258400 }, later),
    row("turn_context", { turn_id: "new", model: "gpt-5.2-codex" }, later),
    row("token_usage_record", { thread_id: id, turn_id: "new", response_id: "one", usage: usage(50, 10) }, later),
    event("token_count", {
      info: { last_token_usage: usage(50, 10), total_token_usage: usage(60, 15), model_context_window: 258400 },
      rate_limits: { primary: { used_percent: 20, window_minutes: 300 }, secondary: { used_percent: 10, window_minutes: 10080 } },
    }, later),
    row("token_usage_record", { thread_id: id, turn_id: "new", response_id: "one", usage: usage(50, 10) }, later),
    row("token_usage_record", { thread_id: id, turn_id: "new", response_id: "two", usage: usage(55, 20, 25) }, later),
    event("task_complete", { turn_id: "new", duration_ms: 2_000, time_to_first_token_ms: 750 }, later),
    row("token_usage_record", { thread_id: randomUUID(), turn_id: "child", response_id: "child", usage: usage(100, 5) }, later),
  ];
  const filename = `rollout-2026-01-18T19-30-00-${id}.jsonl`;
  await writeFileDeep(join(host.codex, "sessions", "2026", "01", "18", filename), jsonl(records));
  await writeFileDeep(join(host.codex, "archived_sessions", filename), jsonl(records));
  const service = manager(host, { now });
  const output = await service.queryUsage(query({ vendor: "openai" }));
  assert.equal(output.totalRequests, 4);
  assert.equal(output.summary.tokens.total, 255);
  assert.equal(output.summary.tokens.cacheWrite, null);
  assert.equal(output.summary.cacheHitRate, 25 / 215 * 100);
  assert.equal(output.summary.pricingCoverage, "full");
  assert.ok(output.requests.some((request) => request.isSubagent && request.tokens.total === 105));
  const cached = output.requests.find((request) => request.tokens.cacheRead === 25);
  assert.equal(cached?.tokens.input, 30);
  assert.equal(cached?.tokens.total, 75);
  assert.equal(cached?.costUsd, (30 * 1.75 + 20 * 14 + 25 * 0.175) / 1_000_000);
  assert.ok(output.requests.every((request) => request.ttftMs === null && request.sessionKey.includes("/sessions/")));
  const detail = await service.detail(output.requests[0].sessionKey);
  assert.equal(detail.telemetry?.context.usedTokens, 55);
  assert.equal(detail.telemetry?.context.windowTokens, 258400);
  assert.equal(detail.telemetry?.context.windowEstimated, false);
  assert.equal(detail.telemetry?.context.compactionCount, 1);
  assert.equal(detail.telemetry?.stats.speedSeries[0].tokensPerSec, 15);
  assert.equal(detail.telemetry?.stats.latestTtftMs, 750);
  assert.equal(detail.telemetry?.status.quotas[0].weekly?.remainingPercent, 90);
  assert.equal(detail.telemetry?.status.quotas[0].fiveHour?.remainingPercent, 80);
});

it("counts the first real legacy Codex request after compaction with or without cumulative totals", async (t) => {
  const host = await makeHost("codex-legacy-compaction");
  t.after(host.cleanup);
  const id = randomUUID();
  const usage = (input: number, output: number) => ({
    input_tokens: input, cached_input_tokens: 0, output_tokens: output, total_tokens: input + output,
  });
  const counter = (info: object) => ({ type: "event_msg", timestamp: later, payload: { type: "token_count", info } });
  const copied = usage(10, 5);
  const compacted = (window: string) => ({
    type: "compacted", timestamp: later, payload: { window_id: window, latest_token_usage_record: { usage: copied } },
  });
  const records = [
    { type: "session_meta", timestamp: created, payload: { id, cwd: "/work/app" } },
    counter({ last_token_usage: copied, total_token_usage: copied }),
    compacted("window-1"),
    counter({ last_token_usage: copied, total_token_usage: usage(20, 10) }),
    compacted("window-2"),
    counter({ last_token_usage: usage(15, 10) }),
    compacted("window-3"),
    counter({ last_token_usage: copied }),
    compacted("window-4"),
    counter({ last_token_usage: usage(2, 1), total_token_usage: usage(2, 1) }),
    counter({ total_token_usage: usage(5, 3) }),
  ];
  await writeFileDeep(join(host.codex, "sessions", `rollout-2026-01-18T19-30-00-${id}.jsonl`), jsonl(records));
  const output = await manager(host, { now }).queryUsage(query({ provider: "codex" }));
  assert.deepEqual(output.requests.map((row) => row.tokens.total).sort((a, b) => (a ?? 0) - (b ?? 0)), [5, 15, 15, 25]);
  assert.equal(output.summary.tokens.total, 60);
});

it("counts a Codex legacy request after compaction in the same turn as a modern response", async (t) => {
  const host = await makeHost("codex-mixed-epoch");
  t.after(host.cleanup);
  const id = randomUUID();
  const prior = { input_tokens: 15, cached_input_tokens: 0, output_tokens: 5, total_tokens: 20 };
  const next = { input_tokens: 35, cached_input_tokens: 5, output_tokens: 5, total_tokens: 40 };
  const records = [
    { type: "session_meta", timestamp: created, payload: { id, cwd: "/work/app" } },
    { type: "turn_context", timestamp: created, payload: { turn_id: "turn-1", model: "gpt-5.2-codex" } },
    { type: "token_usage_record", timestamp: created, payload: { thread_id: id, turn_id: "turn-1", response_id: "modern", usage: prior } },
    { type: "event_msg", timestamp: created, payload: { type: "token_count", info: { last_token_usage: prior, total_token_usage: prior } } },
    { type: "compacted", timestamp: later, payload: { window_id: "new-window", latest_token_usage_record: { usage: prior } } },
    { type: "event_msg", timestamp: later, payload: { type: "token_count", info: { last_token_usage: next } } },
  ];
  await writeFileDeep(join(host.codex, "sessions", `rollout-2026-01-18T19-30-00-${id}.jsonl`), jsonl(records));
  const service = manager(host, { now });
  const output = await service.queryUsage(query({ provider: "codex" }));
  assert.equal(output.totalRequests, 2);
  assert.equal(output.summary.tokens.total, 60);
  const detail = await service.detail(output.requests[0].sessionKey);
  assert.equal(detail.telemetry?.context.usedTokens, 35);
  assert.equal(detail.telemetry?.context.compactionCount, 1);
});

it("pairs Codex snapshots by usage while retaining independent requests in the same turn", async (t) => {
  const host = await makeHost("codex-snapshot-pairing");
  t.after(host.cleanup);
  const usage = (input: number) => ({ input_tokens: input, cached_input_tokens: 0, output_tokens: 0, total_tokens: input });
  const counter = (info: object) => ({ type: "event_msg", timestamp: later, payload: { type: "token_count", info } });
  const prior = usage(20);
  const next = usage(40);
  const cases = [
    { turn: "", snapshots: [counter({ last_token_usage: next })], requests: 2, tokens: 60, context: 40 },
    { turn: "", snapshots: [counter({ last_token_usage: prior }), counter({ last_token_usage: prior })], requests: 1, tokens: 20, context: 20 },
    {
      turn: "turn-1",
      snapshots: [counter({ last_token_usage: prior, total_token_usage: prior }),
        counter({ last_token_usage: next, total_token_usage: usage(60) })],
      requests: 2, tokens: 60, context: 40,
    },
  ];
  const service = manager(host, { now });
  for (const fixture of cases) {
    const id = randomUUID();
    await writeFileDeep(join(host.codex, "sessions", `rollout-2026-01-18T19-30-00-${id}.jsonl`), jsonl([
      { type: "session_meta", timestamp: created, payload: { id } },
      { type: "turn_context", timestamp: created, payload: { turn_id: fixture.turn, model: "gpt-5.2-codex" } },
      { type: "token_usage_record", timestamp: created, payload: { thread_id: id, turn_id: fixture.turn, response_id: "modern", usage: prior } },
      ...fixture.snapshots,
    ]));
    const { keys } = await service.listMatchingKeys(listQuery({ refresh: true }));
    const key = keys.find((key) => key.endsWith(id));
    assert.ok(key);
    const result = await service.queryUsage(query({ sessionKey: key }));
    assert.equal(result.totalRequests, fixture.requests);
    assert.equal(result.summary.tokens.total, fixture.tokens);
    assert.equal((await service.detail(key)).telemetry?.context.usedTokens, fixture.context);
  }
});

it("consumes delayed and combined Codex snapshots from the same queue", async (t) => {
  const host = await makeHost("codex-combined-snapshots");
  t.after(host.cleanup);
  const id = randomUUID();
  const usage = (input: number) => ({ input_tokens: input, cached_input_tokens: 0, output_tokens: 0, total_tokens: input });
  const row = (type: string, payload: object) => ({ timestamp: created, type, payload });
  const counter = (info: object) => row("event_msg", { type: "token_count", info });
  const modern = (response_id: string, input: number) =>
    row("token_usage_record", { thread_id: id, turn_id: "turn-1", response_id, usage: usage(input) });
  await writeFileDeep(join(host.codex, "sessions", `rollout-2026-01-18T19-30-00-${id}.jsonl`), jsonl([
    row("session_meta", { id }),
    row("turn_context", { turn_id: "turn-1", model: "gpt-5.2-codex" }),
    counter({ total_token_usage: usage(0) }),
    modern("first", 20),
    counter({ model_context_window: 128_000 }),
    modern("second", 30),
    counter({ last_token_usage: usage(20), total_token_usage: usage(20) }),
    modern("third", 40),
    counter({ last_token_usage: usage(40), total_token_usage: usage(90) }),
    counter({ last_token_usage: usage(40), total_token_usage: usage(90) }),
  ]));
  const result = await manager(host, { now }).queryUsage(query({ provider: "codex" }));
  assert.equal(result.totalRequests, 3);
  assert.equal(result.summary.tokens.total, 90);
});

it("keeps Codex replays, mixed cumulative usage and delayed window metadata distinct", async (t) => {
  const host = await makeHost("codex-cumulative-snapshots");
  t.after(host.cleanup);
  const usage = (input: number) => ({ input_tokens: input, cached_input_tokens: 0, output_tokens: 0, total_tokens: input });
  const row = (type: string, payload: object) => ({ timestamp: created, type, payload });
  const counter = (info: object) => row("event_msg", { type: "token_count", info });
  const modern = (response_id: string) => row("token_usage_record", { turn_id: "turn-1", response_id, usage: usage(20) });
  const firstSnapshot = counter({ last_token_usage: usage(20), total_token_usage: usage(20) });
  const fixtures = [
    {
      id: randomUUID(),
      records: [
        modern("a"), firstSnapshot, modern("b"), firstSnapshot,
        counter({ last_token_usage: usage(20), total_token_usage: usage(40) }),
      ],
      requests: 2, total: 40, context: 20,
    },
    {
      id: randomUUID(),
      records: [modern("a"), counter({ last_token_usage: usage(40), total_token_usage: usage(60) })],
      requests: 2, total: 60, context: 40,
    },
    {
      id: randomUUID(),
      records: [modern("a"), row("event_msg", { type: "agent_message" }), counter({ model_context_window: 258_400 })],
      requests: 1, total: 20, context: 20, window: 258_400,
    },
  ];
  for (const { id, records } of fixtures) {
    await writeFileDeep(join(host.codex, "sessions", `rollout-2026-01-18T19-30-00-${id}.jsonl`), jsonl([
      row("session_meta", { id }),
      row("turn_context", { turn_id: "turn-1", model: "gpt-5.2-codex" }),
      counter({ total_token_usage: usage(0) }),
      ...records,
    ]));
  }
  const service = manager(host, { now });
  const { keys } = await service.listMatchingKeys(listQuery());
  for (const fixture of fixtures) {
    const key = keys.find((item) => item.endsWith(fixture.id));
    assert.ok(key);
    const result = await service.queryUsage(query({ sessionKey: key }));
    assert.equal(result.totalRequests, fixture.requests);
    assert.equal(result.summary.tokens.total, fixture.total);
    const context = (await service.detail(key)).telemetry?.context;
    assert.equal(context?.usedTokens, fixture.context);
    if (fixture.window !== undefined) {
      assert.equal(context?.windowTokens, fixture.window);
      assert.equal(context?.windowEstimated, false);
    }
  }
});

it("deduplicates legacy Codex snapshots within a turn and counts equal usage in adjacent turns", async (t) => {
  const host = await makeHost("codex-legacy-turns");
  t.after(host.cleanup);
  const id = randomUUID();
  const turn = (turnId: string, timestamp: string) => ({ type: "turn_context", timestamp, payload: { turn_id: turnId, model: "gpt-5.2-codex" } });
  const counter = (timestamp: string) => ({
    type: "event_msg", timestamp, payload: { type: "token_count", info: {
      last_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, total_tokens: 15 },
    } },
  });
  await writeFileDeep(join(host.codex, "sessions", `rollout-2026-01-18T19-30-00-${id}.jsonl`), jsonl([
    { type: "session_meta", timestamp: created, payload: { id, cwd: "/work/app" } },
    turn("turn-1", created), counter(created), counter(later),
    { type: "event_msg", timestamp: later, payload: { type: "task_started", turn_id: "turn-2" } },
    counter(later), counter(later),
    turn("turn-3", later), counter(later), counter(later),
  ]));
  const output = await manager(host, { now }).queryUsage(query({ provider: "codex" }));
  assert.equal(output.totalRequests, 3);
  assert.equal(output.summary.tokens.total, 45);
});

it("drills into one unknown model group for missing and literal model identifiers", async (t) => {
  const host = await makeHost("usage-unknown-model");
  t.after(host.cleanup);
  const id = randomUUID();
  await writeTranscript(host, "project", id, [undefined, "unknown", "UNKNOWN", "claude-sonnet-4-5"].map((model, i) => ({
    type: "assistant", sessionId: id, requestId: `request-${i}`, timestamp: created,
    message: { role: "assistant", model, usage: { input_tokens: 10, output_tokens: 5 } },
  })));
  const service = manager(host, { now });
  const output = await service.queryUsage(query({ model: "unknown" }));
  assert.equal(output.totalRequests, 3);
  assert.deepEqual(new Set(output.requests.map((row) => row.model)), new Set([null, "unknown", "UNKNOWN"]));
  assert.deepEqual(output.byModel.map(({ id, requests }) => [id, requests]), [["unknown", 3]]);
  assert.equal(output.facets.models.find((model) => model.id === "unknown")?.requests, 3);
});

const varint = (v: number): number[] => {
  const bytes: number[] = [];
  while (v >= 128) {
    bytes.push(v % 128 + 128);
    v = Math.floor(v / 128);
  }
  return [...bytes, v];
};
const integer = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
const bytes = (field: number, value: number[]) => [...varint(field * 8 + 2), ...varint(value.length), ...value];

it("refreshes an Antigravity summary-only session when its transcript and generation database appear", async (t) => {
  const host = await makeHost("antigravity-late-files");
  t.after(host.cleanup);
  const id = randomUUID();
  const summaries = new DatabaseSync(join(host.antigravity, "conversation_summaries.db"));
  try {
    summaries.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, status TEXT, not_fully_idle INTEGER, project_id TEXT, agent_name TEXT)");
    summaries.prepare("INSERT INTO conversation_summaries VALUES (?, ?, '', 0, ?, '', 'CASCADE_RUN_STATUS_IDLE', 0, '', '')")
      .run(id, "New conversation", created);
  } finally {
    summaries.close();
  }
  await writeFileDeep(join(host.antigravity, "presence", `${id}.lock`), "");
  const service = manager(host, { now });
  const { keys: [key] } = await service.listMatchingKeys(listQuery());
  assert.ok(key);
  assert.equal((await service.detail(key)).telemetry?.stats.requests, 0);

  const path = join(host.antigravity, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  await writeFileDeep(path, jsonl([{
    type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", step_index: 5, created_at: later,
    model: "planner-alias", content: "Newly written response", input_tokens: 60, cache_read_tokens: 10, output_tokens: 80,
  }]));
  const db = new DatabaseSync(join(host.antigravity, "conversations", `${id}.db`));
  try {
    db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)");
    db.prepare("INSERT INTO steps VALUES (5, 15, ?)").run(Buffer.from(bytes(20, integer(3, 12))));
    db.prepare("INSERT INTO gen_metadata VALUES (12, ?)").run(Buffer.from(bytes(1, [
      ...bytes(19, [...Buffer.from("gemini-2.5-pro")]), ...bytes(11, integer(2, 250_000_000)), ...bytes(12, integer(1, 2)),
    ])));
  } finally {
    db.close();
  }
  const detail = await service.detail(key);
  assert.equal(detail.transcriptPath, path);
  assert.ok(detail.preview.some(({ text }) => text === "Newly written response"));
  assert.equal(detail.telemetry?.context.usedTokens, 70);
  assert.equal(detail.telemetry?.stats.requests, 1);
  assert.equal(detail.telemetry?.stats.latestTtftMs, 250);
  assert.equal(detail.telemetry?.stats.modelTimeMs, 2_000);
});

it("counts explicit Antigravity model failures with unknown metering", async (t) => {
  const host = await makeHost("antigravity-errors");
  t.after(host.cleanup);
  const id = randomUUID();
  const model = "gemini-2.5-pro";
  const failure = { type: "PLANNER_RESPONSE", source: "MODEL", status: "ERROR", step_index: 5, created_at: later, model };
  await writeFileDeep(join(host.antigravity, "brain", id, ".system_generated", "logs", "transcript.jsonl"), jsonl([
    { ...failure, status: "DONE", input_tokens: 25, cache_read_tokens: 0, output_tokens: 5 },
    failure,
    failure,
    { ...failure, step_index: 6, status_code: 429 },
    { ...failure, step_index: 7, type: "TOOL_RESULT", source: "TOOL" },
  ]));
  const service = manager(host, { now });
  const result = await service.queryUsage(query({ statusFilter: "error", provider: "antigravity" }));
  assert.equal(result.totalRequests, 2);
  assert.equal(result.summary.errorRequests, 2);
  assert.equal(result.summary.tokens.total, null);
  assert.equal(result.summary.costUsd, null);
  assert.ok(result.requests.every((request) => request.isError && request.tokens.total === null && request.costUsd === null));
  assert.deepEqual(new Set(result.requests.map(({ statusCode }) => statusCode)), new Set([null, 429]));
  const detail = await service.detail(result.requests[0].sessionKey);
  assert.equal(detail.telemetry?.stats.errorCount, 2);
  assert.equal(detail.telemetry?.stats.requests, 3);
  assert.equal(detail.telemetry?.context.usedTokens, 25);
  assert.equal(detail.telemetry?.status.timeline.filter(({ kind }) => kind === "turn_complete").length, 1);
});

it("joins Antigravity generation references, preserves reused steps and reads the authoritative transcript once", async (t) => {
  const host = await makeHost("antigravity-usage");
  t.after(host.cleanup);
  const id = randomUUID();
  const ref = Buffer.from(bytes(20, integer(3, 12)));
  const generation = Buffer.from(bytes(1, [
    ...bytes(19, [...Buffer.from("gemini-2.5-pro")]), ...integer(21, 3),
    ...bytes(11, integer(2, 250_000_000)), ...bytes(12, integer(1, 2)),
  ]));
  assert.equal(generationRef(ref), 12);
  assert.equal(decodeGeneration(generation)?.tier, "3");
  assert.equal(decodeGeneration(generation.subarray(0, -1)), null);
  const db = new DatabaseSync(join(host.antigravity, "conversations", `${id}.db`));
  try {
    db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)");
    db.prepare("INSERT INTO steps VALUES (5, 15, ?)").run(ref);
    db.prepare("INSERT INTO gen_metadata VALUES (12, ?)").run(generation);
  } finally {
    db.close();
  }
  const response = {
    step_index: 5, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", created_at: created, model: "planner-alias",
    content: "Sample response", input_tokens: 10, cache_read_tokens: 90, output_tokens: 100,
  };
  const reused = { ...response, model: "executor-alias", input_tokens: 0, cache_read_tokens: 0, output_tokens: 50, step_index: 6, created_at: later };
  const records = [response, response, reused, { ...reused, output_tokens: 55 }];
  const logs = join(host.antigravity, "brain", id, ".system_generated", "logs");
  await writeFileDeep(join(logs, "transcript.jsonl"), jsonl(records));
  await writeFileDeep(join(logs, "transcript_full.jsonl"), jsonl([...records, { ...reused, step_index: 10 }]));
  const service = manager(host, { now });
  const output = await service.queryUsage(query());
  assert.equal(output.totalRequests, 3);
  assert.equal(output.summary.tokens.total, 305);
  assert.equal(output.summary.tokens.cacheWrite, null);
  assert.ok(output.requests.every((row) => row.tokens.cacheWrite === null));
  assert.equal(output.summary.costUsd, (10 * 1.25 + 100 * 10 + 90 * 0.125) / 1_000_000);
  assert.equal(output.summary.avgTtftMs, 250);
  assert.equal(output.summary.avgSpeedTokPerSec, 50);
  assert.equal(output.summary.cacheHitRate, 90);
  const detail = await service.detail(output.requests[0].sessionKey);
  assert.equal(detail.telemetry?.context.roles.length, 2);
  assert.equal(detail.telemetry?.context.roles.find((role) => role.active)?.model, "executor-alias");
  assert.equal(detail.telemetry?.stats.speedGranularity, "generation");
  assert.equal(detail.telemetry?.stats.modelTimeMs, 2_000);
  const zero = await service.queryUsage(query({ model: "executor-alias" }));
  assert.equal(zero.summary.cacheHitRate, null);
  assert.equal(zero.summary.costUsd, null);
});

it("uses half-open fixed-offset buckets and consistent filters, totals, facets and pages", async (t) => {
  const host = await makeHost("usage-filter");
  t.after(host.cleanup);
  const id = randomUUID();
  const dates = ["2026-01-18T07:59:59Z", ...Array(6).fill("2026-01-18T08:00:00Z"), "2026-01-18T09:00:00Z"];
  await writeTranscript(host, "project", id, dates.map((timestamp, i) => ({
    type: "assistant", sessionId: id, cwd: "/work/app", timestamp, requestId: `request-${i}`,
    message: { role: "assistant", model: "claude-sonnet-4-5", usage: {
      input_tokens: 15, cache_creation_input_tokens: 10, cache_read_input_tokens: 25, output_tokens: 50,
    } },
  })));
  const service = manager(host, { now });
  const input = {
    range: "custom", startIso: "2026-01-18T00:00:00-08:00", endIso: "2026-01-18T01:00:00-08:00",
    tzOffsetMinutes: 480, provider: "claude", model: "claude-sonnet-4-5", pageSize: 5, page: 1,
    projectKey: "cwd:/work/app", search: "work/app session_log",
  } satisfies UsageInput;
  const output = UsageOutputSchema.parse(await service.queryUsage(query(input)));
  assert.equal(output.buckets.length, 1);
  assert.equal(output.buckets[0].label, "2026-01-18 00:00");
  assert.equal(output.buckets[0].requests, 6);
  assert.equal(output.summary.requests, 6);
  assert.equal(output.summary.tokens.total, 600);
  assert.equal(output.byVendor[0].tokens.total, output.summary.tokens.total);
  assert.equal(output.byProject[0].requests, output.totalRequests);
  assert.equal(output.facets.byProvider.claude, 6);
  assert.equal(output.requests.length, 1);
  const today = await service.queryUsage(query({
    range: "today", timeZone: "Invalid/Zone", tzOffsetMinutes: 480, sessionKey: output.requests[0].sessionKey,
  }));
  assert.equal(today.rangeStartIso, "2026-01-18T08:00:00.000Z");
  assert.equal(today.totalRequests, 7);
});

it("uses historical IANA offsets for calendar dates, weeks and DST hours", async (t) => {
  const host = await makeHost("usage-dst");
  t.after(host.cleanup);
  const id = randomUUID();
  const dates = [
    "2026-03-08T07:30:00Z", "2026-03-08T08:30:00Z", "2026-03-09T07:30:00Z",
    "2026-11-01T07:30:00Z", "2026-11-01T08:30:00Z", "2026-11-01T09:30:00Z", "2026-11-02T08:30:00Z",
  ];
  await writeTranscript(host, "project", id, dates.map((timestamp, i) => ({
    type: "assistant", sessionId: id, timestamp, requestId: `request-${i}`,
    message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 5, output_tokens: 5 } },
  })));
  const service = manager(host, { now: () => Date.parse("2026-11-04T12:00:00Z") });
  const spring = {
    range: "custom", startIso: "2026-03-08T08:00:00Z", endIso: "2026-03-10T07:00:00Z",
    timeZone: "America/Los_Angeles", tzOffsetMinutes: 420,
  } satisfies UsageInput;
  const days = await service.queryUsage(query({ ...spring, granularity: "day" }));
  assert.deepEqual(days.buckets.map(({ label, requests, endIso }) => [label, requests, endIso]), [
    ["2026-03-08", 1, "2026-03-09T07:00:00.000Z"],
    ["2026-03-09", 1, "2026-03-10T07:00:00.000Z"],
  ]);
  const weeks = await service.queryUsage(query({ ...spring, granularity: "week" }));
  assert.deepEqual(weeks.buckets.map(({ label, requests }) => [label, requests]), [["2026-03-02", 1], ["2026-03-09", 1]]);
  const springHours = await service.queryUsage(query({ ...spring, granularity: "hour", endIso: "2026-03-09T07:00:00Z" }));
  assert.equal(springHours.buckets.length, 23);
  assert.ok(!springHours.buckets.some((bucket) => bucket.label.endsWith("02:00")));

  const fall = { ...spring, startIso: "2026-11-01T07:00:00Z", endIso: "2026-11-02T08:00:00Z" };
  const fallDays = await service.queryUsage(query({ ...fall, granularity: "day" }));
  assert.equal(fallDays.buckets.length, 1);
  assert.equal(fallDays.buckets[0].label, "2026-11-01");
  assert.equal(fallDays.buckets[0].requests, 3);
  const fallHours = await service.queryUsage(query({ ...fall, granularity: "hour" }));
  assert.equal(fallHours.buckets.length, 25);
  const repeated = fallHours.buckets.filter((bucket) => bucket.label.endsWith("01:00"));
  assert.deepEqual(repeated.map(({ key, requests }) => [key, requests]), [
    ["2026-11-01T08:00:00.000Z", 1], ["2026-11-01T09:00:00.000Z", 1],
  ]);
  const month = await service.queryUsage(query({ range: "month", timeZone: fall.timeZone }));
  assert.equal(month.rangeStartIso, "2026-11-01T07:00:00.000Z");
  assert.equal(month.totalRequests, 4);
});

it("ignores deleted Antigravity conversations lingering only in conversation_summaries.db", async (t) => {
  const host = await makeHost("antigravity-deleted-summaries");
  t.after(host.cleanup);
  const ghostId = randomUUID();
  const realId = randomUUID();
  const summaries = new DatabaseSync(join(host.antigravity, "conversation_summaries.db"));
  try {
    summaries.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, status TEXT, not_fully_idle INTEGER, project_id TEXT, agent_name TEXT)",
    );
    const ins = summaries.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, '', ?, ?, '', 'CASCADE_RUN_STATUS_IDLE', 0, '', '')",
    );
    ins.run(ghostId, "Deleted ghost session", 5, created);
    ins.run(realId, "Real session on disk", 2, created);
  } finally {
    summaries.close();
  }
  await writeFileDeep(
    join(host.antigravity, "brain", realId, ".system_generated", "logs", "transcript.jsonl"),
    jsonl([
      {
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        step_index: 1,
        created_at: created,
        model: "gemini-4-neon",
        content: "Hello",
        input_tokens: 100,
        cache_read_tokens: 50,
        output_tokens: 20,
      },
    ]),
  );
  const service = manager(host, { now });
  const listed = await service.list(listQuery({ provider: "antigravity", includeShells: true }));
  assert.deepEqual(
    listed.items.map((item) => item.sessionId),
    [realId],
  );
});

it("prices Claude, Codex (custom gateway) and Antigravity models using official reference rates", async (t) => {
  const host = await makeHost("official-pricing");
  t.after(host.cleanup);
  const claudeId = randomUUID();
  await writeTranscript(host, "project", claudeId, [
    {
      type: "assistant",
      sessionId: claudeId,
      requestId: "req-opus",
      timestamp: created,
      message: {
        role: "assistant",
        model: "claude-opus-5-5-20260601",
        usage: { input_tokens: 1_000, cache_creation_input_tokens: 500, cache_read_input_tokens: 2_000, output_tokens: 400 },
      },
    },
    {
      type: "assistant",
      sessionId: claudeId,
      requestId: "req-fable",
      timestamp: later,
      message: {
        role: "assistant",
        model: "claude-fable-5-2",
        usage: { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1_000 },
      },
    },
    {
      type: "assistant",
      sessionId: claudeId,
      requestId: "req-fable-5",
      timestamp: later,
      message: {
        role: "assistant",
        model: "claude-fable-5",
        usage: { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 1_000, output_tokens: 1_000 },
      },
    },
    {
      type: "assistant",
      sessionId: claudeId,
      requestId: "req-opus-5",
      timestamp: later,
      message: {
        role: "assistant",
        model: "claude-opus-5",
        usage: { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 1_000, output_tokens: 1_000 },
      },
    },
    {
      type: "assistant",
      sessionId: claudeId,
      requestId: "req-sonnet-5",
      timestamp: later,
      message: {
        role: "assistant",
        model: "claude-sonnet-5",
        usage: { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 1_000, output_tokens: 1_000 },
      },
    },
    {
      type: "assistant",
      sessionId: claudeId,
      requestId: "req-haiku-5-5-long",
      timestamp: later,
      message: {
        role: "assistant",
        model: "claude-haiku-5-5",
        usage: { input_tokens: 120_000, output_tokens: 1_000 },
      },
    },
  ]);

  const codexId = randomUUID();
  await writeFileDeep(
    join(host.codex, "sessions", "2026", "01", "18", `rollout-2026-01-18T19-30-00-${codexId}.jsonl`),
    jsonl([
      { type: "session_meta", timestamp: created, payload: { id: codexId, cwd: "/work/app", model_provider: "codex-config-guard" } },
      { type: "turn_context", timestamp: created, payload: { turn_id: "t1", model: "codex-config-guard/gpt-6.2-sol-xhigh" } },
      {
        type: "token_usage_record",
        timestamp: later,
        payload: {
          thread_id: codexId,
          turn_id: "t1",
          response_id: "r1",
          usage: { input_tokens: 2_000, cached_input_tokens: 1_000, output_tokens: 500, total_tokens: 2_500 },
        },
      },
      {
        type: "token_usage_record",
        timestamp: later,
        payload: {
          thread_id: codexId,
          turn_id: "t1",
          response_id: "r2-long",
          usage: { input_tokens: 300_000, cached_input_tokens: 0, output_tokens: 1_000, total_tokens: 301_000 },
        },
      },
      { type: "turn_context", timestamp: later, payload: { turn_id: "t2", model: "gpt-6-astra" } },
      {
        type: "token_usage_record",
        timestamp: later,
        payload: {
          thread_id: codexId,
          turn_id: "t2",
          response_id: "r3-astra6",
          usage: { input_tokens: 2_000, cached_input_tokens: 1_000, output_tokens: 1_000, total_tokens: 3_000 },
        },
      },
    ]),
  );

  const agyId = randomUUID();
  await writeFileDeep(
    join(host.antigravity, "brain", agyId, ".system_generated", "logs", "transcript.jsonl"),
    jsonl([
      {
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        step_index: 1,
        created_at: created,
        model: "gemini-4-neon-xhigh",
        content: "Plan",
        input_tokens: 5_000,
        cache_read_tokens: 10_000,
        output_tokens: 1_000,
      },
      {
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        step_index: 2,
        created_at: later,
        model: "gemini-4-carbon-high",
        content: "Long context",
        input_tokens: 50_000,
        cache_read_tokens: 200_000,
        output_tokens: 1_000,
      },
    ]),
  );

  const service = manager(host, { now });
  const usage = UsageOutputSchema.parse(await service.queryUsage(query()));
  assert.equal(usage.totalRequests, 11);
  assert.equal(usage.summary.pricedRequests, 11);
  assert.equal(usage.summary.pricingCoverage, "full");
  const haikuLongReq = usage.requests.find((r) => r.model === "claude-haiku-5-5");
  assert.ok(haikuLongReq);
  // Anthropic >100k Haiku 5.5 tier (5x): $0.50/1M input, $2.50/1M output
  assert.equal(haikuLongReq.costUsd, (120_000 * 0.5 + 1_000 * 2.5) / 1_000_000);
  const opusReq = usage.requests.find((r) => r.model === "claude-opus-5-5-20260601");
  assert.ok(opusReq);
  assert.equal(opusReq.costUsd, (1_000 * 4 + 400 * 20 + 500 * 5 + 2_000 * 0.2) / 1_000_000);
  const fableReq = usage.requests.find((r) => r.model === "claude-fable-5-2");
  assert.ok(fableReq);
  assert.equal(fableReq.costUsd, (1_000 * 8 + 1_000 * 40) / 1_000_000);
  const fable5Req = usage.requests.find((r) => r.model === "claude-fable-5");
  assert.ok(fable5Req);
  assert.equal(fable5Req.costUsd, (1_000 * 10 + 1_000 * 50 + 1_000 * 1) / 1_000_000);
  const opus5Req = usage.requests.find((r) => r.model === "claude-opus-5");
  assert.ok(opus5Req);
  assert.equal(opus5Req.costUsd, (1_000 * 5 + 1_000 * 25 + 1_000 * 0.5) / 1_000_000);
  const sonnet5Req = usage.requests.find((r) => r.model === "claude-sonnet-5");
  assert.ok(sonnet5Req);
  assert.equal(sonnet5Req.costUsd, (1_000 * 2 + 1_000 * 10 + 1_000 * 0.2) / 1_000_000);
  const solShortReq = usage.requests.find((r) => r.provider === "codex" && r.tokens.total === 2_500);
  assert.ok(solShortReq);
  // OpenAI Standard short-context schedule: $2/1M input, $10/1M output, $0.10/1M cached input
  assert.equal(solShortReq.costUsd, (1_000 * 2 + 500 * 10 + 1_000 * 0.1) / 1_000_000);
  const solLongReq = usage.requests.find((r) => r.provider === "codex" && r.tokens.total === 301_000);
  assert.ok(solLongReq);
  // OpenAI Standard >272k long-context schedule: 2x input/cache, 1.5x output -> $4/1M input, $15/1M output
  assert.equal(solLongReq.costUsd, (300_000 * 4 + 1_000 * 15) / 1_000_000);
  const astra6Req = usage.requests.find((r) => r.model === "gpt-6-astra");
  assert.ok(astra6Req);
  assert.equal(astra6Req.costUsd, (1_000 * 10 + 1_000 * 50 + 1_000 * 1) / 1_000_000);
  const neonReq = usage.requests.find((r) => r.model === "gemini-4-neon-xhigh");
  assert.ok(neonReq);
  // Google Global Standard schedule: $3/1M input, $15/1M output, $0.15/1M cache read
  assert.equal(neonReq.costUsd, (5_000 * 3 + 1_000 * 15 + 10_000 * 0.15) / 1_000_000);
  const carbonReq = usage.requests.find((r) => r.model === "gemini-4-carbon-high");
  assert.ok(carbonReq);
  // Google Dec 1, 2026 Standard schedule: $4/1M input, $20/1M output, $0.20/1M cache read (flat across 1M context)
  assert.equal(carbonReq.costUsd, (50_000 * 4 + 1_000 * 20 + 200_000 * 0.2) / 1_000_000);
});

it("computes realistic TTFT, speed and detailed context categories across Claude, Codex and Antigravity", async (t) => {
  const host = await makeHost("telemetry-ttft-speed-context");
  t.after(host.cleanup);

  // 1. Claude Code: api-request + requestRef + thinkingDurationMs + api-request-shape
  const claudeId = randomUUID();
  await writeTranscript(host, "project", claudeId, [
    {
      type: "api-request-shape",
      timestamp: "2026-01-18T19:30:00.000Z",
      shape: { system: [{ text: "S".repeat(800) }], tools: [{ name: "bash" }, { name: "mcp__paseo__list" }] },
    },
    { type: "user", sessionId: claudeId, timestamp: "2026-01-18T19:30:01.000Z", message: { role: "user", content: "U".repeat(400) } },
    { type: "api-request", id: "req-1", timestamp: "2026-01-18T19:30:01.000Z" },
    {
      type: "assistant",
      sessionId: claudeId,
      requestId: "claude-req-1",
      requestRef: "req-1",
      timestamp: "2026-01-18T19:30:06.000Z",
      thinkingDurationMs: 1_500,
      message: {
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "A".repeat(600) }],
        usage: { input_tokens: 2_000, cache_creation_input_tokens: 500, cache_read_input_tokens: 7_500, output_tokens: 250 },
      },
    },
  ]);

  // 2. Codex: task_started -> item_started(Reasoning) -> subagent event (ignored by main tracker) -> token_usage_record
  const codexId = randomUUID();
  const childThreadId = randomUUID();
  await writeFileDeep(
    join(host.codex, "sessions", "2026", "01", "18", `rollout-2026-01-18T19-30-00-${codexId}.jsonl`),
    jsonl([
      {
        type: "session_meta",
        timestamp: "2026-01-18T19:30:00.000Z",
        payload: { id: codexId, cwd: "/work/app", model_provider: "openai", base_instructions: { text: "B".repeat(1200) } },
      },
      {
        type: "response_item",
        timestamp: "2026-01-18T19:30:00.100Z",
        payload: { type: "additional_tools", tools: [{ name: "shell" }, { name: "mcp__github__search" }] },
      },
      { type: "event_msg", timestamp: "2026-01-18T19:30:01.000Z", payload: { type: "task_started", turn_id: "t1", model_context_window: 272_000 } },
      { type: "turn_context", timestamp: "2026-01-18T19:30:01.000Z", payload: { turn_id: "t1", model: "gpt-6.2-sol" } },
      { type: "response_item", timestamp: "2026-01-18T19:30:01.000Z", payload: { type: "message", role: "user", content: "Explain this" } },
      // Durable persisted rollout format carries started_at_ms on item_completed (item_started is dropped by rollout writer).
      {
        type: "event_msg",
        timestamp: "2026-01-18T19:30:04.500Z",
        payload: {
          type: "item_completed",
          started_at_ms: Date.parse("2026-01-18T19:30:02.200Z"),
          completed_at_ms: Date.parse("2026-01-18T19:30:04.500Z"),
          item: { type: "Reasoning" },
        },
      },
      // Subagent lifecycle & context-window events must NOT reset main-thread timing or parent context window.
      {
        type: "event_msg",
        timestamp: "2026-01-18T19:30:03.000Z",
        payload: { type: "task_started", thread_id: childThreadId, turn_id: "child-t1", root_turn_id: "t1", model_context_window: 128_000 },
      },
      {
        type: "event_msg",
        timestamp: "2026-01-18T19:30:03.500Z",
        payload: { type: "item_completed", thread_id: childThreadId, item: { type: "UserMessage" } },
      },
      { type: "response_item", timestamp: "2026-01-18T19:30:04.500Z", payload: { type: "reasoning", summary: ["Thinking carefully"] } },
      {
        type: "token_usage_record",
        timestamp: "2026-01-18T19:30:05.000Z",
        payload: {
          thread_id: codexId,
          turn_id: "t1",
          response_id: "resp-1",
          usage: { input_tokens: 10_000, cached_input_tokens: 6_000, output_tokens: 400, total_tokens: 10_400 },
        },
      },
    ]),
  );

  // 3. Antigravity: real gen_metadata with f4 usage + f11 (4.9s TTFT) + f12 (2ms flush) + f1/f2/f8 context breakdown
  const agyId = randomUUID();
  const agyDb = new DatabaseSync(join(host.antigravity, "conversations", `${agyId}.db`));
  try {
    agyDb.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)");
    agyDb.prepare("INSERT INTO steps VALUES (1, 15, ?)").run(Buffer.from(bytes(20, integer(3, 1))));
    const genBlob = Buffer.from(
      bytes(1, [
        ...bytes(1, [
          ...Buffer.from(
            "<identity>Core prompt</identity><user_rules>Rule A</user_rules><skills>Skill B</skills><subagents>Sub C</subagents><mcp_servers>Mcp D</mcp_servers>",
          ),
        ]),
        ...bytes(2, [...integer(2, 1), ...bytes(3, [...Buffer.from("Hello user")]), ...integer(4, 500)]),
        ...bytes(2, [...integer(2, 2), ...bytes(3, [...Buffer.from("Agent reply")]), ...integer(4, 1500)]),
        ...bytes(2, [...integer(2, 4), ...bytes(3, [...Buffer.from("tool result")]), ...integer(4, 3000)]),
        ...bytes(2, [...integer(2, 1), ...bytes(3, [...Buffer.from("<SYSTEM_MESSAGE>Notice</SYSTEM_MESSAGE>")]), ...integer(4, 250)]),
        ...bytes(4, [...integer(2, 2_484), ...integer(3, 108), ...integer(5, 197_000)]),
        ...bytes(8, [...bytes(1, [...Buffer.from("read_file")])]),
        ...bytes(8, [...bytes(1, [...Buffer.from("mcp_paseo_list")])]),
        ...bytes(11, [...integer(1, 4), ...integer(2, 900_000_000)]), // 4,900 ms TTFT
        ...bytes(12, [...integer(2, 2_000_000)]), // 2 ms flush
        ...bytes(19, [...Buffer.from("gemini-4-neon")]),
      ]),
    );
    agyDb.prepare("INSERT INTO gen_metadata VALUES (1, ?)").run(genBlob);
  } finally {
    agyDb.close();
  }
  await writeFileDeep(
    join(host.antigravity, "brain", agyId, ".system_generated", "logs", "transcript.jsonl"),
    jsonl([
      {
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        step_index: 1,
        created_at: created,
        model: "gemini-4-neon",
        content: "Done",
        input_tokens: 2_484,
        cache_read_tokens: 197_000,
        output_tokens: 108,
      },
    ]),
  );

  const service = manager(host, { now });
  const usage = UsageOutputSchema.parse(await service.queryUsage(query()));

  const claudeReq = usage.requests.find((r) => r.provider === "claude");
  assert.ok(claudeReq);
  assert.equal(claudeReq.ttftMs, 3_500); // 5,000ms to first frame finish - 1,500ms thinking stream
  assert.equal(claudeReq.speedTokPerSec, 50); // 250 tokens / 5.0s

  const codexReq = usage.requests.find((r) => r.provider === "codex");
  assert.ok(codexReq);
  assert.equal(codexReq.ttftMs, 1_200); // 19:30:02.200 - 19:30:01.000
  assert.equal(codexReq.speedTokPerSec, 100); // 400 tokens / 4.0s

  const agyReq = usage.requests.find((r) => r.provider === "antigravity");
  assert.ok(agyReq);
  assert.equal(agyReq.ttftMs, 4_900);
  assert.ok(agyReq.speedTokPerSec !== null && agyReq.speedTokPerSec < 50 && agyReq.speedTokPerSec > 10, `expected realistic speed, got ${agyReq.speedTokPerSec}`);

  // Verify detailed /context categories on all three providers
  for (const provider of ["claude", "codex", "antigravity"] as const) {
    const req = usage.requests.find((r) => r.provider === provider);
    assert.ok(req);
    const detail = DetailOutputSchema.parse(await service.detail(req.sessionKey));
    const cats = detail.telemetry?.context.categories ?? [];
    assert.ok(cats.length >= 3, `${provider} should expose detailed context categories`);
    assert.ok(cats.every((c) => c.tokens > 0 && c.percentOfWindow !== null && c.percentOfWindow >= 0));
  }
});

it("supports 14d range, live-end custom queries, and automatic granularity bucketing", async (t) => {
  const host = await makeHost("usage-14d-auto-granularity");
  t.after(host.cleanup);
  const id = randomUUID();
  const fixedNow = () => Date.parse("2026-06-15T12:00:00.000Z");
  const timestamps = [
    "2025-11-15T10:00:00.000Z",
    "2026-06-01T23:59:59.000Z",
    "2026-06-02T00:00:00.000Z",
    "2026-06-05T10:00:00.000Z",
    "2026-06-14T15:00:00.000Z",
    "2026-06-15T11:30:00.000Z",
  ];
  await writeTranscript(host, "project", id, timestamps.map((timestamp, i) => ({
    type: "assistant",
    sessionId: id,
    cwd: "/work/app",
    timestamp,
    requestId: `req-${i}`,
    message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 100, output_tokens: 20 } },
  })));

  const service = manager(host, { now: fixedNow });
  const utc = { timeZone: "UTC", tzOffsetMinutes: 0 };

  const today = UsageOutputSchema.parse(await service.queryUsage(query({ ...utc, range: "today" })));
  assert.equal(today.resolvedGranularity, "hour");
  assert.equal(today.totalRequests, 1);

  const last24h = UsageOutputSchema.parse(await service.queryUsage(query({ ...utc, range: "24h" })));
  assert.equal(last24h.resolvedGranularity, "hour");
  assert.equal(last24h.totalRequests, 2);

  const last7d = UsageOutputSchema.parse(await service.queryUsage(query({ ...utc, range: "7d" })));
  assert.equal(last7d.resolvedGranularity, "day");
  assert.equal(last7d.rangeStartIso, "2026-06-09T00:00:00.000Z");
  assert.equal(last7d.totalRequests, 2);

  const last14d = UsageOutputSchema.parse(await service.queryUsage(query({ ...utc, range: "14d" })));
  assert.equal(last14d.resolvedGranularity, "day");
  assert.equal(last14d.rangeStartIso, "2026-06-02T00:00:00.000Z");
  assert.equal(last14d.totalRequests, 4);
  assert.equal(last14d.buckets.length, 14);
  assert.equal(last14d.buckets[0].label, "2026-06-02");
  assert.equal(last14d.buckets[0].requests, 1);

  const last30d = UsageOutputSchema.parse(await service.queryUsage(query({ ...utc, range: "30d" })));
  assert.equal(last30d.resolvedGranularity, "day");
  assert.equal(last30d.totalRequests, 5);

  const thisMonth = UsageOutputSchema.parse(await service.queryUsage(query({ ...utc, range: "month" })));
  assert.equal(thisMonth.resolvedGranularity, "day");
  assert.equal(thisMonth.totalRequests, 5);

  // All-time spans > 90 days yet resolves to daily buckets to power the activity heatmap.
  const allTime = UsageOutputSchema.parse(await service.queryUsage(query({ ...utc, range: "all" })));
  assert.equal(allTime.resolvedGranularity, "day");
  assert.equal(allTime.totalRequests, 6);
  assert.equal(allTime.buckets.find((b) => b.label === "2025-11-15")?.requests, 1);
  assert.equal(allTime.buckets.find((b) => b.label === "2026-06-15")?.requests, 1);

  const custom24h = UsageOutputSchema.parse(await service.queryUsage(query({
    ...utc,
    range: "custom",
    startIso: "2026-06-14T12:00:00.000Z",
    endIso: "2026-06-15T12:00:00.000Z",
  })));
  assert.equal(custom24h.resolvedGranularity, "hour");
  assert.equal(custom24h.totalRequests, 2);

  const customOver24h = UsageOutputSchema.parse(await service.queryUsage(query({
    ...utc,
    range: "custom",
    startIso: "2026-06-14T11:59:59.000Z",
    endIso: "2026-06-15T12:00:00.000Z",
  })));
  assert.equal(customOver24h.resolvedGranularity, "day");
  assert.equal(customOver24h.totalRequests, 2);

  const followNowHourly = UsageOutputSchema.parse(await service.queryUsage(query({
    ...utc,
    range: "custom",
    startIso: "2026-06-14T12:00:00.000Z",
    endIso: null,
  })));
  assert.equal(followNowHourly.resolvedGranularity, "hour");
  assert.equal(followNowHourly.rangeEndIso, "2026-06-15T12:00:00.000Z");
  assert.equal(followNowHourly.totalRequests, 2);

  const followNowDaily = UsageOutputSchema.parse(await service.queryUsage(query({
    ...utc,
    range: "custom",
    startIso: "2026-06-05T00:00:00.000Z",
    endIso: null,
  })));
  assert.equal(followNowDaily.resolvedGranularity, "day");
  assert.equal(followNowDaily.totalRequests, 3);

  const followNowFuture = UsageOutputSchema.parse(await service.queryUsage(query({
    ...utc,
    range: "custom",
    startIso: "2026-06-16T00:00:00.000Z",
    endIso: null,
  })));
  assert.equal(followNowFuture.totalRequests, 0);
  assert.equal(followNowFuture.buckets.length, 0);

  assert.equal(UsageQueryInputSchema.safeParse({ range: "custom", startIso: null, endIso: null }).success, false);
  assert.equal(
    UsageQueryInputSchema.safeParse({
      range: "custom",
      startIso: "2026-06-15T12:00:00.000Z",
      endIso: "2026-06-15T12:00:00.000Z",
    }).success,
    false,
  );
});

it("handles explicit-time exclusive 24h boundaries and repeated fall-back DST hours", async (t) => {
  const host = await makeHost("usage-exclusive-24h-dst-fallback");
  t.after(host.cleanup);
  const id = randomUUID();
  const timestamps = [
    "2026-06-14T09:00:00.000Z",
    "2026-06-15T08:59:59.000Z",
    "2026-06-15T09:00:00.000Z",
    "2026-11-01T08:44:59.000Z",
    "2026-11-01T08:50:00.000Z",
    "2026-11-01T09:10:00.000Z",
    "2026-11-01T09:15:00.000Z",
  ];
  await writeTranscript(host, "project", id, timestamps.map((timestamp, i) => ({
    type: "assistant",
    sessionId: id,
    cwd: "/work/app",
    timestamp,
    requestId: `dst-req-${i}`,
    message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 50, output_tokens: 10 } },
  })));

  const service = manager(host, { now: () => Date.parse("2026-11-02T12:00:00.000Z") });

  // Exact 24h explicit-time range [09:00, next-day 09:00) stays hourly and excludes the upper boundary.
  const exact24h = UsageOutputSchema.parse(await service.queryUsage(query({
    range: "custom",
    startIso: "2026-06-14T09:00:00.000Z",
    endIso: "2026-06-15T09:00:00.000Z",
    timeZone: "UTC",
    tzOffsetMinutes: 0,
  })));
  assert.equal(exact24h.resolvedGranularity, "hour");
  assert.equal(exact24h.totalRequests, 2);
  assert.equal(exact24h.buckets.length, 24);
  assert.equal(exact24h.buckets[0].label, "2026-06-14 09:00");
  assert.equal(exact24h.buckets[23].label, "2026-06-15 08:00");

  // Fall-back repeated DST hour: 01:45 PDT (-07:00) -> 01:15 PST (-08:00) spans 30 minutes across two 01:00 buckets.
  const dstSpan = UsageOutputSchema.parse(await service.queryUsage(query({
    range: "custom",
    startIso: "2026-11-01T01:45:00.000-07:00",
    endIso: "2026-11-01T01:15:00.000-08:00",
    timeZone: "America/Los_Angeles",
    tzOffsetMinutes: 480,
  })));
  assert.equal(dstSpan.resolvedGranularity, "hour");
  assert.equal(dstSpan.totalRequests, 2);
  assert.deepEqual(
    dstSpan.buckets.map(({ key, label, requests }) => [key, label, requests]),
    [
      ["2026-11-01T08:00:00.000Z", "2026-11-01 01:00", 1],
      ["2026-11-01T09:00:00.000Z", "2026-11-01 01:00", 1],
    ],
  );
});

it("aggregates per-provider bucket costByProvider across priced and unpriced providers", async (t) => {
  const host = await makeHost("usage-cost-by-provider");
  t.after(host.cleanup);
  const claudeId = randomUUID();
  const codexId = randomUUID();
  await writeTranscript(host, "project", claudeId, [
    {
      type: "assistant",
      sessionId: claudeId,
      cwd: "/work/app",
      timestamp: created,
      requestId: "claude-priced",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 500 },
      },
    },
    {
      type: "assistant",
      sessionId: claudeId,
      cwd: "/work/app",
      timestamp: later,
      requestId: "claude-unpriced",
      message: {
        role: "assistant",
        model: "custom-unpriced-alias",
        usage: { input_tokens: 200, output_tokens: 100 },
      },
    },
  ]);
  const codexUsage = { input_tokens: 2_000, cached_input_tokens: 0, output_tokens: 400, total_tokens: 2_400 };
  await writeFileDeep(
    join(host.codex, "sessions", `rollout-2026-01-18T19-30-00-${codexId}.jsonl`),
    jsonl([
      { type: "session_meta", timestamp: created, payload: { id: codexId, cwd: "/work/app" } },
      { type: "turn_context", timestamp: created, payload: { turn_id: "turn-1", model: "gpt-5.2-codex" } },
      { type: "token_usage_record", timestamp: created, payload: { thread_id: codexId, turn_id: "turn-1", response_id: "r1", usage: codexUsage } },
    ]),
  );

  const service = manager(host, { now });
  const all = UsageOutputSchema.parse(await service.queryUsage(query({ range: "all", timeZone: "UTC", tzOffsetMinutes: 0 })));
  const claudeOnly = UsageOutputSchema.parse(await service.queryUsage(query({ range: "all", provider: "claude", timeZone: "UTC", tzOffsetMinutes: 0 })));
  const codexOnly = UsageOutputSchema.parse(await service.queryUsage(query({ range: "all", provider: "codex", timeZone: "UTC", tzOffsetMinutes: 0 })));

  assert.equal(all.totalRequests, 3);
  assert.equal(all.buckets.length, 1);
  const bucket = all.buckets[0];
  assert.equal(bucket.requests, 3);
  assert.equal(bucket.pricedRequests, 2);
  assert.equal(claudeOnly.summary.requests, 2);
  assert.equal(claudeOnly.summary.pricedRequests, 1);
  const unpricedRow = all.requests.find((row) => row.model === "custom-unpriced-alias");
  assert.ok(unpricedRow);
  assert.equal(unpricedRow.costUsd, null);
  assert.ok(claudeOnly.summary.costUsd !== null && claudeOnly.summary.costUsd > 0);
  assert.ok(codexOnly.summary.costUsd !== null && codexOnly.summary.costUsd > 0);
  assert.equal(bucket.costByProvider.claude, claudeOnly.summary.costUsd);
  assert.equal(bucket.costByProvider.codex, codexOnly.summary.costUsd);
  assert.equal(bucket.costByProvider.antigravity, 0);
  assert.ok(Math.abs(bucket.costByProvider.claude + bucket.costByProvider.codex - (bucket.costUsd ?? 0)) < 1e-12);
});

it("populates per-request cacheHitRate matching summarizeUsage and sorts request logs by cacheHit", async (t) => {
  const host = await makeHost("usage-cache-hit-sort");
  t.after(host.cleanup);
  const claudeId = randomUUID();
  const codexId = randomUUID();

  await writeTranscript(host, "project", claudeId, [
    {
      type: "assistant",
      sessionId: claudeId,
      cwd: "/work/app",
      timestamp: created,
      requestId: "hit-80",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 100, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, output_tokens: 50 },
      },
    },
    {
      type: "assistant",
      sessionId: claudeId,
      cwd: "/work/app",
      timestamp: later,
      requestId: "hit-unknown",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 300, output_tokens: 40 },
      },
    },
  ]);

  await writeFileDeep(
    join(host.codex, "sessions", `rollout-2026-01-18T19-31-00-${codexId}.jsonl`),
    jsonl([
      { type: "session_meta", timestamp: created, payload: { id: codexId, cwd: "/work/app" } },
      { type: "turn_context", timestamp: created, payload: { turn_id: "t1", model: "gpt-5.3-codex" } },
      {
        type: "token_usage_record",
        timestamp: "2026-01-18T19:31:00.000Z",
        payload: {
          thread_id: codexId,
          turn_id: "t1",
          response_id: "hit-50",
          usage: { input_tokens: 1_000, cached_input_tokens: 500, output_tokens: 100, total_tokens: 1_100 },
        },
      },
    ]),
  );

  const service = manager(host, { now });
  const desc = UsageOutputSchema.parse(await service.queryUsage(query({ sort: "cacheHit", direction: "desc" })));
  assert.equal(desc.requests.length, 3);
  assert.equal(desc.requests[0].cacheHitRate, 80);
  assert.equal(desc.requests[1].cacheHitRate, 50);
  assert.equal(desc.requests[2].cacheHitRate, null);
  for (const row of desc.requests) {
    assert.equal(row.cacheHitRate, computeCacheHitRate(row.tokens));
  }

  const asc = UsageOutputSchema.parse(await service.queryUsage(query({ sort: "cacheHit", direction: "asc" })));
  assert.equal(asc.requests[0].cacheHitRate, 50);
  assert.equal(asc.requests[1].cacheHitRate, 80);
  // Null cacheHitRate values stay at the end regardless of sort direction.
  assert.equal(asc.requests[2].cacheHitRate, null);
});
