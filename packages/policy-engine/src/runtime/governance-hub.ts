/**
 * Phase 4 Double-Closed-Loop Governance Hub (`PolicyGovernanceHub`) &
 * `(repo, ref)` Exclusive `WriteLeaseManager` with Bounded Two-Phase Human Takeover (`TakingOver -> HandedOver`).
 *
 * Bridges:
 * 1. Reverse Re-check Path B (`POL -> Horizontal Collaboration Network & GoalTicket Coordinator`):
 *    Structured `Scope` + `retroactive` matching, per-owner notification batching, and merge-proximity staggering;
 * 2. Eval-L1 Closed Loop (`POL <-> Observability & Evaluation Engine`):
 *    Stratified `shadow` vs `auto` causal trace collection (excluding queue-stale noise),
 *    automatic one-way safety circuit tripping (`auto -> shadow/off`), and L-Sys-guarded tuning advice validation;
 * 3. Two-Phase Human Takeover & `(repo, targetRef)` Exclusive `WriteLease` lifecycle (`architecture.md` 4.2).
 */
import { diffPolicySnapshots } from '../compiler/diff.ts'
import { matchesAnyGlob, matchesTargetBranch } from '../compiler/glob.ts'
import { resolveOwnersForPaths } from '../compiler/owners.ts'
import { isCandidateCommitterActive } from '../compiler/sig-roster.ts'
import { PolicyInvariantError, validateTuningAdvice } from '../schema/l-sys.ts'
import {
  WORKFLOW_STAGES,
  type CircuitCappedMode,
  type CircuitRecord,
  type CompiledPolicy,
  type EgressMode,
  type PolicyScopeDiff,
  type PolicyTraceMeta,
  type ScenarioId,
  type TuningAdviceAction,
  type WorkflowStage,
} from '../types/index.ts'
import { InMemoryCircuitBreaker } from './circuit-breaker.ts'

// ============================================================================
// 1. `(repo, ref)` Exclusive WriteLease & Two-Phase Human Takeover Manager
// ============================================================================

export interface ActiveWriteLease {
  readonly leaseId: string
  readonly repoKey: string
  readonly targetRef: string
  readonly ticketId: string
  readonly isExternalContributorFork: boolean
  readonly expectedParentSha: string
  readonly issuedAt: string
  readonly expiresAt: string
  readonly revoked: boolean
}

export interface TakeoverSession {
  readonly ticketId: string
  readonly state: 'taking_over' | 'handed_over'
  readonly initiatedBy: string
  readonly initiatedAt: string
  readonly deadlineAt: string
  readonly revokedLeaseIds: readonly string[]
  readonly pendingInFlightActions: readonly string[]
  readonly timedOutWithChecklist: boolean
  readonly generation: number
}

export class WriteLeaseManager {
  private leaseSeq = 0
  private readonly leasesById = new Map<string, ActiveWriteLease>()
  /** `(repoKey + "\0" + targetRef)` -> active `leaseId` (enforces branch-level exclusivity across multiple tickets). */
  private readonly activeRefOwner = new Map<string, string>()
  private readonly takeovers = new Map<string, TakeoverSession>()
  private readonly ticketGenerations = new Map<string, number>()

  private refKey(repoKey: string, targetRef: string): string {
    return `${repoKey}\0${targetRef.trim()}`
  }

