/**
 * Unit tests for the pure story novel exporter (Markdown/TXT) and its
 * floor-cleaning and chapter-summary weaving rules.
 */
import { describe, expect, it } from 'vitest'
import type { TavernMemoryEntry } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { cleanStoryFloorText, formatTavernStoryExport } from '../src/story-exporter.ts'

function memory(overrides: Partial<TavernMemoryEntry> = {}): TavernMemoryEntry {
  return {
    id: 'mem-1',
    sessionId: 'sess-1',
    kind: 'summary',
    title: '第一章',
    content: '两人初遇于雨夜酒馆。',
    floorStart: 1,
    floorEnd: 2,
    pinned: false,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

describe('cleanStoryFloorText', () => {
  it('strips reminders, turn preamble, MVU blocks, and think tags from assistant prose', () => {
    const raw = [
      '<System-Reminder>secret instructions</SYSTEM-REMINDER>',
      'Time sampled while preparing turn 3: 2026-01-01',
      '她推门进来。',
      '<THINK>internal reasoning</think>',
      '<thinking>more reasoning</THINKING>',
      '<UpdateVariable>_.set("mood", "shy")</UpdateVariable>',
      '灯影摇曳。',
    ].join('\n')
    expect(cleanStoryFloorText(raw, 'assistant')).toBe('她推门进来。\n\n灯影摇曳。')
  })

  it('keeps assistant-only protocol stripped out of user text except reminders and preambles', () => {
    const raw = '<system-reminder>hidden</system-reminder>Time sampled while preparing turn 1: now\n<UpdateVariable>_.set("x",1)</UpdateVariable>玩家台词'
    expect(cleanStoryFloorText(raw, 'user')).toBe('<UpdateVariable>_.set("x",1)</UpdateVariable>玩家台词')
  })
})

describe('formatTavernStoryExport', () => {
  it('exports Markdown with speaker names and all protocol noise removed', () => {
    const result = formatTavernStoryExport({
      title: '雨夜酒馆',
      charName: '林绵绵',
      userName: '旅人',
      floors: [
        {
          role: 'user',
          raw: '<system-reminder>ignore me</system-reminder>Time sampled while preparing turn 1: 2026\n你好，老板。',
        },
        {
          role: 'assistant',
          raw: '<think>先打招呼</think><UpdateVariable>_.set("mood","calm")</UpdateVariable>欢迎光临，旅人。',
        },
      ],
    })
    expect(result.filename).toBe('雨夜酒馆.md')
    expect(result.floorCount).toBe(2)
    expect(result.chapterCount).toBe(0)
    expect(result.markdown).toBe(result.content)
    expect(result.content).toBe(
      '# 雨夜酒馆\n\n---\n\n'
      + '**旅人:**\n\n你好，老板。\n\n---\n\n'
      + '**林绵绵:**\n\n欢迎光临，旅人。\n',
    )
    expect(result.content).not.toContain('system-reminder')
    expect(result.content).not.toContain('Time sampled')
    expect(result.content).not.toContain('UpdateVariable')
    expect(result.content).not.toContain('<think>')
  })

  it('exports TXT with plain-text headings and speaker labels', () => {
    const result = formatTavernStoryExport({
      title: 'Short',
      charName: 'Lin',
      userName: 'You',
      format: 'txt',
      floors: [
        { role: 'user', raw: 'Hello' },
        { role: 'assistant', raw: '<thinking>hidden</thinking>Hi there.' },
      ],
    })
    expect(result.filename).toBe('Short.txt')
    expect(result.markdown).toBe(result.content)
    expect(result.content).toBe(
      'Short\n=========\n\n'
      + '[You]\nHello\n\n'
      + '[Lin]\nHi there.\n',
    )
    expect(result.content).not.toContain('**')
    expect(result.content).not.toContain('---')
    expect(result.content).not.toContain('thinking')
  })

  it('weaves chapter summary headings at exact floorStart positions in Markdown', () => {
    const result = formatTavernStoryExport({
      title: '长夜',
      charName: '绵绵',
      userName: '我',
      floors: [
        { role: 'user', raw: '第一楼' },
        { role: 'assistant', raw: '第二楼' },
        { role: 'user', raw: '第三楼' },
        { role: 'assistant', raw: '第四楼' },
      ],
      memories: [
        memory({ id: 'm2', title: '第二章', content: '风波再起。', floorStart: 3, floorEnd: 4 }),
        memory({ id: 'm1', title: '第一章', content: '雨夜初遇。', floorStart: 1, floorEnd: 2 }),
        memory({ id: 'note', kind: 'note', title: '便签', content: '不算章节', floorStart: 1 }),
      ],
    })
    expect(result.floorCount).toBe(4)
    expect(result.chapterCount).toBe(2)
    expect(result.content).toContain('## 第一章（第 1–2 楼）\n\n> 雨夜初遇。\n\n**我:**\n\n第一楼')
    expect(result.content).toContain('## 第二章（第 3–4 楼）\n\n> 风波再起。\n\n**我:**\n\n第三楼')
    expect(result.content).not.toContain('便签')
    expect(result.content.indexOf('## 第一章')).toBeLessThan(result.content.indexOf('## 第二章'))
    expect(result.content.indexOf('## 第二章')).toBeLessThan(result.content.indexOf('第三楼'))
  })

  it('weaves plain-text chapter headings at exact floorStart positions in TXT', () => {
    const result = formatTavernStoryExport({
      title: '长夜',
      charName: '绵绵',
      userName: '我',
      format: 'txt',
      floors: [
        { role: 'user', raw: '第一楼' },
        { role: 'assistant', raw: '第二楼' },
        { role: 'user', raw: '第三楼' },
      ],
      memories: [memory({ title: '第一章', content: '雨夜初遇。', floorStart: 1, floorEnd: 2 })],
    })
    expect(result.chapterCount).toBe(1)
    expect(result.content).toContain('=== 第一章 (第 1–2 楼) ===\n雨夜初遇。\n\n[我]\n第一楼')
    expect(result.content).not.toContain('## 第一章')
  })

  it('omits chapter summaries when includeChapterSummaries is false', () => {
    const result = formatTavernStoryExport({
      title: '长夜',
      charName: '绵绵',
      userName: '我',
      includeChapterSummaries: false,
      floors: [{ role: 'user', raw: '第一楼' }],
      memories: [memory({ title: '第一章', content: '雨夜初遇。', floorStart: 1, floorEnd: 1 })],
    })
    expect(result.chapterCount).toBe(0)
    expect(result.content).not.toContain('第一章')
    expect(result.content).not.toContain('雨夜初遇')
  })

  it('sanitizes unsafe filename characters', () => {
    const result = formatTavernStoryExport({
      title: 'a/b:c*d?e"f<g>h|i',
      charName: 'C',
      userName: 'U',
      floors: [],
    })
    expect(result.filename).toBe('a_b_c_d_e_f_g_h_i.md')
    expect(result.floorCount).toBe(0)
    expect(result.chapterCount).toBe(0)
  })

  it('skips blank floors without breaking the 1-indexed floor numbering', () => {
    const result = formatTavernStoryExport({
      title: '留白',
      charName: '绵绵',
      userName: '我',
      floors: [
        { role: 'user', raw: '   ' },
        { role: 'assistant', raw: '<system-reminder>hidden</system-reminder><think>reason</think>' },
        { role: 'user', raw: '第一句' },
        { role: 'assistant', raw: '\n\n' },
        { role: 'assistant', raw: '第二句' },
      ],
      memories: [memory({ title: '第一章', content: '摘要。', floorStart: 3, floorEnd: 5 })],
    })
    expect(result.floorCount).toBe(5)
    expect(result.chapterCount).toBe(1)
    expect(result.content).not.toContain('hidden')
    expect(result.content).not.toContain('reason')
    expect(result.content).toContain('## 第一章（第 3–5 楼）\n\n> 摘要。\n\n**我:**\n\n第一句')
    expect(result.content).toContain('**绵绵:**\n\n第二句')
    expect(result.content).not.toContain('**绵绵:**\n\n\n')
  })
})
