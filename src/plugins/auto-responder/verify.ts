/** Issue validity verification, read-only source-code root-cause attribution, and optional sandbox reproduction formatting. */
import { z } from 'zod'
import { parseJsonObject } from '../../analysis/judge.ts'
import { cleanSummary } from '../../analysis/normalize.ts'
import { formatGovernanceReport } from '../../analysis/report.ts'
import type { CorpusItem, ScoredCandidate } from '../../analysis/retrieve.ts'

export const ISSUE_VERIFY_MARKER = '<!-- dsh-superagent-issue-verify -->'

export const VALIDITY_VERDICTS = ['valid', 'already_fixed', 'expected_behavior', 'out_of_scope', 'needs_more_info'] as const
export type ValidityVerdict = typeof VALIDITY_VERDICTS[number]

export interface SandboxVerificationOutcome {
  status: 'reproduced' | 'not_reproduced' | 'skipped' | 'error'
  exitCode?: number
  output?: string
}

export interface IssueVerificationDraft {
  verdict: ValidityVerdict
  confidence: 'high' | 'medium' | 'low'
  summary: string
  rootCause: string
  suspectFiles: string[]
  relatedPrs: number[]
  reproduction?: SandboxVerificationOutcome
}

const SAFE_SANDBOX_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TERM', 'TMPDIR', 'HOME', 'USER', 'NODE_ENV'] as const

/**
 * Builds a credential-free minimal environment for optional reproduction commands.
 * Never passes `...process.env` (which holds platform write tokens and LLM API keys)
 * and never injects untrusted user-authored `ISSUE_TITLE` into shell variables.
 */
export function sanitizedSandboxEnv(issueNumber: number, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = { ISSUE_NUMBER: String(issueNumber) }
  for (const key of SAFE_SANDBOX_ENV_KEYS) {
    const val = baseEnv[key]
    if (typeof val === 'string' && val.length > 0) env[key] = val
  }
  return env
}

