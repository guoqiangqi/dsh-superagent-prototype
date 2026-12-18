/**
 * CANN / openEuler / MindSpore Community SIG Roster Parser & Target-Repository Resolver.
 *
 * Parses centralized community governance files from `cann/community` (`master` protected branch):
 * - `CANN/sigs/<sig-name>/sig-info.yaml`
 * - `CANN/org-info.yaml` (optional top-level SIG / PMC / Maintainer index)
 *
 * Key security & community semantics:
 * 1. `gitcode_id` case sensitivity: CANN-robot matches `gitcode_id` case-sensitively by default (`strictCaseGitcodeId: true`);
 * 2. Tiered authority mapping:
 *    - `maintainers` -> core approvers (`/approve`, explicit delegation authority);
 *    - `committers`  -> module code reviewers (`/lgtm`, review routing & fallback candidates);
 *    - `contributors` -> trusted community contributors (rate-limit/anti-spam tier only, zero write/merge authority).
 */
import { parse as parseYaml } from 'yaml'
import type { CandidateCommitterRecord, ResolvedRepoSigRoster } from '../types/index.ts'
import { matchesAnyGlob } from './glob.ts'

export interface RawSigMember {
  readonly gitcodeId: string
  readonly name?: string
  readonly email?: string
}

export interface ParsedSigEntryConfig {
  readonly paths: readonly string[]
  readonly maintainers: readonly string[]
  readonly committers: readonly string[]
  readonly candidateCommitters: readonly CandidateCommitterRecord[]
}

export interface ParsedSigRepoRule {
  readonly repos: readonly string[]
  readonly paths?: readonly string[]
  readonly maintainers: readonly string[]
  readonly committers: readonly string[]
  readonly contributors: readonly string[]
  readonly candidateCommitters: readonly CandidateCommitterRecord[]
  readonly entryConfigs?: readonly ParsedSigEntryConfig[]
}

export interface ParsedSigInfo {
  readonly sigName: string
  readonly maintainers: readonly string[]
  readonly committers: readonly string[]
  readonly contributors: readonly string[]
  readonly candidateCommitters: readonly CandidateCommitterRecord[]
  readonly repositories: readonly ParsedSigRepoRule[]
}

export interface SigRosterBundle {
  readonly sourceRepo: string
  readonly sourceBranch: string
  readonly sigsDir?: string
  readonly orgInfoPath?: string
  readonly rosterCommitSha: string
  readonly orgMaintainers: readonly string[]
  readonly sigs: readonly ParsedSigInfo[]
}

function extractMemberIds(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return []
  const ids: string[] = []
  for (const entry of rawList) {
    if (typeof entry === 'string') {
      const cleaned = entry.trim().replace(/^@/, '')
      if (cleaned) ids.push(cleaned)
      continue
    }
    if (typeof entry === 'object' && entry !== null) {
      const rec = entry as Record<string, unknown>
      const idVal = rec.gitcode_id ?? rec.atomgit_id ?? rec.gitee_id ?? rec.login ?? rec.id
      if (typeof idVal === 'string' && idVal.trim()) {
        ids.push(idVal.trim().replace(/^@/, ''))
      }
    }
  }
  return ids
}

function uniquePreservingCase(items: readonly string[], strictCase: boolean): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const key = strictCase ? item : item.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(item)
    }
  }
  return out
}

function normalizeRepoList(rawRepo: unknown): string[] {
  if (typeof rawRepo === 'string' && rawRepo.trim()) {
    return [rawRepo.trim().replace(/^\/+|\/+$/g, '')]
  }
  if (Array.isArray(rawRepo)) {
    return rawRepo
      .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      .map(r => r.trim().replace(/^\/+|\/+$/g, ''))
  }
  return []
}

