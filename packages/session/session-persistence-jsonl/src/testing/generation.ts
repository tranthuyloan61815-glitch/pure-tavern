import { open, readFile, type FileHandle } from 'node:fs/promises'
import {
  createJsonlGenerationRuntime,
  type JsonlGenerationRuntime,
  type JsonlGenerationRuntimeOverrides,
} from '../generation.ts'

/**
 * Create generation operations with deterministic I/O and race seams for tests.
 * @param overrides - deterministic filesystem, platform, and race dependencies.
 * @returns bound generation operations.
 */
export function createJsonlGenerationTestRuntime(
  overrides: JsonlGenerationRuntimeOverrides = {},
): JsonlGenerationRuntime {
  return createJsonlGenerationRuntime(overrides)
}

/**
 * 在首次读取和打开重试描述符后分别注入文件变更。
 * @param afterRead - 初次读取结束、重新核对版本前的变更。
 * @param afterOpen - 重读时可通过实际文件句柄安排并发追加、截短或替换。
 * @returns 仅在读取时注入文件竞争的测试运行时。
 */
export function createRacingReadRuntime(
  afterRead: () => Promise<void>,
  afterOpen: (handle: FileHandle) => Promise<void>,
): JsonlGenerationRuntime {
  return createJsonlGenerationTestRuntime({
    fs: {
      async readFile(path, signal) {
        const bytes = await readFile(path, { signal })
        await afterRead()
        return bytes
      },
      async open(path, flags, mode) {
        const handle = await open(path, flags, mode)
        try {
          await afterOpen(handle)
          return handle
        } catch (error) {
          await handle.close()
          throw error
        }
      },
    },
  })
}
