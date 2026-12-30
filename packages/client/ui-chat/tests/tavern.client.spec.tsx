// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { SessionLiveEventEntry, TavernClientActions } from '@deepseek-ai/dsh-api-session-controller/client'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { allowAllAccess, contextMenuHook, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ChatConversationViewNode, ChatNode } from '../src/client/contract/chat-nodes.ts'
import type { ChatNodeViewProps } from '../src/client/contract/slots.ts'
import type { ChatNodeStore, ChatSnapshot } from '../src/client/contract/snapshot.ts'
import type { ChatPresentationPolicy } from '../src/client/presentation-policy.ts'
import { AssistantMarkdown } from '../src/client/chat/AssistantMarkdown.tsx'
import { AssistantNodeView } from '../src/client/chat/AssistantNodeView.tsx'
import { TavernCardBannerView, TavernFloorToolbar, TavernGreetingNodeView, type TavernFloorHost } from '../src/client/chat/TavernNodes.tsx'
import { UserMessageNodeView } from '../src/client/chat/MessageItem.tsx'
import { flattenMvuVariables, meterPercentForMvuRow, TavernMvuStatus } from '../src/client/chat/TavernMvuStatus.tsx'
import {
  TavernFloorProjector, tavernCardDefinition, tavernGreetingDefinition, tavernOverlayDefinition,
} from '../src/client/conversation-nodes/tavern.ts'
import { chatViewDefinition } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'
import { unknownFallbackDefinition } from '../src/client/conversation-nodes/fallback.ts'
import { messageDefinition } from '../src/client/conversation-nodes/message.ts'
import { zh } from '../src/client/locale.ts'
import { SessionSeq, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session/types'

afterEach(cleanup)

const NOOP_DISPOSE = (): void => {}
const EMPTY_LIST: readonly never[] = []
const UNUSED_HOOK = (): never => { throw new Error('unused slot runtime hook') }
const STANDARD_NODE_RUNTIME: GlobalStandardProps & SessionStandardProps = {
  sessionId: 'sess-1' as SessionId,
  useSession: UNUSED_HOOK,
  useProjection: UNUSED_HOOK,
  useConversation: UNUSED_HOOK,
  useInput: UNUSED_HOOK,
  useChat: UNUSED_HOOK,
  useTrajectory: UNUSED_HOOK,
  usePanelInfo: UNUSED_HOOK,
  useSessions: UNUSED_HOOK,
  useSessionStatus: UNUSED_HOOK,
  useSessionRetainInfo: UNUSED_HOOK,
  useResource: UNUSED_HOOK,
  useWorkspaces: UNUSED_HOOK,
  ...allowAllAccess,
  useContextMenu: contextMenuHook(),
  inputActions: {
    insertQuote: () => false,
    captureInsertion: UNUSED_HOOK,
    insertText: UNUSED_HOOK,
    setDraft: UNUSED_HOOK,
    persistDraft: UNUSED_HOOK,
    addAttachments: UNUSED_HOOK,
    removeAttachment: UNUSED_HOOK,
    pruneAttachments: UNUSED_HOOK,
    submit: UNUSED_HOOK,
  },
}
const DUMMY_USE_TURN_DATA: ChatNodeViewProps<'tavern-greeting'>['useTurnData'] = () => undefined
const DUMMY_USE_DISCLOSURE: ChatNodeViewProps<'tavern-greeting'>['useDisclosure'] = () => ({
  expanded: false,
  setExpanded: NOOP_DISPOSE,
  toggle: NOOP_DISPOSE,
})
const DUMMY_USE_GROUP_ACTION: ChatNodeViewProps<'tavern-greeting'>['useGroupAction'] = () => ({
  current: null,
})
const DUMMY_CONTEXT_MENU = contextMenuHook()
const DUMMY_USE_PRESENTATION = <S,>(selector: (policy: ChatPresentationPolicy) => S): S => selector({
  mode: 'standard',
  foldCompletedTurns: false,
  foldedReplies: 'all',
  stepGrouping: 'collapsed',
  liveProcessDetail: false,
  settledReasoningPreview: false,
  collapseTiming: 'completion',
})

function renderAssistantNode(node: ChatNode<'assistant-step'>, groupPart?: string) {
  const t = makeTranslate(zh)
  return render(
    <AssistantNodeView
      {...STANDARD_NODE_RUNTIME}
      SessionProvider={({ children }) => children}
      node={node}
      {...groupPart === undefined ? {} : { groupPart }}
      t={t}
      openFile={() => {}}
      inspectCall={undefined}
      forkAt={() => {}}
      resolveFilePath={path => path}
      loadImage={dummyLoadImage}
      renderFactorySlot={() => null}
      useTurnData={DUMMY_USE_TURN_DATA}
      useDisclosure={DUMMY_USE_DISCLOSURE}
      useGroupAction={DUMMY_USE_GROUP_ACTION}
      usePresentation={DUMMY_USE_PRESENTATION}
      renderSlot={() => null}
      fileMentions={() => undefined}
      useContextMenu={DUMMY_CONTEXT_MENU}
    />,
  )
}

function makeOverlayNode(seq: number, data: ChatNode<'tavern-overlay'>['data']): ChatNode<'tavern-overlay'> {
  return {
    key: `tavern-overlay:${String(seq)}`,
    kind: 'tavern-overlay',
    id: String(seq),
    target: 'chat',
    anchorSeq: seq,
    location: { kind: 'session' },
    visibility: 'hidden',
    data,
  }
}

function makeSpeakerStore(nodes: readonly ChatConversationViewNode[]): ChatNodeStore {
  const map = new Map(nodes.map(node => [node.key, node]))
  return {
    get: key => map.get(key),
    source: () => ({ getSnapshot: () => undefined, subscribe: () => NOOP_DISPOSE }),
    bottomSource: () => ({ getSnapshot: () => false, subscribe: () => NOOP_DISPOSE }),
    turnDataSource: () => ({ getSnapshot: () => EMPTY_LIST, subscribe: () => NOOP_DISPOSE }),
    processSource: () => ({ getSnapshot: () => undefined, subscribe: () => NOOP_DISPOSE }),
    values: () => EMPTY_LIST,
  }
}

function makeHost(overrides?: Partial<TavernClientActions>) {
  const ok = <T,>(value: T) => Promise.resolve({ ok: true as const, value })
  const selectSwipeSpy = vi.fn(() => ok({ seq: 5, swipeIndex: 1 }))
  const continueMessageSpy = vi.fn(() => ok({ accepted: true as const }))
  const editMessageSpy = vi.fn(() => ok({ seq: 6 }))
  const truncateToFloorSpy = vi.fn(() => ok({ generation: 2, retainedCount: 3 }))
  const actions: TavernClientActions = {
    bindCard: vi.fn(() => ok({ cardBoundSeq: 1, greetingSeq: 2 })),
    selectSwipe: selectSwipeSpy,
    regenerateSwipe: vi.fn(() => ok({ accepted: true as const, targetSeq: 2, swipeIndex: 2 })),
    continueMessage: continueMessageSpy,
    editMessage: editMessageSpy,
    truncateToFloor: truncateToFloorSpy,
    forkAtSwipe: vi.fn(() => ok({ sessionId: 'sess-fork' as SessionId })),
    importClassicChat: vi.fn(() => ok({ sessionId: 'sess-imp' as SessionId, importedCount: 3 })),
    ...overrides,
  }
  const openSession = vi.fn()
  const openMvu = vi.fn()
  const openStudio = vi.fn()
  const host: TavernFloorHost = {
    sessionId: 'sess-1' as SessionId,
    running: { getSnapshot: () => false, subscribe: () => NOOP_DISPOSE },
    actions,
    openSession,
    openMvu,
    openStudio,
  }
  return {
    host,
    selectSwipeSpy,
    continueMessageSpy,
    editMessageSpy,
    truncateToFloorSpy,
    openSession,
    openMvu,
    openStudio,
  }
}

const dummyLoadImage = Object.assign(
  async () => '',
  { peek: () => undefined },
)

function makeGreetingNode(): ChatNode<'tavern-greeting'> {
  return {
    key: 'tavern-greeting:2',
    kind: 'tavern-greeting',
    id: '2',
    target: 'chat',
    anchorSeq: 2,
    location: { kind: 'session' },
    visibility: 'visible',
    data: {
      targetSeq: 2,
      time: 1_700_000_000_000,
      cardId: 'alice',
      cardName: 'Alice',
      blocks: [{ kind: 'text', text: '欢迎来到纯酒馆！' }],
      baseSwipes: {
        0: [{ kind: 'text', text: '欢迎来到纯酒馆！' }],
        1: [{ kind: 'text', text: '第二版开场白。' }],
      },
      initialSwipe: 0,
      totalSwipes: 2,
      tavernFloor: {
        targetSeq: 2,
        activeSwipe: 0,
        totalSwipes: 2,
        isEdited: false,
        mvuSummary: '好感度 +1',
        mvuVariables: { affection: 1 },
      },
    },
  }
}

function entry(seq: number, type: string, data: object): SessionLiveEventEntry {
  const event = { type, data, seq: SessionSeq(seq), time: seq, ...(type === 'user/message' ? { surfaceOp: 'append' } : {}) }
  return { type: 'event', event: event as SessionEvent }
}

function chatWindow(initial: readonly SessionLiveEventEntry[]) {
  const assembler = new ConversationNodeAssembler({
    entries: () => [tavernCardDefinition, tavernGreetingDefinition, tavernOverlayDefinition, messageDefinition],
    fallbackEntry: () => unknownFallbackDefinition,
  }, { entries: () => [chatViewDefinition] })
  assembler.replaceWindow(initial, false)
  assembler.activateTarget('chat')
  const nodes = () => (assembler.snapshot('chat') as ChatSnapshot).nodes.values() as readonly ChatNode[]
  return {
    append: (item: SessionLiveEventEntry) => {
      assembler.append(item)
      assembler.flush()
    },
    nodes,
    greeting: () => nodes().find((n): n is ChatNode<'tavern-greeting'> => n.kind === 'tavern-greeting')!,
  }
}

describe('酒馆会话回放与增量更新', () => {
  const message = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] })
  const opening = [
    entry(1, 'tavern/card-bound', { cardId: 'a', cardName: '甲', greetings: ['甲一', '甲二', '甲三'] }),
    entry(2, 'tavern/greeting', {
      cardId: 'a', cardName: '甲', greetingIndex: 0, greetingTotal: 3, message: message('甲一'),
    }),
  ]
  const edited = [
    ...opening,
    entry(3, 'tavern/swipe-added', { targetSeq: 2, swipeIndex: 3, activate: false, message: message('旧分支') }),
    entry(4, 'tavern/message-edited', { targetSeq: 2, message: message('全局旧稿') }),
    entry(5, 'tavern/message-edited', { targetSeq: 2, swipeIndex: 0, message: message('甲的编辑') }),
  ]
  const bind = entry(6, 'tavern/card-bound', { cardId: 'b', cardName: '乙', greetings: ['乙一'] })
  const select = entry(7, 'tavern/swipe-selected', { targetSeq: 2, swipeIndex: 0, message: message('乙一') })

  it.each(['replace', 'apply'])('%s 换卡并重选开场后仅保留新卡的开场白和后续编辑', (mode) => {
    const chat = chatWindow(mode === 'replace' ? [...edited, bind, select] : edited)
    if (mode === 'apply') {
      chat.append(bind)
      expect(chat.greeting().data.blocks).toEqual([{ kind: 'text', text: '甲的编辑' }])
      chat.append(select)
    }
    const node = chat.greeting()
    const blocks = [{ kind: 'text', text: '乙一' }]
    expect(node.data).toMatchObject({
      cardId: 'b', cardName: '乙', blocks, totalSwipes: 1,
      tavernFloor: { targetSeq: 2, activeSwipe: 0, totalSwipes: 1, isEdited: false },
    })
    expect(node.data.baseSwipes).toEqual({ 0: blocks })
    const view = render(
      <TavernGreetingNodeView
        {...STANDARD_NODE_RUNTIME} node={node} t={makeTranslate(zh)} tavernHost={makeHost().host}
        openFile={vi.fn()} inspectCall={undefined} forkAt={vi.fn()} loadImage={dummyLoadImage}
        renderFactorySlot={() => null} useTurnData={DUMMY_USE_TURN_DATA}
        useDisclosure={DUMMY_USE_DISCLOSURE} useGroupAction={DUMMY_USE_GROUP_ACTION}
      />,
    )
    expect(view.getByText('乙')).toBeDefined()
    expect(view.getByText('1 / 1')).toBeDefined()
    chat.append(entry(8, 'tavern/message-edited', { targetSeq: 2, swipeIndex: 0, message: message('乙的新稿') }))
    expect(chat.greeting().data.blocks).toEqual([{ kind: 'text', text: '乙的新稿' }])
  })

  it('仅绑定卡片而未重选开场时保留原卡、编辑和额外分支', () => {
    const chat = chatWindow([...edited, bind])
    expect(chat.greeting().data).toMatchObject({
      cardId: 'a', cardName: '甲', blocks: [{ text: '甲的编辑' }], tavernFloor: { isEdited: true, totalSwipes: 4 },
    })
  })

  it('再次绑定但不重选开场时，保留上次选中的卡及其后续编辑', () => {
    const chat = chatWindow([
      ...edited, bind, select,
      entry(8, 'tavern/message-edited', { targetSeq: 2, swipeIndex: 0, message: message('乙的新稿') }),
      entry(9, 'tavern/card-bound', { cardId: 'c', cardName: '丙', greetings: ['丙一', '丙二'] }),
    ])
    expect(chat.greeting().data).toMatchObject({
      cardId: 'b', cardName: '乙', blocks: [{ text: '乙的新稿' }], tavernFloor: { isEdited: true, totalSwipes: 1 },
    })
  })

  it('未结算分支可回退到不指定分支的旧版楼层状态', () => {
    const chat = chatWindow([
      ...opening,
      entry(3, 'tavern/state-committed', { targetSeq: 2, variables: { hp: 90 }, summary: '楼层状态' }),
      entry(4, 'tavern/state-committed', { targetSeq: 2, swipeIndex: 0, variables: { hp: 80 }, summary: '分支状态' }),
      entry(5, 'tavern/swipe-selected', { targetSeq: 2, swipeIndex: 1, message: message('甲二') }),
    ])
    expect(chat.greeting().data.tavernFloor).toMatchObject({ mvuVariables: { hp: 90 }, mvuSummary: '楼层状态' })
  })

  it.each(['replace', 'apply'])('%s 未结算分支不继承其他分支的变量和摘要', (mode) => {
    const events = [
      entry(3, 'tavern/state-committed', { targetSeq: 2, swipeIndex: 0, variables: { hp: 80 }, summary: '甲状态' }),
      entry(4, 'tavern/swipe-added', { targetSeq: 2, swipeIndex: 1, activate: true, message: message('甲二') }),
      entry(5, 'tavern/state-committed', { targetSeq: 2, swipeIndex: 1, variables: { hp: 60 }, summary: '乙状态' }),
      entry(6, 'tavern/swipe-selected', { targetSeq: 2, swipeIndex: 0, message: message('甲一') }),
    ]
    const chat = chatWindow(opening)
    const floors = events.map((item, index) => {
      if (mode === 'replace') return chatWindow([...opening, ...events.slice(0, index + 1)]).greeting().data.tavernFloor
      chat.append(item)
      return chat.greeting().data.tavernFloor
    })
    expect(floors.map(f => [f.activeSwipe, f.mvuVariables, f.mvuSummary])).toEqual([
      [0, { hp: 80 }, '甲状态'], [1, undefined, undefined], [1, { hp: 60 }, '乙状态'], [0, { hp: 80 }, '甲状态'],
    ])
  })

  it('导入玩家消息显示玩家工具栏，运行时与时间提示仍为上下文', () => {
    const chat = chatWindow(['tavern-import', 'runtime-context', 'time-context'].map((kind, index) =>
      entry(index + 1, 'user/message', {
        id: kind, role: 'user', source: { kind }, content: [{ type: 'text', text: '玩家发言' }],
      })))
    const nodes = chat.nodes()
    expect(nodes.map(n => n.kind)).toEqual(['user', 'context', 'context'])
    const user = nodes.find((n): n is ChatNode<'user'> => n.kind === 'user')!
    const view = render(
      <UserMessageNodeView
        {...STANDARD_NODE_RUNTIME} node={user} t={makeTranslate(zh)} tavernHost={makeHost().host}
        openFile={vi.fn()} inspectCall={undefined} forkAt={vi.fn()} loadImage={dummyLoadImage}
        renderFactorySlot={() => null} renderSlotChain={() => null} useTurnData={DUMMY_USE_TURN_DATA}
        useDisclosure={DUMMY_USE_DISCLOSURE} useGroupAction={DUMMY_USE_GROUP_ACTION}
      />,
    )
    fireEvent.click(view.getByText(zh['tavern.edit']))
    expect(view.getByDisplayValue('玩家发言')).toBeDefined()
  })
})

