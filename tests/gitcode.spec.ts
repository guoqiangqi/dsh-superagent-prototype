/** GitCode stays on its own API and its own issue numbers, and a mention does not call the GitHub CLI. */
import { mkdtempSync } from 'node:fs'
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
import { KV } from '../src/kv.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { pollRound, type GitcodeConfig } from '../src/sources/gitcode.ts'
import type { SourceContext } from '../src/sources/host.ts'

it('normalizes GitCode states and comment ids', () => {
  expect(gitcodeState('opened')).toBe('open')
  expect(gitcodeState('close')).toBe('closed')
  expect(commentId(12)).toBe(12)
  expect(commentId('12')).toBe(12)
  expect(commentId('abc')).toBe(commentId('abc'))
  expect(commentId('abc')).not.toBe(commentId('abd'))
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
    observeIssues: false, observePulls: false, observeComments: false }
  const rows = new Map<string, unknown>()
  const delegated: Trigger[] = []
  const ctx = { state: { get: (key: string) => rows.get(key), set: (key: string, value: unknown) => { rows.set(String(key), value) } },
    report: () => {}, config: () => config, threads: { subscribed: () => [] },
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
