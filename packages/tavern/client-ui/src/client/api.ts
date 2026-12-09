import type {
  TavernCardRecord,
  TavernCardSummary,
  TavernCastMember,
  TavernMemoryEntry,
  TavernPreset,
  TavernQuickReply,
  TavernRegexRule,
  TavernScenarioProfile,
  TavernScriptRecord,
  TavernSessionProfileSnapshot,
  TavernThemeRecord,
  TavernUserProfile,
  TavernWorldInfoBook,
} from '@deepseek-ai/dsh-tavern-asset-library/types'
import type {
  MvuCommand,
  TavernBackgroundView,
  TavernCandidateItem,
  TavernSessionGuideItem,
  TavernSessionMvuProjection,
  TavernSessionSettings,
  TavernVarMap,
} from '@deepseek-ai/dsh-tavern-domain-engine/types'
import type { TavernImportMessageInput } from '@deepseek-ai/dsh-api-session-controller/client'

/** STscript 执行响应结构。 */
export interface TavernSlashResult {
  readonly handled: boolean
  readonly output: string
  readonly pipe: string
  readonly systemNotice: string
  readonly varOps: readonly MvuCommand[]
}

/** 将浏览器本地错误规范化为友好字符串。 */
async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const url = path.startsWith('./') || path.startsWith('/') ? path.replace(/^\/+/u, './') : `./${path}`
  const headers = new Headers(init?.headers)
  if (init?.body !== undefined && !(init.body instanceof Uint8Array) && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  const response = await globalThis.fetch(url, {
    credentials: 'include',
    ...init,
    headers,
  })
  const text = await response.text()
  let parsed: Record<string, unknown> = {}
  if (text.trim() !== '') {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      if (!response.ok) throw new Error(text || `HTTP ${response.status}`)
    }
  }
  if (!response.ok) {
    const err = typeof parsed['error'] === 'string' ? parsed['error'] : `HTTP ${response.status}`
    throw new Error(err)
  }
  return parsed as T
}

/** 构造用于头像预览的受认证相对 URL。 */
export function tavernCardAvatarUrl(cardId: string): string {
  return `./api/tavern/cards/${encodeURIComponent(cardId)}/avatar`
}

/** 将经典 SillyTavern `.jsonl` 或 `.json` 文本解析为可用于 RPC 导入的楼层数组。 */
export function parseClassicChatClientText(rawText: string, formatHint: 'jsonl' | 'json'): readonly TavernImportMessageInput[] {
  const trimmed = rawText.trim()
  if (!trimmed) return []

  const toItem = (obj: Record<string, unknown>): TavernImportMessageInput | null => {
    const isUser = Boolean(obj['is_user'])
    const isSystem = Boolean(obj['is_system'])
    const role: 'user' | 'assistant' | 'system' = isUser ? 'user' : isSystem ? 'system' : 'assistant'
    const rawSwipes = Array.isArray(obj['swipes']) ? obj['swipes'].filter((s): s is string => typeof s === 'string') : []
    const text = typeof obj['mes'] === 'string' ? obj['mes'] : (rawSwipes[0] ?? '')
    const swipes = rawSwipes.length > 0 ? rawSwipes : (text ? [text] : [])
    if (!text && swipes.length === 0) return null
    // A swipe can be deleted after its id was written, so the recorded index may
    // point past the end. Keeping it would import a cursor that addresses no
    // swipe; clamping lands on the last one that exists.
    const rawIndex = typeof obj['swipe_id'] === 'number' && Number.isSafeInteger(obj['swipe_id'])
      ? obj['swipe_id']
      : 0
    const swipeIndex = Math.min(Math.max(0, rawIndex), swipes.length - 1)
    return {
      role,
      text: swipes[swipeIndex] ?? text,
      ...(typeof obj['name'] === 'string' ? { name: obj['name'] } : {}),
      ...(swipes.length > 0 ? { swipes, swipeIndex } : {}),
    }
  }

  if (formatHint === 'json' && trimmed.startsWith('[')) {
    const raw: unknown = JSON.parse(trimmed)
    const arr = Array.isArray(raw) ? raw : []
    return arr
      .filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x))
      .map(toItem)
      .filter((x): x is TavernImportMessageInput => x !== null)
  }

  const lines = trimmed.split(/\r?\n/u).filter(line => line.trim() !== '')
  const out: TavernImportMessageInput[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line === undefined) continue
    const parsed: unknown = JSON.parse(line)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const rec = parsed as Record<string, unknown>
    // 首行可能是 SillyTavern chat header metadata (`chat_metadata` / `user_name` 且无 `mes`)
    if (i === 0 && typeof rec['mes'] !== 'string' && !Array.isArray(rec['swipes'])) continue
    const item = toItem(rec)
    if (item !== null) out.push(item)
  }
  return out
}

