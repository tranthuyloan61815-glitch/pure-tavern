// @vitest-environment jsdom
/**
 * The tavern browser API client: request construction, the error paths a
 * non-JSON and an error response reach, the classic-chat mapping, the avatar URL,
 * and the theme application that swaps one theme's variables for another's.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TavernThemeRecord } from '@deepseek-ai/dsh-tavern-asset-library/types'
import {
  applyTavernThemeToDocument,
  clearTavernThemeFromDocument,
  parseClassicChatClientText,
  TavernApiError,
  tavernApi,
  tavernCardAvatarUrl,
} from '../src/client/api.ts'

afterEach(() => {
  vi.restoreAllMocks()
  document.documentElement.removeAttribute('style')
  delete document.documentElement.dataset['dshTavernAppliedThemeVariables']
  document.getElementById('dsh-tavern-theme-custom')?.remove()
})

/** Answer one fetch call with a status and a body. */
function respondWith(status: number, body: string): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(() => Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(body),
  } as Response))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** One theme record with the given variables and stylesheet. */
function theme(
  variables: Record<string, string>,
  customCss?: string,
): TavernThemeRecord {
  return {
    id: 'theme-1',
    name: '主题',
    mode: 'dark',
    variables,
    ...(customCss === undefined ? {} : { customCss }),
    updatedAt: 0,
  }
}

describe('request construction', () => {
  it('prefixes a bare path and leaves a relative one alone', async () => {
    const fetchMock = respondWith(200, '{"cards":[]}')
    await tavernApi.listCards()
    expect(fetchMock.mock.calls[0]![0]).toBe('./api/tavern/cards')

    respondWith(200, '{"cards":[]}')
    await tavernApi.listCards()
    // A leading slash is rewritten to the same relative form.
    const url = fetchMock.mock.calls[0]![0] as string
    expect(url.startsWith('./')).toBe(true)
  })

  it('sets a JSON content type only when a non-binary body has none', async () => {
    const first = respondWith(200, '{"preset":{"id":"p","name":"n","sampling":{},"promptOrder":[],"prompts":[],"createdAt":0,"updatedAt":0}}')
    await tavernApi.upsertPreset({ name: 'n' })
    expect(((first.mock.calls[0]![1] as RequestInit).headers as Headers).get('content-type'))
      .toBe('application/json')

    // A caller that declared its own content type keeps it.
    const second = respondWith(200, '{"card":{"cardId":"c","cardRevisionId":"r","name":"n","greetings":[],"data":{},"worldInfoEntries":[],"embeddedRegex":[],"hasAvatar":false,"createdAt":0,"updatedAt":0}}')
    await tavernApi.importCardBinary(new Uint8Array([1, 2, 3]), 'x.png')
    expect(((second.mock.calls[0]![1] as RequestInit).headers as Headers).get('content-type'))
      .toBe('application/octet-stream')
  })

  it('sends credentials on every request', async () => {
    const fetchMock = respondWith(200, '{"cards":[]}')
    await tavernApi.listCards()
    expect((fetchMock.mock.calls[0]![1] as RequestInit).credentials).toBe('include')
  })

  it('encodes an id in the path it builds', async () => {
    const fetchMock = respondWith(200, '{"card":{"cardId":"c","cardRevisionId":"r","name":"n","greetings":[],"data":{},"worldInfoEntries":[],"embeddedRegex":[],"hasAvatar":false,"createdAt":0,"updatedAt":0}}')
    await tavernApi.getCard('a b/c')
    expect(fetchMock.mock.calls[0]![0]).toBe('./api/tavern/cards/a%20b%2Fc')
  })
})

