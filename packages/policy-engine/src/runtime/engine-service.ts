/**
 * `PolicyEngineCore`: Production-grade implementation of the frozen P1–P5 `PolicyEnginePort`.
 * Features:
 * - Single-Flight concurrent baseline refresh coalescing with bounded timeout
 * - Dual-tier LKG fail-safe (in-memory LKG -> `PolicyStateStore` persisted YAML -> pure `L-Sys + L-Org`)
 * - Atomic `Object.freeze` snapshot swap & P4 domain-change event bus (`onPolicyChanged`)
 * - Dual-mode YAML + Web Panel/API management (`sa-panel` | `hybrid` | `repo-strict`)
 * - Hot-reloadable community-level `L-Org` baseline (`updateOrgBaselineFromYaml`)
 */
import { diffPolicySnapshots } from '../compiler/diff.ts'
import { compilePolicy, SafePolicyCompiler } from '../compiler/merge.ts'
import { resolveUnifiedRoster } from '../compiler/roster.ts'
import type { SigRosterBundle } from '../compiler/sig-roster.ts'
import { diffChangedDomainsV2 } from '../compiler/snapshot.ts'
import { evaluateIngress } from '../gates/gate1-ingress.ts'
import { resolveExecutionPlan } from '../gates/gate2-orchestrate.ts'
import { reviewEgress } from '../gates/gate3-egress.ts'
import { authorizeAction, resolveActorRole } from '../gates/rbac-auth.ts'
import {
  DEFAULT_L_ORG_BASELINE,
  parseCommunityPolicyYaml, resolveCommunityRoster,
  type LOrgBaseline,
} from '../schema/l-org.ts'
import { PolicyInvariantError } from '../schema/l-sys.ts'
import {
  exportPolicyYaml,
  normalizePolicyInput,
  parsePolicyYaml,
  type AnyRepoPolicyInput,
  type PolicyV2Input,
} from '../schema/policy-v2.ts'
import type {
  ActionAuthDecision,
  ActionAuthInput,
  ActorRoleInput,
  ActorRoleResolution,
  CompiledBusinessRules,
  CompiledPolicy,
  CompiledServiceRules,
  EffectivePolicyWithProvenance,
  EgressActionRequest,
  EgressReviewDecision,
  ExecutionPlan,
  ExecutionPlanInput,
  IngressDecision,
  IngressEventInput,
  LiveEgressContext,
  PanelPatchResult,
  PluginManifest,
  PolicyChangeEvent,
  PolicyEnginePort,
  PolicyRefreshRequest,
  PolicyRefreshResult,
  PolicySnapshot,
  PolicySourceMode,
  PolicyValidationResult,
  RosterResolutionInput,
  RosterResolutionResult,
  RuntimeCircuitBreaker,
} from '../types/index.ts'
import { InMemoryCircuitBreaker } from './circuit-breaker.ts'
import { RepoPolicyPaths, type ProtectedBaselineReader } from './loader.ts'
import { InMemoryPolicyStateStore, type PolicyStateStore } from './state-store.ts'

export class RosterRefreshError extends Error {}

export interface BaselineSourceFetcher {
  readonly reader?: ProtectedBaselineReader
  readonly loadExternalRosterFile?: (ref: string) => Promise<string | undefined>
  readonly loadSigRosterBundle?: (req: PolicyRefreshRequest) => Promise<SigRosterBundle | undefined>
  readonly ownersCandidatePaths?: readonly string[]
}

export interface PolicyEngineCoreOptions {
  readonly defaultRepoKey: string
  readonly defaultBranch?: string
  readonly sourceMode?: PolicySourceMode
  readonly orgBaseline?: LOrgBaseline
  readonly initialRepoPolicy?: AnyRepoPolicyInput
  readonly initialPanelOverlay?: PolicyV2Input
  readonly initialOwnersFilesContent?: ReadonlyMap<string, string> | Readonly<Record<string, string>>
  readonly initialExternalRosterFilesContent?: ReadonlyMap<string, string> | Readonly<Record<string, string>>
  readonly initialSigRosterBundle?: SigRosterBundle
  readonly stateStore?: PolicyStateStore
  readonly circuitBreaker?: RuntimeCircuitBreaker
  readonly validateCompiled?: (compiled: CompiledPolicy) => void
  readonly baselineFetcher?: BaselineSourceFetcher
  readonly defaultRefreshTimeoutMs?: number
  /** When true, `applyPanelPatch` verifies operator holds `maintainer` or `admin` role in current compiled policy. */
  readonly enforcePanelOperatorAuth?: boolean
}

function deepMergePlain(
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
      out[key] = deepMergePlain(out[key] as Record<string, unknown>, val as Record<string, unknown>)
    } else {
      out[key] = val
    }
  }
  return out
}

