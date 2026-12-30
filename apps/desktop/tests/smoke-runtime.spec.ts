/** 桌面 Office 技能和酒馆临时宿主的行为检查。 */

import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { assertOfficeSkillsLoadable, smokeTavernRuntime } from '../scripts/smoke-runtime.ts'

const loadedSkills = [
  { name: 'office', bytes: 772 },
  { name: 'office-docx', bytes: 4543 },
  { name: 'office-pptx', bytes: 5167 },
  { name: 'office-xlsx', bytes: 5611 },
]

describe('assertOfficeSkillsLoadable', () => {
  it('accepts all four Office skills with nonempty bodies and no path', () => {
    expect(() => { assertOfficeSkillsLoadable(loadedSkills) }).not.toThrow()
  })

  it('rejects an unlisted or empty Office skill and reports every result', () => {
    const results = loadedSkills.map(skill => skill.name === 'office-docx' ? { ...skill, bytes: 0 } : skill)
    expect(() => { assertOfficeSkillsLoadable(results) }).toThrow(
      `desktop runtime: packaged Office skills are not loadable: ${JSON.stringify(results)}`,
    )
  })

  it('rejects results missing a bundled Office skill', () => {
    const results = loadedSkills.filter(skill => skill.name !== 'office-xlsx')
    expect(() => { assertOfficeSkillsLoadable(results) }).toThrow(
      `desktop runtime: packaged Office skills are not loadable: ${JSON.stringify(results)}`,
    )
  })

  it('ignores empty results for skills outside the bundled Office set', () => {
    expect(() => { assertOfficeSkillsLoadable([...loadedSkills, { name: 'other', bytes: 0 }]) }).not.toThrow()
  })
})

const health = '/api/tavern/health'
const probePath = '/desktop-smoke-tavern'
const client = '@deepseek-ai/dsh-tavern-client-ui'
const scriptPath = '/plugins/??' + client + '/client.js&rev=rev-fixture'
const script = [client + '/tavern-tokens.css', '--dsh-ui-surface-lowest', 'tavern-studio', 'tavern-mvu'].join(';')
const probe = {
  domainReady: true, assetsReady: true, backgroundReady: true, isolatedStore: true, clientRegistered: true,
  url: scriptPath.slice(1), rev: 'rev-fixture',
}
const preset = {
  id: 'default-tavern-preset', isDefault: true, sampling: { maxTokens: 16384 },
  promptOrder: ['main', 'worldInfoBefore', 'charDescription'],
}
const theme = { id: 'midnight-tavern', active: true, mode: 'dark' }
const themes = ['midnight-tavern', 'parchment-codex', 'ink-scroll', 'cyber-neon', 'soft-slate'].map(id => ({ id: 'preset-' + id }))
const skills = ['dialogue', 'combat', 'mystery', 'romance', 'atmosphere', 'crisis'].map(id => ({ id: 'builtin-' + id }))

