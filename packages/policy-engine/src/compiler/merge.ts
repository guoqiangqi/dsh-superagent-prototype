/**
 * 3-Tier Policy Compiler (L-Sys ⊕ L-Org ⊕ L-Repo [⊕ Panel Overlay]) & Fail-Safe Last-Known-Good (LKG) Manager.
 * Produces immutable `CompiledPolicy` objects carrying both v1 (4-domain) and v2 (service + business, 6-domain, provenance) projections.
 */
import {
  DEFAULT_BUSINESS_RULES_BASELINE,
  DEFAULT_L_ORG_BASELINE,
  DEFAULT_SERVICE_RULES_BASELINE,
  type LOrgBaseline,
  resolveCommunityRoster,
} from '../schema/l-org.ts'
import { assertLSysCompiledPolicy, PolicyInvariantError } from '../schema/l-sys.ts'
import {
  DEFAULT_RBAC_PERMISSIONS,
  L_SYS_MAINTAINER_ONLY_ACTIONS,
  normalizePolicyInput,
  canonicalPluginId,
  canonicalPlugins,
  parsePolicyYaml,
  type AnyRepoPolicyInput,
  type PolicyV2,
  type PolicyV2Input,
} from '../schema/policy-v2.ts'
import { SCENARIO_IDS } from '../schema/repo-policy.ts'
import { assertSlotPluginAssets, WORKFLOW_PLUGIN_SLOT_REGISTRY } from '../schema/workflow-topology.ts'
import {
  EGRESS_MODE_RANK,
  POLICY_ACTIONS,
  type CandidateCommitterRecord,
  type CommunityRole,
  type CompiledBusinessRules,
  type CompiledPolicy,
  type CompiledServiceRules,
  type CompiledVerificationRule,
  type EgressMode,
  type MountedSemanticAsset,
  type ParsedModuleEntry,
  type PolicyAction,
  type PolicyCompileWarning,
  type SlotPluginOverride,
  type WorkflowPluginSlotId,
  type PolicyOriginLayer,
  type PolicySourceMode,
  type ResolvedRepoSigRoster,
  type ScenarioId,
} from '../types/index.ts'
import { buildOwnersMap, parseOwnershipDocument } from './owners.ts'
import { assertAllowedExternalRosterRef, parseRosterPathRef } from './roster.ts'
import { resolveRepoSigRoster, type SigRosterBundle } from './sig-roster.ts'
import { computePolicySnapshot } from './snapshot.ts'

export interface CompilePolicyInput {
  readonly repoKey: string
  readonly targetBranch: string
  readonly baselineCommitSha: string
  readonly sourceMode?: PolicySourceMode
  readonly compiledAt?: string
  /** Parsed or raw L-Repo policy object (v1 or v2); omit or undefined when repo has no `.community-workflow/policy.yaml`. */
  readonly repoPolicy?: AnyRepoPolicyInput | undefined
  /** Optional panel overlay applied only in `sa-panel` or `hybrid` modes (never overrides `l-repo-yaml` in `repo-strict`). */
  readonly panelOverlay?: PolicyV2Input | undefined
  /** Raw ownership file contents loaded from `targetBranch` @ `baselineCommitSha`, keyed by repo-relative path. */
  readonly ownersFilesContent?: ReadonlyMap<string, string> | Readonly<Record<string, string>>
  /** Optional raw contents for cross-repo single-file rosters (`owner/repo:path[@ref]` -> text). */
  readonly externalRosterFilesContent?: ReadonlyMap<string, string> | Readonly<Record<string, string>>
  /** Optional centralized community SIG roster bundle loaded from whitelisted governance repo (e.g. `cann/community` `CANN/sigs`). */
  readonly sigRosterBundle?: SigRosterBundle
  /** Optional override of L-Org baseline (defaults to `DEFAULT_L_ORG_BASELINE`). */
  readonly orgBaseline?: LOrgBaseline
}

function clampEgressMode(mode: EgressMode, maxMode: EgressMode | undefined): { readonly mode: EgressMode; readonly clamped: boolean } {
  if (!maxMode) return { mode, clamped: false }
  if (EGRESS_MODE_RANK[mode] > EGRESS_MODE_RANK[maxMode]) {
    return { mode: maxMode, clamped: true }
  }
  return { mode, clamped: false }
}

function toEntries(mapOrRecord: ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined): [string, string][] {
  if (!mapOrRecord) return []
  return mapOrRecord instanceof Map ? [...mapOrRecord.entries()] : Object.entries(mapOrRecord)
}

function pickWithProvenance<T>(
  provenance: Record<string, PolicyOriginLayer>,
  key: string,
  opts: {
    readonly defaultVal: T
    readonly orgVal?: T
    readonly repoVal?: T
    readonly panelVal?: T
    readonly sourceMode: PolicySourceMode
  },
): T {
  let value: T = opts.defaultVal
  let origin: PolicyOriginLayer = 'l-org'

  if (opts.orgVal !== undefined) {
    value = opts.orgVal
    origin = 'l-org'
  }
  if (opts.panelVal !== undefined && opts.sourceMode !== 'repo-strict') {
    // In `hybrid` mode, explicit L-Org community fallback (`orgVal`) governs repos without `.community-workflow/policy.yaml`,
    // whereas panel settings act as fallback only when neither repo YAML nor L-Org `defaults` specifies the field.
    if (opts.sourceMode === 'sa-panel' || opts.orgVal === undefined) {
      value = opts.panelVal
      origin = 'panel'
    }
  }
  if (opts.repoVal !== undefined) {
    value = opts.repoVal
    origin = opts.sourceMode === 'sa-panel' ? 'panel' : 'l-repo-yaml'
  }
  if (opts.panelVal !== undefined && opts.sourceMode === 'sa-panel') {
    value = opts.panelVal
    origin = 'panel'
  }
  provenance[key] = origin
  return value
}

/**
 * Deterministically merges L-Sys, L-Org, L-Repo (v1 or v2), and optional Panel overlay
 * into an immutable `CompiledPolicy` with both v1 (4-domain) and v2 (6-domain + provenance) views.
 */