  /** Issues an exclusive `(repo, ref)` WriteLease; refuses external forks (`L-Sys`) and busy branches. */
  acquireLease(input: {
    readonly repoKey: string
    readonly targetRef: string
    readonly ticketId: string
    readonly isExternalContributorFork: boolean
    readonly expectedParentSha: string
    readonly nowIso?: string
    readonly ttlMs?: number
  }): { readonly ok: true; readonly lease: ActiveWriteLease } | { readonly ok: false; readonly reasonCode: string } {
    if (input.isExternalContributorFork) {
      return { ok: false, reasonCode: 'L_SYS_EXTERNAL_FORK_LEASE_FORBIDDEN' }
    }
    if (this.isTicketFrozen(input.ticketId)) {
      return { ok: false, reasonCode: 'TICKET_FROZEN_BY_TAKEOVER' }
    }

    const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now()
    const key = this.refKey(input.repoKey, input.targetRef)
    const currentLeaseId = this.activeRefOwner.get(key)
    if (currentLeaseId) {
      const current = this.leasesById.get(currentLeaseId)
      if (current && !current.revoked && Date.parse(current.expiresAt) > nowMs) {
        if (current.ticketId !== input.ticketId) {
          return { ok: false, reasonCode: 'BRANCH_WRITE_LEASE_HELD_BY_OTHER_TICKET' }
        }
      }
    }

    this.leaseSeq += 1
    const leaseId = `wlease_${this.leaseSeq}`
    const lease: ActiveWriteLease = Object.freeze({
      leaseId,
      repoKey: input.repoKey,
      targetRef: input.targetRef.trim(),
      ticketId: input.ticketId,
      isExternalContributorFork: false,
      expectedParentSha: input.expectedParentSha,
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + (input.ttlMs ?? 15 * 60_000)).toISOString(),
      revoked: false,
    })
    this.leasesById.set(leaseId, lease)
    this.activeRefOwner.set(key, leaseId)
    return { ok: true, lease }
  }

  isLeaseValid(leaseId: string, nowIso?: string): boolean {
    const lease = this.leasesById.get(leaseId)
    if (!lease || lease.revoked) return false
    if (this.isTicketFrozen(lease.ticketId)) return false
    const nowMs = nowIso ? Date.parse(nowIso) : Date.now()
    if (Date.parse(lease.expiresAt) <= nowMs) return false
    return this.activeRefOwner.get(this.refKey(lease.repoKey, lease.targetRef)) === leaseId
  }

  isTicketFrozen(ticketId?: string): boolean {
    if (!ticketId) return false
    const session = this.takeovers.get(ticketId)
    return session?.state === 'taking_over' || session?.state === 'handed_over'
  }

  takeoverStatus(ticketId: string): TakeoverSession | undefined {
    return this.takeovers.get(ticketId)
  }

  /**
   * Phase 1 of Human Takeover (`Active -> TakingOver`):
   * Immediately revokes EVERY WriteLease associated with `ticketId` (and any shared branch ref it held),
   * halting all future writes while reconciling already-dispatched platform requests within `reconcileTimeoutMs`.
   */
  initiateTakeover(input: {
    readonly ticketId: string
    readonly operatorLogin: string
    readonly operatorIsAuthorizedMaintainer: boolean
    readonly inFlightActionIds?: readonly string[]
    readonly reconcileTimeoutMs?: number
    readonly nowIso?: string
  }): TakeoverSession {
    if (!input.operatorIsAuthorizedMaintainer || !input.operatorLogin.trim()) {
      throw new PolicyInvariantError('UNAUTHORIZED_TAKEOVER', 'Only an authorized maintainer may initiate takeover')
    }
    const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const deadlineAt = new Date(nowMs + (input.reconcileTimeoutMs ?? 30_000)).toISOString()

    const revokedIds: string[] = []
    for (const [id, lease] of this.leasesById.entries()) {
      if (lease.ticketId === input.ticketId && !lease.revoked) {
        const revokedLease: ActiveWriteLease = Object.freeze({ ...lease, revoked: true })
        this.leasesById.set(id, revokedLease)
        const key = this.refKey(lease.repoKey, lease.targetRef)
        if (this.activeRefOwner.get(key) === id) {
          this.activeRefOwner.delete(key)
        }
        revokedIds.push(id)
      }
    }

    const pending = [...(input.inFlightActionIds ?? [])]
    const generation = this.ticketGenerations.get(input.ticketId) ?? 1

    // If zero in-flight actions exist, transition immediately through TakingOver to clean HandedOver
    const session: TakeoverSession = Object.freeze({
      ticketId: input.ticketId,
      state: pending.length === 0 ? 'handed_over' : 'taking_over',
      initiatedBy: input.operatorLogin,
      initiatedAt: nowIso,
      deadlineAt,
      revokedLeaseIds: Object.freeze(revokedIds),
      pendingInFlightActions: Object.freeze(pending),
      timedOutWithChecklist: false,
      generation,
    })
    this.takeovers.set(input.ticketId, session)
    return session
  }

  /**
   * Phase 2 of Human Takeover (`TakingOver -> HandedOver`):
   * Completes handover once in-flight receipts settle, OR transitions with an explicit `pendingInFlightActions`
   * checklist if platform API rate-limiting/lag exceeds `deadlineAt` (preventing permanent deadlock).
   */
  reconcileTakeover(input: {
    readonly ticketId: string
    readonly settledActionIds: readonly string[]
    readonly nowIso?: string
  }): TakeoverSession {
    const existing = this.takeovers.get(input.ticketId)
    if (!existing) {
      throw new PolicyInvariantError('UNKNOWN_TAKEOVER_SESSION', `No takeover session for ticket ${input.ticketId}`)
    }
    if (existing.state === 'handed_over') return existing

    const settledSet = new Set(input.settledActionIds)
    const remaining = existing.pendingInFlightActions.filter(id => !settledSet.has(id))
    const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now()
    const timedOut = remaining.length > 0 && nowMs >= Date.parse(existing.deadlineAt)

    if (remaining.length === 0 || timedOut) {
      const completed: TakeoverSession = Object.freeze({
        ...existing,
        state: 'handed_over',
        pendingInFlightActions: Object.freeze(remaining),
        timedOutWithChecklist: timedOut,
      })
      this.takeovers.set(input.ticketId, completed)
      return completed
    }

    const updated: TakeoverSession = Object.freeze({
      ...existing,
      pendingInFlightActions: Object.freeze(remaining),
    })
    this.takeovers.set(input.ticketId, updated)
    return updated
  }

  /** Explicit human resume (`HandedOver -> Active`): unfreezes ticket under a bumped authorization generation. */
  resumeFromHandover(input: {
    readonly ticketId: string
    readonly operatorLogin: string
    readonly operatorIsAuthorizedMaintainer: boolean
  }): { readonly generation: number } {
    if (!input.operatorIsAuthorizedMaintainer || !input.operatorLogin.trim()) {
      throw new PolicyInvariantError('UNAUTHORIZED_RESUME', 'Only an authorized maintainer may resume after takeover')
    }
    const nextGen = (this.ticketGenerations.get(input.ticketId) ?? 1) + 1
    this.ticketGenerations.set(input.ticketId, nextGen)
    this.takeovers.delete(input.ticketId)
    return { generation: nextGen }
  }
}

