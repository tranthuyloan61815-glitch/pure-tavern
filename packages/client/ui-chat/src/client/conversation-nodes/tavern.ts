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
import type { ChatConversationViewNode, ChatNode, TavernFloorMeta, TavernFloorSpeaker } from '../contract/chat-nodes.ts'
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
  /** 只记录各分支最后一次写入的位置，用于区分换卡前后的开场白。 */
  readonly swipeSeqs?: Readonly<Record<number, number>>
  readonly selectionSeq?: number
  readonly activeSwipe?: number | undefined
  readonly editsBySwipe: Readonly<Record<number, readonly AssistantBlock[]>>
  readonly editSeqs?: Readonly<Record<number, number>>
  readonly editedAny?: readonly AssistantBlock[] | undefined
  readonly editedAnySeq?: number
  readonly mvuSummaryBySwipe: Readonly<Record<number, string>>
  readonly mvuVarsBySwipe: Readonly<Record<number, Record<string, unknown>>>
  readonly mvuLatestSummary?: string | undefined
  readonly mvuLatestVars?: Record<string, unknown> | undefined
  readonly speakerBySwipe: Readonly<Record<number, TavernFloorSpeaker>>
  readonly latestSpeaker?: TavernFloorSpeaker | undefined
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

function greetingSwipes(greetings: readonly string[]): Record<number, readonly AssistantBlock[]> {
  const swipes: Record<number, readonly AssistantBlock[]> = {}
  for (const [index, text] of greetings.entries()) swipes[index] = [{ kind: 'text', text }]
  return swipes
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
    const baseSwipes = greetingSwipes(prevCard?.cardId === e.data.cardId ? prevCard.greetings : [])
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
    speakerBySwipe: {},
  }
}

