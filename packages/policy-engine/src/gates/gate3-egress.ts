/**
 * Policy Gate ③: Full Dependency Read-Set Recheck, TOCTOU Revocation Prevention,
 * 4-State Proactive Egress Control (`off / shadow / draft / auto`), and Maintainer Attention Routing.
 */
import { matchesAnyGlob, matchesTargetBranch } from '../compiler/glob.ts'
import { L_SYS_INVARIANTS } from '../schema/l-sys.ts'
import { routeMaintainersWithQuota } from '../runtime/attention-quota.ts'
import { resolveEffectiveEgressMode } from '../runtime/circuit-breaker.ts'
import type {
  EgressActionKind,
  EgressActionRequest,
  EgressInterceptReason,
  EgressMode,
  EgressReviewDecision,
  LiveEgressContext,
  PolicyScopeDiff,
  PolicyTraceMeta,
  ReviewEgressFn,
} from '../types/index.ts'

const HIGH_RISK_WRITE_KINDS: ReadonlySet<EgressActionKind> = new Set([
  'push_branch',
  'close_or_merge',
  'sync_check_status',
])

function buildTrace(
  live: LiveEgressContext,
  reasonCode: string,
  opts?: {
    readonly ruleOrScenarioId?: string
    readonly effectiveMode?: EgressMode
    readonly circuitTripped?: boolean
    readonly diagnostics?: readonly string[]
  },
): PolicyTraceMeta {
  return Object.freeze({
    snapshotId: live.latestCompiled.snapshot.snapshotId,
    evaluatedDomainHash: live.latestCompiled.snapshot.domains.egress,
    baselineCommitSha: live.latestCompiled.snapshot.baselineCommitSha,
    gate: 'G3_EGRESS',
    ...(opts?.ruleOrScenarioId ? { ruleOrScenarioId: opts.ruleOrScenarioId } : {}),
    ...(opts?.effectiveMode ? { effectiveMode: opts.effectiveMode } : {}),
    circuitTripped: opts?.circuitTripped ?? false,
    reasonCode,
    ...(opts?.diagnostics && opts.diagnostics.length > 0 ? { diagnostics: opts.diagnostics } : {}),
  })
}

function intercept(
  live: LiveEgressContext,
  interceptReason: EgressInterceptReason,
  reasonCode: string,
  scenarioId?: string,
): EgressReviewDecision {
  return {
    verdict: 'intercept_recheck',
    interceptReason,
    trace: buildTrace(live, reasonCode, { ruleOrScenarioId: scenarioId }),
  }
}

function hitRetroactiveChange(request: EgressActionRequest, live: LiveEgressContext): boolean {
  const createdSnap = request.readSet.createdUnderSnapshot
  const latestSnap = live.latestCompiled.snapshot
  if (createdSnap.snapshotId === latestSnap.snapshotId) return false

  const targetBranch = request.readSet.targetBranch ?? latestSnap.targetBranch
  const changedPaths = request.readSet.changedPaths
    ?? (request.modulePathHint ? [request.modulePathHint] : [])

  // If caller provided exact PolicyScopeDiffs between old and new CompiledPolicy, evaluate exact matching scopes
  if (live.policyDiffsSinceReadSet) {
    return live.policyDiffsSinceReadSet.some(diff => {
      if (!diff.retroactive) return false
      if (!matchesTargetBranch(diff.scope.targetBranches, targetBranch)) return false
      if (changedPaths.length === 0) return diff.scope.pathGlobs.includes('**') || diff.scope.pathGlobs.includes('*')
      return changedPaths.some(p => matchesAnyGlob(diff.scope.pathGlobs, p))
    })
  }

  // Domain-hash level check without full old CompiledPolicy:
  // 1. Admission domain hash change retroactively triggers recheck
  if (createdSnap.domains.admission !== latestSnap.domains.admission) {
    return true
  }

  // 2. Verification domain hash change: only intercept if a matching rule in latestCompiled has `retroactive: true`
  if (createdSnap.domains.verification !== latestSnap.domains.verification) {
    const matchedRetroRule = live.latestCompiled.verification.rules.some(rule => {
      if (!rule.retroactive) return false
      if (!matchesTargetBranch(rule.targetBranches, targetBranch)) return false
      if (changedPaths.length === 0) return true
      return changedPaths.some(p => matchesAnyGlob(rule.paths, p))
    })
    if (matchedRetroRule) return true
  }

  // 3. Orchestration domain hash change: only intercept if a matching mutable `enforced` spec/skill applies
  if (createdSnap.domains.orchestration !== latestSnap.domains.orchestration) {
    const matchedEnforcedSpec = live.latestCompiled.orchestration.skillsAndSpecs.some(asset => {
      if (asset.lockedByProjectFloor || asset.enforcement !== 'enforced') return false
      if (changedPaths.length === 0) return true
      return changedPaths.some(p => matchesAnyGlob(asset.appliesToPaths, p))
    })
    if (matchedEnforcedSpec) return true
  }

  return false
}

