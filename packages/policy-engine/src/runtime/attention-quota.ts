/**
 * Maintainer Attention Quota & Fallback Owner Escalation Router.
 * Protects maintainers from notification storms by capping concurrent pending requests
 * (`maxPendingPerMaintainer`) and automatically escalating to `moduleFallbacks` (and `"*"` catch-all).
 */
import { matchGlob, matchesAnyGlob } from '../compiler/glob.ts'
import { resolveOwnersForPaths } from '../compiler/owners.ts'
import { isCandidateCommitterActive } from '../compiler/sig-roster.ts'
import type { CompiledPolicy } from '../types/index.ts'

export interface AttentionRouteInput {
  readonly compiled: CompiledPolicy
  readonly primaryCandidates?: readonly string[]
  readonly changedPaths?: readonly string[]
  readonly modulePathHint?: string
  readonly pendingCounts: Readonly<Record<string, number>>
  readonly authorizedRepoCollaborators?: ReadonlySet<string>
  readonly nowIso?: string
}

export interface AttentionRouteResult {
  readonly routedMaintainers: readonly string[]
  /** Active probationary candidate committers paired as non-binding co-reviewers alongside `routedMaintainers`. */
  readonly coReviewers: readonly string[]
  readonly usedFallback: boolean
  readonly missingOwnersMapping: boolean
  readonly skippedUnauthorizedFallbacks: readonly string[]
}