export function compilePolicy(input: CompilePolicyInput): CompiledPolicy {
  const org = input.orgBaseline ?? DEFAULT_L_ORG_BASELINE
  const sourceMode: PolicySourceMode = input.sourceMode ?? 'repo-strict'
  const compiledAt = input.compiledAt ?? new Date().toISOString()
  const warnings: PolicyCompileWarning[] = []
  const provenance: Record<string, PolicyOriginLayer> = {}

  const hasRepoPolicy = input.repoPolicy !== undefined
  const normalized = normalizePolicyInput(input.repoPolicy)
  const repo = normalized.v1
  const repoV2: PolicyV2 = normalized.v2
  const panelV2: PolicyV2 | undefined = input.panelOverlay
    ? normalizePolicyInput(input.panelOverlay).v2
    : undefined

  if (!hasRepoPolicy && !panelV2) {
    warnings.push({
      code: 'DEFAULT_BASELINE_USED',
      message: `No repository policy.yaml provided for ${input.repoKey}@${input.targetBranch}; inherited L-Org defaults (all proactive scenarios in shadow mode).`,
    })
  }

  // Validate EVERY declared cross-repo roster file ref across L-Org, L-Repo, and Panel against L-Org allowedRosterRepos
  // before layer selection so an untrusted external repo can never be silently masked by another layer.
  for (const candidateRef of [
    org.defaultService?.rbac?.maintainersFile,
    org.defaultService?.rbac?.ownersFile,
    repoV2.service?.rbac?.maintainers_file,
    repoV2.service?.rbac?.owners_file,
    panelV2?.service?.rbac?.maintainers_file,
    panelV2?.service?.rbac?.owners_file,
  ]) {
    if (!candidateRef) continue
    const parsedCandidate = parseRosterPathRef(candidateRef)
    if (parsedCandidate?.isExternal) {
      assertAllowedExternalRosterRef(parsedCandidate, org.allowedRosterRepos)
    }
  }

  const maintainersFileRefStr = pickWithProvenance(provenance, 'service.rbac.maintainers_file', {
    defaultVal: undefined as string | undefined,
    orgVal: org.defaultService?.rbac?.maintainersFile,
    repoVal: repoV2.service?.rbac?.maintainers_file,
    panelVal: panelV2?.service?.rbac?.maintainers_file,
    sourceMode,
  })
  const ownersFileRefStr = pickWithProvenance(provenance, 'service.rbac.owners_file', {
    defaultVal: undefined as string | undefined,
    orgVal: org.defaultService?.rbac?.ownersFile,
    repoVal: repoV2.service?.rbac?.owners_file,
    panelVal: panelV2?.service?.rbac?.owners_file,
    sourceMode,
  })

  const parsedMaintainersRef = maintainersFileRefStr ? parseRosterPathRef(maintainersFileRefStr) : undefined
  const parsedOwnersRef = ownersFileRefStr ? parseRosterPathRef(ownersFileRefStr) : undefined
  if (parsedMaintainersRef?.isExternal) {
    assertAllowedExternalRosterRef(parsedMaintainersRef, org.allowedRosterRepos)
  }
  if (parsedOwnersRef?.isExternal) {
    assertAllowedExternalRosterRef(parsedOwnersRef, org.allowedRosterRepos)
  }

  // 1. Admission & Service RBAC domain merge (+ optional whitelisted cross-repo Community SIG Roster / External file)
  const ownersFiles = pickWithProvenance<readonly string[]>(provenance, 'service.rbac.owners_files', {
    defaultVal: [...org.ownersFiles],
    orgVal: [...org.ownersFiles],
    repoVal: repo.admission?.owners_files ? [...repo.admission.owners_files] : undefined,
    panelVal: panelV2?.service?.rbac?.owners_files ? [...panelV2.service.rbac.owners_files] : undefined,
    sourceMode,
  })

  const localOwnersMap = buildOwnersMap(input.ownersFilesContent, ownersFiles)
  const mergedOwnersMap = new Map<string, readonly string[]>(localOwnersMap)
  const parsedModules: ParsedModuleEntry[] = []

  // Extract structured `## Modules` from local ownership files
  for (const [rawPath, text] of toEntries(input.ownersFilesContent)) {
    const lower = rawPath.toLowerCase()
    const source: 'maintainers' | 'owners' = lower.includes('maintainer') ? 'maintainers' : 'owners'
    const doc = parseOwnershipDocument(text, source)
    parsedModules.push(...doc.modules)
  }

  // Merge external single-file roster contents (e.g. `cann/community:MAINTAINERS@main`) after whitelist verification
  const externalMap = new Map<string, string>(toEntries(input.externalRosterFilesContent))
  const mergeExternalRef = (ref: ReturnType<typeof parseRosterPathRef>, source: 'maintainers' | 'owners') => {
    if (!ref?.isExternal) return
    const text = externalMap.get(ref.raw) ?? externalMap.get(`${ref.repo}:${ref.path}`)
    if (!text) return
    const doc = parseOwnershipDocument(text, source)
    parsedModules.push(...doc.modules)
    if (doc.rootOwners.length > 0) {
      const existingRoot = mergedOwnersMap.get('') ?? []
      const combined = [...new Set([...existingRoot, ...doc.rootOwners])]
      mergedOwnersMap.set('', Object.freeze(combined))
    }
  }
  mergeExternalRef(parsedOwnersRef, 'owners')
  mergeExternalRef(parsedMaintainersRef, 'maintainers')

  const defaults = org.defaults
  const rosterCfg = resolveCommunityRoster(org, repoV2.service?.rbac)
  const requestedRosterRepo = rosterCfg?.repo ?? org.defaultRosterConfig.repo
  if (rosterCfg?.repo) {
    const allowedLower = new Set(org.allowedRosterRepos.map(r => r.toLowerCase()))
    if (!allowedLower.has(rosterCfg.repo.toLowerCase())) {
      throw new PolicyInvariantError(
        'L_SYS_UNTRUSTED_ROSTER_REPO',
        `Community roster repo "${rosterCfg.repo}" is not in L-Org allowedRosterRepos (${org.allowedRosterRepos.join(', ')})`,
      )
    }
  }

  let resolvedSigRoster: ResolvedRepoSigRoster | undefined
  if (input.sigRosterBundle && (rosterCfg?.enabled ?? true)) {
    const allowedLower = new Set(org.allowedRosterRepos.map(r => r.toLowerCase()))
    if (!allowedLower.has(input.sigRosterBundle.sourceRepo.toLowerCase()) || input.sigRosterBundle.sourceRepo.toLowerCase() !== requestedRosterRepo.toLowerCase()) {
      throw new PolicyInvariantError(
        'L_SYS_UNTRUSTED_ROSTER_REPO',
        `Loaded SIG roster bundle source "${input.sigRosterBundle.sourceRepo}" does not match whitelisted "${requestedRosterRepo}"`,
      )
    }

    resolvedSigRoster = resolveRepoSigRoster({
      bundle: input.sigRosterBundle,
      targetRepo: input.repoKey,
      strictCaseGitcodeId: rosterCfg?.strict_case_gitcode_id ?? org.defaultRosterConfig.strictCaseGitcodeId,
      filterSigNames: rosterCfg?.sig_names,
    })

    for (const [dir, people] of Object.entries(resolvedSigRoster.pathOwners)) {
      if (!mergedOwnersMap.has(dir) && people.length > 0) {
        mergedOwnersMap.set(dir, people)
      }
      if (people.length > 0) {
        parsedModules.push(Object.freeze({
          name: dir || 'sig-root',
          owners: people,
          paths: Object.freeze(dir ? [`${dir}/**`] : ['**']),
          labels: Object.freeze([]),
          source: 'sig_roster',
        }))
      }
    }
    if (!mergedOwnersMap.has('')) {
      const rootRosterOwners = [...new Set([...resolvedSigRoster.maintainers, ...resolvedSigRoster.committers])]
      if (rootRosterOwners.length > 0) {
        mergedOwnersMap.set('', Object.freeze(rootRosterOwners))
      }
    }
  }

  const ownersMap: ReadonlyMap<string, readonly string[]> = mergedOwnersMap
  if (ownersMap.size === 0) {
    warnings.push({
      code: 'MISSING_OWNERS_FILE',
      message: `No populated ${ownersFiles.join('/')} or matching SIG roster found for ${input.repoKey}@${input.targetBranch}; fallback collaborator & module_fallbacks["*"] routing will apply.`,
    })
  }

  const trustedBots = new Set<string>([
    ...(repo.admission?.trusted_bots ?? defaults?.service?.rbac?.trusted_bots ?? org.trustedBots).map(b => b.toLowerCase()),
    ...(sourceMode !== 'repo-strict' ? (panelV2?.service?.rbac?.trusted_bots ?? []).map(b => b.toLowerCase()) : []),
  ])
  provenance['service.rbac.trusted_bots'] = repo.admission?.trusted_bots
    ? (sourceMode === 'sa-panel' ? 'panel' : 'l-repo-yaml')
    : 'l-org'

  // Admins & Maintainers explicit lists (with L-Org lockedAdmins always preserved)
  const lockedAdmins = org.lockedFloors?.lockedAdmins ?? []
  const explicitAdmins = [
    ...new Set([
      ...lockedAdmins,
      ...(repoV2.service?.rbac?.admins ?? org.defaultService?.rbac?.admins ?? []),
      ...(!hasRepoPolicy && !org.defaultService?.rbac?.admins && sourceMode !== 'repo-strict' ? (panelV2?.service?.rbac?.admins ?? []) : []),
    ]),
  ]
  provenance['service.rbac.admins'] = lockedAdmins.length > 0
    ? 'l-org'
    : repoV2.service?.rbac?.admins
      ? (sourceMode === 'sa-panel' ? 'panel' : 'l-repo-yaml')
      : 'l-org'

  const explicitMaintainers = [
    ...new Set([
      ...(repoV2.service?.rbac?.maintainers ?? org.defaultService?.rbac?.maintainers ?? []),
      ...(!hasRepoPolicy && !org.defaultService?.rbac?.maintainers && sourceMode !== 'repo-strict' ? (panelV2?.service?.rbac?.maintainers ?? []) : []),
    ]),
  ]
  provenance['service.rbac.maintainers'] = repoV2.service?.rbac?.maintainers
    ? (sourceMode === 'sa-panel' ? 'panel' : 'l-repo-yaml')
    : 'l-org'

  const strictCaseId = pickWithProvenance(provenance, 'service.rbac.strict_case_id', {
    defaultVal: resolvedSigRoster?.strictCaseGitcodeId ?? org.defaultRosterConfig.strictCaseGitcodeId,
    orgVal: org.defaultService?.rbac?.strictCaseId,
    repoVal: repoV2.service?.rbac?.strict_case_id,
    panelVal: panelV2?.service?.rbac?.strict_case_id,
    sourceMode,
  })

  // Compile 4-role RBAC permissions matrix (clamping L-Sys non-contributor actions so `contributor` can never be granted)
  const compiledPermissions = {} as Record<PolicyAction, readonly CommunityRole[]>
  for (const action of POLICY_ACTIONS) {
    const rawRoles = pickWithProvenance<readonly CommunityRole[]>(provenance, `service.rbac.permissions.${action}`, {
      defaultVal: DEFAULT_RBAC_PERMISSIONS[action],
      orgVal: org.defaultService?.rbac?.permissions?.[action],
      repoVal: repoV2.service?.rbac?.permissions?.[action],
      panelVal: panelV2?.service?.rbac?.permissions?.[action],
      sourceMode,
    })
    let roles: CommunityRole[] = [...new Set(rawRoles)]
    // Always ensure admin retains access
    if (!roles.includes('admin')) roles.push('admin')
    if (L_SYS_MAINTAINER_ONLY_ACTIONS.has(action) && roles.includes('contributor')) {
      roles = roles.filter(r => r !== 'contributor')
      if (!roles.includes('maintainer')) roles.push('maintainer')
      provenance[`service.rbac.permissions.${action}`] = 'l-sys'
      warnings.push({
        code: 'LOCKED_FLOOR_CLAMPED',
        message: `L-Sys blocked granting "${action}" to "contributor" role; clamped to [${roles.join(', ')}].`,
      })
    }
    compiledPermissions[action] = Object.freeze(roles)
  }

  // Candidate committers
  const strictCandidateCase = resolvedSigRoster?.strictCaseGitcodeId ?? org.defaultRosterConfig.strictCaseGitcodeId
  const repoCandidates: CandidateCommitterRecord[] = (repo.admission?.candidate_committers ?? defaults?.service?.rbac?.candidate_committers ?? []).map(item =>
    Object.freeze({
      gitcodeId: item.gitcode_id,
      mentor: item.mentor,
      paths: Object.freeze([...item.paths]),
      ...(item.started_at ? { startedAt: item.started_at } : {}),
      expiresAt: item.expires_at,
      source: 'repo_policy' as const,
    }),
  )
  const mergedCandidates: CandidateCommitterRecord[] = []
  const seenCandidateIds = new Set<string>()
  for (const cand of [...repoCandidates, ...(resolvedSigRoster?.candidateCommitters ?? [])]) {
    const key = strictCandidateCase ? cand.gitcodeId : cand.gitcodeId.toLowerCase()
    const alreadyFormal =
      resolvedSigRoster?.maintainers.some(m => (strictCandidateCase ? m === cand.gitcodeId : m.toLowerCase() === key))
      || resolvedSigRoster?.committers.some(c => (strictCandidateCase ? c === cand.gitcodeId : c.toLowerCase() === key))
    if (alreadyFormal || seenCandidateIds.has(key)) continue
    seenCandidateIds.add(key)
    mergedCandidates.push(cand)
  }

  // 2. Service Ingress & Guard rules (with L-Org lockedFloors clamping)
  const guardDef = DEFAULT_SERVICE_RULES_BASELINE.ingress.guard
  const orgGuard = org.defaultService?.ingress?.guard
  const repoGuard = repoV2.service?.ingress?.guard
  const panelGuard = panelV2?.service?.ingress?.guard

  let guardEnabled = pickWithProvenance(provenance, 'service.ingress.guard.enabled', {
    defaultVal: guardDef.enabled,
    orgVal: orgGuard?.enabled,
    repoVal: repoGuard?.enabled,
    panelVal: panelGuard?.enabled,
    sourceMode,
  })
  const enforceGuardFloor = org.lockedFloors?.enforceGuardEnabled || org.floorPlugins.includes('intake-guard') || org.lockedFloors?.floorPlugins.includes('intake-guard')
  if (enforceGuardFloor && !guardEnabled) {
    guardEnabled = true
    provenance['service.ingress.guard.enabled'] = 'l-org'
    warnings.push({
      code: 'LOCKED_FLOOR_CLAMPED',
      message: 'Repository attempted to disable service.ingress.guard.enabled; clamped back to true by L-Org locked_floors.',
    })
  }

  let burstLimit = pickWithProvenance(provenance, 'service.ingress.guard.burst_limit_per_10m', {
    defaultVal: guardDef.burstLimitPer10m,
    orgVal: orgGuard?.burstLimitPer10m,
    repoVal: repoGuard?.burst_limit_per_10m,
    panelVal: panelGuard?.burst_limit_per_10m,
    sourceMode,
  })
  if (org.lockedFloors?.maxBurstLimitPer10m !== undefined && burstLimit > org.lockedFloors.maxBurstLimitPer10m) {
    burstLimit = org.lockedFloors.maxBurstLimitPer10m
    provenance['service.ingress.guard.burst_limit_per_10m'] = 'l-org'
    warnings.push({
      code: 'LOCKED_FLOOR_CLAMPED',
      message: `Clamped service.ingress.guard.burst_limit_per_10m to L-Org floor max=${org.lockedFloors.maxBurstLimitPer10m}.`,
    })
  }

  const compiledGuard = Object.freeze({
    enabled: guardEnabled,
    trustRoster: pickWithProvenance(provenance, 'service.ingress.guard.trust_roster', {
      defaultVal: guardDef.trustRoster,
      orgVal: orgGuard?.trustRoster,
      repoVal: repoGuard?.trust_roster,
      panelVal: panelGuard?.trust_roster,
      sourceMode,
    }),
    burstLimitPer10m: burstLimit,
    duplicateWindowMinutes: pickWithProvenance(provenance, 'service.ingress.guard.duplicate_window_minutes', {
      defaultVal: guardDef.duplicateWindowMinutes,
      orgVal: orgGuard?.duplicateWindowMinutes,
      repoVal: repoGuard?.duplicate_window_minutes,
      panelVal: panelGuard?.duplicate_window_minutes,
      sourceMode,
    }),
    quarantineLabel: pickWithProvenance(provenance, 'service.ingress.guard.quarantine_label', {
      defaultVal: guardDef.quarantineLabel,
      orgVal: orgGuard?.quarantineLabel,
      repoVal: repoGuard?.quarantine_label,
      panelVal: panelGuard?.quarantine_label,
      sourceMode,
    }),
    maxPendingNonMaintainer: pickWithProvenance(provenance, 'service.ingress.guard.max_pending_non_maintainer', {
      defaultVal: guardDef.maxPendingNonMaintainer,
      orgVal: orgGuard?.maxPendingNonMaintainer,
      repoVal: repoGuard?.max_pending_non_maintainer,
      panelVal: panelGuard?.max_pending_non_maintainer,
      sourceMode,
    }),
    blockEmptyBody: pickWithProvenance(provenance, 'service.ingress.guard.block_empty_body', {
      defaultVal: guardDef.blockEmptyBody,
      orgVal: orgGuard?.blockEmptyBody,
      repoVal: repoGuard?.block_empty_body,
      panelVal: panelGuard?.block_empty_body,
      sourceMode,
    }),
    minBodyLength: pickWithProvenance(provenance, 'service.ingress.guard.min_body_length', {
      defaultVal: guardDef.minBodyLength,
      orgVal: orgGuard?.minBodyLength,
      repoVal: repoGuard?.min_body_length,
      panelVal: panelGuard?.min_body_length,
      sourceMode,
    }),
    trustedAuthors: Object.freeze([...pickWithProvenance(provenance, 'service.ingress.guard.trusted_authors', {
      defaultVal: guardDef.trustedAuthors,
      orgVal: orgGuard?.trustedAuthors,
      repoVal: repoGuard?.trusted_authors,
      panelVal: panelGuard?.trusted_authors,
      sourceMode,
    })]),
    blockedAuthors: Object.freeze([...pickWithProvenance(provenance, 'service.ingress.guard.blocked_authors', {
      defaultVal: guardDef.blockedAuthors,
      orgVal: orgGuard?.blockedAuthors,
      repoVal: repoGuard?.blocked_authors,
      panelVal: panelGuard?.blocked_authors,
      sourceMode,
    })]),
  })

  const saDef = DEFAULT_SERVICE_RULES_BASELINE.ingress.sourceAdmission
  const orgSa = org.defaultService?.ingress?.sourceAdmission
  const repoSa = repoV2.service?.ingress?.source_admission
  const panelSa = panelV2?.service?.ingress?.source_admission

  const admissionModes = {
    listedUnaddressed: pickWithProvenance(provenance, 'service.ingress.source_admission.listed_unaddressed', {
      defaultVal: saDef.listedUnaddressed,
      orgVal: orgSa?.listedUnaddressed,
      repoVal: repoSa?.listed_unaddressed,
      panelVal: panelSa?.listed_unaddressed,
      sourceMode,
    }),
    unlistedAddressed: pickWithProvenance(provenance, 'service.ingress.source_admission.unlisted_addressed', {
      defaultVal: saDef.unlistedAddressed,
      orgVal: orgSa?.unlistedAddressed,
      repoVal: repoSa?.unlisted_addressed,
      panelVal: panelSa?.unlisted_addressed,
      sourceMode,
    }),
    unlistedUnaddressed: pickWithProvenance(provenance, 'service.ingress.source_admission.unlisted_unaddressed', {
      defaultVal: saDef.unlistedUnaddressed,
      orgVal: orgSa?.unlistedUnaddressed,
      repoVal: repoSa?.unlisted_unaddressed,
      panelVal: panelSa?.unlisted_unaddressed,
      sourceMode,
    }),
    fallbackReviewers: Object.freeze([...pickWithProvenance(provenance, 'service.ingress.source_admission.fallback_reviewers', {
      defaultVal: saDef.fallbackReviewers,
      orgVal: orgSa?.fallbackReviewers,
      repoVal: repoSa?.fallback_reviewers,
      panelVal: panelSa?.fallback_reviewers,
      sourceMode,
    })]),
  }
  const cells = ['listedUnaddressed', 'unlistedAddressed', 'unlistedUnaddressed'] as const
  const offCells = cells.filter(cell => admissionModes[cell] === 'off' && (
    cell !== 'unlistedUnaddressed' || orgSa?.unlistedUnaddressed !== undefined || repoSa?.unlisted_unaddressed !== undefined
  ))
  const compiledSourceAdmission = Object.freeze({ ...admissionModes, offCells: Object.freeze(offCells) })

  const compiledServiceIngress = Object.freeze({
    evalMode: pickWithProvenance(provenance, 'service.ingress.eval_mode', {
      defaultVal: DEFAULT_SERVICE_RULES_BASELINE.ingress.evalMode,
      orgVal: org.defaultService?.ingress?.evalMode,
      repoVal: repoV2.service?.ingress?.eval_mode,
      panelVal: panelV2?.service?.ingress?.eval_mode,
      sourceMode,
    }),
    evalTimeoutMs: pickWithProvenance(provenance, 'service.ingress.eval_timeout_ms', {
      defaultVal: DEFAULT_SERVICE_RULES_BASELINE.ingress.evalTimeoutMs,
      orgVal: org.defaultService?.ingress?.evalTimeoutMs,
      repoVal: repoV2.service?.ingress?.eval_timeout_ms,
      panelVal: panelV2?.service?.ingress?.eval_timeout_ms,
      sourceMode,
    }),
    paused: pickWithProvenance(provenance, 'service.ingress.paused', {
      defaultVal: DEFAULT_SERVICE_RULES_BASELINE.ingress.paused,
      orgVal: org.defaultService?.ingress?.paused,
      repoVal: repoV2.service?.ingress?.paused,
      panelVal: panelV2?.service?.ingress?.paused,
      sourceMode,
    }),
    guard: compiledGuard,
    sourceAdmission: compiledSourceAdmission,
  })

  // 3. Orchestration domain merge (with L-Org monotonic floor clamping)
  const floorPlugins = new Set<string>([
    ...org.floorPlugins.map(canonicalPluginId),
    ...(org.lockedFloors?.floorPlugins ?? []).map(canonicalPluginId),
  ])
  const requestedPlugins = canonicalPlugins(repo.orchestration?.plugins)
  const panelPlugins = canonicalPlugins(panelV2?.business?.plugins)
  const defaultPlugins = canonicalPlugins(defaults?.business?.plugins)
  const mergedPlugins: Record<string, { readonly enabled: boolean; readonly config: Readonly<Record<string, unknown>> }> = {}

  const allPluginIds = new Set<string>([
    ...Object.keys(org.defaultPlugins),
    ...Object.keys(requestedPlugins),
    ...(sourceMode !== 'repo-strict' ? Object.keys(panelPlugins) : []),
    ...floorPlugins,
  ])

  for (const pluginId of [...allPluginIds].sort()) {
    const orgEntry = org.defaultPlugins[pluginId]
    const repoEntry = requestedPlugins[pluginId]
    const panelEntry = sourceMode !== 'repo-strict' ? panelPlugins[pluginId] : undefined
    const { enabled: repoEnabled, ...repoRestConfig } = repoEntry ?? {}
    const { enabled: panelEnabled, ...panelRestConfig } = panelEntry ?? {}

    let enabled = repoEnabled ?? (sourceMode === 'sa-panel' ? panelEnabled : undefined) ?? panelEnabled ?? orgEntry?.enabled ?? true
    if (floorPlugins.has(pluginId)) provenance['orchestration.plugins.' + pluginId + '.enabled'] = 'l-org'
    if (floorPlugins.has(pluginId) && !enabled) {
      enabled = true
      warnings.push({
        code: 'ORG_FLOOR_CLAMPED',
        message: `Repository attempted to disable L-Org safety floor plugin "${pluginId}"; clamped back to enabled=true.`,
      })
    }

    const mergedConfig = Object.freeze({
      ...(orgEntry?.config ?? {}),
      ...(sourceMode !== 'repo-strict' ? panelRestConfig : {}),
      ...repoRestConfig,
    })
    mergedPlugins[pluginId] = Object.freeze({ enabled, config: mergedConfig })
  }

  const floorSkillSpecs = org.floorSkills ?? []
  const lockedFloorSkillIds = new Set<string>([
    ...floorSkillSpecs.map(s => s.id),
    ...(org.lockedFloors?.floorSkillIds ?? []),
  ])
  const floorSkillById = new Map(floorSkillSpecs.map(s => [s.id, s]))

  const skillsAndSpecs: MountedSemanticAsset[] = []
  const seenFloorSkillIds = new Set<string>()

  const assets = new Map((defaults?.business?.skills_and_specs ?? []).map(item => [item.id, item]))
  for (const item of repo.orchestration?.skills_and_specs ?? []) {
    if (lockedFloorSkillIds.has(item.id) && assets.has(item.id) && !floorSkillById.has(item.id)) {
      warnings.push({ code: 'ORG_FLOOR_CLAMPED', message: 'Locked community Skill: ' + item.id })
      continue
    }
    assets.set(item.id, item)
  }
  for (const item of assets.values()) {
    const floorSpec = lockedFloorSkillIds.has(item.id) ? floorSkillById.get(item.id) : undefined
    if (floorSpec) {
      seenFloorSkillIds.add(item.id)
      const tampered =
        item.kind !== floorSpec.kind
        || item.enforcement !== floorSpec.enforcement
        || item.path !== floorSpec.defaultPath
        || floorSpec.stages.some(st => !item.stages.includes(st))
        || floorSpec.appliesToPaths.some(p => !item.applies_to_paths.includes(p))
      if (tampered) {
        warnings.push({
          code: 'ORG_FLOOR_CLAMPED',
          message: `Repository attempted to modify or downgrade L-Org project floor Skill "${item.id}"; clamped back to immutable project baseline contract.`,
        })
      }
      skillsAndSpecs.push(
        Object.freeze({
          id: floorSpec.id,
          kind: floorSpec.kind,
          repoRelativePath: floorSpec.defaultPath,
          appliesToPaths: Object.freeze([...floorSpec.appliesToPaths]),
          stages: Object.freeze([...floorSpec.stages]),
          baselineCommitSha: input.baselineCommitSha,
          enforcement: floorSpec.enforcement,
          lockedByProjectFloor: true,
        }),
      )
      continue
    }

    const isLockedCustomFloorSkill = lockedFloorSkillIds.has(item.id)
    if (isLockedCustomFloorSkill && item.enforcement !== 'enforced') {
      warnings.push({
        code: 'ORG_FLOOR_CLAMPED',
        message: `Repository attempted to downgrade L-Org locked floor Skill "${item.id}" to "${item.enforcement}"; clamped back to "enforced".`,
      })
    }

    skillsAndSpecs.push(
      Object.freeze({
        id: item.id,
        kind: item.kind,
        repoRelativePath: item.path,
        appliesToPaths: Object.freeze([...item.applies_to_paths]),
        stages: Object.freeze([...item.stages]),
        baselineCommitSha: input.baselineCommitSha,
        enforcement: isLockedCustomFloorSkill ? 'enforced' : item.enforcement,
        ...(isLockedCustomFloorSkill ? { lockedByProjectFloor: true } : {}),
      }),
    )
  }

  // Always inject project-level baseline floor Skills (e.g. Issue/PR precheck normalization) even if omitted in repo policy.yaml
  for (const floorSpec of floorSkillSpecs) {
    if (!lockedFloorSkillIds.has(floorSpec.id) || seenFloorSkillIds.has(floorSpec.id)) continue
    skillsAndSpecs.push(
      Object.freeze({
        id: floorSpec.id,
        kind: floorSpec.kind,
        repoRelativePath: floorSpec.defaultPath,
        appliesToPaths: Object.freeze([...floorSpec.appliesToPaths]),
        stages: Object.freeze([...floorSpec.stages]),
        baselineCommitSha: input.baselineCommitSha,
        enforcement: floorSpec.enforcement,
        lockedByProjectFloor: true,
      }),
    )
  }

  // Compile optional L-Repo 10-slot replacement declarations (clamping locked L-Org floor `client.precheck-skill`)
  const compiledSlotPlugins: Record<string, SlotPluginOverride> = {}
  const slots = { ...defaults?.business?.slot_plugins, ...repo.orchestration?.slot_plugins }
  for (const [rawSlotId, entry] of Object.entries(slots)) {
    if (!entry) continue
    const slotId = rawSlotId as WorkflowPluginSlotId
    const descriptor = WORKFLOW_PLUGIN_SLOT_REGISTRY[slotId]
    if (!descriptor) continue
    if (!descriptor.replaceableSlot || !descriptor.openEcosystemSlot) {
      warnings.push({
        code: 'ORG_FLOOR_CLAMPED',
        message: `Repository attempted to replace locked L-Org project floor slot "${slotId}" with "${entry.plugin_id}@${entry.version}"; clamped back to immutable project baseline.`,
      })
      continue
    }
    const writesTo = entry.writes_to?.map(w => Object.freeze({ subStoreId: w.sub_store_id, writeMode: w.write_mode }))
    assertSlotPluginAssets(slotId, entry.reads_from ?? [], writesTo ?? [])
    compiledSlotPlugins[slotId] = Object.freeze({
      slotId,
      pluginId: entry.plugin_id,
      version: entry.version,
      requiresWriteToken: false as const,
      ...(entry.reads_from ? { readsFrom: Object.freeze([...entry.reads_from]) } : {}),
      ...(writesTo ? { writesTo: Object.freeze(writesTo) } : {}),
    })
  }

  // 4. Verification domain merge
  const docOnlyExemptGlobs = Object.freeze([...pickWithProvenance<readonly string[]>(provenance, 'business.verification.doc_only_exempt_globs', {
    defaultVal: org.docOnlyExemptGlobs,
    orgVal: org.docOnlyExemptGlobs,
    repoVal: repo.verification?.doc_only_exempt_globs,
    panelVal: panelV2?.business?.verification?.doc_only_exempt_globs,
    sourceMode,
  })])
  const verificationRules: CompiledVerificationRule[] = (repo.verification?.rules ?? defaults?.business?.verification?.rules ?? []).map(rule =>
    Object.freeze({
      id: rule.id,
      targetBranches: Object.freeze([...rule.target_branches]),
      paths: Object.freeze([...rule.paths]),
      requiredCiJobs: Object.freeze([...rule.required_ci_jobs]),
      requiredHardwareLabels: Object.freeze([...rule.required_hardware_labels]),
      optionalCiJobs: Object.freeze([...rule.optional_ci_jobs]),
      retroactive: rule.retroactive ?? org.defaultRetroactiveForVerification,
    }),
  )

  // 5. Egress domain merge (with L-Org `lockedFloors.maxEgressMode` clamping)
  const scenarios = {} as Record<ScenarioId, EgressMode>
  for (const id of SCENARIO_IDS) {
    const rawMode = pickWithProvenance<EgressMode>(provenance, `service.egress.scenarios.${id}`, {
      defaultVal: org.defaultScenarioModes[id],
      orgVal: org.defaultService?.egress?.scenarios?.[id],
      repoVal: repo.egress?.scenarios?.[id],
      panelVal: panelV2?.service?.egress?.scenarios?.[id],
      sourceMode,
    })
    const { mode: clampedMode, clamped } = clampEgressMode(rawMode, org.lockedFloors?.maxEgressMode)
    if (clamped) {
      provenance[`service.egress.scenarios.${id}`] = 'l-org'
      warnings.push({
        code: 'LOCKED_FLOOR_CLAMPED',
        message: `Scenario "${id}" requested "${rawMode}" exceeding L-Org max_egress_mode="${org.lockedFloors?.maxEgressMode}"; clamped.`,
      })
    }
    scenarios[id] = clampedMode
  }

  const moduleFallbacks: Record<string, readonly string[]> = {}
  const mergedFallbackSource = {
    ...(sourceMode !== 'repo-strict' ? (panelV2?.service?.egress?.attention?.module_fallbacks ?? {}) : {}),
    ...org.defaultService?.egress?.moduleFallbacks,
    ...(repo.egress?.attention?.module_fallbacks ?? {}),
  }
  for (const [globKey, logins] of Object.entries(mergedFallbackSource)) {
    moduleFallbacks[globKey] = Object.freeze([...logins])
  }
  const maxPendingPerMaintainer = pickWithProvenance(provenance, 'service.egress.attention.max_pending_per_maintainer', {
    defaultVal: org.defaultMaxPendingPerMaintainer,
    orgVal: org.defaultService?.egress?.maxPendingPerMaintainer,
    repoVal: repo.egress?.attention?.max_pending_per_maintainer,
    panelVal: panelV2?.service?.egress?.attention?.max_pending_per_maintainer,
    sourceMode,
  })
  const batchDigestMinutes = pickWithProvenance(provenance, 'service.egress.attention.batch_digest_minutes', {
    defaultVal: org.defaultBatchDigestMinutes,
    orgVal: org.defaultBatchDigestMinutes,
    repoVal: repo.egress?.attention?.batch_digest_minutes,
    panelVal: panelV2?.service?.egress?.attention?.batch_digest_minutes,
    sourceMode,
  })
  const requireHumanApprovalForHighRisk = pickWithProvenance(provenance, 'service.egress.require_human_approval_for_high_risk', {
    defaultVal: DEFAULT_SERVICE_RULES_BASELINE.egress.requireHumanApprovalForHighRisk,
    orgVal: org.defaultService?.egress?.requireHumanApprovalForHighRisk,
    repoVal: repoV2.service?.egress?.require_human_approval_for_high_risk,
    panelVal: panelV2?.service?.egress?.require_human_approval_for_high_risk,
    sourceMode,
  })

  const compiledService: CompiledServiceRules = Object.freeze({
    rbac: Object.freeze({
      admins: Object.freeze(explicitAdmins),
      maintainers: Object.freeze(explicitMaintainers),
      trustedBots,
      ...(maintainersFileRefStr ? { maintainersFile: maintainersFileRefStr } : {}),
      ...(ownersFileRefStr ? { ownersFile: ownersFileRefStr } : {}),
      ownersFiles: Object.freeze([...ownersFiles]),
      strictCaseId,
      permissions: Object.freeze(compiledPermissions),
    }),
    ingress: compiledServiceIngress,
    egress: Object.freeze({
      maxEgressMode: org.lockedFloors?.maxEgressMode,
      scenarios: Object.freeze(scenarios),
      attention: Object.freeze({
        maxPendingPerMaintainer,
        batchDigestMinutes,
        moduleFallbacks: Object.freeze(moduleFallbacks),
      }),
      requireHumanApprovalForHighRisk,
    }),
  })

  // 6. Business Rules domain merge
  const moduleEnabled = (pluginId: string, field: string, values: Parameters<typeof pickWithProvenance<boolean>>[2]) => {
    const enabled = pickWithProvenance(provenance, field, {
      ...values,
      orgVal: values.orgVal ?? defaultPlugins[pluginId]?.enabled,
      repoVal: values.repoVal ?? requestedPlugins[pluginId]?.enabled,
    })
    const plugin = mergedPlugins[pluginId]
    if (plugin && !floorPlugins.has(pluginId) && plugin.enabled !== enabled) {
      mergedPlugins[pluginId] = Object.freeze({ ...plugin, enabled })
    }
    if (!floorPlugins.has(pluginId)) return enabled
    provenance[field] = 'l-org'
    if (!enabled) warnings.push({ code: 'ORG_FLOOR_CLAMPED', message: field + ' is locked on by ' + pluginId })
    return true
  }
  const bizDef = DEFAULT_BUSINESS_RULES_BASELINE
  const orgBiz = org.defaultBusiness
  const repoBiz = repoV2.business
  const panelBiz = panelV2?.business

  let requireCiForMerge = pickWithProvenance(provenance, 'business.workflow.require_ci_for_merge', {
    defaultVal: bizDef.workflow.requireCiForMerge,
    orgVal: orgBiz?.workflow?.requireCiForMerge,
    repoVal: repoBiz?.workflow?.require_ci_for_merge,
    panelVal: panelBiz?.workflow?.require_ci_for_merge,
    sourceMode,
  })
  if (org.lockedFloors?.requireCiForMerge && !requireCiForMerge) {
    requireCiForMerge = true
    provenance['business.workflow.require_ci_for_merge'] = 'l-org'
    warnings.push({
      code: 'LOCKED_FLOOR_CLAMPED',
      message: 'Repository attempted to disable business.workflow.require_ci_for_merge; clamped back to true by L-Org locked_floors.',
    })
  }

  const compiledBusiness: CompiledBusinessRules = Object.freeze({
    workflow: Object.freeze({
      roster: pickWithProvenance(provenance, 'business.workflow.roster', {
        defaultVal: bizDef.workflow.roster,
        orgVal: orgBiz?.workflow?.roster,
        repoVal: repoBiz?.workflow?.roster,
        panelVal: panelBiz?.workflow?.roster,
        sourceMode,
      }),
      prByPath: pickWithProvenance(provenance, 'business.workflow.pr_by_path', {
        defaultVal: bizDef.workflow.prByPath,
        orgVal: orgBiz?.workflow?.prByPath,
        repoVal: repoBiz?.workflow?.pr_by_path,
        panelVal: panelBiz?.workflow?.pr_by_path,
        sourceMode,
      }),
      fallbackToRoot: pickWithProvenance(provenance, 'business.workflow.fallback_to_root', {
        defaultVal: bizDef.workflow.fallbackToRoot,
        orgVal: orgBiz?.workflow?.fallbackToRoot,
        repoVal: repoBiz?.workflow?.fallback_to_root,
        panelVal: panelBiz?.workflow?.fallback_to_root,
        sourceMode,
      }),
      requireCiForMerge,
      maxAutoReviewers: pickWithProvenance(provenance, 'business.workflow.max_auto_reviewers', {
        defaultVal: bizDef.workflow.maxAutoReviewers,
        orgVal: orgBiz?.workflow?.maxAutoReviewers,
        repoVal: repoBiz?.workflow?.max_auto_reviewers,
        panelVal: panelBiz?.workflow?.max_auto_reviewers,
        sourceMode,
      }),
      assessmentRules: Object.freeze({
        enabled: pickWithProvenance(provenance, 'business.workflow.assessment_rules.enabled', {
          defaultVal: bizDef.workflow.assessmentRules.enabled,
          orgVal: orgBiz?.workflow?.assessmentRules?.enabled,
          repoVal: repoBiz?.workflow?.assessment_rules?.enabled,
          panelVal: panelBiz?.workflow?.assessment_rules?.enabled,
          sourceMode,
        }),
        minDescriptionLength: pickWithProvenance(provenance, 'business.workflow.assessment_rules.min_description_length', {
          defaultVal: bizDef.workflow.assessmentRules.minDescriptionLength,
          orgVal: orgBiz?.workflow?.assessmentRules?.minDescriptionLength,
          repoVal: repoBiz?.workflow?.assessment_rules?.min_description_length,
          panelVal: panelBiz?.workflow?.assessment_rules?.min_description_length,
          sourceMode,
        }),
        requireReproSteps: pickWithProvenance(provenance, 'business.workflow.assessment_rules.require_repro_steps', {
          defaultVal: bizDef.workflow.assessmentRules.requireReproSteps,
          orgVal: orgBiz?.workflow?.assessmentRules?.requireReproSteps,
          repoVal: repoBiz?.workflow?.assessment_rules?.require_repro_steps,
          panelVal: panelBiz?.workflow?.assessment_rules?.require_repro_steps,
          sourceMode,
        }),
        labelPrefix: pickWithProvenance(provenance, 'business.workflow.assessment_rules.label_prefix', {
          defaultVal: bizDef.workflow.assessmentRules.labelPrefix,
          orgVal: orgBiz?.workflow?.assessmentRules?.labelPrefix,
          repoVal: repoBiz?.workflow?.assessment_rules?.label_prefix,
          panelVal: panelBiz?.workflow?.assessment_rules?.label_prefix,
          sourceMode,
        }),
      }),
    }),
    review: Object.freeze({
      enabled: moduleEnabled('review', 'business.review.enabled', {
        defaultVal: bizDef.review.enabled,
        orgVal: orgBiz?.review?.enabled,
        repoVal: repoBiz?.review?.enabled,
        panelVal: panelBiz?.review?.enabled,
        sourceMode,
      }),
      roster: pickWithProvenance(provenance, 'business.review.roster', {
        defaultVal: bizDef.review.roster,
        orgVal: orgBiz?.review?.roster,
        repoVal: repoBiz?.review?.roster,
        panelVal: panelBiz?.review?.roster,
        sourceMode,
      }),
      autoReviewOnOpen: pickWithProvenance(provenance, 'business.review.auto_review_on_open', {
        defaultVal: bizDef.review.autoReviewOnOpen,
        orgVal: orgBiz?.review?.autoReviewOnOpen,
        repoVal: repoBiz?.review?.auto_review_on_open,
        panelVal: panelBiz?.review?.auto_review_on_open,
        sourceMode,
      }),
      incrementalReview: pickWithProvenance(provenance, 'business.review.incremental_review', {
        defaultVal: bizDef.review.incrementalReview,
        orgVal: orgBiz?.review?.incrementalReview,
        repoVal: repoBiz?.review?.incremental_review,
        panelVal: panelBiz?.review?.incremental_review,
        sourceMode,
      }),
      strictMode: pickWithProvenance(provenance, 'business.review.strict_mode', {
        defaultVal: bizDef.review.strictMode,
        orgVal: orgBiz?.review?.strictMode,
        repoVal: repoBiz?.review?.strict_mode,
        panelVal: panelBiz?.review?.strict_mode,
        sourceMode,
      }),
      maxFiles: pickWithProvenance(provenance, 'business.review.max_files', {
        defaultVal: bizDef.review.maxFiles,
        orgVal: orgBiz?.review?.maxFiles,
        repoVal: repoBiz?.review?.max_files,
        panelVal: panelBiz?.review?.max_files,
        sourceMode,
      }),
      ignoreGlobs: Object.freeze([...pickWithProvenance(provenance, 'business.review.ignore_globs', {
        defaultVal: bizDef.review.ignoreGlobs,
        orgVal: orgBiz?.review?.ignoreGlobs,
        repoVal: repoBiz?.review?.ignore_globs,
        panelVal: panelBiz?.review?.ignore_globs,
        sourceMode,
      })]),
      checklist: Object.freeze([...pickWithProvenance(provenance, 'business.review.checklist', {
        defaultVal: bizDef.review.checklist,
        orgVal: orgBiz?.review?.checklist,
        repoVal: repoBiz?.review?.checklist,
        panelVal: panelBiz?.review?.checklist,
        sourceMode,
      })]),
    }),
    dedup: Object.freeze({
      enabled: moduleEnabled('intake-dedup', 'business.dedup.enabled', {
        defaultVal: bizDef.dedup.enabled,
        orgVal: orgBiz?.dedup?.enabled,
        repoVal: repoBiz?.dedup?.enabled,
        panelVal: panelBiz?.dedup?.enabled,
        sourceMode,
      }),
      similarityThreshold: pickWithProvenance(provenance, 'business.dedup.similarity_threshold', {
        defaultVal: bizDef.dedup.similarityThreshold,
        orgVal: orgBiz?.dedup?.similarityThreshold,
        repoVal: repoBiz?.dedup?.similarity_threshold,
        panelVal: panelBiz?.dedup?.similarity_threshold,
        sourceMode,
      }),
      lookbackDays: pickWithProvenance(provenance, 'business.dedup.lookback_days', {
        defaultVal: bizDef.dedup.lookbackDays,
        orgVal: orgBiz?.dedup?.lookbackDays,
        repoVal: repoBiz?.dedup?.lookback_days,
        panelVal: panelBiz?.dedup?.lookback_days,
        sourceMode,
      }),
      maxCandidates: pickWithProvenance(provenance, 'business.dedup.max_candidates', {
        defaultVal: bizDef.dedup.maxCandidates,
        orgVal: orgBiz?.dedup?.maxCandidates,
        repoVal: repoBiz?.dedup?.max_candidates,
        panelVal: panelBiz?.dedup?.max_candidates,
        sourceMode,
      }),
      excludeLabels: Object.freeze([...pickWithProvenance(provenance, 'business.dedup.exclude_labels', {
        defaultVal: bizDef.dedup.excludeLabels,
        orgVal: orgBiz?.dedup?.excludeLabels,
        repoVal: repoBiz?.dedup?.exclude_labels,
        panelVal: panelBiz?.dedup?.exclude_labels,
        sourceMode,
      })]),
    }),
    issue: Object.freeze({
      check: Object.freeze({
        enabled: moduleEnabled('issue-check', 'business.issue.check.enabled', {
          defaultVal: bizDef.issue.check.enabled,
          orgVal: orgBiz?.issue?.check?.enabled,
          repoVal: repoBiz?.issue?.check?.enabled,
          panelVal: panelBiz?.issue?.check?.enabled,
          sourceMode,
        }),
        requiredSections: Object.freeze([...pickWithProvenance(provenance, 'business.issue.check.required_sections', {
          defaultVal: bizDef.issue.check.requiredSections,
          orgVal: orgBiz?.issue?.check?.requiredSections,
          repoVal: repoBiz?.issue?.check?.required_sections,
          panelVal: panelBiz?.issue?.check?.required_sections,
          sourceMode,
        })]),
        missingInfoLabel: pickWithProvenance(provenance, 'business.issue.check.missing_info_label', {
          defaultVal: bizDef.issue.check.missingInfoLabel,
          orgVal: orgBiz?.issue?.check?.missingInfoLabel,
          repoVal: repoBiz?.issue?.check?.missing_info_label,
          panelVal: panelBiz?.issue?.check?.missing_info_label,
          sourceMode,
        }),
        autoComment: pickWithProvenance(provenance, 'business.issue.check.auto_comment', {
          defaultVal: bizDef.issue.check.autoComment,
          orgVal: orgBiz?.issue?.check?.autoComment,
          repoVal: repoBiz?.issue?.check?.auto_comment,
          panelVal: panelBiz?.issue?.check?.auto_comment,
          sourceMode,
        }),
      }),
      autoResponder: Object.freeze({
        enabled: moduleEnabled('auto-responder', 'business.issue.auto_responder.enabled', {
          defaultVal: bizDef.issue.autoResponder.enabled,
          orgVal: orgBiz?.issue?.autoResponder?.enabled,
          repoVal: repoBiz?.issue?.auto_responder?.enabled,
          panelVal: panelBiz?.issue?.auto_responder?.enabled,
          sourceMode,
        }),
        verifyValidity: pickWithProvenance(provenance, 'business.issue.auto_responder.verify_validity', {
          defaultVal: bizDef.issue.autoResponder.verifyValidity,
          orgVal: orgBiz?.issue?.autoResponder?.verifyValidity,
          repoVal: repoBiz?.issue?.auto_responder?.verify_validity,
          panelVal: panelBiz?.issue?.auto_responder?.verify_validity,
          sourceMode,
        }),
        sourceAttribution: pickWithProvenance(provenance, 'business.issue.auto_responder.source_attribution', {
          defaultVal: bizDef.issue.autoResponder.sourceAttribution,
          orgVal: orgBiz?.issue?.autoResponder?.sourceAttribution,
          repoVal: repoBiz?.issue?.auto_responder?.source_attribution,
          panelVal: panelBiz?.issue?.auto_responder?.source_attribution,
          sourceMode,
        }),
        maxReferences: pickWithProvenance(provenance, 'business.issue.auto_responder.max_references', {
          defaultVal: bizDef.issue.autoResponder.maxReferences,
          orgVal: orgBiz?.issue?.autoResponder?.maxReferences,
          repoVal: repoBiz?.issue?.auto_responder?.max_references,
          panelVal: panelBiz?.issue?.auto_responder?.max_references,
          sourceMode,
        }),
        confidenceThreshold: pickWithProvenance(provenance, 'business.issue.auto_responder.confidence_threshold', {
          defaultVal: bizDef.issue.autoResponder.confidenceThreshold,
          orgVal: orgBiz?.issue?.autoResponder?.confidenceThreshold,
          repoVal: repoBiz?.issue?.auto_responder?.confidence_threshold,
          panelVal: panelBiz?.issue?.auto_responder?.confidence_threshold,
          sourceMode,
        }),
      }),
      triageLabel: Object.freeze({
        enabled: moduleEnabled('triage-label', 'business.issue.triage_label.enabled', {
          defaultVal: bizDef.issue.triageLabel.enabled,
          orgVal: orgBiz?.issue?.triageLabel?.enabled,
          repoVal: repoBiz?.issue?.triage_label?.enabled,
          panelVal: panelBiz?.issue?.triage_label?.enabled,
          sourceMode,
        }),
        roster: pickWithProvenance(provenance, 'business.issue.triage_label.roster', {
          defaultVal: bizDef.issue.triageLabel.roster,
          orgVal: orgBiz?.issue?.triageLabel?.roster,
          repoVal: repoBiz?.issue?.triage_label?.roster,
          panelVal: panelBiz?.issue?.triage_label?.roster,
          sourceMode,
        }),
        autoAssign: pickWithProvenance(provenance, 'business.issue.triage_label.auto_assign', {
          defaultVal: bizDef.issue.triageLabel.autoAssign,
          orgVal: orgBiz?.issue?.triageLabel?.autoAssign,
          repoVal: repoBiz?.issue?.triage_label?.auto_assign,
          panelVal: panelBiz?.issue?.triage_label?.auto_assign,
          sourceMode,
        }),
        labelRules: Object.freeze({
          ...(orgBiz?.issue?.triageLabel?.labelRules ?? {}),
          ...(sourceMode !== 'repo-strict' ? (panelBiz?.issue?.triage_label?.label_rules ?? {}) : {}),
          ...(repoBiz?.issue?.triage_label?.label_rules ?? {}),
        }),
        defaultLabels: Object.freeze([...pickWithProvenance(provenance, 'business.issue.triage_label.default_labels', {
          defaultVal: bizDef.issue.triageLabel.defaultLabels,
          orgVal: orgBiz?.issue?.triageLabel?.defaultLabels,
          repoVal: repoBiz?.issue?.triage_label?.default_labels,
          panelVal: panelBiz?.issue?.triage_label?.default_labels,
          sourceMode,
        })]),
      }),
    }),
    prCheck: Object.freeze({
      enabled: moduleEnabled('pr-check', 'business.pr_check.enabled', {
        defaultVal: bizDef.prCheck.enabled,
        orgVal: orgBiz?.prCheck?.enabled,
        repoVal: repoBiz?.pr_check?.enabled,
        panelVal: panelBiz?.pr_check?.enabled,
        sourceMode,
      }),
      conflictWarning: pickWithProvenance(provenance, 'business.pr_check.conflict_warning', {
        defaultVal: bizDef.prCheck.conflictWarning,
        orgVal: orgBiz?.prCheck?.conflictWarning,
        repoVal: repoBiz?.pr_check?.conflict_warning,
        panelVal: panelBiz?.pr_check?.conflict_warning,
        sourceMode,
      }),
      requireLinkedIssue: pickWithProvenance(provenance, 'business.pr_check.require_linked_issue', {
        defaultVal: bizDef.prCheck.requireLinkedIssue,
        orgVal: orgBiz?.prCheck?.requireLinkedIssue,
        repoVal: repoBiz?.pr_check?.require_linked_issue,
        panelVal: panelBiz?.pr_check?.require_linked_issue,
        sourceMode,
      }),
      maxDiffLines: pickWithProvenance(provenance, 'business.pr_check.max_diff_lines', {
        defaultVal: bizDef.prCheck.maxDiffLines,
        orgVal: orgBiz?.prCheck?.maxDiffLines,
        repoVal: repoBiz?.pr_check?.max_diff_lines,
        panelVal: panelBiz?.pr_check?.max_diff_lines,
        sourceMode,
      }),
      ...(pickWithProvenance(provenance, 'business.pr_check.allowed_title_pattern', {
        defaultVal: undefined as string | undefined,
        orgVal: orgBiz?.prCheck?.allowedTitlePattern,
        repoVal: repoBiz?.pr_check?.allowed_title_pattern,
        panelVal: panelBiz?.pr_check?.allowed_title_pattern,
        sourceMode,
      }) ? {
        allowedTitlePattern: pickWithProvenance(provenance, 'business.pr_check.allowed_title_pattern', {
          defaultVal: undefined as string | undefined,
          orgVal: orgBiz?.prCheck?.allowedTitlePattern,
          repoVal: repoBiz?.pr_check?.allowed_title_pattern,
          panelVal: panelBiz?.pr_check?.allowed_title_pattern,
          sourceMode,
        }),
      } : {}),
      roster: pickWithProvenance(provenance, 'business.pr_check.roster', {
        defaultVal: bizDef.prCheck.roster,
        orgVal: orgBiz?.prCheck?.roster,
        repoVal: repoBiz?.pr_check?.roster,
        panelVal: panelBiz?.pr_check?.roster,
        sourceMode,
      }),
    }),
    verification: Object.freeze({
      docOnlyExemptGlobs,
      rules: Object.freeze(verificationRules),
    }),
    ciDoctor: Object.freeze({
      enabled: moduleEnabled('ci-doctor', 'business.ci_doctor.enabled', {
        defaultVal: bizDef.ciDoctor.enabled,
        orgVal: orgBiz?.ciDoctor?.enabled,
        repoVal: repoBiz?.ci_doctor?.enabled,
        panelVal: panelBiz?.ci_doctor?.enabled,
        sourceMode,
      }),
      autoDiagnoseFailures: pickWithProvenance(provenance, 'business.ci_doctor.auto_diagnose_failures', {
        defaultVal: bizDef.ciDoctor.autoDiagnoseFailures,
        orgVal: orgBiz?.ciDoctor?.autoDiagnoseFailures,
        repoVal: repoBiz?.ci_doctor?.auto_diagnose_failures,
        panelVal: panelBiz?.ci_doctor?.auto_diagnose_failures,
        sourceMode,
      }),
      maxLogLines: pickWithProvenance(provenance, 'business.ci_doctor.max_log_lines', {
        defaultVal: bizDef.ciDoctor.maxLogLines,
        orgVal: orgBiz?.ciDoctor?.maxLogLines,
        repoVal: repoBiz?.ci_doctor?.max_log_lines,
        panelVal: panelBiz?.ci_doctor?.max_log_lines,
        sourceMode,
      }),
      ignoreJobs: Object.freeze([...pickWithProvenance(provenance, 'business.ci_doctor.ignore_jobs', {
        defaultVal: bizDef.ciDoctor.ignoreJobs,
        orgVal: orgBiz?.ciDoctor?.ignoreJobs,
        repoVal: repoBiz?.ci_doctor?.ignore_jobs,
        panelVal: panelBiz?.ci_doctor?.ignore_jobs,
        sourceMode,
      })]),
    }),
    stale: Object.freeze({
      enabled: moduleEnabled('stale', 'business.stale.enabled', {
        defaultVal: bizDef.stale.enabled,
        orgVal: orgBiz?.stale?.enabled,
        repoVal: repoBiz?.stale?.enabled,
        panelVal: panelBiz?.stale?.enabled,
        sourceMode,
      }),
      daysBeforeStale: pickWithProvenance(provenance, 'business.stale.days_before_stale', {
        defaultVal: bizDef.stale.daysBeforeStale,
        orgVal: orgBiz?.stale?.daysBeforeStale,
        repoVal: repoBiz?.stale?.days_before_stale,
        panelVal: panelBiz?.stale?.days_before_stale,
        sourceMode,
      }),
      daysBeforeClose: pickWithProvenance(provenance, 'business.stale.days_before_close', {
        defaultVal: bizDef.stale.daysBeforeClose,
        orgVal: orgBiz?.stale?.daysBeforeClose,
        repoVal: repoBiz?.stale?.days_before_close,
        panelVal: panelBiz?.stale?.days_before_close,
        sourceMode,
      }),
      staleLabel: pickWithProvenance(provenance, 'business.stale.stale_label', {
        defaultVal: bizDef.stale.staleLabel,
        orgVal: orgBiz?.stale?.staleLabel,
        repoVal: repoBiz?.stale?.stale_label,
        panelVal: panelBiz?.stale?.stale_label,
        sourceMode,
      }),
      exemptLabels: Object.freeze([...pickWithProvenance(provenance, 'business.stale.exempt_labels', {
        defaultVal: bizDef.stale.exemptLabels,
        orgVal: orgBiz?.stale?.exemptLabels,
        repoVal: repoBiz?.stale?.exempt_labels,
        panelVal: panelBiz?.stale?.exempt_labels,
        sourceMode,
      })]),
      exemptMilestones: Object.freeze([...pickWithProvenance(provenance, 'business.stale.exempt_milestones', {
        defaultVal: bizDef.stale.exemptMilestones,
        orgVal: orgBiz?.stale?.exemptMilestones,
        repoVal: repoBiz?.stale?.exempt_milestones,
        panelVal: panelBiz?.stale?.exempt_milestones,
        sourceMode,
      })]),
      closePr: pickWithProvenance(provenance, 'business.stale.close_pr', {
        defaultVal: bizDef.stale.closePr,
        orgVal: orgBiz?.stale?.closePr,
        repoVal: repoBiz?.stale?.close_pr,
        panelVal: panelBiz?.stale?.close_pr,
        sourceMode,
      }),
    }),
    assets: Object.freeze(skillsAndSpecs),
  })

  // Keep the legacy projection deterministic even when YAML omitted a built-in or requested a clamped value.
  const projectPlugin = (id: string, enabled: boolean, config: Record<string, unknown> = {}) => {
    mergedPlugins[id] = Object.freeze({ enabled, config: Object.freeze({ ...mergedPlugins[id]?.config, ...config }) })
  }
  const { review, dedup, issue, prCheck, stale, ciDoctor } = compiledBusiness
  projectPlugin('intake-guard', compiledGuard.enabled, { burst_limit_per_10m: compiledGuard.burstLimitPer10m, trust_roster: compiledGuard.trustRoster })
  projectPlugin('intake-dedup', dedup.enabled, { similarity_threshold: dedup.similarityThreshold })
  projectPlugin('issue-check', issue.check.enabled)
  projectPlugin('auto-responder', issue.autoResponder.enabled, { verify_validity: issue.autoResponder.verifyValidity, source_attribution: issue.autoResponder.sourceAttribution })
  projectPlugin('triage-label', issue.triageLabel.enabled, { roster: issue.triageLabel.roster })
  projectPlugin('pr-check', prCheck.enabled, { conflict_warning: prCheck.conflictWarning })
  projectPlugin('ci-doctor', ciDoctor.enabled)
  projectPlugin('stale', stale.enabled, { days_before_stale: stale.daysBeforeStale, days_before_close: stale.daysBeforeClose })
  projectPlugin('review', review.enabled, { roster: review.roster })

  // Compute domain-partitioned PolicySnapshot (both v1 4-domain and v2 6-domain)
  const structuralAssets = skillsAndSpecs.map(({ baselineCommitSha: _sha, ...structural }) => structural)
  const snapshot = computePolicySnapshot({
    repoKey: input.repoKey,
    targetBranch: input.targetBranch,
    baselineCommitSha: input.baselineCommitSha,
    sourceMode,
    compiledAt,
    payloads: {
      admission: {
        ownersFiles,
        ownersMap,
        trustedBots,
        candidateCommitters: mergedCandidates,
        ...(rosterCfg ? { communityRoster: rosterCfg } : {}),
        ...(resolvedSigRoster ? { sigRoster: resolvedSigRoster } : {}),
      },
      orchestration: {
        floorPlugins,
        plugins: mergedPlugins,
        skillsAndSpecs: structuralAssets,
        ...(Object.keys(compiledSlotPlugins).length ? { slotPlugins: compiledSlotPlugins } : {}),
      },
      verification: {
        docOnlyExemptGlobs,
        rules: verificationRules,
      },
      egress: {
        scenarios,
        attention: {
          maxPendingPerMaintainer,
          batchDigestMinutes,
          moduleFallbacks,
        },
      },
    },
    payloadsV2: {
      serviceRbac: {
        rbac: compiledService.rbac,
        ownersMap,
        candidateCommitters: mergedCandidates,
        ...(rosterCfg ? { communityRoster: rosterCfg } : {}),
        ...(resolvedSigRoster ? { sigRoster: resolvedSigRoster } : {}),
      },
      serviceIngress: compiledService.ingress,
      serviceEgress: compiledService.egress,
      businessWorkflow: compiledBusiness.workflow,
      businessGovernance: {
        plugins: mergedPlugins, slotPlugins: compiledSlotPlugins,
        review: compiledBusiness.review,
        dedup: compiledBusiness.dedup,
        issue: compiledBusiness.issue,
        prCheck: compiledBusiness.prCheck,
        ciDoctor: compiledBusiness.ciDoctor,
        stale: compiledBusiness.stale,
        assets: structuralAssets,
      },
      businessVerification: compiledBusiness.verification,
    },
  })

  const compiled: CompiledPolicy = Object.freeze({
    snapshot,
    admission: Object.freeze({
      ownersFiles: Object.freeze([...ownersFiles]),
      ownersMap,
      trustedBots,
      candidateCommitters: Object.freeze(mergedCandidates),
      ...(rosterCfg ? { communityRoster: rosterCfg } : {}),
      ...(resolvedSigRoster ? { sigRoster: resolvedSigRoster } : {}),
    }),
    orchestration: Object.freeze({
      floorPlugins,
      plugins: Object.freeze(mergedPlugins),
      skillsAndSpecs: Object.freeze(skillsAndSpecs),
      ...(Object.keys(compiledSlotPlugins).length > 0 ? { slotPlugins: Object.freeze(compiledSlotPlugins) } : {}),
    }),
    verification: Object.freeze({
      docOnlyExemptGlobs,
      rules: Object.freeze(verificationRules),
    }),
    egress: Object.freeze({
      maxEgressMode: org.lockedFloors?.maxEgressMode,
      scenarios: Object.freeze(scenarios),
      attention: Object.freeze({
        maxPendingPerMaintainer,
        batchDigestMinutes,
        moduleFallbacks: Object.freeze(moduleFallbacks),
      }),
    }),
    service: compiledService,
    business: compiledBusiness,
    modules: Object.freeze(parsedModules),
    provenance: Object.freeze(provenance),
    warnings: Object.freeze(warnings),
  })

  // Enforce L-Sys structural invariants before returning
  assertLSysCompiledPolicy(compiled)
  return compiled
}

