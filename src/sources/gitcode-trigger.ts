/** GitCode comments as Triggers. The thread key is `gitcode:<number>`, separate from a GitHub issue of the same number. */
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { mentions } from './github-trigger.ts'

export const SOURCE = 'gitcode'
export const gitcodeChannel = (number: number, url?: string, commentId?: number | string): ChannelRef =>
  ({ source: SOURCE, thread: `${SOURCE}:${number}`, address: { number: String(number), ...(url ? { url } : {}), ...(commentId === undefined ? {} : { commentId: String(commentId) }) } })
export const gitcodePage = (repository: string, number: number, pr = false): string =>
  `https://gitcode.com/${repository}/${pr ? 'pull' : 'issues'}/${number}`
export interface GitcodeNote {
  id: number | string
  body: string
  login: string
  at: string
  url?: string
}
/** A pipeline change on the default branch. It has no issue to reply to. */
export function gitcodeBranchCiTrigger(branch: string, sha: string, revision: number, summary: string): Trigger {
  return { id: key('gitcode-ci', `branch:${branch}`, String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: `ci:${branch}` }], actor: { source: SOURCE, id: '' }, human: false,
    at: new Date().toISOString(), text: summary, meta: { ci: true, branch, sha, revision } }
}
/** A pipeline change on a pull request. The first observation is not a trigger; the caller sends only a later change. */
export function gitcodeCiTrigger(number: number, revision: number, summary: string, url?: string, author?: string): Trigger {
  return { id: key('gitcode-ci', String(number), String(revision)), source: SOURCE, threads: [{ source: SOURCE, id: String(number) }],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(), text: summary,
    channel: gitcodeChannel(number, url), ...(url ? { url } : {}),
    meta: { number, isPr: true, ci: true, revision, ...(author ? { prAuthor: author } : {}) } }
}
/** One comment that may mention the agent. `pr` selects the pull-request rules for close, merge and reject. */
export function gitcodeCommentTrigger(note: GitcodeNote, number: number, pr: boolean, agent: string, author?: string, kind: 'conversation' | 'inline' = 'conversation'): Trigger {
  return { id: key('gitcode-comment', String(number), String(note.id), note.at), source: SOURCE,
    threads: [{ source: SOURCE, id: String(number) }], actor: { source: SOURCE, id: note.login }, human: true, at: note.at,
    text: note.body, ...(mentions(note.body, agent) ? { addressed: 'mention' as const } : {}),
    channel: gitcodeChannel(number, note.url, note.id), ...(note.url ? { url: note.url } : {}),
    meta: { number, isPr: pr, commentId: note.id, kind, ...(author ? { prAuthor: author } : {}) } }
}
