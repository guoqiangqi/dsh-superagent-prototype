import type { SaPolicyEngineBridgeLike } from '../src/bridges/sa-runtime-mount.ts'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { before, test } from 'node:test'
import { createThursdayDemoHost, createSaPolicyEngineBridgeGatewayHost, CommunityMcpGatewayService, GitcodeIdentityResolver, InMemoryAtomGitForge, createGatewayRequestHandler, McpProtocolDispatcher } from '../src/index.ts'
import { InMemoryPolicyStateStore, type CompiledPolicy } from '../../policy-engine/src/index.ts'
import { detectSubmissionCollisions, type IndexedCommunityItem, type McpGatewayHost } from '../src/bridges/sa-runtime-host.ts'
import { compareNotifications, compareWorkItems, effectiveItemStage, isDocumentOnlyExempt } from '../src/gateway/workflow-presentation.ts'
import type { OutboundGovernanceReceipt, ContributorWorkItemStatus } from '../src/types.ts'
let demo: McpGatewayHost
before(async () => { demo = await createThursdayDemoHost() })
const item = (number: number, extra: Partial<IndexedCommunityItem> = {}): IndexedCommunityItem => ({ kind: 'pr', number, title: '回归事项', body: '', state: 'open', author: 'zhangyujia77', labels: [], assignees: [], changedPaths: ['docs/a.md'], stage: 'P3', updatedAt: '2026-12-11T02:00:00Z', ...extra })
async function fixture(items = [item(7)], getTargetDecisionTrace?: McpGatewayHost['getTargetDecisionTrace']) {
  const forge = new InMemoryAtomGitForge(demo.repository)
  for (const i of items) forge.seedItem(i.number, i.kind === 'pr', { number: i.number, title: i.title, body: '', state: i.state, user: { login: i.author }, labels: i.labels.map(name => ({ name })), assignees: [], updatedAt: i.updatedAt })
  const stateStore = new InMemoryPolicyStateStore()
  let compiled = demo.hub.currentPolicy()
  const receipts: OutboundGovernanceReceipt[] = []
  const bridge = { stateStore, getCompiled: () => compiled, service: { core: { getOrgBaseline: () => demo.getOrgBaseline!(), getCircuitBreaker: () => demo.hub.circuitBreaker, getStateStore: () => stateStore } },
    effectiveView: () => ({ repoKey: demo.repository, effectiveYaml: '', repoPolicy: { found: false, branch: 'master', commitSha: 'sha' } }), listDrafts: () => [], isTicketTakenOver: () => false, startTakeover: () => ({}), resumeTakeover: () => ({}), listAuditReceipts: () => receipts } as any
  const host = createSaPolicyEngineBridgeGatewayHost({ policyEngine: bridge, getRepository: () => demo.repository, getPrimarySource: () => 'gitcode', getForge: () => forge, listCorpusItems: () => items, getTargetDecisionTrace })
  const service = new CommunityMcpGatewayService({ host, auth: new GitcodeIdentityResolver({ repository: demo.repository, allowDemoPersonas: true }) })
  return { forge, host, service, bridge, receipts, setCompiled: (value: CompiledPolicy) => { compiled = value } }
}
test('actual contributor response orders open work by epoch, then invalid/missing times by number', async () => {
  const f = await fixture([item(99, { updatedAt: '2026-12-11T09:00:00+08:00' }), item(3, { updatedAt: '2026-12-11T02:00:00Z' }), item(9, { updatedAt: 'bad' }), item(10, { updatedAt: '' })])
  const view = await f.service.getMyWorkStatus('demo-pat-zhangyujia77')
  assert.deepEqual(view.items.map(i => i.number), [3, 99, 10, 9])
  assert.ok(view.items[0]!.updatedAt)
  assert.deepEqual([item(100, { state: 'closed' }), item(1)].sort(compareWorkItems).map(i => i.number), [1, 100])
})
test('document exemption requires real paths, all documentation, and no mandatory target-branch verification', async () => {
  const f = await fixture()
  const base = demo.hub.currentPolicy()
  const noRules = { ...base, business: { ...base.business, workflow: { ...base.business.workflow, requireCiForMerge: false } }, verification: { docOnlyExemptGlobs: ['docs/**', '*.md'], rules: [] } }
  f.setCompiled(noRules)
  Object.assign(f.forge, { checkStatus: async () => ({ state: 'pending' }) })
  assert.deepEqual((await f.host.getContributorStatuses('zhangyujia77'))[0]!.missingVerificationReceipts, [])
  for (const paths of [[], ['src/a.ts'], ['docs/a.md', 'src/a.ts']]) assert.equal(isDocumentOnlyExempt(paths, noRules, 'master'), false)
  for (const rule of [
    { requiredCiJobs: ['unit'], requiredHardwareLabels: [] },
    { requiredCiJobs: [], requiredHardwareLabels: ['npu:A2'] },
  ]) {
    const required = { ...noRules, verification: { ...noRules.verification, rules: [{ id: 'mandatory', targetBranches: ['master'], paths: ['**'], optionalCiJobs: [], retroactive: false, ...rule }] } }
    f.setCompiled(required)
    assert.deepEqual((await f.host.getContributorStatuses('zhangyujia77'))[0]!.missingVerificationReceipts, ['目标分支最新 SHA 门禁回执'])
    assert.equal(isDocumentOnlyExempt(['docs/a.md'], required, 'other'), true)
  }
})
test('review public fallback strips repeated categories and remains available in the decision trace', async () => {
  const f = await fixture()
  f.forge.comments = async () => [{ id: 1, actor: 'east_yang', at: '2026-12-11T01:00:00Z', text: '**Correctness**\n[correctness]: Correctness: 要求修改边界检查。' }]
  const status = (await f.host.getContributorStatuses('zhangyujia77'))[0]!
  assert.equal(status.prReviewFeedback?.summary, '[Correctness] 要求修改边界检查。')
  assert.equal(status.stage, 'P3')
  const trace = await f.host.getTargetDecisionTrace!('pr', 7)
  assert.equal(trace.prReviewFeedback?.verdict, 'changes_requested')
  const view = await f.service.getItemDecisionView('demo-pat-zhangyujia77', 'pr', 7)
  assert.equal(view.stage, status.stage)
  assert.equal(view.swimlanes[2]!.cards[0]!.status, 'blocked')
})
test('receipts resolve only known local targets, retain concrete steps, and update real target state', async () => {
  const f = await fixture([item(7, { state: 'merged' })])
  const receipt: OutboundGovernanceReceipt = { receiptId: 'known', timestamp: '', action: 'review_decision:publish', targetRef: 'PR#7 (old-id)', stepLabel: 'PR 代码评审', operatorLogin: 'east_yang', operatorRole: 'maintainer', gateVerdict: 'send_auto', trace: {} as any, platformNote: '已完成' }
  f.receipts.push(receipt, { ...receipt, receiptId: 'unknown', targetRef: 'legacy' }, { ...receipt, receiptId: 'foreign', repository: 'other/repo' })
  const list = f.host.listAuditReceipts()
  assert.equal(list[0]!.stepLabel, 'PR 代码评审'); assert.equal(list[0]!.targetKind, 'pr'); assert.equal(list[0]!.targetNumber, 7)
  assert.equal(list[0]!.targetState, 'merged'); assert.equal(list[0]!.repository, demo.repository)
  assert.match(list[0]!.targetUrl!, /\/pull\/7$/)
  assert.equal(list[1]!.targetUrl, undefined); assert.equal(list[1]!.targetState, undefined)
  assert.equal(list[2]!.targetUrl, undefined)
})
test('notifications prioritize only urgent delivery, otherwise epoch ordering ignores severity and read state', () => {
  const inputs = [
    { timestamp: '2026-12-11T09:00:00+08:00', deliveryLevel: 'unread_dot' as const, severity: 'success', id: 'old-green' },
    { timestamp: 'invalid', deliveryLevel: 'silent' as const, severity: 'info', id: 'invalid' },
    { timestamp: '2026-12-11T03:00:00Z', deliveryLevel: 'silent' as const, severity: 'info', id: 'new-read' },
    { timestamp: '2026-12-10T00:00:00Z', deliveryLevel: 'urgent_popup' as const, severity: 'action_needed', id: 'urgent' },
    { timestamp: '2026-12-11T02:00:00Z', deliveryLevel: 'unread_dot' as const, severity: 'info', id: 'new-blue' },
  ]
  assert.deepEqual(inputs.sort(compareNotifications).map(n => n.id), ['urgent', 'new-read', 'new-blue', 'old-green', 'invalid'])
})
test('collision filtering applies equally to indexed items and confirmed decisions, retaining distinctive symbols', () => {
  const defaults = { kind: 'pr' as const, repository: 'sunmao666/dsh-deepseek-prototype', body: '', changedPaths: [], openTickets: [] }
  const generic = 'sunmao666 dsh deepseek prototype docs markdown README git GitHub related summary issue PR version check update fix add file section prerequisites'
  const decisions = [{ decisionId: 'DEC-CARD-PR-9', revision: 1, kind: 'competing_pr_selection', summary: generic, primaryNumber: 9, relatedNumbers: [], confirmedBy: 'maintainer', confirmedAt: '', goalTicketId: 'unrelated' }] as any
  assert.deepEqual(detectSubmissionCollisions({ ...defaults, title: generic, items: [item(9, { title: generic })], decisions }), [])
  assert.deepEqual(detectSubmissionCollisions({ ...defaults, title: 'parser', items: [item(9, { title: 'parser' })], decisions: [] }), [])
  assert.equal(detectSubmissionCollisions({ ...defaults, title: 'parser overflow', items: [item(9, { title: 'parser overflow' })], decisions: [] }).length, 1)
  assert.equal(detectSubmissionCollisions({ ...defaults, title: 'ForeachAdd', items: [item(9, { title: 'ForeachAdd bf16' })], decisions: [] })[0]?.number, 9)
})