/** Custom property names this document has applied from a tavern theme. */
const appliedThemeVariables = new Set<string>()

/**
 * 将选中视觉主题的 CSS 变量与安全自定义样式注入当前文档根元素。
 *
 * Variables are tracked so switching themes removes the previous theme's custom
 * properties instead of leaving them layered on top of the new ones.
 */
export function applyTavernThemeToDocument(theme: TavernThemeRecord): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  for (const key of appliedThemeVariables) {
    if (!Object.hasOwn(theme.variables, key)) root.style.removeProperty(key)
  }
  appliedThemeVariables.clear()
  for (const [key, value] of Object.entries(theme.variables)) {
    if (key.startsWith('--')) {
      root.style.setProperty(key, value)
      appliedThemeVariables.add(key)
    }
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

/** `/api/tavern/*` 浏览器客户端 API 合集。 */
export const tavernApi = {
  listCards: async (): Promise<TavernCardSummary[]> =>
    (await apiRequest<{ cards: TavernCardSummary[] }>('api/tavern/cards')).cards,
  getCard: async (cardId: string): Promise<TavernCardRecord> =>
    (await apiRequest<{ card: TavernCardRecord }>(`api/tavern/cards/${encodeURIComponent(cardId)}`)).card,
  importCardBinary: async (bytes: Uint8Array, filename: string): Promise<TavernCardRecord> => {
    const bodyCopy = new Uint8Array(bytes.byteLength)
    bodyCopy.set(bytes)
    const blob = new Blob([bodyCopy.buffer], { type: 'application/octet-stream' })
    return (await apiRequest<{ card: TavernCardRecord }>(
      `api/tavern/cards/import?filename=${encodeURIComponent(filename)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: blob,
      },
    )).card
  },
  deleteCard: async (cardId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(`api/tavern/cards/${encodeURIComponent(cardId)}`, { method: 'DELETE' })).deleted,
  restoreCard: async (cardId: string): Promise<TavernCardRecord> =>
    (await apiRequest<{ card: TavernCardRecord }>(`api/tavern/cards/${encodeURIComponent(cardId)}/restore`, {
      method: 'POST',
      body: '{}',
    })).card,

  listPresets: async (): Promise<TavernPreset[]> =>
    (await apiRequest<{ presets: TavernPreset[] }>('api/tavern/presets')).presets,
  upsertPreset: async (preset: Partial<TavernPreset> & { name: string }): Promise<TavernPreset> =>
    (await apiRequest<{ preset: TavernPreset }>('api/tavern/presets', { method: 'POST', body: JSON.stringify(preset) })).preset,
  deletePreset: async (presetId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(`api/tavern/presets/${encodeURIComponent(presetId)}`, { method: 'DELETE' })).deleted,

  listWorldBooks: async (): Promise<TavernWorldInfoBook[]> =>
    (await apiRequest<{ books: TavernWorldInfoBook[] }>('api/tavern/worldbooks')).books,
  upsertWorldBook: async (book: Partial<TavernWorldInfoBook> & { name: string }): Promise<TavernWorldInfoBook> =>
    (await apiRequest<{ book: TavernWorldInfoBook }>('api/tavern/worldbooks', { method: 'POST', body: JSON.stringify(book) })).book,
  deleteWorldBook: async (bookId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(`api/tavern/worldbooks/${encodeURIComponent(bookId)}`, { method: 'DELETE' })).deleted,

  listRegexRules: async (cardId?: string): Promise<TavernRegexRule[]> =>
    (await apiRequest<{ rules: TavernRegexRule[] }>(cardId ? `api/tavern/regex?cardId=${encodeURIComponent(cardId)}` : 'api/tavern/regex')).rules,
  upsertRegexRule: async (rule: Partial<TavernRegexRule> & { scriptName: string; findRegex: string }): Promise<TavernRegexRule> =>
    (await apiRequest<{ rule: TavernRegexRule }>('api/tavern/regex', { method: 'POST', body: JSON.stringify(rule) })).rule,
  deleteRegexRule: async (ruleId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(`api/tavern/regex/${encodeURIComponent(ruleId)}`, { method: 'DELETE' })).deleted,

  listThemes: async (): Promise<TavernThemeRecord[]> =>
    (await apiRequest<{ themes: TavernThemeRecord[] }>('api/tavern/themes')).themes,
  upsertTheme: async (theme: Partial<TavernThemeRecord> & { name: string }): Promise<TavernThemeRecord> =>
    (await apiRequest<{ theme: TavernThemeRecord }>('api/tavern/themes', { method: 'POST', body: JSON.stringify(theme) })).theme,

  listQuickReplies: async (): Promise<TavernQuickReply[]> =>
    (await apiRequest<{ quickReplies: TavernQuickReply[] }>('api/tavern/quick-replies')).quickReplies,
  upsertQuickReply: async (quickReply: Partial<TavernQuickReply> & { label: string; message: string }): Promise<TavernQuickReply> =>
    (await apiRequest<{ quickReply: TavernQuickReply }>('api/tavern/quick-replies', { method: 'POST', body: JSON.stringify(quickReply) })).quickReply,
  deleteQuickReply: async (id: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(`api/tavern/quick-replies/${encodeURIComponent(id)}`, { method: 'DELETE' })).deleted,

  listScripts: async (): Promise<TavernScriptRecord[]> =>
    (await apiRequest<{ scripts: TavernScriptRecord[] }>('api/tavern/scripts')).scripts,
  importScript: async (input: { title: string; rawText: string; boundCardId?: string }): Promise<TavernScriptRecord> =>
    (await apiRequest<{ script: TavernScriptRecord }>('api/tavern/scripts', { method: 'POST', body: JSON.stringify(input) })).script,
  updateScriptCursor: async (scriptId: string, cursorIndex: number): Promise<TavernScriptRecord> =>
    (await apiRequest<{ script: TavernScriptRecord }>(`api/tavern/scripts/${encodeURIComponent(scriptId)}/cursor`, {
      method: 'POST',
      body: JSON.stringify({ cursorIndex }),
    })).script,

  getUserProfile: async (): Promise<TavernUserProfile> =>
    (await apiRequest<{ profile: TavernUserProfile }>('api/tavern/profile')).profile,
  updateUserProfile: async (patch: Partial<TavernUserProfile>): Promise<TavernUserProfile> =>
    (await apiRequest<{ profile: TavernUserProfile }>('api/tavern/profile', { method: 'POST', body: JSON.stringify(patch) })).profile,
  freezeSessionProfile: async (sessionId: string, enabled?: boolean): Promise<TavernSessionProfileSnapshot> =>
    (await apiRequest<{ snapshot: TavernSessionProfileSnapshot }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/profile/freeze`, {
      method: 'POST',
      body: JSON.stringify(enabled === undefined ? {} : { enabled }),
    })).snapshot,

  getMvu: async (sessionId: string): Promise<TavernSessionMvuProjection> =>
    apiRequest<TavernSessionMvuProjection>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/mvu`),
  commitMvuScript: async (sessionId: string, script: string): Promise<{ variables: TavernVarMap; summary: string }> =>
    apiRequest<{ variables: TavernVarMap; summary: string }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/mvu`, {
      method: 'POST',
      body: JSON.stringify({ script }),
    }),

  listMemories: async (sessionId: string): Promise<TavernMemoryEntry[]> =>
    (await apiRequest<{ memories: TavernMemoryEntry[] }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/memories`)).memories,
  upsertMemory: async (sessionId: string, entry: { id?: string; kind: 'summary' | 'pinned' | 'note'; title: string; content: string; pinned?: boolean }): Promise<TavernMemoryEntry> =>
    (await apiRequest<{ memory: TavernMemoryEntry }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/memories`, {
      method: 'POST',
      body: JSON.stringify(entry),
    })).memory,
  deleteMemory: async (sessionId: string, memoryId: string): Promise<boolean> =>
    (await apiRequest<{ deleted: boolean }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/memories/${encodeURIComponent(memoryId)}`, { method: 'DELETE' })).deleted,

  listCast: async (sessionId: string): Promise<TavernCastMember[]> =>
    (await apiRequest<{ cast: TavernCastMember[] }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/cast`)).cast,
  upsertCast: async (sessionId: string, member: Partial<TavernCastMember> & { name: string }): Promise<TavernCastMember> =>
    (await apiRequest<{ member: TavernCastMember }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/cast`, {
      method: 'POST',
      body: JSON.stringify(member),
    })).member,

  executeSlash: async (command: string, sessionId?: string): Promise<TavernSlashResult> =>
    (await apiRequest<{ result: TavernSlashResult }>('api/tavern/slash', {
      method: 'POST',
      body: JSON.stringify({ command, ...(sessionId ? { sessionId } : {}) }),
    })).result,

  getGuides: async (sessionId: string): Promise<TavernSessionGuideItem[]> =>
    (await apiRequest<{ guides: TavernSessionGuideItem[] }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/guide`)).guides,
  saveGuides: async (sessionId: string, guides: readonly TavernSessionGuideItem[]): Promise<TavernSessionGuideItem[]> =>
    (await apiRequest<{ guides: TavernSessionGuideItem[] }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/guide`, {
      method: 'PUT',
      body: JSON.stringify({ guides }),
    })).guides,
  getPlayerName: async (sessionId: string): Promise<string> =>
    (await apiRequest<{ userName: string }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/player-name`)).userName,
  setPlayerName: async (sessionId: string, userName: string): Promise<string> =>
    (await apiRequest<{ userName: string }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/player-name`, {
      method: 'PATCH',
      body: JSON.stringify({ userName }),
    })).userName,
  getBackground: async (sessionId: string): Promise<TavernBackgroundView> =>
    apiRequest<TavernBackgroundView>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/background`),
  generateCandidates: async (sessionId: string, guidance?: string): Promise<TavernCandidateItem[]> =>
    (await apiRequest<{ candidates: TavernCandidateItem[] }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/candidates`, {
      method: 'POST',
      body: JSON.stringify(guidance ? { guidance } : {}),
    })).candidates,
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
    readonly backgroundModel?: { readonly provider: string; readonly model: string } | null
  }): Promise<TavernSessionSettings> =>
    (await apiRequest<{ settings: TavernSessionSettings }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/settings`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })).settings,
  exportStory: async (sessionId: string): Promise<{ filename: string; markdown: string }> =>
    apiRequest<{ filename: string; markdown: string }>(`api/tavern/sessions/${encodeURIComponent(sessionId)}/export-story`),

  runAiAssist: async (task: 'summarize' | 'cast', input: string): Promise<string> =>
    (await apiRequest<{ text: string }>('api/tavern/ai/assist', {
      method: 'POST',
      body: JSON.stringify({ task, input }),
    })).text,

  listScenarios: async (): Promise<TavernScenarioProfile[]> =>
    (await apiRequest<{ scenarios: TavernScenarioProfile[] }>('api/tavern/scenarios')).scenarios,
  getScenario: async (workspaceId: string): Promise<TavernScenarioProfile> =>
    (await apiRequest<{ scenario: TavernScenarioProfile }>(`api/tavern/scenarios/${encodeURIComponent(workspaceId)}`)).scenario,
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
}
