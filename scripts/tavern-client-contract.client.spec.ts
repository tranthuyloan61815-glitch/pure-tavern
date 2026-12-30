/** 从生产源码的翻译调用和样式导入检查酒馆界面，测试夹具与真实文件共用同一套分析。 */
import { transform, type Selector } from 'lightningcss'
import { globSync, readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '..')
const client = 'packages/tavern/client-ui/src/client/'
const chat = 'packages/client/ui-chat/src/client/'
const chatCss = chat + 'chat/TavernNodes.module.css'
const languages = ['zh', 'en', 'de', 'es', 'fr', 'ja', 'pt', 'ru']
type Files = Map<string, string>
type Message = { at: string; placeholders: string }

function readCorpus(): Files {
  const files: Files = new Map()
  for (const path of globSync([client + '**/*.{ts,tsx,module.css}', chat + '**/*.{ts,tsx}', chatCss], { cwd: root })) {
    const name = path.replaceAll('\\', '/')
    const text = readFileSync(resolve(root, name), 'utf8')
    if (name.startsWith(client) || name === chatCss || text.includes(posix.basename(chatCss))) files.set(name, text)
  }
  return files
}

function isProduction(path: string): boolean {
  return !/(?:^|\/)(?:__tests__|tests?|__fixtures__|fixtures|locales)(?:\/|\.ts$)|\.(?:test|spec|e2e|d)\.[^/]+$/u.test(path)
}

