import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { PolicyEngineBridge } from '../src/app/policy-engine-bridge.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { Store } from '../src/app/store.ts'
import { WorkflowDispatch } from '../src/app/workflow-dispatch.ts'
import { REFERENCE_OWNER_MANIFEST } from '../src/app/trusted-slot-executors.ts'
import { ForgeRegistry, type Forge } from '../src/hosting/forge.ts'
import { SettingsSchema } from '../src/policy.ts'

const repo = 'fixtures/widgets'
const cleanup: Array<() => void> = []
afterEach(() => { vi.unstubAllEnvs(); for (const fn of cleanup.splice(0).reverse()) fn() })

async function setup(version = '1.0.0', mode = 'auto') {
  const dir = mkdtempSync(join(tmpdir(), 'slot-execution-'))
  cleanup.push(() => rmSync(dir, { force: true, recursive: true }))
  const store = new Store(join(dir, 'local.sqlite'))
  const forge = {
    source: 'github', repository: repo, login: 'bot', hostLabel: 'GitHub',
    maintainers: async () => '- alice\n- bob',
    load: async (number: number) => ({ number, title: 'widget', body: 'do not forward this', user: { login: 'author' },
      labels: [], assignees: [], state: 'open' }),
    readFile: async (path: string) => path !== '.community-workflow/policy.yaml' ? undefined : `
version: 1
orchestration:
  slot_plugins:
    issue.triage-assign:
      plugin_id: reference-owner-rotation
      version: "${version}"
      requires_write_token: false
egress:
  scenarios:
    reviewer_recommendation: ${mode}
`,
    listDirectory: async () => [], changedPaths: async () => [], comments: async () => [],
    addAssignee: vi.fn(async () => {}), comment: vi.fn(async () => {}),
  } as unknown as Forge
  const forges = new ForgeRegistry({ github: () => forge })
  const bridge = new PolicyEngineBridge({ store, getRepository: () => repo, getForges: () => forges, initialSourceMode: 'repo-strict' })
  cleanup.push(() => { bridge.dispose(); store.close() })
  await bridge.refreshBaseline({ force: true })
  bridge.updateFeatureFlags({ thirdPartySlotManifestLoader: true })
  const workflow = new WorkflowDispatch(
    () => ({} as never), store, () => SettingsSchema.parse({ issueCheck: { enabled: false } }),
    {} as never, () => 'bot', vi.fn(), undefined, undefined, undefined, undefined, forges, undefined, undefined, bridge)
  return { bridge, store, dir, forge, workflow,
    choose: () => bridge.slotAdapters.chooseIssueOwners(bridge, {
      source: 'github', number: 42, repoKey: repo, owners: ['alice', 'bob'],
    }),
  }
}

it('executes a pinned reference worker via a real repository baseline, Gate 2 and Issue dispatcher', async () => {
  vi.stubEnv('GITHUB_TOKEN', 'must-never-reach-worker')
  const { workflow, bridge, forge } = await setup()
  expect(bridge.slotAdapters.listRegisteredThirdPartyPlugins([repo])).toHaveLength(1)
  bridge.updateFeatureFlags({ externalProfilePlugins: true })
  const shadow = vi.spyOn(bridge, 'evaluateExternalMaintainerTriage').mockResolvedValue({
    recommendedAssignees: ['alice'], coReviewers: [], avoidedOverloaded: [], executiveSummary: 'private shadow',
  })
  await workflow.triageIssue(42)
  expect(shadow).toHaveBeenCalledWith(expect.objectContaining({ candidateOwners: ['alice', 'bob'] }))
  expect(bridge.stateStore.listShadows(repo)[0]?.trace.reasonCode).toBe('PROFILE_SHADOW_DISAGREE')
  expect(bridge.stateStore.listAuditReceipts(repo, 10, 'slot_execution')).toMatchObject([{
    outcome: 'auto', pluginId: 'reference-owner-rotation', version: '1.0.0', stage: 'I1',
  }])
  expect(forge.addAssignee).toHaveBeenCalledExactlyOnceWith(42, 'bob', false)
  expect(JSON.stringify(vi.mocked(forge.comment).mock.calls)).not.toContain('reference-owner')
})

it('keeps built-ins for a different version, a different repo, circuit-off and shadow mode', async () => {
  const unknown = await setup('9.9.9')
  expect(await unknown.choose()).toEqual(['alice', 'bob'])
  const { choose, bridge } = await setup('1.0.0', 'shadow')
  expect(await choose()).toEqual(['alice', 'bob'])
  expect(bridge.stateStore.listAuditReceipts(repo, 5, 'slot_execution')).toMatchObject([{ outcome: 'shadow' }])
  expect(await bridge.slotAdapters.chooseIssueOwners(bridge, { source: 'github', repoKey: 'unrelated/widgets',
    number: 42, owners: ['one', 'two'] })).toEqual(['one', 'two'])
  bridge.service.getCircuitBreaker().trip({ targetKey: 'plugin:reference-owner-rotation', targetMode: 'off',
    trippedBy: 'human_emergency', reason: 'test' })
  expect(await choose()).toEqual(['alice', 'bob'])
  expect(bridge.stateStore.listAuditReceipts(repo, 1, 'slot_execution')).toMatchObject([{ outcome: 'fallback' }])
  bridge.updateFeatureFlags({ thirdPartySlotManifestLoader: false })
  expect(await choose()).toEqual(['alice', 'bob'])
  expect(bridge.stateStore.listAuditReceipts(repo, 5, 'slot_execution')).toHaveLength(2)
})

