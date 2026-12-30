/**
 * Directory-scoped persistence for global shared assets: presets, World Info
 * books, regex rules, themes, and quick replies.
 *
 * Extracted from `library-store.ts` so `TavernAssetStore` composes these helpers
 * with its own directory list cache and `withFileLock`. Every helper preserves the
 * stem-collision rejection, default preset/theme fallback, per-path locking,
 * and cache invalidation of the original store methods.
 *
 * @module @deepseek-ai/dsh-tavern-asset-library/global-assets-store
 */

import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { JsonDirLister } from './scenarios-scripts-store.ts'
import type { FileLocks } from './session-assets-store.ts'
import { assertStemFree, atomicWriteFile, readJsonSafe, safeId, withFileLock } from './store-io.ts'
import type {
  TavernPreset,
  TavernQuickReply,
  TavernRegexRule,
  TavernThemeRecord,
  TavernWorldInfoBook,
  TavernWorldInfoEntry,
} from './types.ts'

/** Directories backing global shared assets. */
export type GlobalAssetsDirs = {
  readonly presets: string
  readonly worldbooks: string
  readonly regex: string
  readonly themes: string
  readonly quickReplies: string
}

type GlobalAsset = TavernPreset | TavernWorldInfoBook | TavernRegexRule | TavernThemeRecord | TavernQuickReply

/** 在目录锁内分配标识。同名自动写入沿用原记录，显式标识只能更新自己的记录。 */
async function resolveGlobalAsset<T extends GlobalAsset>(
  dir: string,
  input: Partial<T>,
  name: string,
  prefix: string,
  kind: string,
): Promise<{ id: string; sourceId: string; existing: T | null }> {
  if (input.id !== undefined) {
    const id = safeId(input.id, prefix)
    const existing = await assertStemFree<T>(dir, id, input.id, kind)
    return { id, sourceId: existing?.sourceId ?? input.id, existing }
  }
  const stem = prefix === 'rx' || prefix === 'qr' ? name : name.toLowerCase().replace(/\s+/g, '-')
  const base = safeId(stem, prefix)
  for (let index = 1; ; index++) {
    const suffix = index === 1 ? '' : `-${index}`
    const id = base.slice(0, 96 - suffix.length) + suffix
    const existing = await readJsonSafe<T>(join(dir, `${id}.json`))
    const sourceId = input.sourceId ?? id
    if (existing === null) return { id, sourceId, existing }
    const oldName = 'name' in existing ? existing.name : 'scriptName' in existing ? existing.scriptName : existing.label
    if (oldName === name && (existing.sourceId ?? existing.id) === sourceId) return { id, sourceId, existing }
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
      maxTokens: 16384,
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

/**
 * List all presets ordered with default first, then updatedAt descending.
 * @param dirs - Directories backing global shared assets.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @returns Stored presets in display order.
 */
export async function listPresetsInDir(
  dirs: GlobalAssetsDirs,
  listJsonDir: JsonDirLister,
): Promise<TavernPreset[]> {
  const items = await listJsonDir<TavernPreset>(dirs.presets)
  return items.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)) || b.updatedAt - a.updatedAt)
}

/**
 * Get one preset by id or resolve the active default preset.
 * @param dirs - Directories backing global shared assets.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @param presetId - Optional preset identifier.
 * @returns The requested preset, the default preset, or the built-in fallback.
 */
export async function getPresetInDir(
  dirs: GlobalAssetsDirs,
  listJsonDir: JsonDirLister,
  presetId?: string,
): Promise<TavernPreset> {
  const all = await listPresetsInDir(dirs, listJsonDir)
  if (presetId) {
    const found = all.find(p => p.id === presetId)
    if (found) return found
  }
  return all.find(p => p.isDefault) ?? all[0] ?? createBuiltinDefaultPreset()
}

/**
 * Save or update a preset, maintaining single `isDefault` invariant if set.
 * @param dirs - Directories backing global shared assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param input - Preset fields to write.
 * @returns The persisted preset.
 */
