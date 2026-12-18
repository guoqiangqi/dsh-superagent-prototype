/** Provider-neutral code hosting contract shared by GitHub and GitCode, inspired by deepseek-harness's ForgeProvider. */
import type { CorpusItem } from '../analysis/retrieve.ts'
import type { ReviewPost } from '../plugins/review/format.ts'
import type { ReviewFile } from '../plugins/review/registry.ts'

export type ForgeSource = 'github' | 'gitcode'

/** A live collaborator response must name the exact actor and grant at least repository write access. */
export function confirmsRepositoryWrite(response: unknown, login: string, source: ForgeSource): boolean {
  if (!response || typeof response !== 'object') return false
  const { user, permission } = response as { user?: { login?: unknown }; permission?: unknown }
  if (typeof user?.login !== 'string' || typeof permission !== 'string') return false
  const sameActor = source === 'github' ? user.login.toLowerCase() === login.toLowerCase() : user.login === login
  return sameActor && ['admin', 'maintain', 'write', 'push'].includes(permission)
}

/** Normalized failure classification across code hosting providers. */
export type ForgeCode =
  | 'not-found'
  | 'gone'
  | 'locked'
  | 'unauthenticated'
  | 'rate-limited'
  | 'unprocessable'
  | 'too-large'
  | 'unavailable'

/** Structured hosting error carrying a provider-neutral classification code and optional HTTP status. */
export class ForgeError extends Error {
  constructor(message: string, readonly code: ForgeCode, readonly status?: number) { super(message) }
}

/** One issue or pull request, in the shape the workflow and checkers read across hosts. */
export interface ForgeItem {
  milestone?: { title: string } | null
  additions?: number
  deletions?: number
  number: number
  title: string
  body: string | null
  state: string
  user: { login: string }
  labels: { name: string }[]
  assignees: { login: string }[]
  head?: { sha: string; ref?: string }
  /** Target branch and its tip, distinct from the contributor's head commit. */
  baseRef?: string
  baseSha?: string
  /** Candidate merge commit while open, actual merge commit once merged. */
  mergeCommitSha?: string
  /** Full name (`owner/repo`) of a pull request's head repository, when known. */
  headRepo?: string
  /** Whether maintainers may push to an external fork pull request branch. */
  maintainerCanModify?: boolean
  merged?: boolean
  mergedAt?: string
  pullRequest?: boolean
  /** True when a pull request is still in draft state. */
  draft?: boolean
  /** Whether the pull request can currently be merged cleanly without conflicts, when returned by the host. */
  mergeable?: boolean
  /** Last update timestamp (ISO-8601), when returned by the host. */
  updatedAt?: string
}

export interface ForgeCommit {
  sha: string
  treeSha: string
  parents: string[]
}

/** Read GitHub/GitCode-compatible commit metadata without inferring a tree from a commit ID. */
export function parseForgeCommit(raw: unknown, expectedSha: string): ForgeCommit | undefined {
  const value = raw as { sha?: string; commit?: { tree?: { sha?: string } }; parents?: { sha?: string }[] } | undefined
  const treeSha = value?.commit?.tree?.sha
  if (!treeSha || value?.sha !== expectedSha || !Array.isArray(value.parents)) return undefined
  return { sha: expectedSha, treeSha, parents: value.parents.map(parent => parent.sha ?? '') }
}

/** Aggregated CI / pipeline status on a pull request head commit. */
export interface ForgeCheckStatus {
  state: 'success' | 'pending' | 'failure' | 'unknown'
  detail?: string
}

/** One human or agent comment, with an id so a reply or update can target it. */
export interface ForgeComment {
  reviewState?: string
  commitId?: string
  id: number
  rawId?: number | string
  actor: string
  text: string
  replyTo?: number
  at?: string
}

/** Result of asking the host to merge a pull request. `unreadable` means the response body was not JSON. */
export interface ForgeMerge {
  merged?: boolean
  sha?: string
  message?: string
  unreadable?: boolean
}

/** Open pull request metadata needed to run automated review. */
export interface ForgePullDetail {
  number: number
  title: string
  body: string
  head: string
  base: string
  state: string
  author?: string
}

/** One entry in a repository directory listing. */
export interface ForgeEntry {
  name: string
  path: string
  type: 'file' | 'dir'
}

/** Prior review markers, formatted review history, and human discussion bodies on a pull request. */
export interface ForgeReviewHistory {
  markers: string[]
  history: string
  discussion: string[]
}

export interface ForgeListPageOptions {
  page?: number
  perPage?: number
  since?: string
  sort?: 'updated' | 'created'
  direction?: 'asc' | 'desc'
}

export interface ForgeListPage {
  items: CorpusItem[]
  /** True when the remote host likely has additional pages beyond this one. */
  hasMore: boolean
}

/**
 * Provider-neutral repository operations for one code host (`github` or `gitcode`).
 * Dispatchers, checkers, reviewers, and confirmation gates depend only on this interface.
 */
