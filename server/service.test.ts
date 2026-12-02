import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, cp, lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ConversationInputSchema } from "../shared/conversation-schema";
import { hostKey, resumeCommand } from "../shared/format";
import { DeleteInputSchema, DetailOutputSchema, ListInputSchema, ListOutputSchema, PurgeInputSchema, RestoreInputSchema, TrashListOutputSchema } from "../shared/schema";
import { AgentTelemetryInputSchema, UsageQueryInputSchema } from "../shared/usage-schema";
import { discoverRoots, rootId } from "./roots";
import { sessionKey } from "./scanner";
import { SessionManager } from "./service";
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
