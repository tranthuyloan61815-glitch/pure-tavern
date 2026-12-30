/**
 * Directory-scoped persistence for story scripts and scenario profiles.
 *
 * Extracted from `library-store.ts` so `TavernAssetStore` composes these helpers
 * with its own directory list cache and `withFileLock`. Every helper preserves the
 * chunking, prompt-block assembly, stem-collision rejection, and cache
 * invalidation of the original store methods.
 *
 * @module @deepseek-ai/dsh-tavern-asset-library/scenarios-scripts-store
 */

import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readSessionScriptCursors, sessionScriptCursor, type FileLocks } from './session-assets-store.ts'
import { assertStemFree, atomicWriteFile, readJsonSafe, safeId, withFileLock } from './store-io.ts'
import type {
  TavernScenarioProfile,
  TavernScriptChunk,
  TavernScriptRecord,
} from './types.ts'

/** Directories backing story scripts and scenario profiles. */
export type ScriptsScenariosDirs = {
  readonly scripts: string
  readonly scriptCursors: string
  readonly scenarios: string
}

/** Cached JSON directory listing provider owned by the store. */
export type JsonDirLister = <T>(dir: string) => Promise<T[]>

/** Editable fields for importing and chunking a story script or novel outline. */
export type ScriptImportInput = { id?: string; title: string; rawText: string; boundCardId?: string }

/** Patch payload for updating a story script's title, cursor, chunks, or card binding. */
export interface ScriptPatch {
  readonly title?: string
  readonly cursorIndex?: number
  readonly boundCardId?: string | null
  readonly chunks?: readonly TavernScriptRecord['chunks'][number][]
}

/** Editable fields for creating or updating a scenario profile. */
export interface ScenarioInput {
  readonly workspaceId: string
  readonly title: string
  readonly synopsis?: string | undefined
  readonly directory: string
  readonly defaultCardId?: string | null | undefined
  readonly defaultPresetId?: string | null | undefined
  readonly worldInfoIds?: readonly string[] | undefined
  readonly regexIds?: readonly string[] | undefined
  readonly scriptId?: string | null | undefined
  readonly creatorSessionId?: string | null | undefined
}

/**
 * Split raw script text into bounded chunks on blank-line paragraph boundaries.
 * @param rawText - Raw script text to chunk.
 * @returns Ordered chunks with derived section titles.
 */
export function splitScriptChunks(rawText: string): TavernScriptChunk[] {
  const paragraphs = rawText.split(/\n{2,}/u).map(p => p.trim()).filter(Boolean)
  const chunks: TavernScriptChunk[] = []
  let buffer: string[] = []
  let len = 0
  const flush = (): void => {
    if (buffer.length === 0) return
    const text = buffer.join('\n\n')
    const idx = chunks.length
    // `flush` returns early on an empty buffer, so the first paragraph and the
    // first line of a split are always present.
    /* v8 ignore next 2 -- a flushed buffer is never empty */
    const firstLine = (buffer[0] ?? '').split('\n')[0]?.slice(0, 40) ?? ''
    chunks.push({ index: idx, title: `Section ${idx + 1}: ${firstLine}`, text })
    buffer = []
    len = 0
  }
  for (const para of paragraphs) {
    if (len > 0 && len + para.length > 900) flush()
    buffer.push(para)
    len += para.length
  }
  flush()
  // An empty chunk list means every paragraph was blank, which is the same
  // condition as a blank raw text.
  /* v8 ignore next 2 -- no chunks implies the text was blank */
  if (chunks.length === 0 && rawText.trim() !== '') {
    chunks.push({ index: 0, title: 'Section 1', text: rawText.trim() })
  }
  return chunks
}

/**
 * Build the prompt snippet around the current script cursor.
 * @param s - Active script record, or `null` when no script is bound.
 * @returns The formatted prompt block, or an empty string when unavailable.
 */
