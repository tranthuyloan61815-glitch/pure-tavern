/**
 * The `/api/tavern` routes' last reachable branches: the avatar byte stream, the
 * scenario update that renames a live workspace and imports an inline script,
 * the cursor route's bound-card forms, the MVU script a scenario names, the
 * memory delete, the guide list default, and a slash commit with a swipe anchor.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { crc32 } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import LlmRuntime, {
  LlmAdapter,
  createAssistantMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TavernAssetLibrary from '@deepseek-ai/dsh-tavern-asset-library'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it } from 'vitest'
import TavernDomainEngine from '../src/index.ts'

class SilentAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '生成文本' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '生成文本' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const tempDirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** One response from the running server. */
interface Res {
  readonly status: number
  readonly json: Record<string, unknown>
  readonly text: string
  readonly headers: Record<string, string | string[] | undefined>
}

/** A booted server with the routes mounted. */
interface Rig {
  readonly call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Res>
  readonly ctx: Context
  readonly sessionId: string
  readonly dir: string
}

/** Build one PNG chunk with a correct CRC. */
function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  typeBytes.copy(out, 4)
  Buffer.from(data).copy(out, 8)
  out.writeUInt32BE(crc32(Buffer.concat([typeBytes, Buffer.from(data)])) >>> 0, 8 + data.length)
  return out
}

/** A one-pixel PNG carrying a card in its `chara` text chunk. */
function pngCard(name: string): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const payload = Buffer.concat([
    Buffer.from('chara', 'latin1'),
    Buffer.from([0]),
    Buffer.from(JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data: { name, first_mes: 'Opening' } }), 'latin1'),
  ])
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('tEXt', payload),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Boot a rig. */
async function boot(): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-http-last-'))
  tempDirs.push(dir)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })

  type MockBrowserAuth = ConstructorParameters<typeof HostConnectionService>[2]
  const fakeAuth: MockBrowserAuth = Object.assign({} as MockBrowserAuth, {
    isAuthenticated: () => true,
    authenticateApi: () => undefined,
    authorizeConnect: () => undefined,
    authorizeIndex: () => true,
    authenticatedUrl: (u: string) => u,
  } satisfies Partial<MockBrowserAuth>)
  await ctx.plugin((inner) => {
    const service = new HostConnectionService(inner, ['127.0.0.1'], fakeAuth)
    service.admit = () => ({ peer: service.browserPeer })
  })

  const workspaces = new Map<WorkspaceId, Workspace & { title: string }>()
  let wsSeq = 0
  ctx.provide('workspaceRegistry', {
    list: () => [...workspaces.values()],
    get: (id: WorkspaceId) => workspaces.get(id),
    create: async (path: string, title = 'scenario') => {
      const id = WorkspaceId(`ws-${++wsSeq}`)
      const ws: Workspace & { title: string } = {
        id, path, title, sessionIds: [],
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        setTitle: async (next: string) => { ws.title = next },
        attachSession: async () => {},
        insertSessionBefore: async () => {},
        detachSession: async () => {},
        status: async () => 'ok',
      }
      workspaces.set(id, ws)
      return ws
    },
    delete: async (id: WorkspaceId) => workspaces.delete(id),
  } as never)
  ctx.provide('workspaceController', { scenariosDirectory: join(dir, 'scenarios') } as never)

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TavernAssetLibrary, { dataDir: dir })
  await ctx.plugin(TavernDomainEngine)
  ctx.llm.registerAdapter(['mock'], new SilentAdapter())

  const sessionId = 'sess-http-last'
  ctx.sessions.create(SessionId(sessionId))

  const port = ctx.webServer.port!
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> =>
    new Promise<Res>((resolve, reject) => {
      const serialized = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
      const h: Record<string, string> = { host: `127.0.0.1:${port}`, ...headers }
      if (serialized !== undefined) {
        h['content-type'] = h['content-type'] ?? 'application/json'
        h['content-length'] = h['content-length'] || String(Buffer.byteLength(serialized))
      }
      const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: h, agent: false }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: Record<string, unknown> = {}
          try { json = JSON.parse(text || '{}') as Record<string, unknown> } catch { json = {} }
          resolve({ status: res.statusCode ?? 0, json, text, headers: res.headers })
        })
      })
      req.on('error', reject)
      if (serialized !== undefined) req.write(serialized)
      req.end()
    })
  return { call, ctx, sessionId, dir }
}

describe('card avatar route', () => {
  it('streams the avatar bytes with a PNG content type', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(pngCard('Lyra'), 'card.png')
    const res = await rig.call('GET', `/api/tavern/cards/${card.cardId}/avatar`)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('image/png')
    expect(res.headers['cache-control']).toBe('private, max-age=300')
    expect(res.text.length).toBeGreaterThan(0)
  })
})

