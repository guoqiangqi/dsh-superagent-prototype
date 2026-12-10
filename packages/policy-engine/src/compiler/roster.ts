/**
 * Unified Roster Path Parser & Reviewer/Maintainer Router (`UnifiedRosterResolver`).
 * Unifies:
 *  1. Local in-repo `OWNERS` / `MAINTAINERS` (including `## Modules` pipe entries)
 *  2. Cross-repo single-file references (`owner/repo:path[@ref]`) constrained by `L-Org.allowedRosterRepos`
 *  3. Centralized community SIG rosters (`cann/community` `CANN/sigs/*\/sig-info.yaml`)
 */
import { PolicyInvariantError, isSafeRepoRelativePath } from '../schema/l-sys.ts'
import type {
  CompiledPolicy,
  ParsedModuleEntry,
  RosterPreference,
  RosterResolutionInput,
  RosterResolutionResult,
} from '../types/index.ts'
import { matchesAnyGlob } from './glob.ts'
import { resolveOwnersForPaths } from './owners.ts'
import { isCandidateCommitterActive } from './sig-roster.ts'

export interface ParsedRosterPathRef {
  readonly raw: string
  readonly isExternal: boolean
  readonly repo?: string
  readonly path: string
  readonly ref?: string
}

/**
 * Parses either a local relative path (`MAINTAINERS`, `.github/OWNERS`)
 * or a cross-repo path (`owner/repo:path/to/MAINTAINERS[@ref]`).
 */
export function parseRosterPathRef(raw: string): ParsedRosterPathRef | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return undefined

  const colonIdx = trimmed.indexOf(':')
  if (colonIdx === -1) {
    if (!isSafeRepoRelativePath(trimmed)) return undefined
    return Object.freeze({
      raw: trimmed,
      isExternal: false,
      path: trimmed,
    })
  }

  const repo = trimmed.slice(0, colonIdx).trim()
  const rest = trimmed.slice(colonIdx + 1).trim()
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return undefined

  const atIdx = rest.lastIndexOf('@')
  const filePath = (atIdx === -1 ? rest : rest.slice(0, atIdx)).trim()
  const ref = atIdx === -1 ? undefined : rest.slice(atIdx + 1).trim()

  if (!isSafeRepoRelativePath(filePath)) return undefined
  if (ref !== undefined) {
    if (!/^[A-Za-z0-9._/-]{1,120}$/.test(ref) || ref.includes('..') || ref.startsWith('/')) {
      return undefined
    }
  }

  return Object.freeze({
    raw: trimmed,
    isExternal: true,
    repo,
    path: filePath,
    ...(ref ? { ref } : {}),
  })
}

/** Enforces L-Org `allowedRosterRepos` whitelist against cross-repo roster references (SSRF/injection guard). */
export function assertAllowedExternalRosterRef(
  parsed: ParsedRosterPathRef,
  allowedRosterRepos: readonly string[],
): void {
  if (!parsed.isExternal || !parsed.repo) return
  const allowedLower = new Set(allowedRosterRepos.map(r => r.toLowerCase()))
  if (!allowedLower.has(parsed.repo.toLowerCase())) {
    throw new PolicyInvariantError(
      'L_SYS_UNTRUSTED_ROSTER_REPO',
      `External roster repo "${parsed.repo}" in "${parsed.raw}" is not in L-Org allowedRosterRepos (${allowedRosterRepos.join(', ')})`,
    )
  }
}

function uniqueExcludingAuthor(
  logins: readonly string[],
  authorLogin: string | undefined,
  strictCase: boolean,
): string[] {
  const seen = new Set<string>()
  const authorKey = authorLogin ? (strictCase ? authorLogin.trim() : authorLogin.trim().toLowerCase()) : undefined
  const out: string[] = []
  for (const login of logins) {
    const trimmed = login.trim()
    if (!trimmed) continue
    const key = strictCase ? trimmed : trimmed.toLowerCase()
    if (authorKey && key === authorKey) continue
    if (!seen.has(key)) {
      seen.add(key)
      out.push(trimmed)
    }
  }
  return out
}

function moduleMatchesPreference(mod: ParsedModuleEntry, preference: RosterPreference): boolean {
  if (preference === 'none') return false
  if (preference === 'either') return true
  if (preference === 'maintainers') return mod.source === 'maintainers' || mod.source === 'sig_roster'
  return mod.source === 'owners' || mod.source === 'sig_roster'
}

