/** 基于已构建 Web 应用的酒馆旅程；每次调用独占临时主目录和 Chromium 上下文。 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { chromium, request, type Page, type Route, type WebSocket as PwWebSocket } from 'playwright'
import { expect, onTestFinished } from 'vitest'
import { exportCardToJsonString, exportCardToPng } from '@deepseek-ai/dsh-tavern-asset-library/card-exporter'
import type { TavernCardRecord } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { WELCOME_NOTICE_COPY, acknowledgeReloadConnectionLoss, watchConsole as watchWebConsole } from './scaffold.ts'
import { REPO_ROOT, WEB_FIXTURE_TIME, ZH_BROWSER_LOCALE, requireDist } from './support.ts'

const cli = join(REPO_ROOT, 'apps/cli/lib/bin.js')
const picker = fileURLToPath(new URL('./pin-browse-picker.overlay.yml', import.meta.url))

/** 可直接传给 Playwright 文件选择器的内存文件。 */
export interface TavernFile {
  name: string
  mimeType: string
  buffer: Buffer
}

/**
 * 生成同一角色的 V2 JSON 或带头像的 PNG；服务端在导入时分配实际 ID。
 * @param format - 上传格式。
 * @param name - 合成角色名。
 * @param greeting - 首条开场白。
 * @returns 文件名、媒体类型和确定性内容。
 */
export function buildCardFile(format: 'png' | 'json', name = '林舟', greeting = '今晚的灯塔亮了。'): TavernFile {
  const card: TavernCardRecord = {
    cardId: 'fixture', cardRevisionId: 'fixture', name, creator: '模拟作者', tags: ['灯塔'],
    greetings: [greeting], worldInfoEntries: [], embeddedRegex: [], hasAvatar: format === 'png',
    createdAt: WEB_FIXTURE_TIME, updatedAt: WEB_FIXTURE_TIME,
    data: {
      name, description: '守塔人', personality: '耐心', scenario: '海边', first_mes: greeting,
      mes_example: '', creator_notes: '', system_prompt: '', post_history_instructions: '',
      alternate_greetings: [], tags: [], creator: '模拟作者', character_version: '1.0', extensions: {},
    },
  }
  return format === 'png'
    ? { name: 'keeper.png', mimeType: 'image/png', buffer: exportCardToPng(card) }
    : { name: 'keeper.json', mimeType: 'application/json', buffer: Buffer.from(exportCardToJsonString(card, 'v2')) }
}

/**
 * 构造经典聊天记录，固定创建时间、发送时间及助手的第二条候选回复。
 * @param character - 角色名。
 * @param player - 玩家名。
 * @returns 含元数据行和一轮对话的 UTF-8 文件。
 */
export function buildClassicJsonl(character = '林舟', player = '访客'): TavernFile {
  const time = (offset: number) => new Date(WEB_FIXTURE_TIME + offset).toISOString()
  const swipes = ['稍等。', '请进，灯已经点亮了。']
  const rows = [
    { user_name: player, character_name: character, create_date: time(0), chat_metadata: {} },
    { name: player, is_user: true, is_system: false, send_date: time(1000), mes: '有人吗？' },
    { name: character, is_user: false, is_system: false, send_date: time(2000), mes: swipes[1], swipes, swipe_id: 1 },
  ]
  const text = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
  return { name: 'lighthouse.jsonl', mimeType: 'application/x-ndjson', buffer: Buffer.from(text) }
}

/** 预期的故障注入控制台错误，按脱敏后的路径和状态码精确匹配。 */
export interface ExpectedConsoleError {
  readonly pathname: string
  readonly status: number
}

function sanitizePathname(pathname: string): string {
  const cleaned = pathname.replace(/[^\w\-./:%~@+]/gu, '')
  if (cleaned.startsWith('/api/tavern/')) return cleaned
  return cleaned.split('/').map(seg => seg.length > 64 ? '<redacted>' : seg).join('/')
}

