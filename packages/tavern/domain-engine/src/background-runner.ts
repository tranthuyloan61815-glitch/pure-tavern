/**
 * 轻量级纯酒馆后台任务 Runner：
 * - 行动候选项生成（自由游玩 4 行动 + 1 场景变化；剧本模式 1 主线推荐 + 2 延伸），支持带意见重抽。
 * - 后台 MVU 变量结算 + 人物姿势（Posture）总结，独立于正文提交，失败可单独重试。
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/background-runner
 */

import type { Context } from '@deepseek-ai/cordis'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { foldSurface, SessionSeq, tavernMessageProjections, type Session } from '@deepseek-ai/dsh-session'
import type {
  TavernAssetStore,
  TavernCastMember,
  TavernCastState,
  TavernWorldInfoEntry,
} from '@deepseek-ai/dsh-tavern-asset-library'
import { applyCastIncrementalPatch, type TavernCastIncrementalPatch } from './cast-profile.ts'
import { DEFAULT_TAVERN_CONFIG, type ResolvedConfig } from './config.ts'
import {
  applyMvuCommands,
  extractMvuUpdateRules,
  formatMvuChangesForEvent,
  parseInlineMvuCommands,
  stripMvuProtocolBlocks,
} from './mvu-engine.ts'
import { classifyAssistantFloorResponse } from './response-classifier.ts'
import {
  computeNextMvuCommit,
  findActiveCardBinding,
  findLatestAssistantFloor,
  indexEventsBySeq,
  isVisibleUserFloorSource,
  resolveFoldedFloorMessage,
  resolveScenarioForSession,
  resolveSessionGuides,
  resolveSessionSettings,
  resolveSessionTavernAssets,
  resolveSessionUserName,
} from './prompt-assembler.ts'
import type {
  TavernCandidateItem,
  TavernChapterSummaryResult,
  TavernPostureCharacter,
} from './types.ts'

function extractMessageText(blocks: readonly { readonly type: string; readonly text?: string }[]): string {
  return blocks.map(b => b.type === 'text' && typeof b.text === 'string' ? b.text : '').join('')
}

function parseJsonObjectLoose(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced?.[1]?.trim() ?? trimmed
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace < 0 || lastBrace <= firstBrace) return null
  try {
    const parsed: unknown = JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
    // A span between two braces is an object in every reply this reads; a JSON
    // array there would have to be produced by a model that answered with one.
    /* v8 ignore next -- the brace span of a reply parses to an object */
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    // A model reply that is not JSON at all is an ordinary outcome: the caller
    // falls back rather than failing the background task.
    return null
  }
}

