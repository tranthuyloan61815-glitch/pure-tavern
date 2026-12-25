/**
 * Authenticated, SSRF-proof, body-bounded HTTP API routes for Pure Tavern assets,
 * MVU variable inspection/manual overrides, slash commands, and background AI tools.
 *
 * Security invariants enforced on every endpoint:
 * 1. Requires valid DSH trusted connection AND `peer.principal.kind === 'owner'`.
 * 2. Caps inbound payloads at `MAX_TAVERN_BODY_BYTES` (15 MiB) returning HTTP 413 cleanly.
 * 3. Rejects arbitrary external `llmConfig` / `baseUrl` / `endpoint` SSRF targets on AI endpoints;
 *    all model invocations route exclusively through `ctx.llm.stream` using DSH defaults.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/http-routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createSystemMessage, createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { foldSurface, SessionId, SessionSeq, tavernMessageProjections } from '@deepseek-ai/dsh-session'
import type { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library'
import { normalizeWorldInfoEntry } from '@deepseek-ai/dsh-tavern-asset-library/card-parser'
import type {
  TavernPreset,
  TavernProfileAnswer,
  TavernQuickReply,
  TavernReasoningEffort,
  TavernRegexRule,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { executeSlashCommand } from './macro-slash.ts'
import { applyMvuCommands, parseInlineMvuCommands, stripMvuProtocolBlocks, toTavernVarMap } from './mvu-engine.ts'
import {
  deriveSessionMvuProjection,
  findLatestAssistantFloor,
  indexEventsBySeq,
  inspectTavernPromptAssembly,
  resolveFoldedFloorMessage,
  resolveLatestBackgroundStatus,
  resolveScenarioForSession,
  resolveSessionCandidates,
  resolveSessionGuides,
  resolveSessionPosture,
  resolveSessionSettings,
  resolveSessionTavernAssets,
  resolveSessionUserName,
} from './prompt-assembler.ts'
import type { TavernBackgroundRunner } from './background-runner.ts'
import type { ResolvedConfig } from './config.ts'
import type { TavernVarMap } from './types.ts'

/** Maximum request body accepted on `/api/tavern/*` endpoints (15 MiB). */
export const MAX_TAVERN_BODY_BYTES = 15 * 1024 * 1024

