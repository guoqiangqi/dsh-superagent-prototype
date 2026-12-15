import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { CompiledPolicy } from '@community-workflows/policy-engine'
import { CorpusStore } from '../src/analysis/corpus.ts'
import { CommunityDispatch } from '../src/app/community-dispatch.ts'
import { GovernanceSlotAdapters, mergeWithGovernance } from '../src/app/governance-slot-adapters.ts'
import type { PolicyEngineBridge } from '../src/app/policy-engine-bridge.ts'
import { SqlitePolicyStateStore } from '../src/app/policy-state-store.ts'
import { buildCiPlan, TrustedCiQueue } from '../src/app/trusted-ci.ts'
import { WorkflowDispatch } from '../src/app/workflow-dispatch.ts'
import { ForgeRegistry, type Forge, type ForgeItem } from '../src/hosting/forge.ts'
import { SettingsSchema } from '../src/policy.ts'
import { HEAD, BASE, CANDIDATE, FINAL, TREE, mockCi, readCommit } from './ci-fixture.ts'

function environment() {
  const runner = mockCi()
  const db = new DatabaseSync(':memory:')
  const corpus = new CorpusStore(':memory:')
  onTestFinished(() => { corpus.close(); db.close() })
  const stateStore = new SqlitePolicyStateStore(db)
  const slotAdapters = new GovernanceSlotAdapters(stateStore, {
    externalCiNpuOrchestrator: true, npuShaHardwareReceiptGate: true, deliveryClosureAssetFeedback: true,
  })
  const item: ForgeItem = {
    state: 'open', number: 15, user: { login: 'alice' }, title: 'feat: accelerate operator',
    body: 'Fixes #22. Details of the proposed change. Private text', labels: [], assignees: [],
    head: { sha: HEAD }, baseRef: 'main', baseSha: BASE, mergeCommitSha: CANDIDATE,
  }
  const compiled = {
    snapshot: { domains: { verification: 'rules-v1' }, targetBranch: 'main' },
    business: { workflow: { requireCiForMerge: true } },
    verification: { docOnlyExemptGlobs: ['docs/**'], rules: [{
      targetBranches: ['main'], paths: ['ops/**'], requiredCiJobs: ['smoke'], requiredHardwareLabels: ['NPU-A2'],
    }] },
  } as unknown as CompiledPolicy
  const settings = SettingsSchema.parse({ prCheck: { enabled: true } })
  const policy = {
    slotAdapters, stateStore, getFeatureFlags: () => slotAdapters.getFeatureFlags(), getCompiled: () => compiled,
    businessRules: () => settings, checkMergeReadiness: () => undefined, latestEgressForRelay: () => undefined,
    acquireWriteLease: vi.fn(() => ({ leaseId: 'one' })), revokeWriteLease: vi.fn(),
  } as unknown as PolicyEngineBridge
  const forge = {
    source: 'github', hostLabel: 'GitHub', login: 'bot', repository: 'acme/project',
    load: vi.fn(async () => item), changedPaths: vi.fn(async () => ['ops/kernel.ts']),
    checkStatus: async () => ({ state: 'success' }), readCommit: vi.fn(readCommit),
    merge: vi.fn(async () => ({ merged: true, sha: FINAL })), closeIssue: vi.fn(async () => {}),
    comment: vi.fn(async () => {}), comments: vi.fn(async () => []), setLabels: vi.fn(async () => {}),
  } as unknown as Forge
  const registry = new ForgeRegistry({ github: () => forge })
  const dispatch = new CommunityDispatch({ get: () => undefined } as never, () => ({} as never), corpus, () => settings,
    new AbortController().signal, vi.fn(), undefined, registry, undefined, undefined, undefined, undefined, policy)
  const merge = () => mergeWithGovernance(forge, policy, 15, 'owner', HEAD, true, [22])
  return { ...runner, dispatch, item, forge, policy, compiled, stateStore, slotAdapters, merge, settings, registry }
}

it('schedules once across concurrent polls and restarts, imports signed evidence and reconciles the final merge tree', async () => {
  const { dispatch, item, forge, compiled, control, respond, stateStore, merge, slotAdapters } = environment()
  await Promise.all([dispatch.checkPull(15), dispatch.checkPull(15)])
  expect(control.posts).toHaveLength(1)
  const body = JSON.parse(control.posts[0]!)
  expect(body).toMatchObject({ version: 1, source: 'github', repoKey: 'acme/project', prNumber: 15, priority: 'high',
    headSha: HEAD, baseSha: BASE, checkoutSha: CANDIDATE, treeSha: TREE, hardware: [{ label: 'NPU-A2', jobs: ['smoke'] }] })
  expect(control.posts[0]).not.toContain('Private text')
  expect((await merge()).merged).toBe(false)
  expect(forge.merge).not.toHaveBeenCalled()
  respond()
  const plan = (await buildCiPlan(forge, item, compiled, ['ops/kernel.ts']))!
  expect((await new TrustedCiQueue(stateStore).sync(plan, true)).status).toBe('passed')
  expect(control.posts).toHaveLength(1)
  expect((await slotAdapters.trustedCi.sync(plan, false)).status).toBe('passed')
  expect(stateStore.listVerificationEvidence({ subStoreId: 'evidence.npu_hardware_receipt' })).toHaveLength(1)
  const result = await merge()
  expect(result.merged).toBe(true)
  expect(result.linkedIssueNotices?.[0]?.summary).toContain('最终合入代码树与 NPU 真机必测通过版本一致')
  expect(stateStore.listVerificationEvidence()[0]).toMatchObject({ commitSha: FINAL, payload: { testedSha: CANDIDATE, finalTree: TREE, npuVerification: 'passed' } })
})

