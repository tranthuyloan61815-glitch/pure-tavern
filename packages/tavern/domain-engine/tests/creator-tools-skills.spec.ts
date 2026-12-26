import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import ToolRuntime, { type ToolExecutionToken, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildTavernCreatorTools } from '../src/creator-tools.ts'
import { createBuiltinWritingSkills } from '../src/writing-skills.ts'

interface SkillSummary {
  id: string
  name: string
  sceneType: string
  priority: number
  enabled: boolean
  scenarioId: string | null
  isBuiltin: boolean
}

interface FullSkill {
  id: string
  name: string
  sceneType: string
  description: string
  triggers: string[]
  instructions: string
  priority: number
  enabled: boolean
  scenarioId?: string
  isBuiltin?: boolean
  createdAt: number
}

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

describe('creator tools / writing skills', () => {
  let tools: Map<string, ReturnType<typeof buildTavernCreatorTools>[number]>
  let execCtx: ToolRunContext
  let ctx: Context

  beforeEach(async () => {
    const base = await mkdtemp(join(tmpdir(), 'dsh-tavern-creator-skills-'))
    tempDirs.push(base)

    ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, {
      includeHarnessIdentity: false,
      includeRuntimeContext: false,
      personaPrefix: '',
    })
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(TavernAssetLibrary, { dataDir: join(base, 'assets') })

    const { agent } = await ctx.agents.create({
      sessionId: SessionId('sess-creator-skills'),
      agentOptions: { provider: 'mock', model: 'mock-creator' },
    })
    tools = new Map(buildTavernCreatorTools(ctx).map(t => [t.name, t]))
    execCtx = {
      callId: ToolCallId('c1'),
      rootCallId: ToolCallId('c1'),
      name: '',
      arguments: {},
      token: Symbol('dsh.tool.execution') as ToolExecutionToken,
      signal: new AbortController().signal,
      agent,
      deferContext: () => {},
      concludeTurn: () => {},
    }
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
  })

  async function listAssets(args: Record<string, unknown> = {}): Promise<{
    writingSkills?: SkillSummary[]
    writingSkill?: FullSkill
  }> {
    return JSON.parse(await tools.get('tavern_list_assets')!.execute(args, execCtx) as string) as {
      writingSkills?: SkillSummary[]
      writingSkill?: FullSkill
    }
  }

  async function upsertSkill(args: Record<string, unknown>) {
    return JSON.parse(await tools.get('tavern_upsert_writing_skill')!.execute(args, execCtx) as string) as { skill: FullSkill }
  }

  it('includes the six built-in writing skills in tavern_list_assets summary', async () => {
    const summary = await listAssets()
    const builtins = createBuiltinWritingSkills(0)
    const skills = summary.writingSkills ?? []
    expect(skills).toHaveLength(6)
    expect(skills.map((s: SkillSummary) => s.id).sort()).toEqual(builtins.map(s => s.id).sort())
    for (const skill of skills) {
      expect(skill).toEqual({
        id: skill.id,
        name: skill.name,
        sceneType: skill.sceneType,
        priority: skill.priority,
        enabled: true,
        scenarioId: null,
        isBuiltin: true,
      })
    }
  })

  it('retrieves a built-in or custom skill by detailKind=writing-skill and throws on a missing id', async () => {
    const builtin = await listAssets({ detailKind: 'writing-skill', id: 'builtin-combat' })
    expect(builtin.writingSkill).toBeDefined()
    expect(builtin.writingSkill?.id).toBe('builtin-combat')
    expect(builtin.writingSkill?.name).toBe('动作交锋与节奏控制')
    expect(builtin.writingSkill?.instructions).toContain('方位')

    const created = await upsertSkill({
      name: '霓虹雨夜低语',
      sceneType: 'atmosphere',
      description: '雨夜专属氛围铺陈',
      triggers: ['雨夜', '霓虹'],
      instructions: '用雨声与霓虹反光定调。',
      priority: 95,
      scenarioId: 'ws-neon',
    })
    const detail = await listAssets({ detailKind: 'writing-skill', id: created.skill.id })
    expect(detail.writingSkill).toEqual(created.skill)

    await expect(listAssets({ detailKind: 'writing-skill', id: 'missing-skill' }))
      .rejects.toThrow(/未找到写作技巧 missing-skill/)
  })

  it('creates and updates a scenario-scoped writing skill and rejects blank name or instructions', async () => {
    const created = await upsertSkill({
      name: '侦探对白',
      sceneType: 'dialogue',
      description: '冷硬派对白',
      triggers: ['质问', '沉默'],
      instructions: '以简短台词和动作留白推进。',
      priority: 72,
      enabled: true,
      scenarioId: 'ws-neon',
    })
    expect(created.skill.id).toBeTruthy()
    expect(created.skill.name).toBe('侦探对白')
    expect(created.skill.sceneType).toBe('dialogue')
    expect(created.skill.scenarioId).toBe('ws-neon')
    expect(created.skill.enabled).toBe(true)
    expect(created.skill.priority).toBe(72)

    const summary = await listAssets()
    const listed = (summary.writingSkills ?? []).find(s => s.id === created.skill.id)
    expect(listed).toEqual({
      id: created.skill.id,
      name: '侦探对白',
      sceneType: 'dialogue',
      priority: 72,
      enabled: true,
      scenarioId: 'ws-neon',
      isBuiltin: false,
    })

    const updated = await upsertSkill({
      id: created.skill.id,
      name: '侦探对白（修订）',
      instructions: '增加误导性的证词细节。',
      priority: 88,
      enabled: false,
    })
    expect(updated.skill.id).toBe(created.skill.id)
    expect(updated.skill.name).toBe('侦探对白（修订）')
    expect(updated.skill.instructions).toBe('增加误导性的证词细节。')
    expect(updated.skill.priority).toBe(88)
    expect(updated.skill.enabled).toBe(false)
    expect(updated.skill.scenarioId).toBe('ws-neon')
    expect(updated.skill.createdAt).toBe(created.skill.createdAt)

    const afterUpdate = (await listAssets({ detailKind: 'writing-skill', id: created.skill.id })).writingSkill
    expect(afterUpdate).toEqual(updated.skill)

    await expect(upsertSkill({ name: '   ', instructions: '有效正文' }))
      .rejects.toThrow(/不能为空/)
    await expect(upsertSkill({ name: '有效名称', instructions: ' \n ' }))
      .rejects.toThrow(/不能为空/)
  })
})
