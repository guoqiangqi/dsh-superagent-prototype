/**
 * Frozen cross-component contracts for the Policy & Governance Engine.
 * Aligns 1:1 with docs/policy-engine-design.md Chapter 4.
 */

/** Four-part composite identifier for native platform objects (prevents Issue #4 vs PR #4 collision on AtomGit/GitCode). */
export interface PlatformObjectRef {
  readonly platform: 'atomgit' | 'gitcode' | 'github' | 'feishu'
  readonly repo: string
  readonly kind: 'issue' | 'pr' | 'commit' | 'ci_run' | 'ci_job' | 'comment'
  readonly nativeId: string
}

/** Longitudinal dual-workflow standard stage identifiers. */
export const WORKFLOW_STAGES = [
  'I0', 'I1', 'I2', 'I3',
  'P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8',
] as const
export type WorkflowStage = (typeof WORKFLOW_STAGES)[number]

/** Unaddressed proactive analysis/prompting scenarios governed by 4-state egress controls. */
export const SCENARIO_IDS = [
  'issue_missing_info',
  'issue_root_cause_dedup',
  'issue_auto_response',
  'pr_competing_selection',
  'pr_ci_diagnosis',
  'pr_incremental_review',
  'reviewer_recommendation',
  'intake_coarse_screening',
  'stale_lifecycle',
] as const
export type ScenarioId = (typeof SCENARIO_IDS)[number]

export const EGRESS_MODES = ['off', 'shadow', 'draft', 'auto'] as const
export type EgressMode = (typeof EGRESS_MODES)[number]

/** Strict monotonic safety ordering for egress modes: off < shadow < draft < auto. */
export const EGRESS_MODE_RANK: Readonly<Record<EgressMode, number>> = Object.freeze({
  off: 0,
  shadow: 1,
  draft: 2,
  auto: 3,
})

export type PolicySourceMode = 'repo-strict' | 'hybrid' | 'sa-panel'

/** Origin layer for field-level provenance auditing across the 3-tier policy hierarchy + runtime overrides. */
export type PolicyOriginLayer = 'l-sys' | 'l-org' | 'l-repo-yaml' | 'panel' | 'circuit'

/** Unified 4-role CANN & community RBAC model (Service Rule `service.rbac`): `admin > maintainer > committer > contributor`. */
export const COMMUNITY_ROLES = ['admin', 'maintainer', 'committer', 'contributor'] as const
export type CommunityRole = (typeof COMMUNITY_ROLES)[number]

/** Strict hierarchy rank for 4-role RBAC: contributor < committer < maintainer < admin. */
export const COMMUNITY_ROLE_RANK: Readonly<Record<CommunityRole, number>> = Object.freeze({
  contributor: 0,
  committer: 1,
  maintainer: 2,
  admin: 3,
})

/** Roster source selector used by workflow, review, intake-guard, and triage plugins. */
export const ROSTER_PREFERENCES = ['none', 'maintainers', 'owners', 'either'] as const
export type RosterPreference = (typeof ROSTER_PREFERENCES)[number]

/** 6 orthogonal policy domains (v2) for granular hash diffing & P4 change notifications. */
export const POLICY_DOMAINS_V2 = [
  'service.rbac',
  'service.ingress',
  'service.egress',
  'business.workflow',
  'business.governance',
  'business.verification',
] as const
export type PolicyDomainV2 = (typeof POLICY_DOMAINS_V2)[number]

/** Declarative governable actions evaluated by `authorizeAction()` (P1/P2). */
export const POLICY_ACTIONS = [
  'issue.explain',
  'issue.design',
  'issue.code',
  'issue.assign',
  'issue.close',
  'issue.stop',
  'pull.explain',
  'pull.design',
  'pull.code',
  'pull.assign',
  'pull.reject',
  'pull.close',
  'pull.merge',
  'pull.stop',
  'governance.guard_override',
  'governance.dedup_override',
  'governance.pause',
  'governance.revoke',
  'governance.takeover',
  'governance.resume',
  'governance.circuit_reset',
  'governance.draft_approve',
] as const
export type PolicyAction = (typeof POLICY_ACTIONS)[number]

/** L2 3-tier priority isolation lanes. */
export type IngressLane =
  | 'preempt'
  | 'committed'
  | 'public_eval'

/** 6-domain v2 hash map attached to PolicySnapshot alongside v1 4-domain hashes. */
export interface PolicySnapshotDomainsV2 {
  readonly serviceRbac: string
  readonly serviceIngress: string
  readonly serviceEgress: string
  readonly businessWorkflow: string
  readonly businessGovernance: string
  readonly businessVerification: string
}

/** Domain-partitioned immutable policy snapshot identity. */
export interface PolicySnapshot {
  readonly snapshotId: string
  readonly repoKey: string
  readonly targetBranch: string
  readonly baselineCommitSha: string
  readonly sourceMode: PolicySourceMode
  readonly compiledAt: string
  readonly domains: {
    readonly admission: string
    readonly orchestration: string
    readonly verification: string
    readonly egress: string
  }
  readonly domainsV2?: PolicySnapshotDomainsV2
}

