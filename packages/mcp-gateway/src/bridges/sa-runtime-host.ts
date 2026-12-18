/**
 * Host Bridge Contract & Live `superagent` Runtime Adapter (`createSaMcpGatewayHost`).
 *
 * Connects `@community-workflows/mcp-gateway` to Guoqiang's `superagent` `Runtime` +
 * `@community-workflows/policy-engine`'s `SaRuntimePolicyBridge` with ZERO edits to `superagent/src/plugins/*`:
 * - All outbound platform mutations route exclusively through `PolicyGatedForge` (`SA-COMP-01 / 04`);
 * - Never exposes `superagent` Admin Panel `/orchestrator/api/*` endpoints (`architecture.md` §3.1 L2);
 * - Never modifies or pushes `.community-workflow/policy.yaml` (`SA-COMP-06`).
 */
import {
  matchesRosterLogin,
  parseOwnersContent,
  PolicyGatedForge,
  WORKFLOW_STAGES,
  type CompiledPolicy,
  type LegacySaSettingsLike,
  type LOrgBaseline,
  type PlatformActorRole,
  type PolicyGovernanceHub,
  type SaActorRef,
  type SaForgeCommentLike,
  type SaForgeLike,
  type SaMandateLike,
  type SaPolicyPort,
  type SaRuntimePolicyBridge,
  type SaThreadLike,
  type SaTriggerLike,
  type SigRosterBundle,
  type TakeoverSession,
  type WorkflowStage,
} from '../../../policy-engine/src/index.ts'
import { redactDiagnosticText } from '../gateway/desensitize.ts'
import { resolveWorkflowStage } from '../gateway/workflow-presentation.ts'
import type {
  AuthorProfileSummary,
  TargetDecisionTrace,
  CannTriageAdvisorySummary,
  CannTrustAdvisorySummary,
  CollisionCandidate,
  ContributorAppealRecord,
  ContributorWorkItemStatus,
  IssueCheckResult,
  DraftDecisionOverrideInput,
  MaintainerInboxCard,
  OutboundGovernanceReceipt,
  PolicyHierarchyInspectionView,
  RepoIssueTemplateSummary,
} from '../types.ts'

const VALID_WORKFLOW_STAGES: ReadonlySet<string> = new Set<string>(WORKFLOW_STAGES)

export function normalizeWorkflowStage(rawStage: string | undefined, fallback: WorkflowStage = 'I0'): WorkflowStage {
  return rawStage && VALID_WORKFLOW_STAGES.has(rawStage)
    ? (rawStage as WorkflowStage)
    : fallback
}

export interface ParsedCommunityTargetRef {
  readonly kind: 'issue' | 'pr'
  readonly number: number
  /** Canonical lowercase ref used in MCP/API payloads, e.g. `issue#10` or `pr#42`. */
  readonly canonicalId: string
  /** Human-readable display label, e.g. `Issue #10` or `PR #42`. */
  readonly displayLabel: string
  /** Internal PolicyStateStore takeover key, e.g. `community:issue:10` or `community:pr:42`. */
  readonly storeKey: string
}

export function formatCommunityTargetRef(kind: 'issue' | 'pr', number: number): string {
  return `${kind}#${number}`
}

export function formatCommunityDisplayRef(kind: 'issue' | 'pr', number: number): string {
  return `${kind === 'pr' ? 'PR' : 'Issue'} #${number}`
}

export function parseCommunityTargetRef(raw: string | undefined): ParsedCommunityTargetRef | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  const match = /^(?:community:)?(issue|pr|pull)\s*[#:]\s*(\d+)$/i.exec(trimmed)
  if (!match) return undefined
  const num = Number(match[2])
  if (!Number.isInteger(num) || num <= 0) return undefined
  const kind: 'issue' | 'pr' = match[1]!.toLowerCase() === 'issue' ? 'issue' : 'pr'
  return {
    kind,
    number: num,
    canonicalId: formatCommunityTargetRef(kind, num),
    displayLabel: formatCommunityDisplayRef(kind, num),
    storeKey: `community:${kind}:${num}`,
  }
}

export interface IndexedCommunityItem {
  readonly kind: 'issue' | 'pr'
  readonly number: number
  readonly title: string
  readonly body: string
  readonly state: 'open' | 'closed' | 'merged'
  readonly author: string
  readonly labels: readonly string[]
  readonly assignees: readonly string[]
  readonly changedPaths: readonly string[]
  readonly stage: WorkflowStage
  readonly goalTicketId?: string
  readonly mergeable?: boolean
  readonly headSha?: string
  readonly conflictEpoch?: string
  readonly updatedAt: string
}

export function openItemWaitingReason(
  assignees: readonly string[],
  kind: 'issue' | 'pr' = 'issue',
  labels: readonly string[] = [],
  issuePassedLabel = 'issue-check-passed',
): string {
  const lower = labels.map(l => l.toLowerCase())
  if (assignees.length > 0) {
    return `已指派给 @${assignees.join('、@')}，等待责任人评审与跟进处理。`
  }
  if (lower.includes(kind === 'issue' ? issuePassedLabel : 'pr-check-passed')) {
    return kind === 'pr'
      ? '规范性检查已通过，等待门禁回执与维护者/Committer 代码评审。'
      : '规范性检查已通过，等待维护者分诊并指派模块责任人。'
  }
  return kind === 'pr'
    ? 'PR 已进入自动化治理队列，等待预检、门禁回执与代码评审。'
    : 'Issue 已进入自动化治理队列，正在等待准入风控、同根查重与规范性检查。'
}

export interface DirectMentionSignal {
  /** Same source comment key as the activity digest, independent of excerpt truncation. */
  readonly commentKey?: string
  readonly mentionedLogin: string
  readonly actor: string
  readonly excerpt: string
  readonly at: string
}

export interface TargetActivityCommentSummary {
  readonly commentKey?: string
  readonly actor: string
  readonly excerpt: string
  readonly at: string
  readonly automated?: boolean
}

export interface TargetActivityDigest {
  readonly updatedAt: string
  readonly recentComments: readonly TargetActivityCommentSummary[]
  readonly addedLabels: readonly string[]
  readonly removedLabels: readonly string[]
  readonly stateChange?: {
    readonly from: 'open' | 'closed' | 'merged'
    readonly to: 'open' | 'closed' | 'merged'
    readonly at: string
  }
}

export interface TargetCollaborationSignals {
  readonly kind: 'issue' | 'pr'
  readonly number: number
  readonly mergeable?: boolean
  readonly headSha?: string
  readonly conflictEpoch?: string
  readonly prReviewFeedback?: ContributorWorkItemStatus['prReviewFeedback']
  readonly issueVerification?: ContributorWorkItemStatus['issueVerification']
  /** Latest timestamp when the Issue/PR author commented or pushed a new commit after review. */
  readonly latestAuthorActivityAt?: string
  /** Latest timestamp when a reviewer requested changes or a check/remediation was posted. */
  readonly latestReviewOrRemediationAt?: string
  /** True when a PR's current head SHA differs from the previously reviewed commit SHA. */
  readonly authorPushedNewCommit?: boolean
  /** Reviewer logins who previously reviewed or requested changes on this target. */
  readonly reviewers?: readonly string[]
  /** Recent human `@mention` signals on this open thread (excluding bots & self-mentions). */
  readonly directMentions?: readonly DirectMentionSignal[]
  /** Latest comment timestamp keyed by lowercase actor login, used to suppress already-answered mentions. */
  readonly latestCommentAtByActor?: Readonly<Record<string, string>>
  /** Aggregated repository activity digest (new comments, label changes, state transitions) to notify submitters & maintainers without spam. */
  readonly activityDigest?: TargetActivityDigest
  /** Structured CI auto-fix resolution signal when a previously failing PR gate was healed and re-passed on a newer commit. */
  readonly ciAutoFixResolved?: {
    readonly gateRuleId: string
    readonly jobName: string
    readonly failedHeadSha?: string
    readonly fixedHeadSha: string
    readonly summary: string
    readonly resolvedAt: string
  }
  /** Active `ci-doctor` diagnosis signal (auto mode) so maintainers receive a quiet FYI while auto-fix runs. */
  readonly ciAutoFixInProgress?: {
    readonly gateRuleId: string
    readonly jobName: string
    readonly headSha: string
    readonly summary: string
    readonly updatedAt: string
  }
  /** True when a PR was authored by the repo's SA bot (e.g., Issue auto-fix PR), so code review routes to Maintainers. */
  readonly isAgentPr?: boolean
}

