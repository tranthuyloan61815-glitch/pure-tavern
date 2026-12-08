/**
 * Pure Tavern ConversationNodeDefinitions (`tavern-card`, `tavern-greeting`,
 * `tavern-overlay`) and incremental `TavernFloorProjector` merging multi-swipe,
 * in-place edits, and MVU state commits onto greeting, assistant, turn-tail,
 * and user rows cleanly without hitting fallback unknown nodes.
 *
 * @module @deepseek-ai/dsh-client-ui-chat/conversation-nodes/tavern
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  AssistantBlock,
  ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { AssistantMessage } from '@deepseek-ai/dsh-llm/types'
import type { ChatConversationViewNode, ChatNode, TavernFloorMeta } from '../contract/chat-nodes.ts'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import { chatNode } from './common.ts'

/** Bound character card banner payload. */
export interface TavernCardChatData {
  readonly seq: number
  readonly time: number
  readonly cardId: string
  readonly cardName: string
  readonly cardRevisionId?: string | undefined
  readonly greetings: readonly string[]
  readonly presetId?: string | undefined
}

/** Greeting floor node payload projected cleanly even before Turn 1 starts. */
export interface TavernGreetingChatData {
  readonly targetSeq: number
  readonly time: number
  readonly cardId: string
  readonly cardName: string
  readonly blocks: readonly AssistantBlock[]
  readonly baseSwipes: Readonly<Record<number, readonly AssistantBlock[]>>
  readonly initialSwipe: number
  readonly totalSwipes: number
  readonly tavernFloor: TavernFloorMeta
}

/** Hidden accumulated overlay keyed by target floor seq. */
export interface TavernOverlayChatData {
  readonly targetSeq: number
  readonly swipes: Readonly<Record<number, readonly AssistantBlock[]>>
  readonly activeSwipe?: number | undefined
  readonly editsBySwipe: Readonly<Record<number, readonly AssistantBlock[]>>
  readonly editedAny?: readonly AssistantBlock[] | undefined
  readonly mvuSummaryBySwipe: Readonly<Record<number, string>>
  readonly mvuVarsBySwipe: Readonly<Record<number, Record<string, unknown>>>
  readonly mvuLatestSummary?: string | undefined
  readonly mvuLatestVars?: Record<string, unknown> | undefined
}

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** Bound character card context badge at conversation head. */
    'tavern-card': TavernCardChatData
    /** Character opening greeting floor rendered directly in Chat flow. */
    'tavern-greeting': TavernGreetingChatData
    /** Hidden swipe/edit/MVU overlay merged incrementally onto target floors. */
    'tavern-overlay': TavernOverlayChatData
  }
}

function contentToBlocks(content: AssistantMessage['content']): AssistantBlock[] {
  const blocks: AssistantBlock[] = []
  for (const part of content) {
    if (part.type === 'text') blocks.push({ kind: 'text', text: part.text })
    else if (part.type === 'reasoning') blocks.push({ kind: 'reasoning', text: part.text })
  }
  return blocks
}

function contentToUserParts(blocks: readonly AssistantBlock[]): { readonly type: 'text'; readonly text: string }[] {
  const text = blocks.filter(b => b.kind === 'text').map(b => b.text).join('')
  return [{ type: 'text', text }]
}

/** Definition claiming `tavern/card-bound`. */
export const tavernCardDefinition: ConversationNodeDefinition<TavernCardChatData> = {
  kind: 'tavern-card',
  target: 'chat',
  match: event => event.type === 'tavern/card-bound'
    ? { id: String(event.seq), role: 'start', exclusive: true }
    : null,
  start: (_context, match) => {
    const e = match.event
    if (e.type !== 'tavern/card-bound') throw new Error('expected tavern/card-bound')
    return {
      seq: e.seq,
      time: e.time,
      cardId: e.data.cardId,
      cardName: e.data.cardName,
      cardRevisionId: e.data.cardRevisionId,
      greetings: e.data.greetings,
      presetId: e.data.presetId,
    }
  },
  update: context => context.state,
  buildViewNode: context => context.state === undefined
    ? null
    : chatNode(context, 'tavern-card', context.state.seq, context.state),
}

