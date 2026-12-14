import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { PolicyEngineBridge } from '../src/app/policy-engine-bridge.ts'
import { SqlitePolicyStateStore } from '../src/app/policy-state-store.ts'
import { Store } from '../src/app/store.ts'
import { ForgeRegistry, type Forge } from '../src/hosting/forge.ts'
import { GithubForge } from '../src/hosting/github-forge.ts'
import { GitcodeForge } from '../src/hosting/gitcode-forge.ts'
import { GitcodeClient } from '../src/hosting/gitcode-api.ts'
import type { Commands } from '../src/infra/commands.ts'

const repoKey = 'project/repo'

function createHost() {
  const dir = mkdtempSync(join(tmpdir(), 'sa-live-rbac-'))
  const store = new Store(join(dir, 'policy.sqlite'))
  const writes = vi.fn(async () => {})
  const permission = vi.fn(async (_login: string) => true)
  const forge = {
    source: 'github', hostLabel: 'GitHub', repository: repoKey, login: 'robot',
    load: async (number: number) => ({ number, state: 'open', user: { login: 'author' }, labels: [], assignees: [] }),
    hasRepositoryWrite: permission, closeIssue: writes, closePull: writes, comment: writes,
    merge: async () => { await writes(); return { merged: true } },
    maintainers: async () => '- @alice',
    changedPaths: async () => ['src/foo.ts'],
  } as unknown as Forge
  const registry = new ForgeRegistry({ github: () => forge })
  const engine = new PolicyEngineBridge({ store, getRepository: () => repoKey, getForges: () => registry })
  onTestFinished(() => { engine.dispose(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  engine.applyPatchAndSyncSettings({ service: { rbac: { maintainers: ['alice'] } } }, 'owner')
  const state = new SqlitePolicyStateStore(store.db)
  function draft(id: string, source: string, repo = repoKey, blocking = false, ticketId?: string) {
    state.enqueueDraft({
      draftId: id, ticketId, repoKey: repo, actionId: id, kind: 'post_comment', routedMaintainers: ['alice'],
      ...(blocking ? { scenarioId: 'intake_coarse_screening' as const } : {}),
      status: 'pending', createdAt: new Date().toISOString(),
      payload: { source, op: 'comment', body: 'Reviewed.', targetNumber: 15, isPull: true },
    })
  }
  return { engine, forge, writes, permission, draft }
}

it('reads the permission for the exact platform actor, not a roster mention, cached result or the bot account', async () => {
  const api = vi.fn().mockResolvedValueOnce({ permission: 'write', user: { login: 'Alice' } })
    .mockResolvedValueOnce({ permission: 'read', user: { login: 'alice' } })
    .mockResolvedValueOnce({ permission: 'admin', user: { login: 'robot' } })
  const github = new GithubForge(() => ({ api } as unknown as Commands))
  expect(await github.hasRepositoryWrite('alice')).toBe(true)
  expect(await github.hasRepositoryWrite('alice')).toBe(false)
  expect(await github.hasRepositoryWrite('alice')).toBe(false)
  expect(api).toHaveBeenCalledWith(expect.anything(), 'collaborators/alice/permission')

  const responses = [
    { permission: 'push', user: { login: 'Alice' } },
    { permission: 'push', user: { login: 'alice' } },
    { permission: 'push' },
  ]
  const fetch = vi.fn(async (_url: string) => Response.json(responses.shift()))
  const gitcode = new GitcodeForge(new GitcodeClient({ owner: 'project', repo: 'repo', token: 'test', fetch: fetch as typeof globalThis.fetch }), 'robot')
  expect(await gitcode.hasRepositoryWrite('Alice')).toBe(true)
  expect(await gitcode.hasRepositoryWrite('Alice')).toBe(false)
  expect(await gitcode.hasRepositoryWrite('Alice')).toBe(false)
  expect(String(fetch.mock.calls[0]?.[0])).toContain('/repos/project/repo/collaborators/Alice/permission')
})

it('the live switch enforces fresh high-risk grants even in observe mode, failing closed on revocation or errors', async () => {
  const { engine, forge, permission, writes } = createHost()
  expect(engine.wrapForge(forge)).toBe(forge)
  expect(permission).not.toHaveBeenCalled()
  engine.updateFeatureFlags({ livePlatformPermissionCheck: true })
  const gated = engine.wrapForge(forge)
  const run = (actor: string) => engine.withExplicitMandate(actor, { targetNumber: 15 }, () => gated.closeIssue(15))
  await run('alice')
  permission.mockResolvedValueOnce(false)
  await run('alice')
  expect(engine.latestEgressForRelay({ source: 'github', place: 'issue', number: 15 }))
    .toMatchObject({ deliveryState: 'intercepted', reason: 'ACTOR_PERMISSION_REVOKED' })
  permission.mockRejectedValueOnce(new Error('platform unavailable'))
  await run('alice')
  expect(engine.latestEgressForRelay({ source: 'github', place: 'issue', number: 15 }))
    .toMatchObject({ deliveryState: 'intercepted', reason: 'ACTOR_PERMISSION_REVOKED' })
  await run('unrelated')
  expect(engine.auditView().intercepts.filter(i => i.reason === 'ACTOR_PERMISSION_REVOKED')).toHaveLength(3)
  expect(permission).toHaveBeenCalledTimes(3)
  expect(writes).toHaveBeenCalledTimes(1)
  engine.updateFeatureFlags({ livePlatformPermissionCheck: false })
  await run('alice')
  expect(permission).toHaveBeenCalledTimes(3)
})

it('limits author self-service to the original target and rechecks current authorship', async () => {
  const { engine, forge, writes } = createHost()
  engine.updateFeatureFlags({ livePlatformPermissionCheck: true })
  const gated = engine.wrapForge(forge)
  const self = { targetNumber: 15, isPull: true, authorSelfService: true }
  await engine.withExplicitMandate('author', self, () => gated.closePull(15))
  await engine.withExplicitMandate('author', self, () => gated.closePull(16))
  await engine.withExplicitMandate('alice', self, () => gated.closePull(15))
  expect((await engine.withExplicitMandate('author', self, () => gated.merge(15))).merged).toBe(false)
  expect(engine.auditView().intercepts.filter(i => i.reason === 'ACTOR_PERMISSION_REVOKED')).toHaveLength(3)
  expect(writes).toHaveBeenCalledTimes(1)
})

it('never falls back to a different platform and keeps an unverifiable delivery pending until an authorized retry', async () => {
  const { engine, permission, writes, draft } = createHost()
  engine.updateFeatureFlags({ livePlatformPermissionCheck: true })
  draft('unavailable', 'gitcode')
  draft('available', 'github')
  const approve = (draftId: string) => engine.resolveDraft({ draftId, decision: 'approved', operatorLogin: 'alice' })
  expect((await approve('unavailable')).ok).toBe(false)
  expect(permission).not.toHaveBeenCalled()
  permission.mockRejectedValueOnce(new Error('timeout'))
  expect((await approve('available')).code).toBe('LIVE_PERMISSION_UNVERIFIED')
  expect(engine.listDrafts('pending')).toHaveLength(2)
  expect(writes).not.toHaveBeenCalled()
  expect((await approve('available')).ok).toBe(true)
  expect(writes).toHaveBeenCalledTimes(1)
  expect(engine.listDrafts('pending').map(d => d.draftId)).toEqual(['unavailable'])
})

it('uses the authenticated gateway operator for a live draft, refusing malformed decisions and revoked grants', async () => {
  const { engine, permission, writes, draft, forge } = createHost()
  engine.updateFeatureFlags({ livePlatformPermissionCheck: true })
  draft('gateway-action', 'github')
  const path = existsSync(new URL('../packages/mcp-gateway/src/index.ts', import.meta.url))
    ? '../packages/mcp-gateway/src/index.ts'
    : '../../packages/mcp-gateway/src/index.ts'
  const { createSaPolicyEngineBridgeGatewayHost, CommunityMcpGatewayService, GitcodeIdentityResolver,
    createGatewayRequestHandler, McpProtocolDispatcher } = await import(new URL(path, import.meta.url).href)
  const host = createSaPolicyEngineBridgeGatewayHost({
    policyEngine: engine, getRepository: () => repoKey, getPrimarySource: () => 'github', getForge: () => forge,
  })
  const auth = new GitcodeIdentityResolver({ repository: repoKey, platform: 'github', verifyGithubPatWithApi: async (pat: string) => ({
    login: pat === 'alice-token' ? 'alice' : 'outsider',
  }) })
  const service = new CommunityMcpGatewayService({ host, auth })
  const handler = createGatewayRequestHandler({ service, dispatcher: new McpProtocolDispatcher(service) })
  async function post(token: string, decision?: string) {
    const req = Object.assign(Readable.from([JSON.stringify({ operatorLogin: 'forged', decision })]), {
      method: 'POST', url: '/gateway/api/maintainer/drafts/gateway-action',
      headers: { host: '127.0.0.1:3088', authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    })
    let status = 0
    let raw = ''
    await handler(req, {
      writeHead(code: number) { status = code; return this },
      setHeader() { return this },
      end(chunk?: string) { raw = chunk ?? '' },
    })
    return { status, raw }
  }
  expect((await post('alice-token')).status).toBe(400)
  expect((await post('alice-token', 'reject')).status).toBe(400)
  expect((await post('outsider-token', 'approve')).status).toBe(403)
  expect(permission).not.toHaveBeenCalled()
  permission.mockResolvedValueOnce(false)
  const denied = await post('alice-token', 'approve')
  expect(denied.status, denied.raw).toBeGreaterThanOrEqual(400)
  expect(permission, denied.raw).toHaveBeenCalledWith('alice')
  expect(writes).not.toHaveBeenCalled()
  expect(engine.listDrafts('pending')).toHaveLength(1)
  const approved = await post('alice-token', 'approve')
  expect(approved.status, approved.raw).toBe(200)
  expect(writes).toHaveBeenCalledTimes(1)
  expect(engine.listDrafts('approved')[0]?.resolvedBy).toBe('alice')
})


it('keeps blocking drafts pending after revocation even when rejection or a private override would resume the workflow', async () => {
  const { engine, permission, writes, draft } = createHost()
  engine.updateFeatureFlags({ livePlatformPermissionCheck: true })
  draft('block', 'github', repoKey, true)
  const input = { draftId: 'block', operatorLogin: 'alice' }
  permission.mockResolvedValue(false)
  expect((await engine.resolveDraft({ ...input, decision: 'rejected' })).code).toBe('LIVE_PERMISSION_UNVERIFIED')
  expect((await engine.resolveDraft({
    ...input, decision: 'approved', override: { outcome: 'allow_bypass', skipPublicWrite: true },
  })).code).toBe('LIVE_PERMISSION_UNVERIFIED')
  expect(engine.listDrafts('pending')).toHaveLength(1)
  expect(permission).toHaveBeenCalledTimes(2)
  permission.mockResolvedValue(true)
  expect(await engine.resolveDraft({ ...input, decision: 'rejected' })).toMatchObject({ ok: true, unblockedGate: true })
  expect(writes).not.toHaveBeenCalled()
})

it('freezes queued drafts by ticket or target, even if takeover begins during permission verification', async () => {
  const { engine, permission, writes, draft } = createHost()
  const target = 'community:pr:15'
  const ticket = 'worker-15'
  draft('review', 'github', repoKey, true, ticket)
  const resolve = (decision: 'approved' | 'rejected') => engine.resolveDraft({ draftId: 'review', decision, operatorLogin: 'alice' })
  engine.beginTakeover(ticket, 'alice')
  expect((await resolve('approved')).code).toBe('TAKEOVER_ACTIVE')
  engine.reconcileTakeover(ticket, { operatorLogin: 'alice' })
  engine.resumeTakeover(ticket, 'alice')
  engine.startTakeover(target, 'alice')
  expect((await resolve('rejected')).code).toBe('TAKEOVER_ACTIVE')
  engine.resumeTakeover(target, 'alice')
  engine.updateFeatureFlags({ livePlatformPermissionCheck: true })
  permission.mockImplementationOnce(async () => { engine.startTakeover(target, 'alice'); return true })
  expect((await resolve('approved')).code).toBe('TAKEOVER_ACTIVE')
  expect(writes).not.toHaveBeenCalled()
  expect(engine.listDrafts('pending')).toHaveLength(1)
  engine.resumeTakeover(target, 'alice')
  expect((await resolve('approved')).ok).toBe(true)
  expect(writes).toHaveBeenCalledTimes(1)
})

it('confines ordinary workers and refuses ambiguous repo-strict cross-platform writes', async () => {
  const { engine, forge, writes } = createHost()
  expect(engine.resolveSessionPermissionPreset('worker')).toBe('workspace-write')
  engine.setSourceMode('repo-strict')
  engine.updateFeatureFlags({ livePlatformPermissionCheck: true })
  const gated = engine.wrapForge(forge)
  engine.wrapForge({ ...forge, source: 'gitcode', hostLabel: 'GitCode' })
  expect(engine.isAmbiguousRepository(repoKey)).toBe(true)
  await engine.withExplicitMandate('alice', { targetNumber: 15 }, () => gated.closeIssue(15))
  expect(writes).not.toHaveBeenCalled()
})

it('invalidates stale executors and never borrows an unscoped executor for a repository', async () => {
  const { engine } = createHost()
  engine.updateFeatureFlags({ thirdPartySlotManifestLoader: true })
  const slots = engine.slotAdapters
  const manifest = { pluginId: 'reference-review', slotId: 'pr.code-review', version: '1.0.0',
    requiresWriteToken: false, readsFrom: [], writesTo: [] } as const
  const executor = vi.fn(async () => 'extension')
  const run = () => slots.executeSlotWithFallback({ repoKey, slotId: manifest.slotId, payload: {}, fallback: () => 'builtin' })
  slots.registerThirdPartyPluginManifest(manifest)
  slots.registerThirdPartySlotExecutor({ ...manifest, executor })
  slots.registerThirdPartyPluginManifest(manifest, repoKey)
  expect((await run()).output).toBe('builtin')
  slots.registerThirdPartySlotExecutor({ ...manifest, repoKey, executor })
  expect((await run()).output).toBe('extension')
  const pending = run()
  slots.registerThirdPartyPluginManifest({ ...manifest, version: '2.0.0' }, repoKey)
  expect((await pending).output).toBe('builtin')
  expect((await run()).output).toBe('builtin')
  expect(executor).toHaveBeenCalledTimes(2)
})
