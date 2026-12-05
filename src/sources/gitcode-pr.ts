/** Binds a pull request the GitCode account opened back to the ticket whose branch it is, and closes that ticket's issue after a merge. */
import { liveTicket, type Ticket } from '../core/index.ts'
import { GitcodeClient } from '../hosting/gitcode-api.ts'
import { GitcodeForge } from '../hosting/gitcode-forge.ts'
import { KV } from '../kv.ts'
import { sameName } from '../infra/text.ts'
import { linkedBody } from './github-pull.ts'
import { clientOf } from './gitcode-channel.ts'
import type { SourceContext } from './host.ts'
import { gitcodePage, SOURCE } from './gitcode-trigger.ts'

export interface GitcodePullRow {
  number?: number
  title?: string
  body?: string | null
  state?: string
  html_url?: string
  user?: { login?: string } | null
  head?: { sha?: string; ref?: string }
  updated_at?: string
  assignees?: { login?: string }[] | null
}
/**
 * The one open GitCode ticket whose directory name is the branch's last segment.
 * A GitHub ticket with the same name is not a match, and two matches bind neither.
 */
export function ticketForBranch(tickets: readonly Ticket[], ref: string, origin: (ticket: Ticket) => string | undefined): Ticket | undefined {
  const name = ref.split('/').filter(Boolean).at(-1)
  if (!name) return undefined
  const matches = tickets.filter(ticket => ticket.execution?.name === name && origin(ticket) === 'gitcode')
  return matches.length === 1 ? matches[0] : undefined
}
/** True when `ticket` already follows a different open pull request. A closed follow of `thread` does not count. */
export function followsAnotherPull(ticket: Pick<Ticket, 'follows'>, thread: string): boolean {
  return (ticket.follows ?? []).some(item => !item.closed && item.thread.startsWith(`${SOURCE}:`) && item.thread !== thread)
}

/** Follows an agent pull request on a ticket branch, and ends that follow when GitCode reports it merged or closed. */
export async function adoptGitcodePull(ctx: SourceContext, client: GitcodeClient, pull: GitcodePullRow, agent: string, repository: string): Promise<void> {
  const number = pull.number ?? 0
  if (!number) return
  const thread = `${SOURCE}:${number}`
  const state = (pull.state ?? '').toLowerCase()
  const ended = state === 'closed' || state === 'close' || state === 'merged'
  if (ended) {
    if (state === 'merged') await closeOrigins(ctx, client, number)
    const open = ctx.tickets.open().some(ticket => ticket.follows?.some(item => item.thread === thread && !item.closed))
    if (open) ctx.tickets.threadClosed({ source: SOURCE, id: String(number) }, state === 'merged' ? 'merged' : 'closed', pull.updated_at ?? new Date().toISOString())
    return
  }
  if (state && state !== 'open' && state !== 'opened') return
  if (!pull.user?.login || !sameName(pull.user.login, agent)) return
  const ticket = ticketForBranch(ctx.tickets.open(), pull.head?.ref ?? '', item => ctx.triggers.get(item.origin.triggerId)?.source)
  if (!ticket) return
  const follow = ticket.follows?.find(item => item.thread === thread)
  const claimed = (!follow || follow.closed) && (!!follow?.closed || !followsAnotherPull(ticket, thread))
  if (claimed) {
    ctx.atomic(() => {
      ctx.tickets.bindThread(ticket.id, { source: SOURCE, id: String(number) }, true)
      ctx.threads.describe(thread, { label: pull.title || `#${number}`, url: pull.html_url || gitcodePage(repository, number, true) })
      ctx.threads.patch(thread, { isPr: true, number, prAuthor: pull.user?.login })
    })
    ctx.reviewPull?.(number, 'pr_bound', SOURCE)
  }
  if (claimed || (follow?.own && !follow.closed)) await link(ctx, client, ticket, number, agent)
}
async function link(ctx: SourceContext, client: GitcodeClient, ticket: Ticket, number: number, agent: string): Promise<void> {
  const issue = originIssue(ctx, ticket)
  if (!issue || issue === number) return
  const current = await client.get<GitcodePullRow>(`pulls/${number}`)
  const body = linkedBody(current.body, issue)
  if (body) await client.json('PATCH', `pulls/${number}`, { body })
  const forge = new GitcodeForge(client, agent)
  const people = (await forge.load(issue, false)).assignees.map(person => person.login)
  const have = new Set((current.assignees ?? []).flatMap(person => person.login ? [person.login.toLowerCase()] : []))
  for (const login of people) {
    if (!login || sameName(login, agent) || have.has(login.toLowerCase())) continue
    await forge.addAssignee(number, login, true)
    have.add(login.toLowerCase())
  }
}
async function closeOrigins(ctx: SourceContext, client: GitcodeClient, number: number): Promise<void> {
  const forge = new GitcodeForge(client, '')
  for (const ticket of ctx.tickets.open()) {
    const follow = ticket.follows?.find(item => item.thread === `${SOURCE}:${number}`)
    if (!follow?.own) continue
    const issue = originIssue(ctx, ticket)
    if (!issue || issue === number || ctx.state.get(KV.gitcode.settled(String(number))) === issue) continue
    await forge.closeIssue(issue)
    ctx.state.set(KV.gitcode.settled(String(number)), issue)
  }
}
/**
 * Binds a pull request a worker reported on a GitCode ticket.
 * The same rule as GitHub: the source pull request, or one this account opened on the ticket's branch.
 * A closed pull request is not an error and is not followed again from the report.
 */
export async function claimGitcodeReport(ctx: SourceContext, ticketId: string, number: number): Promise<string | undefined> {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const config = ctx.config<{ repository?: string; token?: string; login?: string }>(SOURCE)
  const client = clientOf(config)
  const agent = config?.login ?? ''
  if (!client || !agent) return 'This ticket\'s pull request is on GitCode, and that source has no repository or token'
  const pull = { ...await client.get<GitcodePullRow>(`pulls/${number}`), number }
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const started = source?.source === SOURCE && source.meta.isPr === true && Number(source.meta.number) === number
  const opened = !!pull.user?.login && sameName(pull.user.login, agent) && !!ticketForBranch([ticket], pull.head?.ref ?? '', () => SOURCE)
  if (!started && !opened) {
    return `PR does not belong to this ticket: use the source PR or a PR by ${agent} from a branch whose last path segment is DSH_SUPERAGENT_NAME`
  }
  const owner = ctx.tickets.open().find(item => item.id !== ticketId && item.follows?.some(follow => follow.thread === `${SOURCE}:${number}` && !follow.closed))
  if (owner) return 'PR already belongs to another active ticket'
  const state = (pull.state ?? '').toLowerCase()
  if (state === 'open' || state === 'opened') await adoptGitcodePull(ctx, client, pull, agent, config?.repository ?? '')
  return undefined
}
function originIssue(ctx: Pick<SourceContext, 'triggers'>, ticket: Pick<Ticket, 'origin'>): number | undefined {
  const trigger = ctx.triggers.get(ticket.origin.triggerId)
  if (!trigger || trigger.source !== SOURCE || trigger.meta.isPr === true || trigger.meta.ci === true) return undefined
  const number = Number(trigger.meta.number)
  return Number.isInteger(number) && number > 0 ? number : undefined
}
