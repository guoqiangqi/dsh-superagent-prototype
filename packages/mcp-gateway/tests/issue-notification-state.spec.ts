import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCordisPolicyEngineService, InMemoryPolicyStateStore } from '../../policy-engine/src/index.ts'
import { CommunityMcpGatewayService, createSaPolicyEngineBridgeGatewayHost, GitcodeIdentityResolver, InMemoryAtomGitForge } from '../src/index.ts'

const author = 'issue-author'
const authorSession = 'local-issue-author'
const start = Date.parse('2026-12-15T01:10:00Z')
const at = (second: number) => new Date(start + second * 1_000).toISOString()
function issueFixture(assignees: string[] = []) {
  const repoKey = 'org/fixture'
  const row = { kind: 'issue' as const, number: 7, title: 'Documentation issue', body: '', author, state: 'open' as const,
    labels: [] as string[], assignees, changedPaths: [], stage: 'I1' as const, updatedAt: at(0) }
  const stateStore = new InMemoryPolicyStateStore()
  const engine = createCordisPolicyEngineService({ defaultRepoKey: repoKey, defaultBranch: 'master', sourceMode: 'hybrid', stateStore })
  const forge = new InMemoryAtomGitForge(repoKey)
  const comments: { id: number; actor: string; text: string; at: string }[] = []
  const labels: string[] = []
  forge.load = async () => ({ ...row, user: { login: author }, labels: labels.map(name => ({ name })), assignees: assignees.map(login => ({ login })) })
  forge.comments = async () => comments
  const host = createSaPolicyEngineBridgeGatewayHost({
    getRepository: () => repoKey, getPrimarySource: () => 'gitcode', getForge: () => forge, listCorpusItems: () => [row],
    policyEngine: {
      stateStore, service: { core: engine.core }, getCompiled: () => engine.getCompiled(repoKey),
      effectiveView: () => ({ repoKey, effectiveYaml: '', repoPolicy: { found: false, branch: 'master', commitSha: 'base' } }),
      listDrafts: () => [], isTicketTakenOver: () => false,
      startTakeover: () => { throw Error('unexpected takeover') }, resumeTakeover: () => { throw Error('unexpected takeover') },
    },
  })
  const auth = new GitcodeIdentityResolver({ repository: repoKey, platform: 'gitcode', verifyPatWithApi: async () => ({ login: author }) })
  const service = new CommunityMcpGatewayService({ host, auth })
  return { host, service, comments, labels, read: () => service.getRoleNotifications(authorSession) }
}

test('a new Issue with no public result does not claim triage or repeat its stage', async () => {
  const f = issueFixture()
  const status = (await f.service.getMyWorkStatus(authorSession)).items[0]!
  assert.equal(status.statusSummary, 'Issue 已提交')
  assert.doesNotMatch(status.waitingReason, /已分诊|已指派|已通过|已就绪|配额/)
  const first = await f.read()
  assert.deepEqual(first.items.map(n => n.category), ['submission_received'])
  assert.equal(first.items[0]!.summary.match(/I1/g)?.length, 1)
  assert.doesNotMatch(first.items[0]!.summary, /已分诊|已指派|配额/)
  f.host.getContributorStatuses = async () => [{ ...status, statusSummary: '在途推进中 (I1)' }]
  assert.equal((await f.read()).items[0]!.summary.match(/I1/g)?.length, 1)
  const assigned = issueFixture(['owner'])
  assert.match((await assigned.service.getMyWorkStatus(authorSession)).items[0]!.waitingReason, /@owner/)
})

test('an explicit mention counts once, with separate identities for replies posted in the same minute', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const f = issueFixture()
  await f.service.ackRoleNotifications(authorSession, (await f.read()).items.map(n => n.notificationId))
  f.comments.push({ id: 1, actor: 'maintainer', text: '@issue-author @issue-author ' + '说明'.repeat(100), at: at(2) })
  t.mock.timers.tick(16_000)
  const first = await f.read()
  const original = first.items.filter(n => n.category === 'direct_mention_reply')
  assert.equal(original.length, 1)
  assert.equal(first.urgentPopupCount, 1)
  assert.equal(first.unreadDotCount, 0)
  assert.ok(!first.items.some(n => n.category === 'item_activity_digest'))
  await f.service.ackRoleNotifications(authorSession, [original[0]!.notificationId])
  f.comments.push({ id: 2, actor: 'maintainer', text: '@issue-author 第二次确认', at: at(20) })
  t.mock.timers.tick(16_000)
  const next = await f.read()
  const ids = next.items.filter(n => n.category === 'direct_mention_reply').map(n => n.notificationId)
  assert.equal(new Set(ids).size, 2)
  assert.ok(ids.includes(original[0]!.notificationId))
  assert.equal(next.urgentPopupCount, 1)
  assert.equal(next.unreadDotCount, 0)
  f.comments.push({ id: 3, actor: author, text: '收到', at: at(34) })
  t.mock.timers.tick(16_000)
  const replied = await f.read()
  assert.ok(!replied.items.some(n => n.category === 'item_activity_digest' || n.category === 'direct_mention_reply'))
})

test('a second ordinary comment by the same person at the same instant and label edits stay in the digest', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const f = issueFixture()
  await f.read()
  f.comments.push(
    { id: 1, actor: 'maintainer', text: '已定位到文档段落', at: at(1) },
    { id: 2, actor: 'maintainer', text: '@issue-author 请确认链接', at: at(1) },
  )
  f.labels.push('documentation')
  t.mock.timers.tick(16_000)
  const feed = await f.read()
  assert.equal(feed.items.filter(n => n.category === 'direct_mention_reply').length, 1)
  const digest = feed.items.find(n => n.category === 'item_activity_digest')!
  assert.match(digest.title, /1 条新评论/)
  assert.match(digest.summary, /已定位到文档段落/)
  assert.match(digest.summary, /\+documentation/)
  assert.doesNotMatch(digest.summary, /请确认链接/)
})
