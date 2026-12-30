/** 在独立的真实酒馆中只延迟或改写发生竞态的请求，验证页面和主机最终采用的状态。 */
import type { Locator, Page } from 'playwright'
import { expect, it } from 'vitest'
import type { TavernBackgroundView } from '@deepseek-ai/dsh-tavern-domain-engine/types'
import { buildCardFile, expectConsole, openTavern, routeBarrier } from './tavern-journey.ts'

const keeper = '海角守灯人'
const sailor = '归航的水手'
const greeting = '灯塔亮起了第一盏灯。'
const reply = '我看见港口的灯了。'

function button(scope: Page | Locator, name: string) {
  return scope.getByRole('button', { name, exact: true })
}

async function newGame(page: Page) {
  await button(page, '+ 选择人物卡·新开游玩').click()
  const dialog = page.getByRole('dialog', { name: '开启新一局' })
  await dialog.getByRole('tab', { name: '按角色卡开局' }).click()
  return dialog
}

async function importCard(page: Page, dialog: Locator, name: string, opening: string) {
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    button(dialog, '+ 导入新角色卡').click(),
  ])
  const [detail] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'GET'
      && /^\/api\/tavern\/cards\/[^/]+$/u.test(new URL(response.url()).pathname)),
    chooser.setFiles(buildCardFile('json', name, opening)),
  ])
  expect(detail.status()).toBe(200)
  expect(await detail.json()).toMatchObject({ card: { name } })
  await dialog.getByRole('button', { name, pressed: true, exact: true }).waitFor()
  await expect.poll(() => button(dialog, '以所选角色卡开始新局').isEnabled(), { timeout: 15_000 }).toBe(true)
  return new URL(detail.url()).pathname
}

async function startGame(page: Page, dialog: Locator, name: string) {
  await button(dialog, '以所选角色卡开始新局').click()
  await dialog.waitFor({ state: 'hidden' })
  const header = page.getByTestId('mvu-card-header').filter({ visible: true })
  await header.getByRole('heading', { name, exact: true }).waitFor()
  const id = await header.evaluate(node => node.closest('[data-sidebar-right-session]')?.getAttribute('data-sidebar-right-session'))
  if (!id) throw new Error('状态面板没有关联会话')
  return '/api/tavern/sessions/' + encodeURIComponent(id)
}

async function openGame(page: Page, opening = greeting) {
  const dialog = await newGame(page)
  await importCard(page, dialog, keeper, opening)
  return startGame(page, dialog, keeper)
}

async function afterPaint(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => { resolve() }))
  }))
}

it('C-25 指引读取失败时禁止覆盖已保存的指引，刷新成功后可追加', async () => {
  const journey = await openTavern()
  const { page, hostFetch } = journey
  const path = await openGame(page) + '/guide'
  const guides = page.getByTestId('mvu-guides-fold')
  await guides.locator('summary').click()
  const input = guides.getByRole('textbox')
  const add = button(guides, '添加指引')
  const first = ['指引 A：黎明出航', '指引 B：沿岸航行']
  const last = '指引 C：日暮靠岸'
  for (const text of first) {
    await input.fill(text)
    await add.click()
    await guides.getByRole('checkbox', { name: text }).waitFor()
  }
  const saved = await hostFetch(path)
  expect(saved).toMatchObject({ status: 200, body: { guides: first.map(text => ({ text, enabled: true })) } })

  let writes = 0
  page.on('request', (request) => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname === path) writes++
  })
  const error = '指引暂时不可用'
  await page.route(url => url.pathname === path, route => route.request().method() === 'GET'
    ? route.fulfill({ status: 500, json: { error } })
    : route.fallback(), { times: 1 })
  await button(page, '刷新状态').click()
  const alert = guides.getByRole('alert').filter({ hasText: error })
  const retry = button(alert, '刷新状态')
  await retry.waitFor()
  expect(await retry.isEnabled()).toBe(true)
  await input.fill(last)
  const controls = add.or(guides.getByRole('checkbox')).or(button(guides, '移除'))
  expect(await controls.count()).toBe(5)
  for (const control of await controls.all()) {
    expect(await control.isDisabled()).toBe(true)
    await control.evaluate((node) => { if (node instanceof HTMLElement) node.click() })
  }
  expect(await hostFetch(path)).toEqual(saved)
  expect(writes).toBe(0)

  await retry.click()
  await alert.waitFor({ state: 'hidden' })
  expect(await add.isEnabled()).toBe(true)
  expect(writes).toBe(0)
  await add.click()
  await guides.getByRole('checkbox', { name: last }).waitFor()
  expect(writes).toBe(1)
  expect(await hostFetch(path)).toMatchObject({ status: 200, body: { guides: [...first, last].map(text => ({ text, enabled: true })) } })
  expectConsole(journey.console, [{ pathname: path, status: 500 }])
})

