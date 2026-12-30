/**
 * Low-level filesystem I/O for the local SillyTavern asset store.
 *
 * Extracted from `library-store.ts` so id validation, per-path read-modify-write
 * serialization, atomic publishes, and loud JSON corruption reporting live in one
 * place. Every path is addressed by a single sanitized file stem, which keeps
 * reads and writes immune to directory traversal across Windows and POSIX hosts.
 *
 * @module @deepseek-ai/dsh-tavern-asset-library/store-io
 */

import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { TavernDerivedId } from './types.ts'

/**
 * Strip unsafe filename characters and truncate to 96 characters without random fallback.
 * @param raw - Raw identifier string.
 * @returns Sanitized stem, or `''` when no safe characters remain.
 */
export function sanitizeIdStem(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 96)
}

/**
 * Sanitize user/external identifiers to safe file-stem tokens.
 *
 * The mapping is intentionally lossy, so it is not injective: `"a b"` and `"a-b"`
 * share a stem, and on a case-insensitive filesystem `Foo` and `foo` share a file.
 * Callers that write an entity under a derived id must therefore reject a stem
 * already owned by a different entity instead of overwriting it.
 * @param raw - Identifier from a user, a card, or an external file.
 * @param prefix - Stem prefix used when the sanitized value is empty.
 * @returns A filesystem-safe stem of at most 96 characters.
 */
export function safeId(raw: string, prefix = 'item'): string {
  const cleaned = sanitizeIdStem(raw)
  if (!cleaned) {
    return `${prefix}-${randomUUID().slice(0, 8)}`
  }
  return cleaned
}

/**
 * Reject a derived stem that another entity already owns.
 *
 * `safeId` is lossy, so two different source ids can derive one file. Writing
 * there would silently replace the other entity's record and answer 200, so this
 * throws instead. Records keep the source id they were written under, and the
 * file name is only a derived stem.
 * @param dir - Directory holding this entity kind.
 * @param stem - Derived file stem.
 * @param sourceId - 本次写入的原始标识，或调用方拿到的规范标识。
 * @param kind - Entity name used in the failure message.
 * @returns 当前标识对应的已有记录，空闲时返回 null。
 * @throws When a different entity already occupies `stem`.
 */
export async function assertStemFree<T extends TavernDerivedId & { readonly id: string }>(
  dir: string,
  stem: string,
  sourceId: string,
  kind: string,
): Promise<T | null> {
  const occupant = await readJsonSafe<T>(join(dir, `${stem}.json`))
  // A record written before `sourceId` existed can only answer with its stem,
  // so it is treated as owning that stem.
  const occupantSourceId = occupant?.sourceId ?? occupant?.id
  if (occupant !== null && occupant.id !== sourceId && occupantSourceId !== sourceId) {
    throw new Error(
      `tavern ${kind} stem "${stem}" is already owned by "${occupantSourceId}"`
      + ` and cannot hold "${sourceId}"`,
    )
  }
  return occupant
}

/**
 * Process-wide per-path lock queue shared by all `TavernAssetStore` instances.
 *
 * Entries are keyed by `resolve(filePath).toLowerCase()` so different store
 * instances referencing the same directory (even with differing case, slashes,
 * or relative segments) serialize read-modify-write cycles without leaving lock
 * or temp files on disk. Keys are deleted as soon as each path's queue drains.
 */
const sharedFileLocks = new Map<string, Promise<unknown>>()

/** Return the shared in-process lock map for cross-instance serialization. */
export function getSharedFileLocks(): Map<string, Promise<unknown>> {
  return sharedFileLocks
}

/**
 * Run a read-modify-write cycle against one file with no interleaving.
 *
 * A whole-array rewrite read the file, changed it, and wrote it back, so two
 * concurrent callers — background settlement and a user delete, or two store
 * instances rooted at the same directory — both read the same snapshot and the
 * second write dropped the first change.
 *
 * Paths are normalized with `resolve(filePath).toLowerCase()` so Windows case
 * variants and relative path spellings contend on the same queue.
 * @param locks - Lock queue map (shared across stores via {@link getSharedFileLocks}).
 * @param filePath - File the cycle reads and writes.
 * @param cycle - The read-modify-write work.
 * @returns Whatever `cycle` returns.
 */
