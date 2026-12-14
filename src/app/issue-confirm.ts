/** Policy gates: a maintainer confirms before an issue becomes a ticket, again before code changes, and again on the pull request before it merges across GitHub and GitCode. */
import type { Ticket, Trigger } from '../core/index.ts'
import { ForgeRegistry, type Forge, type ForgeSource } from '../hosting/forge.ts'
import { GithubForge } from '../hosting/github-forge.ts'
import { resolveSourceRosterFiles, selectRosterPaths } from '../hosting/roster.ts'
import type { Commands } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import type { Settings } from '../policy.ts'
import { checkBlocksAccept } from '../plugins/issue-check/decide.ts'
import { acceptConfirmed, confirmationIntent, delegatedMerge, developmentAsk, implementConfirmed, isMaintainer, mergeConfirmed, type ConfirmAction } from '../plugins/review/confirm.ts'
import { parseOwnership } from '../plugins/review/owners.ts'
import { parseModules, withoutModulesSection } from '../workflow/task.ts'
import { gitcodePullNumber } from '../plugins/gitcode-watch/gitcode-pr.ts'
import { implementHoldRelay } from './notices.ts'
import { mergeWithGovernance } from './governance-slot-adapters.ts'
import type { PolicyEngineBridge } from './policy-engine-bridge.ts'
import type { Store } from './store.ts'

const DISCLOSURE = 'This is by an automated agent, not a human.'

/**
 * Reads MAINTAINERS at the repository root and applies the Policy's three switches on both GitHub and GitCode.
 * Pull-request review does not read these switches, and this does not choose reviewers.
 */
