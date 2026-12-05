import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, chmod, cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";
import { PaseoAgentSessionCleanupSchema, PaseoAgentsPreviewDeleteOutputSchema } from "../shared/agents-schema";
import { ConversationInputSchema } from "../shared/conversation-schema";
import { hostKey, resumeCommand } from "../shared/format";
import { DeleteInputSchema, DetailOutputSchema, ListInputSchema, ListOutputSchema, PurgeInputSchema, RestoreInputSchema, TrashListOutputSchema } from "../shared/schema";
import { AgentTelemetryInputSchema, UsageQueryInputSchema } from "../shared/usage-schema";
import type { PlannedFile } from "./artifacts";
import {
  codexLockExists,
  codexLockSessionIds,
  createAntigravityLiveChecker,
  createClaudeLiveChecker,
  createPaseoLiveIndex,
  isAntigravitySessionLive,
  isSafeSinglePathSegment,
  paseoAgentsSnapshot,
  paseoProjectDirNameFromCwd,
  type PaseoAgentsSnapshot,
} from "./live";
import { discoverRoots, rootId, type AgentRoot } from "./roots";
import { sessionKey, type CatalogSession } from "./scanner";
import { SessionManager } from "./service";
import { querySqliteReadOnlyResult } from "./sqlite";
import { MoveCleanupError, movePath, openRegularReadNoFollow, Trash, type Manifest } from "./trash";
import {
  age,
  assistant,
  digest,
  encodeProject,
  makeHost,
  manager,
  query,
  tree,
  user,
  writeFileDeep,
  writeFullAntigravitySession,
  writeFullCodexSession,
  writeFullSession,
  writeSentinels,
  writeTranscript,
  type FakeHost,
} from "./testkit";

const PROJECT = encodeProject("/work/app");
const OTHER = encodeProject("/work/other");

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

describe("session manager", () => {
  let host: FakeHost;
  beforeEach(async () => {
    host = await makeHost();
  });
  afterEach(async () => {
    await host.cleanup();
  });

  const key = (sessionId: string, project = PROJECT) => sessionKey(host.root.id, project, sessionId, "claude");
  const codexKey = (sessionId: string, relDir = "sessions/2026/11/24") => sessionKey(host.codexRoot.id, relDir, sessionId, "codex");
  const agyKey = (sessionId: string) => sessionKey(host.antigravityRoot.id, "conversations", sessionId, "antigravity");

  it("lists sessions across Claude, Codex, and Antigravity and unifies shared project folders", async () => {
    const claudeId = await writeFullSession(host, PROJECT);
    const otherClaudeId = randomUUID();
    await writeTranscript(host, OTHER, otherClaudeId, [user(otherClaudeId, "Write docs", { cwd: "/work/other" }), assistant(otherClaudeId, "Sure")]);
    await writeFileDeep(join(host.claude, "projects", OTHER, "agent-legacy1.jsonl"), `${JSON.stringify(user(otherClaudeId, "legacy subtask", { isSidechain: true, cwd: "/work/other" }))}\n`);
    await writeFileDeep(join(host.claude, "projects", PROJECT, "memory", "MEMORY.md"), "memory");
    await writeFileDeep(join(host.claude, "projects", PROJECT, "sessions-index.json"), JSON.stringify({ version: 1, entries: [] }));
    await writeFileDeep(join(host.claude, "projects", PROJECT, "notes.txt"), "not a session");

    const codex = await writeFullCodexSession(host, { cwd: "/work/app", title: "Cache optimization" });
    const agyId = await writeFullAntigravitySession(host, { cwd: "/work/app", title: "Telemetry refactor" });

    const m = manager(host);
    const result = await m.list(query());
    assert.equal(result.total, 4);
    assert.deepEqual(result.stats.byProvider, { claude: 2, codex: 1, antigravity: 1 });
    assert.equal(result.stats.projects, 2, "sessions sharing /work/app across providers unify into one project");

    const appProject = result.projects.find((p) => p.path === "/work/app");
    assert.ok(appProject);
    assert.equal(appProject.sessions, 3);
    assert.deepEqual(appProject.providers, ["claude", "codex", "antigravity"]);

    const first = result.items.find((item) => item.sessionId === claudeId);
    const second = result.items.find((item) => item.sessionId === otherClaudeId);
    const codexItem = result.items.find((item) => item.sessionId === codex.sessionId);
    const agyItem = result.items.find((item) => item.sessionId === agyId);
    assert.ok(first && second && codexItem && agyItem);
    assert.equal(first.title, "Fix the login bug");
    assert.equal(first.subagentCount, 1);
    assert.equal(second.subagentCount, 1, "legacy agent-*.jsonl is attached by its sessionId");
    assert.equal(codexItem.provider, "codex");
    assert.equal(codexItem.title, "Cache optimization");
    assert.equal(agyItem.provider, "antigravity");
    assert.equal(agyItem.title, "Telemetry refactor");
    assert.equal(agyItem.subagentCount, 1);

    // Provider filtering preserves global byProvider counts while filtering items and projects.
    const onlyCodex = await m.list(query({ provider: "codex" }));
    assert.equal(onlyCodex.total, 1);
    assert.equal(onlyCodex.items[0].sessionId, codex.sessionId);
    assert.deepEqual(onlyCodex.stats.byProvider, { claude: 2, codex: 1, antigravity: 1 });

    const onlyAgy = await m.list(query({ provider: "antigravity" }));
    assert.equal(onlyAgy.total, 1);
    assert.equal(onlyAgy.items[0].sessionId, agyId);
  });

  it("searches prompts and replies with AND terms, filters, sorts, and paginates", async () => {
    for (let index = 0; index < 7; index += 1) {
      const id = randomUUID();
      await writeTranscript(host, PROJECT, id, [user(id, `Task number ${index}`), assistant(id, index === 3 ? "The flux capacitor is fixed" : "Done")]);
    }
    const m = manager(host);
    const hit = await m.list(query({ search: "FLUX capacitor" }));
    assert.equal(hit.total, 1);
    assert.match(hit.items[0].snippet ?? "", /flux capacitor/);
    assert.equal((await m.list(query({ search: "flux missing-term" }))).total, 0);
    const paged = await m.list(query({ pageSize: 5, page: 1, sort: "title", direction: "asc" }));
    assert.equal(paged.total, 7);
    assert.equal(paged.items.length, 2);
    assert.equal(paged.items[1].title, "Task number 6");
    assert.equal((await m.list(query({ projectKey: "cwd:/work/other" }))).total, 0);
    assert.equal((await m.list(query({ origin: "paseo" }))).total, 0);
  });

  it("marks damaged and empty transcripts and still deletes them", async () => {
    const damaged = randomUUID();
    const empty = randomUUID();
    await writeTranscript(host, PROJECT, damaged, [user(damaged, "hi"), "{broken"]);
    await writeTranscript(host, PROJECT, empty, [{ type: "summary", summary: "orphan summary", leafUuid: "x" }]);
    const m = manager(host);
    assert.equal((await m.list(query({ health: "damaged" }))).items[0].sessionId, damaged);
    assert.equal((await m.list(query({ health: "empty" }))).items[0].sessionId, empty);
    const preview = await m.previewDelete([key(damaged), key(empty)]);
    assert.equal(preview.deletable, 2);
    const result = await m.deleteSessions(preview.items.map((item) => ({ key: item.key, fingerprint: item.fingerprint })));
    assert.ok(result.results.every((item) => item.ok));
  });

  it("moves exactly the Claude session's artifacts to the trash and never touches configuration or source", async () => {
    const id = await writeFullSession(host, PROJECT);
    const keep = await writeFullSession(host, PROJECT, randomUUID(), "Keep me");
    const sentinels = await writeSentinels(host, PROJECT);
    await writeFileDeep(
      join(host.claude, "projects", PROJECT, "sessions-index.json"),
      JSON.stringify({ version: 1, originalPath: "/work/app", entries: [{ sessionId: id, summary: "x" }, { sessionId: keep, summary: "y" }] }),
    );
    const before = await digest(sentinels);
    const m = manager(host);
    const preview = await m.previewDelete([key(id)]);
    assert.deepEqual(preview.items[0].files.map((file) => file.kind).sort(), ["debug", "file-history", "session-dir", "session-env", "todo", "transcript"]);
    const result = await m.deleteSessions([{ key: key(id), fingerprint: preview.items[0].fingerprint }]);
    assert.equal(result.results[0].ok, true);
    assert.equal(await exists(join(host.claude, "projects", PROJECT, `${id}.jsonl`)), false);
    assert.equal(await exists(join(host.claude, "projects", PROJECT, id)), false);
    assert.equal(await exists(join(host.claude, "file-history", id)), false);
    assert.equal(await exists(join(host.claude, "projects", PROJECT, `${keep}.jsonl`)), true, "other sessions stay");
    assert.equal(await exists(join(host.claude, "file-history", keep)), true);
    const index = JSON.parse(await readFile(join(host.claude, "projects", PROJECT, "sessions-index.json"), "utf8"));
    assert.deepEqual(index.entries.map((entry: { sessionId: string }) => entry.sessionId), [keep], "the /resume index no longer lists it");
    assert.equal(index.originalPath, "/work/app", "unknown index fields are preserved");
    assert.equal(await digest(sentinels), before, "configuration, memory, credentials, skills and source are unchanged");
    const listed = await m.list(query());
    assert.deepEqual(listed.items.map((item) => item.sessionId), [keep]);
    assert.equal(listed.stats.trashEntries, 1);
    await m.purge([], true);
    assert.equal(await digest(sentinels), before);
  });

  it("deletes and restores Codex sessions byte for byte, syncing session_index.jsonl and sparing sentinels", async () => {
    const codex = await writeFullCodexSession(host, { title: "Codex cleanup" });
    const sentinels = await writeSentinels(host, PROJECT);
    const beforeSentinels = await digest(sentinels);
    const beforeTree = await tree(host.codex);

    const m = manager(host);
    const targetKey = codexKey(codex.sessionId, codex.relDir);
    const detail = await m.detail(targetKey);
    assert.equal(detail.session.provider, "codex");
    assert.equal(detail.preview.length, 2);

    const preview = await m.previewDelete([targetKey]);
    assert.equal(preview.deletable, 1);
    assert.deepEqual(preview.items[0].files.map((f) => f.kind).sort(), ["codex-capabilities", "rollout", "shell-snapshot"]);

    const deleted = await m.deleteSessions([{ key: targetKey, fingerprint: preview.items[0].fingerprint }]);
    assert.equal(deleted.results[0].ok, true);
    assert.equal(await exists(codex.rolloutPath), false);
    assert.equal(await exists(join(host.codex, "tui-thread-reference-capabilities", codex.sessionId)), false);
    assert.equal(await readFile(join(host.codex, "session_index.jsonl"), "utf8"), "");
    assert.equal(await digest(sentinels), beforeSentinels, "Codex auth, config, sqlite and source are untouched");

    const trash = await m.listTrash();
    assert.equal(trash.entries.length, 1);
    assert.equal(trash.entries[0].provider, "codex");

    const restored = await m.restore([trash.entries[0].trashId]);
    assert.equal(restored.results[0].ok, true);
    const afterTree = await tree(host.codex);
    assert.deepEqual(afterTree, beforeTree);
    assert.equal((await m.list(query({ provider: "codex" }))).total, 1);
  });

  it("deletes and restores Antigravity sessions byte for byte, protects live WAL DBs, and spares sentinels", async () => {
    const agyId = await writeFullAntigravitySession(host, { title: "Antigravity task" });
    const sentinels = await writeSentinels(host, PROJECT);
    const beforeSentinels = await digest(sentinels);
    const beforeTree = await tree(host.antigravity);

    const m = manager(host);
    const targetKey = agyKey(agyId);

    // Presence of .db-wal marks the Antigravity session as live/running and blocks deletion.
    const walPath = join(host.antigravity, "conversations", `${agyId}.db-wal`);
    await writeFile(walPath, "active-wal");
    const liveList = await m.list(query({ provider: "antigravity", refresh: true }));
    assert.equal(liveList.items[0].state, "running");
    const blockedPreview = await m.previewDelete([targetKey]);
    assert.equal(blockedPreview.items[0].blocked, "running");

    // Once the WAL closes, deletion succeeds cleanly.
    const { rm } = await import("node:fs/promises");
    await rm(walPath);

    const preview = await m.previewDelete([targetKey]);
    assert.equal(preview.deletable, 1);
    assert.deepEqual(preview.items[0].files.map((f) => f.kind).sort(), ["annotation", "brain-dir", "conversation-db", "presence"]);

    const deleted = await m.deleteSessions([{ key: targetKey, fingerprint: preview.items[0].fingerprint }]);
    assert.equal(deleted.results[0].ok, true);
    assert.equal(await exists(join(host.antigravity, "conversations", `${agyId}.db`)), false);
    assert.equal(await exists(join(host.antigravity, "brain", agyId)), false);
    const metaAfter = JSON.parse(await readFile(join(host.antigravity, "cache", "conversation_metadata.json"), "utf8"));
    assert.equal(metaAfter.conversations[agyId], undefined);
    assert.equal(await digest(sentinels), beforeSentinels, "Antigravity settings, summaries DB, auth cache and source are untouched");

    const trash = await m.listTrash();
    assert.equal(trash.entries[0].provider, "antigravity");

    const restored = await m.restore([trash.entries[0].trashId]);
    assert.equal(restored.results[0].ok, true);
    const afterTree = await tree(host.antigravity);
    assert.deepEqual(afterTree, beforeTree);
    assert.equal((await m.list(query({ provider: "antigravity" }))).total, 1);
  });

  it("ignores Antigravity pre-allocated 0-step empty placeholder shells and internal trajectories", async () => {
    const realId = await writeFullAntigravitySession(host, { title: "Real conversation" });
    const ghostId = randomUUID();
    await writeFileDeep(join(host.antigravity, "conversations", `${ghostId}.db`), "empty-384kb-shell");
    await mkdir(join(host.antigravity, "brain", ghostId, "scratch"), { recursive: true });
    const internalId = randomUUID();
    await writeFileDeep(join(host.antigravity, "conversations", `${internalId}.db`), "internal-shell");
    const metaPath = join(host.antigravity, "cache", "conversation_metadata.json");
    const existing = JSON.parse(await readFile(metaPath, "utf8")) as { conversations: Record<string, unknown> };
    existing.conversations[internalId] = {
      summary: { ID: internalId, Title: "Internal probe", NumSteps: 1, Internal: true, WorkspaceURIs: ["file:///work/app"] },
    };
    await writeFile(metaPath, JSON.stringify(existing, null, 2));

    const listed = await manager(host).list(query({ provider: "antigravity" }));
    assert.deepEqual(
      listed.items.map((item) => item.sessionId),
      [realId],
      "only real user-started Antigravity conversations are listed",
    );
  });

  it("reflects Codex recent lock activity consistently across list(), detail(), and previewDelete()", async () => {
    const codex = await writeFullCodexSession(host, { title: "Locked codex run" });
    await age(codex.rolloutPath);
    await age(join(host.codex, "tui-thread-reference-capabilities", codex.sessionId));
    await age(join(host.codex, "shell_snapshots", `${codex.sessionId}.12345.sh`));
    // Fresh writer lock keeps the session marked recent even when the rollout file itself is older.
    await writeFileDeep(join(host.codex, "thread-writer-locks", `${codex.sessionId}.lock`), "");

    const m = manager(host, { recentMs: 60_000 });
    const targetKey = codexKey(codex.sessionId, codex.relDir);
    const listed = await m.list(query({ provider: "codex" }));
    assert.equal(listed.items[0].state, "recent");
    const detail = await m.detail(targetKey);
    assert.equal(detail.blocked, "recent");
    const preview = await m.previewDelete([targetKey]);
    assert.equal(preview.items[0].blocked, "recent");
  });

  it("restores a deleted Claude session byte for byte, including its index entry", async () => {
    const id = await writeFullSession(host, PROJECT);
    await writeFileDeep(join(host.claude, "projects", PROJECT, "sessions-index.json"), JSON.stringify({ version: 1, entries: [{ sessionId: id, firstPrompt: "p" }] }));
    const snapshot = await tree(host.claude);
    const m = manager(host);
    const preview = await m.previewDelete([key(id)]);
    await m.deleteSessions([{ key: key(id), fingerprint: preview.items[0].fingerprint }]);
    const trash = await m.listTrash();
    assert.equal(trash.entries.length, 1);
    assert.equal(trash.entries[0].status, "complete");
    const restored = await m.restore([trash.entries[0].trashId]);
    assert.equal(restored.results[0].ok, true);
    const after = await tree(host.claude);
    const index = JSON.parse(await readFile(join(host.claude, "projects", PROJECT, "sessions-index.json"), "utf8"));
    assert.deepEqual(index.entries, [{ sessionId: id, firstPrompt: "p" }]);
    after.delete(join("projects", PROJECT, "sessions-index.json"));
    snapshot.delete(join("projects", PROJECT, "sessions-index.json"));
    assert.deepEqual(after, snapshot);
    assert.equal((await m.listTrash()).entries.length, 0);
    assert.equal((await m.list(query())).total, 1);
  });

  it("refuses to restore over an existing file and keeps the trash entry intact", async () => {
    const id = await writeFullSession(host, PROJECT);
    const m = manager(host);
    const preview = await m.previewDelete([key(id)]);
    await m.deleteSessions([{ key: key(id), fingerprint: preview.items[0].fingerprint }]);
    await writeTranscript(host, PROJECT, id, [user(id, "a new session reusing the id")]);
    const { trashId } = (await m.listTrash()).entries[0];
    const result = await m.restore([trashId]);
    assert.equal(result.results[0].reason, "conflict");
    assert.equal(await exists(join(host.claude, "file-history", id)), false, "nothing was partially restored");
    assert.equal((await m.listTrash()).entries.length, 1);
  });

  it("protects sessions owned by a live Claude Code process", async () => {
    const id = await writeFullSession(host, PROJECT);
    await writeFileDeep(join(host.claude, "sessions", "4242.json"), JSON.stringify({ pid: 4242, sessionId: id, status: "busy" }));
    const m = manager(host, { alive: (pid) => pid === 4242 });
    const listed = await m.list(query({ state: "active" }));
    assert.equal(listed.items[0].state, "running");
    const preview = await m.previewDelete([key(id)]);
    assert.equal(preview.items[0].blocked, "running");
    const result = await m.deleteSessions([{ key: key(id), fingerprint: preview.items[0].fingerprint }]);
    assert.equal(result.results[0].reason, "running");
    assert.equal(await exists(join(host.claude, "projects", PROJECT, `${id}.jsonl`)), true);
    // A dead process no longer protects it.
    const stale = manager(host, { alive: () => false });
    assert.equal((await stale.previewDelete([key(id)])).items[0].blocked, null);
  });

  it("protects recently written sessions and sessions of running Paseo agents", async () => {
    const recent = await writeFullSession(host, PROJECT);
    const paseo = await writeFullSession(host, PROJECT);
    await writeFileDeep(
      join(host.paseo, "agents", "ws1", "agent-1.json"),
      JSON.stringify({ id: "agent-1", provider: "claude", title: "Paseo agent", lastStatus: "running", createdAt: "2026-01-01", persistence: { sessionId: paseo, metadata: { token: "secret" } } }),
    );
    const m = manager(host, { recentMs: 60_000 });
    const preview = await m.previewDelete([key(recent), key(paseo)]);
    assert.equal(preview.items[0].blocked, "recent");
    assert.equal(preview.items[1].blocked, "paseo_running");
    const listed = await m.list(query({ origin: "paseo" }));
    assert.equal(listed.items[0].paseo?.title, "Paseo agent");
    assert.ok(!JSON.stringify(listed).includes("secret"), "agent persistence metadata is never exposed");
  });

  it("refuses a delete when the session changed after the preview", async () => {
    const id = await writeFullSession(host, PROJECT);
    const m = manager(host);
    const preview = await m.previewDelete([key(id)]);
    await appendFile(join(host.claude, "projects", PROJECT, `${id}.jsonl`), `${JSON.stringify(user(id, "one more"))}\n`);
    const result = await m.deleteSessions([{ key: key(id), fingerprint: preview.items[0].fingerprint }]);
    assert.equal(result.results[0].reason, "changed");
    assert.equal(await exists(join(host.claude, "projects", PROJECT, `${id}.jsonl`)), true);
  });

  it("serializes concurrent deletes of the same session from two clients", async () => {
    const id = await writeFullSession(host, PROJECT);
    const m = manager(host);
    const preview = await m.previewDelete([key(id)]);
    const item = { key: key(id), fingerprint: preview.items[0].fingerprint };
    const [first, second] = await Promise.all([m.deleteSessions([item]), m.deleteSessions([item])]);
    const outcomes = [first.results[0], second.results[0]];
    assert.equal(outcomes.filter((outcome) => outcome.ok).length, 1);
    assert.equal(outcomes.find((outcome) => !outcome.ok)?.reason, "not_found");
    assert.equal((await m.listTrash()).entries.length, 1);
    assert.equal((await m.previewDelete(["nope/nope/nope"])).items[0].blocked, "not_found");
  });

  it("keeps shared per-session files while a duplicate transcript with the same ID remains", async () => {
    const id = await writeFullSession(host, PROJECT);
    await writeTranscript(host, OTHER, id, [user(id, "same id, other project", { cwd: "/work/other" })]);
    const m = manager(host);
    const listed = await m.list(query());
    assert.ok(listed.items.every((item) => item.duplicateId));
    const detail = await m.detail(key(id));
    assert.ok(detail.keptShared.some((file) => file.kind === "file-history"));
    assert.deepEqual(detail.duplicates, [key(id, OTHER)]);
    const firstPreview = await m.previewDelete([key(id)]);
    await m.deleteSessions([{ key: key(id), fingerprint: firstPreview.items[0].fingerprint }]);
    assert.equal(await exists(join(host.claude, "file-history", id)), true, "still used by the duplicate");
    const secondPreview = await m.previewDelete([key(id, OTHER)]);
    assert.ok(secondPreview.items[0].files.some((file) => file.kind === "file-history"));
    await m.deleteSessions([{ key: key(id, OTHER), fingerprint: secondPreview.items[0].fingerprint }]);
    assert.equal(await exists(join(host.claude, "file-history", id)), false);
  });

  it("detects resumed or forked copies through shared message UUIDs", async () => {
    const a = randomUUID();
    const b = randomUUID();
    const shared = [user(a, "original question"), assistant(a, "original answer")];
    await writeTranscript(host, PROJECT, a, shared);
    await writeTranscript(host, PROJECT, b, [...shared, user(b, "follow-up in the fork")]);
    const detail = await manager(host).detail(key(a));
    assert.deepEqual(detail.related.map((item) => [item.key, item.shared]), [[key(b), 2]]);
  });

  it("never follows symbolic links out of the agent directories", async () => {
    const id = await writeFullSession(host, PROJECT);
    const outside = join(host.base, "outside");
    await writeFileDeep(join(outside, "secret.json"), "outside data");
    await writeFileDeep(join(outside, "linked.jsonl"), `${JSON.stringify(user("x", "linked"))}\n`);
    await symlink(join(outside, "secret.json"), join(host.claude, "todos", `${id}.json`));
    await symlink(join(outside, "linked.jsonl"), join(host.claude, "projects", PROJECT, `${randomUUID()}.jsonl`));
    const m = manager(host);
    assert.equal((await m.list(query())).total, 1, "symlinked transcripts are not listed");
    const preview = await m.previewDelete([key(id)]);
    assert.ok(!preview.items[0].files.some((file) => file.path === `todos/${id}.json`), "symlinked artifacts are skipped");
    await m.deleteSessions([{ key: key(id), fingerprint: preview.items[0].fingerprint }]);
    assert.equal(await readFile(join(outside, "secret.json"), "utf8"), "outside data");
    assert.equal(await exists(join(outside, "linked.jsonl")), true);
  });

  it("rejects tampered trash manifests and unknown directories on restore", async () => {
    const id = await writeFullSession(host, PROJECT);
    const m = manager(host);
    const preview = await m.previewDelete([key(id)]);
    await m.deleteSessions([{ key: key(id), fingerprint: preview.items[0].fingerprint }]);
    const { trashId } = (await m.listTrash()).entries[0];
    const manifestPath = join(host.trash, trashId, "manifest.json");
    const original = await readFile(manifestPath, "utf8");
    for (const rel of ["../../escaped.txt", "settings.json", "/etc/passwd", "projects/../../x"]) {
      const manifest = JSON.parse(original);
      manifest.items[0].rel = rel;
      await writeFile(manifestPath, JSON.stringify(manifest));
      const result = await m.restore([trashId]);
      assert.equal(result.results[0].reason, "unsafe_path", rel);
    }
    assert.equal(await exists(join(host.base, "escaped.txt")), false);
    assert.equal(await readFile(join(host.claude, "settings.json")).catch(() => null), null);
    await writeFile(manifestPath, original);
    const elsewhere = await makeHost("elsewhere");
    try {
      const foreign = manager(host, { roots: async () => elsewhere.roots });
      assert.equal((await foreign.restore([trashId])).results[0].reason, "root_unavailable");
      await writeFile(manifestPath, "{ not json");
      // Verify Trash.list() detects external tampering even when the entry was cached as complete, without fabricating provider "claude".
      const invalidTrash = (await m.listTrash()).entries[0];
      assert.equal(invalidTrash.status, "invalid");
      assert.equal(invalidTrash.provider, null);
      assert.equal((await m.restore([trashId])).results[0].reason, "manifest_invalid");
      assert.equal((await m.purge([trashId], false)).results[0].ok, true);
    } finally {
      await elsewhere.cleanup();
    }
  });

  it("validates RPC inputs: confirmation, fingerprints, and trash IDs", async () => {
    assert.equal(DeleteInputSchema.safeParse({ items: [{ key: "a", fingerprint: "f".repeat(64) }] }).success, false, "confirm is required");
    assert.equal(DeleteInputSchema.safeParse({ items: [{ key: "a", fingerprint: "nothex" }], confirm: true }).success, false);
    assert.equal(RestoreInputSchema.safeParse({ trashIds: ["../../etc"] }).success, false);
    assert.equal(PurgeInputSchema.safeParse({ all: true }).success, false, "purge needs explicit confirmation");
    const m = manager(host);
    assert.equal((await m.purge(["0000000000000-000000000000"], false)).results[0].reason, "not_found");
    assert.equal((await m.purge(["../../../etc"], false)).results[0].reason, "not_found", "path-like IDs never reach the filesystem");
  });

  it("isolates hosts: separate directories, catalogs, and trash", async () => {
    const remote = await makeHost("remote");
    try {
      const localId = await writeFullSession(host, PROJECT);
      const remoteId = await writeFullSession(remote, PROJECT);
      const local = manager(host);
      const other = manager(remote);
      const preview = await local.previewDelete([key(localId)]);
      await local.deleteSessions([{ key: key(localId), fingerprint: preview.items[0].fingerprint }]);
      assert.equal((await other.list(query())).total, 1);
      assert.equal((await other.listTrash()).entries.length, 0);
      assert.equal(await exists(join(remote.claude, "projects", PROJECT, `${remoteId}.jsonl`)), true);
      assert.equal((await other.previewDelete([key(localId)])).items[0].blocked, "not_found", "keys from one host mean nothing on another");
      assert.notDeepEqual(hostKey("local", "list"), hostKey("remote", "list"));
    } finally {
      await remote.cleanup();
    }
  });

  it("leaves an unreadable sessions index untouched", async () => {
    const id = await writeFullSession(host, PROJECT);
    const indexPath = join(host.claude, "projects", PROJECT, "sessions-index.json");
    await writeFileDeep(indexPath, "{ broken");
    const m = manager(host);
    const preview = await m.previewDelete([key(id)]);
    assert.equal((await m.deleteSessions([{ key: key(id), fingerprint: preview.items[0].fingerprint }])).results[0].ok, true);
    assert.equal(await readFile(indexPath, "utf8"), "{ broken");
  });

  it("ages files beyond the recent window before deleting them", async () => {
    const id = await writeFullSession(host, PROJECT);
    const m = manager(host, { recentMs: 60_000 });
    assert.equal((await m.previewDelete([key(id)])).items[0].blocked, "recent");
    const walk = async (path: string): Promise<void> => {
      const info = await lstat(path);
      if (info.isDirectory()) for (const name of await readdir(path)) await walk(join(path, name));
      await age(path);
    };
    await walk(join(host.claude, "projects"));
    await walk(join(host.claude, "todos"));
    await walk(join(host.claude, "file-history"));
    await walk(join(host.claude, "session-env"));
    await walk(join(host.claude, "debug"));
    assert.equal((await m.previewDelete([key(id)])).items[0].blocked, null);
  });
});

describe("roots and helpers", () => {
  it("discovers Claude, Codex, and Antigravity roots from env, defaults, and Paseo provider profiles", async () => {
    const host = await makeHost("roots");
    try {
      const home = join(host.base, "home");
      const claudeProfile = join(host.base, "work-claude");
      const codexProfile = join(host.base, "work-codex");
      await mkdir(join(home, ".claude", "projects"), { recursive: true });
      await mkdir(join(home, ".codex", "sessions"), { recursive: true });
      await mkdir(join(home, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
      await mkdir(join(claudeProfile, "projects"), { recursive: true });
      await mkdir(join(codexProfile, "sessions"), { recursive: true });
      await writeFileDeep(
        join(host.paseo, "config.json"),
        JSON.stringify({
          agents: {
            providers: {
              workClaude: { env: { CLAUDE_CONFIG_DIR: claudeProfile, ANTHROPIC_API_KEY: "never-read" } },
              workCodex: { env: { CODEX_HOME: codexProfile, OPENAI_API_KEY: "never-read" } },
              dup: { env: { CLAUDE_CONFIG_DIR: host.claude } },
              missing: { env: { CLAUDE_CONFIG_DIR: join(host.base, "nope") } },
            },
          },
        }),
      );
      const roots = await discoverRoots({
        env: { CLAUDE_CONFIG_DIR: host.claude, CODEX_HOME: host.codex, ANTIGRAVITY_DATA_DIR: host.antigravity },
        home,
        paseoHome: host.paseo,
      });
      assert.deepEqual(
        roots.map((root) => [root.provider, root.real, root.source]),
        [
          ["claude", host.claude, "env"],
          ["claude", join(home, ".claude"), "default"],
          ["claude", claudeProfile, "paseo-provider"],
          ["codex", host.codex, "env"],
          ["codex", join(home, ".codex"), "default"],
          ["codex", codexProfile, "paseo-provider"],
          ["antigravity", host.antigravity, "env"],
          ["antigravity", join(home, ".gemini", "antigravity-cli"), "default"],
        ],
      );
      assert.equal(roots[0].id, rootId(host.claude, "claude"));
      assert.equal(roots[3].id, rootId(host.codex, "codex"));
      assert.equal(roots[6].id, rootId(host.antigravity, "antigravity"));
    } finally {
      await host.cleanup();
    }
  });

  it("builds resume commands for Claude Code, Codex, and Antigravity with safe quoting", () => {
    assert.equal(
      resumeCommand({ provider: "claude", sessionId: "abc-1", cwd: "/work/app", rootPath: "/home/u/.claude", isDefaultRoot: true }),
      "cd /work/app && claude --resume abc-1",
    );
    assert.equal(
      resumeCommand({ provider: "claude", sessionId: "abc-1", cwd: "/work/it's here", rootPath: "/srv/claude work", isDefaultRoot: false }),
      `cd '/work/it'\\''s here' && CLAUDE_CONFIG_DIR='/srv/claude work' claude --resume abc-1`,
    );
    assert.equal(
      resumeCommand({ provider: "codex", sessionId: "01a2-codex", cwd: "/work/app", rootPath: "/home/u/.codex", isDefaultRoot: true }),
      "cd /work/app && codex resume 01a2-codex",
    );
    assert.equal(
      resumeCommand({ provider: "codex", sessionId: "01a2-codex", cwd: "/work/app", rootPath: "/srv/codex work", isDefaultRoot: false }),
      `cd /work/app && CODEX_HOME='/srv/codex work' codex resume 01a2-codex`,
    );
    assert.equal(
      resumeCommand({ provider: "antigravity", sessionId: "agy-99", cwd: "/work/app", rootPath: "/home/u/.gemini/antigravity-cli", isDefaultRoot: true }),
      "cd /work/app && agy --conversation agy-99",
    );
    assert.equal(
      resumeCommand({ provider: "antigravity", sessionId: "agy-99", cwd: "", rootPath: "/r", isDefaultRoot: true }),
      "agy --conversation agy-99",
    );
  });
});

describe("Antigravity history.jsonl recovery, shells toggle, and WAL artifacts", () => {
  it("surfaces aborted 0-step conversations recorded in history.jsonl while hiding truly unstarted shells until requested", async () => {
    const host = await makeHost("agy-history-shells");
    try {
      const abortedId = "97c40f8b-6fda-4d94-bb81-83fed446bba2";
      const shellId = "aeae5632-d6a1-41a8-9fc5-979324e0b1e2";
      const cwd = "/work/pdf";

      // Aborted "hi" session: .db + brain + history.jsonl, but step_count=0 and no transcript.jsonl
      await writeFileDeep(join(host.antigravity, "conversations", `${abortedId}.db`), "synthetic-aborted-db");
      await writeFileDeep(join(host.antigravity, "conversations", `${abortedId}.db-wal`), "wal-bytes");
      await writeFileDeep(join(host.antigravity, "conversations", `${abortedId}.db-shm`), "shm-bytes");
      await mkdir(join(host.antigravity, "brain", abortedId), { recursive: true });
      await writeFileDeep(
        join(host.antigravity, "history.jsonl"),
        `${JSON.stringify({ display: "hi", timestamp: 1795900000000, workspace: cwd, conversationId: abortedId })}\n`,
      );

      // Truly unstarted 0-step pre-allocated shell: .db + empty brain, NO history/transcript/steps
      await writeFileDeep(join(host.antigravity, "conversations", `${shellId}.db`), "synthetic-shell-db");
      await mkdir(join(host.antigravity, "brain", shellId), { recursive: true });

      await age(join(host.antigravity, "conversations", `${abortedId}.db`));
      await age(join(host.antigravity, "conversations", `${abortedId}.db-wal`));
      await age(join(host.antigravity, "conversations", `${abortedId}.db-shm`));
      await age(join(host.antigravity, "brain", abortedId));
      await age(join(host.antigravity, "conversations", `${shellId}.db`));
      await age(join(host.antigravity, "brain", shellId));

      const manager = new SessionManager({
        roots: async () => [
          { id: rootId(host.antigravity, "antigravity"), provider: "antigravity", path: host.antigravity, real: host.antigravity, isDefault: true, source: "default", available: true },
        ],
        paseoHome: host.paseo,
        alive: () => false,
      });

      // Default list: aborted "hi" session IS visible, unstarted shell is hidden and counted in stats.shells
      const defaultList = await manager.list(ListInputSchema.parse({}));
      assert.equal(defaultList.items.length, 1);
      assert.equal(defaultList.items[0].sessionId, abortedId);
      assert.equal(defaultList.items[0].title, "hi");
      assert.equal(defaultList.items[0].cwd, cwd);
      assert.equal(defaultList.items[0].isShell, false);
      assert.equal(defaultList.stats.shells, 1);
      assert.ok(defaultList.stats.shellBytes > 0);

      // Detail pane synthesizes preview from history.jsonl and includes companion .db-wal / .db-shm
      const detail = await manager.detail(defaultList.items[0].key);
      assert.equal(detail.preview.length, 1);
      assert.equal(detail.preview[0].text, "hi");
      const filePaths = detail.files.map((f) => f.path);
      assert.ok(filePaths.includes(`conversations/${abortedId}.db`));
      assert.ok(filePaths.includes(`conversations/${abortedId}.db-wal`));
      assert.ok(filePaths.includes(`conversations/${abortedId}.db-shm`));

      // With includeShells: true, the unstarted shell becomes visible and can be previewed/deleted
      const withShells = await manager.list(ListInputSchema.parse({ includeShells: true }));
      assert.equal(withShells.items.length, 2);
      const shellSummary = withShells.items.find((item) => item.sessionId === shellId)!;
      assert.equal(shellSummary.isShell, true);

      const preview = await manager.previewDelete([shellSummary.key]);
      assert.equal(preview.deletable, 1);
      const deleted = await manager.deleteSessions([{ key: shellSummary.key, fingerprint: preview.items[0].fingerprint }]);
      assert.equal(deleted.results[0].ok, true);
    } finally {
      await host.cleanup();
    }
  });

  it("supports listMatchingKeys and bulk preview/delete/restore/purge beyond 500 shells with batched index sync", async () => {
    const host = await makeHost("agy-bulk-shells");
    try {
      const count = 520;
      const convDir = join(host.antigravity, "conversations");
      await mkdir(convDir, { recursive: true });
      const conversations: Record<string, unknown> = {
        "keep-sentinel": { summary: { ID: "keep-sentinel", Title: "Sentinel", NumSteps: 3 } },
      };
      await Promise.all(
        Array.from({ length: count }, async (_, i) => {
          const id = `shell-${String(i).padStart(4, "0")}`;
          conversations[id] = { summary: { ID: id, Title: "", NumSteps: 0 } };
          const dbPath = join(convDir, `${id}.db`);
          await writeFile(dbPath, "synthetic-shell");
          await age(dbPath);
        }),
      );
      const metaPath = join(host.antigravity, "cache", "conversation_metadata.json");
      const lastPath = join(host.antigravity, "cache", "last_conversations.json");
      await writeFileDeep(metaPath, `${JSON.stringify({ conversations }, null, 2)}\n`);
      await writeFileDeep(lastPath, `${JSON.stringify({ "/work/shell": "shell-0000", "/work/keep": "keep-sentinel" }, null, 2)}\n`);

      const mgr = new SessionManager({
        roots: async () => [
          { id: rootId(host.antigravity, "antigravity"), provider: "antigravity", path: host.antigravity, real: host.antigravity, isDefault: true, source: "default", available: true },
        ],
        paseoHome: host.paseo,
        alive: () => false,
      });

      const matching = await mgr.listMatchingKeys(ListInputSchema.parse({ includeShells: true }));
      assert.equal(matching.total, count);
      assert.equal(matching.keys.length, count);
      assert.equal(matching.truncated, false);

      const preview = await mgr.previewDelete(matching.keys);
      assert.equal(preview.deletable, count);

      const deleted = await mgr.deleteSessions(preview.items.map((item) => ({ key: item.key, fingerprint: item.fingerprint })));
      assert.equal(deleted.results.filter((r) => r.ok).length, count);

      const metaAfterDelete = JSON.parse(await readFile(metaPath, "utf8")) as { conversations: Record<string, unknown> };
      assert.deepEqual(Object.keys(metaAfterDelete.conversations), ["keep-sentinel"]);
      const lastAfterDelete = JSON.parse(await readFile(lastPath, "utf8")) as Record<string, string>;
      assert.deepEqual(lastAfterDelete, { "/work/keep": "keep-sentinel" });

      const afterList = await mgr.list(ListInputSchema.parse({ includeShells: true }));
      assert.equal(afterList.stats.shells, 0);

      // Exercise Trash.list() cold + warm cache paths.
      const trashFirst = await mgr.listTrash();
      assert.equal(trashFirst.entries.length, count);
      const trashSecond = await mgr.listTrash();
      assert.equal(trashSecond.entries.length, count);

      // Bulk restore restores all 520 shells and their metadata entries cleanly.
      const restored = await mgr.restore(trashSecond.entries.map((entry) => entry.trashId));
      assert.equal(restored.results.filter((r) => r.ok).length, count);
      assert.equal((await mgr.listTrash()).entries.length, 0);
      assert.equal((await mgr.list(ListInputSchema.parse({ includeShells: true }))).stats.shells, count);
      const metaAfterRestore = JSON.parse(await readFile(metaPath, "utf8")) as { conversations: Record<string, unknown> };
      assert.equal(Object.keys(metaAfterRestore.conversations).length, count + 1);
      assert.ok(metaAfterRestore.conversations["keep-sentinel"]);
      const lastAfterRestore = JSON.parse(await readFile(lastPath, "utf8")) as Record<string, string>;
      assert.deepEqual(lastAfterRestore, { "/work/keep": "keep-sentinel", "/work/shell": "shell-0000" });

      // Re-delete all 520 and verify concurrent empty-trash purge.
      const preview2 = await mgr.previewDelete(matching.keys);
      assert.equal(preview2.deletable, count);
      const deleted2 = await mgr.deleteSessions(preview2.items.map((item) => ({ key: item.key, fingerprint: item.fingerprint })));
      assert.equal(deleted2.results.filter((r) => r.ok).length, count);
      const purged = await mgr.purge([], true);
      assert.equal(purged.results.filter((r) => r.ok).length, count);
      assert.equal((await mgr.listTrash()).entries.length, 0);
    } finally {
      await host.cleanup();
    }
  });
});

describe("Parent-child swarm and subagent session hierarchy", () => {
  it("groups Antigravity swarm workers under their parent, extracts roles/messages/previews, supports child search, and promotes orphans", async () => {
    const host = await makeHost("agy-swarm-hierarchy");
    try {
      const parentId = await writeFullAntigravitySession(host, {
        cwd: "/work/swarm-app",
        title: "Build dashboard feature",
        prompt: "Coordinate workers to build the dashboard",
        reply: "All workers finished.",
      });
      const workerDbId = randomUUID();
      const workerSysId = randomUUID();
      const runningWorkerId = randomUUID();

      // Worker 1: linked via conversation_summaries.db with empty title/preview, SYSTEM_MESSAGE brief, and post_message reply
      await writeFileDeep(join(host.antigravity, "conversations", `${workerDbId}.db`), "worker-1-db-bytes");
      await writeFileDeep(
        join(host.antigravity, "brain", workerDbId, ".system_generated", "logs", "transcript.jsonl"),
        [
          {
            step_index: 0,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-11-30T18:38:17.000Z",
            content:
              `The following is a <SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T18:38:17Z sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #2 for @backend-dev):\n\nImplement the billing migration endpoint.\n</SYSTEM_MESSAGE>`,
          },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-30T18:40:00.000Z",
            model: "gemini-4-neon-xhigh",
            tool_calls: [{ name: "post_message", args: { text: JSON.stringify("@verifier [done] Billing migration implemented.") } }],
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      // Worker 2: linked purely via SYSTEM_MESSAGE sender fallback (no SQLite row), tool-only PLANNER_RESPONSE
      await writeFileDeep(join(host.antigravity, "conversations", `${workerSysId}.db`), "worker-2-db-bytes");
      await writeFileDeep(
        join(host.antigravity, "brain", workerSysId, ".system_generated", "logs", "transcript.jsonl"),
        [
          {
            step_index: 0,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-11-30T18:39:00.000Z",
            content:
              `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T18:39:00Z sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=Delegated task: Generate SVG brand assets for dashboard.\n</SYSTEM_MESSAGE>`,
          },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-30T18:41:00.000Z",
            model: "gemini-4-neon-xhigh",
            tool_calls: [{ name: "write_file", args: { Path: "/work/swarm-app/icon.svg" } }],
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      // Worker 3: newly spawned running swarm worker (step_count=0 in DB, no transcript yet) must NOT become isShell
      await writeFileDeep(join(host.antigravity, "conversations", `${runningWorkerId}.db`), "worker-3-db-bytes");

      const summariesPath = join(host.antigravity, "conversation_summaries.db");
      const db = new DatabaseSync(summariesPath);
      try {
        db.exec(`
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
          CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
        `);
        const ins = db.prepare(
          `INSERT INTO conversation_summaries
            (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, group_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        ins.run(parentId, "Build dashboard feature", "Build dashboard feature", 12, "2026-11-30 18:42:00+00:00", '["file:///work/swarm-app"]', "CASCADE_RUN_STATUS_IDLE", "default-cli-project", "", "", 0, 0, "");
        ins.run(workerDbId, "", "", 45, "2026-11-30 18:40:00+00:00", '["file:///work/swarm-app"]', "CASCADE_RUN_STATUS_IDLE", "default-cli-project", "backend-dev", parentId, 1, 0, "swarm-alpha");
        ins.run(runningWorkerId, "", "", 0, "0001-01-01 00:00:00+00:00", '["file:///work/swarm-app"]', "CASCADE_RUN_STATUS_RUNNING", "default-cli-project", "verifier", parentId, 1, 1, "swarm-alpha");
      } finally {
        db.close();
      }

      const m = manager(host);
      const listed = ListOutputSchema.parse(await m.list(query({ provider: "antigravity" })));
      assert.equal(listed.total, 1, "swarm workers are grouped under their parent instead of flooding top-level list");
      assert.equal(listed.stats.shells, 0, "running swarm worker with 0 steps is not misclassified as an unstarted shell");
      assert.equal(listed.stats.subSessions, 3);
      const parent = listed.items[0];
      assert.equal(parent.sessionId, parentId);
      assert.equal(parent.childCount, 3);

      const children = listed.childrenByParent[parent.key] ?? [];
      assert.equal(children.length, 3);
      const backend = children.find((c) => c.sessionId === workerDbId);
      const assetWorker = children.find((c) => c.sessionId === workerSysId);
      const runningWorker = children.find((c) => c.sessionId === runningWorkerId);
      assert.ok(backend && assetWorker && runningWorker);
      assert.equal(backend.parentKey, parent.key);
      assert.equal(backend.relation, "swarm");
      assert.equal(backend.agentRole, "backend-dev");
      assert.equal(backend.swarmId, "swarm-alpha");
      assert.equal(backend.health, "ok", "swarm worker with SYSTEM_MESSAGE + post_message is not empty");
      assert.equal(backend.userMessages, 1);
      assert.equal(backend.assistantMessages, 1);
      assert.match(backend.title, /billing migration endpoint/i);

      assert.equal(assetWorker.parentKey, parent.key);
      assert.equal(assetWorker.relation, "subagent");
      assert.equal(assetWorker.health, "ok");
      assert.equal(assetWorker.userMessages, 1);
      assert.equal(assetWorker.assistantMessages, 1);

      assert.equal(runningWorker.isShell, false);
      assert.equal(runningWorker.agentRole, "verifier");
      assert.equal(runningWorker.title, "verifier", "worker without transcript falls back to its role instead of untitled");

      // Inspect child & parent detail views
      const childDetail = DetailOutputSchema.parse(await m.detail(backend.key));
      assert.equal(childDetail.parent?.key, parent.key);
      assert.equal(childDetail.preview.length, 2);
      assert.match(childDetail.preview[0].text, /billing migration/i);
      assert.match(childDetail.preview[1].text, /Billing migration implemented/i);
      const parentDetail = DetailOutputSchema.parse(await m.detail(parent.key));
      assert.equal(parentDetail.children.length, 3);

      // Search matching a worker role or prompt surfaces the parent and marks matchedChildKeys
      const searchHit = await m.list(query({ provider: "antigravity", search: "backend-dev migration" }));
      assert.equal(searchHit.total, 1);
      assert.equal(searchHit.items[0].key, parent.key);
      assert.deepEqual(searchHit.matchedChildKeys, [backend.key]);

      // Issue #6 regression: previewing a missing Antigravity key keeps provider: "antigravity" (never falls back to "claude")
      const missingKey = sessionKey(host.antigravityRoot.id, "conversations", "nonexistent-id", "antigravity");
      const missingPreview = await m.previewDelete([missingKey]);
      assert.equal(missingPreview.items[0].provider, "antigravity");
      assert.equal(missingPreview.items[0].blocked, "not_found");

      // Deleting the parent promotes surviving standalone workers to visible top-level orphans
      const delPreview = await m.previewDelete([parent.key]);
      assert.equal(delPreview.deletable, 1);
      const delRes = await m.deleteSessions([{ key: parent.key, fingerprint: delPreview.items[0].fingerprint }]);
      assert.equal(delRes.results[0].ok, true);
      const afterDelete = await m.list(query({ provider: "antigravity" }));
      assert.equal(afterDelete.total, 3, "orphaned workers remain visible and are never silently lost");
      assert.ok(afterDelete.items.every((item) => item.parentKey === null && item.parentSessionId === parentId));
    } finally {
      await host.cleanup();
    }
  });

  it("exposes Claude Code subagents and legacy agents as inspectable embedded children without double-counting", async () => {
    const host = await makeHost("claude-subagent-hierarchy");
    try {
      const parentId = await writeFullSession(host, PROJECT, randomUUID(), "Implement search engine");
      const subDir = join(host.claude, "projects", PROJECT, parentId, "subagents");
      await writeFileDeep(
        join(subDir, "agent-a1.jsonl"),
        [
          user(parentId, "Audit indexing pipeline", { isSidechain: true, agentId: "a1", slug: "quiet-owl" }),
          assistant(parentId, "Indexed 4 modules cleanly.", {
            isSidechain: true,
            agentId: "a1",
            requestId: "req-sub-1",
            message: {
              id: "msg-sub-1",
              role: "assistant",
              model: "claude-fable-5-2",
              content: [{ type: "text", text: "Indexed 4 modules cleanly." }],
              usage: { input_tokens: 120, cache_read_input_tokens: 80, output_tokens: 40 },
            },
          }),
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      await writeFileDeep(
        join(subDir, "agent-a1.meta.json"),
        JSON.stringify({ agentType: "Explore", description: "Audit indexing pipeline", pickedEffortModel: "claude-fable-5-2", spawnDepth: 1 }),
      );
      await writeFileDeep(
        join(host.claude, "projects", PROJECT, "agent-legacy99.jsonl"),
        `${JSON.stringify(user(parentId, "Check legacy config", { isSidechain: true }))}\n`,
      );

      const m = manager(host);
      const listed = ListOutputSchema.parse(await m.list(query({ provider: "claude" })));
      assert.equal(listed.total, 1);
      const parent = listed.items[0];
      assert.equal(parent.childCount, 2);
      assert.equal(listed.stats.bytes, parent.bytes, "embedded Claude subagent bytes are not double-counted in host stats");

      const children = listed.childrenByParent[parent.key] ?? [];
      assert.equal(children.length, 2);
      const modern = children.find((c) => c.sessionId === "agent-a1");
      const legacy = children.find((c) => c.sessionId === "agent-legacy99");
      assert.ok(modern && legacy);
      assert.equal(modern.embedded, true);
      assert.equal(modern.relation, "subagent");
      assert.equal(modern.agentRole, "Explore");
      assert.equal(modern.title, "Audit indexing pipeline");
      assert.equal(modern.userMessages, 1);
      assert.equal(modern.assistantMessages, 1);
      assert.equal(legacy.embedded, true);
      assert.equal(legacy.parentKey, parent.key);

      // Detail pane for embedded subagent exposes preview, parent link, telemetry, and managed_by_parent guard
      const subDetail = DetailOutputSchema.parse(await m.detail(modern.key));
      assert.equal(subDetail.parent?.key, parent.key);
      assert.equal(subDetail.blocked, "managed_by_parent");
      assert.equal(subDetail.preview.length, 2);
      assert.equal(subDetail.telemetry?.context.usedTokens, 200);

      // Usage query counts subagent request exactly once (via parent, not duplicated by embedded child)
      const usage = await m.queryUsage(UsageQueryInputSchema.parse({ range: "all" }));
      assert.equal(usage.requests.filter((r) => r.isSubagent).length, 1);

      // Embedded subagent refuses independent deletion, and disappears when its parent is deleted
      const blockedPreview = await m.previewDelete([modern.key]);
      assert.equal(blockedPreview.items[0].blocked, "managed_by_parent");
      const parentPreview = await m.previewDelete([parent.key]);
      assert.equal(parentPreview.deletable, 1);
      const deleted = await m.deleteSessions([{ key: parent.key, fingerprint: parentPreview.items[0].fingerprint }]);
      assert.equal(deleted.results[0].ok, true);
      assert.equal((await m.list(query({ provider: "claude" }))).total, 0);
    } finally {
      await host.cleanup();
    }
  });

  it("groups Codex spawned subagent threads and forks under their parent and safely handles cycles and orphans", async () => {
    const host = await makeHost("codex-subagent-hierarchy");
    try {
      const parent = await writeFullCodexSession(host, {
        cwd: "/work/codex-repo",
        title: "Refactor auth service",
        dateDir: "sessions/2026/11/24",
      });

      const subId = randomUUID();
      const subPath = join(host.codex, "sessions/2026/11/25", `rollout-2026-11-25T08-00-00-${subId}.jsonl`);
      await writeFileDeep(
        subPath,
        [
          {
            timestamp: "2026-11-25T08:00:00.000Z",
            type: "session_meta",
            payload: {
              id: subId,
              cwd: "/work/codex-repo",
              cli_version: "0.172.0",
              source: {
                subagent: {
                  thread_spawn: {
                    parent_thread_id: parent.sessionId,
                    depth: 1,
                    agent_path: "/root/astra_audit",
                    agent_nickname: "Feynman",
                    agent_role: "reviewer",
                  },
                },
              },
            },
          },
          { timestamp: "2026-11-25T08:00:05.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Review auth token signing" }] } },
          { timestamp: "2026-11-25T08:00:10.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Signature verification looks sound." }] } },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      const forkId = randomUUID();
      const forkPath = join(host.codex, "sessions/2026/11/25", `rollout-2026-11-25T09-00-00-${forkId}.jsonl`);
      await writeFileDeep(
        forkPath,
        [
          {
            timestamp: "2026-11-25T09:00:00.000Z",
            type: "session_meta",
            payload: { id: forkId, cwd: "/work/codex-repo", forked_from_id: parent.sessionId },
          },
          { timestamp: "2026-11-25T09:00:05.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Try alternative OAuth flow" }] } },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      // Orphan subagent whose parent does not exist on disk
      const orphanId = randomUUID();
      const missingParentId = randomUUID();
      await writeFileDeep(
        join(host.codex, "sessions/2026/11/25", `rollout-2026-11-25T10-00-00-${orphanId}.jsonl`),
        [
          {
            timestamp: "2026-11-25T10:00:00.000Z",
            type: "session_meta",
            payload: {
              id: orphanId,
              cwd: "/work/codex-repo",
              source: { subagent: { thread_spawn: { parent_thread_id: missingParentId, depth: 1, agent_nickname: "Curie" } } },
            },
          },
          { timestamp: "2026-11-25T10:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Orphan audit" }] } },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      // Synthetic cyclic pair A <-> B must never loop or disappear
      const cycA = randomUUID();
      const cycB = randomUUID();
      await writeFileDeep(
        join(host.codex, "sessions/2026/11/25", `rollout-2026-11-25T11-00-00-${cycA}.jsonl`),
        `${JSON.stringify({ timestamp: "2026-11-25T11:00:00.000Z", type: "session_meta", payload: { id: cycA, cwd: "/work/codex-repo", forked_from_id: cycB } })}\n`,
      );
      await writeFileDeep(
        join(host.codex, "sessions/2026/11/25", `rollout-2026-11-25T11-01-00-${cycB}.jsonl`),
        `${JSON.stringify({ timestamp: "2026-11-25T11:01:00.000Z", type: "session_meta", payload: { id: cycB, cwd: "/work/codex-repo", forked_from_id: cycA } })}\n`,
      );

      // Edge-linked Codex subagent via state_5.sqlite thread_spawn_edges (rollout has plain source)
      const edgeChildId = randomUUID();
      await writeFileDeep(
        join(host.codex, "sessions/2026/11/25", `rollout-2026-11-25T11-02-00-${edgeChildId}.jsonl`),
        [
          { timestamp: "2026-11-25T11:02:00.000Z", type: "session_meta", payload: { id: edgeChildId, cwd: "/work/codex-repo", source: "cli" } },
          { timestamp: "2026-11-25T11:02:05.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run static SQLite edge check" }] } },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      const stateDb = new DatabaseSync(join(host.codex, "state_5.sqlite"));
      try {
        stateDb.exec(`
          CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL DEFAULT '',
            name TEXT,
            cwd TEXT NOT NULL DEFAULT '',
            git_branch TEXT NOT NULL DEFAULT '',
            cli_version TEXT NOT NULL DEFAULT '',
            model TEXT NOT NULL DEFAULT '',
            first_user_message TEXT NOT NULL DEFAULT '',
            model_provider TEXT NOT NULL DEFAULT '',
            source TEXT NOT NULL DEFAULT 'cli',
            agent_nickname TEXT,
            agent_role TEXT,
            agent_path TEXT,
            attached_thread_parent_id TEXT
          );
          CREATE TABLE thread_spawn_edges (
            parent_thread_id TEXT NOT NULL,
            child_thread_id TEXT NOT NULL PRIMARY KEY,
            status TEXT NOT NULL DEFAULT 'open'
          );
        `);
        stateDb.prepare("INSERT INTO threads (id, title, cwd, agent_nickname) VALUES (?, ?, ?, ?)").run(edgeChildId, "Edge worker", "/work/codex-repo", "Noether");
        stateDb.prepare("INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id, status) VALUES (?, ?, ?)").run(parent.sessionId, edgeChildId, "open");
      } finally {
        stateDb.close();
      }

      const m = manager(host);
      const listed = ListOutputSchema.parse(await m.list(query({ provider: "codex" })));
      // Top-level: parent + orphan + cycA + cycB = 4 (subId, forkId, edgeChildId grouped under parent)
      assert.equal(listed.total, 4);
      const parentSummary = listed.items.find((i) => i.sessionId === parent.sessionId);
      const orphanSummary = listed.items.find((i) => i.sessionId === orphanId);
      const cycASummary = listed.items.find((i) => i.sessionId === cycA);
      const cycBSummary = listed.items.find((i) => i.sessionId === cycB);
      assert.ok(parentSummary && orphanSummary && cycASummary && cycBSummary);
      assert.equal(parentSummary.childCount, 3);
      assert.equal(orphanSummary.parentKey, null);
      assert.equal(orphanSummary.parentSessionId, missingParentId);
      assert.equal(orphanSummary.relation, "subagent");
      assert.equal(cycASummary.parentKey, null);
      assert.equal(cycBSummary.parentKey, null);

      const children = listed.childrenByParent[parentSummary.key] ?? [];
      assert.equal(children.length, 3);
      const sub = children.find((c) => c.sessionId === subId);
      const fork = children.find((c) => c.sessionId === forkId);
      const edgeChild = children.find((c) => c.sessionId === edgeChildId);
      assert.ok(sub && fork && edgeChild);
      assert.equal(sub.relation, "subagent");
      assert.equal(sub.agentRole, "Feynman (reviewer)");
      assert.equal(fork.relation, "fork");
      assert.equal(edgeChild.relation, "subagent");
      assert.equal(edgeChild.agentRole, "Noether");

      // Search by Codex subagent nickname surfaces its parent
      const hit = await m.list(query({ provider: "codex", search: "Feynman" }));
      assert.equal(hit.total, 1);
      assert.equal(hit.items[0].key, parentSummary.key);
      assert.deepEqual(hit.matchedChildKeys, [sub.key]);

      // Issue #6 regression: previewing a missing Codex key preserves provider: "codex"
      const missingCodexKey = sessionKey(host.codexRoot.id, "sessions/2026/11/25", "missing-codex", "codex");
      const missingPreview = await m.previewDelete([missingCodexKey]);
      assert.equal(missingPreview.items[0].provider, "codex");
      assert.equal(missingPreview.items[0].blocked, "not_found");
    } finally {
      await host.cleanup();
    }
  });

  it("handles Antigravity transcript_full fallback, subagents metadata, coordinator reply messages, and transcript-only byte counting", async () => {
    const host = await makeHost("agy-round1-hardening");
    try {
      const coordId = randomUUID();
      const subId = randomUUID();
      const txOnlyId = randomUUID();

      // Coordinator receives a later SYSTEM_MESSAGE reply from its child (subId) — must NOT create a cycle or lose parentage!
      await writeFileDeep(join(host.antigravity, "conversations", `${coordId}.db`), "coord-db");
      await writeFileDeep(
        join(host.antigravity, "brain", coordId, ".system_generated", "logs", "transcript.jsonl"),
        [
          { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-30T18:00:00.000Z", content: "<USER_REQUEST>Build icons</USER_REQUEST>" },
          { step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-11-30T18:02:00.000Z", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T18:02:00Z sender=${subId} priority=MESSAGE_PRIORITY_HIGH content=Final icon image\n</SYSTEM_MESSAGE>` },
          { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T18:03:00.000Z", model: "gemini-4-neon", content: "All icons generated." },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      // Child 1: NO transcript.jsonl — only transcript_full.jsonl, linked via subagents metadata in conversation_metadata.json, with NO own cwd
      const fullTxContent =
        [
          { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-11-30T18:00:30.000Z", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T18:00:30Z sender=${coordId} priority=MESSAGE_PRIORITY_HIGH content=Draw crisp vector icon\n</SYSTEM_MESSAGE>` },
          { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T18:01:30.000Z", model: "gemini-4-neon", input_tokens: 100, output_tokens: 50, content: "Vector icon ready." },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n";
      await writeFileDeep(join(host.antigravity, "conversations", `${subId}.db`), "sub-db");
      await writeFileDeep(join(host.antigravity, "brain", subId, ".system_generated", "logs", "transcript_full.jsonl"), fullTxContent);

      // Child 2: transcript-only (no .db file!) — must NOT double-count transcript bytes inside brainDir
      const txOnlyContent =
        [
          { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-11-30T18:01:00.000Z", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T18:01:00Z sender=${coordId} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #1 for @icon-qa):\n\nInspect rendered icon margins.\n</SYSTEM_MESSAGE>` },
          { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T18:01:40.000Z", model: "gemini-4-neon", input_tokens: 40, output_tokens: 20, content: "Margins verified." },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n";
      await writeFileDeep(join(host.antigravity, "brain", txOnlyId, ".system_generated", "logs", "transcript.jsonl"), txOnlyContent);

      await writeFileDeep(
        join(host.antigravity, "cache", "conversation_metadata.json"),
        JSON.stringify({
          conversations: {
            [coordId]: {
              summary: { ID: coordId, Title: "Icon Studio", NumSteps: 3, WorkspaceURIs: ["file:///work/icon-studio"] },
              subagents: [{ id: subId, agent_name: "icon-artist" }],
            },
          },
        }),
      );

      const m = manager(host);
      const listed = ListOutputSchema.parse(await m.list(query({ provider: "antigravity" })));
      assert.equal(listed.total, 1, "coordinator reply from child never breaks parent-child link");
      const parent = listed.items[0];
      assert.equal(parent.sessionId, coordId);
      assert.equal(parent.childCount, 2);

      const children = listed.childrenByParent[parent.key] ?? [];
      const artist = children.find((c) => c.sessionId === subId);
      const qa = children.find((c) => c.sessionId === txOnlyId);
      assert.ok(artist && qa);
      assert.equal(artist.agentRole, "icon-artist");
      assert.equal(artist.userMessages, 1);
      assert.equal(artist.assistantMessages, 1);
      assert.equal(qa.cwd, "/work/icon-studio", "child inherits ancestor cwd before indexing");
      assert.equal(qa.bytes, Buffer.byteLength(txOnlyContent, "utf8"), "transcript-only worker bytes are counted once");

      // Inherited cwd/project path is searchable and reflected in Usage rows
      const byInheritedProject = await m.list(query({ provider: "antigravity", search: "icon-studio margins" }));
      assert.equal(byInheritedProject.total, 1);
      assert.deepEqual(byInheritedProject.matchedChildKeys, [qa.key]);
      const usage = await m.queryUsage(UsageQueryInputSchema.parse({ range: "all" }));
      const artistUsage = usage.requests.filter((r) => r.sessionKey === artist.key);
      assert.equal(artistUsage.length, 1, "transcript_full fallback feeds usage exactly once");
      assert.equal(artistUsage[0].projectPath, "/work/icon-studio");
      const qaUsage = usage.requests.filter((r) => r.sessionKey === qa.key);
      assert.equal(qaUsage.length, 1);
      assert.equal(qaUsage[0].projectPath, "/work/icon-studio", "usage rows receive inherited ancestor projectPath");

      // Bulk selection returns ONLY the directly matching worker key, NEVER the unmatched context parent
      const childOnlyKeys = await m.listMatchingKeys(query({ provider: "antigravity", search: "icon-qa" }));
      assert.deepEqual(childOnlyKeys.keys, [qa.key]);
      assert.equal(childOnlyKeys.total, 1);
    } finally {
      await host.cleanup();
    }
  });

  it("enforces symlink containment, discovers modern Claude orphans, aggregates nested subagent telemetry, and filters strictly per-session", async () => {
    const host = await makeHost("claude-round1-hardening");
    try {
      const parentId = await writeFullSession(host, PROJECT, randomUUID(), "Parent API server");
      // Nested subagent under subagents/deep/ must be aggregated into parent telemetry
      await writeFileDeep(
        join(host.claude, "projects", PROJECT, parentId, "subagents", "deep", "agent-nested1.jsonl"),
        [
          user(parentId, "Deep audit query", { isSidechain: true, agentId: "nested1" }),
          assistant(parentId, "Deep audit complete", {
            isSidechain: true,
            agentId: "nested1",
            requestId: "req-deep-1",
            message: {
              id: "msg-deep-1",
              role: "assistant",
              model: "claude-fable-5-2",
              content: [{ type: "text", text: "Deep audit complete" }],
              usage: { input_tokens: 50, output_tokens: 25 },
            },
          }),
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      // Symlinked subagents directory outside managed root must NEVER be read
      const outside = join(host.base, "escaped-subagents");
      await writeFileDeep(join(outside, "agent-evil.jsonl"), `${JSON.stringify(user("escaped", "SECRET OUTSIDE", { isSidechain: true }))}\n`);
      const symlinkParentId = randomUUID();
      await writeTranscript(host, PROJECT, symlinkParentId, [user(symlinkParentId, "Safe parent"), assistant(symlinkParentId, "OK")]);
      await mkdir(join(host.claude, "projects", PROJECT, symlinkParentId), { recursive: true });
      await symlink(outside, join(host.claude, "projects", PROJECT, symlinkParentId, "subagents"));

      // Modern orphan Claude subagent (parent .jsonl missing, <orphanParent>/subagents/agent-orphan1.jsonl present)
      const missingParentId = randomUUID();
      await writeFileDeep(
        join(host.claude, "projects", PROJECT, missingParentId, "subagents", "agent-orphan1.jsonl"),
        [
          user(missingParentId, "Surviving orphan task", { isSidechain: true, agentId: "orphan1", cwd: "/work/app" }),
          assistant(missingParentId, "Orphan result", { isSidechain: true, agentId: "orphan1" }),
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      await writeFileDeep(
        join(host.claude, "projects", PROJECT, missingParentId, "subagents", "agent-orphan1.meta.json"),
        JSON.stringify({ agentType: "general-purpose", description: "Surviving modern orphan" }),
      );

      // Strict per-session filtering: worker A is damaged, worker B has "unique-needle" — combined filter must NOT match tree
      const strictParentId = randomUUID();
      await writeTranscript(host, PROJECT, strictParentId, [user(strictParentId, "Strict coordinator"), assistant(strictParentId, "Done")]);
      await writeFileDeep(
        join(host.claude, "projects", PROJECT, strictParentId, "subagents", "agent-damaged.jsonl"),
        `${JSON.stringify(user(strictParentId, "Worker A", { isSidechain: true }))}\n{corrupt-json\n`,
      );
      await writeFileDeep(
        join(host.claude, "projects", PROJECT, strictParentId, "subagents", "agent-needle.jsonl"),
        `${JSON.stringify(user(strictParentId, "Worker B unique-needle", { isSidechain: true }))}\n`,
      );

      const m = manager(host);
      const listed = ListOutputSchema.parse(await m.list(query({ provider: "claude" })));
      const symlinkParent = listed.items.find((i) => i.sessionId === symlinkParentId);
      assert.ok(symlinkParent);
      assert.equal(symlinkParent.childCount, 0, "symlinked subagents dir is refused");
      assert.equal((await m.list(query({ search: "SECRET OUTSIDE" }))).total, 0);

      // Modern orphan is visible at top level, inspectable, and independently deletable (embedded: false)
      const orphanItem = listed.items.find((i) => i.sessionId === "agent-orphan1");
      assert.ok(orphanItem);
      assert.equal(orphanItem.parentKey, null);
      assert.equal(orphanItem.parentSessionId, missingParentId);
      assert.equal(orphanItem.embedded, false);
      assert.equal(orphanItem.title, "Surviving modern orphan");
      const orphanDetail = DetailOutputSchema.parse(await m.detail(orphanItem.key));
      assert.equal(orphanDetail.preview.length, 2);
      assert.equal((await m.previewDelete([orphanItem.key])).deletable, 1);

      // Nested subagent telemetry aggregated under parent (and not duplicated)
      const usage = await m.queryUsage(UsageQueryInputSchema.parse({ range: "all" }));
      assert.equal(usage.requests.filter((r) => r.isSubagent).length, 1);

      // Combined health="damaged" + search="unique-needle" must NOT match across two different children
      const splitFilter = await m.list(query({ provider: "claude", health: "damaged", search: "unique-needle" }));
      assert.equal(splitFilter.total, 0);

      // Searching ONLY an embedded Claude subagent surfaces its parent (directMatch: false) and returns 0 actionable bulk-delete keys
      const embeddedSearch = await m.list(query({ provider: "claude", search: "unique-needle" }));
      assert.equal(embeddedSearch.total, 1);
      assert.equal(embeddedSearch.items[0].directMatch, false);
      assert.equal(embeddedSearch.actionableTotal, 0);
      const embeddedBulk = await m.listMatchingKeys(query({ provider: "claude", search: "unique-needle" }));
      assert.deepEqual(embeddedBulk.keys, []);
      assert.equal(embeddedBulk.total, 0);
    } finally {
      await host.cleanup();
    }
  });

  it("handles Antigravity transcript_full recovery, shell ancestor retention, truncated coordinators, multi-match bulk selection, and orphan cwd reset", async () => {
    const host = await makeHost("agy-round2-hardening");
    try {
      const coordId = randomUUID();
      const toolOnlyId = randomUUID();
      const replyOnlyId = randomUUID();
      const shellCoordId = randomUUID();
      const workerUnderShellId = randomUUID();
      const truncCoordId = randomUUID();
      const truncWorkerId = randomUUID();
      const step0CoordId = randomUUID();
      const step0WorkerId = randomUUID();

      // Main coordinator with cwd that children inherit
      await writeFileDeep(join(host.antigravity, "conversations", `${coordId}.db`), "coord-db");
      await writeFileDeep(
        join(host.antigravity, "brain", coordId, ".system_generated", "logs", "transcript.jsonl"),
        [
          { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-30T19:00:00.000Z", content: "<USER_REQUEST>Alpha migration plan</USER_REQUEST>" },
          { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T19:01:00.000Z", model: "gemini-4-neon", content: "Coordinating migration." },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      // #1a: Compact transcript.jsonl has ONLY a GENERIC tool record (0 messages, 0 bad lines); transcript_full.jsonl has assignment + reply
      await writeFileDeep(join(host.antigravity, "conversations", `${toolOnlyId}.db`), "tool-db");
      await writeFileDeep(
        join(host.antigravity, "brain", toolOnlyId, ".system_generated", "logs", "transcript.jsonl"),
        `${JSON.stringify({ step_index: 2, source: "TOOL", type: "GENERIC", status: "DONE", created_at: "2026-11-30T19:02:00.000Z", content: "tool output" })}\n`,
      );
      await writeFileDeep(
        join(host.antigravity, "brain", toolOnlyId, ".system_generated", "logs", "transcript_full.jsonl"),
        [
          {
            step_index: 0,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-11-30T19:01:10.000Z",
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T19:01:10Z sender=${coordId} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #1 for @tool-dev):\n\nAlpha migration endpoint.\n</SYSTEM_MESSAGE>`,
          },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-30T19:02:10.000Z",
            model: "gemini-4-neon",
            input_tokens: 75,
            output_tokens: 25,
            content: "Endpoint done.",
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      // #1b: Compact transcript.jsonl has ONLY a reply (missing assignment); transcript_full.jsonl has assignment + reply
      await writeFileDeep(join(host.antigravity, "conversations", `${replyOnlyId}.db`), "reply-db");
      await writeFileDeep(
        join(host.antigravity, "brain", replyOnlyId, ".system_generated", "logs", "transcript.jsonl"),
        `${JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T19:03:00.000Z", model: "gemini-4-neon", input_tokens: 60, output_tokens: 20, content: "Schema audited." })}\n`,
      );
      await writeFileDeep(
        join(host.antigravity, "brain", replyOnlyId, ".system_generated", "logs", "transcript_full.jsonl"),
        [
          {
            step_index: 0,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-11-30T19:02:30.000Z",
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T19:02:30Z sender=${coordId} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #2 for @reply-dev):\n\nAudit schema changes.\n</SYSTEM_MESSAGE>`,
          },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-30T19:03:00.000Z",
            model: "gemini-4-neon",
            input_tokens: 60,
            output_tokens: 20,
            content: "Schema audited.",
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      // #2: Shell root (only .db, 0 steps, no transcript) hosting an active non-shell worker
      await writeFileDeep(join(host.antigravity, "conversations", `${shellCoordId}.db`), "shell-root-db");
      await writeFileDeep(join(host.antigravity, "conversations", `${workerUnderShellId}.db`), "active-worker-db");
      await writeFileDeep(
        join(host.antigravity, "brain", workerUnderShellId, ".system_generated", "logs", "transcript.jsonl"),
        [
          {
            step_index: 0,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-11-30T19:04:00.000Z",
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T19:04:00Z sender=${shellCoordId} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #3 for @shell-worker):\n\nRun background sync.\n</SYSTEM_MESSAGE>`,
          },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-30T19:04:30.000Z",
            model: "gemini-4-neon",
            content: "Background sync finished.",
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      // #8a: Truncated coordinator log (missing step_index, starts with ordinary worker reply) must NOT invert parentage
      await writeFileDeep(join(host.antigravity, "conversations", `${truncCoordId}.db`), "trunc-coord-db");
      await writeFileDeep(
        join(host.antigravity, "brain", truncCoordId, ".system_generated", "logs", "transcript.jsonl"),
        [
          {
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-11-30T19:05:00.000Z",
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T19:05:00Z sender=${truncWorkerId} priority=MESSAGE_PRIORITY_HIGH content=Final icon image\n</SYSTEM_MESSAGE>`,
          },
          { source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T19:05:10.000Z", model: "gemini-4-neon", content: "Received icon." },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      await writeFileDeep(join(host.antigravity, "conversations", `${truncWorkerId}.db`), "trunc-worker-db");
      await writeFileDeep(
        join(host.antigravity, "brain", truncWorkerId, ".system_generated", "logs", "transcript.jsonl"),
        [
          {
            step_index: 0,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-11-30T19:04:50.000Z",
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T19:04:50Z sender=${truncCoordId} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #4 for @icon-maker):\n\nRender icon.\n</SYSTEM_MESSAGE>`,
          },
          { source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T19:05:00.000Z", model: "gemini-4-neon", content: "Final icon image" },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      // #8b: Even a synthetic step_index: 0 reply in a title-less coordinator log is rejected when explicit metadata identifies sender as a child
      await writeFileDeep(join(host.antigravity, "conversations", `${step0CoordId}.db`), "step0-coord-db");
      await writeFileDeep(
        join(host.antigravity, "brain", step0CoordId, ".system_generated", "logs", "transcript.jsonl"),
        [
          {
            step_index: 0,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-11-30T19:06:00.000Z",
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T19:06:00Z sender=${step0WorkerId} priority=MESSAGE_PRIORITY_HIGH content=Build finished cleanly\n</SYSTEM_MESSAGE>`,
          },
          { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T19:06:10.000Z", model: "gemini-4-neon", content: "Great." },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      await writeFileDeep(join(host.antigravity, "conversations", `${step0WorkerId}.db`), "step0-worker-db");
      await writeFileDeep(
        join(host.antigravity, "brain", step0WorkerId, ".system_generated", "logs", "transcript.jsonl"),
        `${JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T19:05:55.000Z", model: "gemini-4-neon", content: "Build finished cleanly" })}\n`,
      );

      await writeFileDeep(
        join(host.antigravity, "cache", "conversation_metadata.json"),
        JSON.stringify({
          conversations: {
            [coordId]: {
              summary: { ID: coordId, Title: "Alpha migration plan", NumSteps: 2, WorkspaceURIs: ["file:///work/ephemeral-parent"] },
            },
            [step0CoordId]: {
              summary: { ID: step0CoordId, NumSteps: 2 },
              subagents: [{ id: step0WorkerId, agent_name: "builder" }],
            },
          },
        }),
      );

      const m = manager(host);
      const listed = ListOutputSchema.parse(await m.list(query({ provider: "antigravity", includeShells: false })));
      // 4 top-level trees: coordId, shellCoordId (context for active worker), truncCoordId, step0CoordId
      assert.equal(listed.total, 4);

      const coord = listed.items.find((i) => i.sessionId === coordId);
      const shellCoord = listed.items.find((i) => i.sessionId === shellCoordId);
      const truncCoord = listed.items.find((i) => i.sessionId === truncCoordId);
      const step0Coord = listed.items.find((i) => i.sessionId === step0CoordId);
      assert.ok(coord && shellCoord && truncCoord && step0Coord);

      // #1a & #1b assertions
      const coordChildren = listed.childrenByParent[coord.key] ?? [];
      assert.equal(coordChildren.length, 2);
      const toolDev = coordChildren.find((c) => c.sessionId === toolOnlyId);
      const replyDev = coordChildren.find((c) => c.sessionId === replyOnlyId);
      assert.ok(toolDev && replyDev);
      assert.equal(toolDev.agentRole, "tool-dev");
      assert.equal(toolDev.userMessages, 1);
      assert.equal(toolDev.assistantMessages, 1);
      assert.equal(toolDev.cwd, "/work/ephemeral-parent");
      assert.equal(replyDev.agentRole, "reply-dev");
      assert.equal(replyDev.userMessages, 1);
      assert.equal(replyDev.assistantMessages, 1);
      assert.match(replyDev.firstPrompt, /Audit schema changes/);

      // Single authoritative telemetry stream per session (no duplicate requests from compact + full)
      const usage = await m.queryUsage(UsageQueryInputSchema.parse({ range: "all" }));
      assert.equal(usage.requests.filter((r) => r.sessionKey === toolDev.key).length, 1);
      assert.equal(usage.requests.filter((r) => r.sessionKey === replyDev.key).length, 1);

      // #2 assertions: shell ancestor retained as non-actionable context; non-shell worker surfaced & auto-expanded
      assert.equal(shellCoord.isShell, true);
      assert.equal(shellCoord.directMatch, false);
      assert.equal(shellCoord.childCount, 1);
      const shellChildren = listed.childrenByParent[shellCoord.key] ?? [];
      assert.equal(shellChildren.length, 1);
      assert.equal(shellChildren[0].sessionId, workerUnderShellId);
      assert.equal(shellChildren[0].directMatch, true);
      assert.ok(listed.matchedChildKeys.includes(shellChildren[0].key));

      const unfilteredKeys = await m.listMatchingKeys(query({ provider: "antigravity", includeShells: false }));
      assert.equal(unfilteredKeys.total, listed.actionableTotal);
      assert.ok(unfilteredKeys.keys.includes(shellChildren[0].key), "active worker under shell ancestor is actionable");
      assert.ok(!unfilteredKeys.keys.includes(shellCoord.key), "unmatched shell ancestor is never selected for bulk delete");

      // #8a & #8b assertions: truncated coordinators remain clean roots with their children intact
      assert.equal(truncCoord.parentKey, null);
      assert.equal(truncCoord.parentSessionId, null);
      assert.equal(truncCoord.childCount, 1);
      assert.equal((listed.childrenByParent[truncCoord.key] ?? [])[0]?.sessionId, truncWorkerId);
      assert.equal(step0Coord.parentKey, null);
      assert.equal(step0Coord.parentSessionId, null);
      assert.equal(step0Coord.relation, null);
      assert.equal(step0Coord.childCount, 1);
      assert.equal((listed.childrenByParent[step0Coord.key] ?? [])[0]?.sessionId, step0WorkerId);

      // #6 assertion: active filter matching BOTH parent and standalone worker includes BOTH in actionable keys & counts
      const dualSearch = ListOutputSchema.parse(await m.list(query({ provider: "antigravity", search: "alpha migration" })));
      assert.equal(dualSearch.total, 1);
      assert.equal(dualSearch.items[0].key, coord.key);
      assert.equal(dualSearch.items[0].directMatch, true);
      assert.equal(dualSearch.actionableTotal, 2);
      assert.deepEqual(dualSearch.matchedChildKeys, [toolDev.key]);
      const dualKeys = await m.listMatchingKeys(query({ provider: "antigravity", search: "alpha migration" }));
      assert.deepEqual(dualKeys.keys, [coord.key, toolDev.key]);
      assert.equal(dualKeys.total, 2);

      // #7 assertion: deleting coordinator promotes workers and resets inherited cwd instead of keeping stale parent cwd
      const delPreview = await m.previewDelete([coord.key]);
      assert.equal(delPreview.deletable, 1);
      const delRes = await m.deleteSessions([{ key: coord.key, fingerprint: delPreview.items[0].fingerprint }]);
      assert.equal(delRes.results[0].ok, true);
      const afterDelete = ListOutputSchema.parse(await m.list(query({ provider: "antigravity", includeShells: false })));
      const promotedToolDev = afterDelete.items.find((i) => i.sessionId === toolOnlyId);
      assert.ok(promotedToolDev);
      assert.equal(promotedToolDev.parentKey, null);
      assert.equal(promotedToolDev.cwd, "", "promoted orphan does not retain deleted parent cwd");
      assert.ok(promotedToolDev.projectKey.startsWith("dir:antigravity/"));
    } finally {
      await host.cleanup();
    }
  });

  it("keeps Claude error timelines immutable across refreshes, avoids nested subagent key collisions, and adapts to partial Codex SQLite schemas", async () => {
    const host = await makeHost("claude-codex-round2");
    try {
      // #4 & #5: Claude embedded subagent error timeline + colliding nested vs flat filenames
      const parentId = await writeFullSession(host, PROJECT, randomUUID(), "Parent with nested subagents");
      const subBase = join(host.claude, "projects", PROJECT, parentId, "subagents");
      await writeFileDeep(
        join(subBase, "agent-err1.jsonl"),
        [
          user(parentId, "Trigger rate limit", { isSidechain: true, agentId: "err1" }),
          assistant(parentId, "Rate limited", {
            isSidechain: true,
            agentId: "err1",
            requestId: "req-err-1",
            apiErrorStatus: 429,
            message: {
              id: "msg-err-1",
              role: "assistant",
              model: "<synthetic>",
              content: [{ type: "text", text: "Rate limited" }],
            },
          }),
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      await writeFileDeep(
        join(subBase, "deep", "agent-a.jsonl"),
        `${JSON.stringify(user(parentId, "Nested deep/agent-a task", { isSidechain: true }))}\n`,
      );
      await writeFileDeep(
        join(subBase, "deep_agent-a.jsonl"),
        `${JSON.stringify(user(parentId, "Flat deep_agent-a task", { isSidechain: true }))}\n`,
      );

      // #9a: Partial Codex SQLite schema with agent_path but NO attached_thread_parent_id or name
      const codexParent = await writeFullCodexSession(host, { cwd: "/work/codex-dyn", title: "Dynamic SQLite parent", dateDir: "sessions/2026/11/26" });
      const codexChildId = randomUUID();
      await writeFileDeep(
        join(host.codex, "sessions/2026/11/26", `rollout-2026-11-26T10-00-00-${codexChildId}.jsonl`),
        [
          { timestamp: "2026-11-26T10:00:00.000Z", type: "session_meta", payload: { id: codexChildId, cwd: "/work/codex-dyn", source: "cli" } },
          { timestamp: "2026-11-26T10:00:05.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Check agent path" }] } },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      const db = new DatabaseSync(join(host.codex, "state_5.sqlite"));
      try {
        db.exec(`
          CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, agent_path TEXT);
          CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL PRIMARY KEY);
        `);
        db.prepare("INSERT INTO threads (id, title, cwd, agent_path) VALUES (?, ?, ?, ?)").run(
          codexChildId,
          "Partial schema child",
          "/work/codex-dyn",
          "/root/alpha_worker",
        );
        db.prepare("INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id) VALUES (?, ?)").run(codexParent.sessionId, codexChildId);
      } finally {
        db.close();
      }

      const m = manager(host);
      const claudeList = ListOutputSchema.parse(await m.list(query({ provider: "claude" })));
      assert.equal(claudeList.total, 1);
      const parent = claudeList.items[0];
      assert.equal(parent.childCount, 4, "agent-a1 plus agent-err1, deep/agent-a.jsonl and deep_agent-a.jsonl do not collide");
      const claudeChildren = claudeList.childrenByParent[parent.key] ?? [];
      assert.equal(claudeChildren.length, 4);
      const errChild = claudeChildren.find((c) => c.sessionId === "agent-err1");
      const flatChild = claudeChildren.find((c) => c.firstPrompt.includes("Flat deep_agent-a"));
      const nestedChild = claudeChildren.find((c) => c.firstPrompt.includes("Nested deep/agent-a"));
      assert.ok(errChild && flatChild && nestedChild);
      assert.notEqual(flatChild.key, nestedChild.key);
      assert.notEqual(flatChild.sessionId, nestedChild.sessionId);

      // Repeated detail() calls must never inflate errorCount or duplicate timeline events on cached subagent telemetry
      const d1 = DetailOutputSchema.parse(await m.detail(errChild.key));
      const d2 = DetailOutputSchema.parse(await m.detail(errChild.key));
      const d3 = DetailOutputSchema.parse(await m.detail(errChild.key));
      assert.equal(d1.telemetry?.stats.errorCount, 1);
      assert.equal(d2.telemetry?.stats.errorCount, 1);
      assert.equal(d3.telemetry?.stats.errorCount, 1);
      assert.equal(d3.telemetry?.status.timeline.length, d1.telemetry?.status.timeline.length);

      // Codex partial schema preserves agent_path and links thread_spawn_edges
      const codexList = ListOutputSchema.parse(await m.list(query({ provider: "codex" })));
      assert.equal(codexList.total, 1);
      const codexChildren = codexList.childrenByParent[codexList.items[0].key] ?? [];
      assert.equal(codexChildren.length, 1);
      assert.equal(codexChildren[0].sessionId, codexChildId);
      assert.equal(codexChildren[0].agentRole, "alpha_worker");

      // #9b: Codex SQLite with thread_spawn_edges ONLY (no threads table) still links child cleanly
      const hostEdgesOnly = await makeHost("codex-edges-only");
      try {
        const edgeParent = await writeFullCodexSession(hostEdgesOnly, { cwd: "/work/edges", title: "Edges only parent", dateDir: "sessions/2026/11/26" });
        const edgeChildId = randomUUID();
        await writeFileDeep(
          join(hostEdgesOnly.codex, "sessions/2026/11/26", `rollout-2026-11-26T10-05-00-${edgeChildId}.jsonl`),
          `${JSON.stringify({ timestamp: "2026-11-26T10:05:00.000Z", type: "session_meta", payload: { id: edgeChildId, cwd: "/work/edges", source: "cli" } })}\n`,
        );
        const edgeDb = new DatabaseSync(join(hostEdgesOnly.codex, "state_5.sqlite"));
        try {
          edgeDb.exec("CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL PRIMARY KEY);");
          edgeDb.prepare("INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id) VALUES (?, ?)").run(edgeParent.sessionId, edgeChildId);
        } finally {
          edgeDb.close();
        }
        const mEdges = manager(hostEdgesOnly);
        const edgesList = ListOutputSchema.parse(await mEdges.list(query({ provider: "codex" })));
        assert.equal(edgesList.total, 1);
        assert.equal((edgesList.childrenByParent[edgesList.items[0].key] ?? []).length, 1);
      } finally {
        await hostEdgesOnly.cleanup();
      }
    } finally {
      await host.cleanup();
    }
  });

  it("recovers cleanly when final trash manifest write fails and requires explicit provider on v2 manifests", async () => {
    const host = await makeHost("trash-round2-hardening");
    try {
      const agyId = await writeFullAntigravitySession(host, { title: "ENOSPC recovery test", cwd: "/work/trash-test" });

      // #3: Simulate ENOSPC on the final writeManifest() AFTER all payload files have already moved into Trash
      class FailingFinalManifestTrash extends Trash {
        protected override async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
          if (manifest.status === "complete") {
            throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
          }
          await super.writeManifest(trashId, manifest);
        }
      }
      const failingTrash = new FailingFinalManifestTrash(host.trash);
      const m = manager(host, { trash: failingTrash });
      const before = await m.list(query({ provider: "antigravity" }));
      assert.equal(before.total, 1);
      const targetKey = before.items[0].key;
      const preview = await m.previewDelete([targetKey]);
      assert.equal(preview.deletable, 1);

      const del = await m.deleteSessions([{ key: targetKey, fingerprint: preview.items[0].fingerprint }]);
      assert.equal(del.results[0].ok, true);
      assert.ok(del.results[0].trashId, "returns recoverable trashId when files are already in Trash");
      const trashId = del.results[0].trashId;

      // Catalog is reconciled cleanly immediately after move-in
      const after = await m.list(query({ provider: "antigravity" }));
      assert.equal(after.total, 0);

      // Trash lists the preserved pending entry as incomplete with the true Antigravity provider icon
      const trashed = TrashListOutputSchema.parse(await m.listTrash());
      const entry = trashed.entries.find((e) => e.trashId === trashId);
      assert.ok(entry);
      assert.equal(entry.status, "incomplete");
      assert.equal(entry.provider, "antigravity");

      // Restoring the incomplete entry recovers all session files cleanly
      const restored = await m.restore([trashId]);
      assert.equal(restored.results[0].ok, true);
      const afterRestore = await m.list(query({ provider: "antigravity", refresh: true }));
      assert.equal(afterRestore.total, 1);
      assert.equal(afterRestore.items[0].sessionId, agyId);

      // #13: v2 manifest missing `provider` is treated as invalid (provider: null); legacy v1 still defaults to "claude"
      const v2MissingProviderId = "1700000000001-aabbccddeeff";
      const v1LegacyId = "1700000000002-112233445566";
      await writeFileDeep(
        join(host.trash, v2MissingProviderId, "manifest.json"),
        JSON.stringify({
          version: 2,
          trashId: v2MissingProviderId,
          status: "complete",
          key: "antigravity/default/conversations/broken",
          sessionId: "broken",
          title: "Missing provider v2",
          cwd: "/work/trash-test",
          rootPath: host.antigravityRoot.real,
          projectDir: "conversations",
          deletedAt: "2026-11-30T19:00:00.000Z",
          items: [],
          indexEntries: [],
        }),
      );
      await writeFileDeep(
        join(host.trash, v1LegacyId, "manifest.json"),
        JSON.stringify({
          version: 1,
          trashId: v1LegacyId,
          status: "complete",
          key: "default/proj/legacy",
          sessionId: "legacy",
          title: "Legacy v1 entry",
          cwd: "/work/app",
          rootPath: host.root.real,
          projectDir: PROJECT,
          deletedAt: "2026-11-30T18:00:00.000Z",
          items: [],
          indexEntries: [],
        }),
      );

      const listedTrash = TrashListOutputSchema.parse(await m.listTrash());
      const v2Entry = listedTrash.entries.find((e) => e.trashId === v2MissingProviderId);
      const v1Entry = listedTrash.entries.find((e) => e.trashId === v1LegacyId);
      assert.ok(v2Entry && v1Entry);
      assert.equal(v2Entry.status, "invalid", "v2 manifest missing provider must fail validation");
      assert.equal(v2Entry.provider, null, "invalid v2 manifest uses null provider (neutral icon), never claude");
      assert.equal(v1Entry.status, "complete", "legacy v1 manifest remains valid");
      assert.equal(v1Entry.provider, "claude", "legacy v1 manifest keeps claude default");
    } finally {
      await host.cleanup();
    }
  });

  it("preserves EXDEV trash payloads on source cleanup failure, reconciles single-item partial deletes, keeps compact-only errors, preserves grandchildren, and updates Claude dir sizes", async () => {
    const host = await makeHost("round3-hardening");
    try {
      // #1 & #2: EXDEV copy succeeds then source rm fails partway -> preserves Trash payload, returns trashId, reconciles catalog
      const exdevId = randomUUID();
      await writeFileDeep(join(host.antigravity, "conversations", `${exdevId}.db`), "exdev-primary-db-bytes");
      await writeFileDeep(
        join(host.antigravity, "cache", "conversation_metadata.json"),
        JSON.stringify({
          conversations: {
            [exdevId]: {
              summary: { ID: exdevId, Title: "EXDEV partial cleanup", NumSteps: 2, WorkspaceURIs: ["file:///work/exdev"] },
            },
          },
        }),
      );
      class ExdevCleanupFailTrash extends Trash {
        protected override async moveItem(source: string, target: string): Promise<void> {
          // Copy file into Trash payload first (simulating completed EXDEV copy), then fail source cleanup after unlinking primary .db.
          await cp(source, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
          await rm(source, { recursive: true, force: true });
          throw new MoveCleanupError(Object.assign(new Error("EACCES during EXDEV source cleanup"), { code: "EACCES" }));
        }
      }
      const exdevMgr = manager(host, { trash: new ExdevCleanupFailTrash(host.trash) });
      const exdevList = await exdevMgr.list(query({ provider: "antigravity" }));
      assert.equal(exdevList.total, 1);
      assert.equal(exdevList.items[0].sessionId, exdevId);
      const exdevKey = exdevList.items[0].key;
      const exdevPrev = await exdevMgr.previewDelete([exdevKey]);
      const exdevDel = await exdevMgr.deleteSessions([{ key: exdevKey, fingerprint: exdevPrev.items[0].fingerprint }]);
      assert.equal(exdevDel.results[0].ok, false);
      assert.equal(exdevDel.results[0].reason, "io_error");
      assert.ok(exdevDel.results[0].trashId, "surfaces recovery trashId on MoveCleanupError");
      const recoveryId = exdevDel.results[0].trashId;
      assert.equal(await exists(join(host.trash, recoveryId, "payload", "0")), true, "copied payload is preserved in Trash, never deleted");
      const afterExdevList = await exdevMgr.list(query({ provider: "antigravity" }));
      assert.equal(afterExdevList.total, 0, "single-item PartialTrashError reconciles catalog when primary artifact moved");
      const trashAfterExdev = TrashListOutputSchema.parse(await exdevMgr.listTrash());
      const incompleteEntry = trashAfterExdev.entries.find((e) => e.trashId === recoveryId);
      assert.ok(incompleteEntry);
      assert.equal(incompleteEntry.status, "incomplete");
      assert.equal(incompleteEntry.provider, "antigravity");

      // #4, #5, #6, #7: Separate clean host for Antigravity full-log hierarchy + compact-only error + grandchild + subagents cwd
      const agyHost = await makeHost("round3-agy-hierarchy");
      try {
        const rootIdA = randomUUID();
        const compactErrWorkerId = randomUUID();
        const midWorkerId = randomUUID();
        const grandChildId = randomUUID();
        const metaSubId = randomUUID();

        await writeFileDeep(join(agyHost.antigravity, "conversations", `${rootIdA}.db`), "root-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", rootIdA, ".system_generated", "logs", "transcript.jsonl"),
          [
            { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-30T20:00:00.000Z", content: "<USER_REQUEST>Root project</USER_REQUEST>" },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T20:00:30.000Z", model: "gemini-4-neon", content: "Started." },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );

        // #4 & #5: Compact log looks complete (USER_INPUT + DONE + compact-only 429 ERROR) with no parent;
        // transcript_full.jsonl has assignment header (@hidden-worker) + DONE without the compact-only error.
        await writeFileDeep(join(agyHost.antigravity, "conversations", `${compactErrWorkerId}.db`), "compact-err-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", compactErrWorkerId, ".system_generated", "logs", "transcript.jsonl"),
          [
            { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-30T20:01:00.000Z", content: "<USER_REQUEST>Complete prompt</USER_REQUEST>" },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T20:01:10.000Z", model: "gemini-4-neon", input_tokens: 80, output_tokens: 20, content: "Done reply." },
            { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "ERROR", status_code: 429, created_at: "2026-11-30T20:01:20.000Z", model: "gemini-4-neon" },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );
        await writeFileDeep(
          join(agyHost.antigravity, "brain", compactErrWorkerId, ".system_generated", "logs", "transcript_full.jsonl"),
          [
            {
              step_index: 0,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              created_at: "2026-11-30T20:01:00.000Z",
              content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T20:01:00Z sender=${rootIdA} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #1 for @hidden-worker):\n\nHidden brief.\n</SYSTEM_MESSAGE>`,
            },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T20:01:10.000Z", model: "gemini-4-neon", input_tokens: 80, output_tokens: 20, content: "Done reply." },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );

        // #6: Multi-hop grandchild (root -> midWorker [explicit] -> grandChild [step-0 delegation])
        await writeFileDeep(join(agyHost.antigravity, "conversations", `${midWorkerId}.db`), "mid-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", midWorkerId, ".system_generated", "logs", "transcript.jsonl"),
          [
            {
              step_index: 0,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              created_at: "2026-11-30T20:02:00.000Z",
              content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T20:02:00Z sender=${rootIdA} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #2 for @mid-worker):\n\nDelegate subtask.\n</SYSTEM_MESSAGE>`,
            },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T20:02:10.000Z", model: "gemini-4-neon", content: "Delegated." },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );
        await writeFileDeep(join(agyHost.antigravity, "conversations", `${grandChildId}.db`), "grand-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", grandChildId, ".system_generated", "logs", "transcript.jsonl"),
          [
            {
              step_index: 0,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              created_at: "2026-11-30T20:02:20.000Z",
              content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T20:02:20Z sender=${midWorkerId} priority=MESSAGE_PRIORITY_HIGH content=Delegated task: Execute leaf task.\n</SYSTEM_MESSAGE>`,
            },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T20:02:30.000Z", model: "gemini-4-neon", content: "Leaf done." },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );

        // #7: Worker listed in parent's `subagents` metadata without its own cwd
        await writeFileDeep(join(agyHost.antigravity, "conversations", `${metaSubId}.db`), "meta-sub-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", metaSubId, ".system_generated", "logs", "transcript.jsonl"),
          `${JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T20:03:00.000Z", model: "gemini-4-neon", content: "Helper done." })}\n`,
        );

        await writeFileDeep(
          join(agyHost.antigravity, "cache", "conversation_metadata.json"),
          JSON.stringify({
            conversations: {
              [rootIdA]: {
                summary: { ID: rootIdA, Title: "Root project", NumSteps: 2, WorkspaceURIs: ["file:///work/subagent-parent"] },
                subagents: [{ id: metaSubId, agent_name: "meta-helper" }],
              },
            },
          }),
        );

        const agyMgr = manager(agyHost);
        const agyList = ListOutputSchema.parse(await agyMgr.list(query({ provider: "antigravity" })));
        assert.equal(agyList.total, 1);
        const rootItem = agyList.items[0];
        assert.equal(rootItem.childCount, 4, "includes compactErrWorker, midWorker, grandChild, and metaSub");

        const directKids = agyList.childrenByParent[rootItem.key] ?? [];
        const hiddenWorker = directKids.find((c) => c.sessionId === compactErrWorkerId);
        const midWorker = directKids.find((c) => c.sessionId === midWorkerId);
        const metaSub = directKids.find((c) => c.sessionId === metaSubId);
        assert.ok(hiddenWorker && midWorker && metaSub);
        assert.equal(hiddenWorker.agentRole, "hidden-worker", "recovered hierarchy from transcript_full despite complete-looking compact log");

        // Compact-only 429 error is preserved in telemetry (no premature switch to transcript_full)
        const hiddenDetail = DetailOutputSchema.parse(await agyMgr.detail(hiddenWorker.key));
        assert.equal(hiddenDetail.telemetry?.stats.errorCount, 1);
        assert.equal(hiddenDetail.telemetry?.stats.requests, 2);

        // Grandchild preserved under midWorker
        const grandKids = agyList.childrenByParent[midWorker.key] ?? [];
        assert.equal(grandKids.length, 1);
        assert.equal(grandKids[0].sessionId, grandChildId);
        assert.equal(grandKids[0].depth, 2);

        // metaSub inherits live ancestor cwd while parent exists, then resets cwd cleanly when parent is deleted
        assert.equal(metaSub.cwd, "/work/subagent-parent");
        const rootPrev = await agyMgr.previewDelete([rootItem.key]);
        await agyMgr.deleteSessions([{ key: rootItem.key, fingerprint: rootPrev.items[0].fingerprint }]);
        const afterRootDel = ListOutputSchema.parse(await agyMgr.list(query({ provider: "antigravity" })));
        const orphanedMetaSub = afterRootDel.items.find((i) => i.sessionId === metaSubId);
        assert.ok(orphanedMetaSub);
        assert.equal(orphanedMetaSub.cwd, "", "subagents metadata never permanently copies parent cwd into worker parsed cwd");
        assert.ok(orphanedMetaSub.projectKey.startsWith("dir:antigravity/"));
      } finally {
        await agyHost.cleanup();
      }

      // #8 & #14a: Appending to existing Claude worker transcript invalidates cached parent dir size, and SpeedPoint carries stable `id`
      const claudeId = await writeFullSession(host, PROJECT, randomUUID(), "Claude dir-size & speed ID test");
      const claudeSubPath = join(host.claude, "projects", PROJECT, claudeId, "subagents", "agent-grow.jsonl");
      await writeFileDeep(
        claudeSubPath,
        `${JSON.stringify(user(claudeId, "Initial worker turn", { isSidechain: true }))}\n`,
      );
      await appendFile(
        join(host.claude, "projects", PROJECT, `${claudeId}.jsonl`),
        [
          { type: "user", uuid: randomUUID(), sessionId: claudeId, cwd: "/work/app", timestamp: "2026-11-30T20:10:00.000Z", isSidechain: false, message: { role: "user", content: "Speed check" } },
          {
            type: "assistant",
            uuid: randomUUID(),
            sessionId: claudeId,
            requestId: "req-speed-1",
            cwd: "/work/app",
            timestamp: "2026-11-30T20:10:02.000Z",
            isSidechain: false,
            message: { id: "msg-speed-1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Done." }], usage: { input_tokens: 100, output_tokens: 50 } },
          },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
      );

      const claudeMgr = manager(host);
      const beforeClaude = ListOutputSchema.parse(await claudeMgr.list(query({ provider: "claude" })));
      const claudeParent = beforeClaude.items.find((i) => i.sessionId === claudeId);
      assert.ok(claudeParent);
      const beforeBytes = claudeParent.bytes;
      const beforeDetail = DetailOutputSchema.parse(await claudeMgr.detail(claudeParent.key));
      const speedBefore = beforeDetail.telemetry?.stats.speedSeries ?? [];
      assert.ok(speedBefore.length >= 1);
      assert.ok(typeof speedBefore[0].id === "string" && speedBefore[0].id.length > 0, "SpeedPoint carries stable id");
      const firstSpeedId = speedBefore[0].id;

      // Append 2KB to existing worker transcript (parent dir & parent transcript untouched) and await a full warm-cache rescan
      const extraLine = `${JSON.stringify(assistant(claudeId, "x".repeat(2048), { isSidechain: true }))}\n`;
      await appendFile(claudeSubPath, extraLine);
      await claudeMgr.listMatchingKeys(query({ provider: "claude", refresh: true }));
      const afterClaude = ListOutputSchema.parse(await claudeMgr.list(query({ provider: "claude" })));
      const claudeParentAfter = afterClaude.items.find((i) => i.sessionId === claudeId);
      assert.ok(claudeParentAfter);
      assert.ok(claudeParentAfter.bytes >= beforeBytes + Buffer.byteLength(extraLine, "utf8"), "parent dir-size cache refreshes when existing worker grows");

      // Appending a second timed generation preserves the first SpeedPoint's exact stable `id`
      await appendFile(
        join(host.claude, "projects", PROJECT, `${claudeId}.jsonl`),
        [
          { type: "user", uuid: randomUUID(), sessionId: claudeId, cwd: "/work/app", timestamp: "2026-11-30T20:10:10.000Z", isSidechain: false, message: { role: "user", content: "Second speed check" } },
          {
            type: "assistant",
            uuid: randomUUID(),
            sessionId: claudeId,
            requestId: "req-speed-2",
            cwd: "/work/app",
            timestamp: "2026-11-30T20:10:12.000Z",
            isSidechain: false,
            message: { id: "msg-speed-2", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Done 2." }], usage: { input_tokens: 120, output_tokens: 60 } },
          },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
      );
      const afterDetail = DetailOutputSchema.parse(await claudeMgr.detail(claudeParent.key));
      const speedAfter = afterDetail.telemetry?.stats.speedSeries ?? [];
      assert.ok(speedAfter.length >= 2);
      assert.equal(speedAfter[0].id, firstSpeedId, "existing SpeedPoint id remains stable when new points append");
      assert.notEqual(speedAfter[1].id, firstSpeedId);
    } finally {
      await host.cleanup();
    }
  });

  it("handles safe no-overwrite movePath, sibling recovery on cleanupFailed, accurate incomplete Trash totals, split Antigravity requests, explicit full upgrade, step-0 delegator grandchildren, and Claude late-requestId timingId stability", async () => {
    const host = await makeHost("round4-hardening");
    try {
      // #1: movePath never removes or overwrites an existing target file or empty directory on conflict
      const srcFile = join(host.base, "move-src.txt");
      const dstFile = join(host.base, "move-dst.txt");
      await writeFileDeep(srcFile, "old-trash-payload");
      await writeFileDeep(dstFile, "live-agent-data");
      await assert.rejects(() => movePath(srcFile, dstFile), { name: "OperationError", reason: "conflict" });
      assert.equal(await readFile(dstFile, "utf8"), "live-agent-data", "existing target is never touched on conflict");
      assert.equal(await readFile(srcFile, "utf8"), "old-trash-payload");

      const srcDir = join(host.base, "move-src-dir");
      const dstEmptyDir = join(host.base, "move-dst-empty-dir");
      await writeFileDeep(join(srcDir, "inside.txt"), "src-dir-data");
      await mkdir(dstEmptyDir, { recursive: true });
      await assert.rejects(() => movePath(srcDir, dstEmptyDir), { name: "OperationError", reason: "conflict" });
      assert.equal(await readFile(join(srcDir, "inside.txt"), "utf8"), "src-dir-data", "source dir untouched on conflict");
      assert.equal((await readdir(dstEmptyDir)).length, 0, "existing empty target dir is never replaced");

      // #2 & #12: cleanupFailed sibling recovery + accurate on-disk payload totals for incomplete Trash entries
      const sibId = randomUUID();
      const sibDb = join(host.antigravity, "conversations", `${sibId}.db`);
      const sibBrainNote = join(host.antigravity, "brain", sibId, "note.txt");
      await writeFileDeep(sibDb, "01234567890123456789"); // 20 bytes
      await writeFileDeep(sibBrainNote, "complete-brain-payload-content");
      await writeFileDeep(
        join(host.antigravity, "cache", "conversation_metadata.json"),
        JSON.stringify({
          conversations: {
            [sibId]: { summary: { ID: sibId, Title: "Sibling recovery", NumSteps: 2 } },
          },
        }),
      );
      class PartialDirCleanupTrash extends Trash {
        protected override async moveItem(source: string, target: string): Promise<void> {
          if (source.endsWith(sibId) && !source.startsWith(host.trash)) {
            // Copy complete brain dir into Trash, then simulate partial cleanup leaving a remnant at source.
            await cp(source, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
            await rm(join(source, "note.txt"), { force: true });
            await writeFileDeep(join(source, "remnant.txt"), "partial-source-remnant");
            throw new MoveCleanupError(Object.assign(new Error("EACCES cleaning brain dir"), { code: "EACCES" }));
          }
          await movePath(source, target);
        }
      }
      const sibMgr = manager(host, { trash: new PartialDirCleanupTrash(host.trash) });
      const sibList = await sibMgr.list(query({ provider: "antigravity" }));
      assert.equal(sibList.total, 1);
      const sibKey = sibList.items[0].key;
      const sibPrev = await sibMgr.previewDelete([sibKey]);
      const sibDel = await sibMgr.deleteSessions([{ key: sibKey, fingerprint: sibPrev.items[0].fingerprint }]);
      assert.equal(sibDel.results[0].ok, false);
      assert.ok(sibDel.results[0].trashId);
      const sibTrashId = sibDel.results[0].trashId;

      // Also write a second incomplete entry whose manifest lists 2 items (20B + 100B) but only payload/0 (20B) exists on disk
      const halfId = "1700000000099-abcdef123456";
      await writeFileDeep(
        join(host.trash, halfId, "manifest.json"),
        JSON.stringify({
          version: 2,
          provider: "antigravity",
          trashId: halfId,
          status: "pending",
          key: "antigravity/default/conversations/half",
          sessionId: "half",
          title: "Half moved",
          cwd: "",
          rootPath: host.antigravityRoot.real,
          projectDir: "conversations",
          deletedAt: "2026-11-30T20:00:00.000Z",
          items: [
            { rel: "conversations/half.db", kind: "conversation-db", bytes: 20, stored: "0" },
            { rel: "brain/half", kind: "brain-dir", bytes: 100, stored: "1" },
          ],
          indexEntries: [],
        }),
      );
      await writeFileDeep(join(host.trash, halfId, "payload", "0"), "01234567890123456789");

      const trashListed = TrashListOutputSchema.parse(await sibMgr.listTrash());
      const halfEntry = trashListed.entries.find((e) => e.trashId === halfId);
      assert.ok(halfEntry);
      assert.equal(halfEntry.status, "incomplete");
      assert.equal(halfEntry.files, 1, "incomplete Trash entry counts only payload files actually present on disk");
      assert.equal(halfEntry.bytes, 20, "incomplete Trash entry sums only bytes actually present on disk");

      // Restoring the cleanupFailed entry recovers brain/<sibId> to a safe non-conflicting sibling while preserving remnant.txt
      const restored = await sibMgr.restore([sibTrashId]);
      assert.equal(restored.results[0].ok, true);
      const recPaths = restored.results[0].recoveredPaths ?? [];
      assert.equal(recPaths.length, 1);
      assert.ok(recPaths[0].startsWith(`brain/${sibId}.recovered-`));
      assert.equal(await readFile(join(host.antigravity, "brain", sibId, "remnant.txt"), "utf8"), "partial-source-remnant", "partial original is preserved");
      assert.equal(await readFile(join(host.antigravity, recPaths[0], "note.txt"), "utf8"), "complete-brain-payload-content", "complete payload recovered to sibling");
      assert.equal(await readFile(sibDb, "utf8"), "01234567890123456789", "non-conflicting db restored to original path");

      // #4, #5, #6: Split Antigravity requests + USER_INPUT-only compact + inferred-to-explicit upgrade + step-0 delegator grandchild
      const agyHost = await makeHost("round4-agy-streams");
      try {
        const realParentId = randomUUID();
        const wrongSenderId = randomUUID();
        const splitId = randomUUID();
        const userOnlyId = randomUUID();
        const upgradedId = randomUUID();
        const step0MidId = randomUUID();
        const step0LeafId = randomUUID();

        await writeFileDeep(join(agyHost.antigravity, "conversations", `${realParentId}.db`), "real-parent-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", realParentId, ".system_generated", "logs", "transcript.jsonl"),
          [
            { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-30T21:00:00.000Z", content: "<USER_REQUEST>Main coordinator</USER_REQUEST>" },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T21:00:10.000Z", model: "gemini-4-neon", content: "Coordinating." },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );

        await writeFileDeep(join(agyHost.antigravity, "conversations", `${wrongSenderId}.db`), "wrong-sender-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", wrongSenderId, ".system_generated", "logs", "transcript.jsonl"),
          [
            { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-30T20:59:00.000Z", content: "<USER_REQUEST>Unrelated session</USER_REQUEST>" },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T20:59:10.000Z", model: "gemini-4-neon", content: "OK." },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );

        // #4a: Compact has DONE #2 + compact-only 429 ERROR #3; full has full-only DONE #1 + DONE #2 + assignment
        await writeFileDeep(join(agyHost.antigravity, "conversations", `${splitId}.db`), "split-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", splitId, ".system_generated", "logs", "transcript.jsonl"),
          [
            { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T21:01:20.000Z", model: "gemini-4-neon", input_tokens: 70, output_tokens: 30, content: "Step 2 reply." },
            { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "ERROR", status_code: 429, created_at: "2026-11-30T21:01:30.000Z", model: "gemini-4-neon" },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );
        await writeFileDeep(
          join(agyHost.antigravity, "brain", splitId, ".system_generated", "logs", "transcript_full.jsonl"),
          [
            {
              step_index: 0,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              created_at: "2026-11-30T21:01:00.000Z",
              content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T21:01:00Z sender=${realParentId} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #1 for @split-dev):\n\nSplit stream task.\n</SYSTEM_MESSAGE>`,
            },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T21:01:10.000Z", model: "gemini-4-neon", input_tokens: 50, output_tokens: 30, content: "Step 1 reply." },
            { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T21:01:20.000Z", model: "gemini-4-neon", input_tokens: 70, output_tokens: 30, content: "Step 2 reply." },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );

        // #4b: Compact has ONLY USER_INPUT (0 model requests); full has USER_INPUT + DONE model request
        await writeFileDeep(join(agyHost.antigravity, "conversations", `${userOnlyId}.db`), "user-only-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", userOnlyId, ".system_generated", "logs", "transcript.jsonl"),
          `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-30T21:02:00.000Z", content: "<USER_REQUEST>User only compact</USER_REQUEST>" })}\n`,
        );
        await writeFileDeep(
          join(agyHost.antigravity, "brain", userOnlyId, ".system_generated", "logs", "transcript_full.jsonl"),
          [
            { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-30T21:02:00.000Z", content: "<USER_REQUEST>User only compact</USER_REQUEST>" },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T21:02:10.000Z", model: "gemini-4-neon", input_tokens: 30, output_tokens: 20, content: "Full reply." },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );

        // #5: Compact has weak inferred step-0 parent (wrongSenderId) + reply; full has explicit assignment from realParentId
        await writeFileDeep(join(agyHost.antigravity, "conversations", `${upgradedId}.db`), "upgraded-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", upgradedId, ".system_generated", "logs", "transcript.jsonl"),
          [
            {
              step_index: 0,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              created_at: "2026-11-30T21:03:00.000Z",
              content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T21:03:00Z sender=${wrongSenderId} priority=MESSAGE_PRIORITY_HIGH content=Delegated task: Truncated note\n</SYSTEM_MESSAGE>`,
            },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T21:03:10.000Z", model: "gemini-4-neon", content: "Reply." },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );
        await writeFileDeep(
          join(agyHost.antigravity, "brain", upgradedId, ".system_generated", "logs", "transcript_full.jsonl"),
          [
            {
              step_index: 0,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              created_at: "2026-11-30T21:03:00.000Z",
              content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T21:03:00Z sender=${realParentId} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #9 for @explicit-dev):\n\nReal brief.\n</SYSTEM_MESSAGE>`,
            },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T21:03:10.000Z", model: "gemini-4-neon", content: "Reply." },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );

        // #6: Step-0 worker WITHOUT DB metadata that later delegates via invoke_subagent to a grandchild
        await writeFileDeep(join(agyHost.antigravity, "conversations", `${step0MidId}.db`), "step0-mid-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", step0MidId, ".system_generated", "logs", "transcript.jsonl"),
          [
            {
              step_index: 0,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              created_at: "2026-11-30T21:04:00.000Z",
              content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T21:04:00Z sender=${realParentId} priority=MESSAGE_PRIORITY_HIGH content=Delegated task: Delegate leaf asset generation.\n</SYSTEM_MESSAGE>`,
            },
            {
              step_index: 1,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: "2026-11-30T21:04:10.000Z",
              model: "gemini-4-neon",
              tool_calls: [{ name: "invoke_subagent", args: { prompt: "Leaf work" } }],
              content: "Spawned leaf worker.",
            },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );
        await writeFileDeep(join(agyHost.antigravity, "conversations", `${step0LeafId}.db`), "step0-leaf-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", step0LeafId, ".system_generated", "logs", "transcript.jsonl"),
          [
            {
              step_index: 0,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              created_at: "2026-11-30T21:04:20.000Z",
              content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T21:04:20Z sender=${step0MidId} priority=MESSAGE_PRIORITY_HIGH content=Subagent task: Render leaf asset.\n</SYSTEM_MESSAGE>`,
            },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T21:04:30.000Z", model: "gemini-4-neon", content: "Leaf rendered." },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );

        const agyMgr = manager(agyHost);
        const agyList = ListOutputSchema.parse(await agyMgr.list(query({ provider: "antigravity" })));
        // Top-level: realParentId, wrongSenderId, userOnlyId = 3
        assert.equal(agyList.total, 3);
        const realParent = agyList.items.find((i) => i.sessionId === realParentId);
        const wrongSender = agyList.items.find((i) => i.sessionId === wrongSenderId);
        const userOnly = agyList.items.find((i) => i.sessionId === userOnlyId);
        assert.ok(realParent && wrongSender && userOnly);
        assert.equal(wrongSender.childCount, 0, "explicit assignment in full log supersedes weak inferred sender in compact");

        const kids = agyList.childrenByParent[realParent.key] ?? [];
        const splitChild = kids.find((c) => c.sessionId === splitId);
        const upgradedChild = kids.find((c) => c.sessionId === upgradedId);
        const step0Mid = kids.find((c) => c.sessionId === step0MidId);
        assert.ok(splitChild && upgradedChild && step0Mid);
        assert.equal(splitChild.agentRole, "split-dev");
        assert.equal(upgradedChild.agentRole, "explicit-dev");
        assert.equal(upgradedChild.relation, "swarm");

        // Healthy compact transcript stays the single authoritative telemetry stream (preserving compact-only
        // 429 ERROR and matching server/usage.test.ts) while transcript_full enriches hierarchy and preview
        const splitDetail = DetailOutputSchema.parse(await agyMgr.detail(splitChild.key));
        assert.equal(splitDetail.telemetry?.stats.requests, 2);
        assert.equal(splitDetail.telemetry?.stats.errorCount, 1);
        assert.equal(splitDetail.telemetry?.stats.tokens.total, 100);
        assert.ok(splitDetail.preview.some((m) => /Split stream task/i.test(m.text)));

        // USER_INPUT-only compact switches cleanly to full transcript for telemetry
        const userOnlyDetail = DetailOutputSchema.parse(await agyMgr.detail(userOnly.key));
        assert.equal(userOnlyDetail.telemetry?.stats.requests, 1);
        assert.equal(userOnlyDetail.telemetry?.stats.tokens.total, 50);

        // Step-0 worker that invokes a subagent keeps its parent link AND parents its grandchild
        const leafKids = agyList.childrenByParent[step0Mid.key] ?? [];
        assert.equal(leafKids.length, 1);
        assert.equal(leafKids[0].sessionId, step0LeafId);
        assert.equal(leafKids[0].depth, 2);
      } finally {
        await agyHost.cleanup();
      }

      // #11: Claude SpeedPoint.id remains stable when a late requestId frame rekeys a message.id-first request
      const claudeId = randomUUID();
      const claudeTx = join(host.claude, "projects", PROJECT, `${claudeId}.jsonl`);
      await writeFileDeep(
        claudeTx,
        [
          { type: "user", uuid: randomUUID(), sessionId: claudeId, cwd: "/work/app", timestamp: "2026-11-30T21:10:00.000Z", isSidechain: false, message: { role: "user", content: "Stream test" } },
          {
            type: "assistant",
            uuid: randomUUID(),
            sessionId: claudeId,
            cwd: "/work/app",
            timestamp: "2026-11-30T21:10:01.000Z",
            isSidechain: false,
            message: { id: "msg-late-1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Part 1" }], usage: { input_tokens: 50, output_tokens: 10 } },
          },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
      );
      const claudeMgr = manager(host);
      const claudeList = await claudeMgr.list(query({ provider: "claude" }));
      const claudeKey = claudeList.items.find((i) => i.sessionId === claudeId)?.key;
      assert.ok(claudeKey);
      const dBefore = DetailOutputSchema.parse(await claudeMgr.detail(claudeKey));
      const idBefore = dBefore.telemetry?.stats.speedSeries[0]?.id;
      assert.ok(idBefore, "initial SpeedPoint has stable id derived from message.id");

      await appendFile(
        claudeTx,
        `${JSON.stringify({
          type: "assistant",
          uuid: randomUUID(),
          sessionId: claudeId,
          requestId: "req-late-rekey-99",
          cwd: "/work/app",
          timestamp: "2026-11-30T21:10:02.000Z",
          isSidechain: false,
          message: { id: "msg-late-1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Part 2" }], usage: { input_tokens: 50, output_tokens: 40 } },
        })}\n`,
      );
      const dAfter = DetailOutputSchema.parse(await claudeMgr.detail(claudeKey));
      assert.equal(dAfter.telemetry?.stats.speedSeries[0]?.id, idBefore, "late requestId rekeying preserves stable timingId");
    } finally {
      await host.cleanup();
    }
  });

  it("recovers pending entries without cleanupFailed, reconciles restore MoveCleanupError retries idempotently, upgrades damaged Antigravity logs, and ignores non-delegation step-0 replies", async () => {
    const host = await makeHost("round5-hardening");
    try {
      // #3: Pending manifest still allows sibling recovery even if post-cleanupFailed manifest write failed
      const pendingId = randomUUID();
      await writeFileDeep(join(host.antigravity, "conversations", `${pendingId}.db`), "pending-db-bytes");
      await writeFileDeep(join(host.antigravity, "brain", pendingId, "memo.txt"), "full-pending-payload");
      await writeFileDeep(
        join(host.antigravity, "cache", "conversation_metadata.json"),
        JSON.stringify({
          conversations: {
            [pendingId]: { summary: { ID: pendingId, Title: "Pending sibling test", NumSteps: 1 } },
          },
        }),
      );
      class SwallowedCleanupFlagTrash extends Trash {
        protected override async moveItem(source: string, target: string): Promise<void> {
          if (source.endsWith(pendingId) && !source.startsWith(host.trash)) {
            await cp(source, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
            await rm(join(source, "memo.txt"), { force: true });
            await writeFileDeep(join(source, "remnant.txt"), "leftover-remnant");
            throw new MoveCleanupError(Object.assign(new Error("EACCES cleaning source"), { code: "EACCES" }));
          }
          await movePath(source, target);
        }
        protected override async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
          if (manifest.items.some((item) => item.cleanupFailed)) {
            throw Object.assign(new Error("ENOSPC persisting cleanupFailed"), { code: "ENOSPC" });
          }
          await super.writeManifest(trashId, manifest);
        }
      }
      const pendingTrash = new SwallowedCleanupFlagTrash(host.trash);
      const pendingMgr = manager(host, { trash: pendingTrash });
      const pendingList = await pendingMgr.list(query({ provider: "antigravity" }));
      const pendingKey = pendingList.items.find((i) => i.sessionId === pendingId)?.key;
      assert.ok(pendingKey);
      const pendingPrev = await pendingMgr.previewDelete([pendingKey]);
      const pendingDel = await pendingMgr.deleteSessions([{ key: pendingKey, fingerprint: pendingPrev.items[0].fingerprint }]);
      assert.equal(pendingDel.results[0].ok, false);
      const pendingTrashId = pendingDel.results[0].trashId;
      assert.ok(pendingTrashId);
      const savedManifest = await pendingTrash.readManifest(pendingTrashId);
      assert.equal(savedManifest.status, "pending");
      assert.ok(savedManifest.items.every((item) => !item.cleanupFailed), "cleanupFailed write was simulated to fail");

      const pendingRestored = await pendingMgr.restore([pendingTrashId]);
      assert.equal(pendingRestored.results[0].ok, true, "pending manifest still allows sibling recovery without cleanupFailed");
      const pendingRec = pendingRestored.results[0].recoveredPaths ?? [];
      assert.equal(pendingRec.length, 1);
      assert.ok(pendingRec[0].startsWith(`brain/${pendingId}.recovered-`));
      assert.equal(await readFile(join(host.antigravity, pendingRec[0], "memo.txt"), "utf8"), "full-pending-payload");
      assert.equal(await readFile(join(host.antigravity, "brain", pendingId, "remnant.txt"), "utf8"), "leftover-remnant");

      // #4: Restore MoveCleanupError persists restoredTo, reports published paths, and reconciles cleanly on retry
      const retryId = randomUUID();
      await writeFileDeep(join(host.antigravity, "conversations", `${retryId}.db`), "retry-db-bytes");
      await writeFileDeep(join(host.antigravity, "brain", retryId, "memo.txt"), "retry-brain-data");
      await writeFileDeep(
        join(host.antigravity, "cache", "conversation_metadata.json"),
        JSON.stringify({
          conversations: {
            [retryId]: { summary: { ID: retryId, Title: "Retry restore test", NumSteps: 1 } },
          },
        }),
      );
      let failRestoreCleanup = true;
      class RestoreCleanupFailTrash extends Trash {
        protected override async moveItem(source: string, target: string): Promise<void> {
          if (failRestoreCleanup && source.startsWith(host.trash) && target.endsWith(retryId)) {
            await cp(source, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
            throw new MoveCleanupError(Object.assign(new Error("EBUSY cleaning Trash copy"), { code: "EBUSY" }));
          }
          await movePath(source, target);
        }
      }
      const retryTrash = new RestoreCleanupFailTrash(host.trash);
      const retryMgr = manager(host, { trash: retryTrash });
      const retryList = await retryMgr.list(query({ provider: "antigravity" }));
      const retryKey = retryList.items.find((i) => i.sessionId === retryId)?.key;
      assert.ok(retryKey);
      const retryPrev = await retryMgr.previewDelete([retryKey]);
      const retryDel = await retryMgr.deleteSessions([{ key: retryKey, fingerprint: retryPrev.items[0].fingerprint }]);
      assert.equal(retryDel.results[0].ok, true);
      const retryTrashId = retryDel.results[0].trashId;
      assert.ok(retryTrashId);

      const attempt1 = await retryMgr.restore([retryTrashId]);
      assert.equal(attempt1.results[0].ok, false);
      assert.equal(attempt1.results[0].reason, "io_error");
      assert.ok((attempt1.results[0].restoredPaths ?? []).includes(`brain/${retryId}`), "published original destination returned in restoredPaths");
      assert.equal(attempt1.results[0].recoveredPaths, undefined, "original-path restore is not mislabeled as sibling recovery");
      assert.equal(await readFile(join(host.antigravity, "brain", retryId, "memo.txt"), "utf8"), "retry-brain-data");
      const retryManifest = await retryTrash.readManifest(retryTrashId);
      assert.ok(retryManifest.items.some((item) => item.restoredTo === `brain/${retryId}`), "restoredTo persisted for idempotent retry");

      failRestoreCleanup = false;
      const attempt2 = await retryMgr.restore([retryTrashId]);
      assert.equal(attempt2.results[0].ok, true, "retry cleans up leftover Trash entry without conflict");
      assert.equal((await retryMgr.listTrash()).entries.length, 0);
      assert.equal(await readFile(join(host.antigravity, "brain", retryId, "memo.txt"), "utf8"), "retry-brain-data");

      // #6/#7/#9: Damaged compact falls back to clean full (despite cache_read_tokens diff),
      // and a truncated titleless coordinator with an ordinary step-0 reply never infers parent
      const agyHost = await makeHost("round5-agy-edge");
      try {
        const damagedId = randomUUID();
        const titlelessCoordId = randomUUID();
        const buildWorkerId = randomUUID();

        await writeFileDeep(join(agyHost.antigravity, "conversations", `${damagedId}.db`), "damaged-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", damagedId, ".system_generated", "logs", "transcript.jsonl"),
          [
            JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T22:00:10.000Z", model: "gemini-4-neon", input_tokens: 40, output_tokens: 10, content: "Step 1" }),
            "{truncated-json-line",
          ].join("\n") + "\n",
        );
        await writeFileDeep(
          join(agyHost.antigravity, "brain", damagedId, ".system_generated", "logs", "transcript_full.jsonl"),
          [
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T22:00:10.000Z", model: "gemini-4-neon", input_tokens: 40, cache_read_tokens: 20, output_tokens: 10, content: "Step 1" },
            { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T22:00:20.000Z", model: "gemini-4-neon", input_tokens: 30, output_tokens: 15, content: "Step 2" },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );

        await writeFileDeep(join(agyHost.antigravity, "conversations", `${titlelessCoordId}.db`), "coord-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", titlelessCoordId, ".system_generated", "logs", "transcript.jsonl"),
          [
            {
              step_index: 0,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              created_at: "2026-11-30T22:01:00.000Z",
              content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T22:01:00Z sender=${buildWorkerId} priority=MESSAGE_PRIORITY_HIGH content=Build finished cleanly\n</SYSTEM_MESSAGE>`,
            },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T22:01:10.000Z", model: "gemini-4-neon", content: "Noted." },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );
        await writeFileDeep(join(agyHost.antigravity, "conversations", `${buildWorkerId}.db`), "worker-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", buildWorkerId, ".system_generated", "logs", "transcript.jsonl"),
          [
            {
              step_index: 0,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              created_at: "2026-11-30T22:00:50.000Z",
              content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T22:00:50Z sender=${titlelessCoordId} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #1 for @build-worker):\n\nRun build check.\n</SYSTEM_MESSAGE>`,
            },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T22:00:55.000Z", model: "gemini-4-neon", content: "Build passed." },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );

        const agyMgr = manager(agyHost);
        const agyList = ListOutputSchema.parse(await agyMgr.list(query({ provider: "antigravity" })));
        assert.equal(agyList.total, 2, "damagedId and titlelessCoordId are both top-level roots");
        const damagedItem = agyList.items.find((i) => i.sessionId === damagedId);
        const coordItem = agyList.items.find((i) => i.sessionId === titlelessCoordId);
        assert.ok(damagedItem && coordItem);
        assert.equal(coordItem.parentKey, null, "ordinary step-0 reply in titleless coordinator never infers parent");
        assert.equal(coordItem.parentSessionId, null);
        assert.equal(coordItem.relation, null);
        assert.equal(coordItem.childCount, 1);
        const coordKids = agyList.childrenByParent[coordItem.key] ?? [];
        assert.equal(coordKids.length, 1);
        assert.equal(coordKids[0].sessionId, buildWorkerId);

        const damagedDetail = DetailOutputSchema.parse(await agyMgr.detail(damagedItem.key));
        assert.equal(damagedDetail.telemetry?.stats.requests, 2, "damaged compact recovers full telemetry despite differing cache_read_tokens");
        assert.equal(damagedDetail.telemetry?.stats.tokens.total, 115);
      } finally {
        await agyHost.cleanup();
      }
    } finally {
      await host.cleanup();
    }
  });

  it("persists pre-publish restore intent, verifies SHA-256 identity before Trash deletion, protects split moves, checks multiset coverage, and exposes stable matchRevision", async () => {
    const host = await makeHost("round6-hardening");
    try {
      // #4 & #6: Pre-publish pendingRestoreTo reconciles even when post-publish restoredTo write fails,
      // AND modified/emptied destinations fail SHA-256 verification and never delete intact Trash copies
      const verifyId = randomUUID();
      const durableId = randomUUID();
      const splitMoveId = randomUUID();
      await writeFileDeep(join(host.antigravity, "conversations", `${verifyId}.db`), "verify-db-bytes");
      await writeFileDeep(join(host.antigravity, "brain", verifyId, "memo.txt"), "original-intact-data");
      await writeFileDeep(join(host.antigravity, "conversations", `${durableId}.db`), "durable-db-bytes");
      await writeFileDeep(join(host.antigravity, "brain", durableId, "memo.txt"), "durable-brain-data");
      await writeFileDeep(join(host.antigravity, "conversations", `${splitMoveId}.db`), "split-db-bytes");
      await writeFileDeep(join(host.antigravity, "brain", splitMoveId, "a.txt"), "part-a");
      await writeFileDeep(join(host.antigravity, "brain", splitMoveId, "b.txt"), "part-b");
      await writeFileDeep(
        join(host.antigravity, "cache", "conversation_metadata.json"),
        JSON.stringify({
          conversations: {
            [verifyId]: { summary: { ID: verifyId, Title: "Verify Trash test", NumSteps: 1 } },
            [durableId]: { summary: { ID: durableId, Title: "Durable intent test", NumSteps: 1 } },
            [splitMoveId]: { summary: { ID: splitMoveId, Title: "Split move test", NumSteps: 1 } },
          },
        }),
      );

      let failRestoreCleanup = true;
      let failPostPublishManifest = false;
      class Round6Trash extends Trash {
        protected override async moveItem(source: string, target: string): Promise<void> {
          if (failRestoreCleanup && source.startsWith(host.trash) && (target.endsWith(verifyId) || target.endsWith(durableId))) {
            await cp(source, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
            throw new MoveCleanupError(Object.assign(new Error("EBUSY cleaning Trash copy"), { code: "EBUSY" }), true);
          }
          if (failRestoreCleanup && source.startsWith(host.trash) && target.endsWith(splitMoveId)) {
            // Simulate a split move (`payloadComplete: false`): move only a.txt to destination while b.txt stays in Trash.
            await mkdir(target, { recursive: true });
            await movePath(join(source, "a.txt"), join(target, "a.txt"));
            throw new MoveCleanupError(Object.assign(new Error("EACCES mid-dir move"), { code: "EACCES" }), false);
          }
          await movePath(source, target);
        }
        protected override async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
          if (failPostPublishManifest && manifest.items.some((item) => Boolean(item.restoredTo))) {
            throw Object.assign(new Error("ENOSPC post-publish manifest write"), { code: "ENOSPC" });
          }
          await super.writeManifest(trashId, manifest);
        }
      }

      const r6Trash = new Round6Trash(host.trash);
      const r6Mgr = manager(host, { trash: r6Trash });
      const listed = await r6Mgr.list(query({ provider: "antigravity" }));
      const keyOf = (sid: string) => {
        const hit = listed.items.find((i) => i.sessionId === sid)?.key;
        assert.ok(hit);
        return hit;
      };

      // Delete all 3 sessions cleanly into Trash
      const prev = await r6Mgr.previewDelete([keyOf(verifyId), keyOf(durableId), keyOf(splitMoveId)]);
      const del = await r6Mgr.deleteSessions(prev.items.map((item) => ({ key: item.key, fingerprint: item.fingerprint })));
      assert.ok(del.results.every((r) => r.ok && r.trashId));
      const verifyTrashId = del.results[0].trashId!;
      const durableTrashId = del.results[1].trashId!;
      const splitTrashId = del.results[2].trashId!;

      // #6: Post-publish manifest write fails, yet pre-publish `pendingRestoreTo` allows SHA-256 verified retry!
      failPostPublishManifest = true;
      const durAttempt1 = await r6Mgr.restore([durableTrashId]);
      assert.equal(durAttempt1.results[0].ok, false);
      assert.equal(durAttempt1.results[0].reason, "io_error");
      const durManifest = await r6Trash.readManifest(durableTrashId);
      assert.ok(durManifest.items.some((item) => item.pendingRestoreTo === `brain/${durableId}`), "pre-publish intent durably saved");
      assert.ok(durManifest.items.every((item) => !item.restoredTo), "post-publish restoredTo write was simulated to fail");

      failRestoreCleanup = false;
      failPostPublishManifest = false;
      const durAttempt2 = await r6Mgr.restore([durableTrashId]);
      assert.equal(durAttempt2.results[0].ok, true, "reconciles via durable pendingRestoreTo + SHA-256 verification");
      assert.equal(await readFile(join(host.antigravity, "brain", durableId, "memo.txt"), "utf8"), "durable-brain-data");

      // #4: If published destination is emptied/modified before retry, SHA-256 verification refuses to delete Trash!
      failRestoreCleanup = true;
      const verAttempt1 = await r6Mgr.restore([verifyTrashId]);
      assert.equal(verAttempt1.results[0].ok, false);
      // Simulate another process replacing the restored directory with an empty directory
      await rm(join(host.antigravity, "brain", verifyId, "memo.txt"), { force: true });
      failRestoreCleanup = false;
      const verAttempt2 = await r6Mgr.restore([verifyTrashId]);
      assert.equal(verAttempt2.results[0].ok, false);
      assert.equal(verAttempt2.results[0].reason, "conflict", "mismatched destination refuses to delete intact Trash payload");
      const trashEntriesAfterMismatch = await r6Mgr.listTrash();
      assert.ok(trashEntriesAfterMismatch.entries.some((e) => e.trashId === verifyTrashId), "Trash entry preserved intact");
      const verifyManifest = await r6Trash.readManifest(verifyTrashId);
      const brainStored = verifyManifest.items.find((item) => item.rel === `brain/${verifyId}`)?.stored;
      assert.ok(brainStored);
      assert.equal(
        await readFile(join(host.trash, verifyTrashId, "payload", brainStored, "memo.txt"), "utf8"),
        "original-intact-data",
        "intact Trash file was never deleted",
      );

      // #3: Split move (`payloadComplete: false`) never records restoredTo and never discards Trash fragment
      failRestoreCleanup = true;
      const splitAttempt1 = await r6Mgr.restore([splitTrashId]);
      assert.equal(splitAttempt1.results[0].ok, false);
      assert.ok((splitAttempt1.results[0].splitPaths ?? []).includes(`brain/${splitMoveId}`), "split move location exposed in splitPaths");
      const splitManifest = await r6Trash.readManifest(splitTrashId);
      const splitBrainItem = splitManifest.items.find((item) => item.rel === `brain/${splitMoveId}`);
      assert.ok(splitBrainItem);
      assert.equal(splitBrainItem.restoredTo, undefined, "split move never marks item restoredTo");
      failRestoreCleanup = false;
      const splitAttempt2 = await r6Mgr.restore([splitTrashId]);
      assert.equal(splitAttempt2.results[0].ok, false);
      assert.equal(splitAttempt2.results[0].reason, "conflict", "split fragment mismatch preserves Trash copy");
      assert.equal(
        await readFile(join(host.trash, splitTrashId, "payload", splitBrainItem.stored, "b.txt"), "utf8"),
        "part-b",
        "remaining fragment in Trash is never discarded",
      );

      // #7 & #9: Multiset coverage retains damaged compact when full misses reused-step occurrence,
      // and `matchRevision` stays identical across routine polls while changing on membership edits
      const agyHost = await makeHost("round6-multiset-rev");
      try {
        const reuseId = randomUUID();
        const extraId = randomUUID();
        const sharedReused = {
          step_index: 6,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-11-30T23:00:10.000Z",
          model: "gemini-4-neon",
          input_tokens: 0,
          cache_read_tokens: 0,
          output_tokens: 50,
          content: "First reused",
        };
        await writeFileDeep(join(agyHost.antigravity, "conversations", `${reuseId}.db`), "reuse-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", reuseId, ".system_generated", "logs", "transcript.jsonl"),
          [
            JSON.stringify(sharedReused),
            JSON.stringify({ ...sharedReused, output_tokens: 55, content: "Second reused" }),
            "{corrupted-tail",
          ].join("\n") + "\n",
        );
        await writeFileDeep(
          join(agyHost.antigravity, "brain", reuseId, ".system_generated", "logs", "transcript_full.jsonl"),
          `${JSON.stringify(sharedReused)}\n`,
        );
        await writeFileDeep(join(agyHost.antigravity, "conversations", `${extraId}.db`), "extra-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", extraId, ".system_generated", "logs", "transcript.jsonl"),
          `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-30T23:01:00.000Z", content: "<USER_REQUEST>Second session</USER_REQUEST>" })}\n`,
        );

        let clockMs = Date.now() + 3_600_000;
        const revMgr = manager(agyHost, { now: () => clockMs });
        const list1 = ListOutputSchema.parse(await revMgr.list(query({ provider: "antigravity" })));
        const keys1 = await revMgr.listMatchingKeys(query({ provider: "antigravity" }));
        assert.equal(list1.matchRevision.length, 16);
        assert.equal(list1.matchRevision, keys1.matchRevision);

        // #7: Multiset coverage check retains compact because full only has 1 of the 2 reused-step occurrences
        const reuseItem = list1.items.find((i) => i.sessionId === reuseId);
        assert.ok(reuseItem);
        const reuseDetail = DetailOutputSchema.parse(await revMgr.detail(reuseItem.key));
        assert.equal(reuseDetail.telemetry?.stats.requests, 2, "multiset check retains both reused-step responses");
        assert.equal(reuseDetail.telemetry?.stats.tokens.total, 105);

        // #9: Routine poll with advancing scannedAt preserves matchRevision when matching keys are unchanged
        clockMs += 60_000;
        const keys2 = await revMgr.listMatchingKeys(query({ provider: "antigravity", refresh: true }));
        const list2 = ListOutputSchema.parse(await revMgr.list(query({ provider: "antigravity" })));
        assert.notEqual(list2.scannedAt, list1.scannedAt);
        assert.equal(list2.matchRevision, list1.matchRevision);
        assert.equal(keys2.matchRevision, list1.matchRevision);

        // Deleting a matching session immediately changes matchRevision
        const extraItem = list2.items.find((i) => i.sessionId === extraId);
        assert.ok(extraItem);
        const extraPrev = await revMgr.previewDelete([extraItem.key]);
        const extraDel = await revMgr.deleteSessions([{ key: extraItem.key, fingerprint: extraPrev.items[0].fingerprint }]);
        assert.equal(extraDel.results[0]?.ok, true);
        const list3 = ListOutputSchema.parse(await revMgr.list(query({ provider: "antigravity" })));
        assert.notEqual(list3.matchRevision, list1.matchRevision);
      } finally {
        await agyHost.cleanup();
      }
    } finally {
      await host.cleanup();
    }
  });

  it("reconciles partial Trash cleanup via journaled payloadInventory, isolates split rollbacks, and rejects cache-variant false coverage on reused steps", async () => {
    const host = await makeHost("round7-hardening");
    try {
      // #3 & #8: Partial Trash cleanup removes `a.txt` from Trash while `b.txt` remains in Trash,
      // while BOTH `a.txt` and `b.txt` exist intact at destination -> retry reconciles cleanly via payloadInventory!
      const partialId = randomUUID();
      await writeFileDeep(join(host.antigravity, "conversations", `${partialId}.db`), "partial-db");
      await writeFileDeep(join(host.antigravity, "brain", partialId, "a.txt"), "content-a");
      await writeFileDeep(join(host.antigravity, "brain", partialId, "b.txt"), "content-b");

      // #4: Split rollback during restore (item 0 moves cleanly, item 1 fails hard, rollback of item 0 splits)
      const splitRbId = randomUUID();
      await writeFileDeep(join(host.antigravity, "conversations", `${splitRbId}.db`), "split-rb-db");
      await writeFileDeep(join(host.antigravity, "brain", splitRbId, "one.txt"), "file-one");
      await writeFileDeep(join(host.antigravity, "brain", splitRbId, "two.txt"), "file-two");

      await writeFileDeep(
        join(host.antigravity, "cache", "conversation_metadata.json"),
        JSON.stringify({
          conversations: {
            [partialId]: { summary: { ID: partialId, Title: "Partial cleanup inventory", NumSteps: 1 } },
            [splitRbId]: { summary: { ID: splitRbId, Title: "Split rollback test", NumSteps: 1 } },
          },
        }),
      );

      let simulatePartialTrashCleanup = true;
      let simulateSplitRollback = false;
      class Round7Trash extends Trash {
        protected override async moveItem(source: string, target: string): Promise<void> {
          // Partial Trash cleanup: copy both a.txt & b.txt to destination, delete a.txt from Trash, leave b.txt in Trash
          if (simulatePartialTrashCleanup && source.startsWith(host.trash) && target.endsWith(partialId)) {
            await cp(source, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
            await rm(join(source, "a.txt"), { force: true });
            throw new MoveCleanupError(Object.assign(new Error("EBUSY deleting b.txt in Trash"), { code: "EBUSY" }), true);
          }
          // Split rollback scenario on splitRbId:
          // - Moving `.db` (item 1) fails hard after brain dir (or vice versa)
          if (simulateSplitRollback && source.startsWith(host.trash) && target.endsWith(`${splitRbId}.db`)) {
            throw Object.assign(new Error("EACCES restoring db"), { code: "EACCES" });
          }
          // - Rolling back brain dir (`source` is brain/<splitRbId>, `target` is inside host.trash) splits!
          if (simulateSplitRollback && target.startsWith(host.trash) && source.endsWith(splitRbId)) {
            await mkdir(target, { recursive: true });
            await movePath(join(source, "one.txt"), join(target, "one.txt"));
            throw new MoveCleanupError(Object.assign(new Error("EACCES during rollback"), { code: "EACCES" }), false);
          }
          await movePath(source, target);
        }
      }

      const r7Trash = new Round7Trash(host.trash);
      const r7Mgr = manager(host, { trash: r7Trash });
      const listed = await r7Mgr.list(query({ provider: "antigravity" }));
      const partialKey = listed.items.find((i) => i.sessionId === partialId)?.key;
      const splitRbKey = listed.items.find((i) => i.sessionId === splitRbId)?.key;
      assert.ok(partialKey && splitRbKey);

      const prev = await r7Mgr.previewDelete([partialKey, splitRbKey]);
      const del = await r7Mgr.deleteSessions(prev.items.map((item) => ({ key: item.key, fingerprint: item.fingerprint })));
      assert.ok(del.results.every((r) => r.ok && r.trashId));
      const partialTrashId = del.results[0].trashId!;
      const splitRbTrashId = del.results[1].trashId!;

      // #3: Attempt 1 publishes a.txt & b.txt, deletes a.txt from Trash, leaves b.txt in Trash
      const p1 = await r7Mgr.restore([partialTrashId]);
      assert.equal(p1.results[0].ok, false);
      assert.equal(p1.results[0].reason, "io_error");
      assert.ok((p1.results[0].restoredPaths ?? []).includes(`brain/${partialId}`), "original destination reported in restoredPaths");
      assert.equal(p1.results[0].recoveredPaths, undefined);
      const pManifest = await r7Trash.readManifest(partialTrashId);
      const pBrainItem = pManifest.items.find((i) => i.rel === `brain/${partialId}`);
      assert.ok(pBrainItem?.payloadInventory && pBrainItem.payloadInventory.length >= 3, "payloadInventory journaled in manifest");
      assert.equal(await exists(join(host.trash, partialTrashId, "payload", pBrainItem.stored, "a.txt")), false, "a.txt already cleaned from Trash");
      assert.equal(await exists(join(host.trash, partialTrashId, "payload", pBrainItem.stored, "b.txt")), true, "b.txt still in Trash");

      // #3: Attempt 2 verifies destination against journaled payloadInventory AND verifies surviving b.txt -> succeeds!
      simulatePartialTrashCleanup = false;
      const p2 = await r7Mgr.restore([partialTrashId]);
      assert.equal(p2.results[0].ok, true, "partial Trash cleanup reconciles without conflict via payloadInventory");
      assert.equal(await readFile(join(host.antigravity, "brain", partialId, "a.txt"), "utf8"), "content-a");
      assert.equal(await readFile(join(host.antigravity, "brain", partialId, "b.txt"), "utf8"), "content-b");

      // #4: Ensure brain dir is ordered before .db in manifest so brain moves first, .db fails, and brain rollback splits!
      const rawRbManifest = await r7Trash.readManifest(splitRbTrashId);
      const reorderedItems = [...rawRbManifest.items].sort((a, b) => (a.rel.startsWith("brain/") ? -1 : b.rel.startsWith("brain/") ? 1 : 0));
      await writeFile(join(host.trash, splitRbTrashId, "manifest.json"), `${JSON.stringify({ ...rawRbManifest, items: reorderedItems }, null, 2)}\n`);

      simulateSplitRollback = true;
      const rb1 = await r7Mgr.restore([splitRbTrashId]);
      assert.equal(rb1.results[0].ok, false);
      assert.ok((rb1.results[0].splitPaths ?? []).includes(`brain/${splitRbId}`), "split rollback exposes location in splitPaths");
      const rbManifestAfter = await r7Trash.readManifest(splitRbTrashId);
      const rbBrainItem = rbManifestAfter.items.find((i) => i.rel === `brain/${splitRbId}`);
      assert.ok(rbBrainItem);
      assert.equal(rbBrainItem.restoredTo, undefined, "split rollback must NOT mark item restoredTo");
      assert.equal(await readFile(join(host.antigravity, "brain", splitRbId, "two.txt"), "utf8"), "file-two", "destination fragment preserved");
      assert.equal(await readFile(join(host.trash, splitRbTrashId, "payload", rbBrainItem.stored, "one.txt"), "utf8"), "file-one", "Trash fragment preserved");

      // #5: Two cache-variants of output=50 in full log must NEVER cover output=50 + output=55 in damaged compact!
      const agyHost = await makeHost("round7-reused-variants");
      try {
        const variantId = randomUUID();
        const baseStep6 = {
          step_index: 6,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-11-30T23:30:10.000Z",
          model: "gemini-4-neon",
          input_tokens: 0,
          cache_read_tokens: 0,
          output_tokens: 50,
          content: "Variant A",
        };
        await writeFileDeep(join(agyHost.antigravity, "conversations", `${variantId}.db`), "variant-db");
        await writeFileDeep(
          join(agyHost.antigravity, "brain", variantId, ".system_generated", "logs", "transcript.jsonl"),
          [
            JSON.stringify(baseStep6),
            JSON.stringify({ ...baseStep6, output_tokens: 55, content: "Variant B" }),
            "{corrupted-tail",
          ].join("\n") + "\n",
        );
        await writeFileDeep(
          join(agyHost.antigravity, "brain", variantId, ".system_generated", "logs", "transcript_full.jsonl"),
          [
            JSON.stringify(baseStep6),
            JSON.stringify({ ...baseStep6, cache_read_tokens: 10, content: "Variant A cache enriched" }),
          ].join("\n") + "\n",
        );
        const varMgr = manager(agyHost);
        const varList = ListOutputSchema.parse(await varMgr.list(query({ provider: "antigravity" })));
        const varItem = varList.items.find((i) => i.sessionId === variantId);
        assert.ok(varItem);
        const varDetail = DetailOutputSchema.parse(await varMgr.detail(varItem.key));
        assert.equal(varDetail.telemetry?.stats.requests, 2, "retains damaged compact when full only has cache-variants of output=50");
        assert.equal(varDetail.telemetry?.stats.tokens.total, 105, "preserves output=50 + output=55 (105 tokens) instead of switching to two output=50 variants");
      } finally {
        await agyHost.cleanup();
      }
    } finally {
      await host.cleanup();
    }
  });

  it("enforces O_NOFOLLOW verification, checks inventory when Trash payload is gone, protects incomplete sibling fragments, supersedes obsolete restoredTo, and keeps distinct Antigravity request_id/gen_ref rows separate", async () => {
    const host = await makeHost("round8-hardening");
    try {
      const sha = (text: string) => createHash("sha256").update(text).digest("hex");

      // #3: Symlink swap at destination with identical bytes is rejected by O_NOFOLLOW regular-file verification
      const symId = randomUUID();
      const symTrashId = "1700000000101-abcdef123456";
      const outsideTarget = join(host.base, "outside-secret.txt");
      await writeFileDeep(outsideTarget, "identical-secret-bytes");
      await writeFileDeep(join(host.trash, symTrashId, "payload", "0", "memo.txt"), "identical-secret-bytes");
      await mkdir(join(host.antigravity, "brain", symId), { recursive: true });
      await symlink(outsideTarget, join(host.antigravity, "brain", symId, "memo.txt"));
      await writeFileDeep(
        join(host.trash, symTrashId, "manifest.json"),
        JSON.stringify({
          version: 2,
          provider: "antigravity",
          trashId: symTrashId,
          status: "complete",
          key: sessionKey(host.antigravityRoot.id, "conversations", symId, "antigravity"),
          sessionId: symId,
          title: "Symlink swap test",
          cwd: "",
          rootPath: host.antigravityRoot.real,
          projectDir: "conversations",
          deletedAt: "2026-11-30T23:30:00.000Z",
          items: [
            {
              rel: `brain/${symId}`,
              kind: "brain-dir",
              bytes: 22,
              stored: "0",
              restoredTo: `brain/${symId}`,
              payloadInventory: [
                { rel: "", kind: "dir", size: 0 },
                { rel: "memo.txt", kind: "file", size: 22, sha256: sha("identical-secret-bytes") },
              ],
            },
          ],
          indexEntries: [],
        }),
      );

      // #4: Trash payload is already gone (!fromExists), yet destination was emptied -> MUST fail inventory check & keep journal!
      const goneId = randomUUID();
      const goneTrashId = "1700000000102-abcdef123456";
      await mkdir(join(host.antigravity, "brain", goneId), { recursive: true });
      await writeFileDeep(
        join(host.trash, goneTrashId, "manifest.json"),
        JSON.stringify({
          version: 2,
          provider: "antigravity",
          trashId: goneTrashId,
          status: "complete",
          key: sessionKey(host.antigravityRoot.id, "conversations", goneId, "antigravity"),
          sessionId: goneId,
          title: "Gone payload inventory test",
          cwd: "",
          rootPath: host.antigravityRoot.real,
          projectDir: "conversations",
          deletedAt: "2026-11-30T23:31:00.000Z",
          items: [
            {
              rel: `brain/${goneId}`,
              kind: "brain-dir",
              bytes: 12,
              stored: "0",
              restoredTo: `brain/${goneId}`,
              payloadInventory: [
                { rel: "", kind: "dir", size: 0 },
                { rel: "memo.txt", kind: "file", size: 12, sha256: sha("missing-data") },
              ],
            },
          ],
          indexEntries: [],
        }),
      );

      // #5: Partial sibling fragment (only b.txt survives in Trash while inventory expects a.txt + b.txt)
      // fails full-inventory verification -> preserves recovery journal & returns splitPaths!
      const fragId = randomUUID();
      const fragTrashId = "1700000000103-abcdef123456";
      await writeFileDeep(join(host.antigravity, "brain", fragId, "tampered.txt"), "modified-dest");
      await writeFileDeep(join(host.trash, fragTrashId, "payload", "0", "b.txt"), "part-b");
      await writeFileDeep(
        join(host.trash, fragTrashId, "manifest.json"),
        JSON.stringify({
          version: 2,
          provider: "antigravity",
          trashId: fragTrashId,
          status: "pending",
          key: sessionKey(host.antigravityRoot.id, "conversations", fragId, "antigravity"),
          sessionId: fragId,
          title: "Partial sibling fragment test",
          cwd: "",
          rootPath: host.antigravityRoot.real,
          projectDir: "conversations",
          deletedAt: "2026-11-30T23:32:00.000Z",
          items: [
            {
              rel: `brain/${fragId}`,
              kind: "brain-dir",
              bytes: 12,
              stored: "0",
              pendingRestoreTo: `brain/${fragId}`,
              payloadInventory: [
                { rel: "", kind: "dir", size: 0 },
                { rel: "a.txt", kind: "file", size: 6, sha256: sha("part-a") },
                { rel: "b.txt", kind: "file", size: 6, sha256: sha("part-b") },
              ],
            },
          ],
          indexEntries: [],
        }),
      );

      // #6: Recording a new sibling restore target atomically supersedes any obsolete prior `restoredTo`
      const supId = randomUUID();
      const supTrashId = "1700000000104-abcdef123456";
      await writeFileDeep(join(host.antigravity, "brain", supId, "memo.txt"), "obsolete-modified-dest");
      await writeFileDeep(join(host.trash, supTrashId, "payload", "0", "memo.txt"), "intact-superseded-data");
      await writeFileDeep(
        join(host.trash, supTrashId, "manifest.json"),
        JSON.stringify({
          version: 2,
          provider: "antigravity",
          trashId: supTrashId,
          status: "pending",
          key: sessionKey(host.antigravityRoot.id, "conversations", supId, "antigravity"),
          sessionId: supId,
          title: "Supersede restoredTo test",
          cwd: "",
          rootPath: host.antigravityRoot.real,
          projectDir: "conversations",
          deletedAt: "2026-11-30T23:33:00.000Z",
          items: [
            {
              rel: `brain/${supId}`,
              kind: "brain-dir",
              bytes: 22,
              stored: "0",
              restoredTo: `brain/${supId}`,
              payloadInventory: [
                { rel: "", kind: "dir", size: 0 },
                { rel: "memo.txt", kind: "file", size: 22, sha256: sha("intact-superseded-data") },
              ],
            },
          ],
          indexEntries: [],
        }),
      );

      let failSupCleanup = true;
      let failSupPostWrite = true;
      class Round8Trash extends Trash {
        protected override async moveItem(source: string, target: string): Promise<void> {
          if (failSupCleanup && source.startsWith(host.trash) && target.includes(`${supId}.recovered-`)) {
            await cp(source, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
            throw new MoveCleanupError(Object.assign(new Error("EBUSY cleaning superseded Trash copy"), { code: "EBUSY" }), true);
          }
          await movePath(source, target);
        }
        protected override async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
          if (trashId === supTrashId && failSupPostWrite && manifest.items.some((item) => Boolean(item.restoredTo))) {
            throw Object.assign(new Error("ENOSPC post-publish write"), { code: "ENOSPC" });
          }
          await super.writeManifest(trashId, manifest);
        }
      }

      const r8Trash = new Round8Trash(host.trash);
      const r8Mgr = manager(host, { trash: r8Trash });

      // Assert #3: Direct O_NOFOLLOW check rejects symlink before any read, AND restore rejects symlink swap
      const symLinkFile = join(host.antigravity, "brain", symId, "memo.txt");
      await assert.rejects(
        () => openRegularReadNoFollow(symLinkFile),
        (err: unknown) => {
          const code = (err as NodeJS.ErrnoException)?.code;
          const name = (err as Error)?.name;
          return code === "ELOOP" || code === "EMLINK" || name === "OperationError";
        },
      );
      const symRes = await r8Mgr.restore([symTrashId]);
      assert.equal(symRes.results[0].ok, false);
      assert.equal(symRes.results[0].reason, "conflict");
      assert.equal(await exists(join(host.trash, symTrashId, "payload", "0", "memo.txt")), true);

      // Assert #1: Retained journaled `claimName` in manifest reconciles against payloadInventory before rm(entryDir)
      const claimId = randomUUID();
      const claimTrashId = "1700000000105-abcdef123456";
      await writeFileDeep(join(host.antigravity, "brain", claimId, "memo.txt"), "claimed-intact-bytes");
      await writeFileDeep(join(host.trash, claimTrashId, "payload", ".sm-claim-0-abc123", "memo.txt"), "claimed-intact-bytes");
      await writeFileDeep(
        join(host.trash, claimTrashId, "manifest.json"),
        JSON.stringify({
          version: 2,
          provider: "antigravity",
          trashId: claimTrashId,
          status: "complete",
          key: sessionKey(host.antigravityRoot.id, "conversations", claimId, "antigravity"),
          sessionId: claimId,
          title: "Retained claim reconcile",
          cwd: "",
          rootPath: host.antigravityRoot.real,
          projectDir: "conversations",
          deletedAt: "2026-11-30T23:34:00.000Z",
          items: [
            {
              rel: `brain/${claimId}`,
              kind: "brain-dir",
              bytes: 20,
              stored: "0",
              claimName: ".sm-claim-0-abc123",
              pendingRestoreTo: `brain/${claimId}`,
              payloadInventory: [
                { rel: "", kind: "dir", size: 0 },
                { rel: "memo.txt", kind: "file", size: 20, sha256: sha("claimed-intact-bytes") },
              ],
            },
          ],
          indexEntries: [],
        }),
      );
      const claimRes = await r8Mgr.restore([claimTrashId]);
      assert.equal(claimRes.results[0].ok, true, "retained claimName reconciles cleanly when destination matches inventory");
      assert.equal(await exists(join(host.trash, claimTrashId)), false);

      // Assert #4: Gone Trash payload + emptied destination fails inventory check and preserves journal
      const goneRes = await r8Mgr.restore([goneTrashId]);
      assert.equal(goneRes.results[0].ok, false);
      assert.equal(goneRes.results[0].reason, "conflict");
      assert.ok((goneRes.results[0].splitPaths ?? []).includes(`brain/${goneId}`));
      assert.equal(await exists(join(host.trash, goneTrashId, "manifest.json")), true, "recovery journal preserved on mismatch");

      // Assert #5 (Post-Round-8 #3): Incomplete Trash fragment is NOT moved to a sibling and does NOT supersede prior target
      const fragRes = await r8Mgr.restore([fragTrashId]);
      assert.equal(fragRes.results[0].ok, false);
      assert.equal(fragRes.results[0].reason, "conflict");
      const fragSplit = fragRes.results[0].splitPaths ?? [];
      assert.ok(fragSplit.includes(`brain/${fragId}`), "prior destination reported in splitPaths");
      assert.ok(fragSplit.includes("payload/0"), "surviving Trash fragment reported in splitPaths");
      assert.equal(
        await exists(join(host.antigravity, "brain", `${fragId}.recovered-${fragTrashId}`)),
        false,
        "partial fragment is never moved to a sibling",
      );
      assert.equal(
        await readFile(join(host.trash, fragTrashId, "payload", "0", "b.txt"), "utf8"),
        "part-b",
        "surviving fragment remains safely in Trash",
      );
      assert.equal(await exists(join(host.trash, fragTrashId, "manifest.json")), true, "incomplete fragment keeps journal intact");
      const fragManifest = await r8Trash.readManifest(fragTrashId);
      assert.equal(fragManifest.items[0].pendingRestoreTo, `brain/${fragId}`, "prior target is not superseded");
      assert.equal(fragManifest.items[0].restoredTo, undefined, "incomplete fragment is never marked restoredTo");

      // Assert #6: New sibling pendingRestoreTo atomically supersedes obsolete prior restoredTo
      const sup1 = await r8Mgr.restore([supTrashId]);
      assert.equal(sup1.results[0].ok, false);
      assert.equal(sup1.results[0].reason, "io_error");
      const supManifest = await r8Trash.readManifest(supTrashId);
      assert.equal(supManifest.items[0].restoredTo, undefined, "obsolete prior restoredTo atomically cleared");
      assert.ok(supManifest.items[0].pendingRestoreTo?.startsWith(`brain/${supId}.recovered-`), "single authoritative sibling target persisted");
      const expectedSibling = supManifest.items[0].pendingRestoreTo!;

      failSupCleanup = false;
      failSupPostWrite = false;
      const sup2 = await r8Mgr.restore([supTrashId]);
      assert.equal(sup2.results[0].ok, true, "retry reconciles strictly against superseded sibling destination");
      assert.deepEqual(sup2.results[0].recoveredPaths, [expectedSibling]);
      assert.equal(await readFile(join(host.antigravity, expectedSibling, "memo.txt"), "utf8"), "intact-superseded-data");
      assert.equal(await readFile(join(host.antigravity, "brain", supId, "memo.txt"), "utf8"), "obsolete-modified-dest");

      // #7: Distinct Antigravity request_id / gen_ref with identical step/timestamp/tokens are not collapsed,
      // while exact duplicate request_id frames still deduplicate to 1
      const idHost = await makeHost("round8-agy-provider-ids");
      try {
        const providerIdSession = randomUUID();
        const reqAlpha = {
          step_index: 5,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-11-30T23:40:00.000Z",
          model: "gemini-4-neon",
          request_id: "req-alpha",
          input_tokens: 20,
          output_tokens: 10,
          content: "Alpha",
        };
        const genRef11 = {
          step_index: 6,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-11-30T23:40:10.000Z",
          model: "gemini-4-neon",
          gen_ref: 11,
          input_tokens: 20,
          output_tokens: 10,
          content: "Gen 11",
        };
        const noStepWithReqId = {
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-11-30T23:40:20.000Z",
          model: "gemini-4-neon",
          request_id: "req-no-step",
          input_tokens: 20,
          output_tokens: 10,
          content: "No step index",
        };
        await writeFileDeep(join(idHost.antigravity, "conversations", `${providerIdSession}.db`), "provider-id-db");
        await writeFileDeep(
          join(idHost.antigravity, "brain", providerIdSession, ".system_generated", "logs", "transcript.jsonl"),
          [
            reqAlpha,
            reqAlpha, // exact duplicate -> deduplicates to 1
            { ...reqAlpha, request_id: "req-beta" }, // distinct request_id, identical step/ts/tokens -> preserved
            genRef11,
            { ...genRef11, gen_ref: 12 }, // distinct gen_ref, identical step/ts/tokens -> preserved
            noStepWithReqId,
            noStepWithReqId, // missing step_index with provider request_id -> still deduplicates to 1 (no line-index split)
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );
        const idMgr = manager(idHost);
        const idList = ListOutputSchema.parse(await idMgr.list(query({ provider: "antigravity" })));
        const idItem = idList.items.find((i) => i.sessionId === providerIdSession);
        assert.ok(idItem);
        const idDetail = DetailOutputSchema.parse(await idMgr.detail(idItem.key));
        assert.equal(idDetail.telemetry?.stats.requests, 5, "distinct request_id/gen_ref rows stay separate while exact duplicates (with or without step_index) dedup");
        assert.equal(idDetail.telemetry?.stats.tokens.total, 150);
      } finally {
        await idHost.cleanup();
      }
    } finally {
      await host.cleanup();
    }
  });

  it("refreshes catalog on-demand (debounced) when detail() or conversation() misses a brand-new live session", async () => {
    const host = await makeHost("detail-miss-refresh");
    try {
      const key = (sessionId: string, project = PROJECT) => sessionKey(host.root.id, project, sessionId, "claude");
      const initialId = randomUUID();
      await writeTranscript(host, PROJECT, initialId, [user(initialId, "Initial session", { cwd: "/work/app" }), assistant(initialId, "Ready")]);

      let nowMs = 1_750_000_000_000;
      let rootsCalls = 0;
      const m = new SessionManager({
        paseoHome: host.paseo,
        trashDir: host.trash,
        now: () => nowMs,
        alive: () => false,
        roots: async () => {
          rootsCalls += 1;
          return host.roots;
        },
      });

      // 1. Warm the catalog with the initial session (scan #1).
      const firstList = await m.list(query());
      assert.equal(firstList.total, 1);
      assert.equal(rootsCalls, 1);

      // 2. A brand-new live session appears on disk; agentTelemetry discovers its sessionKey without scanning.
      const brandNewId = randomUUID();
      await writeTranscript(host, PROJECT, brandNewId, [
        user(brandNewId, "Brand new live prompt", { cwd: "/work/app" }),
        assistant(brandNewId, "Brand new live reply"),
      ]);
      const telemetry = await m.agentTelemetry(
        AgentTelemetryInputSchema.parse({ provider: "claude", sessionId: brandNewId, cwd: "/work/app" }),
      );
      assert.equal(telemetry.found, true);
      assert.equal(telemetry.sessionKey, key(brandNewId));
      assert.equal(m.lookupCatalogSession("claude", brandNewId, "/work/app"), null, "brand-new session is not yet in cached catalog");
      const rootsBeforeDetail = rootsCalls;

      // 3. Clicking "Open Session Manager" immediately resolves detail() AND conversation() via one debounced refresh!
      const [detailOut, convOut] = await Promise.all([
        m.detail(key(brandNewId)),
        m.conversation(ConversationInputSchema.parse({ key: key(brandNewId), limit: 10 })),
      ]);
      assert.equal(DetailOutputSchema.parse(detailOut).session.sessionId, brandNewId);
      assert.equal(convOut.totalTurns, 2);
      assert.equal(rootsCalls, rootsBeforeDetail + 1, "concurrent detail() + conversation() join a single on-demand refresh");

      // 4. Missing bogus keys within the 1.5s debounce window do NOT trigger extra full scans.
      await assert.rejects(() => m.detail(key(randomUUID())), /not_found/);
      await assert.rejects(() => m.detail(key(randomUUID())), /not_found/);
      assert.equal(rootsCalls, rootsBeforeDetail + 1, "miss refreshes are debounced within 1.5s");

      // 5. Once 2s elapse past the debounce window, another newly created session resolves cleanly on detail()!
      nowMs += 2_000;
      const laterId = randomUUID();
      await writeTranscript(host, PROJECT, laterId, [
        user(laterId, "Later live session", { cwd: "/work/app" }),
        assistant(laterId, "Later reply"),
      ]);
      const laterDetail = DetailOutputSchema.parse(await m.detail(key(laterId)));
      assert.equal(laterDetail.session.sessionId, laterId);
      assert.equal(rootsCalls, rootsBeforeDetail + 2);
    } finally {
      await host.cleanup();
    }
  });
});

describe("Cascade delete session trees for archived Paseo agents", () => {
  async function ageTree(targetPath: string, seconds = 3600): Promise<void> {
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
  }

  async function ageAgySession(host: FakeHost, id: string, options: { keepDbFresh?: boolean } = {}): Promise<void> {
    if (!options.keepDbFresh) {
      await ageTree(join(host.antigravity, "conversations", `${id}.db`));
    }
    await ageTree(join(host.antigravity, "brain", id));
    await ageTree(join(host.antigravity, "annotations", `${id}.pbtxt`));
    await ageTree(join(host.antigravity, "presence", `${id}.lock`));
  }

  it("cascades Claude Code root (<60s) + embedded subagents + legacy + idle standalone child while protecting fresh standalone child", async () => {
    const host = await makeHost("cascade-claude");
    try {
      const rootId = await writeFullSession(host, PROJECT, randomUUID(), "Main Claude task");
      const keepId = await writeFullSession(host, PROJECT, randomUUID(), "Keep unrelated Claude task");
      const sentinels = await writeSentinels(host, PROJECT);
      const beforeSentinels = await digest(sentinels);

      // Additional per-session artifacts: tasks/<id>/, legacy agent-*.jsonl, idle + fresh standalone cross-project children, and sessions-index.json
      await writeFileDeep(join(host.claude, "tasks", rootId, "task-1.json"), JSON.stringify({ id: "task-1", status: "done" }));
      await writeFileDeep(
        join(host.claude, "projects", PROJECT, "agent-legacy77.jsonl"),
        `${JSON.stringify(user(rootId, "legacy worker", { isSidechain: true }))}\n`,
      );
      const orphanChildPath = join(host.claude, "projects", OTHER, "agent-standalone88.jsonl");
      await writeFileDeep(
        orphanChildPath,
        `${JSON.stringify(user(rootId, "cross-project idle standalone subagent", { isSidechain: true, cwd: "/work/other" }))}\n`,
      );
      await age(orphanChildPath, 300);
      const freshChildPath = join(host.claude, "projects", OTHER, "agent-standalone99.jsonl");
      await writeFileDeep(
        freshChildPath,
        `${JSON.stringify(user(rootId, "cross-project fresh standalone subagent", { isSidechain: true, cwd: "/work/other" }))}\n`,
      );
      const indexPath = join(host.claude, "projects", PROJECT, "sessions-index.json");
      await writeFileDeep(
        indexPath,
        JSON.stringify({
          version: 1,
          originalPath: "/work/app",
          entries: [
            { sessionId: rootId, summary: "Main Claude task" },
            { sessionId: keepId, summary: "Keep unrelated Claude task" },
          ],
        }),
      );

      // Recent guard is active (60s): root is freshly written (<60s), orphanChild is idle (>60s), freshChild is <60s.
      const m = manager(host, { recentMs: 60_000 });
      await m.list(query({ provider: "claude" }));

      // Verify tree stats include 1 root + 2 embedded (subagents/agent-a1 + agent-legacy77) + 2 standalone children = 5 total (4 subagents).
      const stats = await m.lookupCatalogTreeStats("claude", rootId, "/work/app");
      assert.equal(stats.key, sessionKey(host.root.id, PROJECT, rootId, "claude"));
      assert.equal(stats.provider, "claude");
      assert.equal(stats.linkedSessionCount, 5);
      assert.equal(stats.linkedSubagentCount, 4);
      assert.equal(stats.hasSwarm, false);

      // Regular previewDelete STILL blocks root on "recent".
      const regularPreview = await m.previewDelete([stats.key!]);
      assert.equal(regularPreview.items[0].blocked, "recent");

      // Cascade delete bypasses `recentlyWritten` ONLY on root, cleans up idle child, and PROTECTS fresh standalone child!
      const cleanup = PaseoAgentSessionCleanupSchema.parse(
        await m.deleteSessionTreeForAgent({ provider: "claude", sessionId: rootId, cwd: "/work/app" }),
      );
      const { resolvedSessionKey: claudeRootKey, resolvedSessionKeys: claudeTreeKeys, ...claudeCounts } = cleanup;
      assert.equal(claudeRootKey, stats.key);
      assert.equal(claudeTreeKeys.length, 5);
      assert.deepEqual(claudeCounts, {
        matchedCount: 5,
        deletedCount: 4,
        embeddedCount: 2,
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
      });

      // Verify root, embedded subagents, idle standalone child, and artifacts were moved out; fresh child stayed protected.
      assert.equal(await exists(join(host.claude, "projects", PROJECT, `${rootId}.jsonl`)), false);
      assert.equal(await exists(join(host.claude, "projects", PROJECT, rootId)), false);
      assert.equal(await exists(join(host.claude, "projects", PROJECT, "agent-legacy77.jsonl")), false);
      assert.equal(await exists(orphanChildPath), false);
      assert.equal(await exists(freshChildPath), true);
      assert.equal(await exists(join(host.claude, "todos", `${rootId}-agent-${rootId}.json`)), false);
      assert.equal(await exists(join(host.claude, "file-history", rootId)), false);
      assert.equal(await exists(join(host.claude, "session-env", rootId)), false);
      assert.equal(await exists(join(host.claude, "debug", `${rootId}.txt`)), false);
      assert.equal(await exists(join(host.claude, "tasks", rootId)), false);

      // Unrelated session, sessions-index.json survivor, and sentinels stay untouched.
      assert.equal(await exists(join(host.claude, "projects", PROJECT, `${keepId}.jsonl`)), true);
      const indexAfter = JSON.parse(await readFile(indexPath, "utf8")) as { entries: { sessionId: string }[] };
      assert.deepEqual(indexAfter.entries.map((e) => e.sessionId), [keepId]);
      assert.equal(await digest(sentinels), beforeSentinels);

      // Trash entries are valid and restorable.
      const trash = await m.listTrash();
      assert.equal(trash.entries.length, 2);
      const restored = await m.restore(trash.entries.map((e) => e.trashId));
      assert.ok(restored.results.every((r) => r.ok));
      assert.equal(await exists(join(host.claude, "projects", PROJECT, `${rootId}.jsonl`)), true);
      assert.equal(await exists(join(host.claude, "projects", PROJECT, rootId, "subagents", "agent-a1.jsonl")), true);
      assert.equal(await exists(orphanChildPath), true);
    } finally {
      await host.cleanup();
    }
  });

  it("cleans up archived Codex root (<60s) without active lock + idle subagents, while protecting active/fresh Codex forks and fresh writer locks", async () => {
    const host = await makeHost("cascade-codex");
    try {
      const root = await writeFullCodexSession(host, { cwd: "/work/codex-app", title: "Root Codex thread" });
      const lockedRoot = await writeFullCodexSession(host, { cwd: "/work/codex-app", title: "Locked Codex root" });
      const keep = await writeFullCodexSession(host, { cwd: "/work/codex-app", title: "Keep Codex thread" });
      const subId = randomUUID();
      const grandId = randomUUID();
      const freshForkId = randomUUID();
      const lockedForkId = randomUUID();

      const writeCodexChild = async (id: string, payload: Record<string, unknown>, prompt: string, ageIdle: boolean) => {
        const rollout = join(host.codex, "sessions/2026/11/25", `rollout-2026-11-25T08-00-00-${id}.jsonl`);
        const capPath = join(host.codex, "tui-thread-reference-capabilities", id);
        const snapPath = join(host.codex, "shell_snapshots", `${id}.99.sh`);
        await writeFileDeep(
          rollout,
          [
            { timestamp: "2026-11-25T08:00:00.000Z", type: "session_meta", payload: { id, cwd: "/work/codex-app", ...payload } },
            { timestamp: "2026-11-25T08:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] } },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );
        await writeFileDeep(capPath, "");
        await writeFileDeep(snapPath, "export PATH=/usr/bin\n");
        if (ageIdle) {
          await age(rollout, 300);
          await age(capPath, 300);
          await age(snapPath, 300);
        }
        return rollout;
      };

      const subRollout = await writeCodexChild(
        subId,
        { source: { subagent: { thread_spawn: { parent_thread_id: root.sessionId, depth: 1, agent_nickname: "Euler" } } } },
        "Audit module A",
        true,
      );
      const grandRollout = await writeCodexChild(
        grandId,
        { source: { subagent: { thread_spawn: { parent_thread_id: subId, depth: 2, agent_nickname: "Gauss" } } } },
        "Verify edge case in module A",
        true,
      );
      // Fork #1: freshly written rollout (<60s), no writer lock -> MUST be protected by descendant `recentlyWritten`.
      const freshForkRollout = await writeCodexChild(
        freshForkId,
        { forked_from_id: root.sessionId },
        "Active standalone fork (fresh write)",
        false,
      );
      // Fork #2: aged rollout (>60s) WITH an AGED writer lock (1h old) -> MUST STILL be blocked because Codex holds OS flock without updating mtime!
      const lockedForkRollout = await writeCodexChild(
        lockedForkId,
        { forked_from_id: root.sessionId },
        "Active standalone fork (aged writer lock)",
        true,
      );
      const lockedForkLockPath = join(host.codex, "thread-writer-locks", `${lockedForkId}.lock`);
      await writeFileDeep(lockedForkLockPath, "");
      await age(lockedForkLockPath, 3600);

      // Unlocked archived `root` has NO `.lock` file (Codex removes it on clean close) and cleans up <60s;
      // `lockedRoot` WITH an aged `.lock` file MUST STILL be blocked even though it is the archived root!
      const lockedRootLockPath = join(host.codex, "thread-writer-locks", `${lockedRoot.sessionId}.lock`);
      await writeFileDeep(lockedRootLockPath, "");
      await age(lockedRootLockPath, 3600);

      const indexPath = join(host.codex, "session_index.jsonl");
      await writeFileDeep(
        indexPath,
        [
          { id: root.sessionId, thread_name: "Root Codex thread" },
          { id: lockedRoot.sessionId, thread_name: "Locked Codex root" },
          { id: subId, thread_name: "Euler" },
          { id: grandId, thread_name: "Gauss" },
          { id: freshForkId, thread_name: "Fresh Fork" },
          { id: lockedForkId, thread_name: "Locked Fork" },
          { id: keep.sessionId, thread_name: "Keep Codex thread" },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      const m = manager(host, { recentMs: 60_000 });
      await m.list(query({ provider: "codex" }));

      const stats = await m.lookupCatalogTreeStats("codex", root.sessionId, "/work/codex-app");
      assert.equal(stats.provider, "codex");
      assert.equal(stats.linkedSessionCount, 5); // root + sub + grand + freshFork + lockedFork
      assert.equal(stats.linkedSubagentCount, 4);
      assert.equal(stats.hasSwarm, false);

      // (a) Archived root with no active writer lock cleans up immediately (<60s) + idle subagents;
      // (b) BOTH standalone forks (fresh rollout write AND fresh writer lock) are blocked & protected!
      const cleanup = PaseoAgentSessionCleanupSchema.parse(
        await m.deleteSessionTreeForAgent({ provider: "codex", sessionId: root.sessionId, cwd: "/work/codex-app" }),
      );
      const { resolvedSessionKey: codexRootResKey, resolvedSessionKeys: codexTreeKeys, ...codexCounts } = cleanup;
      assert.equal(codexRootResKey, stats.key);
      assert.equal(codexTreeKeys.length, 5);
      assert.deepEqual(codexCounts, {
        matchedCount: 5,
        deletedCount: 3,
        embeddedCount: 0,
        blockedCount: 2,
        failedCount: 0,
        trashedAny: true,
        partialTrash: false,
        timedOut: false,
        planChangedCount: 0,
        ambiguousRoot: false,
        notFound: false,
        invalidSessionId: false,
        skippedReason: null,
      });

      for (const path of [root.rolloutPath, subRollout, grandRollout]) {
        assert.equal(await exists(path), false);
      }
      assert.equal(await exists(freshForkRollout), true);
      assert.equal(await exists(lockedForkRollout), true);
      assert.equal(await exists(join(host.codex, "shell_snapshots", `${grandId}.99.sh`)), false);
      assert.equal(await exists(join(host.codex, "tui-thread-reference-capabilities", subId)), false);
      assert.equal(await exists(keep.rolloutPath), true);

      // (c) Root WITH a fresh writer lock is ALSO protected (skipRecentGuard never disables writer-lock check!).
      const lockedRootCleanup = PaseoAgentSessionCleanupSchema.parse(
        await m.deleteSessionTreeForAgent({ provider: "codex", sessionId: lockedRoot.sessionId, cwd: "/work/codex-app" }),
      );
      const lockedRootExpectedKey = sessionKey(host.codexRoot.id, lockedRoot.relDir, lockedRoot.sessionId, "codex");
      assert.deepEqual(lockedRootCleanup, {
        matchedCount: 1,
        deletedCount: 0,
        embeddedCount: 0,
        blockedCount: 1,
        failedCount: 0,
        trashedAny: false,
        partialTrash: false,
        timedOut: false,
        planChangedCount: 0,
        ambiguousRoot: false,
        notFound: false,
        invalidSessionId: false,
        skippedReason: null,
        resolvedSessionKey: lockedRootExpectedKey,
        resolvedSessionKeys: [lockedRootExpectedKey],
      });
      assert.equal(await exists(lockedRoot.rolloutPath), true);

      const keptLines = (await readFile(indexPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { id: string });
      assert.deepEqual(
        keptLines.map((l) => l.id).sort(),
        [lockedRoot.sessionId, freshForkId, lockedForkId, keep.sessionId].sort(),
      );
      assert.equal((await m.listTrash()).entries.length, 3);
    } finally {
      await host.cleanup();
    }
  });

  it("cascades Antigravity coordinator + subagents + verified members.json swarm workers, aligns preview with roster, protects running/presence-locked workers, and requires POSITIVE coordinator proof", async () => {
    const host = await makeHost("cascade-agy-swarm");
    try {
      const coordId = await writeFullAntigravitySession(host, { cwd: "/work/swarm", title: "Swarm Coordinator" });
      const linkedSubId = await writeFullAntigravitySession(host, { cwd: "/work/swarm", title: "Linked Subagent" });
      const unlinkedWorkerId = await writeFullAntigravitySession(host, { cwd: "/work/swarm", title: "Unlinked Swarm Worker" });
      const unlinkedWorkerChildId = await writeFullAntigravitySession(host, { cwd: "/work/swarm", title: "Unlinked Worker Child" });
      const runningSiblingId = await writeFullAntigravitySession(host, { cwd: "/work/swarm", title: "Running Sibling Worker" });
      const presenceLockedWorkerId = await writeFullAntigravitySession(host, { cwd: "/work/swarm", title: "Presence Locked Worker" });
      const deletedWorkerId = await writeFullAntigravitySession(host, { cwd: "/work/swarm", title: "Worker To Delete Alone" });
      const deletedWorkerChildId = await writeFullAntigravitySession(host, { cwd: "/work/swarm", title: "Deleted Worker Child" });
      // Standalone worker with NO parent pointer and a regular local `roster.json` lacking positive coordinator proof:
      const rogueWorkerId = await writeFullAntigravitySession(host, { cwd: "/work/swarm", title: "Rogue Unlinked Worker" });
      const innocentSiblingId = await writeFullAntigravitySession(host, { cwd: "/work/swarm", title: "Innocent Sibling" });
      // R2-LOW #1: Aged archived ROOT whose ONLY fresh file is `presence/<id>.lock` — proves root `skipRecentGuard` never bypasses presence lock!
      const presenceLockedRootId = await writeFullAntigravitySession(host, { cwd: "/work/swarm", title: "Presence Locked Archived Root" });

      // Write coordinator's `.system_generated/swarm/members.json` + `board.jsonl`
      const coordSwarmDir = join(host.antigravity, "brain", coordId, ".system_generated", "swarm");
      await writeFileDeep(
        join(coordSwarmDir, "members.json"),
        JSON.stringify({
          title: "Cascade Swarm",
          members: {
            coordinator: { conversation_id: coordId, role: "coordinator", phase: "STOPPED" },
            "unlinked-worker": { conversation_id: unlinkedWorkerId, role: "worker", phase: "STOPPED" },
            "running-sibling": { conversation_id: runningSiblingId, role: "worker", phase: "RUNNING" },
            "presence-worker": { conversation_id: presenceLockedWorkerId, role: "worker", phase: "STOPPED" },
            "solo-worker": { conversation_id: deletedWorkerId, role: "worker", phase: "STOPPED" },
          },
        }),
      );
      await writeFileDeep(
        join(coordSwarmDir, "board.jsonl"),
        `${JSON.stringify({ seq: 1, agent: "coordinator", kind: "brief", time: "2026-12-01 10:00:00", text: "Go" })}\n`,
      );

      // Negative Trap #1: Symlink inside deletedWorkerId's brain pointing to coordinator's members.json MUST be ignored.
      await mkdir(join(host.antigravity, "brain", deletedWorkerId, ".system_generated", "swarm"), { recursive: true });
      await symlink(
        join(coordSwarmDir, "members.json"),
        join(host.antigravity, "brain", deletedWorkerId, ".system_generated", "swarm", "members.json"),
      );

      // Negative Trap #2: Regular local `roster.json` on an unlinked worker with NO coordinator entry listing a sibling MUST seed ZERO external IDs!
      await writeFileDeep(
        join(host.antigravity, "brain", rogueWorkerId, ".system_generated", "swarm", "roster.json"),
        JSON.stringify({
          members: [
            { conversation_id: innocentSiblingId, role: "worker", phase: "STOPPED" },
          ],
        }),
      );

      const summariesDb = new DatabaseSync(join(host.antigravity, "conversation_summaries.db"));
      try {
        summariesDb.exec(`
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
        const ins = summariesDb.prepare(
          `INSERT INTO conversation_summaries
            (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, group_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        ins.run(coordId, "Swarm Coordinator", "Swarm Coordinator", 10, "2026-12-01 10:00:00+00:00", '["file:///work/swarm"]', "CASCADE_RUN_STATUS_IDLE", "default-cli-project", "", "", 0, 0, "");
        ins.run(linkedSubId, "Linked Subagent", "Linked Subagent", 3, "2026-12-01 10:01:00+00:00", '["file:///work/swarm"]', "CASCADE_RUN_STATUS_IDLE", "default-cli-project", "sub-helper", coordId, 1, 0, "");
        ins.run(unlinkedWorkerChildId, "Unlinked Worker Child", "Unlinked Worker Child", 2, "2026-12-01 10:02:00+00:00", '["file:///work/swarm"]', "CASCADE_RUN_STATUS_IDLE", "default-cli-project", "helper-sub", unlinkedWorkerId, 2, 0, "");
        ins.run(runningSiblingId, "Running Sibling Worker", "Running Sibling Worker", 5, "2026-12-01 10:03:00+00:00", '["file:///work/swarm"]', "CASCADE_RUN_STATUS_IDLE", "default-cli-project", "running-sibling", coordId, 1, 0, "swarm-alpha");
        ins.run(presenceLockedWorkerId, "Presence Locked Worker", "Presence Locked Worker", 4, "2026-12-01 10:03:30+00:00", '["file:///work/swarm"]', "CASCADE_RUN_STATUS_IDLE", "default-cli-project", "presence-worker", coordId, 1, 0, "swarm-alpha");
        ins.run(deletedWorkerId, "Worker To Delete Alone", "Worker To Delete Alone", 4, "2026-12-01 10:04:00+00:00", '["file:///work/swarm"]', "CASCADE_RUN_STATUS_IDLE", "default-cli-project", "solo-worker", coordId, 1, 0, "swarm-alpha");
        ins.run(deletedWorkerChildId, "Deleted Worker Child", "Deleted Worker Child", 2, "2026-12-01 10:05:00+00:00", '["file:///work/swarm"]', "CASCADE_RUN_STATUS_IDLE", "default-cli-project", "solo-sub", deletedWorkerId, 2, 0, "swarm-alpha");
      } finally {
        summariesDb.close();
      }

      // Age idle descendants & root presence locks (keep root `.db` fresh <60s to prove root-only recent bypass!).
      await ageAgySession(host, coordId, { keepDbFresh: true });
      await ageAgySession(host, linkedSubId);
      await ageAgySession(host, unlinkedWorkerId);
      await ageAgySession(host, unlinkedWorkerChildId);
      await ageAgySession(host, deletedWorkerId, { keepDbFresh: true });
      await ageAgySession(host, deletedWorkerChildId);
      await ageAgySession(host, rogueWorkerId, { keepDbFresh: true });
      await ageAgySession(host, innocentSiblingId);
      // Age `presenceLockedWorkerId` and `presenceLockedRootId` DB/brain/annotation, then touch ONLY `presence/<id>.lock` fresh (<60s)!
      await ageAgySession(host, presenceLockedWorkerId);
      await writeFileDeep(join(host.antigravity, "presence", `${presenceLockedWorkerId}.lock`), "");
      await ageAgySession(host, presenceLockedRootId);
      await writeFileDeep(join(host.antigravity, "presence", `${presenceLockedRootId}.lock`), "");

      const warmMgr = manager(host, { recentMs: 60_000 });
      await warmMgr.list(query({ provider: "antigravity" }));

      // R2-LOW #1: Aged archived ROOT with ONLY a fresh `presence/<id>.lock` MUST be blocked even on its own root!
      const presenceRootCleanup = PaseoAgentSessionCleanupSchema.parse(
        await warmMgr.deleteSessionTreeForAgent({ provider: "antigravity", sessionId: presenceLockedRootId, cwd: "/work/swarm" }),
      );
      const presenceRootKey = sessionKey(host.antigravityRoot.id, "conversations", presenceLockedRootId, "antigravity");
      assert.deepEqual(presenceRootCleanup, {
        matchedCount: 1,
        deletedCount: 0,
        embeddedCount: 0,
        blockedCount: 1,
        failedCount: 0,
        trashedAny: false,
        partialTrash: false,
        timedOut: false,
        planChangedCount: 0,
        ambiguousRoot: false,
        notFound: false,
        invalidSessionId: false,
        skippedReason: null,
        resolvedSessionKey: presenceRootKey,
        resolvedSessionKeys: [presenceRootKey],
      });
      assert.equal(await exists(join(host.antigravity, "conversations", `${presenceLockedRootId}.db`)), true);

      // R1-Bug #8: Preview `lookupCatalogTreeStats` uses the exact same coordinator-verified roster discovery (all 8 sessions!).
      const coordStats = await warmMgr.lookupCatalogTreeStats("antigravity", coordId, "/work/swarm");
      assert.equal(coordStats.hasSwarm, true);
      assert.equal(coordStats.linkedSessionCount, 8); // coord + linkedSub + unlinkedWorker + unlinkedWorkerChild + runningSibling + presenceLockedWorker + deletedWorker + deletedWorkerChild
      assert.equal(coordStats.linkedSubagentCount, 7);

      // R1-Bug #5: Regular local `roster.json` without positive coordinator proof seeds ZERO external IDs in preview AND delete!
      const rogueStats = await warmMgr.lookupCatalogTreeStats("antigravity", rogueWorkerId, "/work/swarm");
      assert.equal(rogueStats.linkedSessionCount, 1);
      assert.equal(rogueStats.linkedSubagentCount, 0);
      const rogueCleanup = PaseoAgentSessionCleanupSchema.parse(
        await warmMgr.deleteSessionTreeForAgent({ provider: "antigravity", sessionId: rogueWorkerId, cwd: "/work/swarm" }),
      );
      const rogueKey = sessionKey(host.antigravityRoot.id, "conversations", rogueWorkerId, "antigravity");
      assert.deepEqual(rogueCleanup, {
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
        resolvedSessionKey: rogueKey,
        resolvedSessionKeys: [rogueKey],
      });
      assert.equal(await exists(join(host.antigravity, "conversations", `${rogueWorkerId}.db`)), false);
      assert.equal(await exists(join(host.antigravity, "conversations", `${innocentSiblingId}.db`)), true);

      // CRITICAL NEGATIVE TEST: Deleting a swarm WORKER deletes ONLY that worker + its own child,
      // NEVER the coordinator or sibling workers (even with a symlinked members.json trap!).
      const workerCleanup = PaseoAgentSessionCleanupSchema.parse(
        await warmMgr.deleteSessionTreeForAgent({ provider: "antigravity", sessionId: deletedWorkerId, cwd: "/work/swarm" }),
      );
      const { resolvedSessionKey: workerResKey, resolvedSessionKeys: workerTreeKeys, ...workerCounts } = workerCleanup;
      assert.equal(workerResKey, sessionKey(host.antigravityRoot.id, "conversations", deletedWorkerId, "antigravity"));
      assert.equal(workerTreeKeys.length, 2);
      assert.deepEqual(workerCounts, {
        matchedCount: 2,
        deletedCount: 2,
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
      });
      assert.equal(await exists(join(host.antigravity, "conversations", `${deletedWorkerId}.db`)), false);
      assert.equal(await exists(join(host.antigravity, "conversations", `${deletedWorkerChildId}.db`)), false);
      assert.equal(await exists(join(host.antigravity, "conversations", `${coordId}.db`)), true);
      assert.equal(await exists(join(coordSwarmDir, "members.json")), true);
      assert.equal(await exists(join(host.antigravity, "conversations", `${linkedSubId}.db`)), true);
      assert.equal(await exists(join(host.antigravity, "conversations", `${unlinkedWorkerId}.db`)), true);
      assert.equal(await exists(join(host.antigravity, "conversations", `${unlinkedWorkerChildId}.db`)), true);
      assert.equal(await exists(join(host.antigravity, "conversations", `${runningSiblingId}.db`)), true);

      // Mark `runningSiblingId` as live via `.db-wal` so it stays protected alongside fresh `presenceLockedWorkerId`!
      await writeFileDeep(join(host.antigravity, "conversations", `${runningSiblingId}.db-wal`), "live-wal");

      // Cold-catalog manager (no prior list() scan!) + wrapped AGY `plugin:{...}` sessionId envelope.
      const coldMgr = manager(host, { recentMs: 60_000 });
      const coordCleanup = PaseoAgentSessionCleanupSchema.parse(
        await coldMgr.deleteSessionTreeForAgent({
          provider: "antigravity",
          sessionId: `plugin:{"version":1,"data":{"sessionId":"${coordId}"}}`,
          cwd: "/work/swarm",
        }),
      );
      // Matched: coord + linkedSub + unlinkedWorker + unlinkedWorkerChild + runningSibling (blocked) + presenceLockedWorker (blocked) = 6!
      const { resolvedSessionKey: coordResKey, resolvedSessionKeys: coordTreeKeys, ...coordCounts } = coordCleanup;
      assert.equal(coordResKey, sessionKey(host.antigravityRoot.id, "conversations", coordId, "antigravity"));
      assert.equal(coordTreeKeys.length, 6);
      assert.deepEqual(coordCounts, {
        matchedCount: 6,
        deletedCount: 4,
        embeddedCount: 0,
        blockedCount: 2,
        failedCount: 0,
        trashedAny: true,
        partialTrash: false,
        timedOut: false,
        planChangedCount: 0,
        ambiguousRoot: false,
        notFound: false,
        invalidSessionId: false,
        skippedReason: null,
      });
      assert.equal(await exists(join(host.antigravity, "conversations", `${coordId}.db`)), false);
      assert.equal(await exists(join(host.antigravity, "brain", coordId)), false);
      assert.equal(await exists(join(host.antigravity, "conversations", `${linkedSubId}.db`)), false);
      assert.equal(await exists(join(host.antigravity, "conversations", `${unlinkedWorkerId}.db`)), false);
      assert.equal(await exists(join(host.antigravity, "conversations", `${unlinkedWorkerChildId}.db`)), false);
      assert.equal(await exists(join(host.antigravity, "conversations", `${runningSiblingId}.db`)), true);
      assert.equal(await exists(join(host.antigravity, "conversations", `${runningSiblingId}.db-wal`)), true);
      assert.equal(await exists(join(host.antigravity, "conversations", `${presenceLockedWorkerId}.db`)), true);
    } finally {
      await host.cleanup();
    }
  });

  it("excludes only the deleted Paseo agent ID while still protecting live PIDs, other running agents, and older running agents hidden behind newer idle agents", async () => {
    const host = await makeHost("cascade-live-guards");
    try {
      const rootId = await writeFullSession(host, PROJECT, randomUUID(), "Root with excluded agent");
      const liveChildPath = join(host.claude, "projects", OTHER, "agent-live-child.jsonl");
      await writeFileDeep(
        liveChildPath,
        `${JSON.stringify(user(rootId, "live standalone child", { isSidechain: true, cwd: "/work/other" }))}\n`,
      );
      await age(liveChildPath, 300);
      // Deleted Paseo agent file still present on disk with running status should be ignored via `excludePaseoAgentId`.
      await writeFileDeep(
        join(host.paseo, "agents", "ws1", "ag-deleted-01.json"),
        JSON.stringify({
          id: "ag-deleted-01",
          provider: "claude",
          title: "Just deleted",
          lastStatus: "running",
          createdAt: "2026-12-01T10:00:00Z",
          persistence: { sessionId: rootId },
        }),
      );
      // Live native Claude process owns `agent-live-child`!
      await writeFileDeep(
        join(host.claude, "sessions", "7777.json"),
        JSON.stringify({ pid: 7777, sessionId: "agent-live-child", status: "busy" }),
      );

      // Separate session shared by BOTH the excluded agent AND another still-running Paseo agent MUST stay blocked!
      const sharedId = await writeFullSession(host, PROJECT, randomUUID(), "Shared session");
      await writeFileDeep(
        join(host.paseo, "agents", "ws1", "ag-deleted-02.json"),
        JSON.stringify({
          id: "ag-deleted-02",
          provider: "claude",
          title: "Excluded newer agent",
          lastStatus: "running",
          createdAt: "2026-12-01T12:00:00Z",
          persistence: { sessionId: sharedId },
        }),
      );
      await writeFileDeep(
        join(host.paseo, "agents", "ws1", "ag-other-live-03.json"),
        JSON.stringify({
          id: "ag-other-live-03",
          provider: "claude",
          title: "Other active agent",
          lastStatus: "running",
          createdAt: "2026-12-01T11:00:00Z",
          persistence: { sessionId: sharedId },
        }),
      );

      // R1-Bug #2 regression: older `running` + newer `idle` + third `archived` agent sharing the SAME native session MUST block & protect!
      const hiddenRunningId = await writeFullSession(host, PROJECT, randomUUID(), "Older running behind newer idle");
      await writeFileDeep(
        join(host.paseo, "agents", "ws1", "ag-older-running-04.json"),
        JSON.stringify({
          id: "ag-older-running-04",
          provider: "claude",
          title: "Older still-running agent",
          lastStatus: "running",
          createdAt: "2026-12-01T08:00:00Z",
          persistence: { sessionId: hiddenRunningId },
        }),
      );
      await writeFileDeep(
        join(host.paseo, "agents", "ws1", "ag-newer-idle-05.json"),
        JSON.stringify({
          id: "ag-newer-idle-05",
          provider: "claude",
          title: "Newer idle agent",
          lastStatus: "idle",
          createdAt: "2026-12-01T11:00:00Z",
          persistence: { sessionId: hiddenRunningId },
        }),
      );
      await writeFileDeep(
        join(host.paseo, "agents", "ws1", "ag-archived-del-06.json"),
        JSON.stringify({
          id: "ag-archived-del-06",
          provider: "claude",
          title: "Archived agent being deleted",
          lastStatus: "closed",
          archivedAt: "2026-12-01T12:00:00Z",
          createdAt: "2026-12-01T09:00:00Z",
          persistence: { sessionId: hiddenRunningId },
        }),
      );

      const m = manager(host, { alive: (pid) => pid === 7777, recentMs: 60_000 });
      const res1 = await m.deleteSessionTreeForAgent({
        provider: "claude",
        sessionId: rootId,
        cwd: "/work/app",
        excludePaseoAgentId: "ag-deleted-01",
      });
      const { resolvedSessionKey: res1Key, resolvedSessionKeys: res1Keys, ...res1Counts } = res1;
      assert.equal(res1Key, sessionKey(host.root.id, PROJECT, rootId, "claude"));
      assert.equal(res1Keys.length, 3);
      assert.deepEqual(res1Counts, {
        matchedCount: 3, // root + 1 embedded subagent + 1 live standalone child
        deletedCount: 2, // root + 1 embedded subagent deleted
        embeddedCount: 1,
        blockedCount: 1, // live PID child protected!
        failedCount: 0,
        trashedAny: true,
        partialTrash: false,
        timedOut: false,
        planChangedCount: 0,
        ambiguousRoot: false,
        notFound: false,
        invalidSessionId: false,
        skippedReason: null,
      });
      assert.equal(await exists(join(host.claude, "projects", PROJECT, `${rootId}.jsonl`)), false);
      assert.equal(await exists(liveChildPath), true);

      const res2 = await m.deleteSessionTreeForAgent({
        provider: "claude",
        sessionId: sharedId,
        cwd: "/work/app",
        excludePaseoAgentId: "ag-deleted-02",
      });
      const { resolvedSessionKey: res2Key, resolvedSessionKeys: res2Keys, ...res2Counts } = res2;
      assert.equal(res2Key, sessionKey(host.root.id, PROJECT, sharedId, "claude"));
      assert.equal(res2Keys.length, 2);
      assert.deepEqual(res2Counts, {
        matchedCount: 2, // sharedId + its embedded subagent
        deletedCount: 0,
        embeddedCount: 0,
        blockedCount: 2,
        failedCount: 0,
        trashedAny: false,
        partialTrash: false,
        timedOut: false,
        planChangedCount: 0,
        ambiguousRoot: false,
        notFound: false,
        invalidSessionId: false,
        skippedReason: null,
      });
      assert.equal(await exists(join(host.claude, "projects", PROJECT, `${sharedId}.jsonl`)), true);

      const res3 = await m.deleteSessionTreeForAgent({
        provider: "claude",
        sessionId: hiddenRunningId,
        cwd: "/work/app",
        excludePaseoAgentId: "ag-archived-del-06",
      });
      const { resolvedSessionKey: res3Key, resolvedSessionKeys: res3Keys, ...res3Counts } = res3;
      assert.equal(res3Key, sessionKey(host.root.id, PROJECT, hiddenRunningId, "claude"));
      assert.equal(res3Keys.length, 2);
      assert.deepEqual(res3Counts, {
        matchedCount: 2,
        deletedCount: 0,
        embeddedCount: 0,
        blockedCount: 2,
        failedCount: 0,
        trashedAny: false,
        partialTrash: false,
        timedOut: false,
        planChangedCount: 0,
        ambiguousRoot: false,
        notFound: false,
        invalidSessionId: false,
        skippedReason: null,
      });
      assert.equal(await exists(join(host.claude, "projects", PROJECT, `${hiddenRunningId}.jsonl`)), true);
    } finally {
      await host.cleanup();
    }
  });

  it("resolves multi-root Codex profiles & cwd accurately, never crosses provider roots on traversal, and refreshes catalog before cascade delete", async () => {
    const host = await makeHost("cascade-multi-root");
    try {
      const codexAltDir = join(host.base, "codex-alt");
      await mkdir(join(codexAltDir, "sessions"), { recursive: true });
      await mkdir(join(codexAltDir, "archived_sessions"), { recursive: true });
      const codexAltRoot: AgentRoot = {
        id: rootId(codexAltDir, "codex"),
        provider: "codex",
        path: codexAltDir,
        real: codexAltDir,
        isDefault: false,
        source: "paseo-provider",
        available: true,
      };
      await writeFileDeep(
        join(host.paseo, "config.json"),
        JSON.stringify({
          agents: {
            providers: {
              "codex-alt": { extends: "codex", env: { CODEX_HOME: codexAltDir } },
            },
          },
        }),
      );

      const writeRollout = async (
        rootDir: string,
        relDir: string,
        id: string,
        cwd: string,
        extraPayload: Record<string, unknown> = {},
      ) => {
        const filePath = join(rootDir, relDir, `rollout-2026-11-25T08-00-00-${id}.jsonl`);
        await writeFileDeep(
          filePath,
          [
            { timestamp: "2026-11-25T08:00:00.000Z", type: "session_meta", payload: { id, cwd, ...extraPayload } },
            { timestamp: "2026-11-25T08:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `Task ${id}` }] } },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n") + "\n",
        );
        return filePath;
      };

      // 1. R1-Bug #3: Same thread ID in two Codex roots (regular rollout at `/work/other` vs archived rollout at `/work/target`) -> MUST pick matching `cwd` copy!
      const dupCwdId = randomUUID();
      const dupRegularWrongCwd = await writeRollout(host.codex, "sessions/2026/11/25", dupCwdId, "/work/other");
      const dupArchivedMatchCwd = await writeRollout(codexAltDir, "archived_sessions", dupCwdId, "/work/target");

      // 2. R1-Bug #3: Same thread ID & same `cwd` in both roots, profile `codex-alt` (+100) MUST pick `codexAltRoot` even when archived!
      const dupProfileId = randomUUID();
      const profDefaultRegular = await writeRollout(host.codex, "sessions/2026/11/25", dupProfileId, "/work/same");
      const profAltArchived = await writeRollout(codexAltDir, "archived_sessions", dupProfileId, "/work/same");

      // 3. R1-Bug #4: Parent in root A, child with matching `parent_thread_id` in root B -> MUST NEVER cross roots!
      const rootAParentId = randomUUID();
      const rootAParentPath = await writeRollout(host.codex, "sessions/2026/11/25", rootAParentId, "/work/root-a");
      const rootBCrossChildId = randomUUID();
      const rootBCrossChildPath = await writeRollout(
        codexAltDir,
        "sessions/2026/11/25",
        rootBCrossChildId,
        "/work/root-a",
        { source: { subagent: { thread_spawn: { parent_thread_id: rootAParentId, depth: 1, agent_nickname: "Cross" } } } },
      );
      await age(rootBCrossChildPath, 300);

      // 4. R1-Bug #7: Fresh scan inside cascade delete discovers a newly written idle child even when catalog is <15s fresh!
      const freshScanRootId = randomUUID();
      const freshScanRootPath = await writeRollout(host.codex, "sessions/2026/11/25", freshScanRootId, "/work/fresh");

      // 5. R2-HIGH #1 (a): Explicit profile dir (`codex-alt`) missing its rollout MUST NOT fall back to trashing a same-ID session in default root!
      const missingInAltId = randomUUID();
      const defaultOnlyPath = await writeRollout(host.codex, "sessions/2026/11/25", missingInAltId, "/work/same");

      // 6. R2-HIGH #1 (b): Same sessionId in TWO roots with identical `cwd` and NO explicit profile MUST skip as `"ambiguous_root"`!
      const ambiguousId = randomUUID();
      const ambigRootAPath = await writeRollout(host.codex, "sessions/2026/11/25", ambiguousId, "/work/ambig");
      const ambigRootBPath = await writeRollout(codexAltDir, "sessions/2026/11/25", ambiguousId, "/work/ambig");

      const allRoots = [...host.roots, codexAltRoot];
      const m = manager(host, { roots: async () => allRoots, recentMs: 60_000 });
      await m.list(query({ provider: "codex" }));

      // Verify exact cwd, strict profile root, and ambiguity detection in `lookupCatalogTreeStats`.
      const cwdStats = await m.lookupCatalogTreeStats("codex", dupCwdId, "/work/target");
      assert.equal(cwdStats.key, sessionKey(codexAltRoot.id, "archived_sessions", dupCwdId, "codex"));
      const profStats = await m.lookupCatalogTreeStats("codex", dupProfileId, "/work/same", "codex-alt");
      assert.equal(profStats.key, sessionKey(codexAltRoot.id, "archived_sessions", dupProfileId, "codex"));
      const missingAltStats = await m.lookupCatalogTreeStats("codex", missingInAltId, "/work/same", "codex-alt", codexAltDir);
      assert.equal(missingAltStats.key, null);
      const ambigStats = await m.lookupCatalogTreeStats("codex", ambiguousId, "/work/ambig");
      assert.equal(ambigStats.key, null);
      assert.equal(ambigStats.ambiguousRoot, true);

      // Verify cross-root isolation in preview AND cascade delete.
      const isoStats = await m.lookupCatalogTreeStats("codex", rootAParentId, "/work/root-a");
      assert.equal(isoStats.linkedSessionCount, 1);
      assert.equal(isoStats.linkedSubagentCount, 0);

      // Write a brand-new idle subagent AFTER `list()` warmed the catalog (<15s stale window!).
      const lateSubId = randomUUID();
      const lateSubPath = await writeRollout(
        host.codex,
        "sessions/2026/11/25",
        lateSubId,
        "/work/fresh",
        { source: { subagent: { thread_spawn: { parent_thread_id: freshScanRootId, depth: 1, agent_nickname: "Late" } } } },
      );
      await age(lateSubPath, 300);

      // Delete all 6 targets in ONE batched call!
      const batchResults = await m.deleteSessionTreesForAgents([
        { provider: "codex", sessionId: dupCwdId, cwd: "/work/target" },
        { provider: "codex", providerProfile: "codex-alt", providerProfileDir: codexAltDir, sessionId: dupProfileId, cwd: "/work/same" },
        { provider: "codex", sessionId: rootAParentId, cwd: "/work/root-a" },
        { provider: "codex", sessionId: freshScanRootId, cwd: "/work/fresh" },
        { provider: "codex", providerProfile: "codex-alt", providerProfileDir: codexAltDir, sessionId: missingInAltId, cwd: "/work/same" },
        { provider: "codex", sessionId: ambiguousId, cwd: "/work/ambig" },
      ]);
      assert.equal(batchResults.length, 6);
      assert.equal(batchResults[0].deletedCount, 1);
      assert.equal(batchResults[0].trashedAny, true);
      assert.equal(batchResults[1].deletedCount, 1);
      assert.equal(batchResults[1].trashedAny, true);
      assert.equal(batchResults[2].matchedCount, 1);
      assert.equal(batchResults[2].deletedCount, 1);
      assert.equal(batchResults[3].matchedCount, 2); // root + lateSub discovered by fresh scan!
      assert.equal(batchResults[3].deletedCount, 2);
      assert.deepEqual(PaseoAgentSessionCleanupSchema.parse(batchResults[4]), {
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
      });
      assert.deepEqual(PaseoAgentSessionCleanupSchema.parse(batchResults[5]), {
        matchedCount: 0,
        deletedCount: 0,
        embeddedCount: 0,
        blockedCount: 0,
        failedCount: 0,
        trashedAny: false,
        partialTrash: false,
        timedOut: false,
        planChangedCount: 0,
        ambiguousRoot: true,
        notFound: false,
        invalidSessionId: false,
        skippedReason: "ambiguous_root",
        resolvedSessionKey: null,
        resolvedSessionKeys: [],
      });

      // Assert exact on-disk outcomes:
      assert.equal(await exists(dupArchivedMatchCwd), false);
      assert.equal(await exists(dupRegularWrongCwd), true);
      assert.equal(await exists(profAltArchived), false);
      assert.equal(await exists(profDefaultRegular), true);
      assert.equal(await exists(rootAParentPath), false);
      assert.equal(await exists(rootBCrossChildPath), true);
      assert.equal(await exists(freshScanRootPath), false);
      assert.equal(await exists(lateSubPath), false);
      assert.equal(await exists(defaultOnlyPath), true);
      assert.equal(await exists(ambigRootAPath), true);
      assert.equal(await exists(ambigRootBPath), true);
    } finally {
      await host.cleanup();
    }
  });

  it("batches deleteSessionTreesBatch in ONE scan, handles real partial trash (complete: false), deduplicates overlapping agents while propagating per-agent status, and enforces expectedSessionKeys + commit-time liveness", async () => {
    const host = await makeHost("cascade-batch-partial");
    try {
      const okId = await writeFullSession(host, PROJECT, randomUUID(), "Healthy session");
      const partialId = await writeFullSession(host, PROJECT, randomUUID(), "Partial trash session");

      let rootScanCount = 0;
      // Real `Trash` subclass: moves ALL payload files into Trash, then fails the final `status: "complete"` manifest write (`complete: false`)!
      class RealPartialFinalManifestTrash extends Trash {
        protected override async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
          if (manifest.status === "complete" && manifest.sessionId === partialId) {
            throw Object.assign(new Error("ENOSPC: simulated final manifest write failure"), { code: "ENOSPC" });
          }
          await super.writeManifest(trashId, manifest);
        }
      }
      const partialTrash = new RealPartialFinalManifestTrash(host.trash);

      const m = new SessionManager({
        roots: async () => {
          rootScanCount += 1;
          return host.roots;
        },
        paseoHome: host.paseo,
        trash: partialTrash,
        alive: () => false,
        recentMs: 60_000,
      });

      // Pass TWO overlapping targets pointing to `partialId` plus okId, missing, and invalid ID:
      const batchOut = await m.deleteSessionTreesBatch([
        { provider: "claude", sessionId: okId, cwd: "/work/app" },
        { provider: "claude", sessionId: partialId, cwd: "/work/app" },
        { provider: "claude", sessionId: partialId, cwd: "/work/app" },
        { provider: "claude", sessionId: randomUUID(), cwd: "/work/app" },
        { provider: "claude", sessionId: "../escape", cwd: "/work/app" },
      ]);
      // ONE fresh scan across the entire 5-target batch!
      assert.equal(rootScanCount, 1);

      // Deduplicated physical totals count `partialId` ONCE (weight 2), NOT twice!
      assert.equal(batchOut.deletedSessionsCount, 2);
      assert.equal(batchOut.blockedSessionsCount, 0);
      assert.equal(batchOut.failedSessionsCount, 2);

      // Real payload files for `partialId` actually moved into Trash as an incomplete recoverable entry!
      assert.equal(await exists(join(host.claude, "projects", PROJECT, `${partialId}.jsonl`)), false);
      const trashList = await m.listTrash();
      const partialEntry = trashList.entries.find((e) => e.sessionId === partialId);
      assert.ok(partialEntry);
      assert.equal(partialEntry.status, "incomplete");

      const okKey = sessionKey(host.root.id, PROJECT, okId, "claude");
      const okSubKey = `${host.root.id}/${PROJECT}/${okId}/subagent/agent-a1`;
      const partialKey = sessionKey(host.root.id, PROJECT, partialId, "claude");
      const partialSubKey = `${host.root.id}/${PROJECT}/${partialId}/subagent/agent-a1`;

      assert.deepEqual(PaseoAgentSessionCleanupSchema.parse(batchOut.results[0]), {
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
        resolvedSessionKey: okKey,
        resolvedSessionKeys: [okKey, okSubKey].sort(),
      });
      // BOTH overlapping agents receive truthful `trashedAny: true`, `partialTrash: true`, and `skippedReason: "partial_trash"`!
      for (const idx of [1, 2] as const) {
        assert.deepEqual(PaseoAgentSessionCleanupSchema.parse(batchOut.results[idx]), {
          matchedCount: 2,
          deletedCount: 0,
          embeddedCount: 0,
          blockedCount: 0,
          failedCount: 2,
          trashedAny: true,
          partialTrash: true,
          timedOut: false,
          planChangedCount: 0,
          ambiguousRoot: false,
          notFound: false,
          invalidSessionId: false,
          skippedReason: "partial_trash",
          resolvedSessionKey: partialKey,
          resolvedSessionKeys: [partialKey, partialSubKey].sort(),
        });
      }
      assert.deepEqual(PaseoAgentSessionCleanupSchema.parse(batchOut.results[3]), {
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
      });
      assert.deepEqual(PaseoAgentSessionCleanupSchema.parse(batchOut.results[4]), {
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
        notFound: false,
        invalidSessionId: true,
        skippedReason: "invalid_session_id",
        resolvedSessionKey: null,
        resolvedSessionKeys: [],
      });
      // R3-MED #3: Deduplicated per-session outcomes map records exact outcome per physical session key.
      assert.equal(batchOut.sessionOutcomes[okKey], "deleted");
      assert.equal(batchOut.sessionOutcomes[okSubKey], "embedded");
      assert.equal(batchOut.sessionOutcomes[partialKey], "partial_trash");
      assert.equal(batchOut.sessionOutcomes[partialSubKey], "partial_trash");

      // R2-MEDIUM #2 & R3-MED #5: Fresh server preview deduplicates overlapping agents, returns explicit
      // identity arrays (`rootSessionKeys`, `subagentSessionKeys`, `swarmIds`), and `expectedSessionKeys`
      // preserves newly spawned sessions as `"plan_changed"` (`planChangedCount: 1`).
      const codexRoot = await writeFullCodexSession(host, { cwd: "/work/plan", title: "Previewed Codex root" });
      const previewOut = PaseoAgentsPreviewDeleteOutputSchema.parse(
        await m.previewSessionTreesForAgents([
          { agentId: "ag-prev-1", provider: "codex", sessionId: codexRoot.sessionId, cwd: "/work/plan" },
          { agentId: "ag-prev-2", provider: "codex", sessionId: codexRoot.sessionId, cwd: "/work/plan" },
        ]),
      );
      assert.equal(previewOut.uniqueSessionsCount, 1);
      assert.equal(previewOut.uniqueSubagentCount, 0);
      assert.equal(previewOut.sessionKeys.length, 1);
      assert.deepEqual(previewOut.rootSessionKeys, previewOut.sessionKeys);
      assert.deepEqual(previewOut.subagentSessionKeys, []);
      assert.deepEqual(previewOut.swarmIds, []);
      assert.equal(previewOut.byAgent["ag-prev-1"]?.linkedSessionCount, 1);
      assert.equal(previewOut.byAgent["ag-prev-2"]?.linkedSessionCount, 1);

      // Spawn a brand-new idle Codex child AFTER preview completed!
      const unconfirmedChildId = randomUUID();
      const unconfirmedChildPath = join(host.codex, "sessions/2026/11/25", `rollout-2026-11-25T09-00-00-${unconfirmedChildId}.jsonl`);
      await writeFileDeep(
        unconfirmedChildPath,
        [
          {
            timestamp: "2026-11-25T09:00:00.000Z",
            type: "session_meta",
            payload: {
              id: unconfirmedChildId,
              cwd: "/work/plan",
              source: { subagent: { thread_spawn: { parent_thread_id: codexRoot.sessionId, depth: 1, agent_nickname: "LateSpawn" } } },
            },
          },
          { timestamp: "2026-11-25T09:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Late spawn" }] } },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
      );
      await age(unconfirmedChildPath, 300);

      const unconfirmedChildKey = sessionKey(host.codexRoot.id, "sessions/2026/11/25", unconfirmedChildId, "codex");
      const guardedOut = await m.deleteSessionTreesBatch(
        [{ provider: "codex", sessionId: codexRoot.sessionId, cwd: "/work/plan" }],
        { expectedSessionKeys: previewOut.sessionKeys },
      );
      assert.deepEqual(PaseoAgentSessionCleanupSchema.parse(guardedOut.results[0]), {
        matchedCount: 2,
        deletedCount: 1, // confirmed root moved
        embeddedCount: 0,
        blockedCount: 1, // unconfirmed newly-spawned child preserved!
        failedCount: 0,
        trashedAny: true,
        partialTrash: false,
        timedOut: false,
        planChangedCount: 1,
        ambiguousRoot: false,
        notFound: false,
        invalidSessionId: false,
        skippedReason: "plan_changed",
        resolvedSessionKey: previewOut.sessionKeys[0],
        resolvedSessionKeys: [previewOut.sessionKeys[0], unconfirmedChildKey].sort(),
      });
      assert.equal(guardedOut.sessionOutcomes[previewOut.sessionKeys[0]], "deleted");
      assert.equal(guardedOut.sessionOutcomes[unconfirmedChildKey], "plan_changed");
      assert.equal(await exists(codexRoot.rolloutPath), false);
      assert.equal(await exists(unconfirmedChildPath), true);

      // R4-MED #8: Batch 2 targeting the already-deleted `codexRoot` with the same `expectedSessionKeys`
      // gets `notFound: true` WITH `resolvedSessionKey` populated from `expectedSessionKeys` so the client
      // suppresses redundant cross-batch `not_found` warnings!
      const batch2HintOut = await m.deleteSessionTreesBatch(
        [{ provider: "codex", sessionId: codexRoot.sessionId, cwd: "/work/plan" }],
        { expectedSessionKeys: previewOut.sessionKeys },
      );
      assert.deepEqual(PaseoAgentSessionCleanupSchema.parse(batch2HintOut.results[0]), {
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
        resolvedSessionKey: previewOut.sessionKeys[0],
        resolvedSessionKeys: [previewOut.sessionKeys[0]],
      });

      // R2-HIGH #3: Commit-time liveness revalidation inside `Trash.moveIn` `beforeCommit` aborts with ZERO disk writes
      // when a Codex writer acquires `thread-writer-locks/<id>.lock` AFTER `blockedNow` passed!
      const raceCodex = await writeFullCodexSession(host, { cwd: "/work/race", title: "Commit-time race Codex" });
      class LockRaceTrash extends Trash {
        override async moveIn(
          meta: Parameters<Trash["moveIn"]>[0],
          files: Parameters<Trash["moveIn"]>[1],
          afterMove: Parameters<Trash["moveIn"]>[2],
          realpathCache?: Parameters<Trash["moveIn"]>[3],
          beforeCommit?: Parameters<Trash["moveIn"]>[4],
          beforeClaim?: Parameters<Trash["moveIn"]>[5],
          beforeSourceRename?: Parameters<Trash["moveIn"]>[6],
          afterSourceClaim?: Parameters<Trash["moveIn"]>[7],
        ) {
          if (meta.sessionId === raceCodex.sessionId) {
            await writeFileDeep(join(host.codex, "thread-writer-locks", `${raceCodex.sessionId}.lock`), "");
          }
          return super.moveIn(meta, files, afterMove, realpathCache, beforeCommit, beforeClaim, beforeSourceRename, afterSourceClaim);
        }
      }
      const raceMgr = manager(host, { trash: new LockRaceTrash(host.trash), recentMs: 60_000 });
      const raceRes = PaseoAgentSessionCleanupSchema.parse(
        await raceMgr.deleteSessionTreeForAgent({ provider: "codex", sessionId: raceCodex.sessionId, cwd: "/work/race" }),
      );
      const raceCodexKey = sessionKey(host.codexRoot.id, raceCodex.relDir, raceCodex.sessionId, "codex");
      assert.deepEqual(raceRes, {
        matchedCount: 1,
        deletedCount: 0,
        embeddedCount: 0,
        blockedCount: 1,
        failedCount: 0,
        trashedAny: false,
        partialTrash: false,
        timedOut: false,
        planChangedCount: 0,
        ambiguousRoot: false,
        notFound: false,
        invalidSessionId: false,
        skippedReason: null,
        resolvedSessionKey: raceCodexKey,
        resolvedSessionKeys: [raceCodexKey],
      });
      assert.equal(await exists(raceCodex.rolloutPath), true);
    } finally {
      await host.cleanup();
    }
  });

  it("preserves POSIX trailing-space roots end-to-end through discoverRoots, unifies nested Claude subagent inventory, and closes staging & post-claim races via beforeClaim/beforeSourceRename", async () => {
    const host = await makeHost("cascade-r3-guards");
    try {
      // 1. R3-HIGH #3 & R4-MED #5: End-to-end POSIX trailing-space root preservation through `discoverRoots`
      //    (preserving exact trailing spaces in env & Paseo config, zero lexical `root.path` fallback).
      if (process.platform !== "win32") {
        const plainDir = join(host.base, "codex-space");
        const trailingDir = join(host.base, "codex-space ");
        await mkdir(join(plainDir, "sessions/2026/11/25"), { recursive: true });
        await mkdir(join(trailingDir, "sessions/2026/11/25"), { recursive: true });
        const plainReal = await realpath(plainDir);
        const trailingReal = await realpath(trailingDir);

        await writeFileDeep(
          join(host.paseo, "config.json"),
          JSON.stringify({
            agents: {
              providers: {
                "codex-trailing": { extends: "codex", env: { CODEX_HOME: trailingDir } },
              },
            },
          }),
        );

        // Discover roots end-to-end via `discoverRoots` with `CODEX_HOME: plainDir` + config `codex-trailing: trailingDir`!
        const discovered = await discoverRoots({
          home: host.base,
          paseoHome: host.paseo,
          env: { CODEX_HOME: plainDir },
        });
        const discoveredPlain = discovered.find((r) => r.provider === "codex" && r.real === plainReal);
        const discoveredTrailing = discovered.find((r) => r.provider === "codex" && r.real === trailingReal);
        assert.ok(discoveredPlain, "discoverRoots must preserve plain CODEX_HOME root");
        assert.ok(discoveredTrailing, "discoverRoots must preserve trailing-space CODEX_HOME root verbatim");
        assert.notEqual(discoveredPlain.id, discoveredTrailing.id);

        const writeCodex = async (rootDir: string, id: string) => {
          const rolloutPath = join(rootDir, "sessions/2026/11/25", `rollout-2026-11-25T10-00-00-${id}.jsonl`);
          await writeFileDeep(
            rolloutPath,
            [
              { timestamp: "2026-11-25T10:00:00.000Z", type: "session_meta", payload: { id, cwd: "/work/space" } },
              { timestamp: "2026-11-25T10:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Space root" }] } },
            ]
              .map((r) => JSON.stringify(r))
              .join("\n") + "\n",
          );
          return rolloutPath;
        };

        const sharedId = randomUUID();
        const plainRollout = await writeCodex(plainReal, sharedId);
        const trailingRollout = await writeCodex(trailingReal, sharedId);
        const plainOnlyId = randomUUID();
        const plainOnlyRollout = await writeCodex(plainReal, plainOnlyId);

        const spaceMgr = manager(host, {
          roots: () =>
            discoverRoots({
              home: host.base,
              paseoHome: host.paseo,
              env: { CODEX_HOME: plainDir },
            }),
          recentMs: 60_000,
        });
        await spaceMgr.list(query({ provider: "codex" }));

        // Profile dir WITH trailing space must match ONLY `discoveredTrailing`, NEVER `discoveredPlain`!
        const trailingStats = await spaceMgr.lookupCatalogTreeStats(
          "codex",
          sharedId,
          "/work/space",
          "codex-trailing",
          trailingDir,
        );
        assert.equal(trailingStats.key, sessionKey(discoveredTrailing.id, "sessions/2026/11/25", sharedId, "codex"));

        // When missing from `discoveredTrailing`, explicit trailing-space dir MUST NOT match `discoveredPlain`!
        const missingTrailingStats = await spaceMgr.lookupCatalogTreeStats(
          "codex",
          plainOnlyId,
          "/work/space",
          "codex-trailing",
          trailingDir,
        );
        assert.equal(missingTrailingStats.key, null);

        // Cascade delete with trailing-space dir deletes ONLY `trailingRollout` and leaves `plainRollout` + `plainOnlyRollout` untouched!
        const spaceBatch = await spaceMgr.deleteSessionTreesBatch([
          {
            provider: "codex",
            providerProfile: "codex-trailing",
            providerProfileDir: trailingDir,
            sessionId: sharedId,
            cwd: "/work/space",
          },
          {
            provider: "codex",
            providerProfile: "codex-trailing",
            providerProfileDir: trailingDir,
            sessionId: plainOnlyId,
            cwd: "/work/space",
          },
        ]);
        assert.equal(spaceBatch.results[0].deletedCount, 1);
        assert.equal(spaceBatch.results[1].notFound, true);
        assert.equal(spaceBatch.results[1].skippedReason, "not_found");
        assert.equal(await exists(trailingRollout), false);
        assert.equal(await exists(plainRollout), true);
        assert.equal(await exists(plainOnlyRollout), true);
      }

      // 2. R3-HIGH #4 & R3-HIGH #5: Staging-window races (AFTER `beforeCommit`, BEFORE `beforeClaim` / source claim):
      const raceHost = await makeHost("cascade-r3-staging");
      try {
        const claudeStagingId = await writeFullSession(raceHost, PROJECT, randomUUID(), "Claude staging race");
        const claudeTxPath = join(raceHost.claude, "projects", PROJECT, `${claudeStagingId}.jsonl`);
        const claudeSubDir = join(raceHost.claude, "projects", PROJECT, claudeStagingId, "subagents");
        const claudeLateSubPath = join(claudeSubDir, "agent-late.jsonl");

        const codexStaging = await writeFullCodexSession(raceHost, { cwd: "/work/staging", title: "Codex staging race" });

        const previewMgr = manager(raceHost, { recentMs: 60_000 });
        const preview = PaseoAgentsPreviewDeleteOutputSchema.parse(
          await previewMgr.previewSessionTreesForAgents([
            { agentId: "ag-stage-claude", provider: "claude", sessionId: claudeStagingId, cwd: "/work/app" },
            { agentId: "ag-stage-codex", provider: "codex", sessionId: codexStaging.sessionId, cwd: "/work/staging" },
          ]),
        );
        assert.equal(preview.rootSessionKeys.length, 2);
        assert.equal(preview.subagentSessionKeys.length, 1);
        assert.equal(preview.sessionKeys.length, 3);

        class StagingRaceTrash extends Trash {
          protected override async writeManifestToDir(dir: string, manifest: Manifest): Promise<void> {
            await super.writeManifestToDir(dir, manifest);
            if (manifest.sessionId === claudeStagingId) {
              await writeFileDeep(
                claudeLateSubPath,
                `${JSON.stringify(user(claudeStagingId, "Late subagent spawned during staging", { isSidechain: true }))}\n`,
              );
            } else if (manifest.sessionId === codexStaging.sessionId) {
              await writeFileDeep(join(raceHost.codex, "thread-writer-locks", `${codexStaging.sessionId}.lock`), "");
            }
          }
        }

        const stagingMgr = manager(raceHost, {
          trash: new StagingRaceTrash(raceHost.trash),
          recentMs: 60_000,
        });
        const stagingOut = await stagingMgr.deleteSessionTreesBatch(
          [
            { provider: "claude", sessionId: claudeStagingId, cwd: "/work/app" },
            { provider: "codex", sessionId: codexStaging.sessionId, cwd: "/work/staging" },
          ],
          { expectedSessionKeys: preview.sessionKeys },
        );

        const claudeParentKey = sessionKey(raceHost.root.id, PROJECT, claudeStagingId, "claude");
        const claudeSubKey = `${raceHost.root.id}/${PROJECT}/${claudeStagingId}/subagent/agent-a1`;
        const codexStagingKey = sessionKey(raceHost.codexRoot.id, codexStaging.relDir, codexStaging.sessionId, "codex");

        assert.deepEqual(PaseoAgentSessionCleanupSchema.parse(stagingOut.results[0]), {
          matchedCount: 2,
          deletedCount: 0,
          embeddedCount: 0,
          blockedCount: 2,
          failedCount: 0,
          trashedAny: false,
          partialTrash: false,
          timedOut: false,
          planChangedCount: 2,
          ambiguousRoot: false,
          notFound: false,
          invalidSessionId: false,
          skippedReason: "plan_changed",
          resolvedSessionKey: claudeParentKey,
          resolvedSessionKeys: [claudeParentKey, claudeSubKey].sort(),
        });
        assert.deepEqual(PaseoAgentSessionCleanupSchema.parse(stagingOut.results[1]), {
          matchedCount: 1,
          deletedCount: 0,
          embeddedCount: 0,
          blockedCount: 1,
          failedCount: 0,
          trashedAny: false,
          partialTrash: false,
          timedOut: false,
          planChangedCount: 0,
          ambiguousRoot: false,
          notFound: false,
          invalidSessionId: false,
          skippedReason: null,
          resolvedSessionKey: codexStagingKey,
          resolvedSessionKeys: [codexStagingKey],
        });

        assert.equal(stagingOut.sessionOutcomes[claudeParentKey], "plan_changed");
        assert.equal(stagingOut.sessionOutcomes[claudeSubKey], "plan_changed");
        assert.equal(stagingOut.sessionOutcomes[codexStagingKey], "blocked");

        assert.equal(await exists(claudeTxPath), true);
        assert.equal(await exists(join(claudeSubDir, "agent-a1.jsonl")), true);
        assert.equal(await exists(claudeLateSubPath), true);
        assert.equal(await exists(codexStaging.rolloutPath), true);
        assert.equal((await stagingMgr.listTrash()).entries.length, 0);
        const trashDirEntries = await readdir(raceHost.trash).catch(() => [] as string[]);
        assert.deepEqual(trashDirEntries, []);
      } finally {
        await raceHost.cleanup();
      }

      // 3. R4-HIGH #1: Post-claim-journal races (AFTER `beforeCommit` + `beforeClaim` + `writeManifest` claim journal write,
      //    immediately before source rename via `beforeSourceRename`) MUST abort cleanly with ZERO files moved,
      //    ZERO Trash entries, and ZERO `.sm-claim-*` files leaked:
      //    (a) Codex `.lock` created after claim journal write
      //    (b) Claude late subagent written after claim journal write (before `session-dir` rename -> rolls back transcript!)
      //    (c) Claude live PID appearing after claim journal write (fresh uncached PID check!)
      const postClaimHost = await makeHost("cascade-r4-post-claim");
      try {
        const codexClaim = await writeFullCodexSession(postClaimHost, { cwd: "/work/claim", title: "Post-claim Codex" });
        const claudeSubClaimId = await writeFullSession(postClaimHost, PROJECT, randomUUID(), "Post-claim Claude subagent");
        const claudePidClaimId = await writeFullSession(postClaimHost, PROJECT, randomUUID(), "Post-claim Claude PID");
        const claudeSubTxPath = join(postClaimHost.claude, "projects", PROJECT, `${claudeSubClaimId}.jsonl`);
        const claudeSubLatePath = join(postClaimHost.claude, "projects", PROJECT, claudeSubClaimId, "subagents", "agent-post-claim.jsonl");
        const claudePidTxPath = join(postClaimHost.claude, "projects", PROJECT, `${claudePidClaimId}.jsonl`);

        const livePids = new Set<number>();
        let claudeSubClaimTriggered = false;

        class PostClaimRaceTrash extends Trash {
          protected override async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
            await super.writeManifest(trashId, manifest);
            const claimIdx = manifest.items.findIndex((item) => Boolean(item.sourceClaimRel));
            if (manifest.status !== "pending" || claimIdx < 0) return;
            const claimedItem = manifest.items[claimIdx];
            if (manifest.sessionId === codexClaim.sessionId && claimedItem.kind === "rollout") {
              await writeFileDeep(join(postClaimHost.codex, "thread-writer-locks", `${codexClaim.sessionId}.lock`), "");
            } else if (
              manifest.sessionId === claudeSubClaimId &&
              claimedItem.kind === "session-dir" &&
              !claudeSubClaimTriggered
            ) {
              // Transcript has ALREADY moved; now inject late subagent right after `session-dir` claim journal write!
              // `beforeSourceRename` MUST throw `CleanupPlanChangedError` and roll back the transcript cleanly!
              claudeSubClaimTriggered = true;
              await writeFileDeep(
                claudeSubLatePath,
                `${JSON.stringify(user(claudeSubClaimId, "Subagent spawned right before session-dir rename", { isSidechain: true }))}\n`,
              );
            } else if (manifest.sessionId === claudePidClaimId && claimedItem.kind === "transcript") {
              livePids.add(9988);
              await writeFileDeep(
                join(postClaimHost.claude, "sessions", "9988.json"),
                JSON.stringify({ pid: 9988, sessionId: claudePidClaimId, status: "busy" }),
              );
            }
          }
        }

        const fixedNow = Date.now() + 120_000;
        const claimMgr = manager(postClaimHost, {
          now: () => fixedNow,
          alive: (pid) => livePids.has(pid),
          trash: new PostClaimRaceTrash(postClaimHost.trash, () => fixedNow),
          recentMs: 60_000,
        });

        const claimOut = await claimMgr.deleteSessionTreesBatch([
          { provider: "codex", sessionId: codexClaim.sessionId, cwd: "/work/claim" },
          { provider: "claude", sessionId: claudeSubClaimId, cwd: "/work/app" },
          { provider: "claude", sessionId: claudePidClaimId, cwd: "/work/app" },
        ]);

        assert.equal(claimOut.results[0].deletedCount, 0);
        assert.equal(claimOut.results[0].blockedCount, 1);
        assert.equal(claimOut.results[1].deletedCount, 0);
        assert.equal(claimOut.results[1].planChangedCount, 2);
        assert.equal(claimOut.results[1].skippedReason, "plan_changed");
        assert.equal(claimOut.results[2].deletedCount, 0);
        assert.equal(claimOut.results[2].blockedCount, 2);

        // ALL source files (including rolled-back Claude transcript & late subagent) stay intact, ZERO Trash entries!
        assert.equal(await exists(codexClaim.rolloutPath), true);
        assert.equal(await exists(claudeSubTxPath), true);
        assert.equal(await exists(claudeSubLatePath), true);
        assert.equal(await exists(claudePidTxPath), true);
        assert.equal((await claimMgr.listTrash()).entries.length, 0);
        const postClaimTrashEntries = await readdir(postClaimHost.trash).catch(() => [] as string[]);
        assert.deepEqual(postClaimTrashEntries, []);
      } finally {
        await postClaimHost.cleanup();
      }

      // 4. R4-HIGH #2: Unified Claude nested-with-spaces subagent inventory (`subagents/nested name/agent-nested.jsonl`)
      //    has 100% parity across Preview, Confirmation `sessionKeys`/`subagentSessionKeys`, Delete, late-nested drift,
      //    and conservative blocking on symlinked `subagents/`!
      const nestedHost = await makeHost("cascade-r4-nested-claude");
      try {
        const nestedOkId = await writeFullSession(nestedHost, PROJECT, randomUUID(), "Nested space OK");
        const nestedOkFile = join(nestedHost.claude, "projects", PROJECT, nestedOkId, "subagents", "nested name", "agent-nested.jsonl");
        await writeFileDeep(
          nestedOkFile,
          `${JSON.stringify(user(nestedOkId, "Nested subagent in space folder", { isSidechain: true }))}\n`,
        );

        const nestedDriftId = await writeFullSession(nestedHost, PROJECT, randomUUID(), "Nested space drift");
        const nestedDriftFile = join(nestedHost.claude, "projects", PROJECT, nestedDriftId, "subagents", "nested name", "agent-nested.jsonl");
        await writeFileDeep(
          nestedDriftFile,
          `${JSON.stringify(user(nestedDriftId, "Nested subagent before drift", { isSidechain: true }))}\n`,
        );

        const symlinkSubId = await writeFullSession(nestedHost, PROJECT, randomUUID(), "Symlinked subagents dir");
        const outsideTarget = join(nestedHost.base, "outside-sub");
        await mkdir(outsideTarget, { recursive: true });
        await symlink(
          outsideTarget,
          join(nestedHost.claude, "projects", PROJECT, symlinkSubId, "subagents", "escaped-link"),
        );

        const nestedMgr = manager(nestedHost, { recentMs: 60_000 });
        const nestedPreview = PaseoAgentsPreviewDeleteOutputSchema.parse(
          await nestedMgr.previewSessionTreesForAgents([
            { agentId: "ag-nested-ok", provider: "claude", sessionId: nestedOkId, cwd: "/work/app" },
            { agentId: "ag-nested-drift", provider: "claude", sessionId: nestedDriftId, cwd: "/work/app" },
          ]),
        );
        // Each session has 1 root + 2 embedded subagents (`agent-a1` + `nested name/agent-nested`) = 3 -> 6 total!
        assert.equal(nestedPreview.uniqueSessionsCount, 6);
        assert.equal(nestedPreview.uniqueSubagentCount, 4);
        assert.equal(nestedPreview.rootSessionKeys.length, 2);
        assert.equal(nestedPreview.subagentSessionKeys.length, 4);
        assert.equal(nestedPreview.sessionKeys.length, 6);
        assert.equal(
          nestedPreview.byAgent["ag-nested-ok"]?.rootSessionKey,
          sessionKey(nestedHost.root.id, PROJECT, nestedOkId, "claude"),
        );

        // Spawn a late nested subagent inside `subagents/nested name/` AFTER preview!
        const lateNestedPath = join(
          nestedHost.claude,
          "projects",
          PROJECT,
          nestedDriftId,
          "subagents",
          "nested name",
          "agent-late-nested.jsonl",
        );
        await writeFileDeep(
          lateNestedPath,
          `${JSON.stringify(user(nestedDriftId, "Late nested subagent after preview", { isSidechain: true }))}\n`,
        );

        const nestedDelOut = await nestedMgr.deleteSessionTreesBatch(
          [
            { provider: "claude", sessionId: nestedOkId, cwd: "/work/app" },
            { provider: "claude", sessionId: nestedDriftId, cwd: "/work/app" },
          ],
          { expectedSessionKeys: nestedPreview.sessionKeys },
        );
        // Confirmed nested-space session deletes all 3 cleanly; drifted session blocks all 4 as `plan_changed`!
        assert.equal(nestedDelOut.results[0].deletedCount, 3);
        assert.equal(nestedDelOut.results[0].embeddedCount, 2);
        assert.equal(nestedDelOut.results[0].planChangedCount, 0);
        assert.equal(nestedDelOut.results[1].deletedCount, 0);
        assert.equal(nestedDelOut.results[1].planChangedCount, 4);
        assert.equal(nestedDelOut.results[1].skippedReason, "plan_changed");
        assert.equal(await exists(nestedOkFile), false);
        assert.equal(await exists(nestedDriftFile), true);
        assert.equal(await exists(lateNestedPath), true);

        // Symlink inside `subagents/` sets `incomplete: true` -> conservatively blocked as `plan_changed` even without expectedSessionKeys!
        const symlinkDelOut = await nestedMgr.deleteSessionTreesBatch([
          { provider: "claude", sessionId: symlinkSubId, cwd: "/work/app" },
        ]);
        assert.equal(symlinkDelOut.results[0].deletedCount, 0);
        assert.equal(symlinkDelOut.results[0].planChangedCount, 2);
        assert.equal(symlinkDelOut.results[0].skippedReason, "plan_changed");
        assert.equal(await exists(join(nestedHost.claude, "projects", PROJECT, `${symlinkSubId}.jsonl`)), true);
      } finally {
        await nestedHost.cleanup();
      }

      // 5. R5-HIGH #2: Brand-new running Paseo agent JSON created in the target session's workspace directory
      //    AFTER initial sweep (right before source rename, with fixed clock so 1s full-sweep throttle does not fire!)
      //    MUST be caught by `directOnly: true` workspace-dir stat inside `beforeSourceRename`!
      const paseoRaceHost = await makeHost("cascade-r5-paseo-ws-race");
      try {
        const paseoRaceId = await writeFullSession(paseoRaceHost, PROJECT, randomUUID(), "Paseo workspace race");
        const paseoRaceTxPath = join(paseoRaceHost.claude, "projects", PROJECT, `${paseoRaceId}.jsonl`);
        const targetWsDir = join(paseoRaceHost.paseo, "agents", "ws-target");
        await writeFileDeep(
          join(targetWsDir, "ag-arch-race.json"),
          JSON.stringify({
            id: "ag-arch-race",
            provider: "claude",
            cwd: "/work/app",
            title: "Archived target",
            lastStatus: "closed",
            archivedAt: "2026-12-01T08:00:00Z",
            createdAt: "2026-12-01T07:00:00Z",
            persistence: { sessionId: paseoRaceId },
          }),
        );
        await writeFileDeep(
          join(paseoRaceHost.paseo, "agents", "ws-unrelated", "ag-unrelated.json"),
          JSON.stringify({
            id: "ag-unrelated",
            provider: "claude",
            cwd: "/work/other",
            title: "Unrelated agent",
            lastStatus: "idle",
            createdAt: "2026-12-01T07:00:00Z",
            persistence: { sessionId: randomUUID() },
          }),
        );

        let injectedNewAgent = false;
        class NewPaseoAgentRaceTrash extends Trash {
          protected override async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
            await super.writeManifest(trashId, manifest);
            if (!injectedNewAgent && manifest.status === "pending" && manifest.sessionId === paseoRaceId && manifest.items[0]?.sourceClaimRel) {
              injectedNewAgent = true;
              await writeFileDeep(
                join(targetWsDir, "ag-new-live-race.json"),
                JSON.stringify({
                  id: "ag-new-live-race",
                  provider: "claude",
                  cwd: "/work/app",
                  title: "Brand-new running agent in same workspace",
                  lastStatus: "running",
                  createdAt: "2026-12-01T12:00:00Z",
                  persistence: { sessionId: paseoRaceId },
                }),
              );
            }
          }
        }
        const fixedNow = Date.now() + 120_000;
        const paseoRaceMgr = manager(paseoRaceHost, {
          now: () => fixedNow,
          trash: new NewPaseoAgentRaceTrash(paseoRaceHost.trash, () => fixedNow),
          recentMs: 60_000,
        });
        const paseoRaceOut = await paseoRaceMgr.deleteSessionTreesBatch([
          { provider: "claude", sessionId: paseoRaceId, cwd: "/work/app", excludePaseoAgentId: "ag-arch-race" },
        ]);
        assert.equal(injectedNewAgent, true);
        assert.equal(paseoRaceOut.results[0].deletedCount, 0);
        assert.equal(paseoRaceOut.results[0].blockedCount, 2);
        assert.equal(await exists(paseoRaceTxPath), true);
        assert.equal((await paseoRaceMgr.listTrash()).entries.length, 0);
      } finally {
        await paseoRaceHost.cleanup();
      }

      // 6. R5-MED #2, R5-MED #3, R5-MED #4 & R6-MED #4:
      //    (a) Corrupt-content Claude subagent `.jsonl` has exact physical key parity across preview & claim;
      //    (b) Truly unreadable (`chmod 0o000`) Claude subagent `.jsonl` fails pre-claim readability check cleanly
      //        BEFORE renaming any source file, leaving ALL files intact and ZERO partial Trash residue!
      //    (c) Multi-root `not_found` returns strictly unambiguous `resolvedSessionKey: null, resolvedSessionKeys: []`;
      //    (d) Two consecutive batches sharing `cleanupBatchGroupId` trigger ONLY 1 `fresh()` scan!
      const r5Host = await makeHost("cascade-r5-inventory-group");
      const unreadablePathsToRestore: string[] = [];
      try {
        const corruptParentId = await writeFullSession(r5Host, PROJECT, randomUUID(), "Corrupt subagent parent");
        const corruptSubDir = join(r5Host.claude, "projects", PROJECT, corruptParentId, "subagents");
        const corruptSubFile = join(corruptSubDir, "agent-corrupt.jsonl");
        await writeFileDeep(corruptSubFile, "{not valid json at all\n\u0000\u0001corrupt\n");

        const grpId1 = await writeFullSession(r5Host, PROJECT, randomUUID(), "Group batch 1");
        const grpId2 = await writeFullSession(r5Host, PROJECT, randomUUID(), "Group batch 2");

        let rootScans = 0;
        const r5Mgr = manager(r5Host, {
          roots: async () => {
            rootScans += 1;
            return r5Host.roots;
          },
          recentMs: 60_000,
        });

        const isNonRootUnix = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
        if (isNonRootUnix) {
          const unreadableParentId = await writeFullSession(r5Host, PROJECT, randomUUID(), "Unreadable subagent parent");
          const unreadableTxPath = join(r5Host.claude, "projects", PROJECT, `${unreadableParentId}.jsonl`);
          const unreadableSubDir = join(r5Host.claude, "projects", PROJECT, unreadableParentId, "subagents");
          const unreadableSiblingFile = join(unreadableSubDir, "agent-a1.jsonl");
          const unreadableSubFile = join(unreadableSubDir, "agent-unreadable.jsonl");
          await writeFileDeep(unreadableSubFile, '{"type":"user"}\n');
          await chmod(unreadableSubFile, 0o000);
          unreadablePathsToRestore.push(unreadableSubFile);

          const unreadablePreview = PaseoAgentsPreviewDeleteOutputSchema.parse(
            await r5Mgr.previewSessionTreesForAgents([
              { agentId: "ag-unreadable", provider: "claude", sessionId: unreadableParentId, cwd: "/work/app" },
            ]),
          );
          assert.equal(unreadablePreview.uniqueSubagentCount, 2);
          assert.equal(unreadablePreview.subagentSessionKeys.length, 2);
          assert.equal(unreadablePreview.uniqueSessionsCount, 3);
          assert.equal(unreadablePreview.sessionKeys.length, 3);

          // Leave `agent-unreadable.jsonl` at `chmod 0o000` throughout cleanup: `Trash.moveIn` pre-claim
          // readability check MUST fail BEFORE renaming ANY file, leaving ZERO partial Trash residue!
          const unreadableDel = await r5Mgr.deleteSessionTreesBatch(
            [{ provider: "claude", sessionId: unreadableParentId, cwd: "/work/app" }],
            { expectedSessionKeys: unreadablePreview.sessionKeys },
          );
          assert.equal(unreadableDel.results[0].deletedCount, 0);
          assert.equal(unreadableDel.results[0].failedCount, 3);
          assert.equal(unreadableDel.results[0].trashedAny, false);
          assert.equal(unreadableDel.results[0].partialTrash, false);
          assert.equal(await exists(unreadableTxPath), true);
          assert.equal(await exists(unreadableSiblingFile), true);
          assert.equal(await exists(unreadableSubFile), true);
          assert.equal((await r5Mgr.listTrash()).entries.length, 0);
        }

        const corruptPreview = PaseoAgentsPreviewDeleteOutputSchema.parse(
          await r5Mgr.previewSessionTreesForAgents([
            { agentId: "ag-corrupt", provider: "claude", sessionId: corruptParentId, cwd: "/work/app" },
          ]),
        );
        const corruptRootKey = sessionKey(r5Host.root.id, PROJECT, corruptParentId, "claude");
        assert.equal(corruptPreview.byAgent["ag-corrupt"]?.rootSessionKey, corruptRootKey);
        assert.equal(corruptPreview.uniqueSubagentCount, 2);
        assert.equal(corruptPreview.subagentSessionKeys.length, 2);
        assert.equal(corruptPreview.uniqueSessionsCount, 3);
        assert.equal(corruptPreview.sessionKeys.length, 3);

        const corruptDel = await r5Mgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: corruptParentId, cwd: "/work/app" }],
          { expectedSessionKeys: corruptPreview.sessionKeys },
        );
        assert.equal(corruptDel.results[0].planChangedCount, 0);
        assert.equal(corruptDel.results[0].deletedCount, 3);
        assert.equal(corruptDel.results[0].embeddedCount, 2);
        assert.equal(corruptDel.results[0].trashedAny, true);

        // Multi-root `not_found` hint MUST stay null/empty when >= 2 roots in `expectedSessionKeys` share `sessionId`!
        const dupMissingId = randomUUID();
        const multiRootNotFound = await r5Mgr.deleteSessionTreesBatch(
          [{ provider: "codex", sessionId: dupMissingId, cwd: "/work/dup" }],
          {
            expectedSessionKeys: [
              `codex/rootA/sessions/2026/11/25/${dupMissingId}`,
              `codex/rootB/sessions/2026/11/25/${dupMissingId}`,
            ],
          },
        );
        assert.equal(multiRootNotFound.results[0].notFound, true);
        assert.equal(multiRootNotFound.results[0].resolvedSessionKey, null);
        assert.deepEqual(multiRootNotFound.results[0].resolvedSessionKeys, []);

        // Reset scan counter and verify 2 consecutive batches with shared `cleanupBatchGroupId` run ONLY 1 fresh scan!
        rootScans = 0;
        const grpBatch1 = await r5Mgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: grpId1, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-run-01" },
        );
        assert.equal(rootScans, 1);
        assert.equal(grpBatch1.results[0].deletedCount, 2);

        const grpBatch2 = await r5Mgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: grpId2, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-run-01" },
        );
        assert.equal(rootScans, 1, "second batch in same cleanupBatchGroupId reuses fresh catalog");
        assert.equal(grpBatch2.results[0].deletedCount, 2);
        assert.equal(await exists(join(r5Host.claude, "projects", PROJECT, `${grpId1}.jsonl`)), false);
        assert.equal(await exists(join(r5Host.claude, "projects", PROJECT, `${grpId2}.jsonl`)), false);

        // A new group ID triggers a fresh scan!
        await r5Mgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: randomUUID(), cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-run-02" },
        );
        assert.equal(rootScans, 2);
      } finally {
        for (const p of unreadablePathsToRestore) {
          await chmod(p, 0o644).catch(() => undefined);
        }
        await r5Host.cleanup();
      }

      // 7. R6-HIGH #1: Exact per-agent `expectedRootKey` binding MUST NEVER fall back to a sibling root B
      //    sharing the same `sessionId` once root A has been trashed, MUST fail closed (`plan_changed`)
      //    when `expectedRootKey: null` finds a root now on disk, and MUST reject mismatched session keys!
      const r6RootHost = await makeHost("cascade-r6-expected-root-key");
      try {
        const codexBDir = join(r6RootHost.base, "codex-profile-b");
        await mkdir(codexBDir, { recursive: true });
        const codexBReal = await realpath(codexBDir);
        const codexBRoot: AgentRoot = {
          id: rootId(codexBReal, "codex"),
          provider: "codex",
          path: codexBReal,
          real: codexBReal,
          isDefault: false,
          source: "paseo-provider",
          available: true,
        };
        const dupCodexId = randomUUID();
        const rootACodex = await writeFullCodexSession(r6RootHost, {
          sessionId: dupCodexId,
          cwd: "/work/app",
          title: "Root A copy",
        });
        const rootBRolloutPath = join(
          codexBReal,
          "sessions/2026/11/24",
          `rollout-2026-11-24T05-00-00-${dupCodexId}.jsonl`,
        );
        await writeFileDeep(
          rootBRolloutPath,
          `${[
            JSON.stringify({
              timestamp: "2026-11-24T05:00:00.000Z",
              type: "session_meta",
              payload: { id: dupCodexId, session_id: dupCodexId, cwd: "/work/other" },
            }),
            JSON.stringify({
              timestamp: "2026-11-24T05:00:01.000Z",
              type: "response_item",
              payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Root B copy" }] },
            }),
          ].join("\n")}\n`,
        );
        const keyA = sessionKey(r6RootHost.codexRoot.id, rootACodex.relDir, dupCodexId, "codex");
        const keyB = sessionKey(codexBRoot.id, "sessions/2026/11/24", dupCodexId, "codex");
        const r6RootMgr = manager(r6RootHost, {
          roots: async () => [...r6RootHost.roots, codexBRoot],
          recentMs: 60_000,
        });

        // Batch 1 deletes ONLY root A (`expectedRootKey: keyA`).
        const b1 = await r6RootMgr.deleteSessionTreesBatch(
          [{ provider: "codex", sessionId: dupCodexId, cwd: "/work/app", expectedRootKey: keyA }],
          { expectedSessionKeys: [keyA, keyB] },
        );
        assert.equal(b1.results[0].deletedCount, 1);
        assert.equal(b1.results[0].trashedAny, true);
        assert.equal(await exists(rootACodex.rolloutPath), false);
        assert.equal(await exists(rootBRolloutPath), true);

        // Batch 2 targets another archived agent that ALSO confirmed `expectedRootKey: keyA` (even if its cwd
        // happens to match root B!): MUST return `not_found` with `resolvedSessionKey: keyA` and NEVER touch root B!
        const b2 = await r6RootMgr.deleteSessionTreesBatch(
          [{ provider: "codex", sessionId: dupCodexId, cwd: "/work/other", expectedRootKey: keyA }],
          { expectedSessionKeys: [keyA, keyB] },
        );
        assert.equal(b2.results[0].notFound, true);
        assert.equal(b2.results[0].deletedCount, 0);
        assert.equal(b2.results[0].resolvedSessionKey, keyA);
        assert.deepEqual(b2.results[0].resolvedSessionKeys, [keyA]);
        assert.equal(await exists(rootBRolloutPath), true);

        // Preview confirmed NO root existed (`expectedRootKey: null`), yet root B now exists on disk -> `plan_changed`!
        const nullExpected = await r6RootMgr.deleteSessionTreesBatch(
          [{ provider: "codex", sessionId: dupCodexId, cwd: "/work/other", expectedRootKey: null }],
          { expectedSessionKeys: [keyA, keyB] },
        );
        assert.equal(nullExpected.results[0].deletedCount, 0);
        assert.equal(nullExpected.results[0].planChangedCount, 1);
        assert.equal(nullExpected.results[0].skippedReason, "plan_changed");
        assert.equal(await exists(rootBRolloutPath), true);

        // Mismatched `expectedRootKey` pointing at a different sessionId MUST be rejected as `plan_changed`!
        const forgedExpected = await r6RootMgr.deleteSessionTreesBatch(
          [{ provider: "codex", sessionId: randomUUID(), cwd: "/work/other", expectedRootKey: keyB }],
          { expectedSessionKeys: [keyA, keyB] },
        );
        assert.equal(forgedExpected.results[0].deletedCount, 0);
        assert.equal(forgedExpected.results[0].planChangedCount, 1);
        assert.equal(forgedExpected.results[0].skippedReason, "plan_changed");
        assert.equal(await exists(rootBRolloutPath), true);
      } finally {
        await r6RootHost.cleanup();
      }

      // 8. R6-HIGH #2: Cold deterministic Paseo workspace directory (`paseoProjectDirNameFromCwd(cwd)`) with
      //    ZERO prior indexed entries MUST STILL catch a brand-new running Paseo agent JSON created right before
      //    claim (`directOnly: true`) even with a fixed clock and >= 2 workspace dirs!
      const coldWsHost = await makeHost("cascade-r6-cold-paseo-ws");
      try {
        const coldCwd = "/work/brand-new-ws";
        const coldProject = encodeProject(coldCwd);
        const coldSessionId = randomUUID();
        const coldTxPath = await writeTranscript(coldWsHost, coldProject, coldSessionId, [
          user(coldSessionId, "Cold workspace session", { cwd: coldCwd }),
          assistant(coldSessionId, "Ready"),
        ]);
        await writeFileDeep(
          join(coldWsHost.claude, "projects", coldProject, coldSessionId, "subagents", "agent-a1.jsonl"),
          `${JSON.stringify(user(coldSessionId, "subtask", { isSidechain: true, cwd: coldCwd }))}\n`,
        );

        // Pre-create an EMPTY deterministic directory for `coldCwd` (zero `.json` files -> `dirsByCwd` has no entry!)
        // plus an unrelated workspace dir (`dirSigs.size === 2` so single-dir fallback cannot fire).
        const coldWsDir = join(coldWsHost.paseo, "agents", paseoProjectDirNameFromCwd(coldCwd));
        await mkdir(coldWsDir, { recursive: true });
        await age(coldWsDir, 2_000);
        await writeFileDeep(
          join(coldWsHost.paseo, "agents", "ws-unrelated-cold", "ag-other.json"),
          JSON.stringify({
            id: "ag-other",
            provider: "claude",
            cwd: "/work/other",
            title: "Other workspace",
            lastStatus: "idle",
            createdAt: "2026-12-01T07:00:00Z",
            persistence: { sessionId: randomUUID() },
          }),
        );

        let injectedColdAgent = false;
        class ColdWsRaceTrash extends Trash {
          protected override async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
            await super.writeManifest(trashId, manifest);
            if (!injectedColdAgent && manifest.status === "pending" && manifest.sessionId === coldSessionId && manifest.items[0]?.sourceClaimRel) {
              injectedColdAgent = true;
              await writeFileDeep(
                join(coldWsDir, "ag-cold-live.json"),
                JSON.stringify({
                  id: "ag-cold-live",
                  provider: "claude",
                  cwd: coldCwd,
                  title: "Running agent in cold deterministic workspace dir",
                  lastStatus: "running",
                  createdAt: "2026-12-01T12:00:00Z",
                  persistence: { sessionId: coldSessionId },
                }),
              );
            }
          }
        }
        const fixedColdNow = Date.now() + 120_000;
        const coldMgr = manager(coldWsHost, {
          now: () => fixedColdNow,
          trash: new ColdWsRaceTrash(coldWsHost.trash, () => fixedColdNow),
          recentMs: 60_000,
        });
        const coldOut = await coldMgr.deleteSessionTreesBatch([
          { provider: "claude", sessionId: coldSessionId, cwd: coldCwd, excludePaseoAgentId: "ag-arch-cold" },
        ]);
        assert.equal(injectedColdAgent, true);
        assert.equal(coldOut.results[0].deletedCount, 0);
        assert.equal(coldOut.results[0].blockedCount, 2);
        assert.equal(await exists(coldTxPath), true);
        assert.equal((await coldMgr.listTrash()).entries.length, 0);
      } finally {
        await coldWsHost.cleanup();
      }

      // 9. R6-HIGH #3: Absent-to-present Claude `<sessionId>/` or `<sessionId>/subagents/` drift MUST be caught
      //    BOTH across cached `cleanupBatchGroupId` catalog reuse AND inside `beforeSourceRename` right before
      //    renaming a standalone Claude transcript that had no `session-dir`!
      const driftClaudeHost = await makeHost("cascade-r6-claude-dir-drift");
      try {
        const batch1Id = await writeFullSession(driftClaudeHost, PROJECT, randomUUID(), "Batch 1 normal");
        const noDirCachedId = randomUUID();
        const noDirCachedTx = await writeTranscript(driftClaudeHost, PROJECT, noDirCachedId, [
          user(noDirCachedId, "Cached batch no-dir Claude", { cwd: "/work/app" }),
          assistant(noDirCachedId, "Done"),
        ]);
        const noDirRaceId = randomUUID();
        const noDirRaceTx = await writeTranscript(driftClaudeHost, PROJECT, noDirRaceId, [
          user(noDirRaceId, "Before-rename no-dir Claude", { cwd: "/work/app" }),
          assistant(noDirRaceId, "Done"),
        ]);

        let driftRootScans = 0;
        let injectedLateDir = false;
        const lateRaceSubPath = join(
          driftClaudeHost.claude,
          "projects",
          PROJECT,
          noDirRaceId,
          "subagents",
          "agent-late-race.jsonl",
        );
        class LateClaudeDirRaceTrash extends Trash {
          protected override async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
            await super.writeManifest(trashId, manifest);
            if (!injectedLateDir && manifest.status === "pending" && manifest.sessionId === noDirRaceId && manifest.items[0]?.sourceClaimRel) {
              injectedLateDir = true;
              await writeFileDeep(
                lateRaceSubPath,
                `${JSON.stringify(user(noDirRaceId, "late race subagent", { isSidechain: true }))}\n`,
              );
            }
          }
        }
        const fixedDriftNow = Date.now() + 120_000;
        const driftMgr = manager(driftClaudeHost, {
          now: () => fixedDriftNow,
          trash: new LateClaudeDirRaceTrash(driftClaudeHost.trash, () => fixedDriftNow),
          roots: async () => {
            driftRootScans += 1;
            return driftClaudeHost.roots;
          },
          recentMs: 60_000,
        });

        // Batch 1 scans & caches catalog (`noDirCachedId` has no `<sessionId>/` folder at scan time).
        const driftB1 = await driftMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: batch1Id, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-drift-r6" },
        );
        assert.equal(driftRootScans, 1);
        assert.equal(driftB1.results[0].deletedCount, 2);

        // Before Batch 2 reuses the cached catalog, a late `<noDirCachedId>/subagents/agent-late.jsonl` appears!
        const lateCachedSubPath = join(
          driftClaudeHost.claude,
          "projects",
          PROJECT,
          noDirCachedId,
          "subagents",
          "agent-late.jsonl",
        );
        await writeFileDeep(
          lateCachedSubPath,
          `${JSON.stringify(user(noDirCachedId, "late cached subagent", { isSidechain: true }))}\n`,
        );

        const driftB2 = await driftMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: noDirCachedId, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-drift-r6" },
        );
        assert.equal(driftRootScans, 1, "reused group catalog still catches absent-to-present Claude dir drift");
        assert.equal(driftB2.results[0].deletedCount, 0);
        assert.equal(driftB2.results[0].planChangedCount, 1);
        assert.equal(driftB2.results[0].skippedReason, "plan_changed");
        assert.equal(driftB2.results[0].trashedAny, false);
        assert.equal(await exists(noDirCachedTx), true);
        assert.equal(await exists(lateCachedSubPath), true);

        // Now test absent-to-present drift arriving INSIDE `beforeSourceRename` right before renaming transcript!
        const trashCountBeforeRace = (await driftMgr.listTrash()).entries.length;
        const driftRaceOut = await driftMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: noDirRaceId, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-drift-r6" },
        );
        assert.equal(injectedLateDir, true);
        assert.equal(driftRaceOut.results[0].deletedCount, 0);
        assert.equal(driftRaceOut.results[0].planChangedCount, 1);
        assert.equal(driftRaceOut.results[0].skippedReason, "plan_changed");
        assert.equal(driftRaceOut.results[0].trashedAny, false);
        assert.equal(await exists(noDirRaceTx), true);
        assert.equal(await exists(lateRaceSubPath), true);
        assert.equal((await driftMgr.listTrash()).entries.length, trashCountBeforeRace);
      } finally {
        await driftClaudeHost.cleanup();
      }

      // 10. R7-HIGH #1: Paseo workspace directories containing spaces & Unicode (e.g. `/work/项目 目录`)
      //     MUST be discovered and probed cleanly by `paseoAgentsSnapshot` & `directOnly: true` claim checks!
      assert.equal(isSafeSinglePathSegment("work-项目 目录"), true);
      assert.equal(isSafeSinglePathSegment(""), false);
      assert.equal(isSafeSinglePathSegment("."), false);
      assert.equal(isSafeSinglePathSegment(".."), false);
      assert.equal(isSafeSinglePathSegment("a/b"), false);
      assert.equal(isSafeSinglePathSegment("a\\b"), false);
      assert.equal(isSafeSinglePathSegment("a\0b"), false);

      const unicodeWsHost = await makeHost("cascade-r7-unicode-ws");
      try {
        const unicodeCwd = "/work/项目 目录";
        const unicodeProject = encodeProject(unicodeCwd);
        const unicodeSid = randomUUID();
        const unicodeTxPath = await writeTranscript(unicodeWsHost, unicodeProject, unicodeSid, [
          user(unicodeSid, "Unicode workspace session", { cwd: unicodeCwd }),
          assistant(unicodeSid, "Done"),
        ]);
        await writeFileDeep(
          join(unicodeWsHost.claude, "projects", unicodeProject, unicodeSid, "subagents", "agent-a1.jsonl"),
          `${JSON.stringify(user(unicodeSid, "subtask", { isSidechain: true, cwd: unicodeCwd }))}\n`,
        );

        const unicodeWsDir = join(unicodeWsHost.paseo, "agents", paseoProjectDirNameFromCwd(unicodeCwd));
        await mkdir(unicodeWsDir, { recursive: true });
        await age(unicodeWsDir, 2_000);
        await writeFileDeep(
          join(unicodeWsHost.paseo, "agents", "ws-other-r7", "ag-other-r7.json"),
          JSON.stringify({
            id: "ag-other-r7",
            provider: "claude",
            cwd: "/work/other",
            title: "Other",
            lastStatus: "idle",
            createdAt: "2026-12-01T07:00:00Z",
            persistence: { sessionId: randomUUID() },
          }),
        );

        let injectedUnicodeAgent = false;
        class UnicodeWsRaceTrash extends Trash {
          protected override async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
            await super.writeManifest(trashId, manifest);
            if (!injectedUnicodeAgent && manifest.status === "pending" && manifest.sessionId === unicodeSid && manifest.items[0]?.sourceClaimRel) {
              injectedUnicodeAgent = true;
              await writeFileDeep(
                join(unicodeWsDir, "ag-unicode-live.json"),
                JSON.stringify({
                  id: "ag-unicode-live",
                  provider: "claude",
                  cwd: unicodeCwd,
                  title: "Running agent in Unicode space dir",
                  lastStatus: "running",
                  createdAt: "2026-12-01T12:00:00Z",
                  persistence: { sessionId: unicodeSid },
                }),
              );
            }
          }
        }
        const fixedUniNow = Date.now() + 120_000;
        const unicodeMgr = manager(unicodeWsHost, {
          now: () => fixedUniNow,
          trash: new UnicodeWsRaceTrash(unicodeWsHost.trash, () => fixedUniNow),
          recentMs: 60_000,
        });
        const unicodeOut = await unicodeMgr.deleteSessionTreesBatch([
          { provider: "claude", sessionId: unicodeSid, cwd: unicodeCwd, excludePaseoAgentId: "ag-arch-uni" },
        ]);
        assert.equal(injectedUnicodeAgent, true);
        assert.equal(unicodeOut.results[0].deletedCount, 0);
        assert.equal(unicodeOut.results[0].blockedCount, 2);
        assert.equal(await exists(unicodeTxPath), true);
        assert.equal((await unicodeMgr.listTrash()).entries.length, 0);

        // Also confirm full `paseoAgentsSnapshot` discovers the Unicode + space workspace directory!
        const uniSnap = await paseoAgentsSnapshot(unicodeWsHost.paseo);
        assert.equal(uniSnap.runningAgentIdsBySession.get(unicodeSid)?.has("ag-unicode-live"), true);
      } finally {
        await unicodeWsHost.cleanup();
      }

      // 11. R7-HIGH #2: Re-stat after joining an in-flight directory refresh catches a running Paseo agent JSON
      //     written while the earlier refresh was enumerating!
      const inflightDirHost = await makeHost("cascade-r7-inflight-dir-restat");
      try {
        const inflightCwd = "/work/inflight-restat";
        const inflightDir = join(inflightDirHost.paseo, "agents", paseoProjectDirNameFromCwd(inflightCwd));
        await writeFileDeep(
          join(inflightDir, "ag-seed-0.json"),
          JSON.stringify({
            id: "ag-seed-0",
            provider: "claude",
            cwd: inflightCwd,
            title: "Seed idle",
            lastStatus: "idle",
            createdAt: "2026-12-01T07:00:00Z",
            persistence: { sessionId: randomUUID() },
          }),
        );
        await age(inflightDir, 5_000);
        const fixedInflightNow = Date.now() + 120_000;
        const liveIndex = await createPaseoLiveIndex(inflightDirHost.paseo, () => fixedInflightNow);

        // Mutate the directory with filler idle JSONs to force an active `scanWorkspaceDir`, then write
        // a brand-new running agent JSON while refresh #1 is in-flight and join from refresh #2!
        for (let k = 1; k <= 12; k += 1) {
          await writeFileDeep(
            join(inflightDir, `ag-filler-${k}.json`),
            JSON.stringify({
              id: `ag-filler-${k}`,
              provider: "claude",
              cwd: inflightCwd,
              title: `Filler ${k}`,
              lastStatus: "idle",
              createdAt: "2026-12-01T08:00:00Z",
              persistence: { sessionId: randomUUID() },
            }),
          );
        }
        await age(inflightDir, 2_000);

        const midRaceSid = randomUUID();
        const firstRefresh = liveIndex.isSessionRunningNow(randomUUID(), undefined, {
          directOnly: true,
          cwd: inflightCwd,
        });
        await writeFileDeep(
          join(inflightDir, "ag-mid-race.json"),
          JSON.stringify({
            id: "ag-mid-race",
            provider: "claude",
            cwd: inflightCwd,
            title: "Mid-refresh live agent",
            lastStatus: "running",
            createdAt: "2026-12-01T12:00:00Z",
            persistence: { sessionId: midRaceSid },
          }),
        );
        const secondRefresh = liveIndex.isSessionRunningNow(midRaceSid, undefined, {
          directOnly: true,
          cwd: inflightCwd,
        });
        await firstRefresh;
        assert.equal(await secondRefresh, true);
      } finally {
        await inflightDirHost.cleanup();
      }

      // 12. R7-HIGH #3: Confirmed `ENOENT` absence check when Claude move plan omits `"session-dir"`
      //     (even when `session.sessionDir` was truthy in catalog!) + `entry()` never silently drops
      //     an unreadable (`chmod 0o000`) Claude `<sessionId>` directory!
      const r7DirGuardHost = await makeHost("cascade-r7-claude-dir-guard");
      const r7ChmodDirsToRestore: string[] = [];
      try {
        const seedClaudeId = await writeFullSession(r7DirGuardHost, PROJECT, randomUUID(), "Seed batch 1");
        const symDirParentId = await writeFullSession(r7DirGuardHost, PROJECT, randomUUID(), "Symlinked dir parent");
        const symDirParentTx = join(r7DirGuardHost.claude, "projects", PROJECT, `${symDirParentId}.jsonl`);
        const symDirPath = join(r7DirGuardHost.claude, "projects", PROJECT, symDirParentId);
        const symAsideDir = join(r7DirGuardHost.base, "claude-dir-aside");

        const r7DirMgr = manager(r7DirGuardHost, { recentMs: 60_000 });
        // Populate group catalog while `symDirParentId` has a real `sessionDir`.
        const seedDel = await r7DirMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: seedClaudeId, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-r7-high3" },
        );
        assert.equal(seedDel.results[0].deletedCount, 2);

        // Swap `symDirPath` for a symlink: `entry()` omits `"session-dir"` (`movesClaudeSessionDir === false`)
        // even though `session.sessionDir` was truthy in the catalog! `assertClaudeSessionDirConfirmedAbsent`
        // MUST reject non-ENOENT with `plan_changed` and preserve the parent transcript!
        await rename(symDirPath, symAsideDir);
        await symlink(symAsideDir, symDirPath);
        const trashBeforeSym = (await r7DirMgr.listTrash()).entries.length;
        const symSwapOut = await r7DirMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: symDirParentId, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-r7-high3" },
        );
        assert.equal(symSwapOut.results[0].deletedCount, 0);
        assert.equal(symSwapOut.results[0].planChangedCount, 2);
        assert.equal(symSwapOut.results[0].blockedCount, 2);
        assert.equal(symSwapOut.results[0].skippedReason, "plan_changed");
        assert.equal(await exists(symDirParentTx), true);
        assert.equal((await r7DirMgr.listTrash()).entries.length, trashBeforeSym);

        // On non-root Unix, `chmod 0o000` on a cataloged `<sessionId>` dir MUST NOT be silently dropped
        // by `entry()` and MUST keep parent transcript + dir intact with zero new Trash entries!
        const isNonRootUnixR7 = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
        if (isNonRootUnixR7) {
          const chmodParentId = await writeFullSession(r7DirGuardHost, PROJECT, randomUUID(), "Chmod 000 dir parent");
          const chmodParentTx = join(r7DirGuardHost.claude, "projects", PROJECT, `${chmodParentId}.jsonl`);
          const chmodDirPath = join(r7DirGuardHost.claude, "projects", PROJECT, chmodParentId);
          await r7DirMgr.previewSessionTreesForAgents([
            { agentId: "ag-chmod-dir", provider: "claude", sessionId: chmodParentId, cwd: "/work/app" },
          ]);
          await chmod(chmodDirPath, 0o000);
          r7ChmodDirsToRestore.push(chmodDirPath);

          const trashBeforeChmod = (await r7DirMgr.listTrash()).entries.length;
          const chmodDirOut = await r7DirMgr.deleteSessionTreesBatch([
            { provider: "claude", sessionId: chmodParentId, cwd: "/work/app" },
          ]);
          assert.equal(chmodDirOut.results[0].deletedCount, 0);
          assert.equal(chmodDirOut.results[0].trashedAny, false);
          assert.equal(chmodDirOut.results[0].partialTrash, false);
          assert.equal(await exists(chmodParentTx), true);
          assert.equal((await r7DirMgr.listTrash()).entries.length, trashBeforeChmod);
        }
      } finally {
        for (const d of r7ChmodDirsToRestore) {
          await chmod(d, 0o755).catch(() => undefined);
        }
        await r7DirGuardHost.cleanup();
      }

      // 13. R7-MED #1: `expectedRootKey: null` on Agent 2 MUST NEVER veto Agent 1's explicitly confirmed
      //     `expectedRootKey: keyA` in the same batch!
      const vetoHost = await makeHost("cascade-r7-null-no-veto");
      try {
        const sharedCodex = await writeFullCodexSession(vetoHost, { cwd: "/work/app", title: "Confirmed root A" });
        const sharedKeyA = sessionKey(vetoHost.codexRoot.id, sharedCodex.relDir, sharedCodex.sessionId, "codex");
        const vetoMgr = manager(vetoHost, { recentMs: 60_000 });

        const previewPlan = PaseoAgentsPreviewDeleteOutputSchema.parse(
          await vetoMgr.previewSessionTreesForAgents([
            { agentId: "ag-veto-1", provider: "codex", sessionId: sharedCodex.sessionId, cwd: "/work/app" },
          ]),
        );
        // Also assert R8-MED #5 deduplicated `treesByRootKey[rootKey]` is populated cleanly!
        assert.deepEqual(previewPlan.treesByRootKey[sharedKeyA], [sharedKeyA]);

        const vetoOut = await vetoMgr.deleteSessionTreesBatch(
          [
            { provider: "codex", sessionId: sharedCodex.sessionId, cwd: "/work/app", expectedRootKey: sharedKeyA },
            { provider: "codex", sessionId: sharedCodex.sessionId, cwd: "/work/app", expectedRootKey: null },
          ],
          { expectedSessionKeys: [sharedKeyA] },
        );
        assert.equal(vetoOut.results[0].deletedCount, 1);
        assert.equal(vetoOut.results[0].trashedAny, true);
        assert.equal(vetoOut.results[0].planChangedCount, 0);
        assert.equal(vetoOut.results[1].deletedCount, 0);
        assert.equal(vetoOut.results[1].planChangedCount, 1);
        assert.equal(vetoOut.results[1].blockedCount, 1);
        assert.equal(vetoOut.results[1].skippedReason, "plan_changed");
        assert.equal(vetoOut.deletedSessionsCount, 1);
        assert.equal(vetoOut.blockedSessionsCount, 0);
        assert.equal(vetoOut.sessionOutcomes?.[sharedKeyA], "deleted");
        assert.equal(await exists(sharedCodex.rolloutPath), false);
      } finally {
        await vetoHost.cleanup();
      }

      // 14. R7-MED #2 & R9-HIGH #3: `createClaudeLiveChecker` MUST NEVER negative-cache failed PID file reads,
      //     MUST include `ctimeMs` so restoring `chmod 0o644` immediately takes effect, AND MUST fail closed
      //     on non-ENOENT `EACCES` or malformed PID files owned by live processes!
      const pidCacheHost = await makeHost("cascade-r7-claude-pid-cache");
      const pidFilesToRestore: string[] = [];
      try {
        const unrelatedSid = randomUUID();
        const pidSid1 = randomUUID();
        const pidFile1 = join(pidCacheHost.claude, "sessions", "424242.json");
        await writeFileDeep(pidFile1, JSON.stringify({ pid: 424242, sessionId: pidSid1 }));

        const pidSid2 = randomUUID();
        const pidFile2 = join(pidCacheHost.claude, "sessions", "424243.json");
        await writeFileDeep(pidFile2, "{malformed");

        let pid424243Alive = false;
        const checkLive = createClaudeLiveChecker(
          (pid) => pid === 424242 || (pid === 424243 && pid424243Alive),
          () => 1_000_000,
        );

        // Corrupt JSON for a dead PID -> false (and never negative-cached!); when PID becomes live while still
        // malformed -> fails closed (`true` even for unrelated session!); once valid JSON is written -> exact match!
        assert.equal(await checkLive(pidCacheHost.claude, pidSid2, { bypassCache: true }), false);
        pid424243Alive = true;
        assert.equal(await checkLive(pidCacheHost.claude, unrelatedSid, { bypassCache: true }), true);
        await writeFileDeep(pidFile2, JSON.stringify({ pid: 424243, sessionId: pidSid2 }));
        assert.equal(await checkLive(pidCacheHost.claude, pidSid2, { bypassCache: true }), true);
        assert.equal(await checkLive(pidCacheHost.claude, unrelatedSid, { bypassCache: true }), false);

        const isNonRootUnixPid = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
        if (isNonRootUnixPid) {
          await chmod(pidFile1, 0o000);
          pidFilesToRestore.push(pidFile1);
          // Unreadable PID file (`EACCES`) MUST fail closed (`true` even for unrelated session) and NEVER cache!
          assert.equal(await checkLive(pidCacheHost.claude, unrelatedSid, { bypassCache: true }), true);
          await chmod(pidFile1, 0o644);
          // Restoring permissions (updating `ctimeMs`) recovers immediately and identifies exact live PID!
          assert.equal(await checkLive(pidCacheHost.claude, pidSid1, { bypassCache: true }), true);
          assert.equal(await checkLive(pidCacheHost.claude, unrelatedSid, { bypassCache: true }), false);
        }
      } finally {
        for (const pf of pidFilesToRestore) {
          await chmod(pf, 0o644).catch(() => undefined);
        }
        await pidCacheHost.cleanup();
      }

      // 15. R7-MED #3: Initial read-only `this.fresh()` wait inside `deleteSessionTreesBatch` MUST be
      //     bounded by `deadlineMs`, exiting promptly with `timeout_budget` and releasing the mutation lock!
      const slowFreshHost = await makeHost("cascade-r7-slow-fresh-budget");
      let releaseSlowFresh!: () => void;
      const slowFreshGate = new Promise<void>((resolve) => {
        releaseSlowFresh = resolve;
      });
      let slowFreshMgr: SessionManager | null = null;
      try {
        const slowFreshSid = await writeFullSession(slowFreshHost, PROJECT, randomUUID(), "Slow fresh scan target");
        const slowFreshTx = join(slowFreshHost.claude, "projects", PROJECT, `${slowFreshSid}.jsonl`);
        const mgr = manager(slowFreshHost, {
          recentMs: 60_000,
          roots: async () => {
            await slowFreshGate;
            return slowFreshHost.roots;
          },
        });
        slowFreshMgr = mgr;
        const slowT0 = Date.now();
        const slowOut = await mgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: slowFreshSid, cwd: "/work/app" }],
          { deadlineMs: slowT0 + 80 },
        );
        assert.ok(Date.now() - slowT0 < 1_500, "slow fresh() scan must not block past deadlineMs");
        assert.equal(slowOut.results[0].timedOut, true);
        assert.equal(slowOut.results[0].skippedReason, "timeout_budget");
        assert.equal(slowOut.deletedSessionsCount, 0);
        // Mutation lock MUST already be released even while the slow read-only `fresh()` is still blocked!
        await mgr.purge([], false);
        assert.equal(await exists(slowFreshTx), true);
        assert.equal((await mgr.listTrash()).entries.length, 0);
      } finally {
        slowFreshMgr?.dispose();
        releaseSlowFresh();
        await slowFreshHost.cleanup();
      }

      // 16. R8-HIGH #1: Unstable / unreadable Paseo workspace dir refresh MUST fail closed (blocking claim as
      //     `paseo_running`), while confirmed `ENOENT` on missing Paseo dirs never falsely blocks!
      const unstablePaseoHost = await makeHost("cascade-r8-unstable-paseo");
      const unstableDirsToRestore: string[] = [];
      try {
        const absentIndex = await createPaseoLiveIndex(join(unstablePaseoHost.base, "missing-paseo-home"));
        assert.equal(
          await absentIndex.isSessionRunningNow(randomUUID(), undefined, { directOnly: true, cwd: "/work/nonexistent" }),
          false,
        );

        const isNonRootUnixR8 = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
        if (isNonRootUnixR8) {
          const unstableCwd = "/work/unstable-paseo";
          const unstableProj = encodeProject(unstableCwd);
          const unstableSid = randomUUID();
          const unstableTx = await writeTranscript(unstablePaseoHost, unstableProj, unstableSid, [
            user(unstableSid, "Unstable Paseo dir session", { cwd: unstableCwd }),
            assistant(unstableSid, "Done"),
          ]);
          await writeFileDeep(
            join(unstablePaseoHost.claude, "projects", unstableProj, unstableSid, "subagents", "agent-a1.jsonl"),
            `${JSON.stringify(user(unstableSid, "subtask", { isSidechain: true, cwd: unstableCwd }))}\n`,
          );
          const unstableWsDir = join(unstablePaseoHost.paseo, "agents", paseoProjectDirNameFromCwd(unstableCwd));
          await writeFileDeep(
            join(unstableWsDir, "ag-idle-r8.json"),
            JSON.stringify({
              id: "ag-idle-r8",
              provider: "claude",
              cwd: unstableCwd,
              title: "Idle agent",
              lastStatus: "idle",
              createdAt: "2026-12-01T07:00:00Z",
              persistence: { sessionId: unstableSid },
            }),
          );
          const unstableIndex = await createPaseoLiveIndex(unstablePaseoHost.paseo);
          assert.equal(await unstableIndex.isSessionRunningNow(unstableSid, undefined, { directOnly: true, cwd: unstableCwd }), false);

          await chmod(unstableWsDir, 0o000);
          unstableDirsToRestore.push(unstableWsDir);
          // Unreadable workspace directory (`EACCES` on readdir) MUST fail closed!
          assert.equal(await unstableIndex.isSessionRunningNow(unstableSid, undefined, { directOnly: true, cwd: unstableCwd }), true);

          const unstableMgr = manager(unstablePaseoHost, { recentMs: 60_000 });
          const unstableOut = await unstableMgr.deleteSessionTreesBatch([
            { provider: "claude", sessionId: unstableSid, cwd: unstableCwd },
          ]);
          assert.equal(unstableOut.results[0].deletedCount, 0);
          assert.equal(unstableOut.results[0].blockedCount, 2);
          assert.equal(await exists(unstableTx), true);
          assert.equal((await unstableMgr.listTrash()).entries.length, 0);

          // Restoring directory permissions recovers cleanly!
          await chmod(unstableWsDir, 0o755);
          assert.equal(await unstableIndex.isSessionRunningNow(unstableSid, undefined, { directOnly: true, cwd: unstableCwd }), false);
        }
      } finally {
        for (const d of unstableDirsToRestore) {
          await chmod(d, 0o755).catch(() => undefined);
        }
        await unstablePaseoHost.cleanup();
      }

      // 17. R8-HIGH #2: Transient unreadable/torn Paseo agent JSON MUST retain its tracked path & block claim,
      //     and recover automatically on later checks WITHOUT any parent directory mtime change!
      const transientHost = await makeHost("cascade-r8-transient-agent-json");
      const transientFilesToRestore: string[] = [];
      try {
        const transCwd = "/work/transient-agent";
        const transSid = randomUUID();
        const transWsDir = join(transientHost.paseo, "agents", paseoProjectDirNameFromCwd(transCwd));
        const transAgentFile = join(transWsDir, "ag-transient-r8.json");
        const idlePayload = JSON.stringify({
          id: "ag-transient-r8",
          provider: "claude",
          cwd: transCwd,
          title: "Transient agent",
          lastStatus: "idle",
          createdAt: "2026-12-01T07:00:00Z",
          persistence: { sessionId: transSid },
        });
        const runningPayload = JSON.stringify({
          id: "ag-transient-r8",
          provider: "claude",
          cwd: transCwd,
          title: "Transient agent running",
          lastStatus: "running",
          createdAt: "2026-12-01T07:00:00Z",
          persistence: { sessionId: transSid },
        });
        await writeFileDeep(transAgentFile, idlePayload);
        await age(transWsDir, 3_000);

        const fixedTransNow = Date.now() + 120_000;
        const transIndex = await createPaseoLiveIndex(transientHost.paseo, () => fixedTransNow);
        assert.equal(await transIndex.isSessionRunningNow(transSid, undefined, { directOnly: true, cwd: transCwd }), false);

        // Overwrite existing file in-place with torn JSON (parent dir mtime does NOT change!):
        // MUST retain `transAgentFile` in `filesBySession` & `unreadableFilesByDir` and block (`true`)!
        await writeFile(transAgentFile, "{torn json");
        assert.equal(await transIndex.isSessionRunningNow(transSid, undefined, { directOnly: true, cwd: transCwd }), true);

        // Overwrite in-place with running JSON (still no parent dir mtime change!) -> detects running (`true`)!
        await writeFile(transAgentFile, runningPayload);
        assert.equal(await transIndex.isSessionRunningNow(transSid, undefined, { directOnly: true, cwd: transCwd }), true);

        // Overwrite in-place back to idle JSON (still no parent dir mtime change!) -> recovers cleanly (`false`)!
        await writeFile(transAgentFile, idlePayload);
        assert.equal(await transIndex.isSessionRunningNow(transSid, undefined, { directOnly: true, cwd: transCwd }), false);

        const isNonRootUnixTrans = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
        if (isNonRootUnixTrans) {
          await chmod(transAgentFile, 0o000);
          transientFilesToRestore.push(transAgentFile);
          assert.equal(await transIndex.isSessionRunningNow(transSid, undefined, { directOnly: true, cwd: transCwd }), true);
          await chmod(transAgentFile, 0o644);
          assert.equal(await transIndex.isSessionRunningNow(transSid, undefined, { directOnly: true, cwd: transCwd }), false);
        }
      } finally {
        for (const f of transientFilesToRestore) {
          await chmod(f, 0o644).catch(() => undefined);
        }
        await transientHost.cleanup();
      }

      // 18. R8-HIGH #3:
      //     (a) Regular file replacing Claude `<sessionId>` dir is rejected as `plan_changed` (never emitted as `session-dir`);
      //     (b) Regular file named `subagents` inside `<sessionId>/` sets `incomplete: true` -> `plan_changed`;
      //     (c) Mutation arriving AFTER live checks during `beforeSourceRename` on `"session-dir"` is caught by
      //         `verifyClaudeSubagentsAtClaim` (which now runs AFTER live checks with dir-sig revalidation)!
      const r8ClaudeHost = await makeHost("cascade-r8-claude-dir-reval");
      try {
        const seedR8Id = await writeFullSession(r8ClaudeHost, PROJECT, randomUUID(), "Seed R8");
        const regFileParentId = await writeFullSession(r8ClaudeHost, PROJECT, randomUUID(), "Regular file replacing dir");
        const regFileParentTx = join(r8ClaudeHost.claude, "projects", PROJECT, `${regFileParentId}.jsonl`);
        const regFileDirPath = join(r8ClaudeHost.claude, "projects", PROJECT, regFileParentId);

        const regSubParentId = randomUUID();
        const regSubParentTx = await writeTranscript(r8ClaudeHost, PROJECT, regSubParentId, [
          user(regSubParentId, "Regular file named subagents", { cwd: "/work/app" }),
          assistant(regSubParentId, "Done"),
        ]);
        await writeFileDeep(join(r8ClaudeHost.claude, "projects", PROJECT, regSubParentId, "subagents"), "not a dir");

        const postLiveParentId = await writeFullSession(r8ClaudeHost, PROJECT, randomUUID(), "Post-live mutation target");
        const postLiveParentTx = join(r8ClaudeHost.claude, "projects", PROJECT, `${postLiveParentId}.jsonl`);
        const postLiveLateSub = join(
          r8ClaudeHost.claude,
          "projects",
          PROJECT,
          postLiveParentId,
          "subagents",
          "agent-post-live.jsonl",
        );

        const r8ClaudeMgr = manager(r8ClaudeHost, { recentMs: 60_000 });
        const r8SeedOut = await r8ClaudeMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: seedR8Id, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-r8-high3" },
        );
        assert.equal(r8SeedOut.results[0].deletedCount, 2);

        // (a) Replace cataloged `sessionDir` with a regular file -> `entry()` omits `session-dir`,
        // `assertClaudeSessionDirConfirmedAbsent` rejects non-ENOENT with `plan_changed`!
        await rm(regFileDirPath, { recursive: true, force: true });
        await writeFile(regFileDirPath, "regular file pretending to be session-dir");
        const trashBeforeReg = (await r8ClaudeMgr.listTrash()).entries.length;
        const regFileOut = await r8ClaudeMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: regFileParentId, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-r8-high3" },
        );
        assert.equal(regFileOut.results[0].deletedCount, 0);
        assert.equal(regFileOut.results[0].planChangedCount, 2);
        assert.equal(regFileOut.results[0].skippedReason, "plan_changed");
        assert.equal(await exists(regFileParentTx), true);
        assert.equal((await r8ClaudeMgr.listTrash()).entries.length, trashBeforeReg);

        // (b) Regular file named `subagents` inside `<sessionId>/` -> `incomplete: true` -> `plan_changed`!
        const regSubOut = await r8ClaudeMgr.deleteSessionTreesBatch([
          { provider: "claude", sessionId: regSubParentId, cwd: "/work/app" },
        ]);
        assert.equal(regSubOut.results[0].deletedCount, 0);
        assert.equal(regSubOut.results[0].planChangedCount, 1);
        assert.equal(regSubOut.results[0].skippedReason, "plan_changed");
        assert.equal(await exists(regSubParentTx), true);
        assert.equal((await r8ClaudeMgr.listTrash()).entries.length, trashBeforeReg);

        // (c) Inject a brand-new subagent file DURING the `"session-dir"` live check (inside `beforeSourceRename`
        // right before `verifyClaudeSubagentsAtClaim`!): live check runs FIRST, then `verifyClaudeSubagentsAtClaim`
        // catches the new subagent and rolls back the already-moved `"transcript"` with 0 Trash entries!
        let sessionDirClaimActive = false;
        class PostLiveSubagentTrash extends Trash {
          protected override async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
            await super.writeManifest(trashId, manifest);
            if (manifest.status === "pending" && manifest.sessionId === postLiveParentId && manifest.items[1]?.sourceClaimRel) {
              sessionDirClaimActive = true;
            }
          }
        }
        const fixedPostLiveNow = Date.now() + 120_000;
        let injectedDuringLiveCheck = false;
        class PostLiveInjectManager extends SessionManager {
          protected override async createLiveIndex() {
            const inner = await super.createLiveIndex();
            return {
              get snapshot() {
                return inner.snapshot;
              },
              async isSessionRunningNow(sid: string, ex?: ReadonlySet<string> | string, opts?: { directOnly?: boolean; cwd?: string }) {
                const running = await inner.isSessionRunningNow(sid, ex, opts);
                if (sessionDirClaimActive && sid === postLiveParentId && !injectedDuringLiveCheck) {
                  injectedDuringLiveCheck = true;
                  await writeFileDeep(
                    postLiveLateSub,
                    `${JSON.stringify(user(postLiveParentId, "spawned during live check", { isSidechain: true }))}\n`,
                  );
                }
                return running;
              },
            };
          }
        }
        const postLiveInjectMgr = new PostLiveInjectManager({
          roots: async () => r8ClaudeHost.roots,
          paseoHome: r8ClaudeHost.paseo,
          trashDir: r8ClaudeHost.trash,
          trash: new PostLiveSubagentTrash(r8ClaudeHost.trash, () => fixedPostLiveNow),
          now: () => fixedPostLiveNow,
          alive: () => false,
          recentMs: 60_000,
        });
        const trashBeforePostLive = (await postLiveInjectMgr.listTrash()).entries.length;
        const postLiveOut = await postLiveInjectMgr.deleteSessionTreesBatch([
          { provider: "claude", sessionId: postLiveParentId, cwd: "/work/app" },
        ]);
        assert.equal(injectedDuringLiveCheck, true);
        assert.equal(postLiveOut.results[0].deletedCount, 0);
        assert.equal(postLiveOut.results[0].planChangedCount, 2);
        assert.equal(postLiveOut.results[0].skippedReason, "plan_changed");
        assert.equal(await exists(postLiveParentTx), true);
        assert.equal(await exists(postLiveLateSub), true);
        assert.equal((await postLiveInjectMgr.listTrash()).entries.length, trashBeforePostLive);
      } finally {
        await r8ClaudeHost.cleanup();
      }

      // 19. R8-MED #4: Slow read-only `createPaseoLiveIndex` and `loadLiveBatch` under mutation mutex
      //     MUST be bounded by `deadlineMs`, exiting promptly as `timeout_budget` and releasing the mutex!
      const slowPrepHost = await makeHost("cascade-r8-slow-prep");
      let releaseSlowLiveIdx!: () => void;
      const slowLiveIdxGate = new Promise<void>((resolve) => {
        releaseSlowLiveIdx = resolve;
      });
      let releaseSlowLoadLive!: () => void;
      const slowLoadLiveGate = new Promise<void>((resolve) => {
        releaseSlowLoadLive = resolve;
      });
      try {
        const slowPrepSid = await writeFullSession(slowPrepHost, PROJECT, randomUUID(), "Slow prep session");
        const slowPrepTx = join(slowPrepHost.claude, "projects", PROJECT, `${slowPrepSid}.jsonl`);

        class SlowLiveIdxManager extends SessionManager {
          protected override async createLiveIndex() {
            await slowLiveIdxGate;
            return super.createLiveIndex();
          }
        }
        const slowIdxMgr = new SlowLiveIdxManager({
          roots: async () => slowPrepHost.roots,
          paseoHome: slowPrepHost.paseo,
          trashDir: slowPrepHost.trash,
          alive: () => false,
          recentMs: 60_000,
        });
        const tIdx0 = Date.now();
        const slowIdxOut = await slowIdxMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: slowPrepSid, cwd: "/work/app" }],
          { deadlineMs: tIdx0 + 80 },
        );
        assert.ok(Date.now() - tIdx0 < 1_500, "slow createPaseoLiveIndex must not hold mutex past deadlineMs");
        assert.equal(slowIdxOut.results[0].timedOut, true);
        assert.equal(slowIdxOut.results[0].skippedReason, "timeout_budget");
        await slowIdxMgr.purge([], false); // Proves mutex was released while `slowLiveIdxGate` is still held!
        assert.equal(await exists(slowPrepTx), true);

        class SlowLoadLiveManager extends SessionManager {
          protected override async loadLiveBatch(
            sessions: CatalogSession[],
            existing?: PaseoAgentsSnapshot,
          ) {
            await slowLoadLiveGate;
            return super.loadLiveBatch(sessions, existing);
          }
        }
        const slowBatchMgr = new SlowLoadLiveManager({
          roots: async () => slowPrepHost.roots,
          paseoHome: slowPrepHost.paseo,
          trashDir: slowPrepHost.trash,
          alive: () => false,
          recentMs: 60_000,
        });
        const tBatch0 = Date.now();
        const slowBatchOut = await slowBatchMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: slowPrepSid, cwd: "/work/app" }],
          { deadlineMs: tBatch0 + 80 },
        );
        assert.ok(Date.now() - tBatch0 < 1_500, "slow loadLiveBatch must not hold mutex past deadlineMs");
        assert.equal(slowBatchOut.results[0].timedOut, true);
        assert.equal(slowBatchOut.results[0].skippedReason, "timeout_budget");
        await slowBatchMgr.purge([], false); // Proves mutex was released while `slowLoadLiveGate` is still held!
        assert.equal(await exists(slowPrepTx), true);
      } finally {
        releaseSlowLiveIdx();
        releaseSlowLoadLive();
        await slowPrepHost.cleanup();
      }

      // 20. R8-MED #6: Multi-chunk deletes apply O(deleted + direct children) incremental updates and
      //     coalesce full `assembleCatalog` to AT MOST ONE rebuild on the next full-catalog read!
      const coalesceHost = await makeHost("cascade-r8-coalesce-catalog");
      try {
        const coalId1 = await writeFullSession(coalesceHost, PROJECT, randomUUID(), "Coalesce chunk 1");
        const coalId2 = await writeFullSession(coalesceHost, PROJECT, randomUUID(), "Coalesce chunk 2");
        const coalId3 = await writeFullSession(coalesceHost, PROJECT, randomUUID(), "Coalesce chunk 3");
        const coalId4 = await writeFullSession(coalesceHost, PROJECT, randomUUID(), "Coalesce survivor 4");

        let assembleCalls = 0;
        class CountingAssembleManager extends SessionManager {
          protected override onCatalogAssembled(): void {
            assembleCalls += 1;
          }
        }
        const coalMgr = new CountingAssembleManager({
          roots: async () => coalesceHost.roots,
          paseoHome: coalesceHost.paseo,
          trashDir: coalesceHost.trash,
          alive: () => false,
          recentMs: 60_000,
        });

        // 3 consecutive delete chunks sharing `cleanupBatchGroupId`: ONLY 1 initial `assembleCatalog` scan!
        const c1 = await coalMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: coalId1, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-coalesce-r8" },
        );
        assert.equal(c1.results[0].deletedCount, 2);
        assert.equal(assembleCalls, 1);

        const c2 = await coalMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: coalId2, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-coalesce-r8" },
        );
        assert.equal(c2.results[0].deletedCount, 2);
        assert.equal(assembleCalls, 1, "chunk 2 must apply incremental deletions without full assembleCatalog");

        const c3 = await coalMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: coalId3, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-coalesce-r8" },
        );
        assert.equal(c3.results[0].deletedCount, 2);
        assert.equal(assembleCalls, 1, "chunk 3 must apply incremental deletions without full assembleCatalog");

        // First full-catalog reader triggers EXACTLY 1 coalesced `assembleCatalog` rebuild (total = 2)!
        const listAfterCoalesce = await coalMgr.list(query({ refresh: false }));
        assert.equal(assembleCalls, 2);
        assert.deepEqual(
          listAfterCoalesce.items.map((s) => s.sessionId),
          [coalId4],
        );

        // Subsequent reader does NOT trigger any additional rebuild!
        const listAgain = await coalMgr.list(query({ refresh: false }));
        assert.equal(assembleCalls, 2);
        assert.deepEqual(
          listAgain.items.map((s) => s.sessionId),
          [coalId4],
        );
      } finally {
        await coalesceHost.cleanup();
      }

      // 21. R9-HIGH #1: Unlinked initializing Paseo agent acquiring `sessionId` in-place (with parent dir
      //     mtime unchanged and even under a non-deterministic workspace dir name!) MUST block cleanup!
      const unlinkedHost = await makeHost("cascade-r9-unlinked-agent");
      try {
        const unlinkedCwd = "/work/unlinked-init-r9";
        const unlinkedSid = randomUUID();
        const customWsDir = join(unlinkedHost.paseo, "agents", "custom-ws-unlinked");
        const initAgentFile = join(customWsDir, "ag-init-r9.json");
        await writeFileDeep(
          initAgentFile,
          JSON.stringify({
            id: "ag-init-r9",
            provider: "claude",
            cwd: unlinkedCwd,
            title: "Initializing without sessionId yet",
            lastStatus: "initializing",
            createdAt: "2026-12-01T12:00:00Z",
            persistence: {},
          }),
        );
        await age(customWsDir, 3_000);

        const fixedUnlinkedNow = Date.now() + 120_000;
        const unlinkedIdx = await createPaseoLiveIndex(unlinkedHost.paseo, () => fixedUnlinkedNow);
        // Unlinked agent does NOT falsely block before acquiring `unlinkedSid`.
        assert.equal(await unlinkedIdx.isSessionRunningNow(unlinkedSid, undefined, { directOnly: true, cwd: unlinkedCwd }), false);

        // Overwrite existing file in-place to acquire `unlinkedSid` (dir mtime stays unchanged!):
        await writeFile(
          initAgentFile,
          JSON.stringify({
            id: "ag-init-r9",
            provider: "claude",
            cwd: unlinkedCwd,
            title: "Now linked and running",
            lastStatus: "running",
            createdAt: "2026-12-01T12:00:00Z",
            persistence: { sessionId: unlinkedSid },
          }),
        );
        assert.equal(await unlinkedIdx.isSessionRunningNow(unlinkedSid, undefined, { directOnly: true, cwd: unlinkedCwd }), true);
      } finally {
        await unlinkedHost.cleanup();
      }

      // 22. R9-HIGH #2: Claude `session-dir` post-claim `afterSourceClaim` verification catches a late
      //     root-level subagent written AFTER `beforeSourceRename` returns (right before OS `rename()`)
      //     and rolls back BOTH `session-dir` and `transcript` cleanly with 0 Trash entries!
      const afterClaimHost = await makeHost("cascade-r9-after-source-claim");
      try {
        const acParentId = await writeFullSession(afterClaimHost, PROJECT, randomUUID(), "After-claim rollback parent");
        const acParentTx = join(afterClaimHost.claude, "projects", PROJECT, `${acParentId}.jsonl`);
        const lateRootSubPath = join(
          afterClaimHost.claude,
          "projects",
          PROJECT,
          acParentId,
          "subagents",
          "agent-late-root.jsonl",
        );

        let injectedLateRoot = false;
        class LateRootSubagentTrash extends Trash {
          override moveIn(
            meta: Parameters<Trash["moveIn"]>[0],
            files: Parameters<Trash["moveIn"]>[1],
            afterMove: Parameters<Trash["moveIn"]>[2],
            realpathCache?: Parameters<Trash["moveIn"]>[3],
            beforeCommit?: Parameters<Trash["moveIn"]>[4],
            beforeClaim?: Parameters<Trash["moveIn"]>[5],
            beforeSourceRename?: Parameters<Trash["moveIn"]>[6],
            afterSourceClaim?: Parameters<Trash["moveIn"]>[7],
          ) {
            const wrappedBefore = beforeSourceRename
              ? async (file: PlannedFile, fileIndex: number) => {
                  await beforeSourceRename(file, fileIndex);
                  if (file.kind === "session-dir" && meta.sessionId === acParentId && !injectedLateRoot) {
                    injectedLateRoot = true;
                    await writeFileDeep(
                      lateRootSubPath,
                      `${JSON.stringify(user(acParentId, "late root subagent right before rename", { isSidechain: true }))}\n`,
                    );
                  }
                }
              : undefined;
            return super.moveIn(meta, files, afterMove, realpathCache, beforeCommit, beforeClaim, wrappedBefore, afterSourceClaim);
          }
        }
        const fixedAcNow = Date.now() + 120_000;
        const acMgr = manager(afterClaimHost, {
          now: () => fixedAcNow,
          trash: new LateRootSubagentTrash(afterClaimHost.trash, () => fixedAcNow),
          recentMs: 60_000,
        });
        const acOut = await acMgr.deleteSessionTreesBatch([
          { provider: "claude", sessionId: acParentId, cwd: "/work/app" },
        ]);
        assert.equal(injectedLateRoot, true);
        assert.equal(acOut.results[0].deletedCount, 0);
        assert.equal(acOut.results[0].planChangedCount, 2);
        assert.equal(acOut.results[0].skippedReason, "plan_changed");
        assert.equal(acOut.results[0].trashedAny, false);
        assert.equal(await exists(acParentTx), true);
        assert.equal(await exists(lateRootSubPath), true);
        assert.equal((await acMgr.listTrash()).entries.length, 0);
      } finally {
        await afterClaimHost.cleanup();
      }

      // 23. R9-HIGH #3: Non-`ENOENT` FS errors (`chmod 0o000`) on Codex `thread-writer-locks/` / `.lock`
      //     and Claude `sessions/` MUST fail closed (`running`) rather than open!
      const isNonRootUnixR9 = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
      if (isNonRootUnixR9) {
        const permHost = await makeHost("cascade-r9-native-fail-closed");
        const permDirsToRestore: string[] = [];
        try {
          const permCodex = await writeFullCodexSession(permHost, { cwd: "/work/app", title: "Perm-locked codex" });
          const permClaudeId = await writeFullSession(permHost, PROJECT, randomUUID(), "Perm-locked claude");
          const permClaudeTx = join(permHost.claude, "projects", PROJECT, `${permClaudeId}.jsonl`);
          const codexLocksDir = join(permHost.codex, "thread-writer-locks");
          const claudeSessionsDir = join(permHost.claude, "sessions");
          await mkdir(codexLocksDir, { recursive: true });
          await mkdir(claudeSessionsDir, { recursive: true });
          await chmod(codexLocksDir, 0o000);
          permDirsToRestore.push(codexLocksDir);
          await chmod(claudeSessionsDir, 0o000);
          permDirsToRestore.push(claudeSessionsDir);

          assert.equal(await codexLockSessionIds(permHost.codex), null);
          assert.equal(await codexLockExists(permHost.codex, permCodex.sessionId), true);
          assert.equal(await createClaudeLiveChecker(() => false)(permHost.claude, permClaudeId, { bypassCache: true }), true);

          const permMgr = manager(permHost, { recentMs: 60_000 });
          const permOut = await permMgr.deleteSessionTreesBatch([
            { provider: "codex", sessionId: permCodex.sessionId, cwd: "/work/app" },
            { provider: "claude", sessionId: permClaudeId, cwd: "/work/app" },
          ]);
          assert.equal(permOut.results[0].deletedCount, 0);
          assert.equal(permOut.results[0].blockedCount, 1);
          assert.equal(permOut.results[1].deletedCount, 0);
          assert.equal(permOut.results[1].blockedCount, 2);
          assert.equal(await exists(permCodex.rolloutPath), true);
          assert.equal(await exists(permClaudeTx), true);
          assert.equal((await permMgr.listTrash()).entries.length, 0);
        } finally {
          for (const d of permDirsToRestore) {
            await chmod(d, 0o755).catch(() => undefined);
          }
          await permHost.cleanup();
        }
      }

      // 24. R9-MED #4: Unstable Paseo refresh MUST leave existing indexed records intact (staged publish)!
      if (isNonRootUnixR9) {
        const stagedHost = await makeHost("cascade-r9-staged-publish");
        const stagedDirsToRestore: string[] = [];
        try {
          const stagedCwd = "/work/staged-r9";
          const stagedSid = randomUUID();
          const stagedWsDir = join(stagedHost.paseo, "agents", paseoProjectDirNameFromCwd(stagedCwd));
          await writeFileDeep(
            join(stagedWsDir, "ag-staged-run.json"),
            JSON.stringify({
              id: "ag-staged-run",
              provider: "claude",
              cwd: stagedCwd,
              title: "Staged running agent",
              lastStatus: "running",
              createdAt: "2026-12-01T12:00:00Z",
              persistence: { sessionId: stagedSid },
            }),
          );
          const stagedIdx = await createPaseoLiveIndex(stagedHost.paseo);
          assert.equal(stagedIdx.snapshot.runningAgentIdsBySession.get(stagedSid)?.has("ag-staged-run"), true);

          await chmod(stagedWsDir, 0o000);
          stagedDirsToRestore.push(stagedWsDir);
          assert.equal(await stagedIdx.isSessionRunningNow(stagedSid, undefined, { directOnly: true, cwd: stagedCwd }), true);
          // Existing indexed running record MUST remain intact in snapshot after unstable refresh!
          assert.equal(stagedIdx.snapshot.runningAgentIdsBySession.get(stagedSid)?.has("ag-staged-run"), true);
        } finally {
          for (const d of stagedDirsToRestore) {
            await chmod(d, 0o755).catch(() => undefined);
          }
          await stagedHost.cleanup();
        }
      }

      // 25. R9-MED #5: Slow read-only tree planning (`resolveCanonicalDir`, `collectAgentTree`,
      //     `probeClaudeSessionDirAbsent`) MUST be bounded by `deadlineMs` under mutex!
      const slowPlanHost = await makeHost("cascade-r9-slow-plan");
      let releaseSlowCanon!: () => void;
      const slowCanonGate = new Promise<void>((resolve) => {
        releaseSlowCanon = resolve;
      });
      let releaseSlowTree!: () => void;
      const slowTreeGate = new Promise<void>((resolve) => {
        releaseSlowTree = resolve;
      });
      let releaseSlowProbe!: () => void;
      const slowProbeGate = new Promise<void>((resolve) => {
        releaseSlowProbe = resolve;
      });
      try {
        const slowPlanSid = randomUUID();
        const slowPlanTx = await writeTranscript(slowPlanHost, PROJECT, slowPlanSid, [
          user(slowPlanSid, "No session dir for slow plan", { cwd: "/work/app" }),
          assistant(slowPlanSid, "Done"),
        ]);

        class SlowCanonManager extends SessionManager {
          protected override async resolveCanonicalDir(dir: string) {
            await slowCanonGate;
            return super.resolveCanonicalDir(dir);
          }
        }
        const slowCanonMgr = new SlowCanonManager({
          roots: async () => slowPlanHost.roots,
          paseoHome: slowPlanHost.paseo,
          trashDir: slowPlanHost.trash,
          alive: () => false,
          recentMs: 60_000,
        });
        const tCanon0 = Date.now();
        const canonOut = await slowCanonMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: slowPlanSid, cwd: "/work/app", providerProfileDir: slowPlanHost.claude }],
          { deadlineMs: tCanon0 + 80 },
        );
        assert.ok(Date.now() - tCanon0 < 1_500);
        assert.equal(canonOut.results[0].timedOut, true);
        assert.equal(canonOut.results[0].skippedReason, "timeout_budget");
        await slowCanonMgr.purge([], false);

        class SlowTreeManager extends SessionManager {
          protected override async beforeCollectAgentTree() {
            await slowTreeGate;
          }
        }
        const slowTreeMgr = new SlowTreeManager({
          roots: async () => slowPlanHost.roots,
          paseoHome: slowPlanHost.paseo,
          trashDir: slowPlanHost.trash,
          alive: () => false,
          recentMs: 60_000,
        });
        const tTree0 = Date.now();
        const treeOut = await slowTreeMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: slowPlanSid, cwd: "/work/app" }],
          { deadlineMs: tTree0 + 80 },
        );
        assert.ok(Date.now() - tTree0 < 1_500);
        assert.equal(treeOut.results[0].timedOut, true);
        assert.equal(treeOut.results[0].skippedReason, "timeout_budget");
        await slowTreeMgr.purge([], false);

        class SlowProbeManager extends SessionManager {
          protected override async probeClaudeSessionDirAbsent(session: CatalogSession) {
            await slowProbeGate;
            return super.probeClaudeSessionDirAbsent(session);
          }
        }
        const slowProbeMgr = new SlowProbeManager({
          roots: async () => slowPlanHost.roots,
          paseoHome: slowPlanHost.paseo,
          trashDir: slowPlanHost.trash,
          alive: () => false,
          recentMs: 60_000,
        });
        const tProbe0 = Date.now();
        const probeOut = await slowProbeMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: slowPlanSid, cwd: "/work/app" }],
          { deadlineMs: tProbe0 + 80 },
        );
        assert.ok(Date.now() - tProbe0 < 1_500);
        assert.equal(probeOut.results[0].timedOut, true);
        assert.equal(probeOut.results[0].skippedReason, "timeout_budget");
        await slowProbeMgr.purge([], false);
        assert.equal(await exists(slowPlanTx), true);
      } finally {
        releaseSlowCanon();
        releaseSlowTree();
        releaseSlowProbe();
        await slowPlanHost.cleanup();
      }

      // 26. R9-MED #7: Concurrent `materializeCatalog()` during Chunk B MUST NOT resurrect Chunk A's
      //     deleted rows, AND `listMatchingKeys()` MUST see pending deletions immediately!
      const genHost = await makeHost("cascade-r9-catalog-gen");
      try {
        const g1 = await writeFullSession(genHost, PROJECT, randomUUID(), "Gen session 1");
        const g2 = await writeFullSession(genHost, PROJECT, randomUUID(), "Gen session 2");
        const g3 = await writeFullSession(genHost, PROJECT, randomUUID(), "Gen session 3");

        let triggerConcurrentMaterialize = false;
        let materializedDuringChunkB = false;
        let genMgrRef: SessionManager | null = null;
        class ConcurrentReadTrash extends Trash {
          protected override async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
            await super.writeManifest(trashId, manifest);
            if (triggerConcurrentMaterialize && !materializedDuringChunkB && manifest.sessionId === g3 && manifest.items[0]?.sourceClaimRel) {
              materializedDuringChunkB = true;
              // Simulate a concurrent full-catalog reader running `materializeCatalog()` mid-Chunk-B!
              await genMgrRef?.list(query({ refresh: false }));
            }
          }
        }
        const fixedGenNow = Date.now() + 120_000;
        const genMgr = manager(genHost, {
          now: () => fixedGenNow,
          trash: new ConcurrentReadTrash(genHost.trash, () => fixedGenNow),
          recentMs: 60_000,
        });
        genMgrRef = genMgr;

        // Chunk A deletes `g1` incrementally -> `listMatchingKeys` MUST see `g1` deleted immediately!
        const chunkAOut = await genMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: g1, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-gen-r9" },
        );
        assert.equal(chunkAOut.results[0].deletedCount, 2);
        const matchKeysAfterA = await genMgr.listMatchingKeys(query({ refresh: false }));
        const g1Key = sessionKey(genHost.root.id, PROJECT, g1, "claude");
        const g2Key = sessionKey(genHost.root.id, PROJECT, g2, "claude");
        const g3Key = sessionKey(genHost.root.id, PROJECT, g3, "claude");
        assert.equal(matchKeysAfterA.keys.includes(g1Key), false);
        assert.equal(matchKeysAfterA.keys.includes(g2Key), true);
        assert.equal(matchKeysAfterA.keys.includes(g3Key), true);

        // Chunk B1 deletes `g2` (pending deletion), then Chunk B2 deletes `g3` while a concurrent `list()`
        // calls `materializeCatalog()` mid-flight -> NEITHER `g1` NOR `g2` NOR `g3` may be resurrected!
        const chunkB1Out = await genMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: g2, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-gen-r9" },
        );
        assert.equal(chunkB1Out.results[0].deletedCount, 2);
        triggerConcurrentMaterialize = true;
        const chunkB2Out = await genMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: g3, cwd: "/work/app" }],
          { cleanupBatchGroupId: "grp-gen-r9" },
        );
        assert.equal(materializedDuringChunkB, true);
        assert.equal(chunkB2Out.results[0].deletedCount, 2);

        const finalList = await genMgr.list(query({ refresh: false }));
        assert.equal(finalList.items.length, 0);
        const finalMatchKeys = await genMgr.listMatchingKeys(query({ refresh: false }));
        assert.equal(finalMatchKeys.keys.length, 0);
      } finally {
        await genHost.cleanup();
      }

      // 27. R9-MED #8: Bulk sibling deletion groups parent/lookup removals once per parent cleanly!
      const bulkSibHost = await makeHost("cascade-r9-bulk-siblings");
      try {
        const bulkParent = await writeFullCodexSession(bulkSibHost, { cwd: "/work/app", title: "Bulk parent" });
        const childIds: string[] = [];
        for (let idx = 0; idx < 5; idx += 1) {
          const cid = randomUUID();
          childIds.push(cid);
          const childRollout = join(
            bulkSibHost.codex,
            "sessions/2026/11/24",
            `rollout-2026-11-24T06-0${idx}-00-${cid}.jsonl`,
          );
          await writeFileDeep(
            childRollout,
            `${[
              JSON.stringify({
                timestamp: `2026-11-24T06:0${idx}:00.000Z`,
                type: "session_meta",
                payload: {
                  id: cid,
                  session_id: cid,
                  cwd: "/work/app",
                  source: { subagent: { thread_spawn: { parent_thread_id: bulkParent.sessionId, depth: 1 } } },
                },
              }),
              JSON.stringify({
                timestamp: `2026-11-24T06:0${idx}:01.000Z`,
                type: "response_item",
                payload: { type: "message", role: "user", content: [{ type: "input_text", text: `Child ${idx}` }] },
              }),
            ].join("\n")}\n`,
          );
        }
        const bulkSibMgr = manager(bulkSibHost, { recentMs: 60_000 });
        await bulkSibMgr.list(query({ refresh: true }));

        // Delete 4 of the 5 sibling children in ONE batch, leaving `bulkParent` + `childIds[4]`.
        const bulkDel = await bulkSibMgr.deleteSessionTreesBatch(
          childIds.slice(0, 4).map((cid) => ({ provider: "codex" as const, sessionId: cid, cwd: "/work/app" })),
        );
        assert.equal(bulkDel.deletedSessionsCount, 4);

        const parentStats = await bulkSibMgr.lookupCatalogTreeStats("codex", bulkParent.sessionId, "/work/app");
        assert.equal(parentStats.linkedSessionCount, 2);
        assert.equal(parentStats.linkedSubagentCount, 1);

        const bulkListAfter = await bulkSibMgr.list(query({ refresh: false }));
        const parentRow = bulkListAfter.items.find((s) => s.sessionId === bulkParent.sessionId);
        assert.ok(parentRow);
        assert.equal(parentRow.childCount, 1);
      } finally {
        await bulkSibHost.cleanup();
      }

      // 28. R10-HIGH #3: Unreadable Antigravity `conversation_summaries.db` (`chmod 0o000`) MUST fail closed
      //     as `"running"` (blocking deletion!), while a confirmed absent (`ENOENT`) DB allows deletion!
      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        const agyDbHost = await makeHost("cascade-r10-agy-unreadable-db");
        const agyDbPath = join(agyDbHost.antigravity, "conversation_summaries.db");
        let agyDbUnreadable = false;
        try {
          const agyUnreadableSid = await writeFullAntigravitySession(agyDbHost, {
            cwd: "/work/app",
            title: "Unreadable summaries DB session",
          });
          const agyAbsentSid = await writeFullAntigravitySession(agyDbHost, {
            cwd: "/work/app",
            title: "Absent summaries DB session",
          });
          await age(join(agyDbHost.antigravity, "presence", `${agyUnreadableSid}.lock`), 120_000);
          await age(join(agyDbHost.antigravity, "presence", `${agyAbsentSid}.lock`), 120_000);

          const summaryDb = new DatabaseSync(agyDbPath);
          summaryDb.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, status TEXT, not_fully_idle INTEGER, last_modified_time TEXT)",
          );
          summaryDb.close();

          assert.equal(await isAntigravitySessionLive(agyDbHost.antigravity, agyUnreadableSid), null);
          await chmod(agyDbPath, 0o000);
          agyDbUnreadable = true;
          assert.equal(await isAntigravitySessionLive(agyDbHost.antigravity, agyUnreadableSid), "running");

          const agyDbMgr = manager(agyDbHost, { recentMs: 60_000 });
          const blockedOut = await agyDbMgr.deleteSessionTreesBatch([
            { provider: "antigravity", sessionId: agyUnreadableSid, cwd: "/work/app" },
          ]);
          assert.equal(blockedOut.results[0].blockedCount, 1);
          assert.equal(blockedOut.results[0].deletedCount, 0);
          assert.equal(await exists(join(agyDbHost.antigravity, "conversations", `${agyUnreadableSid}.db`)), true);

          await chmod(agyDbPath, 0o644);
          agyDbUnreadable = false;
          await rm(agyDbPath);
          assert.equal(await isAntigravitySessionLive(agyDbHost.antigravity, agyAbsentSid), null);

          const absentOut = await agyDbMgr.deleteSessionTreesBatch([
            { provider: "antigravity", sessionId: agyAbsentSid, cwd: "/work/app" },
          ]);
          assert.equal(absentOut.results[0].deletedCount, 1);
          assert.equal(absentOut.results[0].blockedCount, 0);
          assert.equal(await exists(join(agyDbHost.antigravity, "conversations", `${agyAbsentSid}.db`)), false);
        } finally {
          if (agyDbUnreadable) {
            await chmod(agyDbPath, 0o644).catch(() => undefined);
          }
          await agyDbHost.cleanup();
        }
      }

      // 29. R10-HIGH #4: Previously-unreadable Paseo agent re-probed as valid with `cwd` + NO `sessionId`
      //     MUST register its `cwd` in `dirsByCwd` so a subsequent in-place `sessionId` claim in a
      //     custom-named workspace is caught even in `directOnly: true` mode with multiple workspaces!
      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        const reprobeHost = await makeHost("cascade-r10-reprobe-unlinked-cwd");
        const reprobeCwd = "/work/custom-reprobe-r10";
        const reprobeSid = randomUUID();
        const decoyWsDir = join(reprobeHost.paseo, "agents", "decoy-ws-r10");
        const customWsDir = join(reprobeHost.paseo, "agents", "custom-ws-reprobe-r10");
        const reprobeFile = join(customWsDir, "ag-reprobe-r10.json");
        let reprobeChmodded = false;
        try {
          await writeFileDeep(
            join(decoyWsDir, "ag-decoy-r10.json"),
            JSON.stringify({
              id: "ag-decoy-r10",
              provider: "claude",
              cwd: "/work/other-decoy",
              title: "Decoy workspace agent",
              lastStatus: "closed",
              archivedAt: "2026-12-01T00:00:00Z",
              createdAt: "2026-12-01T00:00:00Z",
              persistence: { sessionId: randomUUID() },
            }),
          );
          await writeFileDeep(reprobeFile, "{}");
          await chmod(reprobeFile, 0o000);
          reprobeChmodded = true;
          await age(customWsDir, 3_000);

          const fixedReprobeNow = Date.now() + 120_000;
          const reprobeIdx = await createPaseoLiveIndex(reprobeHost.paseo, () => fixedReprobeNow);

          // Make the previously-unreadable file readable IN-PLACE with `cwd` and NO `sessionId` yet (dir mtime unchanged!).
          await chmod(reprobeFile, 0o644);
          reprobeChmodded = false;
          await writeFile(
            reprobeFile,
            JSON.stringify({
              id: "ag-reprobe-r10",
              provider: "claude",
              cwd: reprobeCwd,
              title: "Recovered initializing agent",
              lastStatus: "initializing",
              createdAt: "2026-12-01T12:00:00Z",
              persistence: {},
            }),
          );

          // Non-direct re-probe clears unreadable, tracks unlinked, AND indexes `reprobeCwd -> customWsDir`!
          assert.equal(await reprobeIdx.isSessionRunningNow(randomUUID()), false);
          assert.equal(
            await reprobeIdx.isSessionRunningNow(reprobeSid, undefined, { directOnly: true, cwd: reprobeCwd }),
            false,
          );

          // In-place `sessionId` claim without changing `customWsDir` mtime MUST now be caught in `directOnly: true`!
          await writeFile(
            reprobeFile,
            JSON.stringify({
              id: "ag-reprobe-r10",
              provider: "claude",
              cwd: reprobeCwd,
              title: "Claimed running agent",
              lastStatus: "running",
              createdAt: "2026-12-01T12:00:00Z",
              persistence: { sessionId: reprobeSid },
            }),
          );
          assert.equal(
            await reprobeIdx.isSessionRunningNow(reprobeSid, undefined, { directOnly: true, cwd: reprobeCwd }),
            true,
          );
        } finally {
          if (reprobeChmodded) {
            await chmod(reprobeFile, 0o644).catch(() => undefined);
          }
          await reprobeHost.cleanup();
        }
      }

      // 30. R10-MED #5: Rejected base refresh (`syncNewOrRemovedBaseDirs`) MUST NOT publish new dirs
      //     OR discard removed existing dirs until the entire staged batch passes verification!
      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        const atomicHost = await makeHost("cascade-r10-atomic-base-stage");
        const existingSid = randomUUID();
        const newGoodSid = randomUUID();
        const existingWsDir = join(atomicHost.paseo, "agents", "ws-existing-r10");
        const goodNewWsDir = join(atomicHost.paseo, "agents", "ws-new-good-r10");
        const badNewWsDir = join(atomicHost.paseo, "agents", "ws-new-bad-r10");
        let badDirLocked = false;
        try {
          await writeFileDeep(
            join(existingWsDir, "ag-existing-r10.json"),
            JSON.stringify({
              id: "ag-existing-r10",
              provider: "claude",
              cwd: "/work/existing-r10",
              title: "Existing running agent",
              lastStatus: "running",
              createdAt: "2026-12-01T12:00:00Z",
              persistence: { sessionId: existingSid },
            }),
          );
          const fixedAtomicNow = Date.now() + 120_000;
          const atomicIdx = await createPaseoLiveIndex(atomicHost.paseo, () => fixedAtomicNow);
          assert.equal(atomicIdx.snapshot.runningAgentIdsBySession.get(existingSid)?.has("ag-existing-r10"), true);

          // Mutate `base`: remove existing dir, add a readable new dir AND an unreadable new dir!
          await rm(existingWsDir, { recursive: true, force: true });
          await writeFileDeep(
            join(goodNewWsDir, "ag-new-good-r10.json"),
            JSON.stringify({
              id: "ag-new-good-r10",
              provider: "claude",
              cwd: "/work/new-good-r10",
              title: "New readable running agent",
              lastStatus: "running",
              createdAt: "2026-12-01T12:01:00Z",
              persistence: { sessionId: newGoodSid },
            }),
          );
          await mkdir(badNewWsDir, { recursive: true });
          await chmod(badNewWsDir, 0o000);
          badDirLocked = true;

          // Unstable base sync fails closed AND leaves existing records intact without prematurely publishing `goodNewWsDir`!
          assert.equal(await atomicIdx.isSessionRunningNow(randomUUID(), undefined, { directOnly: true }), true);
          assert.equal(atomicIdx.snapshot.runningAgentIdsBySession.get(existingSid)?.has("ag-existing-r10"), true);
          assert.equal(atomicIdx.snapshot.bySession.has(newGoodSid), false);

          // Once `badNewWsDir` recovers, base sync atomically publishes `goodNewWsDir` AND prunes `existingWsDir`!
          await chmod(badNewWsDir, 0o755);
          badDirLocked = false;
          assert.equal(await atomicIdx.isSessionRunningNow(randomUUID(), undefined, { directOnly: true }), false);
          assert.equal(atomicIdx.snapshot.bySession.has(existingSid), false);
          assert.equal(atomicIdx.snapshot.runningAgentIdsBySession.get(newGoodSid)?.has("ag-new-good-r10"), true);
        } finally {
          if (badDirLocked) {
            await chmod(badNewWsDir, 0o755).catch(() => undefined);
          }
          await atomicHost.cleanup();
        }
      }

      // 31. R10-MED #6: Slow per-session `planSession()` and `blockedNow()` MUST be bounded by `deadlineMs`
      //     before `moveIn` starts without holding the mutation mutex!
      const slowExecHost = await makeHost("cascade-r10-slow-plan-blocked");
      let releaseSlowPlanSession!: () => void;
      const slowPlanSessionGate = new Promise<void>((resolve) => {
        releaseSlowPlanSession = resolve;
      });
      let releaseSlowBlockedNow!: () => void;
      const slowBlockedNowGate = new Promise<void>((resolve) => {
        releaseSlowBlockedNow = resolve;
      });
      try {
        const slowExecSid = await writeFullSession(slowExecHost, PROJECT, randomUUID(), "Slow plan/blocked session");
        const slowExecTx = join(slowExecHost.claude, "projects", PROJECT, `${slowExecSid}.jsonl`);

        class SlowPlanSessionManager extends SessionManager {
          protected override async beforePlanSession(): Promise<void> {
            await slowPlanSessionGate;
          }
        }
        const slowPlanSessionMgr = new SlowPlanSessionManager({
          roots: async () => slowExecHost.roots,
          paseoHome: slowExecHost.paseo,
          trashDir: slowExecHost.trash,
          alive: () => false,
          recentMs: 60_000,
        });
        const tPlanS0 = Date.now();
        const slowPlanSOut = await slowPlanSessionMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: slowExecSid, cwd: "/work/app" }],
          { deadlineMs: tPlanS0 + 80 },
        );
        assert.ok(Date.now() - tPlanS0 < 1_500, "slow planSession must not hold mutex past deadlineMs");
        assert.equal(slowPlanSOut.results[0].timedOut, true);
        assert.equal(slowPlanSOut.results[0].skippedReason, "timeout_budget");
        assert.equal(slowPlanSOut.results[0].trashedAny, false);
        assert.equal(await exists(slowExecTx), true);
        // Mutex MUST be released immediately even while `slowPlanSessionGate` is still pending!
        await slowPlanSessionMgr.purge([], false);

        class SlowBlockedNowManager extends SessionManager {
          protected override async beforeBlockedNow(): Promise<void> {
            await slowBlockedNowGate;
          }
        }
        const slowBlockedNowMgr = new SlowBlockedNowManager({
          roots: async () => slowExecHost.roots,
          paseoHome: slowExecHost.paseo,
          trashDir: slowExecHost.trash,
          alive: () => false,
          recentMs: 60_000,
        });
        const tBlocked0 = Date.now();
        const slowBlockedOut = await slowBlockedNowMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: slowExecSid, cwd: "/work/app" }],
          { deadlineMs: tBlocked0 + 80 },
        );
        assert.ok(Date.now() - tBlocked0 < 1_500, "slow blockedNow must not hold mutex past deadlineMs");
        assert.equal(slowBlockedOut.results[0].timedOut, true);
        assert.equal(slowBlockedOut.results[0].skippedReason, "timeout_budget");
        assert.equal(slowBlockedOut.results[0].trashedAny, false);
        assert.equal(await exists(slowExecTx), true);
        // Mutex MUST be released immediately even while `slowBlockedNowGate` is still pending!
        await slowBlockedNowMgr.purge([], false);
      } finally {
        releaseSlowPlanSession();
        releaseSlowBlockedNow();
        await slowExecHost.cleanup();
      }

      // 32. R10-MED #7: Concurrent scan publishing a standalone orphan Claude subagent row BETWEEN
      //     `transcript` move and `session-dir` move MUST be reconciled cleanly out of `currentCatalog` & `list().items`!
      const orphanRecHost = await makeHost("cascade-r10-claude-orphan-reconcile");
      try {
        const orphanParentId = await writeFullSession(orphanRecHost, PROJECT, randomUUID(), "Orphan reconcile parent");
        const orphanSubKey = `${orphanRecHost.root.id}/${PROJECT}/${orphanParentId}/subagent/agent-a1`;
        let orphanScanTriggered = false;
        let sawOrphanRowInMidScan = false;
        const orphanMgrRef: { current: SessionManager | null } = { current: null };

        class OrphanScanBetweenMovesTrash extends Trash {
          protected override async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
            await super.writeManifest(trashId, manifest);
            const sessionDirItem = manifest.items.find((it) => it.kind === "session-dir");
            if (
              !orphanScanTriggered &&
              manifest.sessionId === orphanParentId &&
              manifest.status !== "complete" &&
              Boolean(sessionDirItem?.sourceClaimRel)
            ) {
              orphanScanTriggered = true;
              // At this exact point `<parent>.jsonl` has moved away while `<parent>/subagents/agent-a1.jsonl`
              // is still at source -> await a synchronous fresh scan so `this.catalog` publishes the
              // standalone orphan row (`parentKey: null`, `embedded: false`) BEFORE `session-dir` moves!
              const activeMgr = orphanMgrRef.current;
              if (activeMgr) {
                await (activeMgr as unknown as { fresh(): Promise<unknown> }).fresh();
                const midList = await activeMgr.list(query({ refresh: false }));
                sawOrphanRowInMidScan =
                  midList.items.length === 1 &&
                  midList.items[0].key === orphanSubKey &&
                  midList.items[0].parentKey === null;
              }
            }
          }
        }

        const orphanRecMgr = manager(orphanRecHost, {
          recentMs: 60_000,
          trash: new OrphanScanBetweenMovesTrash(orphanRecHost.trash),
        });
        orphanMgrRef.current = orphanRecMgr;
        await orphanRecMgr.list(query({ refresh: true }));

        const orphanDelOut = await orphanRecMgr.deleteSessionTreesBatch([
          { provider: "claude", sessionId: orphanParentId, cwd: "/work/app" },
        ]);
        assert.equal(orphanScanTriggered, true);
        assert.equal(sawOrphanRowInMidScan, true, "mid-move scan must have observed & published the orphan subagent row");
        assert.equal(orphanDelOut.results[0].deletedCount, 2);

        const afterOrphanList = await orphanRecMgr.list(query({ refresh: false }));
        assert.equal(afterOrphanList.items.length, 0);
        const afterOrphanKeys = await orphanRecMgr.listMatchingKeys(query({ refresh: false }));
        assert.equal(afterOrphanKeys.keys.length, 0);
      } finally {
        await orphanRecHost.cleanup();
      }

      // 33. Cleanly closed WAL-header `conversation_summaries.db` (no `-wal`/`-shm`) succeeds under
      //     `allowImmutableFallback: false` without creating sidecars so idle AGY sessions delete cleanly,
      //     while uncheckpointed `-wal` without `-shm`, symlinked sidecar, orphan `-shm`, and live WAL
      //     `RUNNING` rows still fail closed as `"running"`!
      const walHost = await makeHost("cascade-r11-agy-wal-no-shm");
      try {
        const walIdleSid = await writeFullAntigravitySession(walHost, {
          cwd: "/work/app",
          title: "Clean closed WAL idle session",
        });
        const walDirectSid = await writeFullAntigravitySession(walHost, {
          cwd: "/work/app",
          title: "Clean closed WAL direct delete",
        });
        const walBlockedSid = await writeFullAntigravitySession(walHost, {
          cwd: "/work/app",
          title: "Uncheckpointed WAL without shm session",
        });
        for (const sid of [walIdleSid, walDirectSid, walBlockedSid]) {
          await age(join(walHost.antigravity, "presence", `${sid}.lock`), 120_000);
        }
        const walDbPath = join(walHost.antigravity, "conversation_summaries.db");
        const walDb = new DatabaseSync(walDbPath);
        walDb.exec("PRAGMA journal_mode = WAL;");
        walDb.exec(
          "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, status TEXT, not_fully_idle INTEGER, last_modified_time TEXT)",
        );
        walDb.close();
        await rm(`${walDbPath}-shm`, { force: true });
        await rm(`${walDbPath}-wal`, { force: true });

        // Cleanly checkpointed WAL DB without sidecars succeeds under strict read AND creates neither `-wal` nor `-shm`.
        const cleanStrictRes = await querySqliteReadOnlyResult(
          walDbPath,
          "SELECT status FROM conversation_summaries LIMIT 1",
          undefined,
          { allowImmutableFallback: false },
        );
        assert.equal(cleanStrictRes.failed, false);
        assert.deepEqual(cleanStrictRes.rows, []);
        assert.equal(await exists(`${walDbPath}-wal`), false);
        assert.equal(await exists(`${walDbPath}-shm`), false);
        assert.equal(await isAntigravitySessionLive(walHost.antigravity, walIdleSid), null);

        const walMgr = manager(walHost, { recentMs: 60_000, now: () => Date.now() + 120_000 });
        const walListed = await walMgr.list(query({ provider: "antigravity" }));
        const directKey = walListed.items.find((item) => item.sessionId === walDirectSid)?.key;
        assert.ok(directKey);
        const directPrev = await walMgr.previewDelete([directKey]);
        assert.equal(directPrev.deletable, 1);
        const directDel = await walMgr.deleteSessions([{ key: directKey, fingerprint: directPrev.items[0].fingerprint }]);
        assert.equal(directDel.results[0].ok, true);
        assert.equal(await exists(join(walHost.antigravity, "conversations", `${walDirectSid}.db`)), false);

        const cleanTreeDel = await walMgr.deleteSessionTreesBatch([
          { provider: "antigravity", sessionId: walIdleSid, cwd: "/work/app" },
        ]);
        assert.equal(cleanTreeDel.results[0].deletedCount, 1);
        assert.equal(cleanTreeDel.results[0].blockedCount, 0);
        assert.equal(await exists(`${walDbPath}-wal`), false);
        assert.equal(await exists(`${walDbPath}-shm`), false);

        // Present `-wal` without `-shm` fails closed as `"running"` without creating `-shm`,
        // while default read-only query (`allowImmutableFallback: true`) still reads cleanly!
        await writeFile(`${walDbPath}-wal`, "uncheckpointed-wal-placeholder");
        const strictWalOnly = await querySqliteReadOnlyResult(
          walDbPath,
          "SELECT status FROM conversation_summaries LIMIT 1",
          undefined,
          { allowImmutableFallback: false },
        );
        assert.equal(strictWalOnly.rows, null);
        assert.equal(strictWalOnly.failed, true);
        assert.equal(await exists(`${walDbPath}-shm`), false);
        assert.equal(await isAntigravitySessionLive(walHost.antigravity, walBlockedSid), "running");
        const blockedDel = await walMgr.deleteSessionTreesBatch([
          { provider: "antigravity", sessionId: walBlockedSid, cwd: "/work/app" },
        ]);
        assert.equal(blockedDel.results[0].blockedCount, 1);
        assert.equal(blockedDel.results[0].deletedCount, 0);
        assert.equal(await exists(join(walHost.antigravity, "conversations", `${walBlockedSid}.db`)), true);
        assert.equal(await exists(`${walDbPath}-shm`), false);

        const defaultRes = await querySqliteReadOnlyResult(walDbPath, "SELECT status FROM conversation_summaries LIMIT 1");
        assert.equal(defaultRes.failed, false);
        assert.deepEqual(defaultRes.rows, []);
        assert.equal(await exists(`${walDbPath}-shm`), false);

        // Symlinked `-wal` and orphan `-shm` (without `-wal`) both fail closed without creating sidecars.
        await rm(`${walDbPath}-wal`, { force: true });
        const dummyWalTarget = join(walHost.base, "wal-symlink-target");
        await writeFile(dummyWalTarget, "x");
        await symlink(dummyWalTarget, `${walDbPath}-wal`);
        assert.equal(await isAntigravitySessionLive(walHost.antigravity, walBlockedSid), "running");
        await rm(`${walDbPath}-wal`, { force: true });
        await writeFile(`${walDbPath}-shm`, "orphan-shm");
        assert.equal(await isAntigravitySessionLive(walHost.antigravity, walBlockedSid), "running");
        assert.equal(await exists(`${walDbPath}-wal`), false);
        await rm(`${walDbPath}-shm`, { force: true });

        // Live WAL writer holding `-wal` + `-shm` with an uncheckpointed RUNNING row blocks via locking-aware read.
        const liveWriter = new DatabaseSync(walDbPath);
        try {
          liveWriter.exec("PRAGMA wal_autocheckpoint = 0;");
          liveWriter
            .prepare("INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, last_modified_time) VALUES (?, ?, ?, ?)")
            .run(walBlockedSid, "CASCADE_RUN_STATUS_RUNNING", 1, new Date().toISOString());
          assert.equal(await isAntigravitySessionLive(walHost.antigravity, walBlockedSid), "running");
        } finally {
          liveWriter.close();
        }
      } finally {
        await walHost.cleanup();
      }

      // 34. R11-MED #6: Slow pre-publish payload readability walk inside `Trash.moveIn` MUST be bounded by
      //     `deadlineMs` before any source rename, cleaning up `.staging-*` and releasing the mutation mutex!
      const slowReadHost = await makeHost("cascade-r11-slow-readability");
      let releaseSlowReadability!: () => void;
      const slowReadabilityGate = new Promise<void>((resolve) => {
        releaseSlowReadability = resolve;
      });
      try {
        const slowReadSid = await writeFullSession(slowReadHost, PROJECT, randomUUID(), "Slow readability walk session");
        const slowReadTx = join(slowReadHost.claude, "projects", PROJECT, `${slowReadSid}.jsonl`);
        const slowReadDir = join(slowReadHost.claude, "projects", PROJECT, slowReadSid);

        class SlowReadabilityTrash extends Trash {
          protected override async checkPayloadReadable(absPath: string, checkDeadline?: () => void): Promise<void> {
            await slowReadabilityGate;
            await super.checkPayloadReadable(absPath, checkDeadline);
          }
        }
        const slowReadMgr = manager(slowReadHost, {
          recentMs: 60_000,
          trash: new SlowReadabilityTrash(slowReadHost.trash),
        });
        const tRead0 = Date.now();
        const slowReadOut = await slowReadMgr.deleteSessionTreesBatch(
          [{ provider: "claude", sessionId: slowReadSid, cwd: "/work/app" }],
          { deadlineMs: tRead0 + 80 },
        );
        assert.ok(Date.now() - tRead0 < 1_500, "slow pre-publish readability walk must not hold mutex past deadlineMs");
        assert.equal(slowReadOut.results[0].timedOut, true);
        assert.equal(slowReadOut.results[0].skippedReason, "timeout_budget");
        assert.equal(slowReadOut.results[0].trashedAny, false);
        assert.equal(await exists(slowReadTx), true);
        assert.equal(await exists(slowReadDir), true);
        assert.equal((await slowReadMgr.listTrash()).entries.length, 0);
        const trashEntriesAfterTimeout = await readdir(slowReadHost.trash).catch(() => [] as string[]);
        assert.equal(trashEntriesAfterTimeout.filter((name) => name.startsWith(".staging-")).length, 0);
        // Mutex MUST be released immediately even while `slowReadabilityGate` is still pending!
        await slowReadMgr.purge([], false);
      } finally {
        releaseSlowReadability();
        await slowReadHost.cleanup();
      }
    } finally {
      await host.cleanup();
    }
  });

  it("caches closed-WAL AGY summaries per batch, renames same-volume subdirs safely, catches late brain-dir descendant writes, and reuses unchanged catalog telemetry", async () => {
    const host = await makeHost("agy-wal-perf-reg");
    try {
      // 1. Batch AGY live checker invalidates on summary DB updates, per-session -wal, and never caches errors.
      const sid = await writeFullAntigravitySession(host, { cwd: "/work/app", title: "Batch checker session" });
      await age(join(host.antigravity, "presence", `${sid}.lock`), 120_000);
      const dbPath = join(host.antigravity, "conversation_summaries.db");
      const initDb = new DatabaseSync(dbPath);
      initDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, status TEXT, not_fully_idle INTEGER, last_modified_time TEXT)");
      initDb.close();
      await rm(`${dbPath}-wal`, { force: true });
      await rm(`${dbPath}-shm`, { force: true });

      const checker = createAntigravityLiveChecker();
      const nowMs = Date.now();
      assert.equal(await checker(host.antigravity, sid, nowMs, 60_000), null);
      const convWal = join(host.antigravity, "conversations", `${sid}.db-wal`);
      await writeFile(convWal, "active");
      assert.equal(await checker(host.antigravity, sid, nowMs, 60_000), "running");
      await rm(convWal, { force: true });
      await writeFile(`${dbPath}-wal`, "uncheckpointed");
      assert.equal(await checker(host.antigravity, sid, nowMs, 60_000), "running");
      await rm(`${dbPath}-wal`, { force: true });
      assert.equal(await checker(host.antigravity, sid, nowMs, 60_000), null);
      const updDb = new DatabaseSync(dbPath);
      updDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)").run(sid, "CASCADE_RUN_STATUS_RUNNING", 1, new Date(nowMs).toISOString());
      updDb.close();
      await rm(`${dbPath}-wal`, { force: true });
      await rm(`${dbPath}-shm`, { force: true });
      assert.equal(await checker(host.antigravity, sid, nowMs, 60_000), "running");
      const resetDb = new DatabaseSync(dbPath);
      resetDb.prepare("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?").run(sid);
      resetDb.close();
      await rm(`${dbPath}-wal`, { force: true });
      await rm(`${dbPath}-shm`, { force: true });

      // 2. Late descendant mtime update inside AGY brain-dir (while brain root & anchor stay unchanged) blocks as "recent".
      const deepDir = join(host.antigravity, "brain", sid, "scratch", "nested");
      const deepFile = join(deepDir, "note.txt");
      await writeFileDeep(deepFile, "old");
      const lateClock = Date.now() + 120_000;
      class LateBrainWriteManager extends SessionManager {
        touched = false;
        protected override async beforeBlockedNow(): Promise<void> {
          if (!this.touched) {
            this.touched = true;
            await writeFile(deepFile, "fresh");
            await age(deepFile, -120);
          }
        }
      }
      const lateMgr = new LateBrainWriteManager({
        roots: async () => host.roots,
        trash: new Trash(host.trash),
        paseoHome: host.paseo,
        alive: () => false,
        recentMs: 60_000,
        now: () => lateClock,
      });
      const listed = await lateMgr.list(query({ provider: "antigravity" }));
      const key = listed.items[0].key;
      const prev = await lateMgr.previewDelete([key]);
      assert.equal(prev.deletable, 1);
      const del = await lateMgr.deleteSessions([{ key, fingerprint: prev.items[0].fingerprint }]);
      assert.equal(del.results[0].ok, false);
      assert.equal(del.results[0].reason, "recent");
      assert.equal((await lateMgr.listTrash()).entries.length, 0);

      // 3. Same-volume movePath renames nested subdirectories intact.
      const srcDir = join(host.base, "rename-src");
      const dstDir = join(host.base, "rename-dst");
      await writeFileDeep(join(srcDir, "sub", "deep", "item.txt"), "payload");
      await writeFileDeep(join(srcDir, "top.txt"), "top");
      await movePath(srcDir, dstDir);
      assert.equal(await exists(srcDir), false);
      assert.equal(await readFile(join(dstDir, "sub", "deep", "item.txt"), "utf8"), "payload");
      assert.equal(await readFile(join(dstDir, "top.txt"), "utf8"), "top");

      // 4. Warm catalog refresh skips re-parsing unchanged session telemetry and re-parses only modified sessions.
      const c1 = await writeFullSession(host, PROJECT, randomUUID(), "Telemetry keep 1");
      const c2 = await writeFullSession(host, PROJECT, randomUUID(), "Telemetry keep 2");
      for (const cid of [c1, c2]) {
        await appendFile(
          join(host.claude, "projects", PROJECT, `${cid}.jsonl`),
          `${JSON.stringify(assistant(cid, "done", { requestId: `req-${cid}`, message: { role: "assistant", id: `msg-${cid}`, model: "claude-opus-5-5", content: [{ type: "text", text: "done" }], usage: { input_tokens: 10, output_tokens: 5 } } }))}\n`,
        );
      }
      const reuseMgr = manager(host, { recentMs: 60_000 });
      const reader = (reuseMgr as unknown as { telemetryReader: { scan(sessions: readonly CatalogSession[], retain?: ReadonlySet<string>): Promise<Map<string, unknown>> } }).telemetryReader;
      const scannedCounts: number[] = [];
      const origScan = reader.scan.bind(reader);
      reader.scan = (sessions, retain) => {
        scannedCounts.push(sessions.length);
        return origScan(sessions, retain);
      };
      await reuseMgr.list(query({ refresh: true }));
      assert.ok((scannedCounts.at(-1) ?? 0) >= 3);
      await reuseMgr.previewSessionTreesForAgents([{ agentId: "a1", provider: "claude", sessionId: c1, cwd: "/work/app" }]);
      assert.equal(scannedCounts.at(-1), 0, "unchanged sessions reuse prior catalog telemetry");
      await appendFile(join(host.claude, "projects", PROJECT, `${c2}.jsonl`), `${JSON.stringify(user(c2, "follow up"))}\n`);
      await reuseMgr.previewSessionTreesForAgents([{ agentId: "a2", provider: "claude", sessionId: c2, cwd: "/work/app" }]);
      assert.equal(scannedCounts.at(-1), 1, "only the modified session is re-parsed");
    } finally {
      await host.cleanup();
    }
  });
});
