/**
 * Composition bridge mounting `@community-workflows/policy-engine` (`PolicyEngineCore` + `PolicyGatedForge` + `SaPolicyAdapter`)
 * into `dsh-superagent` as Cordis service `ctx.policyEngine`, backed by `SqlitePolicyStateStore` and `HealthBoard`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { formatGovernanceReport } from '../analysis/report.ts'
import { duplicateTargetNoticeComment } from '../plugins/intake-dedup/comment.ts'
import { automaticScenario, writeReceipt } from './automatic-write.ts'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  buildPanelAccessSnapshot,
  compileGovernanceProcedures,
  computePolicyFieldComparisons,
  createCordisPolicyEngineService,
  DEFAULT_L_ORG_BASELINE,
  diffPolicySnapshots,
  evaluateMonotonicToolGuard,
  evaluatePanelAccess,
  evaluatePolicyDecision,
  exportCommunityPolicyYaml,
  ForgeCommunityRosterLoader,
  RosterRefreshError,
  fromSaSettingsV2,
  isSafeRepoRelativePath,
  normalizePolicyInput, resolveCommunityRoster,
  compileCommunityBaselineFromLayers, replaceCommunityLayer,
  exportCommunityBusinessPolicyYaml, exportCommunityServicePolicyYaml,
  type CommunityPolicyLayers, type CommunityPolicyScope,
  parsePolicyYaml,
  PolicyGatedForge,
  PriorityIngressDispatcher,
  inferScenarioFromText,
  type ForgeDirectoryReadPort,
  type PolicyV2Input,
  type ActionAuthDecision,
  type ActionAuthInput,
  type ActorRoleInput,
  type ActorRoleResolution,
  type CausalTraceRecord,
  type CircuitCappedMode,
  type CircuitRecord,
  type CircuitTargetKey,
  type CompiledBusinessRules,
  type CompiledPolicy,
  type CompiledServiceRules,
  type DraftQueueRecord,
  type EgressExecutionScope,
  type EgressMode,
  type ExecutionPlan,
  type ExecutionPlanInput,
  type GoalMandateDraft,
  type GovernanceProcedure,
  type IngressDecision,
  type IngressEventInput,
  type InterceptLedgerRecord,
  type LOrgBaseline,
  type PanelPatchResult,
  type PersistedSnapshotRecord,
  type PluginManifest,
  type PolicyAccessDecision,
  type PolicyAccessSnapshot,
  type PolicyChangeEvent,
  type PolicyDecisionRequest,
  type PolicyDecisionResult,
  type PolicyEngineCordisService,
  type PolicyFieldComparison,
  type PolicyOriginLayer,
  type PolicyPanelCapability,
  type PolicyRefreshResult,
  type PolicyScopeDiff,
  type PolicySnapshot,
  type PolicySourceMode,
  type PolicyValidationResult,
  type RosterResolutionInput,
  type RosterResolutionResult,
  type ScenarioId,
  type ShadowLedgerRecord,
  type SharedAssetSubStoreId,
  type SigRosterBundle,
  type TakeoverSessionRecord,
  type WorkflowPluginSlotId,
  type WriteLeaseRecord,
} from '@community-workflows/policy-engine'
import { stringify as stringifyYaml } from 'yaml'
import type { Forge, ForgeComment, ForgeItem, ForgeRegistry, ForgeSource } from '../hosting/forge.ts'
import type { HealthEntry } from '../infra/health.ts'
import { KV, communityKeys, communityScopes, type CommunitySource, type CommunitySources, type CommunitySync } from '../kv.ts'
import { SettingsSchema, type Settings } from '../policy.ts'
import type { GovernanceFeatureFlags } from './governance-feature-flags.ts'
import { GovernanceSlotAdapters, mergeWithGovernance, type ThirdPartyPluginManifest } from './governance-slot-adapters.ts'
import {
  ExternalProfilePluginBridge,
  type ExternalMaintainerTriageResult,
  type ExternalTrustGateResult,
  type ProfilePluginBridgeExecutors,
} from './profile-plugin-bridge.ts'
import {
  SqlitePolicyStateStore,
  type DecisionTargetBinding,
  type PersistedAdoptionEdgeRecord,
  type PersistedConfirmedDecisionRecord,
  type PersistedCriterionCandidateRecord,
  type PersistedDecisionRecord,
  type PersistedVerificationEvidenceRecord,
  type PolicyDecisionStats,
} from './policy-state-store.ts'
import type { Store } from './store.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    policyEngine: PolicyEngineCordisService
  }
}

export interface PolicyEffectiveView {
  readonly repoKey: string
  /** All repositories equally bound to this project runtime (e.g. both GitHub and GitCode in a dual-host project). */
  readonly boundRepos?: readonly {
    readonly repoKey: string
    readonly platform?: ForgeSource
    readonly found: boolean
    readonly branch: string
    readonly syncedAt?: string
    readonly error?: string
  }[]
  readonly revision: number
  readonly sourceMode: PolicySourceMode
  readonly gate3Enforced: boolean
  readonly snapshot: PolicySnapshot
  readonly provenance: Readonly<Record<string, PolicyOriginLayer>>
  readonly fieldComparisons: readonly PolicyFieldComparison[]
  readonly procedures: readonly GovernanceProcedure[]
  readonly access: PolicyAccessSnapshot
  readonly service: {
    readonly rbac: Omit<CompiledServiceRules['rbac'], 'trustedBots'> & { readonly trustedBots: readonly string[] }
    readonly ingress: CompiledServiceRules['ingress']
    readonly egress: CompiledServiceRules['egress']
  }
  readonly business: CompiledBusinessRules
  readonly effectiveYaml: string
  readonly communityPolicy?: CommunitySource
  readonly communityYaml: string
  readonly communitySources: { service: CommunitySource; business: CommunitySource }
  readonly communityServiceYaml: string
  readonly communityBusinessYaml: string
  /** Repository-level `.community-workflow/policy.yaml` GitOps sync status (maintained by repo maintainers via PRs). */
  readonly repoPolicy: {
    readonly path: string
    readonly sourceKind?: 'git' | 'imported' | 'none'
    readonly found: boolean
    readonly branch: string
    readonly commitSha: string
    readonly syncedAt?: string
    readonly rawYaml?: string
    readonly error?: string
    readonly sigRoster?: {
      readonly sourceRepo: string
      readonly sourceBranch: string
      readonly rosterCommitSha: string
      readonly matchedSigs: readonly string[]
      readonly maintainers: readonly string[]
      readonly committers: readonly string[]
      readonly activeCandidatesCount: number
    }
  }
  readonly orgBaseline: {
    readonly communityName: string
    readonly allowedRosterRepos: readonly string[]
    readonly lockedFloors: {
      readonly floorPlugins: readonly string[]
      readonly maxEgressMode?: EgressMode
      readonly maxBurstLimitPer10m?: number
      readonly requireCiForMerge?: boolean
      readonly enforceGuardEnabled?: boolean
      readonly lockedAdmins: readonly string[]
    }
    /** Community fallback defaults applied automatically when a repository has no `.community-workflow/policy.yaml` (or omits a field). */
    readonly defaults?: {
      readonly guard?: {
        readonly enabled?: boolean
        readonly trustRoster?: 'none' | 'maintainers' | 'owners' | 'either'
        readonly burstLimitPer10m?: number
      }
      readonly scenarios?: Readonly<Partial<Record<ScenarioId, EgressMode>>>
      readonly maxPendingPerMaintainer?: number
      readonly dedup?: { readonly enabled?: boolean; readonly similarityThreshold?: number }
      readonly issueCheck?: { readonly enabled?: boolean }
      readonly prCheck?: { readonly enabled?: boolean }
      readonly autoResponder?: { readonly enabled?: boolean; readonly verifyValidity?: boolean; readonly sourceAttribution?: boolean }
      readonly triageLabel?: { readonly enabled?: boolean }
      readonly workflow?: { readonly roster?: 'maintainers' | 'owners' | 'either'; readonly prByPath?: boolean; readonly fallbackToRoot?: boolean; readonly requireCiForMerge?: boolean }
      readonly review?: { readonly enabled?: boolean; readonly roster?: 'maintainers' | 'owners' | 'either'; readonly maxFiles?: number }
      readonly ciDoctor?: { readonly enabled?: boolean }
      readonly stale?: { readonly enabled?: boolean; readonly daysBeforeStale?: number; readonly daysBeforeClose?: number }
    }
  }
  readonly warnings: CompiledPolicy['warnings']
  readonly activeCircuits: readonly CircuitRecord[]
  readonly pendingDraftCount: number
}

export interface SandboxRunnerFailureRule {
  readonly allowedExitCodes?: readonly number[]
  readonly fatalSignatures: readonly string[]
  readonly informationalLines?: readonly string[]
}

export interface SandboxConfinementResult {
  readonly argv: readonly string[]
  readonly enforcement: 'full' | 'partial' | 'env-sanitized'
  readonly denialSignatures: readonly string[]
  readonly runnerFailureRules: readonly SandboxRunnerFailureRule[]
  readonly blockedReason?: string
}

export interface RetroactivePolicyDiffRecord {
  readonly repoKey: string
  readonly recordedAt: string
  readonly fromSnapshotId: string
  readonly toSnapshotId: string
  readonly retroactiveCount: number
  readonly diffs: readonly PolicyScopeDiff[]
}

function isRetroactivePolicyDiffRecord(value: unknown): value is RetroactivePolicyDiffRecord {
  return typeof value === 'object' && value !== null
    && 'repoKey' in value && typeof value.repoKey === 'string' && value.repoKey.trim().length > 0
    && 'fromSnapshotId' in value && typeof value.fromSnapshotId === 'string'
    && 'toSnapshotId' in value && typeof value.toSnapshotId === 'string'
    && 'recordedAt' in value && typeof value.recordedAt === 'string'
    && 'diffs' in value && Array.isArray(value.diffs)
    && 'retroactiveCount' in value && typeof value.retroactiveCount === 'number'
}

export interface PolicyAuditView {
  readonly snapshots: readonly PersistedSnapshotRecord[]
  readonly drafts: readonly DraftQueueRecord[]
  readonly shadows: readonly ShadowLedgerRecord[]
  readonly intercepts: readonly InterceptLedgerRecord[]
  readonly traces: readonly CausalTraceRecord[]
  readonly activeLeases: readonly WriteLeaseRecord[]
  readonly decisions: readonly PersistedDecisionRecord[]
  readonly decisionStats: PolicyDecisionStats
  readonly featureFlags: GovernanceFeatureFlags
  readonly adoptionEdges: readonly PersistedAdoptionEdgeRecord[]
  readonly verificationEvidence: readonly PersistedVerificationEvidenceRecord[]
  readonly criterionCandidates: readonly PersistedCriterionCandidateRecord[]
  readonly retroactiveDiffs: readonly RetroactivePolicyDiffRecord[]
  readonly registeredSlotPlugins?: readonly ThirdPartyPluginManifest[]
  readonly ingress?: {
    readonly preemptQueued: number
    readonly committedQueued: number
    readonly publicEvalQueued: number
    readonly committedFull: boolean
    readonly publicEvalQuotaExhausted: boolean
    readonly logOnlyCount: number
  }
}

export interface PolicyEngineBridgeOptions {
  readonly ctx?: Context
  readonly store: Store
  readonly getRepository: () => string
  readonly getForges?: () => ForgeRegistry | undefined
  readonly health?: HealthEntry
  readonly log?: (message: string) => void
  readonly initialSourceMode?: PolicySourceMode
  readonly initialGate3Enforced?: boolean
  /** Shared community-level `community-policy.yaml` injected by `CommunityManager` across all repos. */
  readonly initialCommunityYaml?: string
  readonly initialCommunityLayers?: CommunityPolicyLayers
  readonly initialCommunitySources?: CommunitySources
  /** True for non-default child runtimes under `CommunityManager` so process-level shared guards are not duplicated. */
  readonly isChildRuntime?: boolean
  /** Optional write-through hook invoked after an approved draft successfully mutates the platform (e.g. to refresh corpus labels/state immediately). */
  readonly onDraftDelivered?: (event: {
    readonly source: ForgeSource
    readonly repo: string
    readonly targetNumber?: number
    readonly isPull: boolean
    readonly op: string
    readonly addLabels?: readonly string[]
    readonly removeLabels?: readonly string[]
  }) => void
  /** Called whenever a held draft is resolved (approved with final decision/override, or rejected) so Runtime can sync gate caches and resume downstream flow. */
  readonly onDraftResolved?: (ev: DraftResolutionEvent) => void
  /** Optional overrides for external-dependency governance feature flags (all default to `false` / OFF). */
  readonly featureFlags?: Partial<GovernanceFeatureFlags>
  /** Optional provider of currently open Issue/PR targets for Reverse Re-check Path B planning. */
  readonly listOpenTargets?: (repoKey: string) => readonly {
    readonly source?: ForgeSource
    readonly targetKind: 'issue' | 'pr'
    readonly targetNumber: number
    readonly targetBranch?: string
    readonly changedPaths: readonly string[]
  }[]
  /** Optional custom executors for external profile plugins (`dsh-contributor-trust-gate` / `dsh-maintainer-triage`). */
  readonly profilePluginExecutors?: ProfilePluginBridgeExecutors
  /** Optional callback notified when Path B retroactive recheck dispatch selects open targets. */
  readonly onRetroactiveRecheck?: (plan: {
    readonly repoKey: string
    readonly diffs: readonly PolicyScopeDiff[]
    readonly affectedTargets: readonly { readonly source?: ForgeSource; readonly targetKind: 'issue' | 'pr'; readonly targetNumber: number; readonly matchedRuleIds: readonly string[] }[]
  }) => void
  /** Optional capacity override for Lane 3 public evaluation queue (`PriorityIngressDispatcher`). */
  readonly publicEvalMaxQueueSize?: number
}

/** Structured maintainer override options when submitting a final conclusion for a held governance step. */
export interface DraftDecisionOverride {
  /** Maintainer's final verdict code (e.g. `pass_and_continue`, `allow_bypass`, `keep_independent`, `keep_open`, `publish`, `skip_publish`, `confirm_block`). */
  readonly outcome?: string
  /** Optional comma-separated labels to add (overrides or complements draft labels). */
  readonly addLabels?: string
  /** Optional comma-separated labels to remove (overrides or complements draft labels). */
  readonly removeLabels?: string
  /** Optional assignee login override for `assign_reviewer` / `reviewer_recommendation`. */
  readonly assigneeLogin?: string
  /** Optional PR review event override (`COMMENT` | `REQUEST_CHANGES` | `APPROVE`) for `publishReview`. */
  readonly reviewEvent?: string
  /** Optional maintainer decision note. */
  readonly note?: string
  /** When true, record conclusion & advance workflow without posting a public comment/action on the platform. */
  readonly skipPublicWrite?: boolean
}

/** Real Gate ③ egress delivery state observed for a governance action, used to keep main-session summaries accurate. */
export interface RelayEgressState {
  readonly deliveryState: 'executed' | 'pending_review_draft' | 'shadow_only' | 'intercepted'
  readonly scenarioId?: ScenarioId
  readonly draftId?: string
  readonly actionKind?: string
  readonly routedMaintainers?: readonly string[]
  readonly reason?: string
}

/** Emitted by `PolicyEngineBridge.resolveDraft()` after a draft is finalized so Runtime can unblock gates, auto-resume, and relay real state changes. */
export interface DraftResolutionEvent {
  readonly draftId: string
  readonly source: ForgeSource
  readonly repo: string
  readonly targetNumber?: number
  readonly isPull: boolean
  readonly scenarioId?: ScenarioId
  readonly decision: 'approved' | 'rejected'
  readonly outcome?: string
  readonly unblocksGate: boolean
  readonly skipPublicWrite: boolean
  readonly cascadedCount: number
  readonly op: string
  readonly executedAction: string
  readonly deliveryNote?: string
  readonly addLabels?: readonly string[]
  readonly removeLabels?: readonly string[]
  readonly assignedLogin?: string
  readonly instruction?: string
  readonly operatorLogin: string
}

const EVAL_CIRCUIT_WINDOW = 10
const EVAL_CIRCUIT_FAILURE_RATIO = 0.4
const REPO_POLICY_SYNC_INTERVAL_MS = 5 * 60_000
const PENDING_DRAFT_LIVENESS_INTERVAL_MS = 60_000
const PENDING_DRAFT_TARGET_RECHECK_MS = 45_000

function deepMergeOverlay(
  base: Record<string, unknown>,
  patch: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [key, val] of Object.entries(patch)) {
    if (val === undefined) continue
    if (
      val !== null
      && typeof val === 'object'
      && !Array.isArray(val)
      && typeof out[key] === 'object'
      && out[key] !== null
      && !Array.isArray(out[key])
    ) {
      out[key] = deepMergeOverlay(out[key] as Record<string, unknown>, val as Record<string, unknown>)
    } else {
      out[key] = val
    }
  }
  return out
}

// Process-wide claim shared by MCP and Policy Center bridge instances.
const inFlightDraftResolutions = new Map<string, { operator: string; startedAt: string }>()

/** Bridges `@community-workflows/policy-engine` (P1–P5, Gate ③, RBAC, circuits, takeovers) into `dsh-superagent` Runtime. */
export class PolicyEngineBridge {
  readonly stateStore: SqlitePolicyStateStore
  readonly slotAdapters: GovernanceSlotAdapters
  readonly profilePlugins: ExternalProfilePluginBridge
  readonly ingressDispatcher: PriorityIngressDispatcher
  readonly service: PolicyEngineCordisService
  private readonly ctx?: Context
  private readonly store: Store
  private readonly getRepository: () => string
  private readonly getForges?: () => ForgeRegistry | undefined
  private readonly onDraftDelivered?: PolicyEngineBridgeOptions['onDraftDelivered']
  private readonly onDraftResolved?: PolicyEngineBridgeOptions['onDraftResolved']
  private readonly listOpenTargets?: PolicyEngineBridgeOptions['listOpenTargets']
  private readonly onRetroactiveRecheck?: PolicyEngineBridgeOptions['onRetroactiveRecheck']
  private readonly health?: HealthEntry
  private readonly log: (message: string) => void
  private readonly decisionActionStorage = new AsyncLocalStorage<{ scenarioId?: string; actionKind?: string; plugin?: string }>()
  private readonly decisionTargetStorage = new AsyncLocalStorage<DecisionTargetBinding>()
  private readonly scopeStorage = new AsyncLocalStorage<{
    readonly scope: EgressExecutionScope
    readonly authorSelfService?: { readonly number?: number; readonly isPull?: boolean }
    readonly forceScenarioAuto?: ScenarioId
  }>()
  private readonly refreshContextStorage = new AsyncLocalStorage<{ readonly repoKey: string; fetchedYaml?: string }>()
  private readonly sigRosterLoaders = new Map<string, ForgeCommunityRosterLoader>()
  private readonly evalHistory = new Map<ScenarioId, boolean[]>()
  private readonly bridgeDisposers: (() => void)[] = []
  private revision: number
  private sourceMode: PolicySourceMode
  private gate3Enforced: boolean
  private communityLayers: CommunityPolicyLayers
  private panelOverlayRaw: PolicyV2Input
  private readonly lastRepoSyncAtByRepo = new Map<string, string>()
  private readonly lastRepoSyncErrorByRepo = new Map<string, string | undefined>()
  private readonly detectedBranchByRepo = new Map<string, string>()
  private readonly draftTargetCheckedAt = new Map<string, number>()
  private readonly gatedForgeCache = new WeakMap<Forge, PolicyGatedForge>()
  private readonly rawForgeBySource = new Map<ForgeSource, Forge>()
  /** O(1) fast-path cache of active takeover ticket IDs so non-takeover Gate ③ writes pay zero SQLite overhead. */
  private readonly settlementTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly activeTakeoverTickets = new Set<string>()
  private readonly takeoverListeners = new Set<(ticketId: string, record: TakeoverSessionRecord) => void>()
  /** Short-lived map of recent Gate ③ egress verdicts keyed by `${source}:${place}:${number}:${scenario}` and `${source}:${place}:${number}`. */
  private readonly recentEgress = new Map<string, RelayEgressState & { readonly at: number }>()
  /** Bounded ring buffer of Reverse Re-check Path B policy diffs computed on baseline refreshes. */
  private readonly recentRetroactiveDiffs: RetroactivePolicyDiffRecord[] = []

  constructor(options: PolicyEngineBridgeOptions) {
    this.ctx = options.ctx
    this.store = options.store
    this.getRepository = options.getRepository
    this.getForges = options.getForges
    this.onDraftDelivered = options.onDraftDelivered
    this.onDraftResolved = options.onDraftResolved
    this.listOpenTargets = options.listOpenTargets
    this.onRetroactiveRecheck = options.onRetroactiveRecheck
    this.health = options.health
    this.log = options.log ?? (() => {})
    this.stateStore = new SqlitePolicyStateStore(options.store.db)
    const persistedFlags = options.store.get(KV.policyEngine.featureFlags) as Partial<GovernanceFeatureFlags> | undefined
    this.slotAdapters = new GovernanceSlotAdapters(this.stateStore, {
      ...(persistedFlags ?? {}),
      ...(options.featureFlags ?? {}),
    })
    this.profilePlugins = new ExternalProfilePluginBridge({
      executors: options.profilePluginExecutors,
      getRepoAliases: () => {
        const raw = options.store.settings().sources.gitcode?.config?.profileRepoAliases
        return raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Readonly<Record<string, string>>)
          : undefined
      },
    })
    const lane3Cap = options.publicEvalMaxQueueSize
      ?? (Number(process.env.COMMUNITY_INGRESS_LANE3_CAPACITY) > 0 ? Number(process.env.COMMUNITY_INGRESS_LANE3_CAPACITY) : 512)
    this.ingressDispatcher = new PriorityIngressDispatcher({
      committedMaxQueueSize: 256,
      publicEvalMaxQueueSize: lane3Cap,
      maxLogOnlyHistory: 500,
      onRecordOnly: record => {
        this.stateStore.saveAuditReceipt(record.object.repo, {
          ...record, kind: 'policy_ingress_record_only', createdAt: record.recordedAt,
        })
      },
    })
    for (const tid of this.stateStore.listActiveTakeoverTicketIds()) {
      this.activeTakeoverTickets.add(tid)
      const pending = this.stateStore.getTakeoverSession(tid)
      if (pending?.phase === 'taking_over') this.scheduleSettlement(pending)
    }
    this.deduplicatePendingDrafts()

    this.revision = options.store.get(KV.policyEngine.revision) ?? 1
    // Default to GitOps-first `hybrid` mode: repo `.community-workflow/policy.yaml` maintained by repo maintainers
    // takes precedence over panel fallback settings, while Manager's L-Org community-policy.yaml clamps all repos.
    this.sourceMode = options.store.get(KV.policyEngine.sourceMode) ?? options.initialSourceMode ?? 'hybrid'
    this.gate3Enforced = options.store.get(KV.policyEngine.gate3Enforced) ?? options.initialGate3Enforced ?? false
    this.communityLayers = options.initialCommunityLayers ?? (options.initialCommunityYaml?.trim()
      ? { combinedYaml: options.initialCommunityYaml }
      : {
          combinedYaml: this.store.get(KV.policyEngine.communityYaml) || undefined,
          serviceYaml: this.store.get(KV.policyEngine.communityServiceYaml),
          businessYaml: this.store.get(KV.policyEngine.communityBusinessYaml),
        })
    let orgBaseline: LOrgBaseline
    try {
      orgBaseline = compileCommunityBaselineFromLayers(this.communityLayers)
    } catch (err) {
      this.log('policy-engine: ignoring invalid persisted community policy: ' + String(err))
      this.communityLayers = {}
      orgBaseline = DEFAULT_L_ORG_BASELINE
    }
    if (options.initialCommunityLayers || options.initialCommunityYaml) this.persistLayers(this.communityLayers)
    if (options.initialCommunitySources) {
      for (const scope of communityScopes) this.setCommunitySource(options.initialCommunitySources[scope], scope)
    }
    if (this.communityLayers.serviceYaml && this.communityLayers.businessYaml) this.store.delete(KV.policyEngine.communitySource)

