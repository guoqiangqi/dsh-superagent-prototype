/** Shared native ESM renderer: only typed, role-filtered view data enters this module. */
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const statusLabels = { done: '已完成', running: '执行中', pending_approval: '待维护者审发', blocked: '门禁阻断', skipped: '已跳过', unknown: '未知或未观测', idle: '待进入' }
const levelLabels = { community: '社区级', repository: '仓库级', plugin: '插件策略' }
export const WORKFLOW_STAGE_LABELS = Object.freeze({
  I0: 'I0 · Issue 准入查重',
  I1: 'I1 · Issue 分诊派单',
  I2: 'I2 · Issue 辅助修复',
  I3: 'I3 · 验收与交付闭环',
  P0: 'P0 · PR 准入查重',
  P1: 'P1 · PR 评估调度',
  P2: 'P2 · PR 评估调度',
  P3: 'P3 · CI 编排',
  P4: 'P4 · CI 门禁验证',
  P5: 'P5 · AI 代码检视',
  P6: 'P6 · AI 代码检视',
  P7: 'P7 · PR 合入验收',
  P8: 'P8 · PR 合入验收与交付闭环',
})
export function formatWorkflowStageLabel(stage) {
  const key = String(stage || '').trim().toUpperCase()
  return WORKFLOW_STAGE_LABELS[key] || stage || ''
}
function renderStageLabel(stage, swimlanes) {
  const key = String(stage || '').trim().toUpperCase()
  if (key === 'P8' || key === 'I3') {
    const cards = (Array.isArray(swimlanes) ? swimlanes : []).flatMap(l => Array.isArray(l?.cards) ? l.cards : [])
    const terminal = cards.find(c => c?.id === 'terminal')
    if (terminal?.title) return `${key} · ${terminal.title}`
  }
  return WORKFLOW_STAGE_LABELS[key] || stage || '—'
}
const platformLabels = { github: 'GitHub', gitcode: 'GitCode', atomgit: 'AtomGit' }
function renderPlatformTag(platform) {
  const key = String(platform || '').trim().toLowerCase()
  const label = platformLabels[key]
  return label ? `<span class="platform-badge platform-${esc(key)}">${esc(label)}</span>` : ''
}
const point = (index, count, radius) => [180 + radius * Math.cos(index * 2 * Math.PI / count - Math.PI / 2), 165 + radius * Math.sin(index * 2 * Math.PI / count - Math.PI / 2)]
const xy = p => p.map(v => v.toFixed(2)).join(',')
const missing = axis => axis.isNa === true || axis.score == null || !Number.isFinite(axis.score)
export function renderRadarSvg(axes = [], opts = {}) {
  axes = Array.isArray(axes) ? axes.filter(axis => axis && typeof axis === 'object') : []
  if (axes.length < 3 || axes.length > 6) return '<p class="decision-empty">暂无可绘制的维度</p>'
  const n = axes.length
  const points = axes.map((axis, i) => missing(axis) ? null : point(i, n, 100 * Math.max(0, Math.min(1, axis.score / (axis.max || 100)))))
  const grids = [0.25, 0.5, 0.75, 1].map(r => `<polygon class="radar-grid" points="${axes.map((_, i) => xy(point(i, n, 100 * r))).join(' ')}"/>`).join('')
  // A missing axis has no numeric coordinate. Do not close a polygon through N/A as zero.
  const shape = points.every(Boolean) ? `<polygon class="radar-area" points="${points.map(xy).join(' ')}"/>` : points.map((p, i) => p && points[(i + 1) % n] ? `<line class="radar-value" x1="${p[0]}" y1="${p[1]}" x2="${points[(i + 1) % n][0]}" y2="${points[(i + 1) % n][1]}"/>` : '').join('')
  // Leave room for seven-character labels in the 15px embedded view.
  const viewBox = axes.some(axis => String(axis.label).length > 6) ? '-16 0 392 330' : '0 0 360 330'
  return `<svg class="decision-radar" viewBox="${viewBox}" role="img" aria-label="${esc(opts.label || '多维评估雷达图')}">${grids}${shape}${axes.map((axis, i) => {
    const end = point(i, n, 100); const label = point(i, n, 132); const p = points[i] ?? end
    return `<line class="radar-grid" x1="180" y1="165" x2="${end[0]}" y2="${end[1]}"/><g data-evidence-key="${esc(axis.key)}" tabindex="0" role="button" aria-label="查看${esc(axis.label)}依据"><circle class="${missing(axis) ? 'radar-na' : 'radar-dot'}" cx="${p[0]}" cy="${p[1]}" r="5"/><text x="${label[0]}" y="${label[1]}" text-anchor="middle">${esc(axis.label)}<tspan x="${label[0]}" dy="16">${missing(axis) ? 'N/A' : esc(axis.score)}</tspan></text></g>`
  }).join('')}</svg>${axes.some(missing) ? `<p class="decision-na-legend">${esc(opts.explanation || ({ trust: '冷启动保护：样本不足记 N/A，不按低分处理', process: '暂未采集到该维度公开验证结果，不按低分处理', triage: '部分评分维度缺少实时数据，记 N/A' }[opts.evaluationType || 'trust']))}</p>` : ''}`
}
function readableTime(value) {
  const date = new Date(value)
  if (!value || !Number.isFinite(date.getTime())) return '—'
  const pad = n => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}
