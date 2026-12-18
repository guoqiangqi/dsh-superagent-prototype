/**
 * L1 Protected Baseline Reader Bridge (`ForgeProtectedBaselineReader`).
 * Connects DSH-SA `Forge.readFile(path, ref)` strictly to a target protected branch commit SHA,
 * preventing unmerged PR head branches from injecting or altering `policy.yaml`, `OWNERS`, or enforced specs.
 */
import {
  parseOrgInfoYaml,
  parseSigInfoYaml,
  type ParsedSigInfo,
  type SigRosterBundle,
} from '../../compiler/sig-roster.ts'
import { isSafeRepoRelativePath, PolicyInvariantError } from '../../schema/l-sys.ts'
import type { ProtectedBaselineReader } from '../../runtime/loader.ts'
import type { SaForgeEntryLike } from './gated-forge.ts'

export interface ForgeReadFilePort {
  readFile(path: string, ref?: string, signal?: AbortSignal): Promise<string | undefined>
}

export interface ForgeDirectoryReadPort extends ForgeReadFilePort {
  readonly repository: string
  listDirectory(path: string, ref?: string, signal?: AbortSignal): Promise<SaForgeEntryLike[]>
}

/**
 * Computes candidate ancestor `OWNERS` / `MAINTAINERS` paths from changed file paths up to repository root.
 * Example: `["ops/transformer/attn.cc"]` + `["OWNERS", "MAINTAINERS"]`
 * -> `["ops/transformer/OWNERS", "ops/transformer/MAINTAINERS", "ops/OWNERS", "ops/MAINTAINERS", "OWNERS", "MAINTAINERS"]`
 */
export function discoverCandidateOwnersPaths(
  changedPaths: readonly string[],
  ownersFileNames: readonly string[] = ['OWNERS', 'MAINTAINERS'],
): readonly string[] {
  const dirs = new Set<string>([''])
  for (const rawPath of changedPaths) {
    const normalized = rawPath.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!normalized) continue
    const parts = normalized.split('/').slice(0, -1)
    for (let i = parts.length; i >= 1; i--) {
      dirs.add(parts.slice(0, i).join('/'))
    }
  }

  const orderedDirs = [...dirs].sort((a, b) => b.length - a.length)
  const paths: string[] = []
  for (const dir of orderedDirs) {
    for (const fileName of ownersFileNames) {
      const candidate = dir ? `${dir}/${fileName}` : fileName
      if (isSafeRepoRelativePath(candidate)) {
        paths.push(candidate)
      }
    }
  }
  return Object.freeze(paths)
}

export class ForgeProtectedBaselineReader implements ProtectedBaselineReader {
  private readonly forge: ForgeReadFilePort
  private readonly signal?: AbortSignal

  constructor(
    forge: ForgeReadFilePort,
    signal?: AbortSignal,
  ) {
    this.forge = forge
    this.signal = signal
  }

  async readFileAtProtectedSha(path: string, targetBranchCommitSha: string): Promise<string | undefined> {
    const sha = targetBranchCommitSha.trim()
    if (!sha) {
      throw new PolicyInvariantError(
        'L_SYS_MISSING_BASELINE_SHA',
        'Protected baseline file reads must specify an explicit targetBranchCommitSha',
      )
    }
    if (!isSafeRepoRelativePath(path)) {
      throw new PolicyInvariantError('L_SYS_UNSAFE_REPO_PATH', `Rejected unsafe repository relative path: ${path}`)
    }
    return this.forge.readFile(path, sha, this.signal)
  }
}

export interface CommunityRosterLoaderOptions {
  readonly branch?: string
  readonly sigsDir?: string
  readonly orgInfoPath?: string
  /** Optional subset of SIG folder names to load (loads all subdirectories under `sigsDir` when omitted). */
  readonly filterSigDirs?: readonly string[]
  /** Cache TTL in milliseconds (defaults to 10 minutes, matching CANN community 10-minute permission refresh SLA). */
  readonly cacheTtlMs?: number
  readonly nowMs?: () => number
  readonly signal?: AbortSignal
}

/**
 * Cross-Repository Protected Baseline SIG Roster Loader (`cann/community` `CANN/sigs/*\/sig-info.yaml` + `CANN/org-info.yaml`).
 * Uses `Forge.listDirectory` + `Forge.readFile` strictly pinned to `communityCommitSha`,
 * with 10-minute TTL caching and Fail-Safe Last-Known-Good (LKG) retention on transient API errors.
 */
