/**
 * L-Org: Community Default Baseline & Safety Floor Configuration.
 * Supports both zero-config built-in fallback (`DEFAULT_L_ORG_BASELINE`) and
 * YAML/API-driven community-level baselines (`community-policy.yaml`) with monotonic `locked_floors`.
 */
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { z } from 'zod'
import { isSafeRepoRelativePath } from './l-sys.ts'
import {
  EGRESS_MODES,
  type CommunityRole,
  type CompiledBusinessRules,
  type CompiledServiceRules,
  type EgressMode,
  type LOrgFloorSkillSpec,
  type PolicyAction,
  type ScenarioId,
} from '../types/index.ts'
import {
  BusinessRulesBlockSchema,
  canonicalPluginId,
  canonicalPlugins,
  DEFAULT_RBAC_PERMISSIONS,
  ServiceRulesBlockSchema,
  ServiceRbacBlockSchema,
} from './policy-v2.ts'
import { RepoPolicyParseError } from './repo-policy.ts'

/** Monotonic community safety floors that individual repositories may tighten, never loosen or disable. */
export interface LOrgLockedFloors {
  /** Plugins that cannot be disabled by any repository. */
  readonly floorPlugins: readonly string[]
  /** Project-level baseline Skills (e.g. Issue/PR normalization) that repositories cannot remove, redirect, or downgrade. */
  readonly floorSkillIds?: readonly string[]
  /** Upper bound on egress autonomy (`off < shadow < draft < auto`) across all scenarios. */
  readonly maxEgressMode?: EgressMode
  /** Upper bound on `service.ingress.guard.burst_limit_per_10m` (lower is stricter). */
  readonly maxBurstLimitPer10m?: number
  /** If true, repositories cannot disable `business.workflow.require_ci_for_merge`. */
  readonly requireCiForMerge?: boolean
  /** If true, repositories cannot disable `service.ingress.guard.enabled`. */
  readonly enforceGuardEnabled?: boolean
  /** Community-wide administrators who always retain `admin` role across all repos. */
  readonly lockedAdmins?: readonly string[]
}

export interface LOrgBaseline {
  /** Keep the validated wire representation, including extension keys and explicit empty lists. */
  readonly defaults?: CommunityPolicy['defaults']
  readonly metadata?: CommunityPolicy['metadata']
  readonly communityName?: string
  readonly ownersFiles: readonly string[]
  readonly trustedBots: readonly string[]
  /** Whitelisted centralized community governance repositories allowed for cross-repo SIG/file roster loading (prevents SSRF / untrusted repo injection). */
  readonly allowedRosterRepos: readonly string[]
  /** Default SIG directory & org-info path inside the whitelisted community governance repository. */
  readonly defaultRosterConfig: {
    readonly enabled?: boolean
    readonly repo: string
    readonly branch: string
    readonly sigsDir: string
    readonly orgInfoPath: string
    readonly strictCaseGitcodeId: boolean
  }
  /** Safety-critical plugins that single repositories cannot turn off (monotonic floor). */
  readonly floorPlugins: readonly string[]
  /** Project-level baseline workflow contract Skills (e.g. Issue/PR precheck normalization) locked across all repositories. */
  readonly floorSkills?: readonly LOrgFloorSkillSpec[]
  readonly defaultPlugins: Readonly<Record<string, { readonly enabled: boolean; readonly config: Readonly<Record<string, unknown>> }>>
  readonly docOnlyExemptGlobs: readonly string[]
  readonly defaultRetroactiveForVerification: boolean
  readonly defaultScenarioModes: Readonly<Record<ScenarioId, EgressMode>>
  readonly defaultMaxPendingPerMaintainer: number
  readonly defaultBatchDigestMinutes: number
  readonly defaultCircuitCooldownMs: number
  /** Monotonic community floors (optional on legacy custom LOrgBaseline objects). */
  readonly lockedFloors?: LOrgLockedFloors
  /** Community-level default Service Rules (v2). */
  readonly defaultService?: Partial<{
    readonly rbac: Partial<CompiledServiceRules['rbac']>
    readonly ingress: Partial<{
      readonly evalMode: 'off' | 'observe' | 'auto'
      readonly evalTimeoutMs: number
      readonly paused: boolean
      readonly guard: Partial<CompiledServiceRules['ingress']['guard']>
      readonly sourceAdmission: Partial<CompiledServiceRules['ingress']['sourceAdmission']>
    }>
    readonly egress: Partial<{
      readonly requireHumanApprovalForHighRisk: boolean
      readonly scenarios: Readonly<Partial<Record<ScenarioId, EgressMode>>>
      readonly batchDigestMinutes: number
      readonly moduleFallbacks: Readonly<Record<string, readonly string[]>>
      readonly maxPendingPerMaintainer: number
    }>
  }>
  /** Community-level default Business Rules (v2). */
  readonly defaultBusiness?: Partial<{
    readonly workflow: Partial<Omit<CompiledBusinessRules['workflow'], 'assessmentRules'>> & {
      readonly assessmentRules?: Partial<CompiledBusinessRules['workflow']['assessmentRules']>
    }
    readonly review: Partial<CompiledBusinessRules['review']>
    readonly dedup: Partial<CompiledBusinessRules['dedup']>
    readonly issue: {
      readonly check?: Partial<CompiledBusinessRules['issue']['check']>
      readonly autoResponder?: Partial<CompiledBusinessRules['issue']['autoResponder']>
      readonly triageLabel?: Partial<CompiledBusinessRules['issue']['triageLabel']>
    }
    readonly prCheck: Partial<CompiledBusinessRules['prCheck']>
    readonly ciDoctor: Partial<CompiledBusinessRules['ciDoctor']>
    readonly stale: Partial<CompiledBusinessRules['stale']>
  }>
}

