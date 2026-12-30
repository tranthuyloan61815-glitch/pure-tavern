/**
 * Pure Tavern 剧本制作模式 AI 工具插件（`@deepseek-ai/dsh-tavern-domain-engine/creator-tools`）：
 * 仅在 `scenario-creator` Agent Preset 作用域下挂载，赋能 AI 在创作会话中：
 * 1. 查看酒馆已有资产与读取用户上传的参考小说/设定/旧角色卡附件；
 * 2. 创建与迭代修改 V2/V3 角色卡、世界书（含 MVU `[initvar]` 与 `<UpdateVariable>`）、正则规则与分块正文；
 * 3. 一键落盘发布为独立可游玩的侧边栏剧本（Workspace Scenario），关联 `creatorSessionId`。
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/creator-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import { parseCharacterCardBuffer } from '@deepseek-ai/dsh-tavern-asset-library/card-parser'
import { foldSurface, SessionId, tavernMessageProjections } from '@deepseek-ai/dsh-session'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { buildTavernAuthoringTools } from './creator-tools-authoring.ts'
import {
  collectSessionAttachments,
  DEFAULT_MATERIAL_READ_CHARS,
  MAX_MATERIAL_READ_CHARS,
  readAttachmentBuffer,
  resolveScenariosRoot,
  resolveSessionId,
  stringifyResult,
} from './creator-tools-helpers.ts'
import {
  deriveSessionMvuProjection,
  findActiveCardBinding,
  resolveFoldedFloorMessage,
  resolveLatestBackgroundStatus,
  resolveScenarioForSession,
  resolveSessionGuides,
  resolveSessionTavernAssets,
} from './prompt-assembler.ts'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { mergeWithBuiltinWritingSkills } from './writing-skills.ts'

/** 创作工具运行所需的 Cordis 服务声明（其余可选宿主服务通过 ctx.get 按需读取）。 */
export const inject = ['tools', 'tavernAssets']

/** 插件默认名称。 */
export const name = 'tavern-creator-tools'

