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

test('prior guard rate-limit notice is retained as historical FYI after transitioning to norm-check block', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const f = issueFixture()
  let stageMode: 'rate_limited' | 'check_failed' = 'rate_limited'
  const origGetStatuses = f.host.getContributorStatuses.bind(f.host)
  f.host.getContributorStatuses = async login => {
    const base = await origGetStatuses(login)
    return base.map(st => stageMode === 'rate_limited'
      ? {
          ...st,
          statusSummary: '触发提交频控暂缓（待维护者复核）',
          waitingReason: '触发准入提交频控限制，已暂缓进入后续自动化处理。',
          nextContributorAction: '当前无需额外操作，进展变更将自动同步',
        }
      : {
          ...st,
          statusSummary: '前置规范检查未通过（待整改补充）',
          waitingReason: '规范检查未通过（已打标 issue-check-failed）：缺少复现步骤',
          nextContributorAction: '请补充复现步骤后编辑原帖',
        })
  }
  const first = await f.read()
  assert.equal(first.items.length, 1)
  assert.match(first.items[0]!.notificationId, /^guard-fyi:issue:7:rate_limited/)
  assert.equal(first.items[0]!.actionIntent, 'fyi')

  stageMode = 'check_failed'
  f.labels.push('guard-override', 'issue-check-failed')
  t.mock.timers.tick(16_000)
  const second = await f.read()
  assert.ok(second.items.some(n => n.category === 'check_remediation_required' && n.actionIntent === 'modify'), 'new norm-check notice is active')
  const retainedGuard = second.items.find(n => n.notificationId.startsWith('guard-fyi:issue:7:rate_limited'))
  assert.ok(retainedGuard, 'prior guard rate-limit notice must be retained in history')
  assert.equal(retainedGuard!.actionIntent, 'fyi')
  assert.equal(retainedGuard!.severity, 'info')
  assert.equal(retainedGuard!.deliveryLevel, 'unread_dot')
  assert.equal(retainedGuard!.recommendedAction, undefined)
})

test('guard-override alone does not emit fake gate_unblocked_progress before issue-check-passed', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const f = issueFixture()
  f.labels.push('guard-override')
  const first = await f.read()
  assert.equal(
    first.items.some(n => n.category === 'gate_unblocked_progress'),
    false,
    'guard-override alone must not claim norm-check passed',
  )
  f.labels.push('issue-check-passed')
  t.mock.timers.tick(16_000)
  const second = await f.read()
  assert.equal(
    second.items.some(n => n.category === 'gate_unblocked_progress'),
    true,
    'issue-check-passed should emit gate_unblocked_progress',
  )
})
