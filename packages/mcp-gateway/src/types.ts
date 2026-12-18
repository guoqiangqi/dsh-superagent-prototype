/**
 * Core contracts for `@community-workflows/mcp-gateway` (L2 User MCP Collaboration Gateway).
 *
 * Enforces `architecture.md` §1.2 & §3.1 (L2) invariants:
 * - Strict physical permission isolation from the Administrator Operations Console (`Admin Panel`);
 * - Only exposes Contributor and Maintainer (plus observation-period Candidate Committer) capabilities;
 * - Zero leakage of internal reputation scores / trust tiers to public comments or contributor endpoints;
 * - Zero automated modification or push of `.community-workflow/policy.yaml` (`SA-COMP-06`).
 */
import type {
  CandidateCommitterRecord,
  CompiledPolicy,
  EgressMode,
  PolicyFieldComparison,
  PolicyScopeDiff,
  PolicySnapshot,
  PolicyTraceMeta,
  ScenarioId,
  TakeoverSession,
  WorkflowPluginSlotId,
  WorkflowStage,
} from '../../policy-engine/src/index.ts'

/** Single canonical package version shared by MCP `initialize`, `GET /mcp`, and `/gateway/api/health` (`R3-07`). */
export const MCP_GATEWAY_VERSION = '0.2.4'

/** Canonical user-plane roles resolved from GitCode PAT + `cann/community` SIG roster / repository OWNERS (`Admin` control plane is physically isolated on 3082). */
export type CommunityUserRole =
  | 'contributor'
  | 'committer'
  | 'maintainer'

export interface ResolvedCommunityIdentity {
  readonly login: string
  readonly displayName: string
  readonly platform: CommunityRepoPlatform
  readonly repository: string
  readonly role: CommunityUserRole
  /** True when matched in PolicyV2 `service.rbac.admins` (read-only indicator; Admin Panel remains physically isolated). */
  readonly isAdmin?: boolean
  /** Distinguishes whole-repository CANN Committers (`repositories[repo].committers`) from path-scoped Committers (`entry_configs(path)`). */
  readonly committerScope?: 'repo_wide' | 'path_scoped'
  readonly authMode: 'gitcode_pat_verified' | 'demo_persona'
  /** Optional mentoring observation trait on `contributor` when listed in active `candidate_committers`. */
  readonly candidateObservation?: CandidateCommitterRecord
  readonly capabilities: {
    readonly canPrecheckContract: boolean
    readonly canQueryOwnProgress: boolean
    readonly canViewMaintainerInbox: boolean
    readonly canViewCandidateCoReview: boolean
    readonly canApproveDraftAndDecision: boolean
    readonly canInitiatePreemptTakeover: boolean
    readonly canValidateRepoPolicyDraft: boolean
    /** Always `false` on user MCP gateway — Admin Panel is physically isolated (`architecture.md` §3.1). */
    readonly canAccessAdminConsole: false
  }
}

export interface RepoIssueTemplateSummary {
  readonly fileName: string
  readonly name: string
  readonly titlePrefix?: string
  readonly requiredFields: readonly string[]
  readonly dropdowns?: readonly {
    readonly label: string
    readonly options: readonly string[]
    readonly multiple: boolean
  }[]
}

export interface PublicRepoPrecheckContract {
  readonly repository: string
  readonly targetBranch: string
  readonly snapshot: PolicySnapshot
  readonly issueRequiredSections: readonly string[]
  /** Live repository Issue templates parsed from `.gitcode/ISSUE_TEMPLATE` / `.github/ISSUE_TEMPLATE` when available. */
  readonly issueTemplates?: readonly RepoIssueTemplateSummary[]
  readonly prRequirements: {
    readonly requireLinkedIssue: boolean
    readonly minDescriptionChars: number
    readonly blockSecretsAndSensitiveFiles: boolean
    readonly conflictWarningEnabled: boolean
    readonly requireDco?: boolean
    readonly maxChangedFiles?: number
  }
  /** Live alignment snapshot showing exact remote SA check/verify plugin settings enforced on this repository. */
  readonly remotePluginAlignment?: {
    readonly source: 'sa_live_plugins' | 'compiled_policy_fallback'
    readonly issueCheckEnabled: boolean
    readonly issueCheckBlockAccept: boolean
    readonly prCheckEnabled: boolean
    readonly prCheckBlockReviewOnFail: boolean
    readonly issueVerifyEnabled: boolean
    readonly sourceAttributionEnabled: boolean
    readonly sandboxVerifyEnabled: boolean
  }
  readonly mountedSkillsAndSpecs: CompiledPolicy['orchestration']['skillsAndSpecs']
  readonly verificationRules: CompiledPolicy['verification']['rules']
  readonly docOnlyExemptGlobs: readonly string[]
}