it('C-43 旧摘要迟到时，已打开的完整提示词始终保留新草稿', async () => {
  const journey = await openTavern()
  const { page } = journey
  const path = await openGame(page) + '/prompt-preview'
  await page.getByText('开发者调试与手动变量脚本', { exact: true }).click()
  const preview = button(page, '查看出站结构')
  const expand = button(page, '展开完整消息详情')
  const draft = page.getByPlaceholder('可选：模拟待发短句（如：你好）检测阻尼')
  // 首次预览成功后才出现全文按钮。
  await preview.click()
  await expand.waitFor()
  const older = '旧摘要：请向西航行。'
  const newer = '完整消息：风向已变，请改向东航行。'
  await using barrier = await routeBarrier(page, path)
  await draft.fill(older)
  await preview.click()
  await barrier.waitUntilBlocked()
  await draft.fill(newer)
  const [full] = await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === path && url.searchParams.get('previewLimit') === '0' && url.searchParams.get('draft') === newer
    }),
    expand.click(),
  ])
  expect(full.status()).toBe(200)
  const dialog = page.getByRole('dialog', { name: '出站 Prompt 完整结构透视' })
  await dialog.locator('pre').filter({ hasText: newer }).waitFor({ state: 'attached' })
  expect(await dialog.isVisible()).toBe(true)
  expect(await preview.isDisabled()).toBe(true)
  // 同时监测中间渲染，避免漏掉先被旧摘要替换再恢复的闪烁。
  const observer = await dialog.evaluateHandle((node) => {
    let changed = false
    const watch = new MutationObserver(() => { changed = true })
    watch.observe(node, { childList: true, subtree: true, characterData: true })
    return () => {
      watch.disconnect()
      return changed
    }
  })
  const late = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return url.pathname === path && !url.searchParams.has('previewLimit') && url.searchParams.get('draft') === older
  })
  barrier.release()
  const summary = await late
  expect(summary.status()).toBe(200)
  expect((await summary.text()).includes(older)).toBe(true)
  await afterPaint(page)
  expect(await observer.evaluate(stop => stop())).toBe(false)
  await observer.dispose()
  expect(await dialog.isVisible()).toBe(true)
  expect(await dialog.locator('pre').filter({ hasText: newer }).count()).toBeGreaterThan(0)
  expect(await dialog.locator('pre').filter({ hasText: older }).count()).toBe(0)
  expectConsole(journey.console)
})

it('C-38 切到另一张卡时，详情未到或失败均不能绑定前一张卡', async () => {
  const journey = await openTavern()
  const { page } = journey
  const dialog = await newGame(page)
  const path = await importCard(page, dialog, sailor, reply)
  await importCard(page, dialog, keeper, greeting)
  const submit = button(dialog, '以所选角色卡开始新局')
  const previous = dialog.getByText(greeting, { exact: true })
  await previous.waitFor()
  expect(await submit.isEnabled()).toBe(true)

  const error = '角色卡详情读取失败'
  await page.route(url => url.pathname === path, route => route.fulfill({ status: 500, json: { error } }), { times: 1 })
  await using barrier = await routeBarrier(page, path)
  await button(dialog, sailor).click()
  await barrier.waitUntilBlocked()
  const expectBlocked = async () => {
    expect(await button(dialog, sailor).getAttribute('aria-pressed')).toBe('true')
    expect(await previous.count()).toBe(0)
    expect(await submit.isDisabled()).toBe(true)
  }
  await expectBlocked()
  barrier.release()
  await dialog.getByText(error, { exact: true }).waitFor()
  await expectBlocked()

  await button(dialog, keeper).click()
  await previous.waitFor()
  await button(dialog, sailor).click()
  await dialog.getByText(reply, { exact: true }).waitFor()
  expect(await submit.isEnabled()).toBe(true)
  const base = await startGame(page, dialog, sailor)
  expect(await journey.hostFetch(base + '/mvu')).toMatchObject({
    status: 200, body: { cardName: sailor, cardId: path.split('/').at(-1) },
  })
  expectConsole(journey.console, [{ pathname: path, status: 500 }])
})

async function post(page: Page, path: string, body: object) {
  const status = await page.evaluate(async (args) => {
    const result = await fetch(args.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(args.body),
    })
    return result.status
  }, { path, body })
  expect(status).toBe(200)
}

