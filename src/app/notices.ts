/** Formats background notices and steering relays delivered to the main Session via the effect queue. */
import { randomUUID } from 'node:crypto'
import { followupOwners, key, liveTicket, type DomainEvent, type Ticket, type WorkerReport } from '../core/index.ts'
import type { ReviewOutcome } from '../plugins/review/registry.ts'
import { triggerMessage } from '../executor/dsh.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { repliedTo } from './links.ts'
import type { Store } from './store.ts'
import { ticketCard } from './cards.ts'

/**
 * A background notice tuple for the main Session: `[name, value, summary]`, where `name` is the coalescing key in
 * `Effects` (a newer notice with the same `name` overwrites an unsent waiting one, rather than permanently deduplicating future notices).
 */
export type Notice = readonly [name: string, value: Record<string, unknown>, summary: string]
/** Builds a notice for a saved prompt configuration revision, coalescing under `'prompts'`. */
export const promptsNotice = (revision: number): Notice =>
  ['prompts', { prompt_config_saved: revision, effect: 'next-request', read: `prompts/${revision}` }, `Prompt configuration saved (revision ${revision})`]
/**
 * Builds a notice for a saved settings block with the changed dot-separated paths (coalescing per block under
 * `settings:<block>`), or for the whole settings on legacy saves that recorded no block.
 */
export const settingsNotice = (block?: string, changed: string[] = []): Notice => block
  ? [`settings:${block}`, { settings_saved: block, changed, read: `settings/${block}` }, `Settings saved: ${block}`]
  : ['settings', { settings_saved: true, read: 'settings' }, 'Settings saved']
/** Returns up to 20 dot-separated paths where two values differ (e.g. `eval.mode` or `policy.rules.1.enabled`). */
export function changedPaths(before: unknown, after: unknown, path = ''): string[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return []
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return [path]
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
  const at = (value: object, name: string) => (value as Record<string, unknown>)[name]
  return keys.flatMap(name => changedPaths(at(before, name), at(after, name), path ? `${path}.${name}` : name)).slice(0, 20)
}
/** Strips the latest report preview from a ticket card when the relay already carries or does not need the summary. */
function brief(ticket: Ticket) {
  const { preview: _preview, ...card } = ticketCard(ticket)
  return card
}
/** Creates a one-off receipt notice with a unique `name` key so repeated occurrences of the same event are each delivered instead of coalescing. */
export const receiptNotice = (value: Record<string, unknown>, summary: string): Notice => [key('receipt', randomUUID()), value, summary]
/** Builds a notice that a person removed a thread's subscriptions at `at`; a later removal of the same thread replaces an unsent waiting notice. */
export const subscriptionNotice = (thread: string, at?: string): Notice => [`subscription:${thread}`,
  { subscription_changes: [{ thread, removed: true }], ...at ? { at } : {} }, `Removed the subscriptions on thread ${thread}`]

/**
 * Converts an unsolicited domain event into a main-Session notice (`ticket.ended`, `trigger.requeued`, or
 * `thread.unsubscribed` by a person or executor); returns `undefined` for events that require no notice.
 */
export function eventNotice(event: DomainEvent, ticket: (id: string) => Ticket | undefined = () => undefined): Notice | undefined {
  const { at } = event
  if (event.type === 'ticket.ended') {
    const { ticketId, by, outcome, reason = outcome } = event.data
    const ended = ticket(ticketId)
    return receiptNotice(ended ? { ticket_ended: brief(ended) } : { ticket_ended: ticketId, by, outcome, reason, at }, `Ticket ${ticketId} ended (${reason})`)
  }
  if (event.type === 'trigger.requeued') {
    const id = event.data.triggerId
    return receiptNotice({ trigger_requeued: id, read: `trigger/${id}`, at }, `Trigger ${id} queued for a fresh assessment`)
  }
  if (event.type === 'thread.unsubscribed' && event.data.by === 'person') return subscriptionNotice(event.data.threadKey, at)
  if (event.type === 'thread.unsubscribed') {
    const { ticketId, threadKey: thread, reason } = event.data
    const note = 'Its Executor found this thread unrelated after reading it; attach later triggers there to this ticket only when they '
      + 'point at it explicitly.'
    return receiptNotice({ thread_unrelated: { ticket_id: ticketId, thread, reason }, at, note },
      `Ticket ${ticketId} no longer follows thread ${thread}: ${reason}`)
  }
  return undefined
}

