/**
 * Directory-scoped writing skill helpers: sorting, upsert normalization, stem
 * collision rejection, loud corruption reporting, and deletion.
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  deleteWritingSkillInDir,
  listWritingSkillsFromDir,
  upsertWritingSkillInDir,
} from '../src/writing-skills-store.ts'
import type { TavernWritingSkill } from '../src/types.ts'

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** A fresh directory the afterEach hook removes. */
async function freshDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tavern-writing-skills-'))
  tempDirs.push(dir)
  return dir
}

describe('listWritingSkillsFromDir', () => {
  it('lists an empty directory or a missing directory as empty', async () => {
    const dir = await freshDir()
    expect(await listWritingSkillsFromDir(dir)).toEqual([])
    expect(await listWritingSkillsFromDir(join(dir, 'missing'))).toEqual([])
  })

  it('sorts by priority desc, updatedAt desc, then id asc', async () => {
    const dir = await freshDir()
    await writeFile(join(dir, 'b.json'), JSON.stringify({
      id: 'b', name: 'B', sceneType: 'dialogue', description: '', triggers: [],
      instructions: 'i', priority: 10, enabled: true, createdAt: 1, updatedAt: 100,
    } satisfies TavernWritingSkill))
    await writeFile(join(dir, 'a.json'), JSON.stringify({
      id: 'a', name: 'A', sceneType: 'dialogue', description: '', triggers: [],
      instructions: 'i', priority: 10, enabled: true, createdAt: 1, updatedAt: 100,
    } satisfies TavernWritingSkill))
    await writeFile(join(dir, 'c.json'), JSON.stringify({
      id: 'c', name: 'C', sceneType: 'dialogue', description: '', triggers: [],
      instructions: 'i', priority: 10, enabled: true, createdAt: 1, updatedAt: 200,
    } satisfies TavernWritingSkill))
    await writeFile(join(dir, 'd.json'), JSON.stringify({
      id: 'd', name: 'D', sceneType: 'dialogue', description: '', triggers: [],
      instructions: 'i', priority: 50, enabled: true, createdAt: 1, updatedAt: 1,
    } satisfies TavernWritingSkill))
    await writeFile(join(dir, 'notes.txt'), 'not a skill')

    expect((await listWritingSkillsFromDir(dir)).map(skill => skill.id)).toEqual(['d', 'c', 'a', 'b'])
  })

  it('throws loudly on corrupt JSON instead of skipping the file', async () => {
    const dir = await freshDir()
    await upsertWritingSkillInDir(dir, { name: 'Good', instructions: 'keep calm' })
    const corrupt = join(dir, 'broken.json')
    await writeFile(corrupt, '{"id": "broken", ')

    await expect(listWritingSkillsFromDir(dir)).rejects.toThrow(/is not valid JSON/)
    await expect(listWritingSkillsFromDir(dir)).rejects.toThrow(/broken\.json/)
  })
})

describe('upsertWritingSkillInDir', () => {
  it('creates a normalized skill with a safe derived stem', async () => {
    const dir = await freshDir()
    const skill = await upsertWritingSkillInDir(dir, {
      id: '../../escape/../My Skill',
      name: 'My Skill',
      instructions: 'Write in second person.',
      sceneType: 'romance',
      description: 'Tender scenes',
      triggers: ['  confession ', 'confession', '', '  '],
      priority: 7.5,
      enabled: false,
      scenarioId: 'scene-1',
      isBuiltin: false,
    })

    expect(skill.id).toBe('escape---My-Skill')
    expect(skill.sourceId).toBe('../../escape/../My Skill')
    expect(skill.sceneType).toBe('romance')
    expect(skill.triggers).toEqual(['confession'])
    expect(skill.priority).toBe(7.5)
    expect(skill.enabled).toBe(false)
    expect(skill.scenarioId).toBe('scene-1')
    expect(skill.createdAt).toBe(skill.updatedAt)
    expect(await readdir(dir)).toEqual(['escape---My-Skill.json'])
    expect(JSON.parse(await readFile(join(dir, `${skill.id}.json`), 'utf8'))).toEqual(skill)
  })

  it('normalizes invalid sceneType, priority, and triggers on disk data', async () => {
    const dir = await freshDir()
    await writeFile(join(dir, 'legacy.json'), JSON.stringify({
      id: 'legacy', name: 'Legacy', sceneType: 'unknown', description: null,
      triggers: ['  ', 42], instructions: 'old', priority: 'high', enabled: false,
      createdAt: 10, updatedAt: 20,
    }))

    const updated = await upsertWritingSkillInDir(dir, {
      id: 'legacy',
      name: 'Legacy Updated',
      instructions: 'new',
    })
    expect(updated.sceneType).toBe('custom')
    expect(updated.priority).toBe(0)
    expect(updated.enabled).toBe(false)
    expect(updated.triggers).toEqual([])
    expect(updated.description).toBe('')
  })

  it('updates an existing skill while preserving createdAt', async () => {
    const dir = await freshDir()
    const created = await upsertWritingSkillInDir(dir, {
      id: 'dialogue-skill',
      name: 'Dialogue',
      instructions: 'v1',
      sceneType: 'dialogue',
      priority: 3,
    })
    // Backdate both timestamps so an update is observable.
    const backdated: TavernWritingSkill = { ...created, createdAt: 1000, updatedAt: 1000 }
    await writeFile(join(dir, `${created.id}.json`), JSON.stringify(backdated))

    const updated = await upsertWritingSkillInDir(dir, {
      id: 'dialogue-skill',
      name: 'Dialogue v2',
      instructions: 'v2',
      priority: 9,
    })
    expect(updated.id).toBe(created.id)
    expect(updated.createdAt).toBe(1000)
    expect(updated.updatedAt).toBeGreaterThan(1000)
    expect(updated.name).toBe('Dialogue v2')
    expect(updated.instructions).toBe('v2')
    expect(updated.priority).toBe(9)
    expect(updated.sceneType).toBe('dialogue')
    expect(await listWritingSkillsFromDir(dir)).toEqual([updated])
  })

  it('rejects a stem collision with a different sourceId without overwriting', async () => {
    const dir = await freshDir()
    const first = await upsertWritingSkillInDir(dir, {
      id: 'My Skill',
      name: 'First',
      instructions: 'first instructions',
    })

    await expect(upsertWritingSkillInDir(dir, {
      id: 'My/Skill',
      name: 'Second',
      instructions: 'second instructions',
    })).rejects.toThrow(/stem "My-Skill" is already owned by "My Skill"/)

    const listed = await listWritingSkillsFromDir(dir)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.instructions).toBe(first.instructions)
  })
})

describe('deleteWritingSkillInDir', () => {
  it('deletes an existing skill and reports missing ones', async () => {
    const dir = await freshDir()
    const created = await upsertWritingSkillInDir(dir, {
      id: 'to-delete',
      name: 'Delete Me',
      instructions: 'i',
    })

    expect(await deleteWritingSkillInDir(dir, created.id)).toBe(true)
    expect(await listWritingSkillsFromDir(dir)).toEqual([])
    expect(await deleteWritingSkillInDir(dir, created.id)).toBe(false)
    expect(await deleteWritingSkillInDir(dir, '../to-delete')).toBe(false)
  })
})
