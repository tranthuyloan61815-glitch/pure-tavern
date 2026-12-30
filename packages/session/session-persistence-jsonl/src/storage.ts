/**
 * The JSONL provider's session storage runtime: its concrete write/read
 * handle with a per-handle mutation chain and a routed live write-behind
 * buffer, the in-process bookkeeping that enforces one active writer per
 * session id, and the backend's live event routing and teardown. Deliberately
 * provider-local: the persistence seam exposes only the service and handle
 * contracts, and the shared contract suites pin equivalent observable
 * behavior across providers.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import { errorChain } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import {
  assertContiguous,
  SessionAlreadyExistsError,
  materializeAppendBatch,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionOwnershipLostError,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  SessionReadOnlyError,
  SessionRewriteUncertainError,
  SessionTruncationConflictError,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionAccess,
  SessionHandle,
  SessionHandleAppendOptions,
  SessionHandleFlushOptions,
  SessionHandleReadOptions,
  SessionHandleReadResult,
  SessionHandleTruncateOptions,
  SessionHandleTruncateResult,
} from '@deepseek-ai/dsh-session-persistence'
import type { SessionWriteLease } from './lease.ts'

/** Maximum intentional wait before a routed live session batch starts writing. */
export const LIVE_WRITE_BATCH_MAX_DELAY_MS = 200

/** 待原子发布的残尾修复：从有效前缀字节偏移起补回已恢复记录与新批次。 */
export interface TornTailRepair {
  readonly truncateTo: number
  readonly recoveredTail: readonly SessionEvent[]
}

/** The file-storage primitives the handle drives on its owning service. */
export interface JsonlHandleStorage {
  /** Append encoded lines; `isMaterialized` selects create-vs-extend publication, `repair` atomically replaces a torn tail. */
  persistBatch(
    header: SessionHeader,
    events: readonly SessionEvent[],
    isMaterialized: boolean,
    inheritedEventCount: SessionLogOffset,
    repair?: TornTailRepair,
  ): Promise<void>
  /** Materialize the header-only artifact for an explicitly flushed empty session. */
  persistHeader(header: SessionHeader, inheritedEventCount: SessionLogOffset): Promise<void>
  /** Truncate a torn physical tail before the first new append lands. */
  truncateTornTail(header: SessionHeader, truncateTo: number): Promise<void>
  /** 持锁时读取目标日志头，确认追加或尾部修复仍使用同一代游标。 */
  readWriteGeneration(header: SessionHeader): Promise<number>
  /** Resolve the current-generation artifact path, or `undefined` when absent. */
  resolveCurrentLog(id: SessionId, signal?: AbortSignal): Promise<string | undefined>
  /** 从同一物理快照读取事件、日志头和继承边界。 */
  readStoredLogSnapshot(
    path: string,
    expectedId: SessionId,
    signal?: AbortSignal,
  ): Promise<SessionHandleReadResult & { readonly header: SessionHeader; readonly inheritedEventCount: SessionLogOffset }>
  /** Whether the id is still a created-but-unmaterialized session here. */
  hasPendingSession(id: SessionId): boolean
  /** Acquire the session's cross-process write lock in its artifact directory. */
  acquireWriteLease(header: SessionHeader): Promise<SessionWriteLease>
  /** Drop the handle's bookkeeping on close. */
  releaseHandle(handle: JsonlSessionHandle, materialized: boolean): void
  /** 在单写锁内把保留前缀与替换事件作为同一代日志发布。 */
  rewriteStoredLog(
    header: SessionHeader,
    retainedCount: number,
    replacementEvents: readonly SessionEvent[],
    inheritedEventCount: SessionLogOffset,
    options?: {
      readonly isMaterialized: boolean
      readonly bufferedEvents?: readonly SessionEvent[]
      readonly expectedGeneration?: number
      readonly signal?: AbortSignal
    },
  ): Promise<SessionHandleTruncateResult & { readonly header: SessionHeader; readonly inheritedEventCount: SessionLogOffset }>
}

