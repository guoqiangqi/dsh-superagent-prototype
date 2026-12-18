/** Reusable multi-signal candidate retrieval for Issue and PR analysis plugins (dedup, clustering, related lookup). */
import { extractSignals, type ExtractedSignals } from './normalize.ts'

/** Provider-neutral Issue/PR summary item returned by `Forge.listRecent` and consumed by analysis plugins. */
export interface CorpusItem {
  number: number
  pull: boolean
  title: string
  body: string
  state: 'open' | 'closed' | 'merged'
  author: string
  originalAuthor?: string
  labels: string[]
  assignees?: string[]
  changedPaths?: string[]
  createdAt?: string
  updatedAt?: string
  headRef?: string
  baseRef?: string
  headSha?: string
  url?: string
}

export interface ScoredCandidate {
  item: CorpusItem
  score: number
  reasons: string[]
}

export interface RetrieveOptions {
  /** Maximum candidates returned to the LLM stage. Defaults to 8. */
  topK?: number
  /** Minimum composite score to keep a candidate. Defaults to 0.18. */
  minScore?: number
}

function overlapRatio(a: readonly string[], b: readonly string[]): number {
  if (!a.length || !b.length) return 0
  const setB = new Set(b)
  let shared = 0
  for (const item of a) if (setB.has(item)) shared += 1
  const denom = Math.min(a.length, b.length)
  return denom ? shared / denom : 0
}

function jaccard(a: readonly string[], b: readonly string[]): number {
  if (!a.length || !b.length) return 0
  const setA = new Set(a)
  const setB = new Set(b)
  let shared = 0
  for (const item of setA) if (setB.has(item)) shared += 1
  const union = setA.size + setB.size - shared
  return union ? shared / union : 0
}

function lexSim(a: readonly string[], b: readonly string[]): number {
  return jaccard(a, b) * 0.5 + overlapRatio(a, b) * 0.5
}

export function scorePair(target: CorpusItem, targetSig: ExtractedSignals, cand: CorpusItem): ScoredCandidate {
  const candSig = extractSignals(cand.title, cand.body, cand.changedPaths)
  const titleLex = lexSim(extractSignals(target.title, '').tokens, extractSignals(cand.title, '').tokens)
  const bodyLex = lexSim(targetSig.tokens, candSig.tokens)
  const pathOverlap = overlapRatio(targetSig.paths, candSig.paths)
  const errorOverlap = overlapRatio(targetSig.errors, candSig.errors)
  const sharedRefs = targetSig.refs.filter(n => n !== target.number && n !== cand.number && candSig.refs.includes(n))
  const directRef = targetSig.refs.includes(cand.number) || candSig.refs.includes(target.number)

  let score = titleLex * 0.45 + bodyLex * 0.35 + pathOverlap * 0.35 + errorOverlap * 0.25
  if (sharedRefs.length) score += 0.35
  if (directRef) score += 0.3
  if (cand.state === 'open') score += 0.04
  score = Math.min(1, Number(score.toFixed(4)))

  const reasons: string[] = []
  if (titleLex >= 0.2) reasons.push(`title:${Math.round(titleLex * 100)}%`)
  if (bodyLex >= 0.15) reasons.push(`text:${Math.round(bodyLex * 100)}%`)
  if (pathOverlap > 0) reasons.push(`paths:${Math.round(pathOverlap * 100)}%`)
  if (errorOverlap > 0) reasons.push(`errors:${Math.round(errorOverlap * 100)}%`)
  if (sharedRefs.length) reasons.push(`sharedRefs:${sharedRefs.map(n => `#${n}`).join(',')}`)
  if (directRef) reasons.push('directRef')

  return { item: cand, score, reasons }
}

/**
 * Ranks repository Issues/PRs against `target` using lexical similarity, file path overlap, error fingerprints,
 * and shared `#number` references. Excludes `target` itself (same `pull` kind and `number`).
 */
export function retrieveCandidates(
  target: CorpusItem,
  corpus: readonly CorpusItem[],
  options: RetrieveOptions = {},
): ScoredCandidate[] {
  const topK = options.topK ?? 8
  const minScore = options.minScore ?? 0.18
  const targetSig = extractSignals(target.title, target.body, target.changedPaths)
  return corpus
    .filter(item => !(item.number === target.number && item.pull === target.pull))
    .map(item => scorePair(target, targetSig, item))
    .filter(scored => scored.score >= minScore)
    .sort((a, b) => b.score - a.score || b.item.number - a.item.number)
    .slice(0, topK)
}
