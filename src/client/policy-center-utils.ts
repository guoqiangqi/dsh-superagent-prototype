/**
 * Pure Policy Center helpers:
 * - Lossless AST-preserving `community-policy.yaml` form merge (never wipes unmodeled YAML keys or comments);
 * - Multi-field row provenance & clamping resolution (accurately distinguishes repo YAML overrides that were clamped);
 * - Lightweight line diff & pending draft preview formatting.
 */
import { parseDocument } from 'yaml'

export type EgressMode = 'off' | 'shadow' | 'draft' | 'auto'

export interface CommunityFormState {
  communityName: string
  allowedRepos: string
  lockedAdmins: string
  maxEgressMode: '' | EgressMode
  maxBurst: string
  /** Hard floor (`locked_floors.require_ci_for_merge`): forces CI before merge across ALL repos. */
  enforceRequireCiForMerge: boolean
  enforceGuardEnabled: boolean
  // Community fallback defaults (`defaults:` block) applied when a repo has no `.community-workflow/policy.yaml`
  defGuardEnabled: boolean
  defGuardBurst: string
  defGuardRoster: 'none' | 'maintainers' | 'owners' | 'either'
  defMaxPending: string
  defScenarios: Record<string, '' | EgressMode>
  defDedupEnabled: boolean
  defDedupThreshold: string
  defIssueCheckEnabled: boolean
  defPrCheckEnabled: boolean
  defVerifyEnabled: boolean
  defVerifyValidity: boolean
  defVerifyAttribution: boolean
  defTriageEnabled: boolean
  defWfRoster: 'maintainers' | 'owners' | 'either'
  defWfPrByPath: boolean
  defWfFallbackRoot: boolean
  /** Fallback default (`defaults.business.workflow.require_ci_for_merge`): default for repos without YAML. */
  defWfRequireCi: boolean
  defRevEnabled: boolean
  defRevRoster: 'maintainers' | 'owners' | 'either'
  defRevMaxFiles: string
  defCiEnabled: boolean
  defStaleEnabled: boolean
  defStaleDays: string
  defStaleCloseDays: string
}

export interface PolicyFieldComparisonLike {
  readonly field: string
  readonly module: string
  readonly effective: unknown
  readonly inherited: unknown
  readonly override?: unknown
  readonly origin: string
  readonly clamped: boolean
}

export function splitCsv(text: string): string[] {
  return text.split(/[\n,]/).map(s => s.trim()).filter(Boolean)
}

const DEFAULT_COMMUNITY_YAML_HEADER = [
  '# ============================================================================',
  '# community-policy.yaml — 社区安全硬底线与无规则文件兜底默认规则 (L-Org · v2)',
  '# 生效顺序：平台红线 > 社区底线 > 仓库 YAML > 社区兜底',
  '# ============================================================================',
  'version: 2',
  'kind: CommunityPolicy',
  'community_name: default-community',
  'locked_floors:',
  '  floor_plugins:',
  '    - intake-guard',
  'defaults: {}',
  '',
].join('\n')

/**
 * Merges UI form values into an existing `community-policy.yaml` document using YAML AST nodes
 * so comments, key order, and unmodeled fields (e.g. extra `floor_plugins`, `attention.module_fallbacks`,
 * `trusted_bots`, `pr_check` sub-options) are preserved without loss.
 */
