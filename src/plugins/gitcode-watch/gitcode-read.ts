/** Read-only GitCode conversation, review discussion, and CI inspection for assessments and `orchestrator_read`. */
import type { ContextMessage, ContextPart, ThreadContext } from '../../sources/kind.ts'
import { locateGitcodeNotes } from '../../hosting/gitcode-review.ts'
import { clientOf } from './gitcode-channel.ts'
import { isHumanGitcodeLogin, unwrapTwinProvenance } from './gitcode-trigger.ts'
import type { GitcodeConfig } from './gitcode.ts'

interface Note {
  id?: number | string
  body?: string | null
  user?: { login?: string; type?: string } | null
  created_at?: string
  updated_at?: string
  html_url?: string
  path?: string | null
  line?: number | null
  new_line?: number | null
  old_line?: number | null
  discussion_id?: string
  reply?: Note[]
}
interface Item {
  number?: number
  title?: string
  body?: string | null
  state?: string
  merged?: boolean
  draft?: boolean
  html_url?: string
  user?: { login?: string; type?: string } | null
  created_at?: string
  labels?: { name?: string }[] | null
  head?: { ref?: string; sha?: string } | null
  base?: { ref?: string } | null
  pipeline_status?: string | null
}

interface ProvenanceCtx {
  readonly agentLogin?: string
  readonly trustedMirrorBots?: readonly string[]
}

const noteId = (note: Note): string => note.html_url || String(note.id ?? '')
function messageOf(note: Note, replyTo?: string, provCtx?: ProvenanceCtx): ContextMessage | undefined {
  const id = noteId(note)
  if (!id || !note.body) return undefined
  const line = note.line ?? note.new_line ?? note.old_line ?? undefined
  const where = note.path ? `${note.path}${line != null ? `:${line}` : ''}` : ''
  const rawLogin = note.user?.login ?? ''
  const prov = unwrapTwinProvenance({
    rawLogin,
    ...(note.user?.type ? { rawUserType: note.user.type } : {}),
    body: note.body,
    ...(provCtx?.agentLogin ? { agentLogin: provCtx.agentLogin } : {}),
    ...(provCtx?.trustedMirrorBots ? { trustedMirrorBots: provCtx.trustedMirrorBots } : {}),
  })
  const login = prov.effectiveLogin
  const bot = login ? !isHumanGitcodeLogin({ login, ...(prov.effectiveUserType ? { type: prov.effectiveUserType } : {}) }) : false
  return {
    id,
    from: login,
    at: note.created_at ?? '',
    text: [where, note.body].filter(Boolean).join('\n'),
    ...bot ? { bot: true as const } : {},
    ...note.html_url ? { url: note.html_url } : {},
    ...note.path ? { path: note.path, ...line != null ? { line } : {} } : {},
    ...replyTo ? { reply_to: replyTo } : {},
  }
}

/** Every pull-request note and the replies nested under it. The file and line stay in the text. */
function everyNote(notes: readonly Note[], provCtx?: ProvenanceCtx): ContextMessage[] {
  const ordered = [...notes].sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))
  const messages: ContextMessage[] = []
  for (const note of ordered) {
    const message = messageOf(note, undefined, provCtx)
    if (!message) continue
    messages.push(message)
    for (const reply of note.reply ?? []) {
      const nested = messageOf(reply, message.id, provCtx)
      if (nested) messages.push(nested)
    }
  }
  return messages
}

/** One discussion: the root note, the notes that name it, and the replies nested under it. */
function discussion(notes: readonly Note[], commentId: string, provCtx?: ProvenanceCtx): ContextMessage[] {
  const root = notes.find(note => String(note.id ?? '') === commentId || note.html_url === commentId
    || (note.reply ?? []).some(reply => String(reply.id ?? '') === commentId || reply.html_url === commentId))
  const discussionId = root?.discussion_id
  const members = notes.filter(note => note === root || String(note.id ?? '') === commentId || (discussionId !== undefined && note.discussion_id === discussionId))
  return everyNote(members, provCtx)
}

