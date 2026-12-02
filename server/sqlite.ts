import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "utf8");

type InspectSqliteFileResult =
  | { status: "absent" }
  | { status: "unreadable" }
  | { status: "ok"; valid: boolean; walHeader: boolean };

async function inspectSqliteFile(dbPath: string): Promise<InspectSqliteFileResult> {
  let size = 0;
  try {
    const info = await lstat(dbPath);
    if (info.isSymbolicLink() || !info.isFile()) return { status: "absent" };
    size = info.size;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "absent" };
    return { status: "unreadable" };
  }
  if (size < 100) return { status: "ok", valid: false, walHeader: false };
  try {
    const handle = await open(dbPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const header = Buffer.alloc(20);
      const { bytesRead } = await handle.read(header, 0, 20, 0);
      if (bytesRead < 20 || !header.subarray(0, 16).equals(SQLITE_MAGIC)) {
        return { status: "ok", valid: false, walHeader: false };
      }
      return { status: "ok", valid: true, walHeader: header[18] === 2 || header[19] === 2 };
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "absent" };
    return { status: "unreadable" };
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
  /** Allow falling back to `immutable=1` URI when locking-aware read-only open fails or WAL lacks `-shm` (default `true`). */
  allowImmutableFallback?: boolean;
}

export async function querySqliteReadOnlyBatch(
  dbPath: string,
  sqls: readonly SqliteStatementSpec[],
  options?: SqliteReadOptions,
): Promise<SqliteBatchResult> {
  if (sqls.length === 0) return { results: [], failed: false };
  const inspected = await inspectSqliteFile(dbPath);
  if (inspected.status === "absent") return { results: sqls.map(() => null), failed: false };
  if (inspected.status === "unreadable" || !inspected.valid) return { results: sqls.map(() => null), failed: true };
  const DatabaseSync = await getDatabaseSync();
  if (!DatabaseSync) return { results: sqls.map(() => null), failed: false };

  const [hasWal, hasShm] = await Promise.all([
    lstat(`${dbPath}-wal`).then(
      (s) => s.isFile(),
      () => false,
    ),
    lstat(`${dbPath}-shm`).then(
      (s) => s.isFile(),
      () => false,
    ),
  ]);
  const allowImmutableFallback = options?.allowImmutableFallback !== false;
  // Never let a read-only open create `-wal` or `-shm` companion files on disk; when callers require
  // strict locking-aware reads (`allowImmutableFallback: false`), fail closed instead of using `immutable=1`.
  if (!hasShm && (inspected.walHeader || hasWal) && !allowImmutableFallback) {
    return { results: sqls.map(() => null), failed: true };
  }
  const immutableUri = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;
  const attempts: Array<{ target: string; options: { readOnly?: boolean; timeout?: number } }> =
    !hasShm && (inspected.walHeader || hasWal)
      ? [{ target: immutableUri, options: { readOnly: true } }]
      : allowImmutableFallback
        ? [
            { target: dbPath, options: { readOnly: true, timeout: 1000 } },
            { target: dbPath, options: { readOnly: true } },
            { target: immutableUri, options: { readOnly: true } },
          ]
        : [
            { target: dbPath, options: { readOnly: true, timeout: 1000 } },
            { target: dbPath, options: { readOnly: true } },
          ];

  for (const attempt of attempts) {
    try {
      const results = tryQueryBatch(DatabaseSync, attempt.target, sqls, attempt.options);
      return { results, failed: false };
    } catch {
      // Try next strategy.
    }
  }
  return { results: sqls.map(() => null), failed: true };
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