/** Standardized causal trace metadata attached to every gate decision for Eval-L1. */
export interface PolicyTraceMeta {
  readonly snapshotId: string
  readonly evaluatedDomainHash: string
  readonly baselineCommitSha: string
  readonly gate: 'G1_INGRESS' | 'G2_ORCHESTRATE' | 'G3_EGRESS' | 'G_RBAC'
  readonly ruleOrScenarioId?: string
  readonly effectiveMode?: EgressMode
  readonly circuitTripped: boolean
  readonly reasonCode: string
  readonly diagnostics?: readonly string[]
}

export interface PolicyCompileWarning {
  readonly code:
    | 'ORG_FLOOR_CLAMPED'
    | 'LOCKED_FLOOR_CLAMPED'
    | 'LKG_FALLBACK_ON_INVALID_CONFIG'
    | 'DEFAULT_BASELINE_USED'
    | 'MISSING_OWNERS_FILE'
    | 'COMMUNITY_ROSTER_FALLBACK'
    | 'UNSUPPORTED_EXTERNAL_ROSTER_IGNORED'
  readonly message: string
}

export interface CandidateCommitterRecord {
  readonly gitcodeId: string
  readonly mentor: string
  readonly paths: readonly string[]
  readonly startedAt?: string
  readonly expiresAt: string
  readonly source: 'repo_policy' | 'sig_roster'
}

/** Resolved membership for a target repository from centralized community SIG governance (`cann/community` `CANN/sigs`). */
export interface ResolvedRepoSigRoster {
  readonly sourceRepo: string
  readonly sourceBranch: string
  readonly rosterCommitSha: string
  readonly strictCaseGitcodeId: boolean
  readonly matchedSigs: readonly string[]
  readonly maintainers: readonly string[]
  readonly committers: readonly string[]
  readonly contributors: readonly string[]
  readonly candidateCommitters: readonly CandidateCommitterRecord[]
  readonly pathOwners: Readonly<Record<string, readonly string[]>>
}

export interface MountedSemanticAsset {
  readonly id: string
  readonly kind: 'spec' | 'skill'
  readonly repoRelativePath: string
  readonly appliesToPaths: readonly string[]
  readonly stages: readonly WorkflowStage[]
  readonly baselineCommitSha: string
  readonly enforcement: 'advisory' | 'enforced'
  /** True when locked by L-Org project-level floor skills (single repos cannot remove, redirect, or downgrade). */
  readonly lockedByProjectFloor?: boolean
}

export interface LOrgFloorSkillSpec {
  readonly id: string
  readonly kind: 'skill'
  readonly defaultPath: string
  readonly appliesToPaths: readonly string[]
  readonly stages: readonly WorkflowStage[]
  readonly enforcement: 'enforced'
}

export interface CompiledVerificationRule {
  readonly id: string
  readonly targetBranches: readonly string[]
  readonly paths: readonly string[]
  readonly requiredCiJobs: readonly string[]
  readonly requiredHardwareLabels: readonly string[]
  readonly optionalCiJobs: readonly string[]
  readonly retroactive: boolean
}

export interface ParsedModuleEntry {
  readonly name: string
  readonly owners: readonly string[]
  readonly paths: readonly string[]
  readonly labels: readonly string[]
  readonly source: 'maintainers' | 'owners' | 'sig_roster'
}

export interface CompiledServiceRbacRules {
  readonly admins: readonly string[]
  readonly maintainers: readonly string[]
  readonly trustedBots: ReadonlySet<string>
  readonly maintainersFile?: string
  readonly ownersFile?: string
  readonly ownersFiles: readonly string[]
  readonly strictCaseId: boolean
  readonly permissions: Readonly<Record<PolicyAction, readonly CommunityRole[]>>
}

export interface CompiledGuardRules {
  readonly enabled: boolean
  readonly trustRoster: RosterPreference
  readonly burstLimitPer10m: number
  readonly duplicateWindowMinutes: number
  readonly quarantineLabel: string
  readonly maxPendingNonMaintainer: number
  readonly blockEmptyBody: boolean
  readonly minBodyLength: number
  readonly trustedAuthors: readonly string[]
  readonly blockedAuthors: readonly string[]
}

export interface CompiledSourceAdmissionRules {
  /** The historical implicit unlisted default was advisory. Only explicit off cells reject events. */
  readonly offCells?: readonly ('listedUnaddressed' | 'unlistedAddressed' | 'unlistedUnaddressed')[]
  readonly listedUnaddressed: 'off' | 'observe' | 'auto'
  readonly unlistedAddressed: 'off' | 'observe' | 'auto'
  readonly unlistedUnaddressed: 'off' | 'observe' | 'auto'
  readonly fallbackReviewers: readonly string[]
}

export interface CompiledServiceIngressRules {
  readonly evalMode: 'off' | 'observe' | 'auto'
  readonly evalTimeoutMs: number
  readonly paused: boolean
  readonly guard: CompiledGuardRules
  readonly sourceAdmission: CompiledSourceAdmissionRules
}