function extractCandidateCommitters(rawList: unknown, defaultPaths: readonly string[] = ['**']): CandidateCommitterRecord[] {
  if (!Array.isArray(rawList)) return []
  const records: CandidateCommitterRecord[] = []
  for (const entry of rawList) {
    if (typeof entry !== 'object' || entry === null) continue
    const rec = entry as Record<string, unknown>
    const idVal = rec.gitcode_id ?? rec.atomgit_id ?? rec.gitee_id ?? rec.login ?? rec.id
    const mentorVal = rec.mentor
    const expiresVal = rec.expires_at ?? rec.expiresAt
    if (
      typeof idVal !== 'string' || !idVal.trim()
      || typeof mentorVal !== 'string' || !mentorVal.trim()
      || typeof expiresVal !== 'string' || !Number.isFinite(Date.parse(expiresVal.trim()))
    ) {
      continue
    }
    const rawPaths = Array.isArray(rec.paths)
      ? rec.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map(p => p.trim())
      : []
    const startedVal = rec.started_at ?? rec.startedAt
    records.push(
      Object.freeze({
        gitcodeId: idVal.trim().replace(/^@/, ''),
        mentor: mentorVal.trim().replace(/^@/, ''),
        paths: Object.freeze(rawPaths.length > 0 ? rawPaths : [...defaultPaths]),
        ...(typeof startedVal === 'string' && startedVal.trim() ? { startedAt: startedVal.trim() } : {}),
        expiresAt: expiresVal.trim(),
        source: 'sig_roster' as const,
      }),
    )
  }
  return records
}

function normalizePathList(rawPath: unknown): string[] {
  if (typeof rawPath === 'string' && rawPath.trim()) {
    return [rawPath.trim()]
  }
  if (Array.isArray(rawPath)) {
    return rawPath
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      .map(p => p.trim())
  }
  return []
}

function extractEntryConfigs(rawEntries: unknown): ParsedSigEntryConfig[] {
  if (!Array.isArray(rawEntries)) return []
  const out: ParsedSigEntryConfig[] = []
  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const paths = normalizePathList(rec.path ?? rec.paths ?? rec.file_list)
    if (paths.length === 0) continue
    const maintainers = extractMemberIds(rec.maintainers)
    const committers = extractMemberIds(rec.committers)
    const candidateCommitters = extractCandidateCommitters(rec.candidate_committers, paths)
    if (maintainers.length === 0 && committers.length === 0 && candidateCommitters.length === 0) continue
    out.push({
      paths,
      maintainers,
      committers,
      candidateCommitters,
    })
  }
  return out
}

/** Parses one `CANN/sigs/<sig-name>/sig-info.yaml` document. */
export function parseSigInfoYaml(yamlContent: string, fallbackSigName: string): ParsedSigInfo {
  const raw = parseYaml(yamlContent)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      sigName: fallbackSigName,
      maintainers: [],
      committers: [],
      contributors: [],
      candidateCommitters: [],
      repositories: [],
    }
  }
  const doc = raw as Record<string, unknown>
  const sigName = typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : fallbackSigName

  const maintainers = extractMemberIds(doc.maintainers)
  const committers = extractMemberIds(doc.committers)
  const contributors = [
    ...extractMemberIds(doc.contributors),
    ...extractMemberIds(doc.reviewers),
  ]
  const candidateCommitters = extractCandidateCommitters(doc.candidate_committers)

  const repositories: ParsedSigRepoRule[] = []
  if (Array.isArray(doc.repositories)) {
    for (const item of doc.repositories) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const repos = normalizeRepoList(rec.repo ?? rec.repositories ?? rec.repos ?? rec.name)
      if (repos.length === 0) continue

      const rawPaths = normalizePathList(rec.paths ?? rec.file_list)
      const paths = rawPaths.length > 0 ? rawPaths : undefined

      const entryConfigs: ParsedSigEntryConfig[] = [...extractEntryConfigs(rec.entry_configs)]
      const branchCommitters: string[] = []
      if (Array.isArray(rec.branch_configs)) {
        for (const bcRaw of rec.branch_configs) {
          if (!bcRaw || typeof bcRaw !== 'object' || Array.isArray(bcRaw)) continue
          const bc = bcRaw as Record<string, unknown>
          branchCommitters.push(...extractMemberIds(bc.committers))
          entryConfigs.push(...extractEntryConfigs(bc.entry_configs))
        }
      }

      repositories.push({
        repos,
        ...(paths ? { paths } : {}),
        maintainers: extractMemberIds(rec.maintainers),
        committers: [...extractMemberIds(rec.committers), ...branchCommitters],
        contributors: [
          ...extractMemberIds(rec.contributors),
          ...extractMemberIds(rec.reviewers),
        ],
        candidateCommitters: extractCandidateCommitters(rec.candidate_committers, paths ?? ['**']),
        ...(entryConfigs.length > 0 ? { entryConfigs } : {}),
      })
    }
  }

  return {
    sigName,
    maintainers,
    committers,
    contributors,
    candidateCommitters,
    repositories,
  }
}

