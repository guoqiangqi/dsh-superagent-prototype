import { DEFAULT_GOVERNANCE_FEATURE_FLAGS } from '../../src/app/governance-feature-flags.ts'
/**
 * Typed fake management API server for panel tests. Implements every route in `src/app/api.ts` and records any
 * undeclared query parameter or body mismatch in `server.misuse`, which `usePanelServer` asserts is empty after each test.
 */
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { z } from 'zod'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { Api, ApiResponse, RouteParams } from '../../src/app/api.ts'
import { SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInPart, builtInParts, composePrompt, composeSkill, defaultPrompts,
  environmentSection, policySection, promptParts } from '../../src/app/prompts.ts'
import type { DroppedReply, HistoryView, Problem, PromptsView, SetupView, SourceStatusRow, SourceView, StateView, ThreadPageView,
  ThreadRow, TicketPageView,
  TicketRow, TicketStage,
  TriggerRow } from '../../src/client/api.ts'
import { SETUP_FIELDS } from '../../src/deployment.ts'
import { EvalConfigSchema, ExecutorConfigSchema, PolicyConfigSchema, SettingsSchema } from '../../src/policy.ts'
import { IssueCheckSettingsSchema } from '../../src/plugins/issue-check/settings.ts'
import { ReviewSettingsSchema } from '../../src/plugins/review/settings.ts'
import { GuardSettingsSchema } from '../../src/plugins/intake-guard/settings.ts'
import { AutoResponderSettingsSchema } from '../../src/plugins/auto-responder/settings.ts'
import { TriageLabelSettingsSchema } from '../../src/plugins/issue-triage-label/settings.ts'
import { PrCheckSettingsSchema } from '../../src/plugins/pr-check/settings.ts'
import { CiDoctorSettingsSchema } from '../../src/plugins/ci-doctor/settings.ts'
import { StaleSettingsSchema } from '../../src/plugins/stale-lifecycle/settings.ts'
import { SetupError, type SetupCode } from '../../src/setup.ts'
import { feishuChannel } from '../../src/plugins/feishu-watch/feishu-trigger.ts'
import { githubChannel } from '../../src/plugins/github-watch/github-trigger.ts'
import { feishuKind } from '../../src/plugins/feishu-watch/feishu.ts'
import { githubKind } from '../../src/plugins/github-watch/github.ts'
import type { Health } from '../../src/sources/host.ts'
import type { SourceKind } from '../../src/sources/kind.ts'
import { testDeployment } from './deployment.ts'

export const MEMBER = 'ou_alice'
const ALLOWED: Record<string, { id: string; name?: string }[]> = { feishu: [{ id: MEMBER, name: 'Alice' }], github: [{ id: 'alice' }] }
type Actor = TriggerRow['actor']
/** Resolve an actor display label using the fixture policy's allowed list or the source kind's unnamed fallback. */
export function actor(source: string, id: string, human = true): Actor {
  if (!id) return { source, id }
  const entry = ALLOWED[source]?.find(item => item.id.toLowerCase() === id.toLowerCase())
  const unnamed = source === 'feishu' ? feishuKind.policy?.unnamed : undefined
  const name = entry ? entry.name || entry.id : unnamed ? undefined : id
  return { source, id, name: name ? { zh: name, en: name } : human ? unnamed!.person : unnamed!.bot }
}
type TicketFields = Omit<TicketRow, 'stage' | 'action'>
const TICKET = {
  id: 't1', title: '修复回归', state: 'open', actions: { retry: false, stop: true }, strength: 'explicit', ended: undefined,
  attention: undefined, assignments: 1, inputs: 2, undelivered: 0, deliveryError: undefined, sessionId: 'worker-t1', directory: '/w/t1',
  summary: 'working on it', createdAt: '2026-09-22T00:00:00Z', updatedAt: '2026-09-23T00:00:00Z',
  threads: [{ key: 'github:42', source: 'github', title: '#42 Fix login', url: 'https://github.com/acme/widgets/pull/42',
    facts: { number: { value: '#42' }, ci: { label: { zh: 'CI 失败', en: 'CI failed' }, value: '1', problem: true } } }],
} satisfies TicketFields
export const ticketSummary = (fields: Partial<TicketFields> = {}, stage: TicketStage = { stage: 'working' }): TicketRow =>
  ({ ...TICKET, ...fields, ...stage })
export const threadSummary = (fields: Partial<ThreadRow> = {}): ThreadRow => ({
  key: 'feishu:oc_1:om_root', source: 'feishu', title: '这个文案好奇怪', stage: 'subscribed', latest: undefined, lastAt: '2026-09-23T00:00:00Z',
  createdAt: '2026-09-22T00:00:00Z', subscriptions: 1, tickets: [{ id: 't1', title: '修复回归', state: 'open' }], evaluating: undefined,
  pending: 0, pollError: undefined, url: undefined, facts: { chat: { value: '团队群' } }, ...fields,
})
type TriggerFields = Partial<Omit<TriggerRow, 'disposition' | 'actions'>> & { disposition?: Partial<TriggerRow['disposition']> }
/** Build a trigger row on the default thread and compute `actions.requeue` using the host's eligibility rules. */
export function trigger(id: string, at: string, { disposition, ...fields }: TriggerFields = {}): TriggerRow {
  const row = { id, source: 'feishu', actor: actor('feishu', MEMBER), human: true, at, text: `message ${id}`, preview: `message ${id}`,
    url: undefined, threads: ['feishu:oc_1:om_root'], ...fields,
    disposition: { queued: false, evaluating: false, delivered: false, filtered: undefined, fanout: [], handbacks: [], decision: undefined,
      ...disposition } }
  return { ...row, actions: { requeue: requeueable(row) } }
}
const requeueable = ({ human, disposition: d }: Pick<TriggerRow, 'human' | 'disposition'>) => human && !d.queued && !d.evaluating
  && (!!d.filtered || d.decision?.outcome === 'unavailable' || d.delivered || (d.fanout.length > 0 && !d.decision))
type SearchItem = ApiResponse<'GET search'>['items'][number]
export function found(id: string, at: string, { threadTitle, filtered,
  ...fields }: TriggerFields & { threadTitle?: string; filtered?: string } = {}): SearchItem {
  const { text: _text, ...result } = trigger(id, at, fields)
  return filtered === undefined ? { ...result, threadTitle } : { ...result, threadTitle: undefined, filtered }
}
export const promptVersion = (revision: number, config: PromptsView['current']['config']): PromptsView['current'] =>
  ({ revision, previousRevision: revision ? revision - 1 : null, savedAt: '', source: 'panel', config })
