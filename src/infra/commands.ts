/** Subprocess wrapper for running gh, lark-cli, and git commands under the deployment's configured accounts. */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { Deployment } from '../deployment.ts'

const exec = promisify(execFile)
const TIMEOUT_MS = 90_000
/**
 * Error thrown by Commands when a CLI invocation fails, capturing stderr diagnostics, API error codes, and exit status without echoing command arguments.
 * Source channels and pollers inspect its code to distinguish deleted conversations from retryable failures.
 */
export class CliError extends Error {
  constructor(message: string, readonly code?: number, readonly exitCode?: number) { super(message) }
}
/** Extracts a sanitized error from a failed subprocess without echoing argv, which may contain message text. */
export function commandError(error: unknown, program = 'command'): Error {
  if (error instanceof Error && error.name === 'AbortError') return error
  const exitCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'number' ? error.code : undefined
  if (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string') {
    const stderr = error.stderr.trim()
    let parsed: { error?: { code?: number; message?: string } } | undefined
    try { parsed = JSON.parse(stderr.slice(stderr.indexOf('{'))) as typeof parsed }
    catch { /* Non-JSON CLI diagnostics are retained below. */ }
    const code = parsed?.error?.code
    if (parsed?.error?.message) return new CliError(`${parsed.error.message}${code ? ` (${code})` : ''}`, code, exitCode)
    // `gh` exits non-zero on HTTP errors (such as `gh: Not Found (HTTP 404)`) and on `gh: HTTP 304`, which ETag polling relies on.
    if (stderr) return new CliError(stderr.slice(0, 2000), Number(/\bHTTP (\d{3})\b/.exec(stderr)?.[1]) || undefined, exitCode)
  }
  return new CliError(`${basename(program)} ${ended(error)}`, undefined, exitCode)
}
function ended(error: unknown): string {
  const { killed, signal, code } = (error ?? {}) as { killed?: boolean; signal?: string | null; code?: unknown }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'printed more output than it may'
  // `execFile` timeout terminates the process with SIGTERM and sets `killed: true`.
  if (killed && signal === 'SIGTERM') return `timed out after ${TIMEOUT_MS / 1000} s`
  if (signal) return `was stopped by ${signal}`
  if (typeof code === 'number') return `exited with code ${code}`
  return typeof code === 'string' ? `could not run: ${code}` : 'failed'
}
export interface Tally { skipped: number }
/** Parses array elements against a schema, skipping invalid items and incrementing `tally.skipped`. */
export function validItems<T>(item: z.ZodType<T>, list: readonly unknown[], tally?: Tally): T[] {
  const items = list.flatMap(value => { const parsed = item.safeParse(value); return parsed.success ? [parsed.data] : [] })
  if (tally) tally.skipped += list.length - items.length
  return items
}
/** Rewrites Feishu error 232011 (bot not in chat) with remediation instructions. */
function membership(error: unknown): unknown {
  if (!(error instanceof CliError) || error.code !== 232011) return error
  const hint = 'The Feishu bot is not a member of the chat. Add the bot in the chat settings, then retry.'
  return new CliError(hint, error.code, error.exitCode)
}
/**
 * Executes gh, lark-cli, and git subprocesses with deployment account credentials, timeouts, and abort signals.
 * Restricts GitHub API calls to the configured repository and translates CLI failures into CliError instances for Sources, MasterAssessor, Outbox, and Settings.
 */