/** Definition claiming `tavern/greeting` so openings display cleanly without fake turns. */
export const tavernGreetingDefinition: ConversationNodeDefinition<TavernGreetingChatData> = {
  kind: 'tavern-greeting',
  target: 'chat',
  match: event => event.type === 'tavern/greeting'
    ? { id: String(event.seq), role: 'start', exclusive: true }
    : null,
  start: (_context, match, reader) => {
    const e = match.event
    if (e.type !== 'tavern/greeting') throw new Error('expected tavern/greeting')
    const prevCard = reader.previous<TavernCardChatData>('tavern-card')?.state
    const baseSwipes: Record<number, readonly AssistantBlock[]> = {}
    if (prevCard && prevCard.cardId === e.data.cardId) {
      for (const [idx, txt] of prevCard.greetings.entries()) {
        baseSwipes[idx] = [{ kind: 'text', text: txt }]
      }
    }
    const greetingBlocks = contentToBlocks(e.data.message.content)
    baseSwipes[e.data.greetingIndex] = greetingBlocks
    const totalSwipes = Math.max(e.data.greetingTotal, Object.keys(baseSwipes).length, 1)
    return {
      targetSeq: e.seq,
      time: e.time,
      cardId: e.data.cardId,
      cardName: e.data.cardName,
      blocks: greetingBlocks,
      baseSwipes,
      initialSwipe: e.data.greetingIndex,
      totalSwipes,
      tavernFloor: {
        targetSeq: e.seq,
        activeSwipe: e.data.greetingIndex,
        totalSwipes,
        isEdited: false,
      },
    }
  },
  update: context => context.state,
  buildViewNode: context => context.state === undefined
    ? null
    : chatNode(context, 'tavern-greeting', context.state.targetSeq, context.state),
}

function emptyOverlay(targetSeq: number): TavernOverlayChatData {
  return {
    targetSeq,
    swipes: {},
    editsBySwipe: {},
    mvuSummaryBySwipe: {},
    mvuVarsBySwipe: {},
  }
}

function foldOverlay(prev: TavernOverlayChatData, match: Parameters<ConversationNodeDefinition<TavernOverlayChatData>['update']>[1]): TavernOverlayChatData {
  const e = match.event
  if (e.type === 'tavern/swipe-added') {
    const blocks = contentToBlocks(e.data.message.content)
    return {
      ...prev,
      swipes: { ...prev.swipes, [e.data.swipeIndex]: blocks },
      ...(e.data.activate ? { activeSwipe: e.data.swipeIndex } : {}),
    }
  }
  if (e.type === 'tavern/swipe-selected') {
    const blocks = contentToBlocks(e.data.message.content)
    return {
      ...prev,
      swipes: { ...prev.swipes, [e.data.swipeIndex]: blocks },
      activeSwipe: e.data.swipeIndex,
    }
  }
  if (e.type === 'tavern/message-edited') {
    const blocks = contentToBlocks(e.data.message.content)
    if (e.data.swipeIndex !== undefined) {
      return {
        ...prev,
        editsBySwipe: { ...prev.editsBySwipe, [e.data.swipeIndex]: blocks },
      }
    }
    return { ...prev, editedAny: blocks }
  }
  if (e.type === 'tavern/state-committed') {
    const vars = e.data.variables as Record<string, unknown>
    const summary = e.data.summary
    if (e.data.swipeIndex !== undefined) {
      return {
        ...prev,
        ...(summary !== undefined ? { mvuSummaryBySwipe: { ...prev.mvuSummaryBySwipe, [e.data.swipeIndex]: summary } } : {}),
        mvuVarsBySwipe: { ...prev.mvuVarsBySwipe, [e.data.swipeIndex]: vars },
        ...(summary !== undefined ? { mvuLatestSummary: summary } : {}),
        mvuLatestVars: vars,
      }
    }
    return {
      ...prev,
      ...(summary !== undefined ? { mvuLatestSummary: summary } : {}),
      mvuLatestVars: vars,
    }
  }
  return prev
}

/** Hidden Definition absorbing swipe, inline-edit, and MVU events keyed by targetSeq. */
export const tavernOverlayDefinition: ConversationNodeDefinition<TavernOverlayChatData> = {
  kind: 'tavern-overlay',
  target: 'chat',
  match: (event) => {
    if (
      event.type === 'tavern/swipe-added'
      || event.type === 'tavern/swipe-selected'
      || event.type === 'tavern/message-edited'
      || event.type === 'tavern/state-committed'
    ) {
      return { id: String(event.data.targetSeq), role: 'start', exclusive: true }
    }
    return null
  },
  start: (_context, match) => {
    const e = match.event
    const targetSeq = (e.data as { targetSeq?: number }).targetSeq ?? 0
    return foldOverlay(emptyOverlay(targetSeq), match)
  },
  update: (context, match) => foldOverlay(context.state, match),
  buildViewNode: context => context.state === undefined
    ? null
    : chatNode(context, 'tavern-overlay', context.state.targetSeq, context.state, { visibility: 'hidden' }),
}

