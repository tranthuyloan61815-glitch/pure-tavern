/**
 * STscript slash-command and SSRF-safe host AI assist HTTP sub-routes for Pure Tavern.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/routes/actions
 */

import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import { executeSlashCommand } from '../macro-slash.ts'
import { applyMvuCommands } from '../mvu-engine.ts'
import {
  deriveSessionMvuProjection,
  findLatestAssistantFloor,
  resolveScenarioForSession,
  resolveSessionTavernAssets,
} from '../prompt-assembler.ts'
import { evaluateTavernSandbox, type TavernSandboxEvalMode } from '../sandbox-eval.ts'
import type { TavernVarMap } from '../types.ts'
import {
  asString,
  readBoundedJson,
  runHostLlmPrompt,
  sendJson,
  type TavernRouteContext,
} from './shared.ts'

/**
 * Handle `POST /api/tavern/slash` and `POST /api/tavern/ai/assist`.
 * @param route - Shared per-request route context.
 * @returns `true` when a route matched, `false` otherwise.
 */
export async function handleActionRoutes(route: TavernRouteContext): Promise<boolean> {
  const { ctx, assetStore, config, req, res, method, segs } = route

  // ---- STscript Slash Command Execution ----
  if (method === 'POST' && segs.length === 1 && segs[0] === 'slash') {
    const body = await readBoundedJson(req, res)
    if (body === null) return true
    const line = asString(body['command'])
    const sessionId = typeof body['sessionId'] === 'string' && body['sessionId'] ? SessionId(body['sessionId']) : undefined
    const session = sessionId ? ctx.sessions.get(sessionId) : undefined
    let currentVars: TavernVarMap = {}
    let slashAnchorSeq = SessionSeq(0)
    let slashAnchorSwipe: number | undefined
    let slashCharName: string | undefined
    let slashUserName: string | undefined
    if (session !== undefined) {
      const scenario = await resolveScenarioForSession(ctx.get('workspaceRegistry')?.list(), session, assetStore)
      // oxlint-disable-next-line typescript/no-deprecated -- 读取绑卡信息以解析资产
      const assets = await resolveSessionTavernAssets(session.snapshotEvents(), assetStore, scenario)
      // oxlint-disable-next-line typescript/no-deprecated -- 读取当前 MVU 快照供命令执行
      const events = session.snapshotEvents()
      currentVars = deriveSessionMvuProjection(events, assets.mergedWorldEntries).variables
      slashCharName = assets.card?.name ?? assets.boundEvent?.data.cardName
      slashUserName = assets.userName
      const slashFloor = findLatestAssistantFloor(events)
      slashAnchorSeq = slashFloor?.targetSeq ?? events.at(-1)?.seq ?? SessionSeq(0)
      slashAnchorSwipe = slashFloor?.swipeIndex
    }
    const result = executeSlashCommand(line, currentVars, {
      ...(slashCharName !== undefined ? { charName: slashCharName } : {}),
      ...(slashUserName !== undefined ? { userName: slashUserName } : {}),
    })
    if (session !== undefined && result.varOps.length > 0) {
      const applied = applyMvuCommands(currentVars, result.varOps)
      if (applied.changes.length > 0) {
        session.append('tavern/state-committed', {
          targetSeq: slashAnchorSeq,
          ...(slashAnchorSwipe !== undefined ? { swipeIndex: slashAnchorSwipe } : {}),
          variables: applied.nextState,
          summary: `STscript: ${line.slice(0, 80)}`,
        })
      }
    }
    if (session !== undefined && result.authorsNotePatch !== undefined) {
      await assetStore.updateSessionConfig(session.id, { authorsNote: result.authorsNotePatch })
    }
    if (session !== undefined && result.groupAction !== undefined) {
      const cards = await assetStore.listCards()
      const targetLower = result.groupAction.target.trim().toLowerCase()
      const matched = cards.find(c => c.cardId === result.groupAction?.target || c.name.trim().toLowerCase() === targetLower)
      if (matched !== undefined) {
        const cfg = await assetStore.getSessionConfig(session.id)
        const muted = new Set(cfg?.groupConfig?.mutedCardIds ?? [])
        if (result.groupAction.kind === 'speak') {
          await assetStore.updateSessionConfig(session.id, {
            groupConfig: { nextSpeakerCardId: matched.cardId },
          })
        } else if (result.groupAction.kind === 'mute') {
          muted.add(matched.cardId)
          await assetStore.updateSessionConfig(session.id, {
            groupConfig: { mutedCardIds: [...muted] },
          })
        } else {
          muted.delete(matched.cardId)
          await assetStore.updateSessionConfig(session.id, {
            groupConfig: { mutedCardIds: [...muted] },
          })
        }
      }
    }
    sendJson(res, 200, { result })
    return true
  }

  // ---- SSRF-Safe Host AI Background Assist ----
  if (method === 'POST' && segs.length === 2 && segs[0] === 'ai' && segs[1] === 'assist') {
    const body = await readBoundedJson(req, res)
    if (body === null) return true
    if ('llmConfig' in body || 'baseUrl' in body || 'apiKey' in body || 'endpoint' in body) {
      sendJson(res, 400, {
        code: 'SSRF_DISALLOWED',
        error: 'Arbitrary external llmConfig / baseUrl / endpoint overrides are forbidden; host ctx.llm is enforced.',
      })
      return true
    }
    const task = asString(body['task'], 'summarize')
    const input = asString(body['input'])
    if (!input.trim()) {
      sendJson(res, 400, { code: 'BAD_REQUEST', error: 'input is required' })
      return true
    }
    const systemPrompt = task === 'cast'
      ? 'Extract an NPC profile JSON (name, roleSummary, personality, speechStyle, appearance) concisely.'
      : 'Summarize the key plot beats, relationship shifts, and active facts concisely.'
    const text = await runHostLlmPrompt(ctx, config, systemPrompt, input)
    sendJson(res, 200, { text })
    return true
  }

  // ---- Read-only Macro / ST Template / Regex Live Sandbox ----
  if (method === 'POST' && segs.length === 2 && segs[0] === 'sandbox' && segs[1] === 'eval') {
    const body = await readBoundedJson(req, res)
    if (body === null) return true
    const template = typeof body['template'] === 'string' ? body['template'] : ''
    const rawMode = body['mode']
    const mode: TavernSandboxEvalMode = rawMode === 'display-template' || rawMode === 'slash-dry-run' || rawMode === 'prompt-macro'
      ? rawMode
      : 'display-template'
    const sessionId = typeof body['sessionId'] === 'string' && body['sessionId'] ? SessionId(body['sessionId']) : undefined
    const session = sessionId !== undefined ? ctx.sessions.get(sessionId) : undefined
    let charName = typeof body['charName'] === 'string' ? body['charName'] : undefined
    let userName = typeof body['userName'] === 'string' ? body['userName'] : undefined
    let vars: Record<string, unknown> = {}
    let rules = await assetStore.listRegexRules()

    if (session !== undefined) {
      // oxlint-disable-next-line typescript/no-deprecated -- 只读沙盒加载会话实时变量与规则快照
      const events = session.snapshotEvents()
      const scenario = await resolveScenarioForSession(ctx.get('workspaceRegistry')?.list(), session, assetStore)
      const assets = await resolveSessionTavernAssets(events, assetStore, scenario)
      vars = { ...deriveSessionMvuProjection(events, assets.mergedWorldEntries).variables }
      rules = [...assets.rules]
      charName = charName ?? assets.card?.name ?? assets.boundEvent?.data.cardName
      userName = userName ?? assets.userName
    }
    if (body['mockVars'] !== null && typeof body['mockVars'] === 'object' && !Array.isArray(body['mockVars'])) {
      vars = { ...vars, ...(body['mockVars'] as Record<string, unknown>) }
    }
    const placement = typeof body['placement'] === 'number' && Number.isFinite(body['placement'])
      ? body['placement']
      : undefined
    const depth = typeof body['depth'] === 'number' && Number.isFinite(body['depth'])
      ? body['depth']
      : undefined
    const applyRules = body['applyRegex'] === true
    const result = evaluateTavernSandbox({
      template,
      mode,
      charName,
      userName,
      vars,
      rules: applyRules ? rules : [],
      placement,
      depth,
      sanitizeHtml: body['sanitizeHtml'] !== false,
    })
    sendJson(res, 200, { result })
    return true
  }

  return false
}
