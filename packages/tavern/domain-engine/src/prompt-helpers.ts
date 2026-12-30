/**
 * Pure message, transcript, system-prefix and preview helpers shared by the
 * Pure Tavern prompt assembler.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/prompt-helpers
 */

import {
  createSystemMessage,
  createUserMessage,
  type Message,
} from '@deepseek-ai/dsh-llm'
import {
  foldSurface,
  tavernMessageProjections,
  type SessionEvent,
  type SessionSeq,
} from '@deepseek-ai/dsh-session'
import {
  estimateTavernTokens,
  extractMessageText,
  indexEventsBySeq,
  resolveFoldedFloorMessage,
  type CachedSessionSurface,
} from './session-state.ts'
import type {
  TavernPromptBudgetSummary,
  TavernPromptPreview,
  TavernPromptPreviewMessage,
  TavernWritingSkillActivationDetail,
  WorldInfoActivationDetail,
} from './types.ts'

/** Settlement shape matching `@deepseek-ai/dsh-agent` `'agent/assemble-request'` payload. */
export type TavernStepSettlementLike =
  | { readonly kind: 'append' }
  | { readonly kind: 'swipe'; readonly targetSeq: SessionSeq; readonly swipeIndex: number; readonly guidance?: string }
  | { readonly kind: 'continue'; readonly targetSeq: SessionSeq; readonly swipeIndex?: number }

/**
 * Build one user-role story instruction. Post-history preset slots, card
 * instructions, the MVU summary, narrative damper, regenerate or continue
 * notes, and World Info entries authored with role `system` at a depth all use
 * this role because several chat gateways (for example WorkBuddy/Tencent)
 * only accept one leading system message and turn any later system-role
 * instruction into an upstream content refusal.
 */
