import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, stat, symlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { SwarmStatusInputSchema, SwarmStatusOutputSchema } from "../shared/swarm-schema";
import { AgentTelemetryInputSchema } from "../shared/usage-schema";
import { deriveSwarmMemberState, hasSwarmForSession, SwarmReader } from "./swarm";
import { makeHost, manager, writeFileDeep } from "./testkit";

function createSummariesDb(
  dbPath: string,
  rows: Array<{ id: string; parent?: string | null; group?: string | null; agentName?: string | null; steps: number; updated: string }>,
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT,
        group_id TEXT,
        agent_name TEXT,
        step_count INTEGER,
        status TEXT,
        not_fully_idle INTEGER,
        last_modified_time TEXT
      );
    `);
    const stmt = db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, 'IDLE', 0, ?)",
    );
    for (const row of rows) {
      stmt.run(row.id, row.parent ?? null, row.group ?? null, row.agentName ?? null, row.steps, row.updated);
    }
  } finally {
    db.close();
  }
}

it("derives all 4 Antigravity swarm member states accurately", () => {
  assert.equal(deriveSwarmMemberState({ killed: true, phase: "RUNNING", wake_mode: "working" }), "killed");
  assert.equal(deriveSwarmMemberState({ killed: false, phase: "KILLED", desired_state: "KILLED", wake_mode: "mentions" }), "killed");
  assert.equal(deriveSwarmMemberState({ killed: false, phase: "STOPPED", desired_state: "STOPPED", wake_mode: "mentions" }), "stopped");
  assert.equal(deriveSwarmMemberState({ killed: false, phase: "RUNNING", desired_state: "RUNNING", wake_mode: "working" }), "working");
  assert.equal(deriveSwarmMemberState({ killed: false, phase: "RUNNING", desired_state: "RUNNING", wake_mode: "mentions" }), "waiting");
  assert.equal(deriveSwarmMemberState({ killed: false, phase: "RUNNING", desired_state: "RUNNING", wake_mode: "anything" }), "waiting");
});

it("reads coordinator and worker swarm status with SQLite enrichment, boardLimit-independent caching, and hasSwarm", async (t) => {
  const host = await makeHost("swarm-basic");
  t.after(host.cleanup);

  const coordId = randomUUID();
  const workerWorkingId = randomUUID();
  const workerWaitingId = randomUUID();
  const workerKilledId = randomUUID();

  const swarmDir = join(host.antigravity, "brain", coordId, ".system_generated", "swarm");
  await writeFileDeep(
    join(swarmDir, "swarm.json"),
    JSON.stringify({ version: 1, backend: "local", swarm_id: coordId, created_at: "2026-02-01T12:00:00Z" }),
  );
  await writeFileDeep(
    join(swarmDir, "plan.json"),
    JSON.stringify({
      goal: { title: "Ship v0.5.0", line: "Complete all 5 features cleanly" },
      tasks: {
        "backend-core": "Implement server engines and shared schemas",
        "ui-dev": "Build client views",
      },
      threads: [
        { id: "t-impl", title: "Implementation", goal: "Land code", tasks: ["backend-core", "ui-dev"] },
      ],
    }),
  );
  await writeFileDeep(
    join(swarmDir, "members.json"),
    JSON.stringify({
      title: "v0.5.0 Swarm",
      members: {
        coordinator: {
          conversation_id: coordId,
          role: "coordinator",
          desired_state: "RUNNING",
          phase: "RUNNING",
          wake_mode: "mentions",
          killed: false,
          applied_model: "gemini-4-pro",
          workspace_mode: "inherit",
          wait_since: 2,
          last_read_seq: 3,
        },
        "backend-core": {
          conversation_id: workerWorkingId,
          role: "worker",
          desired_state: "RUNNING",
          phase: "RUNNING",
          wake_mode: "working",
          killed: false,
          model: "claude-opus-4-6",
          workspace_mode: "share",
          wait_since: 0,
          last_read_seq: 2,
        },
        "ui-dev": {
          conversation_id: workerWaitingId,
          role: "worker",
          desired_state: "STOPPED",
          phase: "STOPPED",
          wake_mode: "mentions",
          killed: false,
          model: "gpt-5.3-codex",
          workspace_mode: "inherit",
          wait_since: 1,
          last_read_seq: 1,
        },
        researcher: {
          conversation_id: workerKilledId,
          role: "worker",
          desired_state: "KILLED",
          phase: "KILLED",
          wake_mode: "mentions",
          killed: true,
          model: "gemini-4-flash",
          workspace_mode: "inherit",
          wait_since: 1,
          last_read_seq: 1,
        },
      },
    }),
  );
  await writeFileDeep(
    join(swarmDir, "board.jsonl"),
    [
      JSON.stringify({ seq: 1, agent: "coordinator", kind: "brief", time: "2026-02-01 12:00:01", text: "@backend-core Start Phase A" }),
      JSON.stringify({ seq: 2, agent: "backend-core", time: "2026-02-01 12:01:00", text: "[contracts-ready] Schemas landed" }),
      JSON.stringify({ seq: 3, agent: "coordinator", time: "2026-02-01 12:02:00", text: "Great, proceeding with UI" }),
    ].join("\n") + "\n",
  );

  createSummariesDb(join(host.antigravity, "conversation_summaries.db"), [
    { id: coordId, steps: 14, updated: "2026-02-01T12:02:00Z" },
    { id: workerWorkingId, parent: coordId, group: coordId, agentName: "backend-core", steps: 22, updated: "2026-02-01T12:02:30Z" },
    { id: workerWaitingId, parent: coordId, group: coordId, agentName: "ui-dev", steps: 9, updated: "2026-02-01T12:01:30Z" },
  ]);

  const reader = new SwarmReader();
  const coordView = SwarmStatusOutputSchema.parse(await reader.read(host.roots, coordId, 20));
  assert.equal(coordView.active, true);
  assert.equal(coordView.title, "v0.5.0 Swarm");
  assert.equal(coordView.coordinatorSessionId, coordId);
  assert.equal(coordView.viewerMemberName, "coordinator");
  assert.equal(coordView.headSeq, 3);
  assert.equal(coordView.headSeqUnknown, false);
  assert.deepEqual(coordView.counts, { total: 4, working: 1, waiting: 1, stopped: 1, killed: 1 });
  assert.equal(coordView.plan?.goal?.title, "Ship v0.5.0");
  assert.equal(coordView.members[0].role, "coordinator");
  const backendMember = coordView.members.find((m) => m.name === "backend-core");
  assert.ok(backendMember);
  assert.equal(backendMember.state, "working");
  assert.equal(backendMember.unreadCount, 1);
  assert.equal(backendMember.stepCount, 22);
  assert.equal(backendMember.lastPostSeq, 2);
  assert.equal(backendMember.task, "Implement server engines and shared schemas");
  assert.ok(backendMember.sessionKey?.includes(workerWorkingId));

  // Different boardLimit slices from the SAME cached snapshot without invalidating!
  const smallSlice = await reader.read(host.roots, workerWorkingId, 1);
  assert.equal(smallSlice.viewerMemberName, "backend-core");
  assert.equal(smallSlice.recentPosts.length, 1);
  assert.equal(smallSlice.recentPosts[0].seq, 3);
  const fullSlice = await reader.read(host.roots, coordId, 10);
  assert.equal(fullSlice.recentPosts.length, 3);

  // SessionManager.agentTelemetry reports hasSwarm=true for AGY swarm session without running Scanner.scan.
  let rootCalls = 0;
  const service = manager(host, {
    roots: async () => {
      rootCalls += 1;
      return host.roots;
    },
  });
  const telemetry = await service.agentTelemetry(
    AgentTelemetryInputSchema.parse({ provider: "antigravity", sessionId: coordId }),
  );
  assert.equal(telemetry.hasSwarm, true);
  const swarmRpc = await service.agentSwarm(
    SwarmStatusInputSchema.parse({ provider: "antigravity", sessionId: workerWorkingId, boardLimit: 2 }),
  );
  assert.equal(swarmRpc.active, true);
  assert.equal(swarmRpc.recentPosts.length, 2);
  assert.equal(swarmRpc.recentPosts[0].seq, 2);
  assert.equal(swarmRpc.recentPosts[1].seq, 3);
  assert.equal(rootCalls, 1);

  // Cache invalidates when members.json updates.
  const nextMembers = JSON.stringify({
    title: "v0.5.0 Swarm Updated",
    members: {
      coordinator: {
        conversation_id: coordId,
        role: "coordinator",
        desired_state: "RUNNING",
        phase: "RUNNING",
        wake_mode: "working",
        killed: false,
        last_read_seq: 3,
      },
    },
  });
  const membersPath = join(swarmDir, "members.json");
  await writeFileDeep(membersPath, nextMembers);
  const bump = new Date(Date.now() + 5_000);
  await utimes(membersPath, bump, bump);
  const refreshed = await reader.read(host.roots, coordId, 20);
  assert.equal(refreshed.title, "v0.5.0 Swarm Updated");
  assert.equal(refreshed.counts.working, 1);
});

it("resolves worker -> coordinator on older AGY SQLite schemas missing group_id or using conversation_parents only", async (t) => {
  const host = await makeHost("swarm-legacy-sqlite");
  t.after(host.cleanup);

  const coordId = randomUUID();
  const workerViaSummary = randomUUID();
  const workerViaParents = randomUUID();
  const swarmDir = join(host.antigravity, "brain", coordId, ".system_generated", "swarm");
  await writeFileDeep(
    join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Legacy DB Swarm",
      members: {
        coordinator: { conversation_id: coordId, role: "coordinator", phase: "RUNNING", wake_mode: "mentions", last_read_seq: 1 },
        "worker-sum": { conversation_id: workerViaSummary, role: "worker", phase: "RUNNING", wake_mode: "working", last_read_seq: 0 },
        "worker-par": { conversation_id: workerViaParents, role: "worker", phase: "RUNNING", wake_mode: "mentions", last_read_seq: 1 },
      },
    }),
  );

  // Older schema: conversation_summaries omits `group_id`; conversation_parents holds second worker!
  const db = new DatabaseSync(join(host.antigravity, "conversation_summaries.db"));
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT,
        agent_name TEXT,
        step_count INTEGER,
        last_modified_time TEXT
      );
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT
      );
    `);
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(
      workerViaSummary,
      coordId,
      "worker-sum",
      5,
      "2026-02-01T12:00:00Z",
    );
    db.prepare("INSERT INTO conversation_parents VALUES (?, ?)").run(workerViaParents, coordId);
  } finally {
    db.close();
  }

  const reader = new SwarmReader();
  const resSummary = await reader.read(host.roots, workerViaSummary, 10);
  assert.equal(resSummary.active, true);
  assert.equal(resSummary.coordinatorSessionId, coordId);
  assert.equal(resSummary.viewerMemberName, "worker-sum");

  const resParents = await reader.read(host.roots, workerViaParents, 10);
  assert.equal(resParents.active, true);
  assert.equal(resParents.coordinatorSessionId, coordId);
  assert.equal(resParents.viewerMemberName, "worker-par");
});

