/**
 * Pure Policy Center helpers (ZERO external runtime dependencies so `lib/client.js`
 * never emits browser-incompatible `require(...)` calls):
 * - Lossless indentation-aware `community-policy.yaml` form merge (preserves comments & unmodeled YAML keys);
 * - Multi-field row provenance & clamping resolution (accurately distinguishes repo YAML overrides that were clamped);
 * - Lightweight line diff & pending draft preview formatting.
 */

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
  'defaults:',
  '',
].join('\n')

function lineIndent(line: string): number {
  let i = 0
  while (i < line.length && line[i] === ' ') i++
  return i
}

function isBlankOrComment(line: string): boolean {
  const t = line.trim()
  return t === '' || t.startsWith('#')
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function formatYamlScalar(val: string | number | boolean): string {
  if (typeof val === 'boolean' || typeof val === 'number') return String(val)
  if (val === '' || /[:#\[\]{},&*!?|>'"%@`]|^\s|\s$/.test(val) || /^(true|false|null|~|\d+(\.\d+)?)$/i.test(val)) {
    return JSON.stringify(val)
  }
  return val
}

function matchKeyAtIndent(line: string, key: string, indent: number): boolean {
  if (lineIndent(line) !== indent) return false
  const rest = line.slice(indent)
  const rx = new RegExp(`^(?:${escapeRegExp(key)}|"${escapeRegExp(key)}"|'${escapeRegExp(key)}')\\s*:(?:\\s|$)`)
  return rx.test(rest)
}

function blockEndIndex(lines: readonly string[], startIdx: number, parentIndent: number): number {
  let end = startIdx + 1
  while (end < lines.length) {
    const l = lines[end]!
    if (!isBlankOrComment(l) && lineIndent(l) <= parentIndent) break
    end++
  }
  // Trim trailing blank lines from the block boundary so insertions stay snug inside the parent block
  while (end > startIdx + 1 && lines[end - 1]!.trim() === '') end--
  return end
}

function parseSimpleInlineFlowMapping(inner: string): Array<[string, string]> | undefined {
  const trimmed = inner.trim()
  if (!trimmed) return []
  const entries: Array<[string, string]> = []
  let depth = 0
  let quote: '"' | "'" | null = null
  let start = 0
  const parts: string[] = []
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '{' || ch === '[') { depth++; continue }
    if (ch === '}' || ch === ']') { depth--; continue }
    if (ch === ',' && depth === 0) {
      parts.push(trimmed.slice(start, i))
      start = i + 1
    }
  }
  if (quote || depth !== 0) return undefined
  parts.push(trimmed.slice(start))
  for (const part of parts) {
    const seg = part.trim()
    if (!seg) continue
    const colon = seg.indexOf(':')
    if (colon <= 0) return undefined
    const k = seg.slice(0, colon).trim().replace(/^['"]|['"]$/g, '')
    const v = seg.slice(colon + 1).trim()
    if (!k) return undefined
    entries.push([k, v])
  }
  return entries
}

function expandInlineFlowMappingIfNeeded(lines: string[], keyIdx: number, indent: number): boolean {
  const keyLine = lines[keyIdx]!
  const m = /^(\s*(?:[a-zA-Z0-9_-]+|"[^"]+"|'[^']+')\s*):\s*\{([^}]*)\}\s*(#.*)?$/.exec(keyLine)
  if (!m) return false
  const parsed = parseSimpleInlineFlowMapping(m[2] ?? '')
  if (!parsed) return false
  const header = m[3] ? `${m[1]}: ${m[3]}` : `${m[1]}:`
  const childPad = ' '.repeat(indent + 2)
  const expanded = [header, ...parsed.map(([k, v]) => `${childPad}${k}: ${v}`)]
  lines.splice(keyIdx, 1, ...expanded)
  return true
}

function findPathRange(
  lines: string[],
  path: readonly string[],
): { readonly keyIdx: number; readonly endIdx: number; readonly indent: number } | undefined {
  let rangeStart = 0
  let rangeEnd = lines.length
  let expectedIndent = 0
  let foundIdx = -1

  for (let segIdx = 0; segIdx < path.length; segIdx++) {
    const key = path[segIdx]!
    foundIdx = -1
    for (let i = rangeStart; i < rangeEnd; i++) {
      if (matchKeyAtIndent(lines[i]!, key, expectedIndent)) {
        foundIdx = i
        break
      }
    }
    if (foundIdx === -1) return undefined
    if (segIdx < path.length - 1) {
      const prevLen = lines.length
      if (expandInlineFlowMappingIfNeeded(lines, foundIdx, expectedIndent)) {
        rangeEnd += lines.length - prevLen
      }
    }
    const nextEnd = blockEndIndex(lines, foundIdx, expectedIndent)
    if (segIdx === path.length - 1) {
      return { keyIdx: foundIdx, endIdx: nextEnd, indent: expectedIndent }
    }
    rangeStart = foundIdx + 1
    rangeEnd = nextEnd
    // Detect actual child indentation if children exist, else default +2
    let childIndent = expectedIndent + 2
    for (let i = rangeStart; i < rangeEnd; i++) {
      if (!isBlankOrComment(lines[i]!)) {
        childIndent = lineIndent(lines[i]!)
        break
      }
    }
    expectedIndent = childIndent
  }
  return undefined
}

function ensureParentBlock(
  lines: string[],
  parentPath: readonly string[],
): { readonly insertIdx: number; readonly childIndent: number } {
  if (parentPath.length === 0) {
    let idx = lines.length
    while (idx > 0 && lines[idx - 1]!.trim() === '') idx--
    return { insertIdx: idx, childIndent: 0 }
  }
  const existing = findPathRange(lines, parentPath)
  if (existing) {
    // Expand inline flow mapping if present (e.g. `defaults: {}` or `scenarios: { a: draft }`)
    if (expandInlineFlowMappingIfNeeded(lines, existing.keyIdx, existing.indent)) {
      const updatedEnd = blockEndIndex(lines, existing.keyIdx, existing.indent)
      return { insertIdx: updatedEnd, childIndent: existing.indent + 2 }
    }
    let childIndent = existing.indent + 2
    for (let i = existing.keyIdx + 1; i < existing.endIdx; i++) {
      if (!isBlankOrComment(lines[i]!)) {
        childIndent = lineIndent(lines[i]!)
        break
      }
    }
    return { insertIdx: existing.endIdx, childIndent }
  }
  const grand = ensureParentBlock(lines, parentPath.slice(0, -1))
  const key = parentPath[parentPath.length - 1]!
  const pad = ' '.repeat(grand.childIndent)
  lines.splice(grand.insertIdx, 0, `${pad}${key}:`)
  return { insertIdx: grand.insertIdx + 1, childIndent: grand.childIndent + 2 }
}

function setYamlScalar(lines: string[], path: readonly string[], value: string | number | boolean): void {
  const formatted = formatYamlScalar(value)
  const key = path[path.length - 1]!
  const existing = findPathRange(lines, path)
  if (existing) {
    const pad = ' '.repeat(existing.indent)
    lines.splice(existing.keyIdx, existing.endIdx - existing.keyIdx, `${pad}${key}: ${formatted}`)
    return
  }
  const parent = ensureParentBlock(lines, path.slice(0, -1))
  const pad = ' '.repeat(parent.childIndent)
  lines.splice(parent.insertIdx, 0, `${pad}${key}: ${formatted}`)
}

function setYamlStringList(lines: string[], path: readonly string[], items: readonly string[]): void {
  const key = path[path.length - 1]!
  const existing = findPathRange(lines, path)
  if (existing) {
    const pad = ' '.repeat(existing.indent)
    const childPad = ' '.repeat(existing.indent + 2)
    const replacement = [`${pad}${key}:`, ...items.map(it => `${childPad}- ${formatYamlScalar(it)}`)]
    lines.splice(existing.keyIdx, existing.endIdx - existing.keyIdx, ...replacement)
    return
  }
  const parent = ensureParentBlock(lines, path.slice(0, -1))
  const pad = ' '.repeat(parent.childIndent)
  const childPad = ' '.repeat(parent.childIndent + 2)
  const insertion = [`${pad}${key}:`, ...items.map(it => `${childPad}- ${formatYamlScalar(it)}`)]
  lines.splice(parent.insertIdx, 0, ...insertion)
}

function deleteYamlPath(lines: string[], path: readonly string[]): void {
  const existing = findPathRange(lines, path)
  if (!existing) return
  lines.splice(existing.keyIdx, existing.endIdx - existing.keyIdx)
}

function getYamlStringList(lines: string[], path: readonly string[]): string[] {
  const existing = findPathRange(lines, path)
  if (!existing) return []
  const keyLine = lines[existing.keyIdx]!
  const inlineMatch = /:\s*\[([^\]]*)\]/.exec(keyLine)
  if (inlineMatch?.[1]) {
    return inlineMatch[1]
      .split(',')
      .map(s => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
  }
  const out: string[] = []
  for (let i = existing.keyIdx + 1; i < existing.endIdx; i++) {
    const m = /^\s*-\s+(.+?)\s*$/.exec(lines[i]!)
    if (m?.[1]) {
      const cleaned = m[1].replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, '')
      if (cleaned) out.push(cleaned)
    }
  }
  return out
}

function isMappingBlockEmpty(lines: string[], path: readonly string[]): boolean {
  const existing = findPathRange(lines, path)
  if (!existing) return false
  for (let i = existing.keyIdx + 1; i < existing.endIdx; i++) {
    if (!isBlankOrComment(lines[i]!)) return false
  }
  return true
}

/**
 * Merges UI form values into an existing `community-policy.yaml` document in place
 * so comments, key order, and unmodeled fields (e.g. extra `floor_plugins`, `attention.module_fallbacks`,
 * `trusted_bots`, `pr_check` sub-options) are preserved without loss and with ZERO external dependencies.
 */
export function mergeCommunityYamlFromForm(existingYaml: string, form: CommunityFormState): string {
  const raw = existingYaml.trim() ? existingYaml : DEFAULT_COMMUNITY_YAML_HEADER
  const hasTopMapping = /^\s*[a-zA-Z0-9_-]+\s*:/m.test(raw)
  const lines = (hasTopMapping ? raw : DEFAULT_COMMUNITY_YAML_HEADER).replace(/\r\n/g, '\n').split('\n')

  const repos = splitCsv(form.allowedRepos)
  const admins = splitCsv(form.lockedAdmins)
  const burstFloor = form.maxBurst.trim() === '' ? NaN : Number(form.maxBurst)
  const defBurst = Math.max(1, Math.round(Number(form.defGuardBurst) || 10))
  const defPending = Math.max(1, Math.round(Number(form.defMaxPending) || 5))
  const defThreshold = Math.min(1, Math.max(0.1, Number(form.defDedupThreshold) || 0.78))
  const defRevMax = Math.max(1, Math.round(Number(form.defRevMaxFiles) || 50))
  const defStaleWarn = Math.max(7, Math.round(Number(form.defStaleDays) || 60))
  const defStaleClose = Math.max(1, Math.round(Number(form.defStaleCloseDays) || 14))

  setYamlScalar(lines, ['version'], 2)
  setYamlScalar(lines, ['kind'], 'CommunityPolicy')
  setYamlScalar(lines, ['community_name'], form.communityName.trim() || 'default-community')
  if (repos.length > 0) setYamlStringList(lines, ['allowed_roster_repos'], repos)
  else deleteYamlPath(lines, ['allowed_roster_repos'])

  // Preserve any custom floor_plugins already configured in YAML while ensuring `intake-guard` stays locked
  const existingFloors = getYamlStringList(lines, ['locked_floors', 'floor_plugins'])
  const mergedFloorPlugins = existingFloors.includes('intake-guard')
    ? existingFloors
    : ['intake-guard', ...existingFloors]
  setYamlStringList(lines, ['locked_floors', 'floor_plugins'], mergedFloorPlugins)

  if (form.maxEgressMode) setYamlScalar(lines, ['locked_floors', 'max_egress_mode'], form.maxEgressMode)
  else deleteYamlPath(lines, ['locked_floors', 'max_egress_mode'])

  if (Number.isFinite(burstFloor) && burstFloor >= 1) {
    setYamlScalar(lines, ['locked_floors', 'max_burst_limit_per_10m'], Math.round(burstFloor))
  } else {
    deleteYamlPath(lines, ['locked_floors', 'max_burst_limit_per_10m'])
  }

  setYamlScalar(lines, ['locked_floors', 'require_ci_for_merge'], form.enforceRequireCiForMerge)
  setYamlScalar(lines, ['locked_floors', 'enforce_guard_enabled'], form.enforceGuardEnabled)

  if (admins.length > 0) setYamlStringList(lines, ['locked_floors', 'locked_admins'], admins)
  else deleteYamlPath(lines, ['locked_floors', 'locked_admins'])

  // Community fallback defaults (`defaults:`)
  setYamlScalar(lines, ['defaults', 'service', 'ingress', 'guard', 'enabled'], form.defGuardEnabled)
  setYamlScalar(lines, ['defaults', 'service', 'ingress', 'guard', 'trust_roster'], form.defGuardRoster)
  setYamlScalar(lines, ['defaults', 'service', 'ingress', 'guard', 'burst_limit_per_10m'], defBurst)

  for (const [scenarioId, mode] of Object.entries(form.defScenarios)) {
    if (mode) setYamlScalar(lines, ['defaults', 'service', 'egress', 'scenarios', scenarioId], mode)
    else deleteYamlPath(lines, ['defaults', 'service', 'egress', 'scenarios', scenarioId])
  }
  if (isMappingBlockEmpty(lines, ['defaults', 'service', 'egress', 'scenarios'])) {
    deleteYamlPath(lines, ['defaults', 'service', 'egress', 'scenarios'])
  }

  setYamlScalar(lines, ['defaults', 'service', 'egress', 'attention', 'max_pending_per_maintainer'], defPending)

  setYamlScalar(lines, ['defaults', 'business', 'dedup', 'enabled'], form.defDedupEnabled)
  setYamlScalar(lines, ['defaults', 'business', 'dedup', 'similarity_threshold'], defThreshold)
  setYamlScalar(lines, ['defaults', 'business', 'issue', 'check', 'enabled'], form.defIssueCheckEnabled)
  setYamlScalar(lines, ['defaults', 'business', 'issue', 'auto_responder', 'enabled'], form.defVerifyEnabled)
  setYamlScalar(lines, ['defaults', 'business', 'issue', 'auto_responder', 'verify_validity'], form.defVerifyValidity)
  setYamlScalar(lines, ['defaults', 'business', 'issue', 'auto_responder', 'source_attribution'], form.defVerifyAttribution)
  setYamlScalar(lines, ['defaults', 'business', 'issue', 'triage_label', 'enabled'], form.defTriageEnabled)
  setYamlScalar(lines, ['defaults', 'business', 'pr_check', 'enabled'], form.defPrCheckEnabled)
  setYamlScalar(lines, ['defaults', 'business', 'workflow', 'roster'], form.defWfRoster)
  setYamlScalar(lines, ['defaults', 'business', 'workflow', 'pr_by_path'], form.defWfPrByPath)
  setYamlScalar(lines, ['defaults', 'business', 'workflow', 'fallback_to_root'], form.defWfFallbackRoot)
  setYamlScalar(lines, ['defaults', 'business', 'workflow', 'require_ci_for_merge'], form.defWfRequireCi)
  setYamlScalar(lines, ['defaults', 'business', 'review', 'enabled'], form.defRevEnabled)
  setYamlScalar(lines, ['defaults', 'business', 'review', 'roster'], form.defRevRoster)
  setYamlScalar(lines, ['defaults', 'business', 'review', 'max_files'], defRevMax)
  setYamlScalar(lines, ['defaults', 'business', 'ci_doctor', 'enabled'], form.defCiEnabled)
  setYamlScalar(lines, ['defaults', 'business', 'stale', 'enabled'], form.defStaleEnabled)
  setYamlScalar(lines, ['defaults', 'business', 'stale', 'days_before_stale'], defStaleWarn)
  setYamlScalar(lines, ['defaults', 'business', 'stale', 'days_before_close'], defStaleClose)

  const out = lines.join('\n').replace(/\n+$/, '\n')
  return out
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

/** Lightweight LCS line diff suitable for policy YAML inspection (<500 lines). */
export function computeLineDiff(beforeText: string, afterText: string): readonly DiffLine[] {
  const a = beforeText.replace(/\r\n/g, '\n').split('\n')
  const b = afterText.replace(/\r\n/g, '\n').split('\n')
  if (a.length === b.length && a.every((l, i) => l === b[i])) return []

  const n = a.length
  const m = b.length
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
