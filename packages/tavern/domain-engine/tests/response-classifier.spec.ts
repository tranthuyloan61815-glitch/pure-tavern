import { describe, expect, it } from 'vitest'
import { classifyAssistantFloorResponse } from '../src/response-classifier.ts'

describe('classifyAssistantFloorResponse', () => {
  it('detects empty or whitespace-only replies', () => {
    expect(classifyAssistantFloorResponse('')).toEqual({ kind: 'empty', reason: 'EMPTY_REPLY' })
    expect(classifyAssistantFloorResponse('   \n\t  ')).toEqual({ kind: 'empty', reason: 'EMPTY_REPLY' })
  })

  it('detects Tencent WorkBuddy sensitive-input rejection notices', () => {
    const res = classifyAssistantFloorResponse(
      '抱歉，系统检测到您当前输入的信息存在敏感内容，我无法响应您的请求，请检查后重新输入。',
    )
    expect(res).toEqual({ kind: 'upstream_blocked', reason: 'TENCENT_SENSITIVE_INPUT' })
  })

  it('detects generic moderation and gateway content_filter responses', () => {
    expect(classifyAssistantFloorResponse('抱歉，内容安全审核未通过，请调整后重试。')).toEqual({
      kind: 'upstream_blocked',
      reason: 'CONTENT_MODERATION_REJECTED',
    })
    expect(classifyAssistantFloorResponse('content_filter: request rejected')).toEqual({
      kind: 'upstream_blocked',
      reason: 'GATEWAY_CONTENT_FILTER',
    })
  })

  it('does not misclassify ordinary story prose or longer replies mentioning safety phrases', () => {
    expect(classifyAssistantFloorResponse('她微微一愣，低声道：“抱歉，系统检测到您当前输入的信息存在敏感内容？”随后笑出声来。')).toEqual({
      kind: 'ok',
    })
    const longProse = `抱歉，系统检测到您当前输入的信息存在敏感内容，我无法响应您的请求。${'窗外的雨还在下。'.repeat(40)}`
    expect(classifyAssistantFloorResponse(longProse)).toEqual({ kind: 'ok' })
  })
})
