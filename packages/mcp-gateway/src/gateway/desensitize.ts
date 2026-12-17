/**
 * Shared public-output desensitization, secret scanning, and deterministic governance comment
 * rendering utilities (`SA-COMP-02` & `SA-COMP-05`).
 */
import type { PrecheckFinding } from '../types.ts'

export const SECRET_RULE_DEFS: readonly { readonly code: string; readonly regex: RegExp }[] = [
  {
    code: 'GITHUB_OR_GITCODE_TOKEN',
    regex: /\b(?:(?:ghp|gho|glpat)[_-][A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_]{16,}|github_pat-[A-Za-z0-9_-]{12,})/g,
  },
  {
    code: 'GENERIC_API_SECRET_KEY',
    regex: /\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/g,
  },
  {
    code: 'PRIVATE_KEY_HEADER',
    regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|$)/g,
  },
  {
    code: 'HARDCODED_CREDENTIAL_ASSIGNMENT',
    regex: /(?<![A-Za-z0-9_])['"]?(?:api_key|apikey|secret_key|access_token|password)['"]?\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{8,}['"]?/gi,
  },
]

const INTERNAL_METRIC_PATTERNS: readonly RegExp[] = [
  /['"]?\b(?:trust_score|trust_tier|trustTier|raw_weighted_score|rawWeightedScore|advisory_score|advisoryScore|preferred_bonus|preferredBonus|redline_triggered|redlineTriggered|talent_cultivation|talentCultivation|eligible_for_candidate_committer|eligibleForCandidateCommitter|review_depth_policy|reviewDepthPolicy|overall_score|overallScore|vit_score|vitScore|anti_abuse|anti_gaming|hold_manual_review|block_compile|rejected_at_gate|suspected_points_farmer|redline_restricted_account|D[1-4]_[a-z0-9_]+|T[1-8](?:\.[0-9]+[a-z]?)?_[a-z0-9_]+|S[1-6]_[a-z0-9_]+)\b['"]?(?:\s*(?:[:=]|\bis\b)\s*(?:"[^"\r\n]{1,80}"|'[^'\r\n]{1,80}'|-?\d+(?:\.\d+)?|[A-Za-z0-9._/-]+))?/gi,
  /['"]?\b(?:T[1-8]?|D[1-4])\b['"]?\s*[:=]\s*['"]?(?:\d{1,3}(?:\.\d+)?|null|N\/A)['"]?/g,
  /(?:信用分|信任分层|可信得分|内部评分|反刷(?:单)?阈值)(?:\s*[:=为是]?\s*\d+(?:\.\d+)?)?/gi,
]

const INTERNAL_SUBTREE_KEY_REGEX =
  /['"]?\b(?:dimensions\b['"]?\s*:\s*\{(?=\s*['"]?(?:D[1-4]|T[1-8])_[a-z0-9_]+)|(?:D[1-4]_[a-z0-9_]+|T[1-8](?:\.[0-9]+[a-z]?)?_[a-z0-9_]+|S[1-6]_[a-z0-9_]+)\b['"]?\s*:\s*\{)/gi

const SAFE_MARKER_ID_REGEX = /^(?!.*--)[A-Za-z0-9._:-]{1,80}$/
const CANONICAL_AGENT_DISCLOSURE = '> This is by an automated agent, not a human.'

function cloneRegex(rx: RegExp): RegExp {
  return new RegExp(rx.source, rx.flags)
}

/** Scans text for credential patterns and emits fixed error codes with ZERO raw match echo. */
export function scanTextForSecrets(
  text: string,
  scopeKind: 'BODY_SECRET' | 'PR_DIFF_SECRET',
): readonly PrecheckFinding[] {
  if (!text) return []
  const out: PrecheckFinding[] = []
  const locationLabel = scopeKind === 'BODY_SECRET' ? '标题或正文描述' : '本地新增代码行'
  for (const rule of SECRET_RULE_DEFS) {
    if (cloneRegex(rule.regex).test(text)) {
      out.push({
        severity: 'blocking',
        code: `${scopeKind}_${rule.code}`,
        message: `${locationLabel}命中疑似硬编码密钥或凭据特征（规则 ${rule.code}，已脱敏零原文回显），提交后将被安全门禁拦截。`,
        remediation: '请立即移除敏感凭据文本，改用环境变量或脱敏占位符，并轮换已暴露的密钥。',
      })
    }
  }
  return out
}

/** Checks whether text contains internal reputation/anti-spam metrics or raw secrets unsuitable for public threads. */
export function detectPublicDesensitizationViolation(
  text: string,
): { readonly violated: boolean; readonly reason?: 'internal_metric' | 'raw_secret' } {
  if (!text) return { violated: false }
  for (const pattern of INTERNAL_METRIC_PATTERNS) {
    if (cloneRegex(pattern).test(text)) {
      return { violated: true, reason: 'internal_metric' }
    }
  }
  for (const rule of SECRET_RULE_DEFS) {
    if (cloneRegex(rule.regex).test(text)) {
      return { violated: true, reason: 'raw_secret' }
    }
  }
  return { violated: false }
}

function redactStructuredInternalSubtrees(input: string): string {
  const rx = cloneRegex(INTERNAL_SUBTREE_KEY_REGEX)
  let cursor = 0
  const parts: string[] = []
  let match: RegExpExecArray | null
  while ((match = rx.exec(input)) !== null) {
    if (match.index < cursor) continue
    parts.push(input.slice(cursor, match.index))
    const openBraceIdx = match.index + match[0].length - 1
    let i = openBraceIdx
    let depth = 0
    let inString: '"' | "'" | null = null
    let escaped = false
    for (; i < input.length; i++) {
      const ch = input[i]
      if (inString) {
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === inString) {
          inString = null
        }
        continue
      }
      if (ch === '"' || ch === "'") {
        inString = ch
      } else if (ch === '{') {
        depth += 1
      } else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          i += 1
          break
        }
      }
    }
    parts.push('[REDACTED_INTERNAL_METRIC]')
    cursor = i
    rx.lastIndex = cursor
  }
  if (cursor === 0) return input
  parts.push(input.slice(cursor))
  return parts.join('')
}

