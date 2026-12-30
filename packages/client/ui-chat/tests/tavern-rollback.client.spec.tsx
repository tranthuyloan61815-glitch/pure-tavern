// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createAssistantMessage, createTavernGreetingMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionLiveEventEntry, TavernClientActions } from '@deepseek-ai/dsh-api-session-controller/client'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { allowAllAccess, contextMenuHook, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session/types'
import { TavernGreetingNodeView, type TavernFloorHost } from '../src/client/chat/TavernNodes.tsx'
import { TurnTailNodeView } from '../src/client/chat/TurnTailNodeView.tsx'
import { UserMessageNodeView } from '../src/client/chat/MessageItem.tsx'
import type { ChatNode } from '../src/client/contract/chat-nodes.ts'
import type { ChatNodeViewProps } from '../src/client/contract/slots.ts'
import type { ChatSnapshot } from '../src/client/contract/snapshot.ts'
import { assistantDefinition } from '../src/client/conversation-nodes/assistant.ts'
import { chatViewDefinition } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'
import { messageDefinition } from '../src/client/conversation-nodes/message.ts'
import { tavernGreetingDefinition, tavernOverlayDefinition } from '../src/client/conversation-nodes/tavern.ts'
import { turnTailDefinition } from '../src/client/conversation-nodes/turn-tail.ts'
import { zh } from '../src/client/locale.ts'

afterEach(cleanup)

const sessionId = SessionId('rollback-ui')

function entry(event: SessionEvent): SessionLiveEventEntry {
  return { type: 'event', event }
}

function reply(text: string) {
  return createAssistantMessage({ source: { provider: 'mock', model: 'mock' }, content: [{ type: 'text', text }] })
}

function snapshotForRollback() {
  const assembler = new ConversationNodeAssembler({
    entries: () => [tavernGreetingDefinition, tavernOverlayDefinition, messageDefinition, assistantDefinition, turnTailDefinition],
    fallbackEntry: () => undefined,
  }, { entries: () => [chatViewDefinition] })
  const greeting = { cardId: 'keeper', cardName: '店主', greetingIndex: 0, greetingTotal: 2 }
  const step = { turn: 1, step: 1 }
  const targetSeq = SessionSeq(5)
  assembler.replaceWindow([
    entry({ type: 'tavern/greeting', seq: SessionSeq(1), time: 1, surfaceOp: 'append', data: {
      ...greeting, message: createTavernGreetingMessage({ ...greeting, content: [{ type: 'text', text: '欢迎' }] }),
    } }),
    entry({ type: 'turn/start', seq: SessionSeq(2), time: 2, data: { turn: 1 } }),
    entry({ type: 'step/start', seq: SessionSeq(3), time: 3, data: step }),
    entry({ type: 'user/message', seq: SessionSeq(4), time: 4, surfaceOp: 'append',
      data: createUserMessage({ content: [{ type: 'text', text: '请开门' }], source: { kind: 'user' } }) }),
    entry({ type: 'assistant/message', seq: targetSeq, time: 5, surfaceOp: 'append',
      data: { ...step, message: reply('原文'), stream: [] } }),
    entry({ type: 'step/end', seq: SessionSeq(6), time: 6, data: step }),
    entry({ type: 'turn/end', seq: SessionSeq(7), time: 7, data: { turn: 1, reason: { kind: 'completed' } } }),
    entry({ type: 'tavern/swipe-added', seq: SessionSeq(8), time: 8,
      data: { ...step, targetSeq, swipeIndex: 1, activate: true, message: reply('另一个候选') } }),
    entry({ type: 'tavern/message-edited', seq: SessionSeq(9), time: 9,
      data: { targetSeq, swipeIndex: 1, editor: 'user', message: reply('修订候选') } }),
    entry({ type: 'tavern/message-edited', seq: SessionSeq(10), time: 10,
      data: { targetSeq: SessionSeq(1), swipeIndex: 0, editor: 'user', message: reply('修订开场') } }),
  ], false)
  assembler.activateTarget('chat')
  return assembler.snapshot('chat') as ChatSnapshot
}

function unexpected(): never {
  throw new Error('回溯操作不应调用此接口')
}