export interface PrecheckFinding {
  readonly missingFields?: readonly string[]
  readonly severity: 'blocking' | 'warning' | 'info'
  readonly code: string
  readonly message: string
  readonly remediation: string
}

export interface CollisionCandidate {
  readonly kind: 'issue' | 'pr' | 'decision'
  readonly id: string
  readonly number?: number
  readonly title: string
  readonly state: string
  readonly relation: 'exact_duplicate_risk' | 'same_root_cause_active' | 'overlapping_files' | 'confirmed_decision'
  readonly summary: string
  readonly redirectGoalTicket?: {
    readonly ticketId: string
    readonly title: string
    readonly neededContribution: string
  }
}

export interface PrecheckSubmissionInput {
  readonly kind: 'issue' | 'pr'
  readonly title: string
  readonly body: string
  readonly targetBranch?: string
  readonly changedPaths?: readonly string[]
  /** Optional added lines (`+`) from local git diff for client-side secret pre-screening (never echoed back raw). */
  readonly addedDiffPreview?: string
}

export interface PrecheckSubmissionResult {
  readonly repository: string
  readonly snapshotId: string
  readonly readyToSubmit: boolean
  readonly findings: readonly PrecheckFinding[]
  readonly matchedVerification: {
    readonly isDocOnlyExempt: boolean
    readonly requiredCiJobs: readonly string[]
    readonly requiredHardwareLabels: readonly string[]
    readonly mountedSpecs: readonly { readonly id: string; readonly path: string; readonly enforcement: 'advisory' | 'enforced'; readonly lockedByProjectFloor?: boolean }[]
  }
  readonly collisions: readonly CollisionCandidate[]
  readonly codingAgentPromptHint: string
}

export type CommunityRepoPlatform = 'gitcode' | 'github' | 'atomgit'

export interface IssueRemediationAction {
  readonly action: 'fix_issue_template'
  readonly platform: 'gitcode'
  readonly repository: string
  readonly kind: 'issue'
  readonly number: number
}

export type IssueCheckResult =
  | { readonly status: 'pending' | 'passed' }
  | { readonly status: 'failed'; readonly action: IssueRemediationAction }

export interface ContributorWorkItemStatus {
  readonly remediationAction?: IssueRemediationAction
  readonly updatedAt?: string
  readonly number: number
  readonly kind: 'issue' | 'pr'
  readonly platform?: CommunityRepoPlatform
  readonly state?: 'open' | 'closed' | 'merged'
  readonly title: string
  readonly author: string
  readonly stage: WorkflowStage
  readonly statusSummary: string
  /** Transparent non-spam waiting reason (`architecture.md` §4.1). */
  readonly waitingReason: string
  readonly pendingApproverRoles: readonly string[]
  readonly missingVerificationReceipts: readonly string[]
  readonly nextContributorAction: string
  readonly appealEntry: {
    readonly available: boolean
    readonly instruction: string
  }
  readonly linkedGoalTicketId?: string
  readonly adjacentOpenGoalTickets?: readonly {
    readonly ticketId: string
    readonly title: string
    readonly neededContribution: string
  }[]
  readonly ciDiagnosis?: {
    readonly category: 'flaky_infra' | 'code_failure' | 'eng_infra_fault'
    readonly gateRuleId: string
    readonly jobName: string
    readonly summary: string
    readonly affectedFiles: readonly string[]
    readonly suggestedFix: string
    readonly localCodingAgentCommand: string
  }
  /** Published PR code review conclusion & actionable findings routed to the PR author in their sidebar inbox. */
  readonly prReviewFeedback?: {
    readonly revisionFingerprint?: string
    /** Published, formal review with a platform or marker commit matching the live PR head. */
    readonly currentHeadReviewed?: boolean
    readonly verdict: 'changes_requested' | 'commented' | 'approved'
    readonly verdictLabel: string
    readonly reviewers: readonly string[]
    readonly findingCount: number
    readonly summary: string
    readonly findings: readonly {
      readonly reviewer: string
      readonly category?: string
      readonly path?: string
      readonly line?: number
      readonly excerpt: string
      readonly updatedAt?: string
    }[]
    readonly localCodingAgentCommand: string
  }
  /** Optional SA `issue-verify` outcome (e.g. `out_of_scope`, `invalid`, `needs_info`, `valid`). */
  readonly issueVerification?: {
    readonly verdict: string
    readonly summary?: string
  }
  /** True when live PR metadata or labels indicate merge conflicts against the target branch. */
  readonly mergeConflict?: boolean
  /** Local repair handoff for an open conflicted PR, independent of review or CI findings. */
  readonly mergeConflictAction?: {
    readonly targetBranch: string
    readonly localCodingAgentCommand: string
  }
}