export class IssueConfirmation {
  private readonly forges: ForgeRegistry
  constructor(private readonly store: Pick<Store, 'get' | 'set' | 'delete' | 'triggers' | 'settings' | 'tickets'>,
    commands: () => Commands, private readonly log: (message: string) => void,
    private readonly tell?: (id: string, text: string) => void,
    private readonly judge?: (action: ConfirmAction, text: string) => Promise<boolean>,
    gitcode?: () => Forge | undefined,
    forges?: ForgeRegistry,
    private readonly extraMaintainers?: () => readonly string[]) {
    this.forges = forges ?? new ForgeRegistry({
      github: () => new GithubForge(commands),
      ...(gitcode ? { gitcode } : {}),
    })
  }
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
    const target = issueTarget(trigger)
    if (!trigger || !target) return undefined
    try {
      const people = await this.peopleOf(target.source)
      const comments = await this.issueComments(target.source, target.number, trigger)
      if (acceptConfirmed(people, trigger.actor.id, comments)) return undefined
      if (await this.allows('accept', people, comments)) return undefined
      await this.askAccept(trigger.id, target.number, people, target.source)
      return people.length
        ? `A person named in the repository root MAINTAINERS file must reply 确认 on issue #${target.number}, mentioning the agent, before this becomes a ticket.`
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
    const trigger = triggerId ? this.store.triggers.get(triggerId) : undefined
    const source: ForgeSource = trigger?.source === 'gitcode' ? 'gitcode' : 'github'
    try { return developmentAsk(text, true, await this.peopleOf(source)) }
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
    const target = issueTarget(origin)
    if (!origin || !target) return false
    try {
      const people = await this.peopleOf(target.source)
      const comments = ticket.inputs.flatMap(input => {
        if (input.kind !== 'trigger' || !input.human) return []
        const trigger = this.store.triggers.get(input.triggerId)
        return trigger ? [{ actor: trigger.actor.id, text: trigger.text, origin: input.triggerId === ticket.origin.triggerId }] : []
      })
      if (implementConfirmed(people, comments, flags.accept)) { this.store.delete(KV.review.confirm(ticket.id)); return false }
      const later = comments.filter(comment => !(flags.accept && comment.origin))
      if (await this.allows('implement', people, later)) { this.store.delete(KV.review.confirm(ticket.id)); return false }
      await this.askImplement(ticket.id, target.number, people, target.source)
      this.promptHold(ticket.id, target.number, people, target.source)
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
  async mergePull(number: number, actor: string, source = 'github', policy?: PolicyEngineBridge): Promise<{ merged: true; sha?: string } | { refused: string }> {
    const forge = this.forges.get(source)
    if (!forge) return { refused: `${source === 'gitcode' ? 'GitCode' : 'GitHub'} is not configured` }
    const key = this.mergeRecord(forge.source, number)
    try {
      if (this.flags().merge) {
        const refusal = delegatedMerge(true, actor, await this.peopleOf(forge.source), this.store.get(key) !== undefined)
        if (refusal) return { refused: refusal }
      }
      const expectedHeadSha = policy ? (await forge.load(number, true)).head?.sha : undefined
      const parsed = await mergeWithGovernance(forge, policy, number, actor, expectedHeadSha)
      if (parsed.unreadable) return { refused: `${forge.hostLabel} did not return a merge result` }
      if (parsed.merged !== true) return { refused: parsed.message || `${forge.hostLabel} did not merge the pull request` }
      this.store.set(key, { number, at: new Date().toISOString() })
      try { await this.postOn(number, `应 @${actor} 的委托合入这条 PR。`, `<!-- dsh-superagent-delegated-merge:${number} -->`, forge.source, true) }
      catch (error) { this.log(`merge note for ${forge.hostLabel} #${number} failed: ${error instanceof Error ? error.message : String(error)}`) }
      return { merged: true, ...(parsed.sha ? { sha: parsed.sha } : {}) }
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
      await this.postOn(number, text, `<!-- dsh-superagent-merge:${number} -->`, source, true)
      this.store.set(asked, { number, at: new Date().toISOString() })
    } catch (error) {
      this.log(`merge confirmation for #${number} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  private async allows(action: ConfirmAction, people: readonly string[], comments: readonly { actor: string; text: string }[]): Promise<boolean> {
    if (!this.judge) return false
    const latest = comments.filter(comment => isMaintainer(people, comment.actor) && confirmationIntent(comment.text, action) === 'ask').at(-1)
    return latest ? this.judge(action, latest.text) : false
  }
  private async mergeIntent(text: string): Promise<boolean> {
    const intent = confirmationIntent(text, 'merge')
    if (intent === 'yes') return true
    return intent === 'ask' && !!this.judge && await this.judge('merge', text)
  }
  private async judgedMerge(people: readonly string[], comments: readonly { actor: string; text: string; at: string }[], readyAt: string): Promise<string | undefined> {
    const latest = comments.filter(comment => comment.at >= readyAt && isMaintainer(people, comment.actor) && confirmationIntent(comment.text, 'merge') === 'ask').at(-1)
    return latest && await this.allows('merge', people, [latest]) ? latest.at : undefined
  }
  private blockedByCheck(triggerId: string): string | undefined {
    const { issueCheck } = this.store.settings()
    const target = issueTarget(this.store.triggers.get(triggerId))
    if (!target) return undefined
    const resultKey = target.source === 'gitcode' ? KV.gitcode.check(String(target.number)) : KV.issueCheck.result(String(target.number))
    if (!checkBlocksAccept(issueCheck.enabled, issueCheck.blockAccept, this.store.get(resultKey)?.passed)) return undefined
    return `Issue #${target.number} has not passed the content check. The author needs the check to pass before this becomes a ticket.`
  }
  private flags(): Settings['policy']['maintainer'] { return this.store.settings().policy.maintainer }
  private async issueComments(source: ForgeSource, number: number, trigger: Trigger): Promise<{ actor: string; text: string }[]> {
    const forge = this.forges.get(source)
    const listed = forge ? await forge.comments(number, false) : []
    return [{ actor: trigger.actor.id, text: trigger.text }, ...listed.map(comment => ({ actor: comment.actor, text: comment.text }))]
  }
  private async askAccept(triggerId: string, number: number, people: string[], source: ForgeSource): Promise<void> {
    if (this.store.get(KV.review.accept(triggerId))) return
    const text = people.length
      ? `接纳这条 Issue 为工单之前，需要 MAINTAINERS 里的人确认。请 ${people.map(person => `@${person}`).join(' ')} 说明可以接纳，并 @ 智能体。回复「确认」也可以。`
      : '仓库根目录的 MAINTAINERS 里没有人员账号，所以这条 Issue 还不能接纳为工单。'
    await this.postOn(number, text, `<!-- dsh-superagent-accept:${triggerId} -->`, source, false)
    this.store.set(KV.review.accept(triggerId), { number })
  }
  private promptHold(ticketId: string, number: number, people: readonly string[], source: ForgeSource): void {
    if (!this.tell) return
    const relay = implementHoldRelay(ticketId, number, people, source)
    const saved = KV.review.held(ticketId)
    if (this.store.get(saved) === relay.id) return
    this.store.set(saved, relay.id)
    this.tell(relay.id, relay.text)
  }
  private async askImplement(ticketId: string, number: number, people: string[], source: ForgeSource): Promise<void> {
    if (this.store.get(KV.review.confirm(ticketId))) return
    const who = people.map(person => `@${person}`).join(' ')
    const text = people.length
      ? `自动实现之前还需要 MAINTAINERS 里的人再确认一次。请 ${who} 说明可以开始开发，并 @ 智能体。回复「确认」也可以。这次确认和接纳工单是分开的。`
      : '仓库根目录的 MAINTAINERS 里没有人员账号，所以这个工单先不开始实现。'
    await this.postOn(number, text, `<!-- dsh-superagent-confirm:${ticketId} -->`, source, false)
    this.store.set(KV.review.confirm(ticketId), { number })
  }
  private delegationOnly(number: number, source = 'github'): boolean {
    const followers = this.followers(number, source)
    return followers.length > 0 && followers.every(ticket => ticket.mandate.basis.via === 'delegation')
  }
  private followers(number: number, source = 'github'): Ticket[] {
    return this.store.tickets.open().filter(ticket => ticket.follows?.some(item => {
      if (item.closed) return false
      return source === 'gitcode' ? gitcodePullNumber(item.thread) === number : item.thread === `github:${number}`
    }))
  }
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
  private async peopleOf(source: string): Promise<string[]> {
    const forge = this.forges.get(source)
    if (!forge) return []
    const settings = this.store.settings()
    const files = resolveSourceRosterFiles(settings, source)
    const paths = selectRosterPaths(settings.policy.workflow.roster, files)
    const texts = await Promise.all(paths.map(path => forge.maintainers(path).catch(() => '')))
    const seen = new Set<string>()
    const out: string[] = []
    for (const text of texts) {
      if (!text) continue
      for (const person of [...parseOwnership(withoutModulesSection(text)).people, ...parseModules(text).flatMap(mod => mod.people)]) {
        const key = person.toLowerCase()
        if (!seen.has(key)) { seen.add(key); out.push(person) }
      }
    }
    for (const login of this.extraMaintainers?.() ?? []) {
      const trimmed = login.trim()
      if (!trimmed) continue
      const key = trimmed.toLowerCase()
      if (!seen.has(key)) { seen.add(key); out.push(trimmed) }
    }
    return out
  }
  private async spokenOf(number: number, source: string): Promise<{ actor: string; text: string; at: string }[]> {
    const forge = this.forges.get(source)
    if (!forge) return []
    return (await forge.comments(number, true)).flatMap(comment => comment.at ? [{ actor: comment.actor, text: comment.text, at: comment.at }] : [])
  }
  private async postOn(number: number, text: string, marker: string, source: string, pull: boolean): Promise<void> {
    await this.forges.get(source)?.comment(number, `${DISCLOSURE}\n\n${text}\n\n${marker}`, pull)
  }
}

function issueTarget(trigger: Trigger | undefined): { source: ForgeSource; number: number } | undefined {
  if (!trigger || (trigger.source !== 'github' && trigger.source !== 'gitcode') || trigger.meta.isPr === true || trigger.meta.ci === true) return undefined
  const number = Number(trigger.meta.number)
  return Number.isInteger(number) && number > 0 ? { source: trigger.source, number } : undefined
}
