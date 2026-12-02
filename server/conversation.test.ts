import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, open, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import {
  ConversationContentInputSchema,
  ConversationContentOutputSchema,
  ConversationInputSchema,
  ConversationOutputSchema,
  ConversationStepsInputSchema,
  ConversationStepsOutputSchema,
} from "../shared/conversation-schema";
import { ConversationReader } from "./conversation";
import { Scanner } from "./scanner";
import { makeHost, manager, query as listQuery, writeFileDeep, writeTranscript } from "./testkit";

const jsonl = (items: object[]) => `${items.map((item) => JSON.stringify(item)).join("\n")}\n`;

it("parses Claude Code multi-frame assistant turns, tool pairing, compactions, search/filter, and on-demand expansion", async (t) => {
  const host = await makeHost("conv-claude");
  t.after(host.cleanup);
  const sessionId = randomUUID();
  const longOutput = Array.from({ length: 120 }, (_, i) => `output-line-${i + 1}: ${"x".repeat(50)}`).join("\n");
  assert.ok(longOutput.length > 4096);

  await writeTranscript(host, "work-app", sessionId, [
    {
      type: "user",
      uuid: randomUUID(),
      sessionId,
      cwd: "/work/app",
      timestamp: "2026-02-01T10:00:00.000Z",
      message: { role: "user", content: "# Fix auth bug\n\nPlease inspect `auth.ts`." },
    },
    {
      type: "assistant",
      uuid: randomUUID(),
      sessionId,
      requestId: "req-1",
      timestamp: "2026-02-01T10:00:01.000Z",
      thinkingDurationMs: 420,
      message: {
        id: "msg-1",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "thinking", thinking: "Check token refresh path first." }],
        usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 0, output_tokens: 20 },
      },
    },
    {
      type: "assistant",
      uuid: randomUUID(),
      sessionId,
      requestId: "req-1",
      timestamp: "2026-02-01T10:00:02.000Z",
      message: {
        id: "msg-1",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [
          { type: "text", text: "Let me run tests first." },
          { type: "tool_use", id: "tool-bash-1", name: "Bash", input: { command: "npm test" } },
        ],
        usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 0, output_tokens: 50 },
      },
    },
    {
      type: "user",
      uuid: randomUUID(),
      sessionId,
      timestamp: "2026-02-01T10:00:05.000Z",
      toolUseResult: { stdout: longOutput, stderr: "1 failure", exitCode: 1 },
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tool-bash-1", content: longOutput, is_error: true }],
      },
    },
    {
      type: "system",
      subtype: "compact_boundary",
      timestamp: "2026-02-01T10:00:06.000Z",
      compactMetadata: { preTokens: 120000, postTokens: 32000 },
    },
    {
      type: "assistant",
      uuid: randomUUID(),
      sessionId,
      requestId: "req-2",
      timestamp: "2026-02-01T10:00:07.000Z",
      message: {
        id: "msg-2",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "## Fixed\n\nPatched refresh token expiry check." }],
        usage: { input_tokens: 50, cache_read_input_tokens: 200, cache_creation_input_tokens: 0, output_tokens: 30 },
      },
    },
    {
      type: "system",
      subtype: "turn_duration",
      timestamp: "2026-02-01T10:00:08.000Z",
      durationMs: 7500,
    },
  ]);

  const service = manager(host);
  const { keys } = await service.listMatchingKeys(listQuery());
  const key = keys.find((k) => k.endsWith(sessionId));
  assert.ok(key);

  const conv = ConversationOutputSchema.parse(await service.conversation(ConversationInputSchema.parse({ key })));
  assert.equal(conv.sourceFile, "full");
  assert.equal(conv.totalTurns, 2);
  assert.equal(conv.matchedTurns, 2);
  assert.equal(conv.hasMore, false);
  assert.equal(conv.staleRevision, false);
  assert.ok(conv.revision.startsWith("v2:full:"));
  assert.ok(conv.generation.startsWith("g1:full:"));

  // Stable 0-based chronological turnIndex & IDs.
  assert.equal(conv.turns[0].turnIndex, 0);
  assert.equal(conv.turns[0].id, "turn-0");
  assert.equal(conv.turns[0].role, "user");
  assert.equal(conv.turns[0].text, "# Fix auth bug\n\nPlease inspect `auth.ts`.");

  const assistantTurn = conv.turns[1];
  assert.equal(assistantTurn.turnIndex, 1);
  assert.equal(assistantTurn.id, "turn-1");
  assert.equal(assistantTurn.role, "assistant");
  assert.equal(assistantTurn.model, "claude-sonnet-4-5");
  assert.equal(assistantTurn.text, "## Fixed\n\nPatched refresh token expiry check.");
  assert.equal(assistantTurn.durationMs, 7500);
  assert.equal(assistantTurn.tokens?.input, 150);
  assert.equal(assistantTurn.tokens?.cacheRead, 600);
  assert.equal(assistantTurn.tokens?.output, 80);

  const thinkingStep = assistantTurn.steps.find((s) => s.kind === "thinking");
  assert.ok(thinkingStep);
  assert.equal(thinkingStep.durationMs, 420);

  const cmdStep = assistantTurn.steps.find((s) => s.kind === "command");
  assert.ok(cmdStep);
  assert.equal(cmdStep.status, "error");
  assert.equal(cmdStep.exitCode, 1);
  assert.equal(cmdStep.durationMs, 3000);
  assert.equal(cmdStep.outputTruncated, true);
  assert.ok(cmdStep.outputPreview && cmdStep.outputPreview.length <= 4096);

  assert.ok(assistantTurn.steps.some((s) => s.kind === "commentary"));
  assert.ok(assistantTurn.steps.some((s) => s.kind === "compaction"));
  assert.equal(assistantTurn.stepStats.commandCount, 1);
  assert.equal(assistantTurn.stepStats.errorCount, 1);

  // On-demand full content expansion bound to revision.
  const expanded = ConversationContentOutputSchema.parse(
    await service.conversationContent(
      ConversationContentInputSchema.parse({
        key,
        turnId: assistantTurn.id,
        stepId: cmdStep.id,
        field: "output",
        revision: conv.revision,
      }),
    ),
  );
  assert.equal(expanded.staleRevision, false);
  assert.equal(expanded.truncated, false);
  assert.ok(expanded.content.includes("output-line-120:"));
  assert.ok(expanded.content.includes("[stderr]\n1 failure"));
  assert.ok(expanded.totalLines >= 120);

  // Search, roleFilter, includeThinking=false, and desc order.
  const errorsOnly = await service.conversation(ConversationInputSchema.parse({ key, roleFilter: "errors" }));
  assert.equal(errorsOnly.matchedTurns, 1);
  assert.equal(errorsOnly.turns[0].role, "assistant");

  const noThinking = await service.conversation(ConversationInputSchema.parse({ key, includeThinking: false }));
  assert.equal(noThinking.turns[1].steps.some((s) => s.kind === "thinking"), false);

  const searched = await service.conversation(ConversationInputSchema.parse({ key, search: "expiry auth" }));
  assert.equal(searched.matchedTurns, 0);
  const searchedHit = await service.conversation(ConversationInputSchema.parse({ key, search: "expiry patched" }));
  assert.equal(searchedHit.matchedTurns, 1);

  const descPage = await service.conversation(ConversationInputSchema.parse({ key, order: "desc", limit: 1, offset: 0 }));
  assert.equal(descPage.turns.length, 1);
  assert.equal(descPage.turns[0].role, "assistant");
  assert.equal(descPage.hasMore, true);
  assert.equal(descPage.nextBeforeTurnIndex, 1);
});

it("supports live incremental append cursor pagination without skipping turns and detects same-inode rewrites via staleRevision", async (t) => {
  const host = await makeHost("conv-cursor-live");
  t.after(host.cleanup);
  const sessionId = randomUUID();
  const txPath = await writeTranscript(host, "work-app", sessionId, [
    { type: "user", uuid: randomUUID(), sessionId, timestamp: "2026-02-01T10:00:00Z", message: { role: "user", content: "Turn zero" } },
    { type: "assistant", uuid: randomUUID(), sessionId, timestamp: "2026-02-01T10:00:01Z", message: { id: "m0", role: "assistant", content: [{ type: "text", text: "Reply one" }] } },
    { type: "user", uuid: randomUUID(), sessionId, timestamp: "2026-02-01T10:00:02Z", message: { role: "user", content: "Turn two" } },
  ]);

  const service = manager(host);
  const { keys } = await service.listMatchingKeys(listQuery());
  const key = keys.find((k) => k.endsWith(sessionId));
  assert.ok(key);

  // Page 1 in desc order gets turnIndex=2 and nextBeforeTurnIndex=2.
  const page1 = ConversationOutputSchema.parse(
    await service.conversation(ConversationInputSchema.parse({ key, order: "desc", limit: 1 })),
  );
  assert.equal(page1.turns[0].turnIndex, 2);
  assert.equal(page1.nextBeforeTurnIndex, 2);
  assert.equal(page1.hasMore, true);

  // Append 2 new turns at EOF while user is paginating older turns!
  await appendFile(
    txPath,
    jsonl([
      { type: "assistant", uuid: randomUUID(), sessionId, timestamp: "2026-02-01T10:00:03Z", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Reply three" }] } },
      { type: "user", uuid: randomUUID(), sessionId, timestamp: "2026-02-01T10:00:04Z", message: { role: "user", content: "Turn four" } },
    ]),
  );

  // Page 2 using `beforeTurnIndex: 2` cleanly returns turnIndex=1 (never skipping or repeating turnIndex=2!).
  const page2 = ConversationOutputSchema.parse(
    await service.conversation(
      ConversationInputSchema.parse({
        key,
        order: "desc",
        limit: 1,
        revision: page1.revision,
        beforeTurnIndex: page1.nextBeforeTurnIndex ?? undefined,
      }),
    ),
  );
  assert.equal(page2.staleRevision, false);
  assert.equal(page2.totalTurns, 5);
  assert.equal(page2.turns.length, 1);
  assert.equal(page2.turns[0].turnIndex, 1);
  assert.equal(page2.turns[0].text, "Reply one");
  assert.equal(page2.nextBeforeTurnIndex, 1);

  // Same-inode rewrite invalidates revision -> staleRevision: true on conversation, content, and steps!
  await writeFile(
    txPath,
    jsonl([
      { type: "user", uuid: randomUUID(), sessionId, timestamp: "2026-02-01T11:00:00Z", message: { role: "user", content: "Completely rewritten transcript content longer than before..." + "R".repeat(800) } },
    ]),
  );
  const bump = new Date(Date.now() + 3_000);
  await utimes(txPath, bump, bump);

  const afterRewrite = ConversationOutputSchema.parse(
    await service.conversation(ConversationInputSchema.parse({ key, revision: page2.revision })),
  );
  assert.equal(afterRewrite.staleRevision, true);
  assert.equal(afterRewrite.totalTurns, 1);

  const staleContent = ConversationContentOutputSchema.parse(
    await service.conversationContent(
      ConversationContentInputSchema.parse({ key, turnId: "turn-1", field: "text", revision: page2.revision }),
    ),
  );
  assert.equal(staleContent.staleRevision, true);

  const staleSteps = ConversationStepsOutputSchema.parse(
    await service.conversationSteps(
      ConversationStepsInputSchema.parse({ key, turnId: "turn-1", revision: page2.revision }),
    ),
  );
  assert.equal(staleSteps.staleRevision, true);
});

it("preserves pending tool step references after trailing non-newline snapshot followed by appended tool_result", async (t) => {
  const host = await makeHost("conv-trailing-tool");
  t.after(host.cleanup);
  const sessionId = randomUUID();
  const txPath = join(host.claude, "projects", "work-app", `${sessionId}.jsonl`);
  // Line 1 & 2 have '\n'; line 3 (a second tool_use) has NO trailing '\n' yet!
  const initial =
    `${JSON.stringify({ type: "user", uuid: randomUUID(), sessionId, timestamp: "2026-02-01T10:00:00Z", message: { role: "user", content: "Check files" } })}\n` +
    `${JSON.stringify({ type: "assistant", uuid: randomUUID(), sessionId, timestamp: "2026-02-01T10:00:01Z", message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "/a.ts" } }] } })}\n` +
    `${JSON.stringify({ type: "assistant", uuid: randomUUID(), sessionId, timestamp: "2026-02-01T10:00:02Z", message: { id: "m2", role: "assistant", content: [{ type: "tool_use", id: "tool-2", name: "Read", input: { file_path: "/b.ts" } }] } })}`;
  await writeFileDeep(txPath, initial);

  const service = manager(host);
  const { keys } = await service.listMatchingKeys(listQuery());
  const key = keys.find((k) => k.endsWith(sessionId));
  assert.ok(key);

  // Initial read exercises trailing-line snapshot & rollback on committed tool-1!
  const snap1 = ConversationOutputSchema.parse(await service.conversation(ConversationInputSchema.parse({ key })));
  assert.equal(snap1.turns[1].steps.length, 2);

  // Now complete line 3 with '\n' and append tool_results for BOTH committed tool-1 AND newly committed tool-2!
  await appendFile(
    txPath,
    `\n${JSON.stringify({
      type: "user",
      uuid: randomUUID(),
      sessionId,
      timestamp: "2026-02-01T10:00:03Z",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tool-1", content: "contents-of-a" },
          { type: "tool_result", tool_use_id: "tool-2", content: "contents-of-b" },
        ],
      },
    })}\n`,
  );

  const snap2 = ConversationOutputSchema.parse(await service.conversation(ConversationInputSchema.parse({ key })));
  assert.equal(snap2.turns[1].steps.length, 2);
  assert.equal(snap2.turns[1].steps[0].outputPreview, "contents-of-a");
  assert.equal(snap2.turns[1].steps[1].outputPreview, "contents-of-b");
});

it("bounds inline steps per turn and paginates remaining trace steps via sm.sessions.conversation-steps", async (t) => {
  const host = await makeHost("conv-step-pagination");
  t.after(host.cleanup);
  const sessionId = randomUUID();
  const records: object[] = [
    { type: "user", uuid: randomUUID(), sessionId, timestamp: "2026-02-01T10:00:00Z", message: { role: "user", content: "Run 55 tools" } },
  ];
  for (let i = 0; i < 55; i += 1) {
    const id = `t-${i}`;
    records.push({
      type: "assistant",
      uuid: randomUUID(),
      sessionId,
      timestamp: `2026-02-01T10:01:${String(i % 60).padStart(2, "0")}Z`,
      message: {
        id: `m-${i}`,
        role: "assistant",
        content: [{ type: "tool_use", id, name: "Read", input: { file_path: `/work/file-${i}.ts` } }],
      },
    });
    records.push({
      type: "user",
      uuid: randomUUID(),
      sessionId,
      timestamp: `2026-02-01T10:01:${String(i % 60).padStart(2, "0")}Z`,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `ok-${i}` }] },
    });
  }
  await writeTranscript(host, "work-app", sessionId, records);

  const service = manager(host);
  const { keys } = await service.listMatchingKeys(listQuery());
  const key = keys.find((k) => k.endsWith(sessionId));
  assert.ok(key);

  const conv = ConversationOutputSchema.parse(await service.conversation(ConversationInputSchema.parse({ key })));
  const assistantTurn = conv.turns[1];
  assert.equal(assistantTurn.totalStepCount, 55);
  assert.equal(assistantTurn.steps.length, 40);
  assert.equal(assistantTurn.stepsTruncated, true);

  const moreSteps = ConversationStepsOutputSchema.parse(
    await service.conversationSteps(
      ConversationStepsInputSchema.parse({
        key,
        turnId: assistantTurn.id,
        revision: conv.revision,
        offset: 40,
        limit: 40,
      }),
    ),
  );
  assert.equal(moreSteps.staleRevision, false);
  assert.equal(moreSteps.totalStepCount, 55);
  assert.equal(moreSteps.steps.length, 15);
  assert.equal(moreSteps.hasMore, false);
  assert.equal(moreSteps.steps[0].index, 40);
  assert.equal(moreSteps.steps[14].index, 54);
});

it("parses Codex rollout tool calls, item_completed commands/file changes, event_msg token usage, and reasoning", async (t) => {
  const host = await makeHost("conv-codex");
  t.after(host.cleanup);
  const sessionId = randomUUID();
  const rolloutPath = join(host.codex, "sessions", "2026", "02", "01", `rollout-2026-02-01T10-00-00-${sessionId}.jsonl`);
  await writeFileDeep(
    rolloutPath,
    jsonl([
      { type: "session_meta", timestamp: "2026-02-01T10:00:00.000Z", payload: { id: sessionId, cwd: "/work/app" } },
      { type: "event_msg", timestamp: "2026-02-01T10:00:01.000Z", payload: { type: "turn_context", model: "gpt-5.3-codex" } },
      {
        type: "response_item",
        timestamp: "2026-02-01T10:00:02.000Z",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Add unit tests for cache." }] },
      },
      {
        type: "response_item",
        timestamp: "2026-02-01T10:00:03.000Z",
        payload: { type: "reasoning", summary: [{ text: "Inspect cache implementation first." }] },
      },
      {
        type: "response_item",
        timestamp: "2026-02-01T10:00:04.000Z",
        payload: { type: "function_call", call_id: "call-1", name: "shell_command", arguments: JSON.stringify({ command: "ls -la" }) },
      },
      {
        type: "response_item",
        timestamp: "2026-02-01T10:00:05.000Z",
        payload: {
          type: "function_call_output",
          call_id: "call-1",
          output: JSON.stringify({ output: "cache.ts\ncache.test.ts", metadata: { exit_code: 0, duration_seconds: 0.25 } }),
        },
      },
      {
        type: "event_msg",
        timestamp: "2026-02-01T10:00:06.000Z",
        payload: {
          type: "item_completed",
          started_at_ms: 1000,
          completed_at_ms: 1450,
          item: { type: "FileChange", status: "completed", changes: [{ path: "cache.test.ts", kind: "add" }] },
        },
      },
      {
        type: "event_msg",
        timestamp: "2026-02-01T10:00:07.000Z",
        payload: {
          type: "token_usage_record",
          response_id: "resp-1",
          usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 120, total_tokens: 1120 },
        },
      },
      {
        type: "response_item",
        timestamp: "2026-02-01T10:00:08.000Z",
        payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Added `cache.test.ts`." }] },
      },
    ]),
  );

  const service = manager(host);
  const { keys } = await service.listMatchingKeys(listQuery());
  const key = keys.find((k) => k.endsWith(sessionId));
  assert.ok(key);

  const conv = ConversationOutputSchema.parse(await service.conversation(ConversationInputSchema.parse({ key })));
  assert.equal(conv.totalTurns, 2);
  assert.equal(conv.turns[0].text, "Add unit tests for cache.");
  assert.equal(conv.turns[1].model, "gpt-5.3-codex");
  assert.equal(conv.turns[1].text, "Added `cache.test.ts`.");
  assert.equal(conv.turns[1].tokens?.input, 200);
  assert.equal(conv.turns[1].tokens?.cacheRead, 800);
  assert.equal(conv.turns[1].steps.some((s) => s.kind === "thinking"), true);
  assert.equal(conv.turns[1].steps.some((s) => s.kind === "command" && s.exitCode === 0 && s.durationMs === 250), true);
  assert.equal(conv.turns[1].steps.some((s) => s.kind === "file_change" && s.durationMs === 450), true);
});

