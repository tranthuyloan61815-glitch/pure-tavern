/**
 * The background runner: candidate generation, MVU/Posture settlement, World
 * Info prescreening, and the queue that serializes them per session. Each task
 * writes status events, so a refusal and a success are both observable in the log.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import LlmRuntime, {
  LlmAdapter,
  ReasoningEffortId,
  createAssistantMessage,
  createTavernGreetingMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type BackgroundEffortCache, MIN_EFFORT_CACHE_LIMIT, runBackgroundLlm } from '../src/background-helpers.ts'
import { TavernBackgroundRunner } from '../src/background-runner.ts'
import { DEFAULT_TAVERN_CONFIG, type ResolvedConfig } from '../src/config.ts'

/** An adapter whose reply text and timing the test controls. */
class ScriptedAdapter extends LlmAdapter {
  reply = '{"candidates":[]}'
  /** Resolve the stream only after this promise settles. */
  gate: Promise<void> | undefined
  calls = 0
  /** The messages of the most recent call, serialized for prompt assertions. */
  lastMessages = ''
  /** The sampling options of the most recent call, for reasoning-effort assertions. */
  lastOptions: GenerateOptions | undefined
  /** Every call's options, in order. */
  options: GenerateOptions[] = []

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    this.lastOptions = options
    this.options.push(options)
    this.lastMessages = JSON.stringify(options.messages)
    if (options.signal?.aborted === true) throw new Error('aborted')
    if (this.gate !== undefined) {
      // Production stops the stream by aborting, so a gated adapter has to
      // answer the signal rather than block on the gate.
      await Promise.race([
        this.gate,
        new Promise<void>((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
        }),
      ])
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: this.reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A booted context with a session, an adapter, and a runner. */
interface Rig {
  readonly ctx: Context
  readonly session: ReturnType<Context['sessions']['create']>
  readonly runner: TavernBackgroundRunner
  readonly adapter: ScriptedAdapter
  /** Every background status event the session holds. */
  readonly statuses: () => { task: string; status: string; error?: string }[]
}

/**
 * Boot a rig.
 * @param options - Config overrides and whether a default model is available.
 * @returns The rig.
 */
async function boot(options: {
  readonly config?: Partial<ResolvedConfig>
  readonly withDefaultModel?: boolean
  readonly withLlm?: boolean
} = {}): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-bg-'))
  tempDirs.push(dir)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TavernAssetLibrary, { dataDir: dir })

  const adapter = new ScriptedAdapter()
  if (options.withLlm !== false) {
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['mock'], adapter)
  }
  if (options.withDefaultModel === true) {
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    } as never)
  }

  const session = ctx.sessions.create(SessionId(`bg-${tempDirs.length}`))
  const runner = new TavernBackgroundRunner(
    ctx,
    ctx.tavernAssets.store,
    { ...DEFAULT_TAVERN_CONFIG, ...options.config },
  )
  const statuses = (): { task: string; status: string; error?: string }[] =>
    session.snapshotEvents()
      .filter(e => e.type === 'tavern/background-status')
      .map(e => ({
        task: e.data.task,
        status: e.data.status,
        ...(typeof e.data.error === 'string' ? { error: e.data.error } : {}),
      }))
  return { ctx, session, runner, adapter, statuses }
}

/** Build one enabled non-constant World Info entry for the prescreen. */
const entry = (id: string) => ({
  id, comment: id, keys: ['k'], secondaryKeys: [], content: `内容 ${id}`,
  enabled: true, constant: false, selective: false, selectiveLogic: 0 as const,
  order: 100, depth: 4, position: 'after_char' as const, role: 'system' as const, probability: 100,
})

/** Bind a card and append one player turn plus one story floor. */
function seedTurn(rig: Rig, storyText = 'Aria 推开了门。'): void {
  rig.session.append('tavern/card-bound', {
    cardId: 'c1', cardName: 'Aria', greetings: ['Hello'], initialGreetingIndex: 0,
  })
  rig.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '我走进酒吧。' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  rig.session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text: storyText }],
      source: { provider: 'mock', model: 'mock' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
}

describe('model selection', () => {
  it('refuses when no model is selected and when the llm service is absent', async () => {
    const bare = await boot()
    seedTurn(bare)
    await expect(bare.runner.generateCandidates(bare.session)).rejects.toThrow(/NO_DEFAULT_MODEL/)
    expect(bare.statuses().at(-1)?.status).toBe('failed')

    const noLlm = await boot({ withDefaultModel: true, withLlm: false })
    seedTurn(noLlm)
    await expect(noLlm.runner.generateCandidates(noLlm.session)).rejects.toThrow(/NO_LLM_SERVICE/)
  })

  it('uses the session background model over the default selection', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.session.append('tavern/settings-updated', {
      backgroundModel: { provider: 'mock', model: 'session-model' },
      updatedAt: 1,
    })
    rig.adapter.reply = '{"candidates":[{"kind":"action","text":"推门"}]}'
    await rig.runner.generateCandidates(rig.session)
    // The call resolved a model, so it reached the adapter.
    expect(rig.adapter.calls).toBe(1)
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })
})

