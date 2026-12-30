/**
 * Directory-scoped persistence for character cards and avatars.
 *
 * Extracted from `library-store.ts` so `TavernAssetStore` composes these helpers
 * with its own directory list cache and `withFileLock`. Every helper preserves the
 * immutable `cards-original` baseline, `sha256` revision digest, per-path locking,
 * and cache invalidation of the original store methods.
 *
 * @module @deepseek-ai/dsh-tavern-asset-library/cards-store
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeWorldInfoEntry, parseCharacterCardBuffer } from './card-parser.ts'
import type { FileLocks } from './session-assets-store.ts'
import { atomicWriteFile, readJsonSafe, safeId, withFileLock } from './store-io.ts'
import { stripTavernPreviewMarkup } from './types.ts'
import type {
  TavernCardBaselineKind,
  TavernCardPatch,
  TavernCardRecord,
  TavernCardSummary,
} from './types.ts'

/** Directories backing character cards, avatars, and the immutable baseline directory. */
export type CardStoreDirs = {
  readonly rootDir: string
  readonly cards: string
  readonly avatars: string
}

/** Resolve the immutable original-card backup directory from the store root. */
function originalCardsDir(dirs: CardStoreDirs): string {
  return join(dirs.rootDir, 'cards-original')
}

/**
 * Import and persist a character card from PNG/JSON/CHARX bytes.
 * @param dirs - Directories backing cards, avatars, and the store root.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param buf - Raw PNG, JSON, or CHARX card bytes.
 * @param filename - Filename hint used by the card parser.
 * @param explicitCardId - Optional explicit card id overriding the derived one.
 * @returns The persisted card record.
 */
export async function importCardBufferInDir(
  dirs: CardStoreDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  buf: Uint8Array,
  filename: string = 'character.json',
  explicitCardId?: string,
): Promise<TavernCardRecord> {
  // Parsing is pure, so it stays outside the lock; everything that touches the
  // card, its avatar, and its baseline runs inside one cycle keyed by id. An
  // unlocked check-then-write let a delete's rm race an import's baseline write
  // and leave a surviving backup that restored a card the user had removed.
  const { card, avatarBuffer } = parseCharacterCardBuffer(buf, filename)
  const slug = safeId(card.name.toLowerCase().replace(/\s+/g, '-'), 'card')
  const digest = createHash('sha256').update(card.cardRevisionId).digest('hex').slice(0, 6)
  const cardId = explicitCardId ? safeId(explicitCardId, 'card') : `${slug.slice(0, 89)}-${digest}`
  return withFileLock(fileLocks, join(dirs.cards, `${cardId}.json`), async () => {
    const existing = await getCardInDir(dirs, cardId)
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
      await atomicWriteFile(join(dirs.avatars, `${cardId}.png`), avatarBuffer)
    }
    // Keep one immutable backup per card id, whatever import path supplied it: the
    // explicit-cardId route used to skip this entirely, so `restoreCardOriginal`
    // answered 404 for every card re-imported over a chosen id. Only a first import
    // produces a true original — re-importing over an existing card writes a second
    // working version, so a baseline seeded from it records `backfilled`.
    const origPath = join(originalCardsDir(dirs), `${cardId}.json`)
    if ((await readJsonSafe<TavernCardRecord>(origPath)) === null) {
      await mkdir(originalCardsDir(dirs), { recursive: true })
      const baselineKind: TavernCardBaselineKind = existing === null ? 'imported' : 'backfilled'
      await atomicWriteFile(origPath, JSON.stringify({ ...record, baselineKind }, null, 2))
      onInvalidate(originalCardsDir(dirs))
    }
    await atomicWriteFile(join(dirs.cards, `${cardId}.json`), JSON.stringify(record, null, 2))
    onInvalidate(dirs.cards)
    return record
  })
}

/**
 * 将工作版角色卡恢复为首次导入时保存的不可变原版快照。
 * @param dirs - Directories backing cards, avatars, and the store root.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param cardId - Card identifier to restore.
 * @returns The restored card record, or `null` when no baseline exists.
 */
export async function restoreCardOriginalInDir(
  dirs: CardStoreDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  cardId: string,
): Promise<TavernCardRecord | null> {
  const stem = safeId(cardId, 'card')
  return withFileLock(fileLocks, join(dirs.cards, `${stem}.json`), async () => {
    // The baseline is addressed by the requested id, so the restore must land on
    // that same id. Writing it under the cardId stored inside the baseline file
    // created a second card whenever the two disagreed — a hand-edited or legacy
    // baseline did exactly that — and left the requested card untouched.
    const origPath = join(originalCardsDir(dirs), `${stem}.json`)
    const orig = await readJsonSafe<TavernCardRecord>(origPath)
    if (orig === null) return null
    const restored: TavernCardRecord = { ...orig, cardId: stem, updatedAt: Date.now() }
    await atomicWriteFile(join(dirs.cards, `${stem}.json`), JSON.stringify(restored, null, 2))
    onInvalidate(dirs.cards)
    return restored
  })
}

/**
 * Build summaries sorted by most recently updated, annotated with baseline provenance.
 * @param cards - Stored card records.
 * @param baselineKinds - Baseline provenance keyed by file stem.
 * @returns Card summaries sorted by `updatedAt` descending.
 */
