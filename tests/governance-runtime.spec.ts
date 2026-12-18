import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HEAD, BASE, CANDIDATE, FINAL, mockCi, readCommit } from './ci-fixture.ts'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CorpusStore } from '../src/analysis/corpus.ts'
import { CommunityDispatch } from '../src/app/community-dispatch.ts'
import { GovernanceSlotAdapters, mergeWithGovernance } from '../src/app/governance-slot-adapters.ts'
import type { PolicyEngineBridge } from '../src/app/policy-engine-bridge.ts'
import { SqlitePolicyStateStore } from '../src/app/policy-state-store.ts'
import { WorkflowDispatch } from '../src/app/workflow-dispatch.ts'
import { GithubForge } from '../src/hosting/github-forge.ts'
import { ForgeRegistry, type Forge, type ForgeItem } from '../src/hosting/forge.ts'
import { SettingsSchema } from '../src/policy.ts'

const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })

function setup() {
  const db = new DatabaseSync(':memory:')
  const corpus = new CorpusStore(':memory:')
  cleanup.push(() => db.close(), () => corpus.close())
  const stateStore = new SqlitePolicyStateStore(db)
  const slotAdapters = new GovernanceSlotAdapters(stateStore, {
    npuShaHardwareReceiptGate: true, externalCiNpuOrchestrator: true, externalProfilePlugins: true,
    sandboxReproExecution: true, assistedFixAutoClaim: true, retroactiveSpecRecheckDispatch: true,
  })
  const item: ForgeItem = {
    number: 42, title: 'fix: regression in the reduction kernel',
    body: 'Issue details with full reproduction instructions and expected results',
    user: { login: 'author' }, state: 'open', labels: [], assignees: [],
    head: { sha: HEAD }, baseRef: 'release/23', baseSha: BASE, mergeCommitSha: CANDIDATE,
  }
  const compiled = {
    snapshot: { snapshotId: 'snapshot', domains: { orchestration: 'hash', verification: 'ver1' }, targetBranch: 'main', baselineCommitSha: 'baseline' },
    business: { workflow: { requireCiForMerge: true } },
    verification: {
      docOnlyExemptGlobs: ['docs/**'],
      rules: [{ targetBranches: ['release/*'], paths: ['kernels/**'], requiredHardwareLabels: ['NPU-A2'], requiredCiJobs: ['smoke'] }],
    },
  }
  const settings = SettingsSchema.parse({
    guard: { enabled: true, trustRoster: 'none' },
    ciDoctor: { enabled: true, maxReruns: 5, autoRerunFlaky: true },
    stale: { enabled: false }, prCheck: { enabled: true }, issueCheck: { enabled: false },
  })
  const policy = {
    slotAdapters, stateStore,
    getFeatureFlags: () => slotAdapters.getFeatureFlags(),
    getCompiled: () => compiled,
    listDrafts: () => [],
    checkMergeReadiness: vi.fn(() => undefined),
    acquireWriteLease: vi.fn(() => ({ leaseId: 'attempt' })),
    revokeWriteLease: vi.fn(),
    serviceRules: () => ({ ingress: {} }),
    businessRules: () => settings,
    decide: () => ({ allowed: true }),
    appendVerificationEvidence: vi.fn(),
    resolveActorRole: () => undefined,
    latestEgressForRelay: () => undefined,
    evaluateExternalMaintainerTriage: vi.fn(async () => ({ recommendedAssignees: ['outsider'] })),
    confineSandboxCommand: vi.fn(async () => ({ enforcement: 'partial', argv: ['sh', '-c', 'exit 0'] })),
    evaluateExternalContributorTrust: vi.fn(async () => ({ decision: 'intercept', summary: 'private risk score' })),
  } as unknown as PolicyEngineBridge
  const forge = {
    source: 'github', hostLabel: 'GitHub', repository: 'acme/repo', login: 'bot',
    load: vi.fn(async () => item),
    changedPaths: vi.fn(async () => ['kernels/fast/reduce.cpp']),
    checkStatus: vi.fn(async () => ({ state: 'success' })),
    readCommit, merge: vi.fn(async () => ({ merged: true, sha: FINAL })), comments: vi.fn(async () => []),
    setLabels: vi.fn(async () => {}), comment: vi.fn(async () => {}), addAssignee: vi.fn(async () => {}),
    maintainers: vi.fn(async () => '- repository-owner'), readFile: vi.fn(async () => undefined),
    rerunFailedChecks: vi.fn(async () => true),
  } as unknown as Forge
  const tell = vi.fn()
  const dispatch = new CommunityDispatch(
    { get: () => undefined } as never, () => ({} as never), corpus, () => settings,
    new AbortController().signal, vi.fn(), tell, new ForgeRegistry({ github: () => forge }),
    undefined, undefined, undefined, undefined, policy,
  )
  const { respond: pass } = mockCi()
  const merge = () => mergeWithGovernance(forge, policy, item.number, 'maintainer', HEAD)
  return { dispatch, settings, corpus, policy, stateStore, slotAdapters, forge, compiled, item, tell, pass, merge }
}