/** Builds a background notice when a ticket's worker subscribes to a related thread for context only. */
export const threadFollowedNotice = (ticketId: string, thread: string, reason: string): Notice =>
  receiptNotice({ thread_followed: { ticket_id: ticketId, thread, reason },
    note: 'For context only: its messages reach this ticket and grant nothing.' },
    `Ticket ${ticketId} follows thread ${thread} for context: ${reason}`)

/** Steering relay payload for the main Session: `id` is the request ID that makes delivery idempotent, and `text` is the message body. */
export interface Relay { id: string; text: string }
/** What a follow-up asks of the main Session: nothing but a stop the person asks for, since its ticket's worker decides it. */
const FOLLOWUP_NOTE = 'Its ticket\'s worker has it and decides; act only if the person asks to stop the work '
  + '(orchestrator_route kind stop with this trigger_id).'
/**
 * Builds a steering relay for a human follow-up trigger that reached at least one live ticket (including an ended ticket
 * that resumed on the follow-up), with the trigger rendered as workers read it, the replied-to message, and the open
 * tickets it reached; returns `undefined` while no ticket's worker decides it (see `followupOwners`) or it reached no live ticket.
 */
export function followupNotice(store: Store, sources: SourceRegistry, triggerId: string): Relay | undefined {
  const trigger = store.triggers.get(triggerId)
  const disposition = store.triggers.disposition(triggerId)
  if (!trigger || !followupOwners(trigger, store).length) return undefined
  const tickets = disposition!.fanout.flatMap(id => {
    const ticket = store.tickets.get(id)
    const context = disposition!.context?.includes(id) ? { context: true } : {}
    return ticket && liveTicket(ticket) ? [{ ticket_id: id, title: ticket.title, state: ticketCard(ticket).state, ...context }] : []
  })
  if (!tickets.length) return undefined
  return followupRelay(triggerMessage(trigger, {}, undefined, repliedTo({ store, sources }, trigger)), tickets)
}
/**
 * A person's message that reached tickets, as the main Session hears of it: the message as their workers read it, and the
 * tickets it reached with their state. Their workers decide it; the main Session may only stop the work on it.
 */
export function followupRelay(message: { trigger_id: string },
  tickets: readonly { ticket_id: string; title: string; state: string; context?: boolean }[]): Relay {
  return { id: `followup:${message.trigger_id}`, text: JSON.stringify({ kind: 'follow_up', ...message, delivered_to: tickets,
    note: FOLLOWUP_NOTE }) }
}
const REPORT_CHARS = 600
function briefText(text: string): { text: string; chars?: number } {
  const trimmed = text.trim()
  return trimmed.length > REPORT_CHARS ? { text: trimmed.slice(0, REPORT_CHARS), chars: trimmed.length } : { text: trimmed }
}
/** Progress of one review run, for the main Session. The same outcome is one relay. */
export function reviewRelay(number: number, head: string, when: string, outcomes: readonly ReviewOutcome[], source = 'github'): Relay {
  const agents = outcomes.map(item => {
    const comment = item.text ? briefText(item.text) : undefined
    return { agent: item.agentId, status: item.status, ...(item.reason ? { reason: item.reason } : {}),
      ...(comment ? { comment: comment.text, ...(comment.chars ? { chars: comment.chars } : {}) } : {}) }
  })
  const id = key('review-report', ...(source === 'gitcode' ? [source] : []), String(number), head, when, agents.map(item => JSON.stringify(item)).join('|'))
  return { id, text: JSON.stringify({ kind: 'review_report', ...(source === 'gitcode' ? { source } : {}), number, ...(head ? { head } : {}), when, agents,
    note: 'Progress from the review plugins. Do not post another review or start work because of it.' }) }
}
/** The one review posted after the agents' comments were combined. The same text is one relay. */
export function reviewSummaryRelay(number: number, head: string, when: string, summary: string, comments: number, source = 'github'): Relay {
  const shown = briefText(summary)
  const id = key('review-summary', ...(source === 'gitcode' ? [source] : []), String(number), head, when, shown.text, String(comments))
  return { id, text: JSON.stringify({ kind: 'review_summary', ...(source === 'gitcode' ? { source } : {}), number, ...(head ? { head } : {}), when, comments,
    comment: shown.text, ...(shown.chars ? { chars: shown.chars } : {}),
    note: 'The combined review posted on the pull request. Do not post another review or start work because of it.' }) }
}
/**
 * The development task is not authorized because a maintainer must confirm it separately from accepting the ticket.
 * The same ticket and maintainer list is one relay.
 */
