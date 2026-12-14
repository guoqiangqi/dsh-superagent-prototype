/**
 * Optional runtime bridge from SuperAgent's main workflow loop to the external
 * `dsh-contributor-trust-gate` (v0.3.0) and `dsh-maintainer-triage` (v0.6.1) profile packages.
 *
 * Strictly gated behind `GovernanceFeatureFlags.externalProfilePlugins` (`COMMUNITY_ENABLE_PROFILE_PLUGINS`,
 * default `false`). When disabled or when the external Python bridge / store is unavailable, every method
 * returns `undefined` cleanly so built-in L1 `intake-guard` and `OWNERS` routing run uninterrupted.
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export interface ExternalTrustGateResult {
  readonly decision: 'intercept' | 'defer' | 'admit'
  readonly queuePriority?: 'expedite' | 'normal' | 'defer'
  readonly trustScore?: number | null
  readonly coldStart?: boolean
  readonly redlineTriggered?: boolean
  readonly summary: string
  readonly pluginVersion?: string
}

export interface ExternalMaintainerTriageResult {
  readonly recommendedAssignees: readonly string[]
  readonly coReviewers: readonly string[]
  readonly avoidedOverloaded: readonly string[]
  readonly executiveSummary: string
  readonly pluginVersion?: string
}

export interface ProfilePluginBridgeExecutors {
  readonly evaluateContributorTrust?: (input: {
    readonly repository: string
    readonly itemType: 'issue' | 'pr'
    readonly authorLogin: string
    readonly title: string
    readonly body: string
    readonly changedPaths?: readonly string[]
  }) => Promise<ExternalTrustGateResult | undefined>
  readonly evaluateMaintainerTriage?: (input: {
    readonly repository: string
    readonly itemType: 'issue' | 'pr'
    readonly authorLogin: string
    readonly title: string
    readonly changedPaths: readonly string[]
    readonly labels: readonly string[]
    readonly candidateOwners: readonly string[]
  }) => Promise<ExternalMaintainerTriageResult | undefined>
}

function locatePackageBridge(pkgName: string): string | undefined {
  const candidates = [
    resolve(process.cwd(), 'packages', pkgName, 'bridge.mjs'),
    resolve(process.cwd(), '..', 'packages', pkgName, 'bridge.mjs'),
    resolve(new URL('../../packages', import.meta.url).pathname, pkgName, 'bridge.mjs'),
    resolve(new URL('../../../packages', import.meta.url).pathname, pkgName, 'bridge.mjs'),
  ]
  return candidates.find(p => existsSync(p))
}

function locatePackageStore(pkgName: string, filename: string): string | undefined {
  const candidates = [
    resolve(process.cwd(), 'packages', pkgName, 'data', filename),
    resolve(process.cwd(), '..', 'packages', pkgName, 'data', filename),
    resolve(new URL('../../packages', import.meta.url).pathname, pkgName, 'data', filename),
    resolve(new URL('../../../packages', import.meta.url).pathname, pkgName, 'data', filename),
  ]
  return candidates.find(p => existsSync(p))
}

/** Bridges external `dsh-contributor-trust-gate` and `dsh-maintainer-triage` profile engines into SuperAgent's main workflow with timeout & fail-open fallback. */
export class ExternalProfilePluginBridge {
  private readonly customExecutors?: ProfilePluginBridgeExecutors
  private readonly timeoutMs: number

  constructor(options?: { readonly executors?: ProfilePluginBridgeExecutors; readonly timeoutMs?: number }) {
    this.customExecutors = options?.executors
    this.timeoutMs = options?.timeoutMs ?? 3000
  }