function foldOverlay(
  prev: TavernOverlayChatData,
  match: Parameters<ConversationNodeDefinition<TavernOverlayChatData>['update']>[1],
): TavernOverlayChatData {
  const e = match.event
  if (e.type === 'tavern/swipe-added' || e.type === 'tavern/swipe-selected') {
    const blocks = contentToBlocks(e.data.message.content)
    return {
      ...prev,
      swipes: { ...prev.swipes, [e.data.swipeIndex]: blocks },
      swipeSeqs: { ...prev.swipeSeqs, [e.data.swipeIndex]: e.seq },
      ...(e.type === 'tavern/swipe-selected' ? { selectionSeq: e.seq } : {}),
      ...(e.type === 'tavern/swipe-selected' || e.data.activate ? { activeSwipe: e.data.swipeIndex } : {}),
    }
  }
  if (e.type === 'tavern/message-edited') {
    const blocks = contentToBlocks(e.data.message.content)
    if (e.data.swipeIndex !== undefined) {
      return {
        ...prev,
        editsBySwipe: { ...prev.editsBySwipe, [e.data.swipeIndex]: blocks },
        editSeqs: { ...prev.editSeqs, [e.data.swipeIndex]: e.seq },
      }
    }
    return { ...prev, editedAny: blocks, editedAnySeq: e.seq }
  }
  if (e.type === 'tavern/state-committed') {
    const vars = e.data.variables as Record<string, unknown>
    const summary = e.data.summary
    if (e.data.swipeIndex !== undefined) {
      return {
        ...prev,
        ...(summary !== undefined ? { mvuSummaryBySwipe: { ...prev.mvuSummaryBySwipe, [e.data.swipeIndex]: summary } } : {}),
        mvuVarsBySwipe: { ...prev.mvuVarsBySwipe, [e.data.swipeIndex]: vars },
      }
    }
    return {
      ...prev,
      ...(summary !== undefined ? { mvuLatestSummary: summary } : {}),
      mvuLatestVars: vars,
    }
  }
  if (e.type === 'tavern/floor-speaker') {
    const speaker: TavernFloorSpeaker = { cardId: e.data.cardId, cardName: e.data.cardName }
    if (e.data.swipeIndex !== undefined) {
      return {
        ...prev,
        speakerBySwipe: { ...prev.speakerBySwipe, [e.data.swipeIndex]: speaker },
        latestSpeaker: speaker,
      }
    }
    return { ...prev, latestSpeaker: speaker }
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
      || event.type === 'tavern/floor-speaker'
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

function afterCard(
  blocks: Readonly<Record<number, readonly AssistantBlock[]>>,
  seqs: Readonly<Record<number, number>> | undefined,
  cardSeq: number,
): Readonly<Record<number, readonly AssistantBlock[]>> {
  return Object.fromEntries(Object.entries(blocks).filter(([index]) => (seqs?.[Number(index)] ?? 0) > cardSeq))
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
  const speaker = overlay?.speakerBySwipe[activeSwipe] ?? overlay?.latestSpeaker

  return {
    blocks: activeBlocks,
    floor: {
      targetSeq,
      activeSwipe,
      totalSwipes,
      isEdited: edited !== undefined,
      ...(mvuSummary !== undefined ? { mvuSummary } : {}),
      ...(mvuVariables !== undefined ? { mvuVariables } : {}),
      ...(speaker !== undefined ? { speaker } : {}),
    },
  }
}

function nodeTurnLocation(node: ChatConversationViewNode): {
  readonly turn: number
  readonly closed: boolean
  readonly endReasonKind?: string | undefined
} | undefined {
  const loc = node.location
  if (loc.kind !== 'turn' && loc.kind !== 'step') return undefined
  return {
    turn: loc.turn.turn,
    closed: loc.turn.status === 'closed',
    endReasonKind: loc.turn.end?.data.reason.kind,
  }
}

function isFailedEndReason(kind: string | undefined): boolean {
  return kind === 'error' || kind === 'aborted' || kind === 'interrupted'
}

function isSupersededOverlay(overlay: TavernOverlayChatData | undefined): boolean {
  if (overlay === undefined) return false
  return Object.keys(overlay.swipes).length > 0
    || overlay.editedAny !== undefined
    || Object.keys(overlay.editsBySwipe).length > 0
}

function withVisibility(node: ChatConversationViewNode, visibility: 'visible' | 'hidden'): ChatConversationViewNode {
  return node.visibility === visibility ? node : { ...node, visibility }
}

/**
 * Incremental Chat builder extension joining hidden `tavern-overlay` projections
 * onto visible `tavern-greeting`, `assistant-step`, `turn-tail`, and `user` nodes,
 * defaulting reasoning collapsed in Pure Tavern sessions, and hiding superseded
 * failed turns / stale truncation notices after rollback or regeneration.
 */
export class TavernFloorProjector {
  private readonly cardsBySeq = new Map<number, TavernCardChatData>()
  private readonly overlaysByTarget = new Map<number, TavernOverlayChatData>()
  private readonly nodeKeysByTarget = new Map<number, Set<string>>()
  private isTavernSession = false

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
    const candidate = node as ChatNode
    if (candidate.kind === 'tavern-card') {
      this.cardsBySeq.set(candidate.data.seq, candidate.data)
      return
    }
    const targetSeq = this.targetSeqFor(node)
    if (targetSeq === undefined) return
    let keys = this.nodeKeysByTarget.get(targetSeq)
    if (keys === undefined) {
      keys = new Set<string>()
      this.nodeKeysByTarget.set(targetSeq, keys)
    }
    keys.add(node.key)
  }

  private markTavernDefaults(node: ChatConversationViewNode): ChatConversationViewNode {
    if (!this.isTavernSession) return node
    const candidate = node as ChatNode
    if (candidate.kind === 'assistant-step' && candidate.data.tavernHideReasoning !== true) {
      return {
        ...candidate,
        data: { ...candidate.data, tavernHideReasoning: true },
      }
    }
    if (candidate.kind === 'turn-process' && candidate.data.tavernHideReasoning !== true) {
      return {
        ...candidate,
        data: { ...candidate.data, tavernHideReasoning: true },
      }
    }
    return node
  }

  /** 仅匹配开场楼层选中事件之前最近的换卡；单独绑定角色不改写开场。 */
  private greetingCard(overlay: TavernOverlayChatData): TavernCardChatData | undefined {
    if (overlay.selectionSeq === undefined) return undefined
    let latest: TavernCardChatData | undefined
    for (const card of this.cardsBySeq.values()) {
      if (card.seq > (latest?.seq ?? overlay.targetSeq) && card.seq < overlay.selectionSeq) latest = card
    }
    return latest
  }

  private applyOverlay(node: ChatConversationViewNode, overlay: TavernOverlayChatData | undefined): ChatConversationViewNode {
    const stamped = this.markTavernDefaults(node)
    if (overlay === undefined) return stamped
    const candidate = stamped as ChatNode
    if (candidate.kind === 'tavern-greeting') {
      const card = this.greetingCard(overlay)
      const baseSwipes = card ? greetingSwipes(card.greetings) : candidate.data.baseSwipes
      const totalSwipes = card ? Math.max(1, card.greetings.length) : candidate.data.totalSwipes
      const current = card ? {
        ...overlay,
        swipes: afterCard(overlay.swipes, overlay.swipeSeqs, card.seq),
        editsBySwipe: afterCard(overlay.editsBySwipe, overlay.editSeqs, card.seq),
        editedAny: (overlay.editedAnySeq ?? 0) > card.seq ? overlay.editedAny : undefined,
      } : overlay
      const resolved = resolveFloorWithOverlay(
        candidate.data.targetSeq,
        card ? baseSwipes[0] ?? [] : candidate.data.blocks,
        baseSwipes,
        candidate.data.initialSwipe,
        totalSwipes,
        current,
      )
      return {
        ...candidate,
        data: {
          ...candidate.data,
          ...(card ? { cardId: card.cardId, cardName: card.cardName, baseSwipes, totalSwipes } : {}),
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
    return stamped
  }

  /**
   * Compute turns whose whole visual footprint or stale failure banners should
   * be hidden in Pure Tavern sessions (superseded failed turns, trigger-only
   * regeneration/continuation bookkeeping turns, and regenerated/continued floors).
   */
  private computeHiddenTurns(allNodes: Iterable<ChatConversationViewNode>): {
    readonly hiddenWholeTurns: ReadonlySet<number>
    readonly hiddenNoticeTurns: ReadonlySet<number>
  } {
    const hiddenWholeTurns = new Set<number>()
    const hiddenNoticeTurns = new Set<number>()
    if (!this.isTavernSession) return { hiddenWholeTurns, hiddenNoticeTurns }

    interface TurnSummary {
      closed: boolean
      hasUser: boolean
      hasSettledReply: boolean
      hasFailure: boolean
      hasMaxTokens: boolean
      readonly floorTargets: Set<number>
    }
    const turns = new Map<number, TurnSummary>()
    let maxTurn = -1

    for (const raw of allNodes) {
      const candidate = raw as ChatNode
      const info = nodeTurnLocation(raw)
      if (info === undefined) continue
      if (info.turn > maxTurn) maxTurn = info.turn
      let summary = turns.get(info.turn)
      if (summary === undefined) {
        summary = {
          closed: info.closed,
          hasUser: false,
          hasSettledReply: false,
          hasFailure: isFailedEndReason(info.endReasonKind),
          hasMaxTokens: info.endReasonKind === 'max-tokens',
          floorTargets: new Set<number>(),
        }
        turns.set(info.turn, summary)
      } else {
        summary.closed ||= info.closed
        summary.hasFailure ||= isFailedEndReason(info.endReasonKind)
        summary.hasMaxTokens ||= info.endReasonKind === 'max-tokens'
      }
      if (candidate.kind === 'user') summary.hasUser = true
      if (candidate.kind === 'turn-error') summary.hasFailure = true
      if (candidate.kind === 'turn-max-tokens') summary.hasMaxTokens = true
      if (candidate.kind === 'assistant-step') {
        if (candidate.data.finalNode !== undefined) {
          summary.floorTargets.add(candidate.data.finalNode.seq)
          if (
            candidate.data.status === 'settled'
            && candidate.data.blocks.some(b => b.kind === 'text' && b.text.trim() !== '')
          ) {
            summary.hasSettledReply = true
          }
        }
      }
      if (candidate.kind === 'turn-tail' && candidate.data.closing !== null) {
        summary.floorTargets.add(candidate.data.closing.finalNode.seq)
      }
    }

    for (const [turn, summary] of turns) {
      // 1. Once a floor has been regenerated, continued, or edited, hide stale
      // truncation/error/retry banners left by its original turn.
      for (const targetSeq of summary.floorTargets) {
        if (isSupersededOverlay(this.overlaysByTarget.get(targetSeq))) {
          hiddenNoticeTurns.add(turn)
          break
        }
      }
      if (!summary.closed) continue
      // 2. Hide any earlier failed turn that produced no valid story reply once
      // a later turn exists (retry / model switch / regenerate / continue).
      if (summary.hasFailure && !summary.hasSettledReply && turn < maxTurn) {
        hiddenWholeTurns.add(turn)
        continue
      }
      // 3. Hide closed trigger-only turns (no visible user bubble, no own reply):
      //    - successful regenerate/continue turns whose output projected onto an
      //      earlier floor (removes orphan empty `turn-process` chrome), AND
      //    - failed trigger-only turns once superseded by a newer turn.
      if (!summary.hasUser && !summary.hasSettledReply
        && ((!summary.hasFailure && !summary.hasMaxTokens) || turn < maxTurn)) {
        hiddenWholeTurns.add(turn)
      }
    }

    return { hiddenWholeTurns, hiddenNoticeTurns }
  }

  private applyTurnVisibility(
    node: ChatConversationViewNode,
    hiddenWholeTurns: ReadonlySet<number>,
    hiddenNoticeTurns: ReadonlySet<number>,
  ): ChatConversationViewNode {
    const info = nodeTurnLocation(node)
    if (info === undefined) return node
    if (hiddenWholeTurns.has(info.turn)) {
      return withVisibility(node, 'hidden')
    }
    const candidate = node as ChatNode
    if (
      hiddenNoticeTurns.has(info.turn)
      && (candidate.kind === 'turn-max-tokens' || candidate.kind === 'turn-error' || candidate.kind === 'model-retry')
    ) {
      return withVisibility(node, 'hidden')
    }
    return node
  }

  replace(nodes: readonly ChatConversationViewNode[]): readonly ChatConversationViewNode[] {
    this.cardsBySeq.clear()
    this.overlaysByTarget.clear()
    this.nodeKeysByTarget.clear()
    this.isTavernSession = false
    for (const node of nodes) {
      const candidate = node as ChatNode
      if (candidate.kind === 'tavern-card' || candidate.kind === 'tavern-greeting' || candidate.kind === 'tavern-overlay') {
        this.isTavernSession = true
      }
      if (candidate.kind === 'tavern-overlay') {
        this.overlaysByTarget.set(candidate.data.targetSeq, candidate.data)
      } else {
        this.indexTarget(node)
      }
    }
    const projected = nodes.map((node) => {
      const targetSeq = this.targetSeqFor(node)
      return targetSeq === undefined
        ? this.markTavernDefaults(node)
        : this.applyOverlay(node, this.overlaysByTarget.get(targetSeq))
    })
    if (!this.isTavernSession) return projected
    const { hiddenWholeTurns, hiddenNoticeTurns } = this.computeHiddenTurns(projected)
    if (hiddenWholeTurns.size === 0 && hiddenNoticeTurns.size === 0) return projected
    return projected.map(node => this.applyTurnVisibility(node, hiddenWholeTurns, hiddenNoticeTurns))
  }

  apply(upserts: readonly ChatConversationViewNode[], store: ChatNodeStore): readonly ChatConversationViewNode[] {
    const affectedTargets = new Set<number>()
    const byKey = new Map<string, ChatConversationViewNode>()
    const wasTavern = this.isTavernSession

    for (const node of upserts) {
      const candidate = node as ChatNode
      if (candidate.kind === 'tavern-card' || candidate.kind === 'tavern-greeting' || candidate.kind === 'tavern-overlay') {
        this.isTavernSession = true
      }
      if (candidate.kind === 'tavern-overlay') {
        this.overlaysByTarget.set(candidate.data.targetSeq, candidate.data)
        affectedTargets.add(candidate.data.targetSeq)
        byKey.set(node.key, node)
        continue
      }
      this.indexTarget(node)
      if (candidate.kind === 'tavern-card') {
        // 补载旧页时，选中事件可能比它引用的角色卡更早到达。
        for (const [target, overlay] of this.overlaysByTarget) {
          if (target < candidate.data.seq && candidate.data.seq < (overlay.selectionSeq ?? 0)) affectedTargets.add(target)
        }
      }
      const targetSeq = this.targetSeqFor(node)
      byKey.set(
        node.key,
        targetSeq === undefined
          ? this.markTavernDefaults(node)
          : this.applyOverlay(node, this.overlaysByTarget.get(targetSeq)),
      )
    }

    if (!wasTavern && this.isTavernSession) {
      for (const existing of store.values()) {
        if (byKey.has(existing.key)) continue
        const marked = this.markTavernDefaults(existing)
        if (marked !== existing) byKey.set(existing.key, marked)
      }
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

    if (this.isTavernSession) {
      const merged = new Map<string, ChatConversationViewNode>()
      for (const existing of store.values()) merged.set(existing.key, existing)
      for (const [key, node] of byKey) merged.set(key, node)
      const { hiddenWholeTurns, hiddenNoticeTurns } = this.computeHiddenTurns(merged.values())
      if (hiddenWholeTurns.size > 0 || hiddenNoticeTurns.size > 0) {
        for (const [key, node] of merged) {
          const updated = this.applyTurnVisibility(node, hiddenWholeTurns, hiddenNoticeTurns)
          if (updated !== node) byKey.set(key, updated)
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