it("keeps AGY pending tool attribution intact across RUNNING -> DONE updates and falls back when transcript_full yields 0 turns", async (t) => {
  const host = await makeHost("conv-agy");
  t.after(host.cleanup);

  // Case A: transcript_full.jsonl with 2 tools where tool 1 emits RUNNING then DONE before tool 2 completes!
  const sessionId = randomUUID();
  const logsDir = join(host.antigravity, "brain", sessionId, ".system_generated", "logs");
  await writeFileDeep(join(host.antigravity, "conversations", `${sessionId}.db`), "synthetic-db");

  await writeFileDeep(
    join(logsDir, "transcript.jsonl"),
    jsonl([
      { step_index: 0, type: "USER_INPUT", created_at: "2026-02-01T10:00:00Z", content: "<USER_REQUEST>\nCompact prompt\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", source: "MODEL", created_at: "2026-02-01T10:00:01Z", model: "gemini-4-neon", content: "Compact truncated...", truncated_fields: ["content"] },
    ]),
  );
  await writeFileDeep(
    join(logsDir, "transcript_full.jsonl"),
    jsonl([
      { step_index: 0, type: "USER_INPUT", created_at: "2026-02-01T10:00:00Z", content: "<USER_REQUEST>\nRun diagnostics on repo\n</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        created_at: "2026-02-01T10:00:01Z",
        status: "DONE",
        model: "gemini-4-neon",
        thinking: "Run git status and read package.json.",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "git status" } },
          { name: "read_file", args: { Path: "/work/package.json" } },
        ],
        input_tokens: 100,
        cache_read_tokens: 900,
        output_tokens: 45,
      },
      // Non-terminal RUNNING update for step_index 2 (tool 1): must update in place WITHOUT removing from pending!
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-02-01T10:00:02Z",
        content: "Running git status...",
      },
      // Terminal DONE update for step_index 2 (tool 1): must still match tool 1!
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-02-01T10:00:03Z",
        content: "Created At: 2026-02-01T10:00:01Z\nCompleted At: 2026-02-01T10:00:03Z\nCommand exited with code 0\n\nCommand output:\nclean tree",
      },
      // Terminal DONE update for step_index 3 (tool 2): must match tool 2, not create an orphan!
      {
        step_index: 3,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-02-01T10:00:03Z",
        content: '{"name":"session-manager"}',
      },
      { step_index: 4, type: "CHECKPOINT", created_at: "2026-02-01T10:00:04Z", content: "Saved checkpoint" },
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        created_at: "2026-02-01T10:00:05Z",
        status: "DONE",
        model: "gemini-4-neon",
        content: "Full untruncated reply with **Markdown**.",
        input_tokens: 120,
        cache_read_tokens: 900,
        output_tokens: 25,
      },
    ]),
  );

  // Case B: transcript_full.jsonl is non-empty but has 0 parseable turns -> falls through to transcript.jsonl!
  const fallbackId = randomUUID();
  const fbLogs = join(host.antigravity, "brain", fallbackId, ".system_generated", "logs");
  await writeFileDeep(join(host.antigravity, "conversations", `${fallbackId}.db`), "synthetic-db");
  await writeFileDeep(join(fbLogs, "transcript_full.jsonl"), "{corrupt-json-line\n");
  await writeFileDeep(
    join(fbLogs, "transcript.jsonl"),
    jsonl([
      { step_index: 0, type: "USER_INPUT", created_at: "2026-02-01T10:00:00Z", content: "<USER_REQUEST>\nCompact recovered prompt\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", source: "MODEL", created_at: "2026-02-01T10:00:01Z", model: "gemini-4-neon", content: "Compact recovered reply" },
    ]),
  );

  const service = manager(host);
  const { keys } = await service.listMatchingKeys(listQuery());
  const key = keys.find((k) => k.endsWith(sessionId));
  const fbKey = keys.find((k) => k.endsWith(fallbackId));
  assert.ok(key && fbKey);

  const conv = ConversationOutputSchema.parse(await service.conversation(ConversationInputSchema.parse({ key })));
  assert.equal(conv.sourceFile, "full");
  assert.equal(conv.totalTurns, 2);
  assert.equal(conv.turns[0].text, "Run diagnostics on repo");
  assert.equal(conv.turns[1].text, "Full untruncated reply with **Markdown**.");
  const cmdStep = conv.turns[1].steps.find((s) => s.kind === "command");
  const readStep = conv.turns[1].steps.find((s) => s.name === "read_file");
  assert.ok(cmdStep && readStep);
  assert.equal(cmdStep.status, "ok");
  assert.equal(cmdStep.exitCode, 0);
  assert.equal(cmdStep.durationMs, 2000);
  assert.ok(cmdStep.outputPreview?.includes("clean tree"));
  assert.equal(readStep.status, "ok");
  assert.ok(readStep.outputPreview?.includes("session-manager"));
  assert.equal(conv.turns[1].steps.some((s) => s.name === "Tool Output"), false);
  assert.ok(conv.turns[1].steps.some((s) => s.kind === "compaction"));

  const fbConv = ConversationOutputSchema.parse(await service.conversation(ConversationInputSchema.parse({ key: fbKey })));
  assert.equal(fbConv.sourceFile, "compact");
  assert.equal(fbConv.totalTurns, 2);
  assert.equal(fbConv.turns[0].text, "Compact recovered prompt");
});

it("refuses symlinked transcript files inside managed directories", async (t) => {
  const host = await makeHost("conv-symlink");
  t.after(host.cleanup);
  const sessionId = randomUUID();
  const outsideFile = join(host.base, "secret.txt");
  await writeFileDeep(outsideFile, `${JSON.stringify({ type: "user", message: { role: "user", content: "secret" } })}\n`);
  const txPath = await writeTranscript(host, "work-app", sessionId, [
    { type: "user", uuid: randomUUID(), sessionId, timestamp: "2026-02-01T10:00:00Z", message: { role: "user", content: "legit" } },
  ]);

  const service = manager(host);
  const { keys } = await service.listMatchingKeys(listQuery());
  const key = keys.find((k) => k.endsWith(sessionId));
  assert.ok(key);

  await rm(txPath);
  await symlink(outsideFile, txPath);

  const conv = ConversationOutputSchema.parse(await service.conversation(ConversationInputSchema.parse({ key })));
  assert.equal(conv.totalTurns, 0);
});

it("computes cache-independent SHA-256 revisions across eviction+same-length rewrites and keeps generation/turnRevision stable across pure EOF appends", async (t) => {
  const host = await makeHost("conv-r2-rev-gen");
  t.after(host.cleanup);
  const sessionId = randomUUID();
  const longOutput = Array.from({ length: 120 }, (_, i) => `row-${i}: ${"A".repeat(48)}`).join("\n");
  const recUser0 = {
    type: "user",
    uuid: "u-0001",
    sessionId,
    timestamp: "2026-02-01T10:00:00Z",
    message: { role: "user", content: "Inspect logs carefully." },
  };
  const recAssist1 = {
    type: "assistant",
    uuid: "a-0001",
    sessionId,
    requestId: "r-1",
    timestamp: "2026-02-01T10:00:01Z",
    message: {
      id: "m-1",
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [
        { type: "tool_use", id: "tool-log-1", name: "Bash", input: { command: "cat app.log" } },
      ],
    },
  };
  const recResult1 = {
    type: "user",
    uuid: "u-0002",
    sessionId,
    timestamp: "2026-02-01T10:00:02Z",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tool-log-1", content: longOutput }],
    },
  };
  const recReply1 = {
    type: "assistant",
    uuid: "a-0002",
    sessionId,
    requestId: "r-2",
    timestamp: "2026-02-01T10:00:03Z",
    message: {
      id: "m-2",
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [{ type: "text", text: "Logs inspected." }],
    },
  };

  const txPath = await writeTranscript(host, "work-app", sessionId, [recUser0, recAssist1, recResult1, recReply1]);
  const service1 = manager(host);
  const { keys } = await service1.listMatchingKeys(listQuery());
  const key = keys.find((k) => k.endsWith(sessionId));
  assert.ok(key);

  const snap1 = ConversationOutputSchema.parse(await service1.conversation(ConversationInputSchema.parse({ key })));
  assert.ok(snap1.revision.startsWith("v2:full:"));
  assert.ok(snap1.generation.startsWith("g1:full:"));
  const turn1Before = snap1.turns[1];
  const step1Before = turn1Before.steps[0];
  assert.ok(turn1Before.turnRevision.startsWith("t-"));

  // Pure EOF append adds turns 2 & 3 -> generation stays CONSTANT and turn-1's turnRevision stays CONSTANT!
  const appendedRecords = [
    {
      type: "user",
      uuid: "u-0003",
      sessionId,
      timestamp: "2026-02-01T10:01:00Z",
      message: { role: "user", content: "Follow-up question." },
    },
    {
      type: "assistant",
      uuid: "a-0003",
      sessionId,
      requestId: "r-3",
      timestamp: "2026-02-01T10:01:01Z",
      message: { id: "m-3", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Follow-up answer." }] },
    },
  ];
  await appendFile(txPath, jsonl(appendedRecords));

  const snap2 = ConversationOutputSchema.parse(await service1.conversation(ConversationInputSchema.parse({ key })));
  assert.equal(snap2.totalTurns, 4);
  assert.equal(snap2.generation, snap1.generation);
  assert.notEqual(snap2.revision, snap1.revision);
  assert.equal(snap2.turns[1].turnRevision, turn1Before.turnRevision);

  // Known prefix revision + matching generation & turnRevision succeeds WITHOUT staleRevision!
  const contentWithPrefixRev = ConversationContentOutputSchema.parse(
    await service1.conversationContent(
      ConversationContentInputSchema.parse({
        key,
        turnId: turn1Before.id,
        stepId: step1Before.id,
        field: "output",
        revision: snap1.revision,
        generation: snap1.generation,
        turnRevision: turn1Before.turnRevision,
      }),
    ),
  );
  assert.equal(contentWithPrefixRev.staleRevision, false);
  assert.ok(contentWithPrefixRev.content.includes("row-119:"));

  const stepsWithPrefixRev = ConversationStepsOutputSchema.parse(
    await service1.conversationSteps(
      ConversationStepsInputSchema.parse({
        key,
        turnId: turn1Before.id,
        revision: snap1.revision,
        generation: snap1.generation,
        turnRevision: turn1Before.turnRevision,
      }),
    ),
  );
  assert.equal(stepsWithPrefixRev.staleRevision, false);
  assert.equal(stepsWithPrefixRev.steps.length, 1);

  // Mismatched turnRevision is rejected as stale even within the same generation.
  const wrongTurnRev = ConversationContentOutputSchema.parse(
    await service1.conversationContent(
      ConversationContentInputSchema.parse({
        key,
        turnId: turn1Before.id,
        stepId: step1Before.id,
        field: "output",
        revision: snap2.revision,
        generation: snap2.generation,
        turnRevision: "t-deadbeef0000",
      }),
    ),
  );
  assert.equal(wrongTurnRev.staleRevision, true);

  // Rewrite IN-PLACE to the EXACT SAME BYTE LENGTH (replacing 'A' -> 'B' inside longOutput) & simulate full cache eviction!
  const fullContentBefore = jsonl([recUser0, recAssist1, recResult1, recReply1, ...appendedRecords]);
  const rewrittenSameLength = fullContentBefore.replace(/A{48}/g, "B".repeat(48));
  assert.equal(Buffer.byteLength(rewrittenSameLength, "utf8"), Buffer.byteLength(fullContentBefore, "utf8"));
  await writeFile(txPath, rewrittenSameLength);
  const bump = new Date(Date.now() + 5_000);
  await utimes(txPath, bump, bump);

  // Brand-new SessionManager has an empty cache (simulates cache eviction).
  const serviceAfterEvict = manager(host);
  await serviceAfterEvict.listMatchingKeys(listQuery());
  const afterEvict = ConversationOutputSchema.parse(
    await serviceAfterEvict.conversation(
      ConversationInputSchema.parse({ key, revision: snap2.revision, generation: snap2.generation }),
    ),
  );
  assert.notEqual(afterEvict.revision, snap2.revision);
  assert.equal(afterEvict.staleRevision, true);

  const staleAfterEvict = ConversationContentOutputSchema.parse(
    await serviceAfterEvict.conversationContent(
      ConversationContentInputSchema.parse({
        key,
        turnId: turn1Before.id,
        stepId: step1Before.id,
        field: "output",
        revision: snap2.revision,
        generation: snap2.generation,
      }),
    ),
  );
  assert.equal(staleAfterEvict.staleRevision, true);
});

it("treats explicit AGY call_id as authoritative and never falls through to step_index or FIFO on miss", async (t) => {
  const host = await makeHost("conv-agy-strict-callid");
  t.after(host.cleanup);

  const sessionId = randomUUID();
  const logsDir = join(host.antigravity, "brain", sessionId, ".system_generated", "logs");
  await writeFileDeep(join(host.antigravity, "conversations", `${sessionId}.db`), "synthetic-db");
  await writeFileDeep(
    join(logsDir, "transcript_full.jsonl"),
    jsonl([
      { step_index: 0, type: "USER_INPUT", created_at: "2026-02-01T10:00:00Z", content: "<USER_REQUEST>\nVerify strict attribution\n</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        created_at: "2026-02-01T10:00:01Z",
        status: "DONE",
        model: "gemini-4-neon",
        tool_calls: [
          { id: "call-a", name: "read_file", args: { Path: "/work/a.ts" } },
          { id: "call-b", name: "read_file", args: { Path: "/work/b.ts" } },
        ],
      },
      // Explicit call_id does NOT exist, even though step_index === 2 matches call-a's position -> MUST NOT steal call-a!
      {
        step_index: 2,
        type: "GENERIC",
        call_id: "call-unknown",
        status: "DONE",
        created_at: "2026-02-01T10:00:02Z",
        content: "ROGUE_OUTPUT_FOR_UNKNOWN_ID",
      },
      // Explicit step_index 99 (no call_id) misses -> MUST NOT fall back to FIFO and steal call-a or call-b!
      {
        step_index: 99,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-02-01T10:00:03Z",
        content: "ORPHAN_FOR_STEP_99",
      },
      // Real output for call-a arrives with matching call_id -> attaches cleanly to call-a!
      {
        step_index: 4,
        type: "GENERIC",
        call_id: "call-a",
        status: "DONE",
        created_at: "2026-02-01T10:00:04Z",
        content: "REAL_CONTENTS_OF_A",
      },
      // Real output for call-b arrives with matching call_id -> attaches cleanly to call-b!
      {
        step_index: 5,
        type: "GENERIC",
        call_id: "call-b",
        status: "DONE",
        created_at: "2026-02-01T10:00:05Z",
        content: "REAL_CONTENTS_OF_B",
      },
    ]),
  );

  const service = manager(host);
  const { keys } = await service.listMatchingKeys(listQuery());
  const key = keys.find((k) => k.endsWith(sessionId));
  assert.ok(key);

  const conv = ConversationOutputSchema.parse(await service.conversation(ConversationInputSchema.parse({ key })));
  const steps = conv.turns[1].steps;
  const readSteps = steps.filter((s) => s.name === "read_file");
  const orphanSteps = steps.filter((s) => s.name === "Tool Output");
  assert.equal(readSteps.length, 2);
  assert.equal(readSteps[0].outputPreview, "REAL_CONTENTS_OF_A");
  assert.equal(readSteps[1].outputPreview, "REAL_CONTENTS_OF_B");
  assert.equal(orphanSteps.length, 2);
  assert.equal(orphanSteps[0].outputPreview, "ROGUE_OUTPUT_FOR_UNKNOWN_ID");
  assert.equal(orphanSteps[1].outputPreview, "ORPHAN_FOR_STEP_99");
});

it("enforces exact UTF-8 wire byte limits (512 KiB conversation + 256 KiB steps) including CJK and JSON-escaped control chars", async (t) => {
  const host = await makeHost("conv-r2-byte-budgets");
  t.after(host.cleanup);
  const sessionId = randomUUID();
  // Mix 3-byte CJK chars + 6-byte JSON-escaped control chars (\u0000) so wire size >> UTF-16 length!
  const bigArg = "漢\u0000字".repeat(1400);
  const bigOut = "測\u0000試".repeat(1400);
  const records: object[] = [
    {
      type: "user",
      uuid: randomUUID(),
      sessionId,
      timestamp: "2026-02-01T10:00:00Z",
      message: { role: "user", content: "Execute heavy trace" },
    },
  ];
  for (let i = 0; i < 40; i += 1) {
    const id = `heavy-${i}`;
    records.push({
      type: "assistant",
      uuid: randomUUID(),
      sessionId,
      timestamp: `2026-02-01T10:01:${String(i).padStart(2, "0")}Z`,
      message: {
        id: `hm-${i}`,
        role: "assistant",
        content: [{ type: "tool_use", id, name: "Bash", input: { command: `step-${i}`, payload: bigArg } }],
      },
    });
    records.push({
      type: "user",
      uuid: randomUUID(),
      sessionId,
      timestamp: `2026-02-01T10:01:${String(i).padStart(2, "0")}Z`,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `out-${i}:${bigOut}` }] },
    });
  }
  records.push({
    type: "assistant",
    uuid: randomUUID(),
    sessionId,
    timestamp: "2026-02-01T10:02:00Z",
    message: { id: "hm-final", role: "assistant", content: [{ type: "text", text: "文\u0000字".repeat(18_000) }] },
  });
  await writeTranscript(host, "work-app", sessionId, records);

  const service = manager(host);
  const { keys } = await service.listMatchingKeys(listQuery());
  const key = keys.find((k) => k.endsWith(sessionId));
  assert.ok(key);

  // Request assistant turn as turn 1 (order: "desc", limit: 1): 40 heavy CJK+escaped steps + heavy text exceeds 512 KiB wire bytes!
  const conv = ConversationOutputSchema.parse(
    await service.conversation(ConversationInputSchema.parse({ key, order: "desc", limit: 1 })),
  );
  assert.equal(conv.turns.length, 1);
  const heavyTurn = conv.turns[0];
  assert.equal(heavyTurn.totalStepCount, 40);
  assert.equal(heavyTurn.stepsTruncated, true);
  assert.ok(heavyTurn.steps.length < 40, `Expected turn 1 inline steps to be trimmed under 512 KiB, got ${heavyTurn.steps.length}`);
  assert.ok(Buffer.byteLength(JSON.stringify(conv), "utf8") <= 512 * 1024);

  // Paginate ALL 40 steps via conversationSteps with limit=40: exact 256 KiB wire limit must hold on EVERY page!
  const collectedIndices: number[] = [];
  let offset = 0;
  let pages = 0;
  while (offset < heavyTurn.totalStepCount) {
    const page = ConversationStepsOutputSchema.parse(
      await service.conversationSteps(
        ConversationStepsInputSchema.parse({
          key,
          turnId: heavyTurn.id,
          revision: conv.revision,
          generation: conv.generation,
          turnRevision: heavyTurn.turnRevision,
          offset,
          limit: 40,
        }),
      ),
    );
    pages += 1;
    assert.equal(page.staleRevision, false);
    assert.ok(page.steps.length >= 1 && page.steps.length < 40);
    assert.ok(Buffer.byteLength(JSON.stringify(page), "utf8") <= 256 * 1024);
    assert.equal(page.nextOffset, offset + page.steps.length);
    for (const s of page.steps) collectedIndices.push(s.index);
    if (!page.hasMore) break;
    offset = page.nextOffset;
  }
  assert.ok(pages >= 2, `Expected multiple byte-budgeted step pages, got ${pages}`);
  assert.deepEqual(
    collectedIndices,
    Array.from({ length: 40 }, (_, i) => i),
  );
});

it("eliminates warm/cold revision drift on mid-file edits, supports eviction-safe cursor/turn requests, and detects full-content thinking edits via turnRevision", async (t) => {
  const host = await makeHost("conv-r3-prefix-eviction-turnrev");
  t.after(host.cleanup);
  const sessionId = randomUUID();

  // Build >35 KiB transcript with a Claude thinking step placed at turn 17 (~20 KiB, completely outside head 4 KiB and tail)!
  const midThinkingOriginal = `${"P".repeat(200)}MIDDLE_SECRET_ALPHA${"S".repeat(200)}`;
  const midThinkingEdited = `${"P".repeat(200)}MIDDLE_SECRET_BRAVO${"S".repeat(200)}`;
  assert.equal(midThinkingOriginal.length, midThinkingEdited.length);

  const records: object[] = [
    {
      type: "user",
      uuid: "u-0",
      sessionId,
      timestamp: "2026-02-01T10:00:00Z",
      message: { role: "user", content: "Start long session." },
    },
    {
      type: "assistant",
      uuid: "a-0",
      sessionId,
      requestId: "r-0",
      timestamp: "2026-02-01T10:00:01Z",
      message: {
        id: "m-0",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [
          { type: "thinking", thinking: "Initial planning." },
          { type: "text", text: "Initial reply." },
        ],
      },
    },
  ];
  for (let i = 1; i <= 15; i += 1) {
    records.push({
      type: "user",
      uuid: `u-${i}`,
      sessionId,
      timestamp: `2026-02-01T10:01:${String(i).padStart(2, "0")}Z`,
      message: { role: "user", content: `Prompt ${i}: ${"X".repeat(1200)}` },
    });
    records.push({
      type: "assistant",
      uuid: `a-${i}`,
      sessionId,
      requestId: `r-${i}`,
      timestamp: `2026-02-01T10:01:${String(i).padStart(2, "0")}Z`,
      message: {
        id: `m-${i}`,
        role: "assistant",
        model: "claude-sonnet-4-5",
        content:
          i === 8
            ? [
                { type: "thinking", thinking: midThinkingOriginal },
                { type: "text", text: `Reply ${i}: ${"Y".repeat(1200)}` },
              ]
            : [{ type: "text", text: `Reply ${i}: ${"Y".repeat(1200)}` }],
      },
    });
  }

  const txPath = await writeTranscript(host, "work-app", sessionId, records);
  const warmService = manager(host);
  const { keys } = await warmService.listMatchingKeys(listQuery());
  const key = keys.find((k) => k.endsWith(sessionId));
  assert.ok(key);

  const snap1 = ConversationOutputSchema.parse(await warmService.conversation(ConversationInputSchema.parse({ key, limit: 40 })));
  const midTurnIdx = 17;
  const midTurnBefore = snap1.turns[midTurnIdx];
  const midTurnRevBefore = midTurnBefore.turnRevision;

  // 1. Pure EOF append + cache eviction (fresh manager): cursor pagination & midTurn steps remain VALID via generation + turnRevision!
  const extraTurn = [
    {
      type: "user",
      uuid: "u-99",
      sessionId,
      timestamp: "2026-02-01T10:05:00Z",
      message: { role: "user", content: "Appended prompt after eviction" },
    },
  ];
  await appendFile(txPath, jsonl(extraTurn));
  const evictedService = manager(host);
  await evictedService.listMatchingKeys(listQuery());

  const evictedCursorPage = ConversationOutputSchema.parse(
    await evictedService.conversation(
      ConversationInputSchema.parse({
        key,
        order: "desc",
        limit: 5,
        revision: snap1.revision,
        generation: snap1.generation,
        beforeTurnIndex: 10,
      }),
    ),
  );
  assert.equal(evictedCursorPage.staleRevision, false);
  assert.equal(evictedCursorPage.generation, snap1.generation);

  const evictedSteps = ConversationStepsOutputSchema.parse(
    await evictedService.conversationSteps(
      ConversationStepsInputSchema.parse({
        key,
        turnId: midTurnBefore.id,
        revision: snap1.revision,
        generation: snap1.generation,
        turnRevision: midTurnRevBefore,
      }),
    ),
  );
  assert.equal(evictedSteps.staleRevision, false);
  assert.equal(evictedSteps.steps.length, 1);

  // 2. Warm cache mid-file same-length edit at ~20 KiB + EOF append -> exact SHA-256 prefix check detects edit & matches cold read revision AND changes turnRevision!
  await warmService.conversation(ConversationInputSchema.parse({ key, limit: 40 }));

  const editedRaw = jsonl([...records, ...extraTurn]).replace(midThinkingOriginal, midThinkingEdited) +
    jsonl([{ type: "user", uuid: "u-100", sessionId, timestamp: "2026-02-01T10:06:00Z", message: { role: "user", content: "Final append" } }]);
  await writeFile(txPath, editedRaw);
  const bump = new Date(Date.now() + 8_000);
  await utimes(txPath, bump, bump);

  const warmAfterEdit = ConversationOutputSchema.parse(await warmService.conversation(ConversationInputSchema.parse({ key, limit: 40 })));
  const coldService = manager(host);
  await coldService.listMatchingKeys(listQuery());
  const coldAfterEdit = ConversationOutputSchema.parse(await coldService.conversation(ConversationInputSchema.parse({ key, limit: 40 })));

  // Warm and cold reads MUST agree 100% on revision, generation, and turnRevision!
  assert.equal(warmAfterEdit.revision, coldAfterEdit.revision);
  assert.equal(warmAfterEdit.generation, coldAfterEdit.generation);
  assert.notEqual(warmAfterEdit.turns[midTurnIdx].turnRevision, midTurnRevBefore);
  assert.equal(warmAfterEdit.turns[midTurnIdx].turnRevision, coldAfterEdit.turns[midTurnIdx].turnRevision);
});

