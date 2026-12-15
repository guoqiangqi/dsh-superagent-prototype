/** Module owners, mention routing, and the context a ticket is given. Pure: no GitHub calls. */
import type { DelegationTask } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { IMPLEMENT_START } from '../plugins/review/confirm.ts'

/** One module's maintainers, the paths they own, and the labels that name the module. */
export interface ModuleOwner {
  name: string
  people: string[]
  paths: string[]
  labels: string[]
}
/** What a mention asks for. `close` closes an issue. `reject` closes a pull request. `assign` adds a named assignee. `stop` cancels an active agent ticket on this thread. */
export type MentionAction = DelegationTask | 'close' | 'merge' | 'reject' | 'assign' | 'stop'
export interface DiscussionComment { id: number; actor: string; text: string; replyTo?: number }
export interface TaskContext {
  place: 'issue' | 'pull'
  number: number
  title: string
  body: string
  author: string
  assignees: readonly string[]
  labels?: readonly string[]
  /** Files a pull request changes. An issue has none. */
  paths?: readonly string[]
  check?: { passed: boolean; status: string }
  comments: readonly DiscussionComment[]
  request: string
  replyTo?: number
  /** `gitcode` writes the pull request with the gitcode command. Omitted means GitHub. */
  host?: string
  /** True when a pull request comes from an external fork without maintainer push permission. */
  externalFork?: boolean
}

const CODE = new RegExp(`代码开发|${IMPLEMENT_START.source}|开始改|按讨论\\s*(?:开始)?\\s*(?:改|开发|写)|写代码|改代码|start development|\\bimplement\\b`, 'i')
const DESIGN_HOW = /(?:怎么|如何|怎样).{0,6}(?:实现|设计|改造|落地)|方案设计|出个方案|设计方案|做个方案|给出方案/
const DESIGN = /方案设计|出个方案|设计方案|做个方案|方案|设计/
const EXPLAIN = /解释|分析/
const CODE_UPDATE_REQUEST = /(?:更新|修改|调整|修复|完善|重写).{0,16}(?:代码|实现|补丁)|(?:代码|实现|补丁).{0,12}(?:更新|修改|调整|修复)|改代码|写代码|代码开发|直接修改代码|\b(?:update|fix|change|patch|implement)\b[^.\n]{0,40}\b(?:code|implementation|patch)\b/i

/** True when a comment asks the agent to change code, including wording the action classifier reads as an explanation. */
export function requestsCodeUpdate(text: string): boolean {
  const spoken = text.replace(/\[?@[A-Za-z0-9_-]+\]?(?:\([^)]+\))?/g, ' ').replace(/\s+/g, ' ').trim()
  if (!spoken || !CODE_UPDATE_REQUEST.test(spoken)) return false
  if (/(?:怎么|如何|怎样|为什么|为啥)/.test(spoken) && !/(?:请|麻烦|帮我|帮忙).{0,12}(?:更新|修改|调整|修复|改)/.test(spoken)) return false
  return true
}