export const DEFAULT_SERVICE_RULES_BASELINE: CompiledServiceRules = Object.freeze({
  rbac: Object.freeze({
    admins: Object.freeze([]),
    maintainers: Object.freeze([]),
    trustedBots: new Set<string>(['cann-robot']),
    ownersFiles: Object.freeze(['OWNERS', 'MAINTAINERS']),
    strictCaseId: true,
    permissions: DEFAULT_RBAC_PERMISSIONS,
  }),
  ingress: Object.freeze({
    evalMode: 'observe',
    evalTimeoutMs: 120_000,
    paused: false,
    guard: Object.freeze({
      enabled: true,
      trustRoster: 'either',
      burstLimitPer10m: 5,
      duplicateWindowMinutes: 60,
      quarantineLabel: 'needs-human-review',
      maxPendingNonMaintainer: 10,
      blockEmptyBody: false,
      minBodyLength: 0,
      trustedAuthors: Object.freeze([]),
      blockedAuthors: Object.freeze([]),
    }),
    sourceAdmission: Object.freeze({
      listedUnaddressed: 'observe',
      unlistedAddressed: 'observe',
      unlistedUnaddressed: 'off',
      fallbackReviewers: Object.freeze([]),
    }),
  }),
  egress: Object.freeze({
    scenarios: Object.freeze({
      issue_missing_info: 'shadow',
      issue_root_cause_dedup: 'shadow',
      issue_auto_response: 'shadow',
      pr_competing_selection: 'shadow',
      pr_ci_diagnosis: 'shadow',
      pr_incremental_review: 'shadow',
      reviewer_recommendation: 'shadow',
      intake_coarse_screening: 'shadow',
      stale_lifecycle: 'shadow',
    }),
    attention: Object.freeze({
      maxPendingPerMaintainer: 5,
      batchDigestMinutes: 30,
      moduleFallbacks: Object.freeze({}),
    }),
    requireHumanApprovalForHighRisk: true,
  }),
})

export const DEFAULT_BUSINESS_RULES_BASELINE: CompiledBusinessRules = Object.freeze({
  workflow: Object.freeze({
    roster: 'maintainers',
    prByPath: true,
    fallbackToRoot: true,
    requireCiForMerge: true,
    maxAutoReviewers: 2,
    assessmentRules: Object.freeze({
      enabled: false,
      minDescriptionLength: 20,
      requireReproSteps: false,
      labelPrefix: 'triage/',
    }),
  }),
  review: Object.freeze({
    enabled: true,
    roster: 'owners',
    autoReviewOnOpen: true,
    incrementalReview: true,
    strictMode: false,
    maxFiles: 50,
    ignoreGlobs: Object.freeze(['**/*.lock', '**/package-lock.json', '**/pnpm-lock.yaml']),
    checklist: Object.freeze([]),
  }),
  dedup: Object.freeze({
    enabled: true,
    similarityThreshold: 0.78,
    lookbackDays: 90,
    maxCandidates: 5,
    excludeLabels: Object.freeze([]),
  }),
  issue: Object.freeze({
    check: Object.freeze({
      enabled: true,
      requiredSections: Object.freeze([]),
      missingInfoLabel: 'needs-more-info',
      autoComment: true,
    }),
    autoResponder: Object.freeze({
      enabled: true,
      verifyValidity: false,
      sourceAttribution: false,
      maxReferences: 5,
      confidenceThreshold: 0.7,
    }),
    triageLabel: Object.freeze({
      enabled: true,
      roster: 'maintainers',
      autoAssign: true,
      labelRules: Object.freeze({}),
      defaultLabels: Object.freeze([]),
    }),
  }),
  prCheck: Object.freeze({
    enabled: true,
    conflictWarning: true,
    requireLinkedIssue: false,
    maxDiffLines: 2000,
    roster: 'owners',
  }),
  verification: Object.freeze({
    docOnlyExemptGlobs: Object.freeze(['docs/**', '**/*.md']),
    rules: Object.freeze([]),
  }),
  ciDoctor: Object.freeze({
    enabled: true,
    autoDiagnoseFailures: true,
    maxLogLines: 500,
    ignoreJobs: Object.freeze([]),
  }),
  stale: Object.freeze({
    enabled: false,
    daysBeforeStale: 60,
    daysBeforeClose: 14,
    staleLabel: 'stale',
    exemptLabels: Object.freeze(['pinned', 'security', 'keep-open']),
    exemptMilestones: Object.freeze([]),
    closePr: false,
  }),
  assets: Object.freeze([]),
})

export const DEFAULT_L_ORG_FLOOR_SKILLS: readonly LOrgFloorSkillSpec[] = Object.freeze([
  Object.freeze({
    id: 'issue-precheck-skill',
    kind: 'skill',
    defaultPath: '.community-workflow/skills/issue-precheck/SKILL.md',
    appliesToPaths: Object.freeze(['**']),
    stages: Object.freeze(['I0'] as const),
    enforcement: 'enforced',
  }),
  Object.freeze({
    id: 'pr-precheck-skill',
    kind: 'skill',
    defaultPath: '.community-workflow/skills/pr-precheck/SKILL.md',
    appliesToPaths: Object.freeze(['**']),
    stages: Object.freeze(['P0'] as const),
    enforcement: 'enforced',
  }),
])