export interface AuthorProfileSummary {
  readonly login: string
  readonly trustTier: 'maintainer' | 'trusted' | 'regular' | 'newcomer' | 'restricted'
  readonly prsMerged: number
  readonly prsOpened: number
  readonly issuesOpened: number
  readonly recentRiskHits: {
    readonly duplicates: number
    readonly checkFailures: number
    readonly guardHits: number
  }
  readonly guidanceBadge: 'cold_start_newcomer' | 'trusted_contributor' | 'needs_extra_care' | 'standard'
  readonly guidanceText: string
  readonly source: 'sa_live_corpus' | 'sa_corpus_plus_cann_l2'
}

export interface CannTrustAdvisorySummary {
  readonly pluginId: 'dsh-community-contributor-trust-gate'
  readonly pluginVersion: string
  readonly authority: 'Hypothesis'
  readonly egressMode: 'shadow'
  readonly verdict: 'intercept' | 'defer' | 'admit'
  readonly queuePriority: string
  readonly compileGateRecommendation: string
  readonly contributorArchetype: string
  readonly redlineTriggered?: boolean
  readonly advisoryScore?: number | null
  readonly preferredBonus?: number
  readonly reviewDepthPolicy?: string
  readonly talentCultivation?: {
    readonly eligibleForCandidateCommitter: boolean
    readonly reason: string
  }
  readonly trustScore?: number | null
  readonly radarDimensions?: readonly RadarDimensionItem[]
  readonly dimensionHighlights?: readonly string[]
  readonly triggeredSignals: readonly { readonly code: string; readonly severity: string; readonly evidence: string }[]
  readonly coldStartProtected: boolean
}

export interface CannTriageAdvisorySummary {
  readonly pluginId: 'dsh-community-maintainer-triage'
  readonly pluginVersion: string
  readonly authority: 'Hypothesis'
  readonly egressMode: 'shadow'
  readonly rosterCommitSha?: string | null
  readonly recommendedPrimary: readonly {
    readonly handle: string
    readonly tier: string
    readonly role: string
    readonly totalScore?: number | null
    readonly burnoutRisk?: string
    readonly capacityVerified?: boolean
    readonly scoreBreakdown?: { readonly moduleFit: number; readonly loadHeadroom: number; readonly roleFit: number; readonly dutyBalance: number }
    readonly workloadSnapshot?: { readonly openIssuesAssigned: number | null; readonly openPrsReviewing: number | null; readonly openPrsEngaged?: number | null; readonly activeWipWeighted: number | null; readonly maxActiveWip?: number | null; readonly recent2dHandled: number | null; readonly recent7dHandled: number | null; readonly recent30dHandled?: number | null; readonly medianResponseHours?: number | null; readonly availability?: string | null; readonly loadPressureRatio?: number | null }
    readonly matchedModules?: readonly string[]
    readonly matchedPaths?: readonly string[]
    readonly mentorPaired: boolean
    readonly rationale: string
  }[]
  readonly coReviewers: readonly {
    readonly handle: string
    readonly mentor: string
    readonly nonBinding: true
    readonly expiresAt: string
  }[]
  readonly avoidedOverloaded: readonly string[]
  readonly executiveSummary: string
}

