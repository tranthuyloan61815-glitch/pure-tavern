import { parseSillyTavernChat } from '@deepseek-ai/dsh-tavern-asset-library/jsonl'
import type {
  TavernAuthorsNote,
  TavernBookmark,
  TavernCardRecord,
  TavernCardSummary,
  TavernCastMember,
  TavernContextBudget,
  TavernGroupConfig,
  TavernMemoryEntry,
  TavernPreset,
  TavernPresetSampling,
  TavernQuickReply,
  TavernReasoningEffort,
  TavernRegexRule,
  TavernScenarioProfile,
  TavernScriptRecord,
  TavernSessionProfileSnapshot,
  TavernThemeRecord,
  TavernUserProfile,
  TavernWorldInfoBook,
  TavernWritingSceneType,
  TavernWritingSkill,
  TavernCastState,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import type {
  MvuCommand,
  TavernBackgroundView,
  TavernCandidateItem,
  TavernChapterSummaryResult,
  TavernMvuTimelineEntry,
  TavernPromptPreview,
  TavernSessionGuideItem,
  TavernSessionMvuProjection,
  TavernSessionRadar,
  TavernSessionSettings,
  TavernSwipeDiffResult,
  TavernVarMap,
} from '@deepseek-ai/dsh-tavern-domain-engine/types'
import type { TavernImportMessageInput } from '@deepseek-ai/dsh-api-session-controller/client'

/** HTTP 视图在事件投影之上附带本局正在读取的剧本快照。 */
type SessionMvuResponse = TavernSessionMvuProjection & { readonly activeScript?: TavernScriptRecord | undefined }

/** STscript 执行响应结构。 */
export interface TavernSlashResult {
  readonly handled: boolean
  readonly output: string
  readonly pipe: string
  readonly systemNotice: string
  readonly varOps: readonly MvuCommand[]
}

/** HTTP 错误与非空响应 JSON 解析失败时抛出的结构化酒馆 API 错误。 */
export class TavernApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'TavernApiError'
    this.status = status
    this.code = code
  }
}

/** `/api/tavern/*` 请求可选控制参数。 */
export interface TavernApiRequestOptions {
  readonly signal?: AbortSignal | undefined
}

/** 将浏览器本地错误规范化为友好字符串。 */
async function apiRequest<T>(path: string, init?: RequestInit, options?: TavernApiRequestOptions): Promise<T> {
  // Every caller builds a bare `api/tavern/...` path; the prefixed form guards a
  // path no caller passes.
  /* v8 ignore next -- no caller passes a prefixed path */
  const url = path.startsWith('./') || path.startsWith('/') ? path.replace(/^\/+/u, './') : `./${path}`
  const headers = new Headers(init?.headers)
  if (init?.body !== undefined && !(init.body instanceof Uint8Array) && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  const signal = options?.signal ?? init?.signal
  const response = await globalThis.fetch(url, {
    credentials: 'include',
    ...init,
    ...(signal !== undefined ? { signal } : {}),
    headers,
  })
  const text = await response.text()
  let parsed: Record<string, unknown> = {}
  if (text.trim() !== '') {
    try {
      const raw: unknown = JSON.parse(text)
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>
      }
    } catch {
      // An error response need not be JSON; the raw text is the message then.
      /* v8 ignore next -- a parse failure here always has text */
      if (!response.ok) throw new TavernApiError(response.status, `HTTP_${response.status}`, text || `HTTP ${response.status}`)
      throw new TavernApiError(response.status, 'INVALID_JSON', `Invalid JSON response (HTTP ${response.status})`)
    }
  }
  if (!response.ok) {
    const code = typeof parsed['code'] === 'string' && parsed['code'].trim() !== '' ? parsed['code'] : `HTTP_${response.status}`
    const err = typeof parsed['error'] === 'string' ? parsed['error'] : `HTTP ${response.status}`
    throw new TavernApiError(response.status, code, err)
  }
  return parsed as T
}

/** 构造用于头像预览的受认证相对 URL。 */
export function tavernCardAvatarUrl(cardId: string): string {
  return `./api/tavern/cards/${encodeURIComponent(cardId.trim())}/avatar`
}

// 聊天与工作室独立打包，仅在服务端确认变更后通知当前页面。
function notifyCardAvatarChange(cardId: string): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('tavern:card-avatar-changed', { detail: cardId.trim() }))
  }
}

/**
 * 将经典 SillyTavern `.jsonl` 或 `.json` 文本解析为可用于 RPC 导入的楼层数组。
 *
 * The transcript itself is read by the asset library's `parseSillyTavernChat`,
 * so the header detection, swipe clamping, and malformed-row handling have one
 * implementation. This only maps its normalized messages onto the RPC shape;
 * `sendDate` has no place in the session log, so it is not carried over.
 * @param rawText - File contents as the user selected them.
 * @returns Ordered messages ready for `importClassicChat`.
 */
