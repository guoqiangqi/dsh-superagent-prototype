import type { SaPolicyEngineBridgeLike } from '../src/bridges/sa-runtime-mount.ts'
import { renderConfirmedPublicComment } from '../src/gateway/desensitize.ts'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { before, test } from 'node:test'
import { DEMO_PERSONA_PRESETS, createThursdayDemoHost, createSaPolicyEngineBridgeGatewayHost, CommunityMcpGatewayService, GitcodeIdentityResolver, InMemoryAtomGitForge, createGatewayRequestHandler, McpProtocolDispatcher } from '../src/index.ts'
import { InMemoryPolicyStateStore, type CompiledPolicy } from '../../policy-engine/src/index.ts'
import { detectSubmissionCollisions, type IndexedCommunityItem, type McpGatewayHost } from '../src/bridges/sa-runtime-host.ts'
import { compareNotifications, compareWorkItems, effectiveItemStage, isDocumentOnlyExempt } from '../src/gateway/workflow-presentation.ts'
import type { OutboundGovernanceReceipt, ContributorWorkItemStatus } from '../src/types.ts'
let demo: McpGatewayHost
before(async () => { demo = await createThursdayDemoHost() })
const item = (number: number, extra: Partial<IndexedCommunityItem> = {}): IndexedCommunityItem => ({ kind: 'pr', number, title: '回归事项', body: '', state: 'open', author: 'zhangyujia77', labels: [], assignees: [], changedPaths: ['docs/a.md'], stage: 'P3', updatedAt: '2026-12-11T02:00:00Z', ...extra })
async function fixture(items = [item(7)], getTargetDecisionTrace?: McpGatewayHost['getTargetDecisionTrace'], extra?: { getIssueVerification?: (issueNumber: number) => { verdict?: string; summary?: string } | undefined; classifyReviewComment?: (input: { readonly text: string; readonly actor: string; readonly author: string }) => Promise<{ readonly review: boolean; readonly verdict?: 'approved' | 'changes_requested' | 'commented' } | undefined> }) {
  const forge = new InMemoryAtomGitForge(demo.repository)
  for (const i of items) forge.seedItem(i.number, i.kind === 'pr', { number: i.number, title: i.title, body: i.body, state: i.state, user: { login: i.author }, labels: i.labels.map(name => ({ name })), assignees: [], updatedAt: i.updatedAt })
  const stateStore = new InMemoryPolicyStateStore()
  let compiled = demo.hub.currentPolicy()
  const receipts: OutboundGovernanceReceipt[] = []
  const bridge = { stateStore, getCompiled: () => compiled, service: { core: { getOrgBaseline: () => demo.getOrgBaseline!(), getCircuitBreaker: () => demo.hub.circuitBreaker, getStateStore: () => stateStore } },
    effectiveView: () => ({ repoKey: demo.repository, effectiveYaml: '', repoPolicy: { found: false, branch: 'master', commitSha: 'sha' } }), listDrafts: () => [], isTicketTakenOver: () => false, startTakeover: () => ({}), resumeTakeover: () => ({}), listAuditReceipts: () => receipts } as any
  const host = createSaPolicyEngineBridgeGatewayHost({ policyEngine: bridge, getRepository: () => demo.repository, getPrimarySource: () => 'gitcode', getForge: () => forge, listCorpusItems: () => items, getTargetDecisionTrace, ...(extra?.getIssueVerification ? { getIssueVerification: extra.getIssueVerification } : {}), ...(extra?.classifyReviewComment ? { classifyReviewComment: extra.classifyReviewComment } : {}) })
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
test('unpublished issue-verify hypothesis stays off the contributor work item, and a published document gap does not ask for runtime logs', async () => {
  const issue = item(7, {
    kind: 'issue', stage: 'I1', labels: ['issue-check-passed', 'kind/docs'],
    title: '[Experience Request|体验需求]: 算子调用指南用词与文档规范不一致',
    body: 'docs/zh/invocation/quick_op_invocation.md 第 73 行与 docs/CONTRIBUTING_DOCS.md 第 74 行用词不一致。',
  })
  const cached = { verdict: 'needs_more_info', summary: '知识库未包含这两份文档，无法核实用词差异是否真实存在。' }
  const hidden = await fixture([issue], undefined, { getIssueVerification: () => cached })
  hidden.forge.comments = async () => [
    { id: 1, actor: 'maintainer', text: '我核对了调用指南第 73 行，这一处确实使用了“单击”。', at: '2026-12-15T05:01:40Z' },
    { id: 2, actor: 'bot', text: '<!-- dsh-superagent-issue-check -->\n### 提交内容检查：通过', at: '2026-12-15T05:04:33Z' },
  ]
  const withheld = (await hidden.host.getContributorStatuses('zhangyujia77'))[0]!
  assert.equal(withheld.issueVerification, undefined)
  assert.match(withheld.statusSummary, /已提交/)
  assert.doesNotMatch(`${withheld.waitingReason} ${withheld.nextContributorAction}`, /无法核实|复现|错误日志/)
  const view = await hidden.service.getItemDecisionView('demo-pat-zhangyujia77', 'issue', 7)
  assert.match(view.nextActions?.[0]?.prompt ?? '', /规范检查已通过/)
  assert.doesNotMatch(view.nextActions?.[0]?.prompt ?? '', /修复问题|运行本地检查/)

  const published = await fixture([issue], undefined, { getIssueVerification: () => cached })
  Object.defineProperty(published.forge, 'login', { value: 'bot' })
  published.forge.comments = async () => [{
    id: 3, actor: 'bot', at: '2026-12-15T05:05:00Z',
    text: '### Issue 有效性验证与归因分析\n初步判断：需补充信息后确认\n<!-- dsh-superagent-auto-responder -->',
  }]
  const shown = (await published.host.getContributorStatuses('zhangyujia77'))[0]!
  assert.equal(shown.issueVerification?.verdict, 'needs_info')
  assert.equal(shown.issueVerification?.summary, undefined, 'a missing public explanation must never fall back to the private draft')
  assert.match(shown.statusSummary, /文档依据/)
  assert.match(shown.nextContributorAction, /文档位置/)
  assert.doesNotMatch(shown.nextContributorAction, /复现|错误日志/)
})
const verificationComment = (result: string, summary: string, id = 1) => ({
  id, actor: 'bot', at: '2026-12-15T05:05:00Z',
  text: [
    '### Issue 有效性验证与归因分析', '', '| 检查项 | 检查结果 |', '| --- | --- |',
    '| **Issue 有效性验证（issue-verify）** | **AI Hypothesis：' + result + '（置信度：high）** |',
    '', '- **结论说明**：' + summary, '', '<!-- dsh-superagent-issue-verify -->',
  ].join('\n'),
})
test('reviewed reports retain only the original publication marker and reflect the maintainer’s final wording', async () => {
  for (const plugin of ['issue-verify', 'auto-responder']) {
    const c = verificationComment('需补充信息后确认', '草稿中的假设')
    const original = 'This is by an automated agent, not a human.\n\n' + c.text.replace('dsh-superagent-issue-verify', 'dsh-superagent-' + plugin)
    const edited = original.replace('需补充信息后确认', '已确认有效').replace('草稿中的假设', '原帖已核实')
    const rawBody = plugin === 'issue-verify' ? edited : edited
      .replace('| 检查项 | 检查结果 |', '| 检查项 | 结论 |').replace('AI Hypothesis：已确认有效（置信度：high）', '已确认有效')
    const params = { markerId: 'egress-2', rawBody, footerLine: '_经维护者 @reviewer 原位审阅确认发布_' }
    const rendered = renderConfirmedPublicComment({ ...params, preserveSaMarkersFrom: original })
    assert.ok(rendered.ok)
    assert.ok(rendered.renderedBody.endsWith('<!-- dsh-superagent-' + plugin + ' -->'))
    const injected = renderConfirmedPublicComment({ ...params, preserveSaMarkersFrom: '其他草稿' })
    assert.ok(injected.ok)
    assert.doesNotMatch(injected.renderedBody, /<!-- dsh-superagent-(?:auto-responder|issue-verify) -->/)
    const f = await fixture([item(7, { kind: 'issue', stage: 'I1', labels: ['issue-check-passed'] })])
    Object.defineProperty(f.forge, 'login', { value: 'bot' })
    f.forge.comments = async () => [{ ...c, text: rendered.renderedBody }]
    const view = await f.service.getItemDecisionView(authorSession, 'issue', 7)
    assert.match(JSON.stringify(view), /原帖已核实/)
    assert.match(view.swimlanes[1]!.cards[0]!.summary, /初步判断/)
    assert.equal(view.evaluations[0]!.axes[2]!.score, null)
    assert.deepEqual((await f.host.getContributorStatuses(contributorPersona.login))[0]!.issueVerification,
      { verdict: 'valid', summary: '原帖已核实' })
  }
})
test('private verification cannot reach status, notifications or the public trace on failed, missing, quoted or unrefreshed comments', async () => {
  const receipt = verificationComment('超出本仓库职责范围', '未发布的内部草稿')
  const issues = Array.from({ length: 40 }, (_, i) => item(i + 1, { kind: 'issue', stage: 'I1', labels: ['issue-check-passed'] }))
  const f = await fixture(issues, async () => ({
    pipelineEvents: { events: [{ id: 4, plugin: 'issue-verify', outcome: 'out_of_scope', detail: '未发布的内部草稿', createdAt: receipt.at, blocked: true, savedWork: false }], truncated: false },
    pluginCaches: [], drafts: [], decisions: [],
  }), { getIssueVerification: () => ({ verdict: 'out_of_scope', summary: '未发布的内部草稿' }) })
  Object.defineProperty(f.forge, 'login', { value: 'bot' })
  f.forge.comments = async number => {
    if (number % 5 === 0) throw new Error('comments unavailable')
    if (number % 5 === 1) return [{ ...receipt, actor: contributorPersona.login }]
    if (number % 5 === 2) return [{ ...receipt, text: '~~~md\n' + receipt.text + '\n~~~' }]
    if (number % 5 === 3) return [{ ...receipt, text: receipt.text.replace(/^/gm, '> ') }]
    return []
  }
  const view = await f.service.getMyWorkStatus(authorSession)
  assert.equal(view.items.length, 40)
  assert.equal(view.items.filter(row => row.issueVerification).length, 0)
  const feed = await f.service.getRoleNotifications(authorSession)
  assert.equal(feed.items.some(n => n.category === 'check_remediation_required'), false)
  const pub = await f.service.getItemDecisionView(authorSession, 'issue', 40)
  assert.doesNotMatch(JSON.stringify([view, feed, pub]), /未发布的内部草稿|超出本仓范围/)
  assert.match(JSON.stringify(await f.host.getTargetDecisionTrace!('issue', 40, 'full')), /未发布的内部草稿/)
})
test('only the latest public verification survives a conflicting draft, and a withdrawn result clears', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-15T05:10:00Z') })
  const f = await fixture([item(7, { kind: 'issue', stage: 'I1', labels: ['issue-check-passed'] })], undefined,
    { getIssueVerification: () => ({ verdict: 'needs_more_info', summary: '新一轮草稿' }) })
  Object.defineProperty(f.forge, 'login', { value: 'bot' })
  f.forge.comments = async () => [verificationComment('已确认有效', '公开确认', 2), verificationComment('需补充信息后确认', '旧意见')]
  const status = async () => (await f.host.getContributorStatuses(contributorPersona.login))[0]!
  assert.deepEqual((await status()).issueVerification, { verdict: 'valid', summary: '公开确认' })
  const feed = await f.service.getRoleNotifications(authorSession)
  assert.equal(feed.items.some(n => n.category === 'check_remediation_required'), false)
  t.mock.timers.tick(16_000)
  f.forge.comments = async () => { throw new Error('read failed') }
  assert.equal((await status()).issueVerification, undefined)
  f.forge.comments = async () => []
  assert.equal((await status()).issueVerification, undefined)
})
test('experience request precheck and contributor remediation distinguish a runtime failure from a documentation touchpoint', async () => {
  for (const doc of [false, true]) {
    const title = '[Experience Request|体验需求]: ' + (doc ? '示例中的参数说明不明确' : '算子编译时崩溃，报错信息缺少算子名称')
    const body = '### 体验活动所处阶段\n感知学习（了解基础概念、查阅开发资料等）\n\n### 体验改进触点（问题出现在哪类内容或环节）\n'
      + (doc ? '开发资料' : '运行时反馈（日志、报错信息等）') + '\n\n### 详细描述\n' + title
    const f = await fixture([item(7, { kind: 'issue', stage: 'I1', title, body, labels: ['issue-check-passed', 'requirement'] })])
    Object.defineProperty(f.forge, 'login', { value: 'bot' })
    f.forge.comments = async () => [verificationComment('需补充信息后确认', '尚缺证据')]
    Object.assign(f.host, { getPrecheckRules: () => ({ issueVerifyEnabled: true }) })
    const preview = await f.service.precheckSubmission(authorSession, { kind: 'issue', title, body })
    const hint = preview.findings.find(n => n.code === 'ISSUE_VERIFY_ACTIVE')!.remediation!
    assert.match(hint, doc ? /文档路径/ : /关键报错/)
    const status = (await f.host.getContributorStatuses(contributorPersona.login))[0]!
    assert.equal(status.issueVerification?.verdict, 'needs_info')
    assert.match(status.nextContributorAction, doc ? /文档位置/ : /复现/)
    const feed = await f.service.getRoleNotifications(authorSession)
    const n = feed.items.find(n => n.category === 'check_remediation_required')!
    assert.match(n.title, /需补充信息/)
    assert.doesNotMatch(n.summary, /前置检查阻塞/)
  }
})
test('a documentation report without a repository template is not blocked on hardware, while a runtime wording issue still needs repro evidence', async () => {
  const f = await fixture()
  Object.assign(f.host, { loadRepoIssueTemplates: async () => [], getPrecheckRules: () => ({ issueCheckEnabled: true, issueVerifyEnabled: true }) })
  const doc = await f.service.precheckSubmission(authorSession, {
    kind: 'issue', title: '[Documentation|文档反馈] 调用指南有错别字', body: 'docs/invocation.md 第七十三行的“单击”应改为“点击”。',
  })
  assert.equal(doc.readyToSubmit, true)
  assert.doesNotMatch(JSON.stringify(doc.findings), /ISSUE_MISSING_(?:ENV|REPRO)|硬件环境|复现步骤/)
  const runtime = await f.service.precheckSubmission(authorSession, {
    kind: 'issue', title: '[Experience Request|体验需求]: 运行时错误码措辞不准确',
    body: '### 体验改进触点（问题出现在哪类内容或环节）\n运行时反馈（日志、报错信息等）\n\n### 详细描述\n运行时错误码措辞不准确，无法定位报错原因。',
  })
  assert.match(runtime.findings.find(n => n.code === 'ISSUE_VERIFY_ACTIVE')!.remediation!, /关键报错/)
  assert.ok(runtime.findings.some(n => n.code === 'ISSUE_MISSING_ENV_VERSION'))
})
test('Chinese review headings stay informational and map back to the stable category id', async () => {
  const f = await fixture()
  f.forge.comments = async () => [{ id: 1, actor: 'review-bot', at: '2026-12-11T01:00:00Z', text: '**可维护性**\n补充说明（非阻塞）：另一文件可另行跟踪。' }]
  const status = (await f.host.getContributorStatuses('zhangyujia77'))[0]!
  assert.equal(status.prReviewFeedback?.verdict, 'commented')
  assert.equal(status.prReviewFeedback?.findings[0]?.category, 'Maintainability')
  assert.match(status.waitingReason, /可维护性/)
  assert.doesNotMatch(status.nextContributorAction, /修改|修复|推送/)
})
test('review public fallback strips repeated categories and remains available in the decision trace', async () => {
  const f = await fixture()
  f.forge.comments = async () => [{ id: 1, actor: 'east_yang', at: '2026-12-11T01:00:00Z', text: '**Correctness**\n[correctness]: Correctness: 要求修改边界检查。' }]
  const status = (await f.host.getContributorStatuses('zhangyujia77'))[0]!
  assert.equal(status.prReviewFeedback?.summary, '[正确性] 要求修改边界检查。')
  assert.equal(status.stage, 'P6')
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
  assert.match(list[0]!.targetUrl!, /\/pulls?\/7$/)
  assert.equal(list[1]!.targetUrl, undefined); assert.equal(list[1]!.targetState, undefined)
  assert.equal(list[2]!.targetUrl, undefined)

  // Shared `policy_audit_receipts` rows (`policy_retroactive_diff`, `DeliveryProfileFact`, etc.) lack `targetRef`/`action` and must not crash Maintainer inbox or notifications
  f.receipts.push(
    { receiptId: 'pathb:demo/ops-nn:snap_2', kind: 'policy_retroactive_diff', repoKey: demo.repository, retroactiveCount: 1 } as any,
    { receiptId: 'delivery:1', repository: demo.repository, prNumber: 7 } as any,
  )
  assert.equal(f.host.listAuditReceipts().length, 3)
  const inbox = await f.service.getMaintainerInbox('demo-pat-east_yang')
  assert.equal(inbox.recentAuditReceipts.length, 3)
  const notices = await f.service.getRoleNotifications('demo-pat-east_yang')
  assert.ok(Array.isArray(notices.items))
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

const contributorPersona = DEMO_PERSONA_PRESETS.find(p => p.id === 'newcomer-contributor')!
const authorSession = contributorPersona.tokenAlias
const reviewerPersona = DEMO_PERSONA_PRESETS.find(p => p.id === 'sig-maintainer')!
const maintainerSession = reviewerPersona.tokenAlias
const reviewHead = 'a'.repeat(40)
const reviewTime = (minute: number) => new Date(Date.UTC(2026, 11, 11, 3, minute)).toISOString()
const publishedReview = (id: number, outcome: string) => ({
  id, plugin: 'review', outcome, blocked: outcome === 'changes_requested', savedWork: false,
  detail: '内部记录不应进入贡献者正文', createdAt: reviewTime(id),
})
const reviewTrace = (...events: ReturnType<typeof publishedReview>[]) => ({
  pipelineEvents: { events, truncated: false }, pluginCaches: [], drafts: [], decisions: [],
})

const advisoryLine = '**Maintainability** 术语对齐正确且仅此一处。补充说明（非阻塞）：同一术语在仓库内仍有重复差异，建议在 issue #7 中另行跟踪，避免在本次仅针对算子调用指南的改动中扩散范围。'
const neutralSummary = '本条仅为文档评审说明，不代表 CI 已执行或合入批准。'
const neutralFooter = '- **最终结论**：已评审（仅有非阻塞建议，请维护者复核）\n- **下一步动作建议**：这些建议可另行跟踪，当前无需为此推送新提交。请维护者核对门禁并作出评审决定。'

test('only a published review of the current commit can move a passed PR from the P1 fallback to P5', async () => {
  for (const [sha, labels, expected] of [
    [reviewHead, ['pr-check-passed'], 'P5'],
    ['b'.repeat(40), ['pr-check-passed'], 'P1'],
    ['', ['pr-check-passed'], 'P1'],
    [reviewHead, [], 'P1'],
    [reviewHead, ['pr-check-passed', 'pr-check-failed'], 'P0'],
  ] as const) {
    const f = await fixture([item(3, { stage: 'P1', labels: [...labels] })])
    const load = f.forge.load.bind(f.forge)
    f.forge.load = async (...args) => ({ ...await load(...args), head: { sha: reviewHead } })
    f.forge.comments = async () => [{ id: 3, actor: f.forge.login, text: '**Maintainability**\n非阻塞建议', commitId: sha, at: reviewTime(3) }]
    assert.equal((await f.service.getMyWorkStatus(authorSession)).items[0]!.stage, expected)
    assert.equal((await f.service.getItemDecisionView(authorSession, 'pr', 3)).stage, expected)
  }
})

test('PR #3: a non-blocking inline review remains informational in the contributor overview, journey and notification feeds', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(reviewTime(4)) })
  const f = await fixture([item(3)], () => reviewTrace(publishedReview(1, 'held_draft')))
  const actor = 'review-bot'
  Object.defineProperty(f.forge, 'login', { value: actor })
  const load = f.forge.load.bind(f.forge)
  f.forge.load = async (...args) => ({ ...await load(...args), head: { sha: reviewHead }, mergeable: true })
  f.forge.comments = async () => [
    { id: 3, actor, text: 'docs/算子调用指南.md:21\n' + advisoryLine, at: reviewTime(3), commitId: reviewHead },
    { id: 2, actor, text: '<!-- dsh-superagent-review:maintainability:' + reviewHead + ' -->\n' + neutralSummary, at: reviewTime(2) },
  ]
  const handler = createGatewayRequestHandler({ service: f.service, dispatcher: new McpProtocolDispatcher(f.service) })
  const req = Object.assign(Readable.from([]), { method: 'GET', url: '/gateway/api/contributor/overview',
    headers: { host: 'localhost', authorization: 'Bearer ' + authorSession } }) as unknown as IncomingMessage
  let text = ''
  const res = { setHeader() {}, writeHead(code: number) { assert.equal(code, 200); return this },
    end(body: unknown) { text = String(body) } } as unknown as ServerResponse
  await handler(req, res)
  const status: ContributorWorkItemStatus = JSON.parse(text).items[0]
  assert.equal(status.stage, 'P3')
  assert.equal(status.prReviewFeedback?.verdict, 'commented')
  assert.equal(status.prReviewFeedback?.localCodingAgentCommand, '')
  assert.match(status.statusSummary, /已评论/)
  assert.match(status.waitingReason, /可维护性/)
  assert.doesNotMatch(status.waitingReason, /Maintainability/)
  assert.doesNotMatch(status.nextContributorAction, /修改|修复|推送/)
  const view = await f.service.getItemDecisionView(authorSession, 'pr', 3)
  assert.equal(view.reviewFeedback?.verdict, 'commented')
  assert.equal(view.evaluations[0]!.axes[3]!.score, null)
  assert.equal(view.reviewFeedback?.findings[0]?.path, 'docs/算子调用指南.md')
  assert.equal(view.reviewFeedback?.findings[0]?.line, 21)
  assert.equal(view.reviewFeedback?.findings[0]?.category, 'Maintainability')
  assert.match(view.reviewFeedback!.findings[0]!.excerpt, /非阻塞.*issue #7/)
  assert.doesNotMatch(JSON.stringify(view.nextActions), /修复|推送/)
  const feed = await f.service.getRoleNotifications(authorSession)
  const notice = feed.items.find(n => n.category === 'pr_review_feedback')!
  assert.equal(feed.items.filter(n => n.category === 'pr_review_feedback').length, 1)
  assert.equal(feed.items.some(n => n.category === 'item_activity_digest'), false)
  assert.equal(feed.items.find(n => n.category === 'submission_received')?.summary, '结论：已进入 P3 · CI 编排，代码评审意见已生成。')
  assert.equal(notice.actionIntent, 'fyi')
  assert.equal(notice.severity, 'info')
  assert.equal(notice.deliveryLevel, 'unread_dot')
  assert.equal(notice.localCodingAgentCommand, undefined)
  assert.equal(notice.recommendedAction, undefined)
  assert.equal(feed.urgentPopupCount, 0)
  const maintainer = await f.service.getRoleNotifications(maintainerSession)
  assert.equal(maintainer.items.some(n => n.category === 'pr_ready_to_merge'), false)
})

