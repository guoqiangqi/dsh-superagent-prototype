import { resolveWorkflowPluginSlot, type WorkflowStage, type WorkflowPluginSlotId } from '../../../policy-engine/src/index.ts'
import type { IndexedCommunityItem } from '../bridges/sa-runtime-host.ts'
import type { AuthorProfileSummary, CannTrustAdvisorySummary, CannTriageAdvisorySummary, CommunityRepoPlatform, DecisionSwimlane, DecisionSwimlaneCard, ItemDecisionView, TargetDecisionTrace } from '../types.ts'
import { detectPublicDesensitizationViolation, redactDiagnosticText } from './desensitize.ts'

const EMPTY_TRACE: TargetDecisionTrace = { pipelineEvents: { events: [], truncated: false }, pluginCaches: [], drafts: [], decisions: [] }
const PUBLIC_PLUGINS = new Set(['issue-check', 'issue-verify', 'issue-triage-label', 'pr-check', 'ci-doctor', 'review', 'reviewer', 'stale-lifecycle'])
const PUBLIC_OUTCOMES = new Set(['passed', 'pass', 'success', 'valid', 'approved', 'changes_requested', 'commented', 'failed', 'partial_failed', 'blocked', 'ok', 'skipped'])
const PUBLIC_VERIFY_OUTCOMES = new Set(['verified', 'confirmed', 'reproduced', 'out_of_scope', 'invalid', 'needs_info', 'unreproducible', 'not_reproducible', 'duplicate'])

