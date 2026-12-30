/**
 * 纯酒馆原生会话业务指令实现：
 * 包含角色卡绑定、开场白/Swipe 切换、重生成、无假消息续写、原地编辑、
 * Epoch 保护物理真截断、指定 Swipe 分支创建（forkAtSwipe）及经典酒馆记录无损导入。
 *
 * @module @deepseek-ai/dsh-api-session-controller/tavern-commands
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage,
  createSystemMessage,
  createTavernGreetingMessage,
  createUserMessage,
  freezeMessage,
  type AssistantMessage,
  type Message,
  type SystemMessage,
} from '@deepseek-ai/dsh-llm'
import {
  SessionLogOffset,
  SessionSeq,
  type Session,
  type SessionEvent,
  type SessionEventInput,
  type SessionHeader,
  type SessionId,
  type SessionSeq as SessionSeqType,
} from '@deepseek-ai/dsh-session'
import {
  buildSwipeForkSeed,
  buildTavernRollbackTail,
  isTavernGreetingRebind,
  type TavernSwipeForkSelection,
} from '@deepseek-ai/dsh-session/fork'
import {
  SessionPersistenceNotFoundError,
  SessionRewriteUncertainError,
  SessionTruncationConflictError,
} from '@deepseek-ai/dsh-session-persistence'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import { ApiSessionCwdConflict, type ApiSessionAgentController } from './agent.ts'
import type {
  SessionBindCardRequest,
  SessionBindCardValue,
  SessionContinueMessageRequest,
  SessionContinueMessageValue,
  SessionEditMessageRequest,
  SessionEditMessageValue,
  SessionForkAtSwipeRequest,
  SessionForkValue,
  SessionImportClassicChatRequest,
  SessionImportClassicChatValue,
  SessionRegenerateSwipeRequest,
  SessionRegenerateSwipeValue,
  SessionSelectSwipeRequest,
  SessionSelectSwipeValue,
  SessionTruncateToFloorRequest,
  SessionTruncateToFloorValue,
} from './types.ts'

/** 从文本构造纯文本块列表（允许空串时回退为空数组或单文本块）。 */
function textBlocks(text: string): readonly [{ readonly type: 'text'; readonly text: string }] {
  return [{ type: 'text', text }]
}

/** 校验目标序列号存在且正处于当前会话可见表面。 */
function requireSurfaceEvent(session: Session, targetSeqNum: number): SessionEvent {
  let seq: SessionSeqType
  try {
    seq = SessionSeq(targetSeqNum)
  } catch {
    throw new RemoteError('gateway/bad-request', 'targetSeq must be a non-negative safe integer', {})
  }
  if (!session.surface.nodes.includes(seq)) {
    throw new RemoteError(
      'session/tavern-target-not-found',
      `floor seq ${targetSeqNum} is not active on session "${session.id}" surface`,
      { sessionId: session.id, targetSeq: targetSeqNum },
    )
  }
  // oxlint-disable-next-line typescript/no-deprecated -- 精确定位表面目标原始事件
  const event = session.snapshotEvents().find(item => item.seq === seq)
  if (event === undefined) {
    throw new RemoteError(
      'session/tavern-target-not-found',
      `event seq ${targetSeqNum} not found in session "${session.id}"`,
      { sessionId: session.id, targetSeq: targetSeqNum },
    )
  }
  return event
}

/** 只有紧随绑卡写入的同卡开场白选择才重置候选集合，单独绑卡不影响已有开场白。 */
function latestGreetingRebind(events: readonly SessionEvent[], targetSeq: SessionSeqType) {
  for (let i = events.length - 1; i > 0; i--) {
    const selection = events[i]
    const binding = events[i - 1]
    if (binding === undefined || binding.seq <= targetSeq) break
    if (selection?.type !== 'tavern/swipe-selected' || selection.data.targetSeq !== targetSeq) continue
    if (isTavernGreetingRebind(binding, selection)) return { binding, selection }
  }
  return undefined
}

/**
 * 从会话事件前缀中精确还原目标开场白或助手楼层指定 Swipe 索引的不可变消息。
 * 同时供 `selectSwipe` 与 `forkAtSwipe` 复用，避免重复推演逻辑。
 */
