import { resolveWorkflowPluginSlot, type WorkflowStage, type WorkflowPluginSlotId } from '../../../policy-engine/src/index.ts'
import type { IndexedCommunityItem } from '../bridges/sa-runtime-host.ts'
import type { AuthorProfileSummary, CannTrustAdvisorySummary, CannTriageAdvisorySummary, CommunityRepoPlatform, DecisionEvidenceDimension, DecisionSwimlane, DecisionSwimlaneCard, ItemDecisionView, TargetDecisionTrace } from '../types.ts'
import { resolveReviewFeedback } from './review-verdict.ts'
import { effectiveItemStage } from './workflow-presentation.ts'
import { detectPublicDesensitizationViolation, redactDiagnosticText } from './desensitize.ts'

const EMPTY_TRACE: TargetDecisionTrace = { pipelineEvents: { events: [], truncated: false }, pluginCaches: [], drafts: [], decisions: [] }
const PUBLIC_PLUGINS = new Set(['issue-check', 'issue-triage-label', 'pr-check', 'ci-doctor', 'review', 'reviewer', 'stale-lifecycle'])
const PUBLIC_OUTCOMES = new Set(['passed', 'pass', 'success', 'valid', 'approved', 'changes_requested', 'commented', 'failed', 'partial_failed', 'blocked', 'ok', 'skipped'])

function isPublicPluginOutcome(plugin: string, outcome: string): boolean {
  if (!PUBLIC_PLUGINS.has(plugin)) return false
  const norm = outcome.trim().toLowerCase()
  if (PUBLIC_OUTCOMES.has(norm)) return true
  if (plugin === 'issue-triage-label' && (/^(?:kind|area|priority|sig)\/[a-z0-9._-]+$/i.test(norm) || norm === 'labeled' || norm === 'triaged')) return true
  return false
}

const DEFAULT_TRUST_AXES = [
  ['D1_identity_clarity', '身份清晰度'],
  ['D2_participation_attitude', '参与态度'],
  ['D3_delivery_quality', '交付质量'],
  ['D4_community_recognition', '社区认可度'],
] as const

const pluginTitles: Record<string, string> = {
  'intake-guard': '准入风控检查', 'intake-dedup': '同根查重与归并', 'issue-check': 'Issue 规范检查',
  'pr-check': 'PR 规范检查', 'auto-responder': '首响自动回复', 'issue-triage-label': '自动分类打标',
  'issue-verify': '有效性核验', 'ci-doctor': 'CI 故障诊断', review: 'AI 代码评审', reviewer: 'AI 代码评审',
  'stale-lifecycle': '生命周期追踪', 'dsh-contributor-trust-gate': '贡献者可信画像', 'dsh-maintainer-triage': '维护者分诊推荐',
}
const actionTitles: Record<string, string> = { post_comment: '发布回复', set_labels: '更新标签', assign_reviewer: '指派责任人', assign: '指派责任人', request_review: '指派评审人', publish_review: '代码评审', review: '代码评审', close: '关闭事项', merge: '合入变更', close_or_merge: '关闭或合入', sync_check_status: '同步检查状态', push_branch: '推送修复分支' }
const epoch = (value?: string) => { const ms = Date.parse(value ?? ''); return Number.isFinite(ms) ? ms : 0 }

const SLOT_LANES: Readonly<Partial<Record<WorkflowPluginSlotId, number>>> = {
  'issue.intake-dedup': 0,
  'issue.sandbox-repro': 1,
  'issue.triage-assign': 2,
  'issue.assisted-fix': 3,
  'pr.intake-dedup': 0,
  'pr.eval-dispatch': 1,
  'pr.code-review': 2,
  'pr.ci-orchestrator': 3,
  'pr.merge-acceptance': 4,
  'pr.delivery-closure': 4,
}

