/** 在独立的临时包树中检查桌面酒馆载荷，测试不依赖工作区构建产物。 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { checkTavernRuntimePayload } from './fixtures/tavern-runtime-payload.mjs'

const assets = '@deepseek-ai/dsh-tavern-asset-library'
const domain = '@deepseek-ai/dsh-tavern-domain-engine'
const client = '@deepseek-ai/dsh-tavern-client-ui'
const web = '@deepseek-ai/dsh-web-app'
const locales = ['en', 'zh', 'de', 'es', 'fr', 'ja', 'pt', 'ru']
const styles = [
  'tavern-ui.module.css', 'tavern-tokens.css', 'TavernCardHistorySidebar.module.css', 'TavernDockControls.module.css',
  'TavernMvuExtras.module.css', 'TavernQuickStartModal.module.css', 'TavernWorkbenchViews.module.css', 'TavernRightGuide.module.css',
]
const utilities: Record<string, Record<string, string>> = {
  [assets]: {
    types: 'isSillyTavernPlacement', 'card-parser': 'parseCharacterCardBuffer',
    'card-exporter': 'exportCardToPng', jsonl: 'parseSillyTavernChat',
  },
  [domain]: {
    types: 'isSillyTavernPlacement', sanitizer: 'sanitizeTavernHtml', 'st-template': 'renderTavernDisplayTemplate',
    'regex-engine': 'applyTavernRegex', 'mvu-engine': 'applyMvuCommands', 'creator-tools': 'apply',
    'history-recall-tools': 'apply', 'background-runner': 'TavernBackgroundRunner',
  },
}

function write(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function browserEntry(markers = styles) {
  return [
    'throw new Error("禁止在宿主中执行浏览器入口")',
    ...markers.map(marker => '// ' + client + '/' + marker),
    '// --dsh-ui-surface-lowest',
  ].join('\n')
}

function fixture(options: { external?: string; withWeb?: boolean } = {}) {
  const parent = mkdtempSync(join(tmpdir(), 'tavern-payload-'))
  onTestFinished(() => { rmSync(parent, { recursive: true, force: true }) })
  const root = join(parent, 'runtime')
  const names = [assets, domain, client]
  if (options.withWeb) names.push(web)
  const descriptor = { sharedPackages: names.map(name => ({ name, version: '1.0.0', path: 'node_modules/' + name })) }
  const file = (name: string, path: string) => join(options.external === name ? parent : root, 'node_modules', name, path)
  write(join(root, 'package.json'), '{}')
  for (const name of names) {
    const exports: Record<string, string> = { './package.json': './package.json' }
    if (name === web) {
      exports['./presets/*.patch.yml'] = './presets/*.patch.yml'
      write(file(web, 'presets/standard.patch.yml'), 'name: ' + domain + '/history-recall-tools')
      write(file(web, 'presets/scenario-creator.patch.yml'), 'name: ' + domain + '/creator-tools')
    } else {
      exports['.'] = './lib/index.js'
      exports['./locale/*.json'] = './locale/*.json'
      for (const locale of locales) write(file(name, 'locale/' + locale + '.json'), '{"title":"酒馆"}')
      write(file(name, 'lib/index.js'), name === client ? 'export function apply() {}' : 'export default class Service {}')
      if (name === client) {
        exports['./client'] = './lib/client.js'
        write(file(client, 'lib/client.js'), browserEntry())
      }
      for (const [id, member] of Object.entries(utilities[name] ?? {})) {
        const path = './lib/types/' + id + '.js'
        exports['./' + id] = path
        write(file(name, path), 'export function ' + member + '() {}')
      }
    }
    write(file(name, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', exports }))
  }
  return { file, descriptor, check: () => checkTavernRuntimePayload(root, descriptor) }
}

describe('酒馆桌面运行时载荷', () => {
  it.each([true, false])('加载宿主和工具，不执行浏览器入口，Web 预设存在：%s', async (withWeb) => {
    const { check } = fixture({ withWeb })
    await expect(check()).resolves.toEqual({ tavern: true, tavernPackages: 3, tavernLocales: 24, tavernClientCss: 8 })
  })

  it.each([assets, domain, client])('拒绝缺失包 %s', async (name) => {
    const { file, check } = fixture()
    rmSync(file(name, ''), { recursive: true })
    await expect(check()).rejects.toThrow(name)
  })

  it('拒绝从上级工作区补齐缺失的包', async () => {
    const { check } = fixture({ external: domain })
    await expect(check()).rejects.toThrow('解析到了包目录外部：' + domain)
  })

  it('拒绝与桌面清单版本不匹配的包', async () => {
    const { descriptor, check } = fixture()
    descriptor.sharedPackages[0]!.version = '2.0.0'
    await expect(check()).rejects.toThrow('包身份或版本不符：' + assets)
  })

  it('拒绝错误的包名', async () => {
    const { file, check } = fixture()
    write(file(client, 'package.json'), JSON.stringify({
      name: 'wrong', version: '1.0.0', exports: { './package.json': './package.json' },
    }))
    await expect(check()).rejects.toThrow('包身份或版本不符：' + client)
  })

  it.each([assets, domain, client])('拒绝 %s 中损坏的语言文件', async (name) => {
    const { file, check } = fixture()
    write(file(name, 'locale/pt.json'), '{')
    await expect(check()).rejects.toThrow(name + '/locale/pt.json')
  })

  it.each(['standard', 'scenario-creator'])('检查已打包的 %s 预设是否引用对应酒馆工具', async (preset) => {
    const { file, check } = fixture({ withWeb: true })
    const path = 'presets/' + preset + '.patch.yml'
    write(file(web, path), 'name: unrelated')
    await expect(check()).rejects.toThrow(path)
  })

  it('拒绝缺少工具导出的可加载模块', async () => {
    const { file, check } = fixture()
    write(file(domain, 'lib/types/creator-tools.js'), 'export const name = "creator-tools"')
    await expect(check()).rejects.toThrow('creator-tools:apply')
  })

  it('拒绝缺少后台任务模块的包', async () => {
    const { file, check } = fixture()
    rmSync(file(domain, 'lib/types/background-runner.js'))
    await expect(check()).rejects.toThrow(domain + '/background-runner')
  })

  it.each(styles)('拒绝缺少样式注入标记 %s 的客户端', async (style) => {
    const { file, check } = fixture()
    write(file(client, 'lib/client.js'), browserEntry(styles.filter(name => name !== style)))
    await expect(check()).rejects.toThrow(style)
  })

  it('拒绝只有注入标记但缺少主题变量的客户端', async () => {
    const { file, check } = fixture()
    write(file(client, 'lib/client.js'), browserEntry().replace('--dsh-ui-surface-lowest', ''))
    await expect(check()).rejects.toThrow('--dsh-ui-surface-lowest')
  })
})