/** Mutable per-handle log state; a write handle is its session's single mutator. */
export interface StorageHandleState {
  /** The stored next-seq (the logical end this handle knows). */
  cursor: number
  /** Whether the session has a durable artifact yet. */
  materialized: boolean
  /** Torn-tail truncation point, consumed by the first new append. */
  tornTruncateTo?: number | undefined
  /** Complete events recovered from the torn final frame; the first mutation rewrites them durably. */
  recoveredTail?: SessionEvent[] | undefined
  /** Exact fork-inherited prefix length stored with the log; `0` when unseeded. */
  inheritedEventCount: SessionLogOffset
  /** The validated stored prefix from a write open, served to reads until the first append. */
  primed?: SessionHandleReadResult | undefined
}

/**
 * 每个句柄串行处理追加、实时缓冲排空与重写。读取只允许在日志头代次递增时缩短已观察到的前缀。
 */
export class JsonlSessionHandle implements SessionHandle {
  private chain: Promise<unknown> = Promise.resolve()
  private closing: Promise<void> | undefined
  private observedLength = 0
  /** Routed live events awaiting their batching deadline (persistence-owned copies). */
  private buffered: SessionEvent[] = []
  private batchTimer: ReturnType<typeof setTimeout> | undefined
  private batchWindow: { deadline: number; report: (error: unknown) => void } | undefined
  /** Set when a drain failed; the automatic timer stays quiet until the next drain. */
  private drainPaused = false
  private draining: Promise<void> | undefined
  private invalidated: SessionRewriteUncertainError | SessionTruncationConflictError | SessionOwnershipLostError | undefined
  /** 关闭开始后仍接收在途事件，最后一次排空结束后才封闭入口。 */
  private liveClosed = false

  constructor(
    private readonly storage: JsonlHandleStorage,
    readonly id: SessionId,
    private snapshotHeader: SessionHeader,
    readonly access: SessionAccess,
    private readonly state: StorageHandleState,
    /** The cross-process write lock; a create handle acquires it lazily at first materialization. */
    private lease?: SessionWriteLease,
  ) {}

  /** 只公开最近一次确认的日志头；发布结果不确定时必须重新打开句柄。 */
  get header(): SessionHeader {
    this.assertCertain()
    return this.snapshotHeader
  }

  /** 最近成功读取或发布的物理快照代次。 */
  get generation(): number {
    return this.header.truncationGeneration ?? 0
  }

  /** Exact fork-inherited prefix length stored with this session's log. */
  get inheritedEventCount(): SessionLogOffset {
    this.assertCertain()
    return this.state.inheritedEventCount
  }

