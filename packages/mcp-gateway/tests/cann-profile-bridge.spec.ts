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
