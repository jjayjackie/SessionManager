import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { AgentTelemetryInputSchema, AgentTelemetryOutputSchema } from "../shared/usage-schema";
import { Scanner } from "./scanner";
import { buildTelemetry, TelemetryReader } from "./telemetry";
import { makeHost, manager, writeFileDeep, writeTranscript } from "./testkit";

const jsonl = (items: object[]) => `${items.map((item) => JSON.stringify(item)).join("\n")}\n`;

it("incrementally appends Claude transcripts identically to a byte-0 parse including trailing lines and compaction", async (t) => {
  const host = await makeHost("telemetry-inc-claude");
  t.after(host.cleanup);

  const sessionId = randomUUID();
  const txPath = join(host.claude, "projects", "work-app", `${sessionId}.jsonl`);
  const chunk1 = [
    {
      type: "api-request-shape",
      timestamp: "2026-02-01T10:00:00.000Z",
      shape: {
        system: [{ text: "You are an assistant. Follow CLAUDE.md instructions." }],
        tools: [{ name: "Bash", description: "Run shell commands" }, { name: "mcp__github__pr", description: "PR" }],
      },
    },
    {
      type: "user",
      uuid: "u-1",
      sessionId,
      cwd: "/work/app",
      timestamp: "2026-02-01T10:00:01.000Z",
      message: { role: "user", content: "Inspect failing build." },
    },
    {
      type: "api-request",
      id: "api-1",
      timestamp: "2026-02-01T10:00:01.200Z",
    },
    {
      type: "assistant",
      uuid: "a-1",
      sessionId,
      requestId: "req-1",
      requestRef: "api-1",
      timestamp: "2026-02-01T10:00:02.000Z",
      message: {
        id: "msg-1",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "echo hi" } }],
        usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 50, output_tokens: 30 },
      },
    },
  ];
  // Write chunk1 WITHOUT a trailing newline on the last line to exercise unterminated complete JSON handling!
  await writeFileDeep(txPath, chunk1.map((item) => JSON.stringify(item)).join("\n"));

  const scanner = new Scanner();
  const scan1 = await scanner.scan(host.roots);
  const target = [...scan1.sessions.values()].find((s) => s.sessionId === sessionId);
  assert.ok(target);

  const incReader = new TelemetryReader();
  const first = await incReader.readSession(target);
  assert.ok(first.data);
  assert.equal(first.data.requests.length, 1);
  assert.equal(incReader.getParseStats().fullParses, 1);
  assert.equal(incReader.getParseStats().incrementalAppends, 0);

  // Append newline + tool_result + second streaming frame for msg-1 + a partial truncated JSON tail!
  const chunk2 = [
    {
      type: "user",
      uuid: "u-2",
      sessionId,
      timestamp: "2026-02-01T10:00:04.500Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "hi" }] },
    },
    {
      type: "assistant",
      uuid: "a-2",
      sessionId,
      requestId: "req-1",
      requestRef: "api-1",
      timestamp: "2026-02-01T10:00:05.000Z",
      message: {
        id: "msg-1",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "Command succeeded." }],
        usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 50, output_tokens: 80 },
      },
    },
  ];
  await appendFile(txPath, `\n${jsonl(chunk2)}{"type":"system","subtype":"turn_dur`);

  const second = await incReader.readSession(target);
  assert.ok(second.data);
  assert.equal(incReader.getParseStats().fullParses, 1);
  assert.equal(incReader.getParseStats().incrementalAppends, 1);
  assert.equal(second.data.toolTimeMs, 2500);
  assert.equal(second.data.requests.length, 1);
  assert.equal(second.data.requests[0].tokens.output, 80);

  // Complete the previously partial line and append compact_boundary + next request!
  await appendFile(
    txPath,
    `ation","uuid":"td-1","durationMs":4000,"timestamp":"2026-02-01T10:00:05.500Z"}\n${jsonl([
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "cb-1",
        timestamp: "2026-02-01T10:00:06.000Z",
        compactMetadata: { preTokens: 550, postTokens: 120 },
      },
      {
        type: "user",
        uuid: "u-3",
        sessionId,
        timestamp: "2026-02-01T10:00:07.000Z",
        message: { role: "user", content: "Continue." },
      },
      {
        type: "assistant",
        uuid: "a-3",
        sessionId,
        requestId: "req-2",
        timestamp: "2026-02-01T10:00:09.000Z",
        message: {
          id: "msg-2",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "Done." }],
          usage: { input_tokens: 60, cache_read_input_tokens: 90, cache_creation_input_tokens: 0, output_tokens: 25 },
        },
      },
    ])}`,
  );

  const third = await incReader.readSession(target);
  assert.ok(third.data);
  assert.equal(incReader.getParseStats().fullParses, 1);
  assert.equal(incReader.getParseStats().incrementalAppends, 2);

  // Compare against a brand-new fresh byte-0 parse!
  const freshReader = new TelemetryReader();
  const fresh = await freshReader.readSession(target);
  assert.deepEqual(third.data, fresh.data);
  assert.equal(third.data.requests.length, 2);
  assert.equal(third.data.compactions.length, 1);
  assert.equal(third.data.turns, 1);
});

