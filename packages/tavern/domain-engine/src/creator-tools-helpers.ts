/**
 * Shared attachment-reading, normalization, and formatting helpers for Pure Tavern
 * scenario-creator AI tools.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/creator-tools-helpers
 */

import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import type { Session } from '@deepseek-ai/dsh-session'
import type { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library'
import type {
  TavernWorldInfoPosition,
  TavernWorldInfoSelectiveLogic,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

/** Maximum character slice returned per reference material read. */
export const MAX_MATERIAL_READ_CHARS = 32_000
/** Default character slice returned when caller omits `maxChars`. */
export const DEFAULT_MATERIAL_READ_CHARS = 12_000

/** Deduplicated user-uploaded file or image attachment discovered in session history. */
export interface CollectedAttachment {
  readonly kind: 'file' | 'image'
  readonly id: string
  readonly name: string
  readonly mediaType: string
  readonly byteLength: number
  readonly ref: FileAttachmentRef | ImageAttachmentRef
}

/** Collect all unique file and image attachments from user messages in a session. */
export function collectSessionAttachments(session: Session | undefined): CollectedAttachment[] {
  if (session === undefined) return []
  // oxlint-disable-next-line typescript/no-deprecated -- 从当前会话历史中提取用户上传的参考文件与角色卡附件
  const events = session.snapshotEvents()
  const byId = new Map<string, CollectedAttachment>()
  for (const ev of events) {
    if (ev.type !== 'user/message') continue
    // A `user/message` event's data is the message itself; only assistant, system,
    // developer, and tool events nest theirs under `data.message`.
    const content = ev.data.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part === null || typeof part !== 'object') continue
      const rec = part as { readonly type?: unknown; readonly attachment?: unknown }
      if (rec.attachment === null || typeof rec.attachment !== 'object') continue
      if (rec.type === 'file') {
        const ref = rec.attachment as FileAttachmentRef
        if (typeof ref.attachmentId === 'string' && !byId.has(ref.attachmentId)) {
          byId.set(ref.attachmentId, {
            kind: 'file',
            id: ref.attachmentId,
            name: ref.name || `${ref.attachmentId}.txt`,
            mediaType: 'application/octet-stream',
            byteLength: ref.bytes,
            ref,
          })
        }
      } else if (rec.type === 'image') {
        const ref = rec.attachment as ImageAttachmentRef
        if (typeof ref.attachmentId === 'string' && !byId.has(ref.attachmentId)) {
          byId.set(ref.attachmentId, {
            kind: 'image',
            id: ref.attachmentId,
            name: ref.name ?? `${ref.attachmentId}.png`,
            mediaType: ref.mediaType,
            byteLength: ref.bytes,
            ref,
          })
        }
      }
    }
  }
  return [...byId.values()]
}

/** Read raw binary contents of a collected session attachment through `ctx.attachments`. */
export async function readAttachmentBuffer(
  ctx: Context,
  item: CollectedAttachment,
  signal: AbortSignal,
): Promise<Buffer> {
  const attachments = ctx.get('attachments')
  if (attachments === undefined) {
    throw new Error('附件存储服务（attachments）当前不可用')
  }
  if (item.kind === 'file') {
    const chunks: Buffer[] = []
    for await (const chunk of attachments.readFileStream(item.ref as FileAttachmentRef, signal)) {
      chunks.push(Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
  }
  const stored = await attachments.readImage(item.ref as ImageAttachmentRef, signal)
  return Buffer.from(stored.data)
}

/** Normalize a World Info injection position value from a creator tool argument. */
export function normalizePosition(pos: string | number | undefined): TavernWorldInfoPosition {
  // The only caller reads a tool argument the schema declares as a string.
  /* v8 ignore next -- the tool schema rejects a numeric position */
  if (typeof pos === 'number' && Number.isFinite(pos)) return pos
  if (pos === 'before_char' || pos === 'after_char' || pos === 'before_an' || pos === 'after_an' || pos === 'at_depth') {
    return pos
  }
  if (typeof pos === 'string' && pos.trim() !== '' && Number.isFinite(Number(pos))) {
    return Number(pos)
  }
  return 'after_char'
}

/** Normalize a World Info selective logic flag into `{0, 1, 2, 3}`. */
export function normalizeSelectiveLogic(logic: number | undefined): TavernWorldInfoSelectiveLogic {
  if (logic === 0 || logic === 1 || logic === 2 || logic === 3) return logic
  return 0
}

/** Resolve the host directory where newly published Tavern scenarios reside. */
export function resolveScenariosRoot(ctx: Context, assetStore: TavernAssetStore): string {
  return ctx.get('workspaceController')?.scenariosDirectory
    ?? join(dirname(assetStore.rootDir), 'scenarios')
}

/** Format a creator tool result payload as pretty JSON. */
export function stringifyResult(data: unknown): string {
  return JSON.stringify(data, null, 2)
}

/** Read the calling agent's session id from a tool execution context. */
export function resolveSessionId(exec: ToolRunContext): string | undefined {
  return exec.agent?.session.id
}
