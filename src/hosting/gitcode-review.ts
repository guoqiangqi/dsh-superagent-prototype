/** Loads a GitCode pull request into the shape the shared review scheduler already uses for GitHub. */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_GITCODE_HOST, GitcodeClient, GitcodeError, gitcodeHost } from './gitcode-api.ts'
import { gitcodeState } from './gitcode-forge.ts'
import { parseRosterPath } from './roster.ts'
import type { ReviewComment } from '../plugins/review/format.ts'
import type { ReviewFile } from '../plugins/review/registry.ts'

const exec = promisify(execFile)
export interface GitcodePull { number: number; title: string; body: string; head: string; base: string; state: string; author?: string }
interface RawFile { filename?: string; status?: string | null; patch?: string | { diff?: string } }
interface GitcodeNotePosition {
  new_path?: string
  old_path?: string
  new_line?: number
  old_line?: number
  head_sha?: string
}
interface LocatedNote {
  id?: number | string
  comment_type?: string
  updated_at?: string
  diff_position?: { start_new_line?: number; start_old_line?: number }
  position?: GitcodeNotePosition | number
  path?: string | null
  line?: number | null
  new_line?: number | null
  old_line?: number | null
  commit_id?: string | null
  reply?: LocatedNote[]
}
const notePositions = new WeakMap<GitcodeClient, Map<string, GitcodeNotePosition>>()

/** GitCode v5 lists diff comments without paths. Only fetch missing anchors, never infer a file from the prose. */
export async function locateGitcodeNotes<T extends LocatedNote>(client: GitcodeClient, notes: T[], signal?: AbortSignal): Promise<T[]> {
  const cache = notePositions.get(client) ?? new Map<string, GitcodeNotePosition>()
  notePositions.set(client, cache)
  const queue: LocatedNote[] = []
  const collect = (rows: LocatedNote[]): void => {
    for (const row of rows) {
      if (row.diff_position || row.comment_type === 'diff_comment' || typeof row.position === 'object') queue.push(row)
      if (row.reply?.length) collect(row.reply)
    }
  }
  collect(notes)
  if (!queue.length) return notes
  const deadline = AbortSignal.timeout(3000)
  const bounded = signal ? AbortSignal.any([deadline, signal]) : deadline
  const load = async (): Promise<void> => {
    while (queue.length) {
      signal?.throwIfAborted()
      const note = queue.pop()!
      const id = String(note.id ?? '')
      const key = id + ':' + (note.updated_at ?? '')
      let pos = (typeof note.position === 'object' && note.position) || cache.get(key)
      if (!pos && !note.path && /^\d+$/.test(id) && !bounded.aborted) {
        try {
          const detail = await client.get<{ id?: number | string; position?: GitcodeNotePosition }>(`pulls/comments/${id}`, bounded)
          if (String(detail?.id) === id && detail.position && typeof detail.position === 'object') {
            pos = detail.position
            if (cache.size >= 512) cache.delete(cache.keys().next().value!)
            cache.set(key, pos)
          }
        } catch (error) {
          signal?.throwIfAborted()
          if (error instanceof GitcodeError && (error.status === 429 || error.status === 403)) queue.length = 0
        }
      }
      const right = note.new_line ?? pos?.new_line ?? note.diff_position?.start_new_line
      const left = note.old_line ?? pos?.old_line ?? note.diff_position?.start_old_line
      const line = note.line ?? right ?? left
      const path = note.path ?? (right != null ? pos?.new_path : pos?.old_path ?? pos?.new_path)
      if (typeof path === 'string' && !/[\x00-\x1f]/.test(path)) note.path = path
      if (typeof line === 'number' && Number.isSafeInteger(line) && line > 0) note.line = line
      if (!note.commit_id && typeof pos?.head_sha === 'string' && /^[a-f0-9]{40,64}$/i.test(pos.head_sha)) note.commit_id = pos.head_sha
    }
  }
  await Promise.all([load(), load()])
  return notes
}

