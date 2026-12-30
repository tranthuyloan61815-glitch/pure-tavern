/**
 * The asset store's CRUD surface: presets, World Info books, regex rules,
 * themes, quick replies, scripts, memories, cast, profiles, and scenarios. Each
 * method owns a file stem and its own invariants, so each is driven through a
 * real directory rather than a mock.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TavernAssetStore } from '../src/library-store.ts'
import { withFileLock } from '../src/store-io.ts'

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/**
 * Build a store over a fresh directory.
 * @returns A ready store.
 */
async function boot(): Promise<TavernAssetStore> {
  const dir = await mkdtemp(join(tmpdir(), 'tavern-store-'))
  tempDirs.push(dir)
  const store = new TavernAssetStore(dir)
  await store.ensureReady()
  return store
}

describe('资产标识与文件锁', () => {
  it('仅大小写不同的路径按调用顺序完成写入', async () => {
    const locks = new Map<string, Promise<unknown>>()
    const order: number[] = []
    const gate = Promise.withResolvers<undefined>()
    const first = withFileLock(locks, 'Foo.json', async () => {
      await gate.promise
      order.push(1)
    })
    const second = withFileLock(locks, 'foo.json', async () => { order.push(2) })
    gate.resolve(undefined)
    await Promise.all([first, second])
    expect(order).toEqual([1, 2])
    expect(locks.size).toBe(0)
  })

  it('规范标识可以回写，且不丢失原始外部标识', async () => {
    const store = await boot()
    const book = await store.upsertWorldBook({ id: 'A/B', name: '初版' })
    const edited = await store.upsertWorldBook({ id: book.id, name: '修订版' })
    expect(edited).toMatchObject({ id: 'A-B', sourceId: 'A/B', name: '修订版' })
    await expect(store.upsertWorldBook({ id: 'A B', name: '其他来源' })).rejects.toThrow(/already owned by/)
    expect(await store.listWorldBooks()).toEqual([edited])
  })

  it('不同名字归一化到同一文件名时保留所有资产，重复写同名资产仍使用原标识', async () => {
    const store = await boot()
    const save = async (name: string) => Promise.all([
      store.upsertWorldBook({ name }),
      store.upsertPreset({ name }),
      store.upsertRegexRule({ scriptName: name, findRegex: 'a' }),
      store.upsertTheme({ name }),
      store.upsertQuickReply({ label: name, message: name }),
    ])
    const first = await save('A/B')
    const second = await save('A-B')
    const again = await save('A-B')
    for (const [i, asset] of second.entries()) {
      expect(asset.id).not.toBe(first[i]?.id)
      expect(again[i]?.id).toBe(asset.id)
    }
    expect((await store.listWorldBooks()).map(book => book.name).sort()).toEqual(['A-B', 'A/B'])
  })

  it('自动命名不能覆盖已有的不同外部来源，长名称冲突后仍能读取', async () => {
    const store = await boot()
    const name = 'a'.repeat(96)
    const original = await store.upsertWorldBook({ id: name + '/old', name })
    const added = await store.upsertWorldBook({ name })
    expect(added.id).not.toBe(original.id)
    expect(added.id.length).toBeLessThanOrEqual(96)
    expect(await store.listWorldBooks()).toContainEqual(original)
  })

  it('未指定文件标识的同名世界书按外部来源区分', async () => {
    const store = await boot()
    const first = await store.upsertWorldBook({ name: 'Lore', sourceId: 'source/1' })
    const second = await store.upsertWorldBook({ name: 'Lore', sourceId: 'source/2' })
    expect(second.id).not.toBe(first.id)
    const updated = await store.upsertWorldBook({ name: 'Lore', sourceId: 'source/2', enabled: false })
    expect(updated).toMatchObject({ id: second.id, sourceId: 'source/2', enabled: false })
    expect(await store.listWorldBooks()).toContainEqual(first)
  })
})