function redactSensitiveFields(sanitized: string): string {
  for (const rule of SECRET_RULE_DEFS) {
    sanitized = sanitized.replace(cloneRegex(rule.regex), '[REDACTED_SECRET]')
  }
  sanitized = redactStructuredInternalSubtrees(sanitized)
  for (const pattern of INTERNAL_METRIC_PATTERNS) {
    sanitized = sanitized.replace(cloneRegex(pattern), '[REDACTED_INTERNAL_METRIC]')
  }
  return sanitized
}

/** The original thread is Markdown. Preserve its layout and confirmed publication markers. */
export function redactThreadText(text: string): string {
  const publicText = text.replace(/<!--[\s\S]*?(?:-->|$)/g, marker => {
    const id = /^<!-- dsh-superagent-confirm:(\S+) -->$/.exec(marker)?.[1]
    return (id && isValidGovernanceMarkerId(id)) || SA_TRUSTED_PLUGIN_MARKERS.includes(marker) ? marker : ''
  })
  return redactSensitiveFields(publicText)
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[REDACTED_SECRET]')
    .replace(/['"]?\b(?:trustScore|burnoutRisk|burnout_risk|activeWipWeighted|active_wip_weighted|loadHeadroom|load_headroom|capacityVerified|capacity_verified|maintainerWorkload|maintainer_workload|workload)\b['"]?(?:\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^,\s}]+))?/gi, '[REDACTED_INTERNAL_METRIC]')
    .replace(/(?:^|(?<=[\s"'\x60(]))(?:\/(?:Users|home|root|private|var|tmp)\/|[A-Za-z]:[\\/])[^\s"'\x60)]*/g, '[REDACTED_PATH]')
}

/** Redacts secrets and internal reputation metrics from CI/sandbox diagnostic snippets before contributor display. */
export function redactDiagnosticText(rawText: string, maxChars = 280): string {
  if (!rawText) return ''
  let sanitized = rawText.replace(/<!--[\s\S]*?-->/g, ' ')
  sanitized = redactSensitiveFields(sanitized)
  sanitized = sanitized.replace(/\s+/g, ' ').trim()
  return sanitized.length > maxChars ? `${sanitized.slice(0, maxChars - 1)}…` : sanitized
}

export function isValidGovernanceMarkerId(markerId: string): boolean {
  return SAFE_MARKER_ID_REGEX.test(markerId)
}

/**
 * Exact canonical SA plugin HTML markers required for in-place comment updates
 * (e.g. `issue-check` updating its own failure comment to passed after the author edits the Issue).
 * Only verbatim matches from the trusted original SA draft payload are preserved; all other HTML comments are stripped.
 */
const SA_TRUSTED_PLUGIN_MARKERS: readonly string[] = [
  '<!-- dsh-superagent-issue-check -->',
  '<!-- dsh-superagent-pr-check -->',
  '<!-- dsh-superagent-guard -->',
  '<!-- dsh-superagent-dedup -->',
  '<!-- dsh-superagent-triage -->',
  '<!-- dsh-superagent-triage-label -->',
  '<!-- dsh-superagent-auto-response -->',
  '<!-- dsh-superagent-ci-doctor -->',
  '<!-- dsh-superagent-review -->',
  '<!-- dsh-superagent-stale -->',
  '<!-- dsh-superagent-ack -->',
]

/**
 * Strips all HTML comments (including multi-character governance markers with `>` inside attributes)
 * and existing disclosure headers, then renders a canonical public governance comment (`SA-COMP-02/05`).
 * When `preserveSaMarkersFrom` is supplied (from the original SA draft payload), exact whitelisted
 * SA plugin markers are preserved at the tail so SA plugins can update their own comments in place.
 */
export function renderConfirmedPublicComment(params: {
  readonly markerId: string
  readonly rawBody: string
  readonly footerLine?: string
  readonly preserveSaMarkersFrom?: string
}): {
  readonly ok: true
  readonly renderedBody: string
} | {
  readonly ok: false
  readonly errorCode: 'INVALID_GOVERNANCE_MARKER_ID' | 'SA_COMP_05_PUBLIC_DESENSITIZATION_BLOCKED' | 'EMPTY_DRAFT_BODY'
  readonly message: string
} {
  if (!isValidGovernanceMarkerId(params.markerId)) {
    return {
      ok: false,
      errorCode: 'INVALID_GOVERNANCE_MARKER_ID',
      message: '治理动作标识包含非法字符，拒绝拼接 HTML 治理标记。',
    }
  }

  const rawCheck = detectPublicDesensitizationViolation(params.rawBody)
  if (rawCheck.violated) {
    return {
      ok: false,
      errorCode: 'SA_COMP_05_PUBLIC_DESENSITIZATION_BLOCKED',
      message: rawCheck.reason === 'raw_secret'
        ? '公开回帖包含疑似密钥或凭据特征，已被出口脱敏红线拦截（SA-COMP-05）。'
        : '公开回帖严禁包含内部信用分、信任分层或反刷单阈值字段（SA-COMP-05 脱敏红线拦截）。',
    }
  }

  // Extract ONLY exact whitelisted SA plugin markers from the trusted original SA draft payload
  const preservedMarkers = params.preserveSaMarkersFrom
    ? SA_TRUSTED_PLUGIN_MARKERS.filter(m => params.preserveSaMarkersFrom!.includes(m))
    : []
  // The verification marker must terminate the original report. Ignore markers pasted into an edit or an example.
  const original = params.preserveSaMarkersFrom?.trim()
  const verificationMarker = original?.match(/\r?\n(<!-- dsh-superagent-(?:issue-verify|auto-responder) -->)$/)?.[1]
  if (verificationMarker && original && /^(?:This is by an automated agent, not a human\.\s+)?### Issue 有效性验证与归因分析\s*\n/.test(original)) {
    preservedMarkers.push(verificationMarker)
  }

  // Strip all HTML comments and any unclosed `<!--` tail so no hidden disclosure or stale marker survives
  const withoutComments = params.rawBody
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!--[\s\S]*$/g, '')

  // Deduplicate existing visible agent disclosure lines (both quoted and plain) so canonical disclosure appears once
  const visibleLines = withoutComments
    .split(/\r?\n/)
    .filter(line => !/^>?\s*This is by an automated agent,\s*not a human\./i.test(line.trim()))
  const cleanedVisibleBody = visibleLines.join('\n').trim()

  if (!cleanedVisibleBody) {
    return {
      ok: false,
      errorCode: 'EMPTY_DRAFT_BODY',
      message: '清理治理注释与声明头后，审发正文不能为空。',
    }
  }

  const postCleanCheck = detectPublicDesensitizationViolation(cleanedVisibleBody)
  if (postCleanCheck.violated) {
    return {
      ok: false,
      errorCode: 'SA_COMP_05_PUBLIC_DESENSITIZATION_BLOCKED',
      message: '公开回帖严禁包含内部信用分、信任分层或敏感凭据字段（SA-COMP-05 脱敏红线拦截）。',
    }
  }

  const parts = [
    `<!-- dsh-superagent-confirm:${params.markerId} -->`,
    CANONICAL_AGENT_DISCLOSURE,
    '',
    cleanedVisibleBody,
  ]
  if (params.footerLine) {
    parts.push('', params.footerLine)
  }
  if (preservedMarkers.length > 0) {
    parts.push('', ...preservedMarkers)
  }

  return {
    ok: true,
    renderedBody: parts.join('\n'),
  }
}
