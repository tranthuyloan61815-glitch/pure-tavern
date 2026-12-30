/** 用真实子进程验证强杀后内核释放写锁，以及原子重写在两个发布阶段的可见结果。 */

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError, type SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'

const SESSION = SessionId('two-process-lease')
type Compression = 'none' | 'zstd'
type Phase = 'holding' | 'before-replace' | 'before-dir-sync'

const dirs: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

const HOLDER = fileURLToPath(new URL('./fixtures/lease-holder.mjs', import.meta.url))

const initial = Array.from({ length: 17 }, (_, index): SessionEvent => {
  const turn = Math.floor(index / 2) + 1
  const seq = SessionSeq(index)
  const time = index + 1
  return index % 2 === 0
    ? { type: 'turn/start', seq, time, data: { turn } }
    : { type: 'turn/end', seq, time, data: { turn, reason: { kind: 'completed' } } }
})
const replacement = initial.slice(6, 10).map(event => ({ ...event, time: event.time + 100 }))

async function crashAt(
  compression: Compression,
  phase: Phase,
  signal: AbortSignal,
  checkLive?: (backend: SessionPersistence) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lease-2proc-'))
  dirs.push(root)
  let backend: SessionPersistence | undefined
  const holder = spawn(process.execPath, [HOLDER, root, SESSION, compression, phase], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const closed = new Promise<void>((resolve) => { holder.once('close', () => { resolve() }) })
  try {
    const ready: Promise<unknown[]> = once(holder, 'message', { signal })
    holder.send({ initial: phase === 'holding' ? initial.slice(0, 2) : initial, replacement })
    const [stage] = await Promise.race([
      ready,
      closed.then(() => { throw new Error(`持锁进程未到达 ${phase} 就已退出，退出码：${holder.exitCode}`) }),
    ])
    expect(stage).toBe(phase)
    if (checkLive !== undefined) {
      backend = await openBackend(root, compression)
      await checkLive(backend)
    }
    expect(holder.kill('SIGKILL')).toBe(true)
  } finally {
    if (!holder.killed && holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL')
    await closed
  }
  return backend ?? openBackend(root, compression)
}

async function openBackend(root: string, compression: Compression) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root, compression })
  return ctx.sessionPersistence
}

describe('双进程写锁与原子重写（构建产物）', () => {
  it('持锁时允许跨进程读取，强杀后可立即接管写锁', { timeout: 30_000 }, async ({ signal }) => {
    const mine = await crashAt('none', 'holding', signal, async (backend) => {
      await expect(backend.open(SESSION, 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
      const reader = await backend.open(SESSION, 'read')
      expect((await reader.read()).events).toEqual(initial.slice(0, 2))
      await reader.close()
    })
    const taken = await mine.open(SESSION, 'write')
    await taken.append(initial.slice(2, 3))
    expect((await taken.read()).events).toEqual(initial.slice(0, 3))
    await taken.close()
  })

  describe.each(['none', 'zstd'] as const)('%s', (compression) => {
    it.for([
      { phase: 'before-replace', count: 17, generation: 0, events: initial },
      { phase: 'before-dir-sync', count: 10, generation: 1, events: [...initial.slice(0, 6), ...replacement] },
    ] as const)('在 $phase 强杀后只读到完整的 $count 条事件和第 $generation 代', { timeout: 30_000 }, async (test, { signal }) => {
      const mine = await crashAt(compression, test.phase, signal)
      const taken = await mine.open(SESSION, 'write')
      const { events } = await taken.read()
      const state = [events.length, taken.generation]
      expect(state).not.toEqual([6, 1])
      expect(state).toEqual([test.count, test.generation])
      expect(taken.header.truncationGeneration).toBe(test.generation === 0 ? undefined : 1)
      expect(events).toEqual(test.events)
      await taken.close()
    })
  })
})
