import type { HostPrecheckRules } from '../bridges/sa-runtime-host.ts'
import { isValidGovernanceMarkerId } from './desensitize.ts'
import { parseTimestampMs } from './workflow-presentation.ts'

type Comment = {
  readonly id?: number | string
  readonly actor: string
  readonly text: string
  readonly at?: string
  readonly state?: string
  readonly reviewState?: string
  readonly replyTo?: unknown
  readonly inReplyTo?: unknown
}

export function issueCheckLabels(rules?: HostPrecheckRules) {
  return {
    failed: rules?.issueCheckFailedLabel?.toLowerCase() || 'issue-check-failed',
    passed: rules?.issueCheckPassedLabel?.toLowerCase() || 'issue-check-passed',
  }
}

/** The checker can edit a previous comment in place. Only its current, top-level report counts. */
export function latestIssueReport(comments: readonly Comment[], bot: string) {
  if (!bot?.trim()) return undefined
  const login = bot.toLowerCase()
  return comments.filter(c => c.actor?.toLowerCase() === login && c.replyTo == null && c.inReplyTo == null
    && !/^(pending|draft|dismissed|deleted)$/i.test(c.reviewState ?? c.state ?? '')
    && /\n<!-- dsh-superagent-issue-check -->$/.test(c.text.trim()))
    .sort((a, b) => parseTimestampMs(b.at) - parseTimestampMs(a.at)
      || String(b.id ?? '').localeCompare(String(a.id ?? ''), 'en', { numeric: true }))[0]
}

export function publishedIssueCheck(comments: readonly Comment[], bot: string) {
  const latest = latestIssueReport(comments, bot)
  if (!latest) return undefined

  // Accept only the direct disclosure or the exact approval wrapper from renderConfirmedPublicComment.
  const text = latest.text.trim()
  const header = /^(?:<!-- dsh-superagent-confirm:(\S+) -->\r?\n> )?This is by an automated agent, not a human\.\r?\n/.exec(text)
  if (!header || (header[1] && !isValidGovernanceMarkerId(header[1]))) return undefined

  // Check the first table row, never examples later in the report.
  const [title, columns, divider, result] = text.slice(header[0].length).split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const heading = /^### 提交内容(?:规范性)?检查：(未通过|通过)$/.exec(title ?? '')
  if (!heading || columns !== '| 检查项 | 检查结果 |' || divider !== '| --- | --- |') return undefined
  const row = /^\| \*\*Issue 规范性检查（issue-check）\*\* \| \*\*(未通过|通过)(?:（[^|*]+）)?\*\* \|$/.exec(result ?? '')
  if (!row || row[1] !== heading[1]) return undefined
  return row[1] === '通过' ? 'passed' : 'failed'
}
