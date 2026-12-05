/** GitCode implementation of the workflow's repository operations. */
import { GitcodeClient, GitcodeError } from './gitcode-api.ts'
import type { Forge, ForgeComment, ForgeItem, ForgeMerge } from './forge.ts'

interface Person { login?: string }
interface RawItem {
  number?: number
  title?: string
  body?: string | null
  state?: string
  user?: Person | null
  labels?: { name?: string }[] | null
  assignee?: Person | null
  assignees?: Person[] | null
  head?: { sha?: string } | null
}
interface RawComment {
  id?: number | string
  body?: string | null
  user?: Person | null
  in_reply_to_id?: number | string | null
  created_at?: string
  updated_at?: string
  path?: string | null
  line?: number | null
  reply?: RawComment[]
}

/** Turns GitCode's open/opened and close/closed into the two states the workflow checks. */
export function gitcodeState(state: string | undefined): string {
  const value = (state ?? '').toLowerCase()
  if (value === 'open' || value === 'opened') return 'open'
  if (value === 'closed' || value === 'close' || value === 'merged') return 'closed'
  return value || 'open'
}
/** A stable number for a comment id, which GitCode sometimes returns as a hex string. */
export function commentId(id: number | string | null | undefined): number {
  if (typeof id === 'number' && Number.isFinite(id)) return id
  const text = String(id ?? '')
  if (/^\d+$/.test(text)) return Number(text)
  let hash = 0
  for (const char of text) hash = (Math.imul(hash, 33) + char.charCodeAt(0)) >>> 0
  return hash
}
function people(item: RawItem): { login: string }[] {
  const listed = [...(item.assignees ?? []), ...(item.assignee?.login ? [item.assignee] : [])]
  const logins = [...new Set(listed.flatMap(person => person?.login ? [person.login] : []))]
  return logins.map(login => ({ login }))
}
function itemOf(raw: RawItem, number: number): ForgeItem {
  return {
    number: raw.number ?? number, title: raw.title ?? '', body: raw.body ?? '', state: gitcodeState(raw.state),
    user: { login: raw.user?.login || 'ghost' },
    labels: (raw.labels ?? []).flatMap(label => label.name ? [{ name: label.name }] : []),
    assignees: people(raw),
    ...raw.head?.sha ? { head: { sha: raw.head.sha } } : {},
  }
}
function commentsOf(rows: readonly RawComment[]): ForgeComment[] {
  const seen = new Set<number>()
  const walk = (list: readonly RawComment[], parent?: number): ForgeComment[] => list.flatMap(row => {
    const id = commentId(row.id)
    const reply = row.in_reply_to_id ?? parent
    const at = row.updated_at ?? row.created_at
    const where = row.path ? `${row.path}${row.line != null ? `:${row.line}` : ''}\n` : ''
    const own = row.user?.login && row.body && !seen.has(id)
      ? [{ id, actor: row.user.login, text: `${where}${row.body}`, ...reply !== undefined && reply !== null ? { replyTo: commentId(reply) } : {}, ...at ? { at } : {} }]
      : []
    if (own.length) seen.add(id)
    return [...own, ...walk(row.reply ?? [], id)]
  })
  return walk(rows)
}

/**
 * Speaks the GitCode v5 API for one repository.
 * Issue updates use a form and repeat the title, because that update requires it. Pull-request writes use JSON.
 */
export class GitcodeForge implements Forge {
  constructor(private readonly client: GitcodeClient, readonly login: string) {}
  async load(number: number, pull: boolean): Promise<ForgeItem> {
    const raw = await this.client.get<RawItem>(pull ? `pulls/${number}` : `issues/${number}`)
    return itemOf(raw, number)
  }
  async comments(number: number, pull: boolean): Promise<ForgeComment[]> {
    const issue = await this.client.list(`issues/${number}/comments`)
    const extra = pull ? await this.client.list(`pulls/${number}/comments`) : []
    return commentsOf([...(issue as RawComment[]), ...(extra as RawComment[])])
  }
  async changedPaths(number: number): Promise<string[]> {
    const files = await this.client.list(`pulls/${number}/files`)
    return files.flatMap(file => {
      const name = (file as { filename?: string }).filename
      return name ? [name] : []
    })
  }
  async maintainers(): Promise<string> {
    try { return await this.text('contents/MAINTAINERS') }
    catch (error) { if (error instanceof GitcodeError && error.status === 404) return ''; throw error }
  }
  async comment(number: number, body: string): Promise<void> {
    await this.client.form('POST', `issues/${number}/comments`, { body })
  }
  async addAssignee(number: number, login: string, pull: boolean): Promise<void> {
    if (pull) { await this.client.json('POST', `pulls/${number}/assignees`, { assignees: login }); return }
    const item = await this.load(number, false)
    await this.client.form('PATCH', `issues/${number}`, { title: item.title, assignee: login })
  }
  async closeIssue(number: number): Promise<void> {
    try {
      const item = await this.load(number, false)
      await this.client.form('PATCH', `issues/${number}`, { title: item.title, state: 'close' })
    } catch (error) { if (!(error instanceof GitcodeError) || error.status !== 422) throw error }
  }
  async closePull(number: number): Promise<void> {
    await this.client.json('PATCH', `pulls/${number}`, { state: 'closed' })
  }
  async merge(number: number): Promise<ForgeMerge> {
    const raw = await this.client.json<ForgeMerge | string>('PUT', `pulls/${number}/merge`, { merge_method: 'merge' })
    if (typeof raw === 'string') return { unreadable: true }
    return raw ?? { unreadable: true }
  }
  /** File text. A contents response is base64; a raw response is the text itself. */
  private async text(path: string): Promise<string> {
    const raw = await this.client.get<string | { content?: string; encoding?: string }>(path)
    if (typeof raw === 'string') return raw
    if (raw.encoding === 'base64' && raw.content) return Buffer.from(raw.content, 'base64').toString('utf8')
    if (typeof raw.content === 'string' && !raw.encoding) return raw.content
    return ''
  }
}
