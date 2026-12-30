/**
 * Pure Tavern DSH Domain Engine Cordis service (`ctx.tavern`):
 * - Hooks `'agent/assemble-request'` waterfall for dynamic SillyTavern prompt compilation.
 * - Hooks `'agent/request'` waterfall for preset sampling parameters (without overriding model/provider).
 * - Hooks `'agent/turn-stopping'` to evaluate & commit inline `<UpdateVariable>`/`<mvu>` state snapshots.
 * - Mounts owner-authenticated, SSRF-safe `/api/tavern/*` routes on `ctx.webServer`.
 *
 * The entry exports only what the Loader loads plus the `TavernDomainService` service
 * definition. Prompt assembly, MVU, World Info, regex, sanitizer, and macro helpers
 * stay internal: same-package tests import `../src/*.ts` directly, and cross-package
 * consumers use the `./types`, `./sanitizer`, `./regex-engine`, `./mvu-engine`,
 * `./creator-tools`, `./history-recall-tools`, and `./background-runner` subpaths.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import {
  createTavernGreetingMessage,
  type ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tavern-asset-library'
import type {} from '@deepseek-ai/dsh-workspace'
import { registerTavernHttpRoutes } from './http-routes.ts'
import { formatMvuChangesForEvent, parseInlineMvuCommands } from './mvu-engine.ts'
import { extractPresetSamplingOverrides } from './preset-engine.ts'
import { classifyAssistantFloorResponse } from './response-classifier.ts'
import {
  assembleTavernMessages,
  computeMacroVarOpsCommit,
  computeNextMvuCommit,
  findActiveCardBinding,
  findLatestAssistantFloor,
  resolveScenarioForSession,
  resolveSessionSettings,
  resolveSessionTavernAssets,
} from './prompt-assembler.ts'
import { TavernBackgroundRunner } from './background-runner.ts'
import { findLatestAssistantRevision } from './session-state.ts'
import { ensureCardsSeededInCast } from './cast-profile.ts'
import { ConfigSchema, type Config } from './config.ts'
import { ROLEPLAY_AGENT_PRESET_ID, SCENARIO_CREATOR_PRESET_ID } from './preset-ids.ts'

export type * from './types.ts'

/** Harness tools mounted globally for the coding composition that roleplay sessions inherit. */
const ROLEPLAY_HIDDEN_HARNESS_TOOLS = ['working_directory', 'analyzeImage'] as const

function resolveSessionAgentPreset(ctx: Context, session: Session): string | undefined {
  const presets = ctx.get('agentPresets')
  const recorded = presets?.presetForSession(session)
  if (typeof recorded === 'string') return recorded
  // oxlint-disable-next-line typescript/no-deprecated -- 在未挂载 preset-registry 的隔离单测与预载窗口兜底读取会话选择事件
  const events = session.snapshotEvents()
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev?.type === 'agent-preset/selected') {
      const candidate = (ev.data as { readonly agentPreset?: unknown }).agentPreset
      // The event type declares a string, so the guard only covers a log written
      // by an older build.
      /* v8 ignore next -- the event type declares a string preset */
      if (typeof candidate === 'string') return candidate
    }
  }
  return undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Pure Tavern domain orchestration service. */
    tavern: TavernDomainService
  }
}

/**
 * Cordis service integrating SillyTavern prompt orchestration, MVU settlement,
 * and asset routes natively into DSH's event-sourced session & agent lifecycle.
 */
