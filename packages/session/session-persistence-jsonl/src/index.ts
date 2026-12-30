/**
 * JSONL durable session-persistence backend. It stores a header and contiguous
 * events in immutable generation files under one directory per session and serves the handle-based
 * `SessionPersistence` API: `create`/`open` return per-session handles, and
 * every read validates the same fail-closed storage contract.
 * @module @deepseek-ai/dsh-session-persistence-jsonl
 */

import { Context, type Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { open, mkdir, link, rename, rm, stat, truncate } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  SessionAlreadyExistsError, SessionPersistenceCorruptionError, SessionPersistenceNotFoundError, SessionTruncationConflictError,
  SessionOwnershipLostError, SessionRewriteUncertainError, assertContiguous, materializeCreateHeader, validateStoredEvents,
  type SessionAccess, type SessionHandle, type SessionHandleTruncateResult, type SessionPersistenceCreateOptions,
  type SessionPersistenceOpenOptions,
} from '@deepseek-ai/dsh-session-persistence'
import { JsonlBackendTracker, JsonlSessionHandle, type StorageHandleState, type TornTailRepair } from './storage.ts'
import { SessionWriteLease } from './lease.ts'
import { SESSION_FORMAT_VERSION, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId, SessionHeader, SessionLogOffset as SessionLogOffsetType } from '@deepseek-ai/dsh-session'
import { eventLines, logPath, projectDir, sessionDir, SessionLogScanner, toHeaderLine, type JsonlCompression } from './format.ts'
import { compressZstdFrame, decompressZstdFrame, scanZstdFrames } from './zstd.ts'
import { assertIndependentHeaderFrame } from './migration-decoder.ts'
import { ensureDurableDirectoryWin32, publishNewFileWin32, replaceFileWin32 } from './win32.ts'
import { JsonlGenerationSourceChangedError, readStableJsonlFile, type JsonlPhysicalIdentity } from './generation.ts'
import { physicalIdentity, syncDirectory, withFileHandle } from './file-io.ts'
import { JsonlLogReader, type CurrentStoredLog, type StoredLog, type StoredLogMetadata } from './log-reader.ts'

export type { JsonlCompression } from './format.ts'

const DEFAULT_COMPRESSION: JsonlCompression = 'zstd'

/** Loader schema for the JSONL artifact's physical encoding. */
export const JsonlCompressionSchema: z<JsonlCompression> = z.union([
  z.const('zstd'),
  z.const('none'),
]).default(DEFAULT_COMPRESSION)

/** Default maximum listing filesystem operations in flight per backend. */
const DEFAULT_LIST_CONCURRENCY = 3

/** Plugin config for the JSONL backend's root, physical encoding, and listing concurrency. */
export interface Config {
  /**
   * Root directory for all session files. Required (no default): a default of
   * `process.cwd()` would scatter session files as the process's cwd changes
   * (bash calls, subprocesses). Sessions group under human-readable project
   * directories, then per-session directories. An existing root must be a
   * readable directory; an absent root is created on first materialization.
   */
  root: string
  /** Physical encoding; defaults to checksummed Zstandard frames. */
  compression?: JsonlCompression
  /**
   * Maximum directory, header, and stat reads in flight across all concurrent
   * listings of this backend (`list()`, the root encoding check, and historical
   * fingerprints). Defaults to 3.
   */
  listConcurrency?: number
}

interface RewriteOptions {
  readonly isMaterialized: boolean
  readonly bufferedEvents?: readonly SessionEvent[]
  readonly expectedGeneration?: number
  readonly signal?: AbortSignal
}

/** 已发布后只允许确认持久化，不再尝试回滚或响应取消。 */
interface RewritePublication {
  readonly generation: number
  readonly signal: AbortSignal | undefined
}

function isInheritedMarker(event: SessionEvent): boolean {
  return event.type === 'session/end-seed' && event.data.inherited === true
}

