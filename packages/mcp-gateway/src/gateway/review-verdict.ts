import type { ContributorWorkItemStatus, TargetDecisionTrace } from '../types.ts'
import { parseTimestampMs } from './workflow-presentation.ts'

export { reviewConclusion } from '../../../policy-engine/src/adapters/dsh-sa/review-conclusion.ts'

type Feedback = NonNullable<ContributorWorkItemStatus['prReviewFeedback']>
type ReviewEvent = TargetDecisionTrace['pipelineEvents']['events'][number]

/** A native commit binding takes precedence over both generations of SA review markers. */
export function reviewedCommit(text: string, commitId?: string): string | undefined {
  const sha = commitId?.trim() || /<!--\s*dsh-superagent-review:(?:[^:>\s]+:|[^>]*?\bhead=)([a-f0-9]{7,64})\b[^>]*-->/i.exec(text)?.[1]
  return sha?.toLowerCase()
}

export function matchesReviewedHead(reviewed: string, liveHead: string): boolean {
  const head = liveHead.trim().toLowerCase()
  return reviewed === head || (Math.min(reviewed.length, head.length) >= 7 && (head.startsWith(reviewed) || reviewed.startsWith(head)))
}

/**
 * Resolve one published verdict for the journey, author and reviewer feeds. Never project
 * draft text or raw event details. A time tie or missing timestamp cannot lift a change request.
 */
export function resolveReviewFeedback(
  feedback: Feedback | undefined,
  events: readonly ReviewEvent[],
  target: { number: number; repository: string; platform?: string; reviewPendingForHead?: boolean },
): Feedback | undefined {
  if (target.reviewPendingForHead) return undefined
  const event = events.filter(e => /^(review|reviewer)$/.test(e.plugin) && /^(approved|changes_requested|commented|failed|partial_failed)$/.test(e.outcome))
    .sort((a, b) => parseTimestampMs(b.createdAt) - parseTimestampMs(a.createdAt) || b.id - a.id)[0]
  if (!event) return feedback
  if (/^(failed|partial_failed)$/.test(event.outcome) || (event.blocked && event.outcome !== 'changes_requested')) {
    return feedback?.verdict === 'approved' ? undefined : feedback
  }
  const verdict = event.outcome as Feedback['verdict']
  if (feedback) {
    if (verdict === feedback.verdict) return feedback
    // Pipeline summaries have no commit ID. Neither their timestamp nor ordinary discussion
    // can release a published change request on the current head.
    if (feedback.verdict === 'changes_requested' && feedback.currentHeadReviewed) return feedback
    const eventAt = parseTimestampMs(event.createdAt)
    const feedbackAt = Math.max(0, ...feedback.findings.map(f => parseTimestampMs(f.updatedAt)))
    const canReplaceEvent = verdict !== 'changes_requested' || (feedback.verdict === 'approved' && feedback.currentHeadReviewed)
    if (feedbackAt && eventAt && feedbackAt !== eventAt) {
      if (feedbackAt > eventAt && canReplaceEvent) return feedback
    } else if (feedback.verdict === 'changes_requested' || verdict === 'approved') {
      return feedback
    }
  }
  // Only the summary is known for this round. Do not attach paths, authors or excerpts from older feedback.
  const verdictLabel = { approved: '已批准', changes_requested: '需修改', commented: '已评论' }[verdict]
  const summary = { approved: '最新代码评审已批准。', changes_requested: '最新代码评审要求修改，请核对 PR 原帖中的具体意见。', commented: '最新代码评审已发布评论，尚无明确批准记录。' }[verdict]
  const reviewer = 'AI 代码评审'
  const platform = target.platform ? 'platform=' + target.platform + ' ' : ''
  return {
    verdict, verdictLabel, summary, reviewers: [reviewer], findingCount: 1,
    revisionFingerprint: 'event-' + event.id,
    findings: [{ reviewer, excerpt: summary, updatedAt: event.createdAt }],
    localCodingAgentCommand: verdict === 'changes_requested'
      ? '@community-collab 目标 ' + platform + 'repository=' + target.repository + ' PR #' + target.number + '：请读取原帖最新评审意见，逐项修复并运行本地检查。'
      : '',
  }
}
