/// <reference lib="esnext.disposable" />
/** 同一临时主目录先后由两个真实 Web 进程独占，第二次只从已落盘的数据恢复。 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, request, type APIRequestContext, type Locator, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { WELCOME_NOTICE_COPY } from './scaffold.ts'
import { ZH_BROWSER_LOCALE, requireDist } from './support.ts'
import { expectConsole, startServer, watchConsole, type TavernJourney } from './tavern-journey.ts'

const scripts = '/api/tavern/scripts'
const scenarios = '/api/tavern/scenarios'
const scriptTitle = '三夜航程'
const chunks = ['雾港启航', '穿过浅滩', '归航入港']
const kept = '守塔人沉默地举起了青铜灯。'
const removed = '海盗拔剑偷袭，黑帆骤然升起。'
const keptQuery = '青铜灯'
const removedQuery = '黑帆'
type HostFetch = TavernJourney['hostFetch']

function sessionPath(id: string) {
  return `/api/tavern/sessions/${encodeURIComponent(id)}`
}

async function connect(world: string, resources: AsyncDisposableStack) {
  const address = await startServer(world, (_name, dispose) => { resources.defer(dispose) })
  const host = await request.newContext({ baseURL: address.origin, timeout: 15_000, maxRedirects: 0 })
  resources.defer(() => host.dispose())
  const response = await host.get(address.href).catch(() => { throw new Error('无法连接酒馆服务') })
  if (response.status() !== 303) throw new Error('酒馆测试会话建立失败')
  const hostFetch: HostFetch = async (path) => {
    const url = URL.parse(path, address.origin)
    if (!url || url.origin !== address.origin || !url.pathname.startsWith('/api/tavern/')) {
      throw new Error('仅允许回读本次酒馆服务的接口')
    }
    const result = await host.get(url.pathname + url.search).catch(() => { throw new Error('回读酒馆数据失败') })
    const body: unknown = await result.json().catch(() => { throw new Error('酒馆响应不是有效的 JSON') })
    return { status: result.status(), body }
  }
  return { host, hostFetch, origin: address.origin }
}

type Connection = Awaited<ReturnType<typeof connect>>

async function post<T>(host: APIRequestContext, path: string, data: object, status = 200): Promise<T> {
  const response = await host.post(path, { data }).catch(() => { throw new Error('酒馆测试请求失败') })
  expect(response.status(), path).toBe(status)
  return await response.json().catch(() => { throw new Error('酒馆测试请求未返回 JSON') }) as T
}

async function rpc<T>(host: APIRequestContext, action: string, input: object): Promise<T> {
  const method = 'session/' + action
  type Result = { ok: true; value: T } | { ok: false; error: { code: string } }
  const { result } = await post<{ result: Result }>(host, '/api/' + method, {
    type: 'client-request', rpcId: randomUUID(), method, payload: { args: { request: input } },
  })
  if (!result.ok) throw new Error(method + ' 调用失败：' + result.error.code)
  return result.value
}

type Scenario = { workspaceId: string; directory: string; scriptId: string }

async function createSession(host: APIRequestContext, scenario: Scenario, messages: { role: 'user' | 'assistant'; text: string }[]) {
  const { sessionId } = await rpc<{ sessionId: string }>(host, 'create', { workspaceId: scenario.workspaceId })
  const imported = await rpc(host, 'importClassicChat', { sessionId, cwd: scenario.directory, format: 'jsonl', messages })
  expect(imported).toMatchObject({ sessionId, importedCount: messages.length })
  return sessionId
}

async function checkCursor(hostFetch: HostFetch, sessionId: string, scriptId: string, cursorIndex: number) {
  const base = sessionPath(sessionId)
  const script = { id: scriptId, cursorIndex, chunkCount: chunks.length }
  expect(await hostFetch(base + '/scripts')).toMatchObject({ status: 200, body: { scripts: [script] } })
  expect(await hostFetch(base + '/mvu')).toMatchObject({ status: 200, body: { scriptId, activeScript: script } })
}

async function checkPlot(hostFetch: HostFetch, sessionId: string, beforeRollback: boolean) {
  const base = sessionPath(sessionId)
  const totalFloors = beforeRollback ? 4 : 2
  const story = await hostFetch(base + '/export-story')
  expect(story).toMatchObject({ status: 200, body: { floorCount: totalFloors } })
  const { markdown } = story.body as { markdown: string }
  expect(markdown).toContain(kept)
  expect(markdown.includes(removed)).toBe(beforeRollback)

  // 只有被删的剧情会触发战斗技法，楼层计数和关键词归因应同时恢复。
  const radar = await hostFetch(base + '/radar')
  expect(radar).toMatchObject({ status: 200, body: { totalFloors, unsummarizedFloors: totalFloors } })
  const { activatedSkills } = radar.body as { activatedSkills: { id: string }[] }
  expect(activatedSkills.map(skill => skill.id)).toContain('builtin-dialogue')
  expect(activatedSkills.some(skill => skill.id === 'builtin-combat')).toBe(beforeRollback)

  const search = (query: string) => hostFetch(base + '/history-search?q=' + encodeURIComponent(query))
  expect(await search(keptQuery)).toMatchObject({
    status: 200, body: { totalFloors, matches: [{ floor: 2, snippet: kept }] },
  })
  expect(await search(removedQuery)).toMatchObject({
    status: 200, body: { totalFloors, matches: beforeRollback ? [{ floor: 4, snippet: removed }] : [] },
  })
}

async function seed(world: string) {
  await using resources = new AsyncDisposableStack()
  const connection = await connect(world, resources)
  const { host, hostFetch } = connection
  const rawText = chunks.map(title => title + '\n' + '潮起潮落。'.repeat(110)).join('\n\n')
  const { scenario } = await post<{ scenario: Scenario }>(host, scenarios, {
    title: '灯塔航海记', scriptTitle, rawScriptText: rawText,
  }, 201)
  const { workspaceId, scriptId } = scenario
  expect(scriptId).toMatch(/^[\w-]+$/u)
  const a = await createSession(host, scenario, [
    { role: 'user', text: '今晚谁值守？' }, { role: 'assistant', text: kept },
    { role: 'user', text: '远处有什么动静？' }, { role: 'assistant', text: removed },
  ])
  const b = await createSession(host, scenario, [
    { role: 'user', text: '港口起雾了吗？' }, { role: 'assistant', text: '航船还在等待放晴。' },
  ])
  expect(a).not.toBe(b)
  await checkCursor(hostFetch, a, scriptId, 0)
  await advanceInBrowser(connection, a)
  const jump = sessionPath(a) + '/scripts/' + scriptId + '/cursor'
  expect(await post(host, jump, { cursorIndex: chunks.length }, 400)).toMatchObject({ code: 'BAD_REQUEST' })
  await checkCursor(hostFetch, a, scriptId, 2)
  await checkCursor(hostFetch, b, scriptId, 0)
  await checkPlot(hostFetch, a, true)

  // 按真实事件的回合起点截断，避免把楼层序号误作事件偏移。
  const { records } = await rpc<{ records: { event: { type: string; seq: number } }[] }>(host, 'events', {
    address: { kind: 'session', sessionId: a },
  })
  const lastTurn = records.findLast(row => row.event.type === 'turn/start')
  if (!lastTurn) throw new Error('未找到可回滚的末回合')
  const retainedCount = lastTurn.event.seq
  expect(await rpc(host, 'truncateToFloor', { sessionId: a, retainedCount, reactivate: true })).toMatchObject({ retainedCount })
  await checkPlot(hostFetch, a, false)
  return { workspaceId, scriptId, a, b }
}

type Fixture = Awaited<ReturnType<typeof seed>>

async function openBrowser({ host, origin }: Connection, resources: AsyncDisposableStack) {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  resources.defer(() => browser.close())
  const context = await browser.newContext({
    storageState: await host.storageState(), locale: ZH_BROWSER_LOCALE,
    viewport: { width: 1680, height: 1000 }, timezoneId: 'Asia/Shanghai',
  })
  resources.defer(() => context.close())
  const page = await context.newPage()
  resources.defer(() => page.close())
  const monitor = watchConsole(page)
  page.setDefaultTimeout(15_000)
  await page.goto(origin)
  await page.locator('[data-slot="root"]').waitFor({ state: 'attached' })
  // 初次启动的确认记录由宿主持久化，重启后不一定再次弹出。
  const welcome = WELCOME_NOTICE_COPY.zh
  for (const [title, action] of [[welcome.title, welcome.continueLabel], ['开始使用', '关闭']] as const) {
    await page.addLocatorHandler(page.getByRole('dialog', { name: title, exact: true }), async (dialog) => {
      await dialog.getByRole('button', { name: action, exact: true }).click()
    }, { times: 1 })
  }
  await page.getByRole('button', { name: '剧本库', exact: true }).waitFor()
  return { page, monitor }
}

async function openLibrary(page: Page) {
  const library = page.getByTestId('tavern-scenarios-page')
  if (!await library.isVisible()) await page.getByRole('button', { name: '剧本库', exact: true }).click()
  await library.getByTestId('workbench-recent-sessions').waitFor()
  return library
}

async function checkGlobalScript(page: Page, hostFetch: HostFetch, { workspaceId, scriptId }: Fixture) {
  const library = await openLibrary(page)
  const scenario = library.locator(`[data-scenario-id="${workspaceId}"]`)
  await scenario.waitFor()
  const settings = scenario.getByRole('button', { name: '剧本设定', exact: true })
  await settings.waitFor()
  const [response] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === scripts && res.request().method() === 'GET', { timeout: 20_000 }),
    settings.click(),
  ])
  const expected = { scripts: [{ id: scriptId, title: scriptTitle, chunkCount: chunks.length, cursorIndex: 0 }] }
  expect(response.status()).toBe(200)
  expect(await response.json()).toMatchObject(expected)
  const selected = page.locator('#tavern-scenario-script')
  await expect.poll(() => selected.inputValue(), { timeout: 15_000 }).toBe(scriptId)
  expect(await selected.locator('option:checked').textContent()).toBe(scriptTitle)
  await page.getByRole('button', { name: '取消', exact: true }).click()
  expect(await hostFetch(scripts)).toMatchObject({ status: 200, body: expected })
}

async function openSession(page: Page, hostFetch: HostFetch, sessionId: string, index: number) {
  const library = await openLibrary(page)
  await library.locator(`[data-recent-session-id="${sessionId}"]`).click()
  const panel = page.locator(`[data-sidebar-right-session="${sessionId}"]`)
  // 历史回放与后台恢复并行；等待宿主完成激活后，再从界面刷新状态。
  await expect.poll(async () => (await hostFetch(sessionPath(sessionId) + '/mvu')).status, { timeout: 15_000 }).toBe(200)
  await panel.getByRole('button', { name: '刷新状态', exact: true }).first().click()
  await checkProgress(panel, index)
  return panel
}

async function checkProgress(panel: Locator, index: number) {
  const progress = panel.getByTestId('script-progress-card')
  await progress.getByText(scriptTitle, { exact: true }).waitFor()
  await progress.getByText(`第 ${index + 1} / ${chunks.length} 块`, { exact: true }).waitFor()
  const current = progress.locator('[data-script-chunk-expanded="true"]')
  await current.getByText('当前', { exact: true }).waitFor()
  expect(await current.innerText()).toContain(chunks[index])
}

async function advanceInBrowser(connection: Connection, sessionId: string) {
  await using resources = new AsyncDisposableStack()
  const { page, monitor } = await openBrowser(connection, resources)
  const panel = await openSession(page, connection.hostFetch, sessionId, 0)
  await panel.getByTestId('scene-radar').getByText('动作交锋与节奏控制', { exact: true }).waitFor()
  const progress = panel.getByTestId('script-progress-card')
  const jump = progress.getByRole('spinbutton')
  await jump.fill('3')
  await jump.press('Enter')
  await progress.getByRole('button', { name: '下一轮从这里继续', exact: true }).click()
  await checkProgress(panel, 2)
  expectConsole(monitor)
}

async function checkRecoveredPlot(page: Page, panel: Locator) {
  const radar = panel.getByTestId('scene-radar')
  await radar.getByText('剧情 2 楼 · 已摘要至第 0 楼', { exact: true }).waitFor()
  await radar.getByText('潜台词与心理拉扯对话', { exact: true }).waitFor()
  expect(await radar.innerText()).not.toContain('动作交锋与节奏控制')
  const history = panel.getByTestId('mvu-history-search-fold')
  await history.locator('summary').click()
  const input = history.getByRole('textbox')
  await input.fill(keptQuery)
  await input.press('Enter')
  await history.getByText(kept, { exact: true }).waitFor()
  await input.fill(removedQuery)
  await input.press('Enter')
  await history.getByText('未找到包含该关键词的历史楼层', { exact: true }).waitFor()

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    panel.getByRole('button', { name: '导出纯净故事 (.md)', exact: true }).click(),
  ])
  try {
    const story = await readFile(await download.path(), 'utf8')
    expect(story).toContain(kept)
    expect(story).not.toContain(removed)
  } finally {
    await download.delete()
  }
}

async function recover(world: string, fixture: Fixture) {
  await using resources = new AsyncDisposableStack()
  const connection = await connect(world, resources)
  const { hostFetch } = connection
  const { page, monitor } = await openBrowser(connection, resources)
  const { a, b, scriptId } = fixture
  await checkGlobalScript(page, hostFetch, fixture)
  const panel = await openSession(page, hostFetch, a, 2)
  await checkCursor(hostFetch, a, scriptId, 2)
  await checkRecoveredPlot(page, panel)
  await checkPlot(hostFetch, a, false)
  await openSession(page, hostFetch, b, 0)
  await checkCursor(hostFetch, b, scriptId, 0)
  expectConsole(monitor)
}

it('重启酒馆服务后，同一剧本的各局进度独立，回滚剧情不再出现在导出、场景雷达或历史检索中', async () => {
  requireDist()
  const world = await mkdtemp(join(tmpdir(), 'dsh-tavern-recovery-'))
  try {
    const fixture = await seed(world)
    const file = join(world, 'home', 'tavern-assets', 'scripts', fixture.scriptId + '.json')
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ id: fixture.scriptId, cursorIndex: 0 })
    await recover(world, fixture)
  } finally {
    await rm(world, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
