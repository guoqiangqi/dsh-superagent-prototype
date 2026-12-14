#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

async function verify(dir) {
  const modules = process.env.DSH_MODULES
  const { Context } = await import(join(modules, 'cordis/lib/index.js'))
  const { LocalSandboxProvider } = await import(join(modules, 'dsh-sandbox-local/lib/index.js'))
  const { PolicyEngineBridge } = await import('../src/app/policy-engine-bridge.ts')
  const { Store } = await import('../src/app/store.ts')
  const { runIsolatedSandbox, issueSandboxCopy } = await import('../src/app/isolated-sandbox.ts')
  const ctx = new Context()
  const sandbox = new LocalSandboxProvider(ctx, { runnerCommand: [], runnerFailureSignatures: [], probeTimeoutMs: 3000 })
  const store = new Store(join(dir, 'test.sqlite'))
  const policy = new PolicyEngineBridge({ ctx: { sandbox }, store, getRepository: () => 'fixture/repo' })
  process.env.COMMUNITY_SANDBOX_INPUT_ROOT = dir
  process.env.TEST_CANARY = 'synthetic-test-only'
  const staged = join(dir, 'github/fixture/repo/42')
  mkdirSync(staged, { recursive: true })
  writeFileSync(join(staged, 'input'), 'fixture')
  writeFileSync(join(dir, 'private'), 'synthetic-test-only')
  const copy = issueSandboxCopy('github', 'fixture/repo', 42)
  const run = (command, options) => runIsolatedSandbox({
    policy, workspaceRoot: copy.root, argv: ['/bin/sh', '-c', command], mode: 'read-only', timeoutMs: 3000, issueNumber: 42, ...options,
  })
  let accepted = 0
  const server = createServer(socket => { accepted++; socket.destroy() })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const ok = await run('/bin/cat input; /bin/cat; printf "$ISSUE_NUMBER$TEST_CANARY"', { stdin: 'stdin' })
    assert.equal(ok.status, 'completed', JSON.stringify(ok))
    assert.equal(ok.exitCode, 0)
    assert.equal(ok.stdout, 'fixturestdin42')
    assert.equal((await run('/bin/cat ../private')).status, 'denied')
    assert.equal((await run('echo changed >input')).status, 'denied')
    const write = await run('echo changed >input', { mode: 'workspace-write' })
    assert.equal(write.exitCode, 0, JSON.stringify(write))
    assert.equal(readFileSync(join(staged, 'input'), 'utf8'), 'fixture')
    assert.equal(readFileSync(join(copy.root, 'input'), 'utf8'), 'changed\n')
    assert.equal((await run('echo fail >../escaped', { mode: 'workspace-write' })).status, 'denied')
    assert.equal(existsSync(join(dir, 'escaped')), false)
    const net = await run('/usr/bin/nc -v -n -z -w 1 127.0.0.1 ' + server.address().port)
    assert.equal(net.status, 'denied', JSON.stringify(net))
    assert.equal(accepted, 0)
    assert.equal((await run('exit 1')).exitCode, 1)
    assert.equal((await run('/bin/sleep 4', { timeoutMs: 100 })).status, 'error')
    const { CommunityDispatch } = await import('../src/app/community-dispatch.ts')
    const { SettingsSchema } = await import('../src/policy.ts')
    const { CorpusStore } = await import('../src/analysis/corpus.ts')
    const { ForgeRegistry } = await import('../src/hosting/forge.ts')
    const corpus = new CorpusStore(':memory:')
    const settings = SettingsSchema.parse({ autoResponder: { enabled: false, verifyValidity: true, sandboxVerify: true,
      sandboxCommand: 'test "$(/bin/cat input)" = correct', scanDocs: false }, issueCheck: { enabled: false } })
    const forge = { source: 'github', repository: 'fixture/repo', login: 'bot' }
    const item = { number: 42, title: 'regression', body: 'Bug report', user: { login: 'author' }, labels: [], assignees: [], state: 'open' }
    policy.slotAdapters.updateFeatureFlags({ sandboxReproExecution: true })
    const dispatch = new CommunityDispatch({ get: () => undefined }, () => ({}), corpus, () => settings,
      new AbortController().signal, () => {}, () => {}, new ForgeRegistry({ github: () => forge }),
      undefined, undefined, undefined, undefined, policy)
    try {
      await dispatch.autoRespondIssue(42, 'github', item)
      const evidence = policy.stateStore.listVerificationEvidence().filter(e => e.slotId === 'issue.sandbox-repro')
      assert.equal(evidence.length, 1)
      assert.equal(evidence[0].payload.reproduced, true)
      assert.equal(evidence[0].payload.envSnapshot.inputSha256, copy.sha256)
      settings.autoResponder.sandboxCommand = '/bin/cat ../private'
      await dispatch.autoRespondIssue(42, 'github', item)
      assert.equal(policy.stateStore.listVerificationEvidence().filter(e => e.slotId === 'issue.sandbox-repro').length, 1)
    } finally { corpus.close() }
    symlinkSync('../private', join(copy.root, 'link'))
    assert.notEqual((await run('/bin/cat link')).status, 'completed')
    console.log(JSON.stringify({ result: 'PASS', isolation: ok.isolation, dsh: LocalSandboxProvider.name,
      issueEvidence: 1, deniedEvidence: 0, stdin: true, parentEnvExcluded: true, externalRead: 'denied', externalWrite: 'denied', readOnlyWrite: 'denied',
      copyWrite: 'passed', network: 'denied', connections: accepted, timeout: 'aborted', symlink: 'rejected' }))
  } finally { server.close(); copy.dispose(); store.close() }
}

if (process.argv[2] === '--fixture') {
  await verify(process.argv[3])
} else {
  const dir = mkdtempSync(join(tmpdir(), 'sa-seatbelt-check-'))
  const env = { PATH: '/usr/bin:/bin', HOME: dir, TMPDIR: dir,
    DSH_MODULES: process.env.DSH_MODULES ?? '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai' }
  try {
    execFileSync(process.execPath, ['--experimental-transform-types', fileURLToPath(import.meta.url), '--fixture', dir],
      { env, timeout: 30_000, stdio: 'inherit' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