export const reviewEgress: ReviewEgressFn = (
  request: EgressActionRequest,
  live: LiveEgressContext,
): EgressReviewDecision => {
  // 1. L-Sys Hard Invariants (Zero Fork Push, Restricted Visibility Inheritance, Mandate Strength Floor)
  if (request.kind === 'push_branch') {
    if (!request.readSet.writeLease || request.readSet.writeLease.isExternalContributorFork) {
      return intercept(
        live,
        'L_SYS_VIOLATION',
        request.readSet.writeLease?.isExternalContributorFork
          ? 'EXTERNAL_FORK_PUSH_FORBIDDEN'
          : 'MISSING_BRANCH_WRITE_LEASE',
        request.scenarioId,
      )
    }
    if (
      request.mandate.strength !== 'explicit'
      || !request.mandate.allowedActions.includes('write_protected_or_bot_branch')
    ) {
      return intercept(live, 'L_SYS_VIOLATION', 'INFERRED_MANDATE_BRANCH_WRITE_FORBIDDEN', request.scenarioId)
    }
  }

  if (request.kind === 'close_or_merge' && request.mandate.strength !== 'explicit') {
    return intercept(live, 'L_SYS_VIOLATION', 'INFERRED_MANDATE_CLOSE_OR_MERGE_FORBIDDEN', request.scenarioId)
  }

  if (request.readSet.sourceVisibility === 'restricted_internal' && live.targetAudience === 'public_thread') {
    return intercept(live, 'RESTRICTED_DATA_LEAK_BLOCKED', 'RESTRICTED_DATA_LEAK_BLOCKED', request.scenarioId)
  }

  // 2. Two-Phase Human Takeover Freeze & WriteLease Active Check
  if (live.ticketFrozenOrTakenOver) {
    return intercept(live, 'TICKET_TAKEN_OVER_OR_LEASE_REVOKED', 'TICKET_FROZEN_BY_HUMAN_TAKEOVER', request.scenarioId)
  }
  if (request.kind === 'push_branch' && !live.writeLeaseStillValid) {
    return intercept(live, 'TICKET_TAKEN_OVER_OR_LEASE_REVOKED', 'WRITE_LEASE_REVOKED', request.scenarioId)
  }

  // 3. TOCTOU Live Actor Permission & Tiered Freshness TTL Check
  if (!live.liveActorPermission.stillAuthorized) {
    return intercept(live, 'ACTOR_PERMISSION_REVOKED', 'ACTOR_PERMISSION_REVOKED', request.scenarioId)
  }
  const maxAllowedTtlMs = HIGH_RISK_WRITE_KINDS.has(request.kind)
    ? L_SYS_INVARIANTS.highRiskWriteMaxPermissionTtlMs
    : L_SYS_INVARIANTS.lowRiskCommentMaxPermissionTtlMs
  if (live.liveActorPermission.freshnessTtlMs > maxAllowedTtlMs) {
    return intercept(
      live,
      'STALE_PERMISSION_CHECK_FOR_HIGH_RISK_WRITE',
      `PERMISSION_CACHE_TTL_EXCEEDED:${live.liveActorPermission.freshnessTtlMs}>${maxAllowedTtlMs}`,
      request.scenarioId,
    )
  }

  // 4. Adopted Horizontal DecisionRevision Freshness Check
  if (request.readSet.adoptedDecisions.length > 0 && !live.allAdoptedDecisionsCurrent) {
    return intercept(live, 'ADOPTED_DECISION_SUPERSEDED', 'ADOPTED_DECISION_SUPERSEDED', request.scenarioId)
  }

  // 5. Domain-Partitioned Snapshot & Retroactive Rule Evolution Check
  if (hitRetroactiveChange(request, live)) {
    return intercept(live, 'RETROACTIVE_POLICY_CHANGED', 'RETROACTIVE_POLICY_CHANGED', request.scenarioId)
  }

  // 6. 4-State Scenario Egress & Orthogonal Runtime Circuit Breaker Evaluation
  const repoMode: EgressMode = request.scenarioId
    ? live.latestCompiled.egress.scenarios[request.scenarioId]
    : request.mandate.strength === 'explicit' ? 'auto' : live.latestCompiled.egress.maxEgressMode ?? 'auto'

  const { effectiveMode, circuitTripped } = resolveEffectiveEgressMode(
    repoMode,
    live.circuitState,
    request.scenarioId,
    request.readSet.pluginId,
  )

  if (effectiveMode === 'off') {
    return {
      verdict: 'drop_off',
      trace: buildTrace(live, 'SCENARIO_DROPPED_OFF', {
        ruleOrScenarioId: request.scenarioId,
        effectiveMode,
        circuitTripped,
      }),
    }
  }

  if (effectiveMode === 'shadow') {
    return {
      verdict: 'record_shadow',
      trace: buildTrace(live, circuitTripped ? 'CIRCUIT_DOWNGRADED_TO_SHADOW' : 'SCENARIO_RECORDED_SHADOW', {
        ruleOrScenarioId: request.scenarioId,
        effectiveMode,
        circuitTripped,
      }),
    }
  }

  const routeResult = routeMaintainersWithQuota({
    compiled: live.latestCompiled,
    primaryCandidates: request.candidateMaintainers,
    changedPaths: request.readSet.changedPaths,
    modulePathHint: request.modulePathHint,
    pendingCounts: live.maintainerPendingCounts,
    authorizedRepoCollaborators: live.authorizedRepoCollaborators,
    nowIso: live.liveActorPermission.checkedAt,
  })

  const diagnostics: string[] = []
  if (routeResult.missingOwnersMapping) diagnostics.push('MISSING_OWNERS_MAPPING')
  if (routeResult.usedFallback) diagnostics.push('ESCALATED_TO_FALLBACK_MAINTAINER')
  if (routeResult.coReviewers.length > 0) {
    diagnostics.push(`PAIRED_CANDIDATE_CO_REVIEWERS:${routeResult.coReviewers.join(',')}`)
  }
  if (routeResult.skippedUnauthorizedFallbacks.length > 0) {
    diagnostics.push(`SKIPPED_UNAUTHORIZED_FALLBACKS:${routeResult.skippedUnauthorizedFallbacks.join(',')}`)
  }

  if (effectiveMode === 'draft') {
    return {
      verdict: 'hold_draft',
      routedMaintainers: routeResult.routedMaintainers,
      ...(routeResult.coReviewers.length > 0 ? { coReviewers: routeResult.coReviewers } : {}),
      trace: buildTrace(live, circuitTripped ? 'CIRCUIT_DOWNGRADED_TO_DRAFT' : 'SCENARIO_HELD_AS_DRAFT', {
        ruleOrScenarioId: request.scenarioId,
        effectiveMode,
        circuitTripped,
        diagnostics,
      }),
    }
  }

  return {
    verdict: 'send_auto',
    requireThreadFreshnessReread: request.kind === 'post_comment' && request.scenarioId !== undefined,
    routedMaintainers: routeResult.routedMaintainers,
    ...(routeResult.coReviewers.length > 0 ? { coReviewers: routeResult.coReviewers } : {}),
    trace: buildTrace(live, 'EGRESS_ALLOWED_AUTO', {
      ruleOrScenarioId: request.scenarioId,
      effectiveMode: 'auto',
      circuitTripped,
      diagnostics,
    }),
  }
}
