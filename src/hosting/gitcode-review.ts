/** Loads a GitCode pull request into the shape the shared review scheduler already uses for GitHub. */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { GitcodeClient, GitcodeError } from './gitcode-api.ts'
import { gitcodeState } from './gitcode-forge.ts'
import type { ReviewComment } from '../review/format.ts'
import type { ReviewFile } from '../review/registry.ts'

const exec = promisify(execFile)
export interface GitcodePull { number: number; title: string; body: string; head: string; base: string; state: string }
interface RawFile { filename?: string; status?: string | null; patch?: string | { diff?: string } }
interface RawNote { id?: number | string; body?: string | null; path?: string | null; user?: { login?: string } | null; commit_id?: string }

/** The unified diff text GitCode returns either as a string or as `{ diff }`. */
export function patchText(patch: RawFile['patch']): string | undefined {
  if (typeof patch === 'string') return patch
  return patch?.diff || undefined
}
/**
 * The 1-based line in the diff that shows `line` on `side`.
 * GitCode line comments take this position; a line outside the diff is omitted.
 */
export function diffPosition(patch: string, line: number, side: 'LEFT' | 'RIGHT'): number | undefined {
  let position = 0
  let rightLine = 0
  let leftLine = 0
  let inHunk = false
  for (const row of patch.split('\n')) {
    position += 1
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (hunk) { leftLine = Number(hunk[1]); rightLine = Number(hunk[2]); inHunk = true; continue }
    if (!inHunk) continue
    const hit = side === 'RIGHT' ? rightLine === line : leftLine === line
    if (row.startsWith('+')) { if (side === 'RIGHT' && hit) return position; rightLine += 1 }
    else if (row.startsWith('-')) { if (side === 'LEFT' && hit) return position; leftLine += 1 }
    else if (row.startsWith(' ')) {
      if (hit) return position
      rightLine += 1
      leftLine += 1
    }
  }
  return undefined
}
/** One pull request, or undefined when it is not open or has no commits to review. */
export async function loadGitcodePull(client: GitcodeClient, number: number): Promise<GitcodePull | undefined> {
  const raw = await client.get<{ number?: number; title?: string; body?: string | null; state?: string; head?: { sha?: string }; base?: { sha?: string } }>(`pulls/${number}`)
  const head = raw.head?.sha
  const base = raw.base?.sha
  if (gitcodeState(raw.state) !== 'open' || !head || !base) return undefined
  return { number: raw.number ?? number, title: raw.title ?? '', body: raw.body ?? '', head, base, state: 'open' }
}
/** Changed files, with the diff text the scheduler numbers. */
export async function gitcodeFiles(client: GitcodeClient, number: number): Promise<ReviewFile[]> {
  const listed = await client.list(`pulls/${number}/files`) as RawFile[]
  return listed.flatMap(file => {
    if (!file.filename) return []
    const patch = patchText(file.patch)
    return [{ filename: file.filename, status: file.status || 'modified', ...patch ? { patch } : {} }]
  })
}
/** Comment bodies already on the pull request, used as the review markers and the earlier discussion. */
export async function gitcodeNotes(client: GitcodeClient, number: number): Promise<{ body: string; path?: string; commit?: string }[]> {
  const [issue, pull] = await Promise.all([
    client.list(`issues/${number}/comments`) as Promise<RawNote[]>,
    client.list(`pulls/${number}/comments`) as Promise<RawNote[]>,
  ])
  return [...issue, ...pull].flatMap(note => note.body ? [{ body: note.body, ...note.path ? { path: note.path } : {}, ...note.commit_id ? { commit: note.commit_id } : {} }] : [])
}
/** File text at `ref`. A missing file is undefined, as on GitHub. */
export async function gitcodeFile(client: GitcodeClient, path: string, ref: string): Promise<string | undefined> {
  try {
    const raw = await client.get<string | { content?: string; encoding?: string }>(`contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`)
    if (typeof raw === 'string') return raw
    if (raw.encoding === 'base64' && raw.content) return Buffer.from(raw.content, 'base64').toString('utf8')
    return raw.content
  } catch (error) { if (error instanceof GitcodeError && error.status === 404) return undefined; throw error }
}
/** The line-comment body GitCode shows on the file line, the same place a GitHub review comment uses. */
export function lineAnchor(comment: ReviewComment): Record<string, string | number> {
  return { body: comment.body, path: comment.path, line: comment.line, position: comment.line,
    ...(comment.side === 'LEFT' ? { old_line: comment.line } : { new_line: comment.line }) }
}
/**
 * Posts the review summary, then each line comment on its file line.
 * A line the file-line form rejects is retried at its place in the diff. A rejected line leaves the summary in place.
 */
export async function publishGitcodeReview(client: GitcodeClient, number: number, body: string, comments: readonly ReviewComment[], files: readonly ReviewFile[]): Promise<number> {
  await client.json('POST', `pulls/${number}/comments`, { body })
  let posted = 0
  for (const comment of comments) {
    const patch = files.find(file => file.filename === comment.path)?.patch
    const position = patch ? diffPosition(patch, comment.line, comment.side) : undefined
    try {
      await client.json('POST', `pulls/${number}/comments`, lineAnchor(comment))
      posted += 1
    } catch (error) {
      if (!(error instanceof GitcodeError) || (error.status !== 400 && error.status !== 422) || !position) {
        if (error instanceof GitcodeError && (error.status === 400 || error.status === 422)) continue
        throw error
      }
      try {
        await client.json('POST', `pulls/${number}/comments`, { body: comment.body, path: comment.path, position })
        posted += 1
      } catch (again) { if (!(again instanceof GitcodeError) || (again.status !== 400 && again.status !== 422)) throw again }
    }
  }
  return posted
}
/**
 * A bare checkout of the GitCode repository the review can fetch into.
 * The token is a git config value for this command, not part of the remote URL.
 */
export async function gitcodeMirror(stateDir: string, owner: string, repo: string, token: string, signal?: AbortSignal): Promise<string> {
  const dir = join(stateDir, 'gitcode-mirrors', owner, repo)
  const url = `https://gitcode.com/${owner}/${repo}.git`
  const env = gitcodeGitEnv(token)
  if (!existsSync(join(dir, 'HEAD'))) {
    await mkdir(join(dir, '..'), { recursive: true })
    await git(['clone', '--bare', url, dir], env, signal)
  } else await git(['-C', dir, 'fetch', '--no-tags', 'origin'], env, signal)
  return dir
}
/** Git config that sends the token on HTTPS without putting it in the remote URL or the process arguments. */
export function gitcodeGitEnv(token: string): NodeJS.ProcessEnv {
  return { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `AUTHORIZATION: bearer ${token}` }
}
async function git(args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  try { await exec('git', args, { env, timeout: 120_000, signal }) }
  catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim()
    throw new Error(stderr ? `git failed: ${stderr.replace(/bearer\s+\S+/gi, 'bearer').slice(0, 500)}` : 'git failed')
  }
}