/** Parses optional `CANN/org-info.yaml` top-level maintainers and inline SIG entries (`sigs[].sig_name`). */
export function parseOrgInfoYaml(yamlContent: string): {
  readonly orgMaintainers: readonly string[]
  readonly inlineSigs: readonly ParsedSigInfo[]
} {
  const raw = parseYaml(yamlContent)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { orgMaintainers: [], inlineSigs: [] }
  }
  const doc = raw as Record<string, unknown>
  const orgMaintainers = [
    ...extractMemberIds(doc.maintainers),
    ...extractMemberIds(doc.pmc),
    ...extractMemberIds(doc.tsc),
  ]

  const inlineSigs: ParsedSigInfo[] = []
  if (Array.isArray(doc.sigs)) {
    for (const sigEntry of doc.sigs) {
      if (!sigEntry || typeof sigEntry !== 'object') continue
      const rec = sigEntry as Record<string, unknown>
      const rawName = typeof rec.sig_name === 'string' && rec.sig_name.trim()
        ? rec.sig_name.trim()
        : (typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : 'org-sig')
      const repos = normalizeRepoList(rec.repositories ?? rec.repos ?? rec.repo)
      inlineSigs.push({
        sigName: rawName,
        maintainers: extractMemberIds(rec.maintainers),
        committers: extractMemberIds(rec.committers),
        contributors: extractMemberIds(rec.contributors),
        candidateCommitters: extractCandidateCommitters(rec.candidate_committers),
        repositories: repos.length > 0
          ? [{ repos, maintainers: [], committers: [], contributors: [], candidateCommitters: [] }]
          : [],
      })
    }
  }

  return { orgMaintainers, inlineSigs }
}

function repoMatchesTarget(declaredRepo: string, targetRepo: string): boolean {
  const normDeclared = declaredRepo.trim().toLowerCase().replace(/\.git$/, '')
  // Strip optional platform prefix like `atomgit:cann/ops-nn` -> `cann/ops-nn`
  const cleanTarget = (targetRepo.includes(':') ? targetRepo.split(':').slice(1).join(':') : targetRepo)
    .trim()
    .toLowerCase()
    .replace(/\.git$/, '')
  return normDeclared === cleanTarget
}

/** Checks whether `actorLogin` matches any login in `rosterList` respecting `strictCaseGitcodeId`. */
export function matchesRosterLogin(
  rosterList: readonly string[],
  actorLogin: string,
  strictCaseGitcodeId: boolean,
): boolean {
  const trimmed = actorLogin.trim()
  if (!trimmed) return false
  if (strictCaseGitcodeId) {
    return rosterList.includes(trimmed)
  }
  const lower = trimmed.toLowerCase()
  return rosterList.some(entry => entry.toLowerCase() === lower)
}

/**
 * Resolves the effective Maintainers, Committers, Contributors, and optional path-scoped owners
 * for a single target repository (e.g. `"cann/ops-nn"`) from a `SigRosterBundle`.
 */