export interface CompiledServiceEgressRules {
  readonly maxEgressMode?: EgressMode
  readonly scenarios: Readonly<Record<ScenarioId, EgressMode>>
  readonly attention: {
    readonly maxPendingPerMaintainer: number
    readonly batchDigestMinutes: number
    readonly moduleFallbacks: Readonly<Record<string, readonly string[]>>
  }
  readonly requireHumanApprovalForHighRisk: boolean
}

export interface CompiledServiceRules {
  readonly rbac: CompiledServiceRbacRules
  readonly ingress: CompiledServiceIngressRules
  readonly egress: CompiledServiceEgressRules
}

export interface CompiledBusinessRules {
  readonly workflow: {
    readonly roster: Exclude<RosterPreference, 'none'>
    readonly prByPath: boolean
    readonly fallbackToRoot: boolean
    readonly requireCiForMerge: boolean
    readonly maxAutoReviewers: number
    readonly assessmentRules: {
      readonly enabled: boolean
      readonly minDescriptionLength: number
      readonly requireReproSteps: boolean
      readonly labelPrefix: string
    }
  }
  readonly review: {
    readonly enabled: boolean
    readonly roster: Exclude<RosterPreference, 'none'>
    readonly autoReviewOnOpen: boolean
    readonly incrementalReview: boolean
    readonly strictMode: boolean
    readonly maxFiles: number
    readonly ignoreGlobs: readonly string[]
    readonly checklist: readonly string[]
  }
  readonly dedup: {
    readonly enabled: boolean
    readonly similarityThreshold: number
    readonly lookbackDays: number
    readonly maxCandidates: number
    readonly excludeLabels: readonly string[]
  }
  readonly issue: {
    readonly check: {
      readonly enabled: boolean
      readonly requiredSections: readonly string[]
      readonly missingInfoLabel: string
      readonly autoComment: boolean
    }
    readonly autoResponder: {
      readonly enabled: boolean
      readonly verifyValidity: boolean
      readonly sourceAttribution: boolean
      readonly maxReferences: number
      readonly confidenceThreshold: number
    }
    readonly triageLabel: {
      readonly enabled: boolean
      readonly roster: Exclude<RosterPreference, 'none'>
      readonly autoAssign: boolean
      readonly labelRules: Readonly<Record<string, readonly string[]>>
      readonly defaultLabels: readonly string[]
    }
  }
  readonly prCheck: {
    readonly enabled: boolean
    readonly conflictWarning: boolean
    readonly requireLinkedIssue: boolean
    readonly maxDiffLines: number
    readonly allowedTitlePattern?: string
    readonly roster: Exclude<RosterPreference, 'none'>
  }
  readonly verification: {
    readonly docOnlyExemptGlobs: readonly string[]
    readonly rules: readonly CompiledVerificationRule[]
  }
  readonly ciDoctor: {
    readonly enabled: boolean
    readonly autoDiagnoseFailures: boolean
    readonly maxLogLines: number
    readonly ignoreJobs: readonly string[]
  }
  readonly stale: {
    readonly enabled: boolean
    readonly daysBeforeStale: number
    readonly daysBeforeClose: number
    readonly staleLabel: string
    readonly exemptLabels: readonly string[]
    readonly exemptMilestones: readonly string[]
    readonly closePr: boolean
  }
  readonly assets: readonly MountedSemanticAsset[]
}

export interface SlotPluginOverride {
  readonly slotId: WorkflowPluginSlotId
  readonly pluginId: string
  readonly version: string
  readonly requiresWriteToken: false
  readonly readsFrom?: readonly SharedAssetSubStoreId[]
  readonly writesTo?: readonly {
    readonly subStoreId: SharedAssetSubStoreId
    readonly writeMode: SlotAssetWriteMode
  }[]
}