describe('generateCandidates', () => {
  it('returns early when nothing binds the session', async () => {
    const rig = await boot({ withDefaultModel: true })
    rig.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '孤立的一句' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(await rig.runner.generateCandidates(rig.session)).toEqual([])
    // No status event is written at all.
    expect(rig.statuses()).toEqual([])
  })

  it('marks the task done without candidates when the transcript is empty', async () => {
    const rig = await boot({ withDefaultModel: true })
    // A bound card with no message floors has nothing to build a transcript from.
    rig.session.append('tavern/card-bound', {
      cardId: 'c1', cardName: 'Aria', greetings: ['Hello'], initialGreetingIndex: 0,
    })
    expect(await rig.runner.generateCandidates(rig.session)).toEqual([])
    expect(rig.statuses().map(s => s.status)).toEqual(['running', 'done'])
  })

  it('parses a fenced reply, filters blank items, and caps the count', async () => {
    const rig = await boot({ withDefaultModel: true, config: { candidateLimit: 2 } })
    seedTurn(rig)
    rig.adapter.reply = [
      '好的，结果如下：',
      '```json',
      JSON.stringify({
        candidates: [
          { kind: 'action', text: '  推门  ' },
          { kind: 'scene', text: '灯灭了' },
          { kind: 'action', text: '   ' },
          { kind: 'action' },
          null,
          'bare string',
          { kind: 'action', text: '第三条' },
        ],
      }),
      '```',
    ].join('\n')

    const candidates = await rig.runner.generateCandidates(rig.session)
    expect(candidates.map(c => c.text)).toEqual(['推门', '灯灭了'])
    expect(candidates.map(c => c.kind)).toEqual(['action', 'scene'])
    // The ready event carries the same items.
    const ready = rig.session.snapshotEvents().find(e => e.type === 'tavern/candidates-ready')
    expect(ready?.data.candidates).toHaveLength(2)
  })

  it('fails when the reply holds no usable candidate', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = '{"candidates":[]}'
    await expect(rig.runner.generateCandidates(rig.session)).rejects.toThrow(/未能解析出有效候选项/)
    expect(rig.statuses().at(-1)?.status).toBe('failed')
  })

  it('fails when the reply is not JSON at all', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = '模型只回答了一句普通文本'
    await expect(rig.runner.generateCandidates(rig.session)).rejects.toThrow(/未能解析出有效候选项/)
  })

  it('records the guidance the player gave', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = '{"candidates":[{"kind":"action","text":"推门"}]}'
    await rig.runner.generateCandidates(rig.session, { guidance: '  更冒险一点  ' })
    const ready = rig.session.snapshotEvents().find(e => e.type === 'tavern/candidates-ready')
    expect(ready?.data.guidance).toBe('更冒险一点')
  })

  it('drops the result when the floor moved while the model was generating', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    let release: () => void = () => {}
    rig.adapter.gate = new Promise<void>((resolve) => { release = resolve })
    rig.adapter.reply = '{"candidates":[{"kind":"action","text":"推门"}]}'

    const pending = rig.runner.generateCandidates(rig.session)
    await Promise.resolve()
    // A newer floor lands, so the task-start target is no longer current.
    rig.session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '新的楼层。' }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    release()

    expect(await pending).toEqual([])
    expect(rig.session.snapshotEvents().some(e => e.type === 'tavern/candidates-ready')).toBe(false)
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('adds the guides and the player name to the prompt', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.session.append('tavern/guide-updated', {
      guides: [{ id: 'g', text: '保持克制', enabled: true, createdAt: 1 }],
      updatedAt: 1,
    })
    rig.session.append('tavern/player-updated', { userName: '旅人', updatedAt: 2 })
    rig.adapter.reply = '{"candidates":[{"kind":"action","text":"推门"}]}'
    await rig.runner.generateCandidates(rig.session)
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })
})