export function routeMaintainersWithQuota(input: AttentionRouteInput): AttentionRouteResult {
  const probePaths = input.changedPaths && input.changedPaths.length > 0
    ? input.changedPaths
    : input.modulePathHint
      ? [input.modulePathHint]
      : []

  const ownersResolution = resolveOwnersForPaths(probePaths, input.compiled.admission.ownersMap)
  const primaries = input.primaryCandidates && input.primaryCandidates.length > 0
    ? [...input.primaryCandidates]
    : [...ownersResolution.owners]

  const missingOwnersMapping = primaries.length === 0 && !ownersResolution.allCoveredByOwnersFile

  // Collect matching module_fallbacks (specific globs sorted longest-first, followed by universal "*")
  const fallbacksConfig = input.compiled.egress.attention.moduleFallbacks
  const specificGlobs = Object.keys(fallbacksConfig)
    .filter(pattern => pattern !== '*')
    .sort((a, b) => b.length - a.length)

  const matchedFallbackLogins: string[] = []
  for (const pattern of specificGlobs) {
    const matches = probePaths.length > 0 && probePaths.some(p => matchGlob(pattern, p))
    if (matches) {
      matchedFallbackLogins.push(...(fallbacksConfig[pattern] ?? []))
    }
  }
  if (fallbacksConfig['*']) {
    matchedFallbackLogins.push(...fallbacksConfig['*'])
  }

  const authorizedLower = input.authorizedRepoCollaborators
    ? new Set([...input.authorizedRepoCollaborators].map(login => login.toLowerCase()))
    : undefined

  const skippedUnauthorizedFallbacks: string[] = []
  const validFallbacks = matchedFallbackLogins.filter(login => {
    if (!authorizedLower) return true
    const ok = authorizedLower.has(login.toLowerCase())
    if (!ok) skippedUnauthorizedFallbacks.push(login)
    return ok
  })

  const maxPending = input.compiled.egress.attention.maxPendingPerMaintainer
  const getPending = (login: string): number => {
    if (login in input.pendingCounts) return input.pendingCounts[login] ?? 0
    const foundKey = Object.keys(input.pendingCounts).find(k => k.toLowerCase() === login.toLowerCase())
    return foundKey ? (input.pendingCounts[foundKey] ?? 0) : 0
  }

  // Identify active probationary candidate committers:
  // 1) They MUST NEVER serve as standalone binding primary or fallback reviewers;
  // 2) When `probePaths` match their observation `paths` and a binding reviewer is assigned, pair them as `coReviewers`.
  const strictCase = input.compiled.admission.sigRoster?.strictCaseGitcodeId ?? true
  const allCandidateRecords = input.compiled.admission.candidateCommitters
  const isProbationaryOnly = (login: string): boolean =>
    allCandidateRecords.some(c =>
      (strictCase ? c.gitcodeId === login : c.gitcodeId.toLowerCase() === login.toLowerCase()),
    )

  const matchingActiveCandidates = allCandidateRecords.filter(cand => {
    if (!isCandidateCommitterActive(cand, input.nowIso)) return false
    if (getPending(cand.gitcodeId) >= maxPending) return false
    if (probePaths.length === 0) return cand.paths.includes('**') || cand.paths.includes('*')
    return probePaths.some(p => matchesAnyGlob(cand.paths, p))
  })
  const preferredMentorsLower = new Set(matchingActiveCandidates.map(c => c.mentor.toLowerCase()))

  const seen = new Set<string>()
  const primaryAvailable: string[] = []
  let anyPrimaryOverloaded = false

  for (const candidate of primaries) {
    if (isProbationaryOnly(candidate)) continue
    const key = candidate.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (authorizedLower && !authorizedLower.has(key)) continue
    if (getPending(candidate) < maxPending) {
      primaryAvailable.push(candidate)
    } else {
      anyPrimaryOverloaded = true
    }
  }

  const resolvePairedCoReviewers = (bindingReviewers: readonly string[]): readonly string[] => {
    if (bindingReviewers.length === 0 || matchingActiveCandidates.length === 0) {
      return Object.freeze([])
    }
    const bindingLower = new Set(bindingReviewers.map(r => r.toLowerCase()))
    const coList = matchingActiveCandidates
      .map(c => c.gitcodeId)
      .filter(id => !bindingLower.has(id.toLowerCase()))
    return Object.freeze([...new Set(coList)])
  }

  if (primaryAvailable.length > 0) {
    // Sort matched mentors to the front of primaryAvailable so mentor & candidate co-review together
    primaryAvailable.sort((a, b) => {
      const aMentor = preferredMentorsLower.has(a.toLowerCase()) ? 0 : 1
      const bMentor = preferredMentorsLower.has(b.toLowerCase()) ? 0 : 1
      return aMentor - bMentor
    })
    return {
      routedMaintainers: Object.freeze(primaryAvailable),
      coReviewers: resolvePairedCoReviewers(primaryAvailable),
      usedFallback: false,
      missingOwnersMapping,
      skippedUnauthorizedFallbacks: Object.freeze(skippedUnauthorizedFallbacks),
    }
  }

  // Primary maintainers either absent or all at capacity -> escalate to first under-quota formal fallback (never a candidate!)
  const orderedFallbacks = [...validFallbacks].sort((a, b) => {
    const aMentor = preferredMentorsLower.has(a.toLowerCase()) ? 0 : 1
    const bMentor = preferredMentorsLower.has(b.toLowerCase()) ? 0 : 1
    return aMentor - bMentor
  })
  for (const fb of orderedFallbacks) {
    if (isProbationaryOnly(fb)) continue
    const key = fb.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (getPending(fb) < maxPending) {
      const binding = Object.freeze([fb])
      return {
        routedMaintainers: binding,
        coReviewers: resolvePairedCoReviewers(binding),
        usedFallback: anyPrimaryOverloaded || primaries.length === 0,
        missingOwnersMapping,
        skippedUnauthorizedFallbacks: Object.freeze(skippedUnauthorizedFallbacks),
      }
    }
  }

  // All primaries and fallbacks are at capacity -> hold without spamming (and never fall back to a solo candidate!)
  return {
    routedMaintainers: Object.freeze([]),
    coReviewers: Object.freeze([]),
    usedFallback: false,
    missingOwnersMapping,
    skippedUnauthorizedFallbacks: Object.freeze(skippedUnauthorizedFallbacks),
  }
}
