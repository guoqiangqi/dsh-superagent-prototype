import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  createThursdayDemoHost,
  CommunityMcpGatewayService,
  GitcodeIdentityResolver,
  McpProtocolDispatcher,
  createGatewayRequestHandler,
} from '../src/index.ts'
import type { ResolvedCommunityIdentity } from '../src/types.ts'

async function invokeHttp(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  method: string,
  url: string,
  token: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ readonly status: number; readonly json: any; readonly raw: string }> {
  let status = 200
  let raw = ''
  const req = Readable.from(body !== undefined ? [JSON.stringify(body)] : []) as unknown as IncomingMessage
  req.method = method
  req.url = url
  req.headers = {
    host: '127.0.0.1:3088',
    ...headers,
    authorization: `Bearer ${token}`,
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
  }
  const res = {
    writeHead(code: number) { status = code; return this },
    setHeader() { return this },
    end(chunk?: string) { raw += chunk ?? '' },
  } as unknown as ServerResponse
  await handler(req, res)
  let json: any = null
  try { json = raw ? JSON.parse(raw) : null } catch {}
  return { status, json, raw }
}

test('Guardrail 1: 4-role RBAC write-boundary matrix (maintainer, path-scoped committer, candidate, admin, contributor)', async () => {
  const host = await createThursdayDemoHost()
  const auth = new GitcodeIdentityResolver({
    repository: host.repository,
    platform: host.platform,
    allowDemoPersonas: true,
  })
  const service = new CommunityMcpGatewayService({ host, auth })
  const identities: Record<string, ResolvedCommunityIdentity> = {
    'tok-maintainer': {
      login: 'qianzehong', displayName: 'Maintainer', platform: 'gitcode', repository: host.repository,
      role: 'maintainer', authMode: 'demo_persona',
      capabilities: { canPrecheckContract: true, canQueryOwnProgress: true, canViewMaintainerInbox: true, canViewCandidateCoReview: true, canApproveDraftAndDecision: true, canInitiatePreemptTakeover: true, canValidateRepoPolicyDraft: true, canAccessAdminConsole: false },
    },
    'tok-committer-scoped': {
      login: 'path-committer', displayName: 'Scoped Committer', platform: 'gitcode', repository: host.repository,
      role: 'committer', committerScope: 'path_scoped', authMode: 'demo_persona',
      capabilities: { canPrecheckContract: true, canQueryOwnProgress: true, canViewMaintainerInbox: true, canViewCandidateCoReview: true, canApproveDraftAndDecision: true, canInitiatePreemptTakeover: false, canValidateRepoPolicyDraft: true, canAccessAdminConsole: false },
    },
    'tok-candidate': {
      login: 'wanghuan0324', displayName: 'Candidate', platform: 'gitcode', repository: host.repository,
      role: 'contributor', authMode: 'demo_persona',
      candidateObservation: { gitcodeId: 'wanghuan0324', mentor: 'qianzehong', paths: ['cmake/'], expiresAt: '2027-01-01T00:00:00Z', source: 'sig_roster' },
      capabilities: { canPrecheckContract: true, canQueryOwnProgress: true, canViewMaintainerInbox: true, canViewCandidateCoReview: true, canApproveDraftAndDecision: false, canInitiatePreemptTakeover: false, canValidateRepoPolicyDraft: false, canAccessAdminConsole: false },
    },
    'tok-admin': {
      login: 'ops-admin', displayName: 'Admin', platform: 'gitcode', repository: host.repository,
      role: 'contributor', isAdmin: true, authMode: 'demo_persona',
      capabilities: { canPrecheckContract: true, canQueryOwnProgress: true, canViewMaintainerInbox: false, canViewCandidateCoReview: false, canApproveDraftAndDecision: false, canInitiatePreemptTakeover: false, canValidateRepoPolicyDraft: false, canAccessAdminConsole: false },
    },
    'tok-contributor': {
      login: 'ext-contrib', displayName: 'Contributor', platform: 'gitcode', repository: host.repository,
      role: 'contributor', authMode: 'demo_persona',
      capabilities: { canPrecheckContract: true, canQueryOwnProgress: true, canViewMaintainerInbox: false, canViewCandidateCoReview: false, canApproveDraftAndDecision: false, canInitiatePreemptTakeover: false, canValidateRepoPolicyDraft: false, canAccessAdminConsole: false },
    },
  }
  service.authenticate = async (tok) => {
    const hit = tok ? identities[tok] : undefined
    if (!hit) return auth.resolveIdentity(tok, host.hub.currentPolicy())
    return hit
  }
  const dispatcher = new McpProtocolDispatcher(service)
  const handler = createGatewayRequestHandler({ service, dispatcher })

  // Prompt references must be usable by the current viewer, not just registered for another role.
  for (const [token, viewer] of Object.entries(identities)) {
    const rpc = async (method: string, params = {}) =>
      (await invokeHttp(handler, 'POST', '/mcp', token, { jsonrpc: '2.0', id: 1, method, params })).json
    const tools = new Set((await rpc('tools/list')).result.tools.map((t: { name: string }) => t.name))
    assert.equal(tools.has('community_maintainer_inbox'), viewer.capabilities.canViewMaintainerInbox)
    assert.equal(tools.has('community_review_draft'), viewer.capabilities.canApproveDraftAndDecision)
    const prompts = (await rpc('prompts/list')).result.prompts
    assert.equal(prompts.some((p: { name: string }) => p.name === 'triage-maintainer-inbox'), viewer.capabilities.canApproveDraftAndDecision)
    for (const { name } of prompts) {
      const args = name === 'precheck-before-pr' ? { title: 'docs: revise contributor guide' } : {}
      const text = (await rpc('prompts/get', { name, arguments: args })).result.messages[0].content.text
      const references = text.match(/\bcommunity_[a-z0-9_]+\b/g) ?? []
      assert.ok(references.length > 0)
      for (const tool of references) assert.ok(tools.has(tool), `${viewer.login} cannot call ${tool} in ${name}`)
    }
  }

  // 1. Maintainer sees inbox and can initiate + resume takeover
  const maintInbox = await invokeHttp(handler, 'GET', '/gateway/api/maintainer/inbox', 'tok-maintainer')
  assert.equal(maintInbox.status, 200)
  assert.ok(Array.isArray(maintInbox.json?.cards) && maintInbox.json.cards.length > 0)
  const maintTakeover = await invokeHttp(handler, 'POST', '/gateway/api/maintainer/takeover', 'tok-maintainer', {
    targetKind: 'pr', targetNumber: 18312, mode: 'initiate', reason: 'guardrail-check',
  })
  assert.equal(maintTakeover.status, 200)
  const maintResume = await invokeHttp(handler, 'POST', '/gateway/api/maintainer/takeover', 'tok-maintainer', {
    targetKind: 'pr', targetNumber: 18312, mode: 'resume', reason: 'guardrail-resume',
  })
  assert.equal(maintResume.status, 200)

  // 2. Candidate Committer can view inbox (co-review), MUST be denied independent draft approve & takeover (403)
  const candInbox = await invokeHttp(handler, 'GET', '/gateway/api/maintainer/inbox', 'tok-candidate')
  assert.equal(candInbox.status, 200)
  const candDraft = await invokeHttp(handler, 'POST', '/gateway/api/maintainer/drafts/fake-1', 'tok-candidate', { decision: 'approve' })
  assert.equal(candDraft.status, 403)
  const candTakeover = await invokeHttp(handler, 'POST', '/gateway/api/maintainer/takeover', 'tok-candidate', {
    targetKind: 'pr', targetNumber: 18312, mode: 'initiate',
  })
  assert.equal(candTakeover.status, 403)

  // 3. Path-scoped Committer cannot initiate maintainer-only preempt takeover (403)
  const commTakeover = await invokeHttp(handler, 'POST', '/gateway/api/maintainer/takeover', 'tok-committer-scoped', {
    targetKind: 'pr', targetNumber: 18312, mode: 'initiate',
  })
  assert.equal(commTakeover.status, 403)

  // 4. Contributor & read-only Admin are denied maintainer write routes (403)
  for (const tok of ['tok-contributor', 'tok-admin']) {
    for (const [method, url, body] of [
      ['POST', '/gateway/api/maintainer/drafts/fake-1', { decision: 'approve' }],
      ['POST', '/gateway/api/maintainer/decisions/CARD-1', { action: 'confirm_pr_selection' }],
      ['POST', '/gateway/api/maintainer/takeover', { targetKind: 'pr', targetNumber: 18312, mode: 'initiate' }],
      ['POST', '/gateway/api/policy/validate', { yamlText: 'version: 2\n' }],
    ] as const) {
      const r = await invokeHttp(handler, method, url, tok, body)
      assert.equal(r.status, 403, `${tok} must be denied on ${method} ${url}, got ${r.status}`)
    }
  }
})