export async function upsertPresetInDir(
  dirs: GlobalAssetsDirs,
  fileLocks: FileLocks,
  listJsonDir: JsonDirLister,
  onInvalidate: (dir: string) => void,
  input: Partial<TavernPreset> & Pick<TavernPreset, 'name'>,
): Promise<TavernPreset> {
  return withFileLock(fileLocks, dirs.presets, async () => {
    const now = Date.now()
    const { id, sourceId, existing } = await resolveGlobalAsset<TavernPreset>(
      dirs.presets, input, input.name, 'preset', 'preset',
    )
    if (input.isDefault) {
      const others = await listPresetsInDir(dirs, listJsonDir)
      for (const other of others) {
        if (other.id !== id && other.isDefault) {
          await atomicWriteFile(
            join(dirs.presets, `${other.id}.json`),
            JSON.stringify({ ...other, isDefault: false }, null, 2),
          )
        }
      }
    }
    const base = existing ?? createBuiltinDefaultPreset(now)
    const next: TavernPreset = {
      ...base,
      ...input,
      id,
      sourceId,
      sampling: { ...base.sampling, ...input.sampling },
      promptOrder: input.promptOrder ?? base.promptOrder,
      prompts: input.prompts ?? base.prompts,
      createdAt: existing?.createdAt ?? input.createdAt ?? now,
      updatedAt: now,
    }
    await atomicWriteFile(join(dirs.presets, `${id}.json`), JSON.stringify(next, null, 2))
    onInvalidate(dirs.presets)
    return next
  })
}

/**
 * Delete a non-default preset by id (or remove any named preset).
 * @param dirs - Directories backing global shared assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param presetId - Preset identifier to delete.
 * @returns Whether a preset file existed.
 */
export async function deletePresetInDir(
  dirs: GlobalAssetsDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  presetId: string,
): Promise<boolean> {
  return withFileLock(fileLocks, dirs.presets, async () => {
    const id = safeId(presetId)
    const existed = (await readJsonSafe<TavernPreset>(join(dirs.presets, `${id}.json`))) !== null
    await rm(join(dirs.presets, `${id}.json`), { force: true })
    onInvalidate(dirs.presets)
    return existed
  })
}

/**
 * List all global World Info books.
 * @param dirs - Directories backing global shared assets.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @returns World Info books sorted by `updatedAt` descending.
 */
