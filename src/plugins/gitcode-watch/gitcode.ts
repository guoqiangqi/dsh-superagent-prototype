/** GitCode source kind definition, repository polling loops, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { GitcodeAccountsSchema } from '../../deployment.ts'
import { ForgeError } from '../../hosting/forge.ts'
import { GitcodeError, gitcodeHost } from '../../hosting/gitcode-api.ts'
import { sameName } from '../../infra/text.ts'
import { KV } from '../../kv.ts'
import { health, sourceContext, type ObservedSourceItem, type SourceContext } from '../../sources/host.ts'
import { OptionalRosterPathSchema } from '../../hosting/roster.ts'
import type { Localized, SourceKind } from '../../sources/kind.ts'
import { cursorAt, pause, POLL_HORIZON_MS, pollThreads } from '../../sources/poll.ts'
import { clientOf, gitcodeLink, sendGitcode } from './gitcode-channel.ts'
import { gitcodeThreadContext } from './gitcode-read.ts'
import { adoptGitcodePull, gitcodePullsOf, settleMergedGitcodeIssues } from './gitcode-pr.ts'
import { gitcodeBranchCiTrigger, gitcodeCiTrigger, gitcodeCommentTrigger, gitcodeIssueTrigger, gitcodePage, gitcodePullTrigger, gitcodeThreadKey, parseGitcodeThread, SOURCE, unwrapTwinProvenance, type GitcodeNote, type UnwrappedTwinProvenance } from './gitcode-trigger.ts'

const GitcodeConfigBaseSchema = GitcodeAccountsSchema.extend({
  pollSeconds: z.number().int().min(30).max(3600).default(30),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  maintainersFile: OptionalRosterPathSchema.default(''),
  ownersFile: OptionalRosterPathSchema.default(''),
  observeIssues: z.boolean().default(false),
  observePulls: z.boolean().default(false),
  observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false),
  twinMode: z.boolean().optional(),
  trustedMirrorBots: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)).optional(),
  twinSafeMentionLogins: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)).optional(),
  profileRepoAliases: z.record(
    z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  ).optional(),
  webhookSecret: z.string().max(256).optional(),
}).strict()

const GitcodeConfigSchema = GitcodeConfigBaseSchema.superRefine((val, ctx) => {
  if (val.login && val.trustedMirrorBots?.some(bot => sameName(bot, val.login))) {
    ctx.addIssue({
      code: 'custom',
      path: ['trustedMirrorBots'],
      message: 'trustedMirrorBots cannot include the agent GitCode login (TWIN-SEC-03)',
    })
  }
})
export type GitcodeConfig = z.infer<typeof GitcodeConfigSchema>

function resolveProvenance(
  config: GitcodeConfig,
  rawLogin: string | undefined,
  rawUserType: string | undefined,
  body: string | null | undefined,
): UnwrappedTwinProvenance {
  return unwrapTwinProvenance({
    rawLogin: rawLogin ?? '',
    ...(rawUserType ? { rawUserType } : {}),
    body,
    ...(config.login ? { agentLogin: config.login } : {}),
    ...(config.trustedMirrorBots?.length ? { trustedMirrorBots: config.trustedMirrorBots } : {}),
  })
}

const ready = (config: GitcodeConfig): boolean => !!(config.repository && config.token && config.login)
const deleted = (error: unknown): boolean =>
  error instanceof GitcodeError && (error.status === 410 || (error.status === 404 && /not\s*found/i.test(error.message)))

interface RawUser { login?: string; type?: string }
interface RawIssue {
  number?: number
  title?: string
  body?: string | null
  state?: string
  user?: RawUser | null
  labels?: Array<string | { name?: string }>
  assignees?: RawUser[]
  assignee?: RawUser | null
  html_url?: string
  created_at?: string
  updated_at?: string
  head?: { sha?: string; ref?: string; repo?: { full_name?: string; path_with_namespace?: string } | null }
  base?: { ref?: string }
  pipeline_status?: string
  auto_merge?: unknown
}
interface RawComment {
  id?: number | string
  body?: string | null
  user?: RawUser | null
  created_at?: string
  updated_at?: string
  html_url?: string
  path?: string | null
  line?: number | null
  new_line?: number | null
  old_line?: number | null
  diff_hunk?: string | null
  in_reply_to_id?: number | string | null
  discussion_id?: string | null
  comment_type?: string
  reply?: RawComment[]
  target?: { issue?: { number?: number; nubmer?: number } }
}

interface Round {
  started: string
  signal: AbortSignal
  failures: string[]
  dropped: string[]
}

export const gitcodeKind: SourceKind<GitcodeConfig> = {
  kind: SOURCE,
  title: { zh: 'GitCode', en: 'GitCode' },
  description: {
    zh: '智能体的 GitCode 仓库。可与 GitHub 同时运行，也可单独开启。@ 会进来；新 Issue、新 PR、评论和流水线各有独立开关。',
    en: 'The agent\'s GitCode repository. Runs alongside GitHub or on its own. Mentions arrive either way; new issues, new pull requests, comments, and pipelines each have their own switch.',
  },
  schema: GitcodeConfigSchema,
  fields: [
    { key: 'repository', type: 'text', pattern: '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+', label: { zh: 'GitCode 仓库', en: 'GitCode repository' },
      hint: { zh: '写作 owner/name。保存时检查令牌身份和推送权限，然后重启 dsh-superagent。', en: 'Written owner/name. Saving checks token identity and push access, then restarts dsh-superagent.' } },
    { key: 'login', type: 'text', pattern: '[A-Za-z0-9][A-Za-z0-9_.\\-]{0,63}', label: { zh: '智能体的 GitCode 账号', en: 'Agent GitCode account' },
      hint: { zh: '用来识别 @ 与提交身份。不会把这个账号指派成负责人。', en: 'Used to recognize mentions and commit identity. This account is not assigned as the owner.' } },
    { key: 'token', type: 'text', secret: true, label: { zh: '个人访问令牌', en: 'Personal access token' },
      hint: { zh: '以密码框编辑并脱敏保存，不会暴露给模型上下文，仅用于 API 访问与 worker git 凭据。', en: 'Edited as a masked secret and redacted from model context; used only for API calls and worker git credentials.' } },
    { key: 'host', type: 'text', advanced: true, label: { zh: 'GitCode 域名（默认 gitcode.com）', en: 'GitCode host (default gitcode.com)' },
      hint: { zh: '私有化部署可填写自定义域名（不含 https://），留空使用 gitcode.com。', en: 'Optional custom host name for self-hosted instances (without https://); empty uses gitcode.com.' } },
    { key: 'apiBase', type: 'text', advanced: true, label: { zh: 'API v5 地址（可选）', en: 'API v5 base URL (optional)' },
      hint: { zh: '留空自动从域名推导 https://api.<host>/api/v5。', en: 'Leave empty to derive https://api.<host>/api/v5 from the host.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 30, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new issues' },
      hint: { zh: '打开后做规范检查并按模块指派负责人。从打开时开始，不补读以前的。', en: 'Checks new issues and assigns the module owner. Starts when switched on; earlier ones are not read.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests' },
      hint: { zh: '打开后按模块指派负责人并自动评审，之后同步这条 PR 的流水线。', en: 'Assigns the module owner, reviews the pull request, and then polls its pipeline.' } },
    { key: 'observeComments', type: 'switch', advanced: true, label: { zh: '接收仓库里的评论', en: 'Receive comments' },
      hint: { zh: '没有 @ 智能体的评论不进工单。@ 不依赖这个开关。', en: 'A comment that does not mention the agent enters no ticket. A mention does not need this switch.' } },
    { key: 'observeCi', type: 'switch', advanced: true, label: { zh: '接收默认分支的流水线', en: 'Receive the default branch pipeline' },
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
    const trimmed = query.trim()
    const issueUrl = /\/(?:issues)\/(\d+)/i.exec(trimmed)
    const pullUrl = /\/(?:pull|pulls|merge_requests)\/(\d+)/i.exec(trimmed)
    if (issueUrl && /gitcode/i.test(trimmed)) return { threads: [gitcodeThreadKey(Number(issueUrl[1]), false)], terms: [] }
    if (pullUrl && /gitcode/i.test(trimmed)) return { threads: [gitcodeThreadKey(Number(pullUrl[1]), true)], terms: [] }
    const bare = /^#?(\d+)$/.exec(trimmed)?.[1]
    return { threads: bare ? [gitcodeThreadKey(Number(bare), false), gitcodeThreadKey(Number(bare), true)] : [], terms: [] }
  },
  policy: {
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/) }).strict()).default([]),
      fallback: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/) }).strict()).optional(),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9._-]+(\[bot\])?$/) }).strict()).optional(),
    }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '终极介入 / 管理员 GitCode 账号', en: 'Admin / override GitCode accounts' },
        hint: { zh: '名单里的账号拥有最高介入权限，任何阶段（含规范检查未通过、未分诊或非当前负责人）均可通过 @ 智能体直接介入、建单、转派、关闭、合入或拒绝。', en: 'Accounts on this list have full override authority and may @mention the agent at any stage (even before check/triage or without being assigned) to direct, open tickets, reassign, close, merge, or reject.' },
        columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9][A-Za-z0-9_.\\-]*' }] },
      { key: 'fallback', type: 'rows', label: { zh: '兜底负责人 GitCode 账号', en: 'Fallback GitCode owners' },
        hint: { zh: '当 MAINTAINERS 没有匹配到模块维护人时，按此名单指派为 Issue / PR 的负责人。', en: 'Assigned to issues and pull requests when MAINTAINERS matches no module owner.' },
        columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9][A-Za-z0-9_.\\-]*' }] },
      { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
        hint: { zh: '名单里的机器人账号的评论在来源收到时成为推断的候选，交给评估：评论 @ 了智能体，或者打开了“接收仓库里的评论”。它们不能发起明确的请求，也不能停止工单；其他机器人的评论不接收。', en: 'Comments from listed bot accounts become inferred candidates when received (when mentioning the agent or with Receive comments in the repository on); they never make explicit requests or stop tickets.' },
        columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9_.\\-]+(\\[bot\\])?' }] },
    ],
    explicit: { zh: '名单里的管理员账号在任意 Issue/PR 评论中 @ 智能体即可直接介入。', en: 'An admin account on this list mentions the agent in any issue or PR comment to intervene directly.' },
    rows(stored) {
      const config = GitcodeConfigBaseSchema.partial().parse(stored)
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
      { key: 'DSH_SUPERAGENT_GITCODE_REPOSITORY', description: { zh: '这个来源监听的 GitCode 仓库，owner/name。智能体在这里开的 PR，分支最后一段是 DSH_SUPERAGENT_NAME 时会关联到工单', en: 'The GitCode repository this source watches, as owner/name. A PR opened from a branch ending in DSH_SUPERAGENT_NAME binds to the ticket' } },
      { key: 'DSH_SUPERAGENT_GITCODE_ACCOUNT', description: { zh: '智能体的 GitCode 账号。GitCode 工单用这个账号提交，并用 gitcode 推送、查看和开 PR，不用 gh', en: 'The agent\'s GitCode account. A GitCode ticket commits as this account and uses gitcode to push, inspect, and open PRs, not gh' } },
      { key: 'DSH_SUPERAGENT_GITCODE_COMMIT_EMAIL', description: { zh: '智能体 GitCode 账号的提交邮箱；提示词未指定作者时使用这个邮箱', en: 'Commit email of the agent\'s GitCode account when instructions name no other author' } },
      { key: 'DSH_SUPERAGENT_GITCODE_NUMBER', description: { zh: '这条工单对应的 GitCode Issue 或 PR 编号；不是从 GitCode 来的时为空', en: 'Number of the GitCode issue or pull request for this ticket; empty otherwise' } },
      { key: 'DSH_SUPERAGENT_GITCODE_PR_HEAD', description: { zh: '接下工单的 GitCode PR 的 head 引用；不是 PR 时为空', en: 'Head ref of the GitCode PR that started the ticket; empty when it was not a PR' } },
    ],
    values: ({ deployment, config, trigger }) => {
      const account = deployment.gitcode
      const repository = account?.repository ?? config.repository
      const login = account?.login ?? config.login
      const email = account?.noreply ?? (login ? `${login}@users.${gitcodeHost(config.host)}` : '')
      const number = trigger?.source === SOURCE ? Number(trigger.meta.number) || 0 : 0
      return {
        DSH_SUPERAGENT_GITCODE_REPOSITORY: repository,
        DSH_SUPERAGENT_GITCODE_ACCOUNT: login,
        DSH_SUPERAGENT_GITCODE_COMMIT_EMAIL: email,
        DSH_SUPERAGENT_GITCODE_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITCODE_PR_HEAD: number && trigger?.meta.isPr === true ? `refs/merge-requests/${number}/head` : '',
      }
    },
  },
  facts: (deployment): Record<string, Localized | string> => deployment?.gitcode ? {
    login: { zh: `当前账号 @${deployment.gitcode.login}`, en: `Current account @${deployment.gitcode.login}` },
  } : {},
  watch: (ctx, signal) => watch(ctx, signal).catch((error: unknown) => { ctx.report('gitcode', { state: 'error', detail: String(error) }) }),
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

function isRateLimitedError(error: unknown): boolean {
  if (error instanceof ForgeError && error.code === 'rate-limited') return true
  return /\b429\b|rate.?limit|too large/i.test(String(error))
}

/** Polls until aborted. Supports Single-Flight `onPoke` immediate wakeups without leaking dangling sleep timers. */
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let failures = 0
  let rateLimitStreak = 0
  await ctx.ready
  if (!ctx.configured()) { ctx.report('gitcode', health('paused', 'setupPending')); return }
  if (ctx.problem) { ctx.report('gitcode', { state: 'error', detail: ctx.problem.detail }); return }
  let pendingImmediatePass = false
  let sleepAbort: AbortController | undefined
  const unsubPoke = ctx.onPoke?.(() => {
    pendingImmediatePass = true
    sleepAbort?.abort()
  })
  try {
    while (!signal.aborted) {
      pendingImmediatePass = false
      const config = ctx.config<GitcodeConfig>(SOURCE)
      let interval = config?.pollSeconds ?? 30
      try {
        if (!config) ctx.report('gitcode', health('paused', 'sourceOff'))
        else if (!ready(config)) ctx.report('gitcode', { state: 'paused', detail: '填写 GitCode 仓库、账号和令牌后开始轮询。' })
        else interval = await pollRound(ctx, config, signal)
        failures = 0
        rateLimitStreak = 0
      } catch (error) {
        failures += 1
        if (!signal.aborted && isRateLimitedError(error)) {
          rateLimitStreak += 1
          const backoffSteps = [15, 30, 60, 120, 180]
          interval = backoffSteps[Math.min(rateLimitStreak - 1, backoffSteps.length - 1)] ?? 60
          if (failures >= (config?.failuresBeforeError ?? 3)) {
            ctx.report('gitcode', {
              state: 'error',
              detail: `GitCode API 限流（429），已退避 ${interval}s 后自动重试：${String(error).slice(0, 180)}`,
              at: new Date().toISOString(),
            })
          }
        } else if (!signal.aborted && failures >= (config?.failuresBeforeError ?? 3)) {
          ctx.report('gitcode', health('error', 'pollFailures', { count: String(failures), error: String(error) }))
        }
      }
      if (pendingImmediatePass || signal.aborted) continue
      const waiter = new AbortController()
      sleepAbort = waiter
      const onParentAbort = () => waiter.abort()
      signal.addEventListener('abort', onParentAbort, { once: true })
      try {
        if (!pendingImmediatePass && !signal.aborted) {
          await pause(interval * 1000, waiter.signal)
        }
      } finally {
        signal.removeEventListener('abort', onParentAbort)
        if (sleepAbort === waiter) sleepAbort = undefined
      }
    }
  } finally {
    sleepAbort?.abort()
    sleepAbort = undefined
    unsubPoke?.()
  }
}

