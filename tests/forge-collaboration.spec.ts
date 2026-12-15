import { expect, it } from 'vitest'
import { GitcodeClient } from '../src/hosting/gitcode-api.ts'
import { GitcodeForge } from '../src/hosting/gitcode-forge.ts'
import { GithubForge } from '../src/hosting/github-forge.ts'
import type { Commands } from '../src/infra/commands.ts'

for (const provider of ['gitcode', 'github']) {
  it(`${provider} preserves omitted, cleared, and populated assignees in recent items`, async () => {
    const rows = [{ number: 1 }, { number: 2, assignees: [] }, { number: 3, assignees: [{ login: 'owner' }] }]
    const forge = provider === 'gitcode'
      ? new GitcodeForge(new GitcodeClient({ owner: 'org', repo: 'repo', token: 'fake',
        fetch: (async url => Response.json(new URL(String(url)).pathname.endsWith('/pulls') ? rows : [])) as typeof fetch }), 'bot')
      : new GithubForge(() => ({ api: async (schema: { parse(value: unknown): unknown }) => schema.parse(rows) }) as unknown as Commands)
    const items = await forge.listRecent(10)
    expect(items.map(item => item.assignees)).toEqual([undefined, [], ['owner']])
  })
}

it('uses the latest Issue edit time without changing PR review chronology', async () => {
  const row = { id: 1, body: 'Updated verification', user: { login: 'bot' },
    created_at: '2026-12-15T01:00:00Z', updated_at: '2026-12-15T05:00:00Z' }
  const forge = new GithubForge(() => ({
    pages: async (schema: { parse(value: unknown): unknown }) => [schema.parse(row)],
  }) as unknown as Commands)
  expect((await forge.comments(1, false))[0]?.at).toBe(row.updated_at)
  expect((await forge.comments(1, true))[0]?.at).toBe(row.created_at)
})