it("verifies cumulative cursorAnchorHash across EOF appends and detects same-inode edits before cursor without line-1 changes", async (t) => {
  const host = await makeHost("conv-r4-cursor-anchor");
  t.after(host.cleanup);
  const sessionId = randomUUID();

  const makeTurnPair = (idx: number, userText: string, replyText: string) => [
    {
      type: "user",
      uuid: `u-${idx}`,
      sessionId,
      timestamp: `2026-02-01T10:0${idx}:00Z`,
      message: { role: "user", content: userText },
    },
    {
      type: "assistant",
      uuid: `a-${idx}`,
      sessionId,
      requestId: `r-${idx}`,
      timestamp: `2026-02-01T10:0${idx}:05Z`,
      message: { id: `m-${idx}`, role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: replyText }] },
    },
  ];

  const baseRecords = [
    ...makeTurnPair(0, "Turn 0 user (immutable first line)", "Turn 0 reply"),
    ...makeTurnPair(1, "Turn 1 user original", "Turn 1 reply"),
    ...makeTurnPair(2, "Turn 2 user original", "Turn 2 reply"),
  ];
  const txPath = await writeTranscript(host, "work-app", sessionId, baseRecords);

  const svc1 = manager(host);
  const { keys } = await svc1.listMatchingKeys(listQuery());
  const key = keys.find((k) => k.endsWith(sessionId));
  assert.ok(key);

  // 1. Desc page 1 returns turns 5, 4 with nextBeforeTurnIndex=4 and deterministic nextBeforeAnchorHash.
  const descPage1 = ConversationOutputSchema.parse(
    await svc1.conversation(ConversationInputSchema.parse({ key, order: "desc", limit: 2 })),
  );
  assert.equal(descPage1.turns.map((x) => x.turnIndex).join(","), "5,4");
  assert.equal(descPage1.nextBeforeTurnIndex, 4);
  assert.ok(descPage1.nextBeforeAnchorHash && descPage1.nextBeforeAnchorHash.length === 16);

  // Asc page 1 returns turns 0, 1 with nextAfterTurnIndex=1 and nextAfterAnchorHash.
  const ascPage1 = ConversationOutputSchema.parse(
    await svc1.conversation(ConversationInputSchema.parse({ key, order: "asc", limit: 2 })),
  );
  assert.equal(ascPage1.turns.map((x) => x.turnIndex).join(","), "0,1");
  assert.equal(ascPage1.nextAfterTurnIndex, 1);
  assert.ok(ascPage1.nextAfterAnchorHash && ascPage1.nextAfterAnchorHash.length === 16);

  // 2. Pure EOF append + full cache eviction (fresh manager): both desc and asc cursorAnchorHash stay VALID!
  const appended = makeTurnPair(3, "Turn 3 appended", "Turn 3 reply");
  await appendFile(txPath, jsonl(appended));
  const svcEvicted = manager(host);
  await svcEvicted.listMatchingKeys(listQuery());

  const descPage2 = ConversationOutputSchema.parse(
    await svcEvicted.conversation(
      ConversationInputSchema.parse({
        key,
        order: "desc",
        limit: 2,
        beforeTurnIndex: descPage1.nextBeforeTurnIndex ?? undefined,
        cursorAnchorHash: descPage1.nextBeforeAnchorHash ?? undefined,
        revision: descPage1.revision,
        generation: descPage1.generation,
      }),
    ),
  );
  assert.equal(descPage2.staleRevision, false);
  assert.equal(descPage2.turns.map((x) => x.turnIndex).join(","), "3,2");

  const ascPage2 = ConversationOutputSchema.parse(
    await svcEvicted.conversation(
      ConversationInputSchema.parse({
        key,
        order: "asc",
        limit: 2,
        afterTurnIndex: ascPage1.nextAfterTurnIndex ?? undefined,
        cursorAnchorHash: ascPage1.nextAfterAnchorHash ?? undefined,
        revision: ascPage1.revision,
        generation: ascPage1.generation,
      }),
    ),
  );
  assert.equal(ascPage2.staleRevision, false);
  assert.equal(ascPage2.turns.map((x) => x.turnIndex).join(","), "2,3");

  // 3. Same-inode rewrite editing turn 1 BEFORE cursor WITHOUT touching line 1 (so generation stays IDENTICAL!):
  //    cursorAnchorHash MUST mismatch and return staleRevision: true!
  const mutatedRecords = [
    ...makeTurnPair(0, "Turn 0 user (immutable first line)", "Turn 0 reply"),
    ...makeTurnPair(1, "Turn 1 user EDITED_BEFORE_CURSOR", "Turn 1 reply"),
    ...makeTurnPair(2, "Turn 2 user original", "Turn 2 reply"),
    ...appended,
  ];
  await writeFile(txPath, jsonl(mutatedRecords));
  const bump = new Date(Date.now() + 5_000);
  await utimes(txPath, bump, bump);

  const svcAfterMutate = manager(host);
  await svcAfterMutate.listMatchingKeys(listQuery());
  const staleDesc = ConversationOutputSchema.parse(
    await svcAfterMutate.conversation(
      ConversationInputSchema.parse({
        key,
        order: "desc",
        limit: 2,
        beforeTurnIndex: descPage1.nextBeforeTurnIndex ?? undefined,
        cursorAnchorHash: descPage1.nextBeforeAnchorHash ?? undefined,
        revision: descPage1.revision,
        generation: descPage1.generation,
      }),
    ),
  );
  assert.equal(staleDesc.generation, descPage1.generation);
  assert.equal(staleDesc.staleRevision, true);

  // Asc cursor at turn 1 (afterTurnIndex=1) stays valid because turn 1 is still identical (turn 2 was mutated -> turnIndex 2),
  // whereas turnIndex 1's own text wasn't changed — edit turn 0's reply (turnIndex 1) to verify asc stale detection too!
  const mutatedTurn1 = [
    ...makeTurnPair(0, "Turn 0 user (immutable first line)", "Turn 0 reply EDITED"),
    ...makeTurnPair(1, "Turn 1 user EDITED_BEFORE_CURSOR", "Turn 1 reply"),
    ...makeTurnPair(2, "Turn 2 user original", "Turn 2 reply"),
    ...appended,
  ];
  await writeFile(txPath, jsonl(mutatedTurn1));
  const bump2 = new Date(Date.now() + 7_000);
  await utimes(txPath, bump2, bump2);

  const svcAfterMutate2 = manager(host);
  await svcAfterMutate2.listMatchingKeys(listQuery());
  const staleAsc = ConversationOutputSchema.parse(
    await svcAfterMutate2.conversation(
      ConversationInputSchema.parse({
        key,
        order: "asc",
        limit: 2,
        afterTurnIndex: ascPage1.nextAfterTurnIndex ?? undefined,
        cursorAnchorHash: ascPage1.nextAfterAnchorHash ?? undefined,
        revision: ascPage1.revision,
        generation: ascPage1.generation,
      }),
    ),
  );
  assert.equal(staleAsc.generation, ascPage1.generation);
  assert.equal(staleAsc.staleRevision, true);
});

it("clamps oversized untrusted metadata (600 KiB model, 300 KiB timestamp/name) within exact 512 KiB / 256 KiB wire caps and supports adaptive 6-point checkpoints", async (t) => {
  const host = await makeHost("conv-r4-meta-clamp-adaptive");
  t.after(host.cleanup);
  const sessionId = randomUUID();

  const hugeModel = `claude-sonnet-${"M".repeat(600 * 1024)}`;
  const hugeTimestamp = `2026-02-01T10:00:00Z-${"T".repeat(300 * 1024)}`;
  const hugeToolName = `Bash_${"N".repeat(300 * 1024)}`;

  await writeTranscript(host, "work-app", sessionId, [
    {
      type: "user",
      uuid: "u-0",
      sessionId,
      timestamp: hugeTimestamp,
      message: { role: "user", content: "Preserve real user prompt" },
    },
    {
      type: "assistant",
      uuid: "a-0",
      sessionId,
      requestId: "r-0",
      timestamp: hugeTimestamp,
      message: {
        id: "m-0",
        role: "assistant",
        model: hugeModel,
        content: [
          { type: "tool_use", id: "tool-huge", name: hugeToolName, input: { command: "echo ok" } },
          { type: "text", text: "Important real assistant message" },
        ],
      },
    },
  ]);

  const service = manager(host);
  const { keys } = await service.listMatchingKeys(listQuery());
  const key = keys.find((k) => k.endsWith(sessionId));
  assert.ok(key);

  const conv = ConversationOutputSchema.parse(
    await service.conversation(ConversationInputSchema.parse({ key, order: "desc", limit: 10 })),
  );
  assert.ok(Buffer.byteLength(JSON.stringify(conv), "utf8") <= 512 * 1024);
  assert.equal(conv.turns.length, 2);
  const assistantTurn = conv.turns[0];
  assert.equal(assistantTurn.text, "Important real assistant message");
  assert.ok(assistantTurn.model !== null && assistantTurn.model.length <= 256);
  assert.ok((assistantTurn.timestamp?.length ?? 0) <= 64);

  const stepsRes = ConversationStepsOutputSchema.parse(
    await service.conversationSteps(
      ConversationStepsInputSchema.parse({
        key,
        turnId: assistantTurn.id,
        revision: conv.revision,
        generation: conv.generation,
        turnRevision: assistantTurn.turnRevision,
      }),
    ),
  );
  assert.ok(Buffer.byteLength(JSON.stringify(stepsRes), "utf8") <= 256 * 1024);
  assert.equal(stepsRes.steps.length, 1);
  assert.ok(stepsRes.steps[0].name.length <= 256);
  assert.ok((stepsRes.steps[0].timestamp?.length ?? 0) <= 64);

  // Adaptive prefix verification above threshold (configured to 1024 B for deterministic fast test):
  const adaptId = randomUUID();
  const adaptRecords: object[] = [];
  for (let i = 0; i < 20; i += 1) {
    adaptRecords.push({
      type: "user",
      uuid: `au-${i}`,
      sessionId: adaptId,
      timestamp: `2026-02-01T11:00:${String(i).padStart(2, "0")}Z`,
      message: { role: "user", content: `Adaptive turn ${i}: ${"Z".repeat(600)}` },
    });
  }
  const adaptPath = await writeTranscript(host, "work-app", adaptId, adaptRecords);
  const scan = await new Scanner().scan(host.roots);
  const adaptSession = [...scan.sessions.values()].find((s) => s.sessionId === adaptId);
  assert.ok(adaptSession);

  const adaptReader = new ConversationReader({ exactPrefixVerifyMaxBytes: 1024 });
  const r1 = await adaptReader.read(adaptSession, ConversationInputSchema.parse({ key: adaptSession.key, limit: 30 }));
  assert.equal(r1.totalTurns, 20);

  // Pure append uses O(1) 6-point checkpoints and advances cleanly.
  const appendedLine = {
    type: "user",
    uuid: "au-20",
    sessionId: adaptId,
    timestamp: "2026-02-01T11:01:00Z",
    message: { role: "user", content: "Adaptive appended turn 20" },
  };
  await appendFile(adaptPath, jsonl([appendedLine]));
  const r2 = await adaptReader.read(adaptSession, ConversationInputSchema.parse({ key: adaptSession.key, limit: 30 }));
  assert.equal(r2.totalTurns, 21);

  // Edit at interior checkpoint (~40% offset) + append -> caught by 6-point checkpoint verification!
  const editedAll = jsonl([...adaptRecords, appendedLine]).replace("Adaptive turn 8:", "MUTATED_ turn 8:") +
    jsonl([{ type: "user", uuid: "au-21", sessionId: adaptId, timestamp: "2026-02-01T11:01:05Z", message: { role: "user", content: "Turn 21" } }]);
  await writeFile(adaptPath, editedAll);
  const bump = new Date(Date.now() + 9_000);
  await utimes(adaptPath, bump, bump);

  const warmEdited = await adaptReader.read(adaptSession, ConversationInputSchema.parse({ key: adaptSession.key, limit: 30 }));
  const coldEdited = await new ConversationReader().read(adaptSession, ConversationInputSchema.parse({ key: adaptSession.key, limit: 30 }));
  assert.equal(warmEdited.revision, coldEdited.revision);
  assert.equal(warmEdited.turns[8].text.startsWith("MUTATED_ turn 8:"), true);
});

it("compacts older turns in-place under single-entry byte cap with zero full reparses on live polls and exact byte-range hydration on scrollback", async (t) => {
  const host = await makeHost("conv-r5-compact-hydrate");
  t.after(host.cleanup);
  const sessionId = randomUUID();

  // Build 24 turns (12 user + 12 assistant, each assistant having a >5 KiB tool output + ~1.5 KiB reply) -> ~120 KiB raw RAM!
  const longOutput0 = `NEEDLE_TURN_1_FULL_OUTPUT:${"Q".repeat(5_200)}:END_TURN_1`;
  const records: object[] = [];
  for (let pair = 0; pair < 12; pair += 1) {
    const toolId = `compact-tool-${pair}`;
    records.push({
      type: "user",
      uuid: `cu-${pair}`,
      sessionId,
      timestamp: `2026-02-01T10:${String(pair).padStart(2, "0")}:00Z`,
      message: { role: "user", content: `User prompt ${pair}: ${"U".repeat(900)}` },
    });
    records.push({
      type: "assistant",
      uuid: `ca-tool-${pair}`,
      sessionId,
      requestId: `cr-${pair}`,
      timestamp: `2026-02-01T10:${String(pair).padStart(2, "0")}:05Z`,
      message: {
        id: `cm-${pair}`,
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command: `echo pair-${pair}` } }],
        usage: { input_tokens: 100 + pair, output_tokens: 50 },
      },
    });
    records.push({
      type: "user",
      uuid: `cu-res-${pair}`,
      sessionId,
      timestamp: `2026-02-01T10:${String(pair).padStart(2, "0")}:10Z`,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: toolId,
            content: pair === 0 ? longOutput0 : `Output for pair ${pair}: ${"O".repeat(5_000)}`,
          },
        ],
      },
    });
    records.push({
      type: "assistant",
      uuid: `ca-reply-${pair}`,
      sessionId,
      requestId: `cr-reply-${pair}`,
      timestamp: `2026-02-01T10:${String(pair).padStart(2, "0")}:15Z`,
      message: {
        id: `cm-reply-${pair}`,
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: `Assistant reply ${pair} UNIQUE_TOKEN_PAIR_${pair}: ${"R".repeat(1_500)}` }],
        usage: { input_tokens: 150 + pair, output_tokens: 80 },
      },
    });
  }

  const txPath = await writeTranscript(host, "work-app", sessionId, records);
  const scan = await new Scanner().scan(host.roots);
  const session = [...scan.sessions.values()].find((s) => s.sessionId === sessionId);
  assert.ok(session);

  // Tight single-entry budget (112 KiB vs ~360 KiB uncompacted raw footprint) forces in-place compaction
  // while keeping the latest 4 recent turns full in RAM!
  const compactReader = new ConversationReader({
    maxSingleEntryBytes: 112 * 1024,
    maxCacheBytes: 224 * 1024,
    compactRetainTailTurns: 4,
  });
  const coldReader = new ConversationReader();

  // 1. Initial live poll (desc, limit 4): compacted & cached under 112 KiB with 0 range hydrations!
  const page1 = ConversationOutputSchema.parse(
    await compactReader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 4 })),
  );
  const coldPage1 = ConversationOutputSchema.parse(
    await coldReader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 4 })),
  );
  assert.deepEqual(page1, coldPage1);
  const st1 = compactReader.getStats();
  assert.equal(st1.fullParses, 1);
  assert.equal(st1.cachedEntries, 1);
  assert.equal(st1.compactedEntries, 1);
  assert.equal(st1.rangeHydrations, 0);
  assert.ok(st1.totalCachedBytes <= 112 * 1024, `Expected compacted entry <= 112 KiB, got ${st1.totalCachedBytes}`);

  // 2. Unchanged poll -> pure RAM cache hit (0 full parses, 0 disk reads)!
  await compactReader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 4 }));
  const st2 = compactReader.getStats();
  assert.equal(st2.cacheHits, 1);
  assert.equal(st2.fullParses, 1);
  assert.equal(st2.rangeHydrations, 0);

  // 3. EOF append 2 turns -> incremental append with 0 full reparses, still cached <= 112 KiB!
  await appendFile(
    txPath,
    jsonl([
      {
        type: "user",
        uuid: "cu-12",
        sessionId,
        timestamp: "2026-02-01T10:20:00Z",
        message: { role: "user", content: "Appended live user prompt" },
      },
      {
        type: "assistant",
        uuid: "ca-12",
        sessionId,
        requestId: "cr-12",
        timestamp: "2026-02-01T10:20:05Z",
        message: { id: "cm-12", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Appended live reply" }] },
      },
    ]),
  );
  const afterAppend = ConversationOutputSchema.parse(
    await compactReader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 4 })),
  );
  assert.equal(afterAppend.totalTurns, 26);
  assert.equal(afterAppend.turns[0].text, "Appended live reply");
  const st3 = compactReader.getStats();
  assert.equal(st3.fullParses, 1);
  assert.equal(st3.incrementalAppends, 1);
  assert.equal(st3.cachedEntries, 1);
  assert.equal(st3.rangeHydrations, 0);
  assert.ok(st3.totalCachedBytes <= 112 * 1024);

  // 4. Scrollback into older compacted turns (turns 3..0) hydrates ONLY that byte range (0 full reparses!) and matches cold parse!
  const coldOlder = ConversationOutputSchema.parse(
    await new ConversationReader().read(
      session,
      ConversationInputSchema.parse({ key: session.key, order: "desc", beforeTurnIndex: 4, limit: 4 }),
    ),
  );
  const compactOlder = ConversationOutputSchema.parse(
    await compactReader.read(
      session,
      ConversationInputSchema.parse({ key: session.key, order: "desc", beforeTurnIndex: 4, limit: 4 }),
    ),
  );
  assert.deepEqual(compactOlder, coldOlder);
  assert.equal(compactReader.getStats().fullParses, 1);
  assert.ok(compactReader.getStats().rangeHydrations >= 1);

  // 5. readSteps & readContent ("Show All") on compacted turn 1's >5 KiB tool output work identically to cold parse!
  const turn1 = compactOlder.turns.find((x) => x.turnIndex === 1);
  assert.ok(turn1);
  const turn1Steps = ConversationStepsOutputSchema.parse(
    await compactReader.readSteps(
      session,
      ConversationStepsInputSchema.parse({
        key: session.key,
        turnId: turn1.id,
        revision: afterAppend.revision,
        generation: afterAppend.generation,
        turnRevision: turn1.turnRevision,
      }),
    ),
  );
  assert.equal(turn1Steps.staleRevision, false);
  assert.equal(turn1Steps.steps.length, 1);
  assert.equal(turn1Steps.steps[0].outputTruncated, true);

  const turn1Expanded = ConversationContentOutputSchema.parse(
    await compactReader.readContent(
      session,
      ConversationContentInputSchema.parse({
        key: session.key,
        turnId: turn1.id,
        stepId: turn1Steps.steps[0].id,
        field: "output",
        revision: afterAppend.revision,
        generation: afterAppend.generation,
        turnRevision: turn1.turnRevision,
      }),
    ),
  );
  assert.equal(turn1Expanded.staleRevision, false);
  assert.equal(turn1Expanded.content, longOutput0);
  assert.equal(compactReader.getStats().fullParses, 1);

  // 6. Search query targeting a compacted older turn still finds it accurately without full reparse!
  const searchRes = ConversationOutputSchema.parse(
    await compactReader.read(
      session,
      ConversationInputSchema.parse({ key: session.key, search: "UNIQUE_TOKEN_PAIR_0", limit: 10 }),
    ),
  );
  assert.equal(searchRes.matchedTurns, 1);
  assert.equal(searchRes.turns[0].turnIndex, 1);
  assert.equal(compactReader.getStats().fullParses, 1);
});