async function withBoundedTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export class PolicyEngineCore extends RepoPolicyPaths implements PolicyEnginePort {
  private readonly defaultRepoKey: string
  private readonly defaultBranch: string
  private sourceMode: PolicySourceMode
  private orgBaseline: LOrgBaseline
  private compiler: SafePolicyCompiler
  private readonly validateCompiled?: PolicyEngineCoreOptions['validateCompiled']
  private readonly stateStore: PolicyStateStore
  private readonly circuitBreaker: RuntimeCircuitBreaker
  private readonly baselineFetcher?: BaselineSourceFetcher
  private readonly defaultRefreshTimeoutMs: number
  private readonly enforcePanelOperatorAuth: boolean

  private readonly generations = new Map<string, number>()
  private readonly imported = new Set<string>()

  private invalidate(repoKey: string): void {
    this.generations.set(repoKey, (this.generations.get(repoKey) ?? 0) + 1)
  }

  override setRepoPolicyPath(repoKey: string, path: string): void {
    super.setRepoPolicyPath(repoKey, path)
    this.invalidate(repoKey)
  }

  getRepoSourceKind(repoKey = this.defaultRepoKey): 'imported' | 'git' | 'none' {
    return this.imported.has(repoKey) ? 'imported' : this.getRepoYaml(repoKey) ? 'git' : 'none'
  }

  private readonly compiledByRepo = new Map<string, CompiledPolicy>()
  private readonly repoYamlByRepo = new Map<string, string | undefined>()
  private readonly panelOverlayByRepo = new Map<string, PolicyV2Input | undefined>()
  private readonly ownersContentByRepo = new Map<string, ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined>()
  private readonly externalRosterByRepo = new Map<string, ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined>()
  private readonly sigBundleByRepo = new Map<string, SigRosterBundle | undefined>()
  private readonly inFlightRefreshes = new Map<string, Promise<PolicyRefreshResult>>()
  private readonly listeners = new Set<(event: PolicyChangeEvent) => void>()

  constructor(options: PolicyEngineCoreOptions) {
    super()
    this.defaultRepoKey = options.defaultRepoKey
    this.defaultBranch = options.defaultBranch ?? 'main'
    this.sourceMode = options.sourceMode ?? 'hybrid'
    this.orgBaseline = options.orgBaseline ?? DEFAULT_L_ORG_BASELINE
    this.compiler = new SafePolicyCompiler(this.orgBaseline)
    this.stateStore = options.stateStore ?? new InMemoryPolicyStateStore()
    this.circuitBreaker = options.circuitBreaker ?? new InMemoryCircuitBreaker(this.orgBaseline.defaultCircuitCooldownMs)
    this.validateCompiled = options.validateCompiled
    this.baselineFetcher = options.baselineFetcher
    this.defaultRefreshTimeoutMs = options.defaultRefreshTimeoutMs ?? 10_000
    this.enforcePanelOperatorAuth = options.enforcePanelOperatorAuth ?? false

    // Hydrate persisted circuit records if store already has any, preserving persisted cooldown duration
    for (const rec of this.stateStore.listCircuits()) {
      const trippedMs = Date.parse(rec.trippedAt)
      const cooldownUntilMs = Date.parse(rec.cooldownUntil)
      const persistedCooldownMs = Number.isFinite(trippedMs) && Number.isFinite(cooldownUntilMs)
        ? Math.max(0, cooldownUntilMs - trippedMs)
        : undefined
      this.circuitBreaker.trip({
        targetKey: rec.targetKey,
        targetMode: rec.cappedMode,
        trippedBy: rec.trippedBy,
        reason: rec.reason,
        nowIso: rec.trippedAt,
        ...(persistedCooldownMs !== undefined ? { cooldownMs: persistedCooldownMs } : {}),
      })
    }

    this.panelOverlayByRepo.set(this.defaultRepoKey, options.initialPanelOverlay)
    if (this.restoreProtectedBaseline(this.defaultRepoKey)) return
    const initialSig = this.matchingRoster(this.orgBaseline, options.initialRepoPolicy, options.initialSigRosterBundle, true)
    const initialCompiled = compilePolicy({
      repoKey: this.defaultRepoKey,
      targetBranch: this.defaultBranch,
      baselineCommitSha: this.sourceMode === 'sa-panel' ? 'panel:initial' : 'baseline:initial',
      sourceMode: this.sourceMode,
      repoPolicy: options.initialRepoPolicy,
      panelOverlay: options.initialPanelOverlay,
      ownersFilesContent: options.initialOwnersFilesContent,
      externalRosterFilesContent: options.initialExternalRosterFilesContent,
      sigRosterBundle: initialSig,
      orgBaseline: this.orgBaseline,
    })

    this.compiledByRepo.set(this.defaultRepoKey, initialCompiled)
    this.ownersContentByRepo.set(this.defaultRepoKey, options.initialOwnersFilesContent)
    this.externalRosterByRepo.set(this.defaultRepoKey, options.initialExternalRosterFilesContent)
    this.sigBundleByRepo.set(this.defaultRepoKey, initialSig)
    this.compiler.seedLastKnownGood(this.defaultRepoKey, initialCompiled)
    this.persistSnapshot(this.defaultRepoKey, initialCompiled)
  }

  private resolveRepoKey(repoKey?: string): string {
    return repoKey ?? this.defaultRepoKey
  }

  private matchingRoster(org: LOrgBaseline, parsed: AnyRepoPolicyInput | undefined, sig?: SigRosterBundle, initial = false) {
    if (!sig) return undefined
    const roster = resolveCommunityRoster(org, normalizePolicyInput(parsed).v2.service?.rbac)
    const fallback = org.defaultRosterConfig
    const repo = (roster?.repo ?? fallback.repo).toLowerCase()
    if ((!roster && !initial) || roster?.enabled === false || !org.allowedRosterRepos.some(r => r.toLowerCase() === repo)
      || sig.sourceRepo.toLowerCase() !== repo || sig.sourceBranch !== (roster?.branch ?? fallback.branch)
      || ((!initial || sig.sigsDir !== undefined) && sig.sigsDir !== (roster?.sigs_dir ?? fallback.sigsDir))
      || ((!initial || sig.orgInfoPath !== undefined) && sig.orgInfoPath !== (roster?.org_info_path ?? fallback.orgInfoPath))) return undefined
    return sig
  }

  private restoreProtectedBaseline(repoKey: string): CompiledPolicy | undefined {
    if (this.sourceMode === 'sa-panel') return undefined
    try {
      const saved = this.stateStore.getLatestSnapshot(repoKey)
      const baseline = saved?.baseline
      if (!saved || !baseline || saved.repoKey !== repoKey) return undefined
      const repoPolicy = baseline.yaml === undefined ? undefined : parsePolicyYaml(baseline.yaml)
      const sig = this.matchingRoster(this.orgBaseline, repoPolicy, baseline.sig)
      const compiled = compilePolicy({
        repoKey, targetBranch: saved.snapshot.targetBranch, baselineCommitSha: saved.snapshot.baselineCommitSha,
        repoPolicy,
        panelOverlay: this.panelOverlayByRepo.get(repoKey), sourceMode: this.sourceMode,
        ownersFilesContent: baseline.owners, externalRosterFilesContent: baseline.externalRoster,
        sigRosterBundle: sig, orgBaseline: this.orgBaseline,
      })
      this.repoYamlByRepo.set(repoKey, baseline.yaml)
      this.ownersContentByRepo.set(repoKey, baseline.owners)
      this.externalRosterByRepo.set(repoKey, baseline.externalRoster)
      this.sigBundleByRepo.set(repoKey, sig)
      this.compiledByRepo.set(repoKey, compiled)
      this.compiler.seedLastKnownGood(repoKey, compiled)
      if (baseline.sig && !sig) {
        // A failed cache rewrite must not discard an already recompiled repository policy.
        try { this.persistSnapshot(repoKey, compiled) } catch { /* Recheck the old snapshot on the next boot. */ }
      }
      return compiled
    } catch { return undefined }
  }

  private persistSnapshot(repoKey: string, compiled: CompiledPolicy): void {
    this.saveSnapshot(repoKey, compiled, this.repoYamlByRepo.get(repoKey), this.sigBundleByRepo.get(repoKey))
    this.stateStore.saveCompiledLkg?.(repoKey, compiled)
  }

  private saveSnapshot(repoKey: string, compiled: CompiledPolicy, yaml: string | undefined, sig: SigRosterBundle | undefined): void {
    const owners = this.ownersContentByRepo.get(repoKey)
    const roster = this.externalRosterByRepo.get(repoKey)
    this.stateStore.saveSnapshot({
      repoKey,
      snapshot: compiled.snapshot,
      effectiveYaml: exportPolicyYaml(compiled),
      ...(yaml !== undefined || this.repoYamlByRepo.has(repoKey) ? { baseline: {
        yaml, sig,
        owners: owners instanceof Map ? Object.fromEntries(owners) : owners,
        externalRoster: roster instanceof Map ? Object.fromEntries(roster) : roster,
      } } : {}),
      savedAt: compiled.snapshot.compiledAt,
    })
  }

  private emitPolicyChange(repoKey: string, previous: CompiledPolicy | undefined, next: CompiledPolicy): readonly import('../types/index.ts').PolicyDomainV2[] {
    const changedDomains = diffChangedDomainsV2(previous?.snapshot, next.snapshot)
    if (previous && previous.snapshot.snapshotId === next.snapshot.snapshotId) {
      return []
    }
    const diffs = previous ? diffPolicySnapshots(previous, next) : []
    const event: PolicyChangeEvent = Object.freeze({
      repoKey,
      ...(previous ? { previousSnapshotId: previous.snapshot.snapshotId } : {}),
      nextSnapshotId: next.snapshot.snapshotId,
      changedDomains: Object.freeze([...changedDomains]),
      diffs: Object.freeze([...diffs]),
      compiledAt: next.snapshot.compiledAt,
    })
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber faults so one failing plugin never breaks policy propagation
      }
    }
    return changedDomains
  }

  // ==========================================================================
  // P1 — Ingress & Service RBAC
  // ==========================================================================

  getCompiled(repoKey?: string): CompiledPolicy {
    const key = this.resolveRepoKey(repoKey)
    const existing = this.compiledByRepo.get(key)
    if (existing) return existing

    const recovered = this.restoreProtectedBaseline(key)
    if (recovered) return recovered
    // Cold-start fallback for an uninitialized repoKey: compile pure L-Org baseline
    const fallback = compilePolicy({
      repoKey: key,
      targetBranch: this.defaultBranch,
      baselineCommitSha: 'baseline:default',
      sourceMode: this.sourceMode,
      orgBaseline: this.orgBaseline,
    })
    this.compiledByRepo.set(key, fallback)
    return fallback
  }

  getSnapshot(repoKey?: string): PolicySnapshot {
    return this.getCompiled(repoKey).snapshot
  }

  resolveActorRole(input: ActorRoleInput, repoKey?: string): ActorRoleResolution {
    const compiled = this.getCompiled(repoKey)
    const res = resolveActorRole(compiled, input)
    this.stateStore.appendTrace({
      id: `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      repoKey: this.resolveRepoKey(repoKey),
      trace: res.trace,
      recordedAt: new Date().toISOString(),
    })
    return res
  }

  authorizeAction(input: ActionAuthInput, repoKey?: string): ActionAuthDecision {
    const compiled = this.getCompiled(repoKey)
    const decision = authorizeAction(compiled, input)
    this.stateStore.appendTrace({
      id: `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      repoKey: this.resolveRepoKey(repoKey),
      trace: decision.trace,
      recordedAt: new Date().toISOString(),
    })
    return decision
  }

  evaluateIngress(input: IngressEventInput, repoKey?: string): IngressDecision {
    const compiled = this.getCompiled(repoKey)
    const decision = evaluateIngress(compiled, input)
    this.stateStore.appendTrace({
      id: `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      repoKey: this.resolveRepoKey(repoKey),
      trace: decision.trace,
      recordedAt: new Date().toISOString(),
    })
    return decision
  }

  // ==========================================================================
  // P2 — Execution Plan, Plugin Rules & Unified Roster Routing
  // ==========================================================================

  resolveExecutionPlan(
    manifests: ReadonlyMap<string, PluginManifest>,
    input: ExecutionPlanInput,
    repoKey?: string,
  ): ExecutionPlan {
    const compiled = this.getCompiled(repoKey)
    return resolveExecutionPlan(compiled, manifests, input)
  }

  getServiceRules(repoKey?: string): CompiledServiceRules {
    return this.getCompiled(repoKey).service
  }

  getBusinessRules(repoKey?: string): CompiledBusinessRules {
    return this.getCompiled(repoKey).business
  }

  resolveRoster(input: RosterResolutionInput, repoKey?: string): RosterResolutionResult {
    return resolveUnifiedRoster(this.getCompiled(repoKey), input)
  }

  // ==========================================================================
  // P3 — Egress Control
  // ==========================================================================

  reviewEgress(request: EgressActionRequest, live: LiveEgressContext): EgressReviewDecision {
    const decision = reviewEgress(request, live)
    const repoKey = live.latestCompiled.snapshot.repoKey
    this.stateStore.appendTrace({
      id: `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      repoKey,
      trace: decision.trace,
      recordedAt: new Date().toISOString(),
    })
    if (decision.verdict === 'record_shadow') {
      this.stateStore.appendShadow({
        id: `sh_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        repoKey,
        actionId: request.actionId,
        kind: request.kind,
        scenarioId: request.scenarioId,
        trace: decision.trace,
        recordedAt: new Date().toISOString(),
      })
    } else if (decision.verdict === 'intercept_recheck') {
      this.stateStore.appendIntercept({
        id: `ic_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        repoKey,
        actionId: request.actionId,
        kind: request.kind,
        reason: decision.interceptReason,
        trace: decision.trace,
        recordedAt: new Date().toISOString(),
      })
    }
    return decision
  }

  // ==========================================================================
  // P4 — Single-Flight Refresh & Domain-Level Change Subscription
  // ==========================================================================

  /** Reserve the publication order before asynchronous branch resolution. */
  beginRefresh(key: string): () => boolean {
    this.invalidate(key)
    const generation = this.generations.get(key)
    return () => generation === this.generations.get(key)
  }

  refreshBaseline(req: PolicyRefreshRequest): Promise<PolicyRefreshResult> {
    if (req.isUnmergedPrHeadRef) {
      return Promise.reject(new PolicyInvariantError(
        'L_SYS_UNTRUSTED_PR_BRANCH_POLICY_FORBIDDEN',
        'Refreshing policy from an unmerged PR head ref is strictly forbidden by L-Sys',
      ))
    }

    const flightKey = `${this.generations.get(req.repoKey)}:${req.repoKey}@${req.targetBranch}@${req.baselineCommitSha}`
    // Force bypasses stale caches, never an identical refresh already reading the same revision.
    const existingFlight = this.inFlightRefreshes.get(flightKey)
    if (existingFlight) return existingFlight

    const timeoutMs = req.timeoutMs ?? this.defaultRefreshTimeoutMs
    const task = this.executeRefresh(req, timeoutMs).finally(() => {
      if (this.inFlightRefreshes.get(flightKey) === task) {
        this.inFlightRefreshes.delete(flightKey)
      }
    })
    this.inFlightRefreshes.set(flightKey, task)
    return task
  }

  private async executeRefresh(req: PolicyRefreshRequest, timeoutMs: number): Promise<PolicyRefreshResult> {
    const gen = this.generations.get(req.repoKey)
    const previous = this.compiledByRepo.get(req.repoKey) ?? this.restoreProtectedBaseline(req.repoKey)

    try {
      const fetched = await withBoundedTimeout(
        this.fetchBaselineMaterials(req),
        timeoutMs,
        `Policy baseline refresh(${req.repoKey}@${req.baselineCommitSha})`,
      )

      if (gen !== this.generations.get(req.repoKey)) throw new Error('过期拉取已丢弃')
      if (fetched.yamlText !== undefined && !fetched.yamlText.trim()) throw new Error('远端策略文件为空')
      const compiledResult = this.compiler.compileFromYaml({
        validateCompiled: this.validateCompiled,
        repoKey: req.repoKey,
        targetBranch: req.targetBranch,
        baselineCommitSha: req.baselineCommitSha,
        yamlText: fetched.yamlText,
        panelOverlay: this.panelOverlayByRepo.get(req.repoKey),
        ownersFilesContent: fetched.ownersFilesContent,
        externalRosterFilesContent: fetched.externalRosterFilesContent,
        sigRosterBundle: fetched.sigRosterBundle,
        sourceMode: fetched.yamlText && this.sourceMode === 'sa-panel' ? 'hybrid' : this.sourceMode,
      })

      if (!compiledResult.usedFallback) {
        if (!fetched.retainedImport) this.imported.delete(req.repoKey)
        this.repoYamlByRepo.set(req.repoKey, fetched.yamlText)
        this.ownersContentByRepo.set(req.repoKey, fetched.ownersFilesContent)
        this.externalRosterByRepo.set(req.repoKey, fetched.externalRosterFilesContent)
        this.sigBundleByRepo.set(req.repoKey, fetched.sigRosterBundle)
        this.persistSnapshot(req.repoKey, compiledResult.policy)
      }

      // Atomic snapshot swap
      this.compiledByRepo.set(req.repoKey, compiledResult.policy)
      const changedDomains = this.emitPolicyChange(req.repoKey, previous, compiledResult.policy)

      return Object.freeze({
        compiled: compiledResult.policy,
        usedFallback: compiledResult.usedFallback || !!fetched.retainedImport || !!fetched.rosterError,
        ...(fetched.rosterError ? { error: fetched.rosterError } : {}),
        ...(fetched.retainedImport ? { error: new Error('远端未找到 ' + this.getRepoPolicyPath(req.repoKey) + '，保留本地导入') } : {}),
        changed: changedDomains.length > 0,
        changedDomains,
        ...(compiledResult.error ? { error: compiledResult.error } : {}),
      })
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      if (gen !== this.generations.get(req.repoKey)) {
        return { compiled: this.getCompiled(req.repoKey), changed: false, changedDomains: [], usedFallback: true, error }
      }
      // Dual-tier LKG fail-safe: 1) in-memory LKG -> 2) persisted store LKG -> 3) pure L-Sys + L-Org baseline
      const lkg = this.compiledByRepo.get(req.repoKey) ?? previous
        ?? this.compiler.getLastKnownGood(req.repoKey)
        ?? this.recoverPersistedLkg(req.repoKey, req.targetBranch)
        ?? compilePolicy({
          repoKey: req.repoKey,
          targetBranch: req.targetBranch,
          baselineCommitSha: req.baselineCommitSha,
          sourceMode: this.sourceMode,
          orgBaseline: this.orgBaseline,
        })

      const annotated: CompiledPolicy = Object.freeze({
        ...lkg,
        warnings: Object.freeze([
          ...lkg.warnings.filter(w => w.code !== 'LKG_FALLBACK_ON_INVALID_CONFIG'),
          {
            code: 'LKG_FALLBACK_ON_INVALID_CONFIG' as const,
            message: `Baseline refresh failed for ${req.repoKey}@${req.baselineCommitSha}; retained LKG snapshot: ${error.message}`,
          },
        ]),
      })
      this.compiledByRepo.set(req.repoKey, annotated)
      return Object.freeze({
        compiled: annotated,
        usedFallback: true,
        changed: false,
        changedDomains: Object.freeze([]),
        error,
      })
    }
  }

  private recoverPersistedLkg(repoKey: string, targetBranch: string): CompiledPolicy | undefined {
    const cached = this.stateStore.getCompiledLkg?.(repoKey)
    if (cached) return cached
    const saved = this.stateStore.getLatestSnapshot(repoKey)
    if (!saved) return undefined
    try {
      const parsed = parsePolicyYaml(saved.effectiveYaml)
      return compilePolicy({
        repoKey,
        targetBranch,
        baselineCommitSha: saved.snapshot.baselineCommitSha,
        sourceMode: saved.snapshot.sourceMode,
        repoPolicy: parsed,
        orgBaseline: this.orgBaseline,
      })
    } catch {
      return undefined
    }
  }

  private async fetchBaselineMaterials(req: PolicyRefreshRequest): Promise<{
    readonly retainedImport?: boolean
    readonly rosterError?: RosterRefreshError
    readonly yamlText?: string
    readonly ownersFilesContent?: Map<string, string>
    readonly externalRosterFilesContent?: Map<string, string>
    readonly sigRosterBundle?: SigRosterBundle
  }> {
    const fetcher = this.baselineFetcher
    if (!fetcher) {
      if (this.imported.has(req.repoKey)) throw new Error('尚未配置 Git 读取器，保留本地导入')
      return {
        yamlText: this.repoYamlByRepo.get(req.repoKey),
      }
    }

    const policyPath = this.getRepoPolicyPath(req.repoKey)
    const yamlText = fetcher.reader
      ? await fetcher.reader.readFileAtProtectedSha(policyPath, req.baselineCommitSha)
      : undefined

    const retainedImport = yamlText === undefined && this.imported.has(req.repoKey)
    return { ...await this.readRosters(req, retainedImport ? this.getRepoYaml(req.repoKey) : yamlText), retainedImport }
  }

  private async readRosters(req: PolicyRefreshRequest, yamlText?: string) {
    const fetcher = this.baselineFetcher!
    const parsed = yamlText ? parsePolicyYaml(yamlText) : undefined
    const rbac = normalizePolicyInput(parsed).v2.service?.rbac
    const defaults = this.orgBaseline.defaults?.service?.rbac
    // Reject untrusted external references before the first roster read.
    if (parsed) compilePolicy({ ...req, repoPolicy: parsed, orgBaseline: this.orgBaseline })
    const ownersPaths = new Set([...(fetcher.ownersCandidatePaths ?? ['OWNERS', 'MAINTAINERS']),
      ...(rbac?.owners_files ?? this.orgBaseline.ownersFiles)])
    const refs = [rbac?.maintainers_file ?? defaults?.maintainers_file, rbac?.owners_file ?? defaults?.owners_file]
    for (const ref of refs) if (ref && !ref.includes(':')) ownersPaths.add(ref)
    for (const path of ownersPaths) {
      if (/[:@]/.test(path)) throw new PolicyInvariantError('L_SYS_UNSAFE_OWNERS_PATH', 'Invalid local roster path: ' + path)
    }
    const ownersFilesContent = new Map<string, string>()
    if (fetcher.reader) {
      for (const path of ownersPaths) {
        const content = await fetcher.reader.readFileAtProtectedSha(path, req.baselineCommitSha)
        if (content !== undefined) {
          ownersFilesContent.set(path, content)
        }
      }
    }

    const externalRosterFilesContent = new Map<string, string>()
    if (fetcher.loadExternalRosterFile) {
      for (const ref of refs) {
        if (!ref?.includes(':')) continue
        const content = await fetcher.loadExternalRosterFile(ref)
        if (content !== undefined) externalRosterFilesContent.set(ref, content)
      }
    }

    let sigRosterBundle = this.sigBundleByRepo.get(req.repoKey)
    let rosterError: RosterRefreshError | undefined
    if (fetcher.loadSigRosterBundle) {
      try {
        // An empty response revokes grants. Only a failed read can fall back to the verified snapshot.
        sigRosterBundle = await fetcher.loadSigRosterBundle(req)
      } catch (cause) {
        rosterError = new RosterRefreshError('名册读取失败，已降级运行 · ' + String(cause), { cause })
      }
    }
    return {
      yamlText,
      ownersFilesContent: fetcher.reader ? ownersFilesContent : undefined,
      externalRosterFilesContent: fetcher.loadExternalRosterFile ? externalRosterFilesContent : undefined,
      rosterError,
      sigRosterBundle: this.matchingRoster(this.orgBaseline, parsed, sigRosterBundle),
    }
  }

  onPolicyChanged(listener: (event: PolicyChangeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  // ==========================================================================
  // P5 — Dual-Mode YAML/Panel Management, Community L-Org Hot Reload & Circuit
  // ==========================================================================

  effectiveWithProvenance(repoKey?: string): EffectivePolicyWithProvenance {
    const compiled = this.getCompiled(repoKey)
    return Object.freeze({
      compiled,
      provenance: compiled.provenance,
      effectiveYaml: exportPolicyYaml(compiled),
      activeCircuits: Object.freeze([...this.circuitBreaker.snapshot().values()]),
    })
  }

  validateCandidateYaml(yamlText: string, repoKey?: string): PolicyValidationResult {
    const key = this.resolveRepoKey(repoKey)
    try {
      if (!yamlText.trim()) throw new Error('仓库策略不能为空')
      const { policy: preview } = this.compileCandidate(key, yamlText, this.orgBaseline)
      return Object.freeze({
        valid: true,
        errors: Object.freeze([]),
        warnings: preview.warnings,
        previewSnapshot: preview.snapshot,
        previewYaml: exportPolicyYaml(preview),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return Object.freeze({
        valid: false,
        errors: Object.freeze([msg]),
        warnings: Object.freeze([]),
      })
    }
  }

  exportEffectiveYaml(repoKey?: string): string {
    return exportPolicyYaml(this.getCompiled(repoKey))
  }

  /** Returns the raw `.community-workflow/policy.yaml` text last loaded from the repository's protected branch, if present. */
  getRepoYaml(repoKey?: string): string | undefined {
    return this.repoYamlByRepo.get(this.resolveRepoKey(repoKey))
  }

  private compileCandidate(key: string, yaml: string | undefined, org: LOrgBaseline, materials?: Awaited<ReturnType<PolicyEngineCore['readRosters']>>) {
    const current = this.getCompiled(key).snapshot
    const parsed = yaml === undefined ? undefined : parsePolicyYaml(yaml)
    const sig = this.matchingRoster(org, parsed, materials ? materials.sigRosterBundle : this.sigBundleByRepo.get(key))
    const candidate = compilePolicy({
      repoKey: key, targetBranch: current.targetBranch, baselineCommitSha: current.baselineCommitSha,
      repoPolicy: parsed, sourceMode: yaml && this.sourceMode === 'sa-panel' ? 'hybrid' : this.sourceMode,
      panelOverlay: this.panelOverlayByRepo.get(key), orgBaseline: org,
      ownersFilesContent: materials?.ownersFilesContent ?? this.ownersContentByRepo.get(key),
      externalRosterFilesContent: materials?.externalRosterFilesContent ?? this.externalRosterByRepo.get(key),
      sigRosterBundle: sig,
    })
    this.validateCompiled?.(candidate)
    return { policy: candidate, sig }
  }

  importRepoYaml(input: { repoKey?: string; yamlText: string; sourceKind?: 'git' | 'imported' },
    persist?: (candidate: CompiledPolicy, save: () => void) => void,
  ): CompiledPolicy {
    const key = this.resolveRepoKey(input.repoKey)
    if (!input.yamlText.trim()) throw new Error('仓库策略不能为空')
    const previous = this.getCompiled(key)
    const { policy: next, sig } = this.compileCandidate(key, input.yamlText, this.orgBaseline)
    const save = () => this.saveSnapshot(key, next, input.yamlText, sig)
    if (persist) persist(next, save)
    else save()
    this.invalidate(key)
    if (input.sourceKind === 'git') this.imported.delete(key)
    else this.imported.add(key)
    this.sigBundleByRepo.set(key, sig)
    this.repoYamlByRepo.set(key, input.yamlText)
    this.compiledByRepo.set(key, next)
    this.compiler.seedLastKnownGood(key, next)
    this.stateStore.saveCompiledLkg?.(key, next)
    this.emitPolicyChange(key, previous, next)
    return next
  }

  private publish(key: string, previous: CompiledPolicy, next: CompiledPolicy): void {
    this.compiledByRepo.set(key, next)
    this.compiler.seedLastKnownGood(key, next)
    this.persistSnapshot(key, next)
    this.emitPolicyChange(key, previous, next)
  }

  async refreshImportedRosters(key: string): Promise<void> {
    if (!this.baselineFetcher) return
    const gen = this.generations.get(key)
    const yaml = this.getRepoYaml(key)
    const { targetBranch, baselineCommitSha } = this.getSnapshot(key)
    const materials = await this.readRosters({ repoKey: key, targetBranch, baselineCommitSha }, yaml)
    if (this.generations.get(key) !== gen || this.getRepoYaml(key) !== yaml) return
    const { policy: next, sig } = this.compileCandidate(key, yaml, this.orgBaseline, materials)
    if (materials.ownersFilesContent) this.ownersContentByRepo.set(key, materials.ownersFilesContent)
    if (materials.externalRosterFilesContent) this.externalRosterByRepo.set(key, materials.externalRosterFilesContent)
    this.sigBundleByRepo.set(key, sig)
    this.publish(key, this.getCompiled(key), next)
    if (materials.rosterError) throw materials.rosterError
  }

  applyPanelPatch(input: {
    readonly repoKey?: string
    readonly patch: Readonly<Record<string, unknown>>
    readonly operatorLogin: string
  }): PanelPatchResult {
    const key = this.resolveRepoKey(input.repoKey)
    if (this.sourceMode === 'repo-strict') {
      return Object.freeze({
        ok: false,
        errorCode: 'READ_ONLY_IN_REPO_STRICT',
        errors: Object.freeze(['Panel rule edits are read-only in repo-strict mode; submit a PR to .community-workflow/policy.yaml instead.']),
      })
    }

    const previous = this.getCompiled(key)
    if (this.enforcePanelOperatorAuth) {
      const actor = resolveActorRole(previous, { login: input.operatorLogin, isHuman: true })
      if (actor.role === 'contributor' || actor.role === 'committer') {
        return Object.freeze({
          ok: false,
          errorCode: 'UNAUTHORIZED',
          errors: Object.freeze([`Operator "${input.operatorLogin}" requires maintainer or admin role to edit policy rules.`]),
        })
      }
    }

    const prevOverlay = (this.panelOverlayByRepo.get(key) ?? { version: 2 }) as Record<string, unknown>
    const mergedOverlay = deepMergePlain(prevOverlay, input.patch)
    mergedOverlay.version = 2

    try {
      const repoYaml = this.repoYamlByRepo.get(key)
      const parsedRepo = repoYaml !== undefined ? parsePolicyYaml(repoYaml) : undefined
      const next = compilePolicy({
        repoKey: key,
        targetBranch: previous.snapshot.targetBranch,
        baselineCommitSha: this.sourceMode === 'sa-panel'
          ? `panel:${Date.now()}`
          : previous.snapshot.baselineCommitSha,
        sourceMode: this.sourceMode,
        repoPolicy: parsedRepo,
        panelOverlay: mergedOverlay as PolicyV2Input,
        ownersFilesContent: this.ownersContentByRepo.get(key),
        externalRosterFilesContent: this.externalRosterByRepo.get(key),
        sigRosterBundle: this.sigBundleByRepo.get(key),
        orgBaseline: this.orgBaseline,
      })

      this.panelOverlayByRepo.set(key, mergedOverlay as PolicyV2Input)
      this.compiledByRepo.set(key, next)
      this.compiler.seedLastKnownGood(key, next)
      this.persistSnapshot(key, next)
      this.emitPolicyChange(key, previous, next)

      return Object.freeze({
        ok: true,
        compiled: next,
        warnings: next.warnings,
      })
    } catch (err) {
      const isLSys = err instanceof PolicyInvariantError
      return Object.freeze({
        ok: false,
        errorCode: isLSys ? 'L_SYS_VIOLATION' : 'VALIDATION_FAILED',
        errors: Object.freeze([err instanceof Error ? err.message : String(err)]),
      })
    }
  }

  /** Switches authoritative mode (`sa-panel` | `hybrid` | `repo-strict`) at runtime and recompiles tracked repositories. */
  setSourceMode(mode: PolicySourceMode): void {
    this.sourceMode = mode
    for (const [repoKey, prev] of this.compiledByRepo.entries()) {
      const repoYaml = this.repoYamlByRepo.get(repoKey)
      const compiledResult = this.compiler.compileFromYaml({
        validateCompiled: this.validateCompiled,
        repoKey,
        targetBranch: prev.snapshot.targetBranch,
        baselineCommitSha: prev.snapshot.baselineCommitSha,
        yamlText: repoYaml,
        panelOverlay: mode === 'repo-strict' ? undefined : this.panelOverlayByRepo.get(repoKey),
        ownersFilesContent: this.ownersContentByRepo.get(repoKey),
        externalRosterFilesContent: this.externalRosterByRepo.get(repoKey),
        sigRosterBundle: this.sigBundleByRepo.get(repoKey),
        sourceMode: repoYaml && mode === 'sa-panel' ? 'hybrid' : mode,
      })
      this.compiledByRepo.set(repoKey, compiledResult.policy)
      this.persistSnapshot(repoKey, compiledResult.policy)
      this.emitPolicyChange(repoKey, prev, compiledResult.policy)
    }
  }

  /**
   * Hot-reloads community-level `L-Org` baseline from `community-policy.yaml`
   * and recompiles all tracked repositories atomically, emitting P4 `onPolicyChanged` events.
   */
  previewOrgBaseline(input: string | LOrgBaseline) {
    const nextOrg = typeof input === 'string' ? parseCommunityPolicyYaml(input) : input
    const rosters = new Map<string, SigRosterBundle | undefined>()
    const policies = new Map<string, CompiledPolicy>()
    for (const key of this.compiledByRepo.keys()) {
      const { policy, sig } = this.compileCandidate(key, this.getRepoYaml(key), nextOrg)
      policies.set(key, policy)
      rosters.set(key, sig)
    }
    return { nextOrg, policies, rosters }
  }

  captureCommunityRollback(): () => void {
    const org = this.orgBaseline
    const compiler = this.compiler
    const policies = new Map(this.compiledByRepo)
    const rosters = new Map(this.sigBundleByRepo)
    return () => {
      this.orgBaseline = org
      this.compiler = compiler
      for (const [key, compiled] of policies) {
        const previous = this.compiledByRepo.get(key)
        if (previous === compiled) continue
        this.invalidate(key)
        this.sigBundleByRepo.set(key, rosters.get(key))
        this.compiledByRepo.set(key, compiled)
        this.persistSnapshot(key, compiled)
        this.emitPolicyChange(key, previous, compiled)
      }
    }
  }

  commitOrgBaseline({ nextOrg, policies, rosters }: ReturnType<PolicyEngineCore['previewOrgBaseline']>) {
    this.orgBaseline = nextOrg
    this.compiler = new SafePolicyCompiler(nextOrg)
    for (const [key, next] of policies) {
      this.invalidate(key)
      this.sigBundleByRepo.set(key, rosters.get(key))
      this.publish(key, this.getCompiled(key), next)
    }
  }

  updateOrgBaselineFromYaml(communityYamlText: string): {
    readonly ok: boolean
    readonly orgBaseline?: LOrgBaseline
    readonly error?: string
  } {
    try {
      const preview = this.previewOrgBaseline(communityYamlText)
      this.commitOrgBaseline(preview)
      const { nextOrg } = preview
      return Object.freeze({ ok: true, orgBaseline: nextOrg })
    } catch (err) {
      return Object.freeze({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  getOrgBaseline(): LOrgBaseline {
    return this.orgBaseline
  }

  getCircuitBreaker(): RuntimeCircuitBreaker {
    return this.circuitBreaker
  }

  getStateStore(): PolicyStateStore {
    return this.stateStore
  }
}
