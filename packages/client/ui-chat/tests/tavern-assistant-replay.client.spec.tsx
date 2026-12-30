// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, isInaccessible, render, within } from '@testing-library/react'
import type { SessionLiveEventEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import { allowAllAccess, contextMenuHook, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createAssistantMessage, createTavernGreetingMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session/types'
import { AssistantNodeView } from '../src/client/chat/AssistantNodeView.tsx'
import { chatRenderKey } from '../src/client/chat/render-entry.ts'
import { TavernGreetingNodeView, type TavernFloorHost } from '../src/client/chat/TavernNodes.tsx'
import { TurnTailNodeView } from '../src/client/chat/TurnTailNodeView.tsx'
import type { ChatNode, ChatNodeKind } from '../src/client/contract/chat-nodes.ts'
import type { ChatNodeViewProps } from '../src/client/contract/slots.ts'
import type { ChatSnapshot } from '../src/client/contract/snapshot.ts'
import { assistantDefinition } from '../src/client/conversation-nodes/assistant.ts'
import { chatViewDefinition } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'
import { unknownFallbackDefinition } from '../src/client/conversation-nodes/fallback.ts'
import { messageDefinition } from '../src/client/conversation-nodes/message.ts'
import { processGroupDefinition } from '../src/client/conversation-nodes/process-groups.ts'
import { tavernCardDefinition, tavernGreetingDefinition, tavernOverlayDefinition } from '../src/client/conversation-nodes/tavern.ts'
import { turnProcessDefinition } from '../src/client/conversation-nodes/turn-process.ts'
import { turnTailDefinition } from '../src/client/conversation-nodes/turn-tail.ts'
import { zh } from '../src/client/locale.ts'
import { presentationPolicyFor } from '../src/client/presentation-policy.ts'
import { renderReasoningSlot, unusedImageLoader } from './reasoning-component-fixture.tsx'

afterEach(cleanup)

type Mode = 'replace' | 'apply'

function replay(mode: Mode, events: readonly SessionEvent[]) {
  const assembler = new ConversationNodeAssembler({
    entries: () => [
      messageDefinition, assistantDefinition, turnProcessDefinition, turnTailDefinition,
      tavernCardDefinition, tavernGreetingDefinition, tavernOverlayDefinition,
    ],
    fallbackEntry: () => unknownFallbackDefinition,
  }, { entries: () => [chatViewDefinition] }, {
    entries: () => [processGroupDefinition],
    forTarget: target => target === 'chat' ? processGroupDefinition : undefined,
  })
  const entries = events.map((event): SessionLiveEventEntry => ({ type: 'event', event }))
  assembler.replaceWindow(mode === 'replace' ? entries : [], false)
  assembler.activateTarget('chat')
  if (mode === 'apply') {
    for (const entry of entries) {
      assembler.append(entry)
      assembler.flush()
    }
  }
  const snapshot = assembler.get('chat')
  const groups = assembler.grouped('chat')
  if (!snapshot || !groups) throw new Error('缺少聊天快照或分组')
  const rows = groups.entries.flatMap(entry =>
    entry.kind === 'node' ? [entry] : groups.groupSource(entry.key).getSnapshot()?.members ?? [])
  const shown = snapshot.nodes.values().filter(node => node.visibility === 'visible')
  expect(shown.map(node => node.kind)).not.toContain('unknown')
  function visible<Kind extends ChatNodeKind>(kind: Kind) {
    const nodes = shown.filter((node): node is ChatNode<Kind> => node.kind === kind)
    expect(nodes).toHaveLength(1)
    return nodes[0]!
  }
  return { snapshot, rows, visible }
}

function unexpected(): never {
  throw new Error('回放不应调用会话写入或外部操作')
}

const tavernHost: TavernFloorHost = {
  sessionId: SessionId('tavern-replay'),
  actions: {
    bindCard: unexpected, selectSwipe: unexpected, regenerateSwipe: unexpected, continueMessage: unexpected,
    editMessage: unexpected, truncateToFloor: unexpected, forkAtSwipe: unexpected, importClassicChat: unexpected,
  },
  running: { getSnapshot: () => false, subscribe: () => () => {} },
  openSession: unexpected, openMvu: unexpected, openStudio: unexpected,
}

function nodeProps(snapshot: ChatSnapshot): Omit<ChatNodeViewProps<'assistant-step'>, 'node'> {
  return {
    sessionId: tavernHost.sessionId, t: makeTranslate(zh), ...allowAllAccess,
    useChat: select => select(snapshot), useTurnData: key => snapshot.timeline.turns.get(1)?.data.get(key),
    useContextMenu: contextMenuHook(), useDisclosure: () => ({ expanded: false, setExpanded: unexpected, toggle: unexpected }),
    useGroupAction: () => ({ current: null }), renderFactorySlot: () => null, loadImage: unusedImageLoader,
    useSession: unexpected, useProjection: unexpected, useConversation: unexpected, useInput: unexpected,
    useTrajectory: unexpected, usePanelInfo: unexpected, useSessions: unexpected, useSessionStatus: unexpected,
    useSessionRetainInfo: unexpected, useResource: unexpected, useWorkspaces: unexpected,
    inspectCall: undefined, openFile: unexpected, forkAt: unexpected,
    inputActions: {
      insertQuote: unexpected, captureInsertion: unexpected, insertText: unexpected, setDraft: unexpected,
      persistDraft: unexpected, addAttachments: unexpected, removeAttachment: unexpected, pruneAttachments: unexpected, submit: unexpected,
    },
  }
}

function reply(text: string) {
  return createAssistantMessage({ source: { provider: 'mock', model: 'mock' }, content: [{ type: 'text', text }] })
}

const firstStep = { turn: 1, step: 1 }
const nextStep = { turn: 2, step: 1 }
const targetSeq = SessionSeq(4)
const settled: SessionEvent[] = [
  { type: 'tavern/card-bound', seq: SessionSeq(0), time: 0,
    data: { cardId: 'inn', cardName: '客栈', greetings: [], initialGreetingIndex: 0 } },
  { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } },
  { type: 'step/start', seq: SessionSeq(2), time: 2, data: firstStep },
  { type: 'user/message', seq: SessionSeq(3), time: 3, surfaceOp: 'append',
    data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '谁在门外？' }] }) },
  { type: 'assistant/message', seq: targetSeq, time: 4, surfaceOp: 'append', data: {
    ...firstStep, stream: [],
    message: createAssistantMessage({
      source: { provider: 'mock', model: 'mock' },
      content: [{ type: 'reasoning', text: '确认来客身份' }, { type: 'text', text: '有人敲门。' }],
    }),
  } },
  { type: 'step/end', seq: SessionSeq(5), time: 5, data: firstStep },
  { type: 'turn/end', seq: SessionSeq(6), time: 6, data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'tavern/state-committed', seq: SessionSeq(7), time: 7,
    data: { targetSeq, turn: 1, swipeIndex: 0, summary: '信任上升', variables: { trust: 73 } } },
  { type: 'tavern/floor-speaker', seq: SessionSeq(8), time: 8,
    data: { targetSeq, swipeIndex: 0, cardId: 'lan', cardName: '阿岚' } },
  { type: 'tavern/message-edited', seq: SessionSeq(9), time: 9,
    data: { targetSeq, swipeIndex: 0, editor: 'user', message: reply('阿岚推开木门。') } },
  { type: 'tavern/posture-updated', seq: SessionSeq(10), time: 10, data: {
    targetSeq, swipeIndex: 0, summary: '门口的姿势', characters: [{ name: '阿岚', posture: '扶门站立' }], updatedAt: 10,
  } },
]