function mergeReasoningWithText(original: readonly AssistantBlock[], replacement: readonly AssistantBlock[]): readonly AssistantBlock[] {
  const reasoning = original.filter(b => b.kind === 'reasoning')
  const toolCalls = original.filter(b => b.kind === 'tool-call')
  const nonReasoning = replacement.filter(b => b.kind !== 'reasoning')
  return nonReasoning.length > 0 ? [...reasoning, ...toolCalls, ...nonReasoning] : replacement
}

function resolveFloorWithOverlay(
  targetSeq: number,
  baseBlocks: readonly AssistantBlock[],
  baseSwipes: Readonly<Record<number, readonly AssistantBlock[]>>,
  initialSwipe: number,
  initialTotalSwipes: number,
  overlay: TavernOverlayChatData | undefined,
): { readonly blocks: readonly AssistantBlock[]; readonly floor: TavernFloorMeta } {
  const activeSwipe = overlay?.activeSwipe ?? initialSwipe
  let maxIdx = Math.max(initialTotalSwipes - 1, activeSwipe, 0)
  for (const key of Object.keys(baseSwipes)) maxIdx = Math.max(maxIdx, Number(key))
  if (overlay !== undefined) {
    for (const key of Object.keys(overlay.swipes)) maxIdx = Math.max(maxIdx, Number(key))
  }
  const totalSwipes = maxIdx + 1

  const edited = overlay?.editsBySwipe[activeSwipe] ?? overlay?.editedAny
  const swipeBlocks = overlay?.swipes[activeSwipe] ?? baseSwipes[activeSwipe]
  const activeBlocks = edited !== undefined
    ? mergeReasoningWithText(baseBlocks, edited)
    : swipeBlocks !== undefined
      ? mergeReasoningWithText(baseBlocks, swipeBlocks)
      : baseBlocks

  const mvuSummary = overlay?.mvuSummaryBySwipe[activeSwipe] ?? overlay?.mvuLatestSummary
  const mvuVariables = overlay?.mvuVarsBySwipe[activeSwipe] ?? overlay?.mvuLatestVars

  return {
    blocks: activeBlocks,
    floor: {
      targetSeq,
      activeSwipe,
      totalSwipes,
      isEdited: edited !== undefined,
      ...(mvuSummary !== undefined ? { mvuSummary } : {}),
      ...(mvuVariables !== undefined ? { mvuVariables } : {}),
    },
  }
}

/**
 * Incremental Chat builder extension joining hidden `tavern-overlay` projections
 * onto visible `tavern-greeting`, `assistant-step`, `turn-tail`, and `user` nodes.
 */
export class TavernFloorProjector {
  private readonly overlaysByTarget = new Map<number, TavernOverlayChatData>()
  private readonly nodeKeysByTarget = new Map<number, Set<string>>()

  private targetSeqFor(node: ChatConversationViewNode): number | undefined {
    const candidate = node as ChatNode
    if (candidate.kind === 'tavern-greeting') return candidate.data.targetSeq
    if (candidate.kind === 'assistant-step' && candidate.data.finalNode !== undefined) {
      return candidate.data.finalNode.seq
    }
    if (candidate.kind === 'turn-tail' && candidate.data.closing !== null) {
      return candidate.data.closing.finalNode.seq
    }
    if (candidate.kind === 'user') return candidate.data.seq
    return undefined
  }

  private indexTarget(node: ChatConversationViewNode): void {
    const targetSeq = this.targetSeqFor(node)
    if (targetSeq === undefined) return
    let keys = this.nodeKeysByTarget.get(targetSeq)
    if (keys === undefined) {
      keys = new Set<string>()
      this.nodeKeysByTarget.set(targetSeq, keys)
    }
    keys.add(node.key)
  }

