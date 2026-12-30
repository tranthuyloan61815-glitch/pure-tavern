/** 在隔离的真实酒馆服务和 Chromium 中验证宽屏 MVU 自动展开与两步回滚、小说阅读模式持久化以及移动端零横向溢出。 */
import type { Locator, Page } from 'playwright'
import { expect, it } from 'vitest'
import { buildCardFile, expectConsole, openTavern } from './tavern-journey.ts'

const cardName = '观潮人'
const cardGreeting = '潮汐表已经翻到今晚。'
const readerModeKey = 'dsh:tavern:reader-mode'

function button(scope: Page | Locator, name: string) {
  return scope.getByRole('button', { name, exact: true })
}

async function afterPaint(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => { resolve() }))
  }))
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

async function expectNoHorizontalOverflow(page: Page, stage: string) {
  await afterPaint(page)
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  expect(metrics.scrollWidth, stage).toBeLessThanOrEqual(metrics.innerWidth)
}

it('宽屏 MVU 自动展开与两步回滚、小说阅读模式持久化及 390×844 移动端零横向溢出', async () => {
  const journey = await openTavern()
  const { page, hostFetch } = journey

  // (a) 1680×1000 宽屏开局自动展开 MVU HUD，执行 $.hp = 85 → 40，刷新并两步回滚到 85。
  const library = await openLibrary(page)
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    button(library, '导入角色卡').click(),
  ])
  await chooser.setFiles(buildCardFile('json', cardName, cardGreeting))
  await library.getByText('已导入角色卡：' + cardName, { exact: true }).waitFor()
  await button(library, '开始游玩').click()

  const header = page.getByTestId('mvu-card-header').filter({ visible: true })
  await header.getByRole('heading', { name: cardName, exact: true }).waitFor()
  const live = page.getByTestId('mvu-live-vars').filter({ visible: true })
  await live.waitFor()
  const sessionId = await header.evaluate(node => node.closest('[data-sidebar-right-session]')?.getAttribute('data-sidebar-right-session'))
  if (!sessionId) throw new Error('MVU 面板没有关联会话标识')
  const basePath = `/api/tavern/sessions/${encodeURIComponent(sessionId)}`

  await page.getByText('开发者调试与手动变量脚本', { exact: true }).click()
  const scriptBox = page.getByRole('textbox', { name: "_.add('$.affection', 5)", exact: true })
  const applyScript = button(page, '执行更新提交')
  const hpMeter = live.getByRole('progressbar', { name: '$.hp', exact: true })

  await scriptBox.fill("_.set('$.hp', 85)")
  await applyScript.click()
  await expect.poll(() => hpMeter.getAttribute('aria-valuenow'), { timeout: 15_000 }).toBe('85')
  expect(await hostFetch(basePath + '/mvu')).toMatchObject({ status: 200, body: { variables: { hp: 85 } } })

  await scriptBox.fill("_.set('$.hp', 40)")
  await applyScript.click()
  await expect.poll(() => hpMeter.getAttribute('aria-valuenow'), { timeout: 15_000 }).toBe('40')
  await button(page, '刷新状态').click()
  await expect.poll(() => hpMeter.getAttribute('aria-valuenow'), { timeout: 15_000 }).toBe('40')

  const timelineRes = await hostFetch(basePath + '/mvu/timeline')
  expect(timelineRes.status).toBe(200)
  const timeline = (timelineRes.body as { timeline: { seq: number; variables: { hp?: number } }[] }).timeline
  const entry85 = timeline.find(item => item.variables.hp === 85)
  if (!entry85) throw new Error('时间轴中缺少 hp=85 快照')

  const timelineFold = page.getByTestId('mvu-timeline-fold').filter({ visible: true })
  await timelineFold.locator('summary').click()
  const row85 = timelineFold.locator(`[data-mvu-timeline-seq="${entry85.seq}"]`)
  await row85.waitFor()
  await button(row85, '回滚至此').click()
  const confirmRollback = button(row85, '确认回滚')
  await confirmRollback.waitFor()
  expect(await hpMeter.getAttribute('aria-valuenow')).toBe('40')
  await confirmRollback.click()
  await timelineFold.getByText(`已回滚至 #${entry85.seq} 快照`, { exact: true }).waitFor()
  await expect.poll(() => hpMeter.getAttribute('aria-valuenow'), { timeout: 15_000 }).toBe('85')

  await journey.reload()
  await live.waitFor()
  await expect.poll(() => hpMeter.getAttribute('aria-valuenow'), { timeout: 15_000 }).toBe('85')
  expect(await hostFetch(basePath + '/mvu')).toMatchObject({ status: 200, body: { variables: { hp: 85 } } })

  // (b) 小说阅读模式开关：验证根属性与 localStorage，刷新后持久化，最后干净关闭。
  const profileTab = page.locator('#tavern-studio-tab-profile:visible')
  if (!await profileTab.isVisible()) {
    await header.getByRole('button', { name: '打开人物卡 ↗' }).click()
  }
  await profileTab.click()
  const readerToggle = page.getByTestId('novel-reader-mode-toggle').filter({ visible: true })
  await readerToggle.waitFor()
  expect(await readerToggle.isChecked()).toBe(false)
  await readerToggle.check()
  expect(await page.evaluate(() => document.documentElement.dataset.tavernReaderMode)).toBe('novel')
  expect(await page.evaluate(key => localStorage.getItem(key), readerModeKey)).toBe('novel')

  await journey.reload()
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.tavernReaderMode), {
    timeout: 15_000,
  }).toBe('novel')
  expect(await page.evaluate(key => localStorage.getItem(key), readerModeKey)).toBe('novel')
  if (!await profileTab.isVisible()) {
    await header.getByRole('button', { name: '打开人物卡 ↗' }).click()
  }
  await profileTab.click()
  await readerToggle.waitFor()
  expect(await readerToggle.isChecked()).toBe(true)
  await readerToggle.uncheck()
  expect(await page.evaluate(() => document.documentElement.dataset.tavernReaderMode)).toBeUndefined()
  expect(await page.evaluate(key => localStorage.getItem(key), readerModeKey)).toBe('off')

  // (c) 390×844 移动端：活跃对话、MVU 面板和工作台角色卡页签均不得横向溢出。
  await page.setViewportSize({ width: 390, height: 844 })
  await afterPaint(page)
  const rightPanel = page.locator('[data-sidebar-right-panel][data-sidebar-right-open]:visible')
  if (await rightPanel.count() > 0) {
    const toggle = page.locator('[data-sidebar-right-toggle]:visible').first()
    if (await toggle.isVisible()) await toggle.click()
  }
  await page.locator('[data-conversation-session]:visible').waitFor()
  await expectNoHorizontalOverflow(page, '移动端活跃对话')

  if (!await live.isVisible()) {
    await page.locator('[data-tavern-header-status]:visible').click()
  }
  await live.waitFor()
  await expectNoHorizontalOverflow(page, '移动端 MVU 面板')

  if (await rightPanel.count() > 0) {
    const toggle = page.locator('[data-sidebar-right-toggle]:visible').first()
    if (await toggle.isVisible()) await toggle.click()
  }
  const opener = page.locator('[data-sidebar-opener]:visible').first()
  if (await opener.isVisible()) await opener.click()
  await openLibrary(page)
  await expectNoHorizontalOverflow(page, '移动端工作台角色卡页签')

  expectConsole(journey.console)
})