test('maintainer draft, contributor status and journey use identical stages including failed-label downgrade', async () => {
  for (const labels of [[], ['pr-check-failed'], ['pr-check-passed', 'pr-check-failed']]) {
    const source = item(27, { labels })
    const f = await fixture([source])
    const base = await createThursdayDemoHost()
    base.gatedForge!.draftQueue.length = 0
    base.gatedForge!.draftQueue.push({ actionId: 'stage-review', kind: 'post_comment', scenarioId: 'pr_incremental_review', targetNumber: 27, isPull: true, routedMaintainers: ['east_yang'], createdAt: source.updatedAt, payload: { op: 'comment', body: '### PR 代码评审\n请确认。' }, trace: { snapshotId: base.hub.currentPolicy().snapshot.snapshotId, evaluatedDomainHash: 'h', baselineCommitSha: 'a'.repeat(40), gate: 'G3_EGRESS', effectiveMode: 'draft', circuitTripped: false, reasonCode: 'DRAFT' } })
    const host = { ...f.host, gatedForge: base.gatedForge, getStaticMaintainerCards: async () => [] }
    const service = new CommunityMcpGatewayService({ host, auth: new GitcodeIdentityResolver({ repository: host.repository, allowDemoPersonas: true }) })
    const status = (await service.getMyWorkStatus('demo-pat-zhangyujia77')).items[0]!
    const inbox = await service.getMaintainerInbox('demo-pat-east_yang')
    const card = inbox.cards.find(c => c.heldDraft?.actionId === 'stage-review')!
    const view = await service.getItemDecisionView('demo-pat-zhangyujia77', 'pr', 27)
    assert.equal(status.stage, labels.includes('pr-check-failed') ? 'P0' : 'P3')
    assert.equal(card.stage, status.stage)
    assert.equal(card.heldDraft?.structuredReview?.target.stage, status.stage)
    assert.equal(view.stage, status.stage)
  }
})
test('enriched receipt metadata cannot bypass candidate observation filtering', async () => {
  const receipt = (number: number): OutboundGovernanceReceipt => ({ receiptId: `r-${number}`, action: 'approve_draft', timestamp: '', targetRef: `PR#${number}`, stepLabel: 'PR 代码评审', targetKind: 'pr', targetNumber: number, targetState: 'open', repository: demo.repository, platform: demo.platform, targetUrl: `https://atomgit.com/${demo.repository}/pull/${number}`, operatorLogin: 'east_yang', operatorRole: 'maintainer', gateVerdict: 'allow', trace: {} as any, platformNote: '已完成' })
  const host = { ...demo, listAuditReceipts: () => [receipt(18312), receipt(183129)] }
  const service = new CommunityMcpGatewayService({ host, auth: new GitcodeIdentityResolver({ repository: demo.repository, allowDemoPersonas: true, now: () => '2026-12-08T06:00:00Z' }) })
  const inbox = await service.getMaintainerInbox('demo-pat-TaoAnqi')
  assert.ok(inbox.recentAuditReceipts.some(r => r.targetNumber === 18312))
  assert.ok(!inbox.recentAuditReceipts.some(r => r.targetNumber === 183129))
})
test('live notification generation has independent gate-unblocked copy and chronological nonurgent items', async () => {
  const rows = [item(7, { labels: ['pr-check-passed'], updatedAt: '2026-12-11T09:00:00+08:00' }), item(8, { labels: ['pr-check-passed'], updatedAt: '2026-12-11T02:00:00Z' })]
  const statuses: ContributorWorkItemStatus[] = rows.map(row => ({ ...row, waitingReason: '后续评审要求修改，错误串味文本', statusSummary: '当前进度', pendingApproverRoles: [], missingVerificationReceipts: [], nextContributorAction: '', appealEntry: { available: false, instruction: '' } }))
  const host = { ...demo, listIndexedItems: () => rows, getContributorStatuses: async () => statuses, listOpenGoalTickets: () => [], listConfirmedDecisions: () => [], getStaticMaintainerCards: async () => [] }
  const service = new CommunityMcpGatewayService({ host, auth: new GitcodeIdentityResolver({ repository: demo.repository, allowDemoPersonas: true }) })
  const feed = await service.getRoleNotifications('demo-pat-zhangyujia77')
  const notices = feed.items.filter(n => n.category === 'gate_unblocked_progress')
  assert.deepEqual(notices.map(n => n.targetNumber), [8, 7])
  assert.ok(notices.every(n => !n.summary.includes('错误串味文本') && n.summary.includes('前置规范检查已通过并放行')))
})
test('cross-repository HTTP aggregation keeps urgent-first epoch order without binding a port', async () => {
  const make = (repository: string, notices: { notificationId: string; timestamp: string; deliveryLevel: string; severity: string }[]) => {
    const host = { ...demo, repository, getContributorStatuses: async () => [], getStaticMaintainerCards: async () => [], listIndexedItems: () => [], listOpenGoalTickets: () => [], listConfirmedDecisions: () => [] }
    const service = new CommunityMcpGatewayService({ host, auth: new GitcodeIdentityResolver({ repository, allowDemoPersonas: true }) })
    service.getRoleNotifications = async token => ({ viewer: await service.authenticate(token), repository, items: notices.map(n => ({ ...n, repository, category: 'gate_unblocked_progress', audienceReason: '你是作者', targetKind: 'pr', targetNumber: 7, title: n.notificationId, summary: '' })), totalCount: notices.length, unreadCount: notices.length, urgentPopupCount: 0, unreadDotCount: notices.length, acknowledgedNotificationIds: [] }) as any
    return service
  }
  const a = make('org/a', [{ notificationId: 'old-green', timestamp: '2026-12-11T09:00:00+08:00', deliveryLevel: 'unread_dot', severity: 'success' }, { notificationId: 'urgent', timestamp: '2026-12-10T00:00:00Z', deliveryLevel: 'urgent_popup', severity: 'action_needed' }])
  const b = make('org/b', [{ notificationId: 'new-blue', timestamp: '2026-12-11T02:00:00Z', deliveryLevel: 'unread_dot', severity: 'info' }, { notificationId: 'invalid', timestamp: 'bad', deliveryLevel: 'silent', severity: 'info' }])
  const handler = createGatewayRequestHandler({ service: a, listAvailableProjects: () => ['org/a', 'org/b'].map(repository => ({ id: repository, repository, platform: 'github' as const })), resolveRepoService: repository => { const service = repository === 'org/a' ? a : b; return { service, dispatcher: new McpProtocolDispatcher(service) } } })
  const req = Object.assign(Readable.from([]), { method: 'GET', url: '/gateway/api/workspace/summary', headers: { host: 'localhost', authorization: 'Bearer demo-pat-zhangyujia77' } }) as unknown as IncomingMessage
  let status = 0; let text = ''
  const res = { setHeader() {}, writeHead(code: number) { status = code; return this }, end(body: unknown) { text = String(body) } } as unknown as ServerResponse
  await handler(req, res)
  assert.equal(status, 200)
  assert.deepEqual(JSON.parse(text).notifications.map((n: any) => n.notificationId), ['urgent', 'new-blue', 'old-green', 'invalid'])
})