function laneIndex(value: string, kind: 'issue' | 'pr', stage?: string): number | undefined {
  const slot = slotMeta(value, kind, stage)
  if (slot.slotId && SLOT_LANES[slot.slotId] !== undefined) return SLOT_LANES[slot.slotId]
  const key = value.replaceAll('-', '_')
  if (/lifecycle|close|merge/.test(key)) return 4
  if (/intake|issue_check|issue_missing_info|pr_check|dedup|security_check/.test(key)) return 0
  if (/trust_gate/.test(key)) {
    return slotMeta('dsh-contributor-trust-gate', kind, stage).slotId === 'pr.eval-dispatch' ? 1 : 0
  }
  if (kind === 'issue') {
    if (/verify|repro/.test(key)) return 1
    if (/triage|assign|set_labels|reviewer_recommendation/.test(key)) return 2
    if (/assisted_fix|workflow_dispatch|code|review|push_branch/.test(key)) return 3
    if (/auto_responder/.test(key)) return 0
  } else {
    if (/eval_dispatch|vit/.test(key)) return 1
    if (/triage/.test(key)) return 4
    if (/review/.test(key)) return 2
    if (/ci_doctor|ci_orchestrator|ci_diagnosis|sync_check_status/.test(key)) return 3
  }
  return undefined
}
function recordLane(item: IndexedCommunityItem, record: { plugin?: string; scenarioId?: string; actionKind?: string; kind?: string }): number {
  const action = record.actionKind ?? record.kind
  // Validity verdict labels share the first-response egress scenario, but they belong on the verify capability.
  if (record.scenarioId === 'issue_auto_response' && (action === 'set_labels' || action === 'setLabels')) {
    return laneIndex('issue-verify', item.kind, item.stage) ?? (item.kind === 'issue' ? 1 : 0)
  }
  if (record.scenarioId === 'issue_auto_response' && !record.plugin) {
    return laneIndex('auto-responder', item.kind, item.stage) ?? (item.kind === 'issue' ? 1 : 0)
  }
  for (const value of [record.plugin, record.scenarioId, record.actionKind, record.kind]) {
    const lane = value ? laneIndex(value, item.kind, item.stage) : undefined
    if (lane !== undefined) return lane
  }
  return item.kind === 'pr' ? 2 : 0
}
const capabilityTitles: Record<string, string> = {
  ...pluginTitles,
  'security-check': '安全与敏感文件检查',
  'sandbox-repro': '有效性核验与复现',
  'eval-dispatch': 'PR 评估调度',
  vit: 'PR 评估调度',
  'ci-orchestrator': 'CI 故障诊断',
  'assisted-fix': '辅助修复',
  'workflow-dispatch': '辅助修复',
  'merge-acceptance': '合入验收',
  'label-governance': '自动分类打标',
  'lifecycle-close': '生命周期追踪',
}
function resolveCapabilityMeta(
  record: { plugin?: string; scenarioId?: string; actionKind?: string; kind?: string },
  itemKind: 'issue' | 'pr',
  _lane: number,
): { key: string; title: string; slotPlugin?: string } | undefined {
  const rawPlugin = record.plugin?.trim()
  if (rawPlugin) {
    const key = rawPlugin === 'reviewer' ? 'review'
      : rawPlugin === 'sandbox-repro' ? 'issue-verify'
        : rawPlugin === 'ci-orchestrator' ? 'ci-doctor'
          : rawPlugin === 'vit' ? 'eval-dispatch'
            : rawPlugin === 'workflow-dispatch' || rawPlugin === 'code' ? 'assisted-fix'
                : rawPlugin === 'assign' || rawPlugin === 'assign_reviewer' || rawPlugin === 'request_review' || rawPlugin === 'workflow-triage' ? 'dsh-maintainer-triage'
                : rawPlugin === 'close' || rawPlugin === 'close_or_merge' ? 'stale-lifecycle'
                  : rawPlugin === 'merge' ? 'merge-acceptance'
                    : rawPlugin === 'set_labels' ? (itemKind === 'pr' ? 'pr-check' : 'issue-triage-label')
                      : rawPlugin
    return { key, title: capabilityTitles[key] ?? capabilityTitles[rawPlugin] ?? rawPlugin, slotPlugin: rawPlugin }
  }
  const sc = record.scenarioId?.trim()
  const actEarly = (record.actionKind ?? record.kind ?? '').trim()
  if (sc === 'issue_auto_response' && (actEarly === 'set_labels' || actEarly === 'setLabels')) {
    return { key: 'issue-verify', title: '有效性核验', slotPlugin: 'issue-verify' }
  }
  if (sc === 'issue_missing_info') return { key: 'issue-check', title: 'Issue 规范检查', slotPlugin: 'issue-check' }
  if (sc === 'issue_root_cause_dedup') return { key: 'intake-dedup', title: '同根查重与归并', slotPlugin: 'intake-dedup' }
  if (sc === 'issue_auto_response') return { key: 'auto-responder', title: '首响自动回复', slotPlugin: 'auto-responder' }
  if (sc === 'intake_coarse_screening') {
    return itemKind === 'pr'
      ? { key: 'pr-check', title: 'PR 规范检查', slotPlugin: 'pr-check' }
      : { key: 'intake-guard', title: '准入风控检查', slotPlugin: 'intake-guard' }
  }
  if (sc === 'reviewer_recommendation') return { key: 'dsh-maintainer-triage', title: '维护者分诊推荐', slotPlugin: 'dsh-maintainer-triage' }
  if (sc === 'pr_incremental_review' || sc === 'pr_competing_selection') return { key: 'review', title: 'AI 代码评审', slotPlugin: 'review' }
  if (sc === 'pr_ci_diagnosis') return { key: 'ci-doctor', title: 'CI 故障诊断', slotPlugin: 'ci-doctor' }
  if (sc === 'stale_lifecycle') return { key: 'stale-lifecycle', title: '生命周期追踪', slotPlugin: 'stale-lifecycle' }

  const act = (record.actionKind ?? record.kind ?? '').trim()
  if (act === 'assign_reviewer' || act === 'assign' || act === 'request_review') return { key: 'dsh-maintainer-triage', title: '维护者分诊推荐', slotPlugin: 'dsh-maintainer-triage' }
  if (act === 'publish_review' || act === 'review') return { key: 'review', title: 'AI 代码评审', slotPlugin: 'review' }
  if (act === 'sync_check_status') return { key: 'ci-doctor', title: 'CI 故障诊断', slotPlugin: 'ci-doctor' }
  if (act === 'push_branch') return { key: 'assisted-fix', title: '辅助修复', slotPlugin: 'assisted-fix' }
  if (act === 'merge') return { key: 'merge-acceptance', title: '合入验收', slotPlugin: 'merge-acceptance' }
  if (act === 'close' || act === 'close_or_merge') return { key: 'lifecycle-close', title: '生命周期追踪', slotPlugin: 'stale-lifecycle' }
  if (act === 'set_labels') return { key: 'label-governance', title: itemKind === 'pr' ? 'PR 规范检查' : '自动分类打标', slotPlugin: itemKind === 'pr' ? 'pr-check' : 'issue-triage-label' }
  return undefined
}
function mergeMaintainerLabels(existing: readonly string[] | undefined, incoming: readonly string[]): readonly string[] | undefined {
  const merged = [...(existing ?? [])]
  for (const label of incoming) {
    const text = label.trim()
    if (text && !merged.includes(text)) merged.push(text)
  }
  return merged.length > 0 ? merged : undefined
}
function formatActionLabel(record: { scenarioId?: string; actionKind?: string; kind?: string }, kind: 'issue' | 'pr'): string {
  const action = record.actionKind ?? record.kind
  if (action && actionTitles[action]) return actionTitles[action]!
  return recordTitle(record, kind)
}
function recordTitle(record: { scenarioId?: string; actionKind?: string; kind?: string }, kind: 'issue' | 'pr'): string {
  const action = record.actionKind ?? record.kind
  if (record.scenarioId === 'pr_incremental_review' && (!action || action === 'post_comment')) return '代码评审'
  if (action && actionTitles[action]) return actionTitles[action]!
  const lane = laneIndex(record.scenarioId ?? '', kind)
  const titles = kind === 'pr'
    ? ['规范检查', '评估调度', '代码评审', 'CI 编排', '事项闭环']
    : ['规范检查', '沙箱复现', '分诊指派', '辅助修复', '事项闭环']
  return titles[lane ?? 0]!
}
function decisionAction(d: TargetDecisionTrace['decisions'][number]): string | undefined {
  return d.actionKind ?? (/^egress:([a-z_]+)$/.exec(d.trigger)?.[1])
}
function outcomeSummary(outcome: string, detail?: string): string {
  if (detail?.trim() && !/^(ok|pass|passed|success)$/i.test(detail.trim())) {
    const cleaned = detail
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<details[\s\S]*?<\/details>/gi, ' ')
      .replace(/\|[^\n]*\|/g, ' ')
      .replace(/^#+\s*/gm, '')
      .replace(/\*\*/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned) return cleaned
  }
  const norm = outcome.trim().toLowerCase()
  const known: Record<string, string> = {
    passed: '检查已通过', pass: '检查已通过', success: '检查已通过', valid: '核验有效',
    verified: '有效性核验通过', confirmed: '问题已确认复现', reproduced: '问题已在沙箱复现',
    out_of_scope: '经核验超出本仓范围', invalid: '经核验为无效报告', needs_info: '需补充信息后确认',
    already_fixed: '疑似已在最新代码修复', expected_behavior: '属于预期行为或配置问题',
    unreproducible: '暂未复现，待进一步确认', not_reproducible: '暂未复现，待进一步确认', duplicate: '命中历史重复问题',
    approved: '评审明确批准', changes_requested: '评审要求修改', commented: '已发布评审评论，尚无明确批准结论',
    held_draft: '结果已生成，待维护者审发', failed: '执行或发布失败', partial_failed: '部分检查执行失败',
    blocked: '检查未通过', ok: '检查已完成', skipped: '已按规则跳过', labeled: '已完成自动分类打标', triaged: '已完成自动分诊打标',
  }
  if (known[norm]) return known[norm]!
  if (/^(?:kind|area|priority|sig)\//i.test(outcome.trim())) return `已自动分类打标：${outcome.trim()}`
  return '已记录执行结果'
}
function fillEmptyLanes(swimlanes: readonly DecisionSwimlane[]): DecisionSwimlane[] {
  return swimlanes.map(lane => ({ ...lane, cards: lane.cards.length ? lane.cards : [{ id: `${lane.id}-unknown`, title: '尚未观测', level: 'repository', authority: 'System', status: 'unknown', summary: '未找到该阶段的执行记录', evidence: [] }] }))
}
const publicText = (text: string): string => {
  const safe = redactDiagnosticText(text, 2000)
    .replace(/dsh-contributor-trust-gate|dsh-maintainer-triage|intake-guard|intake-dedup|auto-responder/gi, '[已隐藏]')
    .replace(/\b(?:D[1-4](?:_\w+)?|T[1-8](?:[._]\w+)?|S[1-6](?:_\w+)?|burnoutRisk|burnout_risk|activeWipWeighted|active_wip_weighted|loadHeadroom|load_headroom|capacityVerified|capacity_verified|trustScore|advisoryScore|advisory_score|preferredBonus|preferred_bonus|redlineTriggered|redline_triggered|talentCultivation|talent_cultivation|eligibleForCandidateCommitter|eligible_for_candidate_committer|reviewDepthPolicy|review_depth_policy)\b/gi, '[已隐藏]')
  return detectPublicDesensitizationViolation(safe).violated ? '内容已脱敏' : safe
}
function sanitizeStrings<T>(value: T): T {
  if (typeof value === 'string') return publicText(value) as T
  if (Array.isArray(value)) return value.map(sanitizeStrings) as T
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeStrings(v)])) as T
  return value
}
function slotMeta(pluginId: string, kind: 'issue' | 'pr', stage?: string) {
  const slot = resolveWorkflowPluginSlot(pluginId, {
    kind,
    ...(stage && /^(?:I[0-3]|P[0-8])$/.test(stage) ? { stage: stage as WorkflowStage } : {}),
  })
  return slot ? { slotId: slot.slotId, slotDisplayName: slot.displayName } : {}
}
function lanes(item: IndexedCommunityItem, trace: TargetDecisionTrace, full: boolean): DecisionSwimlane[] {
  const titles = item.kind === 'pr'
    ? ['PR 准入查重', 'PR 评估调度', 'AI 代码检视', 'CI 智能编排', 'PR 合入验收与交付闭环']
    : ['Issue 准入查重', 'Issue 沙箱复现', 'Issue 分诊派单', 'Issue 辅助修复', '验收与交付闭环']
  const subtitles = item.kind === 'pr'
    ? ['社区准入', '评估调度', '代码检视', 'CI 编排', '合入闭环']
    : ['社区准入', '沙箱复现', '分诊派单', '辅助修复', '事项闭环']
  const result: { id: string; title: string; subtitle: string; cards: DecisionSwimlaneCard[] }[] = titles.map((title, i) => ({ id: `lane-${i}`, title, subtitle: subtitles[i]!, cards: [] }))
  const events = (trace.pipelineEvents?.events ?? []).filter(e => full || isPublicPluginOutcome(e.plugin, e.outcome))
  const latestEvents = [...events].sort((a, b) => epoch(b.createdAt) - epoch(a.createdAt) || b.id - a.id)
    .filter((event, index, all) => all.findIndex(e => e.plugin === event.plugin) === index)
  const laneCardIndex = new Map<string, number>()
  const sameCapability = (laneIdx: number, capKey: string, title: string): number | undefined => {
    const keyed = laneCardIndex.get(`${laneIdx}:${capKey}`)
    if (keyed !== undefined) return keyed
    if (!title || title === '尚未观测' || title === '检查记录') return undefined
    const titled = result[laneIdx]!.cards.findIndex(card => card.title === title)
    return titled >= 0 ? titled : undefined
  }
  const registerCard = (laneIdx: number, capKey: string, card: DecisionSwimlaneCard): number => {
    const mapKey = `${laneIdx}:${capKey}`
    const existingIdx = sameCapability(laneIdx, capKey, card.title)
    if (existingIdx !== undefined) {
      const cur = result[laneIdx]!.cards[existingIdx]!
      result[laneIdx]!.cards[existingIdx] = {
        ...cur,
        status: cur.status === 'unknown' || cur.status === 'idle' ? card.status : cur.status,
        ...(mergeMaintainerLabels(cur.maintainerLabels, card.maintainerLabels ?? [])
          ? { maintainerLabels: mergeMaintainerLabels(cur.maintainerLabels, card.maintainerLabels ?? []) }
          : {}),
        evidence: [...cur.evidence, ...card.evidence, { key: card.id, label: card.title, evidence: card.summary }],
      }
      laneCardIndex.set(mapKey, existingIdx)
      return existingIdx
    }
    const idx = result[laneIdx]!.cards.push(card) - 1
    laneCardIndex.set(mapKey, idx)
    return idx
  }
  for (const event of latestEvents) {
    if (!full && !PUBLIC_PLUGINS.has(event.plugin)) continue
    const slot = full ? slotMeta(event.plugin, item.kind, item.stage) : {}
    const feedback = /^(review|reviewer)$/.test(event.plugin) ? trace.prReviewFeedback : undefined
    const feedbackTime = Math.max(0, ...(feedback?.findings.map(f => epoch(f.updatedAt)) ?? []))
    const pendingForHead = item.state === 'open' && trace.reviewPendingForHead && /^(review|reviewer)$/.test(event.plugin)
      && /^(approved|changes_requested|commented|failed|partial_failed)$/.test(event.outcome)
    const newerFeedback = feedback && !/^(failed|partial_failed)$/.test(event.outcome)
      && (/^(approved|changes_requested|commented)$/.test(event.outcome) || feedbackTime > epoch(event.createdAt))
    const outcome = newerFeedback ? feedback.verdict : event.outcome
    const targetLane = laneIndex(event.plugin, item.kind, item.stage) ?? 0
    const resolvedDraft = full && outcome === 'held_draft' && (trace.drafts ?? []).some(d =>
      recordLane(item, d) === targetLane && d.status !== 'pending' && epoch(d.resolvedAt) >= epoch(event.createdAt))
    const meta = resolveCapabilityMeta({ plugin: event.plugin }, item.kind, targetLane)
    const rawDetail = newerFeedback ? feedback.summary : event.detail
    const fallbackDetail = !rawDetail?.trim()
      ? (event.plugin === 'intake-dedup' && /^(accept|allow|pass|passed|ok)$/i.test(outcome)
          ? '已检索历史语料库，未命中高置信度同根重复单，判定为独立新事项'
          : event.plugin === 'intake-guard' && /^(allow|pass|passed|ok)$/i.test(outcome)
            ? '提交频次、垃圾内容与安全注入检查均通过'
            : event.plugin === 'issue-check' && /^(pass|passed|ok|success)$/i.test(outcome)
              ? 'Issue 标题前缀与模板必填章节校验均已通过'
              : event.plugin === 'pr-check' && /^(pass|passed|ok|success)$/i.test(outcome)
                ? 'PR 分支、路径与规范模板校验均已通过'
                : '')
      : ''
    const effectiveSummaryText = pendingForHead
      ? '提交已更新，等待最新代码评审'
      : resolvedDraft
        ? '历史评审草稿已处理'
        : full
          ? outcomeSummary(outcome, rawDetail || fallbackDetail)
          : publicText(outcomeSummary(outcome))
    registerCard(targetLane, meta?.key ?? event.plugin, { id: `event-${event.id}`, title: pluginTitles[event.plugin] ?? meta?.title ?? '检查记录', ...slot, level: 'plugin', authority: 'System',
      status: pendingForHead ? 'idle' : (newerFeedback ? outcome === 'changes_requested' : event.blocked) || /^(failed|partial_failed)$/.test(outcome) ? 'blocked' : outcome === 'held_draft' ? (item.state === 'open' && !resolvedDraft ? 'pending_approval' : 'skipped') : /skip/.test(outcome) ? 'skipped' : /running|pending/.test(outcome) ? 'running' : 'done',
      summary: effectiveSummaryText,
      updatedAt: newerFeedback && feedbackTime > epoch(event.createdAt) ? new Date(feedbackTime).toISOString() : event.createdAt,
      evidence: full ? [
        { key: 'plugin', label: '执行插件与结论', evidence: `${event.plugin} · ${outcome}` },
        ...(rawDetail?.trim() || fallbackDetail ? [{ key: 'detail', label: '核心判定依据', evidence: redactDiagnosticText(rawDetail?.trim() || fallbackDetail, 1200) }] : []),
        ...events.filter(e => e.plugin === event.plugin && (e.id !== event.id || outcome !== event.outcome || pendingForHead)).map(e => ({ key: `event-${e.id}`, label: '历史执行记录', evidence: `${e.createdAt} · ${e.outcome}${e.detail?.trim() ? ` · ${redactDiagnosticText(e.detail, 1200)}` : ''}` })),
      ] : [] })
  }
  const verification = trace.publishedIssueVerification
  if (!full && item.kind === 'issue' && verification) {
    registerCard(1, 'issue-verify', { id: 'published-issue-verify', title: pluginTitles['issue-verify']!, level: 'plugin', authority: 'System',
      status: ['out_of_scope', 'invalid', 'needs_info'].includes(verification.verdict) ? 'blocked' : 'done',
      summary: publicText('初步判断：' + outcomeSummary(verification.verdict)),
      evidence: verification.summary ? [{ key: 'public-verification', label: '公开核验说明', evidence: publicText(verification.summary) }] : [] })
  }
  if (item.kind === 'issue' && !events.some(e => e.plugin === 'issue-check') && item.labels.some(l => /^(issue-check-passed|issue-check-failed)$/.test(l))) {
    const failed = item.labels.includes('issue-check-failed')
    registerCard(0, 'issue-check', { id: 'public-issue-check', title: pluginTitles['issue-check']!, level: 'plugin', authority: 'System', status: failed ? 'blocked' : 'done', summary: failed ? '公开标签显示规范检查未通过或存在冲突' : '公开标签显示规范检查已通过', evidence: [] })
  }
  if (item.kind === 'pr' && !events.some(e => e.plugin === 'pr-check') && item.labels.some(l => /^(pr-check-passed|pr-check-failed)$/.test(l))) {
    const failed = item.labels.includes('pr-check-failed')
    registerCard(0, 'pr-check', { id: 'public-pr-check', title: pluginTitles['pr-check']!, level: 'plugin', authority: 'System', status: failed ? 'blocked' : 'done', summary: failed ? '公开标签显示 PR 规范检查未通过或存在冲突' : '公开标签显示 PR 规范检查已通过', evidence: [] })
  }
  const feedback = trace.prReviewFeedback
  if (item.kind === 'pr' && item.state === 'open' && trace.reviewPendingForHead && !events.some(e => /^(review|reviewer)$/.test(e.plugin))) {
    registerCard(2, 'review', { id: 'awaiting-review', title: pluginTitles.review!, level: 'plugin', authority: 'System', status: 'idle', summary: '提交已更新，等待最新代码评审', evidence: [] })
  }
  if (item.kind === 'pr' && !events.some(e => /^(review|reviewer)$/.test(e.plugin)) && feedback) {
    registerCard(2, 'review', { id: 'public-review', title: pluginTitles.review!, level: 'plugin', authority: 'System', status: feedback.verdict === 'changes_requested' ? 'blocked' : 'done', summary: publicText(outcomeSummary(feedback.verdict)), evidence: [{ key: 'public-review', label: '公开评审结论', evidence: full ? feedback.summary : publicText(feedback.summary) }] })
  }
  if (full) {
    for (const cache of trace.pluginCaches ?? []) {
      const raw = cache.result && typeof cache.result === 'object' ? cache.result as Record<string, unknown> : {}
      const evidence = ['verdict', 'summary', 'reason', 'outcome'].flatMap(key => typeof raw[key] === 'string' && (raw[key] as string).trim()
        ? [{ key: `cache-${key}`, label: '缓存依据', evidence: redactDiagnosticText(raw[key] as string, 1200) }] : [])
      if (!evidence.length) continue
      const slot = slotMeta(cache.plugin, item.kind, item.stage)
      const eventIds = new Set(events.filter(e => e.plugin === cache.plugin).map(e => `event-${e.id}`))
      const targetLane = laneIndex(cache.plugin, item.kind, item.stage) ?? 0
      const lane = result[targetLane]!
      const index = lane.cards.reduce((best, card, i) => eventIds.has(card.id) && (best < 0 || epoch(card.updatedAt) > epoch(lane.cards[best]!.updatedAt)) ? i : best, -1)
      if (index >= 0) lane.cards[index] = { ...lane.cards[index]!, evidence: [...lane.cards[index]!.evidence, ...evidence] }
      else {
        const meta = resolveCapabilityMeta({ plugin: cache.plugin }, item.kind, targetLane)
        registerCard(targetLane, meta?.key ?? cache.plugin, { id: `cache-${cache.plugin}`, title: pluginTitles[cache.plugin] ?? meta?.title ?? '检查记录', ...slot, level: 'plugin', authority: 'System', status: 'idle', summary: '已保存检查依据，尚无执行回执', updatedAt: cache.updatedAt, evidence })
      }
    }
    const upsertCapabilityUpdate = (
      targetLane: number,
      meta: { key: string; title: string; slotPlugin?: string },
      update: {
        id: string
        level: DecisionSwimlaneCard['level']
        status: DecisionSwimlaneCard['status']
        authority: DecisionSwimlaneCard['authority']
        egressMode?: string
        summary: string
        updatedAt?: string
        maintainerLabels: readonly string[]
        evidence: readonly DecisionSwimlaneCard['evidence'][number][]
      },
    ): void => {
      const lane = result[targetLane]!
      const mapKey = `${targetLane}:${meta.key}`
      const existingIdx = sameCapability(targetLane, meta.key, meta.title)
      if (existingIdx !== undefined) {
        const cur = lane.cards[existingIdx]!
        const nextStatus: DecisionSwimlaneCard['status'] =
          update.status === 'pending_approval'
            ? (cur.status === 'blocked' ? 'blocked' : 'pending_approval')
            : update.status === 'blocked'
              ? 'blocked'
              : cur.status === 'idle' || cur.status === 'unknown'
                ? update.status
                : cur.status === 'pending_approval' && item.state !== 'open'
                  ? update.status
                  : cur.status
        const nextAuthority = cur.authority === 'System' ? update.authority
          : update.authority === 'Decision' ? 'Decision' : cur.authority
        const nextUpdatedAt = epoch(update.updatedAt) > epoch(cur.updatedAt) ? update.updatedAt : cur.updatedAt
        lane.cards[existingIdx] = {
          ...cur,
          status: nextStatus,
          authority: nextAuthority,
          ...(update.egressMode ? { egressMode: update.egressMode } : {}),
          ...(mergeMaintainerLabels(cur.maintainerLabels, update.maintainerLabels)
            ? { maintainerLabels: mergeMaintainerLabels(cur.maintainerLabels, update.maintainerLabels) }
            : {}),
          ...(nextUpdatedAt ? { updatedAt: nextUpdatedAt } : {}),
          evidence: [...cur.evidence, ...update.evidence],
        }
        return
      }
      const slot = meta.slotPlugin ? slotMeta(meta.slotPlugin, item.kind, item.stage) : {}
      const labels = mergeMaintainerLabels(undefined, update.maintainerLabels)
      registerCard(targetLane, meta.key, {
        id: update.id,
        title: meta.title,
        ...slot,
        level: update.level,
        authority: update.authority,
        ...(update.egressMode ? { egressMode: update.egressMode } : {}),
        ...(labels ? { maintainerLabels: labels } : {}),
        status: update.status,
        summary: update.summary,
        ...(update.updatedAt ? { updatedAt: update.updatedAt } : {}),
        evidence: update.evidence,
      })
    }

    for (const d of trace.drafts ?? []) {
      if (d.resolvedBy === 'system:assignment-already-complete') continue
      const targetLane = recordLane(item, d)
      const meta = resolveCapabilityMeta(d, item.kind, targetLane)
      if (!meta) continue
      const actLabel = formatActionLabel(d, item.kind)
      const stateLabel = ({ pending: '待维护者审发', approved: '维护者已批准', rejected: '维护者已否决', discarded: '维护者已丢弃', expired: '草稿已过期' } as Record<string, string>)[d.status] ?? '历史状态'
      const badgeText = item.state !== 'open' && d.status === 'pending'
        ? `事项已结束 · ${actLabel}`
        : `${stateLabel} · ${actLabel}`
      const maintainers = (d.routedMaintainers ?? []).join(', ')
      upsertCapabilityUpdate(targetLane, meta, {
        id: `capability-${targetLane}-${meta.key}`,
        level: 'plugin',
        authority: d.status === 'approved' ? 'Decision' : 'Hypothesis',
        egressMode: 'draft',
        status: d.status === 'pending' && item.state === 'open' ? 'pending_approval' : d.status === 'approved' ? 'done' : 'skipped',
        summary: item.state !== 'open' && d.status === 'pending' ? '事项已结束，无需审发历史草稿' : `${stateLabel}（${actLabel}）`,
        updatedAt: d.resolvedAt ?? d.createdAt,
        maintainerLabels: [badgeText],
        evidence: [
          { key: `draft-${d.draftId}`, label: `维护者审发 · ${actLabel}`, evidence: `${stateLabel}${maintainers ? ` · 责任人: ${maintainers}` : ''}` },
          ...(d.proposedSummary ? [{ key: `draft-body-${d.draftId}`, label: '拟执行内容与依据', evidence: redactDiagnosticText(d.proposedSummary, 1200) }] : []),
        ],
      })
    }
    const groups = new Map<string, TargetDecisionTrace['decisions'][number][]>()
    for (const d of trace.decisions ?? []) {
      const key = `${recordLane(item, d)}:${d.plugin ?? ''}:${d.scenarioId ?? ''}:${decisionAction(d) ?? d.trigger}:${d.draftId ?? `${item.kind}:${item.number}`}`
      groups.set(key, [...(groups.get(key) ?? []), d])
    }
    for (const history of groups.values()) {
      // Store queries return newest first; stable ties preserve that ordering for old records without timestamps.
      history.sort((a, b) => epoch(b.recordedAt) - epoch(a.recordedAt))
      const d = history[0]!
      const action = decisionAction(d)
      const matchingDrafts = trace.drafts.filter(draft => d.draftId ? draft.draftId === d.draftId
        : Boolean(action && (draft.actionKind ?? draft.kind) === action && (!d.scenarioId || draft.scenarioId === d.scenarioId)))
      const draft = matchingDrafts.find(draft => draft.status === 'pending') ?? matchingDrafts[0]
      // A historical hold is not evidence of a currently pending approval.
      const pending = d.verdict === 'hold_draft' && draft?.status === 'pending' && item.state === 'open'
      const shadow = d.verdict === 'record_shadow'
      const blocked = d.verdict === 'deny' || d.verdict === 'quarantine'
      const disposition = pending ? '待维护者审发' : d.verdict === 'hold_draft' ? '历史审发已收敛' : shadow ? '仅影子观察，不阻断主流程' : blocked ? '策略门禁拦截' : '策略放行'
      const targetLane = recordLane(item, d)
      const meta = resolveCapabilityMeta({ ...d, actionKind: action }, item.kind, targetLane)
      if (!meta) continue
      // Skip attributing unlabeled/generic `set_labels` egress decisions to `issue-triage-label` when
      // `issue-triage-label` itself has no pipeline event (e.g. `issue-check` or `guard-override` label writes).
      if (meta.key === 'label-governance' && !d.plugin && !d.scenarioId && item.kind === 'issue'
        && !events.some(e => e.plugin === 'issue-triage-label')) {
        continue
      }
      const actLabel = !d.scenarioId && !d.actionKind && !d.plugin ? '历史审批' : formatActionLabel({ ...d, actionKind: action }, item.kind)
      const maintainerLabel = pending
        ? `待维护者审发 · ${actLabel}`
        : blocked
          ? `策略门禁拦截 · ${actLabel}`
          : shadow
            ? `影子观察 · ${actLabel}`
            : d.verdict === 'hold_draft' && matchingDrafts.length > 0
              ? ''
              : `${disposition} · ${actLabel}`
      upsertCapabilityUpdate(targetLane, meta, {
        id: `capability-${targetLane}-${meta.key}`,
        level: 'plugin',
        authority: pending || shadow ? 'Hypothesis' : 'Decision',
        egressMode: shadow ? 'shadow' : pending ? 'draft' : d.effectiveEgressMode,
        status: pending ? 'pending_approval' : blocked ? 'blocked' : d.verdict === 'hold_draft' && draft?.status !== 'approved' ? 'skipped' : 'done',
        summary: `${disposition}：${d.summary}`,
        updatedAt: d.recordedAt,
        maintainerLabels: maintainerLabel ? [maintainerLabel] : [],
        evidence: [
          { key: `decision-${d.id}`, label: `策略门禁 · ${actLabel}`, evidence: `${disposition} · ${d.summary}` },
          ...(d.gateChain ?? []).map(g => ({ key: g.gate, label: ({ G1_ADMISSION: '准入门禁', G2_ORCHESTRATE: '编排门禁', G3_EGRESS: '外发门禁' } as Record<string, string>)[g.gate] ?? g.gate, evidence: `${g.passed ? '通过' : disposition} · ${g.summary}` })),
          ...history.slice(1).map(old => ({ key: old.id, label: '历史决策', evidence: `${old.recordedAt} · ${old.verdict} · ${old.summary}` })),
        ],
      })
    }
  }
  if (item.state !== 'open') {
    for (const lane of result) {
      lane.cards = lane.cards.map(card => ['blocked', 'pending_approval', 'running'].includes(card.status)
        ? { ...card, status: 'done', summary: '事项已结束，保留历史记录', maintainerLabels: [],
            evidence: [...card.evidence, { key: 'history-' + card.id, label: '历史状态', evidence: card.summary }] }
        : card)
    }
    const terminalLabels = (item.labels ?? []).filter(Boolean)
    const terminalSummary = item.state === 'merged'
      ? '事项已合入目标分支，治理流程进入终态留档'
      : terminalLabels.some(l => l.toLowerCase() === 'rate-limited')
        ? '因触发提交频控红线，系统已自动拦截并关闭本事项'
        : '事项当前已处于关闭状态，历史检查与决策轨迹已归档'
    const terminalEvidence: DecisionEvidenceDimension[] = [
      { key: 'terminal-state', label: '当前终态', evidence: `${item.state === 'merged' ? '已合入 (merged)' : '已关闭 (closed)'} · ${terminalSummary}` },
      ...(terminalLabels.length > 0
        ? [{ key: 'terminal-labels', label: '终态标签', evidence: terminalLabels.map(l => `#${l}`).join('、') }]
        : []),
    ]
    result[4]!.cards.push({ id: 'terminal', title: item.state === 'merged' ? '已合入' : '已关闭', level: 'repository', authority: 'System', status: 'done', summary: terminalSummary, updatedAt: item.updatedAt, evidence: terminalEvidence })
  }
  return result
}

