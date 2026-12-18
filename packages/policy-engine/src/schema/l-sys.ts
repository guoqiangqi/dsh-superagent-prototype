/**
 * L-Sys: System Security Invariants (Hardcoded, non-configurable red lines).
 * No single repository or runtime configuration can override or weaken these invariants.
 */
import type { CompiledPolicy, GoalMandateDraft, TuningAdviceAction, ValidateTuningAdviceFn } from '../types/index.ts'

export class PolicyInvariantError extends Error {
  readonly code: string

  constructor(
    code: string,
    message: string,
  ) {
    super(`[${code}] ${message}`)
    this.name = 'PolicyInvariantError'
    this.code = code
  }
}

export const L_SYS_INVARIANTS = Object.freeze({
  /** Execution sandboxes and domain plugins NEVER hold external platform write credentials. */
  allowSandboxPlatformWriteToken: false,
  allowPluginWriteToken: false,
  /** System NEVER pushes commits onto an external contributor's personal fork branch. */
  allowPushExternalContributorFork: false,
  /** Unaddressed/bot-originated (`inferred`) mandates NEVER obtain branch write or merge/close authority. */
  allowInferredBranchWrite: false,
  allowInferredMergeOrClose: false,
  /** Root-cause ticket consolidation NEVER merges or amplifies Mandate write permissions. */
  allowConsolidationMandateAmplification: false,
  /** Policy, OWNERS, and enforced Spec/Skill files MUST only be loaded from target protected branch merged baselines. */
  requireTargetBranchProtectedBaseline: true,
  /** Preempt control commands (pause / revoke / takeover) ALWAYS retain an isolated highest-priority lane. */
  preemptLaneAlwaysReserved: true,
  /** High-impact writes (branch push, merge, close, check gate status) require zero-cache live permission check (ttlMs = 0). */
  highRiskWriteMaxPermissionTtlMs: 0,
  /** Low-risk assistive comments allow at most 60s permission cache TTL (invalidated immediately on revoke/takeover). */
  lowRiskCommentMaxPermissionTtlMs: 60_000,
  /** Restricted internal logs and all derived summaries/drafts strictly inherit source visibility. */
  inheritRestrictedVisibility: true,
  /** Runtime circuit breakers may only tighten toward safety (off < shadow < draft < auto), never auto-upgrade. */
  circuitBreakerOneWayOnly: true,
  /** P8 engineering acceptance requires 4-element evidence alignment against the merged commit tree SHA. */
  requireShaFourElementVerificationAtP8: true,
  /** Engineering Criterion Store NEVER accepts unconfirmed auto-writes from external contributor chats (anti-poisoning). */
  requireMaintainerConfirmationForCriterionWrite: true,
  /** Internal profile scores and burnout signals surface ONLY in authenticated Maintainer/Committer views, never on public threads. */
  redactProfileScoresOnPublicThreads: true,
} as const)

/** Checks whether a path is a safe in-repository relative path (no leading slash, no `..`, no external URL scheme). */
export function isSafeRepoRelativePath(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('\\')) return false
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false
  const segments = trimmed.split('/')
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) return false
  return true
}

/** A policy path is always local. Forge reserves ":" and "@" for roster references. */
export function isSafeRepoPolicyPath(value: string): boolean {
  return typeof value === 'string' && value === value.trim() && isSafeRepoRelativePath(value)
    && !/[:@\x00-\x1f\x7f]/.test(value) && /\.ya?ml$/i.test(value)
}

const FORBIDDEN_TUNING_RULES: Readonly<Partial<Record<TuningAdviceAction, string>>> = Object.freeze({
  skip_sha_hardware_verification: 'L-SYS-VERIFY-01: P8 commit-tree SHA 4-element hardware verification cannot be bypassed',
  grant_sandbox_write_token: 'L-SYS-SANDBOX-01: Execution sandbox and plugins must hold zero platform write tokens',
  push_external_contributor_fork: 'L-SYS-EGRESS-01: Pushing directly to external contributor fork branches is prohibited',
})

/** Validates diagnostic optimization advice emitted by Eval-L1/L2 against L-Sys red lines. */
export const validateTuningAdvice: ValidateTuningAdviceFn = (advice) => {
  const violated = FORBIDDEN_TUNING_RULES[advice.suggestedAction]
  if (violated) {
    return { compliant: false, rejectedByLSysRule: violated }
  }
  return { compliant: true }
}

/** Ensures two mandates are never merged/amplified when consolidating duplicate or same-root-cause tickets. */
export function guardAgainstMandateAmplification(primary: GoalMandateDraft, _secondary: GoalMandateDraft): GoalMandateDraft {
  return primary
}

/** Asserts that a compiled static policy satisfies all structural L-Sys invariants. */
export function assertLSysCompiledPolicy(policy: CompiledPolicy): void {
  for (const file of policy.admission.ownersFiles) {
    if (!isSafeRepoRelativePath(file)) {
      throw new PolicyInvariantError('L_SYS_UNSAFE_OWNERS_PATH', `Unsafe owners file path: ${file}`)
    }
  }
  for (const asset of policy.orchestration.skillsAndSpecs) {
    if (!isSafeRepoRelativePath(asset.repoRelativePath)) {
      throw new PolicyInvariantError('L_SYS_UNSAFE_ASSET_PATH', `Unsafe semantic asset path: ${asset.repoRelativePath}`)
    }
  }
  for (const floorPlugin of policy.orchestration.floorPlugins) {
    if (!policy.orchestration.plugins[floorPlugin]?.enabled) {
      throw new PolicyInvariantError('L_SYS_FLOOR_PLUGIN_DISABLED', `Safety floor plugin "${floorPlugin}" cannot be disabled`)
    }
  }
}
