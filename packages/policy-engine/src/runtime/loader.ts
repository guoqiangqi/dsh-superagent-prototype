/**
 * 3-Mode Policy Source Loader (`sa-panel` | `hybrid` | `repo-strict`).
 * Supports seamless transition from DSH-SA panel settings prototyping to strict protected-branch loading,
 * mapping all 9 governance plugins, source-level roster paths (including external `owner/repo:path@ref`), and RBAC roles.
 */
import { compilePolicy, SafePolicyCompiler } from '../compiler/merge.ts'
import type { SigRosterBundle } from '../compiler/sig-roster.ts'
import { isSafeRepoPolicyPath, isSafeRepoRelativePath, PolicyInvariantError } from '../schema/l-sys.ts'
import { isSafeRosterPathRef, type PolicyV2Input } from '../schema/policy-v2.ts'
import type { RepoPolicyInput } from '../schema/repo-policy.ts'
import type { CompiledPolicy, EgressMode, PolicySourceMode, RosterPreference } from '../types/index.ts'

/** Minimal structural subset of DSH-SA `Settings` for zero-coupling compatibility mapping. */
export interface LegacySaSettingsLike {
  readonly sources?: Readonly<Record<string, {
    readonly config?: Readonly<Record<string, unknown>>
  }>>
  readonly eval?: { readonly mode?: 'off' | 'observe' | 'auto'; readonly timeoutMs?: number }
  readonly policy?: {
    readonly paused?: boolean
    readonly sources?: Readonly<Record<string, {
      readonly bots?: readonly { readonly id: string }[]
      readonly fallback?: readonly { readonly id: string }[]
      readonly admins?: readonly { readonly id: string }[]
      readonly maintainers?: readonly { readonly id: string }[]
      readonly admission?: {
        readonly listedUnaddressed?: 'off' | 'observe' | 'auto'
        readonly unlistedAddressed?: 'off' | 'observe' | 'auto'
        readonly unlistedUnaddressed?: 'off' | 'observe' | 'auto'
      }
    }>>
    readonly workflow?: {
      readonly roster?: 'maintainers' | 'owners' | 'either'
      readonly maintainersFile?: string
      readonly prByPath?: boolean
      readonly fallbackToRoot?: boolean
      readonly requireCiForMerge?: boolean
      readonly maxAutoReviewers?: number
    }
  }
  readonly guard?: {
    readonly enabled?: boolean
    readonly trustRoster?: RosterPreference
    readonly burstLimitPerTenMin?: number
    readonly duplicateWindowMinutes?: number
    readonly quarantineLabel?: string
    readonly maxPendingNonMaintainer?: number
    readonly blockEmptyBody?: boolean
    readonly minBodyLength?: number
    readonly trustedAuthors?: readonly string[]
    readonly blockedAuthors?: readonly string[]
  }
  readonly dedup?: {
    readonly enabled?: boolean
    readonly similarityThreshold?: number
    readonly lookbackDays?: number
    readonly maxCandidates?: number
    readonly excludeLabels?: readonly string[]
  }
  readonly autoResponder?: {
    readonly enabled?: boolean
    readonly verifyValidity?: boolean
    readonly sourceAttribution?: boolean
    readonly maxReferences?: number
    readonly confidenceThreshold?: number
  }
  readonly issueCheck?: {
    readonly enabled?: boolean
    readonly requiredSections?: readonly string[]
    readonly missingInfoLabel?: string
    readonly autoComment?: boolean
  }
  readonly triageLabel?: {
    readonly enabled?: boolean
    readonly roster?: 'maintainers' | 'owners' | 'either'
    readonly autoAssign?: boolean
    readonly labelRules?: Readonly<Record<string, readonly string[]>>
    readonly defaultLabels?: readonly string[]
  }
  readonly prCheck?: {
    readonly enabled?: boolean
    readonly conflictWarning?: boolean
    readonly requireLinkedIssue?: boolean
    readonly maxDiffLines?: number
    readonly allowedTitlePattern?: string
    readonly roster?: 'maintainers' | 'owners' | 'either'
  }
  readonly ciDoctor?: {
    readonly enabled?: boolean
    readonly autoDiagnoseFailures?: boolean
    readonly maxLogLines?: number
    readonly ignoreJobs?: readonly string[]
  }
  readonly stale?: {
    readonly enabled?: boolean
    readonly daysBeforeStale?: number
    readonly daysBeforeClose?: number
    readonly staleLabel?: string
    readonly exemptLabels?: readonly string[]
    readonly exemptMilestones?: readonly string[]
    readonly closePr?: boolean
  }
  readonly review?: {
    readonly enabled?: boolean
    readonly roster?: 'maintainers' | 'owners' | 'either'
    readonly autoReviewOnOpen?: boolean
    readonly incrementalReview?: boolean
    readonly strictMode?: boolean
    readonly maxFiles?: number
    readonly ignoreGlobs?: readonly string[]
    readonly checklist?: readonly string[]
  }
}