async function conversation(client: NonNullable<ReturnType<typeof clientOf>>, number: number, pr: boolean, page: number, signal?: AbortSignal, provCtx?: ProvenanceCtx): Promise<ContextPart> {
  const messages: ContextMessage[] = []
  if (page === 1) {
    const item = await client.get<Item>(pr ? `pulls/${number}` : `issues/${number}`, signal)
    const id = item.html_url || String(item.number ?? number)
    const prov = unwrapTwinProvenance({
      rawLogin: item.user?.login ?? '',
      ...(item.user?.type ? { rawUserType: item.user.type } : {}),
      body: item.body,
      ...(provCtx?.agentLogin ? { agentLogin: provCtx.agentLogin } : {}),
      ...(provCtx?.trustedMirrorBots ? { trustedMirrorBots: provCtx.trustedMirrorBots } : {}),
    })
    const login = prov.effectiveLogin
    const bot = login ? !isHumanGitcodeLogin({ login, ...(prov.effectiveUserType ? { type: prov.effectiveUserType } : {}) }) : false
    messages.push({ id, from: login, at: item.created_at ?? '', text: `${item.title ?? ''}\n\n${item.body ?? ''}`.trim(),
      ...bot ? { bot: true as const } : {}, ...item.html_url ? { url: item.html_url } : {} })
  }
  if (pr) {
    if (page === 1) {
      const pullNotes = await locateGitcodeNotes(client, await client.list(`pulls/${number}/comments`, {}, signal) as Note[], signal)
      const seen = new Set(messages.map(message => message.id))
      messages.push(...everyNote(pullNotes, provCtx).filter(message => !seen.has(message.id)))
    }
    return { messages, body: { messages } }
  }
  const listed = await client.get<Note[]>(`issues/${number}/comments?page=${page}&per_page=100`, signal)
  const notes = Array.isArray(listed) ? listed : []
  for (const note of notes) {
    const message = messageOf(note, undefined, provCtx)
    if (message) messages.push(message)
  }
  return { messages, ...notes.length === 100 ? { next: String(page + 1) } : {}, body: { messages } }
}

/**
 * Reads a GitCode Issue or PR, a page of its comments, a review discussion thread, or pipeline checks
 * for `orchestrator_read`, mirroring `readGithub`'s resource grammar and response shape.
 */
