import { open, type FileHandle } from 'node:fs/promises'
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
 * 在打开快照前后注入文件变更。
 * @param beforeOpen - 打开前先替换或追加源文件。
 * @param afterOpen - 在同一个描述符上安排并发追加、截短或替换。
 * @returns 仅在读取时注入文件竞争的测试运行时。
 */
export function createRacingReadRuntime(
  beforeOpen: () => Promise<void>,
  afterOpen: (handle: FileHandle) => Promise<void>,
): JsonlGenerationRuntime {
  return createJsonlGenerationTestRuntime({
    fs: {
      async open(path, flags, mode) {
        await beforeOpen()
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
