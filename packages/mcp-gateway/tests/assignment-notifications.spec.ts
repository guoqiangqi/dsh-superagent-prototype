import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { InMemoryPolicyStateStore } from '../../policy-engine/src/index.ts'
import { DEMO_PERSONA_PRESETS, DEMO_SIG_ROSTER_BUNDLE, CommunityMcpGatewayService, createSaPolicyEngineBridgeGatewayHost, createThursdayDemoHost, GitcodeIdentityResolver, InMemoryAtomGitForge } from '../src/index.ts'
import type { ConfirmedDecisionRecord, IndexedCommunityItem, McpGatewayHost } from '../src/bridges/sa-runtime-host.ts'

const author = DEMO_PERSONA_PRESETS.find(p => p.id === 'newcomer-contributor')!.login
const current = DEMO_SIG_ROSTER_BUNDLE.sigs[0]!.maintainers[0]!
const previous = DEMO_SIG_ROSTER_BUNDLE.sigs[0]!.maintainers[1]!
const confirmer = DEMO_PERSONA_PRESETS.find(p => p.id === 'candidate-committer')!.login
const observed = '2026-12-15T08:40:00Z'
const later = '2026-12-15T08:42:00Z'
let demo: McpGatewayHost
before(async () => {
  demo = await createThursdayDemoHost()
  demo.gatedForge.draftQueue.length = 0
})

function item(kind: 'issue' | 'pr', assignees: string[], number = 7): IndexedCommunityItem {
  return { kind, number, title: '调用指南', body: '', state: 'open', author, assignees, labels: [],
    stage: kind === 'issue' ? 'I1' : 'P5', changedPaths: ['docs/guide.md'], updatedAt: observed }
}
function decision(owners: string[], confirmedAt = later): ConfirmedDecisionRecord {
  return { decisionId: 'decision-7', revision: 1, kind: 'competing_pr_selection', primaryNumber: 7,
    relatedNumbers: [], confirmedBy: confirmer, confirmedAt, summary: '评审指派', assignedOwners: owners }
}
function fixture(items: IndexedCommunityItem[], extra: Partial<McpGatewayHost> = {}) {
  const host: McpGatewayHost = {
    ...demo,
    listIndexedItems: () => items,
    getContributorStatuses: async login => items.filter(i => i.author === login).map(i => ({
      ...i, statusSummary: '等待推进', waitingReason: '等待评审', pendingApproverRoles: [],
      missingVerificationReceipts: [], nextContributorAction: '关注动态', appealEntry: { available: false, instruction: '' },
    })),
    getStaticMaintainerCards: async () => [],
    listOpenGoalTickets: () => [],
    listConfirmedDecisions: () => [],
    ...extra,
  }
  const auth = new GitcodeIdentityResolver({ repository: demo.repository, allowDemoPersonas: true, verifyPatWithApi: async pat => ({ login: pat.slice('demo-pat-'.length) }) })
  const service = new CommunityMcpGatewayService({ host, auth })
  const notices = async (login: string) => (await service.getRoleNotifications('demo-pat-' + login)).items
  return { notices, service }
}

test('author and assignee notifications use only current platform owners for each Issue or PR', async () => {
  const items = [item('issue', [current]), item('pr', [current, 'second-reviewer', current])]
  const { notices } = fixture(items, {
    listApprovedAssignments: () => items.flatMap(i => [
      { ...i, source: 'approved_draft' as const, assigneeLogin: previous, assignedAt: later, assignedBy: confirmer },
      { ...i, source: 'sa_ticket' as const, assigneeLogin: 'internal', assignedAt: later },
    ]),
    listConfirmedDecisions: () => [decision(['old-reviewer', 'observer'])],
  })
  const noticesForAuthor = (await notices(author)).filter(n => n.category === 'triage_assigned_author')
  assert.deepEqual(noticesForAuthor.map(n => n.title).sort(), [
    `Issue #7 已分诊指派责任人：@${current}`, `PR #7 已分诊指派责任人：@${current}, @second-reviewer`,
  ])
  assert.ok(noticesForAuthor.every(n => !/internal|old-reviewer|observer/.test(JSON.stringify(n)) && !JSON.stringify(n).includes(previous)))
  assert.equal((await notices(previous)).some(n => n.category === 'assigned_to_me'), false)
  const actual = (await notices(current)).filter(n => n.category === 'assigned_to_me')
  assert.equal(actual.length, 2)
  assert.ok(actual.every(n => n.summary.includes('平台指派') && !n.summary.includes(confirmer)))
})

