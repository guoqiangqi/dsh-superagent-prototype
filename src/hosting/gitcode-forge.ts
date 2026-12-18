/** GitCode implementation of the provider-neutral Forge repository contract. */
import { join } from 'node:path'
import type { CorpusItem } from '../analysis/retrieve.ts'
import { earlierReviews, type ReviewPost } from '../plugins/review/format.ts'
import { reviewWorktree } from '../plugins/review/claude.ts'
import type { ReviewFile } from '../plugins/review/registry.ts'
import { unwrapTwinProvenance } from '../plugins/gitcode-watch/gitcode-trigger.ts'
import { GitcodeClient, GitcodeError, sanitizeTwinOutboundMentions } from './gitcode-api.ts'
export { sanitizeTwinOutboundMentions }
import { gitcodeFile, gitcodeFiles, gitcodeGitEnv, gitcodeMirror, gitcodeNotes, locateGitcodeNotes, loadGitcodePull, publishGitcodeReview } from './gitcode-review.ts'
import { confirmsRepositoryWrite, parseForgeCommit } from './forge.ts'
import type { Forge, ForgeCheckStatus, ForgeComment, ForgeEntry, ForgeItem, ForgeListPage, ForgeListPageOptions, ForgeMerge, ForgePullDetail, ForgeReviewHistory } from './forge.ts'
import { ExternalFileCache, parseRosterPath } from './roster.ts'

interface Person { login?: string }
interface RawItem {
  milestone?: { title: string } | null
  additions?: number
  deletions?: number
  number?: number
  title?: string
  body?: string | null
  state?: string
  merged?: boolean
  merged_at?: string | null
  merge_commit_sha?: string | null
  user?: Person | null
  labels?: { name?: string }[] | null
  assignee?: Person | null
  assignees?: Person[] | null
  head?: { sha?: string; ref?: string; repo?: { full_name?: string; path_with_namespace?: string } | null } | null
  base?: { ref?: string; sha?: string } | null
  maintainer_can_modify?: boolean
  pipeline_status?: string | null
  draft?: boolean
  mergeable?: boolean | null
  updated_at?: string | null
}
interface RawComment {
  state?: string
  commit_id?: string | null
  id?: number | string
  body?: string | null
  user?: Person | null
  in_reply_to_id?: number | string | null
  created_at?: string
  updated_at?: string
  path?: string | null
  line?: number | null
  new_line?: number | null
  old_line?: number | null
  reply?: RawComment[]
}
interface RawEntry { name?: string; path?: string; type?: string }