function pipelineFact(status: string) {
  const lower = status.toLowerCase()
  if (/fail|error|cancel/.test(lower)) return { label: { zh: '流水线失败', en: 'Pipeline failed' }, value: status, problem: true as const }
  if (/run|pend|creat/.test(lower)) return { label: { zh: '流水线运行中', en: 'Pipeline running' }, value: status }
  return { label: { zh: '流水线', en: 'Pipeline' }, value: status || { zh: '通过', en: 'passed' } }
}

/** One poll round with per-stream cursors and per-item fault isolation so one unreadable item does not abort the round. */
export async function pollRound(ctx: SourceContext, config: GitcodeConfig, signal: AbortSignal): Promise<number> {
  const client = clientOf(config)
  if (!client) return config.pollSeconds
  const started = new Date().toISOString()
  const round: Round = { started, signal, failures: [], dropped: [] }
  const since = ctx.state.get(KV.gitcode.since)
  // The global cursor can advance even if one stream fails. Persist each start before
  // any network work, using this enable time (never a stale global cursor).
  ctx.atomic(() => {
    if (!since) ctx.state.set(KV.gitcode.since, started)
    for (const [id, enabled] of [['issues', config.observeIssues], ['pulls', config.observePulls]] as const) {
      const key = KV.gitcode.stream(id)
      const prior = ctx.state.get(key)
      if (enabled && !prior?.started?.[id]) ctx.state.set(key, { since: cursorAt(started), started: { [id]: started } })
      if (!enabled && prior) ctx.state.set(key, undefined)
    }
  })
  if (!since) {
    ctx.report('gitcode', { state: 'ready', detail: `正在监听 ${config.repository}，从现在开始。`, at: started })
    return config.pollSeconds
  }
  const seen = new Set<string>()
  let rateLimitedError: unknown
  const runStep = async (label: string, fn: () => Promise<void>) => {
    if (rateLimitedError) return
    try { await fn() }
    catch (error) {
      if (signal.aborted) return
      if (isRateLimitedError(error)) {
        rateLimitedError = error
        return
      }
      round.failures.push(`${label}: ${String(error)}`)
    }
  }
  let observedPullsThisRound: RawIssue[] | undefined
  if (config.observeIssues) await runStep('issues', () => readIssues(ctx, config, round))

  if (config.observePulls) await runStep('pulls', async () => { observedPullsThisRound = await readPulls(ctx, config, round) })

  await runStep('known-pulls', () => syncKnownPulls(ctx, config, round, observedPullsThisRound))

  if (config.observeCi) await runStep('default-ci', () => readDefaultPipeline(ctx, config, round))
  else {
    const previous = ctx.state.get(KV.gitcode.ci('default'))
    if (previous) ctx.state.set(KV.gitcode.ci('default'), { fingerprint: '', revision: previous.revision })
  }

  await runStep('comments', () => readComments(ctx, config, since, round, seen, observedPullsThisRound))

  if (rateLimitedError) throw rateLimitedError

  await pollThreads(ctx, SOURCE, () => signal.aborted || !ctx.config(SOURCE) || Boolean(rateLimitedError), async thread => {
    const parsed = parseGitcodeThread(thread.key)
    if (!parsed) return
    const pr = parsed.pr ?? thread.meta.isPr === true
    const cursorKey = KV.gitcode.cursor(`${pr ? 'pull' : 'issue'}:${parsed.number}`)
    const threadSince = ctx.state.get(cursorKey) ?? since
    try {
      await takeNotes(ctx, config, parsed.number, pr, threadSince, undefined, seen, false, true, signal)
      ctx.state.set(cursorKey, cursorAt(started))
      ctx.threads.patch(thread.key, { pollError: undefined })
    } catch (error) {
      if (signal.aborted) throw error
      if (isRateLimitedError(error)) {
        rateLimitedError = error
        return
      }
      if (deleted(error)) round.dropped.push(thread.key)
      else round.failures.push(`${thread.key}: ${String(error)}`)
      ctx.threads.patch(thread.key, { pollError: String(error) })
    }
  })

  if (signal.aborted) return config.pollSeconds
  if (rateLimitedError) throw rateLimitedError
  ctx.state.set(KV.gitcode.since, cursorAt(started))
  if (round.failures.length) throw new Error(`${round.failures.length} GitCode reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const dropped = round.dropped.length ? `; deleted on GitCode: ${round.dropped.join(', ')}` : ''
  const issueStartedAt = ctx.state.get(KV.gitcode.stream('issues'))?.started.issues
  // The initial cursor-only round deliberately has no poll receipt.
  const values = config.observeIssues && issueStartedAt && issueStartedAt <= started ? {
    repository: config.repository, twinMode: String(config.twinMode === true), pollSeconds: String(config.pollSeconds),
    issueStartedAt, issuesPolledAt: started,
  } : undefined
  ctx.report('gitcode', { state: 'ready', detail: `正在监听 ${config.repository}${dropped}`, at: started, ...(values ? { values } : {}) })
  return config.pollSeconds
}

function streamSince(ctx: SourceContext, id: string, started: string): { since: string; startedAt: string } {
  const stored = ctx.state.get(KV.gitcode.stream(id))
  const startedAt = stored?.started?.[id] ?? started
  const horizon = Date.parse(started) - POLL_HORIZON_MS
  const since = new Date(Math.max(Date.parse(stored?.since ?? startedAt), horizon)).toISOString()
  return { since, startedAt }
}

function normalizedItemState(raw: string | undefined, pull: boolean): 'open' | 'closed' | 'merged' {
  const lower = (raw ?? '').trim().toLowerCase()
  if (pull && lower === 'merged') return 'merged'
  if (lower === 'closed' || lower === 'close' || lower === 'rejected' || lower === 'merged') return 'closed'
  return 'open'
}

function toObservedItem(config: GitcodeConfig, raw: RawIssue, pull: boolean): ObservedSourceItem | undefined {
  const number = Number(raw.number ?? 0)
  if (!Number.isFinite(number) || number <= 0) return undefined
  const prov = resolveProvenance(config, raw.user?.login, raw.user?.type, raw.body)
  const labels = (raw.labels ?? []).flatMap(l => typeof l === 'string' ? [l] : l?.name ? [l.name] : [])
  const hasAssigneeField = Array.isArray(raw.assignees) || raw.assignee !== undefined
  const assignees = hasAssigneeField
    ? [...new Set([
        ...(raw.assignees ?? []).map(a => a?.login ?? ''),
        ...(raw.assignee?.login ? [raw.assignee.login] : []),
      ].map(s => s.trim()).filter(Boolean))]
    : undefined
  return {
    number,
    pull,
    state: normalizedItemState(raw.state, pull),
    title: raw.title ?? '',
    body: raw.body ?? '',
    author: prov.unwrapped ? prov.effectiveLogin : (raw.user?.login ?? ''),
    labels,
    ...(assignees !== undefined ? { assignees } : {}),
    ...(raw.created_at ? { createdAt: raw.created_at } : {}),
    ...(raw.updated_at ? { updatedAt: raw.updated_at } : {}),
    ...(raw.head?.ref ? { headRef: raw.head.ref } : {}),
    ...(raw.base?.ref ? { baseRef: raw.base.ref } : {}),
    ...(raw.head?.sha ? { headSha: raw.head.sha } : {}),
    ...(raw.html_url ? { url: raw.html_url } : {}),
  }
}

/**
 * Fetches recently updated Issues or PRs (`state=all`, newest-first) stopping as soon as rows fall older than `since`.
 * Bounds pagination to 3 pages (`per_page=50`) so GitCode ignoring `since` never triggers a 20-page full history scan.
 */
async function listUpdatedSince(
  client: NonNullable<ReturnType<typeof clientOf>>,
  path: 'issues' | 'pulls',
  since: string,
  signal: AbortSignal,
): Promise<RawIssue[]> {
  const sinceMs = Date.parse(since)
  const rows: RawIssue[] = []
  const perPage = 50
  for (let page = 1; page <= 3; page++) {
    signal.throwIfAborted()
    const params = new URLSearchParams({
      state: 'all',
      sort: 'updated',
      direction: 'desc',
      since,
      page: String(page),
      per_page: String(perPage),
    })
    const listed = await client.get<unknown>(`${path}?${params}`, signal)
    if (!Array.isArray(listed) || !listed.length) break
    let allWithinSince = true
    for (const entry of listed as RawIssue[]) {
      const ts = entry.updated_at ?? entry.created_at
      const tsMs = ts ? Date.parse(ts) : Number.NaN
      if (Number.isFinite(sinceMs) && Number.isFinite(tsMs) && tsMs < sinceMs) {
        allWithinSince = false
        continue
      }
      rows.push(entry)
    }
    if (listed.length < perPage || !allWithinSince) break
  }
  if (rows.length > 1) {
    const firstMs = Date.parse(rows[0]?.updated_at ?? rows[0]?.created_at ?? '')
    const lastMs = Date.parse(rows[rows.length - 1]?.updated_at ?? rows[rows.length - 1]?.created_at ?? '')
    if (Number.isFinite(firstMs) && Number.isFinite(lastMs) && firstMs > lastMs) {
      rows.reverse()
    }
  }
  return rows
}

async function readIssues(ctx: SourceContext, config: GitcodeConfig, round: Round): Promise<void> {
  const client = clientOf(config)
  if (!client || round.signal.aborted) return
  const { since, startedAt } = streamSince(ctx, 'issues', round.started)
  const issues = await listUpdatedSince(client, 'issues', since, round.signal)
  const observed = issues.flatMap(issue => {
    const item = toObservedItem(config, issue, false)
    return item ? [item] : []
  })
  if (observed.length) ctx.observeItems?.(observed, SOURCE)
  for (const issue of issues) {
    if (round.signal.aborted) return
    if (normalizedItemState(issue.state, false) !== 'open') continue
    const number = Number(issue.number ?? 0)
    if (!Number.isFinite(number) || number <= 0 || !issue.created_at || Date.parse(issue.created_at) < Date.parse(startedAt)) continue
    if (sameName(issue.user?.login ?? '', config.login)) continue
    describeThread(ctx, config, number, false, issue.title ?? '', issue.html_url)
    await ctx.checkIssue?.(number, SOURCE)
    await ctx.triageIssue?.(number, SOURCE)
    if (!ctx.delegate) {
      const provenance = resolveProvenance(config, issue.user?.login, issue.user?.type, issue.body)
      await ctx.receive(gitcodeIssueTrigger({ number, title: issue.title ?? '', body: issue.body, login: issue.user?.login ?? 'ghost',
        ...(issue.user?.type ? { userType: issue.user.type } : {}), createdAt: issue.created_at, ...(issue.html_url ? { url: issue.html_url } : {}),
        ...(provenance.unwrapped ? { provenance } : {}) }, config.login))
    }
  }
  if (ctx.state.get(KV.gitcode.stream('issues'))?.started.issues === startedAt) {
    ctx.state.set(KV.gitcode.stream('issues'), { since: cursorAt(round.started), started: { issues: startedAt } })
  }
}

async function readPulls(ctx: SourceContext, config: GitcodeConfig, round: Round): Promise<RawIssue[]> {
  const client = clientOf(config)
  if (!client || round.signal.aborted) return []
  const { since, startedAt } = streamSince(ctx, 'pulls', round.started)
  const pulls = await listUpdatedSince(client, 'pulls', since, round.signal)
  const observed = pulls.flatMap(pull => {
    const item = toObservedItem(config, pull, true)
    return item ? [item] : []
  })
  if (observed.length) ctx.observeItems?.(observed, SOURCE)
  for (const pull of pulls) {
    if (round.signal.aborted) return pulls
    if (normalizedItemState(pull.state, true) !== 'open') continue
    if (!pull.number) continue
    const pullNum = Number(pull.number ?? 0)
    if (!Number.isFinite(pullNum) || pullNum <= 0) continue
    await adoptGitcodePull(ctx, client, { ...pull, number: pullNum }, config.login, config.repository, config.host)
    const created = !!pull.created_at && Date.parse(pull.created_at) >= Date.parse(startedAt)
    const known = !!ctx.state.get(KV.gitcode.owner(`pull:${pullNum}`))?.sha || !!ctx.state.get(KV.gitcode.owner(String(pullNum)))?.sha
    if (!created && !known) continue
    const provenance = resolveProvenance(config, pull.user?.login, pull.user?.type, pull.body)
    const effectivePullAuthor = provenance.unwrapped ? provenance.effectiveLogin : pull.user?.login
    describeThread(ctx, config, pullNum, true, pull.title ?? '', pull.html_url)
    await ctx.triagePull?.(pullNum, SOURCE)
    await syncPipeline(ctx, { ...pull, number: pullNum, ...(effectivePullAuthor ? { user: { ...pull.user, login: effectivePullAuthor } } : {}) })
    if (created && !ctx.delegate && !sameName(pull.user?.login ?? '', config.login)) {
      await ctx.receive(gitcodePullTrigger({ number: pullNum, title: pull.title ?? '', body: pull.body, login: pull.user?.login ?? 'ghost',
        ...(pull.user?.type ? { userType: pull.user.type } : {}), createdAt: pull.created_at!, ...(pull.html_url ? { url: pull.html_url } : {}),
        ...(provenance.unwrapped ? { provenance } : {}) }, config.login))
    }
  }
  if (ctx.state.get(KV.gitcode.stream('pulls'))?.started.pulls === startedAt) {
    ctx.state.set(KV.gitcode.stream('pulls'), { since: cursorAt(round.started), started: { pulls: startedAt } })
  }
  return pulls
}

/** Pull requests a ticket follows, and ones triage already recorded, even when this page did not list them. */
async function syncKnownPulls(ctx: SourceContext, config: GitcodeConfig, round: Round, observedPulls?: readonly RawIssue[]): Promise<void> {
  const client = clientOf(config)
  if (!client || round.signal.aborted) return
  await settleMergedGitcodeIssues(ctx, client, config.login, round.signal)
  const observedByNumber = new Map<number, RawIssue>()
  for (const p of observedPulls ?? []) {
    const n = Number(p.number ?? 0)
    if (Number.isFinite(n) && n > 0) observedByNumber.set(n, p)
  }
  const numbers = new Set<number>()
  const followed = new Set<number>()
  for (const ticket of ctx.tickets.open()) {
    for (const num of gitcodePullsOf(ticket, true)) { numbers.add(num); followed.add(num) }
  }
  const prefix = KV.gitcode.owner.prefix
  for (const name of ctx.state.keys(KV.gitcode.owner)) {
    const suffix = name.slice(prefix.length)
    const pullKey = /^pull:([1-9]\d*)$/.exec(suffix)
    const legacyKey = /^([1-9]\d*)$/.exec(suffix)
    if (pullKey && ctx.state.get(KV.gitcode.owner(suffix))?.sha) numbers.add(Number(pullKey[1]))
    else if (legacyKey && ctx.state.get(KV.gitcode.owner(suffix))?.sha) numbers.add(Number(legacyKey[1]))
  }
  for (const number of numbers) {
    if (round.signal.aborted) return
    if (!number) continue
    try {
      const pull = observedByNumber.get(number) ?? await client.get<RawIssue>(`pulls/${number}`, round.signal)
      const observed = toObservedItem(config, { ...pull, number }, true)
      if (observed) ctx.observeItems?.([observed], SOURCE)
      const state = (pull.state ?? '').toLowerCase()
      const isTerminal = state === 'closed' || state === 'close' || state === 'merged'
      if (isTerminal && !followed.has(number)) {
        // Retire terminal PR owner keys once no open ticket tracks them so historical closed/merged PRs
        // are not re-polled every minute forever.
        ctx.state.set(KV.gitcode.owner(`pull:${number}`), undefined)
        ctx.state.set(KV.gitcode.owner(String(number)), undefined)
        ctx.threads.patch(gitcodeThreadKey(number, true), { pollError: undefined })
        continue
      }
      const provenance = resolveProvenance(config, pull.user?.login, pull.user?.type, pull.body)
      const effectivePullAuthor = provenance.unwrapped ? provenance.effectiveLogin : pull.user?.login
      await adoptGitcodePull(ctx, client, { ...pull, number }, config.login, config.repository, config.host)
      await ctx.triagePull?.(number, SOURCE)
      await syncPipeline(ctx, { ...pull, number, ...(effectivePullAuthor ? { user: { ...pull.user, login: effectivePullAuthor } } : {}) })
      ctx.threads.patch(gitcodeThreadKey(number, true), { pollError: undefined })
      if (!followed.has(number) || isTerminal) continue
      ctx.reviewPull?.(number, 'head_advanced', SOURCE)
      await ctx.askMerge?.(number, SOURCE)
    } catch (error) {
      if (round.signal.aborted) return
      const thread = gitcodeThreadKey(number, true)
      if (deleted(error)) {
        round.dropped.push(thread)
        if (!followed.has(number)) {
          ctx.state.set(KV.gitcode.owner(`pull:${number}`), undefined)
          ctx.state.set(KV.gitcode.owner(String(number)), undefined)
        }
      } else {
        round.failures.push(`PR #${number}: ${String(error)}`)
      }
      ctx.threads.patch(thread, { pollError: String(error) })
    }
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
  if (previous) await ctx.receive(gitcodeCiTrigger(number, revision, `PR #${number} pipeline is ${status || 'unchanged'}.\nRead gitcode/pulls/${number}/checks for details.`, pull.html_url, pull.user?.login))
  ctx.state.set(key, { fingerprint, revision })
  if (status) ctx.threads.describe(gitcodeThreadKey(number, true), { facts: { ci: pipelineFact(status) } })
}