describe('Governance adapters on live dispatch paths', () => {
  it('binds the latest passing receipt to the host, PR, exact SHA, required jobs and hardware on the actual target branch', async () => {
    const { pass, merge, forge, policy } = setup()
    pass({ headSha: '1'.repeat(40) })
    expect((await merge()).merged).toBe(false)
    pass({ planId: '2'.repeat(64) })
    expect((await merge()).merged).toBe(false)
    pass({ hardware: [{ label: 'NPU-B1', device: 'test-device', passed: true, passedJobs: ['smoke'] }] })
    expect((await merge()).merged).toBe(false)
    pass({ passedJobs: [] })
    expect((await merge()).merged).toBe(false)
    pass()
    pass({ passed: false })
    expect((await merge()).merged).toBe(false)
    expect(policy.acquireWriteLease).not.toHaveBeenCalled()
    pass()
    expect((await merge()).merged).toBe(true)
    expect(policy.acquireWriteLease).toHaveBeenCalledWith(expect.objectContaining({
      targetRef: 'refs/heads/release/23', expectedParentSha: BASE, holderActor: 'maintainer',
    }))
    expect(forge.merge).toHaveBeenCalledExactlyOnceWith(42, HEAD)
    expect(policy.revokeWriteLease).toHaveBeenCalledWith('attempt')
  })

  it('fails closed on missing paths, uncertain CI and changed heads, and releases the lease on platform failures', async () => {
    const { pass, merge, forge, policy, item } = setup()
    vi.mocked(forge.changedPaths).mockRejectedValue(new Error('offline'))
    expect((await merge()).merged).toBe(false)
    pass()
    vi.mocked(forge.checkStatus!).mockResolvedValueOnce({ state: 'unknown' })
    expect((await merge()).merged).toBe(false)
    vi.mocked(forge.load).mockResolvedValueOnce({ ...item, baseSha: undefined })
    expect((await merge()).merged).toBe(false)
    vi.mocked(forge.load).mockResolvedValueOnce({ ...item, head: { sha: 'new' } })
    expect((await merge()).merged).toBe(false)
    vi.mocked(policy.checkMergeReadiness).mockReturnValueOnce('Precheck failed')
    expect((await merge()).merged).toBe(false)
    expect(forge.merge).not.toHaveBeenCalled()
    vi.mocked(forge.merge).mockRejectedValueOnce(new Error('offline'))
    await expect(merge()).rejects.toThrow('offline')
    expect(policy.revokeWriteLease).toHaveBeenCalledExactlyOnceWith('attempt')
  })

  it('records internal delivery feedback on all approved merge paths only after a positive host result', async () => {
    const { pass, merge, forge, stateStore, slotAdapters, policy } = setup()
    slotAdapters.updateFeatureFlags({ deliveryClosureAssetFeedback: true })
    pass()
    vi.mocked(forge.merge).mockResolvedValueOnce({ unreadable: true })
    await merge()
    expect(stateStore.listAuditReceipts()).toHaveLength(0)
    const result = await mergeWithGovernance(forge, policy, 42, 'maintainer', HEAD, true, [13])
    expect(result.linkedIssueNotices?.[0]?.summary).toContain('最终合入代码树与 NPU 真机必测通过版本一致')
    expect(stateStore.listAuditReceipts(forge.repository)).toMatchObject([{
      kind: 'delivery_profile_feedback', source: 'github', headSha: HEAD, prNumber: 42,
      profileFeedbackDelta: { outcome: 'merged', authorLogin: 'author', reviewerLogins: ['maintainer'] },
    }])
  })

  it('keeps external trust redlines private and advisory, scoped to the actual submission', async () => {
    const { policy, stateStore, forge, dispatch, item } = setup()
    const decision = await dispatch.guardItem(42, true, forge.source, item)
    expect(policy.evaluateExternalContributorTrust).toHaveBeenCalledWith(expect.objectContaining({
      repository: forge.repository, platform: forge.source, number: item.number, authorLogin: item.user.login,
    }))
    expect(decision.blocked).toBe(false)
    const shadows = stateStore.listShadows(forge.repository)
    expect(shadows[0]?.trace.reasonCode).toBe('PROFILE_SHADOW_DISAGREE')
    expect(JSON.stringify(shadows)).not.toContain('private risk score')
    expect(forge.setLabels).not.toHaveBeenCalled()
    expect(forge.comment).not.toHaveBeenCalled()
  })

  it('lets humans claim simple tasks before triage while urgent issues go to OWNERS despite outside recommendations', async () => {
    const { policy, forge, item, settings, stateStore } = setup()
    const workflow = new WorkflowDispatch(
      () => ({} as never), {
        get: vi.fn(), set: vi.fn(), tickets: { open: () => [] },
      } as never, () => settings, {} as never, () => 'bot', vi.fn(),
      undefined, undefined, undefined, undefined, new ForgeRegistry({ github: () => forge }), undefined, undefined, policy,
    )
    item.labels.push({ name: 'good first issue' })
    item.updatedAt = new Date().toISOString()
    await workflow.triageIssue(42)
    expect(forge.addAssignee).not.toHaveBeenCalled()
    item.labels.push({ name: 'P0' })
    await workflow.triageIssue(42)
    expect(policy.evaluateExternalMaintainerTriage).toHaveBeenCalledWith(expect.objectContaining({
      number: 42, platform: 'github', candidateOwners: ['repository-owner'],
    }))
    expect(forge.addAssignee).toHaveBeenCalledExactlyOnceWith(42, 'repository-owner', false)
    expect(stateStore.listShadows(forge.repository)[0]?.trace.reasonCode).toBe('PROFILE_SHADOW_DISAGREE')
  })

  it.each(['shadow', undefined] as const)('keeps the OWNERS pool when profile advice narrows it (egress %s)', async egressMode => {
    const { policy, forge, item, settings, stateStore } = setup()
    vi.mocked(forge.maintainers).mockResolvedValue('- repository-owner\n- backup-owner')
    vi.mocked(policy.evaluateExternalMaintainerTriage).mockResolvedValue({
      egressMode, recommendedAssignees: ['backup-owner'], evaluationSha256: 'a'.repeat(64),
    } as never)
    item.labels.push({ name: 'P0' })
    const workflow = new WorkflowDispatch(
      () => ({} as never), {
        get: vi.fn(), set: vi.fn(), tickets: { open: () => [] },
      } as never, () => settings, {} as never, () => 'bot', vi.fn(),
      undefined, undefined, undefined, undefined, new ForgeRegistry({ github: () => forge }), undefined, undefined, policy,
    )
    await workflow.triageIssue(42)
    expect(policy.evaluateExternalMaintainerTriage).toHaveBeenCalledWith(expect.objectContaining({
      candidateOwners: ['repository-owner', 'backup-owner'],
    }))
    expect(vi.mocked(forge.addAssignee).mock.calls).toEqual([
      [42, 'repository-owner', false], [42, 'backup-owner', false],
    ])
    expect(stateStore.listShadows(forge.repository)[0]?.trace.reasonCode).toBe('PROFILE_SHADOW_DISAGREE')
  })

  it('rejects partial GitHub API results, truncated pages and skipped-only jobs', async () => {
    const { item } = setup()
    const runs = { total_count: 1, check_runs: [{ name: 'unit', status: 'completed', conclusion: 'success' }] }
    let offline = true
    const github = new GithubForge(() => ({
      api: async (_schema: unknown, path: string) => {
        if (path.startsWith('pulls/')) return item
        if (path.includes('check-runs')) return runs
        if (offline) throw new Error('offline')
        return { state: 'pending', statuses: [] }
      },
    } as never))
    expect((await github.checkStatus(42)).state).toBe('unknown')
    offline = false
    runs.total_count = 101
    expect((await github.checkStatus(42)).state).toBe('unknown')
    runs.total_count = 1
    runs.check_runs[0]!.conclusion = 'skipped'
    expect((await github.checkStatus(42)).state).toBe('unknown')
    runs.check_runs[0]!.conclusion = 'success'
    expect((await github.checkStatus(42)).state).toBe('success')
  })

  it('skips disabled, non-defect, incomplete and unwrapped runners, even if they report full', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-input-'))
    vi.stubEnv('COMMUNITY_SANDBOX_INPUT_ROOT', root)
    cleanup.push(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) })
    const staged = join(root, 'github/acme/repo/42')
    mkdirSync(staged, { recursive: true })
    writeFileSync(join(staged, 'input'), 'fixture')
    const { dispatch, settings, policy, stateStore, slotAdapters, forge, item } = setup()
    Object.assign(settings.autoResponder, {
      enabled: false, verifyValidity: true, sandboxVerify: true, sandboxCommand: 'exit 0', scanDocs: false,
    })
    slotAdapters.updateFeatureFlags({ sandboxReproExecution: false })
    await dispatch.autoRespondIssue(item.number, forge.source, item)
    slotAdapters.updateFeatureFlags({ sandboxReproExecution: true })
    await dispatch.autoRespondIssue(item.number, forge.source, { ...item, labels: [{ name: 'kind/question' }] })
    expect(policy.confineSandboxCommand).not.toHaveBeenCalled()
    await dispatch.autoRespondIssue(item.number, forge.source, item)
    expect(policy.confineSandboxCommand).toHaveBeenCalledTimes(1)
    expect(stateStore.listVerificationEvidence()).toHaveLength(0)
    vi.mocked(policy.confineSandboxCommand).mockResolvedValueOnce({
      enforcement: 'full', argv: ['/bin/sh', '-c', 'exit 0'], denialSignatures: [], runnerFailureRules: [],
    })
    await dispatch.autoRespondIssue(item.number, forge.source, item)
    expect(policy.confineSandboxCommand).toHaveBeenCalledTimes(2)
    expect(stateStore.listVerificationEvidence()).toHaveLength(0)
  })

  it('does not turn an absent runner into sandbox evidence', async () => {
    const { slotAdapters, stateStore, forge } = setup()
    expect(await slotAdapters.runSandboxReproduction({ repoKey: forge.repository, issueNumber: 42 })).toMatchObject({ skipped: true })
    expect(stateStore.listVerificationEvidence()).toHaveLength(0)
  })

  it('waits for the claim window independent of stale cleanup and rechecks live labels and ownership exactly once', async () => {
    const { dispatch, corpus, forge, item, tell } = setup()
    item.updatedAt = '2026-12-03T00:00:00Z'
    item.labels = [{ name: 'good first issue' }]
    corpus.upsert(forge.source, forge.repository, [{
      ...item, pull: false, state: 'open', body: item.body!, author: item.user.login, labels: ['good first issue'], assignees: [],
    }])
    dispatch.onClaimWindowElapsed = vi.fn(async () => {})
    const now = Date.parse(item.updatedAt)
    await dispatch.sweepStale(now + 3_600_000)
    item.assignees = [{ login: 'human' }]
    await dispatch.sweepStale(now + 200_000_000)
    item.assignees = []
    item.labels.push({ name: 'priority/P1' })
    await dispatch.sweepStale(now + 200_000_000)
    expect(dispatch.onClaimWindowElapsed).not.toHaveBeenCalled()
    item.labels.pop()
    await dispatch.sweepStale(now + 200_000_000)
    await dispatch.sweepStale(now + 210_000_000)
    expect(dispatch.onClaimWindowElapsed).toHaveBeenCalledExactlyOnceWith(42, 'github')
    expect(tell).toHaveBeenCalledTimes(1)
    expect(forge.setLabels).not.toHaveBeenCalled()
  })

  it('never treats a missing forge, closed PR or failed fetch as a passed precheck', async () => {
    const { dispatch, item, forge } = setup()
    const hold = { blocked: true, passed: false }
    expect(await dispatch.checkPull(item.number, 'gitcode')).toMatchObject(hold)
    expect(await dispatch.checkPull(item.number, forge.source, { ...item, state: 'closed' })).toMatchObject(hold)
    vi.mocked(forge.load).mockRejectedValueOnce(new Error('unavailable'))
    expect(await dispatch.checkPull(item.number, forge.source)).toMatchObject(hold)
    expect(forge.setLabels).not.toHaveBeenCalled()
  })

  it('replans only after passing prechecks and on a policy update or forced recheck', async () => {
    const { dispatch, stateStore, forge, item, compiled } = setup()
    await dispatch.checkPull(item.number, forge.source, { ...item, body: '' })
    const plans = () => stateStore.listVerificationEvidence().filter(row => row.pluginId === 'ci-orchestrator-adapter')
    expect(plans()).toHaveLength(0)
    await dispatch.checkPull(item.number, forge.source, item)
    await dispatch.checkPull(item.number, forge.source, item)
    expect(plans()).toHaveLength(1)
    expect(plans()[0]).toMatchObject({ commitSha: HEAD, payload: { requiredHardwareLabels: ['NPU-A2'] } })
    compiled.snapshot.domains.verification = 'ver2'
    await dispatch.checkPull(item.number, forge.source, item)
    await dispatch.checkPull(item.number, forge.source, item, true)
    expect(plans()).toHaveLength(3)
  })

  it('serializes concurrent failures and caps silent retries at two per head', async () => {
    const { dispatch, forge, tell } = setup()
    await Promise.all([1, 2, 3, 4].map(n => dispatch.diagnoseCi(42, '503 Service Unavailable ETIMEDOUT ' + n)))
    expect(forge.rerunFailedChecks).toHaveBeenCalledTimes(2)
    expect(forge.comment).not.toHaveBeenCalled()
    expect(tell).not.toHaveBeenCalled()
  })
})