it("includes durationMs and token counts in turnRevision/cursorAnchorHash and expands standalone Codex CommandExecution >4 KiB args", async (t) => {
  const host = await makeHost("conv-r5-rev-and-codex-cmd");
  t.after(host.cleanup);

  // 1. R5-Bug #2: Editing Claude `turn_duration.durationMs` or token counts changes turnRevision & invalidates cursorAnchorHash!
  const claudeId = randomUUID();
  const makeClaudeRecords = (durationMs: number, outputTokens: number) => [
    {
      type: "user",
      uuid: "u-0",
      sessionId: claudeId,
      timestamp: "2026-02-01T10:00:00Z",
      message: { role: "user", content: "Immutable first line prompt" },
    },
    {
      type: "assistant",
      uuid: "a-0",
      sessionId: claudeId,
      requestId: "r-0",
      timestamp: "2026-02-01T10:00:05Z",
      message: {
        id: "m-0",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "Fixed assistant answer" }],
        usage: { input_tokens: 200, cache_read_input_tokens: 50, cache_creation_input_tokens: 10, output_tokens: outputTokens },
      },
    },
    {
      type: "system",
      subtype: "turn_duration",
      uuid: "td-0",
      timestamp: "2026-02-01T10:00:06Z",
      durationMs,
    },
    {
      type: "user",
      uuid: "u-1",
      sessionId: claudeId,
      timestamp: "2026-02-01T10:01:00Z",
      message: { role: "user", content: "Second prompt" },
    },
    {
      type: "assistant",
      uuid: "a-1",
      sessionId: claudeId,
      requestId: "r-1",
      timestamp: "2026-02-01T10:01:05Z",
      message: { id: "m-1", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Second reply" }] },
    },
  ];
  const claudePath = await writeTranscript(host, "work-app", claudeId, makeClaudeRecords(1_500, 40));
  const svc1 = manager(host);
  const { keys: k1 } = await svc1.listMatchingKeys(listQuery());
  const claudeKey = k1.find((k) => k.endsWith(claudeId));
  assert.ok(claudeKey);

  const pageInitial = ConversationOutputSchema.parse(
    await svc1.conversation(ConversationInputSchema.parse({ key: claudeKey, order: "desc", limit: 2 })),
  );
  assert.equal(pageInitial.nextBeforeTurnIndex, 2);
  assert.ok(pageInitial.nextBeforeAnchorHash);
  const fullInitial = ConversationOutputSchema.parse(
    await svc1.conversation(ConversationInputSchema.parse({ key: claudeKey, order: "asc", limit: 10 })),
  );
  const revInitial = fullInitial.turns[1].turnRevision;
  assert.equal(fullInitial.turns[1].durationMs, 1_500);

  // Edit ONLY durationMs (1500 -> 4200) on turn 1 while keeping line 1 & generation identical!
  await writeFile(claudePath, jsonl(makeClaudeRecords(4_200, 40)));
  const bumpDur = new Date(Date.now() + 2_000);
  await utimes(claudePath, bumpDur, bumpDur);
  const svcDur = manager(host);
  await svcDur.listMatchingKeys(listQuery());
  const fullAfterDur = ConversationOutputSchema.parse(
    await svcDur.conversation(ConversationInputSchema.parse({ key: claudeKey, order: "asc", limit: 10 })),
  );
  assert.equal(fullAfterDur.turns[1].durationMs, 4_200);
  assert.notEqual(fullAfterDur.turns[1].turnRevision, revInitial);
  const staleAfterDur = ConversationOutputSchema.parse(
    await svcDur.conversation(
      ConversationInputSchema.parse({
        key: claudeKey,
        order: "desc",
        limit: 2,
        beforeTurnIndex: pageInitial.nextBeforeTurnIndex ?? undefined,
        cursorAnchorHash: pageInitial.nextBeforeAnchorHash ?? undefined,
        revision: pageInitial.revision,
        generation: pageInitial.generation,
      }),
    ),
  );
  assert.equal(staleAfterDur.generation, pageInitial.generation);
  assert.equal(staleAfterDur.staleRevision, true);

  // Edit ONLY output_tokens (40 -> 99) on turn 1 -> turnRevision changes again!
  await writeFile(claudePath, jsonl(makeClaudeRecords(4_200, 99)));
  const bumpTok = new Date(Date.now() + 4_000);
  await utimes(claudePath, bumpTok, bumpTok);
  const svcTok = manager(host);
  await svcTok.listMatchingKeys(listQuery());
  const fullAfterTok = ConversationOutputSchema.parse(
    await svcTok.conversation(ConversationInputSchema.parse({ key: claudeKey, order: "asc", limit: 10 })),
  );
  assert.equal(fullAfterTok.turns[1].tokens?.output, 99);
  assert.notEqual(fullAfterTok.turns[1].turnRevision, fullAfterDur.turns[1].turnRevision);

  // 2. R5-Bug #4: Standalone Codex CommandExecution with >4 KiB command registers disk ContentLocator for full "Show All"!
  const codexId = randomUUID();
  const longCommand = `python3 -c "${"x = 1; ".repeat(800)}print('DONE_LONG_CODEX_CMD')"`;
  assert.ok(longCommand.length > 4096);
  const rolloutPath = join(host.codex, "sessions", "2026", "02", "01", `rollout-2026-02-01T15-00-00-${codexId}.jsonl`);
  await writeFileDeep(
    rolloutPath,
    jsonl([
      { type: "session_meta", timestamp: "2026-02-01T15:00:00Z", payload: { id: codexId, cwd: "/work/app" } },
      { type: "event_msg", timestamp: "2026-02-01T15:00:01Z", payload: { type: "user_message", message: "Run long command" } },
      {
        type: "event_msg",
        timestamp: "2026-02-01T15:00:02Z",
        payload: {
          type: "item_completed",
          started_at_ms: 1000,
          completed_at_ms: 1500,
          item: {
            type: "CommandExecution",
            cwd: "/work/app",
            command: longCommand,
            exit_code: 0,
            status: "completed",
            aggregated_output: "DONE_LONG_CODEX_CMD\n",
          },
        },
      },
    ]),
  );

  const svcCodex = manager(host);
  const { keys: codexKeys } = await svcCodex.listMatchingKeys(listQuery());
  const codexKey = codexKeys.find((k) => k.endsWith(codexId));
  assert.ok(codexKey);

  const codexConv = ConversationOutputSchema.parse(
    await svcCodex.conversation(ConversationInputSchema.parse({ key: codexKey, order: "asc", limit: 10 })),
  );
  const cmdTurn = codexConv.turns[1];
  assert.ok(cmdTurn);
  assert.equal(cmdTurn.steps.length, 1);
  assert.equal(cmdTurn.steps[0].argsTruncated, true);
  assert.equal(cmdTurn.steps[0].argsPreview?.length, 4096);

  const expandedArgs = ConversationContentOutputSchema.parse(
    await svcCodex.conversationContent(
      ConversationContentInputSchema.parse({
        key: codexKey,
        turnId: cmdTurn.id,
        stepId: cmdTurn.steps[0].id,
        field: "args",
        revision: codexConv.revision,
        generation: codexConv.generation,
        turnRevision: cmdTurn.turnRevision,
      }),
    ),
  );
  assert.equal(expandedArgs.staleRevision, false);
  assert.equal(expandedArgs.content, `cwd: /work/app\n$ ${longCommand}`);
  assert.ok(expandedArgs.content.length > 5000);
});

it("remaps shifted hydrated turn IDs/locators on combined tool_result+user lines and preserves per-turn Codex sawResponseItemMessage parity", async (t) => {
  const host = await makeHost("conv-r5-hydrate-shift-codex-dedup");
  t.after(host.cleanup);

  // 1. Isolated compacted Claude `user` turn whose single JSONL line carries BOTH `tool_result` + >64 KiB text:
  //    hydrating ONLY turn 2 emits [orphanAssistant("turn-2"), userTurn("turn-3")], which MUST remap id,
  //    turnRevision, and disk ContentLocator ("turn-3::text" -> "turn-2::text") cleanly!
  const claudeId = randomUUID();
  const hugeUserPrompt = `START_COMBINED_USER_TEXT:${"U".repeat(70_000)}:END_COMBINED_USER_TEXT`;
  assert.ok(hugeUserPrompt.length > 64 * 1024);
  await writeTranscript(host, "work-app", claudeId, [
    {
      type: "user",
      uuid: "u-0",
      sessionId: claudeId,
      timestamp: "2026-02-01T16:00:00Z",
      message: { role: "user", content: "Initial prompt" },
    },
    {
      type: "assistant",
      uuid: "a-0",
      sessionId: claudeId,
      requestId: "r-0",
      timestamp: "2026-02-01T16:00:01Z",
      message: {
        id: "m-0",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "tool_use", id: "tool-combo", name: "Bash", input: { command: "echo hi" } }],
      },
    },
    // Single combined user JSONL record: tool_result for turn 1 + >64 KiB user prompt starting turn 2!
    {
      type: "user",
      uuid: "u-combo",
      sessionId: claudeId,
      timestamp: "2026-02-01T16:00:02Z",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tool-combo", content: "ORPHAN_TOOL_RESULT_PAYLOAD" },
          { type: "text", text: hugeUserPrompt },
        ],
      },
    },
    {
      type: "assistant",
      uuid: "a-1",
      sessionId: claudeId,
      requestId: "r-1",
      timestamp: "2026-02-01T16:00:03Z",
      message: { id: "m-1", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Reply after combo" }] },
    },
    {
      type: "user",
      uuid: "u-2",
      sessionId: claudeId,
      timestamp: "2026-02-01T16:00:04Z",
      message: { role: "user", content: "Tail prompt" },
    },
    {
      type: "assistant",
      uuid: "a-2",
      sessionId: claudeId,
      requestId: "r-2",
      timestamp: "2026-02-01T16:00:05Z",
      message: { id: "m-2", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Tail reply" }] },
    },
  ]);

  const scan1 = await new Scanner().scan(host.roots);
  const claudeSession = [...scan1.sessions.values()].find((s) => s.sessionId === claudeId);
  assert.ok(claudeSession);

  const compactClaude = new ConversationReader({
    maxSingleEntryBytes: 32 * 1024,
    maxCacheBytes: 64 * 1024,
    compactRetainTailTurns: 2,
  });
  const coldClaude = new ConversationReader();

  // Warm cache & force compaction of turns 0..3 (turn 2 alone is ~260 KiB > 32 KiB!).
  await compactClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "desc", limit: 2 }));
  assert.equal(compactClaude.getStats().compactedEntries, 1);

  // Hydrate ONLY isolated compacted turn 2 (offset=2, limit=1, asc)!
  const hydratedTurn2Page = ConversationOutputSchema.parse(
    await compactClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "asc", offset: 2, limit: 1 })),
  );
  const coldTurn2Page = ConversationOutputSchema.parse(
    await coldClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "asc", offset: 2, limit: 1 })),
  );
  assert.deepEqual(hydratedTurn2Page, coldTurn2Page);
  const turn2 = hydratedTurn2Page.turns[0];
  assert.equal(turn2.id, "turn-2");
  assert.equal(turn2.turnIndex, 2);
  assert.equal(turn2.role, "user");
  assert.equal(turn2.textTruncated, true);

  // Expanding compacted turn 2's full >64 KiB text MUST succeed with remapped locator & exact turnRevision!
  const expandedTurn2 = ConversationContentOutputSchema.parse(
    await compactClaude.readContent(
      claudeSession,
      ConversationContentInputSchema.parse({
        key: claudeSession.key,
        turnId: turn2.id,
        field: "text",
        revision: hydratedTurn2Page.revision,
        generation: hydratedTurn2Page.generation,
        turnRevision: turn2.turnRevision,
      }),
    ),
  );
  assert.equal(expandedTurn2.staleRevision, false);
  assert.equal(expandedTurn2.content, hugeUserPrompt);

  // 2. Codex rollout with repeated `event_msg: user_message` ("continue") BEFORE a later `response_item: message`:
  //    hydrating compacted early turns MUST use per-turn `priorSawResponseItemMessage: false` (not EOF `true`)!
  const codexId = randomUUID();
  const rolloutPath = join(host.codex, "sessions", "2026", "02", "01", `rollout-2026-02-01T16-10-00-${codexId}.jsonl`);
  await writeFileDeep(
    rolloutPath,
    jsonl([
      { type: "session_meta", timestamp: "2026-02-01T16:10:00Z", payload: { id: codexId, cwd: "/work/app" } },
      { type: "event_msg", timestamp: "2026-02-01T16:10:01Z", payload: { type: "user_message", message: "continue" } },
      { type: "event_msg", timestamp: "2026-02-01T16:10:02Z", payload: { type: "agent_message", message: `Reply 1: ${"A".repeat(16_000)}` } },
      { type: "event_msg", timestamp: "2026-02-01T16:10:03Z", payload: { type: "user_message", message: "continue" } },
      { type: "event_msg", timestamp: "2026-02-01T16:10:04Z", payload: { type: "agent_message", message: `Reply 2: ${"B".repeat(16_000)}` } },
      {
        type: "response_item",
        timestamp: "2026-02-01T16:10:05Z",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Later response_item prompt" }] },
      },
      {
        type: "response_item",
        timestamp: "2026-02-01T16:10:06Z",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Short final reply" }] },
      },
    ]),
  );

  const scan2 = await new Scanner().scan(host.roots);
  const codexSession = [...scan2.sessions.values()].find((s) => s.sessionId === codexId);
  assert.ok(codexSession);

  const compactCodex = new ConversationReader({
    maxSingleEntryBytes: 32 * 1024,
    maxCacheBytes: 64 * 1024,
    compactRetainTailTurns: 2,
  });
  const coldCodex = new ConversationReader();

  await compactCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 2 }));
  assert.equal(compactCodex.getStats().compactedEntries, 1);

  const hydratedEarly = ConversationOutputSchema.parse(
    await compactCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "asc", limit: 4 })),
  );
  const coldEarly = ConversationOutputSchema.parse(
    await coldCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "asc", limit: 4 })),
  );
  assert.deepEqual(hydratedEarly, coldEarly);
  assert.equal(hydratedEarly.turns[0].text, "continue");
  assert.equal(hydratedEarly.turns[2].text, "continue");
});

it("triggers clean byte-0 reparse for warm/cold parity when a late tool result targets an older compacted turn (Claude & Codex)", async (t) => {
  const host = await makeHost("conv-r6-late-tool-result-compacted");
  t.after(host.cleanup);

  // 1. Claude: Turn 1 leaves `tool_use("late-claude-1")` unresolved, gets compacted under 32 KiB,
  //    then an appended `tool_result("late-claude-1")` arrives at EOF.
  const claudeId = randomUUID();
  const claudePath = join(host.claude, "projects", "-work-late", `${claudeId}.jsonl`);
  const claudeRecords: object[] = [
    {
      type: "user",
      uuid: "lc-u0",
      sessionId: claudeId,
      timestamp: "2026-02-01T17:00:00Z",
      message: { role: "user", content: "Start long async tool" },
    },
    {
      type: "assistant",
      uuid: "lc-a0",
      sessionId: claudeId,
      requestId: "lc-r0",
      timestamp: "2026-02-01T17:00:01Z",
      message: {
        id: "lc-m0",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [
          { type: "tool_use", id: "late-claude-1", name: "Bash", input: { command: "sleep 60 && echo done" } },
          { type: "text", text: `Started async job: ${"A".repeat(16_000)}` },
        ],
      },
    },
  ];
  for (let i = 1; i <= 2; i += 1) {
    claudeRecords.push(
      {
        type: "user",
        uuid: `lc-u${i}`,
        sessionId: claudeId,
        timestamp: `2026-02-01T17:0${i}:00Z`,
        message: { role: "user", content: `Follow-up ${i}` },
      },
      {
        type: "assistant",
        uuid: `lc-a${i}`,
        sessionId: claudeId,
        requestId: `lc-r${i}`,
        timestamp: `2026-02-01T17:0${i}:02Z`,
        message: {
          id: `lc-m${i}`,
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: `Heavy filler ${i}: ${"B".repeat(16_000)}` }],
        },
      },
    );
  }
  claudeRecords.push(
    {
      type: "user",
      uuid: "lc-utail",
      sessionId: claudeId,
      timestamp: "2026-02-01T17:05:00Z",
      message: { role: "user", content: "Short tail question" },
    },
    {
      type: "assistant",
      uuid: "lc-atail",
      sessionId: claudeId,
      requestId: "lc-rtail",
      timestamp: "2026-02-01T17:05:02Z",
      message: {
        id: "lc-mtail",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "Short tail answer" }],
      },
    },
  );
  await writeFileDeep(claudePath, jsonl(claudeRecords));

  const scan1 = await new Scanner().scan(host.roots);
  const claudeSession = [...scan1.sessions.values()].find((s) => s.sessionId === claudeId);
  assert.ok(claudeSession);

  const warmClaude = new ConversationReader({
    maxSingleEntryBytes: 32 * 1024,
    maxCacheBytes: 64 * 1024,
    compactRetainTailTurns: 2,
  });
  await warmClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "desc", limit: 2 }));
  assert.equal(warmClaude.getStats().compactedEntries, 1);
  assert.equal(warmClaude.getStats().fullParses, 1);

  await appendFile(
    claudePath,
    jsonl([
      {
        type: "user",
        uuid: "lc-late-res",
        sessionId: claudeId,
        timestamp: "2026-02-01T17:06:00Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "late-claude-1", content: "LATE_CLAUDE_RESOLVED_OUTPUT" }],
        },
      },
    ]),
  );

  const warmTailClaude = ConversationOutputSchema.parse(
    await warmClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "desc", limit: 2 })),
  );
  const coldClaude = new ConversationReader();
  const coldTailClaude = ConversationOutputSchema.parse(
    await coldClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "desc", limit: 2 })),
  );
  assert.deepEqual(warmTailClaude, coldTailClaude);
  assert.equal(warmTailClaude.turns[0].steps.length, 0);
  assert.equal(warmClaude.getStats().fullParses, 2);

  const warmTurn1Claude = ConversationOutputSchema.parse(
    await warmClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  const coldTurn1Claude = ConversationOutputSchema.parse(
    await coldClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  assert.deepEqual(warmTurn1Claude, coldTurn1Claude);
  assert.equal(warmTurn1Claude.turns[0].steps[0].outputPreview, "LATE_CLAUDE_RESOLVED_OUTPUT");

  // 2. Codex: Turn 1 leaves `function_call("late-codex-1")` unresolved, gets compacted under 32 KiB,
  //    then an appended `function_call_output("late-codex-1")` arrives at EOF.
  const codexId = randomUUID();
  const codexPath = join(host.codex, "sessions", "2026", "02", "01", `rollout-2026-02-01T17-10-00-${codexId}.jsonl`);
  const codexRecords: object[] = [
    { type: "session_meta", timestamp: "2026-02-01T17:10:00Z", payload: { id: codexId, cwd: "/work/late" } },
    { type: "response_item", timestamp: "2026-02-01T17:10:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Start Codex job" }] } },
    { type: "response_item", timestamp: "2026-02-01T17:10:02Z", payload: { type: "function_call", call_id: "late-codex-1", name: "shell", arguments: '{"cmd":"sleep 30"}' } },
    { type: "response_item", timestamp: "2026-02-01T17:10:03Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Running job: ${"C".repeat(16_000)}` }] } },
    { type: "response_item", timestamp: "2026-02-01T17:10:04Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Middle prompt" }] } },
    { type: "response_item", timestamp: "2026-02-01T17:10:05Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Middle reply: ${"D".repeat(16_000)}` }] } },
    { type: "response_item", timestamp: "2026-02-01T17:10:06Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Tail prompt" }] } },
    { type: "response_item", timestamp: "2026-02-01T17:10:07Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Tail reply" }] } },
  ];
  await writeFileDeep(codexPath, jsonl(codexRecords));

  const scan2 = await new Scanner().scan(host.roots);
  const codexSession = [...scan2.sessions.values()].find((s) => s.sessionId === codexId);
  assert.ok(codexSession);

  const warmCodex = new ConversationReader({
    maxSingleEntryBytes: 32 * 1024,
    maxCacheBytes: 64 * 1024,
    compactRetainTailTurns: 2,
  });
  await warmCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 2 }));
  assert.equal(warmCodex.getStats().compactedEntries, 1);
  assert.equal(warmCodex.getStats().fullParses, 1);

  await appendFile(
    codexPath,
    jsonl([
      {
        type: "response_item",
        timestamp: "2026-02-01T17:10:20Z",
        payload: { type: "function_call_output", call_id: "late-codex-1", output: "LATE_CODEX_RESOLVED_OUTPUT" },
      },
    ]),
  );

  const warmTailCodex = ConversationOutputSchema.parse(
    await warmCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 2 })),
  );
  const coldCodex = new ConversationReader();
  const coldTailCodex = ConversationOutputSchema.parse(
    await coldCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 2 })),
  );
  assert.deepEqual(warmTailCodex, coldTailCodex);
  assert.equal(warmTailCodex.turns[0].steps.length, 0);
  assert.equal(warmCodex.getStats().fullParses, 2);

  const warmTurn1Codex = ConversationOutputSchema.parse(
    await warmCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  const coldTurn1Codex = ConversationOutputSchema.parse(
    await coldCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  assert.deepEqual(warmTurn1Codex, coldTurn1Codex);
  assert.equal(warmTurn1Codex.turns[0].steps[0].outputPreview, "LATE_CODEX_RESOLVED_OUTPUT");
});