export function implementHoldRelay(ticketId: string, number: number, people: readonly string[], source = 'github'): Relay {
  const who = people.join(' ')
  const id = key('implement-hold', ...(source === 'gitcode' ? [source] : []), ticketId, String(number), who)
  const note = people.length
    ? 'The worker may talk and inspect. Code changes are not authorized. Reply on this issue that a MAINTAINERS person must authorize development in their own words. 确认 still counts. The confirmation that accepted the ticket does not count. Do not say code changes have started.'
    : 'The worker may talk and inspect. MAINTAINERS names no account, so code changes cannot start. Say that on this issue.'
  return { id, text: JSON.stringify({ kind: 'implement_hold', ...(source === 'gitcode' ? { source } : {}), ticket: ticketId, number, ...(people.length ? { people } : {}), note }) }
}
/** One assignment, mention, close, or merge, for the main Session. The same event is one relay. */
export function workflowRelay(number: number, event: string, fields: Record<string, string | number | boolean> = {}, source = 'github'): Relay {
  const stamp = ['trigger', 'actor', 'reason', 'task', 'ticket', 'login', 'issues'].map(name => String(fields[name] ?? '')).join(':')
  const id = key('workflow', ...(source === 'gitcode' ? [source] : []), String(number), event, stamp)
  const mention = event === 'opened' || event === 'continued'
  const host = source === 'gitcode' ? 'GitCode' : 'GitHub'
  const what = event === 'assigned' ? 'This is triage: the responsible person was assigned. place pull is a pull request, and place issue is an issue.'
    : event === 'unassigned' ? 'This is triage: nobody could be assigned. No existing assignee was removed. place pull is a pull request, and place issue is an issue.'
    : event === 'assign_failed' ? `This is triage: a person was found, and ${host} did not accept the assignment. place pull is a pull request, and place issue is an issue.`
    : event === 'review_limit' ? 'Automatic review reached its round limit; a maintainer must decide whether to merge or close this pull request.'
    : mention ? 'This is the mention that opened or continued the ticket.'
    : 'This is the action named by the event.'
  const quote = typeof fields.said === 'string' && fields.said.trim() ? ' and quote said' : ''
  return { id, text: JSON.stringify({ kind: 'workflow_report', ...(source === 'gitcode' ? { source } : {}), number, event, ...fields,
    note: `Write one session line for this event${quote}. ${what} Do not post a comment or start work because of it.` }) }
}
/** Progress of one issue content check, for the main Session. The same result is one relay. */
export function issueCheckRelay(number: number, status: string, passed: boolean, comment?: string, error?: string, source = 'github', maintainer?: string): Relay {
  const shown = comment ? briefText(comment) : undefined
  const id = key('issue-check-report', ...(source === 'gitcode' ? [source] : []), String(number), status, String(passed), shown?.text ?? error ?? '', maintainer ?? '')
  return { id, text: JSON.stringify({ kind: 'issue_check_report', ...(source === 'gitcode' ? { source } : {}), number, status, passed,
    ...(shown ? { comment: shown.text, ...(shown.chars ? { chars: shown.chars } : {}) } : {}),
    ...(maintainer ? { maintainer } : {}),
    ...(error ? { error } : {}),
    note: 'Progress from the issue content check. Do not accept a ticket or restate the check because of it.' }) }
}
/** Progress of one intake duplicate/relation check, for the main Session. Silent `accept` is not relayed. */
export function dedupRelay(input: {
  source?: string
  number: number
  pull: boolean
  verdict: string
  blocked: boolean
  closed: boolean
  target?: number
  related?: readonly number[]
  reason?: string
}): Relay {
  const source = input.source ?? 'github'
  const id = key('dedup-report', ...(source === 'gitcode' ? [source] : []), input.pull ? 'pull' : 'issue', String(input.number), input.verdict, String(input.target ?? ''), String(input.closed))
  return {
    id,
    text: JSON.stringify({
      kind: 'dedup_report',
      ...(source === 'gitcode' ? { source } : {}),
      number: input.number,
      place: input.pull ? 'pull' : 'issue',
      verdict: input.verdict,
      blocked: input.blocked,
      closed: input.closed,
      ...(input.target ? { target: input.target } : {}),
      ...(input.related?.length ? { related: input.related } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      note: 'Progress from the intake-dedup plugin. Do not post another comment or start work because of it.',
    }),
  }
}
/**
 * Progress of one actionable community governance stage (`intake-guard` block, `pr-check` failure/conflict,
 * `issue-verify` / `auto-responder` reply, `ci-doctor` diagnosis, or `stale-lifecycle` warn/close) for the main Session.
 * Silent passes are never relayed so main-Session context stays high-signal.
 */
export function governanceRelay(input: {
  source?: string
  plugin: string
  place: 'issue' | 'pull'
  number: number
  outcome: string
  blocked?: boolean
  detail?: string
  extra?: Record<string, unknown>
}): Relay {
  const source = input.source ?? 'github'
  const shown = input.detail ? briefText(input.detail) : undefined
  const id = key(
    'governance-report',
    ...(source === 'gitcode' ? [source] : []),
    input.plugin,
    input.place,
    String(input.number),
    input.outcome,
    shown?.text ?? '',
  )
  return {
    id,
    text: JSON.stringify({
      kind: 'governance_report',
      ...(source === 'gitcode' ? { source } : {}),
      plugin: input.plugin,
      place: input.place,
      number: input.number,
      outcome: input.outcome,
      ...(input.blocked !== undefined ? { blocked: input.blocked } : {}),
      ...(shown ? { detail: shown.text, ...(shown.chars ? { chars: shown.chars } : {}) } : {}),
      ...(input.extra ?? {}),
      note: 'Progress from community governance plugins. Already handled on the repository; do not post another comment or start work because of it.',
    }),
  }
}
/** Formats a worker report relay for the main Session (truncating summaries over 600 characters behind `ticket/<id>/result`); `replyTo` names the human question trigger it answers. */
export function resultRelay(ticket: Ticket, state: string, text: string, replyTo?: string, posted = false): Relay {
  const id = key('worker-result', ticket.id, ticket.updatedAt, text)
  const summary = text.length > 600 ? { summary: text.slice(0, 600), chars: text.length } : { summary: text }
  const report = { kind: 'worker_report', ticket: brief(ticket), trigger_id: ticket.origin.triggerId, state, ...replyTo ? { answer_to: replyTo } : {},
    ...summary, read: `ticket/${ticket.id}/result`,
    ...posted ? { posted: true, note: 'Already posted as a quote reply to that comment. Do not post another.' } : {} }
  return { id: `report:${id}`, text: JSON.stringify(report) }
}
/**
 * Converts a worker report recorded on `ticket` into a main-Session relay: a question for a person produces a
 * `worker_attention` relay, and a result, blocker, end, or answer to a question produces a `worker_report` relay, while
 * routine `progress` reports without `answers` stay internal.
 * @returns The steering `Relay`, or `undefined` when the report is not relayed to the main Session.
 */
export function reportRelay(ticket: Ticket, report: Pick<WorkerReport, 'state' | 'summary' | 'question' | 'answers'>, posted = false): Relay | undefined {
  const asked = report.question ? ticket.attention : undefined
  if (asked) {
    return { id: `attention:${ticket.id}:${asked.id}`,
      text: JSON.stringify({ kind: 'worker_attention', ticket: brief(ticket), state: report.state, read: `ticket/${ticket.id}/result` }) }
  }
  if (report.state === 'progress' && !report.answers) return undefined
  return resultRelay(ticket, report.state, report.summary, report.answers, posted)
}

/** Resolved forge source and `owner/repo` identity for multi-repo event tagging. */
export interface RepositoryIdentity {
  readonly source?: string
  readonly repository?: string
  /** When true (multi-repo or dual-host deployment), also tag internal `follow_up` and `worker_*` relays. */
  readonly multiRepo?: boolean
}

const REPO_EVENT_RELAY_KINDS = new Set([
  'workflow_report',
  'issue_check_report',
  'governance_report',
  'dedup_report',
  'review_report',
  'review_summary',
  'implement_hold',
])

function inferSourceFromPayload(obj: Record<string, unknown>): string | undefined {
  const ticket = obj.ticket && typeof obj.ticket === 'object' ? obj.ticket as { channels?: Array<{ source?: unknown }> } : undefined
  const ticketSource = ticket?.channels?.find(ch => typeof ch?.source === 'string' && ch.source.trim())?.source
  if (typeof ticketSource === 'string' && ticketSource.trim()) return ticketSource.trim()
  const channel = obj.channel && typeof obj.channel === 'object' ? obj.channel as { source?: unknown } : undefined
  if (typeof channel?.source === 'string' && channel.source.trim()) return channel.source.trim()
  const trigger = obj.trigger && typeof obj.trigger === 'object' ? obj.trigger as { source?: unknown } : undefined
  if (typeof trigger?.source === 'string' && trigger.source.trim()) return trigger.source.trim()
  const candidate = obj.candidate && typeof obj.candidate === 'object'
    ? obj.candidate as { trigger?: { source?: unknown }; source?: unknown }
    : undefined
  if (typeof candidate?.source === 'string' && candidate.source.trim()) return candidate.source.trim()
  if (typeof candidate?.trigger?.source === 'string' && candidate.trigger.source.trim()) return candidate.trigger.source.trim()
  const thread = typeof obj.thread === 'string' ? obj.thread.trim().toLowerCase() : ''
  if (thread.startsWith('gitcode:')) return 'gitcode'
  if (thread.startsWith('github:')) return 'github'
  const url = typeof obj.url === 'string' ? obj.url.toLowerCase() : ''
  if (url.includes('gitcode.com')) return 'gitcode'
  if (url.includes('github.com')) return 'github'
  return undefined
}

/**
 * Enriches a JSON relay payload with explicit `source` and `repository` metadata when known,
 * and appends a concise instruction to `note` so multi-repo main-session summaries always
 * state which repository an event belongs to. Non-JSON text is returned unchanged.
 */
export function enrichRelayWithRepository(
  text: string,
  resolveRepository: (source?: string) => RepositoryIdentity | undefined,
): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return text
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return text
  const obj = parsed as Record<string, unknown>
  const explicitSource = typeof obj.source === 'string' && obj.source.trim()
    ? obj.source.trim()
    : inferSourceFromPayload(obj)
  const resolved = resolveRepository(explicitSource)
  const kind = typeof obj.kind === 'string' ? obj.kind : undefined
  const isRepoEvent = (kind !== undefined && REPO_EVENT_RELAY_KINDS.has(kind)) || 'candidate' in obj
  if (!isRepoEvent && !resolved?.multiRepo) return text
  const source = explicitSource ?? resolved?.source
  const repository = (typeof obj.repository === 'string' && obj.repository.trim() ? obj.repository.trim() : undefined)
    ?? resolved?.repository
  if (!repository) return text

  const tag = source ? `[${source} · ${repository}]` : `[${repository}]`
  const guidance = `Always include ${tag} when summarizing this event in the session so multi-repo events stay unambiguous.`
  const existingNote = typeof obj.note === 'string' ? obj.note.trim() : ''
  const note = existingNote
    ? (existingNote.includes(repository) ? existingNote : `${existingNote} ${guidance}`)
    : guidance

  return JSON.stringify({
    ...obj,
    ...(source ? { source } : {}),
    repository,
    note,
  })
}

