import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { PolicyEngineBridge } from '../src/app/policy-engine-bridge.ts'
import { Store } from '../src/app/store.ts'
import { SqlitePolicyStateStore } from '../src/app/policy-state-store.ts'
import { ForgeRegistry, type Forge } from '../src/hosting/forge.ts'
import { SettingsSchema } from '../src/policy.ts'

const repo = 'org/main'
const peer = 'org/peer'
function createProject() {
  const dir = mkdtempSync(join(tmpdir(), 'sa-recovery-'))
  const path = join(dir, 'policy.sqlite')
  const remote = { owners: undefined as string | undefined, rosterDown: false, yaml: 'version: 2\nbusiness:\n  stale:\n    days_before_stale: 25\n' as string | undefined, down: false, reads: 0 }
  let delayed: Promise<string | undefined> | undefined
  const forges = new ForgeRegistry({
    github: () => ({
      repository: repo, source: 'github', defaultBranch: async () => 'master',
      readFile: async (file: string) => {
        if (file === 'OWNERS') {
          if (remote.rosterDown) throw new Error('owners unavailable')
          return remote.owners
        }
        if (file !== '.community-workflow/policy.yaml') return undefined
        remote.reads++
        if (delayed) return delayed
        if (remote.down) throw new Error('protected read timed out')
        return remote.yaml
      },
    } as unknown as Forge),
    gitcode: () => ({ repository: peer, source: 'gitcode', readFile: async () => undefined } as unknown as Forge),
  })
  let store = new Store(path)
  store.saveSettings(SettingsSchema.parse({ stale: { issueWarnDays: 30 } }))
  const open = () => new PolicyEngineBridge({ store, getRepository: () => repo, getForges: () => forges })
  let engine = open()
  const close = () => { engine.dispose(); store.close() }
  onTestFinished(() => { close(); rmSync(dir, { recursive: true, force: true }) })
  return { remote, delay(value?: Promise<string | undefined>) { delayed = value }, get engine() { return engine }, get store() { return store },
    restart() { close(); store = new Store(path); engine = open() } }
}

it('coalesces refreshes and distinguishes deletion, invalid YAML, offline reads and recovery after reopening SQLite', async () => {
  const p = createProject()
  const refresh = () => p.engine.refreshBaseline({ force: true })
  const days = () => p.engine.businessRules().stale.daysBeforeStale
  await Promise.all(Array.from({ length: 6 }, refresh))
  expect(p.remote.reads).toBe(1)
  expect(p.engine.effectiveView().repoPolicy.branch).toBe('master')
  expect(days()).toBe(25)
  p.remote.down = true
  expect((await refresh()).usedFallback).toBe(true)
  expect(p.engine.effectiveView().repoPolicy.error).toContain('timed out')
  expect(p.engine.effectiveView(undefined, peer).repoPolicy.error).toBeUndefined()
  p.restart()
  expect(days()).toBe(25)
  expect((await refresh()).usedFallback).toBe(true)
  expect(days()).toBe(25)
  p.remote.down = false
  p.remote.yaml = 'version: ['
  expect((await refresh()).usedFallback).toBe(true)
  expect(days()).toBe(25)
  p.remote.yaml = undefined
  expect((await refresh()).usedFallback).toBe(false)
  expect(days()).toBe(30)
  expect(p.store.settings().stale.issueWarnDays).toBe(30)
  expect(p.engine.effectiveView().repoPolicy.found).toBe(false)
  expect(p.engine.effectiveView().repoPolicy.error).toBeUndefined()
  p.restart()
  expect(days()).toBe(30)
})

it('retains repository-local administrator grants without leaking them across restart', () => {
  const p = createProject()
  expect(p.engine.applyPatchAndSyncSettings({ service: { rbac: { admins: ['peer-admin'] } } }, 'owner', undefined, peer).ok).toBe(true)
  for (let i = 0; i < 2; ++i) {
    expect(p.engine.checkPanelAccess('policy.edit.repo', 'peer-admin', peer).allowed).toBe(true)
    expect(p.engine.checkPanelAccess('policy.edit.repo', 'peer-admin', repo).allowed).toBe(false)
    expect(p.engine.effectiveView('peer-admin', peer).access.role).toBe('admin')
    p.restart()
  }
})