it('C-39 同一时间戳的运行状态仍串行轮询直到主机完成，切换会话后丢弃旧响应', async () => {
  const journey = await openTavern()
  const { page, hostFetch } = journey
  // 空白开场让候选任务在主机直接完成，无须请求模型。面板与变量一起读取后台任务状态。
  const base = await openGame(page, ' ')
  const background = base + '/background'
  const mvu = base + '/mvu'
  await post(page, base + '/candidates', {})
  const done = await hostFetch(background)
  expect(done).toMatchObject({ status: 200, body: { statuses: { candidates: { status: 'done' } } } })
  const snapshot = done.body as TavernBackgroundView
  const candidates = snapshot.statuses.candidates
  if (!candidates) throw new Error('主机没有返回候选任务状态')
  const running = { ...snapshot, statuses: { candidates: { ...candidates, status: 'running' } } }
  const refresh = button(page, '刷新状态')
  const live = page.getByTestId('mvu-live-vars').filter({ visible: true })
  const commit = async (summary: string) => post(page, mvu, { variables: { stage: summary }, summary })
  let reads = 0
  let polls = 0
  page.on('request', (request) => {
    if (request.method() !== 'GET') return
    const path = new URL(request.url()).pathname
    if (path === mvu) reads++
    if (path === background) polls++
  })
  const pollInterval = 1500
  const clockStart = Date.now()
  await page.clock.install({ time: clockStart })
  await page.clock.pauseAt(clockStart + 10_000)
  // 假时钟暂停时 rAF 会挂起；先借 MessageChannel 让微任务和定时器注册完成，再推进一帧。
  const flushFrameWhilePaused = async () => {
    await page.evaluate(() => new Promise<void>((resolve) => {
      const channel = new MessageChannel()
      channel.port1.onmessage = () => { resolve() }
      channel.port2.postMessage(null)
    }))
    await page.clock.runFor(16)
  }
  const waitPanelRefresh = async (action: () => Promise<void>, label: string, exact = false) => {
    const [mvuRes, bgRes] = await Promise.all([
      page.waitForResponse(res => res.request().method() === 'GET' && new URL(res.url()).pathname === mvu),
      page.waitForResponse(res => res.request().method() === 'GET' && new URL(res.url()).pathname === background),
      action(),
    ])
    expect([mvuRes.status(), bgRes.status()]).toEqual([200, 200])
    await live.getByText(label, { exact }).first().waitFor()
    await flushFrameWhilePaused()
  }
  // 先监听响应再推进一个轮询周期，避免网络快于测试注册监听，或主机繁忙时提前进入下一轮。
  const nextPoll = async () => {
    const [response] = await Promise.all([
      page.waitForResponse(res => res.request().method() === 'GET' && new URL(res.url()).pathname === background),
      page.clock.runFor(pollInterval),
    ])
    expect(response.status()).toBe(200)
    const body: unknown = await response.json()
    return body
  }
  await page.route(url => url.pathname === background, route => route.fulfill({ json: running }), { times: 2 })
  await commit('第一轮读数')
  await waitPanelRefresh(() => refresh.click(), '第一轮读数')
  expect([reads, polls]).toEqual([1, 1])

  await using slow = await routeBarrier(page, mvu)
  expect(await nextPoll()).toMatchObject({ statuses: { candidates: { status: 'running', updatedAt: candidates.updatedAt } } })
  await slow.waitUntilBlocked()
  await commit('第二轮读数')
  // 一轮的变量还没返回，即使跨过两个轮询周期也不得发起下一轮。
  await page.clock.runFor(2 * pollInterval + 200)
  expect([reads, polls]).toEqual([2, 2])
  const secondMvu = page.waitForResponse(res => res.request().method() === 'GET' && new URL(res.url()).pathname === mvu)
  slow.release()
  expect((await secondMvu).status()).toBe(200)
  await live.getByText('第二轮读数').first().waitFor()
  await flushFrameWhilePaused()
  await commit('主机已完成')
  const finalMvu = page.waitForResponse(res => res.request().method() === 'GET' && new URL(res.url()).pathname === mvu)
  expect(await nextPoll()).toMatchObject({ statuses: { candidates: { status: 'done', updatedAt: candidates.updatedAt } } })
  expect((await finalMvu).status()).toBe(200)
  await live.getByText('主机已完成').first().waitFor()
  await flushFrameWhilePaused()
  await page.clock.runFor(2 * pollInterval + 200)
  expect([reads, polls]).toEqual([3, 3])

  // 另启一轮，在旧会话的下一次轮询尚未完成时切换角色。
  const settlement = { ...candidates, task: 'settlement', status: 'running' }
  const busy = { ...snapshot, statuses: { ...snapshot.statuses, settlement } }
  await page.route(url => url.pathname === background, route => route.fulfill({ json: busy }), { times: 2 })
  await waitPanelRefresh(() => refresh.click(), '结算中…', true)
  await using late = await routeBarrier(page, mvu)
  expect(await nextPoll()).toMatchObject({ statuses: { settlement: { status: 'running' } } })
  await late.waitUntilBlocked()
  await commit('旧会话迟到的回执')
  const next = await newGame(page)
  await importCard(page, next, sailor, reply)
  await next.getByText(reply, { exact: true }).waitFor()
  const second = await startGame(page, next, sailor)
  expect(second).not.toBe(base)
  const delivered = page.waitForResponse(response => new URL(response.url()).pathname === mvu && response.request().method() === 'GET')
  late.release()
  expect(await (await delivered).json()).toMatchObject({ cardName: keeper, summary: '旧会话迟到的回执' })
  await page.clock.runFor(2 * pollInterval + 200)
  await page.clock.resume()
  await afterPaint(page)
  expect([reads, polls]).toEqual([5, 5])
  expect(await live.innerText()).not.toMatch(/旧会话迟到的回执|结算中|主机已完成/u)
  expect(await page.getByTestId('mvu-card-header').filter({ visible: true }).getByRole('heading').innerText()).toBe(sailor)
  expectConsole(journey.console)
})
