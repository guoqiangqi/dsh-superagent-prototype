/** Policy gates: a maintainer confirms before an issue becomes a ticket, again before code changes, and again on the pull request before it merges. The router starts the worker when the ticket is accepted; until development is authorized the worker may talk and inspect. */
import type { Ticket, Trigger } from '../core/index.ts'
import type { Forge } from '../hosting/forge.ts'
import { CliError, type Commands } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import type { Settings } from '../policy.ts'
import { checkBlocksAccept } from '../issue-check/decide.ts'
import { acceptConfirmed, confirmationIntent, delegatedMerge, developmentAsk, implementConfirmed, isMaintainer, mergeConfirmed, type ConfirmAction } from '../review/confirm.ts'
import { parseOwnership } from '../review/owners.ts'
import { implementHoldRelay } from './notices.ts'
import type { Store } from './store.ts'
import { z } from 'zod'

const DISCLOSURE = 'This is by an automated agent, not a human.'
const Comment = z.object({ user: z.object({ login: z.string() }), body: z.string() })
const Spoken = z.object({
  user: z.object({ login: z.string() }).nullish(), body: z.string().nullish(),
  created_at: z.string().nullish(), submitted_at: z.string().nullish(),
})

/**
 * Reads MAINTAINERS at the repository root and applies the Policy's three switches.
 * Pull-request review does not read these switches, and this does not choose reviewers.
 */