const readableSummary = value => /^(ok|pass|passed|success)$/i.test(String(value ?? '').trim()) ? '检查已完成，结果通过' : String(value ?? '')
const readableRationale = value => String(value ?? '').replace(/recent_2d_handled/g, '近 2 日处理量').replace(/recent_7d_handled/g, '近 7 日处理量').replace(/recent_30d_handled/g, '近 30 日处理量').replace(/median_response_hours/g, '响应中位数')
const reviewCategoryLabels = { correctness: '正确性', maintainability: '可维护性', security: '安全性', performance: '性能', style: '规范', docs: '文档', documentation: '文档', testing: '测试', architecture: '架构' }
const formatReviewerName = value => {
  const cleaned = String(value ?? '').trim().replace(/^@+/, '')
  if (!cleaned) return '—'
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(cleaned) ? `@${cleaned}` : cleaned
}
export const formatReviewCategory = value => {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  return reviewCategoryLabels[raw.toLowerCase()] ?? raw
}
function pickDefaultSwimlaneCard(cards) {
  return cards.find(c => c.id === 'terminal')
    ?? cards.find(c => c.status === 'blocked' || c.status === 'pending_approval' || c.status === 'running')
    ?? [...cards].reverse().find(c => c.status === 'done')
    ?? cards[0]
}
function isMutedCapabilityCard(card) {
  return card?.executionState === 'short_circuited'
    || card?.executionState === 'not_run'
    || card?.executionState === 'disabled'
}
function formatCardExecutionStatus(card) {
  if (card?.executionState === 'short_circuited') return '未执行 / 已被前置拦截短路'
  if (card?.executionState === 'disabled') return '未执行（能力已关闭）'
  if (card?.executionState === 'not_run') return '未执行'
  return statusLabels[card?.status] ?? card?.status ?? '未知'
}
function renderCapabilityToggleTag(card) {
  if (typeof card?.enabled !== 'boolean') return ''
  return card.enabled
    ? '<span class="tag cap-toggle cap-enabled" data-capability-toggle="enabled">已开启</span>'
    : '<span class="tag cap-toggle cap-disabled" data-capability-toggle="disabled">已关闭</span>'
}
function focusCapabilityTitlesFor(focus) {
  if (!focus || typeof focus !== 'object') return null
  const stepId = String(focus.stepId || '').trim().toLowerCase()
  const scenarioId = String(focus.scenarioId || '').trim().toLowerCase()
  const stepLabel = String(focus.stepLabel || '').trim()
  if (stepId === 'intake-guard' || scenarioId === 'intake_coarse_screening') {
    if (stepId === 'pr-check') return { titles: ['PR 规范检查'], advisories: ['trust'], defaultEval: 'process' }
    return { titles: ['准入风控检查', '贡献者可信画像'], advisories: ['trust'], defaultEval: 'trust' }
  }
  if (stepId === 'intake-dedup' || scenarioId === 'issue_root_cause_dedup') {
    return { titles: ['同根查重与归并'], advisories: [], defaultEval: 'process' }
  }
  if (stepId === 'issue-check' || scenarioId === 'issue_missing_info') {
    return { titles: ['Issue 规范检查'], advisories: [], defaultEval: 'process' }
  }
  if (stepId === 'pr-check') {
    return { titles: ['PR 规范检查'], advisories: [], defaultEval: 'process' }
  }
  if (stepId === 'workflow-triage' || stepId === 'dsh-maintainer-triage' || scenarioId === 'reviewer_recommendation') {
    return { titles: ['维护者分诊推荐', '自动分类打标'], advisories: ['triage'], defaultEval: 'triage' }
  }
  if (stepId === 'review' || scenarioId === 'pr_incremental_review' || scenarioId === 'pr_competing_selection') {
    return { titles: ['AI 代码评审', 'AI 代码检视'], advisories: ['triage'], defaultEval: 'process' }
  }
  if (stepId === 'issue-verify') {
    return { titles: ['有效性核验', '有效性验证'], advisories: [], defaultEval: 'process' }
  }
  if (stepId === 'assisted-fix' || stepId === 'assisted_fix') {
    return { titles: ['辅助修复', '文档类自动修复'], advisories: [], defaultEval: 'process' }
  }
  if (stepId === 'auto-responder' || scenarioId === 'issue_auto_response') {
    return { titles: ['首响自动回复', '有效性核验', '辅助修复'], advisories: [], defaultEval: 'process' }
  }
  if (stepId === 'issue-triage-label') {
    return { titles: ['自动分类打标'], advisories: [], defaultEval: 'process' }
  }
  if (stepId === 'ci-doctor' || scenarioId === 'pr_ci_diagnosis') {
    return { titles: ['CI 故障诊断', 'CI 失败诊断'], advisories: [], defaultEval: 'process' }
  }
  if (stepId === 'stale-lifecycle' || scenarioId === 'stale_lifecycle') {
    return { titles: ['生命周期追踪'], advisories: [], defaultEval: 'process' }
  }
  if (stepLabel) {
    return { titles: [stepLabel], advisories: [], defaultEval: 'process' }
  }
  return null
}

