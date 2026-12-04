/** Assigns module owners and turns one @mention into one ticket, a close, a merge, or a refusal. */
import type { Engine, Ticket, Trigger } from '../core/index.ts'
import { CliError, type Commands } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { KV } from '../kv.ts'
import type { Settings } from '../policy.ts'
import { checkBlocksAccept } from '../issue-check/decide.ts'
import { parseOwnership } from '../review/owners.ts'
import { allowed, classify, contextFor, namedAssignees, parseModules, resolveOwner, type DiscussionComment, type MentionAction, type ModuleOwner, type TaskContext } from '../workflow/task.ts'
import { workflowRelay } from './notices.ts'
import { withQuotedRequest } from '../sources/github-channel.ts'
import type { Store } from './store.ts'
import { z } from 'zod'

const DISCLOSURE = 'This is by an automated agent, not a human.'
const MARKER = '<!-- dsh-superagent-triage -->'
const Person = z.object({ login: z.string() })
const Item = z.object({
  number: z.number(), title: z.string(), body: z.string().nullish(), state: z.string().optional(), user: Person,
  labels: z.array(z.object({ name: z.string() })).nullish(),
  assignees: z.array(Person).nullish(),
  head: z.object({ sha: z.string() }).optional(),
})
const Comment = z.object({
  id: z.number(), body: z.string().nullish(), user: Person.nullish(),
  in_reply_to_id: z.number().nullish(),
})
const File = z.object({ filename: z.string() })

/**
 * After a content check passes, assigns the module owner on GitHub and comments once.
 * A later mention opens or continues one ticket of the asked kind. Other tickets on that issue are not told.
 * The program writes the issue title, body, check, assignees and discussion into the ticket.
 * The GitHub reply is the worker's explanation or result. Opening the ticket posts nothing.
 * When a model is configured, what the mention asks for is read from its meaning. The word list is only the fallback.
 * Triage, a mention's ticket or refusal, and a close or merge are also relayed to the main Session.
 */