// ============================================================================
// 2. Double-Closed-Loop Policy Governance Hub (Path B Scope Recheck + Eval-L1)
// ============================================================================

export interface InFlightGoalTicketSummary {
  readonly ticketId: string
  readonly targetBranch: string
  readonly changedPaths: readonly string[]
  readonly currentStage: WorkflowStage
  /** Higher score = closer to merge (e.g. P7/P6 > P1 > I1); used to stagger re-verification without NPU stampedes. */
  readonly mergeProximityScore?: number
}

export interface TargetedRecheckPlan {
  readonly diffs: readonly PolicyScopeDiff[]
  /** Tickets impacted by changes, ordered by `mergeProximityScore` descending for staggered scheduling. */
  readonly affectedTickets: readonly {
    readonly ticketId: string
    readonly matchedRuleIds: readonly string[]
    readonly primaryOwner?: string
    readonly mergeProximityScore: number
  }[]
  /** Merged notification batches grouped by responsible maintainer (`ownerLogin -> ticketIds[]`). */
  readonly batchedNotificationsByOwner: Readonly<Record<string, readonly string[]>>
}

export interface CausalPolicyTraceEvent {
  readonly ticketId: string
  readonly stage: WorkflowStage
  readonly pluginId?: string
  readonly pluginVersion?: string
  readonly adoptedDecisionRevisions?: readonly { readonly decisionId: string; readonly revision: number }[]
  readonly queueWaitMs: number
  /** True when the draft expired waiting in queue before evaluation/delivery (excluded from plugin quality blame). */
  readonly expiredInQueue?: boolean
  /** Human ground-truth alignment outcome once known (`accepted`, `modified`, `overridden`). */
  readonly humanOutcome?: 'accepted' | 'modified' | 'overridden'
  readonly policyTrace: PolicyTraceMeta
  readonly recordedAt: string
}

