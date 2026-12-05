/** A GitCode ticket's checkout. The token stays in an auth file the git credential helper reads. It is not part of the remote URL. */
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gitcodeGitEnv } from './gitcode-review.ts'

const exec = promisify(execFile)
const COMMAND = '/usr/local/bin/gitcode'
const PROGRAM = '/usr/local/bin/gitcode.mjs'

/** HTTPS remote with no token. Authentication is the credential helper. */
/** The saved GitCode source, when the repository, account and token are all set. */
export function gitcodeAccount(config: Record<string, unknown> | undefined): { owner: string; repo: string; token: string; login: string } | undefined {
  const repository = typeof config?.repository === 'string' ? config.repository : ''
  const token = typeof config?.token === 'string' ? config.token : ''
  const login = typeof config?.login === 'string' ? config.login : ''
  const [owner, repo] = repository.split('/')
  if (!owner || !repo || !token || !login) return undefined
  return { owner, repo, token, login }
}
export function gitcodeRemote(owner: string, repo: string): string {
  return `https://gitcode.com/${owner}/${repo}.git`
}
export const gitcodeAuthFile = (stateDir: string): string => join(stateDir, 'gitcode-auth')
const helperFile = (stateDir: string): string => join(stateDir, 'bin', 'git-credential-gitcode')

/** Local git settings for one checkout. Values are paths and the account name, not the token. */
export function gitcodeGitConfig(stateDir: string, login: string): [string, string][] {
  return [
    ['credential.helper', helperFile(stateDir)],
    ['credential.useHttpPath', 'true'],
    ['gitcode.authfile', gitcodeAuthFile(stateDir)],
    ['user.name', login],
    ['user.email', `${login}@users.gitcode.com`],
  ]
}

/**
 * Clones the GitCode repository into `directory` and installs `gitcode` on PATH.
 * Later `git push` and `gitcode pr create` use the account in the auth file.
 */
export async function prepareGitcodeCheckout(input: { directory: string; stateDir: string; owner: string; repo: string; token: string; login: string; signal?: AbortSignal }): Promise<void> {
  const { directory, stateDir, owner, repo, token, login, signal } = input
  installGitcodeCommand(stateDir)
  writeGitcodeAuth(stateDir, token, login)
  await mkdir(dirname(directory), { recursive: true })
  await git(['clone', gitcodeRemote(owner, repo), directory], gitcodeGitEnv(token), signal)
  await configureCheckout(directory, stateDir, login, signal)
}
/** Rewrites the auth file and the checkout's helper path after a token change. A missing checkout is left alone. */
export async function refreshGitcodeCheckout(directory: string, stateDir: string, token: string, login: string, signal?: AbortSignal): Promise<void> {
  installGitcodeCommand(stateDir)
  writeGitcodeAuth(stateDir, token, login)
  await configureCheckout(directory, stateDir, login, signal).catch(() => { /* The first prepare reports a missing checkout. */ })
}
function writeGitcodeAuth(stateDir: string, token: string, login: string): void {
  const file = gitcodeAuthFile(stateDir)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${token}\n${login}\n`, { mode: 0o600 })
  chmodSync(file, 0o600)
}
function installGitcodeCommand(stateDir: string): void {
  const helper = helperFile(stateDir)
  mkdirSync(dirname(helper), { recursive: true })
  writeFileSync(helper, CREDENTIAL_HELPER, { mode: 0o755 })
  chmodSync(helper, 0o755)
  writeFileSync(PROGRAM, GITCODE_COMMAND, { mode: 0o755 })
  chmodSync(PROGRAM, 0o755)
  writeFileSync(COMMAND, `#!/bin/sh\nexec node ${PROGRAM} "$@"\n`, { mode: 0o755 })
  chmodSync(COMMAND, 0o755)
}
async function configureCheckout(directory: string, stateDir: string, login: string, signal?: AbortSignal): Promise<void> {
  for (const [key, value] of gitcodeGitConfig(stateDir, login)) await git(['-C', directory, 'config', key, value], process.env, signal)
}
async function git(args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  try { await exec('git', args, { env, timeout: 120_000, signal }) }
  catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim().replace(/bearer\s+\S+/gi, 'bearer')
    throw new Error(stderr ? `git failed: ${stderr.slice(0, 500)}` : 'git failed')
  }
}

/** Reads the auth file git config names and answers a credential `get` for gitcode.com. The token is not printed. */
const CREDENTIAL_HELPER = `#!/bin/sh
[ "$1" = "get" ] || exit 0
host=
while IFS= read -r line; do
  case "$line" in
    host=*) host=\${line#host=} ;;
    '') break ;;
  esac
done
[ "$host" = "gitcode.com" ] || exit 0
file=$(git config --local --get gitcode.authfile) || exit 0
token=$(sed -n '1p' "$file")
login=$(sed -n '2p' "$file")
[ -n "$token" ] || exit 0
printf 'username=%s\\npassword=%s\\n' "$login" "$token"
`

/** `gitcode push` and `gitcode pr create` for the checkout. The token is a header, never an argument or a URL. */
export const GITCODE_COMMAND = `#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const auth = () => {
  const file = git(['config', '--local', '--get', 'gitcode.authfile'])
  const [token, login] = readFileSync(file, 'utf8').split('\\n')
  if (!token) throw new Error('The GitCode auth file is empty')
  return { token, login: login ?? '' }
}
const remote = () => {
  const url = git(['remote', 'get-url', 'origin'])
  const match = /gitcode\\.com[/:]([^/]+)\\/([^/]+?)(?:\\.git)?$/.exec(url)
  if (!match) throw new Error('origin is not a GitCode repository')
  return { owner: match[1], repo: match[2] }
}
const flags = (argv) => {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    out[arg.slice(2)] = argv[i + 1] ?? ''
    i += 1
  }
  return out
}
const api = async (token, owner, repo, body) => {
  const response = await fetch(\`https://api.gitcode.com/api/v5/repos/\${owner}/\${repo}/pulls\`, {
    method: 'POST',
    headers: { Authorization: \`bearer \${token}\`, 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(\`GitCode pull request failed: \${response.status} \${text.slice(0, 300)}\`)
  return text ? JSON.parse(text) : {}
}
try {
  const [command, sub, ...rest] = process.argv.slice(2)
  if (command === 'push') {
    execFileSync('git', ['push', '-u', 'origin', 'HEAD'], { stdio: 'inherit' })
  } else if (command === 'pr' && sub === 'create') {
    const chosen = flags(rest)
    const { token } = auth()
    const { owner, repo } = remote()
    const head = chosen.head || git(['rev-parse', '--abbrev-ref', 'HEAD'])
    const base = chosen.base || git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).replace(/^origin\\//, '')
    const created = await api(token, owner, repo, {
      title: chosen.title || head, head, base,
      ...(chosen.body ? { body: chosen.body } : {}),
      ...(chosen.issue ? { issue: chosen.issue } : {}),
    })
    const number = created.number ?? created.iid
    console.log(created.html_url || \`https://gitcode.com/\${owner}/\${repo}/pull/\${number}\`)
  } else {
    console.error('gitcode push | gitcode pr create --title TITLE --body BODY [--issue N] [--base BRANCH]')
    process.exitCode = 2
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(message.replace(/bearer\\s+\\S+/gi, 'bearer'))
  process.exitCode = 1
}
`
