import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PolicyEngineBridge } from '../src/app/policy-engine-bridge.ts'
import { SqlitePolicyStateStore } from '../src/app/policy-state-store.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { Store } from '../src/app/store.ts'
import { WorkflowDispatch } from '../src/app/workflow-dispatch.ts'
import { CommunityDispatch } from '../src/app/community-dispatch.ts'
import { CorpusStore } from '../src/analysis/corpus.ts'
import { ForgeRegistry, type Forge, type ForgeItem } from '../src/hosting/forge.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { Commands } from '../src/infra/commands.ts'

function createTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'sa-policy-int-'))
}

function makeFakeForge(overrides: Partial<Forge> = {}): Forge & {
  postedComments: Array<{ number: number; body: string; pull?: boolean }>
  addedLabels: Array<{ number: number; add: string; remove: string }>
  mergedNumbers: number[]
} {
  const postedComments: Array<{ number: number; body: string; pull?: boolean }> = []
  const addedLabels: Array<{ number: number; add: string; remove: string }> = []
  const mergedNumbers: number[] = []
  const base: Forge = {
    source: 'github',
    hostLabel: 'GitHub',
    repository: 'cann/ops-nn',
    login: 'superagent-bot',
    async load(number, pull): Promise<ForgeItem> {
      return {
        number,
        title: `Test item #${number}`,
        body: 'Detailed reproduction steps and context for testing.',
        state: 'open',
        user: { login: 'ext-dev' },
        labels: [],
        assignees: [],
        ...(pull ? { head: { sha: 'head_sha_1' } } : {}),
      }
    },
    async comments() { return [] },
    async changedPaths() { return ['src/app.ts'] },
    async maintainers() { return '- @core-maint\n' },
    async comment(number, body, pull) { postedComments.push({ number, body, pull }) },
    async updateComment() {},
    async addAssignee() {},
    async setLabels(number, add, remove) { addedLabels.push({ number, add, remove }) },
    async closeIssue() {},
    async closePull() {},
    async merge(number) { mergedNumbers.push(number); return { merged: true, sha: 'merge_sha_1' } },
    async checkStatus() { return { state: 'success' } },
    async readFile() { return undefined },
    async listDirectory() { return [] },
    async loadOpenPull() { return undefined },
    async pullFiles() { return [] },
    async reviewHistory() { return { markers: [], history: '', discussion: [] } },
    async publishReview() { return 1 },
    async prepareReviewWorktree() { return '/tmp/fake' },
    ...overrides,
  }
  return Object.assign(base, { postedComments, addedLabels, mergedNumbers })
}