/** Enriches a structured main-session notice payload with `source` and `repository` when resolvable. */
export function enrichNoticeWithRepository(
  value: Record<string, unknown>,
  resolveRepository: (source?: string) => RepositoryIdentity | undefined,
): Record<string, unknown> {
  const explicitSource = typeof value.source === 'string' && value.source.trim()
    ? value.source.trim()
    : inferSourceFromPayload(value)
  const resolved = resolveRepository(explicitSource)
  const source = explicitSource ?? resolved?.source
  const repository = (typeof value.repository === 'string' && value.repository.trim() ? value.repository.trim() : undefined)
    ?? resolved?.repository
  if (!repository) return value
  return {
    ...value,
    ...(source ? { source } : {}),
    repository,
  }
}

/** Query passed from `Sessions.relay` to `PolicyEngineBridge` to look up real Gate ③ delivery/review status. */
export interface RelayEgressQuery {
  readonly source: string
  readonly place: 'issue' | 'pull'
  readonly number: number
  readonly scenarioId?: string
}

/** Real Gate ③ delivery/review state attached to main-session relays so session summaries never misreport held drafts as executed. */
export interface RelayEgressStatus {
  readonly deliveryState: 'executed' | 'pending_review_draft' | 'shadow_only' | 'intercepted'
  readonly scenarioId?: string
  readonly draftId?: string
  readonly actionKind?: string
  readonly routedMaintainers?: readonly string[]
  readonly reason?: string
}

