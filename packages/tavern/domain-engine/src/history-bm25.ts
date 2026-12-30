/**
 * Zero-dependency CJK + Latin BM25 index for on-demand history floor search.
 *
 * @module @deepseek-ai/dsh-tavern-domain-engine/history-bm25
 */

const K1 = 1.5
const B = 0.75
const SNIPPET_WINDOW = 240
const MAX_CACHE_ENTRIES = 64
const FNV_PRIME = 0x01000193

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
  private readonly idf: ReadonlyMap<string, number>
  private readonly avgDocLength: number
  private readonly maxDocFloor: number

  /**
   * Precompute term frequencies, document lengths, average length, and IDF.
   * @param docs - Story floors to index.
   */
  constructor(docs: readonly Bm25FloorDocument[]) {
    const df = new Map<string, number>()
    const indexed: IndexedDocument[] = []
    let totalLength = 0
    let maxDocFloor = 0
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
    const idf = new Map<string, number>()
    for (const [term, count] of df) {
      idf.set(term, Math.log(1 + (n - count + 0.5) / (count + 0.5)))
    }
    this.docs = indexed
    this.idf = idf
    this.avgDocLength = n > 0 ? totalLength / n : 0
    this.maxDocFloor = maxDocFloor
  }

  /**
   * Rank matching floors by BM25 score, with optional floor recency weighting.
   * @param opts - Query string, filters, limit, and recency boost.
   * @returns Matching hits sorted by descending score and descending floor.
   */
  search(opts: Bm25SearchOptions): Bm25SearchHit[] {
    const queryTerms = [...new Set(tokenizeForBm25(opts.query))]
    if (queryTerms.length === 0 || this.docs.length === 0) return []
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
      for (const term of queryTerms) {
        const freq = tf.get(term)
        if (freq === undefined || freq === 0) continue
        const idf = this.idf.get(term) ?? 0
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

// 回滚后序号和楼层数可能复用。按楼层顺序把元数据与正文一起计入指纹。
function fingerprint(docs: readonly Bm25FloorDocument[]): number {
  let hash = 0x811c9dc5 ^ docs.length
  for (const { seq, floor, role, text } of docs) {
    hash = Math.imul(hash ^ seq, FNV_PRIME)
    hash = Math.imul(hash ^ floor, FNV_PRIME)
    hash = Math.imul(hash ^ (role === 'user' ? 1 : 0), FNV_PRIME)
    hash = Math.imul(hash ^ text.length, FNV_PRIME)
    // 每次混入两个 UTF-16 码元，奇数长度的末尾单独处理。
    let i = 0
    for (; i + 1 < text.length; i += 2) {
      const pair = text.charCodeAt(i) | (text.charCodeAt(i + 1) << 16)
      hash = Math.imul(hash ^ pair, FNV_PRIME)
    }
    if (i < text.length) hash = Math.imul(hash ^ text.charCodeAt(i), FNV_PRIME)
  }
  return hash
}

/**
 * 只复用版本和楼层内容都相同的索引；每个会话槽位仅保留最近的版本。
 * @param cacheKey - 调用方提供的版本键，如 `${sessionId}:${latestSeq}:${docs.length}`。
 * @param docs - 按剧情顺序排列的楼层。
 * @param slot - 显式槽位；省略时从版本键推导，无法推导时按完整键缓存。
 * @returns 命中的索引或基于当前楼层重建的索引。
 */
export function getOrBuildBm25Index(
  cacheKey: string,
  docs: readonly Bm25FloorDocument[],
  slot: string | null = sessionCacheSlot(cacheKey),
): TavernHistoryBm25Index {
  const key = slot === null ? `key:${cacheKey}` : `slot:${slot}`
  const version = `${cacheKey}#${String(fingerprint(docs))}`
  const cached = indexCache.get(key)
  // 指纹相同时核对快照，避免碰撞导致已删除的剧情重新出现在结果里。
  if (cached?.version === version && cached.docs.length === docs.length && docs.every((doc, i) => {
    const prev = cached.docs[i]
    return prev?.seq === doc.seq && prev.floor === doc.floor && prev.role === doc.role && prev.text === doc.text
  })) {
    indexCache.delete(key)
    indexCache.set(key, cached)
    return cached.index
  }
  const snapshot = docs.map(({ seq, floor, role, text }) => ({ seq, floor, role, text }))
  const index = new TavernHistoryBm25Index(snapshot)
  indexCache.delete(key)
  indexCache.set(key, { version, docs: snapshot, index })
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