export interface StratifiedScenarioMetrics {
  readonly scenarioId: ScenarioId
  readonly shadowSampleCount: number
  readonly shadowMatchRate: number
  readonly autoSampleCount: number
  readonly autoOverrideRate: number
  readonly excludedQueueExpiredCount: number
}

export interface EvalGuardrailSignal {
  readonly targetKey: `scenario:${ScenarioId}` | `plugin:${string}`
  readonly currentRepoMode: EgressMode
  readonly sampleCount: number
  /** Fraction of `auto` / `draft` outputs rejected or heavily rewritten by maintainers (0.0 - 1.0). */
  readonly overrideRate?: number
  /** Reviewer load concentration index (0.0 - 1.0) for recommendation scenarios. */
  readonly reviewerLoadConcentration?: number
  /** Accuracy observed in `shadow` mode (0.0 - 1.0). */
  readonly shadowAccuracy?: number
  readonly candidateTuningActions?: readonly TuningAdviceAction[]
  readonly nowIso?: string
}

export interface EvalGuardrailOutcome {
  readonly circuitTripped?: CircuitRecord
  /** True only as a human-facing recommendation; NEVER auto-mutates `policy.yaml` or upgrades runtime mode! */
  readonly recommendHumanUpgradeToAuto: boolean
  readonly approvedTuningActions: readonly TuningAdviceAction[]
  readonly rejectedTuningActions: readonly { readonly action: TuningAdviceAction; readonly reason: string }[]
}

export interface CandidateCoReviewRecord {
  readonly candidateLogin: string
  readonly mentorLogin: string
  readonly prNumber: number
  /** Whether the candidate's independent review conclusion aligned with the mentor's final decision. */
  readonly alignedWithMentor: boolean
  /** Number of valid code/test defects spotted by the candidate that were accepted and fixed. */
  readonly validDefectsCaught: number
  /** True if the candidate signed off ("looks good") on a PR where mentor or NPU gate caught a blocking defect. */
  readonly missedBlockingDefect: boolean
  readonly recordedAt: string
}

export interface CandidateGraduationReport {
  readonly candidateLogin: string
  readonly mentor?: string
  readonly activeInObservationWindow: boolean
  readonly expiresAt?: string
  readonly totalCoReviews: number
  readonly mentorAlignmentRate: number
  readonly validDefectsCaught: number
  readonly missedBlockingDefects: number
  /** True when observation metrics meet graduation bar for human SIG Maintainer review. */
  readonly readyForHumanPromotionReview: boolean
  /** L-Sys Iron Law: ALWAYS false — promotion requires a human-reviewed PR merged into `cann/community`. */
  readonly autoPromoted: false
  readonly requiredPromotionAction: 'SUBMIT_PR_TO_COMMUNITY_SIG_INFO_YAML' | 'CONTINUE_OBSERVATION' | 'EXPIRED_REVERTED_TO_CONTRIBUTOR'
}

const STAGE_INDEX = new Map<WorkflowStage, number>(WORKFLOW_STAGES.map((s, idx) => [s, idx]))

function defaultProximityScore(stage: WorkflowStage): number {
  return STAGE_INDEX.get(stage) ?? 0
}

/** True when `currentStage` has NOT YET reached the earliest stage in `affectedStages`. */
function hasNotEnteredAffectedStages(currentStage: WorkflowStage, affectedStages: readonly WorkflowStage[]): boolean {
  const currentIdx = STAGE_INDEX.get(currentStage) ?? 0
  const earliestAffectedIdx = Math.min(...affectedStages.map(s => STAGE_INDEX.get(s) ?? 0))
  return currentIdx < earliestAffectedIdx
}

export interface GuardrailThresholds {
  readonly minSamplesForTrip: number
  readonly maxOverrideRate: number
  readonly maxReviewerLoadConcentration: number
  readonly shadowGraduationAccuracy: number
}

const DEFAULT_GUARDRAIL_THRESHOLDS: GuardrailThresholds = Object.freeze({
  minSamplesForTrip: 5,
  maxOverrideRate: 0.3,
  maxReviewerLoadConcentration: 0.75,
  shadowGraduationAccuracy: 0.85,
})