export interface DraftDecisionOverrideInput {
  readonly finalOutcome?: string
  readonly addLabels?: string
  readonly removeLabels?: string
  readonly assigneeLogin?: string
  readonly reviewEvent?: string
  readonly verdictResult?: string
  readonly conclusionReason?: string
  readonly nextStep?: string
  readonly note?: string
  readonly skipPublicWrite?: boolean
}

export interface StructuredDraftReview {
  /** 1. 决策对象 */
  readonly target: {
    readonly repository: string
    readonly source: 'gitcode' | 'github'
    readonly kind: 'issue' | 'pr'
    readonly number?: number
    readonly title?: string
    readonly author?: string
    readonly labels?: readonly string[]
    readonly stage: WorkflowStage
  }
  /** 2. 决策内容（程序分析结果与拟执行动作） */
  readonly analysis: {
    readonly stepId: string
    readonly stepLabel: string
    readonly scenarioId?: ScenarioId
    readonly egressMode: string
    readonly programVerdictLabel: string
    readonly actionSummary: string
    readonly siblingDraftCount: number
    /** Parsed structured conclusion fields from AI's generated report when available. */
    readonly parsedConclusion?: {
      readonly heading?: string
      readonly checkName?: string
      readonly verdict?: string
      readonly reason?: string
      readonly nextStep?: string
      readonly hasDetailsTemplate?: boolean
    }
    /** Line-level file/line review comments carried inside a `publishReview` draft so maintainers never approve blind. */
    readonly reviewLineComments?: readonly {
      readonly path: string
      readonly line?: number
      readonly body: string
    }[]
  }
  /** 3. 决策项（预填程序分析结论，维护者可直接修改） */
  readonly decisionForm: {
    readonly defaultOutcome: string
    readonly options: readonly {
      readonly value: string
      readonly label: string
      readonly shortLabel?: string
      readonly description: string
      readonly recommendedByAi?: boolean
      readonly unblocksFlow?: boolean
      readonly skipPublicWrite?: boolean
    }[]
    readonly editableFields: readonly {
      readonly key: 'verdictResult' | 'conclusionReason' | 'nextStep' | 'editedBody' | 'addLabels' | 'removeLabels' | 'assigneeLogin' | 'reviewEvent' | 'note'
      readonly label: string
      readonly type: 'textarea' | 'text' | 'select'
      readonly value: string
      readonly placeholder?: string
      readonly group?: 'primary' | 'advanced'
      readonly options?: readonly { readonly value: string; readonly label: string }[]
    }[]
  }
  /** 4. 其他必要信息 */
  readonly metadata: {
    readonly actionId: string
    readonly draftKind: string
    readonly routedMaintainers: readonly string[]
    readonly createdAt: string
  }
}

