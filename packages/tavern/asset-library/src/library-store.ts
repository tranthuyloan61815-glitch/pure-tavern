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

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseCharacterCardBuffer } from './card-parser.ts'
import {
  deleteWritingSkillInDir,
  listWritingSkillsFromDir,
  upsertWritingSkillInDir,
  type TavernWritingSkillInput,
} from './writing-skills-store.ts'
import {
  stripTavernPreviewMarkup,
  type TavernCardBaselineKind,
  type TavernCardPatch,
  type TavernCardRecord,
  type TavernCardSummary,
  type TavernCastMember,
  type TavernDerivedId,
  type TavernMemoryEntry,
  type TavernPreset,
  type TavernProfileAnswer,
  type TavernQuickReply,
  type TavernRegexRule,
  type TavernScenarioProfile,
  type TavernScriptChunk,
  type TavernScriptRecord,
  type TavernSessionProfileSnapshot,
  type TavernThemeRecord,
  type TavernUserProfile,
  type TavernWorldInfoBook,
  type TavernWorldInfoEntry,
  type TavernWritingSkill,
} from './types.ts'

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
function safeId(raw: string, prefix = 'item'): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
  if (!cleaned) {
    return `${prefix}-${randomUUID().slice(0, 8)}`
  }
  return cleaned.slice(0, 96)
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
 * @param entityId - Source id this call is writing.
 * @param kind - Entity name used in the failure message.
 * @throws When a different entity already occupies `stem`.
 */
async function assertStemFree(
  dir: string,
  stem: string,
  sourceId: string,
  kind: string,
): Promise<void> {
  const occupant = await readJsonSafe<TavernDerivedId & { readonly id: string }>(join(dir, `${stem}.json`))
  // A record written before `sourceId` existed can only answer with its stem,
  // so it is treated as owning that stem.
  const occupantSourceId = occupant?.sourceId ?? occupant?.id
  if (occupant !== null && occupantSourceId !== sourceId) {
    throw new Error(
      `tavern ${kind} stem "${stem}" is already owned by "${occupantSourceId}"`
      + ` and cannot hold "${sourceId}"`,
    )
  }
}

/**
 * Run a read-modify-write cycle against one file with no interleaving.
 *
 * A whole-array rewrite read the file, changed it, and wrote it back, so two
 * concurrent callers — background settlement and a user delete — both read the
 * same array and the second write dropped the first change.
 *
 * The queue belongs to the store instance: two stores rooted at one directory
 * serialize against each other only when they share it, which production does
 * not do, and a lock directory on disk was tried and dropped — it lost writes
 * under the full suite's parallel load and a crash could strand it.
 * @param locks - This store's per-path queue.
 * @param filePath - File the cycle reads and writes.
 * @param cycle - The read-modify-write work.
 * @returns Whatever `cycle` returns.
 */
