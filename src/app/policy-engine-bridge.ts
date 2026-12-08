/**
 * Composition bridge mounting `@community-workflows/policy-engine` (`PolicyEngineCore` + `PolicyGatedForge` + `SaPolicyAdapter`)
 * into `dsh-superagent` as Cordis service `ctx.policyEngine`, backed by `SqlitePolicyStateStore` and `HealthBoard`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  createCordisPolicyEngineService,
  DEFAULT_L_ORG_BASELINE,
  exportCommunityPolicyYaml,
  fromSaSettingsV2,
  normalizePolicyInput,
  parseCommunityPolicyYaml,
  parsePolicyYaml,
  PolicyGatedForge,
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
  type IngressDecision,
  type IngressEventInput,
  type InterceptLedgerRecord,
  type LOrgBaseline,
  type PanelPatchResult,
  type PersistedSnapshotRecord,
  type PluginManifest,
  type PolicyChangeEvent,
  type PolicyEngineCordisService,
  type PolicyOriginLayer,
  type PolicyRefreshResult,
  type PolicySnapshot,
  type PolicySourceMode,
  type PolicyValidationResult,
  type RosterResolutionInput,
  type RosterResolutionResult,
  type ScenarioId,
  type ShadowLedgerRecord,
  type TakeoverSessionRecord,
  type WriteLeaseRecord,
} from '@community-workflows/policy-engine'
import type { Forge, ForgeRegistry, ForgeSource } from '../hosting/forge.ts'
import type { HealthEntry } from '../infra/health.ts'
import { KV } from '../kv.ts'
import type { Settings } from '../policy.ts'
import { SqlitePolicyStateStore } from './policy-state-store.ts'
import type { Store } from './store.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    policyEngine: PolicyEngineCordisService
  }
}

export interface PolicyEffectiveView {
  readonly repoKey: string
  readonly sourceMode: PolicySourceMode
  readonly gate3Enforced: boolean
  readonly snapshot: PolicySnapshot
  readonly provenance: Readonly<Record<string, PolicyOriginLayer>>
  readonly service: {
    readonly rbac: Omit<CompiledServiceRules['rbac'], 'trustedBots'> & { readonly trustedBots: readonly string[] }
    readonly ingress: CompiledServiceRules['ingress']
    readonly egress: CompiledServiceRules['egress']
  }
  readonly business: CompiledBusinessRules
  readonly effectiveYaml: string
  readonly communityYaml: string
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
  }
  readonly warnings: CompiledPolicy['warnings']
  readonly activeCircuits: readonly CircuitRecord[]
  readonly pendingDraftCount: number
}

export interface PolicyAuditView {
  readonly snapshots: readonly PersistedSnapshotRecord[]
  readonly drafts: readonly DraftQueueRecord[]
  readonly shadows: readonly ShadowLedgerRecord[]
  readonly intercepts: readonly InterceptLedgerRecord[]
  readonly traces: readonly CausalTraceRecord[]
  readonly activeLeases: readonly WriteLeaseRecord[]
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
}

const EVAL_CIRCUIT_WINDOW = 10
const EVAL_CIRCUIT_FAILURE_RATIO = 0.4

/** Bridges `@community-workflows/policy-engine` (P1–P5, Gate ③, RBAC, circuits, takeovers) into `dsh-superagent` Runtime. */
export class PolicyEngineBridge {
  readonly stateStore: SqlitePolicyStateStore
  readonly service: PolicyEngineCordisService
  private readonly store: Store
  private readonly getRepository: () => string
  private readonly getForges?: () => ForgeRegistry | undefined
  private readonly health?: HealthEntry
  private readonly log: (message: string) => void
  private readonly scopeStorage = new AsyncLocalStorage<EgressExecutionScope>()
  private readonly evalHistory = new Map<ScenarioId, boolean[]>()
  private sourceMode: PolicySourceMode
  private gate3Enforced: boolean
  private communityYaml: string
  private readonly gatedForgeCache = new WeakMap<Forge, PolicyGatedForge>()
  private readonly rawForgeBySource = new Map<ForgeSource, Forge>()