function renderFloor(kind: 'user' | 'turn-tail' | 'tavern-greeting') {
  const snapshot = snapshotForRollback()
  const node = (snapshot.nodes.values() as readonly ChatNode[]).find(candidate => candidate.kind === kind)
  if (!node) throw new Error('聊天中缺少待回溯的楼层')
  const truncate = vi.fn<TavernClientActions['truncateToFloor']>(async request => ({
    ok: true, value: { generation: 1, retainedCount: request.retainedCount + 1 },
  }))
  const tavernHost: TavernFloorHost = {
    sessionId,
    actions: {
      truncateToFloor: truncate, bindCard: unexpected, selectSwipe: unexpected, regenerateSwipe: unexpected,
      continueMessage: unexpected, editMessage: unexpected, forkAtSwipe: unexpected, importClassicChat: unexpected,
    },
    running: { getSnapshot: () => false, subscribe: () => () => {} },
    openSession: unexpected, openMvu: unexpected, openStudio: unexpected,
  }
  const standard = {
    sessionId, useSession: unexpected, useProjection: unexpected, useConversation: unexpected, useInput: unexpected,
    useTrajectory: unexpected, usePanelInfo: unexpected, useSessions: unexpected,
    useSessionStatus: unexpected, useSessionRetainInfo: unexpected, useResource: unexpected, useWorkspaces: unexpected,
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    inputActions: {
      insertQuote: unexpected, captureInsertion: unexpected, insertText: unexpected, setDraft: unexpected,
      persistDraft: unexpected, addAttachments: unexpected, removeAttachment: unexpected, pruneAttachments: unexpected, submit: unexpected,
    },
  }
  const props: Omit<ChatNodeViewProps<'turn-tail'>, 'node'> = {
    ...standard, useChat: select => select(snapshot),
    t: makeTranslate(zh), inspectCall: undefined, openFile: unexpected, forkAt: unexpected,
    loadImage: Object.assign(async () => '', { peek: () => undefined }),
    renderFactorySlot: () => null, useTurnData: () => undefined, useGroupAction: () => ({ current: null }),
    useDisclosure: () => ({ expanded: false, setExpanded: unexpected, toggle: unexpected }),
  }
  const renderProps = { ...props, tavernHost }
  if (node.kind === 'turn-tail') {
    expect(node.data.tavernFloor).toMatchObject({ targetSeq: 5, activeSwipe: 1, isEdited: true })
    return { truncate, view: render(
      <TurnTailNodeView
        {...renderProps} node={node} SessionProvider={({ children }) => children}
        renderSlot={() => null} usePerformanceUsage={select => select('detailed')}
      />,
    ) }
  }
  if (node.kind === 'user') {
    return { truncate, view: render(<UserMessageNodeView {...renderProps} node={node} renderSlotChain={() => null} />) }
  }
  if (node.kind !== 'tavern-greeting') throw new Error('不支持的楼层')
  return { truncate, view: render(<TavernGreetingNodeView {...renderProps} node={node} />) }
}

describe('楼层回溯确认', () => {
  it.each([
    { kind: 'turn-tail', description: '助手保留到轮次结尾', retainedCount: 8 },
    { kind: 'tavern-greeting', description: '开场白保留到原消息', retainedCount: 2 },
    { kind: 'user', description: '用户从本轮开始删除', retainedCount: 2 },
  ] as const)('$description，追加的修订不能推移回溯位置', async ({ kind, retainedCount }) => {
    const { truncate, view } = renderFloor(kind)
    const action = kind === 'user' ? zh['tavern.rollbackBeforeUser'] : zh['tavern.rollbackHere']
    const prompt = kind === 'user' ? zh['tavern.rollbackTurnPrompt'] : zh['tavern.rollbackAfterPrompt']
    fireEvent.click(view.getByRole('button', { name: action }))
    expect(view.getByText(prompt)).toBeDefined()
    fireEvent.click(view.getByRole('button', { name: zh['tavern.cancel'] }))
    expect(truncate).not.toHaveBeenCalled()
    fireEvent.click(view.getByRole('button', { name: action }))
    await act(async () => { fireEvent.click(view.getByRole('button', { name: zh['tavern.confirm'] })) })
    expect(truncate).toHaveBeenCalledExactlyOnceWith({ sessionId, retainedCount, reactivate: true })
    expect(view.queryByText(prompt)).toBeNull()
  })
})