export interface ConfirmedDecisionRecord {
  readonly targetKind?: 'issue' | 'pr'
  readonly targets?: readonly { readonly kind: 'issue' | 'pr'; readonly number: number }[]
  readonly decisionId: string
  readonly revision: number
  readonly kind: 'root_cause_dedup' | 'competing_pr_selection' | 'triage_assignment' | 'flood_quarantine'
  readonly summary: string
  readonly primaryNumber: number
  readonly relatedNumbers: readonly number[]
  readonly confirmedBy: string
  readonly confirmedAt: string
  /** Structured assignees explicitly set by this decision (prevents misreading `confirmedBy` as an assignee). */
  readonly assignedOwners?: readonly string[]
  readonly goalTicketId?: string
}

export interface SaTicketThreadBinding {
  readonly kind: 'issue' | 'pr'
  readonly number: number
}

export interface OpenGoalTicketSummary {
  readonly ticketId: string
  readonly title: string
  readonly stage: WorkflowStage
  readonly rawStage?: string
  readonly primaryIssueNumber?: number
  readonly targetKind?: 'issue' | 'pr'
  readonly targetNumbers?: readonly number[]
  /** Complete set of bound forge threads (e.g. both originating Issue #53 and own PR #43) for takeover freeze checks (`R3-01`). */
  readonly boundTargets?: readonly SaTicketThreadBinding[]
  readonly requiredDeliverables: readonly string[]
  readonly neededContribution: string
}

export interface HostPolicyCompileContext {
  readonly baselineCommitSha?: string
  readonly ownersFilesContent?: Readonly<Record<string, string>>
  readonly sigRosterBundle?: SigRosterBundle
  readonly explicitLocalRootOwners?: readonly string[]
}

export interface HostPrecheckRules {
  readonly intakeGuardEnabled?: boolean
  readonly dedupEnabled?: boolean
  readonly prCheckEnabled?: boolean
  readonly requireLinkedIssue?: boolean
  readonly minDescriptionChars?: number
  readonly blockSecretsAndSensitiveFiles?: boolean
  readonly conflictWarningEnabled?: boolean
  readonly requireDco?: boolean
  readonly maxChangedFiles?: number
  readonly blockReviewOnFail?: boolean
  readonly prCheckPassedLabel?: string
  readonly prCheckFailedLabel?: string
  readonly issueCheckEnabled?: boolean
  readonly issueCheckBlockAccept?: boolean
  readonly issueCheckPassedLabel?: string
  readonly issueCheckFailedLabel?: string
  readonly issueVerifyEnabled?: boolean
  readonly autoResponderEnabled?: boolean
  readonly triageLabelEnabled?: boolean
  readonly reviewEnabled?: boolean
  readonly ciDoctorEnabled?: boolean
  readonly staleLifecycleEnabled?: boolean
  readonly assistedFixEnabled?: boolean
  readonly sourceAttributionEnabled?: boolean
  readonly sandboxVerifyEnabled?: boolean
}

export interface PlatformThreadDetail {
  readonly kind: 'issue' | 'pr'
  readonly number: number
  readonly repository: string
  readonly title: string
  readonly body: string
  readonly state: 'open' | 'closed' | 'merged'
  readonly author: string
  readonly labels: readonly string[]
  readonly assignees: readonly string[]
  readonly changedPaths: readonly string[]
  readonly updatedAt?: string
  readonly url?: string
}

// Both host adapters must bind detail and comment reads to the same physical forge.
export function scopedThreadForge(
  forge: SaForgeLike | undefined, repository: string, platform: McpGatewayHost['platform'],
): SaForgeLike {
  if (!forge || forge.repository.toLowerCase() !== repository.toLowerCase()
    || forge.source !== (platform === 'atomgit' ? 'gitcode' : platform)) {
    throw new Error('Thread source is not bound to the selected repository')
  }
  return forge
}

export async function loadThreadDetail(forge: SaForgeLike, number: number, isPull: boolean): Promise<PlatformThreadDetail> {
  const live = await forge.load(number, isPull)
  if (live.number !== number || (live.pullRequest && !isPull)) throw new Error('Unexpected thread target')
  const state = live.state.toLowerCase()
  return {
    kind: isPull ? 'pr' : 'issue', number, repository: forge.repository,
    title: live.title, body: live.body ?? '',
    state: live.merged || state === 'merged' ? 'merged' : state === 'open' || state === 'opened' ? 'open' : 'closed',
    author: live.user.login,
    labels: (live.labels ?? []).map(l => l.name),
    assignees: (live.assignees ?? []).map(a => a.login),
    changedPaths: isPull ? await forge.changedPaths(number).catch(() => []) : [],
    updatedAt: live.updatedAt,
  }
}

export interface McpGatewayHost {
  getIndexedItem?(kind: 'issue' | 'pr', number: number): IndexedCommunityItem | undefined | Promise<IndexedCommunityItem | undefined>
  getTargetDecisionTrace?(kind: 'issue' | 'pr', number: number, visibility?: 'public' | 'full'): TargetDecisionTrace | Promise<TargetDecisionTrace>
  getDraftResolution?(actionId: string): { status: 'approved' | 'discarded'; operatorLogin?: string; resolvedAt?: string; targetNumber?: number; isPull?: boolean } | undefined
  readonly platform: 'gitcode' | 'github' | 'atomgit'
  readonly repository: string
  readonly targetBranch: string
  readonly hub: PolicyGovernanceHub
  readonly gatedForge: PolicyGatedForge
  getRawPolicyYaml(): string
  /** Returns the YAML and Policy Center comparisons from one snapshot-bound read. */
  getPolicyInspection?(snapshot: CompiledPolicy['snapshot']): Pick<PolicyHierarchyInspectionView, 'currentRepoPolicyYaml' | 'fieldComparisons'>
  getOrgBaseline?(): LOrgBaseline
  getPolicyCompileContext?(): HostPolicyCompileContext
  /** Optional live SA `prCheck` / `issueCheck` rule settings so MCP precheck stays 100% aligned with SA plugins. */
  getPrecheckRules?(): HostPrecheckRules
  /** Optional live repository Issue templates parsed from `.gitcode/ISSUE_TEMPLATE` / `.github/ISSUE_TEMPLATE`. */
  loadRepoIssueTemplates?(): Promise<readonly RepoIssueTemplateSummary[]>
  onHeldDraftResolved?(actionId: string, decision: 'approve' | 'discard', operatorLogin: string): void
  /** Optional host executor for held drafts (comment, labels, assignee, review, close, merge, or structured maintainer overrides). */
  executeHeldDraftAction?(params: {
    readonly actionId: string
    readonly kind: string
    readonly operatorLogin: string
    readonly decision?: 'approve' | 'discard'
    readonly editedBody?: string
    readonly override?: DraftDecisionOverrideInput
    readonly changedPaths?: readonly string[]
  }): Promise<{ readonly ok: boolean; readonly note?: string; readonly unblockedGate?: boolean; readonly cascadedCount?: number; readonly error?: string; readonly code?: string; readonly details?: Record<string, unknown> }>
  resolveTargetChangedPaths?(number: number, isPull: boolean): Promise<readonly string[]>
  listIndexedItems(): readonly IndexedCommunityItem[]
  getConfirmedDecision?(decisionId: string): ConfirmedDecisionRecord | undefined
  listConfirmedDecisions(): readonly ConfirmedDecisionRecord[]
  listOpenGoalTickets(): readonly OpenGoalTicketSummary[]
  /** Optional live platform state reconciliation (auto-closes stale drafts/takeovers and refreshes labels/titles/new items). */
  syncLiveStates?(): Promise<void>
  /** Optional collaboration signals (PR mergeable, review verdict, author re-review updates, direct `@mentions`) extracted from cached live metadata/comments. */
  listCollaborationSignals?(): readonly TargetCollaborationSignals[]
  getCollaborationSignals?(kind: 'issue' | 'pr', number: number): TargetCollaborationSignals | undefined
  /** Optional host-provided recent approved reviewer/owner assignments (including fallback-recorded assignments). */
  listApprovedAssignments?(): readonly {
    readonly kind: 'issue' | 'pr'
    readonly number: number
    readonly assigneeLogin: string
    readonly assignedBy?: string
    readonly assignedAt: string
    readonly source: 'approved_draft' | 'sa_ticket'
  }[]
  /** Optional host-provided active community takeovers (already translated to public Issue/PR refs). */
  listActiveTakeovers?(): readonly TakeoverSession[]
  /** Optional L1 + L2 read-only developer profile & triage enhancer for Maintainer decision cards (NEVER exposed to contributors or public comments). */
  enrichDecisionCardProfiles?(input: {
    readonly card: MaintainerInboxCard
    readonly kind: 'issue' | 'pr'
    readonly number: number
    readonly author?: string
    readonly title?: string
    readonly body?: string
    readonly labels?: readonly string[]
    readonly changedPaths?: readonly string[]
    readonly updatedAt?: string
    readonly includeTriage?: boolean
  }): Promise<{
    readonly authorProfile?: AuthorProfileSummary
    readonly cannTrustAdvisory?: CannTrustAdvisorySummary
    readonly cannTriageAdvisory?: CannTriageAdvisorySummary
  }>
  /** Read the published check for an authored Issue. A forced refresh never reuses old evidence. */
  getIssueCheck?(number: number, login: string): IssueCheckResult
  refreshIssueCheck?(number: number, login: string): Promise<IssueCheckResult>
  getContributorStatuses(login: string): Promise<readonly ContributorWorkItemStatus[]>
  getStaticMaintainerCards(): Promise<readonly MaintainerInboxCard[]>
  markCardResolved(cardId: string, resolution: {
    readonly status: 'Confirmed_Decision' | 'Taken_Over_By_Human'
    readonly decision?: ConfirmedDecisionRecord
  }): void
  /** Auto-closes redundant pending Gate ③ drafts once a maintainer settles the same target/step via a card decision. */
  reconcileDraftsAfterCardDecision?(input: {
    readonly targetNumbers: readonly number[]
    readonly isPull: boolean
    readonly scenarios: readonly ('reviewer_recommendation' | 'intake_coarse_screening' | 'issue_root_cause_dedup')[]
    readonly operatorLogin: string
  }): readonly string[]
  recordAuditReceipt(receipt: OutboundGovernanceReceipt): void
  listAuditReceipts(): readonly OutboundGovernanceReceipt[]
  saveAppeal?(appeal: ContributorAppealRecord): void
  listAppeals?(status?: 'pending' | 'resolved'): readonly ContributorAppealRecord[]
  ackNotifications?(actorLogin: string, notificationIds: readonly string[]): void
  listAckedNotificationIds?(actorLogin: string): readonly string[]
  getOpsHealthAlerts?(): readonly {
    readonly alertId: string
    readonly severity: 'action_needed' | 'info'
    readonly title: string
    readonly summary: string
    readonly timestamp: string
  }[]
  listPlatformThreadComments(number: number, isPull: boolean): Promise<readonly SaForgeCommentLike[]>
  getPlatformThreadDetail?(number: number, isPull: boolean): Promise<PlatformThreadDetail | undefined>
  resetDemoScenario?(): Promise<void>
}

