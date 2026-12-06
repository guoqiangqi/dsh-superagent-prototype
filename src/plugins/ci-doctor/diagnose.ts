/** Deterministic + optional-LLM CI failure classifier (flaky infra vs real code failure) and diagnosis renderer. */
import { cleanSummary, extractSignals } from '../../analysis/normalize.ts'
import type { CiDoctorSettings } from './settings.ts'

export const CI_DOCTOR_MARKER = '<!-- dsh-superagent-ci-doctor -->'
const DISCLOSURE = 'This is by an automated agent, not a human.'

export type CiFailureKind = 'flaky_infra' | 'code_failure'

export interface CiDiagnosis {
  kind: CiFailureKind
  shouldRerun: boolean
  shouldWakeWorker: boolean
  summary: string
  errorSignals: string[]
  comment: string
}

const FLAKY_PATTERNS: readonly RegExp[] = [
  /(?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|socket\s+hang\s+up|network\s+timeout)/i,
  /(?:502\s+Bad\s+Gateway|503\s+Service\s+Unavailable|504\s+Gateway\s+Timeout|rate\s+limit\s+exceeded)/i,
  /(?:runner\s+lost\s+communication|failed\s+to\s+pull\s+image|registry\s+unavailable|flaky)/i,
  /(?:The\s+hosted\s+runner\s+lost|canceled\s+due\s+to\s+timeout)/i,
]

const CODE_PATTERNS: readonly RegExp[] = [
  /(?:error\s+TS\d+|SyntaxError|TypeError|ReferenceError|AssertionError|FAIL\s+tests\/|vitest|eslint|lint\s+failed|build\s+failed|compilation\s+error)/i,
]

/** Classifies a CI failure log/summary into transient infra flake vs code defect and produces an actionable PR comment. */
export function diagnoseCiFailure(input: {
  number: number
  summary: string
  priorReruns: number
  isAgentPr: boolean
  settings: CiDoctorSettings
  llmAdvice?: string
}): CiDiagnosis {
  const { number, summary, priorReruns, isAgentPr, settings, llmAdvice } = input
  const sig = extractSignals('', summary)
  const looksCode = CODE_PATTERNS.some(p => p.test(summary))
  const looksFlaky = !looksCode && FLAKY_PATTERNS.some(p => p.test(summary))
  const kind: CiFailureKind = looksFlaky ? 'flaky_infra' : 'code_failure'

  const shouldRerun = kind === 'flaky_infra' && settings.autoRerunFlaky && priorReruns < settings.maxReruns
  const shouldWakeWorker = kind === 'code_failure' && settings.autoWakeWorker && isAgentPr

  const excerpt = cleanSummary(summary, 500)
  const lines = [
    DISCLOSURE,
    '',
    kind === 'flaky_infra' ? '### CI 失败诊断：疑似基础设施/网络抖动' : '### CI 失败诊断：疑似代码/测试错误',
    '',
  ]

  if (kind === 'flaky_infra') {
    lines.push(
      shouldRerun
        ? `检测到 PR #${number} 的 CI 失败特征偏向偶发网络/环境抖动，已自动触发第 ${priorReruns + 1}/${settings.maxReruns} 次失败任务重跑。`
        : `检测到 PR #${number} 的 CI 失败特征偏向偶发环境抖动（已达自动重跑上限或未开启自动重跑），建议手动 Re-run。`,
    )
  } else {
    lines.push(`检测到 PR #${number} 的 CI 失败属于编译、静态检查或单元测试报错：`)
    if (sig.errors.length) {
      lines.push('', `- **关键错误特征**：${sig.errors.slice(0, 5).map(e => `\`${e}\``).join('、')}`)
    }
    if (sig.paths.length) {
      lines.push(`- **涉及文件**：${sig.paths.slice(0, 5).map(p => `\`${p}\``).join('、')}`)
    }
    if (llmAdvice) {
      lines.push('', `**修复建议：**\n${llmAdvice}`)
    }
    if (shouldWakeWorker) {
      lines.push('', '已自动通知关联执行器（Worker）根据上述报错尝试自愈修复并重新推送。')
    }
  }

  if (excerpt) {
    lines.push('', `> 摘要：${excerpt}`)
  }
  lines.push('', CI_DOCTOR_MARKER)

  return {
    kind,
    shouldRerun,
    shouldWakeWorker,
    summary: excerpt,
    errorSignals: sig.errors,
    comment: lines.join('\n'),
  }
}