export class PolicyGovernanceHub {
  private activeCompiled: CompiledPolicy
  private readonly historyBySnapshotId = new Map<string, CompiledPolicy>()
  private readonly traces: CausalPolicyTraceEvent[] = []
  private readonly candidateCoReviews: CandidateCoReviewRecord[] = []
  readonly circuitBreaker: InMemoryCircuitBreaker
  readonly writeLeases: WriteLeaseManager
  private readonly thresholds: GuardrailThresholds

  constructor(options: {
    readonly initialPolicy: CompiledPolicy
    readonly circuitBreaker?: InMemoryCircuitBreaker
    readonly writeLeases?: WriteLeaseManager
    readonly thresholds?: Partial<GuardrailThresholds>
  }) {
    this.activeCompiled = options.initialPolicy
    this.historyBySnapshotId.set(options.initialPolicy.snapshot.snapshotId, options.initialPolicy)
    this.circuitBreaker = options.circuitBreaker ?? new InMemoryCircuitBreaker()
    this.writeLeases = options.writeLeases ?? new WriteLeaseManager()
    this.thresholds = { ...DEFAULT_GUARDRAIL_THRESHOLDS, ...options.thresholds }
  }

  currentPolicy(): CompiledPolicy {
    return this.activeCompiled
  }

  /** Computes exact structured diffs between any historical snapshot and the current active policy (used by Gate ③). */
  diffsSinceSnapshot(snapshotId: string): readonly PolicyScopeDiff[] | undefined {
    if (snapshotId === this.activeCompiled.snapshot.snapshotId) return []
    const oldCompiled = this.historyBySnapshotId.get(snapshotId)
    if (!oldCompiled) return undefined
    return diffPolicySnapshots(oldCompiled, this.activeCompiled)
  }

  /**
   * Reverse Re-check Path B:
   * Updates active policy when target protected branch merges new `policy.yaml` / `OWNERS` / enforced Spec,
   * matches impacted in-flight `GoalTicket`s according to `Scope` + `retroactive`, groups owner notifications,
   * and orders rechecks by merge proximity to avoid NPU re-test stampedes.
   */
  applyProtectedBaselineUpdate(
    nextPolicy: CompiledPolicy,
    openTickets: readonly InFlightGoalTicketSummary[],
  ): TargetedRecheckPlan {
    const previous = this.activeCompiled
    this.activeCompiled = nextPolicy
    this.historyBySnapshotId.set(nextPolicy.snapshot.snapshotId, nextPolicy)

    const diffs = diffPolicySnapshots(previous, nextPolicy)
    if (diffs.length === 0) {
      return { diffs, affectedTickets: [], batchedNotificationsByOwner: {} }
    }

    const affected: {
      readonly ticketId: string
      readonly matchedRuleIds: readonly string[]
      readonly primaryOwner?: string
      readonly mergeProximityScore: number
    }[] = []

    for (const ticket of openTickets) {
      const matchedRules: string[] = []
      for (const diff of diffs) {
        if (diff.changeKind === 'removed') continue
        if (!matchesTargetBranch(diff.scope.targetBranches, ticket.targetBranch)) continue

        const pathMatches = ticket.changedPaths.length === 0
          ? diff.scope.pathGlobs.includes('**') || diff.scope.pathGlobs.includes('*')
          : ticket.changedPaths.some(p => matchesAnyGlob(diff.scope.pathGlobs, p))
        if (!pathMatches) continue

        // `retroactive: true` impacts ALL open tickets in scope;
        // `retroactive: false` ONLY applies to tickets that have not yet entered `affectedStages`!
        if (diff.retroactive || hasNotEnteredAffectedStages(ticket.currentStage, diff.scope.affectedStages)) {
          matchedRules.push(diff.ruleId)
        }
      }

      if (matchedRules.length > 0) {
        const owners = resolveOwnersForPaths(ticket.changedPaths, nextPolicy.admission.ownersMap).owners
        const fallbackGlobal = nextPolicy.egress.attention.moduleFallbacks['*']?.[0]
        const primaryOwner = owners[0] ?? fallbackGlobal
        affected.push(
          Object.freeze({
            ticketId: ticket.ticketId,
            matchedRuleIds: Object.freeze(matchedRules),
            ...(primaryOwner ? { primaryOwner } : {}),
            mergeProximityScore: ticket.mergeProximityScore ?? defaultProximityScore(ticket.currentStage),
          }),
        )
      }
    }

    // Sort closest-to-merge first so staggered补验 prioritizes imminent merges
    affected.sort((a, b) => b.mergeProximityScore - a.mergeProximityScore)

    const byOwner: Record<string, string[]> = {}
    for (const item of affected) {
      const bucketKey = item.primaryOwner ?? '__unassigned__'
      const list = byOwner[bucketKey] ?? []
      list.push(item.ticketId)
      byOwner[bucketKey] = list
    }

    return {
      diffs,
      affectedTickets: Object.freeze(affected),
      batchedNotificationsByOwner: Object.freeze(byOwner),
    }
  }

