/**
 * Entry Bridge Adapter (`SaPolicyAdapter`):
 * Implements DSH-SA `core/ports.ts#Policy` on top of `@community-workflows/policy-engine` Gate ① (`evaluateIngress`)
 * and `RuntimeCircuitBreaker`, without modifying any upstream `superagent/` files.
 */
import { matchesRosterLogin } from '../../compiler/sig-roster.ts'
import { evaluateIngress } from '../../gates/gate1-ingress.ts'
import { resolveEffectiveEgressMode } from '../../runtime/circuit-breaker.ts'
import {
  SCENARIO_IDS,
  type CommandIntent,
  type CompiledPolicy,
  type IngressDecision,
  type IngressEventInput,
  type PlatformActorRole,
  type PlatformObjectRef,
  type PolicyTraceMeta,
  type RuntimeCircuitBreaker,
} from '../../types/index.ts'

// ============================================================================
// Structural mirror of DSH-SA `src/core/{model,ports}.ts` (100% assignable to Engine)
// ============================================================================

export interface SaActorRef {
  source: string
  id: string
}

export interface SaThreadRef {
  source: string
  id: string
}

export interface SaTriggerLike {
  id: string
  source: string
  threads: SaThreadRef[]
  actor: SaActorRef
  human: boolean
  addressed?: 'mention' | 'direct'
  at: string
  text: string
  meta: Record<string, unknown>
}

export interface SaThreadLike {
  key: string
  ref: SaThreadRef
  subscriptions: string[]
  context?: string[]
}

export type SaAcceptMode = 'off' | 'observe' | 'auto'
export type SaAdmissionCell = 'listedUnaddressed' | 'unlistedAddressed' | 'unlistedUnaddressed'
export type SaStrength = 'explicit' | 'inferred'

export type SaMandateBasis = {
  source?: string
  scope?: Record<string, unknown>
  row?: string
  sender?: string
  rules?: string[]
} & (
  | { via: 'addressed'; addressed: 'mention' | 'direct' }
  | { via: 'followup'; authority?: string }
  | { via: 'admission'; cell: SaAdmissionCell; addressed?: 'mention' | 'direct'; observation?: { mode: SaAcceptMode } }
  | { via: 'listed'; addressed?: 'mention' | 'direct'; observation?: { mode?: SaAcceptMode }; authority?: string }
  | { via: 'bot'; addressed?: 'mention' | 'direct'; observation: { mode: SaAcceptMode } }
  | { via: 'delegation'; task: 'explain' | 'design' | 'code'; addressed: 'mention' }
)

export interface SaMandateLike {
  strength: SaStrength
  policyVersion: string
  basis: SaMandateBasis
  actor: SaActorRef
  scope: string
}

export interface SaTicketLike {
  id: string
  mandate: SaMandateLike
  ended?: { at: string; by: string; outcome: string; reason?: string }
}

export type SaGateResult =
  | { admissible: false; reason: string }
  | { admissible: true; strength: SaStrength; basis: SaMandateBasis }

export interface SaSourceScopeLike {
  scope(input: { source: string; meta: Record<string, unknown> }):
    | { listened: true; observed: boolean; row?: string }
    | { listened: false; reason: string }
}

export interface SaPolicyPort {
  version: string
  paused: boolean
  evalTimeoutMs: number
  gate(trigger: SaTriggerLike, thread: SaThreadLike, tickets: SaTicketLike[]): SaGateResult
  revalidate(mandate: SaMandateLike): boolean
  admitsInferred(rules: readonly string[]): boolean
}

// ============================================================================
// Adapter Configuration & Factory
// ============================================================================

export interface SaPolicyAdapterOptions {
  readonly getCompiledPolicy: () => CompiledPolicy
  readonly repository: string
  readonly circuitBreaker?: RuntimeCircuitBreaker
  readonly sourceScope?: SaSourceScopeLike
  /** Resolves real platform role for a human login on `(source, repository)`. */
  readonly resolveActorRole?: (actor: SaActorRef) => PlatformActorRole
  /** Optional hook querying whether a ticket is currently frozen in two-phase human takeover. */
  readonly isTicketTakenOver?: (ticketId: string) => boolean
  readonly paused?: () => boolean
  readonly evalTimeoutMs?: number
  readonly onTrace?: (trace: PolicyTraceMeta, decision: IngressDecision) => void
}

function detectPlatform(source: string): PlatformObjectRef['platform'] {
  if (source === 'atomgit') return 'atomgit'
  if (source === 'gitcode') return 'gitcode'
  if (source === 'feishu') return 'feishu'
  return 'github'
}