function inferRelayEgressQuery(obj: Record<string, unknown>): RelayEgressQuery | undefined {
  const kind = typeof obj.kind === 'string' ? obj.kind : undefined
  const num = typeof obj.number === 'number' ? obj.number : undefined
  if (!kind || !num) return undefined
  const source = typeof obj.source === 'string' && obj.source.trim() ? obj.source.trim() : 'github'
  const place: 'issue' | 'pull' = obj.place === 'pull'
    || kind === 'review_report'
    || kind === 'review_summary'
    ? 'pull'
    : 'issue'
  let scenarioId: string | undefined
  if (kind === 'issue_check_report') scenarioId = 'issue_missing_info'
  else if (kind === 'dedup_report') scenarioId = 'issue_root_cause_dedup'
  else if (kind === 'review_report' || kind === 'review_summary') scenarioId = 'pr_incremental_review'
  else if (kind === 'workflow_report') {
    const ev = typeof obj.event === 'string' ? obj.event : ''
    if (ev === 'assigned' || ev === 'unassigned' || ev === 'assign_failed') scenarioId = 'reviewer_recommendation'
    else return undefined
  } else if (kind === 'governance_report') {
    const plugin = typeof obj.plugin === 'string' ? obj.plugin : ''
    if (plugin === 'auto-responder' || plugin === 'issue-verify' || plugin === 'issue-triage-label') scenarioId = 'issue_auto_response'
    else if (plugin === 'intake-guard' || plugin === 'pr-check') scenarioId = 'intake_coarse_screening'
    else if (plugin === 'ci-doctor') scenarioId = 'pr_ci_diagnosis'
    else if (plugin === 'stale-lifecycle') scenarioId = 'stale_lifecycle'
    else return undefined
  } else {
    return undefined
  }
  return { source, place, number: num, scenarioId }
}

