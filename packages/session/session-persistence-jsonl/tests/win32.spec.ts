/**
 * Unit tests for the Windows durable namespace helper with a mocked kernel32
 * binding. The real JSONL suite exercises the helper on native Windows; these
 * tests keep the Win32 error mapping and race handling covered on every host.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sessionId = SessionId('replace-race')
const MOVEFILE_WRITE_THROUGH = 0x00000008
const MOVEFILE_REPLACE_EXISTING = 0x00000001
const ERROR_FILE_NOT_FOUND = 2
const ERROR_PATH_NOT_FOUND = 3
const ERROR_ACCESS_DENIED = 5
const ERROR_NOT_SAME_DEVICE = 17
const ERROR_SHARING_VIOLATION = 32
const ERROR_FILE_EXISTS = 80
const ERROR_INVALID_NAME = 123
const ERROR_ALREADY_EXISTS = 183

type MoveFileExW = (existing: string, replacement: string, flags: number, setLastError: (code: number) => void) => number

const roots: string[] = []

function stripNamespace(path: string): string {
  if (path.startsWith('\\\\?\\UNC\\')) return `\\\\${path.slice('\\\\?\\UNC\\'.length)}`
  if (path.startsWith('\\\\?\\')) return path.slice('\\\\?\\'.length)
  return path
}

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-jsonl-win32-'))
  roots.push(dir)
  return dir
}

async function importWithMove(moveFileExW: MoveFileExW): Promise<typeof import('../src/win32.ts')> {
  vi.resetModules()
  vi.doMock('koffi', () => {
    let lastError = 0
    const setLastError = (code: number): void => { lastError = code }
    const move: MoveFileExW = (existing, replacement, flags, setError) => {
      const ok = moveFileExW(existing, replacement, flags, setError)
      lastError = ok === 0 ? lastError : 0
      return ok
    }
    return {
      default: {
        load: () => ({
          func: (_convention: string, name: string, result: string) => {
            if (name === 'MoveFileExW') return (existing: string, replacement: string, flags: number) => {
              expect(result).toBe('int')
              const ok = move(existing, replacement, flags, setLastError)
              return ok
            }
            return () => lastError
          },
        }),
      },
    }
  })
  return import('../src/win32.ts')
}

async function importWithError(code: number): Promise<typeof import('../src/win32.ts')> {
  vi.resetModules()
  vi.doMock('koffi', () => ({
    default: {
      load: () => ({
        func: (_convention: string, name: string) => {
          if (name === 'MoveFileExW') return () => 0
          return () => code
        },
      }),
    },
  }))
  return import('../src/win32.ts')
}

async function importWithFilesystemMove(): Promise<typeof import('../src/win32.ts')> {
  return importWithMove((existing, replacement, flags, setLastError) => {
    expect(flags).toBe(MOVEFILE_WRITE_THROUGH)
    const from = stripNamespace(existing)
    const to = stripNamespace(replacement)
    if (!existsSync(from)) { setLastError(ERROR_FILE_NOT_FOUND); return 0 }
    if (existsSync(to)) { setLastError(ERROR_ALREADY_EXISTS); return 0 }
    renameSync(from, to)
    return 1
  })
}

afterEach(async () => {
  vi.doUnmock('koffi')
  vi.doUnmock('node:fs/promises')
  vi.doUnmock('node:path')
  vi.doUnmock('node:timers/promises')
  vi.resetModules()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('Windows 日志替换', () => {
  async function stage() {
    const root = await tempRoot()
    const path = join(root, 'session.jsonl')
    const tmp = join(root, 'candidate.tmp')
    await writeFile(path, '原始日志')
    await writeFile(tmp, '完整新日志')
    const waits: number[] = []
    vi.doMock('node:timers/promises', () => ({
      setTimeout: async (ms: number) => { waits.push(ms) },
    }))
    return { path, tmp, waits }
  }

  it('只在共享冲突、原生拒绝访问和包装层 EPERM 后按上限重试', async () => {
    const { path, tmp, waits } = await stage()
    let calls = 0
    const { replaceFileWin32 } = await importWithMove((from, to, flags, setLastError) => {
      expect(flags).toBe(MOVEFILE_WRITE_THROUGH | MOVEFILE_REPLACE_EXISTING)
      expect(readFileSync(path, 'utf8')).toBe('原始日志')
      calls += 1
      if (calls === 3) throw Object.assign(new Error('文件暂时被占用'), { code: 'EPERM' })
      if (calls === 4) {
        renameSync(stripNamespace(from), stripNamespace(to))
        return 1
      }
      setLastError(calls === 1 ? ERROR_SHARING_VIOLATION : ERROR_ACCESS_DENIED)
      return 0
    })
    await replaceFileWin32(tmp, path, sessionId)
    expect(waits).toEqual([10, 30, 90])
    expect(readFileSync(path, 'utf8')).toBe('完整新日志')
    expect(existsSync(tmp)).toBe(false)
  })

  it.each([
    [ERROR_SHARING_VIOLATION, 'EBUSY', 4],
    [ERROR_ACCESS_DENIED, 'EACCES', 4],
    [ERROR_NOT_SAME_DEVICE, 'EXDEV', 1],
    [ERROR_FILE_NOT_FOUND, 'ENOENT', 1],
    [ERROR_PATH_NOT_FOUND, 'ENOENT', 1],
  ] as const)('遇到原生错误 %i 时返回 %s，最多尝试 %i 次', async (win32Code, code, attempts) => {
    const { path, tmp, waits } = await stage()
    const move = vi.fn<MoveFileExW>((_from, _to, _flags, setLastError) => {
      setLastError(win32Code)
      return 0
    })
    const { replaceFileWin32 } = await importWithMove(move)
    await expect(replaceFileWin32(tmp, path, sessionId)).rejects.toMatchObject({ win32Code, code })
    expect(move).toHaveBeenCalledTimes(attempts)
    expect(waits).toEqual(attempts === 1 ? [] : [10, 30, 90])
    expect(readFileSync(path, 'utf8')).toBe('原始日志')
  })

  it('没有明确原生错误码的 EACCES 不重试，首次发布也不重试', async () => {
    const { path, tmp, waits } = await stage()
    const denied = Object.assign(new Error('拒绝访问'), { code: 'EACCES' })
    const { replaceFileWin32, publishNewFileWin32 } = await importWithMove((_from, _to, flags, setLastError) => {
      if (flags !== MOVEFILE_WRITE_THROUGH) throw denied
      setLastError(ERROR_SHARING_VIOLATION)
      return 0
    })
    await expect(replaceFileWin32(tmp, path, sessionId)).rejects.toBe(denied)
    await expect(publishNewFileWin32(tmp, path)).rejects.toMatchObject({ code: 'EBUSY' })
    expect(waits).toEqual([])
  })

  it('等待期间取消时保留取消原因，停止替换且不动原文件', async () => {
    const { path, tmp } = await stage()
    const controller = new AbortController()
    const reason = new Error('取消会话重写')
    const wait = vi.fn(async (_ms: number, _value: undefined, options: { signal: AbortSignal }) => {
      expect(options.signal).toBe(controller.signal)
      controller.abort(reason)
      throw new DOMException('已取消', 'AbortError')
    })
    vi.doMock('node:timers/promises', () => ({ setTimeout: wait }))
    const move = vi.fn<MoveFileExW>((_from, _to, _flags, setLastError) => {
      setLastError(ERROR_SHARING_VIOLATION)
      return 0
    })
    const { replaceFileWin32 } = await importWithMove(move)
    await expect(replaceFileWin32(tmp, path, sessionId, undefined, controller.signal)).rejects.toBe(reason)
    expect(move).toHaveBeenCalledOnce()
    expect(wait).toHaveBeenCalledExactlyOnceWith(10, undefined, { signal: controller.signal })
    expect(readFileSync(path, 'utf8')).toBe('原始日志')
  })

  it('等待期间目标已被等长文件替换时停止重试', async () => {
    const { path, tmp, waits } = await stage()
    const move = vi.fn<MoveFileExW>((_from, _to, _flags, setLastError) => {
      writeFileSync(path + '.other', '别的日志')
      renameSync(path + '.other', path)
      setLastError(ERROR_SHARING_VIOLATION)
      return 0
    })
    const { replaceFileWin32 } = await importWithMove(move)
    const { SessionOwnershipLostError } = await import('@deepseek-ai/dsh-session-persistence')
    const result = replaceFileWin32(tmp, path, sessionId)
    await expect(result).rejects.toBeInstanceOf(SessionOwnershipLostError)
    await expect(result).rejects.toMatchObject({ sessionId })
    expect(move).toHaveBeenCalledOnce()
    expect(waits).toEqual([10])
    expect(readFileSync(path, 'utf8')).toBe('别的日志')
  })

  it('stat 遇到临时 EBUSY 和 EACCES 时与 MoveFileExW 共享同一重试预算', async () => {
    const { path, tmp, waits } = await stage()
    let statCalls = 0
    let moveCalls = 0
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>()
      return {
        ...actual,
        stat: async (target: string, options?: { bigint?: true }) => {
          statCalls += 1
          if (statCalls === 1) throw Object.assign(new Error('扫描占用'), { code: 'EBUSY' })
          if (statCalls === 3) throw Object.assign(new Error('索引暂时拒绝'), { code: 'EACCES' })
          return actual.stat(target, options)
        },
      }
    })
    const { replaceFileWin32 } = await importWithMove((from, to, _flags, setLastError) => {
      moveCalls += 1
      if (moveCalls === 1) {
        setLastError(ERROR_SHARING_VIOLATION)
        return 0
      }
      renameSync(stripNamespace(from), stripNamespace(to))
      return 1
    })
    await replaceFileWin32(tmp, path, sessionId)
    expect(statCalls).toBe(4)
    expect(moveCalls).toBe(2)
    expect(waits).toEqual([10, 30, 90])
    expect(readFileSync(path, 'utf8')).toBe('完整新日志')
  })

  it.each(['EBUSY', 'EACCES'] as const)('stat 持续返回 %s 时在耗尽重试预算后失败', async (code) => {
    const { path, tmp, waits } = await stage()
    const error = Object.assign(new Error(`stat ${code}`), { code })
    let statCalls = 0
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>()
      return {
        ...actual,
        stat: async () => {
          statCalls += 1
          throw error
        },
      }
    })
    const move = vi.fn<MoveFileExW>(() => 1)
    const { replaceFileWin32 } = await importWithMove(move)
    await expect(replaceFileWin32(tmp, path, sessionId)).rejects.toBe(error)
    expect(statCalls).toBe(4)
    expect(move).not.toHaveBeenCalled()
    expect(waits).toEqual([10, 30, 90])
    expect(readFileSync(path, 'utf8')).toBe('原始日志')
  })

  it('stat 遇到不可重试错误 ENOENT 时立即失败且不等待', async () => {
    const { path, tmp, waits } = await stage()
    const missing = Object.assign(new Error('目标已消失'), { code: 'ENOENT' })
    let statCalls = 0
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>()
      return {
        ...actual,
        stat: async () => {
          statCalls += 1
          throw missing
        },
      }
    })
    const move = vi.fn<MoveFileExW>(() => 1)
    const { replaceFileWin32 } = await importWithMove(move)
    await expect(replaceFileWin32(tmp, path, sessionId)).rejects.toBe(missing)
    expect(statCalls).toBe(1)
    expect(move).not.toHaveBeenCalled()
    expect(waits).toEqual([])
  })

  it('stat 临时失败后恢复时仍校验物理标识变化并立即停止', async () => {
    const { path, tmp, waits } = await stage()
    let statCalls = 0
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>()
      return {
        ...actual,
        stat: async (target: string, options?: { bigint?: true }) => {
          statCalls += 1
          if (statCalls === 1) {
            writeFileSync(path + '.other', '别的日志')
            renameSync(path + '.other', path)
            throw Object.assign(new Error('暂时占用'), { code: 'EBUSY' })
          }
          return actual.stat(target, options)
        },
      }
    })
    const move = vi.fn<MoveFileExW>(() => 1)
    const { replaceFileWin32 } = await importWithMove(move)
    const { SessionOwnershipLostError } = await import('@deepseek-ai/dsh-session-persistence')
    const result = replaceFileWin32(tmp, path, sessionId, { dev: 1n, ino: 2n, size: 0n, mtimeNs: 0n, ctimeNs: 0n })
    await expect(result).rejects.toBeInstanceOf(SessionOwnershipLostError)
    expect(statCalls).toBe(2)
    expect(move).not.toHaveBeenCalled()
    expect(waits).toEqual([10])
    expect(readFileSync(path, 'utf8')).toBe('别的日志')
  })
})

describe('Windows durable namespace helpers', () => {
  it('keeps drive-root probes native while namespacing descendants', async () => {
    const probes: string[] = []
    vi.resetModules()
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>()
      return {
        ...actual,
        stat: async (path: string) => {
          probes.push(path)
          return { isDirectory: () => true }
        },
      }
    })
    vi.doMock('node:path', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:path')>()
      return {
        ...actual,
        join: (...paths: string[]) => actual.win32.join(...paths),
        parse: (path: string) => actual.win32.parse(path),
        resolve: (...paths: string[]) => actual.win32.resolve(...paths),
        toNamespacedPath: (path: string) => actual.win32.toNamespacedPath(path),
      }
    })
    const { ensureDurableDirectoryWin32 } = await import('../src/win32.ts')

    await ensureDurableDirectoryWin32('C:\\existing')

    expect(probes).toEqual(['C:\\', '\\\\?\\C:\\existing'])
  })

  it('publishes a new file with write-through MoveFileExW semantics', async () => {
    const { publishNewFileWin32 } = await importWithFilesystemMove()
    const root = await tempRoot()
    const tmp = join(root, 'log.tmp')
    const final = join(root, 'log.jsonl')
    await writeFile(tmp, 'content')

    await publishNewFileWin32(tmp, final)
    expect(existsSync(tmp)).toBe(false)
    expect(readFileSync(final, 'utf8')).toBe('content')
  })

  it('maps Win32 publish failures to Node-style errno codes', async () => {
    const cases = [
      [ERROR_FILE_NOT_FOUND, 'ENOENT'],
      [ERROR_PATH_NOT_FOUND, 'ENOENT'],
      [ERROR_ACCESS_DENIED, 'EACCES'],
      [ERROR_NOT_SAME_DEVICE, 'EXDEV'],
      [ERROR_FILE_EXISTS, 'EEXIST'],
      [ERROR_ALREADY_EXISTS, 'EEXIST'],
      [ERROR_INVALID_NAME, 'EINVAL'],
      [9999, 'EIO'],
    ] as const
    for (const [win32Code, code] of cases) {
      const { publishNewFileWin32 } = await importWithError(win32Code)
      await expect(publishNewFileWin32('from', 'to')).rejects.toMatchObject({ code, win32Code, path: 'from', dest: 'to' })
    }
  })

  it('creates missing directories through staging siblings and tolerates an already-created race', async () => {
    const root = await tempRoot()
    const raced = join(root, 'raced')
    const { ensureDurableDirectoryWin32 } = await importWithMove((existing, replacement, flags, setLastError) => {
      expect(flags).toBe(MOVEFILE_WRITE_THROUGH)
      const from = stripNamespace(existing)
      const to = stripNamespace(replacement)
      if (to === raced) {
        mkdirSync(to)
        setLastError(ERROR_ALREADY_EXISTS)
        return 0
      }
      if (!existsSync(from)) { setLastError(ERROR_FILE_NOT_FOUND); return 0 }
      if (existsSync(to)) { setLastError(ERROR_ALREADY_EXISTS); return 0 }
      renameSync(from, to)
      return 1
    })

    await ensureDurableDirectoryWin32(join(root, 'a', 'b'))
    expect(existsSync(join(root, 'a', 'b'))).toBe(true)
    await ensureDurableDirectoryWin32(join(root, 'a', 'b'))
    await ensureDurableDirectoryWin32(raced)
    expect(existsSync(raced)).toBe(true)
  })

  it('keeps staging names valid for a maximum-length target component', async () => {
    const { ensureDurableDirectoryWin32 } = await importWithFilesystemMove()
    const root = await tempRoot()
    const target = join(root, 'x'.repeat(255))

    await ensureDurableDirectoryWin32(target)
    expect(existsSync(target)).toBe(true)
  })

  it('surfaces directory publication failures other than an existing-target race', async () => {
    const { ensureDurableDirectoryWin32 } = await importWithError(ERROR_ACCESS_DENIED)
    const root = await tempRoot()

    await expect(ensureDurableDirectoryWin32(join(root, 'denied'))).rejects.toMatchObject({ code: 'EACCES' })
  })

  it('rejects a non-directory component instead of treating it as missing', async () => {
    const { ensureDurableDirectoryWin32 } = await importWithFilesystemMove()
    const root = await tempRoot()
    const blocked = join(root, 'blocked')
    writeFileSync(blocked, 'x')

    await expect(ensureDurableDirectoryWin32(join(blocked, 'child'))).rejects.toMatchObject({ code: 'ENOTDIR' })
  })
})

async function importWithLock(bindings: {
  createSemaphoreW?: (name: string, initial: number, maximum: number) => number
  waitResult?: number
  releaseSemaphore?: (handle: number) => number
  closeHandle?: (handle: number) => number
  lastError?: number
}): Promise<typeof import('../src/win32.ts')> {
  vi.resetModules()
  vi.doMock('koffi', () => ({
    default: {
      load: () => ({
        func: (_convention: string, name: string) => {
          if (name === 'CreateSemaphoreW') {
            return (_security: null, initial: number, maximum: number, semName: string) =>
              (bindings.createSemaphoreW ?? (() => 7))(semName, initial, maximum)
          }
          if (name === 'WaitForSingleObject') return () => bindings.waitResult ?? 0
          if (name === 'ReleaseSemaphore') return bindings.releaseSemaphore ?? (() => 1)
          if (name === 'CloseHandle') return bindings.closeHandle ?? (() => 1)
          if (name === 'MoveFileExW') return () => 1
          return () => bindings.lastError ?? 0 // GetLastError
        },
      }),
    },
  }))
  return import('../src/win32.ts')
}

describe('Windows write-lock semaphore', () => {
  it('acquires a path-derived named semaphore with a zero-timeout wait', async () => {
    const created: Array<{ name: string; initial: number; maximum: number }> = []
    const { acquireLockHandleWin32 } = await importWithLock({
      createSemaphoreW: (name, initial, maximum) => {
        created.push({ name, initial, maximum })
        return 7
      },
    })
    await expect(acquireLockHandleWin32('C:\\s\\session.lock')).resolves.toBe(7)
    expect(created).toHaveLength(1)
    // Count-1 semaphore in the login-session namespace, named by path hash:
    // no filesystem footprint, and case-insensitive like Windows paths.
    expect(created[0]).toMatchObject({ initial: 1, maximum: 1 })
    expect(created[0]?.name).toMatch(/^Local\\dsh-session-lock-[0-9a-f]{64}$/)
    const upper = await importWithLock({ createSemaphoreW: (name) => { created.push({ name, initial: 1, maximum: 1 }); return 7 } })
    await upper.acquireLockHandleWin32('C:\\S\\SESSION.LOCK')
    expect(created[1]?.name).toBe(created[0]?.name)
  })

  it('maps a held semaphore (wait timeout) to EBUSY and closes the probe handle', async () => {
    const closed: number[] = []
    const { acquireLockHandleWin32 } = await importWithLock({
      waitResult: 0x102,
      closeHandle: (handle) => { closed.push(handle); return 1 },
    })
    await expect(acquireLockHandleWin32('C:\\s\\session.lock')).rejects.toMatchObject({ code: 'EBUSY' })
    expect(closed).toEqual([7])
  })

  it('surfaces create and wait failures with Win32 codes', async () => {
    const createFailed = await importWithLock({ createSemaphoreW: () => 0, lastError: 5 })
    await expect(createFailed.acquireLockHandleWin32('C:\\s\\session.lock')).rejects.toMatchObject({ code: 'EACCES', win32Code: 5 })
    const waitFailed = await importWithLock({ waitResult: 0xffffffff, lastError: 5 })
    await expect(waitFailed.acquireLockHandleWin32('C:\\s\\session.lock')).rejects.toMatchObject({ code: 'EACCES', win32Code: 5 })
  })

  it('releases by restoring the count and closing, surfacing a failed release', async () => {
    const order: string[] = []
    const working = await importWithLock({
      releaseSemaphore: (handle) => { order.push(`release:${handle}`); return 1 },
      closeHandle: (handle) => { order.push(`close:${handle}`); return 1 },
    })
    await working.releaseLockHandleWin32(7)
    expect(order).toEqual(['release:7', 'close:7'])
    const failing = await importWithLock({ releaseSemaphore: () => 0, lastError: 5 })
    await expect(failing.releaseLockHandleWin32(9)).rejects.toMatchObject({ code: 'EACCES', win32Code: 5 })
  })
})
