SessionManager 0.3.3 for Paseo: major end-to-end performance optimization for bulk shell deletion, Trash browsing, bulk restore, and emptying Trash.

- **Eliminated O(N²) provider index rewrite storm (`BatchIndexSession`)**:
  - Previously, moving 1,400+ Antigravity shells to Trash read, parsed, stringified, and atomically rewrote the ~1.1 MB `conversation_metadata.json` file once per session (~1.5 GB of JSON I/O). `BatchIndexSession` now loads each touched Claude, Codex, and Antigravity index file at most once per batch and flushes each modified file atomically once at batch end.
- **Bounded-concurrency filesystem I/O & zero redundant disk rescans**:
  - Added `mapConcurrent` execution across `previewDelete` (16), `deleteSessions` (16, serializing only duplicate-ID siblings), `restore` (16, serializing only same-sessionId targets), `purge` / Empty Trash (24), `Trash.list()` (32), and Antigravity `Scanner` discovery (24).
  - Reuses the fresh in-memory catalog in `previewDelete` / `deleteSessions` and updates catalog aggregates in place after deletion instead of blocking on repeated full disk rescans across chunks.
  - Added batch-scoped directory listing (`PlanContext`) and `realpath` caching (`assertContained` / `assertRestorable`), plus `lstat`-validated `Trash` manifest caching (still immediately detecting external tampering).
  - Raised `MAX_BATCH` to `5000` and client `RPC_CHUNK_SIZE` to `1500`, so 1,400+ shell operations execute in a single RPC call with a compact hashed TanStack Query key.
- **Responsive Trash UI (paginated + memoized, zero JS-thread freezes)**:
  - Added client-side pagination (50 rows/page) with sticky top and bottom pagination bars, automatic scroll-to-top on page change, and `React.memo` on `TrashRow` with stable callbacks.
  - Replaced an O(N²) `Array.prototype.includes` filter in the Trash purge confirmation dialog with a single-pass O(N) `Set` summary.

Install: `paseo plugin add git:jjayjackie/SessionManager`, or extract the archive below on the daemon machine and run `paseo plugin install <path>`.
Verify downloads with `SHA256SUMS.txt`.
