/**
 * Atomic JSON + PNG filesystem store for all SillyTavern assets (cards, presets,
 * world-info books, regex scripts, visual themes, quick replies, scripts,
 * per-session memory/cast, global user preference profile, and undo snapshots).
 *
 * Uses strict single-segment id validation so paths are immune to directory
 * traversal across Windows and POSIX hosts.
 *
 * @module @deepseek-ai/dsh-tavern-asset-library/library-store
 */

import { mkdir, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createBuiltinDefaultPreset,
  createBuiltinDefaultTheme,
  deletePresetInDir,
  deleteQuickReplyInDir,
  deleteRegexRuleInDir,
  deleteThemeInDir,
  deleteWorldBookInDir,
  getPresetInDir,
  listEnabledGlobalWorldEntriesInDir,
  listPresetsInDir,
  listQuickRepliesInDir,
  listRegexRulesInDir,
  listThemesInDir,
  listWorldBooksInDir,
  listWorldEntriesByBookIdsInDir,
  upsertPresetInDir,
  upsertQuickReplyInDir,
  upsertRegexRuleInDir,
  upsertThemeInDir,
  upsertWorldBookInDir,
  type GlobalAssetsDirs,
} from './global-assets-store.ts'

import {
  deleteCardInDir,
  getCardAvatarInDir,
  getCardInDir,
  importCardBufferInDir,
  restoreCardOriginalInDir,
  setCardAvatarInDir,
  summarizeCards,
  updateCardEmbeddedBookInDir,
  updateCardInDir,
  type CardStoreDirs,
} from './cards-store.ts'
import {
  allocateScenarioDirectoryInDir,
  deleteScenarioInDir,
  deleteScriptInDir,
  formatScriptPromptBlock,
  getScenarioByDirectoryInDir,
  getScenarioInDir,
  getScriptForCardInDir,
  getScriptInDir,
  importScriptInDir,
  listScenariosInDir,
  listScriptsInDir,
  updateScriptInDir,
  upsertScenarioInDir,
  type JsonDirLister,
  type ScenarioInput,
  type ScriptImportInput,
  type ScriptPatch,
} from './scenarios-scripts-store.ts'
import {
  deleteBookmarkInDir,
  deleteCastMemberInDir,
  deleteMemoryInDir,
  freezeUserProfileInDir,
  getSessionConfigInDir,
  getSessionUserProfileInDir,
  getUserProfileInDir,
  listBookmarksInDir,
  listCastInDir,
  listMemoriesInDir,
  patchCastMemberInDir,
  readSessionScriptCursors,
  sessionScriptCursor,
  setSessionScriptCursorInDir,
  updateSessionConfigInDir,
  updateUserProfileInDir,
  upsertBookmarkInDir,
  upsertCastMemberInDir,
  upsertMemoryInDir,
  type BookmarkInput,
  type SessionConfigPatch,
} from './session-assets-store.ts'
import { atomicWriteFile, getSharedFileLocks, readJsonListing, withFileLock } from './store-io.ts'
import {
  deleteWritingSkillInDir,
  listWritingSkillsFromDir,
  upsertWritingSkillInDir,
  type TavernWritingSkillInput,
} from './writing-skills-store.ts'
import {
  type TavernBookmark,
  type TavernCardBaselineKind,
  type TavernCardPatch,
  type TavernCardRecord,
  type TavernCardSummary,
  type TavernCastMember,
  type TavernMemoryEntry,
  type TavernPreset,
  type TavernQuickReply,
  type TavernRegexRule,
  type TavernScenarioProfile,
  type TavernScriptRecord,
  type TavernSessionConfigRecord,
  type TavernSessionProfileSnapshot,
  type TavernThemeRecord,
  type TavernUserProfile,
  type TavernWorldInfoBook,
  type TavernWorldInfoEntry,
  type TavernWritingSkill,
} from './types.ts'

export { createBuiltinDefaultPreset, createBuiltinDefaultTheme }

const DIR_READ_CONCURRENCY = 16

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex
      nextIndex += 1
      results[idx] = await worker(items[idx] as T)
    }
  }
  const workerCount = Math.min(limit, items.length)
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  return results
}

/**
 * Persistent local filesystem repository for all Pure Tavern assets.
 */