test('F1/F5: real mount → contributor service never reads enumerable private trace getters or publishes held drafts', async () => {
  let privateReads = 0
  const visibilityCalls: unknown[] = []
  const trace = { pluginCaches: [], drafts: [], decisions: [], pipelineEvents: { events: [{ id: 1, plugin: 'review', outcome: 'held_draft', blocked: false, savedWork: false, detail: '待维护者审发', createdAt: '' }], truncated: false } }
  for (const field of ['pluginCaches', 'authorProfileRaw', 'drafts', 'decisions']) Object.defineProperty(trace, field, {
    enumerable: true, get() { privateReads++; throw new Error(`private field read: ${field}`) },
  })
  const f = await fixture(undefined, (_kind, _number, visibility) => { visibilityCalls.push(visibility); return trace as import('../src/types.ts').TargetDecisionTrace })
  const view = await f.service.getItemDecisionView('demo-pat-zhangyujia77', 'pr', 7)
  assert.equal(view.visibility, 'contributor_public')
  assert.deepEqual(visibilityCalls, ['public'])
  assert.equal(privateReads, 0)
  assert.doesNotMatch(JSON.stringify(view), /待维护者审发|held_draft|pending_approval/)
  assert.equal(view.evaluations[0]!.axes[3]!.score, null)
})