export function resolveSwipeCandidateMessage(
  events: readonly SessionEvent[],
  targetSeq: SessionSeqType,
  swipeIndex: number,
): AssistantMessage | undefined {
  if (!Number.isSafeInteger(swipeIndex) || swipeIndex < 0) return undefined
  const target = events.find(event => event.seq === targetSeq)
  if (target === undefined) return undefined

  let baseMessage: AssistantMessage | undefined
  let baseSeq = targetSeq
  let activeSwipe = 0
  if (target.type === 'tavern/greeting') {
    const rebind = latestGreetingRebind(events, targetSeq)
    const bound = rebind?.binding ?? [...events]
      .reverse()
      .find((event): event is SessionEvent<'tavern/card-bound'> =>
        event.type === 'tavern/card-bound' && event.seq <= targetSeq && event.data.cardId === target.data.cardId)

    if (bound !== undefined && swipeIndex < bound.data.greetings.length) {
      baseMessage = createTavernGreetingMessage({
        cardId: bound.data.cardId,
        cardName: rebind === undefined ? target.data.cardName : bound.data.cardName,
        greetingIndex: swipeIndex,
        greetingTotal: bound.data.greetings.length,
        // `swipeIndex` is a non-negative integer below this length, so the
        // element exists; `noUncheckedIndexedAccess` is what asks for the `??`.
        /* v8 ignore next -- the guard above keeps the index inside the array */
        content: textBlocks(bound.data.greetings[swipeIndex] ?? ''),
      })
    } else if (rebind === undefined && swipeIndex === target.data.greetingIndex) {
      baseMessage = target.data.message
    }
    activeSwipe = rebind?.selection.data.swipeIndex ?? target.data.greetingIndex
    baseSeq = rebind?.selection.seq ?? targetSeq
  } else if (target.type === 'assistant/message') {
    if (swipeIndex === 0) baseMessage = target.data.message
  } else {
    return undefined
  }

  // 按写入顺序解析，缺省索引的编辑只作用于当时激活的候选。
  for (const event of events) {
    if (event.seq <= baseSeq) continue
    if (event.type === 'tavern/swipe-added' || event.type === 'tavern/swipe-selected') {
      if (event.data.targetSeq !== targetSeq) continue
      if (event.type === 'tavern/swipe-selected' || event.data.activate) activeSwipe = event.data.swipeIndex
      if (event.data.swipeIndex === swipeIndex) baseMessage = event.data.message
    } else if (event.type === 'tavern/message-edited'
      && baseMessage !== undefined
      && event.data.targetSeq === targetSeq
      && (event.data.swipeIndex ?? activeSwipe) === swipeIndex
      && event.data.message.role === 'assistant') {
      baseMessage = event.data.message
    }
  }
  return baseMessage === undefined ? undefined : freezeMessage(baseMessage)
}

/** 计算既有开场白或助手楼层下一次生成应使用的下一个 Swipe 索引。 */
function nextAvailableSwipeIndex(events: readonly SessionEvent[], target: SessionEvent): number {
  let maxIndex = 0
  let baseSeq = target.seq
  if (target.type === 'tavern/greeting') {
    const rebind = latestGreetingRebind(events, target.seq)
    baseSeq = rebind?.selection.seq ?? target.seq
    maxIndex = Math.max(0, (rebind?.binding.data.greetings.length ?? target.data.greetingTotal) - 1)
  }
  for (const event of events) {
    if (event.seq > baseSeq && event.type === 'tavern/swipe-added' && event.data.targetSeq === target.seq) {
      maxIndex = Math.max(maxIndex, event.data.swipeIndex)
    }
  }
  return maxIndex + 1
}

async function requireIdleAgent(agents: ApiSessionAgentController, sessionId: SessionId): Promise<Agent> {
  const found = await agents.resolveAgent(sessionId)
  if ('error' in found) throw found.error
  if (found.agent.status !== 'idle') {
    throw new RemoteError('session/agent-busy', `session "${sessionId}" has an active generation turn`, {
      reason: 'AGENT_RUNNING',
    })
  }
  return found.agent
}

