/**
 * Shared HTTP route context, security helpers, body readers, and wire-boundary
 * primitive validators for Pure Tavern `/api/tavern/*` sub-routers.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/routes/shared
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-client-connection'
import { createSystemMessage, createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library'
import type { TavernBackgroundRunner } from '../background-runner.ts'
import type { ResolvedConfig } from '../config.ts'

/** Maximum request body accepted on `/api/tavern/*` endpoints (15 MiB). */
export const MAX_TAVERN_BODY_BYTES = 15 * 1024 * 1024

/** Shared per-request context passed to every `/api/tavern/*` sub-router. */
export interface TavernRouteContext {
  readonly ctx: Context
  readonly assetStore: TavernAssetStore
  readonly config: ResolvedConfig
  readonly backgroundRunner?: TavernBackgroundRunner | undefined
  readonly req: IncomingMessage
  readonly res: ServerResponse
  readonly method: string
  readonly url: URL
  readonly segs: readonly string[]
}

/** Sub-router contract: returns `true` when the request was handled, `false` to fall through. */
export type TavernSubRouteHandler = (route: TavernRouteContext) => Promise<boolean>

/** Thrown when an inbound HTTP body exceeds `MAX_TAVERN_BODY_BYTES`. */
export class BodyTooLargeError extends Error {
  constructor() {
    super(`Payload exceeds ${MAX_TAVERN_BODY_BYTES} bytes limit`)
    this.name = 'BodyTooLargeError'
  }
}

/** Thrown when a request path carries a malformed percent escape. */
export class BadPathError extends Error {
  constructor() {
    super('Malformed percent-encoding in request path')
    this.name = 'BadPathError'
  }
}

/** Write a JSON response with UTF-8 content-type header. */
export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

/** Read an inbound HTTP body while enforcing `MAX_TAVERN_BODY_BYTES`. */
export async function readBoundedBody(req: IncomingMessage): Promise<Buffer> {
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

/** Read and parse a bounded JSON object body, sending 400/413 and returning `null` on failure. */
export async function readBoundedJson(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | null> {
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
export function requireOwner(ctx: Context, req: IncomingMessage, res: ServerResponse): boolean {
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

/** Split and URI-decode the path segments beneath `/api/tavern`. */
export function pathSegments(pathname: string): string[] {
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

/**
 * Name the fields a body carried that the readers could not accept.
 *
 * A typed reader answers `undefined` for an absent field and for an invalid one
 * alike, so a caller that omits the field on `undefined` answers 200 while the
 * stored value stays as it was — the request looks applied and is not. This
 * reports the difference so the route can reject instead.
 */
export function rejectedFields(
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

export function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

/** Read an optional finite number field, rejecting anything else. */
export function asOptionalNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/** Read an optional boolean field, rejecting anything else. */
export function asOptionalBoolean(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined
}

/** Read an optional string field, rejecting anything else. */
export function asOptionalString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

/** Read an optional memory kind, rejecting anything else. */
export function asOptionalMemoryKind(v: unknown): 'note' | 'pinned' | 'summary' | undefined {
  return v === 'note' || v === 'pinned' || v === 'summary' ? v : undefined
}

/** Read an optional array of strings, rejecting anything else. */
export function asOptionalStringArray(v: unknown): readonly string[] | undefined {
  return Array.isArray(v) && v.every((item): item is string => typeof item === 'string') ? v : undefined
}

/** Read an optional array of finite numbers, rejecting anything else. */
export function asOptionalNumberArray(v: unknown): readonly number[] | undefined {
  return Array.isArray(v) && v.every((item): item is number => typeof item === 'number' && Number.isFinite(item)) ? v : undefined
}

/** Read a field that is a string or an explicit null, rejecting anything else. */
export function asOptionalStringOrNull(v: unknown): string | null | undefined {
  return typeof v === 'string' || v === null ? v : undefined
}

/** Read an optional record of string values, rejecting anything else. */
export function asOptionalStringRecord(v: unknown): Record<string, string> | undefined {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined
  const entries = Object.entries(v as Record<string, unknown>)
  return entries.every(([, item]) => typeof item === 'string') ? (v as Record<string, string>) : undefined
}

/** Run an SSRF-safe host LLM prompt exclusively through `ctx.llm.stream` using DSH defaults. */
export async function runHostLlmPrompt(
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
