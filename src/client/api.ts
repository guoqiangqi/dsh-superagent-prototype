/** Same-origin client and polling hook for the orchestrator management API. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Api, ApiRequest, ApiResponse } from '../app/api.ts'
import { USER_ERRORS, type UserErrorCode } from '../core/errors.ts'
import type { TicketStage } from '../core/stage.ts'
import type { SetupProblem } from '../setup.ts'

/** Host rejection identified by a structured user error code and interpolation values. */
export interface UserFailure { code: UserErrorCode; values: Record<string, string> }
/**
 * Represents a failed management API request with a localized message and structured diagnostic details.
 * Thrown by API callers and inspected by UI views and draft state to distinguish validation issues, missing records,
 * and unreachable hosts (`details.unreachable` is set when `dsh-superagent` did not answer at all, such as during a restart,
 * in which case a 404 does not mean a record is missing).
 */
export class ApiError extends Error {
  constructor(message: string, readonly status: number,
    readonly details: { issues?: { path: string; message: string }[]; setup?: SetupProblem; user?: UserFailure; unreachable?: boolean } = {}) {
    super(message)
  }
  get issues() { return this.details.issues ?? [] }
  /** True when the host confirmed the record does not exist, rather than being unreachable. */
  get missing() { return this.status === 404 && !this.details.unreachable }
}
export interface ApiMessages {
  offline: string; notRunning: string; serverError: (status: number) => string; requestFailed: (status: number) => string
  setup: (problem: SetupProblem) => string
  user: (failure: UserFailure) => string
}
const isUserError = (code: unknown): code is UserErrorCode => typeof code === 'string' && Object.hasOwn(USER_ERRORS, code)

const PROJECT_KEY = 'dsh-superagent:active-project'

/** Returns the currently selected community project id (defaults to `'default'`). */
export function getActiveProject(): string {
  try { return sessionStorage.getItem(PROJECT_KEY)?.trim() || 'default' } catch { return 'default' }
}

/** Switches the active community project id persisted in sessionStorage. */
export function setActiveProject(id: string): void {
  try {
    const clean = id.trim() || 'default'
    if (clean === 'default') sessionStorage.removeItem(PROJECT_KEY)
    else sessionStorage.setItem(PROJECT_KEY, clean)
  } catch { /* ignore storage errors in restricted environments */ }
}

export interface ProjectLabelLike {
  readonly id: string
  readonly name: string
  readonly githubRepo?: string | null
  readonly gitcodeRepo?: string | null
}

/** Formats a normalized platform identifier into its canonical display label. */
export function formatPlatformLabel(platform?: string | null): string {
  const key = (platform ?? '').trim().toLowerCase()
  if (key === 'github') return 'GitHub'
  if (key === 'gitcode') return 'GitCode'
  if (key === 'atomgit') return 'AtomGit'
  return ''
}

/** Formats a repository slug with its platform prefix (e.g. `[GitCode] owner/repo`). */
export function formatRepoWithPlatform(repo: string, platform?: string | null): string {
  const clean = repo.trim()
  if (!clean) return ''
  const label = formatPlatformLabel(platform)
  return label ? `[${label}] ${clean}` : clean
}

