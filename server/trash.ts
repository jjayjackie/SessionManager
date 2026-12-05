import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, type Dirent, type Stats } from "node:fs";
import {
  access,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  symlink,
  utimes,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { FileKindSchema, ProviderSchema, TRASH_ID, type ProviderId, type ReasonCode, type TrashEntry } from "../shared/schema";
import type { PlannedFile } from "./artifacts";
import type { AgentRoot } from "./roots";
import {
  assertContained,
  assertRestorable,
  mapConcurrent,
  resolveRelative,
  toRelative,
  TREE_SIZE_MAX_DIR_DEPTH,
  treeSize,
  UnsafePathError,
  walkTree,
} from "./safety";
import { restoreToAntigravityIndex, restoreToCodexIndex, restoreToIndex, type BatchIndexSession } from "./sessions-index";

/**
 * Recoverable deletion across Claude Code, Codex, and Antigravity. Each deleted session becomes
 * `<trash>/<trash id>/` holding `manifest.json` and `payload/<n>` for every moved file or
 * directory. The manifest records each item's path relative to its provider directory; restore
 * re-validates those paths against the provider's allowlist, so an edited manifest cannot write
 * outside a configured agent directory.
 */

const SAFE_SCOPE = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/-]{1,255}$/;

const PayloadInventoryEntrySchema = z.object({
  rel: z.string(),
  kind: z.enum(["file", "symlink", "dir"]),
  size: z.number(),
  sha256: z.string().optional(),
  linkTarget: z.string().optional(),
});
type PayloadInventoryEntry = z.infer<typeof PayloadInventoryEntrySchema>;

const ManifestBaseSchema = z.object({
  trashId: z.string().regex(TRASH_ID),
  status: z.enum(["pending", "complete"]),
  key: z.string(),
  sessionId: z.string(),
  title: z.string(),
  cwd: z.string(),
  rootPath: z.string(),
  projectDir: z.string().regex(SAFE_SCOPE),
  deletedAt: z.string(),
  items: z.array(
    z.object({
      rel: z.string(),
      kind: FileKindSchema,
      bytes: z.number(),
      stored: z.string().regex(/^\d{1,6}$/),
      claimName: z.string().regex(/^\.sm-claim-[A-Za-z0-9._-]{1,64}$/).optional(),
      sourceClaimRel: z.string().optional(),
      cleanupFailed: z.boolean().optional(),
      pendingRestoreTo: z.string().optional(),
      restoredTo: z.string().optional(),
      payloadInventory: z.array(PayloadInventoryEntrySchema).optional(),
    }),
  ),
  indexEntries: z.array(z.unknown()),
});

const ManifestSchema = z.discriminatedUnion("version", [
  ManifestBaseSchema.extend({
    version: z.literal(1),
    provider: ProviderSchema.default("claude"),
  }),
  ManifestBaseSchema.extend({
    version: z.literal(2),
    provider: ProviderSchema,
  }),
]);
export type Manifest = z.infer<typeof ManifestSchema>;

export interface MoveInResult {
  trashId: string;
  complete: boolean;
}

export class OperationError extends Error {
  constructor(readonly reason: ReasonCode, message?: string) {
    super(message ?? reason);
    this.name = "OperationError";
  }
}

export class PartialTrashError extends OperationError {
  constructor(readonly trashId: string, reason: ReasonCode, message?: string) {
    super(reason, message);
    this.name = "PartialTrashError";
  }
}

export interface PartialRestoreDetails {
  recoveredPaths?: string[];
  restoredPaths?: string[];
  splitPaths?: string[];
}

export class PartialRestoreError extends OperationError {
  readonly recoveredPaths: string[];
  readonly restoredPaths: string[];
  readonly splitPaths: string[];

  constructor(reason: ReasonCode, details: PartialRestoreDetails, message?: string) {
    super(reason, message);
    this.name = "PartialRestoreError";
    this.recoveredPaths = details.recoveredPaths ?? [];
    this.restoredPaths = details.restoredPaths ?? [];
    this.splitPaths = details.splitPaths ?? [];
  }
}

/**
 * Thrown by `movePath` when cleanup of `source` failed after a move or partial directory move.
 * `payloadComplete: true` means EVERY enumerated file/directory reached `target` cleanly (only
 * source removal failed, e.g. `ENOTEMPTY` from a concurrently written file). `payloadComplete: false`
 * means a directory move hit an unrecoverable split during child rollback with fragments on both sides.
 */
export class MoveCleanupError extends Error {
  constructor(readonly causeError: unknown, readonly payloadComplete = true) {
    super(causeError instanceof Error ? causeError.message : String(causeError));
    this.name = "MoveCleanupError";
  }
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "";
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

const O_NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK_FLAG = fsConstants.O_NONBLOCK ?? 0;

interface CopiedFileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  sha256: string;
}

interface CreatedTargetFileIdentity {
  dev: number;
  ino: number;
  size: number;
  sha256: string;
}

interface CopyFileResult {
  srcId: CopiedFileIdentity;
  dstId: CreatedTargetFileIdentity;
}

/**
 * Opens an existing regular file with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and verifies via
 * `fstat(fd)` that the opened descriptor is a regular file matching any expected `(dev, ino, size)`,
 * preventing symlink-swap TOCTOU races and FIFO open-blocking between `lstat()` and `open()`.
 */
export async function openRegularReadNoFollow(
  path: string,
  expected?: { dev?: number; ino?: number; size?: number },
): Promise<{ fh: FileHandle; stat: Stats }> {
  const fh = await open(path, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      throw new OperationError("unsafe_path", `Not a regular file: ${path}`);
    }
    if (expected?.dev !== undefined && stat.dev !== expected.dev) {
      throw new OperationError("conflict", `File device changed: ${path}`);
    }
    if (expected?.ino !== undefined && stat.ino !== expected.ino) {
      throw new OperationError("conflict", `File inode changed: ${path}`);
    }
    if (expected?.size !== undefined && stat.size !== expected.size) {
      throw new OperationError("conflict", `File size changed: ${path}`);
    }
    return { fh, stat };
  } catch (err) {
    await fh.close().catch(() => undefined);
    throw err;
  }
}

async function verifyFileMatchesSourceIdentity(path: string, id: CopiedFileIdentity): Promise<boolean> {
  try {
    const { sha256, stat } = await sha256File(path, { dev: id.dev, ino: id.ino, size: id.size });
    return stat.mtimeMs === id.mtimeMs && sha256 === id.sha256;
  } catch {
    return false;
  }
}

async function verifyFileMatchesCreatedTarget(path: string, dstId: CreatedTargetFileIdentity): Promise<boolean> {
  try {
    const { sha256 } = await sha256File(path, { dev: dstId.dev, ino: dstId.ino, size: dstId.size });
    return sha256 === dstId.sha256;
  } catch {
    return false;
  }
}

async function verifySymlinkMatches(path: string, expectedTarget: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isSymbolicLink()) return false;
    return (await readlink(path)) === expectedTarget;
  } catch {
    return false;
  }
}

/**
 * Copies a regular file to `target` using kernel-atomic `O_CREAT | O_EXCL` while opening `source`
 * with `O_RDONLY | O_NOFOLLOW` and computing the SHA-256 digest and opened-fd identity inline.
 * Cleans up ONLY `target` when we exclusively created it and a read/write/close error occurred.
 */
async function copyFileExclDirect(source: string, target: string, srcInfo: Stats): Promise<CopyFileResult> {
  let dstFh: FileHandle;
  try {
    dstFh = await open(
      target,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      (srcInfo.mode & 0o777) | 0o600,
    );
  } catch (err) {
    if (errorCode(err) === "EEXIST") throw new OperationError("conflict", `Target exists: ${target}`);
    throw err;
  }
  let srcFh: FileHandle | null = null;
  let dstClosed = false;
  let completed = false;
  const hash = createHash("sha256");
  let bytesCopied = 0;
  let openedSrcStat: Stats = srcInfo;
  let createdDstDev = 0;
  let createdDstIno = 0;
  try {
    const opened = await openRegularReadNoFollow(source, { dev: srcInfo.dev, ino: srcInfo.ino });
    srcFh = opened.fh;
    openedSrcStat = opened.stat;
    const dstStat = await dstFh.stat();
    createdDstDev = dstStat.dev;
    createdDstIno = dstStat.ino;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await srcFh.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      bytesCopied += bytesRead;
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await dstFh.write(buffer, offset, bytesRead - offset);
        if (bytesWritten === 0) throw new OperationError("io_error", `Short write copying ${source}`);
        offset += bytesWritten;
      }
    }
    try {
      await dstFh.close();
    } finally {
      dstClosed = true;
    }
    completed = true;
  } finally {
    if (srcFh) await srcFh.close().catch(() => undefined);
    if (!dstClosed) await dstFh.close().catch(() => undefined);
    if (!completed) await rm(target, { force: true }).catch(() => undefined);
  }
  await utimes(target, srcInfo.atime, srcInfo.mtime).catch(() => undefined);
  const sha256 = hash.digest("hex");
  return {
    srcId: {
      dev: openedSrcStat.dev,
      ino: openedSrcStat.ino,
      size: bytesCopied,
      mtimeMs: openedSrcStat.mtimeMs,
      sha256,
    },
    dstId: { dev: createdDstDev, ino: createdDstIno, size: bytesCopied, sha256 },
  };
}

/**
 * Copies a regular file to an independent inode at `target` without ever overwriting an existing
 * `target`. When `tryStagedLink` is true (e.g. after `EXDEV`), stages on the destination volume
 * via `O_CREAT | O_EXCL` and publishes via atomic `link()`, falling back to direct `O_CREAT | O_EXCL`
 * copy when hard links are unsupported on the destination filesystem.
 */
async function copyFileNoOverwrite(source: string, target: string, srcInfo: Stats, tryStagedLink: boolean): Promise<CopyFileResult> {
  if (tryStagedLink) {
    const staging = join(dirname(target), `.sm-stage-${randomBytes(8).toString("hex")}`);
    try {
      const copied = await copyFileExclDirect(source, staging, srcInfo);
      try {
        await link(staging, target);
        await rm(staging, { force: true }).catch(() => undefined);
        return copied;
      } catch (linkErr) {
        const code = errorCode(linkErr);
        if (code === "EEXIST") throw new OperationError("conflict", `Target exists: ${target}`);
        if (code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS" && code !== "EMLINK") {
          throw linkErr;
        }
      }
    } catch (stageErr) {
      await rm(staging, { force: true }).catch(() => undefined);
      throw stageErr;
    }
    await rm(staging, { force: true }).catch(() => undefined);
  }
  return copyFileExclDirect(source, target, srcInfo);
}

/**
 * Publishes a private claimed object back to its original `source` path using strictly no-overwrite
 * primitives (never overwriting a file/dir concurrently created at `source`). Returns `true` only
 * if the claimed object was completely restored to `source` and the claim path removed.
 */
