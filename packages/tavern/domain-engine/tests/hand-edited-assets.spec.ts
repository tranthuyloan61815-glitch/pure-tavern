/**
 * The assembly and creator-tool branches that a hand-edited asset record
 * reaches: a preset without its World Info fields, a card without greetings, and
 * a regex rule without a placement.
 *
 * Each case writes the record straight to disk, because the store's write path
 * fills these fields and only a record it did not write can omit them.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, {
  LlmAdapter,
  ToolCallId,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import ToolRuntime, { type ToolExecutionToken, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { afterEach, describe, expect, it } from 'vitest'
import { buildTavernCreatorTools } from '../src/creator-tools.ts'
import { assembleTavernMessages } from '../src/prompt-assembler.ts'
import { DEFAULT_TAVERN_CONFIG } from '../src/config.ts'

class SilentAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** A booted context with an agent, a store, and the creator tools. */
interface Rig {
  readonly ctx: Context
  readonly dir: string
  readonly session: ReturnType<Context['sessions']['create']>
  readonly execCtx: ToolRunContext
  readonly call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
}

/** Boot a rig over a fresh asset directory. */
async function boot(): Promise<Rig> {
  const base = await mkdtemp(join(tmpdir(), 'tavern-handedit-'))
  tempDirs.push(base)
  const dir = join(base, 'assets')
  const ctx = new Context()
  contexts.push(ctx)

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {
    includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: '',
  })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
  ctx.llm.registerAdapter(['mock'], new SilentAdapter())

  const { agent } = await ctx.agents.create({
    sessionId: SessionId('sess-handedit'),
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  const tools = new Map(buildTavernCreatorTools(ctx).map(t => [t.name, t]))
  const execCtx: ToolRunContext = {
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
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const tool = tools.get(name)
    if (tool === undefined) throw new Error(`tool not registered: ${name}`)
    return JSON.parse(await tool.execute(args, execCtx) as string) as Record<string, unknown>
  }
  return { ctx, dir, session: agent.session, execCtx, call }
}

describe('a preset written by hand', () => {
  it('omits both World Info fields, so assembly falls back to the config', async () => {
    const rig = await boot()
    const store = rig.ctx.tavernAssets.store
    const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
      name: 'Aria', first_mes: '开场',
      character_book: {
        entries: [{ uid: 1, keys: ['钥匙'], content: '默认扫描深度命中', enabled: true }],
      },
    })), 'a.json')

    // A preset file the store did not write, carrying neither field.
    await writeFile(join(rig.dir, 'presets', 'hand.json'), JSON.stringify({
      id: 'hand', name: 'Hand', sampling: {}, promptOrder: ['worldInfoBefore'],
      prompts: [{
        identifier: 'worldInfoBefore', name: 'W', role: 'system',
        content: '', enabled: true, marker: true,
      }],
      createdAt: 0, updatedAt: 0,
    }))
    const preset = await store.getPreset('hand')
    expect(preset.wiScanDepth).toBeUndefined()
    expect(preset.wiRecursive).toBeUndefined()

    rig.session.append('tavern/card-bound', {
      cardId: card.cardId, cardName: card.name, greetings: ['开场'],
      initialGreetingIndex: 0, presetId: 'hand',
    })

    const messages = await assembleTavernMessages({
      session: rig.session,
      baseMessages: [createUserMessage({ content: [{ type: 'text', text: '钥匙' }], source: { kind: 'user' } })],
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    })
    const text = messages
      .map(m => m.content.map(c => c.type === 'text' ? c.text : '').join(''))
      .join('\n')
    // The entry activates at the configured default scan depth.
    expect(text).toContain('默认扫描深度命中')
  })
})

describe('a card record written by hand', () => {
  it('carries no greetings, and the store reads it back as empty', async () => {
    const rig = await boot()
    const store = rig.ctx.tavernAssets.store
    const card = await store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Aria', first_mes: '开场' })),
      'a.json',
    )
    await writeFile(join(rig.dir, 'cards', `${card.cardId}.json`), JSON.stringify({
      ...card, greetings: [],
    }))
    // The store reads whatever the file holds, so a hand edit that empties the
    // list is visible to every reader.
    expect((await store.getCard(card.cardId))?.greetings).toEqual([])
    expect((await store.listCards())[0]?.greetingCount).toBe(0)
  })
})

describe('a regex rule written by hand', () => {
  it('carries an empty placement, so the preview uses the AI output target', async () => {
    const rig = await boot()
    const store = rig.ctx.tavernAssets.store
    const rule = await store.upsertRegexRule({
      scriptName: '规则', findRegex: '/x/', replaceString: 'y',
    })
    // The store wrote a placement; a hand edit removes it.
    await writeFile(join(rig.dir, 'regex', `${rule.id}.json`), JSON.stringify({
      ...rule, placement: [],
    }))
    expect((await store.listRegexRules())[0]?.placement).toEqual([])

    const created = await rig.call('tavern_upsert_regex', {
      scriptName: '规则', findRegex: '/x/', replaceString: 'y', testSample: 'axb',
    })
    expect(created['previewOutput']).toBe('ayb')
  })
})