/** Immutable compiled policy object merged across L-Sys ⊕ L-Org ⊕ L-Repo (1:1 domain alignment). */
export interface CompiledPolicy {
  readonly snapshot: PolicySnapshot
  readonly admission: {
    readonly ownersFiles: readonly string[]
    /** Map from directory path ('' for repo root, 'ops/transformer' for subdirs) to ordered owner logins. */
    readonly ownersMap: ReadonlyMap<string, readonly string[]>
    readonly trustedBots: ReadonlySet<string>
    /** Probationary committers in observation period (bound to mentor + module paths + hard `expiresAt`, non-binding review only). */
    readonly communityRoster?: NonNullable<NonNullable<import('../schema/policy-v2.ts').PolicyV2['service']>['rbac']>['community_roster']
    readonly candidateCommitters: readonly CandidateCommitterRecord[]
    /** Optional resolved centralized SIG roster (e.g. `cann/community` `CANN/sigs/*\/sig-info.yaml`). */
    readonly sigRoster?: ResolvedRepoSigRoster
  }
  readonly orchestration: {
    readonly floorPlugins: ReadonlySet<string>
    readonly plugins: Readonly<Record<string, { readonly enabled: boolean; readonly config: Readonly<Record<string, unknown>> }>>
    readonly skillsAndSpecs: readonly MountedSemanticAsset[]
    readonly slotPlugins?: Readonly<Record<string, SlotPluginOverride>>
  }
  readonly verification: {
    readonly docOnlyExemptGlobs: readonly string[]
    readonly rules: readonly CompiledVerificationRule[]
  }
  readonly egress: {
    readonly maxEgressMode?: EgressMode
    readonly scenarios: Readonly<Record<ScenarioId, EgressMode>>
    readonly attention: {
      readonly maxPendingPerMaintainer: number
      readonly batchDigestMinutes: number
      readonly moduleFallbacks: Readonly<Record<string, readonly string[]>>
    }
  }
  /** v2 unified Service Rules (`service.rbac`, `service.ingress`, `service.egress`). */
  readonly service: CompiledServiceRules
  /** v2 unified Business Rules (`workflow`, `review`, `dedup`, `issue`, `prCheck`, `verification`, `ciDoctor`, `stale`, `assets`). */
  readonly business: CompiledBusinessRules
  /** Parsed structured modules from MAINTAINERS/OWNERS/SIG files (`## Modules` pipe format or path rules). */
  readonly modules: readonly ParsedModuleEntry[]
  /** Field-level provenance map tracking which tier (`l-sys` | `l-org` | `l-repo-yaml` | `panel` | `circuit`) determined each key. */
  readonly provenance: Readonly<Record<string, PolicyOriginLayer>>
  readonly warnings: readonly PolicyCompileWarning[]
}

// ============================================================================
// Gate ①: Ingress & Priority Lane Routing (L2 Ingress + L3 Coordinator Mandate)
// ============================================================================

export type PlatformActorRole =
  | 'admin'
  | 'maintainer'
  | 'committer'
  | 'contributor'
  | 'bot'
  | 'none'
  /** @deprecated Legacy alias normalized to `'committer'` */
  | 'collaborator'
  /** @deprecated Legacy alias normalized to `'contributor'` (with optional `candidate_committers` observation trait) */
  | 'candidate_committer'

export type CommandIntent =
  | 'pause'
  | 'revoke'
  | 'takeover'
  | 'resume'
  | 'delegate_code'
  | 'delegate_explain'
  | 'merge'
  | 'close'

export interface IngressEventInput {
  readonly deliveryId: string
  readonly object: PlatformObjectRef
  readonly changedPaths?: readonly string[]
  /** Evaluation timestamp (ISO-8601) used to deterministically enforce `candidate_committers[*].expires_at`. */
  readonly nowIso?: string
  readonly actor: {
    readonly login: string
    readonly isHuman: boolean
    readonly platformRole: PlatformActorRole
  }
  readonly commandIntent?: CommandIntent
  readonly addressedToAgent: boolean
  readonly boundTickets: readonly {
    readonly ticketId: string
    readonly status: 'active' | 'taking_over' | 'handed_over' | 'ended'
    readonly assignees: readonly string[]
  }[]
  readonly queueLoad?: {
    readonly committedFull: boolean
    readonly publicEvalQuotaExhausted: boolean
  }
}

export type AllowedAction =
  | 'read_analyze'
  | 'post_comment'
  | 'sync_check_status'
  | 'manage_labels_assignees'
  | 'propose_patch_only'
  | 'write_protected_or_bot_branch'

export interface GoalMandateDraft {
  readonly actorLogin: string
  readonly strength: 'explicit' | 'inferred'
  readonly allowedActions: readonly AllowedAction[]
  readonly pinnedSnapshot: PolicySnapshot
}

export type IngressDecision =
  | {
      readonly verdict: 'allow'
      readonly lane: IngressLane
      readonly mandate?: GoalMandateDraft
      readonly persistFactOnly: boolean
      readonly trace: PolicyTraceMeta
    }
  | {
      readonly verdict: 'log_only' | 'deny' | 'require_recheck'
      readonly reasonCode: string
      readonly trace: PolicyTraceMeta
    }

export type EvaluateIngressFn = (
  compiled: CompiledPolicy,
  input: IngressEventInput,
) => IngressDecision

// ============================================================================
// Shared Asset Base ("三库一画像") & Canonical Workflow Plugin Slots
// ============================================================================

/**
 * Four orthogonal shared asset bases ("三库一画像" — Shared Knowledge, Evidence & Profile Base).
 * Strictly separated from `策略引擎` (Policy Engine) and `评估引擎` (Evaluation Engine).
 */
export const SHARED_ASSET_BASES = [
  'repo_spec_skill_store',
  'engineering_criterion_store',
  'verification_evidence_store',
  'developer_profile_store',
] as const
export type SharedAssetBaseId = (typeof SHARED_ASSET_BASES)[number]