/** 构造剧本制作模式专用的 Pure Tavern 资产读写与剧本发布工具集（不随 RP 游玩预设加载）。 */
export function buildTavernCreatorTools(ctx: Context): ToolDefinition[] {
  const assetStore = ctx.tavernAssets.store

  const listAssetsTool = defineTool({
    name: 'tavern_list_assets',
    description:
      '查看 Pure Tavern 本地资产库。不传 detailKind 时返回全库清单（剧本、角色卡、预设、世界书、正则、长篇正文、写作技巧摘要）；'
      + '传 detailKind 与 id 可读取具体某一项（如某张角色卡完整设定与开场白、某本世界书的全部词条、某条写作技巧的完整提示词）以便改编或迭代。',
    parameters: {
      detailKind: {
        type: 'string',
        enum: ['summary', 'scenario', 'card', 'worldbook', 'regex', 'preset', 'script', 'writing-skill'],
        description: '查询粒度，默认 summary。',
      },
      id: {
        type: 'string',
        description: '当 detailKind 不为 summary 时传入目标 ID（剧本传 workspaceId，其余传各自 id）。',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const kind = args.detailKind ?? 'summary'
      if (kind !== 'summary' && (!args.id || args.id.trim() === '')) {
        throw new Error(`查询 ${kind} 详情时必须提供 id`)
      }
      const id = args.id?.trim() ?? ''
      if (kind === 'scenario') {
        const scenario = await assetStore.getScenario(id)
        if (scenario === null) throw new Error(`未找到剧本 ${id}`)
        return stringifyResult({ scenario })
      }
      if (kind === 'card') {
        const card = await assetStore.getCard(id)
        if (card === null) throw new Error(`未找到角色卡 ${id}`)
        return stringifyResult({ card })
      }
      if (kind === 'worldbook') {
        const books = await assetStore.listWorldBooks()
        const book = books.find(item => item.id === id)
        if (book === undefined) throw new Error(`未找到世界书 ${id}`)
        return stringifyResult({ book })
      }
      if (kind === 'regex') {
        const rules = await assetStore.listRegexRules()
        const rule = rules.find(item => item.id === id)
        if (rule === undefined) throw new Error(`未找到正则脚本 ${id}`)
        return stringifyResult({ rule })
      }
      if (kind === 'preset') {
        const preset = await assetStore.getPreset(id)
        return stringifyResult({ preset })
      }
      if (kind === 'script') {
        const script = await assetStore.getScript(id)
        if (script === null) throw new Error(`未找到长篇剧本正文 ${id}`)
        return stringifyResult({ script })
      }
      if (kind === 'writing-skill') {
        const storedSkills = typeof assetStore.listWritingSkills === 'function'
          ? await assetStore.listWritingSkills()
          : []
        const writingSkill = mergeWithBuiltinWritingSkills(storedSkills).find(item => item.id === id)
        if (writingSkill === undefined) throw new Error(`未找到写作技巧 ${id}`)
        return stringifyResult({ writingSkill })
      }

      const [scenarios, cards, presets, worldBooks, regexRules, scripts, storedSkills] = await Promise.all([
        assetStore.listScenarios(),
        assetStore.listCards(),
        assetStore.listPresets(),
        assetStore.listWorldBooks(),
        assetStore.listRegexRules(),
        assetStore.listScripts(),
        typeof assetStore.listWritingSkills === 'function' ? assetStore.listWritingSkills() : Promise.resolve([]),
      ])
      return stringifyResult({
        scenarios: scenarios.map(s => ({
          workspaceId: s.workspaceId,
          title: s.title,
          synopsis: s.synopsis.slice(0, 120),
          defaultCardId: s.defaultCardId ?? null,
          defaultPresetId: s.defaultPresetId ?? null,
          worldInfoIds: s.worldInfoIds,
          regexIds: s.regexIds,
          scriptId: s.scriptId ?? null,
        })),
        cards: cards.map(c => ({
          cardId: c.cardId,
          name: c.name,
          greetingCount: c.greetingCount,
          worldInfoCount: c.worldInfoCount,
          regexCount: c.regexCount,
          hasAvatar: c.hasAvatar,
        })),
        presets: presets.map(p => ({ id: p.id, name: p.name, isDefault: Boolean(p.isDefault), sampling: p.sampling })),
        worldBooks: worldBooks.map(b => ({ id: b.id, name: b.name, enabled: b.enabled, entryCount: b.entries.length })),
        regexRules: regexRules.map(r => ({ id: r.id, scriptName: r.scriptName, disabled: r.disabled, findRegex: r.findRegex })),
        scripts: scripts.map(s => ({ id: s.id, title: s.title, totalChunks: s.chunks.length, boundCardId: s.boundCardId ?? null })),
        writingSkills: mergeWithBuiltinWritingSkills(storedSkills).map(s => ({
          id: s.id,
          name: s.name,
          sceneType: s.sceneType,
          priority: s.priority,
          enabled: s.enabled,
          scenarioId: s.scenarioId ?? null,
          isBuiltin: Boolean(s.isBuiltin),
        })),
      })
    },
  })

  const readMaterialsTool = defineTool({
    name: 'tavern_read_session_materials',
    description:
      '读取当前创作会话中用户上传的文件或图片附件（小说正文 .txt/.md、设定集、ST 聊天记录 .jsonl、或嵌入数据的 PNG/JSON/CHARX 角色卡）。'
      + '先用 action=list 查看附件清单；文本类用 action=read_text 分页阅读；角色卡用 action=parse_card 解析（可设 importToLibrary=true 直接入库保留原头像）。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'read_text', 'parse_card'],
        description: '操作类型。',
      },
      attachmentId: {
        type: 'string',
        description: 'read_text / parse_card 时指定目标附件 ID（缺省默认取最新匹配附件）。',
      },
      offsetChars: {
        type: 'number',
        description: 'read_text 起始字符偏移量（默认 0）。',
      },
      maxChars: {
        type: 'number',
        description: 'read_text 本次读取最大字符数（默认 12000，上限 32000）。',
      },
      importToLibrary: {
        type: 'boolean',
        description: 'parse_card 时是否同步保存为角色卡库资产，默认 false。',
      },
      explicitCardId: {
        type: 'string',
        description: 'importToLibrary=true 时可选指定覆盖的 cardId。',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const items = collectSessionAttachments(exec.agent?.session)
      if (args.action === 'list') {
        return stringifyResult({
          attachments: items.map(({ ref: _ref, ...meta }) => meta),
        })
      }
      if (items.length === 0) {
        return stringifyResult({ error: '当前会话尚未发现任何上传附件', attachments: [] })
      }
      const target = args.attachmentId
        ? items.find(item => item.id === args.attachmentId)
        : items[items.length - 1]
      if (target === undefined) {
        // A missing target means the caller named an id, so the label is always
        // present; the fallback only satisfies the type.
        /* v8 ignore next -- the call reached this only with a named id */
        throw new Error(`未找到附件 ${args.attachmentId ?? ''}`)
      }
      const buf = await readAttachmentBuffer(ctx, target, exec.signal)

      if (args.action === 'read_text') {
        const raw = buf.toString('utf8').replace(/^\uFEFF/, '')
        const offset = Math.max(0, Math.floor(args.offsetChars ?? 0))
        const limit = Math.min(MAX_MATERIAL_READ_CHARS, Math.max(200, Math.floor(args.maxChars ?? DEFAULT_MATERIAL_READ_CHARS)))
        const slice = raw.slice(offset, offset + limit)
        const nextOffset = offset + slice.length
        return stringifyResult({
          attachmentId: target.id,
          name: target.name,
          totalChars: raw.length,
          offsetChars: offset,
          nextOffsetChars: nextOffset < raw.length ? nextOffset : null,
          text: slice,
        })
      }

      // parse_card
      if (args.importToLibrary === true) {
        const imported = await assetStore.importCardBuffer(buf, target.name, args.explicitCardId)
        return stringifyResult({
          imported: true,
          card: imported,
        })
      }
      const parsed = parseCharacterCardBuffer(buf, target.name)
      return stringifyResult({
        imported: false,
        name: parsed.card.name,
        spec: parsed.card.spec,
        greetings: parsed.card.greetings,
        data: parsed.card.data,
        embeddedWorldInfoCount: parsed.card.worldInfoEntries.length,
        embeddedRegexCount: parsed.card.embeddedRegex.length,
        hasAvatar: parsed.avatarBuffer !== undefined,
      })
    },
  })

  const {
    upsertCardTool,
    upsertWorldbookTool,
    upsertRegexTool,
    importScriptTool,
    upsertWritingSkillTool,
    restoreOriginalTool,
  } = buildTavernAuthoringTools(ctx)

  const publishScenarioTool = defineTool({
    name: 'tavern_publish_scenario',
    description:
      '把打磨好的剧本名称、舞台简介与角色卡、预设、世界书、正则、长篇正文关联并正式发布为侧边栏中的独立可游玩剧本（Workspace Scenario）。'
      + '首次发布省略 workspaceId；同一次创作会话内继续迭代时可传入已生成的 workspaceId 或沿用同名自动原地更新。',
    parameters: {
      workspaceId: { type: 'string', description: '可选：原地更新本会话先前已发布的剧本 workspaceId。' },
      title: { type: 'string', required: true, description: '正式剧本标题（将直接显示在左侧边栏“剧本”列表）。' },
      synopsis: { type: 'string', required: true, description: '剧情简介与舞台基调设定。' },
      defaultCardId: { type: 'string', description: '绑定的默认角色卡 cardId（留空则表示自由模式剧本）。' },
      defaultPresetId: { type: 'string', description: '绑定的默认采样预设 id（默认 default-tavern-preset）。' },
      worldInfoIds: { type: 'array', items: { type: 'string' }, description: '剧本专属世界书 id 列表。' },
      regexIds: { type: 'array', items: { type: 'string' }, description: '剧本专属正则规则 id 列表。' },
      scriptId: { type: 'string', description: '可选：绑定的分块正文 scriptId。' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const workspacesSvc = ctx.get('workspaceRegistry')
      if (workspacesSvc === undefined) {
        throw new Error('工作区注册服务（workspaceRegistry）不可用，无法发布侧边栏剧本')
      }
      const title = args.title.trim()
      if (!title) throw new Error('剧本名称不能为空')

      const creatorSessionId = resolveSessionId(exec)
      const allScenarios = await assetStore.listScenarios()
      const targetById = args.workspaceId
        ? allScenarios.find(s => s.workspaceId === args.workspaceId)
        : undefined
      const sameCreatorExisting = targetById ?? (
        creatorSessionId !== undefined
          ? allScenarios.find(s => s.creatorSessionId === creatorSessionId && s.title.toLowerCase() === title.toLowerCase())
          : undefined
      )

      const conflicting = workspacesSvc.list().find(w =>
        w.title.trim().toLowerCase() === title.toLowerCase()
        && w.id !== sameCreatorExisting?.workspaceId,
      )
      if (conflicting !== undefined) {
        throw new Error(`侧边栏已存在同名剧本“${title}”（${conflicting.id}），请更换剧本名或先修改原剧本`)
      }

      if (sameCreatorExisting !== undefined) {
        const liveWs = workspacesSvc.get(WorkspaceId(sameCreatorExisting.workspaceId))
        if (liveWs !== undefined && liveWs.title !== title) {
          await liveWs.setTitle(title)
        }
        const scenario = await assetStore.upsertScenario({
          workspaceId: sameCreatorExisting.workspaceId,
          title,
          synopsis: args.synopsis.trim(),
          directory: liveWs?.path ?? sameCreatorExisting.directory,
          defaultCardId: args.defaultCardId !== undefined ? (args.defaultCardId || null) : undefined,
          defaultPresetId: args.defaultPresetId !== undefined ? (args.defaultPresetId || null) : undefined,
          ...(args.worldInfoIds !== undefined ? { worldInfoIds: [...args.worldInfoIds] } : {}),
          ...(args.regexIds !== undefined ? { regexIds: [...args.regexIds] } : {}),
          scriptId: args.scriptId !== undefined ? (args.scriptId || null) : undefined,
          creatorSessionId: creatorSessionId ?? null,
        })
        return stringifyResult({
          published: 'updated',
          workspaceId: scenario.workspaceId,
          title: scenario.title,
          directory: scenario.directory,
          scenario,
        })
      }

      const scenariosRoot = resolveScenariosRoot(ctx, assetStore)
      const directory = await assetStore.allocateScenarioDirectory(scenariosRoot, title)
      const workspace = await workspacesSvc.create(directory, title)
      const scenario = await assetStore.upsertScenario({
        workspaceId: workspace.id,
        title: workspace.title,
        synopsis: args.synopsis.trim(),
        directory: workspace.path,
        defaultCardId: args.defaultCardId || null,
        defaultPresetId: args.defaultPresetId || 'default-tavern-preset',
        worldInfoIds: [...(args.worldInfoIds ?? [])],
        regexIds: [...(args.regexIds ?? [])],
        scriptId: args.scriptId || null,
        creatorSessionId: creatorSessionId ?? null,
      })
      return stringifyResult({
        published: 'created',
        workspaceId: scenario.workspaceId,
        title: scenario.title,
        directory: scenario.directory,
        scenario,
      })
    },
  })

  const inspectDiagnosticsTool = defineTool({
    name: 'tavern_inspect_session_diagnostics',
    description: '读取指定游玩会话的绑卡、正则规则数量、MVU 状态与最近后台任务报错、最近4条楼层文本摘要，用于排查显示或生成异常。',
    parameters: {
      sessionId: { type: 'string', description: '待排查的游玩会话 ID', required: true },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const session = ctx.get('sessions')?.get(SessionId(args.sessionId))
      if (session === undefined) {
        return stringifyResult({ found: false, error: `会话 ${args.sessionId} 未加载或不存在` })
      }
      // oxlint-disable-next-line typescript/no-deprecated -- 诊断工具读取会话绑卡、MVU与后台状态
      const events = session.snapshotEvents()
      const bound = findActiveCardBinding(events)
      const assetStore = ctx.tavernAssets.store
      const scenario = await resolveScenarioForSession(ctx.get('workspaceRegistry')?.list(), session, assetStore)
      const assets = await resolveSessionTavernAssets(events, assetStore, scenario)
      const mvu = deriveSessionMvuProjection(events, assets.mergedWorldEntries)
      const bgStatuses = resolveLatestBackgroundStatus(events)
      const guides = resolveSessionGuides(events, false)
      const folded = foldSurface(events, [...tavernMessageProjections])
      const recentFloors = folded.nodes.slice(-4).map((seq) => {
        const msg = resolveFoldedFloorMessage(events, folded, seq)
        const text = msg?.content.map(c => c.type === 'text' ? c.text : '').join('') ?? ''
        return { seq, role: msg?.role ?? 'unknown', preview: text.slice(0, 400) }
      })
      return stringifyResult({
        found: true,
        sessionId: session.id,
        cardId: bound?.data.cardId ?? null,
        cardName: bound?.data.cardName ?? null,
        presetId: assets.preset.id,
        worldInfoCount: assets.mergedWorldEntries.length,
        regexCount: assets.rules.length,
        guides,
        mvuSummary: mvu.summary,
        mvuVariables: mvu.variables,
        backgroundStatuses: bgStatuses,
        recentFloors,
      })
    },
  })

  return [
    listAssetsTool,
    readMaterialsTool,
    upsertCardTool,
    upsertWorldbookTool,
    upsertRegexTool,
    importScriptTool,
    publishScenarioTool,
    upsertWritingSkillTool,
    restoreOriginalTool,
    inspectDiagnosticsTool,
  ]
}

/**
 * Cordis 插件入口：在当前 Agent Preset 作用域下注册全套剧本制作工具。
 * @param ctx - Preset / Agent 作用域上下文。
 */
export function apply(ctx: Context): void {
  for (const tool of buildTavernCreatorTools(ctx)) {
    ctx.effect(() => ctx.tools.register(tool), `tavern-creator-tools: ${tool.name}`)
  }
}

export default { name, inject, apply }
