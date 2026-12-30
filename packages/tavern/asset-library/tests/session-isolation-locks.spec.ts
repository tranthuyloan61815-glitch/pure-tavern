/**
 * Regression tests for P0-1 (collision-free hashed session asset paths with
 * legacy owner checks) and P1-4 (cross-instance per-path RMW locking).
 */
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { TavernAssetStore } from '../src/library-store.ts'
import { getSharedFileLocks, sanitizeIdStem } from '../src/store-io.ts'

async function openStore(): Promise<TavernAssetStore> {
  const dir = await mkdtemp(join(tmpdir(), 'tavern-session-iso-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const store = new TavernAssetStore(dir)
  await store.ensureReady()
  return store
}

function sha256File(sessionId: string): string {
  return `${createHash('sha256').update(sessionId).digest('hex')}.json`
}

const PREFIX_96 = 's'.repeat(96)
const LONG_SESSION_1 = `${PREFIX_96}1`
const LONG_SESSION_2 = `${PREFIX_96}2`

describe('P0-1: collision-free session asset storage', () => {
  it('isolates two sessionIds sharing the first 96 chars across all 5 asset types', async () => {
    const store = await openStore()
    await store.updateUserProfile({ draftText: '偏好一', confirm: true, defaultEnabledNewGames: true })
    const frozen1 = await store.freezeUserProfileForSession(LONG_SESSION_1)

    await store.updateUserProfile({ draftText: '偏好二', confirm: true, defaultEnabledNewGames: true })
    const frozen2 = await store.freezeUserProfileForSession(LONG_SESSION_2)

    await store.updateSessionConfig(LONG_SESSION_1, {
      authorsNote: { content: 'note-1', enabled: true },
      autoRecallRelevantFloors: false,
    })
    await store.updateSessionConfig(LONG_SESSION_2, {
      authorsNote: { content: 'note-2', enabled: false },
      autoRecallRelevantFloors: true,
      autoRecallTopK: 5,
    })

    const mem1 = await store.upsertMemory(LONG_SESSION_1, {
      kind: 'note',
      title: 'mem-1',
      content: 'first session memory',
      pinned: true,
    })
    const mem2 = await store.upsertMemory(LONG_SESSION_2, {
      kind: 'pinned',
      title: 'mem-2',
      content: 'second session memory',
      pinned: true,
    })

    const cast1 = await store.upsertCastMember(LONG_SESSION_1, {
      id: 'npc-a',
      name: '甲',
      aliases: [],
      roleSummary: 'role-1',
      motivation: 'mot-1',
      personality: 'per-1',
      appearance: 'app-1',
      outfit: 'out-1',
      speechStyle: 'style-1',
      relationships: 'rel-1',
    })
    const cast2 = await store.upsertCastMember(LONG_SESSION_2, {
      id: 'npc-a',
      name: '乙',
      aliases: [],
      roleSummary: 'role-2',
      motivation: 'mot-2',
      personality: 'per-2',
      appearance: 'app-2',
      outfit: 'out-2',
      speechStyle: 'style-2',
      relationships: 'rel-2',
    })

    const bm1 = await store.upsertBookmark(LONG_SESSION_1, {
      name: 'bm-1',
      note: 'first bookmark',
      floorNo: 1,
      targetSeq: 10,
    })
    const bm2 = await store.upsertBookmark(LONG_SESSION_2, {
      name: 'bm-2',
      note: 'second bookmark',
      floorNo: 2,
      targetSeq: 20,
    })

    // Reopen to confirm persistence reads from distinct hashed files.
    const reopened = new TavernAssetStore(store.rootDir)
    expect(await reopened.getSessionConfig(LONG_SESSION_1)).toMatchObject({
      sessionId: LONG_SESSION_1,
      authorsNote: { content: 'note-1', enabled: true },
      autoRecallRelevantFloors: false,
    })
    expect(await reopened.getSessionConfig(LONG_SESSION_2)).toMatchObject({
      sessionId: LONG_SESSION_2,
      authorsNote: { content: 'note-2', enabled: false },
      autoRecallRelevantFloors: true,
      autoRecallTopK: 5,
    })

    expect(await reopened.listMemories(LONG_SESSION_1)).toEqual([mem1])
    expect(await reopened.listMemories(LONG_SESSION_2)).toEqual([mem2])

    expect(await reopened.listCast(LONG_SESSION_1)).toEqual([cast1])
    expect(await reopened.listCast(LONG_SESSION_2)).toEqual([cast2])

    expect(await reopened.getSessionUserProfile(LONG_SESSION_1)).toEqual(frozen1)
    expect(await reopened.getSessionUserProfile(LONG_SESSION_2)).toEqual(frozen2)

    expect(await reopened.listBookmarks(LONG_SESSION_1)).toEqual([bm1])
    expect(await reopened.listBookmarks(LONG_SESSION_2)).toEqual([bm2])

    // Deleting from session 1 leaves session 2 untouched.
    expect(await reopened.deleteMemory(LONG_SESSION_1, mem1.id)).toBe(true)
    expect(await reopened.deleteCastMember(LONG_SESSION_1, cast1.id)).toBe(true)
    expect(await reopened.deleteBookmark(LONG_SESSION_1, bm1.id)).toBe(true)
    expect(await reopened.listMemories(LONG_SESSION_2)).toEqual([mem2])
    expect(await reopened.listCast(LONG_SESSION_2)).toEqual([cast2])
    expect(await reopened.listBookmarks(LONG_SESSION_2)).toEqual([bm2])

    const expectedFiles = [sha256File(LONG_SESSION_1), sha256File(LONG_SESSION_2)].sort()
    for (const subdir of ['session-configs', 'memories', 'cast', 'session-profiles', 'bookmarks']) {
      expect((await readdir(join(store.rootDir, subdir))).sort()).toEqual(expectedFiles)
    }
  })

  it('round-trips pure-special-char sessionIds deterministically without random filenames', async () => {
    const store = await openStore()
    const specialA = '///:::???'
    const specialB = '***&&&==='
    expect(sanitizeIdStem(specialA)).toBe('')
    expect(sanitizeIdStem(specialB)).toBe('')

    await store.updateUserProfile({ draftText: '特殊会话偏好', confirm: true, defaultEnabledNewGames: true })
    await store.freezeUserProfileForSession(specialA)
    await store.updateSessionConfig(specialA, { authorsNote: { content: 'special-a', enabled: true } })
    await store.upsertMemory(specialA, {
      kind: 'note',
      title: 'mem-a',
      content: 'special memory a',
      pinned: false,
    })
    await store.upsertCastMember(specialA, {
      name: '特殊甲',
      aliases: [],
      roleSummary: 'r-a',
      motivation: '',
      personality: '',
      appearance: '',
      outfit: '',
      speechStyle: 's-a',
      relationships: '',
    })
    await store.upsertBookmark(specialA, {
      name: 'bm-a',
      note: 'note-a',
      floorNo: 3,
      targetSeq: 30,
    })
    await store.updateSessionConfig(specialB, { authorsNote: { content: 'special-b', enabled: false } })

    const reopened = new TavernAssetStore(store.rootDir)
    expect(await reopened.getSessionConfig(specialA)).toMatchObject({
      sessionId: specialA,
      authorsNote: { content: 'special-a', enabled: true },
    })
    expect(await reopened.getSessionConfig(specialB)).toMatchObject({
      sessionId: specialB,
      authorsNote: { content: 'special-b', enabled: false },
    })
    expect(await reopened.getSessionUserProfile(specialA)).toMatchObject({
      sessionId: specialA,
      frozenText: '特殊会话偏好',
    })
    expect(await reopened.listMemories(specialA)).toHaveLength(1)
    expect(await reopened.listCast(specialA)).toHaveLength(1)
    expect(await reopened.listBookmarks(specialA)).toHaveLength(1)
    expect(await reopened.listMemories(specialB)).toEqual([])
    expect(await reopened.getSessionUserProfile(specialB)).toBeNull()

    expect((await readdir(join(store.rootDir, 'session-configs'))).sort())
      .toEqual([sha256File(specialA), sha256File(specialB)].sort())
  })

  it('supports legacy fallback only when sessionId matches verbatim and never overwrites mismatched legacy files', async () => {
    const store = await openStore()
    const legacyStem = `${PREFIX_96}.json`

    const legacyConfig = {
      sessionId: LONG_SESSION_1,
      authorsNote: {
        content: 'legacy-note',
        enabled: true,
        depth: 4,
        role: 'system',
        interval: 1,
        position: 'in_chat',
        updatedAt: 1,
      },
      updatedAt: 1,
    }
    const legacyProfile = {
      sessionId: LONG_SESSION_1,
      frozenVersion: 1,
      frozenText: 'legacy-profile',
      enabled: true,
      frozenAt: 1,
    }
    const legacyMemories = [{
      id: 'm-legacy',
      sessionId: LONG_SESSION_1,
      kind: 'note',
      title: 'legacy-mem',
      content: 'legacy content',
      pinned: true,
      createdAt: 1,
      updatedAt: 1,
    }]
    const legacyCast = [{
      id: 'c-legacy',
      sessionId: LONG_SESSION_1,
      name: '旧角色',
      aliases: [],
      roleSummary: 'legacy role',
      motivation: '',
      personality: '',
      appearance: '',
      outfit: '',
      speechStyle: 'legacy style',
      relationships: '',
      updatedAt: 1,
    }]
    const legacyBookmarks = [{
      id: 'b-legacy',
      sessionId: LONG_SESSION_1,
      name: 'legacy-bm',
      note: 'legacy note',
      floorNo: 1,
      targetSeq: 5,
      createdAt: 1,
      updatedAt: 1,
    }]

    const legacyFixtures = [
      ['session-configs', legacyConfig],
      ['session-profiles', legacyProfile],
      ['memories', legacyMemories],
      ['cast', legacyCast],
      ['bookmarks', legacyBookmarks],
    ] as const
    const snapshots = new Map<string, string>()
    for (const [subdir, payload] of legacyFixtures) {
      const path = join(store.rootDir, subdir, legacyStem)
      const json = JSON.stringify(payload, null, 2)
      snapshots.set(subdir, json)
      await writeFile(path, json)
    }

    // Owner session reads legacy files verbatim.
    expect(await store.getSessionConfig(LONG_SESSION_1)).toEqual(legacyConfig)
    expect(await store.getSessionUserProfile(LONG_SESSION_1)).toEqual(legacyProfile)
    expect(await store.listMemories(LONG_SESSION_1)).toEqual(legacyMemories)
    expect(await store.listCast(LONG_SESSION_1)).toEqual(legacyCast)
    expect(await store.listBookmarks(LONG_SESSION_1)).toEqual(legacyBookmarks)

    // Mismatched prefix-colliding session rejects legacy files on read...
    expect(await store.getSessionConfig(LONG_SESSION_2)).toBeNull()
    expect(await store.getSessionUserProfile(LONG_SESSION_2)).toBeNull()
    expect(await store.listMemories(LONG_SESSION_2)).toEqual([])
    expect(await store.listCast(LONG_SESSION_2)).toEqual([])
    expect(await store.listBookmarks(LONG_SESSION_2)).toEqual([])

    // ...and writes only to its own hashed path, never overwriting legacy files.
    await store.updateSessionConfig(LONG_SESSION_2, { authorsNote: { content: 'new-note', enabled: true } })
    await store.freezeUserProfileForSession(LONG_SESSION_2, true)
    await store.upsertMemory(LONG_SESSION_2, {
      kind: 'note',
      title: 'new-mem',
      content: 'new content',
      pinned: false,
    })
    await store.upsertCastMember(LONG_SESSION_2, {
      name: '新角色',
      aliases: [],
      roleSummary: 'new role',
      motivation: '',
      personality: '',
      appearance: '',
      outfit: '',
      speechStyle: 'new style',
      relationships: '',
    })
    await store.upsertBookmark(LONG_SESSION_2, {
      name: 'new-bm',
      note: 'new note',
      floorNo: 2,
      targetSeq: 12,
    })

    for (const [subdir] of legacyFixtures) {
      expect(await readFile(join(store.rootDir, subdir, legacyStem), 'utf8')).toBe(snapshots.get(subdir))
    }

    // Deleting from owner migrates state to hashed file so deleted item never resurrects.
    expect(await store.deleteMemory(LONG_SESSION_1, 'm-legacy')).toBe(true)
    expect(await store.listMemories(LONG_SESSION_1)).toEqual([])
    expect(await readFile(join(store.rootDir, 'memories', legacyStem), 'utf8')).toBe(snapshots.get('memories'))

    // Mixed-owner legacy array is rejected completely.
    const mixedPath = join(store.rootDir, 'memories', 'mixed-session.json')
    await writeFile(mixedPath, JSON.stringify([
      { ...legacyMemories[0], sessionId: 'mixed-session' },
      { ...legacyMemories[0], id: 'm-foreign', sessionId: 'other-session' },
    ]))
    expect(await store.listMemories('mixed-session')).toEqual([])
  })

  it('throws loudly when a hashed session file contains a mismatched sessionId', async () => {
    const store = await openStore()
    const badConfigPath = join(store.rootDir, 'session-configs', sha256File('owner-a'))
    await writeFile(badConfigPath, JSON.stringify({ sessionId: 'owner-b', updatedAt: 1 }))
    await expect(store.getSessionConfig('owner-a')).rejects.toThrow(/does not belong to session/)

    const badMemPath = join(store.rootDir, 'memories', sha256File('owner-a'))
    await writeFile(badMemPath, JSON.stringify([{
      id: 'm1',
      sessionId: 'owner-b',
      kind: 'note',
      title: 'wrong',
      content: 'wrong',
      pinned: false,
      createdAt: 1,
      updatedAt: 1,
    }]))
    await expect(store.listMemories('owner-a')).rejects.toThrow(/does not belong to session/)
  })
})

describe('P1-4: cross-instance read-modify-write lock coordination', () => {
  it('preserves concurrent authorsNote and autoRecall PATCHes from two store instances on the same directory', async () => {
    const storeA = await openStore()
    const altDir = process.platform === 'win32'
      ? `${storeA.rootDir.toUpperCase()}\\.`
      : `${storeA.rootDir}/.`
    const storeB = new TavernAssetStore(altDir)
    await storeB.ensureReady()

    const sessionId = 'concurrent-session'
    await Promise.all([
      storeA.updateSessionConfig(sessionId, {
        authorsNote: { content: '保持悬念', enabled: true, depth: 3 },
      }),
      storeB.updateSessionConfig(sessionId, {
        autoRecallRelevantFloors: true,
        autoRecallTopK: 4,
      }),
    ])

    const config = await new TavernAssetStore(storeA.rootDir).getSessionConfig(sessionId)
    expect(config).toMatchObject({
      sessionId,
      authorsNote: { content: '保持悬念', enabled: true, depth: 3 },
      autoRecallRelevantFloors: true,
      autoRecallTopK: 4,
    })

    // Repeated concurrent memory writes across both instances keep every entry.
    await Promise.all(Array.from({ length: 16 }, (_, idx) => {
      const target = idx % 2 === 0 ? storeA : storeB
      return target.upsertMemory(sessionId, {
        kind: 'note',
        title: `entry-${String(idx)}`,
        content: `content-${String(idx)}`,
        pinned: false,
      })
    }))
    expect(await storeA.listMemories(sessionId)).toHaveLength(16)

    // No leftover temp or lock files, and in-process lock map is fully drained.
    for (const subdir of ['session-configs', 'memories']) {
      const files = await readdir(join(storeA.rootDir, subdir))
      expect(files).toEqual([sha256File(sessionId)])
    }
    expect(getSharedFileLocks().size).toBe(0)
  })

  it('serializes concurrent freezeUserProfileForSession writes across two store instances', async () => {
    const storeA = await openStore()
    const altDir = process.platform === 'win32'
      ? `${storeA.rootDir.toUpperCase()}\\.`
      : `${storeA.rootDir}/.`
    const storeB = new TavernAssetStore(altDir)
    await storeB.ensureReady()
    await storeA.updateUserProfile({ draftText: '并发冻结偏好', confirm: true, defaultEnabledNewGames: true })

    const sessionId = 'concurrent-freeze-session'
    const results = await Promise.all(Array.from({ length: 12 }, (_, idx) => {
      const target = idx % 2 === 0 ? storeA : storeB
      return target.freezeUserProfileForSession(sessionId, idx % 3 !== 0)
    }))
    expect(results).toHaveLength(12)

    const persisted = await storeA.getSessionUserProfile(sessionId)
    expect(persisted).not.toBeNull()
    expect(persisted?.sessionId).toBe(sessionId)
    expect(persisted?.frozenVersion).toBe(1)
    expect(await readdir(join(storeA.rootDir, 'session-profiles'))).toEqual([sha256File(sessionId)])
    expect(getSharedFileLocks().size).toBe(0)
  })
})