export interface MaintainerInboxCard {
  readonly cardId: string
  readonly category: 'flood_anomaly_batch' | 'root_cause_dedup' | 'competing_pr_selection' | 'held_draft' | 'ci_infra_escalation'
  readonly priority: 'P0' | 'P1' | 'P2'
  readonly stage: WorkflowStage
  readonly title: string
  readonly rawEventsCondensed: number
  readonly savedDownstreamRuns: number
  readonly savedNpuJobs: number
  readonly summary: string
  readonly targetNumbers: readonly number[]
  /** Exact typed targets, including heterogeneous quarantine batches. */
  readonly targets?: readonly { readonly kind: 'issue' | 'pr'; readonly number: number }[]
  readonly goalTicketId?: string
  readonly routedMaintainers: readonly string[]
  readonly pairedCoReviewers: readonly string[]
  readonly authorityStatus: 'Hypothesis_Pending_Human_Decision' | 'Confirmed_Decision' | 'Taken_Over_By_Human'
  /** Directory-scope write eligibility for the current viewer (`committer` sees out-of-scope cards as read-only). */
  readonly scopeAccess?: 'authorized' | 'out_of_scope_readonly'
  /** Per-viewer attention routing bucket so each maintainer focuses on their own routed/assigned items first. */
  readonly routingBucket?: 'assigned_to_me' | 'repo_pool' | 'out_of_scope'
  readonly counterExampleWarning?: string
  readonly competingPrComparison?: readonly {
    readonly prNumber: number
    readonly author: string
    readonly headSha: string
    readonly behaviorSummary: string
    readonly ciJobsRun: number
    readonly recommendation: 'select_primary' | 'keep_complementary' | 'close_redundant'
  }[]
  readonly heldDraft?: {
    readonly actionId: string
    readonly kind: string
    readonly scenarioId?: ScenarioId
    readonly targetNumber?: number
    readonly isPull?: boolean
    readonly proposedBody: string
    readonly createdAt: string
    readonly structuredReview?: StructuredDraftReview
  }
  readonly authorProfile?: AuthorProfileSummary
  readonly cannTrustAdvisory?: CannTrustAdvisorySummary
  readonly cannTriageAdvisory?: CannTriageAdvisorySummary
  readonly availableActions: readonly ('approve_draft' | 'discard_draft' | 'confirm_dedup_decision' | 'close_current_duplicate_decision' | 'keep_independent_decision' | 'confirm_pr_selection' | 'assign_with_co_reviewer' | 'batch_quarantine_confirm' | 'grant_guard_override' | 'preempt_takeover')[]
}

export type RoleNotificationCategory =
  | 'assigned_to_me'
  | 'co_review_paired'
  | 'contributor_appeal'
  | 'appeal_resolved'
  | 'author_updated_ready_for_rereview'
  | 'pr_review_feedback'
  | 'pr_ready_to_merge'
  | 'pr_merge_conflict'
  | 'direct_mention_reply'
  | 'linked_item_progress'
  | 'check_remediation_required'
  | 'triage_assigned_author'
  | 'submission_received'
  | 'item_activity_digest'
  | 'ci_failure_alert'
  | 'gate_unblocked_progress'
  | 'sla_timeout_escalation'
  | 'quota_overflow_reroute'
  | 'lifecycle_terminal'
  | 'governance_decision_sync'
  | 'ops_health_alert'

export interface ContributorAppealRecord {
  readonly appealId: string
  readonly repository: string
  readonly kind: 'issue' | 'pr'
  readonly number: number
  readonly appealType: 'guard_override' | 'dedup_override' | 'check_recheck'
  readonly authorLogin: string
  readonly reason: string
  readonly counterExample?: string
  readonly status: 'pending' | 'resolved'
  readonly createdAt: string
  readonly resolvedBy?: string
  readonly resolvedAt?: string
  readonly resolutionOutcome?: 'approved' | 'upheld'
  readonly resolutionNote?: string
}

export type RoleNotificationActionIntent = 'fyi' | 'decision' | 'modify'

export interface RoleNotificationItem {
  readonly remediationAction?: IssueRemediationAction
  readonly deliveryLevel: 'urgent_popup' | 'unread_dot' | 'silent'
  /** Explicit action nature: `fyi` (仅知会，无需操作), `decision` (需维护者决策拍板), `modify` (需修改或回复处理). */
  readonly actionIntent?: RoleNotificationActionIntent
  readonly notificationId: string
  readonly category: RoleNotificationCategory
  readonly severity: 'action_needed' | 'info' | 'success'
  readonly audienceReason: string
  readonly targetKind: 'issue' | 'pr' | 'repo'
  readonly targetNumber?: number
  readonly targetTitle?: string
  /** Optional workflow stage aligned to the swimlane definitions (`I0-I3`, `P0-P8`). */
  readonly stage?: WorkflowStage
  readonly title: string
  readonly summary: string
  readonly recommendedAction?: string
  readonly localCodingAgentCommand?: string
  readonly timestamp: string
  readonly repository: string
  readonly platform?: CommunityRepoPlatform
}

export interface RoleNotificationFeed {
  readonly repository: string
  readonly platform?: CommunityRepoPlatform
  readonly viewer: ResolvedCommunityIdentity
  readonly totalCount: number
  readonly actionNeededCount: number
  /** Unread items of each delivery level; silent items never contribute. */
  readonly urgentPopupCount: number
  readonly unreadDotCount: number
  readonly acknowledgedIds?: readonly string[]
  readonly items: readonly RoleNotificationItem[]
}

