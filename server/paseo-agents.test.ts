import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import {
  PaseoAgentControlInputSchema,
  PaseoAgentsDeleteInputSchema,
  PaseoAgentsDeleteOutputSchema,
  PaseoAgentsListInputSchema,
  PaseoAgentsListOutputSchema,
} from "../shared/agents-schema";
import { AgentTelemetryInputSchema, AgentTelemetryOutputSchema } from "../shared/usage-schema";
import {
  extractProviderProfiles,
  paseoAgentById,
  paseoAgents,
  resolveCanonicalProvider,
  unwrapNativeSessionId,
} from "./live";
import {
  BudgetTimeoutError,
  derivePaseoAgentBucket,
  parseCliDeleteConfirmation,
  PaseoAgentService,
  runPaseoCli,
  type HostDaemonClient,
  type PaseoAgentsApiLike,
  type PaseoAgentSnapshotLike,
} from "./paseo-agents";
import { makeHost, manager, writeFileDeep, writeTranscript } from "./testkit";

function makeSnapshot(overrides: Partial<PaseoAgentSnapshotLike> & { id: string }): PaseoAgentSnapshotLike {
  return {
    provider: "claude",
    cwd: "/work/app",
    workspaceId: "ws-1",
    model: "claude-sonnet-4-5",
    createdAt: "2026-02-01T10:00:00.000Z",
    updatedAt: "2026-02-01T10:05:00.000Z",
    lastUserMessageAt: "2026-02-01T10:04:00.000Z",
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    persistence: null,
    title: "Sample Agent",
    labels: {},
    requiresAttention: false,
    attentionReason: null,
    archivedAt: null,
    background: false,
    ...overrides,
  };
}

it("unwraps Antigravity plugin sessionId envelopes and resolves custom provider profiles", () => {
  const convId = "fdbb1ff3-5d05-401e-8c7e-112bc2ca5579";
  assert.equal(
    unwrapNativeSessionId(`plugin:{"version":1,"data":{"sessionId":"${convId}"}}`),
    convId,
  );
  assert.equal(unwrapNativeSessionId("plain-session-123"), "plain-session-123");
  assert.equal(unwrapNativeSessionId(null), "");

  const profiles = extractProviderProfiles({
    agents: {
      providers: {
        "codex-config-guard": { extends: "codex" },
        "claude-config-guard": { extends: "claude" },
        "antigravity-config-guard": { extends: "acp" },
        "custom-env-only": { extends: "acp", env: { CODEX_HOME: "~/.codex-alt", SECRET_KEY: "ignored" } },
      },
    },
  });
  assert.equal(resolveCanonicalProvider("codex-config-guard", profiles), "codex");
  assert.equal(resolveCanonicalProvider("claude-config-guard", profiles), "claude");
  assert.equal(resolveCanonicalProvider("antigravity-config-guard", profiles), "antigravity");
  assert.equal(resolveCanonicalProvider("custom-env-only", profiles), "codex");
  assert.equal(resolveCanonicalProvider("agy", profiles), "antigravity");
  assert.equal(resolveCanonicalProvider("opencode", profiles), null);
});

it("derives all 5 Paseo agent buckets with exact priority precedence", () => {
  assert.equal(
    derivePaseoAgentBucket(
      makeSnapshot({ id: "a1", archivedAt: "2026-02-01T11:00:00Z", status: "running", pendingPermissions: [{ id: "p1" }] }),
    ),
    "archived",
  );
  assert.equal(
    derivePaseoAgentBucket(makeSnapshot({ id: "a2", status: "running", pendingPermissions: [{ id: "p1" }] })),
    "needs_input",
  );
  assert.equal(
    derivePaseoAgentBucket(makeSnapshot({ id: "a3", status: "idle", attentionReason: "permission", requiresAttention: true })),
    "needs_input",
  );
  assert.equal(derivePaseoAgentBucket(makeSnapshot({ id: "a4", status: "running" })), "running");
  assert.equal(derivePaseoAgentBucket(makeSnapshot({ id: "a5", status: "initializing" })), "running");
  assert.equal(
    derivePaseoAgentBucket(makeSnapshot({ id: "a6", status: "idle", backgroundWork: { count: 1, runningCount: 1 } })),
    "running",
  );
  assert.equal(
    derivePaseoAgentBucket(makeSnapshot({ id: "a7", status: "error", requiresAttention: true, attentionReason: "error" })),
    "attention",
  );
  assert.equal(derivePaseoAgentBucket(makeSnapshot({ id: "a8", status: "idle", requiresAttention: false })), "done");
});