function filterSwimlanesForFocus(swimlanes = [], focus = null) {
  const safeLanes = Array.isArray(swimlanes) ? swimlanes : []
  const spec = focusCapabilityTitlesFor(focus)
  if (!spec) return { lanes: safeLanes, spec: null }
  const filtered = safeLanes
    .map(lane => ({
      ...lane,
      cards: (lane.cards ?? []).filter(card => spec.titles.some(t => card.title === t || (card.title && card.title.includes(t)))),
    }))
    .filter(lane => lane.cards.length > 0)
  return filtered.length > 0 ? { lanes: filtered, spec } : { lanes: safeLanes, spec }
}

export function renderSwimlanesHtml(swimlanes = [], selectedCardId, opts = {}) {
  const safeLanes = Array.isArray(swimlanes) ? swimlanes : []
  const cards = safeLanes.flatMap(l => Array.isArray(l?.cards) ? l.cards : [])
  const selected = cards.find(c => c.id === selectedCardId) ?? pickDefaultSwimlaneCard(cards)
  const evidenceItems = Array.isArray(selected?.evidence) && selected.evidence.length > 0
    ? selected.evidence
    : (selected ? [{ key: 'summary-fallback', label: '判定摘要', evidence: readableSummary(selected.summary) || '暂无补充依据' }] : [])
  const autoOpenEvidence = Boolean(opts.autoOpenEvidence)
  return `<div class="decision-lanes">${safeLanes.map((lane, i) => `<section class="decision-lane"><header><span class="lane-number">${String(i + 1).padStart(2, '0')}</span><strong>${esc(lane.title)}</strong><small>${esc(lane.subtitle)}</small></header><div class="lane-cards">${(lane.cards ?? []).map(card => {
    const muted = isMutedCapabilityCard(card)
    const statusCls = muted ? 'muted' : (card.status || 'unknown')
    return `<button type="button" class="decision-node ${muted ? 'is-muted' : ''} ${card.id === selected?.id ? 'selected' : ''}" data-decision-card="${esc(card.id)}"${card.executionState ? ` data-execution-state="${esc(card.executionState)}"` : ''}><span class="decision-node-badges"><span class="tag">${esc(levelLabels[card.level] ?? card.level ?? '策略')}</span>${renderCapabilityToggleTag(card)}</span><strong>${esc(card.title)}</strong>${Array.isArray(card.maintainerLabels) && card.maintainerLabels.length ? `<span class="decision-maintainer-labels">${card.maintainerLabels.map(lbl => `<span class="tag decision" data-maintainer-label>${esc(lbl)}</span>`).join('')}</span>` : ''}<span class="decision-node-summary" title="${esc(readableSummary(card.summary))}">${esc(readableSummary(card.summary).slice(0, 100))}</span><span class="decision-status ${esc(statusCls)}">● ${esc(formatCardExecutionStatus(card))}</span><small>${esc(card.authority)}${card.egressMode ? ` · ${esc(card.egressMode)}` : ''}</small></button>`
  }).join('')}</div></section>`).join('')}</div>${selected ? `<section class="decision-inspection"><h3>${autoOpenEvidence ? '决策依据' : '只读检查'} · ${esc(selected.title)}</h3>${selected.slotDisplayName ? `<p>标准槽位：<code>${esc(selected.slotId ?? '')}</code>（${esc(selected.slotDisplayName)}）</p>` : ''}${typeof selected.enabled === 'boolean' || selected.executionState ? `<p>开关状态：${selected.enabled === false ? '已关闭' : selected.enabled === true ? '已开启' : '—'} · 执行状态：${esc(formatCardExecutionStatus(selected))}</p>` : ''}${Array.isArray(selected.maintainerLabels) && selected.maintainerLabels.length ? `<p>维护者动作：${selected.maintainerLabels.map(lbl => `<span class="tag decision">${esc(lbl)}</span>`).join(' ')}</p>` : ''}<p>${esc(readableSummary(selected.summary))}</p><p>门禁模式：${esc(selected.egressMode ?? '—')} · 更新时间：${esc(readableTime(selected.updatedAt))}</p>${evidenceItems.map((e, idx) => `<details ${autoOpenEvidence || idx < 2 ? 'open' : ''}><summary>${esc(e.label)}</summary><p>${esc(e.evidence)}</p></details>`).join('')}</section>` : ''}`
}
const breakdownAxes = candidate => ['moduleFit', 'loadHeadroom', 'roleFit', 'dutyBalance'].map((key, i) => ({ key, label: ['模块匹配', '负荷余量', '角色匹配', '职责均衡'][i], score: candidate?.scoreBreakdown?.[key] ?? null, isNa: candidate?.scoreBreakdown?.[key] == null, evidence: candidate?.rationale ?? '暂无推荐依据' }))
const workloadLabels = { openIssuesAssigned: '在途 Issue', openPrsReviewing: '待审 PR', openPrsEngaged: '参与 PR', activeWipWeighted: '在途加权', maxActiveWip: '负荷上限', recent2dHandled: '近 2 日处理', recent7dHandled: '近 7 日处理', recent30dHandled: '近 30 日处理', medianResponseHours: '响应中位数（小时）', availability: '可用性', loadPressureRatio: '负荷压力' }
const profileBadges = {
  cold_start_newcomer: { text: '🌱 新人冷启动保护', cls: 'decision' },
  trusted_contributor: { text: '⭐ 可信贡献者', cls: 'decision' },
  needs_extra_care: { text: '⚠️ 建议人工核验', cls: 'p0' },
  standard: { text: '👤 常规贡献者', cls: '' },
}
const verdictBadges = {
  admit: { text: 'L2 建议放行 (ADMIT)', cls: 'decision' },
  defer: { text: 'L2 建议降序暂缓 (DEFER)', cls: 'p1' },
  intercept: { text: 'L2 建议拦截 (INTERCEPT)', cls: 'p0' },
}
const queueLabels = { normal: '常规队列', expedite: '优先队列', lowest_defer: '降序暂缓', rejected_at_gate: '暂不入队' }
const compileLabels = { standard_queue: '常规编译', prioritize_compile: '优先编译', hold_manual_review: '等待人工核验', block_compile: '阻止编译' }
function renderProfileAdvisory(trust) {
  const prof = trust?.authorProfile
  const hasL2 = Boolean(trust?.pluginVersion || trust?.verdict)
  if (!prof && !hasL2) return ''
  const badgeInfo = prof ? (profileBadges[prof.guidanceBadge] ?? profileBadges.standard) : null
  const verdictInfo = trust?.verdict ? (verdictBadges[trust.verdict] ?? { text: `L2 ${String(trust.verdict).toUpperCase()}`, cls: 'shadow' }) : null
  const riskParts = []
  if (prof?.recentRiskHits?.guardHits) riskParts.push(`风控 ${prof.recentRiskHits.guardHits}`)
  if (prof?.recentRiskHits?.duplicates) riskParts.push(`重复 ${prof.recentRiskHits.duplicates}`)
  if (prof?.recentRiskHits?.checkFailures) riskParts.push(`检错 ${prof.recentRiskHits.checkFailures}`)
  const submitted = prof ? prof.issuesOpened + prof.prsOpened : 0
  const l1Meta = prof ? `@${prof.login} · 合入 ${prof.prsMerged} PR · 提交 ${submitted}${riskParts.length ? ` · ${riskParts.join(' / ')}` : ''}` : ''
  const highlights = Array.isArray(trust?.dimensionHighlights) && trust.dimensionHighlights.length
    ? trust.dimensionHighlights.join(' · ')
    : (trust?.coldStartProtected ? '样本不足（<3）记 N/A，冷启动保护不误杀新人' : '')
  const signals = Array.isArray(trust?.signals) ? trust.signals.slice(0, 4) : []
  return `<div class="sub-evidence" data-profile-advisory="true">
    <div class="sub-evidence-title"><span>开发者画像参考${hasL2 ? ` (L1 + L2 v${esc(trust.pluginVersion || '—')})` : ' (L1 实时)'}</span><span style="display:flex;gap:4px;flex-wrap:wrap;align-items:center;">${badgeInfo ? `<span class="tag ${esc(badgeInfo.cls)}">${esc(badgeInfo.text)}</span>` : ''}${verdictInfo ? `<span class="tag ${esc(verdictInfo.cls)}">${esc(verdictInfo.text)}</span>` : ''}${trust?.redlineTriggered ? '<span class="tag p0">触发红线项</span>' : ''}${trust?.talentCultivation?.eligibleForCandidateCommitter ? '<span class="tag decision">🌟 高潜 Committer 培养</span>' : ''}${trust?.coldStartProtected ? '<span class="tag shadow">冷启动 N/A</span>' : ''}</span></div>
    ${prof ? `<div style="font-size:11.5px;color:var(--text-muted);">${esc(l1Meta)}${prof.guidanceText ? ` — ${esc(prof.guidanceText)}` : ''}</div>` : ''}
    ${hasL2 ? `<div style="font-size:11.5px;color:var(--text-muted);margin-top:2px;">L2 建议（仅供参考）：${esc(queueLabels[trust.queuePriority] ?? trust.queuePriority ?? '—')} · ${esc(compileLabels[trust.compileGateRecommendation] ?? trust.compileGateRecommendation ?? '—')}${trust.reviewDepthPolicy === 'determined_by_change_impact_only' ? ' · 检视深度仅由改动影响决定' : ''}${trust.trustScore != null ? ` · 综合分 <strong>${esc(Math.round(trust.trustScore))}</strong>` : ''}${highlights ? ` · ${esc(highlights)}` : ''}</div>${trust.talentCultivation?.eligibleForCandidateCommitter && trust.talentCultivation.reason ? `<div style="font-size:11.5px;color:var(--ca-emerald, #22c55e);margin-top:3px;" data-talent-cultivation="true">🌟 人才培养建议：${esc(trust.talentCultivation.reason)}</div>` : ''}${signals.length ? `<ul class="signal-list">${signals.map(s => `<li><strong>[${esc(s.severity)}] ${esc(s.code)}</strong>：${esc(s.evidence)}</li>`).join('')}</ul>` : ''}` : ''}
  </div>`
}
function renderTriageAdvisory(triage) {
  const candidates = Array.isArray(triage?.candidates) ? triage.candidates : []
  const coReviewers = Array.isArray(triage?.coReviewers) ? triage.coReviewers : []
  const avoided = Array.isArray(triage?.avoidedOverloaded) ? triage.avoidedOverloaded : []
  if (!triage?.pluginVersion && !candidates.length && !coReviewers.length && !avoided.length) return ''
  const primary = candidates.filter(p => ['A', 'B'].includes(p.tier) && ['maintainer', 'committer'].includes(p.role) && !avoided.includes(p.handle))
  const rosterTag = triage?.rosterCommitSha ? ` · @${String(triage.rosterCommitSha).slice(0, 8)}` : ''
  return `<div class="sub-evidence" data-triage-advisory="true">
    <div class="sub-evidence-title"><span>L2 维护者分诊建议${triage?.pluginVersion ? ` (v${esc(triage.pluginVersion)}${esc(rosterTag)})` : ''}</span><span class="tag shadow">仅供参考，不自动派单</span></div>
    <div data-primary-reviewers>${primary.length ? `主审推荐：${primary.map(p => `<strong>@${esc(p.handle)}</strong> (${esc(p.tier)}档${p.mentorPaired ? '·导师配对' : ''})`).join(' → ')}` : '无合适的主审推荐，请人工核对'}</div>
    ${coReviewers.length ? `<div style="color:var(--ca-amber);">候补观察期陪审：${coReviewers.map(c => `<strong>@${esc(c.handle)}</strong> (导师 @${esc(c.mentor)} · 不独立计票)`).join(', ')}</div>` : ''}
    ${avoided.length ? `<div style="color:var(--text-muted);">建议避让过载人员：@${esc(avoided.join(', @'))}</div>` : ''}
  </div>`
}
function renderMaintainerAdvisories(view, allowedAdvisories = null) {
  if (view?.visibility !== 'maintainer_full') return ''
  const evaluations = Array.isArray(view.evaluations) ? view.evaluations : []
  const allowTrust = !Array.isArray(allowedAdvisories) || allowedAdvisories.includes('trust')
  const allowTriage = !Array.isArray(allowedAdvisories) || allowedAdvisories.includes('triage')
  const html = `${allowTrust ? renderProfileAdvisory(evaluations.find(e => e.id === 'trust')) : ''}${allowTriage ? renderTriageAdvisory(evaluations.find(e => e.id === 'triage')) : ''}`
  return html ? `<div class="decision-advisories">${html}</div>` : ''
}
function renderEvaluation(view, ui, focusSpec = null) {
  const allEvaluations = Array.isArray(view.evaluations) ? view.evaluations : []
  const evaluations = focusSpec && !ui.showAllLanes
    ? allEvaluations.filter(e => e.id === focusSpec.defaultEval || focusSpec.advisories.includes(e.id))
    : allEvaluations
  const effectiveEvals = evaluations.length > 0 ? evaluations : allEvaluations
  const evaluation = effectiveEvals.find(e => e.id === ui.evaluation)
    ?? (focusSpec ? effectiveEvals.find(e => e.id === focusSpec.defaultEval) : undefined)
    ?? effectiveEvals[0]
  if (!evaluation) return '<p>暂无评估</p>'
  const candidate = evaluation.candidates?.find(c => c.handle === ui.candidate) ?? evaluation.candidates?.[0]
  const rawAxes = evaluation.id === 'triage' ? breakdownAxes(candidate) : evaluation.axes
  const axes = Array.isArray(rawAxes) ? rawAxes.filter(axis => axis && typeof axis === 'object' && typeof axis.key === 'string' && typeof axis.label === 'string') : []
  const advisoryHtml = view?.visibility === 'maintainer_full'
    ? (evaluation.id === 'trust'
        ? renderProfileAdvisory(evaluation)
        : evaluation.id === 'triage'
          ? renderTriageAdvisory(evaluation)
          : '')
    : ''
  return `<nav class="decision-tabs">${effectiveEvals.map(e => `<button type="button" class="btn ${e.id === evaluation.id ? 'primary' : ''}" data-evaluation="${esc(e.id)}">${esc(e.title)}</button>`).join('')}</nav>${advisoryHtml ? `<div class="decision-advisories">${advisoryHtml}</div>` : ''}${evaluation.id === 'triage' ? `<div class="decision-candidates">${(evaluation.candidates ?? []).map(c => `<button type="button" class="btn ${c === candidate ? 'primary' : ''}" data-candidate="${esc(c.handle)}">@${esc(c.handle)} · ${esc(c.tier)} · ${esc(c.totalScore ?? '—')}</button>`).join('') || '暂无候选人'}</div>` : ''}
    ${renderRadarSvg(axes, { label: evaluation.title, evaluationType: evaluation.id })}<div class="decision-evidence">${axes.map(axis => `<details data-axis-evidence="${esc(axis.key)}" ${ui.evidence === axis.key ? 'open' : ''}><summary>${esc(axis.label)} <span>${missing(axis) ? 'N/A' : esc(axis.score)}</span></summary><p>${esc(readableRationale(axis.evidence))}</p></details>`).join('')}</div>
    ${candidate ? `<p>${esc(readableRationale(candidate.rationale))}</p><p>负荷核验：${candidate.capacityVerified ? '已核验' : '未核验'} · 过载风险：${esc(({ low: '低', medium: '中', high: '高', critical: '严重', unknown: '未知' })[candidate.burnoutRisk] ?? '未知')}</p><dl class="decision-workload">${Object.entries(workloadLabels).map(([key, label]) => `<div><dt>${label}</dt><dd>${esc(candidate.workloadSnapshot?.[key] ?? '—')}</dd></div>`).join('')}</dl><p>匹配模块：${esc(candidate.matchedModules?.join('、') || '—')}</p><p>匹配路径：${esc(candidate.matchedPaths?.join('、') || '—')}</p>` : ''}`
}
function renderReviewFeedback(feedback) {
  if (!feedback || typeof feedback !== 'object') return ''
  const findings = Array.isArray(feedback.findings) ? feedback.findings.filter(Boolean) : []
  const reviewers = Array.isArray(feedback.reviewers) && feedback.reviewers.length
    ? feedback.reviewers.map(r => esc(formatReviewerName(r))).join('、')
    : '—'
  const count = Number.isFinite(feedback.findingCount) ? feedback.findingCount : findings.length
  return `<section class="decision-inspection" data-review-feedback="true"><h3>检视结论 · ${esc(feedback.verdictLabel || feedback.verdict || '已评审')}</h3><p>评审人：${reviewers} · 检视条目：${esc(count)} 条</p>${findings.length ? findings.map(f => {
    const loc = f.path ? `<code>${esc(f.path)}${f.line ? `:${esc(f.line)}` : ''}</code> ` : ''
    const catLabel = formatReviewCategory(f.category)
    const cat = catLabel ? `<span class="tag">${esc(catLabel)}</span> ` : ''
    const who = f.reviewer ? `${esc(formatReviewerName(f.reviewer))} · ` : ''
    return `<p>${cat}${loc}${who}${esc(f.excerpt || '')}</p>`
  }).join('') : ''}</section>`
}
export function renderDecisionViewHtml(view, ui = {}) {
  if (!view) return '<div class="decision-empty">选择具体事项，查看决策轨迹与依据</div>'
  const agentAction = ui.renderAgentAction?.(view)
  const repoMeta = view.repository ? `<div class="decision-repo-meta">${renderPlatformTag(view.platform)}<span>${esc(view.repository)}</span></div>` : ''
  const hasFocus = Boolean(ui.focus && (ui.focus.stepId || ui.focus.scenarioId || ui.focus.stepLabel))
  const scoped = hasFocus && !ui.showAllLanes
    ? filterSwimlanesForFocus(view.swimlanes, ui.focus)
    : { lanes: view.swimlanes, spec: hasFocus ? focusCapabilityTitlesFor(ui.focus) : null }
  const focusBanner = hasFocus
    ? `<div class="notice-box" data-decision-focus-banner="true" style="display:flex;justify-content:space-between;align-items:center;gap:8px;"><span><strong>${ui.showAllLanes ? '完整全景视图' : '当前聚焦待决策项'}：</strong>${esc(ui.focus.stepLabel || ui.focus.stepId || ui.focus.scenarioId)}</span><button type="button" class="btn compact" data-decision-toggle-scope="${ui.showAllLanes ? 'focused' : 'all'}">${ui.showAllLanes ? '仅看当前待决策项' : '展开全部泳道'}</button></div>`
    : ''
  return `<header class="decision-header"><div>${repoMeta}<strong>${esc(String(view.kind || 'item').toUpperCase())} #${esc(view.number)} · ${esc(view.title)}</strong><p><span class="tag">${esc(renderStageLabel(view.stage, view.swimlanes))}</span> ${view.visibility === 'maintainer_full' ? '维护者完整决策视角' : '公开协同视角'}</p></div><button class="btn" data-decision-refresh>刷新</button><button class="btn" data-decision-close aria-label="关闭决策详情">关闭</button></header><nav class="decision-tabs"><button class="btn ${ui.tab !== 'evaluation' ? 'primary' : ''}" data-decision-tab="lanes">${hasFocus && !ui.showAllLanes ? '当前决策轨迹与依据' : '作业流泳道图'}</button><button class="btn ${ui.tab === 'evaluation' ? 'primary' : ''}" data-decision-tab="evaluation">评估依据与雷达图</button></nav><div class="decision-content">${focusBanner}${view.demo ? '<p class="notice-box">演示场景回执；画像与分诊来自本地插件评估，非生产运行记录。</p>' : ''}${view.truncated ? '<p class="notice-box">仅展示部分历史记录</p>' : ''}${view.takeover?.active ? `<p class="notice-box">人工接管中：@${esc(view.takeover.takenOverBy)} · ${esc(view.takeover.reason)}</p>` : ''}${ui.tab === 'evaluation' ? renderEvaluation(view, ui, hasFocus ? scoped.spec : null) : `${renderSwimlanesHtml(scoped.lanes, ui.selectedCardId, { autoOpenEvidence: hasFocus && !ui.showAllLanes })}${(!hasFocus || ui.showAllLanes || scoped.spec?.titles?.includes('AI 代码检视')) ? renderReviewFeedback(view.reviewFeedback) : ''}`}</div><footer class="decision-actions">${agentAction !== undefined ? agentAction : (view.nextActions ?? []).map((a, i) => `<button class="btn primary" data-decision-action="${i}">${esc(a.label)}</button>`).join('')}</footer>`
}
export function mountDecisionVisualizer(container, callbacks = {}) {
  let view = null; let ui = {}
  const identity = item => `${item?.repository || ''}|${item?.kind || ''}|${item?.number || ''}`
  const render = () => { container.innerHTML = renderDecisionViewHtml(view, { ...ui, renderAgentAction: callbacks.renderAgentAction }) }
  const click = event => {
    const button = event.target.closest?.('[data-decision-tab], [data-evaluation], [data-candidate], [data-decision-card], [data-evidence-key], [data-decision-refresh], [data-decision-close], [data-decision-action], [data-decision-toggle-scope]')
    if (!button || !container.contains(button)) return
    const d = button.dataset
    if (d.decisionRefresh !== undefined) return callbacks.onRefresh?.()
    if (d.decisionClose !== undefined) return callbacks.onClose?.()
    if (d.decisionAction !== undefined) return callbacks.onSendToAgent?.(view?.nextActions[Number(d.decisionAction)]?.prompt)
    if (d.decisionToggleScope) {
      ui.showAllLanes = d.decisionToggleScope === 'all'
      ui.selectedCardId = undefined
    }
    if (d.decisionTab) ui.tab = d.decisionTab
    if (d.evaluation) { ui.evaluation = d.evaluation; ui.candidate = undefined }
    if (d.candidate) ui.candidate = d.candidate
    if (d.decisionCard) ui.selectedCardId = d.decisionCard
    if (d.evidenceKey) ui.evidence = ui.evidence === d.evidenceKey ? undefined : d.evidenceKey
    render()
  }
  const key = event => { if ((event.key === 'Enter' || event.key === ' ') && event.target.matches?.('[data-evidence-key]')) { event.preventDefault(); click(event) } }
  container.addEventListener('click', click); container.addEventListener('keydown', key); render()
  return {
    update(next, opts = {}) {
      if (identity(next) !== identity(view)) ui = {}
      view = next
      if (opts && Object.prototype.hasOwnProperty.call(opts, 'focus')) {
        const nextFocusKey = opts.focus ? `${opts.focus.stepId || ''}|${opts.focus.scenarioId || ''}|${opts.focus.stepLabel || ''}` : ''
        const prevFocusKey = ui.focus ? `${ui.focus.stepId || ''}|${ui.focus.scenarioId || ''}|${ui.focus.stepLabel || ''}` : ''
        ui.focus = opts.focus || undefined
        if (nextFocusKey !== prevFocusKey) {
          ui.showAllLanes = false
          ui.selectedCardId = undefined
          ui.evaluation = undefined
        }
      }
      render()
    },
    clear() { view = null; ui = {}; render() },
    dispose() { container.removeEventListener('click', click); container.removeEventListener('keydown', key) },
  }
}
