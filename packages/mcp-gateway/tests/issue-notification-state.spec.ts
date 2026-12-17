import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CHECK_MARKER, decide } from '../../../src/plugins/issue-check/decide.ts'
import { parseTemplateFile } from '../../policy-engine/src/adapters/dsh-sa/issue-templates.ts'
import { renderConfirmedPublicComment } from '../src/gateway/desensitize.ts'
import { publishedIssueCheck } from '../src/gateway/published-issue-check.ts'
import { createCordisPolicyEngineService, InMemoryPolicyStateStore } from '../../policy-engine/src/index.ts'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createGatewayRequestHandler, CommunityMcpGatewayService, createSaPolicyEngineBridgeGatewayHost, GitcodeIdentityResolver, InMemoryAtomGitForge } from '../src/index.ts'

const author = 'issue-author'
const authorSession = 'local-issue-author'
const start = Date.parse('2026-12-15T01:10:00Z')
const at = (second: number) => new Date(start + second * 1_000).toISOString()
function issueFixture(assignees: string[] = [], empty = false, customLabels = false) {
  const repoKey = 'org/fixture'
  const row = { kind: 'issue' as const, number: 7, title: 'Documentation issue', body: '', author, state: 'open' as const,
    labels: [] as string[], assignees, changedPaths: [], stage: 'I1' as const, updatedAt: at(0) }
  const stateStore = new InMemoryPolicyStateStore()
  const engine = createCordisPolicyEngineService({ defaultRepoKey: repoKey, defaultBranch: 'master', sourceMode: 'hybrid', stateStore })
  const forge = new InMemoryAtomGitForge(repoKey)
  const comments: { id: number; actor: string; text: string; at: string }[] = []
  const labels: string[] = []
  let takeover = false
  forge.load = async () => ({ ...row, user: { login: author }, labels: labels.map(name => ({ name })), assignees: assignees.map(login => ({ login })) })
  forge.comments = async () => comments
  const host = createSaPolicyEngineBridgeGatewayHost({
    getPrecheckRules: () => customLabels ? { issueCheckFailedLabel: 'needs-fields', issueCheckPassedLabel: 'fields-ok' } : {},
    getRepository: () => repoKey, getPrimarySource: () => 'gitcode', getForge: () => forge, listCorpusItems: () => empty ? [] : [row],
    policyEngine: {
      stateStore, service: { core: engine.core }, getCompiled: () => engine.getCompiled(repoKey),
      effectiveView: () => ({ repoKey, effectiveYaml: '', repoPolicy: { found: false, branch: 'master', commitSha: 'base' } }),
      listDrafts: () => [], isTicketTakenOver: () => takeover,
      startTakeover: () => { throw Error('unexpected takeover') }, resumeTakeover: () => { throw Error('unexpected takeover') },
    },
  })
  const auth = new GitcodeIdentityResolver({ repository: repoKey, platform: 'gitcode', verifyPatWithApi: async () => ({ login: author }) })
  const service = new CommunityMcpGatewayService({ host, auth })
  return { host, service, comments, labels, forge, row, takeOver: () => { takeover = true }, read: () => service.getRoleNotifications(authorSession) }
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
  const waiting = (await issueHttp(f.service)()).data
  assert.equal(waiting.totals.actionNeededContributorItems, 0)
  assert.equal(waiting.totals.openContributorItems, 1)
  assert.equal(waiting.pendingItems[0].needsContributorAction, false)
  assert.equal(waiting.totals.urgentNotifications, 0)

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

const checkReport = (passed: boolean) => [
  'This is by an automated agent, not a human.', '',
  '### 提交内容规范性检查：' + (passed ? '通过' : '未通过'), '',
  '| 检查项 | 检查结果 |', '| --- | --- |',
  '| **Issue 规范性检查（issue-check）** | **' + (passed ? '通过' : '未通过（部分匹配模板）') + '** |',
  '', '<!-- dsh-superagent-issue-check -->',
].join('\n')

function issueHttp(service: CommunityMcpGatewayService) {
  const handler = createGatewayRequestHandler({ service })
  return async (target?: unknown) => {
    const req = Readable.from(target ? [JSON.stringify(target)] : []) as unknown as IncomingMessage
    req.url = '/gateway/api/workspace/' + (target ? 'refresh' : 'summary')
    req.method = target ? 'POST' : 'GET'
    req.headers = { host: '127.0.0.1', authorization: 'Bearer ' + authorSession, 'content-type': 'application/json' }
    let code = 0
    let data: any
    const res = {
      writeHead(status: number) { code = status },
      end(chunk: string) { data = JSON.parse(chunk) },
    } as unknown as ServerResponse
    await handler(req, res)
    return { code, data }
  }
}

const action = { action: 'fix_issue_template', platform: 'gitcode', repository: 'org/fixture', kind: 'issue', number: 7 }
const target = { kind: 'issue', number: 7 }
test('target refresh verifies public evidence and retires the action after an in-place check comment edit', async () => {
  const f = issueFixture()
  const request = issueHttp(f.service)
  const initial = await request()
  assert.equal(initial.data.pendingItems[0].needsContributorAction, false)
  assert.equal((await request({ ...target, kind: 'pr' })).code, 400)
  assert.equal((await request({ ...target, number: '7' })).code, 400)
  f.labels.push('issue-check-failed')
  f.comments.push({ id: 901, actor: 'outsider', text: checkReport(false), at: at(1) })
  assert.deepEqual((await request(target)).data, { status: 'pending' })
  assert.equal((await request()).data.pendingItems[0].remediationAction, undefined)
  f.comments[0]!.actor = f.forge.login
  assert.deepEqual((await request(target)).data, { status: 'failed', action })
  const blocked = (await request()).data
  assert.equal(blocked.pendingItems[0].needsContributorAction, true)
  assert.deepEqual(blocked.pendingItems[0].remediationAction, action)
  assert.deepEqual(blocked.notifications.find((n: any) => n.category === 'check_remediation_required')?.remediationAction, action)
  assert.deepEqual((await f.service.getItemDecisionView(authorSession, 'issue', 7)).remediationAction, action)
  f.labels.splice(0, 1, 'issue-check-passed')
  assert.deepEqual((await request(target)).data, { status: 'pending' })
  f.comments[0]!.text = checkReport(true)
  assert.deepEqual((await request(target)).data, { status: 'passed' })
  const updated = (await request()).data
  assert.equal(updated.totals.openContributorItems, 1)
  assert.equal(updated.totals.actionNeededContributorItems, 0)
  assert.equal(updated.totals.urgentNotifications, 0)
  const past = updated.notifications.find((n: any) => n.notificationId.startsWith('remediate:'))
  assert.equal(past.category, 'governance_decision_sync')
  assert.equal(past.actionIntent, 'fyi')
  for (const field of ['remediationAction', 'recommendedAction', 'localCodingAgentCommand']) assert.equal(past[field], undefined)
  assert.equal(updated.pendingItems.length, 1)
  assert.equal(updated.pendingItems[0].id, 'issue#7')
  assert.equal(updated.pendingItems[0].needsContributorAction, false)
  assert.equal(updated.pendingItems[0].remediationAction, undefined)
  assert.equal(updated.notifications.some((n: any) => n.category === 'check_remediation_required'), false)
  assert.equal((await f.service.getItemDecisionView(authorSession, 'issue', 7)).remediationAction, undefined)
})

test('published Issue checks recognize reviewed draft reports and retire the action after a pass', async () => {
  const f = issueFixture()
  const request = issueHttp(f.service)
  const template = parseTemplateFile('bug.md', '### 问题描述\n\n### 复现步骤')
  assert.ok(template)
  const reviewed = (passed: boolean) => {
    const body = '### 问题描述\n边界精度丢失' + (passed ? '\n\n### 复现步骤\n计算 Math.fround(16777217)' : '')
    const check = decide({ title: '边界精度', body, templates: [template], analysis: null, previouslyCommented: passed })
    assert.equal(check.passed, passed)
    assert.ok(check.text)
    const rendered = renderConfirmedPublicComment({
      markerId: 'decision:12', rawBody: check.text, preserveSaMarkersFrom: check.text,
      footerLine: '_经维护者 @reviewer 原位审阅确认发布_',
    })
    assert.ok(rendered.ok)
    return rendered.renderedBody
  }
  const failed = reviewed(false)
  const report = { id: 902, actor: f.forge.login, text: failed, at: at(1) }
  assert.equal(publishedIssueCheck([report], f.forge.login), 'failed')
  for (const invalid of [
    { ...report, actor: author }, { ...report, state: 'draft' }, { ...report, replyTo: 1 },
    { ...report, text: failed.replace('decision:12', 'bad--id') },
    { ...report, text: failed.slice(failed.indexOf('\n') + 1) },
    { ...report, text: failed.replace('> This is', 'This is') },
    { ...report, text: failed.replace('> This is', '> \nThis is') },
    { ...report, text: failed.replace('### 提交内容', '示例\n### 提交内容') },
    { ...report, text: failed.replace('检查：未通过', '检查：通过') },
    { ...report, text: failed.replace(CHECK_MARKER, '') },
  ]) assert.equal(publishedIssueCheck([invalid], f.forge.login), undefined)

  report.actor = f.forge.login.toUpperCase()
  report.text = failed.replaceAll('\n', '\r\n')
  f.comments.push(report)
  f.labels.push('issue-check-failed')
  assert.deepEqual((await request(target)).data, { status: 'failed', action })
  assert.deepEqual((await request()).data.pendingItems[0].remediationAction, action)
  assert.match((await f.service.getMyWorkStatus(authorSession)).items[0]!.waitingReason, /已打标 issue-check-failed）：\s*\S/)
  assert.deepEqual(f.host.getIssueCheck!(7, author.toUpperCase()), { status: 'failed', action })
  report.text = reviewed(true)
  assert.equal(publishedIssueCheck([report], f.forge.login), 'passed')
  f.labels.splice(0, 1, 'issue-check-passed')
  assert.deepEqual((await request(target)).data, { status: 'passed' })
  const after = (await request()).data
  assert.equal(after.pendingItems[0].remediationAction, undefined)
  assert.equal(after.notifications.some((n: any) => n.category === 'check_remediation_required'), false)
})

test('wrong author, PR, replies, non-public reports, blocking state and failed reads cannot authorize a repair', async () => {
  const f = issueFixture()
  const request = issueHttp(f.service)
  f.labels.push('issue-check-failed')
  const bot = { id: 901, actor: f.forge.login, text: checkReport(false), at: at(1) }
  const load = f.forge.load.bind(f.forge)
  for (const report of [
    { ...bot, actor: 'not-the-bot' }, { ...bot, replyTo: 17 }, { ...bot, state: 'draft' },
    { ...bot, text: '请补充\n<!-- dsh-superagent-issue-check -->' }, { ...bot, text: checkReport(true) },
  ]) {
    f.forge.comments = async () => [report]
    assert.deepEqual((await request(target)).data, { status: 'pending' })
  }
  f.forge.comments = async () => [bot]
  for (const override of [{ user: { login: 'another' } }, { pullRequest: true }, { number: 8 }, { state: 'closed' }]) {
    f.forge.load = async () => ({ ...await load(7, false), ...override })
    assert.deepEqual((await request(target)).data, { status: 'pending' })
  }
  const botAuthor = f.forge.login.toUpperCase()
  f.forge.load = async () => ({ ...await load(7, false), user: { login: botAuthor } })
  assert.deepEqual(await f.host.refreshIssueCheck!(7, botAuthor), { status: 'pending' })
  f.forge.load = load
  for (const label of ['duplicate', 'needs-human-review', 'issue-check-passed']) {
    f.labels.push(label)
    assert.deepEqual((await request(target)).data, { status: 'pending' })
    f.labels.pop()
  }
  assert.deepEqual((await request(target)).data, { status: 'failed', action })
  f.forge.load = async () => { throw Error('read timeout') }
  assert.deepEqual((await request(target)).data, { status: 'pending' })
  f.forge.load = load
  f.takeOver()
  assert.deepEqual((await request(target)).data, { status: 'pending' })
})

test('an old in-flight summary cannot replace a targeted refresh', async () => {
  const f = issueFixture()
  const request = issueHttp(f.service)
  f.labels.push('issue-check-failed')
  f.comments.push({ id: 2, actor: f.forge.login, text: checkReport(false), at: at(2) })
  const gate = Promise.withResolvers<void>()
  const captured = Promise.withResolvers<void>()
  const read = f.service.getMyWorkStatus.bind(f.service)
  f.service.getMyWorkStatus = async token => {
    const result = await read(token)
    captured.resolve()
    await gate.promise
    return result
  }
  const stale = request()
  await captured.promise
  f.service.getMyWorkStatus = read
  f.labels.splice(0, 1, 'issue-check-passed')
  f.comments[0]!.text = checkReport(true)
  const current = await request(target)
  gate.resolve()
  await stale
  assert.equal(current.data.status, 'passed')
  assert.equal((await request()).data.pendingItems[0].needsContributorAction, false)
})

test('newly created Issue is visible before corpus and list indexing, and an earlier metadata response cannot revive it', async () => {
  const f = issueFixture([], true)
  const request = issueHttp(f.service)
  assert.equal((await request()).data.pendingItems.length, 0)
  f.labels.push('issue-check-failed')
  f.comments.push({ id: 2, actor: f.forge.login, text: checkReport(false), at: at(2) })
  assert.equal((await request(target)).data.status, 'failed')
  assert.deepEqual((await request()).data.pendingItems[0].remediationAction, action)
  const gate = Promise.withResolvers<void>()
  const captured = Promise.withResolvers<void>()
  f.forge.comments = async () => {
    const prior = f.comments.map(c => ({ ...c }))
    captured.resolve()
    await gate.promise
    return prior
  }
  const stale = request(target)
  await captured.promise
  f.labels.splice(0, 1, 'issue-check-passed')
  f.comments[0]!.text = checkReport(true)
  f.forge.comments = async () => f.comments
  const current = await request(target)
  gate.resolve()
  assert.equal((await stale).data.status, 'pending')
  assert.equal(current.data.status, 'passed')
  const result = (await request()).data
  assert.equal(result.pendingItems.length, 1)
  assert.equal(result.pendingItems[0].needsContributorAction, false)
  assert.equal(result.pendingItems[0].remediationAction, undefined)
})

test('custom labels retain authored Issue work through guard release and a verified recheck', async () => {
  const f = issueFixture([], false, true)
  const request = issueHttp(f.service)
  f.labels.push('guard-override', 'dedup-override', 'needs-fields')
  f.comments.push({ id: 41, actor: f.forge.login, text: checkReport(false), at: at(1) })
  assert.deepEqual((await request(target)).data, { status: 'failed', action })
  const blocked = (await request()).data
  assert.equal(blocked.totals.actionNeededContributorItems, 1)
  assert.match(blocked.pendingItems[0].summary, /已打标 needs-fields/)
  assert.deepEqual(blocked.notifications.find((n: any) => n.actionIntent === 'modify').remediationAction, action)
  assert.equal(blocked.notifications.some((n: any) => n.category === 'gate_unblocked_progress'), false)
  f.comments[0]!.text = checkReport(true)
  f.labels.splice(2, 1, 'fields-ok')
  assert.deepEqual((await request(target)).data, { status: 'passed' })
  const passed = (await request()).data
  assert.equal(passed.totals.actionNeededContributorItems, 0)
  assert.equal(passed.pendingItems[0].needsContributorAction, false)
  assert.match(passed.pendingItems[0].summary, /规范性检查已通过/)
  assert.equal(passed.notifications.some((n: any) => n.category === 'gate_unblocked_progress'), true)
  assert.equal(passed.notifications.some((n: any) => n.remediationAction), false)
})

test('mounted thread reader uses live public data without trusting arbitrary provider fields or stale targets', async () => {
  const f = issueFixture()
  const source = f.forge.load.bind(f.forge)
  f.forge.load = async (number, pull) => ({
    ...await source(number, pull), title: 'Live title', body: 'Header\n\nBody trust_score=93',
    labels: [{ name: 'public' }, { name: 'activeWipWeighted=12' }],
  })
  f.forge.comments = async () => [
    { id: 1, actor: 'helper', text: 'public comment loadHeadroom=71', privateNotes: 'private-data' },
    { id: 2, actor: 'helper', text: 'private draft', state: 'draft' },
  ]
  f.forge.changedPaths = async () => ['src/public.ts', '../local.txt', '.env', '/hidden.txt']
  const result = await f.service.getThreadDetail(authorSession, 7, true)
  assert.equal(result.thread?.title, 'Live title')
  assert.match(result.thread!.body, /Header\n\nBody/)
  assert.deepEqual(result.thread?.changedPaths, ['src/public.ts'])
  assert.equal(result.thread?.url, 'https://gitcode.com/org/fixture/pulls/7')
  assert.equal(result.comments.length, 1)
  assert.doesNotMatch(JSON.stringify(result), /trust_score|activeWipWeighted|loadHeadroom|private/)
  f.forge.load = async () => { throw Error('private failure') }
  await assert.rejects(f.service.getThreadDetail(authorSession, 7, false), { code: 'THREAD_UNAVAILABLE' })
  f.host.getPlatformThreadDetail = async () => ({ ...result.thread!, repository: 'org/other' })
  await assert.rejects(f.service.getThreadDetail(authorSession, 7, true), { code: 'REPO_OUT_OF_SCOPE' })
})

test('waiting reason follows the newest public top-level bot report regardless of platform ordering', async () => {
  const f = issueFixture()
  f.labels.push('issue-check-failed')
  const report = (id: number, text: string) => ({
    id, actor: f.forge.login, at: at(id), text: checkReport(false).replace(CHECK_MARKER, text + '\n' + CHECK_MARKER),
  })
  const reports = [
    { ...report(5, 'draft-only'), state: 'draft' },
    { ...report(4, 'reply-only'), inReplyTo: 3 },
    { ...report(3, 'outsider-only'), actor: 'outsider' },
    report(2, 'current-report'), report(1, 'old-report'),
  ]
  const request = issueHttp(f.service)
  for (const comments of [reports, [...reports].reverse()]) {
    f.forge.comments = async () => comments
    assert.deepEqual((await request(target)).data, { status: 'failed', action })
    const reason = (await f.service.getMyWorkStatus(authorSession)).items[0]!.waitingReason
    assert.match(reason, /current-report/)
    assert.doesNotMatch(reason, /draft-only|reply-only|outsider-only|old-report/)
  }
})

test('open structured repairs outrank waiting copy, while terminal work stays out of the workspace', async () => {
  const f = issueFixture()
  f.labels.push('issue-check-failed')
  f.comments.push({ id: 901, actor: f.forge.login, text: checkReport(false), at: at(1) })
  const request = issueHttp(f.service)
  assert.deepEqual((await request(target)).data, { status: 'failed', action })
  const read = f.host.getContributorStatuses.bind(f.host)
  f.host.getContributorStatuses = async login => {
    const row = { ...(await read(login))[0]!, statusSummary: '等待维护者确认' }
    return [row, { ...row, number: 8, state: 'closed' }]
  }
  const result = (await request()).data
  assert.equal(result.totals.openContributorItems, 1)
  assert.equal(result.totals.actionNeededContributorItems, 1)
  assert.equal(result.pendingItems.length, 1)
  assert.equal(result.pendingItems[0].needsContributorAction, true)
  assert.deepEqual(result.pendingItems[0].remediationAction, action)
})

test('auto-closed rate-limit Issue emits only a terminal FYI, and verified same-number recheck clears the active todo', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const f = issueFixture()
  const request = issueHttp(f.service)
  await f.read()
  f.labels.push('rate-limited')
  Object.assign(f.row, { state: 'closed', labels: [...f.labels], updatedAt: at(15) })
  t.mock.timers.tick(16_000)
  const closed = await f.read()
  assert.equal(closed.items.length, 1)
  const end = closed.items[0]!
  assert.equal(end.category, 'lifecycle_terminal')
  assert.equal(end.actionIntent, 'fyi')
  assert.equal(end.deliveryLevel, 'unread_dot')
  assert.match(end.title, /频控.*关闭/)
  assert.match(end.summary, /guard-override/)
  assert.equal(end.remediationAction, undefined)
  assert.equal((await request()).data.pendingItems.length, 0)

  // The same Issue is reopened. An override is not a successful template check.
  f.labels.splice(0, 1, 'guard-override', 'issue-check-failed')
  Object.assign(f.row, { state: 'open', labels: [...f.labels], updatedAt: at(30) })
  f.comments.push({ id: 901, actor: f.forge.login, text: checkReport(false), at: at(30) })
  t.mock.timers.tick(16_000)
  assert.deepEqual((await request(target)).data, { status: 'failed', action })
  const reopened = (await request()).data
  assert.equal(reopened.pendingItems[0].needsContributorAction, true)
  assert.deepEqual(reopened.pendingItems[0].remediationAction, action)
  assert.equal(reopened.notifications.some((n: any) => n.category === 'gate_unblocked_progress'), false)

  f.labels.splice(1, 1, 'issue-check-passed')
  Object.assign(f.row, { labels: [...f.labels], updatedAt: at(45) })
  f.comments[0]!.text = checkReport(true)
  t.mock.timers.tick(16_000)
  assert.deepEqual((await request(target)).data, { status: 'passed' })
  const passed = (await request()).data
  assert.equal(passed.pendingItems.length, 1)
  assert.equal(passed.pendingItems[0].id, 'issue#7')
  assert.equal(passed.pendingItems[0].needsContributorAction, false)
  assert.equal(passed.pendingItems[0].remediationAction, undefined)
  assert.equal(passed.totals.actionNeededContributorItems, 0)
  assert.equal(passed.totals.urgentNotifications, 0)
})

