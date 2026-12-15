import { gitcodeNotes } from '../src/hosting/gitcode-review.ts'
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
  const payload = [{ id: 1, state: 'APPROVED', commit_id: 'a'.repeat(40), body: '', user: { login: 'reviewer' } }]
  const github = new GithubForge(() => ({ pages: async (schema: { parse(value: unknown): unknown }, path: string) => path.includes('/reviews?') ? payload.map(p => schema.parse(p)) : [] }) as unknown as Commands)
  const gitcode = new GitcodeForge(new GitcodeClient({ owner: 'org', repo: 'repo', token: 'fake', fetch: (async () => new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } })) as typeof fetch }), 'bot')
  for (const forge of [github, gitcode]) {
    const comments = await forge.comments(7, true)
    expect(comments).toHaveLength(1)
    expect(comments[0]).toMatchObject({ text: '', reviewState: 'APPROVED', commitId: 'a'.repeat(40) })
  }
})

it('restores GitCode diff_comment anchors, pins the review head and caches positions per client', async () => {
  const calls: string[] = []
  const head = 'b'.repeat(40)
  const client = new GitcodeClient({ owner: 'org', repo: 'repo', token: 'fake', fetch: (async url => {
    const path = new URL(String(url)).pathname
    calls.push(path)
    if (path.endsWith('/pulls/3/comments')) return Response.json([
      { id: 1, body: 'unchanged', comment_type: 'pr_comment', user: { login: 'dev' } },
      { id: 2, body: '**Maintainability**\n\n仅供参考', comment_type: 'diff_comment', user: { login: 'bot' },
        diff_position: { start_new_line: 73, end_new_line: 73, position_type: 'text' } },
      { id: 3, body: 'removed', comment_type: 'diff_comment', user: { login: 'bot' },
        position: { old_path: 'old.md', old_line: 7, new_path: 'new.md' } },
    ])
    if (path.endsWith('/pulls/comments/2')) return Response.json({ id: 2, position: {
      new_path: 'docs/call_guide.md', new_line: 73, head_sha: head,
    } })
    throw new Error('unexpected path')
  }) as typeof fetch })
  const forge = new GitcodeForge(client, 'bot')
  const comments = await forge.comments(3, true)
  expect(comments[1]).toMatchObject({ text: 'docs/call_guide.md:73\n**Maintainability**\n\n仅供参考', commitId: head })
  expect(comments[2]?.text).toBe('old.md:7\nremoved')
  const notes = await gitcodeNotes(client, 3)
  expect(notes[1]).toMatchObject({ path: 'docs/call_guide.md', line: 73, commit: head })
  expect(calls.filter(path => path.includes('/pulls/comments/'))).toEqual(['/api/v5/repos/org/repo/pulls/comments/2'])
})

it('keeps the original comment without inventing paths when GitCode details are unavailable or mismatched', async () => {
  const client = new GitcodeClient({ owner: 'org', repo: 'repo', token: 'fake', fetch: (async url => {
    const path = new URL(String(url)).pathname
    if (path.endsWith('/pulls/3/comments')) return Response.json([11, 12].map(id => ({
      id, body: 'todo', comment_type: 'diff_comment', user: { login: 'dev' }, diff_position: { start_new_line: 5 },
    })))
    return path.endsWith('/11') ? Response.json({ id: 99, position: { new_path: 'wrong.md', new_line: 99 } }) : new Response('', { status: 429 })
  }) as typeof fetch })
  expect((await new GitcodeForge(client, 'bot').comments(3, true)).map(c => c.text)).toEqual(['todo', 'todo'])
})