  /** Appends a standardized causal trace event from Gate ①/②/③ or human disposition. */
  recordCausalTrace(event: CausalPolicyTraceEvent): void {
    this.traces.push(Object.freeze(event))
  }

  /**
   * Computes stratified `shadow` vs `auto` metrics for Eval-L1, explicitly excluding `expiredInQueue`
   * events so queue-wait staleness never misattributes blame to a domain plugin (`architecture.md` 3.4.1).
   */
  stratifiedMetrics(scenarioId: ScenarioId): StratifiedScenarioMetrics {
    let shadowCount = 0
    let shadowAccepted = 0
    let autoCount = 0
    let autoOverridden = 0
    let excludedExpired = 0

    for (const ev of this.traces) {
      if (ev.policyTrace.ruleOrScenarioId !== scenarioId) continue
      if (ev.expiredInQueue) {
        excludedExpired += 1
        continue
      }
      if (!ev.humanOutcome) continue

      if (ev.policyTrace.effectiveMode === 'shadow') {
        shadowCount += 1
        if (ev.humanOutcome === 'accepted') shadowAccepted += 1
      } else if (ev.policyTrace.effectiveMode === 'auto') {
        autoCount += 1
        if (ev.humanOutcome === 'overridden') autoOverridden += 1
      }
    }

    return {
      scenarioId,
      shadowSampleCount: shadowCount,
      shadowMatchRate: shadowCount > 0 ? shadowAccepted / shadowCount : 0,
      autoSampleCount: autoCount,
      autoOverrideRate: autoCount > 0 ? autoOverridden / autoCount : 0,
      excludedQueueExpiredCount: excludedExpired,
    }
  }

  /**
   * Consumes an asynchronous Eval-L1 guardrail signal:
   * - Automatically trips the runtime circuit breaker toward safety (`shadow` / `off`) when guardrails breach;
   * - NEVER automatically elevates `shadow` to `auto`;
   * - Strips any tuning recommendation that violates `L-Sys` red lines.
   */
  ingestEvalGuardrailSignal(signal: EvalGuardrailSignal): EvalGuardrailOutcome {
    let circuitTripped: CircuitRecord | undefined

    const canTrip =
      signal.sampleCount >= this.thresholds.minSamplesForTrip
      && (signal.currentRepoMode === 'auto' || signal.currentRepoMode === 'draft')

    if (canTrip) {
      const overrideBreached =
        signal.overrideRate !== undefined && signal.overrideRate > this.thresholds.maxOverrideRate
      const loadBreached =
        signal.reviewerLoadConcentration !== undefined
        && signal.reviewerLoadConcentration > this.thresholds.maxReviewerLoadConcentration

      if (overrideBreached || loadBreached) {
        const targetMode: CircuitCappedMode = 'shadow'
        const reason = overrideBreached
          ? `Override rate ${(signal.overrideRate! * 100).toFixed(1)}% exceeded guardrail ${(this.thresholds.maxOverrideRate * 100).toFixed(1)}%`
          : `Reviewer load concentration ${signal.reviewerLoadConcentration!.toFixed(2)} exceeded guardrail ${this.thresholds.maxReviewerLoadConcentration.toFixed(2)}`
        circuitTripped = this.circuitBreaker.trip({
          targetKey: signal.targetKey,
          targetMode,
          trippedBy: 'eval_engine',
          reason,
          nowIso: signal.nowIso,
        })
      }
    }

    const recommendHumanUpgradeToAuto =
      signal.currentRepoMode === 'shadow'
      && signal.sampleCount >= this.thresholds.minSamplesForTrip
      && signal.shadowAccuracy !== undefined
      && signal.shadowAccuracy >= this.thresholds.shadowGraduationAccuracy

    const approvedTuningActions: TuningAdviceAction[] = []
    const rejectedTuningActions: { readonly action: TuningAdviceAction; readonly reason: string }[] = []

    for (const action of signal.candidateTuningActions ?? []) {
      const check = validateTuningAdvice({ suggestedAction: action })
      if (check.compliant) {
        approvedTuningActions.push(action)
      } else {
        rejectedTuningActions.push({
          action,
          reason: check.rejectedByLSysRule ?? 'Violates L-Sys invariant',
        })
      }
    }

    return {
      ...(circuitTripped ? { circuitTripped } : {}),
      recommendHumanUpgradeToAuto,
      approvedTuningActions: Object.freeze(approvedTuningActions),
      rejectedTuningActions: Object.freeze(rejectedTuningActions),
    }
  }