/** Redacts common token, API key, Bearer, env-assignment, and URL credential patterns from sandbox output. */
export function redactSandboxOutput(raw: string): string {
  return raw
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [REDACTED]')
    .replace(/([A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|AUTH|COOKIE|CREDENTIAL)[A-Z0-9_]*\s*[=:]\s*)([^\s'"`]+)/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi, '$1[REDACTED]:[REDACTED]@')
}

export function verdictLabel(verdict: ValidityVerdict): string {
  switch (verdict) {
    case 'valid': return 'confirmed'
    case 'already_fixed': return 'already-fixed'
    case 'expected_behavior': return 'question'
    case 'out_of_scope': return 'invalid'
    case 'needs_more_info': return 'needs-confirmation'
  }
}

const VERDICT_TITLE: Record<ValidityVerdict, string> = {
  valid: '已确认有效（Confirmed）',
  already_fixed: '疑似已在最新代码修复（Already Fixed）',
  expected_behavior: '属于预期行为或配置问题（Expected Behavior）',
  out_of_scope: '超出本仓库职责范围（Out of Scope）',
  needs_more_info: '需补充信息确认（Needs Confirmation）',
}

type IssueContext = Pick<CorpusItem, 'title' | 'body' | 'labels'>

export function isDocumentationIssue(issue: IssueContext): boolean {
  if (issue.labels.some(label => /^(?:kind[/: -])?(?:docs?|documentation|文档)$/i.test(label))) return true
  if (/文档反馈|文档规范|文档纠错|错别字|用词|措辞|\btypo\b/i.test(issue.title)) return true
  if (/报错|失败|崩溃|异常|错误码|\b(?:error|failure|crash|exception)\b/i.test(issue.title)) return false
  return /文档|指南|手册|教程|开发资料|\.md\b|\b(?:docs?|documentation)\b/i.test(issue.title)
    || (/体验需求|experience request/i.test(issue.title) && /开发资料|docs\/[\w./-]+\.md\b/i.test(issue.body))
}

export function missingEvidenceAdvice(draft: IssueVerificationDraft, current?: IssueContext): string {
  const documentation = current ? isDocumentationIssue(current)
    : /(?:文档|指南|用词|措辞|\bdocs\/|\.md\b)/i.test([draft.summary, draft.rootCause, ...draft.suspectFiles].join(' '))
  return documentation
    ? '请维护者先根据原帖提供的位置核对文档和相关规范。若仍无法定位，请作者只补充尚缺的文档版本、章节或原文片段。'
    : '请按上述提示补充尚缺的复现步骤、环境信息或错误日志，方便维护者定位问题。'
}

export const DOCUMENTATION_GUIDANCE = '这是文档反馈。请按原文保留路径、下划线和行号。区分作者引用与已核实的文件内容，证据不足时说明缺少的文档依据，避免重复索要原帖已有的信息或无关的运行日志。'

export function issueVerificationPrompt(input: {
  current: CorpusItem
  docSnippets?: readonly { path: string; excerpt: string }[]
  sourceSnippets: readonly { path: string; excerpt: string }[]
  recentMerged: readonly CorpusItem[]
  resolved: readonly ScoredCandidate[]
  sandbox?: SandboxVerificationOutcome
}): string {
  const { current, docSnippets = [], sourceSnippets, recentMerged, resolved, sandbox } = input
  const docs = docSnippets.map(d => `[Doc ${d.path}]\n${cleanSummary(d.excerpt, 600)}`).join('\n\n')
  const sources = sourceSnippets.map(s => `[Source ${s.path}]\n${cleanSummary(s.excerpt, 1400)}`).join('\n\n')
  const merged = recentMerged.map(pr => `- PR #${pr.number}: ${pr.title}`).join('\n')
  const refs = resolved.map(c => `- ${c.item.pull ? 'PR' : 'Issue'} #${c.item.number} (${c.item.state}): ${c.item.title}`).join('\n')
  const sandboxBlock = sandbox && sandbox.status !== 'skipped'
    ? `status=${sandbox.status}${sandbox.exitCode !== undefined ? ` exitCode=${sandbox.exitCode}` : ''}\n${cleanSummary(sandbox.output ?? '', 800)}`
    : '未执行'

  return [
    '你是开源社区的资深维护者与缺陷分诊专家。请严格基于下面给出的 Issue 内容、仓库文档知识库、只读源码片段、近期已合入 PR 及可选沙箱复现结果，完成两件事：',
    '1. 判断该 Issue 的实质有效性（verdict）：',
    '   - "valid": 问题或需求成立，值得维护者继续跟进；',
    '   - "already_fixed": 依据源码或近期已合入 PR，该问题大概率已在最新主干修复；',
    '   - "expected_behavior": 依据源码逻辑或文档规范，属于预期行为或用户配置误用；',
    '   - "out_of_scope": 明显属于外部依赖、本地环境问题或其他仓库职责；',
    '   - "needs_more_info": 现有证据不足以判定有效性。',
    '2. 若提供了源码片段，给出简明、准确的只读源码归因（root_cause 与 suspect_files）；严禁编造未在上下文中出现的文件路径或 PR 编号。',
    ...(isDocumentationIssue(current) ? [DOCUMENTATION_GUIDANCE] : []),
    '只输出一个 JSON 对象，格式如下：',
    '{"verdict":"valid"|"already_fixed"|"expected_behavior"|"out_of_scope"|"needs_more_info","confidence":"high"|"medium"|"low","summary":"一句话有效性判定结论","root_cause":"源码级初步归因（无则空字符串）","suspect_files":["src/foo.ts"],"related_prs":[12]}',
    '',
    `[当前 Issue #${current.number}]`,
    `Title: ${current.title}`,
    `Body: ${cleanSummary(current.body, 1400, true)}`,
    '',
    docs ? `[仓库文档知识库]\n${docs}` : '[仓库文档知识库]\n无',
    '',
    sources ? `[只读源码片段]\n${sources}` : '[只读源码片段]\n无',
    '',
    merged ? `[近期关联已合入 PR]\n${merged}` : '[近期关联已合入 PR]\n无',
    '',
    refs ? `[历史已解决参考]\n${refs}` : '[历史已解决参考]\n无',
    '',
    `[沙箱复现验证]\n${sandboxBlock}`,
  ].join('\n')
}

const RawVerificationSchema = z.object({
  verdict: z.enum(VALIDITY_VERDICTS).default('needs_more_info'),
  confidence: z.enum(['high', 'medium', 'low']).default('low'),
  summary: z.string().default(''),
  root_cause: z.string().default(''),
  suspect_files: z.array(z.string()).default([]),
  related_prs: z.array(z.union([z.number(), z.string()])).default([]),
})

export function parseIssueVerification(
  raw: string,
  allowedPrs: readonly number[],
  sandbox?: SandboxVerificationOutcome,
): IssueVerificationDraft | null {
  const parsed = parseJsonObject(raw, RawVerificationSchema)
  if (!parsed) return null
  const summary = parsed.summary.trim()
  if (!summary) return null
  const allowedPrSet = new Set(allowedPrs)
  return {
    verdict: parsed.verdict,
    confidence: parsed.confidence,
    summary,
    rootCause: parsed.root_cause.trim(),
    suspectFiles: [...new Set(parsed.suspect_files.map(s => s.trim()).filter(Boolean))].slice(0, 6),
    relatedPrs: [...new Set(parsed.related_prs.map(Number).filter(n => allowedPrSet.has(n)))].slice(0, 6),
    ...(sandbox ? { reproduction: sandbox } : {}),
  }
}

export function formatIssueVerificationComment(draft: IssueVerificationDraft, current?: IssueContext): string {
  const details: string[] = []
  if (draft.rootCause) details.push(`**源码归因分析**：${draft.rootCause}`)
  if (draft.suspectFiles.length) details.push(`**关联源码位置**：${draft.suspectFiles.map(f => `\`${f}\``).join('、')}`)
  if (draft.relatedPrs.length) details.push(`**相关已合入 PR**：${draft.relatedPrs.map(n => `#${n}`).join('、')}`)
  if (draft.reproduction && draft.reproduction.status !== 'skipped') {
    const statusLabel = draft.reproduction.status === 'reproduced'
      ? `已复现（退出码：${draft.reproduction.exitCode ?? 1}）`
      : draft.reproduction.status === 'not_reproduced'
        ? '当前主干未复现（退出码：0）'
        : '执行异常/超时'
    details.push(`**沙箱复现验证**：${statusLabel}（原始命令输出仅留存本地控制面，不直接外发公开评论）`)
  }
  return formatGovernanceReport({
    heading: 'Issue 有效性验证与归因分析',
    checkName: 'Issue 有效性验证（issue-verify）',
    result: `AI Hypothesis：${VERDICT_TITLE[draft.verdict]}（置信度：${draft.confidence}）`,
    summary: draft.summary,
    details,
    nextStep: draft.verdict === 'needs_more_info' ? missingEvidenceAdvice(draft, current) : '若以上归因已解答您的疑问，欢迎直接关闭本 Issue；如需继续排查，请补充上下文以便维护者进一步处理。',
    note: '以上结论属于 AI 辅助推断建议（Hypothesis），最终有效性裁决与关单操作以仓库维护者确认为准。',
    marker: ISSUE_VERIFY_MARKER,
  })
}
