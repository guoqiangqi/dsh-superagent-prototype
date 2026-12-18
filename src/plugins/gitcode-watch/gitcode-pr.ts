/** GitCode pull request binding, lifecycle observation, origin-issue settlement, and terminal IM notification helpers. */
import { key, liveTicket, type Follow, type OutboundMessage, type ThreadFact, type Ticket } from '../../core/index.ts'
import { GitcodeClient } from '../../hosting/gitcode-api.ts'
import { GitcodeForge } from '../../hosting/gitcode-forge.ts'
import { KV } from '../../kv.ts'
import { sameName } from '../../infra/text.ts'
import { linkedBody } from '../github-watch/github-pull.ts'
import { clientOf } from './gitcode-channel.ts'
import type { SourceContext } from '../../sources/host.ts'
import { gitcodePage, gitcodeThreadId, gitcodeThreadKey, parseGitcodeThread, SOURCE } from './gitcode-trigger.ts'

export interface GitcodePullRow {
  number?: number
  title?: string
  body?: string | null
  state?: string
  html_url?: string
  user?: { login?: string } | null
  head?: { sha?: string; ref?: string; repo?: { full_name?: string; path_with_namespace?: string } | null }
  updated_at?: string
  merged_at?: string | null
  closed_at?: string | null
  auto_merge?: unknown
  assignees?: { login?: string }[] | null
}

const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

/** Extracts a GitCode PR number from a follow thread key (`gitcode:pull:<n>` or legacy `gitcode:<n>`). */
export function gitcodePullNumber(thread: string): number | undefined {
  const parsed = parseGitcodeThread(thread)
  if (!parsed || parsed.pr === false) return undefined
  return parsed.number
}

/** Pull request numbers a ticket follows on GitCode. */
export const gitcodePullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => gitcodePullNumber(item.thread) ?? [])

/** Latest open (or latest closed) GitCode pull request followed by `ticket`. */
export const gitcodePullOf = (ticket: Pick<Ticket, 'follows'>): number | undefined =>
  gitcodePullsOf(ticket, true).at(-1) ?? gitcodePullsOf(ticket).at(-1)

/** True when the PR was opened by the agent account from a branch in the configured repository (not a fork). */
export function isAgentGitcodePull(pull: GitcodePullRow, agent: string, repository: string): boolean {
  if (!pull.user?.login || !sameName(pull.user.login, agent)) return false
  const headRepo = pull.head?.repo?.full_name ?? pull.head?.repo?.path_with_namespace
  return !headRepo || sameName(headRepo, repository)
}

/**
 * The one open GitCode ticket whose directory name is the branch's last segment.
 * A GitHub ticket with the same name is not a match, and two matches bind neither.
 */
export function ticketForBranch(tickets: readonly Ticket[], ref: string, origin: (ticket: Ticket) => string | undefined): Ticket | undefined {
  const name = ref.split('/').filter(Boolean).at(-1)
  if (!name) return undefined
  const matches = tickets.filter(ticket => ticket.execution?.name === name && origin(ticket) === SOURCE)
  return matches.length === 1 ? matches[0] : undefined
}

/** True when `ticket` already follows a different open GitCode pull request. A closed follow of `thread` does not count. */
export function followsAnotherPull(ticket: Pick<Ticket, 'follows'>, thread: string): boolean {
  const target = gitcodePullNumber(thread)
  return (ticket.follows ?? []).some(item => {
    if (item.closed) return false
    const num = gitcodePullNumber(item.thread)
    return num !== undefined && num !== target
  })
}

/** Reads a single GitCode pull request with signal support. */
export async function readGitcodePull(ctx: SourceContext, number: number, signal?: AbortSignal): Promise<GitcodePullRow & { number: number }> {
  const config = ctx.config<Record<string, unknown>>(SOURCE)
  const client = clientOf(config)
  if (!client) throw new Error('This ticket\'s pull request is on GitCode, and that source has no repository or token')
  return { ...await client.get<GitcodePullRow>(`pulls/${number}`, signal), number }
}

/**
 * Validates and binds an open GitCode PR to `ticketId` inside the caller's atomic transaction.
 * Supports both the ticket's origin PR (`started`) and an agent-opened PR on the ticket's branch (`opened`),
 * mirroring GitHub's `claimPull`.
 */