function isLocalRosterPath(path: string): boolean {
  return !/[:@]/.test(path) && isSafeRepoRelativePath(path)
}

/**
 * Deterministically maps DSH-SA panel `Settings` into a v2 `PolicyV2Input` structure
 * covering all 9 governance plugins, Service RBAC, Guard, and external roster references.
 */
export function fromSaSettingsV2(settings: LegacySaSettingsLike): PolicyV2Input {
  const saMode = settings.eval?.mode ?? 'observe'
  const mappedMode: EgressMode = saMode === 'off' ? 'off' : saMode === 'auto' ? 'auto' : 'shadow'

  const bots = new Set<string>()
  const fallbacks = new Set<string>()
  const admins = new Set<string>()
  const maintainers = new Set<string>()
  let admissionMatrix: {
    listed_unaddressed?: 'off' | 'observe' | 'auto'
    unlisted_addressed?: 'off' | 'observe' | 'auto'
    unlisted_unaddressed?: 'off' | 'observe' | 'auto'
  } | undefined

  for (const src of Object.values(settings.policy?.sources ?? {})) {
    for (const bot of src.bots ?? []) {
      if (bot.id.trim()) bots.add(bot.id.trim())
    }
    for (const fb of src.fallback ?? []) {
      if (fb.id.trim()) fallbacks.add(fb.id.trim())
    }
    for (const a of src.admins ?? []) {
      if (a.id.trim()) admins.add(a.id.trim())
    }
    for (const m of src.maintainers ?? []) {
      if (m.id.trim()) maintainers.add(m.id.trim())
    }
    if (src.admission && !admissionMatrix) {
      admissionMatrix = {
        ...(src.admission.listedUnaddressed ? { listed_unaddressed: src.admission.listedUnaddressed } : {}),
        ...(src.admission.unlistedAddressed ? { unlisted_addressed: src.admission.unlistedAddressed } : {}),
        ...(src.admission.unlistedUnaddressed ? { unlisted_unaddressed: src.admission.unlistedUnaddressed } : {}),
      }
    }
  }

  const localOwnersFiles = new Set<string>(['OWNERS'])
  let maintainersFileRef: string | undefined
  let ownersFileRef: string | undefined

  for (const src of Object.values(settings.sources ?? {})) {
    const owners = typeof src.config?.ownersFile === 'string' ? src.config.ownersFile.trim() : ''
    const maints = typeof src.config?.maintainersFile === 'string' ? src.config.maintainersFile.trim() : ''
    if (owners && isSafeRosterPathRef(owners)) {
      if (!ownersFileRef) ownersFileRef = owners
      if (isLocalRosterPath(owners)) localOwnersFiles.add(owners)
    }
    if (maints && isSafeRosterPathRef(maints)) {
      if (!maintainersFileRef) maintainersFileRef = maints
      if (isLocalRosterPath(maints)) localOwnersFiles.add(maints)
    }
  }

  const legacyMaintainers = settings.policy?.workflow?.maintainersFile?.trim()
  if (legacyMaintainers && isSafeRosterPathRef(legacyMaintainers)) {
    if (!maintainersFileRef) maintainersFileRef = legacyMaintainers
    if (isLocalRosterPath(legacyMaintainers)) localOwnersFiles.add(legacyMaintainers)
  }

  const hasCustomOwnersFiles = localOwnersFiles.size > 1 || (legacyMaintainers !== undefined && isLocalRosterPath(legacyMaintainers))

  return {
    version: 2,
    service: {
      rbac: {
        ...(admins.size > 0 ? { admins: [...admins] } : {}),
        ...(maintainers.size > 0 ? { maintainers: [...maintainers] } : {}),
        ...(bots.size > 0 ? { trusted_bots: [...bots] } : {}),
        ...(maintainersFileRef ? { maintainers_file: maintainersFileRef } : {}),
        ...(ownersFileRef ? { owners_file: ownersFileRef } : {}),
        ...(hasCustomOwnersFiles ? { owners_files: [...localOwnersFiles] } : {}),
      },
      ingress: {
        ...(settings.eval?.mode ? { eval_mode: settings.eval.mode } : {}),
        ...(settings.eval?.timeoutMs !== undefined ? { eval_timeout_ms: settings.eval.timeoutMs } : {}),
        ...(settings.policy?.paused !== undefined ? { paused: settings.policy.paused } : {}),
        ...(settings.guard ? {
          guard: {
            ...(settings.guard.enabled !== undefined ? { enabled: settings.guard.enabled } : {}),
            ...(settings.guard.trustRoster ? { trust_roster: settings.guard.trustRoster } : {}),
            ...(settings.guard.burstLimitPerTenMin !== undefined ? { burst_limit_per_10m: settings.guard.burstLimitPerTenMin } : {}),
            ...(settings.guard.duplicateWindowMinutes !== undefined ? { duplicate_window_minutes: settings.guard.duplicateWindowMinutes } : {}),
            ...(settings.guard.quarantineLabel ? { quarantine_label: settings.guard.quarantineLabel } : {}),
            ...(settings.guard.maxPendingNonMaintainer !== undefined ? { max_pending_non_maintainer: settings.guard.maxPendingNonMaintainer } : {}),
            ...(settings.guard.blockEmptyBody !== undefined ? { block_empty_body: settings.guard.blockEmptyBody } : {}),
            ...(settings.guard.minBodyLength !== undefined ? { min_body_length: settings.guard.minBodyLength } : {}),
            ...(settings.guard.trustedAuthors ? { trusted_authors: [...settings.guard.trustedAuthors] } : {}),
            ...(settings.guard.blockedAuthors ? { blocked_authors: [...settings.guard.blockedAuthors] } : {}),
          },
        } : {}),
        ...(admissionMatrix || fallbacks.size > 0 ? {
          source_admission: {
            ...(admissionMatrix ?? {}),
            ...(fallbacks.size > 0 ? { fallback_reviewers: [...fallbacks] } : {}),
          },
        } : {}),
      },
      egress: {
        scenarios: {
          issue_missing_info: settings.issueCheck?.enabled ? mappedMode : 'shadow',
          issue_root_cause_dedup: settings.dedup?.enabled ? mappedMode : 'shadow',
          issue_auto_response: (settings.autoResponder?.enabled || settings.autoResponder?.verifyValidity) ? mappedMode : 'shadow',
          pr_ci_diagnosis: settings.ciDoctor?.enabled ? mappedMode : 'shadow',
          pr_competing_selection: 'shadow',
          pr_incremental_review: settings.review?.enabled ? mappedMode : 'shadow',
          reviewer_recommendation: settings.triageLabel?.enabled ? mappedMode : 'shadow',
          intake_coarse_screening: 'shadow',
          stale_lifecycle: settings.stale?.enabled ? mappedMode : 'shadow',
        },
        ...(fallbacks.size > 0 ? { attention: { module_fallbacks: { '*': [...fallbacks] } } } : {}),
      },
    },
    business: {
      ...(settings.policy?.workflow ? {
        workflow: {
          ...(settings.policy.workflow.roster ? { roster: settings.policy.workflow.roster } : {}),
          ...(settings.policy.workflow.prByPath !== undefined ? { pr_by_path: settings.policy.workflow.prByPath } : {}),
          ...(settings.policy.workflow.fallbackToRoot !== undefined ? { fallback_to_root: settings.policy.workflow.fallbackToRoot } : {}),
          ...(settings.policy.workflow.requireCiForMerge !== undefined ? { require_ci_for_merge: settings.policy.workflow.requireCiForMerge } : {}),
          ...(settings.policy.workflow.maxAutoReviewers !== undefined ? { max_auto_reviewers: settings.policy.workflow.maxAutoReviewers } : {}),
        },
      } : {}),
      ...(settings.review ? {
        review: {
          ...(settings.review.enabled !== undefined ? { enabled: settings.review.enabled } : {}),
          ...(settings.review.roster ? { roster: settings.review.roster } : {}),
          ...(settings.review.autoReviewOnOpen !== undefined ? { auto_review_on_open: settings.review.autoReviewOnOpen } : {}),
          ...(settings.review.incrementalReview !== undefined ? { incremental_review: settings.review.incrementalReview } : {}),
          ...(settings.review.strictMode !== undefined ? { strict_mode: settings.review.strictMode } : {}),
          ...(settings.review.maxFiles !== undefined ? { max_files: settings.review.maxFiles } : {}),
          ...(settings.review.ignoreGlobs ? { ignore_globs: [...settings.review.ignoreGlobs] } : {}),
          ...(settings.review.checklist ? { checklist: [...settings.review.checklist] } : {}),
        },
      } : {}),
      ...(settings.dedup ? {
        dedup: {
          ...(settings.dedup.enabled !== undefined ? { enabled: settings.dedup.enabled } : {}),
          ...(settings.dedup.similarityThreshold !== undefined ? { similarity_threshold: settings.dedup.similarityThreshold } : {}),
          ...(settings.dedup.lookbackDays !== undefined ? { lookback_days: settings.dedup.lookbackDays } : {}),
          ...(settings.dedup.maxCandidates !== undefined ? { max_candidates: settings.dedup.maxCandidates } : {}),
          ...(settings.dedup.excludeLabels ? { exclude_labels: [...settings.dedup.excludeLabels] } : {}),
        },
      } : {}),
      ...(settings.issueCheck || settings.autoResponder || settings.triageLabel ? {
        issue: {
          ...(settings.issueCheck ? {
            check: {
              ...(settings.issueCheck.enabled !== undefined ? { enabled: settings.issueCheck.enabled } : {}),
              ...(settings.issueCheck.requiredSections ? { required_sections: [...settings.issueCheck.requiredSections] } : {}),
              ...(settings.issueCheck.missingInfoLabel ? { missing_info_label: settings.issueCheck.missingInfoLabel } : {}),
              ...(settings.issueCheck.autoComment !== undefined ? { auto_comment: settings.issueCheck.autoComment } : {}),
            },
          } : {}),
          ...(settings.autoResponder ? {
            auto_responder: {
              enabled: Boolean(settings.autoResponder.enabled || settings.autoResponder.verifyValidity),
              ...(settings.autoResponder.verifyValidity !== undefined ? { verify_validity: settings.autoResponder.verifyValidity } : {}),
              ...(settings.autoResponder.sourceAttribution !== undefined ? { source_attribution: settings.autoResponder.sourceAttribution } : {}),
              ...(settings.autoResponder.maxReferences !== undefined ? { max_references: settings.autoResponder.maxReferences } : {}),
              ...(settings.autoResponder.confidenceThreshold !== undefined ? { confidence_threshold: settings.autoResponder.confidenceThreshold } : {}),
            },
          } : {}),
          ...(settings.triageLabel ? {
            triage_label: {
              ...(settings.triageLabel.enabled !== undefined ? { enabled: settings.triageLabel.enabled } : {}),
              ...(settings.triageLabel.roster ? { roster: settings.triageLabel.roster } : {}),
              ...(settings.triageLabel.autoAssign !== undefined ? { auto_assign: settings.triageLabel.autoAssign } : {}),
              ...(settings.triageLabel.labelRules
                ? {
                    label_rules: Object.fromEntries(
                      Object.entries(settings.triageLabel.labelRules).map(([k, v]) => [k, [...v]]),
                    ),
                  }
                : {}),
              ...(settings.triageLabel.defaultLabels ? { default_labels: [...settings.triageLabel.defaultLabels] } : {}),
            },
          } : {}),
        },
      } : {}),
      ...(settings.prCheck ? {
        pr_check: {
          ...(settings.prCheck.enabled !== undefined ? { enabled: settings.prCheck.enabled } : {}),
          ...(settings.prCheck.conflictWarning !== undefined ? { conflict_warning: settings.prCheck.conflictWarning } : {}),
          ...(settings.prCheck.requireLinkedIssue !== undefined ? { require_linked_issue: settings.prCheck.requireLinkedIssue } : {}),
          ...(settings.prCheck.maxDiffLines !== undefined ? { max_diff_lines: settings.prCheck.maxDiffLines } : {}),
          ...(settings.prCheck.allowedTitlePattern ? { allowed_title_pattern: settings.prCheck.allowedTitlePattern } : {}),
          ...(settings.prCheck.roster ? { roster: settings.prCheck.roster } : {}),
        },
      } : {}),
      ...(settings.ciDoctor ? {
        ci_doctor: {
          ...(settings.ciDoctor.enabled !== undefined ? { enabled: settings.ciDoctor.enabled } : {}),
          ...(settings.ciDoctor.autoDiagnoseFailures !== undefined ? { auto_diagnose_failures: settings.ciDoctor.autoDiagnoseFailures } : {}),
          ...(settings.ciDoctor.maxLogLines !== undefined ? { max_log_lines: settings.ciDoctor.maxLogLines } : {}),
          ...(settings.ciDoctor.ignoreJobs ? { ignore_jobs: [...settings.ciDoctor.ignoreJobs] } : {}),
        },
      } : {}),
      ...(settings.stale ? {
        stale: {
          ...(settings.stale.enabled !== undefined ? { enabled: settings.stale.enabled } : {}),
          ...(settings.stale.daysBeforeStale !== undefined ? { days_before_stale: settings.stale.daysBeforeStale } : {}),
          ...(settings.stale.daysBeforeClose !== undefined ? { days_before_close: settings.stale.daysBeforeClose } : {}),
          ...(settings.stale.staleLabel ? { stale_label: settings.stale.staleLabel } : {}),
          ...(settings.stale.exemptLabels ? { exempt_labels: [...settings.stale.exemptLabels] } : {}),
          ...(settings.stale.exemptMilestones ? { exempt_milestones: [...settings.stale.exemptMilestones] } : {}),
          ...(settings.stale.closePr !== undefined ? { close_pr: settings.stale.closePr } : {}),
        },
      } : {}),
    },
  }
}

