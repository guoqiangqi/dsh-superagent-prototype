import { createHmac } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { PolicyEngineBridge } from '../src/app/policy-engine-bridge.ts'
import { Store } from '../src/app/store.ts'
import { ForgeRegistry, type Forge } from '../src/hosting/forge.ts'
import { SettingsSchema } from '../src/policy.ts'

function createFakeForge(overrides: Partial<Forge> = {}): Forge & { postedComments: Array<{ number: number; body: string }> } {
  const postedComments: Array<{ number: number; body: string }> = []
  const base: Forge = {
    source: 'gitcode',
    hostLabel: 'GitCode',
    repository: 'cann/ops-nn',
    login: 'superagent-bot',
    async load(number, pull) {
      return {
        number,
        title: `Item #${number}`,
        body: 'body',
        state: 'open',
        user: { login: 'dev-a' },
        labels: [],
        assignees: [],
        ...(pull ? { head: { sha: 'a1b2c3d4e5f67890' } } : {}),
      }
    },
    async comments() { return [] },
    async changedPaths() { return ['kernels/matmul.cpp'] },
    async maintainers() { return '@maint-alice' },
    async comment(number, body) { postedComments.push({ number, body }) },
    async updateComment() {},
    async addAssignee() {},
    async setLabels() {},
    async closeIssue() {},
    async closePull() {},
    async merge() { return { merged: true, sha: 'merged_sha_1' } },
    async checkStatus() { return { state: 'success', checks: [] } },
    async rerunFailedChecks() { return false },
    async failedCheckLogs() { return undefined },
    async readFile() { return undefined },
    async listDirectory() { return [] },
    async listRecent() { return [] },
    async listPage() { return { items: [], hasMore: false } },
    async loadOpenPull() { return undefined },
    async pullFiles() { return [] },
    async reviewHistory() { return { markers: [], history: '', discussion: [] } },
    async publishReview() { return 1 },
    async prepareReviewWorktree() { return '/tmp' },
    ...overrides,
  }
  return Object.assign(base, { postedComments })
}

function makeHttpHarness(store: Store, policyEngine: PolicyEngineBridge) {
  let handler: (req: any, res: any) => Promise<void> = async () => {}
  const ctx = {
    webServer: {
      host: '127.0.0.1',
      port: 3082,
      register: (route: { handler: typeof handler }) => {
        handler = route.handler
        return () => {}
      },
    },
  }
  registerHttp(ctx as never, {
    ready: Promise.resolve(),
    store,
    policyEngine,
  } as unknown as HttpHost)

  return async (
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ status: number; json: any }> => {
    const raw = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
    let status = 0
    let out = ''
    await handler(
      {
        method,
        url: `/orchestrator/api/${path}`,
        headers: {
          host: '127.0.0.1:3082',
          'x-orchestrator-request': '1',
          ...extraHeaders,
        },
        async *[Symbol.asyncIterator]() {
          if (raw !== undefined) yield Buffer.from(raw, 'utf8')
        },
      },
      {
        writeHead: (code: number) => { status = code },
        end: (chunk?: string | Buffer) => { out += chunk ? String(chunk) : '' },
      },
    )
    return { status, json: out ? JSON.parse(out) : undefined }
  }
}