async function runBackgroundLlm(
  ctx: Context,
  session: Session,
  config: ResolvedConfig,
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
): Promise<string> {
  // oxlint-disable-next-line typescript/no-deprecated -- 读取后台模型配置
  const settings = resolveSessionSettings(session.snapshotEvents())
  const selection = settings.backgroundModel
    ?? ctx.get('agents')?.get(session.id)?.model.current()
    ?? ctx.get('agentDefaultModel')?.currentSelection()
  if (selection === undefined || !selection.provider || !selection.model) {
    throw new Error('NO_DEFAULT_MODEL: 请先在模型设置中选择默认模型或配置后台模型。')
  }
  const llm = ctx.get('llm')
  if (llm === undefined) {
    throw new Error('NO_LLM_SERVICE: 后台模型服务尚未就绪。')
  }
  let text = ''
  for await (const chunk of llm.stream({
    provider: selection.provider,
    model: selection.model,
    messages: [
      createSystemMessage(systemPrompt),
      createUserMessage({ content: [{ type: 'text', text: userPrompt }], source: { kind: 'user' } }),
    ],
    maxTokens: config.backgroundSampling.maxTokens,
    temperature: config.backgroundSampling.temperature,
    // The prescreen is the only caller that passes a signal; the settlement and
    // candidate calls run without one and rely on `stop()` instead.
    /* v8 ignore next 3 -- only the prescreen passes a signal */
    ...(signal !== undefined ? { signal } : {}),
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  return text.trim()
}

function buildRecentTranscriptSnippet(session: Session, config: ResolvedConfig): string {
  // oxlint-disable-next-line typescript/no-deprecated -- 提取最近几轮正文供后台任务参考
  const events = session.snapshotEvents()
  const eventBySeq = indexEventsBySeq(events)
  const folded = foldSurface(events, [...tavernMessageProjections])
  const recentSeqs = folded.nodes.slice(-config.backgroundRecentMessages)
  const lines: string[] = []
  for (const seq of recentSeqs) {
    const msg = resolveFoldedFloorMessage(events, folded, seq, eventBySeq)
    if (msg === undefined || (msg.role !== 'user' && msg.role !== 'assistant')) continue
    const txt = extractMessageText(msg.content).trim()
    if (!txt) continue
    lines.push(`[${msg.role === 'user' ? 'Player' : 'Story'}]: ${txt.slice(0, config.backgroundMessageChars)}`)
  }
  return lines.join('\n\n')
}

function isFloorTargetStillCurrent(
  session: Session,
  targetSeq: SessionSeq,
  swipeIndex?: number,
): boolean {
  // oxlint-disable-next-line typescript/no-deprecated -- 落盘前复核目标楼层是否已被回溯或切换版本
  const latestEvents = session.snapshotEvents()
  const latestFloor = findLatestAssistantFloor(latestEvents)
  // A greeting at seq 0 is a real floor, so a zero target is reachable.
  if (targetSeq === 0) return latestFloor === null
  if (latestFloor === null || latestFloor.targetSeq !== targetSeq) return false
  if (swipeIndex !== undefined && latestFloor.swipeIndex !== swipeIndex) return false
  return true
}

function normalizeCastName(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ')
}

function buildCastUpdateGuidance(cast: readonly TavernCastMember[]): string {
  const catalog = cast.map(member => ({
    name: member.name,
    ...(member.aliases.length > 0 ? { aliases: member.aliases } : {}),
  }))
  return [
    '本局已追踪人物（仅可更新以下人物，禁止新增未登记的路人档案）：',
    JSON.stringify(catalog),
    '如本轮剧情推进了人物状态，可额外返回可选字段 "castUpdates"：',
    '[{"name":"...","presentInScene":true,"relationshipStage":"...","currentState":{"mood":"...","location":"...","outfitOverride":"...","condition":"..."},"milestone":"...","revealSecret":"..."}]',
    'name 必须是上述人物姓名或别名之一；无变化时可省略 castUpdates 或返回空数组。',
  ].join('\n')
}

function parseCastState(raw: unknown): TavernCastState | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const state: { -readonly [K in keyof TavernCastState]?: string } = {}
  for (const key of ['mood', 'location', 'outfitOverride', 'condition'] as const) {
    const value = rec[key]
    if (typeof value === 'string' && value.trim() !== '') state[key] = value.trim()
  }
  return Object.keys(state).length > 0 ? state : undefined
}

function buildCastPatch(
  item: Record<string, unknown>,
  member: TavernCastMember,
  floor: number | undefined,
): TavernCastIncrementalPatch {
  const patch: {
    presentInScene?: boolean | undefined
    relationshipStage?: string | undefined
    currentState?: TavernCastState | undefined
    addMilestones?: { floor?: number | undefined; summary: string }[] | undefined
    upsertSecrets?: { text: string; revealed: boolean }[] | undefined
  } = {}
  if (typeof item['presentInScene'] === 'boolean') patch.presentInScene = item['presentInScene']
  if (typeof item['relationshipStage'] === 'string' && item['relationshipStage'].trim() !== '') {
    patch.relationshipStage = item['relationshipStage'].trim()
  }
  const currentState = parseCastState(item['currentState'])
  if (currentState !== undefined) patch.currentState = currentState
  const milestone = typeof item['milestone'] === 'string' ? item['milestone'].trim() : ''
  if (milestone !== '') {
    patch.addMilestones = [{ ...(floor !== undefined ? { floor } : {}), summary: milestone }]
  }
  const secret = typeof item['revealSecret'] === 'string' ? item['revealSecret'].trim() : ''
  if (secret !== '') {
    const existing = (member.secrets ?? []).find(s => normalizeCastName(s.text) === normalizeCastName(secret))
    patch.upsertSecrets = [{
      ...(existing !== undefined ? { id: existing.id } : {}),
      text: secret,
      revealed: true,
    }]
  }
  return patch
}

function collectVisibleStoryFloors(
  session: Session,
): readonly { readonly seq: number; readonly text: string }[] {
  // oxlint-disable-next-line typescript/no-deprecated -- 统计可见故事楼层供章节摘要与增量里程碑编号
  const events = session.snapshotEvents()
  const eventBySeq = indexEventsBySeq(events)
  const folded = foldSurface(events, [...tavernMessageProjections])
  const floors: { seq: number; text: string }[] = []
  for (const seq of folded.nodes) {
    const msg = resolveFoldedFloorMessage(events, folded, seq, eventBySeq)
    if (msg === undefined) continue
    if (msg.role !== 'assistant' && !(msg.role === 'user' && isVisibleUserFloorSource(msg.source.kind))) continue
    const rawText = extractMessageText(msg.content)
    const text = (msg.role === 'assistant' ? stripMvuProtocolBlocks(rawText) : rawText).trim()
    if (text === '') continue
    floors.push({ seq: Number(seq), text })
  }
  return floors
}

export class TavernBackgroundRunner {
  private readonly chains = new Map<string, Promise<void>>()
  private readonly settlementPromises = new Map<string, Promise<void>>()
  private readonly controllers = new Set<AbortController>()
  private stopped = false

  constructor(
    private readonly ctx: Context,
    private readonly assetStore: TavernAssetStore,
    private readonly config: ResolvedConfig = DEFAULT_TAVERN_CONFIG,
  ) {}

  /**
   * Abort every in-flight background model call and refuse new work.
   *
   * The service calls this from its disposal effect so a plugin unload or HMR
   * reload does not leave background chains running against a disposed context.
   */
  stop(): void {
    this.stopped = true
    for (const controller of [...this.controllers]) {
      controller.abort()
    }
    this.controllers.clear()
    this.chains.clear()
    this.settlementPromises.clear()
  }

  /** Run one background model call under a controller tracked for {@link stop}. */
  private async callBackgroundLlm(
    session: Session,
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const controller = new AbortController()
    this.controllers.add(controller)
    const onOuterAbort = (): void => { controller.abort() }
    signal?.addEventListener('abort', onOuterAbort, { once: true })
    try {
      return await runBackgroundLlm(this.ctx, session, this.config, systemPrompt, userPrompt, controller.signal)
    } finally {
      signal?.removeEventListener('abort', onOuterAbort)
      this.controllers.delete(controller)
    }
  }

  /** 等待当前会话正在运行的后台场记/MVU结算完成（受超时保护，失败不阻塞前台）。 */
  async waitForSettlement(sessionId: string): Promise<void> {
    const pending = this.settlementPromises.get(sessionId)
    if (pending === undefined) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        // The task's own rejection is already reported in its status event, so the
        // wait only needs the settlement to finish.
        pending.catch(() => {}),
        new Promise<void>((resolve) => {
          // Every step awaits this race, so a timer left behind would hold one
          // handle per step until it fired on its own.
          timer = setTimeout(resolve, this.config.settlementWaitMs)
        }),
      ])
    } finally {
      // The race always arms the timer before this runs.
      /* v8 ignore next -- the timer is armed by the race above */
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * 超大世界书轻量后台预筛：当候选非系统常驻条目过多时，由后台模型精选最相关条目 ID（超时无缝降级）。
   */
  async prescreenWorldInfo(
    session: Session,
    entries: readonly TavernWorldInfoEntry[],
    recentTexts: readonly string[],
  ): Promise<readonly string[] | null> {
    const nonConstant = entries.filter(e => e.enabled && !e.constant && e.content.trim() !== '')
    if (nonConstant.length <= this.config.prescreenThreshold) return null
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, this.config.prescreenTimeoutMs)
    try {
      const catalog = nonConstant.slice(0, this.config.prescreenCatalogLimit).map(e => ({
        id: e.id,
        keys: e.keys.slice(0, this.config.prescreenKeysPerEntry),
        snippet: e.content.slice(0, this.config.prescreenSnippetChars),
      }))
      const sys = `你是世界书预筛助手。根据最近对话筛选最相关的最多 ${String(this.config.prescreenThreshold)} 条世界书 ID，只输出 JSON：{"ids":["id1","id2"]}`
      const usr = `最近剧情:\n${recentTexts.slice(-this.config.prescreenRecentMessages).join('\n').slice(0, this.config.prescreenHistoryChars)}\n\n候选:\n${JSON.stringify(catalog)}`
      // Aborting on timeout stops the underlying stream, so a slow prescreen no
      // longer keeps consuming tokens after the foreground has degraded.
      const raw = await this.callBackgroundLlm(session, sys, usr, controller.signal)
      const parsed = parseJsonObjectLoose(raw)
      const ids = Array.isArray(parsed?.['ids'])
        ? parsed['ids'].filter((id): id is string => typeof id === 'string' && id.trim() !== '')
        : []
      return ids.length > 0 ? ids : null
    } catch {
      // The prescreen is an optimization: a failed or timed-out call degrades to
      // activating every candidate, which is what the foreground already does.
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  private enqueue(sessionId: string, work: () => Promise<void>): Promise<void> {
    if (this.stopped) return Promise.resolve()
    const prev = this.chains.get(sessionId) ?? Promise.resolve()
    // The queue keeps running after stop() clears the map, so each queued item
    // re-checks: work already waiting must not append to a disposed session.
    const guarded = async (): Promise<void> => {
      if (this.stopped) return
      await work()
    }
    const next = prev.then(guarded, guarded).finally(() => {
      if (this.chains.get(sessionId) === next) {
        this.chains.delete(sessionId)
      }
    })
    this.chains.set(sessionId, next)
    return next
  }

  /** 在后台生成下一轮行动候选项与场景变化建议。 */
  async generateCandidates(
    session: Session,
    options: { readonly guidance?: string | undefined } = {},
  ): Promise<readonly TavernCandidateItem[]> {
    let result: readonly TavernCandidateItem[] = []
    await this.enqueue(session.id, async () => {
      // oxlint-disable-next-line typescript/no-deprecated -- 读取最新楼层、绑卡与 Guide
      const events = session.snapshotEvents()
      const latestFloor = findLatestAssistantFloor(events)
      const targetSeq = latestFloor?.targetSeq ?? events.at(-1)?.seq ?? SessionSeq(0)
      const bound = findActiveCardBinding(events)
      const scenario = await resolveScenarioForSession(this.ctx.get('workspaceRegistry')?.list(), session, this.assetStore)
      if (bound === undefined && scenario === null) return

      session.append('tavern/background-status', {
        targetSeq,
        task: 'candidates',
        status: 'running',
        updatedAt: Date.now(),
      })

      try {
        const transcript = buildRecentTranscriptSnippet(session, this.config)
        if (!transcript) {
          session.append('tavern/background-status', {
            targetSeq,
            task: 'candidates',
            status: 'done',
            updatedAt: Date.now(),
          })
          return
        }
        const guides = resolveSessionGuides(events, true)
        const userName = resolveSessionUserName(events)
        const hasCardScript = Boolean(bound?.data.cardId && await this.assetStore.getScriptForCard(bound.data.cardId))
        const isScenarioBound = scenario !== null || hasCardScript
        const guidanceText = options.guidance?.trim() ?? ''

        const sysPrompt = [
          '你是纯酒馆后台行动策划助手。只输出合法 JSON，不要输出多余解释或 Markdown 前后缀。',
          isScenarioBound
            ? '当前处于剧本推进模式，请返回 {"candidates":[{"kind":"action","text":"..."}]}：第1条为紧扣剧本当前推进方向的推荐行动，再附2条自由探索/偏离行动（共3条），每条15-45字，第二/第一人称简洁自然。'
            : '请返回 {"candidates":[{"kind":"action","text":"..."}]}：包含4条不同风格的玩家行动/对白建议（kind="action"）和1条自然的环境/事件变化建议（kind="scene"），共5条，每条15-45字。',
        ].join('\n')

        const userPrompt = [
          `玩家称呼: ${userName}`,
          guides.length > 0 ? `本局持续 Guide:\n${guides.map(g => `- ${g.text}`).join('\n')}` : '',
          guidanceText ? `玩家本轮候选项调整意见:\n${guidanceText}` : '',
          `最近剧情:\n${transcript}`,
        ].filter(Boolean).join('\n\n')

        const raw = await this.callBackgroundLlm(session, sysPrompt, userPrompt)
        const candClass = classifyAssistantFloorResponse(raw)
        if (candClass.kind === 'upstream_blocked') {
          throw new Error(`UPSTREAM_CONTENT_BLOCKED: 上游模型渠道拦截了后台候选项请求（${candClass.reason ?? 'POLICY'}）`)
        }
        const parsed = parseJsonObjectLoose(raw)
        const rawList = Array.isArray(parsed?.['candidates']) ? parsed['candidates'] : []
        const candidates: TavernCandidateItem[] = rawList
          .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
          .map((item, idx) => ({
            id: `cand-${Date.now()}-${idx}`,
            kind: item['kind'] === 'scene' ? 'scene' as const : 'action' as const,
            text: typeof item['text'] === 'string' ? item['text'].trim() : '',
          }))
          .filter(item => item.text !== '')
          .slice(0, this.config.candidateLimit)

        if (candidates.length === 0) {
          throw new Error('后台未能解析出有效候选项 JSON')
        }
        if (!isFloorTargetStillCurrent(session, targetSeq)) {
          session.append('tavern/background-status', {
            targetSeq,
            task: 'candidates',
            status: 'done',
            updatedAt: Date.now(),
          })
          return
        }
        result = candidates
        session.append('tavern/candidates-ready', {
          targetSeq,
          candidates: [...candidates],
          ...(guidanceText ? { guidance: guidanceText } : {}),
          updatedAt: Date.now(),
        })
        session.append('tavern/background-status', {
          targetSeq,
          task: 'candidates',
          status: 'done',
          updatedAt: Date.now(),
        })
      } catch (error: unknown) {
        session.append('tavern/background-status', {
          targetSeq,
          task: 'candidates',
          status: 'failed',
          // The llm runtime normalizes every adapter throw into a HarnessError.
          /* v8 ignore next -- the runtime hands the caller an Error */
          error: error instanceof Error ? error.message : String(error),
          updatedAt: Date.now(),
        })
        throw error
      }
    })
    return result
  }

  /** 根据已提交正文执行后台人物姿势总结与 MVU 补充结算（不破坏已生成正文）。 */
  async runSettlement(
    session: Session,
    explicitTargetSeq?: SessionSeq,
    explicitSwipeIndex?: number,
  ): Promise<void> {
    const task = this.enqueue(session.id, async () => {
      // oxlint-disable-next-line typescript/no-deprecated -- 读取最新楼层及世界书规则
      const events = session.snapshotEvents()
      const floor = findLatestAssistantFloor(events)
      const targetSeq = explicitTargetSeq ?? floor?.targetSeq
      if (targetSeq === undefined || floor === null || !floor.text.trim()) return
      const swipeIndex = explicitSwipeIndex ?? floor.swipeIndex

      const bound = findActiveCardBinding(events)
      const scenario = await resolveScenarioForSession(this.ctx.get('workspaceRegistry')?.list(), session, this.assetStore)
      if (bound === undefined && scenario === null) return

      session.append('tavern/background-status', {
        targetSeq,
        task: 'settlement',
        status: 'running',
        updatedAt: Date.now(),
      })

      try {
        const assets = await resolveSessionTavernAssets(events, this.assetStore, scenario)
        const mvuRules = extractMvuUpdateRules(assets.mergedWorldEntries)
        const alreadyCommittedThisFloor = events.some(
          e => e.type === 'tavern/state-committed' && e.data.targetSeq === targetSeq && e.data.swipeIndex === swipeIndex,
        )
        const existingCast = this.config.autoCastSettlement
          ? await this.assetStore.listCast(session.id)
          : []

        const sysPrompt = [
          '你是纯酒馆后台场记与状态结算器。只输出合法 JSON：',
          '{"posture":{"summary":"一句概括当前在场人物位置/姿势/状态","characters":[{"name":"角色名","location":"位置","posture":"当前动作与姿势","outfit":"当前衣着"}]},"mvuScript":"可选的<UpdateVariable>...</UpdateVariable>变更指令"}',
          '你没有任何可调用的工具；不要调用 mvu_submit_update 或其他工具。所有变量更新必须写进 JSON 的 mvuScript 字段字符串，格式为 <UpdateVariable>_.set("路径", 值)</UpdateVariable>（也支持 _.add / _.assign / _.insert / _.remove / _.unset 或 JSON 数组形式的 {"op":"set","path":"路径","value":值}）。',
          '变量路径相对于变量根（不要写 stat_data. 前缀）；规则或卡片里所述"用 mvu_submit_update 提交 / operations"一律改写为本字段里的 mvuScript 指令；无变化时 mvuScript 留空字符串。',
          // A world book that declares `[mvu_update]` rules and a floor that has
          // not committed yet is the only shape that asks for variable updates.
          mvuRules && !alreadyCommittedThisFloor
            ? `请同时根据以下规则生成本轮变量更新（规则中的提交工具名不适用本系统，按上面的 mvuScript 格式输出；若无变化则 mvuScript 留空）：\n${mvuRules}`
            : '本轮无需重复输出 mvuScript（留空字符串即可），仅总结在场人物姿势 posture。',
          ...(this.config.autoCastSettlement && existingCast.length > 0
            ? [buildCastUpdateGuidance(existingCast)]
            : []),
        ].join('\n')

        const userPrompt = `最新正文:\n${floor.text.slice(0, this.config.settlementFloorChars)}`
        const raw = await this.callBackgroundLlm(session, sysPrompt, userPrompt)
        const settleClass = classifyAssistantFloorResponse(raw)
        if (settleClass.kind === 'upstream_blocked') {
          throw new Error(`UPSTREAM_CONTENT_BLOCKED: 上游模型渠道拦截了后台结算请求（${settleClass.reason ?? 'POLICY'}）`)
        }
        if (!isFloorTargetStillCurrent(session, targetSeq, swipeIndex)) {
          session.append('tavern/background-status', {
            targetSeq,
            task: 'settlement',
            status: 'done',
            updatedAt: Date.now(),
          })
          return
        }
        const parsed = parseJsonObjectLoose(raw)

        const postureObj = parsed?.['posture']
        if (postureObj !== null && typeof postureObj === 'object' && !Array.isArray(postureObj)) {
          const pRec = postureObj as Record<string, unknown>
          const summary = typeof pRec['summary'] === 'string' ? pRec['summary'].trim() : ''
          const rawChars = Array.isArray(pRec['characters']) ? pRec['characters'] : []
          const characters: TavernPostureCharacter[] = rawChars
            .filter((c): c is Record<string, unknown> => c !== null && typeof c === 'object')
            .map(c => ({
              name: typeof c['name'] === 'string' ? c['name'].trim() : '',
              ...(typeof c['location'] === 'string' && c['location'].trim() ? { location: c['location'].trim() } : {}),
              posture: typeof c['posture'] === 'string' ? c['posture'].trim() : '',
              ...(typeof c['outfit'] === 'string' && c['outfit'].trim() ? { outfit: c['outfit'].trim() } : {}),
            }))
            .filter(c => c.name !== '' && c.posture !== '')

          if (summary || characters.length > 0) {
            session.append('tavern/posture-updated', {
              targetSeq,
              summary: summary || characters.map(c => `${c.name}: ${c.posture}`).join('；'),
              characters: characters.map(c => ({
                name: c.name,
                posture: c.posture,
                ...(c.location !== undefined ? { location: c.location } : {}),
                ...(c.outfit !== undefined ? { outfit: c.outfit } : {}),
              })),
              updatedAt: Date.now(),
            })
          }
        }

        const mvuScript = typeof parsed?.['mvuScript'] === 'string' ? parsed['mvuScript'] : ''
        if (mvuScript && !alreadyCommittedThisFloor) {
          const cmds = parseInlineMvuCommands(mvuScript)
          if (cmds.length > 0) {
            // Re-read immediately before committing: the foreground turn-stopping hook
            // or an HTTP manual override can commit for this floor while the model was
            // generating, and the task-start snapshot would not see it.
            // oxlint-disable-next-line typescript/no-deprecated -- 落盘前复核本楼层是否已被前台或手动提交
            const freshEvents = session.snapshotEvents()
            const committedMeanwhile = freshEvents.some(
              e => e.type === 'tavern/state-committed'
                && e.data.targetSeq === targetSeq
                && e.data.swipeIndex === swipeIndex,
            )
            if (committedMeanwhile) {
              session.append('tavern/background-status', {
                targetSeq,
                task: 'settlement',
                status: 'done',
                updatedAt: Date.now(),
              })
              return
            }
            const commit = computeNextMvuCommit(freshEvents, assets.mergedWorldEntries, targetSeq, swipeIndex, cmds)
            if (commit !== null) {
              session.append('tavern/state-committed', {
                targetSeq,
                swipeIndex: commit.swipeIndex,
                variables: commit.nextVariables,
                summary: commit.summary,
                changes: formatMvuChangesForEvent(commit.changes),
              })
              if (commit.rejected.length > 0) {
                this.ctx.logger('tavern').warn(
                  'MVU settlement for floor %d rejected %d command(s): %s',
                  targetSeq,
                  commit.rejected.length,
                  commit.rejected.map(r => `${r.op} ${r.path} (${r.reason})`).join('; '),
                )
              }
            }
          }
        }

        const rawCastUpdates = Array.isArray(parsed?.['castUpdates']) ? parsed['castUpdates'] : []
        const hasCastUpdates = this.config.autoCastSettlement
          && existingCast.length > 0
          && rawCastUpdates.length > 0
        const visibleFloors = hasCastUpdates ? collectVisibleStoryFloors(session) : undefined

        if (hasCastUpdates) {
          const floorNumber = visibleFloors !== undefined && visibleFloors.length > 0
            ? visibleFloors.length
            : undefined
          // Re-read immediately before merging so manual Studio edits made while
          // the background LLM was streaming are not overwritten, and track updates
          // in-memory so duplicate updates to the same member accumulate cleanly.
          const latestCast = [...(await this.assetStore.listCast(session.id))]
          for (const rawUpdate of rawCastUpdates) {
            if (rawUpdate === null || typeof rawUpdate !== 'object' || Array.isArray(rawUpdate)) continue
            const item = rawUpdate as Record<string, unknown>
            const name = typeof item['name'] === 'string' ? normalizeCastName(item['name']) : ''
            if (name === '') continue
            const matchIdx = latestCast.findIndex(candidate =>
              normalizeCastName(candidate.name) === name
              || candidate.aliases.some(alias => normalizeCastName(alias) === name),
            )
            if (matchIdx < 0) continue
            const member = latestCast[matchIdx]
            if (member === undefined) continue
            const merged = applyCastIncrementalPatch(member, buildCastPatch(item, member, floorNumber))
            latestCast[matchIdx] = merged
            await this.assetStore.upsertCastMember(session.id, merged)
          }
        }

        await this.maybeSummarizeChapter(session)

        session.append('tavern/background-status', {
          targetSeq,
          task: 'settlement',
          status: 'done',
          updatedAt: Date.now(),
        })
      } catch (error: unknown) {
        session.append('tavern/background-status', {
          targetSeq,
          task: 'settlement',
          status: 'failed',
          // The llm runtime normalizes every adapter throw into a HarnessError.
          /* v8 ignore next -- the runtime hands the caller an Error */
          error: error instanceof Error ? error.message : String(error),
          updatedAt: Date.now(),
        })
        throw error
      }
    }).finally(() => {
      if (this.settlementPromises.get(session.id) === task) {
        this.settlementPromises.delete(session.id)
      }
    })
    this.settlementPromises.set(session.id, task)
    await task
  }

  /**
   * Summarize unsummarized story floors into a rolling chapter memory.
   * @param session - Session whose visible floors are summarized.
   * @param options - `force` bypasses `chapterSummaryInterval`; defaults to `true`.
   * @returns The saved memory (or `null` when no summary was produced) and floor counts.
   */
  async summarizeChapterNow(
    session: Session,
    options: { readonly force?: boolean } = {},
  ): Promise<TavernChapterSummaryResult> {
    const force = options.force ?? true
    const floors = collectVisibleStoryFloors(session)
    const totalFloors = floors.length
    const existingMemories = await this.assetStore.listMemories(session.id)
    const lastSummarizedFloor = existingMemories
      .filter(m => m.kind === 'summary')
      .reduce((max, m) => Math.max(max, m.floorEnd ?? 0), 0)
    const idle = (): TavernChapterSummaryResult => ({ memory: null, totalFloors, lastSummarizedFloor })
    if (totalFloors === 0 || totalFloors <= lastSummarizedFloor) return idle()
    if (!force && (
      this.config.chapterSummaryInterval <= 0
      || totalFloors - lastSummarizedFloor < this.config.chapterSummaryInterval
    )) return idle()

    const floorStart = lastSummarizedFloor + 1
    const maxChapterChars = Math.max(4000, this.config.settlementFloorChars * 3)
    const chapterText = floors
      .slice(floorStart - 1, totalFloors)
      .map(f => f.text)
      .join('\n\n')
      .slice(0, maxChapterChars)
    const sysPrompt = [
      '你是纯酒馆章节摘要助手。根据给出的剧情片段撰写一段简洁的中文章节摘要，突出关键事件、人物关系变化与悬念。',
      '只输出合法 JSON：{"title":"章节标题","content":"章节摘要"}，不要输出多余解释或 Markdown 前后缀。',
    ].join('\n')
    const raw = await this.callBackgroundLlm(
      session,
      sysPrompt,
      `第 ${String(floorStart)} 至第 ${String(totalFloors)} 楼剧情:\n${chapterText}`,
    )
    if (classifyAssistantFloorResponse(raw).kind === 'upstream_blocked') return idle()
    const parsed = parseJsonObjectLoose(raw)
    const title = typeof parsed?.['title'] === 'string' ? parsed['title'].trim() : ''
    const content = typeof parsed?.['content'] === 'string' ? parsed['content'].trim() : ''
    if (title === '' || content === '') {
      this.ctx.logger('tavern').warn(
        'Chapter summary returned unparseable output for session %s (rawLen=%d)',
        session.id,
        raw.length,
      )
      return idle()
    }
    const saved = await this.assetStore.upsertMemory(session.id, {
      kind: 'summary',
      title,
      content,
      floorStart,
      floorEnd: totalFloors,
      pinned: false,
    })
    return { memory: saved, totalFloors, lastSummarizedFloor: totalFloors }
  }

  /** Summarize when the configured interval is reached without failing automatic settlement. */
  private async maybeSummarizeChapter(session: Session): Promise<void> {
    if (this.config.chapterSummaryInterval <= 0) return
    try {
      await this.summarizeChapterNow(session, { force: false })
    } catch (error: unknown) {
      // A chapter summary is supplementary: a failed summary must never fail settlement.
      this.ctx.logger('tavern').warn(
        'Chapter summary failed for session %s: %s',
        session.id,
        error instanceof Error ? error.message : String(error),
      )
    }
  }
}

export { applyMvuCommands }