export function summarizeCards(
  cards: TavernCardRecord[],
  baselineKinds: ReadonlyMap<string, TavernCardBaselineKind | undefined>,
): TavernCardSummary[] {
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

/**
 * Retrieve one full card record by id.
 * @param dirs - Directories backing cards, avatars, and the store root.
 * @param cardId - Card identifier used to derive the file stem.
 * @returns The stored card record, or `null` when absent.
 */
export async function getCardInDir(
  dirs: CardStoreDirs,
  cardId: string,
): Promise<TavernCardRecord | null> {
  return readJsonSafe<TavernCardRecord>(join(dirs.cards, `${safeId(cardId)}.json`))
}

/**
 * Read PNG avatar bytes for a card, or null if absent.
 * @param dirs - Directories backing cards, avatars, and the store root.
 * @param cardId - Card identifier used to derive the avatar filename.
 * @returns Raw PNG bytes, or `null` when the avatar does not exist.
 */
export async function getCardAvatarInDir(
  dirs: CardStoreDirs,
  cardId: string,
): Promise<Uint8Array | null> {
  try {
    return await readFile(join(dirs.avatars, `${safeId(cardId)}.png`))
  } catch {
    // A card imported from JSON has no avatar file; that is an ordinary answer.
    return null
  }
}

/**
 * Save or replace the avatar image for an existing card and mark `hasAvatar: true`.
 * @param dirs - Directories backing cards, avatars, and the store root.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param cardId - Card identifier whose avatar is updated.
 * @param bytes - Raw PNG image bytes.
 * @returns Updated card record, or `null` when the card does not exist.
 */
export async function setCardAvatarInDir(
  dirs: CardStoreDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  cardId: string,
  bytes: Uint8Array,
): Promise<TavernCardRecord | null> {
  const id = safeId(cardId)
  return withFileLock(fileLocks, join(dirs.cards, `${id}.json`), async () => {
    const existing = await getCardInDir(dirs, id)
    if (existing === null) return null
    await atomicWriteFile(join(dirs.avatars, `${id}.png`), bytes)
    const next: TavernCardRecord = {
      ...existing,
      hasAvatar: true,
      updatedAt: Date.now(),
    }
    await atomicWriteFile(join(dirs.cards, `${id}.json`), JSON.stringify(next, null, 2))
    onInvalidate(dirs.cards)
    return next
  })
}

/**
 * Replace the embedded World Info (`character_book`) entries on an existing card.
 * @param dirs - Directories backing cards, avatars, and the store root.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param cardId - Target card identifier.
 * @param rawEntries - Raw or normalized World Info entries to store.
 * @returns Updated card record, or `null` when the card does not exist.
 */
export async function updateCardEmbeddedBookInDir(
  dirs: CardStoreDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  cardId: string,
  rawEntries: readonly unknown[],
): Promise<TavernCardRecord | null> {
  const id = safeId(cardId)
  return withFileLock(fileLocks, join(dirs.cards, `${id}.json`), async () => {
    const existing = await getCardInDir(dirs, id)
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
    await atomicWriteFile(join(dirs.cards, `${id}.json`), JSON.stringify(next, null, 2))
    onInvalidate(dirs.cards)
    return next
  })
}

/**
 * Delete a card record, its avatar image, and its immutable original backup.
 * @param dirs - Directories backing cards, avatars, and the store root.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param cardId - Card identifier to delete.
 * @returns Whether a card record existed.
 */
export async function deleteCardInDir(
  dirs: CardStoreDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  cardId: string,
): Promise<boolean> {
  const id = safeId(cardId)
  return withFileLock(fileLocks, join(dirs.cards, `${id}.json`), async () => {
    const existed = (await getCardInDir(dirs, id)) !== null
    // Drop the backup too: a surviving original would silently become the restore
    // target of an unrelated card re-imported under the same id later.
    await Promise.all([
      rm(join(dirs.cards, `${id}.json`), { force: true }),
      rm(join(dirs.avatars, `${id}.png`), { force: true }),
      rm(join(originalCardsDir(dirs), `${id}.json`), { force: true }),
    ])
    onInvalidate(dirs.cards)
    onInvalidate(originalCardsDir(dirs))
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
 * @param dirs - Directories backing cards, avatars, and the store root.
 * @param fileLocks - Per-path read-modify-write queue.
 * @param onInvalidate - Cache invalidation callback invoked with each modified directory.
 * @param cardId - stored card id.
 * @param patch - fields to change; omitted fields keep their stored value.
 * @returns the updated record, or null when the card does not exist.
 */
export async function updateCardInDir(
  dirs: CardStoreDirs,
  fileLocks: FileLocks,
  onInvalidate: (dir: string) => void,
  cardId: string,
  patch: TavernCardPatch,
): Promise<TavernCardRecord | null> {
  const id = safeId(cardId)
  return withFileLock(fileLocks, join(dirs.cards, `${id}.json`), async () => {
    const existing = await getCardInDir(dirs, id)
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
    await atomicWriteFile(join(dirs.cards, `${id}.json`), JSON.stringify(next, null, 2))
    onInvalidate(dirs.cards)
    return next
  })
}