test('item_activity_digest explains rate-limited closure reason for maintainer and lifecycle_terminal explains it for contributor without repeating full title', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const repoKey = 'org/fixture'
  const row = { kind: 'issue' as const, number: 7, title: 'Documentation issue', body: '', author, state: 'open' as const,
    labels: [] as string[], assignees: [] as string[], changedPaths: [], stage: 'I0' as const, updatedAt: at(0) }
  const stateStore = new InMemoryPolicyStateStore()
  const engine = createCordisPolicyEngineService({ defaultRepoKey: repoKey, defaultBranch: 'master', sourceMode: 'hybrid', stateStore })
  const forge = new InMemoryAtomGitForge(repoKey)
  const labels: string[] = []
  let liveState: 'open' | 'closed' = 'open'
  let liveUpdatedAt = at(0)
  forge.load = async () => ({ ...row, state: liveState, updatedAt: liveUpdatedAt, user: { login: author }, labels: labels.map(name => ({ name })), assignees: [] })
  forge.comments = async () => []
  const baseCompiled = engine.getCompiled(repoKey)
  const compiledWithMaint = {
    ...baseCompiled,
    rbac: { ...baseCompiled.rbac, admins: [], maintainers: ['maint-a'] },
    service: {
      ...baseCompiled.service,
      rbac: { ...baseCompiled.service.rbac, admins: [], maintainers: ['maint-a'] },
    },
  }
  const host = createSaPolicyEngineBridgeGatewayHost({
    getRepository: () => repoKey, getPrimarySource: () => 'gitcode', getForge: () => forge, listCorpusItems: () => [row],
    policyEngine: {
      stateStore, service: { core: engine.core }, getCompiled: () => compiledWithMaint,
      effectiveView: () => ({ repoKey, effectiveYaml: '', repoPolicy: { found: false, branch: 'master', commitSha: 'base' } }),
      listDrafts: () => [], isTicketTakenOver: () => false,
      startTakeover: () => { throw Error('unexpected takeover') }, resumeTakeover: () => { throw Error('unexpected takeover') },
    },
  })
  ;(host.hub as any).currentPolicy = () => compiledWithMaint
  const auth = new GitcodeIdentityResolver({
    repository: repoKey,
    platform: 'gitcode',
    verifyPatWithApi: async pat => ({ login: pat === 'pat-maint' ? 'maint-a' : author }),
  })
  const service = new CommunityMcpGatewayService({ host, auth })
  await service.getRoleNotifications('pat-maint')
  await service.getRoleNotifications('pat-author')

  labels.push('rate-limited')
  liveState = 'closed'
  liveUpdatedAt = at(15)
  t.mock.timers.tick(16_000)

  const maintFeed = await service.getRoleNotifications('pat-maint')
  const digest = maintFeed.items.find(n => n.category === 'item_activity_digest')
  assert.ok(digest, 'maintainer should receive an activity digest for rate-limited closure')
  assert.doesNotMatch(digest.title, /Documentation issue/, 'digest title should stay concise without repeating full issue title')
  assert.match(digest.summary, /原因：触发准入提交频控红线/)
  assert.match(digest.summary, /\+rate-limited/)

  const authorFeed = await service.getRoleNotifications('pat-author')
  const terminal = authorFeed.items.find(n => n.category === 'lifecycle_terminal')
  assert.ok(terminal, 'contributor should receive lifecycle_terminal for rate-limited closure')
  assert.equal(terminal.stage, 'I0', 'rate-limited auto-closed Issue must stay at admission stage I0')
  assert.doesNotMatch(terminal.title, /Documentation issue/)
  assert.match(terminal.summary, /原因：短时间内提交频率超出红线/)
})

test('pending issue_root_cause_dedup draft keeps stage at I0 and suppresses premature gate_unblocked_progress', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const f = issueFixture()
  const pendingDrafts = [{
    id: 'draft-dedup-7',
    scenarioId: 'issue_root_cause_dedup',
    payload: { targetNumber: 7, isPull: false },
    status: 'pending',
    actionSummary: '疑似与 #12 同根，待维护者决策',
  }]
  Object.defineProperty(f.host, 'gatedForge', {
    configurable: true,
    get: () => ({
      draftQueue: pendingDrafts,
    }),
  })
  f.labels.push('issue-check-passed')
  Object.assign(f.row, { labels: [...f.labels], updatedAt: at(15) })
  const feed = await f.read()
  assert.equal(feed.items.some(n => n.category === 'gate_unblocked_progress'), false, 'must not emit gate_unblocked_progress while dedup draft is pending')
  const dedupNotice = feed.items.find(n => n.notificationId === 'dedup-pending:issue:7')
  assert.ok(dedupNotice, 'should emit concise I0 dedup-pending FYI notice')
  assert.equal(dedupNotice.stage, 'I0')
  assert.match(dedupNotice.title, /命中疑似同根，待维护者裁决/)
})