it("prevents isolated hydration of Turn B from misattributing an earlier Turn A late tool result interleaved in Turn B byte span", async (t) => {
  const host = await makeHost("conv-r6-interleaved-ab-hydration");
  t.after(host.cleanup);

  // 1. Claude A/B interleaved repro:
  //    Turn 1 (A) emits `tool_use("cross-claude-A")`. Turn 3 (B) runs its own tool, then
  //    `tool_result("cross-claude-A")` lands inside Turn 3's byte span before Turn 3 finishes.
  const claudeId = randomUUID();
  const claudePath = join(host.claude, "projects", "-work-interleaved", `${claudeId}.jsonl`);
  await writeFileDeep(
    claudePath,
    jsonl([
      {
        type: "user",
        uuid: "ab-u0",
        sessionId: claudeId,
        timestamp: "2026-02-01T18:00:00Z",
        message: { role: "user", content: "Prompt A" },
      },
      {
        type: "assistant",
        uuid: "ab-a0",
        sessionId: claudeId,
        requestId: "ab-r0",
        timestamp: "2026-02-01T18:00:01Z",
        message: {
          id: "ab-m0",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [
            { type: "tool_use", id: "cross-claude-A", name: "Bash", input: { command: "echo from-A" } },
            { type: "text", text: `Turn A body: ${"A".repeat(14_000)}` },
          ],
        },
      },
      {
        type: "user",
        uuid: "ab-u1",
        sessionId: claudeId,
        timestamp: "2026-02-01T18:00:02Z",
        message: { role: "user", content: "Prompt B" },
      },
      {
        type: "assistant",
        uuid: "ab-a1-1",
        sessionId: claudeId,
        requestId: "ab-r1-1",
        timestamp: "2026-02-01T18:00:03Z",
        message: {
          id: "ab-m1-1",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [
            { type: "tool_use", id: "own-claude-B", name: "Read", input: { file_path: "/src/b.ts" } },
          ],
        },
      },
      {
        type: "user",
        uuid: "ab-tr-b",
        sessionId: claudeId,
        timestamp: "2026-02-01T18:00:04Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "own-claude-B", content: "OWN_B_OUTPUT" }],
        },
      },
      // Interleaved late tool_result for Turn A (turnIndex 1) inside Turn B's (turnIndex 3) byte span!
      {
        type: "user",
        uuid: "ab-tr-a-late",
        sessionId: claudeId,
        timestamp: "2026-02-01T18:00:05Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "cross-claude-A", content: "BELONGS_TO_TURN_A" }],
        },
      },
      {
        type: "assistant",
        uuid: "ab-a1-2",
        sessionId: claudeId,
        requestId: "ab-r1-2",
        timestamp: "2026-02-01T18:00:06Z",
        message: {
          id: "ab-m1-2",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: `Turn B done: ${"B".repeat(14_000)}` }],
        },
      },
      {
        type: "user",
        uuid: "ab-u2",
        sessionId: claudeId,
        timestamp: "2026-02-01T18:00:07Z",
        message: { role: "user", content: "Tail user" },
      },
      {
        type: "assistant",
        uuid: "ab-a2",
        sessionId: claudeId,
        requestId: "ab-r2",
        timestamp: "2026-02-01T18:00:08Z",
        message: {
          id: "ab-m2",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "Tail reply" }],
        },
      },
    ]),
  );

  const scan1 = await new Scanner().scan(host.roots);
  const claudeSession = [...scan1.sessions.values()].find((s) => s.sessionId === claudeId);
  assert.ok(claudeSession);

  const compactClaude = new ConversationReader({
    maxSingleEntryBytes: 32 * 1024,
    maxCacheBytes: 64 * 1024,
    compactRetainTailTurns: 2,
  });
  const coldClaude = new ConversationReader();
  await compactClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "desc", limit: 2 }));
  assert.equal(compactClaude.getStats().compactedEntries, 1);

  // Hydrate ONLY Turn 3 (Turn B) in isolation: MUST skip `cross-claude-A` cleanly and match cold parse!
  const warmTurnB = ConversationOutputSchema.parse(
    await compactClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "asc", afterTurnIndex: 2, limit: 1 })),
  );
  const coldTurnB = ConversationOutputSchema.parse(
    await coldClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "asc", afterTurnIndex: 2, limit: 1 })),
  );
  assert.deepEqual(warmTurnB, coldTurnB);
  assert.equal(warmTurnB.turns[0].steps.length, 1);
  assert.equal(warmTurnB.turns[0].steps[0].name, "Read");
  assert.equal(warmTurnB.turns[0].steps[0].outputPreview, "OWN_B_OUTPUT");

  // Hydrate isolated Turn 1 (Turn A) AND combined range [0..3]: both match cold parse 100%!
  const warmTurnA = ConversationOutputSchema.parse(
    await compactClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  const coldTurnA = ConversationOutputSchema.parse(
    await coldClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  assert.deepEqual(warmTurnA, coldTurnA);
  assert.equal(warmTurnA.turns[0].steps[0].outputPreview, "BELONGS_TO_TURN_A");

  // 2. Codex A/B interleaved repro:
  const codexId = randomUUID();
  const codexPath = join(host.codex, "sessions", "2026", "02", "01", `rollout-2026-02-01T18-10-00-${codexId}.jsonl`);
  await writeFileDeep(
    codexPath,
    jsonl([
      { type: "session_meta", timestamp: "2026-02-01T18:10:00Z", payload: { id: codexId, cwd: "/work/ab" } },
      { type: "response_item", timestamp: "2026-02-01T18:10:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex A" }] } },
      { type: "response_item", timestamp: "2026-02-01T18:10:02Z", payload: { type: "function_call", call_id: "cross-codex-A", name: "shell", arguments: '{"cmd":"echo A"}' } },
      { type: "response_item", timestamp: "2026-02-01T18:10:03Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Codex A body: ${"C".repeat(14_000)}` }] } },
      { type: "response_item", timestamp: "2026-02-01T18:10:04Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex B" }] } },
      { type: "response_item", timestamp: "2026-02-01T18:10:05Z", payload: { type: "function_call", call_id: "own-codex-B", name: "read_file", arguments: '{"path":"b.ts"}' } },
      { type: "response_item", timestamp: "2026-02-01T18:10:06Z", payload: { type: "function_call_output", call_id: "own-codex-B", output: "CODEX_OWN_B" } },
      // Interleaved late output for Turn A inside Turn B's byte span!
      { type: "response_item", timestamp: "2026-02-01T18:10:07Z", payload: { type: "function_call_output", call_id: "cross-codex-A", output: "CODEX_FOR_TURN_A" } },
      { type: "response_item", timestamp: "2026-02-01T18:10:08Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Codex B body: ${"D".repeat(14_000)}` }] } },
      { type: "response_item", timestamp: "2026-02-01T18:10:09Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex tail" }] } },
      { type: "response_item", timestamp: "2026-02-01T18:10:10Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Codex tail done" }] } },
    ]),
  );

  const scan2 = await new Scanner().scan(host.roots);
  const codexSession = [...scan2.sessions.values()].find((s) => s.sessionId === codexId);
  assert.ok(codexSession);

  const compactCodex = new ConversationReader({
    maxSingleEntryBytes: 32 * 1024,
    maxCacheBytes: 64 * 1024,
    compactRetainTailTurns: 2,
  });
  const coldCodex = new ConversationReader();
  await compactCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 2 }));
  assert.equal(compactCodex.getStats().compactedEntries, 1);

  const warmCodexB = ConversationOutputSchema.parse(
    await compactCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "asc", afterTurnIndex: 2, limit: 1 })),
  );
  const coldCodexB = ConversationOutputSchema.parse(
    await coldCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "asc", afterTurnIndex: 2, limit: 1 })),
  );
  assert.deepEqual(warmCodexB, coldCodexB);
  assert.equal(warmCodexB.turns[0].steps.length, 1);
  assert.equal(warmCodexB.turns[0].steps[0].name, "read_file");
  assert.equal(warmCodexB.turns[0].steps[0].outputPreview, "CODEX_OWN_B");
});

it("compacts older step previews inside a single huge open turn under budget while preserving exact read, readSteps, readContent, search, and incremental appends", async (t) => {
  const host = await makeHost("conv-r6-huge-open-turn-step-compaction");
  t.after(host.cleanup);

  const sessionId = randomUUID();
  const txPath = join(host.claude, "projects", "-work-huge-open", `${sessionId}.jsonl`);
  const records: object[] = [
    {
      type: "user",
      uuid: "ho-u0",
      sessionId,
      timestamp: "2026-02-01T19:00:00Z",
      message: { role: "user", content: "Run 80 heavy tool calls in a single open turn" },
    },
  ];
  let expectedStep12Output = "";
  let expectedStep15Arg = "";
  for (let i = 0; i < 80; i += 1) {
    const id = `ho-tool-${i}`;
    const argPayload = `ARG_${i}_${i === 15 ? "STEP_ARGS_015_" : ""}${"X".repeat(3500)}`;
    const outPayload = `OUT_${i}_${i === 12 ? "STEP_NEEDLE_012_" : ""}${"Y".repeat(4500)}`;
    if (i === 12) expectedStep12Output = outPayload;
    if (i === 15) expectedStep15Arg = JSON.stringify({ payload: argPayload }, null, 2);
    records.push(
      {
        type: "assistant",
        uuid: `ho-a-${i}`,
        sessionId,
        requestId: `ho-r-${i}`,
        timestamp: `2026-02-01T19:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
        message: {
          id: `ho-m-${i}`,
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "tool_use", id, name: "Bash", input: { payload: argPayload } }],
        },
      },
      {
        type: "user",
        uuid: `ho-tr-${i}`,
        sessionId,
        timestamp: `2026-02-01T19:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: id, content: outPayload }],
        },
      },
    );
  }
  await writeFileDeep(txPath, jsonl(records));

  const scan = await new Scanner().scan(host.roots);
  const session = [...scan.sessions.values()].find((s) => s.sessionId === sessionId);
  assert.ok(session);

  // Raw single open turn with 80 steps (~2.5 MiB) far exceeds 960 KiB; step compaction steps down (40 -> 16, keeping
  // 6 head + 16 tail steps full while compacting middle steps 6..63) so it stays cached <= 960 KiB with 0 head hydrations!
  const compactReader = new ConversationReader({
    maxSingleEntryBytes: 960 * 1024,
    maxCacheBytes: 1920 * 1024,
    compactRetainTailTurns: 4,
  });
  const coldReader = new ConversationReader();

  // 1. Initial read: compacted & cached under 960 KiB with 100% parity to cold parse!
  const warmPage = ConversationOutputSchema.parse(
    await compactReader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 5, maxInlineSteps: 6 })),
  );
  const coldPage = ConversationOutputSchema.parse(
    await coldReader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 5, maxInlineSteps: 6 })),
  );
  assert.deepEqual(warmPage, coldPage);
  assert.equal(warmPage.totalTurns, 2);
  assert.equal(warmPage.totalSteps, 80);
  const st1 = compactReader.getStats();
  assert.equal(st1.fullParses, 1);
  assert.equal(st1.cachedEntries, 1);
  assert.equal(st1.compactedEntries, 1);
  assert.equal(st1.stepHydrations, 0);
  assert.ok(st1.totalCachedBytes <= 960 * 1024, `Expected compacted open turn <= 960 KiB, got ${st1.totalCachedBytes}`);

  // 2. Unchanged poll -> RAM cache hit (0 full reparses, 0 step hydrations)!
  await compactReader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 5, maxInlineSteps: 6 }));
  assert.equal(compactReader.getStats().cacheHits, 1);
  assert.equal(compactReader.getStats().fullParses, 1);
  assert.equal(compactReader.getStats().stepHydrations, 0);

  // 3. Append 1 more step to the SAME open turn -> incremental append with 0 full reparses!
  await appendFile(
    txPath,
    jsonl([
      {
        type: "assistant",
        uuid: "ho-a-80",
        sessionId,
        requestId: "ho-r-80",
        timestamp: "2026-02-01T19:02:00Z",
        message: {
          id: "ho-m-80",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "tool_use", id: "ho-tool-80", name: "Bash", input: { payload: `NEW_80_${"Z".repeat(3500)}` } }],
        },
      },
      {
        type: "user",
        uuid: "ho-tr-80",
        sessionId,
        timestamp: "2026-02-01T19:02:01Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "ho-tool-80", content: `NEW_OUT_80_${"W".repeat(4500)}` }],
        },
      },
    ]),
  );
  const afterAppend = ConversationOutputSchema.parse(
    await compactReader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 5, maxInlineSteps: 6 })),
  );
  const coldAfterAppend = ConversationOutputSchema.parse(
    await new ConversationReader().read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 5, maxInlineSteps: 6 })),
  );
  assert.deepEqual(afterAppend, coldAfterAppend);
  assert.equal(afterAppend.totalSteps, 81);
  assert.equal(compactReader.getStats().fullParses, 1);
  assert.equal(compactReader.getStats().incrementalAppends, 1);
  assert.equal(compactReader.getStats().cachedEntries, 1);
  assert.ok(compactReader.getStats().totalCachedBytes <= 960 * 1024);

  // 4. readSteps on compacted middle steps (10..19) hydrates cleanly from disk & matches cold parse 100%!
  const openTurn = afterAppend.turns[0];
  const warmStepsMid = ConversationStepsOutputSchema.parse(
    await compactReader.readSteps(
      session,
      ConversationStepsInputSchema.parse({
        key: session.key,
        turnId: openTurn.id,
        offset: 10,
        limit: 10,
        revision: afterAppend.revision,
        generation: afterAppend.generation,
        turnRevision: openTurn.turnRevision,
      }),
    ),
  );
  const coldStepsMid = ConversationStepsOutputSchema.parse(
    await new ConversationReader().readSteps(
      session,
      ConversationStepsInputSchema.parse({
        key: session.key,
        turnId: openTurn.id,
        offset: 10,
        limit: 10,
        revision: afterAppend.revision,
        generation: afterAppend.generation,
        turnRevision: openTurn.turnRevision,
      }),
    ),
  );
  assert.deepEqual(warmStepsMid, coldStepsMid);
  assert.ok(compactReader.getStats().stepHydrations >= 1);

  // 5. readContent on compacted steps (#12 output >4 KiB and #15 args <4 KiB) returns exact full content!
  const step12 = warmStepsMid.steps.find((s) => s.index === 12);
  const step15 = warmStepsMid.steps.find((s) => s.index === 15);
  assert.ok(step12 && step15);
  const expandedOut12 = ConversationContentOutputSchema.parse(
    await compactReader.readContent(
      session,
      ConversationContentInputSchema.parse({
        key: session.key,
        turnId: openTurn.id,
        stepId: step12.id,
        field: "output",
        revision: afterAppend.revision,
        generation: afterAppend.generation,
        turnRevision: openTurn.turnRevision,
      }),
    ),
  );
  assert.equal(expandedOut12.staleRevision, false);
  assert.equal(expandedOut12.content, expectedStep12Output);

  const expandedArgs15 = ConversationContentOutputSchema.parse(
    await compactReader.readContent(
      session,
      ConversationContentInputSchema.parse({
        key: session.key,
        turnId: openTurn.id,
        stepId: step15.id,
        field: "args",
        revision: afterAppend.revision,
        generation: afterAppend.generation,
        turnRevision: openTurn.turnRevision,
      }),
    ),
  );
  assert.equal(expandedArgs15.staleRevision, false);
  assert.equal(expandedArgs15.content, expectedStep15Arg);

  // 6. Search targeting a needle inside compacted step #12 finds Turn 1 cleanly and caches the search result!
  const search1 = ConversationOutputSchema.parse(
    await compactReader.read(session, ConversationInputSchema.parse({ key: session.key, search: "STEP_NEEDLE_012", limit: 10, maxInlineSteps: 6 })),
  );
  assert.equal(search1.matchedTurns, 1);
  assert.equal(search1.turns[0].id, openTurn.id);
  const stepHydrationsAfterSearch1 = compactReader.getStats().stepHydrations;
  const search2 = ConversationOutputSchema.parse(
    await compactReader.read(session, ConversationInputSchema.parse({ key: session.key, search: "STEP_NEEDLE_012", limit: 10, maxInlineSteps: 6 })),
  );
  assert.equal(search2.matchedTurns, 1);
  assert.equal(compactReader.getStats().searchCacheHits, 1);
  assert.equal(compactReader.getStats().fullParses, 1);
  assert.equal(compactReader.getStats().stepHydrations, stepHydrationsAfterSearch1);
});

it("caches search matchedIndices per revision/query/role/includeThinking with 0 extra hydrations on repeated polls and invalidates on append", async (t) => {
  const host = await makeHost("conv-r6-search-cache");
  t.after(host.cleanup);

  const sessionId = randomUUID();
  const txPath = join(host.claude, "projects", "-work-search-cache", `${sessionId}.jsonl`);
  const records: object[] = [];
  for (let i = 0; i < 12; i += 1) {
    const marker = i === 0 || i === 2 || i === 11 ? "SEARCH_HIT_ALPHA" : `OTHER_${i}`;
    records.push(
      {
        type: "user",
        uuid: `sc-u${i}`,
        sessionId,
        timestamp: `2026-02-01T20:${String(i).padStart(2, "0")}:00Z`,
        message: { role: "user", content: `Prompt ${i}` },
      },
      {
        type: "assistant",
        uuid: `sc-a${i}`,
        sessionId,
        requestId: `sc-r${i}`,
        timestamp: `2026-02-01T20:${String(i).padStart(2, "0")}:02Z`,
        message: {
          id: `sc-m${i}`,
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: `${marker}: ${"P".repeat(6000)}` }],
        },
      },
    );
  }
  await writeFileDeep(txPath, jsonl(records));

  const scan = await new Scanner().scan(host.roots);
  const session = [...scan.sessions.values()].find((s) => s.sessionId === sessionId);
  assert.ok(session);

  // 12 pairs (~290 KiB raw) compact under 128 KiB (retaining 4 tail turns ~52 KiB, leaving ~76 KiB headroom for search & hydrated-turn cache).
  const reader = new ConversationReader({
    maxSingleEntryBytes: 128 * 1024,
    maxCacheBytes: 256 * 1024,
    compactRetainTailTurns: 4,
  });

  await reader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 4 }));
  assert.equal(reader.getStats().compactedEntries, 1);
  assert.equal(reader.getStats().rangeHydrations, 0);

  // Poll 1: initial search scans compacted history once and populates searchCache + bounded hydratedTurnCache.
  const poll1 = ConversationOutputSchema.parse(
    await reader.read(session, ConversationInputSchema.parse({ key: session.key, search: "SEARCH_HIT_ALPHA", order: "desc", limit: 2 })),
  );
  assert.equal(poll1.matchedTurns, 3);
  assert.deepEqual(
    poll1.turns.map((x) => x.turnIndex),
    [23, 5],
  );
  assert.equal(poll1.hasMore, true);
  const hydrationsAfterPoll1 = reader.getStats().rangeHydrations;
  assert.ok(hydrationsAfterPoll1 >= 1);

  // Poll 2 (repeated 8s poll on unchanged transcript): 0 extra hydrations, searchCacheHit!
  const poll2 = ConversationOutputSchema.parse(
    await reader.read(session, ConversationInputSchema.parse({ key: session.key, search: "  search_hit_alpha  ", order: "desc", limit: 2 })),
  );
  assert.deepEqual(poll2, poll1);
  assert.equal(reader.getStats().rangeHydrations, hydrationsAfterPoll1);
  assert.equal(reader.getStats().searchCacheHits, 1);

  // Poll 3 (page 2 cursor + asc flip for same cached search): STILL 0 extra hydrations!
  const poll3Page2 = ConversationOutputSchema.parse(
    await reader.read(
      session,
      ConversationInputSchema.parse({ key: session.key, search: "SEARCH_HIT_ALPHA", order: "desc", beforeTurnIndex: 5, limit: 2 }),
    ),
  );
  assert.equal(poll3Page2.matchedTurns, 3);
  assert.deepEqual(
    poll3Page2.turns.map((x) => x.turnIndex),
    [1],
  );
  const poll3Asc = ConversationOutputSchema.parse(
    await reader.read(session, ConversationInputSchema.parse({ key: session.key, search: "SEARCH_HIT_ALPHA", order: "asc", limit: 10 })),
  );
  assert.deepEqual(
    poll3Asc.turns.map((x) => x.turnIndex),
    [1, 5, 23],
  );
  assert.equal(reader.getStats().rangeHydrations, hydrationsAfterPoll1);
  assert.equal(reader.getStats().searchCacheHits, 3);
  assert.ok(reader.getStats().totalCachedBytes <= 128 * 1024);

  // Poll 4 (zero-match query repeated twice): 0 extra hydrations on second call!
  const miss1 = ConversationOutputSchema.parse(
    await reader.read(session, ConversationInputSchema.parse({ key: session.key, search: "NONEXISTENT_XYZ_999", limit: 10 })),
  );
  assert.equal(miss1.matchedTurns, 0);
  const hydrationsAfterMiss1 = reader.getStats().rangeHydrations;
  const miss2 = ConversationOutputSchema.parse(
    await reader.read(session, ConversationInputSchema.parse({ key: session.key, search: "NONEXISTENT_XYZ_999", limit: 10 })),
  );
  assert.equal(miss2.matchedTurns, 0);
  assert.equal(reader.getStats().rangeHydrations, hydrationsAfterMiss1);
  assert.equal(reader.getStats().searchCacheHits, 4);

  // Poll 5: EOF append changes revision -> searchCache invalidated and newly appended matching turn is returned!
  await appendFile(
    txPath,
    jsonl([
      {
        type: "user",
        uuid: "sc-u12",
        sessionId,
        timestamp: "2026-02-01T20:20:00Z",
        message: { role: "user", content: "Appended prompt" },
      },
      {
        type: "assistant",
        uuid: "sc-a12",
        sessionId,
        requestId: "sc-r12",
        timestamp: "2026-02-01T20:20:02Z",
        message: {
          id: "sc-m12",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "Appended SEARCH_HIT_ALPHA match" }],
        },
      },
    ]),
  );
  const afterAppend = ConversationOutputSchema.parse(
    await reader.read(session, ConversationInputSchema.parse({ key: session.key, search: "SEARCH_HIT_ALPHA", order: "desc", limit: 10 })),
  );
  const coldAfterAppend = ConversationOutputSchema.parse(
    await new ConversationReader().read(
      session,
      ConversationInputSchema.parse({ key: session.key, search: "SEARCH_HIT_ALPHA", order: "desc", limit: 10 }),
    ),
  );
  assert.deepEqual(afterAppend, coldAfterAppend);
  assert.equal(afterAppend.matchedTurns, 4);
  assert.deepEqual(
    afterAppend.turns.map((x) => x.turnIndex),
    [25, 23, 5, 1],
  );
});