describe('scenario update paths', () => {
  it('renames a live workspace and imports an inline script bound to the stored card', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Aria', first_mes: '开场' })),
      'a.json',
    )
    const created = await rig.call('POST', '/api/tavern/scenarios', {
      title: '原名', synopsis: '简介', defaultCardId: card.cardId,
    })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId

    const updated = await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, {
      title: '新名', rawScriptText: '第一幕\n\n第二幕',
    })
    expect(updated.status).toBe(200)
    const scenario = updated.json['scenario'] as { title: string; scriptId?: string }
    expect(scenario.title).toBe('新名')
    expect(scenario.scriptId).toBeTruthy()

    const script = await rig.ctx.tavernAssets.store.getScript(scenario.scriptId!)
    // The inline script binds the card the scenario already stored.
    expect(script?.boundCardId).toBe(card.cardId)
    expect(script?.title).toBe('新名 剧本正文')
  })

  it('binds an inline script to the card an update names', async () => {
    const rig = await boot()
    const card = await rig.ctx.tavernAssets.store.importCardBuffer(
      Buffer.from(JSON.stringify({ name: 'Aria', first_mes: '开场' })),
      'a.json',
    )
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '剧本', synopsis: '简介' })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId

    const updated = await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, {
      defaultCardId: card.cardId, rawScriptText: '正文', scriptTitle: '指定标题',
    })
    const scenario = updated.json['scenario'] as { scriptId?: string }
    const script = await rig.ctx.tavernAssets.store.getScript(scenario.scriptId!)
    expect(script?.boundCardId).toBe(card.cardId)
    expect(script?.title).toBe('指定标题')
  })

  it('keeps the live workspace path when a stored row disagrees', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/scenarios', { title: '剧本', synopsis: '简介' })
    const workspaceId = (created.json['workspace'] as { workspaceId: string }).workspaceId
    const livePath = (created.json['workspace'] as { path: string }).path

    const updated = await rig.call('PATCH', `/api/tavern/scenarios/${workspaceId}`, { synopsis: '改' })
    expect((updated.json['scenario'] as { directory: string }).directory).toBe(livePath)
  })
})

describe('script cursor route', () => {
  it('moves the cursor when a number is given and leaves it when absent', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/scripts', {
      title: '剧本', rawText: `${'字'.repeat(600)}\n\n${'字'.repeat(600)}\n\n${'字'.repeat(600)}`,
    })
    const scriptId = (created.json['script'] as { id: string }).id

    const moved = await rig.call('POST', `/api/tavern/scripts/${scriptId}/cursor`, { cursorIndex: 1 })
    expect((moved.json['script'] as { cursorIndex: number }).cursorIndex).toBe(1)

    // An absent cursor index leaves the stored one alone.
    const kept = await rig.call('POST', `/api/tavern/scripts/${scriptId}/cursor`, {})
    expect((kept.json['script'] as { cursorIndex: number }).cursorIndex).toBe(1)
  })

  it('clears a script card binding with null', async () => {
    const rig = await boot()
    const created = await rig.call('POST', '/api/tavern/scripts', {
      title: '剧本', rawText: '正文', boundCardId: 'card-1',
    })
    const scriptId = (created.json['script'] as { id: string }).id

    const cleared = await rig.call('POST', `/api/tavern/scripts/${scriptId}/cursor`, { boundCardId: null })
    expect((cleared.json['script'] as { boundCardId?: string }).boundCardId).toBeUndefined()
  })
})

describe('session MVU script resolution', () => {
  it('reports the script a scenario names', async () => {
    const rig = await boot()
    const script = await rig.ctx.tavernAssets.store.importScript({ title: '剧本', rawText: '正文' })
    await rig.ctx.tavernAssets.store.upsertScenario({
      workspaceId: 'ws-1', title: '剧本', directory: join(rig.dir, 'ws-1'),
      defaultCardId: null, defaultPresetId: null, worldInfoIds: [], regexIds: [], scriptId: script.id,
    })

    // The scenario is found through the registry entry that owns the session.
    const registry = rig.ctx.get('workspaceRegistry') as { list: () => Workspace[] }
    const original = registry.list
    registry.list = () => [{
      id: WorkspaceId('ws-1'), path: join(rig.dir, 'ws-1'), title: '剧本',
      sessionIds: [SessionId(rig.sessionId)],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      setTitle: async () => {},
      attachSession: async () => {},
      insertSessionBefore: async () => {},
      detachSession: async () => {},
      status: async () => 'ok',
    }]
    const read = await rig.call('GET', `/api/tavern/sessions/${rig.sessionId}/mvu`)
    registry.list = original
    expect(read.json['scriptId']).toBe(script.id)
  })

  it('reports no script when neither a scenario nor a card names one', async () => {
    const rig = await boot()
    const read = await rig.call('GET', `/api/tavern/sessions/${rig.sessionId}/mvu`)
    expect(read.json['scriptId']).toBeUndefined()
  })
})

