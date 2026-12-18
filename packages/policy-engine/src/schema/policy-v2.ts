/**
 * L-Repo v2 Schema: Dual-track Service Rules (`service.*`) & Business Rules (`business.*`).
 * Supports parsing both `version: 2` (service + business) and legacy `version: 1` (admission + orchestration + verification + egress),
 * plus clean round-trip serialization via `exportPolicyYaml()`.
 */
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { z } from 'zod'
import {
  COMMUNITY_ROLES,
  EGRESS_MODES,
  POLICY_ACTIONS,
  ROSTER_PREFERENCES,
  SCENARIO_IDS,
  WORKFLOW_PLUGIN_SLOT_IDS,
  WORKFLOW_STAGES,
  type CommunityRole,
  type CompiledPolicy,
  type PolicyAction,
} from '../types/index.ts'
import { isSafeRepoRelativePath } from './l-sys.ts'
import {
  AttentionBlockSchema,
  CandidateCommitterEntrySchema,
  CommunityRosterRefSchema,
  PluginEntrySchema,
  RepoPolicyParseError,
  RepoPolicySchema,
  SkillOrSpecEntrySchema,
  SlotPluginOverrideSchema,
  VerificationBlockSchema,
  type RepoPolicy,
  type RepoPolicyInput,
} from './repo-policy.ts'

const SafeRelativePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine(isSafeRepoRelativePath, 'Must be a safe in-repository relative path (no leading "/", "..", or URL scheme)')

/**
 * Validates either an in-repo relative path (`MAINTAINERS`) OR a cross-repo ref (`owner/repo:path/to/MAINTAINERS[@ref]`).
 * Rejects URL schemes (`http://`, `https://`, `file://`), leading slashes, backslashes, or `..` traversal.
 */
export function isSafeRosterPathRef(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return false
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx === -1) {
    return isSafeRepoRelativePath(trimmed)
  }
  const repoPart = trimmed.slice(0, colonIdx).trim()
  const rest = trimmed.slice(colonIdx + 1).trim()
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoPart)) return false
  const atIdx = rest.lastIndexOf('@')
  const filePath = atIdx === -1 ? rest : rest.slice(0, atIdx)
  const ref = atIdx === -1 ? undefined : rest.slice(atIdx + 1)
  if (!isSafeRepoRelativePath(filePath)) return false
  if (ref !== undefined && !/^[A-Za-z0-9._/-]{1,120}$/.test(ref)) return false
  if (ref !== undefined && (ref.includes('..') || ref.startsWith('/'))) return false
  return true
}

const SafeRosterPathRefSchema = z
  .string()
  .trim()
  .min(1)
  .max(400)
  .refine(isSafeRosterPathRef, 'Must be a safe relative path or owner/repo:path[@ref] reference')

const LoginSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._\[\]-]{0,79}$/, 'Invalid account login format')

const IdentifierSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/, 'Invalid identifier format')

const NonEmptyGlobSchema = z.string().trim().min(1).max(300)
const AcceptModeSchema = z.enum(['off', 'observe', 'auto'])
const NonNoneRosterSchema = z.enum(['maintainers', 'owners', 'either'])
const RoleEnumSchema = z.preprocess(
  val => (val === 'developer' ? 'contributor' : val === 'collaborator' ? 'committer' : val),
  z.enum(COMMUNITY_ROLES),
)

const ALL_ROLES: readonly CommunityRole[] = Object.freeze(['contributor', 'committer', 'maintainer', 'admin'] as const)
const COMMITTER_AND_ABOVE: readonly CommunityRole[] = Object.freeze(['committer', 'maintainer', 'admin'] as const)
const MAINTAINER_AND_ADMIN: readonly CommunityRole[] = Object.freeze(['maintainer', 'admin'] as const)

/** Default 4-role RBAC permission matrix (`contributor` < `committer` < `maintainer` < `admin`). */
export const DEFAULT_RBAC_PERMISSIONS: Readonly<Record<PolicyAction, readonly CommunityRole[]>> = Object.freeze({
  'issue.explain': ALL_ROLES,
  'issue.design': ALL_ROLES,
  'issue.code': COMMITTER_AND_ABOVE,
  'issue.assign': COMMITTER_AND_ABOVE,
  'issue.close': COMMITTER_AND_ABOVE,
  'issue.stop': COMMITTER_AND_ABOVE,
  'pull.explain': ALL_ROLES,
  'pull.design': ALL_ROLES,
  'pull.code': COMMITTER_AND_ABOVE,
  'pull.assign': COMMITTER_AND_ABOVE,
  'pull.reject': COMMITTER_AND_ABOVE,
  'pull.close': COMMITTER_AND_ABOVE,
  'pull.merge': COMMITTER_AND_ABOVE,
  'pull.stop': COMMITTER_AND_ABOVE,
  'governance.guard_override': MAINTAINER_AND_ADMIN,
  'governance.dedup_override': COMMITTER_AND_ABOVE,
  'governance.pause': MAINTAINER_AND_ADMIN,
  'governance.revoke': MAINTAINER_AND_ADMIN,
  'governance.takeover': MAINTAINER_AND_ADMIN,
  'governance.resume': MAINTAINER_AND_ADMIN,
  'governance.circuit_reset': MAINTAINER_AND_ADMIN,
  'governance.draft_approve': COMMITTER_AND_ABOVE,
})