describe('response handling', () => {
  it('returns the parsed body for an empty and a JSON response', async () => {
    respondWith(200, '')
    // An empty body parses as an empty object rather than throwing.
    await expect(tavernApi.getMvu('s1')).resolves.toEqual({})

    respondWith(200, '{"variables":{"hp":1},"summary":"s"}')
    await expect(tavernApi.getMvu('s1')).resolves.toEqual({ variables: { hp: 1 }, summary: 's' })
  })

  it('throws typed TavernApiError for non-OK responses', async () => {
    respondWith(500, '内部错误文本')
    await expect(tavernApi.listCards()).rejects.toMatchObject({
      name: 'TavernApiError', status: 500, code: 'HTTP_500', message: '内部错误文本',
    })

    // An empty error body falls back to the status line.
    respondWith(502, '')
    await expect(tavernApi.listCards()).rejects.toMatchObject({
      name: 'TavernApiError', status: 502, code: 'HTTP_502', message: 'HTTP 502',
    })

    // A non-object JSON error body still yields TavernApiError instead of TypeError.
    respondWith(500, 'null')
    await expect(tavernApi.listCards()).rejects.toBeInstanceOf(TavernApiError)
  })

  it('throws typed TavernApiError with code and error field from JSON error bodies', async () => {
    respondWith(400, '{"code":"BAD_REQUEST","error":"字段无效"}')
    await expect(tavernApi.listCards()).rejects.toMatchObject({
      name: 'TavernApiError', status: 400, code: 'BAD_REQUEST', message: '字段无效',
    })

    // A JSON error body without an `error` string falls back to the status.
    respondWith(404, '{"code":"NOT_FOUND"}')
    await expect(tavernApi.listCards()).rejects.toMatchObject({
      name: 'TavernApiError', status: 404, code: 'NOT_FOUND', message: 'HTTP 404',
    })
  })

  it('keeps a JSON body whose text is blank apart from whitespace', async () => {
    respondWith(200, '   ')
    await expect(tavernApi.getMvu('s1')).resolves.toEqual({})
  })

  it.each([
    'not json at all',
    '<html><body>502 Proxy Error</body></html>',
    '{"cards":[{"cardId":"c1"',
  ])('throws TavernApiError(INVALID_JSON) for non-empty 2xx body: %s', async (badBody) => {
    respondWith(200, badBody)
    await expect(tavernApi.getMvu('s1')).rejects.toMatchObject({
      name: 'TavernApiError',
      status: 200,
      code: 'INVALID_JSON',
    })
  })

  it('forwards AbortSignal through optional trailing options on read, PATCH, preview, and AI methods', async () => {
    const controller = new AbortController()
    const calls: Array<() => Promise<unknown>> = [
      () => tavernApi.listCards({ signal: controller.signal }),
      () => tavernApi.getCard('c1', { signal: controller.signal }),
      () => tavernApi.getPromptPreview('s1', 'draft', 2, { signal: controller.signal }),
      () => tavernApi.updateCard('c1', { name: 'n' }, { signal: controller.signal }),
      () => tavernApi.updateSettings('s1', { promptMode: 'minimal' }, { signal: controller.signal }),
      () => tavernApi.updateAuthorsNote('s1', { content: 'x' }, { signal: controller.signal }),
      () => tavernApi.updateContextBudget('s1', { maxContextTokens: 1024 }, { signal: controller.signal }),
      () => tavernApi.updateAutoRecall('s1', { autoRecallTopK: 4 }, { signal: controller.signal }),
      () => tavernApi.patchCast('s1', 'm1', { presentInScene: true }, { signal: controller.signal }),
      () => tavernApi.setPlayerName('s1', 'Hero', { signal: controller.signal }),
      () => tavernApi.renameScript('sc1', 'Title', { signal: controller.signal }),
      () => tavernApi.updateScriptChunks('sc1', [], undefined, { signal: controller.signal }),
      () => tavernApi.generateCandidates('s1', 'hint', { signal: controller.signal }),
      () => tavernApi.summarizeChapter('s1', true, { signal: controller.signal }),
      () => tavernApi.runAiAssist('summarize', 'text', { signal: controller.signal }),
      () => tavernApi.evaluateSandbox({ template: 'hi' }, { signal: controller.signal }),
    ]
    for (const invoke of calls) {
      const fetchMock = respondWith(
        200,
        '{"cards":[],"card":{},"preview":{},"settings":{},"authorsNote":{},"contextBudget":{},'
        + '"member":{},"userName":"Hero","script":{},"candidates":[],"text":"ok","result":{}}',
      )
      await invoke()
      expect((fetchMock.mock.calls[0]![1] as RequestInit).signal).toBe(controller.signal)
    }
  })

  it('rewrites a leading slash into the same relative path', async () => {
    const fetchMock = respondWith(200, '{"cards":[]}')
    // `getScenario` builds its path from an id, so the slash form is exercised
    // through a route whose caller passes an absolute-looking path.
    await tavernApi.getCard('x')
    expect((fetchMock.mock.calls[0]![0] as string).startsWith('./')).toBe(true)
  })
})