export class TavernAssetStore {
  private readonly dirs: {
    readonly cards: string
    readonly avatars: string
    readonly presets: string
    readonly worldbooks: string
    readonly regex: string
    readonly themes: string
    readonly quickReplies: string
    readonly writingSkills: string
    readonly scripts: string
    readonly scriptCursors: string
    readonly scenarios: string
    readonly memories: string
    readonly cast: string
    readonly bookmarks: string
    readonly profile: string
    readonly sessionProfiles: string
    readonly sessionConfigs: string
  }

  private initialized = false
  /** Shared per-path lock queue serializing read-modify-write cycles across store instances. */
  private readonly fileLocks = getSharedFileLocks()
  private readyPromise: Promise<void> | null = null

  constructor(readonly rootDir: string) {
    this.dirs = {
      cards: join(rootDir, 'cards'),
      avatars: join(rootDir, 'avatars'),
      presets: join(rootDir, 'presets'),
      worldbooks: join(rootDir, 'worldbooks'),
      regex: join(rootDir, 'regex'),
      themes: join(rootDir, 'themes'),
      quickReplies: join(rootDir, 'quick-replies'),
      writingSkills: join(rootDir, 'writing-skills'),
      scripts: join(rootDir, 'scripts'),
      scriptCursors: join(rootDir, 'script-cursors'),
      scenarios: join(rootDir, 'scenarios'),
      memories: join(rootDir, 'memories'),
      cast: join(rootDir, 'cast'),
      bookmarks: join(rootDir, 'bookmarks'),
      profile: join(rootDir, 'profile'),
      sessionProfiles: join(rootDir, 'session-profiles'),
      sessionConfigs: join(rootDir, 'session-configs'),
    }
  }

  /** Ensure all asset directories exist and seed default preset/theme if missing. */
  async ensureReady(): Promise<void> {
    if (this.initialized) return
    if (this.readyPromise !== null) return this.readyPromise
    this.readyPromise = (async () => {
      const origDir = join(this.rootDir, 'cards-original')
      await Promise.all([
        ...Object.values(this.dirs).map(dir => mkdir(dir, { recursive: true })),
        mkdir(origDir, { recursive: true }),
      ])
      const [presets, themes, cardFiles] = await Promise.all([
        this.listJsonDirRaw<TavernPreset>(this.dirs.presets),
        this.listJsonDirRaw<TavernThemeRecord>(this.dirs.themes),
        // The cards directory was created above, so the listing read cannot fail.
        /* v8 ignore next -- the cards directory exists at this point */
        readdir(this.dirs.cards).catch(() => [] as string[]),
      ])
      if (presets.length === 0) {
        const preset = createBuiltinDefaultPreset()
        await atomicWriteFile(join(this.dirs.presets, `${preset.id}.json`), JSON.stringify(preset, null, 2))
      }
      if (themes.length === 0) {
        const theme = createBuiltinDefaultTheme()
        await atomicWriteFile(join(this.dirs.themes, `${theme.id}.json`), JSON.stringify(theme, null, 2))
      }
      // Seed a baseline for cards imported before backups existed, so `restoreCardOriginal`
      // has something to restore. The seed is the card's current working copy, not its
      // import-time bytes, so it records `backfilled`: any edits made before this ran are
      // already inside it and restoring will not undo them.
      const jsonCardFiles = cardFiles.filter(file => file.endsWith('.json'))
      await mapWithConcurrency(jsonCardFiles, DIR_READ_CONCURRENCY, async (file) => {
        const origPath = join(origDir, file)
        if ((await readJsonListing<TavernCardRecord>(origPath)) !== null) return
        const card = await readJsonListing<TavernCardRecord>(join(this.dirs.cards, file))
        if (card === null) return
        await atomicWriteFile(origPath, JSON.stringify({ ...card, baselineKind: 'backfilled' }, null, 2))
      })
      this.invalidateCache()
      this.initialized = true
    })()
    try {
      await this.readyPromise
    } catch (error) {
      this.readyPromise = null
      throw error
    }
  }

  private async listJsonDirRaw<T>(dir: string): Promise<T[]> {
    const items: T[] = []
    for (const { value } of await this.listJsonDirWithStems(dir)) {
      items.push(value as T)
    }
    return items
  }