it("handles exact boundary tail offsets, giant >256 KiB posts via 2 MiB retry, unknown >2 MiB headSeq, and symlinks", async (t) => {
  const host = await makeHost("swarm-tail-safety");
  t.after(host.cleanup);

  const coordId = randomUUID();
  const swarmDir = join(host.antigravity, "brain", coordId, ".system_generated", "swarm");
  await writeFileDeep(
    join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Big Board",
      members: {
        coordinator: { conversation_id: coordId, role: "coordinator", phase: "RUNNING", wake_mode: "working", last_read_seq: 1 },
      },
    }),
  );

  // 1. Standard >300 KiB board with 320 posts (tests normal 256 KiB tail-read & 800-char text truncation).
  const longText = "A".repeat(1200);
  const lines: string[] = [];
  for (let seq = 1; seq <= 320; seq += 1) {
    lines.push(
      JSON.stringify({
        seq,
        agent: seq % 2 === 0 ? "worker-1" : "coordinator",
        time: "2026-02-01 12:00:00",
        text: seq === 320 ? longText : `msg-${seq}-${"z".repeat(1000)}`,
      }),
    );
  }
  const boardPath = join(swarmDir, "board.jsonl");
  await writeFileDeep(boardPath, `${lines.join("\n")}\n`);

  const reader = new SwarmReader();
  const result = SwarmStatusOutputSchema.parse(await reader.read(host.roots, coordId, 5));
  assert.equal(result.active, true);
  assert.equal(result.headSeq, 320);
  assert.equal(result.headSeqUnknown, false);
  assert.equal(result.recentPosts.length, 5);
  assert.equal(result.recentPosts[4].seq, 320);
  assert.equal(result.recentPosts[4].truncated, true);
  assert.equal(result.recentPosts[4].text.length, 800);

  // 2. Single latest post >256 KiB (320 KiB) succeeds via bounded 2 MiB retry!
  const giantLine = JSON.stringify({ seq: 321, agent: "coordinator", time: "2026-02-01 12:05:00", text: "G".repeat(320 * 1024) });
  await writeFileDeep(boardPath, `${lines.slice(0, 10).join("\n")}\n${giantLine}\n`);
  const t1 = new Date(Date.now() + 2_000);
  await utimes(boardPath, t1, t1);
  const retried = SwarmStatusOutputSchema.parse(await reader.read(host.roots, coordId, 5));
  assert.equal(retried.headSeq, 321);
  assert.equal(retried.headSeqUnknown, false);
  assert.equal(retried.recentPosts.at(-1)?.seq, 321);
  assert.equal(retried.members[0].unreadCount, 320);

  // 3. Single latest post >2 MiB cannot fit in bounded retry -> reports headSeq: null, headSeqUnknown: true, unreadCount: null!
  const hugeLine = JSON.stringify({ seq: 322, agent: "coordinator", time: "2026-02-01 12:06:00", text: "H".repeat(2_200_000) });
  await writeFileDeep(boardPath, `${lines.slice(0, 2).join("\n")}\n${hugeLine}\n`);
  const t2 = new Date(Date.now() + 4_000);
  await utimes(boardPath, t2, t2);
  const unknownRes = SwarmStatusOutputSchema.parse(await reader.read(host.roots, coordId, 5));
  assert.equal(unknownRes.active, true);
  assert.equal(unknownRes.headSeq, null);
  assert.equal(unknownRes.headSeqUnknown, true);
  assert.equal(unknownRes.members[0].unreadCount, null);

  // 4. Path traversal & symlink rejection.
  const traversal = await reader.read(host.roots, "../etc/passwd", 10);
  assert.equal(traversal.active, false);

  const symId = randomUUID();
  const symDir = join(host.antigravity, "brain", symId, ".system_generated", "swarm");
  const externalJson = join(host.base, "outside-members.json");
  await writeFileDeep(externalJson, JSON.stringify({ title: "Escaped", members: {} }));
  await writeFileDeep(join(symDir, "swarm.json"), JSON.stringify({ version: 1 }));
  await symlink(externalJson, join(symDir, "members.json"));
  const symlinkRes = await reader.read(host.roots, symId, 10);
  assert.equal(symlinkRes.active, false);
});