it("lists paginated 5-state agents, enforces per-target re-check/CAS before delete, and verifies post-delete absence", async (t) => {
  const host = await makeHost("paseo-agents-ops");
  t.after(host.cleanup);

  const agyConvId = randomUUID();
  const store = new Map<string, PaseoAgentSnapshotLike>(
    [
      makeSnapshot({ id: "ag-input", provider: "claude-config-guard", pendingPermissions: [{ id: "perm-1" }], status: "running" }),
      makeSnapshot({
        id: "ag-running",
        provider: "antigravity-config-guard",
        status: "running",
        persistence: { provider: "antigravity", sessionId: `plugin:{"version":1,"data":{"sessionId":"${agyConvId}"}}` },
      }),
      makeSnapshot({ id: "ag-attn", provider: "codex-config-guard", status: "error", requiresAttention: true, attentionReason: "error" }),
      makeSnapshot({ id: "ag-done", provider: "claude", status: "idle" }),
      makeSnapshot({ id: "ag-arch-1", provider: "codex", status: "closed", archivedAt: "2026-02-01T09:00:00Z" }),
      makeSnapshot({ id: "ag-arch-2", provider: "claude", status: "closed", archivedAt: "2026-02-01T08:00:00Z" }),
      makeSnapshot({ id: "ag-arch-conflict", provider: "claude", status: "closed", archivedAt: "2026-02-01T07:30:00Z" }),
      makeSnapshot({ id: "ag-arch-race-active", provider: "claude", status: "closed", archivedAt: "2026-02-01T07:00:00Z" }),
      makeSnapshot({ id: "ag-arch-ghost-ack", provider: "claude", status: "closed", archivedAt: "2026-02-01T06:00:00Z" }),
      makeSnapshot({ id: "ag-bg", provider: "claude", status: "idle", background: true }),
    ].map((a) => [a.id, a]),
  );

  const reloadCalls: string[] = [];
  const archiveCalls: string[] = [];
  const listCursors: (string | undefined)[] = [];

  const mockPaseo: PaseoAgentsApiLike = {
    agents: {
      async list(options) {
        const all = [...store.values()];
        const cursor = options?.page?.cursor;
        listCursors.push(cursor);
        if (!cursor) {
          return {
            entries: all.slice(0, 4).map((agent) => ({ agent })),
            pageInfo: { nextCursor: "page-2", hasMore: true },
          };
        }
        return {
          entries: all.slice(4).map((agent) => ({ agent })),
          pageInfo: { nextCursor: null, hasMore: false },
        };
      },
      ref(id) {
        return {
          async refresh() {
            const found = store.get(id);
            return found ? { agent: found } : null;
          },
          async reload() {
            reloadCalls.push(id);
            const found = store.get(id);
            return found ? { agent: { ...found, archivedAt: null } } : null;
          },
          async archive() {
            archiveCalls.push(id);
            return { archivedAt: "2026-02-01T12:00:00Z" };
          },
        };
      },
    },
    config: {
      async get() {
        return {
          config: {
            agents: {
              providers: {
                "claude-config-guard": { extends: "claude" },
                "codex-config-guard": { extends: "codex" },
                "antigravity-config-guard": { extends: "acp" },
              },
            },
          },
        };
      },
    },
  };

  const deletedCalls: string[] = [];
  const canceledIds: string[] = [];
  const clearedIds: string[] = [];
  let daemonConnects = 0;
  let daemonCloses = 0;

  const mockDaemon: HostDaemonClient = {
    async fetchAgent(id) {
      const found = store.get(id);
      return found ? { agent: found } : null;
    },
    async deleteAgent(id) {
      deletedCalls.push(id);
      // Simulate mid-batch race: right after deleting ag-arch-1, ag-arch-race-active starts an activeTurn!
      if (id === "ag-arch-1") {
        store.delete(id);
        const raced = store.get("ag-arch-race-active");
        if (raced) {
          store.set("ag-arch-race-active", { ...raced, activeTurn: { turnId: "t-live", startedAt: "2026-02-01T12:00:00Z" } });
        }
        return;
      }
      // Simulate Paseo 0.18.2 false-positive `agent_deleted` ack where agent still remains in storage!
      if (id === "ag-arch-ghost-ack") {
        return;
      }
      store.delete(id);
    },
    async cancelAgent(id) {
      canceledIds.push(id);
    },
    async clearAgentAttention(id) {
      clearedIds.push(...(Array.isArray(id) ? id : [id]));
    },
    async close() {
      daemonCloses += 1;
    },
  };

  const service = new PaseoAgentService({
    paseoHome: host.paseo,
    connectDaemon: async () => {
      daemonConnects += 1;
      return mockDaemon;
    },
  });

  // 1. Multi-page list + provider resolution + AGY envelope unwrap + background filter.
  const listed = PaseoAgentsListOutputSchema.parse(
    await service.list(mockPaseo, PaseoAgentsListInputSchema.parse({})),
  );
  assert.deepEqual(listCursors, [undefined, "page-2"]);
  assert.equal(listed.counts.archived, 5);
  assert.equal(listed.items.some((i) => i.id === "ag-bg"), false);
  const agyItem = listed.items.find((i) => i.id === "ag-running");
  assert.equal(agyItem?.resolvedProvider, "antigravity");
  assert.equal(agyItem?.sessionId, agyConvId);

  // 2. Unarchive guard: NEVER calls .reload() on live non-archived or active-turn agent; DOES call .reload() on idle archived agent.
  const unarchLive = await service.control(mockPaseo, PaseoAgentControlInputSchema.parse({ agentId: "ag-running", action: "unarchive" }));
  assert.equal(unarchLive.ok, true);
  assert.deepEqual(reloadCalls, []);

  // Archived agent with background work must not be interrupted by reload().
  store.set("ag-arch-busy", makeSnapshot({ id: "ag-arch-busy", archivedAt: "2026-02-01T05:00:00Z", backgroundWork: { count: 1 } }));
  const unarchBusy = await service.control(mockPaseo, { agentId: "ag-arch-busy", action: "unarchive" });
  assert.equal(unarchBusy.ok, false);
  assert.deepEqual(reloadCalls, []);
  store.delete("ag-arch-busy");

  const unarchArchived = await service.control(mockPaseo, PaseoAgentControlInputSchema.parse({ agentId: "ag-arch-1", action: "unarchive" }));
  assert.equal(unarchArchived.ok, true);
  assert.deepEqual(reloadCalls, ["ag-arch-1"]);

  // 3. Archive, stop, and markRead actions.
  assert.equal((await service.control(mockPaseo, { agentId: "ag-done", action: "archive" })).ok, true);
  assert.deepEqual(archiveCalls, ["ag-done"]);
  assert.equal((await service.control(mockPaseo, { agentId: "ag-running", action: "stop" })).ok, true);
  assert.deepEqual(canceledIds, ["ag-running"]);
  assert.equal((await service.control(mockPaseo, { agentId: "ag-attn", action: "markRead" })).ok, true);
  assert.deepEqual(clearedIds, ["ag-attn"]);

  // 4. Safe permanent delete with per-target re-check, expectedArchivedAt CAS, mid-batch race guard, and post-delete verification!
  daemonConnects = 0;
  daemonCloses = 0;
  const delOut = await service.deleteArchived(
    mockPaseo,
    PaseoAgentsDeleteInputSchema.parse({
      targets: [
        { id: "ag-running", expectedArchivedAt: "2026-02-01T00:00:00Z" },
        { id: "ag-missing", expectedArchivedAt: "2026-02-01T00:00:00Z" },
        { id: "ag-arch-conflict", expectedArchivedAt: "2026-02-01T01:00:00Z" }, // stale archivedAt!
        { id: "ag-arch-1", expectedArchivedAt: "2026-02-01T09:00:00Z" },
        { id: "ag-arch-race-active", expectedArchivedAt: "2026-02-01T07:00:00Z" }, // becomes active mid-batch!
        { id: "ag-arch-ghost-ack", expectedArchivedAt: "2026-02-01T06:00:00Z" }, // daemon acks without removing!
        { id: "ag-arch-2", expectedArchivedAt: "2026-02-01T08:00:00Z" },
      ],
      confirm: true,
    }),
  );

  assert.equal(daemonConnects, 1);
  assert.equal(daemonCloses, 1);
  const parsedDelOut = PaseoAgentsDeleteOutputSchema.parse(delOut);
  assert.equal(parsedDelOut.deletedCount, 2);
  assert.equal(parsedDelOut.skippedCount, 4);
  assert.equal(parsedDelOut.deferredCount, 0);
  assert.equal(parsedDelOut.failedCount, 1);
  assert.equal(
    parsedDelOut.deletedCount + parsedDelOut.skippedCount + parsedDelOut.deferredCount + parsedDelOut.failedCount,
    parsedDelOut.results.length,
  );
  assert.deepEqual(deletedCalls, ["ag-arch-1", "ag-arch-ghost-ack", "ag-arch-2"]);

  const byRes = new Map(delOut.results.map((r) => [r.agentId, r]));
  assert.equal(byRes.get("ag-running")?.reason, "not_archived");
  assert.equal(byRes.get("ag-running")?.outcome, "skipped");
  assert.equal(byRes.get("ag-missing")?.reason, "not_found");
  assert.equal(byRes.get("ag-arch-conflict")?.reason, "conflict");
  assert.equal(byRes.get("ag-arch-conflict")?.outcome, "skipped");
  assert.equal(byRes.get("ag-arch-race-active")?.reason, "running");
  assert.equal(byRes.get("ag-arch-race-active")?.outcome, "skipped");
  assert.equal(byRes.get("ag-arch-ghost-ack")?.ok, false);
  assert.equal(byRes.get("ag-arch-ghost-ack")?.outcome, "failed");
  assert.equal(byRes.get("ag-arch-1")?.outcome, "deleted");
  assert.equal(byRes.get("ag-arch-2")?.outcome, "deleted");

  // 5. CLI fallback validates JSON stdout (never treats exit 0 with deletedCount: 0 as success!).
  store.set("ag-cli-fail", makeSnapshot({ id: "ag-cli-fail", status: "closed", archivedAt: "2026-02-01T04:00:00Z" }));
  store.set("ag-cli-ok", makeSnapshot({ id: "ag-cli-ok", status: "closed", archivedAt: "2026-02-01T03:00:00Z" }));

  const cliInvocations: string[][] = [];
  const fallbackService = new PaseoAgentService({
    paseoHome: host.paseo,
    connectDaemon: async () => null,
    runCli: async (args) => {
      cliInvocations.push(args);
      if (args[1] === "delete" && args[2] === "ag-cli-fail") {
        // Exit 0 but deletedCount: 0 (Paseo CLI caught error).
        return { stdout: JSON.stringify({ data: { deletedCount: 0, agentIds: [] } }), stderr: "Warning: Failed" };
      }
      if (args[1] === "delete" && args[2] === "ag-cli-ok") {
        store.delete("ag-cli-ok");
        return { stdout: JSON.stringify({ data: { deletedCount: 1, agentIds: ["ag-cli-ok"] } }), stderr: "" };
      }
      return { stdout: "{}", stderr: "" };
    },
  });

  await fallbackService.control(mockPaseo, { agentId: "ag-running", action: "stop" });
  const cliDel = await fallbackService.deleteArchived(mockPaseo, {
    targets: [
      { id: "ag-cli-fail", expectedArchivedAt: "2026-02-01T04:00:00Z" },
      { id: "ag-cli-ok", expectedArchivedAt: "2026-02-01T03:00:00Z" },
    ],
    confirm: true,
  });
  assert.equal(cliDel.deletedCount, 1);
  assert.equal(cliDel.failedCount, 1);
  assert.equal(cliDel.results[0].ok, false);
  assert.equal(cliDel.results[0].outcome, "failed");
  assert.equal(cliDel.results[1].ok, true);
  assert.equal(cliDel.results[1].outcome, "deleted");
  assert.deepEqual(cliInvocations, [
    ["agent", "stop", "ag-running", "--json"],
    ["agent", "delete", "ag-cli-fail", "--json"],
    ["agent", "delete", "ag-cli-ok", "--json"],
  ]);
});