  /**
   * Read a slice of the valid contiguous logical log; see the seam contract.
   * @param offset - first logical seq to include (default 0).
   * @param length - maximum events returned (default: the rest).
   * @param options - optional cancellation.
   * @returns a slice carrying the aliasing state established by its producer.
   */
  async read(offset = 0, length = Number.MAX_SAFE_INTEGER, options?: SessionHandleReadOptions): Promise<SessionHandleReadResult> {
    // Closed-handle refusal precedes argument validation: a closed handle
    // rejects SessionHandleClosedError regardless of the arguments.
    this.assertOpen('read')
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new TypeError(`read offset must be a non-negative safe integer, got ${String(offset)}`)
    }
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new TypeError(`read length must be a non-negative safe integer, got ${String(length)}`)
    }
    options?.signal?.throwIfAborted()
    let result: SessionHandleReadResult
    const primed = this.state.primed
    if (primed !== undefined) {
      if (this.access === 'write') {
        result = this.readPrimed(primed, offset, length)
      } else {
        const currentPath = await this.storage.resolveCurrentLog(this.id, options?.signal)
        if (currentPath === undefined) {
          result = this.readPrimed(primed, offset, length)
        } else {
          result = await this.readCurrent(currentPath, offset, length, options?.signal)
        }
      }
    } else if (this.access === 'write' && !this.state.materialized) {
      result = { eventState: 'detached', events: [] }
    } else {
      const currentPath = await this.storage.resolveCurrentLog(this.id, options?.signal)
      if (currentPath !== undefined) {
        result = await this.readCurrent(currentPath, offset, length, options?.signal)
      } else if (this.storage.hasPendingSession(this.id)) {
        result = { eventState: 'detached', events: [] }
      } else {
        throw new SessionPersistenceNotFoundError(this.id)
      }
    }
    return result
  }

  /** Read one slice from the prepared historical prefix retained by this handle. */
  private readPrimed(source: SessionHandleReadResult, offset: number, length: number): SessionHandleReadResult {
    this.observedLength = Math.max(this.observedLength, source.events.length)
    return { eventState: source.eventState, events: source.events.slice(offset, offset + length) }
  }

  /** Read one current physical generation and enforce this handle's monotonic view. */
  private async readCurrent(
    path: string,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<SessionHandleReadResult> {
    const source = await this.storage.readStoredLogSnapshot(path, this.id, signal)
    const generation = source.header.truncationGeneration ?? 0
    const observed = this.generation
    // 写句柄的游标只随自己的提交推进，不能通过并行读取把旧游标绑定到新代次。
    if (generation < observed || (this.access === 'write' && generation !== observed)) {
      throw new SessionTruncationConflictError(this.id, observed, generation)
    }
    if (generation === observed && source.events.length < this.observedLength) {
      throw new Error(
        `session "${this.id}": stored log shrank below a previously observed prefix (${source.events.length} < ${this.observedLength})`,
      )
    }
    this.snapshotHeader = source.header
    this.state.inheritedEventCount = source.inheritedEventCount
    this.state.primed = undefined
    this.observedLength = source.events.length
    return {
      eventState: source.eventState,
      events: source.events.slice(offset, offset + length),
    }
  }

  /**
   * Durably append a contiguous batch; see the seam contract.
   * @param events - the contiguous batch in seq order.
   * @param options - optional cancellation observed before the write starts.
   */
  async append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void> {
    this.assertOpen('append')
    // Validate and deep-snapshot the batch HERE, before queueing behind the
    // chain, so the checked value is exactly the value persisted.
    const batch = materializeAppendBatch(events)
    return this.run('append', async () => {
      options?.signal?.throwIfAborted()
      await this.persistContiguous(batch)
    })
  }

  /**
   * Durability barrier; materializes the artifact when nothing has been
   * appended yet, so an explicitly flushed empty session survives this process.
   * @param options - optional cancellation observed before the barrier starts.
   */
  flush(options?: SessionHandleFlushOptions): Promise<void> {
    return this.run('flush', async () => {
      options?.signal?.throwIfAborted()
      if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'flush')
      if (this.state.materialized) return // appends are durable on resolution
      await this.ensureLease()
      await this.storage.persistHeader(this.header, this.state.inheritedEventCount)
      this.state.materialized = true
    })
  }

  /**
   * 截断等价于将保留前缀后的内容替换为空。
   * @param retainedCount - 保留的事件条数。
   * @param options - 期望代次和提交前取消信号。
   * @returns 落盘后的代次和日志长度。
   */
  truncateTo(retainedCount: number, options?: SessionHandleTruncateOptions): Promise<SessionHandleTruncateResult> {
    return this.rewrite('truncateTo', retainedCount, [], options)
  }

  /**
   * 原子提交保留前缀和新的连续后缀。调用方代次过期可重试；磁盘换代、失去写锁或发布结果不确定时必须重开。
   * @param retainedCount - 保留的前缀长度。
   * @param replacementEvents - 从保留位置起连续编号的替换事件。
   * @param options - 期望代次和提交前取消信号。
   * @returns 落盘后的代次和日志长度，包含替换事件。
   */
  rewriteFrom(
    retainedCount: number,
    replacementEvents: readonly SessionEvent[],
    options?: SessionHandleTruncateOptions,
  ): Promise<SessionHandleTruncateResult> {
    return this.rewrite('rewriteFrom', retainedCount, replacementEvents, options)
  }

  private async rewrite(
    operation: 'truncateTo' | 'rewriteFrom',
    retainedCount: number,
    replacementEvents: readonly SessionEvent[],
    options?: SessionHandleTruncateOptions,
  ): Promise<SessionHandleTruncateResult> {
    this.assertOpen(operation)
    if (!Number.isSafeInteger(retainedCount) || retainedCount < 0 || Object.is(retainedCount, -0)) {
      throw new RangeError(`${operation} 的保留条数必须是非负安全整数，实际为 ${String(retainedCount)}`)
    }
    // 入队前固定调用方传入的事件；排到队首时才确定当前代次和实时缓冲前缀。
    const batch = materializeAppendBatch(replacementEvents)
    const { expectedGeneration, signal } = options ?? {}
    return this.run(operation, async () => {
      signal?.throwIfAborted()
      if (this.access !== 'write') throw new SessionReadOnlyError(this.id, operation)
      if (expectedGeneration !== undefined && expectedGeneration !== this.generation) {
        throw new SessionTruncationConflictError(this.id, expectedGeneration, this.generation)
      }
      assertContiguous(this.id, batch, retainedCount)
      if (retainedCount > this.state.cursor + this.buffered.length) {
        throw new RangeError(`会话「${this.id}」的 ${operation} 保留条数 ${retainedCount} 超出当前日志长度`)
      }

      const bufferedEvents = this.buffered
      this.buffered = []
      const previousWindow = this.batchWindow
      const wasPaused = this.drainPaused
      this.cancelBatchTimer()
      this.batchWindow = undefined
      this.drainPaused = true
      try {
        await this.ensureLease()
        const result = await this.storage.rewriteStoredLog(this.header, retainedCount, batch, this.inheritedEventCount, {
          isMaterialized: this.state.materialized,
          bufferedEvents,
          expectedGeneration: this.generation,
          ...(signal === undefined ? {} : { signal }),
        })
        // 在途事件可能来自被截去的后缀。只接续从新游标开始的连续事件，不能让旧序号堵住队首。
        let next = result.retainedCount
        this.buffered = this.buffered.filter((event) => {
          if (event.seq !== next) return false
          next += 1
          return true
        })
        if (this.buffered.length === 0) this.batchWindow = undefined
        this.snapshotHeader = result.header
        this.state.inheritedEventCount = result.inheritedEventCount
        this.state.cursor = result.retainedCount
        this.state.materialized = true
        this.state.primed = undefined
        this.state.tornTruncateTo = undefined
        this.state.recoveredTail = undefined
        this.observedLength = result.retainedCount
        this.drainPaused = false
        return { generation: result.generation, retainedCount: result.retainedCount }
      } catch (error) {
        if (error instanceof SessionRewriteUncertainError || error instanceof SessionTruncationConflictError
          || error instanceof SessionOwnershipLostError) {
          // 调用方的代次已在换队前核对；存储层的代次冲突意味着当前游标已经失效。
          this.invalidated = error
        } else {
          this.buffered = bufferedEvents.concat(this.buffered)
          this.drainPaused = wasPaused
          this.batchWindow = previousWindow ?? this.batchWindow
        }
        throw error
      } finally {
        this.scheduleBatch()
      }
    })
  }

  /**
   * Release the handle; see the seam contract. Idempotent and uncancellable.
   * A write handle first drains its routed live buffer through the still-open
   * storage, so backend teardown loses nothing regardless of which fiber
   * unwinds first; a drain or lock-release failure still frees the in-process
   * claim, then rejects — both failures together reject as one
   * `AggregateError`.
   * @returns settlement of the release.
   */
  close(): Promise<void> {
    return this.closing ??= (async () => {
      let drainFailure: unknown
      // Producers on other fibers may still publish while close waits for
      // in-flight mutations (root disposal is concurrent), so drain again
      // until a full pass leaves the routed buffer empty. The chain never
      // rejects because run() swallows each operation's rejection after its
      // caller observed it.
      while (this.invalidated === undefined) {
        try {
          await this.drainLive()
        } catch (error: unknown) {
          drainFailure = error
          break
        }
        await this.chain
        if (this.buffered.length === 0) break
      }
      // 最后一次检查与停止接收之间不能让出执行权。释放写锁期间，路由表仍持有本句柄。
      this.liveClosed = true
      this.cancelBatchTimer()
      await this.chain
      // Free the in-process claim no matter how the kernel-lock release
      // fares: a skipped releaseHandle would wedge the id in this process
      // behind a lock the kernel may already have dropped.
      const failures: Error[] = []
      if (drainFailure !== undefined) {
        failures.push(drainFailure instanceof Error ? drainFailure : new Error(errorChain(drainFailure)))
      }
      try {
        await this.lease?.release()
      } catch (releaseFailure: unknown) {
        /* v8 ignore next -- lock releases reject with Error */
        failures.push(releaseFailure instanceof Error ? releaseFailure : new Error(errorChain(releaseFailure)))
      }
      this.storage.releaseHandle(this, this.state.materialized)
      if (failures.length > 1) {
        throw new AggregateError(failures, `session "${this.id}": close failed to drain and to release its write lock`)
      }
      if (failures[0] !== undefined) throw failures[0]
    })()
  }

  /** `await using` support: delegates to {@link close}. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  /**
   * 在首个实时事件到达时启动写入计时。句柄失效或完成最终排空后拒收事件并报告原因。
   * @param event - 实时事件，入队时由持久化层复制。
   * @param reportBackgroundFailure - 报告事件拒收或后台排空失败；普通排空失败会保留缓冲供显式重试。
   */
  enqueueLive(event: SessionEvent, reportBackgroundFailure: (error: unknown) => void): void {
    if (this.liveClosed || this.invalidated !== undefined) {
      reportBackgroundFailure(this.invalidated ?? new SessionHandleClosedError(this.id, 'enqueueLive'))
      return
    }
    this.buffered.push(structuredClone(event))
    this.batchWindow ??= { deadline: Date.now() + LIVE_WRITE_BATCH_MAX_DELAY_MS, report: reportBackgroundFailure }
    this.scheduleBatch()
  }

  private scheduleBatch(): void {
    if (this.liveClosed || this.invalidated !== undefined) return
    const window = this.batchWindow
    if (window === undefined || this.batchTimer !== undefined || this.drainPaused || this.draining !== undefined) return
    this.batchTimer = setTimeout(() => {
      this.batchTimer = undefined
      this.drainLive().catch(window.report)
    }, Math.max(0, window.deadline - Date.now()))
  }

  private cancelBatchTimer(): void {
    if (this.batchTimer === undefined) return
    clearTimeout(this.batchTimer)
    this.batchTimer = undefined
  }

  /**
   * Durably drain the routed live buffer through the mutation chain;
   * concurrent callers join one drain, and a failure retains the batch in
   * order so `session/flush` can retry and reject loudly.
   */
  drainLive(): Promise<void> {
    if (this.liveClosed) return Promise.reject(new SessionHandleClosedError(this.id, 'drainLive'))
    return this.draining ??= this.drainBuffered().finally(() => {
      this.draining = undefined
      this.scheduleBatch()
    })
  }

  private async drainBuffered(): Promise<void> {
    this.cancelBatchTimer()
    // 即便当前缓冲为空，也要等排在前面的重写确认结果。
    do {
      await this.enqueueChain(async () => {
        // 前面的重写可能已经提交整个缓冲。只排空轮到本次操作时仍待写入的事件。
        if (this.buffered.length === 0) return
        this.batchWindow = undefined
        this.drainPaused = false
        const batch = this.buffered.splice(0)
        try {
          await this.persistContiguous(materializeAppendBatch(batch))
        } catch (error: unknown) {
          this.buffered = batch.concat(this.buffered)
          this.drainPaused = true
          throw error
        }
      })
    } while (this.buffered.length > 0)
  }

  /** The shared durable-append body: contiguity, ownership, torn-tail repair, storage write, state advance. */
  private async persistContiguous(batch: readonly SessionEvent[]): Promise<void> {
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'append')
    if (batch.length === 0) return
    await this.ensureLease()
    assertContiguous(this.id, batch, this.state.cursor)
    // Commit any pending torn-tail repair together with the new batch in one
    // atomic replacement so a writeback failure never truncates recovered
    // records away from disk. Clear the repair state only after it lands.
    if (this.state.tornTruncateTo === undefined && this.state.recoveredTail !== undefined && this.state.recoveredTail.length > 0) {
      throw new Error(`session "${this.id}": recovered tail has no torn-tail truncation offset`)
    }
    const repair: TornTailRepair | undefined = this.state.tornTruncateTo === undefined
      ? undefined
      : {
        truncateTo: this.state.tornTruncateTo,
        recoveredTail: this.state.recoveredTail ?? [],
      }
    try {
      await this.storage.persistBatch(this.header, batch, this.state.materialized, this.state.inheritedEventCount, repair)
    } catch (error) {
      if (error instanceof SessionRewriteUncertainError || error instanceof SessionTruncationConflictError
        || error instanceof SessionOwnershipLostError) {
        this.invalidated = error
        this.cancelBatchTimer()
      }
      throw error
    }
    this.state.tornTruncateTo = undefined
    this.state.recoveredTail = undefined
    this.state.materialized = true
    this.state.cursor += batch.length
    this.state.primed = undefined
    this.observedLength = this.state.cursor
  }

  /**
   * Hold the cross-process write lock before this session's first durable
   * write. An open write handle holds it from construction; a create handle
   * acquires it here — immediately before the first log bytes publish — and
   * keeps it through close even when materialization then fails, so a
   * materializing session stays exclusively owned across retries.
   */
  private async ensureLease(): Promise<void> {
    this.lease ??= await this.storage.acquireWriteLease(this.header)
  }

  /** 排队中的排空和显式写入都必须在执行时检查前一次重写的结果。 */
  private enqueueChain<T>(op: () => Promise<T>): Promise<T> {
    const next = this.chain.then(() => {
      this.assertCertain()
      return op()
    })
    this.chain = next.then(() => undefined, () => undefined)
    return next
  }

  /** Serialize one public mutating operation onto this handle's chain. */
  private async run<T>(operation: string, op: () => Promise<T>): Promise<T> {
    this.assertOpen(operation)
    return this.enqueueChain(() => {
      this.assertOpen(operation)
      return op()
    })
  }

  private assertOpen(operation: string): void {
    if (this.closing !== undefined) throw new SessionHandleClosedError(this.id, operation)
    this.assertCertain()
  }

  private assertCertain(): void {
    if (this.invalidated !== undefined) throw this.invalidated
  }
}