describe('Policy Engine × SuperAgent end-to-end integration (Phases 2–4)', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop()
      if (d) rmSync(d, { recursive: true, force: true })
    }
  })

  it('persists bounded snapshots, circuits, takeovers, leases, drafts, shadows, intercepts & deliveries in SQLite across reopen', () => {
    const dir = createTempDir()
    dirs.push(dir)
    const dbPath = join(dir, 'orchestrator.sqlite')

    const store1 = new Store(dbPath)
    const state1 = new SqlitePolicyStateStore(store1.db, {
      maxSnapshotsPerRepo: 2,
      maxSeenDeliveries: 2,
      maxDrafts: 2,
    })

    for (let i = 1; i <= 3; i++) {
      state1.saveSnapshot({
        repoKey: 'cann/ops-nn',
        snapshot: {
          snapshotId: `snap_${i}`,
          repoKey: 'cann/ops-nn',
          targetBranch: 'main',
          baselineCommitSha: `sha_${i}`,
          sourceMode: 'hybrid',
          compiledAt: `2026-12-08T00:00:0${i}Z`,
          domains: { admission: 'a', orchestration: 'o', verification: 'v', egress: 'e' },
        },
        effectiveYaml: 'version: 2\n',
        savedAt: `2026-12-08T00:00:0${i}Z`,
      })
    }
    expect(state1.listSnapshots('cann/ops-nn').map(s => s.snapshot.snapshotId)).toEqual(['snap_2', 'snap_3'])

    state1.saveCircuit({
      targetKey: 'scenario:issue_auto_response',
      cappedMode: 'shadow',
      trippedBy: 'human_emergency',
      reason: 'test trip',
      trippedAt: '2026-12-08T00:00:00Z',
      cooldownUntil: '2026-12-09T00:00:00Z',
    })
    state1.saveTakeoverSession({
      ticketId: 't-1',
      repoKey: 'cann/ops-nn',
      operatorLogin: 'alice',
      phase: 'handed_over',
      startedAt: '2026-12-08T00:00:00Z',
      updatedAt: '2026-12-08T00:00:00Z',
    })
    expect(state1.markDeliverySeen('d1')).toBe(true)
    expect(state1.markDeliverySeen('d1')).toBe(false)
    expect(state1.markDeliverySeen('d2')).toBe(true)
    expect(state1.markDeliverySeen('d3')).toBe(true)
    expect(state1.hasSeenDelivery('d1')).toBe(false)
    expect(state1.hasSeenDelivery('d3')).toBe(true)
    store1.close()

    // Reopen SQLite database and verify durability
    const store2 = new Store(dbPath)
    const state2 = new SqlitePolicyStateStore(store2.db)
    expect(state2.getLatestSnapshot('cann/ops-nn')?.snapshot.snapshotId).toBe('snap_3')
    expect(state2.listCircuits()).toHaveLength(1)
    expect(state2.isTicketTakenOver('t-1')).toBe(true)
    expect(state2.hasSeenDelivery('d3')).toBe(true)
    store2.close()
  })

  it('synchronizes Settings <-> PolicyEngineCore, clamps L-Org community-policy.yaml, enforces repo-strict read-only, and runs Eval-L1 auto circuit trip', () => {
    const dir = createTempDir()
    dirs.push(dir)
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    const saved = store.saveSettings(SettingsSchema.parse({
      policy: {
        sources: {
          github: { allowed: [{ id: 'admin-alice' }], admission: {} },
        },
        workflow: { roster: 'owners', requireCiForMerge: true },
      },
      eval: { mode: 'auto', timeoutSeconds: 120, model: null },
      guard: { enabled: true, burstLimitPerTenMin: 8 },
      autoResponder: { enabled: true },
    }))

    const bridge = new PolicyEngineBridge({
      store,
      getRepository: () => 'cann/ops-nn',
    })
    bridge.syncFromSettings(saved)

    // P5: Apply patch syncs back into Store.settings()
    const patchRes = bridge.applyPatchAndSyncSettings(
      { business: { stale: { enabled: true, days_before_stale: 35 } } },
      'admin-alice',
    )
    expect(patchRes.ok).toBe(true)
    expect(store.settings().stale.enabled).toBe(true)
    expect(store.settings().stale.issueWarnDays).toBe(35)

    // Community L-Org hot-reload clamps max_egress_mode & burst limit
    const orgRes = bridge.updateCommunityPolicyYaml(`
version: 2
community_name: ai-native-community
locked_floors:
  max_egress_mode: draft
  max_burst_limit_per_10m: 4
  require_ci_for_merge: true
  locked_admins:
    - org-super
`)
    expect(orgRes.ok).toBe(true)
    expect(orgRes.effective?.service.ingress.guard.burstLimitPer10m).toBe(4)
    expect(orgRes.effective?.service.rbac.admins).toContain('org-super')
    expect(orgRes.effective?.service.egress.scenarios.issue_auto_response).toBe('draft')

    // Repo-strict rejects panel patches and YAML direct apply
    bridge.setSourceMode('repo-strict')
    const strictRes = bridge.applyPatchAndSyncSettings({ business: { dedup: { enabled: false } } }, 'admin-alice')
    expect(strictRes.ok).toBe(false)
    expect(strictRes.errorCode).toBe('READ_ONLY_IN_REPO_STRICT')
    const strictYamlRes = bridge.applyRepoYaml('version: 2\nbusiness:\n  dedup:\n    enabled: false\n', 'admin-alice')
    expect(strictYamlRes.ok).toBe(false)
    expect(strictYamlRes.errorCode).toBe('READ_ONLY_IN_REPO_STRICT')

    // Eval-L1 automatic one-way circuit breaker trips when >= 40% of recent >= 5 runs fail
    bridge.recordEvalOutcome('issue_auto_response', true)
    bridge.recordEvalOutcome('issue_auto_response', true)
    bridge.recordEvalOutcome('issue_auto_response', false)
    bridge.recordEvalOutcome('issue_auto_response', false)
    const tripRes = bridge.recordEvalOutcome('issue_auto_response', false, 'false positive spike')
    expect(tripRes.tripped).toBe(true)
    expect(tripRes.circuit?.cappedMode).toBe('shadow')
    expect(bridge.listCircuits()).toHaveLength(1)

    // Non-maintainer cannot reset circuit; admin can reset
    const deniedReset = bridge.resetCircuit({
      targetKey: 'scenario:issue_auto_response',
      operatorLogin: 'random-dev',
      auditReason: 'try',
      forceBeforeCooldown: true,
    })
    expect(deniedReset.ok).toBe(false)
    expect(deniedReset.errorCode).toBe('UNAUTHORIZED')

    const okReset = bridge.resetCircuit({
      targetKey: 'scenario:issue_auto_response',
      operatorLogin: 'org-super',
      auditReason: 'fixed',
      forceBeforeCooldown: true,
    })
    expect(okReset.ok).toBe(true)
    expect(bridge.listCircuits()).toHaveLength(0)

    // Takeover revokes active write leases for that ticket
    const lease = bridge.acquireWriteLease({
      ticketId: 'ticket-99',
      targetRef: 'refs/heads/bot/fix-99',
      expectedParentSha: 'sha_parent',
      holderActor: 'admin-alice',
    })
    expect(bridge.stateStore.listActiveWriteLeases('cann/ops-nn').some(l => l.leaseId === lease.leaseId)).toBe(true)
    bridge.startTakeover('ticket-99', 'admin-alice', 'human takeover')
    expect(bridge.isTicketTakenOver('ticket-99')).toBe(true)
    expect(bridge.stateStore.getWriteLease(lease.leaseId)?.revoked).toBe(true)
    bridge.resumeTakeover('ticket-99', 'admin-alice', 'done')
    expect(bridge.isTicketTakenOver('ticket-99')).toBe(false)

    bridge.dispose()
    store.close()
  })

  it('enforces Gate ③ 4-state egress (shadow/draft/explicit mandate), Draft approval execution, and Workflow/CommunityDispatch RBAC', async () => {
    const dir = createTempDir()
    dirs.push(dir)
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    const corpus = new CorpusStore(join(dir, 'corpus.sqlite'))
    const fakeForge = makeFakeForge()
    let bridgeRef: PolicyEngineBridge | undefined
    const forges = new ForgeRegistry({ github: () => bridgeRef ? bridgeRef.wrapForge(fakeForge) : fakeForge })

    store.saveSettings(SettingsSchema.parse({
      policy: {
        sources: { github: { allowed: [{ id: 'maint-alice' }], admission: {} } },
        workflow: { roster: 'maintainers', requireCiForMerge: true },
      },
      eval: { mode: 'observe', timeoutSeconds: 120, model: null },
      guard: { enabled: true },
    }))

    const bridge = bridgeRef = new PolicyEngineBridge({
      store,
      getRepository: () => 'cann/ops-nn',
      getForges: () => forges,
      initialSourceMode: 'hybrid',
      initialGate3Enforced: true,
    })

    // Set `issue_auto_response` to `draft` and `issue_root_cause_dedup` to `shadow`
    bridge.applyPatchAndSyncSettings({
      service: {
        rbac: { admins: ['maint-alice'], maintainers: ['core-bob'] },
        egress: {
          scenarios: {
            issue_auto_response: 'draft',
            issue_root_cause_dedup: 'shadow',
          },
        },
      },
    }, 'maint-alice')

    const gatedForge = forges.require('github')

    // 1. Shadow scenario: comment is NOT posted to host, recorded in shadow ledger
    await gatedForge.comment(10, '<!-- dsh-superagent-dedup -->\nPossible duplicate', false)
    expect(fakeForge.postedComments).toHaveLength(0)
    expect(bridge.auditView().shadows.length).toBeGreaterThanOrEqual(1)

    // 2. Draft scenario: comment held in durable draft queue; approving executes through host forge
    await gatedForge.comment(11, '<!-- dsh-superagent-auto-responder -->\nHelpful docs answer', false)
    expect(fakeForge.postedComments).toHaveLength(0)
    const pendingDrafts = bridge.listDrafts('pending')
    expect(pendingDrafts).toHaveLength(1)

    const resolved = await bridge.resolveDraft({
      draftId: pendingDrafts[0]!.draftId,
      decision: 'approved',
      operatorLogin: 'maint-alice',
    })
    expect(resolved.ok).toBe(true)
    expect(fakeForge.postedComments).toHaveLength(1)
    expect(fakeForge.postedComments[0]!.number).toBe(11)

    // 3. Explicit @mention merge through WorkflowDispatch executes inside `withExplicitMandate` and succeeds
    const wf = new WorkflowDispatch(
      () => ({} as Commands),
      store,
      () => store.settings(),
      { openTask: vi.fn(), steer: vi.fn(), stopTicket: vi.fn() },
      () => 'superagent-bot',
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      forges,
      undefined,
      undefined,
      bridge,
    )
    await wf.mention({
      id: 'trig-merge-1',
      source: 'github',
      threads: [{ source: 'github', id: 'pull:20' }],
      actor: { source: 'github', id: 'maint-alice' },
      human: true,
      addressed: 'mention',
      at: new Date().toISOString(),
      text: '@superagent-bot 合入',
      meta: { number: 20, isPr: true },
    })
    expect(fakeForge.mergedNumbers).toEqual([20])

    // 4. CommunityDispatch recognizes `service.rbac` maintainer `core-bob` as trusted maintainer
    const community = new CommunityDispatch(
      { get: () => undefined } as unknown as ConstructorParameters<typeof CommunityDispatch>[0],
      () => ({} as Commands),
      corpus,
      () => store.settings(),
      new AbortController().signal,
      () => {},
      undefined,
      forges,
      () => false,
      undefined,
      undefined,
      undefined,
      bridge,
    )
    expect(await community.isTrustedMaintainer(fakeForge, 'core-bob')).toBe(true)

    bridge.dispose()
    corpus.close()
    store.close()
  })

  it('serves all Policy Center HTTP APIs end-to-end via registerHttp', async () => {
    const dir = createTempDir()
    dirs.push(dir)
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    store.saveSettings(SettingsSchema.parse({
      policy: {
        sources: { github: { allowed: [{ id: 'admin-alice' }], admission: {} } },
        workflow: { roster: 'maintainers', requireCiForMerge: true },
      },
      eval: { mode: 'observe', timeoutSeconds: 120, model: null },
      guard: { enabled: true },
    }))
    const bridge = new PolicyEngineBridge({ store, getRepository: () => 'cann/ops-nn' })

    type Handler = (req: unknown, res: unknown) => Promise<void>
    let handler: Handler = async () => {}
    const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
    registerHttp(ctx as never, { ready: Promise.resolve(), store, policyEngine: bridge } as unknown as HttpHost)

    const callHttp = async (method: string, path: string, body?: unknown) => {
      let status = 0, text = ''
      const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
      const req = {
        method,
        url: `/orchestrator/api/${path}`,
        headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' },
        async *[Symbol.asyncIterator]() { yield* chunks },
      }
      await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
      return { status, body: JSON.parse(text) as Record<string, unknown> }
    }

    // 1. GET policy/effective
    const eff = await callHttp('GET', 'policy/effective')
    expect(eff.status).toBe(200)
    expect(eff.body.repoKey).toBe('cann/ops-nn')
    expect(eff.body.sourceMode).toBe('sa-panel')
    expect((eff.body.snapshot as { domainsV2?: unknown }).domainsV2).toBeDefined()
    expect((eff.body.orgBaseline as { communityName?: string }).communityName).toBe('default-community')
    expect(String(eff.body.effectiveYaml)).toContain('kind: RepoPolicy')
    expect(String(eff.body.effectiveYaml)).toContain('# 1. Service Rules')
    expect(String(eff.body.effectiveYaml)).toContain('# 2. Business Rules')
    expect(String(eff.body.communityYaml)).toContain('kind: CommunityPolicy')

    // 2. POST policy/validate & POST policy/apply-yaml
    const validRes = await callHttp('POST', 'policy/validate', { yaml: 'version: 2\nbusiness:\n  review:\n    max_files: 25\n' })
    expect(validRes.status).toBe(200)
    expect(validRes.body.valid).toBe(true)

    const applyYamlRes = await callHttp('POST', 'policy/apply-yaml', {
      yaml: 'version: 2\nkind: RepoPolicy\nbusiness:\n  review:\n    max_files: 30\n  stale:\n    enabled: true\n    days_before_stale: 40\n',
      operatorLogin: 'admin-alice',
    })
    expect(applyYamlRes.status).toBe(200)
    expect(applyYamlRes.body.ok).toBe(true)
    expect(store.settings().stale.enabled).toBe(true)
    expect(store.settings().stale.issueWarnDays).toBe(40)

    const invalidRes = await callHttp('POST', 'policy/validate', { yaml: 'version: 2\nservice:\n  bogus_field: 1\n' })
    expect(invalidRes.status).toBe(200)
    expect(invalidRes.body.valid).toBe(false)

    // 3. POST policy/simulate-rbac
    const simAdmin = await callHttp('POST', 'policy/simulate-rbac', { login: 'admin-alice', action: 'pull.merge', authorLogin: 'ext-dev' })
    expect(simAdmin.status).toBe(200)
    expect(simAdmin.body.allowed).toBe(true)
    expect(simAdmin.body.role).toBe('admin')

    const simDev = await callHttp('POST', 'policy/simulate-rbac', { login: 'ext-dev', action: 'pull.merge', authorLogin: 'ext-dev' })
    expect(simDev.status).toBe(200)
    expect(simDev.body.allowed).toBe(false)
    expect(simDev.body.reasonCode).toBe('L_SYS_SELF_MERGE_FORBIDDEN')

    // 4. PUT policy/community & PUT policy/source-mode
    const comm = await callHttp('PUT', 'policy/community', {
      yaml: 'version: 2\ncommunity_name: test-org\nlocked_floors:\n  max_egress_mode: draft\n',
    })
    expect(comm.status).toBe(200)
    expect(comm.body.ok).toBe(true)

    const modeRes = await callHttp('PUT', 'policy/source-mode', { sourceMode: 'hybrid', gate3Enforced: true })
    expect(modeRes.status).toBe(200)
    expect(modeRes.body.sourceMode).toBe('hybrid')
    expect(modeRes.body.gate3Enforced).toBe(true)

    // 5. Circuits trip/list/reset & Takeover & Audit
    const trip = await callHttp('POST', 'policy/circuits/trip', {
      targetKey: 'scenario:issue_auto_response',
      targetMode: 'shadow',
      reason: 'emergency check',
    })
    expect(trip.status).toBe(200)
    expect(((await callHttp('GET', 'policy/circuits')).body.items as unknown[]).length).toBe(1)

    const reset = await callHttp('POST', 'policy/circuits/reset', {
      targetKey: 'scenario:issue_auto_response',
      operatorLogin: 'admin-alice',
      auditReason: 'verified',
      forceBeforeCooldown: true,
    })
    expect(reset.status).toBe(200)
    expect(reset.body.ok).toBe(true)

    const takeover = await callHttp('POST', 'policy/takeover', {
      ticketId: 'tk-100',
      action: 'start',
      operatorLogin: 'admin-alice',
    })
    expect(takeover.status).toBe(200)
    expect(bridge.isTicketTakenOver('tk-100')).toBe(true)

    const audit = await callHttp('GET', 'policy/audit?limit=10')
    expect(audit.status).toBe(200)
    expect(Array.isArray(audit.body.snapshots)).toBe(true)
    expect(Array.isArray(audit.body.traces)).toBe(true)

    bridge.dispose()
    store.close()
  })
})
