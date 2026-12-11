import type { IndexedCommunityItem } from '../bridges/sa-runtime-host.ts'
import type { AuthorProfileSummary, CannTrustAdvisorySummary, CannTriageAdvisorySummary, CommunityRepoPlatform, DecisionSwimlane, DecisionSwimlaneCard, ItemDecisionView, TargetDecisionTrace } from '../types.ts'
import { detectPublicDesensitizationViolation, redactDiagnosticText } from './desensitize.ts'

const EMPTY_TRACE: TargetDecisionTrace = { pipelineEvents: { events: [], truncated: false }, pluginCaches: [], drafts: [], decisions: [] }
const PUBLIC_PLUGINS = new Set(['issue-check', 'issue-verify', 'issue-triage-label', 'pr-check', 'ci-doctor', 'review', 'reviewer', 'stale-lifecycle'])
const laneIndex = (plugin: string) => /triage/.test(plugin) ? 1 : /verify|ci-doctor/.test(plugin) ? 2 : /review/.test(plugin) ? 3 : /lifecycle/.test(plugin) ? 4 : 0
const publicText = (text: string): string => {
  const safe = redactDiagnosticText(text, 2000).replace(/\b(?:[TS][1-6](?:_\w+)?|burnoutRisk|burnout_risk|activeWipWeighted|active_wip_weighted|loadHeadroom|load_headroom|capacityVerified|capacity_verified|trustScore)\b/gi, '[已隐藏]')
  return detectPublicDesensitizationViolation(safe).violated ? '内容已脱敏' : safe
}
function sanitizeStrings<T>(value: T): T {
  if (typeof value === 'string') return publicText(value) as T
  if (Array.isArray(value)) return value.map(sanitizeStrings) as T
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeStrings(v)])) as T
  return value
}
function lanes(item: IndexedCommunityItem, trace: TargetDecisionTrace, full: boolean): DecisionSwimlane[] {
  const titles = item.kind === 'pr'
    ? ['CLA 与规范准入', '开发与分诊', 'CI 构建与测试', 'SIG 评审', '批准与合入']
    : ['提交与初筛', '定级与认领', '复现与有效性核验', '修复与关联 PR', '验收与闭环']
  const result: { id: string; title: string; subtitle: string; cards: DecisionSwimlaneCard[] }[] = titles.map((title, i) => ({ id: `lane-${i}`, title, subtitle: ['社区准入', '仓库协作', '验证证据', '人工评审', '事项闭环'][i]!, cards: [] }))
  for (const event of trace.pipelineEvents?.events ?? []) {
    if (!full && !PUBLIC_PLUGINS.has(event.plugin)) continue
    result[laneIndex(event.plugin)]!.cards.push({ id: `event-${event.id}`, title: event.plugin, level: 'plugin', authority: 'System',
      status: event.blocked ? 'blocked' : /skip/.test(event.outcome) ? 'skipped' : /running|pending/.test(event.outcome) ? 'running' : 'done',
      summary: full ? event.detail || event.outcome : event.blocked ? '检查尚未通过，请查看公开反馈' : '已观测到检查结果',
      updatedAt: event.createdAt, evidence: full ? [{ key: 'outcome', label: '执行结果', evidence: event.outcome }] : [] })
  }
  if (full) {
    for (const cache of trace.pluginCaches ?? []) {
      const raw = cache.result && typeof cache.result === 'object' ? cache.result as Record<string, unknown> : {}
      const evidence = ['verdict', 'summary', 'reason', 'outcome'].flatMap(key => typeof raw[key] === 'string'
        ? [{ key, label: key, evidence: redactDiagnosticText(raw[key] as string, 1200) }] : [])
      if (evidence.length) result[laneIndex(cache.plugin)]!.cards.push({ id: `cache-${cache.plugin}`, title: `${cache.plugin} · 缓存依据`, level: 'plugin', authority: 'System', status: 'unknown', summary: '已保存的结构化依据；执行状态以事件记录为准', updatedAt: cache.updatedAt, evidence })
    }
    for (const d of trace.drafts ?? []) result[3]!.cards.push({ id: `draft-${d.draftId}`, title: d.kind, level: 'repository', authority: d.status === 'approved' ? 'Decision' : 'Hypothesis', egressMode: 'draft', status: d.status === 'pending' ? 'pending_approval' : d.status === 'approved' ? 'done' : 'skipped', summary: `审发状态：${d.status}`, updatedAt: d.resolvedAt ?? d.createdAt, evidence: [{ key: 'routing', label: '审发责任人', evidence: (d.routedMaintainers ?? []).join(', ') }] })
    for (const d of trace.decisions ?? []) {
      const pending = d.verdict === 'hold_draft'
      const shadow = d.verdict === 'record_shadow'
      const blocked = d.verdict === 'deny' || d.verdict === 'quarantine'
      const disposition = pending ? '待维护者审发' : shadow ? '仅影子观察，不阻断主流程' : blocked ? '出口/准入策略判定' : '策略放行'
      result[3]!.cards.push({ id: `decision-${d.id}`, title: '策略决策', level: 'community',
        authority: pending || shadow ? 'Hypothesis' : 'Decision',
        egressMode: shadow ? 'shadow' : pending ? 'draft' : d.effectiveEgressMode,
        status: pending ? 'pending_approval' : blocked ? 'blocked' : 'done',
        summary: `${disposition}：${d.summary}`, updatedAt: d.recordedAt,
        evidence: (d.gateChain ?? []).map(g => ({ key: g.gate, label: g.gate, evidence: `${g.passed ? '通过' : disposition} · ${g.summary}` })) })
    }
  }
  if (item.state !== 'open') result[4]!.cards.push({ id: 'terminal', title: item.state === 'merged' ? '已合入' : '已关闭', level: 'repository', authority: 'System', status: 'done', summary: '来自事项当前状态', updatedAt: item.updatedAt, evidence: [] })
  for (const lane of result) if (!lane.cards.length) lane.cards.push({ id: `${lane.id}-unknown`, title: '尚未观测', level: 'repository', authority: 'System', status: 'unknown', summary: '未找到该阶段的执行记录', evidence: [] })
  return result
}

