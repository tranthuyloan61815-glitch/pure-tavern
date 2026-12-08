/**
 * Fork seed construction over an exact source-event prefix.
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
 * 基于既有事件前缀及激活 Swipe 选择构造纯酒馆分支种子。
 * 若传入 `swipeSelection`，在继承截断与开回合闭合之后追记一条由子分支持有的 `tavern/swipe-selected` 事件，
 * 使子分支从选定候选分支独立继续而不污染父分支历史。
 */
export function buildSwipeForkSeed(
  events: readonly SessionEvent[],
  boundary: SessionSeqType,
  swipeSelection?: TavernSwipeForkSelection,
): SessionEvent[] {
  const seed = buildForkSeed(events, boundary)
  if (swipeSelection === undefined) return seed
  const last = seed.at(-1)
  const nextSeq = SessionSeq(last === undefined ? 0 : last.seq + 1)
  const time = last?.time ?? Date.now()
  return seed.concat({
    type: 'tavern/swipe-selected',
    seq: nextSeq,
    time,
    data: {
      targetSeq: swipeSelection.targetSeq,
      swipeIndex: swipeSelection.swipeIndex,
      message: swipeSelection.message,
    },
  })
}