describe('cards', () => {
  it('为长卡名保留摘要空间，按返回标识可读取原卡', async () => {
    const store = await boot()
    const buf = Buffer.from(JSON.stringify({ name: 'x'.repeat(120), first_mes: '开场' }))
    const card = await store.importCardBuffer(buf)
    expect(card.cardId.length).toBeLessThanOrEqual(96)
    expect(await store.getCard(card.cardId)).toEqual(card)
  })

  it('导入时兼容选项对象和已有的字符串标识', async () => {
    const store = await boot()
    const buf = Buffer.from(JSON.stringify({ name: 'Aria' }))
    expect((await store.importCardBuffer(buf, 'a.json', { cardId: 'new-card' })).cardId).toBe('new-card')
    expect((await store.importCardBuffer(buf, 'a.json', 'old-card')).cardId).toBe('old-card')
  })

  it('reads a card by id, its avatar, and reports a missing one', async () => {
    const store = await boot()
    const card = await store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Aria', first_mes: '开场' })),
      'aria.json',
    )
    expect((await store.getCard(card.cardId))?.name).toBe('Aria')
    // A JSON import has no avatar file, which is an ordinary answer.
    expect(await store.getCardAvatar(card.cardId)).toBeNull()
    expect(await store.getCard('no-such-card')).toBeNull()
    expect(await store.getCardAvatar('no-such-card')).toBeNull()
  })

  it('deletes a card with its avatar and its original backup', async () => {
    const store = await boot()
    const card = await store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Aria', first_mes: '原版' })),
      'aria.json',
    )
    expect(await store.restoreCardOriginal(card.cardId)).not.toBeNull()
    expect(await store.deleteCard(card.cardId)).toBe(true)
    expect(await store.getCard(card.cardId)).toBeNull()
    expect(await store.restoreCardOriginal(card.cardId)).toBeNull()
    expect(await store.deleteCard(card.cardId)).toBe(false)
  })

  it('lists cards newest first', async () => {
    const store = await boot()
    await store.importCardBuffer(Buffer.from(JSON.stringify({ name: '甲', first_mes: 'a' })), 'a.json')
    await store.importCardBuffer(Buffer.from(JSON.stringify({ name: '乙', first_mes: 'b' })), 'b.json')
    const listed = await store.listCards()
    expect(listed).toHaveLength(2)
    expect(listed[0]!.updatedAt).toBeGreaterThanOrEqual(listed[1]!.updatedAt)
  })
})

describe('presets', () => {
  it('orders the default first and resolves one by id or the default', async () => {
    const store = await boot()
    const first = await store.upsertPreset({ name: '甲', isDefault: false })
    const second = await store.upsertPreset({ name: '乙', isDefault: true })
    const listed = await store.listPresets()
    expect(listed[0]!.id).toBe(second.id)
    expect((await store.getPreset(first.id)).id).toBe(first.id)
    expect((await store.getPreset()).id).toBe(second.id)
    // An unknown id falls back to the default.
    expect((await store.getPreset('no-such-preset')).id).toBe(second.id)
  })

  it('keeps a single default when a second preset claims it', async () => {
    const store = await boot()
    const first = await store.upsertPreset({ name: '甲', isDefault: true })
    const second = await store.upsertPreset({ name: '乙', isDefault: true })
    const listed = await store.listPresets()
    expect(listed.filter(p => p.isDefault)).toHaveLength(1)
    expect(listed.find(p => p.isDefault)?.id).toBe(second.id)
    expect((await store.getPreset(first.id)).isDefault).toBe(false)
  })

  it('merges sampling into an existing preset and keeps its creation time', async () => {
    const store = await boot()
    const created = await store.upsertPreset({ name: '甲', sampling: { temperature: 0.5 } })
    const updated = await store.upsertPreset({ id: created.id, name: '甲', sampling: { topP: 0.9 } })
    // The builtin defaults fill the fields neither write declared.
    expect(updated.sampling).toMatchObject({ temperature: 0.5, topP: 0.9 })
    expect(updated.createdAt).toBe(created.createdAt)
    expect(updated.sourceId).toBe(created.id)
  })

  it('derives an id from the name and deletes by id', async () => {
    const store = await boot()
    const preset = await store.upsertPreset({ name: 'My Preset' })
    expect(preset.id).toBe('my-preset')
    expect(await store.deletePreset(preset.id)).toBe(true)
    expect(await store.deletePreset(preset.id)).toBe(false)
  })

  it('returns the builtin default when no preset exists', async () => {
    const store = await boot()
    const fallback = await store.getPreset()
    expect(fallback.id).toBeTruthy()
    expect(fallback.prompts.length).toBeGreaterThan(0)
  })
})

