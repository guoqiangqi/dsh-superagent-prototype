/** Deterministic + gate-rules-db + optional-LLM CI failure classifier (flaky infra vs code failure vs engineering/infra fault) and diagnosis renderer. */
import { cleanSummary, extractSignals } from '../../analysis/normalize.ts'
import { formatGovernanceReport } from '../../analysis/report.ts'
import type { CiDoctorSettings } from './settings.ts'

export const CI_DOCTOR_MARKER = '<!-- dsh-superagent-ci-doctor -->'

export type CiFailureKind = 'flaky_infra' | 'code_failure' | 'eng_infra_fault'

/** Single rule match returned by the optional `@local/gate-rules-db` Cordis service (`ctx.gateRules`). */
export interface GateRuleHit {
  category: string
  categoryLabel: string
  subcategory: string
  subcategoryLabel: string
  via: 'log' | 'job' | 'override'
  pattern: string | null
  description: string
  generic?: boolean
  overriddenFrom?: string
}

/** Optional Cordis service contract exposed by `@local/gate-rules-db` (`ctx.gateRules`). */
export interface GateRulesService {
  findFirst(logText: string, opts?: { jobName?: string; includeGeneric?: boolean }): GateRuleHit | null
  match(logText: string, opts?: { jobName?: string; includeGeneric?: boolean }): GateRuleHit[]
  stats?(): { version: number | string; categories: number; subcategories: number; rules: number; invalidPatterns: number; importedAt?: string }
}

export interface CiDiagnosis {
  kind: CiFailureKind
  shouldRerun: boolean
  shouldWakeWorker: boolean
  summary: string
  errorSignals: string[]
  gateHit?: GateRuleHit
  comment: string
}

/**
 * Transient `env` / `eng` subcategories from `gate-rules-db` that are safe to auto-rerun.
 * Non-retryable `eng` / `env` faults (`config_error`, `ci_script_error`, `baseline_issue`, `api_error`, `oom`, `disk`, `dependency`)
 * are classified as `eng_infra_fault` so we neither waste CI quota rerunning them nor misroute code workers.
 */
const RETRYABLE_GATE_SUBCATEGORIES = new Set([
  'runner',
  'platform_error',
  'codecheck_service',
  'timeout',
  'network',
  'device',
  'rate_limit',
  'package_download',
  'code_download',
  'image_pull',
])

const FLAKY_PATTERNS: readonly RegExp[] = [
  /(?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|socket\s+hang\s+up|network\s+timeout)/i,
  /(?:502\s+Bad\s+Gateway|503\s+Service\s+Unavailable|504\s+Gateway\s+Timeout|rate\s+limit\s+exceeded)/i,
  /(?:runner\s+lost\s+communication|failed\s+to\s+pull\s+image|registry\s+unavailable|flaky)/i,
  /(?:The\s+hosted\s+runner\s+lost|canceled\s+due\s+to\s+timeout)/i,
]

const CODE_PATTERNS: readonly RegExp[] = [
  /(?:error\s+TS\d+|SyntaxError|TypeError|ReferenceError|AssertionError|FAIL\s+tests\/|vitest|eslint|lint\s+failed|build\s+failed|compilation\s+error)/i,
]