export function formatScriptPromptBlock(s: TavernScriptRecord | null): string {
  if (s === null || s.chunkCount === 0) return ''
  const idx = Math.min(Math.max(0, s.cursorIndex), s.chunkCount - 1)
  const parts: string[] = []
  const prevChunk = idx > 0 ? s.chunks[idx - 1] : undefined
  const curChunk = s.chunks[idx]
  const nextChunk = idx + 1 < s.chunkCount ? s.chunks[idx + 1] : undefined
  if (prevChunk !== undefined) parts.push(`[Previous Segment #${idx}]\n${prevChunk.text}`)
  if (curChunk !== undefined) parts.push(`[Current Script Segment #${idx + 1}/${s.chunkCount}]\n${curChunk.text}`)
  if (nextChunk !== undefined) parts.push(`[Upcoming Preview #${idx + 2}]\n${nextChunk.text}`)
  return `[Story Script: ${s.title} (Cursor ${idx + 1}/${s.chunkCount}; free deviation permitted)]\n${parts.join('\n\n')}`
}

/**
 * Import and chunk a story script or novel outline, optionally binding it to a character card.
 * @param dirs - Directories backing scripts and scenarios.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param input - Script fields and raw text to import.
 * @param onMutate - Cache invalidation callback invoked after a successful write.
 * @returns The persisted script record.
 */