export interface MaintainerInboxView {
  readonly repository: string
  readonly platform?: CommunityRepoPlatform
  readonly viewer: ResolvedCommunityIdentity
  readonly attentionQuota: {
    readonly maxPendingPerMaintainer: number
    readonly currentPendingForViewer: number
    readonly quotaSaturated: boolean
    readonly fallbackMaintainers: readonly string[]
    readonly rawIncomingLastHour: number
    readonly condensedActionableCards: number
    readonly assignedToMeCount?: number
    readonly repoPoolCount?: number
    readonly outOfScopeCount?: number
    readonly attentionReductionRatio: string
  }
  readonly cards: readonly MaintainerInboxCard[]
  readonly notifications?: readonly RoleNotificationItem[]
  readonly acknowledgedNotificationIds?: readonly string[]
  readonly activeTakeovers: readonly TakeoverSession[]
  readonly recentAuditReceipts: readonly OutboundGovernanceReceipt[]
}

export interface OutboundGovernanceReceipt {
  readonly stepLabel?: string
  readonly targetKind?: 'issue' | 'pr'
  readonly targetNumber?: number
  readonly targetState?: 'open' | 'closed' | 'merged'
  readonly targetUrl?: string
  readonly actionId?: string
  readonly receiptId: string
  readonly timestamp: string
  readonly repository?: string
  readonly platform?: CommunityRepoPlatform
  readonly operatorLogin: string
  readonly operatorRole: CommunityUserRole
  readonly action: string
  readonly targetRef: string
  readonly gateVerdict: string
  readonly trace: PolicyTraceMeta
  readonly platformNote: string
}

export interface PolicyHierarchyInspectionView {
  readonly repository: string
  readonly platform?: CommunityRepoPlatform
  readonly snapshot: PolicySnapshot
  /** Private policy details are present only for authorized policy reviewers. */
  readonly provenance?: CompiledPolicy['provenance']
  readonly fieldComparisons?: readonly PolicyFieldComparison[]
  readonly lSysRedlines: readonly { readonly id: string; readonly rule: string; readonly immutable: true }[]
  readonly lOrgBaseline: {
    readonly floorPlugins: readonly string[]
    readonly allowedRosterRepos: readonly string[]
    /** Legacy scalar is meaningful only if the organization uses a single mode for all scenarios. */
    readonly defaultScenarioMode?: EgressMode
    readonly defaultScenarioModes?: Readonly<Record<ScenarioId, EgressMode>>
    readonly defaultMaxPendingPerMaintainer?: number
    readonly symmetricCircuitGuardrails: readonly string[]
  }
  readonly lRepoEffective: Partial<{
    readonly ownersFiles: readonly string[]
    readonly trustedBots: readonly string[]
    readonly sigRosterSummary?: {
      readonly sourceRepo: string
      readonly rosterCommitSha: string
      readonly matchedSigs: readonly string[]
      readonly maintainersCount: number
      readonly committersCount: number
      readonly activeCandidatesCount: number
    }
    readonly scenarios: Readonly<Record<ScenarioId, {
      readonly repoConfigured: EgressMode
      readonly effectiveMode: EgressMode
      readonly circuitTripped: boolean
    }>>
    readonly verificationRules: CompiledPolicy['verification']['rules']
    readonly attention: CompiledPolicy['egress']['attention']
  }>
  readonly currentRepoPolicyYaml: string
  readonly writeRestrictionNotice: string
}

export interface ValidateRepoPolicyDraftResult {
  readonly valid: boolean
  readonly usedLkgFallback: boolean
  readonly errors: readonly string[]
  readonly warnings: readonly { readonly code: string; readonly message: string }[]
  readonly previewSnapshot?: PolicySnapshot
  readonly scopeDiffsFromCurrent: readonly PolicyScopeDiff[]
  readonly retroactiveImpactWarning?: string
  readonly normalizedYamlDraft: string
  readonly manualPrInstruction: string
}