interface RawNote extends LocatedNote {
  id?: number | string
  body?: string | null
  path?: string | null
  line?: number | null
  new_line?: number | null
  old_line?: number | null
  user?: { login?: string } | null
  commit_id?: string
  reply?: RawNote[]
}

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
export async function loadGitcodePull(client: GitcodeClient, number: number, signal?: AbortSignal): Promise<GitcodePull | undefined> {
  const raw = await client.get<{ number?: number; title?: string; body?: string | null; state?: string; user?: { login?: string } | null; head?: { sha?: string }; base?: { sha?: string } }>(`pulls/${number}`, signal)
  const head = raw.head?.sha
  const base = raw.base?.sha
  if (gitcodeState(raw.state) !== 'open' || !head || !base) return undefined
  return { number: raw.number ?? number, title: raw.title ?? '', body: raw.body ?? '', head, base, state: 'open', ...(raw.user?.login ? { author: raw.user.login } : {}) }
}
/** Changed files, with the diff text the scheduler numbers. */
export async function gitcodeFiles(client: GitcodeClient, number: number, signal?: AbortSignal): Promise<ReviewFile[]> {
  const listed = await client.list(`pulls/${number}/files`, {}, signal) as RawFile[]
  return listed.flatMap(file => {
    if (!file.filename) return []
    const patch = patchText(file.patch)
    return [{ filename: file.filename, status: file.status || 'modified', ...patch ? { patch } : {} }]
  })
}
/** Comment bodies already on the pull request, used as review markers, history (with line numbers), and earlier discussion. */
export async function gitcodeNotes(client: GitcodeClient, number: number, signal?: AbortSignal): Promise<{ body: string; path?: string; line?: number; commit?: string }[]> {
  const pull = await locateGitcodeNotes(client, await client.list(`pulls/${number}/comments`, {}, signal) as RawNote[], signal)
  const flatten = (rows: readonly RawNote[]): { body: string; path?: string; line?: number; commit?: string }[] =>
    rows.flatMap(note => {
      const line = note.line ?? note.new_line ?? note.old_line ?? undefined
      const own = note.body
        ? [{ body: note.body, ...note.path ? { path: note.path } : {}, ...line != null ? { line } : {}, ...note.commit_id ? { commit: note.commit_id } : {} }]
        : []
      return [...own, ...flatten(note.reply ?? [])]
    })
  return flatten(pull)
}
/** File text at `ref`. Supports local relative paths and same-host external repo paths (`owner/repo:path[@ref]`). A missing file is undefined. */
export async function gitcodeFile(client: GitcodeClient, path: string, ref?: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const parsed = parseRosterPath(path)
    if (parsed?.external) {
      const encoded = parsed.path.split('/').filter(Boolean).map(encodeURIComponent).join('/')
      const effectiveRef = parsed.ref ?? ref
      const query = effectiveRef ? `?ref=${encodeURIComponent(effectiveRef)}` : ''
      const raw = await client.getRepo<string | { content?: string; encoding?: string }>(parsed.owner, parsed.repo, `contents/${encoded}${query}`, signal)
      if (typeof raw === 'string') return raw
      if (raw.encoding === 'base64' && raw.content) return Buffer.from(raw.content, 'base64').toString('utf8')
      return raw.content
    }
    const encoded = path.split('/').filter(Boolean).map(encodeURIComponent).join('/')
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : ''
    const raw = await client.get<string | { content?: string; encoding?: string }>(`contents/${encoded}${query}`, signal)
    if (typeof raw === 'string') return raw
    if (raw.encoding === 'base64' && raw.content) return Buffer.from(raw.content, 'base64').toString('utf8')
    return raw.content
  } catch (error) { if (error instanceof GitcodeError && error.status === 404) return undefined; throw error }
}
/** The line-comment body GitCode shows on the file line, the same place a GitHub review comment uses. */
export function lineAnchor(comment: ReviewComment, commitId?: string): Record<string, string | number> {
  return { body: comment.body, path: comment.path, line: comment.line, position: comment.line,
    ...(comment.side === 'LEFT' ? { old_line: comment.line } : { new_line: comment.line }),
    ...(commitId ? { commit_id: commitId } : {}) }
}
/**
 * Posts the review summary, then each line comment on its file line.
 * A line the file-line form rejects is retried at its place in the diff. A rejected line leaves the summary in place.
 */
export async function publishGitcodeReview(client: GitcodeClient, number: number, body: string, comments: readonly ReviewComment[], files: readonly ReviewFile[], signal?: AbortSignal, commitId?: string): Promise<number> {
  await client.json('POST', `pulls/${number}/comments`, { body }, signal)
  let posted = 0
  for (const comment of comments) {
    const patch = files.find(file => file.filename === comment.path)?.patch
    const position = patch ? diffPosition(patch, comment.line, comment.side) : undefined
    try {
      await client.json('POST', `pulls/${number}/comments`, lineAnchor(comment, commitId), signal)
      posted += 1
    } catch (error) {
      if (!(error instanceof GitcodeError) || (error.status !== 400 && error.status !== 422) || !position) {
        if (error instanceof GitcodeError && (error.status === 400 || error.status === 422)) continue
        throw error
      }
      try {
        await client.json('POST', `pulls/${number}/comments`, { body: comment.body, path: comment.path, position, ...(commitId ? { commit_id: commitId } : {}) }, signal)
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
export async function gitcodeMirror(stateDir: string, owner: string, repo: string, token: string, signal?: AbortSignal, host = DEFAULT_GITCODE_HOST): Promise<string> {
  const normalized = gitcodeHost(host)
  const dir = join(stateDir, 'gitcode-mirrors', normalized, owner, repo)
  const url = `https://${normalized}/${owner}/${repo}.git`
  const env = gitcodeGitEnv(token)
  if (!existsSync(join(dir, 'HEAD'))) {
    await mkdir(join(dir, '..'), { recursive: true })
    await git(['clone', '--bare', url, dir], env, signal)
  } else await git(['-C', dir, 'fetch', '--no-tags', 'origin'], env, signal)
  return dir
}
/** Git config that sends the token on HTTPS without putting it in the remote URL or the process arguments. */
export function gitcodeGitEnv(token: string): NodeJS.ProcessEnv {
  const basic = Buffer.from(`oauth2:${token}`).toString('base64')
  return { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` }
}
async function git(args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  try { await exec('git', args, { env, timeout: 120_000, signal }) }
  catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim()
    throw new Error(stderr ? `git failed: ${stderr.replace(/(bearer|basic)\s+\S+/gi, '$1').slice(0, 500)}` : 'git failed')
  }
}