export class IssueConfirmation {
  constructor(private readonly store: Pick<Store, 'get' | 'set' | 'delete' | 'triggers' | 'settings' | 'tickets'>,
    private readonly commands: () => Commands, private readonly log: (message: string) => void,
    private readonly tell?: (id: string, text: string) => void,
    private readonly judge?: (action: ConfirmAction, text: string) => Promise<boolean>,
    private readonly gitcode?: () => Forge | undefined) {}
  /**
   * Why an accept must wait, or undefined when the trigger may become a ticket.
   * A maintainer who wrote the issue, or whose confirmation is already on it, does not wait.
   */
  async refuseAccept(triggerId: string): Promise<string | undefined> {
    const blocked = this.blockedByCheck(triggerId)
    if (blocked) return blocked
    const { accept } = this.flags()
    if (!accept) return undefined
    const trigger = this.store.triggers.get(triggerId)
    const number = issueNumber(trigger)
    if (!trigger || number === undefined) return undefined
    try {
      const people = await this.maintainers()
      const comments = await this.comments(number, trigger)
      if (acceptConfirmed(people, trigger.actor.id, comments)) return undefined
      if (await this.allows('accept', people, comments)) return undefined
      await this.askAccept(trigger.id, number, people)
      return people.length
        ? `A person named in the repository root MAINTAINERS file must reply 确认 on issue #${number}, mentioning the agent, before this becomes a ticket.`
        : 'MAINTAINERS at the repository root names no account, so this issue cannot become a ticket.'
    } catch (error) {
      this.log(`accept confirmation for ${triggerId} failed: ${error instanceof Error ? error.message : String(error)}`)
      return 'Maintainer confirmation could not be read. Retry this accept once MAINTAINERS is readable.'
    }
  }
  /**
   * The acknowledgement to post on the issue. The extra sentence is added only while automatic implementation
   * still waits for its own confirmation.
   */
  async developmentAsk(text: string, triggerId?: string): Promise<string> {
    if (!this.flags().implement || this.skipsDevelopmentAsk(triggerId)) return developmentAsk(text, false, [])
    try { return developmentAsk(text, true, await this.maintainers()) }
    catch (error) {
      this.log(`implementation ask failed: ${error instanceof Error ? error.message : String(error)}`)
      return developmentAsk(text, true, [])
    }
  }
  /** A pull-request mention, or one a ticket already handed back, is not an issue accept waiting to start development. */
  private skipsDevelopmentAsk(triggerId?: string): boolean {
    if (!triggerId) return false
    const trigger = this.store.triggers.get(triggerId)
    if (trigger?.meta.isPr === true) return true
    return (this.store.triggers.disposition(triggerId)?.handbacks?.length ?? 0) > 0
  }
  /** True when code changes are not authorized yet. The worker still starts and may talk and inspect. */
  async hold(ticket: Ticket): Promise<boolean> {
    if (ticket.mandate.basis.via === 'delegation') return ticket.mandate.basis.task !== 'code'
    const flags = this.flags()
    if (!flags.implement) return false
    const origin = this.store.triggers.get(ticket.origin.triggerId)
    const number = issueNumber(origin)
    if (!origin || number === undefined) return false
    try {
      const people = await this.maintainers()
      const comments = ticket.inputs.flatMap(input => {
        if (input.kind !== 'trigger' || !input.human) return []
        const trigger = this.store.triggers.get(input.triggerId)
        return trigger ? [{ actor: trigger.actor.id, text: trigger.text, origin: input.triggerId === ticket.origin.triggerId }] : []
      })
      if (implementConfirmed(people, comments, flags.accept)) { this.store.delete(KV.review.confirm(ticket.id)); return false }
      const later = comments.filter(comment => !(flags.accept && comment.origin))
      if (await this.allows('implement', people, later)) { this.store.delete(KV.review.confirm(ticket.id)); return false }
      await this.askImplement(ticket.id, number, people)
      this.promptHold(ticket.id, number, people)
      return true
    } catch (error) {
      this.log(`implementation confirmation for ${ticket.id} failed: ${error instanceof Error ? error.message : String(error)}`)
      return true
    }
  }
  /**
   * Merges one pull request because an allowed person @mentioned the agent and asked for it.
   * This does not enable auto-merge. While the merge switch is on, the sender must be a maintainer.
   */
  async mergePull(number: number, actor: string, source = 'github'): Promise<{ merged: true; sha?: string } | { refused: string }> {
    if (source === 'gitcode') return this.mergeGitcode(number, actor)
    const key = KV.review.merge(String(number))
    try {
      if (this.flags().merge) {
        const refusal = delegatedMerge(true, actor, await this.maintainers(), this.store.get(key) !== undefined)
        if (refusal) return { refused: refusal }
      }
      const raw = await this.commands().put(`pulls/${number}/merge`, {})
      const parsed = JSON.parse(raw) as { sha?: string; merged?: boolean; message?: string }
      if (parsed.merged === false) return { refused: parsed.message || 'GitHub did not merge the pull request' }
      this.store.set(key, { number, at: new Date().toISOString() })
      try { await this.post(number, `应 @${actor} 的委托合入这条 PR。`, `<!-- dsh-superagent-delegated-merge:${number} -->`) }
      catch (error) { this.log(`merge note for #${number} failed: ${error instanceof Error ? error.message : String(error)}`) }
      return { merged: true, ...(parsed.sha ? { sha: parsed.sha } : {}) }
    } catch (error) {
      return { refused: error instanceof Error ? error.message : String(error) }
    }
  }
  /** Merges a GitCode pull request with that source's token. A GitCode number is not sent to GitHub. */
  private async mergeGitcode(number: number, actor: string): Promise<{ merged: true; sha?: string } | { refused: string }> {
    const forge = this.gitcode?.()
    if (!forge) return { refused: 'GitCode is not configured' }
    const key = KV.gitcode.merge(String(number))
    try {
      if (this.flags().merge) {
        const refusal = delegatedMerge(true, actor, await this.peopleOf('gitcode'), this.store.get(key) !== undefined)
        if (refusal) return { refused: refusal }
      }
      const parsed = await forge.merge(number)
      if (parsed.merged === false) return { refused: parsed.message || 'GitCode did not merge the pull request' }
      this.store.set(key, { number, at: new Date().toISOString() })
      try { await forge.comment(number, `${DISCLOSURE}\n\n应 @${actor} 的委托合入这条 PR。\n\n<!-- dsh-superagent-delegated-merge:${number} -->`) }
      catch (error) { this.log(`merge note for GitCode #${number} failed: ${error instanceof Error ? error.message : String(error)}`) }
      return { merged: true }
    } catch (error) {
      return { refused: error instanceof Error ? error.message : String(error) }
    }
  }
  /**
   * Records a maintainer confirmation written on the pull request at or after the ready report.
   * A comment from before that report, and any confirmation on the issue, does not allow the merge.
   */
  async noteMerge(number: number, actor: string, text: string, at: string, source = 'github'): Promise<void> {
    if (!this.flags().merge) return
    const readyAt = this.readyAt(number, source)
    if (!readyAt || at < readyAt) return
    try {
      if (!isMaintainer(await this.peopleOf(source), actor) || !await this.mergeIntent(text)) return
      this.store.set(this.mergeRecord(source, number), { number, at })
    } catch (error) {
      this.log(`merge confirmation for #${number} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  /**
   * Asks once per ready report when the merge switch is on and nobody has confirmed since that report.
   * Does nothing while the switch is off, or while the pull request's ticket has not reported ready.
   */
  async askMerge(number: number, source = 'github'): Promise<void> {
    if (!this.flags().merge || this.delegationOnly(number, source)) return
    const readyAt = this.readyAt(number, source)
    if (!readyAt) return
    const key = this.mergeRecord(source, number)
    const confirmed = this.store.get(key)
    if (confirmed && confirmed.at >= readyAt) return
    if (confirmed) this.store.delete(key)
    const asked = this.mergeAskRecord(source, number)
    if ((this.store.get(asked)?.at ?? '') >= readyAt) return
    try {
      const people = await this.peopleOf(source)
      const comments = await this.spokenOf(number, source)
      const at = mergeConfirmed(people, comments, readyAt) ?? await this.judgedMerge(people, comments, readyAt)
      if (at) { this.store.set(key, { number, at }); return }
      const who = people.map(person => `@${person}`).join(' ')
      const text = people.length
        ? `合入这条 PR 之前，需要 MAINTAINERS 里的人确认。请 ${who} 在这条 PR 上说明可以合入。回复「确认」也可以。Issue 上的确认不算。`
        : '仓库根目录的 MAINTAINERS 里没有人员账号，所以这条 PR 先不合入。'
      await this.postOn(number, text, `<!-- dsh-superagent-merge:${number} -->`, source)
      this.store.set(asked, { number, at: new Date().toISOString() })
    } catch (error) {
      this.log(`merge confirmation for #${number} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  /** A later maintainer reply whose wording is not a short confirmation, when the model reads it as authorizing `action`. */
  private async allows(action: ConfirmAction, people: readonly string[], comments: readonly { actor: string; text: string }[]): Promise<boolean> {
    if (!this.judge) return false
    const latest = comments.filter(comment => isMaintainer(people, comment.actor) && confirmationIntent(comment.text, action) === 'ask').at(-1)
    return latest ? this.judge(action, latest.text) : false
  }
  /** True when `text` is a short merge confirmation, or the model reads it as one. A refusal is not. */
  private async mergeIntent(text: string): Promise<boolean> {
    const intent = confirmationIntent(text, 'merge')
    if (intent === 'yes') return true
    return intent === 'ask' && !!this.judge && await this.judge('merge', text)
  }
  /** When the latest maintainer reply after `readyAt` is read as authorizing the merge. */
  private async judgedMerge(people: readonly string[], comments: readonly { actor: string; text: string; at: string }[], readyAt: string): Promise<string | undefined> {
    const latest = comments.filter(comment => comment.at >= readyAt && isMaintainer(people, comment.actor) && confirmationIntent(comment.text, 'merge') === 'ask').at(-1)
    return latest && await this.allows('merge', people, [latest]) ? latest.at : undefined
  }
  private blockedByCheck(triggerId: string): string | undefined {
    const { issueCheck } = this.store.settings()
    const number = issueNumber(this.store.triggers.get(triggerId))
    if (number === undefined || !checkBlocksAccept(issueCheck.enabled, issueCheck.blockAccept, this.store.get(KV.issueCheck.result(String(number)))?.passed)) return undefined
    return `Issue #${number} has not passed the content check. The author needs the check to pass before this becomes a ticket.`
  }
  private flags(): Settings['policy']['maintainer'] { return this.store.settings().policy.maintainer }
  private async maintainers(): Promise<string[]> {
    const text = await this.read('MAINTAINERS')
    return parseOwnership(text ?? '').people
  }
  private async read(path: string): Promise<string | undefined> {
    try { return await this.commands().api(`contents/${path.split('/').map(encodeURIComponent).join('/')}`, '-H', 'Accept: application/vnd.github.raw') }
    catch (error) { if (error instanceof CliError && error.code === 404) return undefined; throw error }
  }
  private async comments(number: number, trigger: Trigger): Promise<{ actor: string; text: string }[]> {
    const listed = await this.commands().pages(Comment, `issues/${number}/comments?per_page=100`)
    return [{ actor: trigger.actor.id, text: trigger.text }, ...listed.map(comment => ({ actor: comment.user.login, text: comment.body }))]
  }
  private async askAccept(triggerId: string, number: number, people: string[]): Promise<void> {
    if (this.store.get(KV.review.accept(triggerId))) return
    const text = people.length
      ? `接纳这条 Issue 为工单之前，需要 MAINTAINERS 里的人确认。请 ${people.map(person => `@${person}`).join(' ')} 说明可以接纳，并 @ 智能体。回复「确认」也可以。`
      : '仓库根目录的 MAINTAINERS 里没有人员账号，所以这条 Issue 还不能接纳为工单。'
    await this.post(number, text, `<!-- dsh-superagent-accept:${triggerId} -->`)
    this.store.set(KV.review.accept(triggerId), { number })
  }
  /** Tells the main Session once that this ticket is queued for a separate implementation confirmation. */
  private promptHold(ticketId: string, number: number, people: readonly string[]): void {
    if (!this.tell) return
    const relay = implementHoldRelay(ticketId, number, people)
    const saved = KV.review.held(ticketId)
    if (this.store.get(saved) === relay.id) return
    this.store.set(saved, relay.id)
    this.tell(relay.id, relay.text)
  }
  private async askImplement(ticketId: string, number: number, people: string[]): Promise<void> {
    if (this.store.get(KV.review.confirm(ticketId))) return
    const who = people.map(person => `@${person}`).join(' ')
    const text = people.length
      ? `自动实现之前还需要 MAINTAINERS 里的人再确认一次。请 ${who} 说明可以开始开发，并 @ 智能体。回复「确认」也可以。这次确认和接纳工单是分开的。`
      : '仓库根目录的 MAINTAINERS 里没有人员账号，所以这个工单先不开始实现。'
    await this.post(number, text, `<!-- dsh-superagent-confirm:${ticketId} -->`)
    this.store.set(KV.review.confirm(ticketId), { number })
  }
  private async post(number: number, text: string, marker: string): Promise<void> {
    await this.commands().api(`issues/${number}/comments`, '--method', 'POST', '-f', `body=${DISCLOSURE}\n\n${text}\n\n${marker}`)
  }
  /** True when every open ticket following this pull request was opened by a GitHub mention. Those tickets do not use the merge switch. */
  private delegationOnly(number: number, source = 'github'): boolean {
    const followers = this.followers(number, source)
    return followers.length > 0 && followers.every(ticket => ticket.mandate.basis.via === 'delegation')
  }
  /** Open tickets that still follow this pull request on `source`. GitCode number 9 is not GitHub number 9. */
  private followers(number: number, source = 'github'): Ticket[] {
    const thread = `${source === 'gitcode' ? 'gitcode' : 'github'}:${number}`
    return this.store.tickets.open().filter(ticket => ticket.follows?.some(item => item.thread === thread && !item.closed))
  }
  /** When an open ticket that follows this pull request, other than a mention ticket, last reported ready. */
  private readyAt(number: number, source = 'github'): string | undefined {
    const times = this.followers(number, source).flatMap(ticket => {
      if (ticket.mandate.basis.via === 'delegation') return []
      const report = ticket.assignments.at(-1)?.report
      return report?.state === 'ready' ? [report.at] : []
    })
    return times.sort().at(-1)
  }
  private mergeRecord(source: string, number: number) {
    return source === 'gitcode' ? KV.gitcode.merge(String(number)) : KV.review.merge(String(number))
  }
  private mergeAskRecord(source: string, number: number) {
    return source === 'gitcode' ? KV.gitcode.mergeAsk(String(number)) : KV.review.mergeAsk(String(number))
  }
  /** People named in that host's MAINTAINERS. A GitCode pull request does not read the GitHub file. */
  private async peopleOf(source: string): Promise<string[]> {
    if (source !== 'gitcode') return this.maintainers()
    const forge = this.gitcode?.()
    return parseOwnership(forge ? await forge.maintainers() : '').people
  }
  /** Comments on that host's pull request. A GitCode comment is not a confirmation of the GitHub pull request. */
  private async spokenOf(number: number, source: string): Promise<{ actor: string; text: string; at: string }[]> {
    if (source !== 'gitcode') return this.pullComments(number)
    const forge = this.gitcode?.()
    if (!forge) return []
    return (await forge.comments(number, true)).flatMap(comment => comment.at ? [{ actor: comment.actor, text: comment.text, at: comment.at }] : [])
  }
  private async postOn(number: number, text: string, marker: string, source: string): Promise<void> {
    if (source !== 'gitcode') { await this.post(number, text, marker); return }
    await this.gitcode?.()?.comment(number, `${DISCLOSURE}\n\n${text}\n\n${marker}`)
  }
  private async pullComments(number: number): Promise<{ actor: string; text: string; at: string }[]> {
    const commands = this.commands()
    const spoken = await Promise.all([
      commands.pages(Spoken, `issues/${number}/comments?per_page=100`),
      commands.pages(Spoken, `pulls/${number}/reviews?per_page=100`),
    ])
    return spoken.flat().flatMap(comment => {
      const at = comment.submitted_at ?? comment.created_at
      return comment.user && comment.body && at ? [{ actor: comment.user.login, text: comment.body, at }] : []
    })
  }
}

function issueNumber(trigger: Trigger | undefined): number | undefined {
  if (!trigger || trigger.source !== 'github' || trigger.meta.isPr === true || trigger.meta.ci === true) return undefined
  const number = Number(trigger.meta.number)
  return Number.isInteger(number) && number > 0 ? number : undefined
}