export async function listWorldBooksInDir(
  dirs: GlobalAssetsDirs,
  listJsonDir: JsonDirLister,
): Promise<TavernWorldInfoBook[]> {
  const books = await listJsonDir<TavernWorldInfoBook>(dirs.worldbooks)
  return books.sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * Gather all entries from all currently enabled global World Info books.
 * @param dirs - Directories backing global shared assets.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @returns Entries from enabled global books.
 */
export async function listEnabledGlobalWorldEntriesInDir(
  dirs: GlobalAssetsDirs,
  listJsonDir: JsonDirLister,
): Promise<TavernWorldInfoEntry[]> {
  const books = await listWorldBooksInDir(dirs, listJsonDir)
  const result: TavernWorldInfoEntry[] = []
  for (const book of books) {
    if (!book.enabled) continue
    result.push(...book.entries)
  }
  return result
}

/**
 * 按剧本指定世界书 ID 列表收集条目（即使该书未设为全局启用也会纳入）。
 * @param dirs - Directories backing global shared assets.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @param bookIds - World Info book identifiers to collect.
 * @returns Entries from the requested books.
 */
export async function listWorldEntriesByBookIdsInDir(
  dirs: GlobalAssetsDirs,
  listJsonDir: JsonDirLister,
  bookIds: readonly string[],
): Promise<TavernWorldInfoEntry[]> {
  if (bookIds.length === 0) return []
  const wanted = new Set(bookIds)
  const books = await listWorldBooksInDir(dirs, listJsonDir)
  const result: TavernWorldInfoEntry[] = []
  for (const book of books) {
    if (wanted.has(book.id)) result.push(...book.entries)
  }
  return result
}

/**
 * Create or update a World Info book.
 * @param dirs - Directories backing global shared assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param input - World Info book fields to write.
 * @returns The persisted World Info book.
 */
export async function upsertWorldBookInDir(
  dirs: GlobalAssetsDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  input: Partial<TavernWorldInfoBook> & Pick<TavernWorldInfoBook, 'name'>,
): Promise<TavernWorldInfoBook> {
  return withFileLock(fileLocks, dirs.worldbooks, async () => {
    const now = Date.now()
    const { id, sourceId, existing } = await resolveGlobalAsset<TavernWorldInfoBook>(
      dirs.worldbooks, input, input.name, 'wi', 'world book',
    )
    const next: TavernWorldInfoBook = {
      id,
      sourceId,
      name: input.name,
      ...(input.description ?? existing?.description ? { description: input.description ?? existing?.description } : {}),
      enabled: input.enabled ?? existing?.enabled ?? true,
      entries: input.entries ?? existing?.entries ?? [],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    await atomicWriteFile(join(dirs.worldbooks, `${id}.json`), JSON.stringify(next, null, 2))
    onInvalidate(dirs.worldbooks)
    return next
  })
}

/**
 * Delete a World Info book.
 * @param dirs - Directories backing global shared assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param bookId - World Info book identifier to delete.
 * @returns Whether a book file existed.
 */
export async function deleteWorldBookInDir(
  dirs: GlobalAssetsDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  bookId: string,
): Promise<boolean> {
  return withFileLock(fileLocks, dirs.worldbooks, async () => {
    const id = safeId(bookId)
    const existed = (await readJsonSafe<TavernWorldInfoBook>(join(dirs.worldbooks, `${id}.json`))) !== null
    await rm(join(dirs.worldbooks, `${id}.json`), { force: true })
    onInvalidate(dirs.worldbooks)
    return existed
  })
}

/**
 * List all stored global (and optional card/scenario-scoped) regex scripts.
 * @param dirs - Directories backing global shared assets.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @param cardId - Optional character card identifier for scoped rules.
 * @param scenarioRegexIds - Optional scenario regex rule identifiers to include.
 * @returns Matching regex rules.
 */
export async function listRegexRulesInDir(
  dirs: GlobalAssetsDirs,
  listJsonDir: JsonDirLister,
  cardId?: string,
  scenarioRegexIds?: readonly string[],
): Promise<TavernRegexRule[]> {
  const all = await listJsonDir<TavernRegexRule>(dirs.regex)
  const scenarioSet = scenarioRegexIds !== undefined && scenarioRegexIds.length > 0 ? new Set(scenarioRegexIds) : undefined
  return all.filter(rule =>
    rule.cardId === undefined
    || (cardId !== undefined && rule.cardId === cardId)
    || (scenarioSet !== undefined && scenarioSet.has(rule.id)),
  )
}

/**
 * Create or update a regex rule.
 * @param dirs - Directories backing global shared assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param rule - Regex rule fields to write.
 * @returns The persisted regex rule.
 */
export async function upsertRegexRuleInDir(
  dirs: GlobalAssetsDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  rule: Partial<TavernRegexRule> & Pick<TavernRegexRule, 'scriptName' | 'findRegex'>,
): Promise<TavernRegexRule> {
  return withFileLock(fileLocks, dirs.regex, async () => {
    const { id, sourceId, existing } = await resolveGlobalAsset<TavernRegexRule>(
      dirs.regex, rule, rule.scriptName, 'rx', 'regex rule',
    )
    const next: TavernRegexRule = {
      id,
      sourceId,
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
    await atomicWriteFile(join(dirs.regex, `${id}.json`), JSON.stringify(next, null, 2))
    onInvalidate(dirs.regex)
    return next
  })
}

/**
 * Delete a regex rule by id.
 * @param dirs - Directories backing global shared assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param ruleId - Regex rule identifier to delete.
 * @returns Whether a rule file existed.
 */
export async function deleteRegexRuleInDir(
  dirs: GlobalAssetsDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  ruleId: string,
): Promise<boolean> {
  return withFileLock(fileLocks, dirs.regex, async () => {
    const id = safeId(ruleId)
    const existed = (await readJsonSafe<TavernRegexRule>(join(dirs.regex, `${id}.json`))) !== null
    await rm(join(dirs.regex, `${id}.json`), { force: true })
    onInvalidate(dirs.regex)
    return existed
  })
}

/**
 * List all saved themes.
 * @param dirs - Directories backing global shared assets.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @returns Themes sorted with active first, then `updatedAt` descending.
 */
export async function listThemesInDir(
  dirs: GlobalAssetsDirs,
  listJsonDir: JsonDirLister,
): Promise<TavernThemeRecord[]> {
  const items = await listJsonDir<TavernThemeRecord>(dirs.themes)
  return items.sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)) || b.updatedAt - a.updatedAt)
}

/**
 * Upsert a visual theme record, optionally marking it active.
 * @param dirs - Directories backing global shared assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param theme - Theme fields to write.
 * @returns The persisted theme.
 */