test('Guardrail 2: concurrent double-approve on the same pending draft delivers at most once', async () => {
  const host = await createThursdayDemoHost()
  const auth = new GitcodeIdentityResolver({
    repository: host.repository,
    platform: host.platform,
    allowDemoPersonas: true,
  })
  const service = new CommunityMcpGatewayService({ host, auth })
  const dispatcher = new McpProtocolDispatcher(service)
  const handler = createGatewayRequestHandler({ service, dispatcher })

  const inbox = await invokeHttp(handler, 'GET', '/gateway/api/maintainer/inbox', 'demo-pat-east_yang')
  assert.equal(inbox.status, 200)
  const firstDraft = inbox.json?.drafts?.[0]
    ?? (inbox.json?.cards ?? []).map((c: any) => c.heldDraft).find(Boolean)
  assert.ok(firstDraft?.actionId, 'expected at least 1 pending draft in demo fixture')

  const [r1, r2] = await Promise.all([
    invokeHttp(handler, 'POST', `/gateway/api/maintainer/drafts/${encodeURIComponent(firstDraft.actionId)}`, 'demo-pat-east_yang', { decision: 'approve' }),
    invokeHttp(handler, 'POST', `/gateway/api/maintainer/drafts/${encodeURIComponent(firstDraft.actionId)}`, 'demo-pat-east_yang', { decision: 'approve' }),
  ])
  const okCount = [r1, r2].filter(r => r.status === 200).length
  const conflictCount = [r1, r2].filter(r => r.status === 404 || r.status === 409).length
  assert.equal(okCount, 1, `expected exactly 1 approval to succeed, got statuses [${r1.status}, ${r2.status}]`)
  assert.equal(conflictCount, 1, `expected second concurrent approval to be rejected cleanly, got statuses [${r1.status}, ${r2.status}]`)
})

