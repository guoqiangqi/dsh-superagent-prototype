/**
 * Egress Bridge Decorator (`PolicyGatedForge`):
 * Transparently wraps any DSH-SA `Forge` (`GithubForge` / `GitcodeForge` for AtomGit API v5)
 * so every outbound write operation passes through Policy Gate ③ (`reviewEgress`) before reaching the host.
 *
 * Key capabilities with ZERO invasive edits to `superagent/src/plugins/*`:
 * 1. Auto-maps DSH-SA plugin comment markers (`<!-- dsh-superagent-... -->`) to governed `ScenarioId`s;
 * 2. Enforces `off / shadow / draft / auto` 4-state progressive rollout (intercepting `shadow` writes into `shadowLedger` with zero public noise);
 * 3. Enforces `Hypothesis != Decision` by defaulting un-scoped plugin calls to `inferred` mandates (blocking unauthorized proactive `closeIssue` / `merge`);
 * 4. Executes pre-send thread freshness re-read (`requireThreadFreshnessReread`) on `auto` proactive comments;
 * 5. Enforces TOCTOU live permission checks, two-phase human takeover freezes, and attention quota fallback routing.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { reviewEgress } from '../../gates/gate3-egress.ts'
import type {
  CompiledPolicy,
  DependencyReadSet,
  EgressActionKind,
  EgressInterceptReason,
  EgressReviewDecision,
  GoalMandateDraft,
  PolicyScopeDiff,
  PolicyTraceMeta,
  RuntimeCircuitBreaker,
  ScenarioId,
} from '../../types/index.ts'

// ============================================================================
// Structural mirror of DSH-SA `src/hosting/forge.ts#Forge` (synced to 647c135)
// ============================================================================

export type SaForgeSource = 'github' | 'gitcode'

export interface SaForgeItemLike {
  number: number
  title: string
  body: string | null
  state: string
  user: { login: string }
  labels: { name: string }[]
  assignees: { login: string }[]
  head?: { sha: string }
  headRepo?: string
  maintainerCanModify?: boolean
  merged?: boolean
  mergedAt?: string
  pullRequest?: boolean
  draft?: boolean
  updatedAt?: string
}

export interface SaForgeCommentLike {
  id: number
  rawId?: number | string
  actor: string
  text: string
  replyTo?: number
  at?: string
}

export interface SaForgeCheckStatusLike {
  state: 'success' | 'pending' | 'failure' | 'unknown'
  detail?: string
}

export interface SaForgeMergeLike {
  merged?: boolean
  sha?: string
  message?: string
  unreadable?: boolean
}

export interface SaForgePullDetailLike {
  number: number
  title: string
  body: string
  head: string
  base: string
  state: string
}

export interface SaForgeEntryLike {
  name: string
  path: string
  type: 'file' | 'dir'
}

export interface SaForgeReviewHistoryLike {
  markers: string[]
  history: string
  discussion: string[]
}

export interface SaForgeLike<
  TCorpusItem = any,
  TReviewPost = any,
  TReviewFile = any,
  TListOptions = any,
> {
  readonly source: SaForgeSource
  readonly hostLabel: 'GitHub' | 'GitCode'
  readonly repository: string
  readonly login: string
  load(number: number, pull: boolean, signal?: AbortSignal): Promise<SaForgeItemLike>
  comments(number: number, pull: boolean, signal?: AbortSignal): Promise<SaForgeCommentLike[]>
  changedPaths(number: number, signal?: AbortSignal): Promise<string[]>
  maintainers(file?: string, signal?: AbortSignal): Promise<string>
  hasRepositoryWrite?(login: string, signal?: AbortSignal): Promise<boolean>
  comment(number: number, body: string, pull?: boolean, signal?: AbortSignal): Promise<void>
  updateComment(commentId: number | string, body: string, pull?: boolean, signal?: AbortSignal, itemNumber?: number): Promise<void>
  addAssignee(number: number, login: string, pull: boolean, signal?: AbortSignal): Promise<void>
  setLabels(number: number, add: string, remove: string, signal?: AbortSignal, pull?: boolean): Promise<void>
  closeIssue(number: number, reason?: 'completed' | 'not_planned', signal?: AbortSignal): Promise<void>
  closePull(number: number, signal?: AbortSignal): Promise<void>
  merge(number: number, expectedHeadSha?: string, signal?: AbortSignal): Promise<SaForgeMergeLike>
  readCommit?(sha: string, signal?: AbortSignal): Promise<{ sha: string; treeSha: string; parents: string[] } | undefined>
  checkStatus?(number: number, signal?: AbortSignal): Promise<SaForgeCheckStatusLike>
  rerunFailedChecks?(number: number, signal?: AbortSignal): Promise<boolean>
  failedCheckLogs?(number: number, signal?: AbortSignal): Promise<{ jobName?: string; detail: string } | undefined>
  readFile(path: string, ref?: string, signal?: AbortSignal): Promise<string | undefined>
  listDirectory(path: string, ref?: string, signal?: AbortSignal): Promise<SaForgeEntryLike[]>
  listRecent?(limit: number, signal?: AbortSignal): Promise<TCorpusItem[]>
  listPage?(options: TListOptions, signal?: AbortSignal): Promise<{ items: TCorpusItem[]; hasMore: boolean }>
  loadOpenPull(number: number, signal?: AbortSignal): Promise<SaForgePullDetailLike | undefined>
  pullFiles(number: number, signal?: AbortSignal): Promise<TReviewFile[]>
  reviewHistory(number: number, signal?: AbortSignal): Promise<SaForgeReviewHistoryLike>
  publishReview(number: number, headSha: string, post: TReviewPost, files: readonly TReviewFile[], signal?: AbortSignal): Promise<number>
  prepareReviewWorktree(stateDir: string, number: number, headSha: string, prepareCmd: string, signal?: AbortSignal): Promise<string>
}

// ============================================================================
// Scoped Egress Context & Intercepted Ledgers
// ============================================================================

export class EgressInterceptedError extends Error {
  readonly interceptReason: EgressInterceptReason
  readonly trace: PolicyTraceMeta

  constructor(
    interceptReason: EgressInterceptReason,
    trace: PolicyTraceMeta,
  ) {
    super(`[G3_INTERCEPT:${interceptReason}] Outbound action blocked (${trace.reasonCode})`)
    this.name = 'EgressInterceptedError'
    this.interceptReason = interceptReason
    this.trace = trace
  }
}

export interface EgressExecutionScope {
  readonly actionId?: string
  readonly ticketId?: string
  readonly scenarioId?: ScenarioId
  readonly modulePathHint?: string
  readonly candidateMaintainers?: readonly string[]
  readonly mandate?: GoalMandateDraft
  readonly readSet?: Partial<DependencyReadSet>
  readonly targetAudience?: 'public_thread' | 'internal_maintainer_panel'
}

export interface ShadowRecordedEntry {
  readonly actionId: string
  readonly kind: EgressActionKind
  readonly targetNumber?: number
  readonly isPull?: boolean
  readonly scenarioId?: ScenarioId
  readonly payload: Readonly<Record<string, unknown>>
  readonly recordedAt: string
  readonly trace: PolicyTraceMeta
}

export interface DraftHeldEntry {
  readonly actionId: string
  readonly kind: EgressActionKind
  readonly targetNumber?: number
  readonly isPull?: boolean
  readonly scenarioId?: ScenarioId
  readonly routedMaintainers: readonly string[]
  readonly payload: Readonly<Record<string, unknown>>
  readonly createdAt: string
  readonly trace: PolicyTraceMeta
}

export interface InterceptRecordedEntry {
  readonly actionId: string
  readonly kind: EgressActionKind
  readonly targetNumber?: number
  readonly isPull?: boolean
  readonly interceptReason: EgressInterceptReason
  readonly payload: Readonly<Record<string, unknown>>
  readonly interceptedAt: string
  readonly trace: PolicyTraceMeta
}

export interface LivePermissionVerifyResult {
  readonly stillAuthorized: boolean
  readonly checkedAt: string
  readonly freshnessTtlMs: number
}

export interface PolicyGatedForgeOptions {
  readonly getCompiledPolicy: () => CompiledPolicy
  readonly circuitBreaker?: RuntimeCircuitBreaker
  /** Live TOCTOU actor permission resolver (`highRisk: true` requires `freshnessTtlMs === 0`). */
  readonly verifyLiveActorPermission?: (
    actorLogin: string,
    highRiskWrite: boolean,
    target: { readonly op: unknown; readonly number?: number; readonly isPull?: boolean },
  ) => Promise<LivePermissionVerifyResult> | LivePermissionVerifyResult
  readonly isTicketFrozenOrTakenOver?: (ticketId?: string, targetNumber?: number, isPull?: boolean) => boolean
  readonly isWriteLeaseValid?: (leaseId: string) => boolean
  readonly areAdoptedDecisionsCurrent?: (decisions: readonly { readonly decisionId: string; readonly revision: number }[]) => boolean
  readonly getMaintainerPendingCounts?: () => Readonly<Record<string, number>>
  readonly getAuthorizedRepoCollaborators?: () => ReadonlySet<string> | undefined
  readonly getPolicyDiffsSinceSnapshot?: (snapshotId: string) => readonly PolicyScopeDiff[] | undefined
  /**
   * Optional custom freshness detector called right before sending an `auto` proactive comment.
   * Return `true` to suppress duplicate posting when a human or another bot already covered the issue.
   */
  readonly isCommentSupersededOnFreshReread?: (ctx: {
    readonly item: SaForgeItemLike
    readonly latestComments: readonly SaForgeCommentLike[]
    readonly proposedBody: string
  }) => boolean
  /** When `false`, intercepted writes record into `interceptLedger` and return silently instead of throwing (useful for fire-and-forget shadow plugins). Defaults to `true`. */
  readonly throwOnIntercept?: boolean
  readonly now?: () => string
  readonly onDecision?: (decision: EgressReviewDecision, kind: EgressActionKind) => void
}