/**
 * Enriches governance/workflow/review relays with the REAL Gate ③ delivery & maintainer-review status
 * (`pending_review_draft` / `shadow_only` / `intercepted` / `executed`), replacing misleading
 * "already posted / assigned / closed" notes whenever the action was actually held or shadowed.
 */
export function enrichRelayWithEgressState(
  text: string,
  resolveEgress: (query: RelayEgressQuery) => RelayEgressStatus | undefined,
): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return text
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return text
  const obj = parsed as Record<string, unknown>
  const query = inferRelayEgressQuery(obj)
  if (!query) return text
  const status = resolveEgress(query)
  if (!status) return text

  const repo = typeof obj.repository === 'string' && obj.repository.trim() ? obj.repository.trim() : undefined
  const repoTag = repo ? `[${query.source} · ${repo}] ` : ''
  const targetLabel = `${query.place === 'pull' ? 'PR' : 'Issue'} #${query.number}`

  if (status.deliveryState === 'pending_review_draft') {
    const who = status.routedMaintainers?.length ? `@${status.routedMaintainers.join(', @')}` : '仓库维护者'
    const next: Record<string, unknown> = {
      ...obj,
      ...(obj.kind === 'dedup_report' && obj.closed === true ? { closed: false, proposed_close: true } : {}),
      egress_state: 'pending_review_draft',
      review_status: '待维护者评审 (draft)',
      executed_on_platform: false,
      ...(status.draftId ? { draft_id: status.draftId } : {}),
      ...(status.actionKind ? { action_kind: status.actionKind } : {}),
      ...(status.routedMaintainers?.length ? { routed_maintainers: status.routedMaintainers } : {}),
      note: `${repoTag}[状态：待维护者评审 (draft) · 尚未在仓库执行] ${targetLabel} 的拟执行动作已由出口策略闸门暂存为待审草稿${status.draftId ? ` (${status.draftId})` : ''}，等待 ${who} 在侧边栏/策略中心评审确认；平台当前零发帖、零改标、未关单。请在主会话中准确表述为「已生成待审草稿，等待维护者评审（尚未执行）」，切勿写成已发布、已指派或已关闭。Do not post another comment or start work because of it.`,
    }
    return JSON.stringify(next)
  }

  if (status.deliveryState === 'shadow_only') {
    const next: Record<string, unknown> = {
      ...obj,
      ...(obj.kind === 'dedup_report' && obj.closed === true ? { closed: false, proposed_close: true } : {}),
      egress_state: 'shadow_only',
      review_status: '影子演练 (shadow · 仅记录未执行)',
      executed_on_platform: false,
      ...(status.actionKind ? { action_kind: status.actionKind } : {}),
      note: `${repoTag}[状态：影子演练 (shadow) · 仅记录未在仓库执行] ${targetLabel} 的动作仅写入影子审计记录，平台当前零变更。请在主会话中明确标注「影子演练仅记录，未在仓库执行」。Do not post another comment or start work because of it.`,
    }
    return JSON.stringify(next)
  }

  if (status.deliveryState === 'intercepted') {
    const next: Record<string, unknown> = {
      ...obj,
      ...(obj.kind === 'dedup_report' && obj.closed === true ? { closed: false } : {}),
      egress_state: 'intercepted',
      review_status: '策略闸门已拦截 (未执行)',
      executed_on_platform: false,
      ...(status.reason ? { intercept_reason: status.reason } : {}),
      note: `${repoTag}[状态：策略闸门已拦截 · 未执行] ${targetLabel} 的平台写动作已被拦截${status.reason ? `（原因：${status.reason}）` : ''}。请在主会话中准确标注「已拦截未执行」。Do not post another comment or start work because of it.`,
    }
    return JSON.stringify(next)
  }

  return JSON.stringify({
    ...obj,
    egress_state: 'executed',
    review_status: '已直接执行 (auto)',
    executed_on_platform: true,
  })
}

