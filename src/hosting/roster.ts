/** Unified roster (MAINTAINERS / OWNERS) path parsing, source-level resolution, and LKG cache for local and external repositories. */
import { z } from 'zod'

/** Which roster file(s) a workflow or review policy follows. */
export type RosterChoice = 'maintainers' | 'owners' | 'either'
/** Which roster file(s) `intake-guard` automatically trusts as maintainers. */
export type GuardRosterChoice = 'none' | RosterChoice

export const RosterChoiceSchema = z.enum(['maintainers', 'owners', 'either'])
export const GuardRosterChoiceSchema = z.enum(['none', 'maintainers', 'owners', 'either'])

export type ParsedRosterPath =
  | { readonly external: false; readonly path: string }
  | {
    readonly external: true
    readonly repository: string
    readonly owner: string
    readonly repo: string
    readonly path: string
    readonly ref?: string
  }

const SEGMENT_NAME = /^[A-Za-z0-9_.-]+$/
const EXTERNAL_SPEC = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+):([A-Za-z0-9_./-]+?)(?:@([A-Za-z0-9_./-]+))?$/
const LOCAL_PATH = /^[A-Za-z0-9_./-]+$/

function validRelativeSegments(value: string): boolean {
  if (!value || value.startsWith('/') || value.endsWith('/')) return false
  const parts = value.split('/')
  return parts.length > 0 && parts.every(part => part.length > 0 && part !== '.' && part !== '..')
}

function validRepoSegment(value: string): boolean {
  return SEGMENT_NAME.test(value) && value !== '.' && value !== '..'
}

/**
 * Parses a roster file specifier into either a local relative path (e.g. `MAINTAINERS`, `docs/OWNERS`)
 * or a same-host external repository reference (e.g. `org/community:sigs/ops/OWNERS` or `org/community:MAINTAINERS@main`).
 * Rejects URLs, absolute paths, and `..` traversal.
 */
export function parseRosterPath(raw: string): ParsedRosterPath | null {
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed)) return null
  if (trimmed.includes(':')) {
    if (/^[a-z]+:\/\//i.test(trimmed)) return null
    const match = EXTERNAL_SPEC.exec(trimmed)
    if (!match) return null
    const [, owner, repo, path, ref] = match
    if (!owner || !repo || !path) return null
    if (!validRepoSegment(owner) || !validRepoSegment(repo)) return null
    if (!validRelativeSegments(path)) return null
    if (ref !== undefined && !validRelativeSegments(ref)) return null
    return {
      external: true,
      repository: `${owner}/${repo}`,
      owner,
      repo,
      path,
      ...(ref ? { ref } : {}),
    }
  }
  if (!LOCAL_PATH.test(trimmed) || !validRelativeSegments(trimmed)) return null
  return { external: false, path: trimmed }
}

/** True when `raw` names a file in an external repository (`owner/repo:path[@ref]`). */
export function isExternalRosterPath(raw: string): boolean {
  return parseRosterPath(raw)?.external === true
}

export const ROSTER_PATH_ERROR = 'Use a relative path (e.g. MAINTAINERS) or external repo path (e.g. org/community:sigs/ops/OWNERS@main)'
export const RosterPathSchema = z.string().trim().refine(value => parseRosterPath(value) !== null, ROSTER_PATH_ERROR)
export const OptionalRosterPathSchema = z.string().trim().refine(value => value === '' || parseRosterPath(value) !== null, ROSTER_PATH_ERROR)

export interface RosterFileSettingsLike {
  sources?: Record<string, { config?: Record<string, unknown> } | undefined>
  policy?: { workflow?: { maintainersFile?: string } }
  review?: { ownersFile?: string; maintainersFile?: string }
}

function nonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Resolves the effective `maintainersFile` and `ownersFile` for `source`.
 * Source-level settings (`sources.<source>.config.{maintainersFile,ownersFile}`) take precedence when set;
 * when left empty, falls back to legacy workflow/review path settings and defaults for full backward compatibility.
 */
export function resolveSourceRosterFiles(
  settings: RosterFileSettingsLike,
  source: string,
): { maintainersFile: string; ownersFile: string } {
  const sourceCfg = settings.sources?.[source]?.config
  const maintainersFile = nonEmptyString(sourceCfg?.maintainersFile)
    || nonEmptyString(settings.policy?.workflow?.maintainersFile)
    || 'MAINTAINERS'
  const ownersFile = nonEmptyString(sourceCfg?.ownersFile)
    || nonEmptyString(settings.review?.ownersFile)
    || 'OWNERS'
  return { maintainersFile, ownersFile }
}

/**
 * Resolves effective review roster files for `source`.
 * Source-level configuration wins when set; otherwise honors any legacy `review.maintainersFile` / `review.ownersFile` overrides.
 */
export function resolveReviewRosterFiles(
  settings: RosterFileSettingsLike,
  source: string,
): { maintainersFile: string; ownersFile: string } {
  const sourceCfg = settings.sources?.[source]?.config
  const maintainersFile = nonEmptyString(sourceCfg?.maintainersFile)
    || nonEmptyString(settings.review?.maintainersFile)
    || nonEmptyString(settings.policy?.workflow?.maintainersFile)
    || 'MAINTAINERS'
  const ownersFile = nonEmptyString(sourceCfg?.ownersFile)
    || nonEmptyString(settings.review?.ownersFile)
    || 'OWNERS'
  return { maintainersFile, ownersFile }
}

/** Returns the deduplicated list of roster file specs selected by `choice`. */
export function selectRosterPaths(
  choice: GuardRosterChoice,
  files: { maintainersFile: string; ownersFile: string },
): string[] {
  if (choice === 'none') return []
  if (choice === 'maintainers') return [files.maintainersFile]
  if (choice === 'owners') return [files.ownersFile]
  return files.maintainersFile === files.ownersFile
    ? [files.maintainersFile]
    : [files.maintainersFile, files.ownersFile]
}

interface CacheEntry {
  value: string | undefined
  at: number
}

/**
 * Short-TTL + Last-Known-Good (LKG) in-memory cache for cross-repository roster reads.
 * Prevents external `community` repository rate-limit churn and shields governance checks against transient network errors.
 */
export class ExternalFileCache {
  private readonly entries = new Map<string, CacheEntry>()
  constructor(private readonly ttlMs = 180_000, private readonly maxEntries = 64) {}

  async getOrFetch(key: string, loader: () => Promise<string | undefined>): Promise<string | undefined> {
    const now = Date.now()
    const cached = this.entries.get(key)
    if (cached && now - cached.at < this.ttlMs) return cached.value
    try {
      const value = await loader()
      if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
        const oldest = this.entries.keys().next().value
        if (oldest !== undefined) this.entries.delete(oldest)
      }
      this.entries.set(key, { value, at: now })
      return value
    } catch (error) {
      if (cached) return cached.value
      throw error
    }
  }

  clear(): void {
    this.entries.clear()
  }
}