  constructor(options: PolicyEngineBridgeOptions) {
    this.store = options.store
    this.getRepository = options.getRepository
    this.getForges = options.getForges
    this.health = options.health
    this.log = options.log ?? (() => {})
    this.stateStore = new SqlitePolicyStateStore(options.store.db)

    this.sourceMode = options.store.get(KV.policyEngine.sourceMode) ?? options.initialSourceMode ?? 'sa-panel'
    this.gate3Enforced = options.store.get(KV.policyEngine.gate3Enforced) ?? options.initialGate3Enforced ?? false
    this.communityYaml = options.store.get(KV.policyEngine.communityYaml) ?? ''

    let orgBaseline: LOrgBaseline = DEFAULT_L_ORG_BASELINE
    if (this.communityYaml.trim()) {
      try {
        orgBaseline = parseCommunityPolicyYaml(this.communityYaml, DEFAULT_L_ORG_BASELINE)
      } catch (err) {
        this.log(`policy-engine: ignoring invalid persisted community-policy.yaml: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const initialSettings = options.store.settings()
    const repoKey = this.currentRepoKey()
    const initialV2 = fromSaSettingsV2(this.toLegacySettingsLike(initialSettings))

    this.service = createCordisPolicyEngineService({
      defaultRepoKey: repoKey,
      defaultBranch: 'main',
      sourceMode: this.sourceMode,
      orgBaseline,
      ...(this.sourceMode === 'repo-strict' ? { initialRepoPolicy: initialV2 } : { initialPanelOverlay: initialV2 }),
      stateStore: this.stateStore,
      baselineFetcher: {
        reader: {
          readFileAtProtectedSha: async (path, ref) => {
            const forge = this.primaryForge()
            if (!forge) return undefined
            const isSynthetic = !ref || ref.startsWith('protected:') || ref.startsWith('panel:') || ref.startsWith('baseline:')
            const gitRef = isSynthetic ? undefined : ref
            return await forge.readFile(path, gitRef).catch(() => undefined)
          },
        },
        loadExternalRosterFile: async (ref) => {
          const forge = this.primaryForge()
          if (!forge) return undefined
          return await forge.maintainers(ref).catch(() => undefined)
        },
        ownersCandidatePaths: ['OWNERS', 'MAINTAINERS'],
      },
    }, options.ctx as unknown as Parameters<typeof createCordisPolicyEngineService>[1])

    this.service.onPolicyChanged((ev) => {
      this.updateHealth(`Snapshot ${ev.nextSnapshotId.slice(0, 14)} (${this.sourceMode})`)
    })
    this.updateHealth(`Ready (${this.sourceMode})`)
  }

  private currentRepoKey(): string {
    const repo = this.getRepository().trim()
    return repo || 'default/repo'
  }

  private primaryForge(): Forge | undefined {
    const forges = this.getForges?.()
    if (!forges) return undefined
    const settings = this.store.settings()
    const pref: ForgeSource = settings.executor.defaultForge === 'gitcode' ? 'gitcode' : 'github'
    return forges.get(pref) ?? forges.get(pref === 'github' ? 'gitcode' : 'github')
  }

  private toLegacySettingsLike(settings: Settings): Parameters<typeof fromSaSettingsV2>[0] {
    const mappedSources: Record<string, {
      readonly bots?: readonly { readonly id: string }[]
      readonly fallback?: readonly { readonly id: string }[]
      readonly admins?: readonly { readonly id: string }[]
    }> = {}
    for (const [srcId, srcPolicy] of Object.entries(settings.policy.sources)) {
      const rec = srcPolicy as Record<string, unknown>
      const bots = Array.isArray(rec.bots) ? rec.bots.filter((x): x is { id: string } => typeof (x as { id?: unknown })?.id === 'string') : []
      const fallback = Array.isArray(rec.fallback) ? rec.fallback.filter((x): x is { id: string } => typeof (x as { id?: unknown })?.id === 'string') : []
      const allowed = Array.isArray(srcPolicy.allowed) ? srcPolicy.allowed : []
      mappedSources[srcId] = {
        bots,
        fallback,
        admins: allowed.map(a => ({ id: a.id })),
      }
    }

    return {
      sources: settings.sources,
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

  getCompiled(): CompiledPolicy {
    return this.service.getCompiled(this.currentRepoKey())
  }

  getSnapshot(): PolicySnapshot {
    return this.service.getSnapshot(this.currentRepoKey())
  }

  serviceRules(): CompiledServiceRules {
    return this.service.getServiceRules(this.currentRepoKey())
  }

  businessRules(): CompiledBusinessRules {
    return this.service.getBusinessRules(this.currentRepoKey())
  }

  resolveActorRole(input: ActorRoleInput): ActorRoleResolution {
    return this.service.resolveActorRole(input, this.currentRepoKey())
  }

  authorizeAction(input: ActionAuthInput): ActionAuthDecision {
    return this.service.authorizeAction(input, this.currentRepoKey())
  }

  evaluateIngress(input: IngressEventInput): IngressDecision {
    return this.service.evaluateIngress(input, this.currentRepoKey())
  }

  resolveRoster(input: RosterResolutionInput): RosterResolutionResult {
    return this.service.resolveRoster(input, this.currentRepoKey())
  }

  resolveExecutionPlan(manifests: ReadonlyMap<string, PluginManifest>, input: ExecutionPlanInput): ExecutionPlan {
    return this.service.resolveExecutionPlan(manifests, input, this.currentRepoKey())
  }

  onPolicyChanged(listener: (event: PolicyChangeEvent) => void): () => void {
    return this.service.onPolicyChanged(listener)
  }

  /** Synchronizes latest `Store.settings()` into `PolicyEngineCore` whenever panel/tool settings are saved. */
  syncFromSettings(settings: Settings): void {
    if (this.sourceMode === 'repo-strict') return
    const v2 = fromSaSettingsV2(this.toLegacySettingsLike(settings))
    const patch: Record<string, unknown> = {}
    if (v2.service) patch.service = v2.service
    if (v2.business) patch.business = v2.business
    this.service.applyPanelPatch({
      repoKey: this.currentRepoKey(),
      patch,
      operatorLogin: 'settings-sync',
    })
  }

  // ==========================================================================
  // P3 — Explicit Mandate Scope & Gate ③ Forge Decorator + Draft Approval
  // ==========================================================================

  /** Runs an explicit human-command workflow action inside a Gate ③ explicit mandate scope. */
  withExplicitMandate<T>(
    actorLogin: string,
    opts: { readonly ticketId?: string; readonly targetNumber?: number; readonly isPull?: boolean; readonly changedPaths?: readonly string[] },
    fn: () => Promise<T>,
  ): Promise<T> {
    const compiled = this.getCompiled()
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
    }
    return this.scopeStorage.run(scope, fn)
  }

  /**
   * Wraps a raw `Forge` with `PolicyGatedForge` (Gate ③) when `gate3Enforced` is active or `sourceMode === 'repo-strict'`.
   * Persists held drafts, shadow records, and intercepts into `SqlitePolicyStateStore` cleanly.
   */
  wrapForge(forge: Forge): Forge {
    this.rawForgeBySource.set(forge.source, forge)
    if (!this.gate3Enforced && this.sourceMode !== 'repo-strict') {
      return forge
    }
    const cached = this.gatedForgeCache.get(forge)
    if (cached) return cached as unknown as Forge

    const repoKey = forge.repository || this.currentRepoKey()
    const bridge = this
    const gated = new PolicyGatedForge(forge, {
      getCompiledPolicy: () => this.getCompiled(),
      circuitBreaker: this.service.getCircuitBreaker(),
      verifyLiveActorPermission: (actorLogin, highRiskWrite) => {
        if (!highRiskWrite && (actorLogin === 'dsh-proactive-agent' || actorLogin === forge.login)) {
          return {
            stillAuthorized: true,
            checkedAt: new Date().toISOString(),
            freshnessTtlMs: 0,
          }
        }
        const res = this.resolveActorRole({ login: actorLogin, isHuman: true })
        return {
          stillAuthorized: res.role === 'admin' || res.role === 'maintainer',
          checkedAt: new Date().toISOString(),
          freshnessTtlMs: 0,
        }
      },
      isTicketFrozenOrTakenOver: (ticketId) => ticketId ? this.stateStore.isTicketTakenOver(ticketId) : false,
      isWriteLeaseValid: (leaseId) => {
        const lease = this.stateStore.getWriteLease(leaseId)
        if (!lease || lease.revoked) return false
        return Date.parse(lease.expiresAt) > Date.now()
      },
      throwOnIntercept: false,
      onDecision: (decision, kind) => {
        const nowIso = new Date().toISOString()
        const id = `ev_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
        this.stateStore.appendTrace({ id: `tr_${id}`, repoKey, trace: decision.trace, recordedAt: nowIso })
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
        } else if (decision.verdict === 'hold_draft') {
          const last = gated.draftQueue.at(-1)
          this.stateStore.enqueueDraft({
            draftId: `draft_${last?.actionId ?? id}`,
            repoKey,
            actionId: last?.actionId ?? id,
            kind,
            scenarioId: last?.scenarioId,
            routedMaintainers: decision.routedMaintainers,
            coReviewers: decision.coReviewers,
            payload: {
              ...(last?.payload ?? {}),
              ...(last?.targetNumber !== undefined ? { targetNumber: last.targetNumber } : {}),
              ...(last?.isPull !== undefined ? { isPull: last.isPull } : {}),
              source: forge.source,
            },
            status: 'pending',
            createdAt: nowIso,
          })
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
        }
      },
    })

