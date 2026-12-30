import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import type {
  TavernCardData,
  TavernWorldInfoEntry,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildScenarioBundle,
  exportLibraryBackup,
  importLibraryBackup,
  importScenarioBundleAssets,
  validateScenarioBundle,
} from '../src/scenario-bundle.ts'

const tempDirs: string[] = []

async function makeStore(): Promise<TavernAssetStore> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tavern-bundle-'))
  tempDirs.push(dir)
  return new TavernAssetStore(dir)
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

const PNG_AVATAR = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10,
  0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1,
  8, 6, 0, 0, 0, 31, 21, 196, 137,
  0, 0, 0, 10, 73, 68, 65, 84,
  120, 156, 99, 0, 1, 0, 0, 5,
  0, 1, 13, 10, 45, 180, 0, 0, 0, 0,
  73, 69, 78, 68, 174, 66, 96, 130,
])

function cardData(): TavernCardData {
  return {
    name: '林晚舟',
    description: '雨夜踏入酒馆的旅人。',
    personality: '谨慎、敏锐',
    scenario: '边城酒馆',
    first_mes: '*推门而入* 这里有空位吗？',
    mes_example: '',
    creator_notes: 'bundle test',
    system_prompt: '',
    post_history_instructions: '',
    alternate_greetings: ['*抬头看向炉火*'],
    tags: ['旅人', '悬疑'],
    creator: 'tester',
    character_version: '1.0',
    extensions: {},
  }
}

function worldEntry(): TavernWorldInfoEntry {
  return {
    id: 'entry-1',
    comment: '雨夜线索',
    keys: ['雨夜', '酒馆'],
    secondaryKeys: [],
    content: '炉边的 third seat 留有未干的血迹。',
    enabled: true,
    constant: false,
    selective: false,
    selectiveLogic: 0,
    order: 100,
    depth: 4,
    position: 'before_char',
    role: 'system',
    probability: 1,
  }
}

async function seedScenario(store: TavernAssetStore) {
  const card = await store.importCardBuffer(
    Buffer.from(JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data: cardData() }), 'utf8'),
    'lin-wanzhou.json',
  )
  await store.setCardAvatar(card.cardId, PNG_AVATAR)

  const preset = await store.upsertPreset({
    id: 'preset-bundle-source',
    name: 'Bundle Preset',
    sampling: { temperature: 0.72, maxTokens: 2048 },
    promptOrder: ['main', 'chatHistory'],
    prompts: [
      { identifier: 'main', name: 'Main', role: 'system', content: '保持叙事张力。', enabled: true },
      { identifier: 'chatHistory', name: 'History', role: 'system', content: '', enabled: true, marker: true },
    ],
  })

  const worldBook = await store.upsertWorldBook({
    id: 'wi-bundle-source',
    name: '边城设定',
    description: '世界书描述',
    enabled: true,
    entries: [worldEntry()],
  })

  const regex = await store.upsertRegexRule({
    id: 'rx-bundle-source',
    scriptName: 'Clean stage directions',
    findRegex: '\\*\\*(.+?)\\*\\*',
    replaceString: '$1',
    trimStrings: [' '],
    placement: [2],
    disabled: false,
    markdownOnly: false,
    promptOnly: false,
    runOnEdit: true,
    cardId: card.cardId,
  })

  const skill = await store.upsertWritingSkill({
    id: 'skill-bundle-source',
    name: '雨夜氛围技法',
    sceneType: 'atmosphere',
    description: '雨夜与灯火',
    triggers: ['雨夜', '烛火'],
    instructions: '- 用气味与声响铺陈环境。',
    priority: 65,
    enabled: true,
    scenarioId: 'ws-target',
    isBuiltin: false,
  })
  // A skill belonging to another scenario must not enter this bundle.
  await store.upsertWritingSkill({
    id: 'skill-other-scenario',
    name: '无关技法',
    sceneType: 'custom',
    description: '',
    triggers: [],
    instructions: '- 不应导出。',
    priority: 10,
    enabled: true,
    scenarioId: 'ws-other',
  })

  const script = await store.importScript({
    id: 'script-bundle-source',
    title: '边城雨夜正文',
    rawText: '第一段：雨夜抵达。',
    boundCardId: card.cardId,
  })
  await store.updateScript(script.id, {
    cursorIndex: 2,
    chunks: [
      { index: 0, title: 'Section 1', text: '第一段：雨夜抵达。' },
      { index: 1, title: 'Section 2', text: '第二段：炉边对峙。' },
      { index: 2, title: 'Section 3', text: '第三段：血迹真相。' },
    ],
  })

  const scenario = await store.upsertScenario({
    workspaceId: 'ws-target',
    title: '边城雨夜',
    synopsis: '一场雨夜失踪案',
    directory: join(store.rootDir, 'scenarios', 'ws-target'),
    defaultCardId: card.cardId,
    defaultPresetId: preset.id,
    worldInfoIds: [worldBook.id],
    regexIds: [regex.id],
    scriptId: script.id,
  })
  return { card, preset, worldBook, regex, skill, script, scenario }
}

