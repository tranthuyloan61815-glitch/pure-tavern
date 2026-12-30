/** Boot the materialized target runtime without access to a user's Harness profile. */

import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { readPrimaryRuntime, workspaceDependencyPaths } from '../../../packages/skill/tool-workspace-dependencies/src/index.ts'
import { DesktopHostProcess } from '../src/host-process.ts'
import { createPluginProfile } from '../src/project-manager.ts'
import type { DesktopRuntimeDescriptor } from '../src/runtime-tree.ts'

const OFFICE_SKILLS = ['office', 'office-docx', 'office-pptx', 'office-xlsx']

const TAVERN_CLIENT = '@deepseek-ai/dsh-tavern-client-ui'
const TAVERN_THEMES = [
  'preset-midnight-tavern', 'preset-parchment-codex', 'preset-ink-scroll', 'preset-cyber-neon', 'preset-soft-slate',
]
const TAVERN_SKILLS = [
  'builtin-dialogue', 'builtin-combat', 'builtin-mystery', 'builtin-romance', 'builtin-atmosphere', 'builtin-crisis',
]
const tavernProbe = z.object({
  domainReady: z.literal(true),
  assetsReady: z.literal(true),
  backgroundReady: z.literal(true),
  isolatedStore: z.literal(true),
  clientRegistered: z.literal(true),
  url: z.string().min(1),
  rev: z.string().min(1),
})
const defaultPreset = z.object({
  id: z.literal('default-tavern-preset'),
  isDefault: z.literal(true),
  sampling: z.object({ maxTokens: z.literal(16384) }),
  promptOrder: z.array(z.string()).refine(order => ['main', 'charDescription', 'worldInfoBefore'].every(key => order.includes(key))),
})
const defaultTheme = z.object({ id: z.literal('midnight-tavern'), active: z.literal(true), mode: z.literal('dark') })

function smokeOrigin(readyUrl: string): string {
  const url = URL.parse(readyUrl)
  if (!url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password
    || !url.port || url.port === '0' || url.port === '3080') {
    throw new Error('桌面冒烟检查只允许临时 Host 的本机回环端口')
  }
  return url.origin
}

function checkStoredAsset(home: string, path: string, schema: z.ZodType): void {
  try {
    const asset: unknown = JSON.parse(readFileSync(join(home, 'tavern-assets', path), 'utf8'))
    if (schema.safeParse(asset).success) return
  } catch {
    // 只报告固定的资产名，避免解析异常带出文件内容。
  }
  throw new Error('酒馆默认资产未正确落盘：' + path)
}

function checkIds(list: unknown, required: string[], label: string): void {
  const rows = z.array(z.object({ id: z.string() })).safeParse(list)
  for (const id of required) {
    if (!rows.success || !rows.data.some(row => row.id === id)) throw new Error('酒馆' + label + '缺少 ' + id)
  }
}

/**
 * 验证临时宿主的酒馆鉴权、服务注册、默认资产和实际下发的浏览器脚本。
 * @param readyUrl 临时宿主返回的登录地址，仅使用来源。
 * @param cookie 当前临时宿主的登录凭据。
 * @param home 本次冒烟检查独占的用户目录。
 */
