/** Module owners, mention routing, and the context a ticket is given. Pure: no GitHub calls. */
import type { DelegationTask } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { IMPLEMENT_START } from '../review/confirm.ts'

/** One module's maintainers, the paths they own, and the labels that name the module. */
export interface ModuleOwner {
  name: string
  people: string[]
  paths: string[]
  labels: string[]
}
/** What a mention asks for. `close` closes an issue. `reject` closes a pull request. `assign` adds a named assignee. */
export type MentionAction = DelegationTask | 'close' | 'merge' | 'reject' | 'assign'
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
}

const CODE = new RegExp(`代码开发|${IMPLEMENT_START.source}|开始改|按讨论\\s*(?:开始)?\\s*(?:改|开发|写)|写代码|改代码|start development|\\bimplement\\b`, 'i')
const DESIGN = /方案设计|出个方案|设计方案|做个方案|方案|设计/
const EXPLAIN = /解释|分析/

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
 * The first person who should own this issue or pull request.
 * A pull request uses module paths when `prByPath` is set, then labels. An issue uses labels.
 * The agent account is never chosen. An empty result means the fallback list did not name anyone either.
 */
export function resolveOwner(input: {
  modules: readonly ModuleOwner[]
  labels: readonly string[]
  paths: readonly string[]
  fallback: readonly string[]
  agent: string
  prByPath: boolean
}): string | undefined {
  const person = (people: readonly string[]) => people.find(login => login && !sameName(login, input.agent))
  if (input.prByPath && input.paths.length) {
    for (const mod of input.modules) {
      if (!mod.paths.some(prefix => input.paths.some(file => covers(prefix, file)))) continue
      const found = person(mod.people)
      if (found) return found
    }
  }
  const labels = new Set(input.labels.map(label => label.toLowerCase()))
  for (const mod of input.modules) {
    const names = [mod.name, ...mod.labels].map(name => name.toLowerCase())
    if (!names.some(name => labels.has(name))) continue
    const found = person(mod.people)
    if (found) return found
  }
  return person(input.fallback)
}
function covers(prefix: string, file: string): boolean {
  const root = prefix.replace(/\/+$/, '')
  return file === root || file.startsWith(`${root}/`)
}

/** The last line of a mention reading: one action, or undefined for none or an unreadable line. */
export function parseMentionAction(answer: string): MentionAction | undefined {
  const last = answer.split(/[\r\n]/).map(line => line.trim().replace(/[。.!！]+$/u, '')).filter(Boolean).at(-1) ?? ''
  const word = last.toLowerCase()
  if (word === 'explain' || word === 'design' || word === 'code' || word === 'close' || word === 'merge' || word === 'reject' || word === 'assign') return word
  return undefined
}

/** The action a mention asks for, or undefined when the text is only the mention. Used when no model is configured. */
export function classify(text: string, place: 'issue' | 'pull'): MentionAction | undefined {
  const spoken = text.replace(/@[A-Za-z0-9-]+/g, '').trim()
  if (!spoken || !/[A-Za-z0-9\u4e00-\u9fff]/.test(spoken)) return undefined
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
  if (/(?:增加|添加|加上|指定).{0,12}负责人|(?:add|assign)\b[^.\n]{0,40}\bassignee/i.test(spoken)) return 'assign'
  if (CODE.test(spoken)) return 'code'
  if (EXPLAIN.test(spoken)) return 'explain'
  if (DESIGN.test(spoken)) return 'design'
  return 'explain'
}

/**
 * Whether `actor` may take `action`.
 * On an issue, the author may explain or close; only an assignee may design or change code.
 * On a pull request, only an assignee may. The author may only when that author is a resolved owner.
 * Closing from a pull request closes the linked issue, not the pull request.
 */
export function allowed(action: MentionAction, place: 'issue' | 'pull', actor: string, author: string, assignees: readonly string[], owners: readonly string[]): boolean {
  const named = (login: string) => sameName(actor, login)
  const assignee = assignees.some(named)
  const responsible = assignee && (!named(author) || owners.some(named))
  if (place === 'issue' && (action === 'explain' || action === 'close')) return named(author) || assignee
  if (place === 'issue' && (action === 'design' || action === 'code')) return assignee
  if (action === 'assign') return place === 'issue' ? named(author) || assignee : responsible
  if (place === 'pull') return responsible
  return false
}
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
/** GitHub logins a mention names as people to add. The leading @ of the agent is the address, not an assignee. */
export function namedAssignees(text: string, agent: string): string[] {
  const spoken = text.replace(new RegExp(`@${agent}\\b`, 'i'), ' ')
  const marked = [...spoken.matchAll(/@([A-Za-z0-9-]+)/g)].map(match => match[1]!)
  const tail = /(?:负责人|assignee)\s*[:：]?\s*([^\n。！？?!]*)/i.exec(spoken)?.[1] ?? ''
  const words = tail.split(/[,，、\s]+/).map(word => word.replace(/^@/, '').replace(/[^A-Za-z0-9-].*$/, ''))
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
      ? input.host === 'gitcode'
        ? input.place === 'issue'
          ? `You may change the GitCode repository. Create a branch whose last path segment is $DSH_SUPERAGENT_NAME, commit as the Delivery requirements name or as $DSH_SUPERAGENT_GITCODE_ACCOUNT, then run gitcode push and gitcode pr create --issue ${input.number}. The body contains Fixes #${input.number}. Do not use gh. The responsible person stays the assignee.`
          : 'You may change the GitCode repository. Push with gitcode push. Do not use gh. Merging this pull request closes a linked issue; closing it without merging does not.'
        : input.place === 'issue'
          ? `You may change the repository. Open a pull request that contains Fixes #${input.number}. The responsible person stays the assignee.`
          : 'You may change the repository. Update this pull request. Merging it closes a linked issue; closing it without merging does not.'
      : 'Answer and inspect only. Do not edit files, commit, or open a pull request. The reply is the explanation itself.',
    'Report the explanation or the result with reply_to_trigger_id set to this request. Do not say that a ticket was opened.',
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