export function parseClassicChatClientText(rawText: string): readonly TavernImportMessageInput[] {
  const { messages } = parseSillyTavernChat(rawText)
  return messages.map((msg): TavernImportMessageInput => ({
    role: msg.isUser ? 'user' : msg.isSystem ? 'system' : 'assistant',
    // The parser builds a non-empty swipe list and clamps the active index into it.
    /* v8 ignore next -- the parser guarantees the active swipe exists */
    text: msg.swipes[msg.activeSwipe] ?? '',
    name: msg.name,
    swipes: msg.swipes,
    swipeIndex: msg.activeSwipe,
  }))
}

/** Property under which the document root records which theme variables it holds. */
const APPLIED_THEME_VARIABLES = 'dshTavernAppliedThemeVariables'

/**
 * 将选中视觉主题的 CSS 变量与安全自定义样式注入当前文档根元素。
 *
 * The applied variable names are recorded on the element they were set on rather
 * than in module state, so switching themes removes the previous theme's custom
 * properties instead of leaving them layered on top of the new ones, and the
 * record cannot drift from the document it describes.
 */
export function applyTavernThemeToDocument(theme: TavernThemeRecord): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const applied = root.dataset[APPLIED_THEME_VARIABLES] ?? ''
  for (const key of applied.split(' ').filter(Boolean)) {
    if (!Object.hasOwn(theme.variables, key)) root.style.removeProperty(key)
  }
  const next: string[] = []
  for (const [key, value] of Object.entries(theme.variables)) {
    if (key.startsWith('--')) {
      root.style.setProperty(key, value)
      next.push(key)
    }
  }
  root.dataset[APPLIED_THEME_VARIABLES] = next.join(' ')
  if (theme.variables['--tavern-reader-mode'] === 'novel') {
    root.dataset['tavernReaderMode'] = 'novel'
  } else {
    delete root.dataset['tavernReaderMode']
  }
  const bubbleStyle = theme.variables['--tavern-bubble-style']?.trim()
  if (bubbleStyle === 'double-frame' || bubbleStyle === 'card' || bubbleStyle === 'glass' || bubbleStyle === 'plain') {
    root.dataset['tavernBubbleStyle'] = bubbleStyle
  } else {
    delete root.dataset['tavernBubbleStyle']
  }
  const styleId = 'dsh-tavern-theme-custom'
  let styleEl = document.getElementById(styleId) as HTMLStyleElement | null
  if (theme.customCss && theme.customCss.trim() !== '') {
    if (styleEl === null) {
      styleEl = document.createElement('style')
      styleEl.id = styleId
      document.head.appendChild(styleEl)
    }
    styleEl.textContent = theme.customCss
  } else if (styleEl !== null) {
    styleEl.remove()
  }
}

/**
 * 清除当前文档根元素上由主题注入的变量与自定义样式。
 *
 * Uses the same element-recorded variable list as application, so a document
 * without an applied theme is left untouched.
 */
export function clearTavernThemeFromDocument(): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  for (const key of (root.dataset[APPLIED_THEME_VARIABLES] ?? '').split(' ').filter(Boolean)) {
    root.style.removeProperty(key)
  }
  root.dataset[APPLIED_THEME_VARIABLES] = ''
  delete root.dataset['tavernReaderMode']
  delete root.dataset['tavernBubbleStyle']
  document.getElementById('dsh-tavern-theme-custom')?.remove()
}

/** 沙盒试算接口返回结构。 */
interface TavernSandboxEvalResult {
  readonly mode: 'prompt-macro' | 'display-template' | 'slash-dry-run'
  readonly expandedText: string
  readonly finalText: string
  readonly sanitizedHtml?: string
  readonly varOps: readonly MvuCommand[]
  readonly nextVars?: TavernVarMap
  readonly slashOutput?: string
  readonly regexTrace: readonly {
    readonly id: string
    readonly scriptName: string
    readonly matched: boolean
    readonly skippedRedos: boolean
    readonly durationMs: number
  }[]
  readonly durationMs: number
}

const sessionPath = (id: string, sub: string): string => `api/tavern/sessions/${encodeURIComponent(id)}/${sub}`

