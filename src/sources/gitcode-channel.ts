/** GitCode outbound channel: a conversation reply quotes the comment; a review discussion reply stays in that discussion. */
import type { OutboundMessage } from '../core/index.ts'
import { GitcodeClient, GitcodeError } from '../hosting/gitcode-api.ts'
import { sameName } from '../infra/text.ts'
import type { ChannelLink } from './kind.ts'
import { withQuotedRequest } from './github-channel.ts'
import { gitcodePage } from './gitcode-trigger.ts'

interface Comment { id?: number | string; body?: string | null; user?: { login?: string }; discussion_id?: string; path?: string | null; reply?: Comment[] }
/** True when this account already posted `marker`, including a reply nested under a review discussion. */
function alreadyPosted(notes: readonly Comment[], marker: string, login: string): boolean {
  return notes.some(note => {
    const own = !note.user?.login || !login || sameName(note.user.login, login)
    return (own && (note.body ?? '').includes(marker)) || alreadyPosted(note.reply ?? [], marker, login)
  })
}
/**
 * Posts `message` on the issue or pull request named by the channel.
 * A review discussion is answered inside that discussion, as a GitHub review-thread reply is.
 * Any other comment is quoted in a new issue comment. The token stays in the source configuration.
 */
export async function sendGitcode(host: { config?: Record<string, unknown> }, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const number = Number(message.channel.address.number)
  const client = clientOf(host.config)
  if (!number || !client) throw new Error('GitCode reply is missing a repository, token, or issue number')
  const login = typeof host.config?.login === 'string' ? host.config.login : ''
  const marker = `<!-- dsh-superagent:${message.id} -->`
  try {
    const issueNotes = await client.list(`issues/${number}/comments`) as Comment[]
    const pullNotes = await client.list(`pulls/${number}/comments`).catch((error: unknown) => {
      if (error instanceof GitcodeError && (error.status === 404 || error.status === 410)) return []
      throw error
    }) as Comment[]
    const comments = [...issueNotes, ...pullNotes]
    if (alreadyPosted(comments, marker, login)) return 'sent'
    const wanted = message.channel.address.commentId
    const prior = wanted ? comments.find(comment => String(comment.id ?? '') === wanted) : undefined
    const discussion = prior?.discussion_id && pullNotes.includes(prior) ? prior.discussion_id : undefined
    if (discussion) {
      try {
        await client.json('POST', `pulls/${number}/discussions/${encodeURIComponent(discussion)}/comments`, { body: `${message.text}\n\n${marker}` })
        return 'sent'
      } catch (error) {
        if (!(error instanceof GitcodeError) || (error.status !== 404 && error.status !== 400)) throw error
      }
    }
    const text = prior?.body ? withQuotedRequest(message.text, prior.body) : message.text
    await client.form('POST', `issues/${number}/comments`, { body: `${text}\n\n${marker}` })
    return 'sent'
  } catch (error) {
    if (error instanceof GitcodeError && (error.status === 404 || error.status === 410)) return 'gone'
    throw error
  }
}
/** The page for this issue or pull request. The address URL wins when the poll already stored one. */
export function gitcodeLink(address: Record<string, string>, _links: unknown, repository = ''): ChannelLink {
  const number = address.number ?? ''
  const pr = /\/pull\//.test(address.url ?? '')
  return { url: address.url ?? (repository ? gitcodePage(repository, Number(number), pr) : ''),
    label: { zh: `GitCode #${number}`, en: `GitCode #${number}` } }
}
/** A client for a saved source configuration, or undefined until the repository and token are both set. */
export function clientOf(config: Record<string, unknown> | undefined): GitcodeClient | undefined {
  const repository = typeof config?.repository === 'string' ? config.repository : ''
  const token = typeof config?.token === 'string' ? config.token : ''
  const [owner, repo] = repository.split('/')
  if (!owner || !repo || !token) return undefined
  return new GitcodeClient({ owner, repo, token })
}