export interface CrossRepoPendingItemSummary {
  readonly remediationAction?: IssueRemediationAction
  readonly repository: string
  readonly platform?: CommunityRepoPlatform
  readonly kind: 'decision_card' | 'contributor_work'
  readonly id: string
  readonly priority: 'P0' | 'P1' | 'P2'
  readonly title: string
  readonly summary: string
  readonly targetKind?: 'issue' | 'pr'
  readonly targetNumbers: readonly number[]
  readonly targetTitle?: string
  readonly routingBucket?: 'assigned_to_me' | 'repo_pool' | 'out_of_scope'
  readonly routedMaintainers?: readonly string[]
  readonly scopeAccess?: 'authorized' | 'out_of_scope_readonly'
  readonly stage?: WorkflowStage
  readonly approvalStepLabel?: string
  readonly approvalVerdictLabel?: string
  readonly approvalActionSummary?: string
  readonly approvalContentPreview?: string
  readonly needsContributorAction?: boolean
}

export interface CrossRepoRepoBucketSummary {
  readonly id: string
  readonly repository: string
  readonly platform?: CommunityRepoPlatform
  readonly role: CommunityUserRole
  readonly isAdmin?: boolean
  readonly pendingDecisions: number
  readonly assignedToMeDecisions: number
  readonly openContributorItems: number
  readonly actionNeededContributorItems: number
  readonly unreadNotifications: number
  readonly urgentNotifications: number
  readonly activeTakeovers: number
  readonly error?: string
}

export interface CrossRepoAggregatedWorkspaceView {
  readonly mode: 'multi-repo' | 'single-repo'
  readonly viewerLogin: string
  readonly viewerDisplayName: string
  readonly authMode: 'gitcode_pat_verified' | 'demo_persona'
  readonly generatedAt: string
  readonly totals: {
    readonly repositoriesCount: number
    readonly pendingDecisions: number
    readonly assignedToMeDecisions: number
    readonly openContributorItems: number
    readonly actionNeededContributorItems: number
    readonly unreadNotifications: number
    readonly urgentNotifications: number
  }
  readonly repositories: readonly CrossRepoRepoBucketSummary[]
  readonly pendingItems: readonly CrossRepoPendingItemSummary[]
  readonly notifications: readonly RoleNotificationItem[]
  readonly acknowledgedByRepo: Readonly<Record<string, readonly string[]>>
}