export function claimGitcodePull(ctx: SourceContext, ticketId: string, pull: GitcodePullRow & { number: number }): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const config = ctx.config<{ repository?: string; login?: string; host?: string }>(SOURCE)
  const agent = config?.login ?? ''
  const repository = config?.repository ?? ''
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const started = source?.source === SOURCE && source.meta.isPr === true && Number(source.meta.number) === pull.number
  const opened = isAgentGitcodePull(pull, agent, repository) && !!ticketForBranch([ticket], pull.head?.ref ?? '', () => SOURCE)
  if (!started && !opened) {
    return `PR does not belong to this ticket: use the source PR or a PR by ${agent} from a branch whose last path segment is DSH_SUPERAGENT_NAME; omit pr_number when no PR exists`
  }
  const owner = ctx.tickets.open().find(item => item.id !== ticketId && gitcodePullsOf(item, true).includes(pull.number))
  if (owner) return 'PR already belongs to another active ticket'
  const thread = gitcodeThreadKey(pull.number, true)
  const follow = ticket.follows?.find(item => gitcodePullNumber(item.thread) === pull.number)
  const state = (pull.state ?? '').toLowerCase()
  if ((state === 'open' || state === 'opened') && (!follow || follow.closed || (opened && !follow.own))) {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: gitcodeThreadId(pull.number, true) }, opened)
    ctx.threads.describe(thread, { label: `#${pull.number} ${pull.title ?? ''}`.trim(), url: pull.html_url || gitcodePage(repository, pull.number, true, config?.host), facts: { number: { value: `#${pull.number}` } } })
    ctx.threads.patch(thread, { isPr: true, number: pull.number, prAuthor: pull.user?.login })
    ctx.reviewPull?.(pull.number, 'pr_bound', SOURCE)
  }
  return undefined
}

/** Follows an agent pull request on a ticket branch, and ends that follow when GitCode reports it merged or closed. */
export async function adoptGitcodePull(ctx: SourceContext, client: GitcodeClient, pull: GitcodePullRow, agent: string, repository: string, host?: string): Promise<void> {
  const number = pull.number ?? 0
  if (!number) return
  const thread = gitcodeThreadKey(number, true)
  const state = (pull.state ?? '').toLowerCase()
  const ended = state === 'closed' || state === 'close' || state === 'merged'
  if (ended) {
    if (state === 'merged') await closeOrigins(ctx, client, number)
    const open = ctx.tickets.open().some(ticket => gitcodePullsOf(ticket, true).includes(number))
    if (open) {
      const at = pull.merged_at ?? pull.closed_at ?? pull.updated_at ?? new Date().toISOString()
      ctx.tickets.threadClosed({ source: SOURCE, id: gitcodeThreadId(number, true) }, state === 'merged' ? 'merged' : 'closed', at)
    }
    ctx.threads.describe(thread, { facts: { autoMerge: null } })
    return
  }
  if (state && state !== 'open' && state !== 'opened') return
  ctx.threads.describe(thread, { facts: { autoMerge: pull.auto_merge != null ? AUTO_MERGE_ON : null } })
  if (!isAgentGitcodePull(pull, agent, repository)) return
  const ticket = ticketForBranch(ctx.tickets.open(), pull.head?.ref ?? '', item => ctx.triggers.get(item.origin.triggerId)?.source)
  if (!ticket) return
  const follow = ticket.follows?.find(item => gitcodePullNumber(item.thread) === number)
  const claimed = (!follow || follow.closed) && (!!follow?.closed || !followsAnotherPull(ticket, thread))
  if (claimed) {
    ctx.atomic(() => {
      ctx.tickets.bindThread(ticket.id, { source: SOURCE, id: gitcodeThreadId(number, true) }, true)
      ctx.threads.describe(thread, { label: `#${number} ${pull.title ?? ''}`.trim(), url: pull.html_url || gitcodePage(repository, number, true, host), facts: { number: { value: `#${number}` } } })
      ctx.threads.patch(thread, { isPr: true, number, prAuthor: pull.user?.login })
    })
    ctx.reviewPull?.(number, 'pr_bound', SOURCE)
  }
  if (claimed || (follow?.own && !follow.closed)) await linkGitcodePull(ctx, client, ticket, number, agent)
}

/** Writes `Fixes #<issue>` onto a claimed GitCode PR and copies assignees, mirroring GitHub's `linkTicketPull`. */
export async function linkTicketGitcodePull(ctx: SourceContext, ticketId: string, pull: { number: number }): Promise<void> {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket) return
  const config = ctx.config<Record<string, unknown>>(SOURCE)
  const client = clientOf(config)
  const login = typeof config?.login === 'string' ? config.login.trim() : (ctx.configured() ? ctx.deployment.gitcode?.login ?? '' : '')
  if (!client) return
  await linkGitcodePull(ctx, client, ticket, pull.number, login)
}