it("resolves live agentTelemetry O(1) directly from disk, deduplicates concurrent calls, and caches negative misses", async (t) => {
  const host = await makeHost("agent-telemetry-direct");
  t.after(host.cleanup);

  await writeFileDeep(
    join(host.paseo, "config.json"),
    JSON.stringify({
      agents: {
        providers: {
          "antigravity-config-guard": { extends: "acp" },
          "codex-config-guard": { extends: "codex" },
        },
      },
    }),
  );

  // 1. Unscanned live Antigravity agent with plugin:{...} sessionId envelope on disk.
  const agyAgentId = "agent-agy-1";
  const agyConvId = randomUUID();
  await writeFileDeep(
    join(host.paseo, "agents", "work-app", `${agyAgentId}.json`),
    JSON.stringify({
      id: agyAgentId,
      provider: "antigravity-config-guard",
      cwd: "/work/app",
      title: "Live AGY",
      lastStatus: "running",
      createdAt: "2026-02-01T10:00:00Z",
      persistence: {
        provider: "antigravity",
        sessionId: `plugin:{"version":1,"data":{"sessionId":"${agyConvId}"}}`,
        nativeHandle: null,
      },
    }),
  );
  await writeFileDeep(
    join(host.antigravity, "brain", agyConvId, ".system_generated", "logs", "transcript.jsonl"),
    `${JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: "2026-02-01T10:01:00Z",
      model: "gemini-4-neon",
      input_tokens: 1500,
      cache_read_tokens: 3500,
      output_tokens: 200,
    })}\n`,
  );

  const diskMap = await paseoAgents(host.paseo);
  assert.equal(diskMap.get(agyConvId)?.agentId, agyAgentId);
  const directRec = await paseoAgentById(host.paseo, agyAgentId);
  assert.equal(directRec?.sessionId, agyConvId);

  // 2. Unscanned live Codex session indexed in state_5.sqlite.
  const codexId = randomUUID();
  const rolloutPath = join(host.codex, "sessions", "2026", "02", "01", `rollout-2026-02-01T10-00-00-${codexId}.jsonl`);
  await writeFileDeep(
    rolloutPath,
    [
      JSON.stringify({ type: "session_meta", timestamp: "2026-02-01T10:00:00Z", payload: { id: codexId, cwd: "/work/app" } }),
      JSON.stringify({ type: "turn_context", timestamp: "2026-02-01T10:00:01Z", payload: { model: "gpt-5.3-codex" } }),
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-02-01T10:00:02Z",
        payload: { response_id: "r-1", usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 100, total_tokens: 4100 } },
      }),
    ].join("\n") + "\n",
  );
  const stateDb = new DatabaseSync(join(host.codex, "state_5.sqlite"));
  try {
    stateDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, model_provider TEXT, cwd TEXT);");
    stateDb.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)").run(codexId, rolloutPath, "openai", "/work/app");
  } finally {
    stateDb.close();
  }

  // 3. Unscanned live Claude session probed directly from encoded cwd.
  const claudeId = randomUUID();
  await writeTranscript(host, "-work-app", claudeId, [
    {
      type: "assistant",
      sessionId: claudeId,
      requestId: "c-1",
      timestamp: "2026-02-01T10:00:05Z",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 200, cache_read_input_tokens: 800, cache_creation_input_tokens: 0, output_tokens: 50 },
      },
    },
  ]);

  let rootsDiscoveries = 0;
  let currentMs = Date.parse("2026-02-01T10:05:00Z");
  const service = manager(host, {
    now: () => currentMs,
    roots: async () => {
      rootsDiscoveries += 1;
      return host.roots;
    },
  });

  // Concurrent identical telemetry calls share a single in-flight promise.
  const [agyTelA, agyTelB] = await Promise.all([
    service.agentTelemetry(AgentTelemetryInputSchema.parse({ agentId: agyAgentId })),
    service.agentTelemetry(AgentTelemetryInputSchema.parse({ agentId: agyAgentId })),
  ]);
  assert.strictEqual(agyTelA, agyTelB);
  const agyTel = AgentTelemetryOutputSchema.parse(agyTelA);
  assert.equal(agyTel.found, true);
  assert.equal(agyTel.provider, "antigravity");
  assert.equal(agyTel.sessionId, agyConvId);
  assert.equal(agyTel.state, "running");
  assert.equal(agyTel.telemetry?.context.usedTokens, 5000);
  assert.equal(agyTel.hasSwarm, false);

  const codexTel = AgentTelemetryOutputSchema.parse(
    await service.agentTelemetry(AgentTelemetryInputSchema.parse({ provider: "codex-config-guard", sessionId: codexId, cwd: "/work/app" })),
  );
  assert.equal(codexTel.found, true);
  assert.equal(codexTel.provider, "codex");
  assert.equal(codexTel.telemetry?.context.usedTokens, 4000);

  const claudeTel = AgentTelemetryOutputSchema.parse(
    await service.agentTelemetry(AgentTelemetryInputSchema.parse({ provider: "claude", sessionId: claudeId, cwd: "/work/app" })),
  );
  assert.equal(claudeTel.found, true);
  assert.equal(claudeTel.provider, "claude");
  assert.equal(claudeTel.telemetry?.context.usedTokens, 1000);

  // Missing target hits negative miss cache for 20s, then re-probes after TTL expires.
  const missingId = randomUUID();
  const miss1 = await service.agentTelemetry(AgentTelemetryInputSchema.parse({ provider: "claude", sessionId: missingId }));
  assert.equal(miss1.found, false);
  // Write file into a non-encoded project folder while negative miss TTL is active.
  await writeTranscript(host, "other-proj", missingId, [
    {
      type: "assistant",
      sessionId: missingId,
      requestId: "m-1",
      timestamp: "2026-02-01T10:05:05Z",
      message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 50, output_tokens: 10 } },
    },
  ]);
  const missCached = await service.agentTelemetry(AgentTelemetryInputSchema.parse({ provider: "claude", sessionId: missingId }));
  assert.equal(missCached.found, false);
  // Advance past 20s miss TTL -> discovers newly written session cleanly.
  currentMs += 25_000;
  const foundAfterTtl = await service.agentTelemetry(AgentTelemetryInputSchema.parse({ provider: "claude", sessionId: missingId }));
  assert.equal(foundAfterTtl.found, true);
  assert.equal(foundAfterTtl.telemetry?.context.usedTokens, 50);

  assert.equal(rootsDiscoveries, 1);
});