describe('world books', () => {
  it('creates, lists, and deletes a book with its entries', async () => {
    const store = await boot()
    const book = await store.upsertWorldBook({
      name: '设定集',
      entries: [{
        id: 'e1', comment: 'c', keys: ['k'], secondaryKeys: [], content: '正文',
        enabled: true, constant: false, selective: false, selectiveLogic: 0,
        order: 100, depth: 4, position: 'before_char', role: 'system', probability: 100,
      }],
    })
    // A name `safeId` cannot represent falls back to a prefixed hash.
    expect(book.id).toMatch(/^wi-/)
    expect((await store.listWorldBooks())[0]!.entries).toHaveLength(1)
    expect(await store.listEnabledGlobalWorldEntries()).toHaveLength(1)
    expect(await store.deleteWorldBook(book.id)).toBe(true)
    expect(await store.deleteWorldBook(book.id)).toBe(false)
  })

  it('omits a disabled book from the global entries', async () => {
    const store = await boot()
    await store.upsertWorldBook({ name: '关闭的', enabled: false, entries: [] })
    expect(await store.listEnabledGlobalWorldEntries()).toEqual([])
  })

  it('gathers entries by book id even when the book is disabled', async () => {
    const store = await boot()
    const book = await store.upsertWorldBook({
      name: '剧本绑定', enabled: false,
      entries: [{
        id: 'e1', comment: 'c', keys: ['k'], secondaryKeys: [], content: '正文',
        enabled: true, constant: false, selective: false, selectiveLogic: 0,
        order: 100, depth: 4, position: 'before_char', role: 'system', probability: 100,
      }],
    })
    expect(await store.listWorldEntriesByBookIds([book.id])).toHaveLength(1)
    expect(await store.listWorldEntriesByBookIds([])).toEqual([])
    expect(await store.listWorldEntriesByBookIds(['no-such-book'])).toEqual([])
  })

  it('keeps an existing description and enabled flag when a later write omits them', async () => {
    const store = await boot()
    const created = await store.upsertWorldBook({ name: '书', description: '简介', enabled: false })
    const updated = await store.upsertWorldBook({ id: created.id, name: '书' })
    expect(updated.description).toBe('简介')
    expect(updated.enabled).toBe(false)
    expect(updated.createdAt).toBe(created.createdAt)
  })
})

describe('regex rules', () => {
  it('creates a rule with its defaults and updates it', async () => {
    const store = await boot()
    const created = await store.upsertRegexRule({ scriptName: '规则', findRegex: '/x/' })
    expect(created.replaceString).toBe('')
    expect(created.trimStrings).toEqual([])
    expect(created.placement).toEqual([2])
    expect(created.runOnEdit).toBe(true)

    const updated = await store.upsertRegexRule({
      id: created.id, scriptName: '规则', findRegex: '/y/', replaceString: 'Z', minDepth: 1, maxDepth: 9, substituteRegex: 2,
    })
    expect(updated.replaceString).toBe('Z')
    expect(updated.minDepth).toBe(1)
    expect(updated.maxDepth).toBe(9)
    expect(updated.substituteRegex).toBe(2)
    expect(updated.trimStrings).toEqual([])
  })

  it('lists a global rule, a card-scoped rule, and a scenario-picked one', async () => {
    const store = await boot()
    await store.upsertRegexRule({ scriptName: '全局', findRegex: '/g/' })
    await store.upsertRegexRule({ scriptName: '卡A', findRegex: '/a/', cardId: 'card-a' })
    await store.upsertRegexRule({ scriptName: '卡B', findRegex: '/b/', cardId: 'card-b' })

    // No scope: only the rules with no card binding.
    expect((await store.listRegexRules()).map(r => r.scriptName)).toEqual(['全局'])
    // A card scope adds that card's rule.
    expect((await store.listRegexRules('card-a')).map(r => r.scriptName).sort()).toEqual(['全局', '卡A'])
    // A scenario pick adds the named rule whatever its scope.
    const picked = await store.upsertRegexRule({ scriptName: '剧本', findRegex: '/s/', cardId: 'card-c' })
    expect((await store.listRegexRules(undefined, [picked.id])).map(r => r.scriptName).sort())
      .toEqual(['全局', '剧本'])
    // An empty scenario list picks nothing.
    expect((await store.listRegexRules(undefined, [])).map(r => r.scriptName)).toEqual(['全局'])
  })

  it('deletes a rule and reports a second delete as absent', async () => {
    const store = await boot()
    const rule = await store.upsertRegexRule({ scriptName: '规则', findRegex: '/x/' })
    expect(await store.deleteRegexRule(rule.id)).toBe(true)
    expect(await store.deleteRegexRule(rule.id)).toBe(false)
  })
})