/** Default-branch pipeline, when GitCode reports one on the latest commit. A commit with no status is not invented. */
async function readDefaultPipeline(ctx: SourceContext, config: GitcodeConfig, round: Round): Promise<void> {
  const client = clientOf(config)
  if (!client || round.signal.aborted) return
  const repo = await client.get<{ default_branch?: string }>('', round.signal)
  const branch = repo.default_branch || 'master'
  const commits = await client.get<{ sha?: string; pipeline_status?: string; status?: unknown }[]>(`commits?sha=${encodeURIComponent(branch)}&per_page=1`, round.signal)
  const commit = Array.isArray(commits) ? commits[0] : undefined
  const status = commit?.pipeline_status || (typeof commit?.status === 'string' ? commit.status : '')
  if (!commit?.sha || !status) return
  const fingerprint = `${commit.sha}:${status}`
  const key = KV.gitcode.ci('default')
  const previous = ctx.state.get(key)
  if (previous?.fingerprint === fingerprint) return
  const revision = previous ? previous.revision + 1 : 0
  const url = `https://${gitcodeHost(config.host)}/${config.repository}/commit/${commit.sha}`
  if (previous) {
    await ctx.receive(gitcodeBranchCiTrigger(branch, commit.sha, revision, `Default branch ${branch} pipeline is ${status}.\nRead gitcode/commits/${commit.sha}/checks for details.`, url))
    ctx.threads.describe(`gitcode:ci:${branch}`, { label: `CI on ${branch}`, facts: { ci: pipelineFact(status) } })
  }
  ctx.state.set(key, { fingerprint, revision })
}