export function createStoryInstructionMessage(text: string): Message {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** A roleplay turn: user or assistant prose, excluding harness-injected context snapshots. */
export function isRoleplayTurn(message: Message): message is Message & { readonly role: 'user' | 'assistant' } {
  if (message.role === 'assistant') return true
  if (message.role !== 'user') return false
  const kind: string = message.source.kind
  return kind !== 'runtime-context' && kind !== 'time-context'
}

/** Build effective surface message sequence strictly before or through a settlement target. */
export function buildSlicedTranscript(
  events: readonly SessionEvent[],
  settlement: TavernStepSettlementLike | undefined,
  cachedFullFold?: Pick<CachedSessionSurface, 'eventBySeq' | 'folded'>,
): { readonly messages: readonly Message[]; readonly regenerationNote?: string; readonly continueTarget?: Message } {
  if (settlement?.kind === 'swipe') {
    const targetSeq = settlement.targetSeq
    const prefixEvents = events.filter(e => e.seq < targetSeq)
    const prefixBySeq = indexEventsBySeq(prefixEvents)
    const folded = foldSurface(prefixEvents, [...tavernMessageProjections])
    const msgs: Message[] = []
    for (const seq of folded.nodes) {
      const projected = resolveFoldedFloorMessage(prefixEvents, folded, seq, prefixBySeq)
      // A fold node without a projected message is skipped, so a filtered floor
      // cannot reach the history.
      /* v8 ignore next -- every folded node of a swipe prefix projects */
      if (projected !== undefined) msgs.push(projected)
    }
    const targetEvent = events.find(e => e.seq === targetSeq)
    const guidance = settlement.guidance?.trim()
    let note: string
    if (guidance) {
      const throughEvents = events.filter(e => e.seq <= targetSeq)
      const throughFolded = foldSurface(throughEvents, [...tavernMessageProjections])
      const fallbackMsg = targetEvent !== undefined && (targetEvent.type === 'assistant/message' || targetEvent.type === 'tavern/greeting')
        ? targetEvent.data.message
        : undefined
      const currentDraft = resolveFoldedFloorMessage(throughEvents, throughFolded, targetSeq) ?? fallbackMsg
      const draftText = currentDraft !== undefined ? extractMessageText(currentDraft).trim() : ''
      note = draftText
        ? `[Current Draft to Revise]\n${draftText}\n\n[Revision Guidance]\n${guidance}\n`
          + 'Revise the current draft above according to the user\'s guidance while preserving continuity with the conversation.'
        : `[Regenerate Response Guidance]\n${guidance}\nGenerate an alternative response following the user's guidance above.`
    } else {
      note = targetEvent?.type === 'tavern/greeting'
        ? '[Generate an alternative opening scene greeting matching the character profile and scenario.]'
        : '[Regenerate a fresh alternative response continuing naturally from the above conversation.]'
    }
    return { messages: msgs, regenerationNote: note }
  }

  if (settlement?.kind === 'continue') {
    const targetSeq = settlement.targetSeq
    const prefixEvents = events.filter(e => e.seq <= targetSeq)
    const prefixBySeq = indexEventsBySeq(prefixEvents)
    const folded = foldSurface(prefixEvents, [...tavernMessageProjections])
    const msgs: Message[] = []
    let targetMessage: Message | undefined
    for (const seq of folded.nodes) {
      const projected = resolveFoldedFloorMessage(prefixEvents, folded, seq, prefixBySeq)
      /* v8 ignore next -- every folded node of a continue prefix projects */
      if (projected !== undefined) {
        msgs.push(projected)
        if (seq === targetSeq) targetMessage = projected
      }
    }
    return {
      messages: msgs,
      ...(targetMessage !== undefined ? { continueTarget: targetMessage } : {}),
    }
  }

  const eventBySeq = cachedFullFold?.eventBySeq ?? indexEventsBySeq(events)
  const folded = cachedFullFold?.folded ?? foldSurface(events, [...tavernMessageProjections])
  const msgs: Message[] = []
  for (const seq of folded.nodes) {
    const projected = resolveFoldedFloorMessage(events, folded, seq, eventBySeq)
    /* v8 ignore next -- every folded node of the full log projects */
    if (projected !== undefined) msgs.push(projected)
  }
  return { messages: msgs }
}

/**
 * Guarantee that no `system` message ever appears after a non-system message
 * (gateways like WorkBuddy/Tencent reject trailing `system` turns). When
 * `collapseLeading` is true, also fold consecutive leading `system` messages
 * into a single structured message.
 */
export function ensureSingleLeadingSystem(
  messages: readonly Message[],
): readonly Message[] {
  const leading = mergeLeadingSystemMessages(messages)
  let seenNonSystem = false
  let rewritten = false
  const out: Message[] = []
  for (const msg of leading) {
    if (msg.role !== 'system') {
      seenNonSystem = true
      out.push(msg)
    } else if (!seenNonSystem) {
      out.push(msg)
    } else {
      rewritten = true
      out.push(createStoryInstructionMessage(extractMessageText(msg)))
    }
  }
  return rewritten ? out : leading
}

/**
 * Collapse consecutive leading `system` messages into a single structured `system` message.
 * Preserves any non-system message and everything that follows it.
 */
export function mergeLeadingSystemMessages(messages: readonly Message[]): readonly Message[] {
  const leadingTexts: string[] = []
  let idx = 0
  while (idx < messages.length) {
    const msg = messages[idx]
    if (msg === undefined || msg.role !== 'system') break
    const text = extractMessageText(msg).trim()
    if (text !== '') leadingTexts.push(text)
    idx += 1
  }
  if (leadingTexts.length <= 1) return messages
  return [
    createSystemMessage(leadingTexts.join('\n\n')),
    ...messages.slice(idx),
  ]
}

/** Build bounded per-message preview rows for `inspectTavernPromptAssembly`. */
export function buildPromptPreviewMessages(
  messages: readonly Message[],
  previewLimit: number,
): TavernPromptPreviewMessage[] {
  return messages.map((msg) => {
    const rawText = extractMessageText(msg)
    const chars = rawText.length
    const kind = 'kind' in msg.source ? msg.source.kind : 'model'
    return {
      role: msg.role,
      chars,
      source: kind,
      preview: previewLimit > 0 && chars > previewLimit
        ? rawText.slice(0, previewLimit)
        : rawText,
    }
  })
}

/** Count non-leading system messages after the first outbound message. */
export function countTrailingSystemMessages(messages: readonly TavernPromptPreviewMessage[]): number {
  return messages.slice(1).filter(m => m.role === 'system').length
}

/** Sum token estimates for every message in an outbound prompt. */
export function estimateMessagesTokens(messages: readonly Message[]): number {
  return messages.reduce((sum, msg) => sum + estimateTavernTokens(extractMessageText(msg)), 0)
}

/** Build the read-only preview payload returned by `inspectTavernPromptAssembly`. */
export function buildTavernPromptPreview(opts: {
  readonly presetId: string
  readonly presetName: string
  readonly mergeSystemMessages: boolean
  readonly promptMode: TavernPromptPreview['promptMode']
  readonly messages: readonly TavernPromptPreviewMessage[]
  readonly totalChars: number
  readonly estimatedTokens: number
  readonly diag?: {
    readonly damperTriggered: boolean
    readonly authorsNoteInjected: boolean
    readonly budgetSummary?: TavernPromptBudgetSummary | undefined
    readonly activatedWorldInfoIds: readonly string[]
    readonly activatedWorldInfoDetails: readonly WorldInfoActivationDetail[]
    readonly activatedWritingSkillIds: readonly string[]
    readonly activatedWritingSkillDetails: readonly TavernWritingSkillActivationDetail[]
    readonly activeCastIds: readonly string[]
    readonly recalledFloorNumbers: readonly number[]
    readonly groupSpeakerCardId?: string | undefined
    readonly groupSpeakerName?: string | undefined
    readonly estimatedTokens?: number | undefined
    readonly worldInfoChars: number
    readonly castChars: number
    readonly writingSkillsChars: number
    readonly memoriesChars: number
    readonly historyChars: number
    readonly userProfileChars: number
    readonly cardSystemChars: number
    readonly mesExampleChars: number
    readonly postHistoryChars: number
  } | undefined
  readonly sampling: TavernPromptPreview['sampling']
  readonly provider?: string | undefined
  readonly model?: string | undefined
}): TavernPromptPreview {
  const { diag } = opts
  return {
    presetId: opts.presetId,
    presetName: opts.presetName,
    mergeSystemMessages: opts.mergeSystemMessages,
    promptMode: opts.promptMode,
    trailingSystemCount: countTrailingSystemMessages(opts.messages),
    damperTriggered: diag?.damperTriggered ?? false,
    ...(diag?.authorsNoteInjected ? { authorsNoteInjected: true } : {}),
    ...(diag?.budgetSummary !== undefined ? { budgetSummary: diag.budgetSummary } : {}),
    ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    sampling: opts.sampling,
    activatedWorldInfoIds: diag?.activatedWorldInfoIds ?? [],
    ...(diag !== undefined && diag.activatedWorldInfoDetails.length > 0
      ? { activatedWorldInfoDetails: diag.activatedWorldInfoDetails }
      : {}),
    ...(diag !== undefined && diag.activatedWritingSkillIds.length > 0
      ? { activatedWritingSkillIds: diag.activatedWritingSkillIds }
      : {}),
    ...(diag !== undefined && diag.activatedWritingSkillDetails.length > 0
      ? { activatedWritingSkillDetails: diag.activatedWritingSkillDetails }
      : {}),
    ...(diag !== undefined && diag.activeCastIds.length > 0
      ? { activeCastIds: diag.activeCastIds }
      : {}),
    ...(diag !== undefined && diag.recalledFloorNumbers.length > 0
      ? { recalledFloorNumbers: diag.recalledFloorNumbers }
      : {}),
    ...(diag?.groupSpeakerCardId !== undefined ? { groupSpeakerCardId: diag.groupSpeakerCardId } : {}),
    ...(diag?.groupSpeakerName !== undefined ? { groupSpeakerName: diag.groupSpeakerName } : {}),
    breakdown: {
      userProfileChars: diag?.userProfileChars ?? 0,
      cardSystemChars: diag?.cardSystemChars ?? 0,
      mesExampleChars: diag?.mesExampleChars ?? 0,
      postHistoryChars: diag?.postHistoryChars ?? 0,
      worldInfoChars: diag?.worldInfoChars ?? 0,
      castChars: diag?.castChars ?? 0,
      writingSkillsChars: diag?.writingSkillsChars ?? 0,
      memoriesChars: diag?.memoriesChars ?? 0,
      historyChars: diag?.historyChars ?? 0,
    },
    totalChars: opts.totalChars,
    estimatedTokens: diag?.estimatedTokens ?? opts.estimatedTokens,
    messages: opts.messages,
  }
}