it('rolls back decisions and adoption edges together and rejects a stale replay', () => {
  const p = createProject()
  const save = (revision: number) => p.engine.saveConfirmedDecision({
    decisionId: 'd', kind: 'root_cause_dedup', revision, primaryNumber: 25, relatedNumbers: [26 + revision],
    confirmedBy: 'reviewer', confirmedAt: new Date().toISOString(), summary: 'valid',
  })
  save(1)
  p.store.db.exec("CREATE TRIGGER fail_edge BEFORE INSERT ON policy_adoption_edges BEGIN SELECT RAISE(ABORT,'storage fault'); END;")
  expect(() => save(2)).toThrow('storage fault')
  expect(p.engine.listConfirmedDecisions()[0]?.revision).toBe(1)
  expect(p.engine.listAdoptionEdges({ repoKey: repo, status: 'active' })).toHaveLength(2)
  p.store.db.exec('DROP TRIGGER fail_edge')
  save(2)
  expect(() => save(1)).toThrow('STALE_DECISION_REVISION')
  p.store.db.exec("CREATE TRIGGER fail_card BEFORE INSERT ON policy_card_states BEGIN SELECT RAISE(ABORT,'card fault'); END;")
  const latest = p.engine.getConfirmedDecision('d')!
  expect(() => p.engine.saveConfirmedCardDecision('card', { ...latest, revision: 3 })).toThrow('card fault')
  expect(p.engine.getConfirmedDecision('d')?.revision).toBe(2)
  expect(p.engine.listAdoptionEdges({ repoKey: repo, status: 'invalidated' })[0]?.targetNumber).toBe(27)
})

it('returns original immutable evidence and accepts the same ID in a peer repository', () => {
  const p = createProject()
  const append = (repoKey: string, summary: string) => p.engine.appendVerificationEvidence({
    evidenceId: 'id-42', repoKey, summary, subStoreId: 'evidence.sandbox_reproduction',
    slotId: 'issue.sandbox-repro', targetKind: 'issue', targetNumber: 42, pluginId: 'issue-verify', payload: { summary },
  })
  const first = append(repo, 'original')
  expect(append(repo, 'replacement')).toEqual(first)
  expect(append(peer, 'other').summary).toBe('other')
  p.restart()
  expect(p.engine.stateStore.listVerificationEvidence({ repoKey: peer })).toHaveLength(1)
  expect(p.engine.stateStore.listVerificationEvidence({ repoKey: repo })).toEqual([first])
})

