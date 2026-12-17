/** Pure prompt builder, strict LLM judgment validator, and action decision logic for intake-dedup. */
import { z } from 'zod'
import { parseJsonObject } from '../../analysis/judge.ts'
import { cleanSummary } from '../../analysis/normalize.ts'
import type { CorpusItem, ScoredCandidate } from '../../analysis/retrieve.ts'
import { consolidatedSourceComment, consolidatedTargetComment, duplicateComment, duplicateTargetNoticeComment, relatedComment } from './comment.ts'
import type { DedupSettings } from './settings.ts'

export type DedupVerdict = 'accept' | 'related' | 'consolidate' | 'duplicate'
export type DedupConfidence = 'high' | 'medium' | 'low'

export interface DedupJudgment {
  verdict: DedupVerdict
  confidence: DedupConfidence
  targetNumber?: number
  relatedNumbers: number[]
  reason: string
  incrementalSummary?: string
}

export interface DedupDecision {
  verdict: DedupVerdict
  confidence: DedupConfidence
  /** True when subsequent issue-check / triage / auto-review should be blocked. */
  blocked: boolean
  /** True when the current Issue or PR should be closed. */
  closeCurrent: boolean
  /** True when confidence is below `high` and a maintainer review should decide keep/close/independent. */
  requiresReview?: boolean
  /** True when `duplicateLabel` should be applied to the current item. */
  addDuplicateLabel: boolean
  /** Canonical target item when `duplicate` or `consolidate`. */
  target?: CorpusItem
  /** Related items when `related`. */
  related: CorpusItem[]
  /** Comment to post on the current Issue/PR (undefined when silent `accept`). */
  comment?: string
  /** Optional incremental summary comment to append on the canonical target Issue. */
  targetComment?: string
  reason: string
}

const JudgmentSchema = z.object({
  verdict: z.enum(['accept', 'related', 'consolidate', 'duplicate']),
  confidence: z.enum(['high', 'medium', 'low']).default('medium'),
  target: z.number().int().positive().nullable().optional(),
  related: z.array(z.number().int().positive()).optional().default([]),
  reason: z.string().trim().max(400).optional().default(''),
  incremental_summary: z.string().trim().max(600).nullable().optional(),
})

/** Builds the structured JSON user payload sent to the dedup LLM judge. */
export function dedupPrompt(target: CorpusItem, candidates: readonly ScoredCandidate[]): string {
  return JSON.stringify({
    current: {
      number: target.number,
      kind: target.pull ? 'pull_request' : 'issue',
      title: target.title,
      body: cleanSummary(target.body, 1500),
      author: target.author,
      labels: target.labels,
      ...(target.changedPaths?.length ? { changed_paths: target.changedPaths.slice(0, 30) } : {}),
    },
    candidates: candidates.map(({ item, score, reasons }) => ({
      number: item.number,
      kind: item.pull ? 'pull_request' : 'issue',
      state: item.state,
      title: item.title,
      body: cleanSummary(item.body, 600),
      labels: item.labels,
      ...(item.changedPaths?.length ? { changed_paths: item.changedPaths.slice(0, 20) } : {}),
      retrieval_score: score,
      signals: reasons,
    })),
  })
}

/**
 * Validates raw LLM output against the retrieved candidates.
 * Rejects hallucinated `#number` references or self-references so unsafe closures cannot occur.
 */
export function parseDedupJudgment(raw: string, currentNumber: number, candidates: readonly ScoredCandidate[]): DedupJudgment | null {
  const parsed = parseJsonObject(raw, JudgmentSchema)
  if (!parsed) return null
  const byNumber = new Map(candidates.map(c => [c.item.number, c.item]))
  const targetNumber = parsed.target && parsed.target !== currentNumber && byNumber.has(parsed.target) ? parsed.target : undefined
  const relatedNumbers = [...new Set(parsed.related)].filter(n => n !== currentNumber && byNumber.has(n))
  const reason = parsed.reason.replace(/https?:\/\/\S+|@[A-Za-z0-9][A-Za-z0-9_-]*/g, '').replace(/\s+/g, ' ').trim()
  const incrementalSummary = parsed.incremental_summary?.replace(/https?:\/\/\S+|@[A-Za-z0-9][A-Za-z0-9_-]*/g, '').replace(/\s+/g, ' ').trim() || undefined
  return {
    verdict: parsed.verdict,
    confidence: parsed.confidence,
    ...(targetNumber ? { targetNumber } : {}),
    relatedNumbers,
    reason,
    ...(incrementalSummary ? { incrementalSummary } : {}),
  }
}

/**
 * Converts a validated LLM judgment + policy settings into concrete actions.
 * Safety guardrails:
 * - Only `confidence === 'high'` may trigger `duplicate` or `consolidate` actions; lower confidence downgrades to `related`.
 * - Missing/invalid `target` downgrades `duplicate`/`consolidate` to `related` (if related items exist) or `accept`.
 * - `consolidate` only applies to Issues targeting an open Issue; otherwise downgrades to `related`.
 */