function classifyConsoleError(text: string, rawUrl: string): string {
  const pathname = URL.parse(rawUrl)?.pathname ?? ''
  const httpStatus = /\bstatus of ([45]\d\d)\b/iu.exec(text)?.[1]
    ?? (pathname.startsWith('/api/') ? /\b([45]\d\d)\b/u.exec(text)?.[1] : undefined)
  if (httpStatus !== undefined && pathname.startsWith('/')) {
    return `HTTP ${httpStatus} ${sanitizePathname(pathname)}`
  }
  if (/react|hydration|rendered more hooks|error boundary/iu.test(text)) return 'runtime:react'
  const jsError = /\b(TypeError|ReferenceError|SyntaxError|RangeError|URIError)\b/u.exec(text)?.[1]
  if (jsError !== undefined) return `runtime:${jsError.toLowerCase()}`
  if (/net::ERR_|Failed to fetch|NetworkError/iu.test(text)) return 'runtime:network'
  return 'runtime:console-error'
}

/**
 * 在首次导航之前安装监听；只返回脱敏后的错误分类，不转发控制台原文、异常、查询参数或凭证。
 * @param page - 本次旅程的页面。
 * @returns 实时的控制台错误、脚手架启动警告和未捕获异常。
 */
export function watchConsole(page: Page) {
  const web = watchWebConsole(page)
  const errors: string[] = []
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    errors.push(classifyConsoleError(message.text(), message.location().url))
  })
  return {
    errors,
    get warnings(): string[] {
      return web.warnings.map(text => /web boot: warning/iu.test(text) ? '插件未激活' : '连接异常')
    },
    get pageErrors() { return web.pageErrors.map(() => '页面未捕获异常') },
    acknowledgeReload: (start: number) => { acknowledgeReloadConnectionLoss(web, start) },
  }
}

/** 故障注入只允许其精确对应的 (pathname, status) 错误，额外错误、错配路径或页面异常一律失败。 */
export function expectConsole(
  monitor: ReturnType<typeof watchConsole>,
  expected: readonly ExpectedConsoleError[] = [],
) {
  expect(monitor.errors).toEqual(expected.map(item => `HTTP ${item.status} ${item.pathname}`))
  expect(monitor.pageErrors).toEqual([])
  expect(monitor.warnings).toEqual([])
}

/**
 * 暂停首次命中的请求，后续请求继续使用现有路由。释放后仍然访问真实服务。
 * @param page - 已导航到测试服务的页面。
 * @param pathname - 不含查询参数的绝对路径。
 * @param method - 要暂停的 HTTP 方法。
 * @returns 可等待、放行和移除的拦截器；离开作用域时自动解除阻塞。
 */
export async function routeBarrier(page: Page, pathname: string, method = 'GET') {
  const origin = new URL(page.url()).origin
  let disposed = false
  const match = (url: URL) => !disposed && url.origin === origin && url.pathname === pathname
  const entered = Promise.withResolvers<undefined>()
  const gate = Promise.withResolvers<undefined>()
  let blocked = false
  const pending = new Set<Promise<void>>()
  const forward = async (route: Route) => {
    if (!blocked && route.request().method() === method) {
      blocked = true
      entered.resolve(undefined)
      await gate.promise
    }
    await route.fallback()
  }
  const handler = async (route: Route) => {
    const task = forward(route)
    pending.add(task)
    try {
      await task
    } finally {
      pending.delete(task)
    }
  }
  await page.route(match, handler)
  return {
    async waitUntilBlocked() {
      const timeout = setTimeout(() => { entered.reject(new Error('等待目标请求超时')) }, 15_000)
      try {
        await entered.promise
      } finally {
        clearTimeout(timeout)
      }
    },
    release: () => { gate.resolve(undefined) },
    async [Symbol.asyncDispose]() {
      // 先停止接收新请求，再等已进入的请求交给下层路由，最后仅移除本拦截器。
      disposed = true
      gate.resolve(undefined)
      try {
        await Promise.all(pending)
      } finally {
        await page.unroute(match, handler)
      }
    },
  }
}

type Defer = (resource: string, dispose: () => Promise<void>) => void

