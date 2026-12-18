/**
 * Field-level Inherited vs Override vs Effective comparison (inspired by DSH `ctx.settings` descriptors).
 * Lets Policy Center UI and PolicyInheritanceBar show exact inherited baseline, explicit override,
 * effective compiled value, origin tier, and whether L-Sys/L-Org/Circuit clamped the repo/panel value.
 */
import { compilePolicy } from '../compiler/merge.ts'
import { canonicalPlugins, effectivePolicyDocument, type PolicyV2 } from '../schema/policy-v2.ts'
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
  readonly clampedHint?: string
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
    readonly includeDefaults?: boolean
    readonly parsedRepoV2?: PolicyV2
    readonly guardEnabled?: boolean
    readonly guardBurst?: number
    readonly requireCiForMerge?: boolean
    readonly maxEgressScenarios?: Readonly<Record<string, string>>
  },
): readonly PolicyFieldComparison[] {
  const prov = compiled.provenance
  const floors = org.lockedFloors
  const out: PolicyFieldComparison[] = []

  if (rawRepoOrPanel?.parsedRepoV2 || rawRepoOrPanel?.includeDefaults) {
    const raw = rawRepoOrPanel.parsedRepoV2
    const fallback = effectivePolicyDocument(compilePolicy({
      repoKey: compiled.snapshot.repoKey, targetBranch: compiled.snapshot.targetBranch,
      baselineCommitSha: compiled.snapshot.baselineCommitSha, orgBaseline: org,
    }))
    const read = (root: unknown, field: string): unknown => (field.startsWith('service.rbac.permissions.')
      ? ['service', 'rbac', 'permissions', field.slice('service.rbac.permissions.'.length)]
      : field.split('.')).reduce<unknown>(
      (value, part) => (value as Record<string, unknown> | undefined)?.[part], root)
    const doc = effectivePolicyDocument(compiled)
    const pluginIds: Record<string, string> = {
      'service.ingress.guard.enabled': 'intake-guard', 'business.dedup.enabled': 'intake-dedup',
      'business.issue.check.enabled': 'issue-check', 'business.issue.auto_responder.enabled': 'auto-responder',
      'business.issue.triage_label.enabled': 'triage-label', 'business.stale.enabled': 'stale',
      'business.review.enabled': 'review', 'business.ci_doctor.enabled': 'ci-doctor', 'business.pr_check.enabled': 'pr-check',
    }
    const plugins = canonicalPlugins(raw?.business?.plugins)
    const fields = new Set([...Object.keys(prov), 'service.rbac.community_roster', 'service.rbac.candidate_committers',
      'service.egress.attention.module_fallbacks', 'business.verification.rules', 'business.skills_and_specs',
      'business.slot_plugins', 'business.plugins', 'business.issue.triage_label.label_rules'])
    for (const field of fields) {
      if (field.startsWith('orchestration.')) continue
      const effective = read(doc, field)
      const inherited = read(org.defaults, field) ?? read(fallback, field)
      const pluginId = pluginIds[field]
      const override = read(raw, field) ?? (pluginId ? plugins[pluginId]?.enabled : undefined)
      const origin = override !== undefined ? 'l-repo-yaml' : prov[field] ?? 'l-org'
      const clamped = override !== undefined && (prov[field] === 'l-org' || prov[field] === 'l-sys')
        && !stableEqual(override, effective)
      out.push({ field, module: field.split('.').at(-2)!, effective, inherited, override, origin, clamped,
        ...(clamped ? { clampedHint: (prov[field] === 'l-sys' ? '系统红线' : '社区硬底线') + '钳制' } : {}) })
    }
    if (raw) return out
    const panel = computePolicyFieldComparisons(compiled, org, { ...rawRepoOrPanel, includeDefaults: false })
    return out.map(value => panel.find(item => item.field === value.field && item.clamped) ?? value)
  }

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