export function mergeCommunityYamlFromForm(existingYaml: string, form: CommunityFormState): string {
  const source = existingYaml.trim() ? existingYaml : DEFAULT_COMMUNITY_YAML_HEADER
  let doc = parseDocument(source, { keepSourceTokens: false })
  if (doc.errors.length > 0 || !doc.contents || typeof doc.toJS() !== 'object' || Array.isArray(doc.toJS())) {
    doc = parseDocument(DEFAULT_COMMUNITY_YAML_HEADER, { keepSourceTokens: false })
  }

  const repos = splitCsv(form.allowedRepos)
  const admins = splitCsv(form.lockedAdmins)
  const burstFloor = form.maxBurst.trim() === '' ? NaN : Number(form.maxBurst)
  const defBurst = Math.max(1, Math.round(Number(form.defGuardBurst) || 10))
  const defPending = Math.max(1, Math.round(Number(form.defMaxPending) || 5))
  const defThreshold = Math.min(1, Math.max(0.1, Number(form.defDedupThreshold) || 0.78))
  const defRevMax = Math.max(1, Math.round(Number(form.defRevMaxFiles) || 50))
  const defStaleWarn = Math.max(7, Math.round(Number(form.defStaleDays) || 60))
  const defStaleClose = Math.max(1, Math.round(Number(form.defStaleCloseDays) || 14))

  doc.setIn(['version'], 2)
  doc.setIn(['kind'], 'CommunityPolicy')
  doc.setIn(['community_name'], form.communityName.trim() || 'default-community')
  if (repos.length > 0) doc.setIn(['allowed_roster_repos'], repos)
  else doc.deleteIn(['allowed_roster_repos'])

  // Preserve any custom floor_plugins already configured in YAML while ensuring `intake-guard` stays locked
  const existingFloorsRaw = doc.getIn(['locked_floors', 'floor_plugins'])
  const existingFloorList: string[] = Array.isArray(existingFloorsRaw)
    ? existingFloorsRaw.map(v => String(v).trim()).filter(Boolean)
    : existingFloorsRaw && typeof (existingFloorsRaw as { toJSON?: () => unknown }).toJSON === 'function'
      ? ((existingFloorsRaw as { toJSON: () => unknown[] }).toJSON() ?? []).map(v => String(v).trim()).filter(Boolean)
      : []
  const mergedFloorPlugins = existingFloorList.includes('intake-guard')
    ? existingFloorList
    : ['intake-guard', ...existingFloorList]
  doc.setIn(['locked_floors', 'floor_plugins'], mergedFloorPlugins)

  if (form.maxEgressMode) doc.setIn(['locked_floors', 'max_egress_mode'], form.maxEgressMode)
  else doc.deleteIn(['locked_floors', 'max_egress_mode'])

  if (Number.isFinite(burstFloor) && burstFloor >= 1) doc.setIn(['locked_floors', 'max_burst_limit_per_10m'], Math.round(burstFloor))
  else doc.deleteIn(['locked_floors', 'max_burst_limit_per_10m'])

  doc.setIn(['locked_floors', 'require_ci_for_merge'], form.enforceRequireCiForMerge)
  doc.setIn(['locked_floors', 'enforce_guard_enabled'], form.enforceGuardEnabled)

  if (admins.length > 0) doc.setIn(['locked_floors', 'locked_admins'], admins)
  else doc.deleteIn(['locked_floors', 'locked_admins'])

  // Community fallback defaults (`defaults:`)
  doc.setIn(['defaults', 'service', 'ingress', 'guard', 'enabled'], form.defGuardEnabled)
  doc.setIn(['defaults', 'service', 'ingress', 'guard', 'trust_roster'], form.defGuardRoster)
  doc.setIn(['defaults', 'service', 'ingress', 'guard', 'burst_limit_per_10m'], defBurst)

  for (const [scenarioId, mode] of Object.entries(form.defScenarios)) {
    if (mode) doc.setIn(['defaults', 'service', 'egress', 'scenarios', scenarioId], mode)
    else doc.deleteIn(['defaults', 'service', 'egress', 'scenarios', scenarioId])
  }
  const scenariosNode = doc.getIn(['defaults', 'service', 'egress', 'scenarios']) as { items?: unknown[] } | undefined
  if (scenariosNode && Array.isArray(scenariosNode.items) && scenariosNode.items.length === 0) {
    doc.deleteIn(['defaults', 'service', 'egress', 'scenarios'])
  }

  doc.setIn(['defaults', 'service', 'egress', 'attention', 'max_pending_per_maintainer'], defPending)

  doc.setIn(['defaults', 'business', 'dedup', 'enabled'], form.defDedupEnabled)
  doc.setIn(['defaults', 'business', 'dedup', 'similarity_threshold'], defThreshold)
  doc.setIn(['defaults', 'business', 'issue', 'check', 'enabled'], form.defIssueCheckEnabled)
  doc.setIn(['defaults', 'business', 'issue', 'auto_responder', 'enabled'], form.defVerifyEnabled)
  doc.setIn(['defaults', 'business', 'issue', 'auto_responder', 'verify_validity'], form.defVerifyValidity)
  doc.setIn(['defaults', 'business', 'issue', 'auto_responder', 'source_attribution'], form.defVerifyAttribution)
  doc.setIn(['defaults', 'business', 'issue', 'triage_label', 'enabled'], form.defTriageEnabled)
  doc.setIn(['defaults', 'business', 'pr_check', 'enabled'], form.defPrCheckEnabled)
  doc.setIn(['defaults', 'business', 'workflow', 'roster'], form.defWfRoster)
  doc.setIn(['defaults', 'business', 'workflow', 'pr_by_path'], form.defWfPrByPath)
  doc.setIn(['defaults', 'business', 'workflow', 'fallback_to_root'], form.defWfFallbackRoot)
  doc.setIn(['defaults', 'business', 'workflow', 'require_ci_for_merge'], form.defWfRequireCi)
  doc.setIn(['defaults', 'business', 'review', 'enabled'], form.defRevEnabled)
  doc.setIn(['defaults', 'business', 'review', 'roster'], form.defRevRoster)
  doc.setIn(['defaults', 'business', 'review', 'max_files'], defRevMax)
  doc.setIn(['defaults', 'business', 'ci_doctor', 'enabled'], form.defCiEnabled)
  doc.setIn(['defaults', 'business', 'stale', 'enabled'], form.defStaleEnabled)
  doc.setIn(['defaults', 'business', 'stale', 'days_before_stale'], defStaleWarn)
  doc.setIn(['defaults', 'business', 'stale', 'days_before_close'], defStaleClose)

  return doc.toString({ lineWidth: 120 })
}

