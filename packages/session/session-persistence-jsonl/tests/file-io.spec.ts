import { Context } from '@deepseek-ai/cordis'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdtemp, open, readdir, rm, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'
import { syncDirectory } from '../src/file-io.ts'
import { logPath } from '../src/format.ts'

const onStage = vi.hoisted(() => vi.fn<(handle: FileHandle) => void>())

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      if (args[1] === 'wx' && String(args[0]).endsWith('.tmp')) onStage(handle)
      return handle
    },
  }
})

afterEach(() => {
  onStage.mockReset()
  vi.restoreAllMocks()
})

function failClose(handle: FileHandle, error: Error): void {
  const close = handle.close.bind(handle)
  vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
    await close()
    throw error
  })
}

it.each(['writeFile', 'sync'] as const)('临时文件 %s 和关闭均失败时保留两项异常，清理临时文件且不发布', async (operation) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-stage-'))
  const ctx = new Context()
  try {
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const header = meta('stage-errors', root)
    const writer = await ctx.sessionPersistence.create(header)
    await writer.append(oneTurnLog())
    const primary = new Error('临时文件操作失败')
    const secondary = new Error('关闭文件失败')
    onStage.mockImplementationOnce((handle) => {
      vi.spyOn(handle, operation).mockRejectedValueOnce(primary)
      failClose(handle, secondary)
    })
    const result = writer.truncateTo!(0)
    await expect(result).rejects.toBeInstanceOf(AggregateError)
    await expect(result).rejects.toMatchObject({ errors: [primary, secondary] })
    expect((await readdir(dirname(logPath(root, root, header.id, 'none')))).some(name => name.endsWith('.tmp'))).toBe(false)
    expect(writer.generation).toBe(0)
    expect((await writer.read()).events).toEqual(oneTurnLog())
    await writer.close()
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('目录同步和关闭均失败时保留顺序及原始异常', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-dir-'))
  try {
    const primary = new Error('目录同步失败')
    const secondary = new Error('关闭目录失败')
    const result = syncDirectory(root, 'linux', {
      async open(path, flags) {
        const handle = await open(path, flags)
        vi.spyOn(handle, 'sync').mockRejectedValueOnce(primary)
        failClose(handle, secondary)
        return handle
      },
    })
    await expect(result).rejects.toBeInstanceOf(AggregateError)
    await expect(result).rejects.toMatchObject({ errors: [primary, secondary] })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