/** Concrete sub-stores ("细化小方格") inside the 4 shared asset bases. */
export const SHARED_ASSET_SUB_STORES = [
  // 1. 仓库规范与 Skill 库 (protected branch read-only at runtime)
  'spec_skill.issue_precheck_skill',
  'spec_skill.pr_precheck_skill',
  'spec_skill.coding_design_spec',
  'spec_skill.high_risk_verification_rule',
  // 2. 工程判据库 (requires Maintainer / Committer confirmation before cross-ticket reuse)
  'criterion.issue_root_cause',
  'criterion.pr_same_topic',
  'criterion.low_value_pattern',
  'criterion.code_review_rule',
  'criterion.ci_fault_boundary',
  // 3. 验证证据库 (append-only tamper-proof machine facts)
  'evidence.sandbox_reproduction',
  'evidence.ci_build_log',
  'evidence.npu_hardware_receipt',
  'evidence.review_closure_record',
  // 4. 开发者画像库 (derived actor profiles; public threads never expose internal scores)
  'profile.contributor',
  'profile.maintainer',
] as const
export type SharedAssetSubStoreId = (typeof SHARED_ASSET_SUB_STORES)[number]

export type AssetWriteAuthorityMode =
  | 'protected_branch_readonly'
  | 'maintainer_confirmed_decision'
  | 'append_only_machine_fact'
  | 'derived_actor_profile'

export interface SharedAssetBaseDescriptor {
  readonly baseId: SharedAssetBaseId
  readonly displayName: string
  readonly writeAuthority: AssetWriteAuthorityMode
  readonly subStoreIds: readonly SharedAssetSubStoreId[]
  readonly summary: string
}

export interface SharedAssetSubStoreDescriptor {
  readonly subStoreId: SharedAssetSubStoreId
  readonly baseId: SharedAssetBaseId
  readonly displayName: string
  readonly writeAuthority: AssetWriteAuthorityMode
  /** Applicable RBAC roles when `baseId === 'developer_profile_store'`. */
  readonly targetRoles?: readonly CommunityRole[]
  readonly summary: string
}

/**
 * Canonical workflow plugin slots across Client Precheck + ISSUE Workflow (4) + PR Workflow (6).
 * Decouples standard workflow orchestration & evaluation slots from underlying self-built or 3rd-party `pluginId` packages.
 */
export const WORKFLOW_PLUGIN_SLOT_IDS = [
  'client.precheck-skill',
  'issue.intake-dedup',
  'issue.sandbox-repro',
  'issue.triage-assign',
  'issue.assisted-fix',
  'pr.intake-dedup',
  'pr.eval-dispatch',
  'pr.code-review',
  'pr.ci-orchestrator',
  'pr.merge-acceptance',
  'pr.delivery-closure',
] as const
export type WorkflowPluginSlotId = (typeof WORKFLOW_PLUGIN_SLOT_IDS)[number]

export type SlotAssetWriteMode =
  | 'auto_append_fact'
  | 'propose_candidate_criterion'
  | 'commit_confirmed_criterion'
  | 'record_profile_feedback'

export interface SlotAssetWriteContract {
  readonly subStoreId: SharedAssetSubStoreId
  readonly writeMode: SlotAssetWriteMode
}

export interface WorkflowPluginSlotDescriptor {
  readonly slotId: WorkflowPluginSlotId
  readonly displayName: string
  readonly shortName: string
  readonly workflow: 'client' | 'issue' | 'pr'
  readonly sequence: number
  readonly stages: readonly WorkflowStage[]
  readonly readsFrom: readonly SharedAssetSubStoreId[]
  readonly writesTo: readonly SlotAssetWriteContract[]
  /** Built-in default plugins provided out-of-the-box for this slot. */
  readonly defaultPluginIds: readonly string[]
  /** All 10 issue/pr workflow slots are replaceable (`true`); `client.precheck-skill` is locked by L-Org project floor (`false`). */
  readonly replaceableSlot: boolean
  readonly openEcosystemSlot: boolean
  readonly publicSurfacePolicy: 'objective_facts_only' | 'client_local_only'
  readonly summary: string
}

// ============================================================================
// Gate ②: Plugin Manifest Validation & Stage Orchestration (L4 Plugins & DSH)
// ============================================================================

export type ReadOnlyDataSource = 'platform_api' | 'corpus_sqlite' | 'ci_logs' | 'git_tree' | 'gate_rules_db'

export interface PluginManifest {
  readonly pluginId: string
  readonly version: string
  /** Optional canonical workflow slot binding (enables 3rd-party plugin drop-in & side-by-side Eval-L1 benchmarking). */
  readonly slotId?: WorkflowPluginSlotId
  readonly triggersOnStages: readonly WorkflowStage[]
  readonly scenarioId?: ScenarioId
  readonly readOnlyDataSources: readonly ReadOnlyDataSource[]
  readonly resourceLimits: {
    readonly timeoutSeconds: number
    readonly maxTokens?: number
  }
  /** L-Sys hard invariant: plugins MUST NEVER hold platform write credentials. */
  readonly requiresWriteToken: false
}

