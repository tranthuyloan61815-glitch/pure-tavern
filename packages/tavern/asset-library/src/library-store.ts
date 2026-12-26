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

import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeWorldInfoEntry, parseCharacterCardBuffer } from './card-parser.ts'
import {
  allocateScenarioDirectoryInDir,
  buildScriptPromptBlockByIdInDir,
  buildScriptPromptBlockInDir,
  deleteScenarioInDir,
  deleteScriptInDir,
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
  updateSessionConfigInDir,
  updateUserProfileInDir,
  upsertBookmarkInDir,
  upsertCastMemberInDir,
  upsertMemoryInDir,
  type BookmarkInput,
  type SessionConfigPatch,
} from './session-assets-store.ts'
import { assertStemFree, atomicWriteFile, readJsonListing, readJsonSafe, safeId, withFileLock } from './store-io.ts'
import {
  deleteWritingSkillInDir,
  listWritingSkillsFromDir,
  upsertWritingSkillInDir,
  type TavernWritingSkillInput,
} from './writing-skills-store.ts'
import {
  stripTavernPreviewMarkup,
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

/** Build the built-in default SillyTavern preset used on clean workspaces. */
export function createBuiltinDefaultPreset(now: number = Date.now()): TavernPreset {
  return {
    id: 'default-tavern-preset',
    name: 'Pure Tavern Default',
    isDefault: true,
    sampling: {
      temperature: 0.9,
      topP: 0.95,
      maxTokens: 4096,
      presencePenalty: 0.0,
      frequencyPenalty: 0.0,
    },
    mergeSystemMessages: true,
    promptOrder: [
      'main',
      'worldInfoBefore',
      'charDescription',
      'charPersonality',
      'scenario',
      'personaDescription',
      'worldInfoAfter',
      'dialogueExamples',
      'chatHistory',
      'jailbreak',
    ],
    prompts: [
      {
        identifier: 'main',
        name: 'Main System Roleplay',
        role: 'system',
        enabled: true,
        content: '以小说叙述方式继续演绎{{char}}的下一段回应，保持人物性格、细节描写与叙事连贯，不要代替{{user}}发言或行动。',
      },
      {
        identifier: 'worldInfoBefore',
        name: 'World Info (Before)',
        role: 'system',
        enabled: true,
        marker: true,
        content: '',
      },
      {
        identifier: 'charDescription',
        name: 'Character Description',
        role: 'system',
        enabled: true,
        marker: true,
        content: '',
      },
      {
        identifier: 'charPersonality',
        name: 'Character Personality',
        role: 'system',
        enabled: true,
        marker: true,
        content: '',
      },
      {
        identifier: 'scenario',
        name: 'Scenario',
        role: 'system',
        enabled: true,
        marker: true,
        content: '',
      },
      {
        identifier: 'personaDescription',
        name: 'User Persona',
        role: 'system',
        enabled: true,
        marker: true,
        content: '',
      },
      {
        identifier: 'worldInfoAfter',
        name: 'World Info (After)',
        role: 'system',
        enabled: true,
        marker: true,
        content: '',
      },
      {
        identifier: 'dialogueExamples',
        name: 'Dialogue Examples',
        role: 'system',
        enabled: true,
        marker: true,
        content: '',
      },
      {
        identifier: 'chatHistory',
        name: 'Chat History',
        role: 'system',
        enabled: true,
        marker: true,
        content: '',
      },
      {
        identifier: 'jailbreak',
        name: 'Post-History Continuity',
        role: 'system',
        enabled: false,
        content: '',
      },
    ],
    wiDepth: 4,
    wiScanDepth: 6,
    wiRecursive: true,
    createdAt: now,
    updatedAt: now,
  }
}

/** Build the built-in dark tavern theme preset. */
export function createBuiltinDefaultTheme(now: number = Date.now()): TavernThemeRecord {
  return {
    id: 'midnight-tavern',
    name: 'Midnight Tavern',
    active: true,
    mode: 'dark',
    variables: {
      '--tavern-accent': '#d9a45c',
      '--tavern-surface': '#17151a',
      '--tavern-card-border': 'rgba(217, 164, 92, 0.24)',
    },
    updatedAt: now,
  }
}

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
    readonly scenarios: string
    readonly memories: string
    readonly cast: string
    readonly bookmarks: string
    readonly profile: string
    readonly sessionProfiles: string
    readonly sessionConfigs: string
  }

  private initialized = false
  /** Serializes read-modify-write cycles per file for this store. */
  private readonly fileLocks = new Map<string, Promise<unknown>>()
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
    // Keyed by file stem, not by the cardId inside the baseline: a hand-edited or
    // legacy baseline can carry a different id than the file it occupies, and
    // keying by content hid that card's provenance.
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

  /** Import and persist a character card from PNG/JSON/CHARX bytes. */
  async importCardBuffer(
    buf: Uint8Array,
    filename: string = 'character.json',
    explicitCardId?: string,
  ): Promise<TavernCardRecord> {
    await this.ensureReady()
    // Parsing is pure, so it stays outside the lock; everything that touches the
    // card, its avatar, and its baseline runs inside one cycle keyed by id. An
    // unlocked check-then-write let a delete's rm race an import's baseline write
    // and leave a surviving backup that restored a card the user had removed.
    const { card, avatarBuffer } = parseCharacterCardBuffer(buf, filename)
    const slug = safeId(card.name.toLowerCase().replace(/\s+/g, '-'), 'card')
    const digest = createHash('sha256').update(card.cardRevisionId).digest('hex').slice(0, 6)
    const cardId = explicitCardId ? safeId(explicitCardId, 'card') : `${slug}-${digest}`
    return withFileLock(this.fileLocks, join(this.dirs.cards, `${cardId}.json`), async () => {
      const existing = await this.getCard(cardId)
      const now = Date.now()
      const record: TavernCardRecord = {
        cardId,
        cardRevisionId: card.cardRevisionId,
        name: card.name,
        creator: card.data.creator,
        tags: card.data.tags,
        greetings: card.greetings,
        data: card.data,
        worldInfoEntries: card.worldInfoEntries,
        embeddedRegex: card.embeddedRegex,
        hasAvatar: avatarBuffer !== undefined || existing?.hasAvatar === true,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }
      if (avatarBuffer !== undefined) {
        await atomicWriteFile(join(this.dirs.avatars, `${cardId}.png`), avatarBuffer)
      }
      // Keep one immutable backup per card id, whatever import path supplied it: the
      // explicit-cardId route used to skip this entirely, so `restoreCardOriginal`
      // answered 404 for every card re-imported over a chosen id. Only a first import
      // produces a true original — re-importing over an existing card writes a second
      // working version, so a baseline seeded from it records `backfilled`.
      const origPath = join(this.rootDir, 'cards-original', `${cardId}.json`)
      if ((await readJsonSafe<TavernCardRecord>(origPath)) === null) {
        await mkdir(join(this.rootDir, 'cards-original'), { recursive: true })
        const baselineKind: TavernCardBaselineKind = existing === null ? 'imported' : 'backfilled'
        await atomicWriteFile(origPath, JSON.stringify({ ...record, baselineKind }, null, 2))
        this.invalidateCache(join(this.rootDir, 'cards-original'))
      }
      await atomicWriteFile(join(this.dirs.cards, `${cardId}.json`), JSON.stringify(record, null, 2))
      this.invalidateCache(this.dirs.cards)
      return record
    })
  }

  /** 将工作版角色卡恢复为首次导入时保存的不可变原版快照。 */
  async restoreCardOriginal(cardId: string): Promise<TavernCardRecord | null> {
    await this.ensureReady()
    const stem = safeId(cardId, 'card')
    return withFileLock(this.fileLocks, join(this.dirs.cards, `${stem}.json`), async () => {
      // The baseline is addressed by the requested id, so the restore must land on
      // that same id. Writing it under the cardId stored inside the baseline file
      // created a second card whenever the two disagreed — a hand-edited or legacy
      // baseline did exactly that — and left the requested card untouched.
      const origPath = join(this.rootDir, 'cards-original', `${stem}.json`)
      const orig = await readJsonSafe<TavernCardRecord>(origPath)
      if (orig === null) return null
      const restored: TavernCardRecord = { ...orig, cardId: stem, updatedAt: Date.now() }
      await atomicWriteFile(join(this.dirs.cards, `${stem}.json`), JSON.stringify(restored, null, 2))
      this.invalidateCache(this.dirs.cards)
      return restored
    })
  }

  /** List all saved character card summaries sorted by most recently updated. */
  async listCards(): Promise<TavernCardSummary[]> {
    const [cards, baselineKinds] = await Promise.all([
      this.listJsonDir<TavernCardRecord>(this.dirs.cards),
      this.listCardBaselineKinds(),
    ])
    return cards
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((card): TavernCardSummary => {
        const baselineKind = baselineKinds.get(card.cardId)
        return {
          cardId: card.cardId,
          cardRevisionId: card.cardRevisionId,
          name: card.name,
          creator: card.creator,
          tags: card.tags,
          greetingCount: card.greetings.length,
          firstGreetingPreview: stripTavernPreviewMarkup(card.greetings[0] ?? '').slice(0, 140),
          hasAvatar: card.hasAvatar,
          worldInfoCount: card.worldInfoEntries.length,
          regexCount: card.embeddedRegex.length,
          createdAt: card.createdAt,
          updatedAt: card.updatedAt,
          ...(baselineKind !== undefined ? { baselineKind } : {}),
        }
      })
  }

  /** Retrieve one full card record by id. */
  async getCard(cardId: string): Promise<TavernCardRecord | null> {
    await this.ensureReady()
    return readJsonSafe<TavernCardRecord>(join(this.dirs.cards, `${safeId(cardId)}.json`))
  }

  /** Read PNG avatar bytes for a card, or null if absent. */
  async getCardAvatar(cardId: string): Promise<Uint8Array | null> {
    await this.ensureReady()
    try {
      return await readFile(join(this.dirs.avatars, `${safeId(cardId)}.png`))
    } catch {
      // A card imported from JSON has no avatar file; that is an ordinary answer.
      return null
    }
  }

  /**
   * Save or replace the avatar image for an existing card and mark `hasAvatar: true`.
   * @param cardId - Card identifier whose avatar is updated.
   * @param bytes - Raw PNG image bytes.
   * @returns Updated card record, or `null` when the card does not exist.
   */
  async setCardAvatar(cardId: string, bytes: Uint8Array): Promise<TavernCardRecord | null> {
    await this.ensureReady()
    const id = safeId(cardId)
    return withFileLock(this.fileLocks, join(this.dirs.cards, `${id}.json`), async () => {
      const existing = await this.getCard(id)
      if (existing === null) return null
      await atomicWriteFile(join(this.dirs.avatars, `${id}.png`), bytes)
      const next: TavernCardRecord = {
        ...existing,
        hasAvatar: true,
        updatedAt: Date.now(),
      }
      await atomicWriteFile(join(this.dirs.cards, `${id}.json`), JSON.stringify(next, null, 2))
      this.invalidateCache(this.dirs.cards)
      return next
    })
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
    const id = safeId(cardId)
    return withFileLock(this.fileLocks, join(this.dirs.cards, `${id}.json`), async () => {
      const existing = await this.getCard(id)
      if (existing === null) return null
      const entries = rawEntries.map((raw, idx) => normalizeWorldInfoEntry(raw, idx))
      const next: TavernCardRecord = {
        ...existing,
        data: {
          ...existing.data,
          character_book: {
            ...(existing.data.character_book?.name !== undefined ? { name: existing.data.character_book.name } : {}),
            entries,
          },
        },
        worldInfoEntries: entries,
        updatedAt: Date.now(),
      }
      await atomicWriteFile(join(this.dirs.cards, `${id}.json`), JSON.stringify(next, null, 2))
      this.invalidateCache(this.dirs.cards)
      return next
    })
  }

  /** Delete a card record, its avatar image, and its immutable original backup. */
  async deleteCard(cardId: string): Promise<boolean> {
    await this.ensureReady()
    const id = safeId(cardId)
    return withFileLock(this.fileLocks, join(this.dirs.cards, `${id}.json`), async () => {
      const existed = (await this.getCard(id)) !== null
      // Drop the backup too: a surviving original would silently become the restore
      // target of an unrelated card re-imported under the same id later.
      await Promise.all([
        rm(join(this.dirs.cards, `${id}.json`), { force: true }),
        rm(join(this.dirs.avatars, `${id}.png`), { force: true }),
        rm(join(this.rootDir, 'cards-original', `${id}.json`), { force: true }),
      ])
      this.invalidateCache(this.dirs.cards)
      this.invalidateCache(join(this.rootDir, 'cards-original'))
      return existed
    })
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
    const id = safeId(cardId)
    return withFileLock(this.fileLocks, join(this.dirs.cards, `${id}.json`), async () => {
      const existing = await this.getCard(id)
      if (existing === null) return null
      const text = (next: string | undefined, fallback: string): string => next ?? fallback
      const nextData = {
        ...existing.data,
        name: text(patch.name, existing.data.name),
        description: text(patch.description, existing.data.description),
        personality: text(patch.personality, existing.data.personality),
        scenario: text(patch.scenario, existing.data.scenario),
        system_prompt: text(patch.system_prompt, existing.data.system_prompt),
        post_history_instructions: text(patch.post_history_instructions, existing.data.post_history_instructions),
        mes_example: text(patch.mes_example, existing.data.mes_example),
        creator_notes: text(patch.creator_notes, existing.data.creator_notes),
        creator: text(patch.creator, existing.data.creator),
        tags: patch.tags !== undefined ? [...patch.tags] : existing.tags,
      }
      const greetings = patch.greetings !== undefined ? patch.greetings.filter(g => g.trim() !== '') : existing.greetings
      const firstGreeting = greetings[0] ?? existing.data.first_mes
      const nextDataWithGreetings = {
        ...nextData,
        first_mes: firstGreeting,
        alternate_greetings: greetings.slice(1),
      }
      const digest = createHash('sha256')
        .update(JSON.stringify({ data: nextDataWithGreetings, greetings }))
        .digest('hex')
        .slice(0, 16)
      const next: TavernCardRecord = {
        ...existing,
        cardRevisionId: `rev-${digest}`,
        name: nextDataWithGreetings.name,
        creator: nextDataWithGreetings.creator,
        tags: nextDataWithGreetings.tags,
        greetings,
        data: nextDataWithGreetings,
        updatedAt: Date.now(),
      }
      await atomicWriteFile(join(this.dirs.cards, `${id}.json`), JSON.stringify(next, null, 2))
      this.invalidateCache(this.dirs.cards)
      return next
    })
  }

  // ---- Presets ----

  /** List all presets ordered with default first, then updatedAt descending. */
  async listPresets(): Promise<TavernPreset[]> {
    const items = await this.listJsonDir<TavernPreset>(this.dirs.presets)
    return items.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)) || b.updatedAt - a.updatedAt)
  }

  /** Get one preset by id or resolve the active default preset. */
  async getPreset(presetId?: string): Promise<TavernPreset> {
    const all = await this.listPresets()
    if (presetId) {
      const found = all.find(p => p.id === presetId)
      if (found) return found
    }
    return all.find(p => p.isDefault) ?? all[0] ?? createBuiltinDefaultPreset()
  }

  /** Save or update a preset, maintaining single `isDefault` invariant if set. */
  async upsertPreset(input: Partial<TavernPreset> & Pick<TavernPreset, 'name'>): Promise<TavernPreset> {
    await this.ensureReady()
    return withFileLock(this.fileLocks, this.dirs.presets, async () => {
      const now = Date.now()
      const id = safeId(input.id ?? input.name.toLowerCase().replace(/\s+/g, '-'), 'preset')
      await assertStemFree(this.dirs.presets, id, input.id ?? id, 'preset')
      const existing = await readJsonSafe<TavernPreset>(join(this.dirs.presets, `${id}.json`))
      if (input.isDefault) {
        const others = await this.listPresets()
        for (const other of others) {
          if (other.id !== id && other.isDefault) {
            await atomicWriteFile(join(this.dirs.presets, `${other.id}.json`), JSON.stringify({ ...other, isDefault: false }, null, 2))
          }
        }
      }
      const base = existing ?? createBuiltinDefaultPreset(now)
      const next: TavernPreset = {
        ...base,
        ...input,
        id,
        sourceId: input.id ?? id,
        sampling: { ...base.sampling, ...input.sampling },
        promptOrder: input.promptOrder ?? base.promptOrder,
        prompts: input.prompts ?? base.prompts,
        createdAt: existing?.createdAt ?? input.createdAt ?? now,
        updatedAt: now,
      }
      await atomicWriteFile(join(this.dirs.presets, `${id}.json`), JSON.stringify(next, null, 2))
      this.invalidateCache(this.dirs.presets)
      return next
    })
  }

  /** Delete a non-default preset by id (or remove any named preset). */
  async deletePreset(presetId: string): Promise<boolean> {
    await this.ensureReady()
    return withFileLock(this.fileLocks, this.dirs.presets, async () => {
      const id = safeId(presetId)
      const existed = (await readJsonSafe<TavernPreset>(join(this.dirs.presets, `${id}.json`))) !== null
      await rm(join(this.dirs.presets, `${id}.json`), { force: true })
      this.invalidateCache(this.dirs.presets)
      return existed
    })
  }

  // ---- World Info Books ----

  /** List all global World Info books. */
  async listWorldBooks(): Promise<TavernWorldInfoBook[]> {
    const books = await this.listJsonDir<TavernWorldInfoBook>(this.dirs.worldbooks)
    return books.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** Gather all entries from all currently enabled global World Info books. */
  async listEnabledGlobalWorldEntries(): Promise<TavernWorldInfoEntry[]> {
    const books = await this.listWorldBooks()
    const result: TavernWorldInfoEntry[] = []
    for (const book of books) {
      if (!book.enabled) continue
      result.push(...book.entries)
    }
    return result
  }

  /** 按剧本指定世界书 ID 列表收集条目（即使该书未设为全局启用也会纳入）。 */
  async listWorldEntriesByBookIds(bookIds: readonly string[]): Promise<TavernWorldInfoEntry[]> {
    if (bookIds.length === 0) return []
    const wanted = new Set(bookIds)
    const books = await this.listWorldBooks()
    const result: TavernWorldInfoEntry[] = []
    for (const book of books) {
      if (wanted.has(book.id)) result.push(...book.entries)
    }
    return result
  }

  /** Create or update a World Info book. */
  async upsertWorldBook(input: Partial<TavernWorldInfoBook> & Pick<TavernWorldInfoBook, 'name'>): Promise<TavernWorldInfoBook> {
    await this.ensureReady()
    const now = Date.now()
    const id = safeId(input.id ?? input.name.toLowerCase().replace(/\s+/g, '-'), 'wi')
    await assertStemFree(this.dirs.worldbooks, id, input.id ?? id, 'world book')
    const existing = await readJsonSafe<TavernWorldInfoBook>(join(this.dirs.worldbooks, `${id}.json`))
    const next: TavernWorldInfoBook = {
      id,
      sourceId: input.id ?? id,
      name: input.name,
      ...(input.description ?? existing?.description ? { description: input.description ?? existing?.description } : {}),
      enabled: input.enabled ?? existing?.enabled ?? true,
      entries: input.entries ?? existing?.entries ?? [],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    await atomicWriteFile(join(this.dirs.worldbooks, `${id}.json`), JSON.stringify(next, null, 2))
    this.invalidateCache(this.dirs.worldbooks)
    return next
  }

  /** Delete a World Info book. */
  async deleteWorldBook(bookId: string): Promise<boolean> {
    await this.ensureReady()
    const id = safeId(bookId)
    const existed = (await readJsonSafe<TavernWorldInfoBook>(join(this.dirs.worldbooks, `${id}.json`))) !== null
    await rm(join(this.dirs.worldbooks, `${id}.json`), { force: true })
    this.invalidateCache(this.dirs.worldbooks)
    return existed
  }

  // ---- Regex Rules ----

  /** List all stored global (and optional card/scenario-scoped) regex scripts. */
  async listRegexRules(cardId?: string, scenarioRegexIds?: readonly string[]): Promise<TavernRegexRule[]> {
    const all = await this.listJsonDir<TavernRegexRule>(this.dirs.regex)
    const scenarioSet = scenarioRegexIds !== undefined && scenarioRegexIds.length > 0 ? new Set(scenarioRegexIds) : undefined
    return all.filter(rule =>
      rule.cardId === undefined
      || (cardId !== undefined && rule.cardId === cardId)
      || (scenarioSet !== undefined && scenarioSet.has(rule.id)),
    )
  }

  /** Create or update a regex rule. */
  async upsertRegexRule(rule: Partial<TavernRegexRule> & Pick<TavernRegexRule, 'scriptName' | 'findRegex'>): Promise<TavernRegexRule> {
    await this.ensureReady()
    const id = safeId(rule.id ?? rule.scriptName, 'rx')
    await assertStemFree(this.dirs.regex, id, rule.id ?? id, 'regex rule')
    const existing = await readJsonSafe<TavernRegexRule>(join(this.dirs.regex, `${id}.json`))
    const next: TavernRegexRule = {
      id,
      sourceId: rule.id ?? id,
      scriptName: rule.scriptName,
      findRegex: rule.findRegex,
      replaceString: rule.replaceString ?? existing?.replaceString ?? '',
      trimStrings: rule.trimStrings ?? existing?.trimStrings ?? [],
      placement: rule.placement ?? existing?.placement ?? [2],
      disabled: rule.disabled ?? existing?.disabled ?? false,
      markdownOnly: rule.markdownOnly ?? existing?.markdownOnly ?? false,
      promptOnly: rule.promptOnly ?? existing?.promptOnly ?? false,
      runOnEdit: rule.runOnEdit ?? existing?.runOnEdit ?? true,
      ...(rule.substituteRegex !== undefined ? { substituteRegex: rule.substituteRegex } : {}),
      ...(rule.minDepth !== undefined ? { minDepth: rule.minDepth } : {}),
      ...(rule.maxDepth !== undefined ? { maxDepth: rule.maxDepth } : {}),
      ...(rule.cardId !== undefined ? { cardId: rule.cardId } : {}),
    }
    await atomicWriteFile(join(this.dirs.regex, `${id}.json`), JSON.stringify(next, null, 2))
    this.invalidateCache(this.dirs.regex)
    return next
  }

  /** Delete a regex rule by id. */
  async deleteRegexRule(ruleId: string): Promise<boolean> {
    await this.ensureReady()
    const id = safeId(ruleId)
    const existed = (await readJsonSafe<TavernRegexRule>(join(this.dirs.regex, `${id}.json`))) !== null
    await rm(join(this.dirs.regex, `${id}.json`), { force: true })
    this.invalidateCache(this.dirs.regex)
    return existed
  }

  // ---- Themes & Quick Replies ----

  /** List all saved themes. */
  async listThemes(): Promise<TavernThemeRecord[]> {
    const items = await this.listJsonDir<TavernThemeRecord>(this.dirs.themes)
    return items.sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)) || b.updatedAt - a.updatedAt)
  }

  /** Upsert a visual theme record, optionally marking it active. */
  async upsertTheme(theme: Partial<TavernThemeRecord> & Pick<TavernThemeRecord, 'name'>): Promise<TavernThemeRecord> {
    await this.ensureReady()
    return withFileLock(this.fileLocks, this.dirs.themes, async () => {
      const now = Date.now()
      const id = safeId(theme.id ?? theme.name.toLowerCase().replace(/\s+/g, '-'), 'theme')
      await assertStemFree(this.dirs.themes, id, theme.id ?? id, 'theme')
      const existing = await readJsonSafe<TavernThemeRecord>(join(this.dirs.themes, `${id}.json`))
      if (theme.active) {
        for (const other of await this.listThemes()) {
          if (other.id !== id && other.active) {
            await atomicWriteFile(join(this.dirs.themes, `${other.id}.json`), JSON.stringify({ ...other, active: false }, null, 2))
          }
        }
      }
      const next: TavernThemeRecord = {
        id,
        sourceId: theme.id ?? id,
        name: theme.name,
        active: theme.active ?? existing?.active ?? false,
        mode: theme.mode ?? existing?.mode ?? 'dark',
        variables: theme.variables ?? existing?.variables ?? {},
        ...(theme.customCss !== undefined ? { customCss: theme.customCss }
          : existing?.customCss ? { customCss: existing.customCss } : {}),
        updatedAt: now,
      }
      await atomicWriteFile(join(this.dirs.themes, `${id}.json`), JSON.stringify(next, null, 2))
      this.invalidateCache(this.dirs.themes)
      return next
    })
  }

  /** Delete a visual theme by id, leaving every other theme untouched. */
  async deleteTheme(themeId: string): Promise<boolean> {
    await this.ensureReady()
    return withFileLock(this.fileLocks, this.dirs.themes, async () => {
      const id = safeId(themeId)
      const existed = (await readJsonSafe<TavernThemeRecord>(join(this.dirs.themes, `${id}.json`))) !== null
      await rm(join(this.dirs.themes, `${id}.json`), { force: true })
      this.invalidateCache(this.dirs.themes)
      return existed
    })
  }

  /** List ordered quick reply presets. */
  async listQuickReplies(): Promise<TavernQuickReply[]> {
    const items = await this.listJsonDir<TavernQuickReply>(this.dirs.quickReplies)
    return items.sort((a, b) => a.order - b.order)
  }

  /** Create or update a quick reply shortcut. */
  async upsertQuickReply(qr: Partial<TavernQuickReply> & Pick<TavernQuickReply, 'label' | 'message'>): Promise<TavernQuickReply> {
    await this.ensureReady()
    const id = safeId(qr.id ?? qr.label, 'qr')
    await assertStemFree(this.dirs.quickReplies, id, qr.id ?? id, 'quick reply')
    const existing = await readJsonSafe<TavernQuickReply>(join(this.dirs.quickReplies, `${id}.json`))
    const next: TavernQuickReply = {
      id,
      sourceId: qr.id ?? id,
      label: qr.label,
      message: qr.message,
      executeOnClick: qr.executeOnClick ?? existing?.executeOnClick ?? true,
      ...(qr.icon ?? existing?.icon ? { icon: qr.icon ?? existing?.icon } : {}),
      order: qr.order ?? existing?.order ?? 100,
    }
    await atomicWriteFile(join(this.dirs.quickReplies, `${id}.json`), JSON.stringify(next, null, 2))
    this.invalidateCache(this.dirs.quickReplies)
    return next
  }

  /** Delete a quick reply shortcut. */
  async deleteQuickReply(qrId: string): Promise<boolean> {
    await this.ensureReady()
    const id = safeId(qrId)
    const existed = (await readJsonSafe<TavernQuickReply>(join(this.dirs.quickReplies, `${id}.json`))) !== null
    await rm(join(this.dirs.quickReplies, `${id}.json`), { force: true })
    this.invalidateCache(this.dirs.quickReplies)
    return existed
  }

  // ---- Story Scripts / Novels ----

  /** Import and chunk a story script or novel outline, optionally binding it to a character card. */
  async importScript(input: ScriptImportInput): Promise<TavernScriptRecord> {
    await this.ensureReady()
    return importScriptInDir(
      this.dirs,
      this.fileLocks,
      input,
      () => { this.invalidateCache(this.dirs.scripts) },
    )
  }

  /** List all saved story scripts. */
  async listScripts(): Promise<TavernScriptRecord[]> {
    const listJsonDir: JsonDirLister = <T>(dir: string) => this.listJsonDir<T>(dir)
    return listScriptsInDir(this.dirs, listJsonDir)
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

  /** Get one story script by id or by bound cardId. */
  async getScript(scriptId: string): Promise<TavernScriptRecord | null> {
    await this.ensureReady()
    return getScriptInDir(this.dirs, scriptId)
  }

  /** Resolve the active script bound to `cardId`, if any. */
  async getScriptForCard(cardId: string): Promise<TavernScriptRecord | null> {
    const listJsonDir: JsonDirLister = <T>(dir: string) => this.listJsonDir<T>(dir)
    return getScriptForCardInDir(this.dirs, listJsonDir, cardId)
  }

  /** Update a script's title, reading cursor, chunks or boundCardId. */
  async updateScript(scriptId: string, patch: ScriptPatch): Promise<TavernScriptRecord | null> {
    await this.ensureReady()
    return updateScriptInDir(
      this.dirs,
      this.fileLocks,
      scriptId,
      patch,
      () => { this.invalidateCache(this.dirs.scripts) },
    )
  }

  /** Delete a story script by id. */
  async deleteScript(scriptId: string): Promise<boolean> {
    await this.ensureReady()
    return deleteScriptInDir(
      this.dirs,
      this.fileLocks,
      scriptId,
      () => { this.invalidateCache(this.dirs.scripts) },
    )
  }

  /** Build the prompt snippet around the current script cursor. */
  async buildScriptPromptBlock(cardId: string): Promise<string> {
    const listJsonDir: JsonDirLister = <T>(dir: string) => this.listJsonDir<T>(dir)
    return buildScriptPromptBlockInDir(this.dirs, listJsonDir, cardId)
  }

  /** 按剧本指定的正文 ID 生成当前游标上下文片段。 */
  async buildScriptPromptBlockById(scriptId: string): Promise<string> {
    return buildScriptPromptBlockByIdInDir(this.dirs, scriptId)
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
    const listJsonDir: JsonDirLister = <T>(dir: string) => this.listJsonDir<T>(dir)
    return listScenariosInDir(this.dirs, listJsonDir)
  }

  /** 按所属 Workspace ID 读取剧本档案。 */
  async getScenario(workspaceId: string): Promise<TavernScenarioProfile | null> {
    await this.ensureReady()
    const listJsonDir: JsonDirLister = <T>(dir: string) => this.listJsonDir<T>(dir)
    return getScenarioInDir(this.dirs, listJsonDir, workspaceId)
  }

  /** 按工作目录路径反查剧本档案。 */
  async getScenarioByDirectory(directory: string): Promise<TavernScenarioProfile | null> {
    const listJsonDir: JsonDirLister = <T>(dir: string) => this.listJsonDir<T>(dir)
    return getScenarioByDirectoryInDir(this.dirs, listJsonDir, directory)
  }

  /** 创建或更新剧本档案，传入 null 可显式清除可选资产绑定。 */
  async upsertScenario(input: ScenarioInput): Promise<TavernScenarioProfile> {
    await this.ensureReady()
    const listJsonDir: JsonDirLister = <T>(dir: string) => this.listJsonDir<T>(dir)
    return upsertScenarioInDir(
      this.dirs,
      this.fileLocks,
      listJsonDir,
      input,
      () => { this.invalidateCache(this.dirs.scenarios) },
    )
  }

  /** 移除剧本档案记录（不删除磁盘文件与会话日志）。 */
  async deleteScenario(workspaceId: string): Promise<boolean> {
    await this.ensureReady()
    return deleteScenarioInDir(
      this.dirs,
      this.fileLocks,
      workspaceId,
      () => { this.invalidateCache(this.dirs.scenarios) },
    )
  }
}