    const initialSettings = options.store.settings()
    const repoKey = this.currentRepoKey()
    const settingsV2 = fromSaSettingsV2(this.toLegacySettingsLike(initialSettings))
    const persistedOverlayYaml = options.store.get(KV.policyEngine.panelOverlayYaml) ?? ''
    let mergedOverlay: PolicyV2Input = settingsV2
    if (persistedOverlayYaml.trim()) {
      try {
        const parsedPersisted = normalizePolicyInput(parsePolicyYaml(persistedOverlayYaml)).v2
        mergedOverlay = deepMergeOverlay(
          settingsV2 as unknown as Record<string, unknown>,
          parsedPersisted as unknown as Record<string, unknown>,
        ) as unknown as PolicyV2Input
      } catch (err) {
        this.log(`policy-engine: ignoring invalid persisted panel overlay YAML: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    this.panelOverlayRaw = mergedOverlay
    // Store the original panel baseline before projecting any protected YAML into legacy Settings.
    if (!persistedOverlayYaml.trim()) options.store.set(KV.policyEngine.panelOverlayYaml, stringifyYaml(mergedOverlay))
    const bridgeRef = this

    this.service = createCordisPolicyEngineService({
      defaultRepoKey: repoKey,
      defaultBranch: 'main',
      sourceMode: this.sourceMode,
      orgBaseline,
      ...(this.sourceMode === 'repo-strict' ? { initialRepoPolicy: mergedOverlay } : { initialPanelOverlay: mergedOverlay }),
      stateStore: this.stateStore,
      validateCompiled: candidate => this.projectCompiledBackToStore(candidate, true, true),
      baselineFetcher: {
        reader: {
          readFileAtProtectedSha: async (path, ref) => {
            const refreshCtx = this.refreshContextStorage.getStore()
            const forge = this.resolveForgeForRepo(refreshCtx?.repoKey, false)
            if (!forge) {
              if (this.getForges || this.service.core.getRepoYaml(refreshCtx?.repoKey)) throw new Error('Target repository is not available')
              return undefined
            }
            const isSynthetic = !ref || ref.startsWith('protected:') || ref.startsWith('panel:') || ref.startsWith('baseline:')
            const gitRef = isSynthetic ? undefined : ref
            const content = await forge.readFile(path, gitRef).catch(error => {
              const detail = error as { status?: number; code?: number } | null
              if ((detail?.status ?? detail?.code) === 404) return undefined
              throw error
            })
            if (refreshCtx && path === this.service.core.getRepoPolicyPath(refreshCtx.repoKey) && content !== undefined) {
              refreshCtx.fetchedYaml = content
            }
            return content
          },
        },
        loadExternalRosterFile: async (ref) => {
          const refreshCtx = this.refreshContextStorage.getStore()
          const forge = this.resolveForgeForRepo(refreshCtx?.repoKey, false)
          if (!forge) throw new Error('Target roster repository is not available')
          return await forge.maintainers(ref)
        },
        loadSigRosterBundle: async (req) => this.loadSigRosterBundleForRefresh(req),
        get ownersCandidatePaths(): readonly string[] {
          return bridgeRef.resolveOwnersCandidatePaths()
        },
      },
    // Only bind the singleton Cordis `policyEngine` service on the primary `default` runtime;
    // child project runtimes under `CommunityManager` share the parent Cordis fiber (`ctx.extend()`)
    // and maintain their own isolated `PolicyEngineBridge` without colliding on `ctx.provide('policyEngine')`.
    }, options.isChildRuntime ? undefined : (options.ctx as unknown as Parameters<typeof createCordisPolicyEngineService>[1]))

    this.service.onPolicyChanged((ev) => {
      this.updateHealth(`Snapshot ${ev.nextSnapshotId.slice(0, 14)} (${this.sourceMode})`)
      this.notifyRemoteAccessChanged()
    })
    // In dual-host projects (GitHub + GitCode bound to one project), seed every bound repo equally with the
    // initial panel overlay so no secondary repo falls back to unconfigured defaults.
    if (this.sourceMode !== 'repo-strict') {
      const seedPatch: Record<string, unknown> = {}
      if (mergedOverlay.service) seedPatch.service = mergedOverlay.service
      if (mergedOverlay.business) seedPatch.business = mergedOverlay.business
      if (Object.keys(seedPatch).length > 0) {
        for (const extraRepo of this.activeRepoKeys()) {
          if (extraRepo === repoKey) continue
          try {
            const local = fromSaSettingsV2(this.toLegacySettingsLike(initialSettings, extraRepo))
            const service = { ...mergedOverlay.service, rbac: local.service?.rbac ?? {} }
            this.service.applyPanelPatch({ repoKey: extraRepo, patch: { ...seedPatch, service }, operatorLogin: 'startup-seed' })
          } catch { /* best-effort seed for secondary bound repo */ }
        }
      }
    }
    if (this.sourceMode !== 'repo-strict') {
      const patches = this.store.get(KV.policyEngine.repoPanelPatches) ?? {}
      for (const key of this.activeRepoKeys()) {
        const patch = patches[key.toLowerCase()]
        if (patch) this.service.applyPanelPatch({ repoKey: key, patch, operatorLogin: 'startup-repo-overlay' })
      }
    }
    const paths = this.store.get(KV.policyEngine.repoYamlPaths) ?? {}
    const imports = this.store.get(KV.policyEngine.importedRepoYamls) ?? {}
    for (const key of this.activeRepoKeys()) {
      const path = paths[key.toLowerCase()]
      if (path) this.service.core.setRepoPolicyPath(key, path)
      const saved = imports[key.toLowerCase()]
      if (saved) {
        const compiled = this.service.core.importRepoYaml({ repoKey: key, yamlText: saved.yaml })
        this.lastRepoSyncAtByRepo.set(key, saved.importedAt)
        this.syncCompiledSlotPlugins(compiled)
        this.syncEffectiveToStore(compiled)
      }
    }
    if (!options.isChildRuntime) {
      this.installDshToolGuard()
      this.installDshRemoteAccessBridge()
    }
    if (options.getForges) {
      const syncTimer = setInterval(() => {
        void this.refreshBaseline({ force: true }).catch(() => { /* best-effort background repo YAML sync */ })
      }, REPO_POLICY_SYNC_INTERVAL_MS)
      syncTimer.unref?.()
      this.bridgeDisposers.push(() => clearInterval(syncTimer))

      // Proactively check pending draft targets every 60s so closed/merged Issues or PRs
      // never leave orphaned pending drafts in Maintainer Sidebar inboxes.
      const livenessTimer = setInterval(() => {
        void this.reconcilePendingDraftsWithForges().catch(() => { /* best-effort liveness sweep */ })
      }, PENDING_DRAFT_LIVENESS_INTERVAL_MS)
      livenessTimer.unref?.()
      this.bridgeDisposers.push(() => clearInterval(livenessTimer))
    }
    this.updateHealth(`Ready (${this.sourceMode})`)
  }

  /** Safely reads an optional Cordis service via `ctx.get(key)` (avoiding Cordis inject-throw) with plain-object fallback for tests. */
  private readOptionalService<T>(key: string): T | undefined {
    const raw = this.ctx as unknown as { get?: (name: string) => unknown } & Record<string, unknown> | undefined
    if (!raw) return undefined
    try {
      if (typeof raw.get === 'function') return raw.get(key) as T | undefined
      return raw[key] as T | undefined
    } catch {
      return undefined
    }
  }

  /** P0: Registers a process-level monotonic tool guard on DSH `ctx.tools.guard()` when available. */
  private installDshToolGuard(): void {
    const tools = this.readOptionalService<{ guard?: (fn: (exec: { name?: string; arguments?: unknown }) => string | undefined) => () => void }>('tools')
    if (typeof tools?.guard !== 'function') return
    try {
      const dispose = tools.guard(execution => this.evaluateToolGuard(execution))
      if (typeof dispose === 'function') this.bridgeDisposers.push(dispose)
    } catch (err) {
      this.log(`policy-engine: could not register DSH monotonic tool guard: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** P2: Bridges PolicyEngine RBAC into optional DSH `ctx.remoteAccess` when mounted by the host. */
  private installDshRemoteAccessBridge(): void {
    const remoteAccess = this.readOptionalService<{
      registerPolicy?: (kind: string, policy: { bindings: (principal: { login?: string; id?: string }) => unknown[] }) => () => void
      invalidate?: () => void
    }>('remoteAccess')
    if (typeof remoteAccess?.registerPolicy !== 'function') return
    try {
      const dispose = remoteAccess.registerPolicy('community-operator', {
        bindings: (principal) => {
          const login = principal.login ?? principal.id ?? ''
          const snap = this.accessSnapshot(login || undefined)
          return [{
            role: { name: `policy:${snap.role}`, resource: 'global', actions: snap.capabilities },
            resource: { kind: 'global', id: 'global' },
          }]
        },
      })
      if (typeof dispose === 'function') this.bridgeDisposers.push(dispose)
    } catch {
      // Optional seam: host may already register this principal kind or not expose `remoteAccess`.
    }
  }

  private notifyRemoteAccessChanged(): void {
    const remoteAccess = this.readOptionalService<{ invalidate?: () => void }>('remoteAccess')
    try { remoteAccess?.invalidate?.() } catch { /* best-effort invalidation */ }
  }

  /**
   * P0: Monotonic tool guard for DSH `ctx.tools.guard()` and `Sessions`.
   * Returns a non-empty refusal string on L-Sys/L-Org violation, or `undefined` to abstain.
   */
  evaluateToolGuard(
    execution: { name?: string; arguments?: unknown } | undefined,
    opts?: {
      readonly repoKey?: string
      readonly ticketId?: string
      readonly sessionRole?: 'orchestrator' | 'worker' | 'subagent' | 'sandbox'
    },
  ): string | undefined {
    if (!execution?.name) return undefined
    const worker = opts?.ticketId ? this.store.tickets.get(opts.ticketId) : undefined
    const source = worker?.channels.find(c => c.source === 'github' || c.source === 'gitcode')?.source
    const repoKey = opts?.repoKey ?? (source ? this.getForges?.()?.get(source)?.repository : undefined)
      ?? this.scopeStorage.getStore()?.scope.mandate?.pinnedSnapshot?.repoKey ?? this.currentRepoKey()
    const effectivePolicy = this.service.effectiveWithProvenance(repoKey).compiled
    const takenOver = opts?.ticketId ? this.isTicketTakenOver(opts.ticketId) : false
    const activeScope = this.scopeStorage.getStore()?.scope
    const decision = evaluateMonotonicToolGuard({
      ...this.policyPaths(repoKey),
      toolName: execution.name,
      arguments: execution.arguments,
      sessionRole: opts?.sessionRole,
      ticketId: opts?.ticketId,
      takenOver,
      explicitMandate: activeScope?.mandate?.strength === 'explicit',
      targetBranch: effectivePolicy.snapshot.targetBranch,
      effectivePolicy,
    })
    if (decision.allowed && this.slotAdapters.getFeatureFlags().strictWriteLeaseGuard && opts?.sessionRole === 'worker') {
      const cmdText = typeof execution.arguments === 'string'
        ? execution.arguments
        : JSON.stringify(execution.arguments ?? '')
      if (/\b(?:git|gitcode)\s+push\b/i.test(cmdText)) {
        // Only a single explicit destination can be authorized against a single lease.
        const args = execution.arguments as { command?: unknown } | undefined
        const command = typeof args === 'string' ? String(args) : typeof args?.command === 'string' ? args.command : ''
        const push = /^(?:git|gitcode)\s+push\s+origin\s+(?:[\w./-]+:)?(?:refs\/heads\/)?([\w./-]+)$/.exec(command.trim())
        const nowMs = Date.now()
        const hasValidLease = push && opts.ticketId && !takenOver && this.stateStore.listActiveWriteLeases(repoKey).some(l =>
          !l.revoked && Date.parse(l.expiresAt) > nowMs && l.ticketId === opts.ticketId
          && l.targetRef.replace(/^refs\/heads\//, '') === push[1],
        )
        if (!hasValidLease) {
          return `Blocked by L-Sys WriteLease guard (strictWriteLeaseGuard=true): worker branch push requires an active non-revoked WriteLease on ${repoKey}.`
        }
      }
    }
    if (!decision.allowed && decision.reason) {
      const nowIso = new Date().toISOString()
      const id = `tg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      const traceMeta = {
        snapshotId: effectivePolicy.snapshot.snapshotId,
        evaluatedDomainHash: effectivePolicy.snapshot.domainsV2?.serviceEgress ?? effectivePolicy.snapshot.domains.egress,
        baselineCommitSha: effectivePolicy.snapshot.baselineCommitSha,
        gate: 'G3_EGRESS' as const,
        circuitTripped: false,
        reasonCode: decision.ruleId ?? 'L_SYS_TOOL_GUARD',
      }
      this.stateStore.appendTrace({
        id: `tr_${id}`,
        repoKey,
        trace: traceMeta,
        recordedAt: nowIso,
      })
      this.stateStore.appendIntercept({
        id: `ic_${id}`,
        repoKey,
        actionId: `${execution.name}:${id}`,
        kind: 'push_branch',
        reason: decision.ruleId === 'L_SYS_TAKEOVER_ACTIVE' ? 'TICKET_TAKEN_OVER_OR_LEASE_REVOKED' : 'L_SYS_VIOLATION',
        trace: traceMeta,
        recordedAt: nowIso,
      })
      this.stateStore.appendDecision({
        id: `dec_${id}`,
        repoKey,
        source: 'tool_guard',
        ...this.decisionBinding(),
        ...(opts?.ticketId ? { ticketId: opts.ticketId } : {}),
        trigger: `tool:${execution.name}`,
        actorLogin: opts?.sessionRole ?? 'agent',
        verdict: 'deny',
        allowed: false,
        reasonCode: decision.ruleId ?? 'L_SYS_TOOL_GUARD',
        summary: decision.reason,
        blockingGate: 'G0_TOOL_GUARD',
        gateChain: [{ gate: 'G0_TOOL_GUARD', passed: false, reasonCode: decision.ruleId ?? 'L_SYS_TOOL_GUARD', summary: decision.reason }],
        snapshotId: effectivePolicy.snapshot.snapshotId,
        recordedAt: nowIso,
      })
      return decision.reason
    }
    return undefined
  }

  /** A worker's ability to propose code never grants unrestricted host access. */
  resolveSessionPermissionPreset(role: 'orchestrator' | 'worker'): 'workspace-write' | 'danger-full-access' {
    return role === 'worker' ? 'workspace-write' : 'danger-full-access'
  }

  /**
   * P2: Confines a verification shell command using DSH `ctx.sandbox.confine()` when available,
   * always running the P0 monotonic tool guard first so L-Sys red-lines hold even without OS sandbox.
   */
  async confineSandboxCommand(
    argv: readonly string[],
    opts: { readonly workspaceRoot: string; readonly mode?: 'read-only' | 'workspace-write'; readonly signal?: AbortSignal },
  ): Promise<SandboxConfinementResult> {
    const commandText = argv.at(-1) ?? argv.join(' ')
    const guardRefusal = this.evaluateToolGuard(
      { name: 'bash', arguments: { command: commandText } },
      { sessionRole: 'sandbox' },
    )
    if (guardRefusal) {
      return {
        argv,
        enforcement: 'env-sanitized',
        denialSignatures: [],
        runnerFailureRules: [],
        blockedReason: guardRefusal,
      }
    }

    const sandbox = this.readOptionalService<{
      confine?: (
        argv: readonly string[],
        policy: { mode: 'read-only' | 'workspace-write'; workspaceRoot: string },
        signal?: AbortSignal,
      ) => Promise<{
        argv: string[]
        enforcement: 'full' | 'partial'
        denialSignatures: readonly string[]
        runnerFailureRules: readonly SandboxRunnerFailureRule[]
      }>
    }>('sandbox')

    if (typeof sandbox?.confine === 'function') {
      const confined = await sandbox.confine(
        argv,
        { mode: opts.mode ?? 'read-only', workspaceRoot: opts.workspaceRoot },
        opts.signal,
      )
      return {
        argv: confined.argv,
        enforcement: confined.enforcement,
        denialSignatures: confined.denialSignatures,
        runnerFailureRules: confined.runnerFailureRules,
      }
    }

    return {
      argv: [...argv],
      enforcement: 'env-sanitized',
      denialSignatures: [],
      runnerFailureRules: [],
    }
  }

  /**
   * P2: Classifies a failed confined command using DSH's two-stage stderr dialect:
   * runnerFailureRules first (infrastructure fault), then denialSignatures (sandbox worked), else reproduced.
   */
  classifySandboxFailure(
    exitCode: number,
    stderr: string,
    confinement: Pick<SandboxConfinementResult, 'denialSignatures' | 'runnerFailureRules'>,
  ): 'runner_failed' | 'sandbox_denied' | 'reproduced' {
    const rawLines = stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    for (const rule of confinement.runnerFailureRules) {
      if (rule.allowedExitCodes && rule.allowedExitCodes.length > 0 && !rule.allowedExitCodes.includes(exitCode)) {
        continue
      }
      const excluded = new Set((rule.informationalLines ?? []).map(line => line.trim().toLowerCase()))
      const remaining = rawLines.filter(line => !excluded.has(line.toLowerCase()))
      for (const line of remaining) {
        const lower = line.toLowerCase()
        if (rule.fatalSignatures.some(sig => sig && lower.includes(sig.toLowerCase()))) {
          return 'runner_failed'
        }
      }
    }
    const lowerStderr = stderr.toLowerCase()
    if (confinement.denialSignatures.some(sig => sig && lowerStderr.includes(sig.toLowerCase()))) {
      return 'sandbox_denied'
    }
    return 'reproduced'
  }

  /** P2: Builds the RBAC capability snapshot for a panel caller (local `owner` when `operatorLogin` omitted). */
  accessSnapshot(operatorLogin?: string, repoKey?: string): PolicyAccessSnapshot {
    const trimmed = operatorLogin?.trim()
    if (!trimmed || trimmed === 'owner') {
      return buildPanelAccessSnapshot({ principal: 'owner', isOwner: true })
    }
    const roleResolution = this.resolveActorRole({ login: trimmed, isHuman: true }, repoKey)
    return buildPanelAccessSnapshot({ principal: trimmed, isOwner: false, roleResolution })
  }

  /** P2: Fail-closed capability check for Policy Center management endpoints. */
  checkPanelAccess(capability: PolicyPanelCapability, operatorLogin?: string, repoKey?: string): PolicyAccessDecision {
    return evaluatePanelAccess(this.accessSnapshot(operatorLogin, repoKey), capability)
  }

  /** Compiles the live stage-ordered Governance Procedures (SOPs) from the active compiled policy and circuits. */
  listProcedures(): readonly GovernanceProcedure[] {
    const repoKey = this.currentRepoKey()
    const compiled = this.service.effectiveWithProvenance(repoKey).compiled
    return compileGovernanceProcedures(compiled, this.service.getCircuitBreaker().snapshot())
  }

  private decisionBinding(input?: DecisionTargetBinding): DecisionTargetBinding {
    const binding = input ?? this.decisionTargetStorage.getStore()
    return {
      ...(binding?.targetSource ? { targetSource: binding.targetSource } : {}),
      ...(binding?.targetRepo ? { targetRepo: binding.targetRepo } : {}),
      ...(binding?.targetKind ? { targetKind: binding.targetKind } : {}),
      ...(Number.isSafeInteger(binding?.targetNumber) && binding!.targetNumber! > 0 ? { targetNumber: binding!.targetNumber } : {}),
      ...(binding?.ticketId ? { ticketId: binding.ticketId } : {}),
    }
  }

  /**
   * Unified 5-gate Policy Decision Engine entrypoint (`G1 Ingress -> G_RBAC -> G2 Procedure -> G0 ToolGuard -> G3 Egress`).
   * Used by both SuperAgent runtime dispatchers and the Policy Center Decision Simulator; durably records every decision.
   */
  decide(
    request: PolicyDecisionRequest,
    opts?: DecisionTargetBinding & { readonly source?: 'runtime' | 'simulation'; readonly repoKey?: string; readonly targetLabel?: string },
  ): PolicyDecisionResult {
    const repoKey = opts?.repoKey?.trim() || this.currentRepoKey()
    const compiled = this.service.effectiveWithProvenance(repoKey).compiled
    const rawResult = evaluatePolicyDecision(compiled, { ...request, ...this.policyPaths(repoKey) }, this.service.getCircuitBreaker().snapshot())
    const isRuntime = (opts?.source ?? 'runtime') === 'runtime'
    const enforced = this.gate3Enforced || this.sourceMode === 'repo-strict' || this.hasEgressCeiling()
    const isObservePass = isRuntime
      && !enforced
      && (rawResult.verdict === 'record_shadow' || rawResult.verdict === 'hold_draft')
      && !rawResult.reasonCode.startsWith('CIRCUIT_')
    const isObserveCircuitShadowBlock = isRuntime
      && !enforced
      && rawResult.verdict === 'record_shadow'
      && rawResult.reasonCode.startsWith('CIRCUIT_')
    const contextParts = [
      ...(request.scenarioId ? [request.scenarioId] : []),
      ...(opts?.targetLabel ? [opts.targetLabel] : []),
    ]
    const contextPrefix = contextParts.length ? `[${contextParts.join(' · ')}] ` : ''
    const result: PolicyDecisionResult = isObservePass
      ? {
          ...rawResult,
          verdict: 'allow_auto',
          allowed: true,
          reasonCode: 'EGRESS_OBSERVE_ALLOWED',
          summary: `${contextPrefix}外发拦截未开启（观察模式放行），场景配置等级：${rawResult.effectiveEgressMode ?? 'shadow'}。`,
          gateChain: rawResult.gateChain.map(step => step.gate === 'G3_EGRESS'
            ? { ...step, passed: true, reasonCode: 'EGRESS_OBSERVE_ALLOWED', summary: `${contextPrefix}观察模式放行（场景配置：${rawResult.effectiveEgressMode ?? 'shadow'}）` }
            : step),
        }
      : isObserveCircuitShadowBlock
        ? {
            ...rawResult,
            allowed: false,
            summary: `${contextPrefix}${rawResult.summary}`,
          }
        : (contextPrefix && !rawResult.summary.startsWith(contextPrefix)
            ? { ...rawResult, summary: `${contextPrefix}${rawResult.summary}` }
            : rawResult)
    // Pre-dispatch runtime `hold_draft` is a scenario preview before the plugin knows whether it will emit a write
    // (e.g. `intake-dedup` returning `accept` creates zero draft). Real Gate ③ holds are durably logged by
    // `PolicyGatedForge.onDecision` with exact `draftId`, `actionKind`, and `plugin` when a draft is actually enqueued.
    const skipPreDispatchDraftNoise = isRuntime && result.verdict === 'hold_draft' && request.trigger !== 'command.mention'
    if (!skipPreDispatchDraftNoise) {
      const failedGate = result.gateChain.find(g => !g.passed)?.gate
      const id = `dec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      this.stateStore.appendDecision({
        id,
        repoKey,
        source: opts?.source ?? 'runtime',
        ...this.decisionBinding(opts),
        trigger: request.trigger,
        scenarioId: request.scenarioId,
        actorLogin: request.actorLogin,
        verdict: result.verdict,
        allowed: result.allowed,
        reasonCode: result.reasonCode,
        summary: result.summary,
        ...(result.effectiveRole ? { effectiveRole: result.effectiveRole } : {}),
        ...(result.effectiveEgressMode ? { effectiveEgressMode: result.effectiveEgressMode } : {}),
        ...(failedGate ? { blockingGate: failedGate } : {}),
        gateChain: result.gateChain,
        snapshotId: result.snapshotId,
        recordedAt: result.evaluatedAt,
      })
    }
    return result
  }

  /** Records a live Gate ① (`intake-guard`) block or quarantine event into the durable Policy Center decision ledger. */
  recordIngressDecision(input: DecisionTargetBinding & {
    readonly trigger: 'issue.opened' | 'pr.opened' | 'command.mention'
    readonly actorLogin: string
    readonly blocked: boolean
    readonly quarantine: boolean
    readonly reasonCode: string
    readonly summary: string
    readonly repoKey?: string
  }): void {
    const repoKey = this.currentRepoKey()
    const recordRepoKey = input.repoKey?.trim() || repoKey
    const compiled = this.service.effectiveWithProvenance(repoKey).compiled
    const nowIso = new Date().toISOString()
    const id = `ing_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    this.stateStore.appendDecision({
      id: `dec_${id}`,
      repoKey: recordRepoKey,
      source: 'runtime',
      ...this.decisionBinding(input),
      trigger: input.trigger,
      actorLogin: input.actorLogin || 'external',
      verdict: input.blocked ? (input.quarantine ? 'quarantine' : 'deny') : 'allow_auto',
      allowed: !input.blocked,
      reasonCode: input.reasonCode,
      summary: input.summary,
      ...(input.blocked ? { blockingGate: 'G1_INGRESS' } : {}),
      gateChain: [{
        gate: 'G1_INGRESS',
        passed: !input.blocked,
        reasonCode: input.reasonCode,
        summary: input.summary,
      }],
      snapshotId: compiled.snapshot.snapshotId,
      recordedAt: nowIso,
    })
  }

  private currentRepoKey(): string {
    const repo = this.getRepository().trim()
    return repo || 'default/repo'
  }

  /** All repository keys active inside this runtime (every mounted GitHub/GitCode repository treated equally). */
  /** A single policy key cannot safely select between two source platforms. */
  isAmbiguousRepository(repoKey: string): boolean {
    return this.boundRepoBindings().filter(b => b.repoKey.toLowerCase() === repoKey.trim().toLowerCase()).length > 1
  }

  activeRepoKeys(): readonly string[] {
    const keys = new Set<string>()
    for (const binding of this.boundRepoBindings()) {
      keys.add(binding.repoKey)
    }
    const primary = this.currentRepoKey()
    if (primary && (keys.size === 0 || primary !== 'default/repo')) keys.add(primary)
    return [...keys]
  }

  /** Lists all enabled GitHub/GitCode repositories bound to this project runtime with explicit platform tags. */
  boundRepoBindings(): readonly { readonly repoKey: string; readonly platform: ForgeSource }[] {
    const out: { repoKey: string; platform: ForgeSource }[] = []
    const seen = new Set<string>()
    const add = (platform: ForgeSource, raw?: string) => {
      const clean = raw?.trim()
      if (!clean || clean === 'default/repo') return
      const key = `${platform}:${clean.toLowerCase()}`
      if (seen.has(key)) return
      seen.add(key)
      out.push({ repoKey: clean, platform })
    }
    for (const [source, forge] of this.rawForgeBySource.entries()) {
      add(source, forge.repository)
    }
    const forges = this.getForges?.()
    if (forges) {
      for (const source of ['github', 'gitcode'] as const) {
        add(source, forges.get(source)?.repository)
      }
    }
    const settings = this.store.settings()
    if (settings.sources.github?.enabled !== false && typeof settings.sources.github?.config?.repository === 'string') {
      add('github', settings.sources.github.config.repository)
    }
    if (settings.sources.gitcode?.enabled !== false && typeof settings.sources.gitcode?.config?.repository === 'string') {
      add('gitcode', settings.sources.gitcode.config.repository)
    }
    return out
  }

  private primaryForge(): Forge | undefined {
    const forges = this.getForges?.()
    if (!forges) return undefined
    const settings = this.store.settings()
    const pref: ForgeSource = settings.executor.defaultForge === 'gitcode' ? 'gitcode' : 'github'
    return forges.get(pref) ?? forges.get(pref === 'github' ? 'gitcode' : 'github')
  }

  /** Resolves the Forge matching `repoKey` across all mounted hosts (`github` / `gitcode`), optionally falling back to `primaryForge()`. */
  private resolveForgeForRepo(repoKey?: string, fallbackToPrimary = true): Forge | undefined {
    const forges = this.getForges?.()
    if (!forges) return undefined
    const normalized = repoKey?.trim().toLowerCase()
    if (normalized) {
      for (const source of ['gitcode', 'github'] as const) {
        const candidate = forges.get(source)
        if (candidate?.repository.trim().toLowerCase() === normalized) {
          return candidate
        }
      }
    }
    return fallbackToPrimary ? this.primaryForge() : undefined
  }

  /** Collects safe repo-relative OWNERS/MAINTAINERS candidate paths (including custom & subdirectory paths from policy YAML). */
  private resolveOwnersCandidatePaths(): readonly string[] {
    const paths = new Set<string>(['OWNERS', 'MAINTAINERS'])
    const addCandidate = (raw?: string): void => {
      if (!raw) return
      const trimmed = raw.trim()
      if (!trimmed || /[:@]/.test(trimmed)) return
      if (isSafeRepoRelativePath(trimmed)) paths.add(trimmed)
    }
    const refreshCtx = this.refreshContextStorage.getStore()
    const yamlText = refreshCtx ? refreshCtx.fetchedYaml : this.service?.core.getRepoYaml(this.currentRepoKey())
    if (yamlText?.trim()) {
      try {
        const normalized = normalizePolicyInput(parsePolicyYaml(yamlText))
        for (const p of normalized.v1.admission?.owners_files ?? []) addCandidate(p)
        for (const p of normalized.v2.service?.rbac?.owners_files ?? []) addCandidate(p)
        addCandidate(normalized.v2.service?.rbac?.owners_file)
        addCandidate(normalized.v2.service?.rbac?.maintainers_file)
      } catch {
        // Invalid YAML is surfaced by SafePolicyCompiler without blocking baseline OWNERS discovery.
      }
    }
    const settings = this.store.settings()
    addCandidate(settings.policy.workflow.maintainersFile)
    addCandidate(settings.review.maintainersFile)
    addCandidate(settings.review.ownersFile)
    return [...paths]
  }

  /**
   * Loads centralized cross-repo SIG roster (`CANN/org-info.yaml` + `CANN/sigs/*\/sig-info.yaml`) via
   * `ForgeCommunityRosterLoader` (10-minute TTL + LKG) whenever `.community-workflow/policy.yaml` configures
   * `community_roster` pointing at a repository whitelisted by `L-Org allowed_roster_repos`.
   */
  private async loadSigRosterBundleForRefresh(req: {
    readonly force?: boolean
    readonly repoKey: string
    readonly targetBranch: string
    readonly baselineCommitSha: string
  }): Promise<SigRosterBundle | undefined> {
    const refreshCtx = this.refreshContextStorage.getStore()
    const yamlText = refreshCtx && this.service.core.getRepoSourceKind(req.repoKey) !== 'imported'
      ? refreshCtx.fetchedYaml : refreshCtx?.fetchedYaml ?? this.service.core.getRepoYaml(req.repoKey)
    let rosterCfg: {
      readonly enabled?: boolean
      readonly repo?: string
      readonly branch?: string
      readonly sigs_dir?: string
      readonly org_info_path?: string
      readonly sig_names?: readonly string[]
    } | undefined
    try {
      const normalized = normalizePolicyInput(yamlText ? parsePolicyYaml(yamlText) : undefined)
      rosterCfg = resolveCommunityRoster(this.service.core.getOrgBaseline(), normalized.v2.service?.rbac)
    } catch {
      return undefined
    }
    if (!rosterCfg || rosterCfg.enabled === false) return undefined

    const org = this.service.core.getOrgBaseline()
    const sourceRepo = (rosterCfg.repo ?? org.defaultRosterConfig.repo).trim()
    const allowedLower = new Set(org.allowedRosterRepos.map(r => r.toLowerCase()))
    if (!allowedLower.has(sourceRepo.toLowerCase())) {
      this.log(`policy-engine: skipping sig_roster load for non-whitelisted repo "${sourceRepo}"`)
      return undefined
    }

    const forge = this.resolveForgeForRepo(sourceRepo, false) ?? this.resolveForgeForRepo(req.repoKey)
    if (!forge) return undefined

    const branch = (rosterCfg.branch ?? org.defaultRosterConfig.branch ?? 'master').trim()
    const sigsDir = (rosterCfg.sigs_dir ?? org.defaultRosterConfig.sigsDir ?? 'CANN/sigs').trim()
    const orgInfoPath = (rosterCfg.org_info_path ?? org.defaultRosterConfig.orgInfoPath ?? 'CANN/org-info.yaml').trim()
    const filterSigDirs = rosterCfg.sig_names?.length ? [...rosterCfg.sig_names] : undefined
    const sameRepo = forge.repository.trim().toLowerCase() === sourceRepo.toLowerCase()

    const loaderKey = `${forge.source}:${sourceRepo}:${branch}:${sigsDir}:${orgInfoPath}:${(filterSigDirs ?? []).join(',')}`
    let loader = this.sigRosterLoaders.get(loaderKey)
    if (!loader) {
      const toGitRef = (shaOrSynthetic: string): string => {
        const isSynthetic = !shaOrSynthetic
          || shaOrSynthetic.startsWith('protected:')
          || shaOrSynthetic.startsWith('panel:')
          || shaOrSynthetic.startsWith('baseline:')
          || shaOrSynthetic.startsWith('sig-roster:')
        return isSynthetic ? branch : shaOrSynthetic
      }
      // Bound concurrent Forge reads during multi-SIG roster loading (e.g. 36 CANN SIG directories)
      // to avoid triggering GitCode/GitHub API 429 burst throttling under `Promise.all`.
      let activeReads = 0
      const readQueue: Array<() => void> = []
      const runBoundedRead = <T>(fn: () => Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
        const execute = async () => {
          activeReads += 1
          try {
            let lastErr: unknown
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                resolve(await fn())
                return
              } catch (err) {
                lastErr = err
                const msg = err instanceof Error ? err.message : String(err)
                const isRateLimit = /\b429\b|rate.?limit|too many requests/i.test(msg)
                if (!isRateLimit || attempt === 2) throw err
                await new Promise(w => setTimeout(w, 600 * (attempt + 1)))
              }
            }
            reject(lastErr)
          } catch (err) {
            reject(err)
          } finally {
            activeReads -= 1
            readQueue.shift()?.()
          }
        }
        if (activeReads < 4) void execute()
        else readQueue.push(() => { void execute() })
      })
      const communityPort: ForgeDirectoryReadPort = {
        repository: sourceRepo,
        readFile: async (path, ref, signal) => {
          const gitRef = toGitRef(ref ?? '')
          const targetPath = sameRepo ? path : `${sourceRepo}:${path}@${gitRef}`
          return runBoundedRead(() => forge.readFile(targetPath, sameRepo ? gitRef : undefined, signal))
        },
        listDirectory: async (path, ref, signal) => {
          const gitRef = toGitRef(ref ?? '')
          const targetPath = sameRepo ? path : `${sourceRepo}:${path}@${gitRef}`
          return runBoundedRead(() => forge.listDirectory(targetPath, sameRepo ? gitRef : undefined, signal))
        },
      }
      loader = new ForgeCommunityRosterLoader(communityPort, {
        branch,
        sigsDir,
        orgInfoPath,
        ...(filterSigDirs ? { filterSigDirs } : {}),
      })
      this.sigRosterLoaders.set(loaderKey, loader)
    }

    const rosterSha = req.baselineCommitSha.startsWith('protected:')
      ? `sig-roster:${branch}`
      : req.baselineCommitSha
    return loader.loadCurrentBundle(rosterSha, req.force)
  }

  private toLegacySettingsLike(settings: Settings, key = this.currentRepoKey()): Parameters<typeof fromSaSettingsV2>[0] {
    const mappedSources: Record<string, {
      readonly bots?: readonly { readonly id: string }[]
      readonly fallback?: readonly { readonly id: string }[]
      readonly admins?: readonly { readonly id: string }[]
      readonly maintainers?: readonly { readonly id: string }[]
    }> = {}
    const bindings = this.boundRepoBindings()
    const selected = bindings.filter(b => b.repoKey.toLowerCase() === key.toLowerCase()).map(b => b.platform)
    for (const [srcId, srcPolicy] of Object.entries(settings.policy.sources)) {
      if (bindings.length && !selected.some(id => id === srcId)) continue
      const rec = srcPolicy as Record<string, unknown>
      const bots = Array.isArray(rec.bots) ? rec.bots.filter((x): x is { id: string } => typeof (x as { id?: unknown })?.id === 'string') : []
      const fallback = Array.isArray(rec.fallback) ? rec.fallback.filter((x): x is { id: string } => typeof (x as { id?: unknown })?.id === 'string') : []
      const allowed = Array.isArray(srcPolicy.allowed) ? srcPolicy.allowed : []
      mappedSources[srcId] = {
        bots,
        fallback,
        admins: allowed.map(a => ({ id: a.id })),
        ...(fallback.length > 0 ? { maintainers: fallback } : {}),
      }
    }

    return {
      sources: bindings.length ? Object.fromEntries(Object.entries(settings.sources).filter(([source]) =>
        selected.some(platform => platform === source))) : settings.sources,
      eval: {
        mode: settings.eval.mode,
        timeoutMs: settings.eval.timeoutSeconds * 1000,
      },
      policy: {
        paused: settings.paused,
        sources: mappedSources,
        workflow: {
          roster: settings.policy.workflow.roster,
          maintainersFile: settings.policy.workflow.maintainersFile,
          prByPath: settings.policy.workflow.prByPath,
          fallbackToRoot: settings.policy.workflow.fallbackToRoot,
          requireCiForMerge: settings.policy.workflow.requireCiForMerge,
        },
      },
      guard: {
        enabled: settings.guard.enabled,
        trustRoster: settings.guard.trustRoster,
        burstLimitPerTenMin: settings.guard.burstLimitPerTenMin,
        quarantineLabel: settings.guard.quarantineLabel,
        trustedAuthors: settings.guard.trustedLogins,
      },
      dedup: {
        enabled: settings.dedup.enabled,
      },
      autoResponder: {
        enabled: settings.autoResponder.enabled,
        verifyValidity: settings.autoResponder.verifyValidity,
        sourceAttribution: settings.autoResponder.sourceAttribution,
      },
      issueCheck: {
        enabled: settings.issueCheck.enabled,
      },
      triageLabel: {
        enabled: settings.triageLabel.enabled,
      },
      prCheck: {
        enabled: settings.prCheck.enabled,
        conflictWarning: settings.prCheck.conflictWarning,
        requireLinkedIssue: settings.prCheck.requireIssueRef,
      },
      ciDoctor: {
        enabled: settings.ciDoctor.enabled,
      },
      stale: {
        enabled: settings.stale.enabled,
        daysBeforeStale: settings.stale.issueWarnDays,
        daysBeforeClose: settings.stale.issueCloseDays,
        staleLabel: settings.stale.staleLabel,
        exemptLabels: settings.stale.exemptLabels,
      },
      review: {
        enabled: settings.review.agents.some(a => a.enabled),
        roster: settings.review.ownership,
      },
    }
  }

  private updateHealth(detail: string): void {
    const compiled = this.getCompiled()
    const circuits = this.service.getCircuitBreaker().snapshot().size
    const warnCount = compiled.warnings.length
    const suffix = circuits > 0 ? ` · ${circuits} circuit(s) tripped` : warnCount > 0 ? ` · ${warnCount} warning(s)` : ''
    this.health?.set({ state: 'ready', detail: `${detail}${suffix}`, at: new Date().toISOString() })
  }

  // ==========================================================================
  // P1 / P2 / P4 Delegates
  // ==========================================================================

  getCompiled(repoKey?: string): CompiledPolicy {
    return this.service.getCompiled(repoKey?.trim() || this.currentRepoKey())
  }

  getSnapshot(repoKey?: string): PolicySnapshot {
    return this.service.getSnapshot(repoKey?.trim() || this.currentRepoKey())
  }

  /** Legacy installations did not enforce the synthesized window and queue defaults. */
  configuredGuardLimits(repoKey: string) {
    const compiled = this.getCompiled(repoKey)
    const org = this.service.core.getOrgBaseline().defaultService?.ingress?.guard
    const guard = compiled.service.ingress.guard
    return {
      duplicateWindowMinutes: compiled.provenance['service.ingress.guard.duplicate_window_minutes'] === 'l-repo-yaml'
        ? guard.duplicateWindowMinutes : org?.duplicateWindowMinutes,
      maxPendingNonMaintainer: compiled.provenance['service.ingress.guard.max_pending_non_maintainer'] === 'l-repo-yaml'
        ? guard.maxPendingNonMaintainer : org?.maxPendingNonMaintainer,
    }
  }

  /** Only an explicit YAML cell can tighten the legacy Source admission matrix. */
  sourceAdmissionOff(source: string, cell: import('../admission.ts').AdmissionCell): boolean {
    const key = this.boundRepoBindings().find(binding => binding.platform === source)?.repoKey
    return this.serviceRules(key).ingress.sourceAdmission.offCells?.includes(cell) ?? false
  }

  serviceRules(repoKey?: string): CompiledServiceRules {
    return this.service.getServiceRules(repoKey?.trim() || this.currentRepoKey())
  }

  businessRules(repoKey?: string): CompiledBusinessRules {
    return this.service.getBusinessRules(repoKey?.trim() || this.currentRepoKey())
  }

  /** Re-check local review and live PR labels even when approving a delayed merge draft. */
  checkMergeReadiness(forge: Forge, number: number, item: ForgeItem): string | undefined {
    const failedLabel = this.store.settings().prCheck.failedLabel
    if (this.businessRules(forge.repository).prCheck.enabled && item.labels.some(label => label.name.toLowerCase() === failedLabel.toLowerCase())) {
      return 'PR 前置规范检查未通过，暂不合入。'
    }
    const key = forge.source === 'gitcode' ? KV.gitcode.reviewStatus(String(number)) : KV.review.status(String(number))
    const status = this.store.get(key)
    if (status?.state === 'running' && (!status.head || status.head === item.head?.sha)) {
      return '多专家代码评审仍在运行中，请等待评审完成后再发起合入。'
    }
    return undefined
  }

  resolveActorRole(input: ActorRoleInput, repoKey?: string): ActorRoleResolution {
    return this.service.resolveActorRole(input, repoKey?.trim() || this.currentRepoKey())
  }

  authorizeAction(
    input: ActionAuthInput,
    opts?: DecisionTargetBinding & { readonly source?: 'rbac' | 'simulation'; readonly repoKey?: string; readonly targetLabel?: string },
  ): ActionAuthDecision {
    const repoKey = opts?.repoKey?.trim() || this.currentRepoKey()
    const decision = this.service.authorizeAction(input, repoKey)
    const nowIso = new Date().toISOString()
    const id = `rbac_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const compiled = this.service.effectiveWithProvenance(repoKey).compiled
    const targetPrefix = opts?.targetLabel ? `[${opts.targetLabel}] ` : ''
    const actorTag = input.actor.login ? `@${input.actor.login} ` : ''
    const summary = decision.allowed
      ? `${targetPrefix}${actorTag}(${decision.role}) 允许执行 ${input.action}`
      : `${targetPrefix}${actorTag}(${decision.role}) 无权执行 ${input.action}`
    this.stateStore.appendDecision({
      id: `dec_${id}`,
      repoKey,
      source: opts?.source ?? 'rbac',
      ...this.decisionBinding(opts),
      trigger: `action:${input.action}`,
      actorLogin: input.actor.login || 'unknown',
      verdict: decision.allowed ? 'allow_auto' : 'deny',
      allowed: decision.allowed,
      reasonCode: decision.reasonCode ?? (decision.allowed ? 'RBAC_ALLOWED' : 'RBAC_DENIED'),
      summary,
      effectiveRole: decision.role,
      ...(decision.allowed ? {} : { blockingGate: 'G_RBAC' }),
      gateChain: [{ gate: 'G_RBAC', passed: decision.allowed, reasonCode: decision.reasonCode ?? (decision.allowed ? 'RBAC_ALLOWED' : 'RBAC_DENIED'), summary }],
      snapshotId: compiled.snapshot.snapshotId,
      recordedAt: nowIso,
    })
    return decision
  }

  evaluateIngress(input: IngressEventInput, repoKey?: string): IngressDecision {
    return this.service.evaluateIngress(input, repoKey?.trim() || this.currentRepoKey())
  }

  resolveRoster(input: RosterResolutionInput, repoKey?: string): RosterResolutionResult {
    return this.service.resolveRoster(input, repoKey?.trim() || this.currentRepoKey())
  }

  resolveExecutionPlan(manifests: ReadonlyMap<string, PluginManifest>, input: ExecutionPlanInput, repoKey?: string): ExecutionPlan {
    const repo = repoKey?.trim() || this.currentRepoKey()
    const enabled = this.getFeatureFlags().thirdPartySlotManifestLoader
    const overrides = Object.values(this.getCompiled(repo).orchestration.slotPlugins ?? {})
    const available = enabled || !overrides.length ? manifests : new Map([...manifests].filter(([, m]) =>
      !overrides.some(slot => slot.pluginId === m.pluginId && slot.slotId === m.slotId)))
    return this.service.resolveExecutionPlan(available, { ...input, enableSlotOverrides: enabled }, repo)
  }

  onPolicyChanged(listener: (event: PolicyChangeEvent) => void): () => void {
    return this.service.onPolicyChanged(listener)
  }

  private persistPanelOverlay(patch: Readonly<Record<string, unknown>>): void {
    const merged = deepMergeOverlay(
      this.panelOverlayRaw as unknown as Record<string, unknown>,
      patch,
    )
    merged.version = 2
    this.panelOverlayRaw = merged as unknown as PolicyV2Input
    this.store.set(KV.policyEngine.panelOverlayYaml, stringifyYaml(merged))
  }

  /** Synchronizes latest `Store.settings()` into `PolicyEngineCore` whenever panel/tool settings are saved, preserving Policy-Engine-native overlay fields (e.g. 9-scenario egress, rbac.maintainers). */
  syncFromSettings(settings: Settings): void {
    if (this.sourceMode === 'repo-strict') return
    const v2 = fromSaSettingsV2(this.toLegacySettingsLike(settings))
    // Preserve Policy-Engine-native fields not modeled in legacy Settings (egress scenarios/attention, rbac.maintainers, review.max_files, dedup.similarity_threshold).
    const existing = this.panelOverlayRaw
    const patch: Record<string, unknown> = {}
    if (v2.service) {
      const mergedMaintainers = [
        ...new Set([
          ...(existing.service?.rbac?.maintainers ?? []),
          ...(v2.service.rbac?.maintainers ?? []),
        ]),
      ]
      patch.service = {
        ...v2.service,
        ...(mergedMaintainers.length > 0 ? { rbac: { ...v2.service.rbac, maintainers: mergedMaintainers } } : {}),
        ...(existing.service?.egress ? { egress: existing.service.egress } : {}),
      }
    }
    if (v2.business) {
      patch.business = {
        ...v2.business,
        ...(existing.business?.review?.max_files !== undefined
          ? { review: { ...v2.business.review, max_files: existing.business.review.max_files } }
          : {}),
        ...(existing.business?.dedup?.similarity_threshold !== undefined
          ? { dedup: { ...v2.business.dedup, similarity_threshold: existing.business.dedup.similarity_threshold } }
          : {}),
      }
    }
    const mergedNext = deepMergeOverlay(
      this.panelOverlayRaw as unknown as Record<string, unknown>,
      patch,
    )
    mergedNext.version = 2
    const nextOverlayYaml = stringifyYaml(mergedNext)
    const prevOverlayYaml = this.store.get(KV.policyEngine.panelOverlayYaml) ?? stringifyYaml(this.panelOverlayRaw)
    if (nextOverlayYaml === prevOverlayYaml && this.activeRepoKeys().length === 1) return

    const targetKeys = this.activeRepoKeys()
    let anyOk = false
    for (const rk of targetKeys) {
      const res = this.service.applyPanelPatch({
        repoKey: rk,
        patch: rk === this.currentRepoKey() ? patch : {
          ...patch, service: fromSaSettingsV2(this.toLegacySettingsLike(settings, rk)).service,
        },
        operatorLogin: 'settings-sync',
      })
      if (res.ok) anyOk = true
    }
    if (anyOk) {
      this.panelOverlayRaw = mergedNext as unknown as PolicyV2Input
      this.store.set(KV.policyEngine.panelOverlayYaml, nextOverlayYaml)
      this.bumpRevision()
    }
  }

  // ==========================================================================
  // P3 — Explicit Mandate Scope & Gate ③ Forge Decorator + Draft Approval
  // ==========================================================================

  /**
   * Resolves an authorized actor login for policy-governed automated high-risk writes
   * (e.g. high-confidence dedup auto-close, flood auto-close, PR-merge linked-issue auto-close).
   * Supports v2 policies where static `rbac.admins`/`rbac.maintainers` are empty and roles come
   * from `OWNERS` or `community_roster` (`sigRoster`).
   */
  resolveAutomatedPolicyActor(repoKey?: string, fallbackLogin?: string): string {
    const key = repoKey?.trim() || this.currentRepoKey()
    const compiled = this.getCompiled(key)
    const candidates: string[] = [
      ...compiled.service.rbac.admins,
      ...compiled.service.rbac.maintainers,
      ...(fallbackLogin ? [fallbackLogin] : []),
      ...(compiled.admission.sigRoster?.maintainers ?? []),
      ...(compiled.admission.ownersMap.get('') ?? []),
      ...(compiled.admission.sigRoster?.committers ?? []),
    ]
    for (const owners of compiled.admission.ownersMap.values()) {
      for (const owner of owners) candidates.push(owner)
    }
    const seen = new Set<string>()
    for (const raw of candidates) {
      const login = raw?.trim()
      if (!login || seen.has(login)) continue
      seen.add(login)
      const { role } = this.resolveActorRole({ login, isHuman: true }, key)
      if (role === 'admin' || role === 'maintainer' || role === 'committer') {
        return login
      }
    }
    return fallbackLogin?.trim() || compiled.service.rbac.admins[0] || compiled.service.rbac.maintainers[0] || 'system-policy'
  }

  /** Runs an explicit human-command or policy-authorized auto workflow action inside a Gate ③ explicit mandate scope. */
  withExplicitMandate<T>(
    actorLogin: string,
    opts: { readonly ticketId?: string; readonly targetNumber?: number; readonly isPull?: boolean; readonly changedPaths?: readonly string[]; readonly authorSelfService?: boolean; readonly scenarioId?: ScenarioId; readonly forceScenarioAuto?: boolean; readonly repoKey?: string },
    fn: () => Promise<T>,
  ): Promise<T> {
    const compiled = this.getCompiled(opts.repoKey)
    const mandate: GoalMandateDraft = {
      actorLogin,
      strength: 'explicit',
      allowedActions: [
        'read_analyze',
        'post_comment',
        'sync_check_status',
        'manage_labels_assignees',
        'propose_patch_only',
        'write_protected_or_bot_branch',
      ],
      pinnedSnapshot: compiled.snapshot,
    }
    const scope: EgressExecutionScope = {
      mandate,
      ...(opts.ticketId ? { ticketId: opts.ticketId } : {}),
      ...(opts.changedPaths ? { changedPaths: opts.changedPaths } : {}),
      ...(opts.scenarioId ? { scenarioId: opts.scenarioId } : {}),
    }
    return this.scopeStorage.run({
      scope,
      ...(opts.authorSelfService ? { authorSelfService: { number: opts.targetNumber, isPull: opts.isPull } } : {}),
      ...(opts.forceScenarioAuto && opts.scenarioId ? { forceScenarioAuto: opts.scenarioId } : {}),
    }, fn)
  }

  getMaintainerPendingCounts(repoKey = this.currentRepoKey()): Record<string, number> {
    const counts: Record<string, number> = Object.create(null)
    for (const draft of this.stateStore.listDrafts({ repoKey, status: 'pending' })) {
      for (const login of new Set(draft.routedMaintainers ?? [])) counts[login] = (counts[login] ?? 0) + 1
    }
    return counts
  }

  /**
   * Keeps one live delegate per Forge so in-flight tasks observe new ceilings, circuits and takeovers.
   * Persists held drafts, shadow records, and intercepts into `SqlitePolicyStateStore` cleanly.
   */
  wrapForge(forge: Forge): Forge {
    this.rawForgeBySource.set(forge.source, forge)
    const cached = this.gatedForgeCache.get(forge)
    if (cached) return cached as unknown as Forge

    const repoKey = forge.repository || this.currentRepoKey()
    const bridge = this
    const gated = new PolicyGatedForge(forge, {
      getCompiledPolicy: () => {
        const compiled = this.getCompiled(repoKey)
        const forceAutoScenario = bridge.scopeStorage.getStore()?.forceScenarioAuto
        if (this.gate3Enforced || this.sourceMode === 'repo-strict' || this.hasEgressCeiling()) {
          if (forceAutoScenario && !this.hasEgressCeiling()) {
            const currentMode = compiled.service.egress.scenarios[forceAutoScenario]
            const circuits = this.service.getCircuitBreaker().snapshot()
            if (currentMode === 'draft' && !circuits.has(`scenario:${forceAutoScenario}`)) {
              const scenarios = { ...compiled.service.egress.scenarios, [forceAutoScenario]: 'auto' as const }
              return {
                ...compiled,
                service: { ...compiled.service, egress: { ...compiled.service.egress, scenarios } },
                egress: { ...compiled.egress, scenarios },
              }
            }
          }
          return compiled
        }
        // In observe mode with active circuit breakers or human takeovers, enforce ONLY tripped scenarios
        // and takeover freezes at Gate ③; un-tripped scenarios pass through as 'auto' so unrelated plugins continue normally.
        const circuits = this.service.getCircuitBreaker().snapshot()
        const scenarios = { ...compiled.service.egress.scenarios }
        for (const key of Object.keys(scenarios) as ScenarioId[]) {
          if (!circuits.has(`scenario:${key}`)) {
            scenarios[key] = 'auto'
          }
        }
        return {
          ...compiled,
          service: { ...compiled.service, egress: { ...compiled.service.egress, scenarios } },
          egress: { ...compiled.egress, scenarios },
        }
      },
      circuitBreaker: this.service.getCircuitBreaker(),
      verifyLiveActorPermission: async (actorLogin, highRiskWrite, target) => {
        const now = new Date().toISOString()
        if (!highRiskWrite && (actorLogin === 'agent:proactive' || actorLogin === 'dsh-proactive-agent' || (Boolean(forge.login) && actorLogin === forge.login))) {
          return { stillAuthorized: true, checkedAt: now, freshnessTtlMs: 0 }
        }
        const blocked = this.serviceRules(repoKey).ingress.guard.blockedAuthors
        if (blocked.some(b => b.toLowerCase() === actorLogin.toLowerCase())) {
          return { stillAuthorized: false, checkedAt: now, freshnessTtlMs: 0 }
        }
        if (!highRiskWrite) {
          return { stillAuthorized: true, checkedAt: now, freshnessTtlMs: 0 }
        }
        if (this.sourceMode === 'repo-strict' && this.isAmbiguousRepository(repoKey)) {
          return { stillAuthorized: false, checkedAt: now, freshnessTtlMs: 0 }
        }
        const self = bridge.scopeStorage.getStore()?.authorSelfService
        const checkLive = this.getFeatureFlags().livePlatformPermissionCheck
        let stillAuthorized = false
        if (self) {
          // Self-service closes are authorized by live authorship, never by a repository write grant.
          const closeOp = self.isPull ? 'closePull' : 'closeIssue'
          const matches = self.number !== undefined && self.number === target.number
            && !!self.isPull === !!target.isPull && target.op === closeOp
          if (matches && checkLive) {
            const item = await forge.load(self.number!, !!self.isPull).catch(() => undefined)
            stillAuthorized = item?.number === self.number && item?.user.login === actorLogin
          } else stillAuthorized = matches
        } else {
          const { role } = this.resolveActorRole({ login: actorLogin, isHuman: true }, repoKey)
          const permitted = role === 'admin' || role === 'maintainer' || role === 'committer'
          stillAuthorized = permitted && (!checkLive || await this.hasLiveWritePermission(forge, actorLogin))
        }
        return { stillAuthorized, checkedAt: new Date().toISOString(), freshnessTtlMs: 0 }
      },
      getAuthorizedRepoCollaborators: () => {
        const compiled = this.getCompiled(repoKey)
        const collabs = new Set<string>()
        for (const login of [
          ...compiled.service.rbac.admins,
          ...compiled.service.rbac.maintainers,
          ...(compiled.admission.sigRoster?.maintainers ?? []),
          ...(compiled.admission.sigRoster?.committers ?? []),
          ...[...compiled.admission.ownersMap.values()].flat(),
        ]) {
          if (login) {
            collabs.add(login)
            collabs.add(login.toLowerCase())
          }
        }
        return collabs.size > 0 ? collabs : undefined
      },
      isTicketFrozenOrTakenOver: (ticketId, targetNumber, isPull) =>
        this.isTicketOrTargetTakenOver(
          ticketId,
          targetNumber,
          isPull,
          repoKey,
          forge.source === 'github' || forge.source === 'gitcode' ? forge.source : undefined,
        ),
      isWriteLeaseValid: (leaseId) => {
        const lease = this.stateStore.getWriteLease(leaseId)
        if (!lease || lease.revoked) return false
        return Date.parse(lease.expiresAt) > Date.now()
      },
      areAdoptedDecisionsCurrent: (adopted) => {
        if (adopted.length === 0) return true
        const confirmedById = new Map(this.stateStore.listConfirmedDecisions(repoKey, 500).map(d => [d.decisionId, d]))
        const invalidatedEdges = this.stateStore.listAdoptionEdges({ repoKey, status: 'invalidated', limit: 500 })
        for (const ref of adopted) {
          const latest = confirmedById.get(ref.decisionId)
          if (latest && latest.revision > ref.revision) return false
          if (invalidatedEdges.some(edge => edge.decisionId === ref.decisionId && edge.decisionRevision === ref.revision)) {
            return false
          }
        }
        return true
      },
      getMaintainerPendingCounts: () => this.getMaintainerPendingCounts(repoKey),
      getPolicyDiffsSinceSnapshot: (snapshotId) => {
        const matched = this.listRetroactiveDiffs(50, repoKey).filter(r => r.fromSnapshotId === snapshotId)
        return matched.length > 0 ? matched.flatMap(r => [...r.diffs]) : undefined
      },
      isCommentSupersededOnFreshReread: ({ latestComments, proposedBody }) => {
        const normalizedProposed = proposedBody.trim()
        if (!normalizedProposed || latestComments.length === 0) return false
        const markerMatch = /<!--\s*dsh-superagent-[a-z0-9:_-]+\s*-->/i.exec(normalizedProposed)
        const marker = markerMatch?.[0]
        const compiled = this.getCompiled(repoKey)
        const trustedBots = new Set([...compiled.admission.trustedBots].map(b => b.toLowerCase()))
        const selfLogin = forge.login?.toLowerCase()
        for (const existing of latestComments) {
          const existingBody = (existing.text ?? '').trim()
          if (!existingBody) continue
          // Exact duplicate body already posted on thread -> suppress duplicate spam
          if (existingBody === normalizedProposed) return true
          // Another trusted community bot (not self) already posted the same governance marker
          const author = existing.actor?.toLowerCase()
          if (marker && author && author !== selfLogin && trustedBots.has(author) && existingBody.includes(marker)) {
            return true
          }
        }
        return false
      },
      throwOnIntercept: false,
      onDecision: (decision, kind) => {
        const receipt = writeReceipt.getStore()
        if (receipt && decision.verdict !== 'send_auto') receipt.permitted = false
        const nowIso = new Date().toISOString()
        const id = `ev_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
        this.stateStore.appendTrace({ id: `tr_${id}`, repoKey, trace: decision.trace, recordedAt: nowIso })
        const nowMs = Date.now()
        let eventContext: { scenarioId?: string; actionKind?: string; draftId?: string; plugin?: string } = { actionKind: kind, ...this.decisionActionStorage.getStore() }
        const recordRecentEgress = (state: RelayEgressState, targetNum?: number, isPullFlag?: boolean): void => {
          eventContext = { ...eventContext, ...(state.scenarioId ? { scenarioId: state.scenarioId } : {}), ...(state.draftId ? { draftId: state.draftId } : {}) }
          if (!targetNum) return
          const place = isPullFlag ? 'pull' : 'issue'
          const entry = { ...state, at: nowMs }
          if (state.scenarioId) {
            this.recentEgress.set(`${forge.source}:${place}:${targetNum}:${state.scenarioId}`, entry)
          }
          this.recentEgress.set(`${forge.source}:${place}:${targetNum}`, entry)
          if (this.recentEgress.size > 400) {
            const oldest = this.recentEgress.keys().next().value
            if (oldest !== undefined) this.recentEgress.delete(oldest)
          }
        }
        if (decision.verdict === 'record_shadow') {
          const last = gated.shadowLedger.at(-1)
          this.stateStore.appendShadow({
            id: `sh_${id}`,
            repoKey,
            actionId: last?.actionId ?? id,
            kind,
            scenarioId: last?.scenarioId,
            trace: decision.trace,
            recordedAt: nowIso,
          })
          recordRecentEgress({
            deliveryState: 'shadow_only',
            ...(last?.scenarioId ? { scenarioId: last.scenarioId } : {}),
            actionKind: kind,
          }, last?.targetNumber, last?.isPull)
        } else if (decision.verdict === 'hold_draft') {
          const last = gated.draftQueue.at(-1)
          const rawTarget = last?.targetNumber ?? last?.payload?.number
          const coercedTarget = typeof rawTarget === 'number'
            ? rawTarget
            : (typeof rawTarget === 'string' && /^\d+$/.test(rawTarget.trim()) ? Number(rawTarget.trim()) : undefined)
          const newOp = typeof last?.payload?.op === 'string' ? last.payload.op : undefined
          // Supersede any stale pending draft for the exact same target + scenario + op/kind
          // (e.g., contributor edited Issue to fix check or pushed a new PR commit for re-review).
          if (coercedTarget !== undefined && last?.scenarioId) {
            const stalePending = this.stateStore.listDrafts({ repoKey, status: 'pending', limit: 200 })
            for (const old of stalePending) {
              const oldTarget = typeof old.payload?.targetNumber === 'number' ? old.payload.targetNumber : undefined
              const oldPull = Boolean(old.payload?.isPull)
              const oldSource = typeof old.payload?.source === 'string' ? old.payload.source : undefined
              const oldOp = typeof old.payload?.op === 'string' ? old.payload.op : undefined
              if (
                oldTarget === coercedTarget
                && oldPull === Boolean(last.isPull)
                && old.scenarioId === last.scenarioId
                && (!oldSource || oldSource === forge.source)
                && ((newOp && oldOp) ? oldOp === newOp : old.kind === kind)
              ) {
                this.stateStore.updateDraftStatus(old.draftId, 'rejected', 'system:superseded')
                this.pruneResolvedDraftFromCaches(old.draftId)
              }
            }
          }
          const draftId = `draft_${id}_${last?.actionId ?? '0'}`
          // Merge PolicyV2 `service.rbac.maintainers` into `routedMaintainers` so repo maintainers always receive
          // drafts in their personal `assigned_to_me` bucket even when repo MAINTAINERS only lists an admin.
          const rbacMaintainers = this.getCompiled(repoKey).service?.rbac?.maintainers ?? []
          const pending = this.getMaintainerPendingCounts(repoKey)
          const limit = this.getCompiled(repoKey).egress.attention.maxPendingPerMaintainer
          const mergedRouted = [...new Set([...(decision.routedMaintainers ?? []),
            ...rbacMaintainers.filter(login => (pending[login] ?? 0) < limit)].filter(Boolean))]
          this.stateStore.enqueueDraft({
            draftId,
            repoKey,
            actionId: last?.actionId ?? id,
            kind,
            scenarioId: last?.scenarioId,
            routedMaintainers: mergedRouted,
            coReviewers: decision.coReviewers,
            payload: {
              ...(last?.payload ?? {}),
              ...(eventContext.plugin ? { plugin: eventContext.plugin } : {}),
              ...(eventContext.actionKind ? { actionKind: eventContext.actionKind } : {}),
              ...(coercedTarget !== undefined ? { targetNumber: coercedTarget } : {}),
              ...(last?.isPull !== undefined ? { isPull: last.isPull } : {}),
              source: forge.source,
            },
            status: 'pending',
            createdAt: nowIso,
          })
          // Gate ③ entries are frozen. Replace this entry only after persistence
          // succeeds, keeping the local counter solely as diagnostic metadata in SQLite.
          if (last) {
            gated.draftQueue[gated.draftQueue.length - 1] = Object.freeze({
              ...last,
              actionId: draftId,
              routedMaintainers: mergedRouted,
              payload: { ...last.payload, __draftId: draftId },
            })
          }
          recordRecentEgress({
            deliveryState: 'pending_review_draft',
            draftId,
            ...(last?.scenarioId ? { scenarioId: last.scenarioId } : {}),
            actionKind: kind,
            routedMaintainers: mergedRouted,
          }, coercedTarget, last?.isPull)
        } else if (decision.verdict === 'intercept_recheck') {
          const last = gated.interceptLedger.at(-1)
          this.stateStore.appendIntercept({
            id: `ic_${id}`,
            repoKey,
            actionId: last?.actionId ?? id,
            kind,
            reason: decision.interceptReason,
            trace: decision.trace,
            recordedAt: nowIso,
          })
          recordRecentEgress({
            deliveryState: 'intercepted',
            actionKind: kind,
            ...(decision.interceptReason ? { reason: decision.interceptReason } : {}),
          }, last?.targetNumber, last?.isPull)
        } else if (decision.verdict === 'send_auto' || decision.verdict === 'drop_off') {
          const binding = this.decisionBinding()
          const targetNum = binding.targetNumber
          const isPullFlag = binding.targetKind === 'pr'
          const scenarioFromTrace = decision.trace.ruleOrScenarioId as ScenarioId | undefined
          if (decision.verdict === 'send_auto') {
            recordRecentEgress({
              deliveryState: 'executed',
              ...(scenarioFromTrace ? { scenarioId: scenarioFromTrace } : {}),
              actionKind: kind,
            }, targetNum, isPullFlag)
          } else {
            recordRecentEgress({
              deliveryState: 'intercepted',
              reason: 'SCENARIO_OFF',
              ...(scenarioFromTrace ? { scenarioId: scenarioFromTrace } : {}),
              actionKind: kind,
            }, targetNum, isPullFlag)
          }
        }
        const mappedVerdict = decision.verdict === 'send_auto'
          ? 'allow_auto'
          : decision.verdict === 'hold_draft'
            ? 'hold_draft'
            : decision.verdict === 'record_shadow'
              ? 'record_shadow'
              : 'deny'
        const interceptReason = decision.verdict === 'intercept_recheck' ? decision.interceptReason : undefined
        const reasonCode = interceptReason ?? decision.trace.reasonCode ?? mappedVerdict.toUpperCase()
        this.stateStore.appendDecision({
          id: `dec_${id}`,
          repoKey,
          source: 'egress',
          ...this.decisionBinding(),
          ...eventContext,
          effectiveEgressMode: mappedVerdict === 'record_shadow' ? 'shadow' : mappedVerdict === 'hold_draft' ? 'draft' : mappedVerdict === 'allow_auto' ? 'auto' : 'off',
          trigger: `egress:${kind}`,
          actorLogin: this.scopeStorage.getStore()?.scope.mandate?.actorLogin || forge.login || 'agent',
          verdict: mappedVerdict,
          allowed: mappedVerdict === 'allow_auto',
          reasonCode,
          summary: mappedVerdict === 'allow_auto'
            ? `外发动作 ${kind} 通过门禁放行`
            : mappedVerdict === 'hold_draft'
              ? `外发动作 ${kind} 进入人工草稿队列`
              : mappedVerdict === 'record_shadow'
                ? `外发动作 ${kind} 仅影子记录`
                : `外发动作 ${kind} 被拦截 (${reasonCode})`,
          ...(mappedVerdict === 'allow_auto' ? {} : { blockingGate: 'G3_EGRESS' }),
          gateChain: [{
            gate: 'G3_EGRESS',
            passed: mappedVerdict === 'allow_auto',
            reasonCode,
            summary: `${kind} → ${mappedVerdict}`,
          }],
          snapshotId: decision.trace.snapshotId,
          recordedAt: nowIso,
        })
      },
    })

