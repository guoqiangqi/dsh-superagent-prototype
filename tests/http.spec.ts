import { createHmac } from 'node:crypto'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { registerHttp } from '../src/app/http.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1') {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(await call('PUT', 'settings/review', { value: {}, revision: 0 })).toMatchObject({ status: 200 })
  expect(await call('PUT', 'settings/issueCheck', { value: { enabled: true }, revision: 0 })).toMatchObject({ status: 200 })
  expect(saves).toHaveLength(6)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' }, { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  // Management routes require a loopback Web server.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

it('handles POST sources/:id/poke and fail-closed HMAC/token verification on /orchestrator/webhooks/gitcode', async () => {
  const pokes: unknown[] = []
  let corpusSynced = 0
  let webhookSecret = ''
  let rawHandler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { rawHandler = route.handler; return () => {} } } }
  registerHttp(ctx as never, {
    ready: Promise.resolve(),
    store: {
      settings: () => ({
        sources: { gitcode: { enabled: true, config: { repository: 'cann-demo/ops-nn', ...(webhookSecret ? { webhookSecret } : {}) } } },
      }),
    },
    sources: {
      poke: (id: string, opts?: unknown) => {
        pokes.push({ id, opts })
        return { accepted: id === 'gitcode', coalesced: false, watchers: 1 }
      },
    },
    dedup: { syncNow: async () => { corpusSynced += 1 } },
  } as unknown as HttpHost)

  const sendRaw = async (url: string, body: string, headers: Headers) => {
    let status = 0, text = ''
    const buf = Buffer.from(body, 'utf8')
    const req = { method: 'POST', url, headers, async *[Symbol.asyncIterator]() { yield buf } }
    await rawHandler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: text ? JSON.parse(text) as Record<string, unknown> : {} }
  }

  // 1) Loopback Admin `POST /orchestrator/api/sources/gitcode/poke`
  const pokeRes = await sendRaw('/orchestrator/api/sources/gitcode/poke', JSON.stringify({ reason: 'twin_sync', debounceMs: 0 }), {
    host: '127.0.0.1:3082', 'x-orchestrator-request': '1',
  })
  expect(pokeRes).toEqual({
    status: 200,
    body: { accepted: true, coalesced: false, watchers: 1, corpusSyncTriggered: true },
  })
  expect(pokes).toHaveLength(1)
  expect(corpusSynced).toBe(1)

  // 2) Webhook fails closed (403) when `webhookSecret` is unset or invalid
  expect((await sendRaw('/orchestrator/webhooks/gitcode', '{"event":"issue"}', { 'x-gitcode-token': 'any' })).status).toBe(403)
  webhookSecret = 'whsec_test_9988'
  expect((await sendRaw('/orchestrator/webhooks/gitcode', '{"event":"issue"}', { 'x-gitcode-token': 'wrong' })).status).toBe(403)

  // 3) Valid `X-GitCode-Token` and valid `X-GitCode-Signature-256` HMAC both wake polling
  const okToken = await sendRaw('/orchestrator/webhooks/gitcode', '{"event":"issue"}', { 'x-gitcode-token': 'whsec_test_9988' })
  expect(okToken.status).toBe(200)
  const payload = '{"event":"merge_request","number":12}'
  const sig = `sha256=${createHmac('sha256', webhookSecret).update(payload).digest('hex')}`
  const okHmac = await sendRaw('/orchestrator/webhooks/gitcode', payload, { 'x-gitcode-signature-256': sig })
  expect(okHmac.status).toBe(200)
  expect(pokes).toHaveLength(3)
})