export async function smokeTavernRuntime(readyUrl: string, cookie: string, home: string): Promise<void> {
  const origin = smokeOrigin(readyUrl)
  const health = '/api/tavern/health'
  async function request(url: URL, label: string, expected = 200): Promise<Response> {
    let response: Response
    try {
      response = await fetch(url, {
        redirect: 'manual', signal: AbortSignal.timeout(15_000),
        ...(expected === 401 ? {} : { headers: { cookie } }),
      })
    } catch {
      throw new Error('酒馆请求失败：' + label)
    }
    if (response.status !== expected) throw new Error('酒馆 ' + label + ' 预期 HTTP ' + expected + '，实际 ' + response.status)
    return response
  }

  async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const response = await request(new URL(path, origin), path)
    if (!/^application\/json(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '')) {
      throw new Error('酒馆接口未返回 JSON：' + path)
    }
    const body: unknown = await response.json().catch(() => { throw new Error('酒馆 JSON 解析失败：' + path) })
    const result = schema.safeParse(body)
    if (!result.success) throw new Error('酒馆响应不符：' + path + ' ' + String(result.error.issues[0]?.path[0] ?? ''))
    return result.data
  }

  const anonymous = await request(new URL(health, origin), '匿名健康检查', 401)
  await anonymous.body?.cancel()
  const probe = await readJson('/desktop-smoke-tavern', tavernProbe)
  await readJson(health, z.object({ ok: z.literal(true), mode: z.literal('pure-tavern-native') }))
  const list = z.object({ presets: z.array(z.unknown()) })
  const { presets } = await readJson('/api/tavern/presets', list)
  if (!presets.some(item => defaultPreset.safeParse(item).success)) throw new Error('酒馆默认预设不符')
  const { themes } = await readJson('/api/tavern/themes', z.object({ themes: z.array(z.unknown()) }))
  if (!themes.some(item => defaultTheme.safeParse(item).success)) throw new Error('酒馆默认主题不符')
  const curated = await readJson('/api/tavern/themes/presets', list)
  checkIds(curated.presets, TAVERN_THEMES, '精选主题')
  const writing = await readJson('/api/tavern/writing-skills', z.object({ skills: z.array(z.unknown()) }))
  checkIds(writing.skills, TAVERN_SKILLS, '写作技能')
  checkStoredAsset(home, 'presets/default-tavern-preset.json', defaultPreset)
  checkStoredAsset(home, 'themes/midnight-tavern.json', defaultTheme)

  const client = URL.parse(probe.url, origin)
  if (!client || client.origin !== origin || client.username || client.password || client.pathname !== '/plugins/'
    || !client.search.startsWith('??' + TAVERN_CLIENT + '/client.js&') || client.searchParams.get('rev') !== probe.rev) {
    throw new Error('酒馆客户端模块地址或版本不符')
  }
  const response = await request(client, '客户端模块')
  if (!/^(?:text|application)\/javascript(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '')) {
    throw new Error('酒馆客户端模块未返回 JavaScript')
  }
  const script = await response.text().catch(() => { throw new Error('酒馆客户端脚本读取失败') })
  for (const marker of [TAVERN_CLIENT + '/tavern-tokens.css', '--dsh-ui-surface-lowest', 'tavern-studio', 'tavern-mvu']) {
    if (!script.includes(marker)) throw new Error('酒馆客户端缺少标记：' + marker)
  }
}

/**
 * Require each bundled Office skill to be listed and loaded with a nonempty body.
 * @param results - Host probe results; `bytes` is the loaded body length, 0 when unlisted or not loaded.
 * @throws Error listing every result when a bundled Office skill is missing or empty.
 */
export function assertOfficeSkillsLoadable(results: ReadonlyArray<{ readonly name: string; readonly bytes: number }>): void {
  if (!OFFICE_SKILLS.every(name => results.some(skill => skill.name === name && skill.bytes > 0))) {
    throw new Error(`desktop runtime: packaged Office skills are not loadable: ${JSON.stringify(results)}`)
  }
}

/**
 * Check CLI package operations, Host startup, its frontend, external plugins, packaged Office skill loading,
 * and real Office rendering, conversion, and recalculation.
 * @param root - Materialized dsh resources.
 * @param node - Prepared target Electron executable.
 * @param runtime - Verified resource descriptor.
 * @param environment - Credential-scrubbed build environment and private native cache.
 * @param resourcesRuntime - Bundled interpreters outside the application archive.
 * @returns Resolves after checks and teardown; rejects on a check or teardown failure.
 */