describe('scenario bundles', () => {
  it('重复导入剧本时保留同内容角色卡的本地修改', async () => {
    const store = await makeStore()
    const { scenario } = await seedScenario(store)
    const bundle = await buildScenarioBundle(store, scenario)
    const data = { ...cardData(), name: 'Aria' }
    const buf = Buffer.from(JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data }))
    const local = await store.importCardBuffer(buf, 'Aria.json')
    await store.updateCard(local.cardId, { description: '本地修改' })
    const incoming = { ...bundle, card: { name: data.name, data } }
    const first = await importScenarioBundleAssets(store, incoming, 'ws1')
    const second = await importScenarioBundleAssets(store, incoming, 'ws2')
    expect((await store.getCard(local.cardId))?.data.description).toBe('本地修改')
    expect(new Set([local.cardId, first.defaultCardId, second.defaultCardId]).size).toBe(3)
  })

  it('拒绝末字节错误的 PNG 签名，校验失败不写入任何卡片和世界书', async () => {
    const source = await makeStore()
    const { scenario } = await seedScenario(source)
    const bundle = await buildScenarioBundle(source, scenario)
    const invalid = Buffer.from(PNG_AVATAR)
    invalid[7] = 0
    const card = { name: cardData().name, data: cardData(), avatarBase64: invalid.toString('base64') }
    const target = await makeStore()
    await expect(importScenarioBundleAssets(target, { ...bundle, card }, 'ws')).rejects.toThrow(/PNG/)
    expect(await target.listCards()).toEqual([])
    expect(await target.listWorldBooks()).toEqual([])
  })

  it('round-trips every linked asset, avatar, worldbook entry, script chunks/cursor, and scenario skill', async () => {
    const source = await makeStore()
    const seeded = await seedScenario(source)

    const bundle = await buildScenarioBundle(source, seeded.scenario)
    expect(bundle.schemaVersion).toBe(1)
    expect(bundle.scenario).toEqual({ title: '边城雨夜', synopsis: '一场雨夜失踪案' })
    expect(bundle.card?.avatarBase64).toBe(Buffer.from(PNG_AVATAR).toString('base64'))
    expect(bundle.worldBooks).toHaveLength(1)
    expect(bundle.regexRules).toHaveLength(1)
    expect(bundle.regexRules[0]?.scriptName).toBe('Clean stage directions')
    expect(bundle.writingSkills).toHaveLength(1)
    expect(bundle.script?.cursorIndex).toBe(2)
    expect(bundle.script?.chunks).toHaveLength(3)

    const parsed = validateScenarioBundle(JSON.parse(JSON.stringify(bundle)))
    const target = await makeStore()
    const imported = await importScenarioBundleAssets(target, parsed, 'ws-imported')

    expect(imported.defaultCardId).toBeDefined()
    expect(imported.defaultPresetId).toBeDefined()
    expect(imported.worldInfoIds).toHaveLength(1)
    expect(imported.regexIds).toHaveLength(1)
    expect(imported.scriptId).toBeDefined()
    expect(imported.writingSkillIds).toHaveLength(1)
    expect(imported.defaultCardId).not.toBe(seeded.card.cardId)
    expect(imported.defaultPresetId).not.toBe(seeded.preset.id)
    expect(imported.worldInfoIds[0]).not.toBe(seeded.worldBook.id)

    const importedCard = await target.getCard(imported.defaultCardId!)
    expect(importedCard?.data).toEqual(cardData())
    expect(importedCard?.hasAvatar).toBe(true)
    expect(new Uint8Array(await target.getCardAvatar(imported.defaultCardId!) ?? [])).toEqual(PNG_AVATAR)

    const importedPreset = await target.getPreset(imported.defaultPresetId)
    expect(importedPreset.name).toBe('Bundle Preset')
    expect(importedPreset.sampling.temperature).toBe(0.72)
    expect(importedPreset.prompts).toEqual(seeded.preset.prompts)

    const importedBook = (await target.listWorldBooks()).find(b => b.id === imported.worldInfoIds[0])
    expect(importedBook?.name).toBe('边城设定')
    expect(importedBook?.description).toBe('世界书描述')
    expect(importedBook?.entries).toEqual([worldEntry()])

    const importedRegex = (await target.listRegexRules(imported.defaultCardId)).find(r => r.id === imported.regexIds[0])
    expect(importedRegex?.scriptName).toBe('Clean stage directions')
    expect(importedRegex?.findRegex).toBe('\\*\\*(.+?)\\*\\*')
    expect(importedRegex?.cardId).toBe(imported.defaultCardId)

    const importedScript = await target.getScript(imported.scriptId!)
    expect(importedScript?.title).toBe('边城雨夜正文')
    expect(importedScript?.cursorIndex).toBe(2)
    expect(importedScript?.chunks.map(c => c.text)).toEqual([
      '第一段：雨夜抵达。',
      '第二段：炉边对峙。',
      '第三段：血迹真相。',
    ])
    expect(importedScript?.chunks.map(c => c.index)).toEqual([0, 1, 2])

    const importedSkills = await target.listWritingSkills()
    expect(importedSkills).toHaveLength(1)
    expect(importedSkills[0]?.id).toBe(imported.writingSkillIds[0])
    expect(importedSkills[0]?.name).toBe('雨夜氛围技法')
    expect(importedSkills[0]?.sceneType).toBe('atmosphere')
    expect(importedSkills[0]?.triggers).toEqual(['雨夜', '烛火'])
    expect(importedSkills[0]?.instructions).toBe('- 用气味与声响铺陈环境。')
    expect(importedSkills[0]?.priority).toBe(65)
    expect(importedSkills[0]?.scenarioId).toBe('ws-imported')
    expect(importedSkills[0]?.isBuiltin).toBeUndefined()
  })

  it('omits avatarBase64 when includeAvatar is false', async () => {
    const source = await makeStore()
    const seeded = await seedScenario(source)
    const bundle = await buildScenarioBundle(source, seeded.scenario, { includeAvatar: false })
    expect(bundle.card?.avatarBase64).toBeUndefined()
    expect(bundle.card?.name).toBe('林晚舟')
  })

  it('rejects invalid scenario bundles', async () => {
    const source = await makeStore()
    const seeded = await seedScenario(source)
    const valid = await buildScenarioBundle(source, seeded.scenario)

    expect(() => validateScenarioBundle(null)).toThrow(/expected an object/)
    expect(() => validateScenarioBundle({ ...valid, schemaVersion: 99 })).toThrow(/schemaVersion/)
    expect(() => validateScenarioBundle({ ...valid, scenario: { ...valid.scenario, title: '  ' } }))
      .toThrow(/scenario.title/)
    expect(() => validateScenarioBundle({
      ...valid,
      card: { ...valid.card, avatarBase64: 'A'.repeat((12 * 1024 * 1024 + 8) * 4) },
    })).toThrow(/exceeds/)
    expect(() => validateScenarioBundle({ ...valid, worldBooks: 'not-an-array' })).toThrow(/worldBooks/)
  })
})

