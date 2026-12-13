import { describe, expect, it } from 'vitest'
import { GitcodeForge, gitcodeState } from '../src/hosting/gitcode-forge.ts'
import { GitcodeClient } from '../src/hosting/gitcode-api.ts'
import { GithubForge } from '../src/hosting/github-forge.ts'
import type { Commands } from '../src/infra/commands.ts'

describe('P1-4: Forge merge metadata preserves two-state workflow semantics', () => {
  const at = '2026-12-10T10:00:00Z'
  const cases = [
    { state: 'merged', expected: true, gitcodeOnly: true },
    { state: 'closed', merged: true, expected: true },
    { state: 'closed', merged_at: at, expected: true },
    { state: 'closed', merged: false, merged_at: at, expected: true },
    { state: 'closed', merged: false, merged_at: null, expected: false },
    { state: 'closed', merged_at: null, expected: false },
    { state: 'closed', expected: false },
  ]
  for (const provider of ['gitcode', 'github']) {
    it(`${provider}: merged/closed/false/null/timestamp-only round trip and Issue isolation`, async () => {
      for (const { expected, gitcodeOnly, ...raw } of cases) {
        if (provider === 'github' && gitcodeOnly) continue
        const payload = { number: 11, title: 'PR', body: '', user: { login: 'dev' }, ...raw }
        const forge = provider === 'gitcode'
          ? new GitcodeForge(new GitcodeClient({ owner: 'org', repo: 'repo', token: 'fake', fetch: (async () => new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } })) as typeof fetch }), 'bot')
          : new GithubForge(() => ({ api: async (schema: { parse(value: unknown): unknown }) => schema.parse(payload) }) as unknown as Commands)
        const loaded = await forge.load(11, true)
        expect(loaded.state).toBe('closed')
        expect(loaded.merged).toBe(expected ? true : undefined)
        expect(loaded.mergedAt).toBe(raw.merged_at ?? undefined)
        const issue = await forge.load(11, false)
        expect(issue.merged).toBeUndefined()
        expect(issue.mergedAt).toBeUndefined()
      }
    })
  }
  it('gitcodeState(merged) remains closed', () => { expect(gitcodeState('merged')).toBe('closed') })
})

it('F2: platform adapters preserve structured review state, including empty-body approvals', async () => {
  const payload = [{ id: 1, state: 'APPROVED', body: '', user: { login: 'reviewer' } }]
  const github = new GithubForge(() => ({ pages: async (schema: { parse(value: unknown): unknown }, path: string) => path.includes('/reviews?') ? payload.map(p => schema.parse(p)) : [] }) as unknown as Commands)
  const gitcode = new GitcodeForge(new GitcodeClient({ owner: 'org', repo: 'repo', token: 'fake', fetch: (async () => new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } })) as typeof fetch }), 'bot')
  for (const forge of [github, gitcode]) {
    const comments = await forge.comments(7, true)
    expect(comments).toHaveLength(1)
    expect(comments[0]).toMatchObject({ text: '', reviewState: 'APPROVED' })
  }
})