/** Turns GitCode's open/opened and close/closed into the two states the workflow checks. */
export function gitcodeState(state: string | undefined): string {
  const value = (state ?? '').toLowerCase()
  if (value === 'open' || value === 'opened') return 'open'
  if (value === 'closed' || value === 'close' || value === 'merged') return 'closed'
  return value || 'open'
}
/** A stable number for a comment id, which GitCode sometimes returns as a hex string. */
export function commentId(id: number | string | null | undefined): number {
  if (typeof id === 'number' && Number.isFinite(id)) return id
  const text = String(id ?? '')
  if (/^\d+$/.test(text)) return Number(text)
  let hash = 0
  for (const char of text) hash = (Math.imul(hash, 33) + char.charCodeAt(0)) >>> 0
  return hash
}
function people(item: RawItem): { login: string }[] {
  const listed = [...(item.assignees ?? []), ...(item.assignee?.login ? [item.assignee] : [])]
  const logins = [...new Set(listed.flatMap(person => person?.login ? [person.login] : []))]
  return logins.map(login => ({ login }))
}
function itemOf(raw: RawItem, number: number, pull: boolean, agentLogin?: string, trustedMirrorBots?: readonly string[]): ForgeItem {
  const num = Number(raw.number ?? number)
  const prov = unwrapTwinProvenance({
    rawLogin: raw.user?.login || 'ghost',
    body: raw.body,
    ...(agentLogin ? { agentLogin } : {}),
    ...(trustedMirrorBots?.length ? { trustedMirrorBots } : {}),
  })
  return {
    number: Number.isFinite(num) && num > 0 ? num : number, title: raw.title ?? '', body: raw.body ?? '', state: gitcodeState(raw.state),
    ...(typeof raw.additions === 'number' && typeof raw.deletions === 'number' ? { additions: raw.additions, deletions: raw.deletions } : {}),
    ...(raw.milestone?.title ? { milestone: raw.milestone } : {}),
    user: { login: prov.effectiveLogin || 'ghost' },
    labels: (raw.labels ?? []).flatMap(label => label.name ? [{ name: label.name }] : []),
    assignees: people(raw),
    ...raw.head?.sha ? { head: { sha: raw.head.sha, ...(raw.head.ref ? { ref: raw.head.ref } : {}) } } : {},
    ...raw.base?.ref ? { baseRef: raw.base.ref } : {},
    ...raw.base?.sha ? { baseSha: raw.base.sha } : {},
    ...raw.merge_commit_sha ? { mergeCommitSha: raw.merge_commit_sha } : {},
    ...(raw.head?.repo?.full_name || raw.head?.repo?.path_with_namespace ? { headRepo: raw.head.repo.full_name || raw.head.repo.path_with_namespace } : {}),
    ...raw.maintainer_can_modify !== undefined ? { maintainerCanModify: raw.maintainer_can_modify } : {},
    ...pull ? { pullRequest: true } : {},
    ...(pull && ((raw.state ?? '').toLowerCase() === 'merged' || raw.merged === true || Boolean(raw.merged_at))
      ? { merged: true, ...(raw.merged_at ? { mergedAt: raw.merged_at } : {}) } : {}),
    ...(raw.draft ? { draft: true } : {}),
    ...(typeof raw.mergeable === 'boolean' ? { mergeable: raw.mergeable } : {}),
    ...(raw.updated_at ? { updatedAt: raw.updated_at } : {}),
  }
}
function commentsOf(rows: readonly RawComment[], agentLogin?: string, trustedMirrorBots?: readonly string[]): ForgeComment[] {
  const seen = new Set<number>()
  const walk = (list: readonly RawComment[], parent?: number): ForgeComment[] => list.flatMap(row => {
    const id = commentId(row.id)
    const reply = row.in_reply_to_id ?? parent
    const at = row.updated_at ?? row.created_at
    const line = row.line ?? row.new_line ?? row.old_line
    const where = row.path ? `${row.path}${line != null ? `:${line}` : ''}\n` : ''
    const actor = row.user?.login
      ? unwrapTwinProvenance({
          rawLogin: row.user.login,
          body: row.body,
          ...(agentLogin ? { agentLogin } : {}),
          ...(trustedMirrorBots?.length ? { trustedMirrorBots } : {}),
        }).effectiveLogin
      : ''
    const own = actor && (row.body || row.state) && !seen.has(id)
      ? [{ id, ...(row.id !== undefined ? { rawId: row.id } : {}), actor, text: `${where}${row.body ?? ''}`, ...(row.state ? { reviewState: row.state } : {}),
          ...(row.commit_id ? { commitId: row.commit_id } : {}),
          ...reply !== undefined && reply !== null ? { replyTo: commentId(reply) } : {}, ...at ? { at } : {} }]
      : []
    if (own.length) seen.add(id)
    return [...own, ...walk(row.reply ?? [], id)]
  })
  return walk(rows)
}

/**
 * Speaks the GitCode v5 API for one repository.
 * Issue updates use a form and repeat the title, because that update requires it. Pull-request writes use JSON.
 */
