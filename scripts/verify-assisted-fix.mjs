// Real DSH confinement and local Git on an isolated branch. The platform API is a fixture.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

async function verify(dir) {
  const modules = process.env.DSH_MODULES
  const { Context } = await import(join(modules, 'cordis/lib/index.js'))
  const { LocalSandboxProvider } = await import(join(modules, 'dsh-sandbox-local/lib/index.js'))
  const { PolicyEngineBridge } = await import('../src/app/policy-engine-bridge.ts')
  const { WorkflowDispatch } = await import('../src/app/workflow-dispatch.ts')
  const { ForgeRegistry } = await import('../src/hosting/forge.ts')
  const { Store } = await import('../src/app/store.ts')
  const { SettingsSchema } = await import('../src/policy.ts')
  const sandbox = new LocalSandboxProvider(new Context(), { runnerCommand: [], runnerFailureSignatures: [], probeTimeoutMs: 3000 })
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: dir, encoding: 'utf8', timeout: 5000 }).trim()
  git('init', '-q', '-b', 'main')
  const path = 'status.txt'
  writeFileSync(join(dir, path), 'broken\n')
  git('add', path)
  git('commit', '-qm', 'base')
  const baseSha = git('rev-parse', 'HEAD')
  const repo = 'fixture/widgets'
  let published, calls = 0, revoke = false, checks = 0, wrong = false, baseMoves = false, tips = 0
  const host = {
    plan: () => ({ allowedPaths: [path], generate: ['/bin/sh', '-c', '/usr/bin/sed s/broken/correct/ source.txt'],
      verify: ['/bin/sh', '-c', '/usr/bin/grep -qx correct source.txt'] }),
    tip: async () => baseMoves && ++tips === 2 ? 'b'.repeat(40) : git('rev-parse', 'main'),
    createDraft: async request => {
      assert.equal(request.draft, true)
      assert.equal(request.targetRef, 'refs/heads/agent/assisted-github-42')
      assert.equal(request.baseSha, git('rev-parse', 'main'))
      assert.equal(request.acceptance, 'status must be correct')
      if (!published) {
        calls++
        git('switch', '-qc', request.targetRef.slice(11), request.baseSha)
        writeFileSync(join(dir, path), request.content)
        git('commit', '-qam', 'candidate only')
        published = { number: 43, headSha: git('rev-parse', 'HEAD'), ticketId: request.ticketId }
      }
      assert.equal(published.ticketId, request.ticketId)
      return published
    },
  }
  const forge = {
    source: 'github', login: 'fixture-bot', repository: repo, defaultBranch: async () => 'main',
    readFile: async (file, ref) => file === '.community-workflow/policy.yaml'
      ? 'version: 2\nservice:\n  rbac:\n    maintainers: [alice]\n'
      : file === path ? git('show', ref + ':' + path) + '\n' : undefined,
    listDirectory: async () => [], hasRepositoryWrite: async () => !(revoke && ++checks === 2),
    load: async (number, pr) => ({ number, state: 'open', user: { login: 'author' }, labels: [], assignees: [],
      ...(pr && { baseSha, baseRef: 'main', head: { sha: published.headSha }, headRepo: repo, draft: !wrong }) }),
    changedPaths: async () => git('diff', '--name-only', 'main', 'HEAD').split('\n'),
    readCommit: async sha => ({ sha, parents: [git('rev-parse', sha + '^')] }),
  }
  const forges = new ForgeRegistry({ github: () => forge })
  const db = join(dir, 'proof.sqlite')
  const open = async () => {
    const store = new Store(db)
    const policy = new PolicyEngineBridge({ ctx: { sandbox, superagentAssistedFix: host }, store,
      getRepository: () => repo, getForges: () => forges, initialSourceMode: 'repo-strict' })
    await policy.refreshBaseline({ force: true })
    const workflow = new WorkflowDispatch(() => ({}), store, () => SettingsSchema.parse({ issueCheck: { enabled: false } }),
      {}, () => forge.login, () => {}, undefined, undefined, undefined, undefined, forges, undefined, undefined, policy)
    const run = (id, actor = 'alice', name = path) => workflow.mention({ id, source: 'github', threads: [], actor: { source: 'github', id: actor },
      human: true, at: new Date().toISOString(), text: '@fixture-bot 授权辅助修复 ' + name + ' status must be correct',
      meta: { number: 42, isPr: false } })
    return { policy, run, close() { policy.dispose(); store.close() } }
  }
  let fixture = await open()
  try {
    await fixture.run('disabled')
    fixture.policy.updateFeatureFlags({ assistedFixAutoClaim: true })
    await assert.rejects(fixture.run('denied', 'outsider'), /ASSISTED_FIX_DENIED/)
    await assert.rejects(fixture.run('bad-path', 'alice', 'wrong.txt'), /ASSISTED_FIX_PATH/)
    revoke = true
    await assert.rejects(fixture.run('revoked'), /ASSISTED_FIX_REVOKED/)
    revoke = false
    baseMoves = true
    await assert.rejects(fixture.run('stale'), /ASSISTED_FIX_STALE_BASE/)
    baseMoves = false
    assert.equal(calls, 0)
    wrong = true
    await assert.rejects(fixture.run('ok'), /ASSISTED_FIX_READBACK/)
    assert.equal(fixture.policy.stateStore.assistedFixes.bindings('github', repo).length, 0)
    wrong = false
    await fixture.run('ok')
    fixture.close()
    fixture = await open()
    await fixture.run('ok')
    const rows = fixture.policy.stateStore.assistedFixes.bindings('github', repo)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].ticket, published.ticketId)
    assert.equal(fixture.policy.stateStore.assistedFixes.bindings('gitcode', repo).length, 0)
    assert.equal(fixture.policy.stateStore.listActiveWriteLeases(repo).length, 0)
    assert.equal(calls, 1)
    assert.equal(git('rev-parse', 'main'), baseSha)
    assert.equal(git('show', 'HEAD:' + path), 'correct')
    console.log(JSON.stringify({ result: 'PASS', source: 'local-git', drafts: calls, issue: 42, pr: 43,
      authorization: 'live rechecked', baseMoves: 'refused', readbackMismatch: 'refused', restart: 'deduplicated' }))
  } finally { fixture.close() }
}
if (process.argv[2] === '--fixture') {
  await verify(process.argv[3])
} else {
  const dir = mkdtempSync(join(tmpdir(), 'sa-fix-check-'))
  const env = { PATH: '/usr/bin:/bin', HOME: dir, TMPDIR: dir,
    DSH_MODULES: process.env.DSH_MODULES ?? '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai' }
  try {
    execFileSync(process.execPath, ['--experimental-transform-types', fileURLToPath(import.meta.url), '--fixture', dir],
      { env, timeout: 30_000, stdio: 'inherit' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