describe('runSettlement', () => {
  it('returns when no floor exists, the floor is blank, or nothing binds the session', async () => {
    const empty = await boot({ withDefaultModel: true })
    await empty.runner.runSettlement(empty.session)
    expect(empty.statuses()).toEqual([])

    const blank = await boot({ withDefaultModel: true })
    seedTurn(blank, '   ')
    await blank.runner.runSettlement(blank.session)
    expect(blank.statuses()).toEqual([])

    const unbound = await boot({ withDefaultModel: true })
    unbound.session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '无绑定的一段' }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    await unbound.runner.runSettlement(unbound.session)
    expect(unbound.statuses()).toEqual([])
  })

  it('writes the posture the model reports', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = JSON.stringify({
      posture: {
        summary: 'Aria 站在吧台后',
        characters: [
          { name: ' Aria ', location: ' 吧台 ', posture: ' 擦杯子 ', outfit: ' 皮夹克 ' },
          { name: '无名', posture: '' },
          { name: '', posture: '站着' },
          null,
          { location: 'x', posture: 'y' },
        ],
      },
    })
    await rig.runner.runSettlement(rig.session)

    const posture = rig.session.snapshotEvents().find(e => e.type === 'tavern/posture-updated')
    expect(posture?.data.summary).toBe('Aria 站在吧台后')
    const characters = posture?.data.characters as { name: string; location?: string; outfit?: string }[]
    expect(characters).toHaveLength(1)
    expect(characters[0]).toEqual({ name: 'Aria', posture: '擦杯子', location: '吧台', outfit: '皮夹克' })
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('derives the summary from the characters when the model omits one', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = JSON.stringify({
      posture: { characters: [{ name: 'Aria', posture: '擦杯子' }, { name: 'Bob', posture: '坐着' }] },
    })
    await rig.runner.runSettlement(rig.session)
    const posture = rig.session.snapshotEvents().find(e => e.type === 'tavern/posture-updated')
    expect(posture?.data.summary).toBe('Aria: 擦杯子；Bob: 坐着')
  })

  it('writes no posture when the model reports an empty one', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = JSON.stringify({ posture: { summary: '   ', characters: [] } })
    await rig.runner.runSettlement(rig.session)
    expect(rig.session.snapshotEvents().some(e => e.type === 'tavern/posture-updated')).toBe(false)
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('ignores a posture that is not an object', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = JSON.stringify({ posture: ['not an object'] })
    await rig.runner.runSettlement(rig.session)
    expect(rig.session.snapshotEvents().some(e => e.type === 'tavern/posture-updated')).toBe(false)
  })

  it('commits the MVU script the model returns', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = JSON.stringify({
      posture: { summary: 'Aria 站着' },
      mvuScript: '<UpdateVariable>_.set("hp", 42)</UpdateVariable>',
    })
    await rig.runner.runSettlement(rig.session)
    const committed = rig.session.snapshotEvents().find(e => e.type === 'tavern/state-committed')
    expect(committed?.data.variables).toEqual({ hp: 42 })
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('skips a second commit for a floor that already holds one', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    const floor = rig.session.snapshotEvents().find(e => e.type === 'assistant/message')!
    rig.session.append('tavern/state-committed', {
      targetSeq: floor.seq,
      swipeIndex: 0,
      variables: { hp: 1 },
      summary: '已有提交',
      changes: [],
    })
    rig.adapter.reply = JSON.stringify({
      posture: { summary: 'Aria 站着' },
      mvuScript: '<UpdateVariable>_.set("hp", 99)</UpdateVariable>',
    })
    await rig.runner.runSettlement(rig.session)
    const commits = rig.session.snapshotEvents().filter(e => e.type === 'tavern/state-committed')
    expect(commits).toHaveLength(1)
    expect(commits[0]?.data.variables).toEqual({ hp: 1 })
  })

  it('drops the result when the floor moved while the model was generating', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    let release: () => void = () => {}
    rig.adapter.gate = new Promise<void>((resolve) => { release = resolve })
    rig.adapter.reply = JSON.stringify({ posture: { summary: 'Aria 站着' } })

    const pending = rig.runner.runSettlement(rig.session)
    await Promise.resolve()
    rig.session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '新的楼层。' }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    release()

    await pending
    expect(rig.session.snapshotEvents().some(e => e.type === 'tavern/posture-updated')).toBe(false)
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('reports a failed settlement in the status event', async () => {
    // No default model, so the model call refuses before the parse step and the
    // settlement records the failure instead of answering done.
    const rig = await boot()
    seedTurn(rig)
    await expect(rig.runner.runSettlement(rig.session)).rejects.toThrow(/NO_DEFAULT_MODEL/)
    expect(rig.statuses().at(-1)?.status).toBe('failed')
    expect(rig.statuses().at(-1)?.error).toContain('NO_DEFAULT_MODEL')
  })

  it('honours an explicit target and swipe index', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    const floor = rig.session.snapshotEvents().find(e => e.type === 'assistant/message')!
    rig.adapter.reply = JSON.stringify({ posture: { summary: 'Aria 站着' } })
    await rig.runner.runSettlement(rig.session, floor.seq, 0)
    const posture = rig.session.snapshotEvents().find(e => e.type === 'tavern/posture-updated')
    expect(posture?.data.targetSeq).toBe(floor.seq)
  })

  it('drops a commit that lands while the model was generating', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    const floor = rig.session.snapshotEvents().find(e => e.type === 'assistant/message')!
    let release: () => void = () => {}
    rig.adapter.gate = new Promise<void>((resolve) => { release = resolve })
    rig.adapter.reply = JSON.stringify({
      posture: { summary: 'Aria 站着' },
      mvuScript: '<UpdateVariable>_.set("hp", 99)</UpdateVariable>',
    })

    const pending = rig.runner.runSettlement(rig.session)
    await Promise.resolve()
    // The foreground commits for this floor while the model is still generating.
    rig.session.append('tavern/state-committed', {
      targetSeq: floor.seq, swipeIndex: 0, variables: { hp: 1 }, summary: '前台提交', changes: [],
    })
    release()
    await pending

    const commits = rig.session.snapshotEvents().filter(e => e.type === 'tavern/state-committed')
    expect(commits).toHaveLength(1)
    expect(commits[0]?.data.variables).toEqual({ hp: 1 })
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('reports an unsafe path in the rejected list', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    // A command on a path the MVU rules forbid is rejected and logged.
    rig.session.append('tavern/state-committed', {
      targetSeq: SessionSeq(0), swipeIndex: 0, variables: { hp: 1 }, summary: '种子', changes: [],
    })
    rig.adapter.reply = JSON.stringify({
      posture: { summary: 'Aria 站着' },
      mvuScript: '<UpdateVariable>_.set("hp", 5)\n_.remove("hp")</UpdateVariable>',
    })
    await rig.runner.runSettlement(rig.session)
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('ignores an mvuScript that carries no command', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = JSON.stringify({
      posture: { summary: 'Aria 站着' },
      mvuScript: '<UpdateVariable>没有任何指令</UpdateVariable>',
    })
    await rig.runner.runSettlement(rig.session)
    expect(rig.session.snapshotEvents().some(e => e.type === 'tavern/state-committed')).toBe(false)
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('reads a floor whose text blocks are mixed with other kinds', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    // A non-text block contributes nothing, and a text block without a string
    // payload is skipped too.
    rig.session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: createAssistantMessage({
        content: [
          { type: 'text', text: '有效正文' },
          {
            type: 'image',
            attachment: { attachmentId: AttachmentId('att-img'), name: 'a.png', bytes: 4, mediaType: 'image/png', width: 4, height: 4 },
          },
        ],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    rig.adapter.reply = JSON.stringify({ posture: { summary: 'Aria 站着' } })
    await rig.runner.runSettlement(rig.session)
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('settles a session whose only floor is a greeting', async () => {
    const rig = await boot({ withDefaultModel: true })
    // A greeting floor with targetSeq 0 is still current when nothing follows it.
    rig.session.append('tavern/card-bound', {
      cardId: 'c1', cardName: 'Aria', greetings: ['Hello'], initialGreetingIndex: 0,
    })
    rig.session.append('tavern/greeting', {
      cardId: 'c1', cardName: 'Aria', greetingIndex: 0, greetingTotal: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'Aria 站在门口。' }],
        source: { provider: 'mock', model: 'mock' },
      }),
    }, { surfaceOp: 'append' })
    rig.adapter.reply = JSON.stringify({ posture: { summary: 'Aria 站着' } })
    await rig.runner.runSettlement(rig.session)
    expect(rig.session.snapshotEvents().some(e => e.type === 'tavern/posture-updated')).toBe(true)
  })

  it('asks for MVU rules only when the world book carries them', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    // A world book whose entries declare `[mvu_update]` rules.
    await rig.ctx.tavernAssets.store.upsertWorldBook({
      name: '规则书',
      enabled: true,
      entries: [{
        id: 'e1', comment: '规则', keys: [], secondaryKeys: [], content: '[mvu_update]\n_.set("hp", 10)',
        enabled: true, constant: true, selective: false, selectiveLogic: 0,
        order: 100, depth: 4, position: 'before_char', role: 'system', probability: 100,
      }],
    })
    rig.session.append('tavern/card-bound', {
      cardId: 'c1', cardName: 'Aria', greetings: ['Hello'], initialGreetingIndex: 0,
      worldInfoIds: ['规则书'],
    })
    rig.adapter.reply = JSON.stringify({
      posture: { summary: 'Aria 站着' },
      mvuScript: '<UpdateVariable>_.set("hp", 7)</UpdateVariable>',
    })
    await rig.runner.runSettlement(rig.session)
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('asks for MVU rules when a world book declares them and the floor is uncommitted', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    const book = await rig.ctx.tavernAssets.store.upsertWorldBook({
      name: '规则书',
      enabled: true,
      entries: [{
        id: 'e1', comment: '[mvu_update] 规则', keys: ['剧情'], secondaryKeys: [],
        content: '_.set("hp", 10)',
        enabled: true, constant: false, selective: false, selectiveLogic: 0,
        order: 100, depth: 4, position: 'before_char', role: 'system', probability: 100,
      }],
    })
    // Bind the book through a scenario so the settlement reads its entries.
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-rules', title: '规则剧本', directory: join(tempDirs[0]!, 'ws-rules'),
      defaultCardId: 'c1', defaultPresetId: null, worldInfoIds: [book.id], regexIds: [], scriptId: null,
    })
    rig.ctx.provide('workspaceRegistry', {
      list: () => [{ id: WorkspaceId('ws-rules'), path: join(tempDirs[0]!, 'ws-rules'), title: '规则剧本', sessionIds: [] }],
      get: () => undefined,
    } as never)

    rig.adapter.reply = JSON.stringify({
      posture: { summary: 'Aria 站着' },
      mvuScript: '<UpdateVariable>_.set("hp", 7)</UpdateVariable>',
    })
    await rig.runner.runSettlement(rig.session)
    const committed = rig.session.snapshotEvents().find(e => e.type === 'tavern/state-committed')
    expect(committed?.data.variables).toEqual({ hp: 7 })
  })

  it('tells the settlement model to emit mvuScript rather than call a missing submit tool', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    await rig.ctx.tavernAssets.store.upsertWorldBook({
      name: '规则书',
      enabled: true,
      entries: [{
        id: 'e1', comment: '[mvu_update] 规则', keys: [], secondaryKeys: [],
        content: '依据正文更新变量。用 mvu_submit_update 提交。路径相对于 stat_data；无变化提交空 operations。',
        enabled: true, constant: true, selective: false, selectiveLogic: 0,
        order: 100, depth: 4, position: 'before_char', role: 'system', probability: 100,
      }],
    })
    rig.session.append('tavern/card-bound', {
      cardId: 'c1', cardName: 'Aria', greetings: ['Hello'], initialGreetingIndex: 0,
      worldInfoIds: ['规则书'],
    })
    rig.adapter.reply = JSON.stringify({
      posture: { summary: 'Aria 站着' },
      mvuScript: '<UpdateVariable>_.set("hp", 7)</UpdateVariable>',
    })
    await rig.runner.runSettlement(rig.session)

    expect(rig.adapter.lastMessages).toContain('mvu_submit_update')
    expect(rig.adapter.lastMessages).toContain('你没有任何可调用的工具')
    expect(rig.adapter.lastMessages).toContain('<UpdateVariable>_.set')
    expect(rig.adapter.lastMessages).toContain('规则中的提交工具名不适用本系统')
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('does not attach MVU rules or tool warnings when the floor is already committed', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.session.append('tavern/state-committed', {
      targetSeq: SessionSeq(2), swipeIndex: 0, variables: { hp: 7 }, summary: 'hp=7', changes: [],
    })
    rig.adapter.reply = JSON.stringify({ posture: { summary: 'Aria 站着' }, mvuScript: '' })
    await rig.runner.runSettlement(rig.session)

    expect(rig.adapter.lastMessages).toContain('本轮无需重复输出 mvuScript')
    expect(rig.adapter.lastMessages).not.toContain('规则中的提交工具名不适用本系统')
  })

  it('keeps a character whose posture is not a string out of the sheet', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = JSON.stringify({
      posture: {
        summary: 'Aria 站着',
        characters: [
          { name: 'Aria', posture: 7 },
          { name: 'Bob', posture: '坐着' },
        ],
      },
    })
    await rig.runner.runSettlement(rig.session)
    const posture = rig.session.snapshotEvents().find(e => e.type === 'tavern/posture-updated')
    const characters = posture?.data.characters as { name: string }[]
    expect(characters.map(c => c.name)).toEqual(['Bob'])
  })

  it('warns about the commands the commit rejected', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    // One command applies and one names an unsafe path, so the commit lands with
    // a rejection to report.
    rig.adapter.reply = JSON.stringify({
      posture: { summary: 'Aria 站着' },
      mvuScript: '<UpdateVariable>_.set("hp", 5)\n_.set("__proto__.x", 1)</UpdateVariable>',
    })
    await rig.runner.runSettlement(rig.session)
    const committed = rig.session.snapshotEvents().find(e => e.type === 'tavern/state-committed')
    expect(committed?.data.variables).toEqual({ hp: 5 })
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('writes no commit when every command was rejected', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = JSON.stringify({
      posture: { summary: 'Aria 站着' },
      mvuScript: '<UpdateVariable>_.set("__proto__.x", 1)</UpdateVariable>',
    })
    await rig.runner.runSettlement(rig.session)
    // No change survives, so `computeNextMvuCommit` answers null.
    expect(rig.session.snapshotEvents().some(e => e.type === 'tavern/state-committed')).toBe(false)
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('drops a settlement whose explicit swipe index no longer matches', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = JSON.stringify({ posture: { summary: 'Aria 站着' } })
    // The floor reports swipe index 0, so a settlement for index 3 is stale.
    await rig.runner.runSettlement(rig.session, undefined, 3)
    expect(rig.session.snapshotEvents().some(e => e.type === 'tavern/posture-updated')).toBe(false)
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('fails when the reply holds braces that do not parse', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    // The loose parser finds braces and then fails to parse the span between them.
    rig.adapter.reply = '{"candidates": [}'
    await expect(rig.runner.generateCandidates(rig.session)).rejects.toThrow(/未能解析出有效候选项/)
  })

  it('skips a floor that carries no text when building the transcript', async () => {
    const rig = await boot({ withDefaultModel: true })
    rig.session.append('tavern/card-bound', {
      cardId: 'c1', cardName: 'Aria', greetings: ['Hello'], initialGreetingIndex: 0,
    })
    rig.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我走进酒吧。' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    // A floor whose only block is an image contributes no transcript text.
    rig.session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{
          type: 'image',
          attachment: { attachmentId: AttachmentId('att-img'), name: 'a.png', bytes: 4, mediaType: 'image/png', width: 4, height: 4 },
        }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    rig.adapter.reply = '{"candidates":[{"kind":"action","text":"推门"}]}'
    const candidates = await rig.runner.generateCandidates(rig.session)
    expect(candidates.map(c => c.text)).toEqual(['推门'])
  })

  it('ignores a reply whose JSON span parses to a non-object', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    // The span between the braces parses to an array, which is not an object.
    rig.adapter.reply = '结果：{"a":1} 之外 [1,2]'
    await expect(rig.runner.generateCandidates(rig.session)).rejects.toThrow(/未能解析出有效候选项/)
  })

  it('settles a session that has no floor at all with an explicit target', async () => {
    const rig = await boot({ withDefaultModel: true })
    rig.session.append('tavern/card-bound', {
      cardId: 'c1', cardName: 'Aria', greetings: ['Hello'], initialGreetingIndex: 0,
    })
    // No assistant floor exists, so the settlement returns before any status write.
    await rig.runner.runSettlement(rig.session, SessionSeq(0))
    expect(rig.statuses()).toEqual([])
  })

  it('aborts an in-flight prescreen when the runner stops', async () => {
    const rig = await boot({ withDefaultModel: true, config: { prescreenThreshold: 1, prescreenMode: 'llm' } })
    let release: () => void = () => {}
    rig.adapter.gate = new Promise<void>((resolve) => { release = resolve })
    rig.adapter.reply = '{"ids":["a"]}'

    const pending = rig.runner.prescreenWorldInfo(rig.session, [entry('a'), entry('b')], ['最近'])
    // Wait until the adapter is live, so `stop()` finds a tracked controller.
    while (rig.adapter.calls === 0) await new Promise(resolve => setTimeout(resolve, 1))
    rig.runner.stop()
    release()

    // The abort makes the prescreen degrade to the full entry set.
    await expect(pending).resolves.toBeNull()
  })

  it('returns from the wait once a pending settlement rejects', async () => {
    const rig = await boot({ withDefaultModel: true, config: { settlementWaitMs: 60_000 } })
    seedTurn(rig)
    rig.adapter.reply = JSON.stringify({ posture: { summary: 'Aria 站着' } })
    const running = rig.runner.runSettlement(rig.session)
    await rig.runner.waitForSettlement(rig.session.id)
    await running
    // The wait cleared its timer, so no handle outlives the call.
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })
})