it("marks headSeqUnknown and unreadCount=null when newest board.jsonl record is malformed or lacks integer seq while preserving earlier posts", async (t) => {
  const host = await makeHost("swarm-malformed-newest");
  t.after(host.cleanup);

  const coordId = randomUUID();
  const swarmDir = join(host.antigravity, "brain", coordId, ".system_generated", "swarm");
  await writeFileDeep(
    join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Corrupt Tail Swarm",
      members: {
        coordinator: { conversation_id: coordId, role: "coordinator", phase: "RUNNING", wake_mode: "working", last_read_seq: 1 },
      },
    }),
  );

  const validPosts = [
    JSON.stringify({ seq: 1, agent: "coordinator", time: "2026-02-01 12:00:01", text: "Post 1" }),
    JSON.stringify({ seq: 2, agent: "worker-1", time: "2026-02-01 12:00:02", text: "Post 2" }),
    JSON.stringify({ seq: 3, agent: "worker-1", time: "2026-02-01 12:00:03", text: "Post 3" }),
  ];
  const boardPath = join(swarmDir, "board.jsonl");
  const reader = new SwarmReader();

  // Case 1: Malformed JSON as newest non-empty line preserves posts 1..3 but marks headSeq unknown.
  await writeFileDeep(boardPath, `${validPosts.join("\n")}\n{"seq":4,"agent":"worker-1","text":"truncated\n\n`);
  const malformedRes = SwarmStatusOutputSchema.parse(await reader.read(host.roots, coordId, 10));
  assert.equal(malformedRes.active, true);
  assert.equal(malformedRes.headSeq, null);
  assert.equal(malformedRes.headSeqUnknown, true);
  assert.equal(malformedRes.members[0].unreadCount, null);
  assert.deepEqual(
    malformedRes.recentPosts.map((p) => p.seq),
    [1, 2, 3],
  );

  // Case 2: Valid JSON object missing integer `seq` as newest line also marks headSeq unknown.
  await writeFileDeep(boardPath, `${validPosts.join("\n")}\n${JSON.stringify({ agent: "worker-1", text: "missing seq" })}\n`);
  const t1 = new Date(Date.now() + 2_000);
  await utimes(boardPath, t1, t1);
  const missingSeqRes = SwarmStatusOutputSchema.parse(await reader.read(host.roots, coordId, 10));
  assert.equal(missingSeqRes.active, true);
  assert.equal(missingSeqRes.headSeq, null);
  assert.equal(missingSeqRes.headSeqUnknown, true);
  assert.equal(missingSeqRes.members[0].unreadCount, null);
  assert.deepEqual(
    missingSeqRes.recentPosts.map((p) => p.seq),
    [1, 2, 3],
  );

  // Case 3: Appending a valid newest record restores exact headSeq and unreadCount.
  await writeFileDeep(
    boardPath,
    `${validPosts.join("\n")}\n${JSON.stringify({ seq: 4, agent: "worker-1", time: "2026-02-01 12:00:04", text: "Recovered" })}\n`,
  );
  const t2 = new Date(Date.now() + 4_000);
  await utimes(boardPath, t2, t2);
  const recoveredRes = SwarmStatusOutputSchema.parse(await reader.read(host.roots, coordId, 10));
  assert.equal(recoveredRes.headSeq, 4);
  assert.equal(recoveredRes.headSeqUnknown, false);
  assert.equal(recoveredRes.members[0].unreadCount, 3);
  assert.equal(recoveredRes.recentPosts.at(-1)?.seq, 4);

  // Case 4 (R3-Bug #10 + R4-Bug #7): Structurally invalid newest posts (non-string text, empty/non-string agent,
  // missing/null/empty/non-string time) are rejected without coercion, preserving earlier valid posts while marking
  // headSeqUnknown=true & unreadCount=null!
  const invalidPayloads = [
    { seq: 5, agent: "worker-1", time: "2026-02-01 12:00:05", text: false },
    { seq: 5, agent: "worker-1", time: "2026-02-01 12:00:05", text: 12345 },
    { seq: 5, agent: "   ", time: "2026-02-01 12:00:05", text: "empty agent" },
    { seq: 5, agent: "worker-1", time: 99999, text: "non-string time" },
    { seq: 5, agent: "worker-1", text: "missing time" },
    { seq: 5, agent: "worker-1", time: null, text: "null time" },
    { seq: 5, agent: "worker-1", time: "   ", text: "whitespace-only time" },
  ];
  let bumpSec = 6;
  for (const invalid of invalidPayloads) {
    await writeFileDeep(boardPath, `${validPosts.join("\n")}\n${JSON.stringify(invalid)}\n`);
    const tBump = new Date(Date.now() + bumpSec * 1_000);
    bumpSec += 2;
    await utimes(boardPath, tBump, tBump);
    const badRes = SwarmStatusOutputSchema.parse(await reader.read(host.roots, coordId, 10));
    assert.equal(badRes.active, true);
    assert.equal(badRes.headSeq, null);
    assert.equal(badRes.headSeqUnknown, true);
    assert.equal(badRes.members[0].unreadCount, null);
    assert.deepEqual(
      badRes.recentPosts.map((p) => p.seq),
      [1, 2, 3],
    );
  }
});