/**
 * Fail-Safe Policy Compiler with per-repository Last-Known-Good (LKG) snapshot retention.
 * Never fails open when a newly committed `policy.yaml` contains syntax/schema errors or an untrusted SIG roster:
 * - Retains previous valid `CompiledPolicy` if one exists for `repoKey`;
 * - Otherwise falls back cleanly to pure `L-Sys + L-Org` safe baseline (`shadow` egress) without crashing on bad `sigRosterBundle`.
 */
export class SafePolicyCompiler {
  private readonly lkgByRepo = new Map<string, CompiledPolicy>()
  private readonly orgBaseline: LOrgBaseline

  constructor(orgBaseline: LOrgBaseline = DEFAULT_L_ORG_BASELINE) {
    this.orgBaseline = orgBaseline
  }

  compileFromYaml(params: {
    readonly validateCompiled?: (compiled: CompiledPolicy) => void
    readonly repoKey: string
    readonly targetBranch: string
    readonly baselineCommitSha: string
    readonly yamlText?: string | undefined
    readonly panelOverlay?: PolicyV2Input | undefined
    readonly ownersFilesContent?: ReadonlyMap<string, string> | Readonly<Record<string, string>>
    readonly externalRosterFilesContent?: ReadonlyMap<string, string> | Readonly<Record<string, string>>
    readonly sigRosterBundle?: SigRosterBundle
    readonly sourceMode?: PolicySourceMode
    readonly compiledAt?: string
  }): { readonly policy: CompiledPolicy; readonly usedFallback: boolean; readonly error?: Error } {
    try {
      const parsedRepo = params.yamlText !== undefined ? parsePolicyYaml(params.yamlText) : undefined
      const compiled = compilePolicy({
        repoKey: params.repoKey,
        targetBranch: params.targetBranch,
        baselineCommitSha: params.baselineCommitSha,
        sourceMode: params.sourceMode,
        compiledAt: params.compiledAt,
        repoPolicy: parsedRepo,
        panelOverlay: params.panelOverlay,
        ownersFilesContent: params.ownersFilesContent,
        externalRosterFilesContent: params.externalRosterFilesContent,
        sigRosterBundle: params.sigRosterBundle,
        orgBaseline: this.orgBaseline,
      })
      params.validateCompiled?.(compiled)
      this.lkgByRepo.set(params.repoKey, compiled)
      return { policy: compiled, usedFallback: false }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      const fallbackWarning: PolicyCompileWarning = {
        code: 'LKG_FALLBACK_ON_INVALID_CONFIG',
        message: `Rejected invalid policy.yaml at ${params.repoKey}@${params.baselineCommitSha}: ${error.message}`,
      }
      const existingLkg = this.lkgByRepo.get(params.repoKey)
      if (existingLkg) {
        const withWarning: CompiledPolicy = Object.freeze({
          ...existingLkg,
          warnings: Object.freeze([...existingLkg.warnings, fallbackWarning]),
        })
        return { policy: withWarning, usedFallback: true, error }
      }

      // First load corrupted -> fall back to pure L-Sys + L-Org baseline.
      // Safely isolate `sigRosterBundle`: only keep it if it passes L-Org whitelist, otherwise omit it so fallback never crashes!
      let safeSigRoster: SigRosterBundle | undefined = params.sigRosterBundle
      if (safeSigRoster) {
        const allowedLower = new Set(this.orgBaseline.allowedRosterRepos.map(r => r.toLowerCase()))
        if (
          !allowedLower.has(safeSigRoster.sourceRepo.toLowerCase())
          || safeSigRoster.sourceRepo.toLowerCase() !== this.orgBaseline.defaultRosterConfig.repo.toLowerCase()
        ) {
          safeSigRoster = undefined
        }
      }

      const safeDefault = compilePolicy({
        repoKey: params.repoKey,
        targetBranch: params.targetBranch,
        baselineCommitSha: params.baselineCommitSha,
        sourceMode: params.sourceMode,
        compiledAt: params.compiledAt,
        repoPolicy: undefined,
        ownersFilesContent: params.ownersFilesContent,
        sigRosterBundle: safeSigRoster,
        orgBaseline: this.orgBaseline,
      })
      const withWarning: CompiledPolicy = Object.freeze({
        ...safeDefault,
        warnings: Object.freeze([...safeDefault.warnings, fallbackWarning]),
      })
      return { policy: withWarning, usedFallback: true, error }
    }
  }

  seedLastKnownGood(repoKey: string, compiled: CompiledPolicy): void {
    this.lkgByRepo.set(repoKey, compiled)
  }

  getLastKnownGood(repoKey: string): CompiledPolicy | undefined {
    return this.lkgByRepo.get(repoKey)
  }
}