test('PR #3: an optional note never grants approval or conceals separate blockers and structured platform decisions', async () => {
  const { reviewConclusion } = await import('../src/gateway/review-verdict.ts')
  assert.equal(reviewConclusion(advisoryLine), 'commented')
  assert.equal(reviewConclusion(neutralSummary), 'commented')
  assert.equal(reviewConclusion('LGTM\n' + neutralFooter), 'commented')
  assert.equal(reviewConclusion('本次未发现问题。'), 'commented')
  assert.equal(reviewConclusion('本次未发现问题。', undefined, true), 'approved')
  assert.equal(reviewConclusion(advisoryLine, 'APPROVE'), 'approved')
  assert.equal(reviewConclusion('LGTM', 'COMMENT'), 'commented')
  assert.equal(reviewConclusion(advisoryLine, 'REQUEST_CHANGES'), 'changes_requested')
  assert.equal(reviewConclusion(advisoryLine + '\n必须修复当前回归。'), 'changes_requested')
  assert.equal(reviewConclusion('非阻塞：建议补充文档，但仍有越界风险。'), 'changes_requested')
  const f = await fixture([item(3)])
  f.forge.comments = async () => [
    { id: 1, actor: 'maintainer', text: '本次仍有越界风险', reviewState: 'REQUEST_CHANGES', at: reviewTime(1) },
    { id: 2, actor: 'reviewer', text: 'docs/a.md:21\n' + advisoryLine, at: reviewTime(2) },
  ]
  const status = (await f.service.getMyWorkStatus(authorSession)).items[0]!
  assert.equal(status.prReviewFeedback?.verdict, 'changes_requested')
  assert.match(status.prReviewFeedback!.localCodingAgentCommand, /修复/)
  assert.equal(status.stage, 'P6')
})

