/**
 * Deterministic Canonical JSON serialization & 4-Domain (v1) + 6-Domain (v2) PolicySnapshot hashing.
 * Guarantees that editing one domain leaves all unrelated domain hashes bit-for-bit identical.
 */
import { createHash } from 'node:crypto'
import type {
  CandidateCommitterRecord,
  CompiledBusinessRules,
  CompiledServiceRules,
  CompiledVerificationRule,
  EgressMode,
  MountedSemanticAsset,
  PolicyDomainV2,
  PolicySnapshot,
  PolicySnapshotDomainsV2,
  PolicySourceMode,
  ResolvedRepoSigRoster,
  ScenarioId,
} from '../types/index.ts'

/** Produces a deterministic JSON string with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item)).join(',')}]`
  }
  if (value instanceof Set) {
    const sorted = [...value].map(item => canonicalJson(item)).sort()
    return `[${sorted.join(',')}]`
  }
  if (value instanceof Map) {
    const entries = [...value.entries()]
      .map(([k, v]) => [String(k), v] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>)
      .filter(k => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`
  }
  return JSON.stringify(String(value))
}

export function sha256Hex(payload: string, prefixLen = 16): string {
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, prefixLen)
}

export interface SnapshotDomainPayloads {
  readonly admission: {
    readonly ownersFiles: readonly string[]
    readonly ownersMap: ReadonlyMap<string, readonly string[]>
    readonly trustedBots: ReadonlySet<string>
    readonly candidateCommitters: readonly CandidateCommitterRecord[]
    readonly communityRoster?: import('../types/index.ts').CompiledPolicy['admission']['communityRoster']
    readonly sigRoster?: ResolvedRepoSigRoster
  }
  readonly orchestration: {
    readonly slotPlugins?: import('../types/index.ts').CompiledPolicy['orchestration']['slotPlugins']
    readonly floorPlugins: ReadonlySet<string>
    readonly plugins: Readonly<Record<string, { readonly enabled: boolean; readonly config: Readonly<Record<string, unknown>> }>>
    /** Note: hashes structural spec/skill definition + path + enforcement; baselineCommitSha is tracked separately on snapshot. */
    readonly skillsAndSpecs: readonly Omit<MountedSemanticAsset, 'baselineCommitSha'>[]
  }
  readonly verification: {
    readonly docOnlyExemptGlobs: readonly string[]
    readonly rules: readonly CompiledVerificationRule[]
  }
  readonly egress: {
    readonly scenarios: Readonly<Record<ScenarioId, EgressMode>>
    readonly attention: {
      readonly maxPendingPerMaintainer: number
      readonly batchDigestMinutes: number
      readonly moduleFallbacks: Readonly<Record<string, readonly string[]>>
    }
  }
}

export interface SnapshotDomainPayloadsV2 {
  readonly serviceRbac: {
    readonly rbac: CompiledServiceRules['rbac']
    readonly ownersMap: ReadonlyMap<string, readonly string[]>
    readonly candidateCommitters: readonly CandidateCommitterRecord[]
    readonly sigRoster?: ResolvedRepoSigRoster
  }
  readonly serviceIngress: CompiledServiceRules['ingress']
  readonly serviceEgress: CompiledServiceRules['egress']
  readonly businessWorkflow: CompiledBusinessRules['workflow']
  readonly businessGovernance: {
    readonly plugins?: SnapshotDomainPayloads['orchestration']['plugins']
    readonly slotPlugins?: SnapshotDomainPayloads['orchestration']['slotPlugins']
    readonly review: CompiledBusinessRules['review']
    readonly dedup: CompiledBusinessRules['dedup']
    readonly issue: CompiledBusinessRules['issue']
    readonly prCheck: CompiledBusinessRules['prCheck']
    readonly ciDoctor: CompiledBusinessRules['ciDoctor']
    readonly stale: CompiledBusinessRules['stale']
    readonly assets: readonly Omit<MountedSemanticAsset, 'baselineCommitSha'>[]
  }
  readonly businessVerification: CompiledBusinessRules['verification']
}

