import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GitcodeIdentityResolver } from '../src/auth/gitcode-identity.ts'
import { createThursdayDemoHost } from '../src/bridges/demo-scenario-host.ts'
import { CommunityMcpGatewayService } from '../src/gateway/core-service.ts'

async function fixture(routedMaintainers: string[], rejectAssignment = false) {
  const host = await createThursdayDemoHost()
  const base = (await host.getStaticMaintainerCards()).find(c => c.category === 'competing_pr_selection')!
  const card = { ...base, routedMaintainers, cannTriageAdvisory: {
    ...base.cannTriageAdvisory!,
    recommendedPrimary: [{ handle: 'qianzehong', tier: 'C', role: 'committer', mentorPaired: false, rationale: 'overloaded' }],
    avoidedOverloaded: ['qianzehong'],
  } }
  const attempted: string[] = []
  const original = host.gatedForge.addAssignee.bind(host.gatedForge)
  host.gatedForge.addAssignee = async (...args) => {
    attempted.push(args[1])
    if (rejectAssignment) throw new Error('not a collaborator')
    return original(...args)
  }
  const svc = new CommunityMcpGatewayService({
    host: { ...host, getStaticMaintainerCards: async () => [card] },
    auth: new GitcodeIdentityResolver({ repository: host.repository, allowDemoPersonas: true, now: () => '2026-12-09T11:42:00Z' }),
  })
  return {
    attempted,
    comments: async () => (await host.gatedForge.comments(card.targetNumbers[0]!, true)).map(c => c.text).join('\n'),
    confirm: () => svc.confirmCardDecision('demo-pat-east_yang', { cardId: card.cardId, action: 'confirm_pr_selection' }),
  }
}

test('PR selection uses only the routed reviewer, never the shadow ranking', async () => {
  const f = await fixture(['east_yang'])
  await f.confirm()
  assert.deepEqual(f.attempted, ['east_yang'])
  assert.doesNotMatch(await f.comments(), /qianzehong|overloaded/)
})

test('missing or ambiguous routing does not assign a shadow candidate, co-reviewer or the approver', async () => {
  for (const routing of [[], ['east_yang', 'Nice_try'], ['TaoAnqi']]) {
    const f = await fixture(routing)
    await assert.rejects(f.confirm(), { statusCode: 409, code: 'PRIMARY_REVIEWER_REQUIRED' })
    assert.deepEqual(f.attempted, [])
    assert.doesNotMatch(await f.comments(), /评审指派确认/)
  }
})

test('rejected assignments do not silently switch to the approver or announce a fictitious assignment', async () => {
  const f = await fixture(['Nice_try'], true)
  const result = await f.confirm()
  assert.deepEqual(f.attempted, ['Nice_try'])
  assert.match(result.receipt.platformNote, /待人工指派/)
  assert.match(await f.comments(), /主审人\*\*：待人工指派/)
  assert.doesNotMatch(await f.comments(), /@Nice_try|陪审人|暂无 PR Assignee/)
})