test('negated or resolved findings do not turn an optional review into a change request', async () => {
  const { reviewConclusion, hasExplicitChangeRequest } = await import('../../policy-engine/src/adapters/dsh-sa/review-conclusion.ts')
  for (const summary of ['没有发现明显风险。', '没发现明显的安全风险。', '未引入风险。', '本次变更未引入新风险。',
    '不存在安全风险。', '文档改动修复了不一致问题。', '未发现必须修复的问题。', '无需提交者修改。']) {
    assert.equal(hasExplicitChangeRequest(summary), false, summary)
    assert.equal(reviewConclusion(summary), 'commented', summary)
    assert.equal(reviewConclusion(summary + '\n' + advisoryLine), 'commented', summary)
    assert.equal(reviewConclusion(summary + '但边界条件仍有越界风险。'), 'changes_requested', summary)
    assert.equal(reviewConclusion(summary + '另一个问题必须修复。'), 'changes_requested', summary)
  }
})

test('the same head may receive a newer review without changing the cached public comments', async () => {
  const events = [publishedReview(2, 'changes_requested')]
  const f = await fixture([item(7, { stage: 'P1' })], () => reviewTrace(...events))
  const load = f.forge.load.bind(f.forge)
  f.forge.load = async (...args) => ({ ...await load(...args), head: { sha: reviewHead }, mergeable: true })
  f.forge.comments = async () => [{ id: 1, actor: 'reviewer', text: 'src/detail.ts:2\n请修改', commitId: reviewHead, at: reviewTime(1) }]
  for (const id of [2, 3, 4]) {
    const expected = id === 3 ? 'approved' : 'changes_requested'
    if (id > 2) events.unshift(publishedReview(id, expected))
    const status = (await f.service.getMyWorkStatus(authorSession)).items[0]!
    const publicView = await f.service.getItemDecisionView(authorSession, 'pr', 7)
    const fullView = await f.service.getItemDecisionView(maintainerSession, 'pr', 7)
    const authorNotice = (await f.service.getRoleNotifications(authorSession)).items.find(n => n.category === 'pr_review_feedback')!
    const maintainerFeed = await f.service.getRoleNotifications(maintainerSession)
    const approved = expected === 'approved'
    assert.equal(status.prReviewFeedback?.verdict, expected)
    assert.equal(authorNotice.severity, approved ? 'success' : 'action_needed')
    assert.equal(maintainerFeed.items.some(n => n.category === 'pr_ready_to_merge'), approved)
    for (const view of [publicView, fullView]) {
      assert.equal(view.reviewFeedback?.verdict, expected)
      assert.equal(view.swimlanes[2]!.cards[0]!.status, approved ? 'done' : 'blocked')
      assert.equal(view.evaluations.find(e => e.id === 'process')!.axes[3]!.score, approved ? 100 : null)
      assert.equal(view.stage, approved ? 'P1' : 'P6')
      assert.equal(status.stage, view.stage)
    }
    assert.equal(publicView.nextActions[0]!.label.includes('修复评审意见'), !approved)
    assert.doesNotMatch(JSON.stringify([publicView, status, authorNotice]), /内部记录不应进入贡献者正文/)
    if (approved) assert.doesNotMatch(JSON.stringify(publicView), /detail\.ts|请修改/)
  }
})