async function restoreClaimedToSource(claimed: string, source: string, claimedInfo: Stats): Promise<boolean> {
  if (claimedInfo.isFile()) {
    try {
      await link(claimed, source);
      try {
        await rm(claimed, { force: false });
        return true;
      } catch {
        // Avoid leaving a shared-inode alias on rollback cleanup failure.
        try {
          const { fh } = await openRegularReadNoFollow(source, { dev: claimedInfo.dev, ino: claimedInfo.ino });
          await fh.close().catch(() => undefined);
          await rm(source, { force: false }).catch(() => undefined);
        } catch {
          // Do not touch if replaced.
        }
        return false;
      }
    } catch (linkErr) {
      const code = errorCode(linkErr);
      if (code === "EEXIST") return false;
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS" && code !== "EMLINK") return false;
      try {
        const copied = await copyFileExclDirect(claimed, source, claimedInfo);
        if (!(await verifyFileMatchesCreatedTarget(source, copied.dstId))) return false;
        await rm(claimed, { force: false });
        return true;
      } catch {
        return false;
      }
    }
  }
  if (claimedInfo.isSymbolicLink()) {
    try {
      const linkTarget = await readlink(claimed);
      await symlink(linkTarget, source);
      await rm(claimed, { force: false });
      return true;
    } catch {
      return false;
    }
  }
  if (claimedInfo.isDirectory()) {
    try {
      await mkdir(source, { mode: (claimedInfo.mode & 0o777) | 0o700 });
    } catch {
      return false;
    }
    let allOk = true;
    try {
      const children = await readdir(claimed);
      for (const name of children) {
        const childClaimed = join(claimed, name);
        const childInfo = await lstat(childClaimed);
        if (!(await restoreClaimedToSource(childClaimed, join(source, name), childInfo))) {
          allOk = false;
        }
      }
      await utimes(source, claimedInfo.atime, claimedInfo.mtime).catch(() => undefined);
      if (allOk) await rmdir(claimed);
      return allOk;
    } catch {
      return false;
    }
  }
  return false;
}

async function rollbackClaimError(
  claimedSource: string,
  originalSource: string,
  claimedInfo: Stats,
  originalError: unknown,
): Promise<unknown> {
  const restored = await restoreClaimedToSource(claimedSource, originalSource, claimedInfo).catch(() => false);
  if (!restored) return new MoveCleanupError(originalError, false);
  return originalError;
}

async function moveClaimedFileNoOverwrite(
  claimedSource: string,
  originalSource: string,
  target: string,
  claimedInfo: Stats,
): Promise<void> {
  let linkFallbackCode = "";
  try {
    await link(claimedSource, target);
  } catch (linkError) {
    const code = errorCode(linkError);
    if (code === "EEXIST") {
      throw await rollbackClaimError(
        claimedSource,
        originalSource,
        claimedInfo,
        new OperationError("conflict", `Target exists: ${target}`),
      );
    }
    if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS" || code === "EMLINK") {
      linkFallbackCode = code;
    } else {
      throw await rollbackClaimError(claimedSource, originalSource, claimedInfo, linkError);
    }
  }
  if (!linkFallbackCode) {
    // Verify published target is still the exact regular file inode via O_NOFOLLOW | O_NONBLOCK before unlinking claim.
    try {
      const { fh } = await openRegularReadNoFollow(target, {
        dev: claimedInfo.dev,
        ino: claimedInfo.ino,
        size: claimedInfo.size,
      });
      await fh.close().catch(() => undefined);
    } catch {
      await restoreClaimedToSource(claimedSource, originalSource, claimedInfo).catch(() => false);
      throw new MoveCleanupError(
        new OperationError("conflict", `Published target changed before source cleanup: ${target}`),
        false,
      );
    }
    try {
      await rm(claimedSource, { force: false });
      return;
    } catch (rmError) {
      if (errorCode(rmError) === "ENOENT") return;
      // Roll back the hard link only if `target` still points to our inode, then restore claim to source.
      try {
        const { fh } = await openRegularReadNoFollow(target, { dev: claimedInfo.dev, ino: claimedInfo.ino });
        await fh.close().catch(() => undefined);
        await rm(target, { force: false }).catch(() => undefined);
      } catch {
        // Do not touch a replaced target.
      }
      throw await rollbackClaimError(claimedSource, originalSource, claimedInfo, rmError);
    }
  }
  let copied: CopyFileResult;
  try {
    copied = await copyFileNoOverwrite(claimedSource, target, claimedInfo, linkFallbackCode === "EXDEV");
  } catch (copyErr) {
    throw await rollbackClaimError(claimedSource, originalSource, claimedInfo, copyErr);
  }
  // Verify claimed source identity FIRST, then verify published target AFTER source hashing right before unlink.
  if (!(await verifyFileMatchesSourceIdentity(claimedSource, copied.srcId))) {
    const restored = await restoreClaimedToSource(claimedSource, originalSource, claimedInfo).catch(() => false);
    throw new MoveCleanupError(
      new OperationError("conflict", `Source file changed during move: ${originalSource}`),
      restored,
    );
  }
  if (!(await verifyFileMatchesCreatedTarget(target, copied.dstId))) {
    await restoreClaimedToSource(claimedSource, originalSource, claimedInfo).catch(() => false);
    throw new MoveCleanupError(
      new OperationError("conflict", `Published target changed before source cleanup: ${target}`),
      false,
    );
  }
  try {
    await rm(claimedSource, { force: false });
  } catch (rmError) {
    if (errorCode(rmError) !== "ENOENT") throw new MoveCleanupError(rmError, true);
  }
}

interface CopiedNode {
  source: string;
  target: string;
  kind: "file" | "symlink" | "dir";
  srcFileId?: CopiedFileIdentity;
  dstFileId?: CreatedTargetFileIdentity;
  linkTarget?: string;
  children?: CopiedNode[];
}

async function copyTreeNoOverwrite(sourceDir: string, targetDir: string, createdOut: CopiedNode[]): Promise<void> {
  const entries = await readdir(sourceDir);
  for (const name of entries) {
    const srcChild = join(sourceDir, name);
    const dstChild = join(targetDir, name);
    const childInfo = await lstat(srcChild);
    if (childInfo.isFile()) {
      const copied = await copyFileNoOverwrite(srcChild, dstChild, childInfo, true);
      createdOut.push({
        source: srcChild,
        target: dstChild,
        kind: "file",
        srcFileId: copied.srcId,
        dstFileId: copied.dstId,
      });
    } else if (childInfo.isSymbolicLink()) {
      const linkTarget = await readlink(srcChild);
      try {
        await symlink(linkTarget, dstChild);
      } catch (err) {
        if (errorCode(err) === "EEXIST") throw new OperationError("conflict", `Target exists: ${dstChild}`);
        throw err;
      }
      createdOut.push({ source: srcChild, target: dstChild, kind: "symlink", linkTarget });
    } else if (childInfo.isDirectory()) {
      try {
        await mkdir(dstChild, { mode: (childInfo.mode & 0o777) | 0o700 });
      } catch (err) {
        if (errorCode(err) === "EEXIST") throw new OperationError("conflict", `Target exists: ${dstChild}`);
        throw err;
      }
      const subCreated: CopiedNode[] = [];
      // Record the created directory BEFORE descending so partial subtrees are rolled back cleanly on error.
      createdOut.push({ source: srcChild, target: dstChild, kind: "dir", children: subCreated });
      await copyTreeNoOverwrite(srcChild, dstChild, subCreated);
      await utimes(dstChild, childInfo.atime, childInfo.mtime).catch(() => undefined);
    } else {
      throw new OperationError("io_error", `Unsupported file type: ${srcChild}`);
    }
  }
}

async function verifyCreatedTargetNodes(nodes: readonly CopiedNode[]): Promise<boolean> {
  for (const node of nodes) {
    if (node.kind === "dir") {
      try {
        const info = await lstat(node.target);
        if (!info.isDirectory()) return false;
      } catch {
        return false;
      }
      if (!(await verifyCreatedTargetNodes(node.children ?? []))) return false;
    } else if (node.kind === "file") {
      if (!node.dstFileId || !(await verifyFileMatchesCreatedTarget(node.target, node.dstFileId))) return false;
    } else if (node.linkTarget === undefined || !(await verifySymlinkMatches(node.target, node.linkTarget))) {
      return false;
    }
  }
  return true;
}

/**
 * Removes ONLY verified unchanged entries inside the private claimed source tree. At EACH entry,
 * verifies source identity (`dev`, `ino`, `size`, `mtimeMs`, `sha256` via `O_NOFOLLOW | O_NONBLOCK`)
 * FIRST and then verifies the corresponding published destination AFTER source hashing right before
 * unlinking `node.source`, using bottom-up `rmdir` on directories (never recursive `rm`).
 */
async function removeCopiedNodesBottomUp(
  nodes: readonly CopiedNode[],
): Promise<{ firstError: unknown | null; targetMismatch: boolean }> {
  let firstError: unknown = null;
  let targetMismatch = false;
  for (const node of nodes) {
    if (node.kind === "dir") {
      const sub = await removeCopiedNodesBottomUp(node.children ?? []);
      if (sub.firstError && !firstError) firstError = sub.firstError;
      if (sub.targetMismatch) targetMismatch = true;
      try {
        await rmdir(node.source);
      } catch (err) {
        if (errorCode(err) !== "ENOENT" && !firstError) firstError = err;
      }
    } else if (node.kind === "file") {
      if (!node.srcFileId || !(await verifyFileMatchesSourceIdentity(node.source, node.srcFileId))) {
        if (!firstError) firstError = new OperationError("conflict", `Source file changed during move: ${node.source}`);
        continue;
      }
      // Verify the corresponding published destination AFTER source hashing right before unlinking source.
      if (!node.dstFileId || !(await verifyFileMatchesCreatedTarget(node.target, node.dstFileId))) {
        targetMismatch = true;
        if (!firstError) {
          firstError = new OperationError("conflict", `Published target changed before source cleanup: ${node.target}`);
        }
        continue;
      }
      try {
        await rm(node.source, { force: false });
      } catch (err) {
        if (errorCode(err) !== "ENOENT" && !firstError) firstError = err;
      }
    } else {
      if (node.linkTarget === undefined || !(await verifySymlinkMatches(node.source, node.linkTarget))) {
        if (!firstError) firstError = new OperationError("conflict", `Source symlink changed during move: ${node.source}`);
        continue;
      }
      if (!(await verifySymlinkMatches(node.target, node.linkTarget))) {
        targetMismatch = true;
        if (!firstError) {
          firstError = new OperationError("conflict", `Published symlink changed before source cleanup: ${node.target}`);
        }
        continue;
      }
      try {
        await rm(node.source, { force: false });
      } catch (err) {
        if (errorCode(err) !== "ENOENT" && !firstError) firstError = err;
      }
    }
  }
  return { firstError, targetMismatch };
}

/**
 * Rolls back ONLY verified target entries created by this operation (never blind recursive `rm`),
 * using non-recursive `rmdir` on directories so any file created concurrently in `target` after
 * `mkdir(target)` survives untouched.
 */