test('Guardrail 3: workspace/summary 8s TTL cache serves warm hits and invalidates immediately after mutating ack POST', async () => {
  const host = await createThursdayDemoHost()
  const auth = new GitcodeIdentityResolver({
    repository: host.repository,
    platform: host.platform,
    allowDemoPersonas: true,
  })
  const service = new CommunityMcpGatewayService({ host, auth })
  const dispatcher = new McpProtocolDispatcher(service)
  const peerList = [{ id: 'demo-repo', repository: host.repository, platform: 'gitcode' as const }]

  let notifCalls = 0
  const origGetNotifs = service.getRoleNotifications.bind(service)
  service.getRoleNotifications = async (tok) => {
    notifCalls += 1
    return origGetNotifs(tok)
  }

  const handler = createGatewayRequestHandler({
    service,
    dispatcher,
    listAvailableProjects: () => peerList,
    resolveRepoService: () => ({ service, dispatcher }),
  })

  // 1st call populates cache
  const ws1 = await invokeHttp(handler, 'GET', '/gateway/api/workspace/summary', 'demo-pat-zhangyujia77')
  assert.equal(ws1.status, 200)
  const callsAfter1 = notifCalls
  assert.ok(callsAfter1 >= 1)

  // 2nd immediate call hits cache (0 additional backend fetches)
  const ws2 = await invokeHttp(handler, 'GET', '/gateway/api/workspace/summary', 'demo-pat-zhangyujia77')
  assert.equal(ws2.status, 200)
  assert.equal(notifCalls, callsAfter1, '2nd workspace/summary call within 8s TTL must hit cache')

  // Mutating POST /notifications/ack MUST invalidate cache immediately
  const firstNotifId = ws1.json?.notifications?.[0]?.notificationId ?? 'probe-notif-1'
  const ack = await invokeHttp(
    handler,
    'POST',
    `/gateway/api/notifications/ack?repo=${encodeURIComponent(host.repository)}`,
    'demo-pat-zhangyujia77',
    { notificationIds: [firstNotifId] },
  )
  assert.equal(ack.status, 200)

  const ws3 = await invokeHttp(handler, 'GET', '/gateway/api/workspace/summary', 'demo-pat-zhangyujia77')
  assert.equal(ws3.status, 200)
  assert.ok(notifCalls > callsAfter1, 'workspace/summary must re-fetch immediately after mutating ack POST')
  const ackedIds = ws3.json?.acknowledgedByRepo?.[host.repository] ?? []
  assert.ok(ackedIds.includes(firstNotifId), 'acknowledged notification must be visible immediately after invalidation')
})

