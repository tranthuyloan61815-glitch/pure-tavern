/** 在隔离的真实酒馆服务和 Chromium 中验证双卡手动点名群聊、楼层归属、存档点跳转闪烁与平行分叉。 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Locator, Page } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { buildCardFile, expectConsole, openTavern, type TavernFile } from './tavern-journey.ts'

const cardAName = '守塔人甲'
const cardBName = '航海士乙'
const cardAGreeting = '塔门已经打开。'
const cardBGreeting = '风向刚转向北方。'
const userPrompt = '今晚海上起雾了，请汇报航标灯读数。'
const mockReply = '航标灯已稳在北向三刻，视野清晰。'
const bookmarkName = '群聊点名时刻'

function button(scope: Page | Locator, name: string) {
  return scope.getByRole('button', { name, exact: true })
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  await new Promise<void>((resolve, reject) => {
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    })
    req.once('end', () => { resolve() })
    req.once('error', reject)
  })
  return Buffer.concat(chunks).toString('utf8')
}

function writeSse(res: ServerResponse, event: string, data: object): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

function pickMockText(rawBody: string): string {
  // 后台结算请求期望 JSON 载荷；普通回合返回群聊角色台词。
  if (rawBody.includes('candidates') && rawBody.includes('JSON')) {
    return '{"updates":[],"candidates":[]}'
  }
  return mockReply
}

async function startMockMessagesServer(): Promise<{ url: string; requests: () => number }> {
  let count = 0
  const server = createServer((req, res) => {
    const pathname = URL.parse(req.url ?? '/', 'http://127.0.0.1')?.pathname ?? '/'
    if (req.method === 'GET' && pathname === '/models') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({
        data: [{
          id: 'deepseek-v4-flash',
          name: 'DeepSeek-V4-Flash',
          input_modalities: ['text'],
          context_window: 128_000,
          max_output_tokens: 8_192,
        }],
      }))
      return
    }
    if (req.method === 'POST' && (pathname === '/v1/messages' || pathname === '/messages')) {
      void readBody(req).then((raw) => {
        count += 1
        let model = 'deepseek-v4-flash'
        try {
          const parsed: unknown = JSON.parse(raw)
          if (parsed !== null && typeof parsed === 'object' && 'model' in parsed && typeof parsed.model === 'string') {
            model = parsed.model
          }
        } catch {
          // 请求体异常时保留默认模型标识以返回有效模拟流。
        }
        const text = pickMockText(raw)
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        writeSse(res, 'message_start', {
          type: 'message_start',
          message: {
            id: `msg_mock_${count}`,
            type: 'message',
            role: 'assistant',
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 16, output_tokens: 0 },
          },
        })
        writeSse(res, 'content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        })
        writeSse(res, 'content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text },
        })
        writeSse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
        writeSse(res, 'message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 12 },
        })
        writeSse(res, 'message_stop', { type: 'message_stop' })
        res.end()
      }).catch(() => {
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
      return
    }
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'NOT_FOUND' }))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { resolve() })
  })
  onTestFinished(() => new Promise<void>((resolve) => {
    server.close(() => { resolve() })
  }))
  const address = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${address.port}`, requests: () => count }
}

async function openLibrary(page: Page) {
  const workbench = page.getByTestId('tavern-scenarios-page')
  const nav = button(page, '剧本库')
  await nav.waitFor()
  if (!await workbench.isVisible()) await nav.click()
  await workbench.locator('[data-workbench-tab="cards"]').click()
  const library = workbench.getByTestId('workbench-card-lobby')
  await library.waitFor()
  return library
}

async function importCard(page: Page, library: Locator, file: TavernFile, expectedName: string): Promise<string> {
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    button(library, '导入角色卡').click(),
  ])
  const [response] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/tavern/cards/import'),
    chooser.setFiles(file),
  ])
  expect(response.status()).toBe(200)
  const payload = await response.json() as { card: { cardId: string; name: string } }
  expect(payload.card.name).toBe(expectedName)
  await library.getByText('已导入角色卡：' + expectedName, { exact: true }).waitFor()
  return payload.card.cardId
}

async function currentId(page: Page, previous?: string): Promise<string> {
  const exclude = previous ? `:not([data-conversation-session="${previous}"])` : ''
  const chat = page.locator('[data-conversation-session]:visible' + exclude)
  const id = await chat.getAttribute('data-conversation-session')
  if (!id) throw new Error('当前会话缺少标识')
  return id
}

function chatFor(page: Page, id: string) {
  return page.locator(`[data-conversation-session="${id}"]:visible`)
}

it('双卡手动点名群聊记录发言角色，命名存档点跳转闪烁后平行分叉在刷新后保持一致', async () => {
  const mock = await startMockMessagesServer()
  const journey = await openTavern({ deepSeekBaseUrl: mock.url })
  const { page, hostFetch } = journey

  const library = await openLibrary(page)
  const cardAId = await importCard(page, library, buildCardFile('json', cardAName, cardAGreeting), cardAName)
  const cardBId = await importCard(page, library, buildCardFile('json', cardBName, cardBGreeting), cardBName)
  expect(cardBId).not.toBe(cardAId)

  await library.locator(`[data-card-choice-id="${cardAId}"]`).click()
  await button(library, '开始游玩').click()
  await page.locator(`[data-tavern-card="${cardAId}"]:visible`).waitFor()
  const parentId = await currentId(page)

  const groupFold = page.getByTestId('mvu-group-chat-fold').filter({ visible: true })
  if (!await groupFold.isVisible()) await page.locator('[data-tavern-header-status]:visible').click()
  await groupFold.locator('summary').click()
  await groupFold.getByRole('checkbox', { name: '启用多角色群聊模式', exact: true }).check()
  const strategySelect = groupFold.getByRole('combobox', { name: '发言轮转策略', exact: true })
  await strategySelect.selectOption('manual')
  for (const [id, cardName] of [[cardAId, cardAName], [cardBId, cardBName]] as const) {
    await groupFold.locator(`[data-group-card-id="${id}"]`).getByRole('checkbox', { name: cardName, exact: true }).check()
  }
  const groupPath = `/api/tavern/sessions/${encodeURIComponent(parentId)}/group`
  const [savedGroup] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'PUT' && new URL(res.url()).pathname === groupPath),
    button(groupFold, '保存群聊配置').click(),
  ])
  expect(savedGroup.status()).toBe(200)
  await groupFold.getByText('已保存多人群聊配置', { exact: true }).waitFor()

  const nextSpeakerSelect = groupFold.getByRole('combobox', { name: '下一轮点名发言人', exact: true })
  const [picked] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname === groupPath + '/next-speaker'),
    nextSpeakerSelect.selectOption(cardBId),
  ])
  expect(picked.status()).toBe(200)

  const parentChat = chatFor(page, parentId)
  const composer = parentChat.locator('[data-composer-input][contenteditable="true"]').last()
  await composer.fill(userPrompt)
  await composer.press('Enter')

  await parentChat.locator(`[data-tavern-floor-speaker="${cardBId}"]`).waitFor({ timeout: 20_000 })
  await parentChat.locator('[data-tavern-floor-body-seq]').getByText(mockReply, { exact: true }).waitFor()
  expect(mock.requests()).toBeGreaterThanOrEqual(1)
  expect(await hostFetch(groupPath)).toMatchObject({
    status: 200,
    body: { group: { enabled: true, strategy: 'manual', lastSpeakerCardId: cardBId } },
  })

  const bookmarkFold = page.getByTestId('mvu-bookmarks-fold').filter({ visible: true })
  await bookmarkFold.locator('summary').click()
  await bookmarkFold.getByRole('textbox', { name: /存档点名称/u }).fill(bookmarkName)
  await button(bookmarkFold, '标记当前进度').click()
  const item = bookmarkFold.locator('[data-bookmark-id]').filter({ hasText: bookmarkName })
  await item.waitFor()

  await button(item, '跳至该楼').click()
  await expect.poll(() => parentChat.locator('[data-tavern-floor-flash="true"]').count(), { timeout: 15_000 }).toBe(1)

  await button(item, '平行分叉').click()
  const childId = await currentId(page, parentId)
  expect(childId).not.toBe(parentId)
  const childChat = chatFor(page, childId)
  await childChat.locator('[data-tavern-floor-body-seq]').getByText(mockReply, { exact: true }).waitFor()

  await journey.reload()
  await childChat.locator('[data-tavern-floor-body-seq]').getByText(mockReply, { exact: true }).waitFor()
  const childMvu = await hostFetch(`/api/tavern/sessions/${encodeURIComponent(childId)}/mvu`)
  expect(childMvu.status).toBe(200)
  const { recentFloors } = childMvu.body as { recentFloors: readonly { role: string; preview: string }[] }
  expect(recentFloors.some(floor => floor.role === 'assistant' && floor.preview === mockReply)).toBe(true)
  expectConsole(journey.console)
})