export interface ExecutionPlanInput {
  /** Trusted host opt-in. A repository policy alone may not enable plugin substitution. */
  readonly enableSlotOverrides?: boolean
  readonly ticketId: string
  readonly stage: WorkflowStage
  readonly targetBranch: string
  readonly changedPaths: readonly string[]
  readonly mandate: GoalMandateDraft
  readonly circuitState: RuntimeCircuitSnapshot
}

export interface VerificationRequirement {
  readonly matchedRuleIds: readonly string[]
  readonly requiredCiJobs: readonly string[]
  readonly requiredHardwareLabels: readonly string[]
  readonly optionalCiJobs: readonly string[]
  readonly isDocOnlyExempt: boolean
}

export interface ExecutionPlan {
  readonly runnablePlugins: readonly {
    readonly pluginId: string
    readonly version: string
    readonly slotId?: WorkflowPluginSlotId
    readonly config: Readonly<Record<string, unknown>>
    readonly effectiveEgressMode: EgressMode
  }[]
  readonly mountedAssets: readonly MountedSemanticAsset[]
  readonly verification: VerificationRequirement
  readonly sandboxConstraints: {
    readonly injectPlatformCredentials: false
    readonly allowPushExternalFork: false
    readonly networkIsolated: true
  }
  readonly trace: PolicyTraceMeta
}

export type ResolveExecutionPlanFn = (
  compiled: CompiledPolicy,
  manifests: ReadonlyMap<string, PluginManifest>,
  input: ExecutionPlanInput,
) => ExecutionPlan

// ============================================================================
// Gate ③: Full Read-Set Recheck, TOCTOU Prevention & 4-State Egress (L5)
// ============================================================================

export interface DependencyReadSet {
  readonly createdUnderSnapshot: PolicySnapshot
  readonly targetBranch?: string
  readonly changedPaths?: readonly string[]
  readonly pluginId?: string
  readonly pluginVersion?: string
  readonly adoptedDecisions: readonly {
    readonly decisionId: string
    readonly revision: number
  }[]
  readonly writeLease?: {
    readonly leaseId: string
    readonly targetRef: string
    readonly isExternalContributorFork: boolean
    readonly expectedParentSha: string
  }
  readonly sourceVisibility: 'public' | 'restricted_internal'
}

export interface LiveEgressContext {
  readonly latestCompiled: CompiledPolicy
  readonly circuitState: RuntimeCircuitSnapshot
  readonly ticketFrozenOrTakenOver: boolean
  readonly writeLeaseStillValid: boolean
  readonly allAdoptedDecisionsCurrent: boolean
  readonly liveActorPermission: {
    readonly stillAuthorized: boolean
    readonly checkedAt: string
    readonly freshnessTtlMs: number
  }
  readonly targetAudience: 'public_thread' | 'internal_maintainer_panel'
  readonly maintainerPendingCounts: Readonly<Record<string, number>>
  /** Optional platform collaborator whitelist to filter fallback candidates against real repo permissions. */
  readonly authorizedRepoCollaborators?: ReadonlySet<string>
  /** Optional exact structured diffs computed between `readSet.createdUnderSnapshot` and `latestCompiled`. */
  readonly policyDiffsSinceReadSet?: readonly PolicyScopeDiff[]
}

export type EgressActionKind =
  | 'post_comment'
  | 'sync_check_status'
  | 'set_labels'
  | 'assign_reviewer'
  | 'push_branch'
  | 'close_or_merge'

export interface EgressActionRequest {
  readonly actionId: string
  readonly ticketId?: string
  readonly kind: EgressActionKind
  readonly scenarioId?: ScenarioId
  readonly modulePathHint?: string
  readonly candidateMaintainers?: readonly string[]
  readonly mandate: GoalMandateDraft
  readonly readSet: DependencyReadSet
}

export type EgressInterceptReason =
  | 'L_SYS_VIOLATION'
  | 'MANDATE_INSUFFICIENT_STRENGTH'
  | 'RESTRICTED_DATA_LEAK_BLOCKED'
  | 'ACTOR_PERMISSION_REVOKED'
  | 'STALE_PERMISSION_CHECK_FOR_HIGH_RISK_WRITE'
  | 'TICKET_TAKEN_OVER_OR_LEASE_REVOKED'
  | 'ADOPTED_DECISION_SUPERSEDED'
  | 'RETROACTIVE_POLICY_CHANGED'

export type EgressReviewDecision =
  | {
      readonly verdict: 'send_auto'
      readonly requireThreadFreshnessReread: boolean
      readonly routedMaintainers: readonly string[]
      /** Active probationary candidate committers paired alongside binding reviewers as non-binding co-reviewers. */
      readonly coReviewers?: readonly string[]
      readonly trace: PolicyTraceMeta
    }
  | {
      readonly verdict: 'hold_draft'
      readonly routedMaintainers: readonly string[]
      /** Active probationary candidate committers CC'd for shadow/draft co-review training (cannot approve final release alone). */
      readonly coReviewers?: readonly string[]
      readonly trace: PolicyTraceMeta
    }
  | {
      readonly verdict: 'record_shadow'
      readonly trace: PolicyTraceMeta
    }
  | {
      readonly verdict: 'drop_off'
      readonly trace: PolicyTraceMeta
    }
  | {
      readonly verdict: 'intercept_recheck'
      readonly interceptReason: EgressInterceptReason
      readonly trace: PolicyTraceMeta
    }