/** Relays a real maintainer review state transition (approved / overridden / skipped / rejected) to the main Session. */
export function draftReviewRelay(input: {
  readonly source: string
  readonly repository: string
  readonly place: 'issue' | 'pull'
  readonly number?: number
  readonly draftId: string
  readonly scenarioId?: string
  readonly decision: 'approved' | 'rejected'
  readonly outcome?: string
  readonly operatorLogin: string
  readonly executedAction: string
  readonly unblocksGate: boolean
  readonly skipPublicWrite: boolean
  readonly cascadedCount: number
}): Relay {
  const id = key('draft-review', input.source, input.draftId, input.decision, input.outcome ?? '')
  const reviewStatus = input.decision === 'rejected'
    ? '维护者已否决草稿'
    : input.skipPublicWrite
      ? '维护者已评审（跳过平台外发）'
      : input.unblocksGate
        ? '维护者改判放行并续跑'
        : '维护者已评审通过并执行'
  const target = input.number ? `${input.place === 'pull' ? 'PR' : 'Issue'} #${input.number}` : input.draftId
  const cascadeText = input.cascadedCount > 0 ? `（联动结单 ${input.cascadedCount} 条配套草稿）` : ''
  const resumeText = input.unblocksGate ? '，已解除门禁阻塞并自动续跑后续流程' : ''
  return {
    id,
    text: JSON.stringify({
      kind: 'draft_review_report',
      source: input.source,
      repository: input.repository,
      place: input.place,
      ...(input.number !== undefined ? { number: input.number } : {}),
      draft_id: input.draftId,
      ...(input.scenarioId ? { scenario: input.scenarioId } : {}),
      decision: input.decision,
      ...(input.outcome ? { final_outcome: input.outcome } : {}),
      operator: input.operatorLogin,
      review_status: reviewStatus,
      executed_action: input.executedAction,
      executed_on_platform: input.decision === 'approved' && !input.skipPublicWrite,
      unblocked_gate: input.unblocksGate,
      cascaded_count: input.cascadedCount,
      note: `Write one concise session status-transition line with [${input.source} · ${input.repository}] ${target}: @${input.operatorLogin} 完成评审（${reviewStatus}），真实动作：${input.executedAction}${cascadeText}${resumeText}。Do not post a comment or start work because of it.`,
    }),
  }
}

