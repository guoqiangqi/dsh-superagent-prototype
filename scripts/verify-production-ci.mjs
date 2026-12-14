#!/usr/bin/env node
/**
 * Isolated protocol acceptance. A temporary Git repository, ephemeral TLS service and
 * a CPU-only fixture exercise dispatch, signature verification and final reconciliation.
 * Run from superagent with node scripts/verify-production-ci.mjs.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

function runWithPrivateCA() {
  const dir = mkdtempSync(join(tmpdir(), 'community-ci-test-'))
  try {
    const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    const cert = join(dir, 'server.crt')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', join(dir, 'server.key'), '-out', cert], { env, stdio: 'pipe' })
    execFileSync(process.execPath, ['--experimental-transform-types', fileURLToPath(import.meta.url), '--fixture', dir],
      { env: { ...env, NODE_EXTRA_CA_CERTS: cert }, stdio: 'inherit', timeout: 60_000 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

async function verifyFixture(dir) {
  const { DatabaseSync } = await import('node:sqlite')
  const { CorpusStore } = await import('../src/analysis/corpus.ts')
  const { CommunityDispatch } = await import('../src/app/community-dispatch.ts')
  const { GovernanceSlotAdapters, mergeWithGovernance } = await import('../src/app/governance-slot-adapters.ts')
  const { SqlitePolicyStateStore } = await import('../src/app/policy-state-store.ts')
  const { SettingsSchema } = await import('../src/policy.ts')
  const { ForgeRegistry } = await import('../src/hosting/forge.ts')
  const repo = join(dir, 'fixture')
  mkdirSync(repo)
  const git = (...argv) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'core.hooksPath=/dev/null', ...argv], { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-q')
  mkdirSync(join(repo, 'ops'))
  function tree(contents) {
    writeFileSync(join(repo, 'ops', 'test.mjs'), contents)
    git('add', 'ops/test.mjs')
    return git('write-tree')
  }
  const oldTree = tree('process.exit(1)\n')
  const baseSha = git('commit-tree', oldTree, '-m', 'base')
  const goodTree = tree("import assert from 'node:assert/strict'\nassert.equal(6 * 7, 42)\n")
  const headSha = git('commit-tree', goodTree, '-p', baseSha, '-m', 'head')
  const merged = (treeSha, message) => git('commit-tree', treeSha, '-p', baseSha, '-p', headSha, '-m', message)
  const checkoutSha = merged(goodTree, 'candidate')
  const registry = new Map()
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const token = randomUUID()
  let pending = true, tamper = false, posts = 0, reads = 0, jobs = 0
  const server = createServer({ key: readFileSync(join(dir, 'server.key')), cert: readFileSync(join(dir, 'server.crt')) },
    async (req, res) => {
      try {
        assert.equal(req.headers.authorization, 'Bearer ' + token)
        if (req.method === 'POST') {
          assert.equal(req.url, '/runs')
          let body = ''
          for await (const chunk of req) body += chunk
          const plan = JSON.parse(body)
          assert.equal(plan.planId, req.headers['idempotency-key'])
          assert.equal(plan.checkoutSha, checkoutSha)
          assert.equal(plan.treeSha, goodTree)
          assert.deepEqual(plan.hardware, [{ label: 'test:NPU', jobs: ['smoke'] }])
          assert(!body.includes('PRIVATE-PR-TEXT') && !body.includes(token))
          posts++
          if (!registry.has(plan.planId)) {
            git('checkout', '-q', '--detach', checkoutSha)
            assert.equal(git('rev-parse', 'HEAD^{tree}'), goodTree)
            execFileSync(process.execPath, [join(repo, 'ops/test.mjs')], { cwd: repo, env: {}, stdio: 'pipe' })
            registry.set(plan.planId, plan)
            jobs++
          }
          res.writeHead(202).end()
          return
        }
        assert.equal(req.method, 'GET')
        const plan = registry.get(req.url.split('/').at(-1))
        assert(plan)
        reads++
        if (pending) { res.writeHead(202).end(); return }
        const raw = JSON.stringify({
          version: 1, planId: plan.planId, nonce: req.headers['x-community-ci-nonce'],
          attempt: 1, runId: 'local-job-' + plan.prNumber, headSha, checkoutSha, treeSha: goodTree,
          passed: true, passedJobs: ['smoke'],
          hardware: [{ label: 'test:NPU', device: 'cpu-simulation', passed: true, passedJobs: ['smoke'] }],
        })
        const signature = sign(null, Buffer.from(raw), privateKey).toString('base64')
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Community-CI-Signature': signature }).end(tamper ? raw + ' ' : raw)
      } catch (error) { console.error(error.message); res.writeHead(500).end() }
    })
  const db = new DatabaseSync(join(dir, 'evidence.sqlite'))
  const stateStore = new SqlitePolicyStateStore(db)
  const corpus = new CorpusStore(join(dir, 'corpus.sqlite'))
  const slotAdapters = new GovernanceSlotAdapters(stateStore, {
    externalCiNpuOrchestrator: true, npuShaHardwareReceiptGate: true, deliveryClosureAssetFeedback: true,
  })
  const settings = SettingsSchema.parse({ prCheck: { enabled: true } })
  const compiled = {
    snapshot: { domains: { verification: 'fixture-policy' } }, business: { workflow: { requireCiForMerge: true } },
    verification: { docOnlyExemptGlobs: [], rules: [{ paths: ['ops/**'], targetBranches: ['test/*'],
      requiredCiJobs: ['smoke'], requiredHardwareLabels: ['test:NPU'] }] },
  }
  const leases = new Set()
  const policy = {
    stateStore, slotAdapters, getCompiled: () => compiled, businessRules: () => settings,
    getFeatureFlags: () => slotAdapters.getFeatureFlags(), checkMergeReadiness: () => undefined,
    acquireWriteLease: ({ ticketId }) => { leases.add(ticketId); return { leaseId: ticketId } },
    revokeWriteLease: id => leases.delete(id),
  }
  let number = 1, merges = 0
  const forge = {
    source: 'github', login: 'local-bot', repository: 'local/fixture',
    load: async () => ({
      number, title: 'fix: isolated fixture', body: 'PRIVATE-PR-TEXT with detailed description.', state: 'open',
      labels: [], assignees: [], user: { login: 'developer' }, head: { sha: headSha },
      baseRef: 'test/' + number, baseSha, mergeCommitSha: checkoutSha,
    }),
    readCommit: async sha => ({ sha, treeSha: git('rev-parse', sha + '^{tree}'), parents: git('show', '-s', '--format=%P', sha).split(' ') }),
    changedPaths: async () => ['ops/test.mjs'], checkStatus: async () => ({ state: 'success' }),
    setLabels: async () => {}, comments: async () => [], comment: async () => {},
    merge: async (pr, sha) => {
      assert.equal(leases.size, 1)
      assert.equal(sha, headSha)
      const finalSha = merged(pr === 1 ? goodTree : oldTree, 'actual merge ' + pr)
      git('update-ref', 'refs/heads/test/' + pr, finalSha, baseSha)
      merges++
      return { merged: true, sha: finalSha }
    },
  }
  const dispatch = new CommunityDispatch({ get: () => undefined }, () => ({}), corpus, () => settings,
    new AbortController().signal, console.log, undefined, new ForgeRegistry({ github: () => forge }),
    undefined, undefined, undefined, undefined, policy)
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    process.env.COMMUNITY_CI_NPU_URL = 'https://127.0.0.1:' + server.address().port
    process.env.COMMUNITY_CI_NPU_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' })
    process.env.COMMUNITY_CI_NPU_TOKEN = token
    const merge = () => mergeWithGovernance(forge, policy, number, 'reviewer', headSha, true, [42])
    git('update-ref', 'refs/heads/test/1', baseSha)
    await dispatch.checkPull(number)
    await dispatch.checkPull(number, 'github', undefined, true)
    assert.equal(posts, 1)
    assert.equal((await merge()).merged, false)
    pending = false
    tamper = true
    assert.equal((await merge()).merged, false)
    assert.equal(merges, 0)
    tamper = false
    const success = await merge()
    assert(success.merged && !success.deliveryUnverified && success.sha !== checkoutSha)
    assert.equal(git('rev-parse', 'refs/heads/test/1^{tree}'), goodTree)
    number = 2
    git('update-ref', 'refs/heads/test/2', baseSha)
    await dispatch.checkPull(number)
    const mismatch = await merge()
    assert(mismatch.merged && mismatch.deliveryUnverified)
    assert.equal(git('rev-parse', 'refs/heads/test/2^{tree}'), oldTree)
    const terminal = stateStore.listVerificationEvidence().filter(row => row.pluginId === 'ci-final-reconciliation')
    assert.deepEqual(terminal.map(row => row.payload.npuVerification), ['unverified', 'passed'])
    assert.equal(leases.size, 0)
    assert.equal(posts, 2)
    assert.equal(jobs, 2)
    console.log(JSON.stringify({ result: 'PASS', transport: 'loopback-https', hardware: 'simulated-cpu',
      posts, reads, jobs, merges, pendingBlocked: true, tamperBlocked: true, matchingTree: 'passed', differentTree: 'unverified' }))
  } finally {
    server.closeAllConnections()
    server.close()
    dispatch.close()
    corpus.close()
    db.close()
  }
}

if (process.argv[2] === '--fixture') {
  const dir = process.argv[3]
  assert(dir && process.env.NODE_EXTRA_CA_CERTS === join(dir, 'server.crt'))
  await verifyFixture(dir)
} else runWithPrivateCA()
