import { useCallback, useEffect, useRef } from 'react'
import type { TavernBackgroundView } from '@deepseek-ai/dsh-tavern-domain-engine/types'

const POLL_DELAY_MS = 1500
const MAX_POLLS = 15

/**
 * 每次主动刷新取代上一轮轮询。会话切换或卸载后，迟到的响应不能再启动定时器。
 * @param read - 读取当前会话并返回本次实际采用的后台状态。
 * @returns 只等待本次读取完成的刷新函数。
 */
export function useSettlementPolling(read: () => Promise<TavernBackgroundView['statuses'] | undefined>): () => Promise<void> {
  const cancel = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => { cancel.current?.() }, [read])

  return useCallback(async () => {
    cancel.current?.()
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    cancel.current = () => {
      stopped = true
      clearTimeout(timer)
    }

    const refresh = async (remaining: number): Promise<void> => {
      const statuses = await read()
      if (stopped || remaining === 0) return
      if (statuses?.settlement?.status !== 'running' && statuses?.candidates?.status !== 'running') return
      timer = setTimeout(() => { void refresh(remaining - 1) }, POLL_DELAY_MS)
    }
    await refresh(MAX_POLLS)
  }, [read])
}