it("incrementally appends Codex transcripts identically to a byte-0 parse across compactions, quotas, and timing", async (t) => {
  const host = await makeHost("telemetry-inc-codex");
  t.after(host.cleanup);

  const sessionId = randomUUID();
  const rolloutPath = join(host.codex, "sessions", "2026", "02", "01", `rollout-2026-02-01T10-00-00-${sessionId}.jsonl`);
  await writeFileDeep(
    rolloutPath,
    jsonl([
      { type: "session_meta", timestamp: "2026-02-01T10:00:00.000Z", payload: { id: sessionId, cwd: "/work/app", model_provider: "openai", base_instructions: "Follow rules." } },
      { type: "event_msg", timestamp: "2026-02-01T10:00:01.000Z", payload: { type: "task_started", turn_id: "turn-1", model_context_window: 200000 } },
      { type: "event_msg", timestamp: "2026-02-01T10:00:01.100Z", payload: { type: "turn_context", turn_id: "turn-1", model: "gpt-5.3-codex" } },
      { type: "response_item", timestamp: "2026-02-01T10:00:02.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix parser." }] } },
      {
        type: "event_msg",
        timestamp: "2026-02-01T10:00:03.500Z",
        payload: {
          type: "token_usage_record",
          turn_id: "turn-1",
          response_id: "resp-1",
          usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 150, total_tokens: 1150 },
        },
      },
      {
        type: "event_msg",
        timestamp: "2026-02-01T10:00:03.600Z",
        payload: {
          type: "token_count",
          turn_id: "turn-1",
          rate_limits: { limit_name: "codex", primary: { used_percent: 12, window_minutes: 300, resets_at: "2026-02-01T15:00:00Z" } },
          info: {
            model_context_window: 200000,
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 150, total_tokens: 1150 },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 150, total_tokens: 1150 },
          },
        },
      },
    ]),
  );

  const scan = await new Scanner().scan(host.roots);
  const target = [...scan.sessions.values()].find((s) => s.sessionId === sessionId);
  assert.ok(target);

  const incReader = new TelemetryReader();
  const snap1 = await incReader.readSession(target);
  assert.ok(snap1.data);
  assert.equal(snap1.data.requests.length, 1);
  assert.equal(incReader.getParseStats().fullParses, 1);

  // Append command execution, compaction pair, second turn, and updated quota!
  await appendFile(
    rolloutPath,
    jsonl([
      {
        type: "event_msg",
        timestamp: "2026-02-01T10:00:05.000Z",
        payload: {
          type: "item_completed",
          started_at_ms: 10_000,
          completed_at_ms: 11_750,
          item: { type: "CommandExecution", status: "completed" },
        },
      },
      {
        type: "event_msg",
        timestamp: "2026-02-01T10:00:06.000Z",
        payload: { type: "task_complete", turn_id: "turn-1", duration_ms: 5000, time_to_first_token_ms: 900 },
      },
      {
        type: "event_msg",
        timestamp: "2026-02-01T10:00:07.000Z",
        payload: { type: "compacted", window_id: "w-1", pre_tokens: 1000, post_tokens: 300, retained_context: { summary: "Compacted summary." } },
      },
      {
        type: "event_msg",
        timestamp: "2026-02-01T10:00:08.000Z",
        payload: { type: "task_started", turn_id: "turn-2", model_context_window: 200000 },
      },
      {
        type: "event_msg",
        timestamp: "2026-02-01T10:00:10.000Z",
        payload: {
          type: "token_usage_record",
          turn_id: "turn-2",
          response_id: "resp-2",
          usage: { input_tokens: 450, cached_input_tokens: 200, output_tokens: 90, total_tokens: 540 },
        },
      },
      {
        type: "event_msg",
        timestamp: "2026-02-01T10:00:11.000Z",
        payload: { type: "task_complete", turn_id: "turn-2", duration_ms: 3000 },
      },
    ]),
  );

  const snap2 = await incReader.readSession(target);
  assert.ok(snap2.data);
  assert.equal(incReader.getParseStats().fullParses, 1);
  assert.equal(incReader.getParseStats().incrementalAppends, 1);

  const freshReader = new TelemetryReader();
  const fresh = await freshReader.readSession(target);
  assert.deepEqual(snap2.data, fresh.data);
  assert.equal(snap2.data.requests.length, 2);
  assert.equal(snap2.data.compactions.length, 1);
  assert.equal(snap2.data.toolTimeMs, 1750);
  assert.equal(snap2.data.turns, 2);
});

