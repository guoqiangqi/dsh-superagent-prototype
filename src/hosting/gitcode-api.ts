/** GitCode HTTP API at `api/v5`. The token is sent as a header and is never put on the URL or in an error. */

const BASE = 'https://api.gitcode.com/api/v5'

/** A GitCode response that is not success. `status` is the HTTP status. */
export class GitcodeError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

export interface GitcodeTarget { owner: string; repo: string; token: string; base?: string; fetch?: typeof fetch }
/**
 * Calls one GitCode repository. Paths are relative to `/repos/{owner}/{repo}`.
 * Lists walk pages until a short page. A 404 on a read the caller treats as missing is still thrown; the caller decides.
 */
export class GitcodeClient {
  constructor(private readonly target: GitcodeTarget) {}
  /** GET a JSON value. */
  async get<T>(path: string): Promise<T> {
    return this.send<T>('GET', path)
  }
  /** GET every page of a list. `path` has no query string. */
  async list(path: string, query: Record<string, string> = {}): Promise<unknown[]> {
    const rows: unknown[] = []
    for (let page = 1; page <= 20; page++) {
      const params = new URLSearchParams({ ...query, page: String(page), per_page: '100' })
      const listed = await this.get<unknown>(`${path}?${params}`)
      if (!Array.isArray(listed) || !listed.length) break
      rows.push(...listed)
      if (listed.length < 100) break
    }
    return rows
  }
  /** POST or PATCH JSON. */
  async json<T>(method: 'POST' | 'PUT' | 'PATCH', path: string, body: unknown): Promise<T> {
    return this.send<T>(method, path, { json: body })
  }
  /** DELETE. A missing label is the caller's problem. */
  async remove(path: string): Promise<void> {
    await this.send('DELETE', path)
  }
  /** POST or PATCH a form body, which is how GitCode updates an issue and posts an issue comment. */
  async form<T>(method: 'POST' | 'PATCH', path: string, fields: Record<string, string>): Promise<T> {
    return this.send<T>(method, path, { form: fields })
  }
  private async send<T>(method: string, path: string, body?: { json?: unknown; form?: Record<string, string> }): Promise<T> {
    const { owner, repo, token, base = BASE, fetch: call = fetch } = this.target
    const suffix = path.replace(/^\//, '')
    const url = `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix ? `/${suffix}` : ''}`
    const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${token}`, 'PRIVATE-TOKEN': token }
    let payload: string | undefined
    if (body?.json !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body.json) }
    if (body?.form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body.form).toString() }
    const response = await call(url, { method, headers, ...payload !== undefined ? { body: payload } : {} })
    const text = await response.text()
    if (response.status === 204 || !text) {
      if (response.ok) return undefined as T
      throw new GitcodeError(`GitCode ${method} failed (${response.status})`, response.status)
    }
    if (!response.ok) throw new GitcodeError(this.fault(text, response.status), response.status)
    try { return JSON.parse(text) as T }
    catch { return text as T }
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
