/**
 * Pure Tavern 剧本制作模式 AI 工具插件（`@deepseek-ai/dsh-tavern-domain-engine/creator-tools`）：
 * 仅在 `scenario-creator` Agent Preset 作用域下挂载，赋能 AI 在创作会话中：
 * 1. 查看酒馆已有资产与读取用户上传的参考小说/设定/旧角色卡附件；
 * 2. 创建与迭代修改 V2/V3 角色卡、世界书（含 MVU `[initvar]` 与 `<UpdateVariable>`）、正则规则与分块正文；
 * 3. 一键落盘发布为独立可游玩的侧边栏剧本（Workspace Scenario），关联 `creatorSessionId`。
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/creator-tools
 */

import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import type { Session } from '@deepseek-ai/dsh-session'
import type { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library'
import { parseCharacterCardBuffer } from '@deepseek-ai/dsh-tavern-asset-library/card-parser'
import {
  TAVERN_REGEX_PLACEMENT,
  type TavernWorldInfoEntry,
  type TavernWorldInfoPosition,
  type TavernWorldInfoSelectiveLogic,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { foldSurface, SessionId, tavernMessageProjections } from '@deepseek-ai/dsh-session'
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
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
import { applyTavernRegex } from './regex-engine.ts'
import { mergeWithBuiltinWritingSkills } from './writing-skills.ts'

/** 创作工具运行所需的 Cordis 服务声明（其余可选宿主服务通过 ctx.get 按需读取）。 */
export const inject = ['tools', 'tavernAssets']

/** 插件默认名称。 */
export const name = 'tavern-creator-tools'

const MAX_MATERIAL_READ_CHARS = 32_000
const DEFAULT_MATERIAL_READ_CHARS = 12_000

interface CollectedAttachment {
  readonly kind: 'file' | 'image'
  readonly id: string
  readonly name: string
  readonly mediaType: string
  readonly byteLength: number
  readonly ref: FileAttachmentRef | ImageAttachmentRef
}

function collectSessionAttachments(session: Session | undefined): CollectedAttachment[] {
  if (session === undefined) return []
  // oxlint-disable-next-line typescript/no-deprecated -- 从当前会话历史中提取用户上传的参考文件与角色卡附件
  const events = session.snapshotEvents()
  const byId = new Map<string, CollectedAttachment>()
  for (const ev of events) {
    if (ev.type !== 'user/message') continue
    // A `user/message` event's data is the message itself; only assistant, system,
    // developer, and tool events nest theirs under `data.message`.
    const content = ev.data.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part === null || typeof part !== 'object') continue
      const rec = part as { readonly type?: unknown; readonly attachment?: unknown }
      if (rec.attachment === null || typeof rec.attachment !== 'object') continue
      if (rec.type === 'file') {
        const ref = rec.attachment as FileAttachmentRef
        if (typeof ref.attachmentId === 'string' && !byId.has(ref.attachmentId)) {
          byId.set(ref.attachmentId, {
            kind: 'file',
            id: ref.attachmentId,
            name: ref.name || `${ref.attachmentId}.txt`,
            mediaType: 'application/octet-stream',
            byteLength: ref.bytes,
            ref,
          })
        }
      } else if (rec.type === 'image') {
        const ref = rec.attachment as ImageAttachmentRef
        if (typeof ref.attachmentId === 'string' && !byId.has(ref.attachmentId)) {
          byId.set(ref.attachmentId, {
            kind: 'image',
            id: ref.attachmentId,
            name: ref.name ?? `${ref.attachmentId}.png`,
            mediaType: ref.mediaType,
            byteLength: ref.bytes,
            ref,
          })
        }
      }
    }
  }
  return [...byId.values()]
}