describe('Pure Tavern ui-chat components & projector', () => {
  it('行内编辑期间锁定切换和重生成，外部切换分支后不能提交旧草稿', () => {
    const { host, editMessageSpy } = makeHost()
    const toolbar = (activeSwipe: number) => (
      <TavernFloorToolbar
        host={host} t={makeTranslate(zh)} role="assistant" text="原文" rollbackRetainedCount={3}
        floor={{ targetSeq: 2, activeSwipe, totalSwipes: 3, isEdited: false }}
      />
    )
    const view = render(toolbar(1))
    fireEvent.click(view.getByText(zh['tavern.edit']))
    fireEvent.change(view.getByRole('textbox'), { target: { value: '旧草稿' } })
    for (const label of ['‹', '›', zh['tavern.regenerate']]) {
      expect.soft((view.getByText(label) as HTMLButtonElement).disabled).toBe(true)
    }
    view.rerender(toolbar(2))
    const save = view.queryByText(zh['tavern.save'])
    if (save) fireEvent.click(save)
    expect(editMessageSpy).not.toHaveBeenCalled()
    expect(view.queryByDisplayValue('旧草稿')).toBeNull()
  })

  it('同一回复分为推理与正文行时仅正文提供楼层锚点', () => {
    const node: ChatNode<'assistant-step'> = {
      key: 'assistant:25', kind: 'assistant-step', id: '25', target: 'chat',
      anchorSeq: 25, location: { kind: 'session' }, visibility: 'visible',
      data: {
        status: 'settled', turn: 1, step: 1, time: 25, tavernHideReasoning: true,
        blocks: [{ kind: 'reasoning', text: '推理' }, { kind: 'text', text: '正文' }],
        tavernFloor: { targetSeq: 25, activeSwipe: 0, totalSwipes: 1, isEdited: false },
      },
    }
    const reasoning = renderAssistantNode(node, 'reasoning')
    const body = renderAssistantNode(node, 'response')
    expect(reasoning.container.querySelector('[data-tavern-floor-seq], [data-tavern-floor-body-seq]')).toBeNull()
    expect(body.container.querySelector('[data-tavern-floor-seq="25"][data-tavern-floor-body-seq="25"]')?.textContent).toContain('正文')
  })

  it('folds tavern/floor-speaker events onto assistant-step and turn-tail with per-swipe attribution', () => {
    const projector = new TavernFloorProjector()
    const speakerMatch = (seq: number, time: number, data: {
      readonly targetSeq: number
      readonly swipeIndex?: number
      readonly cardId: string
      readonly cardName: string
    }) => ({
      event: {
        type: 'tavern/floor-speaker' as const,
        seq: SessionSeq(seq),
        time,
        data: {
          ...data,
          targetSeq: SessionSeq(data.targetSeq),
        },
      },
      role: 'start' as const,
      location: { kind: 'session' as const },
    })
    const match0 = speakerMatch(30, 30, { targetSeq: 25, swipeIndex: 0, cardId: 'alice', cardName: 'Alice' })
    const match1 = speakerMatch(31, 31, { targetSeq: 25, swipeIndex: 1, cardId: 'bob', cardName: 'Bob' })
    const definition = tavernOverlayDefinition
    const state0 = definition.start({} as never, match0, {} as never)
    const state1 = definition.update({ state: state0 } as never, match1)
    expect(state0.speakerBySwipe[0]).toEqual({ cardId: 'alice', cardName: 'Alice' })
    expect(state0.latestSpeaker).toEqual({ cardId: 'alice', cardName: 'Alice' })
    expect(state1.speakerBySwipe[1]).toEqual({ cardId: 'bob', cardName: 'Bob' })
    expect(state1.latestSpeaker).toEqual({ cardId: 'bob', cardName: 'Bob' })

    const assistant: ChatNode<'assistant-step'> = {
      key: 'assistant:25',
      kind: 'assistant-step',
      id: '25',
      target: 'chat',
      anchorSeq: 25,
      location: { kind: 'session' },
      visibility: 'visible',
      data: {
        status: 'settled',
        turn: 1,
        step: 1,
        time: 25,
        blocks: [{ kind: 'text', text: '第一段' }],
        finalNode: { seq: 25, time: 25, kind: 'assistant', turn: 1, step: 1, blocks: [] } as never,
      },
    }
    const tail: ChatNode<'turn-tail'> = {
      key: 'turn-tail:1',
      kind: 'turn-tail',
      id: '1',
      target: 'chat',
      anchorSeq: 25.5,
      location: { kind: 'session' },
      visibility: 'visible',
      data: {
        turn: 1,
        seq: 25,
        time: 26,
        closing: {
          ...assistant.data,
          finalNode: assistant.data.finalNode!,
        },
        branchUnavailable: false,
      },
    }
    const overlay0 = makeOverlayNode(25, {
      targetSeq: 25,
      swipes: {},
      editsBySwipe: {},
      mvuSummaryBySwipe: {},
      mvuVarsBySwipe: {},
      speakerBySwipe: state0.speakerBySwipe,
      latestSpeaker: state0.latestSpeaker,
    })
    const overlay1 = makeOverlayNode(25, {
      targetSeq: 25,
      swipes: {},
      activeSwipe: 1,
      editsBySwipe: {},
      mvuSummaryBySwipe: {},
      mvuVarsBySwipe: {},
      speakerBySwipe: state1.speakerBySwipe,
      latestSpeaker: state1.latestSpeaker,
    })
    const projected0 = projector.replace([assistant, tail, overlay0])
    expect((projected0.find(n => n.key === 'assistant:25') as ChatNode<'assistant-step'>).data.tavernFloor?.speaker)
      .toEqual({ cardId: 'alice', cardName: 'Alice' })
    expect((projected0.find(n => n.key === 'turn-tail:1') as ChatNode<'turn-tail'>).data.tavernFloor?.speaker)
      .toEqual({ cardId: 'alice', cardName: 'Alice' })

    const projected1 = projector.apply([overlay1], makeSpeakerStore(projected0))
    expect((projected1.find(n => n.key === 'assistant:25') as ChatNode<'assistant-step'>).data.tavernFloor?.speaker)
      .toEqual({ cardId: 'bob', cardName: 'Bob' })
    expect((projected1.find(n => n.key === 'turn-tail:1') as ChatNode<'turn-tail'>).data.tavernFloor?.speaker)
      .toEqual({ cardId: 'bob', cardName: 'Bob' })
  })

  it('renders floor seq and speaker badge on AssistantNodeView only when speaker metadata is present', () => {
    const base: ChatNode<'assistant-step'> = {
      key: 'assistant:25',
      kind: 'assistant-step',
      id: '25',
      target: 'chat',
      anchorSeq: 25,
      location: { kind: 'session' },
      visibility: 'visible',
      data: {
        status: 'settled',
        turn: 1,
        step: 1,
        time: 25,
        blocks: [{ kind: 'text', text: '夜色渐深。' }],
      },
    }
    const withSpeaker: ChatNode<'assistant-step'> = {
      ...base,
      data: {
        ...base.data,
        tavernFloor: {
          targetSeq: 25,
          activeSwipe: 1,
          totalSwipes: 2,
          isEdited: false,
          speaker: { cardId: 'card-bob', cardName: 'Bob' },
        },
      },
    }
    const view = renderAssistantNode(withSpeaker)
    expect(view.container.querySelector('[data-tavern-floor-seq="25"]')).not.toBeNull()
    const header = view.container.querySelector('[data-tavern-floor-speaker="card-bob"]')
    expect(header).not.toBeNull()
    expect(header?.textContent).toContain('Bob')
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe('./api/tavern/cards/card-bob/avatar')
    expect(view.container.textContent).toContain('夜色渐深。')

    view.unmount()
    const plain = renderAssistantNode(base)
    expect(plain.container.querySelector('[data-tavern-floor-seq]')).toBeNull()
    expect(plain.container.querySelector('[data-tavern-floor-speaker]')).toBeNull()
  })

  it('projects swipe, edit, and MVU overlays onto tavern-greeting cleanly', () => {
    const projector = new TavernFloorProjector()
    const greeting = makeGreetingNode()
    const overlay: ChatNode<'tavern-overlay'> = {
      key: 'tavern-overlay:2',
      kind: 'tavern-overlay',
      id: '2',
      target: 'chat',
      anchorSeq: 6,
      location: { kind: 'session' },
      visibility: 'hidden',
      data: {
        targetSeq: 2,
        swipes: { 1: [{ kind: 'text', text: '新分支内容' }] },
        activeSwipe: 1,
        editsBySwipe: { 1: [{ kind: 'text', text: '编辑后的分支内容' }] },
        mvuSummaryBySwipe: { 1: '体力 90' },
        mvuVarsBySwipe: { 1: { hp: 90 } },
        speakerBySwipe: {},
      },
    }
    const storeMap = new Map<string, ChatConversationViewNode>([[greeting.key, greeting]])
    const store: ChatNodeStore = {
      get: key => storeMap.get(key),
      source: () => ({ getSnapshot: () => undefined, subscribe: () => NOOP_DISPOSE }),
      bottomSource: () => ({ getSnapshot: () => false, subscribe: () => NOOP_DISPOSE }),
      turnDataSource: () => ({ getSnapshot: () => EMPTY_LIST, subscribe: () => NOOP_DISPOSE }),
      processSource: () => ({ getSnapshot: () => undefined, subscribe: () => NOOP_DISPOSE }),
      values: () => EMPTY_LIST,
    }

    projector.replace([greeting])
    const updated = projector.apply([overlay], store)
    const nextGreeting = updated.find(n => n.kind === 'tavern-greeting') as ChatNode<'tavern-greeting'>
    expect(nextGreeting).toBeDefined()
    expect(nextGreeting.data.blocks).toEqual([{ kind: 'text', text: '编辑后的分支内容' }])
    expect(nextGreeting.data.tavernFloor.activeSwipe).toBe(1)
    expect(nextGreeting.data.tavernFloor.isEdited).toBe(true)
    expect(nextGreeting.data.tavernFloor.mvuSummary).toBe('体力 90')
  })

  it('renders greeting toolbar actions: swipe switch, edit, in-flow MVU state panel, and two-step rollback', async () => {
    const t = makeTranslate(zh)
    const {
      host,
      selectSwipeSpy,
      continueMessageSpy,
      editMessageSpy,
      truncateToFloorSpy,
    } = makeHost()
    const node = makeGreetingNode()

    const view = render(
      <TavernGreetingNodeView
        {...STANDARD_NODE_RUNTIME}
        node={node}
        t={t}
        openFile={() => {}}
        inspectCall={undefined}
        forkAt={() => {}}
        loadImage={dummyLoadImage}
        renderFactorySlot={() => null}
        useTurnData={DUMMY_USE_TURN_DATA}
        useDisclosure={DUMMY_USE_DISCLOSURE}
        useGroupAction={DUMMY_USE_GROUP_ACTION}
        tavernHost={host}
      />,
    )

    expect(view.getByText('Alice')).toBeDefined()
    expect(view.getByText('1 / 2')).toBeDefined()

    // 1. 切换至下一 Swipe
    await act(async () => { fireEvent.click(view.getByTitle('下一分支')) })
    expect(selectSwipeSpy).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      targetSeq: 2,
      swipeIndex: 1,
    })

    // 2. 从开场白开始生成首轮回复
    await act(async () => { fireEvent.click(view.getByText('从此开场开始对话')) })
    expect(continueMessageSpy).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      targetSeq: 2,
      swipeIndex: 0,
      replyAsNewTurn: true,
    })

    // 3. 正文流内 MVU 状态条默认折叠为单行摘要胶囊（详表置顶于右侧酒馆状态栏），点击胶囊仍可按需展开
    expect(view.getByText('状态 · 本轮结算')).toBeDefined()
    expect(view.getByText('好感度 +1')).toBeDefined()
    const mvuSummaryPill = view.container.querySelector('[data-tavern-mvu-summary]') as HTMLButtonElement
    expect(mvuSummaryPill.getAttribute('aria-expanded')).toBe('false')
    expect(view.container.querySelector('[data-tavern-mvu-drawer]')).toBeNull()
    fireEvent.click(mvuSummaryPill)
    expect(mvuSummaryPill.getAttribute('aria-expanded')).toBe('true')
    expect(view.getByText('变量路径')).toBeDefined()
    expect(view.getByText('当前值')).toBeDefined()
    expect(view.getByText('$.affection')).toBeDefined()
    expect(view.getByText('1')).toBeDefined()

    // 4. 原地编辑并保存
    fireEvent.click(view.getByText('编辑'))
    const box = view.container.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '修订后的开场白' } })
    await act(async () => { fireEvent.click(view.getByText('保存')) })
    expect(editMessageSpy).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      targetSeq: 2,
      text: '修订后的开场白',
      editor: 'assistant',
      swipeIndex: 0,
    })

    // 5. 两段式确认物理截断：首次点击不直接截断，确认后调用 truncateToFloor
    fireEvent.click(view.getByText('回溯至此'))
    expect(truncateToFloorSpy).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(view.getByText('确认')) })
    expect(truncateToFloorSpy).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      retainedCount: 3,
      reactivate: true,
    })
  })

  it('opens studio from TavernCardBannerView', () => {
    const t = makeTranslate(zh)
    const { host, openStudio } = makeHost()
    const cardNode: ChatNode<'tavern-card'> = {
      key: 'tavern-card:1',
      kind: 'tavern-card',
      id: '1',
      target: 'chat',
      anchorSeq: 1,
      location: { kind: 'session' },
      visibility: 'visible',
      data: {
        seq: 1,
        time: 1_700_000_000_000,
        cardId: 'alice',
        cardName: 'Alice',
        greetings: ['hi'],
        presetId: 'novel-pro',
      },
    }
    const view = render(
      <TavernCardBannerView
        {...STANDARD_NODE_RUNTIME}
        node={cardNode}
        t={t}
        openFile={() => {}}
        inspectCall={undefined}
        forkAt={() => {}}
        loadImage={dummyLoadImage}
        renderFactorySlot={() => null}
        useTurnData={DUMMY_USE_TURN_DATA}
        useDisclosure={DUMMY_USE_DISCLOSURE}
        useGroupAction={DUMMY_USE_GROUP_ACTION}
        tavernHost={host}
      />,
    )
    fireEvent.click(view.getByText('工作室 / 设定'))
    expect(openStudio).toHaveBeenCalledWith('sess-1')
  })

  it('sanitizes rich tavern HTML while isolating fenced code blocks', () => {
    const t = makeTranslate(zh)
    const view = render(
      <AssistantMarkdown
        blocks={[
          {
            kind: 'text',
            text: '<details open><summary>状态</summary><div onclick="alert(1)">HP: 100<script>evil()</script></div></details>',
          },
        ]}
        streaming={false}
        loadImage={dummyLoadImage}
        useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
        useGroupAction={() => ({ current: null })}
        usePresentation={s => s({
          mode: 'standard',
          foldCompletedTurns: false,
          foldedReplies: 'all',
          stepGrouping: 'collapsed',
          liveProcessDetail: false,
          settledReasoningPreview: false,
          collapseTiming: 'completion',
        })}
        renderSlot={() => null}
        t={t}
      />,
    )
    const html = view.container.innerHTML
    expect(html).toContain('<details')
    expect(html).toContain('HP: 100')
    expect(html).not.toContain('<script')
    expect(html).not.toContain('onclick')
    fireEvent.click(view.getByText('Markdown 原文'))
    expect(view.getByText('富文本视图')).toBeDefined()
  })

  it('多段正文分段显示在酒馆状态栏上方，并保留卡片的局部样式', () => {
    const t = makeTranslate(zh)
    const view = render(
      <AssistantMarkdown
        blocks={[
          {
            kind: 'text',
            text: [
              '<style>.txt{color:#a2436b;font-style:italic}</style>',
              '第一段描写人物微动作。',
              '',
              '第二段描写房间光线与暖气声音。',
              '',
              '<span class="txt">“低声开口的一句。”</span> 她轻轻咬住下唇。',
              '',
              '<div id="chat-ui-ruka8x2z"><details><summary>酒馆日志</summary>'
              + '<div class="content-box"><div class="tk-r">阶段：<span>⭐☆☆☆☆</span></div></div></details></div>',
            ].join('\n'),
          },
        ]}
        streaming={false}
        loadImage={dummyLoadImage}
        useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
        useGroupAction={() => ({ current: null })}
        usePresentation={s => s({
          mode: 'standard',
          foldCompletedTurns: false,
          foldedReplies: 'all',
          stepGrouping: 'collapsed',
          liveProcessDetail: false,
          settledReasoningPreview: false,
          collapseTiming: 'completion',
        })}
        renderSlot={() => null}
        t={t}
      />,
    )
    const paragraphs = [...view.container.querySelectorAll('p')].map(p => p.textContent)
    expect(paragraphs.length).toBeGreaterThanOrEqual(3)
    expect(paragraphs[0]).toContain('第一段描写人物微动作')
    expect(paragraphs[1]).toContain('第二段描写房间光线与暖气声音')
    expect(paragraphs[2]).toContain('低声开口的一句')
    const styleEl = view.container.querySelector('style')
    expect(styleEl?.textContent).toContain('.txt')
    expect(styleEl?.textContent).toContain('dsh-tv-')
    expect(view.container.querySelector('#chat-ui-ruka8x2z summary')?.textContent).toBe('酒馆日志')
    expect(view.container.querySelector('#chat-ui-ruka8x2z .content-box .tk-r')?.textContent).toContain('⭐☆☆☆☆')
  })

  it('flattens a committed variable tree into scalar rows and renders the in-flow MVU panel', () => {
    const t = makeTranslate(zh)
    expect(flattenMvuVariables({ affection: 42, scene: { time: 'Thu', rain: true }, inventory: ['旧信'] })).toEqual([
      { path: '$.affection', value: '42' },
      { path: '$.scene.time', value: '"Thu"' },
      { path: '$.scene.rain', value: 'true' },
      { path: '$.inventory', value: '["旧信"]' },
    ])

    // Nothing committed on this branch means no chrome at all.
    const blank = render(<TavernMvuStatus t={t} />)
    expect(blank.container.querySelector('[data-tavern-mvu-status]')).toBeNull()

    // A summary alone renders the line without a variable table.
    const summaryOnly = render(<TavernMvuStatus summary="好感度 +1" t={t} />)
    expect(summaryOnly.getByText('好感度 +1')).toBeDefined()
    expect(summaryOnly.container.querySelector('table')).toBeNull()

    // Variables without a summary fall back to the localized updated label.
    const varsOnly = render(<TavernMvuStatus variables={{ affection: 42 }} t={t} />)
    expect(varsOnly.getByText('变量已更新')).toBeDefined()
    expect(varsOnly.getByText('$.affection')).toBeDefined()
    expect(varsOnly.getByText('42')).toBeDefined()
  })

  it('computes meter percentages only for explicit gauge leaves with finite values in [0, 100]', () => {
    expect(meterPercentForMvuRow('$.hp', '82')).toBe(82)
    expect(meterPercentForMvuRow('$.好感度', '65')).toBe(65)
    expect(meterPercentForMvuRow('$.stats.MP', '0')).toBe(0)
    expect(meterPercentForMvuRow('$.stats.[HP]', '100')).toBe(100)
    expect(meterPercentForMvuRow('$.character.happiness_percent', '37.5')).toBe(37.5)
    expect(meterPercentForMvuRow('$.好感', '10')).toBe(10)
    expect(meterPercentForMvuRow('$.gold', '50')).toBeNull()
    expect(meterPercentForMvuRow('$.hp', '150')).toBeNull()
    expect(meterPercentForMvuRow('$.hp', '-1')).toBeNull()
    expect(meterPercentForMvuRow('$.hp', '"full"')).toBeNull()
    expect(meterPercentForMvuRow('$.hp', '')).toBeNull()
    expect(meterPercentForMvuRow('$.hp', 'NaN')).toBeNull()
    expect(meterPercentForMvuRow('$.hp', 'Infinity')).toBeNull()
  })

  it('renders progressbar meters alongside scalar values for gauge variables only', () => {
    const t = makeTranslate(zh)
    const view = render(
      <TavernMvuStatus
        variables={{ hp: 82, 好感度: 65, gold: 50, stamina: 150 }}
        t={t}
      />,
    )
    const meters = [...view.container.querySelectorAll('[data-tavern-mvu-meter]')]
    expect(meters.map(meter => meter.getAttribute('data-tavern-mvu-meter'))).toEqual(['82', '65'])
    expect(meters.map(meter => meter.getAttribute('role'))).toEqual(['progressbar', 'progressbar'])
    expect(meters.map(meter => meter.getAttribute('aria-valuenow'))).toEqual(['82', '65'])
    expect(meters.map(meter => meter.getAttribute('aria-valuemin'))).toEqual(['0', '0'])
    expect(meters.map(meter => meter.getAttribute('aria-valuemax'))).toEqual(['100', '100'])

    // Scalar text stays intact in the value cell, including non-gauge and out-of-range rows.
    expect(view.getByText('82')).toBeDefined()
    expect(view.getByText('65')).toBeDefined()
    expect(view.getByText('50')).toBeDefined()
    expect(view.getByText('150')).toBeDefined()
    expect(view.getByText('$.hp')).toBeDefined()
    expect(view.getByText('$.好感度')).toBeDefined()
    expect(view.getByText('$.gold')).toBeDefined()
    expect(view.getByText('$.stamina')).toBeDefined()
  })
})