/** One created-but-unmaterialized session tracked in this process only. */
export interface PendingSession {
  readonly header: SessionHeader
  readonly revision: SessionPersistenceRevision
  /** Exact fork-inherited prefix length supplied at create. */
  readonly inheritedEventCount: SessionLogOffset
}

/**
 * The JSONL backend's in-process bookkeeping: the single active writer per
 * session id (doubling as the live event router), the open-handle set the
 * teardown sweep closes, and the created-but-unmaterialized sessions this
 * process can already observe.
 */
export class JsonlBackendTracker {
  /** Every open handle; teardown closes what remains. */
  readonly openHandles = new Set<SessionHandle>()
  /** `null` marks a claim whose handle is still being constructed. */
  private readonly writers = new Map<SessionId, JsonlSessionHandle | null>()
  private readonly pending = new Map<SessionId, PendingSession>()
  private counter = 0

  /** @param name - backend label used in in-memory revision tokens and teardown errors. */
  constructor(private readonly name: string) {}

  /**
   * Claim write ownership and record the created session as pending, making
   * it observable to this process before it materializes. Before
   * materialization this registration is the only guard — session ids do not
   * collide across processes, and no durable artifact exists for another
   * process to open; the handle takes the cross-process lock at its first
   * materializing write.
   * @param header - the validated detached header.
   * @param inheritedEventCount - the exact fork-inherited prefix length.
   * @throws {SessionAlreadyExistsError} when a concurrent create or an open
   *   write handle holds the id — for create, the duplicate is the fact.
   */
  registerCreated(header: SessionHeader, inheritedEventCount: SessionLogOffset): void {
    if (this.writers.has(header.id)) throw new SessionAlreadyExistsError(header.id)
    this.writers.set(header.id, null)
    this.pending.set(header.id, {
      header,
      revision: SessionPersistenceRevision(`memory:${this.name}:${++this.counter}`),
      inheritedEventCount,
    })
  }

