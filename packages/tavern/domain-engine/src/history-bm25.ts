/**
 * Zero-dependency CJK + Latin BM25 index for on-demand history floor search.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/history-bm25
 */

const K1 = 1.5
const B = 0.75
const SNIPPET_WINDOW = 240
const MAX_CACHE_ENTRIES = 64

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from',
  'of', 'to', 'in', 'is', 'was', 'are', 'be', 'it', 'as', 'at', 'by', 'on', 'or',
])

const TOKEN_PATTERN = /[\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\uAC00-\uD7AF]+|[A-Za-z0-9]+/g

/** A single folded story floor ready for indexing. */
export interface Bm25FloorDocument {
  readonly floor: number
  readonly seq: number
  readonly role: 'user' | 'assistant'
  readonly text: string
}

/** Filters and ranking controls for one BM25 query. */
export interface Bm25SearchOptions {
  readonly query: string
  readonly limit?: number | undefined
  readonly role?: 'user' | 'assistant' | undefined
  readonly minFloor?: number | undefined
  readonly maxFloor?: number | undefined
  readonly excludeFloors?: ReadonlySet<number> | undefined
  readonly recencyBoost?: number | undefined
}

/** One ranked floor with its contextual snippet and matched query terms. */
export interface Bm25SearchHit {
  readonly floor: number
  readonly seq: number
  readonly role: 'user' | 'assistant'
  readonly score: number
  readonly snippet: string
  readonly matchedTerms: readonly string[]
}

interface IndexedDocument {
  readonly doc: Bm25FloorDocument
  readonly tf: ReadonlyMap<string, number>
  readonly length: number
}

/**
 * Tokenize mixed CJK and Latin text for BM25, preserving term frequency.
 * CJK runs yield overlapping bigrams (plus unigrams for 1- and 2-char runs);
 * Latin/numeric runs yield lowercased words without tiny stopwords or single letters.
 * @param text - Raw floor text or search query.
 * @returns An un-deduplicated list of index terms.
 */
export function tokenizeForBm25(text: string): string[] {
  const terms: string[] = []
  for (const token of text.match(TOKEN_PATTERN) ?? []) {
    const first = token.charCodeAt(0)
    const isCjk = (first >= 0x3040 && first <= 0x30ff) ||
      (first >= 0x3400 && first <= 0x4dbf) ||
      (first >= 0x4e00 && first <= 0x9fff) ||
      (first >= 0xac00 && first <= 0xd7af)
    if (isCjk) {
      if (token.length === 1) {
        terms.push(token)
      } else {
        if (token.length === 2) terms.push(token.charAt(0), token.charAt(1))
        for (let i = 0; i + 1 < token.length; i++) {
          terms.push(token.slice(i, i + 2))
        }
      }
    } else {
      const word = token.toLowerCase()
      if (word.length === 1 && !/^[0-9]$/.test(word)) continue
      if (STOPWORDS.has(word)) continue
      terms.push(word)
    }
  }
  return terms
}

function buildSnippet(text: string, matchedTerms: readonly string[]): string {
  if (text.length <= SNIPPET_WINDOW) return text
  const lower = text.toLowerCase()
  let earliest = text.length
  for (const term of matchedTerms) {
    const at = lower.indexOf(term)
    if (at >= 0 && at < earliest) earliest = at
  }
  if (earliest === text.length) earliest = 0
  const half = Math.floor(SNIPPET_WINDOW / 2)
  const start = Math.max(0, Math.min(earliest - half, text.length - SNIPPET_WINDOW))
  const end = start + SNIPPET_WINDOW
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

/** Okapi BM25 index over a fixed set of story floors. */
export class TavernHistoryBm25Index {
  private readonly docs: readonly IndexedDocument[]
  private readonly df: ReadonlyMap<string, number>
  private readonly totalLength: number
  private readonly avgDocLength: number
  private readonly maxDocFloor: number

  /**
   * 复用前缀的分词结果，追加时保留旧索引的独立统计。
   * @param docs - 本次新增的楼层；没有前缀时为全部楼层。
   * @param prefix - 位于新增楼层之前的完整索引。
   */
  constructor(docs: readonly Bm25FloorDocument[], prefix?: TavernHistoryBm25Index) {
    const df = new Map(prefix?.df)
    const indexed = prefix?.docs.slice() ?? []
    let totalLength = prefix?.totalLength ?? 0
    let maxDocFloor = prefix?.maxDocFloor ?? 0
    for (const doc of docs) {
      const terms = tokenizeForBm25(doc.text)
      const tf = new Map<string, number>()
      for (const term of terms) tf.set(term, (tf.get(term) ?? 0) + 1)
      for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1)
      indexed.push({ doc, tf, length: terms.length })
      totalLength += terms.length
      if (doc.floor > maxDocFloor) maxDocFloor = doc.floor
    }
    const n = indexed.length
    this.docs = indexed
    this.df = df
    this.totalLength = totalLength
    this.avgDocLength = n > 0 ? totalLength / n : 0
    this.maxDocFloor = maxDocFloor
  }

  /**
   * Rank matching floors by BM25 score, with optional floor recency weighting.
   * @param opts - Query string, filters, limit, and recency boost.
   * @returns Matching hits sorted by descending score and descending floor.
   */
  search(opts: Bm25SearchOptions): Bm25SearchHit[] {
    // 追加会改变所有词的逆文档频率，只按当前语料规模计算本次查询涉及的词。
    const weights = new Map<string, number>()
    for (const term of new Set(tokenizeForBm25(opts.query))) {
      const count = this.df.get(term)
      if (count !== undefined) weights.set(term, Math.log(1 + (this.docs.length - count + 0.5) / (count + 0.5)))
    }
    if (weights.size === 0) return []
    const limit = Math.min(20, Math.max(1, Math.floor(opts.limit ?? 6)))
    const recencyBoost = opts.recencyBoost ?? 0
    const hits: Bm25SearchHit[] = []
    for (const entry of this.docs) {
      const { doc, tf, length } = entry
      if (opts.role !== undefined && doc.role !== opts.role) continue
      if (opts.minFloor !== undefined && doc.floor < opts.minFloor) continue
      if (opts.maxFloor !== undefined && doc.floor > opts.maxFloor) continue
      if (opts.excludeFloors?.has(doc.floor) === true) continue
      let score = 0
      const matchedTerms: string[] = []
      for (const [term, idf] of weights) {
        const freq = tf.get(term)
        if (freq === undefined || freq === 0) continue
        if (this.avgDocLength > 0) {
          score += idf * (freq * (K1 + 1)) / (freq + K1 * (1 - B + B * length / this.avgDocLength))
        }
        matchedTerms.push(term)
      }
      if (score <= 0 || matchedTerms.length === 0) continue
      if (recencyBoost > 0 && this.maxDocFloor > 0) {
        score *= 1 + recencyBoost * (doc.floor / this.maxDocFloor)
      }
      hits.push({
        floor: doc.floor,
        seq: doc.seq,
        role: doc.role,
        score,
        snippet: buildSnippet(doc.text, matchedTerms),
        matchedTerms,
      })
    }
    hits.sort((a, b) => b.score - a.score || b.floor - a.floor)
    return hits.slice(0, limit)
  }
}

