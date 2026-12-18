/**
 * GitCode checkout helper and bundled `gitcode` worker CLI.
 * Credentials live in `stateDir/gitcode-auth` (0600) and are wired via `workerGitConfig(stateDir)` — never in remote URLs,
 * local `.git/config` `credential.*` keys, or global `/usr/local/bin` paths.
 */
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_GITCODE_HOST,
  gitcodeApiBase,
  gitcodeHost,
  sanitizeTwinOutboundMentions,
  sanitizeTwinWritePayload,
  type TwinOutboundMentionFilterOptions,
} from './gitcode-api.ts'
import { gitcodeGitEnv } from './gitcode-review.ts'

const exec = promisify(execFile)

export interface GitcodeWorkspaceTwinOptions {
  readonly twinMode?: boolean
  readonly trustedMirrorBots?: readonly string[]
  readonly twinSafeMentionLogins?: readonly string[]
}

/** Formats the 0600 `gitcode-auth` file (lines 1–4 keep credential-helper compatibility; line 5 carries twin filter JSON). */
export function serializeGitcodeAuthFile(input: {
  readonly token: string
  readonly login: string
  readonly host: string
  readonly apiBase: string
  readonly twinMode?: boolean
  readonly trustedMirrorBots?: readonly string[]
  readonly twinSafeMentionLogins?: readonly string[]
}): string {
  const twinMeta = input.twinMode === true
    ? JSON.stringify({
        twinMode: true,
        trustedMirrorBots: input.trustedMirrorBots ?? [],
        twinSafeMentionLogins: input.twinSafeMentionLogins ?? [],
      })
    : ''
  return `${input.token}\n${input.login}\n${input.host}\n${input.apiBase}\n${twinMeta ? `${twinMeta}\n` : ''}`
}

/** The saved GitCode source, when the repository, account and token are all set. */
export function gitcodeAccount(config: Record<string, unknown> | undefined): ({ owner: string; repo: string; token: string; login: string; host: string; apiBase: string } & GitcodeWorkspaceTwinOptions) | undefined {
  const repository = typeof config?.repository === 'string' ? config.repository : ''
  const token = typeof config?.token === 'string' ? config.token : ''
  const login = typeof config?.login === 'string' ? config.login : ''
  const host = gitcodeHost(typeof config?.host === 'string' ? config.host : undefined)
  const apiBase = gitcodeApiBase(host, typeof config?.apiBase === 'string' ? config.apiBase : undefined)
  const [owner, repo] = repository.split('/')
  if (!owner || !repo || !token || !login) return undefined
  const twinMode = config?.twinMode === true
  const trustedMirrorBots = Array.isArray(config?.trustedMirrorBots)
    ? config.trustedMirrorBots.filter((x): x is string => typeof x === 'string')
    : undefined
  const twinSafeMentionLogins = Array.isArray(config?.twinSafeMentionLogins)
    ? config.twinSafeMentionLogins.filter((x): x is string => typeof x === 'string')
    : undefined
  return {
    owner,
    repo,
    token,
    login,
    host,
    apiBase,
    ...(twinMode ? { twinMode: true } : {}),
    ...(trustedMirrorBots ? { trustedMirrorBots } : {}),
    ...(twinSafeMentionLogins ? { twinSafeMentionLogins } : {}),
  }
}
/** HTTPS remote with no token. Authentication is handled by the global worker git credential helper. */
export function gitcodeRemote(owner: string, repo: string, host = DEFAULT_GITCODE_HOST): string {
  return `https://${gitcodeHost(host)}/${owner}/${repo}.git`
}
export const gitcodeAuthFile = (stateDir: string): string => join(stateDir, 'gitcode-auth')

/** Local git settings for one checkout: commit identity only (no `credential.*` so `verifyDirectory` stays clean). */
export function gitcodeGitConfig(_stateDir: string, login: string, host = DEFAULT_GITCODE_HOST): [string, string][] {
  return [
    ['user.name', login],
    ['user.email', `${login}@users.${gitcodeHost(host)}`],
  ]
}

/** Generates the shell credential helper script stored inside `stateDir` for `workerGitConfig`. */
export function gitcodeCredentialHelperScript(authFile: string, host = DEFAULT_GITCODE_HOST): string {
  const safeFile = authFile.replaceAll("'", "'\\''")
  const safeHost = gitcodeHost(host).replaceAll("'", "'\\''")
  return `#!/bin/sh
# Written by dsh-superagent on every start; edits are lost.
[ "$1" = "get" ] || exit 0
host=
while IFS= read -r line; do
  case "$line" in
    host=*) host=\${line#host=} ;;
    '') break ;;
  esac
done
[ "$host" = '${safeHost}' ] || exit 0
file='${safeFile}'
[ -r "$file" ] || exit 0
token=$(sed -n '1p' "$file")
login=$(sed -n '2p' "$file")
[ -n "$token" ] || exit 0
printf 'username=%s\\npassword=%s\\n' "$login" "$token"
`
}