it("falls back cleanly to byte-0 parse on truncation, same-size rewrite, and checkpoint mismatch, and bounds incremental LRU", async (t) => {
  const host = await makeHost("telemetry-inc-fallback-lru");
  t.after(host.cleanup);

  const makeRow = (sessionId: string, reqId: string, input: number, pad = "") => ({
    type: "assistant",
    sessionId,
    requestId: reqId,
    timestamp: "2026-02-01T10:00:00.000Z",
    message: {
      id: `msg-${reqId}`,
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [{ type: "text", text: `reply-${pad}` }],
      usage: { input_tokens: input, output_tokens: 10 },
    },
  });

  const s1 = randomUUID();
  const s2 = randomUUID();
  const s3 = randomUUID();
  const p1 = await writeTranscript(host, "proj", s1, [makeRow(s1, "r1", 100, "AAAA"), makeRow(s1, "r2", 200, "BBBB")]);
  await writeTranscript(host, "proj", s2, [makeRow(s2, "r1", 10, "X")]);
  await writeTranscript(host, "proj", s3, [makeRow(s3, "r1", 20, "Y")]);

  const scan = await new Scanner().scan(host.roots);
  const t1 = [...scan.sessions.values()].find((s) => s.sessionId === s1);
  const t2 = [...scan.sessions.values()].find((s) => s.sessionId === s2);
  const t3 = [...scan.sessions.values()].find((s) => s.sessionId === s3);
  assert.ok(t1 && t2 && t3);

  const reader = new TelemetryReader({ maxIncrementalFiles: 2 });
  const rInitial = await reader.readSession(t1);
  assert.equal(rInitial.data?.requests.length, 2);
  assert.equal(reader.getParseStats().fullParses, 1);

  // 1. Same-size rewrite with bumped mtime triggers byte-0 fallback!
  const rewrittenSameSize = jsonl([makeRow(s1, "r1", 100, "CCCC"), makeRow(s1, "r2", 350, "DDDD")]);
  assert.equal(Buffer.byteLength(rewrittenSameSize, "utf8"), t1.transcript.size);
  await writeFile(p1, rewrittenSameSize);
  const m1 = new Date(Date.now() + 2_000);
  await utimes(p1, m1, m1);
  const rSameSize = await reader.readSession(t1);
  assert.equal(reader.getParseStats().fullParses, 2);
  assert.equal(rSameSize.data?.context.request?.tokens.input, 350);

  // 2. Head-modified LONGER rewrite triggers checkpoint mismatch -> byte-0 fallback!
  const rewrittenLonger = jsonl([
    makeRow(s1, "r1", 100, "EEEE-LONGER-PREFIX"),
    makeRow(s1, "r2", 400, "FFFF"),
    makeRow(s1, "r3", 500, "GGGG"),
  ]);
  await writeFile(p1, rewrittenLonger);
  const m2 = new Date(Date.now() + 4_000);
  await utimes(p1, m2, m2);
  const rHeadMismatch = await reader.readSession(t1);
  assert.equal(reader.getParseStats().fullParses, 3);
  assert.equal(rHeadMismatch.data?.requests.length, 3);
  assert.equal(rHeadMismatch.data?.context.request?.tokens.input, 500);

  // 3. Truncation triggers byte-0 fallback!
  await writeFile(p1, jsonl([makeRow(s1, "r1", 77, "Z")]));
  const m3 = new Date(Date.now() + 6_000);
  await utimes(p1, m3, m3);
  const rTruncated = await reader.readSession(t1);
  assert.equal(reader.getParseStats().fullParses, 4);
  assert.equal(rTruncated.data?.requests.length, 1);
  assert.equal(rTruncated.data?.context.request?.tokens.input, 77);

  // 4. Bounded LRU cap (maxIncrementalFiles: 2) evicts oldest entry cleanly.
  await reader.readSession(t2);
  await reader.readSession(t3);
  assert.equal(reader.getParseStats().incrementalEntries, 2);
});

