import { WORKFLOW_PLUGIN_SLOT_REGISTRY, resolveWorkflowPluginSlot } from '../../policy-engine/src/index.ts'
import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createThursdayDemoHost, CommunityMcpGatewayService, GitcodeIdentityResolver, McpProtocolDispatcher, createGatewayRequestHandler } from '../src/index.ts'
import { detectSubmissionCollisions, type McpGatewayHost, type IndexedCommunityItem } from '../src/bridges/sa-runtime-host.ts'
import type { ResolvedCommunityIdentity, TargetDecisionTrace } from '../src/types.ts'
import { buildPublicItemDecisionView, buildFullItemDecisionView } from '../src/gateway/item-decision-view.ts'
import { mapTrustDimensions, mapTriageDetails } from '../src/enhancers/cann-profile-bridge.ts'
let base: McpGatewayHost
before(async () => { base = await createThursdayDemoHost() })
const item: IndexedCommunityItem = { kind: 'pr', number: 1, title: 'closed PR', body: '', state: 'merged', author: 'zhangyujia77', labels: [], assignees: [], changedPaths: ['cmake/a.ts'], stage: 'P8', updatedAt: '2026-12-10T00:00:00Z' }
const trace: TargetDecisionTrace = { pipelineEvents: { events: [{ id: 1, plugin: 'pr-check', outcome: 'passed', blocked: false, savedWork: false, detail: 'trust_score=12 S1_machine_burst active_wip_weighted=99', createdAt: '' }], truncated: false }, pluginCaches: [], drafts: [], decisions: [] }
function serviceFor(role: ResolvedCommunityIdentity['role'], extra: Partial<ResolvedCommunityIdentity> = {}, paths: readonly string[] = item.changedPaths) {
  const host: McpGatewayHost = { ...base, getIndexedItem: (kind, number) => kind === 'pr' && number === 1 ? { ...item, changedPaths: paths } : undefined,
    listIndexedItems: () => [], getStaticMaintainerCards: async () => [], getContributorStatuses: async () => [], resolveTargetChangedPaths: async () => paths,
    getTargetDecisionTrace: () => trace }
  const auth = new GitcodeIdentityResolver({ repository: base.repository, platform: base.platform, allowDemoPersonas: true })
  const service = new CommunityMcpGatewayService({ host, auth })
  const identity: ResolvedCommunityIdentity = { login: 'qianzehong', displayName: '', platform: 'gitcode', repository: base.repository, role, authMode: 'demo_persona', capabilities: { canPrecheckContract: true, canQueryOwnProgress: true, canViewMaintainerInbox: true, canViewCandidateCoReview: true, canApproveDraftAndDecision: true, canInitiatePreemptTakeover: true, canValidateRepoPolicyDraft: false, canAccessAdminConsole: false }, ...extra }
  service.authenticate = async token => { if (!token) return auth.resolveIdentity(token, host.hub.currentPolicy()); return identity }
  return { service, host }
}
test('decision visibility: maintainer/admin/repo-wide, all-files directory scope, candidate and ordinary contributor', async () => {
  const cases: [ResolvedCommunityIdentity['role'], Partial<ResolvedCommunityIdentity>, readonly string[], string][] = [
    ['maintainer', {}, [], 'maintainer_full'], ['maintainer', { isAdmin: true }, [], 'maintainer_full'],
    ['committer', { committerScope: 'repo_wide' }, [], 'maintainer_full'],
    ['committer', { committerScope: 'path_scoped' }, ['cmake/a.ts'], 'maintainer_full'],
    ['committer', { committerScope: 'path_scoped' }, ['cmake/a.ts', 'ops/other.ts'], 'contributor_public'],
    ['committer', { committerScope: 'path_scoped' }, [], 'contributor_public'],
    ['contributor', { login: 'TaoAnqi' }, ['cmake/a.ts'], 'contributor_public'], ['contributor', {}, [], 'contributor_public'],
  ]
  for (const [role, extra, paths, visibility] of cases) {
    const { service } = serviceFor(role, extra, paths)
    const view = await service.getItemDecisionView('token', 'pr', 1)
    assert.equal(view.visibility, visibility, `${role}/${JSON.stringify(paths)}`)
    assert.equal(view.swimlanes.length, 5)
    assert.equal(view.evaluations.length, visibility === 'maintainer_full' ? 3 : 1)
    if (visibility === 'contributor_public') assert.doesNotMatch(JSON.stringify(view), /trust_score|S1_machine_burst|active_wip_weighted|authorProfile|candidates/)
    assert.doesNotMatch(view.nextActions.map(a => a.prompt).join(''), /trust|[TS][1-6]|负荷|信用分|burnout/i)
  }
})
test('public builder never reads private subtrees; hostile title is sanitized; terminal target with no logs is 200', async () => {
  const privateTrace = { pipelineEvents: trace.pipelineEvents, get pluginCaches(): never { throw Error('private caches read') }, get authorProfileRaw(): never { throw Error('profile read') }, get drafts(): never { throw Error('draft read') }, get decisions(): never { throw Error('decision read') } }
  const view = buildPublicItemDecisionView({ ...item, title: '信用分 20 D1_identity_clarity T1_identity S1 active_wip_weighted' }, 'cann/ops-nn', privateTrace)
  assert.doesNotMatch(JSON.stringify(view), /信用分|D1_identity_clarity|T1_identity|\bS1\b|active_wip_weighted/)
  const { service, host } = serviceFor('contributor')
  host.getTargetDecisionTrace = () => ({ pipelineEvents: { events: [], truncated: false }, pluginCaches: [], drafts: [], decisions: [] })
  const noEvents = await service.getItemDecisionView('token', 'pr', 1)
  assert.equal(noEvents.swimlanes[0]!.cards[0]!.status, 'unknown')
  assert.equal(noEvents.swimlanes[4]!.cards[0]!.status, 'done')
  await assert.rejects(service.getItemDecisionView('token', 'issue', 999), { statusCode: 404 })
})
test('structured plugin mapping preserves mixed N/A, submetrics, real 4D dimension labels, nullable workload', () => {
  const dims = mapTrustDimensions({
    D1_identity_clarity: { dimension: 'D1_identity_clarity', weight: 0.15, score: null, tier: 'N/A', sub_metrics: [{ evidence: '身份未知' }] },
    D3_delivery_quality: { score: 73, tier: 'medium', sub_metrics: [{ evidence: '实际合入' }, { evidence: '' }, { evidence: '评审确认' }] },
  })
  assert.equal(dims.length, 4)
  assert.equal(dims[0]!.isNa, true)
  assert.equal(dims[2]!.score, 73)
  assert.equal(dims[2]!.label, '交付质量')
  assert.equal(dims[2]!.evidence, '实际合入；评审确认')
  const candidate = mapTriageDetails({ total_score: 81, capacity_verified: false, workload_snapshot: { open_issues_assigned: null, open_prs_reviewing: 0, recent_2d_handled: null }, score_breakdown: { module_fit: 80, load_headroom: 70, role_fit: 90, duty_balance: 60 } })
  assert.equal(candidate.workloadSnapshot?.openIssuesAssigned, null); assert.equal(candidate.workloadSnapshot?.openPrsReviewing, 0); assert.equal(candidate.scoreBreakdown?.loadHeadroom, 70)
})
test('HTTP exact parameters, authentication, missing target and repository header; MCP shares the same projection', async () => {
  const { service } = serviceFor('contributor')
  const handler = createGatewayRequestHandler({ service })
  async function call(path: string, token = 'token') {
    const req = Readable.from([]) as unknown as IncomingMessage
    Object.assign(req, { url: path, method: 'GET', headers: { host: 'localhost', ...(token ? { authorization: `Bearer ${token}` } : {}), 'x-community-repo': base.repository } })
    let status = 0; let data = ''
    const res = { setHeader() {}, writeHead(code: number) { status = code; return this }, end(chunk: unknown) { data += String(chunk ?? '') } } as unknown as ServerResponse
    await handler(req, res)
    return { status, data: JSON.parse(data) }
  }
  for (const path of ['foo/1', 'pr/0', 'pr/-1', 'pr/abc', 'pr/9007199254740992']) assert.equal((await call(`/gateway/api/items/${path}/decision-view`)).status, 400)
  assert.equal((await call('/gateway/api/items/pr/1/decision-view', '')).status, 401)
  assert.equal((await call('/gateway/api/items/pr/999/decision-view')).status, 404)
  const http = await call('/gateway/api/items/pr/1/decision-view'); assert.equal(http.status, 200)
  const protocol = new McpProtocolDispatcher(service)
  const rpc = await protocol.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'community_get_item_journey', arguments: { kind: 'pr', number: 1 } } }, 'token')
  assert.deepEqual((rpc?.result as any).structuredContent, http.data)
  const bad = await protocol.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'community_get_item_journey', arguments: { kind: 'pr', number: 0 } } }, 'token')
  assert.equal(bad?.error?.code, -32602)
})

