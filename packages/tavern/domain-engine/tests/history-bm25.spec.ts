import { afterEach, describe, expect, it } from 'vitest'
import {
  clearBm25IndexCache,
  getOrBuildBm25Index,
  TavernHistoryBm25Index,
  tokenizeForBm25,
  type Bm25FloorDocument,
} from '../src/history-bm25.ts'

function doc(floor: number, text: string, role: 'user' | 'assistant' = 'assistant'): Bm25FloorDocument {
  return { floor, seq: floor * 2, role, text }
}

afterEach(() => {
  clearBm25IndexCache()
})

describe('tokenizeForBm25', () => {
  it('emits overlapping CJK bigrams and unigrams for short runs while keeping term frequency', () => {
    expect(tokenizeForBm25('血月')).toEqual(['血', '月', '血月'])
    expect(tokenizeForBm25('血')).toEqual(['血'])
    expect(tokenizeForBm25('血月夜')).toEqual(['血月', '月夜'])
    // Repeated words are kept so BM25 can compute term frequency.
    expect(tokenizeForBm25('血月与血月')).toEqual(['血月', '月与', '与血', '血月'])
  })

  it('lowercases Latin/numeric words and filters stopwords and single-letter noise', () => {
    expect(tokenizeForBm25('The Blood Moon, and 42! a b c 7')).toEqual(['blood', 'moon', '42', '7'])
    expect(tokenizeForBm25('from this with that for')).toEqual([])
  })

  it('handles mixed CJK, kana, hangul, and Latin text', () => {
    expect(tokenizeForBm25('MOVIE街の午后 123')).toEqual([
      'movie', '街の', 'の午', '午后', '123',
    ])
    expect(tokenizeForBm25('계약서')).toEqual(['계약', '약서'])
  })
})

