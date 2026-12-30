/**
 * Directory-scoped persistence for per-session assets and user profiles.
 *
 * Extracted from `library-store.ts` so `TavernAssetStore` composes these helpers
 * with its own directory list cache and `withFileLock`. Every helper preserves the
 * file naming, locking, legacy `rawAnswers` normalization, and incremental cast
 * field preservation of the original store methods.
 *
 * @module @deepseek-ai/dsh-tavern-asset-library/session-assets-store
 */

import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  atomicWriteFile,
  getSharedFileLocks,
  readJsonSafe,
  replaceOrAppend,
  safeId,
  sanitizeIdStem,
  withFileLock,
} from './store-io.ts'
import type {
  TavernAuthorsNote,
  TavernBookmark,
  TavernCastMember,
  TavernContextBudget,
  TavernGroupConfig,
  TavernMemoryEntry,
  TavernProfileAnswer,
  TavernScriptRecord,
  TavernSessionConfigRecord,
  TavernSessionProfileSnapshot,
  TavernUserProfile,
} from './types.ts'

/** Directories backing per-session memories, cast sheets, bookmarks, user profiles, and session configs. */
export type SessionAssetDirs = {
  readonly memories: string
  readonly cast: string
  readonly bookmarks: string
  readonly profile: string
  readonly sessionProfiles: string
  readonly sessionConfigs: string
}

/** Editable fields for creating or updating a named story bookmark / save slot. */
export type BookmarkInput =
  Omit<TavernBookmark, 'id' | 'sessionId' | 'createdAt' | 'updatedAt'> & { id?: string }

/** Patch payload for updating per-session configuration (`null` clears optional sections). */
export interface SessionConfigPatch {
  /** 仅当锁内读到的下一位发言人仍是本次已使用的角色时才清除指定。 */
  readonly consumeNextSpeakerCardId?: string
  readonly authorsNote?: { readonly [K in keyof TavernAuthorsNote]?: TavernAuthorsNote[K] | undefined } | null | undefined
  readonly contextBudget?: { readonly [K in keyof TavernContextBudget]?: TavernContextBudget[K] | undefined } | null | undefined
  readonly groupConfig?: { readonly [K in keyof TavernGroupConfig]?: TavernGroupConfig[K] | undefined } | null | undefined
  readonly autoRecallRelevantFloors?: boolean | undefined
  readonly autoRecallTopK?: number | undefined
}

/** Per-path read-modify-write queue owned by the store instance. */
export type FileLocks = Map<string, Promise<unknown>>

// safeId 会截断标识并合并特殊字符；散列完整标识，避免不同会话在大小写不敏感或长前缀磁盘上共用文件。
function sessionAssetHashPath(dir: string, sessionId: string): string {
  return join(dir, `${createHash('sha256').update(sessionId).digest('hex')}.json`)
}

// 仅用于读取旧版未散列文件；纯特殊字符标识返回 null，避免每次调用生成随机文件名。
function legacySessionAssetPath(dir: string, sessionId: string): string | null {
  const stem = sanitizeIdStem(sessionId)
  return stem ? join(dir, `${stem}.json`) : null
}

function isOwnedRecord(value: unknown, sessionId: string): boolean {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && 'sessionId' in value
    && value.sessionId === sessionId
}

function isOwnedArray(value: unknown, sessionId: string): boolean {
  return Array.isArray(value) && value.every(item => isOwnedRecord(item, sessionId))
}

async function readSessionRecord<T extends { readonly sessionId: string }>(
  dir: string,
  sessionId: string,
): Promise<T | null> {
  const hashedPath = sessionAssetHashPath(dir, sessionId)
  const hashed = await readJsonSafe<T>(hashedPath)
  if (hashed !== null) {
    if (!isOwnedRecord(hashed, sessionId)) {
      throw new Error(`tavern session asset "${hashedPath}" does not belong to session "${sessionId}"`)
    }
    return hashed
  }
  const legacyPath = legacySessionAssetPath(dir, sessionId)
  if (legacyPath === null) return null
  const legacy = await readJsonSafe<T>(legacyPath)
  if (legacy === null || !isOwnedRecord(legacy, sessionId)) return null
  return legacy
}

