/**
 * 轻量级纯酒馆后台任务 Runner：
 * - 行动候选项生成（自由游玩 4 行动 + 1 场景变化；剧本模式 1 主线推荐 + 2 延伸），支持带意见重抽。
 * - 后台 MVU 变量结算 + 人物姿势（Posture）总结，支持与候选项合并为一次模型调用。
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/background-runner
 */

import type { Context } from '@deepseek-ai/cordis'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import type { TavernAssetStore, TavernCastMember, TavernWorldInfoEntry } from '@deepseek-ai/dsh-tavern-asset-library'
import {
  applyBackgroundCastUpdates,
  type BackgroundEffortCache,
  buildCastUpdateGuidance,
  buildRecentTranscriptSnippet,
  chapterSource,
  collectVisibleStoryFloors,
  isChapterMemoryValidForFloors,
  isFloorTargetStillCurrent,
  parseCandidateList,
  parseJsonObjectLoose,
  runBackgroundLlm,
} from './background-helpers.ts'
import { ensureCardsSeededInCast } from './cast-profile.ts'
import { DEFAULT_TAVERN_CONFIG, type ResolvedConfig } from './config.ts'
import {
  applyMvuCommands,
  extractMvuUpdateRules,
  formatMvuChangesForEvent,
  parseInlineMvuCommands,
} from './mvu-engine.ts'
import { classifyAssistantFloorResponse } from './response-classifier.ts'
import {
  computeNextMvuCommit,
  findActiveCardBinding,
  resolveScenarioForSession,
  resolveSessionGuides,
  resolveSessionTavernAssets,
  resolveSessionUserName,
} from './prompt-assembler.ts'
import { findLatestAssistantRevision } from './session-state.ts'
import type {
  TavernCandidateItem,
  TavernChapterSummaryResult,
  TavernPostureCharacter,
} from './types.ts'

