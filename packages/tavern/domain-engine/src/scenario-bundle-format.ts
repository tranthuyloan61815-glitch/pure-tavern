/**
 * 剧本包与资产库备份的文件格式，以及从资产库导出这两种文件的入口。
 * @module @deepseek-ai/dsh-tavern-domain-engine/scenario-bundle-format
 */

import type { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library'
import { MAX_CARD_AVATAR_BYTES } from '@deepseek-ai/dsh-tavern-asset-library/card-parser'
import type {
  TavernCardData,
  TavernPreset,
  TavernQuickReply,
  TavernRegexRule,
  TavernScenarioProfile,
  TavernScriptChunk,
  TavernThemeRecord,
  TavernUserProfile,
  TavernWorldInfoBook,
  TavernWritingSkill,
} from '@deepseek-ai/dsh-tavern-asset-library/types'

/** `.tavern-scenario.json` 剧本包格式版本。 */
export const SCENARIO_BUNDLE_SCHEMA_VERSION = 1
/** 全局资产库备份格式版本。 */
export const LIBRARY_BACKUP_SCHEMA_VERSION = 1

/** 剧本包中的角色卡及可选头像。 */
export interface TavernScenarioBundleCard {
  readonly name: string
  readonly data: TavernCardData
  readonly avatarBase64?: string | undefined
}

/** 剧本包中的预设。 */
export type TavernScenarioBundlePreset =
  Omit<TavernPreset, 'id' | 'createdAt' | 'updatedAt'> & { readonly id?: string | undefined }

/** 剧本包中的世界书。 */
export type TavernScenarioBundleWorldBook = Omit<TavernWorldInfoBook, 'createdAt' | 'updatedAt'>

/** 剧本包中的正则规则。 */
export type TavernScenarioBundleRegexRule = Omit<TavernRegexRule, 'createdAt' | 'updatedAt'>

/** 剧本包中的写作技能。 */
export type TavernScenarioBundleWritingSkill = Omit<TavernWritingSkill, 'createdAt' | 'updatedAt'>

/** 剧本包中的故事脚本和阅读进度。 */
export interface TavernScenarioBundleScript {
  readonly title: string
  readonly chunks: readonly TavernScriptChunk[]
  readonly cursorIndex: number
}

/** 单个剧本的 `.tavern-scenario.json` 文件内容。 */
export interface TavernScenarioBundle {
  readonly schemaVersion: 1
  readonly exportedAt: number
  readonly scenario: {
    readonly title: string
    readonly synopsis: string
  }
  readonly card?: TavernScenarioBundleCard | null
  readonly preset?: TavernScenarioBundlePreset | null
  readonly worldBooks: readonly TavernScenarioBundleWorldBook[]
  readonly regexRules: readonly TavernScenarioBundleRegexRule[]
  readonly writingSkills: readonly TavernScenarioBundleWritingSkill[]
  readonly script?: TavernScenarioBundleScript | null
}

/** 全局资产集合与可选的用户档案备份。 */
export interface TavernLibraryBackup {
  readonly schemaVersion: 1
  readonly exportedAt: number
  readonly presets: readonly TavernPreset[]
  readonly worldBooks: readonly TavernWorldInfoBook[]
  readonly regexRules: readonly TavernRegexRule[]
  readonly themes: readonly TavernThemeRecord[]
  readonly quickReplies: readonly TavernQuickReply[]
  readonly writingSkills: readonly TavernWritingSkill[]
  readonly userProfile?: TavernUserProfile | null
}

function stripTimestamps<T extends object>(
  value: T,
): Omit<T, 'createdAt' | 'updatedAt'> {
  const record = { ...value } as Record<string, unknown>
  delete record['createdAt']
  delete record['updatedAt']
  return record as Omit<T, 'createdAt' | 'updatedAt'>
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

/**
 * 按剧本引用收集资产，默认包含未超过 `MAX_CARD_AVATAR_BYTES` 的头像。
 * @param assetStore - 剧本所在的资产库。
 * @param scenario - 决定导出哪些资产的剧本配置。
 * @param options - 设为 `includeAvatar: false` 时省略头像。
 * @returns 可序列化成 JSON 的剧本包。
 */
export async function buildScenarioBundle(
  assetStore: TavernAssetStore,
  scenario: TavernScenarioProfile,
  options?: { readonly includeAvatar?: boolean | undefined },
): Promise<TavernScenarioBundle> {
  const [cardRecord, presets, worldBooks, skills, scripts] = await Promise.all([
    scenario.defaultCardId !== undefined ? assetStore.getCard(scenario.defaultCardId) : Promise.resolve(null),
    scenario.defaultPresetId !== undefined
      ? assetStore.getPreset(scenario.defaultPresetId).then(p => [p])
      : Promise.resolve([] as TavernPreset[]),
    scenario.worldInfoIds.length > 0 ? assetStore.listWorldBooks() : Promise.resolve([] as TavernWorldInfoBook[]),
    assetStore.listWritingSkills(),
    scenario.scriptId !== undefined ? assetStore.listScripts() : Promise.resolve([]),
  ])
  const regexRules: readonly TavernRegexRule[] = scenario.regexIds.length > 0
    ? await assetStore.listRegexRules(cardRecord?.cardId, scenario.regexIds)
    : []
  const worldIdSet = new Set(scenario.worldInfoIds)
  const regexIdSet = new Set(scenario.regexIds)
  const stripSource = <T extends { readonly sourceId?: string | undefined }>(value: T): Omit<T, 'sourceId'> => {
    const { sourceId: _sourceId, ...rest } = value
    return rest
  }
  const selectedWorlds = worldBooks
    .filter(book => worldIdSet.has(book.id) || worldIdSet.has(book.sourceId ?? ''))
    .map(book => stripSource(stripTimestamps(book)))
  const selectedRegex = regexRules
    .filter(rule => regexIdSet.has(rule.id) || regexIdSet.has(rule.sourceId ?? ''))
    .map(rule => stripSource(stripTimestamps(rule)))
  const selectedSkills = skills
    .filter(skill => skill.scenarioId === scenario.workspaceId)
    .map(skill => stripSource(stripTimestamps(skill)))
  const script = scripts.find(s => s.id === scenario.scriptId || s.sourceId === scenario.scriptId)
  let avatarBase64: string | undefined
  if (cardRecord !== null && options?.includeAvatar !== false) {
    const avatar = await assetStore.getCardAvatar(cardRecord.cardId)
    if (avatar !== null && avatar.byteLength <= MAX_CARD_AVATAR_BYTES) {
      avatarBase64 = toBase64(avatar)
    }
  }
  return {
    schemaVersion: SCENARIO_BUNDLE_SCHEMA_VERSION,
    exportedAt: Date.now(),
    scenario: {
      title: scenario.title,
      synopsis: scenario.synopsis,
    },
    ...(cardRecord !== null ? {
      card: {
        name: cardRecord.name,
        data: cardRecord.data,
        ...(avatarBase64 !== undefined ? { avatarBase64 } : {}),
      },
    } : {}),
    ...(presets[0] !== undefined ? {
      preset: stripTimestamps(presets[0]),
    } : {}),
    worldBooks: selectedWorlds,
    regexRules: selectedRegex,
    writingSkills: selectedSkills,
    ...(script !== undefined ? {
      script: {
        title: script.title,
        chunks: script.chunks,
        cursorIndex: script.cursorIndex,
      },
    } : {}),
  }
}

/**
 * 导出全局资产集合和用户档案。
 * @param assetStore - 要备份的资产库。
 * @returns 可序列化成 JSON 的资产库备份。
 */
export async function exportLibraryBackup(assetStore: TavernAssetStore): Promise<TavernLibraryBackup> {
  const [presets, worldBooks, regexRules, themes, quickReplies, writingSkills, userProfile] = await Promise.all([
    assetStore.listPresets(),
    assetStore.listWorldBooks(),
    assetStore.listRegexRules(undefined, []),
    assetStore.listThemes(),
    assetStore.listQuickReplies(),
    assetStore.listWritingSkills(),
    assetStore.getUserProfile(),
  ])
  return {
    schemaVersion: LIBRARY_BACKUP_SCHEMA_VERSION,
    exportedAt: Date.now(),
    presets,
    worldBooks,
    regexRules,
    themes,
    quickReplies,
    writingSkills,
    userProfile,
  }
}
