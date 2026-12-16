import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExternalProfilePluginBridge, resolveUpstreamProfileRepoAlias } from '../src/app/profile-plugin-bridge.ts'

const repository = 'fixtures/widgets'
const work = { platform: 'gitcode', repository, itemType: 'pr' as const, number: 71, authorLogin: 'writer',
  title: 'Fix widget validation', body: 'Handle empty input', changedPaths: ['widget/check.ts'] }
const triage = { ...work, labels: ['widget'], candidateOwners: ['owner', 'writer', 'trainee', 'busy'] }
const storeKeys = ['CANN_CONTRIBUTOR_STORE_PATH', 'CANN_MAINTAINER_STORE_PATH',
  'CANN_GITHUB_CONTRIBUTOR_STORE_PATH', 'CANN_GITHUB_MAINTAINER_STORE_PATH']
let dir: string
function store(key: string, profiles: Record<string, unknown>) {
  const path = join(dir, key + '.json')
  writeFileSync(path, JSON.stringify({ synced_at: new Date().toISOString(), coverage: {
    repository, lookback_days: 30, truncated: false, endpoint_errors: 0,
  }, repositories: { [repository]: profiles } }))
  vi.stubEnv(key, path)
}

describe('SuperAgent → deterministic Python profile workers (no injected executors)', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'profile-worker-'))
    for (const key of storeKeys) vi.stubEnv(key, undefined)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  })

  it('uses the real work item, nested score, redline, cold-start and a platform-specific store', async () => {
    store('CANN_CONTRIBUTOR_STORE_PATH', { profiles: [{ handle: 'writer', confirmed_malicious_behavior: true }] })
    const bridge = new ExternalProfilePluginBridge()
    const result = await bridge.evaluateContributorTrust(work)
    expect(result).toMatchObject({ decision: 'intercept', queuePriority: 'rejected_at_gate', redlineTriggered: true,
      coldStart: false, pluginVersion: '0.3.0', authority: 'Hypothesis', egressMode: 'shadow',
      reviewDepthPolicy: 'determined_by_change_impact_only', talentCultivation: { eligibleForCandidateCommitter: false } })
    expect(result?.summary).toContain('#71')
    expect(result?.snapshotSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(result?.evaluationSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(await bridge.evaluateContributorTrust({ ...work, platform: 'github' })).toBeUndefined()
    expect(await bridge.evaluateContributorTrust({ ...work, repository: 'fixtures/unrelated' })).toBeUndefined()
    store('CANN_GITHUB_CONTRIBUTOR_STORE_PATH', { profiles: [{ handle: 'writer', total_prs_submitted: 20,
      closed_prs_total: 20, merged_prs_count: 20, first_pass_ci_rate: 1 }] })
    const other = await bridge.evaluateContributorTrust({ ...work, platform: 'github' })
    expect(other).toMatchObject({ decision: 'admit', trustScore: 100, redlineTriggered: false,
      talentCultivation: { eligibleForCandidateCommitter: true } })
    expect(await bridge.evaluateContributorTrust({ ...work, itemType: 'issue', authorLogin: 'newcomer' }))
      .toMatchObject({ decision: 'admit', trustScore: null, coldStart: true, redlineTriggered: false })
  })

  it('projects actual handles, keeps co-reviewers non-binding, excludes PR author and non-owners', async () => {
    const profile = { owned_paths: ['widget/**'], modules: ['widget'], open_issues_assigned: 0, open_prs_reviewing: 1,
      recent_2d_handled: 0, recent_7d_handled: 2, recent_30d_handled: 6 }
    store('CANN_MAINTAINER_STORE_PATH', {
      scope: { maintainers: ['owner', 'other'], committers: ['writer', 'busy'] },
      candidate_committers: [{ gitcode_id: 'trainee', mentor: 'owner', paths: ['widget/**'],
        started_at: '2020-01-01', expires_at: '2099-12-31', source: 'sig_roster' }],
      profiles: [
        { ...profile, handle: 'owner', role: 'maintainer' },
        { ...profile, handle: 'other', role: 'maintainer' },
        { ...profile, handle: 'writer', role: 'committer' },
        { ...profile, handle: 'busy', role: 'committer', open_prs_reviewing: 24, recent_2d_handled: 50, recent_7d_handled: 95 },
        { ...profile, handle: 'trainee', role: 'candidate_committer' },
      ],
    })
    const bridge = new ExternalProfilePluginBridge()
    const result = await bridge.evaluateMaintainerTriage(triage)
    expect(result).toMatchObject({ authority: 'Hypothesis', egressMode: 'shadow', pluginVersion: '0.6.1',
      recommendedAssignees: ['owner'], coReviewers: ['trainee'], avoidedOverloaded: ['busy'] })
    expect(result?.snapshotSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(result?.evaluationSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(await bridge.evaluateMaintainerTriage({ ...triage, platform: 'github' })).toBeUndefined()
    expect(await bridge.evaluateMaintainerTriage({ ...triage, repository: 'fixtures/unrelated' })).toBeUndefined()
    expect(await bridge.evaluateMaintainerTriage({ ...triage, candidateOwners: ['writer', 'trainee'] })).toBeUndefined()
  })

  it('does not invent IDs or use demo stores on missing input, invalid store or worker timeout', async () => {
    const bridge = new ExternalProfilePluginBridge()
    expect(await bridge.evaluateContributorTrust(work)).toBeUndefined()
    expect(await bridge.evaluateMaintainerTriage(triage)).toBeUndefined()
    store('CANN_CONTRIBUTOR_STORE_PATH', { profiles: [{ handle: 'writer' }] })
    expect(await bridge.evaluateContributorTrust({ ...work, number: undefined })).toBeUndefined()
    expect(await bridge.evaluateContributorTrust({ ...work, platform: undefined })).toBeUndefined()
    expect(await new ExternalProfilePluginBridge({ timeoutMs: 1 }).evaluateContributorTrust(work)).toBeUndefined()
    writeFileSync(process.env.CANN_CONTRIBUTOR_STORE_PATH!, 'invalid')
    expect(await bridge.evaluateContributorTrust(work)).toBeUndefined()
  })

  it('maps twin demo/stage repositories ONLY via explicit dictionary aliases and leaves production -demo/-gray/-stage repos untouched', async () => {
    // Unlisted repos (including production `-demo`, `-gray`, `-stage-*` or unlisted `cann-demo/*`) MUST NOT be rewritten (`P1-8`)
    expect(resolveUpstreamProfileRepoAlias('ascend-demo/mindspeed')).toBe('ascend-demo/mindspeed')
    expect(resolveUpstreamProfileRepoAlias('openeuler-gray/kernel')).toBe('openeuler-gray/kernel')
    expect(resolveUpstreamProfileRepoAlias('cann/runtime-stage-2')).toBe('cann/runtime-stage-2')
    expect(resolveUpstreamProfileRepoAlias('cann-demo/community')).toBe('cann-demo/community')
    expect(resolveUpstreamProfileRepoAlias('cann-demo/ops-nn')).toBe('cann-demo/ops-nn')

    const explicitAliases = {
      'cann-demo/ops-nn': 'cann/ops-nn',
      'cann-demo/ops-nn-stage-b': 'cann/ops-nn',
      'oss-compass-cann-demo/ops-transformer-stage-c': 'cann/ops-transformer',
    }
    expect(resolveUpstreamProfileRepoAlias('cann-demo/ops-nn-stage-b', explicitAliases)).toBe('cann/ops-nn')
    expect(resolveUpstreamProfileRepoAlias('oss-compass-cann-demo/ops-transformer-stage-c', explicitAliases)).toBe('cann/ops-transformer')
    expect(resolveUpstreamProfileRepoAlias('ascend-demo/mindspeed', explicitAliases)).toBe('ascend-demo/mindspeed')

    const contribPath = join(dir, 'cann-contrib.json')
    writeFileSync(contribPath, JSON.stringify({
      synced_at: new Date().toISOString(),
      coverage: { repository: 'cann/ops-nn', lookback_days: 30, truncated: false, endpoint_errors: 0 },
      repositories: {
        'cann/ops-nn': {
          profiles: [{ handle: 'wangpengbo26', total_prs_submitted: 18, closed_prs_total: 18, merged_prs_count: 18, first_pass_ci_rate: 1 }],
        },
      },
    }))
    const maintPath = join(dir, 'cann-maint.json')
    writeFileSync(maintPath, JSON.stringify({
      synced_at: new Date().toISOString(),
      coverage: { repository: 'cann/ops-nn', lookback_days: 30, truncated: false, endpoint_errors: 0 },
      repositories: {
        'cann/ops-nn': {
          scope: { maintainers: ['east_yang'], committers: ['busy_committer'] },
          candidate_committers: [],
          profiles: [
            { handle: 'east_yang', role: 'maintainer', owned_paths: ['ops/**'], modules: ['ops'], open_issues_assigned: 0, open_prs_reviewing: 1, recent_2d_handled: 0, recent_7d_handled: 2, recent_30d_handled: 5 },
            { handle: 'busy_committer', role: 'committer', owned_paths: ['ops/**'], modules: ['ops'], open_issues_assigned: 10, open_prs_reviewing: 25, recent_2d_handled: 48, recent_7d_handled: 92, recent_30d_handled: 180 },
          ],
        },
      },
    }))
    vi.stubEnv('CANN_CONTRIBUTOR_STORE_PATH', contribPath)
    vi.stubEnv('CANN_MAINTAINER_STORE_PATH', maintPath)

    // Without explicit aliases, `cann-demo/ops-nn-stage-b` is NOT implicitly mapped
    const unaliasedBridge = new ExternalProfilePluginBridge()
    expect(await unaliasedBridge.evaluateContributorTrust({
      platform: 'gitcode',
      repository: 'cann-demo/ops-nn-stage-b',
      itemType: 'pr',
      number: 12,
      authorLogin: 'wangpengbo26',
      title: 'Fix ForeachAdd bf16',
      body: 'Fixes #5',
      changedPaths: ['ops/foreach_add.cc'],
    })).toBeUndefined()

    // With explicit `repoAliases` (or `CANN_PROFILE_REPO_ALIASES_JSON`), it queries `cann/ops-nn` read-only
    const bridge = new ExternalProfilePluginBridge({ repoAliases: explicitAliases })
    const trust = await bridge.evaluateContributorTrust({
      platform: 'gitcode',
      repository: 'cann-demo/ops-nn-stage-b',
      itemType: 'pr',
      number: 12,
      authorLogin: 'wangpengbo26',
      title: 'Fix ForeachAdd bf16',
      body: 'Fixes #5',
      changedPaths: ['ops/foreach_add.cc'],
    })
    expect(trust).toMatchObject({ decision: 'admit', trustScore: 100, redlineTriggered: false })

    const triageRes = await bridge.evaluateMaintainerTriage({
      platform: 'gitcode',
      repository: 'cann-demo/ops-nn-stage-b',
      itemType: 'pr',
      number: 12,
      authorLogin: 'wangpengbo26',
      title: 'Fix ForeachAdd bf16',
      changedPaths: ['ops/foreach_add.cc'],
      labels: ['sig/ops-nn'],
      candidateOwners: ['east_yang', 'busy_committer'],
    })
    expect(triageRes).toMatchObject({
      recommendedAssignees: ['east_yang'],
      avoidedOverloaded: ['busy_committer'],
    })
  })
})