export async function upsertThemeInDir(
  dirs: GlobalAssetsDirs,
  fileLocks: FileLocks,
  listJsonDir: JsonDirLister,
  onInvalidate: (dir: string) => void,
  theme: Partial<TavernThemeRecord> & Pick<TavernThemeRecord, 'name'>,
): Promise<TavernThemeRecord> {
  return withFileLock(fileLocks, dirs.themes, async () => {
    const now = Date.now()
    const { id, sourceId, existing } = await resolveGlobalAsset<TavernThemeRecord>(
      dirs.themes, theme, theme.name, 'theme', 'theme',
    )
    if (theme.active) {
      for (const other of await listThemesInDir(dirs, listJsonDir)) {
        if (other.id !== id && other.active) {
          await atomicWriteFile(
            join(dirs.themes, `${other.id}.json`),
            JSON.stringify({ ...other, active: false }, null, 2),
          )
        }
      }
    }
    const next: TavernThemeRecord = {
      id,
      sourceId,
      name: theme.name,
      active: theme.active ?? existing?.active ?? false,
      mode: theme.mode ?? existing?.mode ?? 'dark',
      variables: theme.variables ?? existing?.variables ?? {},
      ...(theme.customCss !== undefined ? { customCss: theme.customCss }
        : existing?.customCss ? { customCss: existing.customCss } : {}),
      updatedAt: now,
    }
    await atomicWriteFile(join(dirs.themes, `${id}.json`), JSON.stringify(next, null, 2))
    onInvalidate(dirs.themes)
    return next
  })
}

/**
 * Delete a visual theme by id, leaving every other theme untouched.
 * @param dirs - Directories backing global shared assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param themeId - Theme identifier to delete.
 * @returns Whether a theme file existed.
 */
export async function deleteThemeInDir(
  dirs: GlobalAssetsDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  themeId: string,
): Promise<boolean> {
  return withFileLock(fileLocks, dirs.themes, async () => {
    const id = safeId(themeId)
    const existed = (await readJsonSafe<TavernThemeRecord>(join(dirs.themes, `${id}.json`))) !== null
    await rm(join(dirs.themes, `${id}.json`), { force: true })
    onInvalidate(dirs.themes)
    return existed
  })
}

/**
 * List ordered quick reply presets.
 * @param dirs - Directories backing global shared assets.
 * @param listJsonDir - Cached JSON directory listing provider.
 * @returns Quick replies sorted by `order` ascending.
 */
export async function listQuickRepliesInDir(
  dirs: GlobalAssetsDirs,
  listJsonDir: JsonDirLister,
): Promise<TavernQuickReply[]> {
  const items = await listJsonDir<TavernQuickReply>(dirs.quickReplies)
  return items.sort((a, b) => a.order - b.order)
}

/**
 * Create or update a quick reply shortcut.
 * @param dirs - Directories backing global shared assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param qr - Quick reply fields to write.
 * @returns The persisted quick reply.
 */
export async function upsertQuickReplyInDir(
  dirs: GlobalAssetsDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  qr: Partial<TavernQuickReply> & Pick<TavernQuickReply, 'label' | 'message'>,
): Promise<TavernQuickReply> {
  return withFileLock(fileLocks, dirs.quickReplies, async () => {
    const { id, sourceId, existing } = await resolveGlobalAsset<TavernQuickReply>(
      dirs.quickReplies, qr, qr.label, 'qr', 'quick reply',
    )
    const next: TavernQuickReply = {
      id,
      sourceId,
      label: qr.label,
      message: qr.message,
      executeOnClick: qr.executeOnClick ?? existing?.executeOnClick ?? true,
      ...(qr.icon ?? existing?.icon ? { icon: qr.icon ?? existing?.icon } : {}),
      order: qr.order ?? existing?.order ?? 100,
    }
    await atomicWriteFile(join(dirs.quickReplies, `${id}.json`), JSON.stringify(next, null, 2))
    onInvalidate(dirs.quickReplies)
    return next
  })
}

/**
 * Delete a quick reply shortcut.
 * @param dirs - Directories backing global shared assets.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param qrId - Quick reply identifier to delete.
 * @returns Whether a quick reply file existed.
 */
export async function deleteQuickReplyInDir(
  dirs: GlobalAssetsDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  qrId: string,
): Promise<boolean> {
  return withFileLock(fileLocks, dirs.quickReplies, async () => {
    const id = safeId(qrId)
    const existed = (await readJsonSafe<TavernQuickReply>(join(dirs.quickReplies, `${id}.json`))) !== null
    await rm(join(dirs.quickReplies, `${id}.json`), { force: true })
    onInvalidate(dirs.quickReplies)
    return existed
  })
}