export interface SaTicketLike {
  readonly id: string
  readonly title: string
  readonly stage?: string
  readonly issueNumber?: number
  readonly pullNumber?: number
  readonly assignees?: readonly string[]
  readonly channels?: readonly {
    readonly source?: string
    readonly thread?: string
    readonly address?: Readonly<Record<string, string>>
  }[]
  readonly follows?: readonly {
    readonly thread: string
    readonly own?: boolean
    readonly closed?: unknown
  }[]
  readonly ended?: unknown
  readonly delivery?: unknown
  readonly attention?: unknown
  readonly assignments?: readonly unknown[]
}

/** Minimal structural subset of DSH-SA `Runtime` needed for zero-coupling host mounting. */
export interface SaRuntimeLike {
  readonly store: {
    readonly tickets: {
      open(): readonly SaTicketLike[]
    }
  }
}

export interface CreateSaMcpGatewayHostOptions {
  readonly platform?: 'gitcode' | 'github' | 'atomgit'
  readonly repository: string
  /** Optional dynamic repository getter so runtime settings updates remain aligned. */
  readonly getRepository?: () => string
  readonly targetBranch?: string
  readonly policyBridge: SaRuntimePolicyBridge
  /** Optional dynamic policy bridge getter when repository config rotates at runtime. */
  readonly getPolicyBridge?: () => SaRuntimePolicyBridge
  readonly gatedForge?: PolicyGatedForge
  /** Dynamic getter so runtime credential updates always share the single active `PolicyGatedForge`. */
  readonly getGatedForge?: () => PolicyGatedForge | undefined
  readonly runtime?: SaRuntimeLike
  readonly getRawPolicyYaml?: () => string
  readonly getPolicyCompileContext?: () => HostPolicyCompileContext
  readonly listCorpusItems?: () => readonly IndexedCommunityItem[]
  readonly listMaintainerCards?: () => Promise<readonly MaintainerInboxCard[]> | readonly MaintainerInboxCard[]
}

/**
 * Projects a live `superagent` `Store.settings()` value into `LegacySaSettingsLike`
 * without `any` casts or Zod `.catchall(unknown)` structural mismatches (`TS2322`).
 */