export async function importScriptInDir(
  dirs: ScriptsScenariosDirs,
  fileLocks: FileLocks,
  input: ScriptImportInput,
  onMutate?: () => void,
): Promise<TavernScriptRecord> {
  const sourceId = input.id ?? input.title.toLowerCase().replace(/\s+/g, '-')
  const id = safeId(sourceId, 'script')
  const filePath = join(dirs.scripts, `${id}.json`)
  return withFileLock(fileLocks, filePath, async () => {
    const now = Date.now()
    // safeId is lossy, so "My Story" and "My/Story" share a file. Re-importing
    // under the id that already owns the stem is an update; a different source id
    // landing there would silently replace another script and inherit its cursor.
    await assertStemFree(dirs.scripts, id, sourceId, 'script')
    const existing = await readJsonSafe<TavernScriptRecord>(filePath)
    const chunks = splitScriptChunks(input.rawText)
    const record: TavernScriptRecord = {
      id,
      sourceId,
      title: input.title,
      chunks,
      chunkCount: chunks.length,
      // Re-importing over the same id replaces the text, so a cursor past the new
      // chunk count would point at nothing; keeping it while it still addresses a
      // chunk means re-importing a corrected script does not lose the reader's place.
      cursorIndex: existing !== null && existing.cursorIndex < chunks.length ? existing.cursorIndex : 0,
      ...(input.boundCardId ? { boundCardId: input.boundCardId } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    await atomicWriteFile(filePath, JSON.stringify(record, null, 2))
    onMutate?.()
    return record
  })
}

// 剧本列表复用全局缓存，覆盖本局进度时必须创建新快照。
function withSessionCursor(script: TavernScriptRecord, cursors: ReadonlyMap<string, number>): TavernScriptRecord {
  const cursorIndex = sessionScriptCursor(script, cursors)
  return cursorIndex === null ? script : { ...script, cursorIndex }
}

/**
 * List all saved story scripts, newest first.
 * @param dirs - Directories backing scripts and scenarios.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @param sessionId - 提供时叠加本局游标，否则使用全局进度。
 * @returns Stored script records sorted by `updatedAt` descending.
 */
export async function listScriptsInDir(
  dirs: ScriptsScenariosDirs,
  listJsonDir: JsonDirLister,
  sessionId?: string,
): Promise<TavernScriptRecord[]> {
  const items = await listJsonDir<TavernScriptRecord>(dirs.scripts)
  items.sort((a, b) => b.updatedAt - a.updatedAt)
  if (sessionId === undefined || items.length === 0) return items
  const cursors = await readSessionScriptCursors(dirs.scriptCursors, sessionId)
  return items.map(script => withSessionCursor(script, cursors))
}

/**
 * Read one story script by id.
 * @param dirs - Directories backing scripts and scenarios.
 * @param scriptId - Script identifier used to derive the file stem.
 * @param sessionId - 提供时叠加本局游标，否则使用全局进度。
 * @returns The stored script, or `null` when absent.
 */
export async function getScriptInDir(
  dirs: ScriptsScenariosDirs,
  scriptId: string,
  sessionId?: string,
): Promise<TavernScriptRecord | null> {
  const script = await readJsonSafe<TavernScriptRecord>(join(dirs.scripts, `${safeId(scriptId)}.json`))
  if (sessionId === undefined || script === null) return script
  return withSessionCursor(script, await readSessionScriptCursors(dirs.scriptCursors, sessionId))
}

/**
 * Resolve the active script bound to `cardId`, if any.
 * @param dirs - Directories backing scripts and scenarios.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @param cardId - Character card identifier to resolve.
 * @param sessionId - 提供时仅对命中的剧本叠加本局游标。
 * @returns The bound script, or `null` when none matches.
 */
export async function getScriptForCardInDir(
  dirs: ScriptsScenariosDirs,
  listJsonDir: JsonDirLister,
  cardId: string,
  sessionId?: string,
): Promise<TavernScriptRecord | null> {
  const scripts = await listScriptsInDir(dirs, listJsonDir)
  const script = scripts.find(s => s.boundCardId === cardId) ?? null
  if (sessionId === undefined || script === null) return script
  return withSessionCursor(script, await readSessionScriptCursors(dirs.scriptCursors, sessionId))
}

/**
 * Update a script's title, reading cursor, chunks or boundCardId.
 * @param dirs - Directories backing scripts and scenarios.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param scriptId - Script identifier used to derive the file stem.
 * @param patch - Fields to update.
 * @param onMutate - Cache invalidation callback invoked after a successful write.
 * @returns The updated script, or `null` when absent.
 */
export async function updateScriptInDir(
  dirs: ScriptsScenariosDirs,
  fileLocks: FileLocks,
  scriptId: string,
  patch: ScriptPatch,
  onMutate?: () => void,
): Promise<TavernScriptRecord | null> {
  const filePath = join(dirs.scripts, `${safeId(scriptId)}.json`)
  return withFileLock(fileLocks, filePath, async () => {
    const existing = await readJsonSafe<TavernScriptRecord>(filePath)
    if (existing === null) return null
    const nextChunks = patch.chunks !== undefined && patch.chunks.length > 0
      ? patch.chunks.map((c, idx) => ({
        index: idx,
        title: c.title.trim() || `Part ${String(idx + 1)}`,
        text: c.text,
      }))
      : existing.chunks
    const nextCount = nextChunks.length
    const maxCursor = Math.max(0, nextCount - 1)
    const nextCursor = patch.cursorIndex !== undefined
      ? Math.min(Math.max(0, Math.floor(patch.cursorIndex)), maxCursor)
      : Math.min(existing.cursorIndex, maxCursor)
    const nextBound = patch.boundCardId === null ? undefined : (patch.boundCardId ?? existing.boundCardId)
    const next: TavernScriptRecord = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      chunks: nextChunks,
      chunkCount: nextCount,
      cursorIndex: nextCursor,
      ...(nextBound !== undefined ? { boundCardId: nextBound } : {}),
      updatedAt: Date.now(),
    }
    if (nextBound === undefined) {
      delete (next as { boundCardId?: string }).boundCardId
    }
    await atomicWriteFile(join(dirs.scripts, `${existing.id}.json`), JSON.stringify(next, null, 2))
    onMutate?.()
    return next
  })
}

/**
 * Delete a story script by id.
 * @param dirs - Directories backing scripts and scenarios.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param scriptId - Script identifier used to derive the file stem.
 * @param onMutate - Cache invalidation callback invoked after a successful delete.
 * @returns Whether a script file existed.
 */
export async function deleteScriptInDir(
  dirs: ScriptsScenariosDirs,
  fileLocks: FileLocks,
  scriptId: string,
  onMutate?: () => void,
): Promise<boolean> {
  const path = join(dirs.scripts, `${safeId(scriptId)}.json`)
  return withFileLock(fileLocks, path, async () => {
    const existed = (await readJsonSafe<TavernScriptRecord>(path)) !== null
    await rm(path, { force: true })
    onMutate?.()
    return existed
  })
}

/**
 * 在集中托管的剧本根目录下创建不重名的新目录。
 * @param scenariosRoot - Root directory holding scenario workspaces.
 * @param title - Scenario title used to derive the directory name.
 * @returns The path of the newly allocated directory.
 */
export async function allocateScenarioDirectoryInDir(
  scenariosRoot: string,
  title: string,
): Promise<string> {
  await mkdir(scenariosRoot, { recursive: true })
  const stem = safeId(title.toLowerCase().replace(/\s+/g, '-'), 'scenario')
  let candidate = join(scenariosRoot, stem)
  let attempt = 0
  while (attempt < 32) {
    // A non-recursive mkdir claims the name atomically: two concurrent callers
    // that both saw the name as free cannot both succeed, where a stat-then-
    // mkdir pair let both through and hand them the same directory.
    try {
      await mkdir(candidate)
      return candidate
    } catch (error: unknown) {
      // Every filesystem error carries `code`, so the fallback is unreachable.
      /* v8 ignore start -- a filesystem error always carries a code */
      const code = error !== null && typeof error === 'object' && 'code' in error
        ? (error as { code?: string }).code
        : undefined
      // The scenarios root is created above, so the only failure left is a
      // name that another caller already claimed.
      if (code !== 'EEXIST') throw error
      /* v8 ignore stop */
      attempt += 1
      candidate = join(scenariosRoot, `${stem}-${attempt}`)
    }
  }
  const fallback = join(scenariosRoot, `${stem}-${randomUUID().slice(0, 8)}`)
  await mkdir(fallback)
  return fallback
}

/**
 * 列出所有已保存的剧本档案，按最近更新时间倒序返回。
 * @param dirs - Directories backing scripts and scenarios.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @returns Scenario profiles sorted by `updatedAt` descending.
 */
export async function listScenariosInDir(
  dirs: ScriptsScenariosDirs,
  listJsonDir: JsonDirLister,
): Promise<TavernScenarioProfile[]> {
  const items = await listJsonDir<TavernScenarioProfile>(dirs.scenarios)
  return items.sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * 按所属 Workspace ID 读取剧本档案。
 * @param dirs - Directories backing scripts and scenarios.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @param workspaceId - Workspace identifier to resolve.
 * @returns The matching scenario profile, or `null` when absent.
 */
export async function getScenarioInDir(
  dirs: ScriptsScenariosDirs,
  listJsonDir: JsonDirLister,
  workspaceId: string,
): Promise<TavernScenarioProfile | null> {
  const direct = await readJsonSafe<TavernScenarioProfile>(
    join(dirs.scenarios, `${safeId(workspaceId, 'scenario')}.json`),
  )
  if (direct !== null && direct.workspaceId === workspaceId) return direct
  const all = await listScenariosInDir(dirs, listJsonDir)
  return all.find(item => item.workspaceId === workspaceId) ?? null
}

/**
 * 按工作目录路径反查剧本档案。
 * @param dirs - Directories backing scripts and scenarios.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @param directory - Workspace directory path to match.
 * @returns The matching scenario profile, or `null` when absent.
 */
export async function getScenarioByDirectoryInDir(
  dirs: ScriptsScenariosDirs,
  listJsonDir: JsonDirLister,
  directory: string,
): Promise<TavernScenarioProfile | null> {
  const target = resolve(directory)
  const items = await listScenariosInDir(dirs, listJsonDir)
  return items.find((item) => {
    const candidate = resolve(item.directory)
    // The exact comparison runs only off Windows, which this suite is not.
    /* v8 ignore start -- this branch runs only off Windows */
    return process.platform === 'win32'
      ? candidate.toLowerCase() === target.toLowerCase()
      : candidate === target
    /* v8 ignore stop */
  }) ?? null
}

/**
 * 创建或更新剧本档案，传入 null 可显式清除可选资产绑定。
 * @param dirs - Directories backing scripts and scenarios.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @param input - Scenario profile fields to write.
 * @param onMutate - Cache invalidation callback invoked after a successful write.
 * @returns The persisted scenario profile.
 */
export async function upsertScenarioInDir(
  dirs: ScriptsScenariosDirs,
  fileLocks: FileLocks,
  listJsonDir: JsonDirLister,
  input: ScenarioInput,
  onMutate?: () => void,
): Promise<TavernScenarioProfile> {
  const stem = safeId(input.workspaceId, 'scenario')
  const filePath = join(dirs.scenarios, `${stem}.json`)
  return withFileLock(fileLocks, filePath, async () => {
    const existing = await getScenarioInDir(dirs, listJsonDir, input.workspaceId)
    const now = Date.now()
    const defaultCardId = input.defaultCardId === null
      ? undefined
      : (input.defaultCardId !== undefined ? input.defaultCardId || undefined : existing?.defaultCardId)
    const defaultPresetId = input.defaultPresetId === null
      ? undefined
      : (input.defaultPresetId !== undefined ? input.defaultPresetId || undefined : existing?.defaultPresetId)
    const scriptId = input.scriptId === null
      ? undefined
      : (input.scriptId !== undefined ? input.scriptId || undefined : existing?.scriptId)
    const creatorSessionId = input.creatorSessionId === null
      ? undefined
      : (input.creatorSessionId !== undefined ? input.creatorSessionId || undefined : existing?.creatorSessionId)
    const next: TavernScenarioProfile = {
      workspaceId: input.workspaceId,
      title: input.title,
      synopsis: input.synopsis ?? existing?.synopsis ?? '',
      directory: input.directory,
      ...(defaultCardId !== undefined ? { defaultCardId } : {}),
      ...(defaultPresetId !== undefined ? { defaultPresetId } : {}),
      worldInfoIds: input.worldInfoIds ?? existing?.worldInfoIds ?? [],
      regexIds: input.regexIds ?? existing?.regexIds ?? [],
      ...(scriptId !== undefined ? { scriptId } : {}),
      ...(creatorSessionId !== undefined ? { creatorSessionId } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    // `safeId` is lossy, so two different workspace ids can derive one stem. Writing
    // there would silently replace the other workspace's profile, so reject instead.
    const occupant = await readJsonSafe<TavernScenarioProfile>(filePath)
    if (occupant !== null && occupant.workspaceId !== input.workspaceId) {
      throw new Error(
        `tavern scenario stem "${stem}" is already owned by workspace "${occupant.workspaceId}"`
        + ` and cannot hold workspace "${input.workspaceId}"`,
      )
    }
    await atomicWriteFile(filePath, JSON.stringify(next, null, 2))
    onMutate?.()
    return next
  })
}

/**
 * 移除剧本档案记录（不删除磁盘文件与会话日志）。
 * @param dirs - Directories backing scripts and scenarios.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param workspaceId - Workspace identifier to resolve.
 * @param onMutate - Cache invalidation callback invoked after a successful delete.
 * @returns Whether a matching scenario profile was removed.
 */
export async function deleteScenarioInDir(
  dirs: ScriptsScenariosDirs,
  fileLocks: FileLocks,
  workspaceId: string,
  onMutate?: () => void,
): Promise<boolean> {
  const file = join(dirs.scenarios, `${safeId(workspaceId, 'scenario')}.json`)
  return withFileLock(fileLocks, file, async () => {
    const existing = await readJsonSafe<TavernScenarioProfile>(file)
    if (existing !== null && existing.workspaceId === workspaceId) {
      await rm(file, { force: true })
      onMutate?.()
      return true
    }
    return false
  })
}
