/**
 * Lightweight classifier for completed assistant floors so Pure Tavern can
 * distinguish genuine roleplay prose from empty replies or upstream gateway
 * safety-block notices (avoiding wasted settlement/candidate calls).
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/response-classifier
 */

export type AssistantFloorKind = 'ok' | 'empty' | 'upstream_blocked'

export interface AssistantFloorClassification {
  readonly kind: AssistantFloorKind
  readonly reason?: string | undefined
}

/**
 * High-precision upstream content-moderation templates.
 * Only matched against short standalone replies (<= 240 chars) so ordinary
 * story dialogue mentioning safety phrases is never misclassified.
 */
const UPSTREAM_BLOCK_PATTERNS: readonly { readonly code: string; readonly pattern: RegExp }[] = [
  {
    code: 'TENCENT_SENSITIVE_INPUT',
    pattern: /^(?:抱歉[，,])?\s*系统检测到您当前输入的信息存在敏感内容[，,]我无法响应您的请求/,
  },
  {
    code: 'CONTENT_MODERATION_REJECTED',
    pattern: /^(?:抱歉[，,])?\s*(?:内容安全审核未通过|当前输入包含敏感信息|该请求触发了内容安全策略|请求因安全策略被拦截)/,
  },
  {
    code: 'GATEWAY_CONTENT_FILTER',
    pattern: /^(?:content_filter|blocked by content filter|request rejected by safety filter)\b/i,
  },
]

const MAX_BLOCK_NOTICE_CHARS = 240

/**
 * Classify one finalized assistant reply floor.
 * @param text - Plain text content of the latest assistant floor.
 * @returns Classification describing whether downstream settlement should run.
 */
export function classifyAssistantFloorResponse(text: string): AssistantFloorClassification {
  const trimmed = text.trim()
  if (trimmed === '') {
    return { kind: 'empty', reason: 'EMPTY_REPLY' }
  }
  if (trimmed.length <= MAX_BLOCK_NOTICE_CHARS) {
    for (const entry of UPSTREAM_BLOCK_PATTERNS) {
      if (entry.pattern.test(trimmed)) {
        return { kind: 'upstream_blocked', reason: entry.code }
      }
    }
  }
  return { kind: 'ok' }
}