export function resolveRepoSigRoster(params: {
  readonly bundle: SigRosterBundle
  readonly targetRepo: string
  readonly strictCaseGitcodeId?: boolean
  readonly filterSigNames?: readonly string[]
}): ResolvedRepoSigRoster {
  const strictCase = params.strictCaseGitcodeId ?? true
  const sigFilter = params.filterSigNames && params.filterSigNames.length > 0
    ? new Set(params.filterSigNames.map(s => s.toLowerCase()))
    : undefined

  const matchedSigs: string[] = []
  const maintainers: string[] = []
  const committers: string[] = []
  const contributors: string[] = []
  const candidateCommitters: CandidateCommitterRecord[] = []
  const pathCommitters: Record<string, string[]> = {}

  // Index SIG-level entries by lowercase sigName so `CANN/org-info.yaml` (`sigs[].sig_name -> maintainers`)
  // merges naturally with `CANN/sigs/<sig>/sig-info.yaml` (`repositories[]`)!
  const sameNameSigsByLower = new Map<string, ParsedSigInfo[]>()
  for (const sig of params.bundle.sigs) {
    const key = sig.sigName.toLowerCase()
    const list = sameNameSigsByLower.get(key) ?? []
    list.push(sig)
    sameNameSigsByLower.set(key, list)
  }

  const recordScopedPath = (rawPath: string, scopedPeople: readonly string[]): void => {
    const cleanDir = rawPath.trim().replace(/^\/+|\/+$/g, '').replace(/\/\*\*$/, '').replace(/\/\*$/, '')
    // Never map leading-wildcard globs (e.g. `*/*/README.md`) to root `''` or `'*'`, which would elevate to repo root
    if (!cleanDir || cleanDir === '.' || cleanDir === '*' || cleanDir.startsWith('*')) return
    const list = pathCommitters[cleanDir] ?? []
    list.push(...scopedPeople)
    pathCommitters[cleanDir] = list
  }

  for (const sig of params.bundle.sigs) {
    if (sigFilter && !sigFilter.has(sig.sigName.toLowerCase())) continue

    const matchingRules = sig.repositories.filter(rule =>
      rule.repos.some(r => repoMatchesTarget(r, params.targetRepo)),
    )
    if (matchingRules.length === 0) continue

    matchedSigs.push(sig.sigName)
    // Merge SIG-level maintainers/committers/candidates across both `sig-info.yaml` and `org-info.yaml` (`sigs[].sig_name`)
    for (const peerSig of sameNameSigsByLower.get(sig.sigName.toLowerCase()) ?? [sig]) {
      maintainers.push(...peerSig.maintainers)
      committers.push(...peerSig.committers)
      contributors.push(...peerSig.contributors)
      candidateCommitters.push(...peerSig.candidateCommitters)
    }

    for (const rule of matchingRules) {
      if (rule.paths && rule.paths.length > 0) {
        const scopedPeople = [...rule.maintainers, ...rule.committers]
        for (const p of rule.paths) {
          recordScopedPath(p, scopedPeople)
        }
      } else {
        maintainers.push(...rule.maintainers)
        committers.push(...rule.committers)
      }
      contributors.push(...rule.contributors)
      candidateCommitters.push(...rule.candidateCommitters)

      if (rule.entryConfigs && rule.entryConfigs.length > 0) {
        for (const entry of rule.entryConfigs) {
          candidateCommitters.push(...entry.candidateCommitters)
          const scopedPeople = [...entry.maintainers, ...entry.committers]
          for (const p of entry.paths) {
            recordScopedPath(p, scopedPeople)
          }
        }
      }
    }
  }

  const normalizedPathOwners: Record<string, readonly string[]> = {}
  for (const [dir, logins] of Object.entries(pathCommitters)) {
    const uniq = uniquePreservingCase(logins, strictCase)
    if (uniq.length > 0) {
      normalizedPathOwners[dir] = Object.freeze(uniq)
    }
  }

  const seenCandidates = new Set<string>()
  const dedupedCandidates: CandidateCommitterRecord[] = []
  for (const cand of candidateCommitters) {
    const key = strictCase ? cand.gitcodeId : cand.gitcodeId.toLowerCase()
    if (!seenCandidates.has(key)) {
      seenCandidates.add(key)
      dedupedCandidates.push(cand)
    }
  }

  return Object.freeze({
    sourceRepo: params.bundle.sourceRepo,
    sourceBranch: params.bundle.sourceBranch,
    rosterCommitSha: params.bundle.rosterCommitSha,
    strictCaseGitcodeId: strictCase,
    matchedSigs: Object.freeze(uniquePreservingCase(matchedSigs, false)),
    maintainers: Object.freeze(uniquePreservingCase(maintainers, strictCase)),
    committers: Object.freeze(uniquePreservingCase(committers, strictCase)),
    contributors: Object.freeze(uniquePreservingCase(contributors, strictCase)),
    candidateCommitters: Object.freeze(dedupedCandidates),
    pathOwners: Object.freeze(normalizedPathOwners),
  })
}