/**
 * Clones the GitCode repository into `directory` and sets local commit identity.
 * Credentials stay in `stateDir/gitcode-auth` (read by the global `workerGitConfig` helper), never in local `.git/config`.
 */
export async function prepareGitcodeCheckout(input: { directory: string; stateDir: string; owner: string; repo: string; token: string; login: string; host?: string; apiBase?: string; signal?: AbortSignal } & GitcodeWorkspaceTwinOptions): Promise<void> {
  const { directory, stateDir, owner, repo, token, login, signal } = input
  const host = gitcodeHost(input.host)
  const apiBase = gitcodeApiBase(host, input.apiBase)
  writeGitcodeAuth(stateDir, token, login, host, apiBase, input)
  await mkdir(dirname(directory), { recursive: true })
  await git(['clone', gitcodeRemote(owner, repo, host), directory], gitcodeGitEnv(token), signal)
  await configureCheckout(directory, stateDir, login, host, signal)
}
/** Rewrites the auth file after a token change without touching local `.git/config` credentials. */
export async function refreshGitcodeCheckout(directory: string, stateDir: string, token: string, login: string, signal?: AbortSignal, host = DEFAULT_GITCODE_HOST, apiBase?: string, twinOpts?: GitcodeWorkspaceTwinOptions): Promise<void> {
  const normalized = gitcodeHost(host)
  writeGitcodeAuth(stateDir, token, login, normalized, gitcodeApiBase(normalized, apiBase), twinOpts)
  await configureCheckout(directory, stateDir, login, normalized, signal).catch(() => { /* The first prepare reports a missing checkout. */ })
}
function writeGitcodeAuth(stateDir: string, token: string, login: string, host: string, apiBase: string, twinOpts?: GitcodeWorkspaceTwinOptions): void {
  const file = gitcodeAuthFile(stateDir)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, serializeGitcodeAuthFile({
    token,
    login,
    host,
    apiBase,
    ...(twinOpts?.twinMode === true ? { twinMode: true } : {}),
    ...(twinOpts?.trustedMirrorBots ? { trustedMirrorBots: twinOpts.trustedMirrorBots } : {}),
    ...(twinOpts?.twinSafeMentionLogins ? { twinSafeMentionLogins: twinOpts.twinSafeMentionLogins } : {}),
  }), { mode: 0o600 })
  chmodSync(file, 0o600)
}
async function configureCheckout(directory: string, stateDir: string, login: string, host: string, signal?: AbortSignal): Promise<void> {
  for (const [key, value] of gitcodeGitConfig(stateDir, login, host)) await git(['-C', directory, 'config', key, value], process.env, signal)
}
async function git(args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  try { await exec('git', args, { env, timeout: 120_000, signal }) }
  catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim().replace(/bearer\s+\S+/gi, 'bearer')
    throw new Error(stderr ? `git failed: ${stderr.slice(0, 500)}` : 'git failed')
  }
}

/**
 * Bundled `gitcode` worker CLI: `push`, `pr create|view|list|diff|checks|edit`, `issue view|list`, and `api`.
 * The token is read from `DSH_SUPERAGENT_GITCODE_AUTH` and sent only as HTTP headers, never in URLs or error text.
 */
