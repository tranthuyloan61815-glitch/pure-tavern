/**
 * The classic-chat reader and writer: every input form SillyTavern exports
 * (JSONL lines, a JSON array, a `{ messages }` object, a single message) and the
 * normalization the import path depends on.
 */
import { describe, expect, it } from 'vitest'
import { exportSillyTavernJsonl, parseSillyTavernChat } from '../src/jsonl.ts'
import type { TavernClassicChatExport, TavernClassicMessage } from '../src/types.ts'

describe('parseSillyTavernChat', () => {
  it('reads a JSONL transcript with a header line', () => {
    const raw = [
      JSON.stringify({ user_name: 'Traveler', character_name: 'Lyra', chat_metadata: { chat_name: '夜航' } }),
      JSON.stringify({ name: 'Lyra', is_user: false, is_system: false, mes: '你好', swipes: ['你好', '欢迎'], swipe_id: 1 }),
      JSON.stringify({ name: 'Traveler', is_user: true, is_system: false, mes: '去哪？', send_date: '2026-01-01T00:00:00.000Z' }),
    ].join('\n')

    const parsed = parseSillyTavernChat(raw)
    expect(parsed.characterName).toBe('Lyra')
    expect(parsed.userName).toBe('Traveler')
    expect(parsed.messages).toHaveLength(2)
    expect(parsed.messages[0]!.swipes).toEqual(['你好', '欢迎'])
    expect(parsed.messages[0]!.activeSwipe).toBe(1)
    expect(parsed.messages[1]!.isUser).toBe(true)
    expect(parsed.messages[1]!.sendDate).toBe('2026-01-01T00:00:00.000Z')
    // A message with no send_date carries none rather than an empty string.
    expect(parsed.messages[0]!.sendDate).toBeUndefined()
  })

  it('skips blank lines and non-message rows after the first message', () => {
    const raw = [
      JSON.stringify({ name: 'Lyra', mes: '第一句' }),
      '',
      '   ',
      JSON.stringify({ not_a_message: true }),
      JSON.stringify({ name: 'Traveler', mes: '第二句' }),
    ].join('\n')

    const parsed = parseSillyTavernChat(raw)
    expect(parsed.messages.map(m => m.swipes[0])).toEqual(['第一句', '第二句'])
  })

  it('reads a JSON array whose first row is a metadata header', () => {
    const raw = JSON.stringify([
      { chat_metadata: { chat_name: '夜航' }, character_name: 'Lyra', user_name: 'Traveler' },
      { name: 'Lyra', mes: '开场', swipes: ['开场', '另一个开场'], swipe_id: 0 },
    ])

    const parsed = parseSillyTavernChat(raw)
    expect(parsed.characterName).toBe('Lyra')
    expect(parsed.userName).toBe('Traveler')
    expect(parsed.messages).toHaveLength(1)
    expect(parsed.messages[0]!.swipes).toEqual(['开场', '另一个开场'])
  })

  it('reads a JSON array of messages with no header row', () => {
    const raw = JSON.stringify([
      { name: 'Lyra', mes: '甲' },
      { name: 'Traveler', mes: '乙' },
    ])
    const parsed = parseSillyTavernChat(raw)
    expect(parsed.characterName).toBeUndefined()
    expect(parsed.messages).toHaveLength(2)
  })

  it('reads a { messages } object with its own header fields', () => {
    const raw = JSON.stringify({
      character_name: 'Lyra',
      user_name: 'Traveler',
      messages: [{ name: 'Lyra', mes: '正文' }],
    })
    const parsed = parseSillyTavernChat(raw)
    expect(parsed.characterName).toBe('Lyra')
    expect(parsed.userName).toBe('Traveler')
    expect(parsed.messages).toHaveLength(1)
    expect(parsed.messages[0]!.swipes).toEqual(['正文'])
  })

  it('reads a single JSON message object', () => {
    const parsed = parseSillyTavernChat(JSON.stringify({ name: 'Lyra', mes: '独白' }))
    expect(parsed.messages).toHaveLength(1)
    expect(parsed.messages[0]!.name).toBe('Lyra')
  })

  it('answers empty for an empty payload and for a JSON object that is not a message', () => {
    expect(parseSillyTavernChat('').messages).toEqual([])
    expect(parseSillyTavernChat('   \n  ').messages).toEqual([])
    expect(parseSillyTavernChat(JSON.stringify({ unrelated: true })).messages).toEqual([])
    expect(parseSillyTavernChat(JSON.stringify([{ unrelated: true }])).messages).toEqual([])
  })

  it('drops rows that are neither a string body nor a swipe array', () => {
    const raw = JSON.stringify([
      { name: 'Lyra', mes: '保留' },
      { name: 'Lyra' },
      null,
      'a bare string',
      42,
    ])
    const parsed = parseSillyTavernChat(raw)
    expect(parsed.messages.map(m => m.swipes[0])).toEqual(['保留'])
  })

  it('normalizes a malformed swipe array and clamps an out-of-range index', () => {
    const raw = JSON.stringify({
      messages: [
        // Non-string swipes are coerced rather than dropped.
        { name: 'Lyra', swipes: ['甲', 7, null], swipe_id: 9 },
        // A negative index clamps to the first swipe.
        { name: 'Lyra', swipes: ['乙', '丙'], swipe_id: -3 },
        // A fractional index is not an integer, so it falls back to the first.
        { name: 'Lyra', swipes: ['丁'], swipe_id: 1.5 },
        // swipes with no mes takes its body from the first swipe.
        { name: 'Lyra', swipes: ['戊'] },
      ],
    })
    const parsed = parseSillyTavernChat(raw)

    expect(parsed.messages[0]!.swipes).toEqual(['甲', '7', ''])
    expect(parsed.messages[0]!.activeSwipe).toBe(2)
    expect(parsed.messages[1]!.activeSwipe).toBe(0)
    expect(parsed.messages[2]!.activeSwipe).toBe(0)
    expect(parsed.messages[3]!.swipes).toEqual(['戊'])
  })

  it('defaults the speaker name and the role flags', () => {
    const parsed = parseSillyTavernChat(JSON.stringify({ mes: '无名字' }))
    expect(parsed.messages[0]!.name).toBe('Character')
    expect(parsed.messages[0]!.isUser).toBe(false)
    expect(parsed.messages[0]!.isSystem).toBe(false)
  })

  it('rejects a payload that is neither JSON nor JSONL', () => {
    expect(() => parseSillyTavernChat('not json at all')).toThrow()
    expect(() => parseSillyTavernChat('{\n  broken')).toThrow()
  })

  it('reads a header line carrying only one of the two names', () => {
    const characterOnly = parseSillyTavernChat([
      JSON.stringify({ character_name: 'Lyra' }),
      JSON.stringify({ name: 'Lyra', mes: '正文' }),
    ].join('\n'))
    expect(characterOnly.characterName).toBe('Lyra')
    expect(characterOnly.userName).toBeUndefined()

    const userOnly = parseSillyTavernChat([
      JSON.stringify({ user_name: 'Traveler' }),
      JSON.stringify({ name: 'Traveler', mes: '正文' }),
    ].join('\n'))
    expect(userOnly.userName).toBe('Traveler')
    expect(userOnly.characterName).toBeUndefined()

    // Neither name present leaves both absent rather than empty strings.
    const neither = parseSillyTavernChat([
      JSON.stringify({ chat_metadata: {} }),
      JSON.stringify({ name: 'Lyra', mes: '正文' }),
    ].join('\n'))
    expect(neither.characterName).toBeUndefined()
    expect(neither.userName).toBeUndefined()
  })

  it('reads a JSON array whose first row is not an object', () => {
    const parsed = parseSillyTavernChat(JSON.stringify([null, { name: 'Lyra', mes: '正文' }]))
    expect(parsed.characterName).toBeUndefined()
    expect(parsed.messages.map(m => m.swipes[0])).toEqual(['正文'])
  })

  it('gives an empty swipe array a one-entry body', () => {
    const parsed = parseSillyTavernChat(JSON.stringify({ messages: [{ name: 'Lyra', swipes: [] }] }))
    expect(parsed.messages[0]!.swipes).toEqual([''])
    expect(parsed.messages[0]!.activeSwipe).toBe(0)
  })

  it('skips null, primitive, and array JSONL lines instead of throwing', () => {
    const raw = ['null', '42', '"bare"', '[1, 2]', '{"name":"Lyra","mes":"hi"}'].join('\n')
    const parsed = parseSillyTavernChat(raw)
    expect(parsed.messages).toHaveLength(1)
    expect(parsed.messages[0]!.name).toBe('Lyra')
    expect(parsed.messages[0]!.swipes).toEqual(['hi'])
  })
})

