import { issueCheckLabels, latestIssueReport, publishedIssueCheck } from '../gateway/published-issue-check.ts'
import { publishedIssueVerification } from '../gateway/published-issue-verification.ts'
import { isDocumentationIssue } from '../../../policy-engine/src/adapters/dsh-sa/issue-verification.ts'
import { matchesReviewedHead, resolveReviewFeedback, reviewConclusion, reviewedCommit } from '../gateway/review-verdict.ts'
import { compareWorkItems, effectiveItemStage, isDocumentOnlyExempt, parseTimestampMs, resolveWorkflowStage } from '../gateway/workflow-presentation.ts'
/**
 * Thin `superagent/src/app/runtime.ts` Mount Adapter (`mountSaRuntimeMcpGateway`) for `oss-compass/community-agentic-workflows` (`3fd4ec4+`).
 *
 * Reuses `Runtime`'s native `PolicyEngineBridge` (`SqlitePolicyStateStore` + `PolicyEngineCordisService` + `PolicyGatedForge`)
 * without duplicating policy compilation or modifying `packages/policy-engine/*` or `superagent/src/plugins/*`:
 * - Preserves `SA-COMP-07` (`PolicyEngineBridge` + `policyEngine.wrapForge` untouched in `runtime.ts`);
 * - Shares `SqlitePolicyStateStore` takeover freezes, write-lease revocations, and pending `Draft` approvals in real time with Policy Center (`3082`);
 * - Supports direct LAN IP:Port joint debugging via `COMMUNITY_MCP_HOST` (e.g. `0.0.0.0`) & `COMMUNITY_MCP_ALLOWED_HOSTS`.
 */
import { createHash } from 'node:crypto'
import { checkFields, parseTemplateFile } from '../../../policy-engine/src/adapters/dsh-sa/issue-templates.ts'
import type { Server } from 'node:http'
import {
  PolicyGatedForge,
  matchesAnyGlob,
  type CompiledPolicy,
  type DraftHeldEntry,
  type DraftQueueRecord,
  type LOrgBaseline,
  type PolicyFieldComparison,
  type PolicyGovernanceHub,
  type PolicyStateStore,
  type RuntimeCircuitBreaker,
  type SaForgeLike,
  type ScenarioId,
  type TakeoverSession,
  type TakeoverSessionRecord,
  type WriteLeaseRecord,
} from '../../../policy-engine/src/index.ts'
import { GitcodeIdentityResolver, resolveRoleFromCompiledPolicy } from '../auth/gitcode-identity.ts'
import { CannProfileEnhancer } from '../enhancers/cann-profile-bridge.ts'
import { CommunityMcpGatewayService } from '../gateway/core-service.ts'
import { createGatewayHttpServer, resolveGatewayBindHost } from '../http/gateway-http.ts'
import { McpProtocolDispatcher } from '../mcp/protocol.ts'
import {
  coerceForgeCorpusItem,
  extractAllSaTicketThreadBindings,
  extractSaTicketThreadTargets,
  formatCommunityDisplayRef,
  formatCommunityTargetRef,
  isSaTicketBoundToTarget,
  normalizeWorkflowStage,
  openItemWaitingReason,
  scopedThreadForge,
  loadThreadDetail,
  parseCommunityTargetRef,
  type ConfirmedDecisionRecord,
  type DirectMentionSignal,
  type HostPolicyCompileContext,
  type HostPrecheckRules,
  type IndexedCommunityItem,
  type McpGatewayHost,
  type OpenGoalTicketSummary,
  type TargetActivityCommentSummary,
  type TargetActivityDigest,
  type TargetCollaborationSignals,
  type SaRuntimeLike,
} from './sa-runtime-host.ts'
import { redactDiagnosticText } from '../gateway/desensitize.ts'
import type {
  AuthorProfileSummary,
  CannTriageAdvisorySummary,
  CannTrustAdvisorySummary,
  ContributorAppealRecord,
  ContributorWorkItemStatus,
  IssueCheckResult,
  DraftDecisionOverrideInput,
  MaintainerInboxCard,
  OutboundGovernanceReceipt,
  RepoIssueTemplateSummary,
  TargetDecisionTrace,
} from '../types.ts'

/** Structural subset of `superagent/src/app/policy-engine-bridge.ts` (`PolicyEngineBridge`) used for zero-coupling mounting. */
export interface SaPolicyEngineBridgeLike {
  readonly stateStore: PolicyStateStore
  readonly service: {
    readonly core: {
      getOrgBaseline(): LOrgBaseline
      getCircuitBreaker(): RuntimeCircuitBreaker
      getStateStore(): PolicyStateStore
    }
  }
  getCompiled(repoKey?: string): CompiledPolicy
  effectiveView(operatorLogin?: string, targetRepoKey?: string): {
    readonly repoKey: string
    readonly snapshot?: CompiledPolicy['snapshot']
    readonly fieldComparisons?: readonly PolicyFieldComparison[]
    readonly effectiveYaml: string
    readonly activeCircuits?: readonly { readonly targetKey: string; readonly reason?: string; readonly trippedAt?: string }[]
    readonly repoPolicy: {
      readonly found: boolean
      readonly branch: string
      readonly commitSha: string
      readonly rawYaml?: string
      readonly error?: string
      readonly syncedAt?: string
    }
  }
  listDrafts(status?: DraftQueueRecord['status'], limit?: number): readonly DraftQueueRecord[]
  resolveDraft?(input: {
    readonly draftId: string
    readonly decision: 'approved' | 'rejected'
    readonly operatorLogin: string
    readonly editedBody?: string
    readonly override?: {
      readonly outcome?: string
      readonly addLabels?: string
      readonly removeLabels?: string
      readonly assigneeLogin?: string
      readonly reviewEvent?: string
      readonly note?: string
      readonly skipPublicWrite?: boolean
    }
    readonly cascadeSiblings?: boolean
    readonly changedPaths?: readonly string[]
  }): Promise<{ readonly ok: boolean; readonly draft?: DraftQueueRecord; readonly cascadedDraftIds?: readonly string[]; readonly unblockedGate?: boolean; readonly deliveryNote?: string; readonly error?: string; readonly code?: string; readonly details?: Record<string, unknown> }>
  startTakeover(ticketId: string, operatorLogin: string, reason?: string, repoKey?: string): TakeoverSessionRecord
  resumeTakeover(ticketId: string, operatorLogin: string, reason?: string, repoKey?: string): TakeoverSessionRecord
  takeoverTargetKey?(source: 'github' | 'gitcode', repoKey: string, kind: 'issue' | 'pr', number: number): string
  isTicketTakenOver(ticketId: string): boolean
  auditView?(limit?: number, targetRepoKey?: string): {
    readonly activeLeases: readonly WriteLeaseRecord[]
  }
  saveConfirmedDecision?(record: ConfirmedDecisionRecord, repoKey?: string): void
  getConfirmedDecision?(decisionId: string, repoKey?: string): ConfirmedDecisionRecord | undefined
  saveConfirmedCardDecision?(cardId: string, record: ConfirmedDecisionRecord, repoKey?: string): void
  listConfirmedDecisions?(limit?: number, repoKey?: string): readonly ConfirmedDecisionRecord[]
  setCardState?(cardId: string, status: 'Confirmed_Decision' | 'Taken_Over_By_Human', repoKey?: string): void
  listCardStates?(repoKey?: string): Readonly<Record<string, 'Confirmed_Decision' | 'Taken_Over_By_Human'>>
  saveAuditReceipt?(receipt: OutboundGovernanceReceipt, repoKey?: string): void
  listAuditReceipts?(limit?: number, repoKey?: string): readonly OutboundGovernanceReceipt[]
  saveAppeal?(appeal: ContributorAppealRecord, repoKey?: string): void
  listAppeals?(status?: string, limit?: number, repoKey?: string): readonly ContributorAppealRecord[]
  ackNotifications?(actorLogin: string, notificationIds: readonly string[], repoKey?: string): void
  listAckedNotificationIds?(actorLogin: string, repoKey?: string): readonly string[]
  getTakeoverGeneration?(ticketId: string, repoKey?: string): number
  listActiveTakeoverTicketIds?(): readonly string[]
  reconcileClosedTarget?(input: {
    readonly source?: 'gitcode' | 'github'
    readonly repo?: string
    readonly targetNumber: number
    readonly isPull: boolean
    readonly state: 'closed' | 'merged'
    readonly operatorLogin?: string
  }): { readonly closedDraftIds: readonly string[]; readonly releasedTakeoverKeys: readonly string[] }
  reconcileDraftsForCardDecision?(input: {
    readonly source?: 'gitcode' | 'github'
    readonly repo?: string
    readonly targetNumbers: readonly number[]
    readonly isPull: boolean
    readonly scenarios: readonly ScenarioId[]
    readonly operatorLogin: string
  }): readonly string[]
}

export interface PersistedCiDiagnosisLike {
  readonly headSha?: string
  readonly kind?: string
  readonly jobName?: string
  readonly gateRuleId?: string
  readonly summary?: string
  readonly suggestedFix?: string
  readonly errorSignals?: readonly string[]
  readonly updatedAt?: string
  readonly resolved?: boolean
  readonly autoFixed?: boolean
  readonly resolvedHeadSha?: string
  readonly previousFailedHeadSha?: string
  readonly previousGateRuleId?: string
  readonly resolvedJobName?: string
  readonly resolvedAt?: string
}

export interface SaDeveloperProfileLike {
  readonly login: string
  readonly trustTier: 'maintainer' | 'trusted' | 'regular' | 'newcomer' | 'restricted'
  readonly score: number
  readonly issuesOpened: number
  readonly prsOpened: number
  readonly prsMerged: number
  readonly duplicates: number
  readonly spamHits: number
  readonly injectionHits: number
  readonly checkFailures: number
  readonly windowCount?: number
  readonly burstCount?: number
  readonly updatedAt?: string
}

export type ReviewCommentVerdict = 'approved' | 'changes_requested' | 'commented'

/** Model reading of one comment: a code review, and whether the author must change code. */
export type ReviewCommentJudgment = {
  readonly review: boolean
  readonly verdict?: ReviewCommentVerdict
}

export interface CreateSaPolicyEngineBridgeHostOptions {
  readonly platform?: 'gitcode' | 'github' | 'atomgit'
  readonly targetBranch?: string
  readonly getRepository: () => string
  /** Optional active forge source (`'gitcode' | 'github'`) used to scope dual-host runtimes (`default:gitcode` vs `default:github`). */
  readonly getPrimarySource?: () => 'gitcode' | 'github'
  readonly policyEngine: SaPolicyEngineBridgeLike
  readonly getForge: () => SaForgeLike | PolicyGatedForge | undefined
  readonly runtime?: SaRuntimeLike
  readonly getIndexedItem?: McpGatewayHost['getIndexedItem']
  readonly getTargetDecisionTrace?: McpGatewayHost['getTargetDecisionTrace']
  readonly listCorpusItems?: () => readonly IndexedCommunityItem[]
  /** When true (SA-mounted runtime), background sidebar refreshes read exclusively from SA local SQLite/corpus state instead of polling GitCode directly. */
  readonly preferLocalCorpus?: boolean
  readonly listMaintainerCards?: () => Promise<readonly MaintainerInboxCard[]> | readonly MaintainerInboxCard[]
  /** Optional reader for SA `ci-doctor` structured SQLite diagnosis cache (`plugin_cache`). */
  readonly getCiDiagnosis?: (prNumber: number) => PersistedCiDiagnosisLike | undefined
  /** @deprecated Kept for older hosts. A cached hypothesis cannot be used in contributor responses. */
  readonly getIssueVerification?: (issueNumber: number) => { readonly verdict?: string; readonly summary?: string } | undefined
  /** Optional live SA `prCheck` / `issueCheck` rule settings. */
  readonly getPrecheckRules?: () => HostPrecheckRules
  /** Optional L1 developer profile reader backed by SA `corpus.sqlite` (`developer_profile` table). */
  readonly getDeveloperProfile?: (login: string) => SaDeveloperProfileLike | undefined
  /** Optional L2 CANN profile enhancer (`dsh-contributor-trust-gate` + `dsh-maintainer-triage`), enabled by default unless `false` or `COMMUNITY_MCP_PROFILE_ENHANCER=0`. */
  readonly profileEnhancer?: CannProfileEnhancer | false
  /** Optional write-through sync back into SA `corpus` & `policyEngine` when MCP live checks detect closed/merged/reopened/updated items. */
  /**
   * Model reading for a comment that is not already a published review.
   * Review-shaped notes and ordinary comments are both decided here.
   * `changes_requested` asks the author to handle the review; other review verdicts only inform them.
   */
  readonly classifyReviewComment?: (input: {
    readonly text: string
    readonly actor: string
    readonly author: string
  }) => Promise<ReviewCommentJudgment | undefined>
  readonly syncObservedItemState?: (item: {
    readonly kind: 'issue' | 'pr'
    readonly number: number
    readonly state?: 'open' | 'closed' | 'merged'
    readonly title?: string
    readonly labels?: readonly string[]
    readonly author?: string
    readonly body?: string
    readonly changedPaths?: readonly string[]
    readonly updatedAt?: string
  }) => { readonly closedDraftIds: readonly string[]; readonly releasedTakeoverKeys: readonly string[] } | void
}

function isPolicyGatedForgeInstance(candidate: unknown): candidate is PolicyGatedForge {
  return Boolean(
    candidate
    && typeof candidate === 'object'
    && 'draftQueue' in candidate
    && Array.isArray((candidate as PolicyGatedForge).draftQueue)
    && typeof (candidate as PolicyGatedForge).withScope === 'function',
  )
}

function createUnconfiguredFallbackForge(getRepository: () => string): SaForgeLike {
  const failUnconfigured = async (): Promise<never> => {
    throw new Error('SA 尚未配置有效的 GitCode / GitHub Forge 写凭据，请先在 SA 平台与凭据面板完成配置。')
  }
  return {
    source: 'gitcode',
    hostLabel: 'GitCode',
    get repository() {
      return getRepository()
    },
    login: 'unconfigured-forge',
    load: failUnconfigured,
    comments: async () => [],
    changedPaths: async () => [],
    maintainers: async () => '',
    comment: failUnconfigured,
    updateComment: failUnconfigured,
    addAssignee: failUnconfigured,
    setLabels: failUnconfigured,
    closeIssue: failUnconfigured,
    closePull: failUnconfigured,
    merge: failUnconfigured,
    readFile: async () => undefined,
    listDirectory: async () => [],
    listRecent: async () => [],
    loadOpenPull: async () => undefined,
    pullFiles: async () => [],
    reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
    publishReview: failUnconfigured,
    prepareReviewWorktree: failUnconfigured,
  }
}

function hydrateSqlDraftsIntoQueue(
  queue: DraftHeldEntry[],
  persistedPending: readonly DraftQueueRecord[],
  persistedAll: readonly DraftQueueRecord[],
  compiled: CompiledPolicy,
): void {
  // A local egress counter is reused after a restart. Never attach an unbound
  // payload to a new SQLite row just because their local counters match.
  const pendingIds = new Set(persistedPending.map(d => d.draftId))
  const persisted = [...persistedAll, ...persistedPending]
  const persistedIds = new Set(persisted.map(d => d.draftId))
  const localIds = new Set(persisted.map(d => d.actionId))
  const present = new Set<string>()
  for (let i = queue.length - 1; i >= 0; i -= 1) {
    const entry = queue[i]!
    const boundId = typeof entry.payload.__draftId === 'string' ? entry.payload.__draftId
      : persistedIds.has(entry.actionId) ? entry.actionId : undefined
    if (!boundId) {
      if (localIds.has(entry.actionId)) queue.splice(i, 1)
      continue
    }
    if (!pendingIds.has(boundId) || present.has(boundId)) {
      queue.splice(i, 1)
      continue
    }
    present.add(boundId)
    if (entry.actionId !== boundId || entry.payload.__draftId !== boundId) {
      queue[i] = { ...entry, actionId: boundId, payload: { ...entry.payload, __draftId: boundId } }
    }
  }

  for (const rec of persistedPending) {
    if (present.has(rec.draftId)) continue
    const rawTarget = rec.payload.targetNumber ?? rec.payload.number
    const targetNumber = typeof rawTarget === 'number'
      ? rawTarget
      : (typeof rawTarget === 'string' && /^\d+$/.test(rawTarget.trim()) ? Number(rawTarget.trim()) : undefined)
    const isPull = rec.payload.isPull !== undefined
      ? Boolean(rec.payload.isPull)
      : (rec.payload.pull !== undefined ? Boolean(rec.payload.pull) : undefined)
    const rbacMaintainers = compiled.service?.rbac?.maintainers ?? []
    const effectiveRouted = [...new Set([...(rec.routedMaintainers ?? []), ...rbacMaintainers].filter(Boolean))]
    queue.push({
      actionId: rec.draftId,
      kind: rec.kind,
      ...(targetNumber !== undefined ? { targetNumber } : {}),
      ...(isPull !== undefined ? { isPull } : {}),
      ...(rec.scenarioId ? { scenarioId: rec.scenarioId } : {}),
      routedMaintainers: effectiveRouted,
      payload: { ...rec.payload, __draftId: rec.draftId },
      createdAt: rec.createdAt,
      trace: {
        snapshotId: compiled.snapshot.snapshotId,
        evaluatedDomainHash: compiled.snapshot.domains.egress,
        baselineCommitSha: compiled.snapshot.baselineCommitSha,
        gate: 'G3_EGRESS',
        effectiveMode: 'draft',
        circuitTripped: false,
        reasonCode: 'HYDRATED_FROM_SA_POLICY_STATE_STORE',
      },
    })
  }
}

/**
 * Adapts `superagent` `Runtime` + `PolicyEngineBridge` (`3fd4ec4+`) into an `McpGatewayHost`.
 */