it("triggers clean byte-0 reparse for Codex second CommandExecution completion after function_call_output and AGY late expectedStepIndex results", async (t) => {
  const host = await makeHost("conv-r7-codex-cmd2-and-agy-stepidx");
  t.after(host.cleanup);

  // 1. R7-Bug #1: Codex command receives `function_call_output`, gets compacted, then receives `item_completed` (`CommandExecution`)!
  const codexId = randomUUID();
  const codexPath = join(host.codex, "sessions", "2026", "02", "01", `rollout-2026-02-01T21-00-00-${codexId}.jsonl`);
  await writeFileDeep(
    codexPath,
    jsonl([
      { type: "session_meta", timestamp: "2026-02-01T21:00:00Z", payload: { id: codexId, cwd: "/work/r7" } },
      { type: "response_item", timestamp: "2026-02-01T21:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run command" }] } },
      { type: "response_item", timestamp: "2026-02-01T21:00:02Z", payload: { type: "function_call", call_id: "cmd-two-phase", name: "shell", arguments: '{"cmd":"npm test"}' } },
      { type: "response_item", timestamp: "2026-02-01T21:00:03Z", payload: { type: "function_call_output", call_id: "cmd-two-phase", output: "partial" } },
      { type: "response_item", timestamp: "2026-02-01T21:00:04Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Turn 1 filler: ${"A".repeat(16_000)}` }] } },
      { type: "response_item", timestamp: "2026-02-01T21:00:05Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Middle prompt" }] } },
      { type: "response_item", timestamp: "2026-02-01T21:00:06Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Middle filler: ${"B".repeat(16_000)}` }] } },
      { type: "response_item", timestamp: "2026-02-01T21:00:07Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Tail prompt" }] } },
      { type: "response_item", timestamp: "2026-02-01T21:00:08Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Tail reply" }] } },
    ]),
  );

  const scan1 = await new Scanner().scan(host.roots);
  const codexSession = [...scan1.sessions.values()].find((s) => s.sessionId === codexId);
  assert.ok(codexSession);

  const warmCodex = new ConversationReader({
    maxSingleEntryBytes: 32 * 1024,
    maxCacheBytes: 64 * 1024,
    compactRetainTailTurns: 2,
  });
  await warmCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 2 }));
  assert.equal(warmCodex.getStats().compactedEntries, 1);
  assert.equal(warmCodex.getStats().fullParses, 1);

  await appendFile(
    codexPath,
    jsonl([
      {
        type: "event_msg",
        timestamp: "2026-02-01T21:00:20Z",
        payload: {
          type: "item_completed",
          duration_ms: 420,
          item: {
            type: "CommandExecution",
            call_id: "cmd-two-phase",
            command: "npm test",
            exit_code: 2,
            status: "failed",
            aggregated_output: "FULL_COMMAND_EXECUTION_OUTPUT",
          },
        },
      },
    ]),
  );

  const warmTailCodex = ConversationOutputSchema.parse(
    await warmCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 2 })),
  );
  const coldCodex = new ConversationReader();
  const coldTailCodex = ConversationOutputSchema.parse(
    await coldCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 2 })),
  );
  assert.deepEqual(warmTailCodex, coldTailCodex);
  assert.equal(warmTailCodex.turns[0].steps.length, 0);
  assert.equal(warmCodex.getStats().fullParses, 2);

  const warmCodexTurn1 = ConversationOutputSchema.parse(
    await warmCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  const coldCodexTurn1 = ConversationOutputSchema.parse(
    await coldCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  assert.deepEqual(warmCodexTurn1, coldCodexTurn1);
  assert.equal(warmCodexTurn1.turns[0].steps.length, 1);
  assert.equal(warmCodexTurn1.turns[0].steps[0].exitCode, 2);
  assert.equal(warmCodexTurn1.turns[0].steps[0].status, "error");
  assert.equal(warmCodexTurn1.turns[0].steps[0].outputPreview, "FULL_COMMAND_EXECUTION_OUTPUT");

  // 2. R7-Bug #2: AGY tool matched by `expectedStepIndex` (no `call_id`), compacted, then late `GENERIC(step_index: 2)` appended!
  const agyId = randomUUID();
  const agyLogs = join(host.antigravity, "brain", agyId, ".system_generated", "logs");
  await writeFileDeep(join(host.antigravity, "conversations", `${agyId}.db`), "synthetic-db");
  const agyPath = join(agyLogs, "transcript_full.jsonl");
  await writeFileDeep(
    agyPath,
    jsonl([
      { step_index: 0, type: "USER_INPUT", created_at: "2026-02-01T21:10:00Z", content: "<USER_REQUEST>\nStart AGY job\n</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        created_at: "2026-02-01T21:10:01Z",
        status: "DONE",
        model: "gemini-4-neon",
        tool_calls: [{ name: "run_command", args: { CommandLine: "echo agy-late" } }],
        content: `AGY Turn 1 filler: ${"C".repeat(16_000)}`,
      },
      { step_index: 3, type: "USER_INPUT", created_at: "2026-02-01T21:10:02Z", content: "<USER_REQUEST>\nMiddle AGY prompt\n</USER_REQUEST>" },
      { step_index: 4, type: "PLANNER_RESPONSE", source: "MODEL", created_at: "2026-02-01T21:10:03Z", status: "DONE", model: "gemini-4-neon", content: `AGY middle filler: ${"D".repeat(16_000)}` },
      { step_index: 5, type: "USER_INPUT", created_at: "2026-02-01T21:10:04Z", content: "<USER_REQUEST>\nTail AGY prompt\n</USER_REQUEST>" },
      { step_index: 6, type: "PLANNER_RESPONSE", source: "MODEL", created_at: "2026-02-01T21:10:05Z", status: "DONE", model: "gemini-4-neon", content: "Tail AGY reply" },
    ]),
  );

  const scan2 = await new Scanner().scan(host.roots);
  const agySession = [...scan2.sessions.values()].find((s) => s.sessionId === agyId);
  assert.ok(agySession);

  const warmAgy = new ConversationReader({
    maxSingleEntryBytes: 32 * 1024,
    maxCacheBytes: 64 * 1024,
    compactRetainTailTurns: 2,
  });
  await warmAgy.read(agySession, ConversationInputSchema.parse({ key: agySession.key, order: "desc", limit: 2 }));
  assert.equal(warmAgy.getStats().compactedEntries, 1);
  assert.equal(warmAgy.getStats().fullParses, 1);

  await appendFile(
    agyPath,
    jsonl([
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-02-01T21:10:20Z",
        content: "AGY_LATE_STEP_INDEX_OUTPUT",
      },
    ]),
  );

  const warmTailAgy = ConversationOutputSchema.parse(
    await warmAgy.read(agySession, ConversationInputSchema.parse({ key: agySession.key, order: "desc", limit: 2 })),
  );
  const coldAgy = new ConversationReader();
  const coldTailAgy = ConversationOutputSchema.parse(
    await coldAgy.read(agySession, ConversationInputSchema.parse({ key: agySession.key, order: "desc", limit: 2 })),
  );
  assert.deepEqual(warmTailAgy, coldTailAgy);
  assert.equal(warmTailAgy.turns[0].steps.length, 0);
  assert.equal(warmAgy.getStats().fullParses, 2);

  const warmAgyTurn1 = ConversationOutputSchema.parse(
    await warmAgy.read(agySession, ConversationInputSchema.parse({ key: agySession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  const coldAgyTurn1 = ConversationOutputSchema.parse(
    await coldAgy.read(agySession, ConversationInputSchema.parse({ key: agySession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  assert.deepEqual(warmAgyTurn1, coldAgyTurn1);
  assert.equal(warmAgyTurn1.turns[0].steps[0].outputPreview, "AGY_LATE_STEP_INDEX_OUTPUT");
});

it("preserves Turn B endTimestamp and hydration parity when Turn A late tool result arrives AFTER Turn B final assistant frame (Claude & Codex)", async (t) => {
  const host = await makeHost("conv-r7-late-result-after-b-frame");
  t.after(host.cleanup);

  // 1. Claude: Turn A tool_result lands at 22:00:15Z AFTER Turn B's final assistant frame at 22:00:03Z!
  const claudeId = randomUUID();
  const claudePath = join(host.claude, "projects", "-work-after-b", `${claudeId}.jsonl`);
  await writeFileDeep(
    claudePath,
    jsonl([
      { type: "user", uuid: "r7b-u0", sessionId: claudeId, timestamp: "2026-02-01T22:00:00Z", message: { role: "user", content: "Prompt A" } },
      {
        type: "assistant",
        uuid: "r7b-a0",
        sessionId: claudeId,
        requestId: "r7b-r0",
        timestamp: "2026-02-01T22:00:01Z",
        message: {
          id: "r7b-m0",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [
            { type: "tool_use", id: "after-b-claude-A", name: "Bash", input: { command: "echo A" } },
            { type: "text", text: `Turn A body: ${"A".repeat(14_000)}` },
          ],
        },
      },
      { type: "user", uuid: "r7b-u1", sessionId: claudeId, timestamp: "2026-02-01T22:00:02Z", message: { role: "user", content: "Prompt B" } },
      {
        type: "assistant",
        uuid: "r7b-a1",
        sessionId: claudeId,
        requestId: "r7b-r1",
        timestamp: "2026-02-01T22:00:03Z",
        message: {
          id: "r7b-m1",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: `Turn B final frame: ${"B".repeat(14_000)}` }],
        },
      },
      // Late tool_result for Turn A AFTER Turn B's final assistant frame advances Turn B's endTimestamp to 22:00:15Z!
      {
        type: "user",
        uuid: "r7b-tr-a",
        sessionId: claudeId,
        timestamp: "2026-02-01T22:00:15Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "after-b-claude-A", content: "LATE_AFTER_B_OUTPUT" }],
        },
      },
      { type: "user", uuid: "r7b-u2", sessionId: claudeId, timestamp: "2026-02-01T22:00:16Z", message: { role: "user", content: "Tail user" } },
      {
        type: "assistant",
        uuid: "r7b-a2",
        sessionId: claudeId,
        requestId: "r7b-r2",
        timestamp: "2026-02-01T22:00:17Z",
        message: { id: "r7b-m2", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Tail reply" }] },
      },
    ]),
  );

  const scan1 = await new Scanner().scan(host.roots);
  const claudeSession = [...scan1.sessions.values()].find((s) => s.sessionId === claudeId);
  assert.ok(claudeSession);

  const compactClaude = new ConversationReader({
    maxSingleEntryBytes: 32 * 1024,
    maxCacheBytes: 64 * 1024,
    compactRetainTailTurns: 2,
  });
  const coldClaude = new ConversationReader();
  await compactClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "desc", limit: 2 }));
  assert.equal(compactClaude.getStats().compactedEntries, 1);

  const warmClaudeB = ConversationOutputSchema.parse(
    await compactClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "asc", afterTurnIndex: 2, limit: 1 })),
  );
  const coldClaudeB = ConversationOutputSchema.parse(
    await coldClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "asc", afterTurnIndex: 2, limit: 1 })),
  );
  assert.deepEqual(warmClaudeB, coldClaudeB);
  assert.equal(warmClaudeB.turns[0].endTimestamp, "2026-02-01T22:00:15Z");
  assert.equal(warmClaudeB.turns[0].durationMs, 12_000);
  assert.equal(warmClaudeB.turns[0].steps.length, 0);
  assert.ok(warmClaudeB.turns[0].text.startsWith("Turn B final frame:"));

  // 2. Codex: Turn A function_call_output lands at 22:10:15Z AFTER Turn B's final assistant message at 22:10:03Z!
  const codexId = randomUUID();
  const codexPath = join(host.codex, "sessions", "2026", "02", "01", `rollout-2026-02-01T22-10-00-${codexId}.jsonl`);
  await writeFileDeep(
    codexPath,
    jsonl([
      { type: "session_meta", timestamp: "2026-02-01T22:10:00Z", payload: { id: codexId, cwd: "/work/after-b" } },
      { type: "response_item", timestamp: "2026-02-01T22:10:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex A" }] } },
      { type: "response_item", timestamp: "2026-02-01T22:10:01Z", payload: { type: "function_call", call_id: "after-b-codex-A", name: "shell", arguments: '{"cmd":"echo A"}' } },
      { type: "response_item", timestamp: "2026-02-01T22:10:01Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Codex A body: ${"C".repeat(14_000)}` }] } },
      { type: "response_item", timestamp: "2026-02-01T22:10:02Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex B" }] } },
      { type: "response_item", timestamp: "2026-02-01T22:10:03Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Codex B final frame: ${"D".repeat(14_000)}` }] } },
      { type: "response_item", timestamp: "2026-02-01T22:10:15Z", payload: { type: "function_call_output", call_id: "after-b-codex-A", output: "CODEX_AFTER_B_OUTPUT" } },
      { type: "response_item", timestamp: "2026-02-01T22:10:16Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex tail" }] } },
      { type: "response_item", timestamp: "2026-02-01T22:10:17Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Codex tail done" }] } },
    ]),
  );

  const scan2 = await new Scanner().scan(host.roots);
  const codexSession = [...scan2.sessions.values()].find((s) => s.sessionId === codexId);
  assert.ok(codexSession);

  const compactCodex = new ConversationReader({
    maxSingleEntryBytes: 32 * 1024,
    maxCacheBytes: 64 * 1024,
    compactRetainTailTurns: 2,
  });
  const coldCodex = new ConversationReader();
  await compactCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 2 }));
  assert.equal(compactCodex.getStats().compactedEntries, 1);

  const warmCodexB = ConversationOutputSchema.parse(
    await compactCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "asc", afterTurnIndex: 2, limit: 1 })),
  );
  const coldCodexB = ConversationOutputSchema.parse(
    await coldCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "asc", afterTurnIndex: 2, limit: 1 })),
  );
  assert.deepEqual(warmCodexB, coldCodexB);
  assert.equal(warmCodexB.turns[0].endTimestamp, "2026-02-01T22:10:15Z");
  assert.equal(warmCodexB.turns[0].durationMs, 12_000);
  assert.equal(warmCodexB.turns[0].steps.length, 0);
  assert.ok(warmCodexB.turns[0].text.startsWith("Codex B final frame:"));
});

