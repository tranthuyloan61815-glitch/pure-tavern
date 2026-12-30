// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TavernPromptPreview } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { tavernApi } from '../src/client/api.ts'
import { zh } from '../src/client/locales.ts'
import { TavernMvuDevTools } from '../src/client/TavernMvuDevTools.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const sessionId = 'sess-devtools' as SessionId
const t = makeTranslate(zh)

function preview(body: string): TavernPromptPreview {
  return {
    presetId: 'preset', presetName: '预设', mergeSystemMessages: true, promptMode: 'full',
    trailingSystemCount: 0, damperTriggered: false, activatedWorldInfoIds: [], sampling: {},
    breakdown: { userProfileChars: 0, cardSystemChars: 0, mesExampleChars: 0, postHistoryChars: 0, worldInfoChars: 0 },
    totalChars: body.length,
    messages: [{ role: 'user', source: 'draft', chars: body.length, preview: body }],
  }
}

async function startOverlappingPreviews() {
  const summary = Promise.withResolvers<TavernPromptPreview>()
  const full = Promise.withResolvers<TavernPromptPreview>()
  const getPreview = vi.spyOn(tavernApi, 'getPromptPreview')
    .mockResolvedValueOnce(preview('初始摘要'))
    .mockReturnValueOnce(summary.promise)
    .mockReturnValueOnce(full.promise)
  const onError = vi.fn()
  const props = { disabled: false, onError, onReload: vi.fn(async () => {}), t }
  const view = render(<TavernMvuDevTools {...props} sessionId={sessionId} />)
  fireEvent.click(screen.getByText(zh['status.devTools']))
  const input = screen.getByLabelText(zh['status.promptPreviewDraftPlaceholder'])
  const refresh = screen.getByText(zh['status.promptPreviewBtn'])
  fireEvent.click(refresh)
  const inspect = await screen.findByText(zh['status.promptInspectFull'])

  fireEvent.change(input, { target: { value: '草稿甲' } })
  fireEvent.click(refresh)
  expect(getPreview).toHaveBeenLastCalledWith(sessionId, '草稿甲')
  fireEvent.change(input, { target: { value: '草稿乙' } })
  fireEvent.click(inspect)
  expect(getPreview).toHaveBeenLastCalledWith(sessionId, '草稿乙', 0)
  expect(inspect).toHaveProperty('disabled', true)
  const switchSession = (id: SessionId) => { view.rerender(<TavernMvuDevTools {...props} sessionId={id} />) }
  return { summary, full, inspect, onError, switchSession, getPreview, refresh }
}

describe('开发者工具的出站提示词预览', () => {
  it('先返回的全文保留新草稿和完整正文，晚到的旧摘要不能覆盖弹窗', async () => {
    const { summary, full } = await startOverlappingPreviews()
    const body = '草稿乙' + '文'.repeat(20_000) + '全文末尾'
    await act(async () => { full.resolve(preview(body)) })
    const modalBody = () => screen.getByRole('dialog').querySelector('pre')?.textContent
    expect(modalBody()).toBe(body)
    await act(async () => { summary.resolve(preview('草稿甲（截断）')) })
    expect(modalBody()?.length).toBe(body.length)
    expect(modalBody()).toBe(body)
  })

  it('旧摘要失败不会报错或解除全文加载状态，全文失败后可重试', async () => {
    const { summary, full, inspect, onError } = await startOverlappingPreviews()
    await act(async () => { summary.reject(new Error('旧摘要失败')) })
    expect(onError).not.toHaveBeenCalledWith('旧摘要失败')
    expect(inspect).toHaveProperty('disabled', true)
    await act(async () => { full.reject(new Error('全文失败')) })
    expect(onError).toHaveBeenCalledWith('全文失败')
    expect(inspect).toHaveProperty('disabled', false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('切走再返回同一会话时，旧请求不会重开弹窗或结束新请求的加载', async () => {
    const { summary, full, switchSession, getPreview, refresh } = await startOverlappingPreviews()
    switchSession('other' as SessionId)
    switchSession(sessionId)
    const current = Promise.withResolvers<TavernPromptPreview>()
    getPreview.mockResolvedValueOnce(preview('新摘要')).mockReturnValueOnce(current.promise)
    fireEvent.click(refresh)
    const inspect = await screen.findByText(zh['status.promptInspectFull'])
    expect(inspect).toHaveProperty('disabled', false)
    fireEvent.click(inspect)
    await act(async () => {
      full.resolve(preview('上一次的全文'))
      summary.resolve(preview('上一次的摘要'))
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(inspect).toHaveProperty('disabled', true)
    await act(async () => { current.resolve(preview('当前全文')) })
    expect(screen.getByRole('dialog').textContent).toContain('当前全文')
  })
})
