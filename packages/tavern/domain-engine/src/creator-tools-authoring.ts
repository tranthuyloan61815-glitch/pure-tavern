/** 角色卡、世界书、正则、剧本正文与写作技巧的创作工具。 */

import type { Context } from '@deepseek-ai/cordis'
import {
  TAVERN_REGEX_PLACEMENT,
  type TavernWorldInfoEntry,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  collectSessionAttachments,
  normalizePosition,
  normalizeSelectiveLogic,
  readAttachmentBuffer,
  stringifyResult,
} from './creator-tools-helpers.ts'
import { applyTavernRegex } from './regex-engine.ts'

interface TavernAuthoringTools {
  readonly upsertCardTool: ToolDefinition
  readonly upsertWorldbookTool: ToolDefinition
  readonly upsertRegexTool: ToolDefinition
  readonly importScriptTool: ToolDefinition
  readonly upsertWritingSkillTool: ToolDefinition
  readonly restoreOriginalTool: ToolDefinition
}

/**
 * 构造写入资产的工具，由创作插件决定它们与发布、诊断工具的注册顺序。
 * @param ctx - 创作预设的上下文，提供资产库与附件读取服务。
 * @returns 按工具名区分的六个写入工具。
 */
export function buildTavernAuthoringTools(ctx: Context): TavernAuthoringTools {
  const assetStore = ctx.tavernAssets.store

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
        description: '角色名（新建角色卡时必填；传入 cardId 原地修改时可省略以沿用原名）。',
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
      const resolvedName = (args.name ?? '').trim() || prevData?.name || '未命名角色'
      const payload = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: resolvedName,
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
        description: '世界书词条对象数组（必须直接传 JSON 数组，不要序列化为字符串）。',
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

  return {
    upsertCardTool,
    upsertWorldbookTool,
    upsertRegexTool,
    importScriptTool,
    upsertWritingSkillTool,
    restoreOriginalTool,
  }
}