for (const [text, verdict] of [
  ['尚未评审通过，请等待测试结果。', 'commented'],
  ['Do not APPROVE this PR yet.', 'commented'],
  ['LGTM after the missing bounds check is fixed.', 'commented'],
  ['Changes requested: fix the missing bounds check.', 'changes_requested'],
] as const) test(`F2: real mount → service classifies ${text}`, async () => {
  const f = await fixture()
  f.forge.comments = async () => [{ id: 1, actor: 'east_yang', text, at: '2026-12-11T03:00:00Z' }]
  const view = await f.service.getItemDecisionView('demo-pat-zhangyujia77', 'pr', 7)
  const feedback = (await f.host.getTargetDecisionTrace!('pr', 7, 'public')).prReviewFeedback!
  assert.equal(feedback.verdict, verdict)
  assert.equal(view.evaluations[0]!.axes[3]!.score, null)
  assert.equal(view.swimlanes[2]!.cards[0]!.status, verdict === 'changes_requested' ? 'blocked' : 'done')
})

test('F2: structured platform verdict takes precedence over ambiguous or contradictory review prose', async () => {
  for (const [reviewState, text, expected] of [
    ['CHANGES_REQUESTED', 'LGTM', 'changes_requested'], ['COMMENTED', 'APPROVED', 'commented'],
    ['APPROVED', 'LGTM after testing', 'approved'], ['APPROVED', '', 'approved'],
  ] as const) {
    const f = await fixture()
    f.forge.comments = async () => [{ id: 1, actor: 'east_yang', text, reviewState }]
    const view = await f.service.getItemDecisionView('demo-pat-zhangyujia77', 'pr', 7)
    assert.equal((await f.host.getTargetDecisionTrace!('pr', 7, 'public')).prReviewFeedback?.verdict, expected)
    assert.equal(view.evaluations[0]!.axes[3]!.score, expected === 'approved' ? 100 : null)
  }
})