/** Deterministically maps DSH-SA panel `Settings` into a v1 L-Repo `RepoPolicyInput` structure (backward compatible). */
export function fromSaSettings(settings: LegacySaSettingsLike): RepoPolicyInput {
  const saMode = settings.eval?.mode ?? 'observe'
  const mappedMode: EgressMode = saMode === 'off' ? 'off' : saMode === 'auto' ? 'auto' : 'shadow'

  const bots = new Set<string>()
  const fallbacks = new Set<string>()
  for (const src of Object.values(settings.policy?.sources ?? {})) {
    for (const bot of src.bots ?? []) {
      if (bot.id.trim()) bots.add(bot.id.trim())
    }
    for (const fb of src.fallback ?? []) {
      if (fb.id.trim()) fallbacks.add(fb.id.trim())
    }
  }

  const ownersFiles = new Set<string>(['OWNERS'])
  for (const src of Object.values(settings.sources ?? {})) {
    const owners = typeof src.config?.ownersFile === 'string' ? src.config.ownersFile.trim() : ''
    const maintainers = typeof src.config?.maintainersFile === 'string' ? src.config.maintainersFile.trim() : ''
    if (owners && isLocalRosterPath(owners)) ownersFiles.add(owners)
    if (maintainers && isLocalRosterPath(maintainers)) ownersFiles.add(maintainers)
  }
  const legacyMaintainers = settings.policy?.workflow?.maintainersFile?.trim()
  if (legacyMaintainers && isLocalRosterPath(legacyMaintainers)) {
    ownersFiles.add(legacyMaintainers)
  }
  const hasCustomOwnersFiles = ownersFiles.size > 1 || (legacyMaintainers && isLocalRosterPath(legacyMaintainers))
  return {
    version: 1,
    admission: {
      ...(hasCustomOwnersFiles ? { owners_files: [...ownersFiles] } : {}),
      ...(bots.size > 0 ? { trusted_bots: [...bots] } : {}),
    },
    orchestration: {
      plugins: {
        ...(settings.guard ? {
          'intake-guard': {
            enabled: settings.guard.enabled ?? true,
            ...(settings.guard.burstLimitPerTenMin !== undefined ? { burst_limit_per_10m: settings.guard.burstLimitPerTenMin } : {}),
            ...(settings.guard.trustRoster ? { trust_roster: settings.guard.trustRoster } : {}),
          },
        } : {}),
        ...(settings.dedup ? { 'intake-dedup': { enabled: settings.dedup.enabled ?? false } } : {}),
        ...(settings.autoResponder ? {
          'auto-responder': {
            enabled: Boolean(settings.autoResponder.enabled || settings.autoResponder.verifyValidity),
            ...(settings.autoResponder.verifyValidity !== undefined ? { verify_validity: settings.autoResponder.verifyValidity } : {}),
            ...(settings.autoResponder.sourceAttribution !== undefined ? { source_attribution: settings.autoResponder.sourceAttribution } : {}),
          },
        } : {}),
        ...(settings.issueCheck ? { 'issue-check': { enabled: settings.issueCheck.enabled ?? false } } : {}),
        ...(settings.triageLabel ? {
          'triage-label': {
            enabled: settings.triageLabel.enabled ?? false,
            ...(settings.triageLabel.roster ? { roster: settings.triageLabel.roster } : {}),
          },
        } : {}),
        ...(settings.prCheck ? {
          'pr-check': {
            enabled: settings.prCheck.enabled ?? false,
            ...(settings.prCheck.conflictWarning !== undefined ? { conflict_warning: settings.prCheck.conflictWarning } : {}),
          },
        } : {}),
        ...(settings.ciDoctor ? { 'ci-doctor': { enabled: settings.ciDoctor.enabled ?? false } } : {}),
        ...(settings.stale ? {
          stale: {
            enabled: settings.stale.enabled ?? false,
            ...(settings.stale.daysBeforeStale !== undefined ? { days_before_stale: settings.stale.daysBeforeStale } : {}),
            ...(settings.stale.daysBeforeClose !== undefined ? { days_before_close: settings.stale.daysBeforeClose } : {}),
          },
        } : {}),
        ...(settings.review ? {
          review: {
            enabled: settings.review.enabled ?? false,
            ...(settings.review.roster ? { roster: settings.review.roster } : {}),
          },
        } : {}),
      },
    },
    egress: {
      scenarios: {
        issue_missing_info: settings.issueCheck?.enabled ? mappedMode : 'shadow',
        issue_root_cause_dedup: settings.dedup?.enabled ? mappedMode : 'shadow',
        issue_auto_response: (settings.autoResponder?.enabled || settings.autoResponder?.verifyValidity) ? mappedMode : 'shadow',
        pr_ci_diagnosis: settings.ciDoctor?.enabled ? mappedMode : 'shadow',
        pr_competing_selection: 'shadow',
        pr_incremental_review: settings.review?.enabled ? mappedMode : 'shadow',
        reviewer_recommendation: settings.triageLabel?.enabled ? mappedMode : 'shadow',
        intake_coarse_screening: 'shadow',
        stale_lifecycle: settings.stale?.enabled ? mappedMode : 'shadow',
      },
      ...(fallbacks.size > 0 ? { attention: { module_fallbacks: { '*': [...fallbacks] } } } : {}),
    },
  }
}

