/** Whether a maintainer has confirmed, for the accept, implement, and merge Policy gates. */
import { sameName } from '../../infra/text.ts'

const CONFIRM = /^(确认|同意|confirm|approved|lgtm)(?:$|[^A-Za-z0-9])/i
/** Words that ask to start implementation. Mention routing matches the same words, anywhere in the comment. */
export const IMPLEMENT_START = /启动开发|开始开发|执行代码开发|立即执行(?:代码开发)?/
const START = new RegExp(`^(?:${IMPLEMENT_START.source})(?:$|[^A-Za-z0-9])`)
const REFUSAL = /^(?:不要|先不要|先别|先不|别|不用|取消|停止|先等等|等一下)/
export type ConfirmAction = 'accept' | 'implement' | 'merge'

function spoken(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '').replace(/@\S+/g, ' ').trim()
}

/** True when `text`, with mentions removed, is a short confirmation and not a longer discussion. */
export function isConfirmation(text: string): boolean {
  return CONFIRM.test(spoken(text))
}

/** True when a short reply already asks to start the implementation, including 确认. */
export function isImplementationGo(text: string): boolean {
  const textOnly = spoken(text)
  return CONFIRM.test(textOnly) || START.test(textOnly)
}

/**
 * Whether a maintainer reply already decides `action`.
 * `ask` means the wording is neither a short confirmation nor a refusal, so a model reads it.
 */
export function confirmationIntent(text: string, action: ConfirmAction): 'yes' | 'no' | 'ask' {
  const textOnly = spoken(text)
  if (!textOnly || REFUSAL.test(textOnly)) return 'no'
  if (CONFIRM.test(textOnly) || (action === 'implement' && START.test(textOnly))) return 'yes'
  return 'ask'
}

/** True when a model's last line is exactly yes. Anything else, including a longer sentence, is not. */
export function intentYes(answer: string): boolean {
  const last = answer.split(/[\r\n]/).map(line => line.trim().replace(/[。.!！]+$/u, '')).filter(Boolean).at(-1) ?? ''
  return /^(yes|是)$/i.test(last)
}

export interface ConfirmInput {
  /** The review rule's switch. Off means issue tickets launch as they do now. */
  enabled: boolean
  /** The ticket started on a GitHub issue, not a pull request or a CI result. */
  isIssue: boolean
  requester: string
  /** Logins from the repository's OWNERS or MAINTAINERS file. */
  people: string[]
  /** Human comments already on the ticket, including the one that just arrived. */
  comments: { actor: string; text: string }[]
}
export type ConfirmDecision = { hold: false } | { hold: true; reason: 'needs-core' | 'no-core'; people: string[] }

/** A person named in MAINTAINERS, compared without case. */
export function isMaintainer(people: readonly string[], actor: string): boolean {
  return people.some(person => sameName(person, actor))
}

/**
 * Accept gate. A maintainer who wrote the request, or a maintainer's confirmation already on the issue, may become a ticket.
 */
export function acceptConfirmed(people: readonly string[], requester: string, comments: readonly { actor: string; text: string }[]): boolean {
  return isMaintainer(people, requester) || comments.some(comment => isMaintainer(people, comment.actor) && isConfirmation(comment.text))
}

/**
 * Implement gate. Needs its own confirmation. When accept is also on, the confirmation that opened the ticket does not count.
 */
export function implementConfirmed(people: readonly string[], comments: readonly { actor: string; text: string; origin?: boolean }[], acceptAlsoOn: boolean): boolean {
  return comments.some(comment => isMaintainer(people, comment.actor) && isImplementationGo(comment.text) && !(acceptAlsoOn && comment.origin))
}

/**
 * The accept acknowledgement posted on the issue. When automatic implementation still needs its own confirmation,
 * one sentence asks for it. When that switch is off, development starts with the accept and that sentence is left off.
 */
export function developmentAsk(text: string, implement: boolean, people: readonly string[]): string {
  const body = text.replace(/\s*如需立即执行代码开发[\s\S]*$/, '').trim()
  if (!implement) return body
  const who = people.length ? people.map(person => `@${person}`).join(' ') : 'MAINTAINERS 里的人'
  return `${body} 如需立即执行代码开发，请 ${who} 再回复一次，说明可以开始，并 @ 智能体。`
}

/**
 * When a maintainer confirmed on the pull request at or after `readyAt`.
 * A confirmation on the issue is not in `comments`. One written before the work was reported ready does not count.
 */
export function mergeConfirmed(people: readonly string[], comments: readonly { actor: string; text: string; at: string }[], readyAt: string): string | undefined {
  return comments.find(comment => comment.at >= readyAt && isMaintainer(people, comment.actor) && isConfirmation(comment.text))?.at
}

const FLAG = (name: string) => new RegExp(`(?:^|\\s)${name}(?:\\s|$)`)
/** Pull requests a shell command would merge or enable auto-merge for. Withdrawing auto-merge is not one. */
export function mergeTargets(command: string): Array<number | 'unknown'> {
  const found: Array<number | 'unknown'> = []
  for (const part of command.split(/&&|\|\||[;&|\n]/)) {
    if (FLAG('--disable-auto').test(part) && !FLAG('--auto').test(part)) continue
    const api = part.match(/\bpulls\/(\d+)\/merge\b/)
    if (api) { found.push(Number(api[1])); continue }
    if (!/\bpr\s+merge\b/.test(part)) continue
    const named = part.match(/\bpr\s+merge\s+(\d+)\b/)
    found.push(named ? Number(named[1]) : 'unknown')
  }
  return found
}

/**
 * Why an allowed @mention must not merge this pull request.
 * The merge switch off means the mention is enough. On, the sender must be a maintainer, or a confirmation is already recorded.
 */
export function delegatedMerge(enabled: boolean, actor: string, people: readonly string[], already: boolean): string | undefined {
  if (!enabled || already || isMaintainer(people, actor)) return undefined
  return people.length
    ? `A person named in the repository root MAINTAINERS must ask for this merge. @${actor} is not one of them.`
    : 'MAINTAINERS at the repository root names no account, so this pull request cannot be merged by the agent.'
}

/** Why a merge command must not run, or undefined when the merge gate is off or every named pull request is confirmed. */
export function mergeRefusal(command: string, enabled: boolean, confirmed: (number: number) => boolean): string | undefined {
  if (!enabled) return undefined
  const waiting = mergeTargets(command).filter(target => target === 'unknown' || !confirmed(target))
  if (!waiting.length) return undefined
  const which = waiting.includes('unknown') ? 'the pull request' : waiting.map(item => `#${item}`).join(', ')
  return `A person named in the repository root MAINTAINERS must reply 确认 on ${which} after the work is reported ready, before it can be merged or auto-merge enabled. A confirmation on the issue does not count.`
}

/**
 * Holds an issue ticket unless the requester is a core person or one has confirmed.
 * A pull request ticket is not held: its review is a separate step.
 */
export function confirmDecision(input: ConfirmInput): ConfirmDecision {
  if (!input.enabled || !input.isIssue) return { hold: false }
  const core = (actor: string) => input.people.some(person => sameName(person, actor))
  if (core(input.requester) || input.comments.some(comment => core(comment.actor) && isConfirmation(comment.text))) return { hold: false }
  return { hold: true, reason: input.people.length ? 'needs-core' : 'no-core', people: input.people }
}