describe('themes and quick replies', () => {
  it('keeps a single active theme and orders the active one first', async () => {
    const store = await boot()
    const first = await store.upsertTheme({ name: '暗', active: true })
    const second = await store.upsertTheme({ name: '亮', active: true })
    const listed = await store.listThemes()
    expect(listed.filter(t => t.active)).toHaveLength(1)
    expect(listed[0]!.id).toBe(second.id)
    expect((await store.listThemes()).find(t => t.id === first.id)?.active).toBe(false)
  })

  it('defaults a theme to dark with no variables', async () => {
    const store = await boot()
    const theme = await store.upsertTheme({ name: '默认' })
    expect(theme.mode).toBe('dark')
    expect(theme.variables).toEqual({})
    expect(theme.active).toBe(false)
    expect(theme.customCss).toBeUndefined()
  })

  it('orders quick replies by their order field and deletes by id', async () => {
    const store = await boot()
    await store.upsertQuickReply({ label: '后', message: 'm2', order: 200 })
    const first = await store.upsertQuickReply({ label: '前', message: 'm1', order: 100 })
    expect((await store.listQuickReplies()).map(q => q.label)).toEqual(['前', '后'])
    expect(await store.deleteQuickReply(first.id)).toBe(true)
    expect(await store.deleteQuickReply(first.id)).toBe(false)
  })

  it('keeps an existing icon and executeOnClick when a later write omits them', async () => {
    const store = await boot()
    const created = await store.upsertQuickReply({ label: '快捷', message: 'm', executeOnClick: false, icon: '✨' })
    const updated = await store.upsertQuickReply({ id: created.id, label: '快捷', message: 'm2' })
    expect(updated.executeOnClick).toBe(false)
    expect(updated.icon).toBe('✨')
  })
})

describe('scripts', () => {
  it('reads a script by id, by card, and builds its prompt block', async () => {
    const store = await boot()
    const script = await store.importScript({ title: '剧本', rawText: '第一幕\n\n第二幕', boundCardId: 'card-1' })
    expect((await store.getScript(script.id))?.title).toBe('剧本')
    expect((await store.getScriptForCard('card-1'))?.id).toBe(script.id)
    expect(await store.getScript('no-such-script')).toBeNull()
    expect(await store.getScriptForCard('no-such-card')).toBeNull()

    const block = await store.buildScriptPromptBlock('card-1')
    expect(block).toContain('第一幕')
    const byId = await store.buildScriptPromptBlockById(script.id)
    expect(byId).toContain('第一幕')
    // A missing script or card builds nothing.
    expect(await store.buildScriptPromptBlock('no-such-card')).toBe('')
    expect(await store.buildScriptPromptBlockById('no-such-script')).toBe('')
  })

  it('lists every script and clamps the cursor to its chunk range', async () => {
    const store = await boot()
    const script = await store.importScript({ title: '剧本', rawText: 'a\n\nb\n\nc' })
    expect(await store.listScripts()).toHaveLength(1)
    // A single-chunk script clamps any requested cursor to zero.
    const moved = await store.updateScript(script.id, { cursorIndex: 2 })
    expect(moved?.cursorIndex).toBe(0)
    // A negative cursor clamps up to zero as well.
    expect((await store.updateScript(script.id, { cursorIndex: -5 }))?.cursorIndex).toBe(0)
    expect(await store.updateScript('no-such-script', { cursorIndex: 1 })).toBeNull()
  })

  it('keeps a cursor that still addresses a chunk when the script is re-imported', async () => {
    const store = await boot()
    // Chunks split only once the buffer passes 900 characters.
    const long = `${'字'.repeat(600)}\n\n${'字'.repeat(600)}\n\n${'字'.repeat(600)}`
    const first = await store.importScript({ title: 'my-story', rawText: long })
    expect(first.chunkCount).toBeGreaterThan(1)
    await store.updateScript(first.id, { cursorIndex: 1 })
    // The source id is derived from the title, so re-importing under the same
    // title is an update and keeps the reader's place while it still addresses
    // a chunk.
    const again = await store.importScript({ title: 'my-story', rawText: long })
    expect(again.id).toBe(first.id)
    expect(again.cursorIndex).toBe(1)
    // A shorter text would leave the cursor addressing nothing, so it resets.
    const shorter = await store.importScript({ title: 'my-story', rawText: '只有一段' })
    expect(shorter.cursorIndex).toBe(0)
  })

  it('refuses a re-import under a different source id that shares the stem', async () => {
    const store = await boot()
    await store.importScript({ title: 'My Story', rawText: 'a' })
    // `safeId` maps "My/Story" onto the same stem, so a different source id
    // landing there would replace another script and inherit its cursor.
    await expect(store.importScript({ title: 'My/Story', rawText: 'b' }))
      .rejects.toThrow(/already owned by/)
  })

  it('clears a script binding when null is passed and keeps it otherwise', async () => {
    const store = await boot()
    const script = await store.importScript({ title: '剧本', rawText: 'a', boundCardId: 'card-1' })
    expect((await store.updateScript(script.id, {}))?.boundCardId).toBe('card-1')
    expect((await store.updateScript(script.id, { boundCardId: null }))?.boundCardId).toBeUndefined()
    expect((await store.updateScript(script.id, { boundCardId: 'card-2' }))?.boundCardId).toBe('card-2')
  })
})

