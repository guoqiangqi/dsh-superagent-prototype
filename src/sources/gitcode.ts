/** GitCode source kind and plugin. It polls one repository and uses the same triage and mention hooks as GitHub. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { sameName } from '../infra/text.ts'
import { KV } from '../kv.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'
import { cursorAt, pause, pollThreads } from './poll.ts'
import { clientOf, gitcodeLink, sendGitcode } from './gitcode-channel.ts'
import { gitcodeThreadContext } from './gitcode-read.ts'
import { adoptGitcodePull } from './gitcode-pr.ts'
import { gitcodeBranchCiTrigger, gitcodeCiTrigger, gitcodeCommentTrigger, gitcodePage, SOURCE, type GitcodeNote } from './gitcode-trigger.ts'

const GitcodeConfigSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  token: z.string().default(''),
  login: z.string().trim().regex(/^([A-Za-z0-9][A-Za-z0-9-]{0,38})?$/).default(''),
  pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false),
  observePulls: z.boolean().default(false),
  observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false),
}).strict()
export type GitcodeConfig = z.infer<typeof GitcodeConfigSchema>
const ready = (config: GitcodeConfig): boolean => !!(config.repository && config.token && config.login)
interface RawUser { login?: string }
interface RawIssue {
  number?: number
  title?: string
  body?: string | null
  state?: string
  user?: RawUser | null
  html_url?: string
  created_at?: string
  updated_at?: string
  head?: { sha?: string; ref?: string }
  pipeline_status?: string
}
interface RawComment {
  id?: number | string
  body?: string | null
  user?: RawUser | null
  created_at?: string
  updated_at?: string
  html_url?: string
  path?: string | null
  comment_type?: string
  target?: { issue?: { number?: number; nubmer?: number } }
}

export const gitcodeKind: SourceKind<GitcodeConfig> = {
  kind: SOURCE,
  title: { zh: 'GitCode', en: 'GitCode' },
  description: { zh: '智能体的 GitCode 仓库。和 GitHub 同时开着或只开一个都由这块的开关决定。@ 会进来；新 Issue、新 PR 和普通评论各自有开关。',
    en: 'The agent\'s GitCode repository. This switch and the GitHub switch are independent. Mentions arrive either way; new issues, new pull requests and other comments each have their own switch.' },
  schema: GitcodeConfigSchema,
  fields: [
    { key: 'repository', type: 'text', pattern: '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+', label: { zh: 'GitCode 仓库', en: 'GitCode repository' },
      hint: { zh: '写作 owner/name。保存后从这一刻开始读，不补读以前的。', en: 'Written owner/name. Reading starts when this is saved, and does not go back.' } },
    { key: 'login', type: 'text', pattern: '[A-Za-z0-9][A-Za-z0-9\\-]{0,38}', label: { zh: '智能体的 GitCode 账号', en: 'Agent GitCode account' },
      hint: { zh: '用来识别 @。不会把这个账号指派成负责人。', en: 'Used to recognize mentions. This account is not assigned as the owner.' } },
    { key: 'token', type: 'text', label: { zh: '个人访问令牌', en: 'Personal access token' },
      hint: { zh: '只保存在这个来源的配置里，不会写进执行环境。', en: 'Stored only in this source\'s configuration, and never copied into the execution environment.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new issues' },
      hint: { zh: '打开后做规范检查并按模块指派负责人。Issue 正文不会因此成为工单。', en: 'Checks new issues and assigns the module owner. An issue body does not become a ticket because of this.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests' },
      hint: { zh: '打开后按模块指派负责人并自动评审，之后同步这条 PR 的流水线。PR 正文不会因此成为工单。', en: 'Assigns the module owner, reviews the pull request, and then polls its pipeline. A pull request body does not become a ticket.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments' },
      hint: { zh: '没有 @ 智能体的评论不进工单。@ 不依赖这个开关。', en: 'A comment that does not mention the agent enters no ticket. A mention does not need this switch.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的流水线', en: 'Receive the default branch pipeline' },
      hint: { zh: '打开后，默认分支最新提交上的流水线状态变化会收到。各条 PR 的流水线在分诊之后单独同步。', en: 'A change in the pipeline status on the default branch\'s latest commit is received. A pull request\'s pipeline is polled after triage.' } },
  ],
  scope: ({ meta }, config) => {
    const comment = meta.kind === 'conversation' || meta.kind === 'inline' || meta.kind === 'review'
    const row = comment ? 'comments'
      : meta.ci === true ? (typeof meta.branch === 'string' ? 'ci' : undefined)
      : meta.isPr === true ? 'pulls' : 'issues'
    const observed = row === 'comments' ? config.observeComments : row === 'pulls' ? config.observePulls
      : row === 'issues' ? config.observeIssues : row === 'ci' ? config.observeCi : false
    return { listened: true, observed, ...row ? { row } : {} }
  },
  health: ['gitcode'],
  channel: { send: sendGitcode, link: (address, links) => gitcodeLink(address, links) },
  threadContext: gitcodeThreadContext,
  find: query => {
    const number = (/^#?(\d+)$/.exec(query.trim()) ?? /gitcode\.com\/[^/]+\/[^/]+\/(?:pull|issues)\/(\d+)/.exec(query))?.[1]
    return { threads: number ? [`${SOURCE}:${number}`] : [], terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]*$/) }).strict()).default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 GitCode 账号', en: 'GitCode accounts that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9][A-Za-z0-9\\-]*' }] }],
    explicit: { zh: '名单里的账号在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent in an issue or a comment.' },
    rows(stored) {
      const config = GitcodeConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: 'issues' | 'pulls' | 'comments', label: { zh: string; en: string }, observed: boolean | undefined) =>
        ({ id, label, note: note(observed), cells: { listedUnaddressed: !!observed, unlistedAddressed: true, unlistedUnaddressed: !!observed } })
      return [row('issues', { zh: '新 Issue', en: 'New Issues' }, config.observeIssues),
        row('pulls', { zh: '新 PR', en: 'New pull requests' }, config.observePulls),
        row('comments', { zh: '评论', en: 'Comments' }, config.observeComments),
        { id: 'ci', label: { zh: '默认分支的流水线', en: 'Default branch pipeline' }, note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITCODE_REPOSITORY', description: { zh: '这个来源监听的 GitCode 仓库，owner/name', en: 'The GitCode repository this source watches, as owner/name' } },
      { key: 'DSH_SUPERAGENT_GITCODE_ACCOUNT', description: { zh: '智能体的 GitCode 账号。GitCode 工单用这个账号提交，并用 gitcode 推送和开 PR，不用 gh', en: 'The agent\'s GitCode account. A GitCode ticket commits as this account and uses gitcode to push and open the pull request, not gh' } },
      { key: 'DSH_SUPERAGENT_GITCODE_NUMBER', description: { zh: '这条工单对应的 GitCode Issue 或 PR 编号；不是从 GitCode 来的时为空', en: 'Number of the GitCode issue or pull request for this ticket; empty otherwise' } },
    ],
    values: ({ config, trigger }) => {
      const number = trigger?.source === SOURCE ? Number(trigger.meta.number) || 0 : 0
      return { DSH_SUPERAGENT_GITCODE_REPOSITORY: config.repository, DSH_SUPERAGENT_GITCODE_ACCOUNT: config.login,
        DSH_SUPERAGENT_GITCODE_NUMBER: number ? String(number) : '' }
    },
  },
}

export const name = 'dsh-superagent-gitcode'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(gitcodeKind), 'gitcode: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, gitcodeKind)
    const controller = new AbortController()
    const running = watch(source, controller.signal).catch((error: unknown) => { source.report('gitcode', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
/** Polls until aborted. An empty repository or token waits instead of failing. */
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let failures = 0
  await ctx.ready
  if (!ctx.configured()) { ctx.report('gitcode', health('paused', 'setupPending')); return }
  while (!signal.aborted) {
    const config = ctx.config<GitcodeConfig>(SOURCE)
    let interval = config?.pollSeconds ?? 60
    try {
      if (!config) ctx.report('gitcode', health('paused', 'sourceOff'))
      else if (!ready(config)) ctx.report('gitcode', { state: 'paused', detail: '填写 GitCode 仓库、账号和令牌后开始轮询。' })
      else interval = await pollRound(ctx, config, signal)
      failures = 0
    } catch (error) {
      failures += 1
      if (!signal.aborted && failures >= (config?.failuresBeforeError ?? 3)) {
        ctx.report('gitcode', health('error', 'pollFailures', { count: String(failures), error: String(error) }))
      }
    }
    await pause(interval * 1000, signal)
  }
}
/** One poll. The first one only records the cursor, so earlier issues are not replayed. */
export async function pollRound(ctx: SourceContext, config: GitcodeConfig, signal: AbortSignal): Promise<number> {
  const client = clientOf(config)
  if (!client) return config.pollSeconds
  const started = new Date().toISOString()
  const since = ctx.state.get(KV.gitcode.since)
  if (!since) {
    ctx.state.set(KV.gitcode.since, started)
    ctx.report('gitcode', { state: 'ready', detail: `正在监听 ${config.repository}，从现在开始。` })
    return config.pollSeconds
  }
  const seen = new Set<string>()
  if (config.observeIssues) await readIssues(ctx, config, since, signal)
  if (config.observePulls) await readPulls(ctx, config, since, signal)
  await syncKnownPulls(ctx, config, signal)
  if (config.observeCi) await readDefaultPipeline(ctx, config, signal)
  await readComments(ctx, config, since, signal, seen)
  await pollThreads(ctx, SOURCE, () => signal.aborted || !ctx.config(SOURCE), async thread => {
    const number = Number(thread.ref.id)
    if (!number) return
    const pr = thread.meta.isPr === true
    await takeNotes(ctx, config, number, pr, ctx.state.get(KV.gitcode.cursor(String(number))) ?? since, undefined, seen)
    ctx.state.set(KV.gitcode.cursor(String(number)), cursorAt(started))
  })
  ctx.state.set(KV.gitcode.since, cursorAt(started))
  ctx.report('gitcode', { state: 'ready', detail: `正在监听 ${config.repository}。` })
  return config.pollSeconds
}
async function readIssues(ctx: SourceContext, config: GitcodeConfig, since: string, signal: AbortSignal): Promise<void> {
  const client = clientOf(config)
  if (!client || signal.aborted) return
  const issues = await client.list('issues', { state: 'open', sort: 'updated', direction: 'asc', since }) as RawIssue[]
  for (const issue of issues) {
    if (signal.aborted) return
    const number = issue.number ?? 0
    if (!number || !issue.created_at || Date.parse(issue.created_at) < Date.parse(since)) continue
    if (sameName(issue.user?.login ?? '', config.login)) continue
    describeThread(ctx, config, number, false, issue.title ?? '', issue.html_url)
    await ctx.checkIssue?.(number, SOURCE)
    await ctx.triageIssue?.(number, SOURCE)
  }
}
async function readPulls(ctx: SourceContext, config: GitcodeConfig, since: string, signal: AbortSignal): Promise<void> {
  const client = clientOf(config)
  if (!client || signal.aborted) return
  const pulls = await client.list('pulls', { state: 'open', sort: 'updated', direction: 'asc', since }) as RawIssue[]
  for (const pull of pulls) {
    if (signal.aborted) return
    if (!pull.number) continue
    await adoptGitcodePull(ctx, client, pull, config.login, config.repository)
    const created = !!pull.created_at && Date.parse(pull.created_at) >= Date.parse(since)
    const known = !!ctx.state.get(KV.gitcode.owner(String(pull.number)))?.sha
    if (!created && !known) continue
    describeThread(ctx, config, pull.number, true, pull.title ?? '', pull.html_url)
    await ctx.triagePull?.(pull.number, SOURCE)
    await syncPipeline(ctx, pull)
  }
}
/** Pull requests a ticket follows, and ones triage already recorded, even when this page did not list them. */
async function syncKnownPulls(ctx: SourceContext, config: GitcodeConfig, signal: AbortSignal): Promise<void> {
  const client = clientOf(config)
  if (!client || signal.aborted) return
  const numbers = new Set<number>()
  const followed = new Set<number>()
  for (const ticket of ctx.tickets.open()) {
    for (const item of ticket.follows ?? []) {
      const match = /^gitcode:(\d+)$/.exec(item.thread)
      if (match && !item.closed) { numbers.add(Number(match[1])); followed.add(Number(match[1])) }
    }
  }
  const prefix = KV.gitcode.owner.prefix
  for (const name of ctx.state.keys(KV.gitcode.owner)) {
    const number = name.slice(prefix.length)
    if (ctx.state.get(KV.gitcode.owner(number))?.sha) numbers.add(Number(number))
  }
  for (const number of numbers) {
    if (signal.aborted) return
    if (!number) continue
    const pull = await client.get<RawIssue>(`pulls/${number}`)
    await adoptGitcodePull(ctx, client, { ...pull, number }, config.login, config.repository)
    await ctx.triagePull?.(number, SOURCE)
    await syncPipeline(ctx, { ...pull, number })
    if (!followed.has(number)) continue
    const state = (pull.state ?? '').toLowerCase()
    if (state === 'closed' || state === 'close' || state === 'merged') continue
    ctx.reviewPull?.(number, 'head_advanced', SOURCE)
    await ctx.askMerge?.(number, SOURCE)
  }
}
/** A later pipeline status becomes a trigger. The first reading only stores the baseline. */
async function syncPipeline(ctx: SourceContext, pull: RawIssue): Promise<void> {
  const number = pull.number ?? 0
  if (!number) return
  const status = pull.pipeline_status ?? ''
  const head = pull.head?.sha ?? ''
  if (!status && !head) return
  const fingerprint = `${head}:${status}`
  const key = KV.gitcode.ci(String(number))
  const previous = ctx.state.get(key)
  if (previous?.fingerprint === fingerprint) return
  const revision = previous ? previous.revision + 1 : 0
  if (previous) await ctx.receive(gitcodeCiTrigger(number, revision, `PR #${number} pipeline is ${status || 'unchanged'}.`, pull.html_url, pull.user?.login))
  ctx.state.set(key, { fingerprint, revision })
}
/** Default-branch pipeline, when GitCode reports one on the latest commit. A commit with no status is not invented. */
async function readDefaultPipeline(ctx: SourceContext, config: GitcodeConfig, signal: AbortSignal): Promise<void> {
  const client = clientOf(config)
  if (!client || signal.aborted) return
  const repo = await client.get<{ default_branch?: string }>('')
  const branch = repo.default_branch || 'master'
  const commits = await client.get<{ sha?: string; pipeline_status?: string; status?: unknown }[]>(`commits?sha=${encodeURIComponent(branch)}&per_page=1`)
  const commit = Array.isArray(commits) ? commits[0] : undefined
  const status = commit?.pipeline_status || (typeof commit?.status === 'string' ? commit.status : '')
  if (!commit?.sha || !status) return
  const fingerprint = `${commit.sha}:${status}`
  const key = KV.gitcode.ci('default')
  const previous = ctx.state.get(key)
  if (previous?.fingerprint === fingerprint) return
  const revision = previous ? previous.revision + 1 : 0
  if (previous) await ctx.receive(gitcodeBranchCiTrigger(branch, commit.sha, revision, `Default branch ${branch} pipeline is ${status}.`))
  ctx.state.set(key, { fingerprint, revision })
}
async function readComments(ctx: SourceContext, config: GitcodeConfig, since: string, signal: AbortSignal, seen: Set<string>): Promise<void> {
  const client = clientOf(config)
  if (!client || signal.aborted) return
  const comments = await client.list('issues/comments', { since, sort: 'created', direction: 'asc' }) as RawComment[]
  for (const comment of comments) {
    if (signal.aborted) return
    const number = comment.target?.issue?.number ?? comment.target?.issue?.nubmer ?? 0
    if (!number) continue
    await oneComment(ctx, config, comment, number, false, since, undefined, seen)
  }
  const pulls = await client.list('pulls', { state: 'open', sort: 'updated', direction: 'asc', since }) as RawIssue[]
  for (const pull of pulls) {
    if (signal.aborted) return
    if (!pull.number) continue
    await takeNotes(ctx, config, pull.number, true, since, pull.user?.login, seen, true)
  }
}
async function takeNotes(ctx: SourceContext, config: GitcodeConfig, number: number, pr: boolean, since: string, author: string | undefined, seen: Set<string>, pullCommentsOnly = false): Promise<void> {
  const client = clientOf(config)
  if (!client) return
  if (!pullCommentsOnly) {
    const issueNotes = await client.list(`issues/${number}/comments`) as RawComment[]
    for (const comment of issueNotes) await oneComment(ctx, config, comment, number, pr, since, author, seen)
  }
  if (!pr) return
  const pullNotes = await client.list(`pulls/${number}/comments`, { comment_type: 'pr_comment' }) as RawComment[]
  for (const comment of pullNotes) await oneComment(ctx, config, comment, number, true, since, author, seen)
}
async function oneComment(ctx: SourceContext, config: GitcodeConfig, comment: RawComment, number: number, pr: boolean, since: string, author: string | undefined, seen: Set<string>): Promise<void> {
  const stamp = `${number}:${String(comment.id ?? '')}`
  if (seen.has(stamp)) return
  seen.add(stamp)
  const at = comment.updated_at ?? comment.created_at
  if (!comment.body || !comment.user?.login || !at || Date.parse(at) < Date.parse(since)) return
  if (sameName(comment.user.login, config.login)) return
  const note: GitcodeNote = { id: comment.id ?? 0, body: comment.body, login: comment.user.login, at, ...comment.html_url ? { url: comment.html_url } : {} }
  const inline = !!comment.path || comment.comment_type === 'diff_comment'
  if (pr && !inline) await ctx.noteMerge?.(number, comment.user.login, comment.body, at, SOURCE)
  const trigger = gitcodeCommentTrigger(note, number, pr, config.login, author, inline ? 'inline' : 'conversation')
  if (ctx.delegate && trigger.addressed === 'mention') { await ctx.delegate(trigger); return }
  if (ctx.delegate || !config.observeComments) return
  await ctx.receive(trigger)
}
function describeThread(ctx: SourceContext, config: GitcodeConfig, number: number, pr: boolean, title: string, url?: string): void {
  ctx.threads.describe(`${SOURCE}:${number}`, { label: title || `#${number}`, url: url || gitcodePage(config.repository, number, pr) })
  ctx.threads.patch(`${SOURCE}:${number}`, { isPr: pr })
}