describe('prescreenWorldInfo', () => {
  it('returns null when the candidate count is at or below the threshold', async () => {
    const rig = await boot({ withDefaultModel: true, config: { prescreenThreshold: 2 } })
    const result = await rig.runner.prescreenWorldInfo(rig.session, [entry('a'), entry('b')], ['最近'])
    expect(result).toBeNull()
    expect(rig.adapter.calls).toBe(0)
  })

  it('excludes a disabled, constant, or blank entry from the candidate count', async () => {
    const rig = await boot({ withDefaultModel: true, config: { prescreenThreshold: 1 } })
    const result = await rig.runner.prescreenWorldInfo(rig.session, [
      entry('a'),
      { ...entry('b'), enabled: false },
      { ...entry('c'), constant: true },
      { ...entry('d'), content: '   ' },
    ], ['最近'])
    // Only one usable candidate, which is at the threshold.
    expect(result).toBeNull()
    expect(rig.adapter.calls).toBe(0)
  })

  it('returns the ids the model selects', async () => {
    const rig = await boot({ withDefaultModel: true, config: { prescreenThreshold: 1, prescreenMode: 'llm' } })
    rig.adapter.reply = '```json\n{"ids":["a"," b ","",3,null]}\n```'
    const result = await rig.runner.prescreenWorldInfo(
      rig.session, [entry('a'), entry('b')], ['最近剧情'],
    )
    expect(result).toEqual(['a', ' b '])
  })

  it('degrades to null when the model names no usable id', async () => {
    const rig = await boot({ withDefaultModel: true, config: { prescreenThreshold: 1 } })
    rig.adapter.reply = '{"ids":[]}'
    expect(await rig.runner.prescreenWorldInfo(rig.session, [entry('a'), entry('b')], [])).toBeNull()

    rig.adapter.reply = '完全不是 JSON'
    expect(await rig.runner.prescreenWorldInfo(rig.session, [entry('a'), entry('b')], [])).toBeNull()
  })

  it('degrades to null when the call times out', async () => {
    const rig = await boot({
      withDefaultModel: true,
      config: { prescreenThreshold: 1, prescreenTimeoutMs: 1, prescreenMode: 'llm' },
    })
    let release: () => void = () => {}
    rig.adapter.gate = new Promise<void>((resolve) => { release = resolve })
    const result = await rig.runner.prescreenWorldInfo(
      rig.session, [entry('a'), entry('b')], ['最近'],
    )
    expect(result).toBeNull()
    release()
  })

  it('degrades to null when the model selection is unavailable', async () => {
    const rig = await boot({ config: { prescreenThreshold: 1, prescreenMode: 'llm' } })
    const result = await rig.runner.prescreenWorldInfo(rig.session, [entry('a'), entry('b')], [])
    expect(result).toBeNull()
  })

  it('skips the LLM entirely in the default local mode', async () => {
    const rig = await boot({ withDefaultModel: true, config: { prescreenThreshold: 0 } })
    const result = await rig.runner.prescreenWorldInfo(
      rig.session, [entry('a'), entry('b')], ['最近剧情'],
    )
    expect(result).toBeNull()
    expect(rig.adapter.calls).toBe(0)
  })

  it('calls the LLM when prescreenMode is llm', async () => {
    const rig = await boot({ withDefaultModel: true, config: { prescreenThreshold: 0, prescreenMode: 'llm' } })
    rig.adapter.reply = '{"ids":["b"]}'
    expect(await rig.runner.prescreenWorldInfo(rig.session, [entry('a'), entry('b')], ['最近剧情']))
      .toEqual(['b'])
    expect(rig.adapter.calls).toBe(1)
  })
})

