import { matchesAnyGlob, matchesTargetBranch, type CompiledPolicy } from '../../../policy-engine/src/index.ts'
import type { IndexedCommunityItem } from '../bridges/sa-runtime-host.ts'
import type { ContributorWorkItemStatus, RoleNotificationItem } from '../types.ts'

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
export function effectiveItemStage(item: Pick<IndexedCommunityItem, 'kind' | 'state' | 'stage' | 'labels'>): IndexedCommunityItem['stage'] {
  if (item.state !== 'open') return item.kind === 'pr' ? 'P8' : 'I3'
  if (item.labels.some(l => /^(needs-human-review|issue-check-failed|pr-check-failed)$/i.test(l))) return item.kind === 'pr' ? 'P0' : 'I0'
  return item.stage
}
/** Unknown file lists and target-wide mandatory verification must remain conservative. */
export function isDocumentOnlyExempt(paths: readonly string[], compiled: CompiledPolicy, targetBranch: string): boolean {
  return compiled.business.workflow.requireCiForMerge !== true && paths.length > 0 && paths.every(path => matchesAnyGlob(compiled.verification.docOnlyExemptGlobs, path))
    && !compiled.verification.rules.some(rule => matchesTargetBranch(rule.targetBranches, targetBranch)
      && (rule.requiredCiJobs.length > 0 || rule.requiredHardwareLabels.length > 0))
}
