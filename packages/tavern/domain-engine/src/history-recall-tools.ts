/**
 * 纯酒馆按需历史回忆工具（只读）：
 * 供长局游玩期间的前台 Agent 按关键词检索或按楼层读取早先正文细节，不占用日常提示词前缀。
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/history-recall-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { foldSurface, SessionId, tavernMessageProjections } from '@deepseek-ai/dsh-session'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { stripMvuProtocolBlocks } from './mvu-engine.ts'
import { indexEventsBySeq, resolveFoldedFloorMessage } from './prompt-assembler.ts'

function extractMessageText(content: readonly { readonly type: string; readonly text?: string }[]): string {
  return content.map(b => b.type === 'text' && typeof b.text === 'string' ? b.text : '').join('')
}

function collectFloors(ctx: Context, runCtx: ToolRunContext): Array<{ floor: number; seq: number; role: string; text: string }> {
  const sidRaw = runCtx.agent?.id
  if (typeof sidRaw !== 'string' || !sidRaw) return []
  const session = ctx.get('sessions')?.get(SessionId(sidRaw))
  if (session === undefined) return []
  // oxlint-disable-next-line typescript/no-deprecated -- 按需读取完整表面楼层原文供历史回忆
  const events = session.snapshotEvents()
  const folded = foldSurface(events, [...tavernMessageProjections])
  const eventBySeq = indexEventsBySeq(events)
  const out: Array<{ floor: number; seq: number; role: string; text: string }> = []
  let floorNo = 0
  for (const seq of folded.nodes) {
    const msg = resolveFoldedFloorMessage(events, folded, seq, eventBySeq)
    if (msg === undefined || (msg.role !== 'user' && msg.role !== 'assistant')) continue
    if (msg.role === 'user' && msg.source.kind !== 'user') continue
    floorNo += 1
    const rawText = extractMessageText(msg.content)
    out.push({
      floor: floorNo,
      seq,
      role: msg.role,
      text: msg.role === 'assistant' ? stripMvuProtocolBlocks(rawText).trim() : rawText,
    })
  }
  return out
}

export function buildTavernHistoryRecallTools(ctx: Context) {
  const searchHistoryTool = defineTool({
    name: 'tavern_search_history',
    description: 'Search earlier story floors in the current Pure Tavern session by keyword or phrase, returning matching floor numbers and brief snippets.',
    parameters: {
      query: { type: 'string', description: 'Keyword or phrase to search in earlier floors', required: true },
      limit: { type: 'number', description: 'Max matching floors to return (default 6, max 12)' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute(args, runCtx) {
      runCtx.signal.throwIfAborted()
      const query = args.query.trim().toLowerCase()
      if (!query) return Promise.resolve(JSON.stringify({ matches: [], note: 'Empty query' }))
      const limit = Math.min(12, Math.max(1, Math.floor(args.limit ?? 6)))
      const floors = collectFloors(ctx, runCtx)
      const matches: Array<{ floor: number; role: string; snippet: string }> = []
      for (let i = floors.length - 1; i >= 0; i--) {
        const f = floors[i]
        // The loop bounds `i` below a dense array's length, so no hole exists.
        /* v8 ignore next -- a dense floor list has no hole */
        if (f === undefined) continue
        const idx = f.text.toLowerCase().indexOf(query)
        if (idx < 0) continue
        const start = Math.max(0, idx - 80)
        const end = Math.min(f.text.length, idx + query.length + 160)
        matches.push({
          floor: f.floor,
          role: f.role,
          snippet: (start > 0 ? '…' : '') + f.text.slice(start, end) + (end < f.text.length ? '…' : ''),
        })
        if (matches.length >= limit) break
      }
      return Promise.resolve(JSON.stringify({ totalFloors: floors.length, matches }, null, 2))
    },
  })

  const readFloorTool = defineTool({
    name: 'tavern_read_history_floor',
    description: 'Read full original text for a specific floor range in the current session (e.g. fromFloor=3, toFloor=5).',
    parameters: {
      fromFloor: { type: 'number', description: '1-based start floor index', required: true },
      toFloor: { type: 'number', description: '1-based end floor index (optional, defaults to fromFloor)' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute(args, runCtx) {
      runCtx.signal.throwIfAborted()
      const floors = collectFloors(ctx, runCtx)
      const from = Math.max(1, Math.floor(args.fromFloor || 1))
      const to = Math.min(floors.length, Math.max(from, Math.floor(args.toFloor ?? from)))
      const cappedTo = Math.min(to, from + 7)
      const slice = floors.filter(f => f.floor >= from && f.floor <= cappedTo).map(f => ({
        floor: f.floor,
        role: f.role,
        text: f.text.slice(0, 4000),
      }))
      return Promise.resolve(JSON.stringify({ totalFloors: floors.length, floors: slice }, null, 2))
    },
  })

  return [searchHistoryTool, readFloorTool] as const
}

export const name = 'tavern-history-recall-tools'
export const inject = ['tools', 'sessions']

/** 将按需历史回忆工具挂载到目标预设上下文。 */
export function apply(ctx: Context): void {
  const tools = buildTavernHistoryRecallTools(ctx)
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), `tavern-history-recall: ${tool.name}`)
  }
}

export default { name, inject, apply }