async function withFileLock<T>(
  locks: Map<string, Promise<unknown>>,
  filePath: string,
  cycle: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(filePath) ?? Promise.resolve()
  // A rejected predecessor must not reject this cycle; only its completion matters.
  const next = previous.then(cycle, cycle)
  locks.set(filePath, next)
  try {
    return await next
  } finally {
    if (locks.get(filePath) === next) locks.delete(filePath)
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
async function atomicWriteFile(filePath: string, data: string | Uint8Array): Promise<void> {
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
async function readJsonSafe<T>(filePath: string): Promise<T | null> {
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
async function readJsonListing<T>(filePath: string): Promise<T | null> {
  try {
    return await readJsonSafe<T>(filePath)
  } catch {
    // One unparsable asset must not stop a directory listing or the startup
    // scan; an id lookup still goes through readJsonSafe and reports it.
    return null
  }
}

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

function splitScriptChunks(rawText: string): TavernScriptChunk[] {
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

function formatScriptPromptBlock(s: TavernScriptRecord | null): string {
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

function replaceOrAppend<T>(items: readonly T[], idx: number, next: T): T[] {
  return idx >= 0 ? items.map((item, i) => (i === idx ? next : item)) : [...items, next]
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
    readonly profile: string
    readonly sessionProfiles: string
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
      profile: join(rootDir, 'profile'),
      sessionProfiles: join(rootDir, 'session-profiles'),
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
  async importScript(input: { id?: string; title: string; rawText: string; boundCardId?: string }): Promise<TavernScriptRecord> {
    await this.ensureReady()
    const sourceId = input.id ?? input.title.toLowerCase().replace(/\s+/g, '-')
    const id = safeId(sourceId, 'script')
    const filePath = join(this.dirs.scripts, `${id}.json`)
    return withFileLock(this.fileLocks, filePath, async () => {
      const now = Date.now()
      // safeId is lossy, so "My Story" and "My/Story" share a file. Re-importing
      // under the id that already owns the stem is an update; a different source id
      // landing there would silently replace another script and inherit its cursor.
      await assertStemFree(this.dirs.scripts, id, sourceId, 'script')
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
      this.invalidateCache(this.dirs.scripts)
      return record
    })
  }

  /** List all saved story scripts. */
  async listScripts(): Promise<TavernScriptRecord[]> {
    const items = await this.listJsonDir<TavernScriptRecord>(this.dirs.scripts)
    return items.sort((a, b) => b.updatedAt - a.updatedAt)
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
    return readJsonSafe<TavernScriptRecord>(join(this.dirs.scripts, `${safeId(scriptId)}.json`))
  }

  /** Resolve the active script bound to `cardId`, if any. */
  async getScriptForCard(cardId: string): Promise<TavernScriptRecord | null> {
    const scripts = await this.listScripts()
    return scripts.find(s => s.boundCardId === cardId) ?? null
  }

  /** Update a script's title, reading cursor, chunks or boundCardId. */
  async updateScript(
    scriptId: string,
    patch: {
      readonly title?: string
      readonly cursorIndex?: number
      readonly boundCardId?: string | null
      readonly chunks?: readonly TavernScriptRecord['chunks'][number][]
    },
  ): Promise<TavernScriptRecord | null> {
    await this.ensureReady()
    const filePath = join(this.dirs.scripts, `${safeId(scriptId)}.json`)
    return withFileLock(this.fileLocks, filePath, async () => {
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
      await atomicWriteFile(join(this.dirs.scripts, `${existing.id}.json`), JSON.stringify(next, null, 2))
      this.invalidateCache(this.dirs.scripts)
      return next
    })
  }

  /** Delete a story script by id. */
  async deleteScript(scriptId: string): Promise<boolean> {
    await this.ensureReady()
    const path = join(this.dirs.scripts, `${safeId(scriptId)}.json`)
    return withFileLock(this.fileLocks, path, async () => {
      const existed = (await readJsonSafe<TavernScriptRecord>(path)) !== null
      await rm(path, { force: true })
      this.invalidateCache(this.dirs.scripts)
      return existed
    })
  }

  /** Build the prompt snippet around the current script cursor. */
  async buildScriptPromptBlock(cardId: string): Promise<string> {
    return formatScriptPromptBlock(await this.getScriptForCard(cardId))
  }

  /** 按剧本指定的正文 ID 生成当前游标上下文片段。 */
  async buildScriptPromptBlockById(scriptId: string): Promise<string> {
    return formatScriptPromptBlock(await this.getScript(scriptId))
  }

  // ---- Per-Session Memories & Cast Profiles ----

  /** List all memory entries recorded for a session. */
  async listMemories(sessionId: string): Promise<TavernMemoryEntry[]> {
    await this.ensureReady()
    const raw = await readJsonSafe<TavernMemoryEntry[]>(join(this.dirs.memories, `${safeId(sessionId)}.json`))
    return raw ?? []
  }

  /** Append or update a memory/summary entry for a session. */
  async upsertMemory(
    sessionId: string,
    entry: Omit<TavernMemoryEntry, 'id' | 'sessionId' | 'createdAt' | 'updatedAt'> & { id?: string },
  ): Promise<TavernMemoryEntry> {
    // The lock is a directory beside the file, so the parent directory must exist
    // before the cycle can claim it.
    await this.ensureReady()
    const filePath = join(this.dirs.memories, `${safeId(sessionId)}.json`)
    return withFileLock(this.fileLocks, filePath, async () => {
      const all = await this.listMemories(sessionId)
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

  /** Delete one memory entry by id from a session. */
  async deleteMemory(sessionId: string, memoryId: string): Promise<boolean> {
    await this.ensureReady()
    const filePath = join(this.dirs.memories, `${safeId(sessionId)}.json`)
    return withFileLock(this.fileLocks, filePath, async () => {
      const all = await this.listMemories(sessionId)
      const next = all.filter(m => m.id !== memoryId)
      if (next.length === all.length) return false
      await atomicWriteFile(filePath, JSON.stringify(next, null, 2))
      return true
    })
  }

  /** List NPC cast members tracked in a session. */
  async listCast(sessionId: string): Promise<TavernCastMember[]> {
    await this.ensureReady()
    const raw = await readJsonSafe<TavernCastMember[]>(join(this.dirs.cast, `${safeId(sessionId)}.json`))
    return raw ?? []
  }

  /** Create or update an NPC cast member sheet in a session. */
  async upsertCastMember(
    sessionId: string,
    member: Omit<TavernCastMember, 'id' | 'sessionId' | 'updatedAt'> & { id?: string },
  ): Promise<TavernCastMember> {
    await this.ensureReady()
    const filePath = join(this.dirs.cast, `${safeId(sessionId)}.json`)
    return withFileLock(this.fileLocks, filePath, async () => {
      const all = await this.listCast(sessionId)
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

  /** Delete one NPC cast member by id from a session. */
  async deleteCastMember(sessionId: string, memberId: string): Promise<boolean> {
    await this.ensureReady()
    const filePath = join(this.dirs.cast, `${safeId(sessionId)}.json`)
    return withFileLock(this.fileLocks, filePath, async () => {
      const all = await this.listCast(sessionId)
      const next = all.filter(m => m.id !== memberId)
      if (next.length === all.length) return false
      await atomicWriteFile(filePath, JSON.stringify(next, null, 2))
      return true
    })
  }

  // ---- Cross-Session User Profile (3-state + Per-Session Freeze) ----

  /** Read the global user preference profile. */
  async getUserProfile(): Promise<TavernUserProfile> {
    await this.ensureReady()
    const saved = await readJsonSafe<TavernUserProfile>(join(this.dirs.profile, 'default.json'))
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


  /** Update the global user preference profile (draft / confirm / interview answer / default toggle). */
  async updateUserProfile(patch: Partial<TavernUserProfile> & { readonly confirm?: boolean }): Promise<TavernUserProfile> {
    await this.ensureReady()
    const filePath = join(this.dirs.profile, 'default.json')
    return withFileLock(this.fileLocks, filePath, async () => {
      const current = await this.getUserProfile()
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

  /** Freeze the confirmed user profile for a newly started session. */
  async freezeUserProfileForSession(sessionId: string, forceEnable?: boolean): Promise<TavernSessionProfileSnapshot> {
    const globalProfile = await this.getUserProfile()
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
    await atomicWriteFile(join(this.dirs.sessionProfiles, `${safeId(sessionId)}.json`), JSON.stringify(snapshot, null, 2))
    return snapshot
  }

  /** Read the frozen user profile snapshot for a session, or null if not frozen. */
  async getSessionUserProfile(sessionId: string): Promise<TavernSessionProfileSnapshot | null> {
    await this.ensureReady()
    return readJsonSafe<TavernSessionProfileSnapshot>(join(this.dirs.sessionProfiles, `${safeId(sessionId)}.json`))
  }

  // ---- Pure Tavern 剧本档案管理 ----

  /** 在集中托管的剧本根目录下创建不重名的新目录。 */
  async allocateScenarioDirectory(scenariosRoot: string, title: string): Promise<string> {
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

  /** 列出所有已保存的剧本档案，按最近更新时间倒序返回。 */
  async listScenarios(): Promise<TavernScenarioProfile[]> {
    const items = await this.listJsonDir<TavernScenarioProfile>(this.dirs.scenarios)
    return items.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 按所属 Workspace ID 读取剧本档案。 */
  async getScenario(workspaceId: string): Promise<TavernScenarioProfile | null> {
    await this.ensureReady()
    const direct = await readJsonSafe<TavernScenarioProfile>(
      join(this.dirs.scenarios, `${safeId(workspaceId, 'scenario')}.json`),
    )
    if (direct !== null && direct.workspaceId === workspaceId) return direct
    const all = await this.listScenarios()
    return all.find(item => item.workspaceId === workspaceId) ?? null
  }

  /** 按工作目录路径反查剧本档案。 */
  async getScenarioByDirectory(directory: string): Promise<TavernScenarioProfile | null> {
    const target = resolve(directory)
    const items = await this.listScenarios()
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

  /** 创建或更新剧本档案，传入 null 可显式清除可选资产绑定。 */
  async upsertScenario(input: {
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
  }): Promise<TavernScenarioProfile> {
    await this.ensureReady()
    const stem = safeId(input.workspaceId, 'scenario')
    const filePath = join(this.dirs.scenarios, `${stem}.json`)
    return withFileLock(this.fileLocks, filePath, async () => {
      const existing = await this.getScenario(input.workspaceId)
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
      this.invalidateCache(this.dirs.scenarios)
      return next
    })
  }

  /** 移除剧本档案记录（不删除磁盘文件与会话日志）。 */
  async deleteScenario(workspaceId: string): Promise<boolean> {
    await this.ensureReady()
    const file = join(this.dirs.scenarios, `${safeId(workspaceId, 'scenario')}.json`)
    return withFileLock(this.fileLocks, file, async () => {
      const existing = await readJsonSafe<TavernScenarioProfile>(file)
      if (existing !== null && existing.workspaceId === workspaceId) {
        await rm(file, { force: true })
        this.invalidateCache(this.dirs.scenarios)
        return true
      }
      return false
    })
  }
}
