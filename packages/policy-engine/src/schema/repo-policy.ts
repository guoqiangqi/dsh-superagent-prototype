/**
 * L-Repo: Declarative Schema for `.community-workflow/policy.yaml`.
 * Top-level blocks (`admission`, `orchestration`, `verification`, `egress`) map 1:1 to PolicySnapshot domains.
 */
import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import {
  EGRESS_MODES,
  SCENARIO_IDS,
  SHARED_ASSET_SUB_STORES,
  WORKFLOW_PLUGIN_SLOT_IDS,
  WORKFLOW_STAGES,
} from '../types/index.ts'
import { isSafeRepoRelativePath } from './l-sys.ts'

export class RepoPolicyParseError extends Error {
  readonly issues?: readonly string[]

  constructor(
    message: string,
    issues?: readonly string[],
  ) {
    super(message)
    this.name = 'RepoPolicyParseError'
    this.issues = issues
  }
}

const SafeRelativePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine(isSafeRepoRelativePath, 'Must be a safe in-repository relative path (no leading "/", "..", or URL scheme)')

const IdentifierSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/, 'Invalid identifier format')

const LoginSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._\[\]-]{0,79}$/, 'Invalid account login format')

const NonEmptyGlobSchema = z.string().trim().min(1).max(300)

const RepoSlugSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Must be an org/repo slug (no external URL scheme)')

export const CommunityRosterRefSchema = z
  .object({
    enabled: z.boolean().optional(),
    repo: RepoSlugSchema.optional(),
    branch: z.string().trim().min(1).max(120).optional(),
    sigs_dir: SafeRelativePathSchema.optional(),
    org_info_path: SafeRelativePathSchema.optional(),
    sig_names: z.array(IdentifierSchema).max(50).optional(),
    strict_case_gitcode_id: z.boolean().optional(),
  })
  .strict()

const IsoDateOrDateTimeSchema = z
  .string()
  .trim()
  .refine(val => /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(val) && Number.isFinite(Date.parse(val)), 'Must be a valid ISO date (YYYY-MM-DD) or ISO-8601 timestamp')

export const CandidateCommitterEntrySchema = z
  .object({
    gitcode_id: LoginSchema,
    mentor: LoginSchema,
    paths: z.array(NonEmptyGlobSchema).min(1).max(50),
    started_at: IsoDateOrDateTimeSchema.optional(),
    expires_at: IsoDateOrDateTimeSchema,
  })
  .strict()

export const AdmissionBlockSchema = z
  .object({
    owners_files: z.array(SafeRelativePathSchema.refine(path => !/[:@]/.test(path), 'Expected a local roster path')).min(1).max(10).optional(),
    trusted_bots: z.array(LoginSchema).max(50).optional(),
    community_roster: CommunityRosterRefSchema.optional(),
    candidate_committers: z
      .array(CandidateCommitterEntrySchema)
      .max(100)
      .refine(
        items => new Set(items.map(i => i.gitcode_id)).size === items.length,
        'Duplicate gitcode_id in candidate_committers',
      )
      .optional(),
  })
  .strict()

export const PluginEntrySchema = z
  .object({
    enabled: z.boolean().optional(),
  })
  .catchall(z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))

export const SkillOrSpecEntrySchema = z
  .object({
    id: IdentifierSchema,
    kind: z.enum(['spec', 'skill']),
    path: SafeRelativePathSchema,
    applies_to_paths: z.array(NonEmptyGlobSchema).min(1).max(50),
    stages: z.array(z.enum(WORKFLOW_STAGES)).min(1),
    enforcement: z.enum(['advisory', 'enforced']),
  })
  .strict()

export const SlotPluginOverrideSchema = z
  .object({
    plugin_id: IdentifierSchema,
    version: z.string().trim().min(1).max(64),
    requires_write_token: z.literal(false),
    reads_from: z.array(z.enum(SHARED_ASSET_SUB_STORES)).max(20).optional(),
    writes_to: z
      .array(
        z
          .object({
            sub_store_id: z.enum(SHARED_ASSET_SUB_STORES),
            write_mode: z.enum([
              'auto_append_fact',
              'propose_candidate_criterion',
              'commit_confirmed_criterion',
              'record_profile_feedback',
            ]),
          })
          .strict(),
      )
      .max(20)
      .optional(),
  })
  .strict()

export const OrchestrationBlockSchema = z
  .object({
    plugins: z.record(IdentifierSchema, PluginEntrySchema).optional(),
    slot_plugins: z.partialRecord(z.enum(WORKFLOW_PLUGIN_SLOT_IDS), SlotPluginOverrideSchema).optional(),
    skills_and_specs: z
      .array(SkillOrSpecEntrySchema)
      .max(100)
      .refine(items => new Set(items.map(i => i.id)).size === items.length, 'Duplicate skills_and_specs id')
      .optional(),
  })
  .strict()

export const VerificationRuleSchema = z
  .object({
    id: IdentifierSchema,
    target_branches: z.array(NonEmptyGlobSchema).min(1).max(30),
    paths: z.array(NonEmptyGlobSchema).min(1).max(100),
    required_ci_jobs: z.array(z.string().trim().min(1).max(150)).max(100).default([]),
    required_hardware_labels: z.array(z.string().trim().min(1).max(100)).max(30).default([]),
    optional_ci_jobs: z.array(z.string().trim().min(1).max(150)).max(100).default([]),
    retroactive: z.boolean().optional(),
  })
  .strict()

export const VerificationBlockSchema = z
  .object({
    doc_only_exempt_globs: z.array(NonEmptyGlobSchema).max(50).optional(),
    rules: z
      .array(VerificationRuleSchema)
      .max(100)
      .refine(rules => new Set(rules.map(r => r.id)).size === rules.length, 'Duplicate verification rule id')
      .optional(),
  })
  .strict()

const ScenariosRecordSchema = z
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

export const AttentionBlockSchema = z
  .object({
    max_pending_per_maintainer: z.number().int().min(1).max(100).optional(),
    batch_digest_minutes: z.number().int().min(0).max(1440).optional(),
    module_fallbacks: z.record(NonEmptyGlobSchema, z.array(LoginSchema).min(1).max(20)).optional(),
  })
  .strict()

export const EgressBlockSchema = z
  .object({
    scenarios: ScenariosRecordSchema.optional(),
    attention: AttentionBlockSchema.optional(),
  })
  .strict()

export const RepoPolicySchema = z
  .object({
    version: z.literal(1).default(1),
    admission: AdmissionBlockSchema.optional(),
    orchestration: OrchestrationBlockSchema.optional(),
    verification: VerificationBlockSchema.optional(),
    egress: EgressBlockSchema.optional(),
  })
  .strict()

export type RepoPolicyInput = z.input<typeof RepoPolicySchema>
export type RepoPolicy = z.output<typeof RepoPolicySchema>

export { SCENARIO_IDS }

/** Parses and strictly validates `.community-workflow/policy.yaml` content. */
export function parseRepoPolicyYaml(yamlContent: string): RepoPolicy {
  let raw: unknown
  try {
    raw = parseYaml(yamlContent)
  } catch (err) {
    throw new RepoPolicyParseError(`Invalid YAML syntax in policy.yaml: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (raw === null || raw === undefined) {
    return RepoPolicySchema.parse({})
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RepoPolicyParseError('policy.yaml root must be a YAML mapping object')
  }
  const result = RepoPolicySchema.safeParse(raw)
  if (!result.success) {
    const issues = result.error.issues.map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
    throw new RepoPolicyParseError(`Invalid policy.yaml schema: ${issues.join('; ')}`, issues)
  }
  return result.data
}