  /**
   * Claim write ownership for an existing session.
   * @param id - the session to claim.
   * @throws {SessionAlreadyOwnedError} when an active write handle exists.
   */
  claimWrite(id: SessionId): void {
    if (this.writers.has(id)) throw new SessionAlreadyOwnedError(id)
    this.writers.set(id, null)
  }

  /**
   * Roll a failed write open back.
   * @param id - the session whose claim is dropped.
   */
  releaseClaim(id: SessionId): void {
    this.writers.delete(id)
  }

  /**
   * The pending entry for a created-but-unmaterialized session, if any.
   * @param id - the session to look up.
   * @returns the pending header and in-memory revision.
   */
  pendingOf(id: SessionId): PendingSession | undefined {
    return this.pending.get(id)
  }

  /**
   * Whether this process still tracks a created-but-unmaterialized session.
   * @param id - the session to test.
   * @returns true while the pending entry exists.
   */
  hasPending(id: SessionId): boolean {
    return this.pending.has(id)
  }

  /**
   * Iterate the pending sessions for listing.
   * @returns the pending entries, keyed by session id.
   */
  pendingEntries(): IterableIterator<[SessionId, PendingSession]> {
    return this.pending.entries()
  }

  /**
   * Drop a pending entry once the session materialized durably.
   * @param id - the session that reached durable storage.
   */
  materialized(id: SessionId): void {
    this.pending.delete(id)
  }