it('blocks forged signatures, stale responses, mismatched jobs, transport failures and stale attempts without trusting previous success', async () => {
  const { merge, forge, respond, control, policy } = environment()
  respond()
  control.invalid = true
  expect((await merge()).merged).toBe(false)
  control.invalid = false
  respond({ nonce: '12345678-1234-4123-8123-123456789abc' })
  expect((await merge()).merged).toBe(false)
  respond({ treeSha: HEAD })
  expect((await merge()).merged).toBe(false)
  respond({ hardware: [{ label: 'NPU-A2', device: 'test-device', passed: true, passedJobs: ['other'] }] })
  expect((await merge()).merged).toBe(false)
  respond({ passed: false })
  expect((await merge()).merged).toBe(false)
  // Unrelated evidence must not evict the latest signed failure for this plan.
  for (let n = 0; n < 140; n++) policy.stateStore.appendVerificationEvidence({
    repoKey: forge.repository, targetKind: 'pr', targetNumber: 15, commitSha: HEAD,
    slotId: 'pr.ci-orchestrator', subStoreId: 'evidence.npu_hardware_receipt',
    pluginId: 'ci-npu-runner', summary: 'independent observation',
  })
  respond({ attempt: 1 })
  expect((await merge()).merged).toBe(false)
  control.unavailable = true
  expect((await merge()).merged).toBe(false)
  expect(policy.acquireWriteLease).not.toHaveBeenCalled()
  expect(forge.merge).not.toHaveBeenCalled()
})

it('does not report verified delivery or close upstream issues after a final tree mismatch', async () => {
  const { item, forge, policy, respond, registry, settings, stateStore } = environment()
  respond()
  vi.mocked(forge.readCommit!).mockImplementation(async sha => ({
    ...(await readCommit(sha)), treeSha: sha === FINAL ? 'f'.repeat(40) : TREE,
  }))
  const workflow = new WorkflowDispatch(() => ({} as never), { get: vi.fn() } as never, () => settings, {} as never,
    () => 'bot', vi.fn(), undefined, undefined, undefined, undefined, registry, undefined, undefined, policy)
  await (workflow as any).merge(forge, 15, 'owner', item.body, 'event', 'merge', 'alice', item)
  expect(forge.merge).toHaveBeenCalledExactlyOnceWith(15, HEAD)
  expect(forge.closeIssue).not.toHaveBeenCalled()
  expect(forge.comment).toHaveBeenCalledWith(22, expect.stringContaining('尚未核验通过'), false)
  expect(stateStore.listVerificationEvidence()[0]?.payload.npuVerification).toBe('unverified')
})

it('rejects missing candidate metadata and changes during verification before acquiring the lease', async () => {
  const { item, forge, respond, merge, policy } = environment()
  respond()
  vi.mocked(forge.readCommit!).mockResolvedValueOnce({ sha: CANDIDATE, treeSha: TREE, parents: [HEAD, BASE] })
  expect((await merge()).merged).toBe(false)
  expect(policy.acquireWriteLease).not.toHaveBeenCalled()
  vi.mocked(forge.readCommit!).mockResolvedValueOnce(undefined)
  expect((await merge()).merged).toBe(false)
  vi.mocked(forge.load).mockResolvedValueOnce(item).mockResolvedValueOnce({ ...item, baseSha: FINAL })
  expect((await merge()).merged).toBe(false)
  expect(policy.acquireWriteLease).not.toHaveBeenCalled()
})

it('never contacts the service when disabled or exempt, and never submits when the public key is invalid', async () => {
  const { slotAdapters, dispatch, forge, transport } = environment()
  slotAdapters.updateFeatureFlags({ externalCiNpuOrchestrator: false })
  await dispatch.checkPull(15)
  slotAdapters.updateFeatureFlags({ externalCiNpuOrchestrator: true })
  vi.mocked(forge.changedPaths).mockResolvedValueOnce(['docs/readme.md'])
  await dispatch.checkPull(15)
  vi.stubEnv('COMMUNITY_CI_NPU_PUBLIC_KEY', 'invalid')
  await dispatch.checkPull(15)
  expect(transport).not.toHaveBeenCalled()
})