test('Thursday demo exposes all requested targets, terminal sample, genuine six-axis cold start and per-target triage', async () => {
  const auth = new GitcodeIdentityResolver({ repository: base.repository, platform: base.platform, allowDemoPersonas: true })
  const service = new CommunityMcpGatewayService({ host: base, auth })
  for (const [kind, number] of [['pr', 18305], ['pr', 18301], ['pr', 18312], ['issue', 10213], ['issue', 10819], ['issue', 10901], ['issue', 10212]] as const) {
    const view = await service.getItemDecisionView('demo-pat-east_yang', kind, number)
    assert.equal(view.number, number); assert.equal(view.demo, true); assert.equal(view.swimlanes.length, 5)
    assert.equal(view.evaluations.length, 3)
    if (number === 18312) {
      assert.ok(view.evaluations.find(e => e.id === 'trust')!.axes.every(a => a.isNa))
      assert.ok(view.swimlanes.flatMap(l => l.cards).some(c => c.status === 'blocked'))
    }
  }
  const candidate = await service.getItemDecisionView('demo-pat-TaoAnqi', 'pr', 18305)
  assert.equal(candidate.visibility, 'contributor_public')
  assert.equal(candidate.evaluations.length, 1)
})

test('F1 aggregate-only targets never expose maintainer anti-abuse titles to public roles', async () => {
  for (const [role, login] of [['contributor', 'zhangyujia77'], ['contributor', 'TaoAnqi'], ['committer', 'qianzehong'], ['maintainer', 'east_yang']] as const) {
    const { service, host } = serviceFor(role, { login, committerScope: 'path_scoped' }, ['ops/outside.ts'])
    const internalTitle = '刷单洪峰：账号单数 99，反刷处置'
    host.getStaticMaintainerCards = async () => [{ cardId: 'aggregate', category: 'flood_anomaly_batch', priority: 'P1', stage: 'I0', title: internalTitle, summary: internalTitle, rawEventsCondensed: 99, savedDownstreamRuns: 0, savedNpuJobs: 0, targetNumbers: [10751], routedMaintainers: [], pairedCoReviewers: [], authorityStatus: 'Hypothesis_Pending_Human_Decision', availableActions: [] }]
    const view = await service.getItemDecisionView('token', 'issue', 10751)
    if (role === 'maintainer') assert.equal(view.title, internalTitle)
    else {
      assert.equal(view.visibility, 'contributor_public')
      assert.equal(view.title, 'Issue #10751')
      assert.doesNotMatch(JSON.stringify(view), /刷单|洪峰|账号单数|反刷/)
    }
  }
})

test('F4 verdicts distinguish pending approval, nonblocking shadow, allow and policy blocks', async () => {
  const { service, host } = serviceFor('maintainer')
  host.getIndexedItem = () => ({ ...item, state: 'open' })
  const cases = [
    { verdict: 'hold_draft' as const, plugin: 'pr-check', status: 'pending_approval', authority: 'Hypothesis', labelMatch: /待维护者审发/ },
    { verdict: 'record_shadow' as const, plugin: 'eval-dispatch', status: 'done', authority: 'Hypothesis', egressMode: 'shadow', labelMatch: /影子观察/ },
    { verdict: 'allow_auto' as const, plugin: 'review', status: 'done', authority: 'Decision' },
    { verdict: 'deny' as const, plugin: 'ci-doctor', status: 'blocked', authority: 'Decision', labelMatch: /策略门禁拦截/ },
    { verdict: 'quarantine' as const, plugin: 'intake-guard', status: 'blocked', authority: 'Decision', labelMatch: /策略门禁拦截/ },
  ]
  host.getTargetDecisionTrace = () => ({
    ...emptyTrace,
    drafts: [{ draftId: 'pending', actionId: 'pending', plugin: 'pr-check', kind: 'post_comment', status: 'pending', routedMaintainers: [], createdAt: '' }],
    decisions: cases.map(c => ({ id: c.verdict, plugin: c.plugin, actionKind: 'post_comment', source: 'runtime', trigger: 'pr.review', verdict: c.verdict, allowed: c.verdict === 'allow_auto', reasonCode: c.verdict, summary: '门禁依据', effectiveEgressMode: c.verdict === 'record_shadow' ? 'shadow' : 'draft', gateChain: [{ gate: 'G3_EGRESS', passed: false, reasonCode: 'TEST', summary: '处理策略' }], recordedAt: '' })),
  })
  const cards = (await service.getItemDecisionView('token', 'pr', 1)).swimlanes.flatMap(l => l.cards)
  for (const c of cases) {
    const card = cards.find(card => card.evidence.some(e => e.key === `decision-${c.verdict}`))!
    assert.ok(card, c.verdict)
    assert.equal(card.status, c.status, c.verdict)
    assert.equal(card.authority, c.authority, c.verdict)
    if (c.egressMode) assert.equal(card.egressMode, c.egressMode, c.verdict)
    if (c.labelMatch) assert.ok(card.maintainerLabels?.some(l => c.labelMatch!.test(l)), `${c.verdict} label`)
  }
})

test('H1 Coding Agent prompts identify same-number targets by repository, kind and number', () => {
  for (const repository of ['cann/ops-nn', 'other/same-number']) {
    const prompt = buildPublicItemDecisionView({ ...item, state: 'open' }, repository).nextActions[0]!.prompt
    assert.ok(prompt.includes(`repository=${repository}`)); assert.match(prompt, /kind=pr，number=1/)
    assert.match(prompt, /先核对 MCP 目标仓库.*一致，再调用/)
    assert.doesNotMatch(prompt, /信用分|[TS][1-6]|负荷|trust|burnout|loadHeadroom/)
  }
})

test('platform propagation on ItemDecisionView and Coding Agent prompt', async () => {
  const { service, host } = serviceFor('maintainer')
  host.getIndexedItem = () => ({ ...item, state: 'open' })
  const viewWithPlatform = await service.getItemDecisionView('token', 'pr', 1)
  assert.equal(viewWithPlatform.platform, host.platform)
  assert.ok(viewWithPlatform.nextActions[0]!.prompt.includes(`platform=${host.platform}`))
  const ghView = buildPublicItemDecisionView({ ...item, state: 'open' }, 'SunMao666/dsh-superagent-prototype', undefined, 'github')
  assert.equal(ghView.platform, 'github')
  assert.ok(ghView.nextActions[0]!.prompt.includes('platform=github'))
})