describe('exportSillyTavernJsonl', () => {
  it('writes a header line and one line per message, trailing newline included', () => {
    const out = exportSillyTavernJsonl({
      characterName: 'Lyra',
      userName: 'Traveler',
      chatName: '夜航',
      messages: [
        { name: 'Lyra', isUser: false, isSystem: false, swipes: ['你好', '欢迎'], activeSwipe: 1 },
        { name: 'Traveler', isUser: true, isSystem: false, swipes: ['去哪？'], activeSwipe: 0 },
      ],
    })

    expect(out.endsWith('\n')).toBe(true)
    const lines = out.trimEnd().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
    expect(lines).toHaveLength(3)
    expect(lines[0]!['character_name']).toBe('Lyra')
    expect(lines[0]!['user_name']).toBe('Traveler')
    expect(lines[0]!['chat_metadata']).toEqual({ chat_name: '夜航' })
    expect(lines[1]!['mes']).toBe('欢迎')
    expect(lines[1]!['swipe_id']).toBe(1)
    expect(lines[2]!['is_user']).toBe(true)
  })

  it('falls back to placeholder header names and omits an absent chat name', () => {
    const out = exportSillyTavernJsonl({ characterName: '', userName: '', messages: [] })
    const header = JSON.parse(out.trimEnd()) as Record<string, unknown>
    expect(header['character_name']).toBe('Character')
    expect(header['user_name']).toBe('You')
    expect(header['chat_metadata']).toEqual({})
  })

  it('clamps an out-of-range active index and writes an empty body for an empty swipe list', () => {
    const out = exportSillyTavernJsonl({
      characterName: 'Lyra',
      userName: 'Traveler',
      messages: [
        { name: 'Lyra', isUser: false, isSystem: false, swipes: ['甲', '乙'], activeSwipe: 9 },
        { name: 'Lyra', isUser: false, isSystem: false, swipes: [], activeSwipe: 0 },
      ],
    })
    const lines = out.trimEnd().split('\n').slice(1).map(l => JSON.parse(l) as Record<string, unknown>)
    expect(lines[0]!['mes']).toBe('乙')
    expect(lines[0]!['swipe_id']).toBe(1)
    expect(lines[1]!['swipes']).toEqual([''])
    expect(lines[1]!['mes']).toBe('')
  })

  it('round-trips a transcript through export and parse', () => {
    const messages = [
      { name: 'Lyra', isUser: false, isSystem: false, swipes: ['你好', '欢迎'], activeSwipe: 1, sendDate: '2026-01-01T00:00:00.000Z' },
      { name: 'Traveler', isUser: true, isSystem: false, swipes: ['去哪？'], activeSwipe: 0 },
    ]
    const parsed = parseSillyTavernChat(exportSillyTavernJsonl({
      characterName: 'Lyra',
      userName: 'Traveler',
      messages,
    }))
    expect(parsed.characterName).toBe('Lyra')
    expect(parsed.userName).toBe('Traveler')
    expect(parsed.messages.map(m => ({ name: m.name, swipes: m.swipes, activeSwipe: m.activeSwipe }))).toEqual(
      messages.map(m => ({ name: m.name, swipes: m.swipes, activeSwipe: m.activeSwipe })),
    )
  })
})