/** Build a dropped outbound reply fixture (`feishu` replies to `oc_1`/`om_root`; `github` comments on PR #42). */
export const droppedReply = (id: string, hoursAgo: number, source: 'feishu' | 'github', reason: DroppedReply['dropped']['reason'],
  { ticket, thread }: { ticket?: DroppedReply['ticket']; thread?: false } = {}): DroppedReply => ({
  id, preview: `Reply ${id}`, kind: 'reply',
  channel: source === 'feishu' ? feishuChannel('oc_1', 'om_root') : githubChannel(42),
  dropped: { at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), reason }, ...ticket ? { ticket } : {},
  ...thread === false ? {} : { thread: source === 'feishu' ? 'feishu:oc_1:om_root' : 'github:42' },
})
const dayAgo = () => new Date(Date.now() - 86_400_000).toISOString()
export const problemOf = (code: SetupCode, values: Record<string, string> = {}) => new SetupError(code, values).problem
// The kinds' configurations differ, and the fake reads them only as the records the views carry.
const KINDS = [feishuKind, githubKind] as unknown as SourceKind[]
export const MACHINE = { stateDir: '/srv/dsh-superagent', promptMaxChars: 100000, admissionContextMaxPages: 10,
  admissionContextTimeoutMs: 15000 }

type Settings = ReturnType<typeof SettingsSchema.parse>
export interface PanelServer {
  criteria?: ApiResponse<'GET policy/criteria'>
  canEditFeatureFlags?: boolean
  flags?: ApiResponse<'GET policy/feature-flags'>['flags']
  joined?: Record<string, string>; joining?: Record<string, string>
  joinError?: string
  settings: Settings; revisions: Record<string, number>
  prompts: PromptsView
  tickets: { open: TicketRow[]; ended: TicketRow[] }; ticketDetails: Record<string, TicketPageView>
  threads: ThreadRow[]
  threadPages: (key: string, query: { before?: string; around?: string }) => ThreadPageView | undefined
  person: TicketRow[]; search: Pick<ApiResponse<'GET search'>, 'items' | 'threads'>; history: HistoryView
  requests: { path: string; method: string; body?: unknown }[]
  /** Requests with undeclared query params or invalid body presence; asserted empty after each test. */
  misuse: string[]
  queued: Set<string>
  searching?: (query: string) => Promise<void>
  setup: SetupView
  health: Record<string, Health>
  /** When true, all API requests return an empty 404 to simulate the host plugin being stopped. */
  down: boolean
  /** Count of responses not yet consumed by the client. */
  pending: number
  form?: ConfigForm<Record<string, unknown>> | undefined
  opened: string[]
  dropped: DroppedReply[]
  failing: Extract<Problem, { kind: 'outgoing' }>['outgoing'][]
}
export let server: PanelServer

function resolved() {
  const accounts = server.setup.accounts
  return accounts ? testDeployment({ repository: accounts.repository, github: { cli: '/bin/false', login: accounts.agent, noreply: '' },
    ...accounts.feishu ? { feishu: { cli: '/bin/false', ...accounts.feishu } } : { feishu: undefined } }) : undefined
}
/** Default source health: paused during setup; Feishu defaults to `socket closed` unless overridden or paused by setup. */
function healthOf(name: string): Health {
  if (server.setup.problem) return { state: 'paused', detail: 'Waiting for setup', code: 'setupPending' }
  if (server.health[name]) return server.health[name]
  if (name !== 'feishu') return { state: 'ready', detail: '' }
  return server.setup.feishuProblem ? { state: 'paused', detail: server.setup.feishuProblem.detail } : { state: 'error',
    detail: 'socket closed' }
}
const problemOf_ = (id: string) => [server.setup.problem, server.setup.feishuProblem].find(item => item?.place === id) ?? undefined
function sourceSettings(): SourceView[] {
  return KINDS.map(kind => {
    const config = kind.schema.parse(server.settings.sources[kind.kind]?.config ?? {})
    const problem = problemOf_(kind.kind)
    const { admission: _admission, ...part } = server.settings.policy.sources[kind.kind] ?? { allowed: [], admission: {} }
    const sync = kind.policy?.sync && { label: kind.policy.sync.label, ready: kind.policy.sync.ready(kind.policy.schema.parse(part)),
      health: server.health[`sync:${kind.kind}`] }
    const policy = kind.policy && { fields: kind.policy.fields, explicit: kind.policy.explicit, ...kind.policy.rows
      ? { rows: kind.policy.rows(config) } : {}, ...sync ? { sync } : {} }
    return { id: kind.kind, kind: kind.kind, title: kind.title, description: kind.description, installed: true,
      value: { enabled: server.settings.sources[kind.kind]?.enabled ?? true, config },
        revision: server.revisions[`source:${kind.kind}`] ?? 0,
      restarts: SETUP_FIELDS[kind.kind] ?? [], fields: kind.fields, facts: kind.facts?.(resolved()) ?? {},
      labels: kind.kind === 'feishu' ? { oc_team: '团队群', oc_other: '另一个群', ...server.joined } : {}, ...problem ? { problem } : {},
      ...policy ? { policy } : {} }
  })
}
function sourceStatuses(): SourceStatusRow[] {
  return KINDS.map(kind => {
    const enabled = server.settings.sources[kind.kind]?.enabled ?? true
    const health = kind.health.map(name => ({ name, ...healthOf(name) }))
    const problem = problemOf_(kind.kind)
    const state = !enabled ? 'off' : problem || health.some(item => item.state === 'error') ? 'error' : server.setup.problem ? 'setup'
      : health.some(item => item.state === 'starting') ? 'starting' : health.some(item => item.state === 'paused') ? 'paused' : 'ready'
    const feishu = kind.kind === 'feishu'
    return { id: kind.kind, title: kind.title, installed: true, enabled, state, health, ...problem ? { problem } : {},
      stats: { received: feishu ? 12 : 0, filtered: feishu ? 2 : 0, lastAt: '2026-09-23T00:00:00Z' },
      filtered: feishu ? [] : [{ id: 'e9', at: '2026-09-23T00:02:00Z', actor: actor('github', 'someone'), preview: 'looks wrong',
        reason: { code: 'source_disabled' } }],
      dropped: server.dropped.filter(item => item.channel.source === kind.kind && item.dropped.at >= dayAgo()) }
  })
}
const stateView = (): StateView => ({
  setup: server.setup, load: { running: server.setup.problem ? 0 : 2, queued: 0, maxWorkers: server.settings.executor.maxWorkers },
  masterId: 'master', paused: server.settings.paused,
  // The panel does not read health; the service script does.
  health: {},
})
const settingsView = (): ApiResponse<'GET settings'> => ({
  policyVersion: 'abcdef1234567890',
  blocks: { policy: { value: server.settings.policy, revision: server.revisions.policy ?? 0 },
    eval: { value: server.settings.eval, revision: server.revisions.eval ?? 0 },
    executor: { value: server.settings.executor, revision: server.revisions.executor ?? 0 },
    review: { value: server.settings.review, revision: server.revisions.review ?? 0 },
    issueCheck: { value: server.settings.issueCheck, revision: server.revisions.issueCheck ?? 0 },
    dedup: { value: server.settings.dedup, revision: server.revisions.dedup ?? 0 },
    guard: { value: server.settings.guard, revision: server.revisions.guard ?? 0 },
    autoResponder: { value: server.settings.autoResponder, revision: server.revisions.autoResponder ?? 0 },
    triageLabel: { value: server.settings.triageLabel, revision: server.revisions.triageLabel ?? 0 },
    prCheck: { value: server.settings.prCheck, revision: server.revisions.prCheck ?? 0 },
    ciDoctor: { value: server.settings.ciDoctor, revision: server.revisions.ciDoctor ?? 0 },
    stale: { value: server.settings.stale, revision: server.revisions.stale ?? 0 } },
  sources: sourceSettings(),
  environment: { root: '/srv/dsh-superagent/work', variables: [
    { owner: 'executor', enabled: true, variables: [{ key: 'DSH_SUPERAGENT_DIR', description: { zh: '工单的执行目录',
      en: 'The ticket directory' } },
      { key: 'DSH_SUPERAGENT_NAME', description: { zh: '工单短名', en: 'Short name' } }] },
    { owner: 'github', enabled: false, variables: [{ key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '仓库',
      en: 'Repository' } }] }] },
})
const overviewView = (): ApiResponse<'GET overview'> => {
  const { problem, feishuProblem } = server.setup
  const setup = problem ?? feishuProblem
  return {
    problems: [...setup ? [{ kind: 'setup' as const, ...setup }] : [],
      ...KINDS.some(kind => server.settings.sources[kind.kind]?.enabled !== false) ? [] : [{ kind: 'no-source' as const }],
      ...feishuProblem || server.settings.sources.feishu?.enabled === false ? [] : [{ kind: 'source-error' as const, source: { id: 'feishu',
        title: { zh: '飞书', en: 'Feishu' },
        health: { name: 'feishu', state: 'error' as const, detail: 'socket closed' } } }],
      ...server.threads.filter(thread => thread.evaluating && thread.evaluating.deadline < new Date().toISOString())
        .map(thread => ({ kind: 'eval-overdue' as const, thread })),
      { kind: 'eval-unavailable' as const, decisionId: 'u1', thread: threadSummary(), reason: [{ code: 'timeout' }], triggerId: 'e3' },
      ...server.settings.paused ? [{ kind: 'executor-paused' as const }] : [],
      // As on the host, every entry in error that is not a Source's own, a Policy sync, or the individually listed unavailable Evals is a runtime-error.
      ...Object.entries(server.health).filter(([name, item]) => item.state === 'error' && !KINDS.some(kind => kind.health.includes(name))
        && !name.startsWith('sync:') && name !== 'evals')
        .map(([name, item]) => ({ kind: 'runtime-error' as const, name, detail: item.detail })),
      ...Object.values(server.settings.policy.sources).some(part => part.allowed.length) ? [] : [{ kind: 'no-allowed' as const }],
      ...server.failing.map(outgoing => ({ kind: 'outgoing' as const, outgoing }))],
    person: server.person, executor: { running: 2, queued: 0, maxWorkers: server.settings.executor.maxWorkers, idle: 1 },
    flow: { received: 12, filtered: 2, triggers: 10, judged: 5, accepted: 1, evaluating: 0,
      dropped: server.dropped.filter(item => item.dropped.at >= dayAgo()).length },
    policyVersion: 'abcdef1234567890',
  }
}
export const acceptDecision = (): NonNullable<TicketPageView['decision']> => ({ id: 'd1', kind: 'accept', outcome: 'accept',
  reason: [{ code: 'explicitRouted' }], at: '2026-09-22T00:00:00Z', strength: 'explicit', ticketId: undefined,
  triggerIds: ['e1'], thread: 'feishu:oc_1:om_root', rules: [], preview: '@bot 修一下', ticketTitle: undefined })