export const GITCODE_COMMAND = `#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const _sanitizeTwinMentions = ${sanitizeTwinOutboundMentions.toString()}
const _sanitizeTwinPayload = ${sanitizeTwinWritePayload.toString()}

const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const auth = () => {
  const file = process.env.DSH_SUPERAGENT_GITCODE_AUTH
  if (!file) throw new Error('DSH_SUPERAGENT_GITCODE_AUTH is not set')
  const [token, login, host, apiBase, twinJson] = readFileSync(file, 'utf8').split('\\n')
  if (!token) throw new Error('The GitCode auth file is empty')
  const resolvedHost = (host || 'gitcode.com').trim()
  const resolvedBase = (apiBase || (resolvedHost === 'gitcode.com' ? 'https://api.gitcode.com/api/v5' : \`https://api.\${resolvedHost}/api/v5\`)).replace(/\\/+$/, '')
  let twinFilter
  if (twinJson && twinJson.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(twinJson.trim())
      if (parsed && parsed.twinMode === true) {
        twinFilter = {
          enabled: true,
          twinMode: true,
          agentLogin: login ?? '',
          trustedMirrorBots: Array.isArray(parsed.trustedMirrorBots) ? parsed.trustedMirrorBots : [],
          twinSafeMentionLogins: Array.isArray(parsed.twinSafeMentionLogins) ? parsed.twinSafeMentionLogins : [],
        }
      }
    } catch { /* ignore malformed optional line 5 */ }
  }
  return { token, login: login ?? '', host: resolvedHost, apiBase: resolvedBase, twinFilter }
}
const remote = (host, explicitRepo) => {
  if (explicitRepo && explicitRepo.includes('/')) {
    const [owner, repo] = explicitRepo.split('/')
    return { owner, repo }
  }
  const url = git(['remote', 'get-url', 'origin'])
  const escaped = host.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&')
  const match = new RegExp(\`\${escaped}[/:]([^/]+)/([^/]+?)(?:\\\\.git)?$\`).exec(url)
  if (!match) throw new Error(\`origin is not a \${host} repository\`)
  return { owner: match[1], repo: match[2] }
}
const parseArgs = (argv) => {
  const flags = {}
  const fields = {}
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-f' || arg === '-F') {
      const pair = argv[++i] ?? ''
      const eq = pair.indexOf('=')
      if (eq > 0) fields[pair.slice(0, eq)] = pair.slice(eq + 1)
    } else if (arg === '-X' || arg === '--method') {
      flags.method = (argv[++i] ?? 'GET').toUpperCase()
    } else if (arg === '-R' || arg === '--repo') {
      flags.repo = argv[++i] ?? ''
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      if (eq > 0) flags[arg.slice(2, eq)] = arg.slice(eq + 1)
      else {
        const next = argv[i + 1]
        if (next === undefined || next.startsWith('-')) flags[arg.slice(2)] = 'true'
        else { flags[arg.slice(2)] = next; i += 1 }
      }
    } else positional.push(arg)
  }
  return { flags, fields, positional }
}
const request = async ({ token, apiBase, twinFilter }, owner, repo, method, path, body) => {
  const suffix = path.replace(/^\\//, '')
  const url = \`\${apiBase}/repos/\${encodeURIComponent(owner)}/\${encodeURIComponent(repo)}\${suffix ? '/' + suffix : ''}\`
  const headers = { Authorization: \`Bearer \${token}\`, 'PRIVATE-TOKEN': token, Accept: 'application/json' }
  const init = { method, headers }
  if (body !== undefined) {
    const safeBody = method.toUpperCase() === 'GET' ? body : _sanitizeTwinPayload(suffix, body, twinFilter, _sanitizeTwinMentions)
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(safeBody)
  }
  const response = await fetch(url, init)
  const text = await response.text()
  if (!response.ok) throw new Error(\`GitCode \${method} \${suffix} failed: \${response.status} \${text.slice(0, 300)}\`)
  if (!text) return {}
  try { return JSON.parse(text) } catch { return text }
}
const readBody = (flags) => flags['body-file'] ? readFileSync(flags['body-file'], 'utf8') : flags.body
try {
  const [command, sub, ...rest] = process.argv.slice(2)
  if (command === 'push') {
    execFileSync('git', ['push', '-u', 'origin', 'HEAD'], { stdio: 'inherit' })
  } else if (command === 'pr' && sub === 'create') {
    const { flags } = parseArgs(rest)
    const info = auth()
    const { owner, repo } = remote(info.host, flags.repo)
    const head = flags.head || git(['rev-parse', '--abbrev-ref', 'HEAD'])
    const base = flags.base || git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).replace(/^origin\\//, '')
    const rawBody = readBody(flags) || ''
    const inferredIssue = (() => {
      if (flags.issue && /^#?\\d+$/.test(String(flags.issue).trim())) return String(flags.issue).trim().replace(/^#/, '')
      const fromHead = /(?:^|[\\/_-])(?:code|assisted-(?:gitcode|github))[-_](\\d+)(?=$|[^0-9])/i.exec(head)
      if (fromHead) return fromHead[1]
      const fromName = /^code-(\\d+)$/i.exec(process.env.DSH_SUPERAGENT_NAME || '')
      if (fromName) return fromName[1]
      return ''
    })()
    const hasFixesRef = inferredIssue
      ? new RegExp('(?:fixes|closes|resolves)\\\\s*:?\\\\s*(?:issue\\\\s*)?#' + inferredIssue + '\\\\b', 'i').test(rawBody)
      : true
    const body = inferredIssue && !hasFixesRef
      ? (rawBody.trim() ? rawBody.trim() + '\\n\\nFixes #' + inferredIssue : 'Fixes #' + inferredIssue)
      : rawBody
    const created = await request(info, owner, repo, 'POST', 'pulls', {
      title: flags.title || head, head, base,
      ...(body ? { body } : {}),
      ...(inferredIssue ? { issue: inferredIssue } : {}),
    })
    const number = created.number ?? created.iid
    console.log(created.html_url || \`https://\${info.host}/\${owner}/\${repo}/pull/\${number}\`)
  } else if (command === 'pr' && sub === 'view') {
    const { flags, positional } = parseArgs(rest)
    const info = auth()
    const { owner, repo } = remote(info.host, flags.repo)
    const number = positional[0]
    if (!number) throw new Error('Usage: gitcode pr view <number>')
    const data = await request(info, owner, repo, 'GET', \`pulls/\${number}\`)
    console.log(JSON.stringify(data, null, 2))
  } else if (command === 'pr' && sub === 'list') {
    const { flags } = parseArgs(rest)
    const info = auth()
    const { owner, repo } = remote(info.host, flags.repo)
    const state = flags.state || 'open'
    const data = await request(info, owner, repo, 'GET', \`pulls?state=\${encodeURIComponent(state)}&per_page=30\`)
    console.log(JSON.stringify(data, null, 2))
  } else if (command === 'pr' && sub === 'diff') {
    const { flags, positional } = parseArgs(rest)
    const info = auth()
    const { owner, repo } = remote(info.host, flags.repo)
    const number = positional[0]
    if (!number) throw new Error('Usage: gitcode pr diff <number>')
    const files = await request(info, owner, repo, 'GET', \`pulls/\${number}/files\`)
    if (Array.isArray(files)) {
      for (const file of files) {
        const diff = typeof file.patch === 'string' ? file.patch : file.patch?.diff || ''
        console.log(\`--- a/\${file.filename}\\n+++ b/\${file.filename}\\n\${diff}\`)
      }
    } else console.log(JSON.stringify(files, null, 2))
  } else if (command === 'pr' && sub === 'checks') {
    const { flags, positional } = parseArgs(rest)
    const info = auth()
    const { owner, repo } = remote(info.host, flags.repo)
    const number = positional[0]
    if (!number) throw new Error('Usage: gitcode pr checks <number>')
    const pr = await request(info, owner, repo, 'GET', \`pulls/\${number}\`)
    console.log(JSON.stringify({ number: pr.number ?? number, head: pr.head?.sha ?? '', pipeline_status: pr.pipeline_status ?? null, mergeable: pr.mergeable ?? null }, null, 2))
  } else if (command === 'pr' && sub === 'edit') {
    const { flags, positional } = parseArgs(rest)
    const info = auth()
    const { owner, repo } = remote(info.host, flags.repo)
    const number = positional[0]
    if (!number) throw new Error('Usage: gitcode pr edit <number> [--title TITLE] [--body BODY]')
    const body = readBody(flags)
    const payload = { ...(flags.title ? { title: flags.title } : {}), ...(body !== undefined ? { body } : {}) }
    const updated = await request(info, owner, repo, 'PATCH', \`pulls/\${number}\`, payload)
    console.log(JSON.stringify(updated, null, 2))
  } else if (command === 'issue' && sub === 'view') {
    const { flags, positional } = parseArgs(rest)
    const info = auth()
    const { owner, repo } = remote(info.host, flags.repo)
    const number = positional[0]
    if (!number) throw new Error('Usage: gitcode issue view <number>')
    const data = await request(info, owner, repo, 'GET', \`issues/\${number}\`)
    console.log(JSON.stringify(data, null, 2))
  } else if (command === 'issue' && sub === 'list') {
    const { flags } = parseArgs(rest)
    const info = auth()
    const { owner, repo } = remote(info.host, flags.repo)
    const state = flags.state || 'open'
    const data = await request(info, owner, repo, 'GET', \`issues?state=\${encodeURIComponent(state)}&per_page=30\`)
    console.log(JSON.stringify(data, null, 2))
  } else if (command === 'api') {
    const { flags, fields, positional } = parseArgs([sub, ...rest].filter(Boolean))
    const info = auth()
    const { owner, repo } = remote(info.host, flags.repo)
    const path = positional[0] ?? ''
    if (/^\\/|^https?:/i.test(path)) throw new Error('gitcode api paths must be relative to the configured repository')
    const method = flags.method || (Object.keys(fields).length ? 'POST' : 'GET')
    const data = await request(info, owner, repo, method, path, Object.keys(fields).length ? fields : undefined)
    console.log(typeof data === 'string' ? data : JSON.stringify(data, null, 2))
  } else {
    console.error('Usage: gitcode push | gitcode pr <create|view|list|diff|checks|edit> ... | gitcode issue <view|list> ... | gitcode api <path>')
    process.exitCode = 2
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(message.replace(/bearer\\s+\\S+/gi, 'bearer'))
  process.exitCode = 1
}
`