async function readSessionList<T extends { readonly sessionId: string }>(
  dir: string,
  sessionId: string,
): Promise<T[]> {
  const hashedPath = sessionAssetHashPath(dir, sessionId)
  const hashed = await readJsonSafe<T[]>(hashedPath)
  if (hashed !== null) {
    if (!isOwnedArray(hashed, sessionId)) {
      throw new Error(`tavern session asset "${hashedPath}" does not belong to session "${sessionId}"`)
    }
    return hashed
  }
  const legacyPath = legacySessionAssetPath(dir, sessionId)
  if (legacyPath === null) return []
  const legacy = await readJsonSafe<T[]>(legacyPath)
  if (legacy === null || !isOwnedArray(legacy, sessionId)) return []
  return legacy
}

function scriptCursorPath(dir: string, sessionId: string): string {
  return sessionAssetHashPath(dir, sessionId)
}

/**
 * 一次读取本局的全部剧本进度，供单个剧本与工作室列表共用。
 * @param dir - 会话游标目录。
 * @param sessionId - 会话标识。
 * @returns 按剧本规范标识索引的进度；从未设置时为空。
 */
export async function readSessionScriptCursors(dir: string, sessionId: string): Promise<ReadonlyMap<string, number>> {
  const saved = await readJsonSafe<Record<string, number>>(scriptCursorPath(dir, sessionId))
  if (saved === null) return new Map()
  if (typeof saved !== 'object' || Array.isArray(saved) || !Object.values(saved).every(Number.isSafeInteger)) {
    throw new Error('会话剧本进度格式无效，请检查游标文件。')
  }
  return new Map(Object.entries(saved))
}

function clampScriptCursor(script: TavernScriptRecord, cursorIndex: number): number {
  return Math.max(0, Math.min(Math.floor(cursorIndex), script.chunks.length - 1))
}

/**
 * 剧本缩短后重新限制本局游标，避免读取不存在的分幕。
 * @param script - 当前全局剧本。
 * @param cursors - 当前会话的剧本进度。
 * @returns 本局游标；未设置时返回 null，保留对全局默认值的继承。
 */
export function sessionScriptCursor(script: TavernScriptRecord, cursors: ReadonlyMap<string, number>): number | null {
  const cursor = cursors.get(script.id)
  return cursor === undefined ? null : clampScriptCursor(script, cursor)
}

/**
 * 在同一把文件锁下合并本局各剧本的进度，防止并发覆盖。
 * @param dir - 会话游标目录。
 * @param fileLocks - 资产仓库的文件锁队列。
 * @param sessionId - 会话标识。
 * @param script - 目标剧本快照。
 * @param cursorIndex - 从零开始的目标分幕索引。
 * @returns 限制到剧本范围并持久化的游标；空剧本为零。
 */
export async function setSessionScriptCursorInDir(
  dir: string,
  fileLocks: FileLocks,
  sessionId: string,
  script: TavernScriptRecord,
  cursorIndex: number,
): Promise<number> {
  if (!Number.isFinite(cursorIndex)) throw new RangeError('剧本游标必须是有限数值。')
  const filePath = scriptCursorPath(dir, sessionId)
  return withFileLock(fileLocks, filePath, async () => {
    const cursors = await readSessionScriptCursors(dir, sessionId)
    const next = clampScriptCursor(script, cursorIndex)
    await atomicWriteFile(filePath, JSON.stringify({ ...Object.fromEntries(cursors), [script.id]: next }, null, 2))
    return next
  })
}

