import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernBackgroundView } from '@deepseek-ai/dsh-tavern-domain-engine/types'

/** Minimal observable lifecycle source exposed by a live client session binding. */
export interface SessionOpenStateSource {
  readonly getSnapshot: () => { readonly openState: 'cold' | 'loading' | 'open' | 'error' }
  readonly subscribe: (listener: () => void) => () => void
}

/** Minimal observable retention source returned by `ctx.sessions.retainInfo(id)`. */
export interface SessionRetainInfoSource {
  readonly getSnapshot: () => { readonly referenceCount: number }
  readonly subscribe: (listener: () => void) => () => void
}

/** Minimal session-binding lookup with optional retention notifications (`ctx.sessions`). */
export interface SessionBindingSource {
  readonly binding: (id: SessionId) => { readonly session: Partial<SessionOpenStateSource> } | undefined
  readonly retainInfo?: ((id: SessionId) => SessionRetainInfoSource | undefined) | undefined
}

const readNoopSnapshot = (): undefined => undefined

/**
 * Subscribe to a session's local binding lifecycle via `sessions.retainInfo(sessionId)` so callers
 * re-read `sessions.binding(sessionId)?.session` when a binding transitions `undefined` ↔ bound.
 * Safely falls back to a one-shot `binding(sessionId)` read when `sessions` or `retainInfo` is absent.
 */
export function useSessionBinding(
  sessions: SessionBindingSource | undefined,
  sessionId: SessionId,
): Partial<SessionOpenStateSource> | undefined {
  const retainInfo = sessions?.retainInfo
  const retainSource = useMemo(
    () => (sessions !== undefined && typeof retainInfo === 'function' ? retainInfo.call(sessions, sessionId) : undefined),
    [sessions, retainInfo, sessionId],
  )
  const subscribeFn = retainSource?.subscribe
  const canSubscribe = retainSource !== undefined && typeof subscribeFn === 'function'
  const subscribe = useCallback(
    (onStoreChange: () => void) => (canSubscribe ? subscribeFn.call(retainSource, onStoreChange) : () => {}),
    [canSubscribe, retainSource, subscribeFn],
  )
  const readBoundSession = useCallback(
    () => (canSubscribe ? sessions?.binding(sessionId)?.session : undefined),
    [canSubscribe, sessions, sessionId],
  )
  const subscribedSession = useSyncExternalStore(subscribe, readBoundSession, readNoopSnapshot)
  return canSubscribe ? subscribedSession : sessions?.binding(sessionId)?.session
}

/**
 * Subscribe to a session binding's openState so initial panel reads wait until host activation completes.
 * Returns `false` when no binding source is supplied (isolated tests) or after opening settles.
 */
export function useSessionActivating(
  source: Partial<SessionOpenStateSource> | undefined,
): boolean {
  const getSnapshot = source?.getSnapshot
  const subscribeFn = source?.subscribe
  const valid = source !== undefined && typeof getSnapshot === 'function' && typeof subscribeFn === 'function'
  const subscribe = useCallback(
    (onStoreChange: () => void) => (valid ? subscribeFn.call(source, onStoreChange) : () => {}),
    [valid, source, subscribeFn],
  )
  const readOpenState = useCallback(
    () => (valid ? getSnapshot.call(source).openState : undefined),
    [valid, source, getSnapshot],
  )
  const openState = useSyncExternalStore(subscribe, readOpenState, () => undefined)
  return openState === 'cold' || openState === 'loading'
}

/** Delay in milliseconds between consecutive settlement status polls. */
export const POLL_DELAY_MS = 1500
/** Maximum number of retry polls after the initial status read. */
export const MAX_POLLS = 15

type PollState = 'idle' | 'fetching' | 'scheduled' | 'paused'

function hasRunningTask(statuses: TavernBackgroundView['statuses'] | undefined): boolean {
  return statuses?.settlement?.status === 'running' || statuses?.candidates?.status === 'running'
}

/**
 * 每次主动刷新取代上一轮轮询，并在页面隐藏时暂停、恢复可见后按剩余间隔续跑。
 * 会话切换、收敛、达到最大轮询次数或卸载后，迟到的响应不能再启动定时器，且会移除可见性监听。
 * @param read - 读取当前会话并返回本次实际采用的后台状态。
 * @returns 只等待本次读取完成的刷新函数。
 */
export function useSettlementPolling(
  read: () => Promise<TavernBackgroundView['statuses'] | undefined>,
): () => Promise<void> {
  const cancel = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => { cancel.current?.() }, [read])

  return useCallback(async () => {
    cancel.current?.()

    const doc = typeof document !== 'undefined'
      && typeof document.addEventListener === 'function'
      && typeof document.removeEventListener === 'function'
      ? document
      : undefined
    const isHidden = (): boolean => doc?.visibilityState === 'hidden'

    let state: PollState = 'idle'
    let cleaned = false
    let remainingPolls = MAX_POLLS
    let lastPollEndedAt = 0
    let timer: ReturnType<typeof setTimeout> | undefined

    const isCleaned = (): boolean => cleaned

    const clearTimer = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }

    const cleanup = (): void => {
      if (isCleaned()) return
      cleaned = true
      state = 'idle'
      clearTimer()
      doc?.removeEventListener('visibilitychange', onVisibilityChange)
    }

    const schedule = (delayMs: number): void => {
      if (isCleaned()) return
      clearTimer()
      state = 'scheduled'
      timer = setTimeout(() => {
        timer = undefined
        void refresh(remainingPolls)
      }, delayMs)
    }

    const refresh = async (remaining: number): Promise<void> => {
      if (isCleaned()) return
      state = 'fetching'
      let statuses: TavernBackgroundView['statuses'] | undefined
      try {
        statuses = await read()
      } catch (error: unknown) {
        cleanup()
        throw error
      }
      if (isCleaned()) return
      lastPollEndedAt = Date.now()
      if (remaining === 0 || !hasRunningTask(statuses)) {
        cleanup()
        return
      }
      remainingPolls = remaining - 1
      if (isHidden()) {
        state = 'paused'
        return
      }
      schedule(POLL_DELAY_MS)
    }

    const onVisibilityChange = (): void => {
      if (isCleaned()) return
      if (isHidden()) {
        if (state === 'scheduled') {
          clearTimer()
          state = 'paused'
        }
        return
      }
      if (state !== 'paused') return
      const elapsed = Math.max(0, Date.now() - lastPollEndedAt)
      if (elapsed >= POLL_DELAY_MS) {
        void refresh(remainingPolls)
      } else {
        schedule(POLL_DELAY_MS - elapsed)
      }
    }

    cancel.current = cleanup
    doc?.addEventListener('visibilitychange', onVisibilityChange)
    await refresh(MAX_POLLS)
  }, [read])
}
