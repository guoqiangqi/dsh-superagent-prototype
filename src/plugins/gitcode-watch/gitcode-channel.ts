/** GitCode outbound channel: a conversation reply quotes the comment; a review discussion reply stays in that discussion. */
import type { OutboundMessage } from '../../core/index.ts'
import { GitcodeClient, GitcodeError, gitcodeApiBase, gitcodeHost } from '../../hosting/gitcode-api.ts'
import { sameName } from '../../infra/text.ts'
import type { ChannelLink, ChannelLinks } from '../../sources/kind.ts'
import { withQuotedRequest } from '../github-watch/github-channel.ts'
import { gitcodePage } from './gitcode-trigger.ts'

interface Comment { id?: number | string; body?: string | null; user?: { login?: string }; discussion_id?: string; path?: string | null; reply?: Comment[] }

/** True when an issue/PR is deleted (404/410) or locked (403 locked). */
const gone = (error: unknown): boolean => error instanceof GitcodeError
  && (error.status === 404 || error.status === 410 || (error.status === 403 && /locked/i.test(error.message)))

/** True when this account already posted `marker`, including a reply nested under a review discussion. */
function alreadyPosted(notes: readonly Comment[], marker: string, login: string): boolean {
  return notes.some(note => {
    const own = !note.user?.login || !login || sameName(note.user.login, login)
    return (own && (note.body ?? '').includes(marker)) || alreadyPosted(note.reply ?? [], marker, login)
  })
}

function findNote(notes: readonly Comment[], wanted: string): Comment | undefined {
  for (const note of notes) {
    if (String(note.id ?? '') === wanted) return note
    const nested = findNote(note.reply ?? [], wanted)
    if (nested) return nested.discussion_id ? nested : { ...nested, ...(note.discussion_id ? { discussion_id: note.discussion_id } : {}) }
  }
  return undefined
}

function isPullTarget(message: OutboundMessage): boolean {
  if (message.channel.address.pr === '1') return true
  if (message.channel.address.pr === '0') return false
  if (message.channel.thread.startsWith('gitcode:pull:')) return true
  if (message.channel.thread.startsWith('gitcode:issue:')) return false
  return /\/pull\//.test(message.channel.address.url ?? '')
}

/**
 * Posts `message` on the issue or pull request named by the channel.
 * A review discussion is answered inside that discussion, as a GitHub review-thread reply is.
 * A PR general reply posts to `pulls/<n>/comments`; an issue reply posts to `issues/<n>/comments`.
 */
export async function sendGitcode(host: { config?: Record<string, unknown> }, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const number = Number(message.channel.address.number)
  const client = clientOf(host.config)
  if (!number || !client) throw new Error('GitCode reply is missing a repository, token, or issue number')
  const login = typeof host.config?.login === 'string' ? host.config.login : ''
  const marker = `<!-- dsh-superagent:${message.id} -->`
  const pr = isPullTarget(message)
  try {
    const issueNotes = pr ? [] : await client.list(`issues/${number}/comments`) as Comment[]
    const pullNotes = pr || message.channel.address.pr === undefined
      ? await client.list(`pulls/${number}/comments`).catch((error: unknown) => {
        if (error instanceof GitcodeError && (error.status === 404 || error.status === 410)) return []
        throw error
      }) as Comment[]
      : []
    const comments = [...issueNotes, ...pullNotes]
    if (alreadyPosted(comments, marker, login)) return 'sent'
    const wanted = message.channel.address.commentId
    const prior = wanted ? findNote(comments, wanted) : undefined
    // GitCode assigns a discussion id to every note, but the merge request page only renders
    // replies posted to pulls/<n>/comments. Keep the discussion endpoint for inline review notes.
    const inline = Boolean(prior?.path)
    const discussion = inline
      ? (message.channel.address.discussionId || prior?.discussion_id)
      : undefined
    if (discussion) {
      try {
        await client.json('POST', `pulls/${number}/discussions/${encodeURIComponent(discussion)}/comments`, { body: `${message.text}\n\n${marker}` })
        return 'sent'
      } catch (error) {
        if (!(error instanceof GitcodeError) || (error.status !== 404 && error.status !== 400)) throw error
      }
    }
    const text = prior?.body ? withQuotedRequest(message.text, prior.body) : message.text
    if (pr) await client.json('POST', `pulls/${number}/comments`, { body: `${text}\n\n${marker}` })
    else await client.form('POST', `issues/${number}/comments`, { body: `${text}\n\n${marker}` })
    return 'sent'
  } catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
}

/** The page for this issue or pull request. The address URL wins when the poll already stored one. */
export function gitcodeLink(address: Record<string, string>, links: ChannelLinks = {}, repository = ''): ChannelLink {
  const number = address.number ?? ''
  const repo = repository || links.gitcodeRepository || ''
  const host = links.gitcodeHost
  const pr = address.pr === '1' || /\/pull\//.test(address.url ?? '')
  const review = Boolean(address.discussionId)
  return {
    url: address.url ?? (repo && number ? gitcodePage(repo, Number(number), pr, host) : ''),
    label: review
      ? { zh: `GitCode #${number} 的 review 讨论`, en: `Review discussion on GitCode #${number}` }
      : { zh: `GitCode #${number}`, en: `GitCode #${number}` },
  }
}

/** A client for a saved source configuration, or undefined until the repository and token are both set. */
export function clientOf(config: Record<string, unknown> | undefined): GitcodeClient | undefined {
  const repository = typeof config?.repository === 'string' ? config.repository : ''
  const token = typeof config?.token === 'string' ? config.token : ''
  const host = typeof config?.host === 'string' ? gitcodeHost(config.host) : undefined
  const base = gitcodeApiBase(host, typeof config?.apiBase === 'string' ? config.apiBase : undefined)
  const [owner, repo] = repository.split('/')
  if (!owner || !repo || !token) return undefined
  const twinMode = config?.twinMode === true
  const login = typeof config?.login === 'string' ? config.login : undefined
  const trustedMirrorBots = Array.isArray(config?.trustedMirrorBots)
    ? config.trustedMirrorBots.filter((x): x is string => typeof x === 'string')
    : undefined
  const safeMentionLogins = Array.isArray(config?.twinSafeMentionLogins)
    ? config.twinSafeMentionLogins.filter((x): x is string => typeof x === 'string')
    : undefined
  return new GitcodeClient({
    owner,
    repo,
    token,
    ...(host ? { host } : {}),
    base,
    ...(twinMode
      ? {
          twinMentionFilter: {
            enabled: true,
            ...(login ? { agentLogin: login } : {}),
            ...(trustedMirrorBots?.length ? { trustedMirrorBots } : {}),
            ...(safeMentionLogins?.length ? { safeMentionLogins } : {}),
          },
        }
      : {}),
  })
}