export function createSaPolicyEngineBridgeGatewayHost(
  options: CreateSaPolicyEngineBridgeHostOptions,
): McpGatewayHost {
  const resolveHostPlatform = (): 'gitcode' | 'github' | 'atomgit' => {
    const src = options.getPrimarySource?.()
    if (src === 'github' || src === 'gitcode') return src
    return options.platform ?? 'atomgit'
  }
  const platform = resolveHostPlatform()
  const fallbackTargetBranch = options.targetBranch ?? 'master'
  const decisions: ConfirmedDecisionRecord[] = []
  const receipts: OutboundGovernanceReceipt[] = []
  const appeals = new Map<string, ContributorAppealRecord>()
  const ackedNoticesByActor = new Map<string, Set<string>>()
  const cardStates = new Map<string, 'Confirmed_Decision' | 'Taken_Over_By_Human'>()
  const ticketGenerations = new Map<string, number>()
  const rawForgeWrapperCache = new WeakMap<object, PolicyGatedForge>()
  let fallbackGatedForge: PolicyGatedForge | undefined
  // List endpoints can omit the roster. An explicit [] means the last assignment was removed.
  type RecentItem = Omit<IndexedCommunityItem, 'assignees'> & { readonly assignees?: readonly string[] }
  // Each bridge belongs to a single repository. Ignore earlier reads once an explicit refresh lands.
  let refreshRevision = 0
  const refreshing = new Map<number, symbol>()
  let cachedRecentItems: { readonly expiresAt: number; readonly items: readonly RecentItem[] } | undefined
  let cachedIssueTemplates: { readonly repoKey: string; readonly expiresAt: number; readonly items: readonly RepoIssueTemplateSummary[] } | undefined
  const cachedPrChangedPaths = new Map<string, readonly string[]>()
  const reviewJudgmentCache = new Map<string, ReviewCommentJudgment>()
  const liveItemMetaCache = new Map<string, {
    readonly expiresAt: number
    readonly kind: 'issue' | 'pr'
    readonly number: number
    readonly state?: 'open' | 'closed' | 'merged'
    readonly title?: string
    readonly labels?: readonly string[]
    readonly assignees?: readonly string[]
    readonly mergeable?: boolean
    readonly headSha?: string
    readonly conflictEpoch?: string
    readonly updatedAt?: string
    readonly commentsLoaded?: boolean
    readonly checkAuthor?: string
    readonly publicCheck?: 'failed' | 'passed'
    readonly targetedIssue?: IndexedCommunityItem
    readonly issueVerification?: ContributorWorkItemStatus['issueVerification']
    readonly platformReviewFeedback?: ContributorWorkItemStatus['prReviewFeedback']
    readonly remediationSummary?: string
    readonly prReviewFeedback?: ContributorWorkItemStatus['prReviewFeedback']
    readonly latestAuthorActivityAt?: string
    readonly latestReviewOrRemediationAt?: string
    readonly authorPushedNewCommit?: boolean
    readonly reviewers?: readonly string[]
    readonly directMentions?: readonly DirectMentionSignal[]
    readonly latestCommentAtByActor?: Readonly<Record<string, string>>
    readonly activityDigest?: TargetActivityDigest
  }>()
  /** Tracks per-item baseline & accumulated activity diffs across cache refreshes (survives `liveItemMetaCache.clear()`). */
  const observedActivityMap = new Map<string, {
    baselineState: 'open' | 'closed' | 'merged'
    baselineLabels: readonly string[]
    addedLabels: string[]
    removedLabels: string[]
    stateChange?: { readonly from: 'open' | 'closed' | 'merged'; readonly to: 'open' | 'closed' | 'merged'; readonly at: string }
    recentComments: readonly TargetActivityCommentSummary[]
    updatedAt: string
    touchedMs: number
  }>()
  const ACTIVITY_DIGEST_TTL_MS = 24 * 3_600_000
  const updateObservedActivity = (
    cacheKey: string,
    input: {
      readonly state?: 'open' | 'closed' | 'merged'
      readonly labels?: readonly string[]
      readonly seedState?: 'open' | 'closed' | 'merged'
      readonly seedLabels?: readonly string[]
      readonly recentComments?: readonly TargetActivityCommentSummary[]
      readonly updatedAt?: string
    },
  ): TargetActivityDigest | undefined => {
    const nowMs = Date.now()
    const nowIso = input.updatedAt || new Date(nowMs).toISOString()
    let rec = observedActivityMap.get(cacheKey)
    if (rec && nowMs - rec.touchedMs > ACTIVITY_DIGEST_TTL_MS) {
      observedActivityMap.delete(cacheKey)
      rec = undefined
    }
    const normLabels = (arr?: readonly string[]): string[] =>
      [...new Set((arr ?? []).map(s => s.trim()).filter(Boolean))]

    if (!rec) {
      const initState = input.seedState ?? input.state ?? 'open'
      const initLabels = normLabels(input.seedLabels ?? input.labels)
      rec = {
        baselineState: initState,
        baselineLabels: initLabels,
        addedLabels: [],
        removedLabels: [],
        recentComments: input.recentComments ?? [],
        updatedAt: nowIso,
        touchedMs: nowMs,
      }
      if (observedActivityMap.size >= 400) {
        const oldest = observedActivityMap.keys().next().value
        if (oldest !== undefined) observedActivityMap.delete(oldest)
      }
      observedActivityMap.set(cacheKey, rec)
    }

    let changed = false
    if (input.state && input.state !== rec.baselineState) {
      if (!rec.stateChange || rec.stateChange.to !== input.state) {
        rec.stateChange = { from: rec.baselineState, to: input.state, at: nowIso }
        changed = true
      }
    } else if (input.state && rec.stateChange && input.state === rec.baselineState) {
      // Returned to baseline state (e.g. closed -> reopened)
      rec.stateChange = { from: rec.stateChange.to, to: input.state, at: nowIso }
      changed = true
    }

    if (input.labels !== undefined) {
      const baseSet = new Set(rec.baselineLabels.map(l => l.toLowerCase()))
      const liveSet = new Set(normLabels(input.labels).map(l => l.toLowerCase()))
      const added = normLabels(input.labels).filter(l => !baseSet.has(l.toLowerCase()))
      const removed = rec.baselineLabels.filter(l => !liveSet.has(l.toLowerCase()))
      if (added.join(',') !== rec.addedLabels.join(',') || removed.join(',') !== rec.removedLabels.join(',')) {
        rec.addedLabels = added
        rec.removedLabels = removed
        changed = true
      }
    }

    if (input.recentComments !== undefined) {
      rec.recentComments = input.recentComments
      if (input.recentComments.length > 0) changed = true
    }

    if (changed) {
      rec.updatedAt = nowIso
      rec.touchedMs = nowMs
    }

    const latestCommentAt = rec.recentComments.at(-1)?.at
    const effectiveUpdatedAt = latestCommentAt && latestCommentAt > rec.updatedAt ? latestCommentAt : rec.updatedAt
    const hasActivity = rec.recentComments.length > 0
      || rec.addedLabels.length > 0
      || rec.removedLabels.length > 0
      || Boolean(rec.stateChange)
    if (!hasActivity) return undefined
    return {
      updatedAt: effectiveUpdatedAt,
      recentComments: rec.recentComments,
      addedLabels: [...rec.addedLabels],
      removedLabels: [...rec.removedLabels],
      ...(rec.stateChange ? { stateChange: rec.stateChange } : {}),
    }
  }
  const isTerminalState = (state: string | undefined): state is 'closed' | 'merged' =>
    state === 'closed' || state === 'merged'

  const makeLiveCacheKey = (kind: 'issue' | 'pr', number: number): string =>
    `${(options.getRepository() || 'default/repo').toLowerCase()}:${kind}:${number}`

  const parseLoadedState = (loaded: Record<string, unknown>): 'open' | 'closed' | 'merged' | undefined => {
    if (loaded.merged === true || Boolean(loaded.mergedAt) || Boolean(loaded.merged_at)) return 'merged'
    const rawState = String(loaded.state ?? '').trim().toLowerCase()
    if (rawState === 'merged') return 'merged'
    if (rawState === 'closed' || rawState === 'rejected') return 'closed'
    if (rawState === 'open' || rawState === 'opened') return 'open'
    return undefined
  }

  const parseLoadedLabels = (loaded: Record<string, unknown>): readonly string[] | undefined => {
    if (!Array.isArray(loaded.labels)) return undefined
    return loaded.labels
      .map(l => (typeof l === 'string' ? l : (l as { name?: string } | null)?.name ?? '').trim())
      .filter(Boolean)
  }

  const parseLoadedAssignees = (loaded: Record<string, unknown>): readonly string[] | undefined => {
    if (!Array.isArray(loaded.assignees)) return undefined
    return loaded.assignees
      .map(a => (typeof a === 'string' ? a : (a as { login?: string } | null)?.login ?? '').trim())
      .filter(Boolean)
  }

  const recordAutoReconcileReceipt = (
    kind: 'issue' | 'pr',
    number: number,
    state: 'closed' | 'merged',
    reconciled: { readonly closedDraftIds: readonly string[]; readonly releasedTakeoverKeys: readonly string[] },
  ): void => {
    if (reconciled.closedDraftIds.length === 0 && reconciled.releasedTakeoverKeys.length === 0) return
    const displayRef = formatCommunityDisplayRef(kind, number)
    const parts: string[] = []
    if (reconciled.closedDraftIds.length > 0) parts.push(`自动结单 ${reconciled.closedDraftIds.length} 条滞留待审草稿`)
    if (reconciled.releasedTakeoverKeys.length > 0) parts.push(`自动解除 ${reconciled.releasedTakeoverKeys.length} 项人工接管冻结`)
    const compiled = options.policyEngine.getCompiled(options.getRepository().trim() || undefined)
    const receipt: OutboundGovernanceReceipt = {
      receiptId: `RCPT-SYNC-${kind.toUpperCase()}-${number}-${Date.now()}`,
      timestamp: new Date().toISOString(),
      repository: options.getRepository() || 'default/repo',
      operatorLogin: `system:target-${state}`,
      operatorRole: 'maintainer',
      action: 'target_state_reconcile',
      targetRef: `${kind === 'pr' ? 'PR' : 'Issue'}#${number}`,
      gateVerdict: `AUTO_SYNC_${state.toUpperCase()}`,
      trace: {
        snapshotId: compiled.snapshot.snapshotId,
        evaluatedDomainHash: compiled.snapshot.domains.egress,
        baselineCommitSha: compiled.snapshot.baselineCommitSha,
        gate: 'G3_EGRESS',
        effectiveMode: 'auto',
        circuitTripped: false,
        reasonCode: state === 'merged' ? 'TARGET_MERGED_AUTO_RECONCILED' : 'TARGET_CLOSED_AUTO_RECONCILED',
      },
      platformNote: `${displayRef} 已${state === 'merged' ? '合入' : '关闭'}，已同步刷新收件箱并${parts.join('、')}。`,
    }
    options.policyEngine.saveAuditReceipt?.(receipt, options.getRepository().trim() || undefined)
    receipts.unshift(receipt)
    if (receipts.length > 500) receipts.length = 500
  }

  const syncObservedToHost = (item: {
    readonly kind: 'issue' | 'pr'
    readonly number: number
    readonly state?: 'open' | 'closed' | 'merged'
    readonly title?: string
    readonly labels?: readonly string[]
    readonly author?: string
    readonly body?: string
    readonly changedPaths?: readonly string[]
    readonly updatedAt?: string
  }): { readonly closedDraftIds: readonly string[]; readonly releasedTakeoverKeys: readonly string[] } => {
    let reconciled: { readonly closedDraftIds: readonly string[]; readonly releasedTakeoverKeys: readonly string[] } | undefined
    if (options.syncObservedItemState) {
      reconciled = options.syncObservedItemState(item) ?? undefined
    } else if (isTerminalState(item.state) && typeof options.policyEngine.reconcileClosedTarget === 'function') {
      reconciled = options.policyEngine.reconcileClosedTarget({
        ...(options.getPrimarySource ? { source: options.getPrimarySource() } : {}),
        repo: options.getRepository(),
        targetNumber: item.number,
        isPull: item.kind === 'pr',
        state: item.state,
      })
    }
    const res = reconciled ?? { closedDraftIds: [], releasedTakeoverKeys: [] }
    if (isTerminalState(item.state)) {
      recordAutoReconcileReceipt(item.kind, item.number, item.state, res)
    }
    return res
  }

  const applyLiveOverlay = (item: IndexedCommunityItem): IndexedCommunityItem => {
    const hit = liveItemMetaCache.get(makeLiveCacheKey(item.kind, item.number))
    if (!hit || hit.expiresAt <= Date.now()) return item
    return {
      ...item,
      ...(hit.state ? { state: hit.state } : {}),
      ...(hit.title ? { title: hit.title } : {}),
      ...(hit.targetedIssue ? { author: hit.targetedIssue.author, body: hit.targetedIssue.body } : {}),
      ...(hit.labels ? { labels: hit.labels } : {}),
      ...(hit.assignees ? { assignees: hit.assignees } : {}),
      ...(hit.updatedAt && parseTimestampMs(hit.updatedAt) > parseTimestampMs(item.updatedAt) ? { updatedAt: hit.updatedAt } : {}),
      ...(hit.headSha ? { headSha: hit.headSha } : {}),
      ...(hit.conflictEpoch ? { conflictEpoch: hit.conflictEpoch } : {}),
      ...(typeof hit.mergeable === 'boolean' ? { mergeable: hit.mergeable } : {}),
    }
  }

  const isTargetKnownClosed = (kind: 'issue' | 'pr', number: number): boolean => {
    const hit = liveItemMetaCache.get(makeLiveCacheKey(kind, number))
    if (hit && hit.expiresAt > Date.now()) return isTerminalState(hit.state)
    const recentMatch = cachedRecentItems?.items.find(i => i.kind === kind && i.number === number)
    if (recentMatch && cachedRecentItems!.expiresAt > Date.now() && isTerminalState(recentMatch.state)) return true
    return false
  }

  const refreshLiveItemState = async (
    kind: 'issue' | 'pr',
    number: number,
    opts?: {
      readonly force?: boolean
      readonly refreshId?: symbol
      readonly authorLogin?: string
      readonly includeComments?: boolean
      readonly seedState?: 'open' | 'closed' | 'merged'
      readonly seedLabels?: readonly string[]
    },
  ): Promise<{
    readonly state?: 'open' | 'closed' | 'merged'
    readonly title?: string
    readonly labels?: readonly string[]
    readonly assignees?: readonly string[]
    readonly mergeable?: boolean
    readonly headSha?: string
    readonly conflictEpoch?: string
    readonly updatedAt?: string
    readonly remediationSummary?: string
    readonly prReviewFeedback?: ContributorWorkItemStatus['prReviewFeedback']
  } | undefined> => {
    const forge = options.getForge()
    if (!forge || typeof forge.load !== 'function') return undefined
    const cacheKey = makeLiveCacheKey(kind, number)
    const now = Date.now()
    const hit = liveItemMetaCache.get(cacheKey)
    if (
      !opts?.force
      && hit
      && hit.expiresAt > now
      && (!opts?.includeComments || isTerminalState(hit.state) || hit.commentsLoaded)
    ) {
      return hit
    }
    const revision = refreshRevision
    const loaded = await forge.load(number, kind === 'pr').catch(() => undefined)
    if (!loaded || typeof loaded !== 'object') return opts?.refreshId ? undefined : hit
    if (kind === 'issue' && (loaded.number !== number || loaded.pullRequest)) return undefined
    if (opts?.refreshId && (!loaded.user?.login || loaded.user.login !== opts.authorLogin)) return undefined
    const rec = loaded as unknown as Record<string, unknown>
    const liveState = parseLoadedState(rec)
    const liveTitle = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : undefined
    const liveLabels = parseLoadedLabels(rec)
    const liveAssignees = parseLoadedAssignees(rec)
    const liveMergeable = typeof rec.mergeable === 'boolean' ? rec.mergeable : undefined
    const liveHeadSha = typeof (rec.head as { sha?: string } | undefined)?.sha === 'string'
      ? (rec.head as { sha: string }).sha.trim()
      : undefined
    const liveUpdatedAt = typeof rec.updatedAt === 'string'
      ? rec.updatedAt
      : (typeof rec.updated_at === 'string' ? rec.updated_at : undefined)
    const liveAuthor = typeof (rec.user as { login?: string } | undefined)?.login === 'string'
      ? (rec.user as { login: string }).login
      : opts?.authorLogin

    const checkLabels = issueCheckLabels(kind === 'issue' ? options.getPrecheckRules?.() : undefined)
    const headChanged = Boolean(liveHeadSha && hit?.headSha && liveHeadSha !== hit.headSha)
    const preservePriorComments = Boolean(
      !isTerminalState(liveState)
      && !headChanged
      && hit?.commentsLoaded
      && !opts?.includeComments,
    )
    const preservePriorIssueComments = kind === 'issue' && preservePriorComments
    let remediationSummary: string | undefined = preservePriorComments ? hit?.remediationSummary : undefined
    let publicCheck: 'failed' | 'passed' | undefined = preservePriorIssueComments ? hit?.publicCheck : undefined
    let prReviewFeedback = isTerminalState(liveState) ? undefined : (preservePriorComments ? (hit?.prReviewFeedback ?? hit?.platformReviewFeedback) : hit?.platformReviewFeedback)
    // Preserve already-loaded comment metadata on metadata-only refreshes so transient or non-comment polls
    // never erase verified `issueVerification` / `publicCheck` / `remediationSummary` for 15 seconds.
    let commentsLoaded = !isTerminalState(liveState) && !headChanged && Boolean(hit?.commentsLoaded)
    let issueVerification: ContributorWorkItemStatus['issueVerification'] = preservePriorIssueComments ? hit?.issueVerification : undefined
    let latestAuthorActivityAt: string | undefined = hit?.latestAuthorActivityAt
    let latestReviewOrRemediationAt: string | undefined = hit?.latestReviewOrRemediationAt
    let authorPushedNewCommit = headChanged || hit?.authorPushedNewCommit
    let reviewers: readonly string[] | undefined = hit?.reviewers
    let directMentions: readonly DirectMentionSignal[] | undefined = hit?.directMentions
    let latestCommentAtByActor: Readonly<Record<string, string>> | undefined = hit?.latestCommentAtByActor
    let recentComments: readonly TargetActivityCommentSummary[] | undefined = hit?.activityDigest?.recentComments
    const effectiveState = liveState ?? hit?.state ?? 'open'
    const effectiveLabels = liveLabels ?? hit?.labels ?? []
    if (opts?.includeComments && effectiveState === 'open' && typeof forge.comments === 'function') {
      const lowerLabels = effectiveLabels.map(l => l.toLowerCase())
      const needsRemediation = lowerLabels.includes(checkLabels.failed)
        || lowerLabels.includes('pr-check-failed')
        || lowerLabels.includes('needs-human-review')
        || lowerLabels.includes('duplicate')
      const loadedComments = await forge.comments(number, kind === 'pr').catch(() => undefined)
      if (loadedComments === undefined) {
        commentsLoaded = false
        if (kind === 'pr' && hit?.platformReviewFeedback) prReviewFeedback = hit.platformReviewFeedback
      } else {
        const comments = loadedComments
        commentsLoaded = true
        if (kind === 'issue') {
          issueVerification = publishedIssueVerification(loadedComments, forge.login, forge.source)
          if (forge.source === 'gitcode' && forge.repository.toLowerCase() === options.getRepository().toLowerCase()
            && loaded.user?.login && loaded.user.login.toLowerCase() !== forge.login.toLowerCase() && liveLabels && liveState === 'open') {
            publicCheck = publishedIssueCheck(loadedComments, forge.login)
          }
        }
        const author = liveAuthor ?? ''
        if (needsRemediation) {
          if (kind === 'issue' && lowerLabels.includes(checkLabels.failed)) {
            // Legacy reports can supply explanatory text. Only a verified result authorizes a repair.
            const report = latestIssueReport(comments, forge.login)
            if (report && publicCheck !== 'passed') remediationSummary = extractGovernanceRemediationSummary([report], author, lowerLabels)
          } else {
            remediationSummary = extractGovernanceRemediationSummary(comments, author, lowerLabels)
          }
        }
        const reviewJudgments = kind === 'pr' ? await reviewJudgmentsFor(comments, author, forge.login) : new Map<string, ReviewCommentJudgment>()
        if (kind === 'pr') {
          prReviewFeedback = extractPublishedPrReviewFeedback(number, comments, author, forge.login, liveHeadSha, reviewJudgments)
        }
        const collab = extractCollaborationCommentSignals(comments, author, liveHeadSha, forge.login, reviewJudgments)
        latestAuthorActivityAt = collab.latestAuthorActivityAt
        latestReviewOrRemediationAt = collab.latestReviewOrRemediationAt
        // Legacy comments have no commit_id. After observing a push, do not recycle an
        // unchanged approval (or an older pipeline event) during the wait for fresh feedback.
        const unchangedReview = !prReviewFeedback || prReviewFeedback.revisionFingerprint === hit?.platformReviewFeedback?.revisionFingerprint
        authorPushedNewCommit = collab.authorPushedNewCommit || Boolean(authorPushedNewCommit && unchangedReview)
        reviewers = collab.reviewers
        directMentions = collab.directMentions
        latestCommentAtByActor = collab.latestCommentAtByActor
        recentComments = collab.recentComments
      }
    }

    if (opts?.refreshId) {
      if (refreshing.get(number) !== opts.refreshId) return undefined
    } else if (kind === 'issue' && (revision !== refreshRevision || refreshing.has(number))) {
      return liveItemMetaCache.get(cacheKey)
    }
    const activityDigest = updateObservedActivity(cacheKey, {
      ...(liveState ? { state: liveState } : {}),
      ...(liveLabels ? { labels: liveLabels } : {}),
      ...(opts?.seedState ? { seedState: opts.seedState } : {}),
      ...(opts?.seedLabels ? { seedLabels: opts.seedLabels } : {}),
      ...(recentComments !== undefined ? { recentComments } : {}),
      ...(liveUpdatedAt ? { updatedAt: liveUpdatedAt } : {}),
    })

    if (liveItemMetaCache.size > 300) {
      const oldest = liveItemMetaCache.keys().next().value
      if (oldest !== undefined) liveItemMetaCache.delete(oldest)
    }
    // A newly created Issue can precede its list entry or fall outside the first page.
    const targetedIssue: IndexedCommunityItem | undefined = opts?.refreshId && liveAuthor && liveState && liveLabels && liveTitle
      ? { kind, number, title: liveTitle, state: liveState, author: liveAuthor, labels: liveLabels,
          body: loaded.body ?? '', assignees: liveAssignees ?? [], changedPaths: [], stage: 'I0', updatedAt: liveUpdatedAt ?? '' }
      : undefined
    const entry = {
      expiresAt: now + 15_000,
      ...(targetedIssue ? { targetedIssue } : {}),
      ...(publicCheck ? { publicCheck, checkAuthor: loaded.user.login } : {}),
      kind,
      number,
      ...(liveState ? { state: liveState } : {}),
      ...(liveTitle ? { title: liveTitle } : {}),
      ...(liveLabels ? { labels: liveLabels } : {}),
      ...(liveAssignees ? { assignees: liveAssignees } : {}),
      ...(liveHeadSha ? { headSha: liveHeadSha } : {}),
      ...(typeof liveMergeable === 'boolean' ? { mergeable: liveMergeable } : {}),
      ...(liveUpdatedAt ? { updatedAt: liveUpdatedAt } : {}),
      ...(commentsLoaded ? { commentsLoaded } : {}),
      ...(issueVerification ? { issueVerification } : {}),
      ...(prReviewFeedback ? { platformReviewFeedback: prReviewFeedback } : {}),
      ...(remediationSummary ? { remediationSummary } : {}),
      ...(prReviewFeedback && !authorPushedNewCommit ? { prReviewFeedback } : {}),
      ...(latestAuthorActivityAt ? { latestAuthorActivityAt } : {}),
      ...(latestReviewOrRemediationAt ? { latestReviewOrRemediationAt } : {}),
      ...(authorPushedNewCommit ? { authorPushedNewCommit } : {}),
      ...(reviewers && reviewers.length > 0 ? { reviewers } : {}),
      ...(directMentions && directMentions.length > 0 ? { directMentions } : {}),
      ...(latestCommentAtByActor && Object.keys(latestCommentAtByActor).length > 0 ? { latestCommentAtByActor } : {}),
      ...(activityDigest ? { activityDigest } : {}),
    }
    liveItemMetaCache.set(cacheKey, entry)

    if (liveState || liveTitle || liveLabels) {
      syncObservedToHost({
        kind,
        number,
        ...(liveState ? { state: liveState } : {}),
        ...(liveTitle ? { title: liveTitle } : {}),
        ...(liveLabels ? { labels: liveLabels } : {}),
        ...(liveAuthor ? { author: liveAuthor } : {}),
        ...(typeof rec.body === 'string' ? { body: rec.body } : {}),
      })
    }
    return entry
  }

  type CollaborationComment = {
    readonly id?: string | number
    readonly rawId?: string | number
    readonly actor: string
    readonly text: string
    readonly at?: string
    readonly reviewState?: string
    readonly commitId?: string
    readonly state?: string
    readonly inReplyTo?: string | number | { readonly id?: string | number }
    readonly replyTo?: string | number | { readonly id?: string | number }
  }

  // Only published platform states and standalone review markers bypass discussion filtering.
  const publishedReviewStates = new Set(['approved', 'approve', 'changes_requested', 'commented', 'comment', 'request_changes', 'dismissed'])
  const aiReviewRx = /<!--\s*dsh-superagent-review(?::[^>]*|\s*)-->|^\s*\*\*(?:Correctness|Security|Maintainability|Performance|Architecture|Style|正确性|安全性|可维护性|性能|架构|规范)\*\*\s*$|^\s*###\s+(?:PR\s*)?(?:增量)?代码评审[^\n]*$|^\s*(?:#{1,6}\s+)?(?:\*\*)?REVIEW\s+SUMMARY(?:\*\*)?\s*[:：]?\s*$/im
  const preferLocalCorpus = Boolean(options.preferLocalCorpus)
  const localVerificationFromTrace = (
    number: number,
    trace?: TargetDecisionTrace,
  ): ContributorWorkItemStatus['issueVerification'] => {
    const events = trace?.pipelineEvents?.events ?? []
    const latestVerify = [...events]
      .filter(e => e.plugin === 'issue-verify')
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id)[0]
    if (!latestVerify) return undefined
    // Respect Gate ③: if an `issue_auto_response` draft is still pending for this Issue, do not leak an unpublished verdict.
    const hasPendingAutoReplyDraft = options.policyEngine.listDrafts('pending', 100).some(d =>
      !d.draftId.startsWith('draft_assisted_fix_')
      && d.scenarioId === 'issue_auto_response'
      && Number(d.payload?.targetNumber) === number
      && !Boolean(d.payload?.isPull)
      && matchesActiveSource(d.payload?.source, d.repoKey),
    )
    if (hasPendingAutoReplyDraft) return undefined
    const rawOutcome = (latestVerify.outcome ?? '').trim().toLowerCase()
    const mappedVerdict = rawOutcome === 'needs_more_info' || rawOutcome === 'needs_info'
      ? 'needs_info'
      : rawOutcome === 'out_of_scope'
        ? 'out_of_scope'
        : rawOutcome === 'already_fixed'
          ? 'already_fixed'
          : rawOutcome === 'expected_behavior'
            ? 'expected_behavior'
            : rawOutcome === 'invalid'
              ? 'invalid'
              : rawOutcome === 'valid'
                ? 'valid'
                : undefined
    if (!mappedVerdict) return undefined
    const summary = latestVerify.detail?.trim() || undefined
    return { verdict: mappedVerdict, ...(summary ? { summary } : {}) }
  }
  const publicVerification = (number: number, trace?: TargetDecisionTrace) => {
    const hit = liveItemMetaCache.get(makeLiveCacheKey('issue', number))
    if (hit && hit.expiresAt > Date.now() && hit.commentsLoaded && hit.state === 'open' && hit.issueVerification) {
      return hit.issueVerification
    }
    if (preferLocalCorpus) {
      return localVerificationFromTrace(number, trace)
    }
    return undefined
  }
  const stripCommentExamples = (text: string): string => text
    .replace(/^\s*>[^\n]*(?:\n|$)/gm, '')
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm, ' ')
    .replace(/(`+)[\s\S]*?\1/g, ' ')
  // Markdown delimiters and CJK prose may touch a mention; ASCII email/local-name prefixes may not.
  const commentMentions = (text: string): string[] => [...text.replace(/<!--[\s\S]*?-->/g, ' ')
    .matchAll(/(?<![A-Za-z0-9_.%+@-])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,38})(?![A-Za-z0-9_-])/g)].map(m => m[1]!)
  const remediationReceiptRx = /<!--\s*dsh-superagent-(?:issue-check|pr-check|issue-verify)(?::[^>]*|\s*)-->/i
  // Forge flattens a published line comment into file:line + the reviewer's standalone heading.
  const inlineAiReviewRx = /^[\p{L}\p{N}_.\-/ ]+\.[A-Za-z0-9_+-]+:\d+\r?\n\*\*[^*\r\n]+\*\*\s+\S/u

  const canPublishReview = (actor: string, botLogin?: string): boolean => {
    if (botLogin && (options.getPrimarySource?.() === 'github'
      ? actor.trim().toLowerCase() === botLogin.trim().toLowerCase() : actor.trim() === botLogin.trim())) return true
    const compiled = options.policyEngine.getCompiled(options.getRepository())
    const identity = resolveRoleFromCompiledPolicy(actor, compiled, new Date().toISOString())
    return identity.role === 'maintainer' || (identity.role === 'committer' && identity.committerScope === 'repo_wide')
  }

  const reviewJudgmentsFor = async (
    comments: readonly CollaborationComment[],
    authorLogin: string,
    botLogin?: string,
  ): Promise<Map<string, ReviewCommentJudgment>> => {
    const classify = options.classifyReviewComment
    const judgments = new Map<string, ReviewCommentJudgment>()
    if (!classify) return judgments
    const author = authorLogin.trim().toLowerCase()
    const bot = botLogin?.trim().toLowerCase()
    // Apply recipient and reply-chain boundaries before sending any text to the model.
    for (const { comment, text, formal, command } of classifyCollaborationComments(comments, authorLogin, botLogin, 'model')) {
      if (comment.id == null) continue
      const actor = comment.actor.trim().toLowerCase()
      if (!actor || actor === author || (bot && actor === bot)) continue
      if (!text || formal || command) continue
      const key = `${comment.id}:${createHash('sha256').update(JSON.stringify([author, actor, text])).digest('hex').slice(0, 16)}`
      let judgment = reviewJudgmentCache.get(key)
      if (!judgment) {
        try {
          judgment = await classify({ text, actor: comment.actor, author: authorLogin }) ?? undefined
        } catch {
          judgment = undefined
        }
        if (judgment) reviewJudgmentCache.set(key, judgment)
      }
      if (judgment) judgments.set(String(comment.id), judgment)
    }
    return judgments
  }

  const classifyCollaborationComments = (comments: readonly CollaborationComment[], authorLogin: string, botLogin: string | undefined, channel: 'model' | 'review' | 'collaboration', judgments?: ReadonlyMap<string, ReviewCommentJudgment>) => {
    const author = authorLogin.trim().toLowerCase()
    const bot = botLogin?.trim().toLowerCase()
    const rows = comments.map(comment => {
      const text = stripCommentExamples(comment.text ?? '').trim()
      const state = (comment.reviewState ?? comment.state)?.trim().toLowerCase()
      const reviewState = state && publishedReviewStates.has(state) ? state : undefined
      const actor = comment.actor.trim().toLowerCase()
      const isRemediationReceipt = remediationReceiptRx.test(text)
      const isAiReview = !isRemediationReceipt && ((aiReviewRx.test(text) && canPublishReview(comment.actor, botLogin))
        || Boolean(bot && actor === bot && inlineAiReviewRx.test(text)))
      const formal = Boolean(reviewState || isAiReview || (channel === 'collaboration' && isRemediationReceipt))
      const mentions = commentMentions(text).map(login => login.toLowerCase())
      const addressesAuthor = actor !== bot && mentions.includes(author)
      const command = /^\s*\/(?:lgtm|approve)\s*$/im.test(text)
      const judgment = comment.id != null ? judgments?.get(String(comment.id)) : undefined
      // A reply to the agent cannot be turned into a task for a different author.
      // If the agent itself authored the PR, require an actual finding, not just a model label.
      const agentIsAuthor = bot && bot === author && addressesAuthor
      const conversation = channel !== 'model' && !formal && (judgment?.review === false
        || (!judgment && addressesAuthor && /[?？]/.test(text) && reviewConclusion(text) === 'commented'))
      const excluded = state === 'pending' || (!formal && (
        Boolean(bot && actor === bot)
        || (conversation && (channel === 'review' || !addressesAuthor))
        || (actor !== author && mentions.length > 0 && !addressesAuthor && !command)
        || (agentIsAuthor && !command && reviewConclusion(text) !== 'changes_requested')
      ))
      // A copied HTML marker cannot bind someone else's prose to the PR head.
      const commit = reviewedCommit(isAiReview ? text : '', comment.commitId)
      return { comment, text, commit, reviewState, isAiReview, isRemediationReceipt, addressesAuthor, command, formal, conversation, judgment, excluded }
    })
    // Resolve reply chains independently of endpoint order or missing timestamps.
    const excludedIds = new Set(rows.filter(r => r.excluded && r.comment.id != null).map(r => String(r.comment.id)))
    let changed = true
    while (changed) {
      changed = false
      for (const row of rows) {
        if (row.excluded || row.formal || row.addressesAuthor || row.comment.actor.trim().toLowerCase() === author) continue
        const targets = [row.comment.inReplyTo, row.comment.replyTo]
          .map(target => typeof target === 'object' ? target?.id : target)
        if (!targets.some(target => target != null && excludedIds.has(String(target)))) continue
        row.excluded = true
        if (row.comment.id != null) excludedIds.add(String(row.comment.id))
        changed = true
      }
    }
    return rows.filter(row => !row.excluded)
      .sort((a, b) => parseTimestampMs(a.comment.at) - parseTimestampMs(b.comment.at))
  }

  const reviewCategoryLabels: Readonly<Record<string, string>> = {
    Correctness: '正确性', Security: '安全性', Maintainability: '可维护性',
    Performance: '性能', Architecture: '架构', Style: '规范',
  }
  const reviewCategoryPattern = Object.entries(reviewCategoryLabels).flatMap(([en, zh]) => [en, zh]).join('|')
  const canonicalReviewCategory = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined
    const trimmed = raw.trim()
    const english = Object.keys(reviewCategoryLabels).find(key => key.toLowerCase() === trimmed.toLowerCase())
    if (english) return english
    return Object.entries(reviewCategoryLabels).find(([, label]) => label === trimmed)?.[0]
  }

  const extractPublishedPrReviewFeedback = (
    prNumber: number,
    comments: readonly CollaborationComment[],
    authorLogin: string,
    botLogin?: string,
    liveHeadSha?: string,
    judgments?: ReadonlyMap<string, ReviewCommentJudgment>,
  ): ContributorWorkItemStatus['prReviewFeedback'] | undefined => {
    const boilerplateRx = /###\s*(?:维护者分诊与指派|PR\s*评审指派确认|负责人指派确认|维护者确认跟踪|同根问题归并确认)/
    const revisionSource: unknown[] = []
    const reviewFindings: { readonly reviewer: string; readonly category?: string; readonly path?: string; readonly line?: number; readonly excerpt: string; readonly updatedAt?: string }[] = []
    let verdict: 'changes_requested' | 'commented' | 'approved' = 'commented'

    let currentHeadReviewed = false
    let blockingReviewAt: number | undefined
    let formalChangeRequested = false
    for (const { comment: c, text: signalText, commit, reviewState, isAiReview, isRemediationReceipt, command, judgment } of classifyCollaborationComments(comments, authorLogin, botLogin, 'review', judgments)) {
      if (commit && liveHeadSha && !matchesReviewedHead(commit, liveHeadSha)) continue
      const text = (c.text ?? '').replace(/^\s*>[^\n]*(?:\n|$)/gm, '').trim()
      if (isRemediationReceipt || (!signalText && !reviewState) || boilerplateRx.test(text)) continue
      const isOtherHuman = c.actor.toLowerCase() !== authorLogin.toLowerCase()
      // Ignore non-review bot comments (e.g. issue-check / pr-check / guard / dedup / auto-responder / delegation acks)
      const isNonReviewPlugin = /<!--\s*dsh-superagent-(?:issue-check|pr-check|guard|dedup|auto-responder|issue-verify|triage|delegation|stale)/i.test(text)
      if (isNonReviewPlugin && !isAiReview && !reviewState) continue
      if (!isAiReview && !reviewState && !isOtherHuman) continue

      const leadingLoc = /^([\p{L}\p{N}_.\-/ ]+\.[A-Za-z0-9_+-]+)(?::(\d+))?\r?\n/u.exec(text)
      const inlineLoc = !leadingLoc ? /`([A-Za-z0-9_.\-\/]+\.[A-Za-z0-9_+-]+):(\d+)`/.exec(text) : undefined
      const findingPath = (leadingLoc?.[1] ?? inlineLoc?.[1])?.trim()
      const rawLine = leadingLoc?.[2] ?? inlineLoc?.[2]
      const findingLine = rawLine && /^\d+$/.test(rawLine) ? Number(rawLine) : undefined
      const bodyWithoutLeadingLoc = leadingLoc ? text.slice(leadingLoc[0].length) : text
      const catMatch = new RegExp(`\\*\\*(${reviewCategoryPattern})\\*\\*|^\\s*\\[?(${reviewCategoryPattern})\\]?(?:[:：]|\\s)`, 'i').exec(bodyWithoutLeadingLoc)
      const category = canonicalReviewCategory(catMatch?.[1] ?? catMatch?.[2])
      const cleaned = bodyWithoutLeadingLoc
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/>\s*This is by an automated agent,\s*not a human\./gi, ' ')
        .replace(/This is by an automated agent,\s*not a human\./gi, ' ')
        .replace(/_经维护者\s*\[?@[^\n_]+原位审阅确认发布_/g, ' ')
        .replace(/^#+\s*/gm, '')
        .replace(/\*\*/g, '')
        .replace(/\s+/g, ' ')
        .trim()
      if (!cleaned && !reviewState) continue

      const bound = Boolean(commit && liveHeadSha) // Mismatching SHAs were discarded above.
      // A model may identify findings but never grant approval or certify a commit.
      const observed = reviewConclusion(signalText, reviewState)
      let conclusion = judgment?.review && judgment.verdict && judgment.verdict !== 'approved' ? judgment.verdict : observed
      if (conclusion === 'approved') {
        const nativeApproval = reviewState === 'approved' || reviewState === 'approve'
        // Preserve trusted legacy reviews when the forge supplies no commit information at all.
        const legacy = !liveHeadSha && !commit && !formalChangeRequested
        const authorized = nativeApproval || isAiReview || ((command || legacy) && canPublishReview(c.actor, botLogin))
        if (!authorized || (!bound && !legacy)) conclusion = 'commented'
      }
      // An unsubstantiated approval is not a new finding on an outstanding review.
      if (verdict === 'changes_requested' && conclusion === 'commented' && (observed === 'approved' || judgment?.verdict === 'approved')) continue
      // When dates are missing or equal, endpoint order alone cannot resolve a change request.
      if (verdict === 'changes_requested' && conclusion === 'approved') {
        if (!blockingReviewAt || !(parseTimestampMs(c.at) > blockingReviewAt)) continue
        formalChangeRequested = false
      }
      if ((conclusion === 'approved' && verdict === 'changes_requested') || (conclusion === 'changes_requested' && verdict === 'approved')) {
        reviewFindings.length = 0
      }
      if (conclusion === 'changes_requested') {
        blockingReviewAt = parseTimestampMs(c.at)
        formalChangeRequested ||= Boolean(reviewState || isAiReview)
      }
      if (bound && reviewState !== 'dismissed' && (isAiReview || reviewState || conclusion === 'approved')) currentHeadReviewed = true
      if (conclusion !== 'commented' || verdict !== 'changes_requested') verdict = conclusion

      revisionSource.push([c.id ?? null, c.at ?? null, c.actor, c.text, reviewState, commit])
      const plainExcerpt = (category ? cleaned.replace(new RegExp(`^(?:\\[?(?:${reviewCategoryPattern})\\]?\\s*[:：]?\\s*)+`, 'i'), '') : cleaned)
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1')
      reviewFindings.push({
        reviewer: isAiReview && !isOtherHuman ? 'AI 评审专家' : c.actor,
        ...(category ? { category } : {}),
        ...(findingPath ? { path: findingPath } : {}),
        ...(findingLine ? { line: findingLine } : {}),
        excerpt: redactDiagnosticText(plainExcerpt, 220),
        ...(c.at ? { updatedAt: c.at } : {}),
      })
    }

    if (reviewFindings.length === 0) return undefined
    const latestFindings = reviewFindings.slice(-5).reverse()
    const reviewers = [...new Set(latestFindings.map(f => f.reviewer))]
    const verdictLabel = verdict === 'changes_requested'
      ? '需修改'
      : verdict === 'approved'
        ? '已批准'
        : '已评论'
    const summary = latestFindings
      .slice(0, 2)
      .map(f => `${f.category ? `[${reviewCategoryLabels[f.category] ?? f.category}] ` : ''}${f.excerpt}`)
      .join('；')
    const repoSlug = options.getRepository().trim()
    const targetPrefix = repoSlug ? `目标 platform=${platform} repository=${repoSlug} ` : ''

    return {
      verdict,
      verdictLabel,
      reviewers,
      ...(currentHeadReviewed ? { currentHeadReviewed } : {}),
      revisionFingerprint: createHash('sha256').update(JSON.stringify(revisionSource)).digest('hex').slice(0, 12),
      findingCount: reviewFindings.length,
      summary: redactDiagnosticText(summary, 280),
      findings: latestFindings,
      localCodingAgentCommand: verdict === 'changes_requested'
        ? `@community-collab ${targetPrefix}PR #${prNumber}：请先核对目标仓库一致，拉取最新代码评审意见并在本地逐项修复、验证后推送更新`
        : '',
    }
  }

  const extractGovernanceRemediationSummary = (
    comments: readonly { readonly actor: string; readonly text: string; readonly at?: string }[],
    authorLogin: string,
    lowerLabels: readonly string[] = [],
  ): string | undefined => {
    // Sort newest-first regardless of platform API sort direction (GitCode returns newest-first, GitHub oldest-first).
    const sorted = [...comments].sort((a, b) => {
      const ta = Date.parse(a.at ?? '')
      const tb = Date.parse(b.at ?? '')
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta
      return 0
    })
    const preferredRx: RegExp[] = []
    if (lowerLabels.includes('issue-check-failed')) {
      preferredRx.push(/<!--\s*dsh-superagent-issue-check\b|###\s*提交内容检查|Issue\s*规范性?检查/i)
    }
    if (lowerLabels.includes('pr-check-failed')) {
      preferredRx.push(/<!--\s*dsh-superagent-pr-check\b|PR\s*规范性?检查/i)
    }
    if (lowerLabels.includes('duplicate')) {
      preferredRx.push(/<!--\s*dsh-superagent-dedup\b|同根查重|疑似重复/i)
    }
    const genericMarkerRx = /<!--\s*(?:dsh-superagent-(?:issue-check|pr-check|guard|dedup)|community-collab:)/i
    let candidate: { readonly actor: string; readonly text: string; readonly at?: string } | undefined
    for (const rx of preferredRx) {
      candidate = sorted.find(c => rx.test(c.text))
      if (candidate) break
    }
    if (!candidate) {
      candidate = sorted.find(c => genericMarkerRx.test(c.text) && !/已核验放行|已通过（维护者放行）|判为独立单放行/.test(c.text))
        ?? sorted.find(c => genericMarkerRx.test(c.text))
        ?? sorted.find(c => c.actor.toLowerCase() !== authorLogin.toLowerCase() && c.text.trim().length > 0)
    }
    if (!candidate) return undefined
    const cleaned = candidate.text
      .replace(/<details[\s\S]*?<\/details>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/This is by an automated agent,\s*not a human\./gi, ' ')
      .replace(/\|[^\n]*\|/g, ' ')
      .replace(/^#+\s*/gm, '')
      .replace(/\*\*/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    return cleaned ? redactDiagnosticText(cleaned, 240) : undefined
  }

  const extractCollaborationCommentSignals = (
    comments: readonly CollaborationComment[],
    authorLogin: string,
    liveHeadSha?: string,
    botLogin?: string,
    judgments?: ReadonlyMap<string, ReviewCommentJudgment>,
  ): {
    readonly latestAuthorActivityAt?: string
    readonly latestReviewOrRemediationAt?: string
    readonly authorPushedNewCommit: boolean
    readonly reviewers: readonly string[]
    readonly directMentions: readonly DirectMentionSignal[]
    readonly latestCommentAtByActor: Readonly<Record<string, string>>
    readonly recentComments: readonly TargetActivityCommentSummary[]
  } => {
    const authorLower = authorLogin.trim().toLowerCase()
    const botLower = (botLogin ?? '').trim().toLowerCase()
    const automatedCommentRx = /<!--\s*dsh-superagent-|This is by an automated agent,\s*not a human\.|###\s*(?:维护者分诊与指派|PR\s*评审指派确认|负责人指派确认|维护者确认跟踪|同根问题归并确认)/i
    const reviewOrRemediationRx = /<!--\s*dsh-superagent-(?:review|issue-check|pr-check|issue-verify)|REQUEST_CHANGES|评审结论|请补充|待整改|未通过|Changes\s+Requested/i
    const latestCommentAtByActor: Record<string, string> = {}
    const reviewers = new Set<string>()
    const mentionsByTarget = new Map<string, DirectMentionSignal>()
    const recentComments: TargetActivityCommentSummary[] = []
    const recentCutoffMs = Date.now() - 7 * 24 * 3_600_000
    let latestAuthorActivityAt: string | undefined
    let latestReviewOrRemediationAt: string | undefined
    let sawOlderCommit = false
    let sawCurrentCommit = false

    for (const { comment: c, text, formal, command, commit, judgment, conversation } of classifyCollaborationComments(comments, authorLogin, botLogin, 'collaboration', judgments)) {
      const actor = (c.actor ?? '').trim()
      const actorLower = actor.toLowerCase()
      const at = (c.at ?? '').trim()
      if (!actor || (!text && !formal)) continue

      // GitCode inline notes from the bot can lack the HTML marker. The review feed already carries them.
      const isAutomated = automatedCommentRx.test(text) || (formal && actorLower === botLower)
      // GitCode can use string IDs and multiple comments may have the same timestamp.
      const commentKey = createHash('sha256').update(JSON.stringify([c.rawId ?? c.id, actor, at, text])).digest('hex').slice(0, 16)
      if (!isAutomated) {
        if (!latestCommentAtByActor[actorLower] || parseTimestampMs(at) >= parseTimestampMs(latestCommentAtByActor[actorLower])) {
          latestCommentAtByActor[actorLower] = at
        }
        const atMs = parseTimestampMs(at)
        if (!Number.isFinite(atMs) || atMs >= recentCutoffMs) {
          const clean = redactDiagnosticText(
            text.replace(/```[\s\S]*?```/g, '[代码]').replace(/<!--[\s\S]*?-->/g, ' ').replace(/\s+/g, ' ').trim(),
            120,
          )
          if (clean) {
            recentComments.push({ commentKey, actor, excerpt: clean, at })
          }
        }
      }

      if (authorLower && actorLower === authorLower && !isAutomated) {
        if (!latestAuthorActivityAt || at >= latestAuthorActivityAt) {
          latestAuthorActivityAt = at
        }
      }

      if (commit && liveHeadSha && !conversation && (formal || actorLower !== authorLower)) {
        if (!matchesReviewedHead(commit, liveHeadSha)) sawOlderCommit = true
        else if (formal || (command && canPublishReview(actor, botLogin)) || reviewConclusion(text) === 'changes_requested') sawCurrentCommit = true
      }

      if (!conversation && (formal || judgment?.review || reviewOrRemediationRx.test(text) || (authorLower && actorLower !== authorLower && !isAutomated && /LGTM|建议修改|需要修改|请修改|问题|bug|nit/i.test(text)))) {
        if (!latestReviewOrRemediationAt || at >= latestReviewOrRemediationAt) {
          latestReviewOrRemediationAt = at
        }
        if (actor && (!authorLower || actorLower !== authorLower) && (!botLower || actorLower !== botLower)) {
          reviewers.add(actor)
        }
      }

      // Both side-thread classification and direct notifications use the same cleaned mention parser.
      if (!isAutomated && actorLower !== botLower) {
        const cleanExcerpt = redactDiagnosticText(text, 160)
        for (const target of commentMentions(text)) {
          const targetLower = target.toLowerCase()
          if (targetLower === actorLower) continue
          // Repeated tags in one comment count once. Keep separate replies within a minute distinct.
          mentionsByTarget.set(targetLower + ':' + commentKey, {
            commentKey,
            mentionedLogin: target,
            actor,
            excerpt: cleanExcerpt,
            at,
          })
        }
      }
    }

    const authorPushedNewCommit = sawOlderCommit && !sawCurrentCommit

    return {
      ...(latestAuthorActivityAt ? { latestAuthorActivityAt } : {}),
      ...(latestReviewOrRemediationAt ? { latestReviewOrRemediationAt } : {}),
      authorPushedNewCommit,
      reviewers: [...reviewers],
      directMentions: [...mentionsByTarget.values()],
      latestCommentAtByActor,
      recentComments: recentComments.slice(-6),
    }
  }

  const matchesActiveSource = (source?: unknown, repoKey?: unknown): boolean => {
    const activeSource = options.getPrimarySource?.()
    if (!activeSource) return true
    const src = typeof source === 'string' ? source.trim().toLowerCase() : ''
    if (src === 'gitcode' || src === 'github') {
      return src === activeSource
    }
    const activeRepo = options.getRepository?.()?.trim().toLowerCase() ?? ''
    const recRepo = typeof repoKey === 'string' ? repoKey.trim().toLowerCase() : ''
    if (activeRepo && activeRepo !== 'default/repo' && recRepo && recRepo !== 'default/repo') {
      return recRepo === activeRepo
    }
    return true
  }

  const matchesDraftScope = (source: unknown, repoKey: unknown): boolean => {
    if (!matchesActiveSource(source, repoKey)) return false
    // Legacy aggregate hosts omit a primary source; peer repository mounts always specify it.
    if (!options.getPrimarySource) return true
    const repository = options.getRepository().trim().toLowerCase()
    return typeof repoKey === 'string' && repoKey.trim().toLowerCase() === repository
  }

  const ticketMatchesActiveSource = (t: {
    readonly channels?: readonly { readonly source?: string; readonly thread?: string }[]
    readonly follows?: readonly { readonly thread: string }[]
  }): boolean => {
    const activeSource = options.getPrimarySource?.()
    if (!activeSource) return true
    const seen = new Set<'gitcode' | 'github'>()
    for (const ch of t.channels ?? []) {
      if (ch.source === 'gitcode' || ch.source === 'github') seen.add(ch.source)
      if (ch.thread?.startsWith('gitcode:')) seen.add('gitcode')
      if (ch.thread?.startsWith('github:')) seen.add('github')
    }
    for (const f of t.follows ?? []) {
      if (f.thread.startsWith('gitcode:')) seen.add('gitcode')
      if (f.thread.startsWith('github:')) seen.add('github')
    }
    return seen.size === 0 || seen.has(activeSource)
  }

  const findBoundOpenSaTickets = (targetNumber: number, isPull: boolean) => {
    return (options.runtime?.store.tickets.open() ?? []).filter(
      t => !t.ended && ticketMatchesActiveSource(t) && isSaTicketBoundToTarget(t, targetNumber, isPull),
    )
  }

  const takeoverMatchesActiveRepo = (rec: { readonly repoKey?: string } | undefined): boolean => {
    const activeRepo = options.getRepository().trim().toLowerCase()
    if (!activeRepo || activeRepo === 'default/repo') return true
    const recRepo = rec?.repoKey?.trim().toLowerCase()
    if (!recRepo || recRepo === 'default/repo') return true
    return recRepo === activeRepo
  }

  const isStoreKeyTakenOverForActiveRepo = (storeKey: string): boolean => {
    if (!options.policyEngine.isTicketTakenOver(storeKey)) return false
    const rec = options.policyEngine.stateStore.getTakeoverSession(storeKey)
    if (!rec) return true
    return (rec.phase === 'taking_over' || rec.phase === 'handed_over') && takeoverMatchesActiveRepo(rec)
  }

  // Existing installations may still have a target-only key. Never drop its active freeze.
  const targetKeys = (kind: 'issue' | 'pr', number: number): string[] => {
    const legacy = `community:${kind}:${number}`
    const source = resolveHostPlatform() === 'github' ? 'github' : 'gitcode'
    const scoped = options.policyEngine.takeoverTargetKey?.(source, options.getRepository(), kind, number)
    return scoped ? [scoped, legacy] : [legacy]
  }

  const isAnyBoundTicketTakenOver = (ticketId?: string, targetNumber?: number, isPull?: boolean): boolean => {
    if (ticketId) {
      const parsed = parseCommunityTargetRef(ticketId)
      if (parsed) {
        if (targetKeys(parsed.kind, parsed.number).some(isStoreKeyTakenOverForActiveRepo)) return true
        if (findBoundOpenSaTickets(parsed.number, parsed.kind === 'pr').some(t => isStoreKeyTakenOverForActiveRepo(t.id))) {
          return true
        }
      } else if (isStoreKeyTakenOverForActiveRepo(ticketId)) {
        return true
      }
    }
    if (typeof targetNumber === 'number' && targetNumber > 0) {
      if (targetKeys(isPull ? 'pr' : 'issue', targetNumber).some(isStoreKeyTakenOverForActiveRepo)) return true
      if (findBoundOpenSaTickets(targetNumber, Boolean(isPull)).some(t => isStoreKeyTakenOverForActiveRepo(t.id))) {
        return true
      }
    }
    return false
  }

  const wrapRawForgeForGateway = (rawForge: SaForgeLike): PolicyGatedForge => {
    return new PolicyGatedForge(rawForge, {
      getCompiledPolicy: () => options.policyEngine.getCompiled(options.getRepository().trim() || undefined),
      circuitBreaker: options.policyEngine.service.core.getCircuitBreaker(),
      isTicketFrozenOrTakenOver: (ticketId, targetNumber, isPull) =>
        isAnyBoundTicketTakenOver(ticketId, targetNumber, isPull),
      isWriteLeaseValid: (leaseId) => {
        const lease = options.policyEngine.stateStore.getWriteLease(leaseId)
        if (!lease || lease.revoked) return false
        return Date.parse(lease.expiresAt) > Date.now()
      },
      throwOnIntercept: false,
    })
  }

  const resolveActiveGatedForge = (): PolicyGatedForge => {
    const candidate = options.getForge()
    let gated: PolicyGatedForge
    if (!candidate) {
      fallbackGatedForge ??= wrapRawForgeForGateway(createUnconfiguredFallbackForge(options.getRepository))
      gated = fallbackGatedForge
    } else if (isPolicyGatedForgeInstance(candidate)) {
      gated = candidate
    } else {
      const existing = rawForgeWrapperCache.get(candidate)
      if (existing) {
        gated = existing
      } else {
        gated = wrapRawForgeForGateway(candidate)
        rawForgeWrapperCache.set(candidate, gated)
      }
    }
    const persistedPending = options.policyEngine.listDrafts('pending', 100)
      .filter(rec => matchesActiveSource(rec.payload?.source, rec.repoKey))
    const persistedRecentAll = options.policyEngine.listDrafts(undefined, 200)
      .filter(rec => matchesActiveSource(rec.payload?.source, rec.repoKey))
    hydrateSqlDraftsIntoQueue(
      gated.draftQueue,
      persistedPending,
      persistedRecentAll,
      options.policyEngine.getCompiled(options.getRepository().trim() || undefined),
    )
    return gated
  }

  // Structural `PolicyGovernanceHub` projection backed directly by `PolicyEngineBridge` + `SqlitePolicyStateStore`
  const hubProjection = {
    currentPolicy: () => options.policyEngine.getCompiled(options.getRepository().trim() || undefined),
    get circuitBreaker(): RuntimeCircuitBreaker {
      return options.policyEngine.service.core.getCircuitBreaker()
    },
    writeLeases: {
      isTicketFrozen: (ticketId: string) => isAnyBoundTicketTakenOver(ticketId),
      takeoverStatus: (ticketId: string): TakeoverSession | undefined => {
        const parsed = parseCommunityTargetRef(ticketId)
        if (parsed) {
          const key = targetKeys(parsed.kind, parsed.number).find(isStoreKeyTakenOverForActiveRepo)
          let rec = key ? options.policyEngine.stateStore.getTakeoverSession(key) : undefined
          if (!rec || (rec.phase !== 'taking_over' && rec.phase !== 'handed_over') || !takeoverMatchesActiveRepo(rec)) {
            rec = undefined
            for (const saTicket of findBoundOpenSaTickets(parsed.number, parsed.kind === 'pr')) {
              const candidate = options.policyEngine.stateStore.getTakeoverSession(saTicket.id)
              if (candidate && (candidate.phase === 'taking_over' || candidate.phase === 'handed_over') && takeoverMatchesActiveRepo(candidate)) {
                rec = candidate
                break
              }
            }
          }
          if (!rec || (rec.phase !== 'taking_over' && rec.phase !== 'handed_over')) {
            return undefined
          }
          return {
            ticketId: parsed.canonicalId,
            state: rec.phase,
            initiatedBy: rec.operatorLogin,
            initiatedAt: rec.startedAt,
            deadlineAt: rec.deadlineAt ?? rec.updatedAt,
            revokedLeaseIds: [],
            pendingInFlightActions: rec.pendingInFlightActions ?? [],
            timedOutWithChecklist: rec.timedOut === true,
            generation: options.policyEngine.getTakeoverGeneration?.(rec.ticketId, options.getRepository().trim() || undefined)
              ?? ticketGenerations.get(rec.ticketId)
              ?? 1,
          }
        }
        const rec = options.policyEngine.stateStore.getTakeoverSession(ticketId)
        if (!rec || (rec.phase !== 'taking_over' && rec.phase !== 'handed_over') || !takeoverMatchesActiveRepo(rec)) {
          return undefined
        }
        return {
          ticketId: rec.ticketId,
          state: rec.phase,
          initiatedBy: rec.operatorLogin,
          initiatedAt: rec.startedAt,
          deadlineAt: rec.deadlineAt ?? rec.updatedAt,
          revokedLeaseIds: [],
          pendingInFlightActions: rec.pendingInFlightActions ?? [],
          timedOutWithChecklist: rec.timedOut === true,
          generation: options.policyEngine.getTakeoverGeneration?.(ticketId, options.getRepository().trim() || undefined) ?? ticketGenerations.get(ticketId) ?? 1,
        }
      },
      initiateTakeover: (input: {
        readonly ticketId: string
        readonly operatorLogin: string
        readonly operatorIsAuthorizedMaintainer: boolean
      }): TakeoverSession => {
        const parsed = parseCommunityTargetRef(input.ticketId)
        const activeLeases = options.policyEngine.auditView?.(undefined, options.getRepository().trim() || undefined).activeLeases ?? []
        if (parsed) {
          const boundSaTickets = findBoundOpenSaTickets(parsed.number, parsed.kind === 'pr')
          const storeKey = targetKeys(parsed.kind, parsed.number)[0]!
          const matchIds = new Set<string>([storeKey, ...boundSaTickets.map(t => t.id)])
          const source = resolveHostPlatform() === 'github' ? 'github' : 'gitcode'
          const revokedLeaseIds = activeLeases
            .filter(l => !l.revoked && (matchIds.has(l.ticketId)
              || l.ticketId.startsWith(`community:${source}:${parsed.kind}:${parsed.number}:`)))
            .map(l => l.leaseId)
          // Persist target-keyed community takeover AND silently freeze/cancel all bound internal SA worker tickets
          const repoScope = options.getRepository().trim() || undefined
          const rec = options.policyEngine.startTakeover(storeKey, input.operatorLogin, undefined, repoScope)
          for (const saTicket of boundSaTickets) {
            options.policyEngine.startTakeover(saTicket.id, input.operatorLogin, undefined, repoScope)
          }
          const gen = options.policyEngine.getTakeoverGeneration?.(storeKey, repoScope)
            ?? ticketGenerations.get(storeKey)
            ?? 1
          return {
            ticketId: parsed.canonicalId,
            state: rec.phase === 'taking_over' ? 'taking_over' : 'handed_over',
            initiatedBy: rec.operatorLogin,
            initiatedAt: rec.startedAt,
            deadlineAt: rec.deadlineAt ?? rec.updatedAt,
            revokedLeaseIds,
            pendingInFlightActions: rec.pendingInFlightActions ?? [],
            timedOutWithChecklist: rec.timedOut === true,
            generation: gen,
          }
        }
        const revokedLeaseIds = activeLeases
          .filter(l => l.ticketId === input.ticketId && !l.revoked)
          .map(l => l.leaseId)
        const rec = options.policyEngine.startTakeover(input.ticketId, input.operatorLogin, undefined, options.getRepository().trim() || undefined)
        const gen = options.policyEngine.getTakeoverGeneration?.(input.ticketId, options.getRepository().trim() || undefined) ?? ticketGenerations.get(input.ticketId) ?? 1
        return {
          ticketId: rec.ticketId,
          state: rec.phase === 'taking_over' ? 'taking_over' : 'handed_over',
          initiatedBy: rec.operatorLogin,
          initiatedAt: rec.startedAt,
          deadlineAt: rec.deadlineAt ?? rec.updatedAt,
          revokedLeaseIds,
          pendingInFlightActions: rec.pendingInFlightActions ?? [],
          timedOutWithChecklist: rec.timedOut === true,
          generation: gen,
        }
      },
      resumeFromHandover: (input: {
        readonly ticketId: string
        readonly operatorLogin: string
        readonly operatorIsAuthorizedMaintainer: boolean
      }): { readonly generation: number } => {
        const parsed = parseCommunityTargetRef(input.ticketId)
        if (parsed) {
          const repoScope = options.getRepository().trim() || undefined
          const keys = targetKeys(parsed.kind, parsed.number).filter(isStoreKeyTakenOverForActiveRepo)
          const storeKey = keys[0] ?? targetKeys(parsed.kind, parsed.number)[0]!
          for (const key of keys) {
            options.policyEngine.resumeTakeover(key, input.operatorLogin, undefined, repoScope)
          }
          for (const saTicket of findBoundOpenSaTickets(parsed.number, parsed.kind === 'pr')) {
            if (options.policyEngine.stateStore.isTicketTakenOver(saTicket.id)) {
              options.policyEngine.resumeTakeover(saTicket.id, input.operatorLogin, undefined, repoScope)
            }
          }
          const persistedGen = options.policyEngine.getTakeoverGeneration?.(storeKey, repoScope)
          const nextGen = persistedGen ?? ((ticketGenerations.get(storeKey) ?? 1) + 1)
          ticketGenerations.set(storeKey, nextGen)
          if (ticketGenerations.size > 1_000) {
            const oldest = ticketGenerations.keys().next().value
            if (oldest !== undefined) ticketGenerations.delete(oldest)
          }
          return { generation: nextGen }
        }
        options.policyEngine.resumeTakeover(input.ticketId, input.operatorLogin, undefined, options.getRepository().trim() || undefined)
        const persistedGen = options.policyEngine.getTakeoverGeneration?.(input.ticketId, options.getRepository().trim() || undefined)
        const nextGen = persistedGen ?? ((ticketGenerations.get(input.ticketId) ?? 1) + 1)
        ticketGenerations.set(input.ticketId, nextGen)
        if (ticketGenerations.size > 1_000) {
          const oldest = ticketGenerations.keys().next().value
          if (oldest !== undefined) ticketGenerations.delete(oldest)
        }
        return { generation: nextGen }
      },
    },
  } as unknown as PolicyGovernanceHub

  const mergeCorpusAndRecentItems = (
    explicit: readonly IndexedCommunityItem[] | undefined,
    recent: readonly RecentItem[] | undefined,
  ): readonly IndexedCommunityItem[] => {
    const byKey = new Map<string, IndexedCommunityItem>()
    for (const item of explicit ?? []) {
      byKey.set(`${item.kind}:${item.number}`, item)
    }
    for (const [cacheKey, entry] of liveItemMetaCache) {
      if (!entry.targetedIssue || entry.expiresAt <= Date.now() || cacheKey !== makeLiveCacheKey('issue', entry.number)) continue
      const key = 'issue:' + entry.number
      if (!byKey.has(key)) byKey.set(key, entry.targetedIssue)
    }
    for (const item of recent ?? []) {
      const k = `${item.kind}:${item.number}`
      const prev = byKey.get(k)
      byKey.set(k, prev
        ? {
            ...prev,
            title: item.title || prev.title,
            body: item.body || prev.body,
            state: item.state,
            author: item.author || prev.author,
            labels: item.labels,
            assignees: item.assignees ?? prev.assignees,
            changedPaths: item.changedPaths.length > 0 ? item.changedPaths : prev.changedPaths,
            updatedAt: item.updatedAt || prev.updatedAt,
          }
        : { ...item, assignees: item.assignees ?? [] })
    }
    return [...byKey.values()].map(applyLiveOverlay)
  }

  let recentItemsInFlight: Promise<readonly RecentItem[] | undefined> | undefined
  const loadCorpusItemsAsync = async (): Promise<readonly IndexedCommunityItem[]> => {
    const explicit = options.listCorpusItems?.() ?? []
    if (preferLocalCorpus && options.listCorpusItems) {
      return mergeCorpusAndRecentItems(explicit, undefined)
    }
    const forge = options.getForge()
    const listRecentFn = forge && 'listRecent' in forge && typeof (forge as SaForgeLike).listRecent === 'function'
      ? (forge as SaForgeLike).listRecent!.bind(forge)
      : undefined
    if (!listRecentFn) {
      return mergeCorpusAndRecentItems(explicit, undefined)
    }
    const now = Date.now()
    if (!cachedRecentItems || cachedRecentItems.expiresAt <= now) {
      const revision = refreshRevision
      if (!recentItemsInFlight) {
        recentItemsInFlight = listRecentFn(40)
          .then(rawList => {
            if (!rawList) return undefined
            return rawList.flatMap((raw): RecentItem[] => {
              const item = coerceForgeCorpusItem(raw)
              if (!item) return []
              return [Array.isArray(raw.assignees) ? item : { ...item, assignees: undefined }]
            })
          })
          .catch(() => undefined)
          .finally(() => { recentItemsInFlight = undefined })
      }
      const normalized = await recentItemsInFlight
      if (!normalized) {
        // Never overwrite cache with an empty list on transient API failure/rate-limit; keep prior snapshot.
        return mergeCorpusAndRecentItems(explicit, cachedRecentItems?.items)
      }
      if (revision !== refreshRevision) return mergeCorpusAndRecentItems(options.listCorpusItems?.(), cachedRecentItems?.items)
      cachedRecentItems = { expiresAt: Date.now() + 15_000, items: normalized }
      // Write back newly discovered closed/merged, reopened, or updated items into SA corpus & policyEngine
      const explicitMap = new Map(explicit.map(i => [`${i.kind}:${i.number}`, i]))
      for (const item of normalized) {
        const prev = explicitMap.get(`${item.kind}:${item.number}`)
        const changedState = !prev || prev.state !== item.state
        const changedTitle = Boolean(prev && item.title && prev.title !== item.title)
        const changedLabels = Boolean(prev && (prev.labels.length !== item.labels.length || prev.labels.some((l, idx) => l !== item.labels[idx])))
        if (isTerminalState(item.state) || changedState || changedTitle || changedLabels) {
          const target = liveItemMetaCache.get(makeLiveCacheKey(item.kind, item.number))
          if (target?.targetedIssue && target.expiresAt > now) continue
          syncObservedToHost({
            kind: item.kind,
            number: item.number,
            state: item.state,
            title: item.title,
            labels: item.labels,
            author: item.author,
            body: item.body,
            changedPaths: item.changedPaths,
            updatedAt: item.updatedAt,
          })
        }
      }
    }
    return mergeCorpusAndRecentItems(explicit, cachedRecentItems.items)
  }

  const listIndexedItemsSync = (): readonly IndexedCommunityItem[] =>
    mergeCorpusAndRecentItems(options.listCorpusItems?.(), cachedRecentItems?.items).map(item => {
      const hit = liveItemMetaCache.get(makeLiveCacheKey(item.kind, item.number))
      return hit && hit.expiresAt > Date.now() ? { ...item, stage: effectiveItemStage(item, hit.prReviewFeedback?.verdict, hit.prReviewFeedback?.currentHeadReviewed) } : item
    })

  /**
   * Projects open community work items (GitCode / GitHub Issues & PRs) keyed exclusively by
   * public community refs (`issue#N` / `pr#N`). SA internal worker `Ticket` IDs and unbound
   * internal tickets are intentionally never disclosed to developers or maintainers.
   */
  const listOpenGoalTickets = (): readonly OpenGoalTicketSummary[] => {
    const out: OpenGoalTicketSummary[] = []
    const seen = new Set<string>()
    const openSaTickets = (options.runtime?.store.tickets.open() ?? []).filter(t => !t.ended && ticketMatchesActiveSource(t))
    const corpusOpen = listIndexedItemsSync().filter(ci => ci.state === 'open')

    for (const item of corpusOpen) {
      const targetRef = formatCommunityTargetRef(item.kind, item.number)
      if (seen.has(targetRef)) continue
      seen.add(targetRef)
      const boundSa = openSaTickets.find(t => isSaTicketBoundToTarget(t, item.number, item.kind === 'pr'))
      const stage = boundSa?.stage ? normalizeWorkflowStage(boundSa.stage, item.stage) : item.stage
      out.push({
        ticketId: targetRef,
        title: item.title,
        stage,
        ...(item.kind === 'issue' ? { primaryIssueNumber: item.number } : {}),
        targetKind: item.kind,
        targetNumbers: [item.number],
        boundTargets: [{ kind: item.kind, number: item.number }],
        requiredDeliverables: item.kind === 'pr' ? ['代码评审确认', '门禁检查通过'] : ['复现信息确认', '关联修复 PR'],
        neededContribution: item.kind === 'pr' ? '协助评审改动边界或补充回归用例' : '补充最小复现或提交关联修复 PR',
      })
    }

    // Also project community Issues/PRs bound to active SA work not yet present in the corpus snapshot
    for (const t of openSaTickets) {
      const extracted = extractSaTicketThreadTargets(t)
      if (!extracted.kind || extracted.numbers.length === 0) continue
      const primaryNum = extracted.numbers[0]!
      if (isTargetKnownClosed(extracted.kind, primaryNum)) continue
      const targetRef = formatCommunityTargetRef(extracted.kind, primaryNum)
      if (seen.has(targetRef)) continue
      seen.add(targetRef)
      const isPull = extracted.kind === 'pr'
      const stage = resolveWorkflowStage({
        kind: isPull ? 'pr' : 'issue',
        rawStage: t.stage,
        ticketDelivery: Boolean(t.delivery),
        ticketActive: Boolean(t.attention || (Array.isArray(t.assignments) && t.assignments.length > 0)),
      })
      const firstIssue = extracted.allBindings.find(b => b.kind === 'issue')
      out.push({
        ticketId: targetRef,
        title: t.title,
        stage,
        ...(firstIssue !== undefined ? { primaryIssueNumber: firstIssue.number } : {}),
        targetKind: extracted.kind,
        targetNumbers: extracted.numbers,
        boundTargets: extractAllSaTicketThreadBindings(t),
        requiredDeliverables: isPull ? ['代码评审确认', '门禁检查通过'] : ['复现信息确认', '关联修复 PR'],
        neededContribution: isPull ? '协助评审改动边界或补充回归用例' : '补充最小复现或提交关联修复 PR',
      })
    }

    return out
  }

  const listActiveTakeovers = (): readonly TakeoverSession[] => {
    const stateStoreWithTakeovers = options.policyEngine.stateStore as unknown as {
      listActiveTakeoverTicketIds?: () => readonly string[]
    }
    const rawIds: readonly string[] = options.policyEngine.listActiveTakeoverTicketIds?.()
      ?? (typeof stateStoreWithTakeovers.listActiveTakeoverTicketIds === 'function'
        ? stateStoreWithTakeovers.listActiveTakeoverTicketIds()
        : [])
    if (rawIds.length === 0) return []
    const openSaTickets = (options.runtime?.store.tickets.open() ?? []).filter(t => !t.ended && ticketMatchesActiveSource(t))
    const byPublicId = new Map<string, TakeoverSession>()
    for (const rawId of rawIds) {
      const scoped = /^community:(github|gitcode):[^:]+:(issue|pr):(\d+)$/.exec(rawId)
      if (scoped && !targetKeys(scoped[2] === 'pr' ? 'pr' : 'issue', Number(scoped[3])).includes(rawId)) continue
      const parsed = parseCommunityTargetRef(scoped ? `${scoped[2]}#${scoped[3]}` : rawId)
      if (parsed) {
        if (isTargetKnownClosed(parsed.kind, parsed.number)) continue
        const session = hubProjection.writeLeases.takeoverStatus(parsed.canonicalId)
        if (session && !byPublicId.has(parsed.canonicalId)) {
          byPublicId.set(parsed.canonicalId, session)
        }
        continue
      }
      // Translate internal SA worker ticket takeovers (e.g. initiated from Admin Panel) into public community Issue/PR refs;
      // unbound internal SA worker tickets are never exposed to developers or maintainers.
      const boundSa = openSaTickets.find(t => t.id === rawId)
      if (!boundSa) continue
      const extracted = extractSaTicketThreadTargets(boundSa)
      if (!extracted.kind || extracted.numbers.length === 0) continue
      if (isTargetKnownClosed(extracted.kind, extracted.numbers[0]!)) continue
      const publicRef = formatCommunityTargetRef(extracted.kind, extracted.numbers[0]!)
      if (byPublicId.has(publicRef)) continue
      const session = hubProjection.writeLeases.takeoverStatus(publicRef)
      if (session) byPublicId.set(publicRef, session)
    }
    return [...byPublicId.values()]
  }

  // Reuse platform comments within their TTL but re-read local public events when a review
  // finishes. A new verdict can arrive between two calls for the same PR and commit.
  const resolveLiveReview = async (number: number, availableTrace?: TargetDecisionTrace) => {
    const key = makeLiveCacheKey('pr', number)
    const cached = liveItemMetaCache.get(key)
    if (isTerminalState(cached?.state)) return undefined
    const trace = availableTrace ?? await options.getTargetDecisionTrace?.('pr', number, 'public')
    const feedback = resolveReviewFeedback(cached?.platformReviewFeedback ?? trace?.prReviewFeedback,
      trace?.pipelineEvents.events ?? [], { number, repository: options.getRepository(), platform, reviewPendingForHead: cached?.authorPushedNewCommit })
    if (cached && liveItemMetaCache.get(key) === cached) liveItemMetaCache.set(key, { ...cached, prReviewFeedback: feedback })
    return feedback
  }

  const syncLiveStates = async (): Promise<void> => {
    // When backed by SA's own single-source polling & write-through corpus, background sidebar refreshes must NOT
    // fan out 15+ remote GitCode API calls every 15s (which causes 429 rate limits under multi-pane sidebars).
    if (preferLocalCorpus) return
    const mergedCorpus = await loadCorpusItemsAsync()
    const targets = new Map<string, { readonly kind: 'issue' | 'pr'; readonly number: number }>()
    const addTarget = (kind: 'issue' | 'pr', number: number | undefined): void => {
      if (!number || !Number.isInteger(number) || number <= 0) return
      const key = `${kind}:${number}`
      if (!targets.has(key)) targets.set(key, { kind, number })
    }

    // 1. Targets referenced by pending Gate ③ drafts
    for (const d of options.policyEngine.listDrafts('pending', 100)) {
      if (!matchesActiveSource(d.payload?.source, d.repoKey)) continue
      const num = typeof d.payload?.targetNumber === 'number' ? d.payload.targetNumber : undefined
      addTarget(d.payload?.isPull ? 'pr' : 'issue', num)
    }
    // 2. Targets referenced by active takeovers
    for (const tk of listActiveTakeovers()) {
      const parsed = parseCommunityTargetRef(tk.ticketId)
      if (parsed) addTarget(parsed.kind, parsed.number)
    }
    // 3. Targets referenced by open SA worker tickets
    for (const t of (options.runtime?.store.tickets.open() ?? []).filter(tk => !tk.ended && ticketMatchesActiveSource(tk))) {
      const extracted = extractSaTicketThreadTargets(t)
      if (extracted.kind && extracted.numbers[0]) addTarget(extracted.kind, extracted.numbers[0])
    }
    // 4. Open corpus items triggering static maintainer cards, open PRs, assigned/remediation threads, plus recently updated open issues
    const failedIssueLabel = issueCheckLabels(options.getPrecheckRules?.()).failed
    const openByRecency = [...mergedCorpus]
      .filter(ci => ci.state === 'open')
      .sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt))
    for (const ci of openByRecency) {
      if (
        ci.kind === 'pr'
        || ci.assignees.length > 0
        || ci.labels.includes('needs-human-review')
        || ci.labels.includes('duplicate')
        || ci.labels.some(l => l.toLowerCase() === failedIssueLabel)
        || ci.labels.includes('pr-check-failed')
      ) {
        addTarget(ci.kind, ci.number)
      }
    }
    for (const ci of openByRecency) {
      if (targets.size >= 15) break
      addTarget(ci.kind, ci.number)
    }

    // Bounded live reconciliation (up to 15 targets per 15s cache window; top 12 also extract comment collaboration signals)
    const batch = [...targets.values()].slice(0, 15)
    if (batch.length > 0) {
      const corpusLookup = new Map(mergedCorpus.map(ci => [`${ci.kind}:${ci.number}`, ci]))
      await Promise.all(
        batch.map(async (t, idx) => {
          const seed = corpusLookup.get(`${t.kind}:${t.number}`)
          await refreshLiveItemState(t.kind, t.number, {
            authorLogin: seed?.author,
            ...(seed?.state ? { seedState: seed.state } : {}),
            ...(seed?.labels ? { seedLabels: seed.labels } : {}),
            includeComments: idx < 12,
          })
          if (t.kind === 'pr' && idx < 12) await resolveLiveReview(t.number)
        }),
      )
    }
  }

  const toCollaborationSignal = (
    entry: {
      readonly kind: 'issue' | 'pr'
      readonly number: number
      readonly mergeable?: boolean
      readonly headSha?: string
      readonly conflictEpoch?: string
      readonly prReviewFeedback?: ContributorWorkItemStatus['prReviewFeedback']
      readonly issueVerification?: ContributorWorkItemStatus['issueVerification']
      readonly latestAuthorActivityAt?: string
      readonly latestReviewOrRemediationAt?: string
      readonly authorPushedNewCommit?: boolean
      readonly reviewers?: readonly string[]
      readonly directMentions?: readonly DirectMentionSignal[]
      readonly latestCommentAtByActor?: Readonly<Record<string, string>>
      readonly activityDigest?: TargetActivityDigest
    },
  ): TargetCollaborationSignals => ({
    kind: entry.kind,
    number: entry.number,
    ...(entry.headSha ? { headSha: entry.headSha } : {}),
    ...(entry.conflictEpoch ? { conflictEpoch: entry.conflictEpoch } : {}),
    ...(typeof entry.mergeable === 'boolean' ? { mergeable: entry.mergeable } : {}),
    ...(entry.prReviewFeedback ? { prReviewFeedback: entry.prReviewFeedback } : {}),
    ...(entry.issueVerification ? { issueVerification: entry.issueVerification } : {}),
    ...(entry.latestAuthorActivityAt ? { latestAuthorActivityAt: entry.latestAuthorActivityAt } : {}),
    ...(entry.latestReviewOrRemediationAt ? { latestReviewOrRemediationAt: entry.latestReviewOrRemediationAt } : {}),
    ...(entry.authorPushedNewCommit ? { authorPushedNewCommit: entry.authorPushedNewCommit } : {}),
    ...(entry.reviewers && entry.reviewers.length > 0 ? { reviewers: entry.reviewers } : {}),
    ...(entry.directMentions && entry.directMentions.length > 0 ? { directMentions: entry.directMentions } : {}),
    ...(entry.latestCommentAtByActor ? { latestCommentAtByActor: entry.latestCommentAtByActor } : {}),
    ...(entry.activityDigest ? { activityDigest: entry.activityDigest } : {}),
  })

  const getIssueCheck = (number: number, login: string): IssueCheckResult => {
    const hit = liveItemMetaCache.get(makeLiveCacheKey('issue', number))
    if (resolveHostPlatform() !== 'gitcode' || !login || hit?.checkAuthor?.toLowerCase() !== login.toLowerCase() || !hit.publicCheck
      || hit.expiresAt <= Date.now() || hit.state !== 'open' || !hit.commentsLoaded) return { status: 'pending' }
    const labels = hit.labels?.map(label => label.toLowerCase()) ?? []
    const rules = options.getPrecheckRules?.()
    const check = issueCheckLabels(rules)
    if (!labels.includes(check[hit.publicCheck]) || (labels.includes(check.failed) && labels.includes(check.passed))) return { status: 'pending' }
    if (hit.publicCheck === 'passed') return { status: 'passed' }
    if (rules?.issueCheckEnabled === false || labels.includes('duplicate') || labels.includes('needs-human-review')
      || isAnyBoundTicketTakenOver(undefined, number, false)) return { status: 'pending' }
    return {
      status: 'failed',
      action: { action: 'fix_issue_template', platform: 'gitcode', repository: options.getRepository(), kind: 'issue', number },
    }
  }

  const refreshIssueCheck = async (number: number, login: string): Promise<IssueCheckResult> => {
    const key = makeLiveCacheKey('issue', number)
    const refreshId = Symbol()
    refreshing.set(number, refreshId)
    try {
      const fresh = await refreshLiveItemState('issue', number, { force: true, includeComments: true, refreshId, authorLogin: login })
      if (refreshing.get(number) !== refreshId) return { status: 'pending' }
      refreshRevision++
      cachedRecentItems = undefined
      if (!fresh) liveItemMetaCache.delete(key)
      return getIssueCheck(number, login)
    } finally {
      if (refreshing.get(number) === refreshId) refreshing.delete(number)
    }
  }

  const getPolicyInspection = (snapshot: CompiledPolicy['snapshot']) => {
    const repo = options.getRepository().trim()
    const view = options.policyEngine.effectiveView(undefined, repo || undefined)
    if ((repo && view.repoKey.toLowerCase() !== repo.toLowerCase())
      || (view.snapshot && (view.snapshot.snapshotId !== snapshot.snapshotId || view.snapshot.repoKey !== snapshot.repoKey))) {
      return { currentRepoPolicyYaml: '' }
    }
    const raw = view.repoPolicy.found && view.repoPolicy.rawYaml
    return {
      currentRepoPolicyYaml: raw && raw.trim() ? raw : view.effectiveYaml,
      ...(view.snapshot && view.fieldComparisons ? { fieldComparisons: view.fieldComparisons } : {}),
    }
  }

  return {
    get platform(): 'gitcode' | 'github' | 'atomgit' {
      return resolveHostPlatform()
    },
    get repository(): string {
      return options.getRepository() || 'default/repo'
    },
    get targetBranch(): string {
      return options.policyEngine.getCompiled(options.getRepository().trim() || undefined).snapshot.targetBranch || fallbackTargetBranch
    },
    get hub(): PolicyGovernanceHub {
      return hubProjection
    },
    get gatedForge(): PolicyGatedForge {
      return resolveActiveGatedForge()
    },
    getOrgBaseline: () => options.policyEngine.service.core.getOrgBaseline(),
    getPolicyInspection,
    getRawPolicyYaml: () => getPolicyInspection(hubProjection.currentPolicy().snapshot).currentRepoPolicyYaml,
    getPolicyCompileContext: (): HostPolicyCompileContext => {
      // Authentication also uses this context. Avoid loading the private Policy Center view for a public read.
      return { baselineCommitSha: hubProjection.currentPolicy().snapshot.baselineCommitSha }
    },
    ...(options.getPrecheckRules ? { getPrecheckRules: options.getPrecheckRules } : {}),
    async loadRepoIssueTemplates(): Promise<readonly RepoIssueTemplateSummary[]> {
      const repoKey = (options.getRepository() || 'default/repo').toLowerCase()
      const now = Date.now()
      if (cachedIssueTemplates && cachedIssueTemplates.repoKey === repoKey && cachedIssueTemplates.expiresAt > now) {
        return cachedIssueTemplates.items
      }
      const forge = options.getForge()
      if (!forge || typeof forge.listDirectory !== 'function' || typeof forge.readFile !== 'function') {
        return []
      }
      const summarize = (fileName: string, raw: string): RepoIssueTemplateSummary | undefined => {
        try {
          const template = parseTemplateFile(fileName, raw)
          if (!template) return undefined
          const required = checkFields(template).filter(field => field.required || field.requiredOptions.length)
          const dropdowns = required.filter(field => field.kind === 'dropdown' && field.options.length)
            .map(({ label, options, multiple }) => ({ label, options, multiple: multiple === true }))
          const titlePrefix = template.title.trim()
          return {
            fileName, name: template.name,
            ...(titlePrefix ? { titlePrefix } : {}),
            requiredFields: [...new Set(required.map(field => field.label))],
            ...(dropdowns.length ? { dropdowns } : {}),
          }
        } catch {
          // One malformed form must not hide the other valid templates in the directory.
          return undefined
        }
      }

      const dirs = options.getPrimarySource?.() === 'github'
        ? ['.github/ISSUE_TEMPLATE', '.gitcode/ISSUE_TEMPLATE']
        : ['.gitcode/ISSUE_TEMPLATE', '.github/ISSUE_TEMPLATE']
      const templates: RepoIssueTemplateSummary[] = []
      let anyDirSucceeded = false
      for (const dir of dirs) {
        const entries = await forge.listDirectory(dir).catch(() => undefined)
        if (entries === undefined) continue
        anyDirSucceeded = true
        const candidateFiles = entries
          .filter(e => e.type === 'file' && /\.(?:ya?ml|md)$/i.test(e.name) && !/^config\.ya?ml$/i.test(e.name))
        // Limit concurrency, not the set of templates checked by the server.
        for (let start = 0; start < candidateFiles.length; start += 6) {
          const loaded = await Promise.all(candidateFiles.slice(start, start + 6).map(async f => {
            const content = await forge.readFile(f.path).catch(() => undefined)
            return content ? summarize(f.name, content) : undefined
          }))
          for (const tpl of loaded) {
            if (tpl) templates.push(tpl)
          }
        }
        if (templates.length > 0) break
      }

      if (!anyDirSucceeded && cachedIssueTemplates && cachedIssueTemplates.repoKey === repoKey) {
        return cachedIssueTemplates.items
      }
      if (anyDirSucceeded) {
        cachedIssueTemplates = { repoKey, expiresAt: now + 60_000, items: templates }
      }
      return templates
    },
    getDraftResolution(actionId) {
      // Exact globally unique draft ID first; source/repository constrain legacy action IDs.
      const drafts = (options.policyEngine.stateStore.listDrafts?.() ?? options.policyEngine.listDrafts()).filter(d => matchesDraftScope(d.payload.source, d.repoKey))
      const legacy = drafts.filter(d => d.actionId === actionId)
      const draft = drafts.find(d => d.draftId === actionId) ?? (legacy.length === 1 ? legacy[0] : undefined)
      if (!draft || draft.status === 'pending') return undefined
      const rawTarget = draft.payload.targetNumber ?? draft.payload.number
      const targetNumber = typeof rawTarget === 'number' ? rawTarget : typeof rawTarget === 'string' && /^\d+$/.test(rawTarget) ? Number(rawTarget) : undefined
      return {
        status: draft.status === 'approved' ? 'approved' : 'discarded',
        operatorLogin: draft.resolvedBy, resolvedAt: draft.resolvedAt,
        targetNumber,
        isPull: Boolean(draft.payload.isPull),
      }
    },
    onHeldDraftResolved(actionId, decision, operatorLogin) {
      const mappedStatus = decision === 'approve' ? 'approved' : 'rejected'
      const pendingList = options.policyEngine.listDrafts('pending', 100).filter(d => matchesDraftScope(d.payload.source, d.repoKey))
      // Legacy local IDs are allowed only for unambiguous read-only history.
      const pending = pendingList.find(p => p.draftId === actionId)
      if (pending) options.policyEngine.stateStore.updateDraftStatus(pending.draftId, mappedStatus, operatorLogin)
    },
    ...(typeof options.policyEngine.resolveDraft === 'function' ? {
      async executeHeldDraftAction(params: {
        readonly actionId: string
        readonly kind: string
        readonly operatorLogin: string
        readonly decision?: 'approve' | 'discard'
        readonly editedBody?: string
        readonly override?: DraftDecisionOverrideInput
        readonly changedPaths?: readonly string[]
      }) {
        const pendingList = options.policyEngine.listDrafts('pending', 100).filter(d => matchesDraftScope(d.payload.source, d.repoKey))
        const pending = pendingList.find(d => d.draftId === params.actionId)
        if (!pending) {
          const resolved = (options.policyEngine.stateStore.listDrafts?.() ?? options.policyEngine.listDrafts()).find(d => matchesDraftScope(d.payload.source, d.repoKey) && d.draftId === params.actionId && d.status !== 'pending')
          return { ok: false, code: resolved ? 'DRAFT_ALREADY_HANDLED' : 'DRAFT_NOT_FOUND', error: resolved
            ? `该待审事项已由 @${resolved.resolvedBy ?? '其他维护者'} 处理完成，无需重复操作。`
            : '待审事项不存在，请刷新列表。', ...(resolved ? { details: { handledBy: resolved.resolvedBy, handledAt: resolved.resolvedAt, handledDecision: resolved.status } } : {}) }
        }
        const saDecision = params.decision === 'discard' ? 'rejected' : 'approved'
        const pendingTargetNum = typeof pending.payload?.targetNumber === 'number' ? pending.payload.targetNumber : undefined
        const pendingIsPull = Boolean(pending.payload?.isPull)
        if (saDecision === 'approved' && !params.override?.skipPublicWrite && pendingTargetNum) {
          const liveTarget = await refreshLiveItemState(pendingIsPull ? 'pr' : 'issue', pendingTargetNum, { force: true })
          if (liveTarget && isTerminalState(liveTarget.state)) {
            const label = formatCommunityDisplayRef(pendingIsPull ? 'pr' : 'issue', pendingTargetNum)
            const verb = liveTarget.state === 'merged' ? '已合入' : '已关闭'
            return {
              ok: true,
              note: `${label} 当前${verb}，已自动结单，无需重复操作。`,
            }
          }
        }
        const res = await options.policyEngine.resolveDraft!({
          draftId: pending.draftId,
          decision: saDecision,
          operatorLogin: params.operatorLogin,
          ...(params.editedBody !== undefined ? { editedBody: params.editedBody } : {}),
          ...(params.changedPaths?.length ? { changedPaths: params.changedPaths } : {}),
          ...(params.override ? {
            override: {
              ...(params.override.finalOutcome ? { outcome: params.override.finalOutcome } : {}),
              ...(params.override.addLabels !== undefined ? { addLabels: params.override.addLabels } : {}),
              ...(params.override.removeLabels !== undefined ? { removeLabels: params.override.removeLabels } : {}),
              ...(params.override.assigneeLogin !== undefined ? { assigneeLogin: params.override.assigneeLogin } : {}),
              ...(params.override.reviewEvent !== undefined ? { reviewEvent: params.override.reviewEvent } : {}),
              ...(params.override.note !== undefined ? { note: params.override.note } : {}),
              ...(params.override.skipPublicWrite !== undefined ? { skipPublicWrite: params.override.skipPublicWrite } : {}),
            },
          } : {}),
        })
        if (!res.ok) {
          return { ok: false, error: res.error ?? '草稿执行失败', ...(res.code ? { code: res.code } : {}), ...(res.details ? { details: res.details } : {}) }
        }
        liveItemMetaCache.clear()
        cachedRecentItems = undefined
        const cascadeSuffix = res.cascadedDraftIds?.length ? `（并联动结单 ${res.cascadedDraftIds.length} 条配套草稿）` : ''
        const unblockSuffix = res.unblockedGate ? '，已解除门禁阻塞并自动续跑后续流程' : ''
        const verb = saDecision === 'rejected'
          ? '已记录维护者否决结论'
          : params.override?.skipPublicWrite || params.override?.finalOutcome === 'skip_publish'
            ? '已记录维护者结论（跳过平台外发）'
            : params.override?.finalOutcome
              ? '已按维护者最终结论执行'
              : '已发布审批确认的治理结论'
        return {
          ok: true,
          ...(res.unblockedGate ? { unblockedGate: true } : {}),
          ...(res.cascadedDraftIds?.length ? { cascadedCount: res.cascadedDraftIds.length } : {}),
          note: res.deliveryNote
            ? `${res.deliveryNote}${cascadeSuffix}${unblockSuffix}`
            : `${verb}${cascadeSuffix}${unblockSuffix}。`,
        }
      },
    } : {}),
    async resolveTargetChangedPaths(number: number, isPull: boolean): Promise<readonly string[]> {
      const all = await loadCorpusItemsAsync()
      const found = all.find(item => item.number === number && (item.kind === 'pr') === isPull)
      if (found && found.changedPaths.length > 0) {
        return found.changedPaths
      }
      if (!isPull) return []
      const pathKey = `${(options.getRepository() || 'default/repo').toLowerCase()}:pr:${number}`
      const forge = options.getForge()
      if (!forge) return cachedPrChangedPaths.get(pathKey) ?? []
      const fetched = await forge.changedPaths(number).catch(() => undefined)
      if (fetched === undefined) return cachedPrChangedPaths.get(pathKey) ?? []
      if (fetched.length > 0) {
        if (cachedPrChangedPaths.size > 300) {
          const oldest = cachedPrChangedPaths.keys().next().value
          if (oldest !== undefined) cachedPrChangedPaths.delete(oldest)
        }
        cachedPrChangedPaths.set(pathKey, fetched)
      }
      return fetched
    },
    async getIndexedItem(kind: 'issue' | 'pr', number: number): Promise<IndexedCommunityItem | undefined> {
      const fromOption = await options.getIndexedItem?.(kind, number)
      const indexed = fromOption ?? mergeCorpusAndRecentItems(options.listCorpusItems?.(), cachedRecentItems?.items)
        .find(i => i.kind === kind && i.number === number)
      if (indexed) {
        if (!preferLocalCorpus) {
          await refreshLiveItemState(kind, number, { authorLogin: indexed.author, includeComments: true })
        }
        return applyLiveOverlay(indexed)
      }
      const forge = options.getForge()
      if (forge && typeof forge.load === 'function') {
        try {
          const loaded = await forge.load(number, kind === 'pr')
          if (loaded && (loaded.pullRequest === undefined || Boolean(loaded.pullRequest) === (kind === 'pr'))) {
            const labels = (loaded.labels ?? []).map(l => typeof l === 'string' ? l : l.name).filter(Boolean)
            const assignees = (loaded.assignees ?? []).map(a => typeof a === 'string' ? a : a.login).filter(Boolean)
            const state: IndexedCommunityItem['state'] = loaded.merged
              ? 'merged'
              : (loaded.state?.toLowerCase() === 'closed' ? 'closed' : 'open')
            const changedPaths = kind === 'pr' && typeof forge.changedPaths === 'function'
              ? await forge.changedPaths(number).catch(() => [])
              : []
            const lowerLoadedLabels = labels.map(l => l.toLowerCase())
            const blockedLoaded = lowerLoadedLabels.some(l =>
              l === 'needs-human-review' || l === 'rate-limited' || l === 'duplicate'
              || l === 'issue-check-failed' || l === 'pr-check-failed',
            )
            const passedLoaded = kind === 'pr'
              ? lowerLoadedLabels.includes('pr-check-passed')
              : lowerLoadedLabels.includes('issue-check-passed') || assignees.length > 0
            return {
              kind,
              number,
              title: loaded.title || `${kind === 'pr' ? 'PR' : 'Issue'} #${number}`,
              body: loaded.body ?? '',
              state,
              author: loaded.user?.login ?? '',
              labels,
              assignees,
              changedPaths,
              stage: kind === 'pr'
                ? (state !== 'open'
                    ? (lowerLoadedLabels.includes('rate-limited') || lowerLoadedLabels.includes('duplicate') ? 'P0' : 'P8')
                    : (!blockedLoaded && passedLoaded ? 'P1' : 'P0'))
                : (state !== 'open'
                    ? (lowerLoadedLabels.includes('rate-limited') || lowerLoadedLabels.includes('duplicate') ? 'I0' : 'I3')
                    : (!blockedLoaded && passedLoaded ? 'I1' : 'I0')),
              updatedAt: loaded.updatedAt ?? '',
            }
          }
        } catch {
          // Fall through to persisted draft/trace lookup below.
        }
      }
      const persistedDraft = options.policyEngine.listDrafts?.(undefined, 200).find(d => {
        if (!matchesActiveSource(d.payload?.source, d.repoKey)) return false
        const num = Number(d.payload?.targetNumber ?? d.payload?.number)
        const isPull = Boolean(d.payload?.isPull ?? d.payload?.pull)
        return num === number && isPull === (kind === 'pr')
      })
      if (persistedDraft) {
        return {
          kind,
          number,
          title: `${kind === 'pr' ? 'PR' : 'Issue'} #${number}`,
          body: '',
          state: 'open',
          author: '',
          labels: [],
          assignees: [],
          changedPaths: [],
          stage: kind === 'pr'
            ? (persistedDraft.scenarioId === 'intake_coarse_screening' || persistedDraft.scenarioId === 'issue_root_cause_dedup' ? 'P0' : 'P1')
            : (persistedDraft.scenarioId === 'intake_coarse_screening' || persistedDraft.scenarioId === 'issue_root_cause_dedup' || persistedDraft.scenarioId === 'issue_missing_info' ? 'I0' : 'I1'),
          updatedAt: persistedDraft.resolvedAt ?? persistedDraft.createdAt ?? '',
        }
      }
      return undefined
    },
    async getTargetDecisionTrace(kind, number, visibility = 'full') {
      const trace = await options.getTargetDecisionTrace?.(kind, number, visibility) ?? { pipelineEvents: { events: [], truncated: false }, pluginCaches: [], drafts: [], decisions: [] }
      const item = listIndexedItemsSync().find(i => i.kind === kind && i.number === number)
      if (!preferLocalCorpus && (kind === 'pr' || visibility === 'public')) {
        await refreshLiveItemState(kind, number, { authorLogin: item?.author ?? '', includeComments: true })
      }
      const feedback = kind === 'pr' ? await resolveLiveReview(number, trace) : undefined
      const reviewPendingForHead = kind === 'pr' && liveItemMetaCache.get(makeLiveCacheKey(kind, number))?.authorPushedNewCommit
      if (visibility === 'public') return {
        pipelineEvents: { ...trace.pipelineEvents, events: trace.pipelineEvents.events.filter(e => e.plugin !== 'issue-verify') },
        ...(kind === 'issue' ? { publishedIssueVerification: publicVerification(number, trace) } : {}),
        prReviewFeedback: feedback, reviewPendingForHead,
        pluginCaches: [], drafts: [], decisions: [],
      }
      return { ...trace, prReviewFeedback: feedback, reviewPendingForHead }
    },
    listIndexedItems: listIndexedItemsSync,
    getConfirmedDecision: decisionId => {
      const repo = options.getRepository().trim() || undefined
      const engine = options.policyEngine
      if (engine.getConfirmedDecision) return engine.getConfirmedDecision(decisionId, repo)
      return (engine.listConfirmedDecisions?.(-1, repo) ?? decisions).find(d => d.decisionId === decisionId)
    },
    listConfirmedDecisions: () => {
      const persisted = options.policyEngine.listConfirmedDecisions?.(200, options.getRepository().trim() || undefined)
      if (!persisted) return decisions
      if (decisions.length === 0) return persisted
      const seen = new Set(persisted.map(d => d.decisionId))
      return [...persisted, ...decisions.filter(d => !seen.has(d.decisionId))]
    },
    listOpenGoalTickets,
    syncLiveStates,
    getIssueCheck,
    refreshIssueCheck,
    listCollaborationSignals: (): readonly TargetCollaborationSignals[] => {
      const repoPrefix = `${(options.getRepository() || 'default/repo').toLowerCase()}:`
      const byKey = new Map<string, TargetCollaborationSignals>()
      const attachCiSignals = (base: TargetCollaborationSignals, headSha?: string, authorLogin?: string): TargetCollaborationSignals => {
        if (base.kind !== 'pr') return base
        const botLogin = options.getForge()?.login?.trim().toLowerCase()
        const hasAgentPrDraft = options.policyEngine.listDrafts(undefined, 200).some(d =>
          Boolean(d.payload?.isAgentPr)
          && Boolean(d.payload?.isPull ?? d.payload?.pull)
          && Number(d.payload?.targetNumber ?? d.payload?.number) === base.number,
        )
        const isAgentPr = Boolean((botLogin && authorLogin && authorLogin.trim().toLowerCase() === botLogin) || hasAgentPrDraft)
        const baseWithAgent: TargetCollaborationSignals = isAgentPr ? { ...base, isAgentPr: true } : base
        if (!options.getCiDiagnosis) return baseWithAgent
        const diag = options.getCiDiagnosis(base.number)
        if (!diag) return baseWithAgent
        if (diag.resolved && diag.autoFixed) {
          return {
            ...baseWithAgent,
            ciAutoFixResolved: {
              gateRuleId: diag.previousGateRuleId || diag.gateRuleId || 'SA-CI-DOCTOR',
              jobName: diag.resolvedJobName || diag.jobName || 'ci-gate',
              ...(diag.previousFailedHeadSha ? { failedHeadSha: diag.previousFailedHeadSha } : {}),
              fixedHeadSha: diag.resolvedHeadSha || diag.headSha || headSha || '',
              summary: diag.summary || 'CI 门禁故障已自动修复并复跑通过',
              resolvedAt: diag.resolvedAt || diag.updatedAt || new Date().toISOString(),
            },
          }
        }
        const effectiveSha = headSha || base.headSha
        if (diag.summary && !diag.resolved && (!diag.headSha || !effectiveSha || diag.headSha === effectiveSha)) {
          return {
            ...baseWithAgent,
            ciAutoFixInProgress: {
              gateRuleId: diag.gateRuleId || 'SA-CI-DOCTOR',
              jobName: diag.jobName || 'ci-gate',
              headSha: diag.headSha || effectiveSha || '',
              summary: diag.summary,
              updatedAt: diag.updatedAt || new Date().toISOString(),
            },
          }
        }
        return baseWithAgent
      }
      const corpusAuthorByKey = new Map<string, string>()
      for (const item of options.listCorpusItems?.() ?? []) {
        if (item.author) corpusAuthorByKey.set(`${item.kind}:${item.number}`, item.author)
      }
      for (const [key, entry] of liveItemMetaCache.entries()) {
        if (!key.startsWith(repoPrefix)) continue
        if (isTerminalState(entry.state) && !entry.activityDigest?.stateChange) continue
        const sig = attachCiSignals(toCollaborationSignal(entry), entry.headSha, corpusAuthorByKey.get(`${entry.kind}:${entry.number}`))
        byKey.set(`${sig.kind}:${sig.number}`, sig)
      }
      for (const item of options.listCorpusItems?.() ?? []) {
        if (item.kind !== 'pr') continue
        const k = `pr:${item.number}`
        if (byKey.has(k)) continue
        const enriched = attachCiSignals({ kind: 'pr', number: item.number, ...(item.headSha ? { headSha: item.headSha } : {}) }, item.headSha, item.author)
        if (enriched.isAgentPr || (!isTerminalState(item.state) && (enriched.ciAutoFixResolved || enriched.ciAutoFixInProgress))) {
          byKey.set(k, enriched)
        }
      }
      return [...byKey.values()]
    },
    getCollaborationSignals: (kind: 'issue' | 'pr', number: number): TargetCollaborationSignals | undefined => {
      const hit = liveItemMetaCache.get(makeLiveCacheKey(kind, number))
      if (!hit || (isTerminalState(hit.state) && !hit.activityDigest?.stateChange)) return undefined
      return toCollaborationSignal(hit)
    },
    listApprovedAssignments: () => {
      const out: {
        readonly kind: 'issue' | 'pr'
        readonly number: number
        readonly assigneeLogin: string
        readonly assignedBy?: string
        readonly assignedAt: string
        readonly source: 'approved_draft' | 'sa_ticket'
      }[] = []
      const seen = new Set<string>()
      // With a delivery executor, "approved" includes skipped writes and cascaded
      // drafts. The payload still names the original nominee even after an override.
      // Only approval-only hosts use this as an informational handoff.
      const approved = options.policyEngine.resolveDraft ? [] : options.policyEngine.listDrafts('approved', 100)
        .filter(rec => matchesActiveSource(rec.payload?.source, rec.repoKey))
      for (const rec of approved) {
        const op = typeof rec.payload?.op === 'string' ? rec.payload.op : undefined
        if (op !== 'addAssignee' && rec.kind !== 'assign_reviewer') continue
        const num = typeof rec.payload?.targetNumber === 'number'
          ? rec.payload.targetNumber
          : (typeof rec.payload?.number === 'number' ? rec.payload.number : undefined)
        const login = typeof rec.payload?.login === 'string' ? rec.payload.login.trim() : ''
        if (!num || !login) continue
        const kind: 'issue' | 'pr' = rec.payload?.isPull ? 'pr' : 'issue'
        const dedupKey = `${kind}:${num}:${login.toLowerCase()}`
        if (seen.has(dedupKey)) continue
        seen.add(dedupKey)
        out.push({
          kind,
          number: num,
          assigneeLogin: login,
          ...(rec.resolvedBy ? { assignedBy: rec.resolvedBy } : {}),
          assignedAt: rec.resolvedAt ?? rec.createdAt,
          source: 'approved_draft',
        })
      }
      const openSaTickets = (options.runtime?.store.tickets.open() ?? []).filter(t => !t.ended && ticketMatchesActiveSource(t))
      for (const t of openSaTickets) {
        if (!t.assignees || t.assignees.length === 0) continue
        const extracted = extractSaTicketThreadTargets(t)
        if (!extracted.kind || !extracted.numbers[0]) continue
        for (const rawLogin of t.assignees) {
          const login = rawLogin.trim()
          if (!login) continue
          const dedupKey = `${extracted.kind}:${extracted.numbers[0]}:${login.toLowerCase()}`
          if (seen.has(dedupKey)) continue
          seen.add(dedupKey)
          const cachedItem = liveItemMetaCache.get(makeLiveCacheKey(extracted.kind, extracted.numbers[0]))
          out.push({
            kind: extracted.kind,
            number: extracted.numbers[0],
            assigneeLogin: login,
            assignedAt: cachedItem?.updatedAt || '',
            source: 'sa_ticket',
          })
        }
      }
      return out
    },
    listActiveTakeovers,
    async getContributorStatuses(login: string): Promise<readonly ContributorWorkItemStatus[]> {
      const forge = options.getForge()
      const allItems = await loadCorpusItemsAsync()
      const check = issueCheckLabels(options.getPrecheckRules?.())
      const agentPrNumbers = new Set(
        options.policyEngine.listDrafts(undefined, 200)
          .filter(d => Boolean(d.payload?.isAgentPr) && Boolean(d.payload?.isPull ?? d.payload?.pull))
          .map(d => Number(d.payload?.targetNumber ?? d.payload?.number))
          .filter(n => Number.isInteger(n) && n > 0),
      )
      const authored = allItems.filter(item => {
        if (item.author.toLowerCase() !== login.toLowerCase()) return false
        // Exclude bot/agent-created auto-fix PRs from contributor work statuses so the bot PAT account
        // never sees automated PRs as personal human submissions.
        if (item.kind === 'pr' && agentPrNumbers.has(item.number)) return false
        return true
      })
      // Prioritize open items first, then at most 5 recently closed/merged items so terminal state sync is visible without flooding.
      const openAuthored = authored.filter(i => i.state === 'open').sort(compareWorkItems)
      const closedAuthored = authored.filter(i => isTerminalState(i.state)).sort((a, b) => b.number - a.number).slice(0, 5)
      const items = [...openAuthored, ...closedAuthored]
      const results: ContributorWorkItemStatus[] = []
      let liveRefreshes = 0
      for (const item of items) {
        let effectiveState = item.state
        let effectiveTitle = item.title
        let effectiveLabels = item.labels
        let effectiveAssignees = item.assignees
        let effectiveMergeable = item.mergeable
        let remediationSummary: string | undefined
        let prReviewFeedback: ContributorWorkItemStatus['prReviewFeedback'] | undefined

        if (!preferLocalCorpus && item.state === 'open' && forge && liveRefreshes < 10) {
          liveRefreshes += 1
          const refreshed = await refreshLiveItemState(item.kind, item.number, {
            authorLogin: item.author,
            includeComments: true,
          })
          if (refreshed) {
            if (refreshed.state) effectiveState = refreshed.state
            if (refreshed.title) effectiveTitle = refreshed.title
            if (refreshed.labels) effectiveLabels = refreshed.labels
            if (refreshed.assignees) effectiveAssignees = refreshed.assignees
            if (typeof refreshed.mergeable === 'boolean') effectiveMergeable = refreshed.mergeable
            remediationSummary = refreshed.remediationSummary
          }
        }

        const publicRef = formatCommunityTargetRef(item.kind, item.number)
        if (isTerminalState(effectiveState)) {
          const isMerged = effectiveState === 'merged'
          const lowerClosedLabels = effectiveLabels.map(l => l.toLowerCase())
          const closedAtIntake = !isMerged && (lowerClosedLabels.includes('rate-limited') || lowerClosedLabels.includes('duplicate'))
          results.push({
            number: item.number,
            kind: item.kind,
            state: effectiveState,
            updatedAt: liveItemMetaCache.get(makeLiveCacheKey(item.kind, item.number))?.updatedAt ?? item.updatedAt,
            title: effectiveTitle,
            author: item.author,
            stage: closedAtIntake ? (item.kind === 'pr' ? 'P0' : 'I0') : (item.kind === 'pr' ? 'P8' : 'I3'),
            statusSummary: isMerged ? 'PR 已合入 (merged)' : `${item.kind === 'pr' ? 'PR' : 'Issue'} 已关闭 (closed)`,
            waitingReason: isMerged
              ? '该 PR 已合入目标分支，相关评审与门禁待办已同步结单。'
              : lowerClosedLabels.includes('rate-limited')
                ? '原因：触发准入提交频控红线（已贴 rate-limited），系统已自动拦截并关闭。'
                : lowerClosedLabels.includes('duplicate')
                  ? '原因：同根查重判定本单与历史单重复（已贴 duplicate），已自动归并关闭。'
                  : '该工单已在平台关闭，相关整改与评审待办已同步关闭。',
            pendingApproverRoles: [],
            missingVerificationReceipts: [],
            nextContributorAction: isMerged
              ? '无需进一步操作，可继续推进下一项社区贡献。'
              : '当前无需进一步操作；如需继续推进可在平台重新打开或提交新工单。',
            appealEntry: {
              available: false,
              instruction: '',
            },
            linkedGoalTicketId: publicRef,
          })
          continue
        }

        const targetTrace = await Promise.resolve(options.getTargetDecisionTrace?.(item.kind, item.number, 'public')).catch(() => undefined)
        const pendingTargetDrafts = options.policyEngine.listDrafts('pending', 100).filter(d => {
          const dNum = Number(d.payload?.targetNumber)
          const dIsPull = Boolean(d.payload?.isPull)
          return dNum === item.number && dIsPull === (item.kind === 'pr') && matchesDraftScope(d.payload?.source, d.repoKey)
        })
        const lowerLabels = effectiveLabels.map(l => l.toLowerCase())
        const isQuarantined = lowerLabels.includes('needs-human-review')
        const checkFailed = lowerLabels.includes(item.kind === 'issue' ? check.failed : 'pr-check-failed')
        const checkPassed = lowerLabels.includes(item.kind === 'issue' ? check.passed : 'pr-check-passed')
        const isDuplicate = lowerLabels.includes('duplicate')
        const latestDedupEvent = [...(targetTrace?.pipelineEvents?.events ?? [])]
          .filter(e => e.plugin === 'intake-dedup')
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id)[0]
        const hasPendingDedupDraft = pendingTargetDrafts.some(d => d.scenarioId === 'issue_root_cause_dedup')
        // Suppress transient intermediate todo state when high-confidence duplicate auto-close is mid-flight
        // (labeled `duplicate` / blocked event recorded, no pending Maintainer draft, remote close finishing).
        if (
          isDuplicate
          && !hasPendingDedupDraft
          && latestDedupEvent?.blocked === true
          && (latestDedupEvent.outcome === 'duplicate' || latestDedupEvent.outcome === 'consolidate')
        ) {
          results.push({
            number: item.number,
            kind: item.kind,
            state: 'closed',
            updatedAt: liveItemMetaCache.get(makeLiveCacheKey(item.kind, item.number))?.updatedAt ?? item.updatedAt,
            title: effectiveTitle,
            author: item.author,
            stage: item.kind === 'pr' ? 'P0' : 'I0',
            statusSummary: `${item.kind === 'pr' ? 'PR' : 'Issue'} 已关闭 (closed)`,
            waitingReason: '原因：同根查重判定本单与历史单重复（已贴 duplicate），已自动归并关闭。',
            pendingApproverRoles: [],
            missingVerificationReceipts: [],
            nextContributorAction: '当前无需进一步操作；如需继续推进可在平台重新打开或提交新工单。',
            appealEntry: { available: false, instruction: '' },
            linkedGoalTicketId: publicRef,
          })
          continue
        }
        let published = item.kind === 'issue' && checkFailed ? getIssueCheck(item.number, login) : undefined
        if (
          preferLocalCorpus
          && item.kind === 'issue'
          && checkFailed
          && !checkPassed
          && (!published || published.status !== 'failed')
          && resolveHostPlatform() === 'gitcode'
          && login
          && item.author.toLowerCase() === login.toLowerCase()
          && options.getPrecheckRules?.().issueCheckEnabled !== false
          && !isDuplicate
          && !isQuarantined
          && !isAnyBoundTicketTakenOver(undefined, item.number, false)
        ) {
          const latestCheckEvent = [...(targetTrace?.pipelineEvents?.events ?? [])]
            .filter(e => e.plugin === 'issue-check')
            .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id)[0]
          const hasPendingCheckDraft = pendingTargetDrafts.some(d => d.scenarioId === 'issue_missing_info')
          if (!hasPendingCheckDraft && (!latestCheckEvent || latestCheckEvent.outcome === 'blocked')) {
            published = {
              status: 'failed',
              action: { action: 'fix_issue_template', platform: 'gitcode', repository: options.getRepository(), kind: 'issue', number: item.number },
            }
            if (!remediationSummary && latestCheckEvent?.detail) {
              remediationSummary = latestCheckEvent.detail.trim().slice(0, 280)
            }
          }
        }
        const issueVerifyRaw = item.kind === 'issue' ? publicVerification(item.number, targetTrace) : undefined
        const issueVerifyVerdict = issueVerifyRaw?.verdict
        const isOutOfScope = issueVerifyVerdict === 'out_of_scope'
        const isAlreadyFixed = issueVerifyVerdict === 'already_fixed'
        const isExpectedBehavior = issueVerifyVerdict === 'expected_behavior' || issueVerifyVerdict === 'invalid'
        const isVerifyInvalid = isExpectedBehavior || isAlreadyFixed || issueVerifyVerdict === 'needs_info'
        const documentationIssue = (isVerifyInvalid || isOutOfScope) && isDocumentationIssue({ title: effectiveTitle, labels: effectiveLabels, body: item.body })
        if (item.kind === 'pr') prReviewFeedback = await resolveLiveReview(item.number, targetTrace)
        const checkStatus = !preferLocalCorpus && item.kind === 'pr' && forge?.checkStatus
          ? await forge.checkStatus(item.number).catch(() => undefined)
          : undefined
        const cachedSaDiag = item.kind === 'pr' ? options.getCiDiagnosis?.(item.number) : undefined
        const isResolvedCiDiag = Boolean(cachedSaDiag?.resolved)
        const isStaleCiDiagSha = Boolean(cachedSaDiag?.headSha && item.headSha && cachedSaDiag.headSha !== item.headSha)
        const hasFreshSaDiag = Boolean(
          cachedSaDiag?.summary
          && !isResolvedCiDiag
          && !isStaleCiDiagSha
          && (checkStatus?.state === 'failure' || !checkStatus),
        )
        const failedLog = !preferLocalCorpus && item.kind === 'pr' && !hasFreshSaDiag && checkStatus?.state === 'failure' && forge?.failedCheckLogs
          ? await forge.failedCheckLogs(item.number).catch(() => undefined)
          : undefined
        const redactedLogSummary = hasFreshSaDiag
          ? redactDiagnosticText(cachedSaDiag!.summary!, 280)
          : (failedLog ? redactDiagnosticText(failedLog.detail, 280) : undefined)
        const mappedDiagCategory: 'flaky_infra' | 'code_failure' | 'eng_infra_fault' = cachedSaDiag?.kind === 'flaky_infra'
          ? 'flaky_infra'
          : cachedSaDiag?.kind === 'eng_infra_fault'
            ? 'eng_infra_fault'
            : 'code_failure'
        const redactedSuggestedFix = hasFreshSaDiag && cachedSaDiag?.suggestedFix
          ? redactDiagnosticText(cachedSaDiag.suggestedFix, 280)
          : '结合门禁报错定位改动文件，在本地跑通单测后推送更新。'
        const hasPrReviewAction = Boolean(prReviewFeedback && prReviewFeedback.verdict === 'changes_requested')
        const hasPrReviewApproved = Boolean(prReviewFeedback && prReviewFeedback.verdict === 'approved')
        const hasMergeConflict = item.kind === 'pr' && (
          effectiveMergeable === false
          || lowerLabels.includes('merge-conflict')
          || lowerLabels.includes('conflict')
        )
        const conflictTargetBranch = options.policyEngine.getCompiled(options.getRepository().trim() || undefined).snapshot.targetBranch || fallbackTargetBranch
        const hasPendingAdmissionDraft = pendingTargetDrafts.some(d =>
          d.scenarioId === 'intake_coarse_screening'
          || d.scenarioId === 'issue_root_cause_dedup'
          || d.scenarioId === 'issue_missing_info',
        )
        const hasGuardOverride = lowerLabels.includes('guard-override')
        const guardCacheEntry = targetTrace?.pluginCaches?.find(c => c.plugin === 'intake-guard')?.result as
          | { readonly outcome?: string; readonly blocked?: boolean; readonly reason?: string }
          | undefined
        const latestGuardEvent = [...(targetTrace?.pipelineEvents?.events ?? [])]
          .filter(e => e.plugin === 'intake-guard')
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id)[0]
        const guardDraft = pendingTargetDrafts.find(d => d.scenarioId === 'intake_coarse_screening')
        const guardDraftBody = typeof guardDraft?.payload?.body === 'string' ? guardDraft.payload.body : ''
        const isGuardRateLimited = !hasGuardOverride && (
          (guardCacheEntry?.blocked === true && guardCacheEntry.outcome === 'rate_limited')
          || (latestGuardEvent?.blocked === true && latestGuardEvent.outcome === 'rate_limited')
          || (Boolean(guardDraft) && /提交频控|频率超限|提交频率/.test(guardDraftBody))
        )
        const isVerifyPendingStage = item.kind === 'issue'
          && (isVerifyInvalid || isOutOfScope || lowerLabels.includes('needs-confirm') || lowerLabels.includes('needs-confirmation') || lowerLabels.includes('needs-more-info'))
        const effectiveStage = (hasPendingAdmissionDraft || isGuardRateLimited || isQuarantined || checkFailed || isDuplicate || isVerifyPendingStage)
          ? (item.kind === 'pr' ? 'P0' : 'I0')
          : effectiveItemStage({ ...item, state: effectiveState, labels: effectiveLabels }, prReviewFeedback?.verdict, prReviewFeedback?.currentHeadReviewed)
        const isGuardBlocked = !hasGuardOverride && (
          Boolean(guardCacheEntry?.blocked)
          || Boolean(latestGuardEvent?.blocked)
          || isGuardRateLimited
        )
        const guardHoldSuffix = guardDraft ? '（待维护者复核）' : ''
        const draftDisplayName = (draft?: { readonly draftId?: string; readonly kind?: string; readonly scenarioId?: string }): string => {
          if (draft?.draftId?.startsWith('draft_assisted_fix_')) return '文档类自动修复启动审批'
          if (draft?.draftId?.startsWith('draft_pr_review_')) return 'AI 代码检视启动审批'
          if (draft?.draftId?.startsWith('draft_pr_ai_update_')) return 'AI 按检视意见更新代码审批'
          if (draft?.kind === 'push_branch') return '自动修复启动审批'
          switch (draft?.scenarioId) {
            case 'intake_coarse_screening': return '入口安全风控与预检'
            case 'issue_root_cause_dedup': return '同根查重研判（判断是否合并）'
            case 'issue_missing_info': return '规范性检查整改提示'
            case 'issue_auto_response': return 'AI 首响与根因分析'
            case 'reviewer_recommendation': return '分诊与责任人指派'
            case 'pr_ci_diagnosis': return 'CI 门禁失败诊断'
            case 'pr_incremental_review': return 'PR 代码评审'
            case 'pr_competing_selection': return '竞争 PR 选优'
            default: return 'AI 治理分析'
          }
        }
        const pendingDraftWaitingReason = (() => {
          if (pendingTargetDrafts.length === 0) return undefined
          const hasOnlyAssistedFix = pendingTargetDrafts.every(d => d.draftId.startsWith('draft_assisted_fix_') || d.kind === 'push_branch')
          if (hasOnlyAssistedFix) {
            return '有效性验证已通过并完成分诊，文档类自动修复启动审批正等待维护者确认。'
          }
          const labels = [...new Set(pendingTargetDrafts.map(d => draftDisplayName(d)))]
          return `已完成「${labels.join(' / ')}」，处理意见已暂存，正等待维护者确认执行。`
        })()
        results.push({
          number: item.number,
          kind: item.kind,
          state: 'open',
          updatedAt: liveItemMetaCache.get(makeLiveCacheKey(item.kind, item.number))?.updatedAt ?? item.updatedAt,
          title: effectiveTitle,
          author: item.author,
          stage: effectiveStage,
          ...(published?.status === 'failed' ? { remediationAction: published.action } : {}),
          statusSummary: isQuarantined
            ? '等待人工安全复核'
            : isGuardRateLimited
              ? `触发提交频控暂缓${guardHoldSuffix}`
              : isGuardBlocked
                ? `触发入口安全风控拦截${guardHoldSuffix}`
                : checkFailed
                  ? '前置规范检查未通过（待整改补充）'
                  : isDuplicate
                    ? '疑似重复单（待确认归并或复议）'
                    : isOutOfScope
                      ? '有效性验证：可能超出本仓范围（待核对归属）'
                      : isAlreadyFixed
                        ? '有效性验证：主干可能已修复（待核对）'
                        : isExpectedBehavior
                          ? '有效性验证：与当前预期行为一致（待确认）'
                          : isVerifyInvalid
                            ? (documentationIssue ? '有效性验证：待补充文档依据' : '有效性验证：待补充有效复现依据')
                        : hasPrReviewAction
                          ? '收到 PR 代码评审意见（待你修改处理）'
                          : hasPrReviewApproved
                            ? 'PR 代码评审已通过（知会）'
                            : prReviewFeedback ? '收到 PR 评审意见（已评论·知会）'
                              : hasMergeConflict ? `PR 与目标分支 ${conflictTargetBranch} 存在合并冲突`
                                : isResolvedCiDiag ? 'CI 门禁已自动修复通过（等待维护者合入）'
                                  : pendingTargetDrafts.length > 0 ? `等待维护者确认（${draftDisplayName(pendingTargetDrafts[0])}）`
                                    : item.kind === 'issue' && effectiveStage === 'I2'
                                      ? (effectiveAssignees.length > 0 ? `已指派责任人（@${effectiveAssignees[0]}），自动修复推进中` : '自动修复推进中')
                                      : effectiveAssignees.length > 0
                                        ? (item.kind === 'pr' ? `已分诊指派责任人（@${effectiveAssignees[0]}），等待评审` : `已分诊指派责任人（@${effectiveAssignees[0]}）`)
                                        : item.kind === 'pr' ? 'PR 已提交' : 'Issue 已提交',
          waitingReason: isQuarantined
            ? (remediationSummary
                ? `触发自动准入保护阈值，已转交维护者核验：${remediationSummary}`
                : '触发自动准入保护阈值，已转交模块维护者人工核验（无需重复发帖催办）')
            : isGuardRateLimited
              ? '触发准入提交频控限制（短时间内提交频率超出限额），已暂缓进入后续自动化处理，等待维护者核验放行或稍后编辑重检。'
              : isGuardBlocked
                ? '触发入口安全风控拦截，已暂缓自动化处理并转交维护者人工核验放行。'
                : checkFailed
                  ? (remediationSummary
                      ? `规范检查未通过（已打标 ${item.kind === 'pr' ? 'pr-check-failed' : check.failed}）：${remediationSummary}`
                      : '缺少必填环境/复现信息或模板字段，按模板编辑原帖正文后系统将自动复检')
                  : isDuplicate
                    ? (remediationSummary
                        ? `命中相似历史单（duplicate）：${remediationSummary}`
                        : '检测到与已有社区单据高度相似，请确认是否同根或提交独立根因说明')
                    : (isOutOfScope || isVerifyInvalid) && issueVerifyRaw?.summary
                      ? redactDiagnosticText(issueVerifyRaw.summary, 240)
                      : isAnyBoundTicketTakenOver(undefined, item.number, item.kind === 'pr')
                        ? '已由维护者人工接管处理。'
                        : hasPrReviewAction
                          ? `已发布 ${prReviewFeedback!.findingCount} 条 PR 评审意见（${prReviewFeedback!.reviewers.join('、')}）：${prReviewFeedback!.summary}`
                          : hasPrReviewApproved
                            ? `评审结论已通过（${prReviewFeedback!.reviewers.join('、')}），等待维护者最终合入`
                            : prReviewFeedback?.verdict === 'commented'
                              ? `已收到评审评论：${prReviewFeedback.summary}`
                              : hasMergeConflict
                                ? `当前分支与目标分支 ${conflictTargetBranch} 存在冲突，无法自动合并。`
                                : redactedLogSummary
                                  ? `CI 门禁执行失败，等待开发者根据门禁诊断修复并重推分支。`
                                  : isResolvedCiDiag
                                    ? `CI 门禁故障（${cachedSaDiag?.previousGateRuleId || cachedSaDiag?.gateRuleId || 'GATE'}）已自动修复并复跑通过，等待维护者最终合入。`
                                    : pendingDraftWaitingReason
                                    ? pendingDraftWaitingReason
                                    : checkStatus?.state === 'pending'
                                      ? '平台 CI 门禁检查仍在进行中，等待最新回执返回。'
                                      : openItemWaitingReason(effectiveAssignees, item.kind, effectiveLabels, check.passed),
          pendingApproverRoles: effectiveAssignees.length > 0
            ? [`模块责任人 (@${effectiveAssignees.join(', @')})`]
            : ['SIG 模块 Committer / Maintainer'],
          missingVerificationReceipts: item.kind === 'pr' && checkStatus?.state !== 'success' && !isResolvedCiDiag
            && !isDocumentOnlyExempt(item.changedPaths, options.policyEngine.getCompiled(options.getRepository().trim() || undefined), options.policyEngine.getCompiled(options.getRepository().trim() || undefined).snapshot.targetBranch || fallbackTargetBranch)
            ? ['目标分支最新 SHA 门禁回执']
            : [],
          nextContributorAction: checkFailed
            ? '请按原帖整改提示编辑标题与正文补齐必填模板要素，保存后 SA 将自动复检并继续推进'
            : isDuplicate
              ? '请查看关联历史单；若确属独立根因，可按下方复议入口提供反例申请 dedup-override'
              : isOutOfScope
                ? (documentationIssue
                  ? '请核对文档的归属仓库，若属于本仓，请补充文档路径、章节或原文片段'
                  : '请核对归属仓库并在对应项目提交，或补充证明属于本仓代码的复现依据')
                : isVerifyInvalid
                  ? (documentationIssue
                    ? '请按原帖说明补充尚缺的文档位置、章节或原文片段，不必提供运行日志'
                    : '请按原帖有效性验证说明补充本仓可复现环境与代码证据')
                  : hasPrReviewAction
                    ? '请查看下方 PR 评审意见并在本地修改后推送更新，或一键发送至本地 Coding Agent 原位修复'
                    : redactedLogSummary
                      ? '可拉取下方脱敏 CI 诊断至本地 Coding Agent 修复后重推分支'
                      : hasMergeConflict
                        ? `请在本地同步 ${conflictTargetBranch} 分支、解决合并冲突并验证后推送更新。`
                        : '当前无需额外操作，进展变更将自动同步',
          appealEntry: {
            available: isQuarantined || isGuardBlocked || isDuplicate,
            instruction: '若确认属于误拦或存在独立根因反例，可通过 MCP 提交结构化复议依据，请求维护者添加 guard-override / dedup-override 标签放行。',
          },
          linkedGoalTicketId: publicRef,
          ...(issueVerifyRaw ? { issueVerification: issueVerifyRaw } : {}),
          ...(prReviewFeedback ? { prReviewFeedback } : {}),
          ...(hasMergeConflict ? {
            mergeConflict: true,
            mergeConflictAction: {
              targetBranch: conflictTargetBranch,
              localCodingAgentCommand: `@community-collab 目标 platform=${platform} repository=${options.getRepository()} PR #${item.number}：请先核对目标仓库一致，执行 git fetch origin && git rebase origin/${conflictTargetBranch}，解决合并冲突并跑通单测后推送更新`,
            },
          } : {}),
          ...(redactedLogSummary ? {
            ciDiagnosis: {
              category: mappedDiagCategory,
              gateRuleId: (hasFreshSaDiag && cachedSaDiag?.gateRuleId) ? cachedSaDiag.gateRuleId : 'SA-CI-DOCTOR',
              jobName: (hasFreshSaDiag && cachedSaDiag?.jobName) ? cachedSaDiag.jobName : (failedLog?.jobName ?? 'ci-gate'),
              summary: redactedLogSummary,
              affectedFiles: item.changedPaths.slice(0, 5),
              suggestedFix: redactedSuggestedFix,
              localCodingAgentCommand: `@community-collab 目标 platform=${platform} repository=${options.getRepository()} PR #${item.number}：请先核对目标仓库一致，拉取门禁诊断与仓规契约并在本地修复`,
            },
          } : {}),
        })
      }
      // Keep newly closed/merged items sorted after active open items
      results.sort((a, b) => {
        const aClosed = isTerminalState(a.state) ? 1 : 0
        const bClosed = isTerminalState(b.state) ? 1 : 0
        if (aClosed !== bClosed) return aClosed - bClosed
        return b.number - a.number
      })
      return results
    },
    async getStaticMaintainerCards(): Promise<readonly MaintainerInboxCard[]> {
      const persistedCardStates = options.policyEngine.listCardStates?.(options.getRepository().trim() || undefined) ?? {}
      const resolveCardState = (cardId: string) => cardStates.get(cardId) ?? persistedCardStates[cardId]
      if (options.listMaintainerCards) {
        const custom = await options.listMaintainerCards()
        return custom.map(card => ({
          ...card,
          authorityStatus: (card.goalTicketId && options.policyEngine.isTicketTakenOver(card.goalTicketId))
            ? 'Taken_Over_By_Human'
            : (resolveCardState(card.cardId) ?? card.authorityStatus),
        }))
      }
      const openTickets = (options.runtime?.store.tickets.open() ?? []).filter(t => !t.ended && ticketMatchesActiveSource(t))
      const compiled = options.policyEngine.getCompiled(options.getRepository().trim() || undefined)
      const strictCase = compiled.admission.sigRoster?.strictCaseGitcodeId ?? true
      const firstNonEmpty = (...lists: ReadonlyArray<readonly string[] | undefined>): readonly string[] => {
        for (const list of lists) {
          if (list && list.length > 0) return list
        }
        return []
      }
      const defaultMaintainers = firstNonEmpty(
        compiled.admission.ownersMap.get(''),
        compiled.admission.sigRoster?.maintainers,
        compiled.egress?.attention?.moduleFallbacks?.['*'],
        compiled.service?.rbac?.maintainers,
        compiled.service?.rbac?.admins,
        compiled.admission.sigRoster?.committers,
      )
      const corpusItems = await loadCorpusItemsAsync()
      const matchCandidates = (routed: readonly string[], paths: readonly string[]): string[] => {
        if (paths.length === 0 || compiled.admission.candidateCommitters.length === 0) return []
        const out: string[] = []
        for (const cand of compiled.admission.candidateCommitters) {
          const mentorOk = routed.some(m => strictCase ? m === cand.mentor : m.toLowerCase() === cand.mentor.toLowerCase())
          if (mentorOk && paths.every(p => matchesAnyGlob(cand.paths, p))) {
            out.push(cand.gitcodeId)
          }
        }
        return out
      }

      const approvedAssistedFixIssues = new Set<number>()
      try {
        const activeRepoLower = options.getRepository().trim().toLowerCase()
        for (const d of options.policyEngine.listDrafts('approved', 200)) {
          if (activeRepoLower && d.repoKey && d.repoKey.toLowerCase() !== activeRepoLower) continue
          const isAssistedFix = d.draftId.startsWith('draft_assisted_fix_')
            || d.kind === 'push_branch'
            || d.payload?.op === 'startAssistedFix'
          if (!isAssistedFix) continue
          const num = Number(d.payload?.targetNumber ?? d.payload?.number)
          if (Number.isSafeInteger(num) && num > 0 && !Boolean(d.payload?.isPull ?? d.payload?.pull)) {
            approvedAssistedFixIssues.add(num)
          }
        }
      } catch { /* best-effort lookup */ }

      const cards: MaintainerInboxCard[] = []
      const seenTargetKeys = new Set<string>()
      for (const t of openTickets) {
        const extracted = extractSaTicketThreadTargets(t)
        // Unbound SA internal worker tickets (no community Issue/PR) are strictly internal to SA and MUST NOT be exposed.
        if (!extracted.kind || extracted.numbers.length === 0) continue
        const isPull = extracted.kind === 'pr'
        const primaryNum = extracted.numbers[0]!
        const targetKey = `${isPull ? 'pr' : 'issue'}:${primaryNum}`
        if (seenTargetKeys.has(targetKey)) continue
        seenTargetKeys.add(targetKey)
        const matchingCorpus = corpusItems.filter(
          ci => (ci.kind === 'pr') === isPull && extracted.numbers.includes(ci.number),
        )
        const primaryCorpus = matchingCorpus.find(ci => ci.number === primaryNum)
        // Drop static decision card immediately once the underlying community Issue/PR is closed or merged!
        if (isTargetKnownClosed(extracted.kind, primaryNum) || isTerminalState(primaryCorpus?.state)) continue
        // A running single-Issue assisted-fix worker ticket (launched after Maintainer approved `draft_assisted_fix_*`)
        // is already executing a Maintainer-approved fix; never synthesize a redundant `root_cause_dedup` card for it.
        if (!isPull && extracted.numbers.length === 1 && !primaryCorpus?.labels.includes('duplicate')) {
          if (approvedAssistedFixIssues.has(primaryNum)) continue
        }
        // Issue auto-fix PRs (bound to an approved assisted-fix Issue or authored by the SA bot) go straight to
        // auto-triage and Maintainer AI Review approval — never synthesize a transient keep-and-assign PR card.
        // Likewise, an already-assigned PR is not a reviewer-selection decision.
        if (isPull && extracted.numbers.length === 1) {
          const boundAssistedIssue = extracted.allBindings.some(b => b.kind === 'issue' && approvedAssistedFixIssues.has(b.number))
          const botLogin = options.getForge()?.login?.trim().toLowerCase()
          const isAgentAuthoredPr = Boolean(botLogin && primaryCorpus?.author && primaryCorpus.author.trim().toLowerCase() === botLogin)
          if (boundAssistedIssue || isAgentAuthoredPr) continue
          const live = preferLocalCorpus
            ? undefined
            : await refreshLiveItemState('pr', primaryNum, {
                ...(primaryCorpus?.author ? { authorLogin: primaryCorpus.author } : {}),
              })
          const assignees = live?.assignees ?? primaryCorpus?.assignees ?? []
          if (assignees.length > 0) continue
        }

        const targetRef = formatCommunityTargetRef(isPull ? 'pr' : 'issue', primaryNum)
        const displayRef = formatCommunityDisplayRef(isPull ? 'pr' : 'issue', primaryNum)
        const cardId = `CARD-${isPull ? 'PR' : 'ISSUE'}-${primaryNum}`
        const frozen = isAnyBoundTicketTakenOver(targetRef, primaryNum, isPull)
        const stage = resolveWorkflowStage({
          kind: isPull ? 'pr' : 'issue',
          rawStage: t.stage,
          ticketDelivery: Boolean(t.delivery),
          ticketActive: Boolean(t.attention || (Array.isArray(t.assignments) && t.assignments.length > 0)),
        })
        const routed = t.assignees && t.assignees.length > 0 ? t.assignees : defaultMaintainers.slice(0, 2)
        const boundPaths = matchingCorpus.flatMap(ci => ci.changedPaths)
        const extraNums = extracted.numbers.length > 1
          ? `（关联 #${extracted.numbers.slice(1).join(', #')}）`
          : ''
        cards.push({
          cardId,
          category: isPull ? 'competing_pr_selection' : 'root_cause_dedup',
          priority: 'P1',
          stage,
          title: `待决 ${displayRef}：${primaryCorpus?.title ?? t.title}`,
          rawEventsCondensed: 1,
          savedDownstreamRuns: 1,
          savedNpuJobs: 0,
          summary: `社区 ${displayRef}${extraNums} 当前处于推进阶段 ${stage}，维护者可原位拍板或一键人工接管。`,
          targetNumbers: extracted.numbers,
          targets: extracted.numbers.map(number => ({
            kind: matchingCorpus.find(item => item.number === number)?.kind ?? (isPull ? 'pr' : 'issue'),
            number,
          })),
          goalTicketId: targetRef,
          routedMaintainers: routed,
          pairedCoReviewers: matchCandidates(routed, boundPaths),
          authorityStatus: frozen
            ? 'Taken_Over_By_Human'
            : (resolveCardState(cardId) ?? 'Hypothesis_Pending_Human_Decision'),
          availableActions: frozen
            ? []
            : isPull
              ? ['confirm_pr_selection', 'preempt_takeover']
              : ['confirm_dedup_decision', 'close_current_duplicate_decision', 'keep_independent_decision', 'preempt_takeover'],
        })
      }

      // Synthesize real SA corpus-backed governance cards (quarantined guard items, duplicate candidates, competing PRs)
      const coveredTargets = new Set<string>(
        cards.flatMap(c => c.targetNumbers.map(n => `${c.category === 'competing_pr_selection' ? 'pr' : 'issue'}:${n}`)),
      )
      const routedDefault = defaultMaintainers.slice(0, 2)

      // 1. Quarantined items (`needs-human-review` from SA `intake-guard`)
      const quarantined = corpusItems.filter(ci => ci.state === 'open' && ci.labels.includes('needs-human-review'))
      if (quarantined.length > 0) {
        const primaryQ = quarantined[0]!
        const cardId = `CARD-GUARD-${primaryQ.number}`
        const nums = quarantined.map(q => q.number)
        const targetRef = formatCommunityTargetRef(primaryQ.kind, primaryQ.number)
        const frozen = isAnyBoundTicketTakenOver(targetRef, primaryQ.number, primaryQ.kind === 'pr')
        cards.push({
          cardId,
          category: 'flood_anomaly_batch',
          priority: 'P1',
          stage: 'I0',
          title: `待复核隔离单（intake-guard 命中 ${quarantined.length} 条）：#${nums.slice(0, 5).join(', #')}`,
          rawEventsCondensed: quarantined.length,
          savedDownstreamRuns: quarantined.length,
          savedNpuJobs: quarantined.filter(q => q.kind === 'pr').length,
          summary: `SA intake-guard 已为 ${quarantined.length} 条待复核投稿添加 needs-human-review 隔离标签，维护者可确认保持隔离或一键授予 guard-override 放行。`,
          targetNumbers: nums,
          targets: quarantined.map(({ kind, number }) => ({ kind, number })),
          goalTicketId: targetRef,
          routedMaintainers: routedDefault,
          pairedCoReviewers: [],
          authorityStatus: frozen
            ? 'Taken_Over_By_Human'
            : (resolveCardState(cardId) ?? 'Hypothesis_Pending_Human_Decision'),
          availableActions: frozen ? [] : ['batch_quarantine_confirm', 'grant_guard_override', 'preempt_takeover'],
        })
      }

      // 2. Duplicate candidates (`duplicate` label from SA `intake-dedup`)
      // Never synthesize a transient Maintainer card for an auto-closed duplicate whose remote close is mid-flight
      // (i.e. `intake-dedup` already recorded blocked `duplicate`/`consolidate` with no pending `issue_root_cause_dedup` draft).
      const pendingDedupDraftNums = new Set(
        options.policyEngine.listDrafts('pending', 100)
          .filter(d => d.scenarioId === 'issue_root_cause_dedup' && !Boolean(d.payload?.isPull) && matchesActiveSource(d.payload?.source, d.repoKey))
          .map(d => Number(d.payload?.targetNumber)),
      )
      const dupItems = corpusItems.filter(
        ci => ci.state === 'open' && ci.kind === 'issue' && ci.labels.includes('duplicate') && !coveredTargets.has(`issue:${ci.number}`),
      )
      for (const dup of dupItems.slice(0, 5)) {
        if (!pendingDedupDraftNums.has(dup.number)) {
          const trace = await Promise.resolve(options.getTargetDecisionTrace?.('issue', dup.number, 'public')).catch(() => undefined)
          const latestDedup = [...(trace?.pipelineEvents?.events ?? [])]
            .filter(e => e.plugin === 'intake-dedup')
            .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id)[0]
          if (latestDedup?.blocked === true && (latestDedup.outcome === 'duplicate' || latestDedup.outcome === 'consolidate')) {
            continue
          }
        }
        const cardId = `CARD-DEDUP-${dup.number}`
        const targetRef = formatCommunityTargetRef('issue', dup.number)
        const frozen = isAnyBoundTicketTakenOver(targetRef, dup.number, false)
        cards.push({
          cardId,
          category: 'root_cause_dedup',
          priority: 'P2',
          stage: dup.stage,
          title: `同根去重待拍板：Issue #${dup.number} — ${dup.title}`,
          rawEventsCondensed: 1,
          savedDownstreamRuns: 1,
          savedNpuJobs: 0,
          summary: `SA intake-dedup 已标记 Issue #${dup.number} 为候选重复单；维护者可确认归并或添加 dedup-override 保持独立跟踪。`,
          targetNumbers: [dup.number],
          targets: [{ kind: dup.kind, number: dup.number }],
          goalTicketId: targetRef,
          routedMaintainers: routedDefault,
          pairedCoReviewers: matchCandidates(routedDefault, dup.changedPaths),
          authorityStatus: frozen
            ? 'Taken_Over_By_Human'
            : (resolveCardState(cardId) ?? 'Hypothesis_Pending_Human_Decision'),
          availableActions: frozen ? [] : ['confirm_dedup_decision', 'close_current_duplicate_decision', 'keep_independent_decision', 'preempt_takeover'],
        })
      }

      // 3. Competing open PRs modifying overlapping files
      const openPrsWithPaths = corpusItems.filter(ci => ci.state === 'open' && ci.kind === 'pr' && ci.changedPaths.length > 0)
      const pairedPrSeen = new Set<number>()
      for (let i = 0; i < openPrsWithPaths.length; i += 1) {
        const prA = openPrsWithPaths[i]!
        if (pairedPrSeen.has(prA.number) || coveredTargets.has(`pr:${prA.number}`)) continue
        const setA = new Set(prA.changedPaths)
        const overlapping = openPrsWithPaths
          .slice(i + 1)
          .filter(prB => !pairedPrSeen.has(prB.number) && prB.changedPaths.some(p => setA.has(p)))
        if (overlapping.length === 0) continue
        const group = [prA, ...overlapping]
        for (const item of group) pairedPrSeen.add(item.number)
        const sharedPaths = prA.changedPaths.filter(p => overlapping.some(o => o.changedPaths.includes(p)))
        const cardId = `CARD-COMPETING-PR-${prA.number}`
        const targetRef = formatCommunityTargetRef('pr', prA.number)
        const frozen = isAnyBoundTicketTakenOver(targetRef, prA.number, true)
        cards.push({
          cardId,
          category: 'competing_pr_selection',
          priority: 'P1',
          stage: prA.stage,
          title: `并发竞争 PR 选稿：#${group.map(g => g.number).join(' vs #')}（重叠 ${sharedPaths.length} 个文件）`,
          rawEventsCondensed: group.length,
          savedDownstreamRuns: group.length - 1,
          savedNpuJobs: group.length - 1,
          summary: `检测到 ${group.length} 个开放 PR 修改了相同文件（${sharedPaths.slice(0, 3).join(', ')}），维护者可确认主线选稿并指派主审。`,
          targetNumbers: group.map(g => g.number),
          targets: group.map(({ kind, number }) => ({ kind, number })),
          goalTicketId: targetRef,
          routedMaintainers: routedDefault,
          pairedCoReviewers: matchCandidates(routedDefault, sharedPaths),
          authorityStatus: frozen
            ? 'Taken_Over_By_Human'
            : (resolveCardState(cardId) ?? 'Hypothesis_Pending_Human_Decision'),
          availableActions: frozen ? [] : ['confirm_pr_selection', 'assign_with_co_reviewer', 'preempt_takeover'],
        })
      }

      // 4. Contributor-submitted structured appeals (`CARD-APPEAL-...`)
      const persistedAppeals = options.policyEngine.listAppeals?.('pending', 50, options.getRepository().trim() || undefined) ?? []
      const mergedAppeals = new Map<string, ContributorAppealRecord>()
      for (const a of persistedAppeals) mergedAppeals.set(a.appealId, a)
      for (const a of appeals.values()) {
        if (a.status === 'pending') mergedAppeals.set(a.appealId, a)
        else mergedAppeals.delete(a.appealId)
      }
      for (const appeal of mergedAppeals.values()) {
        if (isTargetKnownClosed(appeal.kind, appeal.number)) continue
        const targetItem = corpusItems.find(ci => ci.kind === appeal.kind && ci.number === appeal.number)
        if (targetItem && targetItem.state !== 'open') continue
        const cardId = `CARD-APPEAL-${appeal.kind.toUpperCase()}-${appeal.number}`
        const targetRef = formatCommunityTargetRef(appeal.kind, appeal.number)
        const frozen = isAnyBoundTicketTakenOver(targetRef, appeal.number, appeal.kind === 'pr')
        const isGuard = appeal.appealType === 'guard_override'
        cards.unshift({
          cardId,
          category: isGuard ? 'flood_anomaly_batch' : 'root_cause_dedup',
          priority: 'P0',
          stage: targetItem?.stage ?? (appeal.kind === 'pr' ? 'P0' : 'I0'),
          title: `贡献者复议申诉：${formatCommunityDisplayRef(appeal.kind, appeal.number)}${targetItem?.title ? ` — ${targetItem.title}` : ''}`,
          rawEventsCondensed: 1,
          savedDownstreamRuns: 1,
          savedNpuJobs: 0,
          summary: `作者 @${appeal.authorLogin} 提交结构化复议（${isGuard ? '申请 guard-override 解除隔离' : '申请 dedup-override 判为独立单'}）：${appeal.reason}`,
          ...(appeal.counterExample ? { counterExampleWarning: `贡献者反例/补充依据：${appeal.counterExample}` } : {}),
          targetNumbers: [appeal.number],
          targets: [{ kind: appeal.kind, number: appeal.number }],
          goalTicketId: targetRef,
          routedMaintainers: routedDefault,
          pairedCoReviewers: matchCandidates(routedDefault, targetItem?.changedPaths ?? []),
          authorityStatus: frozen
            ? 'Taken_Over_By_Human'
            : (resolveCardState(cardId) ?? 'Hypothesis_Pending_Human_Decision'),
          availableActions: frozen
            ? []
            : isGuard
              ? ['grant_guard_override', 'batch_quarantine_confirm', 'preempt_takeover']
              : ['keep_independent_decision', 'confirm_dedup_decision', 'close_current_duplicate_decision', 'preempt_takeover'],
        })
      }

      return cards
    },
    markCardResolved(cardId, resolution) {
      // Persist the decision, its derived edges and the card before updating any in-memory view.
      const repoScope = options.getRepository().trim() || undefined
      if (resolution.decision && options.policyEngine.saveConfirmedCardDecision) {
        options.policyEngine.saveConfirmedCardDecision(cardId, resolution.decision, repoScope)
      } else {
        if (resolution.decision) options.policyEngine.saveConfirmedDecision?.(resolution.decision, repoScope)
        options.policyEngine.setCardState?.(cardId, resolution.status, repoScope)
      }
      if (!cardStates.has(cardId) && cardStates.size >= 1_000) {
        const oldestKey = cardStates.keys().next().value
        if (oldestKey !== undefined) cardStates.delete(oldestKey)
      }
      cardStates.set(cardId, resolution.status)
      liveItemMetaCache.clear()
      cachedRecentItems = undefined
      if (resolution.decision) {
        const prior = decisions.findIndex(d => d.decisionId === resolution.decision?.decisionId)
        if (prior >= 0) decisions.splice(prior, 1)
        decisions.unshift(resolution.decision)
        if (decisions.length > 500) decisions.length = 500
      }
    },
    reconcileDraftsAfterCardDecision(input) {
      if (typeof options.policyEngine.reconcileDraftsForCardDecision !== 'function') return []
      return options.policyEngine.reconcileDraftsForCardDecision({
        ...(options.getPrimarySource ? { source: options.getPrimarySource() } : {}),
        repo: options.getRepository(),
        targetNumbers: input.targetNumbers,
        isPull: input.isPull,
        scenarios: input.scenarios,
        operatorLogin: input.operatorLogin,
      })
    },
    recordAuditReceipt(receipt) {
      options.policyEngine.saveAuditReceipt?.(receipt, options.getRepository().trim() || undefined)
      receipts.unshift(receipt)
      if (receipts.length > 500) receipts.length = 500
    },
    listAuditReceipts: () => {
      const isGovernanceReceipt = (r: unknown): r is OutboundGovernanceReceipt => {
        if (!r || typeof r !== 'object') return false
        const rec = r as Partial<OutboundGovernanceReceipt> & { readonly kind?: unknown; readonly actionKind?: unknown }
        if (typeof rec.kind === 'string') return false
        return typeof rec.receiptId === 'string' && (typeof rec.action === 'string' || typeof rec.actionKind === 'string')
      }
      const persisted = (options.policyEngine.listAuditReceipts?.(200, options.getRepository().trim() || undefined) ?? [])
        .filter(isGovernanceReceipt)
      const seen = new Set(persisted.map(r => r.receiptId))
      const indexed = listIndexedItemsSync()
      return [...persisted, ...receipts.filter(r => isGovernanceReceipt(r) && !seen.has(r.receiptId))].map(receipt => {
        if (receipt.repository && receipt.repository !== options.getRepository()) return receipt
        const ref = typeof receipt.targetRef === 'string' ? /^(PR|Issue)#(\d+)/i.exec(receipt.targetRef) : null
        const targetKind = receipt.targetKind ?? (ref ? ref[1]!.toLowerCase() === 'pr' ? 'pr' : 'issue' : undefined)
        const targetNumber = receipt.targetNumber ?? (ref ? Number(ref[2]) : undefined)
        const item = indexed.find(i => i.kind === targetKind && i.number === targetNumber)
        const repository = receipt.repository ?? options.getRepository()
        const effectivePlatform = receipt.platform ?? platform
        const targetHost = effectivePlatform === 'github' ? 'https://github.com' : 'https://gitcode.com'
        const resolvedKind = item?.kind ?? targetKind
        const resolvedNumber = item?.number ?? targetNumber
        const targetSeg = resolvedKind === 'pr' ? 'pull' : 'issues'
        const targetUrl = repository && resolvedKind && resolvedNumber
          ? `${targetHost}/${repository}/${targetSeg}/${resolvedNumber}`
          : receipt.targetUrl
        return {
          ...receipt,
          repository,
          platform: effectivePlatform,
          ...(targetKind && targetNumber ? { targetKind, targetNumber } : {}),
          ...(item ? { targetState: item.state } : {}),
          ...(targetUrl ? { targetUrl } : {}),
        }
      })
    },
    saveAppeal(appeal: ContributorAppealRecord) {
      appeals.set(appeal.appealId, appeal)
      options.policyEngine.saveAppeal?.(appeal, options.getRepository().trim() || undefined)
    },
    listAppeals(status?: 'pending' | 'resolved') {
      const persisted = options.policyEngine.listAppeals?.(status, 100, options.getRepository().trim() || undefined) ?? []
      const byId = new Map<string, ContributorAppealRecord>()
      for (const a of persisted) byId.set(a.appealId, a)
      for (const a of appeals.values()) {
        if (!status || a.status === status) byId.set(a.appealId, a)
        else byId.delete(a.appealId)
      }
      return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    },
    ackNotifications(actorLogin: string, notificationIds: readonly string[]) {
      const norm = actorLogin.trim().toLowerCase()
      if (!norm || notificationIds.length === 0) return
      let set = ackedNoticesByActor.get(norm)
      if (!set) {
        set = new Set<string>()
        ackedNoticesByActor.set(norm, set)
      }
      for (const id of notificationIds) {
        if (id.trim()) set.add(id.trim())
      }
      options.policyEngine.ackNotifications?.(actorLogin, notificationIds, options.getRepository().trim() || undefined)
    },
    listAckedNotificationIds(actorLogin: string) {
      const norm = actorLogin.trim().toLowerCase()
      if (!norm) return []
      const persisted = options.policyEngine.listAckedNotificationIds?.(actorLogin, options.getRepository().trim() || undefined) ?? []
      const local = ackedNoticesByActor.get(norm)
      if (!local || local.size === 0) return persisted
      return [...new Set([...persisted, ...local])]
    },
    getOpsHealthAlerts() {
      const alerts: {
        readonly alertId: string
        readonly severity: 'action_needed' | 'info'
        readonly title: string
        readonly summary: string
        readonly timestamp: string
      }[] = []
      const eff = options.policyEngine.effectiveView(undefined, options.getRepository().trim() || undefined)
      const nowIso = new Date().toISOString()
      for (const c of eff.activeCircuits ?? []) {
        alerts.push({
          alertId: `ops-circuit:${c.targetKey}`,
          severity: 'action_needed',
          title: `运维告警：策略熔断器已触发 (${c.targetKey})`,
          summary: `${c.reason || '检测到出口异常或连续失败，该场景已自动降级保护。'}（只读知会：请前往 SA Admin Panel 3082 核查并解除熔断）`,
          timestamp: c.trippedAt ?? nowIso,
        })
      }
      if (eff.repoPolicy?.error) {
        alerts.push({
          alertId: `ops-repo-policy-sync:${eff.repoKey}`,
          severity: 'action_needed',
          title: `运维告警：.community-workflow/policy.yaml 同步失败`,
          summary: `${eff.repoPolicy.error}（线上已自动保持 LKG 安全快照，请前往 SA Admin Panel 3082 排查）`,
          timestamp: eff.repoPolicy.syncedAt ?? nowIso,
        })
      }
      return alerts
    },
    async listPlatformThreadComments(number, isPull) {
      const forge = scopedThreadForge(options.getForge(), options.getRepository(), resolveHostPlatform())
      return forge.comments(number, isPull)
    },
    async getPlatformThreadDetail(number, isPull) {
      const forge = scopedThreadForge(options.getForge(), options.getRepository(), resolveHostPlatform())
      return loadThreadDetail(forge, number, isPull)
    },
    async enrichDecisionCardProfiles(input) {
      const author = input.author?.trim()
      const repo = options.getRepository() || 'default/repo'
      const compiled = options.policyEngine.getCompiled(options.getRepository().trim() || undefined)
      const indexedAll = listIndexedItemsSync()

      // 1. L1 real-time developer profile from SA `corpus.sqlite` (`developer_profile` + live corpus items)
      let authorProfile: AuthorProfileSummary | undefined
      let inlineTrustProfile: Record<string, unknown> | undefined
      const l1Raw = author ? options.getDeveloperProfile?.(author) : undefined

      if (author) {
        const lowerAuthor = author.toLowerCase()
        const authorItems = indexedAll.filter(i => i.author.toLowerCase() === lowerAuthor)
        const openPrs = authorItems.filter(i => i.kind === 'pr' && i.state === 'open').length
        const mergedPrsFromCorpus = authorItems.filter(i => i.kind === 'pr' && i.state === 'merged').length
        const closedPrsFromCorpus = authorItems.filter(i => i.kind === 'pr' && i.state !== 'open').length
        const openIssues = authorItems.filter(i => i.kind === 'issue' && i.state === 'open').length
        const closedIssuesFromCorpus = authorItems.filter(i => i.kind === 'issue' && i.state !== 'open').length

        const prsMerged = Math.max(l1Raw?.prsMerged ?? 0, mergedPrsFromCorpus)
        const prsOpened = Math.max(l1Raw?.prsOpened ?? 0, authorItems.filter(i => i.kind === 'pr').length)
        const issuesOpened = Math.max(l1Raw?.issuesOpened ?? 0, authorItems.filter(i => i.kind === 'issue').length)
        const duplicates = l1Raw?.duplicates ?? 0
        const checkFailures = l1Raw?.checkFailures ?? 0
        const spamHits = l1Raw?.spamHits ?? 0
        const injectionHits = l1Raw?.injectionHits ?? 0
        const guardHits = spamHits + injectionHits

        const policyMaintainers = [...new Set([
          ...(compiled.service?.rbac?.maintainers ?? []),
          ...(compiled.service?.rbac?.admins ?? []),
          ...(compiled.admission.sigRoster?.maintainers ?? []),
        ])].filter(Boolean)
        const policyCommitters = [...new Set([
          ...(compiled.admission.sigRoster?.committers ?? []),
          ...[...compiled.admission.ownersMap.values()].flatMap(owners => owners),
        ])].filter(c => c && !policyMaintainers.some(m => m.toLowerCase() === c.toLowerCase()))

        const isMaintainerInPolicy = policyMaintainers.some(m => m.toLowerCase() === lowerAuthor)
        const isCommitterInPolicy = policyCommitters.some(c => c.toLowerCase() === lowerAuthor)
        const trustTier: AuthorProfileSummary['trustTier'] = l1Raw?.trustTier ?? (
          isMaintainerInPolicy
            ? 'maintainer'
            : (guardHits > 0 ? 'restricted' : (prsMerged >= 2 ? 'trusted' : (prsOpened + issuesOpened >= 3 ? 'regular' : 'newcomer')))
        )

        const baseGuidanceBadge: AuthorProfileSummary['guidanceBadge'] = trustTier === 'restricted' || guardHits > 0
          ? 'needs_extra_care'
          : (trustTier === 'trusted' || trustTier === 'maintainer')
            ? 'trusted_contributor'
            : (trustTier === 'newcomer' && prsMerged === 0)
              ? 'cold_start_newcomer'
              : 'standard'
        const baseGuidanceText = baseGuidanceBadge === 'needs_extra_care'
          ? `近期命中风控/高噪信号（风控 ${guardHits} · 重复 ${duplicates} · 检错 ${checkFailures}），建议人工核验`
          : baseGuidanceBadge === 'trusted_contributor'
            ? (trustTier === 'maintainer'
              ? `仓库核心维护者（已合入 ${prsMerged} PR）`
              : `活跃可信贡献者（已合入 ${prsMerged} PR · 累计提交 ${issuesOpened + prsOpened} 单）`)
            : baseGuidanceBadge === 'cold_start_newcomer'
              ? '首次/冷启动贡献者，建议温和引导补充上下文（样本不足保护）'
              : `常规社区贡献者（Issue ${issuesOpened} / PR ${prsOpened} · 已合入 ${prsMerged}）`

        authorProfile = {
          login: author,
          trustTier,
          prsMerged,
          prsOpened,
          issuesOpened,
          recentRiskHits: { duplicates, checkFailures, guardHits },
          guidanceBadge: baseGuidanceBadge,
          guidanceText: baseGuidanceText,
          source: 'sa_live_corpus',
        }

        const closedPrsTotal = Math.max(closedPrsFromCorpus, prsMerged)
        const closedUnmerged = Math.max(0, closedPrsTotal - prsMerged)
        const decidedIssues = Math.max(closedIssuesFromCorpus, duplicates)
        const validIssues = Math.max(0, decidedIssues - duplicates)
        inlineTrustProfile = {
          handle: author,
          community_role: isMaintainerInPolicy ? 'maintainer' : (isCommitterInPolicy ? 'committer' : 'external'),
          total_prs_submitted: prsOpened,
          open_prs_count: openPrs,
          closed_prs_total: closedPrsTotal,
          merged_prs_count: prsMerged,
          closed_unmerged_prs_count: closedUnmerged,
          total_issues_submitted: issuesOpened,
          open_issues_count: openIssues,
          closed_issues_total: closedIssuesFromCorpus,
          decided_issues_count: decidedIssues,
          valid_issues_count: validIssues,
          rejected_or_throttled_issues_count: duplicates,
          compliance_status: (injectionHits >= 1 || spamHits >= 2) ? 'active_violation' : 'clean_or_unknown',
          max_24h_submissions: Math.max(l1Raw?.windowCount ?? 0, l1Raw?.burstCount ?? 0),
        }
      }

      // 2. L2 CANN Profile Enhancer (`dsh-contributor-trust-gate` v0.3.0 + `dsh-maintainer-triage` v0.6.1), mounted by default
      const enhancerDisabled = options.profileEnhancer === false || process.env.COMMUNITY_MCP_PROFILE_ENHANCER === '0'
      const activeEnhancer = enhancerDisabled
        ? undefined
        : (options.profileEnhancer ?? defaultLiveProfileEnhancer)

      let cannTrustAdvisory: CannTrustAdvisorySummary | undefined = input.card.cannTrustAdvisory
      let cannTriageAdvisory: CannTriageAdvisorySummary | undefined = input.card.cannTriageAdvisory

      if (activeEnhancer) {
        const workItem = {
          platform: options.getPrimarySource?.() === 'github' ? 'github' : platform,
          repository: repo,
          kind: input.kind,
          number: input.number,
          author: author || 'unknown',
          title: input.title ?? input.card.title,
          body: input.body ?? input.card.summary,
          ...(input.labels ? { labels: input.labels } : {}),
          ...(input.changedPaths ? { changedFiles: input.changedPaths } : {}),
        }
        const cacheEpoch = `${l1Raw?.updatedAt ?? ''}:${input.updatedAt ?? ''}:${compiled.snapshot.snapshotId}`

        const trustPromise = (!cannTrustAdvisory && author)
          ? activeEnhancer.evaluateContributor({
            ...workItem,
            author,
            ...(inlineTrustProfile ? { inlineProfile: inlineTrustProfile } : {}),
            cacheEpoch,
          }).catch(() => undefined)
          : Promise.resolve(cannTrustAdvisory)

        // Build live inline roster from compiled PolicyV2 + open workload for `dsh-maintainer-triage`
        const maintainers = [...new Set([
          ...(compiled.service?.rbac?.maintainers ?? []),
          ...(compiled.service?.rbac?.admins ?? []),
          ...(compiled.admission.sigRoster?.maintainers ?? []),
        ])].filter(Boolean)
        const committers = [...new Set([
          ...(compiled.admission.sigRoster?.committers ?? []),
          ...[...compiled.admission.ownersMap.values()].flatMap(owners => owners),
        ])].filter(c => c && !maintainers.some(m => m.toLowerCase() === c.toLowerCase()))
        const hasRoster = maintainers.length > 0 || committers.length > 0
        const shouldRunTriage = Boolean(input.includeTriage) && !cannTriageAdvisory && hasRoster && (input.kind === 'issue' || Boolean(author))

        const triagePromise = shouldRunTriage
          ? (() => {
            const allRoster = [...maintainers, ...committers]
            const profiles = allRoster.map(handle => {
              const lower = handle.toLowerCase()
              const openIssuesAssigned = indexedAll.filter(i => i.kind === 'issue' && i.state === 'open' && i.assignees.some(a => a.toLowerCase() === lower)).length
              const openPrsReviewing = indexedAll.filter(i => i.kind === 'pr' && i.state === 'open' && i.assignees.some(a => a.toLowerCase() === lower)).length
              const ownedPaths: string[] = []
              for (const [dir, owners] of compiled.admission.ownersMap.entries()) {
                if (owners.some(o => o.toLowerCase() === lower)) {
                  ownedPaths.push(dir ? `${dir.replace(/\/+$/, '')}/**` : '**')
                }
              }
              return {
                handle,
                role: maintainers.includes(handle) ? 'maintainer' : 'committer',
                owned_paths: ownedPaths.length > 0 ? ownedPaths : ['**'],
                open_issues_assigned: openIssuesAssigned,
                open_prs_reviewing: openPrsReviewing,
              }
            })
            const candidateCommitters = (compiled.admission.candidateCommitters ?? []).map(c => ({
              gitcode_id: c.gitcodeId,
              mentor: c.mentor,
              paths: [...c.paths],
              started_at: c.startedAt,
              expires_at: c.expiresAt,
              source: c.source,
            }))
            return activeEnhancer.evaluateTriage({
              workItem,
              inlineRoster: {
                scope: { maintainers, committers },
                candidateCommitters,
                profiles,
                ...(compiled.admission.sigRoster?.rosterCommitSha ? { rosterCommitSha: compiled.admission.sigRoster.rosterCommitSha } : {}),
              },
              cacheEpoch,
            }).catch(() => undefined)
          })()
          : Promise.resolve(cannTriageAdvisory)

        const [resolvedTrust, resolvedTriage] = await Promise.all([trustPromise, triagePromise])
        cannTrustAdvisory = resolvedTrust
        cannTriageAdvisory = resolvedTriage

        if (authorProfile && cannTrustAdvisory) {
          const upgradedBadge: AuthorProfileSummary['guidanceBadge'] = (cannTrustAdvisory.verdict === 'intercept' || cannTrustAdvisory.verdict === 'defer')
            ? 'needs_extra_care'
            : (cannTrustAdvisory.coldStartProtected && authorProfile.guidanceBadge === 'standard')
              ? 'cold_start_newcomer'
              : authorProfile.guidanceBadge
          authorProfile = {
            ...authorProfile,
            guidanceBadge: upgradedBadge,
            source: 'sa_corpus_plus_cann_l2',
          }
        }
      }

      return {
        ...(authorProfile ? { authorProfile } : {}),
        ...(cannTrustAdvisory ? { cannTrustAdvisory } : {}),
        ...(cannTriageAdvisory ? { cannTriageAdvisory } : {}),
      }
    },
  }
}