function sortByAttentionLoad(
  candidates: readonly string[],
  pendingCounts: Readonly<Record<string, number>> | undefined,
  maxPending: number,
): string[] {
  if (!pendingCounts) return [...candidates]
  const underQuota: string[] = []
  const overQuota: string[] = []
  for (const c of candidates) {
    const load = pendingCounts[c] ?? pendingCounts[c.toLowerCase()] ?? 0
    if (load < maxPending) {
      underQuota.push(c)
    } else {
      overQuota.push(c)
    }
  }
  underQuota.sort((a, b) => (pendingCounts[a] ?? 0) - (pendingCounts[b] ?? 0))
  overQuota.sort((a, b) => (pendingCounts[a] ?? 0) - (pendingCounts[b] ?? 0))
  return [...underQuota, ...overQuota]
}

function selectActiveCoReviewers(
  compiled: CompiledPolicy,
  changedPaths: readonly string[],
  authorLogin: string | undefined,
  strictCase: boolean,
): readonly string[] {
  const active: string[] = []
  for (const cand of compiled.admission.candidateCommitters) {
    if (!isCandidateCommitterActive(cand)) continue
    if (changedPaths.length > 0 && !changedPaths.some(p => matchesAnyGlob(cand.paths, p))) {
      continue
    }
    active.push(cand.gitcodeId)
  }
  return Object.freeze(uniqueExcludingAuthor(active, authorLogin, strictCase))
}

/**
 * Deterministically resolves reviewers & non-binding co-reviewers from a `CompiledPolicy`.
 * Routing priority:
 *  1. Path-matched structured modules / nearest-ancestor `OWNERS`
 *  2. Label-matched structured modules
 *  3. Semantic `moduleHint` matched modules
 *  4. Root / flat maintainers (including flat `OWNERS`/`MAINTAINERS` when `modules.length === 0`)
 *  5. Centralized SIG roster (`maintainers` + `committers`)
 *  6. Attention fallback (`egress.attention.moduleFallbacks` / `sourceAdmission.fallbackReviewers`)
 */