async function readComments(
  ctx: SourceContext,
  config: GitcodeConfig,
  since: string,
  round: Round,
  seen: Set<string>,
  observedPulls?: readonly RawIssue[],
): Promise<void> {
  const client = clientOf(config)
  if (!client || round.signal.aborted) return
  const comments = await client.list('issues/comments', { since, sort: 'updated', direction: 'asc' }, round.signal) as RawComment[]
  for (const comment of comments) {
    if (round.signal.aborted) return
    const number = comment.target?.issue?.number ?? comment.target?.issue?.nubmer ?? 0
    if (!number) continue
    await walkComment(ctx, config, comment, number, false, since, undefined, seen, false)
  }
  // Reuse the PR list already fetched in `readPulls` this round instead of issuing a duplicate `GET /pulls?state=all`.
  const pulls = observedPulls ?? await listUpdatedSince(client, 'pulls', since, round.signal)
  for (const pull of pulls) {
    if (round.signal.aborted) return
    if (!pull.number) continue
    const pullProv = resolveProvenance(config, pull.user?.login, pull.user?.type, pull.body)
    const pullAuthor = pullProv.unwrapped ? pullProv.effectiveLogin : pull.user?.login
    await takeNotes(ctx, config, pull.number, true, since, pullAuthor, seen, true, false, round.signal)
  }
}