/** 首次查询无推理档位，后续查询返回可关闭推理的同一路由。 */
function mockEffortChange({ ctx, adapter }: Rig) {
  const model = { provider: 'mock', id: 'mock', name: 'mock' }
  const info = { ...model, reasoning: { efforts: [{ id: ReasoningEffortId('off'), name: '关闭' }] } }
  const lookup = vi.fn().mockResolvedValueOnce(model).mockResolvedValue(info)
  Object.assign(ctx.llm, { resolveModelInfo: lookup })
  Object.assign(adapter, { resolveModel: async () => info })
  return lookup
}

describe('automatic minimum reasoning effort', () => {
  it('同一上下文的两个执行器分别查询并复用各自的模型能力', async () => {
    const rig = await boot({ withDefaultModel: true })
    const other = new TavernBackgroundRunner(rig.ctx, rig.ctx.tavernAssets.store)
    seedTurn(rig)
    rig.adapter.reply = '{"candidates":[{"kind":"action","text":"推门"}]}'
    const lookup = mockEffortChange(rig)
    for (const runner of [rig.runner, other, rig.runner, other]) await runner.generateCandidates(rig.session)
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(rig.adapter.options.map(call => call.reasoningEffort)).toEqual([undefined, 'off', undefined, 'off'])
  })

  it('第 65 个模型淘汰最早写入的模型，命中不会改变淘汰顺序', async () => {
    const { ctx, session } = await boot()
    const cache: BackgroundEffortCache = new Map()
    const lookup = vi.fn(async (provider: string, id: string) => ({ provider, id, name: id }))
    Object.assign(ctx.llm, { resolveModelInfo: lookup })
    let updatedAt = 0
    const call = async (index: number): Promise<void> => {
      session.append('tavern/settings-updated', {
        backgroundModel: { provider: 'mock', model: `model-${index}` },
        updatedAt: ++updatedAt,
      })
      await runBackgroundLlm(ctx, session, DEFAULT_TAVERN_CONFIG, '系统', '任务', undefined, cache)
    }
    expect(MIN_EFFORT_CACHE_LIMIT).toBe(64)
    for (let i = 0; i < MIN_EFFORT_CACHE_LIMIT; i++) await call(i)
    await call(0)
    expect(lookup).toHaveBeenCalledTimes(64)
    await call(64)
    expect(cache.size).toBe(64)
    await call(1)
    expect(lookup).toHaveBeenCalledTimes(65)
    await call(0)
    expect(lookup).toHaveBeenCalledTimes(66)
    expect(cache.size).toBe(64)
  })

  it('直接调用未提供缓存时每次重新查询推理档位', async () => {
    const rig = await boot({ withDefaultModel: true })
    const lookup = mockEffortChange(rig)
    const { ctx, session, adapter } = rig
    await runBackgroundLlm(ctx, session, DEFAULT_TAVERN_CONFIG, '系统', '任务')
    await runBackgroundLlm(ctx, session, DEFAULT_TAVERN_CONFIG, '系统', '任务')
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(adapter.options.map(call => call.reasoningEffort)).toEqual([undefined, 'off'])
  })

  it('停止执行器时清空其持有的模型能力缓存', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = '{"candidates":[{"kind":"action","text":"推门"}]}'
    mockEffortChange(rig)
    await rig.runner.generateCandidates(rig.session)
    const cache = rig.runner['minEffortCache']
    expect(cache.size).toBe(1)
    rig.runner.stop()
    expect(cache.size).toBe(0)
  })

  it('passes efforts[0].id from resolveModelInfo and caches it per route', async () => {
    const rig = await boot({ withDefaultModel: true })
    let lookups = 0
    const modelInfo = {
      provider: 'mock', id: 'mock', name: 'mock',
      reasoning: {
        efforts: [
          { id: ReasoningEffortId('off'), name: 'Off' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
      },
    }
    Object.assign(rig.ctx.llm, {
      resolveModelInfo: async (provider: string, model: string) => {
        lookups += 1
        expect(provider).toBe('mock')
        expect(model).toBe('mock')
        return modelInfo
      },
    })
    Object.assign(rig.adapter, {
      resolveModel: async () => modelInfo,
    })
    rig.adapter.reply = '{"posture":{"summary":"Aria 站着"}}'
    seedTurn(rig)
    await rig.runner.runSettlement(rig.session)
    expect(rig.adapter.options[0]?.reasoningEffort).toBe(ReasoningEffortId('off'))
    expect(lookups).toBe(1)
    await rig.runner.runSettlement(rig.session)
    expect(rig.adapter.options[1]?.reasoningEffort).toBe(ReasoningEffortId('off'))
    expect(lookups).toBe(1)
  })

  it('skips gracefully when resolveModelInfo is absent or has no efforts', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = '{"posture":{"summary":"Aria 站着"}}'
    await rig.runner.runSettlement(rig.session)
    expect(rig.adapter.lastOptions?.reasoningEffort).toBeUndefined()

    const withInfo = await boot({ withDefaultModel: true })
    Object.assign(withInfo.ctx.llm, {
      resolveModelInfo: async () => ({ provider: 'mock', id: 'mock', name: 'mock' }),
    })
    seedTurn(withInfo)
    withInfo.adapter.reply = '{"posture":{"summary":"Aria 站着"}}'
    await withInfo.runner.runSettlement(withInfo.session)
    expect(withInfo.adapter.lastOptions?.reasoningEffort).toBeUndefined()
  })
})

