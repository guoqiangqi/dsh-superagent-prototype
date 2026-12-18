import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { IssueCheckDispatch } from '../src/app/issue-check-dispatch.ts'
import { ReviewDispatch } from '../src/app/review-dispatch.ts'
import { ForgeRegistry, type Forge } from '../src/hosting/forge.ts'
import type { Commands } from '../src/infra/commands.ts'
import type { PipelineEventInput } from '../src/analysis/corpus.ts'
import { ReviewRegistry } from '../src/plugins/review/registry.ts'
import { SettingsSchema } from '../src/policy.ts'
import { KV } from '../src/kv.ts'

function fixture() {
  const ctx = new Context()
  const kv = new Map<string, unknown>()
  const store = { get: <T>(key: string): T | undefined => kv.get(key) as T | undefined, set: (key: string, value: unknown) => { kv.set(key, value) }, keys: () => [] }
  const events: PipelineEventInput[] = []
  const settings = SettingsSchema.parse({ issueCheck: { enabled: true }, review: { ownership: 'owners', requireOwnership: false, agents: [{ id: 'correctness', name: 'Correctness', focus: 'correctness', enabled: true, model: { provider: 'test', model: 'test' } }] } })
  const forge: Forge = {
    source: 'github', hostLabel: 'GitHub', repository: 'org/repo', login: 'bot',
    load: async number => ({ number, title: '[Bug]: failure', body: '## 问题描述\n真实故障', state: 'open', user: { login: 'author' }, labels: [], assignees: [] }),
    comments: async () => [], changedPaths: async () => [], maintainers: async () => '',
    readFile: async () => 'name: Bug\ntitle: "[Bug]: "\nbody:\n  - type: textarea\n    attributes:\n      label: 问题描述\n    validations:\n      required: true',
    listDirectory: async () => [{ name: 'bug.yml', path: '.github/ISSUE_TEMPLATE/bug.yml', type: 'file' }],
    comment: vi.fn(async () => {}), updateComment: async () => {}, addAssignee: async () => {}, setLabels: async () => {},
    closeIssue: async () => {}, closePull: async () => {}, merge: async () => ({ merged: true }),
    loadOpenPull: async number => ({ number, state: 'open', head: 'head1', base: 'main', title: 'PR', body: '', author: 'author' }),
    pullFiles: async () => [{ filename: 'src/a.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }],
    reviewHistory: async () => ({ markers: [], history: '', discussion: [] }), publishReview: vi.fn(async () => 0), prepareReviewWorktree: async () => '/tmp',
  }
  const forges = new ForgeRegistry({ github: () => forge })
  const sink = (event: PipelineEventInput) => { events.push(event) }
  return { ctx, kv, store, events, settings, forge, forges, sink }
}
it('issue-check records passed/blocked once, has no corpus requirement, and ignores skips and publication failures', async () => {
  for (const outcome of ['passed', 'blocked', 'failed', 'skipped', 'no-corpus', 'sink-failed'] as const) {
    const f = fixture()
    if (outcome === 'blocked' || outcome === 'failed') { const load = f.forge.load; f.forge.load = async (...args) => ({ ...await load(...args), body: '' }) }
    if (outcome === 'failed') f.forge.comment = async () => { throw new Error('publication failed') }
    if (outcome === 'skipped') f.settings.issueCheck.enabled = false
    const sink = outcome === 'no-corpus' ? undefined : outcome === 'sink-failed' ? () => { throw Error('corpus unavailable') } : f.sink
    const dispatch = new IssueCheckDispatch(f.ctx, () => ({}) as Commands, f.store, () => f.settings, new AbortController().signal, () => {}, undefined, f.forges, undefined, sink)
    await dispatch.run(7); await dispatch.run(7)
    if (outcome === 'passed' || outcome === 'blocked') {
      expect(f.events).toHaveLength(1)
      expect(f.events[0]).toMatchObject({ plugin: 'issue-check', kind: 'issue', number: 7, outcome, blocked: outcome === 'blocked' })
    } else expect(f.events).toEqual([])
  }
})
for (const [summary, expected] of [['LGTM', 'approved'], ['REQUEST_CHANGES: fix bounds', 'changes_requested'], ['Consider documenting the boundary', 'commented'], ['Not approved; 评审尚未通过', 'commented'], ['尚未评审通过，请等待测试结果。', 'commented'], ['Do not APPROVE this PR yet.', 'commented'], ['LGTM after the missing bounds check is fixed.', 'commented'], ['Changes requested: fix bounds', 'changes_requested'], ['尚未评审通过，但需要修改边界', 'changes_requested']] as const) {
  it(`review records actual ${expected}, including zero inline comments, and does not replay`, async () => {
    const f = fixture()
    const registry = new ReviewRegistry(f.ctx, { when: ['pr_bound'], ownership: 'owners', ownersFile: 'OWNERS', maintainersFile: 'MAINTAINERS', requireOwnership: false }, async () => summary)
    registry.add({ id: 'correctness', name: 'Correctness', focus: 'correctness', enabled: true, model: { provider: 'test', model: 'test' } })
    const schedule = registry.schedule.bind(registry)
    vi.spyOn(registry, 'schedule').mockImplementation((job, signal, plan) => schedule({ ...job, cursor: async agents => agents.map(agent => ({ id: agent.id, text: summary })) }, signal, plan))
    const dispatch = new ReviewDispatch(f.ctx, () => ({}) as Commands, new AbortController().signal, () => {}, () => f.settings, f.store, undefined, undefined, f.forges, undefined, undefined, f.sink)
    dispatch.request(7)
    await vi.waitFor(() => expect(f.events).toHaveLength(1))
    dispatch.request(7)
    await vi.waitFor(() => expect(f.forge.comment).toHaveBeenCalled())
    expect(f.events).toHaveLength(1)
    expect(f.events[0]).toMatchObject({ plugin: 'review', kind: 'pull', number: 7, outcome: expected, blocked: expected === 'changes_requested' })
  })
}
for (const mode of ['already-posted', 'held_draft', 'failed', 'no-corpus', 'sink-failed'] as const) {
  it(`review ${mode} preserves delivery semantics and optional telemetry`, async () => {
    const f = fixture(); let held = false
    const registry = new ReviewRegistry(f.ctx, { when: ['pr_bound'], ownership: 'owners', ownersFile: 'OWNERS', maintainersFile: 'MAINTAINERS', requireOwnership: false }, async () => 'LGTM')
    registry.add({ id: 'correctness', name: 'Correctness', focus: 'correctness', enabled: true, model: { provider: 'test', model: 'test' } })
    const schedule = registry.schedule.bind(registry)
    vi.spyOn(registry, 'schedule').mockImplementation((job, signal, plan) => schedule({ ...job, cursor: async agents => agents.map(agent => ({ id: agent.id, text: 'LGTM' })) }, signal, plan))
    if (mode === 'already-posted') f.forge.reviewHistory = async () => ({ markers: ['<!-- dsh-superagent-review:correctness:head1 -->'], history: '', discussion: [] })
    if (mode === 'held_draft') f.forge.publishReview = async () => { held = true; return 0 }
    if (mode === 'failed') f.forge.publishReview = async () => { throw Error('publish failed') }
    const sink = mode === 'no-corpus' ? undefined : mode === 'sink-failed' ? () => { throw Error('corpus unavailable') } : f.sink
    const dispatch = new ReviewDispatch(f.ctx, () => ({}) as Commands, new AbortController().signal, () => {}, () => f.settings, f.store, undefined, undefined, f.forges, undefined, () => held, sink)
    dispatch.request(7)
    await vi.waitFor(() => expect(f.store.get<{state: string}>(KV.review.status('7'))?.state).toBe(mode === 'failed' ? 'failed' : 'posted'))
    expect(f.events.map(e => e.outcome)).toEqual(mode === 'held_draft' || mode === 'failed' ? [mode] : [])
    if (mode === 'held_draft') { dispatch.request(7); await vi.waitFor(() => expect(f.forge.comment).toHaveBeenCalled()); expect(f.events).toHaveLength(1) }
  })
}

it('runtime recorder distinguishes completed Issue checks held as drafts from review delivery and failed publication', async () => {
  const { recordDispatchEvent } = await import('../src/app/dispatch-event-recorder.ts')
  const events: PipelineEventInput[] = []
  const sink = (event: PipelineEventInput) => { events.push(event) }
  const issue: PipelineEventInput = { source: 'github', repo: 'org/repo', plugin: 'issue-check', kind: 'issue', number: 7, outcome: 'blocked', blocked: true, detail: '缺少复现信息' }
  recordDispatchEvent(issue, sink, { deliveryState: 'pending_review_draft' })
  expect(events[0]).toMatchObject({ outcome: 'blocked', blocked: true })
  expect(events[0]?.detail).toContain('反馈暂存草稿待审发')
  for (const deliveryState of ['shadow_only', 'intercepted'] as const) recordDispatchEvent(issue, sink, { deliveryState })
  expect(events).toHaveLength(1)
  recordDispatchEvent({ ...issue, plugin: 'review', kind: 'pull', outcome: 'approved' }, sink, { deliveryState: 'pending_review_draft' })
  expect(events.at(-1)).toMatchObject({ outcome: 'held_draft', blocked: false })
  recordDispatchEvent({ ...issue, plugin: 'review', kind: 'pull', outcome: 'failed' }, sink, { deliveryState: 'pending_review_draft' })
  expect(events.at(-1)).toMatchObject({ outcome: 'failed', blocked: false })
})

it('F3: successful correctness plus timed-out security records an incomplete round with both pieces of evidence', async () => {
  const f = fixture()
  const security = { id: 'security', name: 'Security', focus: 'security', enabled: true, model: { provider: 'test', model: 'test' } }
  f.settings.review.agents.push(security)
  const registry = new ReviewRegistry(f.ctx, { when: ['pr_bound'], ownership: 'owners', ownersFile: 'OWNERS', maintainersFile: 'MAINTAINERS', requireOwnership: false }, async () => 'LGTM')
  for (const agent of f.settings.review.agents) registry.add(agent)
  const schedule = registry.schedule.bind(registry)
  vi.spyOn(registry, 'schedule').mockImplementation((job, signal, plan) => schedule({ ...job,
    cursor: async () => [{ id: 'correctness', text: 'LGTM' }, { id: 'security', error: 'timeout' }],
  }, signal, plan))
  const dispatch = new ReviewDispatch(f.ctx, () => ({}) as Commands, new AbortController().signal, () => {}, () => f.settings, f.store, undefined, undefined, f.forges, undefined, undefined, f.sink)
  dispatch.request(7)
  await vi.waitFor(() => expect(f.events).toHaveLength(1))
  expect(f.forge.publishReview).toHaveBeenCalledTimes(1)
  expect(f.events[0]).toMatchObject({ outcome: 'failed', blocked: false })
  expect(f.events[0]?.detail).toContain('LGTM')
  expect(f.events[0]?.detail).toContain('security: timeout')
})

it('filters ignored paths before the review cap and supplies strict instructions and checklist', async () => {
  const f = fixture()
  Object.assign(f.settings.review, { strictMode: true, checklist: ['核对边界'], ignoreGlobs: ['generated/**'], maxFiles: 1 })
  f.forge.pullFiles = async () => ['generated/lib/a.ts', 'src/b.ts'].map(filename => ({ filename, status: 'modified' }))
  const registry = new ReviewRegistry(f.ctx, { when: ['pr_bound'], ownership: 'owners', ownersFile: 'OWNERS', maintainersFile: 'MAINTAINERS', requireOwnership: false }, async () => 'LGTM')
  registry.add({ id: 'correctness', name: 'Correctness', focus: 'correctness', enabled: true, model: { provider: 'test', model: 'test' } })
  const scheduled = vi.spyOn(registry, 'schedule').mockResolvedValue([])
  const dispatch = new ReviewDispatch(f.ctx, () => ({}) as Commands, new AbortController().signal, () => {}, () => f.settings, f.store, undefined, undefined, f.forges)
  dispatch.request(7)
  await vi.waitFor(() => expect(scheduled).toHaveBeenCalled())
  const job = scheduled.mock.calls[0]![0]
  expect(job.files.map(file => file.filename)).toEqual(['src/b.ts'])
  expect(job.body).toContain('严格评审')
  expect(job.body).toContain('核对边界')
})