/** Editable fields for creating or updating a stored memory entry. */
export type MemoryInput =
  Omit<TavernMemoryEntry, 'id' | 'sessionId' | 'createdAt' | 'updatedAt'> & { id?: string }

/** Editable fields for creating or updating a stored NPC cast member. */
export type CastMemberInput =
  Omit<TavernCastMember, 'id' | 'sessionId' | 'updatedAt'> & { id?: string }

/** Editable fields for updating the global user profile, including `confirm`. */
export type UserProfilePatch = Partial<TavernUserProfile> & { readonly confirm?: boolean }

/**
 * List all memory entries recorded for a session.
 * @param dirs - Directories backing the session assets.
 * @param sessionId - Session identifier used to derive the file stem.
 * @returns The stored entries, or an empty array when none exist.
 */
export async function listMemoriesInDir(
  dirs: SessionAssetDirs,
  sessionId: string,
): Promise<TavernMemoryEntry[]> {
  return readSessionList<TavernMemoryEntry>(dirs.memories, sessionId)
}

/**
 * Append or update a memory/summary entry for a session.
 * @param dirs - Directories backing the session assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param sessionId - Session identifier used to derive the file stem.
 * @param entry - Memory fields to write.
 * @returns The persisted entry.
 */
export async function upsertMemoryInDir(
  dirs: SessionAssetDirs,
  fileLocks: FileLocks,
  sessionId: string,
  entry: MemoryInput,
): Promise<TavernMemoryEntry> {
  const filePath = sessionAssetHashPath(dirs.memories, sessionId)
  return withFileLock(fileLocks, filePath, async () => {
    const all = await listMemoriesInDir(dirs, sessionId)
    const now = Date.now()
    // A timestamp alone collides when two entries are written in the same
    // millisecond, so a random suffix keeps the second from overwriting the first.
    const id = safeId(entry.id ?? `mem-${now}-${randomUUID().slice(0, 8)}`, 'mem')
    const idx = all.findIndex(m => m.id === id)
    const existing = idx >= 0 ? all[idx] : undefined
    const next: TavernMemoryEntry = {
      ...entry,
      id,
      sessionId,
      createdAt: existing !== undefined ? existing.createdAt : now,
      updatedAt: now,
    }
    await atomicWriteFile(filePath, JSON.stringify(replaceOrAppend(all, idx, next), null, 2))
    return next
  })
}

/**
 * Delete one memory entry by id from a session.
 * @param dirs - Directories backing the session assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param sessionId - Session identifier used to derive the file stem.
 * @param memoryId - Id of the memory entry to remove.
 * @returns Whether an entry was removed.
 */
export async function deleteMemoryInDir(
  dirs: SessionAssetDirs,
  fileLocks: FileLocks,
  sessionId: string,
  memoryId: string,
): Promise<boolean> {
  const filePath = sessionAssetHashPath(dirs.memories, sessionId)
  return withFileLock(fileLocks, filePath, async () => {
    const all = await listMemoriesInDir(dirs, sessionId)
    const next = all.filter(m => m.id !== memoryId)
    if (next.length === all.length) return false
    await atomicWriteFile(filePath, JSON.stringify(next, null, 2))
    return true
  })
}

/**
 * List NPC cast members tracked in a session.
 * @param dirs - Directories backing the session assets.
 * @param sessionId - Session identifier used to derive the file stem.
 * @returns The stored cast members, or an empty array when none exist.
 */
export async function listCastInDir(
  dirs: SessionAssetDirs,
  sessionId: string,
): Promise<TavernCastMember[]> {
  return readSessionList<TavernCastMember>(dirs.cast, sessionId)
}

/**
 * Create or update an NPC cast member sheet in a session.
 *
 * Incremental fields from the existing sheet (`presentInScene`,
 * `relationshipStage`, `currentState`, `milestones`, `secrets`) are preserved
 * unless explicitly supplied in `member`.
 * @param dirs - Directories backing the session assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param sessionId - Session identifier used to derive the file stem.
 * @param member - Cast member fields to write.
 * @returns The persisted cast member.
 */
