/** 在全新 Web 服务中验证酒馆插件、角色卡持久化和浏览器错误监控。 */
import type { Page, Request, Response } from 'playwright'
import { expect, it } from 'vitest'
import { buildCardFile, openTavern, routeBarrier, type TavernJourney } from './tavern-journey.ts'

const cardsPath = '/api/tavern/cards'
const importPath = cardsPath + '/import'
const name = '灯塔守夜人'

async function openLibrary(page: Page) {
  const workbench = page.getByTestId('tavern-scenarios-page')
  const nav = page.getByRole('button', { name: '剧本库', exact: true })
  await nav.waitFor()
  if (!await workbench.isVisible()) await nav.click()
  await workbench.locator('[data-workbench-tab="cards"]').click()
  const library = workbench.getByTestId('workbench-card-lobby')
  await library.waitFor()
  return library
}

function expectClean(journey: TavernJourney) {
  expect(journey.console.errors).toEqual([])
  expect(journey.console.pageErrors).toEqual([])
  expect(journey.console.warnings).toEqual([])
}

it.each(['png', 'json'] as const)('空库冷启动加载酒馆插件，界面导入 %s 角色卡后刷新仍对应同一条主机记录', async (format) => {
  const journey = await openTavern()
  const { page, hostFetch } = journey
  const isAvatar = (url: string) => /^\/api\/tavern\/cards\/[^/]+\/avatar$/u.test(new URL(url).pathname)
  let avatarRequests = 0
  let avatarNotFound = 0
  page.on('request', (request) => { if (isAvatar(request.url())) avatarRequests++ })
  page.on('response', (response) => { if (response.status() === 404 && isAvatar(response.url())) avatarNotFound++ })
  const library = await openLibrary(page)
  const choices = library.locator('[data-card-choice-id]')
  await library.getByText('暂无匹配的角色卡，先导入一张开始吧。', { exact: true }).waitFor()
  expect(await choices.count()).toBe(0)
  expectClean(journey)

  await using barrier = await routeBarrier(page, importPath, 'POST')
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    library.getByRole('button', { name: '导入角色卡', exact: true }).click(),
  ])
  await chooser.setFiles(buildCardFile(format, name))
  await barrier.waitUntilBlocked()
  expect(await hostFetch(cardsPath)).toEqual({ status: 200, body: { cards: [] } })
  const imported = page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === importPath)
  barrier.release()
  const response = await imported
  expect(response.status()).toBe(200)
  const result = await response.json() as { card: { cardId: string; name: string } }
  const { cardId } = result.card
  expect(cardId).toMatch(/\S/u)
  expect(result.card.name).toBe(name)
  await library.getByText('已导入角色卡：' + name, { exact: true }).waitFor()
  expect(await choices.getAttribute('data-card-choice-id')).toBe(cardId)
  expectClean(journey)

  await journey.reload()
  const reloaded = await openLibrary(page)
  const persisted = reloaded.locator('[data-card-choice-id]')
  await persisted.getByText(name, { exact: true }).waitFor()
  expect(await persisted.count()).toBe(1)
  expect(await persisted.getAttribute('data-card-choice-id')).toBe(cardId)
  expect(await hostFetch(cardsPath)).toMatchObject({
    status: 200,
    body: { cards: [{ cardId, name, hasAvatar: format === 'png' }] },
  })
  if (format === 'png') {
    const portrait = persisted.locator('img')
    await portrait.waitFor()
    await expect.poll(() => portrait.evaluate(node => node instanceof HTMLImageElement ? node.naturalWidth : 0), {
      timeout: 15_000,
    }).toBeGreaterThan(0)
    expect(avatarRequests).toBeGreaterThan(0)
  } else {
    expect(await persisted.locator('img').count()).toBe(0)
    // 进入聊天后，角色横幅和开场白都需要查询头像元数据；只等待本次点击新发起的列表请求。
    const freshRequests = new Set<Request>()
    const trackFresh = (req: Request) => {
      if (req.method() === 'GET' && new URL(req.url()).pathname === cardsPath) freshRequests.add(req)
    }
    page.on('request', trackFresh)
    let metadata: Response
    try {
      ;[metadata] = await Promise.all([
        page.waitForResponse(res => freshRequests.has(res.request())),
        reloaded.getByRole('button', { name: '开始游玩', exact: true }).click(),
      ])
    } finally {
      page.off('request', trackFresh)
    }
    expect(metadata.status()).toBe(200)
    expect(await metadata.json()).toMatchObject({ cards: [{ cardId, hasAvatar: false }] })
    const banner = page.locator(`[data-tavern-card="${cardId}"]:visible`)
    const greeting = page.locator(`[data-tavern-greeting="${cardId}"]:visible`)
    await banner.locator('[data-avatar-initial="灯"]').waitFor({ state: 'attached' })
    await greeting.locator('[data-avatar-initial="灯"]').waitFor({ state: 'attached' })
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => { resolve() }))))
    expect(avatarRequests).toBe(0)
  }
  expect(avatarNotFound).toBe(0)
  expectClean(journey)
})

it('访问不存在的角色卡返回 404，控制台监听器记录到对应错误', async () => {
  const journey = await openTavern()
  expectClean(journey)
  const missing = await journey.page.evaluate(async (path) => {
    const response = await fetch(path)
    const body: unknown = await response.json()
    return { status: response.status, body }
  }, cardsPath + '/missing-card')
  expect(missing).toEqual({ status: 404, body: { error: 'CARD_NOT_FOUND' } })
  await expect.poll(() => journey.console.errors, { timeout: 15_000 }).toEqual([
    'HTTP 404 /api/tavern/cards/missing-card',
  ])
  expect(journey.console.pageErrors).toEqual([])
  expect(journey.console.warnings).toEqual([])
})
