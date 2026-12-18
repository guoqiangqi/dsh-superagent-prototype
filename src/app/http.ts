import { DEFAULT_GOVERNANCE_FEATURE_FLAGS, type GovernanceFeatureFlags } from './governance-feature-flags.ts'
/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type RouteParams } from './api.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import {
  exportPolicyYaml, isSafeRepoPolicyPath, SHARED_ASSET_SUB_STORE_REGISTRY, WORKFLOW_PLUGIN_SLOT_REGISTRY, type SharedAssetSubStoreId, type WorkflowPluginSlotId,
  POLICY_ACTIONS, SCENARIO_IDS, type CircuitCappedMode, type CircuitTargetKey, type DraftQueueRecord, type PolicyPanelCapability, type PolicySourceMode } from '@community-workflows/policy-engine'
import type { CommunityDispatch } from './community-dispatch.ts'
import { CommunityLocation, type CommunityManager } from './community-manager.ts'
import type { DedupDispatch } from './dedup-dispatch.ts'
import type { PolicyEngineBridge } from './policy-engine-bridge.ts'
import { canReviewCriterionCandidate, isCriterionProposal, type PersistedCriterionCandidateRecord } from './policy-state-store.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { UserError, type EngineForPeople, type Ticket } from '../core/index.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import { KV } from '../kv.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'