function isPublicPluginOutcome(plugin: string, outcome: string): boolean {
  if (!PUBLIC_PLUGINS.has(plugin)) return false
  const norm = outcome.trim().toLowerCase()
  if (PUBLIC_OUTCOMES.has(norm)) return true
  if (plugin === 'issue-verify' && PUBLIC_VERIFY_OUTCOMES.has(norm)) return true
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
  for (const value of [record.plugin, record.scenarioId, record.actionKind, record.kind]) {
    const lane = value ? laneIndex(value, item.kind, item.stage) : undefined
    if (lane !== undefined) return lane
  }
  return item.kind === 'pr' ? 2 : 0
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
  if (detail?.trim() && !/^(ok|pass|passed|success)$/i.test(detail.trim())) return detail
  const norm = outcome.trim().toLowerCase()
  const known: Record<string, string> = {
    passed: '检查已通过', pass: '检查已通过', success: '检查已通过', valid: '核验有效',
    verified: '有效性核验通过', confirmed: '问题已确认复现', reproduced: '问题已在沙箱复现',
    out_of_scope: '经核验超出本仓范围', invalid: '经核验为无效报告', needs_info: '需补充更多复现信息',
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
  for (const event of latestEvents) {
    if (!full && !PUBLIC_PLUGINS.has(event.plugin)) continue
    const slot = full ? slotMeta(event.plugin, item.kind, item.stage) : {}
    const feedback = /^(review|reviewer)$/.test(event.plugin) ? trace.prReviewFeedback : undefined
    const feedbackTime = Math.max(0, ...(feedback?.findings.map(f => epoch(f.updatedAt)) ?? []))
    const newerFeedback = feedback && !/^(failed|partial_failed)$/.test(event.outcome) && feedbackTime > epoch(event.createdAt)
    const outcome = newerFeedback ? feedback.verdict : event.outcome
    const resolvedDraft = full && outcome === 'held_draft' && (trace.drafts ?? []).some(d =>
      recordLane(item, d) === (laneIndex(event.plugin, item.kind, item.stage) ?? 0) && d.status !== 'pending' && epoch(d.resolvedAt) >= epoch(event.createdAt))
    result[laneIndex(event.plugin, item.kind, item.stage) ?? 0]!.cards.push({ id: `event-${event.id}`, title: pluginTitles[event.plugin] ?? '自动化检查', ...slot, level: 'plugin', authority: 'System',
      status: (newerFeedback ? outcome === 'changes_requested' : event.blocked) || /^(failed|partial_failed)$/.test(outcome) ? 'blocked' : outcome === 'held_draft' ? (item.state === 'open' && !resolvedDraft ? 'pending_approval' : 'skipped') : /skip/.test(outcome) ? 'skipped' : /running|pending/.test(outcome) ? 'running' : 'done',
      summary: resolvedDraft ? '历史评审草稿已处理' : full ? outcomeSummary(outcome, newerFeedback ? feedback.summary : event.detail) : publicText(outcomeSummary(outcome)),
      updatedAt: newerFeedback ? new Date(feedbackTime).toISOString() : event.createdAt,
      evidence: full ? [{ key: 'plugin', label: '执行插件', evidence: event.plugin }, { key: 'outcome', label: '执行结果', evidence: outcome },
        ...events.filter(e => e.plugin === event.plugin && e.id !== event.id).map(e => ({ key: `event-${e.id}`, label: '历史执行记录', evidence: `${e.createdAt} · ${e.outcome} · ${redactDiagnosticText(e.detail, 1200)}` }))] : [] })
  }
  if (item.kind === 'issue' && !events.some(e => e.plugin === 'issue-check') && item.labels.some(l => /^(issue-check-passed|issue-check-failed)$/.test(l))) {
    const failed = item.labels.includes('issue-check-failed')
    result[0]!.cards.push({ id: 'public-issue-check', title: pluginTitles['issue-check']!, level: 'plugin', authority: 'System', status: failed ? 'blocked' : 'done', summary: failed ? '公开标签显示规范检查未通过或存在冲突' : '公开标签显示规范检查已通过', evidence: [] })
  }
  if (item.kind === 'pr' && !events.some(e => e.plugin === 'pr-check') && item.labels.some(l => /^(pr-check-passed|pr-check-failed)$/.test(l))) {
    const failed = item.labels.includes('pr-check-failed')
    result[0]!.cards.push({ id: 'public-pr-check', title: pluginTitles['pr-check']!, level: 'plugin', authority: 'System', status: failed ? 'blocked' : 'done', summary: failed ? '公开标签显示 PR 规范检查未通过或存在冲突' : '公开标签显示 PR 规范检查已通过', evidence: [] })
  }
  const feedback = trace.prReviewFeedback
  if (item.kind === 'pr' && !events.some(e => /^(review|reviewer)$/.test(e.plugin)) && feedback) {
    result[2]!.cards.push({ id: 'public-review', title: pluginTitles.review!, level: 'plugin', authority: 'System', status: feedback.verdict === 'changes_requested' ? 'blocked' : 'done', summary: publicText(outcomeSummary(feedback.verdict)), evidence: [{ key: 'public-review', label: '公开评审结论', evidence: full ? feedback.summary : publicText(feedback.summary) }] })
  }
  if (full) {
    for (const cache of trace.pluginCaches ?? []) {
      const raw = cache.result && typeof cache.result === 'object' ? cache.result as Record<string, unknown> : {}
      const evidence = ['verdict', 'summary', 'reason', 'outcome'].flatMap(key => typeof raw[key] === 'string' && (raw[key] as string).trim()
        ? [{ key: `cache-${key}`, label: '缓存依据', evidence: redactDiagnosticText(raw[key] as string, 1200) }] : [])
      if (!evidence.length) continue
      const slot = slotMeta(cache.plugin, item.kind, item.stage)
      const eventIds = new Set(events.filter(e => e.plugin === cache.plugin).map(e => `event-${e.id}`))
      const lane = result[laneIndex(cache.plugin, item.kind, item.stage) ?? 0]!
      const index = lane.cards.reduce((best, card, i) => eventIds.has(card.id) && (best < 0 || epoch(card.updatedAt) > epoch(lane.cards[best]!.updatedAt)) ? i : best, -1)
      if (index >= 0) lane.cards[index] = { ...lane.cards[index]!, evidence: [...lane.cards[index]!.evidence, ...evidence] }
      else lane.cards.push({ id: `cache-${cache.plugin}`, title: pluginTitles[cache.plugin] ?? '自动化检查', ...slot, level: 'plugin', authority: 'System', status: 'idle', summary: '已保存检查依据，尚无执行回执', updatedAt: cache.updatedAt, evidence })
    }
    for (const d of trace.drafts ?? []) {
      const stateLabel = ({ pending: '待维护者审发', approved: '已批准', rejected: '已拒绝', discarded: '已丢弃', expired: '已过期' } as Record<string, string>)[d.status] ?? '历史状态'
      result[recordLane(item, d)]!.cards.push({ id: `draft-${d.draftId}`, title: `待审草稿 · ${recordTitle(d, item.kind)}`, level: 'repository', authority: d.status === 'approved' ? 'Decision' : 'Hypothesis', egressMode: 'draft', status: d.status === 'pending' && item.state === 'open' ? 'pending_approval' : d.status === 'approved' ? 'done' : 'skipped', summary: item.state !== 'open' && d.status === 'pending' ? '事项已结束，无需审发历史草稿' : stateLabel, updatedAt: d.resolvedAt ?? d.createdAt, evidence: [{ key: 'routing', label: '审发责任人', evidence: (d.routedMaintainers ?? []).join(', ') }] })
    }
    const groups = new Map<string, TargetDecisionTrace['decisions'][number][]>()
    for (const d of trace.decisions ?? []) {
      const key = `${recordLane(item, d)}:${d.scenarioId ?? ''}:${decisionAction(d) ?? d.trigger}:${d.draftId ?? `${item.kind}:${item.number}`}`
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
      const disposition = pending ? '待维护者审发' : d.verdict === 'hold_draft' ? '历史审发已收敛' : shadow ? '仅影子观察，不阻断主流程' : blocked ? '出口/准入策略判定' : '策略放行'
      result[recordLane(item, d)]!.cards.push({ id: `decision-${d.id}`, title: `策略门禁 · ${!d.scenarioId && !d.actionKind && !d.plugin ? '历史审批' : recordTitle(d, item.kind)}`, level: 'community',
        authority: pending || shadow ? 'Hypothesis' : 'Decision', egressMode: shadow ? 'shadow' : pending ? 'draft' : d.effectiveEgressMode,
        status: pending ? 'pending_approval' : blocked ? 'blocked' : d.verdict === 'hold_draft' && draft?.status !== 'approved' ? 'skipped' : 'done',
        summary: `${disposition}：${d.summary}`, updatedAt: d.recordedAt,
        evidence: [...(d.gateChain ?? []).map(g => ({ key: g.gate, label: g.gate, evidence: `${g.passed ? '通过' : disposition} · ${g.summary}` })), ...history.slice(1).map(old => ({ key: old.id, label: '历史决策', evidence: `${old.recordedAt} · ${old.verdict} · ${old.summary}` }))] })
    }
  }
  if (item.state !== 'open') result[4]!.cards.push({ id: 'terminal', title: item.state === 'merged' ? '已合入' : '已关闭', level: 'repository', authority: 'System', status: 'done', summary: '来自事项当前状态', updatedAt: item.updatedAt, evidence: [] })
  return result
}

/** Public assembly deliberately never accesses profile, caches, drafts or policy reasoning. */
export function buildPublicItemDecisionView(item: IndexedCommunityItem, repository: string, trace = EMPTY_TRACE, platform?: CommunityRepoPlatform): ItemDecisionView {
  const pipelineEvents = trace.pipelineEvents ?? EMPTY_TRACE.pipelineEvents
  const publicTrace = { ...EMPTY_TRACE, pipelineEvents: { ...pipelineEvents,
    events: pipelineEvents.events.filter(e => isPublicPluginOutcome(e.plugin, e.outcome)) }, prReviewFeedback: trace.prReviewFeedback }
  const swimlanes = fillEmptyLanes(lanes(item, publicTrace, false))
  const labels = item.kind === 'pr' ? ['规范与关联合规', '安全与敏感文件', 'CI 构建与测试', '评审闭环'] : ['描述完整度', '复现证据', '有效性核验', '闭环进展']
  const plugins = item.kind === 'pr' ? ['pr-check', 'security-check', 'ci-doctor', 'review'] : ['issue-check', 'reproduction', 'issue-verify', 'stale-lifecycle']
  const eventsList = publicTrace.pipelineEvents.events ?? []
  const platformPrefix = platform ? `platform=${platform}，` : ''
  const reviewFeedback = item.kind === 'pr' && publicTrace.prReviewFeedback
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
  const contributorPrompt = item.kind === 'pr' && reviewFeedback?.verdict === 'changes_requested'
    ? `目标 ${platformPrefix}repository=${repository}，kind=pr，number=${item.number}。请先核对 MCP 目标仓库与 repository 一致，再调用 community_get_item_journey 获取结构化 reviewFeedback（共 ${reviewFeedback.findingCount} 条评审意见），逐项定位对应文件与行号修复并跑通本地检查后推送更新。`
    : `目标 ${platformPrefix}repository=${repository}，kind=${item.kind}，number=${item.number}。请先核对 MCP 目标仓库与 repository 一致，再调用 community_get_item_journey 查看该事项，结合公开反馈补充证据、修复问题并运行本地检查。`
  const view: ItemDecisionView = { ...(trace.demo ? { demo: true } : {}), repository, ...(platform ? { platform } : {}), kind: item.kind, number: item.number, title: item.title, stage: item.stage, visibility: 'contributor_public', swimlanes, ...(reviewFeedback ? { reviewFeedback } : {}),
    evaluations: [{ id: 'process', title: '事项过程质量评估', axes: labels.map((label, i) => {
      const event = [...eventsList].sort((a, b) => epoch(b.createdAt) - epoch(a.createdAt) || b.id - a.id).find(e => (e.plugin === plugins[i] || (plugins[i] === 'review' && e.plugin === 'reviewer')) && PUBLIC_PLUGINS.has(e.plugin))
      const labelPassed = !event && (
        (plugins[i] === 'issue-check' && item.labels.includes('issue-check-passed') && !item.labels.includes('issue-check-failed'))
        || (plugins[i] === 'pr-check' && item.labels.includes('pr-check-passed') && !item.labels.includes('pr-check-failed'))
      )
      const review = plugins[i] === 'review'
      const feedback = review ? trace.prReviewFeedback : undefined
      const feedbackNewer = feedback && !/^(failed|partial_failed)$/.test(event?.outcome ?? '') && Math.max(0, ...feedback.findings.map(f => epoch(f.updatedAt))) > epoch(event?.createdAt)
      const verdict = feedbackNewer ? feedback.verdict : event?.outcome ?? feedback?.verdict
      const passed = labelPassed || (review ? verdict === 'approved' && (feedbackNewer || !event?.blocked) : Boolean(event && !event.blocked && /^(pass|passed|success|valid|approved)$/.test(event.outcome)))
      const evidence = passed ? '已记录明确通过的检查结果' : review && verdict === 'changes_requested' ? '评审要求修改，尚未闭环' : review && verdict === 'commented' ? '已观测到评审评论，尚无明确批准记录' : review && item.state === 'merged' ? '已合入，尚无明确批准记录' : '缺少可量化的公开验证结果'
      return { key: `process-${i}`, label, score: passed ? 100 : null, isNa: !passed, evidence }
    }) }],
    nextActions: item.state !== 'open' ? [] : [{ label: item.kind === 'pr' && reviewFeedback?.verdict === 'changes_requested' ? '交给 Coding Agent 修复评审意见' : '交给 Coding Agent 处理', prompt: publicText(contributorPrompt) }], truncated: Boolean(publicTrace.pipelineEvents.truncated) }
  const safe = sanitizeStrings(view)
  if (process.env.NODE_ENV !== 'production' && detectPublicDesensitizationViolation(JSON.stringify(safe)).violated) throw new Error('Public decision view contains internal metrics')
  return safe
}

export function buildFullItemDecisionView(item: IndexedCommunityItem, repository: string, trace: TargetDecisionTrace, profiles: { authorProfile?: AuthorProfileSummary; cannTrustAdvisory?: CannTrustAdvisorySummary; cannTriageAdvisory?: CannTriageAdvisorySummary }, internalTitle?: string, platform?: CommunityRepoPlatform): ItemDecisionView {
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
  const swimlanes = lanes(item, trace, true)
  const advisory = (id: string, pluginId: string, summary?: string): DecisionSwimlaneCard => {
    const slot = slotMeta(pluginId, item.kind, item.stage)
    return { id, title: pluginTitles[pluginId] ?? slot.slotDisplayName ?? pluginId, ...slot, summary: summary ?? '尚无评估结果', level: 'plugin', status: summary ? 'done' : 'unknown', authority: 'Hypothesis', egressMode: 'shadow', evidence: [] }
  }
  swimlanes[0] = { ...swimlanes[0]!, cards: [...swimlanes[0]!.cards,
    ...((trace.pipelineEvents?.events ?? []).some(e => e.plugin === 'intake-guard') ? [] : [advisory('intake-guard', 'intake-guard')])] }
  const trustLane = laneIndex('dsh-contributor-trust-gate', item.kind, item.stage) ?? 0
  swimlanes[trustLane] = { ...swimlanes[trustLane]!, cards: [...swimlanes[trustLane]!.cards, advisory('trust', 'dsh-contributor-trust-gate', trust?.verdict)] }
  const triageLane = item.kind === 'issue' ? 2 : 4
  swimlanes[triageLane] = { ...swimlanes[triageLane]!, cards: [...swimlanes[triageLane]!.cards, advisory('triage', 'dsh-maintainer-triage', triage?.executiveSummary)] }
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
  return { ...base, title: internalTitle ?? base.title, visibility: 'maintainer_full', swimlanes: fillEmptyLanes(swimlanes), takeover: trace.takeover, nextActions: maintainerNextActions, evaluations: [
    { id: 'trust', title: '贡献者可信画像', authorProfile, trustScore: trust?.trustScore, ...(trust?.redlineTriggered !== undefined ? { redlineTriggered: trust.redlineTriggered } : {}), ...(trust?.reviewDepthPolicy ? { reviewDepthPolicy: trust.reviewDepthPolicy } : {}), ...(trust?.talentCultivation ? { talentCultivation: trust.talentCultivation } : {}), axes: (trust?.radarDimensions ?? DEFAULT_TRUST_AXES.map(([key, label]) => ({ key, label, score: null, isNa: true, evidence: '暂无样本' }))).map(d => ({ key: d.key, label: d.label, score: d.score, isNa: d.isNa, evidence: d.evidence })), signals: trust?.triggeredSignals ?? [] },
    { id: 'triage', title: '维护者分诊推荐', axes: [], candidates: triage?.recommendedPrimary ?? [], coReviewers: triage?.coReviewers ?? [], avoidedOverloaded: triage?.avoidedOverloaded ?? [] },
    ...base.evaluations,
  ] }
}
