import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { buildTavernRollbackTail } from '@deepseek-ai/dsh-session/fork'

function reply(text: string) {
  return createAssistantMessage({ source: { provider: 'mock', model: 'mock' }, content: [{ type: 'text', text }] })
}

function player(text: string) {
  return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
}

describe('按楼层回溯酒馆事件', () => {
  it('跨轮交错的追加记录按原时间和顺序保留，删除楼层的序号即使被复用也不能再命中', () => {
    const session = Session.create(SessionId('rollback'))
    session.append('turn/start', { turn: 1 })
    const user = session.append('user/message', player('请进'), { surfaceOp: 'append' })
    const floor = session.append('assistant/message', {
      turn: 1, step: 1, message: reply('原文'), stream: [],
    }, { surfaceOp: 'append' })
    const end = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const cut = end.seq + 1
    const removed = session.append('user/message', player('删除'), { surfaceOp: 'append' })
    const overlay = (targetSeq: SessionSeq, text: string) => [
      session.append('tavern/message-edited', { targetSeq, editor: 'user', message: player(text) }),
      session.append('tavern/state-committed', { targetSeq, variables: { text } }),
      session.append('tavern/posture-updated', { targetSeq, summary: text, characters: [], updatedAt: 12 }),
      session.append('tavern/candidates-ready', { targetSeq, candidates: [{ id: text, kind: 'action', text }], updatedAt: 13 }),
      session.append('tavern/background-status', { targetSeq, task: 'candidates', status: 'done', updatedAt: 14 }),
    ]
    const kept = overlay(user.seq, '较早楼层的修订')
    overlay(removed.seq, '删除楼层的修订')
    const assistant = (targetSeq: SessionSeq, swipeIndex: number, text: string) => [
      session.append('tavern/swipe-added', { targetSeq, swipeIndex, message: reply(text), turn: 2, step: 1, activate: false }),
      session.append('tavern/swipe-selected', { targetSeq, swipeIndex, message: reply(text) }),
      session.append('tavern/message-edited', { targetSeq, swipeIndex, editor: 'user', message: reply(text + '修订') }),
      session.append('tavern/floor-speaker', { targetSeq, swipeIndex, cardId: text, cardName: text }),
      session.append('tavern/state-committed', { targetSeq, swipeIndex, variables: { text } }),
    ]
    session.append('turn/start', { turn: 2 })
    const later = session.append('assistant/message', {
      turn: 2, step: 1, message: reply('后文'), stream: [],
    }, { surfaceOp: 'append' })
    const first = assistant(floor.seq, 1, '甲')
    assistant(later.seq, 1, '删除')
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    session.append('tavern/player-updated', { userName: '后续配置', updatedAt: 15 })
    const second = assistant(floor.seq, 2, '乙')
    const original = session.ownEvents()
    const tail = buildTavernRollbackTail(original.slice(cut), cut)
    expect(tail).toEqual([...kept, ...first, ...second].map((event, index) => ({ ...event, seq: cut + index })))
    expect(original.every((event, index) => event.seq === index)).toBe(true)
    const restored = Session.create(SessionId('restored'), [...original.slice(0, cut), ...tail])
    expect(restored.deriveMessages().map(message => message.content)).toEqual([
      player('较早楼层的修订').content, reply('乙修订').content,
    ])
    expect(buildTavernRollbackTail(tail, cut)).toEqual(tail)
    expect(buildTavernRollbackTail(original, 0)).toEqual([])
  })

  it('切点恰好位于用户消息前后时，只在保留用户消息时带回它的编辑', () => {
    const earlier: SessionEvent = {
      type: 'user/message', seq: SessionSeq(0), time: 1, data: player('前楼'), surfaceOp: 'append',
    }
    const user: SessionEvent = {
      type: 'user/message', seq: SessionSeq(1), time: 2, data: player('本楼'), surfaceOp: 'append',
    }
    const events: SessionEvent[] = [earlier, user, {
      type: 'tavern/message-edited', seq: SessionSeq(2), time: 3,
      data: { targetSeq: user.seq, editor: 'user', message: player('本楼修订') },
    }, {
      type: 'tavern/message-edited', seq: SessionSeq(3), time: 4,
      data: { targetSeq: earlier.seq, editor: 'user', message: player('前楼修订') },
    }]
    for (const cut of [user.seq, user.seq + 1]) {
      const seed = [...events.slice(0, cut), ...buildTavernRollbackTail(events.slice(cut), cut)]
      const restored = Session.create(SessionId('user-rollback'), seed)
      expect(restored.deriveMessages().map(message => message.content)).toEqual(
        [player('前楼修订').content, player('本楼修订').content].slice(0, cut),
      )
    }
    expect(buildTavernRollbackTail([], events.length)).toEqual([])
  })
})