test('H1: first cold-cache query observes remotely merged PR before calculating stage and actions', async () => {
  const f = await fixture([item(7, { state: 'open', stage: 'P3' })])
  const load = f.forge.load.bind(f.forge)
  f.forge.load = async (...args) => ({ ...await load(...args), state: 'closed', merged: true })
  const view = await f.service.getItemDecisionView('demo-pat-zhangyujia77', 'pr', 7)
  assert.equal(view.stage, 'P8')
  assert.deepEqual(view.nextActions, [])
  assert.ok(view.swimlanes[4]!.cards.some(c => c.title === '已合入'))
})

test('H2: explicit merge CI requirement prevents document exemption even without verification rules', async () => {
  const f = await fixture()
  const base = demo.hub.currentPolicy()
  const compiled = { ...base, business: { ...base.business, workflow: { ...base.business.workflow, requireCiForMerge: true } }, verification: { docOnlyExemptGlobs: ['docs/**'], rules: [] } }
  f.setCompiled(compiled)
  Object.assign(f.forge, { checkStatus: async () => ({ state: 'pending' }) })
  assert.equal(isDocumentOnlyExempt(['docs/a.md'], compiled, 'master'), false)
  assert.equal(isDocumentOnlyExempt([], compiled, 'master'), false)
  assert.deepEqual((await f.host.getContributorStatuses('zhangyujia77'))[0]!.missingVerificationReceipts, ['目标分支最新 SHA 门禁回执'])
})

for (const title of ['内存泄漏', '解析器崩溃']) test(`F6: identical Chinese-only ${title} matches both indexed items and confirmed decisions`, () => {
  const common = { kind: 'issue' as const, repository: 'sunmao666/dsh-deepseek-prototype', title, body: '', changedPaths: [], openTickets: [] }
  const indexed = detectSubmissionCollisions({ ...common, items: [item(8, { kind: 'issue', title, body: '' })], decisions: [] })
  assert.equal(indexed[0]?.number, 8)
  const decisions = detectSubmissionCollisions({ ...common, items: [], decisions: [{ decisionId: 'DEC-MEMORY', revision: 1, kind: 'root_cause_dedup', summary: title, primaryNumber: 8, relatedNumbers: [], confirmedBy: 'maintainer', confirmedAt: '', goalTicketId: 'issue#8' }] })
  assert.equal(decisions[0]?.relation, 'confirmed_decision')
  assert.equal(decisions[0]?.number, 8)
  assert.deepEqual(detectSubmissionCollisions({ ...common, title: '问题描述', items: [item(8, { title: '问题描述' })], decisions: [] }), [])
  assert.deepEqual(detectSubmissionCollisions({ ...common, items: [item(8, { title: '无关问题' })], decisions: [] }), [])
})

test('H4: actual public review projection redacts internal plugin IDs while full maintainer evidence retains them', async () => {
  const f = await fixture()
  const text = 'dsh-contributor-trust-gate / dsh-maintainer-triage / intake-guard / intake-dedup / auto-responder: 补充说明'
  f.forge.comments = async () => [{ id: 1, actor: 'east_yang', text }]
  const publicView = await f.service.getItemDecisionView('demo-pat-zhangyujia77', 'pr', 7)
  assert.doesNotMatch(JSON.stringify(publicView), /dsh-contributor-trust-gate|dsh-maintainer-triage|intake-guard|intake-dedup|auto-responder/)
  const fullView = await f.service.getItemDecisionView('demo-pat-east_yang', 'pr', 7)
  assert.equal(fullView.visibility, 'maintainer_full')
  assert.ok(fullView.swimlanes[2]!.cards.some(c => c.evidence.some(e => e.evidence.includes('dsh-contributor-trust-gate / dsh-maintainer-triage'))))
})