it("maintains Codex reasoning/commentary previewHash dedup parity after step compaction, isolates concurrent appends across await, and bounds broad search RAM", async (t) => {
  const host = await makeHost("conv-r7-dedup-concurrency-broad-search");
  t.after(host.cleanup);

  // 1. R7-Bug #4: Codex step-compacted reasoning & commentary steps deduplicate identically to cold parse
  //    when appended texts share the exact 4,096-char preview prefix and differ only after char 4,096!
  const codexId = randomUUID();
  const codexPath = join(host.codex, "sessions", "2026", "02", "01", `rollout-2026-02-01T23-00-00-${codexId}.jsonl`);
  const sharedPrefix4096 = "R".repeat(4096);
  const codexRecords: object[] = [
    { type: "session_meta", timestamp: "2026-02-01T23:00:00Z", payload: { id: codexId, cwd: "/work/dedup" } },
    { type: "response_item", timestamp: "2026-02-01T23:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Dedup test" }] } },
  ];
  for (let i = 0; i < 80; i += 1) {
    if (i === 10) {
      codexRecords.push({
        type: "response_item",
        timestamp: "2026-02-01T23:00:10Z",
        payload: { type: "reasoning", summary: [{ text: `${sharedPrefix4096}_REASON_SUFFIX_A` }] },
      });
    } else if (i === 11) {
      codexRecords.push({
        type: "response_item",
        timestamp: "2026-02-01T23:00:11Z",
        payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: `${sharedPrefix4096}_COMM_SUFFIX_A` }] },
      });
    } else {
      codexRecords.push(
        { type: "response_item", timestamp: "2026-02-01T23:00:12Z", payload: { type: "function_call", call_id: `dd-${i}`, name: "shell", arguments: JSON.stringify({ payload: `A_${i}_${"X".repeat(3500)}` }) } },
        { type: "response_item", timestamp: "2026-02-01T23:00:13Z", payload: { type: "function_call_output", call_id: `dd-${i}`, output: `O_${i}_${"Y".repeat(4500)}` } },
      );
    }
  }
  await writeFileDeep(codexPath, jsonl(codexRecords));

  const scan1 = await new Scanner().scan(host.roots);
  const codexSession = [...scan1.sessions.values()].find((s) => s.sessionId === codexId);
  assert.ok(codexSession);

  const compactCodex = new ConversationReader({
    maxSingleEntryBytes: 960 * 1024,
    maxCacheBytes: 1920 * 1024,
    compactRetainTailTurns: 4,
  });
  await compactCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 4 }));
  assert.equal(compactCodex.getStats().compactedEntries, 1);
  assert.equal(compactCodex.getStats().fullParses, 1);

  await appendFile(
    codexPath,
    jsonl([
      {
        type: "event_msg",
        timestamp: "2026-02-01T23:01:00Z",
        payload: { type: "item_completed", item: { type: "Reasoning", summary_text: [`${sharedPrefix4096}_REASON_SUFFIX_B_AFTER_4096`] } },
      },
      {
        type: "event_msg",
        timestamp: "2026-02-01T23:01:01Z",
        payload: { type: "item_completed", item: { type: "AgentMessage", phase: "commentary", text: `${sharedPrefix4096}_COMM_SUFFIX_B_AFTER_4096` } },
      },
    ]),
  );

  const warmDedup = ConversationOutputSchema.parse(
    await compactCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 4 })),
  );
  const coldDedup = ConversationOutputSchema.parse(
    await new ConversationReader().read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 4 })),
  );
  assert.deepEqual(warmDedup, coldDedup);
  assert.equal(warmDedup.totalSteps, 80);
  assert.equal(compactCodex.getStats().incrementalAppends, 1);
  assert.equal(compactCodex.getStats().fullParses, 1);

  // 2. R7-Bug #5: Concurrent append updating compacted step #12's locator cannot leak V2 output under V1 revision!
  const concId = randomUUID();
  const concPath = join(host.claude, "projects", "-work-conc-loc", `${concId}.jsonl`);
  const concRecords: object[] = [
    { type: "user", uuid: "cl-u0", sessionId: concId, timestamp: "2026-02-01T23:10:00Z", message: { role: "user", content: "Concurrent locator check" } },
  ];
  for (let i = 0; i < 80; i += 1) {
    concRecords.push(
      {
        type: "assistant",
        uuid: `cl-a-${i}`,
        sessionId: concId,
        requestId: `cl-r-${i}`,
        timestamp: "2026-02-01T23:10:01Z",
        message: { id: `cl-m-${i}`, role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "tool_use", id: `c-tool-${i}`, name: "Bash", input: { payload: `ARG_${i}_${"X".repeat(3500)}` } }] },
      },
      {
        type: "user",
        uuid: `cl-tr-${i}`,
        sessionId: concId,
        timestamp: "2026-02-01T23:10:02Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: `c-tool-${i}`, content: `CONC_V1_STEP${i}_${"Y".repeat(4500)}` }] },
      },
    );
  }
  await writeFileDeep(concPath, jsonl(concRecords));

  const scan2 = await new Scanner().scan(host.roots);
  const concSession = [...scan2.sessions.values()].find((s) => s.sessionId === concId);
  assert.ok(concSession);

  const concReader = new ConversationReader({
    maxSingleEntryBytes: 960 * 1024,
    maxCacheBytes: 1920 * 1024,
    compactRetainTailTurns: 4,
  });
  const rev1Page = ConversationOutputSchema.parse(
    await concReader.read(concSession, ConversationInputSchema.parse({ key: concSession.key, order: "desc", limit: 2 })),
  );
  const rev1Turn = rev1Page.turns[0];
  assert.equal(concReader.getStats().compactedEntries, 1);

  const [inFlightSteps, inFlightContent, afterMutatePage] = await Promise.all([
    concReader.readSteps(
      concSession,
      ConversationStepsInputSchema.parse({
        key: concSession.key,
        turnId: rev1Turn.id,
        offset: 10,
        limit: 5,
        revision: rev1Page.revision,
        generation: rev1Page.generation,
        turnRevision: rev1Turn.turnRevision,
      }),
    ),
    concReader.readContent(
      concSession,
      ConversationContentInputSchema.parse({
        key: concSession.key,
        turnId: rev1Turn.id,
        stepId: `${rev1Turn.id}-step-12`,
        field: "output",
        revision: rev1Page.revision,
        generation: rev1Page.generation,
        turnRevision: rev1Turn.turnRevision,
      }),
    ),
    (async () => {
      await appendFile(
        concPath,
        jsonl([
          {
            type: "user",
            uuid: "cl-tr-12-v2",
            sessionId: concId,
            timestamp: "2026-02-01T23:10:30Z",
            message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c-tool-12", content: `CONC_V2_MUTATED_STEP12_${"M".repeat(4500)}` }] },
          },
        ]),
      );
      return concReader.read(concSession, ConversationInputSchema.parse({ key: concSession.key, order: "desc", limit: 2 }));
    })(),
  ]);

  if (inFlightSteps.revision === rev1Page.revision) {
    assert.equal(inFlightSteps.staleRevision, false);
    const s12 = inFlightSteps.steps.find((s) => s.index === 12);
    assert.ok(s12?.outputPreview?.startsWith("CONC_V1_STEP12_"));
  } else {
    assert.equal(inFlightSteps.staleRevision, true);
  }
  if (!inFlightContent.staleRevision) {
    assert.equal(inFlightContent.revision, rev1Page.revision);
    assert.ok(inFlightContent.content.startsWith("CONC_V1_STEP12_"));
  } else {
    assert.equal(inFlightContent.content, "");
  }

  const rev2Steps = ConversationStepsOutputSchema.parse(
    await concReader.readSteps(
      concSession,
      ConversationStepsInputSchema.parse({
        key: concSession.key,
        turnId: afterMutatePage.turns[0].id,
        offset: 10,
        limit: 5,
        revision: afterMutatePage.revision,
        generation: afterMutatePage.generation,
        turnRevision: afterMutatePage.turns[0].turnRevision,
      }),
    ),
  );
  assert.equal(rev2Steps.staleRevision, false);
  const s12v2 = rev2Steps.steps.find((s) => s.index === 12);
  assert.ok(s12v2?.outputPreview?.startsWith("CONC_V2_MUTATED_STEP12_"));

  // 3. R7-Perf #1: Broad compacted search matching 30 turns stays strictly within 128 KiB cache budget & caches winning page!
  const broadId = randomUUID();
  const broadPath = join(host.claude, "projects", "-work-broad-search", `${broadId}.jsonl`);
  const broadRecords: object[] = [];
  for (let i = 0; i < 30; i += 1) {
    broadRecords.push(
      { type: "user", uuid: `bs-u${i}`, sessionId: broadId, timestamp: `2026-02-01T23:${String(i).padStart(2, "0")}:00Z`, message: { role: "user", content: `Broad prompt ${i}` } },
      {
        type: "assistant",
        uuid: `bs-a${i}`,
        sessionId: broadId,
        requestId: `bs-r${i}`,
        timestamp: `2026-02-01T23:${String(i).padStart(2, "0")}:01Z`,
        message: { id: `bs-m${i}`, role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: `BROAD_COMMON_WORD pair ${i}: ${"Q".repeat(5000)}` }] },
      },
    );
  }
  await writeFileDeep(broadPath, jsonl(broadRecords));

  const scan3 = await new Scanner().scan(host.roots);
  const broadSession = [...scan3.sessions.values()].find((s) => s.sessionId === broadId);
  assert.ok(broadSession);

  const broadReader = new ConversationReader({
    maxSingleEntryBytes: 128 * 1024,
    maxCacheBytes: 256 * 1024,
    compactRetainTailTurns: 4,
  });
  await broadReader.read(broadSession, ConversationInputSchema.parse({ key: broadSession.key, order: "desc", limit: 4 }));
  assert.equal(broadReader.getStats().compactedEntries, 1);

  const warmBroad1 = ConversationOutputSchema.parse(
    await broadReader.read(broadSession, ConversationInputSchema.parse({ key: broadSession.key, search: "BROAD_COMMON_WORD", order: "desc", limit: 5 })),
  );
  const coldBroad = ConversationOutputSchema.parse(
    await new ConversationReader().read(broadSession, ConversationInputSchema.parse({ key: broadSession.key, search: "BROAD_COMMON_WORD", order: "desc", limit: 5 })),
  );
  assert.deepEqual(warmBroad1, coldBroad);
  assert.equal(warmBroad1.matchedTurns, 30);
  assert.equal(warmBroad1.turns.length, 5);
  assert.equal(warmBroad1.hasMore, true);
  assert.ok(broadReader.getStats().totalCachedBytes <= 128 * 1024);

  const hydrationsAfterBroad1 = broadReader.getStats().rangeHydrations;
  const warmBroad2 = ConversationOutputSchema.parse(
    await broadReader.read(broadSession, ConversationInputSchema.parse({ key: broadSession.key, search: "BROAD_COMMON_WORD", order: "desc", limit: 5 })),
  );
  assert.deepEqual(warmBroad2, warmBroad1);
  assert.equal(broadReader.getStats().searchCacheHits, 1);
  assert.equal(broadReader.getStats().rangeHydrations, hydrationsAfterBroad1);
});

it("triggers clean byte-0 reparse for V2 result updates on already-completed compacted tools (Claude & Codex)", async (t) => {
  const host = await makeHost("conv-r8-v2-completed-compacted-tools");
  t.after(host.cleanup);

  // 1. Claude: tool_use receives V1 tool_result, gets compacted, then receives V2 tool_result update!
  const claudeId = randomUUID();
  const claudePath = join(host.claude, "projects", "-work-r8-claude-v2", `${claudeId}.jsonl`);
  await writeFileDeep(
    claudePath,
    jsonl([
      { type: "user", uuid: "r8c-u0", sessionId: claudeId, timestamp: "2026-02-02T09:00:00Z", message: { role: "user", content: "Run check" } },
      {
        type: "assistant",
        uuid: "r8c-a0",
        sessionId: claudeId,
        requestId: "r8c-r0",
        timestamp: "2026-02-02T09:00:01Z",
        message: {
          id: "r8c-m0",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [
            { type: "tool_use", id: "tu-already-done", name: "Bash", input: { command: "echo v1" } },
            { type: "text", text: `Claude Turn 1 filler: ${"A".repeat(16_000)}` },
          ],
        },
      },
      {
        type: "user",
        uuid: "r8c-tr-v1",
        sessionId: claudeId,
        timestamp: "2026-02-02T09:00:02Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-already-done", content: "V1_INITIAL_RESULT" }] },
      },
      { type: "user", uuid: "r8c-u1", sessionId: claudeId, timestamp: "2026-02-02T09:00:03Z", message: { role: "user", content: "Middle prompt" } },
      {
        type: "assistant",
        uuid: "r8c-a1",
        sessionId: claudeId,
        requestId: "r8c-r1",
        timestamp: "2026-02-02T09:00:04Z",
        message: { id: "r8c-m1", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: `Middle filler: ${"B".repeat(16_000)}` }] },
      },
      { type: "user", uuid: "r8c-u2", sessionId: claudeId, timestamp: "2026-02-02T09:00:05Z", message: { role: "user", content: "Tail prompt" } },
      {
        type: "assistant",
        uuid: "r8c-a2",
        sessionId: claudeId,
        requestId: "r8c-r2",
        timestamp: "2026-02-02T09:00:06Z",
        message: { id: "r8c-m2", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Tail reply" }] },
      },
    ]),
  );

  const scan1 = await new Scanner().scan(host.roots);
  const claudeSession = [...scan1.sessions.values()].find((s) => s.sessionId === claudeId);
  assert.ok(claudeSession);

  const warmClaude = new ConversationReader({
    maxSingleEntryBytes: 32 * 1024,
    maxCacheBytes: 64 * 1024,
    compactRetainTailTurns: 2,
  });
  await warmClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "desc", limit: 2 }));
  assert.equal(warmClaude.getStats().compactedEntries, 1);
  assert.equal(warmClaude.getStats().fullParses, 1);

  await appendFile(
    claudePath,
    jsonl([
      {
        type: "user",
        uuid: "r8c-tr-v2",
        sessionId: claudeId,
        timestamp: "2026-02-02T09:00:20Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-already-done", content: "V2_REFINED_RESULT_AFTER_COMPACT" }] },
      },
    ]),
  );

  const warmClaudeTail = ConversationOutputSchema.parse(
    await warmClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "desc", limit: 2 })),
  );
  const coldClaude = new ConversationReader();
  const coldClaudeTail = ConversationOutputSchema.parse(
    await coldClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "desc", limit: 2 })),
  );
  assert.deepEqual(warmClaudeTail, coldClaudeTail);
  assert.equal(warmClaudeTail.turns[0].steps.length, 0);
  assert.equal(warmClaude.getStats().fullParses, 2);

  const warmClaudeTurn1 = ConversationOutputSchema.parse(
    await warmClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  const coldClaudeTurn1 = ConversationOutputSchema.parse(
    await coldClaude.read(claudeSession, ConversationInputSchema.parse({ key: claudeSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  assert.deepEqual(warmClaudeTurn1, coldClaudeTurn1);
  assert.equal(warmClaudeTurn1.turns[0].steps[0].outputPreview, "V2_REFINED_RESULT_AFTER_COMPACT");

  // 2. Codex: function_call receives V1 function_call_output, gets compacted, then receives V2 function_call_output update!
  const codexId = randomUUID();
  const codexPath = join(host.codex, "sessions", "2026", "02", "02", `rollout-2026-02-02T09-10-00-${codexId}.jsonl`);
  await writeFileDeep(
    codexPath,
    jsonl([
      { type: "session_meta", timestamp: "2026-02-02T09:10:00Z", payload: { id: codexId, cwd: "/work/r8-codex" } },
      { type: "response_item", timestamp: "2026-02-02T09:10:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run tool" }] } },
      { type: "response_item", timestamp: "2026-02-02T09:10:02Z", payload: { type: "function_call", call_id: "call-already-done", name: "read_file", arguments: '{"path":"a.ts"}' } },
      { type: "response_item", timestamp: "2026-02-02T09:10:03Z", payload: { type: "function_call_output", call_id: "call-already-done", output: "CODEX_V1_DONE" } },
      { type: "response_item", timestamp: "2026-02-02T09:10:04Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Codex Turn 1 filler: ${"C".repeat(16_000)}` }] } },
      { type: "response_item", timestamp: "2026-02-02T09:10:05Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Middle prompt" }] } },
      { type: "response_item", timestamp: "2026-02-02T09:10:06Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Middle filler: ${"D".repeat(16_000)}` }] } },
      { type: "response_item", timestamp: "2026-02-02T09:10:07Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Tail prompt" }] } },
      { type: "response_item", timestamp: "2026-02-02T09:10:08Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Tail reply" }] } },
    ]),
  );

  const scan2 = await new Scanner().scan(host.roots);
  const codexSession = [...scan2.sessions.values()].find((s) => s.sessionId === codexId);
  assert.ok(codexSession);

  const warmCodex = new ConversationReader({
    maxSingleEntryBytes: 32 * 1024,
    maxCacheBytes: 64 * 1024,
    compactRetainTailTurns: 2,
  });
  await warmCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 2 }));
  assert.equal(warmCodex.getStats().compactedEntries, 1);
  assert.equal(warmCodex.getStats().fullParses, 1);

  await appendFile(
    codexPath,
    jsonl([
      {
        type: "response_item",
        timestamp: "2026-02-02T09:10:25Z",
        payload: { type: "function_call_output", call_id: "call-already-done", output: "CODEX_V2_UPDATED_OUTPUT" },
      },
    ]),
  );

  const warmCodexTail = ConversationOutputSchema.parse(
    await warmCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 2 })),
  );
  const coldCodex = new ConversationReader();
  const coldCodexTail = ConversationOutputSchema.parse(
    await coldCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "desc", limit: 2 })),
  );
  assert.deepEqual(warmCodexTail, coldCodexTail);
  assert.equal(warmCodexTail.turns[0].steps.length, 0);
  assert.equal(warmCodex.getStats().fullParses, 2);

  const warmCodexTurn1 = ConversationOutputSchema.parse(
    await warmCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  const coldCodexTurn1 = ConversationOutputSchema.parse(
    await coldCodex.read(codexSession, ConversationInputSchema.parse({ key: codexSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  assert.deepEqual(warmCodexTurn1, coldCodexTurn1);
  assert.equal(warmCodexTurn1.turns[0].steps[0].outputPreview, "CODEX_V2_UPDATED_OUTPUT");
});

it("hydrates 65 cross-turn tool results without truncation and replays disjoint byteSpans for distant late results without reading intervening turns", async (t) => {
  const host = await makeHost("conv-r8-disjoint-spans-and-65-cross-turn");
  t.after(host.cleanup);

  // 1. Part (a): 65 pending calls in Turn A emitting tool_results while Turn B is open (> old 64-ID cap!).
  const manyId = randomUUID();
  const manyPath = join(host.claude, "projects", "-work-r8-65-cross", `${manyId}.jsonl`);
  const manyRecords: object[] = [
    { type: "user", uuid: "ct65-u0", sessionId: manyId, timestamp: "2026-02-02T10:00:00Z", message: { role: "user", content: "Launch 65 calls" } },
    {
      type: "assistant",
      uuid: "ct65-a0",
      sessionId: manyId,
      requestId: "ct65-r0",
      timestamp: "2026-02-02T10:00:01Z",
      message: {
        id: "ct65-m0",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [
          ...Array.from({ length: 65 }, (_, i) => ({
            type: "tool_use",
            id: `ct65-tool-${i}`,
            name: "Bash",
            input: { command: `echo job-${i}` },
          })),
          { type: "text", text: `Turn A launched 65 calls: ${"A".repeat(14_000)}` },
        ],
      },
    },
    { type: "user", uuid: "ct65-u1", sessionId: manyId, timestamp: "2026-02-02T10:00:02Z", message: { role: "user", content: "While those run, answer B" } },
    {
      type: "assistant",
      uuid: "ct65-a1-start",
      sessionId: manyId,
      requestId: "ct65-r1a",
      timestamp: "2026-02-02T10:00:03Z",
      message: {
        id: "ct65-m1a",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: `Turn B initial body: ${"B".repeat(14_000)}` }],
      },
    },
  ];
  for (let i = 0; i < 65; i += 1) {
    const mins = 1 + Math.floor(i / 60);
    const secs = i % 60;
    manyRecords.push({
      type: "user",
      uuid: `ct65-tr-${i}`,
      sessionId: manyId,
      timestamp: `2026-02-02T10:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}Z`,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `ct65-tool-${i}`, content: `RESULT_65_${i}` }],
      },
    });
  }
  manyRecords.push(
    {
      type: "assistant",
      uuid: "ct65-a1-end",
      sessionId: manyId,
      requestId: "ct65-r1b",
      timestamp: "2026-02-02T10:03:00Z",
      message: {
        id: "ct65-m1b",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "Turn B final verified text" }],
      },
    },
    { type: "user", uuid: "ct65-u2", sessionId: manyId, timestamp: "2026-02-02T10:03:01Z", message: { role: "user", content: "Tail user" } },
    {
      type: "assistant",
      uuid: "ct65-a2",
      sessionId: manyId,
      requestId: "ct65-r2",
      timestamp: "2026-02-02T10:03:02Z",
      message: { id: "ct65-m2", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Tail done" }] },
    },
  );
  await writeFileDeep(manyPath, jsonl(manyRecords));

  const scan1 = await new Scanner().scan(host.roots);
  const manySession = [...scan1.sessions.values()].find((s) => s.sessionId === manyId);
  assert.ok(manySession);

  const compactMany = new ConversationReader({
    maxSingleEntryBytes: 64 * 1024,
    maxCacheBytes: 128 * 1024,
    compactRetainTailTurns: 2,
  });
  const coldMany = new ConversationReader();
  await compactMany.read(manySession, ConversationInputSchema.parse({ key: manySession.key, order: "desc", limit: 2 }));
  assert.equal(compactMany.getStats().compactedEntries, 1);

  const warmTurnB = ConversationOutputSchema.parse(
    await compactMany.read(manySession, ConversationInputSchema.parse({ key: manySession.key, order: "asc", afterTurnIndex: 2, limit: 1 })),
  );
  const coldTurnB = ConversationOutputSchema.parse(
    await coldMany.read(manySession, ConversationInputSchema.parse({ key: manySession.key, order: "asc", afterTurnIndex: 2, limit: 1 })),
  );
  assert.deepEqual(warmTurnB, coldTurnB);
  assert.equal(warmTurnB.turns[0].text, "Turn B final verified text");
  assert.equal(warmTurnB.turns[0].steps.filter((s) => s.kind === "tool").length, 0);

  const warmTurnA = ConversationOutputSchema.parse(
    await compactMany.read(
      manySession,
      ConversationInputSchema.parse({ key: manySession.key, order: "asc", afterTurnIndex: 0, limit: 1, maxInlineSteps: 100 }),
    ),
  );
  const coldTurnA = ConversationOutputSchema.parse(
    await coldMany.read(
      manySession,
      ConversationInputSchema.parse({ key: manySession.key, order: "asc", afterTurnIndex: 0, limit: 1, maxInlineSteps: 100 }),
    ),
  );
  assert.deepEqual(warmTurnA, coldTurnA);
  assert.equal(warmTurnA.turns[0].totalStepCount, 65);
  assert.equal(warmTurnA.turns[0].steps[64].outputPreview, "RESULT_65_64");

  // 2. Part (b): Distant late tool_result at EOF (>240 KiB of intervening turns) replays ONLY disjoint byteSpans!
  const distantId = randomUUID();
  const distantPath = join(host.claude, "projects", "-work-r8-distant-span", `${distantId}.jsonl`);
  const distantRecords: object[] = [
    { type: "user", uuid: "ds-u0", sessionId: distantId, timestamp: "2026-02-02T10:00:00Z", message: { role: "user", content: "Start long background task" } },
    {
      type: "assistant",
      uuid: "ds-a0",
      sessionId: distantId,
      requestId: "ds-r0",
      timestamp: "2026-02-02T10:00:01Z",
      message: {
        id: "ds-m0",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [
          { type: "tool_use", id: "distant-tool-1", name: "Bash", input: { command: "long-job" } },
          { type: "text", text: `Started job: ${"S".repeat(2000)}` },
        ],
      },
    },
  ];
  for (let i = 1; i <= 20; i += 1) {
    distantRecords.push(
      {
        type: "user",
        uuid: `ds-u-${i}`,
        sessionId: distantId,
        timestamp: `2026-02-02T10:${String(i).padStart(2, "0")}:00Z`,
        message: { role: "user", content: `Intervening question ${i}` },
      },
      {
        type: "assistant",
        uuid: `ds-a-${i}`,
        sessionId: distantId,
        requestId: `ds-r-${i}`,
        timestamp: `2026-02-02T10:${String(i).padStart(2, "0")}:01Z`,
        message: {
          id: `ds-m-${i}`,
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: `Intervening reply ${i}: ${"I".repeat(12_000)}` }],
        },
      },
    );
  }
  distantRecords.push(
    {
      type: "user",
      uuid: "ds-tr-late",
      sessionId: distantId,
      timestamp: "2026-02-02T10:30:00Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "distant-tool-1", content: "DISTANT_LATE_OUTPUT" }],
      },
    },
    { type: "user", uuid: "ds-u-tail", sessionId: distantId, timestamp: "2026-02-02T10:30:01Z", message: { role: "user", content: "Tail prompt" } },
    {
      type: "assistant",
      uuid: "ds-a-tail",
      sessionId: distantId,
      requestId: "ds-r-tail",
      timestamp: "2026-02-02T10:30:02Z",
      message: { id: "ds-m-tail", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Tail done" }] },
    },
  );
  await writeFileDeep(distantPath, jsonl(distantRecords));
  const distantSize = (await stat(distantPath)).size;
  assert.ok(distantSize > 240 * 1024);

  const scan2 = await new Scanner().scan(host.roots);
  const distantSession = [...scan2.sessions.values()].find((s) => s.sessionId === distantId);
  assert.ok(distantSession);

  const compactDistant = new ConversationReader({
    maxSingleEntryBytes: 64 * 1024,
    maxCacheBytes: 128 * 1024,
    compactRetainTailTurns: 2,
  });
  const coldDistant = new ConversationReader();
  await compactDistant.read(distantSession, ConversationInputSchema.parse({ key: distantSession.key, order: "desc", limit: 2 }));
  assert.equal(compactDistant.getStats().compactedEntries, 1);
  assert.equal(compactDistant.getStats().hydrationBytesRead, 0);

  const warmDistantTurn1 = ConversationOutputSchema.parse(
    await compactDistant.read(distantSession, ConversationInputSchema.parse({ key: distantSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  const coldDistantTurn1 = ConversationOutputSchema.parse(
    await coldDistant.read(distantSession, ConversationInputSchema.parse({ key: distantSession.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  assert.deepEqual(warmDistantTurn1, coldDistantTurn1);
  assert.equal(warmDistantTurn1.turns[0].endTimestamp, "2026-02-02T10:00:01Z");
  assert.equal(warmDistantTurn1.turns[0].steps[0].outputPreview, "DISTANT_LATE_OUTPUT");
  const bytesRead = compactDistant.getStats().hydrationBytesRead;
  assert.ok(bytesRead > 0 && bytesRead < 32 * 1024, `Expected disjoint span replay < 32 KiB, got ${bytesRead} of ${distantSize}`);
});

it("rejects same-length in-place rewrites in readContent via stat and expectedContentHash verification", async (t) => {
  const host = await makeHost("conv-r8-same-length-rewrite");
  t.after(host.cleanup);

  const sessionId = randomUUID();
  const txPath = join(host.claude, "projects", "-work-r8-rewrite", `${sessionId}.jsonl`);
  const origPayload = "ORIG_V1_".repeat(625); // 5,000 bytes (> 4 KiB preview cap -> uses disk ContentLocator)
  const tamperPayload = "TAMPER__".repeat(625); // exact same 5,000 bytes!
  const racingPayload = "RACING__".repeat(625); // exact same 5,000 bytes!
  assert.equal(origPayload.length, tamperPayload.length);
  assert.equal(origPayload.length, racingPayload.length);

  const makeDoc = (payload: string) =>
    jsonl([
      { type: "user", uuid: "rw-u0", sessionId, timestamp: "2026-02-02T11:00:00Z", message: { role: "user", content: "Inspect file" } },
      {
        type: "assistant",
        uuid: "rw-a0",
        sessionId,
        requestId: "rw-r0",
        timestamp: "2026-02-02T11:00:01Z",
        message: {
          id: "rw-m0",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "tool_use", id: "rw-tool-1", name: "Bash", input: { command: "cat log.txt" } }],
        },
      },
      {
        type: "user",
        uuid: "rw-tr0",
        sessionId,
        timestamp: "2026-02-02T11:00:02Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "rw-tool-1", content: payload }] },
      },
    ]);

  const overwriteSameInode = async (nextDoc: string, restoreMtime?: { atime: Date; mtime: Date }) => {
    const buf = Buffer.from(nextDoc, "utf8");
    const fh = await open(txPath, "r+");
    try {
      await fh.write(buf, 0, buf.length, 0);
    } finally {
      await fh.close();
    }
    if (restoreMtime) {
      await utimes(txPath, restoreMtime.atime, restoreMtime.mtime);
    }
  };

  await writeFileDeep(txPath, makeDoc(origPayload));
  const origStat = await stat(txPath);

  const scan = await new Scanner().scan(host.roots);
  const session = [...scan.sessions.values()].find((s) => s.sessionId === sessionId);
  assert.ok(session);

  const reader = new ConversationReader();
  const page1 = ConversationOutputSchema.parse(
    await reader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 4 })),
  );
  const assistantTurn = page1.turns.find((x) => x.role === "assistant");
  assert.ok(assistantTurn);
  const step0 = assistantTurn.steps[0];
  assert.ok(step0);
  assert.equal(step0.outputTruncated, true);

  const contentV1 = ConversationContentOutputSchema.parse(
    await reader.readContent(
      session,
      ConversationContentInputSchema.parse({
        key: session.key,
        turnId: assistantTurn.id,
        stepId: step0.id,
        field: "output",
        revision: page1.revision,
        generation: page1.generation,
        turnRevision: assistantTurn.turnRevision,
      }),
    ),
  );
  assert.equal(contentV1.staleRevision, false);
  assert.equal(contentV1.content, origPayload);

  // 1. In-place same-length overwrite preserving inode, size, AND restored mtime -> MUST return staleRevision: true!
  await overwriteSameInode(makeDoc(tamperPayload), { atime: origStat.atime, mtime: origStat.mtime });
  const afterTamperStat = await stat(txPath);
  assert.equal(afterTamperStat.ino, origStat.ino);
  assert.equal(afterTamperStat.size, origStat.size);

  const staleAfterTamper = ConversationContentOutputSchema.parse(
    await reader.readContent(
      session,
      ConversationContentInputSchema.parse({
        key: session.key,
        turnId: assistantTurn.id,
        stepId: step0.id,
        field: "output",
        revision: page1.revision,
        generation: page1.generation,
        turnRevision: assistantTurn.turnRevision,
      }),
    ),
  );
  assert.equal(staleAfterTamper.staleRevision, true);
  assert.equal(staleAfterTamper.content, "");

  // 2. Concurrent in-flight same-length rewrite racing readContent on cached V2 -> NEVER returns V3 under V2 with staleRevision: false!
  const page2 = ConversationOutputSchema.parse(
    await reader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 4 })),
  );
  const turn2 = page2.turns.find((x) => x.role === "assistant");
  assert.ok(turn2);
  const [racedContent] = await Promise.all([
    reader.readContent(
      session,
      ConversationContentInputSchema.parse({
        key: session.key,
        turnId: turn2.id,
        stepId: turn2.steps[0].id,
        field: "output",
        revision: page2.revision,
        generation: page2.generation,
        turnRevision: turn2.turnRevision,
      }),
    ),
    overwriteSameInode(makeDoc(racingPayload), {
      atime: new Date(origStat.atimeMs + 2_000),
      mtime: new Date(origStat.mtimeMs + 2_000),
    }),
  ]);
  const parsedRaced = ConversationContentOutputSchema.parse(racedContent);
  if (!parsedRaced.staleRevision) {
    assert.equal(parsedRaced.revision, page2.revision);
    assert.equal(parsedRaced.content, tamperPayload);
  } else {
    assert.equal(parsedRaced.content, "");
  }

  // After the concurrent in-place rewrite settles, a fresh read + readContent returns the V3 payload cleanly!
  const page3 = ConversationOutputSchema.parse(
    await reader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 4 })),
  );
  const turn3 = page3.turns.find((x) => x.role === "assistant");
  assert.ok(turn3);
  const contentV3 = ConversationContentOutputSchema.parse(
    await reader.readContent(
      session,
      ConversationContentInputSchema.parse({
        key: session.key,
        turnId: turn3.id,
        stepId: turn3.steps[0].id,
        field: "output",
        revision: page3.revision,
        generation: page3.generation,
        turnRevision: turn3.turnRevision,
      }),
    ),
  );
  assert.equal(contentV3.staleRevision, false);
  assert.equal(contentV3.content, racingPayload);
});