it('falls back on worker timeout, malformed output, bad indices or a version mismatch and rejects unsafe registration', async () => {
  const { bridge, dir, choose } = await setup('2.0.0')
  const module = join(dir, 'worker.mjs')
  const manifest = { ...REFERENCE_OWNER_MANIFEST, version: '2.0.0', resourceLimits: { timeoutSeconds: 1 } }
  const install = (m: typeof manifest) => bridge.slotAdapters.trustedExecutors.install(m, pathToFileURL(module))
  expect(() => install({ ...manifest, requiresWriteToken: true } as unknown as typeof manifest)).toThrow(/write/i)
  install(manifest)
  expect(() => install(manifest)).toThrow(/duplicate/)
  for (const code of [
    "console.log('invalid')", 'setInterval(() => {}, 200)',
    "console.log(JSON.stringify({slotId:'issue.triage-assign',pluginId:'reference-owner-rotation',version:'2.0.0',index:99}))",
    "console.log(JSON.stringify({slotId:'issue.triage-assign',pluginId:'reference-owner-rotation',version:'1.0.0',index:0}))",
  ]) {
    writeFileSync(module, code)
    expect(await choose()).toEqual(['alice', 'bob'])
    expect(bridge.stateStore.listAuditReceipts(repo, 1, 'slot_execution')).toMatchObject([{ outcome: 'failed' }])
  }
})

it('consumes confirmed delivery once, tolerates replay and retry, and joins both real profile workers without changing scores', async () => {
  const { bridge, dir, store } = await setup()
  const adapter = bridge.slotAdapters
  const fact = { repoKey: repo, prNumber: 17, outcome: 'merged' as const, source: 'github' as const,
    authorLogin: 'Writer', reviewerLogins: ['Alice', 'ALICE', 'writer'], headSha: 'head-A', operatorLogin: 'alice',
    confirmedByMaintainer: false }
  const profiles = bridge.stateStore.deliveryProfiles
  expect(adapter.runDeliveryClosureFeedback(fact).enabled).toBe(false)
  expect(profiles.read('github', repo, ['writer'])).toEqual([])
  bridge.updateFeatureFlags({ deliveryClosureAssetFeedback: true, externalProfilePlugins: true })
  store.db.exec("CREATE TRIGGER fail_once BEFORE INSERT ON policy_profile_deliveries BEGIN SELECT RAISE(ABORT, 'offline'); END")
  adapter.runDeliveryClosureFeedback(fact)
  expect(profiles.replay()).toEqual({ applied: 0, pending: 1 })
  store.db.exec('DROP TRIGGER fail_once')
  expect(profiles.replay()).toEqual({ applied: 1, pending: 0 })
  adapter.runDeliveryClosureFeedback(fact)
  adapter.runDeliveryClosureFeedback({ ...fact, outcome: 'closed_rejected' })
  adapter.runDeliveryClosureFeedback({ ...fact, prNumber: 18, headSha: undefined })
  expect(profiles.read('gitcode', repo, ['Writer'])).toEqual([])
  expect(profiles.read('github', 'other/widgets', ['writer'])).toEqual([])
  const input = { platform: 'github', repository: repo, itemType: 'pr' as const, number: 18, authorLogin: 'writer',
    title: 'widget', body: '', changedPaths: ['src/widget.ts'] }
  const fixture = join(dir, 'snapshot.json')
  writeFileSync(fixture, JSON.stringify({ synced_at: new Date().toISOString(), repositories: { [repo]: {
    scope: { maintainers: ['alice'], committers: [] }, profiles: [{ handle: 'writer' },
      { handle: 'alice', role: 'maintainer', owned_paths: ['src/**'], open_prs_reviewing: 1 }],
  } } }))
  vi.stubEnv('CANN_GITHUB_CONTRIBUTOR_STORE_PATH', fixture)
  vi.stubEnv('CANN_GITHUB_MAINTAINER_STORE_PATH', fixture)
  expect(await bridge.evaluateExternalContributorTrust(input)).toMatchObject({
    authority: 'Hypothesis', egressMode: 'shadow', coldStart: true, trustScore: null,
    deliveryHistory: [{ login: 'writer', merged: 1, closedUnmerged: 0, handled: 0 }],
  })
  expect(await bridge.evaluateExternalMaintainerTriage({ ...input, candidateOwners: ['alice'], labels: [] }))
    .toMatchObject({ recommendedAssignees: ['alice'], egressMode: 'shadow',
      deliveryHistory: [{ login: 'alice', merged: 0, closedUnmerged: 0, handled: 1 }] })
  for (let i = 0; i < 501; i++) bridge.stateStore.saveAuditReceipt(repo, { receiptId: 'unrelated-' + i })
  expect(bridge.stateStore.listAuditReceipts(repo, 20, 'delivery_profile_feedback')).toHaveLength(0)
  expect(profiles.read('github', repo, ['writer'])).toMatchObject([{ merged: 1 }])
})