/** 继承标记可以位于序号 0；只有找不到标记时才清除种子状态。 */
function retainedSeed(
  prefix: readonly SessionEvent[],
  header: SessionHeader,
  inheritedEventCount: SessionLogOffsetType,
): Pick<SessionHeader, 'isSeeded'> & Pick<StoredLogMetadata, 'inheritedEventCount'> {
  if (prefix.length > inheritedEventCount) {
    return { isSeeded: header.isSeeded, inheritedEventCount }
  }
  const marker = prefix.findLastIndex(isInheritedMarker)
  return { isSeeded: marker >= 0, inheritedEventCount: SessionLogOffset(Math.max(0, marker)) }
}

/**
 * The JSONL backend registered as `ctx.sessionPersistence` by the plugin.
 * Sessions materialize lazily: a created session is
 * visible to this process immediately, reaches disk on its first append or
 * flush, and never existed if the process crashes before that.
 */
class JsonlSessionPersistence extends JsonlLogReader {
  constructor(ctx: Context, public config: Config, tracker: JsonlBackendTracker) {
    super(ctx, resolve(config.root), config.compression ?? DEFAULT_COMPRESSION, config.listConcurrency ?? DEFAULT_LIST_CONCURRENCY, tracker)
    /* v8 ignore next 5 -- generated catalog and Session source share one build-time version owner. */
    if (sessionFormatCatalog.currentVersion !== SESSION_FORMAT_VERSION) {
      throw new Error(
        `session-persistence-jsonl: format catalog v${sessionFormatCatalog.currentVersion} `
        + `does not match Session v${SESSION_FORMAT_VERSION}`,
      )
    }
    this.assertUsableRoot()
  }

  // --- SessionPersistence service API ---