export const DEFAULT_L_ORG_BASELINE: LOrgBaseline = Object.freeze({
  communityName: 'default-community',
  ownersFiles: Object.freeze(['OWNERS', 'MAINTAINERS']),
  trustedBots: Object.freeze(['cann-robot']),
  allowedRosterRepos: Object.freeze(['cann/community']),
  defaultRosterConfig: Object.freeze({
    repo: 'cann/community',
    branch: 'master',
    sigsDir: 'CANN/sigs',
    orgInfoPath: 'CANN/org-info.yaml',
    strictCaseGitcodeId: true,
  }),
  floorPlugins: Object.freeze(['intake-guard']),
  floorSkills: DEFAULT_L_ORG_FLOOR_SKILLS,
  defaultPlugins: Object.freeze({
    'intake-guard': Object.freeze({ enabled: true, config: Object.freeze({ burst_limit_per_10m: 5 }) }),
    'intake-dedup': Object.freeze({ enabled: true, config: Object.freeze({}) }),
    'auto-responder': Object.freeze({ enabled: true, config: Object.freeze({ verify_validity: false, source_attribution: false }) }),
    'issue-check': Object.freeze({ enabled: true, config: Object.freeze({}) }),
    'triage-label': Object.freeze({ enabled: true, config: Object.freeze({}) }),
    'pr-check': Object.freeze({ enabled: true, config: Object.freeze({ conflict_warning: true }) }),
    'ci-doctor': Object.freeze({ enabled: true, config: Object.freeze({}) }),
    stale: Object.freeze({ enabled: false, config: Object.freeze({}) }),
    review: Object.freeze({ enabled: true, config: Object.freeze({}) }),
  }),
  docOnlyExemptGlobs: Object.freeze(['docs/**', '**/*.md']),
  defaultRetroactiveForVerification: false,
  /** All proactive unaddressed scenarios start in zero-noise `shadow` mode until verified by pilot accuracy data. */
  defaultScenarioModes: Object.freeze({
    issue_missing_info: 'shadow',
    issue_root_cause_dedup: 'shadow',
    issue_auto_response: 'shadow',
    pr_competing_selection: 'shadow',
    pr_ci_diagnosis: 'shadow',
    pr_incremental_review: 'shadow',
    reviewer_recommendation: 'shadow',
    intake_coarse_screening: 'shadow',
    stale_lifecycle: 'shadow',
  }),
  defaultMaxPendingPerMaintainer: 5,
  defaultBatchDigestMinutes: 30,
  defaultCircuitCooldownMs: 24 * 60 * 60 * 1000,
  lockedFloors: Object.freeze({
    floorPlugins: Object.freeze(['intake-guard']),
    floorSkillIds: Object.freeze(['issue-precheck-skill', 'pr-precheck-skill']),
    enforceGuardEnabled: true,
  }),
})

// ============================================================================
// Configurable Community Policy YAML Schema (`community-policy.yaml`)
// ============================================================================

const RepoSlugSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Must be an org/repo slug')

const LoginSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._\[\]-]{0,79}$/, 'Invalid login format')

const RosterPathSchema = z.string().trim().min(1).max(300)
  .refine(path => isSafeRepoRelativePath(path) && !/[:@\x00-\x1f\x7f]/.test(path), 'Unsafe roster path')