export function computePolicySnapshot(params: {
  readonly repoKey: string
  readonly targetBranch: string
  readonly baselineCommitSha: string
  readonly sourceMode: PolicySourceMode
  readonly compiledAt: string
  readonly payloads: SnapshotDomainPayloads
  readonly payloadsV2?: SnapshotDomainPayloadsV2
}): PolicySnapshot {
  const admissionHash = `adm_${sha256Hex(canonicalJson(params.payloads.admission))}`
  const orchestrationHash = `orc_${sha256Hex(canonicalJson(params.payloads.orchestration))}`
  const verificationHash = `ver_${sha256Hex(canonicalJson(params.payloads.verification))}`
  const egressHash = `egr_${sha256Hex(canonicalJson(params.payloads.egress))}`

  const domainsV2: PolicySnapshotDomainsV2 | undefined = params.payloadsV2
    ? Object.freeze({
        serviceRbac: `srbac_${sha256Hex(canonicalJson(params.payloadsV2.serviceRbac))}`,
        serviceIngress: `sing_${sha256Hex(canonicalJson(params.payloadsV2.serviceIngress))}`,
        serviceEgress: `segr_${sha256Hex(canonicalJson(params.payloadsV2.serviceEgress))}`,
        businessWorkflow: `bwf_${sha256Hex(canonicalJson(params.payloadsV2.businessWorkflow))}`,
        businessGovernance: `bgov_${sha256Hex(canonicalJson(params.payloadsV2.businessGovernance))}`,
        businessVerification: `bver_${sha256Hex(canonicalJson(params.payloadsV2.businessVerification))}`,
      })
    : undefined

  const composite = canonicalJson({
    repoKey: params.repoKey,
    targetBranch: params.targetBranch,
    baselineCommitSha: params.baselineCommitSha,
    domains: {
      admission: admissionHash,
      orchestration: orchestrationHash,
      verification: verificationHash,
      egress: egressHash,
    },
    ...(domainsV2 ? { domainsV2 } : {}),
  })

  return Object.freeze({
    snapshotId: `snap_${sha256Hex(composite, 20)}`,
    repoKey: params.repoKey,
    targetBranch: params.targetBranch,
    baselineCommitSha: params.baselineCommitSha,
    sourceMode: params.sourceMode,
    compiledAt: params.compiledAt,
    domains: Object.freeze({
      admission: admissionHash,
      orchestration: orchestrationHash,
      verification: verificationHash,
      egress: egressHash,
    }),
    ...(domainsV2 ? { domainsV2 } : {}),
  })
}

/** Computes which v2 domains changed between two PolicySnapshots. */
export function diffChangedDomainsV2(
  previous: PolicySnapshot | undefined,
  next: PolicySnapshot,
): readonly PolicyDomainV2[] {
  if (!previous?.domainsV2 || !next.domainsV2) {
    return [
      'service.rbac',
      'service.ingress',
      'service.egress',
      'business.workflow',
      'business.governance',
      'business.verification',
    ]
  }
  const changed: PolicyDomainV2[] = []
  if (previous.domainsV2.serviceRbac !== next.domainsV2.serviceRbac) changed.push('service.rbac')
  if (previous.domainsV2.serviceIngress !== next.domainsV2.serviceIngress) changed.push('service.ingress')
  if (previous.domainsV2.serviceEgress !== next.domainsV2.serviceEgress) changed.push('service.egress')
  if (previous.domainsV2.businessWorkflow !== next.domainsV2.businessWorkflow) changed.push('business.workflow')
  if (previous.domainsV2.businessGovernance !== next.domainsV2.businessGovernance) changed.push('business.governance')
  if (previous.domainsV2.businessVerification !== next.domainsV2.businessVerification) changed.push('business.verification')
  return changed
}
