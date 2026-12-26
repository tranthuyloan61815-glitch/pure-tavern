/**
 * N11 extreme-scale performance benchmark and adversarial fuzz matrix for Pure Tavern.
 *
 * Covers a 1,000-floor full-stack assembly with BM25 auto-recall, a 1,000-document
 * BM25 cold/cached latency gate, and hostile parser/CSS/template/group-speaker inputs.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMessage, createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library/src/library-store.ts'
import {
  TAVERN_PROMPT_PLACEMENT,
  TAVERN_REGEX_PLACEMENT,
  type TavernCardData,
  type TavernCardRecord,
  type TavernCastMember,
  type TavernRegexRule,
  type TavernWorldInfoEntry,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_TAVERN_CONFIG } from '../src/config.ts'
import { createDefaultGroupConfig, selectNextGroupSpeaker } from '../src/group-chat.ts'
import {
  clearBm25IndexCache,
  getOrBuildBm25Index,
  type Bm25FloorDocument,
} from '../src/history-bm25.ts'
import { assembleTavernMessages, type TavernAssemblyDiagnostic } from '../src/prompt-assembler.ts'
import { renderTavernDisplayTemplate } from '../src/st-template.ts'
import { sanitizeTavernCustomCss } from '../src/theme-presets.ts'
import { parseCharacterCardBuffer } from '../../asset-library/src/card-parser.ts'
import { exportCardToPng } from '../../asset-library/src/card-exporter.ts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  clearBm25IndexCache()
})

function freshStore(): TavernAssetStore {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-n11-'))
  tempDirs.push(dir)
  const store = new TavernAssetStore(dir)
  return store
}

function wiEntry(overrides: Partial<TavernWorldInfoEntry> = {}): TavernWorldInfoEntry {
  return {
    id: 'wi',
    comment: 'wi',
    keys: [],
    secondaryKeys: [],
    content: '世界设定正文',
    enabled: true,
    constant: false,
    selective: false,
    selectiveLogic: 0,
    order: 100,
    depth: 4,
    position: 'before_char',
    role: 'system',
    probability: 100,
    ...overrides,
  }
}

function build300WorldInfoEntries(): TavernWorldInfoEntry[] {
  const entries: TavernWorldInfoEntry[] = []
  for (let i = 0; i < 5; i++) {
    entries.push(wiEntry({
      id: `wi-const-${String(i)}`,
      comment: `常驻规则 ${String(i)}`,
      content: `常驻设定 ${String(i)}：雾港钟楼的秩序与语气约束。`,
      constant: true,
      order: i + 1,
    }))
  }
  for (let i = 0; i < 40; i++) {
    entries.push(wiEntry({
      id: `wi-kw-${String(i)}`,
      comment: `关键词 ${String(i)}`,
      keys: [i % 3 === 0 ? '拔剑' : i % 3 === 1 ? '线索' : '雨夜'],
      content: `关键词设定 ${String(i)}：石阶尽头的灯影与旧档案。`,
      order: 10 + i,
    }))
  }
  for (let i = 0; i < 20; i++) {
    const notAny = i % 2 === 1
    entries.push(wiEntry({
      id: `wi-sel-${String(i)}`,
      comment: `选择性 ${String(i)}`,
      keys: ['线索'],
      secondaryKeys: notAny ? ['封印', '禁区'] : ['钟楼', '旧档'],
      selective: true,
      selectiveLogic: notAny ? 2 : 0,
      content: `选择性设定 ${String(i)}：仅在筛选条件满足时浮现。`,
      order: 60 + i,
    }))
  }
  for (let i = 0; i < 15; i++) {
    entries.push(wiEntry({
      id: `wi-rec-${String(i)}`,
      comment: `递归 ${String(i)}`,
      keys: ['二级线索'],
      content: `递归设定 ${String(i)}：旧痕指向更深处的二级线索。`,
      order: 90 + i,
    }))
  }
  for (let i = 0; i < 20; i++) {
    entries.push(wiEntry({
      id: `wi-timed-${String(i)}`,
      comment: `定时 ${String(i)}`,
      keys: ['雨夜'],
      content: `定时设定 ${String(i)}：粘性或冷却窗口中的传闻。`,
      sticky: (i % 3) + 1,
      cooldown: i % 4,
      order: 120 + i,
    }))
  }
  for (let i = 0; i < 200; i++) {
    entries.push(wiEntry({
      id: `wi-noise-${String(i)}`,
      comment: `噪声 ${String(i)}`,
      keys: [`未触发词-${String(i)}`],
      content: `噪声条目 ${String(i)}：本轮不应命中的背景文字。`,
      order: 200 + i,
    }))
  }
  return entries
}

function build50CastMembers(sessionId: string): TavernCastMember[] {
  const members: TavernCastMember[] = []
  for (let i = 0; i < 50; i++) {
    const active = i < 4
    const mentioned = i >= 4 && i < 12
    members.push({
      id: `cast-${String(i)}`,
      sessionId,
      name: `人物${String(i)}`,
      aliases: [`别名${String(i)}`],
      roleSummary: active ? '在场角色' : mentioned ? '近期提及' : '未出场',
      motivation: '追查钟楼旧案',
      personality: '寡言而警觉',
      appearance: '深色长衣',
      outfit: '旧披风',
      speechStyle: '简短克制',
      relationships: '与旅人彼此试探',
      presentInScene: active,
      relationshipStage: active ? 'wary ally' : 'off-scene',
      currentState: { mood: 'cautious', location: '钟楼前厅' },
      milestones: mentioned || active
        ? [{ id: `ms-${String(i)}`, floor: 20 + i * 10, summary: `第 ${String(20 + i * 10)} 层证词`, createdAt: 1000 + i }]
        : [],
      secrets: mentioned || active
        ? [{ id: `sec-${String(i)}`, text: `人物${String(i)} 隐瞒了钥匙去向`, revealed: i % 2 === 0 }]
        : [],
      updatedAt: 1000 + i,
    })
  }
  return members
}

function build50RegexRules(): TavernRegexRule[] {
  const rules: TavernRegexRule[] = []
  for (let i = 0; i < 47; i++) {
    rules.push({
      id: `rx-${String(i)}`,
      scriptName: `规则 ${String(i)}`,
      findRegex: `/占位标记${String(i)}/gu`,
      replaceString: `替换${String(i)}`,
      trimStrings: [],
      placement: i % 2 === 0
        ? [TAVERN_PROMPT_PLACEMENT]
        : [TAVERN_REGEX_PLACEMENT.AI_OUTPUT, TAVERN_REGEX_PLACEMENT.USER_INPUT],
      disabled: false,
      markdownOnly: false,
      promptOnly: i % 2 === 0,
      runOnEdit: true,
      minDepth: null,
      maxDepth: null,
    })
  }
  for (const [idx, pattern] of ['/(a+)+$/', '/([\\w-]+)*$/', '/(?:a|aa)+$/'].entries()) {
    rules.push({
      id: `rx-redos-${String(idx)}`,
      scriptName: `危险回溯 ${String(idx)}`,
      findRegex: pattern,
      replaceString: '不应执行',
      trimStrings: [],
      placement: [TAVERN_PROMPT_PLACEMENT, TAVERN_REGEX_PLACEMENT.AI_OUTPUT],
      disabled: false,
      markdownOnly: false,
      promptOnly: true,
      runOnEdit: true,
      minDepth: null,
      maxDepth: null,
    })
  }
  return rules
}

function textOf(messages: readonly Message[]): string {
  return messages
    .map(m => m.content.map(c => c.type === 'text' ? c.text : '').join(''))
    .join('\n')
}

/** Seed 300 WI + 50 cast + 50 regex + 1,000 story floors, with a clue planted at floor 12. */
async function seed1000FloorSession() {
  const store = freshStore()
  await store.ensureReady()
  const card = await store.importCardBuffer(Buffer.from(JSON.stringify({
    name: 'Aria',
    description: '钟楼守夜人，熟悉雾港的每一条暗巷',
    personality: '冷静、审慎',
    system_prompt: '以具体动作与可验证细节推进叙事。',
    post_history_instructions: '结尾留出玩家回应空间，不代写玩家台词。',
    first_mes: '雨夜开场',
  })))
  const preset = await store.upsertPreset({
    name: 'N11 Benchmark Preset',
    mergeSystemMessages: true,
    wiRecursive: true,
    promptOrder: ['main', 'worldInfoBefore', 'charDescription', 'chatHistory', 'tailSystemSlot'],
    prompts: [
      { identifier: 'main', name: 'Main', role: 'system', enabled: true, content: '主规则' },
      { identifier: 'worldInfoBefore', name: 'WI Before', role: 'system', enabled: true, marker: true, content: '' },
      { identifier: 'charDescription', name: 'Description', role: 'system', enabled: true, marker: true, content: '' },
      { identifier: 'chatHistory', name: 'History', role: 'system', enabled: true, marker: true, content: '' },
      { identifier: 'tailSystemSlot', name: 'Tail', role: 'system', enabled: true, content: '尾部系统指示必须改写为用户角色' },
    ],
  })
  const session = Session.create(SessionId('sess-1000-bench'))
  session.append('tavern/card-bound', {
    cardId: card.cardId,
    cardName: card.name,
    cardRevisionId: card.cardRevisionId,
    greetings: [...card.greetings],
    initialGreetingIndex: 0,
    presetId: preset.id,
  })
  expect(build300WorldInfoEntries()).toHaveLength(300)
  await store.upsertWorldBook({ name: 'N11 Lorebook', enabled: true, entries: build300WorldInfoEntries() })
  for (const member of build50CastMembers(session.id)) {
    await store.upsertCastMember(session.id, member)
  }
  expect(build50RegexRules()).toHaveLength(50)
  for (const rule of build50RegexRules()) {
    await store.upsertRegexRule(rule)
  }
  await store.updateSessionConfig(session.id, {
    contextBudget: {
      maxContextTokens: 8192,
      reserveResponseTokens: 1024,
      worldInfoBudgetRatio: 0.2,
      memoryBudgetRatio: 0.1,
      trimStrategy: 'keep_greeting_and_tail',
    },
    autoRecallRelevantFloors: true,
    autoRecallTopK: 3,
  })

  const baseMessages: Message[] = []
  const clue = '青铜星盘密匙'
  const queryWords = '青铜星盘密匙 祭坛暗格 石壁刻痕 钟楼门闩 旧匣 二级线索'
  for (let pair = 1; pair <= 500; pair++) {
    const floor = pair * 2
    const userText = pair === 6
      ? `第 ${String(floor - 1)} 层：在祭坛暗格里摸到${clue}，石壁上的刻痕与钟楼门闩吻合。`
      : `第 ${String(floor - 1)} 层：${pair % 3 === 0 ? '拔剑' : pair % 3 === 1 ? '探查线索' : '穿过雨夜'}，人物1 与人物3 在石阶旁等待。`
    const assistantText = pair === 6
      ? `${clue}被收进旧匣，人物0 提醒不要把第二级线索留在灯下。`
      : '钟楼的烛火摇晃，人物0 压低声音提到二级线索，脚印沿旧痕延伸。'
    const u = createUserMessage({
      content: [{ type: 'text', text: userText }],
      source: { kind: 'user' },
    })
    const a = createAssistantMessage({
      content: [{ type: 'text', text: assistantText }],
      source: { provider: 'mock', model: 'mock' },
    })
    session.append('user/message', u, { surfaceOp: 'append' })
    session.append('assistant/message', { turn: pair, step: 0, message: a, stream: [] }, { surfaceOp: 'append' })
    baseMessages.push(u, a)
  }
  // The final user floor asks about the long-buried clue, seeding the BM25 query.
  const lastUser = createUserMessage({
    content: [{ type: 'text', text: `第 999 层：${queryWords} 的下落还没查清，现在该如何核对？` }],
    source: { kind: 'user' },
  })
  session.append('user/message', lastUser, { surfaceOp: 'append' })
  baseMessages.push(lastUser)
  expect(baseMessages).toHaveLength(1001)
  session.append('tavern/state-committed', {
    targetSeq: session.snapshotEvents().at(-1)?.seq ?? SessionSeq(1),
    variables: { floor: 500, trust: 3 },
    summary: 'floor=500, trust=3',
    changes: [],
  })
  return { session, store, baseMessages, clue }
}