async function cleanupCreatedTargetNodesBottomUp(nodes: readonly CopiedNode[]): Promise<void> {
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i];
    if (node.kind === "dir") {
      await cleanupCreatedTargetNodesBottomUp(node.children ?? []);
      await rmdir(node.target).catch(() => undefined);
    } else if (node.kind === "file") {
      if (node.dstFileId && (await verifyFileMatchesCreatedTarget(node.target, node.dstFileId))) {
        await rm(node.target, { force: false }).catch(() => undefined);
      }
    } else if (node.linkTarget !== undefined && (await verifySymlinkMatches(node.target, node.linkTarget))) {
      await rm(node.target, { force: false }).catch(() => undefined);
    }
  }
}

async function renameDirectoryToReservedName(source: string, target: string): Promise<boolean> {
  try {
    // Reserve the name atomically so an existing empty directory is a conflict too.
    await mkdir(target, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) === "EEXIST") throw new OperationError("conflict", `Target exists: ${target}`);
    throw error;
  }
  const reserved = await lstat(target);
  if (!reserved.isDirectory()) throw new OperationError("conflict", `Target changed: ${target}`);
  try {
    await rename(source, target);
    return true;
  } catch (error) {
    const code = errorCode(error);
    const current = await lstat(target).catch(() => null);
    let released = false;
    if (current?.isDirectory() && current.dev === reserved.dev && current.ino === reserved.ino) {
      // rmdir leaves any concurrently added contents in place.
      released = await rmdir(target).then(() => true, () => false);
    }
    if (released && (code === "EXDEV" || code === "EPERM" || (process.platform === "win32" && code === "EEXIST"))) {
      return false;
    }
    if (!released || code === "ENOTEMPTY" || code === "EEXIST") {
      throw new OperationError("conflict", `Target changed: ${target}`);
    }
    throw error;
  }
}

async function moveClaimedDirNoOverwrite(
  claimedSource: string,
  originalSource: string,
  target: string,
  claimedInfo: Stats,
): Promise<void> {
  let parentInfo: Stats;
  try {
    parentInfo = await lstat(dirname(target));
  } catch (err) {
    throw await rollbackClaimError(claimedSource, originalSource, claimedInfo, err);
  }
  const crossVolume = claimedInfo.dev !== parentInfo.dev;
  // Exclusively create `target` without `recursive: true` so an existing file or empty directory
  // atomically fails with `EEXIST` instead of being silently replaced by POSIX `rename()`.
  try {
    await mkdir(target, { mode: (claimedInfo.mode & 0o777) | 0o700 });
  } catch (err) {
    const outErr = errorCode(err) === "EEXIST" ? new OperationError("conflict", `Target exists: ${target}`) : err;
    throw await rollbackClaimError(claimedSource, originalSource, claimedInfo, outErr);
  }
  if (crossVolume) {
    const copied: CopiedNode[] = [];
    try {
      await copyTreeNoOverwrite(claimedSource, target, copied);
    } catch (cpErr) {
      // Roll back ONLY verified entries we created + non-recursive rmdir(target), then restore claim to source.
      await cleanupCreatedTargetNodesBottomUp(copied);
      await rmdir(target).catch(() => undefined);
      throw await rollbackClaimError(claimedSource, originalSource, claimedInfo, cpErr);
    }
    await utimes(target, claimedInfo.atime, claimedInfo.mtime).catch(() => undefined);
    // Per-step verification inside `removeCopiedNodesBottomUp` checks each target AFTER hashing its source!
    const cleanup = await removeCopiedNodesBottomUp(copied);
    let cleanupErr = cleanup.firstError;
    if (cleanup.targetMismatch) {
      await restoreClaimedToSource(claimedSource, originalSource, claimedInfo).catch(() => false);
      throw new MoveCleanupError(
        cleanupErr ?? new OperationError("conflict", `Published target changed before source cleanup: ${target}`),
        false,
      );
    }
    try {
      await rmdir(claimedSource);
    } catch (err) {
      if (errorCode(err) !== "ENOENT" && !cleanupErr) cleanupErr = err;
    }
    if (cleanupErr) throw new MoveCleanupError(cleanupErr, true);
    return;
  }
  let entries: Dirent[];
  try {
    entries = await readdir(claimedSource, { withFileTypes: true });
  } catch (err) {
    await rmdir(target).catch(() => undefined);
    throw await rollbackClaimError(claimedSource, originalSource, claimedInfo, err);
  }
  const movedChildren: { name: string; renamedDir?: Stats }[] = [];
  const childCleanupErrors: unknown[] = [];
  for (const entry of entries) {
    const { name } = entry;
    try {
      const from = join(claimedSource, name);
      const to = join(target, name);
      const childInfo = entry.isDirectory() ? await lstat(from) : null;
      if (childInfo?.isDirectory() && await renameDirectoryToReservedName(from, to)) {
        movedChildren.push({ name, renamedDir: childInfo });
      } else {
        await movePath(from, to);
        movedChildren.push({ name });
      }
    } catch (childErr) {
      if (childErr instanceof MoveCleanupError && childErr.payloadComplete) {
        childCleanupErrors.push(childErr.causeError);
        continue;
      }
      let rollbackOk = childCleanupErrors.length === 0 && !(childErr instanceof MoveCleanupError && !childErr.payloadComplete);
      for (const { name: previous, renamedDir } of movedChildren.reverse()) {
        try {
          const from = join(target, previous);
          const to = join(claimedSource, previous);
          if (renamedDir) {
            const current = await lstat(from);
            if (!current.isDirectory() || current.dev !== renamedDir.dev || current.ino !== renamedDir.ino) {
              rollbackOk = false;
              continue;
            }
            if (await renameDirectoryToReservedName(from, to)) continue;
          }
          await movePath(from, to);
        } catch {
          rollbackOk = false;
        }
      }
      if (!rollbackOk) {
        const cause = childErr instanceof MoveCleanupError ? childErr.causeError : childErr;
        throw new MoveCleanupError(cause, false);
      }
      // Preserve a nonempty target through Trash.moveIn's rollback as well.
      const removedTarget = await rmdir(target).then(() => true, (error) => errorCode(error) === "ENOENT");
      const restoredClaim = await restoreClaimedToSource(claimedSource, originalSource, claimedInfo).catch(() => false);
      if (!restoredClaim || !removedTarget) throw new MoveCleanupError(childErr, false);
      throw childErr;
    }
  }
  try {
    if (!(await lstat(target)).isDirectory()) {
      throw new MoveCleanupError(new OperationError("conflict", `Target is no longer a directory: ${target}`), false);
    }
    for (const { name, renamedDir } of movedChildren) {
      if (!renamedDir) continue;
      const current = await lstat(join(target, name));
      if (!current.isDirectory() || current.dev !== renamedDir.dev || current.ino !== renamedDir.ino) {
        throw new MoveCleanupError(new OperationError("conflict", `Published directory changed: ${join(target, name)}`), false);
      }
    }
  } catch (err) {
    if (err instanceof MoveCleanupError) throw err;
    throw new MoveCleanupError(err, false);
  }
  await utimes(target, claimedInfo.atime, claimedInfo.mtime).catch(() => undefined);
  let rmdirErr: unknown = null;
  try {
    await rmdir(claimedSource);
  } catch (err) {
    if (errorCode(err) !== "ENOENT") rmdirErr = err;
  }
  const cleanupErr = childCleanupErrors[0] ?? rmdirErr;
  if (cleanupErr) throw new MoveCleanupError(cleanupErr, true);
}