async function takeNotes(ctx: SourceContext, config: GitcodeConfig, number: number, pr: boolean, since: string, author: string | undefined, seen: Set<string>, pullCommentsOnly = false, subscribed = false, signal?: AbortSignal): Promise<void> {
  const client = clientOf(config)
  if (!client) return
  if (!pr && !pullCommentsOnly) {
    const issueNotes = await client.list(`issues/${number}/comments`, {}, signal) as RawComment[]
    for (const comment of issueNotes) await walkComment(ctx, config, comment, number, false, since, author, seen, subscribed)
  }
  if (!pr) return
  // Omit `comment_type` so both `pr_comment` and `diff_comment` (inline review comments) are read.
  const pullNotes = await client.list(`pulls/${number}/comments`, {}, signal) as RawComment[]
  for (const comment of pullNotes) await walkComment(ctx, config, comment, number, true, since, author, seen, subscribed)
}

async function walkComment(
  ctx: SourceContext,
  config: GitcodeConfig,
  comment: RawComment,
  number: number,
  pr: boolean,
  since: string,
  author: string | undefined,
  seen: Set<string>,
  subscribed: boolean,
  parent?: { id?: number | string; discussionId?: string; path?: string; line?: number },
): Promise<void> {
  const discussionId = comment.discussion_id ?? parent?.discussionId ?? undefined
  const path = comment.path ?? parent?.path ?? undefined
  const line = comment.line ?? comment.new_line ?? comment.old_line ?? parent?.line ?? undefined
  await oneComment(ctx, config, { ...comment, ...(discussionId ? { discussion_id: discussionId } : {}), ...(path ? { path } : {}), ...(line != null ? { line } : {}), ...(comment.in_reply_to_id == null && parent?.id !== undefined ? { in_reply_to_id: parent.id } : {}) }, number, pr, since, author, seen, subscribed)
  for (const reply of comment.reply ?? []) {
    await walkComment(ctx, config, reply, number, pr, since, author, seen, subscribed, { ...(comment.id !== undefined ? { id: comment.id } : {}), ...(discussionId ? { discussionId } : {}), ...(path ? { path } : {}), ...(line != null ? { line } : {}) })
  }
}