const emptyTrace: TargetDecisionTrace = { pipelineEvents: { events: [], truncated: false }, pluginCaches: [], drafts: [], decisions: [] }
const reviewFeedback = (verdict: 'approved' | 'commented' | 'changes_requested') => ({ verdict, verdictLabel: verdict, summary: '公开评审依据', reviewers: ['reviewer'], findingCount: 1, findings: [], localCodingAgentCommand: '' })
test('legacy public labels are conservative, review comments and merged state never invent approval', () => {
  for (const labels of [[], ['issue-check-passed'], ['issue-check-failed'], ['issue-check-passed', 'issue-check-failed']]) {
    const view = buildPublicItemDecisionView({ ...item, kind: 'issue', state: 'open', labels }, 'org/repo')
    const passed = labels.includes('issue-check-passed') && !labels.includes('issue-check-failed')
    assert.equal(view.evaluations[0]!.axes[0]!.score, passed ? 100 : null)
    if (labels.length) assert.equal(view.swimlanes[0]!.cards[0]!.status, passed ? 'done' : 'blocked')
  }
  for (const verdict of ['approved', 'commented', 'changes_requested'] as const) {
    const view = buildPublicItemDecisionView(item, 'org/repo', { ...emptyTrace, prReviewFeedback: reviewFeedback(verdict) })
    assert.equal(view.swimlanes[2]!.cards[0]!.status, 'done')
    assert.equal(view.reviewFeedback, undefined)
    if (verdict === 'changes_requested') assert.match(JSON.stringify(view.swimlanes[2]!.cards[0]!.evidence), /评审要求修改/)
    assert.equal(view.evaluations[0]!.axes[3]!.score, verdict === 'approved' ? 100 : null)
  }
  const merged = buildPublicItemDecisionView(item, 'org/repo', emptyTrace)
  assert.equal(merged.evaluations[0]!.axes[3]!.score, null)
  assert.match(merged.evaluations[0]!.axes[3]!.evidence, /已合入/)
  for (const state of ['merged', 'closed'] as const) assert.deepEqual(buildPublicItemDecisionView({ ...item, state }, 'org/repo').nextActions, [])
})
test('structured routing folds drafts and decisions into capability cards with maintainer labels, collapses history, and retires resolved or terminal holds', () => {
  const decision = (id: string, extra = {}): TargetDecisionTrace['decisions'][number] => ({ id, source: 'egress', trigger: 'egress:post_comment', verdict: 'hold_draft', allowed: false, reasonCode: 'DRAFT', gateChain: [], summary: '需要审发', recordedAt: '2026-12-11T00:00:00Z', ...extra })
  const draft = { draftId: 'd1', actionId: 'a1', kind: 'post_comment', scenarioId: 'issue_missing_info', status: 'approved', routedMaintainers: ['maint-a'], createdAt: '', resolvedAt: '2026-12-11T01:00:00Z' }
  const current = { ...emptyTrace, drafts: [draft], decisions: [
    decision('held', { scenarioId: 'issue_missing_info', actionKind: 'post_comment', draftId: 'd1' }),
    decision('labels', { scenarioId: 'issue_missing_info', actionKind: 'set_labels', verdict: 'allow_auto' }),
    decision('old', { scenarioId: 'reviewer_recommendation', actionKind: 'assign_reviewer' }),
    decision('latest', { scenarioId: 'reviewer_recommendation', actionKind: 'assign_reviewer', verdict: 'allow_auto', recordedAt: '2026-12-11T02:00:00Z' }),
    decision('verify', { plugin: 'issue-verify' }), decision('review', { scenarioId: 'pr_incremental_review' }),
    decision('close', { actionKind: 'close' }), decision('legacy'),
  ] }
  const view = buildFullItemDecisionView({ ...item, kind: 'issue', state: 'open' }, 'org/repo', current, {})
  const laneOf = (pred: (c: (typeof view.swimlanes)[number]['cards'][number]) => boolean) => view.swimlanes.find(l => l.cards.some(pred))!
  const cards = view.swimlanes.flatMap(l => l.cards)
  // No standalone "待审草稿 · ..." or "策略门禁 · ..." blocks; all cards represent concrete capabilities with maintainerLabels
  assert.ok(cards.every(c => !/^待审草稿|^策略门禁/.test(c.title)))
  const issueCheckCards = cards.filter(c => c.title === 'Issue 规范检查')
  assert.equal(issueCheckCards.length, 1)
  const issueCheckCard = issueCheckCards[0]!
  assert.equal(laneOf(c => c === issueCheckCard).id, 'lane-0')
  assert.equal(issueCheckCard.status, 'done')
  assert.ok(issueCheckCard.maintainerLabels?.some(l => l.includes('发布回复')))
  assert.ok(issueCheckCard.maintainerLabels?.some(l => l.includes('更新标签')))
  const triageCard = cards.find(c => c.title === '维护者分诊推荐' && c.evidence.some(e => e.evidence.includes('old')))!
  assert.equal(laneOf(c => c === triageCard).id, 'lane-2')
  assert.match(JSON.stringify(triageCard.evidence), /old/)
  assert.equal(laneOf(c => c.title === '有效性核验').id, 'lane-1')
  assert.equal(laneOf(c => c.title === 'AI 代码评审').id, 'lane-3')
  assert.equal(laneOf(c => c.title === '生命周期追踪').id, 'lane-4')
  const terminal = buildFullItemDecisionView(item, 'org/repo', current, {})
  assert.ok(terminal.swimlanes.flatMap(l => l.cards).every(c => c.status !== 'pending_approval'))
  for (const status of ['approved', 'rejected', 'discarded', 'expired']) {
    const resolved = buildFullItemDecisionView({ ...item, state: 'open' }, 'org/repo', { ...emptyTrace, drafts: [{ ...draft, status }], decisions: [decision('held', { draftId: 'd1' })] }, {})
    assert.ok(resolved.swimlanes.flatMap(l => l.cards).every(c => c.status !== 'pending_approval'))
  }
})
test('advisories precede empty placeholders, caches merge into event evidence without replacing current state/time', () => {
  const current: TargetDecisionTrace = { ...emptyTrace,
    pipelineEvents: { events: [{ id: 9, plugin: 'issue-check', outcome: 'passed', blocked: false, savedWork: false, detail: 'ok', createdAt: '2026-12-11T05:00:00Z' }], truncated: false },
    pluginCaches: [{ plugin: 'issue-check', result: { verdict: 'blocked', summary: '旧依据' }, updatedAt: '2026-12-10T00:00:00Z' }, { plugin: 'ci-doctor', result: { summary: '尚有诊断依据' }, updatedAt: '' }, { plugin: 'review', result: {}, updatedAt: '' }],
  }
  const view = buildFullItemDecisionView({ ...item, state: 'open' }, 'org/repo', current, {})
  for (const lane of view.swimlanes) assert.ok(!(lane.cards.length > 1 && lane.cards.some(c => c.title === '尚未观测')))
  const cards = view.swimlanes.flatMap(l => l.cards)
  const card = cards.find(c => c.id === 'event-9')!
  assert.equal(card.status, 'done'); assert.equal(card.updatedAt, '2026-12-11T05:00:00Z')
  assert.equal(card.title, 'Issue 规范检查'); assert.equal(card.summary, '检查已通过')
  assert.match(JSON.stringify(card.evidence), /旧依据/)
  assert.ok(!cards.some(c => c.id === 'cache-issue-check' || c.id === 'cache-review'))
  assert.equal(cards.filter(c => c.id === 'cache-ci-doctor').length, 1)
})
test('latest event or newer public review retires a historical held event; evidence retains earlier rounds', () => {
  const event = (id: number, outcome: string, createdAt: string) => ({ id, plugin: 'review', outcome, createdAt, blocked: outcome === 'changes_requested', savedWork: false, detail: outcome })
  const held = event(1, 'held_draft', '2026-12-11T01:00:00Z')
  const approved = event(2, 'approved', '2026-12-11T02:00:00Z')
  const current = { ...emptyTrace, pipelineEvents: { events: [held, approved], truncated: false } }
  const full = buildFullItemDecisionView({ ...item, state: 'open' }, 'org/repo', current, {})
  assert.equal(full.swimlanes[2]!.cards.length, 1)
  assert.equal(full.swimlanes[2]!.cards[0]!.status, 'done')
  assert.match(JSON.stringify(full.swimlanes[2]!.cards[0]!.evidence), /held_draft/)
  const publicReview = { ...reviewFeedback('approved'), findings: [{ reviewer: 'human', excerpt: 'LGTM', updatedAt: '2026-12-11T03:00:00Z' }] }
  const view = buildPublicItemDecisionView({ ...item, state: 'open' }, 'org/repo', { ...emptyTrace, pipelineEvents: { events: [held], truncated: false }, prReviewFeedback: publicReview })
  assert.equal(view.swimlanes[2]!.cards[0]!.status, 'done')
  assert.equal(view.evaluations[0]!.axes[3]!.score, 100)
  const newerBlock = buildPublicItemDecisionView(item, 'org/repo', { ...emptyTrace, pipelineEvents: { events: [event(3, 'changes_requested', '2026-12-11T04:00:00Z')], truncated: false }, prReviewFeedback: publicReview })
  assert.equal(newerBlock.evaluations[0]!.axes[3]!.score, null)
})