async function runtime() {
  const home = mkdtempSync(join(tmpdir(), 'tavern-host-'))
  onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
  const directory = join(home, 'tavern-assets')
  for (const [kind, asset] of [['presets', preset], ['themes', theme]] as const) {
    mkdirSync(join(directory, kind), { recursive: true })
    writeFileSync(join(directory, kind, asset.id + '.json'), JSON.stringify(asset))
  }
  const routes = new Map<string, Response>([
    ['anonymous', new Response(null, { status: 401 })],
    [probePath, Response.json(probe)],
    [health, Response.json({ ok: true, mode: 'pure-tavern-native' })],
    ['/api/tavern/presets', Response.json({ presets: [{ id: 'other' }, preset] })],
    ['/api/tavern/themes', Response.json({ themes: [theme] })],
    ['/api/tavern/themes/presets', Response.json({ presets: themes })],
    ['/api/tavern/writing-skills', Response.json({ skills })],
    [scriptPath, new Response(script, { headers: { 'content-type': 'text/javascript; charset=utf-8' } })],
  ])
  const visited: string[] = []
  const server = createServer((req, res) => {
    const key = req.url === health && !req.headers.cookie ? 'anonymous' : req.url ?? ''
    visited.push(key)
    const local = key === 'anonymous' || req.headers.cookie === 'mock-placeholder'
    const route = routes.get(key)
    if (!local || !route || req.method !== 'GET') {
      res.writeHead(403).end()
      return
    }
    res.writeHead(route.status, { 'Content-Type': route.headers.get('content-type') ?? 'text/plain' })
    void route.text().then(body => res.end(body), () => res.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => new Promise<void>((resolve) => {
    server.close(() => { resolve() })
    server.closeAllConnections()
  }))
  const address = server.address()
  if (!address || typeof address === 'string' || address.port === 3080) throw new Error('未分配临时测试端口')
  const origin = `http://127.0.0.1:${address.port}`
  const check = () => smokeTavernRuntime(origin + '/login?mock-placeholder', 'mock-placeholder', home)
  return { check, directory, routes, visited }
}

describe('桌面酒馆临时宿主', () => {
  it('匿名健康检查返回 401，再以同一会话检查服务、默认资产和模块图给出的脚本', async () => {
    const { check, routes, visited } = await runtime()
    await check()
    expect(visited).toEqual([...routes.keys()])
  })

  it.each(['domainReady', 'assetsReady', 'backgroundReady', 'isolatedStore', 'clientRegistered'])(
    '拒绝未就绪的服务字段 %s', async (field) => {
      const { check, routes } = await runtime()
      routes.set(probePath, Response.json({ ...probe, [field]: false }))
      await expect(check()).rejects.toThrow(field)
    },
  )

  it.each([
    ['anonymous', 200], ['anonymous', 403], [probePath, 403], [health, 401], [health, 403], [scriptPath, 302],
  ] as const)('拒绝 %s 意外返回的 HTTP %i，错误中不含请求或响应内容', async (path, status) => {
    const { check, routes } = await runtime()
    routes.set(path, new Response('mock-placeholder', { status, headers: { location: '/mock-placeholder' } }))
    const result = check()
    await expect(result).rejects.toThrow(`实际 ${status}`)
    await expect(result).rejects.not.toThrow('mock-placeholder')
  })

  it.each([
    [health, { ok: false, mode: 'pure-tavern-native' }, 'ok'],
    [health, { ok: true, mode: 'web' }, 'mode'],
    ['/api/tavern/presets', { presets: [{ ...preset, isDefault: false }] }, '默认预设'],
    ['/api/tavern/presets', { presets: [{ ...preset, sampling: { maxTokens: 4096 } }] }, '默认预设'],
    ['/api/tavern/presets', { presets: [{ ...preset, promptOrder: ['main'] }] }, '默认预设'],
    ['/api/tavern/themes', { themes: [{ ...theme, active: false }] }, '默认主题'],
    ['/api/tavern/themes', { themes: [{ ...theme, mode: 'light' }] }, '默认主题'],
    ['/api/tavern/themes/presets', { presets: themes.slice(1) }, 'preset-midnight-tavern'],
    ['/api/tavern/writing-skills', { skills: skills.slice(0, -1) }, 'builtin-crisis'],
  ] as const)('校验 %s 的业务数据：%s', async (path, body, message) => {
    const { check, routes } = await runtime()
    routes.set(path, Response.json(body))
    await expect(check()).rejects.toThrow(message)
  })

  it.each([health, scriptPath])('拒绝 %s 返回 HTTP 200 的前端回退页', async (path) => {
    const { check, routes } = await runtime()
    routes.set(path, new Response('<html/>', { headers: { 'content-type': 'text/html' } }))
    await expect(check()).rejects.toThrow(/未返回/u)
  })

  it('JSON 解析失败不回显原文', async () => {
    const { check, routes } = await runtime()
    routes.set(health, new Response('mock-placeholder', { headers: { 'content-type': 'application/json' } }))
    await expect(check()).rejects.toThrow(/^酒馆 JSON 解析失败：\/api\/tavern\/health$/u)
  })

  it.each(['presets/default-tavern-preset.json', 'themes/midnight-tavern.json'])('检查落盘内容 %s', async (path) => {
    const { check, directory } = await runtime()
    writeFileSync(join(directory, path), '{}')
    await expect(check()).rejects.toThrow('未正确落盘：' + path)
  })

  it.each(['https://example.invalid', 'http://127.0.0.1', 'http://127.0.0.1:3080'])(
    '登录前拒绝非临时回环地址 %s', async (url) => {
      const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('禁止网络访问'))
      onTestFinished(() => { fetch.mockRestore() })
      await expect(smokeTavernRuntime(url, 'mock-placeholder', '')).rejects.toThrow('本机回环端口')
      expect(fetch).not.toHaveBeenCalled()
    },
  )

  it.each(['https://example.invalid' + scriptPath, scriptPath.split('&')[0], scriptPath + '-stale'])(
    '阻止越界或版本错误的模块请求 %s', async (url) => {
      const { check, routes } = await runtime()
      routes.set(probePath, Response.json({ ...probe, url }))
      await expect(check()).rejects.toThrow('模块地址或版本不符')
    },
  )

  it.each(['tavern-tokens.css', 'tavern-studio', 'tavern-mvu'])('拒绝缺少 %s 的客户端脚本', async (marker) => {
    const { check, routes } = await runtime()
    routes.set(scriptPath, new Response(script.replace(marker, ''), { headers: { 'content-type': 'application/javascript' } }))
    await expect(check()).rejects.toThrow(marker)
  })
})