it('pages durable feedback across audit eviction and never acknowledges unknown, foreign or repeated IDs', async () => {
  const { bridge } = await setup()
  const consumerId = 'test-reader'
  bridge.updateFeatureFlags({ deliveryClosureAssetFeedback: true })
  for (let n = 1; n <= 3; n++) {
    bridge.slotAdapters.runDeliveryClosureFeedback({ source: 'github', repoKey: n === 3 ? 'other/widgets' : repo,
      prNumber: n, outcome: 'merged', authorLogin: 'writer', reviewerLogins: ['alice'], operatorLogin: 'alice',
      headSha: 'head', confirmedByMaintainer: false })
  }
  for (let i = 0; i < 502; i++) bridge.stateStore.saveAuditReceipt(repo, { receiptId: 'audit-' + i })
  const opts = { consumerId, onlyUnacked: true, limit: 1 }
  const first = bridge.listDeliveryFeedback(opts)
  expect(first.unackedCount).toBe(2)
  expect(first.nextCursor).toBeGreaterThan(0)
  const id = first.items[0]!.receiptId
  const ack = () => bridge.ackDeliveryFeedback({ consumerId, receiptIds: [id, id, 'unknown', 'delivery:github:other/widgets:3:head:merged'] })
  expect(ack().ackedCount).toBe(1)
  expect(ack().ackedCount).toBe(0)
  const second = bridge.listDeliveryFeedback({ ...opts, cursor: first.nextCursor })
  expect(second.items[0]!.receiptId).not.toBe(id)
  expect(second.unackedCount).toBe(1)
  expect(bridge.listDeliveryFeedback({ ...opts, repoKey: 'other/widgets' }).items).toEqual([])
  expect(bridge.listDeliveryFeedback({ consumerId: 'other' }).unackedCount).toBe(2)
})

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

it('requires bound operator permissions for both delivery endpoints and isolates consumer acknowledgements', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'profile-http-'))
  const store = new Store(join(dir, 'http.sqlite'))
  store.saveSettings(SettingsSchema.parse({ sources: { gitcode: { enabled: true, config: { repository: repo } } } }))
  const bridge = new PolicyEngineBridge({ store, getRepository: () => repo, initialSourceMode: 'hybrid',
    featureFlags: { deliveryClosureAssetFeedback: true } })
  cleanup.push(() => { bridge.dispose(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  bridge.applyPatchAndSyncSettings({ service: { rbac: { admins: ['admin-ops'] } } }, 'admin-ops')
  const req = makeHttpHarness(store, bridge)
  const path = 'policy/delivery-feedback'
  vi.stubEnv('COMMUNITY_PANEL_OPERATOR_LOGIN', undefined)
  expect((await req('GET', path)).status).toBe(403)
  expect((await req('POST', path + '/ack', { receiptIds: ['x'] })).status).toBe(403)
  vi.stubEnv('COMMUNITY_PANEL_OPERATOR_LOGIN', 'admin-ops')
  expect((await req('GET', path + '?repoKey=other/widgets')).status).toBe(403)
  expect((await req('POST', path + '/ack', { repoKey: 'other/widgets', receiptIds: ['x'] })).status).toBe(403)
  bridge.slotAdapters.runDeliveryClosureFeedback({ repoKey: repo, source: 'github', prNumber: 77,
    headSha: 'abc', authorLogin: 'dev', reviewerLogins: ['alice'], confirmedByMaintainer: false,
    operatorLogin: 'alice', outcome: 'merged' })
  const read = await req('GET', path + '?consumerId=a&onlyUnacked=true')
  expect(read.status, JSON.stringify(read.json)).toBe(200)
  expect(read.json.unackedCount).toBe(1)
  const ack = await req('POST', path + '/ack', { repoKey: repo, consumerId: 'a', receiptIds: [read.json.items[0].receiptId] })
  expect(ack.json.ackedCount).toBe(1)
  expect((await req('GET', path + '?consumerId=a&onlyUnacked=true')).json.unackedCount).toBe(0)
  expect((await req('GET', path + '?consumerId=b&onlyUnacked=true')).json.unackedCount).toBe(1)
})
