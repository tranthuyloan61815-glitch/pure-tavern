/**
 * 纯酒馆第一方消息投影定义（browser-safe）：
 * 负责将 `tavern/swipe-added`、`tavern/swipe-selected` 与 `tavern/message-edited`
 * 无副作用地投影到对应楼层的模型可见消息，替代早期的假用户消息与表面重写补丁。
 *
 * @module @deepseek-ai/dsh-session/tavern-projections
 */

import type { Message } from '@deepseek-ai/dsh-llm'
import type { SessionMessageProjection, SessionMessageProjectionContext } from './surface.ts'
import type { SessionEvent, SessionEventType, SessionSeq } from './types.ts'

const ROLE_BY_TARGET_TYPE: Readonly<Record<string, Message['role']>> = {
  'system/message': 'system',
  'developer/message': 'developer',
  'user/message': 'user',
  'assistant/message': 'assistant',
  'tavern/greeting': 'assistant',
}

/** 从前缀事件窗口读取指定 seq 的原始事件；窗口切片未包含该 seq 时返回 undefined。 */
function findWindowEvent(
  context: SessionMessageProjectionContext,
  seq: SessionSeq,
): SessionEvent | undefined {
  const index = seq - context.baseSeq
  if (index < 0 || index >= context.events.length) return undefined
  return context.events[index]
}

/** 校验目标序列号当前位于可见 surface，并返回其窗口事件（若存在）。 */
function assertTargetSurfaceNode(
  context: SessionMessageProjectionContext,
  targetSeq: SessionSeq,
  subject: string,
): SessionEvent | undefined {
  if (!context.nodes.includes(targetSeq)) {
    throw new Error(`${subject}: target seq ${targetSeq} is not active on the session surface`)
  }
  return findWindowEvent(context, targetSeq)
}

/** 校验不可变消息候选具备合法标识、来源与内容数组。 */
function assertProjectedMessage(message: unknown, subject: string): asserts message is Message {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    throw new Error(`${subject}: projected message must be an object`)
  }
  const record = message as Record<string, unknown>
  if (typeof record['id'] !== 'string' || record['id'].length === 0) {
    throw new Error(`${subject}: projected message requires a non-empty id`)
  }
  if (typeof record['role'] !== 'string' || record['role'].length === 0) {
    throw new Error(`${subject}: projected message requires a valid role`)
  }
  const source = record['source']
  if (typeof source !== 'object' || source === null || typeof (source as Record<string, unknown>)['kind'] !== 'string') {
    throw new Error(`${subject}: projected message requires a valid source`)
  }
  if (!Array.isArray(record['content'])) {
    throw new Error(`${subject}: projected message requires an array content`)
  }
}

/** 验证 Swipe 目标事件属于开场白或助手楼层，并返回规范化映射。 */
function projectAssistantSwipe(
  eventType: 'tavern/swipe-added' | 'tavern/swipe-selected',
  targetSeq: SessionSeq,
  swipeIndex: number,
  message: Message,
  context: SessionMessageProjectionContext,
): ReadonlyMap<SessionSeq, Message> {
  if (!Number.isSafeInteger(swipeIndex) || swipeIndex < 0) {
    throw new Error(`${eventType}: swipeIndex must be a non-negative integer, got ${String(swipeIndex)}`)
  }
  const target = assertTargetSurfaceNode(context, targetSeq, eventType)
  if (target !== undefined && target.type !== 'assistant/message' && target.type !== 'tavern/greeting') {
    throw new Error(`${eventType}: target seq ${targetSeq} (${target.type}) does not support assistant swipes`)
  }
  assertProjectedMessage(message, eventType)
  if (message.role !== 'assistant') {
    throw new Error(`${eventType}: expected assistant role message, got "${message.role}"`)
  }
  return new Map([[targetSeq, message]])
}

