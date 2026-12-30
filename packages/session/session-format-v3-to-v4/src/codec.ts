/** V4 framing with native tool-role admission and released physical rows. */

import { SessionFormatError, isSessionFormatJsonObject } from '@deepseek-ai/dsh-session-format'
import type { SessionFormatCodec, SessionFormatCurrentEncoder, SessionFormatEvent } from '@deepseek-ai/dsh-session-format'
import { releasedV2SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v2-to-v3'
import { assertV4SourceRowAdmission } from './message-sources.ts'
import { assertV4RetiredSyntax } from './retired-syntax.ts'
import { assertV4SystemMessageFields } from './system-message.ts'
import { assertV4DeveloperData } from './developer.ts'
import { assertV4ForkResult } from './fork-result.ts'
import { assertV4ToolResultMessage } from './tool-role.ts'
import { assertReleasedV4Header, validateTruncationGeneration } from './validation.ts'

/** 只剥离 V4 新增的代次，其他字段保留给冻结的 V2 编解码器逐一检查。 */
function physicalV2(value: unknown) {
  if (!isSessionFormatJsonObject(value) || value['version'] !== 4) throw new SessionFormatError('expected format v4 physical header')
  const { truncationGeneration, ...common } = value
  const v4 = Object.hasOwn(value, 'truncationGeneration')
    ? { version: 4, truncationGeneration: validateTruncationGeneration(truncationGeneration) }
    : { version: 4 }
  return { v2: { ...common, version: 2 }, v4 }
}

/**
 * V4 physical encoder and decoder retain the released row framing while
 * validating the native tool-role message directly.
 */
export const releasedV4SessionFormatCodec = Object.freeze({
  version: 4,
  decodeHeader(value: unknown) {
    const { v2, v4 } = physicalV2(value)
    return { ...releasedV2SessionFormatCodec.decodeHeader(v2), ...v4 }
  },
  createDecoder(value, recovery) {
    const { v2, v4 } = physicalV2(value)
    const decoder = releasedV2SessionFormatCodec.createDecoder(v2, recovery)
    return {
      ...decoder,
      header: { ...decoder.header, ...v4 },
      decodeRow(row, context) {
        assertV4RowAdmission(row)
        decoder.decodeRow(row, {
          emitRun: context.emitRun.bind(context),
          emitEvent: context.emitEvent.bind(context),
        })
      },
    }
  },
  encodeHeader(header, inheritedEventCount) {
    const logical = { ...header }
    assertReleasedV4Header(logical)
    const { truncationGeneration, ...common } = logical
    const encoded = releasedV2SessionFormatCodec.encodeHeader({ ...common, version: 2 }, inheritedEventCount)
    return { ...encoded, version: 4, ...(truncationGeneration === undefined ? {} : { truncationGeneration }) }
  },
  encodeEvent(event: SessionFormatEvent) {
    if (event.type === 'developer/message' && event['ignorable'] === true) {
      assertV4DeveloperData(event)
      assertV4RetiredSyntax(event)
    }
    assertV4RowAdmission(event)
    return releasedV2SessionFormatCodec.encodeEvent(event)
  },
} satisfies SessionFormatCodec & SessionFormatCurrentEncoder)

/**
 * Apply native V4 admission before a scanner discards a recoverable suffix.
 * Ignorable developer payloads require reader vocabulary; physical decoding defers them.
 * @param row - parsed physical row before framing and source-event range decoding.
 * @param knownEventTypes - installed event types, supplied by native readers before tail recovery.
 */
export function assertV4RowAdmission(row: unknown, knownEventTypes?: ReadonlySet<string>): void {
  if (isSessionFormatJsonObject(row)) {
    if (row['type'] === 'developer/message' && row['ignorable'] === true
      && knownEventTypes?.has('developer/message') !== true) return
    assertV4DeveloperData(row as SessionFormatEvent)
  }
  assertV4SourceRowAdmission(row)
  assertV4RetiredSyntax(row)
  assertV4SystemMessageFields(row)
  if (!isSessionFormatJsonObject(row) || row['type'] !== 'tool/result') return
  const event = row as SessionFormatEvent
  assertV4ToolResultMessage(event)
  assertV4ForkResult(event)
}