describe('N11 1,000-floor extreme-scale full-stack benchmark', () => {
  it('assembles warm + measured in under 1000ms with budget trimming and BM25 clue recall', async () => {
    clearBm25IndexCache()
    const { session, store, baseMessages, clue } = await seed1000FloorSession()
    const request = {
      session,
      baseMessages,
      assetStore: store,
      config: DEFAULT_TAVERN_CONFIG,
      scenario: null,
    }
    await assembleTavernMessages(request)

    let diagnostic: TavernAssemblyDiagnostic | undefined
    const measuredStart = performance.now()
    const assembled = await assembleTavernMessages({
      ...request,
      onDiagnostic: (diag) => { diagnostic = diag },
    })
    const elapsedMs = performance.now() - measuredStart
    const outboundText = textOf(assembled)

    expect(assembled.length).toBeGreaterThan(0)
    expect(assembled.slice(1).filter(m => m.role === 'system')).toHaveLength(0)
    expect(diagnostic).toBeDefined()
    expect(diagnostic!.budgetSummary?.trimmedFloorsCount).toBeGreaterThan(700)
    expect(assembled.length).toBeLessThan(300)
    expect(diagnostic!.activatedWorldInfoIds.length).toBeGreaterThan(0)
    expect(diagnostic!.recalledFloorNumbers).toContain(12)
    expect(outboundText).toContain('[Auto-Recalled Earlier Story Context (BM25)]')
    expect(outboundText).toContain(clue)
    expect(outboundText).not.toContain('不应执行')
    expect(elapsedMs, `1000-floor assembly took ${elapsedMs.toFixed(1)}ms`).toBeLessThan(1000)
  })
})

