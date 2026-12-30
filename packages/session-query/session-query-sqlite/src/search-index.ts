/** SQLite 派生索引的读写与会话头映射。事务和连接由查询引擎持有。 */

import type { DatabaseSync } from 'node:sqlite'
import { SESSION_FORMAT_VERSION, type SessionHeader, type SessionId, type SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import { SessionQueryError, type SessionEventSearchDocument } from '@deepseek-ai/dsh-session-query'
import {
  type NormalizedEventRequest,
  type NormalizedSessionRequest,
  FTS_HIGHLIGHT_END,
  FTS_HIGHLIGHT_START,
  assertFts5OuterPredicateCount,
  assertPortableBindingCount,
  buildEventWhere,
  buildSessionWhere,
  quoteFtsData,
  sanitizeFtsText,
} from './query.ts'

/** 同一日志快照产生的索引内容，指纹包含会话头及截断代次。 */
export interface ObservedSession {
  header: SessionHeader
  inheritedEventCount: SessionLogOffset
  documents: SessionEventSearchDocument[]
  fingerprint: string
}

type SessionHeaderRow = {
  session_id: string
  version: number
  created_at: number
  cwd: string | null
  parent_session: string | null
  seed_length: number | null
  delegation_depth: number | null
  agent_preset: string | null
  truncation_generation: number | null
}

/** 包含会话头与排名所需字段的全文命中。 */
export type SearchRow = SessionHeaderRow & {
  live: number
  persisted: number
  seq: number
  type: string
  time: number
  surface: string
  marked_text: string
  match_count: number
  document_length: number
}

/**
 * 读取持久索引最近一次提交的全局代次。
 * @param db - 查询引擎持有的 SQLite 连接。
 * @returns 持久索引的代次，与单个会话的截断代次无关。
 */
export function mainGeneration(db: DatabaseSync): number {
  const row = db.prepare(
    'SELECT global_generation FROM search_state WHERE singleton = 1',
  ).get() as { global_generation: number }
  return row.global_generation
}

/**
 * 删除一个来源的会话头及其全文文档。
 * @param db - 查询引擎持有的 SQLite 连接。
 * @param source - 需要移除的持久或实时来源。
 * @param id - 会话标识。
 */
export function deleteSession(db: DatabaseSync, source: 'persisted' | 'live', id: SessionId): void {
  if (source === 'persisted') {
    db.prepare('DELETE FROM persisted_docs WHERE session_id = ?').run(id)
    db.prepare('DELETE FROM persisted_sessions WHERE id = ?').run(id)
  } else {
    db.prepare('DELETE FROM temp.live_docs WHERE session_id = ?').run(id)
    db.prepare('DELETE FROM temp.live_sessions WHERE id = ?').run(id)
  }
}

/**
 * 在当前事务中替换持久会话及其全文文档。
 * @param db - 查询引擎持有的 SQLite 连接。
 * @param entry - 同一观察中的会话头、继承切点与文档。
 * @param revision - 持久化来源的修订。
 * @param generation - 本次持久索引提交的代次。
 */
export function replacePersistedSession(
  db: DatabaseSync,
  entry: ObservedSession,
  revision: SessionPersistenceRevision,
  generation: number,
): void {
  deleteSession(db, 'persisted', entry.header.id)
  db.prepare(`
    INSERT INTO persisted_sessions
      (id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset,
       truncation_generation, revision, generation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    ...headerBindings(entry.header, entry.inheritedEventCount),
    revision,
    generation,
  )
  const insert = db.prepare(`
    INSERT INTO persisted_docs (text, session_id, seq, type, time, surface, codepoint_length)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  for (const document of entry.documents) {
    const text = sanitizeFtsText(document.text)
    insert.run(
      text,
      document.sessionId,
      document.seq,
      document.type,
      document.time,
      document.surface,
      Array.from(text).length,
    )
  }
}

/**
 * 在当前事务中替换当前连接的实时会话及其全文文档。
 * @param db - 查询引擎持有的 SQLite 连接。
 * @param entry - 同一观察中的会话头、继承切点与文档。
 * @param generation - 实时索引的本地代次。
 * @param persisted - 是否同时存在持久来源。
 */
export function replaceLiveSession(
  db: DatabaseSync,
  entry: ObservedSession,
  generation: number,
  persisted: boolean,
): void {
  deleteSession(db, 'live', entry.header.id)
  db.prepare(`
    INSERT INTO temp.live_sessions
      (id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset,
       truncation_generation, fingerprint, persisted, generation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    ...headerBindings(entry.header, entry.inheritedEventCount),
    entry.fingerprint,
    persisted ? 1 : 0,
    generation,
  )
  const insert = db.prepare(`
    INSERT INTO temp.live_docs (text, session_id, seq, type, time, surface, codepoint_length)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  for (const document of entry.documents) {
    const text = sanitizeFtsText(document.text)
    insert.run(
      text,
      document.sessionId,
      document.seq,
      document.type,
      document.time,
      document.surface,
      Array.from(text).length,
    )
  }
}

/**
 * 对可见日志按会话排名。
 * @param db - 查询引擎持有的 SQLite 连接。
 * @param request - 已规范化的会话查询。
 * @param offset - 起始偏移量。
 * @param persistenceVisible - 本次观察是否挂载持久化服务。
 * @returns 每个命中会话的最佳文档，额外读取一条用于分页。
 */
export function querySessions(
  db: DatabaseSync,
  request: NormalizedSessionRequest,
  offset: number,
  persistenceVisible: boolean,
): SearchRow[] {
  const selected = selectedDocumentsSql()
  const sessionWhere = buildSessionWhere(request.sessionFilters)
  const eventWhere = buildEventWhere(request.eventFilters)
  assertFts5OuterPredicateCount(sessionWhere.predicateCount + eventWhere.predicateCount)
  const where = [sessionWhere.sql, eventWhere.sql].filter(Boolean).join(' AND ')
  const bindings = [
    ...selectedDocumentsParams(request.query, persistenceVisible),
    ...sessionWhere.params,
    ...eventWhere.params,
    request.limit + 1,
    offset,
  ]
  assertPortableBindingCount(bindings.length)
  return db.prepare(`
    ${selected.sql},
    filtered AS (
      SELECT * FROM matched ${where.length === 0 ? '' : `WHERE ${where}`}
    ),
    ranked AS (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY session_id
        ORDER BY match_count DESC, document_length ASC, time DESC, seq DESC
      ) AS event_rank
      FROM filtered
    )
    SELECT * FROM ranked
    WHERE event_rank = 1
    ORDER BY match_count DESC, document_length ASC, time DESC, session_id ASC, seq DESC
    LIMIT ? OFFSET ?
  `).all(...bindings) as SearchRow[]
}

/**
 * 对一个会话的可见文档排名。
 * @param db - 查询引擎持有的 SQLite 连接。
 * @param request - 已规范化的事件查询。
 * @param offset - 起始偏移量。
 * @param persistenceVisible - 本次观察是否挂载持久化服务。
 * @returns 命中文档，额外读取一条用于分页。
 */
export function queryEvents(
  db: DatabaseSync,
  request: NormalizedEventRequest,
  offset: number,
  persistenceVisible: boolean,
): SearchRow[] {
  const selected = selectedDocumentsSql()
  const eventWhere = buildEventWhere(request.filters)
  assertFts5OuterPredicateCount(1 + eventWhere.predicateCount)
  const where = ['session_id = ?', eventWhere.sql].filter(Boolean).join(' AND ')
  const bindings = [
    ...selectedDocumentsParams(request.query, persistenceVisible),
    request.sessionId,
    ...eventWhere.params,
    request.limit + 1,
    offset,
  ]
  assertPortableBindingCount(bindings.length)
  return db.prepare(`
    ${selected.sql}
    SELECT * FROM matched
    WHERE ${where}
    ORDER BY match_count DESC, document_length ASC, time DESC, seq DESC
    LIMIT ? OFFSET ?
  `).all(...bindings) as SearchRow[]
}

/**
 * 读取事件页的会话头与游标代次，实时来源优先。
 * @param db - 查询引擎持有的 SQLite 连接。
 * @param sessionId - 会话标识。
 * @param persistenceVisible - 本次观察是否挂载持久化服务。
 * @param persistenceEpoch - 挂载实例变更时递增的序号。
 * @returns 来自同一索引行的会话头与游标代次。
 */
export function targetObservation(
  db: DatabaseSync,
  sessionId: SessionId,
  persistenceVisible: boolean,
  persistenceEpoch: number,
): { header: SessionHeader; generation: string } {
  const live = db.prepare(
    `SELECT
      id AS session_id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset,
      truncation_generation, generation
    FROM temp.live_sessions
    WHERE id = ?`,
  ).get(sessionId) as (SessionHeaderRow & { generation: number }) | undefined
  if (live !== undefined) {
    return { header: rowHeader(live), generation: `live:${live.generation}` }
  }
  if (persistenceVisible) {
    const persisted = db.prepare(
      `SELECT
        id AS session_id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset,
        truncation_generation, generation
      FROM persisted_sessions
      WHERE id = ?`,
    ).get(sessionId) as (SessionHeaderRow & { generation: number }) | undefined
    if (persisted !== undefined) {
      return {
        header: rowHeader(persisted),
        generation: `persisted:${persistenceEpoch}:${persisted.generation}`,
      }
    }
  }
  throw new SessionQueryError(
    `session "${sessionId}" not found`,
    'SESSION_QUERY_SESSION_NOT_FOUND',
  )
}

/** 两类索引按相同顺序绑定会话头，未截断的日志在数据库中用 NULL 表示。 */
function headerBindings(
  header: SessionHeader,
  inheritedEventCount: SessionLogOffset,
): (string | number | null)[] {
  return [
    header.id,
    header.version,
    header.createdAt,
    header.cwd ?? null,
    header.parentSession ?? null,
    header.isSeeded ? inheritedEventCount : null,
    header.delegationDepth ?? null,
    header.agentPreset ?? null,
    header.truncationGeneration ?? null,
  ]
}

function selectedDocumentsSql(): { sql: string } {
  return {
    sql: `WITH candidates AS (
      SELECT
        pd.session_id AS session_id,
        ps.version AS version,
        ps.created_at AS created_at,
        ps.cwd AS cwd,
        ps.parent_session AS parent_session,
        ps.seed_length AS seed_length,
        ps.delegation_depth AS delegation_depth,
        ps.agent_preset AS agent_preset,
        ps.truncation_generation AS truncation_generation,
        0 AS live,
        1 AS persisted,
        CAST(pd.seq AS INTEGER) AS seq,
        pd.type AS type,
        CAST(pd.time AS INTEGER) AS time,
        pd.surface AS surface,
        highlight(persisted_docs, 0, ?, ?) AS marked_text,
        CAST(pd.codepoint_length AS INTEGER) AS document_length
      FROM persisted_docs AS pd
      JOIN persisted_sessions AS ps ON ps.id = pd.session_id
      WHERE persisted_docs MATCH ?
        AND ? = 1
        AND NOT EXISTS (SELECT 1 FROM temp.live_sessions AS ls WHERE ls.id = pd.session_id)
      UNION ALL
      SELECT
        ld.session_id AS session_id,
        ls.version AS version,
        ls.created_at AS created_at,
        ls.cwd AS cwd,
        ls.parent_session AS parent_session,
        ls.seed_length AS seed_length,
        ls.delegation_depth AS delegation_depth,
        ls.agent_preset AS agent_preset,
        ls.truncation_generation AS truncation_generation,
        1 AS live,
        CASE WHEN ? = 1 THEN ls.persisted ELSE 0 END AS persisted,
        CAST(ld.seq AS INTEGER) AS seq,
        ld.type AS type,
        CAST(ld.time AS INTEGER) AS time,
        ld.surface AS surface,
        highlight(live_docs, 0, ?, ?) AS marked_text,
        CAST(ld.codepoint_length AS INTEGER) AS document_length
      FROM temp.live_docs AS ld
      JOIN temp.live_sessions AS ls ON ls.id = ld.session_id
      WHERE live_docs MATCH ?
    ), matched AS (
      SELECT *,
        (
          length(CAST(marked_text AS BLOB))
          - length(CAST(replace(marked_text, ?, '') AS BLOB))
        ) / ? AS match_count
      FROM candidates
    )`,
  }
}

function selectedDocumentsParams(query: string, persistenceVisible: boolean): Array<string | number> {
  const expression = quoteFtsData(query)
  const visible = persistenceVisible ? 1 : 0
  return [
    FTS_HIGHLIGHT_START,
    FTS_HIGHLIGHT_END,
    expression,
    visible,
    visible,
    FTS_HIGHLIGHT_START,
    FTS_HIGHLIGHT_END,
    expression,
    FTS_HIGHLIGHT_START,
    Buffer.byteLength(FTS_HIGHLIGHT_START, 'utf8'),
  ]
}

/**
 * 将索引行还原为会话头，省略未设置的字段。
 * @param row - 持久或实时索引中的会话头列。
 * @returns 与原始日志同代的会话头。
 */
export function rowHeader(row: SessionHeaderRow): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: row.session_id as SessionId,
    createdAt: row.created_at,
    ...row.cwd === null ? {} : { cwd: row.cwd },
    ...row.parent_session === null ? {} : { parentSession: row.parent_session as SessionId },
    isSeeded: row.seed_length !== null,
    ...row.delegation_depth === null ? {} : { delegationDepth: row.delegation_depth },
    ...row.agent_preset === null ? {} : { agentPreset: row.agent_preset },
    ...row.truncation_generation === null ? {} : { truncationGeneration: row.truncation_generation },
  }
}