export const CommunityPolicySchema = z
  .object({
    version: z.literal(2).default(2),
    kind: z.literal('CommunityPolicy').optional(),
    metadata: z
      .object({
        description: z.string().trim().min(1).max(500).optional(),
        maintainer_sig: z.string().trim().min(1).max(120).optional(),
      })
      .strict()
      .optional(),
    community_name: z.string().trim().min(1).max(120).optional(),
    allowed_roster_repos: z.array(RepoSlugSchema).min(1).max(50).optional(),
    default_roster: z
      .object({
        enabled: z.boolean().optional(),
        repo: RepoSlugSchema.optional(),
        branch: z.string().trim().min(1).max(120).optional(),
        sigs_dir: RosterPathSchema.optional(),
        org_info_path: RosterPathSchema.optional(),
        strict_case_gitcode_id: z.boolean().optional(),
      })
      .strict()
      .optional(),
    locked_floors: z
      .object({
        floor_plugins: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
        floor_skills: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
        max_egress_mode: z.enum(EGRESS_MODES).optional(),
        max_burst_limit_per_10m: z.number().int().min(1).max(1000).optional(),
        require_ci_for_merge: z.boolean().optional(),
        enforce_guard_enabled: z.boolean().optional(),
        locked_admins: z.array(LoginSchema).max(100).optional(),
      })
      .strict()
      .optional(),
    defaults: z
      .object({
        service: ServiceRulesBlockSchema.optional(),
        business: BusinessRulesBlockSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

export type CommunityPolicyInput = z.input<typeof CommunityPolicySchema>
export type CommunityPolicy = z.output<typeof CommunityPolicySchema>

export type CommunityPolicyScope = 'combined' | 'service' | 'business'
export interface CommunityPolicyLayers {
  readonly combinedYaml?: string
  readonly serviceYaml?: string
  readonly businessYaml?: string
}

const floors = CommunityPolicySchema.shape.locked_floors.unwrap()
export const CommunityServicePolicySchema = CommunityPolicySchema
  .omit({ allowed_roster_repos: true, default_roster: true })
  .extend({
    kind: z.enum(['CommunityServicePolicy', 'CommunityPolicy']).optional(),
    locked_floors: floors.omit({ floor_skills: true }).optional(),
    defaults: z.object({
      service: ServiceRulesBlockSchema.extend({
        rbac: ServiceRbacBlockSchema.omit({ community_roster: true }).optional(),
      }).optional(),
    }).strict().optional(),
  })

export const CommunityBusinessPolicySchema = CommunityPolicySchema.extend({
  kind: z.enum(['CommunityBusinessPolicy', 'CommunityPolicy']).optional(),
  locked_floors: floors.omit({ locked_admins: true, enforce_guard_enabled: true, max_burst_limit_per_10m: true }).optional(),
  defaults: z.object({ business: BusinessRulesBlockSchema.optional() }).strict().optional(),
})

const schemas = { combined: CommunityPolicySchema, service: CommunityServicePolicySchema, business: CommunityBusinessPolicySchema }

function parseLayer(yamlContent: string, scope: CommunityPolicyScope): CommunityPolicy {
  let raw: unknown
  try {
    raw = parseYaml(yamlContent)
  } catch (err) {
    throw new RepoPolicyParseError(`Invalid YAML syntax in community-policy.yaml: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (raw === null || raw === undefined) {
    throw new RepoPolicyParseError('社区策略必须包含 YAML 映射')
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RepoPolicyParseError('community-policy.yaml root must be a YAML mapping object')
  }
  const parsed = schemas[scope].safeParse(raw)
  if (!parsed.success) {
    const issues = parsed.error.issues.map(i => `${i.path.join('.') || '<root>'}: ${i.message}`)
    throw new RepoPolicyParseError(`Invalid community-policy.yaml schema: ${issues.join('; ')}`, issues)
  }
  return { ...parsed.data, kind: 'CommunityPolicy' }
}

export function parseCommunityPolicyYaml(yaml: string, base = DEFAULT_L_ORG_BASELINE) {
  return buildLOrgBaselineFromCommunityPolicy(parseLayer(yaml, 'combined'), base)
}

export function replaceCommunityLayer(current: CommunityPolicyLayers, scope: CommunityPolicyScope, yaml: string,
  refreshAll = false): CommunityPolicyLayers {
  // A batch refresh updates the remaining legacy half without dropping a successfully migrated side.
  if (scope === 'combined') return Object.freeze({ ...(refreshAll ? current : {}), combinedYaml: yaml })
  const next = { ...current, [scope + 'Yaml']: yaml }
  if (next.serviceYaml !== undefined && next.businessYaml !== undefined) delete next.combinedYaml
  return Object.freeze(next)
}

function anyTrue(...values: (boolean | undefined)[]) {
  return values.includes(true) ? true : values.includes(false) ? false : undefined
}

export function compileCommunityBaselineFromLayers(layers: CommunityPolicyLayers, base = DEFAULT_L_ORG_BASELINE): LOrgBaseline {
  const { combinedYaml, serviceYaml, businessYaml } = layers
  if (serviceYaml === undefined && businessYaml === undefined) {
    return combinedYaml === undefined ? base : parseCommunityPolicyYaml(combinedYaml, base)
  }
  const legacy = combinedYaml !== undefined && (serviceYaml === undefined || businessYaml === undefined)
    ? parseLayer(combinedYaml, 'combined') : undefined
  const service = serviceYaml === undefined ? legacy : parseLayer(serviceYaml, 'service')
  const business = businessYaml === undefined ? legacy : parseLayer(businessYaml, 'business')
  const sf = service?.locked_floors
  const bf = business?.locked_floors
  const builtIn = base.lockedFloors
  const modes = [builtIn?.maxEgressMode, sf?.max_egress_mode, bf?.max_egress_mode]
  const burst = [builtIn?.maxBurstLimitPer10m, sf?.max_burst_limit_per_10m].filter((v): v is number => v !== undefined)
  // The embedded roster belongs to the legacy business layer, even when service migrates first.
  const svc = service?.defaults?.service
  const inherited = businessYaml === undefined ? legacy?.defaults?.service?.rbac?.community_roster : undefined
  const rbac = inherited ? { ...svc?.rbac, community_roster: inherited } : svc?.rbac && { ...svc.rbac }
  if (rbac && !inherited) delete rbac.community_roster
  return buildLOrgBaselineFromCommunityPolicy({
    version: 2,
    community_name: business?.community_name ?? service?.community_name,
    metadata: business?.metadata ?? service?.metadata,
    allowed_roster_repos: business?.allowed_roster_repos,
    default_roster: business?.default_roster,
    defaults: { service: rbac ? { ...svc, rbac } : svc, business: business?.defaults?.business },
    locked_floors: {
      floor_plugins: [...(builtIn?.floorPlugins ?? []), ...(sf?.floor_plugins ?? []), ...(bf?.floor_plugins ?? [])],
      floor_skills: bf?.floor_skills,
      max_egress_mode: EGRESS_MODES.find(mode => modes.includes(mode)),
      max_burst_limit_per_10m: burst.length ? Math.min(...burst) : undefined,
      require_ci_for_merge: anyTrue(builtIn?.requireCiForMerge, sf?.require_ci_for_merge, bf?.require_ci_for_merge),
      enforce_guard_enabled: anyTrue(builtIn?.enforceGuardEnabled, sf?.enforce_guard_enabled),
      locked_admins: sf?.locked_admins,
    },
  }, base)
}

export function parseCommunityServicePolicyYaml(serviceYaml: string, base = DEFAULT_L_ORG_BASELINE) {
  return compileCommunityBaselineFromLayers({ serviceYaml }, base)
}

export function parseCommunityBusinessPolicyYaml(businessYaml: string, base = DEFAULT_L_ORG_BASELINE) {
  return compileCommunityBaselineFromLayers({ businessYaml }, base)
}

export function buildLOrgBaselineFromCommunityPolicy(
  policy: CommunityPolicy,
  base: LOrgBaseline = DEFAULT_L_ORG_BASELINE,
): LOrgBaseline {
  const svc = policy.defaults?.service
  const biz = policy.defaults?.business

  const floorPlugins = [
    ...new Set([
      ...base.floorPlugins.map(canonicalPluginId),
      ...(policy.locked_floors?.floor_plugins ?? []).map(canonicalPluginId),
    ]),
  ]
  const floorSkillIds = [
    ...new Set([
      ...(base.lockedFloors?.floorSkillIds ?? (base.floorSkills ?? []).map(s => s.id)),
      ...(policy.locked_floors?.floor_skills ?? []),
    ]),
  ]

  const allowedRosterRepos = policy.allowed_roster_repos
    ? [...new Set(policy.allowed_roster_repos)]
    : [...base.allowedRosterRepos]

  const defaultScenarioModes: Record<ScenarioId, EgressMode> = {
    ...base.defaultScenarioModes,
    ...(svc?.egress?.scenarios ?? {}),
  }

  const defaultPlugins: Record<string, { readonly enabled: boolean; readonly config: Readonly<Record<string, unknown>> }> = {
    ...base.defaultPlugins,
  }
  if (biz?.plugins) {
    for (const [id, entry] of Object.entries(canonicalPlugins(biz.plugins))) {
      const { enabled, ...rest } = entry
      const prev = defaultPlugins[id]
      defaultPlugins[id] = Object.freeze({
        enabled: enabled ?? prev?.enabled ?? true,
        config: Object.freeze({ ...(prev?.config ?? {}), ...rest }),
      })
    }
  }
  if (svc?.ingress?.guard) {
    const prev = defaultPlugins['intake-guard']
    defaultPlugins['intake-guard'] = Object.freeze({
      enabled: svc.ingress.guard.enabled ?? prev?.enabled ?? true,
      config: Object.freeze({
        ...(prev?.config ?? {}),
        ...(svc.ingress.guard.burst_limit_per_10m !== undefined ? { burst_limit_per_10m: svc.ingress.guard.burst_limit_per_10m } : {}),
        ...(svc.ingress.guard.trust_roster !== undefined ? { trust_roster: svc.ingress.guard.trust_roster } : {}),
      }),
    })
  }

  const permissionsOverride: Record<PolicyAction, readonly CommunityRole[]> | undefined = svc?.rbac?.permissions
    ? (() => {
        const merged = { ...DEFAULT_RBAC_PERMISSIONS } as Record<PolicyAction, readonly CommunityRole[]>
        for (const [k, v] of Object.entries(svc.rbac.permissions)) {
          if (v) merged[k as PolicyAction] = Object.freeze([...v])
        }
        return Object.freeze(merged)
      })()
    : undefined

  return Object.freeze({
    ...base,
    defaults: policy.defaults ?? base.defaults,
    metadata: policy.metadata ?? base.metadata,
    communityName: policy.community_name ?? base.communityName,
    ownersFiles: Object.freeze(svc?.rbac?.owners_files ?? [...base.ownersFiles]),
    trustedBots: Object.freeze([
      ...new Set([...base.trustedBots, ...(svc?.rbac?.trusted_bots ?? [])]),
    ]),
    allowedRosterRepos: Object.freeze(allowedRosterRepos),
    defaultRosterConfig: Object.freeze({
      enabled: policy.default_roster?.enabled ?? base.defaultRosterConfig.enabled,
      repo: policy.default_roster?.repo ?? base.defaultRosterConfig.repo,
      branch: policy.default_roster?.branch ?? base.defaultRosterConfig.branch,
      sigsDir: policy.default_roster?.sigs_dir ?? base.defaultRosterConfig.sigsDir,
      orgInfoPath: policy.default_roster?.org_info_path ?? base.defaultRosterConfig.orgInfoPath,
      strictCaseGitcodeId: policy.default_roster?.strict_case_gitcode_id ?? base.defaultRosterConfig.strictCaseGitcodeId,
    }),
    floorPlugins: Object.freeze(floorPlugins),
    defaultPlugins: Object.freeze(defaultPlugins),
    docOnlyExemptGlobs: Object.freeze(biz?.verification?.doc_only_exempt_globs ?? [...base.docOnlyExemptGlobs]),
    defaultScenarioModes: Object.freeze(defaultScenarioModes),
    defaultMaxPendingPerMaintainer: svc?.egress?.attention?.max_pending_per_maintainer ?? base.defaultMaxPendingPerMaintainer,
    defaultBatchDigestMinutes: svc?.egress?.attention?.batch_digest_minutes ?? base.defaultBatchDigestMinutes,
    lockedFloors: Object.freeze({
      floorPlugins: Object.freeze(floorPlugins),
      ...(floorSkillIds.length > 0 ? { floorSkillIds: Object.freeze(floorSkillIds) } : {}),
      ...(policy.locked_floors?.max_egress_mode !== undefined
        ? { maxEgressMode: policy.locked_floors.max_egress_mode }
        : base.lockedFloors?.maxEgressMode !== undefined
          ? { maxEgressMode: base.lockedFloors.maxEgressMode }
          : {}),
      ...(policy.locked_floors?.max_burst_limit_per_10m !== undefined
        ? { maxBurstLimitPer10m: policy.locked_floors.max_burst_limit_per_10m }
        : base.lockedFloors?.maxBurstLimitPer10m !== undefined
          ? { maxBurstLimitPer10m: base.lockedFloors.maxBurstLimitPer10m }
          : {}),
      ...(policy.locked_floors?.require_ci_for_merge !== undefined
        ? { requireCiForMerge: policy.locked_floors.require_ci_for_merge }
        : base.lockedFloors?.requireCiForMerge !== undefined
          ? { requireCiForMerge: base.lockedFloors.requireCiForMerge }
          : {}),
      ...(policy.locked_floors?.enforce_guard_enabled !== undefined
        ? { enforceGuardEnabled: policy.locked_floors.enforce_guard_enabled }
        : base.lockedFloors?.enforceGuardEnabled !== undefined
          ? { enforceGuardEnabled: base.lockedFloors.enforceGuardEnabled }
          : {}),
      ...(policy.locked_floors?.locked_admins
        ? { lockedAdmins: Object.freeze([...policy.locked_floors.locked_admins]) }
        : base.lockedFloors?.lockedAdmins
          ? { lockedAdmins: base.lockedFloors.lockedAdmins }
          : {}),
    }),
    defaultService: svc ? Object.freeze({
      rbac: svc.rbac ? Object.freeze({
        ...(svc.rbac.owners_files ? { ownersFiles: svc.rbac.owners_files } : {}),
        ...(svc.rbac.trusted_bots ? { trustedBots: new Set(svc.rbac.trusted_bots) } : {}),
        ...(svc.rbac.admins ? { admins: Object.freeze([...svc.rbac.admins]) } : {}),
        ...(svc.rbac.maintainers ? { maintainers: Object.freeze([...svc.rbac.maintainers]) } : {}),
        ...(svc.rbac.maintainers_file ? { maintainersFile: svc.rbac.maintainers_file } : {}),
        ...(svc.rbac.owners_file ? { ownersFile: svc.rbac.owners_file } : {}),
        ...(svc.rbac.strict_case_id !== undefined ? { strictCaseId: svc.rbac.strict_case_id } : {}),
        ...(permissionsOverride ? { permissions: permissionsOverride } : {}),
      }) : undefined,
      ingress: svc.ingress ? Object.freeze({
        ...(svc.ingress.eval_mode ? { evalMode: svc.ingress.eval_mode } : {}),
        ...(svc.ingress.eval_timeout_ms !== undefined ? { evalTimeoutMs: svc.ingress.eval_timeout_ms } : {}),
        ...(svc.ingress.paused !== undefined ? { paused: svc.ingress.paused } : {}),
        ...(svc.ingress.guard ? {
          guard: Object.freeze({
            ...(svc.ingress.guard.enabled !== undefined ? { enabled: svc.ingress.guard.enabled } : {}),
            ...(svc.ingress.guard.trust_roster ? { trustRoster: svc.ingress.guard.trust_roster } : {}),
            ...(svc.ingress.guard.burst_limit_per_10m !== undefined ? { burstLimitPer10m: svc.ingress.guard.burst_limit_per_10m } : {}),
            ...(svc.ingress.guard.duplicate_window_minutes !== undefined ? { duplicateWindowMinutes: svc.ingress.guard.duplicate_window_minutes } : {}),
            ...(svc.ingress.guard.quarantine_label ? { quarantineLabel: svc.ingress.guard.quarantine_label } : {}),
            ...(svc.ingress.guard.max_pending_non_maintainer !== undefined ? { maxPendingNonMaintainer: svc.ingress.guard.max_pending_non_maintainer } : {}),
            ...(svc.ingress.guard.block_empty_body !== undefined ? { blockEmptyBody: svc.ingress.guard.block_empty_body } : {}),
            ...(svc.ingress.guard.min_body_length !== undefined ? { minBodyLength: svc.ingress.guard.min_body_length } : {}),
            ...(svc.ingress.guard.trusted_authors ? { trustedAuthors: Object.freeze([...svc.ingress.guard.trusted_authors]) } : {}),
            ...(svc.ingress.guard.blocked_authors ? { blockedAuthors: Object.freeze([...svc.ingress.guard.blocked_authors]) } : {}),
          }),
        } : {}),
        ...(svc.ingress.source_admission ? {
          sourceAdmission: Object.freeze({
            ...(svc.ingress.source_admission.listed_unaddressed ? { listedUnaddressed: svc.ingress.source_admission.listed_unaddressed } : {}),
            ...(svc.ingress.source_admission.unlisted_addressed ? { unlistedAddressed: svc.ingress.source_admission.unlisted_addressed } : {}),
            ...(svc.ingress.source_admission.unlisted_unaddressed ? { unlistedUnaddressed: svc.ingress.source_admission.unlisted_unaddressed } : {}),
            ...(svc.ingress.source_admission.fallback_reviewers ? { fallbackReviewers: Object.freeze([...svc.ingress.source_admission.fallback_reviewers]) } : {}),
          }),
        } : {}),
      }) : undefined,
      egress: svc.egress
        ? Object.freeze({
            batchDigestMinutes: svc.egress.attention?.batch_digest_minutes,
            moduleFallbacks: svc.egress.attention?.module_fallbacks,
            ...(svc.egress.require_human_approval_for_high_risk !== undefined
              ? { requireHumanApprovalForHighRisk: svc.egress.require_human_approval_for_high_risk }
              : {}),
            ...(svc.egress.scenarios ? { scenarios: Object.freeze({ ...svc.egress.scenarios }) } : {}),
            ...(svc.egress.attention?.max_pending_per_maintainer !== undefined
              ? { maxPendingPerMaintainer: svc.egress.attention.max_pending_per_maintainer }
              : {}),
          })
        : undefined,
    }) : base.defaultService,
    defaultBusiness: biz ? Object.freeze({
      workflow: biz.workflow ? Object.freeze({
        ...(biz.workflow.assessment_rules ? { assessmentRules: {
          enabled: biz.workflow.assessment_rules.enabled,
          minDescriptionLength: biz.workflow.assessment_rules.min_description_length,
          requireReproSteps: biz.workflow.assessment_rules.require_repro_steps,
          labelPrefix: biz.workflow.assessment_rules.label_prefix,
        } } : {}),
        ...(biz.workflow.roster ? { roster: biz.workflow.roster } : {}),
        ...(biz.workflow.pr_by_path !== undefined ? { prByPath: biz.workflow.pr_by_path } : {}),
        ...(biz.workflow.fallback_to_root !== undefined ? { fallbackToRoot: biz.workflow.fallback_to_root } : {}),
        ...(biz.workflow.require_ci_for_merge !== undefined ? { requireCiForMerge: biz.workflow.require_ci_for_merge } : {}),
        ...(biz.workflow.max_auto_reviewers !== undefined ? { maxAutoReviewers: biz.workflow.max_auto_reviewers } : {}),
      }) : undefined,
      review: biz.review ? Object.freeze({
        ...(biz.review.enabled !== undefined ? { enabled: biz.review.enabled } : {}),
        ...(biz.review.roster ? { roster: biz.review.roster } : {}),
        ...(biz.review.auto_review_on_open !== undefined ? { autoReviewOnOpen: biz.review.auto_review_on_open } : {}),
        ...(biz.review.incremental_review !== undefined ? { incrementalReview: biz.review.incremental_review } : {}),
        ...(biz.review.strict_mode !== undefined ? { strictMode: biz.review.strict_mode } : {}),
        ...(biz.review.max_files !== undefined ? { maxFiles: biz.review.max_files } : {}),
        ...(biz.review.ignore_globs ? { ignoreGlobs: Object.freeze([...biz.review.ignore_globs]) } : {}),
        ...(biz.review.checklist ? { checklist: Object.freeze([...biz.review.checklist]) } : {}),
      }) : undefined,
      dedup: biz.dedup ? Object.freeze({
        ...(biz.dedup.enabled !== undefined ? { enabled: biz.dedup.enabled } : {}),
        ...(biz.dedup.similarity_threshold !== undefined ? { similarityThreshold: biz.dedup.similarity_threshold } : {}),
        ...(biz.dedup.lookback_days !== undefined ? { lookbackDays: biz.dedup.lookback_days } : {}),
        ...(biz.dedup.max_candidates !== undefined ? { maxCandidates: biz.dedup.max_candidates } : {}),
        ...(biz.dedup.exclude_labels ? { excludeLabels: Object.freeze([...biz.dedup.exclude_labels]) } : {}),
      }) : undefined,
      issue: biz.issue ? Object.freeze({
        ...(biz.issue.check ? {
          check: Object.freeze({
            ...(biz.issue.check.enabled !== undefined ? { enabled: biz.issue.check.enabled } : {}),
            ...(biz.issue.check.required_sections ? { requiredSections: Object.freeze([...biz.issue.check.required_sections]) } : {}),
            ...(biz.issue.check.missing_info_label ? { missingInfoLabel: biz.issue.check.missing_info_label } : {}),
            ...(biz.issue.check.auto_comment !== undefined ? { autoComment: biz.issue.check.auto_comment } : {}),
          }),
        } : {}),
        ...(biz.issue.auto_responder ? {
          autoResponder: Object.freeze({
            ...(biz.issue.auto_responder.enabled !== undefined ? { enabled: biz.issue.auto_responder.enabled } : {}),
            ...(biz.issue.auto_responder.verify_validity !== undefined ? { verifyValidity: biz.issue.auto_responder.verify_validity } : {}),
            ...(biz.issue.auto_responder.source_attribution !== undefined ? { sourceAttribution: biz.issue.auto_responder.source_attribution } : {}),
            ...(biz.issue.auto_responder.max_references !== undefined ? { maxReferences: biz.issue.auto_responder.max_references } : {}),
            ...(biz.issue.auto_responder.confidence_threshold !== undefined ? { confidenceThreshold: biz.issue.auto_responder.confidence_threshold } : {}),
          }),
        } : {}),
        ...(biz.issue.triage_label ? {
          triageLabel: Object.freeze({
            ...(biz.issue.triage_label.enabled !== undefined ? { enabled: biz.issue.triage_label.enabled } : {}),
            ...(biz.issue.triage_label.roster ? { roster: biz.issue.triage_label.roster } : {}),
            ...(biz.issue.triage_label.auto_assign !== undefined ? { autoAssign: biz.issue.triage_label.auto_assign } : {}),
            ...(biz.issue.triage_label.label_rules ? { labelRules: Object.freeze({ ...biz.issue.triage_label.label_rules }) } : {}),
            ...(biz.issue.triage_label.default_labels ? { defaultLabels: Object.freeze([...biz.issue.triage_label.default_labels]) } : {}),
          }),
        } : {}),
      }) : undefined,
      prCheck: biz.pr_check ? Object.freeze({
        ...(biz.pr_check.enabled !== undefined ? { enabled: biz.pr_check.enabled } : {}),
        ...(biz.pr_check.conflict_warning !== undefined ? { conflictWarning: biz.pr_check.conflict_warning } : {}),
        ...(biz.pr_check.require_linked_issue !== undefined ? { requireLinkedIssue: biz.pr_check.require_linked_issue } : {}),
        ...(biz.pr_check.max_diff_lines !== undefined ? { maxDiffLines: biz.pr_check.max_diff_lines } : {}),
        ...(biz.pr_check.allowed_title_pattern ? { allowedTitlePattern: biz.pr_check.allowed_title_pattern } : {}),
        ...(biz.pr_check.roster ? { roster: biz.pr_check.roster } : {}),
      }) : undefined,
      ciDoctor: biz.ci_doctor ? Object.freeze({
        ...(biz.ci_doctor.enabled !== undefined ? { enabled: biz.ci_doctor.enabled } : {}),
        ...(biz.ci_doctor.auto_diagnose_failures !== undefined ? { autoDiagnoseFailures: biz.ci_doctor.auto_diagnose_failures } : {}),
        ...(biz.ci_doctor.max_log_lines !== undefined ? { maxLogLines: biz.ci_doctor.max_log_lines } : {}),
        ...(biz.ci_doctor.ignore_jobs ? { ignoreJobs: Object.freeze([...biz.ci_doctor.ignore_jobs]) } : {}),
      }) : undefined,
      stale: biz.stale ? Object.freeze({
        ...(biz.stale.enabled !== undefined ? { enabled: biz.stale.enabled } : {}),
        ...(biz.stale.days_before_stale !== undefined ? { daysBeforeStale: biz.stale.days_before_stale } : {}),
        ...(biz.stale.days_before_close !== undefined ? { daysBeforeClose: biz.stale.days_before_close } : {}),
        ...(biz.stale.stale_label ? { staleLabel: biz.stale.stale_label } : {}),
        ...(biz.stale.exempt_labels ? { exemptLabels: Object.freeze([...biz.stale.exempt_labels]) } : {}),
        ...(biz.stale.exempt_milestones ? { exemptMilestones: Object.freeze([...biz.stale.exempt_milestones]) } : {}),
        ...(biz.stale.close_pr !== undefined ? { closePr: biz.stale.close_pr } : {}),
      }) : undefined,
    }) : base.defaultBusiness,
  })
}

/**
 * Serializes an `LOrgBaseline` into clean, section-commented `community-policy.yaml` (version: 2)
 * suitable for structured UI export, Git review, and lossless round-tripping via `parseCommunityPolicyYaml()`.
 */
function communityDocument(org: LOrgBaseline): CommunityPolicy {
  return {
    version: 2,
    kind: 'CommunityPolicy',
    ...(org.communityName ? { community_name: org.communityName } : {}),
    allowed_roster_repos: [...org.allowedRosterRepos],
    default_roster: {
      enabled: org.defaultRosterConfig.enabled,
      repo: org.defaultRosterConfig.repo,
      branch: org.defaultRosterConfig.branch,
      sigs_dir: org.defaultRosterConfig.sigsDir,
      org_info_path: org.defaultRosterConfig.orgInfoPath,
      strict_case_gitcode_id: org.defaultRosterConfig.strictCaseGitcodeId,
    },
    locked_floors: {
      floor_plugins: [...(org.lockedFloors?.floorPlugins ?? org.floorPlugins)],
      ...((org.lockedFloors?.floorSkillIds ?? org.floorSkills?.map(s => s.id))?.length
        ? { floor_skills: [...(org.lockedFloors?.floorSkillIds ?? org.floorSkills!.map(s => s.id))] }
        : {}),
      ...(org.lockedFloors?.maxEgressMode !== undefined ? { max_egress_mode: org.lockedFloors.maxEgressMode } : {}),
      ...(org.lockedFloors?.maxBurstLimitPer10m !== undefined ? { max_burst_limit_per_10m: org.lockedFloors.maxBurstLimitPer10m } : {}),
      ...(org.lockedFloors?.requireCiForMerge !== undefined ? { require_ci_for_merge: org.lockedFloors.requireCiForMerge } : {}),
      ...(org.lockedFloors?.enforceGuardEnabled !== undefined ? { enforce_guard_enabled: org.lockedFloors.enforceGuardEnabled } : {}),
      ...(org.lockedFloors?.lockedAdmins ? { locked_admins: [...org.lockedFloors.lockedAdmins] } : {}),
    },
    metadata: org.metadata,
    defaults: org.defaults,
  }
}

export function exportCommunityServicePolicyYaml(org: LOrgBaseline): string {
  const { allowed_roster_repos, default_roster, ...doc } = communityDocument(org)
  const service = doc.defaults?.service
  if (service?.rbac) {
    const { community_roster, ...rbac } = service.rbac
    doc.defaults = { service: { ...service, rbac } }
  } else doc.defaults = { service }
  delete doc.locked_floors?.floor_skills
  return stringifyYaml(CommunityServicePolicySchema.parse({ ...doc, kind: 'CommunityServicePolicy' }))
}

export function exportCommunityBusinessPolicyYaml(org: LOrgBaseline): string {
  const doc = communityDocument(org)
  doc.defaults = { business: doc.defaults?.business }
  delete doc.locked_floors?.locked_admins
  delete doc.locked_floors?.max_burst_limit_per_10m
  delete doc.locked_floors?.enforce_guard_enabled
  return stringifyYaml(CommunityBusinessPolicySchema.parse({ ...doc, kind: 'CommunityBusinessPolicy' }))
}

export function exportCommunityPolicyYaml(org: LOrgBaseline): string {
  const doc = communityDocument(org)
  return [
    '# ============================================================================',
    '# community-policy.yaml — Community-Level Policy Baseline (L-Org · v2)',
    '# Inheritance: L-Sys (Red-line) > L-Org (This file) > L-Repo',
    '# ============================================================================',
    stringifyYaml(doc, { lineWidth: 100 }).trimEnd(),
    '',
  ].join('\n')
}

/** Merge the selected SIGs independently of the community repository, branch and enable switch. */
export function resolveCommunityRoster(org: LOrgBaseline, repo?: NonNullable<NonNullable<CommunityPolicy['defaults']>['service']>['rbac']) {
  const inherited = org.defaults?.service?.rbac?.community_roster
  const local = repo?.community_roster
  const base = org.defaultRosterConfig
  if (!local && !inherited && base.enabled === undefined) return undefined
  return {
    enabled: base.enabled ?? true, repo: base.repo, branch: base.branch, sigs_dir: base.sigsDir,
    org_info_path: base.orgInfoPath, strict_case_gitcode_id: base.strictCaseGitcodeId,
    ...inherited, ...local,
  }
}
