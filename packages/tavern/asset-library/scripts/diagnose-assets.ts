/**
 * Read-only diagnostic over a Pure Tavern asset directory.
 *
 * Reports the data problems the correctness fixes addressed, without touching a
 * single file: World Info entry ids that collide across a scenario's card book and
 * its bound global books, regex placements SillyTavern cannot produce, and cards
 * missing their immutable original backup.
 *
 * Run with the bundled DSH runtime:
 *   node --import tsx/esm packages/tavern/asset-library/scripts/diagnose-assets.ts [assetDir]
 *
 * @module @deepseek-ai/dsh-tavern-asset-library/scripts/diagnose-assets
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  isSillyTavernPlacement,
  type TavernCardRecord,
  type TavernRegexRule,
  type TavernScenarioProfile,
  type TavernWorldInfoBook,
  type TavernWorldInfoEntry,
} from '../src/types.ts'

/** One World Info book whose entries a scenario would lose to a card-book id collision. */
interface BookLoss {
  readonly scenarioFile: string
  readonly cardId: string
  readonly bookId: string
  readonly totalEntries: number
  readonly droppedIds: readonly string[]
  readonly renamedIds: readonly string[]
}

/** One card whose stored World Info ids came from the positional fallback. */
interface DegenerateCardIds {
  readonly cardFile: string
  readonly cardId: string
  readonly count: number
  readonly ids: readonly string[]
}

/** One regex rule carrying a placement SillyTavern cannot produce. */
interface BadPlacement {
  readonly source: string
  readonly ruleId: string
  readonly placements: readonly number[]
}

/** One card with no `cards-original` backup. */
interface MissingBackup {
  readonly cardFile: string
  readonly cardId: string
}

interface Diagnosis {
  readonly assetDir: string
  readonly counts: { readonly cards: number; readonly books: number; readonly scenarios: number }
  readonly bookLosses: readonly BookLoss[]
  readonly degenerateCardIds: readonly DegenerateCardIds[]
  readonly badPlacements: readonly BadPlacement[]
  readonly missingBackups: readonly MissingBackup[]
}