function testResources(): Defer {
  const stack: { resource: string; dispose: () => Promise<void> }[] = []
  onTestFinished(async () => {
    const failures: string[] = []
    for (const { resource, dispose } of stack.reverse()) {
      try {
        await dispose()
      } catch {
        // 清理其余资源，错误只报告资源类别，避免暴露运行时状态。
        failures.push(resource)
      }
    }
    if (failures.length) throw new Error('酒馆测试资源清理失败：' + failures.join('、'))
  })
  return (resource, dispose) => { stack.push({ resource, dispose }) }
}

/** 启动隔离测试服务时的可选覆盖项。 */
export interface StartServerOptions {
  /** 可选的本地模拟 Messages API 根地址，默认指向不可达端口避免外网请求。 */
  readonly deepSeekBaseUrl?: string
}

async function killProcessTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      const safety = setTimeout(() => { resolve() }, 5_000)
      const done = () => { clearTimeout(safety); resolve() }
      killer.once('close', done)
      killer.once('error', done)
    })
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
  }
}

/** 以独立工作目录启动酒馆；回收时等待 CLI 完成持久化，再允许相同目录被下一进程使用。 */
export async function startServer(world: string, defer: Defer, options: StartServerOptions = {}): Promise<URL> {
  // 通用补丁还会安装目录选择界面，与酒馆独占的三个目录流程槽位冲突。仅保留它的浏览服务。
  const overlay = join(world, 'tavern.overlay.yml')
  await writeFile(overlay, '- id: ui-directory-picker-browse\n  disabled: true\n')
  const ready = Promise.withResolvers<URL>()
  const closed = Promise.withResolvers<number | null>()
  const readers: Interface[] = []
  // Windows 的 kill 不执行应用的退出处理器，标准输入结束时由 CLI 自身处理退出信号。
  const shutdown = "process.stdin.once('end', () => process.emit('SIGTERM')).resume()"
  const child = spawn(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(shutdown),
    cli, '--profile', 'web', '--patch', picker, '--patch', overlay, '--host', '127.0.0.1', '--port', '0', '--no-open',
  ], {
    cwd: world,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
      TEMP: world, TMP: world, TMPDIR: world,
      HOME: world, USERPROFILE: world, APPDATA: world, LOCALAPPDATA: world,
      DSH_HOME: join(world, 'home'), DSH_AGENTS_HOME: join(world, 'agents'), DSH_TELEMETRY_DISABLED: '1',
      DEEPSEEK_API_KEY: 'mock-placeholder', DEEPSEEK_BASE_URL: options.deepSeekBaseUrl ?? 'http://127.0.0.1:9',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.on('error', () => {
    ready.reject(new Error('酒馆测试服务启动失败'))
    // 未创建进程时没有可等待的退出码，也无需向子进程发信号。
    if (child.pid === undefined) closed.resolve(null)
  })
  child.once('close', (code) => {
    ready.reject(new Error(`酒馆测试服务提前退出，退出码：${code}`))
    closed.resolve(code)
  })
  let pipeFailed = false
  child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
    // 服务退出与关闭管道可能同时发生；是否正常退出仍以 close 的退出码为准。
    if (error.code === 'EPIPE') return
    pipeFailed = true
    ready.reject(new Error('酒馆测试服务的输入管道异常'))
  })
  defer('服务进程', async () => {
    if (child.pid === undefined) return
    const running = child.exitCode === null && child.signalCode === null
    const timer = setTimeout(() => { void killProcessTree(child) }, 10_000)
    try {
      if (running && child.stdin.writable) child.stdin.end()
      const code = await closed.promise
      if (!running || code !== 0 || pipeFailed) throw new Error('酒馆测试服务提前退出或未能正常关闭')
    } finally {
      clearTimeout(timer)
      if (child.exitCode === null && child.signalCode === null) {
        await killProcessTree(child)
      }
      for (const reader of readers) reader.close()
    }
  })
  // 按行解析启动通知，避免分片截断，也不把子进程输出带到测试报告。
  for (const input of [child.stdout, child.stderr]) {
    if (!input) continue
    const reader = createInterface({ input })
    readers.push(reader)
    reader.on('line', (line) => {
      const value = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S*)/u.exec(line)?.[1]
      if (!value) return
      const address = URL.parse(value)
      if (!address || Number(address.port) < 1024 || address.port === '3080') {
        ready.reject(new Error('测试服务未分配可用的临时端口'))
        return
      }
      ready.resolve(address)
    })
  }
  const timeout = setTimeout(() => { ready.reject(new Error('酒馆测试服务启动超时')) }, 45_000)
  try {
    return await ready.promise
  } finally {
    clearTimeout(timeout)
  }
}