async function sha256File(
  path: string,
  expected?: { dev?: number; ino?: number; size?: number },
): Promise<{ sha256: string; stat: Stats }> {
  const { fh, stat } = await openRegularReadNoFollow(path, expected);
  try {
    const hash = createHash("sha256");
    let bytesReadTotal = 0;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await fh.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      bytesReadTotal += bytesRead;
    }
    if (expected?.size !== undefined && bytesReadTotal !== expected.size) {
      throw new OperationError("conflict", `File size changed while hashing: ${path}`);
    }
    return { sha256: hash.digest("hex"), stat };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

async function collectPayloadInventory(rootPath: string): Promise<PayloadInventoryEntry[]> {
  const entries: PayloadInventoryEntry[] = [];
  const walk = async (absPath: string, rel: string): Promise<void> => {
    const info = await lstat(absPath);
    if (info.isFile()) {
      const { sha256, stat } = await sha256File(absPath, { dev: info.dev, ino: info.ino, size: info.size });
      entries.push({ rel, kind: "file", size: stat.size, sha256 });
      return;
    }
    if (info.isSymbolicLink()) {
      entries.push({ rel, kind: "symlink", size: 0, linkTarget: await readlink(absPath) });
      return;
    }
    if (info.isDirectory()) {
      entries.push({ rel, kind: "dir", size: 0 });
      const children = (await readdir(absPath)).sort();
      for (const name of children) {
        await walk(join(absPath, name), rel ? `${rel}/${name}` : name);
      }
      return;
    }
    throw new OperationError("io_error", `Unsupported file type in payload inventory: ${absPath}`);
  };
  await walk(rootPath, "");
  entries.sort((a, b) => a.rel.localeCompare(b.rel));
  return entries;
}

async function destinationMatchesInventory(
  destRoot: string,
  inventory: readonly PayloadInventoryEntry[],
): Promise<boolean> {
  if (inventory.length === 0) return false;
  for (const entry of inventory) {
    if (entry.rel.startsWith("/") || entry.rel.split("/").includes("..")) return false;
    const targetPath = entry.rel ? join(destRoot, entry.rel) : destRoot;
    let info: Stats;
    try {
      info = await lstat(targetPath);
    } catch {
      return false;
    }
    if (entry.kind === "dir") {
      if (!info.isDirectory()) return false;
    } else if (entry.kind === "symlink") {
      if (!info.isSymbolicLink() || entry.linkTarget === undefined) return false;
      try {
        if ((await readlink(targetPath)) !== entry.linkTarget) return false;
      } catch {
        return false;
      }
    } else {
      if (!info.isFile() || info.size !== entry.size || !entry.sha256) return false;
      try {
        const { sha256 } = await sha256File(targetPath, { dev: info.dev, ino: info.ino, size: entry.size });
        if (sha256 !== entry.sha256) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

async function survivingTrashMatchesInventory(
  fromRoot: string,
  inventory: readonly PayloadInventoryEntry[],
): Promise<boolean> {
  let surviving: PayloadInventoryEntry[];
  try {
    surviving = await collectPayloadInventory(fromRoot);
  } catch {
    return false;
  }
  const byRel = new Map(inventory.map((entry) => [entry.rel, entry]));
  for (const item of surviving) {
    const expected = byRel.get(item.rel);
    if (!expected || expected.kind !== item.kind) return false;
    if (item.kind === "file" && (expected.size !== item.size || expected.sha256 !== item.sha256)) return false;
    if (item.kind === "symlink" && expected.linkTarget !== item.linkTarget) return false;
  }
  return true;
}

async function reconcileDestinationMatches(
  fromRoot: string,
  fromExists: boolean,
  publishedAbs: string,
  inventory: readonly PayloadInventoryEntry[] | undefined,
): Promise<boolean> {
  if (inventory && inventory.length > 0) {
    // Always verify destination completeness against the full journaled payloadInventory — even when
    // 0 bytes remain in Trash (`!fromExists`).
    if (!(await destinationMatchesInventory(publishedAbs, inventory))) return false;
    return fromExists ? survivingTrashMatchesInventory(fromRoot, inventory) : true;
  }
  if (!fromExists) return true;
  return payloadMatchesDestination(fromRoot, publishedAbs);
}

/**
 * Verifies byte-for-byte completeness and tree identity between a Trash payload (`from`) and a
 * published destination (`to`) before any leftover Trash copy can ever be deleted during restore
 * reconciliation (legacy fallback when `payloadInventory` is absent).
 */
async function payloadMatchesDestination(from: string, to: string): Promise<boolean> {
  let fromInfo: Stats;
  let toInfo: Stats;
  try {
    [fromInfo, toInfo] = await Promise.all([lstat(from), lstat(to)]);
  } catch {
    return false;
  }
  if (fromInfo.isFile()) {
    if (!toInfo.isFile() || fromInfo.size !== toInfo.size) return false;
    try {
      const [fromRes, toRes] = await Promise.all([
        sha256File(from, { dev: fromInfo.dev, ino: fromInfo.ino, size: fromInfo.size }),
        sha256File(to, { dev: toInfo.dev, ino: toInfo.ino, size: toInfo.size }),
      ]);
      return fromRes.sha256 === toRes.sha256;
    } catch {
      return false;
    }
  }
  if (fromInfo.isSymbolicLink()) {
    if (!toInfo.isSymbolicLink()) return false;
    try {
      const [fromTarget, toTarget] = await Promise.all([readlink(from), readlink(to)]);
      return fromTarget === toTarget;
    } catch {
      return false;
    }
  }
  if (fromInfo.isDirectory()) {
    if (!toInfo.isDirectory()) return false;
    let fromEntries: string[];
    let toEntries: string[];
    try {
      [fromEntries, toEntries] = await Promise.all([readdir(from), readdir(to)]);
    } catch {
      return false;
    }
    fromEntries.sort();
    toEntries.sort();
    if (fromEntries.length !== toEntries.length) return false;
    for (let i = 0; i < fromEntries.length; i += 1) {
      if (fromEntries[i] !== toEntries[i]) return false;
    }
    for (const name of fromEntries) {
      if (!(await payloadMatchesDestination(join(from, name), join(to, name)))) return false;
    }
    return true;
  }
  return false;
}

async function nonConflictingSibling(target: string, trashId: string): Promise<string> {
  const dir = dirname(target);
  const name = basename(target);
  const dot = name.lastIndexOf(".");
  const hasExt = dot > 0 && dot < name.length - 1;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : "";
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const suffix = attempt === 0 ? `.recovered-${trashId}` : `.recovered-${trashId}-${attempt}`;
    const candidate = join(dir, `${stem}${suffix}${ext}`);
    if (!(await exists(candidate))) return candidate;
  }
  throw new OperationError("conflict", `No available sibling destination for ${target}`);
}

/**
 * Publishes an already-claimed Trash payload (`claimedSource`) to `target` as an independent copy
 * WITHOUT modifying or unlinking `claimedSource` (retaining `claimedSource` in Trash until after
 * final full-inventory verification passes). Returns a verified rollback handle for `target`.
 */
async function publishRetainedClaimNoOverwrite(
  claimedSource: string,
  target: string,
  claimedInfo: Stats,
): Promise<{ rollbackTarget: () => Promise<boolean> }> {
  if (claimedInfo.isFile()) {
    const copied = await copyFileNoOverwrite(claimedSource, target, claimedInfo, true);
    if (!(await verifyFileMatchesCreatedTarget(target, copied.dstId))) {
      throw new MoveCleanupError(
        new OperationError("conflict", `Published target changed immediately after copy: ${target}`),
        false,
      );
    }
    return {
      rollbackTarget: async () => {
        if (!(await verifyFileMatchesCreatedTarget(target, copied.dstId))) return false;
        try {
          await rm(target, { force: false });
          return true;
        } catch {
          return false;
        }
      },
    };
  }
  if (claimedInfo.isSymbolicLink()) {
    const linkTarget = await readlink(claimedSource);
    try {
      await symlink(linkTarget, target);
    } catch (err) {
      if (errorCode(err) === "EEXIST") throw new OperationError("conflict", `Target exists: ${target}`);
      throw err;
    }
    if (!(await verifySymlinkMatches(target, linkTarget))) {
      throw new MoveCleanupError(
        new OperationError("conflict", `Published symlink changed immediately after creation: ${target}`),
        false,
      );
    }
    return {
      rollbackTarget: async () => {
        if (!(await verifySymlinkMatches(target, linkTarget))) return false;
        try {
          await rm(target, { force: false });
          return true;
        } catch {
          return false;
        }
      },
    };
  }
  if (claimedInfo.isDirectory()) {
    try {
      await mkdir(target, { mode: (claimedInfo.mode & 0o777) | 0o700 });
    } catch (err) {
      if (errorCode(err) === "EEXIST") throw new OperationError("conflict", `Target exists: ${target}`);
      throw err;
    }
    const copied: CopiedNode[] = [];
    try {
      await copyTreeNoOverwrite(claimedSource, target, copied);
    } catch (cpErr) {
      await cleanupCreatedTargetNodesBottomUp(copied);
      await rmdir(target).catch(() => undefined);
      throw cpErr;
    }
    if (!(await verifyCreatedTargetNodes(copied))) {
      throw new MoveCleanupError(
        new OperationError("conflict", `Published target changed immediately after copy: ${target}`),
        false,
      );
    }
    await utimes(target, claimedInfo.atime, claimedInfo.mtime).catch(() => undefined);
    return {
      rollbackTarget: async () => {
        await cleanupCreatedTargetNodesBottomUp(copied);
        try {
          await rmdir(target);
          return true;
        } catch (err) {
          return errorCode(err) === "ENOENT";
        }
      },
    };
  }
  throw new OperationError("io_error", `Unsupported file type: ${claimedSource}`);
}

/**
 * Atomically moves `source` to `target` without ever overwriting an existing `target` (including
 * an empty directory created concurrently). Claims `source` under a private same-directory name
 * before publishing so concurrently created files at `source` can never be unlinked, verifies
 * published `target` integrity via `O_NOFOLLOW | O_NONBLOCK` AFTER source hashing before committing
 * cleanup, and propagates a split `MoveCleanupError` if rollback of `claimedSource` conflicts.
 */
/**
 * Recursively pre-checks read/traverse accessibility on planned payload files and directories
 * BEFORE publishing a Trash entry or renaming any source file, preventing partial Trash residue
 * when a nested payload file (e.g. a `chmod 0o000` Claude subagent `.jsonl`) is unreadable.
 */
export interface PayloadReadabilityGuard {
  checkDeadline?: () => void;
  boundReadOnly?: <T>(promise: Promise<T>) => Promise<T>;
  checkMtimeByPath?: ReadonlyMap<string, (mtimeMs: number) => void>;
}

async function assertPayloadReadableNoFollow(
  absPath: string,
  checkDeadline?: () => void,
  checkMtime?: (mtimeMs: number) => void,
): Promise<void> {
  const readabilityDepth = 16;
  const lastDirectoryDepth = checkMtime ? TREE_SIZE_MAX_DIR_DEPTH : readabilityDepth;
  await walkTree(absPath, async (path, depth) => {
    checkDeadline?.();
    const checkAccess = depth <= readabilityDepth;
    let info: Stats;
    try {
      info = await lstat(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT" || !checkAccess) return;
      throw new OperationError("io_error", `Unreadable payload path: ${path}`);
    }
    checkDeadline?.();
    if (checkAccess && (info.isFile() || info.isDirectory())) {
      const unreadable = `Unreadable payload ${info.isDirectory() ? "directory" : "file"}: ${path}`;
      if ((info.mode & 0o777) === 0) throw new OperationError("io_error", unreadable);
      try {
        await access(path, info.isDirectory() ? fsConstants.R_OK | fsConstants.X_OK : fsConstants.R_OK);
      } catch {
        throw new OperationError("io_error", unreadable);
      }
      checkDeadline?.();
    }
    checkMtime?.(info.mtimeMs);
    if (info.isDirectory() && depth <= lastDirectoryDepth) {
      let entries;
      try {
        entries = await readdir(path, { withFileTypes: true });
      } catch {
        if (!checkAccess) return;
        throw new OperationError("io_error", `Unreadable payload directory: ${path}`);
      }
      checkDeadline?.();
      if (!checkMtime && depth === readabilityDepth) return;
      return entries;
    }
  });
}

export async function movePath(
  source: string,
  target: string,
  preClaimedPath?: string,
  beforeRename?: () => Promise<void> | void,
  afterClaim?: (claimedPath: string) => Promise<void> | void,
): Promise<void> {
  if (await exists(target)) throw new OperationError("conflict", `Target exists: ${target}`);
  await lstat(source);
  const claimedSource = preClaimedPath ?? join(dirname(source), `.sm-claim-${randomBytes(8).toString("hex")}`);
  if (await exists(claimedSource)) throw new OperationError("conflict", `Claim path already exists: ${claimedSource}`);
  if (beforeRename) await beforeRename();
  await rename(source, claimedSource);
  const claimedInfo = await lstat(claimedSource);
  if (afterClaim) {
    try {
      await afterClaim(claimedSource);
    } catch (err) {
      throw await rollbackClaimError(claimedSource, source, claimedInfo, err);
    }
  }
  if (claimedInfo.isFile()) {
    await moveClaimedFileNoOverwrite(claimedSource, source, target, claimedInfo);
    return;
  }
  if (claimedInfo.isSymbolicLink()) {
    let linkTarget: string;
    try {
      linkTarget = await readlink(claimedSource);
      await symlink(linkTarget, target);
    } catch (err) {
      const outErr = errorCode(err) === "EEXIST" ? new OperationError("conflict", `Target exists: ${target}`) : err;
      throw await rollbackClaimError(claimedSource, source, claimedInfo, outErr);
    }
    if (!(await verifySymlinkMatches(target, linkTarget))) {
      await restoreClaimedToSource(claimedSource, source, claimedInfo).catch(() => false);
      throw new MoveCleanupError(
        new OperationError("conflict", `Published symlink changed before source cleanup: ${target}`),
        false,
      );
    }
    try {
      await rm(claimedSource, { force: false });
    } catch (rmError) {
      if (errorCode(rmError) === "ENOENT") return;
      if (await verifySymlinkMatches(target, linkTarget)) {
        await rm(target, { force: false }).catch(() => undefined);
      }
      throw await rollbackClaimError(claimedSource, source, claimedInfo, rmError);
    }
    return;
  }
  if (claimedInfo.isDirectory()) {
    await moveClaimedDirNoOverwrite(claimedSource, source, target, claimedInfo);
    return;
  }
  throw await rollbackClaimError(
    claimedSource,
    source,
    claimedInfo,
    new OperationError("io_error", `Unsupported file type: ${source}`),
  );
}

async function restoreClaimBackToStored(claimAbs: string, storedPath: string): Promise<boolean> {
  if (!(await exists(claimAbs))) return true;
  try {
    const info = await lstat(claimAbs);
    return await restoreClaimedToSource(claimAbs, storedPath, info);
  } catch {
    return false;
  }
}

async function claimPayloadNoOverwrite(from: string, claimAbs: string): Promise<void> {
  if (await exists(claimAbs)) {
    throw new OperationError("conflict", `Trash claim path already exists: ${claimAbs}`);
  }
  const info = await lstat(from);
  if (info.isDirectory()) {
    await rename(from, claimAbs);
    return;
  }
  const claimed = await restoreClaimedToSource(from, claimAbs, info);
  if (!claimed) {
    throw new OperationError("conflict", `Unable to claim Trash payload without overwrite: ${claimAbs}`);
  }
}

async function rollbackTrashPayloadToOriginal(payloadPath: string, originalPath: string): Promise<void> {
  // Keep `payload/<stored>` intact at its numbered path while publishing an independent copy back
  // to `originalPath`, so a crash mid-rollback NEVER leaves an untracked claim file in Trash.
  const payloadInfo = await lstat(payloadPath);
  const inventory = await collectPayloadInventory(payloadPath);
  await publishRetainedClaimNoOverwrite(payloadPath, originalPath, payloadInfo);
  // Verify the retained Trash payload FIRST, then verify the restored destination IMMEDIATELY
  // before unlinking `payload/<stored>` so any destination mismatch preserves `payload/<stored>`.
  if (!(await survivingTrashMatchesInventory(payloadPath, inventory))) {
    throw new OperationError("conflict", `Trash payload changed during rollback verification: ${payloadPath}`);
  }
  if (!(await destinationMatchesInventory(originalPath, inventory))) {
    throw new OperationError("conflict", `Rollback copy failed full inventory verification: ${originalPath}`);
  }
  await rm(payloadPath, { recursive: true, force: false });
}

function currentRestoreTarget(item: Manifest["items"][number]): string | undefined {
  return item.pendingRestoreTo ?? item.restoredTo;
}

function withPendingRestore(
  item: Manifest["items"][number],
  target: string,
  inventory: PayloadInventoryEntry[],
  claimName?: string,
): Manifest["items"][number] {
  const next = { ...item, pendingRestoreTo: target, payloadInventory: inventory };
  if (claimName) next.claimName = claimName;
  else delete next.claimName;
  // Atomically supersede any obsolete prior `restoredTo` so retries never revert to an old path.
  delete next.restoredTo;
  return next;
}

function withPublishedRestore(item: Manifest["items"][number], target: string): Manifest["items"][number] {
  const next = { ...item, restoredTo: target };
  delete next.pendingRestoreTo;
  return next;
}

function clearRestoreTarget(item: Manifest["items"][number], preserveClaimName = false): Manifest["items"][number] {
  const next = { ...item };
  delete next.pendingRestoreTo;
  delete next.restoredTo;
  if (!preserveClaimName) delete next.claimName;
  return next;
}

export interface TrashMeta {
  key: string;
  provider: ProviderId;
  sessionId: string;
  title: string;
  cwd: string;
  root: AgentRoot;
  projectDir: string;
}

export interface RestoreOptions {
  indexBatch?: BatchIndexSession;
  realpathCache?: Map<string, Promise<string>>;
}

export interface RestoreResult {
  manifest: Manifest;
  recoveredPaths: string[];
}

interface ItemPayloadSources {
  storedPath: string;
  storedExists: boolean;
  claimAbs: string | null;
  claimExists: boolean;
  anyTrashExists: boolean;
}

export class Trash {
  private dirReady = false;
  private readonly entryCache = new Map<string, { entry: TrashEntry; mtimeMs: number; size: number }>();

  constructor(readonly dir: string, private readonly now: () => number = Date.now) {}

  private async ensureDir(): Promise<void> {
    if (this.dirReady) return;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    this.dirReady = true;
  }

  private isCompleteManifest(manifest: Manifest): boolean {
    return (
      manifest.status === "complete" &&
      !manifest.items.some((item) => Boolean(item.restoredTo || item.pendingRestoreTo || item.claimName || item.sourceClaimRel))
    );
  }

  private manifestToEntry(name: string, manifest: Manifest): TrashEntry {
    return {
      trashId: name,
      provider: manifest.provider,
      sessionId: manifest.sessionId,
      title: manifest.title,
      cwd: manifest.cwd,
      rootPath: manifest.rootPath,
      projectDirectory: manifest.projectDir,
      deletedAt: manifest.deletedAt,
      bytes: manifest.items.reduce((sum, item) => sum + item.bytes, 0),
      files: manifest.items.length,
      status: this.isCompleteManifest(manifest) ? "complete" : "incomplete",
    };
  }

  private async incompletePayloadTotals(name: string, manifest: Manifest): Promise<{ files: number; bytes: number }> {
    const payloadDir = join(this.dir, name, "payload");
    let files = 0;
    let bytes = 0;
    for (const item of manifest.items) {
      const candidates = [join(payloadDir, item.stored)];
      if (item.claimName) candidates.push(join(payloadDir, item.claimName));
      for (const candidate of candidates) {
        try {
          const info = await lstat(candidate);
          files += 1;
          bytes += info.isDirectory() ? (await treeSize(candidate)).bytes : info.size;
          break;
        } catch {
          // Not present at this candidate path.
        }
      }
    }
    return { files, bytes };
  }

  private entryDir(trashId: string): string {
    if (!TRASH_ID.test(trashId)) throw new OperationError("not_found");
    return join(this.dir, trashId);
  }

  protected async writeManifestToDir(dir: string, manifest: Manifest): Promise<void> {
    const tmpPath = join(dir, `.manifest-${randomBytes(6).toString("hex")}.tmp`);
    const targetPath = join(dir, "manifest.json");
    try {
      await writeFile(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
      await rename(tmpPath, targetPath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  protected async writeManifest(trashId: string, manifest: Manifest): Promise<void> {
    await this.writeManifestToDir(this.entryDir(trashId), manifest);
  }

  protected async moveItem(source: string, target: string): Promise<void> {
    await movePath(source, target);
  }

  protected async checkPayloadReadable(absPath: string, checkDeadline?: () => void, checkMtime?: (mtimeMs: number) => void): Promise<void> {
    await assertPayloadReadableNoFollow(absPath, checkDeadline, checkMtime);
  }

  async readManifest(trashId: string): Promise<Manifest> {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(this.entryDir(trashId), "manifest.json"), "utf8"));
    } catch (error) {
      if (errorCode(error) === "ENOENT" && !(await exists(this.entryDir(trashId)))) throw new OperationError("not_found");
      throw new OperationError("manifest_invalid");
    }
    const parsed = ManifestSchema.safeParse(raw);
    if (!parsed.success || parsed.data.trashId !== trashId) throw new OperationError("manifest_invalid");
    return parsed.data;
  }

  /**
   * Moves `files` into a new trash entry. Every path is checked against the provider allowlist
   * before anything moves; a failure part-way moves the already-moved items back. `afterMove` runs
   * once all items are in the trash and returns index entries to keep for a later restore.
   *
   * Once every file has been moved into Trash, any subsequent final manifest write failure preserves
   * the initial `status: "pending"` manifest on disk and returns `{ trashId, complete: false }` so
   * callers can reconcile their catalog and users can still restore the entry cleanly.
   */
  async moveIn(
    meta: TrashMeta,
    files: PlannedFile[],
    afterMove: () => Promise<unknown[]>,
    realpathCache?: Map<string, Promise<string>>,
    beforeCommit?: () => Promise<void> | void,
    beforeClaim?: () => Promise<void> | void,
    beforeSourceRename?: (file: PlannedFile, fileIndex: number) => Promise<void> | void,
    afterSourceClaim?: (file: PlannedFile, fileIndex: number, claimedPath: string) => Promise<void> | void,
    readabilityGuard?: PayloadReadabilityGuard,
  ): Promise<MoveInResult> {
    for (const file of files) await assertContained(meta.root.real, file.absolute, meta.provider, realpathCache);
    if (beforeCommit) await beforeCommit();
    const trashId = `${this.now()}-${randomBytes(6).toString("hex")}`;
    const entryDir = this.entryDir(trashId);
    const stagingDir = join(this.dir, `.staging-${trashId}`);
    await this.ensureDir();
    const manifest: Manifest = {
      version: 2,
      provider: meta.provider,
      trashId,
      status: "pending",
      key: meta.key,
      sessionId: meta.sessionId,
      title: meta.title,
      cwd: meta.cwd,
      rootPath: meta.root.real,
      projectDir: meta.projectDir,
      deletedAt: new Date(this.now()).toISOString(),
      items: files.map((file, index) => ({ rel: file.rel, kind: file.kind, bytes: file.bytes, stored: String(index) })),
      indexEntries: [],
    };
    // Publish the directory with its initial manifest already in place so concurrent list() never sees a manifest-less entry.
    // Run `beforeClaim` right after staging/manifest creation and immediately before publishing & claiming source files;
    // any throw cleans up the unused staging directory so zero artifacts or Trash entries leak.
    try {
      await mkdir(join(stagingDir, "payload"), { recursive: true, mode: 0o700 });
      await this.writeManifestToDir(stagingDir, manifest);
      if (beforeClaim) await beforeClaim();
      const readabilityPass = (async () => {
        for (const file of files) {
          readabilityGuard?.checkDeadline?.();
          await this.checkPayloadReadable(
            file.absolute,
            readabilityGuard?.checkDeadline,
            readabilityGuard?.checkMtimeByPath?.get(file.absolute),
          );
        }
      })();
      await (readabilityGuard?.boundReadOnly ? readabilityGuard.boundReadOnly(readabilityPass) : readabilityPass);
      readabilityGuard?.checkDeadline?.();
      await rename(stagingDir, entryDir);
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    const moved: { from: string; to: string }[] = [];
    const manifestItems = manifest.items.map((item) => ({ ...item }));
    const useJournaledClaim = this.moveItem === Trash.prototype.moveItem;
    let currentIndex = -1;
    let activeSourceClaimAbs: string | null = null;
    try {
      for (const [index, file] of files.entries()) {
        currentIndex = index;
        const to = join(entryDir, "payload", String(index));
        if (useJournaledClaim) {
          const claimAbs = join(dirname(file.absolute), `.sm-claim-${trashId}-${index}`);
          await assertRestorable(meta.root.real, claimAbs, meta.provider, realpathCache);
          const sourceClaimRel = toRelative(meta.root.real, claimAbs);
          manifestItems[index] = { ...manifestItems[index], sourceClaimRel };
          await this.writeManifest(trashId, { ...manifest, items: manifestItems });
          activeSourceClaimAbs = claimAbs;
          await movePath(
            file.absolute,
            to,
            claimAbs,
            beforeSourceRename ? () => beforeSourceRename(file, index) : undefined,
            afterSourceClaim ? (claimedPath) => afterSourceClaim(file, index, claimedPath) : undefined,
          );
          activeSourceClaimAbs = null;
          const cleared = { ...manifestItems[index] };
          delete cleared.sourceClaimRel;
          manifestItems[index] = cleared;
        } else {
          if (beforeSourceRename) await beforeSourceRename(file, index);
          await this.moveItem(file.absolute, to);
        }
        moved.push({ from: file.absolute, to });
      }
    } catch (error) {
      const claimStillExists = activeSourceClaimAbs ? await exists(activeSourceClaimAbs).catch(() => true) : false;
      if (!claimStillExists && currentIndex >= 0 && currentIndex < manifestItems.length) {
        const cleared = { ...manifestItems[currentIndex] };
        delete cleared.sourceClaimRel;
        manifestItems[currentIndex] = cleared;
      }
      if (error instanceof MoveCleanupError) {
        // Record `cleanupFailed` only when the full enumerated payload reached Trash before source cleanup failed,
        // while keeping any surviving `sourceClaimRel` journaled for restore reconciliation.
        if (error.payloadComplete && currentIndex >= 0 && currentIndex < manifestItems.length) {
          manifestItems[currentIndex] = { ...manifestItems[currentIndex], cleanupFailed: true };
        }
        await this.writeManifest(trashId, { ...manifest, items: manifestItems }).catch(() => undefined);
        this.entryCache.delete(trashId);
        const cause = error.causeError;
        const reason = cause instanceof OperationError ? cause.reason : cause instanceof UnsafePathError ? "unsafe_path" : "io_error";
        throw new PartialTrashError(trashId, reason, cause instanceof Error ? cause.message : String(cause));
      }
      for (const item of moved.reverse()) {
        try {
          if (useJournaledClaim) {
            await assertRestorable(meta.root.real, item.from, meta.provider);
            await rollbackTrashPayloadToOriginal(item.to, item.from);
          } else {
            await this.moveItem(item.to, item.from);
          }
        } catch {
          // Leave the entry in place so nothing is lost; it lists as incomplete and can be restored.
          await this.writeManifest(trashId, { ...manifest, items: manifestItems }).catch(() => undefined);
          this.entryCache.delete(trashId);
          const reason = error instanceof OperationError ? error.reason : error instanceof UnsafePathError ? "unsafe_path" : "io_error";
          throw new PartialTrashError(trashId, reason, error instanceof Error ? error.message : String(error));
        }
      }
      if (claimStillExists) {
        await this.writeManifest(trashId, { ...manifest, items: manifestItems }).catch(() => undefined);
        this.entryCache.delete(trashId);
        const reason = error instanceof OperationError ? error.reason : error instanceof UnsafePathError ? "unsafe_path" : "io_error";
        throw new PartialTrashError(trashId, reason, error instanceof Error ? error.message : String(error));
      }
      await rm(entryDir, { recursive: true, force: true });
      throw error;
    }
    let indexEntries: unknown[] = [];
    try {
      indexEntries = await afterMove();
    } catch {
      // The session files are already safely in trash; agents rebuild stale indexes on their own.
    }
    const finalManifest: Manifest = { ...manifest, items: manifestItems, status: "complete", indexEntries };
    try {
      await this.writeManifest(trashId, finalManifest);
      try {
        const stat = await lstat(join(entryDir, "manifest.json"));
        if (stat.isFile()) {
          this.entryCache.set(trashId, { entry: this.manifestToEntry(trashId, finalManifest), mtimeMs: stat.mtimeMs, size: stat.size });
        }
      } catch {
        // Cache population is best-effort.
      }
      return { trashId, complete: true };
    } catch {
      // Every payload file is already in Trash and the initial v2 `status: "pending"` manifest
      // remains intact on disk (atomic temp write cleans up on failure), so the entry stays
      // listable as "incomplete" and restorable.
      this.entryCache.delete(trashId);
      return { trashId, complete: false };
    }
  }

  async list(): Promise<{ entries: TrashEntry[]; bytes: number }> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      this.entryCache.clear();
      return { entries: [], bytes: 0 };
    }
    const validNames = names.filter((name) => TRASH_ID.test(name));
    const validSet = new Set(validNames);
    for (const cachedId of this.entryCache.keys()) {
      if (!validSet.has(cachedId)) this.entryCache.delete(cachedId);
    }
    const loaded = await mapConcurrent(validNames, 32, async (name): Promise<TrashEntry | null> => {
      const manifestPath = join(this.dir, name, "manifest.json");
      const cached = this.entryCache.get(name);
      if (cached) {
        try {
          const stat = await lstat(manifestPath);
          if (stat.isFile() && stat.mtimeMs === cached.mtimeMs && stat.size === cached.size) {
            return cached.entry;
          }
        } catch {
          // Fall through to full read/invalid detection.
        }
        this.entryCache.delete(name);
      }
      try {
        const manifest = await this.readManifest(name);
        let entry = this.manifestToEntry(name, manifest);
        if (this.isCompleteManifest(manifest)) {
          try {
            const stat = await lstat(manifestPath);
            if (stat.isFile()) this.entryCache.set(name, { entry, mtimeMs: stat.mtimeMs, size: stat.size });
          } catch {
            // Cache population is best-effort.
          }
        } else {
          // For incomplete entries, report only the payload files and bytes actually present on disk.
          const actual = await this.incompletePayloadTotals(name, manifest);
          entry = { ...entry, files: actual.files, bytes: actual.bytes };
        }
        return entry;
      } catch {
        this.entryCache.delete(name);
        let bytes = 0;
        try {
          bytes = (await treeSize(join(this.dir, name))).bytes;
        } catch {
          // Vanished while listing.
          return null;
        }
        const deletedAt = new Date(Number(name.slice(0, 13))).toISOString();
        return {
          trashId: name,
          provider: null,
          sessionId: "",
          title: "",
          cwd: "",
          rootPath: "",
          projectDirectory: "",
          deletedAt,
          bytes,
          files: 0,
          status: "invalid",
        };
      }
    });
    const entries = loaded.filter((entry): entry is TrashEntry => entry !== null);
    entries.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
    return { entries, bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0) };
  }

  /**
   * Restores every item of an entry, or nothing when any target already exists for a completed
   * Trash entry. Incomplete (`status: "pending"`) or `cleanupFailed` items recover to a safe
   * non-conflicting sibling destination when a partial original still exists, so a failed
   * post-cleanup manifest write can never block recovery.
   *
   * Before touching any destination file, restore intent (`pendingRestoreTo`) and the complete
   * per-item `payloadInventory` (tree, sizes, SHA-256 digests, symlink targets) are durably
   * persisted to `manifest.json`. `restoredTo` is recorded ONLY after verified complete
   * publication (`payloadComplete: true`), never on split moves or split rollbacks. Retries
   * verify destination completeness against `payloadInventory` and verify every surviving Trash
   * entry matches its verified destination entry before deleting the Trash copy.
   */
  async restore(trashId: string, roots: AgentRoot[], options: RestoreOptions = {}): Promise<RestoreResult> {
    let manifest: Manifest;
    try {
      manifest = await this.readManifest(trashId);
    } catch (error) {
      this.entryCache.delete(trashId);
      throw error;
    }
    const root = roots.find((candidate) => candidate.provider === manifest.provider && candidate.real === manifest.rootPath);
    if (!root) throw new OperationError("root_unavailable");
    const entryDir = this.entryDir(trashId);
    const payloadDir = join(entryDir, "payload");
    const manifestItems = manifest.items.map((item) => ({ ...item }));
    const useRetainedClaim = this.moveItem === Trash.prototype.moveItem;
    const plan: {
      index: number;
      from: string;
      storedPath: string;
      claimName: string | null;
      claimAbs: string | null;
      isSourceClaim?: boolean;
      to: string;
      relTo: string;
      recoveredRel: string | null;
    }[] = [];
    const alreadyPublished: { index: number; relTo: string; recoveredRel: string | null }[] = [];
    const allowSiblingRecovery = (item: Manifest["items"][number]) =>
      Boolean(item.cleanupFailed) || manifest.status === "pending";

    const resolveItemPayloadSources = async (item: Manifest["items"][number]): Promise<ItemPayloadSources> => {
      const storedPath = join(payloadDir, item.stored);
      const storedExists = await exists(storedPath);
      const claimAbs = item.claimName ? join(payloadDir, item.claimName) : null;
      const claimExists = claimAbs ? await exists(claimAbs) : false;
      return {
        storedPath,
        storedExists,
        claimAbs,
        claimExists,
        anyTrashExists: storedExists || claimExists,
      };
    };

    const allocateFreshClaimName = async (stored: string): Promise<string> => {
      for (let attempt = 0; attempt < 32; attempt += 1) {
        const candidate = `.sm-claim-${stored}-${randomBytes(6).toString("hex")}`;
        if (!(await exists(join(payloadDir, candidate)))) return candidate;
      }
      throw new OperationError("conflict", `No available Trash claim path for payload ${stored}`);
    };

    const resolveSafeTrashSource = async (
      item: Manifest["items"][number],
      src: ItemPayloadSources,
    ): Promise<{ from: string; claimName: string | null; claimAbs: string | null }> => {
      // Never overwrite an existing `payload/<claimName>` with `payload/<stored>`. When both exist
      // on disk, preserve BOTH and fail with conflict/splitPaths unless their contents reconcile
      // cleanly against `payloadInventory` (in which case publish from the complete retained claim).
      if (src.storedExists && src.claimExists && src.claimAbs) {
        const inv = item.payloadInventory;
        const reconciled =
          inv !== undefined &&
          inv.length > 0 &&
          (await destinationMatchesInventory(src.claimAbs, inv)) &&
          (await survivingTrashMatchesInventory(src.claimAbs, inv)) &&
          (await survivingTrashMatchesInventory(src.storedPath, inv));
        if (!reconciled) {
          throw new PartialRestoreError(
            "conflict",
            { splitPaths: [toRelative(entryDir, src.storedPath), toRelative(entryDir, src.claimAbs)] },
            `Both Trash payload and retained claim exist and cannot be reconciled for ${item.rel}`,
          );
        }
        return {
          from: src.claimAbs,
          claimName: item.claimName ?? null,
          claimAbs: useRetainedClaim ? src.claimAbs : null,
        };
      }
      if (src.claimExists && src.claimAbs && item.claimName) {
        return {
          from: src.claimAbs,
          claimName: item.claimName,
          claimAbs: useRetainedClaim ? src.claimAbs : null,
        };
      }
      const nextClaimName = useRetainedClaim ? await allocateFreshClaimName(item.stored) : null;
      return {
        from: src.storedPath,
        claimName: nextClaimName,
        claimAbs: nextClaimName ? join(payloadDir, nextClaimName) : null,
      };
    };

    const verifyAllSurvivingTrashSources = async (
      item: Manifest["items"][number],
      publishedAbs: string,
    ): Promise<boolean> => {
      const src = await resolveItemPayloadSources(item);
      if (src.storedExists) {
        if (!(await reconcileDestinationMatches(src.storedPath, true, publishedAbs, item.payloadInventory))) {
          return false;
        }
      }
      if (src.claimExists && src.claimAbs) {
        if (!(await reconcileDestinationMatches(src.claimAbs, true, publishedAbs, item.payloadInventory))) {
          return false;
        }
      }
      if (!src.storedExists && !src.claimExists) {
        return reconcileDestinationMatches(src.storedPath, false, publishedAbs, item.payloadInventory);
      }
      return true;
    };

    for (const [index, item] of manifestItems.entries()) {
      let target: string;
      try {
        target = resolveRelative(root.real, item.rel);
        await assertRestorable(root.real, target, manifest.provider, options.realpathCache);
      } catch {
        throw new OperationError("unsafe_path");
      }
      const src = await resolveItemPayloadSources(item);
      // Reconcile any stranded `moveIn` claim (`sourceClaimRel`) inside the provider root so
      // claimed bytes can never be silently dropped or lost when Trash deletion completes.
      let sourceClaimAbs: string | null = null;
      let sourceClaimExists = false;
      if (item.sourceClaimRel) {
        try {
          sourceClaimAbs = resolveRelative(root.real, item.sourceClaimRel);
          await assertRestorable(root.real, sourceClaimAbs, manifest.provider, options.realpathCache);
          if (!basename(sourceClaimAbs).startsWith(".sm-claim-") || dirname(sourceClaimAbs) !== dirname(target)) {
            throw new OperationError("unsafe_path");
          }
        } catch {
          throw new OperationError("unsafe_path");
        }
        sourceClaimExists = await exists(sourceClaimAbs);
      }
      if (sourceClaimExists && sourceClaimAbs) {
        if (src.anyTrashExists) {
          throw new PartialRestoreError(
            "conflict",
            { splitPaths: [item.rel, item.sourceClaimRel!] },
            `Both Trash payload and stranded source claim exist for ${item.rel}`,
          );
        }
        if (await exists(target)) {
          if (!allowSiblingRecovery(item)) {
            throw new PartialRestoreError(
              "conflict",
              { splitPaths: [item.rel, item.sourceClaimRel!] },
              `Target exists while stranded source claim remains at ${item.sourceClaimRel}`,
            );
          }
          const sibling = await nonConflictingSibling(target, trashId);
          try {
            await assertRestorable(root.real, sibling, manifest.provider, options.realpathCache);
          } catch {
            throw new OperationError("unsafe_path");
          }
          const relTo = toRelative(root.real, sibling);
          plan.push({
            index,
            from: sourceClaimAbs,
            storedPath: src.storedPath,
            claimName: null,
            claimAbs: null,
            isSourceClaim: true,
            to: sibling,
            relTo,
            recoveredRel: relTo,
          });
          continue;
        }
        plan.push({
          index,
          from: sourceClaimAbs,
          storedPath: src.storedPath,
          claimName: null,
          claimAbs: null,
          isSourceClaim: true,
          to: target,
          relTo: toRelative(root.real, target),
          recoveredRel: null,
        });
        continue;
      }
      const priorRel = currentRestoreTarget(item);
      if (priorRel) {
        let publishedAbs: string;
        try {
          publishedAbs = resolveRelative(root.real, priorRel);
          await assertRestorable(root.real, publishedAbs, manifest.provider, options.realpathCache);
        } catch {
          throw new OperationError("unsafe_path");
        }
        const publishedExists = await exists(publishedAbs);
        if (publishedExists && (await verifyAllSurvivingTrashSources(item, publishedAbs))) {
          alreadyPublished.push({
            index,
            relTo: priorRel,
            recoveredRel: priorRel !== item.rel ? priorRel : null,
          });
          continue;
        }
        if (!src.anyTrashExists && item.payloadInventory && item.payloadInventory.length > 0) {
          // Trash payload is already gone, yet destination is missing or failed full-inventory
          // verification: preserve the recovery journal and surface the mismatch instead of succeeding.
          throw new PartialRestoreError(
            "conflict",
            { splitPaths: [priorRel] },
            `Published destination missing or incomplete for journaled restore: ${priorRel}`,
          );
        }
        if (publishedExists) {
          const safeSrc = await resolveSafeTrashSource(item, src);
          // Destination exists but does NOT match the journaled inventory / surviving Trash entries:
          // NEVER delete the intact Trash copy.
          if (!allowSiblingRecovery(item)) {
            throw new OperationError("conflict", `Published destination does not match Trash payload: ${priorRel}`);
          }
          // Before planning a sibling retry or superseding `priorRel`, verify the remaining Trash payload
          // actually holds the FULL journaled inventory — never move a partial fragment to a sibling!
          if (item.payloadInventory && item.payloadInventory.length > 0) {
            const trashIsComplete = await destinationMatchesInventory(safeSrc.from, item.payloadInventory);
            if (!trashIsComplete) {
              const trashRel = toRelative(entryDir, safeSrc.from);
              throw new PartialRestoreError(
                "conflict",
                { splitPaths: [priorRel, trashRel] },
                `Remaining Trash payload is incomplete against journaled inventory; preserving fragment at ${trashRel}`,
              );
            }
          }
          const sibling = await nonConflictingSibling(target, trashId);
          try {
            await assertRestorable(root.real, sibling, manifest.provider, options.realpathCache);
          } catch {
            throw new OperationError("unsafe_path");
          }
          const relTo = toRelative(root.real, sibling);
          plan.push({
            index,
            from: safeSrc.from,
            storedPath: src.storedPath,
            claimName: safeSrc.claimName,
            claimAbs: safeSrc.claimAbs,
            to: sibling,
            relTo,
            recoveredRel: relTo,
          });
          continue;
        }
      }
      if (!src.anyTrashExists) continue; // An incomplete entry holds only what was moved.
      const safeSrc = await resolveSafeTrashSource(item, src);
      if (await exists(target)) {
        if (!allowSiblingRecovery(item)) throw new OperationError("conflict");
        if (item.payloadInventory && item.payloadInventory.length > 0) {
          const trashIsComplete = await destinationMatchesInventory(safeSrc.from, item.payloadInventory);
          if (!trashIsComplete) {
            const trashRel = toRelative(entryDir, safeSrc.from);
            throw new PartialRestoreError(
              "conflict",
              { splitPaths: [item.rel, trashRel] },
              `Remaining Trash payload is incomplete against journaled inventory; preserving fragment at ${trashRel}`,
            );
          }
        }
        const sibling = await nonConflictingSibling(target, trashId);
        try {
          await assertRestorable(root.real, sibling, manifest.provider, options.realpathCache);
        } catch {
          throw new OperationError("unsafe_path");
        }
        const relTo = toRelative(root.real, sibling);
        plan.push({
          index,
          from: safeSrc.from,
          storedPath: src.storedPath,
          claimName: safeSrc.claimName,
          claimAbs: safeSrc.claimAbs,
          to: sibling,
          relTo,
          recoveredRel: relTo,
        });
        continue;
      }
      plan.push({
        index,
        from: safeSrc.from,
        storedPath: src.storedPath,
        claimName: safeSrc.claimName,
        claimAbs: safeSrc.claimAbs,
        to: target,
        relTo: toRelative(root.real, target),
        recoveredRel: null,
      });
    }

    // Durably persist single authoritative restore intent (superseding any obsolete `restoredTo`),
    // journaled `claimName`, AND complete `payloadInventory` BEFORE touching any source or destination.
    if (plan.length > 0) {
      for (const item of plan) {
        const existingInv = manifestItems[item.index].payloadInventory;
        let inventory: PayloadInventoryEntry[];
        if (existingInv && existingInv.length > 0) {
          inventory = existingInv;
        } else {
          try {
            inventory = await collectPayloadInventory(item.from);
          } catch (invErr) {
            throw new OperationError("io_error", invErr instanceof Error ? invErr.message : String(invErr));
          }
        }
        manifestItems[item.index] = withPendingRestore(
          manifestItems[item.index],
          item.relTo,
          inventory,
          item.claimName ?? undefined,
        );
      }
      try {
        await this.writeManifest(trashId, { ...manifest, items: manifestItems });
      } catch (err) {
        throw new OperationError("io_error", err instanceof Error ? err.message : String(err));
      }
      this.entryCache.delete(trashId);
    }

    const moved: {
      index: number;
      from: string;
      storedPath: string;
      claimName: string | null;
      claimAbs: string | null;
      to: string;
      relTo: string;
      recoveredRel: string | null;
      rollbackTarget?: () => Promise<boolean>;
    }[] = [];
    const cleanupFailedItems: {
      index: number;
      from: string;
      to: string;
      relTo: string;
      recoveredRel: string | null;
      error: unknown;
    }[] = [];
    let currentMoveItem: (typeof plan)[number] | null = null;
    try {
      for (const item of plan) {
        currentMoveItem = item;
        await assertRestorable(root.real, item.to, manifest.provider, options.realpathCache);
        await mkdir(dirname(item.to), { recursive: true });
        if (useRetainedClaim && item.claimAbs && !item.isSourceClaim) {
          // Claim Trash payload to journaled `claimAbs` without ever overwriting an existing claim,
          // and publish an independent copy while retaining `claimAbs` safely in Trash until AFTER
          // final full-inventory verification passes.
          if (item.from !== item.claimAbs) {
            await claimPayloadNoOverwrite(item.from, item.claimAbs);
          }
          const claimedInfo = await lstat(item.claimAbs);
          try {
            const { rollbackTarget } = await publishRetainedClaimNoOverwrite(item.claimAbs, item.to, claimedInfo);
            moved.push({ ...item, rollbackTarget });
          } catch (pubErr) {
            const claimRestored = await restoreClaimBackToStored(item.claimAbs, item.storedPath);
            if (!claimRestored) throw new MoveCleanupError(pubErr, false);
            throw pubErr;
          }
          continue;
        }
        try {
          await this.moveItem(item.from, item.to);
          moved.push(item);
        } catch (moveError) {
          if (moveError instanceof MoveCleanupError && moveError.payloadComplete) {
            // Complete payload reached `item.to`; keep it and verify against full inventory below.
            cleanupFailedItems.push({
              index: item.index,
              from: item.from,
              to: item.to,
              relTo: item.relTo,
              recoveredRel: item.recoveredRel,
              error: moveError.causeError,
            });
            continue;
          }
          // Split move (`payloadComplete: false`) or hard error: never mark this item `restoredTo`.
          throw moveError;
        }
      }
    } catch (error) {
      const isSplitMove = error instanceof MoveCleanupError && !error.payloadComplete;
      const verifiedPublished = new Map<number, { relTo: string; isSibling: boolean }>();
      const splitLocations = new Set<string>();
      for (const item of cleanupFailedItems) {
        const itemInv = manifestItems[item.index].payloadInventory;
        const ok = await reconcileDestinationMatches(item.from, await exists(item.from), item.to, itemInv);
        if (ok) verifiedPublished.set(item.index, { relTo: item.relTo, isSibling: item.recoveredRel !== null });
        else splitLocations.add(item.relTo);
      }
      if (isSplitMove && currentMoveItem) {
        splitLocations.add(currentMoveItem.relTo);
      }
      for (const item of moved.reverse()) {
        if (item.rollbackTarget && item.claimAbs) {
          const rolledBack = await item.rollbackTarget().catch(() => false);
          if (rolledBack) {
            const claimRestored = await restoreClaimBackToStored(item.claimAbs, item.storedPath);
            if (claimRestored) {
              manifestItems[item.index] = clearRestoreTarget(manifestItems[item.index]);
            } else {
              // Keep `claimName` retained in manifest and surface retained claim in `splitPaths`.
              splitLocations.add(toRelative(entryDir, item.claimAbs));
            }
          } else {
            const itemInv = manifestItems[item.index].payloadInventory;
            const stillComplete =
              (await exists(item.to)) && (!itemInv || (await destinationMatchesInventory(item.to, itemInv)));
            if (stillComplete) {
              verifiedPublished.set(item.index, { relTo: item.relTo, isSibling: item.recoveredRel !== null });
            } else {
              splitLocations.add(item.relTo);
            }
          }
          continue;
        }
        try {
          await this.moveItem(item.to, item.from);
          const claimName = item.claimName ?? manifestItems[item.index]?.claimName;
          const claimStillPresent = Boolean(claimName && (await exists(join(payloadDir, claimName))));
          manifestItems[item.index] = clearRestoreTarget(manifestItems[item.index], claimStillPresent);
        } catch (rollbackErr) {
          if (rollbackErr instanceof MoveCleanupError && !rollbackErr.payloadComplete) {
            // Split rollback left fragments on both sides: expose location WITHOUT setting `restoredTo`.
            splitLocations.add(item.relTo);
          } else {
            const itemInv = manifestItems[item.index].payloadInventory;
            const stillComplete =
              !(await exists(item.from)) &&
              (await exists(item.to)) &&
              (!itemInv || (await destinationMatchesInventory(item.to, itemInv)));
            if (stillComplete) {
              verifiedPublished.set(item.index, { relTo: item.relTo, isSibling: item.recoveredRel !== null });
            } else {
              splitLocations.add(item.relTo);
            }
          }
        }
      }
      // Verify no plan item still has an unrolled-back retained claim before clearing `claimName`.
      for (const item of plan) {
        if (item.claimAbs && (await exists(item.claimAbs))) {
          const claimRestored = await restoreClaimBackToStored(item.claimAbs, item.storedPath);
          if (!claimRestored) {
            if (await exists(item.storedPath)) splitLocations.add(toRelative(entryDir, item.storedPath));
            splitLocations.add(toRelative(entryDir, item.claimAbs));
          }
        }
      }
      const cause = error instanceof MoveCleanupError ? error.causeError : error;
      const reason =
        cause instanceof OperationError
          ? cause.reason
          : cause instanceof UnsafePathError
            ? "unsafe_path"
            : "io_error";
      const message = cause instanceof Error ? cause.message : String(cause);
      if (verifiedPublished.size > 0 || alreadyPublished.length > 0 || splitLocations.size > 0) {
        for (const [idx, info] of verifiedPublished.entries()) {
          manifestItems[idx] = withPublishedRestore(manifestItems[idx], info.relTo);
        }
        await this.writeManifest(trashId, { ...manifest, items: manifestItems }).catch(() => undefined);
        this.entryCache.delete(trashId);
        const recoveredPaths = [
          ...new Set([
            ...alreadyPublished.map((item) => item.recoveredRel).filter((rel): rel is string => Boolean(rel)),
            ...[...verifiedPublished.values()].filter((info) => info.isSibling).map((info) => info.relTo),
          ]),
        ];
        const restoredPaths = [
          ...new Set([
            ...alreadyPublished.filter((item) => item.recoveredRel === null).map((item) => item.relTo),
            ...[...verifiedPublished.values()].filter((info) => !info.isSibling).map((info) => info.relTo),
          ]),
        ];
        const splitPaths = [...splitLocations];
        throw new PartialRestoreError(reason, { recoveredPaths, restoredPaths, splitPaths }, message);
      }
      for (const item of plan) {
        const claimStillPresent = Boolean(item.claimName && (await exists(join(payloadDir, item.claimName))));
        manifestItems[item.index] = clearRestoreTarget(manifestItems[item.index], claimStillPresent);
      }
      await this.writeManifest(trashId, { ...manifest, items: manifestItems }).catch(() => undefined);
      this.entryCache.delete(trashId);
      if (cause instanceof OperationError) throw cause;
      throw new OperationError(reason, message);
    }

    // Verify EVERY published item (newly moved original/sibling paths, cleanup-pending items, AND
    // previously published items — including any retained `claimName` or 0-byte Trash state!) against
    // the full journaled `payloadInventory` BEFORE queueing native index updates, recording
    // `restoredTo`, or deleting the retained Trash claims / recovery journal (`entryDir`).
    const verifiedMoved: typeof moved = [];
    const verifiedCleanupFailed: typeof cleanupFailedItems = [];
    const verifiedAlreadyPublished: typeof alreadyPublished = [];
    const incompleteSplitPaths = new Set<string>();

    for (const item of moved) {
      const ok = await verifyAllSurvivingTrashSources(manifestItems[item.index], item.to);
      if (ok) verifiedMoved.push(item);
      else incompleteSplitPaths.add(item.relTo);
    }
    for (const item of cleanupFailedItems) {
      const ok = await verifyAllSurvivingTrashSources(manifestItems[item.index], item.to);
      if (ok) verifiedCleanupFailed.push(item);
      else incompleteSplitPaths.add(item.relTo);
    }
    for (const pub of alreadyPublished) {
      const publishedAbs = resolveRelative(root.real, pub.relTo);
      const ok = await verifyAllSurvivingTrashSources(manifestItems[pub.index], publishedAbs);
      if (ok) verifiedAlreadyPublished.push(pub);
      else incompleteSplitPaths.add(pub.relTo);
    }
    // Defense-in-depth: never allow `rm(entryDir)` if any manifest item still has an unverified
    // retained `claimName` or surviving stranded `sourceClaimRel` on disk.
    const verifiedIndexes = new Set<number>([
      ...verifiedMoved.map((item) => item.index),
      ...verifiedAlreadyPublished.map((item) => item.index),
    ]);
    for (const [idx, item] of manifestItems.entries()) {
      if (item.claimName && !verifiedIndexes.has(idx)) {
        const leftoverClaim = join(payloadDir, item.claimName);
        if (await exists(leftoverClaim)) {
          incompleteSplitPaths.add(toRelative(entryDir, leftoverClaim));
        }
      }
      if (item.sourceClaimRel) {
        const strandedAbs = resolveRelative(root.real, item.sourceClaimRel);
        if (await exists(strandedAbs)) {
          incompleteSplitPaths.add(item.sourceClaimRel);
        }
      }
    }

    const publishedRecoveredPaths = [
      ...new Set([
        ...verifiedAlreadyPublished.map((item) => item.recoveredRel).filter((rel): rel is string => Boolean(rel)),
        ...verifiedMoved.map((item) => item.recoveredRel).filter((rel): rel is string => Boolean(rel)),
        ...verifiedCleanupFailed.map((item) => item.recoveredRel).filter((rel): rel is string => Boolean(rel)),
      ]),
    ];
    const publishedOriginalPaths = [
      ...new Set([
        ...verifiedAlreadyPublished.filter((item) => item.recoveredRel === null).map((item) => item.relTo),
        ...verifiedMoved.filter((item) => item.recoveredRel === null).map((item) => item.relTo),
        ...verifiedCleanupFailed.filter((item) => item.recoveredRel === null).map((item) => item.relTo),
      ]),
    ];
    const persistVerifiedPublished = async (): Promise<void> => {
      for (const item of verifiedMoved) {
        manifestItems[item.index] = withPublishedRestore(manifestItems[item.index], item.relTo);
      }
      for (const item of verifiedCleanupFailed) {
        manifestItems[item.index] = withPublishedRestore(manifestItems[item.index], item.relTo);
      }
      await this.writeManifest(trashId, { ...manifest, items: manifestItems }).catch(() => undefined);
      this.entryCache.delete(trashId);
    };

    if (incompleteSplitPaths.size > 0) {
      await persistVerifiedPublished();
      const splitPaths = [...incompleteSplitPaths];
      throw new PartialRestoreError(
        "conflict",
        {
          recoveredPaths: publishedRecoveredPaths,
          restoredPaths: publishedOriginalPaths,
          splitPaths,
        },
        `Restored destination failed full payload inventory verification: ${splitPaths.join(", ")}`,
      );
    }

    // Queue native provider index updates ONLY AFTER inventory verification succeeded AND only when
    // the session's primary indexable file (or original-path file) exists verified at its expected original path.
    const primaryItem =
      manifestItems.find((item) =>
        item.kind === "transcript" || item.kind === "rollout" || item.kind === "conversation-db",
      ) ?? manifestItems[0];
    const primaryRestoredAtOriginal =
      Boolean(primaryItem) &&
      publishedOriginalPaths.includes(primaryItem.rel) &&
      (await exists(resolveRelative(root.real, primaryItem.rel)));
    if (primaryRestoredAtOriginal && manifest.indexEntries.length > 0) {
      try {
        const batch = options.indexBatch;
        if (manifest.provider === "claude") {
          const projectPath = join(root.real, "projects", manifest.projectDir);
          if (batch) await batch.restoreClaude(projectPath, manifest.sessionId, manifest.indexEntries);
          else await restoreToIndex(projectPath, manifest.sessionId, manifest.indexEntries);
        } else if (manifest.provider === "codex") {
          if (batch) await batch.restoreCodex(root.real, manifest.sessionId, manifest.indexEntries);
          else await restoreToCodexIndex(root.real, manifest.sessionId, manifest.indexEntries);
        } else {
          if (batch) await batch.restoreAntigravity(root.real, manifest.sessionId, manifest.indexEntries);
          else await restoreToAntigravityIndex(root.real, manifest.sessionId, manifest.indexEntries);
        }
      } catch {
        // Native tools rebuild stale indexes from session files when needed.
      }
    }

    if (verifiedCleanupFailed.length > 0) {
      await persistVerifiedPublished();
      const firstCause = verifiedCleanupFailed[0].error;
      const reason =
        firstCause instanceof OperationError
          ? firstCause.reason
          : firstCause instanceof UnsafePathError
            ? "unsafe_path"
            : "io_error";
      throw new PartialRestoreError(
        reason,
        { recoveredPaths: publishedRecoveredPaths, restoredPaths: publishedOriginalPaths },
        firstCause instanceof Error ? firstCause.message : String(firstCause),
      );
    }
    try {
      await rm(entryDir, { recursive: true, force: true });
    } catch (rmError) {
      await persistVerifiedPublished();
      throw new PartialRestoreError(
        "io_error",
        { recoveredPaths: publishedRecoveredPaths, restoredPaths: publishedOriginalPaths },
        rmError instanceof Error ? rmError.message : String(rmError),
      );
    }
    this.entryCache.delete(trashId);
    const recoveredPaths = [
      ...new Set([
        ...verifiedAlreadyPublished.map((item) => item.recoveredRel).filter((rel): rel is string => Boolean(rel)),
        ...verifiedMoved.map((item) => item.recoveredRel).filter((rel): rel is string => Boolean(rel)),
      ]),
    ];
    return { manifest, recoveredPaths };
  }

  async purge(trashId: string): Promise<void> {
    const entryDir = this.entryDir(trashId);
    if (!(await exists(entryDir))) {
      this.entryCache.delete(trashId);
      throw new OperationError("not_found");
    }
    await rm(entryDir, { recursive: true, force: true });
    this.entryCache.delete(trashId);
  }

  async ids(): Promise<string[]> {
    try {
      return (await readdir(this.dir)).filter((name) => TRASH_ID.test(name));
    } catch {
      return [];
    }
  }
}