it("shares Claude process-liveness checks across concurrent and recent agentTelemetry polls within 8s TTL", async (t) => {
  const host = await makeHost("telemetry-shared-claude-live");
  t.after(host.cleanup);

  const sessionA = randomUUID();
  const sessionB = randomUUID();
  const oldTime = "2026-02-01T10:00:00.000Z";
  const pathA = await writeTranscript(host, "-work-app", sessionA, [
    {
      type: "assistant",
      sessionId: sessionA,
      requestId: "req-a",
      timestamp: oldTime,
      message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 100, output_tokens: 10 } },
    },
  ]);
  const pathB = await writeTranscript(host, "-work-app", sessionB, [
    {
      type: "assistant",
      sessionId: sessionB,
      requestId: "req-b",
      timestamp: oldTime,
      message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 200, output_tokens: 20 } },
    },
  ]);
  const oldDate = new Date(oldTime);
  await utimes(pathA, oldDate, oldDate);
  await utimes(pathB, oldDate, oldDate);
  await writeFileDeep(join(host.claude, "sessions", "4242.json"), JSON.stringify({ sessionId: sessionA }));

  let nowMs = Date.parse("2026-02-01T12:00:00.000Z");
  let isAlive = true;
  let aliveCalls = 0;
  const service = manager(host, {
    now: () => nowMs,
    recentMs: 90_000,
    alive: (pid) => {
      aliveCalls += 1;
      return isAlive && pid === 4242;
    },
  });

  // Concurrent telemetry polls for TWO different Claude sessions under the same root share ONE liveness scan!
  const [resA, resB] = await Promise.all([
    service.agentTelemetry(AgentTelemetryInputSchema.parse({ provider: "claude", sessionId: sessionA, cwd: "/work/app" })),
    service.agentTelemetry(AgentTelemetryInputSchema.parse({ provider: "claude", sessionId: sessionB, cwd: "/work/app" })),
  ]);
  assert.equal(AgentTelemetryOutputSchema.parse(resA).state, "running");
  assert.equal(AgentTelemetryOutputSchema.parse(resB).state, "idle");
  assert.equal(aliveCalls, 1);

  // Subsequent poll 4 seconds later stays inside 8s TTL -> still 1 liveness scan!
  nowMs += 4_000;
  const cachedRes = await service.agentTelemetry(
    AgentTelemetryInputSchema.parse({ provider: "claude", sessionId: sessionA, cwd: "/work/app" }),
  );
  assert.equal(cachedRes.state, "running");
  assert.equal(aliveCalls, 1);

  // Advance past 8s TTL and mark process exited -> refreshes liveness and transitions to idle!
  nowMs += 5_000;
  isAlive = false;
  const refreshedRes = await service.agentTelemetry(
    AgentTelemetryInputSchema.parse({ provider: "claude", sessionId: sessionA, cwd: "/work/app" }),
  );
  assert.equal(refreshedRes.state, "idle");
  assert.equal(aliveCalls, 2);
});