  /** Records one paired co-review outcome between a probationary `candidate_committer` and their `mentor`. */
  recordCandidateCoReview(record: CandidateCoReviewRecord): void {
    this.candidateCoReviews.push(Object.freeze(record))
  }

  /**
   * Generates an objective `Eval-L1` graduation scorecard for a probationary `candidate_committer`.
   * Strictly enforces `L-Sys` no-auto-promotion (`autoPromoted: false`): promotion only takes effect
   * after a human SIG Maintainer merges a PR into `cann/community` `sig-info.yaml` (`committers:`).
   */
  evaluateCandidateGraduation(params: {
    readonly candidateLogin: string
    readonly nowIso?: string
    readonly minCoReviews?: number
    readonly minAlignmentRate?: number
    readonly maxMissedBlockingDefects?: number
  }): CandidateGraduationReport {
    const strictCase = this.activeCompiled.admission.sigRoster?.strictCaseGitcodeId ?? true
    const matchedRecord = this.activeCompiled.admission.candidateCommitters.find(c =>
      strictCase ? c.gitcodeId === params.candidateLogin : c.gitcodeId.toLowerCase() === params.candidateLogin.toLowerCase(),
    )

    const active = matchedRecord ? isCandidateCommitterActive(matchedRecord, params.nowIso) : false
    const reviews = this.candidateCoReviews.filter(r =>
      strictCase
        ? r.candidateLogin === params.candidateLogin
        : r.candidateLogin.toLowerCase() === params.candidateLogin.toLowerCase(),
    )

    const total = reviews.length
    const alignedCount = reviews.filter(r => r.alignedWithMentor).length
    const alignmentRate = total > 0 ? alignedCount / total : 0
    const validDefectsCaught = reviews.reduce((sum, r) => sum + Math.max(0, r.validDefectsCaught), 0)
    const missedBlockingDefects = reviews.filter(r => r.missedBlockingDefect).length

    const minCoReviews = params.minCoReviews ?? 10
    const minAlignmentRate = params.minAlignmentRate ?? 0.85
    const maxMissed = params.maxMissedBlockingDefects ?? 0

    const metricsQualify =
      active
      && total >= minCoReviews
      && alignmentRate >= minAlignmentRate
      && missedBlockingDefects <= maxMissed

    const requiredPromotionAction = !active && matchedRecord
      ? 'EXPIRED_REVERTED_TO_CONTRIBUTOR'
      : metricsQualify
        ? 'SUBMIT_PR_TO_COMMUNITY_SIG_INFO_YAML'
        : 'CONTINUE_OBSERVATION'

    return Object.freeze({
      candidateLogin: params.candidateLogin,
      ...(matchedRecord?.mentor ? { mentor: matchedRecord.mentor } : {}),
      activeInObservationWindow: active,
      ...(matchedRecord?.expiresAt ? { expiresAt: matchedRecord.expiresAt } : {}),
      totalCoReviews: total,
      mentorAlignmentRate: alignmentRate,
      validDefectsCaught,
      missedBlockingDefects,
      readyForHumanPromotionReview: metricsQualify,
      autoPromoted: false,
      requiredPromotionAction,
    })
  }
}