export type ReviewEgressFn = (
  request: EgressActionRequest,
  live: LiveEgressContext,
) => EgressReviewDecision

// ============================================================================
// Reverse Re-check Path B: Structured Scope Diff (L3 Network & Coordinator)
// ============================================================================

export interface PolicyScopeDiff {
  readonly domain: 'admission' | 'orchestration' | 'verification' | 'egress'
  readonly changeKind: 'added' | 'modified' | 'removed'
  readonly ruleId: string
  readonly scope: {
    readonly targetBranches: readonly string[]
    readonly pathGlobs: readonly string[]
    readonly affectedStages: readonly WorkflowStage[]
  }
  readonly retroactive: boolean
  readonly summary: string
}

export type DiffPolicySnapshotsFn = (
  previous: CompiledPolicy,
  next: CompiledPolicy,
) => readonly PolicyScopeDiff[]

// ============================================================================
// Runtime One-Way Circuit Breaker & Guarded Eval Tuning (L3 Eval-L1)
// ============================================================================

export type CircuitTargetKey = `scenario:${ScenarioId}` | `plugin:${string}`
export type CircuitCappedMode = 'draft' | 'shadow' | 'off'

export interface CircuitRecord {
  readonly targetKey: CircuitTargetKey
  readonly cappedMode: CircuitCappedMode
  readonly trippedBy: 'eval_engine' | 'human_emergency'
  readonly reason: string
  readonly trippedAt: string
  readonly cooldownUntil: string
}

export type RuntimeCircuitSnapshot = ReadonlyMap<string, CircuitRecord>

export interface RuntimeCircuitBreaker {
  snapshot(): RuntimeCircuitSnapshot
  trip(input: {
    readonly targetKey: CircuitTargetKey
    readonly targetMode: CircuitCappedMode
    readonly trippedBy: 'eval_engine' | 'human_emergency'
    readonly reason: string
    readonly nowIso?: string
    readonly cooldownMs?: number
  }): CircuitRecord
  resetByHuman(input: {
    readonly targetKey: CircuitTargetKey
    readonly operatorLogin: string
    readonly operatorIsAuthorizedMaintainer: boolean
    readonly nowIso: string
    readonly auditReason: string
    readonly forceBeforeCooldown?: boolean
  }): { readonly ok: true } | { readonly ok: false; readonly errorCode: 'UNAUTHORIZED' | 'COOLDOWN_ACTIVE' }
}

export type TuningAdviceAction =
  | 'downgrade_scenario_mode'
  | 'upgrade_scenario_to_auto_for_human_review'
  | 'add_module_fallback_owner'
  | 'add_component_spec_or_skill'
  | 'skip_sha_hardware_verification'
  | 'grant_sandbox_write_token'
  | 'push_external_contributor_fork'

export type ValidateTuningAdviceFn = (advice: {
  readonly suggestedAction: TuningAdviceAction
}) => {
  readonly compliant: boolean
  readonly rejectedByLSysRule?: string
}

// ============================================================================
// Service Rule RBAC (4-Role: contributor / committer / maintainer / admin) & Roster Routing
// ============================================================================

export type CommitterGovernanceScope = 'repo_wide' | 'path_scoped'

export interface ActorRoleInput {
  readonly login: string
  readonly isHuman?: boolean
  readonly platformRole?: PlatformActorRole
  readonly changedPaths?: readonly string[]
  readonly labels?: readonly string[]
  readonly nowIso?: string
}

export interface ActorRoleResolution {
  readonly login: string
  readonly role: CommunityRole
  readonly isTrustedBot: boolean
  readonly isAdmin: boolean
  readonly isMaintainer: boolean
  readonly isCommitter: boolean
  readonly committerScope?: CommitterGovernanceScope
  readonly isSigMaintainer: boolean
  readonly isSigCommitter: boolean
  readonly isPathOwner: boolean
  readonly isCandidateCommitter: boolean
  readonly isTrustedContributor: boolean
  readonly matchedModules: readonly string[]
  readonly matchedSources: readonly string[]
  readonly trace: PolicyTraceMeta
}

export interface ActionAuthInput {
  readonly actor: ActorRoleInput
  readonly action: PolicyAction
  readonly object?: PlatformObjectRef
  readonly authorLogin?: string
  readonly changedPaths?: readonly string[]
  readonly labels?: readonly string[]
  readonly isQuarantined?: boolean
  readonly mandateStrength?: 'explicit' | 'inferred'
  readonly nowIso?: string
}

export interface ActionAuthDecision {
  readonly allowed: boolean
  readonly role: CommunityRole
  readonly requiredRoles: readonly CommunityRole[]
  readonly reasonCode: string
  readonly actorResolution: ActorRoleResolution
  readonly trace: PolicyTraceMeta
}