it("enforces bounded LRU/byte caps on TelemetryReader.files and incrementally updates multi-turn Codex aggregates identically to byte-0 parse", async (t) => {
  const host = await makeHost("telemetry-r3-files-lru-codex");
  t.after(host.cleanup);

  // 1. Bounded LRU cap on TelemetryReader.files (maxCachedFiles: 2) across 3 distinct sessions.
  const c1 = randomUUID();
  const c2 = randomUUID();
  const c3 = randomUUID();
  const mk = (sid: string, input: number) => ({
    type: "assistant",
    sessionId: sid,
    requestId: `req-${input}`,
    timestamp: "2026-02-01T10:00:00.000Z",
    message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: input, output_tokens: 10 } },
  });
  await writeTranscript(host, "proj", c1, [mk(c1, 100)]);
  await writeTranscript(host, "proj", c2, [mk(c2, 200)]);
  await writeTranscript(host, "proj", c3, [mk(c3, 300)]);
  const scan1 = await new Scanner().scan(host.roots);
  const s1 = [...scan1.sessions.values()].find((s) => s.sessionId === c1);
  const s2 = [...scan1.sessions.values()].find((s) => s.sessionId === c2);
  const s3 = [...scan1.sessions.values()].find((s) => s.sessionId === c3);
  assert.ok(s1 && s2 && s3);

  const boundedReader = new TelemetryReader({ maxIncrementalFiles: 2, maxCachedFiles: 2 });
  await boundedReader.readSession(s1);
  await boundedReader.readSession(s2);
  await boundedReader.readSession(s3);
  const stats = boundedReader.getParseStats();
  assert.equal(stats.cachedFileEntries, 2);
  assert.equal(stats.incrementalEntries, 2);
  assert.ok(stats.cachedFileBytes > 0);

  // 2. Multi-append incremental Codex aggregation parity across 4 sequential appends (token_usage_record, window update, task_complete TTFT, compaction).
  const codexId = randomUUID();
  const rolloutPath = join(host.codex, "sessions", "2026", "02", "01", `rollout-2026-02-01T11-00-00-${codexId}.jsonl`);
  await writeFileDeep(
    rolloutPath,
    jsonl([
      { type: "session_meta", timestamp: "2026-02-01T11:00:00.000Z", payload: { id: codexId, cwd: "/work/app", model_provider: "openai" } },
      { type: "event_msg", timestamp: "2026-02-01T11:00:01.000Z", payload: { type: "task_started", turn_id: "t-1", model_context_window: 200000 } },
      { type: "event_msg", timestamp: "2026-02-01T11:00:01.100Z", payload: { type: "turn_context", turn_id: "t-1", model: "gpt-5.3-codex" } },
      {
        type: "event_msg",
        timestamp: "2026-02-01T11:00:02.500Z",
        payload: { type: "token_usage_record", turn_id: "t-1", response_id: "r-1", usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 50, total_tokens: 550 } },
      },
    ]),
  );

  const scanCodex = await new Scanner().scan(host.roots);
  const codexTarget = [...scanCodex.sessions.values()].find((s) => s.sessionId === codexId);
  assert.ok(codexTarget);

  const incCodex = new TelemetryReader();
  const step0 = await incCodex.readSession(codexTarget);
  assert.equal(step0.data?.requests.length, 1);

  const appendBatches: object[][] = [
    // Batch 1: token_count updates candidate window + task_complete aligns TTFT on turn 1!
    [
      {
        type: "event_msg",
        timestamp: "2026-02-01T11:00:02.600Z",
        payload: {
          type: "token_count",
          turn_id: "t-1",
          info: {
            model_context_window: 256000,
            total_token_usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 50, total_tokens: 550 },
            last_token_usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 50, total_tokens: 550 },
          },
        },
      },
      { type: "event_msg", timestamp: "2026-02-01T11:00:03.000Z", payload: { type: "task_complete", turn_id: "t-1", duration_ms: 2000, time_to_first_token_ms: 400 } },
    ],
    // Batch 2: turn 2 with usage + completion!
    [
      { type: "event_msg", timestamp: "2026-02-01T11:00:04.000Z", payload: { type: "task_started", turn_id: "t-2" } },
      {
        type: "event_msg",
        timestamp: "2026-02-01T11:00:05.500Z",
        payload: { type: "token_usage_record", turn_id: "t-2", response_id: "r-2", usage: { input_tokens: 800, cached_input_tokens: 500, output_tokens: 80, total_tokens: 880 } },
      },
      { type: "event_msg", timestamp: "2026-02-01T11:00:06.000Z", payload: { type: "task_complete", turn_id: "t-2", duration_ms: 2000, time_to_first_token_ms: 350 } },
    ],
    // Batch 3: compaction!
    [
      { type: "event_msg", timestamp: "2026-02-01T11:00:07.000Z", payload: { type: "compacted", window_id: "win-1", pre_tokens: 800, post_tokens: 220, retained_context: { summary: "Compact." } } },
    ],
    // Batch 4: post-compaction turn 3!
    [
      { type: "event_msg", timestamp: "2026-02-01T11:00:08.000Z", payload: { type: "task_started", turn_id: "t-3", model_context_window: 256000 } },
      {
        type: "event_msg",
        timestamp: "2026-02-01T11:00:09.200Z",
        payload: { type: "token_usage_record", turn_id: "t-3", response_id: "r-3", usage: { input_tokens: 320, cached_input_tokens: 100, output_tokens: 45, total_tokens: 365 } },
      },
      { type: "event_msg", timestamp: "2026-02-01T11:00:09.500Z", payload: { type: "task_complete", turn_id: "t-3", duration_ms: 1500 } },
    ],
  ];

  for (let b = 0; b < appendBatches.length; b += 1) {
    await appendFile(rolloutPath, jsonl(appendBatches[b]));
    const incOut = await incCodex.readSession(codexTarget);
    const freshOut = await new TelemetryReader().readSession(codexTarget);
    assert.deepEqual(incOut.data, freshOut.data);
  }
  const codexStats = incCodex.getParseStats();
  assert.equal(codexStats.fullParses, 1);
  assert.equal(codexStats.incrementalAppends, 4);
  assert.equal(codexStats.accumulatorRebuilds, 0);
});