export class Commands {
  /**
   * @param resolved - returns the resolved deployment setup, or throws while setup is still pending.
   * @param environment - variables overriding `process.env` for every command (such as isolated git settings).
   */
  constructor(private readonly resolved: () => Deployment, private readonly environment: Record<string, string | undefined>, private readonly signal: AbortSignal) {}
  get deployment(): Deployment { return this.resolved() }
  get repository(): string { return this.deployment.githubRepository ?? this.deployment.repository }
  private get githubCli(): string {
    const cli = this.deployment.github?.cli
    if (!cli) throw new Error('The GitHub Source is not configured')
    return cli
  }
  withSignal(signal?: AbortSignal): Commands { return signal ? new Commands(this.resolved, this.environment, AbortSignal.any([this.signal, signal])) : this }
  async run(program: string, args: string[], cwd?: string, input?: string): Promise<string> {
    try {
      const { stdout } = await exec(program, args, { cwd, ...(input !== undefined ? { input } : {}), signal: this.signal, timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...this.environment, GH_PROMPT_DISABLED: '1', LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } })
      return stdout
    } catch (error) { throw commandError(error, program) }
  }
  /** Runs the agent's GitHub CLI and parses its JSON output; callers should prefer `api`, which is restricted to the configured repository and validates output. */
  async gh<T>(args: string[]): Promise<T> { return JSON.parse(await this.run(this.githubCli, args)) as T }
  /**
   * Calls the GitHub API on a path within the configured repository, validating JSON output when a schema is provided
   * or returning raw CLI output (such as raw files or `--include` headers) when omitted.
   * @throws CliError with GitHub's HTTP status as `code` on failure.
   */
  async api<T>(schema: z.ZodType<T>, path: string, ...flags: string[]): Promise<T>
  async api(path: string, ...flags: string[]): Promise<string>
  async api<T>(schema: z.ZodType<T> | string, ...rest: string[]): Promise<T | string> {
    if (typeof schema === 'string') return this.run(this.githubCli, ['api', this.path(schema), ...rest])
    const [path = '', ...flags] = rest
    return schema.parse(await this.gh(['api', this.path(path), ...flags]))
  }
  /**
   * Strictly read-only GET of a raw file from a same-host repository (e.g. a centralized community MAINTAINERS/OWNERS repo).
   * Validates repository and path segments to prevent traversal or arbitrary endpoint access.
   */
  async readRepoFile(repository: string, filePath: string, ref?: string): Promise<string> {
    const parts = repository.split('/')
    if (parts.length !== 2 || parts.some(part => !/^[A-Za-z0-9_.-]+$/.test(part) || part === '.' || part === '..')) {
      throw new Error('Invalid external GitHub repository name')
    }
    const segs = filePath.split('/').filter(Boolean)
    if (!segs.length || segs.some(seg => seg === '.' || seg === '..')) {
      throw new Error('Invalid external GitHub file path')
    }
    if (ref !== undefined && (ref.startsWith('/') || ref.endsWith('/') || ref.split('/').some(seg => !seg || seg === '.' || seg === '..'))) {
      throw new Error('Invalid external GitHub ref')
    }
    const encoded = segs.map(encodeURIComponent).join('/')
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : ''
    return this.run(this.githubCli, ['api', `repos/${encodeURIComponent(parts[0]!)}/${encodeURIComponent(parts[1]!)}/contents/${encoded}${query}`, '-H', 'Accept: application/vnd.github.raw'])
  }
  /**
   * Strictly read-only directory listing from a same-host repository (e.g. centralized community `CANN/sigs` roster).
   * Applies the same repository, path, and ref traversal validation as `readRepoFile`.
   */
  async listRepoDirectory<T>(schema: z.ZodType<T>, repository: string, dirPath: string, ref?: string): Promise<T> {
    const parts = repository.split('/')
    if (parts.length !== 2 || parts.some(part => !/^[A-Za-z0-9_.-]+$/.test(part) || part === '.' || part === '..')) {
      throw new Error('Invalid external GitHub repository name')
    }
    const segs = dirPath.split('/').filter(Boolean)
    if (!segs.length || segs.some(seg => seg === '.' || seg === '..')) {
      throw new Error('Invalid external GitHub directory path')
    }
    if (ref !== undefined && (ref.startsWith('/') || ref.endsWith('/') || ref.split('/').some(seg => !seg || seg === '.' || seg === '..'))) {
      throw new Error('Invalid external GitHub ref')
    }
    const encoded = segs.map(encodeURIComponent).join('/')
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : ''
    return schema.parse(await this.gh(['api', `repos/${encodeURIComponent(parts[0]!)}/${encodeURIComponent(parts[1]!)}/contents/${encoded}${query}`]))
  }
  /** POSTs a JSON body to a GitHub API path in the configured repository. */
  async post(path: string, body: unknown): Promise<string> { return this.send('POST', path, body) }
  /** PUTs a JSON body to a GitHub API path in the configured repository. */
  async put(path: string, body: unknown): Promise<string> { return this.send('PUT', path, body) }
  /** PATCHes a JSON body to a GitHub API path in the configured repository. */
  async patch(path: string, body: unknown): Promise<string> { return this.send('PATCH', path, body) }
  /**
   * Sends JSON from a file. `gh api --input -` can emit the request before the body reaches stdin, and GitHub then answers HTTP 400 that the request is malformed.
   */
  private async send(method: 'POST' | 'PUT' | 'PATCH', path: string, body: unknown): Promise<string> {
    const file = join(tmpdir(), `dsh-gh-${randomUUID()}.json`)
    await writeFile(file, JSON.stringify(body), { mode: 0o600 })
    try { return await this.run(this.githubCli, ['api', '--method', method, this.path(path), '--input', file]) }
    finally { await rm(file, { force: true }) }
  }
  /** Fetches all pages of a GitHub API list within the configured repository, skipping items that fail schema validation. */
  async pages<T>(item: z.ZodType<T>, path: string, tally?: Tally): Promise<T[]> {
    const pages = z.array(z.array(z.unknown())).parse(await this.gh(['api', this.path(path), '--paginate', '--slurp']))
    return validItems(item, pages.flat(), tally)
  }
  private path(path: string): string {
    const outside = /^\/|^[a-z]+:|(^|\/)\.\.?(\/|\?|$)/i.test(path)
    if (outside) throw new Error('GitHub calls are restricted to the configured repository')
    return path ? `repos/${this.repository}/${path}` : `repos/${this.repository}`
  }
  /**
   * Runs the Feishu bot's `lark-cli` and returns the JSON `data` payload.
   * @throws CliError with Feishu's error code on failure (rewriting 232011 when the bot is not in the chat).
   */
  async lark<T>(args: string[], cwd?: string): Promise<T> {
    const bot = this.deployment.feishu
    if (!bot) throw new Error('The Feishu Source has no working bot CLI')
    const output = await this.run(bot.cli, [...args, '--as', 'bot', '--format', 'json'], cwd)
      .catch((error: unknown) => { throw membership(error) })
    const result = JSON.parse(output) as { ok: boolean; data: T; error?: { code?: number; message?: string } }
    const code = result.error?.code
    if (!result.ok) throw membership(new CliError(`${result.error?.message ?? 'Feishu command failed'}${code ? ` (${code})` : ''}`, code))
    return result.data
  }
  /** Runs `git` on PATH using the agent's isolated git environment and credential helper. */
  async git(args: string[], cwd: string): Promise<string> { return this.run('git', args, cwd) }
}