/** 绑定角色卡并发布（或无冲突更新）主开场白楼层。 */
export async function executeBindCard(
  agents: ApiSessionAgentController,
  request: SessionBindCardRequest,
): Promise<SessionBindCardValue> {
  if (!request.cardId.trim() || !request.cardName.trim()) {
    throw new RemoteError('gateway/bad-request', 'cardId and cardName must be non-empty', {})
  }
  const greetings = [...(request.greetings ?? [])]
  const rawIdx = request.initialGreetingIndex ?? 0
  const initialGreetingIndex = greetings.length === 0
    ? 0
    : Math.min(Math.max(0, Math.trunc(rawIdx)), greetings.length - 1)

  const agent = await requireIdleAgent(agents, request.sessionId)
  return agent.runMaintenance(() => {
    // oxlint-disable-next-line typescript/no-deprecated -- 检验是否存在已绑定的开场白楼层
    const events = agent.session.snapshotEvents()
    const existingGreeting = events.find(
      (event): event is SessionEvent<'tavern/greeting'> =>
        event.type === 'tavern/greeting' && agent.session.surface.nodes.includes(event.seq),
    )
    const cardBoundEvent = agent.session.append('tavern/card-bound', {
      cardId: request.cardId,
      cardName: request.cardName,
      ...request.cardRevisionId === undefined ? {} : { cardRevisionId: request.cardRevisionId },
      greetings,
      initialGreetingIndex,
      ...request.presetId === undefined ? {} : { presetId: request.presetId },
      ...request.worldInfoIds === undefined ? {} : { worldInfoIds: [...request.worldInfoIds] },
      ...request.regexIds === undefined ? {} : { regexIds: [...request.regexIds] },
      ...request.characterBookName === undefined ? {} : { characterBookName: request.characterBookName },
      ...request.userName === undefined || !request.userName.trim() ? {} : { userName: request.userName.trim() },
    })

    if (greetings.length === 0) {
      return Promise.resolve({ cardBoundSeq: cardBoundEvent.seq })
    }

    const message = createTavernGreetingMessage({
      cardId: request.cardId,
      cardName: request.cardName,
      greetingIndex: initialGreetingIndex,
      greetingTotal: greetings.length,
      // `initialGreetingIndex` is clamped to `greetings.length - 1` above and
      // this branch has a non-empty list, so the element exists.
      /* v8 ignore next -- the clamp above keeps the index inside the array */
      content: textBlocks(greetings[initialGreetingIndex] ?? ''),
    })

    if (existingGreeting !== undefined && request.rebindGreeting !== false) {
      agent.session.append('tavern/swipe-selected', {
        targetSeq: existingGreeting.seq,
        swipeIndex: initialGreetingIndex,
        message,
      })
      return Promise.resolve({ cardBoundSeq: cardBoundEvent.seq, greetingSeq: existingGreeting.seq })
    }

    if (existingGreeting === undefined) {
      const greetingEvent = agent.session.append('tavern/greeting', {
        cardId: request.cardId,
        cardName: request.cardName,
        greetingIndex: initialGreetingIndex,
        greetingTotal: greetings.length,
        message,
      }, { surfaceOp: 'append' })
      return Promise.resolve({ cardBoundSeq: cardBoundEvent.seq, greetingSeq: greetingEvent.seq })
    }

    return Promise.resolve({ cardBoundSeq: cardBoundEvent.seq, greetingSeq: existingGreeting.seq })
  })
}

/** 在指定开场白或助手楼层的候选分支（Swipe）间切换并持久化激活投影。 */
export async function executeSelectSwipe(
  agents: ApiSessionAgentController,
  request: SessionSelectSwipeRequest,
): Promise<SessionSelectSwipeValue> {
  if (!Number.isSafeInteger(request.swipeIndex) || request.swipeIndex < 0) {
    throw new RemoteError('gateway/bad-request', 'swipeIndex must be a non-negative safe integer', {})
  }
  const agent = await requireIdleAgent(agents, request.sessionId)
  return agent.runMaintenance(() => {
    const target = requireSurfaceEvent(agent.session, request.targetSeq)
    // oxlint-disable-next-line typescript/no-deprecated -- 回溯全部候选 branches 与编辑记录
    const events = agent.session.snapshotEvents()
    const message = resolveSwipeCandidateMessage(events, target.seq, request.swipeIndex)
    if (message === undefined) {
      throw new RemoteError(
        'session/tavern-target-not-found',
        `swipe ${request.swipeIndex} does not exist on floor ${request.targetSeq}`,
        { sessionId: request.sessionId, targetSeq: request.targetSeq },
      )
    }
    const committed = agent.session.append('tavern/swipe-selected', {
      targetSeq: target.seq,
      swipeIndex: request.swipeIndex,
      message,
    })
    return Promise.resolve({ seq: committed.seq, swipeIndex: request.swipeIndex })
  })
}

