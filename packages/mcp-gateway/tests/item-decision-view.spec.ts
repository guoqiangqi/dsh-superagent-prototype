import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createThursdayDemoHost, CommunityMcpGatewayService, GitcodeIdentityResolver, McpProtocolDispatcher, createGatewayRequestHandler } from '../src/index.ts'
import type { McpGatewayHost, IndexedCommunityItem } from '../src/bridges/sa-runtime-host.ts'
import type { ResolvedCommunityIdentity, TargetDecisionTrace } from '../src/types.ts'
import { buildPublicItemDecisionView } from '../src/gateway/item-decision-view.ts'
import { mapTrustDimensions, mapTriageDetails } from '../src/enhancers/cann-profile-bridge.ts'
let base: McpGatewayHost
before(async () => { base = await createThursdayDemoHost() })
const item: IndexedCommunityItem = { kind: 'pr', number: 1, title: 'closed PR', body: '', state: 'merged', author: 'zhangyujia77', labels: [], assignees: [], changedPaths: ['cmake/a.ts'], stage: 'P4', updatedAt: '2026-12-10T00:00:00Z' }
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
  const view = buildPublicItemDecisionView({ ...item, title: '信用分 20 T1_identity S1 active_wip_weighted' }, 'cann/ops-nn', privateTrace)
  assert.doesNotMatch(JSON.stringify(view), /信用分|T1_identity|\bS1\b|active_wip_weighted/)
  const { service, host } = serviceFor('contributor')
  host.getTargetDecisionTrace = () => ({ pipelineEvents: { events: [], truncated: false }, pluginCaches: [], drafts: [], decisions: [] })
  const noEvents = await service.getItemDecisionView('token', 'pr', 1)
  assert.equal(noEvents.swimlanes[0]!.cards[0]!.status, 'unknown')
  assert.equal(noEvents.swimlanes[4]!.cards[0]!.status, 'done')
  await assert.rejects(service.getItemDecisionView('token', 'issue', 999), { statusCode: 404 })
})
test('structured plugin mapping preserves mixed N/A, submetrics, real dimension labels, nullable workload', () => {
  const dims = mapTrustDimensions({ T1_identity: { dimension: 'T1_identity', weight: .15, score: null, tier: 'N/A', sub_metrics: [{ evidence: '身份未知' }] }, T2_delivery: { score: 73, tier: 'high', sub_metrics: [{ evidence: '实际合入' }, { evidence: '' }, { evidence: '评审确认' }] } })
  assert.equal(dims[0]!.isNa, true); assert.equal(dims[1]!.score, 73); assert.equal(dims[1]!.label, '交付表现'); assert.equal(dims[1]!.evidence, '实际合入；评审确认')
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
  const verdicts = ['hold_draft', 'record_shadow', 'allow_auto', 'deny', 'quarantine'] as const
  host.getTargetDecisionTrace = () => ({ ...trace, decisions: verdicts.map(verdict => ({ id: verdict, source: 'runtime', trigger: 'pr.review', verdict, allowed: verdict === 'allow_auto', reasonCode: verdict, summary: '门禁依据', effectiveEgressMode: verdict === 'record_shadow' ? 'shadow' : 'draft', gateChain: [{ gate: 'G3_EGRESS', passed: false, reasonCode: 'TEST', summary: '处理策略' }], recordedAt: '' })) })
  const cards = (await service.getItemDecisionView('token', 'pr', 1)).swimlanes.flatMap(l => l.cards)
  const get = (v: string) => cards.find(c => c.id === `decision-${v}`)!
  assert.equal(get('hold_draft').status, 'pending_approval'); assert.equal(get('hold_draft').authority, 'Hypothesis'); assert.match(get('hold_draft').summary, /待维护者审发/)
  assert.equal(get('record_shadow').status, 'done'); assert.equal(get('record_shadow').authority, 'Hypothesis'); assert.equal(get('record_shadow').egressMode, 'shadow'); assert.match(get('record_shadow').summary, /仅影子观察，不阻断主流程/)
  assert.equal(get('allow_auto').status, 'done')
  for (const v of ['deny', 'quarantine']) { assert.equal(get(v).status, 'blocked'); assert.equal(get(v).authority, 'Decision'); assert.match(get(v).summary, /出口\/准入策略判定/) }
})

test('H1 Coding Agent prompts identify same-number targets by repository, kind and number', () => {
  for (const repository of ['cann/ops-nn', 'other/same-number']) {
    const prompt = buildPublicItemDecisionView(item, repository).nextActions[0]!.prompt
    assert.ok(prompt.includes(`repository=${repository}`)); assert.match(prompt, /kind=pr，number=1/)
    assert.match(prompt, /先核对 MCP 目标仓库.*一致，再调用/)
    assert.doesNotMatch(prompt, /信用分|[TS][1-6]|负荷|trust|burnout|loadHeadroom/)
  }
})

test('platform propagation on ItemDecisionView and Coding Agent prompt', async () => {
  const { service, host } = serviceFor('maintainer')
  const viewWithPlatform = await service.getItemDecisionView('token', 'pr', 1)
  assert.equal(viewWithPlatform.platform, host.platform)
  assert.ok(viewWithPlatform.nextActions[0]!.prompt.includes(`platform=${host.platform}`))
  const ghView = buildPublicItemDecisionView(item, 'SunMao666/dsh-superagent-prototype', undefined, 'github')
  assert.equal(ghView.platform, 'github')
  assert.ok(ghView.nextActions[0]!.prompt.includes('platform=github'))
})