const ticketDetail = (): TicketPageView => ({
  ...ticketSummary(), paused: false, decision: acceptDecision(), threads: [threadSummary()],
  mandate: { strength: 'explicit', policyVersion: 'abcdef1234567890', basis: { via: 'addressed', sender: 'Alice', addressed: 'mention' },
    actor: actor('feishu', MEMBER), scope: '修复登录页回归' },
  basis: { facts: [{ name: 'sender', value: 'Alice' }, { name: 'addressed', value: 'mention' }], legacy: false },
  environment: [{ key: 'DSH_SUPERAGENT_DIR', value: '/w/t1', description: { zh: '执行目录', en: 'Directory' }, owner: 'executor' },
    { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', value: '', description: { zh: '编号', en: 'Number' }, owner: 'github' }],
  channels: [{ source: 'feishu', url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1', label: { zh: '飞书消息',
    en: 'Feishu message' } },
    { source: 'github', url: 'https://github.com/acme/widgets/issues/42', label: { zh: 'GitHub #42', en: 'GitHub #42' } }],
  assignments: [{ id: 'a1', state: 'running', createdAt: '2026-09-22T00:00:00Z',
    startedAt: '2026-09-22T00:01:00Z',
    report: { state: 'progress', summary: 'working', at: '2026-09-22T00:02:00Z' } }],
  inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'e2', at: '2026-09-22T00:03:00Z', delivered: false,
    trigger: { id: 'e2', actor: actor('feishu', MEMBER), human: true, preview: '顺便改标题', thread: 'feishu:oc_1:om_root' } },
  { id: 'i2', kind: 'policy-changed', at: '2026-09-22T00:04:00Z', delivered: true, from: 'aaaaaaaaaaaaaaaa', to: 'bbbbbbbbbbbbbbbb' }],
})
function threadPage(key: string, { before, around }: { before?: string; around?: string }): ThreadPageView | undefined {
  if (key !== threadSummary().key) return undefined
  const base = { ...threadSummary(), tickets: [ticketSummary()], correlated: [{ key: 'github:42', title: 'PR 42' }], decisions: [],
    url: 'https://example.test/thread', context: [] }
  const decision = { id: 'd1', outcome: 'accept' as const, reason: [{ code: 'said', values: { text: 'x' } }], ticketId: 't1' }
  if (before === 'cursor-1' || around === 'e1') return { ...base, timeline: [trigger('e1', '2026-09-20T00:00:00Z',
    { disposition: { decision } })], earlier: null }
  return { ...base, earlier: 'cursor-1', timeline: [trigger('e3', '2026-09-23T00:00:00Z', { disposition: { fanout: ['t1'] } }),
    trigger('e4', '2026-09-23T00:01:00Z', { disposition: { filtered: { code: 'not_a_member' } } })] }
}
function initial(): PanelServer {
  const settings = SettingsSchema.parse({
    policy: { sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }], syncChat: 'oc_team' },
      github: { allowed: [{ id: 'alice' }] } },
      rules: [{ id: 'copy', name: '文案修改', enabled: true, instruction: '修正明确的文案错误' }] },
    sources: { feishu: { enabled: true, config: { cli: 'lark-bot', chats: [{ chatId: 'oc_team', listen: 'mentions' }],
      directMessages: true } },
      github: { enabled: true, config: { repository: 'acme/widgets', cli: 'gh-agent' } } },
    executor: { blockedCommands: ['gh-personal'] },
  })
  const ended = ticketSummary({ id: 't0', title: '旧工单', state: 'ended', actions: { retry: false, stop: false },
    ended: { at: '2026-09-21T00:00:00Z', by: 'human', reason: 'Human asked to stop', outcome: 'stopped' } }, { stage: 'ended' })
  const reply = { source: 'feishu', url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1', label: { zh: '飞书消息',
    en: 'Feishu message' } }
  const defaults = { revision: 0, previousRevision: null, savedAt: '', source: 'defaults' }
  return {
    health: {}, down: false, pending: 0, opened: [], requests: [], misuse: [], queued: new Set(), dropped: [], failing: [],
    setup: { machine: MACHINE, problem: null, feishuProblem: null, gitcodeProblem: null,
      accounts: { repository: 'acme/widgets', agent: 'agent-bot',
        github: { repository: 'acme/widgets', login: 'agent-bot' }, gitcode: null,
        feishu: { appId: 'cli_bot', brand: 'feishu', botId: 'ou_bot', name: 'Widgets Bot' } } },
    settings, revisions: { policy: 3, eval: 1, executor: 0 },
    prompts: { masterId: 'master', sections: TEAM_SECTIONS, skillName: SKILL_NAME.source, builtin: ['feishu', 'github'],
      skillPrefix: SKILL_PREFIX, revision: 0, current: { ...defaults, config: defaultPrompts() },
      defaults: defaultPrompts(), parts: Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) })),
      defaultChanged: [], revisions: [{ ...defaults, changed: [] }], sessions: [], notificationPending: false, next_offset: null },
    tickets: { open: [ticketSummary()], ended: [ended] }, ticketDetails: { t1: ticketDetail() },
    threads: [threadSummary()], threadPages: threadPage,
    person: [ticketSummary({ attention: { id: 'q1', question: '需要确认按钮颜色' }, note: { text: '需要确认按钮颜色', error: false }, reply },
      { stage: 'person', action: 'answer' }),
      ticketSummary({ id: 't4', title: '截图工具', actions: { retry: true, stop: true }, sessionId: 'worker-t4',
        summary: 'LlmError: no adapter registered for provider "provider-a"',
        note: { text: 'LlmError: no adapter registered for provider "provider-a"', error: true } }, { stage: 'person', action: 'failed' })],
    search: { items: [], threads: [] },
    history: { current: 3, policyVersion: 'abcdef1234567890', items: [
      { revision: 4, savedAt: '2026-09-23T00:00:00Z', source: 'panel', policyVersion: '9876543210fedcba', policyChanged: true, notified: [],
        block: 'source:feishu',
        changes: [{ code: 'sourceRowsAdded', source: 'feishu', field: 'chats', items: ['oc_team'] }] },
      { revision: 3, savedAt: '2026-09-22T00:00:00Z', source: 'panel', policyVersion: 'abcdef1234567890', policyChanged: true,
        notified: [{ id: 't1', title: '修复回归' }], block: 'policy',
        changes: [{ code: 'mode', from: 'off', to: 'observe' }, { code: 'sourceField', source: 'feishu', field: 'directMessages',
          from: true, to: false },
          { code: 'sourceRowsAdded', source: 'feishu', field: 'chats', items: ['oc_other', 'oc_new'] }] }] },
  }
}