/** 围绕既有开场白或助手楼层触发无假消息重生成，新输出流式结算为新候选分支（Swipe）。 */
export async function executeRegenerateSwipe(
  agents: ApiSessionAgentController,
  request: SessionRegenerateSwipeRequest,
): Promise<SessionRegenerateSwipeValue> {
  const agent = await requireIdleAgent(agents, request.sessionId)
  return agent.runMaintenance(() => {
    const target = requireSurfaceEvent(agent.session, request.targetSeq)
    if (target.type !== 'tavern/greeting' && target.type !== 'assistant/message') {
      throw new RemoteError(
        'gateway/bad-request',
        `floor ${request.targetSeq} (${target.type}) does not support assistant swipe regeneration`,
        {},
      )
    }
    // oxlint-disable-next-line typescript/no-deprecated -- 统计当前楼层最大 Swipe 编号
    const events = agent.session.snapshotEvents()
    const nextSwipeIndex = nextAvailableSwipeIndex(events, target)
    const guidance = request.guidance?.trim()
    agent.followup(createUserMessage({
      content: [],
      source: {
        kind: 'tavern-trigger',
        mode: 'regenerate',
        targetSeq: target.seq,
        swipeIndex: nextSwipeIndex,
        ...(guidance ? { guidance } : {}),
      },
    }))
    return Promise.resolve({ accepted: true, targetSeq: target.seq, swipeIndex: nextSwipeIndex })
  })
}

/** 触发继续生成：围绕既有开场白/助手楼层原地续写，或在开场白之后直接续发新回复。 */
export async function executeContinueMessage(
  agents: ApiSessionAgentController,
  request: SessionContinueMessageRequest,
): Promise<SessionContinueMessageValue> {
  const agent = await requireIdleAgent(agents, request.sessionId)
  return agent.runMaintenance(() => {
    if (request.targetSeq === undefined || request.replyAsNewTurn === true) {
      const targetSeq = request.targetSeq === undefined
        ? undefined
        : requireSurfaceEvent(agent.session, request.targetSeq).seq
      agent.followup(createUserMessage({
        content: [],
        source: {
          kind: 'tavern-trigger',
          mode: 'reply',
          ...(targetSeq === undefined ? {} : { targetSeq }),
        },
      }))
      return Promise.resolve({ accepted: true })
    }

    const target = requireSurfaceEvent(agent.session, request.targetSeq)
    if (target.type !== 'tavern/greeting' && target.type !== 'assistant/message') {
      throw new RemoteError(
        'gateway/bad-request',
        `floor ${request.targetSeq} (${target.type}) cannot be continued in place; omit targetSeq or pass replyAsNewTurn`,
        {},
      )
    }
    agent.followup(createUserMessage({
      content: [],
      source: {
        kind: 'tavern-trigger',
        mode: 'continue',
        targetSeq: target.seq,
        ...(request.swipeIndex === undefined ? {} : { swipeIndex: request.swipeIndex }),
      },
    }))
    return Promise.resolve({ accepted: true })
  })
}

/** 原地编辑任意对话楼层文本（用户/助手/开场白/系统），保留位置并触发模型投影重算。 */
export async function executeEditMessage(
  agents: ApiSessionAgentController,
  request: SessionEditMessageRequest,
): Promise<SessionEditMessageValue> {
  const agent = await requireIdleAgent(agents, request.sessionId)
  return agent.runMaintenance(() => {
    const target = requireSurfaceEvent(agent.session, request.targetSeq)
    const current = agent.session.deriveEventMessage(target)
    if (current === null) {
      throw new RemoteError(
        'session/tavern-target-not-found',
        `floor ${request.targetSeq} has no editable message projection`,
        { sessionId: request.sessionId, targetSeq: request.targetSeq },
      )
    }
    if (current.role === 'tool' || current.role === 'developer') {
      throw new RemoteError('gateway/bad-request', `${current.role} messages cannot be edited with tavern editMessage`, {})
    }
    const preservedNonText = request.preserveAttachments === false
      ? []
      : current.content.filter(block => block.type !== 'text')
    const content = [...textBlocks(request.text), ...preservedNonText]
    const editor = request.editor ?? current.role
    const source = {
      kind: 'tavern-edit' as const,
      editor,
      baseKind: current.source.kind,
    }
    let updatedMessage: Message
    if (current.role === 'user') {
      updatedMessage = freezeMessage({ id: current.id, role: 'user', content, source })
    } else if (current.role === 'assistant') {
      updatedMessage = freezeMessage({ id: current.id, role: 'assistant', content, source })
    } else {
      updatedMessage = freezeMessage({ id: current.id, role: 'system', content, source })
    }

    const committed = agent.session.append('tavern/message-edited', {
      targetSeq: target.seq,
      ...(request.swipeIndex === undefined ? {} : { swipeIndex: request.swipeIndex }),
      editor,
      message: updatedMessage,
    })
    return Promise.resolve({ seq: committed.seq })
  })
}

