/** GitCode comments as Triggers. The thread key is `gitcode:<number>`, separate from a GitHub issue of the same number. */
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { mentions } from './github-trigger.ts'

export const SOURCE = 'gitcode'
export const gitcodeChannel = (number: number, url?: string): ChannelRef =>
  ({ source: SOURCE, thread: `${SOURCE}:${number}`, address: { number: String(number), ...(url ? { url } : {}) } })
export const gitcodePage = (repository: string, number: number, pr = false): string =>
  `https://gitcode.com/${repository}/${pr ? 'pull' : 'issues'}/${number}`
export interface GitcodeNote {
  id: number | string
  body: string
  login: string
  at: string
  url?: string
}
/**
 * One comment that may mention the agent. `pr` selects the pull-request rules for close, merge and reject.
 */
export function gitcodeCommentTrigger(note: GitcodeNote, number: number, pr: boolean, agent: string, author?: string): Trigger {
  return { id: key('gitcode-comment', String(number), String(note.id), note.at), source: SOURCE,
    threads: [{ source: SOURCE, id: String(number) }], actor: { source: SOURCE, id: note.login }, human: true, at: note.at,
    text: note.body, ...(mentions(note.body, agent) ? { addressed: 'mention' as const } : {}),
    channel: gitcodeChannel(number, note.url), ...(note.url ? { url: note.url } : {}),
    meta: { number, isPr: pr, commentId: note.id, kind: 'conversation', ...(author ? { prAuthor: author } : {}) } }
}
