/**
 * Asset-specific `/api/tavern/*` sub-routes: character cards, presets, World Info
 * books, regex rules, themes, quick replies, scripts, and the user profile.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/routes/assets
 */

import type { TavernAssetStore } from '@deepseek-ai/dsh-tavern-asset-library'
import { normalizeWorldInfoEntry } from '@deepseek-ai/dsh-tavern-asset-library/card-parser'
import type {
  TavernProfileAnswer,
  TavernQuickReply,
  TavernRegexRule,
  TavernWritingSceneType,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import { mergeWithBuiltinWritingSkills } from '../writing-skills.ts'
import { asOptionalWorldEntries, handleAssetCardRoutes } from './asset-cards.ts'
import { asOptionalPresetPrompts, readPresetInput } from './preset-input.ts'
import {
  exportLibraryBackup,
  importLibraryBackup,
} from '../scenario-bundle.ts'
import {
  createBuiltinThemePresets,
  sanitizeTavernCustomCss,
  sanitizeThemeVariables,
} from '../theme-presets.ts'
import {
  asOptionalBoolean,
  asOptionalNumber,
  asOptionalNumberArray,
  asOptionalString,
  asOptionalStringArray,
  asOptionalStringOrNull,
  asOptionalStringRecord,
  asString,
  MAX_TAVERN_BACKUP_BODY_BYTES,
  readBoundedJson,
  rejectedFields,
  sendJson,
  type TavernRouteContext,
} from './shared.ts'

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

/**
 * Handle authenticated asset and user-profile endpoints beneath `/api/tavern`.
 * @param route - Shared per-request context.
 * @returns `true` when the path matched an asset route, `false` otherwise.
 */
export async function handleAssetRoutes(route: TavernRouteContext): Promise<boolean> {
  if (await handleAssetCardRoutes(route)) return true

  const { assetStore, req, res, method, url, segs } = route
  const seg1 = segs[1] ?? ''
  const seg2 = segs[2] ?? ''

  // ---- Presets ----
  if (segs[0] === 'presets') {
    if (method === 'GET' && segs.length === 1) {
      sendJson(res, 200, { presets: await assetStore.listPresets() })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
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
        return true
      }
      const preset = await assetStore.upsertPreset(readPresetInput(body, name))
      sendJson(res, 200, { preset })
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deletePreset(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- World Info Books ----
  if (segs[0] === 'worldbooks') {
    if (method === 'GET' && segs.length === 1) {
      sendJson(res, 200, { books: await assetStore.listWorldBooks() })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const name = asString(body['name'], 'World Info Book').trim() || 'World Info Book'
      const enabled = asOptionalBoolean(body['enabled'])
      const rejected = rejectedFields(body, [
        { name: 'enabled', read: asOptionalBoolean },
        { name: 'entries', read: asOptionalWorldEntries },
      ])
      if (rejected.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
        return true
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
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deleteWorldBook(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- Regex Scripts ----
  if (segs[0] === 'regex') {
    if (method === 'GET' && segs.length === 1) {
      const cardId = url.searchParams.get('cardId') ?? undefined
      sendJson(res, 200, { rules: await assetStore.listRegexRules(cardId) })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const scriptName = asString(body['scriptName'], 'Regex Rule')
      const findRegex = asString(body['findRegex'])
      if (!findRegex) { sendJson(res, 400, { error: 'findRegex required' }); return true }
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
        return true
      }
      const rule = await assetStore.upsertRegexRule(readRegexRuleInput(body, scriptName, findRegex))
      sendJson(res, 200, { rule })
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deleteRegexRule(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- Themes ----
  if (segs[0] === 'themes') {
    if (method === 'GET' && segs.length === 1) {
      sendJson(res, 200, { themes: await assetStore.listThemes() })
      return true
    }
    if (method === 'GET' && segs.length === 2 && seg1 === 'presets') {
      sendJson(res, 200, { presets: createBuiltinThemePresets() })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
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
        return true
      }
      const cssResult = typeof body['customCss'] === 'string'
        ? sanitizeTavernCustomCss(body['customCss'])
        : undefined
      let safeVariables: Record<string, string> | undefined
      if (themeVariables !== undefined) {
        const sanitizedCssVars = sanitizeThemeVariables(themeVariables)
        safeVariables = { ...sanitizedCssVars }
        for (const [k, v] of Object.entries(themeVariables)) {
          if (!k.startsWith('--') && !/[;{}<>]|url\s*\(|expression\s*\(|javascript:/iu.test(v)) {
            safeVariables[k] = v.trim().slice(0, 200)
          }
        }
      }
      const theme = await assetStore.upsertTheme({
        name,
        ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
        ...(cssResult !== undefined ? { customCss: cssResult.css } : {}),
        ...(active !== undefined ? { active } : {}),
        ...(themeMode !== undefined ? { mode: themeMode } : {}),
        ...(safeVariables !== undefined ? { variables: safeVariables } : {}),
      })
      sendJson(res, 200, {
        theme,
        ...(cssResult !== undefined && cssResult.blockedPatterns.length > 0
          ? { blockedCssPatterns: cssResult.blockedPatterns }
          : {}),
      })
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deleteTheme(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- Quick Replies ----
  if (segs[0] === 'quick-replies') {
    if (method === 'GET' && segs.length === 1) {
      sendJson(res, 200, { quickReplies: await assetStore.listQuickReplies() })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const label = asString(body['label'], 'Quick Reply')
      const message = asString(body['message'])
      const rejected = rejectedFields(body, [
        { name: 'executeOnClick', read: asOptionalBoolean },
        { name: 'order', read: asOptionalNumber },
      ])
      if (rejected.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
        return true
      }
      const quickReply = await assetStore.upsertQuickReply(readQuickReplyInput(body, label, message))
      sendJson(res, 200, { quickReply })
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deleteQuickReply(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- Scripts ----
  if (segs[0] === 'scripts') {
    if (method === 'GET' && segs.length === 1) {
      sendJson(res, 200, { scripts: await assetStore.listScripts() })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const title = asString(body['title'], 'Imported Script')
      const rawText = asString(body['rawText'])
      const script = await assetStore.importScript({
        ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
        title,
        rawText,
        ...(typeof body['boundCardId'] === 'string' ? { boundCardId: body['boundCardId'] } : {}),
      })
      sendJson(res, 200, { script })
      return true
    }
    if (method === 'POST' && segs.length === 3 && seg2 === 'cursor') {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const rejected = rejectedFields(body, [
        { name: 'cursorIndex', read: asOptionalNumber },
        { name: 'boundCardId', read: asOptionalStringOrNull },
      ])
      if (rejected.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
        return true
      }
      const boundCardId = body['boundCardId']
      const script = await assetStore.updateScript(seg1, {
        ...(typeof body['cursorIndex'] === 'number' ? { cursorIndex: body['cursorIndex'] } : {}),
        ...(typeof boundCardId === 'string' ? { boundCardId }
          : boundCardId === null ? { boundCardId: null } : {}),
      })
      if (script === null) { sendJson(res, 404, { error: 'SCRIPT_NOT_FOUND' }); return true }
      sendJson(res, 200, { script })
      return true
    }
    if (method === 'PATCH' && segs.length === 2) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const title = asOptionalString(body['title'])
      const rawChunks = body['chunks']
      let chunks: Array<{ readonly index: number; readonly title: string; readonly text: string }> | undefined
      if (rawChunks !== undefined) {
        if (!Array.isArray(rawChunks) || rawChunks.length === 0) {
          sendJson(res, 400, { code: 'BAD_REQUEST', error: 'chunks must be a non-empty array' })
          return true
        }
        chunks = []
        for (let i = 0; i < rawChunks.length; i += 1) {
          const entry: unknown = rawChunks[i]
          if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
            sendJson(res, 400, { code: 'BAD_REQUEST', error: 'Invalid chunk object' })
            return true
          }
          const rec = entry as Record<string, unknown>
          if (typeof rec['text'] !== 'string') {
            sendJson(res, 400, { code: 'BAD_REQUEST', error: 'chunk text must be a string' })
            return true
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
        return true
      }
      const script = await assetStore.updateScript(seg1, {
        ...(title !== undefined && title.trim() !== '' ? { title } : {}),
        ...(chunks !== undefined ? { chunks } : {}),
      })
      if (script === null) { sendJson(res, 404, { error: 'SCRIPT_NOT_FOUND' }); return true }
      sendJson(res, 200, { script })
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deleteScript(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- Writing Skills ----
  if (segs[0] === 'writing-skills') {
    if (method === 'GET' && segs.length === 1) {
      const stored = await assetStore.listWritingSkills()
      sendJson(res, 200, { skills: mergeWithBuiltinWritingSkills(stored) })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const name = asString(body['name']).trim()
      const instructions = asString(body['instructions']).trim()
      if (!name || !instructions) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: 'name and instructions are required' })
        return true
      }
      const allowedSceneTypes = new Set<string>(['dialogue', 'combat', 'mystery', 'romance', 'atmosphere', 'crisis', 'custom'])
      const readSceneType = (v: unknown): TavernWritingSceneType | undefined =>
        typeof v === 'string' && allowedSceneTypes.has(v) ? (v as TavernWritingSceneType) : undefined
      const rejected = rejectedFields(body, [
        { name: 'id', read: asOptionalString },
        { name: 'sceneType', read: readSceneType },
        { name: 'description', read: asOptionalString },
        { name: 'triggers', read: asOptionalStringArray },
        { name: 'priority', read: asOptionalNumber },
        { name: 'enabled', read: asOptionalBoolean },
        { name: 'scenarioId', read: asOptionalStringOrNull },
        { name: 'isBuiltin', read: asOptionalBoolean },
      ])
      if (rejected.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
        return true
      }
      const sceneType = readSceneType(body['sceneType'])
      const triggers = asOptionalStringArray(body['triggers'])
      const priority = asOptionalNumber(body['priority'])
      const enabled = asOptionalBoolean(body['enabled'])
      const isBuiltin = asOptionalBoolean(body['isBuiltin'])
      const rawScenarioId = body['scenarioId']
      const scenarioId = rawScenarioId === null ? '' : asOptionalString(rawScenarioId)
      const skill = await assetStore.upsertWritingSkill({
        ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
        name,
        instructions,
        ...(sceneType !== undefined ? { sceneType } : {}),
        ...(typeof body['description'] === 'string' ? { description: body['description'] } : {}),
        ...(triggers !== undefined ? { triggers } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        ...(scenarioId !== undefined ? { scenarioId } : {}),
        ...(isBuiltin !== undefined ? { isBuiltin } : {}),
      })
      sendJson(res, 200, { skill })
      return true
    }
    if (method === 'DELETE' && segs.length === 2) {
      const deleted = await assetStore.deleteWritingSkill(seg1)
      sendJson(res, deleted ? 200 : 404, { deleted })
      return true
    }
  }

  // ---- User Profile ----
  if (segs[0] === 'profile') {
    if (method === 'GET' && segs.length === 1) {
      sendJson(res, 200, { profile: await assetStore.getUserProfile() })
      return true
    }
    if (method === 'POST' && segs.length === 1) {
      const body = await readBoundedJson(req, res)
      if (body === null) return true
      const rejected = rejectedFields(body, [
        { name: 'rawAnswers', read: asOptionalProfileAnswers },
        { name: 'defaultEnabledNewGames', read: asOptionalBoolean },
        { name: 'confirm', read: asOptionalBoolean },
      ])
      if (rejected.length > 0) {
        sendJson(res, 400, { code: 'BAD_REQUEST', error: `Invalid field(s): ${rejected.join(', ')}` })
        return true
      }
      const profile = await assetStore.updateUserProfile(readUserProfileInput(body))
      sendJson(res, 200, { profile })
      return true
    }
  }

  // ---- Global Library Backup / Restore ----
  if (segs[0] === 'library') {
    if (method === 'GET' && segs[1] === 'export' && segs.length === 2) {
      const backup = await exportLibraryBackup(assetStore)
      sendJson(res, 200, { filename: 'tavern-library-backup.json', backup })
      return true
    }
    if (method === 'POST' && segs[1] === 'import' && segs.length === 2) {
      const body = await readBoundedJson(req, res, MAX_TAVERN_BACKUP_BODY_BYTES)
      if (body === null) return true
      try {
        const result = await importLibraryBackup(assetStore, body)
        sendJson(res, 200, result)
      } catch (error: unknown) {
        sendJson(res, 400, {
          code: 'BAD_REQUEST',
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return true
    }
  }

  return false
}