export interface Forge {
  readonly source: ForgeSource
  readonly hostLabel: 'GitHub' | 'GitCode'
  readonly repository: string
  readonly login: string
  load(number: number, pull: boolean, signal?: AbortSignal): Promise<ForgeItem>
  comments(number: number, pull: boolean, signal?: AbortSignal): Promise<ForgeComment[]>
  changedPaths(number: number, signal?: AbortSignal): Promise<string[]>
  maintainers(file?: string, signal?: AbortSignal): Promise<string>
  /** Uncached, repository-scoped platform check. An unavailable provider cannot authorize writes. */
  hasRepositoryWrite?(login: string, signal?: AbortSignal): Promise<boolean>
  comment(number: number, body: string, pull?: boolean, signal?: AbortSignal): Promise<void>
  updateComment(commentId: number | string, body: string, pull?: boolean, signal?: AbortSignal, itemNumber?: number): Promise<void>
  addAssignee(number: number, login: string, pull: boolean, signal?: AbortSignal): Promise<void>
  setLabels(number: number, add: string, remove: string, signal?: AbortSignal, pull?: boolean): Promise<void>
  closeIssue(number: number, reason?: 'completed' | 'not_planned', signal?: AbortSignal): Promise<void>
  closePull(number: number, signal?: AbortSignal): Promise<void>
  merge(number: number, expectedHeadSha?: string, signal?: AbortSignal): Promise<ForgeMerge>
  /** Optional aggregated CI/pipeline status for a pull request's current head commit. */
  readCommit?(sha: string, signal?: AbortSignal): Promise<ForgeCommit | undefined>
  checkStatus?(number: number, signal?: AbortSignal): Promise<ForgeCheckStatus>
  /** Optional hook to re-run failed CI jobs/workflows on a PR head commit (used by ci-doctor for flaky infra errors). */
  rerunFailedChecks?(number: number, signal?: AbortSignal): Promise<boolean>
  /** Optional hook to fetch failing check annotations / Actions job log excerpt for a PR head commit (redacted). */
  failedCheckLogs?(number: number, signal?: AbortSignal): Promise<{ jobName?: string; detail: string } | undefined>
  readFile(path: string, ref?: string, signal?: AbortSignal): Promise<string | undefined>
  listDirectory(path: string, ref?: string, signal?: AbortSignal): Promise<ForgeEntry[]>
  /** Optional recent open & closed issues and pull requests for cross-item analysis plugins (dedup, clustering, etc.). */
  listRecent?(limit: number, signal?: AbortSignal): Promise<CorpusItem[]>
  /** Optional paginated & incremental issue/PR listing for persistent local corpus synchronization. */
  listPage?(options: ForgeListPageOptions, signal?: AbortSignal): Promise<ForgeListPage>
  loadOpenPull(number: number, signal?: AbortSignal): Promise<ForgePullDetail | undefined>
  pullFiles(number: number, signal?: AbortSignal): Promise<ReviewFile[]>
  reviewHistory(number: number, signal?: AbortSignal): Promise<ForgeReviewHistory>
  publishReview(number: number, headSha: string, post: ReviewPost, files: readonly ReviewFile[], signal?: AbortSignal): Promise<number>
  prepareReviewWorktree(stateDir: string, number: number, headSha: string, prepareCmd: string, signal?: AbortSignal): Promise<string>
}

/**
 * Resolves the active `Forge` provider by source id (`github` or `gitcode`).
 * Keeps dispatchers and gates decoupled from host-specific clients and configuration.
 */
export class ForgeRegistry {
  constructor(private readonly providers: Partial<Record<ForgeSource, () => Forge | undefined>>) {}
  /** Returns the configured Forge for `source`, or undefined when that host is not configured. */
  get(source: string): Forge | undefined {
    const key = source === 'gitcode' ? 'gitcode' : source === 'github' ? 'github' : undefined
    return key ? this.providers[key]?.() : undefined
  }
  /** Returns the configured Forge for `source`, throwing a descriptive error when absent. */
  require(source: string): Forge {
    const forge = this.get(source)
    if (!forge) throw new Error(`${source === 'gitcode' ? 'GitCode' : 'GitHub'} is not configured`)
    return forge
  }
  /** Lists all source ids that currently resolve to a configured Forge. */
  available(): ForgeSource[] {
    return (['github', 'gitcode'] as const).filter(source => this.get(source) !== undefined)
  }
}

/**
 * Publishes or updates a marker-tagged governance comment while preserving thread chronology:
 * - Updates the latest matching comment in-place ONLY when it is still the newest comment in the thread.
 * - Posts a fresh comment at the bottom whenever newer comments exist after it (e.g. a human reply or refusal),
 *   so earlier discussion never appears to contradict a rewritten status comment above it.
 * - Skips redundant writes when the latest marked comment already has identical content, or when `onlyIfExisting` is set and none exists.
 */
export async function publishMarkedComment(input: {
  forge: Pick<Forge, 'comment' | 'updateComment'>
  number: number
  pull: boolean
  comments: readonly ForgeComment[]
  marker: string
  body: string
  signal?: AbortSignal
  onlyIfExisting?: boolean
}): Promise<'created' | 'updated' | 'skipped'> {
  const { forge, number, pull, comments, marker, body, signal, onlyIfExisting = false } = input
  const ordered = comments
    .map((comment, index) => ({ comment, index }))
    .sort((a, b) => (a.comment.at ?? '').localeCompare(b.comment.at ?? '') || (a.comment.id - b.comment.id) || (a.index - b.index))
  const latestMarked = ordered.filter(entry => entry.comment.text.includes(marker)).at(-1)
  if (!latestMarked) {
    if (onlyIfExisting) return 'skipped'
    await forge.comment(number, body, pull, signal)
    return 'created'
  }
  if (latestMarked.comment.text.trim() === body.trim()) return 'skipped'
  const isNewest = ordered.at(-1) === latestMarked
  if (isNewest) {
    try {
      await forge.updateComment(latestMarked.comment.rawId ?? latestMarked.comment.id, body, pull, signal, number)
      return 'updated'
    } catch {
      /* fall back to posting a fresh comment when editing is unsupported */
    }
  }
  await forge.comment(number, body, pull, signal)
  return 'created'
}
