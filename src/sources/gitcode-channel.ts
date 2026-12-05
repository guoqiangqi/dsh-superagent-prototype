/** GitCode outbound channel: one issue comment per message, skipped when that message's marker is already there. */
import type { OutboundMessage } from '../core/index.ts'
import { GitcodeClient, GitcodeError } from '../hosting/gitcode-api.ts'
import type { ChannelLink } from './kind.ts'
import { gitcodePage } from './gitcode-trigger.ts'

interface Comment { id?: number | string; body?: string | null }
/**
 * Posts `message` to the issue or pull request named by the channel.
 * The token and repository come from this source's saved configuration, not from the GitHub CLI.
 */
export async function sendGitcode(host: { config?: Record<string, unknown> }, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const number = Number(message.channel.address.number)
  const client = clientOf(host.config)
  if (!number || !client) throw new Error('GitCode reply is missing a repository, token, or issue number')
  const marker = `<!-- dsh-superagent:${message.id} -->`
  try {
    const comments = await client.list(`issues/${number}/comments`) as Comment[]
    if (comments.some(comment => (comment.body ?? '').includes(marker))) return 'sent'
    await client.form('POST', `issues/${number}/comments`, { body: `${message.text}\n\n${marker}` })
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