/**
 * 为既有助手或开场白楼层追加候选分支（Swipe），当 `activate` 为 true 时立即将该分支投影到目标楼层。
 */
export const tavernSwipeAddedProjection: SessionMessageProjection<'tavern/swipe-added'> = {
  type: 'tavern/swipe-added',
  project(event, context) {
    const projected = projectAssistantSwipe(
      'tavern/swipe-added',
      event.data.targetSeq,
      event.data.swipeIndex,
      event.data.message,
      context,
    )
    return event.data.activate ? projected : new Map()
  },
}

/**
 * 切换既有助手或开场白楼层的激活候选分支（Swipe），更新目标楼层的模型可见内容。
 */
export const tavernSwipeSelectedProjection: SessionMessageProjection<'tavern/swipe-selected'> = {
  type: 'tavern/swipe-selected',
  project(event, context) {
    return projectAssistantSwipe(
      'tavern/swipe-selected',
      event.data.targetSeq,
      event.data.swipeIndex,
      event.data.message,
      context,
    )
  },
}

/**
 * 原地编辑既有对话楼层（用户消息、助手回复、开场白或系统消息），在保持原序列位置的基础上更新投影消息。
 */
export const tavernMessageEditedProjection: SessionMessageProjection<'tavern/message-edited'> = {
  type: 'tavern/message-edited',
  project(event, context) {
    const { targetSeq, swipeIndex, message } = event.data
    if (swipeIndex !== undefined && (!Number.isSafeInteger(swipeIndex) || swipeIndex < 0)) {
      throw new Error(`tavern/message-edited: swipeIndex must be a non-negative integer, got ${String(swipeIndex)}`)
    }
    const target = assertTargetSurfaceNode(context, targetSeq, 'tavern/message-edited')
    assertProjectedMessage(message, 'tavern/message-edited')
    const expectedRole = target !== undefined ? ROLE_BY_TARGET_TYPE[target.type] : undefined
    if (target !== undefined && expectedRole === undefined) {
      throw new Error(`tavern/message-edited: target seq ${targetSeq} (${target.type}) is not editable`)
    }
    if (expectedRole !== undefined && message.role !== expectedRole) {
      throw new Error(`tavern/message-edited: role "${message.role}" mismatches target role "${expectedRole}"`)
    }
    if (swipeIndex !== undefined && (target?.type === 'tavern/greeting' || target?.type === 'assistant/message')) {
      let activeSwipe: number | undefined
      for (const prior of context.events) {
        if (prior.seq > event.seq) break
        if (prior.type === 'tavern/greeting' && prior.seq === targetSeq) {
          activeSwipe = prior.data.greetingIndex
        } else if (prior.type === 'assistant/message' && prior.seq === targetSeq) {
          activeSwipe = 0
        } else if (prior.type === 'tavern/swipe-added'
          && prior.data.targetSeq === targetSeq
          && prior.data.activate) {
          activeSwipe = prior.data.swipeIndex
        } else if (prior.type === 'tavern/swipe-selected' && prior.data.targetSeq === targetSeq) {
          activeSwipe = prior.data.swipeIndex
        }
      }
      if (activeSwipe !== undefined && swipeIndex !== activeSwipe) return new Map()
    }
    return new Map([[targetSeq, message]])
  },
}

/** 纯酒馆内建第一方消息投影集合。 */
export const tavernMessageProjections: readonly SessionMessageProjection[] = [
  tavernSwipeAddedProjection,
  tavernSwipeSelectedProjection,
  tavernMessageEditedProjection,
]

const BUILTIN_TAVERN_PROJECTIONS = new Map<SessionEventType, SessionMessageProjection>(
  tavernMessageProjections.map(projection => [projection.type, projection]),
)

/** 查找纯酒馆内建消息投影处理器。 */
export function findBuiltinTavernProjection(type: SessionEventType): SessionMessageProjection | undefined {
  return BUILTIN_TAVERN_PROJECTIONS.get(type)
}