const defaultLiveProfileEnhancer = new CannProfileEnhancer({
  liveMode: true,
  allowPortableSnapshots: false,
  timeoutMs: 3_000,
  cacheTtlMs: 300_000,
})

export interface SaMcpProjectMountTarget {
  readonly runtime: SaRuntimeLike
  readonly policyEngine: SaPolicyEngineBridgeLike
  readonly getForge: () => SaForgeLike | PolicyGatedForge | undefined
  readonly getRepository: () => string
  readonly getPrimarySource?: () => 'gitcode' | 'github'
  readonly getGitcodeApiBase?: () => string | undefined
  readonly resolveSaConfiguredToken?: (token: string) => { readonly login: string; readonly name?: string } | undefined
  readonly getIndexedItem?: McpGatewayHost['getIndexedItem']
  readonly getTargetDecisionTrace?: McpGatewayHost['getTargetDecisionTrace']
  readonly listCorpusItems?: () => readonly IndexedCommunityItem[]
  /** When true (SA-mounted runtime), background sidebar refreshes read exclusively from SA local SQLite/corpus state instead of polling GitCode directly. */
  readonly preferLocalCorpus?: boolean
  readonly listMaintainerCards?: () => Promise<readonly MaintainerInboxCard[]> | readonly MaintainerInboxCard[]
  readonly getCiDiagnosis?: (prNumber: number) => PersistedCiDiagnosisLike | undefined
  readonly getIssueVerification?: (issueNumber: number) => { readonly verdict?: string; readonly summary?: string } | undefined
  readonly getPrecheckRules?: () => HostPrecheckRules
  readonly getDeveloperProfile?: (login: string) => SaDeveloperProfileLike | undefined
  readonly profileEnhancer?: CannProfileEnhancer | false
  readonly classifyReviewComment?: CreateSaPolicyEngineBridgeHostOptions['classifyReviewComment']
  readonly syncObservedItemState?: CreateSaPolicyEngineBridgeHostOptions['syncObservedItemState']
}

