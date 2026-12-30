import { readFileSync } from 'node:fs'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { KNOWN_SESSION_EVENT_TYPES, Session, SessionId, type SessionEvent } from '../src/index.ts'

describe('酒馆分支结算事件的持久化', () => {
  it.each([undefined, 0, 2])('JSON 回放保持姿势和候选项的分支归属：%s', (swipeIndex) => {
    const session = Session.create(SessionId('swipe-log'))
    const message = createAssistantMessage({
      content: [{ type: 'text', text: '她把手放在门把上。' }],
      source: { provider: 'mock', model: 'mock' },
    })
    const { seq: targetSeq } = session.append('assistant/message', {
      turn: 1, step: 1, stream: [], message,
    }, { surfaceOp: 'append' })
    const branch = swipeIndex === undefined ? {} : { swipeIndex }
    const posture = session.append('tavern/posture-updated', {
      targetSeq, ...branch, summary: '准备开门', characters: [], updatedAt: 1,
    })
    const candidates = session.append('tavern/candidates-ready', {
      targetSeq, ...branch, candidates: [{ id: '1', kind: 'action', text: '先敲门' }], guidance: '轻声', updatedAt: 2,
    })
    const seed = JSON.parse(JSON.stringify(session.snapshotEvents())) as SessionEvent[]
    const replay = Session.create(session.id, seed)
    expect(replay.eventAt(posture.seq)).toStrictEqual(posture)
    expect(replay.eventAt(candidates.seq)).toStrictEqual(candidates)
    expect(replay.deriveMessages()).toEqual([message])
  })

  it.each(['tavern/posture-updated', 'tavern/candidates-ready'])('生成目录将 %s 的分支索引标为可选', (type) => {
    expect(KNOWN_SESSION_EVENT_TYPES.has(type)).toBe(true)
    const catalog = readFileSync(new URL('../../../../docs/persistence-catalog.md', import.meta.url), 'utf8')
    const entry = catalog.split(`'${type}': {`)[1]?.split('```')[0]
    expect(entry).toContain('readonly swipeIndex?: number | undefined')
  })
})
