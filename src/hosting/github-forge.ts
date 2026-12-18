/** GitHub implementation of the provider-neutral Forge repository contract, backed by `Commands` (`gh`). */
import { join } from 'node:path'
import { z } from 'zod'
import type { CorpusItem } from '../analysis/retrieve.ts'
import { CliError, type Commands } from '../infra/commands.ts'
import { reviewRepo, reviewWorktree } from '../plugins/review/claude.ts'
import { earlierReviews, type ReviewPost } from '../plugins/review/format.ts'
import type { ReviewFile } from '../plugins/review/registry.ts'
import { redactSandboxOutput } from '../plugins/auto-responder/verify.ts'
import { confirmsRepositoryWrite, parseForgeCommit } from './forge.ts'
import type { Forge, ForgeCheckStatus, ForgeComment, ForgeEntry, ForgeItem, ForgeListPage, ForgeListPageOptions, ForgeMerge, ForgePullDetail, ForgeReviewHistory } from './forge.ts'
import { ExternalFileCache, parseRosterPath } from './roster.ts'

const Person = z.object({ login: z.string() })
const ItemSchema = z.object({
  milestone: z.object({ title: z.string() }).nullish(),
  additions: z.number().nullish(),
  deletions: z.number().nullish(),
  number: z.number(),
  title: z.string(),
  body: z.string().nullish(),
  state: z.string().optional(),
  merged: z.boolean().optional(),
  merged_at: z.string().nullable().optional(),
  merge_commit_sha: z.string().nullish(),
  user: Person,
  labels: z.array(z.object({ name: z.string() })).nullish(),
  assignees: z.array(Person).nullish(),
  head: z.object({ sha: z.string(), ref: z.string().optional(), repo: z.object({ full_name: z.string().optional() }).nullish() }).optional(),
  base: z.object({ ref: z.string().optional(), sha: z.string().optional() }).nullish(),
  maintainer_can_modify: z.boolean().optional(),
  pull_request: z.unknown().optional(),
  draft: z.boolean().optional(),
  mergeable: z.boolean().nullish(),
  updated_at: z.string().nullish(),
})
const PullDetailSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().optional(),
  body: z.string().nullish(),
  state: z.string(),
  user: z.object({ login: z.string() }).nullish(),
  head: z.object({ sha: z.string() }),
  base: z.object({ sha: z.string() }),
})
const FileSchema = z.object({ filename: z.string(), status: z.string(), patch: z.string().optional() })
const ReviewSchema = z.object({ id: z.number().int().optional(), body: z.string().nullish(), commit_id: z.string().optional() })
const CommentSchema = z.object({
  commit_id: z.string().nullish(),
  state: z.string().nullish(),
  id: z.number(),
  body: z.string().nullish(),
  user: Person.nullish(),
  in_reply_to_id: z.number().nullish(),
  path: z.string().nullish(),
  line: z.number().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  submitted_at: z.string().nullish(),
  pull_request_review_id: z.number().int().optional(),
})
const EntrySchema = z.object({ name: z.string(), path: z.string(), type: z.string() })

/** Speaks the GitHub REST API via `Commands` (`gh`) for the deployment's configured GitHub repository. */
export class GithubForge implements Forge {
  readonly source = 'github' as const
  readonly hostLabel = 'GitHub' as const
  private readonly externalCache: ExternalFileCache
  constructor(private readonly commands: () => Commands, externalCache?: ExternalFileCache) {
    this.externalCache = externalCache ?? new ExternalFileCache()
  }
  get repository(): string { return this.commands().deployment?.githubRepository ?? this.commands().deployment?.repository ?? '' }
  get login(): string { return this.commands().deployment?.github?.login ?? '' }
  private call(signal?: AbortSignal): Commands {
    const cmds = this.commands()
    return signal && typeof cmds.withSignal === 'function' ? cmds.withSignal(signal) : cmds
  }

  async defaultBranch(signal?: AbortSignal): Promise<string | undefined> {
    try {
      const raw = await this.call(signal).api(z.object({ default_branch: z.string().optional() }), '')
      const branch = raw.default_branch?.trim()
      return branch || undefined
    } catch {
      return undefined
    }
  }