export interface GroupProvenanceSummary {
  readonly origin: string
  readonly clamped: boolean
  readonly hasRepoYamlConfig: boolean
  readonly clampedHint?: string
}

function fmtShortVal(v: unknown): string {
  if (typeof v === 'boolean') return v ? '开启' : '关闭'
  if (Array.isArray(v)) return v.length ? v.join(', ') : '空'
  return String(v)
}

/**
 * Resolves provenance and clamping accurately across a multi-field matrix row.
 * Recognizes when a repository YAML explicitly configured a value even if L-Org/L-Sys clamped it!
 */
export function resolveGroupProvenance(
  fields: readonly string[],
  comparisons: readonly PolicyFieldComparisonLike[] | undefined,
  provenance: Readonly<Record<string, string>> | undefined,
): GroupProvenanceSummary {
  const matchedComps = fields
    .map(f => comparisons?.find(c => c.field === f))
    .filter((c): c is PolicyFieldComparisonLike => Boolean(c))

  const clampedComp = matchedComps.find(c => c.clamped)
  const clamped = Boolean(clampedComp)
  const hasRepoYamlConfig = fields.some(f => {
    const comp = comparisons?.find(c => c.field === f)
    const orig = comp?.origin ?? provenance?.[f]
    return orig === 'l-repo-yaml' || comp?.override !== undefined
  })

  const origins = fields.map(f => comparisons?.find(c => c.field === f)?.origin ?? provenance?.[f] ?? 'panel')
  const origin = origins.includes('circuit')
    ? 'circuit'
    : origins.includes('l-sys')
      ? 'l-sys'
      : clamped
        ? (clampedComp?.origin ?? 'l-org')
        : origins.includes('l-repo-yaml')
          ? 'l-repo-yaml'
          : origins.includes('l-org')
            ? 'l-org'
            : (origins[0] ?? 'panel')

  const clampedHint = clampedComp && clampedComp.override !== undefined
    ? `原配置 ${fmtShortVal(clampedComp.override)} → 钳制为 ${fmtShortVal(clampedComp.effective)}`
    : undefined

  return {
    origin,
    clamped,
    hasRepoYamlConfig,
    ...(clampedHint ? { clampedHint } : {}),
  }
}