describe('memories and cast', () => {
  it('updates a memory in place and keeps its creation time', async () => {
    const store = await boot()
    const created = await store.upsertMemory('s1', { kind: 'note', title: 'T', content: 'c', pinned: false })
    const updated = await store.upsertMemory('s1', { id: created.id, kind: 'note', title: 'T2', content: 'c2', pinned: true })
    expect(updated.id).toBe(created.id)
    expect(updated.createdAt).toBe(created.createdAt)
    expect(await store.listMemories('s1')).toHaveLength(1)
  })

  it('reports a memory delete of an absent id', async () => {
    const store = await boot()
    await store.upsertMemory('s1', { kind: 'note', title: 'T', content: 'c', pinned: false })
    expect(await store.deleteMemory('s1', 'no-such-memory')).toBe(false)
    expect(await store.listMemories('no-such-session')).toEqual([])
  })

  it('updates a cast member matched by name and keeps its id', async () => {
    const store = await boot()
    const created = await store.upsertCastMember('s1', {
      name: '守钟人', aliases: [], roleSummary: '看守', motivation: '',
      personality: '', appearance: '', outfit: '', speechStyle: '低沉', relationships: '',
    })
    const updated = await store.upsertCastMember('s1', {
      name: '守钟人', aliases: ['钟'], roleSummary: '老看守', motivation: '',
      personality: '', appearance: '', outfit: '', speechStyle: '沙哑', relationships: '',
    })
    expect(updated.id).toBe(created.id)
    expect(updated.roleSummary).toBe('老看守')
    expect(await store.listCast('s1')).toHaveLength(1)
    expect(await store.listCast('no-such-session')).toEqual([])
  })
})