it("detects mid-file edits + mtime-restored ctimeMs rewrites via adaptive prefix checks, avoids Codex task_started->turn_context rebuilds, and clamps untrusted strings/usage", async (t) => {
  const host = await makeHost("telemetry-r4-verify-codex-clamp");
  t.after(host.cleanup);

  // 1. Mid-file same-length edit at ~10 KiB (outside head 4 KiB, midpoint, and tail!) + EOF append
  //    MUST be detected by exact streaming SHA-256 prefix verification (<= 8 MiB)!
  const midId = randomUUID();
  const midRows = Array.from({ length: 30 }, (_, i) => ({
    type: "assistant",
    sessionId: midId,
    requestId: `req-${String(i).padStart(2, "0")}`,
    timestamp: `2026-02-01T10:00:${String(i).padStart(2, "0")}.000Z`,
    message: {
      id: `msg-${String(i).padStart(2, "0")}`,
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [{ type: "text", text: `row-${String(i).padStart(2, "0")}-${"P".repeat(900)}` }],
      usage: { input_tokens: 100 + i, output_tokens: 10 },
    },
  }));
  const midPath = await writeTranscript(host, "proj", midId, midRows);
  const scanMid = await new Scanner().scan(host.roots);
  const midSession = [...scanMid.sessions.values()].find((s) => s.sessionId === midId);
  assert.ok(midSession);

  const exactReader = new TelemetryReader();
  const initialMid = await exactReader.readSession(midSession);
  assert.equal(initialMid.data?.requests.length, 30);
  assert.equal(exactReader.getParseStats().fullParses, 1);

  // Edit row 8 (~9 KiB into a ~33 KiB file, leaving head 4 KiB, midpoint ~16.5 KiB, and tail untouched!) + append row 30.
  const editedRows = midRows.map((row, idx) =>
    idx === 8
      ? { ...row, message: { ...row.message, usage: { input_tokens: 999, output_tokens: 10 } } }
      : row,
  );
  const appendedRow = {
    type: "assistant",
    sessionId: midId,
    requestId: "req-30",
    timestamp: "2026-02-01T10:00:30.000Z",
    message: {
      id: "msg-30",
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [{ type: "text", text: "appended" }],
      usage: { input_tokens: 130, output_tokens: 10 },
    },
  };
  await writeFile(midPath, jsonl([...editedRows, appendedRow]));
  const bump1 = new Date(Date.now() + 2_000);
  await utimes(midPath, bump1, bump1);

  const afterMidEdit = await exactReader.readSession(midSession);
  const freshMid = await new TelemetryReader().readSession(midSession);
  assert.equal(exactReader.getParseStats().fullParses, 2);
  assert.deepEqual(afterMidEdit.data, freshMid.data);
  assert.equal(afterMidEdit.data?.requests[8].tokens.input, 999);

  // 2. Same-size mtime-restored rewrite (only ctimeMs changes!) invalidates TelemetryReader cache!
  const beforeStat = await stat(midPath);
  const origRaw = jsonl([...editedRows, appendedRow]);
  const sameSizeMutated = origRaw.replace("\"input_tokens\":130", "\"input_tokens\":888");
  assert.equal(Buffer.byteLength(sameSizeMutated, "utf8"), Buffer.byteLength(origRaw, "utf8"));
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  await writeFile(midPath, sameSizeMutated);
  await utimes(midPath, beforeStat.atime, beforeStat.mtime);
  const afterStat = await stat(midPath);
  assert.equal(afterStat.size, beforeStat.size);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.notEqual(afterStat.ctimeMs, beforeStat.ctimeMs);

  const afterCtimeRewrite = await exactReader.readSession(midSession);
  assert.equal(exactReader.getParseStats().fullParses, 3);
  assert.equal(afterCtimeRewrite.data?.context.request?.tokens.input, 888);

  // 3. Adaptive 6-point checkpoints (> exactPrefixVerifyMaxBytes) perform O(1) incremental appends cleanly.
  const adaptReader = new TelemetryReader({ exactPrefixVerifyMaxBytes: 1024 });
  await adaptReader.readSession(midSession);
  assert.equal(adaptReader.getParseStats().fullParses, 1);
  await appendFile(
    midPath,
    jsonl([
      {
        type: "assistant",
        sessionId: midId,
        requestId: "req-31",
        timestamp: "2026-02-01T10:00:31.000Z",
        message: { id: "msg-31", role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 131, output_tokens: 10 } },
      },
    ]),
  );
  const adaptAppend = await adaptReader.readSession(midSession);
  assert.equal(adaptReader.getParseStats().fullParses, 1);
  assert.equal(adaptReader.getParseStats().incrementalAppends, 1);
  assert.equal(adaptAppend.data?.requests.length, 32);

  // 4. R4-Perf #3: Codex `task_started -> turn_context` across SEPARATE polls triggers ZERO full rebuilds
  //    AND `buildTelemetry` chronological fast path matches forced-sorted output identically!
  const codexId = randomUUID();
  const rolloutPath = join(host.codex, "sessions", "2026", "02", "01", `rollout-2026-02-01T12-00-00-${codexId}.jsonl`);
  await writeFileDeep(
    rolloutPath,
    jsonl([
      { type: "session_meta", timestamp: "2026-02-01T12:00:00.000Z", payload: { id: codexId, cwd: "/work/app", model_provider: "openai" } },
      { type: "event_msg", timestamp: "2026-02-01T12:00:01.000Z", payload: { type: "task_started", turn_id: "t-split-1", model_context_window: 200000 } },
    ]),
  );
  const scanCodex = await new Scanner().scan(host.roots);
  const codexSession = [...scanCodex.sessions.values()].find((s) => s.sessionId === codexId);
  assert.ok(codexSession);

  const codexReader = new TelemetryReader();
  await codexReader.readSession(codexSession);

  // Poll 2: `turn_context` arrives in a SEPARATE poll after `task_started`, followed by usage + `task_complete`, then turn 2!
  await appendFile(
    rolloutPath,
    jsonl([
      { type: "event_msg", timestamp: "2026-02-01T12:00:01.100Z", payload: { type: "turn_context", turn_id: "t-split-1", model: "gpt-5.3-codex" } },
      {
        type: "event_msg",
        timestamp: "2026-02-01T12:00:02.500Z",
        payload: {
          type: "token_usage_record",
          turn_id: "t-split-1",
          response_id: "resp-split-1",
          usage: { input_tokens: 400, cached_input_tokens: 200, output_tokens: 40, total_tokens: 440, extra_blob: "X".repeat(100_000) },
        },
      },
      { type: "event_msg", timestamp: "2026-02-01T12:00:03.000Z", payload: { type: "task_complete", turn_id: "t-split-1", duration_ms: 2000, time_to_first_token_ms: 300 } },
      { type: "event_msg", timestamp: "2026-02-01T12:00:04.000Z", payload: { type: "task_started", turn_id: "t-split-2", model_context_window: 200000 } },
    ]),
  );
  await codexReader.readSession(codexSession);

  // Poll 3: `turn_context` for turn 2 arrives in another separate poll + huge untrusted IDs/model!
  const sharedLongPrefix = "L".repeat(1_500);
  await appendFile(
    rolloutPath,
    jsonl([
      { type: "event_msg", timestamp: "2026-02-01T12:00:04.100Z", payload: { type: "turn_context", turn_id: "t-split-2", model: `gpt-5.3-codex-${"M".repeat(2_000)}` } },
      {
        type: "event_msg",
        timestamp: "2026-02-01T12:00:05.500Z",
        payload: {
          type: "token_usage_record",
          turn_id: "t-split-2",
          response_id: `${sharedLongPrefix}-A`,
          usage: { input_tokens: 500, cached_input_tokens: 250, output_tokens: 50, total_tokens: 550, extra_blob: "Y".repeat(100_000) },
        },
      },
      {
        type: "event_msg",
        timestamp: "2026-02-01T12:00:06.500Z",
        payload: {
          type: "token_usage_record",
          turn_id: "t-split-2",
          response_id: `${sharedLongPrefix}-B`,
          usage: { input_tokens: 600, cached_input_tokens: 300, output_tokens: 60, total_tokens: 660 },
        },
      },
      { type: "event_msg", timestamp: "2026-02-01T12:00:07.000Z", payload: { type: "task_complete", turn_id: "t-split-2", duration_ms: 3000 } },
    ]),
  );
  const finalCodex = await codexReader.readSession(codexSession);
  const freshCodex = await new TelemetryReader().readSession(codexSession);
  assert.ok(finalCodex.data && freshCodex.data);
  assert.deepEqual(finalCodex.data, freshCodex.data);

  const codexStatsFinal = codexReader.getParseStats();
  assert.equal(codexStatsFinal.fullParses, 1);
  assert.equal(codexStatsFinal.incrementalAppends, 2);
  assert.equal(codexStatsFinal.accumulatorRebuilds, 0);
  // Stripped 200 KiB (400 KiB UTF-16) of extra usage blobs -> retained accumulator + finalizedBytes stays tiny (< 40 KiB)!
  assert.ok(codexStatsFinal.incrementalBytes < 40_000, `Expected stripped usage blobs, got ${codexStatsFinal.incrementalBytes}B`);

  // Oversized response_ids with identical 1,500-char prefix stayed distinct AND clamped <= 256 chars!
  assert.equal(finalCodex.data.requests.length, 3);
  for (const row of finalCodex.data.requests) {
    assert.ok(row.id.length <= 256);
    assert.ok((row.model?.length ?? 0) <= 256);
  }
  assert.equal(finalCodex.data.timelineChronological, true);
  assert.equal(finalCodex.data.timingsChronological, true);

  // Chronological fast path in buildTelemetry produces byte-identical output to forced sorting!
  const nowTs = Date.parse("2026-02-01T12:05:00.000Z");
  const fastBuilt = buildTelemetry(finalCodex.data, "codex", "idle", nowTs);
  const sortedBuilt = buildTelemetry(
    { ...finalCodex.data, timelineChronological: false, timingsChronological: false },
    "codex",
    "idle",
    nowTs,
  );
  assert.deepEqual(fastBuilt, sortedBuilt);
});