/** Actions that L-Sys forbids `contributor` role from holding even if repo YAML attempts to grant it. */
export const L_SYS_MAINTAINER_ONLY_ACTIONS: ReadonlySet<PolicyAction> = new Set<PolicyAction>([
  'pull.merge',
  'pull.close',
  'pull.code',
  'issue.code',
  'governance.pause',
  'governance.revoke',
  'governance.takeover',
  'governance.resume',
  'governance.circuit_reset',
  'governance.draft_approve',
  'governance.guard_override',
])

const RbacPermissionsOverrideSchema = z
  .object(
    Object.fromEntries(
      POLICY_ACTIONS.map(action => [action, z.array(RoleEnumSchema).min(1).max(4).optional()]),
    ) as Record<PolicyAction, z.ZodOptional<z.ZodArray<typeof RoleEnumSchema>>>,
  )
  .strict()
  .optional()

export const ServiceRbacBlockSchema = z
  .object({
    admins: z.array(LoginSchema).max(100).optional(),
    maintainers: z.array(LoginSchema).max(200).optional(),
    trusted_bots: z.array(LoginSchema).max(50).optional(),
    maintainers_file: SafeRosterPathRefSchema.optional(),
    owners_file: SafeRosterPathRefSchema.optional(),
    owners_files: z.array(SafeRelativePathSchema.refine(path => !/[:@]/.test(path), 'Expected a local roster path')).min(1).max(10).optional(),
    community_roster: CommunityRosterRefSchema.optional(),
    candidate_committers: z
      .array(CandidateCommitterEntrySchema)
      .max(100)
      .refine(
        items => new Set(items.map(i => i.gitcode_id)).size === items.length,
        'Duplicate gitcode_id in candidate_committers',
      )
      .optional(),
    strict_case_id: z.boolean().optional(),
    permissions: RbacPermissionsOverrideSchema,
  })
  .strict()

export const ServiceGuardBlockSchema = z
  .object({
    enabled: z.boolean().optional(),
    trust_roster: z.enum(ROSTER_PREFERENCES).optional(),
    burst_limit_per_10m: z.number().int().min(1).max(1000).optional(),
    duplicate_window_minutes: z.number().int().min(1).max(1440).optional(),
    quarantine_label: z.string().trim().min(1).max(80).optional(),
    max_pending_non_maintainer: z.number().int().min(1).max(200).optional(),
    block_empty_body: z.boolean().optional(),
    min_body_length: z.number().int().min(0).max(5000).optional(),
    trusted_authors: z.array(LoginSchema).max(200).optional(),
    blocked_authors: z.array(LoginSchema).max(500).optional(),
  })
  .strict()

export const ServiceSourceAdmissionBlockSchema = z
  .object({
    listed_unaddressed: AcceptModeSchema.optional(),
    unlisted_addressed: AcceptModeSchema.optional(),
    unlisted_unaddressed: AcceptModeSchema.optional(),
    fallback_reviewers: z.array(LoginSchema).max(50).optional(),
  })
  .strict()

export const ServiceIngressBlockSchema = z
  .object({
    eval_mode: AcceptModeSchema.optional(),
    eval_timeout_ms: z.number().int().min(5_000).max(600_000).optional(),
    paused: z.boolean().optional(),
    guard: ServiceGuardBlockSchema.optional(),
    source_admission: ServiceSourceAdmissionBlockSchema.optional(),
  })
  .strict()

const ScenariosRecordV2Schema = z
  .object({
    issue_missing_info: z.enum(EGRESS_MODES).optional(),
    issue_root_cause_dedup: z.enum(EGRESS_MODES).optional(),
    issue_auto_response: z.enum(EGRESS_MODES).optional(),
    pr_competing_selection: z.enum(EGRESS_MODES).optional(),
    pr_ci_diagnosis: z.enum(EGRESS_MODES).optional(),
    pr_incremental_review: z.enum(EGRESS_MODES).optional(),
    reviewer_recommendation: z.enum(EGRESS_MODES).optional(),
    intake_coarse_screening: z.enum(EGRESS_MODES).optional(),
    stale_lifecycle: z.enum(EGRESS_MODES).optional(),
  })
  .strict()

export const ServiceEgressBlockSchema = z
  .object({
    scenarios: ScenariosRecordV2Schema.optional(),
    attention: AttentionBlockSchema.optional(),
    require_human_approval_for_high_risk: z.boolean().optional(),
  })
  .strict()

export const ServiceRulesBlockSchema = z
  .object({
    rbac: ServiceRbacBlockSchema.optional(),
    ingress: ServiceIngressBlockSchema.optional(),
    egress: ServiceEgressBlockSchema.optional(),
  })
  .strict()