/** Extracts 4-part composite PlatformObjectRef without confusing Issue #4 and PR #4. */
export function extractPlatformObject(trigger: SaTriggerLike, repository: string): PlatformObjectRef {
  const platform = detectPlatform(trigger.source)
  const primaryThreadId = trigger.threads[0]?.id ?? ''
  const typedMatch = /^(issue|pull):([1-9]\d*)$/.exec(primaryThreadId)

  const isPr = trigger.meta.isPr === true || typedMatch?.[1] === 'pull'
  const nativeNumber = trigger.meta.number !== undefined
    ? String(trigger.meta.number)
    : typedMatch?.[2] ?? (primaryThreadId || trigger.id)

  const kind: PlatformObjectRef['kind'] = trigger.meta.ciJob === true
    ? 'ci_job'
    : trigger.meta.ciRun === true
      ? 'ci_run'
      : isPr
        ? 'pr'
        : 'issue'

  return {
    platform,
    repo: typeof trigger.meta.repo === 'string' && trigger.meta.repo.trim() ? trigger.meta.repo : repository,
    kind,
    nativeId: nativeNumber,
  }
}

function detectCommandIntent(trigger: SaTriggerLike): CommandIntent | undefined {
  if (!trigger.addressed) return undefined
  const text = trigger.text.trim().toLowerCase()
  if (/\b(takeover|handover)\b|人工接管|接管/.test(text)) return 'takeover'
  if (/\b(revoke|stop|cancel|abort)\b|撤权|停止|取消(?:工单|任务|开发|分析|设计|执行)?|中止|中断/.test(text)) return 'revoke'
  if (/\bpause\b|暂停/.test(text)) return 'pause'
  if (/\bresume\b|恢复/.test(text)) return 'resume'
  if (/\bmerge\b|合入|合并/.test(text)) return 'merge'
  if (/\bclose\b|关闭/.test(text)) return 'close'
  if (/\b(implement|fix|code)\b|启动开发|代码开发|修复/.test(text)) return 'delegate_code'
  if (/\b(explain|design)\b|解释|方案/.test(text)) return 'delegate_explain'
  return undefined
}

function anyProactiveScenarioAuto(compiled: CompiledPolicy, circuit?: RuntimeCircuitBreaker): boolean {
  const snap = circuit?.snapshot() ?? new Map()
  return SCENARIO_IDS.some(id => {
    const repoMode = compiled.egress.scenarios[id]
    const { effectiveMode } = resolveEffectiveEgressMode(repoMode, snap, id)
    return effectiveMode === 'auto'
  })
}

function anyProactiveScenarioEnabled(compiled: CompiledPolicy, circuit?: RuntimeCircuitBreaker): boolean {
  const snap = circuit?.snapshot() ?? new Map()
  return SCENARIO_IDS.some(id => {
    const repoMode = compiled.egress.scenarios[id]
    const { effectiveMode } = resolveEffectiveEgressMode(repoMode, snap, id)
    return effectiveMode !== 'off'
  })
}

export class SaPolicyAdapter implements SaPolicyPort {
  private readonly options: SaPolicyAdapterOptions

  constructor(options: SaPolicyAdapterOptions) {
    this.options = options
  }

  /**
   * Exposes the `admission` domain hash as `Policy.version` to DSH-SA `Engine`,
   * preventing unrelated `egress` or `verification` changes from needlessly discarding running Evals!
   */
  get version(): string {
    return this.options.getCompiledPolicy().snapshot.domains.admission
  }

  get paused(): boolean {
    return this.options.paused?.() ?? false
  }

  get evalTimeoutMs(): number {
    return this.options.evalTimeoutMs ?? 120_000
  }

