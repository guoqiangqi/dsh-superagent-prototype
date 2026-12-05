/** The discussion an assessment reads around a GitCode trigger, in the same shape GitHub's thread context uses. */
import type { ContextMessage, ContextPart, ThreadContext } from './kind.ts'
import { clientOf } from './gitcode-channel.ts'
import type { GitcodeConfig } from './gitcode.ts'

interface Note {
  id?: number | string
  body?: string | null
  user?: { login?: string } | null
  created_at?: string
  html_url?: string
  path?: string | null
  line?: number | null
  discussion_id?: string
  reply?: Note[]
}
interface Item { number?: number; title?: string; body?: string | null; html_url?: string; user?: { login?: string } | null; created_at?: string }

const noteId = (note: Note): string => note.html_url || String(note.id ?? '')
function messageOf(note: Note, replyTo?: string): ContextMessage | undefined {
  const id = noteId(note)
  if (!id || !note.body) return undefined
  const where = note.path ? `${note.path}${note.line != null ? `:${note.line}` : ''}` : ''
  return { id, from: note.user?.login ?? '', at: note.created_at ?? '', text: [where, note.body].filter(Boolean).join('\n'),
    ...note.html_url ? { url: note.html_url } : {}, ...note.path ? { path: note.path, ...note.line != null ? { line: note.line } : {} } : {},
    ...replyTo ? { reply_to: replyTo } : {} }
}
/** Every pull-request note and the replies nested under it. The file and line stay in the text. */
function everyNote(notes: readonly Note[]): ContextMessage[] {
  const ordered = [...notes].sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))
  const messages: ContextMessage[] = []
  for (const note of ordered) {
    const message = messageOf(note)
    if (!message) continue
    messages.push(message)
    for (const reply of note.reply ?? []) {
      const nested = messageOf(reply, message.id)
      if (nested) messages.push(nested)
    }
  }
  return messages
}
/** One discussion: the root note, the notes that name it, and the replies nested under it. */
function discussion(notes: readonly Note[], commentId: string): ContextMessage[] {
  const root = notes.find(note => String(note.id ?? '') === commentId || note.html_url === commentId)
  const discussionId = root?.discussion_id
  const members = notes.filter(note => String(note.id ?? '') === commentId || (discussionId !== undefined && note.discussion_id === discussionId))
  const ordered = [...members].sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))
  const messages: ContextMessage[] = []
  for (const note of ordered) {
    const message = messageOf(note)
    if (!message) continue
    messages.push(message)
    for (const reply of note.reply ?? []) {
      const nested = messageOf(reply, message.id)
      if (nested) messages.push(nested)
    }
  }
  return messages
}
async function conversation(client: NonNullable<ReturnType<typeof clientOf>>, number: number, pr: boolean, page: number): Promise<ContextPart> {
  const messages: ContextMessage[] = []
  if (page === 1) {
    const item = await client.get<Item>(pr ? `pulls/${number}` : `issues/${number}`)
    const id = item.html_url || String(item.number ?? number)
    messages.push({ id, from: item.user?.login ?? '', at: item.created_at ?? '', text: `${item.title ?? ''}\n\n${item.body ?? ''}`.trim(),
      ...item.html_url ? { url: item.html_url } : {} })
  }
  const listed = await client.get<Note[]>(`issues/${number}/comments?page=${page}&per_page=100`)
  const notes = Array.isArray(listed) ? listed : []
  for (const note of notes) {
    const message = messageOf(note)
    if (message) messages.push(message)
  }
  if (pr && page === 1) {
    const seen = new Set(messages.map(message => message.id))
    const pullNotes = await client.list(`pulls/${number}/comments`) as Note[]
    messages.push(...everyNote(pullNotes).filter(message => !seen.has(message.id)))
  }
  return { messages, ...notes.length === 100 ? { next: String(page + 1) } : {}, body: { messages } }
}
/**
 * Context reader for a GitCode trigger.
 * Every comment reads the issue or pull request, its conversation, and, for a pull request, the review comments.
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
    if (trigger.meta.kind === 'inline' && part !== 'thread') {
      const listed = await client.list(`pulls/${number}/comments`) as Note[]
      const messages = discussion(listed, String(trigger.meta.commentId ?? '')).slice(0, 1)
      return { messages, body: { status: 'review_thread', messages }, status: 'review_thread' }
    }
    return conversation(client, number, trigger.meta.isPr === true || trigger.meta.kind === 'inline', Number(cursor ?? '1') || 1)
  },
}