const regenerated: SessionEvent[] = [
  ...settled,
  { type: 'turn/start', seq: SessionSeq(11), time: 11, data: { turn: 2 } },
  { type: 'step/start', seq: SessionSeq(12), time: 12, data: nextStep },
  { type: 'tavern/swipe-added', seq: SessionSeq(13), time: 13,
    data: { ...nextStep, targetSeq, swipeIndex: 1, activate: true, message: reply('小满从窗边探头。') } },
  { type: 'step/end', seq: SessionSeq(14), time: 14, data: nextStep },
  { type: 'turn/end', seq: SessionSeq(15), time: 15, data: { turn: 2, reason: { kind: 'completed' } } },
  { type: 'tavern/floor-speaker', seq: SessionSeq(16), time: 16,
    data: { targetSeq, swipeIndex: 1, cardId: 'man', cardName: '小满' } },
]

const reselected: SessionEvent[] = [
  ...regenerated,
  { type: 'tavern/swipe-selected', seq: SessionSeq(17), time: 17,
    data: { targetSeq, swipeIndex: 0, message: reply('阿岚推开木门。') } },
]

function renderTurn(mode: Mode, events: readonly SessionEvent[]) {
  const { snapshot, rows, visible } = replay(mode, events)
  const assistant = visible('assistant-step')
  const tail = visible('turn-tail')
  const parts = rows.filter(row => row.key === assistant.key)
  expect(parts.map(row => row.groupPart)).toEqual(['reasoning', 'response'])
  expect(rows.filter(row => row.key === tail.key)).toHaveLength(1)
  const props = nodeProps(snapshot)
  const view = render(
    <>
      {parts.map(row => (
        <AssistantNodeView
          {...props} key={chatRenderKey(row)} node={assistant} groupPart={row.groupPart!}
          SessionProvider={({ children }) => children} usePresentation={select => select(presentationPolicyFor('standard'))}
          renderSlot={renderReasoningSlot} fileMentions={() => undefined} resolveFilePath={path => path}
        />
      ))}
      <TurnTailNodeView
        {...props} node={tail} tavernHost={tavernHost} SessionProvider={({ children }) => children}
        renderSlot={() => null} usePerformanceUsage={select => select('detailed')}
      />
    </>,
  )
  return { assistant: assistant.data, tail: tail.data, view }
}