/** Joins all bound GitHub / GitCode repositories for a project with explicit platform labels. */
export function formatProjectRepos(p: Pick<ProjectLabelLike, 'githubRepo' | 'gitcodeRepo'>): string {
  const repos: string[] = []
  const seen = new Set<string>()
  const entries: readonly [string, string | null | undefined][] = [
    ['github', p.githubRepo],
    ['gitcode', p.gitcodeRepo],
  ]
  for (const [platform, raw] of entries) {
    const clean = raw?.trim()
    if (!clean) continue
    const key = `${platform}:${clean.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    repos.push(formatRepoWithPlatform(clean, platform))
  }
  return repos.join(' · ')
}

/**
 * Formats a human-facing project title, avoiding the legacy `"Default Project"` label whenever
 * real GitHub/GitCode repositories are bound to the primary (`default`) runtime.
 */
export function formatProjectDisplayName(p: ProjectLabelLike): string {
  const repos = formatProjectRepos(p)
  const rawName = p.name.trim()
  if (p.id === 'default' && (!rawName || /^default project$/i.test(rawName)) && repos) {
    return repos
  }
  return rawName || repos || p.id
}

/** Formats a `<select>` option label showing real repository names without exposing `(default)`. */
export function formatProjectOptionLabel(p: ProjectLabelLike): string {
  const display = formatProjectDisplayName(p)
  const repos = formatProjectRepos(p)
  if (!repos) return p.id === 'default' ? display : `${display} (${p.id})`
  if (display === repos) return repos
  return `${display} · ${repos}`
}

/** Calls one management endpoint; the `x-orchestrator-request` header marks the request as originating from this page. */
async function api<T>(messages: ApiMessages, path: string, method: string, body?: unknown, projectOverride?: string): Promise<T> {
  let response: Response
  const project = (projectOverride?.trim() || getActiveProject())
  const projectHeader: Record<string, string> = project !== 'default' ? { 'x-orchestrator-project': project } : {}
  const json = body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  try {
    response = await fetch(`/orchestrator/api/${path}`, { method, ...json, headers: { 'x-orchestrator-request': '1', ...projectHeader, ...json.headers } })
  } catch {
    throw new ApiError(messages.offline, 0, { unreachable: true })
  }
  const text = await response.text()
  let value: unknown
  try { value = text ? JSON.parse(text) : {} } catch { value = undefined }
  if (!response.ok) {
    const failure = (value ?? {}) as { error?: unknown; issues?: unknown; setup?: SetupProblem; code?: unknown
      values?: Record<string, string> }
    const issues = Array.isArray(failure.issues) ? failure.issues as { path: string; message: string }[] : []
    const user = isUserError(failure.code) ? { code: failure.code, values: failure.values ?? {} } : undefined
    // dsh-superagent always responds with a body; an empty 404 comes from the DSH web server when dsh-superagent routes are unmounted during startup or restart.
    const { status } = response
    const message = failure.setup ? messages.setup(failure.setup) : user ? messages.user(user)
      : typeof failure.error === 'string' ? failure.error : !text && status === 404 ? messages.notRunning
      : status >= 500 ? messages.serverError(status) : messages.requestFailed(status)
    throw new ApiError(message, status, { issues, ...failure.setup ? { setup: failure.setup } : {}, ...user ? { user } : {},
      ...text ? {} : { unreachable: true } })
  }
  return value as T
}

const HIDDEN_FACTOR = 6
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)
/**
 * Poll an endpoint while mounted, backing off when the document is hidden.
 * Preserves the last successful value across dependency changes and errors, skips state updates when the response is unchanged,
 * and drops stale responses when `deps` or `intervalMs` changes start a new subscription.
 */
export function usePoll<T>(load: () => Promise<T>, deps: readonly unknown[], intervalMs = 5000) {
  const [state, setState] = useState<{ data?: T; error?: Error }>({})
  const loader = useRef(load)
  loader.current = load
  const refresh = useRef<() => Promise<void>>(async () => {})
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    // Serialize requests so a manual reload after a mutation runs after the current poll finishes.
    let queue = Promise.resolve()
    const once = async () => {
      clearTimeout(timer)
      try {
        const value = await loader.current()
        if (active) setState(previous => same(previous.data, value) ? previous.error ? { data: previous.data as T } : previous : { data: value })
      } catch (failure) {
        if (active) setState(previous => ({ ...previous, error: failure instanceof Error ? failure : new Error(String(failure)) }))
      } finally {
        if (active) timer = setTimeout(run, document.hidden ? intervalMs * HIDDEN_FACTOR : intervalMs)
      }
    }
    const run = () => (queue = queue.then(once))
    const shown = () => { if (!document.hidden) void run() }
    refresh.current = run
    void run()
    document.addEventListener('visibilitychange', shown)
    return () => { active = false; clearTimeout(timer); document.removeEventListener('visibilitychange', shown) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, intervalMs])
  const reload = useCallback(() => refresh.current(), [])
  return { data: state.data, error: state.error, reload }
}

export const DECISION_FILTERS = ['work', 'stop', 'ignore', 'unavailable', 'all'] as const
export type DecisionFilter = typeof DECISION_FILTERS[number]
export const DECISION_KINDS: Readonly<Record<DecisionFilter, string>> = { work: 'accept,reopen', stop: 'stop', ignore: 'ignore',
  unavailable: 'unavailable', all: '' }

export type Call = <K extends keyof Api>(
  route: K,
  ...request: {} extends ApiRequest<K> ? [request?: ApiRequest<K> & { project?: string }] : [request: ApiRequest<K> & { project?: string }]
) => Promise<ApiResponse<K>>
/** Build a typed route caller that resolves localized error messages on each request. */
export function caller(messages: () => ApiMessages): Call {
  return (route, ...[request]) => {
    const [method, pattern] = route.split(' ') as [string, string]
    const values = (request ?? {}) as Record<string, unknown> & { query?: Record<string, unknown>; body?: unknown; project?: string }
    const path = pattern.replace(/:(\w+)/g, (_match, name: string) => encodeURIComponent(String(values[name])))
    const query = Object.entries(values.query ?? {}).filter(([, value]) => value !== undefined && value !== '')
      .map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`).join('&')
    return api(messages(), query ? `${path}?${query}` : path, method, values.body, values.project)
  }
}

export type StateView = ApiResponse<'GET state'>
export type SetupView = StateView['setup']
export type SettingsView = ApiResponse<'GET settings'>
export type Settings = { [B in keyof SettingsView['blocks']]: SettingsView['blocks'][B]['value'] }
export type SourceView = SettingsView['sources'][number]
export type SourceStatusRow = ApiResponse<'GET sources'>[number]
export type TicketRow = ApiResponse<'GET tickets'>['items'][number]
export type TicketPageView = ApiResponse<'GET tickets/:id'>
export type ThreadRow = ApiResponse<'GET threads'>['items'][number]
export type ThreadPageView = ApiResponse<'GET threads/:key'>
export type TriggerRow = ThreadPageView['timeline'][number]
export type DecisionRow = ApiResponse<'GET decisions'>['items'][number]
export type Problem = ApiResponse<'GET overview'>['problems'][number]
export type DroppedReply = SourceStatusRow['dropped'][number]
export type SearchView = ApiResponse<'GET search'>
export type TicketSummary = SearchView['tickets'][number]
export type { TicketStage }
export type HistoryView = ApiResponse<'GET policy/history'>
export type PromptsView = ApiResponse<'GET prompts'>
export type PromptConfig = PromptsView['defaults']
export type ThreadFacts = TicketRow['threads'][number]
export type Actor = TriggerRow['actor']
