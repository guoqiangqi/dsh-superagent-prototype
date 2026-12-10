/**
 * DeepSeek Harness (Cordis) Service Adapter for `@community-workflows/policy-engine`.
 * Provides a zero-dependency structural Cordis mounting helper so `superagent` (Phase 2+) can mount
 * `PolicyEngineCore` as `ctx.policyEngine` with automatic lifecycle cleanup (`ctx.on('dispose', ...)`).
 */
import { PolicyEngineCore, type PolicyEngineCoreOptions } from '../../runtime/engine-service.ts'
import type { PolicyChangeEvent, PolicyEnginePort } from '../../types/index.ts'

/** Minimal structural subset of Cordis `Context` (avoids pulling Cordis as a runtime dependency into `policy-engine`). */
export interface CordisContextLike {
  provide?(name: string, value?: unknown, immediate?: boolean): void
  on?(event: string, listener: (...args: unknown[]) => void): () => void
  emit?(event: string, ...args: unknown[]): void
}

export interface PolicyEngineCordisService extends PolicyEnginePort {
  readonly core: PolicyEngineCore
  dispose(): void
}

/**
 * Creates a Cordis-compatible `PolicyEngineService` backed by `PolicyEngineCore`.
 * Optionally mounts onto `ctx` as `policyEngine` and relays P4 `onPolicyChanged` events onto Cordis `policy/changed`.
 */
export function createCordisPolicyEngineService(
  options: PolicyEngineCoreOptions,
  ctx?: CordisContextLike,
): PolicyEngineCordisService {
  const core = new PolicyEngineCore(options)
  const unsubscribers: Array<() => void> = []

  if (ctx?.emit) {
    const offChange = core.onPolicyChanged((event: PolicyChangeEvent) => {
      ctx.emit?.('policy/changed', event)
    })
    unsubscribers.push(offChange)
  }

  const dispose = () => {
    while (unsubscribers.length > 0) {
      const off = unsubscribers.pop()
      off?.()
    }
  }

  const service: PolicyEngineCordisService = {
    core,
    dispose,
    getCompiled: (repoKey?: string) => core.getCompiled(repoKey),
    getSnapshot: (repoKey?: string) => core.getSnapshot(repoKey),
    resolveActorRole: (input, repoKey) => core.resolveActorRole(input, repoKey),
    authorizeAction: (input, repoKey) => core.authorizeAction(input, repoKey),
    evaluateIngress: (input, repoKey) => core.evaluateIngress(input, repoKey),
    resolveExecutionPlan: (manifests, input, repoKey) => core.resolveExecutionPlan(manifests, input, repoKey),
    getServiceRules: (repoKey) => core.getServiceRules(repoKey),
    getBusinessRules: (repoKey) => core.getBusinessRules(repoKey),
    resolveRoster: (input, repoKey) => core.resolveRoster(input, repoKey),
    reviewEgress: (request, live) => core.reviewEgress(request, live),
    refreshBaseline: (req) => core.refreshBaseline(req),
    onPolicyChanged: (listener) => core.onPolicyChanged(listener),
    effectiveWithProvenance: (repoKey) => core.effectiveWithProvenance(repoKey),
    validateCandidateYaml: (yamlText, repoKey) => core.validateCandidateYaml(yamlText, repoKey),
    exportEffectiveYaml: (repoKey) => core.exportEffectiveYaml(repoKey),
    applyPanelPatch: (input) => core.applyPanelPatch(input),
    getCircuitBreaker: () => core.getCircuitBreaker(),
  }

  if (ctx?.provide) {
    ctx.provide('policyEngine', service, true)
  }
  if (ctx?.on) {
    const offDispose = ctx.on('dispose', dispose)
    unsubscribers.push(offDispose)
  }

  return service
}
