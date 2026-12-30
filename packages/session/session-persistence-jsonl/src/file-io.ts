/** 固定文件描述符上的物理快照与关闭错误处理。 */
import type { FileHandle } from 'node:fs/promises'

interface FileOpener {
  open(path: string, flags: string): Promise<FileHandle>
}

/** 读取或发布期间日志文件发生变化，不能再使用原快照。 */
export class JsonlGenerationSourceChangedError extends Error {
  override readonly name = 'JsonlGenerationSourceChangedError'

  /** @param path - historical generation whose revision changed. */
  constructor(readonly path: string) {
    super(`historical session generation changed during migration: "${path}"`)
  }
}

/** Stat identity captured together with exact generation bytes. */
export interface JsonlPhysicalIdentity {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
}

/** Exact bytes of one stable file revision together with the stat identity that proved it stable. */
export interface StablePhysicalFile {
  readonly bytes: Buffer
  readonly identity: JsonlPhysicalIdentity
}

/**
 * 文件对象和内容修订的物理指纹，不含逻辑日志代次。
 * @param value - 文件描述符或路径的物理标识。
 * @returns 用于比较两次观测的指纹。
 */
export function physicalIdentity(value: JsonlPhysicalIdentity): string {
  return [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':')
}

/**
 * 关闭已取得的文件句柄；操作和关闭同时失败时依次保留两项异常。
 * @param handle - 交由本次操作独占的句柄。
 * @param work - 关闭前执行的读写或同步操作。
 * @returns 句柄关闭后的操作结果。
 */
export async function withFileHandle<T>(handle: FileHandle, work: (file: FileHandle) => Promise<T>): Promise<T> {
  let result: T
  try {
    result = await work(handle)
  } catch (failure) {
    try {
      await handle.close()
    } catch (closeError) {
      throw new AggregateError([failure, closeError], '文件操作与关闭句柄均失败。')
    }
    throw failure
  }
  await handle.close()
  return result
}

/**
 * 发布后同步父目录。Windows 的命名空间操作已请求写穿，不再打开目录。
 * @param path - 新目录项所在的父目录。
 * @param platform - 执行发布的平台。
 * @param fs - 执行发布的文件系统。
 */
export async function syncDirectory(path: string, platform: NodeJS.Platform, fs: FileOpener): Promise<void> {
  if (platform === 'win32') return
  await withFileHandle(await fs.open(path, 'r'), handle => handle.sync())
}

/**
 * 从同一个文件描述符读取固定长度的前缀。仅允许增长且原前缀未变的并发追加。
 * @param path - 日志路径。
 * @param signal - 分块读取之间检查的取消信号。
 * @param fs - 由生成器提供的文件打开操作。
 * @param chunkBytes - 单次读取上限。
 * @returns 同一文件的字节和起始物理标识。
 */
export async function readStableSnapshot(
  path: string,
  signal: AbortSignal | undefined,
  fs: FileOpener,
  chunkBytes: number,
): Promise<StablePhysicalFile> {
  signal?.throwIfAborted()
  return withFileHandle(await fs.open(path, 'r'), async (handle) => {
    const pinned = await handle.stat({ bigint: true })
    signal?.throwIfAborted()
    const snapshot = Buffer.allocUnsafe(Number(pinned.size))
    const read = async (verify: boolean): Promise<void> => {
      const buffer = verify ? Buffer.allocUnsafe(Math.min(chunkBytes, snapshot.length)) : snapshot
      for (let offset = 0; offset < snapshot.length;) {
        const length = Math.min(snapshot.length - offset, chunkBytes)
        const { bytesRead } = await handle.read(buffer, verify ? 0 : offset, length, offset)
        signal?.throwIfAborted()
        if (bytesRead === 0 || (verify && !buffer.subarray(0, bytesRead).equals(snapshot.subarray(offset, offset + bytesRead)))) {
          throw new JsonlGenerationSourceChangedError(path)
        }
        offset += bytesRead
      }
    }
    await read(false)
    const current = await handle.stat({ bigint: true })
    signal?.throwIfAborted()
    if (physicalIdentity(current) !== physicalIdentity(pinned)) {
      if (current.dev !== pinned.dev || current.ino !== pinned.ino || current.size <= pinned.size) {
        throw new JsonlGenerationSourceChangedError(path)
      }
      await read(true)
    }
    return { bytes: snapshot, identity: pinned }
  })
}