export async function readGitcode(config: Record<string, unknown> | undefined, resource: string, signal?: AbortSignal): Promise<unknown> {
  const client = clientOf(config)
  if (!client) throw new Error('GitCode is not configured')
  const provCtx: ProvenanceCtx = {
    ...(typeof config?.login === 'string' && config.login ? { agentLogin: config.login } : {}),
    ...(Array.isArray(config?.trustedMirrorBots) ? { trustedMirrorBots: config.trustedMirrorBots.filter((x): x is string => typeof x === 'string') } : {}),
  }
  const commit = /^gitcode\/commits\/([0-9a-f]{7,40})\/checks$/.exec(resource)
  if (commit) {
    const sha = commit[1]!
    const info = await client.get<{ sha?: string; pipeline_status?: string; status?: unknown }>(`commits/${encodeURIComponent(sha)}`, signal)
    const status = info.pipeline_status || (typeof info.status === 'string' ? info.status : 'unknown')
    return { head: info.sha ?? sha, checks: [{ name: 'pipeline', status: status === 'running' || status === 'pending' ? 'in_progress' : 'completed', conclusion: status }], statuses: [] }
  }
  const match = /^gitcode\/(issues|pulls)\/([1-9]\d*)(?:\/(comments|thread|checks)(?:\/([^/]+))?)?$/.exec(resource)
  if (!match) {
    throw new Error('Use gitcode/issues/<number>, gitcode/pulls/<number>, or append /comments/<page>, /thread/<comment-id> or /checks; or gitcode/commits/<sha>/checks')
  }
  const [, kind, number, section, pageOrId = '1'] = match
  if (kind === 'issues' && (section === 'checks' || section === 'thread')) {
    throw new Error('Review threads and checks require a pull request')
  }
  const path = `${kind}/${number}`
  if (section === 'checks') {
    if (match[4]) throw new Error('Checks do not take a page number')
    const pr = await client.get<Item>(path, signal)
    const status = pr.pipeline_status ?? 'unknown'
    return { head: pr.head?.sha ?? '', checks: [{ name: 'pipeline', status: status === 'running' || status === 'pending' ? 'in_progress' : 'completed', conclusion: status }], statuses: [] }
  }
  if (section === 'thread') {
    if (!match[4]) throw new Error('Name the review thread by one of its comments: gitcode/pulls/<number>/thread/<comment-id>')
    const listed = await locateGitcodeNotes(client, await client.list(`pulls/${number}/comments`, {}, signal) as Note[], signal)
    const messages = discussion(listed, pageOrId, provCtx)
    if (!messages.length) throw new Error('No review comment of this PR has that id')
    return { messages }
  }
  if (!section) {
    const item = await client.get<Item>(path, signal)
    const branches = item.head?.ref && item.base?.ref ? { head: item.head.ref, base: item.base.ref } : {}
    const labels = item.labels?.length ? { labels: item.labels.flatMap(label => label.name ? [label.name] : []) } : {}
    const prov = unwrapTwinProvenance({
      rawLogin: item.user?.login ?? '',
      ...(item.user?.type ? { rawUserType: item.user.type } : {}),
      body: item.body,
      ...(provCtx.agentLogin ? { agentLogin: provCtx.agentLogin } : {}),
      ...(provCtx.trustedMirrorBots ? { trustedMirrorBots: provCtx.trustedMirrorBots } : {}),
    })
    const login = prov.effectiveLogin
    const bot = login ? !isHumanGitcodeLogin({ login, ...(prov.effectiveUserType ? { type: prov.effectiveUserType } : {}) }) : false
    return {
      number: item.number ?? Number(number),
      title: item.title ?? '',
      state: item.state ?? 'open',
      ...item.merged ? { merged: true } : {},
      ...item.draft ? { draft: true } : {},
      ...branches,
      ...labels,
      id: String(item.number ?? number),
      from: login,
      at: item.created_at ?? '',
      text: item.body ?? '',
      ...bot ? { bot: true } : {},
      ...item.html_url ? { url: item.html_url } : {},
    }
  }
  const page = Number(pageOrId)
  if (!Number.isInteger(page) || page < 1) throw new Error('Page must be a positive integer')
  const listed = await client.get<Note[]>(`${path}/comments?per_page=20&page=${page}`, signal)
  const rows = Array.isArray(listed) ? listed : []
  if (kind === 'pulls') await locateGitcodeNotes(client, rows, signal)
  const messages = everyNote(rows, provCtx)
  return {
    messages,
    ...rows.length === 20 ? { next_resource: `gitcode/${kind}/${number}/comments/${page + 1}` } : {},
  }
}

/**
 * Context reader for a GitCode trigger.
 * Every comment reads the issue or pull request and its conversation / review comments.
 * `parent` of an inline comment is the root of that review discussion.
 * A default-branch pipeline has no conversation; the trigger text is its context.
 */
export const gitcodeThreadContext: ThreadContext<GitcodeConfig> = {
  messageId: trigger => trigger.url || String(trigger.meta.commentId ?? trigger.id),
  read: async (_commands, trigger, part, cursor, config): Promise<ContextPart> => {
    if (typeof trigger.meta.branch === 'string') {
      const message: ContextMessage = { id: trigger.url || trigger.id, from: 'CI', at: trigger.at, text: trigger.text, bot: true }
      return { messages: [message], body: { status: 'branch_ci', messages: [message] }, status: 'branch_ci' }
    }
    const client = clientOf(config)
    const number = Number(trigger.meta.number)
    if (!client || !number) throw new Error('GitCode context is missing a repository, token, or issue number')
    const provCtx: ProvenanceCtx = {
      ...(config.login ? { agentLogin: config.login } : {}),
      ...(config.trustedMirrorBots?.length ? { trustedMirrorBots: config.trustedMirrorBots } : {}),
    }
    if (trigger.meta.kind === 'inline' && part !== 'thread') {
      const listed = await locateGitcodeNotes(client, await client.list(`pulls/${number}/comments`) as Note[])
      const messages = discussion(listed, String(trigger.meta.commentId ?? ''), provCtx).slice(0, 1)
      return { messages, body: { status: 'review_thread', messages }, status: 'review_thread' }
    }
    return conversation(client, number, trigger.meta.isPr === true || trigger.meta.kind === 'inline', Number(cursor ?? '1') || 1, undefined, provCtx)
  },
}