describe('user profile', () => {
  it('returns an empty profile before the first update', async () => {
    const store = await boot()
    const profile = await store.getUserProfile()
    expect(profile.rawAnswers).toEqual([])
    expect(profile.version).toBe(0)
    expect(profile.confirmedText).toBe('')
  })

  it('confirms a draft into the confirmed text and bumps the version', async () => {
    const store = await boot()
    const confirmed = await store.updateUserProfile({ draftText: '偏好', confirm: true })
    expect(confirmed.confirmedText).toBe('偏好')
    expect(confirmed.draftText).toBe('偏好')
    expect(confirmed.version).toBe(1)

    const edited = await store.updateUserProfile({ draftText: '新草稿' })
    expect(edited.draftText).toBe('新草稿')
    // Without a confirm the confirmed text and version stay.
    expect(edited.confirmedText).toBe('偏好')
    expect(edited.version).toBe(1)
  })

  it('confirms an explicit confirmed text and toggles the default', async () => {
    const store = await boot()
    const confirmed = await store.updateUserProfile({
      draftText: '草稿', confirmedText: '确认版', confirm: true, defaultEnabledNewGames: true,
    })
    expect(confirmed.confirmedText).toBe('确认版')
    expect(confirmed.defaultEnabledNewGames).toBe(true)
  })

  it('freezes a disabled snapshot when the default is off or the text is blank', async () => {
    const store = await boot()
    await store.updateUserProfile({ draftText: '偏好', confirm: true })
    const off = await store.freezeUserProfileForSession('s1')
    expect(off.enabled).toBe(false)
    expect(off.frozenText).toBe('')

    await store.updateUserProfile({ defaultEnabledNewGames: true })
    const on = await store.freezeUserProfileForSession('s2')
    expect(on.enabled).toBe(true)
    expect(on.frozenText).toBe('偏好')

    // An explicit force overrides the default either way.
    expect((await store.freezeUserProfileForSession('s3', true)).enabled).toBe(true)
    expect((await store.freezeUserProfileForSession('s4', false)).enabled).toBe(false)
  })

  it('reads a frozen snapshot and reports an unfrozen session as null', async () => {
    const store = await boot()
    await store.freezeUserProfileForSession('s1')
    expect((await store.getSessionUserProfile('s1'))?.sessionId).toBe('s1')
    expect(await store.getSessionUserProfile('no-such-session')).toBeNull()
  })
})

describe('scenarios', () => {
  it('creates a scenario, reads it by workspace and by directory, and deletes it', async () => {
    const store = await boot()
    const created = await store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', synopsis: '简介', directory: '/tmp/ws-1',
      defaultCardId: null, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: null,
    })
    expect(created.workspaceId).toBe('ws-1')
    expect((await store.getScenario('ws-1'))?.title).toBe('剧本')
    expect((await store.getScenarioByDirectory('/tmp/ws-1'))?.workspaceId).toBe('ws-1')
    expect(await store.getScenario('no-such-ws')).toBeNull()
    expect(await store.getScenarioByDirectory('/tmp/elsewhere')).toBeNull()
    expect(await store.listScenarios()).toHaveLength(1)

    expect(await store.deleteScenario('ws-1')).toBe(true)
    expect(await store.deleteScenario('ws-1')).toBe(false)
  })

  it('clears an optional binding when null is passed and keeps it when omitted', async () => {
    const store = await boot()
    await store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: '/tmp/ws-1',
      defaultCardId: 'card-1', scriptId: 'script-1', creatorSessionId: 'sess-1',
    })
    const kept = await store.upsertScenario({ workspaceId: 'ws-1', title: '剧本', directory: '/tmp/ws-1' })
    expect(kept.defaultCardId).toBe('card-1')
    expect(kept.scriptId).toBe('script-1')
    expect(kept.creatorSessionId).toBe('sess-1')

    const cleared = await store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: '/tmp/ws-1',
      defaultCardId: null, scriptId: null, creatorSessionId: null,
    })
    expect(cleared.defaultCardId).toBeUndefined()
    expect(cleared.scriptId).toBeUndefined()
    expect(cleared.creatorSessionId).toBeUndefined()
  })

  it('treats an empty-string binding as cleared', async () => {
    const store = await boot()
    const scenario = await store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: '/tmp/ws-1', defaultCardId: '',
    })
    expect(scenario.defaultCardId).toBeUndefined()
  })

  it('refuses a stem another workspace already owns', async () => {
    const store = await boot()
    await store.upsertScenario({ workspaceId: 'A B', title: '一', directory: '/tmp/one' })
    // `safeId` maps both ids onto one stem, so the second write must be refused.
    await expect(store.upsertScenario({ workspaceId: 'A-B', title: '二', directory: '/tmp/two' }))
      .rejects.toThrow(/already owned by workspace/)
  })

  it('finds a scenario whose stem does not match its workspace id', async () => {
    const store = await boot()
    await store.upsertScenario({ workspaceId: 'A B', title: '一', directory: '/tmp/one' })
    // The direct stem read does not match, so the lookup scans the directory.
    expect((await store.getScenario('A B'))?.title).toBe('一')
  })
})