test('F2: a later non-approval statement cannot inherit an earlier LGTM score', async () => {
  const f = await fixture()
  f.forge.comments = async () => [
    { id: 1, actor: 'east_yang', text: 'LGTM', at: '2026-12-11T01:00:00Z' },
    { id: 2, actor: 'east_yang', text: 'Do not APPROVE this PR yet.', at: '2026-12-11T02:00:00Z' },
  ]
  const view = await f.service.getItemDecisionView('demo-pat-zhangyujia77', 'pr', 7)
  assert.equal((await f.host.getTargetDecisionTrace!('pr', 7, 'public')).prReviewFeedback?.verdict, 'commented')
  assert.equal(view.evaluations[0]!.axes[3]!.score, null)
})

test('F1/F5: platform pending reviews are unpublished and excluded from public feedback', async () => {
  const f = await fixture()
  f.forge.comments = async () => [{ id: 1, actor: 'east_yang', text: '尚未发布的评审草稿 LGTM', reviewState: 'PENDING' }]
  const view = await f.service.getItemDecisionView('demo-pat-zhangyujia77', 'pr', 7)
  assert.equal((await f.host.getTargetDecisionTrace!('pr', 7, 'public')).prReviewFeedback, undefined)
  assert.doesNotMatch(JSON.stringify(view), /尚未发布的评审草稿|待维护者审发/)
  assert.equal(view.evaluations[0]!.axes[3]!.score, null)
})

test('P0-P8 canonical stage: both merged and closed PRs resolve to P8 and inline repository/platform MCP args override header', async () => {
  const closedPr: IndexedCommunityItem = item(19, { state: 'closed', stage: 'P1' })
  assert.equal(effectiveItemStage(closedPr), 'P8')
  const mergedPr: IndexedCommunityItem = item(20, { state: 'merged', stage: 'P3' })
  assert.equal(effectiveItemStage(mergedPr), 'P8')

  const repoA = await fixture([item(7, { title: 'Repo A PR' })])
  const repoB = await fixture([item(7, { title: 'Repo B PR' })])
  const svcA = repoA.service
  const svcB = repoB.service
  const dispA = new (await import('../src/mcp/protocol.ts')).McpProtocolDispatcher(svcA)
  const dispB = new (await import('../src/mcp/protocol.ts')).McpProtocolDispatcher(svcB)
  const handler = createGatewayRequestHandler({
    service: svcA,
    dispatcher: dispA,
    listAvailableProjects: () => [
      { id: 'gh-a', repository: 'org/repo-a', platform: 'github' },
      { id: 'gc-b', repository: 'org/repo-b', platform: 'gitcode' },
    ],
    resolveRepoService: (sel) => {
      const k = sel.trim().toLowerCase()
      if (k === 'github:org/repo-a' || k === 'org/repo-a' || k === 'gh-a') return { service: svcA, dispatcher: dispA }
      if (k === 'gitcode:org/repo-b' || k === 'org/repo-b' || k === 'gc-b') return { service: svcB, dispatcher: dispB }
      return undefined
    },
  })
  const rpcBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: {
      name: 'community_get_item_journey',
      arguments: { kind: 'pr', number: 7, repository: 'org/repo-b', platform: 'gitcode' },
    },
  })
  const req = Object.assign(
    (async function* () { yield Buffer.from(rpcBody) })(),
    { method: 'POST', url: '/mcp', headers: { host: '127.0.0.1:3088', authorization: 'Bearer demo-pat-zhangyujia77', 'x-community-repo': 'github:org/repo-a', 'content-type': 'application/json' } },
  ) as unknown as import('node:http').IncomingMessage
  let status = 0
  let out = ''
  const res = {
    setHeader() {},
    writeHead(code: number) { status = code; return this },
    end(chunk?: string) { if (chunk) out += chunk },
  } as unknown as import('node:http').ServerResponse
  await handler(req, res)
  assert.equal(status, 200)
  const parsed = JSON.parse(out)
  assert.equal(parsed.error, undefined, `unexpected MCP error: ${out}`)
  const payload = JSON.parse(parsed.result.content[0].text)
  assert.equal(payload.title, 'Repo B PR')
})