export function decideDedup(input: {
  current: CorpusItem
  candidates: readonly ScoredCandidate[]
  judgment: DedupJudgment | null
  settings: DedupSettings
}): DedupDecision {
  const { current, candidates, judgment, settings } = input
  const accept = (reason = ''): DedupDecision => ({
    verdict: 'accept', confidence: judgment?.confidence ?? 'low', blocked: false, closeCurrent: false, addDuplicateLabel: false, related: [], reason,
  })
  if (!judgment || judgment.verdict === 'accept') return accept(judgment?.reason ?? '')

  const byNumber = new Map(candidates.map(c => [c.item.number, c.item]))
  const target = judgment.targetNumber ? byNumber.get(judgment.targetNumber) : undefined
  const related = [
    ...(target ? [target] : []),
    ...judgment.relatedNumbers.map(n => byNumber.get(n)).filter((item): item is CorpusItem => Boolean(item)),
  ].filter((item, idx, arr) => arr.findIndex(x => x.number === item.number && x.pull === item.pull) === idx)

  // Safety downgrade: non-high confidence or missing target cannot auto-close/consolidate; route to maintainer review.
  if ((judgment.verdict === 'duplicate' || judgment.verdict === 'consolidate') && (judgment.confidence !== 'high' || !target)) {
    if (!related.length) return accept(judgment.reason)
    const reason = judgment.reason || '检测到可能相关的历史条目，供维护者审核确认去留。'
    return {
      verdict: 'related', confidence: judgment.confidence, blocked: false, closeCurrent: false, addDuplicateLabel: false,
      requiresReview: true,
      ...(target ? { target } : {}),
      related,
      comment: relatedComment({ pull: current.pull, items: related.map(item => ({ item })), reason, confidence: judgment.confidence }),
      reason,
    }
  }

  // Canonical safety guardrail 1: never close/mark current as duplicate of an item that is itself already marked duplicate (prevents mutual-close chains).
  if ((judgment.verdict === 'duplicate' || judgment.verdict === 'consolidate') && target) {
    const dupLabel = settings.duplicateLabel.toLowerCase()
    if (target.labels.some(label => label.toLowerCase() === dupLabel)) {
      return accept(judgment.reason)
    }
    // Canonical safety guardrail 2: never close an older open item in favor of a newer open item (#older < #newer).
    if (target.state === 'open' && target.number > current.number) {
      const suffix = '当前条目创建更早，已保留为主跟踪单。'
      const reason = judgment.reason
        ? (judgment.reason.includes('主跟踪单') ? judgment.reason : `${judgment.reason}（${suffix}）`)
        : `与 #${target.number} 高度相关，${suffix}`
      return {
        verdict: 'related', confidence: judgment.confidence, blocked: false, closeCurrent: false, addDuplicateLabel: false, related,
        comment: relatedComment({ pull: current.pull, items: related.map(item => ({ item })), reason, confidence: judgment.confidence }),
        reason,
      }
    }
  }

  if (judgment.verdict === 'duplicate' && target) {
    const reason = judgment.reason || `与 #${target.number} 描述的问题或改动重复。`
    const closeCurrent = current.pull ? settings.autoCloseDuplicatePull : settings.autoCloseDuplicateIssue
    const blocked = current.pull ? true : closeCurrent
    return {
      verdict: 'duplicate', confidence: 'high', blocked, closeCurrent, addDuplicateLabel: true, target, related,
      comment: duplicateComment({ pull: current.pull, target, reason, closed: closeCurrent }),
      ...(closeCurrent && target.state === 'open' ? {
        targetComment: duplicateTargetNoticeComment({
          sourceNumber: current.number,
          sourceTitle: current.title,
          author: current.author || 'contributor',
          reason,
          closed: closeCurrent,
          pull: current.pull,
        }),
      } : {}),
      reason,
    }
  }

  if (judgment.verdict === 'consolidate' && target) {
    // Consolidation applies only to Issue -> open Issue when enabled; otherwise downgrade to related.
    if (current.pull || target.pull || target.state !== 'open' || !settings.autoConsolidateIssue) {
      const reason = judgment.reason || `与 #${target.number} 高度相关，建议结合查看。`
      return {
        verdict: 'related', confidence: judgment.confidence, blocked: false, closeCurrent: false, addDuplicateLabel: false, related,
        comment: relatedComment({ pull: current.pull, items: related.map(item => ({ item })), reason, confidence: judgment.confidence }),
        reason,
      }
    }
    const reason = judgment.reason || `与 #${target.number} 属于同一诉求，包含额外补充信息。`
    const summary = judgment.incrementalSummary || cleanSummary(current.body, 300) || current.title
    return {
      verdict: 'consolidate', confidence: 'high', blocked: true, closeCurrent: true, addDuplicateLabel: true, target, related,
      comment: consolidatedSourceComment({ target, reason, closed: true }),
      targetComment: consolidatedTargetComment({ sourceNumber: current.number, sourceTitle: current.title, author: current.author || 'contributor', summary }),
      reason,
    }
  }

  if (!related.length) return accept(judgment.reason)
  const reason = judgment.reason || '检测到可能相关的历史 Issue/PR，供上下文参考。'
  return {
    verdict: 'related', confidence: judgment.confidence, blocked: false, closeCurrent: false, addDuplicateLabel: false,
    ...(judgment.confidence !== 'high' ? { requiresReview: true } : {}),
    related,
    comment: relatedComment({ pull: current.pull, items: related.map(item => ({ item })), reason, confidence: judgment.confidence }),
    reason,
  }
}
