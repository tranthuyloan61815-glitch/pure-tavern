/**
 * Curated per-scene writing skills and deterministic activation against recent
 * story context. Skills inject concise craft guidance into the tail prompt only
 * when their triggers appear in the scanned history or posture summary.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/writing-skills
 */

import { hasCatastrophicBacktracking } from './regex-engine.ts'
import type { TavernWritingSceneType, TavernWritingSkill } from './types.ts'

/** Inputs for evaluating which writing skills apply to the current scene. */
export interface WritingSkillEvaluationOptions {
  readonly skills: readonly TavernWritingSkill[]
  readonly recentTexts: readonly string[]
  readonly postureSummary?: string | undefined
  readonly scenarioId?: string | undefined
  /** Maximum skills to activate; defaults to 2 and clamps to 0..5. */
  readonly maxActive?: number | undefined
  /** Number of trailing recent texts to scan; defaults to 3. */
  readonly scanMessages?: number | undefined
}

/** Activated skills and the prompt block derived from them. */
export interface WritingSkillEvaluationResult {
  readonly activated: readonly TavernWritingSkill[]
  readonly activatedIds: readonly string[]
  readonly matchedSceneTypes: readonly TavernWritingSceneType[]
  readonly promptBlock: string
  readonly matchedTriggersById?: Readonly<Record<string, readonly string[]>> | undefined
}

/** Create the six built-in writing skills with a shared timestamp. */
export function createBuiltinWritingSkills(now: number = Date.now()): TavernWritingSkill[] {
  return [
    {
      id: 'builtin-dialogue',
      name: '潜台词与心理拉扯对话',
      sceneType: 'dialogue',
      description: '以未说出口的诉求、称谓变化与节奏留白推进对白，避免直白情绪标签。',
      triggers: [
        '对质', '试探', '沉默', '反问', '冷笑', '坦白', '对话', '质问',
        'argue', 'confess', 'interrogate', 'dialogue', 'subtext',
      ],
      instructions: [
        '- 让每句台词承载一个未说出口的诉求：先给回避、停顿或答非所问，再让真意在压力下露出。',
        '- 用具体物件、称谓变化和句式长短暴露关系位差，不直接写「他心里很复杂」。',
        '- 交替使用动作、视线与留白回应台词，避免连续三轮纯对白；不用万能反问句拖时长。',
      ].join('\n'),
      priority: 70,
      enabled: true,
      isBuiltin: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'builtin-combat',
      name: '动作交锋与节奏控制',
      sceneType: 'combat',
      description: '以方位、距离和具体代价组织交锋，让胜负来自选择而非形容词。',
      triggers: [
        '拔剑', '冲刺', '格挡', '反击', '枪声', '鲜血', '战斗', '偷袭', '搏斗',
        'fight', 'attack', 'strike', 'combat', 'ambush', 'blade', 'shoot',
      ],
      instructions: [
        '- 每个交锋回合只写一次有明确意图的动作与一次对手反馈，交代方位、距离和发力点，不堆砌招式名。',
        '- 把后果落在可追踪的代价上：脱力、划伤、失衡、弹药或掩体损耗。',
        '- 用短句推进动作，长句只留给一瞬间的判断；避免「电光火石」「生死一线」等套语。',
      ].join('\n'),
      priority: 85,
      enabled: true,
      isBuiltin: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'builtin-mystery',
      name: '悬疑推理与线索铺陈',
      sceneType: 'mystery',
      description: '让证据互相咬合、推理有据可循，并保留一处尚未解释的异常。',
      triggers: [
        '线索', '尸体', '诡异', '推理', '疑点', '密室', '脚印', '失踪', '真相',
        'mystery', 'clue', 'suspect', 'alibi', 'evidence', 'disappear',
      ],
      instructions: [
        '- 每条线索同时给出可验证细节与一个误导方向，让角色用已有信息排除假设，而非凭直觉断案。',
        '- 让时间线、物品位置与证词互相咬合；关键证据至少提前两次以不起眼的方式出现。',
        '- 收束时只揭露当前能证实的部分，保留一处异常，避免「原来一切都是」式总结。',
      ].join('\n'),
      priority: 80,
      enabled: true,
      isBuiltin: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'builtin-romance',
      name: '暧昧张力与情感细节',
      sceneType: 'romance',
      description: '用可观察的距离变化与感官细节写心动，尊重角色边界与关系阶段。',
      triggers: [
        '心跳', '靠近', '低语', '指尖', '脸红', '拥抱', '吻', '温柔', '暧昧',
        'blush', 'whisper', 'tender', 'brush', 'kiss', 'close',
      ],
      instructions: [
        '- 用可观察的身体反应与距离变化写心动：停顿、替对方挡风、收回的手，不直白宣告爱意。',
        '- 让亲密动作先取得默许或制造犹豫，尊重角色边界与既有关系阶段。',
        '- 以一处感官细节（温度、气息、衣料摩擦）锚定场景，避免「如雷击中」等泛化比喻。',
      ].join('\n'),
      priority: 75,
      enabled: true,
      isBuiltin: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'builtin-atmosphere',
      name: '场景氛围与五感留白',
      sceneType: 'atmosphere',
      description: '以光源、天气与声音层次定调，让环境细节承担叙事功能。',
      triggers: [
        '雨夜', '黄昏', '风声', '烛火', '街道', '酒馆', '雾气', '月光', '氛围',
        'rain', 'tavern', 'fog', 'dusk', 'lantern', 'street', 'moonlight',
      ],
      instructions: [
        '- 先定光源、天气与声音层次，再选两种非视觉感官推进场景，写出可供判断人物站位的空间格局。',
        '- 让环境细节承担叙事功能：气味指向来历、陈旧痕迹指向时间，不做无目的景别罗列。',
        '- 一段铺陈不超过三句，随后交还人物行动；避免「气氛顿时凝重」这类抽象总结。',
      ].join('\n'),
      priority: 60,
      enabled: true,
      isBuiltin: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'builtin-crisis',
      name: '危机爆发与高压抉择',
      sceneType: 'crisis',
      description: '把威胁化为有限资源与明确时限，逼出有代价的选择。',
      triggers: [
        '崩塌', '倒计时', '陷阱', '背叛', '绝境', '爆炸', '围攻', '威胁', '危机',
        'trap', 'betray', 'explosion', 'siege', 'countdown', 'threat',
      ],
      instructions: [
        '- 把威胁具体化为有限资源与明确时限：可损失什么、还剩几次机会、谁被隔开。',
        '- 逼角色在两个都不完美的选项间做选择，写出决定依据与立刻付出的代价。',
        '- 危机升级一次即可，不连续叠加新灾；用局面变化而非惊呼与形容词制造压迫感。',
      ].join('\n'),
      priority: 90,
      enabled: true,
      isBuiltin: true,
      createdAt: now,
      updatedAt: now,
    },
  ]
}