export class TavernDomainService extends Service {
  static inject = ['tavernAssets']
  static Config = ConfigSchema
  readonly backgroundRunner: TavernBackgroundRunner
  private readonly pendingGroupSpeakers = new Map<string, { readonly speakerCardId: string; readonly usedManualOverride: boolean }>()

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'tavern')
    const resolved = ConfigSchema(config)
    this.backgroundRunner = new TavernBackgroundRunner(ctx, ctx.tavernAssets.store, resolved)
    // Stop background chains and abort their model calls when the plugin unloads,
    // so an HMR reload does not leave work running against a disposed context.
    ctx.effect(() => () => {
      this.pendingGroupSpeakers.clear()
      this.backgroundRunner.stop()
    }, 'tavern: background runner')
    ctx.on('session/disposed', (session) => {
      this.pendingGroupSpeakers.delete(session.id)
    })

    // Roleplay agents keep the tavern tools only; coding presets keep the harness ones.
    ctx.on('agent/created', ({ agent }) => {
      const preset = resolveSessionAgentPreset(ctx, agent.session)
      if (preset !== undefined && preset !== ROLEPLAY_AGENT_PRESET_ID) return
      const tools = ctx.get('tools')
      if (tools === undefined) return
      const visible = new Set(tools.schemas(agent).map(schema => schema.name))
      const denied: string[] = ROLEPLAY_HIDDEN_HARNESS_TOOLS.filter(name => visible.has(name))
      if (denied.length === 0) return
      agent.ctx.tools.restrict({ deny: denied })
    })

    const lookupScenario = (session: Parameters<typeof resolveScenarioForSession>[1]) =>
      resolveScenarioForSession(ctx.get('workspaceRegistry')?.list(), session, ctx.tavernAssets.store)

    // 1. Dynamic prompt assembly on every ReactLoopAgent step without polluting durable history.
    ctx.on('agent/assemble-request', async (payload, next) => {
      const base = await next()
      if (resolveSessionAgentPreset(ctx, payload.session) === SCENARIO_CREATOR_PRESET_ID) {
        return base
      }
      await this.backgroundRunner.waitForSettlement(payload.session.id)
      const scenario = await lookupScenario(payload.session)
      this.pendingGroupSpeakers.delete(payload.session.id)
      return assembleTavernMessages({
        session: payload.session,
        baseMessages: base,
        // A swipe or continue step carries a settlement; an ordinary turn does not.
        /* v8 ignore next -- the agent loop omits it on an ordinary step */
        ...(payload.settlement !== undefined ? { settlement: payload.settlement } : {}),
        assetStore: ctx.tavernAssets.store,
        config: resolved,
        scenario,
        onGroupSpeakerSelected: (selection) => {
          this.pendingGroupSpeakers.set(payload.session.id, selection)
        },
        onVarOps: ({ ops, events, mergedWorldEntries }) => {
          // A macro assignment (`{{.counter++}}`) is a model-visible state change, so
          // it becomes a durable event rather than an in-memory edit of the snapshot.
          // The assembly hands over the log it resolved against, so this commits
          // against the same state the prompt was built from and stays synchronous.
          const floor = findLatestAssistantFloor(events)
          // The assembly runs after the assistant floor of this step exists, so the
          // anchor never falls through to the log tail.
          /* v8 ignore next -- a floor exists whenever a macro run happens */
          const anchorSeq = floor?.targetSeq ?? events.at(-1)?.seq ?? SessionSeq(0)
          const commit = computeMacroVarOpsCommit(
            events,
            mergedWorldEntries,
            floor?.swipeIndex ?? 0,
            ops.map(op => ({ op: op.op, path: op.path, ...(op.value !== undefined ? { value: op.value } : {}) })),
          )
          // A macro naming an unsafe path, or removing one that is absent, applies
          // nothing, so no commit exists to record.
          if (commit === null) return
          payload.session.append('tavern/state-committed', {
            targetSeq: anchorSeq,
            // A floor exists whenever this hook runs with a macro result.
            /* v8 ignore next -- a floor exists whenever a macro run happens */
            ...(floor !== null ? { swipeIndex: commit.swipeIndex } : {}),
            variables: commit.nextVariables,
            summary: `Macro assignment: ${commit.summary}`,
            changes: formatMvuChangesForEvent(commit.changes),
          })
        },
        onTimedState: (state, prevTimed) => {
          // Only append when the turn or active timed windows actually changed,
          // avoiding noisy empty/identical snapshots on every multi-step assemble.
          if (
            prevTimed !== undefined
            && prevTimed.turn === state.turn
            && JSON.stringify(prevTimed.entries) === JSON.stringify(state.entries)
          ) {
            return
          }
          payload.session.append('tavern/world-timed-state', {
            turn: state.turn,
            entries: { ...state.entries },
            updatedAt: Date.now(),
          })
        },
        prescreenWorldInfo: (entries, recentTexts) =>
          this.backgroundRunner.prescreenWorldInfo(payload.session, entries, recentTexts),
      })
    })

    // 2. Preset sampling parameters layered cleanly without altering selected route/provider/model.
    ctx.on('agent/request', async (payload, next) => {
      const config = await next()
      if (resolveSessionAgentPreset(ctx, payload.agent.session) === SCENARIO_CREATOR_PRESET_ID) {
        return config
      }
      // oxlint-disable-next-line typescript/no-deprecated -- 查询当前绑定预设采样超参
      const events = payload.agent.session.snapshotEvents()
      const bound = findActiveCardBinding(events)
      const scenario = await lookupScenario(payload.agent.session)
      if (bound === undefined && scenario === null) return config
      const preset = await ctx.tavernAssets.store.getPreset(bound?.data.presetId ?? scenario?.defaultPresetId)
      const overrides = extractPresetSamplingOverrides(preset.sampling)
      // DSH agent-loop requires reasoningEffort changes to go through agent.model.select()
      // rather than mutating the in-flight agent/request config (which throws after step prep).
      // Apply the preset default only once per card binding so manual user changes persist.
      const boundSeq = bound?.seq ?? -1
      const hasEffortSelection = events.some(
        e => e.seq > boundSeq && e.type === 'model/selection' && e.data.reasoningEffort !== undefined,
      )
      if (
        !hasEffortSelection
        && overrides.reasoningEffort !== undefined
        && overrides.reasoningEffort !== config.reasoningEffort
      ) {
        payload.agent.model.select({
          provider: config.provider,
          model: config.model,
          reasoningEffort: overrides.reasoningEffort as ReasoningEffortId,
        })
      }
      // Respect the underlying model adapter's declared maxTokens cap so a high
      // preset budget (e.g. 16384 for reasoning models) never triggers a 400 on
      // smaller legacy models.
      const effectiveMaxTokens = overrides.maxTokens !== undefined
        ? (typeof config.maxTokens === 'number' && config.maxTokens > 0
          ? Math.min(overrides.maxTokens, config.maxTokens)
          : overrides.maxTokens)
        : undefined
      return {
        ...config,
        ...(overrides.temperature !== undefined ? { temperature: overrides.temperature } : {}),
        ...(effectiveMaxTokens !== undefined ? { maxTokens: effectiveMaxTokens } : {}),
        ...(overrides.stop !== undefined ? { stop: [...overrides.stop] } : {}),
      }
    })

    // 3. Inline MVU protocol evaluation, deterministic state commitment, script advance & background runner.
    ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
      if (resolveSessionAgentPreset(ctx, agent.session) === SCENARIO_CREATOR_PRESET_ID) return
      // oxlint-disable-next-line typescript/no-deprecated -- 回合结束前结算 MVU 内联变量命令并触发后台任务
      const events = agent.session.snapshotEvents()
      const floor = findLatestAssistantRevision(events)
      // The loop dispatches this hook after appending the turn's assistant floor,
      // so a turn that reached it always has one with text.
      /* v8 ignore next -- a turn that stops always appended its floor */
      if (floor === null || !floor.text) return

      const scenario = await lookupScenario(agent.session)
      const bound = findActiveCardBinding(events)
      if (bound === undefined && scenario === null) return

      const classification = classifyAssistantFloorResponse(floor.text)
      if (classification.kind === 'upstream_blocked') {
        ctx.logger('tavern').warn(
          'Upstream gateway blocked floor %d (%s); skipping MVU settlement and candidate generation.',
          floor.targetSeq,
          classification.reason ?? 'UPSTREAM_CONTENT_BLOCKED',
        )
        agent.session.append('tavern/background-status', {
          targetSeq: floor.targetSeq,
          task: 'settlement',
          status: 'failed',
          error: `UPSTREAM_CONTENT_BLOCKED: 上游模型渠道拦截了本次输入（${classification.reason ?? 'POLICY'}），已跳过结算与候选项生成。请检查出站提示词结构、世界书触发项或更换模型渠道。`,
          updatedAt: Date.now(),
        })
        return
      }

      const commands = parseInlineMvuCommands(floor.text)
      if (commands.length > 0) {
        const assets = await resolveSessionTavernAssets(events, ctx.tavernAssets.store, scenario)
        const commit = computeNextMvuCommit(events, assets.mergedWorldEntries, floor.targetSeq, floor.swipeIndex, commands)
        // A command naming an unsafe path, or removing one that is absent, applies
        // nothing, so no commit exists to record.
        if (commit !== null) {
          agent.session.append('tavern/state-committed', {
            targetSeq: floor.targetSeq,
            turn,
            swipeIndex: commit.swipeIndex,
            variables: commit.nextVariables,
            summary: commit.summary,
            changes: formatMvuChangesForEvent(commit.changes),
          })
          if (commit.rejected.length > 0) {
            ctx.logger('tavern').warn(
              'MVU floor %d rejected %d command(s): %s',
              floor.targetSeq,
              commit.rejected.length,
              commit.rejected.map(r => `${r.op} ${r.path} (${r.reason})`).join('; '),
            )
          }
        }
      }

      // 仅本回合新增的助手楼层消耗剧本段落，原地续写也可能使用第零个候选。
      const origin = events[floor.targetSeq]
      if (origin?.type === 'assistant/message' && origin.surfaceOp === 'append'
        && origin.data.turn === turn && floor.revisionSeq === origin.seq) {
        const { store } = ctx.tavernAssets
        const activeScript = scenario?.scriptId
          ? await store.resolveScriptForSession(scenario.scriptId, agent.session.id)
          : bound?.data.cardId
            ? await store.getScriptForCard(bound.data.cardId, agent.session.id)
            : null
        if (activeScript !== null && activeScript.cursorIndex + 1 < activeScript.chunkCount) {
          await store.setSessionScriptCursor(agent.session.id, activeScript.id, activeScript.cursorIndex + 1)
        }
      }

      // 若本局处于多角色群聊模式，在回合正常结束后推进 lastSpeakerCardId 并清除一次性手动指定覆盖。
      const pendingSpeaker = this.pendingGroupSpeakers.get(agent.session.id)
      this.pendingGroupSpeakers.delete(agent.session.id)
      if (pendingSpeaker !== undefined) {
        const speakerCard = await ctx.tavernAssets.store.getCard(pendingSpeaker.speakerCardId)
        agent.session.append('tavern/floor-speaker', {
          targetSeq: floor.targetSeq,
          swipeIndex: floor.swipeIndex,
          cardId: pendingSpeaker.speakerCardId,
          cardName: speakerCard?.name ?? pendingSpeaker.speakerCardId,
        })
        await ctx.tavernAssets.store.updateSessionConfig(agent.session.id, {
          groupConfig: {
            lastSpeakerCardId: pendingSpeaker.speakerCardId,
          },
          ...(pendingSpeaker.usedManualOverride ? { consumeNextSpeakerCardId: pendingSpeaker.speakerCardId } : {}),
        })
      }

      const settings = resolveSessionSettings(events)
      // The merged settlement records its own failures as tavern/background-status
      // events; this only stops a stray rejection from surfacing as an unhandled
      // promise rejection.
      void this.backgroundRunner.runSettlement(agent.session, floor.targetSeq, floor.swipeIndex, {
        includeCandidates: settings.autoCandidates,
      }).catch(() => {})
    })

    // 4. 当在剧本（Workspace）下创建新会话时，自动注入剧本绑定的默认角色卡、开场白与玩家画像快照；剧本创作模式跳过 RP 绑卡。
    ctx.on('api-session/workspace-attached', async ({ session, workspace }) => {
      if (resolveSessionAgentPreset(ctx, session) === SCENARIO_CREATOR_PRESET_ID) return
      const scenario = await ctx.tavernAssets.store.getScenario(workspace.id)
      if (scenario === null) return

      // oxlint-disable-next-line typescript/no-deprecated -- 检查新会话是否尚未绑定角色卡
      const events = session.snapshotEvents()
      if (!events.some(e => e.type === 'tavern/card-bound') && scenario.defaultCardId !== undefined) {
        const card = await ctx.tavernAssets.store.getCard(scenario.defaultCardId)
        if (card !== null) {
          const preset = await ctx.tavernAssets.store.getPreset(scenario.defaultPresetId)
          session.append('tavern/card-bound', {
            cardId: card.cardId,
            cardName: card.name,
            cardRevisionId: card.cardRevisionId,
            greetings: [...card.greetings],
            initialGreetingIndex: 0,
            presetId: preset.id,
            ...(scenario.worldInfoIds.length > 0 ? { worldInfoIds: [...scenario.worldInfoIds] } : {}),
            ...(scenario.regexIds.length > 0 ? { regexIds: [...scenario.regexIds] } : {}),
          })
          const firstGreeting = card.greetings[0]
          if (!events.some(e => e.type === 'tavern/greeting') && firstGreeting !== undefined && firstGreeting.trim() !== '') {
            session.append('tavern/greeting', {
              cardId: card.cardId,
              cardName: card.name,
              greetingIndex: 0,
              greetingTotal: card.greetings.length,
              message: createTavernGreetingMessage({
                cardId: card.cardId,
                cardName: card.name,
                greetingIndex: 0,
                greetingTotal: card.greetings.length,
                content: [{ type: 'text', text: firstGreeting }],
              }),
            }, { surfaceOp: 'append' })
          }
          await ensureCardsSeededInCast(ctx.tavernAssets.store, session.id, [card])
        }
      }

      if ((await ctx.tavernAssets.store.getSessionUserProfile(session.id)) === null) {
        await ctx.tavernAssets.store.freezeUserProfileForSession(session.id)
      }
    })

    // 5. Mount authenticated HTTP endpoints when running under webServer + connection.
    ctx.inject(['webServer', 'connection', 'tavernAssets', 'sessions', 'llm'], (webCtx) => {
      webCtx.effect(
        () => registerTavernHttpRoutes(webCtx, webCtx.tavernAssets.store, resolved, this.backgroundRunner),
        'tavern: http routes',
      )
    })
  }
}

export default TavernDomainService