test('Guardrail 4: MCP prompt contract, PR number discovery and public precheck guidance', async () => {
  const host = await createThursdayDemoHost()
  const auth = new GitcodeIdentityResolver({
    repository: host.repository,
    platform: host.platform,
    allowDemoPersonas: true,
  })
  const service = new CommunityMcpGatewayService({ host, auth })
  const dispatcher = new McpProtocolDispatcher(service)
  const handler = createGatewayRequestHandler({ service, dispatcher })
  const { json: listed } = await invokeHttp(handler, 'POST', '/mcp', 'demo-pat-zhangyujia77', { jsonrpc: '2.0', id: 1, method: 'prompts/list' })
  const fix = listed.result.prompts.find((p: { name: string }) => p.name === 'fix-my-pr-ci')
  assert.equal(fix.arguments.find((a: { name: string }) => a.name === 'prNumber').required, false)
  assert.equal(fix.arguments.some((a: { name: string }) => a.name === 'repo'), false)

  for (const [name, args, token] of [
    ['precheck-before-pr', { title: 'docs: update readme', changedPaths: 'src/a.ts, password=syntheticOnly' }, 'demo-pat-zhangyujia77'],
    ['fix-my-pr-ci', { prNumber: '0' }, 'demo-pat-zhangyujia77'],
    ['fix-my-pr-ci', { prNumber: '9007199254740992' }, 'demo-pat-zhangyujia77'],
    ['fix-my-pr-ci', {}, 'demo-pat-zhangyujia77'],
    ['fix-my-pr-ci', { prNumber: '42' }, 'demo-pat-zhangyujia77'],
    ['triage-maintainer-inbox', {}, 'demo-pat-east_yang'],
  ] as const) {
    const res = await dispatcher.dispatch({
      jsonrpc: '2.0', id: 1, method: 'prompts/get',
      params: { name, arguments: args },
    }, token) as { result?: { messages?: Array<{ content?: { text?: string } }> } }
    const text = res?.result?.messages?.map(m => m.content?.text ?? '').join('\n') ?? ''
    assert.ok(text.length > 20, `prompt ${name} must return non-empty instructions`)
    assert.doesNotMatch(text, /18312/, `prompt ${name} must NEVER fabricate hardcoded demo PR 18312`)
    assert.doesNotMatch(text, /<!--|recent_2d_handled|median_response_hours/, `prompt ${name} must not leak raw markup or internal metric names`)
    assert.match(text, /platform=/, `prompt ${name} must include explicit platform context`)
    assert.match(text, /repository=/, `prompt ${name} must include explicit repository context`)
    const { json: catalog } = await invokeHttp(handler, 'POST', '/mcp', token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const visibleTools = new Set(catalog.result.tools.map((t: { name: string }) => t.name))
    for (const tool of text.match(/\bcommunity_[a-z0-9_]+\b/g) ?? []) assert.ok(visibleTools.has(tool))
    if (name === 'fix-my-pr-ci') {
      if ('prNumber' in args && args.prNumber === '42') assert.match(text, /prNumber=42/)
      else {
        assert.match(text, /community_my_work_status.*community_diagnose_my_pr_ci/)
        assert.doesNotMatch(text, /prNumber=\d+/)
      }
    } else if (name === 'precheck-before-pr') {
      assert.match(text, /community_get_precheck_contract.*community_precheck_submission.*kind=pr.*title.*body.*changedPaths/)
      assert.doesNotMatch(text, /syntheticOnly/)
    }
  }
})

test('Guardrail 5: workspace/summary isolates upstream 500/timeout failure on one peer repo without blanking healthy peer repos', async () => {
  const host = await createThursdayDemoHost()
  const auth = new GitcodeIdentityResolver({
    repository: host.repository,
    platform: host.platform,
    allowDemoPersonas: true,
  })
  const healthySvc = new CommunityMcpGatewayService({ host, auth })
  const healthyDisp = new McpProtocolDispatcher(healthySvc)
  const failingSvc = new CommunityMcpGatewayService({ host, auth })
  failingSvc.getMyWorkStatus = async () => { throw new Error('Upstream GitCode 502 Bad Gateway') }
  const failingDisp = new McpProtocolDispatcher(failingSvc)

  const peerList = [
    { id: 'repo-ok', repository: host.repository, platform: 'gitcode' as const },
    { id: 'repo-502', repository: 'org/flaky-repo', platform: 'gitcode' as const },
  ]
  const handler = createGatewayRequestHandler({
    service: healthySvc,
    dispatcher: healthyDisp,
    listAvailableProjects: () => peerList,
    resolveRepoService: (sel) => sel.includes('flaky-repo') || sel === 'repo-502'
      ? { service: failingSvc, dispatcher: failingDisp }
      : { service: healthySvc, dispatcher: healthyDisp },
  })
  const ws = await invokeHttp(handler, 'GET', '/gateway/api/workspace/summary', 'demo-pat-zhangyujia77')
  assert.equal(ws.status, 200)
  const okBucket = (ws.json?.repositories ?? []).find((r: any) => r.id === 'repo-ok')
  const badBucket = (ws.json?.repositories ?? []).find((r: any) => r.id === 'repo-502')
  assert.ok(okBucket && !okBucket.error, 'healthy peer repo must remain unaffected when sibling throws 502')
  assert.match(String(badBucket?.error ?? ''), /502 Bad Gateway/)
})

test('Guardrail 6: standard multi-repo MCP client handshake (resources/list, prompts/list, prompts/get inline repo) succeeds without X-Community-Repo', async () => {
  const host = await createThursdayDemoHost()
  const auth = new GitcodeIdentityResolver({
    repository: host.repository,
    platform: host.platform,
    allowDemoPersonas: true,
  })
  const svc = new CommunityMcpGatewayService({ host, auth })
  const disp = new McpProtocolDispatcher(svc)
  const peerList = [
    { id: 'repo-a', repository: host.repository, platform: 'gitcode' as const },
    { id: 'repo-b', repository: 'org/repo-b', platform: 'gitcode' as const },
  ]
  const handler = createGatewayRequestHandler({
    service: svc,
    dispatcher: disp,
    listAvailableProjects: () => peerList,
    resolveRepoService: () => ({ service: svc, dispatcher: disp }),
  })

  // 1. resources/list without repo header succeeds and advertises workspace resource
  const resList = await invokeHttp(handler, 'POST', '/mcp', 'demo-pat-zhangyujia77', {
    jsonrpc: '2.0', id: 1, method: 'resources/list', params: {},
  })
  assert.equal(resList.status, 200)
  assert.equal(resList.json?.error, undefined)
  assert.ok(
    (resList.json?.result?.resources ?? []).some((r: any) => r.uri === 'community://workspace/all-repos-summary'),
    'multi-repo resources/list must advertise community://workspace/all-repos-summary',
  )

  // 2. prompts/list without repo header succeeds (contributor sees 2 prompts, maintainer sees 3)
  const contribPrompts = await invokeHttp(handler, 'POST', '/mcp', 'demo-pat-zhangyujia77', {
    jsonrpc: '2.0', id: 2, method: 'prompts/list', params: {},
  })
  assert.equal(contribPrompts.json?.error, undefined)
  assert.equal((contribPrompts.json?.result?.prompts ?? []).length, 2)

  const maintPrompts = await invokeHttp(handler, 'POST', '/mcp', 'demo-pat-east_yang', {
    jsonrpc: '2.0', id: 3, method: 'prompts/list', params: {},
  })
  assert.equal(maintPrompts.json?.error, undefined)
  assert.equal((maintPrompts.json?.result?.prompts ?? []).length, 3)

  // 3. prompts/get with inline repo & platform succeeds without X-Community-Repo header!
  const promptGet = await invokeHttp(handler, 'POST', '/mcp', 'demo-pat-zhangyujia77', {
    jsonrpc: '2.0', id: 4, method: 'prompts/get',
    params: { name: 'precheck-before-pr', arguments: { repo: host.repository, platform: 'gitcode', title: 'docs: test' } },
  })
  assert.equal(promptGet.json?.error, undefined)
  const promptText = promptGet.json?.result?.messages?.[0]?.content?.text ?? ''
  assert.match(promptText, new RegExp(`platform=${host.platform ?? 'atomgit'}`))
  assert.match(promptText, new RegExp(host.repository.replace('/', '\\/')))
})

test('MCP discovery and per-call routing agree for same-slug peers, including stale headers and batches', async () => {
  const base = await createThursdayDemoHost()
  const repository = 'org/shared'
  const peers = (['gitcode', 'github'] as const).map(platform => ({ id: platform, repository, platform }))
  const services = peers.map(peer => {
    const host = { ...base, ...peer }
    const auth = new GitcodeIdentityResolver({ ...peer, allowDemoPersonas: true })
    const service = new CommunityMcpGatewayService({ host, auth })
    const authenticate = service.authenticate.bind(service)
    service.authenticate = async token => ({
      ...await authenticate(token), repository, platform: peer.platform,
      role: peer.platform === 'github' ? 'contributor' : 'maintainer',
    })
    return { service, dispatcher: new McpProtocolDispatcher(service) }
  })
  const handler = createGatewayRequestHandler({
    ...services[0]!,
    listAvailableProjects: () => peers,
    resolveRepoService: selector => services[peers.findIndex(p => selector === `${p.platform}:${repository}`)],
  })
  const request = async (body: unknown, header = '') => {
    const res = await invokeHttp(handler, 'POST', '/mcp', 'demo-pat-zhangyujia77', body, header ? { 'x-community-repo': header } : {})
    assert.equal(res.status, 200)
    return res.json
  }
  const rpc = (id: number, method: string, params = {}) => ({ jsonrpc: '2.0', id, method, params })
  const github = `github:${repository}`
  const gitcode = `gitcode:${repository}`
  for (const header of ['', github, gitcode]) {
    const { tools } = (await request(rpc(1, 'tools/list'), header)).result
    const { prompts } = (await request(rpc(2, 'prompts/list'), header)).result
    const fix = prompts.find((p: { name: string }) => p.name === 'fix-my-pr-ci')
    assert.equal(fix.arguments.find((a: { name: string }) => a.name === 'repo').required, !header)
    assert.equal(fix.arguments.find((a: { name: string }) => a.name === 'prNumber').required, false)
    assert.equal(tools.some((t: { name: string }) => t.name === 'community_review_draft'), header !== github)
    assert.equal(prompts.some((p: { name: string }) => p.name === 'triage-maintainer-inbox'), header !== github)
    const schema = tools.find((t: { name: string }) => t.name === 'community_get_item_journey').inputSchema
    assert.deepEqual(Object.keys(schema.properties).sort(), ['kind', 'number', 'platform', 'repo', 'repository'])
    assert.deepEqual(schema.required, ['kind', 'number'])
    assert.deepEqual(schema.anyOf, header ? undefined : [{ required: ['repo'] }, { required: ['repository'] }])
    if (header) assert.deepEqual(schema.dependentSchemas.platform.anyOf, [{ required: ['repo'] }, { required: ['repository'] }])
    assert.equal(schema.additionalProperties, false)
  }

  const who = (id: number, args = {}) => rpc(id, 'tools/call', { name: 'community_whoami', arguments: args })
  for (const header of [repository, 'github:org/removed', gitcode]) {
    const [prompt, explicit, alias, fallback, ambiguous, forbidden, denied] = await request([
      rpc(1, 'prompts/get', { name: 'fix-my-pr-ci', arguments: { repository, platform: 'github' } }),
      who(2, { repo: github }), who(3, { repository, platform: 'github' }), who(4), who(5, { repo: repository }),
      rpc(6, 'prompts/get', { name: 'triage-maintainer-inbox', arguments: { repo: github } }),
      rpc(7, 'tools/call', { name: 'community_review_draft', arguments: { repository, platform: 'github', actionId: 'dummy' } }),
    ], header)
    assert.match(prompt.result.messages[0].content.text, /repo=github:org\/shared.*community_my_work_status/)
    assert.equal(explicit.result.structuredContent.viewer.platform, 'github')
    assert.equal(alias.result.structuredContent.viewer.platform, 'github')
    if (header === gitcode) assert.equal(fallback.result.structuredContent.viewer.platform, 'gitcode')
    else assert.equal(fallback.error.data.code, header === repository ? 'AMBIGUOUS_COMMUNITY_REPO' : 'UNKNOWN_COMMUNITY_REPO')
    assert.equal(ambiguous.error.data.code, 'AMBIGUOUS_COMMUNITY_REPO')
    assert.equal(forbidden.error.data.code, 'MCP_PROMPT_FORBIDDEN')
    assert.equal(denied.error.data.status, 403)
  }
  for (const args of [{ repo: '' }, { repo: github, platform: 'gitcode' }, { repo: github, repository: gitcode }, { platform: 'github' }]) {
    assert.equal((await request(who(7, args), gitcode)).error.data.code, 'INVALID_REPO_SELECTOR')
  }
  const rest = await invokeHttp(handler, 'GET', '/gateway/api/whoami', 'demo-pat-zhangyujia77', undefined, { 'x-community-repo': repository })
  assert.equal(rest.status, 400)
  assert.equal(rest.json.code, 'AMBIGUOUS_COMMUNITY_REPO')
})

test('Guardrail: SA-COMP-05 strips cannTriageAdvisory for candidate_committer inbox cards, preserves lockedByProjectFloor on precheck, and allows x-community-platform in CORS', async () => {
  const host = await createThursdayDemoHost()
  const auth = new GitcodeIdentityResolver({
    repository: host.repository,
    platform: host.platform,
    allowDemoPersonas: true,
  })
  const svc = new CommunityMcpGatewayService({ host, auth })
  const disp = new McpProtocolDispatcher(svc)

  // 1. Candidate Committer (`TaoAnqi`) must NOT receive maintainer burnout/workload dossier (`cannTriageAdvisory`)
  const inbox = await svc.getMaintainerInbox('demo-pat-TaoAnqi')
  assert.ok(inbox.cards.length > 0, 'candidate committer should see paired read-only card(s)')
  for (const card of inbox.cards) {
    assert.equal(card.cannTrustAdvisory, undefined, 'candidate_committer must not see cannTrustAdvisory')
    assert.equal(card.cannTriageAdvisory, undefined, 'candidate_committer must not see cannTriageAdvisory')
    assert.equal(card.authorProfile, undefined, 'candidate_committer must not see authorProfile')
  }

  // 2. Precheck submission preserves `lockedByProjectFloor` on L-Org floor skills
  const precheck = await svc.precheckSubmission('demo-pat-zhangyujia77', {
    kind: 'pr',
    title: 'feat(ops): add unit test coverage',
    body: 'Fixes #100\nAdds tests for edge cases.',
    changedPaths: ['ops/add.cc'],
  })
  const floorSpecs = precheck.matchedVerification.mountedSpecs.filter(s => s.lockedByProjectFloor)
  assert.ok(floorSpecs.some(s => s.id === 'issue-precheck-skill' || s.id === 'pr-precheck-skill'))

  // 3. CORS access-control-allow-headers includes x-community-platform
  const handler = createGatewayRequestHandler({ service: svc, dispatcher: disp })
  let capturedHeaders: Record<string, string> = {}
  const fakeReq: any = {
    method: 'OPTIONS',
    url: '/gateway/api/whoami',
    headers: { host: '127.0.0.1:3088', origin: 'http://127.0.0.1:3090' },
    [Symbol.asyncIterator]: async function* () {},
  }
  const fakeRes: any = {
    setHeader: (k: string, v: string) => { capturedHeaders[k.toLowerCase()] = v },
    writeHead: () => {},
    end: () => {},
  }
  await handler(fakeReq, fakeRes)
  assert.match(capturedHeaders['access-control-allow-headers'] ?? '', /x-community-platform/i)
})

test('Stage scope precedes aggregation, truncation, discovery and every REST/MCP selector', async () => {
  const base = await createThursdayDemoHost()
  const peers = [
    { id: 'a', repository: 'org/a', platform: 'gitcode' },
    { id: 'gh', repository: 'org/b', platform: 'github' },
    { id: 'b', repository: 'org/b', platform: 'gitcode' },
    { id: 'shared', repository: 'org/community', platform: 'gitcode' },
  ] as const
  const touched: string[] = []
  const bundles = peers.map(peer => {
    const host = { ...base, ...peer }
    const auth = new GitcodeIdentityResolver({ ...peer, allowDemoPersonas: true })
    const service = new CommunityMcpGatewayService({ host, auth })
    const authenticate = service.authenticate.bind(service)
    service.authenticate = async token => {
      touched.push(peer.id)
      return { ...await authenticate(token), repository: peer.repository, platform: peer.platform }
    }
    service.getMyWorkStatus = async token => ({
      viewer: await service.authenticate(token),
      items: Array.from({ length: peer.id === 'a' ? 65 : peer.id === 'b' ? 1 : 0 }, (_, i) => ({
        kind: 'issue' as const, number: 100 - i, title: peer.id, state: 'open' as const,
        statusSummary: '待整改', waitingReason: '缺少环境', stage: 'I0' as const,
        author: 'zhangyujia77', pendingApproverRoles: [], missingVerificationReceipts: [],
        nextContributorAction: '补充环境', appealEntry: { available: false, instruction: '' },
      })),
    })
    service.getRoleNotifications = async token => ({
      viewer: await service.authenticate(token), items: [], acknowledgedIds: [],
      repository: peer.repository, totalCount: 0, actionNeededCount: 0, urgentPopupCount: 0, unreadDotCount: 0,
    })
    return { service, dispatcher: new McpProtocolDispatcher(service) }
  })
  const resolutions: string[] = []
  const handler = createGatewayRequestHandler({
    ...bundles[0]!, listAvailableProjects: () => peers,
    resolveRepoService: selector => {
      resolutions.push(selector)
      return bundles[peers.findIndex(p => [p.id, p.repository, p.platform + ':' + p.repository].includes(selector))]
    },
  })
  const scope = 'gitcode:org/b,gitcode:org/community'
  const call = (path: string, body?: unknown, extra = {}) => invokeHttp(handler, body ? 'POST' : 'GET', path,
    'demo-pat-zhangyujia77', body, { 'x-community-repo-scope': scope, 'x-community-repo': 'gitcode:org/b', ...extra })
  const ws = await call('/gateway/api/workspace/summary')
  assert.equal(ws.status, 200)
  assert.deepEqual(ws.json.pendingItems.map((x: any) => x.repository), ['org/b'])
  assert.equal(ws.json.pendingItems[0].needsContributorAction, true)
  assert.equal(ws.json.totals.repositoriesCount, 2)
  for (const route of ['repos', 'health']) {
    const result = await call('/gateway/api/' + route)
    assert.deepEqual(result.json.repositories.map((r: any) => r.id), ['b', 'shared'])
    assert.equal(result.json.mode, 'multi-repo')
    assert.doesNotMatch(result.raw, /org\/a/)
  }
  const threadRoute = '/gateway/api/threads/issue/10820/comments'
  assert.equal((await call(threadRoute, undefined, { 'x-community-repo': 'org/a' })).status, 403)
  assert.equal((await call(threadRoute + '?repo=org/a')).status, 403)
  assert.equal((await call(threadRoute.replace('10820', '0'))).status, 400)
  const thread = await call(threadRoute)
  assert.equal(thread.status, 200)
  assert.equal(thread.json.thread.repository, 'org/b')
  assert.equal(thread.json.thread.number, 10820)
  const who = await call('/gateway/api/whoami', undefined, { 'x-community-repo': 'org/b' })
  assert.equal(who.json.viewer.platform, 'gitcode')
  for (const query of ['repo=a', 'repo=org/a', 'repo=org/b&repo=a', 'platform=github', 'repository=org/a']) {
    assert.equal((await call('/gateway/api/whoami?' + query)).status, 403)
  }
  for (const path of ['notifications/ack', 'maintainer/takeover', 'maintainer/decisions/1', 'maintainer/drafts/1']) {
    assert.equal((await call('/gateway/api/' + path, {}, { 'x-community-repo': 'a' })).status, 403)
  }
  for (const raw of ['', '*', 'org/a', 'gitcode:org/missing', 'gitcode:org/missing,gitcode:org/b', scope + ',']) {
    assert.equal((await call('/gateway/api/repos', undefined, { 'x-community-repo-scope': raw })).status, 403)
  }
  const only = await call('/gateway/api/repos', undefined, { 'x-community-repo-scope': 'gitcode:org/b,gitcode:org/missing' })
  assert.equal(only.json.mode, 'single-repo')
  const rpc = (id: number, params: unknown, method = 'tools/call') => ({ jsonrpc: '2.0', id, method, params })
  const whose = 'community_whoami'
  const batch = await call('/mcp', [
    rpc(1, { name: whose, arguments: { repository: 'org/b' } }),
    rpc(2, { name: whose, repo: 'org/a' }),
    rpc(3, { name: whose, arguments: { repository: 'org/b', platform: 'github' } }),
    rpc(4, { name: 'community_list_repositories' }),
    rpc(5, { name: 'community_workspace_summary' }),
    rpc(6, { uri: 'community://workspace/all-repos-summary' }, 'resources/read'),
    rpc(7, { name: 'community_workspace_summary', arguments: { repo: 'a' } }),
    rpc(8, { name: 'community_list_repositories', repo: 'a' }),
    rpc(9, { name: whose, arguments: { repo: 'b:gitcode' } }),
    rpc(10, { name: whose, arguments: { repo: 'a:gitcode' } }),
  ])
  assert.equal(batch.json[0].result.structuredContent.viewer.platform, 'gitcode')
  assert.equal(batch.json[8].result.structuredContent.viewer.repository, 'org/b')
  for (const i of [1, 2, 6, 7, 9]) assert.equal(batch.json[i].error.data.code, 'REPO_OUT_OF_SCOPE')
  for (const i of [3, 4, 5]) assert.doesNotMatch(JSON.stringify(batch.json[i]), /org\/a|github/)
  assert.deepEqual(new Set(touched), new Set(['b', 'shared']))
  assert.deepEqual(new Set(resolutions), new Set(scope.split(',')))
  // The first scoped peer is writable. Auxiliary peers are available for reading only.
  const shared = { 'x-community-repo': 'shared' }
  const writes = ['community_submit_appeal', 'community_review_draft', 'community_confirm_decision', 'community_preempt_takeover']
  const before = touched.length
  for (const path of ['notifications/ack', 'contributor/appeals', 'maintainer/takeover', 'maintainer/drafts/1',
    'maintainer/decisions/1', 'demo/reset', 'workspace/refresh']) {
    const blocked = await call('/gateway/api/' + path, {}, shared)
    assert.equal(blocked.status, 403, path)
    assert.equal(blocked.json.code, 'SCOPED_REPO_READ_ONLY')
  }
  const direct = await call('/mcp', rpc(11, { name: writes[0] }), shared)
  assert.equal(direct.json.error.data.code, 'SCOPED_REPO_READ_ONLY')
  assert.equal(touched.length, before)
  const mixed = await call('/mcp', [
    ...writes.map((name, n) => rpc(20 + n, { name, arguments: { repository: 'org/community', platform: 'gitcode' } })),
    rpc(25, { name: writes[0], repo: 'shared:gitcode' }),
    rpc(26, { name: whose, arguments: { repo: 'shared' } }),
    rpc(27, { name: whose }),
  ])
  for (const response of mixed.json.slice(0, 5)) assert.equal(response.error.data.code, 'SCOPED_REPO_READ_ONLY')
  assert.equal(mixed.json[5].result.structuredContent.viewer.repository, 'org/community')
  assert.equal(mixed.json[6].result.structuredContent.viewer.repository, 'org/b')
  assert.deepEqual(new Set(touched.slice(before)), new Set(['shared', 'b']))
  assert.equal((await call('/gateway/api/notifications/ack', { notificationIds: [] })).status, 200)
  assert.equal((await invokeHttp(handler, 'POST', '/gateway/api/notifications/ack', 'demo-pat-zhangyujia77',
    { notificationIds: [] }, shared)).status, 200)
  const noScope = await invokeHttp(handler, 'GET', '/gateway/api/workspace/summary', 'demo-pat-zhangyujia77')
  assert.equal(noScope.json.pendingItems.length, 60)
  assert.ok(touched.includes('a'))
  assert.ok(touched.includes('gh'))
})