/**
 * 在同一写锁内原子回溯楼层，确认持久化后重开原活跃会话。
 * @param ctx - 会话与存储服务。
 * @param agents - 管理活跃会话的控制器。
 * @param request - 保留前缀、预期代次与重开选项。
 * @param signal - 主机侧可选的提交前取消信号。
 * @returns 已提交的代次与包含保留楼层修订的事件总数。
 */
export async function executeTruncateToFloor(
  ctx: Context,
  agents: ApiSessionAgentController,
  request: SessionTruncateToFloorRequest,
  signal?: AbortSignal,
): Promise<SessionTruncateToFloorValue> {
  signal?.throwIfAborted()
  if (!Number.isSafeInteger(request.retainedCount) || request.retainedCount < 0) {
    throw new RemoteError('gateway/bad-request', 'retainedCount must be a non-negative safe integer', {})
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) {
    throw new RemoteError('gateway/internal', 'session persistence is not mounted', {})
  }

  const liveAgent = ctx.agents.get(request.sessionId)
  if (liveAgent !== undefined && liveAgent.status !== 'idle') {
    throw new RemoteError('session/agent-busy', `cannot truncate session "${request.sessionId}" while a turn is running`, {
      reason: 'AGENT_RUNNING',
    })
  }
  if (liveAgent !== undefined) {
    await liveAgent.whenIdle()
    await agents.disposeAgent(request.sessionId)
  }

  let result: SessionTruncateToFloorValue | SessionRewriteUncertainError | undefined
  try {
    const { sessionId, retainedCount, expectedGeneration } = request
    const options = signal === undefined ? {} : { signal }
    const writer = await persistence.open(sessionId, 'write', options)
    try {
      if (writer.rewriteFrom === undefined) {
        throw new RemoteError('gateway/internal', '当前存储后端不支持原子回溯（rewriteFrom），未修改会话日志。', {})
      }
      const suffix = retainedCount === 0 ? [] : (await writer.read(retainedCount, undefined, options)).events
      const replacementEvents = buildTavernRollbackTail(suffix, retainedCount)
      try {
        result = await writer.rewriteFrom(retainedCount, replacementEvents, {
          ...options,
          ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
        })
      } catch (error) {
        if (!(error instanceof SessionRewriteUncertainError)) throw error
        result = error
      }
      // 两种结果都已替换日志；释放写锁之前清除旧投影。
      await ctx.get('sessionProjectionCache')?.invalidate(sessionId)
      if (result instanceof SessionRewriteUncertainError) throw result
    } finally {
      await writer.close()
    }
  } catch (error: unknown) {
    // 清理失败不能把已经发生的替换误报为未提交，尤其不能掩盖需要核对日志的情形。
    if (result instanceof SessionRewriteUncertainError) throw new RemoteError('gateway/internal', result.message, {})
    if (result !== undefined) {
      throw new RemoteError('gateway/internal', `回溯已提交至第 ${result.generation} 代，但清理失败，请重新打开会话并核对内容。`, {})
    }
    if (error instanceof RemoteError) throw error
    if (error instanceof SessionTruncationConflictError) {
      throw new RemoteError('session/truncation-conflict', error.message, {
        sessionId: error.sessionId,
        expectedGeneration: error.expectedGeneration,
        actualGeneration: error.actualGeneration,
      })
    }
    if (signal?.aborted && error === signal.reason) throw error
    if (error instanceof SessionPersistenceNotFoundError) {
      throw new RemoteError('session/not-found', error.message, { sessionId: request.sessionId })
    }
    if (error instanceof RangeError) {
      throw new RemoteError('gateway/bad-request', error.message, {})
    }
    throw new RemoteError('gateway/internal', `failed to truncate session "${request.sessionId}": ${String(error)}`, {})
  }

  if (liveAgent !== undefined || request.reactivate === true) {
    const restored = await agents.resolveAgent(request.sessionId)
    if ('error' in restored) throw restored.error
  }
  return result
}

