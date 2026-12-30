/** 按帧恢复历史 JSONL 日志，逐行交给格式迁移链。 */
import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import type { SessionFormatArtifact, SessionFormatRestore } from '@deepseek-ai/dsh-session-format'
import type { JsonlCompression } from './format.ts'
import type { JsonlGenerationFormatAdapter, PrepareJsonlMigrationOptions } from './generation.ts'
import { createZstdFrameDecoder, decompressZstdPrefix, scanZstdFrames } from './zstd.ts'

const MIGRATION_DECODE_YIELD_INTERVAL_MS = 500
/** 每次解析或编码的目标字节数，单条记录允许超出。 */
export const MIGRATION_WORK_CHUNK_BYTES = 1024 * 1024

/** Parse the version discriminator without validating any version-specific field. */
function storedVersion(header: unknown): number {
  if (typeof header !== 'object' || header === null || Array.isArray(header)) {
    throw new Error('corrupt session log: first line is not a JSON object')
  }
  const version = (header as { version?: unknown }).version
  if (!Number.isSafeInteger(version) || (version as number) < 0 || Object.is(version, -0)) {
    throw new Error('corrupt session log: header version is not a non-negative safe integer')
  }
  return version as number
}

function parseJson(text: string, subject: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`corrupt session log: ${subject} is not valid JSON`, { cause: error })
  }
}

/** Incremental JSONL parser that retains only one cross-frame record fragment. */
class MigratingJsonlRows {
  private fragments: Buffer[] = []
  private fragmentBytes = 0
  private rowIndex = 0
  private issue: Error | undefined

  constructor(private readonly restore: SessionFormatRestore) {}

  /** Consume plaintext bytes following the independently decoded header. */
  write(chunk: Buffer): void {
    /* jscpd:ignore-start -- migration parsing and readable-log scanning own different recovery and byte-accounting state. */
    let lineStart = 0
    for (
      let newline = chunk.indexOf(0x0A);
      newline !== -1;
      newline = chunk.indexOf(0x0A, lineStart)
    ) {
      const fragment = chunk.subarray(lineStart, newline)
      let line = fragment
      if (this.fragments.length > 0) {
        if (fragment.length > 0) this.fragments.push(fragment)
        line = Buffer.concat(this.fragments, this.fragmentBytes + fragment.length)
        this.fragments = []
        this.fragmentBytes = 0
      }
      this.consume(line)
      lineStart = newline + 1
    }
    if (lineStart < chunk.length) {
      const fragment = Buffer.from(chunk.subarray(lineStart))
      this.fragments.push(fragment)
      this.fragmentBytes += fragment.length
    }
    /* jscpd:ignore-end */
  }

  /** Refuse a record fragment left by structurally complete Zstandard frames. */
  assertCompleteFramesEndOnRecord(): void {
    if (this.fragments.length > 0) {
      throw new Error('corrupt Zstandard session log: complete frame contains a torn JSONL record')
    }
  }

  finish(): SessionFormatArtifact {
    return this.restore.finish()
  }

  private consume(line: Buffer): void {
    const index = this.rowIndex
    this.rowIndex += 1
    let row: unknown
    try {
      row = parseJson(line.toString('utf8'), `row ${index + 1}`)
    } catch (error: unknown) {
      this.issue ??= error instanceof Error ? error : new Error('解析迁移记录失败。', { cause: error })
      return
    }
    if (this.issue !== undefined) {
      if (typeof row === 'object' && row !== null
        && (row as { type?: unknown }).type === 'turn/end') throw this.issue
      return
    }
    this.restore.decodeRow(row)
  }
}

interface StartedMigrationStream {
  readonly parser: MigratingJsonlRows
}

async function startMigrationStream(
  headerRecord: Buffer,
  sourceVersion: number,
  format: Pick<JsonlGenerationFormatAdapter, 'createRestore'>,
  validateHistoricalHeader?: PrepareJsonlMigrationOptions['validateHistoricalHeader'],
): Promise<StartedMigrationStream> {
  const value = parseJson(headerRecord.subarray(0, -1).toString('utf8'), 'header line')
  const version = storedVersion(value)
  if (version !== sourceVersion) {
    throw new Error(`resolved JSONL source filename identifies v${sourceVersion}, but its header identifies v${version}`)
  }
  const header = value as Record<string, unknown>
  const validation = validateHistoricalHeader?.(header)
  if (validation !== undefined) await validation
  const stream = format.createRestore(header)
  return { parser: new MigratingJsonlRows(stream) }
}