interface CachedIndex {
  readonly version: string
  readonly docs: readonly Bm25FloorDocument[]
  readonly index: TavernHistoryBm25Index
}

const indexCache = new Map<string, CachedIndex>()

/**
 * Extract the per-session cache slot from a versioned cache key.
 * @param cacheKey - Key such as `${prefix}:${sessionId}:${latestSeq}:${docsLen}`.
 * @returns The slot prefix (e.g. `route:sess1`, `sess1`), or null when unslotted.
 */
function sessionCacheSlot(cacheKey: string): string | null {
  const parts = cacheKey.split(':')
  if (parts.length < 3) return null
  return parts.slice(0, -2).join(':')
}

// 回滚可复用序号、长度甚至尾楼。逐楼比较独立快照，不能用指纹或末尾相同代替正文相同。
function matchesPrefix(previous: readonly Bm25FloorDocument[], docs: readonly Bm25FloorDocument[]): boolean {
  return previous.length <= docs.length && previous.every((prev, i) => {
    const doc = docs[i]
    return doc?.seq === prev.seq && doc.floor === prev.floor && doc.role === prev.role && doc.text === prev.text
  })
}

/**
 * 同版本精确命中时复用索引；跨版本仅当旧楼层是当前历史的完整前缀时增量追加。
 * @param cacheKey - 调用方提供的版本键，如 `${sessionId}:${latestSeq}:${docs.length}`。
 * @param docs - 按剧情顺序排列的楼层。
 * @param slot - 显式槽位；省略时从版本键推导，无法推导时按完整键缓存。
 * @returns 对应当前全部楼层的索引，每个会话槽位仅保留最近的版本。
 */
export function getOrBuildBm25Index(
  cacheKey: string,
  docs: readonly Bm25FloorDocument[],
  slot: string | null = sessionCacheSlot(cacheKey),
): TavernHistoryBm25Index {
  const key = slot === null ? `key:${cacheKey}` : `slot:${slot}`
  const cached = indexCache.get(key)
  const prefix = cached && matchesPrefix(cached.docs, docs) ? cached : undefined
  if (prefix?.version === cacheKey && prefix.docs.length === docs.length) {
    indexCache.delete(key)
    indexCache.set(key, prefix)
    return prefix.index
  }
  const suffix = docs.slice(prefix?.docs.length ?? 0).map(({ seq, floor, role, text }) => ({ seq, floor, role, text }))
  const index = new TavernHistoryBm25Index(suffix, prefix?.index)
  const snapshot = prefix ? prefix.docs.concat(suffix) : suffix
  indexCache.delete(key)
  indexCache.set(key, { version: cacheKey, docs: snapshot, index })
  while (indexCache.size > MAX_CACHE_ENTRIES) {
    const oldest = indexCache.keys().next()
    if (oldest.done === true) break
    indexCache.delete(oldest.value)
  }
  return index
}

/** Drop all cached BM25 indexes. */
export function clearBm25IndexCache(): void {
  indexCache.clear()
}