describe('MVU status marker in display', () => {
  it('strips standalone <mvu-status/> markers from assistant prose without touching other text', () => {
    const t = makeTranslate(zh)
    const text = '第一段描写。\n<mvu-status/>\n第二段描写。'
    const view = render(
      <AssistantMarkdown
        blocks={[{ kind: 'text', text }]}
        streaming={false}
        loadImage={dummyLoadImage}
        useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
        useGroupAction={() => ({ current: null })}
        usePresentation={s => s({
          mode: 'standard',
          foldCompletedTurns: false,
          foldedReplies: 'all',
          stepGrouping: 'collapsed',
          liveProcessDetail: false,
          settledReasoningPreview: false,
          collapseTiming: 'completion',
        })}
        renderSlot={() => null}
        t={t}
      />,
    )
    const rendered = view.container.textContent ?? ''
    expect(rendered).not.toContain('mvu-status')
    expect(rendered).toContain('第一段描写。')
    expect(rendered).toContain('第二段描写。')
  })

  it('expands {{user}} and {{char}} in greeting display without altering raw edit template', () => {
    const t = makeTranslate(zh)
    const { host } = makeHost()
    const base = makeGreetingNode()
    const node: ChatNode<'tavern-greeting'> = {
      ...base,
      data: {
        ...base.data,
        blocks: [{ kind: 'text', text: '{{char}}只是站在那儿，等{{user}}先开口。' }],
      },
    }
    const view = render(
      <TavernGreetingNodeView
        {...STANDARD_NODE_RUNTIME}
        node={node}
        t={t}
        openFile={() => {}}
        inspectCall={undefined}
        forkAt={() => {}}
        loadImage={dummyLoadImage}
        renderFactorySlot={() => null}
        useTurnData={DUMMY_USE_TURN_DATA}
        useDisclosure={DUMMY_USE_DISCLOSURE}
        useGroupAction={DUMMY_USE_GROUP_ACTION}
        tavernHost={{ ...host, userName: '林见深' }}
      />,
    )
    expect(view.container.textContent).toContain('Alice只是站在那儿，等林见深先开口。')
    expect(view.container.textContent).not.toContain('{{user}}')
    expect(view.container.textContent).not.toContain('{{char}}')

    fireEvent.click(view.getByText('编辑'))
    const box = view.container.querySelector('textarea') as HTMLTextAreaElement
    expect(box.value).toBe('{{char}}只是站在那儿，等{{user}}先开口。')
  })

  it('evaluates ST conditional blocks and getvar macros from mvuVariables while preserving the raw edit template', () => {
    const t = makeTranslate(zh)
    const { host } = makeHost()
    const base = makeGreetingNode()
    const template = '{{#when::affection >= 50}}她微笑着靠近{{user}}，心情是{{getvar::mood}}。{{:else}}她礼貌地退后一步。{{/when}}'
    const node: ChatNode<'tavern-greeting'> = {
      ...base,
      data: {
        ...base.data,
        blocks: [{ kind: 'text', text: template }],
        tavernFloor: {
          ...base.data.tavernFloor,
          mvuVariables: { affection: 60, mood: '愉悦' },
        },
      },
    }
    const renderGreeting = (vars: Record<string, unknown>) => render(
      <TavernGreetingNodeView
        {...STANDARD_NODE_RUNTIME}
        node={{
          ...node,
          data: { ...node.data, tavernFloor: { ...node.data.tavernFloor, mvuVariables: vars } },
        }}
        t={t}
        openFile={() => {}}
        inspectCall={undefined}
        forkAt={() => {}}
        loadImage={dummyLoadImage}
        renderFactorySlot={() => null}
        useTurnData={DUMMY_USE_TURN_DATA}
        useDisclosure={DUMMY_USE_DISCLOSURE}
        useGroupAction={DUMMY_USE_GROUP_ACTION}
        tavernHost={{ ...host, userName: '林见深' }}
      />,
    )

    const high = renderGreeting({ affection: 60, mood: '愉悦' })
    expect(high.container.textContent).toContain('她微笑着靠近林见深，心情是愉悦。')
    expect(high.container.textContent).not.toContain('她礼貌地退后一步')
    expect(high.container.textContent).not.toContain('{{#when')
    expect(high.container.textContent).not.toContain('{{getvar::mood}}')
    fireEvent.click(high.getByText('编辑'))
    expect((high.container.querySelector('textarea') as HTMLTextAreaElement).value).toBe(template)

    high.unmount()
    const low = renderGreeting({ affection: 20, mood: '愉悦' })
    expect(low.container.textContent).toContain('她礼貌地退后一步')
    expect(low.container.textContent).not.toContain('她微笑着靠近林见深')
  })

  it('collapses long MVU status tables by default and expands all rows on toggle', () => {
    const t = makeTranslate(zh)
    const variables = {
      stats: { hp: 80, mp: 40, sp: 60 },
      npc: { alice: { mood: 'happy', affection: 72 }, bob: { mood: 'wary' } },
      flags: { rain: true, door: 'open', seen: false },
    }
    const view = render(<TavernMvuStatus variables={variables} t={t} />)
    const rows = () => [...view.container.querySelectorAll('tbody tr')].map(tr => tr.querySelector('td')?.textContent)
    expect(rows()).toEqual(['$.stats.hp', '$.stats.mp', '$.stats.sp', '$.npc.alice.mood', '$.npc.alice.affection', '$.npc.bob.mood'])

    const toggle = view.container.querySelector('[data-tavern-mvu-toggle]') as HTMLButtonElement
    expect(toggle).not.toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toBe('+3')

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.textContent).toBe('-')
    expect(rows()).toEqual([
      '$.stats.hp', '$.stats.mp', '$.stats.sp',
      '$.npc.alice.mood', '$.npc.alice.affection', '$.npc.bob.mood',
      '$.flags.rain', '$.flags.door', '$.flags.seen',
    ])
    expect(view.getByText('$.flags.seen')).toBeDefined()
    expect(view.getByText('false')).toBeDefined()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(rows().length).toBe(6)
  })

  it('renders deeply nested MVU variables safely with an accessible meter label', () => {
    const t = makeTranslate(zh)
    let nested: Record<string, unknown> = { hp: 82 }
    for (let depth = 0; depth < 16; depth++) {
      nested = { layer: nested }
    }
    const variables = { tree: nested, hp: 65 }
    const rows = flattenMvuVariables(variables)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every(row => row.value !== undefined)).toBe(true)

    const view = render(<TavernMvuStatus variables={variables} t={t} />)
    const meter = view.container.querySelector('[data-tavern-mvu-meter]')
    expect(meter).not.toBeNull()
    expect(meter?.getAttribute('role')).toBe('progressbar')
    expect(meter?.getAttribute('aria-label')).toBe('$.hp: 65%')
  })

  it('starts collapsed with defaultCollapsed and expands the detail drawer from the header summary pill', () => {
    const t = makeTranslate(zh)
    const variables = { hp: 82, npc: { alice: { affection: 72 } } }
    const view = render(
      <TavernMvuStatus summary="好感度 +1" variables={variables} t={t} defaultCollapsed={true} />,
    )
    const pill = view.container.querySelector('[data-tavern-mvu-summary]') as HTMLButtonElement
    expect(pill).not.toBeNull()
    expect(pill.getAttribute('aria-expanded')).toBe('false')
    expect(pill.textContent).toContain('好感度 +1')
    expect(pill.textContent?.endsWith('· 2')).toBe(true)
    expect(view.container.querySelector('[data-tavern-mvu-drawer]')).toBeNull()
    expect(view.container.querySelector('[data-tavern-mvu-toggle]')).toBeNull()

    fireEvent.click(pill)
    expect(pill.getAttribute('aria-expanded')).toBe('true')
    expect(view.container.querySelector('[data-tavern-mvu-drawer]')).not.toBeNull()
    expect(view.getByText('$.hp')).toBeDefined()
    expect(view.getByText('$.npc.alice.affection')).toBeDefined()
    expect(view.container.querySelector('[data-tavern-mvu-meter]')?.getAttribute('data-tavern-mvu-meter')).toBe('82')

    fireEvent.click(pill)
    expect(pill.getAttribute('aria-expanded')).toBe('false')
    expect(view.container.querySelector('[data-tavern-mvu-drawer]')).toBeNull()
  })

  it('renders the quiet header bar with a status dot and row count pill by default', () => {
    const t = makeTranslate(zh)
    const view = render(<TavernMvuStatus summary="体力 90" variables={{ hp: 90, mp: 40 }} t={t} />)
    expect(view.getByText('状态 · 本轮结算')).toBeDefined()
    const pill = view.container.querySelector('[data-tavern-mvu-summary]')
    expect(pill?.getAttribute('aria-expanded')).toBe('true')
    expect(pill?.textContent).toContain('体力 90')
    expect(view.container.querySelectorAll('[data-mvu-group]').length).toBe(2)
  })

  it('fetches and renders inline swipe diff segments when clicking 对比分支 on multi-swipe floors', async () => {
    const t = makeTranslate(zh)
    const { host } = makeHost()
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      targetSeq: 2,
      swipeCount: 2,
      indexA: 0,
      indexB: 1,
      stats: '+4 / -2 (80% similar)',
      diff: {
        segments: [
          { kind: 'equal', text: '欢迎来到' },
          { kind: 'removed', text: '酒馆' },
          { kind: 'added', text: '纯酒馆！' },
        ],
        addedChars: 4,
        removedChars: 2,
        unchangedChars: 4,
        similarity: 0.8,
      },
    }), { status: 200 })))
    vi.stubGlobal('fetch', fetchMock)

    const view = render(
      <TavernGreetingNodeView
        {...STANDARD_NODE_RUNTIME}
        node={makeGreetingNode()}
        t={t}
        openFile={() => {}}
        inspectCall={undefined}
        forkAt={() => {}}
        loadImage={dummyLoadImage}
        renderFactorySlot={() => null}
        useTurnData={DUMMY_USE_TURN_DATA}
        useDisclosure={DUMMY_USE_DISCLOSURE}
        useGroupAction={DUMMY_USE_GROUP_ACTION}
        tavernHost={host}
      />,
    )

    await act(async () => { fireEvent.click(view.getByText('对比分支')) })
    expect(fetchMock).toHaveBeenCalledWith('./api/tavern/sessions/sess-1/swipes/2/diff?a=0&b=1')
    expect(view.container.querySelector('[data-tavern-swipe-diff]')).not.toBeNull()
    expect(view.container.querySelector('del')?.textContent).toBe('酒馆')
    expect(view.container.querySelector('ins')?.textContent).toBe('纯酒馆！')
    expect(view.getByText('+4 / -2 (80% similar)')).toBeDefined()
    vi.unstubAllGlobals()
  })

  it('shows the fallback action failure text when editMessage returns ok:false without an error', async () => {
    const t = makeTranslate(zh)
    const { host } = makeHost({
      editMessage: vi.fn(() => Promise.resolve({ ok: false } as never)),
    })
    const view = render(
      <TavernGreetingNodeView
        {...STANDARD_NODE_RUNTIME}
        node={makeGreetingNode()}
        t={t}
        openFile={() => {}}
        inspectCall={undefined}
        forkAt={() => {}}
        loadImage={dummyLoadImage}
        renderFactorySlot={() => null}
        useTurnData={DUMMY_USE_TURN_DATA}
        useDisclosure={DUMMY_USE_DISCLOSURE}
        useGroupAction={DUMMY_USE_GROUP_ACTION}
        tavernHost={host}
      />,
    )
    fireEvent.click(view.getByText('编辑'))
    const box = view.container.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '修订后的开场白' } })
    await act(async () => { fireEvent.click(view.getByText('保存')) })
    expect(view.getByRole('alert').textContent).toBe('操作失败')
  })

  it('recovers character avatar image when cardId changes after a prior load error', () => {
    const t = makeTranslate(zh)
    const makeBanner = (cardId: string, cardName: string): ChatNode<'tavern-card'> => ({
      key: 'tavern-card:1',
      kind: 'tavern-card',
      id: '1',
      target: 'chat',
      anchorSeq: 1,
      location: { kind: 'session' },
      visibility: 'visible',
      data: {
        seq: 1,
        time: 1_700_000_000_000,
        cardId,
        cardName,
        cardRevisionId: 'r1',
        greetings: ['开场白'],
      },
    })
    const bannerProps = {
      ...STANDARD_NODE_RUNTIME,
      t,
      openFile: () => {},
      inspectCall: undefined,
      forkAt: () => {},
      loadImage: dummyLoadImage,
      renderFactorySlot: () => null,
      useTurnData: DUMMY_USE_TURN_DATA,
      useDisclosure: DUMMY_USE_DISCLOSURE,
      useGroupAction: DUMMY_USE_GROUP_ACTION,
    }

    const view = render(<TavernCardBannerView {...bannerProps} node={makeBanner('missing', 'Alice')} />)
    const img1 = view.container.querySelector('img') as HTMLImageElement
    expect(img1).not.toBeNull()
    fireEvent.error(img1)
    expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.querySelector('[data-avatar-initial="A"]')).not.toBeNull()

    view.rerender(<TavernCardBannerView {...bannerProps} node={makeBanner('valid', 'Bob')} />)
    const img2 = view.container.querySelector('img') as HTMLImageElement
    expect(img2).not.toBeNull()
    expect(img2.getAttribute('src')).toBe('./api/tavern/cards/valid/avatar')
  })

  it('defaults reasoning hidden in tavern sessions and hides failed turns & stale truncation banners on regeneration', () => {
    const turnLoc = (turn: number, reasonKind: 'error' | 'max-tokens' | 'completed') => ({
      kind: 'turn' as const,
      turn: {
        turn,
        status: 'closed' as const,
        start: { seq: turn * 10, time: 1_700_000_000_000 } as never,
        end: { seq: turn * 10 + 9, time: 1_700_000_001_000, data: { turn, reason: { kind: reasonKind } } } as never,
        steps: [],
        data: new Map() as never,
      },
    })

    const cardNode: ChatNode<'tavern-card'> = {
      key: 'tavern-card:3',
      kind: 'tavern-card',
      id: '3',
      target: 'chat',
      anchorSeq: 3,
      location: { kind: 'session' },
      visibility: 'visible',
      data: { seq: 3, time: 1, cardId: 'c1', cardName: '林晚照', greetings: ['开场'] },
    }
    // Turn 1: failed turn with no reply, superseded by Turn 2
    const failedUser: ChatNode<'user'> = {
      key: 'user:10',
      kind: 'user',
      id: '10',
      target: 'chat',
      anchorSeq: 10,
      location: turnLoc(1, 'error'),
      visibility: 'visible',
      data: {
        kind: 'user',
        seq: 10,
        time: 2,
        turn: 1,
        step: 1,
        content: [{ type: 'text', text: '失败那轮的话' }],
        source: { kind: 'user' },
      } as never,
    }
    const failedErr: ChatNode<'turn-error'> = {
      key: 'turn-error:1',
      kind: 'turn-error',
      id: '1',
      target: 'chat',
      anchorSeq: 19,
      location: turnLoc(1, 'error'),
      visibility: 'visible',
      data: { kind: 'turn-error', seq: 19, time: 3, turn: 1, step: 1, message: 'boom' },
    }
    // Turn 2: truncated by max-tokens, then regenerated via Turn 3 overlay on seq 25
    const t2Assistant: ChatNode<'assistant-step'> = {
      key: 'assistant:25',
      kind: 'assistant-step',
      id: '25',
      target: 'chat',
      anchorSeq: 25,
      location: turnLoc(2, 'max-tokens'),
      visibility: 'visible',
      data: {
        status: 'settled',
        turn: 2,
        step: 1,
        time: 4,
        blocks: [
          { kind: 'reasoning', text: '内部思考过程' },
          { kind: 'text', text: '被截断的正文' },
        ],
        finalNode: { seq: 25, time: 4, kind: 'assistant', turn: 2, step: 1, blocks: [] } as never,
      },
    }
    const t2MaxTokens: ChatNode<'turn-max-tokens'> = {
      key: 'turn-max-tokens:2',
      kind: 'turn-max-tokens',
      id: '2',
      target: 'chat',
      anchorSeq: 25.3,
      location: turnLoc(2, 'max-tokens'),
      visibility: 'visible',
      data: { kind: 'turn-max-tokens', seq: 29, time: 5, turn: 2, step: 1 },
    }
    // Turn 3: trigger-only regeneration turn with dangling turn-process and swipe overlay
    const t3Process: ChatNode<'turn-process'> = {
      key: 'turn-process:3',
      kind: 'turn-process',
      id: '3',
      target: 'chat',
      anchorSeq: 30,
      location: turnLoc(3, 'completed'),
      visibility: 'visible',
      data: {
        turn: 3,
        controlAnchorSeq: 30,
        processStartSeq: 30,
        answerAnchorSeq: null,
        answerStep: null,
        inlineReasoning: false,
        messageCount: 0,
        toolCallCount: 0,
        subagentCount: 0,
      },
    }
    const t3Overlay: ChatNode<'tavern-overlay'> = {
      key: 'tavern-overlay:25',
      kind: 'tavern-overlay',
      id: '25',
      target: 'chat',
      anchorSeq: 25,
      location: { kind: 'session' },
      visibility: 'hidden',
      data: {
        targetSeq: 25,
        swipes: { 1: [{ kind: 'text', text: '重生成后的完整正文' }] },
        activeSwipe: 1,
        editsBySwipe: {},
        mvuSummaryBySwipe: {},
        mvuVarsBySwipe: {},
        speakerBySwipe: {},
      },
    }

    const projector = new TavernFloorProjector()
    const projected = projector.replace([cardNode, failedUser, failedErr, t2Assistant, t2MaxTokens, t3Process, t3Overlay])
    const byKey = new Map(projected.map(node => [node.key, node]))

    // Superseded failed Turn 1 is completely hidden
    expect(byKey.get('user:10')?.visibility).toBe('hidden')
    expect(byKey.get('turn-error:1')?.visibility).toBe('hidden')
    // Turn 2's stale max-tokens banner is hidden after swipe regeneration
    expect(byKey.get('turn-max-tokens:2')?.visibility).toBe('hidden')
    // Trigger-only Turn 3's empty dangling turn-process is hidden
    expect(byKey.get('turn-process:3')?.visibility).toBe('hidden')
    // Turn 2 assistant remains visible with new swipe text and reasoning hidden by default
    const assistant = byKey.get('assistant:25') as ChatNode<'assistant-step'>
    expect(assistant.visibility).toBe('visible')
    expect(assistant.data.tavernHideReasoning).toBe(true)
    expect(assistant.data.blocks.some(b => b.kind === 'text' && b.text === '重生成后的完整正文')).toBe(true)
  })
})
