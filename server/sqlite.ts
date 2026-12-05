import { constants, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { sameBigIntStat } from "./safety";

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "utf8");

type SqliteSidecar = "present" | "absent" | "error";

export async function statSqliteSidecar(path: string): Promise<SqliteSidecar> {
  try {
    return (await lstat(path)).isFile() ? "present" : "error";
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? "absent" : "error";
  }
}

export async function statSqliteReadState(dbPath: string): Promise<{
  file: BigIntStats | "absent" | "error";
  wal: SqliteSidecar;
  shm: SqliteSidecar;
}> {
  const [wal, shm] = await Promise.all([
    statSqliteSidecar(`${dbPath}-wal`),
    statSqliteSidecar(`${dbPath}-shm`),
  ]);
  try {
    const info = await lstat(dbPath, { bigint: true });
    return { file: info.isFile() ? info : "error", wal, shm };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return { file: code === "ENOENT" ? "absent" : "error", wal, shm };
  }
}

/** Returns whether the database header uses WAL, or null when it cannot be read and verified. */
async function inspectSqliteHeader(dbPath: string, info: BigIntStats): Promise<boolean | null> {
  if (info.size < 100n || (info.mode & 0o444n) === 0n) return null;
  try {
    const handle = await open(dbPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!sameBigIntStat(info, await handle.stat({ bigint: true }))) return null;
      const header = Buffer.alloc(20);
      const { bytesRead } = await handle.read(header, 0, 20, 0);
      if (bytesRead < 20 || !header.subarray(0, 16).equals(SQLITE_MAGIC)) return null;
      return header[18] === 2 || header[19] === 2;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/**
 * Optional read-only SQLite query helper backed by Node's built-in `node:sqlite` (Node 22.5+).
 * Never writes to agent databases. Handles WAL-mode databases safely by retrying with an
 * immutable read-only file URI when a regular read-only open hits lock or `-shm` restrictions.
 */

interface SqliteStatement {
  all(...params: unknown[]): Record<string, unknown>[];
}

export type SqliteQueryParam = string | number | null;
export type SqliteStatementSpec = string | { sql: string; params?: readonly SqliteQueryParam[] };

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type DatabaseSyncCtor = new (path: string, options?: { readOnly?: boolean; timeout?: number }) => SqliteDatabase;

let cachedCtor: DatabaseSyncCtor | null | undefined;

async function getDatabaseSync(): Promise<DatabaseSyncCtor | null> {
  if (cachedCtor !== undefined) return cachedCtor;
  try {
    const specifier = "node:sqlite";
    const mod = (await import(specifier)) as { DatabaseSync?: DatabaseSyncCtor };
    cachedCtor = mod.DatabaseSync ?? null;
  } catch {
    cachedCtor = null;
  }
  return cachedCtor;
}

export interface SqliteQueryResult {
  rows: Record<string, unknown>[] | null;
  /** True only when the file exists, `node:sqlite` is available, and every read attempt failed. */
  failed: boolean;
}

export interface SqliteBatchResult {
  results: (Record<string, unknown>[] | null)[];
  /** True only when the file exists, `node:sqlite` is available, and every primary read attempt failed. */
  failed: boolean;
}

function runStatement(db: SqliteDatabase, spec: SqliteStatementSpec): Record<string, unknown>[] {
  if (typeof spec === "string") return db.prepare(spec).all();
  return db.prepare(spec.sql).all(...(spec.params ?? []));
}

function tryQueryBatch(
  DatabaseSync: DatabaseSyncCtor,
  target: string,
  sqls: readonly SqliteStatementSpec[],
  options: { readOnly?: boolean; timeout?: number },
): (Record<string, unknown>[] | null)[] {
  let db: SqliteDatabase | null = null;
  try {
    db = new DatabaseSync(target, options);
    const out: (Record<string, unknown>[] | null)[] = [];
    for (let i = 0; i < sqls.length; i += 1) {
      if (i === 0) {
        // Primary query must succeed on this open strategy; otherwise retry with next strategy.
        out.push(runStatement(db, sqls[i]));
      } else {
        try {
          out.push(runStatement(db, sqls[i]));
        } catch {
          // Optional secondary table (e.g. conversations_fts) may not exist on older schemas.
          out.push(null);
        }
      }
    }
    return out;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

export interface SqliteReadOptions {
  /** Allow unverified immutable fallback when locking-aware access is unavailable (default true). */
  allowImmutableFallback?: boolean;
}

export async function querySqliteReadOnlyBatch(
  dbPath: string,
  sqls: readonly SqliteStatementSpec[],
  options?: SqliteReadOptions,
): Promise<SqliteBatchResult> {
  if (sqls.length === 0) return { results: [], failed: false };
  const empty = { results: sqls.map(() => null), failed: false };
  const failed = { ...empty, failed: true };
  const strict = options?.allowImmutableFallback === false;
  let state = await statSqliteReadState(dbPath);
  if (state.wal === "error" || state.shm === "error") return failed;
  if (state.file === "absent") {
    return strict && (state.wal !== "absent" || state.shm !== "absent") ? failed : empty;
  }
  if (state.file === "error") return failed;
  const DatabaseSync = await getDatabaseSync();
  if (!DatabaseSync) return strict ? failed : empty;
  const immutableUri = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const info = state.file;
    if (typeof info === "string" || state.wal === "error" || state.shm === "error") return failed;
    if (strict && state.wal === "present" && state.shm === "absent") return failed;
    const walHeader = await inspectSqliteHeader(dbPath, info);
    const before = await statSqliteReadState(dbPath);
    if (before.wal === "error" || before.shm === "error" || typeof before.file === "string") return failed;
    if (!sameBigIntStat(info, before.file) || before.wal !== state.wal || before.shm !== state.shm) {
      state = before;
      continue;
    }
    if (walHeader === null) return failed;
    const useImmutable = before.shm === "absent" && (walHeader || before.wal === "present");
    if (strict && before.wal === "absent" && before.shm === "present" && walHeader) return failed;
    const strategies: Array<{ target: string; timeout?: number }> = useImmutable
      ? [{ target: immutableUri }]
      : [{ target: dbPath, timeout: 1000 }, { target: dbPath }];
    if (!strict && !useImmutable) strategies.push({ target: immutableUri });
    let results: SqliteBatchResult["results"] | undefined;
    for (const { target, timeout } of strategies) {
      try {
        results = tryQueryBatch(DatabaseSync, target, sqls, { readOnly: true, ...(timeout === undefined ? {} : { timeout }) });
        break;
      } catch {
        // Try the next open strategy.
      }
    }
    if (strict && useImmutable) {
      // A checkpointed WAL database retains its WAL header even after both sidecars are removed.
      // Accept its immutable read only if the file stayed unchanged and both sidecars stayed absent.
      const after = await statSqliteReadState(dbPath);
      if (after.wal === "error" || after.shm === "error" || typeof after.file === "string") return failed;
      if (after.wal !== "absent" || after.shm !== "absent" || !sameBigIntStat(info, after.file)) {
        state = after;
        continue;
      }
    }
    return results ? { results, failed: false } : failed;
  }
  return failed;
}

export async function querySqliteReadOnlyResult(
  dbPath: string,
  sql: string,
  params?: readonly SqliteQueryParam[],
  options?: SqliteReadOptions,
): Promise<SqliteQueryResult> {
  const spec: SqliteStatementSpec = params && params.length > 0 ? { sql, params } : sql;
  const { results, failed } = await querySqliteReadOnlyBatch(dbPath, [spec], options);
  return { rows: results[0] ?? null, failed };
}

export async function querySqliteReadOnly(
  dbPath: string,
  sql: string,
  params?: readonly SqliteQueryParam[],
): Promise<Record<string, unknown>[] | null> {
  const { rows } = await querySqliteReadOnlyResult(dbPath, sql, params);
  return rows;
}