test('presentation doc-only exemption matrix matches branch, path, mandatory jobs/hardware and workflow requirements', () => {
  const base = demo.hub.currentPolicy()
  for (const rulePaths of [['ops/**'], ['**'], ['*'], ['docs/**'], []]) {
    for (const requireCiForMerge of [false, true]) {
      for (const paths of [['docs/a.md'], []]) {
        for (const branch of ['main', 'release']) {
          for (const required of ['job', 'hardware', 'optional']) {
            const compiled: CompiledPolicy = {
              ...base, business: { ...base.business, workflow: { ...base.business.workflow, requireCiForMerge } },
              verification: { docOnlyExemptGlobs: ['docs/**'], rules: [{
                id: 'matrix', paths: rulePaths, targetBranches: ['main'], optionalCiJobs: ['lint'], retroactive: false,
                requiredCiJobs: required === 'job' ? ['unit'] : [], requiredHardwareLabels: required === 'hardware' ? ['npu:A2'] : [],
              }] },
            }
            assert.equal(isDocumentOnlyExempt(paths, compiled, branch), paths.length > 0 && !requireCiForMerge
              && (branch !== 'main' || rulePaths[0] === 'ops/**' || required === 'optional'))
          }
        }
      }
    }
  }
})

test('mixed quarantine decisions preserve real kinds through runtime cards and confirmed decisions', async () => {
  const f = await fixture([item(7, { kind: 'issue', stage: 'I0', labels: ['needs-human-review'] }), item(8, { labels: ['needs-human-review'] })])
  const cards = await f.host.getStaticMaintainerCards()
  const card = cards.find(c => c.category === 'flood_anomaly_batch')!
  assert.deepEqual(card.targets, [{ kind: 'issue', number: 7 }, { kind: 'pr', number: 8 }])
  await f.service.confirmCardDecision('demo-pat-east_yang', { cardId: card.cardId, action: 'grant_guard_override' })
  const decision = f.host.listConfirmedDecisions()[0]!
  assert.equal(decision.targetKind, 'issue')
  assert.deepEqual(decision.targets, [{ kind: 'issue', number: 7 }])
  assert.deepEqual(decision.relatedNumbers, [])
  assert.doesNotMatch(decision.summary, /#8/)
  assert.ok((await f.forge.load(7, false)).labels.some(l => l.name === 'guard-override'))
  // This alignment preserves the existing primary-target platform write scope.
  assert.ok((await f.forge.load(8, true)).labels.some(l => l.name === 'needs-human-review'))
})


test('a PR quarantine primary is persisted as a PR even though the card category is not PR selection', async () => {
  const f = await fixture([item(8, { labels: ['needs-human-review'] })])
  const card = (await f.host.getStaticMaintainerCards()).find(c => c.category === 'flood_anomaly_batch')!
  await f.service.confirmCardDecision('demo-pat-east_yang', { cardId: card.cardId, action: 'grant_guard_override' })
  const decision = f.host.listConfirmedDecisions()[0]!
  assert.equal(decision.targetKind, 'pr')
  assert.deepEqual(decision.targets, [{ kind: 'pr', number: 8 }])
  assert.ok((await f.forge.load(8, true)).labels.some(l => l.name === 'guard-override'))
})


test('granting a mixed quarantine primary leaves the other target draft, appeal and card pending', async () => {
  const f = await fixture([item(7, { kind: 'issue', stage: 'I0', labels: ['needs-human-review'] }), item(8, { labels: ['needs-human-review'] })])
  // Refresh corpus labels from platform state, as the runtime's recent-items provider does.
  Object.assign(f.forge, { listRecent: async () => Promise.all([
    f.forge.load(7, false).then(row => ({ ...row, kind: 'issue' })),
    f.forge.load(8, true).then(row => ({ ...row, kind: 'pr' })),
  ]) })
  // Model the draft-store side effect at the bridge boundary; assert the exact calls as well as status.
  const drafts = new Map<string, 'pending' | 'rejected'>([['issue:7', 'pending'], ['pr:8', 'pending']])
  const reconciled: string[] = []
  const reconcile: NonNullable<SaPolicyEngineBridgeLike['reconcileDraftsForCardDecision']> = input => {
    assert.deepEqual(input.scenarios, ['intake_coarse_screening'])
    return input.targetNumbers.map(number => {
      const key = `${input.isPull ? 'pr' : 'issue'}:${number}`
      drafts.set(key, 'rejected')
      reconciled.push(key)
      return key
    })
  }
  const persisted: Parameters<NonNullable<SaPolicyEngineBridgeLike['saveConfirmedDecision']>>[0][] = []
  const cardStates = new Map<string, string>()
  f.bridge.reconcileDraftsForCardDecision = reconcile
  f.bridge.saveConfirmedDecision = (record: typeof persisted[number]) => persisted.push(record)
  f.bridge.setCardState = (id: string, status: string) => cardStates.set(id, status)
  for (const [kind, number] of [['issue', 7], ['pr', 8]] as const) {
    f.host.saveAppeal!({ appealId: `appeal-${number}`, repository: demo.repository, kind, number,
      appealType: 'guard_override', authorLogin: 'zhangyujia77', reason: '复核隔离', status: 'pending', createdAt: '2026-12-14T00:00:00Z' })
  }
  const card = (await f.host.getStaticMaintainerCards()).find(c => c.cardId === 'CARD-GUARD-7')!
  await f.service.confirmCardDecision('demo-pat-east_yang', { cardId: card.cardId, action: 'grant_guard_override' })
  assert.ok((await f.forge.load(7, false)).labels.some(l => l.name === 'guard-override'))
  assert.ok(!(await f.forge.load(7, false)).labels.some(l => l.name === 'needs-human-review'))
  assert.ok((await f.forge.load(8, true)).labels.some(l => l.name === 'needs-human-review'))
  assert.deepEqual(reconciled, ['issue:7'])
  assert.equal(drafts.get('issue:7'), 'rejected')
  assert.equal(drafts.get('pr:8'), 'pending')
  assert.equal(f.host.listAppeals!().find(a => a.number === 7)?.resolutionOutcome, 'approved')
  assert.equal(f.host.listAppeals!().find(a => a.number === 7)?.status, 'resolved')
  assert.equal(f.host.listAppeals!().find(a => a.number === 8)?.status, 'pending')
  assert.equal(f.host.listAppeals!().find(a => a.number === 8)?.resolutionOutcome, undefined)
  assert.deepEqual(persisted[0]?.targets, [{ kind: 'issue', number: 7 }])
  assert.deepEqual(persisted[0]?.relatedNumbers, [])
  assert.deepEqual(f.host.listConfirmedDecisions()[0], persisted[0])
  assert.equal(cardStates.get('CARD-GUARD-7'), 'Confirmed_Decision')
  assert.equal(cardStates.has('CARD-GUARD-8'), false)
  const remaining = await f.host.getStaticMaintainerCards()
  assert.equal(remaining.find(c => c.cardId === 'CARD-GUARD-8')?.authorityStatus, 'Hypothesis_Pending_Human_Decision')
})

test('a pending card with earlier history advances the repository decision revision beyond the inbox window', async () => {
  const f = await fixture([item(7, { kind: 'issue', stage: 'I0', labels: ['needs-human-review'] })])
  const card = (await f.host.getStaticMaintainerCards()).find(c => c.category === 'flood_anomaly_batch')!
  const id = 'DEC-' + card.cardId
  f.bridge.getConfirmedDecision = (key: string, repo: string) => {
    assert.equal(repo, demo.repository)
    assert.equal(key, id)
    return { decisionId: key, revision: 8 }
  }
  const saved: Array<{ revision: number; targets: unknown }> = []
  f.bridge.saveConfirmedCardDecision = (cardId: string, decision: typeof saved[number], repository: string) => {
    assert.equal(cardId, card.cardId)
    assert.equal(repository, demo.repository)
    saved.push(decision)
  }
  await f.service.confirmCardDecision('demo-pat-east_yang', { cardId: card.cardId, action: 'grant_guard_override' })
  assert.equal(saved[0]?.revision, 9)
  assert.deepEqual(saved[0]?.targets, [{ kind: 'issue', number: 7 }])
})

test('summary and notification reads skip private profile work while full inbox still enriches', async () => {
  let reads = 0
  const host: McpGatewayHost = { ...demo, enrichDecisionCardProfiles: async input => { reads++; return input.card } }
  const service = new CommunityMcpGatewayService({ host, auth: new GitcodeIdentityResolver({ repository: host.repository, allowDemoPersonas: true }) })
  const token = 'demo-pat-east_yang'
  const handler = createGatewayRequestHandler({ service, dispatcher: new McpProtocolDispatcher(service) })
  const req = Object.assign(Readable.from([]), { method: 'GET', url: '/gateway/api/workspace/summary',
    headers: { host: 'localhost', authorization: 'Bearer ' + token } }) as unknown as IncomingMessage
  let text = ''
  const res = { setHeader() {}, writeHead(code: number) { assert.equal(code, 200); return this },
    end(body: unknown) { text = String(body) } } as unknown as ServerResponse
  await handler(req, res)
  const summary = JSON.parse(text)
  assert.equal(summary.viewerLogin, 'east_yang')
  assert.ok(summary.totals.pendingDecisions > 0)
  assert.doesNotMatch(text, /cannTrustAdvisory|cannTriageAdvisory|authorProfile/)
  const feed = await service.getRoleNotifications(token)
  assert.equal(reads, 0)
  const full = await service.getMaintainerInbox(token)
  assert.ok(reads > 0)
  assert.equal(feed.items.length, full.notifications?.length)
  assert.equal(summary.totals.pendingDecisions, full.cards.filter(card => card.authorityStatus === 'Hypothesis_Pending_Human_Decision').length)
})
