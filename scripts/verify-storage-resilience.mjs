#!/usr/bin/env node
/**
 * Offline SQLite failure drills. Run: node scripts/verify-storage-resilience.mjs
 * Only the parent creates the database. No production path or token is accepted.
 * All retries are explicit test-driver retries, not application-level guarantees.
 */
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoKey = 'test/storage-resilience'
const evidence = (id, summary) => ({
  repoKey, evidenceId: id, summary, pluginId: 'issue-verify',
  targetKind: 'issue', targetNumber: 1, slotId: 'issue.sandbox-repro',
  subStoreId: 'evidence.sandbox_reproduction', payload: { summary },
})

async function runWorker() {
  const { Store } = await import('../src/app/store.ts')
  const { SqlitePolicyStateStore } = await import('../src/app/policy-state-store.ts')
  const store = new Store(join(process.cwd(), 'fixture.sqlite'))
  const db = store.db
  const ledger = new SqlitePolicyStateStore(db)
  const actor = 'reviewer-' + process.pid
  function command({ op, id, approve }) {
    switch (op) {
      case 'setup':
        ledger.proposeCriterionCandidate({
          repoKey, candidateId: 'race', slotId: 'pr.code-review', subStoreId: 'criterion.code_review_rule',
          sourcePlugin: 'review', summary: 'fixture',
        })
        return { mode: db.prepare('PRAGMA journal_mode').get().journal_mode,
          sync: db.prepare('PRAGMA synchronous').get().synchronous }
      case 'begin':
        db.exec('BEGIN IMMEDIATE')
        assert.equal(ledger.markDeliverySeen(id), true)
        ledger.appendVerificationEvidence(evidence(id, 'transaction'))
        return 'pending'
      case 'commit':
        db.exec('COMMIT')
        return 'committed'
      case 'delivery': return ledger.markDeliverySeen(id)
      case 'evidence': return ledger.appendVerificationEvidence(evidence(id, actor)).summary
      case 'review':
        return approve
          ? !!ledger.confirmCriterionCandidate({ repoKey, candidateId: 'race', confirmedBy: actor, confirmedByMaintainer: true })
          : ledger.rejectCriterionCandidate('race', actor, undefined, repoKey)
      case 'inspect':
        return {
          seen: ledger.hasSeenDelivery(id),
          facts: ledger.listVerificationEvidence({ repoKey, evidenceId: id }).map(row => row.summary),
          reviewer: ledger.getCriterionCandidate('race')?.confirmedBy,
          integrity: db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check),
        }
      default: throw new Error('Unknown storage operation')
    }
  }
  process.on('disconnect', () => { store.close(); process.exit(0) })
  process.on('message', msg => {
    try { process.send({ value: command(msg) }) }
    catch (error) {
      if ((error.errcode & 255) === 5) process.send({ busy: true })
      else process.send({ failure: error.stack ?? String(error) })
    }
  })
  process.send({ value: 'ready' })
}

