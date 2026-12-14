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
import { listMcpToolsForRank } from '../src/mcp/protocol.ts'
import type { ResolvedCommunityIdentity } from '../src/types.ts'

async function invokeHttp(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  method: string,
  url: string,
  token: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly json: any; readonly raw: string }> {
  let status = 200
  let raw = ''
  const req = Readable.from(body !== undefined ? [JSON.stringify(body)] : []) as unknown as IncomingMessage
  req.method = method
  req.url = url
  req.headers = {
    host: '127.0.0.1:3088',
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

test('Guardrail 4: global MCP prompts & decision-view content contract (100% registered tools, zero 18312 fallback, zero internal metric leaks)', async () => {
  const host = await createThursdayDemoHost()
  const auth = new GitcodeIdentityResolver({
    repository: host.repository,
    platform: host.platform,
    allowDemoPersonas: true,
  })
  const service = new CommunityMcpGatewayService({ host, auth })
  const dispatcher = new McpProtocolDispatcher(service)
  const registeredTools = new Set(listMcpToolsForRank(99, { includeListReposTool: true }).map(t => t.name))

  for (const [name, args, token] of [
    ['precheck-before-pr', { title: 'docs: update readme' }, 'demo-pat-zhangyujia77'],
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
    for (const cited of text.match(/\bcommunity_[a-z0-9_]+\b/g) ?? []) {
      assert.ok(registeredTools.has(cited), `prompt ${name} cites unregistered MCP tool "${cited}"`)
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