test('F4: legacy holds retire without matching pending drafts and never swallow another action', () => {
  const legacy = { id: 'old-comment', source: 'egress', trigger: 'egress:post_comment', verdict: 'hold_draft', allowed: false, reasonCode: 'DRAFT', summary: '历史回复', recordedAt: '', gateChain: [] }
  for (const status of ['approved', 'rejected', 'discarded', 'expired', 'absent']) {
    const drafts = status === 'absent' ? [] : [{ draftId: 'd', actionId: 'a', kind: 'post_comment', status, routedMaintainers: [], createdAt: '' }]
    const view = buildFullItemDecisionView({ ...item, state: 'open' }, 'org/repo', { ...emptyTrace, drafts: [...drafts,
      { draftId: 'labels', actionId: 'labels', kind: 'set_labels', status: 'pending', routedMaintainers: [], createdAt: '' }],
      decisions: [legacy, { ...legacy, id: 'label-hold', trigger: 'egress:set_labels' }] }, {})
    const cards = view.swimlanes.flatMap(l => l.cards)
    const old = cards.find(c => c.evidence.some(e => e.key === 'decision-old-comment'))
    assert.equal(old, undefined, status)
    const labelCard = cards.find(c => c.evidence.some(e => e.key === 'decision-label-hold'))!
    assert.equal(labelCard.status, 'pending_approval')
    assert.ok(labelCard.maintainerLabels?.some(l => l.includes('待维护者审发')))
  }
})

test('F3: incomplete review events cannot become full approval through their successfully published subset', () => {
  const feedback = reviewFeedback('approved')
  const view = buildPublicItemDecisionView({ ...item, state: 'open' }, 'org/repo', { ...emptyTrace,
    pipelineEvents: { events: [{ id: 1, plugin: 'review', outcome: 'failed', blocked: false, savedWork: false, detail: 'LGTM; security: timeout', createdAt: '2026-12-11T01:00:00Z' }], truncated: false },
    prReviewFeedback: { ...feedback, findings: [{ reviewer: 'correctness', excerpt: 'LGTM', updatedAt: '2026-12-11T02:00:00Z' }] },
  })
  assert.equal(view.evaluations[0]!.axes[3]!.score, null)
  assert.equal(view.swimlanes[2]!.cards[0]!.status, 'blocked')
})

test('public decision view preserves issue-triage-label and issue-verify outcomes, and maintainer view emits role-specific AI-Native nextActions', () => {
  const openIssue: IndexedCommunityItem = {
    kind: 'issue', number: 26, title: 'Ascend matmul NaN', body: '', state: 'open',
    author: 'ext-dev', labels: ['issue-check-passed', 'kind/bug'], assignees: [], changedPaths: [], stage: 'I2', updatedAt: '2026-12-13T00:00:00Z',
  }
  const trace = {
    pipelineEvents: {
      events: [
        { id: 1, plugin: 'issue-triage-label', outcome: 'kind/bug', blocked: false, savedWork: false, detail: 'kind/bug', createdAt: '2026-12-13T00:01:00Z' },
        { id: 2, plugin: 'issue-verify', outcome: 'out_of_scope', blocked: true, savedWork: false, detail: '超出本仓范围', createdAt: '2026-12-13T00:02:00Z' },
      ],
      truncated: false,
    },
    pluginCaches: [],
    drafts: [{ draftId: 'd1', actionId: 'a1', kind: 'post_comment', status: 'pending', routedMaintainers: ['alice'], createdAt: '2026-12-13T00:03:00Z' }],
    decisions: [],
  }
  const internalOnly = buildPublicItemDecisionView(openIssue, 'sunmao666/dsh-deepseek-prototype', trace, 'gitcode')
  assert.doesNotMatch(JSON.stringify(internalOnly), /超出本仓范围/)
  const pub = buildPublicItemDecisionView(openIssue, 'sunmao666/dsh-deepseek-prototype', {
    ...trace, publishedIssueVerification: { verdict: 'out_of_scope' },
  }, 'gitcode')
  assert.equal(pub.swimlanes[2]!.cards[0]!.title, '自动分类打标')
  assert.match(pub.swimlanes[2]!.cards[0]!.summary, /kind\/bug/)
  assert.equal(pub.swimlanes[1]!.cards[0]!.title, '有效性核验')
  assert.match(pub.swimlanes[1]!.cards[0]!.summary, /超出本仓范围/)

  const full = buildFullItemDecisionView(openIssue, 'sunmao666/dsh-deepseek-prototype', trace, {}, undefined, 'gitcode')
  assert.equal(full.nextActions.length, 1)
  assert.match(full.nextActions[0]!.label, /辅助审发/)
  assert.match(full.nextActions[0]!.prompt, /platform=gitcode.*repository=sunmao666\/dsh-deepseek-prototype.*community_maintainer_inbox/)
  assert.doesNotMatch(full.nextActions[0]!.prompt, /community_get_maintainer_inbox/)
})

test('public PR decision view synthesizes pr-check card and process score from pr-check-passed/failed labels', () => {
  const openPr: IndexedCommunityItem = {
    kind: 'pr', number: 12, title: 'docs: update guide', body: '', state: 'open',
    author: 'ext-dev', labels: ['pr-check-passed'], assignees: [], changedPaths: ['README.md'], stage: 'P1', updatedAt: '2026-12-13T00:00:00Z',
  }
  const pub = buildPublicItemDecisionView(openPr, 'sunmao666/dsh-deepseek-prototype', undefined, 'gitcode')
  assert.equal(pub.swimlanes[0]!.cards[0]!.title, 'PR 规范检查')
  assert.equal(pub.swimlanes[0]!.cards[0]!.status, 'done')
  assert.equal(pub.evaluations[0]!.axes[0]!.score, 100)
})

test('MCP prompt tool-name contract & structured PR reviewFeedback (path/line/excerpt) stay 100% aligned with registered MCP_TOOLS', async () => {
  const { listMcpToolsForRank } = await import('../src/mcp/protocol.ts')
  const registered = new Set(listMcpToolsForRank(99, { includeRepoArg: true, includeListReposTool: true }).map(t => t.name))
  const openPr: IndexedCommunityItem = {
    kind: 'pr', number: 9, title: 'docs: add scope note', body: '', state: 'open',
    author: 'ext-dev', labels: ['pr-check-passed'], assignees: [], changedPaths: ['docs/guide.md'], stage: 'P6', updatedAt: '2026-12-13T00:00:00Z',
  }
  const trace = {
    pipelineEvents: { events: [], truncated: false },
    pluginCaches: [],
    drafts: [{ draftId: 'd9', actionId: 'a9', kind: 'post_comment', status: 'pending', routedMaintainers: ['alice'], createdAt: '2026-12-13T00:01:00Z' }],
    decisions: [],
    prReviewFeedback: {
      verdict: 'changes_requested' as const,
      verdictLabel: '需修改',
      reviewers: ['guoqiangqi'],
      findingCount: 1,
      summary: '第 3 行范围表述不一致',
      findings: [{ reviewer: 'guoqiangqi', category: 'Maintainability', path: 'docs/guide.md', line: 3, excerpt: '文档开头第 3 行范围表述需对齐', updatedAt: '2026-12-13T00:02:00Z' }],
      localCodingAgentCommand: '@community-collab 目标 platform=gitcode repository=sunmao666/dsh-deepseek-prototype PR #9',
    },
  }
  const pub = buildPublicItemDecisionView(openPr, 'sunmao666/dsh-deepseek-prototype', trace, 'gitcode')
  const full = buildFullItemDecisionView(openPr, 'sunmao666/dsh-deepseek-prototype', trace, {}, undefined, 'gitcode')
  assert.equal(pub.reviewFeedback?.verdict, 'changes_requested')
  assert.equal(pub.reviewFeedback?.findings[0]?.path, 'docs/guide.md')
  assert.equal(pub.reviewFeedback?.findings[0]?.line, 3)
  assert.match(pub.nextActions[0]!.label, /修复评审意见/)
  for (const action of [...pub.nextActions, ...full.nextActions]) {
    const refs = action.prompt.match(/\bcommunity_[a-z0-9_]+\b/g) ?? []
    assert.ok(refs.length > 0, `expected MCP tool reference in prompt: ${action.prompt}`)
    for (const toolName of refs) {
      assert.ok(registered.has(toolName), `prompt references unregistered MCP tool "${toolName}"`)
    }
  }
})