export async function upsertCastMemberInDir(
  dirs: SessionAssetDirs,
  fileLocks: FileLocks,
  sessionId: string,
  member: CastMemberInput,
): Promise<TavernCastMember> {
  const filePath = sessionAssetHashPath(dirs.cast, sessionId)
  return withFileLock(fileLocks, filePath, async () => {
    const all = await listCastInDir(dirs, sessionId)
    const now = Date.now()
    const id = safeId(member.id ?? member.name.toLowerCase().replace(/\s+/g, '-'), 'cast')
    // An explicit id addresses that member alone, so renaming one member onto
    // another's name cannot overwrite the other record.
    const idx = member.id !== undefined
      ? all.findIndex(m => m.id === id)
      : all.findIndex(m => m.id === id || m.name === member.name)
    const existing = idx >= 0 ? all[idx] : undefined
    const next: TavernCastMember = {
      ...(existing?.presentInScene !== undefined ? { presentInScene: existing.presentInScene } : {}),
      ...(existing?.relationshipStage !== undefined ? { relationshipStage: existing.relationshipStage } : {}),
      ...(existing?.currentState !== undefined ? { currentState: existing.currentState } : {}),
      ...(existing?.milestones !== undefined ? { milestones: existing.milestones } : {}),
      ...(existing?.secrets !== undefined ? { secrets: existing.secrets } : {}),
      ...member,
      id: existing !== undefined ? existing.id : id,
      sessionId,
      updatedAt: now,
    }
    await atomicWriteFile(filePath, JSON.stringify(replaceOrAppend(all, idx, next), null, 2))
    return next
  })
}

/**
 * 在演员表写锁内合并已有角色的增量修改。
 * @param dirs - 会话资产目录。
 * @param fileLocks - 存储实例的文件锁。
 * @param sessionId - 会话标识。
 * @param memberId - 已保存的角色标识。
 * @param updater - 基于锁内最新档案同步计算新值。
 * @returns 更新后的档案，角色已删除时返回 null。
 */
export async function patchCastMemberInDir(
  dirs: SessionAssetDirs,
  fileLocks: FileLocks,
  sessionId: string,
  memberId: string,
  updater: (current: TavernCastMember) => TavernCastMember,
): Promise<TavernCastMember | null> {
  const filePath = sessionAssetHashPath(dirs.cast, sessionId)
  return withFileLock(fileLocks, filePath, async () => {
    const all = await listCastInDir(dirs, sessionId)
    const idx = all.findIndex(member => member.id === memberId)
    const current = all[idx]
    if (current === undefined) return null
    const next = { ...updater(current), id: current.id, sessionId, updatedAt: Date.now() }
    await atomicWriteFile(filePath, JSON.stringify(replaceOrAppend(all, idx, next), null, 2))
    return next
  })
}

/**
 * Delete one NPC cast member by id from a session.
 * @param dirs - Directories backing the session assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param sessionId - Session identifier used to derive the file stem.
 * @param memberId - Id of the cast member to remove.
 * @returns Whether a member was removed.
 */
export async function deleteCastMemberInDir(
  dirs: SessionAssetDirs,
  fileLocks: FileLocks,
  sessionId: string,
  memberId: string,
): Promise<boolean> {
  const filePath = sessionAssetHashPath(dirs.cast, sessionId)
  return withFileLock(fileLocks, filePath, async () => {
    const all = await listCastInDir(dirs, sessionId)
    const next = all.filter(m => m.id !== memberId)
    if (next.length === all.length) return false
    await atomicWriteFile(filePath, JSON.stringify(next, null, 2))
    return true
  })
}

/**
 * Read the global user preference profile, normalizing legacy string answers.
 * @param dirs - Directories backing the session assets.
 * @returns The stored profile, or an empty default profile when none is saved.
 */