/** A refusal response carrying the host's HTTP status code and JSON error body. Returned by route handlers when a request is rejected. */
class Refusal { constructor(readonly status: 400 | 404 | 409 | 500, readonly body: Record<string, unknown>) {} }
const refuse = (status: Refusal['status'], error: string, more: Record<string, unknown> = {}) => new Refusal(status, { error, ...more })
type Query<K extends keyof Api> = Api[K] extends { query?: infer Q } ? keyof NonNullable<Q> & string : never
type Body<K extends keyof Api> = 'body' extends keyof Api[K] ? Api[K]['body'] : undefined
interface Request<K extends keyof Api> { params: RouteParams<K>; query: Partial<Record<Query<K>, string>>; body: Body<K> }
type Answer<K extends keyof Api> = ApiResponse<K> | Refusal
type Route<K extends keyof Api> = { query?: readonly Query<K>[]; answer: (request: Request<K>) => Answer<K> | Promise<Answer<K>> }
  & (Api[K] extends { body: unknown } ? { body: true } : 'body' extends keyof Api[K] ? { body?: 'optional' } : { body?: never })
const page = <T>(items: T[]) => ({ items, total: items.length, next_offset: null })
const ticketOf = (id: string) =>
  [...server.tickets.open, ...server.person, ...server.tickets.ended].find(ticket => ticket.id === id) ?? server.ticketDetails[id]
const SourceSave = z.object({ enabled: z.boolean(), config: z.unknown() })

const communityFields = {
  communitySources: {
    service: { path: '.community-workflow/community-service-policy.yaml', sourceKind: 'builtin' },
    business: { path: '.community-workflow/community-business-policy.yaml', sourceKind: 'builtin' },
  },
  communityServiceYaml: 'version: 2\nkind: CommunityServicePolicy\n',
  communityBusinessYaml: 'version: 2\nkind: CommunityBusinessPolicy\n',
  communityPolicy: { path: '.community-workflow/community-policy.yaml', sourceKind: 'builtin' },
} as const

