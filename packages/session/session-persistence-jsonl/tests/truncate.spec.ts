import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import {
  SessionHandleClosedError,
  SessionReadOnlyError,
  SessionRewriteUncertainError,
  SessionTruncationConflictError,
  type SessionPersistence,
} from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { logPath } from '../src/format.ts'
import { LIVE_WRITE_BATCH_MAX_DELAY_MS, type JsonlHandleStorage, type JsonlSessionHandle } from '../src/storage.ts'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'

function appendMoreEvents(startSeq: number): SessionEvent[] {
  return [
    { type: 'turn/start', seq: SessionSeq(startSeq), time: 100, data: { turn: 2 } },
    {
      type: 'user/message',
      seq: SessionSeq(startSeq + 1),
      time: 101,
      data: createUserMessage({
        content: [{ type: 'text', text: 'Next turn user input' }],
        source: { kind: 'user' },
      }),
      surfaceOp: 'append',
    },
    { type: 'step/start', seq: SessionSeq(startSeq + 2), time: 102, data: { turn: 2, step: 1 } },
    {
      type: 'assistant/message',
      seq: SessionSeq(startSeq + 3),
      time: 103,
      data: {
        turn: 2,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Next turn assistant reply' }],
          source: { provider: 'mock', model: 'mock' },
        }),
        stream: [],
      },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: SessionSeq(startSeq + 4), time: 104, data: { turn: 2, step: 1 } },
    { type: 'turn/end', seq: SessionSeq(startSeq + 5), time: 105, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
}

