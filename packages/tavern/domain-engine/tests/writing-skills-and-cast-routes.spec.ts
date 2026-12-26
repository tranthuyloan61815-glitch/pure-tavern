/**
 * Integration tests for the per-scene writing-skills HTTP surface, incremental
 * cast profiles, and the prompt tail blocks those assets produce.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import LlmRuntime, {
  LlmAdapter,
  createAssistantMessage,
  createSystemMessage,
  createUserMessage,
  type GenerateOptions,
  type Message,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TavernAssetLibrary, { type TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_TAVERN_CONFIG } from '../src/config.ts'
import TavernDomainEngine from '../src/index.ts'
import { assembleTavernMessages, inspectTavernPromptAssembly } from '../src/prompt-assembler.ts'
import { createBuiltinWritingSkills } from '../src/writing-skills.ts'

class SilentAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '生成文本' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '生成文本' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** One response from the running server. */
interface Res {
  readonly status: number
  readonly json: Record<string, unknown>
  readonly text: string
}

/** A booted server rig with an owner connection and a session. */
interface Rig {
  readonly call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Res>
  readonly sessionId: string
  readonly assetStore: TavernAssetStore
  readonly context: Context
}

/**
 * Boot a server with the Tavern HTTP routes mounted.
 * @returns The rig carrying the request helper and asset store.
 */
async function boot(): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-skills-cast-'))
  tempDirs.push(dir)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })

  type MockBrowserAuth = ConstructorParameters<typeof HostConnectionService>[2]
  const fakeAuth: MockBrowserAuth = Object.assign({} as MockBrowserAuth, {
    isAuthenticated: () => true,
    authenticateApi: () => undefined,
    authorizeConnect: () => undefined,
    authorizeIndex: () => true,
    authenticatedUrl: (u: string) => u,
  } satisfies Partial<MockBrowserAuth>)
  await ctx.plugin((inner) => {
    const service = new HostConnectionService(inner, ['127.0.0.1'], fakeAuth)
    service.admit = () => ({ peer: service.browserPeer })
  })

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
  await ctx.plugin(TavernDomainEngine)
  ctx.llm.registerAdapter(['mock'], new SilentAdapter())

  const sessionId = 'sess-skills-cast'
  ctx.sessions.create(SessionId(sessionId))
  const assetStore = ctx.tavernAssets.store
  const port = ctx.webServer.port!
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> =>
    new Promise<Res>((resolve, reject) => {
      const serialized: string | Uint8Array | undefined = body === undefined
        ? undefined
        : typeof body === 'string' || body instanceof Uint8Array
          ? body
          : JSON.stringify(body)
      const h: Record<string, string> = { host: `127.0.0.1:${port}`, ...headers }
      if (serialized !== undefined) {
        h['content-type'] = h['content-type'] ?? 'application/json'
        h['content-length'] = h['content-length'] || String(typeof serialized === 'string' ? Buffer.byteLength(serialized) : serialized.byteLength)
      }
      const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: h }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: Record<string, unknown> = {}
          try { json = JSON.parse(text || '{}') as Record<string, unknown> } catch { json = {} }
          resolve({ status: res.statusCode ?? 0, json, text })
        })
      })
      req.on('error', reject)
      if (serialized !== undefined) req.write(serialized)
      req.end()
    })
  return { call, sessionId, assetStore, context: ctx }
}

/** Read the `skills` array from a writing-skills response. */
interface SkillRow {
  readonly id: string
  readonly name: string
  readonly instructions: string
  readonly sceneType: string
  readonly enabled: boolean
  readonly triggers: readonly string[]
  readonly priority?: number
  readonly description?: string
}
const skillsOf = (res: Res): SkillRow[] => res.json['skills'] as SkillRow[]