const ROUTES: { [K in keyof Api]: Route<K> } = {
  'GET state': { answer: stateView },
  'GET health': { answer: () => ({ ready: true, components: { runtime: 'ready' }, errors: {} }) },
  'GET overview': { answer: overviewView },
  'GET search': { query: ['q'], answer: async ({ query }) => {
    const q = query.q ?? ''
    await server.searching?.(q)
    return { tickets: [], threads: server.search.threads, items: server.search.items.filter(item => item.preview.includes(q)) }
  } },
  'GET sources': { answer: sourceStatuses },
  'GET settings': { answer: settingsView },
  'POST sources/:id/labels': { answer: () => {
    // Label refresh failures come from the bot CLI and are returned verbatim.
    if (server.joinError) return refuse(500, server.joinError)
    const added = Object.values(server.joining ?? {}); server.joined = { ...server.joined, ...server.joining }; server.joining = undefined
    return { added }
  } },
  'POST sources/:id/poke': {
    body: 'optional',
    answer: () => ({ accepted: true, coalesced: false, watchers: 1, corpusSyncTriggered: false }),
  },
  'GET threads': { query: ['filter', 'offset', 'limit'], answer: () => page(server.threads) },
  'GET threads/:key': { query: ['limit', 'before', 'around'], answer: ({ params, query }) => {
    const found = server.threadPages(params.key, query)
    if (!found) return refuse(404, 'Thread not found')
    // A Trigger sent to Eval again is queued and cannot be requeued.
    const queued = (item: TriggerRow) => ({ ...item, disposition: { ...item.disposition, queued: true }, actions: { requeue: false } })
    return { ...found, timeline: found.timeline.map(item => server.queued.has(item.id) ? queued(item) : item) }
  } },
  'POST threads/:key/unsubscribe': { answer: ({ params }) => {
    const removed = server.threads.length > 0
    server.threads = []
    return { removed, thread: params.key, context_delivery: 'injected' }
  } },
  'POST triggers/:id/requeue': { answer: ({ params }) => { server.queued.add(params.id); return { queued: true } } },
  'GET decisions': { query: ['kind', 'window', 'offset', 'limit'], answer: ({ query }) =>
    ({ items: query.kind === 'ignore' ? [] : [acceptDecision()], next_offset: null }) },
  'POST decisions/:id/dismiss': { answer: ({ params }) => params.id === 'u1' ? { dismissed: true } : refuse(404,
    'Unavailable Eval not found') },
  'GET tickets': { query: ['state', 'offset', 'limit'], answer: ({ query }) => page(server.tickets[query.state === 'ended' ? 'ended'
    : 'open']) },
  'GET tickets/:id': { answer: ({ params }) => server.ticketDetails[params.id] ?? refuse(404, 'Ticket not found') },
  'POST tickets/:id/retry': { answer: ({ params }) => {
    const ticket = ticketOf(params.id)
    if (!ticket) return refuse(404, 'Ticket not found')
    return ticket.actions.retry ? { retried: true } : refuse(400, 'Only an open ticket can be retried, and only when its worker last reported failed or blocked and no person has sent a message since, or when delivering an Input to its worker failed',
      { code: 'notRetryable', values: {} })
  } },
  'POST tickets/:id/stop': { answer: ({ params }) => {
    if (!ticketOf(params.id)) return refuse(404, 'Ticket not found')
    server.tickets.open = []; server.person = server.person.filter(ticket => ticket.id !== params.id)
    return { stopped: true }
  } },
  'POST executor/pause': { body: true, answer: ({ body }) => {
    server.settings = { ...server.settings, paused: body.paused }
    server.revisions.pause = (server.revisions.pause ?? 0) + 1
    return { paused: body.paused }
  } },
  'PUT settings/:block': { body: true, answer: ({ params: { block }, body }) => {
    const source = block.startsWith('source:') ? KINDS.find(kind => `source:${kind.kind}` === block) : undefined
    if (!['policy', 'eval', 'executor', 'review', 'issueCheck', 'guard', 'autoResponder', 'triageLabel', 'prCheck', 'ciDoctor', 'stale'].includes(block) && !source) return block.startsWith('source:') ? refuse(404, 'Source not found')
      : refuse(400, 'Invalid settings: block')
    if (body.revision !== (server.revisions[block] ?? 0)) return refuse(409, 'Settings changed. Reload before saving.')
    let restarting = false
    if (block === 'policy') server.settings = { ...server.settings, policy: PolicyConfigSchema.parse(body.value) }
    else if (block === 'executor') server.settings = { ...server.settings, executor: ExecutorConfigSchema.parse(body.value) }
    else if (block === 'eval') server.settings = { ...server.settings, eval: EvalConfigSchema.parse(body.value) }
    else if (block === 'review') server.settings = { ...server.settings, review: ReviewSettingsSchema.parse(body.value) }
    else if (block === 'issueCheck') server.settings = { ...server.settings, issueCheck: IssueCheckSettingsSchema.parse(body.value) }
    else if (block === 'guard') server.settings = { ...server.settings, guard: GuardSettingsSchema.parse(body.value) }
    else if (block === 'autoResponder') server.settings = { ...server.settings, autoResponder: AutoResponderSettingsSchema.parse(body.value) }
    else if (block === 'triageLabel') server.settings = { ...server.settings, triageLabel: TriageLabelSettingsSchema.parse(body.value) }
    else if (block === 'prCheck') server.settings = { ...server.settings, prCheck: PrCheckSettingsSchema.parse(body.value) }
    else if (block === 'ciDoctor') server.settings = { ...server.settings, ciDoctor: CiDoctorSettingsSchema.parse(body.value) }
    else if (block === 'stale') server.settings = { ...server.settings, stale: StaleSettingsSchema.parse(body.value) }
    else if (source) {
      const { enabled, config: value } = SourceSave.parse(body.value)
      const config = source.schema.parse(value)
      // As on the server, a changed CLI that fails its check refuses the save with the setup problem.
      if (config.cli === 'lark-broken') {
        const refused = new SetupError('feishuCliFailed', { output: 'lark-cli: app secret missing' })
        return refuse(400, refused.message, { setup: refused.problem })
      }
      restarting = (config.cli ?? '') !== (server.settings.sources[source.kind]?.config.cli ?? '')
      server.settings = { ...server.settings, sources: { ...server.settings.sources, [source.kind]: { enabled, config } } }
    }
    server.revisions[block] = (server.revisions[block] ?? 0) + 1
    return { restarting, revision: server.revisions[block] }
  } },
  'GET policy/history': { answer: () => server.history },
  'GET policy/access': { query: ['operator'], answer: () => ({
    principal: 'owner', owner: true, role: 'owner',
    capabilities: ['policy.read', 'policy.simulate', 'policy.edit.repo', 'policy.edit.org', 'policy.circuit.trip', 'policy.circuit.reset', 'policy.draft.resolve', 'policy.takeover'],
    matchedSources: ['local-owner'],
  }) },
  'GET policy/effective': { query: ['operator'], answer: () => ({
    repoKey: 'owner/repo', revision: 1, sourceMode: 'hybrid', gate3Enforced: false,
    snapshot: { snapshotId: 'snap_test', repoKey: 'owner/repo', targetBranch: 'main', baselineCommitSha: 'panel:test', sourceMode: 'hybrid', compiledAt: '2026-12-08T00:00:00Z', domains: { admission: 'adm_1', orchestration: 'orc_1', verification: 'ver_1', egress: 'egr_1' } },
    provenance: { 'service.ingress.guard.burst_limit_per_10m': 'l-repo-yaml' },
    fieldComparisons: [
      { field: 'service.ingress.guard.burst_limit_per_10m', module: 'guard', effective: 10, override: 10, inherited: 10, origin: 'l-repo-yaml', clamped: false },
    ],
    procedures: [
      {
        id: 'sop.issue.intake', domain: 'business', trigger: 'issue.opened', name: 'Issue 接入、核验与分级响应规程',
        summary: '新 Issue 进入社区后依次执行防刷准入、去重、规范检查、验证与自动答疑。',
        enabled: true, requiredEvidence: ['issue_body'], escalationTarget: 'maintainer',
        steps: [{ id: 'issue.step.guard', order: 1, stage: 'intake', name: '入口风控与防刷准入', description: '10 分钟限流', module: 'guard', status: 'active', origin: 'l-repo-yaml', onFailure: 'quarantine' }],
      },
    ],
    access: {
      principal: 'owner', owner: true, role: 'owner',
      capabilities: ['policy.read', 'policy.simulate', 'policy.edit.repo', 'policy.edit.org', 'policy.circuit.trip', 'policy.circuit.reset', 'policy.draft.resolve', 'policy.takeover'],
      matchedSources: ['local-owner'],
    },
    service: { rbac: { admins: [], maintainers: [], trustedBots: [], ownersFiles: ['OWNERS'], strictCaseId: true, permissions: {} as never }, ingress: {} as never, egress: {} as never },
    business: {} as never,
    effectiveYaml: 'version: 2\nkind: RepoPolicy\n', communityYaml: 'version: 2\nkind: CommunityPolicy\n',
    ...communityFields,
    repoPolicy: { sourceKind: 'git', path: '.community-workflow/policy.yaml', found: true, branch: 'main', commitSha: 'panel:test', syncedAt: '2026-12-08T00:00:00Z', rawYaml: 'version: 2\nkind: RepoPolicy\n' },
    orgBaseline: { communityName: 'default-community', allowedRosterRepos: ['cann/community'], lockedFloors: { floorPlugins: ['intake-guard'], enforceGuardEnabled: true, lockedAdmins: [] } },
    warnings: [], activeCircuits: [], pendingDraftCount: 0,
  }) },
  'PUT policy/source-mode': { body: true, answer: () => ({
    repoKey: 'owner/repo', revision: 2, sourceMode: 'hybrid', gate3Enforced: false,
    snapshot: { snapshotId: 'snap_test', repoKey: 'owner/repo', targetBranch: 'main', baselineCommitSha: 'panel:test', sourceMode: 'hybrid', compiledAt: '2026-12-08T00:00:00Z', domains: { admission: 'adm_1', orchestration: 'orc_1', verification: 'ver_1', egress: 'egr_1' } },
    provenance: {},
    fieldComparisons: [],
    procedures: [],
    access: {
      principal: 'owner', owner: true, role: 'owner',
      capabilities: ['policy.read', 'policy.simulate', 'policy.edit.repo', 'policy.edit.org', 'policy.circuit.trip', 'policy.circuit.reset', 'policy.draft.resolve', 'policy.takeover'],
      matchedSources: ['local-owner'],
    },
    service: { rbac: { admins: [], maintainers: [], trustedBots: [], ownersFiles: ['OWNERS'], strictCaseId: true, permissions: {} as never }, ingress: {} as never, egress: {} as never },
    business: {} as never,
    effectiveYaml: 'version: 2\nkind: RepoPolicy\n', communityYaml: 'version: 2\nkind: CommunityPolicy\n',
    ...communityFields,
    repoPolicy: { sourceKind: 'git', path: '.community-workflow/policy.yaml', found: true, branch: 'main', commitSha: 'panel:test', syncedAt: '2026-12-08T00:00:00Z', rawYaml: 'version: 2\nkind: RepoPolicy\n' },
    orgBaseline: { communityName: 'default-community', allowedRosterRepos: ['cann/community'], lockedFloors: { floorPlugins: ['intake-guard'], enforceGuardEnabled: true, lockedAdmins: [] } },
    warnings: [], activeCircuits: [], pendingDraftCount: 0,
  }) },
  'POST policy/validate': { body: true, answer: () => ({ valid: true, errors: [], warnings: [] }) },
  'PUT policy/community-source': { body: true, answer: ({ body }) => ({ ok: true, source: { ...body, sourceKind: 'builtin' } }) },
  'POST policy/pull-community': { body: 'optional', answer: () => ({ ok: true }) },
  'PUT policy/repo-path': { body: true, answer: ({ body }) => {
    const effective = ROUTES['GET policy/effective'].answer({ params: {} as never, query: {}, body: undefined as never }) as ApiResponse<'GET policy/effective'>
    return body.policyPath === 'missing.yaml'
      ? { ok: false, error: 'file missing', effective: { ...effective, revision: 87 } }
      : { ok: true, effective }
  } },
  'POST policy/import-repo-yaml': { body: true, answer: () => ({ ok: true, revision: 2 }) },
  'POST policy/apply-yaml': { body: true, answer: () => ({ ok: true, revision: 2 }) },
  'POST policy/apply-patch': { body: true, answer: () => ({ ok: true, revision: 2 }) },
  'PUT policy/community': { body: true, answer: () => ({ ok: true, currentRevision: 2, propagatedProjects: ['default'] }) },
  'POST policy/refresh': { body: 'optional', answer: () => ({
    usedFallback: false, changed: false, changedDomains: [],
    effective: {
      repoKey: 'owner/repo', revision: 1, sourceMode: 'hybrid', gate3Enforced: false,
      snapshot: { snapshotId: 'snap_test', repoKey: 'owner/repo', targetBranch: 'main', baselineCommitSha: 'panel:test', sourceMode: 'hybrid', compiledAt: '2026-12-08T00:00:00Z', domains: { admission: 'adm_1', orchestration: 'orc_1', verification: 'ver_1', egress: 'egr_1' } },
      provenance: {},
      fieldComparisons: [],
      procedures: [],
      access: {
        principal: 'owner', owner: true, role: 'owner',
        capabilities: ['policy.read', 'policy.simulate', 'policy.edit.repo', 'policy.edit.org', 'policy.circuit.trip', 'policy.circuit.reset', 'policy.draft.resolve', 'policy.takeover'],
        matchedSources: ['local-owner'],
      },
      service: { rbac: { admins: [], maintainers: [], trustedBots: [], ownersFiles: ['OWNERS'], strictCaseId: true, permissions: {} as never }, ingress: {} as never, egress: {} as never },
      business: {} as never,
      effectiveYaml: 'version: 2\nkind: RepoPolicy\n', communityYaml: 'version: 2\nkind: CommunityPolicy\n',
      ...communityFields,
      repoPolicy: { sourceKind: 'git', path: '.community-workflow/policy.yaml', found: true, branch: 'main', commitSha: 'panel:test', syncedAt: '2026-12-08T00:00:00Z', rawYaml: 'version: 2\nkind: RepoPolicy\n' },
      orgBaseline: { communityName: 'default-community', allowedRosterRepos: ['cann/community'], lockedFloors: { floorPlugins: ['intake-guard'], enforceGuardEnabled: true, lockedAdmins: [] } },
      warnings: [], activeCircuits: [], pendingDraftCount: 0,
    },
  }) },
  'POST policy/refresh-all': { answer: () => ({ items: [{ id: 'default', repoKey: 'owner/repo', found: true, changed: false, usedFallback: false }] }) },
  'POST policy/sync-settings': { answer: () => ({ ok: true, effective: ROUTES['GET policy/effective'].answer({ params: {} as never, query: {}, body: undefined as never }) as ApiResponse<'GET policy/effective'> }) },
  'POST policy/simulate-rbac': { body: true, answer: () => ({
    allowed: true, role: 'maintainer', requiredRoles: ['maintainer', 'admin'], reasonCode: 'AUTHORIZED_MAINTAINER',
    actorResolution: { login: 'alice', role: 'maintainer', isTrustedBot: false, isAdmin: false, isMaintainer: true, isCommitter: false, isSigMaintainer: false, isSigCommitter: false, isPathOwner: true, isCandidateCommitter: false, isTrustedContributor: false, matchedModules: [], matchedSources: [], trace: { snapshotId: 'snap_test', evaluatedDomainHash: 'srbac_1', baselineCommitSha: 'panel:test', gate: 'G_RBAC', circuitTripped: false, reasonCode: 'ROLE_MAINTAINER' } },
    trace: { snapshotId: 'snap_test', evaluatedDomainHash: 'srbac_1', baselineCommitSha: 'panel:test', gate: 'G_RBAC', circuitTripped: false, reasonCode: 'AUTHORIZED_MAINTAINER' },
  }) },
  'POST policy/decide': { body: true, answer: () => ({
    verdict: 'allow_auto', allowed: true, reasonCode: 'EGRESS_AUTO_ALLOWED',
    summary: '策略决策通过：允许按「Issue 接入、核验与分级响应规程」自动执行并外发。',
    effectiveRole: 'maintainer', effectiveEgressMode: 'auto',
    gateChain: [
      { gate: 'G1_INGRESS', passed: true, reasonCode: 'INGRESS_ADMITTED', summary: '入口风控放行' },
      { gate: 'G3_EGRESS', passed: true, reasonCode: 'EGRESS_AUTO_ALLOWED', summary: '自动模式放行' },
    ],
    snapshotId: 'snap_test', evaluatedAt: '2026-12-08T00:00:00Z',
  }) },
  'GET policy/circuits': { answer: () => ({ items: [] }) },
  'POST policy/circuits/trip': { body: true, answer: () => ({ circuit: { targetKey: 'scenario:issue_auto_response', cappedMode: 'shadow', trippedBy: 'human_emergency', reason: 'test', trippedAt: '2026-12-08T00:00:00Z', cooldownUntil: '2026-12-09T00:00:00Z' } }) },
  'POST policy/circuits/reset': { body: true, answer: () => ({ ok: true }) },
  'GET policy/drafts': { query: ['status', 'limit'], answer: () => ({ items: [] }) },
  'POST policy/drafts/:id/resolve': { body: true, answer: () => ({ ok: true }) },
  'GET policy/audit': { query: ['limit'], answer: () => ({
    featureFlags: server.flags ?? DEFAULT_GOVERNANCE_FEATURE_FLAGS,
    canEditFeatureFlags: server.canEditFeatureFlags ?? false,
    adoptionEdges: [],
    verificationEvidence: [],
    criterionCandidates: [],
    retroactiveDiffs: [],
    snapshots: [],
    drafts: [],
    shadows: [],
    intercepts: [],
    traces: [],
    activeLeases: [],
    decisions: [{
      id: 'dec_sample_1',
      repoKey: 'owner/repo',
      source: 'runtime',
      trigger: 'issue.opened',
      actorLogin: 'dev-bob',
      verdict: 'allow_auto',
      allowed: true,
      reasonCode: 'EGRESS_AUTO_ALLOWED',
      summary: '策略决策通过：允许自动执行并外发。',
      effectiveRole: 'developer',
      effectiveEgressMode: 'auto',
      gateChain: [
        { gate: 'G1_INGRESS', passed: true, reasonCode: 'INGRESS_ADMITTED', summary: '入口风控放行' },
        { gate: 'G3_EGRESS', passed: true, reasonCode: 'EGRESS_AUTO_ALLOWED', summary: '自动模式放行' },
      ],
      snapshotId: 'snap_test',
      recordedAt: '2026-12-08T10:00:00.000Z',
    }],
    decisionStats: {
      total: 1,
      runtimeTotal: 1,
      simulationTotal: 0,
      byVerdict: { allow_auto: 1, hold_draft: 0, record_shadow: 0, quarantine: 0, deny: 0 },
      byBlockingGate: {},
      lastDecisionAt: '2026-12-08T10:00:00.000Z',
    },
    registeredSlotPlugins: [],
    ingress: { preemptQueued: 0, committedQueued: 0, publicEvalQueued: 0, committedFull: false, publicEvalQuotaExhausted: false, logOnlyCount: 0 },
  }) },
  'GET policy/feature-flags': { answer: () => ({ flags: server.flags ?? DEFAULT_GOVERNANCE_FEATURE_FLAGS }) },
  'POST policy/feature-flags': { body: true, answer: ({ body }) => {
    server.flags = { ...DEFAULT_GOVERNANCE_FEATURE_FLAGS, ...server.flags, ...body }
    return { flags: server.flags }
  } },
  'GET policy/criteria': { query: ['repoKey', 'status', 'limit'], answer: () => server.criteria ?? { items: [], reviewableIds: [] } },
  'POST policy/criteria/propose': { body: true, answer: () => ({ candidate: { candidateId: 'cand_1', repoKey: 'owner/repo', subStoreId: 'criterion.code_review_rule', slotId: 'pr.code-review', sourcePlugin: 'review', scopePaths: [], summary: 'sample', payload: {}, status: 'pending', createdAt: '2026-12-14T00:00:00Z' } }) },
  'POST policy/criteria/:id/confirm': { body: true, answer: ({ params }) => decideCriterion(params.id) },
  'POST policy/criteria/:id/reject': { body: true, answer: ({ params }) => decideCriterion(params.id) },
  'GET policy/evidence': { query: ['repoKey', 'subStoreId', 'targetKind', 'targetNumber', 'commitSha', 'limit'], answer: () => ({ items: [] }) },
  'POST policy/evidence/npu-receipt': { body: true, answer: () => ({ ok: true as const, evidence: { evidenceId: 'evd_1', repoKey: 'owner/repo', subStoreId: 'evidence.npu_hardware_receipt' as const, slotId: 'pr.ci-orchestrator' as const, targetKind: 'pr' as const, targetNumber: 1, commitSha: 'abcdef1234567', pluginId: 'ci-npu-runner', summary: 'passed', payload: { passed: true }, recordedAt: '2026-12-14T00:00:00Z' } }) },
  'GET policy/delivery-feedback': { query: ['repoKey', 'consumerId', 'onlyUnacked', 'limit'], answer: () => ({ consumerId: 'default-profile-consumer', unackedCount: 0, items: [] }) },
  'POST policy/delivery-feedback/ack': { body: true, answer: () => ({ ok: true as const, consumerId: 'default-profile-consumer', ackedCount: 1 }) },
  'POST policy/takeover': { body: true, answer: () => ({ session: { ticketId: 't1', repoKey: 'owner/repo', operatorLogin: 'alice', phase: 'handed_over', startedAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z' } }) },
  'POST policy-sync/:id': { answer: ({ params }) => ({ policy: server.settings.policy.sources[params.id] }) },
  'POST setup/check': { answer: () => ({ restarting: true }) },
  'GET models': { answer: () => ({ default: { provider: 'host', model: 'default' }, routableProviders: [], failures: [],
    groups: [{ id: 'worker-provider', name: 'Worker provider', models: [{ id: 'worker-model', name: 'Worker model',
      reasoning: { efforts: [{ id: 'high', name: 'High' }] } }] }] }) },
  'GET dedup/corpus': { answer: () => ({ items: [] }) },
  'GET corpus/items': { query: ['limit', 'includeClosed', 'source'], answer: () => ({ repository: 'acme/demo', source: 'gitcode', fetchedAt: '2026-12-06T00:00:00.000Z', items: [] }) },
  'POST dedup/corpus/sync': { answer: () => ({ items: [] }) },
  'POST dedup/corpus/reindex': { answer: () => ({ items: [] }) },
  'GET community/insights': { query: ['days'], answer: () => ({
    generatedAt: '2026-12-06T00:00:00.000Z', windowDays: 7,
    summary: { indexedItems: 0, openIssues: 0, openPulls: 0, recentItems: 0, totalEvents: 0, blockedEvents: 0, savedDownstreamRuns: 0, dedupReopenRate: 0 },
    byPlugin: [], hotPaths: [], profiles: [], repositories: [], weeklyHighlights: [],
  }) },
  'POST community/stale/sweep': { answer: () => ({ scanned: 0, warned: 0, closed: 0 }) },
  'GET community/projects': { answer: () => ({ items: [] }) },
  'POST community/projects': { body: true, answer: () => ({ id: 'p1', name: 'P1', enabled: true, running: true, configured: false, health: 'ready', githubRepo: null, gitcodeRepo: null, activeWorkers: 0, indexedItems: 0, openIssues: 0, openPulls: 0, policy: { sourceMode: 'hybrid', revision: 1, snapshotId: 'snap_test', activeCircuits: 0, pendingDrafts: 0, repoPolicyFound: true }, createdAt: '2026-12-06T00:00:00Z' }) },
  'PATCH community/projects/:id': { body: true, answer: () => ({ id: 'p1', name: 'P1', enabled: true, running: true, configured: false, health: 'ready', githubRepo: null, gitcodeRepo: null, activeWorkers: 0, indexedItems: 0, openIssues: 0, openPulls: 0, policy: { sourceMode: 'hybrid', revision: 1, snapshotId: 'snap_test', activeCircuits: 0, pendingDrafts: 0, repoPolicyFound: true }, createdAt: '2026-12-06T00:00:00Z' }) },
  'DELETE community/projects/:id': { answer: () => ({ removed: true }) },
  'GET community/overview': { query: ['days'], answer: () => ({ generatedAt: '2026-12-06T00:00:00Z', windowDays: 7, totals: { projects: 1, runningProjects: 1, indexedItems: 0, openIssues: 0, openPulls: 0, totalEvents: 0, blockedEvents: 0, savedDownstreamRuns: 0 }, projects: [], weeklyHighlights: [] }) },
  'GET prompts': { query: ['revision', 'offset'], answer: () => server.prompts },
  'PUT prompts': { body: true, answer: ({ body }) => {
    const { revision } = server.prompts
    if (body.baseRevision !== revision) return refuse(409,
      `Prompt version changed to ${revision}; compare the latest version before saving`)
    // As the host does: a template keeps its placeholders, and no overrides are stored as none.
    const { overrides = {}, ...config } = body.config as PromptsView['current']['config']
    for (const [part, override] of Object.entries(overrides)) {
      if (!builtInPart(part)) return refuse(400, 'refused', { code: 'unknownPromptPart', values: { part } })
      const missing = (builtInPart(part)?.placeholders ?? []).filter(placeholder => !override.text.includes(placeholder))
      if (missing.length) return refuse(400, 'refused', { code: 'promptPlaceholders', values: { part, placeholders: missing.join(', ') } })
    }
    server.prompts.revision++
    server.prompts.current = promptVersion(server.prompts.revision, Object.keys(overrides).length ? { ...config, overrides } : config)
    return { revision: server.prompts.revision, context_delivery: 'injected' }
  } },
  'POST prompts/preview': { body: true, answer: ({ body }) => {
    const skills = [...server.setup.accounts?.feishu ? ['feishu'] : [], 'github', ...Object.keys(body.skills)].map(name => [name,
      composeSkill(body, name)])
    // The generated parts from their templates, without variables or rules.
    const environment = environmentSection(body, []), policy = policySection(SettingsSchema.parse({ policy: { rules: [] } }), body)
    return { parts: { orchestrator: promptParts(body, 'orchestrator', environment, policy), worker: promptParts(body, 'worker', environment) },
      skills: Object.fromEntries(skills),
      orchestrator: composePrompt(body, 'orchestrator'), worker: composePrompt(body, 'worker'), scope: '' }
  } },
}

function decideCriterion(id: string) {
  const queue = server.criteria
  if (!queue?.reviewableIds.includes(id)) return { ok: false }
  server.criteria = { ...queue, items: queue.items.filter(item => item.candidateId !== id), reviewableIds: queue.reviewableIds.filter(key => key !== id) }
  return { ok: true }
}

function match(method: string, segments: string[]) {
  for (const key of Object.keys(ROUTES) as (keyof Api)[]) {
    const [verb, path] = key.split(' ') as [string, string]
    const pattern = path.split('/')
    if (verb !== method || pattern.length !== segments.length || !pattern.every((part, index) => part.startsWith(':')
      || part === segments[index])) continue
    return { key, params: Object.fromEntries(pattern.flatMap((part, index) => part.startsWith(':') ? [[part.slice(1),
      decodeURIComponent(segments[index]!)]] : [])) }
  }
  return undefined
}
async function run<K extends keyof Api>(key: K, params: Record<string, string>, query: URLSearchParams, body: unknown): Promise<Answer<K>> {
  const route: Route<K> = ROUTES[key]
  const read: readonly string[] = route.query ?? []
  for (const name of query.keys()) if (!read.includes(name)) server.misuse.push(`${key} with the query parameter ${name}`)
  if (route.body !== 'optional' && (body !== undefined) !== !!route.body) server.misuse.push(`${key} ${body === undefined ? 'without' : 'with'} a body`)
  const values: Partial<Record<Query<K>, string>> = {}
  for (const name of route.query ?? []) { const value = query.get(name); if (value !== null) values[name] = value }
  return route.answer({ params: params as RouteParams<K>, query: values, body: body as Body<K> })
}
/**
 * Response wrapper that increments `server.pending` when constructed and decrements it when `.text()` is consumed.
 * Requests held back by `server.searching` are not constructed until `searching` resolves, so they do not count as pending early.
 */
class Reply extends Response {
  constructor(value: unknown, status: number) { super(JSON.stringify(value), { status,
    headers: { 'content-type': 'application/json' } }); server.pending++ }
  override async text() { server.pending--; return super.text() }
}

export function usePanelServer(cleanup: () => void) {
  beforeEach(() => {
    sessionStorage.clear()
    server = initial()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      if (server.down) return new Response(null, { status: 404 })
      const address = new URL(url, 'http://127.0.0.1:3082')
      const path = address.pathname.replace('/orchestrator/api/', '')
      const method = init?.method ?? 'GET'
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined
      server.requests.push({ path: decodeURIComponent(`${path}${address.search}`), method, ...body === undefined ? {} : { body } })
      const route = match(method, path.split('/'))
      if (!route) return new Reply({ error: 'Unknown operation' }, 404)
      const answer = await run(route.key, route.params, address.searchParams, body)
      return answer instanceof Refusal ? new Reply(answer.body, answer.status) : new Reply(answer, 200)
    }))
  })
  afterEach(() => {
    try { expect(server.misuse).toEqual([]) }
    finally { cleanup(); vi.unstubAllGlobals() }
  })
}

type Ops = Parameters<ConfigForm<Record<string, unknown>>['mutate']>[0]
/** Fake DSH host configuration form that records mutations and optionally applies them to its snapshot. */
export function fakeForm(writable = true, accept = true) {
  const listeners = new Set<() => void>()
  let snapshot: ConfigFormSnapshot<Record<string, unknown>> = { status: 'ready', value: { ...MACHINE }, base: undefined, user: undefined,
    revision: 1, writable,
    mode: 'host' }
  const notify = () => { for (const listener of listeners) listener() }
  const mutations: { ops: Ops; revision: number | undefined }[] = []
  const form: ConfigForm<Record<string, unknown>> = {
    getSnapshot: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    mutate: async (ops, revision) => {
      mutations.push({ ops, revision })
      if (!accept || revision !== snapshot.revision) return false
      const value = { ...snapshot.value }
      for (const op of ops) { if (op.op === 'set') value[op.path[0]!] = op.value; else delete value[op.path[0]!] }
      snapshot = { ...snapshot, value, revision: snapshot.revision! + 1 }
      notify()
      return true
    },
    set: async () => false, unset: async () => false,
  }
  const publish = (patch: Partial<ConfigFormSnapshot<Record<string, unknown>>>) => { snapshot = { ...snapshot, ...patch }; notify() }
  return { form, mutations, publish }
}