/** Public assembly deliberately never accesses profile, caches, drafts or policy reasoning. */
export function buildPublicItemDecisionView(item: IndexedCommunityItem, repository: string, trace = EMPTY_TRACE, platform?: CommunityRepoPlatform,
  remediationAction?: ItemDecisionView['remediationAction']): ItemDecisionView {
  const pipelineEvents = trace.pipelineEvents ?? EMPTY_TRACE.pipelineEvents
  const feedback = item.kind === 'pr' ? resolveReviewFeedback(trace.prReviewFeedback, pipelineEvents.events,
    { number: item.number, repository, platform, reviewPendingForHead: trace.reviewPendingForHead }) : undefined
  const publicTrace = { ...EMPTY_TRACE, publishedIssueVerification: trace.publishedIssueVerification, pipelineEvents: { ...pipelineEvents,
    events: pipelineEvents.events.filter(e => isPublicPluginOutcome(e.plugin, e.outcome)) }, prReviewFeedback: feedback, reviewPendingForHead: trace.reviewPendingForHead }
  const swimlanes = fillEmptyLanes(lanes(item, publicTrace, false))
  const labels = item.kind === 'pr' ? ['规范与关联合规', '安全与敏感文件', 'CI 构建与测试', '评审闭环'] : ['描述完整度', '复现证据', '有效性核验', '闭环进展']
  const plugins = item.kind === 'pr' ? ['pr-check', 'security-check', 'ci-doctor', 'review'] : ['issue-check', 'reproduction', 'issue-verify', 'stale-lifecycle']
  const eventsList = publicTrace.pipelineEvents.events ?? []
  const platformPrefix = platform ? `platform=${platform}，` : ''
  const reviewFeedback = item.state === 'open' && publicTrace.prReviewFeedback
    ? {
        verdict: publicTrace.prReviewFeedback.verdict,
        verdictLabel: publicTrace.prReviewFeedback.verdictLabel,
        findingCount: publicTrace.prReviewFeedback.findingCount,
        reviewers: publicTrace.prReviewFeedback.reviewers,
        findings: publicTrace.prReviewFeedback.findings.map(f => ({
          reviewer: f.reviewer,
          ...(f.category ? { category: f.category } : {}),
          ...(f.path ? { path: f.path } : {}),
          ...(f.line !== undefined ? { line: f.line } : {}),
          excerpt: f.excerpt,
          ...(f.updatedAt ? { updatedAt: f.updatedAt } : {}),
        })),
      }
    : undefined
  const issueCheckPassed = item.kind === 'issue'
    && item.labels.some(label => /^issue-check-passed$/i.test(label))
    && !item.labels.some(label => /^(?:issue-check-failed|needs-human-review|duplicate)$/i.test(label))
  const repair = item.kind === 'issue' && item.state === 'open' && !issueCheckPassed && platform === 'gitcode'
    && remediationAction?.repository === repository && remediationAction.number === item.number ? remediationAction : undefined
  const contributorPrompt = item.kind === 'pr' && reviewFeedback?.verdict === 'changes_requested'
    ? `目标 ${platformPrefix}repository=${repository}，kind=pr，number=${item.number}。请先核对 MCP 目标仓库与 repository 一致，再调用 community_get_item_journey 获取结构化 reviewFeedback（共 ${reviewFeedback.findingCount} 条评审意见），逐项定位对应文件与行号修复并跑通本地检查后推送更新。`
    : reviewFeedback?.verdict === 'commented'
      ? `目标 ${platformPrefix}repository=${repository}，kind=pr，number=${item.number}。请调用 community_get_item_journey 核对最新评审评论和对应行号，区分本次要求与可另行跟踪的建议。`
      : issueCheckPassed
        ? `目标 ${platformPrefix}repository=${repository}，kind=issue，number=${item.number}。规范检查已通过。请阅读原帖已发布说明，只处理维护者明确点名且原文尚未提供的事项。`
        : `目标 ${platformPrefix}repository=${repository}，kind=${item.kind}，number=${item.number}。请先核对 MCP 目标仓库与 repository 一致，再调用 community_get_item_journey 查看该事项，结合公开反馈补充证据、修复问题并运行本地检查。`
  const view: ItemDecisionView = { ...(trace.demo ? { demo: true } : {}), repository, ...(platform ? { platform } : {}), kind: item.kind, number: item.number, title: item.title, stage: effectiveItemStage(item, feedback?.verdict, feedback?.currentHeadReviewed), visibility: 'contributor_public', swimlanes, ...(repair ? { remediationAction: repair } : {}), ...(reviewFeedback ? { reviewFeedback } : {}),
    evaluations: [{ id: 'process', title: '事项过程质量评估', axes: labels.map((label, i) => {
      const event = [...eventsList].sort((a, b) => epoch(b.createdAt) - epoch(a.createdAt) || b.id - a.id).find(e => (e.plugin === plugins[i] || (plugins[i] === 'review' && e.plugin === 'reviewer')) && PUBLIC_PLUGINS.has(e.plugin))
      const labelPassed = !event && (
        (plugins[i] === 'issue-check' && item.labels.includes('issue-check-passed') && !item.labels.includes('issue-check-failed'))
        || (plugins[i] === 'pr-check' && item.labels.includes('pr-check-passed') && !item.labels.includes('pr-check-failed'))
      )
      const review = plugins[i] === 'review'
      const verdict = review ? feedback?.verdict : undefined
      const passed = labelPassed || (review ? verdict === 'approved' : Boolean(event && !event.blocked && /^(pass|passed|success|valid|approved)$/.test(event.outcome)))
      const evidence = passed
        ? '已记录明确通过的检查结果'
        : review && verdict === 'changes_requested'
          ? (item.state === 'open' ? '评审要求修改，尚未闭环' : '历史评审曾要求修改，事项已结束')
          : review && verdict === 'commented'
            ? '已观测到评审评论，尚无明确批准记录'
            : review && item.state === 'merged'
              ? '已合入，尚无明确批准记录'
              : event ? `已执行检查（结果：${outcomeSummary(event.outcome)}），尚未形成通过结论` : '暂未触发该阶段公开检查'
      return { key: `process-${i}`, label, score: passed ? 100 : null, isNa: !passed, evidence }
    }) }],
    nextActions: item.state !== 'open' ? [] : [{ label: repair ? '交给 Coding Agent 整改' : item.kind === 'pr' && reviewFeedback?.verdict === 'changes_requested' ? '交给 Coding Agent 修复评审意见' : reviewFeedback?.verdict === 'commented' ? '交给 Coding Agent 核对评审' : issueCheckPassed ? '交给 Coding Agent 核对公开说明' : '交给 Coding Agent 处理', prompt: publicText(contributorPrompt) }], truncated: Boolean(publicTrace.pipelineEvents.truncated) }
  const safe = sanitizeStrings(view)
  if (process.env.NODE_ENV !== 'production' && detectPublicDesensitizationViolation(JSON.stringify(safe)).violated) throw new Error('Public decision view contains internal metrics')
  return safe
}