it("enforces exact agent IDs, strict pre-flight id_mismatch guard, RPC deadline deferrals, and bounded CLI timeouts", async (t) => {
  const host = await makeHost("paseo-agents-r2");
  t.after(host.cleanup);

  // 1. Schema rejects ambiguous short prefixes, titles with whitespace, missing/null/empty expectedArchivedAt, and agentIds-only input.
  assert.equal(
    PaseoAgentsDeleteInputSchema.safeParse({ targets: [{ id: "ag-1", expectedArchivedAt: "2026-02-01T01:00:00Z" }], confirm: true }).success,
    false,
  );
  assert.equal(
    PaseoAgentsDeleteInputSchema.safeParse({ targets: [{ id: "My Agent Title", expectedArchivedAt: "2026-02-01T01:00:00Z" }], confirm: true }).success,
    false,
  );
  assert.equal(
    PaseoAgentsDeleteInputSchema.safeParse({ targets: [{ id: "ag-exact-01" }], confirm: true }).success,
    false,
  );
  assert.equal(
    PaseoAgentsDeleteInputSchema.safeParse({ targets: [{ id: "ag-exact-01", expectedArchivedAt: null }], confirm: true }).success,
    false,
  );
  assert.equal(
    PaseoAgentsDeleteInputSchema.safeParse({ targets: [{ id: "ag-exact-01", expectedArchivedAt: "   " }], confirm: true }).success,
    false,
  );
  assert.equal(
    PaseoAgentsDeleteInputSchema.safeParse({ agentIds: ["ag-exact-01"], confirm: true }).success,
    false,
  );
  assert.equal(
    PaseoAgentsDeleteInputSchema.safeParse({ targets: [{ id: "ag-exact-01", expectedArchivedAt: "2026-02-01T01:00:00Z" }], confirm: true }).success,
    true,
  );

  // 2. Strict live.id === target.id guard prevents destructive mutation on prefix/alias resolution!
  const store = new Map<string, PaseoAgentSnapshotLike>([
    ["ag-target-01", makeSnapshot({ id: "ag-target-01", status: "closed", archivedAt: "2026-02-01T01:00:00Z" })],
    ["ag-target-02", makeSnapshot({ id: "ag-target-02", status: "closed", archivedAt: "2026-02-01T02:00:00Z" })],
    ["ag-target-03", makeSnapshot({ id: "ag-target-03", status: "closed", archivedAt: "2026-02-01T03:00:00Z" })],
  ]);

  const mockPaseo: PaseoAgentsApiLike = {
    agents: {
      async list() {
        return { entries: [...store.values()].map((agent) => ({ agent })), pageInfo: { nextCursor: null, hasMore: false } };
      },
      ref(id) {
        return {
          async refresh() {
            const found = store.get(id);
            return found ? { agent: found } : null;
          },
          async reload() {
            return null;
          },
          async archive() {
            return { archivedAt: "2026-02-01T12:00:00Z" };
          },
        };
      },
    },
  };

  let nowMs = 1_000_000;
  const deletedIds: string[] = [];
  const connectTimeouts: Array<number | undefined> = [];

  const mockDaemon: HostDaemonClient = {
    async fetchAgent(id) {
      if (id === "ag-alias-01") {
        // Simulate daemon resolving a prefix/alias to a DIFFERENT agent ID.
        return { agent: makeSnapshot({ id: "ag-alias-01-resolved-other", status: "closed", archivedAt: "2026-02-01T01:00:00Z" }) };
      }
      const found = store.get(id);
      return found ? { agent: found } : null;
    },
    async deleteAgent(id) {
      deletedIds.push(id);
      store.delete(id);
      // Advance clock by 2,600ms so remaining budget falls below the 1,500ms floor after target 1!
      nowMs += 2_600;
    },
    async cancelAgent() {
      // Noop
    },
    async clearAgentAttention() {
      // Noop
    },
    async close() {
      // Noop
    },
  };

  const budgetService = new PaseoAgentService({
    paseoHome: host.paseo,
    now: () => nowMs,
    deleteBudgetMs: 4_000,
    connectDaemon: async (timeoutMs) => {
      connectTimeouts.push(timeoutMs);
      return mockDaemon;
    },
  });

  const budgetOut = PaseoAgentsDeleteOutputSchema.parse(
    await budgetService.deleteArchived(
      mockPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [
          { id: "ag-alias-01", expectedArchivedAt: "2026-02-01T01:00:00Z" },
          { id: "ag-target-01", expectedArchivedAt: "2026-02-01T01:00:00Z" },
          { id: "ag-target-02", expectedArchivedAt: "2026-02-01T02:00:00Z" },
          { id: "ag-target-03", expectedArchivedAt: "2026-02-01T03:00:00Z" },
        ],
        confirm: true,
      }),
    ),
  );

  assert.equal(connectTimeouts.length, 1);
  assert.ok((connectTimeouts[0] ?? 0) <= 5_000);
  assert.deepEqual(deletedIds, ["ag-target-01"]);
  assert.equal(budgetOut.skippedCount, 1);
  assert.equal(budgetOut.deletedCount, 1);
  assert.equal(budgetOut.deferredCount, 2);
  assert.equal(budgetOut.failedCount, 0);
  assert.equal(
    budgetOut.deletedCount + budgetOut.skippedCount + budgetOut.deferredCount + budgetOut.failedCount,
    budgetOut.results.length,
  );
  assert.equal(budgetOut.results[0].outcome, "skipped");
  assert.equal(budgetOut.results[0].reason, "id_mismatch");
  assert.equal(budgetOut.results[1].outcome, "deleted");
  assert.equal(budgetOut.results[2].outcome, "deferred");
  assert.equal(budgetOut.results[2].reason, "timeout_budget");
  assert.equal(budgetOut.results[3].outcome, "deferred");
  assert.equal(budgetOut.results[3].reason, "timeout_budget");
  assert.equal(store.has("ag-target-02"), true);
  assert.equal(store.has("ag-target-03"), true);

  // 3. CLI fallback bounds timeout strictly under remaining budget & rejects ambiguous deletedCount !== 1 or mismatched agentIds.
  const cliTimeouts: Array<number | undefined> = [];
  let cliNow = 2_000_000;
  const cliService = new PaseoAgentService({
    paseoHome: host.paseo,
    now: () => cliNow,
    deleteBudgetMs: 6_000,
    connectDaemon: async () => null,
    runCli: async (args, timeoutMs) => {
      cliTimeouts.push(timeoutMs);
      if (args[2] === "ag-target-02") {
        // Ambiguous CLI output claiming deletedCount: 2 must be rejected as failed!
        return { stdout: JSON.stringify({ data: { deletedCount: 2, agentIds: ["ag-target-02", "ag-other-99"] } }), stderr: "" };
      }
      store.delete("ag-target-03");
      cliNow += 500;
      return { stdout: JSON.stringify({ data: { deletedCount: 1, agentIds: ["ag-target-03"] } }), stderr: "" };
    },
  });

  const cliOut = PaseoAgentsDeleteOutputSchema.parse(
    await cliService.deleteArchived(
      mockPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [
          { id: "ag-target-02", expectedArchivedAt: "2026-02-01T02:00:00Z" },
          { id: "ag-target-03", expectedArchivedAt: "2026-02-01T03:00:00Z" },
        ],
        confirm: true,
      }),
    ),
  );
  assert.equal(cliOut.failedCount, 1);
  assert.equal(cliOut.deletedCount, 1);
  assert.equal(cliOut.results[0].outcome, "failed");
  assert.equal(cliOut.results[1].outcome, "deleted");
  for (const tMs of cliTimeouts) {
    assert.ok(typeof tMs === "number" && tMs >= 1_000 && tMs <= 8_000 && tMs < 6_000);
  }
});

