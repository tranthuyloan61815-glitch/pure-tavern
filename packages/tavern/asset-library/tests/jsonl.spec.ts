/**
 * The classic-chat reader and writer: every input form SillyTavern exports
 * (JSONL lines, a JSON array, a `{ messages }` object, a single message) and the
 * normalization the import path depends on.
 */
import { describe, expect, it } from 'vitest'
import { exportSillyTavernJsonl, parseSillyTavernChat } from '../src/jsonl.ts'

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
