import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import {
  PaseoAgentControlInputSchema,
  PaseoAgentsDeleteInputSchema,
  PaseoAgentsDeleteOutputSchema,
  PaseoAgentsDeleteStatusOutputSchema,
  PaseoAgentsListInputSchema,
  PaseoAgentsListOutputSchema,
  PaseoAgentsPreviewDeleteInputSchema,
  PaseoAgentsPreviewDeleteOutputSchema,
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
  CliRetryAbortedError,
  derivePaseoAgentBucket,
  parseCliDeleteConfirmation,
  PaseoAgentService,
  runPaseoCli,
  type DeleteSessionTreeRequest,
  type HostDaemonClient,
  type PaseoAgentsApiLike,
  type PaseoAgentSnapshotLike,
} from "./paseo-agents";
import { sessionKey } from "./scanner";
import { Trash } from "./trash";
import {
  age,
  encodeProject,
  makeHost,
  manager,
  query,
  writeFileDeep,
  writeFullAntigravitySession,
  writeFullCodexSession,
  writeFullSession,
  writeTranscript,
} from "./testkit";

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

it("lists linked tree stats and cascades native session cleanup only on verified archived deletion, honoring deleteSessions and timeout budgets", async (t) => {
  const host = await makeHost("paseo-agents-cascade");
  t.after(host.cleanup);

  const fileExists = async (path: string): Promise<boolean> =>
    lstat(path).then(
      () => true,
      () => false,
    );

  const projectDir = encodeProject("/work/app");
  // 1. Claude archived task (root + 1 embedded subagent, freshly written <60s)
  const claudeId = await writeFullSession(host, projectDir, randomUUID(), "Archived Claude task");
  // 2. Reactivated/skipped Claude task (MUST NOT be touched!)
  const skippedClaudeId = await writeFullSession(host, projectDir, randomUUID(), "Reactivated Claude task");
  // 3. Ghost-ack failed Claude task (MUST NOT be touched!)
  const ghostClaudeId = await writeFullSession(host, projectDir, randomUUID(), "Ghost ack Claude task");
  // 4. Codex archived task with spawned subagent (for `deleteSessions: false` check)
  const codex = await writeFullCodexSession(host, { cwd: "/work/app", title: "Archived Codex task" });
  const codexSubId = randomUUID();
  const codexSubPath = join(host.codex, "sessions/2026/11/25", `rollout-2026-11-25T08-00-00-${codexSubId}.jsonl`);
  await writeFileDeep(
    codexSubPath,
    [
      {
        timestamp: "2026-11-25T08:00:00.000Z",
        type: "session_meta",
        payload: {
          id: codexSubId,
          cwd: "/work/app",
          source: { subagent: { thread_spawn: { parent_thread_id: codex.sessionId, depth: 1, agent_nickname: "Noether" } } },
        },
      },
      { timestamp: "2026-11-25T08:00:05.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Subtask" }] } },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );
  // 5. Antigravity coordinator with 1 idle swarm worker + 1 live (.db-wal) swarm worker
  const agyCoordId = await writeFullAntigravitySession(host, { cwd: "/work/app", title: "AGY Coordinator" });
  const agyIdleWorkerId = await writeFullAntigravitySession(host, { cwd: "/work/app", title: "AGY Idle Worker" });
  const agyLiveWorkerId = await writeFullAntigravitySession(host, { cwd: "/work/app", title: "AGY Live Worker" });
  await writeFileDeep(
    join(host.antigravity, "brain", agyCoordId, ".system_generated", "swarm", "members.json"),
    JSON.stringify({
      title: "Demo Swarm",
      members: {
        coordinator: { conversation_id: agyCoordId, role: "coordinator", phase: "STOPPED" },
        "idle-worker": { conversation_id: agyIdleWorkerId, role: "worker", phase: "STOPPED" },
        "live-worker": { conversation_id: agyLiveWorkerId, role: "worker", phase: "RUNNING" },
      },
    }),
  );
  const agyDb = new DatabaseSync(join(host.antigravity, "conversation_summaries.db"));
  try {
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL DEFAULT '',
        agent_name TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        group_id TEXT NOT NULL DEFAULT ''
      );
    `);
    const ins = agyDb.prepare(
      `INSERT INTO conversation_summaries
        (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, group_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    ins.run(agyCoordId, "AGY Coordinator", "AGY Coordinator", 5, "2026-12-01 10:00:00+00:00", '["file:///work/app"]', "CASCADE_RUN_STATUS_IDLE", "default-cli-project", "", "", 0, 0, "");
    ins.run(agyIdleWorkerId, "AGY Idle Worker", "AGY Idle Worker", 3, "2026-12-01 10:01:00+00:00", '["file:///work/app"]', "CASCADE_RUN_STATUS_IDLE", "default-cli-project", "idle-worker", agyCoordId, 1, 0, "swarm-demo");
    ins.run(agyLiveWorkerId, "AGY Live Worker", "AGY Live Worker", 3, "2026-12-01 10:02:00+00:00", '["file:///work/app"]', "CASCADE_RUN_STATUS_IDLE", "default-cli-project", "live-worker", agyCoordId, 1, 0, "swarm-demo");
  } finally {
    agyDb.close();
  }
  const ageTree = async (targetPath: string, seconds = 3600): Promise<void> => {
    let info;
    try {
      info = await lstat(targetPath);
    } catch {
      return;
    }
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) {
      for (const entry of await readdir(targetPath)) {
        await ageTree(join(targetPath, entry), seconds);
      }
    }
    await age(targetPath, seconds);
  };

  // Age idle descendants & root presence lock (keep root transcripts fresh <60s to verify root-only recent bypass).
  await age(codexSubPath, 300);
  await ageTree(join(host.antigravity, "brain", agyCoordId));
  await ageTree(join(host.antigravity, "annotations", `${agyCoordId}.pbtxt`));
  await ageTree(join(host.antigravity, "presence", `${agyCoordId}.lock`));
  await ageTree(join(host.antigravity, "conversations", `${agyIdleWorkerId}.db`));
  await ageTree(join(host.antigravity, "brain", agyIdleWorkerId));
  await ageTree(join(host.antigravity, "annotations", `${agyIdleWorkerId}.pbtxt`));
  await ageTree(join(host.antigravity, "presence", `${agyIdleWorkerId}.lock`));
  await writeFileDeep(join(host.antigravity, "conversations", `${agyLiveWorkerId}.db-wal`), "active-wal");

  // Warm the SessionManager catalog (recentMs: 60s to confirm cascade bypasses <60s recent guard on roots only).
  const sm = manager(host, { recentMs: 60_000 });
  await sm.list(query());

  const store = new Map<string, PaseoAgentSnapshotLike>(
    [
      makeSnapshot({
        id: "ag-cas-claude-01",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T09:00:00Z",
        persistence: { provider: "claude", sessionId: claudeId },
      }),
      makeSnapshot({
        id: "ag-cas-skipped-02",
        provider: "claude",
        status: "idle",
        archivedAt: null, // reactivated!
        persistence: { provider: "claude", sessionId: skippedClaudeId },
      }),
      makeSnapshot({
        id: "ag-cas-ghost-03",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T08:00:00Z",
        persistence: { provider: "claude", sessionId: ghostClaudeId },
      }),
      makeSnapshot({
        id: "ag-cas-codex-04",
        provider: "codex-config-guard",
        status: "closed",
        archivedAt: "2026-12-01T07:00:00Z",
        persistence: { provider: "codex", sessionId: codex.sessionId },
      }),
      makeSnapshot({
        id: "ag-cas-agy-05",
        provider: "antigravity-config-guard",
        status: "closed",
        archivedAt: "2026-12-01T06:00:00Z",
        persistence: {
          provider: "antigravity",
          sessionId: `plugin:{"version":1,"data":{"sessionId":"${agyCoordId}"}}`,
        },
      }),
      makeSnapshot({
        id: "ag-cas-notx-06",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T05:00:00Z",
        persistence: null,
      }),
    ].map((a) => [a.id, a]),
  );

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
            return { archivedAt: "2026-12-01T12:00:00Z" };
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
                "codex-config-guard": { extends: "codex" },
                "antigravity-config-guard": { extends: "acp" },
              },
            },
          },
        };
      },
    },
  };

  const mockDaemon: HostDaemonClient = {
    async fetchAgent(id) {
      const found = store.get(id);
      return found ? { agent: found } : null;
    },
    async deleteAgent(id) {
      if (id === "ag-cas-ghost-03") return; // ghost ack: agent stays present!
      store.delete(id);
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

  let batchCleanupCalls = 0;
  const service = new PaseoAgentService({
    paseoHome: host.paseo,
    lookupSession: async (provider, sessionId, cwd, providerProfile, providerProfileDir) => {
      const stats = await sm.lookupCatalogTreeStats(provider, sessionId, cwd, providerProfile, providerProfileDir);
      if (!stats.key || !stats.provider) return null;
      return {
        sessionKey: stats.key,
        provider: stats.provider,
        linkedSessionCount: stats.linkedSessionCount,
        linkedSubagentCount: stats.linkedSubagentCount,
        hasSwarm: stats.hasSwarm,
      };
    },
    deleteSessionTree: (req) => sm.deleteSessionTreeForAgent(req),
    deleteSessionTrees: (targets, opts) => {
      batchCleanupCalls += 1;
      return sm.deleteSessionTreesBatch(targets, opts);
    },
    previewSessionTrees: (targets) => sm.previewSessionTreesForAgents(targets),
    connectDaemon: async () => mockDaemon,
  });

  // 1. Verify `list()` exposes accurate cached linkedSessionCount, linkedSubagentCount, and hasSwarm.
  const listed = PaseoAgentsListOutputSchema.parse(await service.list(mockPaseo, PaseoAgentsListInputSchema.parse({})));
  const byId = new Map(listed.items.map((item) => [item.id, item]));
  assert.equal(byId.get("ag-cas-claude-01")?.linkedSessionCount, 2);
  assert.equal(byId.get("ag-cas-claude-01")?.linkedSubagentCount, 1);
  assert.equal(byId.get("ag-cas-claude-01")?.hasSwarm, false);
  assert.equal(byId.get("ag-cas-codex-04")?.linkedSessionCount, 2);
  assert.equal(byId.get("ag-cas-codex-04")?.linkedSubagentCount, 1);
  assert.equal(byId.get("ag-cas-codex-04")?.hasSwarm, false);
  assert.equal(byId.get("ag-cas-agy-05")?.linkedSessionCount, 3);
  assert.equal(byId.get("ag-cas-agy-05")?.linkedSubagentCount, 2);
  assert.equal(byId.get("ag-cas-agy-05")?.hasSwarm, true);
  assert.equal(byId.get("ag-cas-notx-06")?.linkedSessionCount, 0);
  assert.equal(byId.get("ag-cas-notx-06")?.linkedSubagentCount, 0);
  assert.equal(byId.get("ag-cas-notx-06")?.hasSwarm, false);

  // 1b. Verify fresh server-deduplicated preview (`previewDeleteArchived`) + confirmation `sessionKeys` token.
  const previewPlan = PaseoAgentsPreviewDeleteOutputSchema.parse(
    await service.previewDeleteArchived(
      mockPaseo,
      PaseoAgentsPreviewDeleteInputSchema.parse({
        agentIds: ["ag-cas-claude-01", "ag-cas-agy-05", "ag-cas-notx-06"],
      }),
    ),
  );
  assert.equal(previewPlan.uniqueSessionsCount, 5); // 2 Claude + 3 AGY
  assert.equal(previewPlan.uniqueSubagentCount, 3); // 1 Claude embedded + 2 AGY workers
  assert.equal(previewPlan.swarmCount, 1);
  assert.equal(previewPlan.rootSessionKeys.length, 2);
  assert.equal(previewPlan.subagentSessionKeys.length, 3);
  assert.equal(previewPlan.swarmIds.length, 1);
  assert.equal(previewPlan.byAgent["ag-cas-claude-01"]?.linkedSessionCount, 2);
  assert.equal(
    previewPlan.byAgent["ag-cas-claude-01"]?.rootSessionKey,
    sessionKey(host.root.id, projectDir, claudeId, "claude"),
  );
  assert.equal(previewPlan.byAgent["ag-cas-agy-05"]?.linkedSessionCount, 3);
  assert.equal(previewPlan.byAgent["ag-cas-agy-05"]?.hasSwarm, true);
  assert.equal(
    previewPlan.byAgent["ag-cas-agy-05"]?.rootSessionKey,
    sessionKey(host.antigravityRoot.id, "conversations", agyCoordId, "antigravity"),
  );
  assert.equal(previewPlan.byAgent["ag-cas-notx-06"]?.linkedSessionCount, 0);
  assert.equal(previewPlan.byAgent["ag-cas-notx-06"]?.rootSessionKey, null);
  assert.ok(previewPlan.sessionKeys.length >= 4);

  // 2. Explicit `deleteSessions: true` with complete preview coverage cascades ONLY verified deleted agents in ONE batched pass.
  const delOut = PaseoAgentsDeleteOutputSchema.parse(
    await service.deleteArchived(
      mockPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [
          { id: "ag-cas-claude-01", expectedArchivedAt: "2026-12-01T09:00:00Z" },
          { id: "ag-cas-skipped-02", expectedArchivedAt: "2026-12-01T08:30:00Z" },
          { id: "ag-cas-ghost-03", expectedArchivedAt: "2026-12-01T08:00:00Z" },
          { id: "ag-cas-agy-05", expectedArchivedAt: "2026-12-01T06:00:00Z" },
        ],
        confirm: true,
        deleteSessions: true,
        expectedSessionKeys: previewPlan.sessionKeys,
        expectedRootKeysByAgent: {
          "ag-cas-claude-01": previewPlan.byAgent["ag-cas-claude-01"]?.rootSessionKey ?? null,
          "ag-cas-skipped-02": sessionKey(host.root.id, projectDir, skippedClaudeId, "claude"),
          "ag-cas-ghost-03": sessionKey(host.root.id, projectDir, ghostClaudeId, "claude"),
          "ag-cas-agy-05": previewPlan.byAgent["ag-cas-agy-05"]?.rootSessionKey ?? null,
        },
      }),
    ),
  );
  assert.equal(batchCleanupCalls, 1);
  assert.equal(delOut.deletedCount, 2);
  assert.equal(delOut.skippedCount, 1);
  assert.equal(delOut.failedCount, 1);
  assert.equal(delOut.deletedSessionsCount, 4); // 2 Claude + 2 AGY
  assert.equal(delOut.blockedSessionsCount, 1); // 1 live AGY worker
  assert.equal(delOut.failedSessionsCount, 0);

  const resById = new Map(delOut.results.map((r) => [r.agentId, r]));
  const claudeRootKey = sessionKey(host.root.id, projectDir, claudeId, "claude");
  const claudeSubKey = `${host.root.id}/${projectDir}/${claudeId}/subagent/agent-a1`;
  assert.deepEqual(resById.get("ag-cas-claude-01")?.sessionCleanup, {
    matchedCount: 2,
    deletedCount: 2,
    embeddedCount: 1,
    blockedCount: 0,
    failedCount: 0,
    trashedAny: true,
    partialTrash: false,
    timedOut: false,
    planChangedCount: 0,
    ambiguousRoot: false,
    notFound: false,
    invalidSessionId: false,
    skippedReason: null,
    resolvedSessionKey: claudeRootKey,
    resolvedSessionKeys: [claudeRootKey, claudeSubKey].sort(),
  });
  assert.equal(resById.get("ag-cas-skipped-02")?.sessionCleanup, null);
  assert.equal(resById.get("ag-cas-ghost-03")?.sessionCleanup, null);
  const agyCoordKey = sessionKey(host.antigravityRoot.id, "conversations", agyCoordId, "antigravity");
  const agyIdleKey = sessionKey(host.antigravityRoot.id, "conversations", agyIdleWorkerId, "antigravity");
  const agyLiveKey = sessionKey(host.antigravityRoot.id, "conversations", agyLiveWorkerId, "antigravity");
  assert.deepEqual(resById.get("ag-cas-agy-05")?.sessionCleanup, {
    matchedCount: 3,
    deletedCount: 2,
    embeddedCount: 0,
    blockedCount: 1,
    failedCount: 0,
    trashedAny: true,
    partialTrash: false,
    timedOut: false,
    planChangedCount: 0,
    ambiguousRoot: false,
    notFound: false,
    invalidSessionId: false,
    skippedReason: null,
    resolvedSessionKey: agyCoordKey,
    resolvedSessionKeys: [agyCoordKey, agyIdleKey, agyLiveKey].sort(),
  });

  // Verify on-disk state: deleted sessions gone, skipped/failed/live sessions untouched!
  assert.equal(await fileExists(join(host.claude, "projects", projectDir, `${claudeId}.jsonl`)), false);
  assert.equal(await fileExists(join(host.claude, "projects", projectDir, `${skippedClaudeId}.jsonl`)), true);
  assert.equal(await fileExists(join(host.claude, "projects", projectDir, `${ghostClaudeId}.jsonl`)), true);
  assert.equal(await fileExists(join(host.antigravity, "conversations", `${agyCoordId}.db`)), false);
  assert.equal(await fileExists(join(host.antigravity, "conversations", `${agyIdleWorkerId}.db`)), false);
  assert.equal(await fileExists(join(host.antigravity, "conversations", `${agyLiveWorkerId}.db`)), true);

  // 3. Explicit `deleteSessions: false` skips native session cleanup completely.
  const keepSessionsOut = PaseoAgentsDeleteOutputSchema.parse(
    await service.deleteArchived(
      mockPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [{ id: "ag-cas-codex-04", expectedArchivedAt: "2026-12-01T07:00:00Z" }],
        confirm: true,
        deleteSessions: false,
      }),
    ),
  );
  assert.equal(keepSessionsOut.deletedCount, 1);
  assert.equal(keepSessionsOut.deletedSessionsCount, 0);
  assert.equal(keepSessionsOut.results[0].sessionCleanup, null);
  assert.equal(await fileExists(codex.rolloutPath), true);
  assert.equal(await fileExists(codexSubPath), true);

  // 4. Timeout budget exhaustion BEFORE session cleanup keeps `outcome: "deleted"` accurate with `skippedReason: "timeout_budget"`.
  const timeoutStore = new Map<string, PaseoAgentSnapshotLike>([
    [
      "ag-cas-budget-01",
      makeSnapshot({
        id: "ag-cas-budget-01",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T04:00:00Z",
        persistence: { provider: "claude", sessionId: skippedClaudeId },
      }),
    ],
    [
      "ag-cas-budget-02",
      makeSnapshot({
        id: "ag-cas-budget-02",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T03:00:00Z",
        persistence: { provider: "claude", sessionId: ghostClaudeId },
      }),
    ],
  ]);
  const timeoutPaseo: PaseoAgentsApiLike = {
    agents: {
      async list() {
        return { entries: [...timeoutStore.values()].map((agent) => ({ agent })), pageInfo: { nextCursor: null, hasMore: false } };
      },
      ref(id) {
        return {
          async refresh() {
            const found = timeoutStore.get(id);
            return found ? { agent: found } : null;
          },
          async reload() {
            return null;
          },
          async archive() {
            return { archivedAt: "2026-12-01T12:00:00Z" };
          },
        };
      },
    },
  };

  let clockMs = 1_000_000;
  let cleanupCallsOnExhausted = 0;
  const exhaustedService = new PaseoAgentService({
    paseoHome: host.paseo,
    now: () => clockMs,
    deleteBudgetMs: 3_000,
    minTargetBudgetFloorMs: 1_000,
    deleteSessionTree: async () => {
      cleanupCallsOnExhausted += 1;
      return {
        matchedCount: 1,
        deletedCount: 1,
        embeddedCount: 0,
        blockedCount: 0,
        failedCount: 0,
        trashedAny: true,
        partialTrash: false,
        timedOut: false,
        planChangedCount: 0,
        ambiguousRoot: false,
        notFound: false,
        invalidSessionId: false,
        skippedReason: null,
        resolvedSessionKey: null,
        resolvedSessionKeys: [],
      };
    },
    connectDaemon: async () => ({
      fetchAgent: async (id) => {
        const found = timeoutStore.get(id);
        if (!found) {
          // Post-delete verification consumes the last remaining milliseconds of budget right as absence is confirmed.
          clockMs += 200;
          return null;
        }
        return { agent: found };
      },
      deleteAgent: async (id) => {
        timeoutStore.delete(id);
        clockMs += 2_900;
      },
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });
  const exhaustedOut = PaseoAgentsDeleteOutputSchema.parse(
    await exhaustedService.deleteArchived(
      timeoutPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [
          { id: "ag-cas-budget-01", expectedArchivedAt: "2026-12-01T04:00:00Z" },
          { id: "ag-cas-budget-02", expectedArchivedAt: "2026-12-01T03:00:00Z" },
        ],
        confirm: true,
        deleteSessions: true,
        expectedSessionKeys: [],
        expectedRootKeysByAgent: {
          "ag-cas-budget-01": null,
          "ag-cas-budget-02": null,
        },
      }),
    ),
  );
  assert.equal(cleanupCallsOnExhausted, 0);
  assert.equal(exhaustedOut.deletedCount, 1);
  assert.equal(exhaustedOut.deferredCount, 1);
  assert.equal(exhaustedOut.results[0].outcome, "deleted");
  assert.deepEqual(exhaustedOut.results[0].sessionCleanup, {
    matchedCount: 0,
    deletedCount: 0,
    embeddedCount: 0,
    blockedCount: 0,
    failedCount: 0,
    trashedAny: false,
    partialTrash: false,
    timedOut: true,
    planChangedCount: 0,
    ambiguousRoot: false,
    notFound: false,
    invalidSessionId: false,
    skippedReason: "timeout_budget",
    resolvedSessionKey: null,
    resolvedSessionKeys: [],
  });
  assert.equal(exhaustedOut.results[1].outcome, "deferred");
  assert.equal(exhaustedOut.results[1].sessionCleanup, null);

  // 5. R1-Bug #6 HIGH: Genuinely contested `SessionManager` mutex releasing AFTER RPC deadline fires
  // MUST abort inside `this.exclusive(...)` with ZERO sessions moved to Trash after returning `timeout_budget`!
  const contestedHost = await makeHost("paseo-contested-mutex");
  t.after(contestedHost.cleanup);
  const contestedSessionId = await writeFullSession(contestedHost, projectDir, randomUUID(), "Contested mutex session");
  const contestedTxPath = join(contestedHost.claude, "projects", projectDir, `${contestedSessionId}.jsonl`);

  let notifyMutexHeld!: () => void;
  const mutexHeld = new Promise<void>((resolve) => {
    notifyMutexHeld = resolve;
  });
  let releaseMutex!: () => void;
  const mutexGate = new Promise<void>((resolve) => {
    releaseMutex = resolve;
  });
  let rootsInvocations = 0;
  const contestedSm = manager(contestedHost, {
    recentMs: 60_000,
    roots: async () => {
      rootsInvocations += 1;
      if (rootsInvocations === 1) {
        notifyMutexHeld();
        await mutexGate;
      }
      return contestedHost.roots;
    },
  });

  // Acquire and hold `contestedSm`'s real exclusive mutex via `restore([])`.
  const lockHolder = contestedSm.restore([]);
  await mutexHeld;

  const hangStore = new Map<string, PaseoAgentSnapshotLike>([
    [
      "ag-cas-hang-01",
      makeSnapshot({
        id: "ag-cas-hang-01",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T04:00:00Z",
        persistence: { provider: "claude", sessionId: contestedSessionId },
      }),
    ],
  ]);
  const hangService = new PaseoAgentService({
    paseoHome: contestedHost.paseo,
    deleteBudgetMs: 120,
    minTargetBudgetFloorMs: 30,
    deleteSessionTrees: (targets, opts) => contestedSm.deleteSessionTreesForAgents(targets, opts),
    connectDaemon: async () => ({
      fetchAgent: async (id) => {
        const found = hangStore.get(id);
        return found ? { agent: found } : null;
      },
      deleteAgent: async (id) => {
        hangStore.delete(id);
      },
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });
  const contestedRootKey = sessionKey(contestedHost.root.id, projectDir, contestedSessionId, "claude");
  const t0 = Date.now();
  const hangOut = PaseoAgentsDeleteOutputSchema.parse(
    await hangService.deleteArchived(
      timeoutPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [{ id: "ag-cas-hang-01", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
        confirm: true,
        deleteSessions: true,
        expectedSessionKeys: [contestedRootKey],
        expectedRootKeysByAgent: {
          "ag-cas-hang-01": contestedRootKey,
        },
      }),
    ),
  );
  assert.ok(Date.now() - t0 < 2_000);
  assert.equal(hangOut.deletedCount, 1);
  assert.equal(hangOut.results[0].outcome, "deleted");
  assert.deepEqual(hangOut.results[0].sessionCleanup, {
    matchedCount: 0,
    deletedCount: 0,
    embeddedCount: 0,
    blockedCount: 0,
    failedCount: 0,
    trashedAny: false,
    partialTrash: false,
    timedOut: true,
    planChangedCount: 0,
    ambiguousRoot: false,
    notFound: false,
    invalidSessionId: false,
    skippedReason: "timeout_budget",
    resolvedSessionKey: null,
    resolvedSessionKeys: [],
  });

  // Release the contested mutex AFTER the RPC deadline has already fired, then drain the mutex queue.
  await new Promise((resolve) => setTimeout(resolve, 25));
  releaseMutex();
  await lockHolder;
  // Barrier through `exclusive(...)` proves the queued `deleteSessionTreesForAgents` task has completed.
  await contestedSm.purge([], false);

  // ZERO disk mutations occurred after RPC timeout!
  assert.equal(await fileExists(contestedTxPath), true);
  assert.equal((await contestedSm.listTrash()).entries.length, 0);
  // `roots` ran only for the lock holder's `restore([])` (+ its final ensureScan), NOT for the aborted cascade delete!
  assert.equal(rootsInvocations, 2);

  // 6. R2-HIGH #2, R2-LOW #1 & R3-HIGH #2: Deadline expiring WHILE an earlier move is in-flight (during
  // source claim, after `beforeClaim`) MUST let the admitted move complete & reconcile with valid 13-digit
  // Trash ID and `trashedAny: true`, while remaining targets abort at cutoff with `timedOut: true` & ZERO writes!
  const inflightHost = await makeHost("paseo-inflight-timeout");
  t.after(inflightHost.cleanup);
  const inflightId1 = await writeFullSession(inflightHost, projectDir, randomUUID(), "Admitted first move");
  const inflightId2 = await writeFullSession(inflightHost, projectDir, randomUUID(), "Aborted second move");
  const inflightTx1 = join(inflightHost.claude, "projects", projectDir, `${inflightId1}.jsonl`);
  const inflightTx2 = join(inflightHost.claude, "projects", projectDir, `${inflightId2}.jsonl`);

  let fakeClockMs = Date.now() + 120_000;
  let clockAdvanced = false;
  let notifyFirstAdmitted!: () => void;
  const firstAdmitted = new Promise<void>((resolve) => {
    notifyFirstAdmitted = resolve;
  });
  class ClockAdvancingTrash extends Trash {
    protected override async writeManifest(
      trashId: string,
      manifest: Parameters<Trash["writeManifest"]>[1],
    ): Promise<void> {
      await super.writeManifest(trashId, manifest);
      // Once `inflightId1`'s file #0 (transcript) has ALREADY moved and file #1 (`session-dir`) claim starts,
      // jump past deadline: `inflightId1` (`fileIndex > 0`) MUST finish reconciling while `inflightId2` (`fileIndex === 0`) aborts!
      if (!clockAdvanced && manifest.sessionId === inflightId1 && Boolean(manifest.items[1]?.sourceClaimRel)) {
        clockAdvanced = true;
        fakeClockMs += 5_000;
        notifyFirstAdmitted();
      }
    }
  }

  const inflightSm = manager(inflightHost, {
    now: () => fakeClockMs,
    trash: new ClockAdvancingTrash(inflightHost.trash, () => fakeClockMs),
    recentMs: 60_000,
  });
  const inflightStore = new Map<string, PaseoAgentSnapshotLike>([
    [
      "ag-inflight-01",
      makeSnapshot({
        id: "ag-inflight-01",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T04:00:00Z",
        persistence: { provider: "claude", sessionId: inflightId1 },
      }),
    ],
    [
      "ag-inflight-02",
      makeSnapshot({
        id: "ag-inflight-02",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T03:00:00Z",
        persistence: { provider: "claude", sessionId: inflightId2 },
      }),
    ],
  ]);
  const inflightService = new PaseoAgentService({
    paseoHome: inflightHost.paseo,
    now: () => fakeClockMs,
    deleteBudgetMs: 2_000,
    minTargetBudgetFloorMs: 100,
    deleteSessionTrees: (targets, opts) => inflightSm.deleteSessionTreesBatch(targets, opts),
    connectDaemon: async () => ({
      fetchAgent: async (id) => {
        const found = inflightStore.get(id);
        return found ? { agent: found } : null;
      },
      deleteAgent: async (id) => {
        inflightStore.delete(id);
      },
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });

  const inflightKey1 = sessionKey(inflightHost.root.id, projectDir, inflightId1, "claude");
  const inflightSubKey1 = `${inflightHost.root.id}/${projectDir}/${inflightId1}/subagent/agent-a1`;
  const inflightKey2 = sessionKey(inflightHost.root.id, projectDir, inflightId2, "claude");
  const inflightSubKey2 = `${inflightHost.root.id}/${projectDir}/${inflightId2}/subagent/agent-a1`;
  const inflightOut = PaseoAgentsDeleteOutputSchema.parse(
    await inflightService.deleteArchived(
      timeoutPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [
          { id: "ag-inflight-01", expectedArchivedAt: "2026-12-01T04:00:00Z" },
          { id: "ag-inflight-02", expectedArchivedAt: "2026-12-01T03:00:00Z" },
        ],
        confirm: true,
        deleteSessions: true,
        expectedSessionKeys: [inflightKey1, inflightSubKey1, inflightKey2, inflightSubKey2],
        expectedRootKeysByAgent: {
          "ag-inflight-01": inflightKey1,
          "ag-inflight-02": inflightKey2,
        },
      }),
    ),
  );
  await firstAdmitted;
  assert.equal(inflightOut.deletedCount, 2);
  assert.equal(inflightOut.deletedSessionsCount, 2);
  assert.deepEqual(inflightOut.results[0].sessionCleanup, {
    matchedCount: 2,
    deletedCount: 2,
    embeddedCount: 1,
    blockedCount: 0,
    failedCount: 0,
    trashedAny: true,
    partialTrash: false,
    timedOut: false,
    planChangedCount: 0,
    ambiguousRoot: false,
    notFound: false,
    invalidSessionId: false,
    skippedReason: null,
    resolvedSessionKey: inflightKey1,
    resolvedSessionKeys: [inflightKey1, inflightSubKey1].sort(),
  });
  assert.deepEqual(inflightOut.results[1].sessionCleanup, {
    matchedCount: 2,
    deletedCount: 0,
    embeddedCount: 0,
    blockedCount: 0,
    failedCount: 0,
    trashedAny: false,
    partialTrash: false,
    timedOut: true,
    planChangedCount: 0,
    ambiguousRoot: false,
    notFound: false,
    invalidSessionId: false,
    skippedReason: "timeout_budget",
    resolvedSessionKey: inflightKey2,
    resolvedSessionKeys: [inflightKey2, inflightSubKey2].sort(),
  });
  assert.equal(inflightOut.sessionOutcomes?.[inflightKey1], "deleted");
  assert.equal(inflightOut.sessionOutcomes?.[inflightSubKey1], "embedded");
  assert.equal(inflightOut.sessionOutcomes?.[inflightKey2], "timed_out");
  assert.equal(await fileExists(inflightTx1), false);
  assert.equal(await fileExists(inflightTx2), true);
  assert.equal((await inflightSm.listTrash()).entries.length, 1);

  // 7. R3-HIGH #6: Durable `operationId` registry (`getDeleteOperationStatus`) supports `not_found`,
  //    `running` while in-flight, concurrent dedup, `completed` recovery, and idempotent replay.
  const opHost = await makeHost("paseo-op-recovery");
  t.after(opHost.cleanup);
  const opSessionId = await writeFullSession(opHost, projectDir, randomUUID(), "Operation recovery session");
  const opSm = manager(opHost, { recentMs: 60_000 });
  const opStore = new Map<string, PaseoAgentSnapshotLike>([
    [
      "ag-op-rec-01",
      makeSnapshot({
        id: "ag-op-rec-01",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T04:00:00Z",
        persistence: { provider: "claude", sessionId: opSessionId },
      }),
    ],
  ]);

  let notifyDeleteStarted!: () => void;
  const deleteStarted = new Promise<void>((resolve) => {
    notifyDeleteStarted = resolve;
  });
  let releaseDelete!: () => void;
  const deleteGate = new Promise<void>((resolve) => {
    releaseDelete = resolve;
  });
  let opDaemonDeleteCalls = 0;

  const opService = new PaseoAgentService({
    paseoHome: opHost.paseo,
    deleteSessionTrees: (targets, opts) => opSm.deleteSessionTreesBatch(targets, opts),
    connectDaemon: async () => ({
      fetchAgent: async (id) => {
        const found = opStore.get(id);
        return found ? { agent: found } : null;
      },
      deleteAgent: async (id) => {
        opDaemonDeleteCalls += 1;
        notifyDeleteStarted();
        await deleteGate;
        opStore.delete(id);
      },
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });

  const missingStatus = PaseoAgentsDeleteStatusOutputSchema.parse(opService.getDeleteOperationStatus("op-missing-00"));
  assert.deepEqual(missingStatus, { operationId: "op-missing-00", status: "not_found" });

  const opRootKey = sessionKey(opHost.root.id, projectDir, opSessionId, "claude");
  const opSubKey = `${opHost.root.id}/${projectDir}/${opSessionId}/subagent/agent-a1`;
  const opInput = PaseoAgentsDeleteInputSchema.parse({
    targets: [{ id: "ag-op-rec-01", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
    confirm: true,
    deleteSessions: true,
    expectedSessionKeys: [opRootKey, opSubKey],
    expectedRootKeysByAgent: { "ag-op-rec-01": opRootKey },
    operationId: "op-recover-01",
  });
  const firstCall = opService.deleteArchived(timeoutPaseo, opInput);
  await deleteStarted;

  const runningStatus = PaseoAgentsDeleteStatusOutputSchema.parse(opService.getDeleteOperationStatus("op-recover-01"));
  assert.deepEqual(runningStatus, { operationId: "op-recover-01", status: "running" });

  // Concurrent duplicate call with same `operationId` joins the in-flight operation without re-deleting.
  const dedupCall = opService.deleteArchived(timeoutPaseo, opInput);
  releaseDelete();
  const [firstResult, dedupResult] = await Promise.all([firstCall, dedupCall]);
  const parsedFirst = PaseoAgentsDeleteOutputSchema.parse(firstResult);
  assert.equal(opDaemonDeleteCalls, 1);
  assert.equal(parsedFirst.operationId, "op-recover-01");
  assert.equal(parsedFirst.deletedCount, 1);
  assert.equal(parsedFirst.deletedSessionsCount, 2);
  assert.deepEqual(dedupResult, firstResult);

  const completedStatus = PaseoAgentsDeleteStatusOutputSchema.parse(opService.getDeleteOperationStatus("op-recover-01"));
  assert.equal(completedStatus.status, "completed");
  assert.deepEqual(completedStatus.result, parsedFirst);

  // Subsequent replay after completion returns cached result without touching daemon again.
  const replayed = await opService.deleteArchived(timeoutPaseo, opInput);
  assert.equal(opDaemonDeleteCalls, 1);
  assert.deepEqual(replayed, firstResult);

  // 8. R3-MED #4: `previewDeleteArchived` propagates `refresh()` failures instead of swallowing them to fake zeros!
  const failingPaseo: PaseoAgentsApiLike = {
    agents: {
      async list() {
        return { entries: [], pageInfo: { nextCursor: null, hasMore: false } };
      },
      ref() {
        return {
          async refresh() {
            throw new Error("Daemon IPC connection refused");
          },
          async reload() {
            return null;
          },
          async archive() {
            return { archivedAt: "2026-12-01T12:00:00Z" };
          },
        };
      },
    },
  };
  await assert.rejects(
    () =>
      opService.previewDeleteArchived(
        failingPaseo,
        PaseoAgentsPreviewDeleteInputSchema.parse({ agentIds: ["ag-fail-01"] }),
      ),
    /Daemon IPC connection refused/,
  );

  // 9. R4-HIGH #3: Reserve cleanup budget (`MIN_CLEANUP_RESERVE_MS = 6_000`) before dispatching more agent deletes:
  //    when slow agent deletion drops remaining budget below the 6s reserve floor, remaining targets MUST be
  //    deferred (still archived & retryable!) while already-deleted agents STILL complete native session cleanup!
  const reserveHost = await makeHost("paseo-cleanup-reserve");
  t.after(reserveHost.cleanup);
  const reserveId1 = await writeFullSession(reserveHost, projectDir, randomUUID(), "Reserve deleted session");
  const reserveId2 = await writeFullSession(reserveHost, projectDir, randomUUID(), "Reserve deferred session");
  const reserveTx1 = join(reserveHost.claude, "projects", projectDir, `${reserveId1}.jsonl`);
  const reserveTx2 = join(reserveHost.claude, "projects", projectDir, `${reserveId2}.jsonl`);

  let reserveClockMs = Date.now() + 120_000;
  const reserveSm = manager(reserveHost, { now: () => reserveClockMs, recentMs: 60_000 });
  const reserveStore = new Map<string, PaseoAgentSnapshotLike>([
    [
      "ag-reserve-01",
      makeSnapshot({
        id: "ag-reserve-01",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T04:00:00Z",
        persistence: { provider: "claude", sessionId: reserveId1 },
      }),
    ],
    [
      "ag-reserve-02",
      makeSnapshot({
        id: "ag-reserve-02",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T03:00:00Z",
        persistence: { provider: "claude", sessionId: reserveId2 },
      }),
    ],
  ]);
  const reserveService = new PaseoAgentService({
    paseoHome: reserveHost.paseo,
    now: () => reserveClockMs,
    deleteBudgetMs: 18_000,
    deleteSessionTrees: (targets, opts) => reserveSm.deleteSessionTreesBatch(targets, opts),
    connectDaemon: async () => ({
      fetchAgent: async (id) => {
        const found = reserveStore.get(id);
        return found ? { agent: found } : null;
      },
      deleteAgent: async (id) => {
        reserveStore.delete(id);
        // First agent deletion consumes 5s -> crosses 6s `AGENT_DELETE_PHASE_BUDGET_MS` cutoff (only 1s < 1.5s floor left),
        // deferring target 2 while target 1 still completes native session cleanup within the remaining 13s of the 18s total cutoff!
        reserveClockMs += 5_000;
      },
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });
  const reserveKey1 = sessionKey(reserveHost.root.id, projectDir, reserveId1, "claude");
  const reserveSubKey1 = `${reserveHost.root.id}/${projectDir}/${reserveId1}/subagent/agent-a1`;
  const reserveKey2 = sessionKey(reserveHost.root.id, projectDir, reserveId2, "claude");
  const reserveSubKey2 = `${reserveHost.root.id}/${projectDir}/${reserveId2}/subagent/agent-a1`;
  const reserveOut = PaseoAgentsDeleteOutputSchema.parse(
    await reserveService.deleteArchived(
      timeoutPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [
          { id: "ag-reserve-01", expectedArchivedAt: "2026-12-01T04:00:00Z" },
          { id: "ag-reserve-02", expectedArchivedAt: "2026-12-01T03:00:00Z" },
        ],
        confirm: true,
        deleteSessions: true,
        expectedSessionKeys: [reserveKey1, reserveSubKey1, reserveKey2, reserveSubKey2],
        expectedRootKeysByAgent: {
          "ag-reserve-01": reserveKey1,
          "ag-reserve-02": reserveKey2,
        },
      }),
    ),
  );
  assert.equal(reserveOut.deletedCount, 1);
  assert.equal(reserveOut.deferredCount, 1);
  assert.equal(reserveOut.results[0].outcome, "deleted");
  assert.equal(reserveOut.results[0].sessionCleanup?.deletedCount, 2);
  assert.equal(reserveOut.results[0].sessionCleanup?.trashedAny, true);
  assert.equal(reserveOut.results[0].sessionCleanup?.timedOut, false);
  assert.equal(reserveOut.results[1].outcome, "deferred");
  assert.equal(reserveOut.results[1].reason, "timeout_budget");
  assert.equal(reserveStore.has("ag-reserve-02"), true);
  assert.equal(await fileExists(reserveTx1), false);
  assert.equal(await fileExists(reserveTx2), true);

  // 10. R4-MED #6: Operation registry binds `operationId` to request fingerprint (rejecting conflicting reuse)
  //     and strictly enforces `MAX_DELETE_OPERATIONS = 64` when all 64 slots are actively running!
  await assert.rejects(
    () =>
      opService.deleteArchived(
        timeoutPaseo,
        PaseoAgentsDeleteInputSchema.parse({
          targets: [{ id: "ag-op-rec-01", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
          confirm: true,
          deleteSessions: false, // different request fingerprint!
          operationId: "op-recover-01",
        }),
      ),
    /different delete request/,
  );

  let releaseCapGate!: () => void;
  const capGate = new Promise<void>((resolve) => {
    releaseCapGate = resolve;
  });
  let capStartedCount = 0;
  let notifyAll64Started!: () => void;
  const all64Started = new Promise<void>((resolve) => {
    notifyAll64Started = resolve;
  });

  const capService = new PaseoAgentService({
    paseoHome: opHost.paseo,
    connectDaemon: async () => ({
      fetchAgent: async () => {
        capStartedCount += 1;
        if (capStartedCount === 64) notifyAll64Started();
        await capGate;
        return null;
      },
      deleteAgent: async () => undefined,
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });

  const runningPromises: Promise<unknown>[] = [];
  for (let i = 0; i < 64; i += 1) {
    runningPromises.push(
      capService.deleteArchived(
        timeoutPaseo,
        PaseoAgentsDeleteInputSchema.parse({
          targets: [{ id: `ag-cap-item-${String(i).padStart(2, "0")}`, expectedArchivedAt: "2026-12-01T04:00:00Z" }],
          confirm: true,
          operationId: `op-cap-${i}`,
        }),
      ),
    );
  }
  await all64Started;

  // 65th distinct operation MUST be rejected while all 64 slots are actively running!
  await assert.rejects(
    () =>
      capService.deleteArchived(
        timeoutPaseo,
        PaseoAgentsDeleteInputSchema.parse({
          targets: [{ id: "ag-cap-item-64", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
          confirm: true,
          operationId: "op-cap-64",
        }),
      ),
    /Too many concurrent delete operations/,
  );

  // Once the 64 running operations complete, a new distinct operation succeeds cleanly by evicting oldest completed!
  releaseCapGate();
  await Promise.all(runningPromises);
  const afterEvict = PaseoAgentsDeleteOutputSchema.parse(
    await capService.deleteArchived(
      timeoutPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [{ id: "ag-cap-item-65", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
        confirm: true,
        operationId: "op-cap-65",
      }),
    ),
  );
  assert.equal(afterEvict.operationId, "op-cap-65");
  assert.equal(capService.getDeleteOperationStatus("op-cap-0").status, "not_found");
  assert.equal(capService.getDeleteOperationStatus("op-cap-65").status, "completed");

  // 11. R5-HIGH #1: Agent unarchived while `captureSessionTarget` runs (async profile config I/O)
  //     MUST be caught by the final pre-dispatch live snapshot check, skipped as `"not_archived"`, and NOT deleted!
  const raceUnarchStore = new Map<string, PaseoAgentSnapshotLike>([
    [
      "ag-unarch-race-01",
      makeSnapshot({
        id: "ag-unarch-race-01",
        provider: "codex-custom-slow",
        status: "closed",
        archivedAt: "2026-12-01T04:00:00Z",
        persistence: { provider: "codex-custom-slow", sessionId: randomUUID() },
      }),
    ],
  ]);
  const unarchPaseo: PaseoAgentsApiLike = {
    agents: {
      async list() {
        return { entries: [], pageInfo: { nextCursor: null, hasMore: false } };
      },
      ref(id) {
        return {
          async refresh() {
            const found = raceUnarchStore.get(id);
            return found ? { agent: found } : null;
          },
          async reload() {
            return null;
          },
          async archive() {
            return { archivedAt: "2026-12-01T12:00:00Z" };
          },
        };
      },
    },
    config: {
      async get() {
        // Simulate the user unarchiving the agent while profile config I/O runs inside `captureSessionTarget`!
        const current = raceUnarchStore.get("ag-unarch-race-01");
        if (current) {
          raceUnarchStore.set("ag-unarch-race-01", { ...current, archivedAt: null, status: "idle" });
        }
        return { config: { agents: { providers: { "codex-custom-slow": { extends: "codex" } } } } };
      },
    },
  };
  let unarchDaemonDeletes = 0;
  const unarchService = new PaseoAgentService({
    paseoHome: opHost.paseo,
    deleteSessionTrees: async () => ({
      results: [],
      deletedSessionsCount: 0,
      blockedSessionsCount: 0,
      failedSessionsCount: 0,
    }),
    connectDaemon: async () => ({
      fetchAgent: async (id) => {
        const found = raceUnarchStore.get(id);
        return found ? { agent: found } : null;
      },
      deleteAgent: async () => {
        unarchDaemonDeletes += 1;
      },
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });
  const unarchOut = PaseoAgentsDeleteOutputSchema.parse(
    await unarchService.deleteArchived(
      unarchPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [{ id: "ag-unarch-race-01", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
        confirm: true,
        deleteSessions: true,
        expectedSessionKeys: [],
        expectedRootKeysByAgent: { "ag-unarch-race-01": null },
      }),
    ),
  );
  assert.equal(unarchDaemonDeletes, 0);
  assert.equal(unarchOut.deletedCount, 0);
  assert.equal(unarchOut.skippedCount, 1);
  assert.equal(unarchOut.results[0].outcome, "skipped");
  assert.equal(unarchOut.results[0].reason, "not_archived");

  // 12. R5-MED #1: ID-less (anonymous) delete requests route through the EXACT same 64-op concurrent capacity cap
  //     and release their ephemeral slots immediately on completion!
  let releaseAnonGate!: () => void;
  const anonGate = new Promise<void>((resolve) => {
    releaseAnonGate = resolve;
  });
  let anonStartedCount = 0;
  let notifyAll64Anon!: () => void;
  const all64AnonStarted = new Promise<void>((resolve) => {
    notifyAll64Anon = resolve;
  });
  const anonCapService = new PaseoAgentService({
    paseoHome: opHost.paseo,
    connectDaemon: async () => ({
      fetchAgent: async () => {
        anonStartedCount += 1;
        if (anonStartedCount === 64) notifyAll64Anon();
        await anonGate;
        return null;
      },
      deleteAgent: async () => undefined,
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });
  const anonPromises: Promise<unknown>[] = [];
  for (let i = 0; i < 64; i += 1) {
    anonPromises.push(
      anonCapService.deleteArchived(
        timeoutPaseo,
        PaseoAgentsDeleteInputSchema.parse({
          targets: [{ id: `ag-anon-item-${String(i).padStart(2, "0")}`, expectedArchivedAt: "2026-12-01T04:00:00Z" }],
          confirm: true,
        }),
      ),
    );
  }
  await all64AnonStarted;
  await assert.rejects(
    () =>
      anonCapService.deleteArchived(
        timeoutPaseo,
        PaseoAgentsDeleteInputSchema.parse({
          targets: [{ id: "ag-anon-item-64", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
          confirm: true,
        }),
      ),
    /Too many concurrent delete operations/,
  );
  releaseAnonGate();
  await Promise.all(anonPromises);
  // Ephemeral slots were freed immediately on settlement -> next anonymous call succeeds and `__anon_1` is never exposed!
  const afterAnonFree = PaseoAgentsDeleteOutputSchema.parse(
    await anonCapService.deleteArchived(
      timeoutPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [{ id: "ag-anon-item-65", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
        confirm: true,
      }),
    ),
  );
  assert.equal(afterAnonFree.skippedCount, 1);
  assert.equal(anonCapService.getDeleteOperationStatus("__anon_1").status, "not_found");

  // 13. R6-MED #2: Symbol-keyed anonymous ops NEVER collide with or shadow public `operationId: "__anon_1"`!
  let releaseSymGate!: () => void;
  const symGate = new Promise<void>((resolve) => {
    releaseSymGate = resolve;
  });
  let symStarted = 0;
  let notifyBothSymStarted!: () => void;
  const bothSymStarted = new Promise<void>((resolve) => {
    notifyBothSymStarted = resolve;
  });
  const symService = new PaseoAgentService({
    paseoHome: opHost.paseo,
    connectDaemon: async () => ({
      fetchAgent: async () => {
        symStarted += 1;
        if (symStarted === 2) notifyBothSymStarted();
        await symGate;
        return null;
      },
      deleteAgent: async () => undefined,
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });
  const anonInFlight = symService.deleteArchived(
    timeoutPaseo,
    PaseoAgentsDeleteInputSchema.parse({
      targets: [{ id: "ag-sym-anon-01", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
      confirm: true,
    }),
  );
  const publicAnonIdInFlight = symService.deleteArchived(
    timeoutPaseo,
    PaseoAgentsDeleteInputSchema.parse({
      targets: [{ id: "ag-sym-public-01", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
      confirm: true,
      operationId: "__anon_1",
    }),
  );
  await bothSymStarted;
  assert.deepEqual(
    PaseoAgentsDeleteStatusOutputSchema.parse(symService.getDeleteOperationStatus("__anon_1")),
    { operationId: "__anon_1", status: "running" },
  );
  releaseSymGate();
  const [, publicAnonIdOut] = await Promise.all([anonInFlight, publicAnonIdInFlight]);
  const parsedPublicAnon = PaseoAgentsDeleteOutputSchema.parse(publicAnonIdOut);
  assert.equal(parsedPublicAnon.operationId, "__anon_1");
  const publicAnonCompleted = PaseoAgentsDeleteStatusOutputSchema.parse(symService.getDeleteOperationStatus("__anon_1"));
  assert.equal(publicAnonCompleted.status, "completed");
  assert.deepEqual(publicAnonCompleted.result, parsedPublicAnon);

  // 14. R6-LOW #1: Pre-dispatch CLI spawn error MUST revalidate eligibility via `beforePathRetry`
  //     immediately before retrying PATH `paseo` — aborting with ZERO PATH invocation when state changed!
  let directPathExecs = 0;
  await assert.rejects(
    runPaseoCli(["agent", "delete", "ag-retry-abort-01", "--json"], {
      timeoutMs: 3_000,
      resolveCliBin: () => "/missing/bundled/paseo.js",
      beforePathRetry: async () => false,
      exec: async (cmd) => {
        if (cmd === "paseo") {
          directPathExecs += 1;
          return { stdout: "{\"data\":{\"deletedCount\":1,\"agentIds\":[\"ag-retry-abort-01\"]}}", stderr: "" };
        }
        throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
      },
    }),
    (err: unknown) => err instanceof CliRetryAbortedError && err.reason === "conflict",
  );
  assert.equal(directPathExecs, 0);

  const cliRetryStore = new Map<string, PaseoAgentSnapshotLike>([
    [
      "ag-cli-retry-01",
      makeSnapshot({
        id: "ag-cli-retry-01",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T04:00:00Z",
        persistence: { provider: "claude", sessionId: randomUUID() },
      }),
    ],
  ]);
  const cliRetryPaseo: PaseoAgentsApiLike = {
    agents: {
      async list() {
        return { entries: [], pageInfo: { nextCursor: null, hasMore: false } };
      },
      ref(id) {
        return {
          async refresh() {
            const found = cliRetryStore.get(id);
            return found ? { agent: found } : null;
          },
          async reload() {
            return null;
          },
          async archive() {
            return { archivedAt: "2026-12-01T12:00:00Z" };
          },
        };
      },
    },
  };
  let servicePathExecs = 0;
  const cliRetryService = new PaseoAgentService({
    paseoHome: opHost.paseo,
    connectDaemon: async () => null,
    runCli: (args, timeoutMs, beforePathRetry) =>
      runPaseoCli(args, {
        homeOverride: opHost.paseo,
        timeoutMs,
        resolveCliBin: () => "/missing/bundled/paseo.js",
        beforePathRetry,
        exec: async (cmd) => {
          if (cmd === "paseo") {
            servicePathExecs += 1;
            return { stdout: "{\"data\":{\"deletedCount\":1,\"agentIds\":[\"ag-cli-retry-01\"]}}", stderr: "" };
          }
          // Agent gets unarchived between bundled spawn failure and PATH retry!
          const cur = cliRetryStore.get("ag-cli-retry-01");
          if (cur) cliRetryStore.set("ag-cli-retry-01", { ...cur, archivedAt: null, status: "idle" });
          throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
        },
      }),
  });
  const cliRetryOut = PaseoAgentsDeleteOutputSchema.parse(
    await cliRetryService.deleteArchived(
      cliRetryPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [{ id: "ag-cli-retry-01", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
        confirm: true,
        deleteSessions: false,
      }),
    ),
  );
  assert.equal(servicePathExecs, 0);
  assert.equal(cliRetryOut.deletedCount, 0);
  assert.equal(cliRetryOut.skippedCount, 1);
  assert.equal(cliRetryOut.results[0].outcome, "skipped");
  assert.equal(cliRetryOut.results[0].reason, "not_archived");

  // 15. R6-MED #1: Hung post-delete absence verification is bounded to a short agent-phase slice (`<= 2s`),
  //     preserving the remaining cleanup budget so already-deleted agents in the batch still clean up cleanly!
  const boundHost = await makeHost("paseo-bounded-post-verify");
  t.after(boundHost.cleanup);
  const boundId1 = await writeFullSession(boundHost, projectDir, randomUUID(), "Bounded verify target 1");
  const boundId2 = await writeFullSession(boundHost, projectDir, randomUUID(), "Bounded verify target 2");
  const boundTx1 = join(boundHost.claude, "projects", projectDir, `${boundId1}.jsonl`);
  const boundTx2 = join(boundHost.claude, "projects", projectDir, `${boundId2}.jsonl`);
  const boundSm = manager(boundHost, { recentMs: 60_000 });
  const boundStore = new Map<string, PaseoAgentSnapshotLike>([
    [
      "ag-bound-01",
      makeSnapshot({
        id: "ag-bound-01",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T04:00:00Z",
        persistence: { provider: "claude", sessionId: boundId1 },
      }),
    ],
    [
      "ag-bound-02",
      makeSnapshot({
        id: "ag-bound-02",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T03:00:00Z",
        persistence: { provider: "claude", sessionId: boundId2 },
      }),
    ],
    [
      "ag-bound-03",
      makeSnapshot({
        id: "ag-bound-03",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T02:00:00Z",
        persistence: { provider: "claude", sessionId: randomUUID() },
      }),
    ],
  ]);
  let releaseHungVerify!: () => void;
  const hungVerifyGate = new Promise<void>((resolve) => {
    releaseHungVerify = resolve;
  });
  const boundService = new PaseoAgentService({
    paseoHome: boundHost.paseo,
    deleteBudgetMs: 4_000,
    agentPhaseBudgetMs: 300,
    minTargetBudgetFloorMs: 50,
    deleteSessionTrees: (targets, opts) => boundSm.deleteSessionTreesBatch(targets, opts),
    connectDaemon: async () => ({
      fetchAgent: async (id) => {
        const found = boundStore.get(id);
        if (!found && id === "ag-bound-02") {
          // Hang on target 2's post-delete absence verification!
          await hungVerifyGate;
          return null;
        }
        return found ? { agent: found } : null;
      },
      deleteAgent: async (id) => {
        boundStore.delete(id);
      },
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });
  const boundKey1 = sessionKey(boundHost.root.id, projectDir, boundId1, "claude");
  const boundSubKey1 = `${boundHost.root.id}/${projectDir}/${boundId1}/subagent/agent-a1`;
  const boundKey2 = sessionKey(boundHost.root.id, projectDir, boundId2, "claude");
  const boundSubKey2 = `${boundHost.root.id}/${projectDir}/${boundId2}/subagent/agent-a1`;
  const boundT0 = Date.now();
  const boundOut = PaseoAgentsDeleteOutputSchema.parse(
    await boundService.deleteArchived(
      timeoutPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [
          { id: "ag-bound-01", expectedArchivedAt: "2026-12-01T04:00:00Z" },
          { id: "ag-bound-02", expectedArchivedAt: "2026-12-01T03:00:00Z" },
          { id: "ag-bound-03", expectedArchivedAt: "2026-12-01T02:00:00Z" },
        ],
        confirm: true,
        deleteSessions: true,
        expectedSessionKeys: [boundKey1, boundSubKey1, boundKey2, boundSubKey2],
        expectedRootKeysByAgent: {
          "ag-bound-01": boundKey1,
          "ag-bound-02": boundKey2,
          "ag-bound-03": null,
        },
      }),
    ),
  );
  releaseHungVerify();
  assert.ok(Date.now() - boundT0 < 2_500, "bounded post-delete verify must not consume the full 4s RPC budget");
  assert.equal(boundOut.deletedCount, 1);
  assert.equal(boundOut.failedCount, 1);
  assert.equal(boundOut.deferredCount, 1);
  assert.equal(boundOut.deletedSessionsCount, 2);
  assert.equal(boundOut.results[0].outcome, "deleted");
  assert.equal(boundOut.results[0].sessionCleanup?.deletedCount, 2);
  assert.equal(boundOut.results[0].sessionCleanup?.trashedAny, true);
  assert.equal(boundOut.results[1].outcome, "failed");
  assert.equal(boundOut.results[1].reason, "timeout_budget");
  assert.equal(boundOut.results[2].outcome, "deferred");
  assert.equal(boundOut.results[2].reason, "timeout_budget");
  assert.equal(await fileExists(boundTx1), false);
  assert.equal(await fileExists(boundTx2), true);

  // 16. R6-HIGH #1: `expectedRootKeysByAgent` forwards exact per-agent `expectedRootKey` (including `null`)
  //     to `deleteSessionTrees` and participates in `operationId` request fingerprinting!
  const expRootStore = new Map<string, PaseoAgentSnapshotLike>([
    [
      "ag-exp-root-01",
      makeSnapshot({
        id: "ag-exp-root-01",
        provider: "codex",
        status: "closed",
        archivedAt: "2026-12-01T04:00:00Z",
        persistence: { provider: "codex", sessionId: randomUUID() },
      }),
    ],
    [
      "ag-exp-root-02",
      makeSnapshot({
        id: "ag-exp-root-02",
        provider: "codex",
        status: "closed",
        archivedAt: "2026-12-01T03:00:00Z",
        persistence: { provider: "codex", sessionId: randomUUID() },
      }),
    ],
  ]);
  let capturedBatchRequests: readonly DeleteSessionTreeRequest[] = [];
  const expRootService = new PaseoAgentService({
    paseoHome: opHost.paseo,
    deleteSessionTrees: async (reqs) => {
      capturedBatchRequests = reqs;
      return {
        results: reqs.map(() => ({
          matchedCount: 0,
          deletedCount: 0,
          embeddedCount: 0,
          blockedCount: 0,
          failedCount: 0,
          trashedAny: false,
          partialTrash: false,
          timedOut: false,
          planChangedCount: 0,
          ambiguousRoot: false,
          notFound: true,
          invalidSessionId: false,
          skippedReason: "not_found",
          resolvedSessionKey: null,
          resolvedSessionKeys: [],
        })),
        deletedSessionsCount: 0,
        blockedSessionsCount: 0,
        failedSessionsCount: 0,
      };
    },
    connectDaemon: async () => ({
      fetchAgent: async (id) => {
        const found = expRootStore.get(id);
        return found ? { agent: found } : null;
      },
      deleteAgent: async (id) => {
        expRootStore.delete(id);
      },
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });
  await expRootService.deleteArchived(
    timeoutPaseo,
    PaseoAgentsDeleteInputSchema.parse({
      targets: [
        { id: "ag-exp-root-01", expectedArchivedAt: "2026-12-01T04:00:00Z" },
        { id: "ag-exp-root-02", expectedArchivedAt: "2026-12-01T03:00:00Z" },
      ],
      confirm: true,
      deleteSessions: true,
      operationId: "op-exp-root-01",
      expectedSessionKeys: ["codex/rootA/sessions/2026/11/24/s1"],
      expectedRootKeysByAgent: {
        "ag-exp-root-01": "codex/rootA/sessions/2026/11/24/s1",
        "ag-exp-root-02": null,
      },
    }),
  );
  assert.equal(capturedBatchRequests.length, 2);
  assert.equal(capturedBatchRequests[0].expectedRootKey, "codex/rootA/sessions/2026/11/24/s1");
  assert.equal(capturedBatchRequests[1].expectedRootKey, null);
  await assert.rejects(
    () =>
      expRootService.deleteArchived(
        timeoutPaseo,
        PaseoAgentsDeleteInputSchema.parse({
          targets: [
            { id: "ag-exp-root-01", expectedArchivedAt: "2026-12-01T04:00:00Z" },
            { id: "ag-exp-root-02", expectedArchivedAt: "2026-12-01T03:00:00Z" },
          ],
          confirm: true,
          deleteSessions: true,
          operationId: "op-exp-root-01",
          expectedSessionKeys: ["codex/rootA/sessions/2026/11/24/s1"],
          expectedRootKeysByAgent: {
            "ag-exp-root-01": "codex/rootB/sessions/2026/11/24/s1",
            "ag-exp-root-02": null,
          },
        }),
      ),
    /different delete request/,
  );

  // 17. R7-LOW #1 & R7-MED #4:
  //     (a) Refresh/transport error inside `beforePathRetry` MUST be classified as a pre-dispatch failure
  //         (NEVER falling through into post-dispatch absence reconciliation or starting native cleanup
  //         even if another caller concurrently deletes the agent!);
  //     (b) `previewDeleteArchived` returns populated `treesByRootKey` + `previewToken`!
  const retryErrSessionId = randomUUID();
  const retryErrStore = new Map<string, PaseoAgentSnapshotLike>([
    [
      "ag-retry-err-01",
      makeSnapshot({
        id: "ag-retry-err-01",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T04:00:00Z",
        persistence: { provider: "claude", sessionId: retryErrSessionId },
      }),
    ],
  ]);
  let retryErrRefreshCalls = 0;
  const retryErrPaseo: PaseoAgentsApiLike = {
    agents: {
      async list() {
        return { entries: [], pageInfo: { nextCursor: null, hasMore: false } };
      },
      ref(id) {
        return {
          async refresh() {
            retryErrRefreshCalls += 1;
            if (retryErrRefreshCalls === 3) {
              // 1st = pre-flight refresh, 2nd = final pre-delete refresh, 3rd = `beforePathRetry` refresh!
              // Another caller deletes the agent concurrently while `beforePathRetry` hits a transport error!
              retryErrStore.delete(id);
              throw new Error("Daemon IPC socket reset");
            }
            const found = retryErrStore.get(id);
            return found ? { agent: found } : null;
          },
          async reload() {
            return null;
          },
          async archive() {
            return { archivedAt: "2026-12-01T12:00:00Z" };
          },
        };
      },
    },
  };
  let retryErrPathExecs = 0;
  let retryErrCleanupCalls = 0;
  const retryErrService = new PaseoAgentService({
    paseoHome: opHost.paseo,
    connectDaemon: async () => null,
    lookupSession: () => ({
      sessionKey: `r/p/${retryErrSessionId}`,
      provider: "claude",
      linkedSessionCount: 1,
      linkedSubagentCount: 0,
      hasSwarm: false,
    }),
    deleteSessionTrees: async () => {
      retryErrCleanupCalls += 1;
      return {
        results: [],
        deletedSessionsCount: 0,
        blockedSessionsCount: 0,
        failedSessionsCount: 0,
      };
    },
    runCli: (args, timeoutMs, beforePathRetry) =>
      runPaseoCli(args, {
        homeOverride: opHost.paseo,
        timeoutMs,
        resolveCliBin: () => "/missing/bundled/paseo.js",
        beforePathRetry,
        exec: async (cmd) => {
          if (cmd === "paseo") {
            retryErrPathExecs += 1;
            return { stdout: "{\"data\":{\"deletedCount\":1,\"agentIds\":[\"ag-retry-err-01\"]}}", stderr: "" };
          }
          throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
        },
      }),
  });

  // First verify legacy `lookupSession` preview fallback populates `treesByRootKey` + `previewToken` (R8-MED #5).
  const previewFallbackOut = PaseoAgentsPreviewDeleteOutputSchema.parse(
    await retryErrService.previewDeleteArchived(
      retryErrPaseo,
      PaseoAgentsPreviewDeleteInputSchema.parse({ agentIds: ["ag-retry-err-01"] }),
    ),
  );
  assert.deepEqual(previewFallbackOut.treesByRootKey[`r/p/${retryErrSessionId}`], [`r/p/${retryErrSessionId}`]);
  assert.equal(Boolean(previewFallbackOut.previewToken?.startsWith("sm-preview-")), true);

  // Reset refresh counter before running CLI delete retry transport error test!
  retryErrRefreshCalls = 0;
  const retryErrOut = PaseoAgentsDeleteOutputSchema.parse(
    await retryErrService.deleteArchived(
      retryErrPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [{ id: "ag-retry-err-01", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
        confirm: true,
        deleteSessions: true,
        previewTokens: [previewFallbackOut.previewToken!],
      }),
    ),
  );
  assert.equal(retryErrPathExecs, 0);
  assert.equal(retryErrCleanupCalls, 0);
  assert.equal(retryErrOut.deletedCount, 0);
  assert.equal(retryErrOut.failedCount, 1);
  assert.equal(retryErrOut.results[0].outcome, "failed");
  assert.equal(retryErrOut.results[0].reason, "failed");
  assert.match(retryErrOut.results[0].error ?? "", /Daemon IPC socket reset/);
  assert.equal(retryErrOut.results[0].sessionCleanup, null);

  // 18. R8-MED #5: Deduplicated `treesByRootKey` + server-side `previewToken` / `previewTokens`:
  //     - Shared native root is stored ONCE in `treesByRootKey` (not duplicated per agent in `byAgent`);
  //     - `deleteArchived` with ONLY `previewTokens` resolves per-agent `expectedRootKey` (including `null`)
  //       and slices `expectedSessionKeys` strictly to ONLY the current chunk's unique roots;
  //     - Expired tokens or uncovered target IDs fail closed BEFORE touching daemon `deleteAgent`!
  const tokHost = await makeHost("paseo-preview-tokens-r8");
  t.after(tokHost.cleanup);
  const tokSharedSid = await writeFullSession(tokHost, projectDir, randomUUID(), "Shared preview token root");
  const tokOtherSid = await writeFullSession(tokHost, projectDir, randomUUID(), "Other preview token root");
  const tokSm = manager(tokHost, { recentMs: 60_000 });
  const tokSharedKey = sessionKey(tokHost.root.id, projectDir, tokSharedSid, "claude");
  const tokSharedSubKey = `${tokHost.root.id}/${projectDir}/${tokSharedSid}/subagent/agent-a1`;
  const tokOtherKey = sessionKey(tokHost.root.id, projectDir, tokOtherSid, "claude");
  const tokOtherSubKey = `${tokHost.root.id}/${projectDir}/${tokOtherSid}/subagent/agent-a1`;

  const tokStore = new Map<string, PaseoAgentSnapshotLike>([
    [
      "ag-tok-shared-1",
      makeSnapshot({
        id: "ag-tok-shared-1",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T04:00:00Z",
        persistence: { provider: "claude", sessionId: tokSharedSid },
      }),
    ],
    [
      "ag-tok-shared-2",
      makeSnapshot({
        id: "ag-tok-shared-2",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T03:00:00Z",
        persistence: { provider: "claude", sessionId: tokSharedSid },
      }),
    ],
    [
      "ag-tok-other-03",
      makeSnapshot({
        id: "ag-tok-other-03",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T02:00:00Z",
        persistence: { provider: "claude", sessionId: tokOtherSid },
      }),
    ],
    [
      "ag-tok-null-04",
      makeSnapshot({
        id: "ag-tok-null-04",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T01:00:00Z",
        persistence: { provider: "claude", sessionId: randomUUID() },
      }),
    ],
    [
      "ag-tok-uncov-05",
      makeSnapshot({
        id: "ag-tok-uncov-05",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T00:30:00Z",
        persistence: { provider: "claude", sessionId: tokOtherSid },
      }),
    ],
  ]);
  const tokPaseo: PaseoAgentsApiLike = {
    agents: {
      async list() {
        return { entries: [...tokStore.values()].map((agent) => ({ agent })), pageInfo: { nextCursor: null, hasMore: false } };
      },
      ref(id) {
        return {
          async refresh() {
            const found = tokStore.get(id);
            return found ? { agent: found } : null;
          },
          async reload() {
            return null;
          },
          async archive() {
            return { archivedAt: "2026-12-01T12:00:00Z" };
          },
        };
      },
    },
  };

  let tokClockMs = Date.now() + 120_000;
  let tokDaemonDeleteCalls = 0;
  let capturedTokReqs: readonly DeleteSessionTreeRequest[] = [];
  let capturedTokExpectedKeys: readonly string[] | undefined;
  const tokService = new PaseoAgentService({
    paseoHome: tokHost.paseo,
    now: () => tokClockMs,
    previewSessionTrees: (reqs) => tokSm.previewSessionTreesForAgents(reqs),
    deleteSessionTrees: async (reqs, opts) => {
      capturedTokReqs = reqs;
      capturedTokExpectedKeys = opts?.expectedSessionKeys;
      return tokSm.deleteSessionTreesBatch(reqs, opts);
    },
    connectDaemon: async () => ({
      fetchAgent: async (id) => {
        const found = tokStore.get(id);
        return found ? { agent: found } : null;
      },
      deleteAgent: async (id) => {
        tokDaemonDeleteCalls += 1;
        tokStore.delete(id);
      },
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });

  const tokPreview = PaseoAgentsPreviewDeleteOutputSchema.parse(
    await tokService.previewDeleteArchived(
      tokPaseo,
      PaseoAgentsPreviewDeleteInputSchema.parse({
        agentIds: ["ag-tok-shared-1", "ag-tok-shared-2", "ag-tok-other-03", "ag-tok-null-04"],
      }),
    ),
  );
  assert.equal(Boolean(tokPreview.previewToken?.startsWith("sm-preview-")), true);
  assert.deepEqual(Object.keys(tokPreview.treesByRootKey).sort(), [tokOtherKey, tokSharedKey].sort());
  assert.deepEqual(tokPreview.treesByRootKey[tokSharedKey], [tokSharedKey, tokSharedSubKey].sort());
  assert.deepEqual(tokPreview.treesByRootKey[tokOtherKey], [tokOtherKey, tokOtherSubKey].sort());
  assert.equal(tokPreview.byAgent["ag-tok-shared-1"]?.rootSessionKey, tokSharedKey);
  assert.equal(tokPreview.byAgent["ag-tok-shared-2"]?.rootSessionKey, tokSharedKey);
  assert.equal(tokPreview.byAgent["ag-tok-null-04"]?.rootSessionKey, null);

  // Uncovered target NOT present in `previewToken` MUST fail closed BEFORE calling daemon `deleteAgent`,
  // EVEN if empty `expectedRootKeysByAgent: {}` + `expectedSessionKeys` are supplied (R9-MED #6)!
  await assert.rejects(
    () =>
      tokService.deleteArchived(
        tokPaseo,
        PaseoAgentsDeleteInputSchema.parse({
          targets: [{ id: "ag-tok-uncov-05", expectedArchivedAt: "2026-12-01T00:30:00Z" }],
          confirm: true,
          deleteSessions: true,
          previewTokens: [tokPreview.previewToken!],
          expectedSessionKeys: [tokOtherKey, tokOtherSubKey],
          expectedRootKeysByAgent: {},
        }),
      ),
    /Delete preview expired/,
  );
  assert.equal(tokDaemonDeleteCalls, 0);

  // Chunk 1 with ONLY `previewTokens` (no wire `expectedSessionKeys`/`expectedRootKeysByAgent`):
  // MUST forward exact `expectedRootKey` (`tokSharedKey` & `null`) and slice `expectedSessionKeys` to ONLY Chunk 1!
  const tokChunk1 = PaseoAgentsDeleteOutputSchema.parse(
    await tokService.deleteArchived(
      tokPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [
          { id: "ag-tok-shared-1", expectedArchivedAt: "2026-12-01T04:00:00Z" },
          { id: "ag-tok-null-04", expectedArchivedAt: "2026-12-01T01:00:00Z" },
        ],
        confirm: true,
        deleteSessions: true,
        previewTokens: [tokPreview.previewToken!],
      }),
    ),
  );
  assert.equal(tokChunk1.deletedCount, 2);
  assert.equal(tokChunk1.deletedSessionsCount, 2);
  assert.equal(capturedTokReqs.length, 2);
  assert.equal(capturedTokReqs[0].expectedRootKey, tokSharedKey);
  assert.equal(capturedTokReqs[1].expectedRootKey, null);
  assert.deepEqual(capturedTokExpectedKeys, [tokSharedKey, tokSharedSubKey].sort());

  // Advance clock past 15-minute sliding preview token TTL -> MUST fail closed BEFORE deleting any daemon agent,
  // even when ONLY `expectedSessionKeys` (without complete per-agent `expectedRootKeysByAgent`) is provided (R9-MED #6)!
  tokClockMs += 16 * 60_000;
  const deletesBeforeExpiry = tokDaemonDeleteCalls;
  await assert.rejects(
    () =>
      tokService.deleteArchived(
        tokPaseo,
        PaseoAgentsDeleteInputSchema.parse({
          targets: [{ id: "ag-tok-other-03", expectedArchivedAt: "2026-12-01T02:00:00Z" }],
          confirm: true,
          deleteSessions: true,
          previewTokens: [tokPreview.previewToken!],
          expectedSessionKeys: [tokOtherKey, tokOtherSubKey],
        }),
      ),
    /Delete preview expired/,
  );
  assert.equal(tokDaemonDeleteCalls, deletesBeforeExpiry);
  assert.equal(tokStore.has("ag-tok-other-03"), true);

  // 19. R10-HIGH #2: Omitting `deleteSessions` preserves safe agent-only default (`deleteSessions: false`),
  //     and EVERY `deleteSessions: true` request without valid `previewTokens` MUST supply complete explicit
  //     fallback coverage (`expectedSessionKeys` + `expectedRootKeysByAgent` for every target) or fail closed
  //     BEFORE calling daemon `deleteAgent`!
  const defaultParsed = PaseoAgentsDeleteInputSchema.parse({
    targets: [{ id: "ag-tok-other-03", expectedArchivedAt: "2026-12-01T02:00:00Z" }],
    confirm: true,
  });
  assert.equal(defaultParsed.deleteSessions, false);

  const r10DefaultHost = await makeHost("paseo-r10-default-guard");
  t.after(r10DefaultHost.cleanup);
  const r10AgentOnlySid = await writeFullSession(r10DefaultHost, projectDir, randomUUID(), "Agent-only default session");
  const r10CascadeSid = await writeFullSession(r10DefaultHost, projectDir, randomUUID(), "Cascade explicit session");
  const r10AgentOnlyTx = join(r10DefaultHost.claude, "projects", projectDir, `${r10AgentOnlySid}.jsonl`);
  const r10CascadeTx = join(r10DefaultHost.claude, "projects", projectDir, `${r10CascadeSid}.jsonl`);
  const r10CascadeKey = sessionKey(r10DefaultHost.root.id, projectDir, r10CascadeSid, "claude");
  const r10CascadeSubKey = `${r10DefaultHost.root.id}/${projectDir}/${r10CascadeSid}/subagent/agent-a1`;
  const r10Sm = manager(r10DefaultHost, { recentMs: 60_000 });

  const r10Store = new Map<string, PaseoAgentSnapshotLike>([
    [
      "ag-r10-agentonly-01",
      makeSnapshot({
        id: "ag-r10-agentonly-01",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T04:00:00Z",
        persistence: { provider: "claude", sessionId: r10AgentOnlySid },
      }),
    ],
    [
      "ag-r10-cascade-02",
      makeSnapshot({
        id: "ag-r10-cascade-02",
        provider: "claude",
        status: "closed",
        archivedAt: "2026-12-01T03:00:00Z",
        persistence: { provider: "claude", sessionId: r10CascadeSid },
      }),
    ],
  ]);
  let r10CleanupCalls = 0;
  let r10DaemonDeletes = 0;
  const r10Service = new PaseoAgentService({
    paseoHome: r10DefaultHost.paseo,
    deleteSessionTrees: async (reqs, opts) => {
      r10CleanupCalls += 1;
      return r10Sm.deleteSessionTreesBatch(reqs, opts);
    },
    connectDaemon: async () => ({
      fetchAgent: async (id) => {
        const found = r10Store.get(id);
        return found ? { agent: found } : null;
      },
      deleteAgent: async (id) => {
        r10DaemonDeletes += 1;
        r10Store.delete(id);
      },
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });

  // (a) Omitting `deleteSessions` MUST stay agent-only (never invoking `deleteSessionTrees` and keeping native session intact!).
  const omittedOut = PaseoAgentsDeleteOutputSchema.parse(
    await r10Service.deleteArchived(
      timeoutPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [{ id: "ag-r10-agentonly-01", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
        confirm: true,
      }),
    ),
  );
  assert.equal(omittedOut.deletedCount, 1);
  assert.equal(omittedOut.deletedSessionsCount, 0);
  assert.equal(omittedOut.results[0].sessionCleanup, null);
  assert.equal(r10CleanupCalls, 0);
  assert.equal(r10DaemonDeletes, 1);
  assert.equal(await fileExists(r10AgentOnlyTx), true);

  // (b) `deleteSessions: true` with omitted `previewTokens` OR `previewTokens: []` and incomplete fallback MUST throw BEFORE daemon delete!
  for (const incompleteInput of [
    {
      targets: [{ id: "ag-r10-cascade-02", expectedArchivedAt: "2026-12-01T03:00:00Z" }],
      confirm: true as const,
      deleteSessions: true,
    },
    {
      targets: [{ id: "ag-r10-cascade-02", expectedArchivedAt: "2026-12-01T03:00:00Z" }],
      confirm: true as const,
      deleteSessions: true,
      previewTokens: [],
      expectedSessionKeys: [r10CascadeKey, r10CascadeSubKey],
    },
    {
      targets: [{ id: "ag-r10-cascade-02", expectedArchivedAt: "2026-12-01T03:00:00Z" }],
      confirm: true as const,
      deleteSessions: true,
      previewTokens: [],
      expectedRootKeysByAgent: { "ag-r10-cascade-02": r10CascadeKey },
    },
  ]) {
    await assert.rejects(
      () => r10Service.deleteArchived(timeoutPaseo, PaseoAgentsDeleteInputSchema.parse(incompleteInput)),
      /Delete preview expired/,
    );
  }
  assert.equal(r10DaemonDeletes, 1);
  assert.equal(r10CleanupCalls, 0);
  assert.equal(r10Store.has("ag-r10-cascade-02"), true);
  assert.equal(await fileExists(r10CascadeTx), true);

  // Complete explicit fallback (`expectedSessionKeys` + `expectedRootKeysByAgent` covering every target) succeeds cleanly!
  const explicitCascadeOut = PaseoAgentsDeleteOutputSchema.parse(
    await r10Service.deleteArchived(
      timeoutPaseo,
      PaseoAgentsDeleteInputSchema.parse({
        targets: [{ id: "ag-r10-cascade-02", expectedArchivedAt: "2026-12-01T03:00:00Z" }],
        confirm: true,
        deleteSessions: true,
        previewTokens: [],
        expectedSessionKeys: [r10CascadeKey, r10CascadeSubKey],
        expectedRootKeysByAgent: { "ag-r10-cascade-02": r10CascadeKey },
      }),
    ),
  );
  assert.equal(explicitCascadeOut.deletedCount, 1);
  assert.equal(explicitCascadeOut.deletedSessionsCount, 2);
  assert.equal(r10CleanupCalls, 1);
  assert.equal(await fileExists(r10CascadeTx), false);

  // 20. R11-MED #5: Slow `captureSessionTarget(live)` exceeding remaining agent-phase budget MUST defer
  //     the undispatched target cleanly (`outcome: "deferred"`, `reason: "timeout_budget"`) with ZERO daemon deletes!
  const slowCapStore = new Map<string, PaseoAgentSnapshotLike>([
    [
      "ag-r11-slowcap-01",
      makeSnapshot({
        id: "ag-r11-slowcap-01",
        provider: "custom-slow-lookup",
        status: "closed",
        archivedAt: "2026-12-01T04:00:00Z",
        persistence: { provider: "custom-slow-lookup", sessionId: randomUUID() },
      }),
    ],
  ]);
  let releaseSlowCap!: () => void;
  const slowCapGate = new Promise<void>((resolve) => {
    releaseSlowCap = resolve;
  });
  let slowCapDaemonDeletes = 0;
  let slowCapCleanupCalls = 0;
  const slowCapService = new PaseoAgentService({
    paseoHome: r10DefaultHost.paseo,
    deleteBudgetMs: 1_200,
    agentPhaseBudgetMs: 120,
    minTargetBudgetFloorMs: 30,
    lookupSession: async () => {
      await slowCapGate;
      return null;
    },
    deleteSessionTrees: async () => {
      slowCapCleanupCalls += 1;
      return {
        results: [],
        deletedSessionsCount: 0,
        blockedSessionsCount: 0,
        failedSessionsCount: 0,
      };
    },
    connectDaemon: async () => ({
      fetchAgent: async (id) => {
        const found = slowCapStore.get(id);
        return found ? { agent: found } : null;
      },
      deleteAgent: async (id) => {
        slowCapDaemonDeletes += 1;
        slowCapStore.delete(id);
      },
      cancelAgent: async () => undefined,
      clearAgentAttention: async () => undefined,
      close: async () => undefined,
    }),
  });
  try {
    const tCap0 = Date.now();
    const slowCapOut = PaseoAgentsDeleteOutputSchema.parse(
      await slowCapService.deleteArchived(
        timeoutPaseo,
        PaseoAgentsDeleteInputSchema.parse({
          targets: [{ id: "ag-r11-slowcap-01", expectedArchivedAt: "2026-12-01T04:00:00Z" }],
          confirm: true,
          deleteSessions: true,
          expectedSessionKeys: [],
          expectedRootKeysByAgent: { "ag-r11-slowcap-01": null },
        }),
      ),
    );
    assert.ok(Date.now() - tCap0 < 1_500, "slow captureSessionTarget must abort within agent-phase budget");
    assert.equal(slowCapDaemonDeletes, 0);
    assert.equal(slowCapCleanupCalls, 0);
    assert.equal(slowCapOut.deletedCount, 0);
    assert.equal(slowCapOut.deferredCount, 1);
    assert.equal(slowCapOut.results[0].outcome, "deferred");
    assert.equal(slowCapOut.results[0].reason, "timeout_budget");
    assert.equal(slowCapStore.has("ag-r11-slowcap-01"), true);
  } finally {
    releaseSlowCap();
  }
});