/**
 * Merge persisted writing skills with the built-in catalog.
 *
 * Persisted skills override built-in skills of the same `id` (allowing users
 * to edit or disable defaults) while keeping all untouched built-ins available.
 */
export function mergeWithBuiltinWritingSkills(stored: readonly TavernWritingSkill[]): TavernWritingSkill[] {
  const byId = new Map<string, TavernWritingSkill>()
  for (const builtin of createBuiltinWritingSkills(0)) {
    byId.set(builtin.id, builtin)
  }
  for (const item of stored) {
    byId.set(item.id, item)
  }
  return [...byId.values()].sort((a, b) =>
    b.priority - a.priority
    || b.updatedAt - a.updatedAt
    || a.id.localeCompare(b.id),
  )
}

type TriggerMatcher = (text: string, lowerText: string) => boolean

const MAX_TRIGGER_CACHE_SIZE = 256
const triggerCache = new Map<string, TriggerMatcher | null>()

function cacheSet(key: string, value: TriggerMatcher | null): TriggerMatcher | null {
  if (triggerCache.size >= MAX_TRIGGER_CACHE_SIZE) {
    const oldest = triggerCache.keys().next().value
    if (oldest !== undefined) triggerCache.delete(oldest)
  }
  triggerCache.set(key, value)
  return value
}

/**
 * Compile a plain substring or `/pattern/flags` trigger into a matcher.
 *
 * Regex triggers that cannot compile or fail the backtracking guard return
 * `null` so one malformed trigger never aborts evaluation.
 * @param trigger - Raw trigger string from a writing skill.
 * @returns Matcher, or `null` when the trigger is empty or unsafe.
 */