test('same-request author refresh wins over the stale assignment snapshot', async () => {
  const items = [item('issue', [previous])]
  const { notices } = fixture(items, {
    listIndexedItems: () => items.slice(),
    getContributorStatuses: async login => {
      items[0] = item('issue', [current])
      return [{ ...items[0]!, author: login, statusSummary: '已提交', waitingReason: '等待评审', pendingApproverRoles: [],
        missingVerificationReceipts: [], nextContributorAction: '关注动态', appealEntry: { available: false, instruction: '' } }]
    },
  })
  const notice = (await notices(author)).find(n => n.category === 'triage_assigned_author')
  assert.equal(notice?.title, `Issue #7 已分诊指派责任人：@${current}`)
})

test('cleared or closed targets suppress historical approvals, decisions and ticket recommendations', async () => {
  const older = '2026-12-15T16:35:00+08:00'
  const items = [item('pr', []), item('issue', []), { ...item('issue', [], 8), state: 'closed' as const }]
  const { notices } = fixture(items, {
    listApprovedAssignments: () => [
      { ...items[0]!, source: 'approved_draft', assigneeLogin: previous, assignedAt: older },
      { ...items[1]!, source: 'sa_ticket', assigneeLogin: previous, assignedAt: later },
      { ...items[2]!, source: 'approved_draft', assigneeLogin: previous, assignedAt: later },
    ],
    listConfirmedDecisions: () => [decision([previous], older)],
  })
  assert.equal((await notices(author)).some(n => n.category === 'triage_assigned_author'), false)
  assert.equal((await notices(previous)).some(n => n.category === 'assigned_to_me'), false)
})

test('internal fallback is informational only and cannot grant reviewer activity to the proposed owner', async () => {
  const pr = { ...item('pr', []), author: current }
  const { notices } = fixture([pr], {
    listApprovedAssignments: () => [{ ...pr, source: 'approved_draft', assigneeLogin: author, assignedAt: later }],
    listCollaborationSignals: () => [{ kind: 'pr', number: 7, authorPushedNewCommit: true,
      activityDigest: { recentComments: [], addedLabels: ['check'], removedLabels: [], updatedAt: later } }],
  })
  const internal = await notices(author)
  const notice = internal.find(n => n.category === 'assigned_to_me')
  assert.ok(notice)
  assert.equal(notice.actionIntent, 'fyi')
  assert.equal(notice.severity, 'info')
  assert.equal(notice.recommendedAction, undefined)
  assert.doesNotMatch(notice.title, /已指派|责任人/)
  assert.ok(!internal.some(n => n.category === 'item_activity_digest' || n.category === 'author_updated_ready_for_rereview'))
  const authorNotice = (await notices(current)).find(n => n.category === 'triage_assigned_author')
  assert.ok(authorNotice)
  assert.doesNotMatch(authorNotice.title + authorNotice.summary, /已指派|已分诊指派|责任人已确认/)
})

test('only the latest structured primary reviewer is eligible for the fallback, never a paired observer', async () => {
  const { notices } = fixture([{ ...item('pr', []), author: previous }], {
    listConfirmedDecisions: () => [decision([current, 'observer']), decision([previous], '2026-12-15T08:41:00Z')],
  })
  const notice = (await notices(previous)).find(n => n.category === 'triage_assigned_author')
  assert.ok(notice)
  assert.doesNotMatch(JSON.stringify(notice), /observer|已分诊指派|责任人已确认/)
  assert.ok(!JSON.stringify(notice).includes(current) && !JSON.stringify(notice).includes(previous))
  const primary = (await notices(current)).find(n => n.category === 'assigned_to_me')
  assert.equal(primary?.actionIntent, 'fyi')
  assert.equal((await notices(previous)).some(n => n.category === 'assigned_to_me'), false)
})

test('a superseded assignment cannot put a pending card into the old maintainer’s personal queue', async () => {
  const issue = item('issue', [current])
  const { service } = fixture([issue], {
    listApprovedAssignments: () => [{ ...issue, source: 'approved_draft', assigneeLogin: previous, assignedAt: later }],
    getStaticMaintainerCards: async () => [{ cardId: 'CARD-7', category: 'root_cause_dedup', priority: 'P1', stage: 'I1',
      title: '跟踪单', summary: '待确认', targetNumbers: [7], rawEventsCondensed: 1, savedDownstreamRuns: 0,
      savedNpuJobs: 0, routedMaintainers: [], pairedCoReviewers: [],
      authorityStatus: 'Hypothesis_Pending_Human_Decision', availableActions: ['confirm_dedup_decision'] }],
  })
  const bucket = async (login: string) => (await service.getMaintainerInbox('demo-pat-' + login)).cards[0]?.routingBucket
  assert.equal(await bucket(previous), 'repo_pool')
  assert.equal(await bucket(current), 'assigned_to_me')
})