export async function getUserProfileInDir(dirs: SessionAssetDirs): Promise<TavernUserProfile> {
  const saved = await readJsonSafe<TavernUserProfile>(join(dirs.profile, 'default.json'))
  if (saved === null) {
    return {
      rawAnswers: [],
      draftText: '',
      confirmedText: '',
      defaultEnabledNewGames: false,
      version: 0,
      updatedAt: Date.now(),
    }
  }
  // Older profiles stored answers as plain strings. Normalize them for the
  // current object shape without rewriting the file; the next update writes
  // the normalized array back.
  const storedAnswers: readonly (TavernProfileAnswer | string)[] = Array.isArray(saved.rawAnswers) ? saved.rawAnswers : []
  const rawAnswers = storedAnswers.flatMap((entry, index): TavernProfileAnswer[] => {
    if (typeof entry === 'string') {
      return [{
        id: `legacy-${index}`,
        topic: 'legacy',
        question: '',
        answer: entry,
        createdAt: 0,
      }]
    }
    return [entry]
  })
  return { ...saved, rawAnswers }
}

/**
 * Update the global user preference profile (draft / confirm / interview answer / default toggle).
 * @param dirs - Directories backing the session assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param patch - Profile fields to update, plus `confirm` to bump the version.
 * @returns The persisted profile.
 */
export async function updateUserProfileInDir(
  dirs: SessionAssetDirs,
  fileLocks: FileLocks,
  patch: UserProfilePatch,
): Promise<TavernUserProfile> {
  const filePath = join(dirs.profile, 'default.json')
  return withFileLock(fileLocks, filePath, async () => {
    const current = await getUserProfileInDir(dirs)
    const draftText = patch.draftText ?? current.draftText
    const nextVersion = patch.confirm ? current.version + 1 : current.version
    const confirmedText = patch.confirm ? (patch.confirmedText ?? draftText) : (patch.confirmedText ?? current.confirmedText)
    const next: TavernUserProfile = {
      rawAnswers: patch.rawAnswers ?? current.rawAnswers,
      draftText: patch.confirm ? confirmedText : draftText,
      confirmedText,
      defaultEnabledNewGames: patch.defaultEnabledNewGames ?? current.defaultEnabledNewGames,
      version: nextVersion,
      updatedAt: Date.now(),
    }
    await atomicWriteFile(filePath, JSON.stringify(next, null, 2))
    return next
  })
}

/**
 * Freeze the confirmed user profile for a newly started session.
 * @param dirs - Directories backing the session assets.
 * @param sessionId - Session identifier used to derive the snapshot file stem.
 * @param forceEnable - Override the profile's default-enabled toggle.
 * @param fileLocks - Per-path read-modify-write queue (defaults to shared process-wide locks).
 * @returns The written snapshot.
 */
export async function freezeUserProfileInDir(
  dirs: SessionAssetDirs,
  sessionId: string,
  forceEnable?: boolean,
  fileLocks: FileLocks = getSharedFileLocks(),
): Promise<TavernSessionProfileSnapshot> {
  const filePath = sessionAssetHashPath(dirs.sessionProfiles, sessionId)
  return withFileLock(fileLocks, filePath, async () => {
    const globalProfile = await getUserProfileInDir(dirs)
    const enabled = forceEnable !== undefined
      ? forceEnable
      : (globalProfile.defaultEnabledNewGames && globalProfile.confirmedText.trim() !== '')
    const snapshot: TavernSessionProfileSnapshot = {
      sessionId,
      frozenVersion: globalProfile.version,
      frozenText: enabled ? globalProfile.confirmedText.trim() : '',
      enabled,
      frozenAt: Date.now(),
    }
    await atomicWriteFile(filePath, JSON.stringify(snapshot, null, 2))
    return snapshot
  })
}

