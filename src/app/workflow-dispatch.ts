/** Assigns module owners and turns one @mention into one ticket, a close, a merge, or a refusal across GitHub and GitCode. */
import type { Engine, Ticket, Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { KV } from '../kv.ts'
import type { Settings } from '../policy.ts'
import { checkBlocksAccept } from '../issue-check/decide.ts'
import { parseOwnership } from '../review/owners.ts'
import { allowed, classify, contextFor, namedAssignees, parseModules, resolveOwner, type MentionAction, type ModuleOwner, type TaskContext } from '../workflow/task.ts'
import { workflowRelay } from './notices.ts'
import { ForgeRegistry, type Forge, type ForgeItem } from '../hosting/forge.ts'
import { GithubForge } from '../hosting/github-forge.ts'
import { withQuotedRequest } from '../sources/github-channel.ts'
import { gitcodeThreadKey } from '../sources/gitcode-trigger.ts'
import type { Store } from './store.ts'

const DISCLOSURE = 'This is by an automated agent, not a human.'
const MARKER = '<!-- dsh-superagent-triage -->'

/**
 * After a content check passes, assigns the module owner on the item's host and comments once.
 * A later mention opens or continues one ticket of the asked kind. Other tickets on that issue are not told.
 * Uses `ForgeRegistry` so GitHub and GitCode share one identical workflow implementation.
 */
export class WorkflowDispatch {
  private readonly forges: ForgeRegistry
  constructor(commands: () => Commands, private readonly store: Pick<Store, 'get' | 'set' | 'threads' | 'tickets'>,
    private readonly settings: () => Settings, private readonly engine: Pick<Engine, 'openTask' | 'steer'>,
    private readonly agent: () => string, private readonly log: (message: string) => void,
    private readonly reviewPull?: (number: number, when: 'pr_bound' | 'head_advanced', source?: string) => void,
    private readonly tell?: (id: string, text: string) => void,
    private readonly read?: (text: string, place: 'issue' | 'pull') => Promise<MentionAction | undefined>,
    gitcode?: () => Forge | undefined,
    forges?: ForgeRegistry) {
    this.forges = forges ?? new ForgeRegistry({
      github: () => new GithubForge(commands),
      ...(gitcode ? { gitcode } : {}),
    })
  }
  /** Assigns an issue once it has passed, or at once when the content check is off. A failed check assigns nobody. */
  async triageIssue(number: number, source = 'github'): Promise<void> {
    await this.assignIssue(number, source)
  }
  private async assignIssue(number: number, source = 'github'): Promise<string | undefined> {
    const { issueCheck } = this.settings()
    const result = this.store.get(this.checkKey(number, source))
    if (issueCheck.enabled && !result?.passed) return undefined
    return this.assign(number, false, source)
  }
  /** Assigns a pull request from its changed paths or labels, then reviews a new head. */
  async triagePull(number: number, source = 'github'): Promise<void> {
    await this.assign(number, true, source)
  }
  /** Handles one mention. A comment that does not mention the agent never reaches this. */
  async mention(trigger: Trigger): Promise<void> {
    const number = Number(trigger.meta.number)
    if (!number) return
    const source = trigger.source === 'gitcode' ? 'gitcode' : 'github'
    const place = trigger.meta.isPr === true ? 'pull' : 'issue'
    const pull = place === 'pull'
    const action = await this.actionOf(trigger.text, place)
    const actor = trigger.actor.id
    const said = this.said(trigger.text)
    if (!action) { await this.reply(number, '这条 @ 没有说明要做的事。可以说解释、方案，或由负责人要求代码开发、关闭、合入或拒绝。', undefined, said, source, pull); this.progress(number, 'refused', { reason: 'unclear', actor, trigger: trigger.id, said }, source); return }
    if (place === 'issue' && checkBlocksAccept(this.settings().issueCheck.enabled, this.settings().issueCheck.blockAccept, this.store.get(this.checkKey(number, source))?.passed)) {
      await this.reply(number, '规范检查还没通过，通过之后再 @ 智能体。', undefined, said, source, false)
      this.progress(number, 'refused', { reason: 'check', actor, trigger: trigger.id, said }, source)
      return
    }
    const assigned = pull ? await this.assign(number, true, source) : await this.assignIssue(number, source)
    const forge = this.forges.require(source)
    const loaded = await forge.load(number, pull)
    const people = loaded.assignees ?? []
    const item = assigned && !people.some(person => sameName(person.login, assigned))
      ? { ...loaded, assignees: [...people, { login: assigned }] } : loaded
    const names = await this.ownerNames(forge)
    const assignees = (item.assignees ?? []).map(person => person.login)
    if (!allowed(action, place, actor, item.user.login, assignees, names)) {
      await this.reply(number, this.refusal(action, assignees), undefined, said, source, pull)
      this.progress(number, 'refused', { reason: 'permission', action, actor, trigger: trigger.id, said }, source)
      return
    }
    if (action === 'close') { await this.closeIssue(forge, number, place, item.body ?? '', said, actor, trigger.id); return }
    if (action === 'reject') {
      await forge.closePull(number)
      await this.reply(number, `已按 @${actor} 的要求关闭这条 PR。关联的 issue 不关闭。`, undefined, said, source, true)
      this.progress(number, 'rejected', { actor, trigger: trigger.id, said }, source)
      return
    }
    if (action === 'merge') { await this.merge(forge, number, actor, item.body ?? '', trigger.id, said); return }
    if (action === 'assign') { await this.addAssignee(forge, number, trigger.text, said, actor, trigger.id, pull); return }
    await this.delegate(forge, trigger, action, item)
  }
  private async assign(number: number, pull: boolean, source = 'github'): Promise<string | undefined> {
    const key = this.ownerKey(number, pull, source)
    const saved = this.store.get(key)
    const forge = this.forges.require(source)
    const item = await forge.load(number, pull)
    if (item.state && item.state !== 'open') return undefined
    const sha = item.head?.sha
    const account = this.account(forge)
    if (saved?.login && (!pull || saved.sha === sha)) return undefined
    const names = await this.ownerNames(forge)
    const assignees = item.assignees ?? []
    const responsible = assignees.map(person => person.login).find(login => !sameName(login, account)
      && (!sameName(login, item.user.login) || names.some(name => sameName(name, login))))
    const labels = (item.labels ?? []).map(label => label.name)
    const paths = pull ? await forge.changedPaths(number) : []
    const { fallback, prByPath } = this.settings().policy.workflow
    const chosen = responsible ?? resolveOwner({ modules: parseModules(await forge.maintainers()), labels, paths, fallback, agent: account, prByPath: pull && prByPath })
    let login = saved?.login ?? ''
    if (!login && chosen && !assignees.some(person => sameName(person.login, chosen))) {
      try {
        await forge.addAssignee(number, chosen, pull)
        login = chosen
      } catch (error) { this.log(`assign #${number} to ${chosen} failed: ${error instanceof Error ? error.message : String(error)}`) }
    } else if (!login && chosen) login = chosen
    if (!saved) {
      const text = login
        ? `已指定 @${login} 负责这条${pull ? ' PR' : ' issue'}。`
        : chosen
          ? `找到 @${chosen}，但 ${forge.hostLabel} 没有接受这次指派，稍后会再试。`
          : `没有匹配的模块维护人，看板里也没有兜底负责人，所以这条${pull ? ' PR' : ' issue'}还不能分配。`
      await this.reply(number, text, MARKER, '', source, pull)
      this.progress(number, login ? 'assigned' : chosen ? 'assign_failed' : 'unassigned', { place: pull ? 'pull' : 'issue', ...login || chosen ? { login: login || chosen } : {} }, source)
    } else if (login && !saved.login) {
      await this.reply(number, `已指定 @${login} 负责这条${pull ? ' PR' : ' issue'}。`, MARKER, '', source, pull)
      this.progress(number, 'assigned', { login, place: pull ? 'pull' : 'issue' }, source)
    }
    const threadKeys = source === 'gitcode' ? [gitcodeThreadKey(number, pull), `gitcode:${number}`] : [`github:${number}`]
    const followed = this.store.tickets.open().some(ticket => ticket.follows?.some(follow => threadKeys.includes(follow.thread)))
    if (!followed && pull && sha && saved?.sha !== sha) this.reviewPull?.(number, saved?.sha ? 'head_advanced' : 'pr_bound', source)
    this.store.set(key, { login, ...sha ? { sha } : {} })
    return login && !saved?.login ? login : undefined
  }
  private async delegate(forge: Forge, trigger: Trigger, action: 'explain' | 'design' | 'code', item: ForgeItem): Promise<void> {
    const packed = contextFor(action, await this.context(forge, trigger, item), this.account(forge))
    const open = this.same(item.number, action, !!item.head, forge.source)
    const actor = trigger.actor.id
    if (open) {
      this.engine.steer(trigger, open, packed.scope)
      this.progress(item.number, 'continued', { task: action, ticket: open, actor, trigger: trigger.id, said: this.said(trigger.text) }, forge.source)
      return
    }
    const ticketId = this.engine.openTask(trigger, { kind: 'accept', title: packed.title, scope: packed.scope, reason: 'delegation',
      name: `${action}-${item.number}` }, action)
    if (ticketId) {
      this.log(`ticket ${ticketId} opened for #${item.number} ${action}`)
      this.progress(item.number, 'opened', { task: action, ticket: ticketId, actor, trigger: trigger.id, said: this.said(trigger.text) }, forge.source)
    }
  }
  private same(number: number, action: 'explain' | 'design' | 'code', pull: boolean, source = 'github'): string | undefined {
    const keys = source === 'gitcode' ? [gitcodeThreadKey(number, pull), `gitcode:${number}`] : [`github:${number}`]
    const ids = new Set(keys.flatMap(key => this.store.threads.get(key)?.subscriptions ?? []))
    return this.store.tickets.open().find(ticket => ids.has(ticket.id) && this.kind(ticket) === action)?.id
  }
  private kind(ticket: Ticket): string | undefined {
    return ticket.mandate.basis.via === 'delegation' ? ticket.mandate.basis.task : undefined
  }
  private async context(forge: Forge, trigger: Trigger, item: ForgeItem): Promise<TaskContext> {
    const pull = !!item.head || trigger.meta.isPr === true
    const discussion = await forge.comments(item.number, pull)
    const check = this.store.get(this.checkKey(item.number, forge.source))
    const replyTo = typeof trigger.meta.inReplyTo === 'number' ? trigger.meta.inReplyTo : undefined
    const paths = pull ? await forge.changedPaths(item.number) : undefined
    return {
      place: pull ? 'pull' : 'issue', number: item.number, title: item.title, body: item.body ?? '',
      author: item.user.login, assignees: (item.assignees ?? []).map(person => person.login),
      labels: (item.labels ?? []).map(label => label.name), ...paths ? { paths } : {}, host: forge.source,
      ...check ? { check: { passed: check.passed, status: check.status } } : {}, comments: discussion, request: trigger.text, ...replyTo ? { replyTo } : {},
    }
  }
  private async closeIssue(forge: Forge, number: number, place: 'issue' | 'pull', body: string, said: string, actor: string, trigger: string): Promise<void> {
    const named = place === 'pull' ? [...new Set(this.numbers(said))].filter(item => item !== number) : []
    const targets = place === 'issue' ? [number] : named.length ? named : this.linked(body).filter(item => item !== number)
    if (!targets.length) {
      await this.reply(number, '这条评论没有指出要关闭的 issue。关闭 PR 本身请说拒绝，或说关闭这条 PR。', undefined, said, forge.source, place === 'pull')
      this.progress(number, 'refused', { reason: 'missing', actor, trigger, said }, forge.source)
      return
    }
    for (const target of targets) await forge.closeIssue(target, 'not_planned')
    await this.reply(number, `已关闭 issue ${targets.map(item => `#${item}`).join('、')}。`, undefined, said, forge.source, place === 'pull')
    this.progress(number, 'closed', { issues: targets.join(','), actor, trigger, said }, forge.source)
  }
  private async merge(forge: Forge, number: number, actor: string, body: string, trigger: string, said: string): Promise<void> {
    const parsed = await forge.merge(number)
    if (parsed.unreadable) { await this.reply(number, `${forge.hostLabel} 没有返回合入结果。`, undefined, said, forge.source, true); this.progress(number, 'merge_failed', { actor, trigger, said }, forge.source); return }
    if (parsed.merged === false) { await this.reply(number, parsed.message || `${forge.hostLabel} 没有合入这条 PR。`, undefined, said, forge.source, true); this.progress(number, 'merge_failed', { actor, trigger, said }, forge.source); return }
    for (const issue of this.linked(body)) await forge.closeIssue(issue, 'completed')
    await this.reply(number, `已按 @${actor} 的要求合入这条 PR。关联的 issue 一并关闭。`, undefined, said, forge.source, true)
    this.progress(number, 'merged', { actor, trigger, said }, forge.source)
  }
  private said(text: string): string { return text.replace(/\s+/g, ' ').trim().slice(0, 180) }
  private async actionOf(text: string, place: 'issue' | 'pull'): Promise<MentionAction | undefined> {
    const spoken = text.replace(/@[A-Za-z0-9-]+/g, '').trim()
    if (!spoken || !/[A-Za-z0-9\u4e00-\u9fff]/.test(spoken)) return undefined
    if (!this.read) return classify(text, place)
    try { return await this.read(text, place) }
    catch (error) {
      this.log(`mention reading failed, using the word list: ${error instanceof Error ? error.message : String(error)}`)
      return classify(text, place)
    }
  }
  private progress(number: number, event: string, fields: Record<string, string | number | boolean> = {}, source = 'github'): void {
    if (!this.tell) return
    const relay = workflowRelay(number, event, fields, source)
    this.tell(relay.id, relay.text)
  }
  private linked(body: string): number[] {
    const found = [...body.matchAll(/\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s+#(\d+)/gi),
      ...body.matchAll(/(?:修复|关闭|解决)\s*(?:了|掉)?\s*(?:issue|问题)?\s*#(\d+)/gi)]
    return [...new Set(found.map(match => Number(match[1])))]
  }
  private numbers(text: string): number[] {
    return [...text.matchAll(/#(\d+)/g)].map(match => Number(match[1]))
  }
  private refusal(action: MentionAction, assignees: readonly string[]): string {
    const who = assignees.map(person => `@${person}`).join(' ') || '负责人'
    if (action === 'assign') return `只有 ${who} 可以添加负责人。`
    if (action === 'explain' || action === 'close') return `只有创建者或 ${who} 可以 @ 智能体做这件事。`
    if (action === 'code' || action === 'design') return `只有 ${who} 可以建立${action === 'code' ? '代码开发' : '方案'}工单。`
    return `只有 ${who} 可以 @ 智能体合入或拒绝。外部提交者不能处理自己的 PR。`
  }
  private async addAssignee(forge: Forge, number: number, text: string, said: string, actor: string, trigger: string, pull: boolean): Promise<void> {
    const names = namedAssignees(text, this.account(forge))
    if (!names.length) {
      await this.reply(number, `没有写明要加上的 ${forge.hostLabel} 账号。`, undefined, said, forge.source, pull)
      this.progress(number, 'refused', { reason: 'unclear', actor, trigger, said }, forge.source)
      return
    }
    const added: string[] = []
    for (const login of names) {
      try {
        await forge.addAssignee(number, login, pull)
        added.push(login)
      } catch (error) { this.log(`add assignee ${login} on #${number} failed: ${error instanceof Error ? error.message : String(error)}`) }
    }
    if (!added.length) { await this.reply(number, `${forge.hostLabel} 没有接受这次添加负责人。`, undefined, said, forge.source, pull); return }
    await this.reply(number, `已把 ${added.map(login => `@${login}`).join('、')} 加为负责人。`, undefined, said, forge.source, pull)
  }
  private async ownerNames(forge: Forge): Promise<string[]> {
    const text = await forge.maintainers()
    const modules: ModuleOwner[] = parseModules(text)
    return [...parseOwnership(text).people, ...modules.flatMap(mod => mod.people), ...this.settings().policy.workflow.fallback]
  }
  private async reply(number: number, text: string, marker = '<!-- dsh-superagent-delegation -->', request = '', source = 'github', pull = false): Promise<void> {
    const body = `${withQuotedRequest(`${DISCLOSURE}\n\n${text}`, request)}\n\n${marker}`
    await this.forges.require(source).comment(number, body, pull)
  }
  private account(forge: Forge): string { return forge.login || this.agent() }
  private ownerKey(number: number, pull: boolean, source: string) {
    return source === 'gitcode' ? KV.gitcode.owner(`${pull ? 'pull' : 'issue'}:${number}`) : KV.workflow.owner(String(number))
  }
  private checkKey(number: number, source: string) {
    return source === 'gitcode' ? KV.gitcode.check(String(number)) : KV.issueCheck.result(String(number))
  }
}