it("preserves earlier committed turns referenced by a live unterminated trailing EOF result under compaction", async (t) => {
  const host = await makeHost("conv-r9-unterminated-eof-protected");
  t.after(host.cleanup);

  const claudeId = randomUUID();
  const claudePath = join(host.claude, "projects", "-work-r9-eof", `${claudeId}.jsonl`);
  await writeFileDeep(
    claudePath,
    jsonl([
      { type: "user", uuid: "r9e-u0", sessionId: claudeId, timestamp: "2026-02-02T12:00:00Z", message: { role: "user", content: "Launch job" } },
      {
        type: "assistant",
        uuid: "r9e-a0",
        sessionId: claudeId,
        requestId: "r9e-r0",
        timestamp: "2026-02-02T12:00:01Z",
        message: {
          id: "r9e-m0",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [
            { type: "tool_use", id: "tu-eof-target", name: "Bash", input: { command: "echo run" } },
            { type: "text", text: `Turn 1 filler: ${"A".repeat(16_000)}` },
          ],
        },
      },
      {
        type: "user",
        uuid: "r9e-tr1",
        sessionId: claudeId,
        timestamp: "2026-02-02T12:00:02Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-eof-target", content: "V1_COMMITTED" }] },
      },
      { type: "user", uuid: "r9e-u1", sessionId: claudeId, timestamp: "2026-02-02T12:00:03Z", message: { role: "user", content: "Middle prompt" } },
      {
        type: "assistant",
        uuid: "r9e-a1",
        sessionId: claudeId,
        requestId: "r9e-r1",
        timestamp: "2026-02-02T12:00:04Z",
        message: { id: "r9e-m1", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: `Middle filler: ${"B".repeat(16_000)}` }] },
      },
      { type: "user", uuid: "r9e-u2", sessionId: claudeId, timestamp: "2026-02-02T12:00:05Z", message: { role: "user", content: "Tail prompt" } },
      {
        type: "assistant",
        uuid: "r9e-a2",
        sessionId: claudeId,
        requestId: "r9e-r2",
        timestamp: "2026-02-02T12:00:06Z",
        message: { id: "r9e-m2", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Tail reply" }] },
      },
    ]),
  );

  const scan = await new Scanner().scan(host.roots);
  const session = [...scan.sessions.values()].find((s) => s.sessionId === claudeId);
  assert.ok(session);

  const warmReader = new ConversationReader({
    maxSingleEntryBytes: 32 * 1024,
    maxCacheBytes: 64 * 1024,
    compactRetainTailTurns: 2,
  });
  await warmReader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 2 }));
  assert.equal(warmReader.getStats().compactedEntries, 1);
  assert.equal(warmReader.getStats().fullParses, 1);

  // Append an UNTERMINATED trailing line (no '\n') updating Turn 1's already-completed tool!
  await appendFile(
    claudePath,
    JSON.stringify({
      type: "user",
      uuid: "r9e-tr2-unterminated",
      sessionId: claudeId,
      timestamp: "2026-02-02T12:00:25Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-eof-target", content: "V2_UNTERMINATED_EOF_RESULT" }] },
    }),
  );

  const warmTurn1 = ConversationOutputSchema.parse(
    await warmReader.read(session, ConversationInputSchema.parse({ key: session.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  const coldCompactTurn1 = ConversationOutputSchema.parse(
    await new ConversationReader({
      maxSingleEntryBytes: 32 * 1024,
      maxCacheBytes: 64 * 1024,
      compactRetainTailTurns: 2,
    }).read(session, ConversationInputSchema.parse({ key: session.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  const coldFullTurn1 = ConversationOutputSchema.parse(
    await new ConversationReader().read(session, ConversationInputSchema.parse({ key: session.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  assert.deepEqual(warmTurn1, coldFullTurn1);
  assert.deepEqual(coldCompactTurn1, coldFullTurn1);
  assert.equal(warmTurn1.turns[0].steps[0].outputPreview, "V2_UNTERMINATED_EOF_RESULT");

  const warmTail = ConversationOutputSchema.parse(
    await warmReader.read(session, ConversationInputSchema.parse({ key: session.key, order: "desc", limit: 2 })),
  );
  assert.equal(warmTail.turns[0].steps.length, 0);

  // Once '\n' terminates the trailing line, normal compaction resumes and matches cold parity.
  await appendFile(claudePath, "\n");
  const warmAfterNl = ConversationOutputSchema.parse(
    await warmReader.read(session, ConversationInputSchema.parse({ key: session.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  const coldAfterNl = ConversationOutputSchema.parse(
    await new ConversationReader().read(session, ConversationInputSchema.parse({ key: session.key, order: "asc", afterTurnIndex: 0, limit: 1 })),
  );
  assert.deepEqual(warmAfterNl, coldAfterNl);
  assert.equal(warmReader.getStats().compactedEntries, 1);
});

it("returns staleRevision in readSteps on compacted step mismatch and deduplicates shared JSONL line reads while stopping at 256 KiB", async (t) => {
  const host = await makeHost("conv-r9-steps-stale-dedup-budget");
  t.after(host.cleanup);

  // 1. R9-Perf #2 (a): 50 tool_use blocks in ONE shared Claude assistant line -> 30 compacted steps hydrate in 1 disk read!
  const sharedId = randomUUID();
  const sharedPath = join(host.claude, "projects", "-work-r9-shared-line", `${sharedId}.jsonl`);
  await writeFileDeep(
    sharedPath,
    jsonl([
      { type: "user", uuid: "sl-u0", sessionId: sharedId, timestamp: "2026-02-02T13:00:00Z", message: { role: "user", content: "Batch 50 tools" } },
      {
        type: "assistant",
        uuid: "sl-a0",
        sessionId: sharedId,
        requestId: "sl-r0",
        timestamp: "2026-02-02T13:00:01Z",
        message: {
          id: "sl-m0",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: Array.from({ length: 50 }, (_, i) => ({
            type: "tool_use",
            id: `sl-tool-${i}`,
            name: "Bash",
            input: { payload: `SHARED_ARG_${i}_${"A".repeat(4500)}` },
          })),
        },
      },
    ]),
  );

  const scan1 = await new Scanner().scan(host.roots);
  const sharedSession = [...scan1.sessions.values()].find((s) => s.sessionId === sharedId);
  assert.ok(sharedSession);

  const sharedReader = new ConversationReader({
    maxSingleEntryBytes: 320 * 1024,
    maxCacheBytes: 640 * 1024,
    compactRetainTailTurns: 4,
    compactRetainTailSteps: 10,
  });
  const sharedPage = ConversationOutputSchema.parse(
    await sharedReader.read(sharedSession, ConversationInputSchema.parse({ key: sharedSession.key, order: "desc", limit: 2, maxInlineSteps: 0 })),
  );
  assert.equal(sharedReader.getStats().compactedEntries, 1);
  assert.equal(sharedReader.getStats().stepHydrationDiskReads, 0);

  const sharedTurn = sharedPage.turns[0];
  const warmSharedSteps = ConversationStepsOutputSchema.parse(
    await sharedReader.readSteps(
      sharedSession,
      ConversationStepsInputSchema.parse({
        key: sharedSession.key,
        turnId: sharedTurn.id,
        offset: 0,
        limit: 30,
        revision: sharedPage.revision,
        generation: sharedPage.generation,
        turnRevision: sharedTurn.turnRevision,
      }),
    ),
  );
  const coldSharedSteps = ConversationStepsOutputSchema.parse(
    await new ConversationReader().readSteps(
      sharedSession,
      ConversationStepsInputSchema.parse({ key: sharedSession.key, turnId: sharedTurn.id, offset: 0, limit: 30 }),
    ),
  );
  assert.equal(warmSharedSteps.staleRevision, false);
  assert.equal(warmSharedSteps.steps.length, 30);
  assert.deepEqual(warmSharedSteps, coldSharedSteps);
  assert.equal(sharedReader.getStats().stepHydrationDiskReads, 1);

  // 2. R9-Perf #2 (b) + R9-Bug #3: Early 256 KiB stop on 70 distinct-line compacted steps + staleRevision on in-place overwrite!
  const distinctId = randomUUID();
  const distinctPath = join(host.claude, "projects", "-work-r9-distinct-steps", `${distinctId}.jsonl`);
  const origStep12 = "STEP12_ORIG_".repeat(400); // 4,800 bytes
  const editStep12 = "STEP12_EDIT_".repeat(400); // exact same 4,800 bytes
  assert.equal(origStep12.length, editStep12.length);

  const makeDistinctDoc = (step12Output: string) => {
    const recs: object[] = [
      { type: "user", uuid: "ds-u0", sessionId: distinctId, timestamp: "2026-02-02T13:10:00Z", message: { role: "user", content: "Run 70 steps" } },
    ];
    for (let i = 0; i < 70; i += 1) {
      recs.push(
        {
          type: "assistant",
          uuid: `ds-a-${i}`,
          sessionId: distinctId,
          requestId: `ds-r-${i}`,
          timestamp: "2026-02-02T13:10:01Z",
          message: {
            id: `ds-m-${i}`,
            role: "assistant",
            model: "claude-sonnet-4-5",
            content: [{ type: "tool_use", id: `ds-tool-${i}`, name: "Bash", input: { payload: `DARG_${i}_${"X".repeat(4200)}` } }],
          },
        },
        {
          type: "user",
          uuid: `ds-tr-${i}`,
          sessionId: distinctId,
          timestamp: "2026-02-02T13:10:02Z",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: `ds-tool-${i}`,
                content: i === 12 ? step12Output : `DOUT_${i}_${"Y".repeat(4200)}`,
              },
            ],
          },
        },
      );
    }
    return jsonl(recs);
  };

  await writeFileDeep(distinctPath, makeDistinctDoc(origStep12));
  const origDistinctStat = await stat(distinctPath);

  const scan2 = await new Scanner().scan(host.roots);
  const distinctSession = [...scan2.sessions.values()].find((s) => s.sessionId === distinctId);
  assert.ok(distinctSession);

  const distinctReader = new ConversationReader({
    maxSingleEntryBytes: 512 * 1024,
    maxCacheBytes: 1024 * 1024,
    compactRetainTailTurns: 4,
    compactRetainTailSteps: 10,
  });
  const distPage = ConversationOutputSchema.parse(
    await distinctReader.read(distinctSession, ConversationInputSchema.parse({ key: distinctSession.key, order: "desc", limit: 2, maxInlineSteps: 0 })),
  );
  assert.equal(distinctReader.getStats().compactedEntries, 1);
  assert.equal(distinctReader.getStats().stepHydrationDiskReads, 0);

  const distTurn = distPage.turns[0];
  const warmBudgetSteps = ConversationStepsOutputSchema.parse(
    await distinctReader.readSteps(
      distinctSession,
      ConversationStepsInputSchema.parse({
        key: distinctSession.key,
        turnId: distTurn.id,
        offset: 0,
        limit: 60,
        revision: distPage.revision,
        generation: distPage.generation,
        turnRevision: distTurn.turnRevision,
      }),
    ),
  );
  const coldBudgetSteps = ConversationStepsOutputSchema.parse(
    await new ConversationReader().readSteps(
      distinctSession,
      ConversationStepsInputSchema.parse({ key: distinctSession.key, turnId: distTurn.id, offset: 0, limit: 60 }),
    ),
  );
  assert.equal(warmBudgetSteps.staleRevision, false);
  assert.equal(warmBudgetSteps.hasMore, true);
  assert.ok(warmBudgetSteps.steps.length >= 20 && warmBudgetSteps.steps.length < 40);
  assert.deepEqual(warmBudgetSteps, coldBudgetSteps);
  const diskReads = distinctReader.getStats().stepHydrationDiskReads;
  assert.ok(
    diskReads > 0 && diskReads <= (warmBudgetSteps.steps.length + 1) * 2,
    `Expected early 256 KiB hydration stop (<= ${(warmBudgetSteps.steps.length + 1) * 2} reads), got ${diskReads}`,
  );

  // Concurrent same-length in-place overwrite on compacted step 12 -> readSteps NEVER returns missing/tampered preview with staleRevision: false!
  const overwriteDistinct = async (nextDoc: string, bumpMtime?: { atime: Date; mtime: Date }) => {
    const buf = Buffer.from(nextDoc, "utf8");
    const fh = await open(distinctPath, "r+");
    try {
      await fh.write(buf, 0, buf.length, 0);
    } finally {
      await fh.close();
    }
    if (bumpMtime) await utimes(distinctPath, bumpMtime.atime, bumpMtime.mtime);
  };

  const [racedSteps] = await Promise.all([
    distinctReader.readSteps(
      distinctSession,
      ConversationStepsInputSchema.parse({
        key: distinctSession.key,
        turnId: distTurn.id,
        offset: 10,
        limit: 5,
        revision: distPage.revision,
        generation: distPage.generation,
        turnRevision: distTurn.turnRevision,
      }),
    ),
    overwriteDistinct(makeDistinctDoc(editStep12), {
      atime: new Date(origDistinctStat.atimeMs + 2_000),
      mtime: new Date(origDistinctStat.mtimeMs + 2_000),
    }),
  ]);
  const parsedRacedSteps = ConversationStepsOutputSchema.parse(racedSteps);
  if (!parsedRacedSteps.staleRevision) {
    assert.equal(parsedRacedSteps.revision, distPage.revision);
    const s12 = parsedRacedSteps.steps.find((s) => s.index === 12);
    assert.ok(s12?.outputPreview?.startsWith("STEP12_ORIG_"));
  } else {
    assert.deepEqual(parsedRacedSteps.steps, []);
  }

  // After overwrite settles, calling readSteps with stale rev1 strictly returns staleRevision: true, and fresh read+readSteps returns V2!
  const staleStepsAfter = ConversationStepsOutputSchema.parse(
    await distinctReader.readSteps(
      distinctSession,
      ConversationStepsInputSchema.parse({
        key: distinctSession.key,
        turnId: distTurn.id,
        offset: 10,
        limit: 5,
        revision: distPage.revision,
        generation: distPage.generation,
        turnRevision: distTurn.turnRevision,
      }),
    ),
  );
  assert.equal(staleStepsAfter.staleRevision, true);
  assert.deepEqual(staleStepsAfter.steps, []);

  const freshDistPage = ConversationOutputSchema.parse(
    await distinctReader.read(distinctSession, ConversationInputSchema.parse({ key: distinctSession.key, order: "desc", limit: 2, maxInlineSteps: 0 })),
  );
  const freshDistSteps = ConversationStepsOutputSchema.parse(
    await distinctReader.readSteps(
      distinctSession,
      ConversationStepsInputSchema.parse({
        key: distinctSession.key,
        turnId: freshDistPage.turns[0].id,
        offset: 10,
        limit: 5,
        revision: freshDistPage.revision,
        generation: freshDistPage.generation,
        turnRevision: freshDistPage.turns[0].turnRevision,
      }),
    ),
  );
  assert.equal(freshDistSteps.staleRevision, false);
  assert.ok(freshDistSteps.steps.find((s) => s.index === 12)?.outputPreview?.startsWith("STEP12_EDIT_"));
});