function parseBoundaryMs(dateOrIso: string, endOfDayWhenDateOnly: boolean): number {
  const trimmed = dateOrIso.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return Date.parse(endOfDayWhenDateOnly ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`)
  }
  return Date.parse(trimmed)
}

/**
 * Deterministically evaluates whether a `CandidateCommitterRecord` is within its active observation window `[startedAt, expiresAt]`.
 * Once `nowIso` passes `expiresAt`, the candidate status automatically expires and reverts to ordinary `contributor`.
 */
export function isCandidateCommitterActive(record: CandidateCommitterRecord, nowIso?: string): boolean {
  const nowMs = nowIso ? Date.parse(nowIso) : Date.now()
  if (!Number.isFinite(nowMs)) return false
  if (record.startedAt) {
    const startMs = parseBoundaryMs(record.startedAt, false)
    if (Number.isFinite(startMs) && nowMs < startMs) return false
  }
  const expiryMs = parseBoundaryMs(record.expiresAt, true)
  if (!Number.isFinite(expiryMs)) return false
  return nowMs <= expiryMs
}

/** Finds an active `CandidateCommitterRecord` for `login` (optionally requiring path overlap when `changedPaths` are provided). */
export function findActiveCandidateCommitter(params: {
  readonly candidates: readonly CandidateCommitterRecord[]
  readonly login: string
  readonly strictCase: boolean
  readonly nowIso?: string
  readonly changedPaths?: readonly string[]
}): CandidateCommitterRecord | undefined {
  const trimmed = params.login.trim()
  if (!trimmed) return undefined
  for (const cand of params.candidates) {
    const idMatch = params.strictCase
      ? cand.gitcodeId === trimmed
      : cand.gitcodeId.toLowerCase() === trimmed.toLowerCase()
    if (!idMatch) continue
    if (!isCandidateCommitterActive(cand, params.nowIso)) continue
    if (params.changedPaths && params.changedPaths.length > 0) {
      const coversPath = params.changedPaths.some(p => matchesAnyGlob(cand.paths, p))
      if (!coversPath) continue
    }
    return cand
  }
  return undefined
}

/**
 * Separates PR review voters (`/lgtm` / `/approve`) into binding formal approvers vs non-binding probationary candidate committers.
 * Guarantees at P5-P8 that a `candidate_committer` review vote NEVER counts toward merge quorum without a formal Committer/Maintainer.
 */
export function filterBindingApprovers(params: {
  readonly compiled: import('../types/index.ts').CompiledPolicy
  readonly voterLogins: readonly string[]
  readonly changedPaths?: readonly string[]
  readonly nowIso?: string
}): {
  readonly bindingApprovers: readonly string[]
  readonly nonBindingCandidates: readonly string[]
  readonly unrecognizedVoters: readonly string[]
} {
  const sig = params.compiled.admission.sigRoster
  const strictCase = sig?.strictCaseGitcodeId ?? true

  const formalPool: string[] = []
  if (sig) {
    formalPool.push(...sig.maintainers, ...sig.committers)
  }
  for (const owners of params.compiled.admission.ownersMap.values()) {
    formalPool.push(...owners)
  }

  const bindingApprovers: string[] = []
  const nonBindingCandidates: string[] = []
  const unrecognizedVoters: string[] = []

  for (const rawVoter of params.voterLogins) {
    const voter = rawVoter.trim()
    if (!voter) continue
    if (matchesRosterLogin(formalPool, voter, strictCase)) {
      bindingApprovers.push(voter)
      continue
    }
    const activeCand = findActiveCandidateCommitter({
      candidates: params.compiled.admission.candidateCommitters,
      login: voter,
      strictCase,
      nowIso: params.nowIso,
      changedPaths: params.changedPaths,
    })
    if (activeCand) {
      nonBindingCandidates.push(voter)
      continue
    }
    unrecognizedVoters.push(voter)
  }

  return Object.freeze({
    bindingApprovers: Object.freeze(uniquePreservingCase(bindingApprovers, strictCase)),
    nonBindingCandidates: Object.freeze(uniquePreservingCase(nonBindingCandidates, strictCase)),
    unrecognizedVoters: Object.freeze(uniquePreservingCase(unrecognizedVoters, strictCase)),
  })
}