/** Read every `*.json` in a directory, or an empty list when the directory is absent. */
async function readJsonDir<T>(dir: string): Promise<readonly { file: string; value: T }[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const out: { file: string; value: T }[] = []
  for (const name of names.filter(n => n.endsWith('.json')).sort()) {
    const path = join(dir, name)
    try {
      const info = await stat(path)
      if (!info.isFile()) continue
      out.push({ file: name, value: JSON.parse(await readFile(path, 'utf8')) as T })
    } catch (error: unknown) {
      console.error(`skipped ${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return out
}

/** Whether an id is the positional fallback the old parser produced. */
function isPositionalFallback(id: string): boolean {
  return /^wi-\d+$/u.test(id)
}

/**
 * Reproduce `mergeWorldInfoEntries` for one scenario and report what each book loses.
 *
 * The merge keeps card entries first and renames a later entry whose id collides
 * with different content, so the answer here is what the current code does, not
 * what the pre-fix code did.
 */
function diagnoseScenario(
  scenarioFile: string,
  scenario: TavernScenarioProfile,
  card: TavernCardRecord | undefined,
  books: readonly TavernWorldInfoBook[],
): readonly BookLoss[] {
  if (card === undefined) return []
  const globalEntries: { bookId: string; entry: TavernWorldInfoEntry }[] = []
  for (const book of books) {
    if (!scenario.worldInfoIds.includes(book.id)) continue
    for (const entry of book.entries) globalEntries.push({ bookId: book.id, entry })
  }
  const seen = new Map<string, TavernWorldInfoEntry>()
  for (const entry of card.worldInfoEntries) seen.set(entry.id, entry)

  const perBook = new Map<string, { dropped: string[]; renamed: string[]; total: number }>()
  for (const { bookId, entry } of globalEntries) {
    const bucket = perBook.get(bookId) ?? { dropped: [], renamed: [], total: 0 }
    bucket.total += 1
    const existing = seen.get(entry.id)
    if (existing === undefined) {
      seen.set(entry.id, entry)
    } else if (existing.content === entry.content && existing.keys.join('\u0000') === entry.keys.join('\u0000')) {
      bucket.dropped.push(entry.id)
    } else {
      bucket.renamed.push(entry.id)
    }
    perBook.set(bookId, bucket)
  }

  return [...perBook].map(([bookId, bucket]) => ({
    scenarioFile,
    cardId: card.cardId,
    bookId,
    totalEntries: bucket.total,
    droppedIds: bucket.dropped,
    renamedIds: bucket.renamed,
  }))
}

/** Diagnose one asset directory without modifying it. */
async function diagnose(assetDir: string): Promise<Diagnosis> {
  const cards = await readJsonDir<TavernCardRecord>(join(assetDir, 'cards'))
  const books = await readJsonDir<TavernWorldInfoBook>(join(assetDir, 'worldbooks'))
  const scenarios = await readJsonDir<TavernScenarioProfile>(join(assetDir, 'scenarios'))
  const regexRules = await readJsonDir<TavernRegexRule>(join(assetDir, 'regex'))

  const cardById = new Map(cards.map(c => [c.value.cardId, c.value]))
  const bookValues = books.map(b => b.value)

  const bookLosses: BookLoss[] = []
  for (const { file, value } of scenarios) {
    bookLosses.push(...diagnoseScenario(file, value, cardById.get(value.defaultCardId ?? ''), bookValues))
  }

  const degenerateCardIds: DegenerateCardIds[] = []
  const badPlacements: BadPlacement[] = []
  const missingBackups: MissingBackup[] = []

  for (const { file, value } of cards) {
    const positional = value.worldInfoEntries.map(e => e.id).filter(isPositionalFallback)
    if (positional.length > 0) {
      degenerateCardIds.push({ cardFile: file, cardId: value.cardId, count: positional.length, ids: positional })
    }
    for (const rule of value.embeddedRegex ?? []) {
      const bad = rule.placement.filter(p => !isSillyTavernPlacement(p))
      if (bad.length > 0) badPlacements.push({ source: file, ruleId: rule.id, placements: bad })
    }
    const backup = join(assetDir, 'cards-original', `${value.cardId}.json`)
    try {
      await stat(backup)
    } catch {
      missingBackups.push({ cardFile: file, cardId: value.cardId })
    }
  }

  for (const { file, value } of regexRules) {
    const bad = value.placement.filter(p => !isSillyTavernPlacement(p))
    if (bad.length > 0) badPlacements.push({ source: `regex/${file}`, ruleId: value.id, placements: bad })
  }

  return {
    assetDir,
    counts: { cards: cards.length, books: books.length, scenarios: scenarios.length },
    bookLosses,
    degenerateCardIds,
    badPlacements,
    missingBackups,
  }
}

const target = process.argv[2] ?? join(homedir(), '.dsh', 'tavern-assets')
const result = await diagnose(target)

console.log(`asset dir: ${result.assetDir}`)
console.log(`cards=${String(result.counts.cards)} books=${String(result.counts.books)} scenarios=${String(result.counts.scenarios)}`)

console.log(`\nWorld Info books losing entries to a card-book id collision: ${String(result.bookLosses.length)}`)
for (const loss of result.bookLosses) {
  console.log(
    `  ${loss.scenarioFile} card=${loss.cardId} book=${loss.bookId}`
    + ` total=${String(loss.totalEntries)} dropped=${String(loss.droppedIds.length)} renamed=${String(loss.renamedIds.length)}`,
  )
  if (loss.droppedIds.length > 0) console.log(`    dropped: ${loss.droppedIds.join(', ')}`)
  if (loss.renamedIds.length > 0) console.log(`    renamed: ${loss.renamedIds.join(', ')}`)
}

console.log(`\nCards carrying positional-fallback World Info ids: ${String(result.degenerateCardIds.length)}`)
for (const card of result.degenerateCardIds) {
  console.log(`  ${card.cardFile} card=${card.cardId} count=${String(card.count)} ids=${card.ids.join(',')}`)
}

console.log(`\nRegex rules with a non-SillyTavern placement: ${String(result.badPlacements.length)}`)
for (const rule of result.badPlacements) {
  console.log(`  ${rule.source} rule=${rule.ruleId} placements=${rule.placements.join(',')}`)
}

console.log(`\nCards missing a cards-original backup: ${String(result.missingBackups.length)}`)
for (const card of result.missingBackups) {
  console.log(`  ${card.cardFile} card=${card.cardId}`)
}

console.log(`\n${JSON.stringify(result, null, 2)}`)