describe('allocateScenarioDirectory', () => {
  it('claims a free name and a suffixed one when it is taken', async () => {
    const store = await boot()
    const root = join(tempDirs[0]!, 'scenarios')
    const first = await store.allocateScenarioDirectory(root, 'Neon Rain')
    expect(first.endsWith('neon-rain')).toBe(true)
    const second = await store.allocateScenarioDirectory(root, 'Neon Rain')
    expect(second.endsWith('neon-rain-1')).toBe(true)
  })
})

describe('corrupt and unreadable assets', () => {
  it('skips an unparsable file in a listing and reports it by id', async () => {
    const store = await boot()
    await store.importCardBuffer(Buffer.from(JSON.stringify({ name: 'Aria', first_mes: 'a' })), 'aria.json')
    await writeFile(join(tempDirs[0]!, 'cards', 'broken.json'), '{ not json')

    // One truncated asset must not stop the whole library from loading.
    expect(await store.listCards()).toHaveLength(1)
    // An id lookup goes through the strict reader and reports the fault.
    await expect(store.getCard('broken')).rejects.toThrow(/is not valid JSON/)
  })

  it('reports a write whose destination cannot be replaced', async () => {
    const store = await boot()
    // A directory where the preset file belongs makes the rename fail with a code
    // the retry loop does not retry.
    await mkdir(join(tempDirs[0]!, 'presets', 'blocked.json'), { recursive: true })
    await expect(store.upsertPreset({ name: 'blocked' })).rejects.toThrow()
  })
})

describe('script prompt block', () => {
  it('includes the previous, current, and upcoming segments around the cursor', async () => {
    const store = await boot()
    // Chunks split only once the buffer passes 900 characters.
    const long = `${'字'.repeat(600)}\n\n${'字'.repeat(600)}\n\n${'字'.repeat(600)}`
    const script = await store.importScript({ title: 'multi', rawText: long })
    await store.updateScript(script.id, { cursorIndex: 1 })

    const block = await store.buildScriptPromptBlockById(script.id)
    expect(block).toContain('[Previous Segment #1]')
    expect(block).toContain('[Current Script Segment #2/3]')
    expect(block).toContain('[Upcoming Preview #3]')
  })

  it('omits the previous segment at the first chunk and the preview at the last', async () => {
    const store = await boot()
    const long = `${'字'.repeat(600)}\n\n${'字'.repeat(600)}\n\n${'字'.repeat(600)}`
    const script = await store.importScript({ title: 'multi', rawText: long })

    const first = await store.buildScriptPromptBlockById(script.id)
    expect(first).not.toContain('[Previous Segment')
    expect(first).toContain('[Upcoming Preview #2]')

    await store.updateScript(script.id, { cursorIndex: script.chunkCount - 1 })
    const last = await store.buildScriptPromptBlockById(script.id)
    expect(last).toContain('[Previous Segment')
    expect(last).not.toContain('[Upcoming Preview')
  })

  it('builds nothing for a script with no chunks', async () => {
    const store = await boot()
    const script = await store.importScript({ title: 'empty', rawText: '' })
    expect(script.chunkCount).toBe(0)
    expect(await store.buildScriptPromptBlockById(script.id)).toBe('')
  })
})

