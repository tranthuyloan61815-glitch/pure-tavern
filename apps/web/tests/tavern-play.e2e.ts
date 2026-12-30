/** 在真实浏览器里校验经典对话、候选分叉和存档点的回放与回退。 */
import type { Locator, Page } from 'playwright'
import { expect, it } from 'vitest'
import { buildCardFile, buildClassicJsonl, expectConsole, openTavern, type TavernFile, type TavernJourney } from './tavern-journey.ts'

const keeper = '灯塔守夜人'
const question = '有人吗？'
const original = '稍等。'
const alternate = '请进，灯已经点亮了。'
const edited = '灯已点好，请沿北梯上塔。'
const parentText = '潮水退了，请从南门进来。'
const bookmark = '涨潮之前'

function button(scope: Page | Locator, name: string) {
  return scope.getByRole('button', { name, exact: true })
}

async function upload(page: Page, trigger: Locator, file: TavernFile) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), trigger.click()])
  await chooser.setFiles(file)
}

async function importStory(page: Page) {
  const workbench = page.getByTestId('tavern-scenarios-page')
  if (!await workbench.isVisible()) await button(page, '剧本库').click()
  await workbench.locator('[data-workbench-tab="cards"]').click()
  const library = workbench.getByTestId('workbench-card-lobby')
  await upload(page, button(library, '导入角色卡'), buildCardFile('png', keeper))
  await library.getByText('已导入角色卡：' + keeper, { exact: true }).waitFor()
  await button(library, '开始游玩').click()
  const card = page.locator('[data-tavern-card]:visible')
  await card.getByText(keeper, { exact: true }).waitFor()
  const sessionId = await currentId(page)
  await button(card, '工作室 / 设定').click()
  await page.locator('#tavern-studio-tab-cards:visible').click()
  const [imported] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/session/importClassicChat'),
    upload(page, button(page, '导入 ST 聊天 (.jsonl/.json)'), buildClassicJsonl(keeper)),
  ])
  // CLI 从临时根目录启动；导入未指定目录时必须继承当前工坊，后续分叉仍可从同一侧栏打开。
  expect(imported.status()).toBe(200)
  const payload: unknown = imported.request().postDataJSON()
  expect(payload).toHaveProperty('payload.args.request.sessionId', sessionId)
  expect(payload).not.toHaveProperty('payload.args.request.cwd')
  const { result } = await imported.json() as { result: { ok: boolean; value: { sessionId: string; importedCount: number } } }
  expect(result).toMatchObject({ ok: true, value: { importedCount: 2 } })
  return result.value.sessionId
}

function chatFor(page: Page, id: string) {
  return page.locator(`[data-conversation-session="${id}"]:visible`)
}

async function currentId(page: Page, previous?: string) {
  const exclude = previous ? `:not([data-conversation-session="${previous}"])` : ''
  const chat = page.locator('[data-conversation-session]:visible' + exclude)
  const id = await chat.getAttribute('data-conversation-session')
  if (!id) throw new Error('当前会话缺少标识')
  return id
}

async function edit(chat: Locator, before: string, after: string) {
  const toolbar = chat.locator('[data-turn-tail] [data-tavern-floor]')
  await button(toolbar, '编辑').click()
  const editor = toolbar.getByRole('textbox')
  expect(await editor.inputValue()).toBe(before)
  await editor.fill(after)
  await button(toolbar, '保存').click()
  await editor.waitFor({ state: 'hidden' })
  await chat.locator('[data-tavern-floor-body-seq]').getByText(after, { exact: true }).waitFor()
}

async function selectChat(page: Page, id: string) {
  await page.locator(`[data-row-key="session:${id}"]`).click()
  const chat = chatFor(page, id)
  await chat.waitFor()
  return chat
}

async function forkBookmark(page: Page, parentId: string, seq: number) {
  const fold = page.getByTestId('mvu-bookmarks-fold').filter({ visible: true })
  if (!await fold.isVisible()) await page.locator('[data-tavern-header-status]:visible').click()
  await fold.locator('summary').click()
  await fold.getByText('暂无命名存档点').waitFor()
  await fold.getByRole('textbox', { name: /存档点名称/u }).fill(bookmark)
  await button(fold, '标记当前进度').click()
  const item = fold.locator('[data-bookmark-id]').filter({ hasText: bookmark })
  await item.getByText(`第 2 楼 · #${seq}`, { exact: true }).waitFor()
  const body = chatFor(page, parentId).locator(`[data-tavern-floor-body-seq="${seq}"]:visible`)
  expect(await body.count()).toBe(1)
  await button(item, '跳至该楼').click()
  await expect.poll(() => body.getAttribute('data-tavern-floor-flash'), { timeout: 15_000 }).toBe('true')
  expect(await page.locator('[data-tavern-floor-flash="true"]').count()).toBe(1)
  await button(item, '平行分叉').click()
  return currentId(page, parentId)
}

async function readStory({ hostFetch }: TavernJourney, id: string) {
  const base = '/api/tavern/sessions/' + encodeURIComponent(id)
  const [mvu, marks, story] = await Promise.all([
    hostFetch(base + '/mvu'),
    hostFetch(base + '/bookmarks'),
    hostFetch(base + '/export-story?format=txt'),
  ])
  expect([mvu.status, marks.status, story.status]).toEqual([200, 200, 200])
  return { mvu: mvu.body, marks: marks.body, story: story.body }
}