export interface DiffLine {
  readonly kind: 'add' | 'del' | 'ctx'
  readonly text: string
}

/** Lightweight LCS-free line diff suitable for policy YAML inspection (<500 lines). */
export function computeLineDiff(beforeText: string, afterText: string): readonly DiffLine[] {
  const a = beforeText.replace(/\r\n/g, '\n').split('\n')
  const b = afterText.replace(/\r\n/g, '\n').split('\n')
  if (a.length === b.length && a.every((l, i) => l === b[i])) return []

  const n = a.length
  const m = b.length
  // Standard DP LCS table (YAML files are tiny, typically < 150 lines)
  if (n * m > 250_000) {
    return [
      ...a.slice(0, 40).map(text => ({ kind: 'del' as const, text })),
      ...b.slice(0, 40).map(text => ({ kind: 'add' as const, text })),
    ]
  }
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }
  const full: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      full.push({ kind: 'ctx', text: a[i]! })
      i++; j++
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      full.push({ kind: 'del', text: a[i]! })
      i++
    } else {
      full.push({ kind: 'add', text: b[j]! })
      j++
    }
  }
  while (i < n) full.push({ kind: 'del', text: a[i++]! })
  while (j < m) full.push({ kind: 'add', text: b[j++]! })

  // Keep only changed lines plus 1 line of context around them for crisp readability
  const keep = new Uint8Array(full.length)
  for (let k = 0; k < full.length; k++) {
    if (full[k]!.kind !== 'ctx') {
      if (k > 0) keep[k - 1] = 1
      keep[k] = 1
      if (k + 1 < full.length) keep[k + 1] = 1
    }
  }
  return full.filter((_, k) => keep[k] === 1)
}

export interface DraftPreviewSummary {
  readonly targetLabel: string
  readonly opLabel: string
  readonly bodyPreview: string
  readonly lineCommentCount: number
}

export function extractDraftPreview(draft: {
  readonly kind?: string
  readonly payload?: Readonly<Record<string, unknown>>
}): DraftPreviewSummary {
  const p = draft.payload ?? {}
  const num = typeof p.targetNumber === 'number' ? p.targetNumber : (typeof p.number === 'number' ? p.number : undefined)
  const isPull = Boolean(p.isPull)
  const targetLabel = num ? `${isPull ? 'PR' : 'Issue'} #${num}` : ''
  const op = typeof p.op === 'string' ? p.op : (draft.kind ?? 'draft')
  const post = (p.post && typeof p.post === 'object') ? (p.post as Record<string, unknown>) : undefined
  const lineComments = Array.isArray(post?.comments) ? post.comments : []

  let opLabel = op
  if (op === 'publishReview') opLabel = `代码评审 (${String(post?.event ?? 'COMMENT')}${lineComments.length ? ` · ${lineComments.length} 条行级意见` : ''})`
  else if (op === 'comment' || op === 'post_comment') opLabel = '发表评论'
  else if (op === 'setLabels' || op === 'set_labels') opLabel = '同步标签'
  else if (op === 'addAssignee' || op === 'assign_reviewer') opLabel = '指派责任人'
  else if (op === 'closeIssue' || op === 'closePull') opLabel = '关闭工单'

  const rawBody = typeof p.body === 'string'
    ? p.body
    : typeof post?.body === 'string'
      ? post.body
      : Array.isArray(p.labels)
        ? `标签：${p.labels.map(String).join(', ')}`
        : typeof p.assignee === 'string'
          ? `指派对象：@${p.assignee}`
          : typeof p.login === 'string'
            ? `指派对象：@${p.login}`
            : ''
  const cleaned = rawBody
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^\s*>\s*This is by an automated agent,\s*not a human\.\s*/gim, '')
    .trim()
  const bodyPreview = cleaned.length > 360 ? `${cleaned.slice(0, 360)}…` : cleaned

  return {
    targetLabel,
    opLabel,
    bodyPreview,
    lineCommentCount: lineComments.length,
  }
}