export class ForgeCommunityRosterLoader {
  private readonly communityForge: ForgeDirectoryReadPort
  private readonly branch: string
  private readonly sigsDir: string
  private readonly orgInfoPath: string
  private readonly filterSigDirs?: ReadonlySet<string>
  private readonly cacheTtlMs: number
  private readonly nowMs: () => number
  private readonly signal?: AbortSignal

  private cached?: {
    readonly commitSha: string
    readonly fetchedAtMs: number
    readonly bundle: SigRosterBundle
  }
  private lastKnownGood?: SigRosterBundle

  constructor(communityForge: ForgeDirectoryReadPort, options: CommunityRosterLoaderOptions = {}) {
    this.communityForge = communityForge
    this.branch = options.branch ?? 'master'
    this.sigsDir = options.sigsDir ?? 'CANN/sigs'
    this.orgInfoPath = options.orgInfoPath ?? 'CANN/org-info.yaml'
    this.filterSigDirs = options.filterSigDirs && options.filterSigDirs.length > 0
      ? new Set(options.filterSigDirs.map(d => d.toLowerCase()))
      : undefined
    this.cacheTtlMs = options.cacheTtlMs ?? 10 * 60_000
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.signal = options.signal

    if (!isSafeRepoRelativePath(this.sigsDir) || !isSafeRepoRelativePath(this.orgInfoPath)) {
      throw new PolicyInvariantError('L_SYS_UNSAFE_REPO_PATH', 'Unsafe sigsDir or orgInfoPath in ForgeCommunityRosterLoader')
    }
  }

  /** Let the policy engine verify its own persisted grants before using a fallback. */
  async loadCurrentBundle(sha: string, force = false): Promise<SigRosterBundle> {
    const result = await this.loadBundle(sha, force)
    if (result.error) throw result.error
    return result.bundle
  }

  async loadBundle(communityCommitSha: string, force = false): Promise<{
    readonly bundle: SigRosterBundle
    readonly usedCachedOrLkg: boolean
    readonly error?: Error
  }> {
    const sha = communityCommitSha.trim()
    if (!sha) {
      throw new PolicyInvariantError(
        'L_SYS_MISSING_BASELINE_SHA',
        'Loading centralized community SIG roster requires an explicit protected branch commit SHA',
      )
    }

    const now = this.nowMs()
    if (!force && this.cached && this.cached.commitSha === sha && now - this.cached.fetchedAtMs < this.cacheTtlMs) {
      return { bundle: this.cached.bundle, usedCachedOrLkg: true }
    }

    try {
      const [orgInfoRaw, entries] = await Promise.all([
        this.communityForge.readFile(this.orgInfoPath, sha, this.signal),
        this.communityForge.listDirectory(this.sigsDir, sha, this.signal),
      ])

      const parsedOrg = orgInfoRaw ? parseOrgInfoYaml(orgInfoRaw) : { orgMaintainers: [], inlineSigs: [] }
      const sigDirs = entries.filter(
        entry =>
          entry.type === 'dir'
          && (!this.filterSigDirs || this.filterSigDirs.has(entry.name.toLowerCase())),
      )

      const loadedSigs: ParsedSigInfo[] = [...parsedOrg.inlineSigs]
      const sigResults = await Promise.all(
        sigDirs.map(async dirEntry => {
          const sigYamlPath = `${this.sigsDir.replace(/\/+$/, '')}/${dirEntry.name}/sig-info.yaml`
          const yamlText = await this.communityForge.readFile(sigYamlPath, sha, this.signal)
          if (!yamlText) return undefined
          return parseSigInfoYaml(yamlText, dirEntry.name)
        }),
      )

      for (const sig of sigResults) {
        if (sig) loadedSigs.push(sig)
      }

      const bundle: SigRosterBundle = Object.freeze({
        sourceRepo: this.communityForge.repository,
        sourceBranch: this.branch,
        sigsDir: this.sigsDir,
        orgInfoPath: this.orgInfoPath,
        rosterCommitSha: sha,
        orgMaintainers: Object.freeze([...parsedOrg.orgMaintainers]),
        sigs: Object.freeze(loadedSigs),
      })

      this.cached = { commitSha: sha, fetchedAtMs: now, bundle }
      this.lastKnownGood = bundle
      return { bundle, usedCachedOrLkg: false }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      if (this.lastKnownGood) {
        return { bundle: this.lastKnownGood, usedCachedOrLkg: true, error }
      }
      throw error
    }
  }
}