function onlyElement(root: HTMLElement, selector: string) {
  const matches = root.querySelectorAll<HTMLElement>(selector)
  expect(matches, selector).toHaveLength(1)
  return matches[0]!
}

describe.each(['replace', 'apply'] as const)('酒馆助手楼层：%s', (mode) => {
  it.each([
    { name: '结算并编辑原分支', events: settled, active: 0, total: 1, body: '阿岚推开木门。', cardId: 'lan', cardName: '阿岚' },
    { name: '重新生成但尚未结算', events: regenerated, active: 1, total: 2, body: '小满从窗边探头。', cardId: 'man', cardName: '小满' },
    { name: '切回已结算的原分支', events: reselected, active: 0, total: 2, body: '阿岚推开木门。', cardId: 'lan', cardName: '阿岚' },
  ])('$name，推理、正文与尾栏分别归位', ({ events, active, total, body, cardId, cardName }) => {
    const { assistant, tail, view } = renderTurn(mode, events)
    const { container } = view
    expect(assistant.finalNode?.seq).toBe(4)
    expect(tail.seq).toBe(6)
    expect(tail.closing?.finalNode.seq).toBe(4)
    for (const floor of [assistant.tavernFloor, tail.tavernFloor]) {
      expect(floor).toMatchObject({
        targetSeq: 4, activeSwipe: active, totalSwipes: total, isEdited: active === 0, speaker: { cardId, cardName },
      })
      expect(floor?.mvuVariables).toEqual(active === 0 ? { trust: 73 } : undefined)
      expect(floor?.mvuSummary).toBe(active === 0 ? '信任上升' : undefined)
    }

    const reasoning = onlyElement(container, '[data-variant="think"]')
    expect(reasoning.closest('[data-tavern-floor-seq], [data-tavern-floor-body-seq]')).toBeNull()
    const anchor = onlyElement(container, '[data-tavern-floor-body-seq]')
    expect(isInaccessible(anchor)).toBe(false)
    expect(anchor.dataset.tavernFloorBodySeq).toBe('4')
    expect(anchor.dataset.tavernFloorSeq).toBe('4')
    const prose = onlyElement(container, '[data-tavern-prose]')
    expect(anchor.contains(prose)).toBe(true)
    expect(isInaccessible(prose)).toBe(false)
    expect(prose.textContent).toBe(body)
    const badge = onlyElement(container, '[data-tavern-floor-speaker]')
    expect(anchor.contains(badge)).toBe(true)
    expect(badge.dataset.tavernFloorSpeaker).toBe(cardId)
    expect(badge.textContent).toBe(cardName)
    expect(within(badge).getByRole('img', { name: cardName }).getAttribute('src')).toBe(`./api/tavern/cards/${cardId}/avatar`)

    const toolbar = onlyElement(container, '[data-turn-tail="1"] [data-tavern-floor]')
    expect(toolbar.dataset.tavernFloor).toBe('4')
    const tools = within(toolbar)
    expect(tools.getByText(`${active + 1} / ${total}`)).toBeDefined()
    expect(tools.queryByText(zh['tavern.edited']) !== null).toBe(active === 0)
    if (active === 0) {
      fireEvent.click(tools.getByRole('button', { name: /信任上升/u }))
      expect(tools.getByRole('cell', { name: '$.trust' })).toBeDefined()
      expect(tools.getByRole('cell', { name: '73' })).toBeDefined()
    } else {
      expect(toolbar.querySelector('[data-tavern-mvu-status]')).toBeNull()
    }
    fireEvent.click(tools.getByRole('button', { name: zh['tavern.edit'] }))
    expect(tools.getByRole('textbox')).toHaveProperty('value', body)
  })
})