export interface HttpHost {
  readonly store: Store
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: Pick<DshExecutor, 'activeCount'>
  readonly dedup?: Pick<DedupDispatch, 'corpusStatus' | 'syncNow' | 'reindex'>
  readonly community?: Pick<CommunityDispatch, 'insights' | 'sweepStale'>
  readonly policyEngine?: PolicyEngineBridge
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  readonly gitcodeProblem?: SetupProblem | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  requestPass(): void
  models(): Promise<ModelCatalog>
  listRecentCorpusItems?(opts?: { limit?: number; includeClosed?: boolean; source?: 'gitcode' | 'github' }): ApiResponse<'GET corpus/items'>
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 403 | 404 | 409, message: string) { super(message) } }
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  if (!size && req.url?.split('?')[0] === '/orchestrator/api/policy/pull-community') return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  const host = req.headers.host
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  return req.headers['x-orchestrator-request'] === '1' && (req.headers.origin === undefined || req.headers.origin === `http://${host}`)
}
async function readRawBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Buffer> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}
function safeSecretEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length === 0 || a.length !== b.length) return false
  return timingSafeEqual(a, b)
}
async function handleGitcodeWebhook(req: IncomingMessage, res: ServerResponse, host: HttpHost): Promise<void> {
  if ((req.method ?? 'GET') !== 'POST') { json(res, 404, { error: 'POST required' }); return }
  const rawBody = await readRawBody(req)
  await host.ready
  const secretRaw = host.store.settings().sources.gitcode?.config?.webhookSecret
  const secret = typeof secretRaw === 'string' ? secretRaw.trim() : ''
  if (!secret) { json(res, 403, { error: 'GitCode webhookSecret is not configured' }); return }

  const tokenHeader = typeof req.headers['x-gitcode-token'] === 'string'
    ? req.headers['x-gitcode-token']
    : typeof req.headers['x-gitlab-token'] === 'string'
      ? req.headers['x-gitlab-token']
      : undefined
  const sigHeader = typeof req.headers['x-gitcode-signature-256'] === 'string'
    ? req.headers['x-gitcode-signature-256']
    : typeof req.headers['x-hub-signature-256'] === 'string'
      ? req.headers['x-hub-signature-256']
      : undefined

  let verified = false
  if (tokenHeader && safeSecretEquals(secret, tokenHeader)) {
    verified = true
  } else if (sigHeader) {
    const expectedHmac = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`
    if (safeSecretEquals(expectedHmac, sigHeader.trim())) verified = true
  }
  if (!verified) { json(res, 403, { error: 'Invalid GitCode webhook token or signature' }); return }

  const poked = typeof host.sources.poke === 'function'
    ? host.sources.poke('gitcode', { reason: 'webhook' })
    : { accepted: false, coalesced: false, watchers: 0 }
  const triggerCorpus = poked.accepted && Boolean(host.dedup)
  if (triggerCorpus) {
    void Promise.resolve(host.dedup!.syncNow()).catch(() => { /* background sync logs errors */ })
  }
  json(res, 200, { ok: true, ...poked, corpusSyncTriggered: triggerCorpus })
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null, feishuProblem: runtime.feishuProblem ?? null,
    gitcodeProblem: runtime.gitcodeProblem ?? null,
    accounts: resolved ? {
      repository: resolved.githubRepository ?? resolved.repository,
      agent: resolved.github?.login ?? resolved.gitcode?.login ?? '',
      github: resolved.github ? { repository: resolved.githubRepository ?? resolved.repository, login: resolved.github.login } : null,
      gitcode: resolved.gitcode ? { repository: resolved.gitcode.repository, login: resolved.gitcode.login, host: resolved.gitcode.host } : null,
      feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null,
    } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  const gc = settings.sources.gitcode
  const health = { ...runtime.health }
  const watch = health.gitcode?.values
  // Do not advertise a previous activation's successful poll after a settings change.
  if (watch?.issuesPolledAt && (!gc?.enabled || !gc.config.observeIssues || !gc.config.twinMode
    || gc.config.repository !== watch.repository || runtime.store.get(KV.gitcode.stream('issues'))?.started.issues !== watch.issueStartedAt)) {
    health.gitcode = { ...health.gitcode!, values: {} }
  }
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    masterId: runtime.masterId, paused: settings.paused, health }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links() })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem, gitcodeProblem: runtime.gitcodeProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  return { ...detail, environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

interface Input<K extends keyof Api> {
  params: RouteParams<K>
  query: Record<string, string>
  body: (maxBytes?: number) => Promise<unknown>
  operator?: string
  rawBody?: () => Promise<Buffer>
  headers?: IncomingMessage['headers']
}
type CommunityOnlyRoute = 'GET community/projects' | 'POST community/projects' | 'PATCH community/projects/:id' | 'DELETE community/projects/:id' | 'GET community/overview'
type RepoRoute = Exclude<keyof Api, CommunityOnlyRoute>
type Routes = { [K in RepoRoute]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([
  z.enum(['policy', 'eval', 'executor', 'review', 'issueCheck', 'dedup', 'guard', 'autoResponder', 'triageLabel', 'prCheck', 'ciDoctor', 'stale']),
  SourceBlock,
])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })

// The 3082 panel is a single-user, loopback-only admin surface. Neither its editable display
// name nor x-dsh-operator authenticates anyone. Only a host-provisioned identity can review.
function panelIdentity(operator?: string): string | undefined {
  const login = process.env.COMMUNITY_PANEL_OPERATOR_LOGIN?.trim() || undefined
  if (operator && operator !== login) throw new RouteError(403, '请求身份与本机运维台绑定的账号不符')
  return login
}

// Resolve once at both panel entry points, before a header, query or editable field can
// impersonate a different operator. An unbound local panel retains its legacy owner mode.
function panelRequest(req: IncomingMessage, query: Record<string, string>) {
  const raw = req.headers['x-dsh-operator']
  const header = typeof raw === 'string' ? raw.trim() || undefined : undefined
  const bound = panelIdentity()
  if (bound && (bound === 'owner' || (header && header !== bound) || (query.operator && query.operator !== bound))) {
    throw new RouteError(403, '请求身份与本机运维台绑定的账号不符，owner 为本机保留身份')
  }
  return {
    operator: bound ?? header,
    bound,
    body: async (maxBytes?: number) => {
      const value = await readBody(req, maxBytes)
      if (bound && value && typeof value === 'object' && 'operatorLogin' in value
        && (typeof value.operatorLogin !== 'string' || value.operatorLogin.trim() !== bound)) {
        throw new RouteError(403, '不能代其他账号执行运维操作')
      }
      return value
    },
  }
}

function canManageFlags(engine: PolicyEngineBridge, login?: string): boolean {
  // A project-wide flag applies to every bound repository, not just the one being inspected.
  const repos = engine.activeRepoKeys()
  return repos.length > 0 && repos.every(repo => engine.checkPanelAccess('policy.edit.repo', login, repo).allowed)
}

function boundRepo(engine: PolicyEngineBridge, repoKey: string): string {
  const bound = engine.activeRepoKeys().find(key => key.toLowerCase() === repoKey.toLowerCase())
  if (!bound) throw new RouteError(403, '目标仓库未绑定至当前项目')
  return bound
}

function mayReview(engine: PolicyEngineBridge, row: PersistedCriterionCandidateRecord, login?: string): boolean {
  return !!login && canReviewCriterionCandidate(engine.getCompiled(boundRepo(engine, row.repoKey)), row, login)
}

const CriterionReview = z.object({
  repoKey: z.string().trim().min(1).max(200).optional(),
  operatorLogin: z.string().trim().min(1).max(120).optional(),
}).strict()

async function reviewCriterion(engine: PolicyEngineBridge | undefined,
  { params, body, operator }: Input<'POST policy/criteria/:id/confirm'> | Input<'POST policy/criteria/:id/reject'>,
  action: 'confirm' | 'reject',
) {
  if (!engine) throw new RouteError(404, 'Policy engine is not mounted')
  const actor = panelIdentity(operator)
  if (!actor) throw new RouteError(403, '请先在本机运维台绑定有审批权限的维护者账号')
  const req = CriterionReview.parse(await body())
  if (req.operatorLogin && req.operatorLogin !== actor) throw new RouteError(403, '不能代其他账号审批判据')
  const row = engine.getCriterionCandidate(params.id)
  if (!row || (req.repoKey && row.repoKey !== req.repoKey.toLowerCase())) throw new RouteError(404, '当前仓库没有此候选判据')
  if (row.status !== 'pending') throw new RouteError(409, '候选判据已处理，请刷新列表')
  const authorized = mayReview(engine, row, actor)
  if (!authorized) throw new RouteError(403, '仅所属仓库及目录范围内的 Maintainer 或 Committer 可审批判据')
  if (action === 'reject') {
    if (!engine.rejectCriterionCandidate(row.candidateId, actor, undefined, row.repoKey)) throw new RouteError(409, '候选判据已处理')
    return { ok: true }
  }
  const candidate = engine.confirmCriterionCandidate({
    repoKey: row.repoKey, candidateId: row.candidateId, confirmedBy: actor, confirmedByMaintainer: authorized,
  })
  if (!candidate) throw new RouteError(409, '候选判据已处理')
  return { ok: true, candidate }
}

type CommunityRoutes = Partial<Pick<CommunityManager, 'broadcastCommunityPolicyYaml' | 'refreshAllBaselines' | 'saveCommunitySource' | 'pullCommunity'>>

const Scope = z.enum(['combined', 'service', 'business']).optional()
const ScopedLocation = z.lazy(() => CommunityLocation.extend({ scope: Scope }))
const CommunityPull = z.union([ScopedLocation, z.object({ scope: Scope }).strict()])
const CommunityUpdate = z.object({
  yaml: z.string().max(256 * 1024),
  expectedRevision: z.number().int().positive().optional(),
  scope: Scope,
}).strict()

function routes(runtime: HttpHost, manager?: CommunityRoutes, projectId?: string): Routes {
  const { store } = runtime
  const saveLocation = ({ scope, ...location }: z.infer<typeof ScopedLocation>) => {
    const previous = runtime.policyEngine!.communitySource(scope)
    const { sourceKind, syncedAt, repo, path, branch } = previous
    const lastApplied = previous.lastApplied ?? (sourceKind === 'git' && repo ? { repo, path, branch } : undefined)
    const source = { ...location, sourceKind, syncedAt, lastApplied }
    if (manager?.saveCommunitySource) {
      if (scope) manager.saveCommunitySource(source, scope)
      else manager.saveCommunitySource(source)
    } else runtime.policyEngine!.setCommunitySource(source, scope)
    return source
  }
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  const requireEdit = (operator?: string, repoKey?: string) => {
    const engine = runtime.policyEngine
    if (!engine) throw new RouteError(404, 'Policy engine is not mounted')
    if (!repoKey) {
      if (!canManageFlags(engine, operator)) throw new RouteError(403, '需要所有目标仓库的运维权限')
      return undefined
    }
    const key = boundRepo(engine, repoKey)
    if (!engine.checkPanelAccess('policy.edit.repo', operator, key).allowed) throw new RouteError(403, '需要目标仓库运维权限')
    return key
  }
  const requirePolicyAccess = (capability: PolicyPanelCapability, operator?: string) => {
    if (!runtime.policyEngine) throw new RouteError(404, 'Policy engine is not mounted')
    const decision = runtime.policyEngine.checkPanelAccess(capability, operator)
    if (!decision.allowed) throw new RouteError(403, decision.reason)
  }
  return {
    'GET state': () => stateView(runtime),
    'GET health': () => {
      const entries = Object.entries(runtime.health)
      return {
        ready: runtime.health.runtime?.state === 'ready' && entries.every(([, h]) => h.state === 'ready'),
        components: Object.fromEntries(entries.map(([name, h]) => [name, h.state])),
        // Do not forward exception text, paths or credentials from upstream services.
        errors: Object.fromEntries(entries.filter(([, h]) => h.state === 'error').map(([name, h]) => [name, h.code ?? 'error'])),
      }
    },
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.feishuProblem ?? runtime.gitcodeProblem),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'POST sources/:id/poke': async ({ params, body }) => {
      let raw: unknown = {}
      try { raw = await body() } catch { raw = {} }
      const req = z.object({
        reason: z.string().trim().max(80).optional(),
        debounceMs: z.number().int().min(0).max(5000).optional(),
        syncCorpus: z.boolean().optional(),
      }).parse(raw ?? {})
      const res = typeof runtime.sources.poke === 'function'
        ? runtime.sources.poke(params.id, {
            ...(req.reason ? { reason: req.reason } : {}),
            ...(req.debounceMs !== undefined ? { debounceMs: req.debounceMs } : {}),
          })
        : { accepted: false, coalesced: false, watchers: 0 }
      const triggerCorpus = res.accepted && req.syncCorpus !== false && Boolean(runtime.dedup)
      if (triggerCorpus) {
        void Promise.resolve(runtime.dedup!.syncNow()).catch(() => { /* background sync logs its own errors */ })
      }
      return { ...res, corpusSyncTriggered: triggerCorpus }
    },
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'POST tickets/:id/retry': ({ params, operator }) => {
      if (panelIdentity()) requirePolicyAccess('policy.takeover', operator)
      const id = ticket(params.id)
      if (runtime.policyEngine?.isTicketTakenOver(id)) {
        runtime.policyEngine.resumeTakeover(id, operator ?? 'panel-operator', 'Resumed via management panel retry')
      }
      runtime.engine.retryTicket(id)
      return { retried: true }
    },
    'POST tickets/:id/stop': ({ params, operator }) => {
      if (panelIdentity()) requirePolicyAccess('policy.takeover', operator)
      const id = ticket(params.id)
      runtime.engine.stopTicket(id)
      runtime.policyEngine?.startTakeover(id, operator ?? 'panel-operator', 'Stopped via management panel')
      return { stopped: true }
    },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'PUT settings/:block': async ({ params, body, operator }) => {
      if (panelIdentity()) requirePolicyAccess('policy.edit.repo', operator)
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'GET policy/access': ({ query, operator }) => {
      if (!runtime.policyEngine) throw new RouteError(404, 'Policy engine is not mounted')
      return runtime.policyEngine.accessSnapshot(operator ?? query.operator)
    },
    'GET policy/effective': ({ query, operator }) => {
      if (!runtime.policyEngine) throw new RouteError(404, 'Policy engine is not mounted')
      return runtime.policyEngine.effectiveView(operator ?? query.operator, query.repo)
    },
    'PUT policy/source-mode': async ({ body, operator }) => {
      requirePolicyAccess('policy.edit.org', operator)
      const req = z.object({
        sourceMode: z.enum(['sa-panel', 'hybrid', 'repo-strict']).optional(),
        gate3Enforced: z.boolean().optional(),
        expectedRevision: z.number().int().positive().optional(),
      }).parse(await body())
      try {
        if (req.sourceMode !== undefined) runtime.policyEngine!.setSourceMode(req.sourceMode as PolicySourceMode, req.expectedRevision)
        if (req.gate3Enforced !== undefined) {
          const rev = req.sourceMode !== undefined ? undefined : req.expectedRevision
          runtime.policyEngine!.setGate3Enforced(req.gate3Enforced, rev)
        }
        return runtime.policyEngine!.effectiveView(operator)
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('REVISION_CONFLICT:')) {
          throw new RouteError(409, err.message)
        }
        throw err
      }
    },
    'POST policy/validate': async ({ body }) => {
      const engine = runtime.policyEngine
      if (!engine) throw new RouteError(404, 'Policy engine is not mounted')
      const req = z.object({ yaml: z.string().max(256 * 1024), repoKey: z.string().trim().min(1).max(200).optional(),
        level: z.enum(['community', 'community-service', 'community-business', 'repo']).optional() }).parse(await body(512 * 1024))
      const key = req.repoKey ? boundRepo(engine, req.repoKey) : undefined
      if (!req.level || req.level === 'repo') return engine.validateCandidateYaml(req.yaml, key)
      try {
        const { policy, standardYaml } = engine.previewCommunity(req.yaml, key,
          req.level === 'community-service' ? 'service' : req.level === 'community-business' ? 'business' : 'combined')
        return { valid: true, errors: [], warnings: policy.warnings, previewSnapshot: policy.snapshot, previewYaml: exportPolicyYaml(policy), standardYaml }
      } catch (err) { return { valid: false, errors: [String(err)], warnings: [] } }
    },
    'PUT policy/community-source': async ({ body, operator }) => {
      requirePolicyAccess('policy.edit.org', operator)
      return { ok: true, source: saveLocation(ScopedLocation.parse(await body())) }
    },
    'POST policy/pull-community': async ({ body, operator }) => {
      requirePolicyAccess('policy.edit.org', operator)
      const input = CommunityPull.parse((await body()) ?? {})
      if ('path' in input) saveLocation(input)
      return manager?.pullCommunity ? manager.pullCommunity(projectId, input.scope)
        : runtime.policyEngine!.pullCommunity(undefined, undefined, input.scope)
    },
    'PUT policy/repo-path': async ({ body, operator }) => {
      const req = z.object({ repoKey: z.string().optional(), policyPath: z.string().max(300).refine(isSafeRepoPolicyPath),
        refresh: z.boolean().optional() }).strict().parse(await body())
      const engine = runtime.policyEngine!
      const key = requireEdit(operator, req.repoKey || engine.getSnapshot().repoKey)!
      if (engine.isAmbiguousRepository(key)) throw new RouteError(409, '当前项目绑定了两个平台的同名仓库，无法唯一确定目标仓库。请分别绑定到独立项目。')
      engine.setRepoPolicyPath(req.policyPath, key)
      const result = req.refresh ? await engine.refreshBaseline({ repoKey: key, force: true }) : undefined
      return { ok: !result?.usedFallback, error: result?.error?.message, effective: engine.effectiveView(operator, key) }
    },
    'POST policy/import-repo-yaml': async ({ body, operator }) => {
      const req = z.object({ yaml: z.string().max(256 * 1024), repoKey: z.string().optional(),
        expectedRevision: z.number().int().positive().optional() }).parse(await body(512 * 1024))
      const engine = runtime.policyEngine!
      const key = requireEdit(operator, req.repoKey || engine.getSnapshot().repoKey)!
      if (engine.isAmbiguousRepository(key)) throw new RouteError(409, '当前项目绑定了两个平台的同名仓库，无法唯一确定目标仓库。请分别绑定到独立项目。')
      return engine.importRepoYaml(req.yaml, operator ?? 'panel-admin', key, req.expectedRevision)
    },
    'POST policy/apply-yaml': async ({ body, operator }) => {
      const req = z.object({
        yaml: z.string().max(256 * 1024),
        operatorLogin: z.string().trim().min(1).max(120).default('panel-admin'),
        expectedRevision: z.number().int().positive().optional(),
        repoKey: z.string().trim().min(1).max(200).optional(),
      }).parse(await body())
      return runtime.policyEngine!.applyRepoYaml(req.yaml, operator ?? req.operatorLogin, req.expectedRevision, requireEdit(operator, req.repoKey))
    },
    'POST policy/apply-patch': async ({ body, operator }) => {
      const req = z.object({
        patch: z.record(z.string(), z.unknown()),
        operatorLogin: z.string().trim().min(1).max(120).default('panel-admin'),
        expectedRevision: z.number().int().positive().optional(),
        repoKey: z.string().trim().min(1).max(200).optional(),
      }).parse(await body())
      return runtime.policyEngine!.applyPatchAndSyncSettings(req.patch, operator ?? req.operatorLogin, req.expectedRevision, requireEdit(operator, req.repoKey))
    },
    'PUT policy/community': async ({ body, operator }) => {
      requirePolicyAccess('policy.edit.org', operator)
      const req = CommunityUpdate.parse(await body(512 * 1024))
      return req.scope ? runtime.policyEngine!.updateCommunityPolicyYaml(req.yaml, req.expectedRevision, 'imported', req.scope)
        : runtime.policyEngine!.updateCommunityPolicyYaml(req.yaml, req.expectedRevision)
    },
    'POST policy/refresh': async ({ body, operator }) => {
      // Only the server can identify the protected baseline; never load a caller-selected PR ref.
      const req = z.object({
        repoKey: z.string().trim().min(1).max(200).optional(),
        force: z.boolean().optional(),
      }).strict().parse(await body())
      req.repoKey = requireEdit(operator, req.repoKey)
      const res = await runtime.policyEngine!.refreshBaseline(req)
      return {
        usedFallback: res.usedFallback,
        changed: res.changed,
        changedDomains: res.changedDomains,
        effective: runtime.policyEngine!.effectiveView(operator, req.repoKey),
        ...(res.error ? { error: res.error.message } : {}),
      }
    },
    'POST policy/refresh-all': async ({ operator }) => {
      requirePolicyAccess('policy.edit.org', operator)
      const communitySync = await runtime.policyEngine!.refreshCommunitySources()
      const bindings = runtime.policyEngine!.boundRepoBindings()
      if (bindings.length > 1) {
        const items = await Promise.all(bindings.map(async b => {
          const res = await runtime.policyEngine!.refreshBaseline({ repoKey: b.repoKey, force: true })
          const eff = runtime.policyEngine!.effectiveView(operator, b.repoKey)
          return {
            id: `${b.platform}:${b.repoKey}`,
            repoKey: eff.repoKey,
            platform: b.platform,
            found: eff.repoPolicy.found,
            changed: res.changed,
            usedFallback: res.usedFallback,
            ...(res.error ? { error: res.error.message } : {}),
          }
        }))
        return { items, communitySync }
      }
      const res = await runtime.policyEngine!.refreshBaseline({ force: true })
      const eff = runtime.policyEngine!.effectiveView(operator)
      return {
        communitySync,
        items: [{
          id: eff.repoKey,
          repoKey: eff.repoKey,
          ...(bindings[0]?.platform ? { platform: bindings[0].platform } : {}),
          found: eff.repoPolicy.found,
          changed: res.changed,
          usedFallback: res.usedFallback,
          ...(res.error ? { error: res.error.message } : {}),
        }],
      }
    },
    'POST policy/sync-settings': ({ operator }) => {
      requirePolicyAccess('policy.edit.repo', operator)
      runtime.policyEngine!.syncEffectiveToStore()
      return {
        ok: true,
        settings: runtime.store.settings(),
        effective: runtime.policyEngine!.effectiveView(operator),
      }
    },
    'POST policy/simulate-rbac': async ({ body }) => {
      if (!runtime.policyEngine) throw new RouteError(404, 'Policy engine is not mounted')
      const req = z.object({
        login: z.string().trim().min(1).max(120),
        action: z.enum(POLICY_ACTIONS),
        repoKey: z.string().trim().min(1).max(200).optional(),
        authorLogin: z.string().trim().max(120).optional(),
        changedPaths: z.array(z.string().trim().min(1).max(300)).max(50).optional(),
        isQuarantined: z.boolean().optional(),
        isHuman: z.boolean().optional(),
      }).parse(await body())
      return runtime.policyEngine.authorizeAction({
        actor: { login: req.login, isHuman: req.isHuman ?? true },
        action: req.action,
        ...(req.authorLogin ? { authorLogin: req.authorLogin } : {}),
        ...(req.changedPaths ? { changedPaths: req.changedPaths } : {}),
        ...(req.isQuarantined !== undefined ? { isQuarantined: req.isQuarantined } : {}),
      }, { source: 'simulation', ...(req.repoKey ? { repoKey: req.repoKey } : {}) })
    },
    'POST policy/decide': async ({ body }) => {
      if (!runtime.policyEngine) throw new RouteError(404, 'Policy engine is not mounted')
      const req = z.object({
        trigger: z.enum(['issue.opened', 'pr.opened', 'pr.review', 'ci.failed', 'command.mention', 'schedule.stale']),
        actorLogin: z.string().trim().min(1).max(120),
        isHuman: z.boolean().optional(),
        action: z.enum(POLICY_ACTIONS).optional(),
        authorLogin: z.string().trim().max(120).optional(),
        changedPaths: z.array(z.string().trim().min(1).max(300)).max(50).optional(),
        scenarioId: z.enum(SCENARIO_IDS).optional(),
        isQuarantined: z.boolean().optional(),
        burstCountIn10m: z.number().int().min(0).max(10_000).optional(),
        mandateStrength: z.enum(['explicit', 'inferred']).optional(),
        ticketTakenOver: z.boolean().optional(),
        toolName: z.string().trim().min(1).max(80).optional(),
        toolArguments: z.unknown().optional(),
      }).parse(await body())
      return runtime.policyEngine.decide(req, { source: 'simulation' })
    },
    'GET policy/circuits': () => {
      if (!runtime.policyEngine) return { items: [] }
      return { items: runtime.policyEngine.listCircuits() }
    },
    'POST policy/circuits/trip': async ({ body, operator }) => {
      requirePolicyAccess('policy.circuit.trip', operator)
      const req = z.object({
        targetKey: z.string().trim().regex(/^(?:scenario|plugin):[A-Za-z0-9._-]+$/),
        targetMode: z.enum(['draft', 'shadow', 'off']),
        reason: z.string().trim().min(1).max(400),
      }).parse(await body())
      const circuit = runtime.policyEngine!.tripCircuit({
        targetKey: req.targetKey as CircuitTargetKey,
        targetMode: req.targetMode as CircuitCappedMode,
        trippedBy: 'human_emergency',
        reason: req.reason,
      })
      return { circuit }
    },
    'POST policy/circuits/reset': async ({ body, operator }) => {
      requirePolicyAccess('policy.circuit.reset', operator)
      const req = z.object({
        targetKey: z.string().trim().regex(/^(?:scenario|plugin):[A-Za-z0-9._-]+$/),
        operatorLogin: z.string().trim().min(1).max(120),
        auditReason: z.string().trim().min(1).max(400),
        forceBeforeCooldown: z.boolean().optional(),
      }).parse(await body())
      return runtime.policyEngine!.resetCircuit({
        targetKey: req.targetKey as CircuitTargetKey,
        operatorLogin: operator ?? req.operatorLogin,
        auditReason: req.auditReason,
        forceBeforeCooldown: req.forceBeforeCooldown,
      })
    },
    'GET policy/drafts': ({ query }) => {
      if (!runtime.policyEngine) return { items: [] }
      const status = query.status && ['pending', 'approved', 'rejected', 'expired'].includes(query.status)
        ? query.status as DraftQueueRecord['status']
        : undefined
      const lim = query.limit ? Math.min(200, Math.max(1, Number(query.limit) || 50)) : 50
      return { items: runtime.policyEngine.listDrafts(status, lim) }
    },
    'POST policy/drafts/:id/resolve': async ({ params, body, operator }) => {
      const live = runtime.policyEngine?.getFeatureFlags().livePlatformPermissionCheck
      if (!live) requirePolicyAccess('policy.draft.resolve', operator)
      const req = z.object({
        decision: z.enum(['approved', 'rejected']),
        operatorLogin: z.string().trim().min(1).max(120),
      }).parse(await body())
      const actor = panelIdentity() ?? (live ? undefined : operator ?? req.operatorLogin)
      if (!actor || (live && actor !== req.operatorLogin)) throw new RouteError(403, '草稿审批需要本机绑定的操作人账号')
      return await runtime.policyEngine!.resolveDraft({
        draftId: params.id,
        decision: req.decision,
        operatorLogin: actor,
      })
    },
    'GET policy/audit': ({ query, operator }) => {
      if (!runtime.policyEngine) {
        return {
          featureFlags: DEFAULT_GOVERNANCE_FEATURE_FLAGS,
          adoptionEdges: [],
          verificationEvidence: [],
          criterionCandidates: [],
          retroactiveDiffs: [],
          registeredSlotPlugins: [],
          ingress: {
            preemptQueued: 0,
            committedQueued: 0,
            publicEvalQueued: 0,
            committedFull: false,
            publicEvalQuotaExhausted: false,
            logOnlyCount: 0,
          },
          snapshots: [],
          drafts: [],
          shadows: [],
          intercepts: [],
          traces: [],
          activeLeases: [],
          decisions: [],
          decisionStats: {
            total: 0,
            runtimeTotal: 0,
            simulationTotal: 0,
            byVerdict: { allow_auto: 0, hold_draft: 0, record_shadow: 0, quarantine: 0, deny: 0 },
            byBlockingGate: {},
          },
        }
      }
      const lim = query.limit ? Math.min(200, Math.max(1, Number(query.limit) || 30)) : 30
      const audit = runtime.policyEngine.auditView(lim)
      const login = process.env.COMMUNITY_PANEL_OPERATOR_LOGIN?.trim() || undefined
      const matches = !operator || operator === login
      const canEditFeatureFlags = matches && canManageFlags(runtime.policyEngine, login)
      const engine = runtime.policyEngine
      const criterionCandidates = canEditFeatureFlags ? audit.criterionCandidates
        : audit.criterionCandidates.filter(row => matches && mayReview(engine, row, login))
      return { ...audit, canEditFeatureFlags, criterionCandidates }
    },
    'GET policy/feature-flags': ({ operator }) => {
      requireEdit(panelIdentity(operator))
      return { flags: runtime.policyEngine!.getFeatureFlags() }
    },
    'POST policy/feature-flags': async ({ body, operator }) => {
      const engine = runtime.policyEngine
      if (!engine) throw new RouteError(404, 'Policy engine is not mounted')
      if (!canManageFlags(engine, panelIdentity(operator))) throw new RouteError(403, '需要当前项目运维权限')
      const patch = z.partialRecord(z.enum(Object.keys(DEFAULT_GOVERNANCE_FEATURE_FLAGS)), z.boolean()).parse(await body())
      if (!Object.keys(patch).length) throw new RouteError(400, '请提供要更新的开关')
      return { flags: engine.updateFeatureFlags(patch as Partial<GovernanceFeatureFlags>) }
    },
    'GET policy/criteria': ({ query, operator }) => {
      const engine = runtime.policyEngine
      if (!engine) return { items: [], reviewableIds: [] }
      const login = panelIdentity(operator)
      const { repoKey, status, limit } = z.object({
        repoKey: z.string().trim().min(1).max(200).optional(),
        status: z.enum(['pending', 'confirmed', 'rejected']).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(50),
      }).parse(query)
      const rows = engine.listCriterionCandidates({ repoKey: repoKey && boundRepo(engine, repoKey), status, limit })
      const visible = rows.filter(row => mayReview(engine, row, login))
      const manage = repoKey ? engine.checkPanelAccess('policy.edit.repo', login, boundRepo(engine, repoKey)).allowed
        : canManageFlags(engine, login)
      const items = manage ? rows : visible
      const reviewableIds = visible.filter(row => row.status === 'pending').map(row => row.candidateId)
      return { items, reviewerLogin: login, reviewableIds }
    },
    'POST policy/criteria/propose': async ({ body, operator }) => {
      const engine = runtime.policyEngine
      if (!engine) throw new RouteError(404, 'Policy engine is not mounted')
      const login = panelIdentity(operator)
      const req = z.object({
        repoKey: z.string().trim().min(1).max(200).optional(),
        subStoreId: z.enum(Object.keys(SHARED_ASSET_SUB_STORE_REGISTRY) as SharedAssetSubStoreId[]),
        slotId: z.enum(Object.keys(WORKFLOW_PLUGIN_SLOT_REGISTRY) as WorkflowPluginSlotId[]),
        sourcePlugin: z.string().trim().min(1).max(120),
        summary: z.string().trim().min(1).max(600),
        scopePaths: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
        payload: z.record(z.string(), z.unknown()).optional(),
      }).strict().parse(await body())
      const repoKey = boundRepo(engine, req.repoKey ?? engine.effectiveView().repoKey)
      if (!engine.checkPanelAccess('policy.edit.repo', login, repoKey).allowed) {
        throw new RouteError(403, '需要目标仓库运维权限')
      }
      if (!isCriterionProposal(req.slotId, req.subStoreId)) throw new RouteError(400, '该插槽无权向此子库提议判据')
      return { candidate: engine.proposeCriterionCandidate({ ...req, repoKey }) }
    },
    'POST policy/criteria/:id/confirm': input => reviewCriterion(runtime.policyEngine, input, 'confirm'),
    'POST policy/criteria/:id/reject': input => reviewCriterion(runtime.policyEngine, input, 'reject'),
    'GET policy/evidence': ({ query }) => {
      const engine = runtime.policyEngine
      if (!engine) return { items: [] }
      const q = z.object({
        repoKey: z.string().trim().min(1).max(200).optional(),
        subStoreId: z.enum(Object.keys(SHARED_ASSET_SUB_STORE_REGISTRY) as SharedAssetSubStoreId[]).optional(),
        targetKind: z.enum(['issue', 'pr']).optional(),
        targetNumber: z.coerce.number().int().positive().optional(),
        commitSha: z.string().trim().min(7).max(64).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(50),
      }).parse(query)
      return {
        items: engine.listVerificationEvidence({
          ...(q.repoKey ? { repoKey: boundRepo(engine, q.repoKey) } : {}),
          ...(q.subStoreId ? { subStoreId: q.subStoreId } : {}),
          ...(q.targetKind ? { targetKind: q.targetKind } : {}),
          ...(q.targetNumber !== undefined ? { targetNumber: q.targetNumber } : {}),
          ...(q.commitSha ? { commitSha: q.commitSha } : {}),
          limit: q.limit,
        }),
      }
    },
    'POST policy/evidence/npu-receipt': async ({ rawBody, headers }) => {
      const engine = runtime.policyEngine
      if (!engine) throw new RouteError(404, 'Policy engine is not mounted')
      const hmacSecret = process.env.COMMUNITY_NPU_RECEIPT_HMAC_SECRET?.trim()
      const sig = headers?.['x-community-receipt-signature']
      if (!hmacSecret || !rawBody || typeof sig !== 'string') throw new RouteError(403, '需要配置 HMAC 并提供有效签名')
      const raw = await rawBody()
      const expected = 'sha256=' + createHmac('sha256', hmacSecret).update(raw).digest('hex')
      if (!safeSecretEquals(expected, sig.trim())) throw new RouteError(403, 'NPU 真机回执 HMAC-SHA256 签名校验失败')
      let parsedRaw: unknown
      try { parsedRaw = JSON.parse(raw.toString('utf8')) } catch { throw new RouteError(400, 'Invalid JSON body') }
      const req = z.object({
        evidenceId: z.string().trim().min(1).max(200).optional(),
        repoKey: z.string().trim().min(1).max(200).optional(),
        source: z.enum(['github', 'gitcode']).optional(),
        prNumber: z.number().int().positive(),
        commitSha: z.string().trim().regex(/^[0-9a-f]{7,64}$/i, 'commitSha must be a 7-64 char hex git SHA'),
        hardwareLabels: z.array(z.string().trim().min(1).max(80)).min(1).max(20),
        passed: z.boolean(),
        executedJobs: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
        passedJobs: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
        pluginId: z.string().trim().min(1).max(120).optional(),
        summary: z.string().trim().min(1).max(600).optional(),
      }).strict().parse(parsedRaw)
      // Both fields must be part of the signed bytes. A default repo can change after signing.
      const binding = engine.boundRepoBindings().find(row =>
        row.platform === req.source && row.repoKey.toLowerCase() === req.repoKey?.toLowerCase())
      if (!binding || !req.source) throw new RouteError(403, '回执来源与项目绑定仓库不匹配')
      if (req.pluginId === 'trusted-ci') throw new RouteError(400, '保留的调度器身份')
      const repoKey = binding.repoKey.toLowerCase()
      const commitSha = req.commitSha.toLowerCase()
      const passedJobs = req.passedJobs ?? (req.passed ? (req.executedJobs ?? []) : [])
      if (req.executedJobs && passedJobs.some(job => !req.executedJobs!.includes(job))) throw new RouteError(400, '通过的用例未执行')
      const scope = [repoKey, req.source, req.prNumber, commitSha]
      const receipt = {
        source: req.source, passed: req.passed, hardwareLabels: req.hardwareLabels,
        executedJobs: req.executedJobs ?? passedJobs, passedJobs, verifiedByHmac: true,
        externalId: req.evidenceId, reporter: req.pluginId, summary: req.summary,
      }
      const mac = (key: string, value: unknown) => createHmac('sha256', hmacSecret).update(key + JSON.stringify(value)).digest('hex')
      const tag = mac('community-npu-fact-v1:', [scope, receipt])
      const evidenceId = 'hmac:npu:' + mac('community-npu-id-v1:', [scope, req.evidenceId ?? tag])
      const evidence = engine.appendVerificationEvidence({
        evidenceId, repoKey, subStoreId: 'evidence.npu_hardware_receipt', slotId: 'pr.ci-orchestrator',
        targetKind: 'pr', targetNumber: req.prNumber, commitSha, pluginId: req.pluginId ?? 'ci-npu-runner',
        summary: req.summary ?? 'HMAC NPU receipt ' + (req.passed ? 'passed' : 'failed'),
        payload: { ...receipt, tag },
      })
      if (evidence.payload.tag !== tag) throw new RouteError(409, '回执标识已绑定其他内容')
      return { ok: true as const, evidence }
    },
    'GET policy/delivery-feedback': ({ query, operator }) => {
      const engine = runtime.policyEngine
      if (!engine) throw new RouteError(404, 'Policy engine is not mounted')
      const login = panelIdentity(operator)
      if (!login) throw new RouteError(403, '需要绑定的运维身份')
      const q = z.object({
        repoKey: z.string().trim().min(1).max(200).optional(),
        consumerId: z.string().trim().min(1).max(120).optional(),
        onlyUnacked: z.enum(['1', 'true', '0', 'false']).optional(),
        cursor: z.coerce.number().int().nonnegative().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      }).parse(query)
      return engine.listDeliveryFeedback({
        repoKey: requireEdit(login, q.repoKey ?? engine.effectiveView().repoKey),
        cursor: q.cursor,
        ...(q.consumerId ? { consumerId: q.consumerId } : {}),
        onlyUnacked: q.onlyUnacked === '1' || q.onlyUnacked === 'true',
        limit: q.limit,
      })
    },
    'POST policy/delivery-feedback/ack': async ({ body, operator }) => {
      const engine = runtime.policyEngine
      if (!engine) throw new RouteError(404, 'Policy engine is not mounted')
      const login = panelIdentity(operator)
      if (!login) throw new RouteError(403, '需要绑定的运维身份')
      const req = z.object({
        consumerId: z.string().trim().min(1).max(120).optional(),
        receiptIds: z.array(z.string().trim().min(1).max(512)).min(1).max(200),
        repoKey: z.string().trim().min(1).max(200).optional(),
      }).strict().parse(await body())
      const repoKey = requireEdit(login, req.repoKey ?? engine.effectiveView().repoKey)
      return engine.ackDeliveryFeedback({ ...req, ...(repoKey ? { repoKey } : {}) })
    },
    'POST policy/takeover': async ({ body, operator }) => {
      requirePolicyAccess('policy.takeover', operator)
      const req = z.object({
        ticketId: z.string().trim().min(1).max(120),
        action: z.enum(['start', 'begin', 'reconcile', 'resume']),
        operatorLogin: z.string().trim().min(1).max(120),
        reason: z.string().trim().max(400).optional(),
        timeoutMs: z.number().int().min(1000).max(300_000).optional(),
        pendingInFlightActions: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
        timedOut: z.boolean().optional(),
      }).parse(await body())
      const actor = operator ?? req.operatorLogin
      const session = req.action === 'begin'
        ? runtime.policyEngine!.beginTakeover(req.ticketId, actor, req.reason, undefined, req.timeoutMs)
        : req.action === 'reconcile'
          ? runtime.policyEngine!.reconcileTakeover(req.ticketId, {
              operatorLogin: actor,
              reason: req.reason,
              pendingInFlightActions: req.pendingInFlightActions,
              timedOut: req.timedOut,
            })
          : req.action === 'start'
            ? runtime.policyEngine!.startTakeover(req.ticketId, actor, req.reason)
            : runtime.policyEngine!.resumeTakeover(req.ticketId, actor, req.reason)
      return { session }
    },
    'POST policy-sync/:id': async ({ params, operator }) => {
      if (panelIdentity()) requirePolicyAccess('policy.edit.repo', operator)
      return { policy: await runtime.settings.sync(params.id) }
    },
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET models': () => runtime.models(),
    'GET dedup/corpus': () => ({ items: runtime.dedup?.corpusStatus() ?? [] }),
    'GET corpus/items': ({ query }) => {
      const rawLimit = query.limit ? Number(query.limit) : 40
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 40
      const includeClosed = query.includeClosed !== '0' && query.includeClosed !== 'false'
      const source = query.source === 'gitcode' || query.source === 'github' ? query.source : undefined
      return runtime.listRecentCorpusItems?.({ limit, includeClosed, ...(source ? { source } : {}) }) ?? {
        repository: '',
        source: source ?? 'gitcode',
        fetchedAt: new Date().toISOString(),
        items: [],
      }
    },
    'POST dedup/corpus/sync': async () => ({ items: await (runtime.dedup?.syncNow() ?? Promise.resolve([])) }),
    'POST dedup/corpus/reindex': async () => {
      const items = await (runtime.dedup?.reindex() ?? Promise.resolve([]))
      // Prune stale pending drafts whose target Issue/PR no longer exists as open in the freshly reindexed corpus
      // (e.g. after demo stage reset deletes/closes previous issues & PRs).
      const engine = runtime.policyEngine
      const corpusSnapshot = runtime.listRecentCorpusItems?.({ limit: 200, includeClosed: true })
      if (engine && corpusSnapshot) {
        const openKeys = new Set(
          corpusSnapshot.items
            .filter(it => it.state === 'open')
            .map(it => `${it.pull ? 'pr' : 'issue'}:${it.number}`),
        )
        const pendingDrafts = engine.listDrafts('pending', 500)
        for (const d of pendingDrafts) {
          const rawNum = d.payload?.targetNumber ?? d.payload?.number
          const num = typeof rawNum === 'number' ? rawNum : Number(rawNum)
          if (!Number.isInteger(num) || num <= 0) continue
          const isPull = Boolean(d.payload?.isPull ?? d.payload?.pull)
          const key = `${isPull ? 'pr' : 'issue'}:${num}`
          if (!openKeys.has(key)) {
            engine.reconcileClosedTarget({
              ...(typeof d.payload?.source === 'string' && (d.payload.source === 'gitcode' || d.payload.source === 'github')
                ? { source: d.payload.source }
                : {}),
              repo: d.repoKey,
              targetNumber: num,
              isPull,
              state: 'closed',
              operatorLogin: 'system:corpus-reindex',
            })
          }
        }
      }
      return { items }
    },
    'GET community/insights': ({ query }) => {
      const days = query.days ? Number(query.days) : 7
      return runtime.community?.insights(Number.isFinite(days) ? days : 7) ?? {
        generatedAt: new Date().toISOString(), windowDays: 7,
        summary: { indexedItems: 0, openIssues: 0, openPulls: 0, recentItems: 0, totalEvents: 0, blockedEvents: 0, savedDownstreamRuns: 0, dedupReopenRate: 0 },
        byPlugin: [], hotPaths: [], profiles: [], repositories: [], weeklyHighlights: [],
      }
    },
    'POST community/stale/sweep': async () => await (runtime.community?.sweepStale() ?? Promise.resolve({ scanned: 0, warned: 0, closed: 0 })),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const table = routes(runtime)
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname === '/orchestrator/webhooks/gitcode') {
        try { await handleGitcodeWebhook(req, res, runtime) }
        catch (error) { json(res, ...failure(error)) }
        return
      }
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (!sameOrigin(req, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      try {
        await runtime.ready
        const route = match(table, req.method ?? 'GET', url.pathname.slice('/orchestrator/api/'.length).split('/'))
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        const { operator, body } = panelRequest(req, query)
        let cachedRaw: Buffer | undefined
        const rawBody = async (maxBytes = 1024 * 1024): Promise<Buffer> => {
          if (cachedRaw !== undefined) return cachedRaw
          cachedRaw = await readRawBody(req, maxBytes)
          return cachedRaw
        }
        json(res, 200, await route.run({ params: route.params as never, query, body, operator, rawBody, headers: req.headers }))
      } catch (error) { json(res, ...failure(error)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}

const CreateProjectBody = z.object({
  id: z.string().trim().min(1).max(40),
  name: z.string().trim().min(1).max(80),
  cloneFrom: z.string().trim().min(1).max(40).optional(),
  githubRepository: z.string().trim().max(200).optional(),
  gitcodeRepository: z.string().trim().max(200).optional(),
}).strict()

const UpdateProjectBody = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  githubRepository: z.string().trim().max(200).optional(),
  gitcodeRepository: z.string().trim().max(200).optional(),
}).strict()

/**
 * Registers the community-level HTTP multiplexer on `/orchestrator/api/`:
 * - Serves community-wide multi-repo management endpoints (`community/projects`, `community/overview`).
 * - Routes all single-repo endpoints transparently to the project selected via `x-orchestrator-project` header or `?project=` query (defaulting to `default`).
 */
export function registerCommunityHttp(
  ctx: Context,
  manager: Pick<CommunityManager, 'ready' | 'resolveHost' | 'listProjects' | 'overview' | 'createProject' | 'updateProject' | 'removeProject'>
    & CommunityRoutes,
): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname === '/orchestrator/webhooks/gitcode') {
        try {
          await manager.ready
          const headerProj = typeof req.headers['x-orchestrator-project'] === 'string' ? req.headers['x-orchestrator-project'] : undefined
          const projectId = headerProj || url.searchParams.get('project') || 'default'
          const host = manager.resolveHost(projectId)
          if (!host) throw new RouteError(404, `Project "${projectId}" is not running or does not exist`)
          await handleGitcodeWebhook(req, res, host)
        } catch (error) { json(res, ...failure(error)) }
        return
      }
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (!sameOrigin(req, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      try {
        await manager.ready
        const method = req.method ?? 'GET'
        const segments = url.pathname.slice('/orchestrator/api/'.length).split('/')
        const query = Object.fromEntries(url.searchParams)
        const { operator, body, bound } = panelRequest(req, query)

        // Writes affecting the community require the bound operator's administrator
        // grant on all running projects, not just the currently selected project.
        const communityWrite = (segments[0] === 'community' && segments[1] === 'projects' && method !== 'GET')
          || (segments[0] === 'policy' && (((segments[1] === 'community' || segments[1] === 'community-source') && method === 'PUT')
            || ((segments[1] === 'refresh-all' || segments[1] === 'pull-community') && method === 'POST')))
        if (bound && communityWrite) {
          const projects = manager.listProjects().filter(project => project.running)
          if (!projects.length || !projects.every(project => {
            const engine = manager.resolveHost(project.id)?.policyEngine
            if (!engine) return false
            if (segments[0] !== 'policy') return canManageFlags(engine, bound)
            const repos = engine.activeRepoKeys()
            return repos.length > 0 && repos.every(repo => engine.checkPanelAccess('policy.edit.org', bound, repo).allowed)
          })) throw new RouteError(403, '跨项目操作需要所有运行中项目的运维权限')
        }

        // Community-wide multi-repo management routes
        if (segments[0] === 'community' && segments[1] === 'projects') {
          if (method === 'GET' && segments.length === 2) {
            json(res, 200, { items: manager.listProjects() }); return
          }
          if (method === 'POST' && segments.length === 2) {
            const parsed = CreateProjectBody.parse(await body())
            json(res, 200, await manager.createProject(parsed)); return
          }
          if (method === 'PATCH' && segments.length === 3) {
            const parsed = UpdateProjectBody.parse(await body())
            json(res, 200, await manager.updateProject(decoded(segments[2]!), parsed)); return
          }
          if (method === 'DELETE' && segments.length === 3) {
            json(res, 200, await manager.removeProject(decoded(segments[2]!))); return
          }
        }
        if (method === 'GET' && segments.length === 2 && segments[0] === 'community' && segments[1] === 'overview') {
          const days = query.days ? Number(query.days) : 7
          json(res, 200, manager.overview(Number.isFinite(days) ? days : 7)); return
        }

        // Project-scoped routing for all single-repo management endpoints
        const headerProj = typeof req.headers['x-orchestrator-project'] === 'string' ? req.headers['x-orchestrator-project'] : undefined
        const projectId = headerProj || query.project || 'default'
        const host = manager.resolveHost(projectId)
        if (!host) throw new RouteError(404, `Project "${projectId}" is not running or does not exist`)
        await host.ready
        const table = routes(host, manager, projectId)
        const route = match(table, method, segments)
        if (!route) throw new RouteError(404, 'Unknown operation')

        // Multi-repo community-level L-Org broadcast: updating `PUT policy/community` propagates across ALL managed repositories.
        if (method === 'PUT' && segments.length === 2 && segments[0] === 'policy' && segments[1] === 'community' && manager.broadcastCommunityPolicyYaml) {
          if (!host.policyEngine) throw new RouteError(404, 'Policy engine is not mounted')
          const decision = host.policyEngine.checkPanelAccess('policy.edit.org', operator)
          if (!decision.allowed) throw new RouteError(403, decision.reason)
          const parsed = CommunityUpdate.parse(await body(512 * 1024))
          json(res, 200, parsed.scope
            ? manager.broadcastCommunityPolicyYaml(parsed.yaml, parsed.expectedRevision, projectId, 'imported', parsed.scope)
            : manager.broadcastCommunityPolicyYaml(parsed.yaml, parsed.expectedRevision, projectId))
          return
        }
        // Multi-repo GitOps sync: Manager pulls `.community-workflow/policy.yaml` across ALL running repositories.
        if (method === 'POST' && segments.length === 2 && segments[0] === 'policy' && segments[1] === 'refresh-all' && manager.refreshAllBaselines) {
          if (!host.policyEngine) throw new RouteError(404, 'Policy engine is not mounted')
          const decision = host.policyEngine.checkPanelAccess('policy.edit.org', operator)
          if (!decision.allowed) throw new RouteError(403, decision.reason)
          json(res, 200, await manager.refreshAllBaselines(projectId))
          return
        }
        let cachedRaw: Buffer | undefined
        const rawBody = async (maxBytes = 1024 * 1024): Promise<Buffer> => {
          if (cachedRaw !== undefined) return cachedRaw
          cachedRaw = await readRawBody(req, maxBytes)
          return cachedRaw
        }
        json(res, 200, await route.run({ params: route.params as never, query, body, operator, rawBody, headers: req.headers }))
      } catch (error) {
        if (error instanceof Error && /already exists|cannot be disabled|cannot be removed|not found/i.test(error.message)) {
          json(res, /not found/i.test(error.message) ? 404 : 400, { error: error.message }); return
        }
        json(res, ...failure(error))
      }
    } }),
  ]
  return () => { for (const dispose of disposers) dispose() }
}
