/** GitCode issues, pull requests, comments, and pipeline transitions as domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../../core/index.ts'
import { DEFAULT_GITCODE_HOST, gitcodeHost } from '../../hosting/gitcode-api.ts'
import { sameName } from '../../infra/text.ts'
import { mentions } from '../github-watch/github-trigger.ts'

export const SOURCE = 'gitcode'

const TWIN_PROVENANCE_REGEX = /<!--\s*twin-provenance:v1\s+(\{[\s\S]*?\})\s*-->/

const TwinProvenancePayloadSchema = z.object({
  upstreamRepo: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  kind: z.enum(['issue', 'pr', 'comment']).optional(),
  upstreamNumber: z.number().int().positive(),
  originalAuthor: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
  originalCreatedAt: z.string().trim().min(1).max(64).optional(),
  originalUserType: z.string().trim().min(1).max(32).optional(),
})

export type TwinProvenancePayload = z.infer<typeof TwinProvenancePayloadSchema>

export interface UnwrappedTwinProvenance {
  readonly unwrapped: boolean
  readonly effectiveLogin: string
  readonly effectiveUserType?: string
  readonly mirroredBy?: string
  readonly upstreamRepo?: string
  readonly upstreamNumber?: number
  readonly upstreamRef?: string
  readonly originalCreatedAt?: string
}

/**
 * Unwraps a `<!-- twin-provenance:v1 {...} -->` envelope ONLY when the physical AtomGit sender `rawLogin`
 * matches `trustedMirrorBots` case-exactly (`TWIN-SEC-01`) and neither `rawLogin` nor `originalAuthor`
 * collides with the agent's own login (`TWIN-SEC-03`).
 */
export function unwrapTwinProvenance(input: {
  rawLogin: string
  rawUserType?: string
  body: string | null | undefined
  agentLogin?: string
  trustedMirrorBots?: readonly string[]
}): UnwrappedTwinProvenance {
  const { rawLogin, rawUserType, body, agentLogin, trustedMirrorBots } = input
  const fallback: UnwrappedTwinProvenance = {
    unwrapped: false,
    effectiveLogin: rawLogin,
    ...(rawUserType ? { effectiveUserType: rawUserType } : {}),
  }
  if (!rawLogin || !body || !trustedMirrorBots?.length) return fallback
  // TWIN-SEC-03: Never unwrap envelopes posted by the agent's own account.
  if (agentLogin && sameName(rawLogin, agentLogin)) return fallback
  // TWIN-SEC-01: Case-exact physical sender verification against explicit whitelist.
  if (!trustedMirrorBots.includes(rawLogin)) return fallback

  const match = TWIN_PROVENANCE_REGEX.exec(body)
  if (!match?.[1]) return fallback
  let rawJson: unknown
  try { rawJson = JSON.parse(match[1]) }
  catch { return fallback }
  const parsed = TwinProvenancePayloadSchema.safeParse(rawJson)
  if (!parsed.success) return fallback
  // TWIN-SEC-03: Prevent forged or misconfigured provenance from impersonating the agent itself.
  if (agentLogin && sameName(parsed.data.originalAuthor, agentLogin)) return fallback

  return {
    unwrapped: true,
    effectiveLogin: parsed.data.originalAuthor,
    effectiveUserType: parsed.data.originalUserType ?? 'User',
    mirroredBy: rawLogin,
    upstreamRepo: parsed.data.upstreamRepo,
    upstreamNumber: parsed.data.upstreamNumber,
    upstreamRef: `${parsed.data.upstreamRepo}#${parsed.data.upstreamNumber}`,
    ...(parsed.data.originalCreatedAt ? { originalCreatedAt: parsed.data.originalCreatedAt } : {}),
  }
}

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
  provenance?: UnwrappedTwinProvenance
}

export interface GitcodeOpened {
  number: number
  title: string
  body: string | null | undefined
  login: string
  userType?: string
  createdAt: string
  url?: string
  provenance?: UnwrappedTwinProvenance
}

