/** 通过隔离的 Web 服务和 Chromium 验证经典聊天、剧本包与全库备份的转移。 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { crc32, deflateSync } from 'node:zlib'
import type { Locator, Page } from 'playwright'
import { expect, it } from 'vitest'
import { buildClassicJsonl, expectConsole, openTavern, type TavernFile, type TavernJourney } from './tavern-journey.ts'

const mib = 1024 * 1024
type Card = { cardId: string; name: string; greetings: string[] }
type Scenario = { workspaceId: string; title: string; defaultCardId: string; scriptId: string }
const script = { title: '海雾中的航海日志', chunks: [{ text: '海雾散尽，船终于靠了岸。' }], cursorIndex: 0 }

async function writeFixture(page: Page, path: string, data: object, method = 'POST', status = 200) {
  const response = await page.request.fetch(new URL(path, page.url()).href, { method, data, maxRedirects: 0 })
    .catch(() => { throw new Error('准备酒馆测试数据失败') })
  expect(response.status()).toBe(status)
  return response
}

async function createCard(page: Page, name: string) {
  const response = await writeFixture(page, '/api/tavern/cards', { name, description: '守塔人', greetings: ['今晚的灯塔亮了。'] })
  const { card } = await response.json() as { card: Card }
  expect(card.name).toBe(name)
  return card
}

async function openWorkbench(page: Page) {
  const panel = page.getByTestId('tavern-scenarios-page')
  const nav = page.getByRole('button', { name: '剧本库', exact: true })
  await nav.waitFor()
  if (!await panel.isVisible()) await nav.click()
  await panel.waitFor()
  return panel
}

async function upload(button: Locator, file: TavernFile, path: string) {
  const page = button.page()
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button.click()])
  const [response] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname === path),
    chooser.setFiles(file),
  ])
  return response
}

async function expectImportedChat(chat: Locator) {
  await chat.locator('[data-message-bubble]').getByText('有人吗？', { exact: true }).waitFor()
  expect(await chat.getByText('旧局的航海日志', { exact: true }).count()).toBe(0)
  expect(await chat.locator('[data-context-injection-body]').filter({ hasText: '有人吗？' }).count()).toBe(0)
  await chat.locator('[data-tavern-floor-body-seq]').getByText('请进，灯已经点亮了。', { exact: true }).waitFor()
  await chat.locator('[data-tavern-floor]').getByText('2 / 2', { exact: true }).waitFor()
}

it('C-34、C-35 在非空会话导入经典记录后切换到服务端新会话，刷新保留玩家气泡及回复分支', async () => {
  const journey = await openTavern()
  const { page } = journey
  // 旧局在服务的默认目录中已有对话。只预置旧局的选中状态，导入后的选择及持久化均交给页面。
  const card = await createCard(page, '林舟')
  const request = {
    cardId: card.cardId, cardName: card.name, greetings: card.greetings,
    messages: [{ role: 'user', text: '旧局的航海日志' }, { role: 'assistant', text: '昨夜无风。' }],
  }
  const seed = await writeFixture(page, '/api/session/importClassicChat', {
    type: 'client-request', rpcId: randomUUID(), method: 'session/importClassicChat', payload: { args: { request } },
  })
  const { result: prior } = await seed.json() as { result: { ok: boolean; value: { sessionId: string } } }
  expect(prior.ok).toBe(true)
  const oldId = prior.value.sessionId
  await page.evaluate((id) => {
    localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: id }))
  }, oldId)
  await journey.reload()
  const original = page.locator(`[data-conversation-session="${oldId}"]:visible`)
  await original.locator('[data-message-bubble]').filter({ hasText: '旧局的航海日志' }).waitFor()
  await page.getByTestId('mvu-card-header').getByRole('button', { name: '打开人物卡 ↗' }).click()
  const cards = page.locator('#tavern-studio-panel-cards')
  await cards.getByRole('button', { name: '取消编辑', exact: true }).click()
  const action = cards.getByRole('button', { name: '导入 ST 聊天 (.jsonl/.json)', exact: true })
  const imported = await upload(action, buildClassicJsonl(), '/api/session/importClassicChat')
  expect(imported.status()).toBe(200)
  expect(imported.request().postDataJSON()).toHaveProperty('payload.args.request.sessionId', oldId)
  const { result } = await imported.json() as {
    result: { ok: true; value: { sessionId: string; importedCount: number } } | { ok: false; error: { code: string } }
  }
  if (!result.ok) throw new Error('经典导入失败：' + result.error.code)
  const { sessionId, importedCount } = result.value
  expect(importedCount).toBe(2)
  expect(sessionId).toBeTruthy()
  expect(sessionId).not.toBe(oldId)
  const chat = page.locator(`[data-conversation-session="${sessionId}"]:visible`)
  await expectImportedChat(chat)
  await journey.reload()
  await expectImportedChat(chat)
  await chat.getByTitle('上一分支', { exact: true }).click()
  await chat.locator('[data-tavern-floor-body-seq]').getByText('稍等。', { exact: true }).waitFor()
  await chat.getByTitle('下一分支', { exact: true }).click()
  await expectImportedChat(chat)
  expectConsole(journey.console)
})

async function download(button: Locator): Promise<TavernFile> {
  const [download] = await Promise.all([button.page().waitForEvent('download'), button.click()])
  try {
    const buffer = await readFile(await download.path())
    return { name: download.suggestedFilename(), mimeType: 'application/json', buffer }
  } finally {
    await download.delete()
  }
}

function pngChunk(type: string, data: Buffer) {
  const bytes = Buffer.alloc(data.length + 12)
  bytes.writeUInt32BE(data.length)
  bytes.write(type, 4, 'ascii')
  data.copy(bytes, 8)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}

// 不压缩像素行，确保大头像的体积来自 Chromium 实际解码的图像数据。
function avatarPng(width: number, height: number) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const stride = 1 + width * 4
  const pixels = Buffer.alloc(stride * height, Buffer.from([255, 31, 94, 117]))
  for (let y = 0; y < height; y++) pixels[y * stride] = 0
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels, { level: 0 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function scenarioTile(panel: Locator, scenario: Scenario) {
  return panel.locator(`[data-scenario-id="${scenario.workspaceId}"]`)
}

async function expectScript(journey: TavernJourney, { scriptId, defaultCardId }: Scenario) {
  expect(scriptId).toMatch(/\S/u)
  expect(await journey.hostFetch('/api/tavern/scripts')).toMatchObject({
    status: 200, body: { scripts: [{ ...script, id: scriptId, boundCardId: defaultCardId, chunkCount: script.chunks.length }] },
  })
}

async function exportScenario(source: TavernJourney, name: string, title: string, avatar: Buffer) {
  const { page } = source
  const card = await createCard(page, name)
  await writeFixture(page, `/api/tavern/cards/${card.cardId}/avatar`, avatar)
  const created = await writeFixture(page, '/api/tavern/scenarios', {
    title, defaultCardId: card.cardId, scriptTitle: script.title, rawScriptText: script.chunks.map(chunk => chunk.text).join('\n\n'),
  }, 'POST', 201)
  const { scenario } = await created.json() as { scenario: Scenario }
  await expectScript(source, scenario)
  await source.reload()
  const panel = await openWorkbench(page)
  const tile = scenarioTile(panel, scenario)
  await tile.getByRole('heading', { name: title, exact: true }).waitFor()
  const file = await download(tile.getByRole('button', { name: '导出整包', exact: true }))
  expect(file.name).toBe(title + '.tavern-scenario.json')
  const bundle = JSON.parse(file.buffer.toString('utf8')) as { card: { name: string; avatarBase64: string }; script: unknown }
  expect(bundle.script).toMatchObject(script)
  expect(bundle.card.name).toBe(name)
  expect(Buffer.from(bundle.card.avatarBase64, 'base64').equals(avatar)).toBe(true)
  return { card, file }
}

async function restoreScenario(target: TavernJourney, file: TavernFile, title: string, name: string, avatar: Buffer) {
  const panel = await openWorkbench(target.page)
  const imported = await upload(panel.getByRole('button', { name: '导入剧本包' }), file, '/api/tavern/scenarios/import')
  expect(imported.status()).toBe(201)
  const { scenario } = await imported.json() as { scenario: Scenario }
  expect(scenario.title).toBe(title)
  await expectScript(target, scenario)
  const cardId = scenario.defaultCardId
  expect(cardId).toMatch(/\S/u)
  await panel.getByRole('status').filter({ hasText: '已导入剧本整包：' + title }).waitFor()
  const tile = scenarioTile(panel, scenario)
  await tile.getByRole('heading', { name: title, exact: true }).waitFor()
  await tile.getByText(name, { exact: true }).waitFor()
  const image = tile.getByRole('img', { name, exact: true })
  await image.evaluate(async (img: HTMLImageElement) => img.decode())
  const path = '/api/tavern/cards/' + cardId
  expect(await target.hostFetch(path)).toMatchObject({
    status: 200, body: { card: { cardId, name, hasAvatar: true, data: { name, description: '守塔人' } } },
  })
  const response = await target.page.request.get(new URL(path + '/avatar', target.page.url()).href)
    .catch(() => { throw new Error('读取导入的角色头像失败') })
  expect(response.status()).toBe(200)
  expect((await response.body()).equals(avatar)).toBe(true)
  return { cardId, imported }
}

it('C-02、C-31 跨库迁移中文剧本与头像时为同名角色另建卡片，保留本地编辑', async () => {
  const source = await openTavern()
  // 编号让两边的同名原卡得到相同的稳定标识，从而实际触发旧版按内容覆盖的问题。
  const name = '林舟（第七灯塔 07）'
  const title = '潮汐来信'
  const avatar = avatarPng(24, 32)
  const { card, file } = await exportScenario(source, name, title, avatar)
  const target = await openTavern()
  const local = await createCard(target.page, name)
  expect(local.cardId).toBe(card.cardId)
  const path = '/api/tavern/cards/' + local.cardId
  const description = '本地修订：只在退潮后出航。'
  await writeFixture(target.page, path, { description }, 'PATCH')
  const edited = await target.hostFetch(path)
  expect(edited).toMatchObject({ status: 200, body: { card: { name, hasAvatar: false, data: { description } } } })
  const { cardId } = await restoreScenario(target, file, title, name, avatar)
  expect(cardId).not.toBe(local.cardId)
  expect(await target.hostFetch(path)).toEqual(edited)
  const library = await target.hostFetch('/api/tavern/cards')
  expect(library).toMatchObject({ status: 200, body: { cards: [{ name }, { name }] } })
  expectConsole(source.console)
  expectConsole(target.console)
})

async function scenarioAssets(target: TavernJourney) {
  const paths = ['cards', 'scripts', 'scenarios', 'presets', 'worldbooks', 'regex', 'writing-skills']
  return Promise.all(paths.map(async (path) => {
    const { status, body } = await target.hostFetch('/api/tavern/' + path)
    expect(status, path).toBe(200)
    return { path, body }
  }))
}

async function expectInvalidBundleRejected(target: TavernJourney, file: TavernFile) {
  const panel = await openWorkbench(target.page)
  const before = await scenarioAssets(target)
  // 保留合法的大头像和剧本正文，只破坏靠后校验的写作技巧，检查前面的资产是否被部分写入。
  const bundle = JSON.parse(file.buffer.toString('utf8')) as Record<string, unknown>
  const invalid = { ...file, buffer: Buffer.from(JSON.stringify({ ...bundle, writingSkills: [null] })) }
  const response = await upload(panel.getByRole('button', { name: '导入剧本包' }), invalid, '/api/tavern/scenarios/import')
  expect(response.status()).toBe(400)
  const rejected = await response.json() as { code: string; error: string }
  expect(rejected.code).toBe('BAD_REQUEST')
  expect(rejected.error).toContain('writingSkills[0]')
  await panel.getByRole('alert').filter({ hasText: '剧本包操作失败：' }).waitFor()
  expect(await scenarioAssets(target)).toEqual(before)
}

// 预设、主题有宿主默认值，写作技巧列表还会合并内置项。逐类核对本次写入的内容，不依赖列表顺序或旧标识。
const backupAssets = [
  { path: 'presets', key: 'presets', list: 'presets', data: { name: '潮汐叙事', wiScanDepth: 4, isDefault: false } },
  { path: 'worldbooks', key: 'worldBooks', list: 'books', data: { name: '灯塔志', description: '灯火每隔三息闪烁一次。' } },
  { path: 'regex', key: 'regexRules', list: 'rules', data: { scriptName: '旧地名', findRegex: '旧码头', replaceString: '北港' } },
  { path: 'themes', key: 'themes', list: 'themes', data: { name: '海面晨光', mode: 'light' } },
  { path: 'quick-replies', key: 'quickReplies', list: 'quickReplies', data: { label: '问潮', message: '何时涨潮？' } },
  {
    path: 'writing-skills', key: 'writingSkills', list: 'skills',
    data: { name: '雾中听声', sceneType: 'atmosphere', instructions: '以海浪声描写距离。' },
  },
] as const

async function transferBackup(source: TavernJourney, target: TavernJourney) {
  for (const asset of backupAssets) {
    await writeFixture(source.page, '/api/tavern/' + asset.path, asset.data)
  }
  const path = '/api/tavern/profile'
  const profile = { confirmedText: '我在渔港修船。', draftText: '我打算沿海岸北上。', version: 1 }
  await writeFixture(source.page, path, { draftText: profile.confirmedText, confirm: true })
  await writeFixture(source.page, path, { draftText: profile.draftText })
  expect(await source.hostFetch(path)).toMatchObject({ status: 200, body: { profile } })
  const panel = await openWorkbench(source.page)
  const backup = await download(panel.getByRole('button', { name: '导出全库备份 (.json)', exact: true }))
  expect(backup.name).toBe('tavern-library-backup.json')
  const exported = JSON.parse(backup.buffer.toString('utf8')) as Record<(typeof backupAssets)[number]['key'], unknown[]>
  expect(exported).toMatchObject({ userProfile: profile })
  for (const { key, data } of backupAssets) {
    expect(exported[key], key).toContainEqual(expect.objectContaining(data))
  }

  expect(await target.hostFetch(path)).toMatchObject({
    status: 200, body: { profile: { confirmedText: '', draftText: '', version: 0 } },
  })
  const destination = await openWorkbench(target.page)
  const restored = await upload(destination.getByRole('button', { name: '导入全库备份' }), backup, '/api/tavern/library/import')
  expect(restored.status()).toBe(200)
  const result: unknown = await restored.json()
  expect(result).toMatchObject({ profileUpdated: true })
  await destination.getByRole('status').filter({ hasText: '已导入备份' }).waitFor()
  expect(await target.hostFetch(path)).toMatchObject({ status: 200, body: { profile } })
  for (const { path: resource, key, list, data } of backupAssets) {
    expect(result).toHaveProperty(key, exported[key].length)
    const { status, body } = await target.hostFetch('/api/tavern/' + resource)
    expect(status, key).toBe(200)
    expect(body, key).toHaveProperty(list, expect.arrayContaining([expect.objectContaining(data)]))
  }
}

it('C-30、C-32 超过 15 MiB 的剧本包拒绝时无残留，正常导入后全库恢复分别保留草稿和确认稿', async () => {
  const source = await openTavern()
  const title = '雾港归航'
  const name = '凌海棠'
  const avatar = avatarPng(2048, 1472)
  expect(avatar.byteLength).toBeGreaterThanOrEqual(11.5 * mib)
  expect(avatar.byteLength).toBeLessThan(12 * mib)
  const { file } = await exportScenario(source, name, title, avatar)
  expect(file.buffer.byteLength).toBeGreaterThan(15 * mib)
  const target = await openTavern()
  await expectInvalidBundleRejected(target, file)
  const { imported } = await restoreScenario(target, file, title, name, avatar)
  expect((await imported.request().sizes()).requestBodySize).toBeGreaterThan(15 * mib)
  await transferBackup(source, target)
  expectConsole(source.console)
  expectConsole(target.console, [{ pathname: '/api/tavern/scenarios/import', status: 400 }])
})