describe('TavernHistoryBm25Index', () => {
  it('ranks Chinese floors matching both terms above single-term matches', () => {
    const index = new TavernHistoryBm25Index([
      doc(1, '血月洒在钟楼之上。'),
      doc(2, '密道尽头传来脚步声。'),
      doc(3, '血月升起时，密道的石门缓缓打开。'),
    ])
    const hits = index.search({ query: '血月 密道' })
    expect(hits.map(h => h.floor)).toEqual([3, 1, 2])
    expect(hits[0]!.matchedTerms).toContain('血月')
    expect(hits[0]!.matchedTerms).toContain('密道')
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score)
  })

  it('matches single-character CJK runs and two-character Chinese words', () => {
    const index = new TavernHistoryBm25Index([
      doc(1, '契约写在羊皮纸上，血。'),
      doc(2, '守钟人摇响了铜铃。'),
    ])
    expect(index.search({ query: '血' }).map(h => h.floor)).toEqual([1])
    expect(index.search({ query: '契约' }).map(h => h.floor)).toEqual([1])
    expect(index.search({ query: '契' })).toEqual([])
  })

  it('matches English case-insensitively and ranks multi-word hits first', () => {
    const index = new TavernHistoryBm25Index([
      doc(1, 'The silver KEY was hidden under the bridge.'),
      doc(2, 'A lantern hung by the door.'),
      doc(3, 'The SILVER KEY and the locked BRIDGE gate.'),
    ])
    const hits = index.search({ query: 'Silver Key' })
    expect(hits.map(h => h.floor)).toEqual([3, 1])
    expect(hits[0]!.matchedTerms).toEqual(['silver', 'key'])
    expect(hits[0]!.score).toBeGreaterThan(0)
  })

  it('filters by role', () => {
    const index = new TavernHistoryBm25Index([
      doc(1, '血月升起', 'user'),
      doc(2, '血月落下', 'assistant'),
      doc(3, '血月重现', 'user'),
    ])
    expect(index.search({ query: '血月', role: 'user' }).map(h => h.floor)).toEqual([3, 1])
    expect(index.search({ query: '血月', role: 'assistant' }).map(h => h.floor)).toEqual([2])
  })

  it('filters by minFloor and maxFloor bounds', () => {
    const index = new TavernHistoryBm25Index([
      doc(1, '密道之一'),
      doc(2, '密道之二'),
      doc(3, '密道之三'),
      doc(4, '密道之四'),
    ])
    expect(index.search({ query: '密道', minFloor: 2, maxFloor: 3 }).map(h => h.floor)).toEqual([3, 2])
    expect(index.search({ query: '密道', minFloor: 4 }).map(h => h.floor)).toEqual([4])
    expect(index.search({ query: '密道', maxFloor: 1 }).map(h => h.floor)).toEqual([1])
  })

  it('excludes floors in a set to skip the recent window', () => {
    const index = new TavernHistoryBm25Index([
      doc(1, '密道入口'),
      doc(2, '密道中段'),
      doc(3, '密道尽头'),
    ])
    expect(index.search({ query: '密道', excludeFloors: new Set([2, 3]) }).map(h => h.floor)).toEqual([1])
    expect(index.search({ query: '密道', excludeFloors: new Set([1, 2, 3]) })).toEqual([])
  })

  it('boosts newer floors when recencyBoost is positive', () => {
    const index = new TavernHistoryBm25Index([
      doc(1, '血月出现在旧钟楼'),
      doc(10, '血月出现在新钟楼'),
    ])
    const plain = index.search({ query: '血月' })
    expect(plain[0]!.score).toBeCloseTo(plain[1]!.score, 6)
    const boosted = index.search({ query: '血月', recencyBoost: 2 })
    expect(boosted.map(h => h.floor)).toEqual([10, 1])
    expect(boosted[0]!.score).toBeGreaterThan(boosted[1]!.score)
  })

  it('extracts a ~240-char contextual snippet centered on the earliest match', () => {
    const text = `序言${'甲'.repeat(300)}血月升起${'乙'.repeat(400)}密道开启${'丙'.repeat(200)}`
    const index = new TavernHistoryBm25Index([doc(1, text)])
    const hit = index.search({ query: '密道' })[0]!
    expect(hit.snippet).toContain('密道开启')
    expect(hit.snippet).not.toContain('血月升起')
    expect(hit.snippet.length).toBeLessThanOrEqual(242)
    expect(hit.snippet.startsWith('…')).toBe(true)
    expect(hit.snippet.endsWith('…')).toBe(true)

    const short = new TavernHistoryBm25Index([doc(1, '血月升起于密道口。')])
    expect(short.search({ query: '血月' })[0]!.snippet).toBe('血月升起于密道口。')
  })

  it('returns no hits for an empty query, stopword-only query, or empty corpus', () => {
    const index = new TavernHistoryBm25Index([doc(1, '血月与密道')])
    expect(index.search({ query: '   ' })).toEqual([])
    expect(index.search({ query: 'the and for' })).toEqual([])
    expect(index.search({ query: '不存在的词汇' })).toEqual([])
    expect(new TavernHistoryBm25Index([]).search({ query: '血月' })).toEqual([])
  })

  it('clamps limit to 1..20 and preserves seq and role on hits', () => {
    const docs = Array.from({ length: 25 }, (_, i) => doc(i + 1, `密道第${String(i + 1)}层`))
    const index = new TavernHistoryBm25Index(docs)
    expect(index.search({ query: '密道' })).toHaveLength(6)
    expect(index.search({ query: '密道', limit: 0 })).toHaveLength(1)
    expect(index.search({ query: '密道', limit: 99 })).toHaveLength(20)
    const hit = index.search({ query: '密道', limit: 1 })[0]!
    expect(hit.seq).toBe(50)
    expect(hit.role).toBe('assistant')
  })
})