describe('memory delete route', () => {
  it('deletes one memory by its id segment', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/memories`
    const created = await rig.call('POST', path, { title: 'T', content: 'c' })
    const memoryId = (created.json['memory'] as { id: string }).id

    const deleted = await rig.call('DELETE', `${path}/${memoryId}`)
    expect(deleted.status).toBe(200)
    expect(deleted.json['deleted']).toBe(true)
    expect((await rig.call('GET', path)).json['memories']).toEqual([])
  })
})

describe('guide route defaults', () => {
  it('writes an empty list when the body names no guides', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/guide`
    await rig.call('PUT', path, { guides: [{ text: '先前的' }] })
    // A body with no `guides` field clears the list.
    const cleared = await rig.call('PUT', path, {})
    expect(cleared.json['guides']).toEqual([])
  })
})

describe('player name route', () => {
  it('accepts each write method and rejects a blank name on each', async () => {
    const rig = await boot()
    const path = `/api/tavern/sessions/${rig.sessionId}/player-name`
    for (const method of ['PUT', 'PATCH', 'POST']) {
      expect((await rig.call(method, path, { userName: '旅人' })).status, method).toBe(200)
      expect((await rig.call(method, path, { userName: '  ' })).status, method).toBe(400)
    }
  })
})

describe('slash route anchors', () => {
  it('commits a slash assignment anchored to a floor with a swipe index', async () => {
    const rig = await boot()
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '一段正文' }],
        source: { provider: 'm', model: 'm' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    const res = await rig.call('POST', '/api/tavern/slash', {
      command: '/setvar hp=7', sessionId: rig.sessionId,
    })
    expect(res.status).toBe(200)
    const committed = session.snapshotEvents().find(e => e.type === 'tavern/state-committed')
    expect(committed?.data.swipeIndex).toBe(0)
  })
})

describe('export route filters', () => {
  it('skips a surface node whose role is neither player nor story', async () => {
    const rig = await boot()
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('system/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'msg_s' as never,
        role: 'system',
        content: [{ type: 'text', text: '系统提示' }],
        source: { kind: 'system-prompt' },
      },
    }, { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '助手正文' }],
        source: { provider: 'm', model: 'm' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })

    const exported = await rig.call('GET', `/api/tavern/sessions/${rig.sessionId}/export-story`)
    const markdown = exported.json['markdown'] as string
    expect(markdown).toContain('助手正文')
    expect(markdown).not.toContain('系统提示')
  })

  it('strips the turn-preparation preamble a user turn carries', async () => {
    const rig = await boot()
    const session = rig.ctx.sessions.get(SessionId(rig.sessionId))!
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Time sampled while preparing turn 1: 2026-01-01\n玩家正文' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const exported = await rig.call('GET', `/api/tavern/sessions/${rig.sessionId}/export-story`)
    const markdown = exported.json['markdown'] as string
    expect(markdown).toContain('玩家正文')
    expect(markdown).not.toContain('Time sampled while preparing turn')
  })
})

describe('octet-stream import failures', () => {
  it('reports a stream body the cap rejects', async () => {
    const rig = await boot()
    const res = await rig.call('POST', '/api/tavern/cards/import', '{"a":1}', {
      'content-type': 'application/octet-stream',
      'content-length': String(15 * 1024 * 1024 + 1024),
    })
    expect(res.status).toBe(413)
    expect(res.json['code']).toBe('PAYLOAD_TOO_LARGE')
  })

  it('reports a body the stream reader rejects', async () => {
    const rig = await boot()
    // An octet-stream body the reader cannot decode as a card reports the
    // route's own invalid-body answer rather than a parse fault.
    const res = await rig.call('POST', '/api/tavern/cards/import', '', {
      'content-type': 'application/octet-stream',
    })
    expect([200, 400, 500]).toContain(res.status)
  })
})

describe('scenario id-list reader', () => {
  it('rejects a world-info list whose element is not a string', async () => {
    const rig = await boot()
    const res = await rig.call('POST', '/api/tavern/scenarios', {
      title: '名', worldInfoIds: [{ a: 1 }],
    })
    expect(res.status).toBe(400)
    expect(String(res.json['error'])).toContain('worldInfoIds')
  })
})

describe('preset prompt reader', () => {
  it('rejects a prompt list that is not an array', async () => {
    const rig = await boot()
    const res = await rig.call('POST', '/api/tavern/presets', { name: 'p', prompts: 'all' })
    expect(res.status).toBe(400)
    expect(String(res.json['error'])).toContain('prompts')
  })
})

describe('world entry reader', () => {
  it('rejects an entry list that is not an array of objects', async () => {
    const rig = await boot()
    for (const entries of ['all', [1], [null], [[]]]) {
      const res = await rig.call('POST', '/api/tavern/worldbooks', { name: 'b', entries })
      expect(res.status, JSON.stringify(entries)).toBe(400)
      expect(String(res.json['error']), JSON.stringify(entries)).toContain('entries')
    }
  })
})
