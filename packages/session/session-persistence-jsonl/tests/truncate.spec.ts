import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import {
  SessionReadOnlyError,
  SessionTruncationConflictError,
} from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { logPath, toHeaderLine } from '../src/format.ts'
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

describe.each(['none', 'zstd'] as const)('JSONL Epoch-guarded physical truncateTo (%s)', (compression) => {
  let root: string
  let ctx: Context

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), `dsh-trunc-${compression}-`))
    ctx = new Context()
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
  })

  afterEach(async () => {
    try {
      await ctx?.fiber.dispose()
    } finally {
      if (root !== undefined) await rm(root, { recursive: true, force: true })
    }
  })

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

  it('rejects stale expectedGeneration conflicts and read-only handles', async () => {
    const m = meta(`conflict-${compression}`, root)
    const writer = await ctx.sessionPersistence.create(m)
    await writer.append(oneTurnLog())
    await writer.flush()

    const reader = await ctx.sessionPersistence.open(m.id, 'read')
    await expect(reader.truncateTo!(2)).rejects.toThrow(SessionReadOnlyError)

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

  it('still rejects unauthorized external file shrinkage when generation did not change', async () => {
    if (compression === 'zstd') return
    const m = meta('external-shrink', root)
    const writer = await ctx.sessionPersistence.create(m)
    await writer.append(oneTurnLog())
    await writer.flush()
    await writer.close()

    const reader = await ctx.sessionPersistence.open(m.id, 'read')
    expect((await reader.read()).events).toHaveLength(6)
    await writeFile(
      logPath(root, root, m.id, 'none'),
      [JSON.stringify(toHeaderLine(m)), JSON.stringify(oneTurnLog()[0])].join('\n') + '\n',
    )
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
    await writer.close()

    const reopened = await ctx.sessionPersistence.open(m.id, 'read')
    expect(reopened.header.isSeeded).toBe(false)
    expect((await reopened.read()).events).toHaveLength(2)
    await reopened.close()
  })
})