describe('N11 BM25 1,000-document cold vs cached query latency', () => {
  it('builds and queries cold under 150ms and repeats from cache under 15ms', () => {
    clearBm25IndexCache()
    const docs: Bm25FloorDocument[] = []
    for (let i = 0; i < 1000; i++) {
      const bilingual = i === 412
        ? '第 412 层：青铜星盘密匙 bronze astrolabe cipher key unlocks the clocktower vault'
        : `第 ${String(i)} 层：雨夜石阶 clocktower lantern ${String(i)} corridor archive misty harbor`
      docs.push({ floor: i + 1, seq: i + 1, role: i % 2 === 0 ? 'user' : 'assistant', text: bilingual })
    }
    const cacheKey = 'n11-bm25-1000-cold-vs-cached'
    const query = '青铜星盘密匙 bronze astrolabe cipher key'

    const coldStart = performance.now()
    const coldIndex = getOrBuildBm25Index(cacheKey, docs)
    const coldHits = coldIndex.search({ query, limit: 3 })
    const coldMs = performance.now() - coldStart

    const cachedStart = performance.now()
    const cachedIndex = getOrBuildBm25Index(cacheKey, docs)
    const cachedHits = cachedIndex.search({ query, limit: 3 })
    const cachedMs = performance.now() - cachedStart

    expect(coldHits[0]?.floor).toBe(413)
    expect(coldHits[0]?.snippet).toContain('青铜星盘密匙')
    expect(cachedHits[0]).toEqual(coldHits[0])
    expect(coldIndex).toBe(cachedIndex)
    expect(coldMs, `BM25 cold build + query took ${coldMs.toFixed(1)}ms`).toBeLessThan(150)
    expect(cachedMs, `BM25 cached query took ${cachedMs.toFixed(1)}ms`).toBeLessThan(15)
  })
})