describe('Production stability, third-party slot fallback, signed NPU receipt & feedback consumer', () => {
  const dirs: string[] = []
  const origSecret = process.env.COMMUNITY_NPU_RECEIPT_HMAC_SECRET
  const origOp = process.env.COMMUNITY_PANEL_OPERATOR_LOGIN

  afterEach(() => {
    if (origSecret === undefined) delete process.env.COMMUNITY_NPU_RECEIPT_HMAC_SECRET
    else process.env.COMMUNITY_NPU_RECEIPT_HMAC_SECRET = origSecret
    if (origOp === undefined) delete process.env.COMMUNITY_PANEL_OPERATOR_LOGIN
    else process.env.COMMUNITY_PANEL_OPERATOR_LOGIN = origOp
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  it('executes registered third-party slot plugin and isolates throws/timeouts with automatic built-in fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-3p-slot-'))
    dirs.push(dir)
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    store.saveSettings(SettingsSchema.parse({
      sources: { gitcode: { enabled: true, config: { repository: 'cann/ops-nn' } } },
    }))
    const bridge = new PolicyEngineBridge({
      store,
      getRepository: () => 'cann/ops-nn',
      initialSourceMode: 'hybrid',
      featureFlags: { thirdPartySlotManifestLoader: true },
    })
    try {
      // Refuses binding an executor without a pre-validated manifest
      expect(() => bridge.slotAdapters.registerThirdPartySlotExecutor({
        repoKey: 'cann/ops-nn',
        slotId: 'pr.code-review',
        pluginId: 'unregistered-plugin',
        executor: () => ({ verdict: 'ok' }),
      })).toThrow(/pre-validated manifest/)

      // Register valid reference 3rd-party plugin manifest + executor
      const reg = bridge.slotAdapters.registerThirdPartyPluginManifest({
        pluginId: 'ref-code-reviewer',
        version: '1.2.0',
        slotId: 'pr.code-review',
        requiresWriteToken: false,
        readsFrom: ['spec_skill.coding_design_spec'],
        writesTo: [{ subStoreId: 'evidence.review_closure_record', writeMode: 'auto_append_fact' }],
      }, 'cann/ops-nn')
      expect(reg.enabled).toBe(true)

      const bindOk = bridge.slotAdapters.registerThirdPartySlotExecutor<{ pr: number }, { verdict: string; by: string }>({
        repoKey: 'cann/ops-nn',
        slotId: 'pr.code-review',
        pluginId: 'ref-code-reviewer',
        executor: async (input, ctx) => ({ verdict: `reviewed#${input.pr}`, by: `${ctx.pluginId}@${ctx.version}` }),
      })
      expect(bindOk.enabled).toBe(true)

      // 1. Happy path: 3rd-party executor replaces built-in
      const okRun = await bridge.slotAdapters.executeSlotWithFallback({
        slotId: 'pr.code-review',
        repoKey: 'cann/ops-nn',
        payload: { pr: 42 },
        builtinPluginId: 'builtin-review',
        fallback: () => ({ verdict: 'builtin#42', by: 'builtin-review' }),
      })
      expect(okRun.executorKind).toBe('third_party')
      expect(okRun.pluginId).toBe('ref-code-reviewer')
      expect(okRun.fallbackTriggered).toBe(false)
      expect(okRun.output).toEqual({ verdict: 'reviewed#42', by: 'ref-code-reviewer@1.2.0' })

      // 2. Fault isolation: throwing 3rd-party plugin automatically falls back to built-in and writes audit receipt
      bridge.slotAdapters.registerThirdPartySlotExecutor({
        repoKey: 'cann/ops-nn',
        slotId: 'pr.code-review',
        pluginId: 'ref-code-reviewer',
        executor: async () => { throw new Error('upstream reviewer crashed') },
      })
      const crashRun = await bridge.slotAdapters.executeSlotWithFallback({
        slotId: 'pr.code-review',
        repoKey: 'cann/ops-nn',
        payload: { pr: 43 },
        builtinPluginId: 'builtin-review',
        fallback: () => ({ verdict: 'builtin#43', by: 'builtin-review' }),
      })
      expect(crashRun.executorKind).toBe('builtin_default')
      expect(crashRun.fallbackTriggered).toBe(true)
      expect(crashRun.fallbackReason).toContain('upstream reviewer crashed')
      expect(crashRun.output).toEqual({ verdict: 'builtin#43', by: 'builtin-review' })

      // 3. Timeout isolation: slow 3rd-party plugin times out and falls back to built-in
      bridge.slotAdapters.registerThirdPartySlotExecutor({
        repoKey: 'cann/ops-nn',
        slotId: 'pr.code-review',
        pluginId: 'ref-code-reviewer',
        executor: async () => new Promise(resolve => setTimeout(() => resolve({ verdict: 'late', by: 'late' }), 500)),
      })
      const timeoutRun = await bridge.slotAdapters.executeSlotWithFallback({
        slotId: 'pr.code-review',
        repoKey: 'cann/ops-nn',
        payload: { pr: 44 },
        timeoutMs: 30,
        builtinPluginId: 'builtin-review',
        fallback: () => ({ verdict: 'builtin#44', by: 'builtin-review' }),
      })
      expect(timeoutRun.executorKind).toBe('builtin_default')
      expect(timeoutRun.fallbackTriggered).toBe(true)
      expect(timeoutRun.fallbackReason).toMatch(/timed out/)
      expect(timeoutRun.output).toEqual({ verdict: 'builtin#44', by: 'builtin-review' })

      const receipts = bridge.listAuditReceipts<Record<string, unknown>>(20, 'cann/ops-nn')
      expect(receipts.filter(r => r.kind === 'third_party_slot_fallback').length).toBeGreaterThanOrEqual(2)
    } finally {
      bridge.dispose()
      store.close()
    }
  })

  it('verifies HMAC-SHA256 signed NPU receipt ingestion API end-to-end with merge gate & idempotent profile feedback consumer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-npu-feedback-'))
    dirs.push(dir)
    const dbPath = join(dir, 'orchestrator.sqlite')
    const store = new Store(dbPath)
    store.saveSettings(SettingsSchema.parse({
      sources: { gitcode: { enabled: true, config: { repository: 'cann/ops-nn' } } },
    }))
    process.env.COMMUNITY_NPU_RECEIPT_HMAC_SECRET = 'ci-npu-test-secret-01'
    process.env.COMMUNITY_PANEL_OPERATOR_LOGIN = 'admin-ops'

    const bridge = new PolicyEngineBridge({
      store,
      getRepository: () => 'cann/ops-nn',
      initialSourceMode: 'hybrid',
      featureFlags: {
        npuShaHardwareReceiptGate: true,
        deliveryClosureAssetFeedback: true,
      },
    })
    bridge.applyPatchAndSyncSettings({ service: { rbac: { admins: ['admin-ops'] } } }, 'admin-ops')
    const req = makeHttpHarness(store, bridge)

    try {
      const payload = {
        evidenceId: 'npu-rcpt-pr77-sha1',
        repoKey: 'cann/ops-nn',
        source: 'gitcode',
        prNumber: 77,
        commitSha: 'deadbeef12345678',
        hardwareLabels: ['npu-a2'],
        passed: true,
        executedJobs: ['ci-npu-ut'],
        pluginId: 'ascend-ci-scheduler',
      }
      const raw = JSON.stringify(payload)
      const validSig = `sha256=${createHmac('sha256', 'ci-npu-test-secret-01').update(raw).digest('hex')}`

      // 1. Missing/invalid HMAC signature rejected with 403
      const badSigRes = await req('POST', 'policy/evidence/npu-receipt', raw, { 'x-community-receipt-signature': 'sha256=deadbeef' })
      expect(badSigRes.status).toBe(403)

      // HMAC proves the submitted observation only. Merge requires a signed plan and final tree reconciliation.
      const okRes = await req('POST', 'policy/evidence/npu-receipt', raw, { 'x-community-receipt-signature': validSig })
      expect(okRes.status).toBe(200)
      expect(okRes.json?.ok).toBe(true)
      expect(okRes.json?.evidence?.subStoreId).toBe('evidence.npu_hardware_receipt')

      const listed = await req('GET', 'policy/evidence?subStoreId=evidence.npu_hardware_receipt&targetKind=pr&targetNumber=77')
      expect(listed.status).toBe(200)
      expect(listed.json?.items).toHaveLength(1)

      const gatePass = bridge.slotAdapters.verifyNpuShaHardwareReceipt({
        repoKey: 'cann/ops-nn',
        source: 'gitcode',
        prNumber: 77,
        headSha: 'deadbeef12345678',
        requiredHardwareLabels: ['npu-a2'],
      })
      expect(gatePass.enabled && gatePass.passed).toBe(false)
      const legacy = () => bridge.slotAdapters.legacyNpuReceiptStatus({
        repoKey: payload.repoKey, source: 'gitcode', prNumber: 77, headSha: payload.commitSha, label: 'npu-a2',
      })
      const signed = async (patch: Record<string, unknown>) => {
        const bytes = JSON.stringify({ ...payload, ...patch })
        const sig = 'sha256=' + createHmac('sha256', 'ci-npu-test-secret-01').update(bytes).digest('hex')
        return req('POST', 'policy/evidence/npu-receipt', bytes, { 'x-community-receipt-signature': sig })
      }
      expect(legacy()).toBe('passed')
      expect((await signed({ source: 'github' })).status).toBe(403)
      expect((await signed({ repoKey: 'other/repo' })).status).toBe(403)
      expect((await signed({ source: undefined })).status).toBe(403)
      expect((await signed({ repoKey: undefined })).status).toBe(403)
      expect((await signed({ pluginId: 'trusted-ci' })).status).toBe(400)
      expect((await signed({ passed: false })).status).toBe(409)
      expect((await signed({ evidenceId: 'failure-2', passed: false })).status).toBe(200)
      expect(legacy()).toBe('failed')
      expect((await signed({})).json.evidence.evidenceId).toBe(okRes.json.evidence.evidenceId)
      expect((await signed({ evidenceId: 'late-pass' })).status).toBe(200)
      expect(legacy()).toBe('failed')
      const afterReplay = await req('GET', 'policy/evidence?subStoreId=evidence.npu_hardware_receipt&targetKind=pr&targetNumber=77')
      expect(afterReplay.json.items).toHaveLength(3)
      delete process.env.COMMUNITY_NPU_RECEIPT_HMAC_SECRET
      expect((await signed({})).status).toBe(403)
      process.env.COMMUNITY_NPU_RECEIPT_HMAC_SECRET = 'ci-npu-test-secret-01'

      const gateStale = bridge.slotAdapters.verifyNpuShaHardwareReceipt({
        repoKey: 'cann/ops-nn',
        source: 'gitcode',
        prNumber: 77,
        headSha: '1111222233334444',
        requiredHardwareLabels: ['npu-a2'],
      })
      expect(gateStale.enabled && gateStale.passed).toBe(false)

      // 3. Profile delivery feedback consumer API: produce -> list unacked -> ack -> drain for consumer-a, intact for consumer-b
      const fb = bridge.slotAdapters.runDeliveryClosureFeedback({
        source: 'gitcode',
        repoKey: 'cann/ops-nn',
        prNumber: 77,
        outcome: 'merged',
        headSha: 'deadbeef12345678',
        mergedSha: 'feedface12345678',
        authorLogin: 'dev-zhang',
        reviewerLogins: ['maint-alice'],
        confirmedByMaintainer: false,
        operatorLogin: 'maint-alice',
        npuVerification: 'unverified',
      })
      expect(fb.enabled).toBe(true)

      const pullA1 = await req('GET', 'policy/delivery-feedback?consumerId=trust-gate&onlyUnacked=true')
      expect(pullA1.status).toBe(200)
      expect(pullA1.json?.unackedCount).toBe(1)
      expect(pullA1.json?.items).toHaveLength(1)
      const receiptId = pullA1.json.items[0].receiptId as string

      const ackRes = await req('POST', 'policy/delivery-feedback/ack', {
        consumerId: 'trust-gate',
        receiptIds: [receiptId],
        repoKey: 'cann/ops-nn',
      })
      expect(ackRes.status).toBe(200)
      expect(ackRes.json?.ackedCount).toBe(1)

      const pullA2 = await req('GET', 'policy/delivery-feedback?consumerId=trust-gate&onlyUnacked=true')
      expect(pullA2.json?.unackedCount).toBe(0)
      expect(pullA2.json?.items).toHaveLength(0)

      // Independent consumer `maintainer-triage` still receives the unacked event
      const pullB = await req('GET', 'policy/delivery-feedback?consumerId=maintainer-triage&onlyUnacked=true')
      expect(pullB.json?.unackedCount).toBe(1)
    } finally {
      bridge.dispose()
      store.close()
    }
  })

  it('survives concurrency burst, duplicate draft approval storm, and forge fault injection with intact SQLite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-stress-'))
    dirs.push(dir)
    const dbPath = join(dir, 'orchestrator.sqlite')
    const store = new Store(dbPath)
    store.saveSettings(SettingsSchema.parse({
      sources: { gitcode: { enabled: true, config: { repository: 'cann/ops-nn' } } },
    }))

    let failMode: 'ok' | 'network_500' | 'bad_yaml' = 'ok'
    const forge = createFakeForge({
      async readFile(path) {
        if (path !== '.community-workflow/policy.yaml') return undefined
        if (failMode === 'network_500') throw new Error('HTTP 500 upstream outage')
        if (failMode === 'bad_yaml') return 'version: 2\n::invalid::[yaml'
        return 'version: 2\nservice: {rbac: {admins: [admin-ops]}}\nbusiness:\n  stale:\n    days_before_stale: 21\n'
      },
    })
    const forges = new ForgeRegistry({ gitcode: () => forge })
    const bridge = new PolicyEngineBridge({
      store,
      getRepository: () => 'cann/ops-nn',
      getForges: () => forges,
      initialSourceMode: 'hybrid',
      initialGate3Enforced: true,
    })

    try {
      bridge.applyPatchAndSyncSettings({
        service: { rbac: { admins: ['admin-ops'] }, egress: { scenarios: { issue_missing_info: 'draft' } } },
      }, 'admin-ops')

      // 1. Seed valid baseline, then inject upstream 500 & malformed YAML -> LKG stays intact
      await bridge.refreshBaseline({ force: true })
      expect(bridge.businessRules().stale.daysBeforeStale).toBe(21)

      failMode = 'network_500'
      const res500 = await bridge.refreshBaseline({ force: true })
      expect(res500.usedFallback).toBe(true)
      expect(bridge.businessRules().stale.daysBeforeStale).toBe(21)

      failMode = 'bad_yaml'
      const resBadYaml = await bridge.refreshBaseline({ force: true })
      expect(resBadYaml.usedFallback).toBe(true)
      expect(bridge.businessRules().stale.daysBeforeStale).toBe(21)

      // 2. Concurrency burst: 200 parallel decisions + 60 evidence writes + 15 concurrent approvals of 1 pending draft
      const gated = bridge.wrapForge(forge)
      await gated.comment(88, '<!-- dsh-superagent-issue-check -->\n请补充日志', false)
      const [draft] = bridge.listDrafts('pending')
      expect(draft).toBeDefined()

      const decisionsPromise = Promise.all(
        Array.from({ length: 200 }, (_, i) => Promise.resolve().then(() =>
          bridge.decide({ trigger: 'issue.opened', actorLogin: `dev-${i % 10}`, scenarioId: 'issue_auto_response' }),
        )),
      )
      const evidencePromise = Promise.all(
        Array.from({ length: 60 }, (_, i) => Promise.resolve().then(() =>
          bridge.appendVerificationEvidence({
            evidenceId: `burst-evd-${i}`,
            repoKey: 'cann/ops-nn',
            subStoreId: 'evidence.ci_build_log',
            slotId: 'pr.ci-orchestrator',
            targetKind: 'pr',
            targetNumber: 100 + (i % 5),
            pluginId: 'ci-doctor',
            summary: `burst ci log #${i}`,
          }),
        )),
      )
      const approvalsPromise = Promise.all(
        Array.from({ length: 15 }, () => bridge.resolveDraft({
          draftId: draft!.draftId,
          decision: 'approved',
          operatorLogin: 'admin-ops',
        })),
      )

      const [decisions, evidences, approvals] = await Promise.all([decisionsPromise, evidencePromise, approvalsPromise])
      expect(decisions).toHaveLength(200)
      expect(evidences).toHaveLength(60)
      // Strictly idempotent delivery under 15-way concurrent approval storm
      expect(approvals.filter(a => a.ok)).toHaveLength(1)
      expect(forge.postedComments).toHaveLength(1)

      // 3. SQLite integrity check remains 'ok' after stress burst
      const integrity = store.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }
      expect(integrity.integrity_check).toBe('ok')
    } finally {
      bridge.dispose()
      store.close()
    }
  })

  it('incrementally consumes delivery_profile_feedback into real trust-gate & maintainer-triage SQLite stores with strict idempotency', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-profile-consumers-'))
    dirs.push(dir)
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    store.saveSettings(SettingsSchema.parse({
      sources: { gitcode: { enabled: true, config: { repository: 'cann/ops-nn' } } },
    }))
    process.env.COMMUNITY_PANEL_OPERATOR_LOGIN = 'admin-ops'

    const bridge = new PolicyEngineBridge({
      store,
      getRepository: () => 'cann/ops-nn',
      initialSourceMode: 'hybrid',
      featureFlags: { deliveryClosureAssetFeedback: true },
    })
    bridge.applyPatchAndSyncSettings({ service: { rbac: { admins: ['admin-ops'] } } }, 'admin-ops')
    const req = makeHttpHarness(store, bridge)

    // Copy real production-schema trust-gate SQLite into tmpdir so repo data file is never mutated
    // Packages are siblings of SuperAgent in the main repo and nested in its standalone mirror.
    const packagesRoot = existsSync(resolve(import.meta.dirname, '../packages/dsh-contributor-trust-gate'))
      ? resolve(import.meta.dirname, '../packages')
      : resolve(import.meta.dirname, '../../packages')
    const trustSrc = resolve(packagesRoot, 'dsh-contributor-trust-gate/data/cann_ops_nn-contributor-profiles.sqlite')
    const trustDbPath = join(dir, 'trust-profiles.sqlite')
    copyFileSync(trustSrc, trustDbPath)

    // Create real-schema maintainer-triage SQLite in tmpdir
    const triageDbPath = join(dir, 'triage-profiles.sqlite')
    const initTriage = new DatabaseSync(triageDbPath)
    initTriage.exec(`
      CREATE TABLE maintainer_profiles (
        repository TEXT NOT NULL, handle TEXT NOT NULL, display_name TEXT NOT NULL, role TEXT NOT NULL,
        roles_json TEXT NOT NULL, modules_json TEXT NOT NULL, owned_paths_json TEXT NOT NULL,
        recent_touched_paths_json TEXT NOT NULL, open_issues_assigned INTEGER, open_prs_reviewing INTEGER,
        open_prs_engaged INTEGER, recent_2d_handled INTEGER, recent_7d_handled INTEGER, recent_30d_handled INTEGER,
        median_response_hours REAL, availability TEXT NOT NULL, max_active_wip REAL, tags_json TEXT NOT NULL,
        PRIMARY KEY (repository, handle)
      );
      INSERT INTO maintainer_profiles VALUES (
        'cann/ops-nn', 'maint-alice', 'Alice', 'maintainer', '["maintainer"]', '["kernels"]', '["kernels/"]',
        '[]', 2, 3, 4, 1, 5, 12, 4.5, 'available', 6.0, '[]'
      );
    `)
    initTriage.close()

    try {
      // Emit 2 delivery closure events: one for an existing contributor (`KaranocaVe`), one for a cold-start newcomer
      bridge.slotAdapters.runDeliveryClosureFeedback({
        source: 'gitcode', repoKey: 'cann/ops-nn', prNumber: 501, outcome: 'merged',
        headSha: 'aaaa1111bbbb2222', mergedSha: 'cccc3333dddd4444',
        authorLogin: 'KaranocaVe', reviewerLogins: ['maint-alice', 'non-roster-guest'],
        confirmedByMaintainer: false, operatorLogin: 'maint-alice', npuVerification: 'passed',
      })
      bridge.slotAdapters.runDeliveryClosureFeedback({
        source: 'gitcode', repoKey: 'cann/ops-nn', prNumber: 502, outcome: 'merged',
        headSha: 'eeee5555ffff6666', mergedSha: '777788889999aaaa',
        authorLogin: 'brand-new-contributor', reviewerLogins: ['maint-alice'],
        confirmedByMaintainer: false, operatorLogin: 'maint-alice', npuVerification: 'not_required',
      })

      const mockFetch = async (url: string, init?: RequestInit) => {
        const u = new URL(url)
        const path = u.pathname.replace(/^\/orchestrator\/api\//, '') + u.search
        const res = await req(init?.method ?? 'GET', path, init?.body ? String(init.body) : undefined)
        return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.json }
      }

      const trustMod: any = await import(pathToFileURL(resolve(packagesRoot, 'dsh-contributor-trust-gate/feedback-consumer.mjs')).href)
      const triageMod: any = await import(pathToFileURL(resolve(packagesRoot, 'dsh-maintainer-triage/feedback-consumer.mjs')).href)

      const trustBeforeDb = new DatabaseSync(trustDbPath, { readOnly: true })
      const beforeKaran = JSON.parse(String((trustBeforeDb.prepare("SELECT profile_json FROM contributor_profiles WHERE handle = 'KaranocaVe'").get() as any).profile_json))
      trustBeforeDb.close()

      // 1. Run trust-gate consumer (consumes 2 events & acks)
      const trustRun1 = await trustMod.consumeDeliveryFeedback({
        apiBaseUrl: 'http://127.0.0.1:3082/orchestrator/api',
        storePath: trustDbPath,
        repoKey: 'cann/ops-nn',
        fetchImpl: mockFetch,
      })
      expect(trustRun1.fetchedCount).toBe(2)
      expect(trustRun1.appliedCount).toBe(2)
      expect(trustRun1.ackedCount).toBe(2)

      // Verify updated existing contributor + cold-start newcomer (unmeasured fields remain null)
      const trustAfterDb = new DatabaseSync(trustDbPath, { readOnly: true })
      const afterKaran = JSON.parse(String((trustAfterDb.prepare("SELECT profile_json FROM contributor_profiles WHERE handle = 'KaranocaVe'").get() as any).profile_json))
      const newDev = JSON.parse(String((trustAfterDb.prepare("SELECT profile_json FROM contributor_profiles WHERE handle = 'brand-new-contributor'").get() as any).profile_json))
      trustAfterDb.close()
      expect(afterKaran.merged_prs_count).toBe(beforeKaran.merged_prs_count + 1)
      expect(afterKaran.open_prs_count).toBe(Math.max(0, beforeKaran.open_prs_count - 1))
      expect(newDev.merged_prs_count).toBe(1)
      expect(newDev.issue_validity_rate_decayed).toBeNull()

      // 2. Run maintainer-triage consumer independently (same 2 events still unacked for `maintainer-triage`)
      const triageRun1 = await triageMod.consumeDeliveryFeedback({
        apiBaseUrl: 'http://127.0.0.1:3082/orchestrator/api',
        storePath: triageDbPath,
        repoKey: 'cann/ops-nn',
        fetchImpl: mockFetch,
      })
      expect(triageRun1.fetchedCount).toBe(2)
      expect(triageRun1.appliedCount).toBe(2)
      expect(triageRun1.ackedCount).toBe(2)

      const triageAfterDb = new DatabaseSync(triageDbPath, { readOnly: true })
      const maintRow = triageAfterDb.prepare("SELECT open_prs_reviewing, open_prs_engaged, recent_2d_handled, recent_7d_handled, recent_30d_handled FROM maintainer_profiles WHERE handle = 'maint-alice'").get() as any
      const guestRow = triageAfterDb.prepare("SELECT 1 FROM maintainer_profiles WHERE handle = 'non-roster-guest'").get()
      triageAfterDb.close()
      expect(maintRow).toEqual({
        open_prs_reviewing: 1, // 3 - 2
        open_prs_engaged: 2,   // 4 - 2
        recent_2d_handled: 3,  // 1 + 2
        recent_7d_handled: 7,  // 5 + 2
        recent_30d_handled: 14, // 12 + 2
      })
      expect(guestRow).toBeUndefined() // Never fabricates non-roster reviewers

      // 3. Re-running both consumers is a strict no-op (0 fetched, 0 double-counting)
      const trustRun2 = await trustMod.consumeDeliveryFeedback({
        apiBaseUrl: 'http://127.0.0.1:3082/orchestrator/api',
        storePath: trustDbPath,
        repoKey: 'cann/ops-nn',
        fetchImpl: mockFetch,
      })
      const triageRun2 = await triageMod.consumeDeliveryFeedback({
        apiBaseUrl: 'http://127.0.0.1:3082/orchestrator/api',
        storePath: triageDbPath,
        repoKey: 'cann/ops-nn',
        fetchImpl: mockFetch,
      })
      expect(trustRun2.fetchedCount).toBe(0)
      expect(triageRun2.fetchedCount).toBe(0)

      // Direct local replay of already-applied receipts also skips cleanly
      const allFb = bridge.listDeliveryFeedback({ repoKey: 'cann/ops-nn', onlyUnacked: false })
      expect(trustMod.applyDeliveryFeedbackToTrustStore(trustDbPath, allFb.items).appliedCount).toBe(0)
      expect(triageMod.applyDeliveryFeedbackToTriageStore(triageDbPath, allFb.items).appliedCount).toBe(0)
    } finally {
      bridge.dispose()
      store.close()
    }
  })
})
