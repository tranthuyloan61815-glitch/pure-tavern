/**
 * The per-session storage handle: one open channel onto a stored session's
 * append-only event log, returned by `SessionPersistence.create`/`open`.
 * @module @deepseek-ai/dsh-session-persistence/handle
 */

import type { SessionEvent, SessionHeader, SessionId, SessionLogOffset, SessionSeedEventState } from '@deepseek-ai/dsh-session'

/**
 * Log access granted by an open. `write` is read-write: the session's single
 * mutator, which also reads its own log. `read` only observes — it never
 * takes ownership and works while another handle or process holds `write`.
 */
export type SessionAccess = 'read' | 'write'

/** Options for {@link SessionHandle.read}. */
export interface SessionHandleReadOptions {
  /** Optional cancellation for backend read work. */
  readonly signal?: AbortSignal
}

/** One persistence event slice returned by {@link SessionHandle.read}. */
export interface SessionHandleReadResult {
  /**
   * Whether event values are exclusively owned or shared only after deep
   * freezing. Slicing preserves the producer's state even when no events remain.
   */
  readonly eventState: SessionSeedEventState
  /** Event values in a caller-owned outer array. */
  readonly events: readonly SessionEvent[]
}

/** Options for {@link SessionHandle.append}. */
export interface SessionHandleAppendOptions {
  /** Optional cancellation observed before the write starts. */
  readonly signal?: AbortSignal
}

/** Options for {@link SessionHandle.flush}. */
export interface SessionHandleFlushOptions {
  /** Optional cancellation observed before the barrier starts. */
  readonly signal?: AbortSignal
}

/** {@link SessionHandle.truncateTo} 与 {@link SessionHandle.rewriteFrom} 共用的提交条件。 */
export interface SessionHandleTruncateOptions {
  /** 期望的当前持久化 Generation/Epoch，若不一致则抛 SessionTruncationConflictError。 */
  readonly expectedGeneration?: number
  /** 提交前可取消；日志替换后仍须完成持久化确认。 */
  readonly signal?: AbortSignal
}

/** 截断或原子替换成功提交后的日志状态。 */
export interface SessionHandleTruncateResult {
  /** 提交后的最新物理代次。 */
  readonly generation: number
  /** 提交后包含替换事件的逻辑事件总数（后续追加从该 seq 起写）。 */
  readonly retainedCount: number
}

/**
 * 单一所有者持有的会话日志句柄。写句柄可读到自己的成功写入。关闭不可取消且幂等，
 * `Symbol.asyncDispose` 委托给 `close()`；关闭后其他操作均以 `SessionHandleClosedError` 拒绝。
 *
 * 同一代次内，读取不能退回到之前已观察前缀之前。写句柄完成追加或刷新后，同一后端实例上新发起的
 * 读取（含其他句柄与 `stat`、`list`）至少观察到该前缀。原子替换会推进代次，新日志可以更短；
 * 并发读取必须返回同一代次内的连续片段。
 */
export interface SessionHandle extends AsyncDisposable {
  /** The stored session this handle addresses. */
  readonly id: SessionId
  /** 当前观察到的不可变会话头；跨代次读取或替换成功时可更新整个快照。 */
  readonly header: SessionHeader
  /**
   * Exact fork-inherited prefix length stored with the log; `0` when
   * `header.isSeeded` is false. Storage metadata paired with the header for
   * every body read, never part of the replayable event log.
   */
  readonly inheritedEventCount: SessionLogOffset
  /** Whether this handle may mutate the log. */
  readonly access: SessionAccess

  /**
   * Read a slice of the valid contiguous logical log. The slice is a legal log
   * prefix segment: a torn physical tail is never returned, and repeated reads
   * on this handle never observe an older state than a prior read.
   * @param offset - first logical event seq to include; defaults to `0`.
   * @param length - maximum number of events to return; defaults to the rest
   *   of the log. An offset at or past the end returns an empty list.
   * @param options - optional cancellation.
   * @returns the caller-owned outer slice plus the ownership state of its event values.
   */
  read(offset?: number, length?: number, options?: SessionHandleReadOptions): Promise<SessionHandleReadResult>

  /**
   * Append a contiguous batch continuing the current logical end. The first
   * event's `seq` MUST equal the stored next-seq; committed events are
   * append-only within a generation (truncation or atomic rewrite creates a new
   * generation). Persistence is best-effort: on resolution the batch is
   * accepted, ordered, and visible to reads on this backend instance, but
   * only a resolved {@link flush} promises it survives a crash — a backend
   * may buffer or batch physical writes behind append. Rejects with
   * `SessionReadOnlyError` on a read handle and `SessionOwnershipLostError`
   * when write ownership is gone.
   * @param events - the contiguous batch, in seq order.
   * @param options - optional cancellation observed before the write starts.
   */
  append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void>

  /**
   * 追加写入的持久化屏障，原子替换另有独立的持久化保证。
   * 成功返回时，当前日志的已确认追加都已持久化，空会话也可被其他进程列出。
   * 追加本身已持久化的后端仅需按需创建存储。只读句柄抛出 `SessionReadOnlyError`。
   * @param options - 开始前可取消；省略时不取消。
   */
  flush(options?: SessionHandleFlushOptions): Promise<void>

  /** 当前会话物理日志的代次；每次成功截断或原子替换后单调递增。 */
  readonly generation?: number

  /**
   * 在保持单写者与 Generation 一致性前提下，将持久化日志物理截断为前 `retainedCount` 条事件，
   * 不产生墓碑事件并避免并发追加造成的序列号错位。
   * @param retainedCount - 保留的事件条数（索引 `0` 至 `retainedCount - 1`）。
   * @param options - 可选期望 Generation 与取消信号。
   */
  truncateTo?(retainedCount: number, options?: SessionHandleTruncateOptions): Promise<SessionHandleTruncateResult>

  /**
   * 在同一写锁内原子替换日志后缀，读者只能看到完整的旧日志或新日志。缺少此能力时不能分步截断再追加。
   * 调用时复制替换事件。只读句柄抛出 SessionReadOnlyError，前缀超出当前日志范围时抛出 RangeError。
   * 提交前失败保留原日志和代次；替换后未能确认持久化时抛出 SessionRewriteUncertainError，只能关闭句柄并重新打开核对。
   * @param retainedCount - 保留的前缀长度 k，也是首条替换事件的 seq。
   * @param replacementEvents - 从 k 开始连续编号的新后缀；空数组表示仅保留前缀。
   * @param options - 可选的预期代次和提交前取消信号；代次不符时抛出 SessionTruncationConflictError。
   * @returns 持久化屏障完成后返回 `{ generation: g + 1, retainedCount: k + replacementEvents.length }`，g 为原代次。
   */
  rewriteFrom?(
    retainedCount: number,
    replacementEvents: readonly SessionEvent[],
    options?: SessionHandleTruncateOptions,
  ): Promise<SessionHandleTruncateResult>

  /**
   * Release the handle: a read handle frees local resources; a write handle
   * completes pending durability and releases write ownership. Idempotent,
   * asynchronous, and deliberately not cancellable.
   */
  close(): Promise<void>
}