/** Strips the `## Modules` section from MAINTAINERS so root-level maintainer parsing does not mix in module-specific owners. */
export function withoutModulesSection(text: string): string {
  const kept: string[] = []
  let skipping = false
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (/^#{1,6}\s+modules\b/i.test(trimmed)) { skipping = true; continue }
    if (skipping && /^#{1,6}\s+/.test(trimmed)) skipping = false
    if (!skipping) kept.push(line)
  }
  return kept.join('\n')
}

/** Reads a `## Modules` section. Other lines, including a flat maintainer list, are ignored. */
export function parseModules(text: string): ModuleOwner[] {
  const modules: ModuleOwner[] = []
  let reading = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (/^#{1,6}\s+modules\b/i.test(line)) { reading = true; continue }
    if (reading && /^#{1,6}\s+/.test(line)) break
    if (!reading || !line.startsWith('-')) continue
    const [namePart, ...rest] = line.replace(/^-\s*/, '').split('|').map(part => part.trim())
    const name = namePart?.replace(/^@/, '')
    if (!name) continue
    const people: string[] = []
    const paths: string[] = []
    const labels: string[] = []
    for (const part of rest) {
      const pathsMatch = /^paths:\s*(.*)$/i.exec(part)
      const labelsMatch = /^labels:\s*(.*)$/i.exec(part)
      if (pathsMatch) paths.push(...list(pathsMatch[1]!))
      else if (labelsMatch) labels.push(...list(labelsMatch[1]!))
      else people.push(...list(part).map(item => item.replace(/^@/, '')))
    }
    modules.push({ name, people: people.filter(Boolean), paths, labels })
  }
  return modules
}
function list(text: string): string[] {
  return text.split(/[,，\s]+/).map(item => item.trim()).filter(Boolean)
}

/**
 * All people who should own this issue or pull request, deduplicated and excluding the agent account.
 * A pull request collects all maintainers across all path-matched modules when `prByPath` is set, then label-matched modules.
 * An issue collects all maintainers across label-matched modules, then text/semantic-matched modules.
 * When no module matches, falls back to `rootMaintainers` (when `fallbackToRoot` is true) and then `fallback`.
 */
export function resolveOwners(input: {
  modules: readonly ModuleOwner[]
  labels: readonly string[]
  paths: readonly string[]
  fallback: readonly string[]
  agent: string
  prByPath: boolean
  semanticModules?: readonly string[]
  rootMaintainers?: readonly string[]
  fallbackToRoot?: boolean
}): string[] {
  const uniquePeople = (lists: readonly (readonly string[])[]): string[] => {
    const seen = new Set<string>()
    const result: string[] = []
    for (const people of lists) {
      for (const login of people) {
        if (!login || sameName(login, input.agent)) continue
        const key = login.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        result.push(login)
      }
    }
    return result
  }
  if (input.prByPath && input.paths.length) {
    const matched = input.modules.filter(mod => mod.paths.some(prefix => input.paths.some(file => covers(prefix, file))))
    const owners = uniquePeople(matched.map(mod => mod.people))
    if (owners.length) return owners
  }
  const labels = new Set(input.labels.map(label => label.toLowerCase()))
  const byLabel = input.modules.filter(mod => [mod.name, ...mod.labels].some(name => labels.has(name.toLowerCase())))
  const labelOwners = uniquePeople(byLabel.map(mod => mod.people))
  if (labelOwners.length) return labelOwners
  if (input.semanticModules?.length) {
    const wanted = new Set(input.semanticModules.map(name => name.toLowerCase()))
    const bySemantic = input.modules.filter(mod => wanted.has(mod.name.toLowerCase()))
    const semanticOwners = uniquePeople(bySemantic.map(mod => mod.people))
    if (semanticOwners.length) return semanticOwners
  }
  if ((input.fallbackToRoot || !input.modules.length) && input.rootMaintainers?.length) {
    const rootOwners = uniquePeople([input.rootMaintainers])
    if (rootOwners.length) return rootOwners
  }
  return uniquePeople([input.fallback])
}

/** Backward-compatible helper returning the first resolved owner, or undefined when none matched. */
export function resolveOwner(input: Parameters<typeof resolveOwners>[0]): string | undefined {
  return resolveOwners(input)[0]
}

/** Matches module names from explicit template fields or issue title/body when no labels are present. */
export function matchModulesByText(modules: readonly ModuleOwner[], title: string, body: string): string[] {
  if (!modules.length) return []
  const matched: string[] = []
  const seen = new Set<string>()
  const add = (name: string) => { const key = name.toLowerCase(); if (!seen.has(key)) { seen.add(key); matched.push(name) } }
  // 1. Check explicit template fields such as "模块: xxx" / "所属模块: xxx" / "Module: xxx" / "### Module\nxxx".
  const fieldMatches = [
    ...body.matchAll(/(?:^|\n)\s*(?:[-*]\s*)?(?:所属)?(?:模块|组件|module|component)\s*[:：]\s*([^\n]+)/gi),
    ...body.matchAll(/(?:^|\n)#{2,4}\s*(?:所属)?(?:模块|组件|module|component)\s*\n+([^\n#]+)/gi),
  ].map(match => match[1]!.trim().toLowerCase())
  if (fieldMatches.length) {
    for (const mod of modules) {
      const aliases = [mod.name, ...mod.labels].map(alias => alias.toLowerCase()).filter(Boolean)
      if (fieldMatches.some(value => aliases.some(alias => value.includes(alias)))) add(mod.name)
    }
    if (matched.length) return matched
  }
  // 2. Fallback to exact word/bracket token matches in title (e.g. "[inference] ...").
  const titleLower = title.toLowerCase()
  for (const mod of modules) {
    const aliases = [mod.name, ...mod.labels].map(alias => alias.toLowerCase()).filter(alias => alias.length >= 2)
    if (aliases.some(alias => new RegExp(`(?:^|[\\s\\[\\(\\/:：,，])${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[\\s\\]\\)\\/:：,，])`, 'i').test(titleLower))) {
      add(mod.name)
    }
  }
  return matched
}
function covers(prefix: string, file: string): boolean {
  const root = prefix.replace(/\/+$/, '')
  return file === root || file.startsWith(`${root}/`)
}

/**
 * Parses the last meaningful line of an LLM mention classification response.
 * Distinguishes an explicit semantic `'none'` from an empty/truncated/unreadable response (`undefined`),
 * while tolerating common markdown wrappers (backticks, bold, quotes, `Action:` / `Intent:` prefixes).
 */
export function parseMentionReading(answer: string): MentionAction | 'none' | undefined {
  const lines = answer.split(/[\r\n]/).map(line => line.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = lines[i]!
      .replace(/^[-*•>\s]+/, '')
      .replace(/^(?:action|intent|result|label|分类|结果|动作)\s*[:：]\s*/i, '')
      .replace(/^[`"'*_\s]+|[`"'*_。.!！\s]+$/gu, '')
      .toLowerCase()
    if (!cleaned) continue
    if (cleaned === 'none') return 'none'
    if (cleaned === 'explain' || cleaned === 'design' || cleaned === 'code' || cleaned === 'close' || cleaned === 'merge' || cleaned === 'reject' || cleaned === 'assign' || cleaned === 'stop') {
      return cleaned
    }
    // Only inspect the final non-empty line so explanation prose above does not override an unreadable tail.
    return undefined
  }
  return undefined
}

/** The last line of a mention reading: one action, or undefined for none or an unreadable line. */
export function parseMentionAction(answer: string): MentionAction | undefined {
  const parsed = parseMentionReading(answer)
  return parsed && parsed !== 'none' ? parsed : undefined
}

/** One mention reading. `declineCodeUpdate` is the model's reason for refusing to edit the code itself. */
export interface MentionReading {
  action?: MentionAction
  declineCodeUpdate?: string
  /** `model` when a reading succeeded. `fallback` when the word list decided. */
  source: 'model' | 'fallback'
}

/**
 * The sentence after `unsuitable:` when the model says the agent should not edit the code.
 * The action word stays on the last line, so an ordinary one-word reading is unchanged.
 */
export function parseCodeUpdateDecline(answer: string): string | undefined {
  const lines = answer.split(/[\r\n]/).map(line => line.trim()).filter(Boolean)
  for (const line of lines) {
    const cleaned = line.replace(/^[-*•>\s]+/, '')
    const matched = /^(?:unsuitable|不合适)\s*[:：]\s*(.+)$/i.exec(cleaned)
    if (!matched) continue
    const reason = matched[1]!.replace(/\s+/g, ' ').trim()
    if (reason.length >= 8 && reason.length <= 240 && !reason.includes('<!--')) return reason
  }
  return undefined
}

/** The action a mention asks for, or undefined when the text is only the mention. Used when no model is configured. */
export function classify(text: string, place: 'issue' | 'pull'): MentionAction | undefined {
  const spoken = text.replace(/@[A-Za-z0-9_-]+/g, '').trim()
  if (!spoken || !/[A-Za-z0-9\u4e00-\u9fff]/.test(spoken)) return undefined
  if (/停止|取消(?:工单|任务|开发|分析|设计|执行)?|中止|中断|\b(?:stop|cancel|abort)\b/i.test(spoken)) return 'stop'
  if (place === 'pull' && /拒绝/.test(spoken)) return 'reject'
  // A pull-request comment that names an issue closes that issue. A bare 关闭, or one that names the pull request, closes the pull request.
  if (place === 'pull' && /关闭/.test(spoken)) {
    if (/issue|问题/i.test(spoken)) return 'close'
    if (/pr|pull/i.test(spoken)) return 'reject'
    if (/#\d+/.test(spoken)) return 'close'
    return 'reject'
  }
  if (/关闭/.test(spoken) || /close this issue/i.test(spoken)) return 'close'
  if (place === 'pull' && (/合入|合并/.test(spoken) || /merge/i.test(spoken))) return 'merge'
  if (/(?:增加|添加|加上|指定).{0,12}负责人|(?:转派|改派|分配给|交给)|(?:add|assign|reassign)\b[^.\n]{0,40}\b(?:assignee|to\s+@)/i.test(spoken)) return 'assign'
  if (CODE.test(spoken)) return 'code'
  if (DESIGN_HOW.test(spoken)) return 'design'
  if (EXPLAIN.test(spoken)) return 'explain'
  if (DESIGN.test(spoken)) return 'design'
  return 'explain'
}

/**
 * Whether `actor` may take `action`.
 * - Admin (`admin = true`, from `policy.sources.<source>.allowed`): may intervene and run any action at any stage.
 * - Issue: author or assignee (or a MAINTAINERS person when untriaged) may explain, close, or assign; only an assignee may design or change code.
 * - Pull request: author, responsible assignee, or MAINTAINERS person may create read-only `explain`/`design` tickets or reject the PR;
 *   responsible assignee or MAINTAINERS person may run `code`/`close`/`assign`; only responsible assignee (or admin) may merge (external author cannot self-merge).
 */
export function allowed(action: MentionAction, place: 'issue' | 'pull', actor: string, author: string, assignees: readonly string[], owners: readonly string[], admin = false): boolean {
  if (admin) return true
  const named = (login: string) => sameName(actor, login)
  const isAuthor = named(author)
  const isMaintainer = owners.some(named)
  const assignee = assignees.some(named)
  const responsible = assignee && (!isAuthor || isMaintainer)
  if (place === 'issue') {
    if (action === 'close' || action === 'assign' || action === 'stop') return isAuthor || assignee || isMaintainer
    if (action === 'explain') return isAuthor || assignee || isMaintainer
    if (action === 'design' || action === 'code') return assignee || isMaintainer
    return false
  }
  if (place === 'pull') {
    if (action === 'explain' || action === 'design' || action === 'reject' || action === 'stop') return isAuthor || responsible || isMaintainer
    if (action === 'code' || action === 'close' || action === 'assign') return responsible || isMaintainer
    return responsible
  }
  return false
}
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/
/** Logins a mention names as people to add/reassign. The leading @ of the agent is the address, not an assignee. */
export function namedAssignees(text: string, agent: string): string[] {
  const spoken = text.replace(new RegExp(`@${agent}\\b`, 'i'), ' ')
  const marked = [...spoken.matchAll(/@([A-Za-z0-9_-]+)/g)].map(match => match[1]!)
  const tail = /(?:负责人|转派给?|改派给?|分配给|交给|assignee|reassign\s+to)\s*[:：]?\s*([^\n。！？?!]*)/i.exec(spoken)?.[1] ?? ''
  const words = tail.split(/[,，、\s]+/).map(word => word.replace(/^@/, '').replace(/[^A-Za-z0-9_-].*$/, ''))
  const seen = new Set<string>()
  return [...marked, ...words].filter(login => {
    const key = login.toLowerCase()
    return LOGIN.test(login) && !seen.has(key) && !!seen.add(key)
  })
}

/** The text the worker is given. The request is the mention. Earlier human discussion is included whole, then cut only by length. */
export function contextFor(task: DelegationTask, input: TaskContext, agent: string): { title: string; scope: string } {
  const humans = input.comments.filter(comment => !sameName(comment.actor, agent))
  const check = input.check ? `${input.check.passed ? 'passed' : 'failed'} (${input.check.status})` : 'not run'
  const lines = [
    `Task: ${task}.`,
    task === 'code'
      ? input.externalFork
        ? 'This pull request comes from an external fork without maintainer push permission. Inspect the code and post concrete modification suggestions or a patch in your reply, noting that the agent cannot push directly to the external fork branch.'
        : input.host === 'gitcode'
          ? input.place === 'issue'
            ? `You may change the GitCode repository. Create a branch whose last path segment is $DSH_SUPERAGENT_NAME, commit as the Delivery requirements name or as $DSH_SUPERAGENT_GITCODE_ACCOUNT, then run gitcode push and gitcode pr create --issue ${input.number}. The body contains Fixes #${input.number}. Do not use gh. The responsible person stays the assignee.`
            : 'You may change the GitCode repository. Push with gitcode push. Do not use gh. Merging this pull request closes a linked issue; closing it without merging does not.'
          : input.place === 'issue'
            ? `You may change the repository. Open a pull request that contains Fixes #${input.number}. The responsible person stays the assignee.`
            : 'You may change the repository. Update this pull request. Merging it closes a linked issue; closing it without merging does not.'
      : 'Answer and inspect only. Do not edit files, commit, or open a pull request. The reply is the explanation itself.',
    'Report the explanation or the result with reply_to_trigger_id set to this request. Do not say that a ticket was opened. Reply in the same language as the request, and keep the reply user-facing: do not include internal tool names, ticket bookkeeping errors, or orchestrator internals.',
    `Request: ${input.request}`,
    ...input.replyTo ? [`This request replies to ${input.comments.find(item => item.id === input.replyTo)?.actor ?? `#${input.replyTo}`}.`] : [],
    'Answer this request by itself with reply_to_trigger_id. Another mention is another request and gets its own reply.',
    `${input.place} #${input.number}: ${input.title}`,
    `Author: ${input.author}`,
    `Assignees: ${input.assignees.join(', ') || '(none)'}`,
    `Labels: ${(input.labels ?? []).join(', ') || '(none)'}`,
    ...input.place === 'pull' ? ['Changed files:', ...(input.paths?.length ? input.paths.map(path => `- ${path}`) : ['(none)'])] : [],
    `Check: ${check}`,
    'Body:',
    input.body || '(empty)',
    'Discussion:',
    ...humans.map(comment => {
      const answered = comment.replyTo ? input.comments.find(item => item.id === comment.replyTo) : undefined
      const reply = answered ? ` replying to ${answered.actor}` : ''
      return `- ${comment.actor}${reply}: ${comment.text}`
    }),
  ]
  return { title: `${task} #${input.number}: ${input.title}`.slice(0, 120), scope: lines.join('\n') }
}