describe('global library backup', () => {
  it('恢复已确认档案时同时保留尚未确认的独立草稿', async () => {
    const source = await makeStore()
    await source.updateUserProfile({ draftText: '已确认', confirm: true })
    await source.updateUserProfile({ draftText: '新草稿' })
    const target = await makeStore()
    await importLibraryBackup(target, await exportLibraryBackup(source))
    expect(await target.getUserProfile()).toMatchObject({ confirmedText: '已确认', draftText: '新草稿', version: 1 })
  })

  it('round-trips all library categories into a fresh store without deleting existing assets', async () => {
    const source = await makeStore()
    await source.upsertPreset({
      id: 'preset-backup',
      name: 'Backup Preset',
      sampling: { temperature: 0.6 },
      promptOrder: ['main'],
      prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'OK', enabled: true }],
    })
    await source.upsertWorldBook({
      id: 'wi-backup',
      name: 'Backup Lore',
      enabled: true,
      entries: [worldEntry()],
    })
    await source.upsertRegexRule({
      id: 'rx-backup',
      scriptName: 'Backup Regex',
      findRegex: 'foo',
      replaceString: 'bar',
      trimStrings: [],
      placement: [2],
      disabled: false,
      markdownOnly: false,
      promptOnly: false,
      runOnEdit: true,
    })
    await source.upsertTheme({
      id: 'theme-backup',
      name: 'Backup Theme',
      mode: 'light',
      variables: { '--tavern-accent': '#123456' },
    })
    await source.upsertQuickReply({
      id: 'qr-backup',
      label: 'Continue',
      message: '继续',
      order: 5,
    })
    await source.upsertWritingSkill({
      id: 'skill-backup',
      name: 'Backup Skill',
      sceneType: 'mystery',
      description: '线索',
      triggers: ['线索'],
      instructions: '- 埋下伏笔。',
      priority: 55,
      enabled: true,
    })
    await source.updateUserProfile({
      rawAnswers: [{
        id: 'ans-1',
        topic: 'tone',
        question: '偏好？',
        answer: '克制',
        createdAt: 100,
      }],
      draftText: '克制叙述',
      confirmedText: '克制叙述',
      defaultEnabledNewGames: true,
      confirm: true,
    })

    const backup = await exportLibraryBackup(source)
    expect(backup.schemaVersion).toBe(1)
    const parsed: unknown = JSON.parse(JSON.stringify(backup))
    const target = await makeStore()
    const existing = await target.upsertPreset({
      id: 'existing-preset',
      name: 'Existing Preset',
      sampling: {},
      promptOrder: [],
      prompts: [],
    })

    const counts = await importLibraryBackup(target, parsed)
    expect(counts).toEqual({
      presets: backup.presets.length,
      worldBooks: 1,
      regexRules: 1,
      themes: 2,
      quickReplies: 1,
      writingSkills: 1,
      profileUpdated: true,
    })

    expect((await target.getPreset(existing.id)).name).toBe('Existing Preset')
    expect((await target.listPresets()).some(p => p.name === 'Backup Preset')).toBe(true)
    expect((await target.listWorldBooks()).some(b => b.name === 'Backup Lore')).toBe(true)
    expect((await target.listRegexRules()).some(r => r.scriptName === 'Backup Regex')).toBe(true)
    expect((await target.listThemes()).some(t => t.name === 'Backup Theme')).toBe(true)
    expect((await target.listQuickReplies()).some(q => q.label === 'Continue')).toBe(true)
    expect((await target.listWritingSkills()).some(s => s.name === 'Backup Skill')).toBe(true)
    const profile = await target.getUserProfile()
    expect(profile.confirmedText).toBe('克制叙述')
    expect(profile.defaultEnabledNewGames).toBe(true)
    expect(profile.rawAnswers).toHaveLength(1)
    // Imported records never reuse source ids.
    expect((await target.listPresets()).find(p => p.name === 'Backup Preset')?.id)
      .not.toBe('preset-backup')
  })

  it('rejects invalid backup schema versions and entries', async () => {
    const store = await makeStore()
    const backup = await exportLibraryBackup(store)
    await expect(importLibraryBackup(store, { ...backup, schemaVersion: 2 }))
      .rejects.toThrow(/schemaVersion/)
    await expect(importLibraryBackup(store, { ...backup, worldBooks: 'oops' }))
      .rejects.toThrow(/worldBooks/)
    await expect(importLibraryBackup(store, { ...backup, presets: [{ name: '' }] }))
      .rejects.toThrow(/presets\[0\]/)
  })
})