test('detectSubmissionCollisions excludes closed and merged items from active collisions', () => {
  const mergedPr: IndexedCommunityItem = {
    kind: 'pr',
    number: 5,
    title: 'feat: add config helper with safety check',
    body: 'config helper safety check',
    state: 'merged',
    author: 'dev',
    labels: [],
    assignees: [],
    changedPaths: ['src/config.ts'],
    stage: 'P8',
    updatedAt: '2026-12-10T00:00:00Z',
  }
  const closedIssue: IndexedCommunityItem = {
    kind: 'issue',
    number: 6,
    title: 'config helper safety check failure',
    body: 'config helper safety check',
    state: 'closed',
    author: 'dev',
    labels: [],
    assignees: [],
    changedPaths: [],
    stage: 'I3',
    updatedAt: '2026-12-10T00:00:00Z',
  }
  const hits = detectSubmissionCollisions({
    repository: 'sunmao666/dsh-deepseek-prototype',
    kind: 'pr',
    title: 'feat: add config helper with safety check',
    body: 'Adds config helper safety check',
    changedPaths: ['src/config.ts'],
    items: [mergedPr, closedIssue],
    decisions: [],
    openTickets: [],
  })
  assert.deepEqual(hits, [])
})

test('MCP prompt fix-my-pr-ci accepts prNumber/pr_number and never fabricates demo PR 18312 when omitted', async () => {
  const { service } = serviceFor('contributor')
  const dispatcher = new McpProtocolDispatcher(service)
  const withSnake = await dispatcher.dispatch({
    jsonrpc: '2.0', id: 1, method: 'prompts/get',
    params: { name: 'fix-my-pr-ci', arguments: { pr_number: '9' } },
  }, 'demo-token') as { result?: { messages?: Array<{ content?: { text?: string } }> } }
  const snakeText = withSnake.result?.messages?.[0]?.content?.text ?? ''
  assert.match(snakeText, /prNumber=9/)
  assert.doesNotMatch(snakeText, /18312/)

  const omitted = await dispatcher.dispatch({
    jsonrpc: '2.0', id: 2, method: 'prompts/get',
    params: { name: 'fix-my-pr-ci', arguments: {} },
  }, 'demo-token') as { result?: { messages?: Array<{ content?: { text?: string } }> } }
  const omittedText = omitted.result?.messages?.[0]?.content?.text ?? ''
  assert.doesNotMatch(omittedText, /18312/)
  assert.match(omittedText, /community_my_work_status/)
  assert.match(omittedText, /community_diagnose_my_pr_ci/)
})

test('strict cross-platform PAT isolation prevents GitCode PAT on GitHub repo and GitHub PAT on GitCode repo', async () => {
  const { GatewayAuthError } = await import('../src/auth/gitcode-identity.ts')
  const compiled = base.hub.currentPolicy()

  let gitcodeCalledOnGithub = 0
  const ghResolver = new GitcodeIdentityResolver({
    repository: 'SunMao666/dsh-superagent-prototype',
    platform: 'github',
    allowGithubAuth: true,
    verifyGithubPatWithApi: async (pat) => {
      if (pat === 'ghp_valid_github_token_123456') return { login: 'gh-maintainer', name: 'GH Maintainer' }
      throw new GatewayAuthError(401, 'INVALID_GITHUB_PAT', 'bad github pat')
    },
  })
  await assert.rejects(
    () => ghResolver.resolveIdentity('valid-gitcode-pat-not-github', compiled),
    (err: unknown) => err instanceof GatewayAuthError && err.code === 'INVALID_GITHUB_PAT' && err.statusCode === 401,
  )
  assert.equal(gitcodeCalledOnGithub, 0)
  const ghOk = await ghResolver.resolveIdentity('ghp_valid_github_token_123456', compiled)
  assert.equal(ghOk.login, 'gh-maintainer')
  assert.equal(ghOk.platform, 'github')

  let githubCalledOnGitcode = 0
  const gcResolver = new GitcodeIdentityResolver({
    repository: 'sunmao666/dsh-deepseek-prototype',
    platform: 'gitcode',
    allowGithubAuth: true,
    verifyGithubPatWithApi: async () => {
      githubCalledOnGitcode += 1
      return { login: 'spoofed-maintainer', name: 'Spoofed' }
    },
  })
  await assert.rejects(
    () => gcResolver.resolveIdentity('ghp_valid_github_token_123456', compiled),
    (err: unknown) => err instanceof GatewayAuthError && err.code === 'INVALID_GITCODE_PAT' && err.statusCode === 401,
  )
  assert.equal(githubCalledOnGitcode, 0, 'GitCode repo must NEVER call GitHub /user to verify a GitHub PAT')
})