export interface RadarDimensionItem {
  readonly key: string
  readonly label: string
  readonly weight: number
  readonly score: number | null
  readonly isNa: boolean
  readonly status: string
  readonly evidence: string
}
export interface TargetDecisionTrace {
  /** Read from the published platform comment, never from the pipeline's internal outcome. */
  readonly publishedIssueVerification?: ContributorWorkItemStatus['issueVerification']
  /** An observed review belongs to a previous commit. Unbound pipeline events are history only. */
  readonly reviewPendingForHead?: boolean
  readonly prReviewFeedback?: ContributorWorkItemStatus['prReviewFeedback']
  readonly demo?: boolean
  readonly pipelineEvents: { readonly events: readonly { readonly id: number; readonly plugin: string; readonly outcome: string; readonly blocked: boolean; readonly savedWork: boolean; readonly detail: string; readonly createdAt: string }[]; readonly truncated: boolean }
  readonly pluginCaches: readonly { readonly plugin: string; readonly fingerprint?: string; readonly result: unknown; readonly updatedAt: string }[]
  readonly drafts: readonly { readonly draftId: string; readonly actionId: string; readonly kind: string; readonly actionKind?: string; readonly plugin?: string; readonly scenarioId?: string; readonly status: string; readonly routedMaintainers: readonly string[]; readonly coReviewers?: readonly string[]; readonly createdAt: string; readonly resolvedAt?: string; readonly resolvedBy?: string; readonly proposedSummary?: string }[]
  readonly decisions: readonly { readonly id: string; readonly scenarioId?: string; readonly actionKind?: string; readonly draftId?: string; readonly plugin?: string; readonly source: string; readonly trigger: string; readonly verdict: string; readonly allowed: boolean; readonly reasonCode: string; readonly effectiveEgressMode?: string; readonly blockingGate?: string; readonly gateChain: readonly { readonly gate: string; readonly passed: boolean; readonly reasonCode: string; readonly summary: string }[]; readonly summary: string; readonly recordedAt: string }[]
  readonly takeover?: { readonly active: true; readonly takenOverBy: string; readonly reason: string; readonly startedAt: string }
  readonly authorProfileRaw?: unknown
}
export interface DecisionEvidenceDimension { readonly key: string; readonly label: string; readonly evidence: string }
export interface DecisionRadarAxis extends DecisionEvidenceDimension { readonly score: number | null; readonly isNa: boolean; readonly max?: number }
export interface DecisionSignalItem { readonly code: string; readonly severity: string; readonly evidence: string }
export interface DecisionNextAction { readonly label: string; readonly prompt: string }
export interface DecisionSwimlaneCard {
  readonly id: string
  readonly title: string
  readonly slotId?: WorkflowPluginSlotId
  readonly slotDisplayName?: string
  readonly level: 'community' | 'repository' | 'plugin'
  readonly status: 'done' | 'running' | 'pending_approval' | 'blocked' | 'skipped' | 'unknown' | 'idle'
  /** Whether this capability is enabled in the effective repository policy/runtime settings. */
  readonly enabled?: boolean
  /** Execution state distinguishing actual runs from short-circuited, not-yet-run, or disabled placeholders. */
  readonly executionState?: 'executed' | 'short_circuited' | 'not_run' | 'disabled'
  readonly authority: 'Hypothesis' | 'Decision' | 'System'
  readonly egressMode?: string
  readonly maintainerLabels?: readonly string[]
  readonly summary: string
  readonly updatedAt?: string
  readonly evidence: readonly DecisionEvidenceDimension[]
}
export interface DecisionSwimlane { readonly id: string; readonly title: string; readonly subtitle: string; readonly cards: readonly DecisionSwimlaneCard[] }
export interface DecisionEvaluationCard {
  readonly id: 'trust' | 'triage' | 'process'
  readonly title: string
  readonly axes: readonly DecisionRadarAxis[]
  readonly signals?: readonly DecisionSignalItem[]
  readonly authorProfile?: AuthorProfileSummary
  readonly trustScore?: number | null
  readonly redlineTriggered?: boolean
  readonly reviewDepthPolicy?: string
  readonly talentCultivation?: CannTrustAdvisorySummary['talentCultivation']
  readonly pluginVersion?: string
  readonly verdict?: CannTrustAdvisorySummary['verdict']
  readonly queuePriority?: string
  readonly compileGateRecommendation?: string
  readonly coldStartProtected?: boolean
  readonly dimensionHighlights?: readonly string[]
  readonly rosterCommitSha?: string | null
  readonly candidates?: CannTriageAdvisorySummary['recommendedPrimary']
  readonly coReviewers?: CannTriageAdvisorySummary['coReviewers']
  readonly avoidedOverloaded?: readonly string[]
}
export interface ItemDecisionView {
  readonly remediationAction?: IssueRemediationAction
  readonly demo?: boolean
  readonly repository: string
  readonly platform?: CommunityRepoPlatform
  readonly kind: 'issue' | 'pr'
  readonly number: number
  readonly title: string
  readonly stage: string
  readonly visibility: 'maintainer_full' | 'contributor_public'
  readonly swimlanes: readonly DecisionSwimlane[]
  readonly evaluations: readonly DecisionEvaluationCard[]
  readonly nextActions: readonly DecisionNextAction[]
  readonly truncated: boolean
  readonly takeover?: TargetDecisionTrace['takeover']
  /** Sanitized structured PR code-review findings (path/line/category/excerpt) for Coding Agent precision fixes. */
  readonly reviewFeedback?: {
    readonly verdict: 'changes_requested' | 'commented' | 'approved'
    readonly verdictLabel: string
    readonly findingCount: number
    readonly reviewers: readonly string[]
    readonly findings: readonly {
      readonly reviewer: string
      readonly category?: string
      readonly path?: string
      readonly line?: number
      readonly excerpt: string
      readonly updatedAt?: string
    }[]
  }
}
