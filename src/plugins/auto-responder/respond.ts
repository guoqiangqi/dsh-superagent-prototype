/** Knowledge-base & resolved-history auto-response heuristics, prompt builder, and comment renderer. */
import { z } from 'zod'
import { cleanSummary } from '../../analysis/normalize.ts'
import type { CorpusItem, ScoredCandidate } from '../../analysis/retrieve.ts'
import { parseJsonObject } from '../../analysis/judge.ts'
import { DOCUMENTATION_GUIDANCE, isDocumentationIssue, missingEvidenceAdvice, type IssueVerificationDraft } from './verify.ts'

export const AUTO_RESPONDER_MARKER = '<!-- dsh-superagent-auto-responder -->'
const DISCLOSURE = 'This is by an automated agent, not a human.'

const QUESTION_OR_CONFIG_HINT = /(?:how\s+to|question|help|error|failed|cannot|can't|not\s+working|config|setup|install|如何|怎么|怎样|请问|报错|失败|无法|配置|安装|启动|\?|？)/i

export interface AutoResponseDraft {
  answerable: boolean
  confidence: 'high' | 'medium' | 'low'
  summary: string
  steps: string[]
  refNumbers: number[]
}

/** Lightweight heuristic deciding whether an Issue looks like a support/config/troubleshooting question worth auto-answering. */
export function isAutoRespondCandidate(item: Pick<CorpusItem, 'title' | 'body' | 'labels'>): boolean {
  if (item.labels.some(l => /question|support|help|faq/i.test(l))) return true
  return QUESTION_OR_CONFIG_HINT.test(`${item.title}\n${item.body.slice(0, 800)}`)
}

export function autoResponderPrompt(
  current: CorpusItem,
  resolved: readonly ScoredCandidate[],
  docSnippets: readonly { path: string; excerpt: string }[],
  verification?: IssueVerificationDraft | null,
): string {
  const refs = resolved.map((c, idx) => [
    `[Ref ${idx + 1}] ${c.item.pull ? 'PR' : 'Issue'} #${c.item.number} (${c.item.state}, score=${c.score})`,
    `Title: ${c.item.title}`,
    `Summary: ${cleanSummary(c.item.body, 500)}`,
  ].join('\n')).join('\n\n')

  const docs = docSnippets.map(d => `[Doc ${d.path}]\n${cleanSummary(d.excerpt, 600)}`).join('\n\n')
  const verifyBlock = verification
    ? [
      `verdict: ${verification.verdict} (${verification.confidence})`,
      `summary: ${verification.summary}`,
      ...(verification.rootCause ? [`rootCause: ${verification.rootCause}`] : []),
      ...(verification.suspectFiles.length ? [`suspectFiles: ${verification.suspectFiles.join(', ')}`] : []),
    ].join('\n')
    : ''

  return [
    '你是开源社区的技术支持助手。请严格基于下面给出的历史已解决 Issue/PR、仓库文档以及（如有）前置验证归因结论，判断能否给出准确、可执行的自助排查/解决方案。',
    '严禁编造不存在的命令、参数或链接。如果参考资料不足以准确回答，必须返回 `"answerable": false`。',
    ...(isDocumentationIssue(current) ? [DOCUMENTATION_GUIDANCE] : []),
    '只输出一个 JSON 对象，格式如下：',
    '{"answerable":true|false,"confidence":"high"|"medium"|"low","summary":"一句话结论","steps":["排查或解决步骤1","步骤2"],"ref_numbers":[12]}',
    '',
    `[当前 Issue #${current.number}]`,
    `Title: ${current.title}`,
    `Body: ${cleanSummary(current.body, 1200, true)}`,
    ...(verifyBlock ? ['', `[前置验证与归因结论]\n${verifyBlock}`] : []),
    '',
    refs ? `[历史已解决参考]\n${refs}` : '[历史已解决参考]\n无',
    '',
    docs ? `[仓库文档片段]\n${docs}` : '[仓库文档片段]\n无',
  ].join('\n')
}

const RawAutoResponseSchema = z.object({
  answerable: z.boolean().default(false),
  confidence: z.enum(['high', 'medium', 'low']).default('low'),
  summary: z.string().default(''),
  steps: z.array(z.string()).default([]),
  ref_numbers: z.array(z.union([z.number(), z.string()])).default([]),
})

export function parseAutoResponse(raw: string, allowedRefs: readonly ScoredCandidate[]): AutoResponseDraft | null {
  const parsed = parseJsonObject(raw, RawAutoResponseSchema)
  if (!parsed) return null
  const summary = parsed.summary.trim()
  const steps = parsed.steps.map(s => s.trim()).filter(Boolean).slice(0, 6)
  const allowedSet = new Set(allowedRefs.map(c => c.item.number))
  const refNumbers = [...new Set(parsed.ref_numbers.map(Number).filter(n => allowedSet.has(n)))]
  return { answerable: parsed.answerable, confidence: parsed.confidence, summary, steps, refNumbers }
}

const VERDICT_LABEL_ZH: Record<IssueVerificationDraft['verdict'], string> = {
  valid: '已确认有效（Confirmed）',
  already_fixed: '疑似已在最新代码修复（Already Fixed）',
  expected_behavior: '属于预期行为或配置问题（Expected Behavior）',
  out_of_scope: '超出本仓库职责范围（Out of Scope）',
  needs_more_info: '需补充信息确认（Needs Confirmation）',
}

export function formatAutoResponseComment(
  draft: AutoResponseDraft | null,
  resolved: readonly ScoredCandidate[],
  docPaths: readonly string[],
  verification?: IssueVerificationDraft | null,
  current?: Pick<CorpusItem, 'title' | 'body' | 'labels'>,
): string {
  const byNum = new Map(resolved.map(c => [c.item.number, c.item]))
  const lines = [DISCLOSURE]

  if (verification) {
    lines.push(
      '',
      '### Issue 有效性验证与归因分析',
      '',
      '| 检查项 | 检查结果 |',
      '| --- | --- |',
      `| **Issue 有效性验证（issue-verify）** | **AI Hypothesis：${VERDICT_LABEL_ZH[verification.verdict]}（置信度：${verification.confidence}）** |`,
      '',
      `- **结论说明**：${verification.summary}`,
    )
    if (verification.rootCause) lines.push(`- **源码归因分析**：${verification.rootCause}`)
    if (verification.suspectFiles.length) lines.push(`- **关联源码位置**：${verification.suspectFiles.map(f => `\`${f}\``).join('、')}`)
    if (verification.relatedPrs.length) lines.push(`- **相关已合入 PR**：${verification.relatedPrs.map(n => `#${n}`).join('、')}`)
    if (verification.reproduction && verification.reproduction.status !== 'skipped') {
      const statusLabel = verification.reproduction.status === 'reproduced'
        ? `已复现（退出码：${verification.reproduction.exitCode ?? 1}）`
        : verification.reproduction.status === 'not_reproduced'
          ? '当前主干未复现（退出码：0）'
          : '执行异常/超时'
      lines.push(`- **沙箱复现验证**：${statusLabel}（原始命令输出仅留存本地控制面，不直接外发公开评论）`)
    }
    lines.push('', '> 以上验证结论属于 AI 辅助推断建议（Hypothesis），最终有效性裁决以仓库维护者确认为准。')
  }

  if (draft && draft.answerable && draft.summary) {
    lines.push('', '### 自助排查与参考方案')
    if (!verification) {
      lines.push(
        '',
        '| 检查项 | 检查结果 |',
        '| --- | --- |',
        `| **自动首响（auto-responder）** | **已匹配知识库 / 历史参考方案（置信度：${draft.confidence}）** |`,
        '',
        `- **结论说明**：${draft.summary}`,
      )
    } else {
      lines.push('', draft.summary)
    }
    if (draft.steps.length) {
      lines.push('', ...draft.steps.map((s, i) => `${i + 1}. ${s}`))
    }
    const refLines: string[] = []
    for (const num of draft.refNumbers) {
      const item = byNum.get(num)
      if (item) refLines.push(`- ${item.pull ? 'PR' : 'Issue'} #${item.number}（状态：${item.state}）`)
    }
    for (const p of docPaths) refLines.push(`- 文档：\`${p}\``)
    if (refLines.length) {
      lines.push('', '**参考来源：**', ...refLines)
    }
  }

  const nextStep = verification
    ? verification.verdict === 'valid'
      ? '该问题/需求已通过 AI 初步有效性核验，将自动进入维护者分诊与排期；如需进一步推进方案设计或代码开发，可由负责人、维护者或管理员 @ 智能体跟进。'
      : verification.verdict === 'needs_more_info'
        ? missingEvidenceAdvice(verification, current)
        : '如确认该问题已在主干修复或超出当前仓库范围，欢迎直接关闭本 Issue；如仍有差异，请补充上下文以便维护者复核。'
    : '如果以上信息已解决您的问题，欢迎直接关闭本 Issue；如仍有疑问或需继续跟进，请补充上下文，维护者将结合上述分析继续处理。'

  lines.push(
    '',
    `**下一步建议**：${nextStep}`,
    '',
    AUTO_RESPONDER_MARKER,
  )
  return lines.join('\n')
}