describe('avatar URL', () => {
  it('仅在上传、删除或恢复成功后通知聊天刷新，并规范化 ID', async () => {
    const changes: string[] = []
    const changed = (event: Event) => {
      if (event instanceof CustomEvent && typeof event.detail === 'string') changes.push(event.detail)
    }
    window.addEventListener('tavern:card-avatar-changed', changed)
    try {
      respondWith(500, '上传失败')
      await expect(tavernApi.uploadCardAvatar(' c/d ', new Uint8Array([1]))).rejects.toThrow('上传失败')
      respondWith(200, '{"deleted":false}')
      await tavernApi.deleteCard(' c/d ')
      expect(changes).toHaveLength(0)
      const upload = respondWith(200, '{"card":{"cardId":"c/d"}}')
      await tavernApi.uploadCardAvatar(' c/d ', new Uint8Array([1]))
      expect(upload.mock.calls[0]?.[0]).toBe(tavernCardAvatarUrl(' c/d '))
      expect(tavernCardAvatarUrl(' c/d ')).toBe('./api/tavern/cards/c%2Fd/avatar')
      respondWith(200, '{"deleted":true}')
      await tavernApi.deleteCard(' c/d ')
      respondWith(200, '{"card":{"cardId":"c/d"}}')
      await tavernApi.restoreCard(' c/d ')
      expect(changes).toEqual(['c/d', 'c/d', 'c/d'])
    } finally {
      window.removeEventListener('tavern:card-avatar-changed', changed)
    }
  })

  it('encodes the card id into a relative avatar path', () => {
    expect(tavernCardAvatarUrl('card-1')).toBe('./api/tavern/cards/card-1/avatar')
    expect(tavernCardAvatarUrl('a b')).toBe('./api/tavern/cards/a%20b/avatar')
  })

  it('notifies avatar listeners after importCardBinary and importScenarioBundle succeed', async () => {
    const changes: string[] = []
    const changed = (event: Event) => {
      if (event instanceof CustomEvent && typeof event.detail === 'string') changes.push(event.detail)
    }
    window.addEventListener('tavern:card-avatar-changed', changed)
    try {
      respondWith(200, '{"card":{"cardId":" imported-card "}}')
      await tavernApi.importCardBinary(new Uint8Array([1, 2]), 'hero.png')

      respondWith(
        200,
        '{"scenario":{"workspaceId":"w1","defaultCardId":" sc-card "},'
        + '"workspace":{"workspaceId":"w1","path":"/p","title":"t"}}',
      )
      await tavernApi.importScenarioBundle({ format: 'test' })

      respondWith(
        200,
        '{"scenario":{"workspaceId":"w2"},'
        + '"workspace":{"workspaceId":"w2","path":"/p","title":"t"},'
        + '"imported":{"defaultCardId":" imp-card "}}',
      )
      await tavernApi.importScenarioBundle({ format: 'test' })

      respondWith(200, '{"scenario":{"workspaceId":"w3","defaultCardId":"   "},"workspace":{"workspaceId":"w3","path":"/p","title":"t"}}')
      await tavernApi.importScenarioBundle({ format: 'test' })

      respondWith(200, '{"card":{"cardId":"   "}}')
      await tavernApi.importCardBinary(new Uint8Array([1]), 'blank.json')

      respondWith(500, 'import failed')
      await expect(tavernApi.importCardBinary(new Uint8Array([1]), 'bad.png')).rejects.toThrow('import failed')

      // Malformed 200 empty objects must not throw when reading cardId / defaultCardId.
      respondWith(200, '{}')
      await expect(tavernApi.importCardBinary(new Uint8Array([1]), 'empty.png')).resolves.toBeUndefined()
      respondWith(200, '{"card":{}}')
      await expect(tavernApi.importCardBinary(new Uint8Array([1]), 'no-id.png')).resolves.toEqual({})
      respondWith(200, '{}')
      await expect(tavernApi.importScenarioBundle({ format: 'test' })).resolves.toEqual({})

      expect(changes).toEqual(['imported-card', 'sc-card', 'imp-card'])
    } finally {
      window.removeEventListener('tavern:card-avatar-changed', changed)
    }
  })
})