export const MARKER_TO_SCENARIO: readonly [string, ScenarioId, string][] = [
  ['<!-- dsh-superagent-issue-check -->', 'issue_missing_info', 'issue-check'],
  ['<!-- dsh-superagent-dedup -->', 'issue_root_cause_dedup', 'intake-dedup'],
  ['<!-- dsh-superagent-auto-responder -->', 'issue_auto_response', 'auto-responder'],
  ['<!-- dsh-superagent-issue-verify -->', 'issue_auto_response', 'auto-responder'],
  ['<!-- dsh-superagent-triage-context -->', 'issue_auto_response', 'issue-triage-label'],
  ['<!-- dsh-superagent-ci-doctor -->', 'pr_ci_diagnosis', 'ci-doctor'],
  ['<!-- dsh-superagent-guard -->', 'intake_coarse_screening', 'intake-guard'],
  ['<!-- dsh-superagent-pr-check -->', 'intake_coarse_screening', 'pr-check'],
  ['<!-- dsh-superagent-triage -->', 'reviewer_recommendation', 'workflow-triage'],
  ['<!-- dsh-superagent-review:', 'pr_incremental_review', 'review'],
  ['<!-- dsh-superagent-stale -->', 'stale_lifecycle', 'stale-lifecycle'],
]

/** Explicit human-command/confirmation reply markers (authorized via explicit Mandate rather than proactive ScenarioId). */
export const EXPLICIT_COMMAND_MARKERS: readonly string[] = [
  '<!-- dsh-superagent-delegation -->',
  '<!-- dsh-superagent-delegated-merge:',
  '<!-- dsh-superagent-merge:',
  '<!-- dsh-superagent-accept:',
  '<!-- dsh-superagent-confirm:',
  '<!-- dsh-superagent-assisted-fix -->',
  '<!-- dsh-superagent-pr-ai-update -->',
]

