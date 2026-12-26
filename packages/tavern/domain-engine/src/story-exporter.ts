/**
 * Pure story export for Tavern roleplay sessions: Markdown and plain text with
 * optional chapter-summary headings woven at their starting floor.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/story-exporter
 */

import type { TavernMemoryEntry } from '@deepseek-ai/dsh-tavern-asset-library/types'
import { stripMvuProtocolBlocks } from './mvu-engine.ts'

/** Supported pure-story export formats. */
export type TavernStoryExportFormat = 'markdown' | 'txt'

/** Input for formatting a pure story export. */
export interface TavernStoryExportInput {
  readonly title: string
  readonly charName: string
  readonly userName: string
  readonly floors: readonly { readonly role: 'user' | 'assistant'; readonly raw: string }[]
  readonly memories?: readonly TavernMemoryEntry[] | undefined
  /** Defaults to `'markdown'`. */
  readonly format?: TavernStoryExportFormat | undefined
  /** Defaults to `true`. */
  readonly includeChapterSummaries?: boolean | undefined
}

/** Result of formatting a pure story export. */
export interface TavernStoryExportResult {
  readonly filename: string
  readonly content: string
  /** Alias of `content` for backward compatibility with the export-story route. */
  readonly markdown: string
  readonly floorCount: number
  readonly chapterCount: number
}

/**
 * Remove harness reminders, turn-preparation preambles, and assistant-only
 * protocol/thinking blocks from a floor's visible prose.
 *
 * @param raw - The stored floor text.
 * @param role - The floor's speaker role.
 * @returns Cleaned and trimmed prose, or an empty string when nothing remains.
 */
export function cleanStoryFloorText(raw: string, role: 'user' | 'assistant'): string {
  const withoutReminder = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    // Line-bounded on purpose: `[\s\S]*$` with the multiline flag lets `$` match
    // any line end, so a greedy run swallows the rest of the message.
    .replace(/^Time sampled while preparing turn.*$/gim, '')
  const withoutProtocol = role === 'assistant'
    ? stripMvuProtocolBlocks(withoutReminder)
      .replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, '')
    : withoutReminder
  return withoutProtocol.replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Build a downloadable story document from visible floors and chapter summaries.
 *
 * @param input - Story metadata, floors, optional memories, and format options.
 * @returns The safe filename, rendered document, and visible floor/chapter counts.
 */
export function formatTavernStoryExport(input: TavernStoryExportInput): TavernStoryExportResult {
  const format = input.format ?? 'markdown'
  const includeSummaries = input.includeChapterSummaries !== false
  const safeTitle = input.title.replace(/[\\/:*?"<>|]+/g, '_')
  const summariesByFloor = new Map<number, TavernMemoryEntry>()
  if (includeSummaries) {
    const summaries = (input.memories ?? [])
      .filter(m => m.kind === 'summary' && m.floorStart !== undefined)
      .sort((a, b) => (a.floorStart ?? 0) - (b.floorStart ?? 0))
    for (const mem of summaries) {
      if (mem.floorStart !== undefined && !summariesByFloor.has(mem.floorStart)) {
        summariesByFloor.set(mem.floorStart, mem)
      }
    }
  }

  const header = format === 'markdown'
    ? `# ${input.title}\n`
    : `${input.title}\n${'='.repeat(Math.min(40, input.title.length + 4))}`
  const sections: string[] = []
  let floorNo = 0
  let chapterCount = 0

  for (const floor of input.floors) {
    floorNo += 1
    const clean = cleanStoryFloorText(floor.raw, floor.role)
    if (clean === '') continue
    const mem = summariesByFloor.get(floorNo)
    const speaker = floor.role === 'user' ? input.userName : input.charName
    const dialogue = format === 'markdown'
      ? `**${speaker}:**\n\n${clean}`
      : `[${speaker}]\n${clean}`
    if (mem !== undefined) {
      chapterCount += 1
      const range = `第 ${mem.floorStart}–${mem.floorEnd ?? mem.floorStart} 楼`
      sections.push(format === 'markdown'
        ? `## ${mem.title}（${range}）\n\n> ${mem.content}\n\n${dialogue}`
        : `=== ${mem.title} (${range}) ===\n${mem.content}\n\n${dialogue}`)
    } else {
      sections.push(dialogue)
    }
  }

  const separator = format === 'markdown' ? '\n\n---\n\n' : '\n\n'
  const body = sections.join(separator)
  const content = sections.length > 0
    ? `${header.replace(/\n+$/u, '')}${separator}${body}\n`
    : `${header}\n`
  return {
    filename: `${safeTitle}.${format === 'markdown' ? 'md' : 'txt'}`,
    content,
    markdown: content,
    floorCount: floorNo,
    chapterCount,
  }
}