it("bounds genuinely hanging daemon awaits, prevents post-launch CLI retry, reconciles CLI output, guards unarchive null, and reports running Codex agents", async (t) => {
  const host = await makeHost("paseo-agents-r3");
  t.after(host.cleanup);

  // 1. Genuinely pending/hanging pre-flight fetchAgent promise is bounded by real timeout -> target + remaining deferred, socket closed!
  const store = new Map<string, PaseoAgentSnapshotLike>([
    ["ag-hang-01", makeSnapshot({ id: "ag-hang-01", status: "closed", archivedAt: "2026-02-01T01:00:00Z" })],
    ["ag-hang-02", makeSnapshot({ id: "ag-hang-02", status: "closed", archivedAt: "2026-02-01T02:00:00Z" })],
  ]);

  const mockPaseo: PaseoAgentsApiLike = {
    agents: {
      async list() {
        return { entries: [...store.values()].map((agent) => ({ agent })), pageInfo: { nextCursor: null, hasMore: false } };
      },
      ref(id) {
        return {
          async refresh() {
            const found = store.get(id);
            return found ? { agent: found } : null;
          },
          async reload() {
            return null;
          },
          async archive() {
            return { archivedAt: "2026-02-01T12:00:00Z" };
          },
        };
      },
    },
  };

  let closedOnFetchHang = 0;
  let deleteCalledOnFetchHang = 0;
  const fetchHangService = new PaseoAgentService({
    paseoHome: host.paseo,
    deleteBudgetMs: 180,
    minTargetBudgetFloorMs: 30,
    connectDaemon: async () => ({
      fetchAgent: () => new Promise(() => {
        // Intentionally never resolves!
      }),
      deleteAgent: async () => {
        deleteCalledOnFetchHang += 1;
      },
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => {
        closedOnFetchHang += 1;
      },
    }),
  });

  const t0 = Date.now();
  const fetchHangOut = PaseoAgentsDeleteOutputSchema.parse(
    await fetchHangService.deleteArchived(
      mockPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [
          { id: "ag-hang-01", expectedArchivedAt: "2026-02-01T01:00:00Z" },
          { id: "ag-hang-02", expectedArchivedAt: "2026-02-01T02:00:00Z" },
        ],
        confirm: true,
      }),
    ),
  );
  assert.ok(Date.now() - t0 < 2_000);
  assert.equal(deleteCalledOnFetchHang, 0);
  assert.equal(closedOnFetchHang, 1);
  assert.equal(fetchHangOut.deferredCount, 2);
  assert.equal(fetchHangOut.failedCount, 0);
  assert.equal(fetchHangOut.results[0].outcome, "deferred");
  assert.equal(fetchHangOut.results[0].reason, "timeout_budget");
  assert.equal(fetchHangOut.results[1].outcome, "deferred");

  // 2. Genuinely hanging deleteAgent AFTER dispatch -> target 1 is `failed`/`timeout_budget` (dispatched-unknown), target 2 is `deferred`!
  let closedOnDeleteHang = 0;
  const deleteHangService = new PaseoAgentService({
    paseoHome: host.paseo,
    deleteBudgetMs: 220,
    minTargetBudgetFloorMs: 30,
    connectDaemon: async () => ({
      fetchAgent: async (id) => {
        const found = store.get(id);
        return found ? { agent: found } : null;
      },
      deleteAgent: () => new Promise(() => {
        // Intentionally hangs after dispatch!
      }),
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => {
        closedOnDeleteHang += 1;
      },
    }),
  });
  const deleteHangOut = PaseoAgentsDeleteOutputSchema.parse(
    await deleteHangService.deleteArchived(
      mockPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [
          { id: "ag-hang-01", expectedArchivedAt: "2026-02-01T01:00:00Z" },
          { id: "ag-hang-02", expectedArchivedAt: "2026-02-01T02:00:00Z" },
        ],
        confirm: true,
      }),
    ),
  );
  assert.equal(closedOnDeleteHang, 1);
  assert.equal(deleteHangOut.failedCount, 1);
  assert.equal(deleteHangOut.deferredCount, 1);
  assert.equal(deleteHangOut.results[0].outcome, "failed");
  assert.equal(deleteHangOut.results[0].reason, "timeout_budget");
  assert.equal(deleteHangOut.results[1].outcome, "deferred");
  assert.equal(deleteHangOut.results[1].reason, "timeout_budget");

  // 3. runPaseoCli NEVER retries on nonzero exit/timeout after launch, ONLY on pre-dispatch ENOENT/EACCES/ENOTDIR!
  const callsAfterExit: string[] = [];
  await assert.rejects(
    runPaseoCli(["agent", "delete", "ag-hang-01", "--json"], {
      timeoutMs: 3_000,
      resolveCliBin: () => "/fake/paseo/bin.js",
      exec: async (cmd) => {
        callsAfterExit.push(cmd);
        const err = Object.assign(new Error("Command failed"), { exitCode: 1 });
        throw err;
      },
    }),
  );
  assert.equal(callsAfterExit.length, 1);

  const callsOnEnoent: string[] = [];
  const enoentRes = await runPaseoCli(["agent", "delete", "ag-hang-01", "--json"], {
    timeoutMs: 3_000,
    resolveCliBin: () => "/fake/paseo/bin.js",
    exec: async (cmd) => {
      callsOnEnoent.push(cmd);
      if (callsOnEnoent.length === 1) {
        const err = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
        throw err;
      }
      return { stdout: "{\"data\":{\"deletedCount\":1,\"agentIds\":[\"ag-hang-01\"]}}", stderr: "" };
    },
  });
  assert.equal(callsOnEnoent.length, 2);
  assert.equal(callsOnEnoent[1], "paseo");
  assert.equal(parseCliDeleteConfirmation(enoentRes.stdout, "ag-hang-01").ok, true);

  // 4. Strict CLI payload validation rejects non-string elements in agentIds, and CLI error/noise reconciles true deletions!
  assert.equal(
    parseCliDeleteConfirmation(JSON.stringify({ data: { deletedCount: 1, agentIds: ["ag-hang-01", null] } }), "ag-hang-01").ok,
    false,
  );
  const reconcileService = new PaseoAgentService({
    paseoHome: host.paseo,
    connectDaemon: async () => null,
    runCli: async (args) => {
      // Simulate agent actually deleted by CLI, followed by extra warning text breaking JSON parse.
      store.delete(args[2]);
      return { stdout: "WARN: extra log\nnot-json", stderr: "" };
    },
  });
  const recOut = await reconcileService.deleteArchived(
    mockPaseo,
    PaseoAgentsDeleteInputSchema.parse({
      targets: [{ id: "ag-hang-01", expectedArchivedAt: "2026-02-01T01:00:00Z" }],
      confirm: true,
    }),
  );
  assert.equal(recOut.deletedCount, 1);
  assert.equal(recOut.results[0].outcome, "deleted");

  // 5. Unarchive returns ok: false when reload() returns null (or still archived)!
  const unarchNull = await reconcileService.control(mockPaseo, { agentId: "ag-hang-02", action: "unarchive" });
  assert.equal(unarchNull.ok, false);

  // 6. R3-Bug #9: Running Codex agent with COMPLETE hints still checks live Paseo status and reports state="running"!
  const codexId = randomUUID();
  const codexRollout = join(host.codex, "sessions", "2026", "02", "01", `rollout-2026-02-01T10-00-00-${codexId}.jsonl`);
  await writeFileDeep(
    codexRollout,
    `${JSON.stringify({ type: "session_meta", timestamp: "2026-02-01T10:00:00Z", payload: { id: codexId, cwd: "/work/app" } })}\n` +
      `${JSON.stringify({ type: "event_msg", timestamp: "2026-02-01T10:00:01Z", payload: { type: "token_usage_record", response_id: "r1", usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } })}\n`,
  );
  const liveCodexPaseo: PaseoAgentsApiLike = {
    agents: {
      async list() {
        return { entries: [], pageInfo: { nextCursor: null, hasMore: false } };
      },
      ref(id) {
        return {
          async refresh() {
            return {
              agent: makeSnapshot({
                id,
                provider: "codex",
                status: "running",
                cwd: "/work/app",
                persistence: { provider: "codex", sessionId: codexId },
              }),
            };
          },
          async reload() {
            return null;
          },
          async archive() {
            return { archivedAt: "2026-02-01T12:00:00Z" };
          },
        };
      },
    },
  };
  const service = manager(host, { now: () => Date.now() + 86_400_000, recentMs: 90_000 });
  const codexTel = AgentTelemetryOutputSchema.parse(
    await service.agentTelemetry(
      AgentTelemetryInputSchema.parse({
        agentId: "ag-codex-live-1",
        provider: "codex",
        sessionId: codexId,
        cwd: "/work/app",
      }),
      liveCodexPaseo,
    ),
  );
  assert.equal(codexTel.found, true);
  assert.equal(codexTel.state, "running");
});

