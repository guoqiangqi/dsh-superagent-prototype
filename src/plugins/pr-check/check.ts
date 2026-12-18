/** Deterministic pre-review PR specification gate and concurrent open-PR file conflict warning. */
import type { ConflictingPullMatch } from '../../analysis/corpus.ts'
import { formatGovernanceReport } from '../../analysis/report.ts'
import type { PrCheckSettings } from './settings.ts'

export const PR_CHECK_MARKER = '<!-- dsh-superagent-pr-check -->'

export interface PrCheckResult {
  passed: boolean
  blocked: boolean
  failures: string[]
  warnings: string[]
  conflicts: ConflictingPullMatch[]
  comment?: string
}

const ISSUE_REF_RE = /(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|related\s+to|关联|修复)\s*#(\d+)/i
const DCO_RE = /^Signed-off-by:\s+.+<[^>]+>/im
const SECRET_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|id_rsa|id_ed25519|.*\.pem|.*\.key|credentials\.json|secrets\.ya?ml)$/i
const INLINE_SECRET_RE = /(?:ghp_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/

/** Evaluates deterministic PR quality/security gates and concurrent file-overlap warnings before AI Review. */
export function evaluatePrCheck(input: {
  number: number
  title: string
  body: string
  changedPaths: readonly string[]
  diffLines?: number
  patches?: readonly { path: string; patch?: string }[]
  conflicts: readonly ConflictingPullMatch[]
  settings: PrCheckSettings
  authorTrustTier?: string
  authorScore?: number
}): PrCheckResult {
  const { title, body, changedPaths, patches, conflicts, settings, authorTrustTier } = input
  const failures: string[] = []
  const warnings: string[] = []

  if (settings.allowedTitlePattern && !new RegExp(settings.allowedTitlePattern).test(title)) {
    failures.push('PR 标题不符合仓库规范，请按 ' + settings.allowedTitlePattern + ' 修改。')
  }
  if (settings.maxDiffLines) {
    const lines = input.diffLines ?? patches?.reduce((sum, file) => sum + (file.patch?.match(/^[+-](?!\+\+ |-- )/gm)?.length ?? 0), 0)
    if (lines !== undefined && lines > settings.maxDiffLines) warnings.push('变更共 ' + lines + ' 行，超过 ' + settings.maxDiffLines + ' 行，建议拆分 PR。')
  }

  // 1. Description completeness
  const cleanBody = body.replace(/<!--[\s\S]*?-->/g, '').trim()
  if (settings.minDescriptionLength > 0 && cleanBody.length < settings.minDescriptionLength) {
    failures.push(`PR 描述过短（当前 ${cleanBody.length} 字符，建议至少 ${settings.minDescriptionLength} 字符，说明改动背景与验证方式）。`)
  }

  // 2. Issue reference
  if (settings.requireIssueRef && !ISSUE_REF_RE.test(`${title}\n${cleanBody}`)) {
    failures.push('未检测到关联 Issue 编号（请在描述中补充如 `Fixes #123` 或 `Refs #123`）。')
  }

  // 3. Sensitive files / inline secret leaks
  if (settings.blockSecrets) {
    const secretPaths = changedPaths.filter(p => SECRET_FILE_RE.test(p))
    if (secretPaths.length) {
      failures.push(`检测到疑似敏感文件变更：${secretPaths.slice(0, 5).map(p => `\`${p}\``).join('、')}，请移除后再提交。`)
    }
    if (INLINE_SECRET_RE.test(body)) {
      failures.push('PR 描述中检测到疑似明文密钥/私钥，请立即清除并轮换凭据。')
    }
    if (patches?.length) {
      const leakedFiles: string[] = []
      for (const file of patches) {
        if (!file.patch) continue
        const addedLines = file.patch
          .split(/\r?\n/)
          .filter(line => line.startsWith('+') && !line.startsWith('+++'))
          .join('\n')
        if (addedLines && INLINE_SECRET_RE.test(addedLines)) {
          leakedFiles.push(file.path)
        }
      }
      if (leakedFiles.length) {
        failures.push(`在代码变更文件 ${leakedFiles.slice(0, 5).map(p => `\`${p}\``).join('、')} 中检测到疑似硬编码密钥/私钥，请立即移除并轮换凭据。`)
      }
    }
  }

  // 4. DCO sign-off
  if (settings.requireDco && !DCO_RE.test(body)) {
    failures.push('缺少 DCO 签署行（请在 PR 描述中包含 `Signed-off-by: Name <email>`）。')
  }

  // 5. Large PR warning
  if (changedPaths.length > settings.maxChangedFiles) {
    warnings.push(`本次 PR 共修改 ${changedPaths.length} 个文件（超过建议上限 ${settings.maxChangedFiles}），建议拆分以加快评审与合入。`)
  }

  // 6. Concurrent open-PR conflict warning
  const activeConflicts = settings.conflictWarning ? [...conflicts] : []
  if (activeConflicts.length) {
    for (const c of activeConflicts.slice(0, 3)) {
      warnings.push(`与进行中的 PR #${c.item.number}（${c.item.title}）存在 ${c.sharedPaths.length} 个重叠文件（如 ${c.sharedPaths.slice(0, 3).map(p => `\`${p}\``).join('、')}），请注意合入顺序与潜在冲突。`)
    }
  }

  // 7. Developer-profile risk alignment (restricted authors receive stricter enforcement & neutral public review notice without leaking internal scores)
  if (authorTrustTier === 'restricted') {
    warnings.push('为保障代码库安全，本 PR 已标记为需维护者重点复核，请确保变更说明与验证步骤完整清晰。')
  }

  const passed = failures.length === 0
  const blocked = !passed && (settings.blockReviewOnFail || authorTrustTier === 'restricted')

  let comment: string | undefined
  if (!passed || warnings.length > 0) {
    const details: string[] = []
    if (failures.length) {
      details.push('**待修正项：**', ...failures.map(f => `  - ${f}`))
    }
    if (warnings.length) {
      details.push('**协作与风险提醒：**', ...warnings.map(w => `  - ${w}`))
    }
    comment = formatGovernanceReport({
      heading: passed ? 'PR 前置检查：通过（附风险提醒）' : 'PR 前置规范检查：未通过',
      checkName: 'PR 前置规范检查（pr-check）',
      result: passed ? '通过（含风险提醒）' : (blocked ? '未通过（已暂缓自动评审）' : '未通过（需补充）'),
      summary: passed
        ? '基础规范检查已通过，但检测到并发冲突或需重点复核的风险提醒。'
        : `检测到 ${failures.length} 项未满足 PR 提交规范要求。`,
      details,
      nextStep: passed
        ? '当前 PR 将继续进入分诊与代码评审流程，请作者与维护者关注上述风险提醒。'
        : (blocked
          ? '为节省评审与 CI 算力，已暂缓多专家自动评审；请修正上述问题并更新 PR 后自动重检。'
          : '请按上述待修正项补充 PR 描述或改动信息后自动重检。'),
      marker: PR_CHECK_MARKER,
    })
  }

  return { passed, blocked, failures, warnings, conflicts: activeConflicts, ...(comment ? { comment } : {}) }
}
