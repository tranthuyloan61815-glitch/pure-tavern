/**
 * Directory-scoped filesystem helpers for per-scene writing skills.
 *
 * Extracted from `library-store.ts` so `TavernAssetStore` can compose them with
 * its own directory list cache and `withFileLock`. Every helper follows the same
 * single-segment id validation, loud corruption reporting, stem-collision
 * rejection, and atomic rename write contract as the rest of the asset library.
 *
 * @module @deepseek-ai/dsh-tavern-asset-library/writing-skills-store
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TavernDerivedId, TavernWritingSceneType, TavernWritingSkill } from './types.ts'

/** Editable fields for creating or updating a stored writing skill. */
export type TavernWritingSkillInput =
  Partial<Omit<TavernWritingSkill, 'createdAt' | 'updatedAt'>>
  & Pick<TavernWritingSkill, 'name' | 'instructions'>

/** Supported scene types, in the order used for normalization fallbacks. */
const SCENE_TYPES: readonly TavernWritingSceneType[] = [
  'dialogue',
  'combat',
  'mystery',
  'romance',
  'atmosphere',
  'crisis',
  'custom',
]

/**
 * Sanitize user/external identifiers to safe file-stem tokens.
 * @param raw - Identifier from a user, a card, or an external file.
 * @param prefix - Stem prefix used when the sanitized value is empty.
 * @returns A filesystem-safe stem of at most 96 characters.
 */
