/** GitCode stays on its own API and its own issue numbers, and a mention does not call the GitHub CLI. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { WorkflowDispatch } from '../src/app/workflow-dispatch.ts'
import { Store } from '../src/app/store.ts'
import { Engine, type Ticket, type Trigger } from '../src/core/index.ts'
import { ticketExecution } from '../src/executor/dsh.ts'
import type { Commands } from '../src/infra/commands.ts'
import { GitcodeClient } from '../src/hosting/gitcode-api.ts'
import type { Forge, ForgeItem } from '../src/hosting/forge.ts'
import { commentId, GitcodeForge, gitcodeState } from '../src/hosting/gitcode-forge.ts'
import { diffPosition, publishGitcodeReview } from '../src/hosting/gitcode-review.ts'
import { GITCODE_COMMAND, gitcodeGitConfig, gitcodeRemote } from '../src/hosting/gitcode-workspace.ts'
import { followsAnotherPull, ticketForBranch } from '../src/sources/gitcode-pr.ts'
import { contextFor } from '../src/workflow/task.ts'
import { checkGitcode } from '../src/sources/gitcode-check.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { pollRound, type GitcodeConfig } from '../src/sources/gitcode.ts'
import { sendGitcode } from '../src/sources/gitcode-channel.ts'
import { gitcodeThreadContext } from '../src/sources/gitcode-read.ts'
import type { SourceContext } from '../src/sources/host.ts'

it('normalizes GitCode states and comment ids', () => {
  expect(gitcodeState('opened')).toBe('open')
  expect(gitcodeState('close')).toBe('closed')
  expect(commentId(12)).toBe(12)
  expect(commentId('12')).toBe(12)
  expect(commentId('abc')).toBe(commentId('abc'))
  expect(commentId('abc')).not.toBe(commentId('abd'))
})

it('tells a GitCode code ticket to push and open the pull request on GitCode', () => {
  const input = { place: 'issue' as const, number: 9, title: 'Gate', body: 'Add it.', author: 'author', assignees: ['owner'],
    request: '@bot 按讨论开始改', comments: [], host: 'gitcode' }
  const code = contextFor('code', input, 'bot')
  expect(code.scope).toContain('gitcode pr create --issue 9')
  expect(code.scope).toContain('Fixes #9')
  expect(code.scope).toContain('Do not use gh')
  const github = contextFor('code', { ...input, host: 'github' }, 'bot')
  expect(github.scope).toContain('Open a pull request that contains Fixes #9')
  expect(github.scope).not.toContain('gitcode pr create')
})

it('keeps the GitCode token out of the remote and the gitcode command', () => {
  const token = 'super-secret-token'
  expect(gitcodeRemote('acme', 'demo')).toBe('https://gitcode.com/acme/demo.git')
  expect(gitcodeRemote('acme', 'demo')).not.toContain(token)
  expect(gitcodeGitConfig('/tmp/state', 'bot').join('\n')).not.toContain(token)
  expect(GITCODE_COMMAND).not.toContain(token)
  const file = join(mkdtempSync(join(tmpdir(), 'gitcode-cmd-')), 'gitcode.mjs')
  writeFileSync(file, GITCODE_COMMAND)
  execFileSync('node', ['--check', file])
  const ticket = { id: 'g', execution: { name: 'code-9-abcdef123456' }, origin: { triggerId: 't' } } as Ticket
  const other = { id: 'h', execution: { name: 'code-9-abcdef123456' }, origin: { triggerId: 'u' } } as Ticket
  const origin = (item: Ticket) => item.origin.triggerId === 't' ? 'gitcode' : 'github'
  expect(ticketForBranch([other, ticket], 'agent/code-9-abcdef123456', origin)?.id).toBe('g')
  expect(ticketForBranch([other, ticket, { ...ticket, id: 'g2' }], 'agent/code-9-abcdef123456', origin)).toBeUndefined()
})

it('quotes the GitCode comment it answers, including a pull request comment', async () => {
  const bodies: string[] = []
  const previous = globalThis.fetch
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname
    if (path.endsWith('/issues/9/comments') && (init?.method ?? 'GET') === 'GET') return json([])
    if (path.endsWith('/pulls/9/comments')) return json([{ id: 'abc', body: '请解释一下这里' }])
    if ((init?.method ?? 'GET') === 'POST') { bodies.push(String(init?.body ?? '')); return json({}) }
    return json([])
  }) as typeof globalThis.fetch
  try {
    const message = { id: 'reply-1', kind: 'reply' as const, text: 'This is by an automated agent, not a human.\n\n这里是缓存。',
      channel: { source: 'gitcode', thread: 'gitcode:9', address: { number: '9', commentId: 'abc' } } }
    expect(await sendGitcode({ config: { repository: 'acme/demo', token: 'secret' } }, message)).toBe('sent')
  } finally { globalThis.fetch = previous }
  const posted = new URLSearchParams(bodies[0]).get('body') ?? ''
  expect(posted).toContain('> 请解释一下这里')
  expect(posted).toContain('这里是缓存。')
  expect(posted).not.toContain('secret')
})

it('replies inside a GitCode review discussion instead of quoting it on the issue', async () => {
  const posts: { url: string; body: string }[] = []
  const previous = globalThis.fetch
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname
    if (path.endsWith('/issues/9/comments') && (init?.method ?? 'GET') === 'GET') return json([])
    if (path.endsWith('/pulls/9/comments') && (init?.method ?? 'GET') === 'GET') {
      return json([{ id: 'abc', body: '这一行', discussion_id: 'disc1', path: 'a.ts' }])
    }
    if ((init?.method ?? 'GET') === 'POST') { posts.push({ url, body: String(init?.body ?? '') }); return json({}) }
    return json([])
  }) as typeof globalThis.fetch
  try {
    const message = { id: 'reply-2', kind: 'reply' as const, text: 'This is by an automated agent, not a human.\n\n改成按行失效。',
      channel: { source: 'gitcode', thread: 'gitcode:9', address: { number: '9', commentId: 'abc' } } }
    expect(await sendGitcode({ config: { repository: 'acme/demo', token: 'secret', login: 'bot' } }, message)).toBe('sent')
  } finally { globalThis.fetch = previous }
  expect(posts).toHaveLength(1)
  expect(posts[0]?.url).toContain('/pulls/9/discussions/disc1/comments')
  const posted = JSON.parse(posts[0]?.body ?? '{}') as { body?: string }
  expect(posted.body).toContain('改成按行失效。')
  expect(posted.body).not.toContain('> 这一行')
  expect(posts[0]?.url).not.toContain('secret')
})

it('gives an assessment the GitCode review discussion and the issue conversation', async () => {
  const previous = globalThis.fetch
  globalThis.fetch = (async (url: string) => {
    const path = new URL(url).pathname
    if (path.endsWith('/pulls/9') && !path.includes('/comments')) return json({ number: 9, title: 'Cache', body: 'Explain the cache.', html_url: 'https://gitcode.com/acme/demo/pull/9', user: { login: 'carol' }, created_at: '2026-09-08T00:00:00Z' })
    if (path.endsWith('/pulls/9/comments')) return json([
      { id: 'other', body: '别处', discussion_id: 'else', created_at: '2026-09-09T00:00:01Z', user: { login: 'carol' } },
      { id: 'root', body: '这一行', html_url: 'https://gitcode.com/acme/demo/pull/9#note_root', discussion_id: 'disc', created_at: '2026-09-09T00:00:00Z', user: { login: 'carol' }, path: 'a.ts', line: 2, reply: [
        { id: 'child', body: '同意', html_url: 'https://gitcode.com/acme/demo/pull/9#note_child', created_at: '2026-09-09T00:00:02Z', user: { login: 'dan' } },
      ] },
    ])
    if (path.endsWith('/issues/3')) return json({ number: 3, title: 'Need a gate', body: 'Add it.', html_url: 'https://gitcode.com/acme/demo/issues/3', user: { login: 'owner' }, created_at: '2026-09-01T00:00:00Z' })
    if (path.endsWith('/issues/3/comments')) return json([{ id: 8, body: 'looks fine', html_url: 'https://gitcode.com/acme/demo/issues/3#note_8', user: { login: 'owner' }, created_at: '2026-09-02T00:00:00Z' }])
    return json([])
  }) as typeof globalThis.fetch
  const config = { repository: 'acme/demo', token: 'secret', login: 'bot', pollSeconds: 60, failuresBeforeError: 3, observeIssues: false, observePulls: false, observeComments: false, observeCi: false }
  const inline: Trigger = { id: 'c1', source: 'gitcode', threads: [{ source: 'gitcode', id: '9' }], actor: { source: 'gitcode', id: 'carol' }, human: true, at: '2026-09-09T00:00:00Z', text: '这一行', url: 'https://gitcode.com/acme/demo/pull/9#note_root', meta: { number: 9, isPr: true, kind: 'inline', commentId: 'root' } }
  try {
    const thread = await gitcodeThreadContext.read({} as Commands, inline, 'thread', undefined, config)
    expect(thread.messages.map(message => message.text)).toEqual(['Cache\n\nExplain the cache.', 'a.ts:2\n这一行', '同意', '别处'])
    expect(thread.messages[2]?.reply_to).toBe('https://gitcode.com/acme/demo/pull/9#note_root')
    expect((await gitcodeThreadContext.read({} as Commands, inline, 'parent', undefined, config)).messages).toHaveLength(1)
    const issue: Trigger = { ...inline, url: 'https://gitcode.com/acme/demo/issues/3#note_8', meta: { number: 3, isPr: false, kind: 'conversation', commentId: 8 } }
    const page = await gitcodeThreadContext.read({} as Commands, issue, 'thread', undefined, config)
    expect(page.messages.map(message => message.id)).toEqual(['https://gitcode.com/acme/demo/issues/3', 'https://gitcode.com/acme/demo/issues/3#note_8'])
  } finally { globalThis.fetch = previous }
})

it('anchors a GitCode review comment on the file line, then on the diff if that line is refused', async () => {
  const posted: unknown[] = []
  const fetch = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { line?: number }
    if ((init?.method ?? 'GET') === 'POST' && body.line) return new Response(JSON.stringify({ message: 'line' }), { status: 400 })
    if ((init?.method ?? 'GET') === 'POST') { posted.push(body); return json({}) }
    return json([])
  }) as typeof globalThis.fetch
  const client = new GitcodeClient({ owner: 'acme', repo: 'demo', token: 'secret', fetch })
  const patch = '@@ -1,2 +1,3 @@\n line\n+added\n line'
  const count = await publishGitcodeReview(client, 9, 'summary', [{ path: 'a.ts', line: 2, side: 'RIGHT', body: 'check this' }],
    [{ filename: 'a.ts', status: 'modified', patch }])
  expect(count).toBe(1)
  expect(posted[0]).toEqual({ body: 'summary' })
  expect(posted[1]).toEqual({ body: 'check this', path: 'a.ts', position: 3 })
})

it('does not bind a second open GitCode pull request to the same ticket', () => {
  const ticket = { follows: [{ thread: 'gitcode:4' }] } as Ticket
  expect(followsAnotherPull(ticket, 'gitcode:9')).toBe(true)
  expect(followsAnotherPull(ticket, 'gitcode:4')).toBe(false)
  expect(followsAnotherPull({ follows: [{ thread: 'gitcode:4', closed: { at: '2026-01-01', outcome: 'closed' } }] } as Ticket, 'gitcode:9')).toBe(false)
})

it('numbers a GitCode line comment by its place in the diff', () => {
  const patch = '@@ -1,2 +1,3 @@\n line\n+added\n line'
  expect(diffPosition(patch, 2, 'RIGHT')).toBe(3)
  expect(diffPosition(patch, 9, 'RIGHT')).toBeUndefined()
})

it('asks the same check model GitHub uses, and stores a scan when no model is configured', async () => {
  const store = new Map<string, unknown>()
  const asked: string[] = []
  const fetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname
    if (path.endsWith('/issues/3') && (init?.method ?? 'GET') === 'GET') return json({ number: 3, title: 'Need a gate', body: '## What\n\nAdd it.', state: 'open' })
    if (path.includes('ISSUE_TEMPLATE')) return json([])
    if (path.endsWith('/comments')) return json([])
    return json({})
  }) as typeof globalThis.fetch
  const client = new GitcodeClient({ owner: 'acme', repo: 'demo', token: 'secret', fetch })
  const settings = SettingsSchema.parse({ issueCheck: { enabled: true, provider: 'moark', model: 'deepseek-v4.1-flash' } })
  const reader = { analyze: async (user: string) => { asked.push(user); return 'not a model answer' } }
  const outcome = await checkGitcode({ get: key => store.get(String(key)) as never, set: (key, value) => { store.set(String(key), value) } },
    client, 3, settings, reader)
  expect(asked[0]).toContain('Title: Need a gate')
  expect(asked[0]).toContain('Templates:')
  expect(outcome?.passed).toBe(true)
  expect(store.get(String(KV.gitcode.check('3')))).toMatchObject({ passed: true })
  const scan = SettingsSchema.parse({ issueCheck: { enabled: true } })
  asked.length = 0
  store.clear()
  await checkGitcode({ get: key => store.get(String(key)) as never, set: (key, value) => { store.set(String(key), value) } }, client, 3, scan)
  expect(asked).toEqual([])
})

it('calls the GitCode paths for a pull request and an issue', async () => {
  const seen: { method: string; url: string; body?: string }[] = []
  const fetch = (async (url: string, init?: RequestInit) => {
    seen.push({ method: init?.method ?? 'GET', url, ...init?.body ? { body: String(init.body) } : {} })
    const path = new URL(url).pathname
    if (path.endsWith('/issues/4')) return json({ number: 4, title: 'Gate', body: 'text', state: 'opened', user: { login: 'author' }, assignee: { login: 'owner' } })
    if (path.endsWith('/pulls/7')) return json({ number: 7, title: 'PR', body: 'Fixes #4', state: 'open', user: { login: 'author' }, head: { sha: 'abc' }, assignees: [{ login: 'owner' }] })
    if (path.endsWith('/contents/MAINTAINERS')) return json({ content: Buffer.from('- owner\n').toString('base64'), encoding: 'base64' })
    if (path.endsWith('/pulls/7/files')) return json([{ filename: 'src/app/runtime.ts' }])
    if (path.endsWith('/merge')) return json({ merged: true, message: 'ok' })
    return json({})
  }) as typeof globalThis.fetch
  const forge = new GitcodeForge(new GitcodeClient({ owner: 'acme', repo: 'demo', token: 'secret', fetch }), 'bot')
  const issue = await forge.load(4, false)
  expect(issue.state).toBe('open')
  expect(issue.assignees).toEqual([{ login: 'owner' }])
  expect(await forge.maintainers()).toBe('- owner\n')
  expect(await forge.changedPaths(7)).toEqual(['src/app/runtime.ts'])
  await forge.addAssignee(4, 'owner', false)
  await forge.merge(7)
  expect(seen.some(call => call.url.includes('access_token') || call.url.includes('secret'))).toBe(false)
  expect(seen.some(call => call.method === 'PATCH' && call.url.endsWith('/issues/4') && call.body?.includes('assignee=owner'))).toBe(true)
  expect(seen.some(call => call.method === 'PUT' && call.url.endsWith('/pulls/7/merge'))).toBe(true)
  expect(seen[0]?.url).toContain('/repos/acme/demo/issues/4')
})

const stores: Store[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })

it('routes a GitCode mention through the forge and leaves the GitHub CLI untouched', async () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'gitcode-')), 'db'))
  stores.push(store)
  const current = (): Settings => SettingsSchema.parse({ policy: { workflow: { fallback: ['owner'], prByPath: true } } })
  store.saveSettings(current())
  const comments: string[] = []
  const item: ForgeItem = { number: 9, title: 'Gate', body: 'Add it.', state: 'open', user: { login: 'author' }, labels: [], assignees: [{ login: 'owner' }] }
  const forge: Forge = { login: 'bot', load: async () => item, comments: async () => [{ id: 1, actor: 'author', text: 'hello' }],
    changedPaths: async () => [], maintainers: async () => '- owner\n', comment: async (_number, body) => { comments.push(body) },
    addAssignee: async () => {}, closeIssue: async () => {}, closePull: async () => {}, merge: async () => ({ merged: true }) }
  const started: Ticket[] = []
  let engine: Engine
  const executor = { start: (ticket: Ticket) => { started.push(ticket); engine.assignmentStarted(ticket.id, 'a') }, deliver: () => {}, stop: () => {} }
  engine = new Engine({ repo: store, scope: { scope: () => ({ listened: true, observed: false }) },
    policy: () => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'delegated' }),
      revalidate: () => true, admitsInferred: () => false }),
    assessor: { request: () => {} }, executor, outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
    prepareTicket: (ticket, outcome) => ({ ...ticket, execution: ticketExecution(ticket, outcome, current(), '/tmp/dsh-work') }) })
  const github = () => { throw new Error('GitHub CLI') }
  const workflow = new WorkflowDispatch(github as () => Commands, store, current, engine, () => 'SunMao666', () => {}, undefined, undefined, undefined, () => forge)
  const trigger: Trigger = { id: 'm1', source: 'gitcode', threads: [{ source: 'gitcode', id: '9' }], actor: { source: 'gitcode', id: 'owner' },
    human: true, at: '2026-09-09T00:00:00.000Z', text: '@bot 解释一下',
    channel: { source: 'gitcode', thread: 'gitcode:9', address: { number: '9' } }, meta: { number: 9, isPr: false } }
  await workflow.mention(trigger)
  expect(started[0]?.mandate.basis).toMatchObject({ via: 'delegation', task: 'explain' })
  expect(comments.join('\n')).toContain('已指定 @owner')
  expect(comments.join('\n')).not.toContain('工单')
  expect(store.get(KV.gitcode.owner('9'))?.login).toBe('owner')
  expect(store.get(KV.workflow.owner('9'))).toBeUndefined()
})

it('delegates a mention on the poll after the cursor exists, and ignores the agent itself', async () => {
  const config: GitcodeConfig = { repository: 'acme/demo', token: 'secret', login: 'bot', pollSeconds: 60, failuresBeforeError: 3,
    observeIssues: false, observePulls: false, observeComments: false, observeCi: false }
  const rows = new Map<string, unknown>()
  const delegated: Trigger[] = []
  const ctx = { state: { get: (key: string) => rows.get(key), set: (key: string, value: unknown) => { rows.set(String(key), value) }, keys: () => [] },
    report: () => {}, config: () => config, threads: { subscribed: () => [] }, tickets: { open: () => [] },
    delegate: async (trigger: Trigger) => { delegated.push(trigger) } } as unknown as SourceContext
  const signal = new AbortController().signal
  const fetch = (async (url: string) => {
    const path = new URL(url).pathname
    if (path.endsWith('/issues/comments')) return json([{ id: 3, body: '@bot 解释一下', user: { login: 'owner' }, created_at: '2026-09-09T00:00:10.000Z',
      target: { issue: { number: 9 } } }, { id: 4, body: '@bot 解释一下', user: { login: 'bot' }, created_at: '2026-09-09T00:00:11.000Z', target: { issue: { number: 9 } } }])
    return json([])
  }) as typeof globalThis.fetch
  const previous = globalThis.fetch
  globalThis.fetch = fetch
  try {
    await pollRound(ctx, config, signal)
    expect(delegated).toEqual([])
    rows.set(KV.gitcode.since, '2026-09-09T00:00:00.000Z')
    await pollRound(ctx, config, signal)
  } finally { globalThis.fetch = previous }
  expect(delegated).toHaveLength(1)
  expect(delegated[0]?.source).toBe('gitcode')
  expect(delegated[0]?.meta).toMatchObject({ number: 9, isPr: false })
})

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