export class TavernBackgroundRunner {
  private readonly chains = new Map<string, Promise<void>>()
  private readonly settlementPromises = new Map<string, Promise<void>>()
  private readonly chapterSummaries = new Map<Session, { task: Promise<TavernChapterSummaryResult>; request: { force: boolean } }>()
  private readonly controllers = new Set<AbortController>()
  private readonly minEffortCache: BackgroundEffortCache = new Map()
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
    this.minEffortCache.clear()
    this.chains.clear()
    this.settlementPromises.clear()
    this.chapterSummaries.clear()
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
      return await runBackgroundLlm(this.ctx, session, this.config, systemPrompt, userPrompt, controller.signal, this.minEffortCache)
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
   * 超大世界书轻量后台预筛：仅在 `prescreenMode: 'llm'` 时调用模型精选条目 ID。
   */
  async prescreenWorldInfo(
    session: Session,
    entries: readonly TavernWorldInfoEntry[],
    recentTexts: readonly string[],
  ): Promise<readonly string[] | null> {
    if (this.config.prescreenMode !== 'llm') return null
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
      const recent = recentTexts.slice(-this.config.prescreenRecentMessages)
        .join('\n').slice(0, this.config.prescreenHistoryChars)
      const usr = `最近剧情:\n${recent}\n\n候选:\n${JSON.stringify(catalog)}`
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
      const latestFloor = findLatestAssistantRevision(events)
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
            : '请返回 {"candidates":[{"kind":"action","text":"..."}]}：包含4条不同风格的玩家行动/对白建议'
              + '（kind="action"）和1条自然的环境/事件变化建议（kind="scene"），共5条，每条15-45字。',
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
        const candidates: TavernCandidateItem[] = parseCandidateList(parsed?.['candidates'])
          .map((item, idx) => ({ id: `cand-${Date.now()}-${idx}`, ...item }))
          .slice(0, this.config.candidateLimit)

        if (candidates.length === 0) {
          throw new Error('后台未能解析出有效候选项 JSON')
        }
        if (!isFloorTargetStillCurrent(session, targetSeq, latestFloor?.swipeIndex, latestFloor?.revisionSeq)) {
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
          swipeIndex: latestFloor?.swipeIndex ?? 0,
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

  /** Guidance for the candidate section of a merged settlement + candidates call. */
  private buildCandidateGuidance(
    isScenarioBound: boolean,
    userName: string,
    transcript: string,
    guides: readonly { readonly text: string }[],
  ): { readonly sys: string; readonly usr: string } {
    return {
      sys: isScenarioBound
        ? '同时返回 "candidates":[{"kind":"action","text":"..."}]：第1条为紧扣剧本当前推进方向的推荐行动，再附2条自由探索/偏离行动（共3条）。'
        : '同时返回 "candidates":[{"kind":"action","text":"..."}]：4条不同风格的玩家行动/对白建议（kind="action"）与1条环境/事件变化建议（kind="scene"），共5条。',
      usr: [
        `玩家称呼: ${userName}`,
        guides.length > 0 ? `本局持续 Guide:\n${guides.map(g => `- ${g.text}`).join('\n')}` : '',
        `最近剧情:\n${transcript}`,
      ].filter(Boolean).join('\n\n'),
    }
  }

  /** 根据已提交正文执行后台人物姿势总结与 MVU 补充结算（可合并生成行动候选项）。 */
  async runSettlement(
    session: Session,
    explicitTargetSeq?: SessionSeq,
    explicitSwipeIndex?: number,
    options: { readonly includeCandidates?: boolean } = {},
  ): Promise<void> {
    const includeCandidates = options.includeCandidates === true
    const task = this.enqueue(session.id, async () => {
      // oxlint-disable-next-line typescript/no-deprecated -- 读取最新楼层及世界书规则
      const events = session.snapshotEvents()
      const floor = findLatestAssistantRevision(events)
      const targetSeq = explicitTargetSeq ?? floor?.targetSeq
      if (targetSeq === undefined || floor === null || !floor.text.trim()) return
      const swipeIndex = explicitSwipeIndex ?? floor.swipeIndex

      const bound = findActiveCardBinding(events)
      const scenario = await resolveScenarioForSession(this.ctx.get('workspaceRegistry')?.list(), session, this.assetStore)
      if (bound === undefined && scenario === null) return

      const appendStatus = (taskName: 'settlement' | 'candidates', status: 'running' | 'done' | 'failed', error?: string): void => {
        session.append('tavern/background-status', {
          targetSeq,
          task: taskName,
          status,
          ...(error !== undefined ? { error } : {}),
          updatedAt: Date.now(),
        })
      }
      appendStatus('settlement', 'running')
      if (includeCandidates) appendStatus('candidates', 'running')

      try {
        const assets = await resolveSessionTavernAssets(events, this.assetStore, scenario)
        const mvuRules = extractMvuUpdateRules(assets.mergedWorldEntries)
        const alreadyCommittedThisFloor = events.some(
          e => e.type === 'tavern/state-committed' && e.data.targetSeq === targetSeq && e.data.swipeIndex === swipeIndex,
        )
        let castMembers: readonly TavernCastMember[] = []
        if (this.config.autoCastSettlement) {
          castMembers = await this.assetStore.listCast(session.id)
          if (castMembers.length === 0 && this.config.autoDiscoverCast) {
            const memberCardIds = await this.readGroupMemberCardIds(session.id)
            const cardIds = [...new Set([bound?.data.cardId, ...memberCardIds].filter((id): id is string => Boolean(id)))]
            const cards = (await Promise.all(cardIds.map(id => this.assetStore.getCard(id))))
              .filter((card): card is NonNullable<Awaited<ReturnType<TavernAssetStore['getCard']>>> => card !== null)
            if (cards.length > 0) {
              castMembers = await ensureCardsSeededInCast(this.assetStore, session.id, cards)
            }
          }
        }
        const userName = resolveSessionUserName(events)
        const remainingCastSlots = Math.max(0, this.config.castMaxAutoDiscovered - castMembers.length)
        const allowDiscover = this.config.autoCastSettlement && this.config.autoDiscoverCast

        const sysPrompt = [
          '你是纯酒馆后台场记与状态结算器。只输出合法 JSON：',
          '{"posture":{"summary":"一句概括当前在场人物位置/姿势/状态",'
          + '"characters":[{"name":"角色名","location":"位置","posture":"当前动作与姿势","outfit":"当前衣着"}]},'
          + '"mvuScript":"可选的<UpdateVariable>...</UpdateVariable>变更指令"}',
          '你没有任何可调用的工具；不要调用 mvu_submit_update 或其他工具。所有变量更新必须写进 JSON 的 mvuScript 字段字符串，'
          + '格式为 <UpdateVariable>_.set("路径", 值)</UpdateVariable>'
          + '（也支持 _.add / _.assign / _.insert / _.remove / _.unset 或 JSON 数组形式的 {"op":"set","path":"路径","value":值}）。',
          '变量路径相对于变量根（不要写 stat_data. 前缀）；规则或卡片里所述"用 mvu_submit_update 提交 / operations"一律改写为本字段里的 mvuScript 指令；无变化时 mvuScript 留空字符串。',
          // A world book that declares `[mvu_update]` rules and a floor that has
          // not committed yet is the only shape that asks for variable updates.
          mvuRules && !alreadyCommittedThisFloor
            ? `请同时根据以下规则生成本轮变量更新（规则中的提交工具名不适用本系统，按上面的 mvuScript 格式输出；若无变化则 mvuScript 留空）：\n${mvuRules}`
            : '本轮无需重复输出 mvuScript（留空字符串即可），仅总结在场人物姿势 posture。',
          ...(this.config.autoCastSettlement
            ? [buildCastUpdateGuidance(castMembers, { allowDiscover, remainingSlots: remainingCastSlots, userName })]
            : []),
        ]

        const transcript = includeCandidates ? buildRecentTranscriptSnippet(session, this.config) : ''
        const guides = includeCandidates ? resolveSessionGuides(events, true) : []
        const hasCardScript = Boolean(bound?.data.cardId && await this.assetStore.getScriptForCard(bound.data.cardId))
        const isScenarioBound = scenario !== null || hasCardScript
        const candidateGuidance = includeCandidates
          ? this.buildCandidateGuidance(isScenarioBound, userName, transcript, guides)
          : undefined
        if (candidateGuidance !== undefined) sysPrompt.push(candidateGuidance.sys)

        const userPrompt = [
          `最新正文:\n${floor.text.slice(0, this.config.settlementFloorChars)}`,
          ...(candidateGuidance !== undefined ? [candidateGuidance.usr] : []),
        ].join('\n\n')
        const raw = await this.callBackgroundLlm(session, sysPrompt.join('\n'), userPrompt)
        const settleClass = classifyAssistantFloorResponse(raw)
        if (settleClass.kind === 'upstream_blocked') {
          throw new Error(`UPSTREAM_CONTENT_BLOCKED: 上游模型渠道拦截了后台结算请求（${settleClass.reason ?? 'POLICY'}）`)
        }
        const isCurrent = () => isFloorTargetStillCurrent(session, targetSeq, swipeIndex, floor.revisionSeq)
        if (!isCurrent()) {
          appendStatus('settlement', 'done')
          if (includeCandidates) appendStatus('candidates', 'done')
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
              swipeIndex,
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
            const commit = committedMeanwhile
              ? null
              : computeNextMvuCommit(freshEvents, assets.mergedWorldEntries, targetSeq, swipeIndex, cmds)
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
        const hasCastWork = this.config.autoCastSettlement
          && (rawCastUpdates.length > 0 || (allowDiscover && remainingCastSlots > 0))
        if (hasCastWork) {
          const visibleFloors = collectVisibleStoryFloors(session)
          const floorNumber = visibleFloors.length > 0 ? visibleFloors.length : undefined
          await applyBackgroundCastUpdates({
            assetStore: this.assetStore,
            sessionId: session.id,
            existingCast: castMembers,
            rawCastUpdates,
            rawNewCast: parsed?.['newCast'],
            floorNumber,
            userName,
            allowDiscover,
            maxAutoDiscovered: this.config.castMaxAutoDiscovered,
          })
          if (!isCurrent()) {
            appendStatus('settlement', 'done')
            if (includeCandidates) appendStatus('candidates', 'done')
            return
          }
        }

        if (includeCandidates) {
          const candidates: TavernCandidateItem[] = parseCandidateList(parsed?.['candidates'])
            .map((item, idx) => ({ id: `cand-${Date.now()}-${idx}`, ...item }))
            .slice(0, this.config.candidateLimit)
          if (candidates.length === 0) {
            appendStatus('candidates', 'failed', '后台未能解析出有效候选项 JSON')
          } else {
            session.append('tavern/candidates-ready', {
              targetSeq,
              swipeIndex,
              candidates: [...candidates],
              updatedAt: Date.now(),
            })
            appendStatus('candidates', 'done')
          }
        }

        await this.maybeSummarizeChapter(session)

        appendStatus('settlement', 'done')
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        appendStatus('settlement', 'failed', message)
        if (includeCandidates) appendStatus('candidates', 'failed', message)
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

  /** Read the active group member card ids for a session, if configured. */
  private async readGroupMemberCardIds(sessionId: string): Promise<readonly string[]> {
    const config = await this.assetStore.getSessionConfig(sessionId)
    return config?.groupConfig?.memberCardIds ?? []
  }

  /**
   * Summarize unsummarized story floors into a rolling chapter memory.
   * @param session - Session whose visible floors are summarized.
   * @param options - `force` bypasses the chapter interval; defaults to `true`.
   * @returns The saved memory (or `null` when no summary was produced) and floor counts.
   */
  summarizeChapterNow(
    session: Session,
    options: { readonly force?: boolean } = {},
  ): Promise<TavernChapterSummaryResult> {
    // 回滚重开会复用 ID，但新会话不能等待或接收上一份日志的摘要。
    const pending = this.chapterSummaries.get(session)
    const force = options.force ?? true
    if (pending) {
      // 自动任务还在读取摘要进度时，手动请求可以让同一任务跳过楼层间隔检查。
      if (force) pending.request.force = true
      return pending.task
    }
    const request = { force }
    const task = this.writeChapterSummary(session, request).finally(() => {
      if (this.chapterSummaries.get(session)?.task === task) this.chapterSummaries.delete(session)
    })
    this.chapterSummaries.set(session, { task, request })
    return task
  }

  private async writeChapterSummary(session: Session, request: { force: boolean }): Promise<TavernChapterSummaryResult> {
    const sessions = this.ctx.get('sessions')
    const isCurrent = () => !this.stopped && (sessions === undefined || sessions.get(session.id) === session)
    const existingMemories = await this.assetStore.listMemories(session.id)
    const floors = collectVisibleStoryFloors(session)
    const totalFloors = floors.length
    const maxSeq = session.seq - 1
    let lastSummarizedFloor = 0
    const idle = (): TavernChapterSummaryResult => ({ memory: null, totalFloors, lastSummarizedFloor })
    for (const memory of existingMemories) {
      if (memory.kind !== 'summary') continue
      if (!isChapterMemoryValidForFloors(memory, floors, maxSeq)) {
        if (!isCurrent()) return idle()
        await this.assetStore.deleteMemory(session.id, memory.id)
        continue
      }
      lastSummarizedFloor = Math.max(lastSummarizedFloor, memory.floorEnd ?? 0)
    }
    if (!isCurrent() || totalFloors === 0 || totalFloors <= lastSummarizedFloor) return idle()
    if (!request.force) {
      const threshold = lastSummarizedFloor === 0 && this.config.firstChapterSummaryFloors > 0
        ? this.config.firstChapterSummaryFloors
        : this.config.chapterSummaryInterval
      if (threshold <= 0 || totalFloors - lastSummarizedFloor < threshold) return idle()
    }

    const floorStart = lastSummarizedFloor + 1
    const maxChapterChars = Math.max(4000, this.config.settlementFloorChars * 3)
    let chapterText = ''
    let floorEnd = lastSummarizedFloor
    for (let i = lastSummarizedFloor; i < totalFloors; i++) {
      const floor = floors[i]
      if (!floor) break
      const separator = chapterText ? '\n\n' : ''
      if (chapterText && chapterText.length + separator.length + floor.text.length > maxChapterChars) break
      // 首楼独自超限时仅截取这一楼，避免后续摘要永远停在同一位置。
      chapterText += separator + floor.text.slice(0, maxChapterChars)
      floorEnd = i + 1
    }
    const sysPrompt = [
      '你是纯酒馆章节摘要助手。根据给出的剧情片段撰写一段简洁的中文章节摘要，突出关键事件、人物关系变化与悬念。',
      '只输出合法 JSON：{"title":"章节标题","content":"章节摘要"}，不要输出多余解释或 Markdown 前后缀。',
    ].join('\n')
    const raw = await this.callBackgroundLlm(
      session,
      sysPrompt,
      `第 ${String(floorStart)} 至第 ${String(floorEnd)} 楼剧情:\n${chapterText}`,
    )
    if (!isCurrent() || classifyAssistantFloorResponse(raw).kind === 'upstream_blocked') return idle()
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
      floorEnd,
      ...chapterSource(floors, floorStart, floorEnd),
      pinned: false,
    })
    return { memory: saved, totalFloors, lastSummarizedFloor: floorEnd }
  }

  /** Summarize when the configured threshold is reached without failing automatic settlement. */
  private async maybeSummarizeChapter(session: Session): Promise<void> {
    if (this.config.chapterSummaryInterval <= 0 && this.config.firstChapterSummaryFloors <= 0) return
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