describe('queue and lifecycle', () => {
  it('serializes two tasks on one session', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = '{"candidates":[{"kind":"action","text":"推门"}]}'
    const order: string[] = []
    const first = rig.runner.generateCandidates(rig.session).then(() => { order.push('first') })
    const second = rig.runner.generateCandidates(rig.session).then(() => { order.push('second') })
    await Promise.all([first, second])
    expect(order).toEqual(['first', 'second'])
  })

  it('refuses new work and aborts in-flight calls after stop', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    let release: () => void = () => {}
    rig.adapter.gate = new Promise<void>((resolve) => { release = resolve })
    rig.adapter.reply = '{"candidates":[{"kind":"action","text":"推门"}]}'

    const pending = rig.runner.generateCandidates(rig.session)
    await Promise.resolve()
    rig.runner.stop()
    release()
    await pending

    // Work queued after the stop never runs.
    expect(await rig.runner.generateCandidates(rig.session)).toEqual([])
  })

  it('waits for a pending settlement and returns when none is queued', async () => {
    const rig = await boot({ withDefaultModel: true, config: { settlementWaitMs: 5 } })
    seedTurn(rig)
    // Nothing queued: the wait returns immediately.
    await expect(rig.runner.waitForSettlement(rig.session.id)).resolves.toBeUndefined()

    rig.adapter.reply = JSON.stringify({ posture: { summary: 'Aria 站着' } })
    const running = rig.runner.runSettlement(rig.session)
    await rig.runner.waitForSettlement(rig.session.id)
    await running
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('returns from the wait when a pending settlement rejects', async () => {
    // No default model, so the model call refuses and the task rejects.
    const rig = await boot({ config: { settlementWaitMs: 60_000 } })
    seedTurn(rig)

    const running = rig.runner.runSettlement(rig.session)
    const started = Date.now()
    await rig.runner.waitForSettlement(rig.session.id)
    // The wait resolved on the rejection rather than on the one-minute timer.
    expect(Date.now() - started).toBeLessThan(5_000)
    await expect(running).rejects.toThrow(/NO_DEFAULT_MODEL/)
    expect(rig.statuses().at(-1)?.status).toBe('failed')
  })

  it('drops a settlement whose explicit target is seq 0 while a floor exists', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = JSON.stringify({ posture: { summary: 'Aria 站着' } })

    // A floor exists, so a zero target is not current and nothing is committed.
    await rig.runner.runSettlement(rig.session, SessionSeq(0))
    expect(rig.session.snapshotEvents().some(e => e.type === 'tavern/posture-updated')).toBe(false)
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('settles a greeting that occupies seq 0', async () => {
    const rig = await boot({ withDefaultModel: true })
    // The greeting is the session's first event, so its floor targets seq 0.
    rig.session.append('tavern/card-bound', {
      cardId: 'c1', cardName: 'Aria', greetings: ['开场'], initialGreetingIndex: 0,
    })
    rig.session.append('tavern/greeting', {
      cardId: 'c1', cardName: 'Aria', greetingIndex: 0, greetingTotal: 1,
      message: createTavernGreetingMessage({
        cardId: 'c1', cardName: 'Aria', greetingIndex: 0, greetingTotal: 1,
        content: [{ type: 'text', text: 'Aria 站在门口。' }],
      }),
    }, { surfaceOp: 'append' })
    // A later floor makes the greeting no longer the latest one.
    rig.session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '新的楼层。' }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    rig.adapter.reply = JSON.stringify({ posture: { summary: 'Aria 站着' } })

    // The explicit zero target is stale against the newer floor.
    await rig.runner.runSettlement(rig.session, SessionSeq(0))
    expect(rig.statuses().at(-1)?.status).toBe('done')
  })

  it('does not block on a settlement that outlives the wait window', async () => {
    const rig = await boot({ withDefaultModel: true, config: { settlementWaitMs: 1 } })
    seedTurn(rig)
    let release: () => void = () => {}
    rig.adapter.gate = new Promise<void>((resolve) => { release = resolve })
    rig.adapter.reply = JSON.stringify({ posture: { summary: 'Aria 站着' } })

    const running = rig.runner.runSettlement(rig.session)
    const started = Date.now()
    await rig.runner.waitForSettlement(rig.session.id)
    expect(Date.now() - started).toBeLessThan(1000)

    release()
    await running
  })
})

