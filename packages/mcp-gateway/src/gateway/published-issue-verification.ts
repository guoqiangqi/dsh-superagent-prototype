import { ISSUE_VERDICT_TITLES } from '../../../policy-engine/src/adapters/dsh-sa/issue-verification.ts'
import type { ContributorWorkItemStatus } from '../types.ts'
import { isValidGovernanceMarkerId, redactDiagnosticText } from './desensitize.ts'
import { parseTimestampMs } from './workflow-presentation.ts'

type Report = NonNullable<ContributorWorkItemStatus['issueVerification']>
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

const titles = new Map(Object.entries(ISSUE_VERDICT_TITLES).map(([key, title]) => [String(title), key]))
titles.set('需补充信息确认', 'needs_more_info')

/** Read the bot's latest published report itself. Neither a plugin event nor a draft proves what was posted. */
export function publishedIssueVerification(comments: readonly Comment[], login: string, source: string): Report | undefined {
  if (!login?.trim()) return undefined
  const sameActor = (actor: string) => source === 'github' ? actor.toLowerCase() === login.toLowerCase() : actor === login
  const reports = comments.filter(c => {
    if (!sameActor(c.actor) || c.replyTo != null || c.inReplyTo != null
      || /^(pending|draft|dismissed|deleted)$/i.test(c.reviewState ?? c.state ?? '')) return false
    const text = c.text.trim()
    const header = /^<!-- dsh-superagent-confirm:(\S+) -->\r?\n> This is by an automated agent, not a human\.\s+/.exec(text)
    const report = header && isValidGovernanceMarkerId(header[1]!) ? text.slice(header[0].length) : text
    return /^(?:This is by an automated agent, not a human\.\s+)?### Issue 有效性验证与归因分析\s*\n/.test(report)
      && /\n<!-- dsh-superagent-(?:issue-verify|auto-responder) -->$/.test(report)
  })
  const latest = reports.sort((a, b) => parseTimestampMs(b.at) - parseTimestampMs(a.at)
    || String(b.id ?? '').localeCompare(String(a.id ?? ''), 'en', { numeric: true }))[0]
  if (!latest) return undefined

  // Only parse the result row immediately below the report heading/table, never examples or later reply sections.
  const lines = latest.text.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const start = lines.findIndex(line => line.startsWith('### Issue 有效性验证')) + 1
  const row = /^\| 检查项 \| (?:检查结果|结论) \|$/.test(lines[start] ?? '') ? start + 2 : start
  const value = lines[row] ?? ''
  const result = /^\| \*\*Issue 有效性验证（issue-verify）\*\* \| \*\*([^*|]+)\*\* \|$/.exec(value)?.[1] ?? value
  const title = result.replace(/^(?:初步判断|AI Hypothesis)[：:]\s*/, '')
    .replace(/（置信度[：:][^）]+）$/, '').replace(/\s*[（(][A-Za-z ]+[)）]$/, '').trim()
  const verdict = titles.get(title)
  if (!verdict) return undefined
  const summary = /^- \*\*结论说明\*\*[：:]\s*(.+)$/.exec(lines[row + 1] ?? '')?.[1]
  return {
    verdict: verdict === 'needs_more_info' ? 'needs_info' : verdict,
    ...(summary ? { summary: redactDiagnosticText(summary, 240) } : {}),
  }
}