export const BusinessWorkflowBlockSchema = z
  .object({
    roster: NonNoneRosterSchema.optional(),
    pr_by_path: z.boolean().optional(),
    fallback_to_root: z.boolean().optional(),
    require_ci_for_merge: z.boolean().optional(),
    max_auto_reviewers: z.number().int().min(1).max(10).optional(),
    assessment_rules: z
      .object({
        enabled: z.boolean().optional(),
        min_description_length: z.number().int().min(0).max(5000).optional(),
        require_repro_steps: z.boolean().optional(),
        label_prefix: z.string().trim().min(1).max(40).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

export const BusinessReviewBlockSchema = z
  .object({
    enabled: z.boolean().optional(),
    roster: NonNoneRosterSchema.optional(),
    auto_review_on_open: z.boolean().optional(),
    incremental_review: z.boolean().optional(),
    strict_mode: z.boolean().optional(),
    max_files: z.number().int().min(1).max(500).optional(),
    ignore_globs: z.array(NonEmptyGlobSchema).max(50).optional(),
    checklist: z.array(z.string().trim().min(1).max(300)).max(50).optional(),
  })
  .strict()

export const BusinessDedupBlockSchema = z
  .object({
    enabled: z.boolean().optional(),
    similarity_threshold: z.number().min(0).max(1).optional(),
    lookback_days: z.number().int().min(1).max(3650).optional(),
    max_candidates: z.number().int().min(1).max(50).optional(),
    exclude_labels: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  })
  .strict()

export const BusinessIssueBlockSchema = z
  .object({
    check: z
      .object({
        enabled: z.boolean().optional(),
        required_sections: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
        missing_info_label: z.string().trim().min(1).max(80).optional(),
        auto_comment: z.boolean().optional(),
      })
      .strict()
      .optional(),
    auto_responder: z
      .object({
        enabled: z.boolean().optional(),
        verify_validity: z.boolean().optional(),
        source_attribution: z.boolean().optional(),
        max_references: z.number().int().min(1).max(20).optional(),
        confidence_threshold: z.number().min(0).max(1).optional(),
      })
      .strict()
      .optional(),
    triage_label: z
      .object({
        enabled: z.boolean().optional(),
        roster: NonNoneRosterSchema.optional(),
        auto_assign: z.boolean().optional(),
        label_rules: z.record(z.string().trim().min(1).max(80), z.array(z.string().trim().min(1).max(120)).max(50)).optional(),
        default_labels: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

export const BusinessPrCheckBlockSchema = z
  .object({
    enabled: z.boolean().optional(),
    conflict_warning: z.boolean().optional(),
    require_linked_issue: z.boolean().optional(),
    max_diff_lines: z.number().int().min(10).max(100_000).optional(),
    allowed_title_pattern: z.string().trim().min(1).max(200).refine(value => {
      try { new RegExp(value); return true } catch { return false }
    }, '标题正则表达式无效').optional(),
    roster: NonNoneRosterSchema.optional(),
  })
  .strict()

export const BusinessCiDoctorBlockSchema = z
  .object({
    enabled: z.boolean().optional(),
    auto_diagnose_failures: z.boolean().optional(),
    max_log_lines: z.number().int().min(20).max(10_000).optional(),
    ignore_jobs: z.array(z.string().trim().min(1).max(150)).max(50).optional(),
  })
  .strict()

export const BusinessStaleBlockSchema = z
  .object({
    enabled: z.boolean().optional(),
    days_before_stale: z.number().int().min(1).max(3650).optional(),
    days_before_close: z.number().int().min(1).max(365).optional(),
    stale_label: z.string().trim().min(1).max(80).optional(),
    exempt_labels: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
    exempt_milestones: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
    close_pr: z.boolean().optional(),
  })
  .strict()

export const BusinessRulesBlockSchema = z
  .object({
    workflow: BusinessWorkflowBlockSchema.optional(),
    review: BusinessReviewBlockSchema.optional(),
    dedup: BusinessDedupBlockSchema.optional(),
    issue: BusinessIssueBlockSchema.optional(),
    pr_check: BusinessPrCheckBlockSchema.optional(),
    verification: VerificationBlockSchema.optional(),
    ci_doctor: BusinessCiDoctorBlockSchema.optional(),
    stale: BusinessStaleBlockSchema.optional(),
    plugins: z.record(IdentifierSchema, PluginEntrySchema).optional(),
    slot_plugins: z.partialRecord(z.enum(WORKFLOW_PLUGIN_SLOT_IDS), SlotPluginOverrideSchema).optional(),
    skills_and_specs: z
      .array(SkillOrSpecEntrySchema)
      .max(100)
      .refine(items => new Set(items.map(i => i.id)).size === items.length, 'Duplicate skills_and_specs id')
      .optional(),
  })
  .strict()

export const PolicyMetadataSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().min(1).max(500).optional(),
    owner_sig: z.string().trim().min(1).max(120).optional(),
  })
  .strict()

export const PolicyV2Schema = z
  .object({
    version: z.literal(2),
    kind: z.literal('RepoPolicy').optional(),
    metadata: PolicyMetadataSchema.optional(),
    service: ServiceRulesBlockSchema.optional(),
    business: BusinessRulesBlockSchema.optional(),
  })
  .strict()

export type PolicyV2Input = z.input<typeof PolicyV2Schema>
export type PolicyV2 = z.output<typeof PolicyV2Schema>
export type AnyRepoPolicyInput = RepoPolicyInput | PolicyV2Input

/** Type guard distinguishing v2 policy objects from v1 `RepoPolicyInput`. */
export function isPolicyV2Input(input: unknown): input is PolicyV2Input {
  return typeof input === 'object' && input !== null && (input as { version?: unknown }).version === 2
}

export function canonicalPluginId(id: string): string {
  return id === 'issue-triage-label' ? 'triage-label' : id === 'stale-lifecycle' ? 'stale' : id
}

export function canonicalPlugins<T extends object>(entries: Readonly<Record<string, T>> = {}): Record<string, T> {
  const result: Record<string, T> = Object.create(null)
  for (const [name, entry] of Object.entries(entries)) {
    const id = canonicalPluginId(name)
    result[id] = { ...result[id], ...entry }
  }
  return result
}

/**
 * Normalizes either a legacy `version: 1` `RepoPolicy` or a `version: 2` `PolicyV2`
 * into a unified `{ v1: RepoPolicy; v2: PolicyV2 }` pair so both v1 and v2 consumers stay 100% consistent.
 */
export function normalizePolicyInput(input: AnyRepoPolicyInput | undefined): {
  readonly version: 1 | 2
  readonly v1: RepoPolicy
  readonly v2: PolicyV2
} {
  if (input === undefined) {
    return {
      version: 2,
      v1: RepoPolicySchema.parse({}),
      v2: { version: 2 },
    }
  }

  if (isPolicyV2Input(input)) {
    const v2 = PolicyV2Schema.parse(input)
    const plugins: Record<string, Record<string, unknown>> = {
      ...canonicalPlugins(v2.business?.plugins),
    }

    if (v2.service?.ingress?.guard) {
      const g = v2.service.ingress.guard
      plugins['intake-guard'] = {
        ...(plugins['intake-guard'] ?? {}),
        ...(g.enabled !== undefined ? { enabled: g.enabled } : {}),
        ...(g.burst_limit_per_10m !== undefined ? { burst_limit_per_10m: g.burst_limit_per_10m } : {}),
        ...(g.trust_roster !== undefined ? { trust_roster: g.trust_roster } : {}),
      }
    }
    if (v2.business?.dedup) {
      plugins['intake-dedup'] = {
        ...(plugins['intake-dedup'] ?? {}),
        ...(v2.business.dedup.enabled !== undefined ? { enabled: v2.business.dedup.enabled } : {}),
        ...(v2.business.dedup.similarity_threshold !== undefined ? { similarity_threshold: v2.business.dedup.similarity_threshold } : {}),
      }
    }
    if (v2.business?.issue?.auto_responder) {
      const ar = v2.business.issue.auto_responder
      plugins['auto-responder'] = {
        ...(plugins['auto-responder'] ?? {}),
        ...(ar.enabled !== undefined ? { enabled: ar.enabled } : {}),
        ...(ar.verify_validity !== undefined ? { verify_validity: ar.verify_validity } : {}),
        ...(ar.source_attribution !== undefined ? { source_attribution: ar.source_attribution } : {}),
      }
    }
    if (v2.business?.issue?.check) {
      plugins['issue-check'] = {
        ...(plugins['issue-check'] ?? {}),
        ...(v2.business.issue.check.enabled !== undefined ? { enabled: v2.business.issue.check.enabled } : {}),
      }
    }
    if (v2.business?.issue?.triage_label) {
      plugins['triage-label'] = {
        ...(plugins['triage-label'] ?? {}),
        ...(v2.business.issue.triage_label.enabled !== undefined ? { enabled: v2.business.issue.triage_label.enabled } : {}),
        ...(v2.business.issue.triage_label.roster !== undefined ? { roster: v2.business.issue.triage_label.roster } : {}),
      }
    }
    if (v2.business?.pr_check) {
      plugins['pr-check'] = {
        ...(plugins['pr-check'] ?? {}),
        ...(v2.business.pr_check.enabled !== undefined ? { enabled: v2.business.pr_check.enabled } : {}),
        ...(v2.business.pr_check.conflict_warning !== undefined ? { conflict_warning: v2.business.pr_check.conflict_warning } : {}),
      }
    }
    if (v2.business?.ci_doctor) {
      plugins['ci-doctor'] = {
        ...(plugins['ci-doctor'] ?? {}),
        ...(v2.business.ci_doctor.enabled !== undefined ? { enabled: v2.business.ci_doctor.enabled } : {}),
      }
    }
    if (v2.business?.stale) {
      plugins['stale'] = {
        ...(plugins['stale'] ?? {}),
        ...(v2.business.stale.enabled !== undefined ? { enabled: v2.business.stale.enabled } : {}),
        ...(v2.business.stale.days_before_stale !== undefined ? { days_before_stale: v2.business.stale.days_before_stale } : {}),
        ...(v2.business.stale.days_before_close !== undefined ? { days_before_close: v2.business.stale.days_before_close } : {}),
      }
    }
    if (v2.business?.review) {
      plugins['review'] = {
        ...(plugins['review'] ?? {}),
        ...(v2.business.review.enabled !== undefined ? { enabled: v2.business.review.enabled } : {}),
        ...(v2.business.review.roster !== undefined ? { roster: v2.business.review.roster } : {}),
      }
    }

    // Extract safe local relative owners files for v1 admission compatibility
    const localOwnersFiles: string[] = []
    if (v2.service?.rbac?.owners_files) {
      localOwnersFiles.push(...v2.service.rbac.owners_files)
    } else {
      if (v2.service?.rbac?.owners_file && !v2.service.rbac.owners_file.includes(':') && isSafeRepoRelativePath(v2.service.rbac.owners_file)) {
        localOwnersFiles.push(v2.service.rbac.owners_file)
      }
      if (v2.service?.rbac?.maintainers_file && !v2.service.rbac.maintainers_file.includes(':') && isSafeRepoRelativePath(v2.service.rbac.maintainers_file)) {
        localOwnersFiles.push(v2.service.rbac.maintainers_file)
      }
    }
    const dedupOwnersFiles = [...new Set(localOwnersFiles)]

    const v1Candidate: RepoPolicyInput = {
      version: 1,
      admission: {
        ...(dedupOwnersFiles.length > 0 ? { owners_files: dedupOwnersFiles } : {}),
        ...(v2.service?.rbac?.trusted_bots ? { trusted_bots: v2.service.rbac.trusted_bots } : {}),
        ...(v2.service?.rbac?.community_roster ? { community_roster: v2.service.rbac.community_roster } : {}),
        ...(v2.service?.rbac?.candidate_committers ? { candidate_committers: v2.service.rbac.candidate_committers } : {}),
      },
      orchestration: {
        ...(Object.keys(plugins).length > 0 ? { plugins: plugins as RepoPolicyInput['orchestration'] extends { plugins?: infer P } ? P : never } : {}),
        ...(v2.business?.slot_plugins ? { slot_plugins: v2.business.slot_plugins } : {}),
        ...(v2.business?.skills_and_specs ? { skills_and_specs: v2.business.skills_and_specs } : {}),
      },
      ...(v2.business?.verification ? { verification: v2.business.verification } : {}),
      ...(v2.service?.egress ? {
        egress: {
          ...(v2.service.egress.scenarios ? { scenarios: v2.service.egress.scenarios } : {}),
          ...(v2.service.egress.attention ? { attention: v2.service.egress.attention } : {}),
        },
      } : {}),
    }

    return {
      version: 2,
      v1: RepoPolicySchema.parse(v1Candidate),
      v2,
    }
  }

  // Legacy version: 1 -> project cleanly into v2 view
  const v1 = RepoPolicySchema.parse(input)
  const plugins = canonicalPlugins(v1.orchestration?.plugins)
  const guardCfg = plugins['intake-guard']
  const dedupCfg = plugins['intake-dedup']
  const arCfg = plugins['auto-responder']
  const issueCheckCfg = plugins['issue-check']
  const triageCfg = plugins['triage-label']
  const prCheckCfg = plugins['pr-check']
  const ciDoctorCfg = plugins['ci-doctor']
  const staleCfg = plugins['stale']
  const reviewCfg = plugins['review']

  const v2: PolicyV2 = PolicyV2Schema.parse({
    version: 2,
    service: {
      rbac: {
        ...(v1.admission?.owners_files ? { owners_files: v1.admission.owners_files } : {}),
        ...(v1.admission?.trusted_bots ? { trusted_bots: v1.admission.trusted_bots } : {}),
        ...(v1.admission?.community_roster ? { community_roster: v1.admission.community_roster } : {}),
        ...(v1.admission?.candidate_committers ? { candidate_committers: v1.admission.candidate_committers } : {}),
      },
      ingress: guardCfg ? {
        guard: {
          ...(typeof guardCfg.enabled === 'boolean' ? { enabled: guardCfg.enabled } : {}),
          ...(typeof guardCfg.burst_limit_per_10m === 'number' ? { burst_limit_per_10m: guardCfg.burst_limit_per_10m } : {}),
          ...(typeof guardCfg.trust_roster === 'string' && (ROSTER_PREFERENCES as readonly string[]).includes(guardCfg.trust_roster)
            ? { trust_roster: guardCfg.trust_roster as (typeof ROSTER_PREFERENCES)[number] }
            : {}),
        },
      } : undefined,
      egress: v1.egress ? {
        ...(v1.egress.scenarios ? { scenarios: v1.egress.scenarios } : {}),
        ...(v1.egress.attention ? { attention: v1.egress.attention } : {}),
      } : undefined,
    },
    business: {
      ...(dedupCfg ? {
        dedup: {
          ...(typeof dedupCfg.enabled === 'boolean' ? { enabled: dedupCfg.enabled } : {}),
        },
      } : {}),
      ...(issueCheckCfg || arCfg || triageCfg ? {
        issue: {
          ...(issueCheckCfg ? {
            check: {
              ...(typeof issueCheckCfg.enabled === 'boolean' ? { enabled: issueCheckCfg.enabled } : {}),
            },
          } : {}),
          ...(arCfg ? {
            auto_responder: {
              ...(typeof arCfg.enabled === 'boolean' ? { enabled: arCfg.enabled } : {}),
              ...(typeof arCfg.verify_validity === 'boolean' ? { verify_validity: arCfg.verify_validity } : {}),
              ...(typeof arCfg.source_attribution === 'boolean' ? { source_attribution: arCfg.source_attribution } : {}),
            },
          } : {}),
          ...(triageCfg ? {
            triage_label: {
              ...(typeof triageCfg.enabled === 'boolean' ? { enabled: triageCfg.enabled } : {}),
            },
          } : {}),
        },
      } : {}),
      ...(prCheckCfg ? {
        pr_check: {
          ...(typeof prCheckCfg.enabled === 'boolean' ? { enabled: prCheckCfg.enabled } : {}),
          ...(typeof prCheckCfg.conflict_warning === 'boolean' ? { conflict_warning: prCheckCfg.conflict_warning } : {}),
        },
      } : {}),
      ...(ciDoctorCfg ? {
        ci_doctor: {
          ...(typeof ciDoctorCfg.enabled === 'boolean' ? { enabled: ciDoctorCfg.enabled } : {}),
        },
      } : {}),
      ...(staleCfg ? {
        stale: {
          ...(typeof staleCfg.enabled === 'boolean' ? { enabled: staleCfg.enabled } : {}),
          ...(typeof staleCfg.days_before_stale === 'number' ? { days_before_stale: staleCfg.days_before_stale } : {}),
          ...(typeof staleCfg.days_before_close === 'number' ? { days_before_close: staleCfg.days_before_close } : {}),
        },
      } : {}),
      ...(reviewCfg ? {
        review: {
          ...(typeof reviewCfg.enabled === 'boolean' ? { enabled: reviewCfg.enabled } : {}),
        },
      } : {}),
      ...(v1.verification ? { verification: v1.verification } : {}),
      ...(v1.orchestration?.slot_plugins ? { slot_plugins: v1.orchestration.slot_plugins } : {}),
      ...(v1.orchestration?.skills_and_specs ? { skills_and_specs: v1.orchestration.skills_and_specs } : {}),
      ...(Object.keys(plugins).length > 0 ? { plugins } : {}),
    },
  })

  return { version: 1, v1, v2 }
}

/**
 * Parses either `version: 2` (`service` + `business`) OR legacy `version: 1` `.community-workflow/policy.yaml`.
 */
export function parsePolicyYaml(yamlContent: string): RepoPolicy | PolicyV2 {
  let raw: unknown
  try {
    raw = parseYaml(yamlContent)
  } catch (err) {
    throw new RepoPolicyParseError(`Invalid YAML syntax in policy.yaml: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (raw === null || raw === undefined) {
    if (yamlContent.trim()) throw new RepoPolicyParseError('仓库策略必须包含 YAML 映射')
    return PolicyV2Schema.parse({ version: 2 })
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RepoPolicyParseError('policy.yaml root must be a YAML mapping object')
  }

  const rec = raw as Record<string, unknown>
  const isV2 = rec.version === 2 || (rec.version === undefined && ('service' in rec || 'business' in rec))

  if (isV2) {
    const candidate = rec.version === undefined ? { version: 2, ...rec } : rec
    const result = PolicyV2Schema.safeParse(candidate)
    if (!result.success) {
      const issues = result.error.issues.map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      throw new RepoPolicyParseError(`Invalid v2 policy.yaml schema: ${issues.join('; ')}`, issues)
    }
    return result.data
  }

  const result = RepoPolicySchema.safeParse(rec)
  if (!result.success) {
    const issues = result.error.issues.map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
    throw new RepoPolicyParseError(`Invalid policy.yaml schema: ${issues.join('; ')}`, issues)
  }
  return result.data
}

/**
 * Serializes a compiled policy back into clean, deterministic `version: 2` YAML
 * suitable for Web UI export, PR generation, or `policy.yaml` round-tripping.
 */
export function effectivePolicyDocument(compiled: CompiledPolicy) {
  const scenarios: Record<string, string> = {}
  for (const id of SCENARIO_IDS) {
    scenarios[id] = compiled.service.egress.scenarios[id]
  }

  const moduleFallbacks: Record<string, string[]> = {}
  for (const [k, v] of Object.entries(compiled.service.egress.attention.moduleFallbacks)) {
    moduleFallbacks[k] = [...v]
  }

  const permissions: Record<string, CommunityRole[]> = {}
  for (const action of POLICY_ACTIONS) {
    permissions[action] = [...compiled.service.rbac.permissions[action]]
  }

  const labelRules: Record<string, string[]> = {}
  for (const [k, v] of Object.entries(compiled.business.issue.triageLabel.labelRules)) {
    labelRules[k] = [...v]
  }

  return {
    version: 2,
    service: {
      rbac: {
        admins: [...compiled.service.rbac.admins],
        maintainers: [...compiled.service.rbac.maintainers],
        trusted_bots: [...compiled.service.rbac.trustedBots].sort(),
        ...(compiled.service.rbac.maintainersFile ? { maintainers_file: compiled.service.rbac.maintainersFile } : {}),
        ...(compiled.service.rbac.ownersFile ? { owners_file: compiled.service.rbac.ownersFile } : {}),
        ...(compiled.admission.communityRoster ? { community_roster: compiled.admission.communityRoster } : {}),
        owners_files: [...compiled.service.rbac.ownersFiles],
        strict_case_id: compiled.service.rbac.strictCaseId,
        candidate_committers: compiled.admission.candidateCommitters.map(c => ({
          gitcode_id: c.gitcodeId,
          mentor: c.mentor,
          paths: [...c.paths],
          ...(c.startedAt ? { started_at: c.startedAt } : {}),
          expires_at: c.expiresAt,
        })),
        permissions,
      },
      ingress: {
        eval_mode: compiled.service.ingress.evalMode,
        eval_timeout_ms: compiled.service.ingress.evalTimeoutMs,
        paused: compiled.service.ingress.paused,
        guard: {
          enabled: compiled.service.ingress.guard.enabled,
          trust_roster: compiled.service.ingress.guard.trustRoster,
          burst_limit_per_10m: compiled.service.ingress.guard.burstLimitPer10m,
          duplicate_window_minutes: compiled.service.ingress.guard.duplicateWindowMinutes,
          quarantine_label: compiled.service.ingress.guard.quarantineLabel,
          max_pending_non_maintainer: compiled.service.ingress.guard.maxPendingNonMaintainer,
          block_empty_body: compiled.service.ingress.guard.blockEmptyBody,
          min_body_length: compiled.service.ingress.guard.minBodyLength,
          trusted_authors: [...compiled.service.ingress.guard.trustedAuthors],
          blocked_authors: [...compiled.service.ingress.guard.blockedAuthors],
        },
        source_admission: {
          listed_unaddressed: compiled.service.ingress.sourceAdmission.listedUnaddressed,
          unlisted_addressed: compiled.service.ingress.sourceAdmission.unlistedAddressed,
          ...(compiled.service.ingress.sourceAdmission.unlistedUnaddressed !== 'off'
            || compiled.service.ingress.sourceAdmission.offCells?.includes('unlistedUnaddressed')
            ? { unlisted_unaddressed: compiled.service.ingress.sourceAdmission.unlistedUnaddressed } : {}),
          fallback_reviewers: [...compiled.service.ingress.sourceAdmission.fallbackReviewers],
        },
      },
      egress: {
        scenarios,
        attention: {
          max_pending_per_maintainer: compiled.service.egress.attention.maxPendingPerMaintainer,
          batch_digest_minutes: compiled.service.egress.attention.batchDigestMinutes,
          module_fallbacks: moduleFallbacks,
        },
        require_human_approval_for_high_risk: compiled.service.egress.requireHumanApprovalForHighRisk,
      },
    },
    business: {
      workflow: {
        roster: compiled.business.workflow.roster,
        pr_by_path: compiled.business.workflow.prByPath,
        fallback_to_root: compiled.business.workflow.fallbackToRoot,
        require_ci_for_merge: compiled.business.workflow.requireCiForMerge,
        max_auto_reviewers: compiled.business.workflow.maxAutoReviewers,
        assessment_rules: {
          enabled: compiled.business.workflow.assessmentRules.enabled,
          min_description_length: compiled.business.workflow.assessmentRules.minDescriptionLength,
          require_repro_steps: compiled.business.workflow.assessmentRules.requireReproSteps,
          label_prefix: compiled.business.workflow.assessmentRules.labelPrefix,
        },
      },
      review: {
        enabled: compiled.business.review.enabled,
        roster: compiled.business.review.roster,
        auto_review_on_open: compiled.business.review.autoReviewOnOpen,
        incremental_review: compiled.business.review.incrementalReview,
        strict_mode: compiled.business.review.strictMode,
        max_files: compiled.business.review.maxFiles,
        ignore_globs: [...compiled.business.review.ignoreGlobs],
        checklist: [...compiled.business.review.checklist],
      },
      dedup: {
        enabled: compiled.business.dedup.enabled,
        similarity_threshold: compiled.business.dedup.similarityThreshold,
        lookback_days: compiled.business.dedup.lookbackDays,
        max_candidates: compiled.business.dedup.maxCandidates,
        exclude_labels: [...compiled.business.dedup.excludeLabels],
      },
      issue: {
        check: {
          enabled: compiled.business.issue.check.enabled,
          required_sections: [...compiled.business.issue.check.requiredSections],
          missing_info_label: compiled.business.issue.check.missingInfoLabel,
          auto_comment: compiled.business.issue.check.autoComment,
        },
        auto_responder: {
          enabled: compiled.business.issue.autoResponder.enabled,
          verify_validity: compiled.business.issue.autoResponder.verifyValidity,
          source_attribution: compiled.business.issue.autoResponder.sourceAttribution,
          max_references: compiled.business.issue.autoResponder.maxReferences,
          confidence_threshold: compiled.business.issue.autoResponder.confidenceThreshold,
        },
        triage_label: {
          enabled: compiled.business.issue.triageLabel.enabled,
          roster: compiled.business.issue.triageLabel.roster,
          auto_assign: compiled.business.issue.triageLabel.autoAssign,
          label_rules: labelRules,
          default_labels: [...compiled.business.issue.triageLabel.defaultLabels],
        },
      },
      pr_check: {
        enabled: compiled.business.prCheck.enabled,
        conflict_warning: compiled.business.prCheck.conflictWarning,
        require_linked_issue: compiled.business.prCheck.requireLinkedIssue,
        max_diff_lines: compiled.business.prCheck.maxDiffLines,
        ...(compiled.business.prCheck.allowedTitlePattern ? { allowed_title_pattern: compiled.business.prCheck.allowedTitlePattern } : {}),
        roster: compiled.business.prCheck.roster,
      },
      verification: {
        doc_only_exempt_globs: [...compiled.business.verification.docOnlyExemptGlobs],
        rules: compiled.business.verification.rules.map(r => ({
            id: r.id,
            target_branches: [...r.targetBranches],
            paths: [...r.paths],
            required_ci_jobs: [...r.requiredCiJobs],
            required_hardware_labels: [...r.requiredHardwareLabels],
            optional_ci_jobs: [...r.optionalCiJobs],
            retroactive: r.retroactive,
          })),
      },
      ci_doctor: {
        enabled: compiled.business.ciDoctor.enabled,
        auto_diagnose_failures: compiled.business.ciDoctor.autoDiagnoseFailures,
        max_log_lines: compiled.business.ciDoctor.maxLogLines,
        ignore_jobs: [...compiled.business.ciDoctor.ignoreJobs],
      },
      stale: {
        enabled: compiled.business.stale.enabled,
        days_before_stale: compiled.business.stale.daysBeforeStale,
        days_before_close: compiled.business.stale.daysBeforeClose,
        stale_label: compiled.business.stale.staleLabel,
        exempt_labels: [...compiled.business.stale.exemptLabels],
        exempt_milestones: [...compiled.business.stale.exemptMilestones],
        close_pr: compiled.business.stale.closePr,
      },
      plugins: Object.fromEntries(Object.entries(compiled.orchestration.plugins).map(([id, p]) =>
        [id, { ...p.config, enabled: p.enabled }])),
      ...(compiled.orchestration.slotPlugins ? {
        slot_plugins: Object.fromEntries(Object.entries(compiled.orchestration.slotPlugins).map(([id, p]) =>
          [id, {
            plugin_id: p.pluginId, version: p.version, requires_write_token: false,
            reads_from: p.readsFrom,
            writes_to: p.writesTo?.map(w => ({ sub_store_id: w.subStoreId, write_mode: w.writeMode })),
          }])),
      } : {}),
      ...(compiled.business.assets.length > 0 ? {
        // Project prechecks are injected by the compiler and do not consume repository entries.
        skills_and_specs: compiled.business.assets.filter(a => !a.lockedByProjectFloor ||
          (a.id !== 'issue-precheck-skill' && a.id !== 'pr-precheck-skill')).map(a => ({
          id: a.id,
          kind: a.kind,
          path: a.repoRelativePath,
          applies_to_paths: [...a.appliesToPaths],
          stages: [...a.stages],
          enforcement: a.enforcement,
        })),
      } : {}),
    },
  }

}

export function exportPolicyYaml(compiled: CompiledPolicy): string {
  const doc = effectivePolicyDocument(compiled)
  const headerDoc: Record<string, unknown> = {
    version: 2,
    kind: 'RepoPolicy',
    metadata: {
      name: compiled.snapshot.repoKey,
    },
  }

  const serviceYaml = stringifyYaml({ service: doc.service }, { lineWidth: 100 })
  const businessYaml = stringifyYaml({ business: doc.business }, { lineWidth: 100 })
  const headerYaml = stringifyYaml(headerDoc, { lineWidth: 100 })

  return [
    '# ============================================================================',
    `# .community-workflow/policy.yaml — Repository Policy (L-Repo · v2)`,
    `# Repo: ${compiled.snapshot.repoKey} (${compiled.snapshot.targetBranch}) · Snapshot: ${compiled.snapshot.snapshotId}`,
    '# Inheritance: L-Sys (Red-line) > L-Org (Community) > L-Repo (This file)',
    '# ============================================================================',
    headerYaml.trimEnd(),
    '',
    '# ----------------------------------------------------------------------------',
    '# 1. Service Rules (Control Plane: RBAC, Ingress Guard, 4-State Egress)',
    '# ----------------------------------------------------------------------------',
    serviceYaml.trimEnd(),
    '',
    '# ----------------------------------------------------------------------------',
    '# 2. Business Rules (Domain Plane: Workflow, Review, Dedup, Checks, CI, Stale)',
    '# ----------------------------------------------------------------------------',
    businessYaml.trimEnd(),
    '',
  ].join('\n')
}

export { WORKFLOW_STAGES }
