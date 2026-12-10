/**
 * Orthogonal Runtime One-Way Circuit Breaker (`RuntimeCircuitBreaker`).
 * Stored independently of repository `policy.yaml` commits:
 * - Can ONLY tighten toward safety (`off < shadow < draft < auto`);
 * - Survives new `policy.yaml` commits;
 * - Reset requires authorized human maintainer + elapsed cooldown (unless explicit force audit override).
 */
import { DEFAULT_L_ORG_BASELINE } from '../schema/l-org.ts'
import {
  EGRESS_MODE_RANK,
  type CircuitCappedMode,
  type CircuitRecord,
  type CircuitTargetKey,
  type EgressMode,
  type RuntimeCircuitBreaker,
  type RuntimeCircuitSnapshot,
  type ScenarioId,
} from '../types/index.ts'

export function minEgressMode(a: EgressMode, b: EgressMode): EgressMode {
  return EGRESS_MODE_RANK[a] <= EGRESS_MODE_RANK[b] ? a : b
}

/** Computes effective egress mode by clamping `repoMode` against active scenario/plugin circuit breakers. */
export function resolveEffectiveEgressMode(
  repoMode: EgressMode,
  circuitState: RuntimeCircuitSnapshot,
  scenarioId?: ScenarioId,
  pluginId?: string,
): { readonly effectiveMode: EgressMode; readonly circuitTripped: boolean } {
  let effective: EgressMode = repoMode

  if (scenarioId) {
    const scenarioCircuit = circuitState.get(`scenario:${scenarioId}`)
    if (scenarioCircuit) {
      effective = minEgressMode(effective, scenarioCircuit.cappedMode)
    }
  }
  if (pluginId) {
    const pluginCircuit = circuitState.get(`plugin:${pluginId}`)
    if (pluginCircuit) {
      effective = minEgressMode(effective, pluginCircuit.cappedMode)
    }
  }

  return {
    effectiveMode: effective,
    circuitTripped: EGRESS_MODE_RANK[effective] < EGRESS_MODE_RANK[repoMode],
  }
}

export class InMemoryCircuitBreaker implements RuntimeCircuitBreaker {
  private readonly records = new Map<string, CircuitRecord>()
  private readonly defaultCooldownMs: number

  constructor(defaultCooldownMs: number = DEFAULT_L_ORG_BASELINE.defaultCircuitCooldownMs) {
    this.defaultCooldownMs = defaultCooldownMs
  }

  snapshot(): RuntimeCircuitSnapshot {
    return new Map(this.records)
  }

  trip(input: {
    readonly targetKey: CircuitTargetKey
    readonly targetMode: CircuitCappedMode
    readonly trippedBy: 'eval_engine' | 'human_emergency'
    readonly reason: string
    readonly nowIso?: string
    readonly cooldownMs?: number
  }): CircuitRecord {
    const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now()
    const trippedAt = new Date(nowMs).toISOString()
    const cooldownDuration = input.cooldownMs ?? this.defaultCooldownMs
    const candidateCooldownUntil = new Date(nowMs + Math.max(0, cooldownDuration)).toISOString()

    const existing = this.records.get(input.targetKey)
    // Monotonic one-way rule: if already capped to an equal or stricter mode, never relax it
    const cappedMode: CircuitCappedMode = existing
      ? (minEgressMode(existing.cappedMode, input.targetMode) as CircuitCappedMode)
      : input.targetMode

    const cooldownUntil = existing && Date.parse(existing.cooldownUntil) > Date.parse(candidateCooldownUntil)
      ? existing.cooldownUntil
      : candidateCooldownUntil

    const record: CircuitRecord = Object.freeze({
      targetKey: input.targetKey,
      cappedMode,
      trippedBy: input.trippedBy,
      reason: input.reason,
      trippedAt: existing ? existing.trippedAt : trippedAt,
      cooldownUntil,
    })
    this.records.set(input.targetKey, record)
    return record
  }

  resetByHuman(input: {
    readonly targetKey: CircuitTargetKey
    readonly operatorLogin: string
    readonly operatorIsAuthorizedMaintainer: boolean
    readonly nowIso: string
    readonly auditReason: string
    readonly forceBeforeCooldown?: boolean
  }): { readonly ok: true } | { readonly ok: false; readonly errorCode: 'UNAUTHORIZED' | 'COOLDOWN_ACTIVE' } {
    if (!input.operatorIsAuthorizedMaintainer || !input.operatorLogin.trim() || !input.auditReason.trim()) {
      return { ok: false, errorCode: 'UNAUTHORIZED' }
    }
    const existing = this.records.get(input.targetKey)
    if (!existing) {
      return { ok: true }
    }
    if (!input.forceBeforeCooldown && Date.parse(input.nowIso) < Date.parse(existing.cooldownUntil)) {
      return { ok: false, errorCode: 'COOLDOWN_ACTIVE' }
    }
    this.records.delete(input.targetKey)
    return { ok: true }
  }
}
