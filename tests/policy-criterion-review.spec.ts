import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { registerCommunityHttp, registerHttp, type HttpHost } from '../src/app/http.ts'
import { PolicyEngineBridge } from '../src/app/policy-engine-bridge.ts'
import { canReviewCriterionCandidate } from '../src/app/policy-state-store.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'

const loginKey = 'COMMUNITY_PANEL_OPERATOR_LOGIN'
const repoKey = 'cann/ops-nn'
const proposal = {
  repoKey, subStoreId: 'criterion.code_review_rule', slotId: 'pr.code-review',
  sourcePlugin: 'review', summary: 'Review operator boundary cases',
} as const
afterEach(() => vi.unstubAllEnvs())

/** Real routing, compiled policy and SQLite. No platform requests or listeners. */
function panel(login?: string, multi = false) {
  vi.stubEnv(loginKey, login)
  const dir = mkdtempSync(join(tmpdir(), 'sa-criterion-'))
  const store = new Store(join(dir, 'policy.sqlite'))
  const engine = new PolicyEngineBridge({ store, getRepository: () => repoKey, initialSourceMode: 'hybrid' })
  onTestFinished(() => { engine.dispose(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  engine.applyPatchAndSyncSettings({ service: { rbac: { admins: ['ops'], maintainers: ['alice'] } } }, 'owner')
  type Handler = (req: unknown, res: unknown) => Promise<void>
  let handler: Handler
  const webServer = { host: '127.0.0.1', port: 3082, register(route: { handler: Handler }) {
    handler = route.handler
    return () => {}
  } }
  const host = { store, policyEngine: engine } as HttpHost
  if (multi) registerCommunityHttp({ webServer } as never, {
    ready: Promise.resolve(), resolveHost: () => host, listProjects: () => [{ id: 'default', running: true }],
  } as never)
  else registerHttp({ webServer } as never, host)
  async function call(path: string, body?: unknown, operator?: string, csrf = true) {
    let status = 0, text = ''
    await handler({
      method: body === undefined ? 'GET' : 'POST', url: '/orchestrator/api/policy/' + path,
      headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': csrf ? '1' : undefined, 'x-dsh-operator': operator },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
      },
    }, { writeHead(code: number) { status = code }, end(data: string) { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
  return { call, store, engine }
}

it('never allows a header, body login or local-owner fallback to stand in for a reviewer', async () => {
  const { engine, call } = panel()
  const row = engine.proposeCriterionCandidate(proposal)
  for (const action of ['confirm', 'reject']) {
    const path = 'criteria/' + row.candidateId + '/' + action
    expect((await call(path, {})).status).toBe(403)
    expect((await call(path, { operatorLogin: 'alice' })).status).toBe(403)
    expect((await call(path, {}, 'alice')).status).toBe(403)
  }
  expect(engine.getCriterionCandidate(row.candidateId)?.status).toBe('pending')
  expect((await call('criteria/propose', { ...proposal, repoKey: 'cann/unbound' })).status).toBe(403)
  expect((await call('criteria/propose', { ...proposal, slotId: 'pr.ci-orchestrator' })).status).toBe(400)
  expect((await call('criteria/propose', { ...proposal, subStoreId: 'profile.contributor' })).status).toBe(400)
  expect((await call('criteria/propose', { ...proposal, slotId: 'unknown' })).status).toBe(400)
  expect((await call('criteria/propose', proposal)).body.candidate).toMatchObject({ status: 'pending', repoKey })
})

it('checks the target repository, exact decision and reviewer, and settles only once under contention', async () => {
  const { engine, call } = panel('alice')
  const row = engine.proposeCriterionCandidate(proposal)
  const path = 'criteria/' + row.candidateId
  const other = engine.proposeCriterionCandidate({ ...proposal, repoKey: 'other/repo' })
  expect((await call('criteria/' + other.candidateId + '/confirm', {})).status).toBe(403)
  expect((await call(path + '/confirm', { repoKey: 'other/repo' })).status).toBe(404)
  expect((await call(path + '/confirm', { operatorLogin: 'someone' })).status).toBe(403)
  expect((await call(path + '/confirm', {}, 'someone')).status).toBe(403)
  expect((await call(path + '/confirm', '{')).status).toBe(400)
  expect((await call('criteria?status=pending')).body.reviewableIds).toEqual([row.candidateId])
  const results = await Promise.all([call(path + '/confirm', { repoKey }), call(path + '/reject', { repoKey })])
  expect(results.map(result => result.status).sort()).toEqual([200, 409])
  const winner = engine.getCriterionCandidate(row.candidateId)
  expect(winner?.confirmedBy).toBe('alice')
  expect((await call(path + '/confirm', {})).status).toBe(409)
  expect(engine.getCriterionCandidate(row.candidateId)).toEqual(winner)
  expect((await call('feature-flags', { strictWriteLeaseGuard: true })).status).toBe(403)
})

it('a rejected criterion cannot be confirmed later, and its content cannot change behind the review page', async () => {
  const { engine, call } = panel('alice')
  const row = engine.proposeCriterionCandidate({ ...proposal, candidateId: 'same' })
  expect(() => engine.proposeCriterionCandidate({ ...proposal, candidateId: 'same', summary: 'replacement' })).toThrow()
  expect(() => engine.proposeCriterionCandidate({ ...proposal, candidateId: 'same', repoKey: 'other/repo' })).toThrow()
  expect(engine.getCriterionCandidate('same')).toEqual(row)
  expect((await call('criteria/same/reject', {})).status).toBe(200)
  expect((await call('criteria/same/confirm', {})).status).toBe(409)
  expect(engine.getCriterionCandidate('same')).toMatchObject({ status: 'rejected', confirmedBy: 'alice' })
})

it('a directory committer needs all concrete paths, observers and unrelated administrators cannot sign', () => {
  const { engine } = panel()
  const row = engine.proposeCriterionCandidate(proposal)
  const compiled = engine.getCompiled(repoKey)
  const scoped = {
    ...compiled,
    admission: { ...compiled.admission,
      ownersMap: new Map([['ops', ['bob']], ['ops/other', ['sam']]]),
      candidateCommitters: [{ gitcodeId: 'observer', mentor: 'alice', paths: ['**'], expiresAt: '2099-12-01T00:00:00Z', source: 'repo_policy' as const }],
    },
  }
  const can = (login: string, scopePaths: string[]) => canReviewCriterionCandidate(scoped, { ...row, scopePaths }, login)
  expect(can('bob', ['ops/main.cc', 'ops/include/file.h'])).toBe(true)
  for (const paths of [[], ['ops/main.cc', 'ops/other/private.cc'], ['ops/../private.txt'], ['ops/**']]) {
    expect(can('bob', paths)).toBe(false)
  }
  for (const login of ['ops', 'observer', 'dev']) expect(can(login, ['ops/main.cc'])).toBe(false)
  expect(can('alice', [])).toBe(true)
  expect(canReviewCriterionCandidate(scoped, { ...row, repoKey: 'other/repo' }, 'alice')).toBe(false)
})

it('an admin can persist only explicitly set flags, while an unrelated environment override stays transient', async () => {
  vi.stubEnv('COMMUNITY_ENABLE_SANDBOX_REPRO', 'true')
  const { engine, call, store } = panel('ops')
  expect(engine.getFeatureFlags().sandboxReproExecution).toBe(true)
  for (const patch of [{}, { strictWriteLeaseGuard: 'false' }, { unknown: true }]) {
    expect((await call('feature-flags', patch)).status).toBe(400)
  }
  expect((await call('feature-flags', { strictWriteLeaseGuard: true })).body.flags).toMatchObject({
    strictWriteLeaseGuard: true, sandboxReproExecution: true,
  })
  expect(store.get(KV.policyEngine.featureFlags)).toEqual({ strictWriteLeaseGuard: true })
  expect((await call('feature-flags', { strictWriteLeaseGuard: false })).status).toBe(200)
  expect(store.get(KV.policyEngine.featureFlags)).toEqual({ strictWriteLeaseGuard: false })
  expect((await call('audit')).body.canEditFeatureFlags).toBe(true)
})


it.each([false, true])('enforces the host-bound operator on drafts, takeovers and policy edits even without live checks (multi=%s)', async multi => {
  const { call, engine } = panel('alice', multi)
  expect(engine.getFeatureFlags().livePlatformPermissionCheck).toBe(false)
  expect((await call('access')).body).toMatchObject({ principal: 'alice', owner: false, role: 'maintainer' })
  expect((await call('access?operator=owner')).status).toBe(403)
  expect((await call('apply-patch', { patch: {} })).status).toBe(403)
  engine.stateStore.enqueueDraft({
    draftId: 'review', actionId: 'action', kind: 'post_comment', status: 'pending', repoKey,
    createdAt: new Date().toISOString(), routedMaintainers: ['alice'],
    payload: { op: 'comment', source: 'github', targetNumber: 15, body: 'Review' },
  })
  const resolve = (operatorLogin: string, header?: string) => call('drafts/review/resolve', { decision: 'rejected', operatorLogin }, header)
  expect((await resolve('ops')).status).toBe(403)
  expect((await resolve('alice', 'owner')).status).toBe(403)
  expect(engine.listDrafts('pending')).toHaveLength(1)
  expect((await resolve('alice')).body.ok).toBe(true)
  expect(engine.listDrafts('rejected')[0]?.resolvedBy).toBe('alice')
  const takeover = { ticketId: 'issue-15', action: 'start', operatorLogin: 'ops' }
  expect((await call('takeover', takeover)).status).toBe(403)
  expect(engine.isTicketTakenOver(takeover.ticketId)).toBe(false)
  expect((await call('takeover', { ...takeover, operatorLogin: 'alice' })).body.session).toMatchObject({ operatorLogin: 'alice' })
})

it('keeps the unbound local console compatible while disallowing live draft actions and bound owner impersonation', async () => {
  const { call, engine } = panel()
  expect((await call('access')).body).toMatchObject({ owner: true })
  engine.updateFeatureFlags({ livePlatformPermissionCheck: true })
  expect((await call('drafts/review/resolve', { decision: 'approved', operatorLogin: 'alice' })).status).toBe(403)
  vi.stubEnv(loginKey, 'owner')
  expect((await call('access')).status).toBe(403)
})

it.each([false, true])('protects flags and criteria by CSRF, role and the server-selected protected branch (multi=%s)', async multi => {
  const { call } = panel('ops', multi)
  const flags = (await call('feature-flags')).body.flags as Record<string, boolean>
  expect(Object.values(flags)).toEqual(Array(10).fill(false))
  expect((await call('audit')).body.featureFlags).toEqual(flags)
  for (const key of Object.keys(flags)) {
    expect((await call('feature-flags', { [key]: true })).body.flags).toMatchObject({ [key]: true })
    expect((await call('feature-flags', { [key]: false })).body.flags).toEqual(flags)
  }
  for (const path of ['feature-flags', 'criteria', 'criteria/propose', 'criteria/id/confirm', 'criteria/id/reject']) {
    expect((await call(path, {}, undefined, false)).status).toBe(403)
    expect((await call(path, undefined, undefined, false)).status).toBe(403)
  }
  expect((await call('refresh', { targetBranch: 'unmerged', baselineCommitSha: 'pr-head' })).status).toBe(400)
  expect((await call('apply-patch', { repoKey: 'not/bound', patch: {} })).status).toBe(403)
  vi.stubEnv(loginKey, 'stranger')
  expect((await call('feature-flags')).status).toBe(403)
  expect((await call('criteria/propose', proposal)).status).toBe(403)
})