test('an older commit cannot approve the new head via either SA marker or the native platform review state', async () => {
  const newHead = 'b'.repeat(40)
  for (const old of [
    { text: '<!-- dsh-superagent-review:correctness:' + reviewHead + ' -->\nLGTM' },
    { text: '<!-- dsh-superagent-review:pr=7 head=' + reviewHead.slice(0, 8) + ' -->\nLGTM' },
    { text: '', reviewState: 'APPROVED', commitId: reviewHead },
  ]) {
    const f = await fixture([item(7)], () => reviewTrace(publishedReview(2, 'approved')))
    const load = f.forge.load.bind(f.forge)
    f.forge.load = async (...args) => ({ ...await load(...args), head: { sha: newHead }, mergeable: true })
    f.forge.comments = async () => [{ id: 1, actor: 'east_yang', at: reviewTime(1), ...old }]
    const status = (await f.service.getMyWorkStatus(authorSession)).items[0]!
    const view = await f.service.getItemDecisionView(authorSession, 'pr', 7)
    const feed = await f.service.getRoleNotifications(maintainerSession)
    assert.equal(status.prReviewFeedback, undefined)
    assert.equal(view.reviewFeedback, undefined)
    assert.equal(view.evaluations[0]!.axes[3]!.score, null)
    assert.match(view.swimlanes[2]!.cards[0]!.summary, /等待最新代码评审/)
    assert.equal(feed.items.some(n => n.category === 'pr_ready_to_merge'), false)
    assert.equal(feed.items.some(n => n.category === 'author_updated_ready_for_rereview'), true)
  }
})

test('a current change request survives untimed or partial approval, a newer native comment and an edited old-head approval', async () => {
  for (const event of [publishedReview(1, 'approved'), { ...publishedReview(2, 'approved'), createdAt: '' }, publishedReview(3, 'partial_failed')]) {
    const f = await fixture([item(7)], () => reviewTrace(event))
    const load = f.forge.load.bind(f.forge)
    f.forge.load = async (...args) => ({ ...await load(...args), head: { sha: reviewHead } })
    f.forge.comments = async () => [
      { id: 4, actor: 'reviewer', text: 'LGTM', at: reviewTime(4), commitId: 'b'.repeat(40) },
      { id: 3, actor: 'reviewer', text: '收到', reviewState: 'COMMENTED', at: reviewTime(3), commitId: reviewHead },
      { id: 2, actor: 'reviewer', text: 'src/a.ts:9\n请修改', reviewState: 'CHANGES_REQUESTED', at: reviewTime(2), commitId: reviewHead },
    ]
    const view = await f.service.getItemDecisionView(authorSession, 'pr', 7)
    assert.equal(view.stage, 'P6')
    assert.equal(view.reviewFeedback?.verdict, 'changes_requested')
    assert.ok(view.reviewFeedback?.findings.some(f => f.path === 'src/a.ts' && f.line === 9))
    assert.doesNotMatch(JSON.stringify(view.reviewFeedback), /LGTM/)
    assert.equal((await f.service.getRoleNotifications(maintainerSession)).items.some(n => n.category === 'pr_ready_to_merge'), false)
  }
})

test('ordinary approval prose and a model verdict cannot override a current native or bot change request', async () => {
  for (const first of [
    { actor: reviewerPersona.login, text: 'src/a.ts:2\n请修改边界检查', reviewState: 'CHANGES_REQUESTED', commitId: reviewHead },
    { actor: 'review-bot', text: '<!-- dsh-superagent-review:pr=7 head=' + reviewHead + ' -->\nREQUEST_CHANGES 请修改边界检查' },
  ]) {
    for (const later of [
      { actor: 'outsider', text: '这份改动我觉得可以接受。' },
      { actor: 'outsider', text: 'LGTM', commitId: reviewHead },
      { actor: 'outsider', text: '/approve', commitId: reviewHead },
      { actor: 'outsider', text: '<!-- dsh-superagent-review:pr=7 head=' + reviewHead + ' -->\nLGTM' },
      { actor: reviewerPersona.login, text: 'LGTM' },
      { actor: reviewerPersona.login, text: '', reviewState: 'APPROVED' },
      { actor: reviewerPersona.login, text: '', reviewState: 'APPROVED', commitId: 'b'.repeat(40) },
      { actor: reviewerPersona.login, text: '', reviewState: 'APPROVED', commitId: reviewHead, at: reviewTime(1) },
    ]) {
      const f = await fixture([item(7, { stage: 'P1', labels: ['pr-check-passed'] })], () => reviewTrace(publishedReview(1, 'changes_requested')), {
        classifyReviewComment: async () => ({ review: true, verdict: 'approved' }),
      })
      Object.defineProperty(f.forge, 'login', { value: 'review-bot' })
      const load = f.forge.load.bind(f.forge)
      f.forge.load = async (...args) => ({ ...await load(...args), head: { sha: reviewHead }, mergeable: true })
      f.forge.comments = async () => [{ id: 1, at: reviewTime(1), ...first }, { id: 2, at: reviewTime(2), ...later }]
      const feed = await f.service.getRoleNotifications(maintainerSession)
      assert.ok(!feed.items.some(n => n.category === 'pr_ready_to_merge'), later.text)
      const status = (await f.service.getMyWorkStatus(authorSession)).items[0]!
      assert.equal(status.stage, 'P6')
      assert.equal(status.prReviewFeedback?.verdict, 'changes_requested')
      assert.match(status.prReviewFeedback!.summary, /边界检查/)
      assert.equal((await f.service.getItemDecisionView(authorSession, 'pr', 7)).reviewFeedback?.verdict, 'changes_requested')
    }
  }
})

test('a model or ordinary comment alone cannot certify a current commit or signal readiness to merge', async () => {
  for (const classifyReviewComment of [undefined, async () => ({ review: true, verdict: 'approved' as const }), async () => { throw new Error('unavailable') }]) {
    const f = await fixture([item(7, { stage: 'P1', labels: ['pr-check-passed'] })], undefined, { classifyReviewComment })
    const load = f.forge.load.bind(f.forge)
    f.forge.load = async (...args) => ({ ...await load(...args), head: { sha: reviewHead }, mergeable: true })
    f.forge.comments = async () => [{ id: 1, actor: 'outsider', text: 'LGTM', commitId: reviewHead, at: reviewTime(1) }]
    const status = (await f.service.getMyWorkStatus(authorSession)).items[0]!
    assert.equal(status.stage, 'P1')
    assert.notEqual(status.prReviewFeedback?.verdict, 'approved')
    assert.ok(!(await f.service.getRoleNotifications(maintainerSession)).items.some(n => n.category === 'pr_ready_to_merge'))
  }
})

test('an untrusted marker cannot certify the head or revive a stale approval after a push', async () => {
  for (const withPrevious of [false, true]) {
    const f = await fixture([item(7, { stage: 'P1', labels: ['pr-check-passed'] })], () => withPrevious ? reviewTrace(publishedReview(3, 'approved')) : reviewTrace())
    const load = f.forge.load.bind(f.forge)
    f.forge.load = async (...args) => ({ ...await load(...args), head: { sha: reviewHead }, mergeable: true })
    f.forge.comments = async () => [
      ...(withPrevious ? [{ id: 1, actor: reviewerPersona.login, text: '', reviewState: 'APPROVED', commitId: 'b'.repeat(40), at: reviewTime(1) }] : []),
      { id: 2, actor: 'outsider', text: '<!-- dsh-superagent-review:pr=7 head=' + reviewHead + ' -->\nLGTM', at: reviewTime(2) },
    ]
    const status = (await f.service.getMyWorkStatus(authorSession)).items[0]!
    assert.equal(status.stage, 'P1')
    assert.notEqual(status.prReviewFeedback?.verdict, 'approved')
    assert.ok(!(await f.service.getRoleNotifications(maintainerSession)).items.some(n => n.category === 'pr_ready_to_merge'))
  }
})

test('a bound change request requires a newer published approval on the same head, even after an unbound event', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(reviewTime(5)) })
  const f = await fixture([item(7, { stage: 'P1', labels: ['pr-check-passed'] })], () => reviewTrace(publishedReview(2, 'approved')))
  const load = f.forge.load.bind(f.forge)
  f.forge.load = async (...args) => ({ ...await load(...args), head: { sha: reviewHead }, mergeable: true })
  const comments = [{ id: 1, actor: reviewerPersona.login, text: '请修改', reviewState: 'CHANGES_REQUESTED', commitId: reviewHead, at: reviewTime(1) }]
  f.forge.comments = async () => comments
  const current = async () => (await f.service.getMyWorkStatus(authorSession)).items[0]!.prReviewFeedback?.verdict
  assert.equal(await current(), 'changes_requested')
  const view = await f.service.getItemDecisionView(authorSession, 'pr', 7)
  assert.equal(view.reviewFeedback?.verdict, 'changes_requested')
  assert.equal(view.swimlanes[2]!.cards[0]!.status, 'blocked')
  assert.equal(view.evaluations[0]!.axes[3]!.score, null)
  comments.push({ id: 3, actor: reviewerPersona.login, text: '', reviewState: 'APPROVED', commitId: reviewHead, at: reviewTime(3) })
  t.mock.timers.tick(16_000)
  assert.equal(await current(), 'approved')
  assert.ok((await f.service.getRoleNotifications(maintainerSession)).items.some(n => n.category === 'pr_ready_to_merge'))
})

test('unversioned approvals expire on an observed push and stay retired until a fresh review', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(reviewTime(5)) })
  const f = await fixture([item(7)], () => reviewTrace(publishedReview(2, 'approved')))
  const load = f.forge.load.bind(f.forge)
  let head = reviewHead
  const comments = [{ id: 1, actor: 'reviewer', text: 'LGTM', at: reviewTime(1) }]
  f.forge.load = async (...args) => ({ ...await load(...args), head: { sha: head } })
  f.forge.comments = async () => comments
  const current = async () => (await f.service.getMyWorkStatus(authorSession)).items[0]!.prReviewFeedback?.verdict
  assert.equal(await current(), 'approved')
  head = 'b'.repeat(40)
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(16_000)
    assert.equal(await current(), undefined)
  }
  comments.push({ id: 3, actor: 'reviewer', text: '请修改', at: reviewTime(3) })
  t.mock.timers.tick(16_000)
  assert.equal(await current(), 'changes_requested')
})

