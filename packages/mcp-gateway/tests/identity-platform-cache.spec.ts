import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PolicyEngineCore, InMemoryPolicyStateStore } from '../../policy-engine/src/index.ts'
import { GatewayAuthError, GitcodeIdentityResolver } from '../src/auth/gitcode-identity.ts'

test('platform isolation survives simultaneous custom verifiers and live platform changes', async () => {
  const repository = 'org/shared'
  const policy = new PolicyEngineCore({ defaultRepoKey: repository, stateStore: new InMemoryPolicyStateStore() }).getCompiled(repository)
  let platform: 'github' | 'gitcode' = 'gitcode'
  const calls: string[] = []
  const auth = new GitcodeIdentityResolver({
    repository, getPrimarySource: () => platform,
    verifyPatWithApi: async () => { calls.push('gitcode'); return { login: 'gc-user' } },
    verifyGithubPatWithApi: async () => {
      calls.push('github')
      throw new GatewayAuthError(401, 'INVALID_GITHUB_PAT', 'mismatch')
    },
  })
  assert.equal((await auth.resolveIdentity('local-fixture', policy)).login, 'gc-user')
  platform = 'github'
  await assert.rejects(auth.resolveIdentity('local-fixture', policy), { code: 'INVALID_GITHUB_PAT' })
  await assert.rejects(auth.resolveIdentity('other-fixture', policy), { code: 'INVALID_GITHUB_PAT' })
  platform = 'gitcode'
  assert.equal((await auth.resolveIdentity('other-fixture', policy)).login, 'gc-user')
  assert.deepEqual(calls, ['gitcode', 'github', 'github', 'gitcode'])
})