  private applyOverlay(node: ChatConversationViewNode, overlay: TavernOverlayChatData | undefined): ChatConversationViewNode {
    if (overlay === undefined) return node
    const candidate = node as ChatNode
    if (candidate.kind === 'tavern-greeting') {
      const resolved = resolveFloorWithOverlay(
        candidate.data.targetSeq,
        candidate.data.blocks,
        candidate.data.baseSwipes,
        candidate.data.initialSwipe,
        candidate.data.totalSwipes,
        overlay,
      )
      return {
        ...candidate,
        data: {
          ...candidate.data,
          blocks: resolved.blocks,
          tavernFloor: resolved.floor,
        },
      }
    }
    if (candidate.kind === 'assistant-step' && candidate.data.finalNode !== undefined) {
      const targetSeq = candidate.data.finalNode.seq
      const resolved = resolveFloorWithOverlay(
        targetSeq,
        candidate.data.blocks,
        { 0: candidate.data.blocks },
        0,
        1,
        overlay,
      )
      return {
        ...candidate,
        data: {
          ...candidate.data,
          blocks: resolved.blocks,
          tavernFloor: resolved.floor,
        },
      }
    }
    if (candidate.kind === 'turn-tail' && candidate.data.closing !== null) {
      const targetSeq = candidate.data.closing.finalNode.seq
      const resolved = resolveFloorWithOverlay(
        targetSeq,
        candidate.data.closing.blocks,
        { 0: candidate.data.closing.blocks },
        0,
        1,
        overlay,
      )
      return {
        ...candidate,
        data: {
          ...candidate.data,
          closing: { ...candidate.data.closing, blocks: resolved.blocks },
          tavernFloor: resolved.floor,
        },
      }
    }
    if (candidate.kind === 'user') {
      const targetSeq = candidate.data.seq
      const edited = overlay.editedAny
      const nextContent = edited !== undefined ? contentToUserParts(edited) : candidate.data.content
      return {
        ...candidate,
        data: {
          ...candidate.data,
          content: nextContent,
          tavernFloor: {
            targetSeq,
            activeSwipe: 0,
            totalSwipes: 1,
            isEdited: edited !== undefined,
            ...(overlay.mvuLatestSummary !== undefined ? { mvuSummary: overlay.mvuLatestSummary } : {}),
            ...(overlay.mvuLatestVars !== undefined ? { mvuVariables: overlay.mvuLatestVars } : {}),
          },
        },
      }
    }
    return node
  }

  replace(nodes: readonly ChatConversationViewNode[]): readonly ChatConversationViewNode[] {
    this.overlaysByTarget.clear()
    this.nodeKeysByTarget.clear()
    for (const node of nodes) {
      const candidate = node as ChatNode
      if (candidate.kind === 'tavern-overlay') {
        this.overlaysByTarget.set(candidate.data.targetSeq, candidate.data)
      } else {
        this.indexTarget(node)
      }
    }
    return nodes.map((node) => {
      const targetSeq = this.targetSeqFor(node)
      return targetSeq === undefined ? node : this.applyOverlay(node, this.overlaysByTarget.get(targetSeq))
    })
  }

  apply(upserts: readonly ChatConversationViewNode[], store: ChatNodeStore): readonly ChatConversationViewNode[] {
    const affectedTargets = new Set<number>()
    const byKey = new Map<string, ChatConversationViewNode>()

    for (const node of upserts) {
      const candidate = node as ChatNode
      if (candidate.kind === 'tavern-overlay') {
        this.overlaysByTarget.set(candidate.data.targetSeq, candidate.data)
        affectedTargets.add(candidate.data.targetSeq)
        byKey.set(node.key, node)
        continue
      }
      this.indexTarget(node)
      const targetSeq = this.targetSeqFor(node)
      byKey.set(
        node.key,
        targetSeq === undefined ? node : this.applyOverlay(node, this.overlaysByTarget.get(targetSeq)),
      )
    }

    for (const targetSeq of affectedTargets) {
      const overlay = this.overlaysByTarget.get(targetSeq)
      const keys = this.nodeKeysByTarget.get(targetSeq)
      if (keys === undefined) continue
      for (const key of keys) {
        const current = byKey.get(key) ?? store.get(key)
        if (current !== undefined) {
          byKey.set(key, this.applyOverlay(current, overlay))
        }
      }
    }

    return [...byKey.values()]
  }
}

/** Register all Pure Tavern Chat definitions before fallback handlers. */
export function registerTavernConversationNodes(ctx: Context): void {
  ctx.uiConversation.events.register(tavernCardDefinition)
  ctx.uiConversation.events.register(tavernGreetingDefinition)
  ctx.uiConversation.events.register(tavernOverlayDefinition)
}