test('dual-host same-slug ambiguity (400/MCP -32602), wrong-platform rejection (404), and takeover repo isolation', async () => {
  const { createSaPolicyEngineBridgeGatewayHost } = await import('../src/bridges/sa-runtime-mount.ts')
  const { PolicyEngineCore, InMemoryPolicyStateStore } = await import('../../policy-engine/src/index.ts')

  // 1. Same-slug dual-host HTTP + MCP ambiguity & wrong-platform guard
  const ghSvc = serviceFor('contributor').service
  const gcSvc = serviceFor('contributor').service
  const ghDisp = new McpProtocolDispatcher(ghSvc)
  const gcDisp = new McpProtocolDispatcher(gcSvc)
  const peerList = [
    { id: 'proj:github', repository: 'org/shared', platform: 'github' as const },
    { id: 'proj:gitcode', repository: 'org/shared', platform: 'gitcode' as const },
    { id: 'only-gc', repository: 'org/only-gitcode', platform: 'gitcode' as const },
  ]
  const handler = createGatewayRequestHandler({
    service: gcSvc,
    dispatcher: gcDisp,
    listAvailableProjects: () => peerList,
    resolveRepoService: (sel) => {
      const k = sel.trim().toLowerCase()
      if (k === 'github:org/shared' || k === 'proj:github') return { service: ghSvc, dispatcher: ghDisp }
      if (k === 'gitcode:org/shared' || k === 'proj:gitcode') return { service: gcSvc, dispatcher: gcDisp }
      if (k === 'gitcode:org/only-gitcode' || k === 'org/only-gitcode' || k === 'only-gc') return { service: gcSvc, dispatcher: gcDisp }
      return undefined
    },
  })
  const invoke = async (method: string, url: string, body?: unknown) => {
    let status = 200
    let raw = ''
    const req = Readable.from(body ? [JSON.stringify(body)] : []) as unknown as IncomingMessage
    req.method = method
    req.url = url
    req.headers = { host: '127.0.0.1:3088', authorization: 'Bearer demo-token', ...(body ? { 'content-type': 'application/json' } : {}) }
    const res = {
      writeHead(code: number) { status = code; return this },
      setHeader() { return this },
      end(chunk?: string) { raw += chunk ?? '' },
    } as unknown as ServerResponse
    await handler(req, res)
    return { status, json: raw ? JSON.parse(raw) : null }
  }

  const ambigHttp = await invoke('GET', '/gateway/api/whoami?repo=org/shared')
  assert.equal(ambigHttp.status, 400)
  assert.equal(ambigHttp.json?.code, 'AMBIGUOUS_COMMUNITY_REPO')

  const wrongPlatHttp = await invoke('GET', '/gateway/api/whoami?platform=github&repo=org/only-gitcode')
  assert.equal(wrongPlatHttp.status, 404)
  assert.equal(wrongPlatHttp.json?.code, 'UNKNOWN_COMMUNITY_REPO')

  const exactGhHttp = await invoke('GET', '/gateway/api/whoami?platform=github&repo=org/shared')
  assert.equal(exactGhHttp.status, 200)

  const ambigMcp = await invoke('POST', '/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'community_whoami', arguments: { repo: 'org/shared' } },
  })
  assert.equal(ambigMcp.json?.error?.code, -32602)
  assert.equal(ambigMcp.json?.error?.data?.code, 'AMBIGUOUS_COMMUNITY_REPO')

  // 2. Dual-host shared policyEngine takeover isolation (GitCode PR #9 freeze must NOT freeze GitHub PR #9)
  const store = new InMemoryPolicyStateStore()
  const core = new PolicyEngineCore({ defaultRepoKey: 'org/gc-repo', stateStore: store })
  const sharedBridge = {
    stateStore: store,
    service: { core },
    getCompiled: (repo?: string) => core.getCompiled(repo || 'org/gc-repo'),
    effectiveView: (_op?: string, repo?: string) => ({
      repoKey: repo || 'org/gc-repo',
      effectiveYaml: 'version: 2\n',
      repoPolicy: { found: false, branch: 'main', commitSha: 'none' },
    }),
    listDrafts: () => [],
    isTicketTakenOver: (id: string) => store.isTicketTakenOver(id),
    listActiveTakeoverTicketIds: () => {
      const rec = store.getTakeoverSession('community:pr:9')
      return rec && (rec.phase === 'taking_over' || rec.phase === 'handed_over') ? ['community:pr:9'] : []
    },
    startTakeover: (ticketId: string, operatorLogin: string, _reason?: string, repoKey?: string) => {
      const now = new Date().toISOString()
      const rec = { ticketId, repoKey: repoKey ?? 'org/gc-repo', operatorLogin, phase: 'handed_over' as const, startedAt: now, updatedAt: now }
      store.saveTakeoverSession(rec)
      return rec
    },
    resumeTakeover: (ticketId: string, operatorLogin: string, _reason?: string, repoKey?: string) => {
      const now = new Date().toISOString()
      const rec = { ticketId, repoKey: repoKey ?? 'org/gc-repo', operatorLogin, phase: 'resumed' as const, startedAt: now, updatedAt: now }
      store.saveTakeoverSession(rec)
      return rec
    },
  }
  const gcHost = createSaPolicyEngineBridgeGatewayHost({
    platform: 'gitcode',
    getPrimarySource: () => 'gitcode',
    getRepository: () => 'org/gc-repo',
    policyEngine: sharedBridge as never,
    getForge: () => undefined,
  })
  const ghHost = createSaPolicyEngineBridgeGatewayHost({
    platform: 'github',
    getPrimarySource: () => 'github',
    getRepository: () => 'org/gh-repo',
    policyEngine: sharedBridge as never,
    getForge: () => undefined,
  })
  gcHost.hub.writeLeases.initiateTakeover({ ticketId: 'pr#9', operatorLogin: 'maint', operatorIsAuthorizedMaintainer: true })
  assert.equal(gcHost.hub.writeLeases.isTicketFrozen('pr#9'), true)
  assert.equal(gcHost.listActiveTakeovers?.().length, 1)
  assert.equal(ghHost.hub.writeLeases.isTicketFrozen('pr#9'), false, 'GitCode PR #9 takeover must NOT freeze GitHub PR #9')
  assert.equal(ghHost.hub.writeLeases.takeoverStatus('pr#9'), undefined)
  assert.equal(ghHost.listActiveTakeovers?.().length, 0, 'GitCode takeover must NOT appear in GitHub active takeovers')
})

test('maintainer decision view carries profile and triage advisories for the evidence panel', () => {
  const current: IndexedCommunityItem = { ...item, state: 'open', stage: 'P3' }
  const full = buildFullItemDecisionView(current, 'org/repo', { pipelineEvents: { events: [], truncated: false }, pluginCaches: [], drafts: [], decisions: [] }, {
    authorProfile: { login: 'zhangyujia77', trustTier: 'newcomer', prsMerged: 0, prsOpened: 1, issuesOpened: 1, recentRiskHits: { duplicates: 0, checkFailures: 0, guardHits: 0 }, guidanceBadge: 'cold_start_newcomer', guidanceText: '首次贡献', source: 'sa_corpus_plus_cann_l2' },
    cannTrustAdvisory: { pluginId: 'dsh-community-contributor-trust-gate', pluginVersion: '0.2.1', authority: 'Hypothesis', egressMode: 'shadow', verdict: 'admit', queuePriority: 'normal', compileGateRecommendation: 'standard_queue', contributorArchetype: 'cold_start_newcomer', coldStartProtected: true, triggeredSignals: [], reviewDepthPolicy: 'determined_by_change_impact_only', dimensionHighlights: ['身份清晰度 N/A'] },
    cannTriageAdvisory: { pluginId: 'dsh-community-maintainer-triage', pluginVersion: '0.6.1', authority: 'Hypothesis', egressMode: 'shadow', rosterCommitSha: 'abcdef1234567890', recommendedPrimary: [], coReviewers: [], avoidedOverloaded: [], executiveSummary: '无' },
  })
  const trust = full.evaluations.find(entry => entry.id === 'trust')
  const triage = full.evaluations.find(entry => entry.id === 'triage')
  assert.equal(trust?.verdict, 'admit')
  assert.equal(trust?.pluginVersion, '0.2.1')
  assert.equal(trust?.coldStartProtected, true)
  assert.deepEqual(trust?.dimensionHighlights, ['身份清晰度 N/A'])
  assert.equal(trust?.authorProfile?.login, 'zhangyujia77')
  assert.equal(triage?.pluginVersion, '0.6.1')
  assert.equal(triage?.rosterCommitSha, 'abcdef1234567890')
  const pub = buildPublicItemDecisionView(current, 'org/repo', { pipelineEvents: { events: [], truncated: false }, pluginCaches: [], drafts: [], decisions: [] })
  assert.equal(pub.evaluations.some(entry => entry.id === 'trust' || entry.id === 'triage'), false)
  assert.doesNotMatch(JSON.stringify(pub), /pluginVersion|rosterCommitSha|coldStartProtected/)
})

test('a validity label charged to first-response egress stays on the verify card', () => {
  const current: IndexedCommunityItem = { ...item, kind: 'issue', state: 'open', stage: 'I2', title: 'docs gap' }
  const view = buildFullItemDecisionView(current, 'org/repo', {
    pipelineEvents: { truncated: false, events: [
      { id: 1, plugin: 'issue-verify', outcome: 'valid', blocked: false, savedWork: true, detail: '文档与脚本不一致', createdAt: '2026-12-15T01:19:10.634Z' },
      { id: 2, plugin: 'auto-responder', outcome: 'verified_reply', blocked: false, savedWork: true, detail: '已回复', createdAt: '2026-12-14T12:28:40.772Z' },
    ] },
    pluginCaches: [],
    drafts: [{
      draftId: 'labels', actionId: 'labels', scenarioId: 'issue_auto_response', kind: 'set_labels', actionKind: 'set_labels',
      status: 'approved', routedMaintainers: [], createdAt: '2026-12-15T01:19:10.627Z', resolvedAt: '2026-12-15T01:19:20.000Z',
    }],
    decisions: [{
      id: 'label-decision', source: 'runtime', scenarioId: 'issue_auto_response', actionKind: 'set_labels', trigger: 'egress:set_labels',
      verdict: 'hold_draft', allowed: false, reasonCode: 'held', gateChain: [], summary: '外发动作 set_labels 进入人工草稿队列', recordedAt: '2026-12-15T01:19:10.627Z', draftId: 'labels',
    }],
  }, {})
  const titles = view.swimlanes.flatMap(lane => lane.cards.map(card => card.title))
  assert.equal(titles.filter(title => title === '首响自动回复').length, 1)
  const verify = view.swimlanes[1]!.cards.find(card => card.title === '有效性核验')
  assert.ok(verify)
  assert.ok(verify!.evidence.some(entry => entry.key === 'draft-labels'))
  assert.equal(view.swimlanes[1]!.cards.filter(card => card.title === '有效性核验').length, 1)
})