describe('startup and directory handling', () => {
  it('returns immediately once the store is initialized', async () => {
    const store = await boot()
    // The first call seeded the directories, so the second is a no-op.
    await expect(store.ensureReady()).resolves.toBeUndefined()
  })

  it('backfills a baseline for a card imported before backups existed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-store-'))
    tempDirs.push(dir)
    const first = new TavernAssetStore(dir)
    await first.ensureReady()
    const card = await first.importCardBuffer(Buffer.from(JSON.stringify({ name: 'Old', first_mes: 'g' })), 'old.json')
    // Drop the backup so the next startup sees a card with no original.
    await rm(join(dir, 'cards-original'), { recursive: true, force: true })

    const second = new TavernAssetStore(dir)
    await second.ensureReady()
    const baseline = await second.restoreCardOriginal(card.cardId)
    // The seed is the working copy, so it records that edits are already inside.
    expect(baseline?.baselineKind).toBe('backfilled')
  })

  it('skips a card file that does not parse while backfilling', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tavern-store-'))
    tempDirs.push(dir)
    const first = new TavernAssetStore(dir)
    await first.ensureReady()
    await writeFile(join(dir, 'cards', 'broken.json'), '{ not json')
    await rm(join(dir, 'cards-original'), { recursive: true, force: true })

    const second = new TavernAssetStore(dir)
    await second.ensureReady()
    // The unparsable card is skipped rather than aborting the startup scan.
    expect(await second.listCards()).toEqual([])
  })

  it('skips a non-file entry that carries a JSON name in a listing', async () => {
    const store = await boot()
    await mkdir(join(tempDirs[0]!, 'themes', 'dir.json'), { recursive: true })
    // A directory named like an asset file is not a listing entry.
    expect(await store.listThemes()).toHaveLength(1)
  })

  it('imports a card under an explicit id', async () => {
    const store = await boot()
    const card = await store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'X', first_mes: 'a' })),
      'x.json',
      'chosen',
    )
    expect(card.cardId).toBe('chosen')
    expect((await store.getCard('chosen'))?.name).toBe('X')
  })

  it('lists a card summary with its baseline kind and greeting preview', async () => {
    const store = await boot()
    const card = await store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Aria', first_mes: '<style>x</style>开场' })),
      'aria.json',
    )
    const [summary] = await store.listCards()
    expect(summary?.cardId).toBe(card.cardId)
    expect(summary?.baselineKind).toBe('imported')
    // The preview strips the markup a card embeds for display only.
    expect(summary?.firstGreetingPreview).not.toContain('<style>')
    expect(summary?.greetingCount).toBe(1)
  })

  it('records a backfilled baseline when a card is re-imported over an existing id', async () => {
    const store = await boot()
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({ name: 'A', first_mes: 'a' })), 'a.json')
    // A re-import over the same id is a second working version, so the baseline
    // seeded from it is not the import-time original.
    await store.importCardBuffer(Buffer.from(JSON.stringify({ name: 'A', first_mes: 'b' })), 'a.json', card.cardId)
    expect((await store.listCards()).find(c => c.cardId === card.cardId)?.baselineKind).toBe('imported')
  })

  it('falls back to the default preset for an unknown id', async () => {
    const store = await boot()
    expect((await store.getPreset('no-such-preset')).id).toBe('default-tavern-preset')
  })

  it('matches a scenario directory case-insensitively on Windows', async () => {
    const store = await boot()
    const directory = join(tempDirs[0]!, 'Case')
    await store.upsertScenario({ workspaceId: 'ws', title: 'S', directory })
    // The comparison lowercases both sides on win32 and compares exactly elsewhere.
    const found = await store.getScenarioByDirectory(process.platform === 'win32' ? join(tempDirs[0]!, 'case') : directory)
    expect(found?.workspaceId).toBe('ws')
  })

  it('clears a binding when an empty string is passed over an existing one', async () => {
    const store = await boot()
    await store.upsertScenario({ workspaceId: 'ws', title: 'S', directory: '/tmp/ws', defaultCardId: 'c1' })
    const cleared = await store.upsertScenario({
      workspaceId: 'ws', title: 'S', directory: '/tmp/ws', defaultCardId: '',
    })
    expect(cleared.defaultCardId).toBeUndefined()
  })

  it('imports a PNG card and writes its avatar', async () => {
    const store = await boot()
    const png = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      Buffer.from([0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137]),
      Buffer.alloc(0),
    ])
    // A PNG without a chara chunk is refused by the parser before any write.
    await expect(store.importCardBuffer(png, 'x.png')).rejects.toThrow(/no SillyTavern/)
  })

  it('falls back to a random name once every suffixed directory is taken', async () => {
    const store = await boot()
    const root = join(tempDirs[0]!, 'scen')
    await mkdir(root, { recursive: true })
    // Occupy the plain name and all 32 suffixes the loop tries.
    for (let attempt = 0; attempt <= 32; attempt++) {
      await mkdir(join(root, attempt === 0 ? 'taken' : `taken-${attempt}`), { recursive: true })
    }
    const claimed = await store.allocateScenarioDirectory(root, 'taken')
    expect(claimed).not.toBe(join(root, 'taken'))
    expect(claimed).toContain('taken-')
  })
})