class BodyTooLargeError extends Error {
  constructor() {
    super(`Payload exceeds ${MAX_TAVERN_BODY_BYTES} bytes limit`)
    this.name = 'BodyTooLargeError'
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

async function readBoundedBody(req: IncomingMessage): Promise<Buffer> {
  const declaredLen = Number(req.headers['content-length'])
  if (Number.isFinite(declaredLen) && declaredLen > MAX_TAVERN_BODY_BYTES) {
    req.resume()
    throw new BodyTooLargeError()
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const rawChunk of req) {
    // A Node request stream yields Buffers unless it was set to string encoding.
    /* v8 ignore next -- an incoming request yields Buffer chunks */
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array)
    total += chunk.length
    if (total > MAX_TAVERN_BODY_BYTES) {
      // Stop reading without destroying the socket: the caller still has to write
      // the 413 response, and destroying first drops that write.
      req.pause()
      throw new BodyTooLargeError()
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readBoundedJson(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readBoundedBody(req)
    const text = raw.toString('utf8').trim()
    if (!text) return {}
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJson(res, 400, { code: 'BAD_REQUEST', error: 'JSON body must be an object' })
      return null
    }
    return parsed as Record<string, unknown>
  } catch (error: unknown) {
    if (error instanceof BodyTooLargeError) {
      sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', error: error.message })
      return null
    }
    sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid JSON request body' })
    return null
  }
}

/** Enforce trusted DSH connection and `principal.kind === 'owner'`. */
function requireOwner(ctx: Context, req: IncomingMessage, res: ServerResponse): boolean {
  const admission = ctx.connection.admit(req)
  if ('rejection' in admission) {
    sendJson(res, admission.rejection, { code: admission.rejection === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN', error: 'Connection rejected' })
    return false
  }
  const principalKind: string = admission.peer.principal.kind
  if (principalKind !== 'owner') {
    sendJson(res, 403, { code: 'FORBIDDEN', error: 'Owner authorization required for /api/tavern routes' })
    return false
  }
  return true
}

/**
 * Name the fields a body carried that the readers could not accept.
 *
 * A typed reader answers `undefined` for an absent field and for an invalid one
 * alike, so a caller that omits the field on `undefined` answers 200 while the
 * stored value stays as it was — the request looks applied and is not. This
 * reports the difference so the route can reject instead.
 * @param body - Parsed request body.
 * @param fields - Field names this route reads through a typed reader.
 * @param read - The reader for one field, or `undefined` when the field is absent.
 * @returns The names that were present but rejected; empty when all are fine.
 */
function rejectedFields(
  body: Record<string, unknown>,
  fields: readonly { readonly name: string; readonly read: (v: unknown) => unknown }[],
): readonly string[] {
  const rejected: string[] = []
  for (const field of fields) {
    if (body[field.name] === undefined) continue
    if (field.read(body[field.name]) === undefined) rejected.push(field.name)
  }
  return rejected
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

/** Read an optional finite number field, rejecting anything else. */
function asOptionalNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/** Read an optional boolean field, rejecting anything else. */
function asOptionalBoolean(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined
}

/** Validate the PNG signature (`avatars/<id>.png` and `GET .../avatar` serve `image/png`). */
function isSupportedAvatarImage(raw: Buffer): boolean {
  return raw.length >= 8 && raw.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))
}

/** Read an optional string field, rejecting anything else. */
function asOptionalString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

/** Read an optional memory kind, rejecting anything else. */
function asOptionalMemoryKind(v: unknown): 'note' | 'pinned' | 'summary' | undefined {
  return v === 'note' || v === 'pinned' || v === 'summary' ? v : undefined
}

/** Read an optional array of strings, rejecting anything else. */
function asOptionalStringArray(v: unknown): readonly string[] | undefined {
  return Array.isArray(v) && v.every((item): item is string => typeof item === 'string') ? v : undefined
}

/** Read an optional array of finite numbers, rejecting anything else. */
function asOptionalNumberArray(v: unknown): readonly number[] | undefined {
  return Array.isArray(v) && v.every((item): item is number => typeof item === 'number' && Number.isFinite(item)) ? v : undefined
}

/** Read a field that is a string or an explicit null, rejecting anything else. */
function asOptionalStringOrNull(v: unknown): string | null | undefined {
  return typeof v === 'string' || v === null ? v : undefined
}

/** Read an optional record of string values, rejecting anything else. */
function asOptionalStringRecord(v: unknown): Record<string, string> | undefined {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined
  const entries = Object.entries(v as Record<string, unknown>)
  return entries.every(([, item]) => typeof item === 'string') ? (v as Record<string, string>) : undefined
}

/** Read an optional array of profile answers, rejecting anything else. */
function asOptionalProfileAnswers(v: unknown): readonly TavernProfileAnswer[] | undefined {
  if (!Array.isArray(v)) return undefined
  const items: TavernProfileAnswer[] = []
  for (const raw of v) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const item = raw as Record<string, unknown>
    const createdAt = asOptionalNumber(item['createdAt'])
    if (typeof item['id'] !== 'string' || typeof item['topic'] !== 'string') return undefined
    if (typeof item['question'] !== 'string' || typeof item['answer'] !== 'string') return undefined
    if (createdAt === undefined) return undefined
    items.push({
      id: item['id'],
      topic: item['topic'],
      question: item['question'],
      answer: item['answer'],
      createdAt,
    })
  }
  return items
}

/**
 * Build the validated subset of a user-profile update body.
 *
 * The whole body used to reach the store, so an arbitrary `rawAnswers` shape was
 * written into durable JSON.
 * @param body - Parsed request body.
 * @returns The fields to apply.
 */
function readUserProfileInput(body: Record<string, unknown>): Parameters<TavernAssetStore['updateUserProfile']>[0] {
  const rawAnswers = asOptionalProfileAnswers(body['rawAnswers'])
  const confirm = asOptionalBoolean(body['confirm'])
  const defaultEnabledNewGames = asOptionalBoolean(body['defaultEnabledNewGames'])
  return {
    ...(rawAnswers !== undefined ? { rawAnswers } : {}),
    ...(typeof body['draftText'] === 'string' ? { draftText: body['draftText'] } : {}),
    ...(typeof body['confirmedText'] === 'string' ? { confirmedText: body['confirmedText'] } : {}),
    ...(defaultEnabledNewGames !== undefined ? { defaultEnabledNewGames } : {}),
    ...(confirm !== undefined ? { confirm } : {}),
  }
}

/**
 * Read an optional array of World Info entries, rejecting anything else.
 *
 * `normalizeWorldInfoEntry` is deliberately tolerant because it normalizes
 * heterogeneous card exports; at a wire boundary a malformed element should be
 * reported rather than coerced into an entry the caller did not send.
 * @param v - Untyped request field.
 * @returns The entries, or `undefined` when the value is not an array of objects.
 */
function asOptionalWorldEntries(v: unknown): readonly unknown[] | undefined {
  if (!Array.isArray(v)) return undefined
  return v.every(item => item !== null && typeof item === 'object' && !Array.isArray(item)) ? v : undefined
}

/** Read an optional array of preset prompt items, rejecting anything else. */
function asOptionalPresetPrompts(v: unknown): TavernPreset['prompts'] | undefined {
  if (!Array.isArray(v)) return undefined
  const items: TavernPreset['prompts'][number][] = []
  for (const raw of v) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const item = raw as Record<string, unknown>
    const role = item['role']
    if (typeof item['identifier'] !== 'string' || typeof item['name'] !== 'string') return undefined
    if (typeof item['content'] !== 'string' || typeof item['enabled'] !== 'boolean') return undefined
    if (role !== 'system' && role !== 'user' && role !== 'assistant') return undefined
    items.push({
      identifier: item['identifier'],
      name: item['name'],
      role,
      content: item['content'],
      enabled: item['enabled'],
      ...(typeof item['marker'] === 'boolean' ? { marker: item['marker'] } : {}),
      ...(asOptionalNumber(item['injectionPosition']) !== undefined
        ? { injectionPosition: asOptionalNumber(item['injectionPosition']) } : {}),
      ...(asOptionalNumber(item['injectionDepth']) !== undefined
        ? { injectionDepth: asOptionalNumber(item['injectionDepth']) } : {}),
      ...(asOptionalNumber(item['injectionOrder']) !== undefined
        ? { injectionOrder: asOptionalNumber(item['injectionOrder']) } : {}),
      ...(typeof item['forbidOverrides'] === 'boolean' ? { forbidOverrides: item['forbidOverrides'] } : {}),
    })
  }
  return items
}

/**
 * Build the validated subset of a preset upsert body.
 *
 * A request body crosses a wire boundary, so each field is read through a typed
 * reader rather than spread into the store: an unvalidated `prompts` or `sampling`
 * would otherwise reach durable JSON with whatever shape the caller sent.
 */
/**
 * Build the validated subset of a preset upsert body.
 *
 * A request body crosses a wire boundary, so each field is read through a typed
 * reader rather than spread into the store: an unvalidated `prompts` or `sampling`
 * would otherwise reach durable JSON with whatever shape the caller sent. Each
 * read is bound once so the spread carries a narrowed value.
 */
function readPresetInput(body: Record<string, unknown>, name: string): Partial<TavernPreset> & Pick<TavernPreset, 'name'> {
  const isDefault = asOptionalBoolean(body['isDefault'])
  const promptOrder = asOptionalStringArray(body['promptOrder'])
  const wiDepth = asOptionalNumber(body['wiDepth'])
  const wiScanDepth = asOptionalNumber(body['wiScanDepth'])
  const wiRecursive = asOptionalBoolean(body['wiRecursive'])
  const mergeSystemMessages = asOptionalBoolean(body['mergeSystemMessages'])
  const storyOutputToolCall = asOptionalBoolean(body['storyOutputToolCall'])
  const sampling = body['sampling']
  const samplingRecord = sampling !== null && typeof sampling === 'object' && !Array.isArray(sampling)
    ? (sampling as Record<string, unknown>)
    : undefined
  const temperature = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['temperature']) : undefined
  const topP = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['topP']) : undefined
  const maxTokens = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['maxTokens']) : undefined
  const presencePenalty = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['presencePenalty']) : undefined
  const frequencyPenalty = samplingRecord !== undefined ? asOptionalNumber(samplingRecord['frequencyPenalty']) : undefined
  const stop = samplingRecord !== undefined ? asOptionalStringArray(samplingRecord['stop']) : undefined
  const rawEffort = samplingRecord !== undefined ? samplingRecord['reasoningEffort'] : undefined
  const allowedEfforts = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])
  const reasoningEffort = typeof rawEffort === 'string' && allowedEfforts.has(rawEffort)
    ? (rawEffort as TavernReasoningEffort)
    : undefined
  const clearReasoningEffort = samplingRecord !== undefined && rawEffort === null
  const prompts = asOptionalPresetPrompts(body['prompts'])
  return {
    name,
    ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
    ...(isDefault !== undefined ? { isDefault } : {}),
    ...(samplingRecord !== undefined ? {
      sampling: {
        ...(temperature !== undefined ? { temperature } : {}),
        ...(topP !== undefined ? { topP } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(presencePenalty !== undefined ? { presencePenalty } : {}),
        ...(frequencyPenalty !== undefined ? { frequencyPenalty } : {}),
        ...(stop !== undefined ? { stop } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        ...(clearReasoningEffort ? { reasoningEffort: undefined } : {}),
      },
    } : {}),
    ...(promptOrder !== undefined ? { promptOrder } : {}),
    ...(prompts !== undefined ? { prompts } : {}),
    ...(wiDepth !== undefined ? { wiDepth } : {}),
    ...(wiScanDepth !== undefined ? { wiScanDepth } : {}),
    ...(wiRecursive !== undefined ? { wiRecursive } : {}),
    ...(mergeSystemMessages !== undefined ? { mergeSystemMessages } : {}),
    ...(storyOutputToolCall !== undefined ? { storyOutputToolCall } : {}),
  }
}

/** Build the validated subset of a regex-rule upsert body. */
function readRegexRuleInput(
  body: Record<string, unknown>,
  scriptName: string,
  findRegex: string,
): Partial<TavernRegexRule> & Pick<TavernRegexRule, 'scriptName' | 'findRegex'> {
  const trimStrings = asOptionalStringArray(body['trimStrings'])
  const placement = asOptionalNumberArray(body['placement'])
  const disabled = asOptionalBoolean(body['disabled'])
  const markdownOnly = asOptionalBoolean(body['markdownOnly'])
  const promptOnly = asOptionalBoolean(body['promptOnly'])
  const runOnEdit = asOptionalBoolean(body['runOnEdit'])
  const minDepth = asOptionalNumber(body['minDepth'])
  const maxDepth = asOptionalNumber(body['maxDepth'])
  return {
    scriptName,
    findRegex,
    ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
    ...(typeof body['replaceString'] === 'string' ? { replaceString: body['replaceString'] } : {}),
    ...(trimStrings !== undefined ? { trimStrings } : {}),
    ...(placement !== undefined ? { placement } : {}),
    ...(disabled !== undefined ? { disabled } : {}),
    ...(markdownOnly !== undefined ? { markdownOnly } : {}),
    ...(promptOnly !== undefined ? { promptOnly } : {}),
    ...(runOnEdit !== undefined ? { runOnEdit } : {}),
    ...(minDepth !== undefined ? { minDepth } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(typeof body['cardId'] === 'string' ? { cardId: body['cardId'] } : {}),
  }
}

/** Build the validated subset of a quick-reply upsert body. */
function readQuickReplyInput(
  body: Record<string, unknown>,
  label: string,
  message: string,
): Partial<TavernQuickReply> & Pick<TavernQuickReply, 'label' | 'message'> {
  const executeOnClick = asOptionalBoolean(body['executeOnClick'])
  const order = asOptionalNumber(body['order'])
  return {
    label,
    message,
    ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
    ...(executeOnClick !== undefined ? { executeOnClick } : {}),
    ...(order !== undefined ? { order } : {}),
  }
}

function pathSegments(pathname: string): string[] {
  const sub = pathname.slice('/api/tavern'.length).replace(/^\/+|\/+$/gu, '')
  if (!sub) return []
  return sub.split('/').map((segment) => {
    try {
      return decodeURIComponent(segment)
    } catch {
      // A malformed percent escape is a client error, not a server fault; the
      // route handler reports it as 400 rather than letting URIError reach the
      // generic 500 catch.
      throw new BadPathError()
    }
  })
}

/** Thrown when a request path carries a malformed percent escape. */
class BadPathError extends Error {
  constructor() {
    super('Malformed percent-encoding in request path')
    this.name = 'BadPathError'
  }
}

async function runHostLlmPrompt(
  ctx: Context,
  config: ResolvedConfig,
  systemText: string,
  userText: string,
): Promise<string> {
  const defaultSel = ctx.get('agentDefaultModel')?.currentSelection()
  if (defaultSel === undefined || !defaultSel.provider || !defaultSel.model) {
    throw new Error('NO_DEFAULT_MODEL: Configure a default model in Settings -> Models before running Tavern AI assist')
  }
  const options: GenerateOptions = {
    provider: defaultSel.provider,
    model: defaultSel.model,
    ...(defaultSel.reasoningEffort !== undefined ? { reasoningEffort: defaultSel.reasoningEffort } : {}),
    messages: [
      createSystemMessage(systemText),
      createUserMessage({ content: [{ type: 'text', text: userText }], source: { kind: 'user' } }),
    ],
    maxTokens: config.backgroundSampling.maxTokens,
    temperature: config.backgroundSampling.temperature,
  }
  let output = ''
  for await (const chunk of ctx.llm.stream(options)) {
    if (chunk.type === 'text-delta') output += chunk.text
  }
  return output.trim()
}

/**
 * Mount authenticated `/api/tavern/*` HTTP routes onto `ctx.webServer`.
 * Returns the route disposer.
 */
export function registerTavernHttpRoutes(
  ctx: Context,
  assetStore: TavernAssetStore,
  config: ResolvedConfig,
  backgroundRunner?: TavernBackgroundRunner,
): () => void {
  return ctx.webServer.register({
    kind: 'prefix',
    path: '/api/tavern',
    handler: async (req, res) => {
      if (!requireOwner(ctx, req, res)) return
      // `node:http` always sets both, so the fallbacks cover a non-server socket.
      /* v8 ignore start -- an incoming request always carries a method and a url */
      const method = req.method ?? 'GET'
      const url = new URL(req.url ?? '/api/tavern', 'http://localhost')
      /* v8 ignore stop */
      let segs: string[]
      try {
        segs = pathSegments(url.pathname)
      } catch (error: unknown) {
        // `pathSegments` throws only the `BadPathError` it raises itself.
        /* v8 ignore start -- the path reader raises only its own error */
        if (error instanceof BadPathError) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: error.message })
          return
        }
        throw error
        /* v8 ignore stop */
      }
      const seg1 = segs[1] ?? ''
      const seg2 = segs[2] ?? ''
      const seg3 = segs[3] ?? ''

      try {
        // GET /api/tavern/health
        if (method === 'GET' && segs.length === 1 && segs[0] === 'health') {
          sendJson(res, 200, { ok: true, mode: 'pure-tavern-native' })
          return
        }

        // ---- Pure Tavern Scenarios (绑定 DSH Workspace) ----
        if (segs[0] === 'scenarios') {
          const workspacesSvc = ctx.get('workspaceRegistry')
          const resolveTitleConflict = (title: string, excludeWorkspaceId?: string): boolean => {
            if (workspacesSvc === undefined) return false
            return workspacesSvc.list().some(w => w.id !== excludeWorkspaceId && w.title === title)
          }
          const resolveOptionalStringPatch = (body: Record<string, unknown>, key: string): string | null | undefined => {
            const raw = body[key]
            if (raw === null) return null
            if (typeof raw === 'string') return raw.trim() || null
            return undefined
          }
          const resolveIdListPatch = (body: Record<string, unknown>, key: string): readonly string[] | undefined => {
            const raw = body[key]
            return Array.isArray(raw) && raw.every((item): item is string => typeof item === 'string')
              ? raw.filter(Boolean)
              : undefined
          }
          // A field that is present but not the declared shape is rejected rather
          // than dropped: silently omitting it answered 200 while the stored value
          // stayed as it was. `null` on an optional string stays valid, because it
          // means "clear this".
          const rejectedScenarioFields = (body: Record<string, unknown>): readonly string[] => {
            const rejected: string[] = []
            for (const key of ['defaultCardId', 'defaultPresetId', 'scriptId', 'creatorSessionId']) {
              const raw = body[key]
              if (raw === undefined || raw === null || typeof raw === 'string') continue
              rejected.push(key)
            }
            for (const key of ['worldInfoIds', 'regexIds']) {
              const raw = body[key]
              if (raw === undefined) continue
              if (!Array.isArray(raw) || !raw.every((item): item is string => typeof item === 'string')) {
                rejected.push(key)
              }
            }
            return rejected
          }
          const rejectInvalidScenarioFields = (body: Record<string, unknown>, res: ServerResponse): boolean => {
            const rejected = rejectedScenarioFields(body)
            if (rejected.length === 0) return false
            sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
            return true
          }

          if (method === 'GET' && segs.length === 1) {
            const all = await assetStore.listScenarios()
            const scenarios = []
            for (const item of all) {
              if (workspacesSvc !== undefined) {
                const liveWs = workspacesSvc.get(WorkspaceId(item.workspaceId))
                if (liveWs === undefined) {
                  await assetStore.deleteScenario(item.workspaceId)
                  continue
                }
                scenarios.push({ ...item, title: liveWs.title })
              } else {
                scenarios.push(item)
              }
            }
            sendJson(res, 200, { scenarios })
            return
          }

          if (method === 'GET' && segs.length === 2) {
            const workspaceId = seg1
            const liveWs = workspacesSvc?.get(WorkspaceId(workspaceId))
            const existing = await assetStore.getScenario(workspaceId)
            if (existing !== null) {
              sendJson(res, 200, { scenario: { ...existing, title: liveWs?.title ?? existing.title } })
              return
            }
            if (liveWs === undefined) {
              sendJson(res, 404, { code: 'SCENARIO_NOT_FOUND', error: '剧本不存在' })
              return
            }
            const scenario = {
              workspaceId,
              title: liveWs.title,
              synopsis: '',
              directory: liveWs.path,
              worldInfoIds: [],
              regexIds: [],
              createdAt: Date.now(),
              updatedAt: Date.now(),
            }
            sendJson(res, 200, { scenario })
            return
          }

          if (method === 'POST' && segs.length === 1) {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            if (rejectInvalidScenarioFields(body, res)) return
            const title = asString(body['title']).trim()
            if (!title) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: '剧本名称不能为空' })
              return
            }
            if (workspacesSvc === undefined) {
              sendJson(res, 503, { code: 'WORKSPACE_UNAVAILABLE', error: '工作区注册服务不可用' })
              return
            }
            if (resolveTitleConflict(title)) {
              sendJson(res, 409, { code: 'SCENARIO_NAME_CONFLICT', error: `已存在名为“${title}”的剧本` })
              return
            }
            const defaultCardId = resolveOptionalStringPatch(body, 'defaultCardId') ?? undefined
            const defaultPresetId = resolveOptionalStringPatch(body, 'defaultPresetId') ?? undefined
            let scriptId = resolveOptionalStringPatch(body, 'scriptId') ?? undefined
            const rawScriptText = asString(body['rawScriptText']).trim()
            if (rawScriptText !== '') {
              const imported = await assetStore.importScript({
                title: asString(body['scriptTitle']).trim() || `${title} 剧本正文`,
                rawText: rawScriptText,
                ...(defaultCardId !== undefined ? { boundCardId: defaultCardId } : {}),
              })
              scriptId = imported.id
            }
            const scenariosRoot = ctx.get('workspaceController')?.scenariosDirectory
              ?? join(dirname(assetStore.rootDir), 'scenarios')
            const directory = await assetStore.allocateScenarioDirectory(scenariosRoot, title)
            const workspace = await workspacesSvc.create(directory, title)
            const scenario = await assetStore.upsertScenario({
              workspaceId: workspace.id,
              title: workspace.title,
              synopsis: asString(body['synopsis']).trim(),
              directory: workspace.path,
              defaultCardId: defaultCardId ?? null,
              defaultPresetId: defaultPresetId ?? null,
              worldInfoIds: resolveIdListPatch(body, 'worldInfoIds') ?? [],
              regexIds: resolveIdListPatch(body, 'regexIds') ?? [],
              scriptId: scriptId ?? null,
              creatorSessionId: resolveOptionalStringPatch(body, 'creatorSessionId') ?? null,
            })
            sendJson(res, 201, {
              scenario,
              workspace: {
                workspaceId: workspace.id,
                path: workspace.path,
                title: workspace.title,
              },
            })
            return
          }

          if ((method === 'POST' || method === 'PATCH') && segs.length === 2) {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            if (rejectInvalidScenarioFields(body, res)) return
            const workspaceId = seg1
            const liveWs = workspacesSvc?.get(WorkspaceId(workspaceId))
            const existing = await assetStore.getScenario(workspaceId)
            if (liveWs === undefined && existing === null) {
              sendJson(res, 404, { code: 'SCENARIO_NOT_FOUND', error: '剧本不存在' })
              return
            }
            const proposedTitle = typeof body['title'] === 'string' ? body['title'].trim() : undefined
            if (proposedTitle !== undefined && proposedTitle === '') {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: '剧本名称不能为空' })
              return
            }
            if (proposedTitle !== undefined && resolveTitleConflict(proposedTitle, workspaceId)) {
              sendJson(res, 409, { code: 'SCENARIO_NAME_CONFLICT', error: `已存在名为“${proposedTitle}”的剧本` })
              return
            }
            // The not-found answer above already rejected the case where neither
            // a live workspace nor a stored row exists.
            /* v8 ignore next 2 -- one of the two is always present here */
            let effectiveTitle = liveWs?.title ?? existing?.title ?? workspaceId
            // A workspace the registry does not hold cannot be renamed, so the
            // stored row's title is what a proposed title would replace.
            /* v8 ignore next -- a row without a live workspace has no title to keep */
            if (proposedTitle !== undefined && liveWs !== undefined && liveWs.title !== proposedTitle) {
              await liveWs.setTitle(proposedTitle)
              effectiveTitle = proposedTitle
            } else if (proposedTitle !== undefined) {
              effectiveTitle = proposedTitle
            }
            const defaultCardId = resolveOptionalStringPatch(body, 'defaultCardId')
            const defaultPresetId = resolveOptionalStringPatch(body, 'defaultPresetId')
            let scriptId = resolveOptionalStringPatch(body, 'scriptId')
            const rawScriptText = asString(body['rawScriptText']).trim()
            if (rawScriptText !== '') {
              const effectiveCard = defaultCardId === undefined ? existing?.defaultCardId : (defaultCardId ?? undefined)
              const imported = await assetStore.importScript({
                title: asString(body['scriptTitle']).trim() || `${effectiveTitle} 剧本正文`,
                rawText: rawScriptText,
                ...(effectiveCard !== undefined ? { boundCardId: effectiveCard } : {}),
              })
              scriptId = imported.id
            }
            const scenario = await assetStore.upsertScenario({
              workspaceId,
              title: effectiveTitle,
              ...(typeof body['synopsis'] === 'string' ? { synopsis: body['synopsis'].trim() } : {}),
              // A row written by hand can omit the directory, and a session no
              // workspace owns has no live path to fall back to.
              directory: liveWs?.path ?? existing?.directory ?? '',
              defaultCardId,
              defaultPresetId,
              worldInfoIds: resolveIdListPatch(body, 'worldInfoIds'),
              regexIds: resolveIdListPatch(body, 'regexIds'),
              scriptId,
            })
            sendJson(res, 200, { scenario })
            return
          }

          if (method === 'DELETE' && segs.length === 2) {
            const removeWs = url.searchParams.get('deleteWorkspace') === '1'
            const deletedScenario = await assetStore.deleteScenario(seg1)
            let deletedWorkspace = false
            if (removeWs && workspacesSvc !== undefined) {
              deletedWorkspace = await workspacesSvc.delete(WorkspaceId(seg1))
            }
            sendJson(res, deletedScenario || deletedWorkspace ? 200 : 404, {
              deleted: deletedScenario || deletedWorkspace,
            })
            return
          }
        }

        // ---- Character Cards ----
        if (segs[0] === 'cards') {
          if (method === 'GET' && segs.length === 1) {
            sendJson(res, 200, { cards: await assetStore.listCards() })
            return
          }
          if (method === 'GET' && segs.length === 2) {
            const card = await assetStore.getCard(seg1)
            if (card === null) { sendJson(res, 404, { error: 'CARD_NOT_FOUND' }); return }
            sendJson(res, 200, { card })
            return
          }
          if (method === 'POST' && segs.length === 1) {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const name = asOptionalString(body['name'])?.trim()
            if (name === undefined || name === '') {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: 'name required' })
              return
            }
            const greetings = asOptionalStringArray(body['greetings'])?.filter(g => g.trim() !== '') ?? []
            const firstMes = greetings[0] ?? asString(body['first_mes'], '')
            const altGreetings = greetings.length > 1 ? greetings.slice(1) : []
            const v2Payload = {
              spec: 'chara_card_v2',
              spec_version: '2.0',
              data: {
                name,
                description: asString(body['description'], ''),
                personality: asString(body['personality'], ''),
                scenario: asString(body['scenario'], ''),
                first_mes: firstMes,
                mes_example: asString(body['mes_example'], ''),
                creator_notes: asString(body['creator_notes'], ''),
                system_prompt: asString(body['system_prompt'], ''),
                post_history_instructions: asString(body['post_history_instructions'], ''),
                alternate_greetings: altGreetings,
                tags: asOptionalStringArray(body['tags']) ?? [],
                creator: asString(body['creator'], ''),
                character_version: '1.0',
                extensions: {},
              },
            }
            const card = await assetStore.importCardBuffer(
              Buffer.from(JSON.stringify(v2Payload), 'utf8'),
              `${name}.json`,
            )
            sendJson(res, 200, { card })
            return
          }
          if (method === 'GET' && segs.length === 3 && seg2 === 'avatar') {
            const png = await assetStore.getCardAvatar(seg1)
            if (png === null) { res.statusCode = 404; res.end(); return }
            res.statusCode = 200
            res.setHeader('content-type', 'image/png')
            res.setHeader('cache-control', 'private, max-age=300')
            res.end(png)
            return
          }
          if (method === 'POST' && segs.length === 3 && seg2 === 'avatar') {
            let raw: Buffer
            try { raw = await readBoundedBody(req) }
            catch (err: unknown) {
              /* v8 ignore start -- the bounded reader raises only its cap error */
              if (err instanceof BodyTooLargeError) { sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', error: err.message }); return }
              sendJson(res, 400, { error: 'INVALID_BODY' }); return
              /* v8 ignore stop */
            }
            if (raw.byteLength === 0) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Empty avatar image' })
              return
            }
            if (!isSupportedAvatarImage(raw)) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Avatar must be a PNG image (JPEG/WebP are converted in the browser)' })
              return
            }
            const card = await assetStore.setCardAvatar(seg1, raw)
            if (card === null) { sendJson(res, 404, { error: 'CARD_NOT_FOUND' }); return }
            sendJson(res, 200, { card })
            return
          }
          if (method === 'GET' && segs.length === 3 && seg2 === 'export') {
            const card = await assetStore.getCard(seg1)
            if (card === null) { sendJson(res, 404, { error: 'CARD_NOT_FOUND' }); return }
            const exported = {
              spec: 'chara_card_v2',
              spec_version: '2.0',
              data: {
                ...card.data,
                name: card.name,
                creator: card.creator,
                tags: [...card.tags],
                first_mes: card.greetings[0] ?? card.data.first_mes,
                alternate_greetings: card.greetings.slice(1),
              },
            }
            sendJson(res, 200, {
              filename: `${card.name.replace(/[^\p{L}\p{N}_-]+/gu, '_') || card.cardId}.card.json`,
              card: exported,
            })
            return
          }
          if (method === 'POST' && segs.length === 2 && seg1 === 'import') {
            const ct = (req.headers['content-type'] ?? '').toLowerCase()
            if (ct.includes('application/octet-stream') || ct.includes('image/png')) {
              let raw: Buffer
              try { raw = await readBoundedBody(req) }
              catch (err: unknown) {
                // The body reader raises only its own cap error; a stream fault
                // would surface as a socket error before this handler.
                /* v8 ignore start -- the bounded reader raises only its cap error */
                if (err instanceof BodyTooLargeError) { sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', error: err.message }); return }
                sendJson(res, 400, { error: 'INVALID_BODY' }); return
                /* v8 ignore stop */
              }
              const filename = url.searchParams.get('filename') ?? 'character.png'
              const card = await assetStore.importCardBuffer(raw, filename)
              sendJson(res, 200, { card })
              return
            }
            const body = await readBoundedJson(req, res)
            if (body === null) return
            let buf: Uint8Array
            const filename = asString(body['filename'], 'character.json')
            if (typeof body['base64'] === 'string' && body['base64'].trim() !== '') {
              const stripped = body['base64'].replace(/^data:[^;]+;base64,/iu, '')
              buf = Buffer.from(stripped, 'base64')
            } else if (body['card'] !== undefined && typeof body['card'] === 'object') {
              buf = Buffer.from(JSON.stringify(body['card']), 'utf8')
            } else {
              buf = Buffer.from(JSON.stringify(body), 'utf8')
            }
            const card = await assetStore.importCardBuffer(buf, filename, typeof body['cardId'] === 'string' ? body['cardId'] : undefined)
            sendJson(res, 200, { card })
            return
          }
          if (method === 'DELETE' && segs.length === 2) {
            const deleted = await assetStore.deleteCard(seg1)
            sendJson(res, deleted ? 200 : 404, { deleted })
            return
          }
          if (method === 'POST' && segs.length === 3 && segs[2] === 'restore') {
            const restored = await assetStore.restoreCardOriginal(seg1)
            if (restored === null) { sendJson(res, 404, { error: 'ORIGINAL_CARD_NOT_FOUND' }); return }
            sendJson(res, 200, { card: restored })
            return
          }
          if (method === 'PATCH' && segs.length === 2) {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const rejected = rejectedFields(body, [
              { name: 'name', read: asOptionalString },
              { name: 'creator', read: asOptionalString },
              { name: 'tags', read: asOptionalStringArray },
              { name: 'greetings', read: asOptionalStringArray },
              { name: 'description', read: asOptionalString },
              { name: 'personality', read: asOptionalString },
              { name: 'scenario', read: asOptionalString },
              { name: 'system_prompt', read: asOptionalString },
              { name: 'post_history_instructions', read: asOptionalString },
              { name: 'mes_example', read: asOptionalString },
              { name: 'creator_notes', read: asOptionalString },
            ])
            if (rejected.length > 0) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
              return
            }
            const tags = asOptionalStringArray(body['tags'])
            const greetings = asOptionalStringArray(body['greetings'])?.filter(g => g.trim() !== '')
            if (Array.isArray(body['greetings']) && (greetings === undefined || greetings.length === 0)) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: 'greetings must contain at least one non-blank opening' })
              return
            }
            const card = await assetStore.updateCard(seg1, {
              ...(typeof body['name'] === 'string' ? { name: body['name'] } : {}),
              ...(typeof body['creator'] === 'string' ? { creator: body['creator'] } : {}),
              ...(tags !== undefined ? { tags } : {}),
              ...(greetings !== undefined ? { greetings } : {}),
              ...(typeof body['description'] === 'string' ? { description: body['description'] } : {}),
              ...(typeof body['personality'] === 'string' ? { personality: body['personality'] } : {}),
              ...(typeof body['scenario'] === 'string' ? { scenario: body['scenario'] } : {}),
              ...(typeof body['system_prompt'] === 'string' ? { system_prompt: body['system_prompt'] } : {}),
              ...(typeof body['post_history_instructions'] === 'string' ? { post_history_instructions: body['post_history_instructions'] } : {}),
              ...(typeof body['mes_example'] === 'string' ? { mes_example: body['mes_example'] } : {}),
              ...(typeof body['creator_notes'] === 'string' ? { creator_notes: body['creator_notes'] } : {}),
            })
            if (card === null) { sendJson(res, 404, { error: 'CARD_NOT_FOUND' }); return }
            sendJson(res, 200, { card })
            return
          }
        }

        // ---- Presets ----
        if (segs[0] === 'presets') {
          if (method === 'GET' && segs.length === 1) {
            sendJson(res, 200, { presets: await assetStore.listPresets() })
            return
          }
          if (method === 'POST' && segs.length === 1) {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const name = asString(body['name'], 'Custom Preset').trim() || 'Custom Preset'
            const rejected = rejectedFields(body, [
              { name: 'isDefault', read: asOptionalBoolean },
              { name: 'promptOrder', read: asOptionalStringArray },
              { name: 'prompts', read: asOptionalPresetPrompts },
              { name: 'wiScanDepth', read: asOptionalNumber },
              { name: 'wiDepth', read: asOptionalNumber },
              { name: 'wiRecursive', read: asOptionalBoolean },
              { name: 'mergeSystemMessages', read: asOptionalBoolean },
              { name: 'storyOutputToolCall', read: asOptionalBoolean },
            ])
            if (rejected.length > 0) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
              return
            }
            const preset = await assetStore.upsertPreset(readPresetInput(body, name))
            sendJson(res, 200, { preset })
            return
          }
          if (method === 'DELETE' && segs.length === 2) {
            const deleted = await assetStore.deletePreset(seg1)
            sendJson(res, deleted ? 200 : 404, { deleted })
            return
          }
        }

        // ---- World Info Books ----
        if (segs[0] === 'worldbooks') {
          if (method === 'GET' && segs.length === 1) {
            sendJson(res, 200, { books: await assetStore.listWorldBooks() })
            return
          }
          if (method === 'POST' && segs.length === 1) {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const name = asString(body['name'], 'World Info Book').trim() || 'World Info Book'
            const enabled = asOptionalBoolean(body['enabled'])
            const rejected = rejectedFields(body, [
              { name: 'enabled', read: asOptionalBoolean },
              { name: 'entries', read: asOptionalWorldEntries },
            ])
            if (rejected.length > 0) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
              return
            }
            const book = await assetStore.upsertWorldBook({
              name,
              ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
              ...(typeof body['description'] === 'string' ? { description: body['description'] } : {}),
              ...(enabled !== undefined ? { enabled } : {}),
              ...(Array.isArray(body['entries'])
                ? { entries: body['entries'].map((entry, index) => normalizeWorldInfoEntry(entry, index)) }
                : {}),
            })
            sendJson(res, 200, { book })
            return
          }
          if (method === 'DELETE' && segs.length === 2) {
            const deleted = await assetStore.deleteWorldBook(seg1)
            sendJson(res, deleted ? 200 : 404, { deleted })
            return
          }
        }

        // ---- Regex Scripts ----
        if (segs[0] === 'regex') {
          if (method === 'GET' && segs.length === 1) {
            const cardId = url.searchParams.get('cardId') ?? undefined
            sendJson(res, 200, { rules: await assetStore.listRegexRules(cardId) })
            return
          }
          if (method === 'POST' && segs.length === 1) {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const scriptName = asString(body['scriptName'], 'Regex Rule')
            const findRegex = asString(body['findRegex'])
            if (!findRegex) { sendJson(res, 400, { error: 'findRegex required' }); return }
            const rejected = rejectedFields(body, [
              { name: 'trimStrings', read: asOptionalStringArray },
              { name: 'placement', read: asOptionalNumberArray },
              { name: 'disabled', read: asOptionalBoolean },
              { name: 'markdownOnly', read: asOptionalBoolean },
              { name: 'promptOnly', read: asOptionalBoolean },
              { name: 'runOnEdit', read: asOptionalBoolean },
              { name: 'minDepth', read: asOptionalNumber },
              { name: 'maxDepth', read: asOptionalNumber },
            ])
            if (rejected.length > 0) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
              return
            }
            const rule = await assetStore.upsertRegexRule(readRegexRuleInput(body, scriptName, findRegex))
            sendJson(res, 200, { rule })
            return
          }
          if (method === 'DELETE' && segs.length === 2) {
            const deleted = await assetStore.deleteRegexRule(seg1)
            sendJson(res, deleted ? 200 : 404, { deleted })
            return
          }
        }

        // ---- Themes ----
        if (segs[0] === 'themes') {
          if (method === 'GET' && segs.length === 1) {
            sendJson(res, 200, { themes: await assetStore.listThemes() })
            return
          }
          if (method === 'POST' && segs.length === 1) {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const name = asString(body['name'], 'Custom Theme')
            const active = asOptionalBoolean(body['active'])
            const themeVariables = asOptionalStringRecord(body['variables'])
            const themeMode = body['mode'] === 'light' || body['mode'] === 'dark' ? body['mode'] : undefined
            const rejected = rejectedFields(body, [
              { name: 'active', read: asOptionalBoolean },
              { name: 'variables', read: asOptionalStringRecord },
              { name: 'mode', read: v => (v === 'light' || v === 'dark' ? v : undefined) },
            ])
            if (rejected.length > 0) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
              return
            }
            const theme = await assetStore.upsertTheme({
              name,
              ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
              ...(typeof body['customCss'] === 'string' ? { customCss: body['customCss'] } : {}),
              ...(active !== undefined ? { active } : {}),
              ...(themeMode !== undefined ? { mode: themeMode } : {}),
              ...(themeVariables !== undefined ? { variables: themeVariables } : {}),
            })
            sendJson(res, 200, { theme })
            return
          }
          if (method === 'DELETE' && segs.length === 2) {
            const deleted = await assetStore.deleteTheme(seg1)
            sendJson(res, deleted ? 200 : 404, { deleted })
            return
          }
        }

        // ---- Quick Replies ----
        if (segs[0] === 'quick-replies') {
          if (method === 'GET' && segs.length === 1) {
            sendJson(res, 200, { quickReplies: await assetStore.listQuickReplies() })
            return
          }
          if (method === 'POST' && segs.length === 1) {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const label = asString(body['label'], 'Quick Reply')
            const message = asString(body['message'])
            const rejected = rejectedFields(body, [
              { name: 'executeOnClick', read: asOptionalBoolean },
              { name: 'order', read: asOptionalNumber },
            ])
            if (rejected.length > 0) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
              return
            }
            const quickReply = await assetStore.upsertQuickReply(readQuickReplyInput(body, label, message))
            sendJson(res, 200, { quickReply })
            return
          }
          if (method === 'DELETE' && segs.length === 2) {
            const deleted = await assetStore.deleteQuickReply(seg1)
            sendJson(res, deleted ? 200 : 404, { deleted })
            return
          }
        }

        // ---- Scripts ----
        if (segs[0] === 'scripts') {
          if (method === 'GET' && segs.length === 1) {
            sendJson(res, 200, { scripts: await assetStore.listScripts() })
            return
          }
          if (method === 'POST' && segs.length === 1) {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const title = asString(body['title'], 'Imported Script')
            const rawText = asString(body['rawText'])
            const script = await assetStore.importScript({
              ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
              title,
              rawText,
              ...(typeof body['boundCardId'] === 'string' ? { boundCardId: body['boundCardId'] } : {}),
            })
            sendJson(res, 200, { script })
            return
          }
          if (method === 'POST' && segs.length === 3 && seg2 === 'cursor') {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const rejected = rejectedFields(body, [
              { name: 'cursorIndex', read: asOptionalNumber },
              { name: 'boundCardId', read: asOptionalStringOrNull },
            ])
            if (rejected.length > 0) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
              return
            }
            const boundCardId = body['boundCardId']
            const script = await assetStore.updateScript(seg1, {
              ...(typeof body['cursorIndex'] === 'number' ? { cursorIndex: body['cursorIndex'] } : {}),
              ...(typeof boundCardId === 'string' ? { boundCardId }
                : boundCardId === null ? { boundCardId: null } : {}),
            })
            if (script === null) { sendJson(res, 404, { error: 'SCRIPT_NOT_FOUND' }); return }
            sendJson(res, 200, { script })
            return
          }
          if (method === 'PATCH' && segs.length === 2) {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const title = asOptionalString(body['title'])
            const rawChunks = body['chunks']
            let chunks: Array<{ readonly index: number; readonly title: string; readonly text: string }> | undefined
            if (rawChunks !== undefined) {
              if (!Array.isArray(rawChunks) || rawChunks.length === 0) {
                sendJson(res, 400, { code: 'BAD_REQUEST', error: 'chunks must be a non-empty array' })
                return
              }
              chunks = []
              for (let i = 0; i < rawChunks.length; i += 1) {
                const entry: unknown = rawChunks[i]
                if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
                  sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid chunk object' })
                  return
                }
                const rec = entry as Record<string, unknown>
                if (typeof rec['text'] !== 'string') {
                  sendJson(res, 400, { code: 'BAD_REQUEST', error: 'chunk text must be a string' })
                  return
                }
                chunks.push({
                  index: i,
                  title: typeof rec['title'] === 'string' && rec['title'].trim() !== '' ? rec['title'].trim() : `Part ${String(i + 1)}`,
                  text: rec['text'],
                })
              }
            }
            if ((title === undefined || title.trim() === '') && chunks === undefined) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: 'title or chunks required' })
              return
            }
            const script = await assetStore.updateScript(seg1, {
              ...(title !== undefined && title.trim() !== '' ? { title } : {}),
              ...(chunks !== undefined ? { chunks } : {}),
            })
            if (script === null) { sendJson(res, 404, { error: 'SCRIPT_NOT_FOUND' }); return }
            sendJson(res, 200, { script })
            return
          }
          if (method === 'DELETE' && segs.length === 2) {
            const deleted = await assetStore.deleteScript(seg1)
            sendJson(res, deleted ? 200 : 404, { deleted })
            return
          }
        }

        // ---- User Profile ----
        if (segs[0] === 'profile') {
          if (method === 'GET' && segs.length === 1) {
            sendJson(res, 200, { profile: await assetStore.getUserProfile() })
            return
          }
          if (method === 'POST' && segs.length === 1) {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const rejected = rejectedFields(body, [
              { name: 'rawAnswers', read: asOptionalProfileAnswers },
              { name: 'defaultEnabledNewGames', read: asOptionalBoolean },
              { name: 'confirm', read: asOptionalBoolean },
            ])
            if (rejected.length > 0) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
              return
            }
            const profile = await assetStore.updateUserProfile(readUserProfileInput(body))
            sendJson(res, 200, { profile })
            return
          }
        }

        // ---- Session-scoped MVU / Memories / Cast / Profile Freeze ----
        if (segs[0] === 'sessions' && segs.length >= 3) {
          const sessionId = SessionId(seg1)
          const resource = seg2

          if (resource === 'mvu') {
            const session = ctx.sessions.get(sessionId)
            if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return }
            // oxlint-disable-next-line typescript/no-deprecated -- 计算实时 MVU 投影视图
            const events = session.snapshotEvents()
            const scenario = await resolveScenarioForSession(ctx.get('workspaceRegistry')?.list(), session, assetStore)
            const assets = await resolveSessionTavernAssets(events, assetStore, scenario)
            const merged = assets.mergedWorldEntries

            if (method === 'GET') {
              // The panel needs to know which script this session reads, so it can
              // show that one rather than whichever the library happens to list
              // first. The same resolution the turn-stopping hook advances.
              const script = scenario?.scriptId !== undefined
                ? await assetStore.getScript(scenario.scriptId)
                : assets.boundEvent?.data.cardId !== undefined
                  ? await assetStore.getScriptForCard(assets.boundEvent.data.cardId)
                  : null
              sendJson(res, 200, {
                ...deriveSessionMvuProjection(events, merged),
                ...(script !== null ? { scriptId: script.id } : {}),
              })
              return
            }
            if (method === 'POST') {
              const body = await readBoundedJson(req, res)
              if (body === null) return
              // A body carrying neither a script nor a variable tree used to fall
              // through both branches, leave the tree unchanged, and answer 200 —
              // so a malformed request looked applied.
              const hasScript = body['script'] !== undefined
              const hasVariables = body['variables'] !== undefined
              if (!hasScript && !hasVariables) {
                sendJson(res, 400, { code: 'BAD_REQUEST', error: 'script or variables is required' })
                return
              }
              if (hasScript && typeof body['script'] !== 'string') {
                sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid field(s): script' })
                return
              }
              if (hasVariables && (body['variables'] === null || typeof body['variables'] !== 'object' || Array.isArray(body['variables']))) {
                sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid field(s): variables' })
                return
              }
              // Read again immediately before deriving: the handler's first read
              // happened before the body was consumed, so a turn-stopping commit
              // can land in between and a stale base would drop it.
              // oxlint-disable-next-line typescript/no-deprecated -- 提交前重读最新事件
              const fresh = session.snapshotEvents()
              const freshAssets = await resolveSessionTavernAssets(fresh, assetStore, scenario)
              const current = deriveSessionMvuProjection(fresh, freshAssets.mergedWorldEntries)
              let nextVariables: TavernVarMap = current.variables
              let summary = 'Manual variable update'
              if (hasScript) {
                const cmds = parseInlineMvuCommands(body['script'] as string)
                const applied = applyMvuCommands(current.variables, cmds)
                nextVariables = applied.nextState
              } else {
                nextVariables = toTavernVarMap(body['variables'])
                summary = asString(body['summary'], summary)
              }
              // `toTavernVarMap` always builds a new tree, so the reference the
              // derivation held never matches.
              /* v8 ignore next 3 -- a converted tree is always a new object */
              if (nextVariables === current.variables) {
                // Nothing to commit; appending an identical tree would grow the log.
                sendJson(res, 200, { variables: nextVariables, summary })
                return
              }
              const floor = findLatestAssistantFloor(fresh)
              const anchorSeq = floor?.targetSeq ?? fresh.at(-1)?.seq ?? SessionSeq(0)
              const anchorSwipe = floor?.swipeIndex
              session.append('tavern/state-committed', {
                targetSeq: anchorSeq,
                ...(anchorSwipe !== undefined ? { swipeIndex: anchorSwipe } : {}),
                variables: nextVariables,
                summary,
              })
              sendJson(res, 200, { variables: nextVariables, summary })
              return
            }
          }

          if (resource === 'memories') {
            if (method === 'GET') {
              sendJson(res, 200, { memories: await assetStore.listMemories(sessionId) })
              return
            }
            if (method === 'POST') {
              const body = await readBoundedJson(req, res)
              if (body === null) return
              const rejected = rejectedFields(body, [
                { name: 'id', read: asOptionalString },
                { name: 'kind', read: asOptionalMemoryKind },
                { name: 'pinned', read: asOptionalBoolean },
              ])
              if (rejected.length > 0) {
                sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
                return
              }
              const entry = await assetStore.upsertMemory(sessionId, {
                ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
                kind: body['kind'] === 'pinned' || body['kind'] === 'summary' ? body['kind'] : 'note',
                title: asString(body['title'], 'Story Note'),
                content: asString(body['content']),
                pinned: Boolean(body['pinned']),
              })
              sendJson(res, 200, { memory: entry })
              return
            }
            if (method === 'DELETE' && segs.length === 4) {
              const deleted = await assetStore.deleteMemory(sessionId, seg3)
              sendJson(res, deleted ? 200 : 404, { deleted })
              return
            }
          }

          if (resource === 'cast') {
            if (method === 'GET') {
              sendJson(res, 200, { cast: await assetStore.listCast(sessionId) })
              return
            }
            if (method === 'POST') {
              const body = await readBoundedJson(req, res)
              if (body === null) return
              const rejected = rejectedFields(body, [
                { name: 'id', read: asOptionalString },
                { name: 'aliases', read: asOptionalStringArray },
              ])
              if (rejected.length > 0) {
                sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
                return
              }
              const member = await assetStore.upsertCastMember(sessionId, {
                ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
                name: asString(body['name'], 'NPC'),
                aliases: Array.isArray(body['aliases']) ? body['aliases'].map(String) : [],
                roleSummary: asString(body['roleSummary']),
                motivation: asString(body['motivation']),
                personality: asString(body['personality']),
                appearance: asString(body['appearance']),
                outfit: asString(body['outfit']),
                speechStyle: asString(body['speechStyle']),
                relationships: asString(body['relationships']),
              })
              sendJson(res, 200, { member })
              return
            }
            if (method === 'DELETE' && segs.length === 4) {
              const deleted = await assetStore.deleteCastMember(sessionId, seg3)
              sendJson(res, deleted ? 200 : 404, { deleted })
              return
            }
          }

          if (resource === 'guide') {
            const session = ctx.sessions.get(sessionId)
            if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return }
            // oxlint-disable-next-line typescript/no-deprecated -- 读取本局持续 Guide 列表
            const events = session.snapshotEvents()
            if (method === 'GET') {
              sendJson(res, 200, { guides: resolveSessionGuides(events, false) })
              return
            }
            if (method === 'PUT' || method === 'POST') {
              const body = await readBoundedJson(req, res)
              if (body === null) return
              // A `guides` field that is not an array used to become an empty list,
              // which cleared every guide the session had and answered 200.
              const rawGuides = body['guides']
              if (rawGuides !== undefined && !Array.isArray(rawGuides)) {
                sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid field(s): guides' })
                return
              }
              const rawList = Array.isArray(rawGuides) ? rawGuides : []
              if (!rawList.every((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item))) {
                sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid field(s): guides' })
                return
              }
              const guides = rawList
                .map((item, idx) => ({
                  id: asString(item['id'], `guide-${Date.now()}-${idx}`),
                  text: asString(item['text']).trim(),
                  enabled: item['enabled'] !== false,
                  createdAt: typeof item['createdAt'] === 'number' ? item['createdAt'] : Date.now(),
                }))
                .filter(item => item.text !== '')
              session.append('tavern/guide-updated', { guides, updatedAt: Date.now() })
              sendJson(res, 200, { guides })
              return
            }
          }

          if (resource === 'player-name') {
            const session = ctx.sessions.get(sessionId)
            if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return }
            // oxlint-disable-next-line typescript/no-deprecated -- 读取本局玩家称呼
            const events = session.snapshotEvents()
            if (method === 'GET') {
              sendJson(res, 200, { userName: resolveSessionUserName(events) })
              return
            }
            if (method === 'PUT' || method === 'PATCH' || method === 'POST') {
              const body = await readBoundedJson(req, res)
              if (body === null) return
              const userName = asString(body['userName']).trim()
              if (!userName) { sendJson(res, 400, { code: 'BAD_REQUEST', error: 'userName is required' }); return }
              session.append('tavern/player-updated', { userName, updatedAt: Date.now() })
              sendJson(res, 200, { userName })
              return
            }
          }

          if (resource === 'prompt-preview' && method === 'GET') {
            const session = ctx.sessions.get(sessionId)
            if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return }
            const scenario = await resolveScenarioForSession(ctx.get('workspaceRegistry')?.list(), session, assetStore)
            const activeAgentModel = ctx.get('agents')?.get(session.id)?.model.current()
              ?? ctx.get('agentDefaultModel')?.currentSelection()
            const draftUserMessage = url.searchParams.get('draft') ?? undefined
            const previewLimitParam = url.searchParams.get('previewLimit')
            const parsedPreviewLimit = previewLimitParam === null ? undefined : Number(previewLimitParam)
            const previewLimit = parsedPreviewLimit !== undefined
              && Number.isFinite(parsedPreviewLimit)
              && parsedPreviewLimit >= 0
              && parsedPreviewLimit <= 2_000_000
              ? parsedPreviewLimit
              : undefined
            const preview = await inspectTavernPromptAssembly({
              session,
              assetStore,
              config,
              scenario,
              ...(draftUserMessage !== undefined && draftUserMessage.trim() !== '' ? { draftUserMessage } : {}),
              ...(previewLimit !== undefined ? { previewLimit } : {}),
              ...(activeAgentModel !== undefined ? {
                activeModel: {
                  provider: activeAgentModel.provider,
                  model: activeAgentModel.model,
                  ...(activeAgentModel.reasoningEffort !== undefined
                    ? { reasoningEffort: activeAgentModel.reasoningEffort }
                    : {}),
                },
              } : {}),
            })
            sendJson(res, 200, { preview })
            return
          }

          if (resource === 'background' && method === 'GET') {
            const session = ctx.sessions.get(sessionId)
            if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return }
            // oxlint-disable-next-line typescript/no-deprecated -- 聚合本局候选项、人物姿势与后台状态
            const events = session.snapshotEvents()
            const cand = resolveSessionCandidates(events)
            sendJson(res, 200, {
              candidates: cand.candidates,
              candidatesTargetSeq: cand.targetSeq,
              candidatesGuidance: cand.guidance,
              posture: resolveSessionPosture(events),
              statuses: resolveLatestBackgroundStatus(events),
              settings: resolveSessionSettings(events),
            })
            return
          }

          if (resource === 'candidates' && method === 'POST') {
            const session = ctx.sessions.get(sessionId)
            if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return }
            // The plugin always constructs a runner and passes it in.
            /* v8 ignore next -- the plugin entry always supplies a runner */
            if (backgroundRunner === undefined) { sendJson(res, 503, { error: 'BACKGROUND_UNAVAILABLE' }); return }
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const guidance = typeof body['guidance'] === 'string' ? body['guidance'] : undefined
            const candidates = await backgroundRunner.generateCandidates(session, { guidance })
            sendJson(res, 200, { candidates })
            return
          }

          if (resource === 'settlement' && segs[3] === 'retry' && method === 'POST') {
            const session = ctx.sessions.get(sessionId)
            if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return }
            // The plugin always constructs a runner and passes it in.
            /* v8 ignore next -- the plugin entry always supplies a runner */
            if (backgroundRunner === undefined) { sendJson(res, 503, { error: 'BACKGROUND_UNAVAILABLE' }); return }
            await backgroundRunner.runSettlement(session)
            sendJson(res, 200, { ok: true })
            return
          }

          if (resource === 'settings' && (method === 'PATCH' || method === 'PUT' || method === 'POST')) {
            const session = ctx.sessions.get(sessionId)
            if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return }
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const readMvuInjectMode = (v: unknown): 'summary' | 'display-only' | undefined =>
              v === 'summary' || v === 'display-only' ? v : undefined
            const readPromptMode = (v: unknown): 'full' | 'high-freedom' | 'minimal' | undefined =>
              v === 'full' || v === 'high-freedom' || v === 'minimal' ? v : undefined
            const readBackgroundModel = (v: unknown): { readonly provider: string; readonly model: string } | null | undefined => {
              if (v === null) return null
              if (v !== undefined && typeof v === 'object' && !Array.isArray(v)) {
                const rec = v as Record<string, unknown>
                if (typeof rec['provider'] === 'string' && typeof rec['model'] === 'string') {
                  return { provider: rec['provider'], model: rec['model'] }
                }
              }
              return undefined
            }
            const rejected = rejectedFields(body, [
              { name: 'autoCandidates', read: asOptionalBoolean },
              { name: 'mvuInjectMode', read: readMvuInjectMode },
              { name: 'promptMode', read: readPromptMode },
              { name: 'injectWorldInfo', read: asOptionalBoolean },
              { name: 'injectPreset', read: asOptionalBoolean },
              { name: 'injectPosture', read: asOptionalBoolean },
              { name: 'injectGuides', read: asOptionalBoolean },
              { name: 'backgroundModel', read: readBackgroundModel },
            ])
            if (rejected.length > 0) {
              sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
              return
            }
            const autoCandidates = asOptionalBoolean(body['autoCandidates'])
            const mvuInjectMode = readMvuInjectMode(body['mvuInjectMode'])
            const promptMode = readPromptMode(body['promptMode'])
            const injectWorldInfo = asOptionalBoolean(body['injectWorldInfo'])
            const injectPreset = asOptionalBoolean(body['injectPreset'])
            const injectPosture = asOptionalBoolean(body['injectPosture'])
            const injectGuides = asOptionalBoolean(body['injectGuides'])
            const backgroundModel = readBackgroundModel(body['backgroundModel'])
            session.append('tavern/settings-updated', {
              ...(autoCandidates !== undefined ? { autoCandidates } : {}),
              ...(mvuInjectMode !== undefined ? { mvuInjectMode } : {}),
              ...(promptMode !== undefined ? { promptMode } : {}),
              ...(injectWorldInfo !== undefined ? { injectWorldInfo } : {}),
              ...(injectPreset !== undefined ? { injectPreset } : {}),
              ...(injectPosture !== undefined ? { injectPosture } : {}),
              ...(injectGuides !== undefined ? { injectGuides } : {}),
              ...(backgroundModel !== undefined ? { backgroundModel } : {}),
              updatedAt: Date.now(),
            })
            // oxlint-disable-next-line typescript/no-deprecated -- 返回更新后的完整设置快照
            sendJson(res, 200, { settings: resolveSessionSettings(session.snapshotEvents()) })
            return
          }

          if (resource === 'export-story' && method === 'GET') {
            const session = ctx.sessions.get(sessionId)
            if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return }
            // oxlint-disable-next-line typescript/no-deprecated -- 导出纯净故事 Markdown
            const events = session.snapshotEvents()
            const eventBySeq = indexEventsBySeq(events)
            const scenario = await resolveScenarioForSession(ctx.get('workspaceRegistry')?.list(), session, assetStore)
            const assets = await resolveSessionTavernAssets(events, assetStore, scenario)
            const charName = assets.card?.name ?? scenario?.title ?? 'Character'
            const userName = resolveSessionUserName(events)
            const folded = foldSurface(events, [...tavernMessageProjections])
            const paragraphs: string[] = [`# ${scenario?.title ?? charName}\n`]
            for (const seq of folded.nodes) {
              const msg = resolveFoldedFloorMessage(events, folded, seq, eventBySeq)
              if (msg === undefined || (msg.role !== 'user' && msg.role !== 'assistant')) continue
              if (msg.role === 'user' && msg.source.kind !== 'user') continue
              const raw = msg.content.map(c => c.type === 'text' ? c.text : '').join('')
              const withoutReminder = raw
                .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
                // Line-bounded on purpose: `[\s\S]*$` under the multiline flag let
                // `$` match any line end, so the greedy run swallowed the whole
                // message and a user turn carrying this preamble exported empty.
                .replace(/^Time sampled while preparing turn.*$/gim, '')
              const clean = (msg.role === 'assistant' ? stripMvuProtocolBlocks(withoutReminder) : withoutReminder).trim()
              if (!clean) continue
              paragraphs.push(`**${msg.role === 'user' ? userName : charName}:**\n\n${clean}`)
            }
            const markdown = paragraphs.join('\n\n---\n\n') + '\n'
            const safeTitle = (scenario?.title ?? charName).replace(/[\\/:*?"<>|]+/g, '_')
            sendJson(res, 200, { filename: `${safeTitle}.md`, markdown })
            return
          }

          if (resource === 'history-search' && method === 'GET') {
            const session = ctx.sessions.get(sessionId)
            if (session === undefined) { sendJson(res, 404, { error: 'SESSION_NOT_FOUND' }); return }
            const q = (url.searchParams.get('q') ?? '').trim().toLowerCase()
            const rawLimit = Number(url.searchParams.get('limit') ?? '20')
            const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 20
            // oxlint-disable-next-line typescript/no-deprecated -- 按需检索本局可见楼层正文
            const events = session.snapshotEvents()
            const eventBySeq = indexEventsBySeq(events)
            const folded = foldSurface(events, [...tavernMessageProjections])
            const matches: Array<{ floor: number; seq: number; role: string; snippet: string }> = []
            let floorNo = 0
            for (const seq of folded.nodes) {
              const msg = resolveFoldedFloorMessage(events, folded, seq, eventBySeq)
              if (msg === undefined || (msg.role !== 'user' && msg.role !== 'assistant')) continue
              if (msg.role === 'user' && msg.source.kind !== 'user') continue
              floorNo += 1
              const raw = msg.content.map(c => c.type === 'text' ? c.text : '').join('')
              const clean = (msg.role === 'assistant' ? stripMvuProtocolBlocks(raw) : raw).trim()
              if (!clean) continue
              if (q !== '') {
                const idx = clean.toLowerCase().indexOf(q)
                if (idx < 0) continue
                const start = Math.max(0, idx - 60)
                const end = Math.min(clean.length, idx + q.length + 140)
                matches.push({
                  floor: floorNo,
                  seq,
                  role: msg.role,
                  snippet: (start > 0 ? '…' : '') + clean.slice(start, end) + (end < clean.length ? '…' : ''),
                })
              } else {
                matches.push({
                  floor: floorNo,
                  seq,
                  role: msg.role,
                  snippet: clean.length > 180 ? `${clean.slice(0, 180)}…` : clean,
                })
              }
            }
            sendJson(res, 200, {
              totalFloors: floorNo,
              matches: matches.reverse().slice(0, limit),
            })
            return
          }

          if (resource === 'profile' && segs[3] === 'freeze' && method === 'POST') {
            const body = await readBoundedJson(req, res)
            if (body === null) return
            const forceEnable = typeof body['enabled'] === 'boolean' ? body['enabled'] : undefined
            const snapshot = await assetStore.freezeUserProfileForSession(sessionId, forceEnable)
            sendJson(res, 200, { snapshot })
            return
          }
        }

        // ---- STscript Slash Command Execution ----
        if (method === 'POST' && segs.length === 1 && segs[0] === 'slash') {
          const body = await readBoundedJson(req, res)
          if (body === null) return
          const line = asString(body['command'])
          const sessionId = typeof body['sessionId'] === 'string' && body['sessionId'] ? SessionId(body['sessionId']) : undefined
          const session = sessionId ? ctx.sessions.get(sessionId) : undefined
          let currentVars: TavernVarMap = {}
          let slashAnchorSeq = SessionSeq(0)
          let slashAnchorSwipe: number | undefined
          if (session !== undefined) {
            // oxlint-disable-next-line typescript/no-deprecated -- 读取当前 MVU 快照供命令执行
            const events = session.snapshotEvents()
            const scenario = await resolveScenarioForSession(ctx.get('workspaceRegistry')?.list(), session, assetStore)
            const assets = await resolveSessionTavernAssets(events, assetStore, scenario)
            currentVars = deriveSessionMvuProjection(events, assets.mergedWorldEntries).variables
            const slashFloor = findLatestAssistantFloor(events)
            slashAnchorSeq = slashFloor?.targetSeq ?? events.at(-1)?.seq ?? SessionSeq(0)
            slashAnchorSwipe = slashFloor?.swipeIndex
          }
          const result = executeSlashCommand(line, currentVars)
          if (session !== undefined && result.varOps.length > 0) {
            const applied = applyMvuCommands(currentVars, result.varOps)
            if (applied.changes.length > 0) {
              session.append('tavern/state-committed', {
                targetSeq: slashAnchorSeq,
                ...(slashAnchorSwipe !== undefined ? { swipeIndex: slashAnchorSwipe } : {}),
                variables: applied.nextState,
                summary: `STscript: ${line.slice(0, 80)}`,
              })
            }
          }
          sendJson(res, 200, { result })
          return
        }

        // ---- SSRF-Safe Host AI Background Assist ----
        if (method === 'POST' && segs.length === 2 && segs[0] === 'ai' && segs[1] === 'assist') {
          const body = await readBoundedJson(req, res)
          if (body === null) return
          if ('llmConfig' in body || 'baseUrl' in body || 'apiKey' in body || 'endpoint' in body) {
            sendJson(res, 400, {
              code: 'SSRF_DISALLOWED',
              error: 'Arbitrary external llmConfig / baseUrl / endpoint overrides are forbidden; host ctx.llm is enforced.',
            })
            return
          }
          const task = asString(body['task'], 'summarize')
          const input = asString(body['input'])
          if (!input.trim()) {
            sendJson(res, 400, { code: 'BAD_REQUEST', error: 'input is required' })
            return
          }
          const systemPrompt = task === 'cast'
            ? 'Extract an NPC profile JSON (name, roleSummary, personality, speechStyle, appearance) concisely.'
            : 'Summarize the key plot beats, relationship shifts, and active facts concisely.'
          const text = await runHostLlmPrompt(ctx, config, systemPrompt, input)
          sendJson(res, 200, { text })
          return
        }

        sendJson(res, 404, { code: 'NOT_FOUND', error: `Unknown tavern route: ${method} ${url.pathname}` })
      } catch (error: unknown) {
        // A handler fault reaches here as an `Error`; a non-Error throw would
        // have to come from a rejected value outside the route body.
        /* v8 ignore next -- a route fault is always an Error */
        const message = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`tavern-http error: ${message}`)
        sendJson(res, message.startsWith('NO_DEFAULT_MODEL') ? 400 : 500, { code: 'TAVERN_ERROR', error: message })
      }
    },
  })
}
