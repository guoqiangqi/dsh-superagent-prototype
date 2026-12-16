import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CannProfileEnhancer } from '../src/enhancers/cann-profile-bridge.ts'

const workItem = { platform: 'gitcode', repository: 'fixtures/widgets', kind: 'pr' as const, number: 24,
  author: 'writer', title: 'Update widget', body: '', changedFiles: ['widget/core.ts'] }

test('live trust resolves the correct platform and repository and never uses bundled samples', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-profile-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'profiles.json')
  writeFileSync(path, JSON.stringify({ synced_at: new Date().toISOString(), repositories: {
    [workItem.repository]: { profiles: [{ handle: workItem.author, personal_banned: true }] },
  } }))
  const enhancer = new CannProfileEnhancer({ liveMode: true, contributorStorePath: path, githubContributorStorePath: '' })
  assert.equal((await enhancer.evaluateContributor(workItem))?.redlineTriggered, true)
  assert.equal(await enhancer.evaluateContributor({ ...workItem, platform: 'github' }), undefined)
  assert.equal(await enhancer.evaluateContributor({ ...workItem, repository: 'fixtures/unrelated' }), undefined)
  const github = await enhancer.evaluateContributor({ ...workItem, platform: 'github', inlineProfile: { handle: workItem.author } })
  assert.equal(github?.redlineTriggered, false)
  assert.equal(github?.coldStartProtected, true)
  assert.equal(github?.radarDimensions?.length, 4)

  const live = new CannProfileEnhancer({ liveMode: true })
  assert.equal(await live.evaluateContributor(workItem), undefined)
  assert.equal(await live.evaluateTriage({ workItem }), undefined)
})

test('inline roster changes invalidate cached workload and file scope for the same PR', async () => {
  const enhancer = new CannProfileEnhancer({ liveMode: true })
  const profiles = [
    { handle: 'owner', role: 'committer', owned_paths: ['widget/**'], open_prs_reviewing: 1 },
    { handle: 'other', role: 'committer', owned_paths: ['other/**'], open_prs_reviewing: 1 },
  ]
  const inlineRoster = { scope: { maintainers: [], committers: ['owner', 'other'] }, candidateCommitters: [], profiles }
  const first = await enhancer.evaluateTriage({ workItem, inlineRoster })
  assert.equal(first?.recommendedPrimary[0]?.handle, 'owner')
  const changed = await enhancer.evaluateTriage({ workItem: { ...workItem, changedFiles: ['other/core.ts'] }, inlineRoster })
  assert.equal(changed?.recommendedPrimary[0]?.handle, 'other')
  const loaded = await enhancer.evaluateTriage({ workItem, inlineRoster: { ...inlineRoster,
    profiles: profiles.map(row => ({ ...row, open_prs_reviewing: 18 })), rosterCommitSha: 'a'.repeat(40) } })
  assert.equal(loaded?.rosterCommitSha, 'a'.repeat(40))
  assert.equal(loaded?.recommendedPrimary[0]?.workloadSnapshot?.openPrsReviewing, 18)
})