describe('SillyTavern .jsonl round-trip', () => {
  const roundTrip = (input: TavernClassicChatExport) => {
    const exported = exportSillyTavernJsonl(input)
    return { exported, parsed: parseSillyTavernChat(exported) }
  }

  const lineCount = (jsonl: string) => jsonl.trimEnd().split('\n').length

  it('preserves multi-swipe assistant turns alongside user and system turns', () => {
    const messages: TavernClassicMessage[] = [
      {
        name: 'System',
        isUser: false,
        isSystem: true,
        swipes: ['场景：雨夜的旧书店。'],
        activeSwipe: 0,
        sendDate: '2026-01-01T00:00:00.000Z',
      },
      {
        name: 'Traveler',
        isUser: true,
        isSystem: false,
        swipes: ['灯还亮着吗？'],
        activeSwipe: 0,
        sendDate: '2026-01-01T00:00:05.000Z',
      },
      {
        name: 'Lyra',
        isUser: false,
        isSystem: false,
        swipes: [
          '亮着，门没锁。',
          '亮着。风把招牌吹得咯吱作响，进来吧。',
          '灯笼在雨里晃了两下，她把门推开一条缝：「进来。」',
          '她没有抬头，只把桌上的map挪开了一寸。',
        ],
        activeSwipe: 2,
        sendDate: '2026-01-01T00:00:12.000Z',
      },
      {
        name: 'Traveler',
        isUser: true,
        isSystem: false,
        swipes: ['你等我做什么？'],
        activeSwipe: 0,
        sendDate: '2026-01-01T00:00:20.000Z',
      },
      {
        name: 'Lyra',
        isUser: false,
        isSystem: false,
        swipes: ['等你把伞放下。', '等一个不会把书弄湿的人。', '等雨停，或者等你开口。'],
        activeSwipe: 1,
        sendDate: '2026-01-01T00:00:31.000Z',
      },
      {
        name: 'System',
        isUser: false,
        isSystem: true,
        swipes: ['[场景切换：柜台后方的楼梯]'],
        activeSwipe: 0,
        sendDate: '2026-01-01T00:00:40.000Z',
      },
    ]
    const input: TavernClassicChatExport = {
      characterName: 'Lyra',
      userName: 'Traveler',
      chatName: '夜航',
      messages,
    }

    const { exported, parsed } = roundTrip(input)
    expect(lineCount(exported)).toBe(messages.length + 1)
    expect(exported.endsWith('\n')).toBe(true)
    expect(parsed.characterName).toBe('Lyra')
    expect(parsed.userName).toBe('Traveler')
    expect(parsed.messages).toEqual(messages)
    expect(parsed.messages[2]!.swipes).toHaveLength(4)
    expect(parsed.messages[2]!.activeSwipe).toBe(2)
    expect(parsed.messages[2]!.swipes[2]).toBe('灯笼在雨里晃了两下，她把门推开一条缝：「进来。」')
    // `mes` on each JSONL line reflects the active swipe only; full swipes stay in the array.
    const rows = exported.trimEnd().split('\n').slice(1).map(l => JSON.parse(l) as Record<string, unknown>)
    expect(rows[2]!['mes']).toBe(messages[2]!.swipes[2])
    expect(rows[4]!['mes']).toBe(messages[4]!.swipes[1])
  })

  it('preserves Unicode, escapes, newlines, JSON-like strings, and MVU blocks byte-for-byte', () => {
    const mvuBlock = '<UpdateVariable>\n{"mood": "平静\\n", "affection": 3, "note": "「别走」"}\n</UpdateVariable>'
    const specialBodies = [
      '中文・日本語・한국어・Эмодзи 🌧️✨🗡️ "quoted" \'single\' \\backslash\\\\end',
      '第一行\n第二行\r\n第三行\t制表符',
      '{"name": "Lyra", "mes": "nested \\"quote\\"", "swipes": ["a\\nb"], "swipe_id": 0}',
      '[{"a":1},{"b":2}]\n<UpdateVariable>\n{"stat": "::set::", "quotes": "\\""}\n</UpdateVariable>',
      mvuBlock,
    ]
    const messages: TavernClassicMessage[] = [
      {
        name: '旅人 "A"\\B',
        isUser: true,
        isSystem: false,
        swipes: [specialBodies[0]!, specialBodies[1]!],
        activeSwipe: 1,
        sendDate: '2026-02-02T02:02:02.002Z',
      },
      {
        name: 'Lyra 🗡️',
        isUser: false,
        isSystem: false,
        swipes: specialBodies,
        activeSwipe: 4,
        sendDate: '2026-02-02T02:02:12.002Z',
      },
    ]
    const input: TavernClassicChatExport = {
      characterName: 'Lyra 🗡️',
      userName: '旅人 "A"\\B',
      chatName: '夜航 "第一章" \\ 雨',
      messages,
    }

    const { exported, parsed } = roundTrip(input)
    // Every message must occupy exactly one JSONL line: embedded \n and \r\n are escaped, not literal.
    expect(lineCount(exported)).toBe(3)
    expect(parsed.characterName).toBe(input.characterName)
    expect(parsed.userName).toBe(input.userName)
    expect(parsed.messages).toEqual(messages)
    for (const body of specialBodies) {
      expect(parsed.messages[1]!.swipes).toContain(body)
    }
    expect(parsed.messages[1]!.swipes[4]).toBe(mvuBlock)
    expect(parsed.messages[1]!.activeSwipe).toBe(4)
  })

  it('exports a header-only .jsonl for an empty message list', () => {
    const input: TavernClassicChatExport = {
      characterName: 'Lyra',
      userName: 'Traveler',
      chatName: '夜航',
      messages: [],
    }
    const { exported, parsed } = roundTrip(input)
    expect(exported.endsWith('\n')).toBe(true)
    expect(lineCount(exported)).toBe(1)
    const header = JSON.parse(exported.trimEnd()) as Record<string, unknown>
    expect(header['character_name']).toBe('Lyra')
    expect(header['user_name']).toBe('Traveler')
    expect(header['chat_metadata']).toEqual({ chat_name: '夜航' })
    expect(parsed.characterName).toBe('Lyra')
    expect(parsed.userName).toBe('Traveler')
    expect(parsed.messages).toEqual([])
  })

  it('round-trips a 150-message transcript with 3 swipes each', () => {
    const messages: TavernClassicMessage[] = Array.from({ length: 150 }, (_, i) => {
      const isUser = i % 2 === 0
      const isSystem = i % 15 === 0
      const base = isUser ? `玩家第 ${i} 句 "引号" \\ 路径\n下一行` : `Lyra 第 ${i} 句 ✨\r\n<UpdateVariable>\n{"step": ${i}}\n</UpdateVariable>`
      return {
        name: isUser ? 'Traveler' : 'Lyra',
        isUser,
        isSystem,
        swipes: [base, `${base} [swipe 1]`, `${base} [swipe 2]`],
        activeSwipe: i % 3,
        sendDate: `2026-03-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      }
    })
    const start = performance.now()
    const { exported, parsed } = roundTrip({
      characterName: 'Lyra',
      userName: 'Traveler',
      chatName: '长夜',
      messages,
    })
    const elapsedMs = performance.now() - start

    expect(lineCount(exported)).toBe(151)
    expect(parsed.characterName).toBe('Lyra')
    expect(parsed.userName).toBe('Traveler')
    expect(parsed.messages).toHaveLength(150)
    expect(parsed.messages).toEqual(messages)
    expect(elapsedMs).toBeLessThan(2000)
  })
})