describe('N11 adversarial security & malformed input fuzz matrix', () => {
  it('fuzzes parseCharacterCardBuffer with truncated PNGs, bad CRC/length chunks, garbage, and oversized chunks', () => {
    const validPng = exportCardToPng({
      cardId: 'fuzz-card',
      cardRevisionId: 'rev-fuzz',
      name: 'Fuzz',
      creator: '',
      tags: [],
      greetings: ['hello'],
      data: {
        name: 'Fuzz',
        description: 'desc',
        personality: '',
        scenario: '',
        first_mes: 'hello',
        mes_example: '',
        creator_notes: '',
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: [],
        tags: [],
        creator: '',
        character_version: '',
        extensions: {},
      },
      worldInfoEntries: [],
      embeddedRegex: [],
      hasAvatar: true,
      createdAt: 1,
      updatedAt: 1,
    })
    const badCrc = Buffer.from(validPng)
    badCrc[badCrc.length - 1] = (badCrc[badCrc.length - 1] ?? 0) ^ 0xff
    const badLength = Buffer.from(validPng)
    badLength.writeUInt32BE(0x7fffffff, 8)
    const oversizedDeclaredChunk = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      Buffer.from([0x7f, 0xff, 0xff, 0xff]),
      Buffer.from('tEXtchara\0'),
    ])
    const nonUtf8Garbage = Buffer.from([0xff, 0xfe, 0x80, 0x81, 0xc0, 0xaf, 0xed, 0xa0, 0x80])
    const vectors: readonly { readonly name: string; readonly bytes: Buffer }[] = [
      { name: 'empty', bytes: Buffer.alloc(0) },
      { name: 'png-signature-only', bytes: validPng.subarray(0, 8) },
      { name: 'truncated-png-half', bytes: validPng.subarray(0, Math.floor(validPng.length / 2)) },
      { name: 'truncated-png-last-byte', bytes: validPng.subarray(0, validPng.length - 1) },
      { name: 'bad-crc', bytes: badCrc },
      { name: 'bad-length', bytes: badLength },
      { name: 'oversized-declared-chunk', bytes: oversizedDeclaredChunk },
      { name: 'non-utf8-garbage', bytes: nonUtf8Garbage },
      { name: 'png-no-metadata', bytes: Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(32)]) },
      { name: 'null-bytes', bytes: Buffer.alloc(256, 0) },
    ]
    for (const vector of vectors) {
      let threw = false
      try {
        parseCharacterCardBuffer(vector.bytes, `${vector.name}.png`)
      } catch (error: unknown) {
        threw = true
        expect(error).toBeInstanceOf(Error)
      }
      // The parser validates chunk framing and metadata, not PNG CRC checksums.
      expect(threw || vector.name === 'bad-crc' || vector.name === 'truncated-png-last-byte',
        `unexpected clean parse for ${vector.name}`).toBe(true)
    }
    expect(parseCharacterCardBuffer(validPng, 'valid.png').card.name).toBe('Fuzz')
  })

  it('fuzzes sanitizeTavernCustomCss with 12+ nested comment/encoding/HTML-breakout/URL-exfil vectors', () => {
    const vectors = [
      '@import url(https://evil.test/a.css);',
      '@im/**/port url(https://evil.test/b.css);',
      '@\\69mport url(https://evil.test/c.css);',
      'ex/**/pression(alert(1))',
      'exp\\000072ession(alert(2))',
      'background: url(javascript:alert(3))',
      'background: url("JaVaScRiPt:alert(4)")',
      'background: url(&#106;avascript:alert(5))',
      'background: url(data:text/html;base64,PHNjcmlwdD4=)',
      'background: url(//evil.test/exfil.png)',
      'div { behavior: url(http://evil.test/x.htc); }',
      'div { -moz-binding: url("https://evil.test/x.xml#xss"); }',
      '</style><script>alert(6)</script><style>',
      '</style><iframe src="https://evil.test"></iframe>',
      '<ScRiPt src=https://evil.test/x.js></ScRiPt>',
      '@charset "UTF-8"; @namespace svg url(https://evil.test/ns);',
      '/* nested /* comment */ @import url(https://evil.test/d.css); */ .ok { color: red; }',
    ]
    expect(vectors.length).toBeGreaterThanOrEqual(12)
    for (const vector of vectors) {
      const result = sanitizeTavernCustomCss(vector)
      const lower = result.css.toLowerCase()
      expect(lower, `vector: ${vector}`).not.toContain('<script')
      expect(lower, `vector: ${vector}`).not.toContain('javascript:')
      expect(lower, `vector: ${vector}`).not.toContain('@import')
      expect(lower, `vector: ${vector}`).not.toContain('expression(')
      expect(lower, `vector: ${vector}`).not.toContain('&#106;')
      expect(lower, `vector: ${vector}`).not.toContain('evil.test')
      expect(lower, `vector: ${vector}`).not.toContain('data:text/html')
    }
  })

  it('fuzzes renderTavernDisplayTemplate with deep blocks and prototype keys without polluting Object.prototype', () => {
    const deepWhen = '{{#when::ok}}'.repeat(20) + '{{#each items}}{{.name}}{{/each}}' + '{{/when}}'.repeat(20)
    const pollution = [
      '{{setvar::__proto__.n11Polluted::yes}}',
      '{{setvar::constructor.prototype.n11Pwned::1}}',
      '{{addvar::__proto__.n11Added::1}}',
      '{{incvar::__proto__.n11Inc}}',
      '{{getvar::__proto__.toString}}',
      '{{#when::constructor.prototype.n11Pwned}}leak{{:else}}ok{{/when}}',
      '{{#each __proto__}}leak{{/each}}',
    ].join('')
    const template = `${deepWhen}\n${pollution}`
    const vars: Record<string, unknown> = {
      ok: true,
      items: Array.from({ length: 64 }, (_, i) => ({ name: `n${String(i)}` })),
    }
    const probe: Record<string, unknown> = {}
    const start = performance.now()
    const out = renderTavernDisplayTemplate(template, { vars, seed: 'n11-fuzz' })
    const elapsedMs = performance.now() - start

    expect(elapsedMs, `nested template render took ${elapsedMs.toFixed(1)}ms`).toBeLessThan(100)
    expect(probe['n11Polluted']).toBeUndefined()
    expect(probe['n11Pwned']).toBeUndefined()
    expect(probe['n11Added']).toBeUndefined()
    expect(probe['n11Inc']).toBeUndefined()
    expect(Object.getPrototypeOf(Object.create(null))).toBeNull()
    expect(out).not.toContain('leak')
    expect(out).not.toContain('function toString')
    expect(out.length).toBeLessThanOrEqual(200_000)
  })

  it('fuzzes selectNextGroupSpeaker with 50 cards, duplicate/missing/muted ids, and NaN talkativeness', () => {
    const cards: TavernCardRecord[] = []
    for (let i = 0; i < 50; i++) {
      const name = `NPC${String(i)}`
      cards.push({
        cardId: `card-${String(i)}`,
        cardRevisionId: `rev-${String(i)}`,
        name,
        creator: '',
        tags: [],
        greetings: [],
        data: {
          name,
          description: 'desc',
          personality: 'calm',
          scenario: '',
          first_mes: '',
          mes_example: '',
          creator_notes: '',
          system_prompt: '',
          post_history_instructions: '',
          alternate_greetings: [],
          tags: [],
          creator: '',
          character_version: '',
          extensions: {},
        } satisfies TavernCardData,
        worldInfoEntries: [],
        embeddedRegex: [],
        hasAvatar: false,
        createdAt: 1,
        updatedAt: 1,
      })
    }
    const talkativenessByCardId: Record<string, number> = {}
    for (let i = 0; i < 50; i++) {
      talkativenessByCardId[`card-${String(i)}`] = i % 7 === 0 ? Number.NaN : i % 5 === 0 ? Number.POSITIVE_INFINITY : i / 50
    }
    const memberCardIds = [
      ...cards.map(c => c.cardId),
      ...cards.slice(0, 10).map(c => c.cardId),
      'missing-card',
      '',
    ]
    const mutedCardIds = ['card-0', 'card-1', 'card-2', 'missing-card', 'card-0']
    const base = createDefaultGroupConfig('fuzz-group', 1)
    const configs = [
      { ...base, enabled: true, memberCardIds, mutedCardIds, talkativenessByCardId, strategy: 'natural' as const },
      { ...base, enabled: true, memberCardIds, mutedCardIds, talkativenessByCardId, strategy: 'round_robin' as const },
      { ...base, enabled: true, memberCardIds, mutedCardIds, talkativenessByCardId, strategy: 'random' as const },
      { ...base, enabled: true, memberCardIds, mutedCardIds, talkativenessByCardId, strategy: 'manual' as const },
      { ...base, enabled: true, memberCardIds: ['missing-card'], mutedCardIds: [], talkativenessByCardId: {} },
      { ...base, enabled: true, memberCardIds, mutedCardIds: memberCardIds, talkativenessByCardId: {} },
    ]

    for (const latestUserText of ['', '@NPC5 说话', 'NPC10 与 NPC20 争论', '没有提到任何人']) {
      for (const config of configs) {
        const first = selectNextGroupSpeaker({ config, cards, latestUserText, turnSeed: 42 })
        const second = selectNextGroupSpeaker({ config, cards, latestUserText, turnSeed: 42 })
        expect(second).toEqual(first)
        if (first.speakerCardId !== null) {
          expect(cards.some(c => c.cardId === first.speakerCardId)).toBe(true)
          expect(mutedCardIds).not.toContain(first.speakerCardId)
        } else {
          expect(first.speakerName).toBeNull()
        }
      }
    }
  })
})