function runtime(items: IndexedCommunityItem[], recent: object[]) {
  const stateStore = new InMemoryPolicyStateStore()
  const forge = Object.assign(new InMemoryAtomGitForge(demo.repository), {
    listRecent: async () => recent,
    load: async () => { throw new Error('detail unavailable') },
  })
  const host = createSaPolicyEngineBridgeGatewayHost({
    getRepository: () => demo.repository,
    getPrimarySource: () => 'gitcode',
    getForge: () => forge,
    listCorpusItems: () => items,
    policyEngine: {
      stateStore,
      service: { core: { getOrgBaseline: () => demo.getOrgBaseline!(), getCircuitBreaker: () => demo.hub.circuitBreaker, getStateStore: () => stateStore } },
      getCompiled: () => demo.hub.currentPolicy(),
      effectiveView: () => ({ repoKey: demo.repository, effectiveYaml: '', repoPolicy: { found: false, branch: 'master', commitSha: 'sha' } }),
      listDrafts: status => stateStore.listDrafts({ status }),
      resolveDraft: async input => ({ ok: true, draft: stateStore.updateDraftStatus(input.draftId, input.decision, input.operatorLogin, later) }),
      isTicketTakenOver: () => false,
      startTakeover: () => { throw new Error('unexpected takeover') },
      resumeTakeover: () => { throw new Error('unexpected takeover') },
    },
  })
  const auth = new GitcodeIdentityResolver({ repository: demo.repository, allowDemoPersonas: true })
  const service = new CommunityMcpGatewayService({ host, auth })
  return { host, service, stateStore, forge }
}

test('live list: an explicit empty platform roster clears a cached assignee but an omitted field preserves it', async () => {
  const cleared = item('issue', [previous])
  const unchanged = item('issue', [current], 8)
  const { assignees: _omitted, ...partial } = unchanged
  const { service } = runtime([cleared, unchanged], [{ ...cleared, assignees: [] }, partial])
  const feed = await service.getRoleNotifications('demo-pat-' + author)
  assert.deepEqual(feed.items.filter(n => n.category === 'triage_assigned_author').map(n => n.title),
    [`Issue #8 已分诊指派责任人：@${current}`])
})

test('a resolved draft from a delivery-capable bridge cannot revive the initial nominee after skip or override', async () => {
  const { host, service, stateStore } = runtime([item('issue', []), item('pr', [])], [])
  for (const isPull of [false, true]) {
    const actionId = isPull ? 'skip' : 'override'
    stateStore.enqueueDraft({
      draftId: actionId, actionId, repoKey: demo.repository, kind: 'assign_reviewer', scenarioId: 'reviewer_recommendation',
      routedMaintainers: [current], status: 'pending', createdAt: observed,
      payload: { op: 'addAssignee', source: 'gitcode', targetNumber: 7, isPull, login: previous },
    })
    const result = await host.executeHeldDraftAction!({
      actionId, kind: 'assign_reviewer', operatorLogin: current, decision: 'approve',
      override: isPull ? { skipPublicWrite: true } : { assigneeLogin: 'new-owner' },
    })
    assert.equal(result.ok, true)
  }
  assert.equal(stateStore.listDrafts({ status: 'approved' }).length, 2)
  assert.equal(host.listApprovedAssignments!().some(a => a.assigneeLogin === previous), false)
  const feed = await service.getRoleNotifications('demo-pat-' + author)
  assert.ok(!feed.items.some(n => n.category === 'triage_assigned_author'))
})

test('newer detail with a cleared roster supersedes both the list and a later local decision', async () => {
  const pr = item('pr', [previous])
  const { host, service, forge } = runtime([pr], [pr])
  Object.assign(forge, {
    load: async () => ({ number: 7, title: pr.title, body: '', state: 'open', user: { login: author },
      labels: [], assignees: [], pullRequest: true, updatedAt: '2026-12-15T08:45:00Z' }),
  })
  host.markCardResolved('pr-7', { status: 'Confirmed_Decision', decision: decision([current]) })
  const feed = await service.getRoleNotifications('demo-pat-' + author)
  assert.ok(!feed.items.some(n => n.category === 'triage_assigned_author'))
})