/** Public assembly deliberately never accesses profile, caches, drafts or policy reasoning. */
export function buildPublicItemDecisionView(item: IndexedCommunityItem, repository: string, trace = EMPTY_TRACE, platform?: CommunityRepoPlatform): ItemDecisionView {
  const publicTrace = { ...EMPTY_TRACE, pipelineEvents: trace.pipelineEvents ?? EMPTY_TRACE.pipelineEvents }
  const swimlanes = lanes(item, publicTrace, false)
  const labels = item.kind === 'pr' ? ['规范与关联合规', '安全与敏感文件', 'CI 构建与测试', '评审闭环'] : ['描述完整度', '复现证据', '有效性核验', '闭环进展']
  const plugins = item.kind === 'pr' ? ['pr-check', 'security-check', 'ci-doctor', 'review'] : ['issue-check', 'reproduction', 'issue-verify', 'stale-lifecycle']
  const eventsList = publicTrace.pipelineEvents.events ?? []
  const platformPrefix = platform ? `platform=${platform}，` : ''
  const view: ItemDecisionView = { ...(trace.demo ? { demo: true } : {}), repository, ...(platform ? { platform } : {}), kind: item.kind, number: item.number, title: item.title, stage: item.stage, visibility: 'contributor_public', swimlanes,
    evaluations: [{ id: 'process', title: '事项过程质量评估', axes: labels.map((label, i) => {
      const event = [...eventsList].reverse().find(e => e.plugin === plugins[i] && PUBLIC_PLUGINS.has(e.plugin))
      // No synthetic quality score from a timestamp or from absence of a blocked flag.
      const passed = event && /^(pass|passed|success|valid|approved)$/.test(event.outcome)
      return { key: `process-${i}`, label, score: passed ? 100 : null, isNa: !passed, evidence: passed ? '已记录明确通过的检查结果' : '缺少可量化的公开验证结果' }
    }) }],
    nextActions: [{ label: '交给 Coding Agent 处理', prompt: publicText(`目标 ${platformPrefix}repository=${repository}，kind=${item.kind}，number=${item.number}。请先核对 MCP 目标仓库与 repository 一致，再调用 community_get_item_journey 查看该事项，结合公开反馈补充证据、修复问题并运行本地检查。`) }], truncated: Boolean(publicTrace.pipelineEvents.truncated) }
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
  const advisory = (id: string, title: string, summary?: string): DecisionSwimlaneCard => ({ id, title, summary: summary ?? '尚无评估结果', level: 'plugin', status: summary ? 'done' : 'unknown', authority: 'Hypothesis', egressMode: 'shadow', evidence: [] })
  swimlanes[0] = { ...swimlanes[0]!, cards: [...swimlanes[0]!.cards,
    ...((trace.pipelineEvents?.events ?? []).some(e => e.plugin === 'intake-guard') ? [] : [advisory('intake-guard', 'intake-guard')]),
    advisory('trust', 'dsh-contributor-trust-gate', trust?.verdict)] }
  swimlanes[1] = { ...swimlanes[1]!, cards: [...swimlanes[1]!.cards, advisory('triage', 'dsh-maintainer-triage', triage?.executiveSummary)] }
  return { ...base, title: internalTitle ?? base.title, visibility: 'maintainer_full', swimlanes, takeover: trace.takeover, evaluations: [
    { id: 'trust', title: '贡献者可信画像', authorProfile, trustScore: trust?.trustScore, axes: (trust?.radarDimensions ?? ['身份归属', '交付表现', '协作跟进', '诚信守规', '社区活动', '社区互助'].map((label, i) => ({ key: `T${i + 1}`, label, score: null, isNa: true, evidence: '暂无样本' }))).map(d => ({ key: d.key, label: d.label, score: d.score, isNa: d.isNa, evidence: d.evidence })), signals: trust?.triggeredSignals ?? [] },
    { id: 'triage', title: '维护者分诊推荐', axes: [], candidates: triage?.recommendedPrimary ?? [], coReviewers: triage?.coReviewers ?? [], avoidedOverloaded: triage?.avoidedOverloaded ?? [] },
    ...base.evaluations,
  ] }
}