function location(node: ts.Node): string {
  const file = node.getSourceFile()
  return `${file.fileName}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
}

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression
  return node
}

function placeholders(text: string): string {
  // ICU 分支的外层括号包裹译文；只有内层的参数和酒馆宏需要跨语言保留。
  const names = new Set<string>()
  const levels: ('options' | 'text')[] = []
  const argument = /\{\{\s*([#/]*[\w.-]+)\s*\}\}|\{\s*([\w.-]+)\s*(?:,\s*(plural|selectordinal|select)\s*,|(?=[,}]))/uy
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '}') levels.pop()
    if (text[i] !== '{') continue
    if (levels.at(-1) === 'options') {
      levels.push('text')
      continue
    }
    argument.lastIndex = i
    const match = argument.exec(text)
    if (match?.[1]) {
      names.add(`{{${match[1]}}}`)
      i = argument.lastIndex - 1
    } else {
      if (match?.[2]) names.add(`{${match[2]}}`)
      levels.push(match?.[3] ? 'options' : 'text')
    }
  }
  return [...names].sort().join(' ')
}

function dictionary(files: Files, language: string): Map<string, Message> {
  const path = `${client}locales/${language}.ts`
  const text = files.get(path)
  if (text === undefined) throw new Error(`缺少词典：${path}`)
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const messages = new Map<string, Message>()
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement) || !statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue
    for (const entry of statement.declarationList.declarations) {
      if (!ts.isIdentifier(entry.name) || entry.name.text !== language || !entry.initializer) continue
      const object = unwrap(entry.initializer)
      if (!ts.isObjectLiteralExpression(object)) throw new Error(`${location(entry)}：需要词典对象`)
      for (const field of object.properties) {
        if (!ts.isPropertyAssignment(field) || !(ts.isStringLiteralLike(field.name) || ts.isIdentifier(field.name))
          || !ts.isStringLiteralLike(field.initializer)) {
          throw new Error(`${location(field)}：无法静态读取词典条目`)
        }
        const key = field.name.text
        if (messages.has(key)) throw new Error(`${location(field)}：重复键 ${key}`)
        messages.set(key, { at: location(field), placeholders: placeholders(field.initializer.text) })
      }
    }
  }
  if (!messages.size) throw new Error(`${path}：没有找到非空词典 ${language}`)
  return messages
}

function compareLocales(files: Files, baseline: Map<string, Message>, errors: string[]): void {
  for (const language of languages.slice(1)) {
    const translated = dictionary(files, language)
    for (const [key, original] of baseline) {
      const message = translated.get(key)
      if (!message) errors.push(`${language}.ts：缺少键 ${key}（${original.at}）`)
      else if (message.placeholders !== original.placeholders) {
        errors.push(`${message.at}：${key} 占位符不一致，中文为 [${original.placeholders}]，译文为 [${message.placeholders}]`)
      }
    }
    for (const [key, message] of translated) {
      if (!baseline.has(key)) errors.push(`${message.at}：多余键 ${key}`)
    }
  }
}

function localClasses(path: string, text: string): Set<string> {
  // CSS 解析器会在文件结尾自动补全块；单独核验括号，跳过注释、引号与转义字符。
  const opens: number[] = []
  const tokens = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[{}]/gu
  const fail = (offset: number) => {
    throw new Error(`${path}:${text.slice(0, offset).split('\n').length}：样式块未配对`)
  }
  for (const match of text.matchAll(tokens)) {
    if (match[0] === '{') opens.push(match.index)
    if (match[0] === '}' && opens.pop() === undefined) fail(match.index)
    if (match[0].startsWith('/*') && !match[0].endsWith('*/')) fail(match.index)
  }
  if (opens[0] !== undefined) fail(opens[0])

  // 导出表还包含动画、容器和 ID；只采集本地类选择器，递归处理 :is()、:not() 等。
  const classes = new Set<string>()
  function collect(selector: Selector): void {
    for (const item of selector) {
      if (item.type === 'class') classes.add(item.name)
      if (item.type === 'pseudo-class' && item.kind === 'global') continue
      if ('selector' in item) collect(item.selector)
      if ('of' in item) item.of?.forEach(collect)
      if ('selectors' in item && item.selectors) {
        if (item.kind === 'host') collect(item.selectors)
        else item.selectors.forEach(collect)
      }
    }
  }
  transform({ filename: path, code: Buffer.from(text), cssModules: true, visitor: { Selector: collect } })
  if (!classes.size) throw new Error(`${path}：没有本地类选择器`)
  return classes
}

function sourceProgram(files: Files, paths: string[]): ts.Program {
  // 只给检查器传生产文件与标准数组声明。词典类型不能把整个键空间伪装成一次动态调用。
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2024,
    jsx: ts.JsxEmit.Preserve,
    noResolve: true,
    strict: true,
    lib: ['lib.es5.d.ts'],
    types: [],
  }
  const host = ts.createCompilerHost(options, true)
  const read = host.readFile.bind(host)
  host.readFile = path => files.get(path) ?? read(path)
  const program = ts.createProgram(paths, options, host)
  for (const diagnostic of program.getSyntacticDiagnostics()) {
    const { file, start, messageText } = diagnostic
    const line = file && start !== undefined ? file.getLineAndCharacterOfPosition(start).line + 1 : 1
    throw new Error(`${file?.fileName}:${line}：${ts.flattenDiagnosticMessageText(messageText, '\n')}`)
  }
  return program
}

function visit(node: ts.Node, callback: (child: ts.Node) => void): void {
  callback(node)
  ts.forEachChild(node, (child) => { visit(child, callback) })
}

function stringValues(checker: ts.TypeChecker, expression: ts.Expression): string[] {
  if (ts.isStringLiteralLike(expression)) return [expression.text]
  const type = checker.getTypeAtLocation(expression)
  const values = type.isUnion() ? type.types : [type]
  return values.every(value => value.isStringLiteral()) ? values.map(value => value.value) : []
}

function initializer(checker: ts.TypeChecker, expression: ts.Expression): ts.Expression {
  const value = unwrap(expression)
  if (!ts.isIdentifier(value)) return value
  const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration
  return declaration && ts.isVariableDeclaration(declaration) && declaration.initializer ? unwrap(declaration.initializer) : value
}

// 从 map 的实际行取值，不将接口内声明却未填入表格的联合成员计作使用。
// 预设选择回调还会把同一行转交给局部函数，沿参数追踪一层。
function rowValues(checker: ts.TypeChecker, row: ts.Expression, field: string, follow = true): string[] | undefined {
  const parameter = checker.getSymbolAtLocation(row)?.valueDeclaration
  if (!parameter || !ts.isParameter(parameter) || !ts.isArrowFunction(parameter.parent)) return
  const fn = parameter.parent
  const owner = fn.parent
  if (ts.isCallExpression(owner) && ts.isPropertyAccessExpression(owner.expression)
    && owner.expression.name.text === 'map' && fn.parameters[0] === parameter) {
    const table = initializer(checker, owner.expression.expression)
    if (!ts.isArrayLiteralExpression(table)) return
    const values: string[] = []
    for (const element of table.elements) {
      const item = unwrap(element)
      if (!ts.isObjectLiteralExpression(item)) return
      const property = item.properties.find(p => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === field)
      if (!property || !ts.isPropertyAssignment(property)) return []
      const keys = stringValues(checker, property.initializer)
      if (!keys.length) return []
      values.push(...keys)
    }
    return values
  }
  if (!follow || !ts.isVariableDeclaration(owner)) return
  const symbol = checker.getSymbolAtLocation(owner.name)
  if (!symbol) return
  const values: string[] = []
  visit(owner.getSourceFile(), (node) => {
    if (!ts.isCallExpression(node) || checker.getSymbolAtLocation(node.expression) !== symbol) return
    const argument = node.arguments[fn.parameters.indexOf(parameter)]
    if (argument) values.push(...rowValues(checker, argument, field, false) ?? [])
  })
  return values.length ? values : undefined
}

function translationKeys(checker: ts.TypeChecker, argument: ts.Expression): string[] {
  const key = unwrap(argument)
  if (ts.isPropertyAccessExpression(key)) {
    const rows = rowValues(checker, key.expression, key.name.text)
    if (rows) return rows
  }
  const values = stringValues(checker, key)
  if (values.length || !ts.isElementAccessExpression(key)) return values
  // 跨包的状态索引在独立程序中没有类型，只展开这次调用实际索引的常量对象。
  const table = initializer(checker, key.expression)
  if (!ts.isObjectLiteralExpression(table)) return []
  const keys: string[] = []
  for (const field of table.properties) {
    if (!ts.isPropertyAssignment(field)) return []
    const literals = stringValues(checker, field.initializer)
    if (!literals.length) return []
    keys.push(...literals)
  }
  return keys
}

function cssBindings(file: ts.SourceFile, checker: ts.TypeChecker): Map<ts.Symbol, string> {
  const bindings = new Map<ts.Symbol, string>()
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue
    const specifier = node.moduleSpecifier.text
    if (!specifier.endsWith('.module.css')) continue
    const path = posix.join(posix.dirname(file.fileName), specifier)
    if (!file.fileName.startsWith(client) && path !== chatCss) continue
    const named = node.importClause?.namedBindings
    const name = node.importClause?.name ?? (named && ts.isNamespaceImport(named) ? named.name : undefined)
    const symbol = name && checker.getSymbolAtLocation(name)
    if (!symbol) throw new Error(`${location(node)}：无法识别样式导入 ${specifier}`)
    bindings.set(symbol, path)
  }
  return bindings
}

const liveMinimum = { sources: 35, keys: 700, modules: 7, chatConsumers: 3 }

function audit(files: Files, minimum = liveMinimum): string[] {
  const paths = [...files.keys()].filter(isProduction)
  const sources = paths.filter(path => /\.tsx?$/u.test(path))
  const styles = paths.filter(path => path.endsWith('.module.css'))
  const errors: string[] = []
  function requireSize(name: string, actual: number, expected: number): void {
    if (actual < expected) throw new Error(`检查范围不足：${name}仅 ${actual}，至少应有 ${expected}`)
  }
  requireSize('酒馆源码', sources.filter(path => path.startsWith(client)).length, minimum.sources)
  requireSize('酒馆样式模块', styles.filter(path => path.startsWith(client)).length, minimum.modules)
  const baseline = dictionary(files, 'zh')
  requireSize('中文键', baseline.size, minimum.keys)
  compareLocales(files, baseline, errors)
  const classes = new Map(styles.map(path => [path, localClasses(path, files.get(path)!)]))
  const program = sourceProgram(files, sources)
  const checker = program.getTypeChecker()
  const used = new Set<string>()
  const referenced = new Set<string>()
  const chatConsumers = new Set<string>()

  for (const path of sources) {
    const file = program.getSourceFile(path)
    if (!file || !file.statements.length) throw new Error(`${path}：源码为空或未纳入检查`)
    const bindings = cssBindings(file, checker)
    for (const style of bindings.values()) {
      if (!classes.has(style)) errors.push(`${path}：找不到样式模块 ${style}`)
    }
    visit(file, (node) => {
      if (path.startsWith(client) && ts.isCallExpression(node)) {
        const target = node.expression
        if ((ts.isIdentifier(target) && target.text === 't') || (ts.isPropertyAccessExpression(target) && target.name.text === 't')) {
          const keys = node.arguments[0] ? translationKeys(checker, node.arguments[0]) : []
          if (!keys.length) errors.push(`${location(node)}：无法确定翻译键 ${node.arguments[0]?.getText() ?? ''}`)
          for (const key of keys) {
            if (!baseline.has(key)) errors.push(`${location(node)}：中文词典缺少 ${key}`)
            used.add(key)
          }
        }
      }

      if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return
      const receiver = unwrap(node.expression)
      if (!ts.isIdentifier(receiver)) return
      const symbol = checker.getSymbolAtLocation(receiver)
      const style = symbol && bindings.get(symbol)
      if (!style) return
      const names = ts.isPropertyAccessExpression(node) ? [node.name.text] : stringValues(checker, node.argumentExpression)
      if (!names.length) errors.push(`${location(node)}：无法确定类名 ${node.getText()}`)
      if (style === chatCss) chatConsumers.add(path)
      referenced.add(style)
      for (const name of names) {
        if (!classes.get(style)?.has(name)) errors.push(`${location(node)}：${style} 缺少本地类 .${name}`)
      }
    })
  }
  requireSize('聊天样式使用方', chatConsumers.size, minimum.chatConsumers)
  for (const style of styles) {
    if (!referenced.has(style)) errors.push(`${style}：未检查到样式引用`)
  }
  for (const [key, message] of baseline) {
    if (!used.has(key)) errors.push(`${message.at}：未使用键 ${key}`)
  }
  return errors
}

const fixtureMinimum = { sources: 2, keys: 2, modules: 2, chatConsumers: 0 }
const page = client + 'Page.tsx'
const panel = client + 'studio/Panel.ts'
const sheet = client + 'panel.module.css'

function fixture(): Files {
  const files: Files = new Map([
    [page, `import css from './page.module.css'
      const rows: { label: 'start' | 'unused' }[] = [{ label: 'start' }]
      rows.map(row => <span className={css.title}>{t(row.label)}</span>)
      const states = { ready: 'ready', busy: 'busy' } as const
      t(states[statusFromServer])
      const example = 'unused'
      // t('unused')
      function nested(css: { other: string }) { return css.other }`],
    [panel, `import wbCss from '../panel.module.css'
      const button = wbCss['action']
      declare const key: 'save' | 'cancel'
      t(key)`],
    [client + 'page.module.css', '.title, .other { display: block }'],
    [sheet, `/* .other { */ :global(.other) :is(.action) { content: ".other }" }
      @keyframes other { to { opacity: 1 } }`],
    [client + 'locales.ts', "t('unused')"],
    [client + 'Example.spec.tsx', "t('unused')"],
    [client + 'Example.test.ts', "t('unused')"],
    [client + '__tests__/example.ts', "t('unused')"],
  ])
  for (const language of languages) {
    const label = language === 'zh' ? '欢迎 {name}，{count, number} 次 {{user}}' : '{{user}} {count, number} {name} {name}'
    const ready = language === 'zh' ? '{n, plural, other {{name} 已就绪}}' : '{n, plural, one {ready} other {{name} ready}}'
    files.set(`${client}locales/${language}.ts`, `export const ${language} = {
      start: '${label}', ready: '${ready}', busy: '忙碌', save: '保存', cancel: '取消'
    } satisfies Record<string, string>`)
  }
  return files
}

describe('酒馆客户端翻译与样式', () => {
  it('核对八种语言、所有酒馆样式模块及聊天节点的样式引用', () => {
    expect(audit(readCorpus())).toEqual([])
  })

  it('识别有限联合、索引表、实际表项和局部样式别名，允许占位符换序和复用', () => {
    expect(audit(fixture(), fixtureMinimum)).toEqual([])
  })

  it('报告译文缺少的键及中文定义位置', () => {
    const files = fixture()
    const path = client + 'locales/fr.ts'
    files.set(path, files.get(path)!.replace(", cancel: '取消'", ''))
    expect(audit(files, fixtureMinimum)).toEqual([`fr.ts：缺少键 cancel（${client}locales/zh.ts:2）`])
  })

  it('区分格式参数和双花括号宏，报告被改名的占位符', () => {
    const files = fixture()
    const path = client + 'locales/en.ts'
    files.set(path, files.get(path)!.replace('{count, number}', '{total, number}').replace('{{user}}', '{user}'))
    expect(audit(files, fixtureMinimum)).toEqual([
      `${path}:2：start 占位符不一致，中文为 [{count} {name} {{user}}]，译文为 [{name} {total} {user}]`,
    ])
  })

  it('注释、词典、普通字符串、未实例化的类型成员和测试文件均不能掩盖未使用键', () => {
    const files = fixture()
    for (const language of languages) {
      const path = `${client}locales/${language}.ts`
      files.set(path, files.get(path)!.replace("save: '保存'", "save: '保存', unused: '闲置'"))
    }
    expect(audit(files, fixtureMinimum)).toEqual([`${client}locales/zh.ts:2：未使用键 unused`])
  })

  it('跨模块同名类、注释、内容、全局选择器和动画名均不能满足本地类引用', () => {
    const files = fixture()
    files.set(panel, files.get(panel)! + "\nwbCss['other']; wbCss.absent")
    expect(audit(files, fixtureMinimum)).toEqual([
      `${panel}:5：${sheet} 缺少本地类 .other`,
      `${panel}:5：${sheet} 缺少本地类 .absent`,
    ])
    files.set(sheet, '.action { color: red')
    expect(() => audit(files, fixtureMinimum)).toThrow(`${sheet}:1：样式块未配对`)
  })

  it('拒绝空目录和遗漏子目录的扫描结果', () => {
    expect(() => audit(new Map())).toThrow('检查范围不足：酒馆源码')
    const files = fixture()
    files.delete(panel)
    expect(() => audit(files, fixtureMinimum)).toThrow('检查范围不足：酒馆源码仅 1')
  })
})
