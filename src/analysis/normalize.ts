/** Reusable text normalization, bilingual tokenization, code/error/path extraction, and summary helpers for Issue/PR analysis plugins. */

const CODE_FENCE = /```[\s\S]*?```/g
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g
const URL_RE = /https?:\/\/[^\s)>]+/gi
const LINK_REF = /\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?|dup(?:licate)?\s+of|relates?\s+to)\s+#(\d+)/gi
const ISSUE_REF = /#(\d+)/g
const FILE_PATH = /\b(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}\b/g
const ERROR_TOKEN = /\b(?:[A-Z][A-Za-z0-9]+Error|[A-Z][A-Za-z0-9]+Exception|ERR_[A-Z0-9_]+|E[A-Z]{3,10}|HTTP\s*\d{3}|status\s*\d{3})\b/g

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'are', 'was', 'were', 'not', 'but', 'into', 'when',
  'then', 'than', 'only', 'also', 'can', 'will', 'should', 'would', 'could', 'please', 'issue', 'pull', 'request',
  'mandatory', 'optional', '必填', '选填', '问题', '描述', '说明', '内容', '链接', '模板', '一下', '一个', '这个', '那个',
  '可以', '没有', '已经', '需要', '进行', '使用', '我们', '目前', '现在', '如果', '但是', '因为', '所以', '通过',
])

export interface ExtractedSignals {
  /** Normalized tokens (ASCII words + Chinese bigrams/unigrams), deduplicated. */
  tokens: string[]
  /** File paths mentioned in text (e.g. `src/app/runtime.ts`). */
  paths: string[]
  /** Error classes/codes (e.g. `TypeError`, `HTTP 400`, `ENOENT`). */
  errors: string[]
  /** Linked issue/PR numbers explicitly referenced in text. */
  refs: number[]
}

/** Strips HTML comments, Markdown fences/formatting, and collapses whitespace into a compact summary. */
export function cleanSummary(text: string, maxChars = 600, includeFileReferences = false): string {
  const stripped = (text || '')
    .replace(HTML_COMMENT, ' ')
    .replace(CODE_FENCE, ' ')
    .replace(URL_RE, url => {
      // Keep a public source location for verification without forwarding the URL, query or credentials.
      if (!includeFileReferences) return ' '
      const ref = /^https?:\/\/(?:github|gitcode|atomgit)\.com\/[\w.-]+\/[\w.-]+\/(?:blob|raw)\/[\w.-]+\/((?:[\w.-]+\/)*[\w.-]+\.[a-z0-9]{1,12})(?:#L(\d+))?(?=$|[?#，。])/i.exec(url)
      return ref ? ` ${ref[1]}${ref[2] ? ` 第 ${ref[2]} 行` : ''} ` : ' '
    })
    .replace(/[#>*`~[\]()]/g, ' ')
    .replace(/(?<![\w./])_+|_+(?![\w./])/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return stripped.length > maxChars ? `${stripped.slice(0, maxChars)}…` : stripped
}

/** Tokenizes mixed English/Chinese text into lowercase ASCII terms and CJK bigrams for lexical retrieval. */
export function tokenize(text: string): string[] {
  const cleaned = (text || '').replace(HTML_COMMENT, ' ').replace(URL_RE, ' ').toLowerCase()
  const out = new Set<string>()
  for (const match of cleaned.matchAll(/[a-z0-9_./-]{2,}/g)) {
    const word = match[0]!.replace(/^[./-]+|[./-]+$/g, '')
    if (word.length >= 2 && !STOP_WORDS.has(word)) out.add(word)
  }
  for (const match of cleaned.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = match[0]!
    if (run.length <= 4 && !STOP_WORDS.has(run)) out.add(run)
    for (let i = 0; i < run.length - 1; i++) {
      const gram = run.slice(i, i + 2)
      if (!STOP_WORDS.has(gram)) out.add(gram)
    }
  }
  return [...out]
}

/** Extracts lexical tokens, file paths, error fingerprints, and `#number` references from an Issue or PR. */
export function extractSignals(title: string, body: string, changedPaths: readonly string[] = []): ExtractedSignals {
  const combined = `${title || ''}\n${body || ''}`
  const withoutUrls = combined.replace(URL_RE, ' ')
  const paths = new Set<string>(changedPaths.map(p => p.trim().toLowerCase()).filter(Boolean))
  for (const m of withoutUrls.matchAll(FILE_PATH)) paths.add(m[0]!.toLowerCase())
  const errors = new Set<string>()
  for (const m of combined.matchAll(ERROR_TOKEN)) errors.add(m[0]!.replace(/\s+/g, ' ').toUpperCase())
  const refs = new Set<number>()
  for (const m of combined.matchAll(LINK_REF)) refs.add(Number(m[1]))
  for (const m of combined.matchAll(ISSUE_REF)) refs.add(Number(m[1]))
  return {
    tokens: tokenize(`${title || ''} ${title || ''} ${cleanSummary(body || '', 1500)}`),
    paths: [...paths],
    errors: [...errors],
    refs: [...refs].filter(n => Number.isInteger(n) && n > 0),
  }
}