/** Read the `member` object from a cast response. */
interface CastRow {
  readonly id: string
  readonly name: string
  readonly presentInScene?: boolean
  readonly relationshipStage?: string
  readonly currentState?: {
    readonly mood?: string
    readonly location?: string
    readonly outfitOverride?: string
    readonly condition?: string
  }
  readonly milestones?: readonly { readonly id: string; readonly summary: string; readonly floor?: number }[]
  readonly secrets?: readonly { readonly id: string; readonly text: string; readonly revealed: boolean }[]
}
const memberOf = (res: Res): CastRow => res.json['member'] as CastRow

/** Join the text content of assembled messages for prompt assertions. */
const textOf = (msgs: readonly Message[]): string =>
  msgs.map(m => m.content.map(c => c.type === 'text' ? c.text : '').join('')).join('\n')

describe('GET/POST/DELETE /api/tavern/writing-skills', () => {
  it('returns the six built-in skills by default', async () => {
    const { call, assetStore } = await boot()
    expect(await assetStore.listWritingSkills()).toEqual([])

    const res = await call('GET', '/api/tavern/writing-skills')
    expect(res.status).toBe(200)
    const skills = skillsOf(res)
    expect(skills.map(s => s.id).sort()).toEqual(createBuiltinWritingSkills().map(s => s.id).sort())
    expect(skills).toHaveLength(6)
    expect(skills.every(s => s.enabled && s.instructions.trim() !== '')).toBe(true)
    expect(skills.find(s => s.id === 'builtin-combat')?.sceneType).toBe('combat')
  })

  it('requires name and instructions and rejects invalid field types', async () => {
    const { call } = await boot()
    const path = '/api/tavern/writing-skills'

    expect((await call('POST', path, { instructions: '写动作' })).status).toBe(400)
    expect((await call('POST', path, { name: '技法' })).status).toBe(400)
    expect((await call('POST', path, { name: '   ', instructions: '写动作' })).status).toBe(400)
    expect((await call('POST', path, { name: '技法', instructions: '  ' })).status).toBe(400)
    expect((await call('POST', path, { name: 12, instructions: '写动作' })).status).toBe(400)

    for (const [field, value] of [
      ['id', 7],
      ['sceneType', 'unknown'],
      ['description', ['not a string']],
      ['triggers', [1, 2]],
      ['priority', 'high'],
      ['enabled', 'yes'],
      ['scenarioId', 9],
      ['isBuiltin', 'true'],
    ] as Array<[string, unknown]>) {
      const res = await call('POST', path, { name: '技法', instructions: '写动作', [field]: value })
      expect(res.status, field).toBe(400)
      expect(res.json['code'], field).toBe('BAD_REQUEST')
    }
    expect(skillsOf(await call('GET', path))).toHaveLength(6)
  })

  it('creates a custom skill and overrides or disables a built-in skill', async () => {
    const { call } = await boot()
    const path = '/api/tavern/writing-skills'

    const custom = await call('POST', path, {
      id: 'custom-field-notes',
      name: '手记体叙事',
      instructions: '- 以手记残页推进视角。',
      sceneType: 'custom',
      description: '残页体',
      triggers: ['手记', '残页'],
      priority: 95,
      enabled: true,
    })
    expect(custom.status).toBe(200)
    const created = custom.json['skill'] as SkillRow
    expect(created.id).toBe('custom-field-notes')
    expect(created.name).toBe('手记体叙事')
    expect(created.sceneType).toBe('custom')
    expect(created.triggers).toEqual(['手记', '残页'])
    expect(created.priority).toBe(95)
    expect(created.description).toBe('残页体')

    const listed = skillsOf(await call('GET', path))
    expect(listed).toHaveLength(7)
    expect(listed.find(s => s.id === created.id)?.instructions).toBe('- 以手记残页推进视角。')

    const overridden = await call('POST', path, {
      id: 'builtin-combat',
      name: '格斗白描',
      instructions: '- 只写一次出拳与一次失衡。',
      sceneType: 'combat',
      enabled: false,
      priority: 10,
    })
    expect(overridden.status).toBe(200)
    expect(overridden.json['skill']).toMatchObject({ id: 'builtin-combat', enabled: false })

    const afterOverride = skillsOf(await call('GET', path))
    expect(afterOverride).toHaveLength(7)
    const combat = afterOverride.find(s => s.id === 'builtin-combat')
    expect(combat?.name).toBe('格斗白描')
    expect(combat?.enabled).toBe(false)
    expect(combat?.instructions).toBe('- 只写一次出拳与一次失衡。')
    expect(afterOverride.filter(s => s.id.startsWith('builtin-') && s.id !== 'builtin-combat').every(s => s.enabled)).toBe(true)
  })

  it('deletes custom skills, returns 404 when absent, and restores overridden built-in defaults', async () => {
    const { call } = await boot()
    const path = '/api/tavern/writing-skills'

    expect((await call('DELETE', `${path}/no-such-skill`)).status).toBe(404)
    expect((await call('DELETE', `${path}/builtin-combat`)).status).toBe(404)
    expect((await call('DELETE', `${path}/builtin-combat`)).json['deleted']).toBe(false)

    const created = await call('POST', path, { id: 'temp-craft', name: '临时技法', instructions: '- 短句。' })
    const createdId = (created.json['skill'] as SkillRow).id
    expect(createdId).toBe('temp-craft')
    expect((await call('DELETE', `${path}/${encodeURIComponent(createdId)}`)).status).toBe(200)
    expect((await call('DELETE', `${path}/${encodeURIComponent(createdId)}`)).status).toBe(404)
    expect(skillsOf(await call('GET', path))).toHaveLength(6)

    const builtin = createBuiltinWritingSkills().find(s => s.id === 'builtin-combat')!
    await call('POST', path, {
      id: 'builtin-combat', name: '禁用战斗', instructions: '- 禁用', enabled: false,
    })
    expect(skillsOf(await call('GET', path)).find(s => s.id === 'builtin-combat')?.enabled).toBe(false)

    const restored = await call('DELETE', `${path}/builtin-combat`)
    expect(restored.status).toBe(200)
    expect(restored.json['deleted']).toBe(true)
    const afterRestore = skillsOf(await call('GET', path))
    expect(afterRestore).toHaveLength(6)
    expect(afterRestore.find(s => s.id === 'builtin-combat')).toMatchObject({
      name: builtin.name,
      instructions: builtin.instructions,
      enabled: true,
      sceneType: 'combat',
    })
  })
})