  /**
   * Read every parsable JSON file in a directory with the stem it was read from.
   *
   * The stem is how an id addresses the file, so callers that map records back to
   * ids need it: a record's own id field can disagree with the file it occupies.
   * @param dir - Directory to list.
   * @returns Each parsed value paired with its file stem.
   */
  private readonly dirListCache = new Map<string, {
    readonly mtimeMs: number
    readonly items: readonly { readonly stem: string; readonly value: unknown }[]
  }>()

  private baselineKindsCache: {
    readonly mtimeMs: number
    readonly kinds: ReadonlyMap<string, TavernCardBaselineKind | undefined>
  } | null = null

  /** Drop cached directory listings for one directory or the entire store. */
  invalidateCache(dir?: string): void {
    if (dir === undefined) {
      this.dirListCache.clear()
      this.baselineKindsCache = null
      return
    }
    this.dirListCache.delete(dir)
    if (dir === join(this.rootDir, 'cards-original')) {
      this.baselineKindsCache = null
    }
  }

  private async listCardBaselineKinds(): Promise<ReadonlyMap<string, TavernCardBaselineKind | undefined>> {
    await this.ensureReady()
    const origDir = join(this.rootDir, 'cards-original')
    let dirMtimeMs: number
    try {
      dirMtimeMs = (await stat(origDir)).mtimeMs
    } catch {
      this.baselineKindsCache = null
      return new Map()
    }
    if (this.baselineKindsCache !== null && this.baselineKindsCache.mtimeMs === dirMtimeMs) {
      return this.baselineKindsCache.kinds
    }
    const baselines = await this.listJsonDirWithStems(origDir)
    // 手工修改或旧版备份中的 cardId 可能与文件名不一致，按文件名匹配角色卡及其备份来源。
    const kinds = new Map<string, TavernCardBaselineKind | undefined>(
      baselines.map(b => [b.stem, (b.value as TavernCardRecord).baselineKind]),
    )
    this.baselineKindsCache = { mtimeMs: dirMtimeMs, kinds }
    return kinds
  }