describe.each(['none', 'zstd'] as const)('JSONL 原子重写与持久化代次 (%s)', (compression) => {
  let root: string
  let ctx: Context

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), `dsh-trunc-${compression}-`))
    ctx = new Context()
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    try {
      await ctx?.fiber.dispose()
    } finally {
      if (root !== undefined) await rm(root, { recursive: true, force: true })
    }
  })

  async function remount(): Promise<void> {
    await ctx.fiber.dispose()
    ctx = new Context()
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
  }

  function failAfterPublication(header: SessionHeader): SessionRewriteUncertainError {
    const storage = ctx.sessionPersistence as SessionPersistence & JsonlHandleStorage
    const publish = storage.rewriteStoredLog.bind(storage)
    const failure = new SessionRewriteUncertainError(header.id, 1, new Error('目录同步失败'))
    vi.spyOn(storage, 'rewriteStoredLog').mockImplementationOnce(async (...args) => {
      await publish(...args)
      throw failure
    })
    return failure
  }

  it('physically truncates without tombstones, bumps generation, resets read handle prefix, and allows clean continuation', async () => {
    const m: SessionHeader = meta(`trunc-${compression}`, root)
    const initial = [...oneTurnLog(), ...appendMoreEvents(6)]
    const writer = await ctx.sessionPersistence.create(m)
    await writer.append(initial)
    await writer.flush()

    const reader = await ctx.sessionPersistence.open(m.id, 'read')
    expect((await reader.read()).events).toHaveLength(12)
    expect(writer.generation).toBe(0)

    // 截断至前 6 条事件（仅保留第 1 回合）
    const truncResult = await writer.truncateTo!(6, { expectedGeneration: 0 })
    expect(truncResult).toEqual({ generation: 1, retainedCount: 6 })
    expect(writer.generation).toBe(1)

    // 已打开的只读句柄感知到新 Epoch，可安全读取缩减后日志而不报损坏错
    const readerAfter = await reader.read()
    expect(readerAfter.events).toHaveLength(6)
    expect(readerAfter.events.map(e => e.seq)).toEqual([0, 1, 2, 3, 4, 5])

    // 物理文件中确实不再包含 seq >= 6 的记录（无墓碑事件）
    if (compression === 'none') {
      const diskLines = (await readFile(logPath(root, root, m.id, 'none'), 'utf8'))
        .trim()
        .split('\n')
      expect(diskLines).toHaveLength(7) // 1 header + 6 events
    }

    // 截断后立即在同一 writer 上从 seq 6 续写不会触发 seq 冲突
    const branch2 = appendMoreEvents(6)
    await writer.append(branch2)
    await writer.flush()
    expect((await writer.read()).events).toHaveLength(12)
    expect((await reader.read()).events).toHaveLength(12)

    await reader.close()
    await writer.close()
  })

  it('等长替换只提交一次，冷启动后拒绝旧代次，并从截断到零的新代次继续追加', async () => {
    const header = meta('cold-rewrite', root)
    const writer = await ctx.sessionPersistence.create(header)
    const initial = [...oneTurnLog(), ...appendMoreEvents(6)]
    await writer.append(initial)
    const reader = await ctx.sessionPersistence.open(header.id, 'read')
    expect((await reader.read()).events).toEqual(initial)
    const storage = ctx.sessionPersistence as SessionPersistence & JsonlHandleStorage
    const rewrite = vi.spyOn(storage, 'rewriteStoredLog')
    const append = vi.spyOn(storage, 'persistBatch')
    const replacement = appendMoreEvents(6).map(event => ({ ...event, time: event.time + 500 }))
    const expected = [...initial.slice(0, 6), ...structuredClone(replacement)]
    const pending = writer.rewriteFrom!(6, replacement, { expectedGeneration: 0 })
    replacement[0]!.time = 999
    await expect(pending).resolves.toEqual({ generation: 1, retainedCount: 12 })
    expect(rewrite).toHaveBeenCalledTimes(1)
    expect(append).not.toHaveBeenCalled()
    expect(writer.header.truncationGeneration).toBe(1)
    expect((await reader.read()).events).toEqual(expected)
    expect(reader.generation).toBe(1)
    await writer.close()
    await reader.close()
    await remount()
    const reopened = await ctx.sessionPersistence.open(header.id, 'write')
    expect(reopened.generation).toBe(1)
    expect(reopened.header.truncationGeneration).toBe(1)
    await expect(reopened.rewriteFrom!(0, [], { expectedGeneration: 0 })).rejects.toMatchObject({
      name: 'SessionTruncationConflictError', expectedGeneration: 0, actualGeneration: 1,
    })
    expect((await reopened.read()).events).toEqual(expected)
    await expect(reopened.truncateTo!(0, { expectedGeneration: 1 })).resolves.toEqual({ generation: 2, retainedCount: 0 })
    expect((await reopened.read()).events).toEqual([])
    await reopened.append(oneTurnLog())
    await reopened.close()
    const fresh = await ctx.sessionPersistence.open(header.id, 'read')
    expect(fresh.header.truncationGeneration).toBe(2)
    expect((await fresh.read()).events).toEqual(oneTurnLog())
    await fresh.close()
  })

  it('空会话截断到零也会持久化代次，替换后按最终长度连续排队追加', async () => {
    const header = meta('empty-rewrite', root)
    const writer = await ctx.sessionPersistence.create(header)
    await expect(writer.truncateTo!(0)).resolves.toEqual({ generation: 1, retainedCount: 0 })
    const external = new Context()
    try {
      await external.plugin(JsonlSessionPersistence, { root, compression })
      const reader = await external.sessionPersistence.open(header.id, 'read')
      expect(reader.generation).toBe(1)
      const update = writer.rewriteFrom!(0, oneTurnLog(), { expectedGeneration: 1 })
      const append = writer.append(appendMoreEvents(6))
      await expect(Promise.all([update, append])).resolves.toEqual([{ generation: 2, retainedCount: 6 }, undefined])
      expect((await reader.read()).events).toHaveLength(12)
      await writer.truncateTo!(0)
      expect((await reader.read()).events).toEqual([])
      expect(reader.generation).toBe(3)
      await reader.close()
    } finally {
      await external.fiber.dispose()
      await writer.close()
    }
  })

  it('重写和截断按入队顺序检查代次与长度，冲突不影响后续操作', async () => {
    const writer = await ctx.sessionPersistence.create(meta('rewrite-queue', root))
    const original = oneTurnLog()
    const replacement = appendMoreEvents(6)
    await writer.append(original)
    const rewrite = writer.rewriteFrom!(6, replacement, { expectedGeneration: 0 })
    const stale = writer.truncateTo!(2, { expectedGeneration: 0 })
    const truncate = writer.truncateTo!(8, { expectedGeneration: 1 })
    await Promise.all([
      expect(rewrite).resolves.toEqual({ generation: 1, retainedCount: 12 }),
      expect(stale).rejects.toMatchObject({ name: 'SessionTruncationConflictError', expectedGeneration: 0, actualGeneration: 1 }),
      expect(truncate).resolves.toEqual({ generation: 2, retainedCount: 8 }),
    ])
    expect((await writer.read()).events).toEqual([...original, ...replacement.slice(0, 2)])
    await writer.close()
  })

  it('拒绝首条位置错误、内部跳号和越界前缀，保持代次与原日志', async () => {
    const writer = await ctx.sessionPersistence.create(meta('bad-rewrite', root))
    const original = oneTurnLog()
    await writer.append(original)
    await expect(writer.rewriteFrom!(2, original.slice(3))).rejects.toThrow(/seq mismatch/)
    await expect(writer.rewriteFrom!(2, [original[2]!, original[4]!])).rejects.toThrow(/seq mismatch/)
    for (const count of [-0, -1, 0.5, 7, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(writer.rewriteFrom!(count, [])).rejects.toThrow(RangeError)
    }
    expect(writer.generation).toBe(0)
    expect((await writer.read()).events).toEqual(original)
    await writer.close()
  })

  it('rejects stale expectedGeneration conflicts and read-only handles', async () => {
    const m = meta(`conflict-${compression}`, root)
    const writer = await ctx.sessionPersistence.create(m)
    await writer.append(oneTurnLog())
    await writer.flush()

    const reader = await ctx.sessionPersistence.open(m.id, 'read')
    await expect(reader.truncateTo!(2)).rejects.toThrow(SessionReadOnlyError)
    await expect(reader.rewriteFrom!(0, oneTurnLog())).rejects.toThrow(SessionReadOnlyError)

    await writer.truncateTo!(4, { expectedGeneration: 0 })
    await expect(writer.truncateTo!(2, { expectedGeneration: 0 })).rejects.toThrow(SessionTruncationConflictError)
    expect((await writer.read()).events).toHaveLength(4)

    await reader.close()
    await writer.close()
  })

  it('filters unflushed live buffered events cleanly on live SessionStore rollback', async () => {
    await ctx.plugin(SessionStore)
    const headerInput = { cwd: root }
    const writeHandle = await ctx.sessionPersistence.create({
      ...meta(`live-trunc-${compression}`, root),
    })
    const session = ctx.sessions.create(writeHandle.id, { meta: headerInput })
    session.append('turn/start', { turn: 1 })
    session.append('turn/start', { turn: 2 })
    session.append('turn/start', { turn: 3 })

    // 尚未等待 batch window 自动排空或手动 flush，前 3 条仍在 handle buffered 队列中
    const res = await writeHandle.truncateTo!(1, { expectedGeneration: 0 })
    expect(res).toEqual({ generation: 1, retainedCount: 1 })
    await writeHandle.flush()

    const persisted = await writeHandle.read()
    expect(persisted.events).toHaveLength(1)
    expect(persisted.events[0]?.seq).toBe(SessionSeq(0))
    await writeHandle.close()
  })

  it('发布前失败保留完整实时缓冲，重试一次提交前缀与替换事件', async () => {
    const header = meta('buffer-retry', root)
    const writer = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    const storage = ctx.sessionPersistence as SessionPersistence & JsonlHandleStorage
    const append = vi.spyOn(storage, 'persistBatch')
    const failure = new Error('写入临时文件失败')
    const rewrite = vi.spyOn(storage, 'rewriteStoredLog').mockRejectedValueOnce(failure)
    const events = oneTurnLog()
    const report = vi.fn()
    for (const event of events) writer.enqueueLive(event, report)
    await expect(writer.truncateTo(1)).rejects.toBe(failure)
    expect(writer.generation).toBe(0)
    expect((await writer.read()).events).toEqual([])
    expect(append).not.toHaveBeenCalled()
    const replacement = appendMoreEvents(6)
    await expect(writer.rewriteFrom(6, replacement, { expectedGeneration: 0 })).resolves.toEqual({ generation: 1, retainedCount: 12 })
    expect(rewrite).toHaveBeenCalledTimes(2)
    expect(append).not.toHaveBeenCalled()
    await writer.close()
    const reader = await ctx.sessionPersistence.open(header.id, 'read')
    expect((await reader.read()).events).toEqual([...events, ...replacement])
    expect(report).not.toHaveBeenCalled()
    await reader.close()
  })

  it('重写期间到达的实时事件在新游标后只排空一次', async () => {
    const writer = await ctx.sessionPersistence.create(meta('during-rewrite', root)) as JsonlSessionHandle
    const storage = ctx.sessionPersistence as SessionPersistence & JsonlHandleStorage
    const publish = storage.rewriteStoredLog.bind(storage)
    const original = oneTurnLog()
    const report = vi.fn()
    writer.enqueueLive(original[0]!, report)
    vi.spyOn(storage, 'rewriteStoredLog').mockImplementationOnce(async (...args) => {
      for (const event of original.slice(2)) writer.enqueueLive(event, report)
      return publish(...args)
    })
    const rewrite = writer.rewriteFrom(1, [original[1]!])
    await Promise.all([rewrite, writer.drainLive()])
    expect((await writer.read()).events).toEqual(original)
    expect(report).not.toHaveBeenCalled()
    await writer.close()
  })

  it('回退期间到达的旧序号不会挡住新游标的连续事件', async () => {
    const header = meta('rollback-live', root)
    const writer = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    const events = oneTurnLog()
    await writer.append(events.slice(0, 4))
    const storage = ctx.sessionPersistence as SessionPersistence & JsonlHandleStorage
    const publish = storage.rewriteStoredLog.bind(storage)
    const report = vi.fn()
    writer.enqueueLive(events[4]!, report)
    vi.spyOn(storage, 'rewriteStoredLog').mockImplementationOnce(async (...args) => {
      writer.enqueueLive(events[5]!, report)
      writer.enqueueLive(events[2]!, report)
      return publish(...args)
    })
    await Promise.all([writer.rewriteFrom(1, [events[1]!]), writer.drainLive()])
    writer.enqueueLive(events[3]!, report)
    await writer.close()
    await remount()
    const reader = await ctx.sessionPersistence.open(header.id, 'read')
    expect((await reader.read()).events).toEqual(events.slice(0, 4))
    expect(reader.generation).toBe(1)
    await reader.close()
  })

  it('关闭在释放写锁前停止接收实时事件，释放期间和之后均拒绝排空', async () => {
    const header = meta('closing-lease', root)
    const writer = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    const storage = ctx.sessionPersistence as SessionPersistence & JsonlHandleStorage
    const acquire = storage.acquireWriteLease.bind(storage)
    const entered = Promise.withResolvers<undefined>()
    const resume = Promise.withResolvers<undefined>()
    vi.spyOn(storage, 'acquireWriteLease').mockImplementationOnce(async (input) => {
      const lease = await acquire(input)
      const release = lease.release.bind(lease)
      vi.spyOn(lease, 'release').mockImplementationOnce(async () => {
        await release()
        entered.resolve(undefined)
        await resume.promise
      })
      return lease
    })
    await writer.flush()
    const append = vi.spyOn(storage, 'persistBatch')
    const report = vi.fn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const closing = writer.close()
    await entered.promise
    try {
      writer.enqueueLive(oneTurnLog()[0]!, report)
      await expect(writer.drainLive()).rejects.toBeInstanceOf(SessionHandleClosedError)
      await vi.advanceTimersByTimeAsync(LIVE_WRITE_BATCH_MAX_DELAY_MS)
    } finally {
      resume.resolve(undefined)
      await closing
    }
    writer.enqueueLive(oneTurnLog()[0]!, report)
    await expect(writer.drainLive()).rejects.toBeInstanceOf(SessionHandleClosedError)
    await vi.advanceTimersByTimeAsync(LIVE_WRITE_BATCH_MAX_DELAY_MS)
    expect(report).toHaveBeenCalledTimes(2)
    expect(report).toHaveBeenCalledWith(expect.any(SessionHandleClosedError))
    expect(append).not.toHaveBeenCalled()
    const reopened = await ctx.sessionPersistence.open(header.id, 'write')
    expect((await reopened.read()).events).toEqual([])
    await reopened.close()
  })

  it('调用方期望代次过期时保留当前代次的自动排空', async () => {
    const writer = await ctx.sessionPersistence.create(meta('stale-caller', root)) as JsonlSessionHandle
    await writer.truncateTo(0)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const report = vi.fn()
    writer.enqueueLive(oneTurnLog()[0]!, report)
    await expect(writer.truncateTo(0, { expectedGeneration: 0 })).rejects.toBeInstanceOf(SessionTruncationConflictError)
    const storage = ctx.sessionPersistence as SessionPersistence & JsonlHandleStorage
    const append = vi.spyOn(storage, 'persistBatch')
    await vi.advanceTimersByTimeAsync(LIVE_WRITE_BATCH_MAX_DELAY_MS)
    expect(append).toHaveBeenCalledOnce()
    await writer.drainLive()
    expect((await writer.read()).events).toEqual(oneTurnLog().slice(0, 1))
    expect(report).not.toHaveBeenCalled()
    await writer.close()
  })

  it('持锁期间发现磁盘已换代，拒绝沿旧游标排空、追加或在关闭时回放', async () => {
    const header = meta('stale-writer', root)
    const writer = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    const events = oneTurnLog()
    await writer.append(events.slice(0, 3))
    const storage = ctx.sessionPersistence as SessionPersistence & JsonlHandleStorage
    // 模拟绕过当前句柄的外部重写，保留合法的新代文件。
    await storage.rewriteStoredLog(header, 1, [], SessionLogOffset(0))
    const append = vi.spyOn(storage, 'persistBatch')
    const report = vi.fn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    writer.enqueueLive(events[3]!, report)
    const rewrite = writer.truncateTo(0, { expectedGeneration: 0 })
    const queued = writer.append([events[3]!])
    const conflict = { name: 'SessionTruncationConflictError', expectedGeneration: 0, actualGeneration: 1 }
    await Promise.all([rewrite, queued].map(operation => expect(operation).rejects.toMatchObject(conflict)))
    await vi.advanceTimersByTimeAsync(LIVE_WRITE_BATCH_MAX_DELAY_MS)
    await expect(writer.drainLive()).rejects.toMatchObject(conflict)
    await expect(writer.append([events[3]!])).rejects.toMatchObject(conflict)
    writer.enqueueLive(events[4]!, report)
    expect(report).toHaveBeenCalledWith(expect.objectContaining(conflict))
    await writer.close()
    expect(append).not.toHaveBeenCalled()
    await remount()
    const reopened = await ctx.sessionPersistence.open(header.id, 'write')
    expect((await reopened.read()).events).toEqual(events.slice(0, 1))
    await reopened.append(events.slice(1))
    await reopened.close()
  })

  it('外部换代后直接追加也要检查磁盘，读操作不能让旧游标冒充新代次', async () => {
    const header = meta('stale-direct-append', root)
    const writer = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    const events = oneTurnLog()
    await writer.append(events.slice(0, 4))
    const storage = ctx.sessionPersistence as SessionPersistence & JsonlHandleStorage
    await storage.rewriteStoredLog(header, 1, [], SessionLogOffset(0))
    const path = logPath(root, root, header.id, compression)
    const before = await readFile(path)
    await expect(writer.read()).rejects.toBeInstanceOf(SessionTruncationConflictError)
    await expect(writer.append([events[4]!])).rejects.toBeInstanceOf(SessionTruncationConflictError)
    await writer.close()
    expect(await readFile(path)).toEqual(before)
  })

  it('发布前取消会保留原文件以及重写期间加入的实时事件，排空后可继续重写', async () => {
    const header = meta('cancel-live', root)
    const writer = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    const events = oneTurnLog()
    await writer.append(events.slice(0, 2))
    const path = logPath(root, root, header.id, compression)
    const before = await readFile(path)
    const storage = ctx.sessionPersistence as SessionPersistence & JsonlHandleStorage
    const publish = storage.rewriteStoredLog.bind(storage)
    const controller = new AbortController()
    const reason = new Error('取消替换')
    const report = vi.fn()
    writer.enqueueLive(events[2]!, report)
    vi.spyOn(storage, 'rewriteStoredLog').mockImplementationOnce(async (...args) => {
      for (const event of events.slice(3)) writer.enqueueLive(event, report)
      controller.abort(reason)
      return publish(...args)
    })
    await expect(writer.rewriteFrom(1, [], { signal: controller.signal })).rejects.toBe(reason)
    // 同一轮事件循环内核对原文件并开始排空，避免后台定时器先行写入。
    expect(readFileSync(path)).toEqual(before)
    expect(writer.generation).toBe(0)
    await writer.drainLive()
    expect((await writer.read()).events).toEqual(events)
    expect(report).not.toHaveBeenCalled()
    await expect(writer.truncateTo(2, { expectedGeneration: 0 })).resolves.toEqual({ generation: 1, retainedCount: 2 })
    await writer.close()
  })

  it('替换后屏障失败时拒绝已排队及后续写入，关闭不重放旧缓冲', async () => {
    const header = meta('uncertain', root)
    const writer = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    await writer.append(oneTurnLog())
    const storage = ctx.sessionPersistence as SessionPersistence & JsonlHandleStorage
    const failure = failAfterPublication(header)
    const append = vi.spyOn(storage, 'persistBatch')
    const report = vi.fn()
    writer.enqueueLive(appendMoreEvents(6)[0]!, report)
    const rewrite = writer.truncateTo(0)
    const queued = writer.append(oneTurnLog())
    const drain = writer.drainLive()
    await Promise.all([rewrite, queued, drain].map(pending => expect(pending).rejects.toBe(failure)))
    await expect(writer.read()).rejects.toBe(failure)
    await expect(writer.append([])).rejects.toBe(failure)
    await expect(writer.flush()).rejects.toBe(failure)
    await expect(writer.truncateTo(0)).rejects.toBe(failure)
    await expect(writer.rewriteFrom(0, oneTurnLog())).rejects.toBe(failure)
    expect(() => writer.generation).toThrow(failure)
    expect(() => writer.header).toThrow(failure)
    expect(() => writer.inheritedEventCount).toThrow(failure)
    writer.enqueueLive(oneTurnLog()[0]!, report)
    expect(report).toHaveBeenCalledWith(failure)
    await writer.close()
    expect(append).not.toHaveBeenCalled()
    const reopened = await ctx.sessionPersistence.open(header.id, 'write')
    expect(reopened.generation).toBe(1)
    expect((await reopened.read()).events).toEqual([])
    await reopened.close()
  })

  it('首次发布结果不确定时，空缓冲也不能报告排空成功，重新挂载后按物理日志恢复', async () => {
    await ctx.plugin(SessionStore)
    const header = meta('uncertain-first', root)
    const writer = await ctx.sessionPersistence.create(header) as JsonlSessionHandle
    const session = ctx.sessions.create(header.id, { meta: { cwd: root } })
    const failure = failAfterPublication(header)
    const events = oneTurnLog()
    const rewrite = writer.rewriteFrom(0, events)
    const pendingDrain = writer.drainLive()
    await Promise.all([rewrite, pendingDrain].map(pending => expect(pending).rejects.toBe(failure)))
    await expect(writer.drainLive()).rejects.toBe(failure)
    await expect(writer.read()).rejects.toBe(failure)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    try {
      session.append('turn/start', { turn: 1 })
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('已停止接收实时事件'))
    } finally {
      warn.mockRestore()
    }
    await writer.close()
    await remount()
    const reopened = await ctx.sessionPersistence.open(header.id, 'write')
    expect(reopened.generation).toBe(1)
    expect((await reopened.read()).events).toEqual(events)
    await reopened.close()
  })

  it('拒绝外部恢复同代次的较短日志', async () => {
    const m = meta('external-shrink', root)
    const writer = await ctx.sessionPersistence.create(m)
    const events = oneTurnLog()
    const path = logPath(root, root, m.id, compression)
    await writer.append(events.slice(0, 1))
    const shorter = await readFile(path)
    await writer.append(events.slice(1))
    await writer.close()

    const reader = await ctx.sessionPersistence.open(m.id, 'read')
    expect((await reader.read()).events).toHaveLength(6)
    await writeFile(path, shorter)
    await expect(reader.read()).rejects.toThrow(/shrank below a previously observed prefix/)
    await reader.close()
  })

  it('preserves inheritedEventCount above fork cut and cleanly drops seed flag when truncating past inherited cut', async () => {
    const m: SessionHeader = { ...meta(`seeded-${compression}`, root), isSeeded: true }
    const base = oneTurnLog()
    const seededEvents: SessionEvent[] = [
      ...base.slice(0, 4),
      { type: 'session/end-seed', seq: SessionSeq(4), time: 10, data: { inherited: true } },
      { ...base[4]!, seq: SessionSeq(5) },
      { ...base[5]!, seq: SessionSeq(6) },
    ]
    const writer = await ctx.sessionPersistence.create(m, { inheritedEventCount: SessionLogOffset(4) })
    await writer.append(seededEvents)
    await writer.flush()
    const reader = await ctx.sessionPersistence.open(m.id, 'read')
    expect((await reader.read()).events).toHaveLength(7)

    // 截断在继承边界之后（保留 6 条，含 seq 4 的 end-seed），应继续保持 inheritedEventCount = 4
    const res1 = await writer.truncateTo!(6, { expectedGeneration: 0 })
    expect(res1).toEqual({ generation: 1, retainedCount: 6 })
    expect(writer.inheritedEventCount).toBe(SessionLogOffset(4))
    expect(writer.header.isSeeded).toBe(true)

    // 截断退回继承切点之前（仅保留 2 条），自动降级为独立日志以免缺少 end-seed 标记导致无法重开
    const res2 = await writer.truncateTo!(2, { expectedGeneration: 1 })
    expect(res2).toEqual({ generation: 2, retainedCount: 2 })
    expect(writer.inheritedEventCount).toBe(SessionLogOffset(0))
    expect(writer.header.isSeeded).toBe(false)
    expect((await reader.read()).events).toHaveLength(2)
    expect(reader.header.isSeeded).toBe(false)
    expect(reader.inheritedEventCount).toBe(SessionLogOffset(0))
    expect(reader.generation).toBe(2)
    await reader.close()
    await writer.close()

    const reopened = await ctx.sessionPersistence.open(m.id, 'read')
    expect(reopened.header.isSeeded).toBe(false)
    expect((await reopened.read()).events).toHaveLength(2)
    await reopened.close()
  })
})