const oldCard = { cardId: 'sun', cardName: '朝阳', greetings: ['晴天', '多云', '暴雨'], initialGreetingIndex: 1 }
const newCard = { cardId: 'moon', cardName: '月白', greetings: ['月上柳梢。', '{{char}}提灯而来。'], initialGreetingIndex: 1 }
const opening = { cardId: 'sun', cardName: '朝阳', greetingIndex: 1, greetingTotal: 3 }
const greetingSeq = SessionSeq(1)
const rebound: SessionEvent[] = [
  { type: 'tavern/card-bound', seq: SessionSeq(0), time: 0, data: oldCard },
  { type: 'tavern/greeting', seq: greetingSeq, time: 1, surfaceOp: 'append', data: {
    ...opening, message: createTavernGreetingMessage({ ...opening, content: [{ type: 'text', text: '多云' }] }),
  } },
  { type: 'tavern/message-edited', seq: SessionSeq(2), time: 2,
    data: { targetSeq: greetingSeq, swipeIndex: 1, editor: 'user', message: reply('云散了。') } },
  { type: 'tavern/card-bound', seq: SessionSeq(3), time: 3, data: newCard },
]

function selectGreeting(seq: number, swipeIndex: number): SessionEvent<'tavern/swipe-selected'> {
  const message = createTavernGreetingMessage({
    cardId: newCard.cardId, cardName: newCard.cardName, greetingIndex: swipeIndex, greetingTotal: newCard.greetings.length,
    content: [{ type: 'text', text: newCard.greetings[swipeIndex]! }],
  })
  return { type: 'tavern/swipe-selected', seq: SessionSeq(seq), time: seq, data: { targetSeq: greetingSeq, swipeIndex, message } }
}

const switched = [...rebound, selectGreeting(4, 1)]

describe.each(['replace', 'apply'] as const)('酒馆换卡与开场白：%s', (mode) => {
  it.each([
    { name: '仅绑定新卡，保留旧稿', events: rebound, id: 'sun', speaker: '朝阳', body: '云散了。', active: 1, total: 3, edited: true },
    { name: '重选同序号，清除旧稿', events: switched,
      id: 'moon', speaker: '月白', body: '月白提灯而来。', active: 1, total: 2, edited: false },
    { name: '改选新卡首条', events: [...switched, selectGreeting(5, 0)],
      id: 'moon', speaker: '月白', body: '月上柳梢。', active: 0, total: 2, edited: false },
  ])('$name', ({ events, id, speaker, body, active, total, edited }) => {
    const { snapshot, visible } = replay(mode, events)
    const node = visible('tavern-greeting')
    expect(node.data).toMatchObject({
      cardId: id, cardName: speaker, totalSwipes: total,
      tavernFloor: { targetSeq: 1, activeSwipe: active, totalSwipes: total, isEdited: edited },
    })
    if (id === 'moon') {
      expect(node.data.baseSwipes).toEqual({
        0: [{ kind: 'text', text: '月上柳梢。' }],
        1: [{ kind: 'text', text: '{{char}}提灯而来。' }],
      })
    }
    const view = render(<TavernGreetingNodeView {...nodeProps(snapshot)} node={node} tavernHost={tavernHost} />)
    const greeting = onlyElement(view.container, '[data-tavern-greeting]')
    expect(greeting.dataset.tavernGreeting).toBe(id)
    expect(greeting.dataset.tavernFloorSeq).toBe('1')
    expect(onlyElement(greeting, '[data-tavern-prose]').textContent).toBe(body)
    expect(view.getByRole('img', { name: speaker }).getAttribute('src')).toBe(`./api/tavern/cards/${id}/avatar`)
    expect(view.getByText(speaker)).toBeDefined()
    expect(view.getByText(`${active + 1} / ${total}`)).toBeDefined()
    expect(view.queryByText(zh['tavern.edited']) !== null).toBe(edited)
  })
})