describe('getOrBuildBm25Index', () => {
  it('回滚后以相同序号重写楼层时，显式槽位只保留新剧情', () => {
    const original = { seq: 7, floor: 1, role: 'assistant', text: 'alpha secret' } as const
    const before = getOrBuildBm25Index('sess:7:1', [original], 'route:sess')
    const rewritten = { ...original, text: 'bravo rewritten' }
    const after = getOrBuildBm25Index('sess:7:1', [rewritten], 'route:sess')
    expect(after.search({ query: 'alpha' })).toEqual([])
    expect(after.search({ query: 'bravo' })).toMatchObject([{ floor: 1, snippet: 'bravo rewritten' }])
    expect(getOrBuildBm25Index('sess:7:1', [{ ...rewritten }], 'route:sess')).toBe(after)
    expect(getOrBuildBm25Index('sess:7:1', [original], 'route:sess')).not.toBe(before)
  })

  it('自动推导槽位时也能识别中间楼层的等长改写和角色变化', () => {
    const docs = [doc(1, '序章'), doc(2, '旧城'), doc(3, '午后'), doc(4, '归途'), doc(5, '终章')]
    const key = 'auto:sess:10:5'
    getOrBuildBm25Index(key, docs)
    docs[1] = doc(2, '新镇')
    const rewritten = getOrBuildBm25Index(key, docs)
    expect(rewritten.search({ query: '旧城' })).toEqual([])
    expect(rewritten.search({ query: '新镇' })).toMatchObject([{ floor: 2 }])
    docs[1] = doc(2, '新镇', 'user')
    expect(getOrBuildBm25Index(key, docs).search({ query: '新镇', role: 'user' })).toMatchObject([{ floor: 2 }])
  })

  it('显式槽位可以替换不同键的旧索引，并隔离其他槽位', () => {
    const docs = [doc(1, '旧城')]
    const old = getOrBuildBm25Index('old', docs, 'route:sess')
    const other = getOrBuildBm25Index('old', docs, 'auto:sess')
    getOrBuildBm25Index('new', [doc(1, '新城')], 'route:sess')
    expect(getOrBuildBm25Index('old', docs, 'route:sess')).not.toBe(old)
    expect(getOrBuildBm25Index('old', docs, 'auto:sess')).toBe(other)
  })

  it('reuses the cached index for the same key and rebuilds after clearing', () => {
    const docs = [doc(1, '血月升起')]
    const first = getOrBuildBm25Index('sess:1:2', docs)
    expect(getOrBuildBm25Index('sess:1:2', docs)).toBe(first)
    expect(getOrBuildBm25Index('sess:2:4', docs)).not.toBe(first)
    clearBm25IndexCache()
    expect(getOrBuildBm25Index('sess:1:2', docs)).not.toBe(first)
  })

  it('evicts the least recently used entry once the cache exceeds 64 keys', () => {
    const docs = [doc(1, '血月升起')]
    for (let i = 0; i < 64; i++) getOrBuildBm25Index(`key-${String(i)}`, docs)
    const oldest = getOrBuildBm25Index('key-0', docs)
    for (let i = 64; i < 66; i++) getOrBuildBm25Index(`key-${String(i)}`, docs)
    // key-0 was refreshed by the read above, so key-1 is now the LRU victim.
    expect(getOrBuildBm25Index('key-0', docs)).toBe(oldest)
    const evicted = getOrBuildBm25Index('key-1', docs)
    expect(evicted).not.toBe(oldest)
    expect(getOrBuildBm25Index('key-1', docs)).toBe(evicted)
    const newest = getOrBuildBm25Index('key-65', docs)
    expect(getOrBuildBm25Index('key-65', docs)).toBe(newest)
  })

  it('replaces the previous index for the same session slot while keeping distinct slots', () => {
    const docs = [doc(1, '血月升起')]
    const older = getOrBuildBm25Index('route:sessA:10:5', docs)
    const newer = getOrBuildBm25Index('route:sessA:12:6', docs)
    expect(newer).not.toBe(older)

    const auto = getOrBuildBm25Index('auto:sessA:12:6', docs)
    const otherSession = getOrBuildBm25Index('route:sessB:10:5', docs)
    expect(auto).not.toBe(newer)
    expect(otherSession).not.toBe(newer)

    // A stale key for the same slot cannot resurrect the superseded index.
    const refreshed = getOrBuildBm25Index('route:sessA:10:5', docs)
    expect(refreshed).not.toBe(older)
    expect(refreshed).not.toBe(newer)
    expect(getOrBuildBm25Index('auto:sessA:12:6', docs)).toBe(auto)
    expect(getOrBuildBm25Index('route:sessB:10:5', docs)).toBe(otherSession)
  })

  it('keeps only one live index per session slot across 100 rebuilds', () => {
    const docs = [doc(1, '血月升起')]
    for (let i = 0; i < 100; i++) getOrBuildBm25Index(`route:sessA:${String(i)}:5`, docs)
    const last = getOrBuildBm25Index('route:sessA:99:5', docs)
    // 63 further distinct keys fill the 64-entry cache without evicting the slot index.
    for (let i = 0; i < 63; i++) getOrBuildBm25Index(`probe-${String(i)}`, docs)
    expect(getOrBuildBm25Index('route:sessA:99:5', docs)).toBe(last)
  })

  it('indexes and searches 500 floors within 100ms', () => {
    const docs = Array.from({ length: 500 }, (_, i) => doc(
      i + 1,
      `第${String(i + 1)}层：血月与密道在钟楼下交汇，silver key glimmers near the bridge。`,
      i % 2 === 0 ? 'user' : 'assistant',
    ))
    const start = performance.now()
    const index = new TavernHistoryBm25Index(docs)
    for (let i = 0; i < 10; i++) {
      index.search({ query: '血月 密道 silver key', limit: 6 })
    }
    expect(performance.now() - start).toBeLessThan(100)
  })
})