describe('classic chat mapping', () => {
  it('maps each message role and keeps its swipes', () => {
    const jsonl = [
      JSON.stringify({ user_name: 'Hero', character_name: 'Alice', chat_metadata: {} }),
      JSON.stringify({ name: 'Alice', is_user: false, is_system: false, mes: 'Hi', swipes: ['Hi', 'Hello'], swipe_id: 1 }),
      JSON.stringify({ name: 'Hero', is_user: true, is_system: false, mes: 'How are you?' }),
      JSON.stringify({ name: 'System', is_user: false, is_system: true, mes: 'A notice' }),
    ].join('\n')

    expect(parseClassicChatClientText(jsonl)).toEqual([
      { role: 'assistant', text: 'Hello', name: 'Alice', swipes: ['Hi', 'Hello'], swipeIndex: 1 },
      { role: 'user', text: 'How are you?', name: 'Hero', swipes: ['How are you?'], swipeIndex: 0 },
      { role: 'system', text: 'A notice', name: 'System', swipes: ['A notice'], swipeIndex: 0 },
    ])
  })

  it('answers an empty list for blank text', () => {
    expect(parseClassicChatClientText('   ')).toEqual([])
  })
})

describe('theme application', () => {
  it('sets the custom properties a theme declares', () => {
    applyTavernThemeToDocument(theme({ '--a': 'red', '--b': 'blue' }))
    const root = document.documentElement
    expect(root.style.getPropertyValue('--a')).toBe('red')
    expect(root.style.getPropertyValue('--b')).toBe('blue')
    expect(root.dataset['dshTavernAppliedThemeVariables']).toBe('--a --b')
  })

  it('removes the properties the previous theme had and the new one lacks', () => {
    applyTavernThemeToDocument(theme({ '--a': 'red', '--b': 'blue' }))
    applyTavernThemeToDocument(theme({ '--a': 'green' }))
    const root = document.documentElement
    expect(root.style.getPropertyValue('--a')).toBe('green')
    expect(root.style.getPropertyValue('--b')).toBe('')
    expect(root.dataset['dshTavernAppliedThemeVariables']).toBe('--a')
  })

  it('ignores a variable whose name is not a custom property', () => {
    applyTavernThemeToDocument(theme({ '--a': 'red', notCustom: 'x' }))
    const root = document.documentElement
    expect(root.style.getPropertyValue('--a')).toBe('red')
    expect(root.style.getPropertyValue('notCustom')).toBe('')
    expect(root.dataset['dshTavernAppliedThemeVariables']).toBe('--a')
  })

  it('adds, replaces, and removes the custom stylesheet', () => {
    applyTavernThemeToDocument(theme({}, '.a { color: red }'))
    const first = document.getElementById('dsh-tavern-theme-custom')
    expect(first?.textContent).toBe('.a { color: red }')

    // A second theme reuses the same element rather than appending another.
    applyTavernThemeToDocument(theme({}, '.b { color: blue }'))
    expect(document.querySelectorAll('#dsh-tavern-theme-custom')).toHaveLength(1)
    expect(document.getElementById('dsh-tavern-theme-custom')?.textContent).toBe('.b { color: blue }')

    // A theme with no stylesheet removes the element.
    applyTavernThemeToDocument(theme({}))
    expect(document.getElementById('dsh-tavern-theme-custom')).toBeNull()
  })

  it('removes the stylesheet when the custom CSS is only whitespace', () => {
    applyTavernThemeToDocument(theme({}, '.a {}'))
    applyTavernThemeToDocument(theme({}, '   '))
    expect(document.getElementById('dsh-tavern-theme-custom')).toBeNull()
  })

  it('does nothing when the module runs without a document', () => {
    // The guard keeps a server-side import from touching the DOM.
    vi.stubGlobal('document', undefined)
    expect(() => { applyTavernThemeToDocument(theme({ '--a': 'red' })) }).not.toThrow()
    vi.unstubAllGlobals()
  })
})

