/**
 * 从酒馆预设请求中读取提示词、采样参数和世界书设置。
 * @module @deepseek-ai/dsh-tavern-domain-engine/routes/preset-input
 */

import type { TavernPreset, TavernReasoningEffort } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { asOptionalBoolean, asOptionalNumber, asOptionalStringArray } from './shared.ts'

/**
 * 校验提示词列表中的必填字段和消息角色。
 * @param v - 请求中的提示词列表。
 * @returns 解析后的列表；列表或其中任一项无效时返回 `undefined`。
 */
export function asOptionalPresetPrompts(v: unknown): TavernPreset['prompts'] | undefined {
  if (!Array.isArray(v)) return undefined
  const items: TavernPreset['prompts'][number][] = []
  for (const raw of v) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const item = raw as Record<string, unknown>
    const role = item['role']
    if (typeof item['identifier'] !== 'string' || typeof item['name'] !== 'string') return undefined
    if (typeof item['content'] !== 'string' || typeof item['enabled'] !== 'boolean') return undefined
    if (role !== 'system' && role !== 'user' && role !== 'assistant') return undefined
    items.push({
      identifier: item['identifier'],
      name: item['name'],
      role,
      content: item['content'],
      enabled: item['enabled'],
      ...(typeof item['marker'] === 'boolean' ? { marker: item['marker'] } : {}),
      ...(asOptionalNumber(item['injectionPosition']) !== undefined
        ? { injectionPosition: asOptionalNumber(item['injectionPosition']) } : {}),
      ...(asOptionalNumber(item['injectionDepth']) !== undefined
        ? { injectionDepth: asOptionalNumber(item['injectionDepth']) } : {}),
      ...(asOptionalNumber(item['injectionOrder']) !== undefined
        ? { injectionOrder: asOptionalNumber(item['injectionOrder']) } : {}),
      ...(typeof item['forbidOverrides'] === 'boolean' ? { forbidOverrides: item['forbidOverrides'] } : {}),
    })
  }
  return items
}

/**
 * 仅复制预设中可识别且类型有效的字段，保留显式清除推理强度的请求。
 * @param body - 已解析的请求体。
 * @param name - 路由处理过的预设名称。
 * @returns 可交给资产库保存的预设字段。
 */
export function readPresetInput(body: Record<string, unknown>, name: string): Partial<TavernPreset> & Pick<TavernPreset, 'name'> {
  const isDefault = asOptionalBoolean(body['isDefault'])
  const promptOrder = asOptionalStringArray(body['promptOrder'])
  const wiDepth = asOptionalNumber(body['wiDepth'])
  const wiScanDepth = asOptionalNumber(body['wiScanDepth'])
  const wiRecursive = asOptionalBoolean(body['wiRecursive'])
  const mergeSystemMessages = asOptionalBoolean(body['mergeSystemMessages'])
  const storyOutputToolCall = asOptionalBoolean(body['storyOutputToolCall'])
  const sampling = body['sampling']
  const samplingRecord = sampling !== null && typeof sampling === 'object' && !Array.isArray(sampling)
    ? (sampling as Record<string, unknown>)
    : undefined
  const temperature = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['temperature']) : undefined
  const topP = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['topP']) : undefined
  const maxTokens = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['maxTokens']) : undefined
  const presencePenalty = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['presencePenalty']) : undefined
  const frequencyPenalty = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['frequencyPenalty']) : undefined
  const stop = samplingRecord !== undefined ? asOptionalStringArray(samplingRecord['stop']) : undefined
  const rawEffort = samplingRecord !== undefined ? samplingRecord['reasoningEffort'] : undefined
  const allowedEfforts = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])
  const reasoningEffort = typeof rawEffort === 'string' && allowedEfforts.has(rawEffort)
    ? (rawEffort as TavernReasoningEffort)
    : undefined
  const clearReasoningEffort = samplingRecord !== undefined && rawEffort === null
  const prompts = asOptionalPresetPrompts(body['prompts'])
  return {
    name,
    ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
    ...(isDefault !== undefined ? { isDefault } : {}),
    ...(samplingRecord !== undefined ? {
      sampling: {
        ...(temperature !== undefined ? { temperature } : {}),
        ...(topP !== undefined ? { topP } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(presencePenalty !== undefined ? { presencePenalty } : {}),
        ...(frequencyPenalty !== undefined ? { frequencyPenalty } : {}),
        ...(stop !== undefined ? { stop } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        ...(clearReasoningEffort ? { reasoningEffort: undefined } : {}),
      },
    } : {}),
    ...(promptOrder !== undefined ? { promptOrder } : {}),
    ...(prompts !== undefined ? { prompts } : {}),
    ...(wiDepth !== undefined ? { wiDepth } : {}),
    ...(wiScanDepth !== undefined ? { wiScanDepth } : {}),
    ...(wiRecursive !== undefined ? { wiRecursive } : {}),
    ...(mergeSystemMessages !== undefined ? { mergeSystemMessages } : {}),
    ...(storyOutputToolCall !== undefined ? { storyOutputToolCall } : {}),
  }
}