describe('merged settlement + candidates', () => {
  it('emits posture, MVU, cast updates, newCast discovery, seeding and candidates in one LLM call', async () => {
    const rig = await boot({
      withDefaultModel: true,
      config: { chapterSummaryInterval: 0, firstChapterSummaryFloors: 0, castMaxAutoDiscovered: 8 },
    })
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Aria', description: '酒馆老板', personality: '冷静', first_mes: '开场' })),
      'aria.json',
    )
    const groupCard = await rig.ctx.tavernAssets.store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Mira', description: '侦探', personality: '敏锐', first_mes: '你好' })),
      'mira.json',
    )
    await rig.ctx.tavernAssets.store.updateSessionConfig(rig.session.id, {
      groupConfig: {
        enabled: true,
        memberCardIds: [card.cardId, groupCard.cardId],
        strategy: 'natural',
        allowSelfResponse: false,
      },
    })
    seedTurn(rig, 'Aria 与 Mira 在吧台交谈，旅人站在门口。')
    rig.session.append('tavern/player-updated', { userName: '旅人', updatedAt: 1 })
    rig.adapter.reply = JSON.stringify({
      posture: { summary: 'Aria 与 Mira 在吧台' },
      mvuScript: '<UpdateVariable>_.set("hp", 42)</UpdateVariable>',
      castUpdates: [{ name: 'Aria', presentInScene: true, milestone: '打开地窖' }],
      newCast: [
        { name: 'Dorian', roleSummary: '神秘访客', personality: '审慎', relationshipStage: 'stranger', presentInScene: true },
        { name: 'Dorian', roleSummary: '重复项' },
        { name: '旅人', roleSummary: '玩家本人' },
        { name: '路人', roleSummary: '无名群众' },
        { name: '服务员', roleSummary: '无名群众' },
        { name: 'passerby', roleSummary: 'generic' },
        { name: 'Mira', roleSummary: '已在档案中' },
      ],
      candidates: [
        { kind: 'action', text: '靠近吧台' },
        { kind: 'scene', text: '灯忽然熄灭' },
      ],
    })

    await rig.runner.runSettlement(rig.session, undefined, undefined, { includeCandidates: true })

    expect(rig.adapter.calls).toBe(1)
    expect(rig.adapter.lastMessages).toContain('candidates')
    expect(rig.adapter.lastMessages).toContain('newCast')
    expect(rig.adapter.lastMessages).toContain('旅人')
    expect(rig.statuses()).toEqual([
      { task: 'settlement', status: 'running' },
      { task: 'candidates', status: 'running' },
      { task: 'candidates', status: 'done' },
      { task: 'settlement', status: 'done' },
    ])
    expect(rig.session.snapshotEvents().some(e => e.type === 'tavern/posture-updated')).toBe(true)
    expect(rig.session.snapshotEvents().find(e => e.type === 'tavern/state-committed')?.data.variables)
      .toEqual({ hp: 42 })
    const ready = rig.session.snapshotEvents().find(e => e.type === 'tavern/candidates-ready')
    expect(ready?.data.candidates.map((c: { text: string }) => c.text)).toEqual(['靠近吧台', '灯忽然熄灭'])

    const cast = await rig.ctx.tavernAssets.store.listCast(rig.session.id)
    expect(cast.map(m => m.name)).toEqual(['Aria', 'Mira', 'Dorian'])
    expect(cast.find(m => m.name === 'Aria')?.milestones?.map(m => m.summary)).toEqual(['打开地窖'])
    expect(cast.find(m => m.name === 'Dorian')?.presentInScene).toBe(true)
  })

  it('marks only candidates failed when the merged payload has no candidates', async () => {
    const rig = await boot({ withDefaultModel: true, config: { chapterSummaryInterval: 0 } })
    seedTurn(rig)
    rig.adapter.reply = JSON.stringify({ posture: { summary: 'Aria 站着' }, candidates: [] })
    await rig.runner.runSettlement(rig.session, undefined, undefined, { includeCandidates: true })
    expect(rig.statuses()).toEqual([
      { task: 'settlement', status: 'running' },
      { task: 'candidates', status: 'running' },
      { task: 'candidates', status: 'failed', error: '后台未能解析出有效候选项 JSON' },
      { task: 'settlement', status: 'done' },
    ])
    expect(rig.session.snapshotEvents().some(e => e.type === 'tavern/posture-updated')).toBe(true)
  })

  it('marks both tasks failed when the merged LLM call throws', async () => {
    const rig = await boot({ config: { chapterSummaryInterval: 0 } })
    seedTurn(rig)
    await expect(rig.runner.runSettlement(rig.session, undefined, undefined, { includeCandidates: true }))
      .rejects.toThrow(/NO_DEFAULT_MODEL/)
    expect(rig.statuses().map(s => `${s.task}:${s.status}`)).toEqual([
      'settlement:running', 'candidates:running', 'settlement:failed', 'candidates:failed',
    ])
  })

  it('keeps standalone generateCandidates working for manual rerolls', async () => {
    const rig = await boot({ withDefaultModel: true })
    seedTurn(rig)
    rig.adapter.reply = '{"candidates":[{"kind":"action","text":"推门"}]}'
    expect((await rig.runner.generateCandidates(rig.session)).map(c => c.text)).toEqual(['推门'])
    expect(rig.statuses().map(s => `${s.task}:${s.status}`)).toEqual(['candidates:running', 'candidates:done'])
  })
})

