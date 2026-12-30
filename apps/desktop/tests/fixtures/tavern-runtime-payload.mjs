/** 只从桌面运行时加载酒馆的宿主和工具模块，浏览器入口只检查文件内容。 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const assets = '@deepseek-ai/dsh-tavern-asset-library'
const domain = '@deepseek-ai/dsh-tavern-domain-engine'
const client = '@deepseek-ai/dsh-tavern-client-ui'
const web = '@deepseek-ai/dsh-web-app'
const locales = ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh']
const styles = [
  'tavern-tokens.css', 'tavern-ui.module.css', 'TavernCardHistorySidebar.module.css',
  'TavernDockControls.module.css', 'TavernMvuExtras.module.css', 'TavernQuickStartModal.module.css',
  'TavernWorkbenchViews.module.css', 'TavernRightGuide.module.css',
]
const modules = [
  [assets, 'default'],
  [assets + '/types', 'isSillyTavernPlacement'],
  [assets + '/card-parser', 'parseCharacterCardBuffer'],
  [assets + '/card-exporter', 'exportCardToPng'],
  [assets + '/jsonl', 'parseSillyTavernChat'],
  [domain, 'default'],
  [domain + '/types', 'isSillyTavernPlacement'],
  [domain + '/sanitizer', 'sanitizeTavernHtml'],
  [domain + '/st-template', 'renderTavernDisplayTemplate'],
  [domain + '/regex-engine', 'applyTavernRegex'],
  [domain + '/mvu-engine', 'applyMvuCommands'],
  [domain + '/creator-tools', 'apply'],
  [domain + '/history-recall-tools', 'apply'],
  [domain + '/background-runner', 'TavernBackgroundRunner'],
  [client, 'apply'],
]

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new Error('酒馆运行时：无法读取 JSON：' + label)
  }
}

/**
 * 桌面包必须来自已登记的安装树；解析到工作区或通过链接指向树外的文件均不可加载。
 * @param {string} root 桌面运行时目录。
 * @param {{sharedPackages: readonly {name: string, version: string, path: string}[]}} descriptor 桌面包清单。
 * @returns {Promise<object>} 校验通过的酒馆包、语言文件和样式数量。
 */
export async function checkTavernRuntimePayload(root, descriptor) {
  const base = realpathSync(root)
  const runtime = createRequire(join(base, 'package.json'))
  function resolveFile(id, expected) {
    let file
    try {
      file = realpathSync(runtime.resolve(id))
    } catch {
      throw new Error('酒馆运行时：缺少 ' + id)
    }
    const path = relative(base, file)
    if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) {
      throw new Error('酒馆运行时：解析到了包目录外部：' + id)
    }
    if (file !== join(base, 'node_modules', expected)) {
      throw new Error('酒馆运行时：文件位置不符：' + id)
    }
    return file
  }

  function checkIdentity(name) {
    const record = descriptor.sharedPackages.find(item => item.name === name)
    const id = name + '/package.json'
    const manifest = readJson(resolveFile(id, id), id)
    if (record?.path !== 'node_modules/' + name || manifest?.name !== name
      || typeof manifest.version !== 'string' || manifest.version !== record.version) {
      throw new Error('酒馆运行时：包身份或版本不符：' + name)
    }
  }

  const names = [assets, domain, client]
  let localeCount = 0
  for (const name of names) {
    checkIdentity(name)
    for (const locale of locales) {
      const id = name + '/locale/' + locale + '.json'
      const data = readJson(resolveFile(id, id), id)
      if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('酒馆运行时：语言文件格式错误：' + id)
      localeCount++
    }
  }

  if (descriptor.sharedPackages.some(item => item.name === web) || existsSync(join(base, 'node_modules', web))) {
    checkIdentity(web)
    for (const [preset, tool] of [['standard', 'history-recall-tools'], ['scenario-creator', 'creator-tools']]) {
      const id = web + '/presets/' + preset + '.patch.yml'
      if (!readFileSync(resolveFile(id, id), 'utf8').includes(domain + '/' + tool)) {
        throw new Error('酒馆运行时：智能体预设缺少工具：' + id)
      }
    }
  }

  const bundle = readFileSync(resolveFile(client + '/client', client + '/lib/client.js'), 'utf8')
  for (const marker of [...styles.map(name => client + '/' + name), '--dsh-ui-surface-lowest']) {
    if (!bundle.includes(marker)) throw new Error('酒馆运行时：客户端缺少样式标记：' + marker)
  }

  for (const [id, member] of modules) {
    const [scope, name, utility] = id.split('/')
    const entry = utility ? 'lib/types/' + utility + '.js' : 'lib/index.js'
    const file = resolveFile(id, join(scope, name, entry))
    const loaded = await import(pathToFileURL(file).href)
    if (typeof loaded[member] !== 'function') throw new Error('酒馆运行时：缺少模块导出：' + id + ':' + member)
  }
  return { tavern: true, tavernPackages: names.length, tavernLocales: localeCount, tavernClientCss: styles.length }
}
