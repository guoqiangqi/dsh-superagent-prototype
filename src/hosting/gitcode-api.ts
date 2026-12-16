/** GitCode HTTP API at `api/v5`. The token is sent as a header and is never put on the URL or in an error. */
import {
  sanitizeTwinOutboundMentions,
  sanitizeTwinWritePayload,
  type TwinOutboundMentionFilterOptions,
} from '@community-workflows/policy-engine'
import { ForgeError, type ForgeCode } from './forge.ts'

export { sanitizeTwinOutboundMentions, sanitizeTwinWritePayload, type TwinOutboundMentionFilterOptions }

export const DEFAULT_GITCODE_HOST = 'gitcode.com'
export const DEFAULT_GITCODE_API_BASE = 'https://api.gitcode.com/api/v5'
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024

/** Normalizes a configured GitCode host name (optional port, lowercase, no scheme or trailing slash). */
export function gitcodeHost(host?: string): string {
  const cleaned = (host ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase()
  return cleaned || DEFAULT_GITCODE_HOST
}

/** Resolves the GitCode API v5 base URL from an explicit `apiBase` override or from `host`. */
export function gitcodeApiBase(host?: string, apiBase?: string): string {
  const explicit = (apiBase ?? '').trim().replace(/\/+$/, '')
  if (explicit) return explicit
  const normalized = gitcodeHost(host)
  if (normalized === DEFAULT_GITCODE_HOST) return DEFAULT_GITCODE_API_BASE
  return `https://api.${normalized}/api/v5`
}

/** Maps an HTTP status and diagnostic text from GitCode into a provider-neutral ForgeCode. */
export function classifyGitcodeStatus(status: number, text = ''): ForgeCode {
  if (status === 401) return 'unauthenticated'
  if (status === 403) return /locked/i.test(text) ? 'locked' : /rate.?limit/i.test(text) ? 'rate-limited' : 'unauthenticated'
  if (status === 404) return 'not-found'
  if (status === 410) return 'gone'
  if (status === 422) return 'unprocessable'
  if (status === 429) return 'rate-limited'
  if (status === 413) return 'too-large'
  return 'unavailable'
}

/** A GitCode response that is not success. Carries both HTTP `status` and normalized `ForgeCode`. */
export class GitcodeError extends ForgeError {
  constructor(message: string, readonly status: number, code: ForgeCode = classifyGitcodeStatus(status, message)) {
    super(message, code, status)
  }
}

export interface GitcodeTarget {
  owner: string
  repo: string
  token: string
  host?: string
  base?: string
  fetch?: typeof fetch
  timeoutMs?: number
  maxBytes?: number
  twinMentionFilter?: TwinOutboundMentionFilterOptions
}

/**
 * Calls one GitCode repository (or root account endpoints for setup probes).
 * Enforces request timeouts, `AbortSignal` cancellation, and response byte bounds.
 * Lists walk pages until a short page. A 404 on a read the caller treats as missing is still thrown; the caller decides.
 */
export class GitcodeClient {
  readonly host: string
  readonly base: string
  constructor(private readonly target: GitcodeTarget) {
    this.host = gitcodeHost(target.host)
    this.base = gitcodeApiBase(target.host, target.base)
  }
  /** GET a JSON value relative to `/repos/{owner}/{repo}`. */
  async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.send<T>('GET', this.repoUrl(path), undefined, signal)
  }
  /** GET a root API path (such as `user` for setup probes) relative to `base`. */
  async root<T>(path: string, signal?: AbortSignal): Promise<T> {
    const suffix = path.replace(/^\//, '')
    return this.send<T>('GET', `${this.base}/${suffix}`, undefined, signal)
  }
  /** Strictly read-only GET relative to another repository `/repos/{owner}/{repo}` on the same GitCode host. */
  async getRepo<T>(owner: string, repo: string, path: string, signal?: AbortSignal): Promise<T> {
    const suffix = path.replace(/^\//, '')
    const url = `${this.base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix ? `/${suffix}` : ''}`
    return this.send<T>('GET', url, undefined, signal)
  }
  /** GET every page of a list. `path` has no query string. */
  async list(path: string, query: Record<string, string> = {}, signal?: AbortSignal): Promise<unknown[]> {
    const rows: unknown[] = []
    for (let page = 1; page <= 20; page++) {
      signal?.throwIfAborted()
      const params = new URLSearchParams({ ...query, page: String(page), per_page: '100' })
      const listed = await this.get<unknown>(`${path}?${params}`, signal)
      if (!Array.isArray(listed) || !listed.length) break
      rows.push(...listed)
      if (listed.length < 100) break
    }
    return rows
  }
  /** POST, PUT, or PATCH JSON. */
  async json<T>(method: 'POST' | 'PUT' | 'PATCH', path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const safeBody = sanitizeTwinWritePayload(path, body, this.target.twinMentionFilter)
    return this.send<T>(method, this.repoUrl(path), { json: safeBody }, signal)
  }
  /** DELETE. A missing label is the caller's problem. */
  async remove(path: string, signal?: AbortSignal): Promise<void> {
    await this.send('DELETE', this.repoUrl(path), undefined, signal)
  }
  /** POST or PATCH a form body, which is how GitCode updates an issue and posts an issue comment. */
  async form<T>(method: 'POST' | 'PATCH', path: string, fields: Record<string, string>, signal?: AbortSignal): Promise<T> {
    const safeFields = sanitizeTwinWritePayload(path, fields, this.target.twinMentionFilter) as Record<string, string>
    return this.send<T>(method, this.repoUrl(path), { form: safeFields }, signal)
  }
  private repoUrl(path: string): string {
    const { owner, repo } = this.target
    const suffix = path.replace(/^\//, '')
    return `${this.base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix ? `/${suffix}` : ''}`
  }
  private async send<T>(method: string, url: string, body?: { json?: unknown; form?: Record<string, string> }, callerSignal?: AbortSignal): Promise<T> {
    const { token, fetch: call = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES } = this.target
    const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${token}`, 'PRIVATE-TOKEN': token }
    let payload: string | undefined
    if (body?.json !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body.json) }
    if (body?.form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body.form).toString() }
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
    let response: Response
    try {
      response = await call(url, { method, headers, signal, ...payload !== undefined ? { body: payload } : {} })
    } catch (error) {
      if (callerSignal?.aborted) throw callerSignal.reason ?? error
      if (timeout.aborted) throw new ForgeError(`GitCode ${method} timed out after ${timeoutMs}ms`, 'unavailable')
      const message = error instanceof Error ? error.message : String(error)
      throw new ForgeError(`GitCode ${method} failed: ${message.replace(/bearer\s+\S+/gi, 'bearer').slice(0, 300)}`, 'unavailable')
    }
    const text = await this.readText(response, maxBytes)
    if (response.status === 204 || !text) {
      if (response.ok) return undefined as T
      throw new GitcodeError(`GitCode ${method} failed (${response.status})`, response.status)
    }
    if (!response.ok) throw new GitcodeError(this.fault(text, response.status), response.status, classifyGitcodeStatus(response.status, text))
    try { return JSON.parse(text) as T }
    catch { return text as T }
  }
  private async readText(response: Response, maxBytes: number): Promise<string> {
    const length = Number(response.headers?.get?.('content-length') ?? '')
    if (Number.isFinite(length) && length > maxBytes) {
      throw new ForgeError(`GitCode response exceeded ${maxBytes} bytes`, 'too-large', response.status)
    }
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new ForgeError(`GitCode response exceeded ${maxBytes} bytes`, 'too-large', response.status)
    }
    return text
  }
  /** A short fault that cannot contain the request, so a token on a rejected URL is not copied out. */
  private fault(text: string, status: number): string {
    try {
      const parsed = JSON.parse(text) as { message?: string; error?: string }
      const message = parsed.message || parsed.error
      if (message) return `GitCode ${status}: ${String(message).slice(0, 300)}`
    } catch { /* The body is not JSON. */ }
    return `GitCode ${status}: ${text.slice(0, 300)}`
  }
}