/**
 * Read the frozen user profile snapshot for a session, or null if not frozen.
 * @param dirs - Directories backing the session assets.
 * @param sessionId - Session identifier used to derive the file stem.
 * @returns The stored snapshot, or `null` when none exists.
 */
export async function getSessionUserProfileInDir(
  dirs: SessionAssetDirs,
  sessionId: string,
): Promise<TavernSessionProfileSnapshot | null> {
  return readSessionRecord<TavernSessionProfileSnapshot>(dirs.sessionProfiles, sessionId)
}

/**
 * List named story bookmarks / save slots saved for a session.
 * @param dirs - Directories backing the session assets.
 * @param sessionId - Session identifier used to derive the file stem.
 * @returns Bookmarks sorted newest first, or an empty array when none exist.
 */
export async function listBookmarksInDir(
  dirs: SessionAssetDirs,
  sessionId: string,
): Promise<TavernBookmark[]> {
  const raw = await readSessionList<TavernBookmark>(dirs.bookmarks, sessionId)
  return raw.sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * Create or update a named story bookmark / save slot in a session.
 * @param dirs - Directories backing the session assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param sessionId - Session identifier used to derive the file stem.
 * @param input - Bookmark fields to save.
 * @returns The persisted bookmark record.
 */
export async function upsertBookmarkInDir(
  dirs: SessionAssetDirs,
  fileLocks: FileLocks,
  sessionId: string,
  input: BookmarkInput,
): Promise<TavernBookmark> {
  const filePath = sessionAssetHashPath(dirs.bookmarks, sessionId)
  return withFileLock(fileLocks, filePath, async () => {
    const all = await listBookmarksInDir(dirs, sessionId)
    const now = Date.now()
    const id = safeId(input.id ?? `bm-${now}-${randomUUID().slice(0, 8)}`, 'bm')
    const idx = all.findIndex(b => b.id === id)
    const existing = idx >= 0 ? all[idx] : undefined
    const next: TavernBookmark = {
      id,
      sessionId,
      name: input.name.trim() || `Checkpoint #${String(input.floorNo)}`,
      note: input.note.trim(),
      floorNo: Math.max(0, Math.floor(input.floorNo)),
      targetSeq: Math.max(0, Math.floor(input.targetSeq)),
      ...(input.swipeIndex !== undefined ? { swipeIndex: Math.max(0, Math.floor(input.swipeIndex)) } : {}),
      ...(input.mvuSummary !== undefined && input.mvuSummary.trim() !== '' ? { mvuSummary: input.mvuSummary.trim() } : {}),
      createdAt: existing !== undefined ? existing.createdAt : now,
      updatedAt: now,
    }
    await atomicWriteFile(filePath, JSON.stringify(replaceOrAppend(all, idx, next), null, 2))
    return next
  })
}

/**
 * Delete one named bookmark by id from a session.
 * @param dirs - Directories backing the session assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param sessionId - Session identifier used to derive the file stem.
 * @param bookmarkId - Identifier of the bookmark to delete.
 * @returns Whether a bookmark was removed.
 */
export async function deleteBookmarkInDir(
  dirs: SessionAssetDirs,
  fileLocks: FileLocks,
  sessionId: string,
  bookmarkId: string,
): Promise<boolean> {
  const filePath = sessionAssetHashPath(dirs.bookmarks, sessionId)
  return withFileLock(fileLocks, filePath, async () => {
    const all = await listBookmarksInDir(dirs, sessionId)
    const next = all.filter(b => b.id !== bookmarkId)
    if (next.length === all.length) return false
    await atomicWriteFile(filePath, JSON.stringify(next, null, 2))
    return true
  })
}

/**
 * Read the persisted session configuration record (Author's Note, Context Budget, etc.).
 * @param dirs - Directories backing the session assets.
 * @param sessionId - Session identifier used to derive the file stem.
 * @returns The stored session config record, or `null` when none exists.
 */
export async function getSessionConfigInDir(
  dirs: SessionAssetDirs,
  sessionId: string,
): Promise<TavernSessionConfigRecord | null> {
  return readSessionRecord<TavernSessionConfigRecord>(dirs.sessionConfigs, sessionId)
}

const DEFAULT_AUTHORS_NOTE: TavernAuthorsNote = {
  content: '',
  enabled: false,
  depth: 4,
  role: 'system',
  interval: 1,
  position: 'in_chat',
  updatedAt: 0,
}

/**
 * 局部更新会话配置。作者注默认关闭，省略 enabled 时保留已有开关。
 * @param dirs - Directories backing the session assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param sessionId - Session identifier used to derive the file stem.
 * @param patch - Fields to merge or clear.
 * @returns The updated session configuration record.
 */
export async function updateSessionConfigInDir(
  dirs: SessionAssetDirs,
  fileLocks: FileLocks,
  sessionId: string,
  patch: SessionConfigPatch,
): Promise<TavernSessionConfigRecord> {
  const filePath = sessionAssetHashPath(dirs.sessionConfigs, sessionId)
  return withFileLock(fileLocks, filePath, async () => {
    const existing = await getSessionConfigInDir(dirs, sessionId)
    const now = Date.now()
    let nextNote = existing?.authorsNote
    if (patch.authorsNote === null) {
      nextNote = undefined
    } else if (patch.authorsNote !== undefined) {
      const baseNote = existing?.authorsNote ?? DEFAULT_AUTHORS_NOTE
      const rawDepth = patch.authorsNote.depth ?? baseNote.depth
      const rawInterval = patch.authorsNote.interval ?? baseNote.interval
      const rawRole = patch.authorsNote.role ?? baseNote.role
      const rawPos = patch.authorsNote.position ?? baseNote.position
      nextNote = {
        content: typeof patch.authorsNote.content === 'string' ? patch.authorsNote.content : baseNote.content,
        enabled: typeof patch.authorsNote.enabled === 'boolean' ? patch.authorsNote.enabled : baseNote.enabled,
        depth: Number.isFinite(rawDepth) ? Math.max(0, Math.min(100, Math.floor(rawDepth))) : baseNote.depth,
        role: rawRole,
        interval: Number.isFinite(rawInterval) ? Math.max(1, Math.min(50, Math.floor(rawInterval))) : baseNote.interval,
        position: rawPos,
        updatedAt: now,
      }
    }

    let nextBudget = existing?.contextBudget
    if (patch.contextBudget === null) {
      nextBudget = undefined
    } else if (patch.contextBudget !== undefined) {
      const baseBudget: TavernContextBudget = existing?.contextBudget ?? {
        maxContextTokens: 0,
        reserveResponseTokens: 1024,
        worldInfoBudgetRatio: 0.25,
        memoryBudgetRatio: 0.15,
        trimStrategy: 'keep_greeting_and_tail',
      }
      const maxCtx = patch.contextBudget.maxContextTokens ?? baseBudget.maxContextTokens
      const reserve = patch.contextBudget.reserveResponseTokens ?? baseBudget.reserveResponseTokens
      const wiRatio = patch.contextBudget.worldInfoBudgetRatio ?? baseBudget.worldInfoBudgetRatio
      const memRatio = patch.contextBudget.memoryBudgetRatio ?? baseBudget.memoryBudgetRatio
      const strategy = patch.contextBudget.trimStrategy ?? baseBudget.trimStrategy
      nextBudget = {
        maxContextTokens: Number.isFinite(maxCtx) ? Math.max(0, Math.floor(maxCtx)) : baseBudget.maxContextTokens,
        reserveResponseTokens: Number.isFinite(reserve) ? Math.max(0, Math.floor(reserve)) : baseBudget.reserveResponseTokens,
        worldInfoBudgetRatio: Number.isFinite(wiRatio) ? Math.min(0.8, Math.max(0.05, wiRatio)) : baseBudget.worldInfoBudgetRatio,
        memoryBudgetRatio: Number.isFinite(memRatio) ? Math.min(0.5, Math.max(0.05, memRatio)) : baseBudget.memoryBudgetRatio,
        trimStrategy: strategy,
      }
    }

    let nextGroup = existing?.groupConfig
    if (patch.groupConfig === null) {
      nextGroup = undefined
    } else if (patch.groupConfig !== undefined) {
      const baseGroup: TavernGroupConfig = existing?.groupConfig ?? {
        sessionId,
        enabled: false,
        memberCardIds: [],
        strategy: 'natural',
        talkativenessByCardId: {},
        mutedCardIds: [],
        allowSelfResponse: false,
        nextSpeakerCardId: null,
        lastSpeakerCardId: null,
        updatedAt: now,
      }
      const dedupe = (ids: readonly string[] | undefined): string[] => {
        const seen = new Set<string>()
        const out: string[] = []
        for (const id of ids ?? []) {
          const clean = id.trim()
          if (clean !== '' && !seen.has(clean)) { seen.add(clean); out.push(clean) }
        }
        return out
      }
      const rawTalk = patch.groupConfig.talkativenessByCardId ?? baseGroup.talkativenessByCardId
      const talkativenessByCardId: Record<string, number> = {}
      for (const [k, v] of Object.entries(rawTalk)) {
        if (k.trim() !== '') {
          talkativenessByCardId[k.trim()] = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.5
        }
      }
      let nextSpeaker = patch.groupConfig.nextSpeakerCardId !== undefined
        ? patch.groupConfig.nextSpeakerCardId
        : baseGroup.nextSpeakerCardId
      if (patch.consumeNextSpeakerCardId !== undefined && nextSpeaker === patch.consumeNextSpeakerCardId) nextSpeaker = null
      const lastSpeaker = patch.groupConfig.lastSpeakerCardId !== undefined
        ? patch.groupConfig.lastSpeakerCardId
        : baseGroup.lastSpeakerCardId
      nextGroup = {
        sessionId,
        enabled: patch.groupConfig.enabled ?? baseGroup.enabled,
        memberCardIds: dedupe(patch.groupConfig.memberCardIds ?? baseGroup.memberCardIds),
        strategy: patch.groupConfig.strategy ?? baseGroup.strategy,
        talkativenessByCardId,
        mutedCardIds: dedupe(patch.groupConfig.mutedCardIds ?? baseGroup.mutedCardIds),
        allowSelfResponse: patch.groupConfig.allowSelfResponse ?? baseGroup.allowSelfResponse,
        ...(nextSpeaker !== undefined ? { nextSpeakerCardId: nextSpeaker } : {}),
        ...(lastSpeaker !== undefined ? { lastSpeakerCardId: lastSpeaker } : {}),
        updatedAt: now,
      }
    }

    const nextAutoRecall = patch.autoRecallRelevantFloors !== undefined
      ? patch.autoRecallRelevantFloors
      : existing?.autoRecallRelevantFloors
    const nextTopK = patch.autoRecallTopK !== undefined
      ? Math.max(1, Math.min(10, Math.floor(patch.autoRecallTopK)))
      : existing?.autoRecallTopK

    const next: TavernSessionConfigRecord = {
      sessionId,
      ...(nextNote !== undefined ? { authorsNote: nextNote } : {}),
      ...(nextBudget !== undefined ? { contextBudget: nextBudget } : {}),
      ...(nextGroup !== undefined ? { groupConfig: nextGroup } : {}),
      ...(nextAutoRecall !== undefined ? { autoRecallRelevantFloors: nextAutoRecall } : {}),
      ...(nextTopK !== undefined ? { autoRecallTopK: nextTopK } : {}),
      updatedAt: now,
    }
    await atomicWriteFile(filePath, JSON.stringify(next, null, 2))
    return next
  })
}