  private resolveRole(compiled: CompiledPolicy, actor: SaActorRef, human: boolean, nowIso?: string): PlatformActorRole {
    if (!human) return 'bot'
    if (this.options.resolveActorRole) {
      return this.options.resolveActorRole(actor)
    }
    if (matchesRosterLogin(compiled.service.rbac.admins, actor.id, compiled.service.rbac.strictCaseId)) {
      return 'admin'
    }
    if (matchesRosterLogin(compiled.service.rbac.maintainers, actor.id, compiled.service.rbac.strictCaseId)) {
      return 'maintainer'
    }
    const sigRoster = compiled.admission.sigRoster
    if (sigRoster) {
      if (matchesRosterLogin(sigRoster.maintainers, actor.id, sigRoster.strictCaseGitcodeId)) {
        return 'maintainer'
      }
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
    void nowIso
    return 'contributor'
  }

  gate(trigger: SaTriggerLike, thread: SaThreadLike, tickets: SaTicketLike[]): SaGateResult {
    if (this.options.sourceScope) {
      const scopeRes = this.options.sourceScope.scope({ source: trigger.source, meta: trigger.meta })
      if (!scopeRes.listened) {
        return { admissible: false, reason: scopeRes.reason }
      }
      // Unaddressed events on non-observed scopes with no participating ticket are ignored
      const participatingIds = [...thread.subscriptions, ...tickets.map(t => t.id)].filter(
        id => !thread.context?.includes(id),
      )
      if (!trigger.addressed && !scopeRes.observed && participatingIds.length === 0) {
        return { admissible: false, reason: 'no_mention' }
      }
    }

    const compiled = this.options.getCompiledPolicy()
    const object = extractPlatformObject(trigger, this.options.repository)
    const platformRole = this.resolveRole(compiled, trigger.actor, trigger.human, trigger.at || undefined)
    const commandIntent = detectCommandIntent(trigger)

    const participatingTickets = tickets.filter(t => !thread.context?.includes(t.id))
    const boundTickets = participatingTickets.map(t => {
      const takenOver = this.options.isTicketTakenOver?.(t.id) ?? false
      const status = takenOver
        ? ('handed_over' as const)
        : t.ended
          ? ('ended' as const)
          : ('active' as const)
      return {
        ticketId: t.id,
        status,
        assignees: [] as readonly string[],
      }
    })

    const ingressInput: IngressEventInput = {
      deliveryId: `${trigger.source}:${trigger.id}`,
      object,
      ...(trigger.at ? { nowIso: trigger.at } : {}),
      changedPaths: Array.isArray(trigger.meta.changedPaths)
        ? (trigger.meta.changedPaths.filter((p): p is string => typeof p === 'string'))
        : undefined,
      actor: {
        login: trigger.actor.id,
        isHuman: trigger.human,
        platformRole,
      },
      ...(commandIntent ? { commandIntent } : {}),
      addressedToAgent: Boolean(trigger.addressed),
      boundTickets,
    }

    const decision = evaluateIngress(compiled, ingressInput)
    this.options.onTrace?.(decision.trace, decision)

    if (decision.verdict !== 'allow') {
      return { admissible: false, reason: decision.reasonCode }
    }

    const strength: SaStrength = decision.mandate?.strength
      ?? (platformRole === 'admin' || platformRole === 'maintainer' ? 'explicit' : 'inferred')

    if (strength === 'inferred' && !anyProactiveScenarioEnabled(compiled, this.options.circuitBreaker)) {
      return { admissible: false, reason: 'admission_ignored' }
    }

    const saObsMode: SaAcceptMode = anyProactiveScenarioAuto(compiled, this.options.circuitBreaker)
      ? 'auto'
      : 'observe'

    const recordedScope: Record<string, unknown> = {
      ...trigger.meta,
      __policySnapshotId: compiled.snapshot.snapshotId,
      __ingressLane: decision.lane,
    }

    if (!trigger.human) {
      return {
        admissible: true,
        strength: 'inferred',
        basis: {
          via: 'bot',
          source: trigger.source,
          scope: recordedScope,
          sender: trigger.actor.id || 'system:ci',
          ...(trigger.addressed ? { addressed: trigger.addressed } : {}),
          observation: { mode: saObsMode },
        },
      }
    }

    if (participatingTickets.length > 0 && !trigger.addressed) {
      return {
        admissible: true,
        strength,
        basis: {
          via: 'followup',
          source: trigger.source,
          scope: recordedScope,
          ...(strength === 'explicit' ? { sender: trigger.actor.id } : {}),
        },
      }
    }

    if (strength === 'explicit' && trigger.addressed) {
      return {
        admissible: true,
        strength: 'explicit',
        basis: {
          via: 'addressed',
          addressed: trigger.addressed,
          source: trigger.source,
          scope: recordedScope,
          sender: trigger.actor.id,
        },
      }
    }

    return {
      admissible: true,
      strength,
      basis: {
        via: 'admission',
        cell: trigger.addressed ? 'unlistedAddressed' : 'unlistedUnaddressed',
        ...(trigger.addressed ? { addressed: trigger.addressed } : {}),
        source: trigger.source,
        scope: recordedScope,
        ...(strength === 'inferred' ? { observation: { mode: saObsMode } } : {}),
      },
    }
  }

  admitsInferred(_rules: readonly string[]): boolean {
    const compiled = this.options.getCompiledPolicy()
    return anyProactiveScenarioAuto(compiled, this.options.circuitBreaker)
  }

  revalidate(mandate: SaMandateLike): boolean {
    const compiled = this.options.getCompiledPolicy()

    if (mandate.basis.via === 'bot') {
      const stillTrusted = compiled.admission.trustedBots.has(mandate.actor.id.toLowerCase())
      return stillTrusted && anyProactiveScenarioAuto(compiled, this.options.circuitBreaker)
    }

    if (mandate.strength === 'inferred') {
      return anyProactiveScenarioAuto(compiled, this.options.circuitBreaker)
    }

    // Explicit mandates (including `via === 'delegation'`):
    // 1) Immediately invalidate if the bound ticket/scope is frozen in human takeover
    if (mandate.scope && this.options.isTicketTakenOver?.(mandate.scope)) {
      return false
    }
    const ticketIdFromScope = typeof mandate.basis.scope?.ticketId === 'string'
      ? mandate.basis.scope.ticketId
      : undefined
    if (ticketIdFromScope && this.options.isTicketTakenOver?.(ticketIdFromScope)) {
      return false
    }
    // 2) Re-verify that the originating human actor still holds maintainer/admin authorization
    if (mandate.basis.via === 'delegation') {
      // Explain/design delegations remain allowed for developers unless ticket is taken over;
      // code delegations require live maintainer/admin authority!
      if (mandate.basis.task === 'code') {
        const currentRole = this.resolveRole(compiled, mandate.actor, true)
        return currentRole === 'admin' || currentRole === 'maintainer'
      }
      return true
    }
    const currentRole = this.resolveRole(compiled, mandate.actor, true)
    return currentRole === 'admin' || currentRole === 'maintainer'
  }
}