/** Relays a real human takeover freeze / resume state change to the main Session. */
export function takeoverRelay(input: {
  readonly source?: string
  readonly repository?: string
  readonly ticketId: string
  readonly phase: string
  readonly operatorLogin: string
  readonly reason?: string
}): Relay {
  const id = key('takeover', input.ticketId, input.phase, input.operatorLogin, input.reason ?? '')
  const frozen = input.phase === 'handed_over' || input.phase === 'taking_over'
  const statusLabel = frozen ? '人工接管冻结中' : '已解除人工接管，恢复自动推进'
  const repoPrefix = input.repository ? `[${input.source ? `${input.source} · ` : ''}${input.repository}] ` : ''
  return {
    id,
    text: JSON.stringify({
      kind: 'takeover_report',
      ...(input.source ? { source: input.source } : {}),
      ...(input.repository ? { repository: input.repository } : {}),
      ticket_id: input.ticketId,
      phase: input.phase,
      operator: input.operatorLogin,
      review_status: statusLabel,
      ...(input.reason ? { reason: input.reason } : {}),
      note: `Write one concise session line for ${repoPrefix}${input.ticketId}: @${input.operatorLogin} 触发「${statusLabel}」${input.reason ? `（${input.reason}）` : ''}。Do not post a comment or start work because of it.`,
    }),
  }
}