async function consumeMigrationBytes(
  rows: MigratingJsonlRows,
  chunks: Iterable<Buffer>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  let yieldDeadline = performance.now() + MIGRATION_DECODE_YIELD_INTERVAL_MS
  for (const bytes of chunks) {
    for (let offset = 0; offset < bytes.length; offset += MIGRATION_WORK_CHUNK_BYTES) {
      rows.write(bytes.subarray(offset, offset + MIGRATION_WORK_CHUNK_BYTES))
      if (performance.now() < yieldDeadline) continue
      await scheduler.yield()
      signal?.throwIfAborted()
      yieldDeadline = performance.now() + MIGRATION_DECODE_YIELD_INTERVAL_MS
    }
  }
}

/**
 * 恢复一个历史版本，完整帧必须在记录边界结束，撕裂尾帧只取完整记录。
 * @param bytes - 固定的源文件快照。
 * @param compression - 根目录的编码方式。
 * @param sourceVersion - 源文件名声明的版本。
 * @param format - 对应的迁移适配器。
 * @param validateHistoricalHeader - 建立解码器前的可选头部检查。
 * @param signal - 分块解码之间检查的取消信号。
 * @returns 当前逻辑格式的会话内容。
 */
export async function decodeStreamingMigration(
  bytes: Buffer,
  compression: JsonlCompression,
  sourceVersion: number,
  format: Pick<JsonlGenerationFormatAdapter, 'createRestore'>,
  validateHistoricalHeader: PrepareJsonlMigrationOptions['validateHistoricalHeader'],
  signal?: AbortSignal,
): Promise<SessionFormatArtifact> {
  signal?.throwIfAborted()
  if (compression === 'none') {
    const headerEnd = bytes.indexOf(0x0A)
    if (headerEnd === -1) throw new Error('empty or header-less session log')
    const stream = await startMigrationStream(
      bytes.subarray(0, headerEnd + 1),
      sourceVersion,
      format,
      validateHistoricalHeader,
    )
    signal?.throwIfAborted()
    const bodyEnd = bytes.lastIndexOf(0x0A)
    if (bodyEnd > headerEnd) {
      await consumeMigrationBytes(
        stream.parser,
        [bytes.subarray(headerEnd + 1, bodyEnd + 1)],
        signal,
      )
    }
    return stream.parser.finish()
  }

  const { frames, tornStart } = scanZstdFrames(bytes)
  if (frames.length === 0) throw new Error('empty or header-less Zstandard session log')
  const decoder = createZstdFrameDecoder()
  try {
    const decoded = decoder.decode(bytes, frames)
    const first = decoded.next()
    /* v8 ignore next -- a non-empty structural frame list yields once or throws. */
    if (first.done) throw new Error('empty or header-less Zstandard session log')
    assertIndependentHeaderFrame(first.value)
    const stream = await startMigrationStream(
      first.value,
      sourceVersion,
      format,
      validateHistoricalHeader,
    )
    signal?.throwIfAborted()
    await consumeMigrationBytes(stream.parser, decoded, signal)
    stream.parser.assertCompleteFramesEndOnRecord()
    if (tornStart !== undefined) {
      let recovered: Buffer = Buffer.alloc(0)
      try {
        recovered = await decompressZstdPrefix(bytes.subarray(tornStart))
      } catch {
        /* v8 ignore next -- decoder failure plus concurrent abort is timing-dependent. */
        if (signal?.aborted) signal.throwIfAborted()
      }
      signal?.throwIfAborted()
      const newline = recovered.lastIndexOf(0x0A)
      if (newline !== -1) {
        await consumeMigrationBytes(
          stream.parser,
          [recovered.subarray(0, newline + 1)],
          signal,
        )
      }
    }
    return stream.parser.finish()
  } finally {
    decoder.close()
  }
}

/**
 * 独立头帧必须恰好包含一条完整记录。
 * @param plaintext - 首帧解压后的字节。
 */
export function assertIndependentHeaderFrame(plaintext: Buffer): void {
  if (plaintext.length === 0 || plaintext.indexOf(0x0A) !== plaintext.length - 1) {
    throw new Error('corrupt Zstandard session log: first frame is not exactly one header line')
  }
}