it('migrates an earlier globally unique evidence table without losing its original fact', () => {
  const p = createProject()
  p.store.db.exec(`
    DROP TABLE policy_verification_evidence;
    CREATE TABLE policy_verification_evidence (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, evidence_id TEXT UNIQUE NOT NULL, repo_key TEXT NOT NULL,
      sub_store_id TEXT NOT NULL, slot_id TEXT NOT NULL, target_kind TEXT NOT NULL,
      target_number INTEGER NOT NULL, commit_sha TEXT, plugin_id TEXT NOT NULL, summary TEXT NOT NULL,
      payload TEXT NOT NULL, recorded_at TEXT NOT NULL
    );
    INSERT INTO policy_verification_evidence VALUES (35, 'unique', 'org/main','evidence.sandbox_reproduction',
      'issue.sandbox-repro','issue',2,NULL,'issue-verify','original','{}','2026-12-14T00:00:00Z');
  `)
  p.restart()
  const old = p.engine.stateStore.listVerificationEvidence({ repoKey: repo })[0]!
  expect(old.summary).toBe('original')
  p.engine.appendVerificationEvidence({ ...old, repoKey: peer, summary: 'peer fact' })
  expect(p.engine.stateStore.listVerificationEvidence({ repoKey: peer })[0]?.summary).toBe('peer fact')
  expect(p.store.db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
})

it.each([false, true])('rolls back delivery acceptance on retention failure, including inside a caller transaction (nested=%s)', nested => {
  const { store } = createProject()
  const db = store.db
  const ledger = new SqlitePolicyStateStore(db, { maxSeenDeliveries: 1 })
  expect(ledger.markDeliverySeen('first')).toBe(true)
  db.exec("CREATE TRIGGER fail_retention BEFORE DELETE ON policy_deliveries BEGIN SELECT RAISE(ABORT,'retention fault'); END")
  if (nested) db.exec('BEGIN IMMEDIATE')
  try {
    expect(() => ledger.markDeliverySeen('next')).toThrow('retention fault')
    expect(db.isTransaction).toBe(nested)
    expect(ledger.hasSeenDelivery('first')).toBe(true)
    expect(ledger.hasSeenDelivery('next')).toBe(false)
    db.exec('DROP TRIGGER fail_retention')
    expect(ledger.markDeliverySeen('next')).toBe(true)
    expect(ledger.markDeliverySeen('next')).toBe(false)
    expect(ledger.hasSeenDelivery('first')).toBe(false)
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
  }
  expect(ledger.hasSeenDelivery('next')).toBe(!nested)
  expect(ledger.hasSeenDelivery('first')).toBe(nested)
})

it('drops stale Git reads, restores imported YAML after restart and isolates peer settings and tool guards', async () => {
  const p = createProject()
  let finish!: (value: string) => void
  p.delay(new Promise(resolve => { finish = resolve }))
  const pending = p.engine.refreshBaseline({ repoKey: repo })
  await vi.waitFor(() => expect(p.remote.reads).toBe(1))
  const yaml = 'version: 2\nbusiness: {review: {max_files: 17}}'
  expect(p.engine.importRepoYaml(yaml, 'owner', repo).ok).toBe(true)
  finish(p.remote.yaml!)
  await pending
  expect(p.engine.effectiveView().repoPolicy).toMatchObject({ sourceKind: 'imported', rawYaml: yaml })
  p.engine.setRepoPolicyPath('peer/custom.yml', peer)
  expect(p.engine.importRepoYaml(yaml.replace('17', '31'), 'owner', peer).ok).toBe(true)
  expect(p.engine.businessRules(peer).review.maxFiles).toBe(31)
  expect(p.store.settings().review.maxFiles).toBe(17)
  const edit = { name: 'edit', arguments: { path: 'peer/custom.yml' } }
  expect(p.engine.evaluateToolGuard(edit, { repoKey: peer })).toContain('L_SYS_POLICY_FILE_MUTATION')
  expect(p.engine.evaluateToolGuard(edit, { repoKey: repo })).toBeUndefined()
  p.restart()
  expect(p.engine.effectiveView(undefined, peer).repoPolicy).toMatchObject({ path: 'peer/custom.yml', sourceKind: 'imported' })
  expect(p.store.settings().review.maxFiles).toBe(17)
})

it('drops a late independent Git deletion before publication', async () => {
  const p = createProject()
  let finish!: (value: undefined) => void
  p.delay(new Promise(resolve => { finish = resolve }))
  const older = p.engine.refreshBaseline({ repoKey: repo, baselineCommitSha: 'old' })
  await vi.waitFor(() => expect(p.remote.reads).toBe(1))
  p.delay()
  await p.engine.refreshBaseline({ repoKey: repo, baselineCommitSha: 'new' })
  finish(undefined)
  expect((await older).usedFallback).toBe(true)
  expect(p.engine.getCompiled().snapshot.baselineCommitSha).toBe('new')
  expect(p.engine.businessRules().stale.daysBeforeStale).toBe(25)
})

it.each(['kv', 'policy_snapshots'])('leaves the compiled policy, revision and saved YAML intact when import fails writing %s', table => {
  const p = createProject()
  const before = p.engine.effectiveView()
  p.store.db.exec("CREATE TRIGGER fail_import BEFORE INSERT ON " + table + " BEGIN SELECT RAISE(ABORT,'storage fault'); END;")
  expect(p.engine.importRepoYaml('version: 2\nbusiness: {review: {max_files: 3}}', 'owner').ok).toBe(false)
  expect(p.engine.getCompiled().snapshot.snapshotId).toBe(before.snapshot.snapshotId)
  expect(p.engine.getRevision()).toBe(before.revision)
  expect(p.engine.effectiveView().repoPolicy.found).toBe(false)
  p.store.db.exec('DROP TRIGGER fail_import')
  p.restart()
  expect(p.engine.getCompiled().snapshot.snapshotId).toBe(before.snapshot.snapshotId)
})

it('keeps imported YAML but updates, retains on errors and revokes missing OWNERS independently', async () => {
  const p = createProject()
  p.remote.yaml = undefined
  const yaml = 'version: 2\nservice: {rbac: {admins: [], maintainers: []}, ingress: {source_admission: {unlisted_unaddressed: off}}}'
  expect(p.engine.sourceAdmissionOff('github', 'unlistedUnaddressed')).toBe(false)
  expect(p.engine.importRepoYaml(yaml, 'owner').ok).toBe(true)
  expect(p.engine.sourceAdmissionOff('github', 'unlistedUnaddressed')).toBe(true)
  expect(p.engine.sourceAdmissionOff('gitcode', 'unlistedUnaddressed')).toBe(false)
  const role = () => p.engine.resolveActorRole({ login: 'new-owner', isHuman: true }).role
  const refresh = () => p.engine.refreshBaseline({ repoKey: repo, force: true })
  p.remote.owners = '- @new-owner'
  expect((await refresh()).usedFallback).toBe(true)
  expect(role()).not.toBe('contributor')
  p.remote.rosterDown = true
  await refresh()
  expect(role()).not.toBe('contributor')
  p.remote.rosterDown = false
  p.remote.owners = undefined
  await refresh()
  expect(role()).toBe('contributor')
  expect(p.engine.effectiveView().repoPolicy).toMatchObject({ sourceKind: 'imported', rawYaml: yaml })
})