async function checkStory(journey: TavernJourney, id: string, seq: number, state: 'parent' | 'swipe' | 'bookmark') {
  const text = { parent: parentText, swipe: edited, bookmark: original }[state]
  const chat = await selectChat(journey.page, id)
  await chat.getByText(question, { exact: true }).waitFor()
  const body = chat.locator(`[data-tavern-floor-body-seq="${seq}"]`)
  await body.getByText(text, { exact: true }).waitFor()
  expect(await chat.locator('[data-tavern-floor-body-seq]').allInnerTexts()).toEqual([text])
  const toolbar = chat.locator(`[data-tavern-floor="${seq}"]`)
  await toolbar.getByText(state === 'bookmark' ? '1 / 1' : '2 / 2', { exact: true }).waitFor()
  const snapshot = await readStory(journey, id)
  expect(snapshot).toMatchObject({
    mvu: {
      recentFloors: [
        { floor: 1, role: 'user', preview: question },
        { floor: 2, role: 'assistant', seq, preview: text },
      ],
    },
    marks: { bookmarks: state === 'parent' ? [{ name: bookmark, floorNo: 2, targetSeq: seq }] : [] },
    story: { floorCount: 2 },
  })
  expect(snapshot.story).toHaveProperty('content', expect.stringContaining('\n' + question + '\n'))
  expect(snapshot.story).toHaveProperty('content', expect.stringContaining('\n' + text + '\n'))
  if (state !== 'parent') return snapshot
  const swipes = await journey.hostFetch(`/api/tavern/sessions/${encodeURIComponent(id)}/swipes/${seq}/diff?a=0&b=1`)
  expect(swipes).toMatchObject({
    status: 200,
    body: {
      targetSeq: seq, swipeCount: 2,
      diff: { segments: [{ kind: 'removed', text: original }, { kind: 'added', text: parentText }] },
    },
  })
  return { ...snapshot, swipes: swipes.body }
}

async function rollback(chat: Locator) {
  await button(chat, '回退至此楼前').click()
  const prompt = chat.getByText('确认物理删除此楼及后续全部轮次？', { exact: true })
  await prompt.waitFor()
  await button(chat, '确认').click()
  await chat.getByText(question, { exact: true }).waitFor({ state: 'detached' })
  await chat.locator('[data-tavern-floor-body-seq]').waitFor({ state: 'detached' })
  expect(await chat.isVisible()).toBe(true)
}

it('编辑指定候选与存档点分叉分别回放，回退子会话不影响父会话', async () => {
  const journey = await openTavern()
  const { page } = journey
  const parentId = await importStory(page)
  const parent = chatFor(page, parentId)
  const body = parent.locator('[data-tavern-floor-body-seq]')
  await body.getByText(alternate, { exact: true }).waitFor()
  const toolbar = parent.locator('[data-turn-tail] [data-tavern-floor]')
  await toolbar.getByText('2 / 2', { exact: true }).waitFor()
  // JSONL 默认激活索引 1。先切回索引 0，再用界面的「下一分支」显式选中索引 1。
  await toolbar.getByTitle('上一分支').click()
  await body.getByText(original, { exact: true }).waitFor()
  await toolbar.getByText('1 / 2', { exact: true }).waitFor()
  await toolbar.getByTitle('下一分支').click()
  await body.getByText(alternate, { exact: true }).waitFor()
  await edit(parent, alternate, edited)
  await button(toolbar, '从此分支开新线').click()
  const firstId = await currentId(page, parentId)
  await chatFor(page, firstId).locator('[data-tavern-floor-body-seq]').getByText(edited, { exact: true }).waitFor()
  // 父局再改一次，区分第一次分叉时的快照和父局当前正文。存档点只继承楼层边界处的索引 0。
  await selectChat(page, parentId)
  await edit(parent, edited, parentText)
  const seq = Number(await toolbar.getAttribute('data-tavern-floor'))
  expect(seq).toBeGreaterThan(0)
  const secondId = await forkBookmark(page, parentId, seq)
  expect(new Set([parentId, firstId, secondId]).size).toBe(3)
  await chatFor(page, secondId).locator('[data-tavern-floor-body-seq]').getByText(original, { exact: true }).waitFor()
  await journey.reload()
  await chatFor(page, secondId).locator('[data-tavern-floor-body-seq]').getByText(original, { exact: true }).waitFor()
  const before = await checkStory(journey, parentId, seq, 'parent')
  const sibling = await checkStory(journey, secondId, seq, 'bookmark')
  await checkStory(journey, firstId, seq, 'swipe')
  await rollback(chatFor(page, firstId))
  expect(await readStory(journey, firstId)).toMatchObject({
    mvu: { recentFloors: [] }, marks: { bookmarks: [] }, story: { floorCount: 0 },
  })
  expect(await readStory(journey, secondId)).toEqual(sibling)
  expect(await checkStory(journey, parentId, seq, 'parent')).toEqual(before)
  expectConsole(journey.console)
})