/** 基于父会话指定边界与激活候选分支（Swipe）克隆独立纯酒馆分支。 */
export async function executeForkAtSwipe(
  ctx: Context,
  agents: ApiSessionAgentController,
  resolveWorkspace: (header: SessionHeader) => Promise<Workspace | undefined>,
  request: SessionForkAtSwipeRequest,
): Promise<SessionForkValue> {
  let observed: SessionObservation
  try {
    observed = await ctx.sessionQuery.observeSession(request.sessionId)
  } catch (error: unknown) {
    if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
      throw new RemoteError('session/not-found', `session "${request.sessionId}" not found`, {
        sessionId: request.sessionId,
      })
    }
    throw new RemoteError('gateway/internal', `fork source unavailable for "${request.sessionId}": ${String(error)}`, {})
  }
  using source = observed
  const lastEvent = source.events.at(-1)
  if (lastEvent === undefined) {
    throw new RemoteError('session/fork-unavailable', `session "${request.sessionId}" has no events to fork from`, {
      sessionId: request.sessionId,
    })
  }
  const fallbackSeq = lastEvent.seq
  let boundary: SessionSeqType
  try {
    boundary = request.atSeq === undefined ? fallbackSeq : SessionSeq(request.atSeq)
  } catch {
    throw new RemoteError('gateway/bad-request', 'atSeq must be a non-negative safe integer', {})
  }
  if (boundary >= source.events.length || source.events[boundary]?.seq !== boundary) {
    throw new RemoteError(
      'session/fork-unavailable',
      `event ${boundary} does not exist in session "${request.sessionId}"`,
      { sessionId: request.sessionId },
    )
  }

  let swipeSelection: TavernSwipeForkSelection | undefined
  if (request.swipeSelection !== undefined) {
    const targetSeq = SessionSeq(request.swipeSelection.targetSeq)
    if (targetSeq > boundary) {
      throw new RemoteError(
        'gateway/bad-request',
        `swipeSelection.targetSeq (${targetSeq}) cannot exceed fork boundary (${boundary})`,
        {},
      )
    }
    const candidate = resolveSwipeCandidateMessage(
      source.events,
      targetSeq,
      request.swipeSelection.swipeIndex,
    )
    if (candidate === undefined) {
      throw new RemoteError(
        'session/tavern-target-not-found',
        `swipe ${request.swipeSelection.swipeIndex} on floor ${targetSeq} unavailable within fork boundary`,
        { sessionId: request.sessionId, targetSeq: request.swipeSelection.targetSeq },
      )
    }
    swipeSelection = {
      targetSeq,
      swipeIndex: request.swipeSelection.swipeIndex,
      message: candidate,
    }
  }

  const seed = buildSwipeForkSeed(source.events, boundary, swipeSelection)
  const workspace = await resolveWorkspace(source.header)
  const childId = brandString<SessionId>(`session-${randomUUID()}`)
  const composition = await agents.composeAgent(agents.presetForObservation(source))
  const { provider, model } = ctx.agentDefaultModel.currentSelection()
  const handle = await ctx.agents.create({
    sessionId: childId,
    seed,
    inheritedEventCount: SessionLogOffset(boundary + 1),
    meta: {
      ...(source.header.cwd === undefined ? {} : { cwd: source.header.cwd }),
      isSeeded: true,
      ...(composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset }),
    },
    agentOptions: { provider, model },
    setup: composition.setup,
  })
  agents.trackHandle(childId, handle)
  if (workspace !== undefined) {
    await workspace.attachSession(childId)
  }
  return { sessionId: childId }
}

/**
 * 将经典聊天记录导入空会话；原会话已有对话时另建会话。
 * @param ctx - 提供会话、工作区和持久化服务。
 * @param agents - 负责认领或新建会话。
 * @param defaultCwd - 未指定目录也没有可继承目录时使用的路径。
 * @param request - 待导入的开场白、聊天记录和可选的目标会话。
 * @returns 实际写入的会话标识及导入条数。
 */