export class GitcodeForge implements Forge {
  readonly source = 'gitcode' as const
  readonly hostLabel = 'GitCode' as const
  readonly repository: string
  private readonly owner: string
  private readonly repo: string
  private readonly token: string
  private readonly trustedMirrorBots: readonly string[]
  private readonly externalCache: ExternalFileCache
  constructor(
    private readonly client: GitcodeClient,
    readonly login: string,
    target?: {
      repository?: string
      token?: string
      trustedMirrorBots?: readonly string[]
    },
    externalCache?: ExternalFileCache,
  ) {
    this.repository = target?.repository ?? ''
    const [owner = '', repo = ''] = this.repository.split('/')
    this.owner = owner
    this.repo = repo
    this.token = target?.token ?? ''
    this.trustedMirrorBots = target?.trustedMirrorBots ?? []
    this.externalCache = externalCache ?? new ExternalFileCache()
  }
  async defaultBranch(signal?: AbortSignal): Promise<string | undefined> {
    try {
      const raw = await this.client.get<{ default_branch?: string }>('', signal)
      const branch = raw?.default_branch?.trim()
      return branch || undefined
    } catch {
      return undefined
    }
  }
  async load(number: number, pull: boolean, signal?: AbortSignal): Promise<ForgeItem> {
    const raw = await this.client.get<RawItem>(pull ? `pulls/${number}` : `issues/${number}`, signal)
    return itemOf(raw, number, pull, this.login, this.trustedMirrorBots)
  }
  async comments(number: number, pull: boolean, signal?: AbortSignal): Promise<ForgeComment[]> {
    const rows = pull
      ? await this.client.list(`pulls/${number}/comments`, {}, signal)
      : await this.client.list(`issues/${number}/comments`, {}, signal)
    const notes = rows as RawComment[]
    if (pull) await locateGitcodeNotes(this.client, notes, signal)
    return commentsOf(notes, this.login, this.trustedMirrorBots)
  }
  async changedPaths(number: number, signal?: AbortSignal): Promise<string[]> {
    const files = await this.client.list(`pulls/${number}/files`, {}, signal)
    return files.flatMap(file => {
      const name = (file as { filename?: string }).filename
      return name ? [name] : []
    })
  }
  async hasRepositoryWrite(login: string, signal?: AbortSignal): Promise<boolean> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(login)) return false
    const path = `collaborators/${encodeURIComponent(login)}/permission`
    return confirmsRepositoryWrite(await this.client.get<unknown>(path, signal), login, this.source)
  }
  async maintainers(file = 'MAINTAINERS', signal?: AbortSignal): Promise<string> {
    return (await this.readFile(file, undefined, signal)) ?? ''
  }
  async comment(number: number, body: string, pull = false, signal?: AbortSignal): Promise<void> {
    if (pull) { await this.client.json('POST', `pulls/${number}/comments`, { body }, signal); return }
    await this.client.form('POST', `issues/${number}/comments`, { body }, signal)
  }
  async updateComment(commentIdValue: number | string, body: string, pull = false, signal?: AbortSignal): Promise<void> {
    if (pull) { await this.client.json('PATCH', `pulls/comments/${encodeURIComponent(String(commentIdValue))}`, { body }, signal); return }
    await this.client.form('PATCH', `issues/comments/${encodeURIComponent(String(commentIdValue))}`, { body }, signal)
  }
  async addAssignee(number: number, login: string, pull: boolean, signal?: AbortSignal): Promise<void> {
    if (pull) {
      const res = await this.client.json<RawItem | undefined>('POST', `pulls/${number}/assignees`, { assignees: login }, signal)
      if (res && (Array.isArray(res.assignees) || res.assignee !== undefined)) {
        const list = people(res)
        if (!list.some(person => person.login.toLowerCase() === login.toLowerCase())) {
          throw new Error(`GitCode did not assign @${login} to PR #${number} (the account may lack repository access)`)
        }
      }
      return
    }
    const item = await this.load(number, false, signal)
    const existing = item.assignees.map(person => person.login)
    const merged = existing.some(name => name.toLowerCase() === login.toLowerCase()) ? existing : [...existing, login]
    const res = await this.client.form<RawItem | undefined>('PATCH', `issues/${number}`, { title: item.title, assignee: merged.join(',') }, signal)
    if (res && (Array.isArray(res.assignees) || res.assignee !== undefined)) {
      const list = people(res)
      if (!list.some(person => person.login.toLowerCase() === login.toLowerCase())) {
        throw new Error(`GitCode did not assign @${login} to issue #${number} (the account may lack repository access)`)
      }
    }
  }
  async setLabels(number: number, add: string, remove: string, signal?: AbortSignal, pull = false): Promise<void> {
    const base = `${pull ? 'pulls' : 'issues'}/${number}/labels`
    const retryTransient = async (op: () => Promise<void>) => {
      const delays = [1_200, 2_500]
      for (let attempt = 0; ; attempt++) {
        try { await op(); return }
        catch (error) {
          const transient = error instanceof GitcodeError && (error.status === 429 || error.status >= 500)
          if (!transient || attempt >= delays.length || signal?.aborted) throw error
          await new Promise(resolve => setTimeout(resolve, delays[attempt]))
        }
      }
    }
    const addList = add ? add.split(',').map(s => s.trim()).filter(Boolean) : []
    const removeList = remove ? remove.split(',').map(s => s.trim()).filter(Boolean) : []
    const doAdd = async () => {
      if (!addList.length) return
      await retryTransient(async () => {
        try { await this.client.json('POST', base, addList, signal) }
        catch (error) {
          if (!(error instanceof GitcodeError) || (error.status !== 404 && error.status !== 422)) throw error
          for (const label of addList) {
            await this.client.json('POST', 'labels', { name: label, color: 'ededed' }, signal).catch(() => {})
          }
          await this.client.json('POST', base, addList, signal)
        }
      })
    }
    const doRemove = async () => {
      if (!removeList.length) return
      await Promise.all(removeList.map(label => retryTransient(async () => {
        try { await this.client.remove(`${base}/${encodeURIComponent(label)}`, signal) }
        catch (error) { if (!(error instanceof GitcodeError) || error.status !== 404) throw error }
      })))
    }
    // Execute add and remove concurrently so paired state transitions (e.g. +issue-check-passed / -issue-check-failed)
    // apply together without leaving stale conflicting labels behind on transient 429s.
    await Promise.all([doAdd(), doRemove()])
  }
  async closeIssue(number: number, _reason: 'completed' | 'not_planned' = 'not_planned', signal?: AbortSignal): Promise<void> {
    try {
      const item = await this.load(number, false, signal)
      if (item.state === 'closed') return
      await this.client.form('PATCH', `issues/${number}`, { title: item.title, state: 'close' }, signal)
    } catch (error) {
      if (!(error instanceof GitcodeError) || (error.status !== 422 && error.status !== 400)
        || (await this.load(number, false, signal)).state !== 'closed') throw error
    }
  }
  async closePull(number: number, signal?: AbortSignal): Promise<void> {
    await this.client.json('PATCH', `pulls/${number}`, { state: 'closed' }, signal)
  }
  async merge(number: number, expectedHeadSha?: string, signal?: AbortSignal): Promise<ForgeMerge> {
    if (expectedHeadSha) {
      const current = await this.load(number, true, signal)
      if (!current.head?.sha) return { merged: false, message: '无法确认当前 PR 的提交版本，请刷新后重试。' }
      if (current.head.sha !== expectedHeadSha) {
        return { merged: false, message: `Head commit moved to ${current.head.sha}; retry on the new commit.` }
      }
    }
    try {
      const raw = await this.client.json<ForgeMerge | string>('PUT', `pulls/${number}/merge`, { merge_method: 'merge', ...expectedHeadSha ? { sha: expectedHeadSha } : {} }, signal)
      if (typeof raw === 'string') return { unreadable: true }
      return raw ?? { unreadable: true }
    } catch (error) {
      if (error instanceof GitcodeError && error.status !== undefined && error.status >= 400 && error.status < 500) {
        return { merged: false, message: error.message }
      }
      throw error
    }
  }
  async readCommit(sha: string, signal?: AbortSignal) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return undefined
    return parseForgeCommit(await this.client.get<unknown>(`commits/${sha}`, signal), sha)
  }
  async checkStatus(number: number, signal?: AbortSignal): Promise<ForgeCheckStatus> {
    const raw = await this.client.get<RawItem>(`pulls/${number}`, signal)
    const status = (raw.pipeline_status ?? '').toLowerCase()
    if (!status) return { state: 'unknown' }
    if (status === 'success' || status === 'passed') return { state: 'success' }
    if (status === 'running' || status === 'pending' || status === 'created' || status === 'waiting_for_resource') return { state: 'pending', detail: status }
    if (status === 'failed' || status === 'failure' || status === 'canceled' || status === 'cancelled' || status === 'error') return { state: 'failure', detail: status }
    return { state: 'unknown', detail: status }
  }
  async failedCheckLogs(number: number, signal?: AbortSignal): Promise<{ jobName?: string; detail: string } | undefined> {
    // Never let third-party comments alone trigger automatic retries.
    const status = await this.checkStatus(number, signal).catch(() => ({ state: 'unknown' as const }))
    if (status.state !== 'failure') return undefined
    const comments = await this.comments(number, true, signal).catch(() => [] as ForgeComment[])
    for (let i = comments.length - 1; i >= 0; i--) {
      if (comments[i]?.actor.toLowerCase() !== 'cann-robot') continue
      const text = comments[i]?.text ?? ''
      if (/(?:FAILURE|FAILED|compile_failed|pipeline.*fail|编译失败|门禁失败)/i.test(text)) {
        const jobMatch = /(?:job|任务|检查项)[:：\s`|]+([A-Za-z0-9_./() -]{2,80})/i.exec(text)
        return {
          ...(jobMatch?.[1]?.trim() ? { jobName: jobMatch[1].trim() } : {}),
          detail: text.slice(0, 3000),
        }
      }
    }
    return { jobName: 'gitcode-pipeline', detail: status.detail ?? 'GitCode pipeline failed' }
  }
  async rerunFailedChecks(number: number, signal?: AbortSignal): Promise<boolean> {
    // Attempt native GitCode pipeline retry endpoint first; fail open cleanly if host does not expose it
    try {
      await this.client.json('POST', `pulls/${number}/pipeline/retry`, {}, signal)
      return true
    } catch {
      return false
    }
  }
  async readFile(path: string, ref?: string, signal?: AbortSignal): Promise<string | undefined> {
    const parsed = parseRosterPath(path)
    if (parsed?.external) {
      const effectiveRef = parsed.ref ?? ref
      if (/\.ya?ml$/i.test(parsed.path)) return gitcodeFile(this.client, path, effectiveRef, signal)
      const cacheKey = `gitcode:ext:${parsed.repository}:${parsed.path}@${effectiveRef ?? ''}`
      return this.externalCache.getOrFetch(cacheKey, () => gitcodeFile(this.client, path, effectiveRef, signal))
    }
    return gitcodeFile(this.client, path, ref, signal)
  }
  async listPage(options: ForgeListPageOptions, signal?: AbortSignal): Promise<ForgeListPage> {
    const perPage = Math.min(100, Math.max(10, Math.ceil((options.perPage ?? 100) / 2)))
    const page = Math.max(1, options.page ?? 1)
    const sort = options.sort ?? 'updated'
    // GitCode's `/issues` & `/pulls` endpoints may ignore `since`; when `since` is set,
    // request newest-first (`desc`) and enforce client-side `updatedAt >= since` filtering
    // so incremental sync never misses recent updates or re-ingests stale historical items.
    const sinceMs = options.since ? Date.parse(options.since) : Number.NaN
    const direction = Number.isFinite(sinceMs) ? 'desc' : (options.direction ?? 'desc')
    const params = new URLSearchParams({
      state: 'all',
      sort,
      direction,
      per_page: String(perPage),
      page: String(page),
      ...(options.since ? { since: options.since } : {}),
    })
    const query = params.toString()
    type ExtendedRaw = Omit<RawItem, 'head'> & {
      created_at?: string
      updated_at?: string
      html_url?: string
      head?: { sha?: string; ref?: string; repo?: { full_name?: string; path_with_namespace?: string } | null } | null
      base?: { ref?: string } | null
    }
    // Do not swallow transient API/rate-limit errors so CorpusSync preserves its cursor and retries cleanly.
    const [issuesRaw, pullsRaw] = await Promise.all([
      this.client.get<ExtendedRaw[]>(`issues?${query}`, signal),
      this.client.get<ExtendedRaw[]>(`pulls?${query}`, signal),
    ])
    const issues = Array.isArray(issuesRaw) ? issuesRaw : []
    const pulls = Array.isArray(pullsRaw) ? pullsRaw : []
    const toItem = (raw: ExtendedRaw, pull: boolean): CorpusItem => {
      const normalized = gitcodeState(raw.state)
      const state = pull && (raw.state ?? '').toLowerCase() === 'merged' ? 'merged' : normalized === 'open' ? 'open' : 'closed'
      const prov = unwrapTwinProvenance({
        rawLogin: raw.user?.login ?? '',
        body: raw.body,
        ...(this.login ? { agentLogin: this.login } : {}),
        ...(this.trustedMirrorBots.length ? { trustedMirrorBots: this.trustedMirrorBots } : {}),
      })
      const assigneeLogins = people(raw).map(p => p.login).filter(Boolean)
      return {
        number: Number(raw.number ?? 0),
        pull,
        title: raw.title ?? '',
        body: raw.body ?? '',
        state,
        author: prov.effectiveLogin,
        labels: (raw.labels ?? []).flatMap(label => typeof label === 'string' ? [label] : label.name ? [label.name] : []),
        ...(Array.isArray(raw.assignees) || raw.assignee !== undefined ? { assignees: assigneeLogins } : {}),
        ...(raw.created_at ? { createdAt: raw.created_at } : {}),
        ...(raw.updated_at ? { updatedAt: raw.updated_at } : {}),
        ...(raw.head?.ref ? { headRef: raw.head.ref } : {}),
        ...(raw.base?.ref ? { baseRef: raw.base.ref } : {}),
        ...(raw.head?.sha ? { headSha: raw.head.sha } : {}),
        ...(raw.html_url ? { url: raw.html_url } : {}),
      }
    }
    // Issues and PRs paginate independently. An old PR must not stop a full page
    // of recent Issues from advancing, or vice versa.
    const recentPage = (rows: ExtendedRaw[], pull: boolean) => {
      const items = rows.map(row => toItem(row, pull)).filter(item => {
        if (!(item.number > 0)) return false
        if (!Number.isFinite(sinceMs) || !item.updatedAt) return true
        const itemMs = Date.parse(item.updatedAt)
        return !Number.isFinite(itemMs) || itemMs >= sinceMs
      })
      return { items, hasMore: rows.length >= perPage && (sort !== 'updated' || items.length === rows.length) }
    }
    const issuePage = recentPage(issues, false)
    const pullPage = recentPage(pulls, true)
    return { items: [...issuePage.items, ...pullPage.items], hasMore: issuePage.hasMore || pullPage.hasMore }
  }
  async listRecent(limit: number, signal?: AbortSignal): Promise<CorpusItem[]> {
    const { items } = await this.listPage({ page: 1, perPage: Math.min(100, Math.max(10, limit)), sort: 'updated', direction: 'desc' }, signal)
    return items.slice(0, limit)
  }
  async listDirectory(path: string, ref?: string, signal?: AbortSignal): Promise<ForgeEntry[]> {
    const parsed = parseRosterPath(path)
    if (parsed?.external) {
      const encoded = parsed.path.split('/').filter(Boolean).map(encodeURIComponent).join('/')
      const effectiveRef = parsed.ref ?? ref
      const query = effectiveRef ? `?ref=${encodeURIComponent(effectiveRef)}` : ''
      let listed: RawEntry[] | RawEntry
      try { listed = await this.client.getRepo<RawEntry[] | RawEntry>(parsed.owner, parsed.repo, `contents/${encoded}${query}`, signal) }
      catch (error) { if (error instanceof GitcodeError && error.status === 404) return []; throw error }
      if (!Array.isArray(listed)) throw new Error(`${path} is not a directory`)
      return listed.flatMap(item => item.name
        ? [{ name: item.name, path: item.path || `${parsed.path.replace(/\/+$/, '')}/${item.name}`, type: item.type === 'dir' ? 'dir' as const : 'file' as const }]
        : [])
    }
    const encoded = path.split('/').filter(Boolean).map(encodeURIComponent).join('/')
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : ''
    let listed: RawEntry[] | RawEntry
    try { listed = await this.client.get<RawEntry[] | RawEntry>(`contents/${encoded}${query}`, signal) }
    catch (error) { if (error instanceof GitcodeError && error.status === 404) return []; throw error }
    if (!Array.isArray(listed)) throw new Error(`${path} is not a directory`)
    return listed.flatMap(item => item.name
      ? [{ name: item.name, path: item.path || `${path.replace(/\/+$/, '')}/${item.name}`, type: item.type === 'dir' ? 'dir' as const : 'file' as const }]
      : [])
  }
  async loadOpenPull(number: number, signal?: AbortSignal): Promise<ForgePullDetail | undefined> {
    return loadGitcodePull(this.client, number, signal)
  }
  async pullFiles(number: number, signal?: AbortSignal): Promise<ReviewFile[]> {
    return gitcodeFiles(this.client, number, signal)
  }
  async reviewHistory(number: number, signal?: AbortSignal): Promise<ForgeReviewHistory> {
    const notes = await gitcodeNotes(this.client, number, signal)
    const markers = notes.map(note => note.body)
    const history = earlierReviews(
      notes.filter(note => !note.path).map(note => ({ body: note.body, commit_id: note.commit })),
      notes.flatMap(note => note.path ? [{ path: note.path, line: note.line ?? null, body: note.body }] : []),
    )
    return { markers, history, discussion: markers }
  }
  async publishReview(number: number, headSha: string, post: ReviewPost, files: readonly ReviewFile[], signal?: AbortSignal): Promise<number> {
    return publishGitcodeReview(this.client, number, post.body, post.comments, files, signal, headSha)
  }
  async prepareReviewWorktree(stateDir: string, number: number, headSha: string, _prepareCmd: string, signal?: AbortSignal): Promise<string> {
    if (!this.owner || !this.repo || !this.token) throw new Error('GitCode review checkout requires repository and token')
    const mirror = await gitcodeMirror(stateDir, this.owner, this.repo, this.token, signal, this.client.host)
    const dir = join(stateDir, 'review-worktrees', `gitcode-${number}`)
    await reviewWorktree(mirror, dir, headSha, undefined, signal, gitcodeGitEnv(this.token))
    return dir
  }
}