function provenanceMeta(prov: UnwrappedTwinProvenance | undefined): Record<string, unknown> {
  if (!prov?.unwrapped) return {}
  return {
    ...(prov.mirroredBy ? { mirroredBy: prov.mirroredBy } : {}),
    ...(prov.upstreamRepo ? { upstreamRepo: prov.upstreamRepo } : {}),
    ...(prov.upstreamNumber !== undefined ? { upstreamNumber: prov.upstreamNumber } : {}),
    ...(prov.upstreamRef ? { upstreamRef: prov.upstreamRef } : {}),
    ...(prov.originalCreatedAt ? { originalCreatedAt: prov.originalCreatedAt } : {}),
  }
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
  const effectiveLogin = issue.provenance?.unwrapped ? issue.provenance.effectiveLogin : issue.login
  const effectiveUserType = issue.provenance?.unwrapped ? issue.provenance.effectiveUserType : issue.userType
  // TWIN-SEC-02: Mirrored items never implicitly elevate `@mention` into an explicit write mandate.
  const addressed = !issue.provenance?.unwrapped && mentions(body, agent) ? { addressed: 'mention' as const } : {}
  return {
    id: key('gitcode-issue', String(issue.number)),
    source: SOURCE,
    threads: [{ source: SOURCE, id: gitcodeThreadId(issue.number, false) }],
    actor: { source: SOURCE, id: effectiveLogin },
    human: isHumanGitcodeLogin({ login: effectiveLogin, ...(effectiveUserType ? { type: effectiveUserType } : {}) }) && !sameName(effectiveLogin, agent),
    at: issue.createdAt,
    text: `${issue.title}\n\n${body}`,
    ...addressed,
    channel: gitcodeChannel(issue.number, issue.url, undefined, false),
    ...(issue.url ? { url: issue.url } : {}),
    meta: { number: issue.number, isPr: false, kind: 'issue', ...provenanceMeta(issue.provenance) },
  }
}

/** A newly opened GitCode pull request's title and description (used in non-delegated mode, aligned with GitHub's `pullTrigger`). */
export function gitcodePullTrigger(pull: GitcodeOpened, agent: string): Trigger {
  const body = pull.body ?? ''
  const effectiveLogin = pull.provenance?.unwrapped ? pull.provenance.effectiveLogin : pull.login
  const effectiveUserType = pull.provenance?.unwrapped ? pull.provenance.effectiveUserType : pull.userType
  const addressed = !pull.provenance?.unwrapped && mentions(body, agent) ? { addressed: 'mention' as const } : {}
  return {
    id: key('gitcode-pull', String(pull.number)),
    source: SOURCE,
    threads: [{ source: SOURCE, id: gitcodeThreadId(pull.number, true) }],
    actor: { source: SOURCE, id: effectiveLogin },
    human: isHumanGitcodeLogin({ login: effectiveLogin, ...(effectiveUserType ? { type: effectiveUserType } : {}) }) && !sameName(effectiveLogin, agent),
    at: pull.createdAt,
    text: `${pull.title}\n\n${body}`,
    ...addressed,
    channel: gitcodeChannel(pull.number, pull.url, undefined, true),
    ...(pull.url ? { url: pull.url } : {}),
    meta: { number: pull.number, isPr: true, prAuthor: effectiveLogin, kind: 'pull', ...provenanceMeta(pull.provenance) },
  }
}

const TWIN_CI_RECEIPT_REGEX = /<!--\s*twin-ci-receipt:v1\s+(\{[\s\S]*?\})\s*-->/