  async load(number: number, pull: boolean, signal?: AbortSignal): Promise<ForgeItem> {
    const raw = await this.call(signal).api(ItemSchema, pull ? `pulls/${number}` : `issues/${number}`)
    return {
      ...(raw.additions != null && raw.deletions != null ? { additions: raw.additions, deletions: raw.deletions } : {}),
      ...(raw.milestone ? { milestone: raw.milestone } : {}),
      number: raw.number,
      title: raw.title,
      body: raw.body ?? '',
      state: raw.state ?? 'open',
      user: raw.user,
      labels: raw.labels ?? [],
      assignees: raw.assignees ?? [],
      ...raw.head ? { head: { sha: raw.head.sha, ...(raw.head.ref ? { ref: raw.head.ref } : {}) } } : {},
      ...raw.base?.ref ? { baseRef: raw.base.ref } : {},
      ...raw.base?.sha ? { baseSha: raw.base.sha } : {},
      ...raw.merge_commit_sha ? { mergeCommitSha: raw.merge_commit_sha } : {},
      ...raw.head?.repo?.full_name ? { headRepo: raw.head.repo.full_name } : {},
      ...raw.maintainer_can_modify !== undefined ? { maintainerCanModify: raw.maintainer_can_modify } : {},
      ...(pull || raw.pull_request ? { pullRequest: true } : {}),
      ...(pull && (raw.merged === true || Boolean(raw.merged_at))
        ? { merged: true, ...(raw.merged_at ? { mergedAt: raw.merged_at } : {}) } : {}),
      ...(raw.draft ? { draft: true } : {}),
      ...(typeof raw.mergeable === 'boolean' ? { mergeable: raw.mergeable } : {}),
      ...(raw.updated_at ? { updatedAt: raw.updated_at } : {}),
    }
  }
  async comments(number: number, pull: boolean, signal?: AbortSignal): Promise<ForgeComment[]> {
    const commands = this.call(signal)
    const paths = [`issues/${number}/comments?per_page=100`, ...pull ? [`pulls/${number}/comments?per_page=100`, `pulls/${number}/reviews?per_page=100`] : []]
    const listed = (await Promise.all(paths.map(path => commands.pages(CommentSchema, path)))).flat()
    return listed.flatMap(comment => {
      if (!comment.user || (!comment.body && !comment.state)) return []
      const where = comment.path ? `${comment.path}${comment.line != null ? `:${comment.line}` : ''}\n` : ''
      const at = (pull ? comment.submitted_at : comment.updated_at) ?? comment.created_at ?? undefined
      return [{ id: comment.id, rawId: comment.id, actor: comment.user.login, text: `${where}${comment.body ?? ''}`,
        ...(comment.commit_id ? { commitId: comment.commit_id } : {}),
        ...(comment.state ? { reviewState: comment.state } : {}),
        ...comment.in_reply_to_id ? { replyTo: comment.in_reply_to_id } : {}, ...at ? { at } : {} }]
    })
  }
  async changedPaths(number: number, signal?: AbortSignal): Promise<string[]> {
    return (await this.call(signal).pages(z.object({ filename: z.string() }), `pulls/${number}/files?per_page=100`)).map(file => file.filename)
  }
  async hasRepositoryWrite(login: string, signal?: AbortSignal): Promise<boolean> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(login)) return false
    const path = `collaborators/${encodeURIComponent(login)}/permission`
    return confirmsRepositoryWrite(await this.call(signal).api(z.unknown(), path), login, this.source)
  }
  async maintainers(file = 'MAINTAINERS', signal?: AbortSignal): Promise<string> {
    return (await this.readFile(file, undefined, signal)) ?? ''
  }
  async comment(number: number, body: string, _pull = false, signal?: AbortSignal): Promise<void> {
    const cmds = this.call(signal)
    if (typeof cmds.post === 'function') await cmds.post(`issues/${number}/comments`, { body })
    else await cmds.api(`issues/${number}/comments`, '--method', 'POST', '-f', `body=${body}`)
  }
  async updateComment(commentId: number | string, body: string, _pull = false, signal?: AbortSignal): Promise<void> {
    await this.call(signal).api(`issues/comments/${commentId}`, '--method', 'PATCH', '-f', `body=${body}`)
  }
  async addAssignee(number: number, login: string, _pull: boolean, signal?: AbortSignal): Promise<void> {
    const raw = await this.call(signal).post(`issues/${number}/assignees`, { assignees: [login] })
    if (!raw?.trim()) return
    let parsed: { assignees?: { login?: string }[] } | undefined
    try { parsed = JSON.parse(raw) as { assignees?: { login?: string }[] } } catch { return }
    if (Array.isArray(parsed?.assignees) && !parsed.assignees.some(person => person.login?.toLowerCase() === login.toLowerCase())) {
      throw new Error(`GitHub did not assign @${login} to #${number} (the account may lack repository triage/write access)`)
    }
  }
  async setLabels(number: number, add: string, remove: string, signal?: AbortSignal): Promise<void> {
    const commands = this.call(signal)
    const addList = [...new Set(add.split(',').map(s => s.trim()).filter(Boolean))]
    for (const label of addList) {
      try { await commands.api(`issues/${number}/labels`, '--method', 'POST', '-f', `labels[]=${label}`) }
      catch (error) {
        if (!(error instanceof CliError) || (error.code !== 404 && error.code !== 422)) throw error
        await commands.api('labels', '--method', 'POST', '-f', `name=${label}`, '-f', 'color=ededed', '-f', 'description=Issue content check').catch(() => {})
        await commands.api(`issues/${number}/labels`, '--method', 'POST', '-f', `labels[]=${label}`)
      }
    }
    const removeList = [...new Set(remove.split(',').map(s => s.trim()).filter(Boolean))]
    for (const label of removeList) {
      try { await commands.api(`issues/${number}/labels/${encodeURIComponent(label)}`, '--method', 'DELETE') }
      catch (error) { if (!(error instanceof CliError) || error.code !== 404) throw error }
    }
  }
  async closeIssue(number: number, reason: 'completed' | 'not_planned' = 'not_planned', signal?: AbortSignal): Promise<void> {
    try { await this.call(signal).patch(`issues/${number}`, { state: 'closed', state_reason: reason }) }
    catch (error) {
      if (!(error instanceof CliError) || error.code !== 422 || (await this.load(number, false, signal)).state !== 'closed') throw error
    }
  }
  async closePull(number: number, signal?: AbortSignal): Promise<void> {
    await this.call(signal).patch(`pulls/${number}`, { state: 'closed' })
  }
  async merge(number: number, expectedHeadSha?: string, signal?: AbortSignal): Promise<ForgeMerge> {
    let raw: string
    try {
      raw = await this.call(signal).put(`pulls/${number}/merge`, expectedHeadSha ? { sha: expectedHeadSha } : {})
    } catch (error) {
      if (error instanceof CliError && error.code !== undefined && error.code >= 400 && error.code < 500) {
        return { merged: false, message: error.message }
      }
      throw error
    }
    try { return JSON.parse(raw) as ForgeMerge }
    catch { return { unreadable: true } }
  }
  async readCommit(sha: string, signal?: AbortSignal) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return undefined
    return parseForgeCommit(await this.call(signal).api(z.unknown(), `commits/${sha}`), sha)
  }
  async checkStatus(number: number, signal?: AbortSignal): Promise<ForgeCheckStatus> {
    const cmds = this.call(signal)
    const pr = await this.load(number, true, signal)
    const sha = pr.head?.sha
    if (!sha) return { state: 'unknown' }
    const [runsRes, statusRes] = await Promise.all([
      cmds.api(z.object({ total_count: z.number().optional(), check_runs: z.array(z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullable().optional() })) }), `commits/${sha}/check-runs?per_page=100`).catch(() => undefined),
      cmds.api(z.object({ total_count: z.number().optional(), state: z.string().optional(), statuses: z.array(z.object({ context: z.string(), state: z.string() })) }), `commits/${sha}/status?per_page=100`).catch(() => undefined),
    ])
    if (!runsRes || !statusRes) return { state: 'unknown' }
    const runs = runsRes.check_runs
    const statuses = statusRes.statuses
    if ((runsRes.total_count ?? 0) > runs.length || (statusRes.total_count ?? 0) > statuses.length) return { state: 'unknown' }
    if (!runs.length && !statuses.length) return { state: 'unknown' }
    const failedRuns = runs.filter(run => run.status === 'completed' && !['success', 'neutral', 'skipped'].includes((run.conclusion ?? '').toLowerCase()))
    const failedStatuses = statuses.filter(st => ['failure', 'error'].includes(st.state.toLowerCase()))
    if (failedRuns.length || failedStatuses.length) {
      const names = [...failedRuns.map(run => run.name), ...failedStatuses.map(st => st.context)].slice(0, 5)
      return { state: 'failure', detail: names.join(', ') }
    }
    const pendingRuns = runs.filter(run => run.status !== 'completed')
    const pendingStatuses = statuses.filter(st => st.state.toLowerCase() === 'pending')
    if (pendingRuns.length || pendingStatuses.length) {
      const names = [...pendingRuns.map(run => run.name), ...pendingStatuses.map(st => st.context)].slice(0, 5)
      return { state: 'pending', detail: names.join(', ') }
    }
    if (statuses.length && statusRes.state !== 'success') return { state: 'unknown' }
    if (!runs.some(run => run.conclusion === 'success') && !statuses.some(st => st.state === 'success')) return { state: 'unknown' }
    return { state: 'success' }
  }
  async rerunFailedChecks(number: number, signal?: AbortSignal): Promise<boolean> {
    try {
      const pr = await this.load(number, true, signal)
      const sha = pr.head?.sha
      if (!sha) return false
      const Runs = z.object({ workflow_runs: z.array(z.object({ id: z.number(), conclusion: z.string().nullable().optional() })).default([]) })
      const listed = await this.call(signal).api(Runs, `actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=10`)
      const failed = listed.workflow_runs.filter(r => r.conclusion === 'failure' || r.conclusion === 'timed_out')
      for (const run of failed.slice(0, 3)) {
        await this.call(signal).api(z.unknown(), `actions/runs/${run.id}/rerun-failed-jobs`, '-X', 'POST')
      }
      return failed.length > 0
    } catch {
      return false
    }
  }
  async failedCheckLogs(number: number, signal?: AbortSignal): Promise<{ jobName?: string; detail: string } | undefined> {
    try {
      const cmds = this.call(signal)
      const pr = await this.load(number, true, signal)
      const sha = pr.head?.sha
      if (!sha) return undefined
      const CheckRunSchema = z.object({
        check_runs: z.array(z.object({
          name: z.string(),
          status: z.string(),
          conclusion: z.string().nullable().optional(),
          output: z.object({
            title: z.string().nullable().optional(),
            summary: z.string().nullable().optional(),
            text: z.string().nullable().optional(),
          }).nullish(),
        })).default([]),
      })
      const runsRes = await cmds.api(CheckRunSchema, `commits/${sha}/check-runs?per_page=100`).catch(() => ({ check_runs: [] }))
      const failing = runsRes.check_runs.filter(r => r.status === 'completed' && ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'error'].includes((r.conclusion ?? '').toLowerCase()))
      let jobName = failing[0]?.name
      const parts: string[] = []
      for (const run of failing.slice(0, 3)) {
        const meta = [run.output?.title, run.output?.summary, run.output?.text].filter((s): s is string => Boolean(s?.trim())).join('\n')
        if (meta) parts.push(`[${run.name}] ${meta.slice(0, 800)}`)
      }
      // Best-effort fetch of failed GitHub Actions job steps & log tail for richer rule matching.
      const WorkflowRuns = z.object({ workflow_runs: z.array(z.object({ id: z.number(), conclusion: z.string().nullable().optional() })).default([]) })
      const wf = await cmds.api(WorkflowRuns, `actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=5`).catch(() => ({ workflow_runs: [] }))
      const failedRun = wf.workflow_runs.find(r => ['failure', 'timed_out', 'startup_failure'].includes((r.conclusion ?? '').toLowerCase()))
      if (failedRun) {
        const Jobs = z.object({
          jobs: z.array(z.object({
            id: z.number(),
            name: z.string(),
            conclusion: z.string().nullable().optional(),
            steps: z.array(z.object({ name: z.string(), conclusion: z.string().nullable().optional() })).optional(),
          })).default([]),
        })
        const jobsRes = await cmds.api(Jobs, `actions/runs/${failedRun.id}/jobs?per_page=20`).catch(() => ({ jobs: [] }))
        const failedJob = jobsRes.jobs.find(j => ['failure', 'timed_out'].includes((j.conclusion ?? '').toLowerCase()))
        if (failedJob) {
          if (!jobName) jobName = failedJob.name
          const badSteps = (failedJob.steps ?? []).filter(s => s.conclusion === 'failure' || s.conclusion === 'timed_out').map(s => s.name)
          if (badSteps.length) parts.push(`Failed steps (${failedJob.name}): ${badSteps.join(', ')}`)
          const rawLog = await cmds.api(`actions/jobs/${failedJob.id}/logs`).catch(() => '')
          if (rawLog) {
            // Strip ANSI escape codes and ISO timestamps, keep error lines + tail.
            const cleaned = rawLog
              .replace(/\x1b\[[0-9;]*m/g, '')
              .split(/\r?\n/)
              .map(line => line.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z\s*/, ''))
              .filter(line => line.trim() && !line.startsWith('##[group]') && !line.startsWith('##[endgroup]'))
            const errorLines = cleaned.filter(line => /(?:##\[error\]|error\s+TS\d+|FAIL\b|AssertionError|TypeError|ReferenceError|SyntaxError|ETIMEDOUT|ECONNRESET|No space left|Process completed with exit code)/i.test(line))
            const snippet = (errorLines.length ? errorLines.slice(-25) : cleaned.slice(-30)).join('\n')
            if (snippet.trim()) parts.push(snippet)
          }
        }
      }
      if (!parts.length && !jobName) return undefined
      return {
        ...(jobName ? { jobName } : {}),
        detail: redactSandboxOutput(parts.join('\n\n')).slice(0, 2200),
      }
    } catch {
      return undefined
    }
  }
  async readFile(path: string, ref?: string, signal?: AbortSignal): Promise<string | undefined> {
    const parsed = parseRosterPath(path)
    if (parsed?.external) {
      const effectiveRef = parsed.ref ?? ref
      const cacheKey = `github:ext:${parsed.repository}:${parsed.path}@${effectiveRef ?? ''}`
      const read = async () => {
        try { return await this.call(signal).readRepoFile(parsed.repository, parsed.path, effectiveRef) }
        catch (error) { if (error instanceof CliError && error.code === 404) return undefined; throw error }
      }
      return /\.ya?ml$/i.test(parsed.path) ? read() : this.externalCache.getOrFetch(cacheKey, read)
    }
    const encoded = path.split('/').filter(Boolean).map(encodeURIComponent).join('/')
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : ''
    try { return await this.call(signal).api(`contents/${encoded}${query}`, '-H', 'Accept: application/vnd.github.raw') }
    catch (error) { if (error instanceof CliError && error.code === 404) return undefined; throw error }
  }
  async listPage(options: ForgeListPageOptions, signal?: AbortSignal): Promise<ForgeListPage> {
    const perPage = Math.min(100, Math.max(10, options.perPage ?? 100))
    const page = Math.max(1, options.page ?? 1)
    const sort = options.sort ?? 'updated'
    const direction = options.direction ?? 'desc'
    const Row = z.object({
      number: z.number(),
      title: z.string().default(''),
      body: z.string().nullable().optional(),
      state: z.string().default('open'),
      user: z.object({ login: z.string() }).nullable().optional(),
      labels: z.array(z.object({ name: z.string() })).optional().default([]),
      assignees: z.array(z.object({ login: z.string() })).nullish(),
      pull_request: z.object({ merged_at: z.string().nullable().optional() }).nullable().optional(),
      updated_at: z.string().optional(),
      html_url: z.string().optional(),
    })
    const params = new URLSearchParams({
      state: 'all',
      sort,
      direction,
      per_page: String(perPage),
      page: String(page),
      ...(options.since ? { since: options.since } : {}),
    })
    const rows = await this.call(signal).api(z.array(Row), `issues?${params.toString()}`)
    const items = rows.map(row => {
      const assignees = (row.assignees ?? []).map(a => a.login).filter(Boolean)
      return {
        number: row.number,
        pull: Boolean(row.pull_request),
        title: row.title,
        body: row.body ?? '',
        state: row.pull_request?.merged_at ? 'merged' as const : row.state === 'open' ? 'open' as const : 'closed' as const,
        author: row.user?.login ?? '',
        labels: row.labels.map(label => label.name),
        ...(Array.isArray(row.assignees) ? { assignees } : {}),
        ...(row.updated_at ? { updatedAt: row.updated_at } : {}),
        ...(row.html_url ? { url: row.html_url } : {}),
      }
    })
    return { items, hasMore: rows.length >= perPage }
  }
  async listRecent(limit: number, signal?: AbortSignal): Promise<CorpusItem[]> {
    const { items } = await this.listPage({ page: 1, perPage: Math.min(100, Math.max(10, limit)), sort: 'updated', direction: 'desc' }, signal)
    return items.slice(0, limit)
  }
  async listDirectory(path: string, ref?: string, signal?: AbortSignal): Promise<ForgeEntry[]> {
    const parsed = parseRosterPath(path)
    if (parsed?.external) {
      const effectiveRef = parsed.ref ?? ref
      let listed: z.infer<typeof EntrySchema>[] | Record<string, unknown>
      try { listed = await this.call(signal).listRepoDirectory(z.union([z.array(EntrySchema), z.looseObject({})]), parsed.repository, parsed.path, effectiveRef) }
      catch (error) { if (error instanceof CliError && error.code === 404) return []; throw error }
      if (!Array.isArray(listed)) throw new Error(`${path} is not a directory`)
      return listed.map(item => ({ name: item.name, path: item.path, type: item.type === 'dir' ? 'dir' : 'file' }))
    }
    const encoded = path.split('/').filter(Boolean).map(encodeURIComponent).join('/')
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : ''
    let listed: z.infer<typeof EntrySchema>[] | Record<string, unknown>
    try { listed = await this.call(signal).api(z.union([z.array(EntrySchema), z.looseObject({})]), `contents/${encoded}${query}`) }
    catch (error) { if (error instanceof CliError && error.code === 404) return []; throw error }
    if (!Array.isArray(listed)) throw new Error(`${path} is not a directory`)
    return listed.map(item => ({ name: item.name, path: item.path, type: item.type === 'dir' ? 'dir' : 'file' }))
  }
  async loadOpenPull(number: number, signal?: AbortSignal): Promise<ForgePullDetail | undefined> {
    const pull = await this.call(signal).api(PullDetailSchema, `pulls/${number}`)
    if (pull.state !== 'open') return undefined
    return { number: pull.number, title: pull.title ?? '', body: pull.body ?? '', head: pull.head.sha, base: pull.base.sha, state: 'open', ...(pull.user?.login ? { author: pull.user.login } : {}) }
  }
  async pullFiles(number: number, signal?: AbortSignal): Promise<ReviewFile[]> {
    return this.call(signal).pages(FileSchema, `pulls/${number}/files?per_page=100`)
  }
  async reviewHistory(number: number, signal?: AbortSignal): Promise<ForgeReviewHistory> {
    const commands = this.call(signal)
    const [reviews, lines, notes] = await Promise.all([
      commands.pages(ReviewSchema, `pulls/${number}/reviews?per_page=100`),
      commands.pages(CommentSchema, `pulls/${number}/comments?per_page=100`),
      commands.pages(z.object({ body: z.string().nullish() }), `issues/${number}/comments?per_page=100`),
    ])
    const markers = reviews.map(item => item.body ?? '')
    const history = earlierReviews(reviews, lines.flatMap(item => item.path ? [{ pull_request_review_id: item.pull_request_review_id, path: item.path, line: item.line, body: item.body }] : []))
    const discussion = [...markers, ...lines.map(item => item.body ?? ''), ...notes.map(item => item.body ?? '')]
    return { markers, history, discussion }
  }
  async publishReview(number: number, headSha: string, post: ReviewPost, _files: readonly ReviewFile[], signal?: AbortSignal): Promise<number> {
    const commands = this.call(signal)
    const path = `pulls/${number}/reviews`
    const body = { commit_id: headSha, event: 'COMMENT' as const, body: post.body }
    try {
      await commands.post(path, { ...body, ...(post.comments.length ? { comments: post.comments } : {}) })
      return post.comments.length
    } catch (error) {
      if (!(error instanceof CliError) || (error.code !== 400 && error.code !== 422) || !post.comments.length) throw error
      await commands.post(path, body)
      return 0
    }
  }
  async prepareReviewWorktree(stateDir: string, number: number, headSha: string, prepareCmd: string, signal?: AbortSignal): Promise<string> {
    const { repo, ssh } = reviewRepo(prepareCmd)
    if (!repo) throw new Error('The review checkout is not configured')
    const dir = join(stateDir, 'review-worktrees', String(number))
    await reviewWorktree(repo, dir, headSha, ssh, signal)
    return dir
  }
}