export class WorkflowDispatch {
  constructor(private readonly commands: () => Commands, private readonly store: Pick<Store, 'get' | 'set' | 'threads' | 'tickets'>,
    private readonly settings: () => Settings, private readonly engine: Pick<Engine, 'openTask' | 'steer'>,
    private readonly agent: () => string, private readonly log: (message: string) => void,
    private readonly reviewPull?: (number: number, when: 'pr_bound' | 'head_advanced') => void,
    private readonly tell?: (id: string, text: string) => void,
    private readonly read?: (text: string, place: 'issue' | 'pull') => Promise<MentionAction | undefined>) {}
  /** Assigns an issue once it has passed, or at once when the content check is off. A failed check assigns nobody. */
  async triageIssue(number: number): Promise<void> {
    await this.assignIssue(number)
  }
  private async assignIssue(number: number): Promise<string | undefined> {
    const { issueCheck } = this.settings()
    const result = this.store.get(KV.issueCheck.result(String(number)))
    if (issueCheck.enabled && !result?.passed) return undefined
    return this.assign(number, false)
  }
  /** Assigns a pull request from its changed paths or labels, then reviews a new head. */
  async triagePull(number: number): Promise<void> {
    await this.assign(number, true)
  }
  /** Handles one mention. A comment that does not mention the agent never reaches this. */
  async mention(trigger: Trigger): Promise<void> {
    const number = Number(trigger.meta.number)
    if (!number) return
    const place = trigger.meta.isPr === true ? 'pull' : 'issue'
    const action = await this.actionOf(trigger.text, place)
    const actor = trigger.actor.id
    const said = this.said(trigger.text)
    if (!action) { await this.reply(number, '这条 @ 没有说明要做的事。可以说解释、方案，或由负责人要求代码开发、关闭、合入或拒绝。', undefined, said); this.progress(number, 'refused', { reason: 'unclear', actor, trigger: trigger.id, said }); return }
    if (place === 'issue' && checkBlocksAccept(this.settings().issueCheck.enabled, this.settings().issueCheck.blockAccept, this.store.get(KV.issueCheck.result(String(number)))?.passed)) {
      await this.reply(number, '规范检查还没通过，通过之后再 @ 智能体。', undefined, said)
      this.progress(number, 'refused', { reason: 'check', actor, trigger: trigger.id, said })
      return
    }
    const assigned = place === 'pull' ? await this.assign(number, true) : await this.assignIssue(number)
    const loaded = await this.load(number, place === 'pull')
    const people = loaded.assignees ?? []
    // The assignee just posted may be missing from the read that follows it. The permission check and the packed context use that person.
    const item = assigned && !people.some(person => sameName(person.login, assigned))
      ? { ...loaded, assignees: [...people, { login: assigned }] } : loaded
    const names = await this.ownerNames()
    const assignees = (item.assignees ?? []).map(person => person.login)
    if (!allowed(action, place, actor, item.user.login, assignees, names)) {
      await this.reply(number, this.refusal(action, assignees), undefined, said)
      this.progress(number, 'refused', { reason: 'permission', action, actor, trigger: trigger.id, said })
      return
    }
    if (action === 'close') { await this.closeIssue(number, place, item.body ?? '', said, actor, trigger.id); return }
    if (action === 'reject') {
      await this.commands().patch(`pulls/${number}`, { state: 'closed' })
      await this.reply(number, `已按 @${actor} 的要求关闭这条 PR。关联的 issue 不关闭。`, undefined, said)
      this.progress(number, 'rejected', { actor, trigger: trigger.id, said })
      return
    }
    if (action === 'merge') { await this.merge(number, actor, item.body ?? '', trigger.id, said); return }
    if (action === 'assign') { await this.addAssignee(number, trigger.text, said, actor, trigger.id); return }
    await this.delegate(trigger, action, item)
  }
  /** The login this call has just recorded, when the following read may not list that person yet. */
  private async assign(number: number, pull: boolean): Promise<string | undefined> {
    const saved = this.store.get(KV.workflow.owner(String(number)))
    const item = await this.load(number, pull)
    if (item.state && item.state !== 'open') return undefined
    const sha = item.head?.sha
    // An empty login means the last attempt found nobody. A later fallback or Modules section may, so that case is tried again.
    if (saved?.login && (!pull || saved.sha === sha)) return undefined
    const names = await this.ownerNames()
    const assignees = item.assignees ?? []
    const responsible = assignees.map(person => person.login).find(login => !sameName(login, this.agent())
      && (!sameName(login, item.user.login) || names.some(name => sameName(name, login))))
    const labels = (item.labels ?? []).map(label => label.name)
    const paths = pull ? (await this.commands().pages(File, `pulls/${number}/files?per_page=100`)).map(file => file.filename) : []
    const { fallback, prByPath } = this.settings().policy.workflow
    const chosen = responsible ?? resolveOwner({ modules: parseModules(await this.maintainers()), labels, paths, fallback, agent: this.agent(), prByPath: pull && prByPath })
    let login = saved?.login ?? ''
    if (!login && chosen && !assignees.some(person => sameName(person.login, chosen))) {
      try {
        await this.commands().post(`issues/${number}/assignees`, { assignees: [chosen] })
        login = chosen
      } catch (error) { this.log(`assign #${number} to ${chosen} failed: ${error instanceof Error ? error.message : String(error)}`) }
    } else if (!login && chosen) login = chosen
    if (!saved) {
      const text = login
        ? `已指定 @${login} 负责这条${pull ? ' PR' : ' issue'}。`
        : chosen
          ? `找到 @${chosen}，但 GitHub 没有接受这次指派，稍后会再试。`
          : `没有匹配的模块维护人，看板里也没有兜底负责人，所以这条${pull ? ' PR' : ' issue'}还不能分配。`
      await this.reply(number, text, MARKER)
      this.progress(number, login ? 'assigned' : chosen ? 'assign_failed' : 'unassigned', { place: pull ? 'pull' : 'issue', ...login || chosen ? { login: login || chosen } : {} })
    } else if (login && !saved.login) {
      await this.reply(number, `已指定 @${login} 负责这条${pull ? ' PR' : ' issue'}。`, MARKER)
      this.progress(number, 'assigned', { login, place: pull ? 'pull' : 'issue' })
    }
    const followed = this.store.tickets.open().some(ticket => ticket.follows?.some(item => item.thread === `github:${number}`))
    if (!followed && pull && sha && saved?.sha !== sha) this.reviewPull?.(number, saved?.sha ? 'head_advanced' : 'pr_bound')
    this.store.set(KV.workflow.owner(String(number)), { login, ...sha ? { sha } : {} })
    return login && !saved?.login ? login : undefined
  }
  private async delegate(trigger: Trigger, action: 'explain' | 'design' | 'code', item: z.infer<typeof Item>): Promise<void> {
    const packed = contextFor(action, await this.context(trigger, item), this.agent())
    const open = this.same(item.number, action)
    const actor = trigger.actor.id
    if (open) {
      this.engine.steer(trigger, open, packed.scope)
      this.progress(item.number, 'continued', { task: action, ticket: open, actor, trigger: trigger.id, said: this.said(trigger.text) })
      return
    }
    const ticketId = this.engine.openTask(trigger, { kind: 'accept', title: packed.title, scope: packed.scope, reason: 'delegation',
      name: `${action}-${item.number}` }, action)
    if (ticketId) {
      this.log(`ticket ${ticketId} opened for #${item.number} ${action}`)
      this.progress(item.number, 'opened', { task: action, ticket: ticketId, actor, trigger: trigger.id, said: this.said(trigger.text) })
    }
  }
  private same(number: number, action: 'explain' | 'design' | 'code'): string | undefined {
    const ids = new Set(this.store.threads.get(`github:${number}`)?.subscriptions ?? [])
    return this.store.tickets.open().find(ticket => ids.has(ticket.id) && this.kind(ticket) === action)?.id
  }
  private kind(ticket: Ticket): string | undefined {
    return ticket.mandate.basis.via === 'delegation' ? ticket.mandate.basis.task : undefined
  }
  private async context(trigger: Trigger, item: z.infer<typeof Item>): Promise<TaskContext> {
    const paths = [`issues/${item.number}/comments?per_page=100`, ...item.head ? [`pulls/${item.number}/comments?per_page=100`, `pulls/${item.number}/reviews?per_page=100`] : []]
    const comments = (await Promise.all(paths.map(path => this.commands().pages(Comment, path)))).flat()
    const discussion: DiscussionComment[] = comments.flatMap(comment => comment.user && comment.body
      ? [{ id: comment.id, actor: comment.user.login, text: comment.body, ...comment.in_reply_to_id ? { replyTo: comment.in_reply_to_id } : {} }] : [])
    const check = this.store.get(KV.issueCheck.result(String(item.number)))
    const replyTo = typeof trigger.meta.inReplyTo === 'number' ? trigger.meta.inReplyTo : undefined
    return { place: item.head ? 'pull' : 'issue', number: item.number, title: item.title, body: item.body ?? '',
      author: item.user.login, assignees: (item.assignees ?? []).map(person => person.login),
      ...check ? { check: { passed: check.passed, status: check.status } } : {}, comments: discussion, request: trigger.text, ...replyTo ? { replyTo } : {} }
  }
  private async closeIssue(number: number, place: 'issue' | 'pull', body: string, said: string, actor: string, trigger: string): Promise<void> {
    const named = place === 'pull' ? [...new Set(this.numbers(said))].filter(item => item !== number) : []
    const targets = place === 'issue' ? [number] : named.length ? named : this.linked(body).filter(item => item !== number)
    if (!targets.length) {
      await this.reply(number, '这条评论没有指出要关闭的 issue。关闭 PR 本身请说拒绝，或说关闭这条 PR。', undefined, said)
      this.progress(number, 'refused', { reason: 'missing', actor, trigger, said })
      return
    }
    for (const target of targets) {
      try { await this.commands().patch(`issues/${target}`, { state: 'closed', state_reason: 'not_planned' }) }
      catch (error) { if (!(error instanceof CliError) || error.code !== 422) throw error }
    }
    await this.reply(number, `已关闭 issue ${targets.map(item => `#${item}`).join('、')}。`, undefined, said)
    this.progress(number, 'closed', { issues: targets.join(','), actor, trigger, said })
  }
  private async merge(number: number, actor: string, body: string, trigger: string, said: string): Promise<void> {
    const raw = await this.commands().put(`pulls/${number}/merge`, {})
    let parsed: { merged?: boolean; message?: string }
    try { parsed = JSON.parse(raw) as { merged?: boolean; message?: string } }
    catch { await this.reply(number, 'GitHub 没有返回合入结果。', undefined, said); this.progress(number, 'merge_failed', { actor, trigger, said }); return }
    if (parsed.merged === false) { await this.reply(number, parsed.message || 'GitHub 没有合入这条 PR。', undefined, said); this.progress(number, 'merge_failed', { actor, trigger, said }); return }
    for (const issue of this.linked(body)) {
      try { await this.commands().patch(`issues/${issue}`, { state: 'closed', state_reason: 'completed' }) }
      catch (error) { if (!(error instanceof CliError) || error.code !== 422) throw error }
    }
    await this.reply(number, `已按 @${actor} 的要求合入这条 PR。关联的 issue 一并关闭。`, undefined, said)
    this.progress(number, 'merged', { actor, trigger, said })
  }
  private said(text: string): string { return text.replace(/\s+/g, ' ').trim().slice(0, 180) }
  /** The model reads the mention. A reading that fails uses the word list. A reading of none does not. */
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
  private progress(number: number, event: string, fields: Record<string, string | number | boolean> = {}): void {
    if (!this.tell) return
    const relay = workflowRelay(number, event, fields)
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
  /** Adds the logins the mention names. The reply is the result of that GitHub call. */
  private async addAssignee(number: number, text: string, said: string, actor: string, trigger: string): Promise<void> {
    const names = namedAssignees(text, this.agent())
    if (!names.length) {
      await this.reply(number, '没有写明要加上的 GitHub 账号。', undefined, said)
      this.progress(number, 'refused', { reason: 'unclear', actor, trigger, said })
      return
    }
    const added: string[] = []
    for (const login of names) {
      try {
        await this.commands().post(`issues/${number}/assignees`, { assignees: [login] })
        added.push(login)
      } catch (error) { this.log(`add assignee ${login} on #${number} failed: ${error instanceof Error ? error.message : String(error)}`) }
    }
    if (!added.length) { await this.reply(number, 'GitHub 没有接受这次添加负责人。', undefined, said); return }
    await this.reply(number, `已把 ${added.map(login => `@${login}`).join('、')} 加为负责人。`, undefined, said)
  }
  private async ownerNames(): Promise<string[]> {
    const text = await this.maintainers()
    const modules: ModuleOwner[] = parseModules(text)
    return [...parseOwnership(text).people, ...modules.flatMap(mod => mod.people), ...this.settings().policy.workflow.fallback]
  }
  private async load(number: number, pull: boolean): Promise<z.infer<typeof Item>> {
    return this.commands().api(Item, pull ? `pulls/${number}` : `issues/${number}`)
  }
  private async maintainers(): Promise<string> {
    try { return await this.commands().api('contents/MAINTAINERS', '-H', 'Accept: application/vnd.github.raw') }
    catch (error) { if (error instanceof CliError && error.code === 404) return ''; throw error }
  }
  private async reply(number: number, text: string, marker = '<!-- dsh-superagent-delegation -->', request = ''): Promise<void> {
    const body = `${withQuotedRequest(`${DISCLOSURE}\n\n${text}`, request)}\n\n${marker}`
    await this.commands().post(`issues/${number}/comments`, { body })
  }
}