/** `/api/tavern/*` 浏览器客户端 API 合集。 */
export const tavernApi = {
  listCards: async (options?: TavernApiRequestOptions): Promise<TavernCardSummary[]> =>
    (await apiRequest<{ cards: TavernCardSummary[] }>('api/tavern/cards', undefined, options)).cards,
  getCard: async (cardId: string, options?: TavernApiRequestOptions): Promise<TavernCardRecord> =>
    (await apiRequest<{ card: TavernCardRecord }>(`api/tavern/cards/${encodeURIComponent(cardId)}`, undefined, options)).card,
  importCardBinary: async (bytes: Uint8Array, filename: string): Promise<TavernCardRecord> => {
    const bodyCopy = new Uint8Array(bytes.byteLength)
    bodyCopy.set(bytes)
    const blob = new Blob([bodyCopy.buffer], { type: 'application/octet-stream' })
    const { card } = await apiRequest<{ card?: Partial<TavernCardRecord> }>(
      `api/tavern/cards/import?filename=${encodeURIComponent(filename)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: blob,
      },
    )
    if (typeof card?.cardId === 'string' && card.cardId.trim() !== '') notifyCardAvatarChange(card.cardId)
    return card as TavernCardRecord
  },
  createCard: async (input: {
    readonly name: string
    readonly creator?: string
    readonly tags?: readonly string[]
    readonly greetings?: readonly string[]
    readonly description?: string
    readonly personality?: string
    readonly scenario?: string
    readonly system_prompt?: string
    readonly post_history_instructions?: string
    readonly mes_example?: string
    readonly creator_notes?: string
  }): Promise<TavernCardRecord> =>
    (await apiRequest<{ card: TavernCardRecord }>('api/tavern/cards', {
      method: 'POST',
      body: JSON.stringify(input),
    })).card,
  uploadCardAvatar: async (cardId: string, bytes: Uint8Array): Promise<TavernCardRecord> => {
    const trimmedId = cardId.trim()
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const { card } = await apiRequest<{ card: TavernCardRecord }>(
      `api/tavern/cards/${encodeURIComponent(trimmedId)}/avatar`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: new Blob([copy.buffer], { type: 'application/octet-stream' }),
      },
    )
    notifyCardAvatarChange(trimmedId)
    return card
  },
  exportCardJson: async (
    cardId: string,
    spec: 'v2' | 'v3' = 'v2',
    options?: TavernApiRequestOptions,
  ): Promise<{ filename: string; card: Record<string, unknown> }> =>
    apiRequest<{ filename: string; card: Record<string, unknown> }>(
      `api/tavern/cards/${encodeURIComponent(cardId)}/export${spec === 'v3' ? '?spec=v3' : ''}`,
      undefined,
      options,
    ),
  cardPngExportUrl: (cardId: string): string =>
    `./api/tavern/cards/${encodeURIComponent(cardId)}/export?format=png`,
  updateCardEmbeddedBook: async (
    cardId: string,
    entries: readonly unknown[],
    promoteToGlobalBookName?: string,
  ): Promise<{ card: TavernCardRecord; promotedBook?: TavernWorldInfoBook }> =>
    apiRequest(`api/tavern/cards/${encodeURIComponent(cardId)}/embedded-book`, {
      method: 'PUT',
      body: JSON.stringify({
        entries,
        ...(promoteToGlobalBookName !== undefined ? { promoteToGlobalBookName } : {}),
      }),
    }),
  deleteCard: async (cardId: string): Promise<boolean> => {
    const trimmedId = cardId.trim()
    const { deleted } = await apiRequest<{ deleted: boolean }>(`api/tavern/cards/${encodeURIComponent(trimmedId)}`, { method: 'DELETE' })
    if (deleted) notifyCardAvatarChange(trimmedId)
    return deleted
  },
  restoreCard: async (cardId: string): Promise<TavernCardRecord> => {
    const trimmedId = cardId.trim()
    const { card } = await apiRequest<{ card: TavernCardRecord }>(`api/tavern/cards/${encodeURIComponent(trimmedId)}/restore`, {
      method: 'POST',
      body: '{}',
    })
    notifyCardAvatarChange(trimmedId)
    return card
  },
  updateCard: async (cardId: string, patch: {
    readonly name?: string
    readonly creator?: string
    readonly tags?: readonly string[]
    readonly greetings?: readonly string[]
    readonly description?: string
    readonly personality?: string
    readonly scenario?: string
    readonly system_prompt?: string
    readonly post_history_instructions?: string
    readonly mes_example?: string
    readonly creator_notes?: string
  }, options?: TavernApiRequestOptions): Promise<TavernCardRecord> =>
    (await apiRequest<{ card: TavernCardRecord }>(`api/tavern/cards/${encodeURIComponent(cardId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }, options)).card,

  listPresets: async (options?: TavernApiRequestOptions): Promise<TavernPreset[]> =>
    (await apiRequest<{ presets: TavernPreset[] }>('api/tavern/presets', undefined, options)).presets,
  upsertPreset: async (preset: Omit<Partial<TavernPreset>, 'sampling'> & {
    name: string
    sampling?: Omit<TavernPresetSampling, 'reasoningEffort'> & {
      readonly reasoningEffort?: TavernReasoningEffort | null | undefined
    }
  }): Promise<TavernPreset> =>
    (await apiRequest<{ preset: TavernPreset }>('api/tavern/presets', { method: 'POST', body: JSON.stringify(preset) })).preset,
  deletePreset: async (presetId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(`api/tavern/presets/${encodeURIComponent(presetId)}`, { method: 'DELETE' })).deleted,

  listWorldBooks: async (options?: TavernApiRequestOptions): Promise<TavernWorldInfoBook[]> =>
    (await apiRequest<{ books: TavernWorldInfoBook[] }>('api/tavern/worldbooks', undefined, options)).books,
  upsertWorldBook: async (book: Partial<TavernWorldInfoBook> & { name: string }): Promise<TavernWorldInfoBook> =>
    (await apiRequest<{ book: TavernWorldInfoBook }>('api/tavern/worldbooks', { method: 'POST', body: JSON.stringify(book) })).book,
  deleteWorldBook: async (bookId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(`api/tavern/worldbooks/${encodeURIComponent(bookId)}`, { method: 'DELETE' })).deleted,

  listRegexRules: async (cardId?: string, options?: TavernApiRequestOptions): Promise<TavernRegexRule[]> =>
    (await apiRequest<{ rules: TavernRegexRule[] }>(
      cardId ? `api/tavern/regex?cardId=${encodeURIComponent(cardId)}` : 'api/tavern/regex',
      undefined,
      options,
    )).rules,
  upsertRegexRule: async (rule: Partial<TavernRegexRule> & { scriptName: string; findRegex: string }): Promise<TavernRegexRule> =>
    (await apiRequest<{ rule: TavernRegexRule }>('api/tavern/regex', { method: 'POST', body: JSON.stringify(rule) })).rule,
  deleteRegexRule: async (ruleId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(`api/tavern/regex/${encodeURIComponent(ruleId)}`, { method: 'DELETE' })).deleted,

  listThemes: async (options?: TavernApiRequestOptions): Promise<TavernThemeRecord[]> =>
    (await apiRequest<{ themes: TavernThemeRecord[] }>('api/tavern/themes', undefined, options)).themes,
  listThemePresets: async (options?: TavernApiRequestOptions): Promise<TavernThemeRecord[]> =>
    (await apiRequest<{ presets: TavernThemeRecord[] }>('api/tavern/themes/presets', undefined, options)).presets,
  upsertTheme: async (theme: Partial<TavernThemeRecord> & { name: string }): Promise<TavernThemeRecord> =>
    (await apiRequest<{ theme: TavernThemeRecord }>('api/tavern/themes', { method: 'POST', body: JSON.stringify(theme) })).theme,
  deleteTheme: async (themeId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(`api/tavern/themes/${encodeURIComponent(themeId)}`, { method: 'DELETE' })).deleted,

  listQuickReplies: async (options?: TavernApiRequestOptions): Promise<TavernQuickReply[]> =>
    (await apiRequest<{ quickReplies: TavernQuickReply[] }>('api/tavern/quick-replies', undefined, options)).quickReplies,
  upsertQuickReply: async (quickReply: Partial<TavernQuickReply> & { label: string; message: string }): Promise<TavernQuickReply> =>
    (await apiRequest<{ quickReply: TavernQuickReply }>('api/tavern/quick-replies', {
      method: 'POST',
      body: JSON.stringify(quickReply),
    })).quickReply,
  deleteQuickReply: async (id: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(`api/tavern/quick-replies/${encodeURIComponent(id)}`, { method: 'DELETE' })).deleted,

  listScripts: async (sessionId?: string, options?: TavernApiRequestOptions): Promise<TavernScriptRecord[]> =>
    (await apiRequest<{ scripts: TavernScriptRecord[] }>(
      sessionId ? `api/tavern/sessions/${encodeURIComponent(sessionId)}/scripts` : 'api/tavern/scripts',
      undefined,
      options,
    )).scripts,
  importScript: async (input: { title: string; rawText: string; boundCardId?: string }): Promise<TavernScriptRecord> =>
    (await apiRequest<{ script: TavernScriptRecord }>('api/tavern/scripts', { method: 'POST', body: JSON.stringify(input) })).script,
  updateScriptCursor: async (scriptId: string, cursorIndex: number): Promise<TavernScriptRecord> =>
    (await apiRequest<{ script: TavernScriptRecord }>(`api/tavern/scripts/${encodeURIComponent(scriptId)}/cursor`, {
      method: 'POST',
      body: JSON.stringify({ cursorIndex }),
    })).script,
  setSessionScriptCursor: async (sessionId: string, scriptId: string, cursorIndex: number): Promise<TavernScriptRecord> =>
    (await apiRequest<{ script: TavernScriptRecord }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/scripts/${encodeURIComponent(scriptId)}/cursor`,
      { method: 'POST', body: JSON.stringify({ cursorIndex }) },
    )).script,
  renameScript: async (scriptId: string, title: string, options?: TavernApiRequestOptions): Promise<TavernScriptRecord> =>
    (await apiRequest<{ script: TavernScriptRecord }>(`api/tavern/scripts/${encodeURIComponent(scriptId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }, options)).script,
  updateScriptChunks: async (
    scriptId: string,
    chunks: readonly { readonly index: number; readonly title: string; readonly text: string }[],
    title?: string,
    options?: TavernApiRequestOptions,
  ): Promise<TavernScriptRecord> =>
    (await apiRequest<{ script: TavernScriptRecord }>(`api/tavern/scripts/${encodeURIComponent(scriptId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ chunks, ...(title !== undefined ? { title } : {}) }),
    }, options)).script,
  deleteScript: async (scriptId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(`api/tavern/scripts/${encodeURIComponent(scriptId)}`, { method: 'DELETE' })).deleted,

  getUserProfile: async (options?: TavernApiRequestOptions): Promise<TavernUserProfile> =>
    (await apiRequest<{ profile: TavernUserProfile }>('api/tavern/profile', undefined, options)).profile,
  updateUserProfile: async (patch: Partial<TavernUserProfile>): Promise<TavernUserProfile> =>
    (await apiRequest<{ profile: TavernUserProfile }>('api/tavern/profile', { method: 'POST', body: JSON.stringify(patch) })).profile,
  freezeSessionProfile: async (sessionId: string, enabled?: boolean): Promise<TavernSessionProfileSnapshot> =>
    (await apiRequest<{ snapshot: TavernSessionProfileSnapshot }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/profile/freeze`, {
      method: 'POST',
      body: JSON.stringify(enabled === undefined ? {} : { enabled }),
    })).snapshot,

  getMvu: async (sessionId: string, options?: TavernApiRequestOptions): Promise<SessionMvuResponse> =>
    apiRequest<SessionMvuResponse>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/mvu`, undefined, options),
  getMvuTimeline: async (sessionId: string, options?: TavernApiRequestOptions): Promise<TavernMvuTimelineEntry[]> =>
    (await apiRequest<{ timeline: TavernMvuTimelineEntry[] }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/mvu/timeline`,
      undefined,
      options,
    )).timeline,
  revertMvuSnapshot: async (sessionId: string, seq: number): Promise<{
    readonly revertedFromSeq: number
    readonly variables: TavernVarMap
    readonly summary: string
  }> =>
    apiRequest(`api/tavern/sessions/${encodeURIComponent(sessionId)}/mvu/revert`, {
      method: 'POST',
      body: JSON.stringify({ seq }),
    }),
  commitMvuScript: async (sessionId: string, script: string): Promise<{ variables: TavernVarMap; summary: string }> =>
    apiRequest<{ variables: TavernVarMap; summary: string }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/mvu`, {
      method: 'POST',
      body: JSON.stringify({ script }),
    }),

  listMemories: async (sessionId: string, options?: TavernApiRequestOptions): Promise<TavernMemoryEntry[]> =>
    (await apiRequest<{ memories: TavernMemoryEntry[] }>(sessionPath(sessionId, 'memories'), undefined, options)).memories,
  upsertMemory: async (
    sessionId: string,
    entry: { id?: string; kind: 'summary' | 'pinned' | 'note'; title: string; content: string; pinned?: boolean },
  ): Promise<TavernMemoryEntry> =>
    (await apiRequest<{ memory: TavernMemoryEntry }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/memories`, {
      method: 'POST',
      body: JSON.stringify(entry),
    })).memory,
  deleteMemory: async (sessionId: string, memoryId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/memories/${encodeURIComponent(memoryId)}`,
      { method: 'DELETE' },
    )).deleted,

  listCast: async (sessionId: string, options?: TavernApiRequestOptions): Promise<TavernCastMember[]> =>
    (await apiRequest<{ cast: TavernCastMember[] }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/cast`, undefined, options)).cast,
  upsertCast: async (sessionId: string, member: Partial<TavernCastMember> & { name: string }): Promise<TavernCastMember> =>
    (await apiRequest<{ member: TavernCastMember }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/cast`, {
      method: 'POST',
      body: JSON.stringify(member),
    })).member,
  deleteCast: async (sessionId: string, memberId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/cast/${encodeURIComponent(memberId)}`,
      { method: 'DELETE' },
    )).deleted,
  patchCast: async (sessionId: string, memberId: string, patch: {
    readonly presentInScene?: boolean | undefined
    readonly relationshipStage?: string | undefined
    readonly currentState?: TavernCastState | undefined
    readonly addMilestones?: readonly { readonly floor?: number | undefined; readonly summary: string }[] | undefined
    readonly upsertSecrets?: readonly {
      readonly id?: string | undefined
      readonly text: string
      readonly revealed?: boolean | undefined
    }[] | undefined
  }, options?: TavernApiRequestOptions): Promise<TavernCastMember> =>
    (await apiRequest<{ member: TavernCastMember }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/cast/${encodeURIComponent(memberId)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
      options,
    )).member,

  listWritingSkills: async (options?: TavernApiRequestOptions): Promise<TavernWritingSkill[]> =>
    (await apiRequest<{ skills?: TavernWritingSkill[] }>('api/tavern/writing-skills', undefined, options)).skills ?? [],
  upsertWritingSkill: async (skill: {
    readonly id?: string | undefined
    readonly name: string
    readonly instructions: string
    readonly sceneType?: TavernWritingSceneType | undefined
    readonly description?: string | undefined
    readonly triggers?: readonly string[] | undefined
    readonly priority?: number | undefined
    readonly enabled?: boolean | undefined
    readonly scenarioId?: string | null | undefined
    readonly isBuiltin?: boolean | undefined
  }): Promise<TavernWritingSkill> =>
    (await apiRequest<{ skill: TavernWritingSkill }>('api/tavern/writing-skills', {
      method: 'POST',
      body: JSON.stringify(skill),
    })).skill,
  deleteWritingSkill: async (skillId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(`api/tavern/writing-skills/${encodeURIComponent(skillId)}`, { method: 'DELETE' })).deleted,

  executeSlash: async (command: string, sessionId?: string): Promise<TavernSlashResult> =>
    (await apiRequest<{ result: TavernSlashResult }>('api/tavern/slash', {
      method: 'POST',
      body: JSON.stringify({ command, ...(sessionId ? { sessionId } : {}) }),
    })).result,

  getGuides: async (sessionId: string, options?: TavernApiRequestOptions): Promise<TavernSessionGuideItem[]> =>
    (await apiRequest<{ guides: TavernSessionGuideItem[] }>(sessionPath(sessionId, 'guide'), undefined, options)).guides,
  saveGuides: async (sessionId: string, guides: readonly TavernSessionGuideItem[]): Promise<TavernSessionGuideItem[]> =>
    (await apiRequest<{ guides: TavernSessionGuideItem[] }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/guide`, {
      method: 'PUT',
      body: JSON.stringify({ guides }),
    })).guides,
  getPlayerName: async (sessionId: string, options?: TavernApiRequestOptions): Promise<string> =>
    (await apiRequest<{ userName: string }>(sessionPath(sessionId, 'player-name'), undefined, options)).userName,
  setPlayerName: async (sessionId: string, userName: string, options?: TavernApiRequestOptions): Promise<string> =>
    (await apiRequest<{ userName: string }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/player-name`, {
      method: 'PATCH',
      body: JSON.stringify({ userName }),
    }, options)).userName,
  getBackground: async (sessionId: string, options?: TavernApiRequestOptions): Promise<TavernBackgroundView> =>
    apiRequest<TavernBackgroundView>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/background`, undefined, options),
  getPromptPreview: async (
    sessionId: string,
    draft?: string,
    previewLimit?: number,
    options?: TavernApiRequestOptions,
  ): Promise<TavernPromptPreview> => {
    const params = new URLSearchParams()
    if (draft !== undefined && draft.trim() !== '') params.set('draft', draft.trim())
    if (previewLimit !== undefined) params.set('previewLimit', String(previewLimit))
    const qs = params.toString()
    return (await apiRequest<{ preview: TavernPromptPreview }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/prompt-preview${qs !== '' ? `?${qs}` : ''}`,
      undefined,
      options,
    )).preview
  },
  generateCandidates: async (
    sessionId: string,
    guidance?: string,
    options?: TavernApiRequestOptions,
  ): Promise<TavernCandidateItem[]> =>
    (await apiRequest<{ candidates: TavernCandidateItem[] }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/candidates`, {
      method: 'POST',
      body: JSON.stringify(guidance ? { guidance } : {}),
    }, options)).candidates,
  retrySettlement: async (sessionId: string): Promise<boolean> =>
    (await apiRequest<{ ok: boolean }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/settlement/retry`, {
      method: 'POST',
      body: '{}',
    })).ok,
  updateSettings: async (sessionId: string, patch: {
    readonly autoCandidates?: boolean
    readonly mvuInjectMode?: 'summary' | 'display-only'
    readonly promptMode?: 'full' | 'high-freedom' | 'minimal'
    readonly injectWorldInfo?: boolean
    readonly injectPreset?: boolean
    readonly injectPosture?: boolean
    readonly injectGuides?: boolean
    readonly injectWritingSkills?: boolean
    readonly backgroundModel?: { readonly provider: string; readonly model: string } | null
  }, options?: TavernApiRequestOptions): Promise<TavernSessionSettings> =>
    (await apiRequest<{ settings: TavernSessionSettings }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/settings`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }, options)).settings,
  exportStory: async (
    sessionId: string,
    format: 'markdown' | 'txt' = 'markdown',
    options?: TavernApiRequestOptions,
  ): Promise<{ filename: string; markdown: string; content?: string; floorCount?: number; chapterCount?: number }> =>
    apiRequest<{ filename: string; markdown: string; content?: string; floorCount?: number; chapterCount?: number }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/export-story${format === 'txt' ? '?format=txt' : ''}`,
      undefined,
      options,
    ),
  summarizeChapter: async (sessionId: string, force = true, options?: TavernApiRequestOptions): Promise<TavernChapterSummaryResult> =>
    apiRequest<TavernChapterSummaryResult>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/chapters/summarize`, {
      method: 'POST',
      body: JSON.stringify({ force }),
    }, options),
  getSessionRadar: async (sessionId: string, options?: TavernApiRequestOptions): Promise<TavernSessionRadar> =>
    apiRequest<TavernSessionRadar>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/radar`, undefined, options),
  getAuthorsNote: async (sessionId: string, options?: TavernApiRequestOptions): Promise<TavernAuthorsNote> =>
    (await apiRequest<{ authorsNote: TavernAuthorsNote }>(sessionPath(sessionId, 'authors-note'), undefined, options)).authorsNote,
  updateAuthorsNote: async (
    sessionId: string,
    patch: Partial<Omit<TavernAuthorsNote, 'updatedAt'>>,
    options?: TavernApiRequestOptions,
  ): Promise<TavernAuthorsNote> =>
    (await apiRequest<{ authorsNote: TavernAuthorsNote }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/authors-note`,
      { method: 'PATCH', body: JSON.stringify(patch) },
      options,
    )).authorsNote,
  getContextBudget: async (sessionId: string, options?: TavernApiRequestOptions): Promise<TavernContextBudget> =>
    (await apiRequest<{ contextBudget: TavernContextBudget }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/context-budget`,
      undefined,
      options,
    )).contextBudget,
  updateContextBudget: async (
    sessionId: string,
    patch: Partial<TavernContextBudget>,
    options?: TavernApiRequestOptions,
  ): Promise<TavernContextBudget> =>
    (await apiRequest<{ contextBudget: TavernContextBudget }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/context-budget`,
      { method: 'PATCH', body: JSON.stringify(patch) },
      options,
    )).contextBudget,
  getGroupConfig: async (sessionId: string, options?: TavernApiRequestOptions): Promise<TavernGroupConfig> =>
    (await apiRequest<{ group: TavernGroupConfig }>(sessionPath(sessionId, 'group'), undefined, options)).group,
  updateGroupConfig: async (
    sessionId: string,
    patch: Partial<Omit<TavernGroupConfig, 'sessionId' | 'updatedAt' | 'lastSpeakerCardId'>>,
  ): Promise<TavernGroupConfig> =>
    (await apiRequest<{ group: TavernGroupConfig }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/group`,
      { method: 'PUT', body: JSON.stringify(patch) },
    )).group,
  setNextGroupSpeaker: async (sessionId: string, cardId: string | null): Promise<TavernGroupConfig> =>
    (await apiRequest<{ group: TavernGroupConfig }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/group/next-speaker`,
      { method: 'POST', body: JSON.stringify({ cardId }) },
    )).group,
  listBookmarks: async (sessionId: string, options?: TavernApiRequestOptions): Promise<TavernBookmark[]> =>
    (await apiRequest<{ bookmarks: TavernBookmark[] }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/bookmarks`,
      undefined,
      options,
    )).bookmarks,
  upsertBookmark: async (sessionId: string, input: {
    readonly id?: string
    readonly name: string
    readonly note?: string
    readonly floorNo: number
    readonly targetSeq: number
    readonly swipeIndex?: number
    readonly mvuSummary?: string
  }): Promise<TavernBookmark> =>
    (await apiRequest<{ bookmark: TavernBookmark }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/bookmarks`,
      { method: 'POST', body: JSON.stringify(input) },
    )).bookmark,
  deleteBookmark: async (sessionId: string, bookmarkId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/bookmarks/${encodeURIComponent(bookmarkId)}`,
      { method: 'DELETE' },
    )).deleted,
  getSwipeDiff: async (sessionId: string, targetSeq: number, a = 0, b = 1, options?: TavernApiRequestOptions): Promise<{
    readonly targetSeq: number
    readonly swipeCount: number
    readonly indexA: number
    readonly indexB: number
    readonly diff: TavernSwipeDiffResult
    readonly stats: string
  }> =>
    apiRequest(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/swipes/${String(targetSeq)}/diff?a=${String(a)}&b=${String(b)}`,
      undefined,
      options,
    ),
  searchSessionHistory: async (sessionId: string, query: string, limit = 20, options?: TavernApiRequestOptions): Promise<{
    readonly totalFloors: number
    readonly matches: readonly {
      readonly floor: number
      readonly seq: number
      readonly role: string
      readonly score?: number | undefined
      readonly snippet: string
      readonly matchedTerms?: readonly string[] | undefined
    }[]
  }> =>
    apiRequest(
      `api/tavern/sessions/${encodeURIComponent(sessionId)}/history-search?q=${encodeURIComponent(query)}&limit=${String(limit)}`,
      undefined,
      options,
    ),
  getAutoRecall: async (sessionId: string, options?: TavernApiRequestOptions): Promise<{
    readonly autoRecallRelevantFloors: boolean
    readonly autoRecallTopK: number
  }> =>
    apiRequest(`api/tavern/sessions/${encodeURIComponent(sessionId)}/auto-recall`, undefined, options),
  updateAutoRecall: async (sessionId: string, patch: {
    readonly autoRecallRelevantFloors?: boolean
    readonly autoRecallTopK?: number
  }, options?: TavernApiRequestOptions): Promise<{
    readonly autoRecallRelevantFloors: boolean
    readonly autoRecallTopK: number
  }> =>
    apiRequest(`api/tavern/sessions/${encodeURIComponent(sessionId)}/auto-recall`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }, options),

  runAiAssist: async (task: 'summarize' | 'cast', input: string, options?: TavernApiRequestOptions): Promise<string> =>
    (await apiRequest<{ text: string }>('api/tavern/ai/assist', {
      method: 'POST',
      body: JSON.stringify({ task, input }),
    }, options)).text,
  evaluateSandbox: async (input: {
    readonly template: string
    readonly mode?: 'prompt-macro' | 'display-template' | 'slash-dry-run'
    readonly sessionId?: string
    readonly charName?: string
    readonly userName?: string
    readonly mockVars?: Record<string, unknown>
    readonly applyRegex?: boolean
    readonly placement?: number
    readonly depth?: number
    readonly sanitizeHtml?: boolean
  }, options?: TavernApiRequestOptions): Promise<TavernSandboxEvalResult> =>
    (await apiRequest<{ result: TavernSandboxEvalResult }>('api/tavern/sandbox/eval', {
      method: 'POST',
      body: JSON.stringify(input),
    }, options)).result,

  listScenarios: async (options?: TavernApiRequestOptions): Promise<TavernScenarioProfile[]> =>
    (await apiRequest<{ scenarios: TavernScenarioProfile[] }>('api/tavern/scenarios', undefined, options)).scenarios,
  getScenario: async (workspaceId: string, options?: TavernApiRequestOptions): Promise<TavernScenarioProfile> =>
    (await apiRequest<{ scenario: TavernScenarioProfile }>(
      `api/tavern/scenarios/${encodeURIComponent(workspaceId)}`,
      undefined,
      options,
    )).scenario,
  createScenario: async (input: {
    readonly title: string
    readonly synopsis?: string | undefined
    readonly defaultCardId?: string | undefined
    readonly defaultPresetId?: string | undefined
    readonly worldInfoIds?: readonly string[] | undefined
    readonly regexIds?: readonly string[] | undefined
    readonly scriptId?: string | undefined
    readonly rawScriptText?: string | undefined
    readonly scriptTitle?: string | undefined
  }): Promise<{
    readonly scenario: TavernScenarioProfile
    readonly workspace: { readonly workspaceId: string; readonly path: string; readonly title: string }
  }> =>
    apiRequest('api/tavern/scenarios', { method: 'POST', body: JSON.stringify(input) }),
  updateScenario: async (workspaceId: string, input: {
    readonly title?: string | undefined
    readonly synopsis?: string | undefined
    readonly defaultCardId?: string | null | undefined
    readonly defaultPresetId?: string | null | undefined
    readonly worldInfoIds?: readonly string[] | undefined
    readonly regexIds?: readonly string[] | undefined
    readonly scriptId?: string | null | undefined
    readonly rawScriptText?: string | undefined
    readonly scriptTitle?: string | undefined
  }): Promise<TavernScenarioProfile> =>
    (await apiRequest<{ scenario: TavernScenarioProfile }>(`api/tavern/scenarios/${encodeURIComponent(workspaceId)}`, {
      method: 'POST',
      body: JSON.stringify(input),
    })).scenario,
  deleteScenario: async (workspaceId: string, deleteWorkspace = false): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(
      `api/tavern/scenarios/${encodeURIComponent(workspaceId)}${deleteWorkspace ? '?deleteWorkspace=1' : ''}`,
      { method: 'DELETE' },
    )).deleted,
  exportScenarioBundle: async (workspaceId: string, includeAvatar = true, options?: TavernApiRequestOptions): Promise<{
    readonly filename: string
    readonly bundle: Record<string, unknown>
  }> =>
    apiRequest<{ filename: string; bundle: Record<string, unknown> }>(
      `api/tavern/scenarios/${encodeURIComponent(workspaceId)}/export${includeAvatar ? '' : '?includeAvatar=0'}`,
      undefined,
      options,
    ),
  importScenarioBundle: async (bundle: unknown): Promise<{
    readonly scenario: TavernScenarioProfile
    readonly workspace: { readonly workspaceId: string; readonly path: string; readonly title: string }
    readonly imported?: { readonly defaultCardId?: string }
  }> => {
    type ImportScenarioResult = {
      readonly scenario: TavernScenarioProfile
      readonly workspace: { readonly workspaceId: string; readonly path: string; readonly title: string }
      readonly imported?: { readonly defaultCardId?: string }
    }
    const result = await apiRequest<{
      readonly scenario?: Partial<TavernScenarioProfile>
      readonly workspace: ImportScenarioResult['workspace']
      readonly imported?: ImportScenarioResult['imported']
    }>('api/tavern/scenarios/import', {
      method: 'POST',
      body: JSON.stringify(bundle),
    })
    const cardId = result.scenario?.defaultCardId ?? result.imported?.defaultCardId
    if (typeof cardId === 'string' && cardId.trim() !== '') notifyCardAvatarChange(cardId)
    return result as ImportScenarioResult
  },
  exportLibraryBackup: async (options?: TavernApiRequestOptions): Promise<{
    readonly filename: string
    readonly backup: Record<string, unknown>
  }> =>
    apiRequest<{ filename: string; backup: Record<string, unknown> }>('api/tavern/library/export', undefined, options),
  importLibraryBackup: async (backup: unknown): Promise<{
    readonly presets: number
    readonly worldBooks: number
    readonly regexRules: number
    readonly themes: number
    readonly quickReplies: number
    readonly writingSkills: number
    readonly profileUpdated: boolean
  }> =>
    apiRequest('api/tavern/library/import', {
      method: 'POST',
      body: JSON.stringify(backup),
    }),
}
