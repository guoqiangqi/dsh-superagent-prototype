/** GitCode issues, pull requests, comments, and pipeline transitions as domain Triggers. */
import { key, type ChannelRef, type Trigger } from '../../core/index.ts'
import { DEFAULT_GITCODE_HOST, gitcodeHost } from '../../hosting/gitcode-api.ts'
import { sameName } from '../../infra/text.ts'
import { mentions } from '../github-watch/github-trigger.ts'

export const SOURCE = 'gitcode'

/** Thread ID segment within GitCode: separates issue and pull request sequences because GitCode numbers them independently. */
export const gitcodeThreadId = (number: number, pr: boolean): string => `${pr ? 'pull' : 'issue'}:${number}`
/** Full thread key (`gitcode:issue:<n>` or `gitcode:pull:<n>`). */
export const gitcodeThreadKey = (number: number, pr: boolean): string => `${SOURCE}:${gitcodeThreadId(number, pr)}`

/** Parses a GitCode thread key (`gitcode:issue:<n>`, `gitcode:pull:<n>`, or legacy `gitcode:<n>`). */
export function parseGitcodeThread(thread: string): { number: number; pr?: boolean } | undefined {
  const typed = /^gitcode:(issue|pull):([1-9]\d*)$/.exec(thread)
  if (typed) return { number: Number(typed[2]), pr: typed[1] === 'pull' }
  const legacy = /^gitcode:([1-9]\d*)$/.exec(thread)
  if (legacy) return { number: Number(legacy[1]) }
  return undefined
}

export const gitcodeChannel = (number: number, url?: string, commentId?: number | string, pr = false, discussionId?: string): ChannelRef => ({
  source: SOURCE,
  thread: gitcodeThreadKey(number, pr),
  address: {
    number: String(number),
    pr: pr ? '1' : '0',
    ...(url ? { url } : {}),
    ...(commentId === undefined ? {} : { commentId: String(commentId) }),
    ...(discussionId ? { discussionId } : {}),
  },
})

export const gitcodePage = (repository: string, number: number, pr = false, host = DEFAULT_GITCODE_HOST): string =>
  `https://${gitcodeHost(host)}/${repository}/${pr ? 'pull' : 'issues'}/${number}`

/** True when GitCode reports the account as a human user rather than a bot. */
export const isHumanGitcodeLogin = (user: { login: string; type?: string }): boolean =>
  !/\[bot\]$/i.test(user.login) && (!user.type || user.type.toLowerCase() === 'user')

export interface GitcodeNote {
  id: number | string
  body: string
  login: string
  userType?: string
  at: string
  url?: string
  path?: string
  line?: number
  diffHunk?: string
  inReplyTo?: number | string
  discussionId?: string
}

export interface GitcodeOpened {
  number: number
  title: string
  body: string | null | undefined
  login: string
  userType?: string
  createdAt: string
  url?: string
}

function inlineHeader(note: GitcodeNote): string {
  if (!note.path) return ''
  const hunk = (note.diffHunk ?? '').split('\n').slice(-3).join('\n')
  return [`${note.path}${note.line != null ? `:${note.line}` : ''}`, hunk].filter(Boolean).join('\n')
}

/** A pipeline change on the default branch. It has no issue to reply to. */
export function gitcodeBranchCiTrigger(branch: string, sha: string, revision: number, summary: string, url?: string): Trigger {
  return { id: key('gitcode-ci', `branch:${branch}`, String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: `ci:${branch}` }], actor: { source: SOURCE, id: '' }, human: false,
    at: new Date().toISOString(), text: summary, ...(url ? { url } : {}), meta: { ci: true, branch, sha, revision } }
}

