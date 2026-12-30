import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TavernAssetStore } from '../src/library-store.ts'

const rawText = ['启程', '渡河', '过山', '入城'].map(title => title + '。'.repeat(500)).join('\n\n')

describe('分幕剧本的会话游标', () => {
  let dir: string
  let store: TavernAssetStore
  let id: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tavern-cursors-'))
    store = new TavernAssetStore(dir)
    id = (await store.importScript({ id: 'journey', title: '旅程', rawText, boundCardId: 'guide' })).id
  })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it('仅为甲保存第四幕，重开仓库后乙和全局剧本仍停在第一幕', async () => {
    const path = join(dir, 'scripts', `${id}.json`)
    const original = await readFile(path)
    expect(await store.getSessionScriptCursor('A', id)).toBeNull()
    expect(await store.setSessionScriptCursor('A', id, 3)).toBe(3)
    store = new TavernAssetStore(dir)
    expect(await store.getSessionScriptCursor('A', id)).toBe(3)
    expect(await store.getSessionScriptCursor('B', id)).toBeNull()
    expect(await store.resolveScriptForSession(id, 'A')).toMatchObject({ cursorIndex: 3 })
    expect(await store.resolveScriptForSession(id, 'B')).toMatchObject({ cursorIndex: 0 })
    expect(await store.getScript(id)).toMatchObject({ cursorIndex: 0 })
    expect(await readFile(path)).toEqual(original)
  })

  it('按剧本或角色卡读取相同会话的上下文，列表缓存不串局', async () => {
    await store.setSessionScriptCursor('A', id, 3)
    for (const [sid, segment] of [['A', '#4/4]\n入城'], ['B', '#1/4]\n启程'], [undefined, '#1/4]\n启程']] as const) {
      const block = await store.buildScriptPromptBlockById(id, sid)
      expect(block).toContain(`[Current Script Segment ${segment}`)
      expect(await store.buildScriptPromptBlock('guide', sid)).toBe(block)
    }
    expect((await store.listScripts('A'))[0]?.cursorIndex).toBe(3)
    expect((await store.listScripts('B'))[0]?.cursorIndex).toBe(0)
    expect((await store.listScripts())[0]?.cursorIndex).toBe(0)
  })

  it('未设置时继承全局游标，显式回退至零后仍保留本局选择，剧本缩短时限制上界', async () => {
    await store.updateScript(id, { cursorIndex: 2 })
    expect((await store.resolveScriptForSession(id, 'A'))?.cursorIndex).toBe(2)
    expect(await store.setSessionScriptCursor('A', id, -10)).toBe(0)
    expect(await store.setSessionScriptCursor('B', id, 10)).toBe(3)
    const script = await store.getScript(id)
    await store.updateScript(id, { chunks: script!.chunks.slice(0, 2) })
    expect((await store.resolveScriptForSession(id, 'A'))?.cursorIndex).toBe(0)
    expect(await store.getSessionScriptCursor('B', id)).toBe(1)
    expect(await store.buildScriptPromptBlockById(id, 'B')).toContain('[Current Script Segment #2/2]\n渡河')
  })

  it('同一会话并发保存多个剧本不丢进度，相似会话标识也不共享文件', async () => {
    const other = await store.importScript({ id: 'constructor', title: '支线', rawText })
    await Promise.all([
      store.setSessionScriptCursor('A B', id, 1),
      store.setSessionScriptCursor('A B', other.id, 3),
      store.setSessionScriptCursor('a-b', id, 2),
      store.setSessionScriptCursor('A-B', id, 0),
    ])
    expect(await store.getSessionScriptCursor('A B', id)).toBe(1)
    expect(await store.getSessionScriptCursor('A B', other.id)).toBe(3)
    expect(await store.getSessionScriptCursor('a-b', id)).toBe(2)
    expect(await store.getSessionScriptCursor('A-B', id)).toBe(0)
    expect(await store.getSessionScriptCursor('a-b', other.id)).toBeNull()
  })

  it('剧本不存在或游标不是有限数值时拒绝写入，不影响此前保存的进度', async () => {
    await store.setSessionScriptCursor('A', id, 2)
    await expect(store.setSessionScriptCursor('A', id, NaN)).rejects.toThrow('有限数值')
    await expect(store.setSessionScriptCursor('A', 'missing', 1)).rejects.toThrow('剧本不存在')
    expect(await store.getSessionScriptCursor('A', 'missing')).toBeNull()
    expect(await store.getSessionScriptCursor('A', id)).toBe(2)
  })
})