export interface ProtectedBaselineReader {
  /** Reads a file strictly at `targetBranchCommitSha` (MUST NEVER read from an unmerged PR source branch). */
  readFileAtProtectedSha(path: string, targetBranchCommitSha: string): Promise<string | undefined>
}

export class RepoPolicyPaths {
  private readonly paths = new Map<string, string>()

  setRepoPolicyPath(repoKey: string, path: string): void {
    if (!isSafeRepoPolicyPath(path)) throw new PolicyInvariantError('UNSAFE_POLICY_PATH', 'Invalid repository YAML path')
    this.paths.set(repoKey, path)
  }

  getRepoPolicyPath(repoKey: string): string {
    return this.paths.get(repoKey) ?? '.community-workflow/policy.yaml'
  }
}

export class PolicySourceLoader extends RepoPolicyPaths {
  private readonly compiler = new SafePolicyCompiler()
  private readonly mode: PolicySourceMode

  constructor(mode: PolicySourceMode = 'repo-strict') {
    super()
    this.mode = mode
  }

  async load(params: {
    readonly repoKey: string
    readonly targetBranch: string
    readonly targetBranchCommitSha: string
    /** Guard assertion: callers must confirm `targetBranchCommitSha` is from `targetBranch`, never a PR head ref. */
    readonly isUnmergedPrHeadRef?: boolean
    readonly reader?: ProtectedBaselineReader
    readonly ownersCandidatePaths?: readonly string[]
    readonly externalRosterFilesContent?: ReadonlyMap<string, string> | Readonly<Record<string, string>>
    /** Optional pre-loaded or cross-repo loaded centralized SIG roster bundle (e.g. from `cann/community` `CANN/sigs`). */
    readonly sigRosterBundle?: SigRosterBundle
    readonly saSettings?: LegacySaSettingsLike
    readonly panelSettingsHash?: string
  }): Promise<{ readonly policy: CompiledPolicy; readonly usedFallback: boolean; readonly error?: Error }> {
    if (params.isUnmergedPrHeadRef) {
      throw new PolicyInvariantError(
        'L_SYS_UNTRUSTED_PR_BRANCH_POLICY_FORBIDDEN',
        'Loading policy.yaml or OWNERS from an unmerged PR head branch is strictly forbidden by L-Sys',
      )
    }

    if (this.mode === 'sa-panel') {
      const repoPolicy = params.saSettings ? fromSaSettingsV2(params.saSettings) : undefined
      const policy = compilePolicy({
        repoKey: params.repoKey,
        targetBranch: params.targetBranch,
        baselineCommitSha: `panel:${params.panelSettingsHash ?? 'default'}`,
        sourceMode: 'sa-panel',
        repoPolicy,
        externalRosterFilesContent: params.externalRosterFilesContent,
        sigRosterBundle: params.sigRosterBundle,
      })
      return { policy, usedFallback: false }
    }

    if (!params.targetBranchCommitSha.trim()) {
      throw new PolicyInvariantError(
        'L_SYS_MISSING_BASELINE_SHA',
        'targetBranchCommitSha is required when loading policy in hybrid or repo-strict mode',
      )
    }

    const yamlText = params.reader
      ? await params.reader.readFileAtProtectedSha(this.getRepoPolicyPath(params.repoKey), params.targetBranchCommitSha)
      : undefined

    const ownersPaths = params.ownersCandidatePaths ?? ['OWNERS', 'MAINTAINERS']
    const ownersFilesContent = new Map<string, string>()
    if (params.reader) {
      for (const path of ownersPaths) {
        const content = await params.reader.readFileAtProtectedSha(path, params.targetBranchCommitSha)
        if (content !== undefined) {
          ownersFilesContent.set(path, content)
        }
      }
    }

    if (yamlText === undefined && this.mode === 'hybrid' && params.saSettings) {
      // Hybrid fallback when target branch does not yet have `.community-workflow/policy.yaml`
      const converted = fromSaSettingsV2(params.saSettings)
      // Safety clamp in hybrid mode: panel fallback may not elevate scenarios above `draft` without in-repo policy.yaml
      const clampedScenarios: Record<string, EgressMode> = {}
      for (const [k, v] of Object.entries(converted.service?.egress?.scenarios ?? {})) {
        clampedScenarios[k] = v === 'auto' ? 'draft' : (v as EgressMode)
      }
      const policy = compilePolicy({
        repoKey: params.repoKey,
        targetBranch: params.targetBranch,
        baselineCommitSha: params.targetBranchCommitSha,
        sourceMode: 'hybrid',
        repoPolicy: {
          ...converted,
          service: {
            ...converted.service,
            egress: {
              ...converted.service?.egress,
              scenarios: clampedScenarios,
            },
          },
        },
        ownersFilesContent,
        externalRosterFilesContent: params.externalRosterFilesContent,
        sigRosterBundle: params.sigRosterBundle,
      })
      return { policy, usedFallback: false }
    }

    return this.compiler.compileFromYaml({
      repoKey: params.repoKey,
      targetBranch: params.targetBranch,
      baselineCommitSha: params.targetBranchCommitSha,
      yamlText,
      panelOverlay: this.mode === 'hybrid' && params.saSettings ? fromSaSettingsV2(params.saSettings) : undefined,
      ownersFilesContent,
      externalRosterFilesContent: params.externalRosterFilesContent,
      sigRosterBundle: params.sigRosterBundle,
      sourceMode: this.mode,
    })
  }
}