describe('session cast incremental routes', () => {
  it('stores extended incremental fields on POST', async () => {
    const { call, sessionId } = await boot()
    const path = `/api/tavern/sessions/${sessionId}/cast`

    const created = await call('POST', path, {
      id: 'kael',
      name: 'Kael',
      aliases: ['K'],
      roleSummary: 'Innkeeper',
      presentInScene: true,
      relationshipStage: 'wary ally',
      currentState: {
        mood: 'guarded',
        location: 'tavern hall',
        outfitOverride: ' stained apron',
        condition: 'bruised wrist',
        ignored: 'not read',
      },
      milestones: [
        { id: 'm1', floor: 3, summary: 'Unlocked the cellar', createdAt: 10 },
        { summary: '   ' },
        'not-an-object',
      ],
      secrets: [
        { id: 's1', text: 'Hides the ledger', revealed: false },
        { id: 's2', text: 'Served in the navy', revealed: true },
        { text: '' },
      ],
    })
    expect(created.status).toBe(200)
    const member = memberOf(created)
    expect(member.id).toBe('kael')
    expect(member.presentInScene).toBe(true)
    expect(member.relationshipStage).toBe('wary ally')
    expect(member.currentState).toEqual({
      mood: 'guarded',
      location: 'tavern hall',
      outfitOverride: ' stained apron',
      condition: 'bruised wrist',
    })
    expect(member.milestones).toEqual([
      { id: 'm1', floor: 3, summary: 'Unlocked the cellar', createdAt: 10 },
    ])
    expect(member.secrets).toEqual([
      { id: 's1', text: 'Hides the ledger', revealed: false },
      { id: 's2', text: 'Served in the navy', revealed: true },
    ])

    const listed = await call('GET', path)
    expect(listed.status).toBe(200)
    expect((listed.json['cast'] as CastRow[]).find(m => m.id === 'kael')?.currentState?.mood).toBe('guarded')
  })

  it('applies sparse PATCH updates, merging state, deduplicating milestones, and toggling secrets', async () => {
    const { call, sessionId } = await boot()
    const base = `/api/tavern/sessions/${sessionId}/cast`
    await call('POST', base, {
      id: 'mira',
      name: 'Mira',
      roleSummary: 'Archivist',
      presentInScene: true,
      relationshipStage: 'acquaintance',
      currentState: { mood: 'calm', location: 'archive', condition: 'fatigued' },
      milestones: [{ id: 'm0', floor: 1, summary: 'Found the first key', createdAt: 1 }],
      secrets: [{ id: 's0', text: 'Knows the cipher', revealed: false }],
    })

    const updated = await call('PATCH', `${base}/mira`, {
      currentState: { mood: 'startled', outfitOverride: 'dusty cloak' },
      addMilestones: [
        { floor: 2, summary: 'Found the first key' },
        { floor: 4, summary: 'Opened the sealed vault' },
        { floor: 4, summary: 'opened THE sealed vault' },
      ],
      upsertSecrets: [
        { id: 's0', text: 'Knows the cipher', revealed: true },
        { text: 'Forged the permission slip' },
      ],
    })
    expect(updated.status).toBe(200)
    const member = memberOf(updated)
    expect(member.currentState).toEqual({
      mood: 'startled',
      location: 'archive',
      outfitOverride: 'dusty cloak',
      condition: 'fatigued',
    })
    expect(member.milestones?.map(m => m.summary)).toEqual([
      'Found the first key',
      'Opened the sealed vault',
    ])
    expect(member.milestones?.at(-1)?.floor).toBe(4)
    expect(member.secrets?.map(s => [s.text, s.revealed])).toEqual([
      ['Knows the cipher', true],
      ['Forged the permission slip', false],
    ])
    expect(member.presentInScene).toBe(true)
    expect(member.relationshipStage).toBe('acquaintance')

    const toggled = await call('PATCH', `${base}/mira`, {
      presentInScene: false,
      relationshipStage: 'confidant',
      upsertSecrets: [{ id: 's0', text: 'Knows the cipher', revealed: false }],
    })
    expect(toggled.status).toBe(200)
    expect(memberOf(toggled).presentInScene).toBe(false)
    expect(memberOf(toggled).relationshipStage).toBe('confidant')
    expect(memberOf(toggled).secrets?.[0]?.revealed).toBe(false)
    expect(memberOf(toggled).secrets).toHaveLength(2)
    expect((await call('GET', base)).json['cast']).toHaveLength(1)
  })

  it('returns 404 for an unknown memberId and 400 for invalid field types', async () => {
    const { call, sessionId } = await boot()
    const base = `/api/tavern/sessions/${sessionId}/cast`
    await call('POST', base, { id: 'kael', name: 'Kael' })

    const missing = await call('PATCH', `${base}/no-such-member`, { presentInScene: false })
    expect(missing.status).toBe(404)
    expect(missing.json['error']).toBe('CAST_MEMBER_NOT_FOUND')

    for (const [field, value] of [
      ['presentInScene', 'true'],
      ['relationshipStage', 42],
    ] as Array<[string, unknown]>) {
      const res = await call('PATCH', `${base}/kael`, { [field]: value })
      expect(res.status, field).toBe(400)
      expect(res.json['code'], field).toBe('BAD_REQUEST')
    }
    expect((await call('GET', base)).json['cast']).toMatchObject([{ id: 'kael', name: 'Kael' }])
  })
})