export interface RosterResolutionInput {
  readonly preference?: RosterPreference
  readonly changedPaths?: readonly string[]
  readonly labels?: readonly string[]
  readonly moduleHint?: string
  readonly authorLogin?: string
  readonly maxReviewers?: number
  readonly maintainerPendingCounts?: Readonly<Record<string, number>>
  readonly fallbackToRoot?: boolean
}

export interface RosterResolutionResult {
  readonly reviewers: readonly string[]
  readonly coReviewers: readonly string[]
  readonly matchedModules: readonly string[]
  readonly matchedStrategy: 'path' | 'label' | 'module' | 'root' | 'sig_roster' | 'fallback' | 'none'
  readonly provenance: readonly string[]
}

// ============================================================================
// Frozen P1–P5 Module-to-PolicyEngine Protocol (`PolicyEnginePort`)
// ============================================================================

export interface PolicyChangeEvent {
  readonly repoKey: string
  readonly previousSnapshotId?: string
  readonly nextSnapshotId: string
  readonly changedDomains: readonly PolicyDomainV2[]
  readonly diffs: readonly PolicyScopeDiff[]
  readonly compiledAt: string
}

export interface PolicyValidationResult {
  readonly valid: boolean
  readonly errors: readonly string[]
  readonly warnings: readonly PolicyCompileWarning[]
  readonly previewSnapshot?: PolicySnapshot
}

export interface EffectivePolicyWithProvenance {
  readonly compiled: CompiledPolicy
  readonly provenance: Readonly<Record<string, PolicyOriginLayer>>
  readonly effectiveYaml: string
  readonly activeCircuits: readonly CircuitRecord[]
}

export interface PolicyRefreshRequest {
  readonly repoKey: string
  readonly targetBranch: string
  readonly baselineCommitSha: string
  readonly isUnmergedPrHeadRef?: boolean
  readonly force?: boolean
  readonly timeoutMs?: number
}

export interface PolicyRefreshResult {
  readonly compiled: CompiledPolicy
  readonly usedFallback: boolean
  readonly changed: boolean
  readonly changedDomains: readonly PolicyDomainV2[]
  readonly error?: Error
}

export interface PanelPatchResult {
  readonly ok: boolean
  readonly compiled?: CompiledPolicy
  readonly revision?: number
  readonly currentRevision?: number
  readonly errorCode?: 'READ_ONLY_IN_REPO_STRICT' | 'VALIDATION_FAILED' | 'L_SYS_VIOLATION' | 'UNAUTHORIZED' | 'REVISION_CONFLICT'
  readonly errors?: readonly string[]
  readonly warnings?: readonly PolicyCompileWarning[]
}

/**
 * Frozen P1–P5 contract exposed to `superagent` (`ctx.policyEngine`) and all governance plugins.
 * - P1: Ingress, RBAC role & action authorization
 * - P2: Execution plan, typed plugin rule view & unified roster routing
 * - P3: Egress TOCTOU review & 4-state decision
 * - P4: Domain-level policy change subscription & Single-Flight baseline refresh
 * - P5: Dual-mode YAML/Panel inspection, candidate validation, YAML export & circuit breaker control
 */
export interface PolicyEnginePort {
  // P1 — Ingress & Service RBAC
  getCompiled(repoKey?: string): CompiledPolicy
  getSnapshot(repoKey?: string): PolicySnapshot
  resolveActorRole(input: ActorRoleInput, repoKey?: string): ActorRoleResolution
  authorizeAction(input: ActionAuthInput, repoKey?: string): ActionAuthDecision
  evaluateIngress(input: IngressEventInput, repoKey?: string): IngressDecision

  // P2 — Execution Plan, Plugin Rules & Roster Routing
  resolveExecutionPlan(
    manifests: ReadonlyMap<string, PluginManifest>,
    input: ExecutionPlanInput,
    repoKey?: string,
  ): ExecutionPlan
  getServiceRules(repoKey?: string): CompiledServiceRules
  getBusinessRules(repoKey?: string): CompiledBusinessRules
  resolveRoster(input: RosterResolutionInput, repoKey?: string): RosterResolutionResult

  // P3 — Egress Control
  reviewEgress(request: EgressActionRequest, live: LiveEgressContext): EgressReviewDecision

  // P4 — Lifecycle, Single-Flight Refresh & Change Notifications
  refreshBaseline(req: PolicyRefreshRequest): Promise<PolicyRefreshResult>
  onPolicyChanged(listener: (event: PolicyChangeEvent) => void): () => void

  // P5 — Dual-Mode YAML/Panel Management & Circuit Breaker
  effectiveWithProvenance(repoKey?: string): EffectivePolicyWithProvenance
  validateCandidateYaml(yamlText: string, repoKey?: string): PolicyValidationResult
  exportEffectiveYaml(repoKey?: string): string
  applyPanelPatch(input: {
    readonly repoKey?: string
    readonly patch: Readonly<Record<string, unknown>>
    readonly operatorLogin: string
  }): PanelPatchResult
  getCircuitBreaker(): RuntimeCircuitBreaker
}