async function readAttachmentBuffer(
  ctx: Context,
  item: CollectedAttachment,
  signal: AbortSignal,
): Promise<Buffer> {
  const attachments = ctx.get('attachments')
  if (attachments === undefined) {
    throw new Error('附件存储服务（attachments）当前不可用')
  }
  if (item.kind === 'file') {
    const chunks: Buffer[] = []
    for await (const chunk of attachments.readFileStream(item.ref as FileAttachmentRef, signal)) {
      chunks.push(Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
  }
  const stored = await attachments.readImage(item.ref as ImageAttachmentRef, signal)
  return Buffer.from(stored.data)
}

function normalizePosition(pos: string | number | undefined): TavernWorldInfoPosition {
  // The only caller reads a tool argument the schema declares as a string.
  /* v8 ignore next -- the tool schema rejects a numeric position */
  if (typeof pos === 'number' && Number.isFinite(pos)) return pos
  if (pos === 'before_char' || pos === 'after_char' || pos === 'before_an' || pos === 'after_an' || pos === 'at_depth') {
    return pos
  }
  if (typeof pos === 'string' && pos.trim() !== '' && Number.isFinite(Number(pos))) {
    return Number(pos)
  }
  return 'after_char'
}

function normalizeSelectiveLogic(logic: number | undefined): TavernWorldInfoSelectiveLogic {
  if (logic === 0 || logic === 1 || logic === 2 || logic === 3) return logic
  return 0
}

function resolveScenariosRoot(ctx: Context, assetStore: TavernAssetStore): string {
  return ctx.get('workspaceController')?.scenariosDirectory
    ?? join(dirname(assetStore.rootDir), 'scenarios')
}

function stringifyResult(data: unknown): string {
  return JSON.stringify(data, null, 2)
}

function resolveSessionId(exec: ToolRunContext): string | undefined {
  return exec.agent?.session.id
}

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

  const upsertCardTool = defineTool({
    name: 'tavern_upsert_character_card',
    description:
      '创建新的 SillyTavern V2 角色卡或基于 cardId 原地迭代修改已有角色卡（修改时会保留原有 PNG 头像与未传字段）。'
      + '开场白（first_mes / alternate_greetings）可包含换行分段与 HTML/CSS 局部状态栏卡片。',
    parameters: {
      cardId: {
        type: 'string',
        description: '可选：传入现有 cardId 表示原地修改（保留头像）；不传则创建新角色卡。',
      },
      name: {
        type: 'string',
        required: true,
        description: '角色名（或剧本核心主持人/主角名）。',
      },
      description: {
        type: 'string',
        description: '角色核心设定、外貌、身份、关系与状态栏输出格式要求。',
      },
      personality: {
        type: 'string',
        description: '性格与行为准则摘要。',
      },
      scenario: {
        type: 'string',
        description: '当前互动情境与开局舞台描述。',
      },
      first_mes: {
        type: 'string',
        description: '主开场白（支持 Markdown 换行分段及局部 HTML/CSS 卡片）。',
      },
      alternate_greetings: {
        type: 'array',
        items: { type: 'string' },
        description: '备用开场白数组。',
      },
      mes_example: {
        type: 'string',
        description: '示范对话片段（<START> ...）。',
      },
      system_prompt: {
        type: 'string',
        description: '角色卡级系统主指令（可选）。',
      },
      post_history_instructions: {
        type: 'string',
        description: '对话历史末尾强化指令 / 作者注释（可选）。',
      },
      creator_notes: {
        type: 'string',
        description: '创作者备注与游玩提示。',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: '标签列表。',
      },
      creator: {
        type: 'string',
        description: '作者署名。',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const existing = args.cardId ? await assetStore.getCard(args.cardId) : null
      if (args.cardId && existing === null) {
        throw new Error(`未找到要修改的角色卡 ${args.cardId}`)
      }
      const prevData = existing?.data
      const payload = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: args.name.trim() || prevData?.name || '未命名角色',
          description: args.description ?? prevData?.description ?? '',
          personality: args.personality ?? prevData?.personality ?? '',
          scenario: args.scenario ?? prevData?.scenario ?? '',
          first_mes: args.first_mes ?? prevData?.first_mes ?? '',
          alternate_greetings: args.alternate_greetings ?? prevData?.alternate_greetings ?? [],
          mes_example: args.mes_example ?? prevData?.mes_example ?? '',
          creator_notes: args.creator_notes ?? prevData?.creator_notes ?? '',
          system_prompt: args.system_prompt ?? prevData?.system_prompt ?? '',
          post_history_instructions: args.post_history_instructions ?? prevData?.post_history_instructions ?? '',
          tags: args.tags ?? prevData?.tags ?? [],
          creator: args.creator ?? prevData?.creator ?? 'Pure Tavern AI Studio',
          character_version: prevData?.character_version ?? '1.0',
          ...(prevData?.character_book !== undefined ? { character_book: prevData.character_book } : {}),
          extensions: prevData?.extensions ?? {},
        },
      }
      const saved = await assetStore.importCardBuffer(
        Buffer.from(JSON.stringify(payload), 'utf8'),
        `${payload.data.name}.json`,
        existing?.cardId,
      )
      return stringifyResult({
        cardId: saved.cardId,
        name: saved.name,
        greetingCount: saved.greetings.length,
        hasAvatar: saved.hasAvatar,
        // The card parser always stores at least one greeting.
        /* v8 ignore next -- a stored card always has a first greeting */
        firstGreetingPreview: (saved.greetings[0] ?? '').slice(0, 180),
      })
    },
  })

  const upsertWorldbookTool = defineTool({
    name: 'tavern_upsert_worldbook',
    description:
      '创建或更新剧本世界书（Lorebook）。词条支持关键词动态触发（constant=false）或常驻注入（constant=true）。'
      + '支持 MVU 变量系统：可在词条正文写 `[initvar]\\n{"hp":100}` 初始化变量，并写 `[mvu_update]` 规则教导游玩 AI 在每轮末尾输出 `<UpdateVariable>` 更新变量。',
    parameters: {
      bookId: {
        type: 'string',
        description: '可选：传入已有世界书 ID 做修改；省略则新建。',
      },
      name: {
        type: 'string',
        required: true,
        description: '世界书名称。',
      },
      description: {
        type: 'string',
        description: '世界书简介。',
      },
      enabled: {
        type: 'boolean',
        description: '是否作为全局兜底启用；若仅绑定给特定剧本，建议设为 false 并在 publish 时填入 worldInfoIds。',
      },
      mode: {
        type: 'string',
        enum: ['replace', 'merge'],
        description: '更新已有世界书时 replace 覆盖词条列表（默认），merge 按 id/comment 合并追加词条。',
      },
      entries: {
        type: 'array',
        required: true,
        description: '世界书词条列表。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', description: '可选词条 ID。' },
            comment: { type: 'string', required: true, description: '词条标题/备注。' },
            keys: { type: 'array', items: { type: 'string' }, description: '主触发关键词列表（常驻词条可传空数组）。' },
            secondaryKeys: { type: 'array', items: { type: 'string' }, description: '次要筛选关键词列表。' },
            content: { type: 'string', required: true, description: '词条注入文本，支持 [initvar] 与 [mvu_update]。' },
            enabled: { type: 'boolean', description: '是否启用该词条，默认 true。' },
            constant: { type: 'boolean', description: '是否常驻注入（无视关键词），默认 false。' },
            selective: { type: 'boolean', description: '是否启用次要关键词逻辑，默认 false。' },
            selectiveLogic: { type: 'number', description: '0=AND_ANY, 1=NOT_ALL, 2=NOT_ANY, 3=AND_ALL。' },
            position: { type: 'string', description: 'before_char | after_char | before_an | after_an | at_depth' },
            depth: { type: 'number', description: 'at_depth 深度，默认 4。' },
            order: { type: 'number', description: '排序权重，默认 100。' },
            role: { type: 'string', enum: ['system', 'user', 'assistant'], description: '注入消息角色，默认 system。' },
          },
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const existing = args.bookId
        ? (await assetStore.listWorldBooks()).find(b => b.id === args.bookId)
        : undefined
      const normalizedIncoming: TavernWorldInfoEntry[] = args.entries.map((entry, idx) => ({
        id: entry.id?.trim() || existing?.entries.find(e => e.comment === entry.comment)?.id || `wi-${Date.now()}-${idx}`,
        comment: entry.comment,
        keys: [...(entry.keys ?? [])],
        secondaryKeys: [...(entry.secondaryKeys ?? [])],
        content: entry.content,
        enabled: entry.enabled ?? true,
        constant: entry.constant ?? false,
        selective: entry.selective ?? false,
        selectiveLogic: normalizeSelectiveLogic(entry.selectiveLogic),
        order: entry.order ?? 100 + idx,
        depth: entry.depth ?? 4,
        position: normalizePosition(entry.position),
        role: entry.role ?? 'system',
        probability: 100,
      }))

      let finalEntries = normalizedIncoming
      if (existing !== undefined && args.mode === 'merge') {
        const merged = [...existing.entries]
        for (const item of normalizedIncoming) {
          const idx = merged.findIndex(e => e.id === item.id || e.comment === item.comment)
          if (idx >= 0) merged[idx] = item
          else merged.push(item)
        }
        finalEntries = merged
      }

      const saved = await assetStore.upsertWorldBook({
        ...(args.bookId ? { id: args.bookId } : {}),
        name: args.name.trim(),
        ...(args.description !== undefined ? { description: args.description } : {}),
        enabled: args.enabled ?? existing?.enabled ?? false,
        entries: finalEntries,
      })
      return stringifyResult({
        bookId: saved.id,
        name: saved.name,
        enabled: saved.enabled,
        entryCount: saved.entries.length,
        entries: saved.entries.map(e => ({ id: e.id, comment: e.comment, constant: e.constant, keys: e.keys })),
      })
    },
  })

  const upsertRegexTool = defineTool({
    name: 'tavern_upsert_regex',
    description:
      '创建或更新酒馆正则脚本，用于在渲染阶段把标签（如 `<status>...</status>`）转换为美观的 HTML/CSS 状态栏卡片，或过滤多余 XML 标签。'
      + '可传入 `testSample` 立即测试替换预览。',
    parameters: {
      ruleId: { type: 'string', description: '可选：传入已有 ruleId 做修改；省略则新建。' },
      scriptName: { type: 'string', required: true, description: '正则规则名称。' },
      findRegex: { type: 'string', required: true, description: '正则式，例如 `/<status>([\\s\\S]*?)<\\/status>/gi` 或纯正则文本。' },
      replaceString: { type: 'string', required: true, description: '替换模板文本（支持 `$1`、HTML 及作用域化 `<style>`）。' },
      placement: {
        type: 'array',
        items: { type: 'number' },
        description: '生效时机枚举数组：0=Markdown展示(已废弃), 1=用户输入, 2=AI输出(默认), 3=斜杠命令, 5=世界书, 6=推理。',
      },
      trimStrings: { type: 'array', items: { type: 'string' }, description: '捕获组需裁掉的多余前缀/后缀字符列表。' },
      markdownOnly: { type: 'boolean', description: '是否仅用于界面展示而不污染记忆历史，默认 true。' },
      promptOnly: { type: 'boolean', description: '是否仅作用于 Prompt，默认 false。' },
      disabled: { type: 'boolean', description: '是否禁用，默认 false。' },
      cardId: { type: 'string', description: '可选：绑定给某张角色卡。' },
      testSample: { type: 'string', description: '可选：传入一段示例文本，立即返回替换后的预览文本便于校验。' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const saved = await assetStore.upsertRegexRule({
        ...(args.ruleId ? { id: args.ruleId } : {}),
        scriptName: args.scriptName.trim(),
        findRegex: args.findRegex,
        replaceString: args.replaceString,
        trimStrings: [...(args.trimStrings ?? [])],
        placement: args.placement && args.placement.length > 0 ? args.placement : [TAVERN_REGEX_PLACEMENT.AI_OUTPUT],
        disabled: args.disabled ?? false,
        markdownOnly: args.markdownOnly ?? true,
        promptOnly: args.promptOnly ?? false,
        ...(args.cardId ? { cardId: args.cardId } : {}),
      })
      const preview = args.testSample !== undefined
        ? applyTavernRegex({
          text: args.testSample,
          rules: [saved],
          // `saved` is this call's own write, whose placement the ternary above
          // guarantees is non-empty; a hand-edited file is never read here.
          /* v8 ignore next -- the placement this call just wrote is never empty */
          placement: saved.placement[0] ?? TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
          markdownOnly: true,
        })
        : undefined
      return stringifyResult({
        ruleId: saved.id,
        scriptName: saved.scriptName,
        placement: saved.placement,
        ...(preview !== undefined ? { previewOutput: preview } : {}),
      })
    },
  })

  const importScriptTool = defineTool({
    name: 'tavern_import_story_script',
    description:
      '将长篇剧本大纲、分幕设定或参考小说全文按 10 块切分并入库。可直接传入 `rawText`，也可直接传用户在会话中上传的文件附件 `sourceAttachmentId` 实现无损极速切块。',
    parameters: {
      scriptId: { type: 'string', description: '可选：更新已有分块剧本 ID。' },
      title: { type: 'string', required: true, description: '长篇剧本正文的标题。' },
      rawText: { type: 'string', description: '长篇正文全文（与 sourceAttachmentId 二选一）。' },
      sourceAttachmentId: { type: 'string', description: '直接读取会话上传文件附件的 ID 进行全文切块，免去重复生成。' },
      boundCardId: { type: 'string', description: '可选：关联绑定的角色卡 ID。' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      let rawText = args.rawText ?? ''
      if (rawText.trim() === '' && args.sourceAttachmentId) {
        const items = collectSessionAttachments(exec.agent?.session)
        const target = items.find(item => item.id === args.sourceAttachmentId)
        if (target === undefined) throw new Error(`未找到附件 ${args.sourceAttachmentId}`)
        const buf = await readAttachmentBuffer(ctx, target, exec.signal)
        rawText = buf.toString('utf8').replace(/^\uFEFF/, '')
      }
      if (rawText.trim() === '') {
        throw new Error('请提供 rawText 或有效文本附件 sourceAttachmentId')
      }
      const saved = await assetStore.importScript({
        ...(args.scriptId ? { id: args.scriptId } : {}),
        title: args.title.trim(),
        rawText,
        ...(args.boundCardId ? { boundCardId: args.boundCardId } : {}),
      })
      return stringifyResult({
        scriptId: saved.id,
        title: saved.title,
        totalChunks: saved.chunks.length,
        boundCardId: saved.boundCardId ?? null,
      })
    },
  })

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

  const restoreOriginalTool = defineTool({
    name: 'tavern_restore_card_original',
    description: '将指定角色卡恢复为首次导入时保留的不可变原版快照（会还原设定、开场白、内置世界书与正则）。',
    parameters: {
      cardId: { type: 'string', description: '目标角色卡 ID', required: true },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const restored = await ctx.tavernAssets.store.restoreCardOriginal(args.cardId)
      if (restored === null) {
        return stringifyResult({ restored: false, error: '未找到该角色卡的原版快照' })
      }
      return stringifyResult({ restored: true, cardId: restored.cardId, name: restored.name })
    },
  })

  const upsertWritingSkillTool = defineTool({
    name: 'tavern_upsert_writing_skill',
    description: '创建或更新按场景触发的写作技巧（含触发词、注入提示词、优先级与剧本绑定范围），用于迭代角色扮演的文风指导。',
    parameters: {
      id: {
        type: 'string',
        description: '可选：传入已有写作技巧 ID 做修改；省略则新建。',
      },
      name: {
        type: 'string',
        required: true,
        description: '写作技巧名称。',
      },
      sceneType: {
        type: 'string',
        enum: ['dialogue', 'combat', 'mystery', 'romance', 'atmosphere', 'crisis', 'custom'],
        description: '场景类型，默认 custom。',
      },
      description: {
        type: 'string',
        description: '写作技巧简介。',
      },
      triggers: {
        type: 'array',
        items: { type: 'string' },
        description: '触发关键词或 /regex/ 表达式列表，命中近期正文时激活该技巧。',
      },
      instructions: {
        type: 'string',
        required: true,
        description: '激活后注入尾部提示词的写作指导正文。',
      },
      priority: {
        type: 'number',
        description: '激活优先级，数值越大越优先。',
      },
      enabled: {
        type: 'boolean',
        description: '是否启用该技巧，默认 true。',
      },
      scenarioId: {
        type: 'string',
        description: '限定生效的剧本 ID；省略则对所有剧本生效。',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const name = args.name.trim()
      const instructions = args.instructions.trim()
      if (!name || !instructions) {
        throw new Error('写作技巧的 name 与 instructions 不能为空')
      }
      const skill = await assetStore.upsertWritingSkill({
        ...(args.id ? { id: args.id } : {}),
        name,
        instructions,
        ...(args.sceneType !== undefined ? { sceneType: args.sceneType } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.triggers !== undefined ? { triggers: args.triggers } : {}),
        ...(args.priority !== undefined ? { priority: args.priority } : {}),
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
        ...(args.scenarioId !== undefined ? { scenarioId: args.scenarioId } : {}),
      })
      return stringifyResult({ skill })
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