async function runParent() {
  const dir = mkdtempSync(join(tmpdir(), 'sa-storage-drill-'))
  const children = new Set()
  const report = { sqliteBusy: 0, recovered: 0 }
  function receive(child, request) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('SQLite worker timed out')), 20000)
      const exited = (code, signal) => finish(new Error(`worker exited ${code} ${signal}`))
      const message = result => finish(result.failure ? new Error(result.failure) : null, result)
      function finish(error, result) {
        clearTimeout(timer)
        child.off('message', message)
        child.off('exit', exited)
        child.off('error', finish)
        if (error) reject(error)
        else resolve(result)
      }
      child.once('message', message)
      child.once('exit', exited)
      child.once('error', finish)
      if (request) child.send(request)
    })
  }
  async function start() {
    const child = fork(fileURLToPath(import.meta.url), ['worker'], {
      cwd: dir, env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH },
      execArgv: ['--experimental-transform-types', '--disable-warning=ExperimentalWarning'],
    })
    children.add(child)
    child.once('exit', () => children.delete(child))
    assert.equal((await receive(child)).value, 'ready')
    return child
  }
  async function stop(child, force = false) {
    if (!children.has(child)) return
    const ended = once(child, 'exit')
    if (force) child.kill('SIGKILL')
    else child.disconnect()
    const [code, signal] = await ended
    if (force) assert.equal(signal, 'SIGKILL')
    else assert.equal(code, 0)
  }
  async function request(child, op, id) {
    const result = await receive(child, { op, id })
    assert.ok(!result.busy, 'Unexpected lock during serialized ' + op)
    return result.value
  }
  try {
    // Connect first. SQLite schema creation is intentionally not part of the write race.
    const workers = []
    for (let n = 0; n < 4; n++) workers.push(await start())
    const [writer, peer, committed, other] = workers
    report.storage = await request(writer, 'setup')
    assert.deepEqual(report.storage, { mode: 'wal', sync: 2 })

    async function race(op, id) {
      const tasks = workers.map((child, i) => ({ child, msg: { op, id, approve: i % 2 === 0 } }))
      const results = await Promise.all(tasks.map(t => receive(t.child, t.msg)))
      for (const [i, result] of results.entries()) {
        if (!result.busy) continue
        report.sqliteBusy++
        results[i] = await receive(tasks[i].child, tasks[i].msg)
        assert.ok(!results[i].busy, 'Retry stayed locked')
        report.recovered++
      }
      return results.map(result => result.value)
    }
    const rounds = 16
    for (let n = 0; n < rounds; n++) {
      const id = 'shared-' + n
      const receipts = await race('delivery', id)
      assert.equal(receipts.filter(Boolean).length, 1, 'Only one claimant may accept a delivery')
      const versions = await race('evidence', id)
      assert.equal(new Set(versions).size, 1, 'All writers must receive the original stored fact')
      assert.deepEqual((await request(peer, 'inspect', id)).facts, [versions[0]])
    }
    report.races = { workers: workers.length, deliveryIds: rounds, evidenceIds: rounds }
    const decisions = await race('review')
    assert.equal(decisions.filter(Boolean).length, 1)
    const reviewer = 'reviewer-' + workers[decisions.indexOf(true)].pid
    assert.equal((await request(peer, 'inspect', 'shared-0')).reviewer, reviewer)
    report.reviewWinners = 1

    assert.equal(await request(writer, 'begin', 'aborted'), 'pending')
    const blocked = await receive(peer, { op: 'delivery', id: 'contender' })
    assert.ok(blocked.busy, 'A second writer must not pass an open IMMEDIATE transaction')
    const hidden = await request(other, 'inspect', 'aborted')
    assert.equal(hidden.seen, false)
    assert.deepEqual(hidden.facts, [])
    await stop(writer, true)
    assert.equal(await request(peer, 'delivery', 'contender'), true)
    assert.equal(await request(peer, 'delivery', 'contender'), false)
    assert.equal(await request(peer, 'begin', 'aborted'), 'pending')
    await request(peer, 'commit')
    report.lockedWriterRetry = 'accepted once'
    report.killedBeforeCommit = 'rolled back and retried'

    await request(committed, 'begin', 'durable')
    await request(committed, 'commit')
    await stop(committed, true)
    await stop(other)
    await stop(peer)

    const cold = await start()
    for (const id of ['aborted', 'durable']) {
      const row = await request(cold, 'inspect', id)
      assert.equal(row.seen, true)
      assert.deepEqual(row.facts, ['transaction'])
      assert.equal(row.reviewer, reviewer)
      assert.deepEqual(row.integrity, ['ok'])
      assert.equal(await request(cold, 'delivery', id), false)
    }
    assert.equal(await request(cold, 'delivery', 'contender'), false)
    report.killedAfterCommit = 'durable, duplicate refused'
    report.integrityCheck = (await request(cold, 'inspect', 'durable')).integrity
    assert.deepEqual(report.integrityCheck, ['ok'])
    await stop(cold)
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await Promise.allSettled([...children].map(child => stop(child, true)))
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.send && process.argv[2] === 'worker') await runWorker()
else await runParent()