/** Writes `Fixes #<issue>` onto a PR opened from a GitCode issue and copies the issue's assignees. */
export async function linkGitcodePull(ctx: SourceContext, client: GitcodeClient, ticket: Ticket, number: number, agent: string): Promise<void> {
  const issue = originIssue(ctx, ticket)
  if (!issue) return
  const current = await client.get<GitcodePullRow>(`pulls/${number}`)
  const body = linkedBody(current.body, issue)
  if (body) await client.json('PATCH', `pulls/${number}`, { body })
  const forge = new GitcodeForge(client, agent)
  const people = await forge.load(issue, false)
    .then(item => item.assignees.map(person => person.login))
    .catch(() => [] as string[])
  const have = new Set((current.assignees ?? []).flatMap(person => person.login ? [person.login.toLowerCase()] : []))
  for (const login of people) {
    if (!login || sameName(login, agent) || have.has(login.toLowerCase())) continue
    try {
      await forge.addAssignee(number, login, true)
      have.add(login.toLowerCase())
    } catch {
      /* Best effort: GitCode may reject PR assignee privileges even when issue assignee succeeded. */
    }
  }
}

/** Retries closing origin issues for GitCode PRs that already merged, mirroring GitHub's `settleMergedIssues`. */
export async function settleMergedGitcodeIssues(ctx: SourceContext, client: GitcodeClient, agent: string, signal?: AbortSignal): Promise<void> {
  const forge = new GitcodeForge(client, agent)
  for (const ticket of ctx.tickets.open()) {
    const issue = originIssue(ctx, ticket)
    if (!issue) continue
    for (const follow of ticket.follows ?? []) {
      if (!follow.own || follow.closed?.outcome !== 'merged') continue
      const number = gitcodePullNumber(follow.thread)
      if (!number || ctx.state.get(KV.gitcode.settled(String(number))) === issue) continue
      try {
        const pull = await client.get<GitcodePullRow>(`pulls/${number}`, signal)
        if ((pull.state ?? '').toLowerCase() !== 'merged') continue
        await linkGitcodePull(ctx, client, ticket, number, agent)
        await forge.closeIssue(issue, 'completed', signal)
        ctx.state.set(KV.gitcode.settled(String(number)), issue)
      } catch { /* ignore deleted PR/Issue or transient failure — will retry on next pass */ }
    }
  }
}

async function closeOrigins(ctx: SourceContext, client: GitcodeClient, number: number): Promise<void> {
  const forge = new GitcodeForge(client, '')
  for (const ticket of ctx.tickets.open()) {
    const follow = ticket.follows?.find(item => gitcodePullNumber(item.thread) === number)
    if (!follow?.own) continue
    const issue = originIssue(ctx, ticket)
    if (!issue || ctx.state.get(KV.gitcode.settled(String(number))) === issue) continue
    try {
      await forge.closeIssue(issue, 'completed')
      ctx.state.set(KV.gitcode.settled(String(number)), issue)
    } catch { /* will retry via settleMergedGitcodeIssues */ }
  }
}

/** Convenience helper combining `readGitcodePull`, `claimGitcodePull`, and `linkGitcodePull`. */
export async function claimGitcodeReport(ctx: SourceContext, ticketId: string, number: number, signal?: AbortSignal): Promise<string | undefined> {
  const config = ctx.config<{ repository?: string; token?: string; login?: string }>(SOURCE)
  const client = clientOf(config)
  const agent = config?.login ?? ''
  if (!client || !agent) return 'This ticket\'s pull request is on GitCode, and that source has no repository or token'
  const pull = await readGitcodePull(ctx, number, signal)
  const refused = ctx.atomic(() => claimGitcodePull(ctx, ticketId, pull))
  if (refused) return refused
  const ticket = ctx.tickets.get(ticketId)
  if (ticket) await linkGitcodePull(ctx, client, ticket, number, agent)
  return undefined
}

/** Builds idempotent outbound notices for IM conversations when a ticket ends via a GitCode PR. */
export function gitcodePullEndNotices(ticket: Ticket, request: string, repository: string, host?: string): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => item.closed && gitcodePullNumber(item.thread) !== undefined)
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow || !repository) return []
  const number = gitcodePullNumber(follow.thread)!
  const url = gitcodePage(repository, number, true, host)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR #${number}](${url}) 已合并。` : `[PR #${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[PR #${number}](${url}) has merged.` : `[PR #${number}](${url}) was closed without merging.`
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('pr-terminal-gitcode', String(number), channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}

function originIssue(ctx: Pick<SourceContext, 'triggers'>, ticket: Pick<Ticket, 'origin'>): number | undefined {
  const trigger = ctx.triggers.get(ticket.origin.triggerId)
  if (!trigger || trigger.source !== SOURCE || trigger.meta.isPr === true || trigger.meta.ci === true) return undefined
  const number = Number(trigger.meta.number)
  return Number.isInteger(number) && number > 0 ? number : undefined
}