/** A pipeline change on a pull request. The first observation is not a trigger; the caller sends only a later change. */
export function gitcodeCiTrigger(number: number, revision: number, summary: string, url?: string, author?: string): Trigger {
  return { id: key('gitcode-ci', String(number), String(revision)), source: SOURCE, threads: [{ source: SOURCE, id: gitcodeThreadId(number, true) }],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(), text: summary,
    channel: gitcodeChannel(number, url, undefined, true), ...(url ? { url } : {}),
    meta: { number, isPr: true, ci: true, revision, ...(author ? { prAuthor: author } : {}) } }
}

/** A newly opened GitCode issue's title and body (used in non-delegated mode, aligned with GitHub's `issueTrigger`). */
export function gitcodeIssueTrigger(issue: GitcodeOpened, agent: string): Trigger {
  const body = issue.body ?? ''
  return {
    id: key('gitcode-issue', String(issue.number)),
    source: SOURCE,
    threads: [{ source: SOURCE, id: gitcodeThreadId(issue.number, false) }],
    actor: { source: SOURCE, id: issue.login },
    human: isHumanGitcodeLogin({ login: issue.login, ...(issue.userType ? { type: issue.userType } : {}) }) && !sameName(issue.login, agent),
    at: issue.createdAt,
    text: `${issue.title}\n\n${body}`,
    ...(mentions(body, agent) ? { addressed: 'mention' as const } : {}),
    channel: gitcodeChannel(issue.number, issue.url, undefined, false),
    ...(issue.url ? { url: issue.url } : {}),
    meta: { number: issue.number, isPr: false, kind: 'issue' },
  }
}

/** A newly opened GitCode pull request's title and description (used in non-delegated mode, aligned with GitHub's `pullTrigger`). */
export function gitcodePullTrigger(pull: GitcodeOpened, agent: string): Trigger {
  const body = pull.body ?? ''
  return {
    id: key('gitcode-pull', String(pull.number)),
    source: SOURCE,
    threads: [{ source: SOURCE, id: gitcodeThreadId(pull.number, true) }],
    actor: { source: SOURCE, id: pull.login },
    human: isHumanGitcodeLogin({ login: pull.login, ...(pull.userType ? { type: pull.userType } : {}) }) && !sameName(pull.login, agent),
    at: pull.createdAt,
    text: `${pull.title}\n\n${body}`,
    ...(mentions(body, agent) ? { addressed: 'mention' as const } : {}),
    channel: gitcodeChannel(pull.number, pull.url, undefined, true),
    ...(pull.url ? { url: pull.url } : {}),
    meta: { number: pull.number, isPr: true, prAuthor: pull.login, kind: 'pull' },
  }
}

/** One comment or inline review note that may mention the agent. `pr` selects pull-request thread & rules. */
export function gitcodeCommentTrigger(note: GitcodeNote, number: number, pr: boolean, agent: string, author?: string, kind: 'conversation' | 'inline' = 'conversation'): Trigger {
  const place = kind === 'inline' ? inlineHeader(note) : ''
  const text = [place, note.body].filter(Boolean).join('\n\n')
  return {
    id: key('gitcode-comment', pr ? 'pull' : 'issue', String(number), String(note.id), note.at),
    source: SOURCE,
    threads: [{ source: SOURCE, id: gitcodeThreadId(number, pr) }],
    actor: { source: SOURCE, id: note.login },
    human: isHumanGitcodeLogin({ login: note.login, ...(note.userType ? { type: note.userType } : {}) }) && !sameName(note.login, agent),
    at: note.at,
    text,
    ...(mentions(note.body, agent) ? { addressed: 'mention' as const } : {}),
    channel: gitcodeChannel(number, note.url, note.id, pr, note.discussionId),
    ...(note.url ? { url: note.url } : {}),
    meta: {
      number,
      isPr: pr,
      commentId: note.id,
      kind,
      ...(author ? { prAuthor: author } : {}),
      ...(note.path ? { path: note.path, line: note.line ?? null } : {}),
      ...(note.inReplyTo !== undefined ? { inReplyTo: note.inReplyTo } : {}),
      ...(note.discussionId ? { discussionId: note.discussionId } : {}),
    },
  }
}