it("invalidates SwarmReader cache on same-size mtime-restored rewrites via ctimeMs", async (t) => {
  const host = await makeHost("swarm-r5-ctime");
  t.after(host.cleanup);

  const coordId = randomUUID();
  const swarmDir = join(host.antigravity, "brain", coordId, ".system_generated", "swarm");
  await writeFileDeep(
    join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Ctime Swarm",
      members: {
        coordinator: { conversation_id: coordId, role: "coordinator", phase: "RUNNING", wake_mode: "working", last_read_seq: 1 },
      },
    }),
  );
  const boardPath = join(swarmDir, "board.jsonl");
  const initialBoard = `${JSON.stringify({ seq: 1, agent: "coordinator", time: "2026-02-01 12:00:01", text: "ALPHA_POST" })}\n`;
  const mutatedBoard = `${JSON.stringify({ seq: 1, agent: "coordinator", time: "2026-02-01 12:00:01", text: "BRAVO_POST" })}\n`;
  assert.equal(Buffer.byteLength(initialBoard, "utf8"), Buffer.byteLength(mutatedBoard, "utf8"));
  await writeFileDeep(boardPath, initialBoard);
  const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000 - 10_000);
  await utimes(boardPath, fixedTime, fixedTime);

  const reader = new SwarmReader();
  const first = SwarmStatusOutputSchema.parse(await reader.read(host.roots, coordId, 10));
  assert.equal(first.recentPosts[0]?.text, "ALPHA_POST");

  const stBefore = await stat(boardPath);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  await writeFileDeep(boardPath, mutatedBoard);
  await utimes(boardPath, fixedTime, fixedTime);
  const stAfter = await stat(boardPath);
  assert.equal(stAfter.size, stBefore.size);
  assert.equal(stAfter.mtimeMs, stBefore.mtimeMs);
  assert.notEqual(stAfter.ctimeMs, stBefore.ctimeMs);

  const second = SwarmStatusOutputSchema.parse(await reader.read(host.roots, coordId, 10));
  assert.equal(second.recentPosts[0]?.text, "BRAVO_POST");
});