export async function executeImportClassicChat(
  ctx: Context,
  agents: ApiSessionAgentController,
  defaultCwd: string,
  request: SessionImportClassicChatRequest,
): Promise<SessionImportClassicChatValue> {
  if (request.messages.length === 0 && (!request.greetings || request.greetings.length === 0)) {
    throw new RemoteError('gateway/bad-request', 'importClassicChat requires at least one greeting or message', {})
  }
  const format = request.format ?? 'jsonl'
  const { sessionId } = request
  let workspace: Workspace | undefined
  let cwd = request.cwd
  if (cwd === undefined && sessionId !== undefined) {
    workspace = ctx.workspaceRegistry.list().find(entry => entry.sessionIds.includes(sessionId))
    // 复用会话要求目录字符串完全相同；工作区路径经过规范化，可能与会话头中的原始写法不同。
    cwd = ctx.agents.get(sessionId)?.session.header.cwd
      ?? (await ctx.get('sessionPersistence')?.stat(sessionId))?.header.cwd
      ?? workspace?.path
  }
  const placement = {
    cwd: cwd ?? defaultCwd,
    reusable: (id: SessionId) => !ctx.workspaceRegistry.archivedSessionIds.includes(id),
  }
  const created = await agents.createSession({
    ...placement,
    ...(sessionId === undefined ? {} : { sessionId }),
  }).catch((error: unknown) => {
    // 显式改选目录时另建会话，不能把原标识迁到其他目录。
    if (request.cwd !== undefined && error instanceof ApiSessionCwdConflict) return agents.createSession(placement)
    throw error
  })
  const agent = created.agent
  if (workspace !== undefined && agent.id !== sessionId) await workspace.attachSession(agent.id)
  let turnCounter = 0

  const importedCount = await agent.runMaintenance(() => {
    const batch: SessionEventInput[] = []
    if (request.cardId !== undefined && request.cardName !== undefined) {
      batch.push([
        'tavern/card-bound',
        {
          cardId: request.cardId,
          cardName: request.cardName,
          ...request.cardRevisionId === undefined ? {} : { cardRevisionId: request.cardRevisionId },
          greetings: [...(request.greetings ?? [])],
          initialGreetingIndex: request.initialGreetingIndex ?? 0,
          ...request.presetId === undefined ? {} : { presetId: request.presetId },
          ...request.worldInfoIds === undefined ? {} : { worldInfoIds: [...request.worldInfoIds] },
          ...request.regexIds === undefined ? {} : { regexIds: [...request.regexIds] },
        },
      ])
    }

    let inOpenTurn = false
    const startTurnIfNeeded = () => {
      if (inOpenTurn) return
      turnCounter += 1
      batch.push(['turn/start', { turn: turnCounter }])
      inOpenTurn = true
    }
    const closeTurnIfOpen = () => {
      if (!inOpenTurn) return
      batch.push(['turn/end', { turn: turnCounter, reason: { kind: 'completed' } }])
      inOpenTurn = false
    }
    const emitSystemTurn = (text: string) => {
      closeTurnIfOpen()
      turnCounter += 1
      const sysTurn = turnCounter
      // v4 格式校验要求 system/message 处于正数 turn/step 内且 source.kind === 'plugin'，并以首条 system/message 确立受保护头节点
      const sysMsg = freezeMessage<SystemMessage>(createSystemMessage(text))
      batch.push(
        ['turn/start', { turn: sysTurn }],
        ['step/start', { turn: sysTurn, step: 1 }],
        ['system/message', { turn: sysTurn, step: 1, message: sysMsg }, { surfaceOp: 'append' }],
        ['step/end', { turn: sysTurn, step: 1 }],
        ['turn/end', { turn: sysTurn, reason: { kind: 'completed' } }],
      )
    }

    // 导入逐楼层：先提交已有批次，遇到含 swipes 的助手消息时需要精确拿到目标 seq 再挂接候选分支
    const flushBatch = () => {
      if (batch.length === 0) return
      agent.session.append(batch.splice(0))
    }

    // 在开场白与任何消息之前建立受保护的 system/message 头，保证续聊及回溯至开场白后再物理截断始终合法
    const leadingSystem = request.messages[0]?.role === 'system' ? request.messages[0] : undefined
    emitSystemTurn(leadingSystem?.text ?? '')

    let imported = 0
    for (const [index, entry] of request.messages.entries()) {
      imported += 1
      if (index === 0 && leadingSystem !== undefined) continue

      if (entry.role === 'assistant' && request.cardId !== undefined && ((index === 0) || (index === 1 && leadingSystem !== undefined))) {
        const greetingSwipes = entry.swipes && entry.swipes.length > 0 ? entry.swipes : [entry.text]
        const activeIdx = Math.min(Math.max(0, entry.swipeIndex ?? 0), greetingSwipes.length - 1)
        const msg = createTavernGreetingMessage({
          cardId: request.cardId,
          ...(request.cardName === undefined ? {} : { cardName: request.cardName }),
          greetingIndex: activeIdx,
          greetingTotal: greetingSwipes.length,
          // `activeIdx` is clamped to `greetingSwipes.length - 1` above and
          // the list is non-empty here, so the element exists.
          /* v8 ignore next -- the clamp above keeps the index inside the array */
          content: textBlocks(greetingSwipes[activeIdx] ?? entry.text),
        })
        flushBatch()
        const greetingEvent = agent.session.append('tavern/greeting', {
          cardId: request.cardId,
          cardName: request.cardName ?? entry.name ?? 'Character',
          greetingIndex: activeIdx,
          greetingTotal: greetingSwipes.length,
          message: msg,
        }, { surfaceOp: 'append' })
        for (let idx = 0; idx < greetingSwipes.length; idx++) {
          if (idx === activeIdx) continue
          const swipeMsg = createTavernGreetingMessage({
            cardId: request.cardId,
            ...(request.cardName === undefined ? {} : { cardName: request.cardName }),
            greetingIndex: idx,
            greetingTotal: greetingSwipes.length,
            /* v8 ignore next -- the loop bound keeps the index inside the array */
            content: textBlocks(greetingSwipes[idx] ?? ''),
          })
          batch.push([
            'tavern/swipe-added',
            {
              targetSeq: greetingEvent.seq,
              swipeIndex: idx,
              turn: 0,
              step: 0,
              activate: false,
              message: swipeMsg,
            },
          ])
        }
        flushBatch()
        continue
      }

      if (entry.role === 'system') {
        emitSystemTurn(entry.text)
        continue
      }

      if (entry.role === 'user') {
        closeTurnIfOpen()
        startTurnIfNeeded()
        batch.push([
          'user/message',
          createUserMessage({
            content: textBlocks(entry.text),
            source: {
              kind: 'tavern-import',
              format,
              ...(request.cardName === undefined ? {} : { cardName: request.cardName }),
            },
          }),
          { surfaceOp: 'append' },
        ])
        continue
      }

      // assistant 楼层
      startTurnIfNeeded()
      const currentTurn = turnCounter
      const swipes = entry.swipes && entry.swipes.length > 0 ? entry.swipes : [entry.text]
      const activeIndex = Math.min(Math.max(0, entry.swipeIndex ?? 0), swipes.length - 1)
      const primaryMsg = createAssistantMessage({
        // The list is non-empty here, so index 0 exists.
        /* v8 ignore next -- a non-empty array always holds index 0 */
        content: textBlocks(swipes[0] ?? entry.text),
        source: { provider: 'tavern-import', model: format },
      })
      batch.push(['step/start', { turn: currentTurn, step: 1 }])
      flushBatch()

      const floorEvent = agent.session.append('assistant/message', {
        turn: currentTurn,
        step: 1,
        message: primaryMsg,
        stream: [],
      }, { surfaceOp: 'append' })

      for (let idx = 1; idx < swipes.length; idx++) {
        const swipeMsg = createAssistantMessage({
          // The loop bound keeps `idx` inside the array.
          /* v8 ignore next -- the loop bound keeps the index inside the array */
          content: textBlocks(swipes[idx] ?? ''),
          source: { provider: 'tavern-import', model: format },
        })
        batch.push([
          'tavern/swipe-added',
          {
            targetSeq: floorEvent.seq,
            swipeIndex: idx,
            turn: currentTurn,
            step: 1,
            activate: idx === activeIndex,
            message: swipeMsg,
          },
        ])
      }
      batch.push(['step/end', { turn: currentTurn, step: 1 }])
      closeTurnIfOpen()
    }
    closeTurnIfOpen()
    flushBatch()
    return Promise.resolve(imported)
  })

  return { sessionId: agent.id, importedCount }
}
