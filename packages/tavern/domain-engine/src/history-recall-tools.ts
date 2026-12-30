/**
 * 纯酒馆按需历史回忆工具（只读）：
 * 供长局游玩期间的前台 Agent 通过中英文 BM25 相关性检索、楼层读取及 MVU 状态历史查询回忆早期细节，不占用日常提示词前缀。
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/history-recall-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { deriveEventMessage, foldSurface, SessionId, tavernMessageProjections, type SessionEvent } from '@deepseek-ai/dsh-session'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { getOrBuildBm25Index, type Bm25FloorDocument } from './history-bm25.ts'
import { getByPath, stripMvuProtocolBlocks } from './mvu-engine.ts'
import { indexEventsBySeq, isVisibleUserFloorSource, resolveFoldedFloorMessage } from './prompt-assembler.ts'

function extractMessageText(content: readonly { readonly type: string; readonly text?: string }[]): string {
  return content.map(b => b.type === 'text' && typeof b.text === 'string' ? b.text : '').join('')
}

function collectSessionSnapshot(ctx: Context, runCtx: ToolRunContext): {
  readonly sessionId: string
  readonly events: readonly SessionEvent[]
  readonly floors: Bm25FloorDocument[]
} {
  const sidRaw = runCtx.agent?.id
  if (typeof sidRaw !== 'string' || !sidRaw) return { sessionId: '', events: [], floors: [] }
  const session = ctx.get('sessions')?.get(SessionId(sidRaw))
  if (session === undefined) return { sessionId: sidRaw, events: [], floors: [] }
  // oxlint-disable-next-line typescript/no-deprecated -- 按需读取完整表面楼层原文供历史回忆
  const events = session.snapshotEvents()
  const folded = foldSurface(events, [...tavernMessageProjections])
  const eventBySeq = indexEventsBySeq(events)
  const floors: Bm25FloorDocument[] = []
  let floorNo = 0
  for (const seq of folded.nodes) {
    const msg = resolveFoldedFloorMessage(events, folded, seq, eventBySeq)
    if (msg === undefined || (msg.role !== 'user' && msg.role !== 'assistant')) continue
    if (msg.role === 'user' && !isVisibleUserFloorSource(msg.source.kind)) continue
    floorNo += 1
    const rawText = extractMessageText(msg.content)
    floors.push({
      floor: floorNo,
      seq,
      role: msg.role,
      text: msg.role === 'assistant' ? stripMvuProtocolBlocks(rawText).trim() : rawText,
    })
  }
  return { sessionId: sidRaw, events, floors }
}

export function buildTavernHistoryRecallTools(ctx: Context) {
  const searchHistoryTool = defineTool({
    name: 'tavern_search_history',
    description: 'Search earlier story floors in the current Pure Tavern session using BM25 relevance ranking '
      + '(CJK + English), with optional role and floor-range filters.',
    parameters: {
      query: { type: 'string', description: 'Keyword, phrase, or topic to search in earlier floors', required: true },
      limit: { type: 'number', description: 'Max matching floors to return (default 6, max 12)' },
      role: { type: 'string', description: 'Optional speaker filter: "user" or "assistant"' },
      minFloor: { type: 'number', description: 'Optional minimum 1-based floor number' },
      maxFloor: { type: 'number', description: 'Optional maximum 1-based floor number' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute(args, runCtx) {
      runCtx.signal.throwIfAborted()
      const rawQuery = args.query.trim()
      if (!rawQuery) return Promise.resolve(JSON.stringify({ matches: [], note: 'Empty query' }))
      const limit = Math.min(12, Math.max(1, Math.floor(args.limit ?? 6)))
      const roleFilter = args.role === 'user' || args.role === 'assistant' ? args.role : undefined
      const minFloor = typeof args.minFloor === 'number' && Number.isFinite(args.minFloor)
        ? Math.max(1, Math.floor(args.minFloor))
        : undefined
      const maxFloor = typeof args.maxFloor === 'number' && Number.isFinite(args.maxFloor)
        ? Math.max(1, Math.floor(args.maxFloor))
        : undefined

      const { sessionId, events, floors } = collectSessionSnapshot(ctx, runCtx)
      const latestSeq = events.at(-1)?.seq ?? 0
      const index = getOrBuildBm25Index(`${sessionId}:${String(latestSeq)}:${String(floors.length)}`, floors)
      const bm25Hits = index.search({
        query: rawQuery,
        limit,
        role: roleFilter,
        minFloor,
        maxFloor,
        recencyBoost: 0.15,
      })

      if (bm25Hits.length > 0) {
        const isSinglePhrase = !/\s/u.test(rawQuery)
        const ranked = isSinglePhrase
          ? [...bm25Hits].sort((a, b) => {
            const aExact = a.snippet.toLowerCase().includes(rawQuery.toLowerCase()) ? 1 : 0
            const bExact = b.snippet.toLowerCase().includes(rawQuery.toLowerCase()) ? 1 : 0
            if (aExact !== bExact) return bExact - aExact
            return b.floor - a.floor
          })
          : bm25Hits
        const matches = ranked.map(hit => ({
          floor: hit.floor,
          role: hit.role,
          score: Number(hit.score.toFixed(3)),
          snippet: hit.snippet,
          matchedTerms: hit.matchedTerms,
        }))
        return Promise.resolve(JSON.stringify({ totalFloors: floors.length, matches }, null, 2))
      }

      // Fallback exact-substring scan for symbols or single Latin letters filtered out by BM25 tokenization.
      const lowerQuery = rawQuery.toLowerCase()
      const fallback: Array<{ floor: number; role: string; snippet: string }> = []
      for (let i = floors.length - 1; i >= 0; i--) {
        const f = floors[i]
        /* v8 ignore next -- a dense floor list has no hole */
        if (f === undefined) continue
        if (roleFilter !== undefined && f.role !== roleFilter) continue
        if (minFloor !== undefined && f.floor < minFloor) continue
        if (maxFloor !== undefined && f.floor > maxFloor) continue
        const idx = f.text.toLowerCase().indexOf(lowerQuery)
        if (idx < 0) continue
        const start = Math.max(0, idx - 80)
        const end = Math.min(f.text.length, idx + lowerQuery.length + 160)
        fallback.push({
          floor: f.floor,
          role: f.role,
          snippet: (start > 0 ? '…' : '') + f.text.slice(start, end) + (end < f.text.length ? '…' : ''),
        })
        if (fallback.length >= limit) break
      }
      return Promise.resolve(JSON.stringify({ totalFloors: floors.length, matches: fallback }, null, 2))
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
      const { floors } = collectSessionSnapshot(ctx, runCtx)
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

  const queryStateHistoryTool = defineTool({
    name: 'tavern_query_state_history',
    description: 'Inspect historical MVU variable commits in the current session, '
      + 'optionally filtered by a variable path (e.g. "$.hp" or "affection").',
    parameters: {
      path: { type: 'string', description: 'Optional MVU variable path or substring filter' },
      limit: { type: 'number', description: 'Max recent commits to return (default 8, max 20)' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute(args, runCtx) {
      runCtx.signal.throwIfAborted()
      const { events } = collectSessionSnapshot(ctx, runCtx)
      const pathFilter = (args.path ?? '').trim()
      const normalizedFilter = pathFilter.replace(/^\$\./u, '').toLowerCase()
      const limit = Math.min(20, Math.max(1, Math.floor(args.limit ?? 8)))
      const entries: Array<{
        readonly seq: number
        readonly floor: number
        readonly summary: string
        readonly value?: unknown
        readonly matchingChanges: readonly { readonly path: string; readonly before?: unknown; readonly after?: unknown }[]
      }> = []
      let floorCount = 0
      for (const ev of events) {
        if (ev.type === 'user/message') {
          const msg = deriveEventMessage(ev)
          if (msg?.role === 'user' && isVisibleUserFloorSource(msg.source.kind)) floorCount += 1
        } else if (ev.type === 'assistant/message' || ev.type === 'tavern/greeting') {
          floorCount += 1
        } else if (ev.type === 'tavern/state-committed') {
          const changes = ev.data.changes ?? []
          const matchingChanges = normalizedFilter
            ? changes.filter(c => c.path.replace(/^\$\./u, '').toLowerCase().includes(normalizedFilter))
            : changes
          const pathVal = normalizedFilter ? getByPath(ev.data.variables, normalizedFilter) : undefined
          if (normalizedFilter && matchingChanges.length === 0 && pathVal === undefined) continue
          entries.push({
            seq: ev.seq,
            floor: floorCount,
            summary: ev.data.summary ?? '',
            ...(pathVal !== undefined ? { value: pathVal } : {}),
            matchingChanges: matchingChanges.map(c => ({
              path: c.path,
              ...(c.before !== undefined ? { before: c.before } : {}),
              ...(c.after !== undefined ? { after: c.after } : {}),
            })),
          })
        }
      }
      return Promise.resolve(JSON.stringify({
        totalCommits: entries.length,
        entries: entries.slice(-limit).reverse(),
      }, null, 2))
    },
  })

  return [searchHistoryTool, readFloorTool, queryStateHistoryTool] as const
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