it("detects Swarm presence via board.jsonl or plan.json while members.json is transiently absent and rejects symlinked markers", async (t) => {
  const host = await makeHost("swarm-r6-resilient-discovery");
  t.after(host.cleanup);

  // 1. Coordinator with ONLY `board.jsonl` present (simulating atomic replace of `members.json`).
  const boardOnlyId = randomUUID();
  const boardOnlyDir = join(host.antigravity, "brain", boardOnlyId, ".system_generated", "swarm");
  await writeFileDeep(
    join(boardOnlyDir, "board.jsonl"),
    `${JSON.stringify({ seq: 1, agent: "coordinator", time: "2026-02-01 12:00:01", text: "Hello" })}\n`,
  );
  assert.equal(await hasSwarmForSession(host.roots, boardOnlyId), true);

  // Worker referencing `boardOnlyId` via catalog hint also discovers the swarm while `members.json` is mid-replace.
  const workerId = randomUUID();
  assert.equal(
    await hasSwarmForSession(host.roots, workerId, {
      parentSessionId: boardOnlyId,
      swarmId: null,
      agentRole: "worker-1",
    }),
    true,
  );

  // 2. Coordinator with ONLY `plan.json` present.
  const planOnlyId = randomUUID();
  const planOnlyDir = join(host.antigravity, "brain", planOnlyId, ".system_generated", "swarm");
  await writeFileDeep(
    join(planOnlyDir, "plan.json"),
    JSON.stringify({ goal: { title: "Ship v0.5.0", line: "Clean" }, tasks: {}, threads: [] }),
  );
  assert.equal(await hasSwarmForSession(host.roots, planOnlyId), true);

  // 3. Empty swarm directory (no marker files) reports false.
  const emptyId = randomUUID();
  const emptyDir = join(host.antigravity, "brain", emptyId, ".system_generated", "swarm");
  await mkdir(emptyDir, { recursive: true });
  assert.equal(await hasSwarmForSession(host.roots, emptyId), false);

  // 4. Symlinked `board.jsonl` or `plan.json` pointing outside the Antigravity root is strictly rejected.
  const escapedId = randomUUID();
  const escapedDir = join(host.antigravity, "brain", escapedId, ".system_generated", "swarm");
  await mkdir(escapedDir, { recursive: true });
  const outsideBoard = join(host.base, "outside-board.jsonl");
  const outsidePlan = join(host.base, "outside-plan.json");
  await writeFileDeep(outsideBoard, '{"seq":1}\n');
  await writeFileDeep(outsidePlan, '{"goal":{"title":"x"}}\n');
  await symlink(outsideBoard, join(escapedDir, "board.jsonl"));
  await symlink(outsidePlan, join(escapedDir, "plan.json"));
  assert.equal(await hasSwarmForSession(host.roots, escapedId), false);
});