    // Bridge our AsyncLocalStorage explicit mandate scope into PolicyGatedForge's internal scope
    const proxy = new Proxy(gated, {
      get(target, prop, receiver) {
        const val = Reflect.get(target, prop, receiver)
        if (typeof val !== 'function') return val
        return (...args: unknown[]) => {
          const scope = bridge.scopeStorage.getStore()?.scope
          const scenario = automaticScenario.getStore()
          const activeScope = scenario ? { ...scope, scenarioId: scenario } : scope
          if (!bridge.gate3Enforced && bridge.sourceMode !== 'repo-strict' && !bridge.hasEgressCeiling()
            && !bridge.activeTakeoverTickets.size && !bridge.getFeatureFlags().livePlatformPermissionCheck
            && !bridge.service.getCircuitBreaker().snapshot().size) {
            const direct = Reflect.get(forge, prop)
            if (typeof direct === 'function') return Reflect.apply(direct, forge, args)
          }
          const invoke = () => activeScope
            ? target.withScope(activeScope, () => Promise.resolve((val as (...a: unknown[]) => unknown).apply(target, args)))
            : (val as (...a: unknown[]) => unknown).apply(target, args)
          // Capture the actual Forge arguments, including send_auto (which has no draft/shadow ledger entry).
          // updateComment's first argument is a comment ID. The item number, when known, is the fifth argument.
          const method = String(prop)
          const updateItemNumber = method === 'updateComment' && typeof args[4] === 'number' && Number.isSafeInteger(args[4]) && args[4] > 0
            ? args[4]
            : undefined
          const numbered = ['comment', 'addAssignee', 'setLabels', 'closeIssue', 'closePull', 'merge', 'publishReview'].includes(method)
          const number = updateItemNumber ?? args[0]
          const pull = ['closePull', 'merge', 'publishReview'].includes(method)
            || (method === 'setLabels' ? args[4] === true : ['comment', 'addAssignee', 'updateComment'].includes(method) && args[2] === true)
          const binding = (numbered || updateItemNumber !== undefined) && typeof number === 'number' && Number.isSafeInteger(number) && number > 0
            ? { targetSource: forge.source, targetRepo: repoKey, targetKind: pull ? 'pr' as const : 'issue' as const, targetNumber: number,
                ...(activeScope?.ticketId ? { ticketId: activeScope.ticketId } : {}) }
            : bridge.decisionBinding(activeScope?.ticketId ? { ticketId: activeScope.ticketId } : undefined)
          const body = ['comment', 'updateComment'].includes(method) && typeof args[1] === 'string' ? args[1] : ''
          const inferred = inferScenarioFromText(body)
          const scenarioId = activeScope?.scenarioId ?? inferred.scenarioId
            ?? (method === 'publishReview' ? 'pr_incremental_review' : undefined)
          const plugin = activeScope?.readSet?.pluginId ?? inferred.pluginId ?? (method === 'publishReview' ? 'review' : undefined)
          const actionKind = ({ publishReview: 'publish_review', setLabels: 'set_labels', addAssignee: 'assign_reviewer', comment: 'post_comment', updateComment: 'post_comment', closeIssue: 'close', closePull: 'close', merge: 'merge' } as Record<string, string>)[method]
          return bridge.decisionActionStorage.run({ scenarioId, actionKind, plugin }, () => bridge.decisionTargetStorage.run(binding, invoke))
        }
      },
    })
    this.gatedForgeCache.set(forge, proxy as unknown as PolicyGatedForge)
    return proxy as unknown as Forge
  }

  // ==========================================================================
  // P5 — Policy Center Management, YAML/Panel Sync, Circuits & Drafts
  // ==========================================================================

  getRevision(): number {
    return this.revision
  }

  private bumpRevision(): number {
    this.revision += 1
    this.store.set(KV.policyEngine.revision, this.revision)
    return this.revision
  }

  private revisionConflictError(expectedRevision?: number): string | undefined {
    if (expectedRevision !== undefined && expectedRevision !== this.revision) {
      return `Revision conflict: expected rev #${expectedRevision}, current is rev #${this.revision}. Reload latest policy before retrying.`
    }
    return undefined
  }

  /** Only protected repository policy can enable a trusted draft publisher. */
  assistedFixHost() {
    return this.sourceMode === 'repo-strict' && this.getFeatureFlags().assistedFixAutoClaim
      ? this.readOptionalService<import('./assisted-fix.ts').AssistedFixHost>('superagentAssistedFix')
      : undefined
  }

  getSourceMode(): PolicySourceMode {
    return this.sourceMode
  }

  setSourceMode(mode: PolicySourceMode, expectedRevision?: number): PolicyEffectiveView {
    const conflict = this.revisionConflictError(expectedRevision)
    if (conflict) throw new Error(`REVISION_CONFLICT: ${conflict}`)
    this.sourceMode = mode
    this.store.set(KV.policyEngine.sourceMode, mode)
    this.service.core.setSourceMode(mode)
    if (mode !== 'repo-strict') {
      this.syncFromSettings(this.store.settings())
    }
    this.syncEffectiveToStore()
    this.bumpRevision()
    this.updateHealth(`Mode changed to ${mode} (rev #${this.revision})`)
    return this.effectiveView()
  }

  burstCeiling(): number | undefined {
    return this.service.core.getOrgBaseline().lockedFloors?.maxBurstLimitPer10m
  }

  hasEgressCeiling(): boolean {
    const ceiling = this.service.core.getOrgBaseline().lockedFloors?.maxEgressMode
    return ceiling !== undefined && ceiling !== 'auto'
  }

  isGate3Enforced(): boolean {
    return this.gate3Enforced
  }

  setGate3Enforced(enforced: boolean, expectedRevision?: number): PolicyEffectiveView {
    const conflict = this.revisionConflictError(expectedRevision)
    if (conflict) throw new Error(`REVISION_CONFLICT: ${conflict}`)
    this.gate3Enforced = enforced
    this.store.set(KV.policyEngine.gate3Enforced, enforced)
    this.bumpRevision()
    this.updateHealth(`Gate3 ${enforced ? 'enforced' : 'observe'} (rev #${this.revision})`)
    return this.effectiveView()
  }

  effectiveView(operatorLogin?: string, targetRepoKey?: string): PolicyEffectiveView {
    const repoKey = targetRepoKey?.trim() || this.currentRepoKey()
    const eff = this.service.effectiveWithProvenance(repoKey)
    const pendingDrafts = this.stateStore.listDrafts({ repoKey: targetRepoKey?.trim() ? [repoKey] : this.activeRepoKeys(), status: 'pending' })
    const org = this.service.core.getOrgBaseline()
    const rawSettings = this.store.settings()
    const rawYaml = this.service.core.getRepoYaml(repoKey)
    const fieldComparisons = computePolicyFieldComparisons(eff.compiled, org, {
      includeDefaults: true,
      parsedRepoV2: rawYaml ? normalizePolicyInput(parsePolicyYaml(rawYaml)).v2 : undefined,
      guardEnabled: this.panelOverlayRaw.service?.ingress?.guard?.enabled ?? rawSettings.guard.enabled,
      guardBurst: this.panelOverlayRaw.service?.ingress?.guard?.burst_limit_per_10m ?? rawSettings.guard.burstLimitPerTenMin,
      requireCiForMerge: this.panelOverlayRaw.business?.workflow?.require_ci_for_merge ?? rawSettings.policy.workflow.requireCiForMerge,
      maxEgressScenarios: this.panelOverlayRaw.service?.egress?.scenarios as Readonly<Record<string, string>> | undefined,
    })
    const syncedAt = this.lastRepoSyncAtByRepo.get(repoKey)
    const syncError = this.lastRepoSyncErrorByRepo.get(repoKey)
    const boundRepos = this.boundRepoBindings().map(b => {
      const bYaml = this.service.core.getRepoYaml(b.repoKey)
      const bSnap = this.service.getSnapshot(b.repoKey)
      const bSyncedAt = this.lastRepoSyncAtByRepo.get(b.repoKey)
      const bErr = this.lastRepoSyncErrorByRepo.get(b.repoKey)
      return {
        repoKey: b.repoKey,
        platform: b.platform,
        found: Boolean(bYaml && bYaml.trim()),
        branch: bSnap.targetBranch,
        ...(bSyncedAt ? { syncedAt: bSyncedAt } : {}),
        ...(bErr ? { error: bErr } : {}),
      }
    })
    return {
      repoKey,
      ...(boundRepos.length > 0 ? { boundRepos } : {}),
      revision: this.revision,
      sourceMode: this.sourceMode,
      gate3Enforced: this.gate3Enforced,
      snapshot: eff.compiled.snapshot,
      provenance: eff.provenance,
      fieldComparisons,
      procedures: compileGovernanceProcedures(eff.compiled, this.service.getCircuitBreaker().snapshot()),
      access: this.accessSnapshot(operatorLogin, repoKey),
      service: {
        rbac: {
          ...eff.compiled.service.rbac,
          trustedBots: [...eff.compiled.service.rbac.trustedBots].sort(),
        },
        ingress: eff.compiled.service.ingress,
        egress: eff.compiled.service.egress,
      },
      business: eff.compiled.business,
      effectiveYaml: eff.effectiveYaml,
      communityPolicy: this.communitySource(),
      communityYaml: this.communityLayers.serviceYaml || this.communityLayers.businessYaml
        ? exportCommunityPolicyYaml(org) : this.communityLayers.combinedYaml ?? exportCommunityPolicyYaml(org),
      communitySources: { service: this.communitySource('service'), business: this.communitySource('business') },
      communityServiceYaml: this.communityLayers.serviceYaml ?? exportCommunityServicePolicyYaml(org),
      communityBusinessYaml: this.communityLayers.businessYaml ?? exportCommunityBusinessPolicyYaml(org),
      repoPolicy: (() => {
        const rawYaml = this.service.core.getRepoYaml(repoKey)
        const found = Boolean(rawYaml && rawYaml.trim())
        const sigRoster = eff.compiled.admission.sigRoster
        const nowMs = Date.now()
        const activeCandidatesCount = eff.compiled.admission.candidateCommitters.filter(c => Date.parse(c.expiresAt) > nowMs).length
        return {
          path: this.service.core.getRepoPolicyPath(repoKey),
          sourceKind: this.service.core.getRepoSourceKind(repoKey),
          found,
          branch: eff.compiled.snapshot.targetBranch,
          commitSha: eff.compiled.snapshot.baselineCommitSha,
          ...(syncedAt ? { syncedAt } : {}),
          ...(found ? { rawYaml } : {}),
          ...(syncError ? { error: syncError } : {}),
          ...(sigRoster ? {
            sigRoster: {
              sourceRepo: sigRoster.sourceRepo,
              sourceBranch: sigRoster.sourceBranch,
              rosterCommitSha: sigRoster.rosterCommitSha,
              matchedSigs: sigRoster.matchedSigs,
              maintainers: sigRoster.maintainers,
              committers: sigRoster.committers,
              activeCandidatesCount,
            },
          } : {}),
        }
      })(),
      orgBaseline: {
        communityName: org.communityName ?? 'default-community',
        allowedRosterRepos: [...org.allowedRosterRepos],
        lockedFloors: {
          floorPlugins: [...(org.lockedFloors?.floorPlugins ?? org.floorPlugins)],
          ...(org.lockedFloors?.maxEgressMode !== undefined ? { maxEgressMode: org.lockedFloors.maxEgressMode } : {}),
          ...(org.lockedFloors?.maxBurstLimitPer10m !== undefined ? { maxBurstLimitPer10m: org.lockedFloors.maxBurstLimitPer10m } : {}),
          ...(org.lockedFloors?.requireCiForMerge !== undefined ? { requireCiForMerge: org.lockedFloors.requireCiForMerge } : {}),
          ...(org.lockedFloors?.enforceGuardEnabled !== undefined ? { enforceGuardEnabled: org.lockedFloors.enforceGuardEnabled } : {}),
          lockedAdmins: [...(org.lockedFloors?.lockedAdmins ?? [])],
        },
        defaults: {
          ...(org.defaultService?.ingress?.guard ? {
            guard: {
              ...(org.defaultService.ingress.guard.enabled !== undefined ? { enabled: org.defaultService.ingress.guard.enabled } : {}),
              ...(org.defaultService.ingress.guard.trustRoster !== undefined ? { trustRoster: org.defaultService.ingress.guard.trustRoster } : {}),
              ...(org.defaultService.ingress.guard.burstLimitPer10m !== undefined ? { burstLimitPer10m: org.defaultService.ingress.guard.burstLimitPer10m } : {}),
            },
          } : {}),
          ...(org.defaultService?.egress?.scenarios ? { scenarios: { ...org.defaultService.egress.scenarios } } : {}),
          ...(org.defaultService?.egress?.maxPendingPerMaintainer !== undefined ? { maxPendingPerMaintainer: org.defaultService.egress.maxPendingPerMaintainer } : {}),
          ...(org.defaultBusiness?.dedup ? {
            dedup: {
              ...(org.defaultBusiness.dedup.enabled !== undefined ? { enabled: org.defaultBusiness.dedup.enabled } : {}),
              ...(org.defaultBusiness.dedup.similarityThreshold !== undefined ? { similarityThreshold: org.defaultBusiness.dedup.similarityThreshold } : {}),
            },
          } : {}),
          ...(org.defaultBusiness?.issue?.check ? { issueCheck: { enabled: org.defaultBusiness.issue.check.enabled } } : {}),
          ...(org.defaultBusiness?.prCheck ? { prCheck: { enabled: org.defaultBusiness.prCheck.enabled } } : {}),
          ...(org.defaultBusiness?.issue?.autoResponder ? {
            autoResponder: {
              ...(org.defaultBusiness.issue.autoResponder.enabled !== undefined ? { enabled: org.defaultBusiness.issue.autoResponder.enabled } : {}),
              ...(org.defaultBusiness.issue.autoResponder.verifyValidity !== undefined ? { verifyValidity: org.defaultBusiness.issue.autoResponder.verifyValidity } : {}),
              ...(org.defaultBusiness.issue.autoResponder.sourceAttribution !== undefined ? { sourceAttribution: org.defaultBusiness.issue.autoResponder.sourceAttribution } : {}),
            },
          } : {}),
          ...(org.defaultBusiness?.issue?.triageLabel ? { triageLabel: { enabled: org.defaultBusiness.issue.triageLabel.enabled } } : {}),
          ...(org.defaultBusiness?.workflow ? {
            workflow: {
              ...(org.defaultBusiness.workflow.roster !== undefined ? { roster: org.defaultBusiness.workflow.roster } : {}),
              ...(org.defaultBusiness.workflow.prByPath !== undefined ? { prByPath: org.defaultBusiness.workflow.prByPath } : {}),
              ...(org.defaultBusiness.workflow.fallbackToRoot !== undefined ? { fallbackToRoot: org.defaultBusiness.workflow.fallbackToRoot } : {}),
              ...(org.defaultBusiness.workflow.requireCiForMerge !== undefined ? { requireCiForMerge: org.defaultBusiness.workflow.requireCiForMerge } : {}),
            },
          } : {}),
          ...(org.defaultBusiness?.review ? {
            review: {
              ...(org.defaultBusiness.review.enabled !== undefined ? { enabled: org.defaultBusiness.review.enabled } : {}),
              ...(org.defaultBusiness.review.roster !== undefined ? { roster: org.defaultBusiness.review.roster } : {}),
              ...(org.defaultBusiness.review.maxFiles !== undefined ? { maxFiles: org.defaultBusiness.review.maxFiles } : {}),
            },
          } : {}),
          ...(org.defaultBusiness?.ciDoctor ? { ciDoctor: { enabled: org.defaultBusiness.ciDoctor.enabled } } : {}),
          ...(org.defaultBusiness?.stale ? {
            stale: {
              ...(org.defaultBusiness.stale.enabled !== undefined ? { enabled: org.defaultBusiness.stale.enabled } : {}),
              ...(org.defaultBusiness.stale.daysBeforeStale !== undefined ? { daysBeforeStale: org.defaultBusiness.stale.daysBeforeStale } : {}),
              ...(org.defaultBusiness.stale.daysBeforeClose !== undefined ? { daysBeforeClose: org.defaultBusiness.stale.daysBeforeClose } : {}),
            },
          } : {}),
        },
      },
      warnings: eff.compiled.warnings,
      activeCircuits: eff.activeCircuits,
      pendingDraftCount: pendingDrafts.length,
    }
  }

  validateCandidateYaml(yamlText: string, targetRepoKey?: string): PolicyValidationResult {
    return this.service.validateCandidateYaml(yamlText, targetRepoKey?.trim() || this.currentRepoKey())
  }

  applyRepoYaml(yamlText: string, operatorLogin: string, expectedRevision?: number, targetRepoKey?: string): PanelPatchResult {
    const conflict = this.revisionConflictError(expectedRevision)
    if (conflict) {
      return {
        ok: false,
        errorCode: 'REVISION_CONFLICT',
        currentRevision: this.revision,
        errors: [conflict],
      }
    }
    if (this.sourceMode === 'repo-strict') {
      return {
        ok: false,
        errorCode: 'READ_ONLY_IN_REPO_STRICT',
        currentRevision: this.revision,
        errors: ['Panel YAML apply is read-only in repo-strict mode; submit a PR to .community-workflow/policy.yaml instead.'],
      }
    }
    try {
      const parsed = parsePolicyYaml(yamlText)
      const normalized = normalizePolicyInput(parsed).v2
      const patch: Record<string, unknown> = {}
      if (normalized.service) patch.service = normalized.service
      if (normalized.business) patch.business = normalized.business
      return this.applyPatchAndSyncSettings(patch, operatorLogin, expectedRevision, targetRepoKey)
    } catch (err) {
      return {
        ok: false,
        errorCode: 'VALIDATION_FAILED',
        currentRevision: this.revision,
        errors: [err instanceof Error ? err.message : String(err)],
      }
    }
  }

  applyPatchAndSyncSettings(
    patch: Readonly<Record<string, unknown>>,
    operatorLogin: string,
    expectedRevision?: number,
    targetRepoKey?: string,
  ): PanelPatchResult {
    const conflict = this.revisionConflictError(expectedRevision)
    if (conflict) {
      return {
        ok: false,
        errorCode: 'REVISION_CONFLICT',
        currentRevision: this.revision,
        errors: [conflict],
      }
    }
    if (this.sourceMode === 'repo-strict') {
      return {
        ok: false,
        errorCode: 'READ_ONLY_IN_REPO_STRICT',
        currentRevision: this.revision,
        errors: ['Panel rule edits are read-only in repo-strict mode; submit a PR to .community-workflow/policy.yaml instead.'],
      }
    }
    const primaryKey = targetRepoKey?.trim() || this.currentRepoKey()
    const targetKeys = targetRepoKey?.trim() ? [primaryKey] : this.activeRepoKeys()
    const prevSettings = this.store.settings()
    const prevEffectiveYaml = this.effectiveView(undefined, primaryKey).effectiveYaml
    const prevOverlayRaw = this.panelOverlayRaw
    const prevOverlayYaml = this.store.get(KV.policyEngine.panelOverlayYaml) ?? ''
    const res = this.service.applyPanelPatch({
      repoKey: primaryKey,
      patch,
      operatorLogin,
    })
    if (res.ok && res.compiled) {
      try {
        for (const extraKey of targetKeys) {
          if (extraKey === primaryKey) continue
          this.service.applyPanelPatch({ repoKey: extraKey, patch, operatorLogin })
        }
        if (primaryKey === this.currentRepoKey()) this.projectCompiledBackToStore(res.compiled, true)
        const patches = this.store.get(KV.policyEngine.repoPanelPatches) ?? {}
        if (targetRepoKey?.trim()) {
          const key = primaryKey.toLowerCase()
          this.store.set(KV.policyEngine.repoPanelPatches, { ...patches, [key]: deepMergeOverlay(patches[key] ?? {}, patch) })
        } else {
          this.persistPanelOverlay(patch)
          if (Object.keys(patches).length) {
            this.store.set(KV.policyEngine.repoPanelPatches, Object.fromEntries(
              Object.entries(patches).map(([key, prev]) => [key, deepMergeOverlay(prev, patch)]),
            ))
          }
        }
        const nextRev = this.bumpRevision()
        return { ...res, revision: nextRev, currentRevision: nextRev }
      } catch (err) {
        // Atomic rollback: restore PolicyEngineCore overlay, persisted overlay YAML, and Store.settings() on persistence failure.
        try {
          this.panelOverlayRaw = prevOverlayRaw
          if (prevOverlayYaml) this.store.set(KV.policyEngine.panelOverlayYaml, prevOverlayYaml)
          const rollbackParsed = normalizePolicyInput(parsePolicyYaml(prevEffectiveYaml)).v2
          for (const rk of targetKeys) {
            this.service.applyPanelPatch({
              repoKey: rk,
              patch: {
                ...(rollbackParsed.service ? { service: rollbackParsed.service } : {}),
                ...(rollbackParsed.business ? { business: rollbackParsed.business } : {}),
              },
              operatorLogin: 'system-rollback',
            })
          }
          this.store.saveSettings(prevSettings, {
            source: 'internal',
            policyVersion: 'rollback',
            policyChanged: true,
            notified: [],
          })
        } catch {
          // Best-effort rollback already attempted
        }
        return {
          ok: false,
          errorCode: 'VALIDATION_FAILED',
          currentRevision: this.revision,
          errors: [`Atomic rollback triggered after persistence error: ${err instanceof Error ? err.message : String(err)}`],
        }
      }
    }
    return { ...res, currentRevision: this.revision }
  }

  /** Projects the active compiled Policy Engine rules (L-Sys / L-Org / L-Repo YAML / fallback) into Settings store so Settings pages stay synced. */
  syncEffectiveToStore(compiled?: CompiledPolicy): void {
    const active = compiled ?? this.service.effectiveWithProvenance(this.currentRepoKey()).compiled
    if (active.snapshot.repoKey === this.currentRepoKey()) this.projectCompiledBackToStore(active, true)
  }

  private projectCompiledBackToStore(compiled: CompiledPolicy, includeAllLayers = false, validateOnly = false): void {
    if (!validateOnly && compiled.snapshot.repoKey !== this.currentRepoKey()) return
    const current = this.store.settings()
    const shouldSync = (field: string): boolean => includeAllLayers || compiled.provenance[field] === 'panel'
    const next: Settings = {
      ...current,
      paused: shouldSync('service.ingress.paused') ? compiled.service.ingress.paused : current.paused,
      eval: {
        ...current.eval,
        mode: shouldSync('service.ingress.eval_mode') ? compiled.service.ingress.evalMode : current.eval.mode,
        timeoutSeconds: shouldSync('service.ingress.eval_timeout_ms')
          ? Math.max(10, Math.round(compiled.service.ingress.evalTimeoutMs / 1000))
          : current.eval.timeoutSeconds,
      },
      policy: {
        ...current.policy,
        workflow: {
          ...current.policy.workflow,
          roster: shouldSync('business.workflow.roster') ? compiled.business.workflow.roster : current.policy.workflow.roster,
          maintainersFile: shouldSync('service.rbac.maintainers_file') && compiled.service.rbac.maintainersFile
            ? compiled.service.rbac.maintainersFile
            : current.policy.workflow.maintainersFile,
          prByPath: shouldSync('business.workflow.pr_by_path') ? compiled.business.workflow.prByPath : current.policy.workflow.prByPath,
          fallbackToRoot: shouldSync('business.workflow.fallback_to_root') ? compiled.business.workflow.fallbackToRoot : current.policy.workflow.fallbackToRoot,
          requireCiForMerge: shouldSync('business.workflow.require_ci_for_merge') ? compiled.business.workflow.requireCiForMerge : current.policy.workflow.requireCiForMerge,
        },
      },
      guard: {
        ...current.guard,
        ...(includeAllLayers ? {
          duplicateWindowMinutes: compiled.service.ingress.guard.duplicateWindowMinutes,
          maxPendingNonMaintainer: compiled.service.ingress.guard.maxPendingNonMaintainer,
          blockEmptyBody: compiled.service.ingress.guard.blockEmptyBody,
          minBodyLength: compiled.service.ingress.guard.minBodyLength,
          blockedLogins: [...compiled.service.ingress.guard.blockedAuthors],
        } : {}),
        enabled: shouldSync('service.ingress.guard.enabled') ? compiled.service.ingress.guard.enabled : current.guard.enabled,
        trustRoster: shouldSync('service.ingress.guard.trust_roster') ? compiled.service.ingress.guard.trustRoster : current.guard.trustRoster,
        burstLimitPerTenMin: shouldSync('service.ingress.guard.burst_limit_per_10m') ? compiled.service.ingress.guard.burstLimitPer10m : current.guard.burstLimitPerTenMin,
        quarantineLabel: shouldSync('service.ingress.guard.quarantine_label') && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(compiled.service.ingress.guard.quarantineLabel)
          ? compiled.service.ingress.guard.quarantineLabel
          : current.guard.quarantineLabel,
        trustedLogins: shouldSync('service.ingress.guard.trusted_authors') ? [...compiled.service.ingress.guard.trustedAuthors] : current.guard.trustedLogins,
      },
      dedup: {
        ...current.dedup,
        ...(includeAllLayers ? {
          similarityThreshold: compiled.business.dedup.similarityThreshold,
          lookbackDays: compiled.business.dedup.lookbackDays,
          maxCandidates: compiled.business.dedup.maxCandidates,
          excludeLabels: [...compiled.business.dedup.excludeLabels],
        } : {}),
        enabled: shouldSync('business.dedup.enabled') ? compiled.business.dedup.enabled : current.dedup.enabled,
      },
      autoResponder: {
        ...current.autoResponder,
        ...(includeAllLayers ? {
          confidenceThreshold: compiled.business.issue.autoResponder.confidenceThreshold,
          maxRefs: compiled.business.issue.autoResponder.maxReferences,
        } : {}),
        enabled: shouldSync('business.issue.auto_responder.enabled') ? compiled.business.issue.autoResponder.enabled : current.autoResponder.enabled,
        verifyValidity: shouldSync('business.issue.auto_responder.verify_validity') ? compiled.business.issue.autoResponder.verifyValidity : current.autoResponder.verifyValidity,
        sourceAttribution: shouldSync('business.issue.auto_responder.source_attribution') ? compiled.business.issue.autoResponder.sourceAttribution : current.autoResponder.sourceAttribution,
      },
      issueCheck: {
        ...current.issueCheck,
        ...(includeAllLayers ? {
          requiredSections: [...compiled.business.issue.check.requiredSections],
          autoComment: compiled.business.issue.check.autoComment,
          failedLabel: compiled.business.issue.check.missingInfoLabel,
        } : {}),
        enabled: shouldSync('business.issue.check.enabled') ? compiled.business.issue.check.enabled : current.issueCheck.enabled,
      },
      triageLabel: {
        ...current.triageLabel,
        ...(includeAllLayers ? {
          roster: compiled.business.issue.triageLabel.roster,
          autoAssign: compiled.business.issue.triageLabel.autoAssign,
          labelRules: Object.fromEntries(Object.entries(compiled.business.issue.triageLabel.labelRules).map(([k, v]) => [k, [...v]])),
          defaultLabels: [...compiled.business.issue.triageLabel.defaultLabels],
        } : {}),
        enabled: shouldSync('business.issue.triage_label.enabled') ? compiled.business.issue.triageLabel.enabled : current.triageLabel.enabled,
      },
      prCheck: {
        ...current.prCheck,
        ...(includeAllLayers ? {
          maxDiffLines: compiled.business.prCheck.maxDiffLines,
          allowedTitlePattern: compiled.business.prCheck.allowedTitlePattern,
          roster: compiled.business.prCheck.roster,
        } : {}),
        enabled: shouldSync('business.pr_check.enabled') ? compiled.business.prCheck.enabled : current.prCheck.enabled,
        conflictWarning: shouldSync('business.pr_check.conflict_warning') ? compiled.business.prCheck.conflictWarning : current.prCheck.conflictWarning,
        requireIssueRef: shouldSync('business.pr_check.require_linked_issue') ? compiled.business.prCheck.requireLinkedIssue : current.prCheck.requireIssueRef,
      },
      ciDoctor: {
        ...current.ciDoctor,
        ...(includeAllLayers ? {
          autoDiagnoseFailures: compiled.business.ciDoctor.autoDiagnoseFailures,
          maxLogLines: compiled.business.ciDoctor.maxLogLines,
          ignoreJobs: [...compiled.business.ciDoctor.ignoreJobs],
        } : {}),
        enabled: shouldSync('business.ci_doctor.enabled') ? compiled.business.ciDoctor.enabled : current.ciDoctor.enabled,
      },
      stale: {
        ...current.stale,
        ...(includeAllLayers ? {
          closePr: compiled.business.stale.closePr,
          exemptMilestones: [...compiled.business.stale.exemptMilestones],
        } : {}),
        enabled: shouldSync('business.stale.enabled') ? compiled.business.stale.enabled : current.stale.enabled,
        issueWarnDays: shouldSync('business.stale.days_before_stale') ? compiled.business.stale.daysBeforeStale : current.stale.issueWarnDays,
        issueCloseDays: shouldSync('business.stale.days_before_close') ? compiled.business.stale.daysBeforeClose : current.stale.issueCloseDays,
        staleLabel: shouldSync('business.stale.stale_label') ? compiled.business.stale.staleLabel : current.stale.staleLabel,
        exemptLabels: shouldSync('business.stale.exempt_labels') ? [...compiled.business.stale.exemptLabels] : current.stale.exemptLabels,
      },
      review: {
        ...current.review,
        ...(includeAllLayers ? {
          enabled: compiled.business.review.enabled,
          autoReviewOnOpen: compiled.business.review.autoReviewOnOpen,
          incrementalReview: compiled.business.review.incrementalReview,
          strictMode: compiled.business.review.strictMode,
          maxFiles: compiled.business.review.maxFiles,
          ignoreGlobs: [...compiled.business.review.ignoreGlobs],
          checklist: [...compiled.business.review.checklist],
        } : {}),
        ownership: shouldSync('business.review.roster') ? compiled.business.review.roster : current.review.ownership,
        ...(shouldSync('service.rbac.maintainers_file') && compiled.service.rbac.maintainersFile
          ? { maintainersFile: compiled.service.rbac.maintainersFile }
          : {}),
        ...(shouldSync('service.rbac.owners_files') && compiled.service.rbac.ownersFiles[0]
          ? { ownersFile: compiled.service.rbac.ownersFiles[0] }
          : {}),
      },
    }
    const validated = SettingsSchema.parse(next)
    if (validateOnly || JSON.stringify(validated) === JSON.stringify(current)) return
    this.store.saveSettings(validated, {
      source: 'internal',
      policyVersion: compiled.snapshot.snapshotId,
      policyChanged: true,
      notified: [],
    })
  }

  private readonly repoMutationGen = new Map<string, number>()
  private advance(repo: string): void {
    this.repoMutationGen.set(repo, (this.repoMutationGen.get(repo) ?? 0) + 1)
  }

  private recordAppliedPath(repoKey: string, path?: string): void {
    const key = KV.policyEngine.lastAppliedRepoPolicyPath
    const paths = this.store.get(key) ?? {}
    const repo = repoKey.toLowerCase()
    if (paths[repo] === path) return
    if (path) paths[repo] = path
    else delete paths[repo]
    if (Object.keys(paths).length) this.store.set(key, paths)
    else this.store.delete(key)
  }

  private policyPaths(repoKey: string) {
    const repoPolicyPath = this.service.core.getRepoPolicyPath(repoKey)
    const previous = this.store.get(KV.policyEngine.lastAppliedRepoPolicyPath)?.[repoKey.toLowerCase()]
    const protectedPolicyPaths = communityScopes.flatMap(scope => {
      const source = this.communitySource(scope)
      return source.lastApplied ? [source.path, source.lastApplied.path] : [source.path]
    })
    protectedPolicyPaths.push(repoPolicyPath)
    if (previous) protectedPolicyPaths.push(previous)
    return { repoPolicyPath, protectedPolicyPaths }
  }

  setRepoPolicyPath(path: string, repoKey = this.currentRepoKey()): void {
    // Preserve the active Git path for installations predating separate path tracking.
    if (this.service.core.getRepoSourceKind(repoKey) === 'git'
      && !this.store.get(KV.policyEngine.lastAppliedRepoPolicyPath)?.[repoKey.toLowerCase()]) {
      this.recordAppliedPath(repoKey, this.service.core.getRepoPolicyPath(repoKey))
    }
    this.service.core.setRepoPolicyPath(repoKey, path)
    this.advance(repoKey)
    this.store.set(KV.policyEngine.repoYamlPaths, {
      ...this.store.get(KV.policyEngine.repoYamlPaths), [repoKey.toLowerCase()]: path,
    })
    this.bumpRevision()
  }

  importRepoYaml(yamlText: string, operatorLogin: string, repoKey = this.currentRepoKey(), expectedRevision?: number): PanelPatchResult {
    const conflict = this.revisionConflictError(expectedRevision)
    if (conflict) return { ok: false, errorCode: 'REVISION_CONFLICT', currentRevision: this.revision, errors: [conflict] }
    try {
      const previous = this.getCompiled(repoKey)
      const importedAt = new Date().toISOString()
      const revision = this.revision + 1
      const compiled = this.service.core.importRepoYaml({ repoKey, yamlText }, (candidate, save) => {
        this.store.atomic(() => {
          this.recordAppliedPath(repoKey)
          this.store.set(KV.policyEngine.importedRepoYamls, {
            ...this.store.get(KV.policyEngine.importedRepoYamls), [repoKey.toLowerCase()]: { yaml: yamlText, importedAt, operatorLogin },
          })
          this.store.set(KV.policyEngine.revision, revision)
          this.syncEffectiveToStore(candidate)
          save()
        })
        this.revision = revision
        this.advance(repoKey)
      })
      this.lastRepoSyncAtByRepo.set(repoKey, importedAt)
      this.lastRepoSyncErrorByRepo.delete(repoKey)
      this.syncCompiledSlotPlugins(compiled)
      this.recordPathBDiffIfChanged(repoKey, previous, compiled, importedAt)
      this.refreshRosters(repoKey)
      return { ok: true, revision, currentRevision: revision, warnings: compiled.warnings }
    } catch (error) {
      return { ok: false, errorCode: 'VALIDATION_FAILED', errors: [String(error)] }
    }
  }

  private refreshRosters(repoKey: string): void {
    if (!this.getForges) return
    const fetchedYaml = this.service.core.getRepoYaml(repoKey)
    void this.refreshContextStorage.run({ repoKey, fetchedYaml }, () => this.service.core.refreshImportedRosters(repoKey))
      .catch(error => this.log('policy-engine: 名册刷新失败，保留已有名册 ' + String(error)))
  }

  private persistLayers(layers: CommunityPolicyLayers) {
    for (const scope of communityScopes) {
      const key = communityKeys[scope].yaml
      const yaml = layers[`${scope}Yaml`]
      if (yaml === undefined) this.store.delete(key)
      else this.store.set(key, yaml)
    }
    this.communityLayers = layers
  }

  communitySource(scope: CommunityPolicyScope = 'combined'): CommunitySource {
    const file = scope === 'combined' ? 'community-policy' : 'community-' + scope + '-policy'
    return this.store.get(communityKeys[scope].source) ?? {
      path: '.community-workflow/' + file + '.yaml',
      sourceKind: this.communityLayers[`${scope}Yaml`] ? 'imported' : 'builtin',
    }
  }

  private communityGenerationByScope = { combined: 0, service: 0, business: 0 }

  setCommunitySource(source: CommunitySource | undefined, scope: CommunityPolicyScope = 'combined'): void {
    const key = communityKeys[scope].source
    if (source) this.store.set(key, source)
    else this.store.delete(key)
    this.communityGenerationByScope[scope]++
  }

  captureSourceRollback(scope: CommunityPolicyScope) {
    const key = communityKeys[scope].source
    const previous = this.store.get(key)
    return () => {
      if (previous === undefined) this.store.delete(key)
      else this.store.set(key, previous)
    }
  }

  async refreshCommunitySources(
    pull: (scope: CommunityPolicyScope) => Promise<{ ok: boolean; error?: string }> =
      scope => this.pullCommunity(undefined, undefined, scope, undefined, true),
    sources?: CommunitySources,
  ): Promise<CommunitySync | undefined> {
    const dual = this.communityLayers.serviceYaml && this.communityLayers.businessYaml
    const configured = communityScopes.filter(scope => !(dual && scope === 'combined')
      && (sources ? sources[scope] : this.communitySource(scope))?.repo)
    if (!configured.length) return undefined
    const result: CommunitySync = { ok: true }
    const errors: string[] = []
    const sync = async (scope: CommunityPolicyScope) => {
      const { ok, error } = await pull(scope)
      result[scope] = { ok, error }
      if (!ok) errors.push(scope + ' · ' + (error ?? '拉取失败'))
    }
    if (configured.includes('combined')) await sync('combined')
    await Promise.all(configured.filter(scope => scope !== 'combined').map(sync))
    return errors.length ? { ...result, ok: false, error: errors.join('，') } : result
  }

  async pullCommunity(
    save: (source: CommunitySource) => void = source => this.setCommunitySource(source, scope),
    broadcast: ((yaml: string) => { ok: boolean; error?: string }) | undefined = undefined,
    scope: CommunityPolicyScope = 'combined',
    current: () => boolean = () => true,
    refreshAll = false,
    source = this.communitySource(scope),
  ) {
    const generations = this.communityGenerationByScope
    const gen = ++generations[scope]
    const { service, business } = generations
    const isCurrent = () => current() && gen === generations[scope]
      && (scope !== 'combined' || (service === generations.service && business === generations.business))
    let broadcasting = false
    try {
      if (!source.repo) throw new Error('请先配置社区仓库')
      const forge = this.resolveForgeForRepo(source.repo)
      if (!forge) throw new Error('社区仓库不可用')
      const path = forge.repository.toLowerCase() === source.repo.toLowerCase() ? source.path : source.repo + ':' + source.path
      const yaml = await forge.readFile(path, source.branch)
      if (!isCurrent()) return { ok: false, error: '过期拉取已丢弃' }
      if (!yaml?.trim()) throw new Error('远端未找到有效社区策略文件 ' + path)
      broadcasting = true
      const result = broadcast ? broadcast(yaml) : this.updateCommunityPolicyYaml(yaml, undefined, 'git', scope,
        this.previewCommunity(yaml, undefined, scope, replaceCommunityLayer(this.communityLayers, scope, yaml, refreshAll), refreshAll))
      if (!result.ok) throw new Error(result.error)
      return { ok: true, effective: this.effectiveView() }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      if (isCurrent() || broadcasting) {
        try { save({ ...source, error }) }
        catch (failure) { return { ok: false, error: error + '，同步状态保存失败 ' + String(failure) } }
      }
      return { ok: false, error }
    }
  }

  previewCommunity(yaml: string, repoKey = this.currentRepoKey(), scope: CommunityPolicyScope = 'combined',
    layers = replaceCommunityLayer(this.communityLayers, scope, yaml), refreshAll = false) {
    if (!yaml.trim()) throw new Error('社区策略不能为空')
    for (const key of this.activeRepoKeys()) this.getCompiled(key)
    this.getCompiled(repoKey)
    const preview = this.service.core.previewOrgBaseline(compileCommunityBaselineFromLayers(layers))
    const standardYaml = scope === 'combined' ? exportCommunityPolicyYaml(preview.nextOrg)
      : scope === 'service' ? exportCommunityServicePolicyYaml(compileCommunityBaselineFromLayers({ serviceYaml: yaml }))
      : exportCommunityBusinessPolicyYaml(compileCommunityBaselineFromLayers({ businessYaml: yaml }))
    return { policy: preview.policies.get(repoKey)!, standardYaml, preview, layers, refreshAll }
  }

  communityRollback() {
    const restore = this.service.core.captureCommunityRollback()
    const layers = this.communityLayers
    const keys = [KV.policyEngine.revision, ...communityScopes.flatMap(scope => Object.values(communityKeys[scope]))]
    const records = keys.map(key => [key, this.store.get<unknown>(key)] as const)
    const settings = this.store.settings()
    const revision = this.revision
    return () => {
      this.communityLayers = layers
      this.revision = revision
      const failures: string[] = []
      const attempt = (name: string, action: () => void) => {
        try { action() } catch (err) { failures.push(name + ' · ' + String(err)) }
      }
      attempt('策略快照', restore)
      for (const [key, value] of records) attempt(key, () => {
        if (value === undefined) this.store.delete(key)
        else this.store.set<unknown>(key, value)
      })
      attempt('项目设置', () => this.store.saveSettings(settings))
      for (const key of this.activeRepoKeys()) attempt(key, () => this.syncCompiledSlotPlugins(this.getCompiled(key)))
      if (failures.length) throw new Error('回滚失败 · ' + failures.join('，'))
    }
  }

  updateCommunityPolicyYaml(
    yamlText: string,
    expectedRevision?: number,
    sourceKind: 'imported' | 'git' = 'imported',
    scope: CommunityPolicyScope = 'combined',
    prepared?: ReturnType<PolicyEngineBridge['previewCommunity']>,
    authoritativeSource?: CommunitySource,
  ): { readonly ok: boolean; readonly errorCode?: 'REVISION_CONFLICT' | 'VALIDATION_FAILED'; readonly currentRevision?: number; readonly error?: string; readonly effective?: PolicyEffectiveView } {
    const conflict = this.revisionConflictError(expectedRevision)
    if (conflict) {
      return { ok: false, errorCode: 'REVISION_CONFLICT', currentRevision: this.revision, error: conflict }
    }
    try { prepared ??= this.previewCommunity(yamlText, undefined, scope) }
    catch (err) { return { ok: false, errorCode: 'VALIDATION_FAILED', error: String(err) } }
    const rollback = this.communityRollback()
    try {
      this.service.core.commitOrgBaseline(prepared.preview)
      for (const key of this.activeRepoKeys()) {
        this.advance(key)
        this.syncCompiledSlotPlugins(this.getCompiled(key))
      }
      const source = authoritativeSource ?? this.communitySource(scope)
      const { repo, branch, path } = source
      this.persistLayers(prepared.layers)
      this.setCommunitySource({
        ...source, sourceKind, syncedAt: new Date().toISOString(), error: undefined,
        lastApplied: sourceKind === 'git' && repo ? { repo, branch, path } : undefined,
      }, scope)
      if (scope === 'combined' && !prepared.refreshAll) {
        for (const side of ['service', 'business'] as const) this.setCommunitySource(undefined, side)
      } else if (prepared.layers.serviceYaml && prepared.layers.businessYaml) {
        this.setCommunitySource(undefined, 'combined')
      }
      this.syncEffectiveToStore()
      this.bumpRevision()
      this.updateHealth(`Community L-Org reloaded (${prepared.preview.nextOrg.communityName ?? 'default'}, rev #${this.revision})`)
      return { ok: true, currentRevision: this.revision, effective: this.effectiveView() }
    } catch (err) {
      // Atomic rollback of L-Org baseline on persistence error.
      let message = err instanceof Error ? err.message : String(err)
      try { rollback() } catch (failure) { message += '，' + String(failure) }
      return {
        ok: false,
        errorCode: 'VALIDATION_FAILED',
        currentRevision: this.revision,
        error: 'Atomic rollback triggered: ' + message,
      }
    }
  }

  /** Probes and caches a repository's real remote default branch (e.g. `master` vs `main`) without assuming `'main'`. */
  private async resolveDefaultBranchForRepo(repoKey: string, explicitBranch?: string): Promise<string> {
    if (explicitBranch?.trim()) return explicitBranch.trim()
    const cached = this.detectedBranchByRepo.get(repoKey)
    if (cached) return cached
    const wrapped = this.resolveForgeForRepo(repoKey, false)
    const candidateRaw = wrapped ? this.rawForgeBySource.get(wrapped.source) : undefined
    const rawForge = candidateRaw && wrapped && candidateRaw.repository.trim().toLowerCase() === wrapped.repository.trim().toLowerCase()
      ? candidateRaw
      : wrapped
    const withBranch = rawForge as (Forge & { defaultBranch?: () => Promise<string | undefined> }) | undefined
    if (typeof withBranch?.defaultBranch === 'function') {
      const detected = await withBranch.defaultBranch().catch(() => undefined)
      if (detected?.trim()) {
        this.detectedBranchByRepo.set(repoKey, detected.trim())
        return detected.trim()
      }
    }
    return this.service.getSnapshot(repoKey).targetBranch || 'main'
  }

  /**
   * Proactively checks targets with `pending` drafts against their remote Forge state (bounded to 10 targets per sweep)
   * and auto-closes any drafts whose Issue/PR has already been closed or merged remotely.
   */
  async reconcilePendingDraftsWithForges(options?: { readonly force?: boolean }): Promise<number> {
    const pending = this.stateStore.listDrafts({ repoKey: this.activeRepoKeys(), status: 'pending', limit: 200 })
    if (pending.length === 0) return 0
    const now = Date.now()
    const seen = new Set<string>()
    let closedCount = 0
    let checked = 0
    for (const draft of pending) {
      if (checked >= 10) break
      const rawNum = draft.payload?.targetNumber ?? draft.payload?.number
      const num = typeof rawNum === 'number' ? rawNum : (typeof rawNum === 'string' && /^\d+$/.test(rawNum.trim()) ? Number(rawNum.trim()) : undefined)
      if (!num || num <= 0) continue
      const isPull = Boolean(draft.payload?.isPull ?? draft.payload?.pull)
      const srcRaw = typeof draft.payload?.source === 'string' ? draft.payload.source.trim().toLowerCase() : ''
      const source: ForgeSource | undefined = srcRaw === 'gitcode' ? 'gitcode' : srcRaw === 'github' ? 'github' : undefined
      const key = `${source ?? 'any'}:${draft.repoKey}:${isPull ? 'pull' : 'issue'}:${num}`
      if (seen.has(key)) continue
      seen.add(key)
      const lastChecked = this.draftTargetCheckedAt.get(key) ?? 0
      if (!options?.force && now - lastChecked < PENDING_DRAFT_TARGET_RECHECK_MS) continue
      this.draftTargetCheckedAt.set(key, now)
      const forge = (source ? (this.rawForgeBySource.get(source) ?? this.getForges?.()?.get(source)) : undefined)
        ?? this.resolveForgeForRepo(draft.repoKey, false)
      if (!forge) continue
      checked += 1
      const item = await forge.load(num, isPull).catch(() => undefined)
      if (!item) continue
      const lowerState = (item.state ?? '').trim().toLowerCase()
      const terminal: 'closed' | 'merged' | undefined = item.merged || lowerState === 'merged'
        ? 'merged'
        : (lowerState === 'closed' || lowerState === 'close')
          ? 'closed'
          : undefined
      if (!terminal) continue
      const res = this.reconcileClosedTarget({
        source: forge.source,
        repo: draft.repoKey || forge.repository,
        targetNumber: num,
        isPull,
        state: terminal,
      })
      closedCount += res.closedDraftIds.length
    }
    return closedCount
  }

  private recordPathBDiffIfChanged(
    repoKey: string,
    prevCompiled: CompiledPolicy | undefined,
    nextCompiled: CompiledPolicy,
    recordedAt: string,
  ): void {
    if (!prevCompiled || prevCompiled.snapshot.snapshotId === nextCompiled.snapshot.snapshotId) return
    const diffs = diffPolicySnapshots(prevCompiled, nextCompiled)
    if (diffs.length === 0) return
    const retroactiveCount = diffs.filter(d => d.retroactive).length
    const entry: RetroactivePolicyDiffRecord = Object.freeze({
      repoKey,
      recordedAt,
      fromSnapshotId: prevCompiled.snapshot.snapshotId,
      toSnapshotId: nextCompiled.snapshot.snapshotId,
      retroactiveCount,
      diffs,
    })
    this.recentRetroactiveDiffs.unshift(entry)
    if (this.recentRetroactiveDiffs.length > 50) this.recentRetroactiveDiffs.length = 50
    try {
      const receiptId = `pathb:${repoKey}:${nextCompiled.snapshot.snapshotId}:${recordedAt}`
      this.stateStore.saveAuditReceipt(repoKey, {
        receiptId,
        id: receiptId,
        kind: 'policy_retroactive_diff',
        ...entry,
      })
    } catch { /* best-effort Path B audit receipt */ }
    if (retroactiveCount > 0) {
      this.log(`policy-engine: Path B detected ${retroactiveCount} retroactive rule change(s) on ${repoKey} (auto-dispatch=${String(this.slotAdapters.getFeatureFlags().retroactiveSpecRecheckDispatch)})`)
      if (!this.getFeatureFlags().retroactiveSpecRecheckDispatch) return
      const openTargets = this.listOpenTargets?.(repoKey) ?? []
      const plan = this.slotAdapters.planRetroactiveSpecRecheck({
        diffs,
        inFlightTargets: openTargets,
      })
      if (plan.enabled && plan.matchedTargets.length > 0) {
        try {
          const recheckReceiptId = `pathb_recheck:${repoKey}:${nextCompiled.snapshot.snapshotId}:${recordedAt}`
          this.stateStore.saveAuditReceipt(repoKey, {
            receiptId: recheckReceiptId,
            kind: 'policy_retroactive_recheck_plan',
            repoKey,
            snapshotId: nextCompiled.snapshot.snapshotId,
            affectedTargets: plan.matchedTargets,
            recordedAt,
          })
        } catch { /* best-effort Path B recheck plan receipt */ }
        try {
          this.onRetroactiveRecheck?.({ repoKey, diffs, affectedTargets: plan.matchedTargets })
        } catch { this.log('policy-engine: failed to dispatch Path B recheck for ' + repoKey) }
      }
    }
  }

  /** Synchronizes optional `L-Repo` `slot_plugins` overrides through `GovernanceSlotAdapters.registerThirdPartyPluginManifest` (no-op when `thirdPartySlotManifestLoader` is OFF). */
  syncCompiledSlotPlugins(compiled: CompiledPolicy): void {
    const repoKey = compiled.snapshot.repoKey
    this.slotAdapters.clearRepoPlugins(repoKey)
    const slotPlugins = compiled.orchestration.slotPlugins
    if (!slotPlugins) return
    for (const override of Object.values(slotPlugins)) {
      try {
        this.slotAdapters.registerThirdPartyPluginManifest({
          pluginId: override.pluginId,
          version: override.version,
          slotId: override.slotId,
          requiresWriteToken: override.requiresWriteToken,
          readsFrom: override.readsFrom ?? [],
          writesTo: override.writesTo ?? [],
        }, repoKey)
      } catch (err) {
        this.log(`policy-engine: slot plugin registration rejected for ${override.slotId} (${override.pluginId}@${override.version}): ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  async refreshBaseline(params?: { readonly repoKey?: string; readonly targetBranch?: string; readonly baselineCommitSha?: string; readonly force?: boolean }): Promise<PolicyRefreshResult> {
    const repoKey = params?.repoKey?.trim() || this.currentRepoKey()
    const flight = JSON.stringify([repoKey, this.service.core.getRepoPolicyPath(repoKey), this.repoMutationGen.get(repoKey), params?.targetBranch, params?.baselineCommitSha, !params?.repoKey])
    const running = this.pendingRefreshes.get(flight)
    if (running) return running
    const request = this.refreshProtectedRepo(repoKey, params).finally(() => this.pendingRefreshes.delete(flight))
    this.pendingRefreshes.set(flight, request)
    return request
  }

  private readonly pendingRefreshes = new Map<string, Promise<PolicyRefreshResult>>()

  private async refreshProtectedRepo(repoKey: string, params?: { readonly repoKey?: string; readonly targetBranch?: string; readonly baselineCommitSha?: string; readonly force?: boolean }): Promise<PolicyRefreshResult> {
    const current = this.service.core.beginRefresh(repoKey)
    const gen = this.repoMutationGen.get(repoKey)
    const stale = (): PolicyRefreshResult => ({
      compiled: this.getCompiled(repoKey), usedFallback: true, changed: false, changedDomains: [], error: new Error('过期拉取已丢弃'),
    })
    const prevYaml = this.service.core.getRepoYaml(repoKey)
    let prevCompiled: CompiledPolicy | undefined
    try { prevCompiled = this.service.getCompiled(repoKey) } catch { prevCompiled = undefined }
    if (params?.force) this.detectedBranchByRepo.delete(repoKey)
    const targetBranch = await this.resolveDefaultBranchForRepo(repoKey, params?.targetBranch)
    if (!current() || gen !== this.repoMutationGen.get(repoKey)) return stale()
    const baselineCommitSha = params?.baselineCommitSha ?? `protected:${targetBranch}:${Date.now()}`
    const refreshCtx: { readonly repoKey: string; fetchedYaml?: string } = { repoKey }
    const res = await this.refreshContextStorage.run(refreshCtx, () =>
      this.service.refreshBaseline({
        repoKey,
        targetBranch,
        baselineCommitSha,
        force: params?.force,
      }),
    )
    if (!current() || gen !== this.repoMutationGen.get(repoKey)) return stale()
    const repoApplied = !res.usedFallback || res.error instanceof RosterRefreshError
    if (repoApplied) {
      this.recordAppliedPath(repoKey, refreshCtx.fetchedYaml ? this.service.core.getRepoPolicyPath(repoKey) : undefined)
      const imports = this.store.get(KV.policyEngine.importedRepoYamls)
      if (imports?.[repoKey.toLowerCase()]) {
        delete imports[repoKey.toLowerCase()]
        this.store.set(KV.policyEngine.importedRepoYamls, imports)
      }
    }
    const nowIso = new Date().toISOString()
    this.lastRepoSyncAtByRepo.set(repoKey, nowIso)
    this.lastRepoSyncErrorByRepo.set(repoKey, res.usedFallback && res.error ? res.error.message : undefined)
    const repoYamlChanged = repoApplied && prevYaml !== refreshCtx.fetchedYaml
    if (res.changed && repoApplied) {
      this.recordPathBDiffIfChanged(repoKey, prevCompiled, this.service.getCompiled(repoKey), nowIso)
    }
    if (repoApplied) {
      this.syncCompiledSlotPlugins(this.service.getCompiled(repoKey))
    }
    // Only project back to Store.settings() when remote `.community-workflow/policy.yaml` actually appeared,
    // changed, or was removed (never when a concurrent local `settings.pause()` / `settings.save()` raced
    // with an in-flight baseline fetch on a repo with no policy YAML change).
    if (repoYamlChanged) {
      this.syncEffectiveToStore(this.service.getCompiled(repoKey))
      this.bumpRevision()
    }
    // In dual-host projects (e.g. GitHub + GitCode bound to the same project), also refresh every peer repo equally.
    if (!params?.repoKey) {
      const secondaryRepos = this.activeRepoKeys().filter(k => k !== repoKey)
      for (const secondaryRepo of secondaryRepos) {
        await this.refreshBaseline({ repoKey: secondaryRepo, force: params?.force })
      }
    }
    return res
  }

  // ==========================================================================
  // Circuit Breaker, Eval-L1 Closed Loop, Draft Queue & Takeover / WriteLease
  // ==========================================================================

  listCircuits(): readonly CircuitRecord[] {
    return [...this.service.getCircuitBreaker().snapshot().values()]
  }

  tripCircuit(input: {
    readonly targetKey: CircuitTargetKey
    readonly targetMode: CircuitCappedMode
    readonly trippedBy: 'eval_engine' | 'human_emergency'
    readonly reason: string
  }): CircuitRecord {
    const rec = this.service.getCircuitBreaker().trip(input)
    this.stateStore.saveCircuit(rec)
    this.updateHealth(`Circuit tripped: ${rec.targetKey} -> ${rec.cappedMode}`)
    return rec
  }

  resetCircuit(input: {
    readonly targetKey: CircuitTargetKey
    readonly operatorLogin: string
    readonly auditReason: string
    readonly forceBeforeCooldown?: boolean
  }): { readonly ok: boolean; readonly errorCode?: 'UNAUTHORIZED' | 'COOLDOWN_ACTIVE' } {
    const role = this.resolveActorRole({ login: input.operatorLogin, isHuman: true })
    const res = this.service.getCircuitBreaker().resetByHuman({
      targetKey: input.targetKey,
      operatorLogin: input.operatorLogin,
      operatorIsAuthorizedMaintainer: role.role === 'admin' || role.role === 'maintainer',
      nowIso: new Date().toISOString(),
      auditReason: input.auditReason,
      forceBeforeCooldown: input.forceBeforeCooldown,
    })
    if (res.ok) {
      this.stateStore.deleteCircuit(input.targetKey)
      this.updateHealth(`Circuit reset: ${input.targetKey}`)
    }
    return res
  }

  /**
   * Eval-L1 Closed-Loop: records proactive scenario execution outcome (`ok: false` for false positive / failure).
   * Automatically trips the scenario's one-way circuit breaker (`auto -> draft -> shadow`) when rolling failure rate >= 40%.
   */
  recordEvalOutcome(scenarioId: ScenarioId, ok: boolean, reason?: string): { readonly tripped: boolean; readonly circuit?: CircuitRecord } {
    const history = this.evalHistory.get(scenarioId) ?? []
    history.push(ok)
    if (history.length > EVAL_CIRCUIT_WINDOW) history.splice(0, history.length - EVAL_CIRCUIT_WINDOW)
    this.evalHistory.set(scenarioId, history)

    if (history.length < 5) return { tripped: false }
    const failures = history.filter(v => !v).length
    if (failures / history.length < EVAL_CIRCUIT_FAILURE_RATIO) return { tripped: false }

    const currentMode: EgressMode = this.serviceRules().egress.scenarios[scenarioId]
    const targetMode: CircuitCappedMode = currentMode === 'auto' ? 'draft' : 'shadow'
    const circuit = this.tripCircuit({
      targetKey: `scenario:${scenarioId}`,
      targetMode,
      trippedBy: 'eval_engine',
      reason: reason ?? `Eval-L1 rolling failure rate ${failures}/${history.length} >= ${EVAL_CIRCUIT_FAILURE_RATIO * 100}%`,
    })
    return { tripped: true, circuit }
  }

  /** Read only, exact repository + typed target association. Never infer from summaries. */
  getTargetDecisionTrace(source: string, repoKey: string, kind: 'issue' | 'pr', number: number, ticketId?: string) {
    const drafts = this.stateStore.listDrafts({ repoKey, limit: 10000 }).filter(d =>
      d.repoKey === repoKey && (d.payload.targetNumber ?? d.payload.number) === number
      && Boolean(d.payload.isPull ?? d.payload.pull) === (kind === 'pr')
      && (d.payload.source === undefined || d.payload.source === source))
      .map(({ draftId, actionId, kind, scenarioId, status, routedMaintainers, coReviewers, createdAt, resolvedAt, resolvedBy, payload }) => {
        const rawBody = typeof payload.body === 'string' ? payload.body : typeof payload.proposedBody === 'string' ? payload.proposedBody : ''
        const cleanBody = rawBody
          .replace(/<!--[\s\S]*?-->/g, ' ')
          .replace(/^This is by an automated agent[^\n]*\n*/i, '')
          .replace(/^#{1,6}\s*/gm, '')
          .replace(/^\|\s*---[\s|:-]*$/gm, '')
          .replace(/\|/g, ' ')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/\s+/g, ' ')
          .trim()
        const parts: string[] = []
        if (typeof payload.login === 'string' && payload.login.trim()) parts.push(`拟指派责任人：@${payload.login.trim()}`)
        if (typeof payload.add === 'string' && payload.add.trim()) parts.push(`拟添加标签：${payload.add.trim()}`)
        if (typeof payload.remove === 'string' && payload.remove.trim()) parts.push(`拟移除标签：${payload.remove.trim()}`)
        if (payload.op === 'closeIssue' || payload.op === 'closePull') parts.push('拟执行关闭操作')
        if (cleanBody) parts.push(cleanBody.length > 260 ? `${cleanBody.slice(0, 259)}…` : cleanBody)
        const proposedSummary = parts.length > 0 ? parts.join(' ｜ ') : undefined
        return {
          draftId,
          actionId,
          kind,
          actionKind: typeof payload.actionKind === 'string' ? payload.actionKind : payload.op === 'publishReview' ? 'publish_review' : kind,
          plugin: typeof payload.plugin === 'string' ? payload.plugin : undefined,
          scenarioId,
          status,
          routedMaintainers,
          coReviewers,
          createdAt,
          resolvedAt,
          resolvedBy,
          ...(proposedSummary ? { proposedSummary } : {}),
        }
      })
    const decisions = this.stateStore.listDecisionsForTarget(source, repoKey, kind, number, ticketId)
      .map(({ id, source, trigger, verdict, allowed, reasonCode, effectiveEgressMode, blockingGate, gateChain, summary, recordedAt, scenarioId, actionKind, draftId, plugin }) =>
        ({ id, source, trigger, verdict, allowed, reasonCode, effectiveEgressMode, blockingGate, gateChain, summary, recordedAt, scenarioId, actionKind, draftId, plugin }))
    const session = [ticketId, ...this.targetTakeoverKeys(source, repoKey, kind, number)].filter((id): id is string => Boolean(id))
      .map(id => this.stateStore.getTakeoverSession(id)).find(t => t?.repoKey === repoKey && t.phase !== 'resumed')
    return { drafts, decisions, ...(session ? { takeover: { active: true as const, takenOverBy: session.operatorLogin,
      reason: session.reason ?? '', startedAt: session.startedAt } } : {}) }
  }

  listDrafts(status?: DraftQueueRecord['status'], limit = 50): readonly DraftQueueRecord[] {
    return this.stateStore.listDrafts({ repoKey: this.activeRepoKeys(), status, limit })
  }

  /**
   * Enqueues a maintainer-facing `assign_reviewer` pending draft when automated triage fails
   * (e.g. candidate lacks repository collaborator permission, author self-assign rejected, or no owner matched),
   * so maintainers receive a notification and can designate another assignee directly in the approval inbox.
   */
  enqueueTriageReassignmentDraft(input: {
    readonly repoKey: string
    readonly source: ForgeSource
    readonly number: number
    readonly pull: boolean
    readonly failedCandidates: readonly string[]
    readonly failureReason?: string
    readonly summary: string
    readonly authorLogin?: string
  }): { readonly draftId: string; readonly created: boolean; readonly suggestedAssignee: string } {
    const repoKey = input.repoKey?.trim() || this.currentRepoKey()
    const pending = this.stateStore.listDrafts({ repoKey, status: 'pending', limit: 200 })
    const existing = pending.find(d =>
      d.scenarioId === 'reviewer_recommendation'
      && (d.kind === 'assign_reviewer' || d.payload?.op === 'addAssignee')
      && Number(d.payload?.targetNumber ?? d.payload?.number) === input.number
      && Boolean(d.payload?.isPull ?? d.payload?.pull) === input.pull
      && (!d.payload?.source || d.payload.source === input.source),
    )
    if (existing) {
      return {
        draftId: existing.draftId,
        created: false,
        suggestedAssignee: typeof existing.payload?.login === 'string' ? existing.payload.login : '',
      }
    }

    const compiled = this.getCompiled(repoKey)
    const rbacMaintainers = compiled.service?.rbac?.maintainers ?? []
    const rbacAdmins = compiled.service?.rbac?.admins ?? []
    const sigCommitters = compiled.admission?.sigRoster?.committers ?? []
    const attentionFallbacks = compiled.egress?.attention?.moduleFallbacks?.['*'] ?? []
    const admissionFallbacks = compiled.service?.ingress?.sourceAdmission?.fallbackReviewers ?? []
    const routedMaintainers = [...new Set([
      ...rbacMaintainers,
      ...rbacAdmins,
      ...sigCommitters,
      ...attentionFallbacks,
      ...admissionFallbacks,
    ].map(x => x.trim()).filter(Boolean))]

    const failedLower = new Set(input.failedCandidates.map(c => c.trim().toLowerCase()).filter(Boolean))
    const authorLower = (input.authorLogin ?? '').trim().toLowerCase()
    const suggestedAssignee = routedMaintainers.find(candidate => {
      const lower = candidate.toLowerCase()
      if (failedLower.has(lower)) return false
      if (input.pull && authorLower && lower === authorLower) return false
      return true
    }) ?? ''

    const nowIso = new Date().toISOString()
    const draftId = `draft_triage_fail_${input.source}_${input.pull ? 'pr' : 'issue'}_${input.number}_${Date.now().toString(36)}`
    const place = input.pull ? 'pull' : 'issue'
    this.stateStore.enqueueDraft({
      draftId,
      repoKey,
      actionId: draftId,
      kind: 'assign_reviewer',
      scenarioId: 'reviewer_recommendation',
      routedMaintainers,
      coReviewers: [],
      payload: {
        op: 'addAssignee',
        source: input.source,
        number: input.number,
        targetNumber: input.number,
        pull: input.pull,
        isPull: input.pull,
        login: suggestedAssignee,
        failedCandidates: [...input.failedCandidates],
        ...(input.failureReason ? { failureReason: input.failureReason } : {}),
        reason: input.summary,
        plugin: 'workflow-triage',
        actionKind: 'assign_reviewer',
      },
      status: 'pending',
      createdAt: nowIso,
    })

    const nowMs = Date.now()
    const egressKey = `${input.source}:${place}:${input.number}:reviewer_recommendation`
    this.recentEgress.set(egressKey, {
      deliveryState: 'pending_review_draft',
      draftId,
      scenarioId: 'reviewer_recommendation',
      actionKind: 'assign_reviewer',
      routedMaintainers,
      reason: input.summary,
      at: nowMs,
    })
    this.recentEgress.set(`${input.source}:${place}:${input.number}`, {
      deliveryState: 'pending_review_draft',
      draftId,
      scenarioId: 'reviewer_recommendation',
      actionKind: 'assign_reviewer',
      routedMaintainers,
      reason: input.summary,
      at: nowMs,
    })
    return { draftId, created: true, suggestedAssignee }
  }

  /**
   * Enqueues a maintainer-facing pending approval draft proposing to start automated documentation fix
   * after an issue passes validity verification and is assigned to a maintainer.
   */
  enqueueAssistedFixProposalDraft(input: {
    readonly repoKey: string
    readonly source: ForgeSource
    readonly number: number
    readonly assignees: readonly string[]
    readonly suspectFiles?: readonly string[]
    readonly verificationSummary?: string
    readonly title?: string
  }): { readonly draftId: string; readonly created: boolean } {
    const repoKey = input.repoKey?.trim() || this.currentRepoKey()
    const existingList = this.stateStore.listDrafts({ repoKey, limit: 200 })
    const existing = existingList.find(d =>
      (d.status === 'pending' || d.status === 'approved')
      && d.payload?.op === 'startAssistedFix'
      && Number(d.payload?.targetNumber ?? d.payload?.number) === input.number
      && !Boolean(d.payload?.isPull ?? d.payload?.pull)
      && (!d.payload?.source || d.payload.source === input.source),
    )
    if (existing) {
      return { draftId: existing.draftId, created: false }
    }

    const compiled = this.getCompiled(repoKey)
    const cleanAssignees = [...new Set(input.assignees.map(x => x.trim()).filter(Boolean))]
    const routedMaintainers = cleanAssignees.length > 0
      ? cleanAssignees
      : [...new Set([
          ...(compiled.admission?.ownersMap?.get('') ?? []),
          ...(compiled.admission?.sigRoster?.maintainers ?? []),
          ...(compiled.egress?.attention?.moduleFallbacks?.['*'] ?? []),
          ...(compiled.service?.rbac?.maintainers ?? []),
          ...(compiled.service?.rbac?.admins ?? []),
        ].map(x => x.trim()).filter(Boolean))]

    const files = (input.suspectFiles ?? []).filter(Boolean)
    const defaultInstruction = [
      `请针对文档类 Issue #${input.number}${input.title ? `（${input.title}）` : ''} 执行自动文档修复并提交关联 PR。`,
      files.length ? `优先核对并更新文档路径：${files.join(', ')}。` : '',
      input.verificationSummary ? `核验依据：${input.verificationSummary}` : '',
    ].filter(Boolean).join(' ')
    const ownerText = cleanAssignees.length ? ` ${cleanAssignees.map(a => `@${a}`).join(' ')}` : ''
    const summary = `本 Issue 属于文档类问题且有效性验证通过，已分配责任人${ownerText}，请责任人${ownerText}审批是否启动自动修复（当前仅文档类 Issue 支持自动修复）。`
    const nowIso = new Date().toISOString()
    const draftId = `draft_assisted_fix_${input.source}_issue_${input.number}_${Date.now().toString(36)}`
    this.stateStore.enqueueDraft({
      draftId,
      repoKey,
      actionId: draftId,
      kind: 'push_branch',
      scenarioId: 'issue_auto_response',
      routedMaintainers,
      coReviewers: [],
      payload: {
        op: 'startAssistedFix',
        source: input.source,
        number: input.number,
        targetNumber: input.number,
        pull: false,
        isPull: false,
        isDocumentation: true,
        assignees: [...input.assignees],
        suspectFiles: files,
        ...(input.verificationSummary ? { verificationSummary: input.verificationSummary } : {}),
        instruction: defaultInstruction,
        reason: summary,
        plugin: 'assisted-fix',
        actionKind: 'start_assisted_fix',
      },
      status: 'pending',
      createdAt: nowIso,
    })
    return { draftId, created: true }
  }

  /**
   * Enqueues a maintainer approval proposal asking whether to launch AI incremental code review
   * right after a PR has been triaged and assigned a responsible owner (`op: 'startPrReview'`).
   * Deduplicated per `(repoKey, source, number, headSha)`.
   */
  enqueuePrReviewProposalDraft(input: {
    readonly repoKey?: string
    readonly source: 'github' | 'gitcode'
    readonly number: number
    readonly headSha: string
    readonly assignees: readonly string[]
    readonly title?: string
    readonly isAgentPr?: boolean
  }): { readonly draftId: string; readonly created: boolean } {
    const repoKey = input.repoKey?.trim() || this.currentRepoKey()
    const headSha = input.headSha.trim()
    const existingList = this.stateStore.listDrafts({ repoKey, limit: 200 })
    const existing = existingList.find(d =>
      (d.status === 'pending' || d.status === 'approved')
      && d.payload?.op === 'startPrReview'
      && Number(d.payload?.targetNumber ?? d.payload?.number) === input.number
      && Boolean(d.payload?.isPull ?? d.payload?.pull)
      && (!headSha || String(d.payload?.headSha ?? '').trim() === headSha)
      && (!d.payload?.source || d.payload.source === input.source),
    )
    if (existing) return { draftId: existing.draftId, created: false }
    // Supersede any older pending startPrReview drafts for a previous headSha on the same PR.
    for (const old of existingList) {
      if (
        old.status === 'pending'
        && old.payload?.op === 'startPrReview'
        && Number(old.payload?.targetNumber ?? old.payload?.number) === input.number
        && Boolean(old.payload?.isPull ?? old.payload?.pull)
        && (!old.payload?.source || old.payload.source === input.source)
      ) {
        this.stateStore.updateDraftStatus(old.draftId, 'rejected', 'system:superseded')
        this.pruneResolvedDraftFromCaches(old.draftId)
      }
    }

    const compiled = this.getCompiled(repoKey)
    const cleanAssignees = [...new Set(input.assignees.map(x => x.trim()).filter(Boolean))]
    const routedMaintainers = cleanAssignees.length > 0
      ? cleanAssignees
      : [...new Set([
          ...(compiled.admission?.ownersMap?.get('') ?? []),
          ...(compiled.admission?.sigRoster?.maintainers ?? []),
          ...(compiled.egress?.attention?.moduleFallbacks?.['*'] ?? []),
          ...(compiled.service?.rbac?.maintainers ?? []),
          ...(compiled.service?.rbac?.admins ?? []),
        ].map(x => x.trim()).filter(Boolean))]

    const ownerText = cleanAssignees.length ? cleanAssignees.map(a => `@${a}`).join(' ') : '仓库维护者'
    const originText = input.isAgentPr
      ? '本 PR 由 Issue 自动修复任务创建并已自动分配责任人'
      : '本 PR 已通过风控、规范检查与同根检查并已自动分配责任人'
    const summary = `${originText}（${ownerText}），请责任人（${ownerText}）决策是否立即开启多专家 AI 代码检视。`
    const nowIso = new Date().toISOString()
    const draftId = `draft_pr_review_${input.source}_pr_${input.number}_${(headSha || 'head').slice(0, 8)}_${Date.now().toString(36)}`
    this.stateStore.enqueueDraft({
      draftId,
      repoKey,
      actionId: draftId,
      kind: 'post_comment',
      scenarioId: 'pr_incremental_review',
      routedMaintainers,
      coReviewers: [],
      payload: {
        op: 'startPrReview',
        source: input.source,
        number: input.number,
        targetNumber: input.number,
        pull: true,
        isPull: true,
        headSha,
        isAgentPr: Boolean(input.isAgentPr),
        assignees: [...input.assignees],
        ...(input.title ? { title: input.title } : {}),
        reason: summary,
        plugin: 'review',
        actionKind: 'start_ai_review',
      },
      status: 'pending',
      createdAt: nowIso,
    })
    return { draftId, created: true }
  }

  /**
   * Enqueues a maintainer approval proposal after AI code review finishes on an Issue auto-fix PR,
   * asking whether to launch the AI worker to update PR code according to the review findings (`op: 'startPrAiCodeUpdate'`).
   */
  enqueuePrAiCodeUpdateDraft(input: {
    readonly repoKey?: string
    readonly source: 'github' | 'gitcode'
    readonly number: number
    readonly headSha: string
    readonly assignees: readonly string[]
    readonly title?: string
    readonly reviewSummary?: string
    readonly findingCount?: number
  }): { readonly draftId: string; readonly created: boolean } {
    const repoKey = input.repoKey?.trim() || this.currentRepoKey()
    const headSha = input.headSha.trim()
    const existingList = this.stateStore.listDrafts({ repoKey, limit: 200 })
    const existing = existingList.find(d =>
      (d.status === 'pending' || d.status === 'approved')
      && d.payload?.op === 'startPrAiCodeUpdate'
      && Number(d.payload?.targetNumber ?? d.payload?.number) === input.number
      && Boolean(d.payload?.isPull ?? d.payload?.pull)
      && (!headSha || String(d.payload?.headSha ?? '').trim() === headSha)
      && (!d.payload?.source || d.payload.source === input.source),
    )
    if (existing) return { draftId: existing.draftId, created: false }
    // Supersede any older pending startPrAiCodeUpdate drafts for a previous headSha on the same PR.
    for (const old of existingList) {
      if (
        old.status === 'pending'
        && old.payload?.op === 'startPrAiCodeUpdate'
        && Number(old.payload?.targetNumber ?? old.payload?.number) === input.number
        && Boolean(old.payload?.isPull ?? old.payload?.pull)
        && (!old.payload?.source || old.payload.source === input.source)
      ) {
        this.stateStore.updateDraftStatus(old.draftId, 'rejected', 'system:superseded')
        this.pruneResolvedDraftFromCaches(old.draftId)
      }
    }

    const compiled = this.getCompiled(repoKey)
    const cleanAssignees = [...new Set(input.assignees.map(x => x.trim()).filter(Boolean))]
    const routedMaintainers = cleanAssignees.length > 0
      ? cleanAssignees
      : [...new Set([
          ...(compiled.admission?.ownersMap?.get('') ?? []),
          ...(compiled.admission?.sigRoster?.maintainers ?? []),
          ...(compiled.egress?.attention?.moduleFallbacks?.['*'] ?? []),
          ...(compiled.service?.rbac?.maintainers ?? []),
          ...(compiled.service?.rbac?.admins ?? []),
        ].map(x => x.trim()).filter(Boolean))]

    const ownerText = cleanAssignees.length ? cleanAssignees.map(a => `@${a}`).join(' ') : '责任人'
    const reviewExcerpt = (input.reviewSummary ?? '').replace(/\s+/g, ' ').trim().slice(0, 260)
    const defaultInstruction = [
      `请根据 PR #${input.number}${input.title ? `（${input.title}）` : ''} 最新一轮 AI 代码检视意见修正代码并推送更新提交至当前 PR 分支。`,
      reviewExcerpt ? `检视摘要：${reviewExcerpt}` : '',
    ].filter(Boolean).join(' ')
    const summary = `Issue 自动修复 PR #${input.number} 已完成 AI 代码检视${typeof input.findingCount === 'number' && input.findingCount > 0 ? `（共 ${input.findingCount} 条检视意见）` : ''}，请责任人（${ownerText}）决策是否启动 AI 按检视意见自动更新代码。`
    const nowIso = new Date().toISOString()
    const draftId = `draft_pr_ai_update_${input.source}_pr_${input.number}_${(headSha || 'head').slice(0, 8)}_${Date.now().toString(36)}`
    this.stateStore.enqueueDraft({
      draftId,
      repoKey,
      actionId: draftId,
      kind: 'push_branch',
      scenarioId: 'pr_incremental_review',
      routedMaintainers,
      coReviewers: [],
      payload: {
        op: 'startPrAiCodeUpdate',
        source: input.source,
        number: input.number,
        targetNumber: input.number,
        pull: true,
        isPull: true,
        headSha,
        isAgentPr: true,
        assignees: [...input.assignees],
        ...(input.title ? { title: input.title } : {}),
        ...(reviewExcerpt ? { reviewSummary: reviewExcerpt } : {}),
        ...(typeof input.findingCount === 'number' ? { findingCount: input.findingCount } : {}),
        instruction: defaultInstruction,
        reason: summary,
        plugin: 'review',
        actionKind: 'start_ai_code_update',
      },
      status: 'pending',
      createdAt: nowIso,
    })
    return { draftId, created: true }
  }

  /**
   * Returns the real Gate ③ delivery/review state for a governance relay when Gate ③ enforcement
   * (or an active circuit/takeover) is active, so main-session summaries truthfully report
   * `pending_review_draft` / `shadow_only` / `intercepted` vs `executed`.
   */
  latestEgressForRelay(input: {
    readonly source: string
    readonly place: 'issue' | 'pull'
    readonly number: number
    readonly scenarioId?: ScenarioId
  }): RelayEgressState | undefined {
    const hasActiveCircuits = this.service.getCircuitBreaker().snapshot().size > 0
    const hasActiveTakeovers = this.activeTakeoverTickets.size > 0
    if (!this.gate3Enforced && this.sourceMode !== 'repo-strict' && !this.hasEgressCeiling() && !hasActiveCircuits && !hasActiveTakeovers && !this.getFeatureFlags().livePlatformPermissionCheck) {
      return undefined
    }
    const nowMs = Date.now()
    const scopedKey = input.scenarioId ? `${input.source}:${input.place}:${input.number}:${input.scenarioId}` : undefined
    const exactHit = scopedKey ? this.recentEgress.get(scopedKey) : undefined
    if (exactHit && nowMs - exactHit.at < 120_000) {
      const { at: _at, ...rest } = exactHit
      void _at
      return rest
    }
    const fallbackHit = this.recentEgress.get(`${input.source}:${input.place}:${input.number}`)
    // When scenarioId is omitted (e.g. explicit `@agent 关闭/拒绝`), a fresh `executed` hit must not be
    // masked by an unrelated pending draft (such as startAssistedFix or startPrReview) on the same target.
    if (!input.scenarioId && fallbackHit && nowMs - fallbackHit.at < 15_000 && fallbackHit.deliveryState === 'executed') {
      const { at: _at, ...rest } = fallbackHit
      void _at
      return rest
    }
    // Fallback to durable SQLite pending drafts for this exact target & scenario
    const pending = this.listDrafts('pending', 100).find(d => {
      const rawTarget = d.payload.targetNumber ?? d.payload.number
      const num = typeof rawTarget === 'number' ? rawTarget : Number(rawTarget)
      const pullFlag = Boolean(d.payload.isPull ?? d.payload.pull)
      const dSource = typeof d.payload.source === 'string' ? d.payload.source : undefined
      if (num !== input.number || pullFlag !== (input.place === 'pull')) return false
      if (dSource && dSource !== input.source) return false
      if (input.scenarioId && d.scenarioId && d.scenarioId !== input.scenarioId) return false
      return true
    })
    if (pending) {
      return {
        deliveryState: 'pending_review_draft',
        draftId: pending.draftId,
        ...(pending.scenarioId ? { scenarioId: pending.scenarioId } : {}),
        actionKind: pending.kind,
        routedMaintainers: pending.routedMaintainers,
      }
    }
    if (fallbackHit && nowMs - fallbackHit.at < 15_000 && (!input.scenarioId || !fallbackHit.scenarioId || fallbackHit.scenarioId === input.scenarioId)) {
      const { at: _at, ...rest } = fallbackHit
      void _at
      return rest
    }
    if (input.scenarioId) {
      const mode = this.serviceRules().egress.scenarios[input.scenarioId]
      if (mode === 'shadow') return { deliveryState: 'shadow_only', scenarioId: input.scenarioId }
      if (mode === 'auto') return { deliveryState: 'executed', scenarioId: input.scenarioId }
    }
    return undefined
  }

  /** A missing provider, unreadable permission or platform error never becomes a live grant. */
  private async hasLiveWritePermission(forge: Forge, login: string): Promise<boolean> {
    try {
      return await forge.hasRepositoryWrite?.(login) === true
    } catch {
      return false
    }
  }

  /** Use only a current binding for this draft. Legacy drafts without a source need one unambiguous match. */
  private resolveDraftForge(repoKey: string, source?: ForgeSource): Forge | undefined {
    const registry = this.getForges?.()
    const sources: readonly ForgeSource[] = source ? [source] : ['github', 'gitcode']
    const matches: Forge[] = []
    for (const id of sources) {
      const current = this.getForges ? registry?.get(id) : this.rawForgeBySource.get(id)
      if (!current || current.source !== id || current.repository.trim().toLowerCase() !== repoKey.trim().toLowerCase()) continue
      const raw = this.rawForgeBySource.get(id)
      // Unwrap only the current provider's exact decorator, never a stale cached token for that platform.
      matches.push(raw && this.gatedForgeCache.get(raw) === (current as unknown) ? raw : current)
    }
    return matches.length === 1 ? matches[0] : undefined
  }

  /**
   * A flipped check conclusion replaces the current check comment when that comment is still
   * the latest on the thread. A later human reply stays above it, and the new conclusion is appended.
   */
  private async findSupersededCommentId(
    forge: Forge,
    targetNumber: number,
    isPull: boolean,
    body: string,
    commentId: unknown,
  ): Promise<number | string | undefined> {
    const preferred = typeof commentId === 'number' || typeof commentId === 'string' ? commentId : undefined
    const marker = body.includes('<!-- dsh-superagent-issue-check -->')
      ? '<!-- dsh-superagent-issue-check -->'
      : body.includes('<!-- dsh-superagent-pr-check -->')
        ? '<!-- dsh-superagent-pr-check -->'
        : undefined
    if (!marker && preferred === undefined) return undefined
    // A failed read cannot establish either authorship or the latest reply. Keep the draft pending.
    const comments = await forge.comments(targetNumber, isPull)
    const ordered = comments
      .map((comment, index) => ({ comment, index }))
      .sort((a, b) => (a.comment.at ?? '').localeCompare(b.comment.at ?? '') || (a.comment.id - b.comment.id) || (a.index - b.index))
    const matchesId = (entry: { comment: ForgeComment }) => preferred !== undefined && (
      entry.comment.rawId === preferred
      || entry.comment.id === preferred
      || String(entry.comment.rawId ?? entry.comment.id) === String(preferred)
    )
    const target = ordered.find(matchesId) ?? (marker ? ordered.filter(entry => entry.comment.text.includes(marker)).at(-1) : undefined)
    if (!target || ordered.at(-1) !== target) return undefined
    const self = forge.login?.trim()
    const actor = target.comment.actor?.trim()
    if (!self || (forge.source === 'github' ? actor?.toLowerCase() !== self.toLowerCase() : actor !== self)) return undefined
    if (marker && !target.comment.text.includes(marker)) return undefined
    return target.comment.rawId ?? target.comment.id
  }

  async resolveDraft(input: {
    readonly draftId: string
    readonly decision: 'approved' | 'rejected'
    readonly operatorLogin: string
    readonly editedBody?: string
    readonly override?: DraftDecisionOverride
    readonly cascadeSiblings?: boolean
    readonly changedPaths?: readonly string[]
  }): Promise<{ readonly ok: boolean; readonly draft?: DraftQueueRecord; readonly cascadedDraftIds?: readonly string[]; readonly unblockedGate?: boolean; readonly deliveryNote?: string; readonly error?: string; readonly code?: string; readonly details?: Record<string, unknown> }> {
    const repoKeys = this.activeRepoKeys()
    const allPending = this.stateStore.listDrafts({ repoKey: repoKeys, status: 'pending', limit: -1 })
    const existing = allPending.find(d => d.draftId === input.draftId)
      ?? this.stateStore.listDrafts({ repoKey: repoKeys, limit: -1 }).find(d => d.draftId === input.draftId)
    if (!existing) return { ok: false, error: 'Draft not found' }
    const existingIsPull = Boolean(existing.payload?.isPull ?? existing.payload?.pull)
    const existingRawTarget = existing.payload?.targetNumber ?? existing.payload?.number
    const existingTargetNum = typeof existingRawTarget === 'number'
      ? existingRawTarget
      : (typeof existingRawTarget === 'string' && /^\d+$/.test(existingRawTarget.trim()) ? Number(existingRawTarget.trim()) : undefined)
    const existingSource = existing.payload?.source === 'gitcode' || existing.payload?.source === 'github'
      ? (existing.payload.source as ForgeSource)
      : undefined
    const operatorLower = input.operatorLogin.trim().toLowerCase()
    const routedToOperator = existing.routedMaintainers.some(m => m.trim().toLowerCase() === operatorLower)
    const compiledForAuth = this.getCompiled(existing.repoKey)
    const actorRoleForAuth = this.resolveActorRole({ login: input.operatorLogin, isHuman: true }, existing.repoKey)
    const isKnownCommitter = Boolean(
      compiledForAuth.admission?.sigRoster?.committers?.some(c => c.trim().toLowerCase() === operatorLower)
      || actorRoleForAuth.isCommitter
      || actorRoleForAuth.isMaintainer
      || (compiledForAuth.egress?.attention?.moduleFallbacks?.['*'] ?? []).some(m => m.trim().toLowerCase() === operatorLower),
    )
    const existingOp = typeof existing.payload?.op === 'string' ? existing.payload.op : undefined
    // Issues have no `changedPaths`, so path-scoped Committers routed to an Issue governance draft
    // (triage reassignment, doc assisted-fix, dedup, missing-info, auto-response, stale) are authorized.
    // Likewise, when a Committer is the explicitly assigned responsible owner of a PR, allow them to resolve
    // owner-targeted startPrReview / startPrAiCodeUpdate proposals without emitting a spurious DENY audit log.
    const allowRoutedOwnerApproval = routedToOperator && isKnownCommitter && (
      !existingIsPull || existingOp === 'startPrReview' || existingOp === 'startPrAiCodeUpdate'
    )
    if (!allowRoutedOwnerApproval) {
      let auth = this.authorizeAction({
        actor: { login: input.operatorLogin, isHuman: true },
        action: 'governance.draft_approve',
        ...(input.changedPaths?.length ? { changedPaths: input.changedPaths } : {}),
      }, { repoKey: existing.repoKey })
      if (!auth.allowed && auth.reasonCode === 'COMMITTER_OUT_OF_PATH_SCOPE' && existingIsPull && existingTargetNum && !input.changedPaths?.length) {
        const prForge = this.resolveDraftForge(existing.repoKey, existingSource)
        const fetchedPaths = prForge ? await prForge.changedPaths(existingTargetNum).catch(() => [] as string[]) : []
        if (fetchedPaths.length > 0) {
          auth = this.authorizeAction({
            actor: { login: input.operatorLogin, isHuman: true },
            action: 'governance.draft_approve',
            changedPaths: fetchedPaths,
          }, { repoKey: existing.repoKey })
        }
      }
      if (!auth.allowed) {
        return { ok: false, error: `Unauthorized (${auth.reasonCode}): maintainer or admin role required` }
      }
    }
    const lockKey = `${existing.repoKey}:${existing.payload.source ?? ''}:${existing.draftId}`
    const handled = (operator: string | undefined, at: string | undefined, decision: string) => ({
      ok: false, code: 'DRAFT_ALREADY_HANDLED',
      error: decision === 'processing'
        ? `该待审事项正由 @${operator ?? '其他维护者'} 处理中，请稍候刷新查看最新状态。`
        : `该待审事项已由 @${operator ?? '其他维护者'} 处理完成，无需重复操作。`,
      details: { handledBy: operator, handledAt: at, handledDecision: decision },
    })
    const busy = inFlightDraftResolutions.get(lockKey)
    if (busy) return handled(busy.operator, busy.startedAt, 'processing')
    const claims = [lockKey]
    inFlightDraftResolutions.set(lockKey, { operator: input.operatorLogin, startedAt: new Date().toISOString() })
    try {
      // Re-read draft status after acquiring lock (closes TOCTOU window across async `changedPaths`).
      const freshExisting = this.stateStore.listDrafts({ repoKey: existing.repoKey, limit: -1 }).find(d => d.draftId === input.draftId)
      if (!freshExisting) return { ok: false, error: 'Draft not found' }
      if (freshExisting.status !== 'pending') return handled(freshExisting.resolvedBy, freshExisting.resolvedAt, freshExisting.status)

      const explicitSource = existing.payload.source === 'gitcode' || existing.payload.source === 'github'
        ? (existing.payload.source as ForgeSource)
        : undefined
      if (existing.payload.source !== undefined && !explicitSource) return { ok: false, error: 'Unsupported draft source' }
      const op = typeof existing.payload.op === 'string' ? existing.payload.op : undefined
      const rawTarget = existing.payload.targetNumber ?? existing.payload.number
      const targetNumber = typeof rawTarget === 'number'
        ? rawTarget
        : (typeof rawTarget === 'string' && /^\d+$/.test(rawTarget.trim()) ? Number(rawTarget.trim()) : undefined)
      const isPull = Boolean(existing.payload.isPull ?? existing.payload.pull)
      const outcome = input.override?.outcome?.trim() || undefined
      const UNBLOCK_OUTCOMES = new Set(['pass_and_continue', 'allow_bypass', 'keep_independent', 'keep_all_linked', 'keep_open'])
      const isFlipUnblock = Boolean(outcome && UNBLOCK_OUTCOMES.has(outcome))
      const isDeclineStartOp = (op === 'startAssistedFix' && outcome === 'decline_assisted_fix')
        || (op === 'startPrReview' && outcome === 'skip_ai_review')
        || (op === 'startPrAiCodeUpdate' && outcome === 'skip_ai_code_update')
      const skipPublicWrite = Boolean(input.override?.skipPublicWrite || outcome === 'skip_publish' || isDeclineStartOp)
      const splitLabels = (raw: unknown): readonly string[] => typeof raw === 'string'
        ? raw.split(',').map(s => s.trim()).filter(Boolean)
        : []

      // Identify sibling pending drafts belonging to the exact same (repoKey, source, targetNumber, isPull, scenarioId) step
      const findSiblingPending = (): readonly DraftQueueRecord[] => {
        if (targetNumber === undefined || !existing.scenarioId) return []
        return allPending.filter(other => {
          if (other.draftId === existing.draftId || other.status !== 'pending') return false
          if (other.repoKey !== existing.repoKey || other.scenarioId !== existing.scenarioId) return false
          const otherSource = other.payload.source === 'gitcode' || other.payload.source === 'github' ? other.payload.source : undefined
          if (otherSource !== explicitSource || other.payload.source !== existing.payload.source) return false
          const otherRawTarget = other.payload.targetNumber ?? other.payload.number
          const otherTarget = typeof otherRawTarget === 'number'
            ? otherRawTarget
            : (typeof otherRawTarget === 'string' && /^\d+$/.test(otherRawTarget.trim()) ? Number(otherRawTarget.trim()) : undefined)
          const otherPull = Boolean(other.payload.isPull ?? other.payload.pull)
          return otherTarget === targetNumber && otherPull === isPull
        })
      }
      const willCascade = input.decision === 'rejected' || isFlipUnblock || skipPublicWrite || input.override !== undefined
      const siblings = input.cascadeSiblings === false ? [] : findSiblingPending()
      const isComment = op === 'comment' || op === 'updateComment' || (!op && existing.kind === 'post_comment')
      const isDedupCloseOutcome = outcome === 'confirm_duplicate' || outcome === 'close_current'
      const companionActions = input.decision === 'approved' && isComment && !isFlipUnblock && !skipPublicWrite
        && !input.override?.addLabels?.trim() && !input.override?.removeLabels?.trim()
        ? siblings.filter(sib => sib.payload.op === 'setLabels' || (!sib.payload.op && sib.kind === 'set_labels')
          || (isDedupCloseOutcome && (sib.payload.op === 'closeIssue' || sib.payload.op === 'closePull')))
        : []
      const cascadingDrafts = willCascade ? siblings : companionActions
      // Claim executed companions as well as status-only cascades before any await.
      for (const sibling of cascadingDrafts) {
        const key = `${sibling.repoKey}:${sibling.payload.source ?? ''}:${sibling.draftId}`
        const busySibling = inFlightDraftResolutions.get(key)
        if (busySibling) return handled(busySibling.operator, busySibling.startedAt, 'processing')
        inFlightDraftResolutions.set(key, { operator: input.operatorLogin, startedAt: new Date().toISOString() })
        claims.push(key)
      }

      const forge = this.resolveDraftForge(existing.repoKey, explicitSource)
      const isRejectedBlockingDraft = input.decision === 'rejected' && (
        existing.scenarioId === 'intake_coarse_screening'
        || existing.scenarioId === 'issue_root_cause_dedup'
        || (existing.scenarioId === 'issue_missing_info' && !String(existing.payload.add ?? '').includes('passed'))
      )
      // A rejected blocking draft or a private override can resume the workflow
      // without a direct platform write. Re-check those transitions before changing state.
      const willPublish = input.decision === 'approved' && !skipPublicWrite
      const affectsWorkflow = willPublish || isRejectedBlockingDraft || isFlipUnblock
      const isFrozen = affectsWorkflow
        ? this.draftTakeoverGuard([existing, ...cascadingDrafts], existing.repoKey, explicitSource ?? forge?.source, targetNumber, isPull)
        : () => false
      const frozen = { ok: false, code: 'TAKEOVER_ACTIVE', error: '该事项发生人工接管，本次操作已停止，草稿仍待审。' } as const
      if (isFrozen()) return frozen
      if (this.getFeatureFlags().livePlatformPermissionCheck && affectsWorkflow) {
        if (!forge || !await this.hasLiveWritePermission(forge, input.operatorLogin)) {
          return { ok: false, code: 'LIVE_PERMISSION_UNVERIFIED', error: '无法确认审批人在目标仓库的当前写权限，草稿仍待审。' }
        }
        // Permission reads are asynchronous. A takeover may have started during the request.
        if (isFrozen()) return frozen
      }

      let deliveredAddLabels: readonly string[] | undefined
      let deliveredRemoveLabels: readonly string[] | undefined
      let deliveredOp = op ?? existing.kind
      let deliveryNote: string | undefined = isDeclineStartOp
        ? (op === 'startPrReview'
          ? '已确认跳过本次 AI 代码检视，转交责任人人工检视。'
          : op === 'startPrAiCodeUpdate'
            ? '已确认暂不启动 AI 更新代码，转交维护者人工处理或合入。'
            : '已暂不启动文档自动修复，转交人工跟进。')
        : undefined

      if (willPublish) {
        const effectiveBody = typeof input.editedBody === 'string' ? input.editedBody : existing.payload.body
        if (!forge) {
          return { ok: false, error: 'Cannot deliver approved draft: missing forge' }
        }
        if (op !== 'updateComment' && targetNumber === undefined) {
          return { ok: false, error: 'Cannot deliver approved draft: missing targetNumber' }
        }
        const delivery = () => ({
          source: forge.source,
          repo: forge.repository,
          ...(targetNumber !== undefined ? { targetNumber } : {}),
          isPull,
          op: (deliveredOp === 'closeIssue' || deliveredOp === 'closePull' || deliveredOp === 'merge')
            ? deliveredOp
            : (deliveredAddLabels || deliveredRemoveLabels ? 'setLabels' : deliveredOp),
          ...(deliveredAddLabels ? { addLabels: deliveredAddLabels } : {}),
          ...(deliveredRemoveLabels ? { removeLabels: deliveredRemoveLabels } : {}),
        })
        const interrupted = () => deliveredAddLabels || deliveredRemoveLabels
          ? { ...frozen, error: `平台标签已更新。${frozen.error}`, details: { delivered: delivery() } }
          : frozen
        let closedByCompanion = false
        const applyApprovedLabels = async (): Promise<boolean> => {
          if (targetNumber === undefined) return false
          const rawOverrideAdd = input.override?.addLabels?.trim() ?? ''
          const rawOverrideRemove = input.override?.removeLabels?.trim() ?? ''
          const contradictsBlockingOutcome = (
            (outcome === 'confirm_block' && existing.scenarioId === 'issue_missing_info'
              && splitLabels(rawOverrideAdd).some(l => l.toLowerCase() === 'issue-check-passed')
              && !splitLabels(rawOverrideAdd).some(l => l.toLowerCase() === 'issue-check-failed'))
            || (outcome === 'confirm_block' && existing.scenarioId === 'intake_coarse_screening' && isPull
              && splitLabels(rawOverrideAdd).some(l => l.toLowerCase() === 'pr-check-passed')
              && !splitLabels(rawOverrideAdd).some(l => l.toLowerCase() === 'pr-check-failed'))
            || (outcome === 'confirm_block' && existing.scenarioId === 'intake_coarse_screening' && !isPull
              && splitLabels(rawOverrideAdd).some(l => l.toLowerCase() === 'guard-override')
              && !splitLabels(rawOverrideAdd).some(l => l.toLowerCase() === 'needs-human-review'))
            || (isDedupCloseOutcome && existing.scenarioId === 'issue_root_cause_dedup'
              && splitLabels(rawOverrideAdd).some(l => l.toLowerCase() === 'dedup-override')
              && !splitLabels(rawOverrideAdd).some(l => l.toLowerCase() === 'duplicate'))
          )
          const overrideAdd = contradictsBlockingOutcome ? '' : rawOverrideAdd
          const overrideRemove = contradictsBlockingOutcome ? '' : rawOverrideRemove
          if (overrideAdd || overrideRemove) {
            if (isFrozen()) return true
            await forge.setLabels(targetNumber, overrideAdd, overrideRemove, undefined, isPull)
            deliveredAddLabels = splitLabels(overrideAdd)
            deliveredRemoveLabels = splitLabels(overrideRemove)
            return false
          }
          let appliedCompanionLabel = false
          for (const sib of companionActions) {
            const sibOp = typeof sib.payload.op === 'string' ? sib.payload.op : undefined
            if (sibOp === 'setLabels' || (!sibOp && sib.kind === 'set_labels')) {
              const add = typeof sib.payload.add === 'string' ? sib.payload.add : ''
              const remove = typeof sib.payload.remove === 'string' ? sib.payload.remove : ''
              if (add || remove) {
                if (isFrozen()) return true
                await forge.setLabels(targetNumber, add, remove, undefined, isPull)
                deliveredAddLabels = splitLabels(add)
                deliveredRemoveLabels = splitLabels(remove)
                appliedCompanionLabel = true
              }
            } else if (sibOp === 'closeIssue' && isDedupCloseOutcome) {
              const reason = sib.payload.reason === 'completed' || sib.payload.reason === 'not_planned' ? sib.payload.reason : undefined
              if (isFrozen()) return true
              await forge.closeIssue(targetNumber, reason)
              deliveredOp = 'closeIssue'
              closedByCompanion = true
            } else if (sibOp === 'closePull' && isDedupCloseOutcome) {
              if (isFrozen()) return true
              await forge.closePull(targetNumber)
              deliveredOp = 'closePull'
              closedByCompanion = true
            }
          }
          if (!appliedCompanionLabel && (contradictsBlockingOutcome || (outcome === 'close_current' && existing.scenarioId === 'issue_root_cause_dedup'))) {
            const fallbackAdd = existing.scenarioId === 'issue_missing_info'
              ? 'issue-check-failed'
              : existing.scenarioId === 'intake_coarse_screening'
                ? (isPull ? 'pr-check-failed' : 'needs-human-review')
                : 'duplicate'
            const fallbackRemove = existing.scenarioId === 'issue_missing_info'
              ? 'issue-check-passed'
              : existing.scenarioId === 'intake_coarse_screening'
                ? (isPull ? 'pr-check-passed' : 'guard-override')
                : 'dedup-override'
            if (isFrozen()) return true
            await forge.setLabels(targetNumber, fallbackAdd, fallbackRemove, undefined, isPull)
            deliveredAddLabels = splitLabels(fallbackAdd)
            deliveredRemoveLabels = splitLabels(fallbackRemove)
          }
          return false
        }
        const closeCurrentIfRequested = async (): Promise<boolean> => {
          if (existing.scenarioId !== 'issue_root_cause_dedup' || outcome !== 'close_current' || targetNumber === undefined || closedByCompanion) {
            return false
          }
          if (isFrozen()) return true
          if (isPull) {
            await forge.closePull(targetNumber)
            deliveredOp = 'closePull'
          } else {
            await forge.closeIssue(targetNumber, 'not_planned')
            deliveredOp = 'closeIssue'
          }
          closedByCompanion = true
          // Mirror high-confidence automatic dedup behavior: also notify the canonical target Issue/PR when referenced.
          const refSource = `${typeof existing.payload.body === 'string' ? existing.payload.body : ''}\n${typeof input.editedBody === 'string' ? input.editedBody : ''}`
          const refNums = [...refSource.matchAll(/#([1-9]\d*)/g)]
            .map(m => Number(m[1]))
            .filter(n => Number.isSafeInteger(n) && n > 0 && n !== targetNumber)
          const canonicalTargetNum = refNums[0]
          if (canonicalTargetNum !== undefined && !isFrozen()) {
            const targetNotice = duplicateTargetNoticeComment({
              sourceNumber: targetNumber,
              author: input.operatorLogin,
              reason: `经维护者 @${input.operatorLogin} 审核确认与本单同根重复并已关闭。`,
              closed: true,
              pull: isPull,
            })
            await forge.comment(canonicalTargetNum, targetNotice, isPull).catch(err =>
              this.log(`dedup close_current target notice #${canonicalTargetNum} failed: ${err instanceof Error ? err.message : String(err)}`))
          }
          return false
        }
        let deliveryComplete = false
        try {
          if (isFlipUnblock && targetNumber !== undefined) {
            // Maintainer explicitly overruled AI's blocking conclusion and chose to pass/allow this item.
            let flipAdd = input.override?.addLabels?.trim() ?? ''
            let flipRemove = input.override?.removeLabels?.trim() ?? ''
            if (!flipAdd && !flipRemove) {
              if (existing.scenarioId === 'issue_missing_info' && outcome === 'pass_and_continue') {
                flipAdd = 'issue-check-passed'
                flipRemove = 'issue-check-failed'
              } else if (existing.scenarioId === 'intake_coarse_screening' && isPull && outcome === 'pass_and_continue') {
                flipAdd = 'pr-check-passed'
                flipRemove = 'pr-check-failed'
              } else if (existing.scenarioId === 'intake_coarse_screening' && outcome === 'allow_bypass') {
                flipAdd = 'guard-override'
                flipRemove = 'needs-human-review'
              } else if (existing.scenarioId === 'issue_root_cause_dedup' && outcome === 'keep_independent') {
                flipAdd = 'dedup-override'
                flipRemove = 'duplicate'
              } else if (existing.scenarioId === 'issue_root_cause_dedup' && outcome === 'keep_all_linked') {
                flipRemove = 'duplicate'
              } else if (existing.scenarioId === 'stale_lifecycle' && outcome === 'keep_open') {
                flipRemove = 'stale'
              }
            }
            if (flipAdd || flipRemove) {
              if (isFrozen()) return frozen
              await forge.setLabels(targetNumber, flipAdd, flipRemove, undefined, isPull)
              deliveredOp = 'setLabels'
              deliveredAddLabels = splitLabels(flipAdd)
              deliveredRemoveLabels = splitLabels(flipRemove)
            }
            // Decide which comment can be edited before the final synchronous authorization check.
            const flipCommentBody = (typeof input.editedBody === 'string' && input.editedBody.trim())
              ? input.editedBody.trim()
              : (outcome === 'keep_all_linked' && typeof existing.payload.body === 'string' && existing.payload.body.trim()
                  ? existing.payload.body.trim()
                  : '')
            if (flipCommentBody) {
              if (isFrozen()) return interrupted()
              const commentId = await this.findSupersededCommentId(forge, targetNumber, isPull, flipCommentBody, existing.payload.commentId)
              if (isFrozen()) return interrupted()
              if (commentId !== undefined) await forge.updateComment(commentId, flipCommentBody, isPull)
              else await forge.comment(targetNumber, flipCommentBody, isPull)
            }
          } else if (op === 'updateComment') {
            const commentId = existing.payload.commentId
            if ((typeof commentId !== 'number' && typeof commentId !== 'string') || typeof effectiveBody !== 'string') {
              return { ok: false, error: 'Cannot deliver approved updateComment draft: missing commentId or body' }
            }
            await forge.updateComment(commentId, effectiveBody, isPull)
            if (await applyApprovedLabels()) return interrupted()
            if (await closeCurrentIfRequested()) return interrupted()
          } else if (op === 'publishReview') {
            const headSha = existing.payload.headSha
            const rawPost = existing.payload.post as Record<string, unknown> | undefined
            if (typeof headSha !== 'string' || !rawPost || typeof rawPost !== 'object') {
              return { ok: false, error: 'Cannot deliver approved publishReview draft: missing headSha or post' }
            }
            let mergedReviewBody: string | undefined
            if (typeof input.editedBody === 'string' && input.editedBody.trim()) {
              const origBody = typeof rawPost.body === 'string' ? rawPost.body : ''
              const preservedMarkers = [...origBody.matchAll(/<!--\s*dsh-superagent-[a-z0-9:_-]+\s*-->/gi)]
                .map(m => m[0])
                .filter(m => !input.editedBody!.includes(m))
              const cleanedEdited = input.editedBody.trim().replace(/(?:This is by an automated agent,\s*not a human\.\s*){2,}/gi, 'This is by an automated agent, not a human.\n\n')
              mergedReviewBody = preservedMarkers.length > 0
                ? `${cleanedEdited}\n\n${preservedMarkers.join('\n')}`
                : cleanedEdited
            }
            const effectivePost = {
              ...rawPost,
              ...(input.override?.reviewEvent ? { event: input.override.reviewEvent } : {}),
              ...(mergedReviewBody ? { body: mergedReviewBody } : {}),
            } as Parameters<Forge['publishReview']>[2]
            const files = await forge.pullFiles(targetNumber!)
            if (isFrozen()) return frozen
            await forge.publishReview(targetNumber!, headSha, effectivePost, files)
          } else if (op === 'comment' || (!op && existing.kind === 'post_comment')) {
            if (typeof effectiveBody !== 'string') {
              return { ok: false, error: 'Cannot deliver approved comment draft: missing body' }
            }
            await forge.comment(targetNumber!, effectiveBody, isPull)
            if (await applyApprovedLabels()) return interrupted()
            if (await closeCurrentIfRequested()) return interrupted()
          } else if (op === 'setLabels' || (!op && existing.kind === 'set_labels')) {
            const rawAdd = input.override?.addLabels !== undefined
              ? input.override.addLabels
              : (typeof existing.payload.add === 'string' ? existing.payload.add : '')
            const rawRemove = input.override?.removeLabels !== undefined
              ? input.override.removeLabels
              : (typeof existing.payload.remove === 'string' ? existing.payload.remove : '')
            const contradictsBlocking = (
              (outcome === 'confirm_block' && existing.scenarioId === 'issue_missing_info'
                && splitLabels(rawAdd).some(l => l.toLowerCase() === 'issue-check-passed')
                && !splitLabels(rawAdd).some(l => l.toLowerCase() === 'issue-check-failed'))
              || (outcome === 'confirm_block' && existing.scenarioId === 'intake_coarse_screening' && isPull
                && splitLabels(rawAdd).some(l => l.toLowerCase() === 'pr-check-passed')
                && !splitLabels(rawAdd).some(l => l.toLowerCase() === 'pr-check-failed'))
              || (outcome === 'confirm_block' && existing.scenarioId === 'intake_coarse_screening' && !isPull
                && splitLabels(rawAdd).some(l => l.toLowerCase() === 'guard-override')
                && !splitLabels(rawAdd).some(l => l.toLowerCase() === 'needs-human-review'))
              || (isDedupCloseOutcome && existing.scenarioId === 'issue_root_cause_dedup'
                && splitLabels(rawAdd).some(l => l.toLowerCase() === 'dedup-override')
                && !splitLabels(rawAdd).some(l => l.toLowerCase() === 'duplicate'))
            )
            const add = contradictsBlocking
              ? (typeof existing.payload.add === 'string' ? existing.payload.add : '')
              : rawAdd
            const remove = contradictsBlocking
              ? (typeof existing.payload.remove === 'string' ? existing.payload.remove : '')
              : rawRemove
            await forge.setLabels(targetNumber!, add, remove, undefined, isPull)
            deliveredAddLabels = splitLabels(add)
            deliveredRemoveLabels = splitLabels(remove)
            if (typeof input.editedBody === 'string' && input.editedBody.trim()) {
              if (isFrozen()) return interrupted()
              await forge.comment(targetNumber!, input.editedBody.trim(), isPull)
            }
            if (await closeCurrentIfRequested()) return interrupted()
          } else if (op === 'addAssignee' || (!op && existing.kind === 'assign_reviewer')) {
            const targetLogin = (input.override?.assigneeLogin ?? (typeof existing.payload.login === 'string' ? existing.payload.login : '')).trim().replace(/^@+/, '')
            if (!targetLogin) {
              return {
                ok: false,
                code: 'DRAFT_DELIVERY_FAILED',
                error: '责任人账号不能为空。当前评审项已保留，请填写有效的责任人账号后重新确认执行。',
                details: { failedField: 'assigneeLogin', retryable: true },
              }
            }
            try {
              await forge.addAssignee(targetNumber!, targetLogin, isPull)
            } catch (err) {
              const rawMsg = err instanceof Error ? err.message : String(err)
              const isPrivilegeErr = /matching operation privileges|not a collaborator|GitCode 40[03]|403 Forbidden|Unauthorized access|422|assignee/i.test(rawMsg)
              const hint = isPrivilegeErr
                ? `无法将责任人指派为 @${targetLogin}（平台拒绝：该账号缺少目标仓库成员/Assignee 权限或账号无效，原始信息：${rawMsg}）。当前评审项已保留，请修改为具备仓库权限的责任人后重新确认执行。`
                : `指派责任人 @${targetLogin} 失败（${rawMsg}）。当前评审项已保留，请修改后重新确认执行。`
              this.log(`draft ${existing.draftId} addAssignee #${targetNumber} (${targetLogin}) failed (kept pending for retry): ${rawMsg}`)
              return {
                ok: false,
                code: 'DRAFT_DELIVERY_FAILED',
                error: hint,
                details: { failedField: 'assigneeLogin', failedLogin: targetLogin, retryable: true },
              }
            }
          } else if (op === 'closeIssue') {
            const reason = existing.payload.reason === 'completed' || existing.payload.reason === 'not_planned'
              ? existing.payload.reason
              : undefined
            await forge.closeIssue(targetNumber!, reason)
          } else if (op === 'closePull') {
            await forge.closePull(targetNumber!)
          } else if (op === 'startAssistedFix') {
            if (outcome !== 'decline_assisted_fix') {
              const noteText = (input.override?.note ?? input.editedBody ?? '').trim()
              const confirmComment = formatGovernanceReport({
                heading: '文档类自动修复已启动',
                checkName: '文档自动修复审批（assisted-fix）',
                result: `维护者 @${input.operatorLogin} 已审批启动自动修复`,
                summary: noteText
                  ? `维护者已批准启动文档类 Issue #${targetNumber} 自动修复。修复指引：${noteText}`
                  : `维护者 @${input.operatorLogin} 已批准启动文档类 Issue #${targetNumber} 自动修复，系统正在检出分支修复文档并将在完成后提交关联 PR。`,
                nextStep: '自动修复完成后将提交关联 PR 并回帖同步，请留意后续 PR 评审通知。',
                marker: '<!-- dsh-superagent-assisted-fix -->',
              })
              await forge.comment(targetNumber!, confirmComment, false)
            }
          } else if (op === 'startPrReview') {
            // Maintainer approved launching AI incremental code review; Runtime invokes ReviewDispatch immediately on resolution.
          } else if (op === 'startPrAiCodeUpdate') {
            if (outcome === 'merge_pr_directly') {
              const prItem = await forge.load(targetNumber!, true).catch(() => undefined)
              const prAuthor = prItem?.user?.login?.trim() ?? ''
              const isAgentPr = Boolean(
                (prItem?.head?.ref && /^agent\//i.test(prItem.head.ref))
                || (prAuthor && forge.login && prAuthor.toLowerCase() === forge.login.toLowerCase()),
              )
              if (!isAgentPr && !actorRoleForAuth.isAdmin && prAuthor && prAuthor.toLowerCase() === operatorLower) {
                return {
                  ok: false,
                  code: 'L_SYS_SELF_MERGE_FORBIDDEN',
                  error: 'L-Sys 红线：禁止非管理员直接合入自己提交的 PR，请由其他责任人或维护者审批合入。',
                }
              }
              const expectedHeadSha = (typeof existing.payload.headSha === 'string' && existing.payload.headSha.trim())
                ? existing.payload.headSha.trim()
                : prItem?.head?.sha
              const linkedText = `${prItem?.title ?? ''}\n${prItem?.body ?? ''}`
              const linkedSet = new Set<number>([
                ...[...linkedText.matchAll(/\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s*:?\s*(?:issue\s*)?#(\d+)/gi)].map(m => Number(m[1])),
                ...[...linkedText.matchAll(/(?:修复|关闭|解决|关联)[^\n#]{0,16}#(\d+)/gi)].map(m => Number(m[1])),
                ...[...linkedText.matchAll(/\/issues\/(\d+)\b/gi)].map(m => Number(m[1])),
              ])
              const headRefMatch = prItem?.head?.ref
                ? /(?:^|[\/_-])(?:code|assisted-(?:gitcode|github))[-_](\d+)(?=$|[^0-9])/i.exec(prItem.head.ref)
                : null
              if (headRefMatch) linkedSet.add(Number(headRefMatch[1]))
              const linkedIssues = [...linkedSet].filter(n => Number.isInteger(n) && n > 0 && (forge.source === 'gitcode' || n !== targetNumber))
              const mergeRes = await mergeWithGovernance(forge, this, targetNumber!, input.operatorLogin, expectedHeadSha, false, linkedIssues, isFrozen)
              if (mergeRes.unreadable || mergeRes.merged !== true) {
                return {
                  ok: false,
                  code: 'DRAFT_DELIVERY_FAILED',
                  error: `直接合入 PR #${targetNumber} 失败（${mergeRes.message || 'host did not merge pull request'}）。当前评审项已保留，请处理后重新确认执行。`,
                  details: { retryable: true },
                }
              }
              deliveredOp = 'merge'
              const closedIssues: number[] = []
              if (!mergeRes.deliveryUnverified) {
                for (const issueNum of linkedIssues) {
                  try {
                    const issueItem = await forge.load(issueNum, false).catch(() => undefined)
                    if (issueItem && issueItem.state && issueItem.state !== 'open') continue
                    await forge.closeIssue(issueNum, 'completed')
                    await forge.comment(
                      issueNum,
                      `<!-- dsh-superagent-merge:pr=${targetNumber} -->\n关联 PR #${targetNumber} 已由 @${input.operatorLogin} 直接合入，本 Issue 已自动关闭。`,
                      false,
                    ).catch(() => {})
                    closedIssues.push(issueNum)
                    this.reconcileClosedTarget({
                      source: forge.source,
                      repo: forge.repository || existing.repoKey,
                      targetNumber: issueNum,
                      isPull: false,
                      state: 'closed',
                      operatorLogin: input.operatorLogin,
                    })
                  } catch (err) {
                    this.log(`direct merge PR #${targetNumber}: auto-close linked Issue #${issueNum} failed: ${err instanceof Error ? err.message : String(err)}`)
                  }
                }
              }
              deliveryNote = closedIssues.length > 0
                ? `已直接合入 PR #${targetNumber}，并自动关闭关联 Issue ${closedIssues.map(n => `#${n}`).join('、')}。`
                : `已直接合入 PR #${targetNumber}。`
            } else if (outcome !== 'skip_ai_code_update') {
              const noteText = (input.override?.note ?? input.editedBody ?? '').trim()
              const confirmComment = formatGovernanceReport({
                heading: 'AI 代码检视整改已启动',
                checkName: 'PR 自动更新代码审批（ai-code-update）',
                result: `责任人 @${input.operatorLogin} 已审批启动 AI 更新代码`,
                summary: noteText
                  ? `责任人已批准按代码检视意见自动更新 PR #${targetNumber}。整改指引：${noteText}`
                  : `责任人 @${input.operatorLogin} 已批准按最新代码检视意见自动更新 PR #${targetNumber}，正在唤醒修复 Worker 推送更新提交。`,
                nextStep: '新提交推送完成后将自动同步状态并触发后续门禁校验。',
                marker: '<!-- dsh-superagent-pr-ai-update -->',
              })
              await forge.comment(targetNumber!, confirmComment, true)
            }
          } else if (op === 'merge') {
            const expectedHeadSha = typeof existing.payload.expectedHeadSha === 'string' ? existing.payload.expectedHeadSha : undefined
            const mergeRes = await mergeWithGovernance(forge, this, targetNumber!, input.operatorLogin, expectedHeadSha, false, undefined, isFrozen)
            if (mergeRes.unreadable || mergeRes.merged !== true) {
              return {
                ok: false,
                code: 'DRAFT_DELIVERY_FAILED',
                error: `合入执行失败（${mergeRes.message || 'host did not merge pull request'}）。当前评审项已保留，请处理后重新确认执行。`,
                details: { retryable: true },
              }
            }
          } else {
            return { ok: false, error: `Unsupported draft operation: ${op ?? existing.kind}` }
          }
          deliveryComplete = true
        } catch (err) {
          if (isFrozen()) return interrupted()
          const rawMsg = err instanceof Error ? err.message : String(err)
          const delivered = deliveredAddLabels || deliveredRemoveLabels ? delivery() : undefined
          return {
            ok: false,
            code: 'DRAFT_DELIVERY_FAILED',
            error: `${delivered ? '平台标签已更新。' : ''}执行失败（${rawMsg}）。当前评审项已保留，请修改相关内容后重新确认执行。`,
            details: { retryable: true, ...(delivered ? { delivered } : {}) },
          }
        } finally {
          // A confirmed label write still needs a receipt and cache refresh when a later
          // step is frozen or fails. It must not resolve the draft or advance the gate.
          if (deliveryComplete || deliveredAddLabels || deliveredRemoveLabels) {
            const delivered = delivery()
            if (!deliveryComplete) {
              try {
                this.stateStore.saveAuditReceipt(existing.repoKey, {
                  kind: 'draft_partial_delivery', draftId: existing.draftId, operatorLogin: input.operatorLogin,
                  createdAt: new Date().toISOString(), ...delivered,
                })
              } catch { this.log(`draft ${existing.draftId}: failed to persist partial delivery receipt`) }
            }
            try { this.onDraftDelivered?.(delivered) }
            catch { /* never fail draft approval because of write-through cache refresh */ }
          }
        }
      }

      const updated = this.stateStore.updateDraftStatus(input.draftId, input.decision, input.operatorLogin)
      this.pruneResolvedDraftFromCaches(input.draftId)

      // Cascade-resolve sibling pending drafts for the same governance step so the maintainer never has to click twice
      // and stale companion drafts never linger in the queue.
      const cascadedDraftIds: string[] = []
      if (cascadingDrafts.length > 0) {
        const siblingStatus = input.decision === 'rejected' ? 'rejected' : 'approved'
        for (const sib of cascadingDrafts) {
          this.stateStore.updateDraftStatus(sib.draftId, siblingStatus, input.operatorLogin)
          this.pruneResolvedDraftFromCaches(sib.draftId)
          cascadedDraftIds.push(sib.draftId)
        }
      }
      if (
        input.decision === 'approved'
        && !skipPublicWrite
        && targetNumber !== undefined
        && (deliveredOp === 'closeIssue' || deliveredOp === 'closePull' || deliveredOp === 'merge')
      ) {
        const reconciled = this.reconcileClosedTarget({
          ...(forge?.source ? { source: forge.source } : explicitSource ? { source: explicitSource } : {}),
          repo: forge?.repository || existing.repoKey,
          targetNumber,
          isPull,
          state: deliveredOp === 'merge' ? 'merged' : 'closed',
          operatorLogin: input.operatorLogin,
        })
        for (const closedId of reconciled.closedDraftIds) {
          if (!cascadedDraftIds.includes(closedId)) cascadedDraftIds.push(closedId)
        }
      }

      // Determine whether this resolution unblocks a blocking gate so Runtime can immediately advance downstream stages.
      const publishedPrPass = input.decision === 'approved' && !skipPublicWrite
        && outcome === 'publish' && isPull && existing.scenarioId === 'intake_coarse_screening'
        && Boolean(deliveredAddLabels?.includes('pr-check-passed'))
        && !deliveredAddLabels?.includes('pr-check-failed')
      const publishedIssuePass = input.decision === 'approved' && !skipPublicWrite
        && outcome === 'publish' && !isPull && existing.scenarioId === 'issue_missing_info'
        && Boolean(deliveredAddLabels?.includes('issue-check-passed'))
        && !deliveredAddLabels?.includes('issue-check-failed')
      const publishedAutoResponse = input.decision === 'approved' && !skipPublicWrite
        && outcome === 'publish' && !isPull && existing.scenarioId === 'issue_auto_response'
        && op !== 'startAssistedFix'
      // A write already accepted by the host is settled once. Do not dispatch a stale continuation.
      const shouldUnblock = isFlipUnblock || isRejectedBlockingDraft || publishedPrPass || publishedIssuePass || publishedAutoResponse
      const unblocksGate = shouldUnblock && !isFrozen()
      if (shouldUnblock && !unblocksGate) deliveryNote = '平台已确认本次写入，因人工接管未自动续跑后续流程。'
      const formatExecutedAction = (): string => {
        if (input.decision === 'rejected') return '已否决草稿（未向仓库写入动作）'
        if (skipPublicWrite) return '仅记录评审结论（跳过平台外发，未向仓库写入动作）'
        if (deliveryNote) return deliveryNote
        const targetLabel = `${isPull ? 'PR' : 'Issue'} #${targetNumber ?? '?'}`
        if (isFlipUnblock) {
          const lblDesc = [
            deliveredAddLabels?.length ? `+${deliveredAddLabels.join(',')}` : '',
            deliveredRemoveLabels?.length ? `-${deliveredRemoveLabels.join(',')}` : '',
          ].filter(Boolean).join(' ')
          if (outcome === 'keep_all_linked') {
            return `已确认全部保留并关联跟进 ${targetLabel}${lblDesc ? `（标签 ${lblDesc}）` : ''}（已发布同根关联说明，继续推进后续流程）`
          }
          return `已改判放行 ${targetLabel}${lblDesc ? `（标签 ${lblDesc}）` : ''}${input.editedBody?.trim() ? '并发布说明评论' : ''}`
        }
        if (deliveredOp === 'closeIssue' || deliveredOp === 'closePull') {
          const lblSuffix = (deliveredAddLabels?.length || deliveredRemoveLabels?.length)
            ? `、同步标签 (${[deliveredAddLabels?.length ? `+${deliveredAddLabels.join(',')}` : '', deliveredRemoveLabels?.length ? `-${deliveredRemoveLabels.join(',')}` : ''].filter(Boolean).join(' ')})`
            : ''
          return outcome === 'close_current'
            ? `已确认重复并关闭当前 ${targetLabel}（已发布说明评论${lblSuffix}）`
            : `已关闭 ${targetLabel}${lblSuffix}`
        }
        if (deliveredOp === 'publishReview') return `已向 ${targetLabel} 发布代码评审意见`
        if (deliveredOp === 'addAssignee' || existing.kind === 'assign_reviewer') {
          const who = (input.override?.assigneeLogin ?? String(existing.payload.login ?? '')).trim()
          return `已将 ${targetLabel} 指派给 @${who || 'maintainer'}`
        }
        if (deliveredOp === 'setLabels' || existing.kind === 'set_labels') {
          const lblDesc = [
            deliveredAddLabels?.length ? `+${deliveredAddLabels.join(',')}` : '',
            deliveredRemoveLabels?.length ? `-${deliveredRemoveLabels.join(',')}` : '',
          ].filter(Boolean).join(' ')
          return `已更新 ${targetLabel} 标签${lblDesc ? ` (${lblDesc})` : ''}`
        }
        if (deliveredOp === 'startAssistedFix') {
          return outcome === 'decline_assisted_fix'
            ? `已确认暂不启动 ${targetLabel} 自动修复（转人工跟进）`
            : `已审批并启动 ${targetLabel} 文档类自动修复任务`
        }
        if (deliveredOp === 'startPrReview') {
          return outcome === 'skip_ai_review'
            ? `已确认跳过 ${targetLabel} AI 代码检视（转人工检视）`
            : `已审批开启 ${targetLabel} AI 代码检视`
        }
        if (deliveredOp === 'startPrAiCodeUpdate') {
          return outcome === 'skip_ai_code_update'
            ? `已确认暂不启动 ${targetLabel} AI 自动更新代码`
            : `已审批并启动 ${targetLabel} AI 按检视意见更新代码`
        }
        if (deliveredOp === 'merge') return `已合入 ${targetLabel}`
        const lblSuffix = (deliveredAddLabels?.length || deliveredRemoveLabels?.length)
          ? `并同步标签 (${[deliveredAddLabels?.length ? `+${deliveredAddLabels.join(',')}` : '', deliveredRemoveLabels?.length ? `-${deliveredRemoveLabels.join(',')}` : ''].filter(Boolean).join(' ')})`
          : ''
        return `已向 ${targetLabel} 发布确认后的评论${lblSuffix}`
      }
      if (this.onDraftResolved && (forge || explicitSource)) {
        const resolvedSource = forge?.source ?? explicitSource!
        const resolvedRepo = forge?.repository || existing.repoKey
        // Clear stale recentEgress entry so subsequent relays reflect fresh state.
        if (targetNumber !== undefined) {
          const place = isPull ? 'pull' : 'issue'
          if (existing.scenarioId) this.recentEgress.delete(`${resolvedSource}:${place}:${targetNumber}:${existing.scenarioId}`)
          this.recentEgress.delete(`${resolvedSource}:${place}:${targetNumber}`)
        }
        try {
          const assignedLogin = (deliveredOp === 'addAssignee' || existing.kind === 'assign_reviewer') && input.decision === 'approved' && !skipPublicWrite
            ? (input.override?.assigneeLogin ?? (typeof existing.payload.login === 'string' ? existing.payload.login : '')).trim() || undefined
            : undefined
          const instruction = (
            (deliveredOp === 'startAssistedFix' && outcome !== 'decline_assisted_fix')
            || (deliveredOp === 'startPrAiCodeUpdate' && outcome !== 'skip_ai_code_update' && outcome !== 'merge_pr_directly')
          ) && input.decision === 'approved' && !skipPublicWrite
            ? (input.override?.note?.trim() || input.editedBody?.trim() || (typeof existing.payload.instruction === 'string' ? existing.payload.instruction : '')).trim() || undefined
            : undefined
          this.onDraftResolved({
            draftId: existing.draftId,
            source: resolvedSource,
            repo: resolvedRepo,
            ...(targetNumber !== undefined ? { targetNumber } : {}),
            isPull,
            ...(existing.scenarioId ? { scenarioId: existing.scenarioId } : {}),
            decision: input.decision,
            ...(outcome ? { outcome } : {}),
            unblocksGate,
            skipPublicWrite,
            cascadedCount: cascadedDraftIds.length,
            op: deliveredOp,
            executedAction: formatExecutedAction(),
            ...(deliveryNote ? { deliveryNote } : {}),
            ...(deliveredAddLabels ? { addLabels: deliveredAddLabels } : {}),
            ...(deliveredRemoveLabels ? { removeLabels: deliveredRemoveLabels } : {}),
            ...(assignedLogin ? { assignedLogin } : {}),
            ...(instruction ? { instruction } : {}),
            operatorLogin: input.operatorLogin,
          })
        } catch { /* never fail draft resolution due to post-resolution hook */ }
      }

      return {
        ok: true,
        draft: updated,
        ...(cascadedDraftIds.length > 0 ? { cascadedDraftIds } : {}),
        ...(unblocksGate ? { unblockedGate: true } : {}),
        ...(deliveryNote ? { deliveryNote } : {}),
      }
    } finally {
      for (const key of claims) inFlightDraftResolutions.delete(key)
    }
  }

  /**
   * Auto-closes stale pending drafts and releases active human takeovers for a target Issue/PR
   * that has been closed or merged (either externally on GitCode/GitHub or via SA/MCP commands).
   * Idempotent: returns empty arrays when nothing pending/frozen remains for the target.
   */
  reconcileClosedTarget(input: {
    readonly source?: ForgeSource
    readonly repo?: string
    readonly targetNumber: number
    readonly isPull: boolean
    readonly state: 'closed' | 'merged'
    readonly operatorLogin?: string
  }): { readonly closedDraftIds: readonly string[]; readonly releasedTakeoverKeys: readonly string[] } {
    if (!Number.isInteger(input.targetNumber) || input.targetNumber <= 0) {
      return { closedDraftIds: [], releasedTakeoverKeys: [] }
    }
    const actor = input.operatorLogin?.trim() || `system:target-${input.state}`
    const expectedRepo = input.repo?.trim().toLowerCase()
    const closedDraftIds: string[] = []
    const pendingDrafts = this.listDrafts('pending', 200)
    for (const d of pendingDrafts) {
      const dNum = typeof d.payload?.targetNumber === 'number' ? d.payload.targetNumber : undefined
      const dPull = Boolean(d.payload?.isPull)
      if (dNum !== input.targetNumber || dPull !== input.isPull) continue
      const dSrc = d.payload?.source === 'gitcode' || d.payload?.source === 'github' ? d.payload.source : undefined
      if (input.source && dSrc && dSrc !== input.source) continue
      const dRepo = d.repoKey?.trim().toLowerCase()
      if (expectedRepo && expectedRepo !== 'default/repo' && dRepo && dRepo !== 'default/repo' && dRepo !== expectedRepo) continue
      this.stateStore.updateDraftStatus(d.draftId, 'rejected', actor)
      this.pruneResolvedDraftFromCaches(d.draftId)
      closedDraftIds.push(d.draftId)
    }

    const releasedTakeoverKeys: string[] = []
    const kind = input.isPull ? 'pr' : 'issue'
    const reason = `目标 ${input.isPull ? 'PR' : 'Issue'} #${input.targetNumber} 已${input.state === 'merged' ? '合入' : '关闭'}，自动解除人工接管冻结`
    for (const targetKey of this.targetTakeoverKeys(input.source, expectedRepo, kind, input.targetNumber)) {
      if (!this.stateStore.isTicketTakenOver(targetKey)) continue
      const targetRec = this.stateStore.getTakeoverSession(targetKey)
      if (this.takeoverBelongsToRepo(targetRec, expectedRepo)) {
        if (targetRec?.phase === 'taking_over') this.reconcileTakeover(targetKey, { operatorLogin: actor, reason })
        this.resumeTakeover(targetKey, actor, reason, expectedRepo || undefined)
        releasedTakeoverKeys.push(targetKey)
      }
    }
    for (const ticket of this.store.tickets.open()) {
      if (ticket.ended) continue
      if (!this.ticketMatchesTarget(ticket, input.targetNumber, input.isPull, input.source)) continue
      if (this.activeTakeoverTickets.has(ticket.id) || this.stateStore.isTicketTakenOver(ticket.id)) {
        const current = this.stateStore.getTakeoverSession(ticket.id)
        if (!this.takeoverBelongsToRepo(current, expectedRepo)) continue
        if (current?.phase === 'taking_over') this.reconcileTakeover(ticket.id, { operatorLogin: actor, reason })
        this.resumeTakeover(ticket.id, actor, reason, expectedRepo || undefined)
        releasedTakeoverKeys.push(ticket.id)
      }
    }

    const place = input.isPull ? 'pull' : 'issue'
    const prefixes = input.source ? [`${input.source}:${place}:${input.targetNumber}`] : [`gitcode:${place}:${input.targetNumber}`, `github:${place}:${input.targetNumber}`]
    for (const key of [...this.recentEgress.keys()]) {
      if (prefixes.some(p => key === p || key.startsWith(`${p}:`))) {
        this.recentEgress.delete(key)
      }
    }

    if (closedDraftIds.length > 0 || releasedTakeoverKeys.length > 0) {
      this.log(`reconcileClosedTarget ${kind}#${input.targetNumber} (${input.state}): auto-closed ${closedDraftIds.length} pending draft(s), released ${releasedTakeoverKeys.length} takeover(s)`)
    }
    return { closedDraftIds, releasedTakeoverKeys }
  }

  /** Returns true when a pending `publishReview` draft already exists for `(source, targetNumber, headSha)`. */
  hasPendingReviewDraft(source: ForgeSource, targetNumber: number, headSha: string): boolean {
    if (!targetNumber || !headSha) return false
    const pending = this.listDrafts('pending', 200)
    return pending.some(d =>
      d.payload?.op === 'publishReview'
      && Boolean(d.payload?.isPull)
      && d.payload?.targetNumber === targetNumber
      && d.payload?.headSha === headSha
      && (!d.payload?.source || d.payload.source === source),
    )
  }

  /**
   * Auto-closes redundant pending Gate ③ drafts for a target Issue/PR & governance scenarios
   * once a maintainer explicitly settles the same step via a static decision card (`confirmCardDecision`).
   */
  reconcileDraftsForCardDecision(input: {
    readonly source?: ForgeSource
    readonly repo?: string
    readonly targetNumbers: readonly number[]
    readonly isPull: boolean
    readonly scenarios: readonly ScenarioId[]
    readonly operatorLogin: string
  }): readonly string[] {
    if (input.targetNumbers.length === 0 || input.scenarios.length === 0) return []
    const targetSet = new Set(input.targetNumbers)
    const scenarioSet = new Set<string>(input.scenarios)
    const expectedRepo = input.repo?.trim().toLowerCase()
    const closedDraftIds: string[] = []
    for (const d of this.listDrafts('pending', 200)) {
      const dNum = typeof d.payload?.targetNumber === 'number' ? d.payload.targetNumber : undefined
      if (dNum === undefined || !targetSet.has(dNum)) continue
      if (Boolean(d.payload?.isPull) !== input.isPull) continue
      if (!d.scenarioId || !scenarioSet.has(d.scenarioId)) continue
      const dSrc = d.payload?.source === 'gitcode' || d.payload?.source === 'github' ? d.payload.source : undefined
      if (input.source && dSrc && dSrc !== input.source) continue
      const dRepo = d.repoKey?.trim().toLowerCase()
      if (expectedRepo && expectedRepo !== 'default/repo' && dRepo && dRepo !== 'default/repo' && dRepo !== expectedRepo) continue
      this.stateStore.updateDraftStatus(d.draftId, 'rejected', `card-decision:${input.operatorLogin}`)
      this.pruneResolvedDraftFromCaches(d.draftId)
      closedDraftIds.push(d.draftId)
    }
    return closedDraftIds
  }

  /**
   * Startup idempotent sweep: when multiple legacy `pending` drafts exist for the exact same
   * `(repoKey, source, targetNumber, isPull, scenarioId, op/kind)`, keep only the newest one
   * and mark older duplicates as `rejected (system:superseded)`.
   */
  private deduplicatePendingDrafts(): void {
    const pending = this.stateStore.listDrafts({ status: 'pending', limit: 300 })
    const seen = new Set<string>()
    let superseded = 0
    for (const d of pending) {
      const targetNum = typeof d.payload?.targetNumber === 'number' ? d.payload.targetNumber : undefined
      if (targetNum === undefined || !d.scenarioId) continue
      const src = typeof d.payload?.source === 'string' ? d.payload.source : ''
      const op = typeof d.payload?.op === 'string' ? d.payload.op : d.kind
      const key = `${d.repoKey}:${src}:${d.payload?.isPull ? 'pr' : 'issue'}:${targetNum}:${d.scenarioId}:${op}`
      if (seen.has(key)) {
        this.stateStore.updateDraftStatus(d.draftId, 'rejected', 'system:superseded')
        superseded += 1
      } else {
        seen.add(key)
      }
    }
    if (superseded > 0) {
      this.log(`policy-engine: deduplicated ${superseded} legacy duplicate pending draft(s) on startup`)
    }
  }

  private pruneResolvedDraftFromCaches(draftId: string): void {
    for (const rawForge of this.rawForgeBySource.values()) {
      const gated = this.gatedForgeCache.get(rawForge)
      if (!gated || !Array.isArray(gated.draftQueue)) continue
      for (let i = gated.draftQueue.length - 1; i >= 0; i -= 1) {
        const entry = gated.draftQueue[i]
        if (!entry) continue
        const entryDraftId = typeof entry.payload.__draftId === 'string' ? entry.payload.__draftId : entry.actionId
        if (entryDraftId === draftId) gated.draftQueue.splice(i, 1)
      }
    }
  }

  /** Target IDs live in one SQLite keyspace across every connected source and repository. */
  takeoverTargetKey(source: ForgeSource, repoKey: string, kind: 'issue' | 'pr', number: number): string {
    return `community:${source}:${encodeURIComponent(repoKey.trim().toLowerCase())}:${kind}:${number}`
  }

  private targetTakeoverKeys(source: string | undefined, repoKey: string | undefined, kind: 'issue' | 'pr', number: number): string[] {
    const keys = [`community:${kind}:${number}`]
    if (source === 'github' || source === 'gitcode') {
      keys.unshift(this.takeoverTargetKey(source, repoKey || this.currentRepoKey(), kind, number))
    }
    return keys
  }

  /** Bind one approval to the authorization generations in effect before its first platform read. */
  private draftTakeoverGuard(
    drafts: readonly DraftQueueRecord[], repoKey: string, source: ForgeSource | undefined,
    targetNumber: number | undefined, isPull: boolean,
  ): () => boolean {
    const scope = new Set(drafts.flatMap(draft => draft.ticketId ? [draft.ticketId] : []))
    if (targetNumber !== undefined) {
      for (const id of this.targetTakeoverKeys(source, repoKey, isPull ? 'pr' : 'issue', targetNumber)) scope.add(id)
      if (source) {
        for (const id of this.activeTargetTicketIds(targetNumber, isPull, source)) scope.add(id)
      }
    }
    const generations = Array.from(scope, id => ({ id, generation: this.getTakeoverGeneration(id, repoKey) }))
    // A peer may have persisted a takeover. Even if it has already resumed, this attempt is stale.
    return () => generations.some(({ id, generation }) => {
      const session = this.stateStore.getTakeoverSession(id)
      if (session && session.phase !== 'resumed' && this.takeoverBelongsToRepo(session, repoKey)) return true
      return this.getTakeoverGeneration(id, repoKey) !== generation
    }) || this.isTicketOrTargetTakenOver(undefined, targetNumber, isPull, repoKey, source)
  }

  private takeoverBelongsToRepo(
    rec: Pick<TakeoverSessionRecord, 'repoKey'> | undefined,
    expectedRepo?: string,
  ): boolean {
    const exp = expectedRepo?.trim().toLowerCase()
    if (!exp || exp === 'default/repo') return true
    const actual = rec?.repoKey?.trim().toLowerCase()
    if (!actual || actual === 'default/repo') return true
    return actual === exp
  }

  private ticketMatchesTarget(
    ticket: {
      readonly follows?: readonly { readonly thread: string; readonly closed?: unknown }[]
      readonly channels?: readonly { readonly source?: string; readonly thread: string; readonly address: Readonly<Record<string, string>> }[]
    },
    targetNumber: number,
    isPull: boolean,
    expectedSource?: 'github' | 'gitcode',
  ): boolean {
    const expectedKind = isPull ? 'pr' : 'issue'
    const parseThread = (thread: string): { kind: 'issue' | 'pr'; num: number; source?: 'github' | 'gitcode' } | undefined => {
      const trimmed = thread.trim()
      const lower = trimmed.toLowerCase()
      const source: 'github' | 'gitcode' | undefined = lower.startsWith('github:')
        ? 'github'
        : lower.startsWith('gitcode:')
          ? 'gitcode'
          : undefined
      const m = /(?:^|:)(pull|pr|issue)s?:(\d+)$/i.exec(trimmed)
      if (!m) return undefined
      const num = Number(m[2])
      if (!Number.isInteger(num) || num <= 0) return undefined
      return { kind: m[1]!.toLowerCase().startsWith('issue') ? 'issue' : 'pr', num, ...(source ? { source } : {}) }
    }
    for (const f of ticket.follows ?? []) {
      if (f.closed) continue
      const parsed = parseThread(f.thread)
      if (parsed && parsed.kind === expectedKind && parsed.num === targetNumber) {
        if (expectedSource && parsed.source && parsed.source !== expectedSource) continue
        return true
      }
    }
    for (const ch of ticket.channels ?? []) {
      const chSrc = ch.source === 'github' || ch.source === 'gitcode' ? ch.source : undefined
      if (expectedSource && chSrc && chSrc !== expectedSource) continue
      const parsed = parseThread(ch.thread)
      if (parsed && parsed.kind === expectedKind && parsed.num === targetNumber) {
        if (expectedSource && parsed.source && parsed.source !== expectedSource) continue
        return true
      }
      const addr = ch.address
      const rawNum = Number(addr.number ?? addr.pull ?? addr.issue)
      if (!Number.isInteger(rawNum) || rawNum !== targetNumber) continue
      const addrIsPr = addr.pr === '1' || addr.pr === 'true' || addr.pull === '1' || addr.pull === 'true' || addr.kind === 'pr' || addr.kind === 'pull'
      const addrIsIssue = addr.pr === '0' || addr.pr === 'false' || addr.kind === 'issue' || (addr.issue !== undefined && addr.pr === undefined)
      if ((isPull && addrIsPr) || (!isPull && addrIsIssue)) return true
    }
    return false
  }

  activeTargetTicketIds(number: number, pull: boolean, source: ForgeSource): string[] {
    return this.store.tickets.open()
      .filter(t => !t.ended && this.ticketMatchesTarget(t, number, pull, source))
      .map(t => t.id)
  }

  isTicketOrTargetTakenOver(
    ticketId?: string,
    targetNumber?: number,
    isPull?: boolean,
    expectedRepo?: string,
    expectedSource?: 'github' | 'gitcode',
  ): boolean {
    if (this.activeTakeoverTickets.size === 0) return false
    if (ticketId && this.activeTakeoverTickets.has(ticketId) && this.stateStore.isTicketTakenOver(ticketId)) {
      const rec = this.stateStore.getTakeoverSession(ticketId)
      if (this.takeoverBelongsToRepo(rec, expectedRepo)) return true
    }
    if (typeof targetNumber === 'number' && targetNumber > 0) {
      // Community-native target-keyed takeover (`community:issue:<N>` / `community:pr:<N>`)
      // freezes Gate ③ writes on that Issue/PR even when no internal SA worker ticket exists.
      for (const targetKey of this.targetTakeoverKeys(expectedSource, expectedRepo, isPull ? 'pr' : 'issue', targetNumber)) {
        if (!this.activeTakeoverTickets.has(targetKey) || !this.stateStore.isTicketTakenOver(targetKey)) continue
        const rec = this.stateStore.getTakeoverSession(targetKey)
        if (this.takeoverBelongsToRepo(rec, expectedRepo)) return true
      }
      for (const ticket of this.store.tickets.open()) {
        if (ticket.ended) continue
        if (!this.activeTakeoverTickets.has(ticket.id)) continue
        if (!this.ticketMatchesTarget(ticket, targetNumber, Boolean(isPull), expectedSource)) continue
        if (this.stateStore.isTicketTakenOver(ticket.id)
          && this.takeoverBelongsToRepo(this.stateStore.getTakeoverSession(ticket.id), expectedRepo)) return true
      }
    }
    return false
  }

  // Two-phase Human Takeover & Write Lease persistence
  /** Subscribes to human takeover start/resume transitions (used by Runtime to interrupt/resume DSH worker turns). */
  onTakeover(listener: (ticketId: string, record: TakeoverSessionRecord) => void): () => void {
    this.takeoverListeners.add(listener)
    return () => { this.takeoverListeners.delete(listener) }
  }

  private notifyTakeover(ticketId: string, record: TakeoverSessionRecord): void {
    for (const listener of this.takeoverListeners) {
      try { listener(ticketId, record) } catch (err) {
        this.log(`policy-engine: takeover listener error for ${ticketId}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  private scheduleSettlement(session: TakeoverSessionRecord): void {
    const { ticketId, startedAt } = session
    clearTimeout(this.settlementTimers.get(ticketId))
    const remaining = Date.parse(session.deadlineAt ?? startedAt) - Date.now()
    const timer = setTimeout(() => {
      this.settlementTimers.delete(ticketId)
      try {
        const current = this.stateStore.getTakeoverSession(ticketId)
        if (current?.phase !== 'taking_over' || current.startedAt !== startedAt) return
        this.reconcileTakeover(ticketId, { timedOut: true })
      } catch {
        this.log('policy-engine: takeover settlement failed, writes remain frozen')
      }
    }, Math.max(0, remaining))
    timer.unref()
    this.settlementTimers.set(ticketId, timer)
  }

  /** Begins Phase 1 (`taking_over`) of two-phase human takeover: revokes all touched `(repo, ref)` WriteLeases and freezes outbound writes pending reconciliation. */
  beginTakeover(
    ticketId: string,
    operatorLogin: string,
    reason?: string,
    repoKey?: string,
    timeoutMs = 15_000,
  ): TakeoverSessionRecord & { readonly deadlineAt: string } {
    const worker = !repoKey && !ticketId.startsWith('community:') ? this.store.tickets.get(ticketId) : undefined
    const workerSource = worker?.channels.find(c => c.source === 'github' || c.source === 'gitcode')?.source
    const workerRepo = workerSource === 'github' || workerSource === 'gitcode' ? this.getForges?.()?.get(workerSource)?.repository : undefined
    const resolvedRepoKey = repoKey?.trim() || workerRepo || this.currentRepoKey()
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    if (!Number.isFinite(timeoutMs) || timeoutMs > 2_147_483_647) throw new Error('INVALID_TAKEOVER_TIMEOUT')
    const existing = this.stateStore.getTakeoverSession(ticketId)
    if (existing && existing.phase !== 'resumed' && !this.takeoverBelongsToRepo(existing, resolvedRepoKey)) {
      throw new Error('TAKEOVER_REPOSITORY_CONFLICT')
    }
    if (existing?.phase === 'taking_over' && existing.deadlineAt) return { ...existing, deadlineAt: existing.deadlineAt }
    const deadlineAt = new Date(nowMs + Math.max(1000, timeoutMs)).toISOString()
    const takingOver = this.withWriteLock(() => {
      const activeLeases = this.stateStore.listActiveWriteLeases(resolvedRepoKey)
      const affected = activeLeases.filter(lease => {
        if (lease.ticketId === ticketId) return true
        const attempt = /^community:(github|gitcode):(pr|issue):(\d+):.+$/.exec(lease.ticketId)
        return attempt && this.targetTakeoverKeys(attempt[1], resolvedRepoKey, attempt[2] === 'pr' ? 'pr' : 'issue', Number(attempt[3])).includes(ticketId)
      })
      const pending = affected.filter(l => Date.parse(l.expiresAt) > nowMs).map(l => l.leaseId)
      const takingOver: TakeoverSessionRecord & { readonly deadlineAt: string } = Object.freeze({
        ticketId,
        repoKey: resolvedRepoKey,
        operatorLogin,
        phase: 'taking_over' as const,
        startedAt: nowIso,
        updatedAt: nowIso,
        deadlineAt,
        ...(pending.length ? { pendingInFlightActions: Object.freeze(pending) } : {}),
        ...(reason ? { reason } : {}),
      })
      this.stateStore.saveTakeoverSession(takingOver)
      for (const lease of affected) this.stateStore.revokeWriteLease(lease.leaseId)
      return takingOver
    })
    this.activeTakeoverTickets.add(ticketId)
    this.scheduleSettlement(takingOver)
    this.notifyTakeover(ticketId, takingOver)
    return takingOver
  }

  /** Completes Phase 2 (`taking_over -> handed_over`) after reconciling in-flight receipts or bounded timeout with pending checklist. */
  reconcileTakeover(
    ticketId: string,
    options?: {
      readonly operatorLogin?: string
      readonly pendingInFlightActions?: readonly string[]
      readonly timedOut?: boolean
      readonly reason?: string
      readonly repoKey?: string
    },
  ): TakeoverSessionRecord & { readonly pendingInFlightActions?: readonly string[]; readonly timedOut?: boolean } {
    const existing = this.stateStore.getTakeoverSession(ticketId)
    const resolvedRepoKey = options?.repoKey?.trim() || existing?.repoKey || this.currentRepoKey()
    const nowIso = new Date().toISOString()
    if (existing?.phase !== 'taking_over' || !this.takeoverBelongsToRepo(existing, resolvedRepoKey)) {
      throw new Error('TAKEOVER_NOT_PENDING')
    }
    const actions = options?.pendingInFlightActions ?? existing.pendingInFlightActions
    const pending = actions?.length ? Object.freeze([...actions]) : undefined
    const record: TakeoverSessionRecord & { readonly pendingInFlightActions?: readonly string[]; readonly timedOut?: boolean } = Object.freeze({
      ticketId,
      repoKey: resolvedRepoKey,
      operatorLogin: options?.operatorLogin ?? existing?.operatorLogin ?? 'maintainer',
      phase: 'handed_over' as const,
      deadlineAt: existing.deadlineAt,
      startedAt: existing.startedAt,
      updatedAt: nowIso,
      ...(options?.reason ?? existing?.reason ? { reason: options?.reason ?? existing?.reason } : {}),
      ...(pending ? { pendingInFlightActions: pending } : {}),
      ...(options?.timedOut ? { timedOut: true } : {}),
    })
    this.stateStore.saveTakeoverSession(record)
    clearTimeout(this.settlementTimers.get(ticketId))
    this.settlementTimers.delete(ticketId)
    this.activeTakeoverTickets.add(ticketId)
    this.notifyTakeover(ticketId, record)
    return record
  }

  /**
   * Executes two-phase takeover (`taking_over` lease revocation -> `handed_over` settlement).
   * Pass `{ twoPhase: true }` to hold in `taking_over` until explicit `reconcileTakeover()`.
   */
  startTakeover(
    ticketId: string,
    operatorLogin: string,
    reason?: string,
    repoKey?: string,
    opts?: { readonly twoPhase?: boolean; readonly timeoutMs?: number },
  ): TakeoverSessionRecord {
    const phase1 = this.beginTakeover(ticketId, operatorLogin, reason, repoKey, opts?.timeoutMs)
    if (opts?.twoPhase || phase1.pendingInFlightActions?.length) return phase1
    return this.reconcileTakeover(ticketId, { operatorLogin, reason, repoKey: phase1.repoKey })
  }

  resumeTakeover(ticketId: string, operatorLogin: string, reason?: string, repoKey?: string): TakeoverSessionRecord {
    const existing = this.stateStore.getTakeoverSession(ticketId)
    const resolvedRepoKey = repoKey?.trim() || existing?.repoKey || this.currentRepoKey()
    const nowIso = new Date().toISOString()
    const record: TakeoverSessionRecord = Object.freeze({
      ticketId,
      repoKey: resolvedRepoKey,
      operatorLogin,
      phase: 'resumed',
      startedAt: existing?.startedAt ?? nowIso,
      updatedAt: nowIso,
      ...(reason ? { reason } : {}),
    })
    if (existing?.phase === 'taking_over') throw new Error('TAKEOVER_PENDING_RECONCILIATION')
    if (!existing || existing.phase === 'resumed' || !this.takeoverBelongsToRepo(existing, resolvedRepoKey)) {
      throw new Error('TAKEOVER_NOT_ACTIVE')
    }
    this.withWriteLock(() => {
      this.stateStore.saveTakeoverSession(record)
      this.stateStore.incrementTakeoverGeneration(ticketId, resolvedRepoKey)
    })
    clearTimeout(this.settlementTimers.get(ticketId))
    this.settlementTimers.delete(ticketId)
    this.activeTakeoverTickets.delete(ticketId)
    this.notifyTakeover(ticketId, record)
    return record
  }

  getTakeoverGeneration(ticketId: string, repoKey?: string): number {
    return this.stateStore.getTakeoverGeneration(ticketId, repoKey?.trim() || this.currentRepoKey())
  }

  isTicketTakenOver(ticketId: string): boolean {
    if (this.stateStore.isTicketTakenOver(ticketId)) return true
    if (this.activeTakeoverTickets.size === 0 || ticketId.startsWith('community:')) return false
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket) return false
    for (const activeKey of this.activeTakeoverTickets) {
      const m = /^community:(?:(github|gitcode):([^:]+):)?(issue|pr):(\d+)$/.exec(activeKey)
      if (!m) continue
      const source = m[1] === 'github' || m[1] === 'gitcode' ? m[1] : undefined
      const repo = source ? this.getForges?.()?.get(source)?.repository : undefined
      if (repo && !this.takeoverBelongsToRepo(this.stateStore.getTakeoverSession(activeKey), repo)) continue
      if (this.ticketMatchesTarget(ticket, Number(m[4]), m[3] === 'pr', source) && this.stateStore.isTicketTakenOver(activeKey)) {
        return true
      }
    }
    return false
  }

  listActiveTakeoverTicketIds(): readonly string[] {
    return [...this.activeTakeoverTickets]
  }

  private withWriteLock<T>(fn: () => T): T {
    const db = this.store.db
    if (db.isTransaction) return fn()
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  acquireWriteLease(input: {
    readonly ticketId: string
    readonly targetRef: string
    readonly expectedParentSha: string
    readonly holderActor: string
    readonly repoKey?: string
    readonly isExternalContributorFork?: boolean
    readonly ttlMs?: number
  }): WriteLeaseRecord {
    if (input.isExternalContributorFork) {
      throw new Error(`L-Sys violation: external contributor fork ref "${input.targetRef}" cannot acquire a WriteLease`)
    }
    const resolvedRepo = input.repoKey?.trim() || this.currentRepoKey()
    const ttl = input.ttlMs ?? 30 * 60_000
    if (!input.ticketId.trim() || !input.expectedParentSha.trim() || !input.holderActor.trim()
      || !Number.isSafeInteger(ttl) || ttl <= 0 || !input.targetRef.trim() || input.targetRef !== input.targetRef.trim()) {
      throw new Error('INVALID_WRITE_LEASE')
    }
    return this.withWriteLock(() => {
      const nowMs = Date.now()
      const target = /^community:(?:(github|gitcode):)?(pr|issue):(\d+)(?::.+)?$/.exec(input.ticketId)
      const frozen = target
        ? this.targetTakeoverKeys(target[1], resolvedRepo, target[2] === 'pr' ? 'pr' : 'issue', Number(target[3])).some(key => {
          const scope = this.stateStore.getTakeoverSession(key)
          return scope && scope.phase !== 'resumed' && this.takeoverBelongsToRepo(scope, resolvedRepo)
        })
        : this.isTicketTakenOver(input.ticketId)
      if (frozen) {
        throw new Error('WRITE_LEASE_TAKEN_OVER')
      }
      const ref = input.targetRef.replace(/^refs\/heads\//, '')
      if (!ref) throw new Error('INVALID_WRITE_LEASE')
      for (const active of this.stateStore.listActiveWriteLeases(resolvedRepo)) {
        if (active.targetRef.replace(/^refs\/heads\//, '') !== ref) continue
        if (Date.parse(active.expiresAt) <= nowMs) continue
        throw new Error(`WRITE_LEASE_CONFLICT: active lease "${active.leaseId}" already holds ${resolvedRepo}:${input.targetRef} for ticket ${active.ticketId}`)
      }
      const lease: WriteLeaseRecord = Object.freeze({
        leaseId: `lease_${randomUUID()}`,
        repoKey: resolvedRepo,
        ticketId: input.ticketId,
        targetRef: input.targetRef,
        expectedParentSha: input.expectedParentSha,
        holderActor: input.holderActor,
        acquiredAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + (input.ttlMs ?? 30 * 60_000)).toISOString(),
        revoked: false,
      })
      this.stateStore.saveWriteLease(lease)
      return lease
    })
  }

  revokeWriteLease(leaseId: string): void {
    this.stateStore.revokeWriteLease(leaseId)
  }

  /** Persists a maintainer-confirmed collaboration decision (dedup/PR selection/etc.) into SQLite across restarts and maintains AdoptionEdges. */
  getConfirmedDecision(decisionId: string, repoKey?: string): PersistedConfirmedDecisionRecord | undefined {
    return this.stateStore.getConfirmedDecision(repoKey?.trim() || this.currentRepoKey(), decisionId)
  }

  saveConfirmedCardDecision(cardId: string, record: PersistedConfirmedDecisionRecord, repoKey?: string): void {
    this.withWriteLock(() => {
      this.saveConfirmedDecision(record, repoKey)
      this.setCardState(cardId, 'Confirmed_Decision', repoKey)
    })
  }

  saveConfirmedDecision(record: PersistedConfirmedDecisionRecord, repoKey?: string): void {
    const resolvedRepo = repoKey?.trim() || this.currentRepoKey()
    this.withWriteLock(() => {
      const previous = this.stateStore.getConfirmedDecision(resolvedRepo, record.decisionId)
      if (!Number.isSafeInteger(record.revision) || record.revision < 1 || !Number.isSafeInteger(record.primaryNumber) || record.primaryNumber <= 0) {
        throw new Error('INVALID_CONFIRMED_DECISION')
      }
      if (previous && previous.revision >= record.revision) {
        if (JSON.stringify(previous) === JSON.stringify(record)) return
        throw new Error('STALE_DECISION_REVISION')
      }
      this.stateStore.saveConfirmedDecision(resolvedRepo, record)
      this.updateAdoptionEdges(record, resolvedRepo)
    })
  }

  private updateAdoptionEdges(record: PersistedConfirmedDecisionRecord, resolvedRepo: string): void {
    if (record.revision > 1) {
      this.stateStore.invalidateAdoptionEdgesForDecision({
        repoKey: resolvedRepo,
        decisionId: record.decisionId,
        newRevision: record.revision,
        reason: `Decision ${record.decisionId} revised to revision ${record.revision}`,
      })
    }
    const defaultTargetKind = record.targetKind ?? (record.kind === 'competing_pr_selection' ? 'pr' : 'issue')
    const targets = record.targets ?? record.relatedNumbers.map(number => ({ kind: defaultTargetKind, number }))
    const primaryTarget = record.targets?.find(target => target.number === record.primaryNumber)
      ?? { kind: defaultTargetKind, number: record.primaryNumber }
    const seen = new Set<string>()
    for (const target of [primaryTarget, ...targets]) {
      const key = `${target.kind}:${target.number}`
      if (!Number.isInteger(target.number) || target.number <= 0 || seen.has(key)) continue
      seen.add(key)
      this.stateStore.recordAdoptionEdge({
        repoKey: resolvedRepo,
        decisionId: record.decisionId,
        decisionRevision: record.revision,
        targetKind: target.kind,
        targetNumber: target.number,
        adoptedAt: record.confirmedAt,
      })
    }
  }

  listConfirmedDecisions(limit = 200, repoKey?: string): readonly PersistedConfirmedDecisionRecord[] {
    return this.stateStore.listConfirmedDecisions(repoKey?.trim() ? [repoKey.trim()] : this.activeRepoKeys(), limit)
  }

  /** Returns the active governance feature flags (all external-dependency flags default to `false`). */
  getFeatureFlags(): GovernanceFeatureFlags {
    return this.slotAdapters.getFeatureFlags()
  }

  updateFeatureFlags(patch: Partial<GovernanceFeatureFlags>): GovernanceFeatureFlags {
    // Never pin unrelated environment defaults when one switch is changed.
    const saved = this.store.get(KV.policyEngine.featureFlags)
    const flags = this.slotAdapters.getFeatureFlags()
    for (const [key, value] of Object.entries(patch)) {
      if (!Object.hasOwn(flags, key) || typeof value !== 'boolean') throw new Error('Invalid governance feature flag: ' + key)
    }
    this.store.set(KV.policyEngine.featureFlags, { ...saved, ...patch })
    const next = this.slotAdapters.updateFeatureFlags(patch)
    if (next.thirdPartySlotManifestLoader && !flags.thirdPartySlotManifestLoader) {
      for (const repoKey of this.activeRepoKeys()) this.syncCompiledSlotPlugins(this.getCompiled(repoKey))
    }
    return next
  }

  /** Submits an incoming governance event through Gate ① + 3-lane `PriorityIngressDispatcher` (`preempt > committed > public_eval`). */
  submitIngressEvent(
    rawInput: IngressEventInput,
    repoKey?: string,
  ): ReturnType<PriorityIngressDispatcher['submit']> {
    const compiled = this.getCompiled(repoKey)
    return this.ingressDispatcher.submit(compiled, rawInput)
  }

  /** Evaluates external `dsh-contributor-trust-gate` ONLY when `externalProfilePlugins` flag is enabled; returns `undefined` cleanly when OFF. */
  async evaluateExternalContributorTrust(input: {
    readonly repository: string
    readonly itemType: 'issue' | 'pr'
    readonly number?: number
    readonly platform?: string
    readonly authorLogin: string
    readonly title: string
    readonly body: string
    readonly changedPaths?: readonly string[]
  }): Promise<ExternalTrustGateResult | undefined> {
    if (!this.slotAdapters.getFeatureFlags().externalProfilePlugins) return undefined
    const deliveryHistory = this.getFeatureFlags().deliveryClosureAssetFeedback
      ? this.stateStore.deliveryProfiles.read(input.platform, input.repository, [input.authorLogin]) : []
    return this.profilePlugins.evaluateContributorTrust({ ...input, deliveryHistory })
  }

  /** Evaluates external `dsh-maintainer-triage` ONLY when `externalProfilePlugins` flag is enabled; returns `undefined` cleanly when OFF. */
  async evaluateExternalMaintainerTriage(input: {
    readonly repository: string
    readonly itemType: 'issue' | 'pr'
    readonly number?: number
    readonly platform?: string
    readonly authorLogin: string
    readonly title: string
    readonly changedPaths: readonly string[]
    readonly labels: readonly string[]
    readonly candidateOwners: readonly string[]
  }): Promise<ExternalMaintainerTriageResult | undefined> {
    if (!this.slotAdapters.getFeatureFlags().externalProfilePlugins) return undefined
    const deliveryHistory = this.getFeatureFlags().deliveryClosureAssetFeedback
      ? this.stateStore.deliveryProfiles.read(input.platform, input.repository, input.candidateOwners) : []
    return this.profilePlugins.evaluateMaintainerTriage({ ...input, deliveryHistory })
  }

  recordAdoptionEdge(input: {
    readonly repoKey?: string
    readonly decisionId: string
    readonly decisionRevision: number
    readonly targetKind: 'issue' | 'pr'
    readonly targetNumber: number
    readonly ticketId?: string
    readonly adoptedAt?: string
  }): PersistedAdoptionEdgeRecord {
    return this.stateStore.recordAdoptionEdge({
      ...input,
      repoKey: input.repoKey?.trim() || this.currentRepoKey(),
    })
  }

  invalidateAdoptionEdgesForDecision(input: {
    readonly repoKey?: string
    readonly decisionId: string
    readonly newRevision?: number
    readonly reason?: string
    readonly invalidatedAt?: string
  }): readonly PersistedAdoptionEdgeRecord[] {
    return this.stateStore.invalidateAdoptionEdgesForDecision({
      ...input,
      repoKey: input.repoKey?.trim() || this.currentRepoKey(),
    })
  }

  listAdoptionEdges(filter?: {
    readonly repoKey?: string
    readonly decisionId?: string
    readonly targetKind?: 'issue' | 'pr'
    readonly targetNumber?: number
    readonly status?: 'active' | 'invalidated'
    readonly limit?: number
  }): readonly PersistedAdoptionEdgeRecord[] {
    return this.stateStore.listAdoptionEdges({
      ...filter,
      repoKey: filter?.repoKey?.trim() ? [filter.repoKey.trim()] : this.activeRepoKeys(),
    })
  }

  appendVerificationEvidence(input: {
    readonly evidenceId?: string
    readonly repoKey?: string
    readonly subStoreId: SharedAssetSubStoreId
    readonly slotId: WorkflowPluginSlotId
    readonly targetKind: 'issue' | 'pr'
    readonly targetNumber: number
    readonly commitSha?: string
    readonly pluginId: string
    readonly summary: string
    readonly payload?: Readonly<Record<string, unknown>>
    readonly recordedAt?: string
  }): PersistedVerificationEvidenceRecord {
    return this.stateStore.appendVerificationEvidence({
      ...input,
      repoKey: input.repoKey?.trim() || this.currentRepoKey(),
    })
  }

  listVerificationEvidence(filter?: {
    readonly repoKey?: string
    readonly subStoreId?: SharedAssetSubStoreId
    readonly targetKind?: 'issue' | 'pr'
    readonly targetNumber?: number
    readonly commitSha?: string
    readonly limit?: number
  }): readonly PersistedVerificationEvidenceRecord[] {
    return this.stateStore.listVerificationEvidence({
      ...filter,
      repoKey: filter?.repoKey?.trim() ? [filter.repoKey.trim()] : this.activeRepoKeys(),
    })
  }

  proposeCriterionCandidate(input: {
    readonly candidateId?: string
    readonly repoKey?: string
    readonly subStoreId: SharedAssetSubStoreId
    readonly slotId: WorkflowPluginSlotId
    readonly sourcePlugin: string
    readonly scopePaths?: readonly string[]
    readonly summary: string
    readonly payload?: Readonly<Record<string, unknown>>
    readonly createdAt?: string
  }): PersistedCriterionCandidateRecord {
    return this.stateStore.proposeCriterionCandidate({
      ...input,
      repoKey: input.repoKey?.trim() || this.currentRepoKey(),
    })
  }

  getCriterionCandidate(candidateId: string): PersistedCriterionCandidateRecord | undefined {
    return this.stateStore.getCriterionCandidate(candidateId)
  }

  confirmCriterionCandidate(input: {
    readonly repoKey?: string
    readonly candidateId: string
    readonly confirmedBy: string
    readonly confirmedByMaintainer: boolean
    readonly confirmedAt?: string
  }): PersistedCriterionCandidateRecord | undefined {
    return this.stateStore.confirmCriterionCandidate(input)
  }

  rejectCriterionCandidate(candidateId: string, operatorLogin: string, rejectedAt?: string, repoKey?: string): boolean {
    return this.stateStore.rejectCriterionCandidate(candidateId, operatorLogin, rejectedAt, repoKey)
  }

  listCriterionCandidates(filter?: {
    readonly repoKey?: string
    readonly subStoreId?: SharedAssetSubStoreId
    readonly status?: 'pending' | 'confirmed' | 'rejected'
    readonly limit?: number
  }): readonly PersistedCriterionCandidateRecord[] {
    return this.stateStore.listCriterionCandidates({
      ...filter,
      repoKey: filter?.repoKey?.trim() ? [filter.repoKey.trim()] : this.activeRepoKeys(),
    })
  }

  setCardState(cardId: string, status: 'Confirmed_Decision' | 'Taken_Over_By_Human', repoKey?: string): void {
    this.stateStore.saveCardState(cardId, repoKey?.trim() || this.currentRepoKey(), status)
  }

  listCardStates(repoKey?: string): Readonly<Record<string, 'Confirmed_Decision' | 'Taken_Over_By_Human'>> {
    return this.stateStore.listCardStates(repoKey?.trim() ? [repoKey.trim()] : this.activeRepoKeys())
  }

  saveAuditReceipt(receipt: Readonly<Record<string, unknown>>, repoKey?: string): void {
    this.stateStore.saveAuditReceipt(repoKey?.trim() || this.currentRepoKey(), receipt)
  }

  listAuditReceipts<T = Record<string, unknown>>(limit = 200, repoKey?: string): readonly T[] {
    return this.stateStore.listAuditReceipts<T>(repoKey?.trim() ? [repoKey.trim()] : this.activeRepoKeys(), limit)
  }

  saveAppeal(appeal: Readonly<Record<string, unknown>>, repoKey?: string): void {
    this.stateStore.saveAppeal(repoKey?.trim() || this.currentRepoKey(), appeal)
  }

  listAppeals<T = Record<string, unknown>>(status?: string, limit = 100, repoKey?: string): readonly T[] {
    return this.stateStore.listAppeals<T>(repoKey?.trim() ? [repoKey.trim()] : this.activeRepoKeys(), status, limit)
  }

  ackNotifications(actorLogin: string, notificationIds: readonly string[], repoKey?: string): void {
    this.stateStore.ackNotifications(repoKey?.trim() || this.currentRepoKey(), actorLogin, notificationIds)
  }

  listAckedNotificationIds(actorLogin: string, repoKey?: string): readonly string[] {
    return this.stateStore.listAckedNotificationIds(repoKey?.trim() ? [repoKey.trim()] : this.activeRepoKeys(), actorLogin)
  }

  /** Lists persisted `delivery_profile_feedback` receipts with per-consumer idempotent ack status for downstream profile engines. */
  listDeliveryFeedback(filter?: {
    readonly repoKey?: string
    readonly consumerId?: string
    readonly onlyUnacked?: boolean
    readonly limit?: number
    readonly cursor?: number
  }) {
    const consumerId = filter?.consumerId?.trim() || 'default-profile-consumer'
    const key = filter?.repoKey?.trim() || this.currentRepoKey()
    const repo = this.activeRepoKeys().find(r => r.toLowerCase() === key.toLowerCase())
    if (!repo) return { consumerId, unackedCount: 0, items: [], nextCursor: undefined }
    return this.stateStore.deliveryProfiles.page(repo, consumerId, !!filter?.onlyUnacked,
      Math.max(1, Math.min(200, filter?.limit ?? 50)), filter?.cursor ?? 0)
  }

  ackDeliveryFeedback(input: {
    readonly consumerId?: string
    readonly receiptIds: readonly string[]
    readonly repoKey?: string
  }) {
    const consumerId = input.consumerId?.trim() || 'default-profile-consumer'
    const key = input.repoKey?.trim() || this.currentRepoKey()
    const repo = this.activeRepoKeys().find(r => r.toLowerCase() === key.toLowerCase())
    const ids = input.receiptIds.map(id => id.trim()).filter(Boolean)
    const ackedCount = repo ? this.stateStore.deliveryProfiles.acknowledge(repo, consumerId, ids) : 0
    return { ok: true as const, consumerId, ackedCount }
  }

  listRetroactiveDiffs(limit = 30, targetRepoKey?: string): readonly RetroactivePolicyDiffRecord[] {
    const repoNorms = new Set(
      (targetRepoKey?.trim() ? [targetRepoKey.trim()] : this.activeRepoKeys()).map(k => k.toLowerCase()),
    )
    const persisted = this.stateStore.listAuditReceipts<unknown>(
      [...repoNorms], -1, 'policy_retroactive_diff',
    )
    const merged = new Map<string, RetroactivePolicyDiffRecord>()
    for (const entry of [...persisted, ...this.recentRetroactiveDiffs]) {
      if (!isRetroactivePolicyDiffRecord(entry)) continue
      if (repoNorms.size > 0 && !repoNorms.has(entry.repoKey.toLowerCase())) continue
      const key = JSON.stringify([entry.repoKey.toLowerCase(), entry.fromSnapshotId, entry.toSnapshotId, entry.recordedAt])
      merged.set(key, entry)
    }
    return Object.freeze([...merged.values()]
      .sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt))
      .slice(0, Math.max(0, limit)))
  }

  auditView(limit = 30, targetRepoKey?: string): PolicyAuditView {
    const repoKey = targetRepoKey?.trim() || this.currentRepoKey()
    const repoKeys = targetRepoKey?.trim() ? [repoKey] : this.activeRepoKeys()
    return {
      snapshots: this.stateStore.listSnapshots(repoKey, limit).map(({ baseline: _private, ...view }) => view),
      drafts: this.stateStore.listDrafts({ repoKey: repoKeys, limit }),
      shadows: this.stateStore.listShadows(repoKeys, limit),
      intercepts: this.stateStore.listIntercepts(repoKeys, limit),
      traces: this.stateStore.listTraces(repoKeys, limit),
      activeLeases: this.stateStore.listActiveWriteLeases(repoKeys),
      decisions: this.stateStore.listDecisions(repoKeys, limit),
      decisionStats: this.stateStore.summarizeDecisions(repoKeys),
      featureFlags: this.slotAdapters.getFeatureFlags(),
      adoptionEdges: this.stateStore.listAdoptionEdges({ repoKey: repoKeys, limit }),
      verificationEvidence: this.stateStore.listVerificationEvidence({ repoKey: repoKeys, limit }),
      criterionCandidates: this.stateStore.listCriterionCandidates({ repoKey: repoKeys, limit }),
      retroactiveDiffs: this.listRetroactiveDiffs(limit, targetRepoKey),
      registeredSlotPlugins: this.slotAdapters.listRegisteredThirdPartyPlugins(repoKeys),
      ingress: this.ingressDispatcher.stats(),
    }
  }

  dispose(): void {
    for (const timer of this.settlementTimers.values()) clearTimeout(timer)
    this.settlementTimers.clear()
    for (const dispose of this.bridgeDisposers.splice(0).reverse()) {
      try { dispose() } catch { /* ignore teardown errors */ }
    }
    this.service.dispose()
  }
}
