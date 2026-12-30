import { memo, useCallback, useMemo } from 'react'
import type { InjectFace, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type { ChatFileMentions, ChatNodeViewProps, PresentationInjected, TurnTailOwnerProps } from '../contract/slots.ts'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'
import { TavernCardAvatar } from './TavernNodes.tsx'
import tavernCss from './TavernNodes.module.css'

/** Business readers owned by the assistant renderer's existing Slot registration. */
export interface AssistantNodeInjected extends PresentationInjected {
  /** Resolve against the live Session directory. @param path - Recorded path. @returns Host path. */
  resolveFilePath: (path: string) => string
  /** Resolve closing-Turn mentions with the supplied ordinary file gesture callback. */
  fileMentions: (
    owner: TurnTailOwnerProps,
    getFileTriggerProps: NonNullable<Parameters<ChatFileMentions['forClosing']>[2]>,
  ) => ReturnType<ChatFileMentions['forClosing']>
}

type AssistantNodeViewProps = ChatNodeViewProps<'assistant-step'> & InjectFace<AssistantNodeInjected>
  & PropsRenderSlots<'conversation.chat.reasoning.body' | 'conversation.chat.message.images'>

/** Streaming, settled, and interrupted Assistant states share one keyed renderer instance. */
export const AssistantNodeView = memo(function AssistantNodeView({
  node, groupPart, useDisclosure, useGroupAction, useTurnData, turnProcess, openFile, loadImage, fileMentions,
  usePresentation, renderSlot, t, sessionId, useContextMenu, resolveFilePath,
}: AssistantNodeViewProps) {
  const { getTriggerProps } = useContextMenu()
  const getFileTriggerProps = useCallback((path: string) => getTriggerProps(() => ({
    kind: 'file', value: { sessionId, path: resolveFilePath(path) },
  })), [getTriggerProps, sessionId, resolveFilePath])
  const data = node.data
  const turn = node.location.kind === 'turn' || node.location.kind === 'step'
    ? node.location.turn
    : undefined
  const tail = useTurnData('turn-tail')
  const owner = useMemo<TurnTailOwnerProps | undefined>(() => {
    if (turn?.status !== 'closed' || data.finalNode === undefined) return undefined
    if (tail?.closing?.finalNode.seq !== data.finalNode.seq) return undefined
    return { turn, seq: data.finalNode.seq, openFile }
  }, [data.finalNode, openFile, tail, turn])
  const mentions = useMemo(
    () => owner === undefined ? undefined : fileMentions(owner, getFileTriggerProps),
    [fileMentions, owner, getFileTriggerProps],
  )
  const keepReplies = usePresentation(policy => policy.foldedReplies === 'all')
  // In Pure Tavern sessions, hide reasoning by default (both while streaming
  // and after completion) until the user explicitly opens the Turn disclosure.
  const reasoningHidden = data.tavernHideReasoning === true
    ? !(turnProcess?.open ?? false)
    : (turnProcess !== undefined
      && turnProcess.foldable
      && (keepReplies
        ? groupPart !== 'reasoning'
        : turnProcess.spec.answerStep === data.step && turnProcess.spec.inlineReasoning)
      && !turnProcess.open)
  const revealProcess = useCallback(() => { turnProcess?.setOpen(true) }, [turnProcess])
  const markdown = (
    <AssistantMarkdown
      blocks={data.blocks}
      groupPart={groupPart}
      useDisclosure={useDisclosure}
      streaming={data.status === 'running'}
      textInteractionSource={data.status === 'settled' && data.finalNode?.messageId !== undefined}
      interrupted={data.status === 'interrupted'}
      loadImage={loadImage}
      reasoningHidden={reasoningHidden}
      useGroupAction={useGroupAction}
      usePresentation={usePresentation}
      renderSlot={renderSlot}
      revealProcess={revealProcess}
      mentions={mentions}
      t={t}
    />
  )
  if (groupPart === 'reasoning') return markdown
  const floorSeq = data.tavernFloor?.targetSeq ?? data.finalNode?.seq
  const speaker = data.tavernFloor?.speaker
  if (speaker === undefined && floorSeq === undefined) return markdown
  return (
    <div
      data-tavern-floor-seq={floorSeq}
      data-tavern-floor-body-seq={floorSeq}
      className={speaker !== undefined ? tavernCss.assistantFloorWrap : undefined}
    >
      {speaker !== undefined && (
        <div className={tavernCss.assistantSpeakerHeader} data-tavern-floor-speaker={speaker.cardId}>
          <TavernCardAvatar cardId={speaker.cardId} cardName={speaker.cardName} size="sm" />
          <span className={tavernCss.assistantSpeakerName}>{speaker.cardName}</span>
        </div>
      )}
      {markdown}
    </div>
  )
})