/** Classifies a CI failure log/summary using optional `gate-rules-db` hit first, falling back to built-in regex patterns. */
export function diagnoseCiFailure(input: {
  number: number
  summary: string
  priorReruns: number
  isAgentPr: boolean
  settings: CiDoctorSettings
  llmAdvice?: string
  gateHit?: GateRuleHit | null
}): CiDiagnosis {
  const { number, summary, priorReruns, isAgentPr, settings, llmAdvice, gateHit } = input
  const sig = extractSignals('', summary)

  let kind: CiFailureKind
  if (gateHit) {
    if (gateHit.category === 'code') kind = 'code_failure'
    else if (RETRYABLE_GATE_SUBCATEGORIES.has(gateHit.subcategory)) kind = 'flaky_infra'
    else kind = 'eng_infra_fault'
  } else {
    const looksCode = CODE_PATTERNS.some(p => p.test(summary))
    const looksFlaky = !looksCode && FLAKY_PATTERNS.some(p => p.test(summary))
    kind = looksFlaky ? 'flaky_infra' : 'code_failure'
  }

  const shouldRerun = kind === 'flaky_infra' && settings.autoRerunFlaky && priorReruns < settings.maxReruns
  const shouldWakeWorker = kind === 'code_failure' && settings.autoWakeWorker && isAgentPr

  const excerpt = cleanSummary(summary, 500)
  const heading = kind === 'flaky_infra'
    ? 'CI 失败诊断：疑似基础设施/环境抖动'
    : kind === 'eng_infra_fault'
      ? 'CI 失败诊断：疑似 CI 工程配置或硬环境故障'
      : 'CI 失败诊断：疑似代码/测试错误'
  const resultLabel = kind === 'flaky_infra'
    ? (shouldRerun ? `环境抖动（已自动触发第 ${priorReruns + 1}/${settings.maxReruns} 次重跑）` : '环境抖动（建议手动重跑）')
    : kind === 'eng_infra_fault'
      ? '工程配置 / 硬环境故障（暂缓重跑与自愈）'
      : (shouldWakeWorker ? '代码/测试错误（已唤醒 Worker 自愈）' : '代码/测试错误（需人工修复）')
  const conclusion = kind === 'flaky_infra'
    ? `检测到 PR #${number} 的 CI 失败特征偏向偶发网络/环境抖动。`
    : kind === 'eng_infra_fault'
      ? `检测到 PR #${number} 的 CI 失败属于 CI 脚本、工程配置、存量基线或环境资源类故障，重跑通常无法解决。`
      : `检测到 PR #${number} 的 CI 失败属于编译、静态检查或单元测试报错。`

  const details: string[] = []
  if (gateHit) {
    details.push(`**门禁规则归因**：\`${gateHit.categoryLabel} / ${gateHit.subcategoryLabel}\`（\`${gateHit.category}:${gateHit.subcategory}\`，命中方式：\`${gateHit.via}\`）`)
    if (gateHit.description) details.push(`**判据说明**：${gateHit.description}`)
  }
  if (kind === 'code_failure') {
    if (sig.errors.length) details.push(`**关键错误特征**：${sig.errors.slice(0, 5).map(e => `\`${e}\``).join('、')}`)
    if (sig.paths.length) details.push(`**涉及文件**：${sig.paths.slice(0, 5).map(p => `\`${p}\``).join('、')}`)
  }
  const extraBlocks: string[] = []
  if (llmAdvice) {
    extraBlocks.push(kind === 'eng_infra_fault' ? `**排查建议：**\n${llmAdvice}` : `**修复建议：**\n${llmAdvice}`)
  }
  if (excerpt) {
    extraBlocks.push(`> 摘要：${excerpt}`)
  }
  const nextStep = kind === 'flaky_infra'
    ? (shouldRerun
      ? `已自动触发第 ${priorReruns + 1}/${settings.maxReruns} 次失败任务重跑，请等待新一次 CI 结果。`
      : '已达自动重跑上限或未开启自动重跑，建议手动 Re-run 或排查环境稳定性。')
    : kind === 'eng_infra_fault'
      ? '已暂缓自动重跑与代码修复唤醒，建议由 CI/工程维护者排查处理。'
      : (shouldWakeWorker
        ? '已自动通知关联执行器（Worker）根据上述报错尝试自愈修复并重新推送。'
        : '请 PR 作者根据上述报错与涉及文件修复代码并重新推送触发 CI。')

  const comment = formatGovernanceReport({
    heading,
    checkName: 'CI 失败诊断（ci-doctor）',
    result: resultLabel,
    summary: conclusion,
    details,
    extraBlocks,
    nextStep,
    marker: CI_DOCTOR_MARKER,
  })

  return {
    kind,
    shouldRerun,
    shouldWakeWorker,
    summary: excerpt,
    errorSignals: sig.errors,
    ...(gateHit ? { gateHit } : {}),
    comment,
  }
}