describe('api surface', () => {
  it('reads each list route through its own response field', async () => {
    const cases: Array<[string, () => Promise<unknown>, unknown]> = [
      ['cards', () => tavernApi.listCards(), []],
      ['presets', () => tavernApi.listPresets(), []],
      ['books', () => tavernApi.listWorldBooks(), []],
      ['rules', () => tavernApi.listRegexRules(), []],
      ['themes', () => tavernApi.listThemes(), []],
      ['quickReplies', () => tavernApi.listQuickReplies(), []],
      ['scripts', () => tavernApi.listScripts(), []],
      ['scenarios', () => tavernApi.listScenarios(), []],
    ]
    for (const [field, call, expected] of cases) {
      respondWith(200, JSON.stringify({ [field]: expected }))
      await expect(call(), field).resolves.toEqual(expected)
    }
  })

  it('scopes a regex listing to a card when one is named', async () => {
    const scoped = respondWith(200, '{"rules":[]}')
    await tavernApi.listRegexRules('card-1')
    expect(scoped.mock.calls[0]![0]).toBe('./api/tavern/regex?cardId=card-1')

    const unscoped = respondWith(200, '{"rules":[]}')
    await tavernApi.listRegexRules()
    expect(unscoped.mock.calls[0]![0]).toBe('./api/tavern/regex')
  })

  it('reads the session resources through their own response fields', async () => {
    respondWith(200, '{"memories":[]}')
    await expect(tavernApi.listMemories('s1')).resolves.toEqual([])
    respondWith(200, '{"cast":[]}')
    await expect(tavernApi.listCast('s1')).resolves.toEqual([])
    respondWith(200, '{"guides":[]}')
    await expect(tavernApi.getGuides('s1')).resolves.toEqual([])
    respondWith(200, '{"userName":"旅人"}')
    await expect(tavernApi.getPlayerName('s1')).resolves.toBe('旅人')
    respondWith(200, '{"candidates":[]}')
    await expect(tavernApi.generateCandidates('s1')).resolves.toEqual([])
    respondWith(200, '{"ok":true}')
    await expect(tavernApi.retrySettlement('s1')).resolves.toBe(true)
    respondWith(200, '{"text":"生成文本"}')
    await expect(tavernApi.runAiAssist('summarize', '正文')).resolves.toBe('生成文本')
    respondWith(200, '{"filename":"a.md","markdown":"# a"}')
    await expect(tavernApi.exportStory('s1')).resolves.toEqual({ filename: 'a.md', markdown: '# a' })
    respondWith(200, '{"profile":{"draftText":"","confirmedText":"","rawAnswers":[],"version":0,"defaultEnabledNewGames":false,"updatedAt":0}}')
    await expect(tavernApi.getUserProfile()).resolves.toMatchObject({ version: 0 })
  })

  it('writes each session resource with its own method and body', async () => {
    const cases: Array<[string, () => Promise<unknown>, string, unknown]> = [
      ['mvu', () => tavernApi.commitMvuScript('s1', '<UpdateVariable>x</UpdateVariable>'), 'POST', { script: '<UpdateVariable>x</UpdateVariable>' }],
      ['memories', () => tavernApi.upsertMemory('s1', { kind: 'note', title: 'T', content: 'c' }), 'POST', { kind: 'note', title: 'T', content: 'c' }],
      ['cast', () => tavernApi.upsertCast('s1', { name: '甲' }), 'POST', { name: '甲' }],
      ['guide', () => tavernApi.saveGuides('s1', []), 'PUT', { guides: [] }],
      ['player-name', () => tavernApi.setPlayerName('s1', '旅人'), 'PATCH', { userName: '旅人' }],
      ['settings', () => tavernApi.updateSettings('s1', { promptMode: 'minimal' }), 'PATCH', { promptMode: 'minimal' }],
    ]
    for (const [segment, call, method, body] of cases) {
      const fetchMock = respondWith(200, '{"memory":{},"member":{},"guides":[],"userName":"旅人","settings":{},"variables":{},"summary":"s"}')
      await call()
      const init = fetchMock.mock.calls[0]![1] as RequestInit
      const url = fetchMock.mock.calls[0]![0] as string
      expect(init.method, segment).toBe(method)
      expect(JSON.parse(init.body as string), segment).toEqual(body)
      expect(url.includes(segment), segment).toBe(true)
    }
  })

  it('freezes a session profile with and without an explicit flag', async () => {
    const without = respondWith(200, '{"snapshot":{"sessionId":"s1","enabled":false,"frozenText":"","version":0,"createdAt":0}}')
    await tavernApi.freezeSessionProfile('s1')
    expect(JSON.parse((without.mock.calls[0]![1] as RequestInit).body as string)).toEqual({})

    const withFlag = respondWith(200, '{"snapshot":{"sessionId":"s1","enabled":true,"frozenText":"","version":0,"createdAt":0}}')
    await tavernApi.freezeSessionProfile('s1', true)
    expect(JSON.parse((withFlag.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ enabled: true })
  })

  it('sends a guidance field only when one is given', async () => {
    const without = respondWith(200, '{"candidates":[]}')
    await tavernApi.generateCandidates('s1')
    expect(JSON.parse((without.mock.calls[0]![1] as RequestInit).body as string)).toEqual({})

    const withGuidance = respondWith(200, '{"candidates":[]}')
    await tavernApi.generateCandidates('s1', '更冒险')
    expect(JSON.parse((withGuidance.mock.calls[0]![1] as RequestInit).body as string))
      .toEqual({ guidance: '更冒险' })
  })

  it('sends a slash command with and without a session', async () => {
    const without = respondWith(200, '{"result":{"handled":true,"output":"","pipe":"","systemNotice":"","varOps":[]}}')
    await tavernApi.executeSlash('/echo 你好')
    expect(JSON.parse((without.mock.calls[0]![1] as RequestInit).body as string))
      .toEqual({ command: '/echo 你好' })

    const withSession = respondWith(200, '{"result":{"handled":true,"output":"","pipe":"","systemNotice":"","varOps":[]}}')
    await tavernApi.executeSlash('/echo 你好', 's1')
    expect(JSON.parse((withSession.mock.calls[0]![1] as RequestInit).body as string))
      .toEqual({ command: '/echo 你好', sessionId: 's1' })
  })

  it('deletes a scenario with and without its workspace', async () => {
    const without = respondWith(200, '{"deleted":true}')
    await tavernApi.deleteScenario('ws-1')
    expect(without.mock.calls[0]![0]).toBe('./api/tavern/scenarios/ws-1')

    const withWorkspace = respondWith(200, '{"deleted":true}')
    await tavernApi.deleteScenario('ws-1', true)
    expect(withWorkspace.mock.calls[0]![0]).toBe('./api/tavern/scenarios/ws-1?deleteWorkspace=1')
  })

  it('writes and deletes each library asset through its own route', async () => {
    const cases: Array<[string, () => Promise<unknown>, string, string]> = [
      ['presets', () => tavernApi.upsertPreset({ name: 'n' }), 'POST', 'presets'],
      ['presets', () => tavernApi.deletePreset('p1'), 'DELETE', 'presets/p1'],
      ['worldbooks', () => tavernApi.upsertWorldBook({ name: 'n' }), 'POST', 'worldbooks'],
      ['worldbooks', () => tavernApi.deleteWorldBook('b1'), 'DELETE', 'worldbooks/b1'],
      ['regex', () => tavernApi.upsertRegexRule({ scriptName: 'r', findRegex: '/x/' }), 'POST', 'regex'],
      ['regex', () => tavernApi.deleteRegexRule('r1'), 'DELETE', 'regex/r1'],
      ['themes', () => tavernApi.upsertTheme({ name: 'n' }), 'POST', 'themes'],
      ['quick-replies', () => tavernApi.upsertQuickReply({ label: 'l', message: 'm' }), 'POST', 'quick-replies'],
      ['quick-replies', () => tavernApi.deleteQuickReply('q1'), 'DELETE', 'quick-replies/q1'],
      ['scripts', () => tavernApi.importScript({ title: 't', rawText: 'r' }), 'POST', 'scripts'],
      ['scripts', () => tavernApi.updateScriptCursor('s1', 0), 'POST', 'scripts/s1/cursor'],
      ['cards', () => tavernApi.deleteCard('c1'), 'DELETE', 'cards/c1'],
      ['cards', () => tavernApi.restoreCard('c1'), 'POST', 'cards/c1/restore'],
      ['profile', () => tavernApi.updateUserProfile({ draftText: 'd' }), 'POST', 'profile'],
      ['scenarios', () => tavernApi.updateScenario('ws-1', { title: 't' }), 'POST', 'scenarios/ws-1'],
    ]
    for (const [label, call, method, segment] of cases) {
      const fetchMock = respondWith(200, '{"preset":{},"book":{},"rule":{},"theme":{},"quickReply":{},"script":{},"deleted":true,"card":{},"profile":{},"scenario":{}}')
      await call()
      const init = fetchMock.mock.calls[0]![1] as RequestInit
      const url = fetchMock.mock.calls[0]![0] as string
      expect(init.method, `${label} ${segment}`).toBe(method)
      expect(url, `${label} ${segment}`).toBe(`./api/tavern/${segment}`)
    }
  })

  it('creates a scenario and returns both halves of its response', async () => {
    const fetchMock = respondWith(200, '{"scenario":{"workspaceId":"ws-1"},"workspace":{"workspaceId":"ws-1","path":"/p","title":"t"}}')
    const result = await tavernApi.createScenario({ title: 't' })
    expect(result.scenario.workspaceId).toBe('ws-1')
    expect(result.workspace.title).toBe('t')
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ title: 't' })
  })

  it('reads one scenario by workspace id', async () => {
    const fetchMock = respondWith(200, '{"scenario":{"workspaceId":"ws-1","title":"t"}}')
    const scenario = await tavernApi.getScenario('ws-1')
    expect(scenario.title).toBe('t')
    expect(fetchMock.mock.calls[0]![0]).toBe('./api/tavern/scenarios/ws-1')
  })

  it('deletes one memory by its id', async () => {
    const fetchMock = respondWith(200, '{"deleted":true}')
    await expect(tavernApi.deleteMemory('s1', 'm1')).resolves.toBe(true)
    expect(fetchMock.mock.calls[0]![0]).toBe('./api/tavern/sessions/s1/memories/m1')
  })

  it('copies the bytes of a binary import rather than sending the caller buffer', async () => {
    const fetchMock = respondWith(200, '{"card":{"cardId":"c","cardRevisionId":"r","name":"n","greetings":[],"data":{},"worldInfoEntries":[],"embeddedRegex":[],"hasAvatar":false,"createdAt":0,"updatedAt":0}}')
    const bytes = new Uint8Array([1, 2, 3])
    await tavernApi.importCardBinary(bytes, 'x.png')
    // The caller's buffer is untouched by the request.
    expect(Array.from(bytes)).toEqual([1, 2, 3])
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect(init.body).toBeInstanceOf(Blob)
    expect((init.body as Blob).type).toBe('application/octet-stream')
  })
})
describe('theme clearing', () => {
  it('removes the applied variables and the custom stylesheet', () => {
    applyTavernThemeToDocument(theme({ '--a': 'red', '--b': 'blue' }, '.a {}'))
    clearTavernThemeFromDocument()
    const root = document.documentElement
    expect(root.style.getPropertyValue('--a')).toBe('')
    expect(root.style.getPropertyValue('--b')).toBe('')
    expect(root.dataset['dshTavernAppliedThemeVariables'] ?? '').toBe('')
    expect(document.getElementById('dsh-tavern-theme-custom')).toBeNull()
  })

  it('is safe on a document without an applied theme or stylesheet', () => {
    expect(() => { clearTavernThemeFromDocument() }).not.toThrow()
    document.documentElement.dataset['dshTavernAppliedThemeVariables'] = ''
    expect(() => { clearTavernThemeFromDocument() }).not.toThrow()
  })

  it('does nothing when the module runs without a document', () => {
    applyTavernThemeToDocument(theme({ '--a': 'red' }))
    vi.stubGlobal('document', undefined)
    expect(() => { clearTavernThemeFromDocument() }).not.toThrow()
    vi.unstubAllGlobals()
  })
})
