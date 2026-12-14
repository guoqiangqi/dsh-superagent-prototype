/**
 * Optional SuperAgent bridge to the two stateless Python profile workers.
 * PolicyEngineBridge gates calls on externalProfilePlugins. Only explicitly configured,
 * repository-bound snapshots can produce shadow advice. Failure leaves L1 rules intact.
 */
import type { DeliveryProfile } from './delivery-profile.ts'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

interface ProfileAdvice {
  readonly authority?: 'Hypothesis'
  readonly egressMode?: 'shadow'
  readonly pluginVersion?: string
  readonly snapshotSha256?: string
  readonly evaluationSha256?: string
  readonly deliveryHistory?: readonly DeliveryProfile[]
}

export interface ExternalTrustGateResult extends ProfileAdvice {
  readonly decision: 'intercept' | 'defer' | 'admit'
  readonly queuePriority?: 'expedite' | 'normal' | 'defer' | 'lowest_defer' | 'rejected_at_gate'
  readonly trustScore?: number | null
  readonly coldStart?: boolean
  readonly redlineTriggered?: boolean
  readonly reviewDepthPolicy?: 'determined_by_change_impact_only'
  readonly talentCultivation?: { readonly eligibleForCandidateCommitter: boolean; readonly reason: string }
  readonly summary: string
}

export interface ExternalMaintainerTriageResult extends ProfileAdvice {
  readonly recommendedAssignees: readonly string[]
  readonly coReviewers: readonly string[]
  readonly avoidedOverloaded: readonly string[]
  readonly executiveSummary: string
}

interface ProfileInput {
  readonly deliveryHistory?: readonly DeliveryProfile[]
  readonly repository: string
  readonly platform?: string
  readonly number?: number
  readonly itemType: 'issue' | 'pr'
  readonly authorLogin: string
  readonly title: string
  readonly changedPaths?: readonly string[]
}

interface TrustInput extends ProfileInput {
  readonly body: string
}

interface TriageInput extends ProfileInput {
  readonly changedPaths: readonly string[]
  readonly labels: readonly string[]
  readonly candidateOwners: readonly string[]
}

export interface ProfilePluginBridgeExecutors {
  readonly evaluateContributorTrust?: (input: TrustInput) => Promise<ExternalTrustGateResult | undefined>
  readonly evaluateMaintainerTriage?: (input: TriageInput) => Promise<ExternalMaintainerTriageResult | undefined>
}

type WorkerResult = Record<string, any>
const workerTypes = {
  contributor: { pkg: 'dsh-contributor-trust-gate', entry: 'evaluateContributorTrustGate' },
  maintainer: { pkg: 'dsh-maintainer-triage', entry: 'recommendTriageAssignees' },
} as const

async function runWorker(input: TrustInput | TriageInput, kind: keyof typeof workerTypes, timeoutMs: number): Promise<WorkerResult | undefined> {
  const { platform, number, itemType, repository } = input
  if (!number || !Number.isSafeInteger(number) || number < 1
    || (platform !== 'github' && platform !== 'gitcode' && platform !== 'atomgit')) return undefined

  // Snapshot databases key on repository, not platform. Never read a GitCode snapshot for GitHub.
  const prefix = platform === 'github' ? 'CANN_GITHUB_' : 'CANN_'
  const store = process.env[prefix + kind.toUpperCase() + '_STORE_PATH']?.trim()
  if (!store || !existsSync(store)) return undefined
  const { pkg, entry } = workerTypes[kind]
  // Only load the installed sibling package. Never import an arbitrary worker from the active checkout.
  const dir = ['../../../packages/', '../../packages/']
    .map(path => resolve(fileURLToPath(new URL(path, import.meta.url)), pkg))
    .find(path => existsSync(resolve(path, 'bridge.mjs')))
  if (!dir) return undefined
  const manifest = JSON.parse(readFileSync(resolve(dir, 'plugin-manifest.json'), 'utf8'))
  const slotId = kind === 'contributor' ? itemType + '.intake-dedup'
    : itemType === 'pr' ? 'pr.merge-acceptance' : 'issue.triage-assign'
  if (manifest.requiresWriteToken !== false || manifest.write_permissions?.length !== 0
    || !manifest.canonical_slots?.includes(slotId)) return undefined

  const worker = (await import(pathToFileURL(resolve(dir, 'bridge.mjs')).href))[entry]
  const result = await worker({
    work_item: {
      repository, platform, kind: itemType, number, author: input.authorLogin, title: input.title,
      ...('body' in input ? { body: input.body } : { labels: input.labels }),
      changed_files: input.changedPaths ?? [],
    },
    store_path: resolve(store),
    require_repository_match: true,
    llm_mode: 'deterministic',
  }, undefined, { timeoutMs, pythonPath: process.env.CANN_PYTHON_BIN?.trim() || 'python3' })

  if (result?.authority !== 'Hypothesis' || result.egress_mode_recommended !== 'shadow'
    || result.platform_object?.id !== [platform, repository, itemType, number].join(':')
    || result.trace?.plugin_id !== manifest.plugin_id || result.trace?.plugin_version !== manifest.version
    || result.analysis?.method !== 'deterministic_only') return undefined
  return result
}