export async function withFileLock<T>(
  locks: Map<string, Promise<unknown>>,
  filePath: string,
  cycle: () => Promise<T>,
): Promise<T> {
  const key = resolve(filePath).toLowerCase()
  const previous = locks.get(key) ?? Promise.resolve()
  // A rejected predecessor must not reject this cycle; only its completion matters.
  const next = previous.then(cycle, cycle)
  // Retain only the settled tail so a failing cycle never leaves an unhandled
  // rejection behind when no successor arrives; the caller still receives `next`.
  const tail = next.catch(() => undefined)
  locks.set(key, tail)
  try {
    return await next
  } finally {
    if (locks.get(key) === tail) locks.delete(key)
  }
}

/**
 * Write a file so a reader never observes a partial value.
 *
 * The bytes land in a sibling temp file and a rename publishes them. On Windows
 * a rename over an existing file can fail with EPERM/EACCES while another handle
 * holds the target, so the rename is retried briefly; falling back to an
 * in-place overwrite is not an option, because a crash mid-write leaves a
 * truncated asset that no later load can parse.
 * @param filePath - Destination path.
 * @param data - Bytes to write.
 * @throws When the temp write fails, or the rename keeps failing past the retries.
 */
export async function atomicWriteFile(filePath: string, data: string | Uint8Array): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(tempPath, data)
  let lastError: unknown
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rename(tempPath, filePath)
      return
    } catch (error: unknown) {
      lastError = error
      // Every filesystem error carries `code`, so the fallback is unreachable.
      /* v8 ignore start -- a filesystem error always carries a code */
      const code = error !== null && typeof error === 'object' && 'code' in error
        ? (error as { code?: string }).code
        : undefined
      // The temp file is written in the destination directory, so a rename there
      // fails only with one of the three retryable codes.
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') break
      /* v8 ignore stop */
      await new Promise<void>((resolve) => { setTimeout(resolve, 20 * (attempt + 1)) })
    }
  }
  // `force` makes the removal succeed even when the temp file is already gone.
  /* v8 ignore next 2 -- a forced removal does not fail */
  await rm(tempPath, { force: true }).catch(() => undefined)
  throw lastError
}

/**
 * Read one JSON asset file, distinguishing absence from corruption.
 *
 * A missing file is a normal "not stored yet" answer; an unparsable file is a
 * durable-state fault that must fail loud, because returning `null` there makes a
 * truncated asset disappear from listings while the file still occupies its id.
 * @param filePath - Absolute path to the JSON file.
 * @returns The parsed value, or `null` only when the file does not exist.
 * @throws When the file exists but cannot be read or parsed.
 */
export async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error: unknown) {
    // Every filesystem error carries `code`, so the fallback is unreachable.
    /* v8 ignore start -- a filesystem error always carries a code */
    const code = error !== null && typeof error === 'object' && 'code' in error
      ? (error as { code?: string }).code
      : undefined
    /* v8 ignore stop */
    if (code === 'ENOENT') return null
    throw error
  }
  try {
    return JSON.parse(raw) as T
  } catch (error: unknown) {
    throw new Error(
      // `JSON.parse` throws a `SyntaxError`, never a non-Error value.
      /* v8 ignore next -- JSON.parse always throws an Error */
      `tavern asset ${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

/**
 * Read one JSON asset file for a directory listing or a startup scan.
 *
 * Unlike {@link readJsonSafe}, an unparsable file is skipped rather than thrown:
 * one truncated asset must not stop the whole library from loading. Callers that
 * need the fault reported read through `readJsonSafe` by id.
 * @param filePath - Absolute path to the JSON file.
 * @returns The parsed value, or `null` when the file is missing or unparsable.
 */
export async function readJsonListing<T>(filePath: string): Promise<T | null> {
  try {
    return await readJsonSafe<T>(filePath)
  } catch {
    // One unparsable asset must not stop a directory listing or the startup
    // scan; an id lookup still goes through readJsonSafe and reports it.
    return null
  }
}

/** Replace the element at `idx`, or append `next` when `idx` is negative. */
export function replaceOrAppend<T>(items: readonly T[], idx: number, next: T): T[] {
  return idx >= 0 ? items.map((item, i) => (i === idx ? next : item)) : [...items, next]
}
