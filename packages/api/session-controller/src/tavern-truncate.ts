/** 以会话为单位协调写锁、日志替换和代理恢复。 */
import type { Context } from '@deepseek-ai/cordis'
import { buildTavernRollbackTail } from '@deepseek-ai/dsh-session/fork'
import {
  SessionAlreadyOwnedError,
  SessionPersistenceNotFoundError,
  SessionRewriteUncertainError,
  SessionTruncationConflictError,
} from '@deepseek-ai/dsh-session-persistence'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ApiSessionAgentController } from './agent.ts'
import type { SessionTruncateToFloorRequest, SessionTruncateToFloorValue } from './types.ts'

function generationConflict(error: SessionTruncationConflictError) {
  return new RemoteError('session/truncation-conflict', error.message, {
    sessionId: error.sessionId,
    expectedGeneration: error.expectedGeneration,
    actualGeneration: error.actualGeneration,
  }, { cause: error })
}

function rewriteUncertain(error: SessionRewriteUncertainError) {
  return new RemoteError('session/rewrite-uncertain', error.message, {
    sessionId: error.sessionId,
    targetGeneration: error.targetGeneration,
  }, { cause: error })
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current)
    if (current === signal.reason) return true
    if (typeof current === 'object') {
      if ('name' in current && current.name === 'AbortError') return true
      current = 'cause' in current ? current.cause : undefined
      continue
    }
    break
  }
  return false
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
  if (request.expectedGeneration !== undefined
    && (!Number.isSafeInteger(request.expectedGeneration) || request.expectedGeneration < 0)) {
    throw new RemoteError('gateway/bad-request', '预期代次必须是非负安全整数。', {})
  }
  return agents.serializeSessionMutation(request.sessionId, () => truncateLocked(ctx, agents, request, signal))
}

async function truncateLocked(
  ctx: Context,
  agents: ApiSessionAgentController,
  request: SessionTruncateToFloorRequest,
  signal?: AbortSignal,
): Promise<SessionTruncateToFloorValue> {
  signal?.throwIfAborted()
  const { sessionId, retainedCount, expectedGeneration } = request
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) {
    throw new RemoteError('gateway/internal', 'session persistence is not mounted', {})
  }

  const liveAgent = ctx.agents.get(sessionId)
  const busy = () => new RemoteError('session/agent-busy', `cannot truncate session "${sessionId}" while a turn is running`, {
    reason: 'AGENT_RUNNING',
  })
  if (liveAgent !== undefined) {
    if (liveAgent.status !== 'idle') throw busy()
    await liveAgent.whenIdle()
    signal?.throwIfAborted()
    const current = ctx.agents.get(sessionId)
    if (current !== liveAgent || current.status !== 'idle') throw busy()
    const actualGeneration = liveAgent.session.header.truncationGeneration ?? 0
    if (expectedGeneration !== undefined && expectedGeneration !== actualGeneration) {
      throw generationConflict(new SessionTruncationConflictError(sessionId, expectedGeneration, actualGeneration))
    }
    if (retainedCount > liveAgent.session.seq) {
      throw new RemoteError('gateway/bad-request', '要保留的事件数超出了当前会话长度。', {})
    }
  }

  let result: SessionTruncateToFloorValue | SessionRewriteUncertainError | undefined
  try {
    const options = signal === undefined ? {} : { signal }
    if (liveAgent !== undefined) await agents.disposeAgent(sessionId)
    signal?.throwIfAborted()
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
    if (result instanceof SessionRewriteUncertainError) throw rewriteUncertain(result)
    if (result !== undefined) {
      throw new RemoteError('gateway/internal', `回溯已提交至第 ${result.generation} 代，但清理失败，请重新打开会话并核对内容。`, {})
    }
    // 只有拿到写句柄后才能确认重写能力。未发生替换时，即便请求已取消也要恢复原活跃会话。
    if (liveAgent !== undefined && ctx.agents.get(sessionId) === undefined) {
      try {
        const restored = await agents.resolveAgent(sessionId)
        if ('error' in restored) throw restored.error
      } catch (recoveryError) {
        if (error instanceof SessionAlreadyOwnedError) {
          throw new RemoteError('session/writer-held', '其他写入方正在使用该会话，回溯未提交，暂时无法恢复会话。', { sessionId })
        }
        throw new RemoteError('gateway/internal', '回溯未提交，原会话恢复失败，请重新打开会话。', {}, {
          cause: new AggregateError([error, recoveryError]),
        })
      }
    }
    if (error instanceof RemoteError) throw error
    if (error instanceof SessionAlreadyOwnedError) {
      throw new RemoteError('session/writer-held', '其他写入方正在使用该会话，请稍后再试。', { sessionId })
    }
    if (error instanceof SessionTruncationConflictError) throw generationConflict(error)
    if (signal?.aborted && isAbortError(error, signal)) throw error
    if (error instanceof SessionPersistenceNotFoundError) {
      throw new RemoteError('session/not-found', error.message, { sessionId: request.sessionId })
    }
    if (error instanceof RangeError) {
      throw new RemoteError('gateway/bad-request', error.message, {})
    }
    throw new RemoteError('gateway/internal', `failed to truncate session "${request.sessionId}": ${String(error)}`, {})
  }

  if (liveAgent !== undefined || request.reactivate === true) {
    try {
      const restored = await agents.resolveAgent(sessionId)
      if ('error' in restored) throw restored.error
    } catch (error) {
      throw new RemoteError('gateway/internal',
        `回溯已提交至第 ${result.generation} 代，但重新激活失败，请重新打开会话并核对内容。`, {}, { cause: error })
    }
  }
  return result
}