  private async listJsonDirWithStems(
    dir: string,
  ): Promise<readonly { readonly stem: string; readonly value: unknown }[]> {
    let dirMtimeMs: number
    try {
      dirMtimeMs = (await stat(dir)).mtimeMs
    } catch {
      // A directory that does not exist yet lists as empty; ensureReady creates
      // the ones this store owns before any listing runs.
      this.dirListCache.delete(dir)
      return []
    }
    const cached = this.dirListCache.get(dir)
    if (cached !== undefined && cached.mtimeMs === dirMtimeMs) return cached.items
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      this.dirListCache.delete(dir)
      return []
    }
    const jsonFiles = entries.filter(file => file.endsWith('.json'))
    const parsedEntries = await mapWithConcurrency(jsonFiles, DIR_READ_CONCURRENCY, async (file) => {
      const parsed = await readJsonListing<unknown>(join(dir, file))
      return parsed !== null ? { stem: file.slice(0, -'.json'.length), value: parsed } : null
    })
    const items: { stem: string; value: unknown }[] = []
    for (const item of parsedEntries) {
      if (item !== null) items.push(item)
    }
    this.dirListCache.set(dir, { mtimeMs: dirMtimeMs, items })
    return items
  }
  private async listJsonDir<T>(dir: string): Promise<T[]> {
    await this.ensureReady()
    return this.listJsonDirRaw<T>(dir)
  }

  // ---- Character Cards ----

  private get cardDirs(): CardStoreDirs {
    return {
      rootDir: this.rootDir,
      cards: this.dirs.cards,
      avatars: this.dirs.avatars,
    }
  }

  /** 导入 PNG、JSON 或 CHARX 角色卡；可通过选项指定标识，也兼容直接传入标识字符串。 */
  async importCardBuffer(
    buf: Uint8Array,
    filename: string = 'character.json',
    options?: string | { readonly cardId?: string },
  ): Promise<TavernCardRecord> {
    await this.ensureReady()
    const explicitCardId = typeof options === 'string' ? options : options?.cardId
    return importCardBufferInDir(this.cardDirs, this.fileLocks, this.invalidate, buf, filename, explicitCardId)
  }

  /** 将工作版角色卡恢复为首次导入时保存的不可变原版快照。 */
  async restoreCardOriginal(cardId: string): Promise<TavernCardRecord | null> {
    await this.ensureReady()
    return restoreCardOriginalInDir(this.cardDirs, this.fileLocks, this.invalidate, cardId)
  }

  /** List all saved character card summaries sorted by most recently updated. */
  async listCards(): Promise<TavernCardSummary[]> {
    const [cards, baselineKinds] = await Promise.all([
      this.listJsonDir<TavernCardRecord>(this.dirs.cards),
      this.listCardBaselineKinds(),
    ])
    return summarizeCards(cards, baselineKinds)
  }

  /** Retrieve one full card record by id. */
  async getCard(cardId: string): Promise<TavernCardRecord | null> {
    await this.ensureReady()
    return getCardInDir(this.cardDirs, cardId)
  }

  /** Read PNG avatar bytes for a card, or null if absent. */
  async getCardAvatar(cardId: string): Promise<Uint8Array | null> {
    await this.ensureReady()
    return getCardAvatarInDir(this.cardDirs, cardId)
  }

  /**
   * Save or replace the avatar image for an existing card and mark `hasAvatar: true`.
   * @param cardId - Card identifier whose avatar is updated.
   * @param bytes - Raw PNG image bytes.
   * @returns Updated card record, or `null` when the card does not exist.
   */
  async setCardAvatar(cardId: string, bytes: Uint8Array): Promise<TavernCardRecord | null> {
    await this.ensureReady()
    return setCardAvatarInDir(this.cardDirs, this.fileLocks, this.invalidate, cardId, bytes)
  }

  /**
   * Replace the embedded World Info (`character_book`) entries on an existing card.
   * @param cardId - Target card identifier.
   * @param rawEntries - Raw or normalized World Info entries to store.
   * @returns Updated card record, or `null` when the card does not exist.
   */
  async updateCardEmbeddedBook(
    cardId: string,
    rawEntries: readonly unknown[],
  ): Promise<TavernCardRecord | null> {
    await this.ensureReady()
    return updateCardEmbeddedBookInDir(this.cardDirs, this.fileLocks, this.invalidate, cardId, rawEntries)
  }

  /** Delete a card record, its avatar image, and its immutable original backup. */
  async deleteCard(cardId: string): Promise<boolean> {
    await this.ensureReady()
    return deleteCardInDir(this.cardDirs, this.fileLocks, this.invalidate, cardId)
  }

  /**
   * Update a card's editable text fields, keeping its id, avatar, embedded
   * assets and original baseline.
   *
   * The record's top-level mirrors (`name`, `creator`, `tags`, `greetings`) and
   * `data.first_mes` / `data.alternate_greetings` stay in step with `data`, so
   * readers that look at either copy see the same edit. The revision id changes
   * only when the content does, so a session bound to the old revision notices
   * the edit.
   * @param cardId - stored card id.
   * @param patch - fields to change; omitted fields keep their stored value.
   * @returns the updated record, or null when the card does not exist.
   */
  async updateCard(cardId: string, patch: TavernCardPatch): Promise<TavernCardRecord | null> {
    await this.ensureReady()
    return updateCardInDir(this.cardDirs, this.fileLocks, this.invalidate, cardId, patch)
  }

  // ---- Global Shared Assets ----

  private get globalAssetsDirs(): GlobalAssetsDirs {
    return {
      presets: this.dirs.presets,
      worldbooks: this.dirs.worldbooks,
      regex: this.dirs.regex,
      themes: this.dirs.themes,
      quickReplies: this.dirs.quickReplies,
    }
  }

  private readonly globalListJsonDir: JsonDirLister = <T>(dir: string) => this.listJsonDir<T>(dir)
  private readonly invalidate: (dir: string) => void = (dir: string) => { this.invalidateCache(dir) }

  // ---- Global Shared Assets (Presets, World Info, Regex, Themes, Quick Replies) ----

  /** List all presets ordered with default first, then updatedAt descending. */
  async listPresets(): Promise<TavernPreset[]> {
    return listPresetsInDir(this.globalAssetsDirs, this.globalListJsonDir)
  }

  /** Get one preset by id or resolve the active default preset. */
  async getPreset(presetId?: string): Promise<TavernPreset> {
    return getPresetInDir(this.globalAssetsDirs, this.globalListJsonDir, presetId)
  }

  /** Save or update a preset, maintaining single `isDefault` invariant if set. */
  async upsertPreset(input: Partial<TavernPreset> & Pick<TavernPreset, 'name'>): Promise<TavernPreset> {
    await this.ensureReady()
    return upsertPresetInDir(this.globalAssetsDirs, this.fileLocks, this.globalListJsonDir, this.invalidate, input)
  }

  /** Delete a non-default preset by id (or remove any named preset). */
  async deletePreset(presetId: string): Promise<boolean> {
    await this.ensureReady()
    return deletePresetInDir(this.globalAssetsDirs, this.fileLocks, this.invalidate, presetId)
  }

  // ---- World Info Books ----

  // ---- World Info Books ----

  /** List all global World Info books. */
  async listWorldBooks(): Promise<TavernWorldInfoBook[]> {
    return listWorldBooksInDir(this.globalAssetsDirs, this.globalListJsonDir)
  }

  /** Gather all entries from all currently enabled global World Info books. */
  async listEnabledGlobalWorldEntries(): Promise<TavernWorldInfoEntry[]> {
    return listEnabledGlobalWorldEntriesInDir(this.globalAssetsDirs, this.globalListJsonDir)
  }

  /** 按剧本指定世界书 ID 列表收集条目（即使该书未设为全局启用也会纳入）。 */
  async listWorldEntriesByBookIds(bookIds: readonly string[]): Promise<TavernWorldInfoEntry[]> {
    return listWorldEntriesByBookIdsInDir(this.globalAssetsDirs, this.globalListJsonDir, bookIds)
  }

  /** Create or update a World Info book. */
  async upsertWorldBook(input: Partial<TavernWorldInfoBook> & Pick<TavernWorldInfoBook, 'name'>): Promise<TavernWorldInfoBook> {
    await this.ensureReady()
    return upsertWorldBookInDir(this.globalAssetsDirs, this.fileLocks, this.invalidate, input)
  }

  /** Delete a World Info book. */
  async deleteWorldBook(bookId: string): Promise<boolean> {
    await this.ensureReady()
    return deleteWorldBookInDir(this.globalAssetsDirs, this.fileLocks, this.invalidate, bookId)
  }

  // ---- Regex Rules ----

  // ---- Regex Rules ----

  /** List all stored global (and optional card/scenario-scoped) regex scripts. */
  async listRegexRules(cardId?: string, scenarioRegexIds?: readonly string[]): Promise<TavernRegexRule[]> {
    return listRegexRulesInDir(this.globalAssetsDirs, this.globalListJsonDir, cardId, scenarioRegexIds)
  }

  /** Create or update a regex rule. */
  async upsertRegexRule(rule: Partial<TavernRegexRule> & Pick<TavernRegexRule, 'scriptName' | 'findRegex'>): Promise<TavernRegexRule> {
    await this.ensureReady()
    return upsertRegexRuleInDir(this.globalAssetsDirs, this.fileLocks, this.invalidate, rule)
  }

  /** Delete a regex rule by id. */
  async deleteRegexRule(ruleId: string): Promise<boolean> {
    await this.ensureReady()
    return deleteRegexRuleInDir(this.globalAssetsDirs, this.fileLocks, this.invalidate, ruleId)
  }

  // ---- Themes & Quick Replies ----

  // ---- Themes & Quick Replies ----

  /** List all saved themes. */
  async listThemes(): Promise<TavernThemeRecord[]> {
    return listThemesInDir(this.globalAssetsDirs, this.globalListJsonDir)
  }

  /** Upsert a visual theme record, optionally marking it active. */
  async upsertTheme(theme: Partial<TavernThemeRecord> & Pick<TavernThemeRecord, 'name'>): Promise<TavernThemeRecord> {
    await this.ensureReady()
    return upsertThemeInDir(this.globalAssetsDirs, this.fileLocks, this.globalListJsonDir, this.invalidate, theme)
  }

  /** Delete a visual theme by id, leaving every other theme untouched. */
  async deleteTheme(themeId: string): Promise<boolean> {
    await this.ensureReady()
    return deleteThemeInDir(this.globalAssetsDirs, this.fileLocks, this.invalidate, themeId)
  }

  /** List ordered quick reply presets. */
  async listQuickReplies(): Promise<TavernQuickReply[]> {
    return listQuickRepliesInDir(this.globalAssetsDirs, this.globalListJsonDir)
  }

  /** Create or update a quick reply shortcut. */
  async upsertQuickReply(qr: Partial<TavernQuickReply> & Pick<TavernQuickReply, 'label' | 'message'>): Promise<TavernQuickReply> {
    await this.ensureReady()
    return upsertQuickReplyInDir(this.globalAssetsDirs, this.fileLocks, this.invalidate, qr)
  }

  /** Delete a quick reply shortcut. */
  async deleteQuickReply(qrId: string): Promise<boolean> {
    await this.ensureReady()
    return deleteQuickReplyInDir(this.globalAssetsDirs, this.fileLocks, this.invalidate, qrId)
  }

  // ---- Story Scripts / Novels ----

  /** Import and chunk a story script or novel outline, optionally binding it to a character card. */
  async importScript(input: ScriptImportInput): Promise<TavernScriptRecord> {
    await this.ensureReady()
    return importScriptInDir(this.dirs, this.fileLocks, input, () => { this.invalidateCache(this.dirs.scripts) })
  }

  /** 列出所有剧本；传入会话标识时应用对应的游标，否则使用全局默认值。 */
  async listScripts(sessionId?: string): Promise<TavernScriptRecord[]> {
    return listScriptsInDir(this.dirs, this.globalListJsonDir, sessionId)
  }

  // ---- Per-Scene Writing Skills ----

  /** List all persisted per-scene writing skills, ordered by priority descending. */
  async listWritingSkills(): Promise<TavernWritingSkill[]> {
    await this.ensureReady()
    return listWritingSkillsFromDir(this.dirs.writingSkills)
  }

  /** Create or update a per-scene writing skill atomically. */
  async upsertWritingSkill(input: TavernWritingSkillInput): Promise<TavernWritingSkill> {
    await this.ensureReady()
    return withFileLock(this.fileLocks, this.dirs.writingSkills, async () => {
      const saved = await upsertWritingSkillInDir(this.dirs.writingSkills, input)
      this.invalidateCache(this.dirs.writingSkills)
      return saved
    })
  }

  /** Delete one per-scene writing skill by id. */
  async deleteWritingSkill(skillId: string): Promise<boolean> {
    await this.ensureReady()
    return withFileLock(this.fileLocks, this.dirs.writingSkills, async () => {
      const deleted = await deleteWritingSkillInDir(this.dirs.writingSkills, skillId)
      this.invalidateCache(this.dirs.writingSkills)
      return deleted
    })
  }

  /** 读取包含默认游标的全局剧本。 */
  async getScript(scriptId: string): Promise<TavernScriptRecord | null> {
    return this.resolveScriptForSession(scriptId)
  }

  /**
   * @param sessionId - 会话标识。
   * @param scriptId - 剧本标识。
   * @returns 本局单独设置的游标，剧本不存在或本局尚未设置时返回 null。
   */
  async getSessionScriptCursor(sessionId: string, scriptId: string): Promise<number | null> {
    const script = await this.getScript(scriptId)
    if (script === null) return null
    return sessionScriptCursor(script, await readSessionScriptCursors(this.dirs.scriptCursors, sessionId))
  }

  /**
   * @param sessionId - 会话标识。
   * @param scriptId - 剧本标识。
   * @param cursorIndex - 从零开始的目标分幕索引。
   * @returns 本局保存的有效游标；剧本不存在时抛错。
   */
  async setSessionScriptCursor(sessionId: string, scriptId: string, cursorIndex: number): Promise<number> {
    const script = await this.getScript(scriptId)
    if (script === null) throw new Error('目标剧本不存在，无法保存会话进度。')
    return setSessionScriptCursorInDir(this.dirs.scriptCursors, this.fileLocks, sessionId, script, cursorIndex)
  }

  /**
   * @param scriptId - 剧本标识。
   * @param sessionId - 可选的会话标识。省略或本局尚未设置游标时使用全局默认值。
   * @returns 包含有效游标的剧本快照，找不到剧本时返回 null。
   */
  async resolveScriptForSession(scriptId: string, sessionId?: string): Promise<TavernScriptRecord | null> {
    await this.ensureReady()
    return getScriptInDir(this.dirs, scriptId, sessionId)
  }

  /** 查找角色卡绑定的剧本；传入会话标识时叠加本局游标。 */
  async getScriptForCard(cardId: string, sessionId?: string): Promise<TavernScriptRecord | null> {
    return getScriptForCardInDir(this.dirs, this.globalListJsonDir, cardId, sessionId)
  }

  /** Update a script's title, reading cursor, chunks or boundCardId. */
  async updateScript(scriptId: string, patch: ScriptPatch): Promise<TavernScriptRecord | null> {
    await this.ensureReady()
    return updateScriptInDir(this.dirs, this.fileLocks, scriptId, patch, () => { this.invalidateCache(this.dirs.scripts) })
  }

  /** Delete a story script by id. */
  async deleteScript(scriptId: string): Promise<boolean> {
    await this.ensureReady()
    return deleteScriptInDir(this.dirs, this.fileLocks, scriptId, () => { this.invalidateCache(this.dirs.scripts) })
  }

  /** 按角色卡生成剧本上下文，省略会话标识时使用全局默认游标。 */
  async buildScriptPromptBlock(cardId: string, sessionId?: string): Promise<string> {
    return formatScriptPromptBlock(await this.getScriptForCard(cardId, sessionId))
  }

  /** 按正文标识生成剧本上下文，省略会话标识时使用全局默认游标。 */
  async buildScriptPromptBlockById(scriptId: string, sessionId?: string): Promise<string> {
    return formatScriptPromptBlock(await this.resolveScriptForSession(scriptId, sessionId))
  }

  // ---- Per-Session Memories & Cast Profiles ----

  /** List all memory entries recorded for a session. */
  async listMemories(sessionId: string): Promise<TavernMemoryEntry[]> {
    await this.ensureReady()
    return listMemoriesInDir(this.dirs, sessionId)
  }

  /** Append or update a memory/summary entry for a session. */
  async upsertMemory(
    sessionId: string,
    entry: Omit<TavernMemoryEntry, 'id' | 'sessionId' | 'createdAt' | 'updatedAt'> & { id?: string },
  ): Promise<TavernMemoryEntry> {
    await this.ensureReady()
    return upsertMemoryInDir(this.dirs, this.fileLocks, sessionId, entry)
  }

  /** Delete one memory entry by id from a session. */
  async deleteMemory(sessionId: string, memoryId: string): Promise<boolean> {
    await this.ensureReady()
    return deleteMemoryInDir(this.dirs, this.fileLocks, sessionId, memoryId)
  }

  /** List NPC cast members tracked in a session. */
  async listCast(sessionId: string): Promise<TavernCastMember[]> {
    await this.ensureReady()
    return listCastInDir(this.dirs, sessionId)
  }

  /** Create or update an NPC cast member sheet in a session. */
  async upsertCastMember(
    sessionId: string,
    member: Omit<TavernCastMember, 'id' | 'sessionId' | 'updatedAt'> & { id?: string },
  ): Promise<TavernCastMember> {
    await this.ensureReady()
    return upsertCastMemberInDir(this.dirs, this.fileLocks, sessionId, member)
  }

  /**
   * 锁内读取最新角色档案并写回增量修改。
   * @param sessionId - 会话标识。
   * @param memberId - 角色标识。
   * @param updater - 同步合并档案的函数。
   * @returns 更新后的角色，已删除时返回 null。
   */
  async patchCastMember(
    sessionId: string,
    memberId: string,
    updater: (current: TavernCastMember) => TavernCastMember,
  ): Promise<TavernCastMember | null> {
    await this.ensureReady()
    return patchCastMemberInDir(this.dirs, this.fileLocks, sessionId, memberId, updater)
  }

  /** Delete one NPC cast member by id from a session. */
  async deleteCastMember(sessionId: string, memberId: string): Promise<boolean> {
    await this.ensureReady()
    return deleteCastMemberInDir(this.dirs, this.fileLocks, sessionId, memberId)
  }

  // ---- Cross-Session User Profile (3-state + Per-Session Freeze) ----

  /** Read the global user preference profile. */
  async getUserProfile(): Promise<TavernUserProfile> {
    await this.ensureReady()
    return getUserProfileInDir(this.dirs)
  }

  /** Update the global user preference profile (draft / confirm / interview answer / default toggle). */
  async updateUserProfile(patch: Partial<TavernUserProfile> & { readonly confirm?: boolean }): Promise<TavernUserProfile> {
    await this.ensureReady()
    return updateUserProfileInDir(this.dirs, this.fileLocks, patch)
  }

  /** Freeze the confirmed user profile for a newly started session. */
  async freezeUserProfileForSession(sessionId: string, forceEnable?: boolean): Promise<TavernSessionProfileSnapshot> {
    return freezeUserProfileInDir(this.dirs, sessionId, forceEnable)
  }

  /** Read the frozen user profile snapshot for a session, or null if not frozen. */
  async getSessionUserProfile(sessionId: string): Promise<TavernSessionProfileSnapshot | null> {
    await this.ensureReady()
    return getSessionUserProfileInDir(this.dirs, sessionId)
  }

  /** Read the persisted session configuration record (Author's Note, Context Budget, etc.). */
  async getSessionConfig(sessionId: string): Promise<TavernSessionConfigRecord | null> {
    await this.ensureReady()
    return getSessionConfigInDir(this.dirs, sessionId)
  }

  /** Update or merge a session's persisted configuration record. */
  async updateSessionConfig(sessionId: string, patch: SessionConfigPatch): Promise<TavernSessionConfigRecord> {
    await this.ensureReady()
    return updateSessionConfigInDir(this.dirs, this.fileLocks, sessionId, patch)
  }

  /** List named story bookmarks / save slots saved for a session. */
  async listBookmarks(sessionId: string): Promise<TavernBookmark[]> {
    await this.ensureReady()
    return listBookmarksInDir(this.dirs, sessionId)
  }

  /** Create or update a named story bookmark / save slot in a session. */
  async upsertBookmark(sessionId: string, input: BookmarkInput): Promise<TavernBookmark> {
    await this.ensureReady()
    return upsertBookmarkInDir(this.dirs, this.fileLocks, sessionId, input)
  }

  /** Delete one named story bookmark by id from a session. */
  async deleteBookmark(sessionId: string, bookmarkId: string): Promise<boolean> {
    await this.ensureReady()
    return deleteBookmarkInDir(this.dirs, this.fileLocks, sessionId, bookmarkId)
  }

  // ---- Pure Tavern 剧本档案管理 ----

  /** 在集中托管的剧本根目录下创建不重名的新目录。 */
  async allocateScenarioDirectory(scenariosRoot: string, title: string): Promise<string> {
    return allocateScenarioDirectoryInDir(scenariosRoot, title)
  }

  /** 列出所有已保存的剧本档案，按最近更新时间倒序返回。 */
  async listScenarios(): Promise<TavernScenarioProfile[]> {
    return listScenariosInDir(this.dirs, this.globalListJsonDir)
  }

  /** 按所属 Workspace ID 读取剧本档案。 */
  async getScenario(workspaceId: string): Promise<TavernScenarioProfile | null> {
    await this.ensureReady()
    return getScenarioInDir(this.dirs, this.globalListJsonDir, workspaceId)
  }

  /** 按工作目录路径反查剧本档案。 */
  async getScenarioByDirectory(directory: string): Promise<TavernScenarioProfile | null> {
    return getScenarioByDirectoryInDir(this.dirs, this.globalListJsonDir, directory)
  }

  /** 创建或更新剧本档案，传入 null 可显式清除可选资产绑定。 */
  async upsertScenario(input: ScenarioInput): Promise<TavernScenarioProfile> {
    await this.ensureReady()
    return upsertScenarioInDir(
      this.dirs,
      this.fileLocks,
      this.globalListJsonDir,
      input,
      () => { this.invalidateCache(this.dirs.scenarios) },
    )
  }

  /** 移除剧本档案记录（不删除磁盘文件与会话日志）。 */
  async deleteScenario(workspaceId: string): Promise<boolean> {
    await this.ensureReady()
    return deleteScenarioInDir(this.dirs, this.fileLocks, workspaceId, () => { this.invalidateCache(this.dirs.scenarios) })
  }
}