  /**
   * Track one open handle for teardown and, for a write handle, bind it as
   * the session's live event route.
   * @param handle - the just-constructed handle.
   * @returns the same handle, for construction-site chaining.
   */
  adopt(handle: JsonlSessionHandle): JsonlSessionHandle {
    this.openHandles.add(handle)
    if (handle.access === 'write') this.writers.set(handle.id, handle)
    return handle
  }

  /**
   * Release one handle's bookkeeping on close. A write handle drops its
   * ownership claim; a creator that never materialized leaves nothing behind —
   * the session never existed.
   * @param handle - the closing handle.
   * @param materialized - whether the session reached durable storage.
   */
  release(handle: JsonlSessionHandle, materialized: boolean): void {
    this.openHandles.delete(handle)
    if (handle.access !== 'write') return
    this.writers.delete(handle.id)
    if (!materialized) this.pending.delete(handle.id)
  }

  /**
   * Drain and flush every active write handle — the service-wide durability
   * barrier behind `SessionPersistence.flush`.
   * @throws {AggregateError} naming each session whose flush failed; the
   *   remaining handles still flush.
   */
  async flushAll(): Promise<void> {
    const errors: unknown[] = []
    for (const writer of [...this.writers.values()]) {
      if (writer === null) continue // a claim mid-construction routes nothing yet
      try {
        await writer.drainLive()
        await writer.flush()
      } catch (error: unknown) {
        // A handle closed during the sweep counts as flushed: close itself
        // drained the routed buffer durably before refusing this flush.
        if (error instanceof SessionHandleClosedError) continue
        errors.push(error)
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, `${this.name} flush failed`)
  }

  /**
   * Install the backend's live session routing and teardown. Persistence
   * enforces one active write handle per id, so the listeners route published
   * sessions' events by id; the teardown effect closes every open handle —
   * close drains the routed buffer — and aggregates failures. This provider
   * owns no separate storage connection, so closing handles is the complete
   * teardown. The returned effect removes listeners before closing handles.
   * @param ctx - the backend's resource-owning context.
   * @returns the disposer to run after persistence consumers finish unloading.
   */
  install(ctx: Context): () => Promise<void> {
    const { writers, openHandles, name } = this
    return ctx.effect(function* () {
      yield async () => {
        const errors: unknown[] = []
        for (const handle of [...openHandles]) {
          try {
            await handle.close()
          } catch (error: unknown) {
            errors.push(error)
          }
        }
        if (errors.length > 0) throw new AggregateError(errors, `${name} dispose failed`)
      }
      yield ctx.on('session/event', (session: Session, event) => {
        writers.get(session.id)?.enqueueLive(event, (error) => {
          if (error instanceof SessionRewriteUncertainError || error instanceof SessionTruncationConflictError
            || error instanceof SessionOwnershipLostError || error instanceof SessionHandleClosedError) {
            ctx.logger.warn(`会话「${session.id}」已停止接收实时事件：${error.message}`)
            return
          }
          ctx.logger.warn(
            `session-persistence: background write for session "${session.id}" failed (buffered events retained): ${String(error)}`,
          )
        })
      })
      yield ctx.on('session/flush', (session: Session) => {
        const writer = writers.get(session.id)
        if (writer === null || writer === undefined) return undefined
        return (async () => {
          await writer.drainLive()
          await writer.flush()
        })()
      })
      yield ctx.on('session/disposed', (session: Session) => {
        const writer = writers.get(session.id)
        if (writer === null || writer === undefined) return
        writer.close().catch((error: unknown) => {
          ctx.logger.warn(`session-persistence: final drain for session "${session.id}" failed: ${String(error)}`)
        })
      })
    }, `${this.name} live routing and open handles`)
  }
}