function compileTrigger(trigger: string): TriggerMatcher | null {
  if (triggerCache.has(trigger)) return triggerCache.get(trigger) ?? null
  const trimmed = trigger.trim()
  if (trimmed === '') return cacheSet(trigger, null)

  if (trimmed.startsWith('/')) {
    const lastSlash = trimmed.lastIndexOf('/')
    if (lastSlash > 0) {
      const pattern = trimmed.slice(1, lastSlash)
      const flags = trimmed.slice(lastSlash + 1).replace(/[^dgimsuvy]/gu, '')
      if (hasCatastrophicBacktracking(pattern)) return cacheSet(trigger, null)
      try {
        const compiled = new RegExp(pattern, flags)
        return cacheSet(trigger, (text) => {
          compiled.lastIndex = 0
          return compiled.test(text)
        })
      } catch {
        // Invalid regex flags or syntax: ignore this trigger only.
        return cacheSet(trigger, null)
      }
    }
  }

  const needle = trimmed.toLowerCase()
  return cacheSet(trigger, (_text, lowerText) => lowerText.includes(needle))
}

/** Evaluate enabled writing skills against the most recent story context. */
export function evaluateWritingSkills(opts: WritingSkillEvaluationOptions): WritingSkillEvaluationResult {
  const requestedMax = opts.maxActive ?? 2
  const maxActive = Number.isFinite(requestedMax)
    ? Math.max(0, Math.min(5, Math.trunc(requestedMax)))
    : 2
  const requestedScan = opts.scanMessages ?? 3
  const scanMessages = Number.isFinite(requestedScan) ? Math.max(0, Math.trunc(requestedScan)) : 3

  const texts = scanMessages === 0 ? [] : opts.recentTexts.slice(-scanMessages)
  const parts: string[] = []
  for (const text of texts) {
    if (text !== '') parts.push(text)
  }
  if (opts.postureSummary !== undefined && opts.postureSummary.trim() !== '') {
    parts.push(opts.postureSummary)
  }
  const corpus = parts.join('\n')
  const lowerCorpus = corpus.toLowerCase()

  const hasScenario = opts.scenarioId !== undefined && opts.scenarioId !== ''
  const scored: { skill: TavernWritingSkill; score: number; hits: number; matchedTriggers: string[] }[] = []

  if (corpus !== '') {
    for (const skill of opts.skills) {
      if (!skill.enabled) continue
      if (skill.scenarioId !== undefined && skill.scenarioId !== '' && skill.scenarioId !== opts.scenarioId) continue
      const matchedTriggers: string[] = []
      for (const trigger of skill.triggers) {
        const matcher = compileTrigger(trigger)
        if (matcher !== null && matcher(corpus, lowerCorpus)) matchedTriggers.push(trigger)
      }
      if (matchedTriggers.length === 0) continue
      const scenarioBonus = hasScenario && skill.scenarioId === opts.scenarioId ? 100 : 0
      scored.push({ skill, score: scenarioBonus + skill.priority, hits: matchedTriggers.length, matchedTriggers })
    }
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score
    if (a.skill.priority !== b.skill.priority) return b.skill.priority - a.skill.priority
    if (a.hits !== b.hits) return b.hits - a.hits
    return a.skill.id < b.skill.id ? -1 : a.skill.id > b.skill.id ? 1 : 0
  })

  const activated = scored.slice(0, maxActive).map(entry => entry.skill)
  const activatedIds = activated.map(skill => skill.id)
  const matchedSceneTypes: TavernWritingSceneType[] = []
  for (const skill of activated) {
    if (!matchedSceneTypes.includes(skill.sceneType)) matchedSceneTypes.push(skill.sceneType)
  }

  const promptBlock = activated.length === 0
    ? ''
    : [
      '[Active Scene Writing Skills]',
      ...activated.map(skill => `### ${skill.name} (${skill.sceneType})\n${skill.instructions.trim()}`),
    ].join('\n\n')

  const matchedTriggersById: Record<string, readonly string[]> = {}
  for (const entry of scored.slice(0, maxActive)) {
    matchedTriggersById[entry.skill.id] = entry.matchedTriggers
  }

  return {
    activated,
    activatedIds,
    matchedSceneTypes,
    promptBlock,
    ...(activated.length > 0 ? { matchedTriggersById } : {}),
  }
}