test('Issue and PR lanes follow topology sequence with exact event, cache, draft, decision and advisory placement', () => {
  const issueTitles = ['Issue 准入查重', 'Issue 沙箱复现', 'Issue 分诊派单', 'Issue 辅助修复', '验收与交付闭环']
  const prTitles = ['PR 准入查重', 'PR 评估调度', 'AI 代码检视', 'CI 智能编排', 'PR 合入验收与交付闭环']
  const cases: { kind: 'issue' | 'pr'; plugins: string[][]; titles: string[]; subtitles: string[] }[] = [
    { kind: 'issue', plugins: [['intake-guard', 'issue-check', 'intake-dedup', 'dsh-contributor-trust-gate'], ['issue-verify', 'sandbox-repro', 'auto-responder'], ['issue-triage-label', 'assign', 'set_labels'], ['assisted-fix', 'workflow-dispatch', 'code'], ['stale-lifecycle', 'close', 'merge']], titles: issueTitles, subtitles: ['社区准入', '沙箱复现', '分诊派单', '辅助修复', '事项闭环'] },
    { kind: 'pr', plugins: [['intake-guard', 'pr-check', 'intake-dedup', 'security-check'], ['eval-dispatch', 'vit', 'dsh-contributor-trust-gate'], ['review', 'reviewer', 'pr_incremental_review'], ['ci-doctor', 'ci-orchestrator', 'pr_ci_diagnosis'], ['dsh-maintainer-triage', 'merge-acceptance', 'stale-lifecycle', 'close', 'merge']], titles: prTitles, subtitles: ['社区准入', '评估调度', '代码检视', 'CI 编排', '合入闭环'] },
  ]
  for (const { kind, plugins, titles, subtitles } of cases) {
    const current: IndexedCommunityItem = { ...item, kind, state: 'open', stage: kind === 'pr' ? 'P1' : 'I1' }
    const names = plugins.flat()
    const trace: TargetDecisionTrace = {
      pipelineEvents: { truncated: false, events: names.map((plugin, id) => ({ id, plugin, outcome: 'passed', blocked: false, savedWork: false, detail: '', createdAt: '2026-12-14T00:00:00Z' })) },
      pluginCaches: names.map(plugin => ({ plugin, result: { summary: 'cached' }, updatedAt: '' })),
      drafts: names.map(plugin => ({ draftId: plugin, actionId: plugin, plugin, scenarioId: plugin, kind: 'post_comment', status: 'pending', routedMaintainers: [], createdAt: '' })),
      decisions: names.map(plugin => ({ id: plugin, source: 'runtime', plugin, scenarioId: plugin, trigger: plugin, verdict: 'allow_auto', allowed: true, reasonCode: 'allowed', gateChain: [], summary: '', recordedAt: '' })),
    }
    const full = buildFullItemDecisionView(current, 'org/repo', trace, {})
    assert.deepEqual(full.swimlanes.map(l => l.title), titles)
    assert.deepEqual(full.swimlanes.map(l => l.subtitle), subtitles)
    const cacheOnly = buildFullItemDecisionView(current, 'org/repo', { ...trace, pipelineEvents: { events: [], truncated: false }, drafts: [], decisions: [] }, {})
    for (const [lane, group] of plugins.entries()) {
      for (const plugin of group) {
        const laneCards = full.swimlanes[lane]!.cards
        const eventKey = `event-${names.indexOf(plugin)}`
        const evCard = laneCards.find(c => c.id === eventKey || c.evidence.some(e => e.key === eventKey))
        assert.ok(evCard, `${kind}/event-${plugin} -> ${lane}`)
        assert.equal(laneCards.filter(c => c.title === evCard!.title).length, 1, `${kind}/${plugin} capability is shown once`)
        assert.ok(laneCards.some(c => c.evidence.some(e => e.key === `draft-${plugin}`)), `${kind}/draft-${plugin} folded into lane ${lane}`)
        assert.ok(laneCards.some(c => c.evidence.some(e => e.key === `decision-${plugin}`)), `${kind}/decision-${plugin} folded into lane ${lane}`)
        assert.ok(laneCards.every(c => !/^待审草稿|^策略门禁/.test(c.title)), `${kind} lane ${lane} only renders capability cards`)
        assert.ok(cacheOnly.swimlanes[lane]!.cards.some(c => c.id === `cache-${plugin}` || c.evidence.some(e => e.key === `cache-${plugin}`)), `${kind}/cache ${plugin}`)
      }
    }
    assert.equal(full.swimlanes[kind === 'issue' ? 0 : 1]!.cards.filter(c => c.title === '贡献者可信画像').length, 1)
    assert.equal(full.swimlanes[kind === 'issue' ? 2 : 4]!.cards.filter(c => c.title === '维护者分诊推荐').length, 1)
    if (kind === 'pr') {
      const p0 = buildFullItemDecisionView({ ...current, stage: 'P0' }, 'org/repo', emptyTrace, {})
      assert.ok(p0.swimlanes[0]!.cards.some(c => c.id === 'trust'))
      const p2 = buildFullItemDecisionView({ ...current, stage: 'P2' }, 'org/repo', emptyTrace, {})
      assert.ok(p2.swimlanes[1]!.cards.some(c => c.id === 'trust'))
    }
  }
})

test('every registered Issue/PR default plugin card follows its resolved canonical slot lane', () => {
  const checked = new Set<string>()
  for (const slot of Object.values(WORKFLOW_PLUGIN_SLOT_REGISTRY)) {
    if (slot.workflow === 'client') continue
    // Shared trust plugins are stage-dependent: use the stage of the slot under test.
    const current: IndexedCommunityItem = { ...item, kind: slot.workflow, state: 'open', stage: slot.stages[0]! }
    for (const plugin of slot.defaultPluginIds) {
      const resolved = resolveWorkflowPluginSlot(plugin, { kind: current.kind, stage: current.stage })!
      assert.equal(resolved.slotId, slot.slotId, `${plugin} resolves to ${slot.slotId}`)
      const expectedLane = Math.min(slot.sequence - 1, 4)
      const trace: TargetDecisionTrace = { ...emptyTrace,
        pipelineEvents: { truncated: false, events: [{ id: 1, plugin, outcome: 'passed', blocked: false, savedWork: false, detail: '', createdAt: '' }] },
        pluginCaches: [{ plugin, result: { summary: 'cached' }, updatedAt: '' }],
      }
      const view = buildFullItemDecisionView(current, 'org/repo', trace, {})
      const lane = view.swimlanes.findIndex(l => l.cards.some(c => c.id === 'event-1'))
      assert.equal(lane, expectedLane, `${slot.slotId}/${plugin}`)
      assert.equal(view.swimlanes[lane]!.cards.find(c => c.id === 'event-1')!.slotId, resolved.slotId)
      const cached = buildFullItemDecisionView(current, 'org/repo', { ...trace, pipelineEvents: { truncated: false, events: [] } }, {})
      assert.ok(cached.swimlanes[expectedLane]!.cards.some(c => c.id === `cache-${plugin}`), plugin)
      checked.add(plugin)
    }
  }
  for (const plugin of ['auto-responder', 'dsh-sandbox-fixer', 'gate-rules-db', 'p8-sha-acceptance', 'delivery-closure']) assert.ok(checked.has(plugin))
})