it("measures telemetry cache admission bytes AFTER finalize() and skips oversized single JSONL lines in O(1) memory", async (t) => {
  const host = await makeHost("telemetry-r5-postfinalize-maxline");
  t.after(host.cleanup);

  // 1. R5-Perf #2: Post-finalization byte accounting prevents oversized entries from bypassing maxSingleIncrementalBytes.
  const budId = randomUUID();
  const budRows = Array.from({ length: 12 }, (_, i) => ({
    type: "assistant",
    sessionId: budId,
    requestId: `req-budget-${i}`,
    timestamp: `2026-02-01T13:00:${String(i).padStart(2, "0")}.000Z`,
    message: {
      id: `msg-budget-${i}`,
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [{ type: "text", text: `reply-${i}` }],
      usage: { input_tokens: 100 + i, output_tokens: 20 },
    },
  }));
  await writeTranscript(host, "proj", budId, budRows);
  const scanBud = await new Scanner().scan(host.roots);
  const budSession = [...scanBud.sessions.values()].find((s) => s.sessionId === budId);
  assert.ok(budSession);

  // Measure actual post-finalize bytes with a generous reader first.
  const generousReader = new TelemetryReader();
  const genOut = await generousReader.readSession(budSession);
  assert.equal(genOut.data?.requests.length, 12);
  const genStats = generousReader.getParseStats();
  assert.equal(genStats.incrementalEntries, 1);
  assert.equal(genStats.cachedFileEntries, 1);
  // Post-finalize incrementalBytes sums accumulator + finalized ParsedTelemetry, so it is strictly > cachedFileBytes.
  assert.ok(
    genStats.incrementalBytes > genStats.cachedFileBytes,
    `Expected post-finalize incrementalBytes (${genStats.incrementalBytes}) > cachedFileBytes (${genStats.cachedFileBytes})`,
  );

  // Choose a tight cap strictly BELOW post-finalize incrementalBytes (but above pre-finalize raw-only bytes):
  // entry MUST be rejected from incremental cache and NEVER bypass the single-entry budget!
  const tightCap = Math.max(1024, genStats.incrementalBytes - 512);
  const tightReader = new TelemetryReader({
    maxSingleIncrementalBytes: tightCap,
    maxIncrementalBytes: tightCap * 2,
  });
  const tightOut = await tightReader.readSession(budSession);
  assert.equal(tightOut.data?.requests.length, 12);
  assert.equal(tightReader.getParseStats().incrementalEntries, 0);
  assert.equal(tightReader.getParseStats().incrementalBytes, 0);

  // 2. R5-Perf #3: Oversized JSONL lines (> maxLineBytes) stream zero-copy for hashing & newline detection,
  //    skip JSON.parse without buffering, and keep incremental appends + parity intact for surrounding lines!
  const bigLineId = randomUUID();
  const bigLinePath = await writeTranscript(host, "proj", bigLineId, [
    {
      type: "assistant",
      sessionId: bigLineId,
      requestId: "before-giant",
      timestamp: "2026-02-01T14:00:00.000Z",
      message: { id: "m-before", role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 111, output_tokens: 11 } },
    },
    {
      type: "user",
      sessionId: bigLineId,
      timestamp: "2026-02-01T14:00:01.000Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-big", content: "H".repeat(24_000) }] },
    },
    {
      type: "assistant",
      sessionId: bigLineId,
      requestId: "after-giant",
      timestamp: "2026-02-01T14:00:02.000Z",
      message: { id: "m-after", role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 222, output_tokens: 22 } },
    },
  ]);

  const scanBig = await new Scanner().scan(host.roots);
  const bigSession = [...scanBig.sessions.values()].find((s) => s.sessionId === bigLineId);
  assert.ok(bigSession);

  const cappedReader = new TelemetryReader({ maxLineBytes: 4096 });
  const r1 = await cappedReader.readSession(bigSession);
  assert.equal(r1.data?.requests.length, 2);
  assert.equal(r1.data?.requests[0].tokens.input, 111);
  assert.equal(r1.data?.requests[1].tokens.input, 222);
  assert.equal(cappedReader.getParseStats().fullParses, 1);

  // Append a valid line AFTER the oversized line -> incremental append succeeds using exact SHA-256 hash of oversized line!
  await appendFile(
    bigLinePath,
    jsonl([
      {
        type: "assistant",
        sessionId: bigLineId,
        requestId: "after-append",
        timestamp: "2026-02-01T14:00:03.000Z",
        message: { id: "m-append", role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 333, output_tokens: 33 } },
      },
    ]),
  );
  const r2 = await cappedReader.readSession(bigSession);
  const rFresh = await new TelemetryReader({ maxLineBytes: 4096 }).readSession(bigSession);
  assert.equal(cappedReader.getParseStats().fullParses, 1);
  assert.equal(cappedReader.getParseStats().incrementalAppends, 1);
  assert.equal(r2.data?.requests.length, 3);
  assert.deepEqual(r2.data, rFresh.data);
});
