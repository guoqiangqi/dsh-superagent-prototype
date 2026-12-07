/** Deterministic pre-review PR specification gate and concurrent open-PR file conflict warning. */
import type { ConflictingPullMatch } from '../../analysis/corpus.ts'
import type { PrCheckSettings } from './settings.ts'

export const PR_CHECK_MARKER = '<!-- dsh-superagent-pr-check -->'
const DISCLOSURE = 'This is by an automated agent, not a human.'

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
  conflicts: readonly ConflictingPullMatch[]
  settings: PrCheckSettings
  authorTrustTier?: string
  authorScore?: number
}): PrCheckResult {
  const { title, body, changedPaths, conflicts, settings, authorTrustTier, authorScore } = input
  const failures: string[] = []
  const warnings: string[] = []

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

  // 7. Developer-profile risk alignment (restricted authors receive stricter enforcement & explicit maintainer notice)
  if (authorTrustTier === 'restricted') {
    warnings.push(`提交者当前开发者画像处于受限等级（\`restricted\`${authorScore !== undefined ? `，信用分 ${authorScore}` : ''}），建议维护者重点复核变更安全性。`)
  }

  const passed = failures.length === 0
  const blocked = !passed && (settings.blockReviewOnFail || authorTrustTier === 'restricted')

  let comment: string | undefined
  if (!passed || warnings.length > 0) {
    const lines = [
      DISCLOSURE,
      '',
      passed ? '### PR 前置检查通过（附风险提醒）' : '### PR 前置规范检查未通过',
      '',
    ]
    if (failures.length) {
      lines.push('**待修正项：**', ...failures.map(f => `- ${f}`), '')
      if (blocked) {
        lines.push('为节省评审与 CI 算力，已暂缓多专家自动评审；请修正上述问题并更新 PR 后自动重检。', '')
      }
    }
    if (warnings.length) {
      lines.push('**协作与风险提醒：**', ...warnings.map(w => `- ${w}`), '')
    }
    lines.push(PR_CHECK_MARKER)
    comment = lines.join('\n')
  }

  return { passed, blocked, failures, warnings, conflicts: activeConflicts, ...(comment ? { comment } : {}) }
}