export function buildFullItemDecisionView(
  item: IndexedCommunityItem,
  repository: string,
  trace: TargetDecisionTrace,
  profiles: { authorProfile?: AuthorProfileSummary; cannTrustAdvisory?: CannTrustAdvisorySummary; cannTriageAdvisory?: CannTriageAdvisorySummary },
  internalTitle?: string,
  platform?: CommunityRepoPlatform,
  capabilityEnabled?: Readonly<Record<string, boolean>>,
): ItemDecisionView {
  const base = buildPublicItemDecisionView(item, repository, trace, platform)
  const raw = trace.authorProfileRaw && typeof trace.authorProfileRaw === 'object' ? trace.authorProfileRaw as Record<string, unknown> : {}
  const count = (key: string) => typeof raw[key] === 'number' ? raw[key] as number : 0
  const authorProfile = profiles.authorProfile ?? (typeof raw.login === 'string' ? {
    login: raw.login, trustTier: (['maintainer', 'trusted', 'regular', 'newcomer', 'restricted'].includes(String(raw.trustTier)) ? raw.trustTier : 'newcomer') as AuthorProfileSummary['trustTier'],
    prsMerged: count('prsMerged'), prsOpened: count('prsOpened'), issuesOpened: count('issuesOpened'),
    recentRiskHits: { duplicates: count('duplicates'), checkFailures: count('checkFailures'), guardHits: count('spamHits') + count('injectionHits') },
    guidanceBadge: 'standard' as const, guidanceText: '来自当前仓库已保存的 L1 记录', source: 'sa_live_corpus' as const,
  } : undefined)
  const trust = profiles.cannTrustAdvisory
  const triage = profiles.cannTriageAdvisory
  const prReviewFeedback = item.kind === 'pr' ? resolveReviewFeedback(trace.prReviewFeedback, trace.pipelineEvents.events,
    { number: item.number, repository, platform, reviewPendingForHead: trace.reviewPendingForHead }) : undefined
  const swimlanes = lanes(item, { ...trace, prReviewFeedback }, true)
  const isCapabilityEnabled = (pluginId: string): boolean => {
    if (capabilityEnabled && typeof capabilityEnabled[pluginId] === 'boolean') return capabilityEnabled[pluginId]!
    if (pluginId === 'assisted-fix' || pluginId === 'stale-lifecycle') return false
    return true
  }
  const advisory = (
    id: string,
    pluginId: string,
    summary?: string,
    evidence: readonly DecisionEvidenceDimension[] = [],
  ): DecisionSwimlaneCard => {
    const slot = slotMeta(pluginId, item.kind, item.stage)
    const enabled = isCapabilityEnabled(pluginId)
    const effectiveSummary = summary ?? (enabled ? '尚无评估结果' : '当前策略已关闭该能力，本次未执行')
    return {
      id,
      title: pluginTitles[pluginId] ?? slot.slotDisplayName ?? pluginId,
      ...slot,
      summary: effectiveSummary,
      level: 'plugin',
      status: summary ? 'done' : (enabled ? 'unknown' : 'skipped'),
      enabled,
      executionState: summary ? 'executed' : (enabled ? 'not_run' : 'disabled'),
      authority: 'Hypothesis',
      egressMode: 'shadow',
      evidence: evidence.length > 0
        ? evidence
        : [{ key: `${id}-status`, label: '评估状态', evidence: effectiveSummary }],
    }
  }
  const placeAdvisory = (laneIdx: number, card: DecisionSwimlaneCard): void => {
    const lane = swimlanes[laneIdx]!
    if (lane.cards.some(existing => existing.title === card.title)) return
    swimlanes[laneIdx] = { ...lane, cards: [...lane.cards, card] }
  }
  const trustLane = laneIndex('dsh-contributor-trust-gate', item.kind, item.stage) ?? 0
  const trustSummary = trust?.verdict
    ? ({ admit: '建议正常受理', defer: '建议降序暂缓', intercept: '建议拦截', review: '建议人工复核', deny: '建议拒绝', hold: '建议暂缓' } as Record<string, string>)[trust.verdict] ?? trust.verdict
    : undefined
  const trustEvidence: DecisionEvidenceDimension[] = []
  if (trust) {
    const scorePart = trust.trustScore != null ? `综合分 ${Math.round(trust.trustScore)}` : (trust.coldStartProtected ? '冷启动 N/A 保护' : '暂无综合分')
    trustEvidence.push({
      key: 'trust-verdict',
      label: '可信画像裁决建议',
      evidence: `${trustSummary ?? trust.verdict} · ${scorePart} · 队列策略：${trust.queuePriority} · 编译门禁：${trust.compileGateRecommendation}`,
    })
    if (trust.dimensionHighlights && trust.dimensionHighlights.length > 0) {
      trustEvidence.push({
        key: 'trust-dims',
        label: '四维画像要点',
        evidence: trust.dimensionHighlights.join(' ｜ '),
      })
    }
    for (const sig of (trust.triggeredSignals ?? []).slice(0, 6)) {
      trustEvidence.push({
        key: `trust-sig-${sig.code}`,
        label: `风控信号 [${sig.severity}] ${sig.code}`,
        evidence: sig.evidence,
      })
    }
  }
  if (authorProfile) {
    trustEvidence.push({
      key: 'trust-l1-profile',
      label: 'L1 仓库活跃画像',
      evidence: `@${authorProfile.login}（${authorProfile.trustTier}）· 合入 ${authorProfile.prsMerged} PR · 提交 ${authorProfile.prsOpened} PR / ${authorProfile.issuesOpened} Issue · 历史风控命中 ${authorProfile.recentRiskHits.guardHits} / 重复 ${authorProfile.recentRiskHits.duplicates} / 检错 ${authorProfile.recentRiskHits.checkFailures}`,
    })
  }
  placeAdvisory(trustLane, advisory('trust', 'dsh-contributor-trust-gate', trustSummary, trustEvidence))

  const triageLane = item.kind === 'issue' ? 2 : 4
  const triageEvidence: DecisionEvidenceDimension[] = []
  if (triage) {
    if (triage.executiveSummary) {
      triageEvidence.push({ key: 'triage-summary', label: '分诊综合结论', evidence: triage.executiveSummary })
    }
    for (const cand of (triage.recommendedPrimary ?? []).slice(0, 4)) {
      const mods = cand.matchedModules?.length ? ` · 模块：${cand.matchedModules.join('、')}` : ''
      triageEvidence.push({
        key: `triage-cand-${cand.handle}`,
        label: `候选推荐 @${cand.handle}（${cand.tier}档 · ${cand.totalScore ?? '—'}分）`,
        evidence: `${cand.rationale || '符合本仓角色与模块匹配条件'}${mods}`,
      })
    }
    if (triage.coReviewers && triage.coReviewers.length > 0) {
      triageEvidence.push({
        key: 'triage-coreviewers',
        label: '候补观察期陪审',
        evidence: triage.coReviewers.map(c => `@${c.handle}（导师 @${c.mentor}）`).join('、'),
      })
    }
    if (triage.avoidedOverloaded && triage.avoidedOverloaded.length > 0) {
      triageEvidence.push({
        key: 'triage-avoided',
        label: '过载避让人员',
        evidence: triage.avoidedOverloaded.map(h => `@${h}`).join('、'),
      })
    }
  }
  placeAdvisory(triageLane, advisory('triage', 'dsh-maintainer-triage', triage?.executiveSummary, triageEvidence))

  // Populate canonical workflow capabilities per lane so short-circuited, unexecuted,
  // or policy-disabled capabilities remain visible as muted placeholders with clear toggle & execution state.
  const canonicalLanes: readonly (readonly string[])[] = item.kind === 'issue'
    ? [
        ['intake-guard', 'intake-dedup', 'issue-check', 'dsh-contributor-trust-gate'],
        ['issue-verify', 'auto-responder'],
        ['issue-triage-label', 'dsh-maintainer-triage'],
        ['assisted-fix'],
        ['stale-lifecycle'],
      ]
    : [
        item.stage === 'P0'
          ? ['intake-guard', 'intake-dedup', 'pr-check', 'dsh-contributor-trust-gate']
          : ['intake-guard', 'intake-dedup', 'pr-check'],
        item.stage === 'P0' ? [] : ['dsh-contributor-trust-gate'],
        ['review'],
        ['ci-doctor'],
        ['dsh-maintainer-triage', 'stale-lifecycle'],
      ]
  const hasGuardOverride = item.labels.some(l => l.toLowerCase() === 'guard-override')
  if (hasGuardOverride) {
    const lane0 = swimlanes[0]
    if (lane0) {
      swimlanes[0] = {
        ...lane0,
        cards: lane0.cards.map(c => c.title === '准入风控检查' && c.status === 'blocked'
          ? {
              ...c,
              status: 'done',
              authority: 'Decision',
              summary: c.summary
                ? `维护者已核验放行（原触发：${c.summary}）`
                : '维护者已核验放行（guard-override）',
              maintainerLabels: mergeMaintainerLabels(
                (c.maintainerLabels ?? []).filter(lbl => !/待维护者审发/.test(lbl)),
                ['维护者已核验放行 · guard-override'],
              ),
              evidence: [
                ...c.evidence,
                { key: 'guard-override', label: '人工放行回执', evidence: '已添加 guard-override 标签解除准入风控阻断，流程已恢复续跑' },
              ],
            }
          : c),
      }
    }
  }

  let firstBlockerTitle: string | undefined
  for (let laneIdx = 0; laneIdx < swimlanes.length; laneIdx += 1) {
    const lane = swimlanes[laneIdx]!
    const roster = canonicalLanes[laneIdx] ?? []
    const existingCards = [...lane.cards]
    const usedIndices = new Set<number>()
    const orderedCards: DecisionSwimlaneCard[] = []

    for (const pluginId of roster) {
      const capTitle = capabilityTitles[pluginId] ?? pluginTitles[pluginId] ?? pluginId
      const enabled = isCapabilityEnabled(pluginId)
      const matchIdx = existingCards.findIndex((c, idx) => !usedIndices.has(idx) && c.title === capTitle)
      if (matchIdx >= 0) {
        usedIndices.add(matchIdx)
        const existing = existingCards[matchIdx]!
        const inferredExec: DecisionSwimlaneCard['executionState'] = existing.executionState
          ?? (existing.status === 'unknown' || existing.id === 'awaiting-review'
            ? (enabled ? 'not_run' : 'disabled')
            : 'executed')
        const enriched: DecisionSwimlaneCard = {
          ...existing,
          enabled: existing.enabled ?? enabled,
          executionState: inferredExec,
        }
        orderedCards.push(enriched)
        if (enriched.status === 'blocked' && !firstBlockerTitle) {
          firstBlockerTitle = enriched.title
        }
      } else {
        const slot = slotMeta(pluginId, item.kind, item.stage)
        const isShortCircuited = enabled && Boolean(firstBlockerTitle) && item.state === 'open'
        const executionState: DecisionSwimlaneCard['executionState'] = !enabled
          ? 'disabled'
          : isShortCircuited
            ? 'short_circuited'
            : 'not_run'
        const status: DecisionSwimlaneCard['status'] = !enabled || isShortCircuited ? 'skipped' : 'idle'
        const summary = !enabled
          ? '当前策略已关闭该能力，本次未执行'
          : isShortCircuited
            ? `前置能力「${firstBlockerTitle}」触发门禁阻断，已被前置拦截短路（未执行）`
            : (item.state !== 'open' ? '事项已结束，该能力未触发执行' : '能力已开启，尚未触发执行')
        orderedCards.push({
          id: `placeholder-${pluginId}`,
          title: capTitle,
          ...slot,
          level: 'plugin',
          authority: 'System',
          status,
          enabled,
          executionState,
          summary,
          evidence: [{ key: `state-${pluginId}`, label: '执行说明', evidence: summary }],
        })
      }
    }

    // Preserve any non-canonical cards (e.g. extra plugins, terminal state cards) after canonical ones.
    for (let idx = 0; idx < existingCards.length; idx += 1) {
      if (usedIndices.has(idx)) continue
      const extra = existingCards[idx]!
      const enrichedExtra: DecisionSwimlaneCard = extra.level === 'plugin'
        ? {
            ...extra,
            enabled: extra.enabled ?? true,
            executionState: extra.executionState ?? (extra.status === 'unknown' ? 'not_run' : 'executed'),
          }
        : extra
      orderedCards.push(enrichedExtra)
      if (enrichedExtra.status === 'blocked' && !firstBlockerTitle) {
        firstBlockerTitle = enrichedExtra.title
      }
    }

    swimlanes[laneIdx] = { ...lane, cards: orderedCards }
  }

  const platformPrefix = platform ? `platform=${platform}，` : ''
  const pendingDraftCount = (trace.drafts ?? []).filter(d => d.status === 'pending').length
  const maintainerNextActions = item.state !== 'open'
    ? []
    : [{
        label: pendingDraftCount > 0 ? '交给 Coding Agent 辅助审发' : '交给 Coding Agent 辅助评审',
        prompt: pendingDraftCount > 0
          ? `目标 ${platformPrefix}repository=${repository}，kind=${item.kind}，number=${item.number}。请先核对 MCP 目标仓库一致，再调用 community_maintainer_inbox 与 community_get_item_journey 审阅该事项的 ${pendingDraftCount} 条待审草稿与完整决策依据，协助确认或调整最终结论。`
          : `目标 ${platformPrefix}repository=${repository}，kind=${item.kind}，number=${item.number}。请先核对 MCP 目标仓库一致，再调用 community_get_item_journey 复核变更内容、验证证据与历史评审闭环，协助给出下一步推进或评审结论。`,
      }]
  return { ...base, title: internalTitle ?? base.title, visibility: 'maintainer_full', swimlanes: fillEmptyLanes(swimlanes), takeover: item.state === 'open' ? trace.takeover : undefined, nextActions: maintainerNextActions, evaluations: [
    { id: 'trust', title: '贡献者可信画像', authorProfile, trustScore: trust?.trustScore, ...(trust?.redlineTriggered !== undefined ? { redlineTriggered: trust.redlineTriggered } : {}), ...(trust?.reviewDepthPolicy ? { reviewDepthPolicy: trust.reviewDepthPolicy } : {}), ...(trust?.talentCultivation ? { talentCultivation: trust.talentCultivation } : {}), ...(trust ? { pluginVersion: trust.pluginVersion, verdict: trust.verdict, queuePriority: trust.queuePriority, compileGateRecommendation: trust.compileGateRecommendation, coldStartProtected: trust.coldStartProtected, dimensionHighlights: trust.dimensionHighlights ?? [] } : {}), axes: (trust?.radarDimensions ?? DEFAULT_TRUST_AXES.map(([key, label]) => ({ key, label, score: null, isNa: true, evidence: '暂无样本' }))).map(d => ({ key: d.key, label: d.label, score: d.score, isNa: d.isNa, evidence: d.evidence })), signals: trust?.triggeredSignals ?? [] },
    { id: 'triage', title: '维护者分诊推荐', axes: [], candidates: triage?.recommendedPrimary ?? [], coReviewers: triage?.coReviewers ?? [], avoidedOverloaded: triage?.avoidedOverloaded ?? [], ...(triage ? { pluginVersion: triage.pluginVersion, rosterCommitSha: triage.rosterCommitSha ?? null } : {}) },
    ...base.evaluations,
  ] }
}
