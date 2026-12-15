import { resolveVerificationRequirement, WORKFLOW_STAGES, type CompiledPolicy, type WorkflowStage } from '../../../policy-engine/src/index.ts'
import type { IndexedCommunityItem } from '../bridges/sa-runtime-host.ts'
import type { ContributorWorkItemStatus, RoleNotificationItem } from '../types.ts'

const VALID_STAGE_SET: ReadonlySet<string> = new Set<string>(WORKFLOW_STAGES)

export function parseTimestampMs(value?: string): number {
  const ms = Date.parse(value ?? '')
  return Number.isFinite(ms) ? ms : 0
}
export function compareNotifications(a: Pick<RoleNotificationItem, 'deliveryLevel' | 'timestamp'>, b: Pick<RoleNotificationItem, 'deliveryLevel' | 'timestamp'>): number {
  return Number(b.deliveryLevel === 'urgent_popup') - Number(a.deliveryLevel === 'urgent_popup') || parseTimestampMs(b.timestamp) - parseTimestampMs(a.timestamp)
}
export function compareWorkItems(a: Pick<ContributorWorkItemStatus, 'state' | 'updatedAt' | 'number'>, b: Pick<ContributorWorkItemStatus, 'state' | 'updatedAt' | 'number'>): number {
  return Number(b.state === 'open' || !b.state) - Number(a.state === 'open' || !a.state)
    || parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt) || b.number - a.number
}

/**
 * Unified single-source-of-truth workflow stage resolver (`I0-I3` for Issues, `P0-P8` for PRs).
 * Guarantees consistent stage mapping across ticket bindings, contributor work items,
 * maintainer inbox cards, and decision trajectory views.
 */
export function resolveWorkflowStage(input: {
  readonly kind: 'issue' | 'pr'
  readonly state?: 'open' | 'closed' | 'merged'
  readonly labels?: readonly string[]
  readonly rawStage?: string
  readonly reviewVerdict?: NonNullable<ContributorWorkItemStatus['prReviewFeedback']>['verdict']
  readonly currentHeadReviewed?: boolean
  readonly ticketDelivery?: boolean
  readonly ticketActive?: boolean
  readonly fallbackStage?: WorkflowStage
}): WorkflowStage {
  const isPull = input.kind === 'pr'
  if (input.state && input.state !== 'open') return isPull ? 'P8' : 'I3'
  if (input.labels?.some(l => /^(needs-human-review|issue-check-failed|pr-check-failed)$/i.test(l))) {
    return isPull ? 'P0' : 'I0'
  }
  if (isPull && input.reviewVerdict === 'changes_requested') return 'P6'
  // P1 is the fallback for newly discovered PRs. A current formal review supersedes that fallback only.
  if (isPull && input.rawStage === 'P1' && input.currentHeadReviewed
    && input.labels?.some(l => /^pr-check-passed$/i.test(l))) return 'P5'
  if (input.rawStage && VALID_STAGE_SET.has(input.rawStage)) {
    return input.rawStage as WorkflowStage
  }
  if (input.ticketDelivery) return isPull ? 'P8' : 'I3'
  if (input.ticketActive) return isPull ? 'P6' : 'I2'
  return input.fallbackStage ?? (isPull ? 'P0' : 'I0')
}

export function effectiveItemStage(item: Pick<IndexedCommunityItem, 'kind' | 'state' | 'stage' | 'labels'>, reviewVerdict?: NonNullable<ContributorWorkItemStatus['prReviewFeedback']>['verdict'], currentHeadReviewed = false): IndexedCommunityItem['stage'] {
  return resolveWorkflowStage({
    kind: item.kind,
    state: item.state,
    labels: item.labels,
    rawStage: item.stage,
    reviewVerdict,
    currentHeadReviewed,
    fallbackStage: item.stage,
  })
}
/** Unknown file lists and target-wide mandatory verification must remain conservative. */
export function isDocumentOnlyExempt(paths: readonly string[], compiled: CompiledPolicy, targetBranch: string): boolean {
  return resolveVerificationRequirement(compiled, targetBranch, paths).isDocOnlyExempt
}
