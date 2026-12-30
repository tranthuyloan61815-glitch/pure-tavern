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
 * 同时保留 `turn-stopping` 或后台结算追加在 `boundary` 之后、但归属于 `targetSeq <= boundary` 的同楼层
 * `tavern/floor-speaker` 与 `tavern/state-committed` 投影，使分叉子会话完整保留发言人与 MVU 状态。
 */
export function buildSwipeForkSeed(
  events: readonly SessionEvent[],
  boundary: SessionSeqType,
  swipeSelection?: TavernSwipeForkSelection,
): SessionEvent[] {
  const seed = buildForkSeed(events, boundary)
  const extra: SessionEvent[] = []
  let nextSeqNum = (seed.at(-1)?.seq ?? -1) + 1
  const time = seed.at(-1)?.time ?? Date.now()

  if (swipeSelection !== undefined) {
    extra.push({
      type: 'tavern/swipe-selected',
      seq: SessionSeq(nextSeqNum++),
      time,
      data: {
        targetSeq: swipeSelection.targetSeq,
        swipeIndex: swipeSelection.swipeIndex,
        message: swipeSelection.message,
      },
    })
  }

  const trailingSpeakers = new Map<number, SessionEvent<'tavern/floor-speaker'>>()
  const trailingCommits = new Map<number, SessionEvent<'tavern/state-committed'>>()
  for (let i = boundary + 1; i < events.length; i++) {
    const ev = events[i]
    if (ev === undefined) continue
    if (ev.type === 'tavern/floor-speaker' && ev.data.targetSeq <= boundary) {
      if (
        swipeSelection !== undefined
        && ev.data.targetSeq === swipeSelection.targetSeq
        && ev.data.swipeIndex !== undefined
        && ev.data.swipeIndex !== swipeSelection.swipeIndex
      ) {
        continue
      }
      trailingSpeakers.set(ev.data.targetSeq, ev)
    } else if (ev.type === 'tavern/state-committed' && ev.data.targetSeq <= boundary) {
      if (
        swipeSelection !== undefined
        && ev.data.targetSeq === swipeSelection.targetSeq
        && ev.data.swipeIndex !== undefined
        && ev.data.swipeIndex !== swipeSelection.swipeIndex
      ) {
        continue
      }
      trailingCommits.set(ev.data.targetSeq, ev)
    }
  }

  for (const ev of trailingSpeakers.values()) {
    extra.push({
      type: 'tavern/floor-speaker',
      seq: SessionSeq(nextSeqNum++),
      time,
      data: { ...ev.data },
    })
  }
  for (const ev of trailingCommits.values()) {
    extra.push({
      type: 'tavern/state-committed',
      seq: SessionSeq(nextSeqNum++),
      time,
      data: { ...ev.data },
    })
  }

  return extra.length === 0 ? seed : seed.concat(extra)
}