function safeId(raw: string, prefix = 'skill'): string {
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
 * Read one JSON asset file, distinguishing absence from corruption.
 * @param filePath - Absolute path to the JSON file.
 * @returns The parsed value, or `null` only when the file does not exist.
 * @throws When the file exists but cannot be read or parsed.
 */
async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error: unknown) {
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
      /* v8 ignore next -- JSON.parse always throws an Error */
      `tavern asset ${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

/**
 * Reject a derived stem that another entity already owns.
 * @param dir - Directory holding the writing skill files.
 * @param stem - Derived file stem.
 * @param sourceId - Source id this call is writing.
 * @throws When a different entity already occupies `stem`.
 */
async function assertStemFree(dir: string, stem: string, sourceId: string): Promise<void> {
  const occupant = await readJsonSafe<TavernDerivedId & { readonly id: string }>(join(dir, `${stem}.json`))
  const occupantSourceId = occupant?.sourceId ?? occupant?.id
  if (occupant !== null && occupantSourceId !== sourceId) {
    throw new Error(
      `tavern writing skill stem "${stem}" is already owned by "${occupantSourceId}"`
      + ` and cannot hold "${sourceId}"`,
    )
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
async function atomicWriteFile(filePath: string, data: string): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(tempPath, data)
  let lastError: unknown
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rename(tempPath, filePath)
      return
    } catch (error: unknown) {
      lastError = error
      /* v8 ignore start -- a filesystem error always carries a code */
      const code = error !== null && typeof error === 'object' && 'code' in error
        ? (error as { code?: string }).code
        : undefined
      /* v8 ignore stop */
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') break
      await new Promise<void>((resolve) => { setTimeout(resolve, 20 * (attempt + 1)) })
    }
  }
  /* v8 ignore next 2 -- a forced removal does not fail */
  await rm(tempPath, { force: true }).catch(() => undefined)
  throw lastError
}

/**
 * Normalize a scene type to one of the supported values.
 * @param raw - Candidate scene type from persisted or incoming data.
 * @param fallback - Value used when the candidate is not recognized.
 * @returns A supported scene type.
 */
function normalizeSceneType(
  raw: string | undefined,
  fallback: TavernWritingSceneType,
): TavernWritingSceneType {
  return typeof raw === 'string' && (SCENE_TYPES as readonly string[]).includes(raw)
    ? raw as TavernWritingSceneType
    : fallback
}

/**
 * Normalize a priority to a finite number.
 * @param raw - Candidate priority.
 * @param fallback - Value used when the candidate is not a finite number.
 * @returns A finite priority.
 */
function normalizePriority(raw: number | undefined, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback
}

/**
 * Normalize a trigger list, trimming and dropping blank entries.
 * @param raw - Candidate trigger strings.
 * @param fallback - Value used when the candidate is not an array.
 * @returns A deduplicated list of non-empty trigger strings.
 */
function normalizeTriggers(
  raw: readonly string[] | undefined,
  fallback: readonly string[],
): string[] {
  const source = Array.isArray(raw) ? raw : fallback
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of source) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

/**
 * List every writing skill in a directory, highest priority first.
 *
 * Corrupt JSON fails loudly rather than being skipped: returning a partial
 * listing would make a broken skill disappear while its file still occupies an
 * id. A missing directory lists as empty.
 * @param dir - Directory holding the writing skill JSON files.
 * @returns Skills sorted by priority desc, updatedAt desc, then id asc.
 * @throws When any `.json` file in `dir` cannot be read or parsed.
 */
export async function listWritingSkillsFromDir(dir: string): Promise<TavernWritingSkill[]> {
  let files: string[]
  try {
    files = (await readdir(dir)).filter(file => file.endsWith('.json'))
  } catch (error: unknown) {
    /* v8 ignore start -- a filesystem error always carries a code */
    const code = error !== null && typeof error === 'object' && 'code' in error
      ? (error as { code?: string }).code
      : undefined
    /* v8 ignore stop */
    if (code === 'ENOENT') return []
    throw error
  }
  const skills = await Promise.all(
    files.map(file => readJsonSafe<TavernWritingSkill>(join(dir, file))),
  )
  const parsed: TavernWritingSkill[] = []
  for (const skill of skills) {
    if (skill !== null) parsed.push(skill)
  }
  return parsed.sort((a, b) =>
    b.priority - a.priority
    || b.updatedAt - a.updatedAt
    || a.id.localeCompare(b.id),
  )
}

/**
 * Create or update a writing skill in a directory.
 *
 * `safeId` is lossy, so a stem already owned by another `sourceId` is refused
 * instead of overwriting that skill. `createdAt` is preserved on update.
 * @param dir - Directory holding the writing skill JSON files.
 * @param input - Skill fields to write.
 * @returns The persisted skill.
 * @throws When the derived stem is owned by another skill, or the write fails.
 */
export async function upsertWritingSkillInDir(
  dir: string,
  input: TavernWritingSkillInput,
): Promise<TavernWritingSkill> {
  await mkdir(dir, { recursive: true })
  const now = Date.now()
  const id = safeId(input.id ?? input.name.toLowerCase().replace(/\s+/g, '-'), 'skill')
  const sourceId = input.id ?? id
  const filePath = join(dir, `${id}.json`)
  await assertStemFree(dir, id, sourceId)
  const existing = await readJsonSafe<TavernWritingSkill>(filePath)
  const next: TavernWritingSkill = {
    id,
    sourceId,
    name: input.name,
    sceneType: normalizeSceneType(input.sceneType ?? existing?.sceneType, 'custom'),
    description: input.description ?? existing?.description ?? '',
    triggers: normalizeTriggers(input.triggers ?? existing?.triggers, []),
    instructions: input.instructions,
    priority: normalizePriority(input.priority ?? existing?.priority, 0),
    enabled: input.enabled ?? existing?.enabled ?? true,
    ...(input.scenarioId ?? existing?.scenarioId ? { scenarioId: input.scenarioId ?? existing?.scenarioId } : {}),
    ...(input.isBuiltin ?? existing?.isBuiltin ? { isBuiltin: input.isBuiltin ?? existing?.isBuiltin } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
  await atomicWriteFile(filePath, JSON.stringify(next, null, 2))
  return next
}

/**
 * Delete one writing skill by id from a directory.
 * @param dir - Directory holding the writing skill JSON files.
 * @param skillId - Id of the skill to delete.
 * @returns Whether a file existed at the derived stem.
 */
export async function deleteWritingSkillInDir(dir: string, skillId: string): Promise<boolean> {
  const id = safeId(skillId)
  const filePath = join(dir, `${id}.json`)
  const existed = (await readJsonSafe<TavernWritingSkill>(filePath)) !== null
  await rm(filePath, { force: true })
  return existed
}