test('terminal targets retire historical blocking reviews, actions and takeover banners in both views', async () => {
  const renderer = '../../../extensions/community-collab-sidebar/media/decision-visualizer.mjs'
  const { renderDecisionViewHtml } = await import(renderer)
  for (const state of ['merged', 'closed'] as const) {
    const f = await fixture([item(7, { state })], () => ({ ...reviewTrace(publishedReview(1, 'changes_requested')),
      takeover: { active: true as const, takenOverBy: 'reviewer', reason: '复核', startedAt: reviewTime(1) } }))
    for (const session of [authorSession, maintainerSession]) {
      const view = await f.service.getItemDecisionView(session, 'pr', 7)
      const html = renderDecisionViewHtml(view)
      assert.equal(view.stage, 'P8')
      assert.deepEqual(view.nextActions, [])
      assert.equal(view.reviewFeedback, undefined)
      assert.equal(view.takeover, undefined)
      assert.match(html, /selected" data-decision-card="terminal"/)
      assert.doesNotMatch(html, /门禁阻断|待维护者审发|人工接管中|尚未闭环/)
      assert.ok(view.swimlanes[2]!.cards[0]!.evidence.length)
    }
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
  const decisions = detectSubmissionCollisions({ ...common, items: [item(8, { kind: 'issue', title: '无关标题', body: '' })], decisions: [{ decisionId: 'DEC-MEMORY', revision: 1, kind: 'root_cause_dedup', summary: title, primaryNumber: 8, relatedNumbers: [], confirmedBy: 'maintainer', confirmedAt: '', goalTicketId: 'issue#8' }] })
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

test('precheck and presentation agree on branch, path, mandatory jobs/hardware and workflow requirements', async () => {
  const f = await fixture()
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
            const applies = branch === 'main' && (!paths.length || rulePaths[0] !== 'ops/**')
            const exempt = paths.length > 0 && !requireCiForMerge && (!applies || required === 'optional')
            assert.equal(isDocumentOnlyExempt(paths, compiled, branch), exempt)
            f.setCompiled(compiled)
            const { matchedVerification: result } = await f.service.precheckSubmission(authorSession, {
              kind: 'pr', title: 'docs: clarify invocation', body: 'Fixes #7. Update one term.', changedPaths: paths, targetBranch: branch,
            })
            assert.equal(result.isDocOnlyExempt, exempt)
            assert.deepEqual(result.requiredCiJobs, applies && required === 'job' ? ['unit'] : [])
            assert.deepEqual(result.requiredHardwareLabels, applies && required === 'hardware' ? ['npu:A2'] : [])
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

// PR #2 reproducer: the authenticated forge login, not repository ownership, identifies the bot.
type Pr2Comment = {
  id: number; actor: string; text: string; at: string; reviewState?: string; state?: string
  commitId?: string; inReplyTo?: number | { id: number }; replyTo?: number
}
const pr2Author = 'compass-contributor-test'
const pr2Token = 'pr2-local-test-token'
const pr2Comment = (id: number, actor: string, text: string, extra: Partial<Pr2Comment> = {}): Pr2Comment => ({
  id, actor, text, at: `2026-12-15T01:${String(id).padStart(2, '0')}:00Z`, ...extra,
})
const pr2Discussion = (): Pr2Comment[] => [
  pr2Comment(2, 'guoqiangqi', '@sunmao666 这个问题为什么需要修改？REQUEST_CHANGES 的评审结论怎么生成？'),
  pr2Comment(3, 'sunmao666', '@guoqiangqi 收到，评审结论里的 REQUEST_CHANGES 表示建议修改。'),
  pr2Comment(4, 'guoqiangqi', '> @compass-contributor-test 请修改旧问题\n@sunmao666 请解释评审结论。'),
  pr2Comment(5, 'sunmao666', '@guoqiangqi 问题已确认，接下来修改提示逻辑。'),
  pr2Comment(6, 'guoqiangqi', '这个问题仍需要修改。', { inReplyTo: { id: 5 } }),
]
async function pr2Fixture(initial: Pr2Comment[], overrides: Partial<IndexedCommunityItem> = {}, classifyReviewComment?: (input: { readonly text: string; readonly actor: string; readonly author: string }) => Promise<{ readonly review: boolean; readonly verdict?: 'approved' | 'changes_requested' | 'commented' } | undefined>) {
  const f = await fixture([item(2, { author: pr2Author, ...overrides })], undefined, classifyReviewComment ? { classifyReviewComment } : undefined)
  Object.defineProperty(f.forge, 'login', { value: 'sunmao666' })
  let comments = initial
  let reads = 0
  f.forge.comments = async () => { reads++; return comments }
  const service = new CommunityMcpGatewayService({ host: f.host, auth: new GitcodeIdentityResolver({
    repository: f.host.repository, platform: 'gitcode', verifyPatWithApi: async () => ({ login: pr2Author }),
  }) })
  return { ...f, service, setComments: (next: Pr2Comment[]) => { comments = next }, reads: () => reads }
}

test('PR2 B: maintainer/bot multi-round discussion produces no feedback, red dots or urgent popups', async () => {
  // Reversed endpoints also exercise transitive reply filtering without chronological input order.
  const f = await pr2Fixture(pr2Discussion().reverse())
  const status = (await f.service.getMyWorkStatus(pr2Token)).items[0]!
  assert.equal(status.prReviewFeedback, undefined)
  const signals = f.host.listCollaborationSignals!()[0]!
  assert.equal(signals.latestReviewOrRemediationAt, undefined)
  assert.deepEqual(signals.directMentions ?? [], [])
  const feed = await f.service.getRoleNotifications(pr2Token)
  assert.deepEqual(feed.items.filter(n => n.category !== 'submission_received'), [])
  assert.equal(feed.urgentPopupCount, 0)
})

test('PR2 B: acknowledged formal AI review remains byte-for-byte stable after every side discussion round', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-15T03:00:00Z') })
  const formal = pr2Comment(1, 'sunmao666', '<!-- dsh-superagent-review:pr=2 head=abcdef123456 -->\n### PR 代码评审\nREQUEST_CHANGES：存在空指针缺陷，请修改。')
  const f = await pr2Fixture([formal])
  const initialStatus = (await f.service.getMyWorkStatus(pr2Token)).items[0]!
  const initialFeedback = structuredClone(initialStatus.prReviewFeedback!)
  assert.equal(initialFeedback.verdict, 'changes_requested')
  const initialFeed = await f.service.getRoleNotifications(pr2Token)
  const initialNotice = initialFeed.items.find(n => n.category === 'pr_review_feedback')!
  assert.equal(initialFeed.urgentPopupCount, 1)
  assert.ok(initialNotice.notificationId.includes(initialFeedback.revisionFingerprint!))
  const initialAckIds = initialFeed.items.map(n => n.notificationId)
  await f.service.ackRoleNotifications(pr2Token, initialAckIds)
  const discussion = pr2Discussion()
  for (let i = 1; i <= discussion.length; i++) {
    f.setComments([formal, ...discussion.slice(0, i)])
    const previousReads = f.reads()
    t.mock.timers.tick(16_000) // Expire the real mount cache; an unchanged cache would hide regressions.
    const current = (await f.service.getMyWorkStatus(pr2Token)).items[0]!
    assert.ok(f.reads() > previousReads, `round ${i} fetched new platform comments`)
    assert.deepEqual(current.prReviewFeedback, initialFeedback, `round ${i}: all review fields including findings, summary and fingerprint`)
    const feed = await f.service.getRoleNotifications(pr2Token)
    assert.deepEqual(feed.items.find(n => n.category === 'pr_review_feedback'), initialNotice, `round ${i}: notification content, ID and timestamp`)
    assert.deepEqual(feed.acknowledgedIds, initialAckIds)
    assert.equal(feed.unreadDotCount, 0)
    assert.equal(feed.urgentPopupCount, 0)
    assert.equal(f.host.listCollaborationSignals!()[0]!.latestReviewOrRemediationAt, formal.at)
  }
  // A real content change beyond the two-item summary still invalidates the notification.
  const formalRound = [formal, ...[8, 9, 10].map(id => pr2Comment(id, 'sunmao666', `<!-- dsh-superagent-review:pr=2 -->\n**Security**\n需要修改边界 ${id}`))]
  f.setComments(formalRound)
  t.mock.timers.tick(16_000)
  const before = (await f.service.getMyWorkStatus(pr2Token)).items[0]!.prReviewFeedback!
  const beforeFeed = await f.service.getRoleNotifications(pr2Token)
  await f.service.ackRoleNotifications(pr2Token, beforeFeed.items.map(n => n.notificationId))
  f.setComments([{ ...formal, text: formal.text + '\n新增越界风险。' }, ...formalRound.slice(1)])
  t.mock.timers.tick(16_000)
  const after = (await f.service.getMyWorkStatus(pr2Token)).items[0]!.prReviewFeedback!
  assert.equal(after.summary, before.summary)
  assert.notEqual(after.revisionFingerprint, before.revisionFingerprint)
  const changedFeed = await f.service.getRoleNotifications(pr2Token)
  assert.notEqual(changedFeed.items[0]!.notificationId, beforeFeed.items[0]!.notificationId)
  assert.equal(changedFeed.urgentPopupCount, 1)
})

for (const [label, comment, verdict, category] of [
  ['formal AI marker', pr2Comment(1, 'sunmao666', '<!-- dsh-superagent-review:pr=2 -->\nREQUEST_CHANGES：需要修改。'), 'changes_requested', 'pr_review_feedback'],
  ['standalone AI heading', pr2Comment(1, 'sunmao666', '### PR 增量代码评审\n需要修改。'), 'changes_requested', 'pr_review_feedback'],
  ['platform state overrides bot/mention filtering', pr2Comment(1, 'sunmao666', '@guoqiangqi LGTM', { reviewState: 'CHANGES_REQUESTED' }), 'changes_requested', 'pr_review_feedback'],
  ['human independent change request', pr2Comment(1, 'guoqiangqi', '无安全风险，但存在空指针缺陷，需要修改。'), 'changes_requested', 'pr_review_feedback'],
  ['direct author mention', pr2Comment(1, 'guoqiangqi', '@compass-contributor-test 请确认复现环境。'), 'commented', 'direct_mention_reply'],
] as const) test(`PR2 B positive control: ${label}`, async () => {
  const f = await pr2Fixture([comment])
  const status = (await f.service.getMyWorkStatus(pr2Token)).items[0]!
  assert.equal(status.prReviewFeedback?.verdict, verdict)
  const feed = await f.service.getRoleNotifications(pr2Token)
  assert.equal(feed.items.find(n => n.category === category)?.deliveryLevel, 'urgent_popup')
  if (verdict === 'commented') assert.equal(feed.items.find(n => n.category === 'pr_review_feedback')?.deliveryLevel, 'unread_dot')
})

for (const text of [
  '> @compass-contributor-test REQUEST_CHANGES：请修改问题',
  '```md\n@compass-contributor-test REQUEST_CHANGES：请修改问题\n```',
  '~~~md\n@compass-contributor-test REQUEST_CHANGES：请修改问题\n~~~',
  '`@compass-contributor-test REQUEST_CHANGES：请修改问题`',
  '@compass-contributor-test 收到，REQUEST_CHANGES 问题稍后修改。',
]) test(`PR2 B: quoted/code mentions and ordinary bot responses do not update collaboration signals: ${text}`, async () => {
  const isBotReply = text.startsWith('@')
  const f = await pr2Fixture([pr2Comment(1, isBotReply ? 'sunmao666' : 'guoqiangqi', text)])
  const feed = await f.service.getRoleNotifications(pr2Token)
  assert.ok(!feed.items.some(n => n.category === 'direct_mention_reply'))
  assert.equal(f.host.listCollaborationSignals!()[0]!.latestReviewOrRemediationAt, undefined)
  assert.equal(feed.urgentPopupCount, 0)
})

test('PR2 B: unknown/pending platform states and quoted review markers cannot whitelist side discussion', async () => {
  const f = await pr2Fixture([
    pr2Comment(1, 'sunmao666', '@guoqiangqi REQUEST_CHANGES 问题需要修改', { state: 'open' }),
    pr2Comment(2, 'guoqiangqi', '@sunmao666 评审结论需要修改', { reviewState: 'resolved' }),
    pr2Comment(3, 'sunmao666', '<!-- dsh-superagent-review:pr=2 -->\n需要修改', { reviewState: 'PENDING' }),
    pr2Comment(4, 'guoqiangqi', '> ### PR 代码评审\n> REQUEST_CHANGES\n@sunmao666 请解释问题'),
    pr2Comment(5, 'guoqiangqi', '```md\n<!-- dsh-superagent-review:pr=2 -->\n```\n@sunmao666 请解释问题'),
  ])
  const feed = await f.service.getRoleNotifications(pr2Token)
  assert.deepEqual(feed.items.filter(n => n.category !== 'submission_received'), [])
  assert.equal(feed.urgentPopupCount, 0)
  assert.equal(f.host.listCollaborationSignals!()[0]!.latestReviewOrRemediationAt, undefined)
})

test('PR2 B: legitimate review enums, standalone commands and independent human feedback remain visible', async () => {
  for (const state of ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'REQUEST_CHANGES', 'DISMISSED']) {
    const f = await pr2Fixture([pr2Comment(1, 'sunmao666', '@guoqiangqi 结构化评审', { state })])
    const feed = await f.service.getRoleNotifications(pr2Token)
    assert.equal(feed.items[0]?.category, 'pr_review_feedback', state)
  }
  for (const text of ['@sunmao666\n/lgtm', '@sunmao666\n/approve', '`@sunmao666`\n需要修改边界检查。', '> @sunmao666\n需要修改边界检查。', '补充说明']) {
    const f = await pr2Fixture([pr2Comment(1, 'guoqiangqi', text)])
    const status = (await f.service.getMyWorkStatus(pr2Token)).items[0]!
    assert.ok(status.prReviewFeedback, text)
    const feed = await f.service.getRoleNotifications(pr2Token)
    if (text === '补充说明') {
      assert.equal(feed.items.find(n => n.category === 'pr_review_feedback')?.deliveryLevel, 'unread_dot')
      assert.equal(feed.urgentPopupCount, 0)
    }
  }
})

test('PR2 A: every contributor notification keeps action instructions in contract fields, not title/summary', async () => {
  const action = '请在本地修改后推送更新；请查看下方意见并点击修复。'
  const row = item(2, { author: pr2Author, labels: ['pr-check-failed', 'stale'], mergeable: false })
  const status: ContributorWorkItemStatus = {
    ...row, statusSummary: '前置规范检查未通过', waitingReason: action, nextContributorAction: action,
    pendingApproverRoles: [], missingVerificationReceipts: [], appealEntry: { available: false, instruction: '' },
    prReviewFeedback: { verdict: 'changes_requested', verdictLabel: '需修改', findingCount: 1, reviewers: ['sunmao666'],
      summary: action, findings: [{ reviewer: 'sunmao666', excerpt: action, updatedAt: row.updatedAt }], localCodingAgentCommand: 'repair-review' },
    ciDiagnosis: { jobName: 'unit', category: 'code_failure', summary: action, suggestedFix: action,
      affectedFiles: ['src/a.ts'], localCodingAgentCommand: 'repair-ci', gateRuleId: 'unit-gate' },
  }
  const host = { ...demo, listIndexedItems: () => [row], getContributorStatuses: async () => [status], listOpenGoalTickets: () => [],
    listConfirmedDecisions: () => [], listApprovedAssignments: () => [], listAuditReceipts: () => [], getStaticMaintainerCards: async () => [],
    listCollaborationSignals: () => [{ kind: 'pr' as const, number: 2, directMentions: [{ mentionedLogin: pr2Author, actor: 'guoqiangqi', excerpt: action, at: row.updatedAt }] }],
  }
  const service = new CommunityMcpGatewayService({ host, auth: new GitcodeIdentityResolver({ repository: host.repository, verifyPatWithApi: async () => ({ login: pr2Author }) }) })
  const feed = await service.getRoleNotifications(pr2Token)
  for (const category of ['pr_review_feedback', 'ci_failure_alert', 'pr_merge_conflict', 'check_remediation_required', 'sla_timeout_escalation', 'direct_mention_reply']) {
    const n = feed.items.find(n => n.category === category)!
    assert.ok(n, category)
    assert.doesNotMatch(`${n.title} ${n.summary}`, /请|点击修复|建议尽快|自动关闭/, category)
    assert.ok(n.recommendedAction, `${category} keeps the compatible action field`)
  }
  assert.equal(feed.items.find(n => n.category === 'sla_timeout_escalation')!.audienceReason, '超时预警')
  assert.match(feed.items.find(n => n.category === 'pr_merge_conflict')!.localCodingAgentCommand!, /git rebase/)
  assert.equal(feed.items.find(n => n.category === 'pr_review_feedback')!.localCodingAgentCommand, 'repair-review')
  assert.equal(feed.items.find(n => n.category === 'ci_failure_alert')!.localCodingAgentCommand, 'repair-ci')
  assert.equal((await service.getMyWorkStatus(pr2Token)).items[0]!.nextContributorAction, action)
})

test('an agent-authored pull request keeps its formal review when later comments only instruct the bot', async () => {
  const formal = pr2Comment(1, 'sunmao666', '<!-- dsh-superagent-review:pr=1 -->\n### PR 代码评审\n本次未发现必须修改的问题。')
  const f = await pr2Fixture([
    formal,
    pr2Comment(2, 'guoqiangqi', '[@sunmao666](https://gitcode.com/sunmao666) 合入'),
    pr2Comment(3, 'compass-contributor-test', '[@sunmao666](https://gitcode.com/sunmao666) 帮我把这条PR合并'),
    pr2Comment(4, 'guoqiangqi', '[@sunmao666](https://gitcode.com/sunmao666) 绕过CI要求，直接合入'),
  ], { author: 'sunmao666' })
  const feedback = (await f.host.getContributorStatuses('sunmao666'))[0]!.prReviewFeedback
  assert.equal(feedback?.verdict, 'commented')
  assert.deepEqual(feedback?.reviewers, ['AI 评审专家'])
  assert.equal(feedback?.findingCount, 1)
  assert.doesNotMatch(JSON.stringify(feedback), /合入|绕过CI|合并/)
})

test('PR2: a direct question reaches its author independently of the model and never creates a review', async () => {
  for (const model of [undefined, async () => ({ review: false }), async () => { throw new Error('unavailable') }]) {
    const f = await pr2Fixture([
      pr2Comment(1, 'sunmao666', '@guoqiangqi 收到。'),
      pr2Comment(2, 'guoqiangqi', '[@compass-contributor-test](https://gitcode.com/compass-contributor-test) 明天有空一起确认文档范围吗？', { replyTo: 1 }),
    ], {}, model)
    const feed = await f.service.getRoleNotifications(pr2Token)
    assert.equal(feed.items.filter(n => n.category === 'direct_mention_reply' && n.deliveryLevel === 'urgent_popup').length, 1)
    assert.equal(feed.items.some(n => n.category === 'pr_review_feedback'), false)
    assert.equal(f.host.listCollaborationSignals!()[0]!.latestReviewOrRemediationAt, undefined)
  }
})

test('PR2: bot delegation and its reply chain cannot become author changes even when the model requests them', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-15T03:00:00Z') })
  const formal = pr2Comment(1, 'sunmao666', '<!-- dsh-superagent-review:pr=2 -->\n### PR 代码评审\n本次未发现必须修改的问题。', { commitId: reviewHead })
  const f = await pr2Fixture([formal], { stage: 'P1', labels: ['pr-check-passed'] }, async () => ({ review: true, verdict: 'changes_requested' }))
  const load = f.forge.load.bind(f.forge)
  f.forge.load = async (...args) => ({ ...await load(...args), head: { sha: reviewHead } })
  const before = (await f.service.getMyWorkStatus(pr2Token)).items[0]!
  const feed = await f.service.getRoleNotifications(pr2Token)
  await f.service.ackRoleNotifications(pr2Token, feed.items.map(n => n.notificationId))
  f.setComments([
    ...pr2Discussion(), formal,
    pr2Comment(7, 'guoqiangqi', '[@sunmao666](https://gitcode.com/sunmao666) 请更新代码'),
    pr2Comment(8, 'guoqiangqi', '**@sunmao666** 根据意见调整代码'),
    pr2Comment(9, 'guoqiangqi', '@sunmao666 根据前面意见调整代码'),
    pr2Comment(10, 'guoqiangqi', '请协助处理余下修改。', { replyTo: 9 }),
  ].reverse())
  t.mock.timers.tick(16_000)
  const after = (await f.service.getMyWorkStatus(pr2Token)).items[0]!
  assert.equal(after.stage, 'P5')
  assert.equal(after.prReviewFeedback?.findingCount, 1)
  assert.deepEqual(after.prReviewFeedback, before.prReviewFeedback)
  const updated = await f.service.getRoleNotifications(pr2Token)
  assert.equal(updated.urgentPopupCount, 0)
  assert.equal(updated.unreadDotCount, 0)
  assert.equal(f.host.listCollaborationSignals!()[0]!.latestReviewOrRemediationAt, formal.at)
})

test('the model classifies feedback addressed to the author, while approval comes from a published review', async () => {
  const modelReading = async (input: { readonly text: string }) => {
    if (/评审通过|同意合入/.test(input.text) && !/需要修改|必须修复|空指针|REQUEST_CHANGES/.test(input.text)) return { review: true, verdict: 'approved' as const }
    if (/仅供参考/.test(input.text)) return { review: true, verdict: 'commented' as const }
    if (/需要修改|必须修复|空指针缺陷|REQUEST_CHANGES\s*[:：]/.test(input.text)) return { review: true, verdict: 'changes_requested' as const }
    return { review: false }
  }
  for (const [label, text] of [
    ['prose finding', '@compass-contributor-test 无安全风险，但存在空指针缺陷，需要修改。'],
    ['inline note', 'src/a.ts:12\n@compass-contributor-test 边界检查缺失，必须修复。'],
    ['verdict line', '@compass-contributor-test\nREQUEST_CHANGES：请修改空指针缺陷。'],
  ] as const) {
    const f = await pr2Fixture([pr2Comment(1, 'guoqiangqi', text)], {}, modelReading)
    const status = (await f.service.getMyWorkStatus(pr2Token)).items[0]!
    assert.equal(status.prReviewFeedback?.verdict, 'changes_requested', label)
    assert.equal(status.stage, 'P6', label)
    assert.deepEqual(status.prReviewFeedback?.reviewers, ['guoqiangqi'], label)
    assert.equal(f.host.listCollaborationSignals!()[0]!.latestReviewOrRemediationAt, pr2Comment(1, '', '').at, label)
    const feed = await f.service.getRoleNotifications(pr2Token)
    const notice = feed.items.find(n => n.category === 'pr_review_feedback')
    assert.equal(notice?.deliveryLevel, 'urgent_popup', label)
    assert.equal(notice?.audienceReason, '需处理评审意见', label)
    assert.match(notice?.title ?? '', /需处理/, label)
    assert.match(status.statusSummary, /待你修改处理/, label)
    if (label === 'inline note') {
      assert.equal(status.prReviewFeedback?.findings[0]?.path, 'src/a.ts')
      assert.equal(status.prReviewFeedback?.findings[0]?.line, 12)
    }
  }
  const reply = await pr2Fixture([
    pr2Comment(1, 'sunmao666', '@guoqiangqi 收到。'),
    pr2Comment(2, 'another-maintainer', '@compass-contributor-test REQUEST_CHANGES：请修改这个问题。', { replyTo: 1 }),
  ], {}, modelReading)
  const replied = (await reply.service.getMyWorkStatus(pr2Token)).items[0]!
  assert.equal(replied.prReviewFeedback?.verdict, 'changes_requested')
  assert.equal(replied.stage, 'P6')
  assert.deepEqual(replied.prReviewFeedback?.reviewers, ['another-maintainer'])
  const head = 'abcdef1234567890abcd'
  const approved = await pr2Fixture([
    pr2Comment(1, 'guoqiangqi', '@sunmao666\n评审通过，同意合入。', { commitId: head, reviewState: 'APPROVED' }),
  ], { stage: 'P1', labels: ['pr-check-passed'] }, modelReading)
  approved.forge.seedItem(2, true, {
    number: 2, title: '回归事项', body: '', state: 'open', user: { login: pr2Author },
    labels: [{ name: 'pr-check-passed' }], assignees: [], updatedAt: '2026-12-11T02:00:00Z',
    head: { sha: head }, pullRequest: true,
  })
  const passed = (await approved.service.getMyWorkStatus(pr2Token)).items[0]!
  assert.equal(passed.prReviewFeedback?.verdict, 'approved')
  assert.equal(passed.prReviewFeedback?.currentHeadReviewed, true)
  assert.equal(passed.stage, 'P5')
  assert.match(passed.statusSummary, /知会/)
  const informedFeed = await approved.service.getRoleNotifications(pr2Token)
  const informed = informedFeed.items.find(n => n.category === 'pr_review_feedback')
  assert.equal(informed?.deliveryLevel, 'unread_dot')
  assert.equal(informed?.audienceReason, '评审知会')
  assert.match(informed?.title ?? '', /评审知会/)
  const aside = await pr2Fixture([pr2Comment(1, 'guoqiangqi', '@sunmao666 谢谢，先这样。')], {}, modelReading)
  assert.equal((await aside.service.getMyWorkStatus(pr2Token)).items[0]!.prReviewFeedback, undefined)
  const noted = await pr2Fixture([pr2Comment(1, 'guoqiangqi', '这段实现仅供参考，不要求改代码。')], {}, modelReading)
  const notedStatus = (await noted.service.getMyWorkStatus(pr2Token)).items[0]!
  assert.equal(notedStatus.prReviewFeedback?.verdict, 'commented')
  assert.match(notedStatus.statusSummary, /知会/)
  const followed = await pr2Fixture([
    pr2Comment(1, 'sunmao666', '<!-- dsh-superagent-review:pr=1 -->\n### PR 代码评审\n本次未发现必须修改的问题。'),
    pr2Comment(2, 'guoqiangqi', '[@sunmao666](https://gitcode.com/sunmao666) 合入'),
    pr2Comment(3, 'guoqiangqi', '@sunmao666 存在空指针缺陷，需要修改。'),
  ], { author: 'sunmao666' }, modelReading)
  const followedFeedback = (await followed.host.getContributorStatuses('sunmao666'))[0]!.prReviewFeedback
  assert.equal(followedFeedback?.verdict, 'changes_requested')
  assert.ok(followedFeedback?.reviewers.includes('guoqiangqi'))
  assert.doesNotMatch(JSON.stringify(followedFeedback), /合入/)
})

for (const mention of ['**@sunmao666**', '[@sunmao666](https://gitcode.com/sunmao666)', '请问@sunmao666']) {
  test(`F1: ${mention} side discussion cannot revive an acknowledged review`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-15T03:00:00Z') })
    const formal = pr2Comment(1, 'sunmao666', '<!-- dsh-superagent-review:pr=2 -->\nREQUEST_CHANGES：请修改空指针缺陷。')
    const f = await pr2Fixture([formal])
    const before = structuredClone((await f.service.getMyWorkStatus(pr2Token)).items[0]!.prReviewFeedback!)
    const initialFeed = await f.service.getRoleNotifications(pr2Token)
    const notice = initialFeed.items.find(n => n.category === 'pr_review_feedback')!
    await f.service.ackRoleNotifications(pr2Token, initialFeed.items.map(n => n.notificationId))
    f.setComments([formal, pr2Comment(2, 'guoqiangqi', `${mention} REQUEST_CHANGES 的评审结论为何要求修改？`)])
    const reads = f.reads()
    t.mock.timers.tick(16_000)
    const after = (await f.service.getMyWorkStatus(pr2Token)).items[0]!.prReviewFeedback!
    assert.ok(f.reads() > reads)
    assert.deepEqual(after, before, 'findings, summary, fingerprint and finding timestamps remain identical')
    const feed = await f.service.getRoleNotifications(pr2Token)
    assert.deepEqual(feed.items.filter(n => n.category !== 'submission_received'), [notice], 'notification ID and timestamp remain identical')
    assert.equal(feed.urgentPopupCount, 0)
    assert.equal(feed.unreadDotCount, 0)
    assert.equal(f.host.listCollaborationSignals!()[0]!.latestReviewOrRemediationAt, formal.at)
  })
}

test('F1: shared mention parsing accepts Markdown/CJK author mentions but excludes email and ASCII prefixes', async () => {
  for (const mention of [`**@${pr2Author}**`, `[@${pr2Author}](https://gitcode.com/${pr2Author})`, `请问@${pr2Author}`]) {
    const f = await pr2Fixture([pr2Comment(1, 'guoqiangqi', `${mention} 请确认。`)])
    const feed = await f.service.getRoleNotifications(pr2Token)
    assert.equal(feed.items.find(n => n.category === 'direct_mention_reply')?.deliveryLevel, 'urgent_popup', mention)
  }
  for (const prefix of ['user', '123', '_user', 'foo.bar', 'foo+bar']) {
    const text = `${prefix}@sunmao666.com ${prefix}@${pr2Author}.com：需要修改空指针缺陷。`
    const f = await pr2Fixture([pr2Comment(1, 'guoqiangqi', text)])
    const feed = await f.service.getRoleNotifications(pr2Token)
    assert.equal(feed.items.find(n => n.category === 'pr_review_feedback')?.deliveryLevel, 'urgent_popup', 'email must not turn independent human feedback into side discussion')
    assert.ok(!feed.items.some(n => n.category === 'direct_mention_reply'), prefix)
    assert.deepEqual(f.host.listCollaborationSignals!()[0]!.directMentions ?? [], [])
  }
})

for (const marker of ['issue-check', 'pr-check', 'issue-verify']) {
  test(`F2: formal ${marker} receipt survives only in collaboration signals and enables author-response rereview`, async () => {
    for (const kind of ['pr', 'issue'] as const) {
      const receipt = pr2Comment(1, 'sunmao666', `<!-- dsh-superagent-${marker} -->\n@${pr2Author} 请补充复现信息，检查未通过。`)
      const f = await pr2Fixture([receipt, pr2Comment(2, pr2Author, '已补齐复现资料，等待复核。')], { kind })
      const status = (await f.service.getMyWorkStatus(pr2Token)).items[0]!
      assert.equal(status.prReviewFeedback, undefined, `${kind}: receipt is not a PR review`)
      const signals = f.host.listCollaborationSignals!()[0]!
      assert.equal(signals.latestReviewOrRemediationAt, receipt.at)
      assert.equal(signals.latestAuthorActivityAt, pr2Comment(2, '', '').at)
      assert.deepEqual(signals.directMentions ?? [], [], 'automated receipt does not create a direct mention notification')
      const maintainerService = new CommunityMcpGatewayService({ host: f.host, auth: new GitcodeIdentityResolver({ repository: f.host.repository, allowDemoPersonas: true }) })
      const feed = await maintainerService.getRoleNotifications('demo-pat-east_yang')
      assert.ok(feed.items.some(n => n.category === 'author_updated_ready_for_rereview' && n.targetNumber === 2 && n.targetKind === kind), kind)
    }
    const ordinary = await pr2Fixture([pr2Comment(1, 'sunmao666', '请补充复现信息，检查未通过。'), pr2Comment(2, pr2Author, '已补齐复现资料。')])
    await ordinary.service.getMyWorkStatus(pr2Token)
    assert.equal(ordinary.host.listCollaborationSignals!()[0]!.latestReviewOrRemediationAt, undefined, 'unmarked bot reply stays excluded')
  })
}

test('F3: human explicitly mentioning the author can re-enter a bot side thread; unaddressed follow-up stays excluded', async () => {
  for (const targetAuthor of [false, true]) {
    const f = await pr2Fixture([
      pr2Comment(1, 'sunmao666', '@guoqiangqi 收到，问题稍后解释。'),
      pr2Comment(2, 'guoqiangqi', `${targetAuthor ? '@compass-contributor-test ' : ''}请修改空指针缺陷`, { replyTo: 1 }),
    ])
    const feed = await f.service.getRoleNotifications(pr2Token)
    if (targetAuthor) {
      const status = (await f.service.getMyWorkStatus(pr2Token)).items[0]!
      assert.equal(status.prReviewFeedback?.verdict, 'changes_requested')
      assert.equal(status.prReviewFeedback?.findingCount, 1)
      for (const category of ['pr_review_feedback', 'direct_mention_reply']) assert.equal(feed.items.find(n => n.category === category)?.deliveryLevel, 'urgent_popup')
    } else {
      assert.deepEqual(feed.items.filter(n => n.category !== 'submission_received'), [])
      assert.equal(feed.urgentPopupCount, 0)
      assert.equal(f.host.listCollaborationSignals!()[0]!.latestReviewOrRemediationAt, undefined)
    }
  }
})

for (const name of ['Architecture', 'Project Boundary Reviewer']) {
  test(`H1: bot inline ${name} review survives and content edits refresh its fingerprint`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-15T03:00:00Z') })
    const summary = pr2Comment(1, 'sunmao666', '<!-- dsh-superagent-review:pr=2 -->\n### PR 代码评审\n评审完成。')
    const inline = pr2Comment(2, 'sunmao666', `src/a.ts:1\n**${name}**\n\n存在模块依赖风险，需要修改。`)
    const f = await pr2Fixture([summary, inline])
    const before = (await f.service.getMyWorkStatus(pr2Token)).items[0]!.prReviewFeedback!
    assert.equal(before.verdict, 'changes_requested')
    assert.equal(before.findingCount, 2)
    assert.equal(before.findings[0]!.path, 'src/a.ts')
    assert.equal(before.findings[0]!.line, 1)
    assert.match(before.findings[0]!.excerpt, /存在模块依赖风险/)
    f.setComments([summary, { ...inline, text: inline.text + '\n还存在循环依赖。' }])
    t.mock.timers.tick(16_000)
    assert.notEqual((await f.service.getMyWorkStatus(pr2Token)).items[0]!.prReviewFeedback!.revisionFingerprint, before.revisionFingerprint)
    const standalone = await pr2Fixture([inline])
    assert.equal((await standalone.service.getMyWorkStatus(pr2Token)).items[0]!.prReviewFeedback?.findingCount, 1)
    if (name !== 'Architecture') {
      for (const text of [`**${name}**\n@guoqiangqi 需要修改这个问题。`, `src/a.ts\n**${name}**\n需要修改这个问题。`]) {
        const ordinary = await pr2Fixture([pr2Comment(1, 'sunmao666', text)])
        assert.equal((await ordinary.service.getMyWorkStatus(pr2Token)).items[0]!.prReviewFeedback, undefined, 'custom bold prose without file:line is not a bot review')
      }
    }
  })
}

test('H2: appeal outcomes are factual even when the resolution note contains instructions', async () => {
  for (const [outcome, note] of [['approved', undefined], ['upheld', undefined], ['approved', '请修改复现步骤后重新提交。'], ['upheld', '请修改复现步骤后重新提交。']] as const) {
    const now = new Date().toISOString()
    const f = await pr2Fixture([])
    const appeal = { appealId: 'appeal-2', repository: f.host.repository, kind: 'pr' as const, number: 2,
      appealType: 'check_recheck' as const, authorLogin: pr2Author, reason: '复议依据', status: 'resolved' as const,
      createdAt: now, resolvedAt: now, resolvedBy: 'guoqiangqi', resolutionOutcome: outcome, resolutionNote: note }
    const host = { ...f.host, listAppeals: (status?: string) => status === 'resolved' ? [appeal] : [] }
    const service = new CommunityMcpGatewayService({ host, auth: new GitcodeIdentityResolver({ repository: host.repository, verifyPatWithApi: async () => ({ login: pr2Author }) }) })
    const n = (await service.getRoleNotifications(pr2Token)).items.find(n => n.category === 'appeal_resolved')!
    assert.ok(n)
    assert.match(`${n.title} ${n.summary}`, outcome === 'approved' ? /通过.*放行/ : /维持原判/)
    assert.doesNotMatch(`${n.title} ${n.summary}`, /请|重新提交|详情|查阅/)
    assert.equal(n.actionIntent, outcome === 'approved' ? 'fyi' : 'modify')
    if (outcome === 'approved') assert.equal(n.recommendedAction, undefined)
    else assert.ok(n.recommendedAction)
  }
})

test('F4: pure live/label conflicts expose repository-specific repair action through contributor service and retain notification contract', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-15T03:00:00Z') })
  for (const source of ['live', 'label'] as const) {
    const f = await pr2Fixture([], { labels: source === 'label' ? ['merge-conflict'] : [] })
    const compiled = f.host.hub.currentPolicy()
    f.setCompiled({ ...compiled, snapshot: { ...compiled.snapshot, targetBranch: 'release/next' } })
    const load = f.forge.load.bind(f.forge)
    let open = true
    f.forge.load = async (...args) => ({ ...await load(...args), state: open ? 'open' : 'closed', ...(source === 'live' ? { mergeable: false } : {}) })
    const status = (await f.service.getMyWorkStatus(pr2Token)).items[0]!
    assert.equal(status.prReviewFeedback, undefined)
    assert.equal(status.ciDiagnosis, undefined)
    assert.equal(status.mergeConflict, true)
    assert.match(status.statusSummary, /合并冲突/)
    assert.match(status.nextContributorAction, /同步 release\/next 分支、解决合并冲突并验证后推送/)
    assert.doesNotMatch(status.nextContributorAction, /无需额外操作/)
    assert.equal(status.mergeConflictAction?.targetBranch, 'release/next')
    const command = status.mergeConflictAction!.localCodingAgentCommand
    assert.ok(command.includes(`repository=${f.host.repository} PR #2`))
    assert.match(command, /git fetch origin && git rebase origin\/release\/next/)
    const notice = (await f.service.getRoleNotifications(pr2Token)).items.find(n => n.category === 'pr_merge_conflict')!
    assert.equal(notice.localCodingAgentCommand, command, 'notification compatibility and todo handoff share the command')
    assert.doesNotMatch(`${notice.title} ${notice.summary}`, /请|rebase|推送/)
    open = false
    t.mock.timers.tick(16_000)
    const closed = (await f.service.getMyWorkStatus(pr2Token)).items[0]!
    assert.equal(closed.mergeConflict, undefined)
    assert.equal(closed.mergeConflictAction, undefined)
  }
})
