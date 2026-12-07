/** Provider-neutral code hosting contract shared by GitHub and GitCode, inspired by deepseek-harness's ForgeProvider. */
import type { CorpusItem } from '../analysis/retrieve.ts'
import type { ReviewPost } from '../plugins/review/format.ts'
import type { ReviewFile } from '../plugins/review/registry.ts'

export type ForgeSource = 'github' | 'gitcode'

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
  number: number
  title: string
  body: string | null
  state: string
  user: { login: string }
  labels: { name: string }[]
  assignees: { login: string }[]
  head?: { sha: string }
  /** Full name (`owner/repo`) of a pull request's head repository, when known. */
  headRepo?: string
  /** Whether maintainers may push to an external fork pull request branch. */
  maintainerCanModify?: boolean
  pullRequest?: boolean
  /** True when a pull request is still in draft state. */
  draft?: boolean
  /** Last update timestamp (ISO-8601), when returned by the host. */
  updatedAt?: string
}

/** Aggregated CI / pipeline status on a pull request head commit. */
export interface ForgeCheckStatus {
  state: 'success' | 'pending' | 'failure' | 'unknown'
  detail?: string
}

/** One human or agent comment, with an id so a reply or update can target it. */
export interface ForgeComment {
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
  comment(number: number, body: string, pull?: boolean, signal?: AbortSignal): Promise<void>
  updateComment(commentId: number | string, body: string, pull?: boolean, signal?: AbortSignal): Promise<void>
  addAssignee(number: number, login: string, pull: boolean, signal?: AbortSignal): Promise<void>
  setLabels(number: number, add: string, remove: string, signal?: AbortSignal, pull?: boolean): Promise<void>
  closeIssue(number: number, reason?: 'completed' | 'not_planned', signal?: AbortSignal): Promise<void>
  closePull(number: number, signal?: AbortSignal): Promise<void>
  merge(number: number, expectedHeadSha?: string, signal?: AbortSignal): Promise<ForgeMerge>
  /** Optional aggregated CI/pipeline status for a pull request's current head commit. */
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