export interface MountSaRuntimeMcpGatewayOptions extends SaMcpProjectMountTarget {
  readonly allowGithubAuth?: boolean
  readonly resolveProjectTarget?: (selector: string) => SaMcpProjectMountTarget | undefined
  readonly listProjectTargets?: () => readonly { readonly id: string; readonly repository: string; readonly platform?: 'gitcode' | 'github' }[]
  readonly mediaDir?: string
  readonly port?: number
  readonly bindHost?: string
  readonly allowedHosts?: readonly string[]
  readonly allowDemoPersonas?: boolean
  readonly disposers?: (() => void)[]
  readonly lifetime?: AbortSignal
  readonly onError?: (error: Error) => void
}

export interface MountedSaMcpGateway {
  readonly server: Server
  readonly host: McpGatewayHost
  readonly service: CommunityMcpGatewayService
  readonly bindHost: string
  readonly port: number
  close(): void
  /** Gracefully closes the HTTP server (including idle/active keep-alive sockets) and resolves once the port is released. */
  closeAsync(): Promise<void>
}

/**
 * One-call non-intrusive mount helper for `superagent/src/app/runtime.ts`.
 */
export function mountSaRuntimeMcpGateway(options: MountSaRuntimeMcpGatewayOptions): MountedSaMcpGateway {
  const rawPort = options.port ?? Number(process.env.COMMUNITY_MCP_PORT)
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    throw new Error(`Invalid COMMUNITY_MCP_PORT: ${String(options.port ?? process.env.COMMUNITY_MCP_PORT)}`)
  }
  const port = rawPort
  const bindHost = resolveGatewayBindHost(options.bindHost)
  const allowDemo = options.allowDemoPersonas ?? (process.env.COMMUNITY_MCP_DEMO === '1')

  const buildTargetBundle = (target: SaMcpProjectMountTarget) => {
    const targetHost = createSaPolicyEngineBridgeGatewayHost({
      getRepository: target.getRepository,
      ...(target.getPrimarySource ? { getPrimarySource: target.getPrimarySource } : {}),
      policyEngine: target.policyEngine,
      getForge: target.getForge,
      runtime: target.runtime,
      getIndexedItem: target.getIndexedItem,
      getTargetDecisionTrace: target.getTargetDecisionTrace,
      ...(target.listCorpusItems ? { listCorpusItems: target.listCorpusItems } : {}),
      ...(target.preferLocalCorpus !== undefined ? { preferLocalCorpus: target.preferLocalCorpus } : {}),
      ...(target.listMaintainerCards ? { listMaintainerCards: target.listMaintainerCards } : {}),
      ...(target.getCiDiagnosis ? { getCiDiagnosis: target.getCiDiagnosis } : {}),
      ...(target.getPrecheckRules ? { getPrecheckRules: target.getPrecheckRules } : {}),
      ...(target.getDeveloperProfile ? { getDeveloperProfile: target.getDeveloperProfile } : {}),
      ...(target.profileEnhancer !== undefined ? { profileEnhancer: target.profileEnhancer } : {}),
      ...(target.classifyReviewComment ? { classifyReviewComment: target.classifyReviewComment } : {}),
      ...(target.syncObservedItemState ? { syncObservedItemState: target.syncObservedItemState } : {}),
    })
    const targetAuth = new GitcodeIdentityResolver({
      repository: target.getRepository() || 'default/repo',
      getRepository: target.getRepository,
      ...(target.getGitcodeApiBase ? { getGitcodeApiBase: target.getGitcodeApiBase } : {}),
      ...(target.resolveSaConfiguredToken ? { resolveSaConfiguredToken: target.resolveSaConfiguredToken } : {}),
      ...(options.allowGithubAuth ? { allowGithubAuth: true } : {}),
      ...(target.getPrimarySource ? { getPrimarySource: target.getPrimarySource } : {}),
      allowDemoPersonas: allowDemo,
    })
    const targetService = new CommunityMcpGatewayService({ host: targetHost, auth: targetAuth })
    const targetDispatcher = new McpProtocolDispatcher(targetService)
    return { host: targetHost, service: targetService, dispatcher: targetDispatcher }
  }

  const primaryBundle = buildTargetBundle(options)
  const { host, service, dispatcher } = primaryBundle
  const projectBundleCache = new WeakMap<object, Map<string, { readonly service: CommunityMcpGatewayService; readonly dispatcher: McpProtocolDispatcher }>>()
  const resolveRepoService = options.resolveProjectTarget
    ? (selector: string) => {
        const target = options.resolveProjectTarget!(selector)
        if (!target) return undefined
        const primaryRepo = options.getRepository().toLowerCase()
        const targetRepo = target.getRepository().toLowerCase()
        const primarySource = options.getPrimarySource?.() ?? ''
        const targetSource = target.getPrimarySource?.() ?? ''
        if (target.runtime === options.runtime && targetRepo === primaryRepo && targetSource === primarySource) {
          return { service, dispatcher }
        }
        const subKey = `${targetSource}:${targetRepo}`
        let perRuntime = projectBundleCache.get(target.runtime as unknown as object)
        if (!perRuntime) {
          perRuntime = new Map()
          projectBundleCache.set(target.runtime as unknown as object, perRuntime)
        }
        const cached = perRuntime.get(subKey)
        if (cached) return cached
        const built = buildTargetBundle(target)
        const entry = { service: built.service, dispatcher: built.dispatcher }
        perRuntime.set(subKey, entry)
        return entry
      }
    : undefined

  const server = createGatewayHttpServer({
    service,
    dispatcher,
    bindHost,
    ...(resolveRepoService ? { resolveRepoService } : {}),
    ...(options.listProjectTargets ? { listAvailableProjects: options.listProjectTargets } : {}),
    ...(options.mediaDir ? { mediaDir: options.mediaDir } : {}),
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
  })

  let closingPromise: Promise<void> | undefined
  const closeAsync = (): Promise<void> => {
    if (closingPromise) return closingPromise
    closingPromise = new Promise<void>((resolveClose) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveClose()
      }
      const timer = setTimeout(done, 3_000)
      timer.unref?.()
      try {
        server.close(() => done())
        server.closeIdleConnections?.()
        server.closeAllConnections?.()
      } catch {
        done()
      }
    })
    return closingPromise
  }
  const close = () => {
    void closeAsync()
  }
  // Never allow async listen/socket errors (e.g. EADDRINUSE) to become unhandled errors that crash the host SA process
  server.on('error', (err: Error) => {
    if (options.onError) {
      options.onError(err)
    } else {
      process.stderr.write(`[mcp-gateway] HTTP server error on ${bindHost}:${port}: ${err.message}\n`)
    }
    close()
  })
  server.listen(port, bindHost)

  options.disposers?.push(close)
  options.lifetime?.addEventListener('abort', close, { once: true })

  return {
    server,
    host,
    service,
    bindHost,
    port,
    close,
    closeAsync,
  }
}