  async evaluateContributorTrust(input: {
    readonly repository: string
    readonly itemType: 'issue' | 'pr'
    readonly authorLogin: string
    readonly title: string
    readonly body: string
    readonly changedPaths?: readonly string[]
  }): Promise<ExternalTrustGateResult | undefined> {
    if (this.customExecutors?.evaluateContributorTrust) {
      return this.customExecutors.evaluateContributorTrust(input)
    }
    const bridgePath = locatePackageBridge('dsh-contributor-trust-gate')
    if (!bridgePath) return undefined
    try {
      const mod: any = await import(pathToFileURL(bridgePath).href)
      const fn = mod.runTrustGate ?? mod.evaluateContributorTrust ?? mod.default
      if (typeof fn !== 'function') return undefined
      const storePath = process.env.CANN_CONTRIBUTOR_STORE_PATH
        || locatePackageStore('dsh-contributor-trust-gate', 'cann_ops_nn-contributor-profiles.sqlite')
      const res = await Promise.race([
        Promise.resolve(fn({
          repository: input.repository,
          item_type: input.itemType,
          author: input.authorLogin,
          title: input.title,
          body: input.body,
          changed_paths: [...(input.changedPaths ?? [])],
          llm_mode: 'deterministic',
          ...(storePath ? { store_path: storePath } : {}),
        })),
        new Promise<undefined>(resolveTimeout => setTimeout(() => resolveTimeout(undefined), this.timeoutMs)),
      ])
      if (!res || typeof res !== 'object') return undefined
      const verdict = String(res.verdict ?? res.decision ?? 'admit').toLowerCase()
      const decision: ExternalTrustGateResult['decision'] = verdict === 'intercept'
        ? 'intercept'
        : verdict === 'defer'
          ? 'defer'
          : 'admit'
      return Object.freeze({
        decision,
        queuePriority: res.queue_priority ?? (decision === 'defer' ? 'defer' : 'normal'),
        trustScore: typeof res.trust_score === 'number' ? res.trust_score : null,
        coldStart: Boolean(res.cold_start),
        redlineTriggered: Boolean(res.redline_triggered || decision === 'intercept'),
        summary: String(res.summary ?? res.executive_summary ?? `trust-gate verdict=${decision}`),
        ...(typeof res.plugin_version === 'string' ? { pluginVersion: res.plugin_version } : {}),
      })
    } catch {
      return undefined
    }
  }

  async evaluateMaintainerTriage(input: {
    readonly repository: string
    readonly itemType: 'issue' | 'pr'
    readonly authorLogin: string
    readonly title: string
    readonly changedPaths: readonly string[]
    readonly labels: readonly string[]
    readonly candidateOwners: readonly string[]
  }): Promise<ExternalMaintainerTriageResult | undefined> {
    if (this.customExecutors?.evaluateMaintainerTriage) {
      return this.customExecutors.evaluateMaintainerTriage(input)
    }
    const bridgePath = locatePackageBridge('dsh-maintainer-triage')
    if (!bridgePath) return undefined
    try {
      const mod: any = await import(pathToFileURL(bridgePath).href)
      const fn = mod.runMaintainerTriage ?? mod.evaluateMaintainerTriage ?? mod.default
      if (typeof fn !== 'function') return undefined
      const storePath = process.env.CANN_MAINTAINER_STORE_PATH
        || locatePackageStore('dsh-maintainer-triage', 'samples/cann_catlass-profiles.sqlite')
        || locatePackageStore('dsh-maintainer-triage', 'mock-profile-store.json')
      const res = await Promise.race([
        Promise.resolve(fn({
          repository: input.repository,
          item_type: input.itemType,
          author: input.authorLogin,
          title: input.title,
          changed_paths: [...input.changedPaths],
          labels: [...input.labels],
          candidate_owners: [...input.candidateOwners],
          llm_mode: 'deterministic',
          ...(storePath ? { store_path: storePath } : {}),
        })),
        new Promise<undefined>(resolveTimeout => setTimeout(() => resolveTimeout(undefined), this.timeoutMs)),
      ])
      if (!res || typeof res !== 'object') return undefined
      const recList = Array.isArray(res.recommended_list)
        ? res.recommended_list.map((r: any) => String(r?.login ?? r?.gitcode_id ?? r ?? '').trim()).filter(Boolean)
        : []
      const coList = Array.isArray(res.co_reviewers)
        ? res.co_reviewers.map((r: any) => String(r?.login ?? r?.gitcode_id ?? r ?? '').trim()).filter(Boolean)
        : []
      const avoided = Array.isArray(res.avoided_overloaded)
        ? res.avoided_overloaded.map((r: any) => String(r ?? '').trim()).filter(Boolean)
        : []
      if (recList.length === 0) return undefined
      return Object.freeze({
        recommendedAssignees: Object.freeze(recList),
        coReviewers: Object.freeze(coList),
        avoidedOverloaded: Object.freeze(avoided),
        executiveSummary: String(res.executive_summary ?? `maintainer-triage recommended ${recList.join(', ')}`),
        ...(typeof res.plugin_version === 'string' ? { pluginVersion: res.plugin_version } : {}),
      })
    } catch {
      return undefined
    }
  }
}