it("avoids post-deadline daemon.close() overrun and defers targets on pre-dispatch CLI budget timeouts", async (t) => {
  const host = await makeHost("paseo-agents-r4");
  t.after(host.cleanup);

  const store = new Map<string, PaseoAgentSnapshotLike>([
    ["ag-r4-target-01", makeSnapshot({ id: "ag-r4-target-01", status: "closed", archivedAt: "2026-02-01T01:00:00Z" })],
    ["ag-r4-target-02", makeSnapshot({ id: "ag-r4-target-02", status: "closed", archivedAt: "2026-02-01T02:00:00Z" })],
  ]);

  let refreshCalls = 0;
  const mockPaseo: PaseoAgentsApiLike = {
    agents: {
      async list() {
        return { entries: [...store.values()].map((agent) => ({ agent })), pageInfo: { nextCursor: null, hasMore: false } };
      },
      ref(id) {
        return {
          async refresh() {
            refreshCalls += 1;
            const found = store.get(id);
            return found ? { agent: found } : null;
          },
          async reload() {
            return null;
          },
          async archive() {
            return { archivedAt: "2026-02-01T12:00:00Z" };
          },
        };
      },
    },
  };

  // 1. Hanging daemon.close() after deadline elapsed must fire-and-forget (0 extra 500ms overrun!).
  let closeCalls = 0;
  const hangCloseService = new PaseoAgentService({
    paseoHome: host.paseo,
    deleteBudgetMs: 120,
    minTargetBudgetFloorMs: 30,
    connectDaemon: async () => ({
      fetchAgent: () => new Promise(() => {
        // Intentionally hangs until deadline elapses!
      }),
      deleteAgent: async () => undefined,
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: () => {
        closeCalls += 1;
        return new Promise(() => {
          // Intentionally never resolves!
        });
      },
    }),
  });

  const t0 = Date.now();
  const closeOut = PaseoAgentsDeleteOutputSchema.parse(
    await hangCloseService.deleteArchived(
      mockPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [
          { id: "ag-r4-target-01", expectedArchivedAt: "2026-02-01T01:00:00Z" },
          { id: "ag-r4-target-02", expectedArchivedAt: "2026-02-01T02:00:00Z" },
        ],
        confirm: true,
      }),
    ),
  );
  const elapsedMs = Date.now() - t0;
  assert.equal(closeCalls, 1);
  assert.ok(elapsedMs < 450, `Expected zero post-deadline daemon.close() overrun, took ${elapsedMs}ms`);
  assert.equal(closeOut.deferredCount, 2);
  assert.equal(closeOut.failedCount, 0);

  // 2. runPaseoCli throws pre-dispatch BudgetTimeoutError when remaining budget < 1,000ms after ENOENT.
  let cliClock = 5_000;
  await assert.rejects(
    runPaseoCli(["agent", "delete", "ag-r4-target-01", "--json"], {
      timeoutMs: 1_200,
      now: () => cliClock,
      resolveCliBin: () => "/missing/paseo/bin.js",
      exec: async () => {
        cliClock += 500;
        const err = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
        throw err;
      },
    }),
    (err: unknown) => err instanceof BudgetTimeoutError && err.preDispatch === true,
  );

  // 3. deleteArchived classifies pre-dispatch CLI BudgetTimeoutError as `deferred`/`timeout_budget` (untouched, no reconcile).
  refreshCalls = 0;
  const preDispatchCliService = new PaseoAgentService({
    paseoHome: host.paseo,
    connectDaemon: async () => null,
    runCli: async () => {
      throw new BudgetTimeoutError("Insufficient budget for CLI PATH fallback after pre-dispatch spawn error", true);
    },
  });

  const cliDeferOut = PaseoAgentsDeleteOutputSchema.parse(
    await preDispatchCliService.deleteArchived(
      mockPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [
          { id: "ag-r4-target-01", expectedArchivedAt: "2026-02-01T01:00:00Z" },
          { id: "ag-r4-target-02", expectedArchivedAt: "2026-02-01T02:00:00Z" },
        ],
        confirm: true,
      }),
    ),
  );
  assert.equal(refreshCalls, 1);
  assert.equal(cliDeferOut.deferredCount, 2);
  assert.equal(cliDeferOut.failedCount, 0);
  assert.equal(cliDeferOut.results[0].outcome, "deferred");
  assert.equal(cliDeferOut.results[0].reason, "timeout_budget");
  assert.equal(cliDeferOut.results[1].outcome, "deferred");
  assert.equal(cliDeferOut.results[1].reason, "timeout_budget");
});