test('twin demo stage repo slugs map read-only ONLY via explicit repoAliases or CANN_PROFILE_REPO_ALIASES_JSON', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-twin-alias-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'cann-profiles.json')
  writeFileSync(path, JSON.stringify({
    synced_at: new Date().toISOString(),
    repositories: {
      'cann/ops-nn': {
        profiles: [{ handle: 'wangpengbo26', total_prs_submitted: 15, closed_prs_total: 15, merged_prs_count: 15, first_pass_ci_rate: 1 }],
      },
      'ascend-demo/mindspeed': {
        profiles: [{ handle: 'prod_demo_org_user', personal_banned: true }],
      },
    },
  }))

  // 1. Without explicit aliases, `oss-compass-cann-demo/ops-nn-stage-b` is NOT rewritten, while `ascend-demo/mindspeed` matches its own entry (`P1-8`)
  const defaultEnhancer = new CannProfileEnhancer({ liveMode: true, contributorStorePath: path, githubContributorStorePath: '' })
  const unmapped = await defaultEnhancer.evaluateContributor({
    platform: 'gitcode',
    repository: 'oss-compass-cann-demo/ops-nn-stage-b',
    kind: 'pr',
    number: 9,
    author: 'wangpengbo26',
    title: 'Fix ForeachAdd tail block',
    body: '',
    changedFiles: ['ops/foreach_add.cc'],
  })
  assert.equal(unmapped, undefined)

  const prodDemoOrg = await defaultEnhancer.evaluateContributor({
    platform: 'gitcode',
    repository: 'ascend-demo/mindspeed',
    kind: 'pr',
    number: 3,
    author: 'prod_demo_org_user',
    title: 'Test',
    body: '',
    changedFiles: ['mindspeed/core.py'],
  })
  assert.equal(prodDemoOrg?.redlineTriggered, true)

  // 2. Explicit `repoAliases` maps ONLY the configured twin stage repository
  const aliasedEnhancer = new CannProfileEnhancer({
    liveMode: true,
    contributorStorePath: path,
    githubContributorStorePath: '',
    repoAliases: { 'oss-compass-cann-demo/ops-nn-stage-b': 'cann/ops-nn' },
  })
  const res = await aliasedEnhancer.evaluateContributor({
    platform: 'gitcode',
    repository: 'oss-compass-cann-demo/ops-nn-stage-b',
    kind: 'pr',
    number: 9,
    author: 'wangpengbo26',
    title: 'Fix ForeachAdd tail block',
    body: '',
    changedFiles: ['ops/foreach_add.cc'],
  })
  assert.equal(res?.redlineTriggered, false)
  assert.equal(res?.trustScore, 100)

  // 3. When the external JSON snapshot already has an authoritative record for (repo, author),
  // a sparse local inlineProfile must NOT clobber the snapshot history.
  const preserved = await aliasedEnhancer.evaluateContributor({
    platform: 'gitcode',
    repository: 'oss-compass-cann-demo/ops-nn-stage-b',
    kind: 'pr',
    number: 10,
    author: 'wangpengbo26',
    title: 'Fix ForeachAdd',
    body: '',
    changedFiles: ['ops/foreach_add.cc'],
    inlineProfile: { handle: 'wangpengbo26', total_prs_submitted: 0, closed_prs_total: 0, merged_prs_count: 0 },
  })
  assert.equal(preserved?.trustScore, 100)

  // 4. Opt-in CANN_PROFILE_AUTHOR_ALIASES_FILE maps a demo contributor handle read-only to a real snapshot profile
  // and immediately invalidates cache when the file updates.
  const aliasFile = join(dir, 'author-aliases.json')
  writeFileSync(aliasFile, JSON.stringify({ 'compass-contributor-test': 'wangpengbo26' }))
  const prevFileEnv = process.env.CANN_PROFILE_AUTHOR_ALIASES_FILE
  process.env.CANN_PROFILE_AUTHOR_ALIASES_FILE = aliasFile
  try {
    const hotAliased = new CannProfileEnhancer({
      liveMode: true,
      contributorStorePath: path,
      githubContributorStorePath: '',
      repoAliases: { 'oss-compass-cann-demo/ops-nn-stage-b': 'cann/ops-nn' },
      cacheTtlMs: 300_000,
    })
    const demoReq = {
      platform: 'gitcode',
      repository: 'oss-compass-cann-demo/ops-nn-stage-b',
      kind: 'issue' as const,
      number: 41,
      author: 'compass-contributor-test',
      title: 'Demo issue',
      body: '',
      inlineProfile: { handle: 'compass-contributor-test', total_prs_submitted: 0, closed_prs_total: 0, merged_prs_count: 0 },
    }
    const mapped = await hotAliased.evaluateContributor(demoReq)
    assert.equal(mapped?.trustScore, 100)
    // Clearing the alias file immediately falls back to local inlineProfile without waiting for TTL.
    writeFileSync(aliasFile, JSON.stringify({}))
    const unaliased = await hotAliased.evaluateContributor(demoReq)
    assert.equal(unaliased?.coldStartProtected, true)
  } finally {
    if (prevFileEnv === undefined) delete process.env.CANN_PROFILE_AUTHOR_ALIASES_FILE
    else process.env.CANN_PROFILE_AUTHOR_ALIASES_FILE = prevFileEnv
  }
})

test('3088 gateway HTTP handler rejects text/plain and form-urlencoded simple-CORS POST requests with 415 (B3)', async t => {
  const { createGatewayHttpServer } = await import('../src/http/gateway-http.ts')
  const { createThursdayDemoHost } = await import('../src/bridges/demo-scenario-host.ts')
  const { CommunityMcpGatewayService } = await import('../src/gateway/core-service.ts')
  const { GitcodeIdentityResolver } = await import('../src/auth/gitcode-identity.ts')

  const host = await createThursdayDemoHost()
  const auth = new GitcodeIdentityResolver({ repository: 'cann/ops-nn', allowDemoPersonas: true })
  const service = new CommunityMcpGatewayService({ host, auth })
  const srv = createGatewayHttpServer({ service, bindHost: '127.0.0.1' })
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()))
  t.after(async () => {
    srv.closeAllConnections?.()
    await new Promise<void>(resolve => srv.close(() => resolve()))
  })
  const port = (srv.address() as { port: number }).port

  const textPlainReset = await fetch(`http://127.0.0.1:${port}/gateway/api/demo/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '{}',
  })
  assert.equal(textPlainReset.status, 415)

  const formRpc = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'jsonrpc=2.0',
  })
  assert.equal(formRpc.status, 415)

  const emptyBeaconReset = await fetch(`http://127.0.0.1:${port}/gateway/api/demo/reset`, {
    method: 'POST',
  })
  assert.equal(emptyBeaconReset.status, 415)

  const crossSiteFetch = await fetch(`http://127.0.0.1:${port}/gateway/api/demo/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
    body: '{}',
  })
  assert.equal(crossSiteFetch.status, 403)
})