test('short-circuited and policy-disabled capabilities render as muted placeholders with toggle and execution states', () => {
  const openIssue: IndexedCommunityItem = { ...item, kind: 'issue', number: 41, state: 'open', stage: 'I1', title: 'Rate-limited issue' }
  const blockedTrace: TargetDecisionTrace = {
    ...emptyTrace,
    pipelineEvents: {
      truncated: false,
      events: [{ id: 45, plugin: 'intake-guard', outcome: 'rate_limited', blocked: true, savedWork: true, detail: '提交频率超出限额', createdAt: '2026-12-16T10:49:09Z' }],
    },
  }
  const view = buildFullItemDecisionView(
    openIssue,
    'oss-compass-cann-demo/ops-nn',
    blockedTrace,
    { cannTrustAdvisory: { pluginId: 'dsh-community-contributor-trust-gate', pluginVersion: '0.2.1', authority: 'Hypothesis', egressMode: 'shadow', verdict: 'admit', queuePriority: 'normal', compileGateRecommendation: 'standard_queue', contributorArchetype: 'cold_start_newcomer', coldStartProtected: true, triggeredSignals: [] } },
    undefined,
    'gitcode',
    {
      'intake-guard': true,
      'intake-dedup': true,
      'issue-check': true,
      'dsh-contributor-trust-gate': true,
      'issue-verify': false,
      'auto-responder': true,
      'issue-triage-label': true,
      'dsh-maintainer-triage': true,
      'assisted-fix': false,
      'stale-lifecycle': false,
    },
  )
  const lane0 = view.swimlanes[0]!.cards
  assert.deepEqual(lane0.map(c => c.title), ['准入风控检查', '同根查重与归并', 'Issue 规范检查', '贡献者可信画像'])
  assert.equal(lane0[0]!.enabled, true)
  assert.equal(lane0[0]!.executionState, 'executed')
  assert.equal(lane0[0]!.status, 'blocked')

  assert.equal(lane0[1]!.enabled, true)
  assert.equal(lane0[1]!.executionState, 'short_circuited')
  assert.equal(lane0[1]!.status, 'skipped')
  assert.match(lane0[1]!.summary, /准入风控检查.*前置拦截短路/)

  assert.equal(lane0[2]!.enabled, true)
  assert.equal(lane0[2]!.executionState, 'short_circuited')
  assert.equal(lane0[2]!.status, 'skipped')

  assert.equal(lane0[3]!.enabled, true)
  assert.equal(lane0[3]!.executionState, 'executed')
  assert.equal(lane0[3]!.status, 'done')

  const verifyCard = view.swimlanes[1]!.cards.find(c => c.title === '有效性核验')!
  assert.equal(verifyCard.enabled, false)
  assert.equal(verifyCard.executionState, 'disabled')
  assert.equal(verifyCard.status, 'skipped')

  const assistedFixCard = view.swimlanes[3]!.cards.find(c => c.title === '辅助修复')!
  assert.equal(assistedFixCard.enabled, false)
  assert.equal(assistedFixCard.executionState, 'disabled')
})

test('guard-override upgrades 准入风控检查 to done, unlabeled set_labels does not leak into disabled 自动分类打标, and markdown summary is sanitized', () => {
  const overriddenIssue: IndexedCommunityItem = {
    ...item,
    kind: 'issue',
    number: 46,
    state: 'open',
    stage: 'I1',
    title: 'Bug report after guard-override',
    labels: ['guard-override', 'issue-check-failed'],
  }
  const trace: TargetDecisionTrace = {
    ...emptyTrace,
    pipelineEvents: {
      truncated: false,
      events: [
        { id: 1, plugin: 'intake-guard', outcome: 'rate_limited', blocked: true, savedWork: true, detail: '提交频率超出限额', createdAt: '2026-12-16T10:49:09Z' },
        { id: 2, plugin: 'issue-check', outcome: 'failed', blocked: true, savedWork: false, detail: '### 提交内容检查：未通过\n| 检查项 | 检查结果 |\n| --- | --- |\n| 复现步骤 | 缺失 |', createdAt: '2026-12-16T10:50:12Z' },
      ],
    },
    decisions: [
      {
        id: 'dec-set-labels-only',
        actionKind: 'set_labels',
        source: 'gitcode',
        trigger: 'issue_check',
        verdict: 'allow',
        allowed: true,
        reasonCode: 'ISSUE_CHECK_LABEL',
        gateChain: [],
        summary: 'issue-check applied issue-check-failed label',
        recordedAt: '2026-12-16T10:50:12Z',
      },
    ],
  }
  const view = buildFullItemDecisionView(
    overriddenIssue,
    'oss-compass-cann-demo/ops-nn',
    trace,
    {},
    undefined,
    'gitcode',
    {
      'intake-guard': true,
      'intake-dedup': true,
      'issue-check': true,
      'dsh-contributor-trust-gate': true,
      'issue-triage-label': false,
    },
  )
  const guardCard = view.swimlanes[0]!.cards.find(c => c.title === '准入风控检查')!
  assert.equal(guardCard.status, 'done')
  assert.match(guardCard.summary, /guard-override|核验放行/)

  const checkCard = view.swimlanes[0]!.cards.find(c => c.title === 'Issue 规范检查')!
  assert.equal(checkCard.status, 'blocked')
  assert.doesNotMatch(checkCard.summary, /###|\|\s*---/)

  const labelCard = view.swimlanes[2]!.cards.find(c => c.title === '自动分类打标')!
  assert.equal(labelCard.enabled, false)
  assert.equal(labelCard.executionState, 'disabled')
  assert.equal(labelCard.status, 'skipped')
})

test('Issue remediation names only the verified target, independently from issue-verify guidance', async () => {
  const { host, service } = serviceFor('contributor', {
    login: item.author, capabilities: {
      canViewMaintainerInbox: false, canQueryOwnProgress: true, canAccessAdminConsole: false,
      canViewCandidateCoReview: false, canInitiatePreemptTakeover: false, canApproveDraftAndDecision: false,
      canValidateRepoPolicyDraft: false, canPrecheckContract: true,
    },
  })
  Object.defineProperty(host, 'platform', { value: 'gitcode' })
  const action = { action: 'fix_issue_template', kind: 'issue', number: 1, platform: 'gitcode', repository: host.repository } as const
  const current = { ...item, kind: 'issue', state: 'open', labels: ['issue-check-failed'], stage: 'I0' } as const
  host.getIndexedItem = () => current
  host.getTargetDecisionTrace = () => emptyTrace
  host.getIssueCheck = () => ({ status: 'failed', action })
  const view = await service.getItemDecisionView('token', 'issue', 1)
  assert.deepEqual(view.remediationAction, action)
  assert.match(view.nextActions[0]!.label, /整改/)
  host.getIndexedItem = () => ({ ...current, author: 'someone-else' })
  assert.equal((await service.getItemDecisionView('token', 'issue', 1)).remediationAction, undefined)
  host.getIndexedItem = () => ({ ...current, labels: ['issue-check-passed'] })
  host.getIssueCheck = () => ({ status: 'passed' })
  host.getTargetDecisionTrace = () => ({ ...emptyTrace, publishedIssueVerification: { verdict: 'needs_info' } })
  const verified = await service.getItemDecisionView('token', 'issue', 1)
  assert.equal(verified.remediationAction, undefined)
  assert.doesNotMatch(verified.nextActions[0]!.label, /整改/)
})

test('terminal rate-limit evidence is public, proposed draft content stays in the maintainer trace', () => {
  const current = { ...item, kind: 'issue' as const, state: 'closed' as const, labels: ['rate-limited'] }
  const currentTrace = { ...emptyTrace, drafts: [{
    draftId: 'guard', actionId: 'guard', kind: 'post_comment', scenarioId: 'intake_coarse_screening',
    status: 'pending', routedMaintainers: ['maint-a'], createdAt: '', proposedSummary: 'unpublished-guard-assessment',
  }] }
  const pub = buildPublicItemDecisionView(current, 'org/repo', currentTrace)
  assert.match(pub.swimlanes[4]!.cards.find(c => c.id === 'terminal')!.summary, /频控.*关闭/)
  assert.doesNotMatch(JSON.stringify(pub), /unpublished-guard-assessment|maint-a/)
  const full = buildFullItemDecisionView(current, 'org/repo', currentTrace, {})
  assert.match(JSON.stringify(full.swimlanes), /unpublished-guard-assessment/)
})