  /**
   * Create a new stored session and take its write ownership. The session is
   * visible to this process immediately; the physical artifact appears on the
   * first append or flush.
   * @param header - the immutable header to store; must be losslessly
   *   JSON-serializable with a non-negative safe-integer `createdAt`.
   * @param options - optional cancellation.
   * @returns the owned write handle.
   */
  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    const snapshot = materializeCreateHeader(header)
    // Fail fast on a seeded/cut mismatch with the exact refusal the header
    // line encoder enforces at materialization.
    toHeaderLine(snapshot, options?.inheritedEventCount)
    const inheritedEventCount = SessionLogOffset(options?.inheritedEventCount ?? 0)
    await this.ensureRootEncoding()
    options?.signal?.throwIfAborted()
    if (this.tracker.hasPending(snapshot.id) || await this.findLog(snapshot.id, options?.signal) !== undefined) {
      throw new SessionAlreadyExistsError(snapshot.id)
    }
    options?.signal?.throwIfAborted()
    // No lock yet: before materialization there is no durable artifact for
    // another process to contend over, so the handle acquires the lock right
    // before its first log bytes publish (ensureLease); an unmaterialized
    // session leaves no filesystem footprint at all.
    this.tracker.registerCreated(snapshot, inheritedEventCount)
    this.observeGeneration(snapshot)
    return this.tracker.adopt(new JsonlSessionHandle(this, snapshot.id, snapshot, 'write', {
      cursor: 0, materialized: false, inheritedEventCount,
    }))
  }

  /**
   * Open an existing stored session for `read` or single-writer `write`.
   * @param id - the stored session to open.
   * @param access - `read` (no ownership) or `write` (atomic in-process claim).
   * @param options - optional cancellation.
   * @returns the open handle.
   */
  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    await this.ensureRootEncoding()
    options?.signal?.throwIfAborted()
    const pending = this.tracker.pendingOf(id)
    if (access === 'read') {
      if (pending !== undefined) {
        return this.tracker.adopt(new JsonlSessionHandle(this, id, pending.header, 'read', {
          cursor: 0, materialized: false, inheritedEventCount: pending.inheritedEventCount,
        }))
      }
      let stored: StoredLog
      try {
        stored = await this.requireStoredLog(id, options?.signal)
      } catch (error: unknown) {
        if (!(error instanceof JsonlGenerationSourceChangedError)) throw error
        stored = await this.requireStoredLog(id, options?.signal)
      }
      let state: StorageHandleState
      if (stored.status === 'prepared') {
        state = {
          cursor: 0,
          materialized: true,
          inheritedEventCount: stored.inheritedEventCount,
          primed: stored,
        }
      } else {
        state = {
          cursor: 0,
          materialized: true,
          inheritedEventCount: stored.inheritedEventCount,
        }
      }
      return this.tracker.adopt(new JsonlSessionHandle(this, id, stored.meta, 'read', state))
    }
    // A pending entry always belongs to an ACTIVE creator handle (close erases
    // it), so the claim below rejects that case as already owned.
    this.tracker.claimWrite(id)
    let lease: SessionWriteLease | undefined
    try {
      const resolved = await this.findLog(id, options?.signal)
      if (resolved === undefined) throw new SessionPersistenceNotFoundError(id)
      lease = await this.acquireLease(id, undefined, dirname(resolved.currentPath))
      const prepared = await this.requireStoredLog(id, options?.signal)
      options?.signal?.throwIfAborted()
      let stored: CurrentStoredLog
      if (prepared.status === 'prepared') {
        stored = await this.publishStoredMigration(id, prepared)
      } else {
        stored = prepared
      }
      options?.signal?.throwIfAborted()
      return this.tracker.adopt(new JsonlSessionHandle(this, id, stored.meta, 'write', {
        cursor: stored.events.length,
        materialized: true,
        tornTruncateTo: stored.tornTruncateTo,
        recoveredTail: stored.recoveredTail,
        inheritedEventCount: stored.inheritedEventCount,
        primed: stored,
      }, lease))
    } catch (error) {
      // Free the in-process claim no matter how the kernel-lock release
      // fares, and keep the original diagnostic: a release failure joins it
      // instead of replacing it.
      /* v8 ignore next -- typed backends and fs reject with Error */
      const failure = error instanceof Error ? error : new Error(String(error))
      let releaseFailure: Error | undefined
      try {
        await lease?.release()
      } catch (raw: unknown) {
        /* v8 ignore next -- lock releases reject with Error */
        releaseFailure = raw instanceof Error ? raw : new Error(String(raw))
      }
      this.tracker.releaseClaim(id)
      if (releaseFailure !== undefined) {
        throw new AggregateError([failure, releaseFailure], `session "${id}": write open failed and its lock release failed`)
      }
      throw failure
    }
  }

  /**
   * Flush every active write handle in one durability barrier; see the seam
   * contract.
   * @returns resolution once every write handle active at the call has flushed.
   */
  flush(): Promise<void> {
    return this.tracker.flushAll()
  }

  /**
   * Durably append one validated batch; lazily materializes on the first write.
   * When `repair` is present, atomically replaces the torn tail with the valid
   * prefix plus recovered records and the new batch in one publication.
   * @param header - the session's stored header.
   * @param events - the validated contiguous batch, in seq order.
   * @param isMaterialized - whether the session already has a durable artifact.
   * @param inheritedEventCount - the exact fork-inherited prefix length written into a materializing header line.
   * @param repair - optional torn-tail recovery to publish atomically with `events`.
   */
  async persistBatch(
    header: SessionHeader,
    events: readonly SessionEvent[],
    isMaterialized: boolean,
    inheritedEventCount: SessionLogOffsetType,
    repair?: TornTailRepair,
  ): Promise<void> {
    this.coldLogMemo.delete(header.id)
    await this.ensureRootEncoding()
    if (isMaterialized) {
      const actual = await this.readWriteGeneration(header)
      const expected = header.truncationGeneration ?? 0
      if (actual !== expected) {
        throw new SessionTruncationConflictError(header.id, expected, actual)
      }
    }
    if (repair !== undefined) {
      await this.repairAndAppend(header, repair, events)
      this.ctx.logger.warn(`${this.name}: session "${header.id}" recovered from a torn tail; incomplete tail bytes were discarded`)
      return
    }
    if (isMaterialized) {
      await this.appendLines(header, events)
    } else {
      await this.materialize(header, inheritedEventCount, events)
      this.tracker.materialized(header.id)
    }
  }

  /**
   * Materialize a header-only artifact for an explicitly durable empty session.
   * @param header - the session's stored header.
   * @param inheritedEventCount - the exact fork-inherited prefix length written into the header line.
   */
  async persistHeader(header: SessionHeader, inheritedEventCount: SessionLogOffsetType): Promise<void> {
    this.coldLogMemo.delete(header.id)
    await this.ensureRootEncoding()
    await this.materialize(header, inheritedEventCount, [])
    this.tracker.materialized(header.id)
  }

  /**
   * Truncate a torn physical tail durably before this session's first new append.
   * @param header - the session's stored header.
   * @param truncateTo - the byte offset the artifact is truncated to.
   */
  async truncateTornTail(header: SessionHeader, truncateTo: number): Promise<void> {
    this.coldLogMemo.delete(header.id)
    await this.repair(header, truncateTo)
    this.ctx.logger.warn(`${this.name}: session "${header.id}" recovered from a torn tail; incomplete tail bytes were discarded`)
  }

  async truncateStoredLog(
    header: SessionHeader,
    retainedCount: number,
    inheritedEventCount: SessionLogOffsetType,
    options?: RewriteOptions,
  ): Promise<SessionHandleTruncateResult> {
    const result = await this.rewriteStoredLog(header, retainedCount, [], inheritedEventCount, options)
    return { generation: result.generation, retainedCount: result.retainedCount }
  }

  /** 句柄持有写锁至操作结束。旧文件及实时缓冲仅参与构造候选日志，不分步落盘。 */
  async rewriteStoredLog(
    header: SessionHeader,
    retainedCount: number,
    replacementEvents: readonly SessionEvent[],
    inheritedEventCount: SessionLogOffsetType,
    options?: RewriteOptions,
  ): Promise<SessionHandleTruncateResult & StoredLogMetadata> {
    const { signal, isMaterialized = true, bufferedEvents = [], expectedGeneration } = options ?? {}
    signal?.throwIfAborted()
    const { id } = header
    if (![...this.tracker.openHandles].some(handle => handle.id === id && handle.access === 'write')) {
      throw new SessionOwnershipLostError(id)
    }
    await this.ensureRootEncoding()
    const path = logPath(this.root, header.cwd, id, this.compression)
    const source = isMaterialized ? await readStableJsonlFile(path, signal) : undefined
    const current = source === undefined ? undefined
      : await this.decodeStoredLog(path, id, source.bytes, physicalIdentity(source.identity), signal)
    const previous = current?.meta ?? header
    const actual = previous.truncationGeneration ?? 0
    if (expectedGeneration !== undefined && expectedGeneration !== actual) {
      throw new SessionTruncationConflictError(id, expectedGeneration, actual)
    }
    if (actual === Number.MAX_SAFE_INTEGER) throw new RangeError(`会话「${id}」的日志代次已达到安全整数上限。`)

    const stored = current?.events ?? []
    assertContiguous(id, bufferedEvents, stored.length)
    const length = stored.length + bufferedEvents.length
    if (!Number.isSafeInteger(retainedCount) || retainedCount < 0 || Object.is(retainedCount, -0) || retainedCount > length) {
      throw new RangeError(`会话「${id}」无法从 ${length} 条事件中保留 ${retainedCount} 条。`)
    }
    assertContiguous(id, replacementEvents, retainedCount)
    if (replacementEvents.some(isInheritedMarker)) throw new Error('替换事件不能写入继承标记。')
    const prefix = retainedCount <= stored.length
      ? stored.slice(0, retainedCount)
      : stored.concat(bufferedEvents.slice(0, retainedCount - stored.length))
    const seed = retainedSeed(prefix, previous, current?.inheritedEventCount ?? inheritedEventCount)
    const generation = actual + 1
    const next = { ...previous, isSeeded: seed.isSeeded, truncationGeneration: generation }
    const events = prefix.concat(replacementEvents)
    const publication = { generation, signal }
    if (source === undefined) {
      await this.materialize(next, seed.inheritedEventCount, events, publication)
    } else {
      const content = await this.encodeMaterialization(next, seed.inheritedEventCount, events, publication)
      await this.replaceStoredLog(path, id, content, source.identity, publication)
    }
    return { header: next, generation, inheritedEventCount: seed.inheritedEventCount, retainedCount: events.length }
  }

  private async replaceStoredLog(
    path: string,
    id: SessionId,
    content: Buffer | string,
    identity: JsonlPhysicalIdentity,
    publication: RewritePublication,
  ): Promise<void> {
    publication.signal?.throwIfAborted()
    const tmp = await this.writeSyncedTempFile(path, content)
    try {
      if (process.platform === 'win32') {
        await replaceFileWin32(tmp, path, id, identity, publication.signal)
      } else {
        const latest = await stat(path, { bigint: true })
        if (physicalIdentity(latest) !== physicalIdentity(identity)) throw new SessionOwnershipLostError(id)
        publication.signal?.throwIfAborted()
        await rename(tmp, path)
      }
    } catch (error) {
      await this.removeFailedStage(tmp, error)
      throw error
    }
    this.markPublished(id, publication)
    await this.syncPublication(dirname(path), id, publication)
  }

  private markPublished(id: SessionId, publication?: RewritePublication): void {
    this.coldLogMemo.delete(id)
    if (publication === undefined) return
    this.observedGenerations.set(id, publication.generation)
    this.tracker.materialized(id)
  }

  private async syncPublication(dir: string, id: SessionId, publication?: RewritePublication): Promise<void> {
    try {
      await this.syncDirPosix(dir)
    } catch (error) {
      if (publication === undefined) throw error
      throw new SessionRewriteUncertainError(id, publication.generation, error)
    }
  }

  /**
   * Whether this process still tracks a created-but-unmaterialized session.
   * @param id - the session to test.
   * @returns true while the pending entry exists.
   */
  hasPendingSession(id: SessionId): boolean {
    return this.tracker.hasPending(id)
  }

  /**
   * Release one handle's backend bookkeeping on close.
   * @param handle - the closing handle.
   * @param materialized - whether the session reached durable storage.
   */
  releaseHandle(handle: JsonlSessionHandle, materialized: boolean): void {
    this.tracker.release(handle, materialized)
  }

  /**
   * Acquire the session directory's kernel write lock; the kernel holds it
   * until the handle's close releases the descriptor, including on process death.
   * @param id - the session the lock guards.
   * @param cwd - header cwd used to derive the directory for a fresh session.
   * @param dir - the resolved directory of an existing artifact, when known.
   * @returns the held lock.
   */
  private acquireLease(id: SessionId, cwd: string | undefined, dir = sessionDir(this.root, cwd, id)): Promise<SessionWriteLease> {
    return SessionWriteLease.acquire(dir, id)
  }

  /**
   * Acquire the cross-process write lock for a materializing created session,
   * called by its handle immediately before the first log bytes publish.
   * @param header - the session's stored header (its cwd derives the directory).
   * @returns the held lock.
   */
  async acquireWriteLease(header: SessionHeader): Promise<SessionWriteLease> {
    // Refuse an opposite-encoding artifact before the lock's mkdir publishes
    // the session directory — the last moment the directory can be absent.
    await this.rejectOppositeArtifact(header.cwd, header.id)
    const targetDir = sessionDir(this.root, header.cwd, header.id)
    const existing = await this.findLog(header.id)
    if (existing !== undefined) {
      const existingDir = dirname(existing.currentPath)
      const sameDir = process.platform === 'win32'
        ? resolve(existingDir).toLowerCase() === resolve(targetDir).toLowerCase()
        : resolve(existingDir) === resolve(targetDir)
      if (!sameDir) throw new SessionAlreadyExistsError(header.id)
    }
    return this.acquireLease(header.id, header.cwd)
  }

  // --- materialization / append / repair (file mechanics) ---

  /** Atomically write the header line + first batch (temp-write, fsync, publish). */
  private async materialize(
    meta: SessionHeader,
    inheritedEventCount: SessionLogOffsetType,
    events: readonly SessionEvent[],
    publication?: RewritePublication,
  ): Promise<void> {
    const project = projectDir(this.root, meta.cwd)
    const dir = sessionDir(this.root, meta.cwd, meta.id)
    const finalPath = logPath(this.root, meta.cwd, meta.id, this.compression)
    await this.rejectOppositeArtifact(meta.cwd, meta.id)
    const lock = await SessionWriteLease.acquireMaterialization(this.root, meta.id, publication?.signal)
    try {
      // Check uniqueness across ALL project directories while holding the root+id lock.
      if (await this.findLog(meta.id, publication?.signal) !== undefined) {
        throw new SessionAlreadyExistsError(meta.id)
      }
      const content = await this.encodeMaterialization(meta, inheritedEventCount, events, publication)
      /* v8 ignore next -- native Windows coverage exercises this platform dispatch; Linux covers the POSIX peer */
      if (process.platform === 'win32') {
        await this.materializeWin32(project, dir, finalPath, meta.id, content, publication)
      } else {
        await this.materializePosix(project, dir, finalPath, meta.id, content, publication)
      }
    } finally {
      await lock.release()
    }
  }

  /* v8 ignore start -- Windows uses the Win32 durable-publish path; POSIX coverage exercises this peer. */
  private async materializePosix(
    project: string,
    dir: string,
    finalPath: string,
    id: SessionId,
    content: Buffer | string,
    publication?: RewritePublication,
  ): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    await this.syncDirPosix(dirname(this.root))
    await mkdir(project, { recursive: true, mode: 0o700 })
    await this.syncDirPosix(this.root)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await this.syncDirPosix(project)
    await this.rejectExistingLog(finalPath, id)
    publication?.signal?.throwIfAborted()
    const tmp = await this.writeSyncedTempFile(finalPath, content)
    // Publish via link()+unlink(), NOT rename(): link fails with EEXIST if the
    // final path already exists, so two processes materializing the same id
    // concurrently cannot clobber each other. rename() would silently overwrite.
    try {
      publication?.signal?.throwIfAborted()
      await link(tmp, finalPath)
    } catch (error) {
      await this.removeFailedStage(tmp, error)
      throw error
    }
    this.markPublished(id, publication)
    try {
      await this.syncPublication(dir, id, publication)
    } finally {
      // 仅清理多余的硬链接；清理失败不改变最终路径已发布的事实，也不能掩盖同步错误。
      await rm(tmp, { force: true }).catch(() => undefined)
    }
  }
  /* v8 ignore stop */

  /* v8 ignore start -- native Windows coverage exercises this integration path */
  private async materializeWin32(
    project: string,
    dir: string,
    finalPath: string,
    id: SessionId,
    content: Buffer | string,
    publication?: RewritePublication,
  ): Promise<void> {
    await ensureDurableDirectoryWin32(this.root)
    await ensureDurableDirectoryWin32(project)
    await ensureDurableDirectoryWin32(dir)
    await this.rejectExistingLog(finalPath, id)
    publication?.signal?.throwIfAborted()
    const tmp = await this.writeSyncedTempFile(finalPath, content)
    try {
      publication?.signal?.throwIfAborted()
      await publishNewFileWin32(tmp, finalPath)
    } catch (error) {
      await this.removeFailedStage(tmp, error)
      throw error
    }
    this.markPublished(id, publication)
  }
  /* v8 ignore stop */

  private async rejectExistingLog(finalPath: string, id: SessionId): Promise<void> {
    // Never publish over an existing committed log: materialize is the first
    // write of a session the backend believes is new. A file here means a
    // different session shares this id on disk — reject loudly. (create already
    // guards the create path, so this is unreachable-in-practice TOCTOU
    // defense.)
    /* v8 ignore next 3 -- create guards collisions before materialize; this is a TOCTOU backstop */
    if (await this.resolveGenerationInDirectory(dirname(finalPath)) !== undefined) {
      throw new Error(`refusing to materialize "${id}": a log already exists on disk (open it instead)`)
    }
  }

  private async writeSyncedTempFile(finalPath: string, content: Buffer | string): Promise<string> {
    const tmp = `${finalPath}.${randomBytes(6).toString('hex')}.tmp`
    const handle = await open(tmp, 'wx', 0o600)
    try {
      await withFileHandle(handle, async (file) => {
        await file.writeFile(content)
        await file.sync()
      })
    } catch (error) {
      await this.removeFailedStage(tmp, error)
      throw error
    }
    return tmp
  }

  /** 仅在独占创建成功后清理本次临时文件，并保留原始失败。 */
  private async removeFailedStage(tmp: string, failure: unknown): Promise<void> {
    try {
      await rm(tmp, { force: true })
    } catch (cleanupError) {
      throw new AggregateError([failure, cleanupError], '日志写入失败，清理临时文件时也发生错误。')
    }
  }

  /** Encode the header and first batch without combining their frame boundaries. */
  private async encodeMaterialization(
    meta: SessionHeader,
    inheritedEventCount: SessionLogOffsetType,
    events: readonly SessionEvent[],
    publication?: RewritePublication,
  ): Promise<Buffer | string> {
    publication?.signal?.throwIfAborted()
    const header = JSON.stringify(toHeaderLine(meta, meta.isSeeded ? inheritedEventCount : undefined)) + '\n'
    const body = events.length === 0 ? '' : eventLines(events) + '\n'
    if (publication !== undefined) {
      // 单行可编码不代表拼接后的回合关系有效。替换前按重开时的规则严格校验完整候选日志。
      const scanner = new SessionLogScanner(Buffer.from(header), 'strict')
      scanner.write(Buffer.from(body))
      const candidate = scanner.finish()
      validateStoredEvents(candidate.meta, candidate.events, this.locate(meta))
      if (candidate.inheritedEventCount !== inheritedEventCount || candidate.events.length !== events.length) {
        throw new Error('重写后的继承边界或事件条数与候选日志不一致。')
      }
    }
    if (this.compression === 'none') return header + body
    const headerFrame = await compressZstdFrame(header)
    if (!body) return headerFrame
    const eventFrame = await compressZstdFrame(body)
    return Buffer.concat([headerFrame, eventFrame])
  }

  /** Encode one durable append batch in the configured physical representation. */
  private async encodeEventBatch(events: readonly SessionEvent[]): Promise<Buffer | string> {
    const body = eventLines(events) + '\n'
    return this.compression === 'zstd' ? compressZstdFrame(body) : body
  }

  /** fsync a POSIX directory so a just-created/renamed entry is crash-durable. */
  private syncDirPosix(dir: string): Promise<void> {
    return syncDirectory(dir, process.platform, { open })
  }

  /**
   * Append and fsync event lines. On a partial write or sync failure, restore the
   * previous size before rethrowing because the unchanged cursor will retry the
   * batch; leaving partial bytes would create duplicate sequence numbers.
   */
  private async appendLines(meta: SessionHeader, events: readonly SessionEvent[]): Promise<void> {
    const content = await this.encodeEventBatch(events)
    const path = logPath(this.root, meta.cwd, meta.id, this.compression)
    const handle = await open(path, 'a')
    let closed = false
    const closeAppendHandle = async (): Promise<void> => {
      if (closed) return
      closed = true
      await handle.close()
    }

    try {
      const { size: before } = await handle.stat()
      try {
        await handle.writeFile(content)
        await handle.sync()
      } catch (error) {
        try {
          await closeAppendHandle()
          await this.rollbackAppend(path, before)
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], `failed to roll back append to "${path}"`)
        }
        throw error
      }
    } finally {
      await closeAppendHandle()
    }
  }

  private async rollbackAppend(path: string, size: number): Promise<void> {
    const handle = await open(path, 'r+')
    try {
      await handle.truncate(size)
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  /** Decode only the header generation directly from an already-stable file snapshot. */
  private async readBufferHeaderGeneration(bytes: Buffer, expectedId: SessionId): Promise<number> {
    let headerBytes: Buffer
    if (this.compression === 'zstd') {
      const { frames } = scanZstdFrames(bytes, 1)
      const firstFrame = frames[0]
      if (firstFrame === undefined) {
        throw new SessionPersistenceCorruptionError(`会话「${expectedId}」缺少有效的日志头帧。`, {
          cause: new Error('empty or header-less Zstandard session log'),
        })
      }
      headerBytes = await decompressZstdFrame(bytes.subarray(firstFrame.start, firstFrame.end))
      assertIndependentHeaderFrame(headerBytes)
    } else {
      const headerEnd = bytes.indexOf(0x0A)
      if (headerEnd === -1) {
        throw new SessionPersistenceCorruptionError(`会话「${expectedId}」缺少有效的日志头。`, {
          cause: new Error('empty or header-less session log'),
        })
      }
      headerBytes = bytes.subarray(0, headerEnd + 1)
    }
    const header = new SessionLogScanner(headerBytes, 'strict').finish().meta
    return header.truncationGeneration ?? 0
  }

  /** Atomically replace a torn tail with its valid prefix, recovered events, and the pending batch. */
  private async repairAndAppend(
    meta: SessionHeader,
    repair: TornTailRepair,
    events: readonly SessionEvent[],
  ): Promise<void> {
    const path = logPath(this.root, meta.cwd, meta.id, this.compression)
    const source = await readStableJsonlFile(path)
    if (!Number.isSafeInteger(repair.truncateTo) || repair.truncateTo <= 0 || repair.truncateTo > source.bytes.byteLength) {
      throw new RangeError(`会话「${meta.id}」的残尾修复偏移 ${repair.truncateTo} 超出当前日志长度 ${source.bytes.byteLength}`)
    }
    const expectedGeneration = meta.truncationGeneration ?? 0
    const actualGeneration = await this.readBufferHeaderGeneration(source.bytes, meta.id)
    if (actualGeneration !== expectedGeneration) {
      throw new SessionTruncationConflictError(meta.id, expectedGeneration, actualGeneration)
    }
    const suffix = repair.recoveredTail.length === 0 ? events : repair.recoveredTail.concat(events)
    const encoded = await this.encodeEventBatch(suffix)
    const candidate = Buffer.concat([
      source.bytes.subarray(0, repair.truncateTo),
      typeof encoded === 'string' ? Buffer.from(encoded) : encoded,
    ])
    await this.replaceStoredLog(path, meta.id, candidate, source.identity, {
      generation: expectedGeneration,
      signal: undefined,
    })
  }

  /** Truncate the log file to `offset` bytes and fsync (discard the crash tail). */
  private async repair(meta: SessionHeader, offset: number): Promise<void> {
    const path = logPath(this.root, meta.cwd, meta.id, this.compression)
    await truncate(path, offset)
    const handle = await open(path, 'r+')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

}

/** JSONL persistence plugin label. */
export const name = 'session-persistence-jsonl'

/** Loader schema for the backend's root, physical encoding, and listing concurrency. */
export const Config: z<Config> = z.object({
  root: z.string().required(),
  compression: JsonlCompressionSchema,
  listConcurrency: z.natural().min(1).default(DEFAULT_LIST_CONCURRENCY),
})

/**
 * Mount persistence with live routing and handles retained through the
 * consumer unloads triggered by removing this provider. Consumers must own
 * cleanup in their injecting scope; concurrent root disposal is not ordered.
 * @param ctx - the owning plugin context.
 * @param config - the storage root, physical encoding, and listing concurrency.
 * @returns resolves when the service is ready.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  let service!: Fiber
  // Keep this generator synchronous so thenable disposers are registered as functions, not awaited.
  ctx.effect(function* () {
    const tracker = new JsonlBackendTracker(name)
    yield tracker.install(ctx)
    service = ctx.plugin({
      name: 'session-persistence-jsonl-service',
      apply(serviceCtx: Context) {
        new JsonlSessionPersistence(serviceCtx, config, tracker)
      },
    })
    yield service.dispose
  }, 'session-persistence-jsonl resources')
  await service.await()
}
