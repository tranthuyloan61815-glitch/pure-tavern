import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearBm25IndexCache,
  getOrBuildBm25Index,
  TavernHistoryBm25Index,
  type Bm25FloorDocument,
} from '../src/history-bm25.ts'

afterEach(clearBm25IndexCache)

function floor(n: number): Bm25FloorDocument {
  return {
    floor: n,
    seq: 2 * n + 1,
    role: n % 2 === 0 ? 'assistant' : 'user',
    text: `楼层${String(n)}：血月与密道在钟楼下交汇，silver key glimmers near the bridge。`,
  }
}

// 仅在同步建索引期间统计实际参与分词的楼层，不计查询词和测试框架的其他匹配。
function measure(docs: readonly Bm25FloorDocument[]) {
  const match = vi.spyOn(RegExp.prototype, Symbol.match)
  try {
    const index = getOrBuildBm25Index(`auto:bench:${String(docs.at(-1)?.seq)}:${String(docs.length)}`, docs)
    const tokenized = match.mock.calls.filter(([text]) => text.startsWith('楼层')).length
    return { index, tokenized }
  } finally {
    match.mockRestore()
  }
}

describe('BM25 长会话分词工作量', () => {
  it.each([200, 500, 2000])('%i 层：重复读取零分词，新增两层只分词两层，排序及分数与冷建一致', (size) => {
    const docs = Array.from({ length: size }, (_, i) => floor(i + 1))
    const cold = measure(docs)
    expect(cold.tokenized).toBe(size)
    const warm = measure(docs.map(doc => ({ ...doc })))
    expect(warm.index).toBe(cold.index)
    expect(warm.tokenized).toBe(0)

    const extended = [...docs, floor(size + 1), { ...floor(size + 2), text: '楼层新线索：血月 silver silver' }]
    const appended = measure(extended)
    expect(appended.tokenized).toBe(2)
    const reference = new TavernHistoryBm25Index(extended)
    const query = { query: '血月 密道 silver key', limit: 6, recencyBoost: 0.1 }
    const expected = reference.search(query)
    expect(expected).toHaveLength(6)
    for (let i = 0; i < 10; i++) expect(appended.index.search(query)).toEqual(expected)
  })
})