export async function smokeDesktopRuntime(
  root: string, node: string, runtime: DesktopRuntimeDescriptor, environment: NodeJS.ProcessEnv, resourcesRuntime: string,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-smoke-'))
  const profile = join(home, 'profiles', 'desktop')
  const hostEnvironment = {
    ...Object.fromEntries(Object.entries(environment).filter(([name]) => !/^(?:npm|pnpm|corepack)_/iu.test(name))),
    DSH_HOME: home, HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_STATE_HOME: home,
    APPDATA: home, LOCALAPPDATA: home,
    npm_config_userconfig: join(home, 'npmrc'), npm_config_globalconfig: join(home, 'npmrc'),
    npm_config_store_dir: join(home, 'store'), npm_config_enable_global_virtual_store: 'false',
  }
  const host = new DesktopHostProcess(node, root, profile, undefined, hostEnvironment,
    undefined, join(resourcesRuntime, 'primary-runtime'),
    { pnpm: join(resourcesRuntime, 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'), nodeBin: join(resourcesRuntime, 'bin') })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    writeFileSync(join(home, 'npmrc'), '')
    createPluginProfile(profile)
    const pluginName = 'desktop-runtime-smoke-plugin'
    const plugin = join(home, pluginName)
    mkdirSync(plugin, { recursive: true })
    const installedName = 'desktop-installed-smoke-plugin'
    const installedPlugin = join(home, installedName)
    mkdirSync(installedPlugin)
    writeFileSync(join(installedPlugin, 'package.json'), JSON.stringify({
      name: installedName, version: '1.0.0', type: 'module', exports: './index.js', dsh: { bundle: { patch: './bundle.yml' } },
    }))
    writeFileSync(join(installedPlugin, 'index.js'), `
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke-installed',
    handler(_request, response) { response.end('installed plugin ready') } }))
}
`)
    writeFileSync(join(installedPlugin, 'bundle.yml'),
      `- insert:\n    - id: ${installedName}\n      name: ${installedName}\n      inject: [webServer]\n`)
    appendFileSync(join(profile, 'pnpm-workspace.yaml'), 'offline: true\nupdateNotifier: false\n')
    const cli = join(root, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
    const runCli = (args: string[]) => promisify(execFile)(node,
      ['--expose-internals', cli, 'plugin', '--profile', 'desktop', ...args],
      { cwd: home, env: { ...hostEnvironment, ELECTRON_RUN_AS_NODE: '1' }, timeout: 120_000, windowsHide: true })
    await runCli(['add', `file:${installedPlugin}`, '--offline', '--ignore-scripts'])
    const installedEntry = join(profile, 'node_modules', installedName, 'index.js')
    if (readFileSync(installedEntry, 'utf8') !== readFileSync(join(installedPlugin, 'index.js'), 'utf8')) {
      throw new Error('desktop runtime: CLI did not install the local plugin')
    }
    await runCli(['remove', installedName])
    if (existsSync(installedEntry)) throw new Error('desktop runtime: CLI did not remove the local plugin')
    console.log('desktop runtime: CLI offline plugin installation and removal passed')
    const primary = join(resourcesRuntime, 'primary-runtime')
    const dependencies = workspaceDependencyPaths(primary, await readPrimaryRuntime(primary))
    await promisify(execFile)(dependencies.python, ['-I', '-B',
      fileURLToPath(new URL('../tests/fixtures/office-conversion-inputs.py', import.meta.url)), home],
    { env: environment, timeout: 120_000, windowsHide: true })
    const inputs = ['docx', 'xlsx', 'pptx'].map(extension => ({ extension,
      bytes: readFileSync(join(home, `input.${extension}`)).toString('base64') }))
    const cordis = runtime.sharedPackages.find(entry => entry.name === '@deepseek-ai/cordis')
    if (cordis === undefined) throw new Error('desktop runtime: missing shared Cordis package')
    writeFileSync(join(plugin, 'package.json'), JSON.stringify({
      name: pluginName, version: '1.0.0', type: 'module', exports: './index.js',
      peerDependencies: { '@deepseek-ai/cordis': cordis.version }, dsh: { bundle: { patch: './bundle.yml' } },
    }))
    writeFileSync(join(plugin, 'index.js'), `
import { Context } from '@deepseek-ai/cordis'
import { inspect } from 'node:util'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
export function apply(ctx) {
  if (!(ctx instanceof Context)) throw new Error('desktop runtime: external plugin loaded another Cordis instance')
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke',
    handler(_request, response) { response.end('plugin route ready') } }))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke-tavern',
    handler(request, response) {
      const admission = ctx.connection.admit(request)
      if ('rejection' in admission || admission.peer.principal.kind !== 'owner') {
        response.statusCode = 'rejection' in admission ? admission.rejection : 403
        return response.end()
      }
      if (request.method !== 'GET') {
        response.statusCode = 405
        return response.end()
      }
      const store = ctx.tavernAssets.store
      const entry = ctx.clientModules.graph().entries.find(row => row.id === ${JSON.stringify(TAVERN_CLIENT)})
      response.setHeader('Content-Type', 'application/json; charset=utf-8')
      response.end(JSON.stringify({
        domainReady: Boolean(ctx.tavern),
        assetsReady: typeof store?.listPresets === 'function' && typeof store?.listThemes === 'function',
        backgroundReady: typeof ctx.tavern.backgroundRunner?.waitForSettlement === 'function',
        isolatedStore: typeof store?.rootDir === 'string' && resolve(store.rootDir) === join(${JSON.stringify(home)}, 'tavern-assets'),
        clientRegistered: Boolean(entry),
        url: entry?.url,
        rev: entry?.rev,
      }))
    } }))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke-install',
    async handler(_request, response) {
      try {
        response.end(JSON.stringify(await ctx.pluginManager.installBundle(${JSON.stringify(installedPlugin)})))
      } catch (error) {
        response.statusCode = 500
        response.end(inspect(error, { depth: 5 }))
      }
    } }))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke-skills',
    async handler(_request, response) {
      try {
        const names = ${JSON.stringify(OFFICE_SKILLS)}
        const listed = new Set((await ctx.skills.list()).map(skill => skill.name))
        const loaded = await Promise.all(names.map(async name => {
          const skill = listed.has(name) ? await ctx.skills.get(name) : undefined
          return { name, bytes: skill?.content.length ?? 0 }
        }))
        response.end(JSON.stringify(loaded))
      } catch (error) {
        response.statusCode = 500
        response.end(inspect(error, { depth: 5 }))
      }
    } }))
  for (const input of ${JSON.stringify(inputs)}) {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke-office/' + input.extension,
      async handler(_request, response) {
        try {
          const bytes = Buffer.from(input.bytes, 'base64')
          const result = await ctx.officeKit.convert({ extension: input.extension, priority: 'foreground',
            source: { key: 'desktop-smoke-' + input.extension, version: 'fixture', bytes: bytes.length,
              async read() { return { bytes, version: 'fixture' } } } })
          response.end(Buffer.from(result.pdf))
        } catch (error) {
          response.statusCode = 500
          response.end(inspect(error, { depth: 5 }))
        }
      } }))
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke-office-operations/' + input.extension,
      async handler(_request, response) {
        try {
          const bytes = Buffer.from(input.bytes, 'base64')
          const source = (operation) => ({
            key: 'desktop-smoke-' + operation + '-' + input.extension, version: 'fixture', bytes: bytes.length,
            async read() { return { bytes, version: 'fixture' } } })
          const rendered = await ctx.officeKit.renderImages({ extension: input.extension, source: source('images'),
            maxImages: 4, maxPixels: 16777216, maxDimension: 8192, maxBytes: 64 * 1024 * 1024 })
          const format = { docx: 'odt', xlsx: 'ods', pptx: 'odp' }[input.extension]
          const converted = await ctx.officeKit.convertTo({ extension: input.extension, format,
            source: source('convert'), output: { owner: 'desktop-smoke', name: 'converted.' + format } })
          const recalculated = input.extension === 'xlsx'
            ? await ctx.officeKit.recalculate({ extension: 'xlsx', format: 'xlsx', source: source('recalculate'),
              output: { owner: 'desktop-smoke', name: 'recalculated.xlsx' } })
            : undefined
          response.end(JSON.stringify({
            images: rendered.images.map(image => Buffer.from(image.png.subarray(0, 8)).toString('hex')),
            converted: (await readFile(converted.path)).subarray(0, 4).toString('hex'),
            recalculated: recalculated === undefined ? null : (await readFile(recalculated.path)).subarray(0, 4).toString('hex'),
          }))
        } catch (error) {
          response.statusCode = 500
          response.end(inspect(error, { depth: 5 }))
        }
      } }))
  }
}
`)
    writeFileSync(join(plugin, 'bundle.yml'), `- insert:
    - id: desktop-runtime-smoke-plugin
      name: desktop-runtime-smoke-plugin
      inject: [webServer, officeKit, pluginManager, skills, tavern, tavernAssets, clientModules, connection]
`)
    cpSync(plugin, join(profile, 'node_modules', pluginName), { recursive: true })
    const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      dsh: { profile: { bundles: string[] } }
    }
    manifest.dependencies = { ...manifest.dependencies, [pluginName]: `file:${plugin}` }
    manifest.dsh.profile.bundles.push(pluginName)
    writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest))
    writeFileSync(join(profile, 'cordis.patch.yml'), '- id: webserver\n  config:\n    host: 127.0.0.1\n    port: 0\n')
    const ready = await Promise.race([host.start(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new Error('desktop runtime: Host readiness exceeded 120 seconds')) }, 120_000)
    })])
    clearTimeout(timer)
    smokeOrigin(ready.url)
    const login = await fetch(ready.url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) })
      .catch(() => { throw new Error('桌面临时宿主登录请求失败') })
    const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
    if (!cookie) throw new Error('桌面临时宿主未建立登录会话')
    await smokeTavernRuntime(ready.url, cookie, home)
    console.log('桌面运行时：酒馆服务、鉴权、默认资产、持久化及客户端脚本检查通过')
    const response = await fetch(new URL('/', ready.url), { headers: { cookie } })
    if (response.status !== 200 || !(await response.text()).includes('<html')) {
      throw new Error('desktop runtime: packaged frontend smoke failed')
    }
    const pluginResponse = await fetch(new URL('/desktop-smoke', ready.url), { headers: { cookie } })
    if (await pluginResponse.text() !== 'plugin route ready') throw new Error('desktop runtime: plugin HTTP route failed')
    const installation = await fetch(new URL('/desktop-smoke-install', ready.url), {
      headers: { cookie }, signal: AbortSignal.timeout(120_000),
    })
    await installation.body?.cancel()
    const installed = await fetch(new URL('/desktop-smoke-installed', ready.url), { headers: { cookie } })
    if (!installation.ok || !installed.ok || await installed.text() !== 'installed plugin ready') {
      throw new Error(`桌面运行时：内置 pnpm 安装插件失败（HTTP ${installation.status}，验证 ${installed.status}）`)
    }
    const skills = await fetch(new URL('/desktop-smoke-skills', ready.url), { headers: { cookie }, signal: AbortSignal.timeout(120_000) })
    if (!skills.ok) throw new Error(`桌面运行时：Office 技能加载失败（HTTP ${skills.status}）`)
    const loadedSkills = await skills.json() as { name: string; bytes: number }[]
    assertOfficeSkillsLoadable(loadedSkills)
    console.log('desktop runtime: packaged Office skills listed and loaded')
    for (const { extension } of inputs) {
      const converted = await fetch(new URL(`/desktop-smoke-office/${extension}`, ready.url), {
        headers: { cookie }, signal: AbortSignal.timeout(120_000),
      })
      if (!converted.ok) throw new Error(`桌面运行时：${extension} 转换失败（HTTP ${converted.status}）`)
      const pdf = Buffer.from(await converted.arrayBuffer())
      if (!/^%PDF-\d\.\d/u.test(pdf.subarray(0, 8).toString())
        || !pdf.subarray(-1024).toString().trimEnd().endsWith('%%EOF')) {
        throw new Error(`desktop runtime: invalid ${extension} PDF output`)
      }
    }
    for (const { extension } of inputs) {
      const operations = await fetch(new URL(`/desktop-smoke-office-operations/${extension}`, ready.url), {
        headers: { cookie }, signal: AbortSignal.timeout(240_000),
      })
      if (!operations.ok) throw new Error(`桌面运行时：${extension} Office 操作失败（HTTP ${operations.status}）`)
      const result = await operations.json() as { images: string[]; converted: string; recalculated: string | null }
      // PNG images, then ZIP containers for OpenDocument and XLSX outputs.
      if (result.images.length === 0 || result.images.some(signature => signature !== '89504e470d0a1a0a')
        || result.converted !== '504b0304' || (extension === 'xlsx' ? result.recalculated !== '504b0304' : result.recalculated !== null)) {
        throw new Error(`desktop runtime: invalid ${extension} Office operation output: ${JSON.stringify(result)}`)
      }
    }
    console.log('desktop runtime: DOCX, XLSX, PPTX to PDF, image rendering, conversion, and recalculation passed')
  } finally {
    clearTimeout(timer)
    try { await host.stop() } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  }
}