/** 浏览器与主机共用本次启动的身份；主机读取不经过页面路由、缓存或客户端状态。 */
export interface TavernJourney {
  page: Page
  console: ReturnType<typeof watchConsole>
  reload: () => Promise<void>
  hostFetch: (path: string) => Promise<{ status: number; body: unknown }>
}

/**
 * 在独立请求上下文内完成认证，浏览器只访问不带认证参数的根页面。
 * 测试结束时按逆序回收已创建的资源，包括启动中断的情况。
 * @returns 已通过首次启动说明的中文酒馆页面和只读主机访问入口。
 */
export async function openTavern(options: StartServerOptions = {}): Promise<TavernJourney> {
  requireDist()
  if (!existsSync(cli)) throw new Error('请先构建 apps/cli/lib/bin.js')
  const defer = testResources()
  const world = await mkdtemp(join(tmpdir(), 'dsh-tavern-journey-'))
  defer('临时目录', () => rm(world, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
  const address = await startServer(world, defer, options)
  const host = await request.newContext({ baseURL: address.origin, timeout: 15_000, maxRedirects: 0 })
  defer('主机请求上下文', () => host.dispose())
  const authenticated = await host.get(address.href).catch(() => { throw new Error('无法连接酒馆测试服务') })
  const storageState = await host.storageState()
  if (authenticated.status() !== 303 || !storageState.cookies.length) {
    throw new Error('未能建立酒馆测试会话')
  }

  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  defer('浏览器', () => browser.close())
  const context = await browser.newContext({
    storageState, locale: ZH_BROWSER_LOCALE,
    viewport: { width: 1680, height: 1000 }, timezoneId: 'Asia/Shanghai',
  })
  defer('浏览器上下文', () => context.close())
  const page = await context.newPage()
  defer('页面', () => page.close())
  const console = watchConsole(page)
  page.setDefaultTimeout(20_000)
  await page.goto(address.origin)
  await page.locator('[data-slot="root"]').waitFor({ state: 'attached' })
  await page.getByRole('button', { name: WELCOME_NOTICE_COPY.zh.continueLabel, exact: true }).click()
  await page.getByRole('button', { name: '剧本库', exact: true }).waitFor()
  return {
    page,
    console,
    async reload() {
      const start = console.warnings.length
      // 页面加载完成时远程会话可能尚未建立；同步绑定 framereceived，避免首帧早于异步监听到达。
      const connected = new Promise<void>((resolve, reject) => {
        const frameCleanups: (() => void)[] = []
        const timer = setTimeout(() => {
          cleanup()
          reject(new Error('等待远程会话首帧超时'))
        }, 15_000)
        const onSocket = (socket: PwWebSocket) => {
          if (new URL(socket.url()).pathname !== '/api/remote.mux') return
          const onFrame = () => {
            cleanup()
            resolve()
          }
          socket.once('framereceived', onFrame)
          frameCleanups.push(() => { socket.off('framereceived', onFrame) })
        }
        const cleanup = () => {
          clearTimeout(timer)
          page.off('websocket', onSocket)
          for (const detach of frameCleanups) detach()
        }
        page.on('websocket', onSocket)
      })
      await Promise.all([connected, page.reload()])
      await page.getByRole('button', { name: '剧本库', exact: true }).waitFor()
      console.acknowledgeReload(start)
    },
    async hostFetch(path) {
      const url = URL.parse(path, address.origin)
      if (!url || url.origin !== address.origin || !url.pathname.startsWith('/api/tavern/')) {
        throw new Error('仅允许读取本次测试的酒馆接口')
      }
      // 请求失败时，Playwright 的原始异常可能附带请求详情。
      const response = await host.get(url.pathname + url.search).catch(() => { throw new Error('读取酒馆接口失败') })
      const body: unknown = await response.json().catch(() => { throw new Error('酒馆接口没有返回有效的 JSON') })
      return { status: response.status(), body }
    },
  }
}