    // Bridge our AsyncLocalStorage explicit mandate scope into PolicyGatedForge's internal scope
    const proxy = new Proxy(gated, {
      get(target, prop, receiver) {
        const val = Reflect.get(target, prop, receiver)
        if (typeof val !== 'function') return val
        return (...args: unknown[]) => {
          const activeScope = bridge.scopeStorage.getStore()
          if (activeScope) {
            return target.withScope(activeScope, () => Promise.resolve((val as (...a: unknown[]) => unknown).apply(target, args)))
          }
          return (val as (...a: unknown[]) => unknown).apply(target, args)
        }
      },
    })
    this.gatedForgeCache.set(forge, proxy as unknown as PolicyGatedForge)
    return proxy as unknown as Forge
  }

  // ==========================================================================
  // P5 — Policy Center Management, YAML/Panel Sync, Circuits & Drafts
  // ==========================================================================

  getSourceMode(): PolicySourceMode {
    return this.sourceMode
  }

  setSourceMode(mode: PolicySourceMode): PolicyEffectiveView {
    this.sourceMode = mode
    this.store.set(KV.policyEngine.sourceMode, mode)
    this.service.core.setSourceMode(mode)
    if (mode !== 'repo-strict') {
      this.syncFromSettings(this.store.settings())
    }
    this.updateHealth(`Mode changed to ${mode}`)
    return this.effectiveView()
  }

  isGate3Enforced(): boolean {
    return this.gate3Enforced
  }

  setGate3Enforced(enforced: boolean): PolicyEffectiveView {
    this.gate3Enforced = enforced
    this.store.set(KV.policyEngine.gate3Enforced, enforced)
    this.updateHealth(`Gate3 ${enforced ? 'enforced' : 'observe'}`)
    return this.effectiveView()
  }

  effectiveView(): PolicyEffectiveView {
    const repoKey = this.currentRepoKey()
    const eff = this.service.effectiveWithProvenance(repoKey)
    const pendingDrafts = this.stateStore.listDrafts({ repoKey, status: 'pending' })
    const org = this.service.core.getOrgBaseline()
    return {
      repoKey,
      sourceMode: this.sourceMode,
      gate3Enforced: this.gate3Enforced,
      snapshot: eff.compiled.snapshot,
      provenance: eff.provenance,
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
      communityYaml: this.communityYaml.trim() ? this.communityYaml : exportCommunityPolicyYaml(org),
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
      },
      warnings: eff.compiled.warnings,
      activeCircuits: eff.activeCircuits,
      pendingDraftCount: pendingDrafts.length,
    }
  }

  validateCandidateYaml(yamlText: string): PolicyValidationResult {
    return this.service.validateCandidateYaml(yamlText, this.currentRepoKey())
  }

  applyRepoYaml(yamlText: string, operatorLogin: string): PanelPatchResult {
    if (this.sourceMode === 'repo-strict') {
      return {
        ok: false,
        errorCode: 'READ_ONLY_IN_REPO_STRICT',
        errors: ['Panel YAML apply is read-only in repo-strict mode; submit a PR to .community-workflow/policy.yaml instead.'],
      }
    }
    try {
      const parsed = parsePolicyYaml(yamlText)
      const normalized = normalizePolicyInput(parsed).v2
      const patch: Record<string, unknown> = {}
      if (normalized.service) patch.service = normalized.service
      if (normalized.business) patch.business = normalized.business
      return this.applyPatchAndSyncSettings(patch, operatorLogin)
    } catch (err) {
      return {
        ok: false,
        errorCode: 'VALIDATION_FAILED',
        errors: [err instanceof Error ? err.message : String(err)],
      }
    }
  }

  applyPatchAndSyncSettings(patch: Readonly<Record<string, unknown>>, operatorLogin: string): PanelPatchResult {
    if (this.sourceMode === 'repo-strict') {
      return {
        ok: false,
        errorCode: 'READ_ONLY_IN_REPO_STRICT',
        errors: ['Panel rule edits are read-only in repo-strict mode; submit a PR to .community-workflow/policy.yaml instead.'],
      }
    }
    const res = this.service.applyPanelPatch({
      repoKey: this.currentRepoKey(),
      patch,
      operatorLogin,
    })
    if (res.ok && res.compiled) {
      this.projectCompiledBackToStore(res.compiled)
    }
    return res
  }

  private projectCompiledBackToStore(compiled: CompiledPolicy): void {
    const current = this.store.settings()
    const fromPanel = (field: string): boolean => compiled.provenance[field] === 'panel'
    const next: Settings = {
      ...current,
      paused: fromPanel('service.ingress.paused') ? compiled.service.ingress.paused : current.paused,
      eval: {
        ...current.eval,
        mode: fromPanel('service.ingress.eval_mode') ? compiled.service.ingress.evalMode : current.eval.mode,
        timeoutSeconds: fromPanel('service.ingress.eval_timeout_ms')
          ? Math.max(10, Math.round(compiled.service.ingress.evalTimeoutMs / 1000))
          : current.eval.timeoutSeconds,
      },
      policy: {
        ...current.policy,
        workflow: {
          ...current.policy.workflow,
          roster: fromPanel('business.workflow.roster') ? compiled.business.workflow.roster : current.policy.workflow.roster,
          prByPath: fromPanel('business.workflow.pr_by_path') ? compiled.business.workflow.prByPath : current.policy.workflow.prByPath,
          fallbackToRoot: fromPanel('business.workflow.fallback_to_root') ? compiled.business.workflow.fallbackToRoot : current.policy.workflow.fallbackToRoot,
          requireCiForMerge: fromPanel('business.workflow.require_ci_for_merge') ? compiled.business.workflow.requireCiForMerge : current.policy.workflow.requireCiForMerge,
        },
      },
      guard: {
        ...current.guard,
        enabled: fromPanel('service.ingress.guard.enabled') ? compiled.service.ingress.guard.enabled : current.guard.enabled,
        trustRoster: fromPanel('service.ingress.guard.trust_roster') ? compiled.service.ingress.guard.trustRoster : current.guard.trustRoster,
        burstLimitPerTenMin: fromPanel('service.ingress.guard.burst_limit_per_10m') ? compiled.service.ingress.guard.burstLimitPer10m : current.guard.burstLimitPerTenMin,
        quarantineLabel: fromPanel('service.ingress.guard.quarantine_label') && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(compiled.service.ingress.guard.quarantineLabel)
          ? compiled.service.ingress.guard.quarantineLabel
          : current.guard.quarantineLabel,
        trustedLogins: fromPanel('service.ingress.guard.trusted_authors') ? [...compiled.service.ingress.guard.trustedAuthors] : current.guard.trustedLogins,
      },
      dedup: {
        ...current.dedup,
        enabled: fromPanel('business.dedup.enabled') ? compiled.business.dedup.enabled : current.dedup.enabled,
      },
      autoResponder: {
        ...current.autoResponder,
        enabled: fromPanel('business.issue.auto_responder.enabled') ? compiled.business.issue.autoResponder.enabled : current.autoResponder.enabled,
        verifyValidity: fromPanel('business.issue.auto_responder.verify_validity') ? compiled.business.issue.autoResponder.verifyValidity : current.autoResponder.verifyValidity,
        sourceAttribution: fromPanel('business.issue.auto_responder.source_attribution') ? compiled.business.issue.autoResponder.sourceAttribution : current.autoResponder.sourceAttribution,
      },
      issueCheck: {
        ...current.issueCheck,
        enabled: fromPanel('business.issue.check.enabled') ? compiled.business.issue.check.enabled : current.issueCheck.enabled,
      },
      triageLabel: {
        ...current.triageLabel,
        enabled: fromPanel('business.issue.triage_label.enabled') ? compiled.business.issue.triageLabel.enabled : current.triageLabel.enabled,
      },
      prCheck: {
        ...current.prCheck,
        enabled: fromPanel('business.pr_check.enabled') ? compiled.business.prCheck.enabled : current.prCheck.enabled,
        conflictWarning: fromPanel('business.pr_check.conflict_warning') ? compiled.business.prCheck.conflictWarning : current.prCheck.conflictWarning,
        requireIssueRef: fromPanel('business.pr_check.require_linked_issue') ? compiled.business.prCheck.requireLinkedIssue : current.prCheck.requireIssueRef,
      },
      ciDoctor: {
        ...current.ciDoctor,
        enabled: fromPanel('business.ci_doctor.enabled') ? compiled.business.ciDoctor.enabled : current.ciDoctor.enabled,
      },
      stale: {
        ...current.stale,
        enabled: fromPanel('business.stale.enabled') ? compiled.business.stale.enabled : current.stale.enabled,
        issueWarnDays: fromPanel('business.stale.days_before_stale') ? compiled.business.stale.daysBeforeStale : current.stale.issueWarnDays,
        issueCloseDays: fromPanel('business.stale.days_before_close') ? compiled.business.stale.daysBeforeClose : current.stale.issueCloseDays,
        staleLabel: fromPanel('business.stale.stale_label') ? compiled.business.stale.staleLabel : current.stale.staleLabel,
        exemptLabels: fromPanel('business.stale.exempt_labels') ? [...compiled.business.stale.exemptLabels] : current.stale.exemptLabels,
      },
      review: {
        ...current.review,
        ownership: fromPanel('business.review.roster') ? compiled.business.review.roster : current.review.ownership,
      },
    }
    this.store.saveSettings(next, {
      source: 'internal',
      policyVersion: compiled.snapshot.snapshotId,
      policyChanged: true,
      notified: [],
    })
  }

  updateCommunityPolicyYaml(yamlText: string): { readonly ok: boolean; readonly error?: string; readonly effective?: PolicyEffectiveView } {
    const res = this.service.core.updateOrgBaselineFromYaml(yamlText)
    if (!res.ok) {
      return { ok: false, error: res.error }
    }
    this.communityYaml = yamlText
    this.store.set(KV.policyEngine.communityYaml, yamlText)
    this.updateHealth(`Community L-Org reloaded (${res.orgBaseline?.communityName ?? 'default'})`)
    return { ok: true, effective: this.effectiveView() }
  }

  async refreshBaseline(params?: { readonly targetBranch?: string; readonly baselineCommitSha?: string; readonly force?: boolean }): Promise<PolicyRefreshResult> {
    const repoKey = this.currentRepoKey()
    const targetBranch = params?.targetBranch ?? 'main'
    const baselineCommitSha = params?.baselineCommitSha ?? `protected:${targetBranch}:${Date.now()}`
    if (this.sourceMode !== 'repo-strict') {
      this.syncFromSettings(this.store.settings())
    }
    return await this.service.refreshBaseline({
      repoKey,
      targetBranch,
      baselineCommitSha,
      force: params?.force,
    })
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

  listDrafts(status?: DraftQueueRecord['status'], limit = 50): readonly DraftQueueRecord[] {
    return this.stateStore.listDrafts({ repoKey: this.currentRepoKey(), status, limit })
  }

  async resolveDraft(input: {
    readonly draftId: string
    readonly decision: 'approved' | 'rejected'
    readonly operatorLogin: string
  }): Promise<{ readonly ok: boolean; readonly draft?: DraftQueueRecord; readonly error?: string }> {
    const auth = this.authorizeAction({
      actor: { login: input.operatorLogin, isHuman: true },
      action: 'governance.draft_approve',
    })
    if (!auth.allowed) {
      return { ok: false, error: `Unauthorized (${auth.reasonCode}): maintainer or admin role required` }
    }
    const existing = this.stateStore.listDrafts({ repoKey: this.currentRepoKey() }).find(d => d.draftId === input.draftId)
    if (!existing) return { ok: false, error: 'Draft not found' }
    if (existing.status !== 'pending') return { ok: false, error: `Draft already ${existing.status}` }

    if (input.decision === 'approved') {
      const source = (existing.payload.source === 'gitcode' ? 'gitcode' : 'github') as ForgeSource
      // Execute human-approved draft on the underlying raw forge (after RBAC `governance.draft_approve` check)
      // so the proactive scenario marker inside the body does not re-hold the already-approved draft.
      const forge = this.rawForgeBySource.get(source) ?? this.getForges?.()?.get(source) ?? this.primaryForge()
      const targetNumber = typeof existing.payload.targetNumber === 'number' ? existing.payload.targetNumber : undefined
      const isPull = Boolean(existing.payload.isPull)
      if (forge && targetNumber !== undefined) {
        if (existing.kind === 'post_comment' && typeof existing.payload.body === 'string') {
          await forge.comment(targetNumber, existing.payload.body, isPull)
        } else if (existing.kind === 'set_labels') {
          const add = typeof existing.payload.add === 'string' ? existing.payload.add : ''
          const remove = typeof existing.payload.remove === 'string' ? existing.payload.remove : ''
          await forge.setLabels(targetNumber, add, remove, undefined, isPull)
        } else if (existing.kind === 'assign_reviewer' && typeof existing.payload.login === 'string') {
          await forge.addAssignee(targetNumber, existing.payload.login, isPull)
        }
      }
    }

    const updated = this.stateStore.updateDraftStatus(input.draftId, input.decision, input.operatorLogin)
    return { ok: true, draft: updated }
  }

  // Two-phase Human Takeover & Write Lease persistence
  startTakeover(ticketId: string, operatorLogin: string, reason?: string): TakeoverSessionRecord {
    const nowIso = new Date().toISOString()
    const record: TakeoverSessionRecord = Object.freeze({
      ticketId,
      repoKey: this.currentRepoKey(),
      operatorLogin,
      phase: 'handed_over',
      startedAt: nowIso,
      updatedAt: nowIso,
      ...(reason ? { reason } : {}),
    })
    this.stateStore.saveTakeoverSession(record)
    // Revoke any active write leases bound to this ticket
    for (const lease of this.stateStore.listActiveWriteLeases(this.currentRepoKey())) {
      if (lease.ticketId === ticketId) {
        this.stateStore.revokeWriteLease(lease.leaseId)
      }
    }
    return record
  }

  resumeTakeover(ticketId: string, operatorLogin: string, reason?: string): TakeoverSessionRecord {
    const existing = this.stateStore.getTakeoverSession(ticketId)
    const nowIso = new Date().toISOString()
    const record: TakeoverSessionRecord = Object.freeze({
      ticketId,
      repoKey: this.currentRepoKey(),
      operatorLogin,
      phase: 'resumed',
      startedAt: existing?.startedAt ?? nowIso,
      updatedAt: nowIso,
      ...(reason ? { reason } : {}),
    })
    this.stateStore.saveTakeoverSession(record)
    return record
  }

  isTicketTakenOver(ticketId: string): boolean {
    return this.stateStore.isTicketTakenOver(ticketId)
  }

  acquireWriteLease(input: {
    readonly ticketId: string
    readonly targetRef: string
    readonly expectedParentSha: string
    readonly holderActor: string
    readonly ttlMs?: number
  }): WriteLeaseRecord {
    const nowMs = Date.now()
    const lease: WriteLeaseRecord = Object.freeze({
      leaseId: `lease_${input.ticketId}_${nowMs}`,
      repoKey: this.currentRepoKey(),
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
  }

  revokeWriteLease(leaseId: string): void {
    this.stateStore.revokeWriteLease(leaseId)
  }

  auditView(limit = 30): PolicyAuditView {
    const repoKey = this.currentRepoKey()
    return {
      snapshots: this.stateStore.listSnapshots(repoKey, limit),
      drafts: this.stateStore.listDrafts({ repoKey, limit }),
      shadows: this.stateStore.listShadows(repoKey, limit),
      intercepts: this.stateStore.listIntercepts(repoKey, limit),
      traces: this.stateStore.listTraces(repoKey, limit),
      activeLeases: this.stateStore.listActiveWriteLeases(repoKey),
    }
  }

  dispose(): void {
    this.service.dispose()
  }
}