/** Seed a bound session with two user/assistant floors. */
function seedStory(session: Session, texts: readonly string[]): void {
  session.append('tavern/card-bound', {
    cardId: 'missing', cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0,
  })
  for (const text of texts) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: `回应: ${text}` }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
  }
}

describe('inspectTavernPromptAssembly + assembleTavernMessages', () => {
  it('injects active cast profiles with hidden/revealed secrets and milestones, plus an off-scene index', async () => {
    const { context, sessionId, assetStore } = await boot()
    const session = context.sessions.get(SessionId(sessionId))!
    seedStory(session, ['Kael 拔剑挡在门前，Mira 从档案室赶来，低声警告我不要靠近。'])

    const baseCast = {
      motivation: '',
      personality: '',
      appearance: '',
      outfit: '',
      speechStyle: '',
      relationships: '',
    }
    // A name mention activates Mira; presentInScene activates Kael; Dorian stays off-scene.
    await assetStore.upsertCastMember(sessionId, {
      ...baseCast,
      id: 'kael', name: 'Kael', aliases: [], roleSummary: 'Innkeeper',
      presentInScene: true, relationshipStage: 'wary ally',
      currentState: { mood: 'guarded', location: 'tavern hall' },
      milestones: [{ id: 'm1', floor: 3, summary: 'Unlocked the cellar', createdAt: 10 }],
      secrets: [
        { id: 's1', text: 'Hides the ledger under the bar', revealed: false },
        { id: 's2', text: 'Served in the navy', revealed: true },
      ],
    })
    await assetStore.upsertCastMember(sessionId, {
      ...baseCast,
      id: 'mira', name: 'Mira', aliases: [], roleSummary: 'Archivist',
      relationshipStage: 'acquaintance',
    })
    await assetStore.upsertCastMember(sessionId, {
      ...baseCast,
      id: 'dorian', name: 'Dorian', aliases: [], roleSummary: 'Retired bellringer',
      relationshipStage: 'stranger',
    })

    const preview = await inspectTavernPromptAssembly({
      session, assetStore, config: DEFAULT_TAVERN_CONFIG, previewLimit: 0,
    })
    expect(preview.promptMode).toBe('full')
    expect([...(preview.activeCastIds ?? [])].sort()).toEqual(['kael', 'mira'])
    const previewText = preview.messages.map(m => m.preview ?? '').join('\n')
    expect(previewText).toContain('[Active Cast Profiles]')
    expect(previewText).toContain('- Kael: Innkeeper')
    expect(previewText).toContain('Current State: Mood: guarded; Location: tavern hall')
    expect(previewText).toContain('[Hidden Secrets - Do NOT reveal prematurely]')
    expect(previewText).toContain('Hides the ledger under the bar')
    expect(previewText).toContain('[Revealed Facts]')
    expect(previewText).toContain('Served in the navy')
    expect(previewText).toContain('[Recent Milestones]')
    expect(previewText).toContain('#3: Unlocked the cellar')
    expect(previewText).toContain('- Mira: Archivist')
    expect(previewText).toContain('[Off-Scene Cast Index]')
    expect(previewText).toContain('- Dorian: Retired bellringer [stranger]')
    // The compact off-scene index exposes only name, role, and stage.
    expect(previewText).not.toContain('Hides the ledger under the bar\n- Dorian')
    const offSceneSection = previewText.slice(previewText.indexOf('[Off-Scene Cast Index]'))
    expect(offSceneSection).not.toContain('Hides the ledger under the bar')
    expect(offSceneSection).not.toContain('Served in the navy')

    const assembled = await assembleTavernMessages({
      session,
      baseMessages: [],
      assetStore,
      config: DEFAULT_TAVERN_CONFIG,
    })
    const assembledText = textOf(assembled)
    expect(assembledText).toContain('[Active Cast Profiles]')
    expect(assembledText).toContain('Hides the ledger under the bar')
    expect(assembledText).toContain('[Off-Scene Cast Index]')
    expect(assembledText).toContain('- Dorian: Retired bellringer [stranger]')
  })

  it('injects combat and mystery writing skills for recent prose and populates the preview ids', async () => {
    const { context, sessionId, assetStore } = await boot()
    const session = context.sessions.get(SessionId(sessionId))!
    seedStory(session, [
      '他拔剑冲刺，格挡住迎面而来的攻击，鲜血溅上石阶。',
      '她在抽屉里发现一张泛黄纸条，脚印直通密室，疑点越来越多。',
    ])

    const preview = await inspectTavernPromptAssembly({
      session, assetStore, config: DEFAULT_TAVERN_CONFIG, previewLimit: 0,
    })
    expect(preview.activatedWritingSkillIds).toContain('builtin-combat')
    expect(preview.activatedWritingSkillIds).toContain('builtin-mystery')
    expect(preview.activeCastIds).toBeUndefined()
    const previewText = preview.messages.map(m => m.preview ?? '').join('\n')
    expect(previewText).toContain('[Active Scene Writing Skills]')
    expect(previewText).toContain('动作交锋与节奏控制 (combat)')
    expect(previewText).toContain('悬疑推理与线索铺陈 (mystery)')

    const baseMessages = [
      createSystemMessage('基础系统设定'),
      createUserMessage({
        content: [{ type: 'text', text: '他拔剑冲刺，格挡住迎面而来的攻击，鲜血溅上石阶。' }],
        source: { kind: 'user' },
      }),
      createAssistantMessage({
        content: [{ type: 'text', text: '她在抽屉里发现一张泛黄纸条，脚印直通密室，疑点越来越多。' }],
        source: { provider: 'mock', model: 'mock' },
      }),
    ]
    const assembled = await assembleTavernMessages({
      session,
      baseMessages,
      assetStore,
      config: DEFAULT_TAVERN_CONFIG,
    })
    const assembledText = textOf(assembled)
    expect(assembledText).toContain('[Active Scene Writing Skills]')
    expect(assembledText).toContain('动作交锋与节奏控制 (combat)')
    expect(assembledText).toContain('悬疑推理与线索铺陈 (mystery)')
  })

  it('skips writing skills and cast injection in promptMode minimal', async () => {
    const { call, context, sessionId, assetStore } = await boot()
    const session = context.sessions.get(SessionId(sessionId))!
    seedStory(session, ['拔剑冲刺，发现线索；Kael 守在酒馆门口。'])
    await assetStore.upsertCastMember(sessionId, {
      id: 'kael', name: 'Kael', aliases: [], roleSummary: 'Innkeeper', presentInScene: true,
      motivation: '', personality: '', appearance: '', outfit: '', speechStyle: '', relationships: '',
    })

    const full = await inspectTavernPromptAssembly({
      session, assetStore, config: DEFAULT_TAVERN_CONFIG, previewLimit: 0,
    })
    expect(full.activeCastIds).toContain('kael')
    expect(full.activatedWritingSkillIds?.length ?? 0).toBeGreaterThan(0)

    const settings = await call('PATCH', `/api/tavern/sessions/${sessionId}/settings`, { promptMode: 'minimal' })
    expect(settings.status).toBe(200)
    expect(settings.json['settings']).toMatchObject({ promptMode: 'minimal' })

    const minimal = await inspectTavernPromptAssembly({
      session, assetStore, config: DEFAULT_TAVERN_CONFIG, previewLimit: 0,
    })
    expect(minimal.promptMode).toBe('minimal')
    expect(minimal.activatedWritingSkillIds).toBeUndefined()
    expect(minimal.activeCastIds).toBeUndefined()
    const minimalText = minimal.messages.map(m => m.preview ?? '').join('\n')
    expect(minimalText).not.toContain('[Active Scene Writing Skills]')
    expect(minimalText).not.toContain('[Active Cast Profiles]')
    expect(minimalText).not.toContain('[Off-Scene Cast Index]')

    const assembled = await assembleTavernMessages({
      session,
      baseMessages: [],
      assetStore,
      config: DEFAULT_TAVERN_CONFIG,
    })
    const assembledText = textOf(assembled)
    expect(assembledText).not.toContain('[Active Scene Writing Skills]')
    expect(assembledText).not.toContain('[Active Cast Profiles]')
    expect(assembledText).not.toContain('[Off-Scene Cast Index]')
  })
})