async function oneComment(ctx: SourceContext, config: GitcodeConfig, comment: RawComment, number: number, pr: boolean, since: string, author: string | undefined, seen: Set<string>, subscribed: boolean): Promise<void> {
  const stamp = `${pr ? 'pull' : 'issue'}:${number}:${String(comment.id ?? '')}`
  if (seen.has(stamp)) return
  seen.add(stamp)
  const at = comment.updated_at ?? comment.created_at
  if (!comment.body || !comment.user?.login || !at || Date.parse(at) < Date.parse(since)) return
  if (sameName(comment.user.login, config.login)) return
  const provenance = resolveProvenance(config, comment.user.login, comment.user.type, comment.body)
  const line = comment.line ?? comment.new_line ?? comment.old_line ?? undefined
  const note: GitcodeNote = {
    id: comment.id ?? 0,
    body: comment.body,
    login: comment.user.login,
    ...(comment.user.type ? { userType: comment.user.type } : {}),
    at,
    ...comment.html_url ? { url: comment.html_url } : {},
    ...comment.path ? { path: comment.path } : {},
    ...line != null ? { line } : {},
    ...comment.diff_hunk ? { diffHunk: comment.diff_hunk } : {},
    ...comment.in_reply_to_id !== undefined && comment.in_reply_to_id !== null ? { inReplyTo: comment.in_reply_to_id } : {},
    ...comment.discussion_id ? { discussionId: comment.discussion_id } : {},
    ...(provenance.unwrapped ? { provenance } : {}),
  }
  const inline = !!comment.path || comment.comment_type === 'diff_comment'
  // TWIN-SEC-02: Mirrored comments from `twin-sync-bot` never count as live maintainer merge approvals.
  if (pr && !inline && !provenance.unwrapped) await ctx.noteMerge?.(number, comment.user.login, comment.body, at, SOURCE)
  const trigger = gitcodeCommentTrigger(note, number, pr, config.login, author, inline ? 'inline' : 'conversation')
  if (!trigger.human) {
    if (!subscribed && !config.observeComments && trigger.addressed !== 'mention') return
    await ctx.receive(trigger)
    return
  }
  if (ctx.delegate && trigger.addressed === 'mention') { await ctx.delegate(trigger); return }
  if (ctx.delegate) return
  if (!subscribed && !config.observeComments && trigger.addressed !== 'mention') return
  await ctx.receive(trigger)
}

function describeThread(ctx: SourceContext, config: GitcodeConfig, number: number, pr: boolean, title: string, url?: string): void {
  const thread = gitcodeThreadKey(number, pr)
  ctx.threads.describe(thread, { label: title ? `#${number} ${title}` : `#${number}`, url: url || gitcodePage(config.repository, number, pr, config.host), facts: { number: { value: `#${number}` } } })
  ctx.threads.patch(thread, { isPr: pr, number })
}