function provenance(result: WorkerResult, input: ProfileInput): ProfileAdvice {
  return {
    authority: 'Hypothesis', egressMode: 'shadow', pluginVersion: result.trace.plugin_version,
    snapshotSha256: result.trace.snapshot_sha256 ?? result.data_freshness?.snapshot_sha256,
    evaluationSha256: result.analysis.evaluation_sha256,
    // Delivery evidence is a separate, scoped view. Snapshots may already include these PRs.
    // Never add these counters to worker scores or bypass any review requirement.
    ...(input.deliveryHistory?.length ? { deliveryHistory: input.deliveryHistory } : {}),
  }
}

/** Uses built-in worker cancellation so a timeout also terminates the Python subprocess. */
export class ExternalProfilePluginBridge {
  private readonly customExecutors?: ProfilePluginBridgeExecutors
  private readonly timeoutMs: number

  constructor(options?: { readonly executors?: ProfilePluginBridgeExecutors; readonly timeoutMs?: number }) {
    this.customExecutors = options?.executors
    this.timeoutMs = options?.timeoutMs ?? 3000
  }

  async evaluateContributorTrust(input: TrustInput): Promise<ExternalTrustGateResult | undefined> {
    try {
      if (this.customExecutors?.evaluateContributorTrust) return await this.customExecutors.evaluateContributorTrust(input)
      const res = await runWorker(input, 'contributor', this.timeoutMs)
      if (!res || !['admit', 'intercept', 'defer'].includes(res.verdict)) return undefined
      const profile = res.trust_profile
      if (profile?.review_depth_policy !== 'determined_by_change_impact_only'
        || typeof profile.redline_triggered !== 'boolean'
        || (res.verdict === 'intercept') !== profile.redline_triggered) return undefined
      const talent = profile.talent_cultivation
      return Object.freeze({
        ...provenance(res, input),
        decision: res.verdict,
        queuePriority: res.queue_priority,
        trustScore: profile.trust_score,
        coldStart: res.contributor_archetype === 'cold_start_newcomer'
          || (profile.trust_score === null && profile.behavioral_evidence_sufficient === false),
        redlineTriggered: profile.redline_triggered,
        reviewDepthPolicy: profile.review_depth_policy,
        talentCultivation: Object.freeze({ eligibleForCandidateCommitter: talent.eligible_for_candidate_committer, reason: talent.reason }),
        summary: res.executive_summary,
      })
    } catch {
      return undefined
    }
  }

  async evaluateMaintainerTriage(input: TriageInput): Promise<ExternalMaintainerTriageResult | undefined> {
    try {
      if (this.customExecutors?.evaluateMaintainerTriage) return await this.customExecutors.evaluateMaintainerTriage(input)
      const res = await runWorker(input, 'maintainer', this.timeoutMs)
      if (!res || res.recommendation_status !== 'recommended') return undefined
      const owners = new Set(input.candidateOwners)
      const notAuthor = (handle: string) => input.itemType !== 'pr' || handle.toLowerCase() !== input.authorLogin.toLowerCase()
      const avoided: string[] = res.avoided_overloaded.map((row: WorkerResult) => row.handle)
      const recommended: string[] = res.recommended_list
        .filter((row: WorkerResult) => owners.has(row.handle) && notAuthor(row.handle) && !avoided.includes(row.handle)
          && ['A', 'B'].includes(row.priority_tier) && ['maintainer', 'committer'].includes(row.role))
        .map((row: WorkerResult) => row.handle)
      if (!recommended.length) return undefined
      const coReviewers: string[] = res.co_reviewers
        .filter((row: WorkerResult) => recommended.includes(row.mentor) && notAuthor(row.handle))
        .map((row: WorkerResult) => row.handle)
      return Object.freeze({
        ...provenance(res, input),
        recommendedAssignees: Object.freeze(recommended),
        coReviewers: Object.freeze(coReviewers),
        avoidedOverloaded: Object.freeze(avoided),
        executiveSummary: recommended.length === res.recommended_list.length && coReviewers.length === res.co_reviewers.length
          ? res.executive_summary : '按本单维护范围筛选后，建议由 ' + recommended.map(h => '@' + h).join('、') + ' 处理。',
      })
    } catch {
      return undefined
    }
  }
}
