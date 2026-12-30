/** 跨资产库的磁盘读写与备份恢复回归测试。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { exportLibraryBackup, importLibraryBackup } from '../../domain-engine/src/scenario-bundle.ts'
import { importCardBufferInDir } from '../src/cards-store.ts'
import { TavernAssetStore } from '../src/library-store.ts'
import { withFileLock } from '../src/store-io.ts'

async function openStore(): Promise<TavernAssetStore> {
  const dir = await mkdtemp(join(tmpdir(), 'tavern-audit-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const store = new TavernAssetStore(dir)
  await store.ensureReady()
  return store
}

describe('资产库跨存储回归', () => {
  it.each([
    ['名称为空', '', ''],
    ['文件名冲突', 'night/sky', 'night sky'],
  ])('%s时，并发创建的五类全局资产均能以不同标识重新读出', async (_scenario, firstName, secondName) => {
    const store = await openStore()
    const save = (name: string) => Promise.all([
      store.upsertPreset({ name }),
      store.upsertWorldBook({ name }),
      store.upsertRegexRule({ scriptName: name, findRegex: '词条' }),
      store.upsertTheme({ name }),
      store.upsertQuickReply({ label: name, message: '继续' }),
    ])
    const [first, second] = await Promise.all([save(firstName), save(secondName)])
    const backup = await exportLibraryBackup(new TavernAssetStore(store.rootDir))
    const groups = [backup.presets, backup.worldBooks, backup.regexRules, backup.themes, backup.quickReplies]
    for (const [i, assets] of groups.entries()) {
      expect(first[i]?.id).not.toBe(second[i]?.id)
      expect(assets).toEqual(expect.arrayContaining([first[i], second[i]]))
    }
  })

  it('Windows 路径大小写不同的读取会等待同一张卡写入完成', async () => {
    const store = await openStore()
    const { rootDir } = store
    const dirs = { rootDir, cards: join(rootDir, 'cards'), avatars: join(rootDir, 'avatars') }
    const locks = new Map<string, Promise<unknown>>()
    const bytes = Buffer.from(JSON.stringify({ name: '夜航' }))
    const write = importCardBufferInDir(dirs, locks, store.invalidateCache.bind(store), bytes, 'hero.json', 'hero')
    // 只改变锁路径的大小写，使区分大小写的文件系统也能检验同一份写入。
    const read = withFileLock(locks, join(rootDir, 'CARDS', 'Hero.JSON'), () => store.getCard('hero'))
    const [saved, observed] = await Promise.all([write, read])
    expect(observed).toEqual(saved)
    expect(locks.size).toBe(0)
  })

  it('长卡名的不同版本各自保留不超过 96 字符的标识和独立原版', async () => {
    const store = await openStore()
    const name = 'night'.repeat(25)
    const save = (greeting: string) => store.importCardBuffer(Buffer.from(JSON.stringify({ name, first_mes: greeting })))
    const [first, second] = await Promise.all([save('出发'), save('归来')])
    expect(first.cardId).not.toBe(second.cardId)
    for (const card of [first, second]) expect(card.cardId.length).toBeLessThanOrEqual(96)
    expect(await store.updateCard(first.cardId, { name: '改名' })).toMatchObject({ name: '改名' })
    const reopened = new TavernAssetStore(store.rootDir)
    expect(await reopened.restoreCardOriginal(first.cardId)).toMatchObject({ name, greetings: ['出发'] })
    expect(await reopened.getCard(second.cardId)).toEqual(second)
  })

  it('用规范标识再次编辑快捷回复后保留外部来源并拒绝其他来源覆盖', async () => {
    const store = await openStore()
    const original = await store.upsertQuickReply({ id: 'pack/yes', label: '同意', message: '好' })
    expect(original.id).toBe('pack-yes')
    const reopened = new TavernAssetStore(store.rootDir)
    await reopened.upsertQuickReply({ id: original.id, label: '同意', message: '可以' })
    await expect(reopened.upsertQuickReply({ id: 'pack yes', label: '冲突', message: '覆盖' })).rejects.toThrow(/already owned/)
    const replies = await new TavernAssetStore(store.rootDir).listQuickReplies()
    expect(replies).toMatchObject([{ id: original.id, message: '可以', sourceId: 'pack/yes' }])
  })

  it('跨库恢复后草稿和确认稿分别保留，新会话只冻结确认稿', async () => {
    const source = await openStore()
    await source.updateUserProfile({ draftText: '已确认的偏好', confirm: true, defaultEnabledNewGames: true })
    await source.updateUserProfile({ draftText: '仍在修改的偏好' })
    const backup: unknown = JSON.parse(JSON.stringify(await exportLibraryBackup(source)))
    const target = await openStore()
    await target.updateUserProfile({ draftText: '旧偏好', confirm: true })
    await importLibraryBackup(target, backup)
    const reopened = new TavernAssetStore(target.rootDir)
    expect(await reopened.getUserProfile()).toMatchObject({ draftText: '仍在修改的偏好', confirmedText: '已确认的偏好' })
    expect(await reopened.freezeUserProfileForSession('next')).toMatchObject({ enabled: true, frozenText: '已确认的偏好' })
  })
})
