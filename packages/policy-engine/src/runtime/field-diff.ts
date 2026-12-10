/**
 * Field-level Inherited vs Override vs Effective comparison (inspired by DSH `ctx.settings` descriptors).
 * Lets Policy Center UI and PolicyInheritanceBar show exact inherited baseline, explicit override,
 * effective compiled value, origin tier, and whether L-Sys/L-Org/Circuit clamped the repo/panel value.
 */
import type { LOrgBaseline } from '../schema/l-org.ts'
import type { CompiledPolicy, PolicyOriginLayer } from '../types/index.ts'

export interface PolicyFieldComparison {
  readonly field: string
  readonly module: string
  readonly effective: unknown
  readonly inherited: unknown
  readonly override?: unknown
  readonly origin: PolicyOriginLayer
  readonly clamped: boolean
}

function stableEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Builds structured inherited/override/effective comparisons across key service & business policy fields.
 */
export function computePolicyFieldComparisons(
  compiled: CompiledPolicy,
  org: LOrgBaseline,
  rawRepoOrPanel?: {
    readonly guardEnabled?: boolean
    readonly guardBurst?: number
    readonly requireCiForMerge?: boolean
    readonly maxEgressScenarios?: Readonly<Record<string, string>>
  },
): readonly PolicyFieldComparison[] {
  const prov = compiled.provenance
  const floors = org.lockedFloors
  const out: PolicyFieldComparison[] = []

  const add = (
    field: string,
    module: string,
    effective: unknown,
    inherited: unknown,
    rawRequested?: unknown,
  ): void => {
    const origin: PolicyOriginLayer = prov[field] ?? 'l-repo-yaml'
    const clamped = (origin === 'l-sys' || origin === 'l-org' || origin === 'circuit')
      && rawRequested !== undefined
      && !stableEqual(rawRequested, effective)
    const override = rawRequested !== undefined && !stableEqual(rawRequested, inherited)
      ? rawRequested
      : (!stableEqual(effective, inherited) && (origin === 'l-repo-yaml' || origin === 'panel') ? effective : undefined)
    out.push({ field, module, effective, inherited, ...(override !== undefined ? { override } : {}), origin, clamped })
  }

  add('service.rbac.admins', 'rbac', compiled.service.rbac.admins, floors?.lockedAdmins ?? [])
  add('service.ingress.paused', 'guard', compiled.service.ingress.paused, false)
  add(
    'service.ingress.guard.enabled',
    'guard',
    compiled.service.ingress.guard.enabled,
    floors?.enforceGuardEnabled ?? true,
    rawRepoOrPanel?.guardEnabled,
  )
  add(
    'service.ingress.guard.burst_limit_per_10m',
    'guard',
    compiled.service.ingress.guard.burstLimitPer10m,
    floors?.maxBurstLimitPer10m ?? 10,
    rawRepoOrPanel?.guardBurst,
  )
  add(
    'business.workflow.require_ci_for_merge',
    'workflow',
    compiled.business.workflow.requireCiForMerge,
    floors?.requireCiForMerge ?? true,
    rawRepoOrPanel?.requireCiForMerge,
  )
  add('business.workflow.roster', 'workflow', compiled.business.workflow.roster, 'maintainers')
  add('business.review.enabled', 'review', compiled.business.review.enabled, true)
  add('business.review.max_files', 'review', compiled.business.review.maxFiles, 50)
  add('business.dedup.enabled', 'dedup', compiled.business.dedup.enabled, true)
  add('business.issue.check.enabled', 'check', compiled.business.issue.check.enabled, true)
  add('business.pr_check.enabled', 'check', compiled.business.prCheck.enabled, true)
  add('business.issue.auto_responder.verify_validity', 'verify', compiled.business.issue.autoResponder.verifyValidity, false)
  add('business.issue.auto_responder.source_attribution', 'verify', compiled.business.issue.autoResponder.sourceAttribution, false)
  add('business.issue.auto_responder.enabled', 'triage', compiled.business.issue.autoResponder.enabled, false)
  add('business.issue.triage_label.enabled', 'triage', compiled.business.issue.triageLabel.enabled, false)
  add('business.ci_doctor.enabled', 'ci', compiled.business.ciDoctor.enabled, false)
  add('business.stale.enabled', 'stale', compiled.business.stale.enabled, false)

  for (const [scenario, mode] of Object.entries(compiled.service.egress.scenarios)) {
    const field = `service.egress.scenarios.${scenario}`
    const inherited = floors?.maxEgressMode ?? 'auto'
    const rawMode = rawRepoOrPanel?.maxEgressScenarios?.[scenario]
    add(field, 'egress', mode, inherited, rawMode)
  }

  return out
}