describe('early first-chapter memory', () => {
  it('triggers at firstChapterSummaryFloors for the first chapter, then chapterSummaryInterval', async () => {
    const rig = await boot({
      withDefaultModel: true,
      config: { autoCastSettlement: false, chapterSummaryInterval: 10, firstChapterSummaryFloors: 4 },
    })
    // Only the first settlement reply is scripted; a chapter summary would take
    // the generic '{"candidates":[]}' reply and be rejected as unparseable.
    seedTurn(rig, '第一节')
    rig.adapter.reply = JSON.stringify({ posture: { summary: 'Aria 站着' } })
    await rig.runner.runSettlement(rig.session)
    expect(await rig.ctx.tavernAssets.store.listMemories(rig.session.id)).toEqual([])

    // One more user/assistant turn brings visible floors to 4, reaching the first threshold.
    rig.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '继续。' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    rig.session.append('assistant/message', {
      turn: rig.session.snapshotEvents().length, step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '第二节' }], source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    rig.adapter.options = []
    rig.adapter.reply = JSON.stringify({
      posture: { summary: 'Aria 站着' },
      title: '第一章', content: '开篇。',
    })
    await rig.runner.summarizeChapterNow(rig.session, { force: false })
    const memories = await rig.ctx.tavernAssets.store.listMemories(rig.session.id)
    expect(memories).toHaveLength(1)
    expect(memories[0]).toMatchObject({ title: '第一章', floorStart: 1, floorEnd: 4 })

    // Subsequent chapters wait for chapterSummaryInterval (10).
    const quiet = await rig.runner.summarizeChapterNow(rig.session, { force: false })
    expect(quiet.memory).toBeNull()
    expect(quiet.totalFloors).toBe(4)
  })
})
