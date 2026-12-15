import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCordisPolicyEngineService, InMemoryPolicyStateStore } from '../../policy-engine/src/index.ts'
import { CommunityMcpGatewayService, createSaPolicyEngineBridgeGatewayHost, GitcodeIdentityResolver, InMemoryAtomGitForge } from '../src/index.ts'

const token = 'demo-pat-east_yang'
const repoKey = 'cann/ops-nn'

function fixture() {
  const stateStore = new InMemoryPolicyStateStore()
  const engine = createCordisPolicyEngineService({
    defaultRepoKey: repoKey, defaultBranch: 'master', sourceMode: 'hybrid', stateStore,
    initialOwnersFilesContent: { OWNERS: 'approvers:\n  - east_yang\n' },
  })
  const forge = new InMemoryAtomGitForge(repoKey)
  const deliveries: { draftId: string; body?: string }[] = []
  const seed = (draftId: string, minute: number, targetNumber = 7, assignment = false) => {
    forge.seedItem(targetNumber, false, { number: targetNumber, title: 'Fixture Issue', body: '', state: 'open',
      user: { login: 'author' }, labels: [], assignees: [], pullRequest: false })
    stateStore.enqueueDraft({
      repoKey, draftId, actionId: assignment ? 'egress-1' : 'egress-2',
      kind: assignment ? 'assign_reviewer' : 'post_comment',
      scenarioId: assignment ? 'reviewer_recommendation' : 'issue_missing_info',
      routedMaintainers: ['east_yang'],
      payload: { source: 'gitcode', targetNumber, isPull: false, ...(assignment
        ? { op: 'addAssignee', login: 'east_yang' }
        : { op: 'comment', body: minute === 1 ? '请补充复现信息。' : '复现信息已补齐。' }) },
      status: 'pending', createdAt: new Date(Date.UTC(2026, 11, 15, 5, minute)).toISOString(),
    })
  }
  const mount = () => {
    const host = createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => repoKey, getPrimarySource: () => 'gitcode', getForge: () => forge,
      policyEngine: {
        stateStore, service: { core: engine.core }, getCompiled: () => engine.getCompiled(repoKey),
        effectiveView: () => ({ repoKey, effectiveYaml: '', repoPolicy: { found: false, branch: 'master', commitSha: 'base' } }),
        listDrafts: (status, limit) => stateStore.listDrafts({ repoKey, status, limit }),
        async resolveDraft(input) {
          deliveries.push({ draftId: input.draftId, body: input.editedBody })
          return { ok: true, draft: stateStore.updateDraftStatus(input.draftId, input.decision, input.operatorLogin) }
        },
        isTicketTakenOver: () => false,
        startTakeover: () => { throw Error('unexpected takeover') }, resumeTakeover: () => { throw Error('unexpected takeover') },
      },
    })
    const service = new CommunityMcpGatewayService({ host, auth: new GitcodeIdentityResolver({ repository: repoKey, allowDemoPersonas: true }) })
    const inbox = async () => (await service.getMaintainerInbox(token)).cards.filter(card => card.heldDraft)
    return { host, service, inbox }
  }
  return { stateStore, seed, mount, deliveries }
}

test('two Issue #7 review rounds cannot share an approval, public marker or receipt after a counter reset', async () => {
  const { mount, seed, deliveries, stateStore } = fixture()
  const first = 'draft_ev_0501_egress-2'
  const second = 'draft_ev_0503_egress-2'
  seed(first, 1)
  const before = mount()
  const card = (await before.inbox())[0]!
  assert.equal(card.heldDraft?.actionId, first)
  assert.equal(card.heldDraft?.structuredReview?.metadata.actionId, first)
  assert.equal(card.cardId, 'DRAFT-' + first)
  const result = await before.service.reviewHeldDraft(token, { actionId: first, decision: 'approve' })
  assert.equal(result.receipt.actionId, first)

  seed(second, 3)
  const after = mount()
  assert.equal((await after.inbox())[0]!.heldDraft?.actionId, second)
  await assert.rejects(after.service.reviewHeldDraft(token, { actionId: first, decision: 'approve' }), { code: 'DRAFT_ALREADY_HANDLED' })
  await assert.rejects(after.service.reviewHeldDraft(token, { actionId: 'egress-2', decision: 'discard' }), { code: 'DRAFT_NOT_FOUND' })
  const legacy = await after.host.executeHeldDraftAction!({ actionId: 'egress-2', kind: 'post_comment', operatorLogin: 'east_yang', decision: 'approve' })
  assert.equal(legacy.ok, false)
  after.host.onHeldDraftResolved?.('egress-2', 'discard', 'east_yang')
  assert.deepEqual(stateStore.listDrafts({ status: 'pending' }).map(row => row.draftId), [second])
  assert.deepEqual(deliveries.map(row => row.draftId), [first])
  const approved = await after.service.reviewHeldDraft(token, { actionId: second, decision: 'approve' })
  assert.equal(approved.receipt.actionId, second)
  assert.deepEqual(deliveries.map(row => row.draftId), [first, second])
  for (const { draftId, body } of deliveries) {
    assert.ok(body?.includes('<!-- dsh-superagent-confirm:' + draftId + ' -->'))
  }
  assert.match(deliveries[0]!.body!, /请补充复现信息/)
  assert.match(deliveries[1]!.body!, /复现信息已补齐/)
})

test('a persisted assignment keeps its ID when a colliding sibling disappears and a new host loads it', async () => {
  const { mount, seed, stateStore } = fixture()
  const surviving = 'draft_ev_0501_egress-1'
  const removed = 'draft_ev_0503_egress-1'
  seed(surviving, 1, 7, true)
  seed(removed, 3, 8, true)
  const { host, inbox } = mount()
  assert.deepEqual((await inbox()).map(c => c.heldDraft?.actionId).sort(), [surviving, removed])
  stateStore.updateDraftStatus(removed, 'rejected', 'east_yang')
  assert.deepEqual((await inbox()).map(c => c.heldDraft?.actionId), [surviving])
  assert.deepEqual((await mount().inbox()).map(c => c.heldDraft?.actionId), [surviving])
  // A stale, unbound, frozen entry must never be adopted as the surviving row.
  const queue = host.gatedForge.draftQueue
  const { __draftId, ...payload } = queue[0]!.payload
  assert.equal(__draftId, surviving)
  queue[0] = Object.freeze({ ...queue[0]!, actionId: 'egress-1', targetNumber: 8, payload: Object.freeze(payload) })
  const cards = await inbox()
  assert.deepEqual(cards.map(c => [c.heldDraft?.actionId, c.heldDraft?.targetNumber]), [[surviving, 7]])
})