export function resolveUnifiedRoster(
  compiled: CompiledPolicy,
  input: RosterResolutionInput = {},
): RosterResolutionResult {
  const preference: RosterPreference = input.preference ?? compiled.business.workflow.roster
  if (preference === 'none') {
    return Object.freeze({
      reviewers: Object.freeze([]),
      coReviewers: Object.freeze([]),
      matchedModules: Object.freeze([]),
      matchedStrategy: 'none',
      provenance: Object.freeze(['roster=none']),
    })
  }

  const strictCase = compiled.service.rbac.strictCaseId
  const changedPaths = input.changedPaths ?? []
  const labels = (input.labels ?? []).map(l => l.trim().toLowerCase()).filter(Boolean)
  const moduleHint = input.moduleHint?.trim().toLowerCase()
  const maxReviewers = input.maxReviewers ?? compiled.business.workflow.maxAutoReviewers
  const fallbackToRoot = input.fallbackToRoot ?? compiled.business.workflow.fallbackToRoot
  const maxPending = compiled.service.egress.attention.maxPendingPerMaintainer

  const eligibleModules = compiled.modules.filter(m => moduleMatchesPreference(m, preference))
  const coReviewers = selectActiveCoReviewers(compiled, changedPaths, input.authorLogin, strictCase)

  const finalize = (
    rawCandidates: readonly string[],
    matchedModules: readonly string[],
    matchedStrategy: RosterResolutionResult['matchedStrategy'],
    provenance: readonly string[],
  ): RosterResolutionResult => {
    const filtered = uniqueExcludingAuthor(rawCandidates, input.authorLogin, strictCase)
    const ordered = sortByAttentionLoad(filtered, input.maintainerPendingCounts, maxPending)
    const sliced = maxReviewers > 0 ? ordered.slice(0, maxReviewers) : ordered
    return Object.freeze({
      reviewers: Object.freeze(sliced),
      coReviewers,
      matchedModules: Object.freeze([...new Set(matchedModules)]),
      matchedStrategy: sliced.length > 0 ? matchedStrategy : 'none',
      provenance: Object.freeze([...provenance]),
    })
  }

  // 1. Path matching (structured modules first, then hierarchical OWNERS directories)
  if (changedPaths.length > 0) {
    const pathModOwners: string[] = []
    const matchedMods: string[] = []
    for (const mod of eligibleModules) {
      if (mod.paths.length > 0 && changedPaths.some(p => matchesAnyGlob(mod.paths, p))) {
        pathModOwners.push(...mod.owners)
        matchedMods.push(mod.name)
      }
    }
    if (pathModOwners.length > 0) {
      const res = finalize(pathModOwners, matchedMods, 'path', [`modules:path(${matchedMods.join(',')})`])
      if (res.reviewers.length > 0) return res
    }

    // Check hierarchical ownersMap for subdirectory matches (non-root)
    const subdirMap = new Map<string, readonly string[]>()
    for (const [dir, owners] of compiled.admission.ownersMap.entries()) {
      if (dir !== '') subdirMap.set(dir, owners)
    }
    if (subdirMap.size > 0) {
      const ownersRes = resolveOwnersForPaths(changedPaths, subdirMap)
      if (ownersRes.owners.length > 0) {
        const res = finalize(ownersRes.owners, [], 'path', ['ownersMap:subdir'])
        if (res.reviewers.length > 0) return res
      }
    }
  }

  // 2. Label matching against structured modules
  if (labels.length > 0) {
    const labelModOwners: string[] = []
    const matchedMods: string[] = []
    for (const mod of eligibleModules) {
      const modLabelsLower = mod.labels.map(l => l.toLowerCase())
      if (modLabelsLower.some(ml => labels.includes(ml))) {
        labelModOwners.push(...mod.owners)
        matchedMods.push(mod.name)
      }
    }
    if (labelModOwners.length > 0) {
      const res = finalize(labelModOwners, matchedMods, 'label', [`modules:label(${matchedMods.join(',')})`])
      if (res.reviewers.length > 0) return res
    }
  }

  // 3. Semantic moduleHint matching
  if (moduleHint) {
    const hintModOwners: string[] = []
    const matchedMods: string[] = []
    for (const mod of eligibleModules) {
      if (mod.name.toLowerCase() === moduleHint || mod.name.toLowerCase().includes(moduleHint)) {
        hintModOwners.push(...mod.owners)
        matchedMods.push(mod.name)
      }
    }
    if (hintModOwners.length > 0) {
      const res = finalize(hintModOwners, matchedMods, 'module', [`modules:hint(${matchedMods.join(',')})`])
      if (res.reviewers.length > 0) return res
    }
  }

  // 4. Root / flat OWNERS & MAINTAINERS fallback (handles flat files with modules.length === 0!)
  if (fallbackToRoot) {
    const rootPool: string[] = []
    const provenance: string[] = []
    const rootOwners = compiled.admission.ownersMap.get('') ?? []
    if (rootOwners.length > 0) {
      rootPool.push(...rootOwners)
      provenance.push('ownersMap:root')
    }
    if (compiled.service.rbac.maintainers.length > 0) {
      rootPool.push(...compiled.service.rbac.maintainers)
      provenance.push('service.rbac.maintainers')
    }
    if (rootPool.length > 0) {
      const res = finalize(rootPool, [], 'root', provenance)
      if (res.reviewers.length > 0) return res
    }
  }

  // 5. Centralized SIG roster fallback
  if (compiled.admission.sigRoster) {
    const sig = compiled.admission.sigRoster
    const sigPool = [...sig.maintainers, ...sig.committers]
    if (sigPool.length > 0) {
      const res = finalize(sigPool, sig.matchedSigs, 'sig_roster', [`sigRoster:${sig.sourceRepo}`])
      if (res.reviewers.length > 0) return res
    }
  }

  // 6. Attention module_fallbacks & sourceAdmission.fallbackReviewers
  const fallbackPool: string[] = []
  const fallbackProv: string[] = []
  const mf = compiled.service.egress.attention.moduleFallbacks
  for (const [globKey, logins] of Object.entries(mf)) {
    if (globKey === '*' || (changedPaths.length > 0 && changedPaths.some(p => matchesAnyGlob([globKey], p)))) {
      fallbackPool.push(...logins)
      fallbackProv.push(`egress.attention.module_fallbacks[${globKey}]`)
    }
  }
  if (compiled.service.ingress.sourceAdmission.fallbackReviewers.length > 0) {
    fallbackPool.push(...compiled.service.ingress.sourceAdmission.fallbackReviewers)
    fallbackProv.push('service.ingress.source_admission.fallback_reviewers')
  }
  if (fallbackPool.length > 0) {
    return finalize(fallbackPool, [], 'fallback', fallbackProv)
  }

  return Object.freeze({
    reviewers: Object.freeze([]),
    coReviewers,
    matchedModules: Object.freeze([]),
    matchedStrategy: 'none',
    provenance: Object.freeze(['empty']),
  })
}