function detectCiBotCommentStatus(pr: boolean, effectiveLogin: string, body: string): { ci: true; ciConclusion: 'failure' | 'success'; jobName?: string; headSha?: string } | undefined {
  if (!pr || effectiveLogin.trim().toLowerCase() !== 'cann-robot') return undefined
  const receiptMatch = TWIN_CI_RECEIPT_REGEX.exec(body)
  if (receiptMatch?.[1]) {
    try {
      const parsed = JSON.parse(receiptMatch[1]) as { conclusion?: string; checkName?: string; headSha?: string }
      const conclusion = String(parsed.conclusion ?? '').toLowerCase()
      const jobName = typeof parsed.checkName === 'string' && parsed.checkName.trim() ? parsed.checkName.trim() : undefined
      const headSha = typeof parsed.headSha === 'string' && parsed.headSha.trim() ? parsed.headSha.trim() : undefined
      if (conclusion === 'failure' || conclusion === 'error' || conclusion === 'timed_out') {
        return { ci: true, ciConclusion: 'failure', ...(jobName ? { jobName } : {}), ...(headSha ? { headSha } : {}) }
      }
      if (conclusion === 'success' || conclusion === 'passed') {
        return { ci: true, ciConclusion: 'success', ...(jobName ? { jobName } : {}), ...(headSha ? { headSha } : {}) }
      }
      return undefined
    } catch { /* fall through to text heuristic */ }
  }
  if (/(?:FAILURE|FAILED|compile_failed|pipeline.*fail|编译失败|门禁失败|GATE-[A-Z]+-\d+)/i.test(body)) {
    const jobMatch = /(?:check|job|任务|检查项)[:：\s`|]+([A-Za-z0-9_./() -]{2,80})/i.exec(body)
    const jobName = jobMatch?.[1]?.trim() || undefined
    return { ci: true, ciConclusion: 'failure', ...(jobName ? { jobName } : {}) }
  }
  return undefined
}

/** One comment or inline review note that may mention the agent. `pr` selects pull-request thread & rules. */
export function gitcodeCommentTrigger(note: GitcodeNote, number: number, pr: boolean, agent: string, author?: string, kind: 'conversation' | 'inline' = 'conversation'): Trigger {
  const place = kind === 'inline' ? inlineHeader(note) : ''
  const text = [place, note.body].filter(Boolean).join('\n\n')
  const effectiveLogin = note.provenance?.unwrapped ? note.provenance.effectiveLogin : note.login
  const effectiveUserType = note.provenance?.unwrapped ? note.provenance.effectiveUserType : note.userType
  // TWIN-SEC-02: Mirrored comments from `twin-sync-bot` never trigger `@mention` explicit write delegation.
  const addressed = !note.provenance?.unwrapped && mentions(note.body, agent) ? { addressed: 'mention' as const } : {}
  const ciBotStatus = detectCiBotCommentStatus(pr, effectiveLogin, note.body)
  return {
    id: key('gitcode-comment', pr ? 'pull' : 'issue', String(number), String(note.id), note.at),
    source: SOURCE,
    threads: [{ source: SOURCE, id: gitcodeThreadId(number, pr) }],
    actor: { source: SOURCE, id: effectiveLogin },
    human: isHumanGitcodeLogin({ login: effectiveLogin, ...(effectiveUserType ? { type: effectiveUserType } : {}) }) && !sameName(effectiveLogin, agent),
    at: note.at,
    text,
    ...addressed,
    channel: gitcodeChannel(number, note.url, note.id, pr, note.discussionId),
    ...(note.url ? { url: note.url } : {}),
    meta: {
      number,
      isPr: pr,
      commentId: note.id,
      kind,
      ...(ciBotStatus ?? {}),
      ...(author ? { prAuthor: author } : {}),
      ...(note.path ? { path: note.path, line: note.line ?? null } : {}),
      ...(note.inReplyTo !== undefined ? { inReplyTo: note.inReplyTo } : {}),
      ...(note.discussionId ? { discussionId: note.discussionId } : {}),
      ...(note.provenance?.unwrapped ? { mirroredPassive: true } : {}),
      ...provenanceMeta(note.provenance),
    },
  }
}