export function inferScenarioFromText(body: string): { scenarioId?: ScenarioId; pluginId?: string } {
  for (const [marker, scenarioId, pluginId] of MARKER_TO_SCENARIO) {
    if (body.includes(marker)) {
      return { scenarioId, pluginId }
    }
  }
  return {}
}

function inferScenarioFromLabel(addLabel: string): ScenarioId | undefined {
  const lower = addLabel.trim().toLowerCase()
  if (!lower) return undefined
  if (lower.includes('duplicate')) return 'issue_root_cause_dedup'
  if (lower.includes('issue-check')) return 'issue_missing_info'
  if (lower.includes('pr-check') || lower.includes('needs-human-review') || lower.includes('rate-limited') || lower.includes('guard-override')) return 'intake_coarse_screening'
  if (['confirmed', 'already-fixed', 'invalid', 'needs-confirm', 'needs-confirmation', 'question'].includes(lower)) {
    return 'issue_auto_response'
  }
  return undefined
}

export class PolicyGatedForge<
  TCorpusItem = any,
  TReviewPost = any,
  TReviewFile = any,
  TListOptions = any,
> implements SaForgeLike<TCorpusItem, TReviewPost, TReviewFile, TListOptions> {
  private readonly scopeStorage = new AsyncLocalStorage<EgressExecutionScope>()
  private actionCounter = 0

  readonly shadowLedger: ShadowRecordedEntry[] = []
  readonly draftQueue: DraftHeldEntry[] = []
  readonly interceptLedger: InterceptRecordedEntry[] = []
  readonly freshnessSuppressedCount = { total: 0 }

  readonly readCommit?: SaForgeLike['readCommit']
  readonly checkStatus?: (number: number, signal?: AbortSignal) => Promise<SaForgeCheckStatusLike>
  readonly rerunFailedChecks?: (number: number, signal?: AbortSignal) => Promise<boolean>
  readonly failedCheckLogs?: (number: number, signal?: AbortSignal) => Promise<{ jobName?: string; detail: string } | undefined>
  readonly listRecent?: (limit: number, signal?: AbortSignal) => Promise<TCorpusItem[]>
  readonly listPage?: (options: TListOptions, signal?: AbortSignal) => Promise<{ items: TCorpusItem[]; hasMore: boolean }>

  private readonly inner: SaForgeLike<TCorpusItem, TReviewPost, TReviewFile, TListOptions>
  private readonly options: PolicyGatedForgeOptions

  constructor(
    inner: SaForgeLike<TCorpusItem, TReviewPost, TReviewFile, TListOptions>,
    options: PolicyGatedForgeOptions,
  ) {
    this.inner = inner
    this.options = options
    if (inner.readCommit) this.readCommit = (sha, signal) => inner.readCommit!(sha, signal)
    if (inner.checkStatus) {
      this.checkStatus = (number, signal) => inner.checkStatus!(number, signal)
    }
    if (inner.failedCheckLogs) {
      this.failedCheckLogs = (number, signal) => inner.failedCheckLogs!(number, signal)
    }
    if (inner.listRecent) {
      this.listRecent = (limit, signal) => inner.listRecent!(limit, signal)
    }
    if (inner.listPage) {
      this.listPage = (opts, signal) => inner.listPage!(opts, signal)
    }
    if (inner.rerunFailedChecks) {
      this.rerunFailedChecks = async (number, signal) => {
        const decision = await this.evaluateWrite({
          kind: 'sync_check_status',
          targetNumber: number,
          isPull: true,
          fallbackScenarioId: 'pr_ci_diagnosis',
          fallbackPluginId: 'ci-doctor',
          payload: { op: 'rerunFailedChecks', number },
        })
        if (decision.verdict !== 'send_auto') return false
        return inner.rerunFailedChecks!(number, signal)
      }
    }
  }

  get source(): SaForgeSource {
    return this.inner.source
  }
  get hostLabel(): 'GitHub' | 'GitCode' {
    return this.inner.hostLabel
  }
  get repository(): string {
    return this.inner.repository
  }
  get login(): string {
    return this.inner.login
  }

  /** Runs an async callback with an explicit `GoalMandateDraft`, `DependencyReadSet`, or `ScenarioId` bound in `AsyncLocalStorage`. */
  withScope<T>(scope: EgressExecutionScope, fn: () => Promise<T>): Promise<T> {
    return this.scopeStorage.run(scope, fn)
  }

  // ============================================================================
  // Read-only pass-through operations
  // ============================================================================

  load(number: number, pull: boolean, signal?: AbortSignal): Promise<SaForgeItemLike> {
    return this.inner.load(number, pull, signal)
  }
  comments(number: number, pull: boolean, signal?: AbortSignal): Promise<SaForgeCommentLike[]> {
    return this.inner.comments(number, pull, signal)
  }
  changedPaths(number: number, signal?: AbortSignal): Promise<string[]> {
    return this.inner.changedPaths(number, signal)
  }
  hasRepositoryWrite(login: string, signal?: AbortSignal): Promise<boolean> {
    return this.inner.hasRepositoryWrite?.(login, signal) ?? Promise.resolve(false)
  }
  maintainers(file?: string, signal?: AbortSignal): Promise<string> {
    return this.inner.maintainers(file, signal)
  }
  readFile(path: string, ref?: string, signal?: AbortSignal): Promise<string | undefined> {
    return this.inner.readFile(path, ref, signal)
  }
  listDirectory(path: string, ref?: string, signal?: AbortSignal): Promise<SaForgeEntryLike[]> {
    return this.inner.listDirectory(path, ref, signal)
  }
  loadOpenPull(number: number, signal?: AbortSignal): Promise<SaForgePullDetailLike | undefined> {
    return this.inner.loadOpenPull(number, signal)
  }
  pullFiles(number: number, signal?: AbortSignal): Promise<TReviewFile[]> {
    return this.inner.pullFiles(number, signal)
  }
  reviewHistory(number: number, signal?: AbortSignal): Promise<SaForgeReviewHistoryLike> {
    return this.inner.reviewHistory(number, signal)
  }
  prepareReviewWorktree(stateDir: string, number: number, headSha: string, prepareCmd: string, signal?: AbortSignal): Promise<string> {
    return this.inner.prepareReviewWorktree(stateDir, number, headSha, prepareCmd, signal)
  }

  // ============================================================================
  // Gate ③ Governed Write Operations
  // ============================================================================

  async comment(number: number, body: string, pull = false, signal?: AbortSignal): Promise<void> {
    const inferred = inferScenarioFromText(body)
    const decision = await this.evaluateWrite({
      kind: 'post_comment',
      targetNumber: number,
      isPull: pull,
      fallbackScenarioId: inferred.scenarioId,
      fallbackPluginId: inferred.pluginId,
      payload: { op: 'comment', number, pull, body },
    })
    if (decision.verdict !== 'send_auto') return

    // Pre-send freshness re-read invariant (`architecture.md` 4.1)
    if (decision.requireThreadFreshnessReread) {
      const [liveItem, liveComments] = await Promise.all([
        this.inner.load(number, pull, signal).catch(() => undefined),
        this.inner.comments(number, pull, signal).catch(() => [] as SaForgeCommentLike[]),
      ])
      if (liveItem && liveItem.state && liveItem.state !== 'open') {
        this.freshnessSuppressedCount.total += 1
        return
      }
      if (
        liveItem
        && this.options.isCommentSupersededOnFreshReread?.({
          item: liveItem,
          latestComments: liveComments,
          proposedBody: body,
        })
      ) {
        this.freshnessSuppressedCount.total += 1
        return
      }
    }

    await this.inner.comment(number, body, pull, signal)
  }

  async updateComment(commentId: number | string, body: string, pull = false, signal?: AbortSignal, itemNumber?: number): Promise<void> {
    const inferred = inferScenarioFromText(body)
    const targetNumber = typeof itemNumber === 'number' && Number.isSafeInteger(itemNumber) && itemNumber > 0 ? itemNumber : undefined
    const decision = await this.evaluateWrite({
      kind: 'post_comment',
      ...(targetNumber !== undefined ? { targetNumber } : {}),
      isPull: pull,
      fallbackScenarioId: inferred.scenarioId,
      fallbackPluginId: inferred.pluginId,
      payload: { op: 'updateComment', commentId, pull, body, ...(targetNumber !== undefined ? { number: targetNumber } : {}) },
    })
    if (decision.verdict !== 'send_auto') return
    await this.inner.updateComment(commentId, body, pull, signal)
  }

  async addAssignee(number: number, login: string, pull: boolean, signal?: AbortSignal): Promise<void> {
    const isExplicit = this.scopeStorage.getStore()?.mandate?.strength === 'explicit'
    const decision = await this.evaluateWrite({
      kind: 'assign_reviewer',
      targetNumber: number,
      isPull: pull,
      fallbackScenarioId: 'reviewer_recommendation',
      candidateMaintainers: [login],
      payload: { op: 'addAssignee', number, login, pull },
    })
    if (decision.verdict !== 'send_auto') return
    const routedTarget = isExplicit ? login : (decision.routedMaintainers[0] ?? login)
    await this.inner.addAssignee(number, routedTarget, pull, signal)
  }

  async setLabels(number: number, add: string, remove: string, signal?: AbortSignal, pull = false): Promise<void> {
    const decision = await this.evaluateWrite({
      kind: 'set_labels',
      targetNumber: number,
      isPull: pull,
      fallbackScenarioId: inferScenarioFromLabel(add),
      payload: { op: 'setLabels', number, add, remove, pull },
    })
    if (decision.verdict !== 'send_auto') return
    await this.inner.setLabels(number, add, remove, signal, pull)
  }

  async closeIssue(number: number, reason?: 'completed' | 'not_planned', signal?: AbortSignal): Promise<void> {
    const decision = await this.evaluateWrite({
      kind: 'close_or_merge',
      targetNumber: number,
      isPull: false,
      fallbackScenarioId: reason === 'not_planned' ? 'issue_root_cause_dedup' : undefined,
      payload: { op: 'closeIssue', number, reason },
    })
    if (decision.verdict !== 'send_auto') return
    await this.inner.closeIssue(number, reason, signal)
  }

  async closePull(number: number, signal?: AbortSignal): Promise<void> {
    const decision = await this.evaluateWrite({
      kind: 'close_or_merge',
      targetNumber: number,
      isPull: true,
      payload: { op: 'closePull', number },
    })
    if (decision.verdict !== 'send_auto') return
    await this.inner.closePull(number, signal)
  }

  async merge(number: number, expectedHeadSha?: string, signal?: AbortSignal): Promise<SaForgeMergeLike> {
    const decision = await this.evaluateWrite({
      kind: 'close_or_merge',
      targetNumber: number,
      isPull: true,
      payload: { op: 'merge', number, expectedHeadSha },
    })
    if (decision.verdict !== 'send_auto') {
      return { merged: false, message: `Blocked by Policy Gate ③ (${decision.verdict})` }
    }
    return this.inner.merge(number, expectedHeadSha, signal)
  }

  async publishReview(
    number: number,
    headSha: string,
    post: TReviewPost,
    files: readonly TReviewFile[],
    signal?: AbortSignal,
  ): Promise<number> {
    const decision = await this.evaluateWrite({
      kind: 'post_comment',
      targetNumber: number,
      isPull: true,
      fallbackScenarioId: 'pr_incremental_review',
      fallbackPluginId: 'review',
      payload: { op: 'publishReview', number, headSha, post },
    })
    if (decision.verdict !== 'send_auto') return 0
    return this.inner.publishReview(number, headSha, post, files, signal)
  }

  // ============================================================================
  // Internal Gate ③ Evaluation & Ledger Bookkeeping
  // ============================================================================

  private nowIso(): string {
    return this.options.now?.() ?? new Date().toISOString()
  }

  private async evaluateWrite(params: {
    readonly kind: EgressActionKind
    readonly targetNumber?: number
    readonly isPull?: boolean
    readonly fallbackScenarioId?: ScenarioId
    readonly fallbackPluginId?: string
    readonly candidateMaintainers?: readonly string[]
    readonly payload: Readonly<Record<string, unknown>>
  }): Promise<EgressReviewDecision> {
    const scope = this.scopeStorage.getStore()
    const latestCompiled = this.options.getCompiledPolicy()
    this.actionCounter += 1
    const actionId = scope?.actionId ?? `egress-${this.actionCounter}`

    // Default un-scoped calls (e.g. background proactive plugins in CommunityDispatch) to `inferred` mandate!
    // Explicit human-delegated actions pass an explicit `mandate` via `withScope(...)`.
    const mandate: GoalMandateDraft = scope?.mandate ?? {
      actorLogin: this.inner.login || 'agent:proactive',
      strength: 'inferred',
      allowedActions: ['read_analyze', 'post_comment', 'sync_check_status', 'manage_labels_assignees', 'propose_patch_only'],
      pinnedSnapshot: latestCompiled.snapshot,
    }

    // Proactive `fallbackScenarioId` (e.g. `issue_root_cause_dedup` for `closeIssue('not_planned')`,
    // `reviewer_recommendation` for `addAssignee`) applies only to inferred background automation.
    // Explicit human commands (`@agent 关闭`, `@agent 转派`, `@agent 解释原因`) are governed by explicit RBAC/mandate
    // unless the caller explicitly bound a `scope.scenarioId`.
    const scenarioId = scope?.scenarioId ?? (mandate.strength === 'explicit' ? undefined : params.fallbackScenarioId)

    const readSet: DependencyReadSet = {
      createdUnderSnapshot: scope?.readSet?.createdUnderSnapshot ?? mandate.pinnedSnapshot,
      ...(scope?.readSet?.targetBranch ? { targetBranch: scope.readSet.targetBranch } : {}),
      ...(scope?.readSet?.changedPaths ? { changedPaths: scope.readSet.changedPaths } : {}),
      ...(scope?.readSet?.pluginId ?? params.fallbackPluginId
        ? { pluginId: scope?.readSet?.pluginId ?? params.fallbackPluginId }
        : {}),
      ...(scope?.readSet?.pluginVersion ? { pluginVersion: scope.readSet.pluginVersion } : {}),
      adoptedDecisions: scope?.readSet?.adoptedDecisions ?? [],
      ...(scope?.readSet?.writeLease ? { writeLease: scope.readSet.writeLease } : {}),
      sourceVisibility: scope?.readSet?.sourceVisibility ?? 'public',
    }

    const highRiskWrite = params.kind === 'push_branch' || params.kind === 'close_or_merge' || params.kind === 'sync_check_status'
    const liveActorPermission: LivePermissionVerifyResult = this.options.verifyLiveActorPermission
      ? await this.options.verifyLiveActorPermission(mandate.actorLogin, highRiskWrite, {
          op: params.payload.op, number: params.targetNumber, isPull: params.isPull,
        })
      : { stillAuthorized: true, checkedAt: this.nowIso(), freshnessTtlMs: 0 }

    const ticketFrozen = this.options.isTicketFrozenOrTakenOver?.(scope?.ticketId, params.targetNumber, params.isPull) ?? false
    const writeLeaseValid = readSet.writeLease
      ? (this.options.isWriteLeaseValid?.(readSet.writeLease.leaseId) ?? true)
      : true
    const adoptedCurrent = readSet.adoptedDecisions.length > 0
      ? (this.options.areAdoptedDecisionsCurrent?.(readSet.adoptedDecisions) ?? true)
      : true

    const decision = reviewEgress(
      {
        actionId,
        ...(scope?.ticketId ? { ticketId: scope.ticketId } : {}),
        kind: params.kind,
        ...(scenarioId ? { scenarioId } : {}),
        ...(scope?.modulePathHint ? { modulePathHint: scope.modulePathHint } : {}),
        ...(scope?.candidateMaintainers ?? params.candidateMaintainers
          ? { candidateMaintainers: scope?.candidateMaintainers ?? params.candidateMaintainers }
          : {}),
        mandate,
        readSet,
      },
      {
        // Permission checks may yield while a new community policy is being installed.
        latestCompiled: this.options.getCompiledPolicy(),
        circuitState: this.options.circuitBreaker?.snapshot() ?? new Map(),
        ticketFrozenOrTakenOver: ticketFrozen,
        writeLeaseStillValid: writeLeaseValid,
        allAdoptedDecisionsCurrent: adoptedCurrent,
        liveActorPermission,
        targetAudience: scope?.targetAudience ?? 'public_thread',
        maintainerPendingCounts: this.options.getMaintainerPendingCounts?.() ?? {},
        authorizedRepoCollaborators: this.options.getAuthorizedRepoCollaborators?.(),
        policyDiffsSinceReadSet: this.options.getPolicyDiffsSinceSnapshot?.(readSet.createdUnderSnapshot.snapshotId),
      },
    )

    if (decision.verdict === 'record_shadow') {
      this.shadowLedger.push(
        Object.freeze({
          actionId,
          kind: params.kind,
          ...(params.targetNumber !== undefined ? { targetNumber: params.targetNumber } : {}),
          ...(params.isPull !== undefined ? { isPull: params.isPull } : {}),
          ...(scenarioId ? { scenarioId } : {}),
          payload: params.payload,
          recordedAt: this.nowIso(),
          trace: decision.trace,
        }),
      )
      this.options.onDecision?.(decision, params.kind)
      return decision
    }

    if (decision.verdict === 'hold_draft') {
      this.draftQueue.push(
        Object.freeze({
          actionId,
          kind: params.kind,
          ...(params.targetNumber !== undefined ? { targetNumber: params.targetNumber } : {}),
          ...(params.isPull !== undefined ? { isPull: params.isPull } : {}),
          ...(scenarioId ? { scenarioId } : {}),
          routedMaintainers: decision.routedMaintainers,
          payload: params.payload,
          createdAt: this.nowIso(),
          trace: decision.trace,
        }),
      )
      this.options.onDecision?.(decision, params.kind)
      return decision
    }

    if (decision.verdict === 'intercept_recheck') {
      this.interceptLedger.push(
        Object.freeze({
          actionId,
          kind: params.kind,
          ...(params.targetNumber !== undefined ? { targetNumber: params.targetNumber } : {}),
          ...(params.isPull !== undefined ? { isPull: params.isPull } : {}),
          interceptReason: decision.interceptReason,
          payload: params.payload,
          interceptedAt: this.nowIso(),
          trace: decision.trace,
        }),
      )
      this.options.onDecision?.(decision, params.kind)
      if (this.options.throwOnIntercept !== false) {
        throw new EgressInterceptedError(decision.interceptReason, decision.trace)
      }
      return decision
    }

    this.options.onDecision?.(decision, params.kind)
    return decision
  }
}

/**
 * Drop-in companion matching DSH-SA `ForgeRegistry` (`get / require / available`),
 * wrapping each configured `Forge` provider in a `PolicyGatedForge`.
 */
export class GatedForgeRegistry<TForge extends SaForgeLike = SaForgeLike> {
  private readonly providers: Partial<Record<SaForgeSource, () => TForge | undefined>>

  constructor(providers: Partial<Record<SaForgeSource, () => TForge | undefined>>) {
    this.providers = providers
  }

  get(source: string): TForge | undefined {
    const key = source === 'gitcode' ? 'gitcode' : source === 'github' ? 'github' : undefined
    return key ? this.providers[key]?.() : undefined
  }

  require(source: string): TForge {
    const forge = this.get(source)
    if (!forge) throw new Error(`${source === 'gitcode' ? 'GitCode' : 'GitHub'} is not configured`)
    return forge
  }

  available(): SaForgeSource[] {
    return (['github', 'gitcode'] as const).filter(source => this.get(source) !== undefined)
  }
}