export function toLegacySaSettings(raw: unknown): LegacySaSettingsLike {
  if (!raw || typeof raw !== 'object') return {}
  const s = raw as Record<string, any>
  const evalMode = s.eval?.mode === 'off' || s.eval?.mode === 'observe' || s.eval?.mode === 'auto'
    ? (s.eval.mode as 'off' | 'observe' | 'auto')
    : undefined

  let projectedSources: Record<string, { readonly enabled?: boolean; readonly config?: Readonly<Record<string, unknown>> }> | undefined
  if (s.sources && typeof s.sources === 'object') {
    projectedSources = {}
    for (const [k, v] of Object.entries(s.sources as Record<string, any>)) {
      if (v && typeof v === 'object') {
        projectedSources[k] = {
          ...(typeof v.enabled === 'boolean' ? { enabled: v.enabled } : {}),
          ...(v.config && typeof v.config === 'object' ? { config: v.config as Readonly<Record<string, unknown>> } : {}),
        }
      }
    }
  }

  let projectedPolicySources: Record<string, {
    readonly bots?: readonly { readonly id: string }[]
    readonly fallback?: readonly { readonly id: string }[]
  }> | undefined
  if (s.policy?.sources && typeof s.policy.sources === 'object') {
    projectedPolicySources = {}
    for (const [k, v] of Object.entries(s.policy.sources as Record<string, any>)) {
      if (!v || typeof v !== 'object') continue
      const bots = Array.isArray(v.bots)
        ? v.bots.filter((item: any): item is { readonly id: string } => Boolean(item && typeof item === 'object' && typeof item.id === 'string'))
        : undefined
      const fallback = Array.isArray(v.fallback)
        ? v.fallback.filter((item: any): item is { readonly id: string } => Boolean(item && typeof item === 'object' && typeof item.id === 'string'))
        : undefined
      projectedPolicySources[k] = {
        ...(bots ? { bots } : {}),
        ...(fallback ? { fallback } : {}),
      }
    }
  }

  const wfRoster = s.policy?.workflow?.roster
  const rosterChoice = wfRoster === 'maintainers' || wfRoster === 'owners' || wfRoster === 'either'
    ? (wfRoster as 'maintainers' | 'owners' | 'either')
    : undefined
  const maintainersFile = typeof s.policy?.workflow?.maintainersFile === 'string'
    ? s.policy.workflow.maintainersFile
    : undefined

  return {
    ...(projectedSources ? { sources: projectedSources } : {}),
    ...(evalMode ? { eval: { mode: evalMode } } : {}),
    ...(projectedPolicySources || rosterChoice || maintainersFile
      ? {
          policy: {
            ...(projectedPolicySources ? { sources: projectedPolicySources } : {}),
            ...(rosterChoice || maintainersFile
              ? {
                  workflow: {
                    ...(rosterChoice ? { roster: rosterChoice } : {}),
                    ...(maintainersFile ? { maintainersFile } : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(s.guard && typeof s.guard === 'object'
      ? {
          guard: {
            ...(typeof s.guard.enabled === 'boolean' ? { enabled: s.guard.enabled } : {}),
            ...(typeof s.guard.burstLimitPerTenMin === 'number' ? { burstLimitPerTenMin: s.guard.burstLimitPerTenMin } : {}),
          },
        }
      : {}),
    ...(s.dedup && typeof s.dedup === 'object' && typeof s.dedup.enabled === 'boolean'
      ? { dedup: { enabled: s.dedup.enabled } }
      : {}),
    ...(s.autoResponder && typeof s.autoResponder === 'object'
      ? {
          autoResponder: {
            ...(typeof s.autoResponder.enabled === 'boolean' ? { enabled: s.autoResponder.enabled } : {}),
            ...(typeof s.autoResponder.verifyValidity === 'boolean' ? { verifyValidity: s.autoResponder.verifyValidity } : {}),
            ...(typeof s.autoResponder.sourceAttribution === 'boolean' ? { sourceAttribution: s.autoResponder.sourceAttribution } : {}),
          },
        }
      : {}),
    ...(s.issueCheck && typeof s.issueCheck === 'object' && typeof s.issueCheck.enabled === 'boolean'
      ? { issueCheck: { enabled: s.issueCheck.enabled } }
      : {}),
    ...(s.prCheck && typeof s.prCheck === 'object'
      ? {
          prCheck: {
            ...(typeof s.prCheck.enabled === 'boolean' ? { enabled: s.prCheck.enabled } : {}),
            ...(typeof s.prCheck.conflictWarning === 'boolean' ? { conflictWarning: s.prCheck.conflictWarning } : {}),
          },
        }
      : {}),
    ...(s.ciDoctor && typeof s.ciDoctor === 'object' && typeof s.ciDoctor.enabled === 'boolean'
      ? { ciDoctor: { enabled: s.ciDoctor.enabled } }
      : {}),
    ...(s.review && typeof s.review === 'object' && typeof s.review.enabled === 'boolean'
      ? { review: { enabled: s.review.enabled } }
      : {}),
  }
}

function parseThreadRefToken(thread: string | undefined): { readonly kind: 'issue' | 'pr'; readonly number: number } | undefined {
  if (!thread || typeof thread !== 'string') return undefined
  const m = /(?:^|:)(pull|pr|issue)s?:(\d+)$/i.exec(thread.trim())
  if (!m) return undefined
  const num = Number(m[2])
  if (!Number.isInteger(num) || num <= 0) return undefined
  const kind = m[1]!.toLowerCase().startsWith('issue') ? 'issue' : 'pr'
  return { kind, number: num }
}

/**
 * Extracts ALL distinct forge `(kind, number)` thread bindings associated with a native DSH-SA `Ticket`
 * (covering both own PRs in `follows` and originating Issues in `channels`, e.g. Issue #53 + own PR #43).
 */
export function extractAllSaTicketThreadBindings(ticket: SaTicketLike): readonly SaTicketThreadBinding[] {
  const hits: SaTicketThreadBinding[] = []
  const pushUnique = (kind: 'issue' | 'pr', number: number) => {
    if (!Number.isInteger(number) || number <= 0) return
    if (!hits.some(h => h.kind === kind && h.number === number)) {
      hits.push({ kind, number })
    }
  }

  if (typeof ticket.pullNumber === 'number') pushUnique('pr', ticket.pullNumber)
  if (typeof ticket.issueNumber === 'number') pushUnique('issue', ticket.issueNumber)

  const activeFollows = (ticket.follows ?? []).filter(f => !f.closed)
  const orderedFollows = [
    ...activeFollows.filter(f => f.own),
    ...activeFollows.filter(f => !f.own),
  ]
  for (const f of orderedFollows) {
    const parsed = parseThreadRefToken(f.thread)
    if (parsed) pushUnique(parsed.kind, parsed.number)
  }

  for (const ch of ticket.channels ?? []) {
    const fromThread = parseThreadRefToken(ch.thread)
    if (fromThread) {
      pushUnique(fromThread.kind, fromThread.number)
      continue
    }
    const addr = ch.address
    if (!addr) continue
    const rawNum = Number(addr.number ?? addr.pull ?? addr.issue)
    if (!Number.isInteger(rawNum) || rawNum <= 0) continue
    const isPr = addr.pr === '1' || addr.pr === 'true' || addr.pull === '1' || addr.pull === 'true' || addr.kind === 'pr' || addr.kind === 'pull'
    const isIssue = addr.pr === '0' || addr.pr === 'false' || addr.kind === 'issue' || (addr.issue !== undefined && addr.pr === undefined)
    if (isPr) pushUnique('pr', rawNum)
    else if (isIssue) pushUnique('issue', rawNum)
  }

  return hits
}

/**
 * Extracts primary display `(kind, numbers)` plus full `allBindings` from a native DSH-SA `Ticket`.
 * Never invents fallback target `#1` when a ticket has no unambiguous forge binding.
 */
export function extractSaTicketThreadTargets(ticket: SaTicketLike): {
  readonly kind?: 'issue' | 'pr'
  readonly numbers: readonly number[]
  readonly allBindings: readonly SaTicketThreadBinding[]
} {
  const allBindings = extractAllSaTicketThreadBindings(ticket)
  if (allBindings.length === 0) {
    return { numbers: [], allBindings }
  }
  const primaryKind = allBindings[0]!.kind
  const numbers = allBindings.filter(h => h.kind === primaryKind).map(h => h.number)
  return { kind: primaryKind, numbers, allBindings }
}

/**
 * Checks whether a ticket is bound to `(targetNumber, isPull)` across ALL of its bound threads
 * (both originating Issues and own PRs, without cross-freezing same-numbered items of a different kind).
 */
export function isSaTicketBoundToTarget(ticket: SaTicketLike, targetNumber: number, isPull: boolean): boolean {
  if (!Number.isInteger(targetNumber) || targetNumber <= 0) return false
  const expectedKind: 'issue' | 'pr' = isPull ? 'pr' : 'issue'
  return extractAllSaTicketThreadBindings(ticket).some(
    b => b.kind === expectedKind && b.number === targetNumber,
  )
}

/**
 * Resolves `PlatformActorRole` for `SaPolicyAdapter` while honoring native SA panel `allowed` lists
 * for non-forge sources (e.g. Feishu) or `sa-panel` mode when no in-repo `OWNERS` / SIG roster is loaded.
 */
export function resolveSaEngineActorRole(params: {
  readonly compiled: CompiledPolicy
  readonly actor: SaActorRef
  readonly isNativeAllowedSender: boolean
}): PlatformActorRole {
  const { compiled, actor, isNativeAllowedSender } = params
  const isForgeSource = actor.source === 'gitcode' || actor.source === 'github' || actor.source === 'atomgit'
  const hasCompiledRepoGovernance = compiled.admission.ownersMap.size > 0
    || Boolean(compiled.admission.sigRoster)
    || compiled.admission.candidateCommitters.length > 0

  if (!isForgeSource) {
    return isNativeAllowedSender ? 'maintainer' : 'contributor'
  }
  if (!hasCompiledRepoGovernance && isNativeAllowedSender) {
    return 'maintainer'
  }

  const sigRoster = compiled.admission.sigRoster
  if (sigRoster && matchesRosterLogin(sigRoster.maintainers, actor.id, sigRoster.strictCaseGitcodeId)) {
    return 'maintainer'
  }
  const strictCase = sigRoster?.strictCaseGitcodeId ?? false
  for (const [dirKey, owners] of compiled.admission.ownersMap.entries()) {
    if (matchesRosterLogin(owners, actor.id, strictCase)) {
      if (dirKey !== '' && dirKey !== '.' && dirKey !== '*') {
        return 'committer'
      }
      if (
        sigRoster
        && matchesRosterLogin(sigRoster.committers, actor.id, sigRoster.strictCaseGitcodeId)
        && !matchesRosterLogin(sigRoster.maintainers, actor.id, sigRoster.strictCaseGitcodeId)
      ) {
        return 'committer'
      }
      return 'maintainer'
    }
  }
  if (sigRoster && matchesRosterLogin(sigRoster.committers, actor.id, sigRoster.strictCaseGitcodeId)) {
    return 'committer'
  }
  return 'contributor'
}

/**
 * Composes DSH-SA's native `settingsPolicy` (`allowed` sender lists, `admission` matrix, enabled `rules`)
 * with `@community-workflows/policy-engine`'s `SaPolicyPort` (Gate ① redlines, takeover freeze, circuit breaker).
 *
 * A trigger or mandate must pass the native Source admission check FIRST and then pass community Gate ①,
 * taking the stricter of the two admission strengths (`R3-02`).
 */
const GOV_READONLY_ADMISSION_SCOPE_KEY = '__communityGovExplicitMode'
const GOV_READONLY_ADMISSION_SCOPE_VAL = 'readonly_admission'

export function composeSaEnginePolicy<
  TTrigger extends SaTriggerLike,
  TThread extends SaThreadLike,
  TTicket extends { id: string; mandate: SaMandateLike; ended?: { at: string; by: string; outcome: string; reason?: string } },
  TMandate extends SaMandateLike,
  TGateResult extends { admissible: false; reason: string } | { admissible: true; strength: 'explicit' | 'inferred'; basis: any },
>(
  nativePolicy: {
    version: string
    paused: boolean
    evalTimeoutMs: number
    gate(trigger: TTrigger, thread: TThread, tickets: TTicket[]): TGateResult
    revalidate(mandate: TMandate): boolean
    admitsInferred(rules: readonly string[]): boolean
  },
  governancePolicy: SaPolicyPort,
): {
  version: string
  paused: boolean
  evalTimeoutMs: number
  gate(trigger: TTrigger, thread: TThread, tickets: TTicket[]): TGateResult
  revalidate(mandate: TMandate): boolean
  admitsInferred(rules: readonly string[]): boolean
} {
  return {
    version: `${nativePolicy.version}:${governancePolicy.version}`,
    paused: nativePolicy.paused || governancePolicy.paused,
    evalTimeoutMs: nativePolicy.evalTimeoutMs,
    gate(trigger, thread, tickets) {
      const nativeRes = nativePolicy.gate(trigger, thread, tickets)
      if (!nativeRes.admissible) {
        return nativeRes
      }
      const cleanTriggerMeta = { ...trigger.meta }
      delete cleanTriggerMeta[GOV_READONLY_ADMISSION_SCOPE_KEY]
      const cleanTrigger = { ...trigger, meta: cleanTriggerMeta }
      const safeThread: SaThreadLike = thread ?? {
        key: `${trigger.source}:${trigger.threads[0]?.id ?? trigger.id}`,
        ref: trigger.threads[0] ?? { source: trigger.source, id: trigger.id },
        subscriptions: [],
      }
      const govRes = governancePolicy.gate(cleanTrigger, safeThread, tickets)
      if (!govRes.admissible) {
        return { admissible: false, reason: govRes.reason } as TGateResult
      }
      const strength: 'explicit' | 'inferred' =
        nativeRes.strength === 'inferred' || govRes.strength === 'inferred'
          ? 'inferred'
          : 'explicit'
      const rawBasis = nativeRes.basis && typeof nativeRes.basis === 'object' ? nativeRes.basis : {}
      const nextScope: Record<string, unknown> =
        rawBasis.scope && typeof rawBasis.scope === 'object'
          ? { ...(rawBasis.scope as Record<string, unknown>) }
          : {}
      delete nextScope[GOV_READONLY_ADMISSION_SCOPE_KEY]
      if (
        strength === 'explicit'
        && trigger.human
        && !governancePolicy.revalidate({
          actor: trigger.actor,
          strength: 'explicit',
          basis: rawBasis,
          policyVersion: governancePolicy.version,
          scope: '',
        })
      ) {
        nextScope[GOV_READONLY_ADMISSION_SCOPE_KEY] = GOV_READONLY_ADMISSION_SCOPE_VAL
      }
      return {
        ...nativeRes,
        strength,
        basis: {
          ...rawBasis,
          scope: nextScope,
        },
      }
    },
    revalidate(mandate) {
      if (!nativePolicy.revalidate(mandate)) {
        return false
      }
      if (governancePolicy.revalidate(mandate)) {
        return true
      }
      const rawScope = mandate.basis?.scope
      if (
        mandate.strength !== 'explicit'
        || mandate.basis?.via === 'bot'
        || !rawScope
        || typeof rawScope !== 'object'
        || (rawScope as Record<string, unknown>)[GOV_READONLY_ADMISSION_SCOPE_KEY] !== GOV_READONLY_ADMISSION_SCOPE_VAL
      ) {
        return false
      }
      const cleanMeta = { ...(rawScope as Record<string, unknown>) }
      delete cleanMeta[GOV_READONLY_ADMISSION_SCOPE_KEY]
      const source = mandate.basis.source ?? mandate.actor.source
      const addressed: 'mention' | 'direct' =
        'addressed' in mandate.basis && mandate.basis.addressed === 'direct' ? 'direct' : 'mention'
      const threadRef = { source, id: `revalidate:${mandate.actor.id}` }
      const recheck = governancePolicy.gate(
        {
          id: `revalidate:${source}:${mandate.actor.id}`,
          source,
          threads: [threadRef],
          actor: mandate.actor,
          human: true,
          addressed,
          at: new Date().toISOString(),
          text: '',
          meta: cleanMeta,
        },
        {
          key: `${source}:${threadRef.id}`,
          ref: threadRef,
          subscriptions: [],
        },
        [],
      )
      return recheck.admissible && recheck.strength === 'explicit'
    },
    admitsInferred(rules) {
      return nativePolicy.admitsInferred(rules) && governancePolicy.admitsInferred(rules)
    },
  }
}

/**
 * Wraps a raw `Forge` into a `PolicyGatedForge` whose Gate ③ takeover check inspects
 * both explicit `ticketId` scopes AND native open SA tickets bound to `(targetNumber, isPull)`.
 */
export function wrapSaRuntimeForge<TForge extends SaForgeLike>(
  getBridge: () => SaRuntimePolicyBridge,
  rawForge: TForge,
  runtime?: SaRuntimeLike,
): PolicyGatedForge {
  return new PolicyGatedForge(rawForge, {
    getCompiledPolicy: () => getBridge().hub.currentPolicy(),
    circuitBreaker: getBridge().hub.circuitBreaker,
    isTicketFrozenOrTakenOver: (ticketId, targetNumber, isPull) => {
      const hub = getBridge().hub
      if (ticketId && hub.writeLeases.isTicketFrozen(ticketId)) return true
      if (runtime && typeof targetNumber === 'number' && targetNumber > 0) {
        return runtime.store.tickets.open().some(
          t => !t.ended && isSaTicketBoundToTarget(t, targetNumber, Boolean(isPull)) && hub.writeLeases.isTicketFrozen(t.id),
        )
      }
      return false
    },
    isWriteLeaseValid: leaseId => getBridge().hub.writeLeases.isLeaseValid(leaseId),
    getPolicyDiffsSinceSnapshot: snapId => getBridge().hub.diffsSinceSnapshot(snapId),
    throwOnIntercept: false,
  })
}

/**
 * Wraps a baseline `Forge` reader during `refreshBaseline` so the actual loaded
 * `.community-workflow/policy.yaml` text and `OWNERS` / `MAINTAINERS` contents are captured
 * for `inspectPolicyHierarchy` and `validateRepoPolicyDraft` (`R2-07`).
 */
export function createCapturingBaselineForge(baseForge: SaForgeLike): {
  readonly baselineForge: SaForgeLike
  getCaptured(): {
    readonly rawPolicyYaml?: string
    readonly ownersFilesContent?: Readonly<Record<string, string>>
  }
} {
  let rawPolicyYaml: string | undefined
  const ownersFiles: Record<string, string> = {}

  const baselineForge: SaForgeLike = Object.create(baseForge)
  baselineForge.readFile = async (filePath: string, ref?: string) => {
    const content = await baseForge.readFile(filePath, ref)
    if (typeof content === 'string') {
      const normalized = filePath.trim().replace(/^\/+/, '')
      if (normalized === '.community-workflow/policy.yaml') {
        rawPolicyYaml = content
      } else if (/(?:^|\/)(?:OWNERS|MAINTAINERS)$/.test(normalized)) {
        ownersFiles[normalized] = content
      }
    }
    return content
  }

  return {
    baselineForge,
    getCaptured: () => ({
      ...(rawPolicyYaml !== undefined ? { rawPolicyYaml } : {}),
      ...(Object.keys(ownersFiles).length > 0 ? { ownersFilesContent: { ...ownersFiles } } : {}),
    }),
  }
}

export function coerceForgeCorpusItem(raw: any): IndexedCommunityItem | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const num = typeof raw.number === 'number' ? raw.number : Number(raw.iid ?? raw.id)
  if (!Number.isInteger(num) || num <= 0) return undefined
  const isPull = Boolean(raw.pull ?? raw.pullRequest ?? raw.isPull ?? (raw.kind === 'pr' || Boolean(raw.head)))
  const author = typeof raw.author === 'string'
    ? raw.author
    : (typeof raw.user?.login === 'string' ? raw.user.login : '')
  if (!author) return undefined
  const labels = Array.isArray(raw.labels)
    ? raw.labels.map((l: any) => (typeof l === 'string' ? l : String(l?.name ?? ''))).filter(Boolean)
    : []
  const assignees = Array.isArray(raw.assignees)
    ? raw.assignees.map((a: any) => (typeof a === 'string' ? a : String(a?.login ?? ''))).filter(Boolean)
    : []
  const changedPaths = Array.isArray(raw.changedPaths) ? raw.changedPaths.map(String) : []
  const state = raw.state === 'closed' || raw.state === 'merged' ? raw.state : 'open'
  return {
    kind: isPull ? 'pr' : 'issue',
    number: num,
    title: typeof raw.title === 'string' ? raw.title : `#${num}`,
    body: typeof raw.body === 'string' ? raw.body : '',
    state,
    author,
    labels,
    assignees,
    changedPaths,
    stage: normalizeWorkflowStage(raw.stage, isPull ? 'P0' : 'I0'),
    ...(typeof raw.goalTicketId === 'string' ? { goalTicketId: raw.goalTicketId } : {}),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  }
}

/**
 * Wraps a live `superagent` `Runtime` + `SaRuntimePolicyBridge` into an `McpGatewayHost`.
 */
export function createSaMcpGatewayHost(options: CreateSaMcpGatewayHostOptions): McpGatewayHost {
  const platform = options.platform ?? 'atomgit'
  const targetBranch = options.targetBranch ?? 'master'
  const decisions: ConfirmedDecisionRecord[] = []
  const receipts: OutboundGovernanceReceipt[] = []
  const cardStates = new Map<string, 'Confirmed_Decision' | 'Taken_Over_By_Human'>()
  let cachedRecentItems: { readonly expiresAt: number; readonly items: readonly IndexedCommunityItem[] } | undefined

  const resolveBridge = (): SaRuntimePolicyBridge => options.getPolicyBridge?.() ?? options.policyBridge

  const resolveActiveForge = (): PolicyGatedForge => {
    const live = options.getGatedForge?.() ?? options.gatedForge
    if (!live) {
      throw new Error('PolicyGatedForge is not initialized on SaMcpGatewayHost')
    }
    return live
  }

  const loadCorpusItemsAsync = async (): Promise<readonly IndexedCommunityItem[]> => {
    const explicit = options.listCorpusItems?.()
    if (explicit && explicit.length > 0) return explicit
    const forge = options.getGatedForge?.() ?? options.gatedForge
    if (!forge?.listRecent) return explicit ?? []
    const now = Date.now()
    if (cachedRecentItems && cachedRecentItems.expiresAt > now) {
      return cachedRecentItems.items
    }
    const rawList = await forge.listRecent(50).catch(() => undefined)
    if (rawList === undefined) {
      return cachedRecentItems?.items ?? []
    }
    const normalized = rawList
      .map(item => coerceForgeCorpusItem(item))
      .filter((item): item is IndexedCommunityItem => item !== undefined)
    cachedRecentItems = { expiresAt: now + 15_000, items: normalized }
    return normalized
  }

  const listOpenGoalTickets = (): readonly OpenGoalTicketSummary[] => {
    const tickets = (options.runtime?.store.tickets.open() ?? []).filter(t => !t.ended)
    return tickets.map(t => {
      const extracted = extractSaTicketThreadTargets(t)
      const isPull = extracted.kind === 'pr'
      const stage = resolveWorkflowStage({
        kind: isPull ? 'pr' : 'issue',
        rawStage: t.stage,
        ticketDelivery: Boolean(t.delivery),
        ticketActive: Boolean(t.attention || (Array.isArray(t.assignments) && t.assignments.length > 0)),
      })
      const firstIssue = extracted.allBindings.find(b => b.kind === 'issue')
      return {
        ticketId: t.id,
        title: t.title,
        stage,
        ...(t.stage ? { rawStage: t.stage } : {}),
        ...(firstIssue !== undefined ? { primaryIssueNumber: firstIssue.number } : {}),
        ...(extracted.kind ? { targetKind: extracted.kind } : {}),
        ...(extracted.numbers.length > 0 ? { targetNumbers: extracted.numbers } : {}),
        ...(extracted.allBindings.length > 0 ? { boundTargets: extracted.allBindings } : {}),
        requiredDeliverables: ['代码修复 PR', '回归测试通过回执'],
        neededContribution: '补充回归单测或复核模块边界条件',
      }
    })
  }

  return {
    platform,
    get repository(): string {
      return options.getRepository?.() || options.repository
    },
    targetBranch,
    get hub(): PolicyGovernanceHub {
      return resolveBridge().hub
    },
    get gatedForge(): PolicyGatedForge {
      return resolveActiveForge()
    },
    getRawPolicyYaml: () => options.getRawPolicyYaml?.() ?? '',
    getPolicyCompileContext: () => {
      const ctx = options.getPolicyCompileContext?.()
      if (!ctx) return {}
      const rootContent = ctx.ownersFilesContent?.OWNERS ?? ctx.ownersFilesContent?.MAINTAINERS
      const explicitLocalRootOwners = ctx.explicitLocalRootOwners
        ?? (rootContent ? parseOwnersContent(rootContent) : undefined)
      return {
        ...ctx,
        ...(explicitLocalRootOwners ? { explicitLocalRootOwners } : {}),
      }
    },
    async resolveTargetChangedPaths(number: number, isPull: boolean): Promise<readonly string[]> {
      const all = await loadCorpusItemsAsync()
      const found = all.find(item => item.number === number && (item.kind === 'pr') === isPull)
      if (found && found.changedPaths.length > 0) {
        return found.changedPaths
      }
      if (!isPull) return []
      const forge = options.getGatedForge?.() ?? options.gatedForge
      return forge ? forge.changedPaths(number).catch(() => []) : []
    },
    listIndexedItems: () => options.listCorpusItems?.() ?? cachedRecentItems?.items ?? [],
    listConfirmedDecisions: () => decisions,
    listOpenGoalTickets,
    async getContributorStatuses(login: string): Promise<readonly ContributorWorkItemStatus[]> {
      const forge = resolveActiveForge()
      const allItems = await loadCorpusItemsAsync()
      const items = allItems.filter(
        item => item.author.toLowerCase() === login.toLowerCase(),
      )
      const results: ContributorWorkItemStatus[] = []
      for (const item of items) {
        const isQuarantined = item.labels.includes('needs-human-review')
        const checkFailed = item.labels.includes('issue-check-failed') || item.labels.includes('pr-check-failed')
        const checkStatus = item.kind === 'pr' && forge.checkStatus
          ? await forge.checkStatus(item.number).catch(() => undefined)
          : undefined
        const failedLog = item.kind === 'pr' && checkStatus?.state === 'failure' && forge.failedCheckLogs
          ? await forge.failedCheckLogs(item.number).catch(() => undefined)
          : undefined
        const redactedLogSummary = failedLog ? redactDiagnosticText(failedLog.detail, 280) : undefined

        results.push({
          number: item.number,
          kind: item.kind,
          title: item.title,
          author: item.author,
          stage: item.stage,
          statusSummary: isQuarantined
            ? '等待人工安全复核'
            : checkFailed
              ? '前置规范检查待补充'
              : item.state === 'open'
                ? (item.kind === 'pr' ? 'PR 已提交' : 'Issue 已提交')
                : item.state,
          waitingReason: isQuarantined
            ? '触发自动准入保护阈值，已转交模块维护者人工核验（无需重复发帖催办）'
            : checkFailed
              ? '缺少必填环境/复现信息或关联说明，按模板编辑原帖正文后系统将自动复检'
              : checkStatus?.state === 'pending'
                ? '平台 CI 门禁检查仍在进行中，等待最新回执返回。'
                : openItemWaitingReason(item.assignees, item.kind, item.labels),
          pendingApproverRoles: item.assignees.length > 0
            ? [`模块责任人 (@${item.assignees.join(', @')})`]
            : ['SIG 模块 Committer / Maintainer'],
          missingVerificationReceipts: item.kind === 'pr' && checkStatus?.state !== 'success'
            ? ['目标分支最新 SHA 门禁回执']
            : [],
          nextContributorAction: checkFailed
            ? '请在原帖补充缺失模板字段或修复门禁提示项'
            : redactedLogSummary
              ? '可拉取下方脱敏 CI 诊断至本地 Coding Agent 修复后重推分支'
              : '当前无需额外操作，进展变更将自动同步',
          appealEntry: {
            available: isQuarantined || item.labels.includes('duplicate'),
            instruction: '若确认属于误拦或存在独立根因反例，可通过 MCP 提交结构化复议依据，请求维护者添加 guard-override / dedup-override 标签放行。',
          },
          ...(item.goalTicketId ? { linkedGoalTicketId: item.goalTicketId } : {}),
          ...(redactedLogSummary ? {
            ciDiagnosis: {
              category: 'code_failure',
              gateRuleId: 'SA-CI-DOCTOR',
              jobName: failedLog?.jobName ?? 'ci-gate',
              summary: redactedLogSummary,
              affectedFiles: item.changedPaths.slice(0, 5),
              suggestedFix: '结合门禁报错定位改动文件，在本地跑通单测后推送更新。',
              localCodingAgentCommand: `@community-collab 请拉取 PR #${item.number} 的门禁诊断与仓规契约并在本地修复`,
            },
          } : {}),
        })
      }
      return results
    },
    async getStaticMaintainerCards(): Promise<readonly MaintainerInboxCard[]> {
      if (options.listMaintainerCards) {
        const custom = await options.listMaintainerCards()
        return custom.map(card => ({
          ...card,
          authorityStatus: (card.goalTicketId && resolveBridge().hub.writeLeases.isTicketFrozen(card.goalTicketId))
            ? 'Taken_Over_By_Human'
            : (cardStates.get(card.cardId) ?? card.authorityStatus),
        }))
      }

      const openTickets = (options.runtime?.store.tickets.open() ?? []).filter(t => !t.ended)
      const compiled = resolveBridge().hub.currentPolicy()
      const defaultMaintainers = compiled.admission.ownersMap.get('') ?? []
      return openTickets.map(t => {
        const cardId = `CARD-TICKET-${t.id}`
        const extracted = extractSaTicketThreadTargets(t)
        const hasBoundTarget = Boolean(extracted.kind && extracted.numbers.length > 0)
        const isPull = extracted.kind === 'pr'
        const frozen = resolveBridge().hub.writeLeases.isTicketFrozen(t.id)
        const stage = resolveWorkflowStage({
          kind: isPull ? 'pr' : 'issue',
          rawStage: t.stage,
          ticketDelivery: Boolean(t.delivery),
          ticketActive: Boolean(t.attention || (Array.isArray(t.assignments) && t.assignments.length > 0)),
        })
        return {
          cardId,
          category: isPull ? 'competing_pr_selection' : 'root_cause_dedup',
          priority: 'P1',
          stage,
          title: `在途工单待决：${t.title} (${t.id})`,
          rawEventsCondensed: 1,
          savedDownstreamRuns: 1,
          savedNpuJobs: 0,
          summary: hasBoundTarget
            ? `来自 SA 运行时活跃工单 ${t.id}（绑定 ${isPull ? 'PR' : 'Issue'} #${extracted.numbers.join(', #')}，阶段 ${t.stage ?? stage}）。`
            : `来自 SA 运行时活跃工单 ${t.id}（当前无明确平台 Issue / PR 绑定，仅提供只读状态检视）。`,
          targetNumbers: hasBoundTarget ? extracted.numbers : [],
          goalTicketId: t.id,
          routedMaintainers: t.assignees && t.assignees.length > 0 ? t.assignees : defaultMaintainers.slice(0, 2),
          pairedCoReviewers: [],
          authorityStatus: frozen
            ? 'Taken_Over_By_Human'
            : (cardStates.get(cardId) ?? 'Hypothesis_Pending_Human_Decision'),
          availableActions: frozen || !hasBoundTarget
            ? []
            : isPull
              ? ['confirm_pr_selection', 'preempt_takeover']
              : ['confirm_dedup_decision', 'close_current_duplicate_decision', 'keep_independent_decision', 'preempt_takeover'],
        }
      })
    },
    markCardResolved(cardId, resolution) {
      if (!cardStates.has(cardId) && cardStates.size >= 1_000) {
        const oldestCardKey = cardStates.keys().next().value
        if (oldestCardKey !== undefined) cardStates.delete(oldestCardKey)
      }
      cardStates.set(cardId, resolution.status)
      if (resolution.decision) {
        decisions.unshift(resolution.decision)
        if (decisions.length > 500) decisions.length = 500
      }
    },
    getDraftResolution(actionId) {
      const receipt = receipts.find(r => r.actionId === actionId)
      if (!receipt) return undefined
      const target = /(?:PR|Issue)#(\d+)/i.exec(receipt.targetRef)
      return { status: receipt.action === 'discard_draft' ? 'discarded' : 'approved',
        operatorLogin: receipt.operatorLogin, resolvedAt: receipt.timestamp,
        ...(target ? { targetNumber: Number(target[1]), isPull: /PR#/i.test(receipt.targetRef) } : {}),
      }
    },
    recordAuditReceipt(receipt) {
      receipts.unshift(receipt)
      if (receipts.length > 500) receipts.length = 500
    },
    listAuditReceipts: () => receipts,
    async listPlatformThreadComments(number, isPull) {
      const forge = scopedThreadForge(resolveActiveForge(), this.repository, this.platform)
      return forge.comments(number, isPull)
    },
    async getPlatformThreadDetail(number, isPull) {
      return loadThreadDetail(scopedThreadForge(resolveActiveForge(), this.repository, this.platform), number, isPull)
    },
  }
}

/** Helper used by pre-submit collision search across indexed items and confirmed decisions. */
export function detectSubmissionCollisions(params: {
  readonly repository?: string
  readonly kind: 'issue' | 'pr'
  readonly title: string
  readonly body: string
  readonly changedPaths: readonly string[]
  readonly items: readonly IndexedCommunityItem[]
  readonly decisions: readonly ConfirmedDecisionRecord[]
  readonly openTickets: readonly OpenGoalTicketSummary[]
}): readonly CollisionCandidate[] {
  const out: CollisionCandidate[] = []
  const queryText = `${params.title} ${params.body}`.toLowerCase()
  const stopwords = new Set('and the for with from that this run check com https http gitcode github blob main master issue issues pull pulls documentation document mandatory section link fixes closes resolves fix close resolve 文档反馈 必填 文档链接 问题文档片段 修改建议 问题描述 重现步骤 复现步骤 预期结果 环境信息 运行环境 关联 修复'.split(' '))
  for (const token of 'docs doc markdown readme git related summary version update add file section prerequisites prototype'.split(' ')) stopwords.add(token)
  for (const token of (params.repository ?? '').toLowerCase().split(/[^a-z0-9]+/)) stopwords.add(token)
  for (const name of (params.repository ?? '').toLowerCase().split('/')) stopwords.add(name)
  // Match form answers independently of labels, category selections and URL scaffolding.
  const contentOf = (title: string, body = '') => {
    const subject = title.trim().replace(/^[\[【](?:[^\]】\n|｜]*[|｜][^\]】\n]*|(?:experience|feature)[ -]*request|体验需求|需求申请|bug report)[\]】]\s*[:：]?\s*/i, '')
    let categorical = false
    const answers = `${subject}\n${body}`.replace(/<!--[\s\S]*?-->/g, ' ').split(/\r?\n/).filter(line => {
      if (!line.trim()) return false
      if (/^\s*#{1,6}\s/.test(line)) {
        categorical = /(?:阶段|触点|\b(?:stage|phase|touchpoint))\s*(?:[（(].*[)）])?\s*[:：]?\s*$/i.test(line)
        return false
      }
      if (categorical || /[（(]\s*(?:必填|选填|required|optional)\s*[)）]\s*[:：]?\s*$/i.test(line)) return false
      return !/^\s*(?:_no response_|n\/a)\s*$/i.test(line)
    }).join('\n')
    const files = new Set<string>()
    const text = answers
      .replace(/https?:\/\/[^\s<>\])，。；）]+/gi, url => {
        const file = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/(?:blob|raw)\/[^/]+\/([^?#]+)/i.exec(url)
        return file && (!params.repository || file[1]!.toLowerCase() === params.repository.toLowerCase()) ? ` ${file[2]} ` : ' '
      })
      .replace(/(?<![\w./-])(?:\.\/)?((?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,12})(?![\w./-])/gi, (_, path: string, offset: number, source: string) => {
        // Guidance cited as background is often shared by otherwise unrelated reports.
        const reference = /(?:对照|参照|参考|参见|依据|see also)\s*$/i.test(source.slice(Math.max(0, offset - 20), offset))
        if (!reference) files.add(path)
        return ' '
      })
    return { subject, text, files }
  }
  const words = (text: string) => new Set((text.toLowerCase().match(/[a-z0-9_]{3,}|[\u4e00-\u9fa5]{2,}/g) ?? [])
    .filter(t => !stopwords.has(t)))
  const query = contentOf(params.title, params.body)
  const tokens = [...words(query.text)]
  const titleTokens = words(query.subject)
  const distinctive = [...new Set([
    ...(query.text.match(/\b[A-Z][a-z]+(?:[A-Z][a-z0-9]+)+\b/g) ?? []),
    ...(query.subject.match(/\b[A-Za-z]\w*-[\w-]{3,}\b/g) ?? []),
  ].map(t => t.toLowerCase()).filter(t => !stopwords.has(t)))]
  const exactChineseTitle = /^[\u4e00-\u9fa5]{3,}$/.test(query.subject) && !stopwords.has(query.subject)
  const subjectFiles = [...query.files]
  const compare = (title: string, body = '', paths: readonly string[] = []) => {
    const candidate = contentOf(title, body)
    const lower = candidate.text.toLowerCase()
    const candidateWords = words(lower)
    const matched = tokens.filter(t => candidateWords.has(t) || (/^[\u4e00-\u9fa5]/.test(t) && lower.includes(t)))
    const overlapRatio = matched.length / Math.min(tokens.length || 1, 8)
    const identifier = distinctive.find(t => lower.includes(t))
    const sameFile = subjectFiles.find(path => paths.includes(path) || candidate.files.has(path))
    const sameSubject = (exactChineseTitle && candidate.subject === query.subject)
      || (titleTokens.size >= 2 && matched.filter(t => titleTokens.has(t)).length >= Math.max(2, titleTokens.size * 0.5))
    const features = [...new Set([...(sameFile ? [sameFile] : []), ...(identifier ? [identifier] : []), ...matched])]
    return { strong: Boolean(sameFile || identifier || sameSubject), matches: matched.length, overlapRatio, features }
  }

  const changedSet = new Set(params.changedPaths.map(p => p.trim()).filter(Boolean))
  // Remove qualified references first, including repos named "fix" or "resolve".
  const localRefText = queryText.replace(/[\w.-]+\/[\w.-]+#\d+/g, '')
  const linkedIssues = new Set(params.kind === 'pr'
    ? [...localRefText.matchAll(/(?:fixes|closes|resolves|fix|close|resolve|修复|关联)\s*(?:issue\s*)?#(\d+)/gi)].map(m => Number(m[1]))
    : [])

  const indexed = new Map(params.items.map(item => [formatCommunityTargetRef(item.kind, item.number), item]))
  const isActive = (item: IndexedCommunityItem) => item.state === 'open' && !item.labels.includes('needs-human-review')
  for (const dec of params.decisions) {
    const evidence = compare(dec.summary)
    if (evidence.strong || evidence.matches >= 2) {
      // Confirmed decisions outlive their targets. A known terminal state overrides even a stale open ticket.
      const primaryTargets = dec.targets?.filter(t => t.number === dec.primaryNumber)
      if (!dec.targetKind && primaryTargets?.some(t => t.kind !== primaryTargets[0]?.kind)) continue
      const kind = dec.targetKind ?? primaryTargets?.[0]?.kind
        ?? (dec.kind === 'competing_pr_selection' ? 'pr' : 'issue')
      const ref = formatCommunityTargetRef(kind, dec.primaryNumber)
      const primary = indexed.get(ref)
      if ((primary && !isActive(primary)) || (kind === 'issue' && linkedIssues.has(dec.primaryNumber))) continue
      const ticket = params.openTickets.find(t => {
        const target = parseCommunityTargetRef(t.ticketId)
        if (target) return target.canonicalId === ref
        if (t.ticketId !== dec.goalTicketId) return false
        if (t.boundTargets?.length) return t.boundTargets.some(b => b.kind === kind && b.number === dec.primaryNumber)
        if (kind === 'issue' && t.primaryIssueNumber !== undefined && !t.targetNumbers?.length) return t.primaryIssueNumber === dec.primaryNumber
        return (!t.targetKind || t.targetKind === kind) && (!t.targetNumbers?.length || t.targetNumbers.includes(dec.primaryNumber))
      })
      const active = ticket ?? primary
      if (!active) continue
      out.push({
        kind: 'decision',
        id: `${dec.decisionId}@v${dec.revision}`,
        number: dec.primaryNumber,
        title: `已确认工程决定 (${dec.decisionId})`,
        state: 'active_decision',
        relation: 'confirmed_decision',
        summary: dec.summary,
        redirectGoalTicket: {
          ticketId: ticket?.ticketId ?? ref,
          title: active.title,
          neededContribution: ticket?.neededContribution ?? '参考已确认工程决定协同推进，避免重复工作',
        },
      })
    }
  }

  for (const item of params.items) {
    if (!isActive(item) || (item.kind === 'issue' && linkedIssues.has(item.number))) continue
    const overlappingFiles = item.kind === 'pr' && changedSet.size > 0
      ? item.changedPaths.filter(p => changedSet.has(p))
      : []

    if (overlappingFiles.length > 0) {
      const ticket = params.openTickets.find(t => t.ticketId === item.goalTicketId) ?? {
        ticketId: `${item.kind}#${item.number}`, title: item.title,
        neededContribution: item.kind === 'pr' ? '协助评审改动边界或补充回归用例' : '补充最小复现或提交关联修复 PR',
      }
      out.push({
        kind: 'pr',
        id: `PR#${item.number}`,
        number: item.number,
        title: item.title,
        state: item.state,
        relation: 'overlapping_files',
        summary: `与在途 PR #${item.number} (@${item.author}) 修改了相同文件：${overlappingFiles.join(', ')}`,
        ...(ticket ? {
          redirectGoalTicket: {
            ticketId: ticket.ticketId,
            title: ticket.title,
            neededContribution: ticket.neededContribution,
          },
        } : {}),
      })
      continue
    }

    const { strong, matches, overlapRatio, features } = compare(item.title, item.body, item.changedPaths)
    if (strong || (matches >= 2 && overlapRatio >= 0.35)) {
      const ticket = params.openTickets.find(t => t.ticketId === item.goalTicketId) ?? {
        ticketId: `${item.kind}#${item.number}`, title: item.title,
        neededContribution: item.kind === 'pr' ? '协助评审改动边界或补充回归用例' : '补充最小复现或提交关联修复 PR',
      }
      out.push({
        kind: item.kind,
        id: `${item.kind === 'pr' ? 'PR' : 'Issue'}#${item.number}`,
        number: item.number,
        title: item.title,
        state: item.state,
        relation: overlapRatio >= 0.65 ? 'exact_duplicate_risk' : 'same_root_cause_active',
        summary: `命中高相关在途${item.kind === 'pr' ? '补丁' : '报告'} #${item.number}（阶段 ${item.stage}，匹配特征：${redactDiagnosticText(features.slice(0, 4).join(', '), 160)}）`,
        ...(ticket ? {
          redirectGoalTicket: {
            ticketId: ticket.ticketId,
            title: ticket.title,
            neededContribution: ticket.neededContribution,
          },
        } : {}),
      })
    }
  }

  return out.slice(0, 5)
}
