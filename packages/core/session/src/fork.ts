/**
 * 基于会话原始事件前缀构造分支种子与酒馆楼层回溯记录。
 * @module @deepseek-ai/dsh-session/fork
 */

import type { AssistantMessage } from '@deepseek-ai/dsh-llm'
import { openTurnClosers } from './repair.ts'
import { SessionSeq } from './types.ts'
import type { SessionEvent, SessionSeq as SessionSeqType } from './types.ts'

/** 围绕特定 Swipe 构造子分支时需要追记的候选分支选择信息。 */
export interface TavernSwipeForkSelection {
  /** 要锁定或切换激活分支的目标楼层序列号。 */
  readonly targetSeq: SessionSeqType
  /** 目标楼层激活的候选分支索引（从 0 开始）。 */
  readonly swipeIndex: number
  /** 该分支呈现的不可变助手消息。 */
  readonly message: AssistantMessage
}

/**
 * Copy an inclusive event prefix, mark its inherited cut, and close its open tail with forked results
 * and step/turn endings. Closed steps and turns are preserved unchanged.
 * The caller validates that the boundary is an existing contiguous event seq;
 * Session construction snapshots the borrowed events before publication.
 *
 * @param events - source log with contiguous seqs from zero.
 * @param boundary - inclusive source event seq the child inherits through.
 * @returns a new array retaining the source event objects, followed by synthetic
 *   closers outside the inherited prefix counted by `inheritedEventCount`.
 */
export function buildForkSeed(events: readonly SessionEvent[], boundary: SessionSeqType): SessionEvent[] {
  const prefix = events.slice(0, boundary + 1)
  prefix.push({
    type: 'session/end-seed', seq: SessionSeq(boundary + 1),
    // oxlint-disable-next-line typescript/no-non-null-assertion -- the caller validated this exact source event.
    time: events[boundary]!.time,
    data: { inherited: true },
  })
  return prefix.concat(openTurnClosers(prefix, { kind: 'forked' }))
}

/**
 * 判断两条相邻事件是否共同替换了原开场白的候选集合。
 * @param binding - 选择之前紧邻的事件。
 * @param selection - 开场白选择事件。
 * @returns 仅在重新绑卡并选中该卡指定开场白时返回真。
 */
export function isTavernGreetingRebind(
  binding: SessionEvent | undefined,
  selection: SessionEvent<'tavern/swipe-selected'>,
): binding is SessionEvent<'tavern/card-bound'> {
  const source = selection.data.message.source
  return binding?.type === 'tavern/card-bound' && binding.data.greetings.length > 0
    && binding.seq > selection.data.targetSeq && source.kind === 'tavern-greeting'
    && source.cardId === binding.data.cardId && selection.data.swipeIndex === binding.data.initialGreetingIndex
}

/**
 * 按原顺序保留属于前缀内楼层的追加记录。回溯仍可切换候选，不能像分支种子那样只补当前候选的最新状态。
 * @param tail - 从截断点开始的原始有序日志后缀。
 * @param retainedCount - 原样保留的前缀长度，也是重新编号的起点。
 * @returns 可直接接在前缀后的连续事件，保留原时间、楼层引用和候选索引。
 */
export function buildTavernRollbackTail(tail: readonly SessionEvent[], retainedCount: number): SessionEvent[] {
  const result: SessionEvent[] = []
  for (const [index, event] of tail.entries()) {
    switch (event.type) {
      case 'tavern/message-edited':
      case 'tavern/swipe-added':
      case 'tavern/swipe-selected':
      case 'tavern/floor-speaker':
      case 'tavern/state-committed':
      case 'tavern/posture-updated':
      case 'tavern/candidates-ready':
      case 'tavern/background-status':
        if (event.data.targetSeq >= retainedCount) continue
        if (event.type === 'tavern/swipe-selected') {
          const binding = tail[index - 1]
          if (isTavernGreetingRebind(binding, event)) {
            result.push({ ...binding, seq: SessionSeq(retainedCount + result.length) })
          }
        }
        result.push({ ...event, seq: SessionSeq(retainedCount + result.length) })
        break
      // 后续轮次、会话标记和不属于具体楼层的配置不随楼层回放。
      default:
        break
    }
  }
  return result
}

/**
 * 在原始事件前缀之后补回各楼层对应候选的最新编辑、发言人、变量与姿态。
 * @param events - 父会话的完整有序日志。
 * @param boundary - 子会话继承的最后一条事件序号。
 * @param swipeSelection - 指定楼层的候选，其他楼层使用截断时的激活候选。
 * @returns 包含继承标记、闭合事件与子会话独立投影的分支种子。
 */
export function buildSwipeForkSeed(
  events: readonly SessionEvent[],
  boundary: SessionSeqType,
  swipeSelection?: TavernSwipeForkSelection,
): SessionEvent[] {
  const seed = buildForkSeed(events, boundary)
  const time = seed.at(-1)?.time ?? Date.now()
  if (swipeSelection !== undefined) {
    seed.push({
      type: 'tavern/swipe-selected',
      seq: SessionSeq(seed.length),
      time,
      data: { ...swipeSelection },
    })
  }

  const atBoundary = new Map<SessionSeqType, number>()
  const laterSwipes = new Map<SessionSeqType, number>()
  const overlays = new Map<string, SessionEvent>()
  for (const event of events) {
    if (event.type === 'tavern/greeting' && event.seq <= boundary) {
      atBoundary.set(event.seq, event.data.greetingIndex)
    } else if (event.type === 'tavern/swipe-selected' || (event.type === 'tavern/swipe-added' && event.data.activate)) {
      const active = event.seq <= boundary ? atBoundary : laterSwipes
      if (event.data.targetSeq <= boundary) active.set(event.data.targetSeq, event.data.swipeIndex)
    }
    if (event.seq <= boundary) continue
    if (event.type !== 'tavern/message-edited' && event.type !== 'tavern/floor-speaker'
      && event.type !== 'tavern/state-committed' && event.type !== 'tavern/posture-updated') continue
    const { targetSeq } = event.data
    if (targetSeq > boundary) continue
    const initial = atBoundary.get(targetSeq) ?? 0
    const selected = swipeSelection?.targetSeq === targetSeq ? swipeSelection.swipeIndex : initial
    // 姿态等未记录候选索引的事件归属写入时的父会话候选，不能跟随后续选择漂移。
    const recorded = 'swipeIndex' in event.data ? event.data.swipeIndex : undefined
    const swipe = recorded ?? laterSwipes.get(targetSeq) ?? initial
    if (swipe !== selected) continue
    // 按最后一次写入的先后顺序回放，避免旧楼层的较新快照被覆盖。
    const key = `${event.type}:${targetSeq}`
    overlays.delete(key)
    overlays.set(key, event)
  }
  for (const event of overlays.values()) {
    seed.push({ ...event, seq: SessionSeq(seed.length), time })
  }
  return seed
}
