/**
 * End-to-End Integration & Security Redline Tests for `@community-workflows/mcp-gateway`.
 *
 * Tests real `policy-engine` compilation & gates, real `dsh-contributor-trust-gate` (v0.3.0) and
 * `dsh-maintainer-triage` (v0.6.1) Python/Node executions, real HTTP `/mcp` + `/gateway/api/*` routes,
 * and real `stdio` subprocess MCP framing (newline-delimited & Content-Length).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server, createServer as createRawHttpServer, request as rawHttpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { after, before, describe, it, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  compilePolicy,
  createCordisPolicyEngineService,
  createSaRuntimePolicyBridge,
  InMemoryPolicyStateStore,
  type SaForgeLike,
  type SigRosterBundle,
} from '../../policy-engine/src/index.ts'
import {
  CannProfileEnhancer,
  CommunityMcpGatewayService,
  composeSaEnginePolicy,
  createCapturingBaselineForge,
  createGatewayHttpServer,
  createGatewayRequestHandler,
  createSaMcpGatewayHost,
  createSaPolicyEngineBridgeGatewayHost,
  createThursdayDemoHost,
  DEMO_REPO_POLICY_YAML,
  DEMO_SIG_ROSTER_BUNDLE,
  detectPublicDesensitizationViolation,
  GitcodeIdentityResolver,
  InMemoryAtomGitForge,
  isAllowedGatewayHost,
  MCP_GATEWAY_VERSION,
  McpProtocolDispatcher,
  mountSaRuntimeMcpGateway,
  redactDiagnosticText,
  resolveRoleFromCompiledPolicy,
  resolveSaEngineActorRole,
  type SaPolicyEngineBridgeLike,
  scanTextForSecrets,
  toLegacySaSettings,
  wrapSaRuntimeForge,
} from '../src/index.ts'

import { detectSubmissionCollisions } from '../src/bridges/sa-runtime-host.ts'

const CLI_PATH = fileURLToPath(new URL('../src/mcp/server-cli.ts', import.meta.url))

interface SimpleHttpResponse {
  readonly status: number
  text(): Promise<string>
  json(): Promise<any>
}

describe('@community-workflows/mcp-gateway end-to-end suite', () => {
  let baseUrl = ''
  let closeServer: (() => Promise<void>) | undefined
  let handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  let useInProcessFallback = false

  // Business assertions always exercise the real mounted handlers. Only transport checks need sockets.
  function mountForTest(t: TestContext, options: Parameters<typeof mountSaRuntimeMcpGateway>[0]) {
    if (!useInProcessFallback) return mountSaRuntimeMcpGateway(options)
    const listen = t.mock.method(Server.prototype, 'listen', function (this: Server) { return this })
    try { return mountSaRuntimeMcpGateway(options) } finally { listen.mock.restore() }
  }

  async function checkListener(t: TestContext, server: Server, start = false) {
    await t.test('loopback HTTP transport', { skip: useInProcessFallback ? 'Sandbox denies loopback listen (EPERM)' : false }, async () => {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        if (server.listening) resolve()
        else { server.once('listening', resolve); if (start) server.listen(0, '127.0.0.1') }
      })
      assert.ok((server.address() as AddressInfo).port > 0)
    })
  }

  async function gatewayCall(server: Server, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<SimpleHttpResponse> {
    if (!useInProcessFallback) return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, init)
    const req = Readable.from(init.body ? [Buffer.from(init.body)] : []) as unknown as IncomingMessage
    Object.assign(req, { url: path, method: init.method ?? 'GET', headers: { host: '127.0.0.1', ...Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])) } })
    return new Promise((resolve, reject) => {
      let status = 200
      const res = { setHeader() {}, writeHead(code: number) { status = code; return this }, end(chunk?: unknown) {
        const body = String(chunk ?? '')
        resolve({ status, text: async () => body, json: async () => JSON.parse(body) })
      } } as unknown as ServerResponse
      const listeners = server.listeners('request')
      assert.equal(listeners.length, 1)
      try { Promise.resolve(listeners[0]!(req, res)).catch(reject) } catch (error) { reject(error) }
    })
  }

  async function httpCall(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<SimpleHttpResponse> {
    const hasCustomHostHeader = Object.keys(init.headers ?? {}).some(k => k.toLowerCase() === 'host')
    if (!useInProcessFallback && baseUrl && hasCustomHostHeader) {
      const targetUrl = new URL(`${baseUrl}${path}`)
      return await new Promise<SimpleHttpResponse>((resolve, reject) => {
        const req = rawHttpRequest(
          {
            hostname: targetUrl.hostname,
            port: Number(targetUrl.port),
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method: init.method ?? 'GET',
            headers: init.headers,
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', c => chunks.push(Buffer.from(c)))
            res.on('end', () => {
              const rawText = Buffer.concat(chunks).toString('utf8')
              resolve({
                status: res.statusCode ?? 200,
                text: async () => rawText,
                json: async () => JSON.parse(rawText),
              })
            })
            res.on('error', reject)
          },
        )
        req.on('error', reject)
        if (init.body) req.write(init.body)
        req.end()
      })
    }
    if (!useInProcessFallback && baseUrl) {
      try {
        const res = await fetch(`${baseUrl}${path}`, init)
        return res
      } catch (err: any) {
        if (err?.cause?.code === 'EPERM' || /EPERM/.test(String(err))) {
          useInProcessFallback = true
        } else {
          throw err
        }
      }
    }

    // Network-isolated sandbox fallback: invoke the exact HTTP handler directly with real Node stream primitives
    const bodyBuf = init.body ? Buffer.from(init.body, 'utf8') : Buffer.alloc(0)
    const reqStream = Readable.from(bodyBuf.length > 0 ? [bodyBuf] : []) as unknown as IncomingMessage
    reqStream.url = path
    reqStream.method = init.method ?? 'GET'
    const normalizedHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(init.headers ?? {})) {
      normalizedHeaders[k.toLowerCase()] = v
    }
    reqStream.headers = normalizedHeaders

    let statusCode = 200
    const outChunks: Buffer[] = []
    const resMock = {
      setHeader() {},
      writeHead(code: number) { statusCode = code; return this },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) {
          outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
        }
      },
    } as unknown as ServerResponse

    await handler(reqStream, resMock)
    const rawText = Buffer.concat(outChunks).toString('utf8')
    return {
      status: statusCode,
      async text() { return rawText },
      async json() { return JSON.parse(rawText) },
    }
  }

  before(async () => {
    const host = await createThursdayDemoHost()
    const auth = new GitcodeIdentityResolver({
      repository: host.repository,
      platform: host.platform,
      allowDemoPersonas: true,
      verifyPatWithApi: async (pat) => {
        if (pat === 'real-pat-east_yang') return { login: 'east_yang', name: 'East Yang' }
        if (pat === 'real-pat-wrongcase') return { login: 'EAST_YANG', name: 'Wrong Case' }
        if (pat === 'real-pat-newcomer') return { login: 'fresh_dev_2026', name: 'Fresh Dev' }
        throw new Error('401 Unauthorized PAT')
      },
    })
    const service = new CommunityMcpGatewayService({ host, auth })
    handler = createGatewayRequestHandler({ service })
    try {
      const server = createGatewayHttpServer({ service })
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve())
      })
      const addr = server.address() as AddressInfo
      baseUrl = `http://127.0.0.1:${addr.port}`
      closeServer = () => new Promise<void>((resolve, reject) => server.close((err?: Error) => err ? reject(err) : resolve()))
    } catch {
      useInProcessFallback = true
    }
  })

  after(async () => {
    if (closeServer) await closeServer()
  })

  it('1. authenticates real GitCode PATs, enforces strict_case_gitcode_id, and physically isolates Admin Panel (/orchestrator/*)', async () => {
    // Verified maintainer via PAT callback
    const maintRes = await httpCall(`/gateway/api/whoami`, {
      headers: { authorization: 'Bearer real-pat-east_yang' },
    })
    assert.equal(maintRes.status, 200)
    const maintData = await maintRes.json() as any
    assert.equal(maintData.viewer.login, 'east_yang')
    assert.equal(maintData.viewer.role, 'maintainer')
    assert.equal(maintData.viewer.authMode, 'gitcode_pat_verified')
    assert.equal(maintData.viewer.capabilities.canAccessAdminConsole, false)

    // Case mismatch (`EAST_YANG` vs `east_yang`) must NOT escalate to maintainer (`strict_case_gitcode_id: true`)
    const caseRes = await httpCall(`/gateway/api/whoami`, {
      headers: { authorization: 'Bearer real-pat-wrongcase' },
    })
    assert.equal(caseRes.status, 200)
    const caseData = await caseRes.json() as any
    assert.equal(caseData.viewer.role, 'contributor')
    assert.equal(caseData.viewer.capabilities.canApproveDraftAndDecision, false)

    // The user gateway has no Admin Panel routes at all.
    const adminProbe = await httpCall(`/orchestrator/api/state`, {
      headers: { authorization: 'Bearer real-pat-east_yang' },
    })
    assert.equal(adminProbe.status, 404)
  })

  it('2. adapts visible MCP tools by role over Streamable HTTP (/mcp) and serves Webview static UI', async () => {
    const uiRes = await httpCall(`/`)
    assert.equal(uiRes.status, 200)
    const html = await uiRes.text()
    assert.match(html, /原位无感协同/)

    const rpc = async (token: string, method: string, params: Record<string, unknown> = {}) => {
      const r = await httpCall(`/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      assert.equal(r.status, 200)
      return r.json() as Promise<any>
    }

    const init = await rpc('demo-pat-zhangyujia77', 'initialize', { protocolVersion: '2025-03-26' })
    assert.equal(init.result.serverInfo.name, '@community-workflows/mcp-gateway')

    const contribTools = await rpc('demo-pat-zhangyujia77', 'tools/list')
    const candTools = await rpc('demo-pat-TaoAnqi', 'tools/list')
    const maintTools = await rpc('demo-pat-east_yang', 'tools/list')

    assert.equal(contribTools.result.tools.length, 9)
    assert.equal(candTools.result.tools.length, 10)
    assert.equal(maintTools.result.tools.length, 14)
    assert.equal(contribTools.result.tools.some((t: any) => t.name === 'community_review_draft'), false)
    assert.equal(maintTools.result.tools.some((t: any) => t.name === 'community_review_draft'), true)
  })

  it('3. prechecks contributor submissions (zero raw secret echo, doc-only exemption, npu:A2 rule match, and GoalTicket collision redirection)', async () => {
    const rawSecret = 'glpat-SuperSensitiveSecretToken123456'
    const secretCheckRes = await httpCall(`/gateway/api/contributor/precheck`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-zhangyujia77' },
      body: JSON.stringify({
        kind: 'pr',
        title: 'fix(foreach): debug test',
        body: 'short',
        changedPaths: ['ops/foreach/foreach_add_bf16.cc', '.env.production'],
        addedDiffPreview: `+ const token = "${rawSecret}";`,
      }),
    })
    assert.equal(secretCheckRes.status, 200)
    const secretCheck = await secretCheckRes.json() as any
    assert.equal(secretCheck.readyToSubmit, false)
    const codes = secretCheck.findings.map((f: any) => f.code)
    assert.ok(codes.includes('PR_MISSING_LINKED_ISSUE'))
    assert.ok(codes.includes('PR_SENSITIVE_FILE_DETECTED'))
    assert.ok(codes.includes('PR_DIFF_SECRET_GITHUB_OR_GITCODE_TOKEN'))
    // Must NEVER echo raw secret back in findings payload!
    assert.equal(JSON.stringify(secretCheck).includes(rawSecret), false)
    assert.deepEqual(secretCheck.matchedVerification.requiredHardwareLabels, ['npu:A2'])
    assert.equal(secretCheck.matchedVerification.isDocOnlyExempt, false)

    // The demo requires CI even for documentation. Its NPU job is scoped to operator code.
    const docCheckRes = await httpCall(`/gateway/api/contributor/precheck`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-zhangyujia77' },
      body: JSON.stringify({
        kind: 'pr',
        title: 'docs(readme): 修正 ForeachAdd 接口参数文档说明 (Fixes #10811)',
        body: 'Fixes #10811\n修正文档中的数据类型列表与示例注释说明，不涉及算子源码。',
        changedPaths: ['docs/operators/foreach_add.md'],
      }),
    })
    const docCheck = await docCheckRes.json() as any
    assert.equal(docCheck.readyToSubmit, true)
    assert.equal(docCheck.matchedVerification.isDocOnlyExempt, false)
    assert.deepEqual(docCheck.matchedVerification.requiredHardwareLabels, [])

    // Collision search redirects duplicate/overlapping ForeachAdd report to active `GT-2026-104`
    const collisionRes = await httpCall(`/gateway/api/contributor/precheck`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-zhangyujia77' },
      body: JSON.stringify({
        kind: 'issue',
        title: 'ForeachAdd 在 CANN 8.0 Ascend 910B 下 bf16 非对齐 shape 输出 NaN',
        body: '环境 CANN 8.0.RC3 npu:A2，输入 shape=[13,37] bf16 报错输出 NaN，预期结果应与 fp32 一致。',
      }),
    })
    const collisionData = await collisionRes.json() as any
    assert.equal(collisionData.readyToSubmit, true)
    assert.ok(collisionData.collisions.length >= 1)
    assert.equal(collisionData.collisions[0].redirectGoalTicket.ticketId, 'GT-2026-104')
    assert.ok(!collisionData.collisions.some((hit: { number: number }) => hit.number === 10680))

    // Contributor progress view exposes transparent waiting status & CI diagnosis, with ZERO internal credit score fields
    const overviewRes = await httpCall(`/gateway/api/contributor/overview`, {
      headers: { authorization: 'Bearer demo-pat-zhangyujia77' },
    })
    const overviewText = await overviewRes.text()
    assert.doesNotMatch(overviewText, /S1_machine_burst|trust_score|信用分/)
    const overview = JSON.parse(overviewText)
    assert.equal(overview.items[0].number, 10820, 'the more recently updated Issue is first')
    assert.match(overview.items.find((i: any) => i.number === 18312).ciDiagnosis.gateRuleId, /GATE-CXX-109/)
  })

  it('4. integrates live CANN plugins (v0.3.0 trust-gate & v0.6.1 maintainer-triage) and enforces Candidate Committer vs Maintainer Gate ①/③ boundaries', async () => {
    // Candidate Committer (`TaoAnqi`) can read co-review inbox, but is blocked from approving Drafts or confirming Decisions
    const candInboxRes = await httpCall(`/gateway/api/maintainer/inbox`, {
      headers: { authorization: 'Bearer demo-pat-TaoAnqi' },
    })
    assert.equal(candInboxRes.status, 200)
    const candInbox = await candInboxRes.json() as any
    assert.ok(candInbox.cards.every((c: any) => c.availableActions.length === 0))

    const candApproveAttempt = await httpCall(`/gateway/api/maintainer/drafts/egress-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-TaoAnqi' },
      body: JSON.stringify({ decision: 'approve' }),
    })
    assert.equal(candApproveAttempt.status, 403)
    const candErr = await candApproveAttempt.json() as any
    assert.equal(candErr.code, 'EXPLICIT_MAINTAINER_AUTHORITY_REQUIRED')

    // Maintainer (`east_yang`) sees real CANN Trust Gate `S1~S6` signals and Maintainer Triage `co_reviewers`
    const maintInboxRes = await httpCall(`/gateway/api/maintainer/inbox`, {
      headers: { authorization: 'Bearer demo-pat-east_yang' },
    })
    assert.equal(maintInboxRes.status, 200)
    const maintInbox = await maintInboxRes.json() as any
    const floodCard = maintInbox.cards.find((c: any) => c.cardId === 'CARD-FLOOD-30')
    assert.equal(floodCard.cannTrustAdvisory.verdict, 'intercept')
    assert.ok(floodCard.cannTrustAdvisory.triggeredSignals.some((s: any) => s.code === 'S1_machine_burst'))

    const competeCard = maintInbox.cards.find((c: any) => c.cardId === 'CARD-COMPETE-10213')
    assert.equal(competeCard.cannTriageAdvisory.coReviewers[0].handle, 'TaoAnqi')
    assert.equal(competeCard.cannTriageAdvisory.coReviewers[0].nonBinding, true)

    // Public desensitization guard (`SA-COMP-05`): block maintainer draft edit if it leaks internal credit score
    const leakAttempt = await httpCall(`/gateway/api/maintainer/drafts/egress-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ decision: 'approve', editedBody: '你的内部信用分只有 12 分，请补充信息。' }),
    })
    assert.equal(leakAttempt.status, 400)
    assert.equal((await leakAttempt.json() as any).code, 'SA_COMP_05_PUBLIC_DESENSITIZATION_BLOCKED')

    // Valid Draft approval writes through PolicyGatedForge Gate ③ into AtomGit thread `#10820`
    const approveRes = await httpCall(`/gateway/api/maintainer/drafts/egress-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ decision: 'approve' }),
    })
    assert.equal(approveRes.status, 200)
    const threadRes = await httpCall(`/gateway/api/threads/issue/10820/comments`, {
      headers: { authorization: 'Bearer demo-pat-east_yang' },
    })
    const thread = await threadRes.json() as any
    assert.equal(thread.comments.length, 1)
    assert.match(thread.comments[0].text, /<!-- dsh-superagent-confirm:egress-1 -->/)
    assert.match(thread.comments[0].text, /This is by an automated agent, not a human\./)
  })

  it('5. executes Lane 1 preempt takeover revoking WriteLease and blocking Gate ③ writes until explicit human resume', async () => {
    const takeoverRes = await httpCall(`/gateway/api/maintainer/takeover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ ticketId: 'GT-2026-104', mode: 'initiate', reason: '人工接管核查算子尾块边界' }),
    })
    assert.equal(takeoverRes.status, 200)
    const takeover = await takeoverRes.json() as any
    assert.equal(takeover.lane, 'preempt')
    assert.equal(takeover.state, 'handed_over')
    assert.ok(takeover.revokedLeaseIds.length >= 1)

    // Attempting an outbound decision write on frozen `GT-2026-104` MUST be intercepted by Gate ③!
    const frozenWriteRes = await httpCall(`/gateway/api/maintainer/decisions/CARD-DEDUP-10811`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ action: 'confirm_dedup_decision' }),
    })
    assert.equal(frozenWriteRes.status, 409)
    assert.match((await frozenWriteRes.json() as any).code, /TICKET_TAKEN_OVER_OR_LEASE_REVOKED/)

    // Explicit human resume unfreezes `GT-2026-104`, allowing subsequent decision write
    const resumeRes = await httpCall(`/gateway/api/maintainer/takeover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ ticketId: 'GT-2026-104', mode: 'resume' }),
    })
    assert.equal(resumeRes.status, 200)

    const unfrozenWriteRes = await httpCall(`/gateway/api/maintainer/decisions/CARD-DEDUP-10811`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ action: 'confirm_dedup_decision' }),
    })
    assert.equal(unfrozenWriteRes.status, 200)
  })

  it('6. validates .community-workflow/policy.yaml drafts (ORG_FLOOR_CLAMPED & LKG schema safety) without modifying repository files (SA-COMP-06)', async () => {
    // 1) Turning off L-Org floor plugin `intake-guard` triggers `ORG_FLOOR_CLAMPED` warning
    const clampRes = await httpCall(`/gateway/api/policy/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({
        yamlText: 'version: 1\norchestration:\n  plugins:\n    intake-guard:\n      enabled: false\n',
      }),
    })
    assert.equal(clampRes.status, 200)
    const clampData = await clampRes.json() as any
    assert.equal(clampData.valid, true)
    assert.ok(clampData.warnings.some((w: any) => w.code === 'ORG_FLOOR_CLAMPED'))

    // 2) Unknown field triggers strict Schema rejection + LKG fallback flag
    const badRes = await httpCall(`/gateway/api/policy/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({
        yamlText: 'version: 1\nadmission:\n  retro_active_typo: true\n',
      }),
    })
    const badData = await badRes.json() as any
    assert.equal(badData.valid, false)
    assert.equal(badData.usedLkgFallback, true)
  })

  it('7. mounts cleanly onto SA Runtime bridge (`createSaRuntimePolicyBridge` + `createSaMcpGatewayHost`) and runs MCP over stdio subprocess', async () => {
    // Part A: SA Runtime minimal bridge test
    const rawForge = new InMemoryAtomGitForge('cann/catlass')
    const policyBridge = createSaRuntimePolicyBridge({
      repoKey: 'atomgit:cann/catlass',
      repository: 'cann/catlass',
      sourceMode: 'sa-panel',
      getSaSettings: () => ({
        eval: { mode: 'observe' },
        issueCheck: { enabled: true },
        guard: { enabled: true, burstLimitPerTenMin: 5 },
      }),
    })
    const gatedForge = policyBridge.wrapForge(rawForge)
    const saHost = createSaMcpGatewayHost({
      repository: 'cann/catlass',
      policyBridge,
      gatedForge,
      runtime: {
        store: { tickets: { open: () => [{ id: 'SA-TKT-1', title: 'Fix Gemm tile alignment' }] } },
      },
      listCorpusItems: () => [{
        kind: 'pr',
        number: 42,
        title: 'fix(gemm): align L1 tile buffer',
        body: 'Fixes #40',
        state: 'open' as const,
        author: 'alice_contributor',
        labels: ['area/gemm'],
        assignees: ['zhouhao176'],
        changedPaths: ['include/catlass/gemm/tile.hpp'],
        stage: 'P3',
        goalTicketId: 'SA-TKT-1',
        updatedAt: '2026-12-08T06:00:00Z',
      }],
    })
    const saAuth = new GitcodeIdentityResolver({
      repository: 'cann/catlass',
      verifyPatWithApi: async () => ({ login: 'alice_contributor', name: 'Alice' }),
    })
    const saService = new CommunityMcpGatewayService({ host: saHost, auth: saAuth })
    const saDispatcher = new McpProtocolDispatcher(saService)
    const statusRpc = await saDispatcher.dispatch(
      { jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'community_my_work_status', arguments: {} } },
      'alice-pat',
    )
    assert.equal((statusRpc?.result as any).structuredContent.items[0].number, 42)

    // Part B: Real MCP `stdio` child process handshake
    const child = spawn(process.execPath, [CLI_PATH], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        COMMUNITY_MCP_TOKEN: 'demo-pat-zhangyujia77',
        COMMUNITY_MCP_DEMO: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const responseLinePromise = new Promise<string>((resolve, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error('stdio MCP timeout')), 8_000)
      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        const nl = buf.indexOf('\n')
        if (nl >= 0) {
          clearTimeout(timer)
          resolve(buf.slice(0, nl))
        }
      })
      child.on('error', reject)
    })

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n')
    const firstLine = await responseLinePromise
    const parsedStdio = JSON.parse(firstLine)
    assert.equal(parsedStdio.id, 7)
    assert.equal(parsedStdio.result.serverInfo.name, '@community-workflows/mcp-gateway')
    child.kill('SIGTERM')
  })

  it('8. enforces order-independent OWNERS/SIG roles, subdirectory Committer scope limits, paired Candidate filtering, and Prompt role parity (R1-02, R1-03, R1-23)', async () => {
    // R1-02(a): SIG committer without local root OWNERS stays `committer` (never promoted to `maintainer`)
    const sigOnlyCompiled = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'sha1',
      sourceMode: 'repo-strict',
      repoPolicy: {
        version: 1,
        admission: {
          community_roster: { enabled: true, repo: 'cann/community', strict_case_gitcode_id: true },
        },
      } as any,
      sigRosterBundle: DEMO_SIG_ROSTER_BUNDLE,
    })
    assert.equal(resolveRoleFromCompiledPolicy('east_yang', sigOnlyCompiled, '2026-12-08T06:00:00Z').role, 'maintainer')
    assert.equal(resolveRoleFromCompiledPolicy('qianzehong', sigOnlyCompiled, '2026-12-08T06:00:00Z').role, 'committer')

    // R1-02(b): User listed in both root OWNERS and tools/OWNERS always resolves to `maintainer` regardless of file order
    const moduleFirst = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'sha2',
      sourceMode: 'repo-strict',
      ownersFilesContent: { 'tools/OWNERS': 'east_yang\n', OWNERS: 'east_yang\n' },
    })
    const rootFirst = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'sha2',
      sourceMode: 'repo-strict',
      ownersFilesContent: { OWNERS: 'east_yang\n', 'tools/OWNERS': 'east_yang\n' },
    })
    assert.equal(resolveRoleFromCompiledPolicy('east_yang', moduleFirst, '2026-12-08T06:00:00Z').role, 'maintainer')
    assert.equal(resolveRoleFromCompiledPolicy('east_yang', rootFirst, '2026-12-08T06:00:00Z').role, 'maintainer')

    // R1-03(a): Candidate `TaoAnqi` only receives paired cards in her active observation paths (zero `CARD-FLOOD-30`, zero `cannTrustAdvisory`, zero unpaired Issue #10820 draft)
    await httpCall('/gateway/api/demo/reset', {
      method: 'POST',
      headers: { authorization: 'Bearer demo-pat-east_yang' },
    })
    const candInbox = await (await httpCall('/gateway/api/maintainer/inbox', {
      headers: { authorization: 'Bearer demo-pat-TaoAnqi' },
    })).json() as any
    assert.equal(candInbox.cards.some((c: any) => c.cardId === 'CARD-FLOOD-30'), false)
    assert.equal(candInbox.cards.some((c: any) => c.cannTrustAdvisory !== undefined), false)
    assert.equal(candInbox.cards.some((c: any) => c.heldDraft?.targetNumber === 10820), false)
    assert.equal(candInbox.cards.some((c: any) => c.cardId === 'CARD-COMPETE-10213'), true)

    // R1-03(b): Subdirectory committer (`tools/` only) is blocked from approving `ops/foreach` PR #18312 draft or dedup decision
    const scopedHost = await createThursdayDemoHost()
    const toolsOnlyPolicy = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'sha-tools',
      sourceMode: 'repo-strict',
      ownersFilesContent: {
        OWNERS: 'east_yang\n',
        'tools/OWNERS': 'qianzehong\n',
      },
    })
    scopedHost.hub.applyProtectedBaselineUpdate(toolsOnlyPolicy, [])
    const scopedAuth = new GitcodeIdentityResolver({
      repository: 'cann/ops-nn',
      verifyPatWithApi: async () => ({ login: 'qianzehong', name: 'Qian' }),
    })
    const scopedService = new CommunityMcpGatewayService({ host: scopedHost, auth: scopedAuth })
    const prDraft = scopedHost.gatedForge.draftQueue.find(d => d.targetNumber === 18312)!
    await assert.rejects(
      () => scopedService.reviewHeldDraft('qian-pat', { actionId: prDraft.actionId, decision: 'approve' }),
      (err: any) => err.code === 'DIRECTORY_SCOPE_UNAUTHORIZED',
    )
    await assert.rejects(
      () => scopedService.confirmCardDecision('qian-pat', { cardId: 'CARD-DEDUP-10811', action: 'confirm_dedup_decision' }),
      (err: any) => err.code === 'DIRECTORY_SCOPE_UNAUTHORIZED',
    )

    // R1-23: Contributor cannot call `prompts/get` on maintainer-only prompt `triage-maintainer-inbox`
    const promptProbe = await httpCall('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-zhangyujia77' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'prompts/get', params: { name: 'triage-maintainer-inbox' } }),
    })
    const promptJson = await promptProbe.json() as any
    assert.ok(promptJson.error)
    assert.equal(promptJson.error.data.code, 'MCP_PROMPT_FORBIDDEN')
  })

  it('9. blocks draft publish on frozen tickets, enforces honest Gate ③ execution receipts, sanitizes public outputs/body secrets, and ensures 0-diff baseline YAML preview (R1-06..11)', async () => {
    await httpCall('/gateway/api/demo/reset', {
      method: 'POST',
      headers: { authorization: 'Bearer demo-pat-east_yang' },
    })

    // R1-06: Freeze `GT-2026-104`, then verify held draft on linked PR #18312 is ALSO blocked at Gate ③ with 0 comments
    const inboxBefore = await (await httpCall('/gateway/api/maintainer/inbox', {
      headers: { authorization: 'Bearer demo-pat-east_yang' },
    })).json() as any
    const pr18312DraftId = inboxBefore.cards.find((c: any) => c.heldDraft?.targetNumber === 18312).heldDraft.actionId

    const freezeRes = await httpCall('/gateway/api/maintainer/takeover', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ ticketId: 'GT-2026-104', mode: 'initiate' }),
    })
    assert.equal(freezeRes.status, 200)

    const frozenDraftRes = await httpCall(`/gateway/api/maintainer/drafts/${pr18312DraftId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ decision: 'approve' }),
    })
    assert.equal(frozenDraftRes.status, 409)
    assert.match((await frozenDraftRes.json() as any).code, /TICKET_TAKEN_OVER_OR_LEASE_REVOKED/)
    const pr18312Comments = await (await httpCall('/gateway/api/threads/pr/18312/comments', {
      headers: { authorization: 'Bearer demo-pat-east_yang' },
    })).json() as any
    assert.equal(pr18312Comments.comments.length, 0)

    await httpCall('/gateway/api/maintainer/takeover', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ ticketId: 'GT-2026-104', mode: 'resume' }),
    })

    // R1-07 & R1-08: Reject internal score formats (`T=20`, `vit_score`, `hold_manual_review`), decision note score leaks, and ensure visible disclosure + stripped `>` markers
    const issueDraftId = inboxBefore.cards.find((c: any) => c.heldDraft?.targetNumber === 10820).heldDraft.actionId
    const scoreEditRes = await httpCall(`/gateway/api/maintainer/drafts/${issueDraftId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ decision: 'approve', editedBody: 'T=20; T1: 60; vit_score=20; hold_manual_review; 内部评分 20; 反刷阈值 5' }),
    })
    assert.equal(scoreEditRes.status, 400)
    assert.equal((await scoreEditRes.json() as any).code, 'SA_COMP_05_PUBLIC_DESENSITIZATION_BLOCKED')

    const noteLeakRes = await httpCall('/gateway/api/maintainer/decisions/CARD-DEDUP-10811', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ action: 'confirm_dedup_decision', note: '作者 trust_score=20 归并跟进' }),
    })
    assert.equal(noteLeakRes.status, 400)

    const markerCleanRes = await httpCall(`/gateway/api/maintainer/drafts/${issueDraftId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({
        decision: 'approve',
        editedBody: '<!-- This is by an automated agent, not a human. -->\n<!-- dsh-superagent-issue-check:x>y -->\n请补充 CANN 8.0 版本与 Shape。',
      }),
    })
    assert.equal(markerCleanRes.status, 200)
    const issue10820Thread = await (await httpCall('/gateway/api/threads/issue/10820/comments', {
      headers: { authorization: 'Bearer demo-pat-east_yang' },
    })).json() as any
    const postedText = issue10820Thread.comments[0].text as string
    assert.doesNotMatch(postedText, /dsh-superagent-issue-check/)
    assert.match(postedText, /\n> This is by an automated agent, not a human\.\n/)

    // R1-09: Reject unknown action (`400`), and verify `confirm_pr_selection` actually executes `addAssignee` rather than falling into `shadow`
    const badActionRes = await httpCall('/gateway/api/maintainer/decisions/CARD-COMPETE-10213', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ action: 'nonexistent_action' }),
    })
    assert.equal(badActionRes.status, 400)

    const selectPrRes = await httpCall('/gateway/api/maintainer/decisions/CARD-COMPETE-10213', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ action: 'confirm_pr_selection' }),
    })
    assert.equal(selectPrRes.status, 200)
    assert.equal((await selectPrRes.json() as any).receipt.gateVerdict, 'send_auto')

    // R1-10: Issue/PR body secrets caught without `addedDiffPreview`, zero raw echo
    const syntheticKey = 'sk-SyntheticTestKeyForPrecheck1234567890'
    const bodySecretRes = await httpCall('/gateway/api/contributor/precheck', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-zhangyujia77' },
      body: JSON.stringify({
        kind: 'issue',
        title: 'ForeachAdd CANN 8.0 Ascend 910B bf16 报错',
        body: `环境 CANN 8.0 npu:A2 shape=[13,37] bf16 error，调试 key=${syntheticKey}，预期正常输出。`,
      }),
    })
    const bodySecretText = await bodySecretRes.text()
    assert.equal(bodySecretText.includes(syntheticKey), false)
    assert.equal(JSON.parse(bodySecretText).readyToSubmit, false)
    assert.ok(JSON.parse(bodySecretText).findings.some((f: any) => f.code === 'BODY_SECRET_GENERIC_API_SECRET_KEY'))

    // R1-11: Unmodified `DEMO_REPO_POLICY_YAML` produces 0 warnings and 0 diffs; changing 1 rule produces 1 diff
    const unchangedPolicyRes = await (await httpCall('/gateway/api/policy/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ yamlText: DEMO_REPO_POLICY_YAML }),
    })).json() as any
    assert.equal(unchangedPolicyRes.valid, true)
    assert.equal(unchangedPolicyRes.warnings.length, 0)
    assert.equal(unchangedPolicyRes.scopeDiffsFromCurrent.length, 0)
    assert.equal(unchangedPolicyRes.retroactiveImpactWarning, undefined)

    const singleRuleChanged = DEMO_REPO_POLICY_YAML.replace('retroactive: false', 'retroactive: true')
    const singleDiffRes = await (await httpCall('/gateway/api/policy/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({ yamlText: singleRuleChanged }),
    })).json() as any
    assert.equal(singleDiffRes.scopeDiffsFromCurrent.length, 1)
  })

  it('10. aligns CANN profile projections with v0.3.0/v0.6.1, matches portable fallback snapshots, and isolates worker failures (R1-12, R1-13, R1-14)', async () => {
    const liveEnhancer = new CannProfileEnhancer()
    const offlineEnhancer = new CannProfileEnhancer({
      trustGateDir: '/nonexistent/trust-gate',
      maintainerTriageDir: '/nonexistent/maintainer-triage',
    })

    const sampleWorkItem = {
      platform: 'gitcode',
      repository: 'cann/ops-nn',
      kind: 'issue' as const,
      number: 10750,
      author: 'shiguangke',
      title: '[Bug-Report|缺陷反馈]: ForeachMaximumList 比较脚本可能将错误结果判为通过',
      body: 'ForeachMaximumList 的 compare_data.py 打印比较结果，但未向 C++ UT 传递非零退出码。',
    }

    const liveShi = await liveEnhancer.evaluateContributor(sampleWorkItem)
    const fallbackShi = await offlineEnhancer.evaluateContributor(sampleWorkItem)
    assert.equal(liveShi?.pluginVersion, '0.3.0')
    assert.equal(liveShi?.redlineTriggered, true)
    assert.equal(liveShi?.radarDimensions?.length, 4)
    assert.equal(liveShi?.coldStartProtected, false)
    assert.deepEqual(liveShi, fallbackShi)

    const liveWang = await liveEnhancer.evaluateContributor({ ...sampleWorkItem, kind: 'pr', author: 'wangpengbo26' })
    const fallbackWang = await offlineEnhancer.evaluateContributor({ ...sampleWorkItem, kind: 'pr', author: 'wangpengbo26' })
    assert.equal(liveWang?.contributorArchetype, 'regular_contributor')
    assert.equal(liveWang?.compileGateRecommendation, 'standard_queue')
    assert.equal(liveWang?.talentCultivation?.eligibleForCandidateCommitter, true)
    assert.equal(liveWang?.coldStartProtected, false)
    assert.deepEqual(liveWang, fallbackWang)

    // Synthetic non-CANN roster returns `undefined` in offline mode instead of fabricating `@east_yang`
    const syntheticOffline = await offlineEnhancer.evaluateTriage({
      workItem: { platform: 'atomgit', repository: 'cann/ops-nn', kind: 'pr', number: 18305, author: 'dev', title: 'fix', body: 'fix' },
      inlineRoster: {
        scope: { maintainers: ['SyntheticMaintainer'], committers: [] },
        candidateCommitters: [],
        profiles: [],
        rosterCommitSha: 'synthetic_sha',
      },
    })
    assert.equal(syntheticOffline, undefined)

    // Throwing worker bridge degrades gracefully without rejecting `createThursdayDemoHost`
    const tmpBrokenDir = mkdtempSync(join(tmpdir(), 'broken-cann-bridge-'))
    try {
      writeFileSync(
        join(tmpBrokenDir, 'bridge.mjs'),
        'export async function evaluateContributorTrustGate() { throw new Error("synthetic worker unavailable") }\nexport async function recommendTriageAssignees() { throw new Error("synthetic worker unavailable") }\n',
      )
      writeFileSync(join(tmpBrokenDir, 'store.json'), '{}')
      const brokenEnhancer = new CannProfileEnhancer({
        trustGateDir: tmpBrokenDir,
        maintainerTriageDir: tmpBrokenDir,
        contributorStorePath: join(tmpBrokenDir, 'store.json'),
      })
      const resilientHost = await createThursdayDemoHost({ enhancer: brokenEnhancer })
      assert.equal(resilientHost.repository, 'cann/ops-nn')
    } finally {
      rmSync(tmpBrokenDir, { recursive: true, force: true })
    }
  })

  it('11. enforces loopback Host header allowlist, clean 404 on static subdirectories, SA P3 ticket stage preservation, and multi-header stdio framing (R1-05, R1-16, R1-19, R1-20)', async () => {
    // R1-16: Non-loopback `Host` header without `Origin` is rejected with 403
    const badHostRes = await httpCall('/gateway/api/maintainer/inbox', {
      headers: { host: 'example.invalid', authorization: 'Bearer demo-pat-east_yang' },
    })
    assert.equal(badHostRes.status, 403)
    assert.equal((await badHostRes.json() as any).code, 'HOST_NOT_ALLOWED')

    // R1-20: Requesting a directory inside `mediaDir` returns clean 404 JSON without double-writing headers
    const tmpMedia = mkdtempSync(join(tmpdir(), 'gateway-media-test-'))
    try {
      writeFileSync(join(tmpMedia, 'index.html'), '<h1>ok</h1>')
      mkdirSync(join(tmpMedia, 'nested-dir'))
      const demoHost = await createThursdayDemoHost()
      const subService = new CommunityMcpGatewayService({
        host: demoHost,
        auth: new GitcodeIdentityResolver({ repository: demoHost.repository, allowDemoPersonas: true }),
      })
      const customHandler = createGatewayRequestHandler({ service: subService, mediaDir: tmpMedia })
      const req = Readable.from([]) as unknown as IncomingMessage
      req.url = '/nested-dir'
      req.method = 'GET'
      req.headers = { host: '127.0.0.1:3088' }
      let status = 0
      let writeHeadCalls = 0
      let ended = false
      const res = {
        setHeader() {},
        writeHead(c: number) { writeHeadCalls += 1; status = c; return this },
        end() { ended = true },
      } as unknown as ServerResponse
      await customHandler(req, res)
      assert.equal(status, 404)
      assert.equal(writeHeadCalls, 1)
      assert.equal(ended, true)
    } finally {
      rmSync(tmpMedia, { recursive: true, force: true })
    }

    // R1-05: SA Runtime `P3` ticket preserves `stage: 'P3'` and redacts contributor CI diagnostics
    const rawForge = new InMemoryAtomGitForge('cann/catlass')
    ;(rawForge as any).checkStatus = async () => ({ state: 'failure' })
    ;(rawForge as any).failedCheckLogs = async () => ({
      jobName: 'ut-gate',
      detail: 'failed with api_key="SuperSecret12345" and trust_score=20',
    })
    const bridge = createSaRuntimePolicyBridge({
      repoKey: 'atomgit:cann/catlass',
      repository: 'cann/catlass',
      sourceMode: 'sa-panel',
      getSaSettings: () => ({ eval: { mode: 'observe' } }),
    })
    const saHost = createSaMcpGatewayHost({
      repository: 'cann/catlass',
      policyBridge: bridge,
      getGatedForge: () => bridge.wrapForge(rawForge),
      runtime: {
        store: { tickets: { open: () => [{ id: 'GT-P3-1', title: 'Operator P3 ticket', stage: 'P3', pullNumber: 77 }] } },
      },
      listCorpusItems: () => [{
        kind: 'pr',
        number: 77,
        title: 'fix: tile',
        body: 'Fixes #1',
        state: 'open' as const,
        author: 'bob',
        labels: [],
        assignees: [],
        changedPaths: ['ops/tile.cc'],
        stage: 'P3',
        goalTicketId: 'GT-P3-1',
        updatedAt: '2026-12-08T06:00:00Z',
      }],
    })
    assert.equal(saHost.listOpenGoalTickets()[0]?.stage, 'P3')
    const bobStatuses = await saHost.getContributorStatuses('bob')
    assert.doesNotMatch(bobStatuses[0]!.ciDiagnosis!.summary, /SuperSecret12345|trust_score=20/)

    // R1-19: `stdio` subprocess with `Content-Type` header BEFORE `Content-Length` emits a single clean `Content-Length` frame
    const child = spawn(process.execPath, [CLI_PATH], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        COMMUNITY_MCP_TOKEN: 'demo-pat-zhangyujia77',
        COMMUNITY_MCP_DEMO: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const framedOutPromise = new Promise<string>((resolve, reject) => {
      let out = ''
      const timer = setTimeout(() => reject(new Error('framed stdio timeout')), 8_000)
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8')
        if (out.includes('"id":34')) {
          clearTimeout(timer)
          resolve(out)
        }
      })
      child.on('error', reject)
    })
    const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 34, method: 'ping' })
    child.stdin.write(
      `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(pingBody, 'utf8')}\r\n\r\n${pingBody}`,
    )
    const framedOut = await framedOutPromise
    assert.doesNotMatch(framedOut, /-32700/)
    assert.match(framedOut, /^Content-Length:\s*\d+\r\n\r\n/)
    child.kill('SIGTERM')
  })

  it('12. enforces local OWNERS override over stale SIG pathOwners, exact candidate receipt matching, and expanded desensitization/secret patterns (R2-02, R2-04, R2-08, R2-12)', async () => {
    // R2-02: When local `ops/foreach/OWNERS` reassigns `ops/foreach` to `new_owner` (while `qianzehong` still owns `tools`),
    // stale SIG `pathOwners['ops/foreach']` including `qianzehong` MUST NOT re-authorize `qianzehong` on `ops/foreach/*`!
    const demoHost = await createThursdayDemoHost()
    const overriddenPolicy = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'b'.repeat(40),
      sourceMode: 'repo-strict',
      repoPolicy: {
        version: 1,
        admission: {
          community_roster: { enabled: true, repo: 'cann/community', strict_case_gitcode_id: true },
        },
        egress: {
          scenarios: { pr_ci_diagnosis: 'draft' },
        },
      } as any,
      ownersFilesContent: {
        OWNERS: 'approvers:\n  - east_yang\n',
        'ops/foreach/OWNERS': 'approvers:\n  - new_owner\n',
        'tests/ut/ops/foreach/OWNERS': 'approvers:\n  - new_owner\n',
        'tools/OWNERS': 'approvers:\n  - qianzehong\n',
      },
      sigRosterBundle: DEMO_SIG_ROSTER_BUNDLE,
    })
    demoHost.hub.applyProtectedBaselineUpdate(overriddenPolicy, [])

    const auth = new GitcodeIdentityResolver({
      repository: demoHost.repository,
      allowDemoPersonas: true,
      now: () => '2026-12-08T06:00:00Z',
      verifyPatWithApi: async (pat) => ({ login: pat.replace(/^pat-/, ''), name: pat }),
    })
    const svc = new CommunityMcpGatewayService({ host: demoHost, auth })
    const foreachDraft = demoHost.gatedForge.draftQueue.find(d => d.targetNumber === 18312)!
    assert.ok(foreachDraft)

    await assert.rejects(
      () => svc.reviewHeldDraft('pat-qianzehong', { actionId: foreachDraft.actionId, decision: 'approve' }),
      (err: any) => err.statusCode === 403 && err.code === 'DIRECTORY_SCOPE_UNAUTHORIZED',
    )
    const approvedByNewOwner = await svc.reviewHeldDraft('pat-new_owner', {
      actionId: foreachDraft.actionId,
      decision: 'approve',
    })
    assert.equal(approvedByNewOwner.receipt.gateVerdict, 'send_auto')

    // R2-04: Candidate visible on PR #18312 must NEVER see a receipt generated for PR #183129
    const cleanHost = await createThursdayDemoHost()
    const baseCards = await cleanHost.getStaticMaintainerCards()
    const foreignPrCard = {
      ...baseCards.find(c => c.category === 'competing_pr_selection')!,
      cardId: 'CARD-PR-183129',
      goalTicketId: 'GT-183129',
      targetNumbers: [183129],
      pairedCoReviewers: [],
    }
    const hostWithForeign = {
      ...cleanHost,
      getStaticMaintainerCards: async () => [...(await cleanHost.getStaticMaintainerCards()), foreignPrCard],
    }
    const candidateSvc = new CommunityMcpGatewayService({
      host: hostWithForeign,
      auth: new GitcodeIdentityResolver({ repository: cleanHost.repository, allowDemoPersonas: true, now: () => '2026-12-08T06:00:00Z' }),
    })
    const foreignDec = await candidateSvc.confirmCardDecision('demo-pat-east_yang', {
      cardId: 'CARD-PR-183129',
      action: 'confirm_pr_selection',
    })
    const taoInbox = await candidateSvc.getMaintainerInbox('demo-pat-TaoAnqi')
    assert.equal(taoInbox.recentAuditReceipts.some(r => r.receiptId === foreignDec.receipt.receiptId), false)

    // R2-08 & R2-12: Internal metric names/values & underscore/JSON token patterns
    assert.equal(
      detectPublicDesensitizationViolation('Contributor trust_tier is S2 and raw_weighted_score is 66.4').violated,
      true,
    )
    const redactedDiag = redactDiagnosticText('trust_score=74.17; trustTier=fixture-tier; vit_score=95.13')
    assert.doesNotMatch(redactedDiag, /74\.17|fixture-tier|95\.13/)
    assert.ok(
      scanTextForSecrets('token = github_pat_SyntheticFixture1234567890', 'PR_DIFF_SECRET')
        .some(f => f.code === 'PR_DIFF_SECRET_GITHUB_OR_GITCODE_TOKEN'),
    )
    assert.ok(
      scanTextForSecrets('{"api_key":"SyntheticJsonFixture1234761"}', 'PR_DIFF_SECRET')
        .some(f => f.code === 'PR_DIFF_SECRET_HARDCODED_CREDENTIAL_ASSIGNMENT'),
    )
  })

  it('13. binds native SA tickets & takeover freeze, maps CorpusItem.pull, preserves policy compile context, enforces exact triage signatures, and handles stdio proxy errors & bare null NDJSON (R2-03, R2-05, R2-06, R2-07, R2-09, R2-11, R2-13)', async () => {
    // R2-03, R2-05, R2-06, R2-07: Native SA Ticket + CorpusItem.pull + policy compile context
    const rawForge = new InMemoryAtomGitForge('cann/ops-nn')
    ;(rawForge as any).listRecent = async () => [{
      number: 88,
      pull: true,
      state: 'open',
      title: 'fix: tile bound',
      body: 'Fixes #10',
      author: 'zhangyujia77',
      labels: ['bug'],
      updatedAt: '2026-12-08T06:00:00Z',
    }]
    ;(rawForge as any).checkStatus = async () => ({ state: 'failure' })
    ;(rawForge as any).failedCheckLogs = async () => ({ jobName: 'ut-gate', detail: 'tile check failed trust_score=41.2' })
    rawForge.seedItem(42, true, {
      number: 42,
      title: 'fix(foreach): native ticket PR #42',
      body: 'Fixes #40',
      state: 'open',
      user: { login: 'alice_dev' },
      labels: [],
      assignees: [],
      pullRequest: true,
    })
    ;(rawForge as any).changedPaths = async (n: number) => (n === 42 ? ['ops/foreach/kernel.cc'] : [])

    const legacySettings = toLegacySaSettings({
      eval: { mode: 'observe' },
      policy: {
        sources: { gitcode: { allowed: [{ id: 'east_yang' }], bots: [{ id: 'dsh-bot' }], unknownExtra: 123 } },
        workflow: { roster: 'owners', maintainersFile: 'OWNERS' },
      },
      issueCheck: { enabled: true },
    })
    assert.equal(legacySettings.eval?.mode, 'observe')

    const bridge = createSaRuntimePolicyBridge({
      repoKey: 'atomgit:cann/ops-nn',
      repository: 'cann/ops-nn',
      sourceMode: 'repo-strict',
      getSaSettings: () => legacySettings,
    })
    const baselineSource = {
      ...rawForge,
      readFile: async (p: string) => {
        if (p === '.community-workflow/policy.yaml') {
          return 'version: 1\negress:\n  scenarios:\n    pr_ci_diagnosis: draft\n'
        }
        if (p === 'OWNERS') return 'approvers:\n  - east_yang\n'
        return undefined
      },
    }
    const capture = createCapturingBaselineForge(baselineSource as any)
    await bridge.refreshBaseline({
      baselineForge: capture.baselineForge,
      targetBranchCommitSha: 'a'.repeat(40),
    })

    const runtimeStub = {
      store: {
        tickets: {
          open: () => [
            {
              id: 'NATIVE-42',
              title: 'Fix PR #42 tile check',
              channels: [{ source: 'gitcode', thread: 'pull:42', address: { number: '42', pr: '1' } }],
              follows: [{ thread: 'gitcode:pull:42', own: true }],
            },
            {
              id: 'NATIVE-UNBOUND',
              title: 'Feishu discussion without forge target',
              channels: [{ source: 'feishu', thread: 'chat:999', address: {} }],
              follows: [],
            },
          ],
        },
      },
    }
    const gatedForge = wrapSaRuntimeForge(() => bridge, rawForge, runtimeStub)
    // Enqueue a held draft on PR #42
    await gatedForge.comment(42, '<!-- dsh-superagent-ci-doctor -->\n> This is by an automated agent, not a human.\n\n### AI Hypothesis\nCI failure note', true)
    assert.equal(gatedForge.draftQueue.length, 1)

    // Test minimal `createSaMcpGatewayHost` WITHOUT explicit `getPolicyCompileContext` (verifies R2-07 fallback reconstruction too!)
    const saHost = createSaMcpGatewayHost({
      repository: 'cann/ops-nn',
      policyBridge: bridge,
      getGatedForge: () => gatedForge,
      runtime: runtimeStub,
      getRawPolicyYaml: () => capture.getCaptured().rawPolicyYaml ?? 'version: 1\n',
    })
    const saSvc = new CommunityMcpGatewayService({
      host: saHost,
      auth: new GitcodeIdentityResolver({
        repository: 'cann/ops-nn',
        allowDemoPersonas: true,
        now: () => '2026-12-08T06:00:00Z',
      }),
    })

    // R2-05: CorpusItem.pull === true maps to `kind: 'pr'` and surfaces redacted CI diagnosis
    const zhangStatuses = await saHost.getContributorStatuses('zhangyujia77')
    assert.equal(zhangStatuses[0]?.kind, 'pr')
    assert.ok(zhangStatuses[0]?.ciDiagnosis)
    assert.doesNotMatch(zhangStatuses[0]!.ciDiagnosis!.summary, /41\.2/)

    // R2-07: Validating current policy YAML produces 0 false MISSING_OWNERS_FILE warnings and 0 scope diffs
    const hierarchy = await saSvc.inspectPolicyHierarchy('demo-pat-east_yang')
    const draftValidation = await saSvc.validateRepoPolicyDraft('demo-pat-east_yang', hierarchy.currentRepoPolicyYaml)
    assert.equal(draftValidation.valid, true)
    assert.equal(draftValidation.warnings.length, 0)
    assert.equal(draftValidation.scopeDiffsFromCurrent.length, 0)

    // R2-03(a): Native ticket binds to PR #42 (writes to PR #42, never Issue #1); unbound ticket stays read-only
    const inboxBefore = await saSvc.getMaintainerInbox('demo-pat-east_yang')
    const draftCard42 = inboxBefore.cards.find(c => c.category === 'held_draft')!
    assert.equal(draftCard42.goalTicketId, 'NATIVE-42')
    const card42 = inboxBefore.cards.find(c => c.cardId === 'CARD-TICKET-NATIVE-42')!
    const cardUnbound = inboxBefore.cards.find(c => c.cardId === 'CARD-TICKET-NATIVE-UNBOUND')!
    assert.deepEqual(card42.targetNumbers, [42])
    assert.equal(card42.category, 'competing_pr_selection')
    assert.deepEqual(cardUnbound.targetNumbers, [])
    assert.deepEqual(cardUnbound.availableActions, [])

    await saSvc.confirmCardDecision('demo-pat-east_yang', {
      cardId: card42.cardId,
      action: 'confirm_pr_selection',
    })
    assert.equal((await rawForge.comments(42, true)).length, 1)
    assert.equal((await rawForge.comments(1, false)).length, 0)

    // R2-03(b): Taking over `NATIVE-42` immediately freezes held draft on PR #42 at Gate ③
    await saSvc.preemptTakeover('demo-pat-east_yang', { ticketId: 'NATIVE-42', mode: 'initiate', reason: 'manual fix' })
    const heldActionId = gatedForge.draftQueue[0]!.actionId
    await assert.rejects(
      () => saSvc.reviewHeldDraft('demo-pat-east_yang', { actionId: heldActionId, decision: 'approve' }),
      (err: any) => err.statusCode === 409 && /GATE3_INTERCEPT_TICKET_TAKEN_OVER/.test(err.code),
    )
    assert.equal((await rawForge.comments(42, true)).length, 1)

    // R2-09: Live vs portable triage `deepEqual` and strict rejection on changed candidates / profiles / evaluatedAt
    const liveEnh = new CannProfileEnhancer()
    const offlineEnh = new CannProfileEnhancer({
      trustGateDir: '/nonexistent-trust',
      maintainerTriageDir: '/nonexistent-triage',
      contributorStorePath: '/nonexistent-c.json',
      maintainerStorePath: '/nonexistent-m.json',
    })
    const exactTriageInput = {
      workItem: {
        platform: 'atomgit',
        repository: 'cann/ops-nn',
        kind: 'pr' as const,
        number: 18305,
        author: 'wangpengbo26',
        title: 'fix(cmake): install_ops.sh 子步骤失败时透传原始非零退出码 (Fixes #10213)',
        body: '保留子进程原始 errno 退出码而非硬编码 exit 1，避免吞掉具体安装失败原因。',
        changedFiles: ['cmake/scripts/install_ops.sh', 'tests/ut/cmake/test_install_exit.py'],
      },
      inlineRoster: {
        scope: { maintainers: ['east_yang', 'Nice_try'], committers: ['qianzehong'] },
        candidateCommitters: [{
          gitcode_id: 'TaoAnqi',
          mentor: 'east_yang',
          paths: ['ops/foreach/**', 'ops/conv/**', 'cmake/**', 'tests/ut/**'],
          started_at: '2026-11-15',
          expires_at: '2027-02-15',
          source: 'sig_roster',
        }],
        profiles: [
          { handle: 'qianzehong', display_name: '钱泽宏', role: 'committer', modules: ['cmake'], owned_paths: ['cmake/**'], open_issues_assigned: 6, open_prs_reviewing: 9, recent_2d_handled: 26, recent_7d_handled: 48, module_experience: { cmake: { handled_count: 32, last_active_days_ago: 1 } } },
          { handle: 'east_yang', display_name: 'East Yang', role: 'maintainer', modules: ['cmake', 'foreach'], owned_paths: ['cmake/**', 'ops/foreach/**'], open_issues_assigned: 2, open_prs_reviewing: 1, recent_2d_handled: 3, recent_7d_handled: 9, module_experience: { cmake: { handled_count: 21, last_active_days_ago: 2 } } },
          { handle: 'Nice_try', display_name: 'Nice Try', role: 'maintainer', modules: ['conv'], owned_paths: ['ops/conv/**'], open_issues_assigned: 1, open_prs_reviewing: 2, recent_2d_handled: 2, recent_7d_handled: 6, module_experience: { conv: { handled_count: 19, last_active_days_ago: 3 } } },
          { handle: 'TaoAnqi', display_name: '陶安琪', role: 'candidate_committer', modules: ['cmake', 'foreach'], recent_touched_paths: ['cmake/scripts/install_ops.sh'], open_issues_assigned: 0, open_prs_reviewing: 1, recent_2d_handled: 1, recent_7d_handled: 3, module_experience: { cmake: { handled_count: 7, last_active_days_ago: 2 } } },
        ],
        rosterCommitSha: DEMO_SIG_ROSTER_BUNDLE.rosterCommitSha,
      },
    }
    const liveTri = await liveEnh.evaluateTriage(exactTriageInput)
    const offTri = await offlineEnh.evaluateTriage(exactTriageInput)
    assert.deepEqual(liveTri, offTri)
    assert.equal(
      await offlineEnh.evaluateTriage({
        ...exactTriageInput,
        inlineRoster: { ...exactTriageInput.inlineRoster, candidateCommitters: [] },
      }),
      undefined,
    )
    const futureOfflineEnh = new CannProfileEnhancer({
      trustGateDir: '/nonexistent-trust',
      maintainerTriageDir: '/nonexistent-triage',
      contributorStorePath: '/nonexistent-c.json',
      maintainerStorePath: '/nonexistent-m.json',
      evaluatedAt: '2027-03-01T00:00:00Z',
    })
    assert.equal(await futureOfflineEnh.evaluateTriage(exactTriageInput), undefined)

    // R2-13: Bare `null\n` followed by `ping` in NDJSON returns -32600 for `null` and responds cleanly to `ping`
    const runNdjson = (envExtra: Record<string, string>, lines: readonly string[]) =>
      new Promise<any[]>((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_PATH], {
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            COMMUNITY_MCP_DEMO: '1',
            ...envExtra,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        const msgs: any[] = []
        let buf = ''
        const timer = setTimeout(() => {
          child.kill('SIGTERM')
          reject(new Error(`NDJSON timeout; got ${JSON.stringify(msgs)}`))
        }, 8_000)
        child.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8')
          while (buf.includes('\n')) {
            const idx = buf.indexOf('\n')
            const line = buf.slice(0, idx).trim()
            buf = buf.slice(idx + 1)
            if (line) msgs.push(JSON.parse(line))
            if (msgs.length >= lines.length) {
              clearTimeout(timer)
              child.kill('SIGTERM')
              resolve(msgs)
            }
          }
        })
        child.on('error', reject)
        child.stdin.write(lines.join('\n') + '\n')
      })

    const bareNullMsgs = await runNdjson({}, [
      'null',
      JSON.stringify({ jsonrpc: '2.0', id: 35, method: 'ping' }),
    ])
    assert.equal(bareNullMsgs[0].id, null)
    assert.equal(bareNullMsgs[0].error.code, -32600)
    assert.equal(bareNullMsgs[1].id, 35)
    assert.deepEqual(bareNullMsgs[1].result, {})

    // R2-11: Remote HTTP proxy mode wraps unreachable port or HTTP 503 into id-bound JSON-RPC errors without crashing
    const unreachableMsgs = await runNdjson(
      { COMMUNITY_MCP_HTTP_URL: 'http://127.0.0.1:1/mcp' },
      [
        JSON.stringify({ jsonrpc: '2.0', id: 401, method: 'ping' }),
        JSON.stringify({ jsonrpc: '2.0', id: 402, method: 'ping' }),
      ],
    )
    assert.equal(unreachableMsgs[0].id, 401)
    assert.ok(unreachableMsgs[0].error)
    assert.equal(unreachableMsgs[1].id, 402)
    assert.ok(unreachableMsgs[1].error)

    if (!useInProcessFallback) {
      const mock503 = createRawHttpServer((_req, res) => {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('upstream gateway temporarily unavailable')
      })
      await new Promise<void>(r => mock503.listen(0, '127.0.0.1', () => r()))
      const port503 = (mock503.address() as AddressInfo).port
      try {
        const http503Msgs = await runNdjson(
          { COMMUNITY_MCP_HTTP_URL: `http://127.0.0.1:${port503}/mcp` },
          [JSON.stringify({ jsonrpc: '2.0', id: 503, method: 'ping' })],
        )
        assert.equal(http503Msgs[0].id, 503)
        assert.equal(http503Msgs[0].error.code, -32002)
      } finally {
        await new Promise<void>(r => mock503.close(() => r()))
      }
    }
  })

  it('14. freezes all mixed-thread native Ticket bindings, overlays native SA allowlist before Gate ①, redacts JSON metric key-value pairs, enforces author/SHA/changedFiles in portable triage, and unifies version metadata (R3-01..07)', async () => {
    // R3-01: Mixed native Ticket bound to BOTH originating Issue #53 (`channels`) and own PR #43 (`follows`)
    const rawForge = new InMemoryAtomGitForge('cann/ops-nn')
    rawForge.seedItem(53, false, {
      number: 53,
      title: 'Originating bug report #53',
      body: 'Bug report',
      state: 'open',
      user: { login: 'reporter' },
      labels: [],
      assignees: [],
    })
    rawForge.seedItem(43, true, {
      number: 43,
      title: 'Fix PR #43 for #53',
      body: 'Fixes #53',
      state: 'open',
      user: { login: 'author' },
      labels: [],
      assignees: [],
      pullRequest: true,
    })
    ;(rawForge as any).changedPaths = async (n: number) => (n === 43 ? ['ops/foreach/kernel.cc'] : [])

    const bridge = createSaRuntimePolicyBridge({
      repoKey: 'atomgit:cann/ops-nn',
      repository: 'cann/ops-nn',
      sourceMode: 'repo-strict',
      getSaSettings: () => ({ eval: { mode: 'auto' } }),
    })
    const baselinePolicy = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'c'.repeat(40),
      sourceMode: 'repo-strict',
      repoPolicy: {
        version: 1,
        egress: {
          scenarios: {
            issue_missing_info: 'draft',
            pr_ci_diagnosis: 'auto',
          },
        },
      } as any,
      ownersFilesContent: { OWNERS: 'approvers:\n  - east_yang\n' },
    })
    bridge.hub.applyProtectedBaselineUpdate(baselinePolicy, [])

    const runtimeStub = {
      store: {
        tickets: {
          open: () => [{
            id: 'MIXED-53-43',
            title: 'Mixed ticket for Issue #53 and PR #43',
            channels: [{ source: 'gitcode', thread: 'gitcode:issue:53', address: { number: '53', pr: '0' } }],
            follows: [{ own: true, thread: 'gitcode:pull:43' }],
          }],
        },
      },
    }
    const gatedForge = wrapSaRuntimeForge(() => bridge, rawForge, runtimeStub)
    // Enqueue a held draft on originating Issue #53 BEFORE takeover
    await gatedForge.comment(53, '<!-- dsh-superagent-issue-check -->\n> This is by an automated agent, not a human.\n\n### AI Hypothesis\nMissing environment info', false)
    assert.equal(gatedForge.draftQueue.length, 1)

    const saHost = createSaMcpGatewayHost({
      repository: 'cann/ops-nn',
      policyBridge: bridge,
      getGatedForge: () => gatedForge,
      runtime: runtimeStub,
    })
    const saSvc = new CommunityMcpGatewayService({
      host: saHost,
      auth: new GitcodeIdentityResolver({
        repository: 'cann/ops-nn',
        allowDemoPersonas: true,
        now: () => '2026-12-08T06:00:00Z',
      }),
    })

    // Take over `MIXED-53-43`: BOTH PR #43 AND originating Issue #53 MUST be frozen (both background writes and held draft approval),
    // while unrelated Issue #43 (same number, different kind) remains unfrozen!
    await saSvc.preemptTakeover('demo-pat-east_yang', { ticketId: 'MIXED-53-43', mode: 'initiate', reason: 'manual takeover' })

    await gatedForge.comment(53, '<!-- dsh-superagent-ci-doctor -->\n> This is by an automated agent, not a human.\n\n### AI Hypothesis\nBackground reply on Issue #53', false)
    assert.equal((await rawForge.comments(53, false)).length, 0)
    assert.equal(gatedForge.interceptLedger.at(-1)?.interceptReason, 'TICKET_TAKEN_OVER_OR_LEASE_REVOKED')

    const issue53DraftId = gatedForge.draftQueue[0]!.actionId
    await assert.rejects(
      () => saSvc.reviewHeldDraft('demo-pat-east_yang', { actionId: issue53DraftId, decision: 'approve' }),
      (err: any) => err.statusCode === 409 && /GATE3_INTERCEPT_TICKET_TAKEN_OVER/.test(err.code),
    )
    assert.equal((await rawForge.comments(53, false)).length, 0)

    await gatedForge.comment(43, '<!-- dsh-superagent-ci-doctor -->\n> This is by an automated agent, not a human.\n\n### AI Hypothesis\nUnrelated Issue #43', false)
    assert.equal((await rawForge.comments(43, false)).length, 1)

    // R3-02: `composeSaEnginePolicy` preserves native SA Source `allowed` rejection while overlaying Gate ①
    const panelBridge = createSaRuntimePolicyBridge({
      repoKey: 'atomgit:example/repo',
      repository: 'example/repo',
      sourceMode: 'sa-panel',
      getSaSettings: () => ({ eval: { mode: 'observe' } }),
      resolveActorRole: actor => resolveSaEngineActorRole({
        compiled: panelBridge.hub.currentPolicy(),
        actor,
        isNativeAllowedSender: actor.id === 'ou_listed',
      }),
    })
    const fakeNativePolicy = {
      version: 'native-v1',
      paused: false,
      evalTimeoutMs: 120_000,
      gate(trigger: any) {
        if (trigger.actor.id !== 'ou_listed') {
          return { admissible: false as const, reason: 'not_a_member' }
        }
        return {
          admissible: true as const,
          strength: 'explicit' as const,
          basis: { via: 'addressed' as const, addressed: 'direct' as const, source: trigger.source, sender: trigger.actor.id },
        }
      },
      revalidate: (m: any) => m.actor.id === 'ou_listed',
      admitsInferred: () => false,
    }
    const composed = composeSaEnginePolicy(fakeNativePolicy, panelBridge.policyPort)
    const unlistedFeishu = composed.gate(
      { id: 't1', source: 'feishu', threads: [{ source: 'feishu', id: 'p2p:1' }], actor: { source: 'feishu', id: 'ou_unlisted' }, human: true, addressed: 'direct', at: '2026-12-08T06:00:00Z', text: 'Review.', meta: {} },
      { key: 'feishu:p2p:1', ref: { source: 'feishu', id: 'p2p:1' }, subscriptions: [] },
      [],
    )
    assert.deepEqual(unlistedFeishu, { admissible: false, reason: 'not_a_member' })

    const listedFeishu = composed.gate(
      { id: 't2', source: 'feishu', threads: [{ source: 'feishu', id: 'p2p:2' }], actor: { source: 'feishu', id: 'ou_listed' }, human: true, addressed: 'direct', at: '2026-12-08T06:00:00Z', text: 'Fix the typo.', meta: {} },
      { key: 'feishu:p2p:2', ref: { source: 'feishu', id: 'p2p:2' }, subscriptions: [] },
      [],
    )
    assert.equal(listedFeishu.admissible, true)
    if (listedFeishu.admissible) assert.equal(listedFeishu.strength, 'explicit')

    // R3-04: JSON serialized diagnostic key-value pairs redact BOTH quoted keys AND values
    const jsonDiag = redactDiagnosticText(
      'CI captured {"trust_profile":{"trust_score":74.17,"raw_weighted_score":43.21,"trust_tier":"medium","T1":60}}',
    )
    assert.doesNotMatch(jsonDiag, /74\.17|43\.21|medium|60/)

    // R3-05: Portable triage checks `author` and requires `changedFiles` & `rosterCommitSha`
    const offlineEnh = new CannProfileEnhancer({
      trustGateDir: '/nonexistent-trust',
      maintainerTriageDir: '/nonexistent-triage',
      contributorStorePath: '/nonexistent-c.json',
      maintainerStorePath: '/nonexistent-m.json',
    })
    const baseTriage = {
      workItem: {
        platform: 'atomgit',
        repository: 'cann/ops-nn',
        kind: 'pr' as const,
        number: 18305,
        author: 'wangpengbo26',
        title: 'fix(cmake): install_ops.sh 子步骤失败时透传原始非零退出码 (Fixes #10213)',
        body: '保留子进程原始 errno 退出码而非硬编码 exit 1，避免吞掉具体安装失败原因。',
        changedFiles: ['cmake/scripts/install_ops.sh', 'tests/ut/cmake/test_install_exit.py'],
      },
      inlineRoster: {
        scope: { maintainers: ['east_yang', 'Nice_try'], committers: ['qianzehong'] },
        candidateCommitters: [{
          gitcode_id: 'TaoAnqi',
          mentor: 'east_yang',
          paths: ['ops/foreach/**', 'ops/conv/**', 'cmake/**', 'tests/ut/**'],
          started_at: '2026-11-15',
          expires_at: '2027-02-15',
          source: 'sig_roster',
        }],
        profiles: [
          { handle: 'qianzehong', display_name: '钱泽宏', role: 'committer', modules: ['cmake'], owned_paths: ['cmake/**'], open_issues_assigned: 6, open_prs_reviewing: 9, recent_2d_handled: 26, recent_7d_handled: 48, module_experience: { cmake: { handled_count: 32, last_active_days_ago: 1 } } },
          { handle: 'east_yang', display_name: 'East Yang', role: 'maintainer', modules: ['cmake', 'foreach'], owned_paths: ['cmake/**', 'ops/foreach/**'], open_issues_assigned: 2, open_prs_reviewing: 1, recent_2d_handled: 3, recent_7d_handled: 9, module_experience: { cmake: { handled_count: 21, last_active_days_ago: 2 } } },
          { handle: 'Nice_try', display_name: 'Nice Try', role: 'maintainer', modules: ['conv'], owned_paths: ['ops/conv/**'], open_issues_assigned: 1, open_prs_reviewing: 2, recent_2d_handled: 2, recent_7d_handled: 6, module_experience: { conv: { handled_count: 19, last_active_days_ago: 3 } } },
          { handle: 'TaoAnqi', display_name: '陶安琪', role: 'candidate_committer', modules: ['cmake', 'foreach'], recent_touched_paths: ['cmake/scripts/install_ops.sh'], open_issues_assigned: 0, open_prs_reviewing: 1, recent_2d_handled: 1, recent_7d_handled: 3, module_experience: { cmake: { handled_count: 7, last_active_days_ago: 2 } } },
        ],
        rosterCommitSha: DEMO_SIG_ROSTER_BUNDLE.rosterCommitSha,
      },
    }
    assert.ok(await offlineEnh.evaluateTriage(baseTriage))
    assert.equal(
      await offlineEnh.evaluateTriage({ ...baseTriage, workItem: { ...baseTriage.workItem, author: 'east_yang' } }),
      undefined,
    )
    const { changedFiles: _omitFiles, ...withoutChangedFiles } = baseTriage.workItem
    void _omitFiles
    assert.equal(
      await offlineEnh.evaluateTriage({ ...baseTriage, workItem: withoutChangedFiles }),
      undefined,
    )
    const { rosterCommitSha: _omitSha, ...withoutRosterSha } = baseTriage.inlineRoster
    void _omitSha
    assert.equal(
      await offlineEnh.evaluateTriage({ ...baseTriage, inlineRoster: withoutRosterSha }),
      undefined,
    )

    // R3-07: `GET /mcp`, `GET /gateway/api/health`, `initialize`, and manifests all report `MCP_GATEWAY_VERSION`
    const mcpSelfRes = await httpCall('/mcp', { method: 'GET' })
    assert.equal((await mcpSelfRes.json() as any).version, MCP_GATEWAY_VERSION)
    const healthRes = await httpCall('/gateway/api/health', { method: 'GET' })
    assert.equal((await healthRes.json() as any).version, MCP_GATEWAY_VERSION)
    const initRes = await httpCall('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 707, method: 'initialize', params: {} }),
    })
    assert.equal((await initRes.json() as any).result.serverInfo.version, MCP_GATEWAY_VERSION)

    // R4-01: `unlistedAddressed: 'explicit'` admission revalidates while policy holds and fails after native revocation
    let explicitMatrixEnabled = true
    const matrixNativePolicy = {
      version: 'native-matrix-v1',
      paused: false,
      evalTimeoutMs: 120_000,
      gate(trigger: any) {
        if (!explicitMatrixEnabled) return { admissible: false as const, reason: 'not_a_member' }
        return {
          admissible: true as const,
          strength: 'explicit' as const,
          basis: {
            via: 'admission' as const,
            cell: 'unlistedAddressed' as const,
            addressed: 'mention' as const,
            source: trigger.source,
            row: 'oc_fixtureexplicit',
            scope: trigger.meta,
          },
        }
      },
      revalidate: () => explicitMatrixEnabled,
      admitsInferred: () => false,
    }
    const matrixComposed = composeSaEnginePolicy(matrixNativePolicy, panelBridge.policyPort)
    const explicitGroupGate = matrixComposed.gate(
      {
        id: 't-exp-1',
        source: 'feishu',
        threads: [{ source: 'feishu', id: 'chat:oc_fixtureexplicit' }],
        actor: { source: 'feishu', id: 'ou_unlisted' },
        human: true,
        addressed: 'mention',
        at: '2026-12-08T06:00:00Z',
        text: 'Review the fixture.',
        meta: { chatId: 'oc_fixtureexplicit', direct: false, __communityGovExplicitMode: 'forged' },
      },
      { key: 'feishu:chat:oc_fixtureexplicit', ref: { source: 'feishu', id: 'chat:oc_fixtureexplicit' }, subscriptions: [] },
      [],
    )
    assert.equal(explicitGroupGate.admissible, true)
    if (explicitGroupGate.admissible) {
      assert.equal(explicitGroupGate.strength, 'explicit')
      const explicitMandate = {
        actor: { source: 'feishu', id: 'ou_unlisted' },
        strength: explicitGroupGate.strength,
        basis: explicitGroupGate.basis,
        policyVersion: matrixComposed.version,
        scope: 'fixture',
      }
      assert.equal(matrixComposed.revalidate(explicitMandate), true)
      // Forged basis without runtime stamp or after native revocation must fail revalidation
      assert.equal(
        matrixComposed.revalidate({
          actor: { source: 'feishu', id: 'ou_unlisted' },
          strength: 'explicit',
          basis: { via: 'admission', cell: 'unlistedAddressed', source: 'feishu', scope: { chatId: 'oc_fixtureexplicit' } },
          policyVersion: matrixComposed.version,
          scope: 'fixture',
        }),
        false,
      )
      explicitMatrixEnabled = false
      assert.equal(matrixComposed.revalidate(explicitMandate), false)
    }

    // R4-02: Nested sealed `trust_profile.dimensions.T1_identity` subtree redacts score/tier while preserving public context
    const nestedDiag = redactDiagnosticText(
      'CI captured ' + JSON.stringify({
        public_status: 'fixture-public',
        unrelated: { score: 99.5, tier: 'smoke' },
        trust_profile: {
          dimensions: {
            T1_identity: {
              dimension: 'T1_identity',
              weight: 0.15,
              score: 61.25,
              tier: 'medium',
              sub_metrics: [{ name: 'identity_affiliation', score: 60, tier: 'medium', evidence: 'fixture evidence' }],
            },
          },
        },
      }),
      500,
    )
    assert.ok(nestedDiag.includes('fixture-public'))
    assert.ok(nestedDiag.includes('99.5') && nestedDiag.includes('smoke'))
    assert.doesNotMatch(nestedDiag, /61\.25|medium|identity_affiliation|fixture evidence/)

    // R4-03: Module label / title / body variants reject portable triage snapshot
    assert.equal(
      await offlineEnh.evaluateTriage({ ...baseTriage, workItem: { ...baseTriage.workItem, labels: ['sig/conv'] } }),
      undefined,
    )
    assert.equal(
      await offlineEnh.evaluateTriage({ ...baseTriage, workItem: { ...baseTriage.workItem, title: 'docs: update readme' } }),
      undefined,
    )

    const pkgUrl = new URL('../package.json', import.meta.url)
    const extPkgUrl = new URL('../../../extensions/community-collab-sidebar/package.json', import.meta.url)
    assert.equal(JSON.parse(readFileSync(pkgUrl, 'utf8')).version, MCP_GATEWAY_VERSION)
    assert.equal(JSON.parse(readFileSync(extPkgUrl, 'utf8')).version, MCP_GATEWAY_VERSION)
  })

  it('15. supports LAN IP:Port direct-connect host/CORS allowlists, PolicyEngineBridge v2 thin mount, SQLite draft sync, and v2 YAML validation (v0.2.4)', async (t) => {
    // 1. Default loopback bind rejects non-loopback IP and arbitrary domain Host headers
    assert.equal(isAllowedGatewayHost('127.0.0.1:3088', { bindHost: '127.0.0.1' }), true)
    assert.equal(isAllowedGatewayHost('192.168.10.88:3088', { bindHost: '127.0.0.1' }), false)
    assert.equal(isAllowedGatewayHost('evil.invalid:3088', { bindHost: '127.0.0.1' }), false)

    // 2. `bindHost: '0.0.0.0'` permits direct numeric IPv4/IPv6 Host headers while still blocking DNS-rebinding domains
    assert.equal(isAllowedGatewayHost('192.168.10.88:3088', { bindHost: '0.0.0.0' }), true)
    assert.equal(isAllowedGatewayHost('[fe80::1]:3088', { bindHost: '0.0.0.0' }), true)
    assert.equal(isAllowedGatewayHost('evil.invalid:3088', { bindHost: '0.0.0.0' }), false)
    assert.equal(
      isAllowedGatewayHost('sa-dev.internal:3088', { bindHost: '0.0.0.0', allowedHosts: ['sa-dev.internal'] }),
      true,
    )

    // 3. Real PolicyEngineCordisService + PolicyStateStore (`3fd4ec4` `PolicyEngineBridge` contract) thin mount
    const stateStore = new InMemoryPolicyStateStore()
    const cordisSvc = createCordisPolicyEngineService({
      defaultRepoKey: 'cann/ops-nn',
      defaultBranch: 'master',
      sourceMode: 'hybrid',
      initialOwnersFilesContent: { OWNERS: 'approvers:\n  - east_yang\n' },
      stateStore,
    })
    stateStore.enqueueDraft({
      draftId: 'draft_sql_1',
      repoKey: 'cann/ops-nn',
      actionId: 'egress-sql-99',
      kind: 'post_comment',
      scenarioId: 'pr_ci_diagnosis',
      routedMaintainers: ['east_yang'],
      payload: {
        targetNumber: 88,
        isPull: true,
        body: '### AI Hypothesis\nPersisted SQLite CI diagnosis draft for PR #88.',
      },
      status: 'pending',
      createdAt: '2026-12-09T01:00:00Z',
    })

    const rawForge = new InMemoryAtomGitForge('cann/ops-nn')
    rawForge.seedItem(88, true, {
      number: 88,
      title: 'fix: SQLite draft PR #88',
      body: 'Fixes #80',
      state: 'open',
      user: { login: 'zhangyujia77' },
      labels: [],
      assignees: [],
      pullRequest: true,
    })
    let forgeConfigured = false

    const bridgeStub = {
      stateStore,
      service: cordisSvc,
      getCompiled: () => cordisSvc.getCompiled('cann/ops-nn'),
      effectiveView: () => {
        const eff = cordisSvc.effectiveWithProvenance('cann/ops-nn')
        return {
          repoKey: 'cann/ops-nn',
          effectiveYaml: eff.effectiveYaml,
          repoPolicy: {
            found: false,
            branch: eff.compiled.snapshot.targetBranch,
            commitSha: eff.compiled.snapshot.baselineCommitSha,
          },
        }
      },
      listDrafts: (status?: 'pending' | 'approved' | 'rejected' | 'expired', limit = 50) =>
        stateStore.listDrafts({ repoKey: 'cann/ops-nn', status, limit }),
      startTakeover: (ticketId: string, operatorLogin: string, reason?: string) => {
        const nowIso = new Date().toISOString()
        const rec = {
          ticketId,
          repoKey: 'cann/ops-nn',
          operatorLogin,
          phase: 'handed_over' as const,
          startedAt: nowIso,
          updatedAt: nowIso,
          ...(reason ? { reason } : {}),
        }
        stateStore.saveTakeoverSession(rec)
        return rec
      },
      resumeTakeover: (ticketId: string, operatorLogin: string, reason?: string) => {
        const nowIso = new Date().toISOString()
        const rec = {
          ticketId,
          repoKey: 'cann/ops-nn',
          operatorLogin,
          phase: 'resumed' as const,
          startedAt: nowIso,
          updatedAt: nowIso,
          ...(reason ? { reason } : {}),
        }
        stateStore.saveTakeoverSession(rec)
        return rec
      },
      isTicketTakenOver: (ticketId: string) => stateStore.isTicketTakenOver(ticketId),
      auditView: () => ({ activeLeases: stateStore.listActiveWriteLeases('cann/ops-nn') }),
    }

    const disposers: (() => void)[] = []
    const mounted = mountForTest(t, {
      runtime: {
        store: {
          tickets: {
            open: () => [{
              id: 'GT-V2-88',
              title: 'Track PR #88',
              pullNumber: 88,
            }],
          },
        },
      },
      policyEngine: bridgeStub,
      // Boot initially unconfigured (`undefined`), then flip to live raw `Forge` dynamically
      getForge: () => (forgeConfigured ? rawForge : undefined),
      getRepository: () => 'cann/ops-nn',
      port: 0,
      bindHost: '127.0.0.1',
      allowDemoPersonas: true,
      disposers,
    })

    try {
      await checkListener(t, mounted.server)

      // Works cleanly even before SA forge credentials are saved!
      const preBootHealth = await gatewayCall(mounted.server, `/gateway/api/health`)
      assert.equal(preBootHealth.status, 200)
      assert.equal((await preBootHealth.json() as any).version, '0.2.4')

      // Policy v2 YAML (`version: 2`) exported by `PolicyEngineBridge.effectiveView()` validates with 0 errors
      const v2Yaml = bridgeStub.effectiveView().effectiveYaml
      const v2Val = await mounted.service.validateRepoPolicyDraft('demo-pat-east_yang', v2Yaml)
      assert.equal(v2Val.valid, true)
      assert.match(v2Val.normalizedYamlDraft, /PolicyV2Schema/)

      // Flip live forge online and approve SQLite-persisted draft -> syncs back to `stateStore` AND posts to forge!
      forgeConfigured = true
      const inboxBefore = await mounted.service.getMaintainerInbox('demo-pat-east_yang')
      assert.ok(inboxBefore.cards.some(c => c.heldDraft?.actionId === 'draft_sql_1'))

      const approved = await mounted.service.reviewHeldDraft('demo-pat-east_yang', {
        actionId: 'draft_sql_1',
        decision: 'approve',
      })
      assert.equal(approved.ok, true)
      assert.equal(stateStore.listDrafts({ repoKey: 'cann/ops-nn', status: 'pending' }).length, 0)
      assert.equal(stateStore.listDrafts({ repoKey: 'cann/ops-nn', status: 'approved' }).length, 1)
      const postedComments = await rawForge.comments(88, true)
      assert.equal(postedComments.length, 1)

      // Preempt takeover persists directly into `PolicyStateStore`
      const takeoverRes = await mounted.service.preemptTakeover('demo-pat-east_yang', {
        ticketId: 'GT-V2-88',
        mode: 'initiate',
        reason: 'Manual verification',
      })
      assert.equal(takeoverRes.ok, true)
      assert.equal(stateStore.isTicketTakenOver('GT-V2-88'), true)
    } finally {
      for (const d of disposers) d()
      cordisSvc.dispose()
    }
  })

  it('16. production hardening: PolicyV2 RBAC maintainers, bidirectional draft pruning, non-comment draft execution, corpus precheck, and EADDRINUSE fault isolation', async (t) => {
    const stateStore = new InMemoryPolicyStateStore()
    const cordisSvc = createCordisPolicyEngineService({
      defaultRepoKey: 'cann/ops-nn',
      defaultBranch: 'main',
      sourceMode: 'hybrid',
      initialPanelOverlay: {
        version: 2,
        service: {
          rbac: {
            admins: ['ops_admin'],
            maintainers: ['east_yang'],
          },
          egress: {
            scenarios: {
              issue_missing_info: 'draft',
            },
          },
        },
      },
      stateStore,
    })

    const labelsApplied: Array<{ number: number; add: string; remove: string; pull?: boolean }> = []
    const rawForge: SaForgeLike = {
      source: 'gitcode',
      hostLabel: 'GitCode',
      repository: 'cann/ops-nn',
      login: 'cann-bot',
      load: async (number) => ({
        number,
        title: `Issue #${number}`,
        body: 'body',
        state: 'open' as const,
        user: { login: 'zhangyujia77' },
        labels: [],
        assignees: [],
      }),
      comments: async () => [],
      changedPaths: async () => [],
      maintainers: async () => '',
      comment: async () => {},
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async (number, add, remove, _sig, pull) => {
        labelsApplied.push({ number, add, remove, pull })
      },
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      readFile: async () => undefined,
      listDirectory: async () => [],
      listRecent: async () => [],
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 1,
      prepareReviewWorktree: async () => '/tmp/wt',
    }

    // 1. Enqueue two SQLite drafts: one non-comment (`set_labels`) and one that will be resolved externally via Admin Panel (3082)
    stateStore.enqueueDraft({
      draftId: 'draft_label_101',
      repoKey: 'cann/ops-nn',
      actionId: 'egress-label-101',
      kind: 'set_labels',
      scenarioId: 'issue_missing_info',
      routedMaintainers: ['east_yang'],
      payload: { op: 'setLabels', targetNumber: 101, isPull: false, add: 'needs-info', remove: '' },
      status: 'pending',
      createdAt: new Date().toISOString(),
    })
    stateStore.enqueueDraft({
      draftId: 'draft_admin_102',
      repoKey: 'cann/ops-nn',
      actionId: 'egress-admin-102',
      kind: 'post_comment',
      scenarioId: 'issue_missing_info',
      routedMaintainers: ['east_yang'],
      payload: { op: 'comment', targetNumber: 102, isPull: false, body: 'Will be resolved by 3082' },
      status: 'pending',
      createdAt: new Date().toISOString(),
    })

    const bridgeStub: SaPolicyEngineBridgeLike = {
      stateStore,
      service: { core: cordisSvc.core },
      getCompiled: () => cordisSvc.getCompiled('cann/ops-nn'),
      effectiveView: () => ({
        repoKey: 'cann/ops-nn',
        effectiveYaml: cordisSvc.effectiveWithProvenance('cann/ops-nn').effectiveYaml,
        repoPolicy: { found: false, branch: 'main', commitSha: 'panel:boot' },
      }),
      listDrafts: (status, limit) => stateStore.listDrafts({ repoKey: 'cann/ops-nn', status, limit }),
      resolveDraft: async (input) => {
        const rec = stateStore.listDrafts({ repoKey: 'cann/ops-nn' }).find(d => d.draftId === input.draftId)
        if (!rec || rec.status !== 'pending') return { ok: false, error: 'not pending' }
        if (input.decision === 'approved' && rec.payload.op === 'setLabels') {
          await rawForge.setLabels(Number(rec.payload.targetNumber), String(rec.payload.add ?? ''), String(rec.payload.remove ?? ''), undefined, Boolean(rec.payload.isPull))
        }
        const updated = stateStore.updateDraftStatus(input.draftId, input.decision, input.operatorLogin)
        return { ok: true, draft: updated }
      },
      startTakeover: (ticketId, operatorLogin, reason) => {
        const now = new Date().toISOString()
        const rec = { ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'handed_over' as const, startedAt: now, updatedAt: now, ...(reason ? { reason } : {}) }
        stateStore.saveTakeoverSession(rec)
        return rec
      },
      resumeTakeover: (ticketId, operatorLogin, reason) => {
        const now = new Date().toISOString()
        const rec = { ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'resumed' as const, startedAt: now, updatedAt: now, ...(reason ? { reason } : {}) }
        stateStore.saveTakeoverSession(rec)
        return rec
      },
      isTicketTakenOver: (ticketId) => stateStore.isTicketTakenOver(ticketId),
    }

    const disposers: (() => void)[] = []
    const mounted = mountForTest(t, {
      runtime: { store: { tickets: { open: () => [] } } },
      policyEngine: bridgeStub,
      getForge: () => rawForge,
      getRepository: () => 'cann/ops-nn',
      listCorpusItems: () => [{
        kind: 'issue',
        number: 555,
        title: 'Ascend 910B FlashAttention shape mismatch on BF16',
        body: 'CANN 8.0 FlashAttention bf16 shape error',
        state: 'open' as const,
        author: 'other_dev',
        labels: [],
        assignees: [],
        changedPaths: ['ops/flash_attention.cpp'],
        stage: 'I1',
        updatedAt: new Date().toISOString(),
      }],
      port: 0,
      bindHost: '127.0.0.1',
      allowDemoPersonas: true,
      disposers,
    })

    try {
      await checkListener(t, mounted.server)

      // A. PolicyV2 `service.rbac.maintainers` MUST resolve `east_yang` as `maintainer` even with empty OWNERS / SIG roster!
      const who = await mounted.service.authenticate('demo-pat-east_yang')
      assert.equal(who.role, 'maintainer')
      assert.equal(who.capabilities.canViewMaintainerInbox, true)
      assert.equal(who.capabilities.canApproveDraftAndDecision, true)

      // B. Precheck immediately detects collision from injected `listCorpusItems` on cold start
      const precheck = await mounted.service.precheckSubmission('demo-pat-zhangyujia77', {
        kind: 'issue',
        title: 'Ascend 910B FlashAttention shape mismatch',
        body: 'CANN 8.0 Ascend 910B BF16 shape=[2,16] error EZ9999 expected pass',
      })
      assert.equal(precheck.readyToSubmit, true)
      assert.ok(precheck.collisions.some(c => c.number === 555))

      // C. Both drafts hydrated; then Admin Panel (3082) resolves `draft_admin_102` -> gateway MUST prune it on next read
      const inbox1 = await mounted.service.getMaintainerInbox('demo-pat-east_yang')
      assert.ok(inbox1.cards.some(c => c.heldDraft?.actionId === 'draft_label_101'))
      assert.ok(inbox1.cards.some(c => c.heldDraft?.actionId === 'draft_admin_102'))

      stateStore.updateDraftStatus('draft_admin_102', 'approved', 'ops_admin')
      const inbox2 = await mounted.service.getMaintainerInbox('demo-pat-east_yang')
      assert.equal(inbox2.cards.some(c => c.heldDraft?.actionId === 'draft_admin_102'), false)
      assert.ok(inbox2.cards.some(c => c.heldDraft?.actionId === 'draft_label_101'))

      // D. Approving non-comment `set_labels` draft executes `setLabels` via `resolveDraft` instead of posting JSON as a comment!
      const labelApproved = await mounted.service.reviewHeldDraft('demo-pat-east_yang', {
        actionId: 'draft_label_101',
        decision: 'approve',
      })
      assert.equal(labelApproved.ok, true)
      assert.equal(labelsApplied.length, 1)
      assert.equal(labelsApplied[0]?.number, 101)
      assert.equal(labelsApplied[0]?.add, 'needs-info')
      assert.equal(stateStore.listDrafts({ repoKey: 'cann/ops-nn', status: 'pending' }).length, 0)

      // E. EADDRINUSE fault isolation: attempting to bind the SAME occupied port invokes `onError` cleanly without crashing
      await t.test('occupied-port fault isolation', { skip: useInProcessFallback ? 'Sandbox denies loopback listen (EPERM)' : false }, async () => {
      let capturedErr: Error | undefined
      const colliding = mountSaRuntimeMcpGateway({
        runtime: { store: { tickets: { open: () => [] } } },
        policyEngine: bridgeStub,
        getForge: () => rawForge,
        getRepository: () => 'cann/ops-nn',
        port: (mounted.server.address() as AddressInfo).port,
        bindHost: '127.0.0.1',
        onError: (err) => { capturedErr = err },
      })
      await new Promise<void>(r => setTimeout(r, 80))
      assert.ok(capturedErr, 'expected EADDRINUSE to be captured by onError callback instead of crashing process')
      colliding.close()
      })
    } finally {
      for (const d of disposers) d()
      cordisSvc.dispose()
    }
  })

  it('17. playbook 6-dim hardening: post-restart actionId collision isolation, live L-Org reflection, dual-host draft routing, subdirectory committer manage_labels_assignees, and lowercase t=16 anti-false-positive', async () => {
    // A. Anti-false-positive on normal C++/CANN lowercase variables (`t = 16`, `t1 = 32`) while keeping uppercase `T=20` / `T1: 60` blocked
    assert.equal(
      detectPublicDesensitizationViolation('当 t = 16 且 t1 = 32 时触发算子越界，请检查 shape=[2,16]。').violated,
      false,
    )
    assert.equal(detectPublicDesensitizationViolation('T=20; T1: 60').violated, true)

    // B. Post-restart colliding `actionId = 'egress-1'` drafts MUST BOTH be exposed via unique `draftId` and resolved independently;
    //    AND dual-host comment draft (`source: 'github'`) MUST dispatch to `github` via `resolveDraft` instead of primary `gitcode`!
    const stateStore = new InMemoryPolicyStateStore()
    const cordisSvc = createCordisPolicyEngineService({
      defaultRepoKey: 'cann/ops-nn',
      defaultBranch: 'main',
      sourceMode: 'hybrid',
      initialPanelOverlay: {
        version: 2,
        service: {
          rbac: { admins: ['ops_admin'], maintainers: ['east_yang'] },
          egress: { scenarios: { issue_missing_info: 'draft' } },
        },
      },
      stateStore,
    })

    // Update L-Org baseline dynamically (`max_pending_per_maintainer: 9`) and verify `inspectPolicyHierarchy` reflects live L-Org
    const lOrgRes = cordisSvc.core.updateOrgBaselineFromYaml([
      'version: 2',
      'kind: CommunityPolicy',
      'community_name: cann-live',
      'defaults:',
      '  service:',
      '    egress:',
      '      attention:',
      '        max_pending_per_maintainer: 9',
    ].join('\n'))
    assert.equal(lOrgRes.ok, true, lOrgRes.error)

    const gitcodeComments: Array<{ number: number; body: string }> = []
    const githubComments: Array<{ number: number; body: string }> = []
    const makeStubForge = (source: 'gitcode' | 'github', sink: Array<{ number: number; body: string }>): SaForgeLike => ({
      source,
      hostLabel: source === 'gitcode' ? 'GitCode' : 'GitHub',
      repository: source === 'gitcode' ? 'cann/ops-nn' : 'org/gh-repo',
      login: 'cann-bot',
      load: async (number) => ({ number, title: `#${number}`, body: '', state: 'open', user: { login: 'dev' }, labels: [], assignees: [] }),
      comments: async () => [],
      changedPaths: async () => [],
      maintainers: async () => '',
      comment: async (number, body) => { sink.push({ number, body }) },
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      readFile: async () => undefined,
      listDirectory: async () => [],
      listRecent: async () => [],
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 1,
      prepareReviewWorktree: async () => '/tmp/wt',
    })
    const gitcodeForge = makeStubForge('gitcode', gitcodeComments)
    const githubForge = makeStubForge('github', githubComments)

    // Two pending drafts with the SAME local `actionId = 'egress-1'` (simulating a restart!) — one on gitcode, one on github
    stateStore.enqueueDraft({
      draftId: 'draft_restart_1_egress-1',
      repoKey: 'cann/ops-nn',
      actionId: 'egress-1',
      kind: 'post_comment',
      scenarioId: 'issue_missing_info',
      routedMaintainers: ['east_yang'],
      payload: { op: 'comment', targetNumber: 201, isPull: false, body: 'GitCode draft before restart', source: 'gitcode' },
      status: 'pending',
      createdAt: new Date().toISOString(),
    })
    stateStore.enqueueDraft({
      draftId: 'draft_restart_2_egress-1',
      repoKey: 'org/gh-repo',
      actionId: 'egress-1',
      kind: 'post_comment',
      scenarioId: 'issue_missing_info',
      routedMaintainers: ['east_yang'],
      payload: { op: 'comment', targetNumber: 202, isPull: false, body: 'GitHub draft after restart', source: 'github' },
      status: 'pending',
      createdAt: new Date().toISOString(),
    })

    const bridgeStub: SaPolicyEngineBridgeLike = {
      stateStore,
      service: { core: cordisSvc.core },
      getCompiled: () => cordisSvc.getCompiled('cann/ops-nn'),
      effectiveView: () => ({
        repoKey: 'cann/ops-nn',
        effectiveYaml: cordisSvc.effectiveWithProvenance('cann/ops-nn').effectiveYaml,
        repoPolicy: { found: false, branch: 'main', commitSha: 'panel:boot' },
      }),
      listDrafts: (status, limit) => stateStore.listDrafts({ status, limit }),
      resolveDraft: async (input) => {
        const rec = stateStore.listDrafts().find(d => d.draftId === input.draftId)
        if (!rec || rec.status !== 'pending') return { ok: false, error: 'not pending' }
        const targetForge = rec.payload.source === 'github' ? githubForge : gitcodeForge
        const body = input.editedBody ?? String(rec.payload.body ?? '')
        await targetForge.comment(Number(rec.payload.targetNumber), body, Boolean(rec.payload.isPull))
        const updated = stateStore.updateDraftStatus(input.draftId, input.decision, input.operatorLogin)
        return { ok: true, draft: updated }
      },
      startTakeover: (ticketId, operatorLogin) => {
        const now = new Date().toISOString()
        const rec = { ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'handed_over' as const, startedAt: now, updatedAt: now }
        stateStore.saveTakeoverSession(rec)
        return rec
      },
      resumeTakeover: (ticketId, operatorLogin) => {
        const now = new Date().toISOString()
        const rec = { ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'resumed' as const, startedAt: now, updatedAt: now }
        stateStore.saveTakeoverSession(rec)
        return rec
      },
      isTicketTakenOver: (ticketId) => stateStore.isTicketTakenOver(ticketId),
    }

    const host = createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => 'cann/ops-nn',
      policyEngine: bridgeStub,
      getForge: () => gitcodeForge,
    })
    const auth = new GitcodeIdentityResolver({ repository: 'cann/ops-nn', allowDemoPersonas: true })
    const svc = new CommunityMcpGatewayService({ host, auth })

    try {
      // Live L-Org reflected in `inspectPolicyHierarchy`
      const polView = await svc.inspectPolicyHierarchy('demo-pat-east_yang')
      assert.equal(polView.lOrgBaseline.defaultMaxPendingPerMaintainer, 9)

      // Both colliding `egress-1` drafts MUST appear under their unique `draftId`
      const inbox = await svc.getMaintainerInbox('demo-pat-east_yang')
      const draftIds = inbox.cards.filter(c => c.heldDraft).map(c => c.heldDraft!.actionId)
      assert.ok(draftIds.includes('draft_restart_1_egress-1'))
      assert.ok(draftIds.includes('draft_restart_2_egress-1'))

      // Approving the GitHub draft MUST post to `githubForge` (NOT `gitcodeForge`) and leave the GitCode draft pending!
      const ghApprove = await svc.reviewHeldDraft('demo-pat-east_yang', {
        actionId: 'draft_restart_2_egress-1',
        decision: 'approve',
        editedBody: '已核对 t = 16 场景，确认发布至 GitHub 原帖。',
      })
      assert.equal(ghApprove.ok, true)
      assert.equal(githubComments.length, 1)
      assert.equal(githubComments[0]?.number, 202)
      assert.match(githubComments[0]!.body, /dsh-superagent-confirm:draft_restart_2_egress-1/)
      assert.equal(gitcodeComments.length, 0)
      assert.equal(stateStore.listDrafts({ status: 'pending' }).length, 1)
      assert.equal(stateStore.listDrafts({ status: 'pending' })[0]?.draftId, 'draft_restart_1_egress-1')

      // Approving the remaining GitCode draft posts cleanly to `gitcodeForge`
      const gcApprove = await svc.reviewHeldDraft('demo-pat-east_yang', {
        actionId: 'draft_restart_1_egress-1',
        decision: 'approve',
      })
      assert.equal(gcApprove.ok, true)
      assert.equal(gitcodeComments.length, 1)
      assert.equal(gitcodeComments[0]?.number, 201)
      assert.equal(stateStore.listDrafts({ status: 'pending' }).length, 0)

      // C. Subdirectory committer receives `manage_labels_assignees` via Gate ① when `changedPaths` matches their owned directory
      const convHost = await createThursdayDemoHost()
      const convCompiled = compilePolicy({
        repoKey: 'atomgit:cann/ops-nn',
        targetBranch: 'master',
        baselineCommitSha: 'sha_conv',
        sourceMode: 'repo-strict',
        repoPolicy: { version: 1 },
        ownersFilesContent: {
          OWNERS: 'approvers:\n  - east_yang\n',
          'ops/conv/OWNERS': 'approvers:\n  - conv_owner\n',
        },
      })
      convHost.hub.applyProtectedBaselineUpdate(convCompiled, [])
      const convAuth = new GitcodeIdentityResolver({
        repository: 'cann/ops-nn',
        verifyPatWithApi: async (pat) => pat === 'pat-conv' ? { login: 'conv_owner', name: 'Conv Owner' } : { login: 'other', name: 'Other' },
      })
      const convSvc = new CommunityMcpGatewayService({
        host: {
          ...convHost,
          listIndexedItems: () => [{
            kind: 'issue',
            number: 909,
            title: 'Conv bug',
            body: 'detail',
            state: 'open' as const,
            author: 'ext_dev',
            labels: [],
            assignees: [],
            changedPaths: ['ops/conv/kernel.cpp'],
            stage: 'I1',
            updatedAt: new Date().toISOString(),
          }],
          getStaticMaintainerCards: async () => [{
            cardId: 'CARD-CONV-909',
            category: 'root_cause_dedup',
            priority: 'P1',
            stage: 'I1',
            title: 'Conv issue dedup',
            rawEventsCondensed: 2,
            savedDownstreamRuns: 1,
            savedNpuJobs: 0,
            summary: 'Conv directory issue',
            targetNumbers: [909],
            routedMaintainers: ['conv_owner'],
            pairedCoReviewers: [],
            authorityStatus: 'Hypothesis_Pending_Human_Decision',
            availableActions: ['keep_independent_decision'],
          }],
        },
        auth: convAuth,
      })
      const convDecision = await convSvc.confirmCardDecision('pat-conv', {
        cardId: 'CARD-CONV-909',
        action: 'keep_independent_decision',
      })
      assert.equal(convDecision.ok, true)
    } finally {
      cordisSvc.dispose()
    }
  })

  it('18. MCP protocol compliance: JSON-RPC -32602 on Zod invalid params, Streamable HTTP batch arrays, and fail-closed remote stdio token handling', async (t) => {
    // 1. Zod invalid tool params return standard JSON-RPC -32602 (`INVALID_PARAMS`) instead of -32603
    const badArgs = await httpCall('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 501,
        method: 'tools/call',
        params: { name: 'community_precheck_submission', arguments: { kind: 'bad_kind', title: 123 } },
      }),
    })
    assert.equal(badArgs.status, 200)
    const badJson = await badArgs.json() as any
    assert.equal(badJson.error.code, -32602)
    assert.equal(badJson.error.data.code, 'INVALID_PARAMS')

    // 2. Streamable HTTP `POST /mcp` supports JSON-RPC 2.0 batch arrays and rejects empty batch with -32600
    const batchRes = await httpCall('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-east_yang' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 601, method: 'ping', params: {} },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 602, method: 'tools/call', params: { name: 'community_whoami', arguments: {} } },
      ]),
    })
    assert.equal(batchRes.status, 200)
    const batchJson = await batchRes.json() as any
    assert.ok(Array.isArray(batchJson))
    assert.equal(batchJson.length, 2)
    assert.equal(batchJson[0].id, 601)
    assert.equal(batchJson[1].id, 602)
    assert.equal(batchJson[1].result.structuredContent.viewer.login, 'east_yang')

    const emptyBatch = await httpCall('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([]),
    })
    assert.equal(emptyBatch.status, 200)
    assert.equal((await emptyBatch.json() as any).error.code, -32600)

    await t.test('remote stdio authentication over loopback HTTP', { skip: useInProcessFallback ? 'Sandbox denies loopback listen (EPERM)' : false }, async () => {
    // 3. Remote `stdio -> HTTP` proxy without `GITCODE_PERSONAL_TOKEN` or `COMMUNITY_MCP_DEMO=1` does NOT send fake demo token
    const cliPath = fileURLToPath(new URL('../src/mcp/server-cli.ts', import.meta.url))
    const remoteNoToken = await new Promise<any>((resolveOut, rejectOut) => {
      const env: NodeJS.ProcessEnv = { ...process.env, COMMUNITY_MCP_HTTP_URL: `${baseUrl || 'http://127.0.0.1:1'}/mcp` }
      delete env.GITCODE_PERSONAL_TOKEN
      delete env.COMMUNITY_MCP_TOKEN
      delete env.COMMUNITY_MCP_DEMO
      const child = spawn(process.execPath, [cliPath], { env, stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      child.stdout.on('data', chunk => {
        stdout += chunk.toString('utf8')
        if (stdout.includes('\n')) {
          child.kill()
          resolveOut(JSON.parse(stdout.trim().split('\n')[0]!))
        }
      })
      child.on('error', rejectOut)
      setTimeout(() => { child.kill(); rejectOut(new Error(`timeout: ${stdout}`)) }, 4000)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 701, method: 'tools/list', params: {} }) + '\n')
    })
    assert.equal(remoteNoToken.error.code, -32001)
    assert.equal(remoteNoToken.error.data.code, 'MISSING_GITCODE_CREDENTIAL')
    })
  })

  it('T19: mountSaRuntimeMcpGateway.closeAsync() closes keep-alive sockets so immediate same-port rebind never hits EADDRINUSE', async (t) => {
    if (useInProcessFallback) { t.skip('Sandbox denies loopback listen (EPERM); requires socket-capable environment'); return }
    const { mountSaRuntimeMcpGateway } = await import('../src/bridges/sa-runtime-mount.ts')
    const { PolicyEngineCore, InMemoryPolicyStateStore } = await import('../../policy-engine/src/index.ts')
    const stateStore = new InMemoryPolicyStateStore()
    const core = new PolicyEngineCore({ defaultRepoKey: 'cann/ops-nn', stateStore })
    const policyEngine = {
      stateStore,
      service: { core },
      getCompiled: () => core.getCompiled('cann/ops-nn'),
      effectiveView: () => ({
        repoKey: 'cann/ops-nn',
        effectiveYaml: 'version: 2\n',
        repoPolicy: { found: false, branch: 'main', commitSha: 'none' },
      }),
      listDrafts: () => [],
      startTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId,
        repoKey: 'cann/ops-nn',
        operatorLogin,
        phase: 'handed_over' as const,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      resumeTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId,
        repoKey: 'cann/ops-nn',
        operatorLogin,
        phase: 'resumed' as const,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      isTicketTakenOver: () => false,
    }
    const fakeRuntime = {
      store: { tickets: { open: () => [], get: () => undefined }, triggers: { get: () => undefined } },
    }

    // 1. Mount first instance on ephemeral port 0
    const m1 = mountSaRuntimeMcpGateway({
      runtime: fakeRuntime as never,
      policyEngine,
      getForge: () => undefined,
      getRepository: () => 'cann/ops-nn',
      port: 0,
      bindHost: '127.0.0.1',
    })
    let m2: ReturnType<typeof mountSaRuntimeMcpGateway> | undefined
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        m1.server.once('listening', () => resolveReady())
        m1.server.once('error', rejectReady)
      })
      const addr = m1.server.address() as { port: number }
      const port = addr.port
      assert.ok(port > 0)

      // 2. Open an HTTP/1.1 keep-alive request against m1 so a live socket is held open
      const health1 = await fetch(`http://127.0.0.1:${port}/gateway/api/health`, { headers: { connection: 'keep-alive' } })
      assert.equal(health1.status, 200)
      await health1.text()

      // 3. Gracefully close m1 via closeAsync() -> MUST release port immediately
      await m1.closeAsync()

      // 4. Immediately mount m2 on the EXACT same port (simulating SA in-process `ctx.fiber.restart()`)
      const errors: Error[] = []
      m2 = mountSaRuntimeMcpGateway({
        runtime: fakeRuntime as never,
        policyEngine,
        getForge: () => undefined,
        getRepository: () => 'cann/ops-nn',
        port,
        bindHost: '127.0.0.1',
        onError: err => errors.push(err),
      })
      await new Promise<void>((resolveReady, rejectReady) => {
        m2!.server.once('listening', () => resolveReady())
        m2!.server.once('error', rejectReady)
      })
      assert.equal(errors.length, 0)
      const health2 = await fetch(`http://127.0.0.1:${port}/gateway/api/health`)
      assert.equal(health2.status, 200)
      const health2Json = await health2.json() as Record<string, unknown>
      assert.equal(health2Json.ok, true)
      assert.equal(health2Json.repository, 'cann/ops-nn')
      assert.equal(health2Json.demoPersonasEnabled, false)
      assert.equal(typeof health2Json.policySnapshotId, 'string')
      assert.equal(typeof health2Json.uptimeSec, 'number')
    } finally {
      await m1.closeAsync()
      if (m2) await m2.closeAsync()
    }
  })

  it('T20: PAT SHA-256 negative cache, GitHub dual-platform PAT auth, ci-doctor structured sharing, persisted receipts/generation, and multi-repo single-port routing', async (t) => {
    const { GitcodeIdentityResolver } = await import('../src/auth/gitcode-identity.ts')
    const { mountSaRuntimeMcpGateway } = await import('../src/bridges/sa-runtime-mount.ts')
    const { PolicyEngineCore, InMemoryPolicyStateStore } = await import('../../policy-engine/src/index.ts')

    // 1. Negative cache (SHA-256 only) + GitHub dual-platform PAT verification
    const state1 = new InMemoryPolicyStateStore()
    const core1 = new PolicyEngineCore({ defaultRepoKey: 'org/repo-a', stateStore: state1 })
    const compiled1 = core1.getCompiled('org/repo-a')
    let gitcodeCalls = 0
    let githubCalls = 0
    const resolver = new GitcodeIdentityResolver({
      repository: 'org/repo-a',
      allowGithubAuth: true,
      negativeCacheTtlMs: 5_000,
      verifyPatWithApi: async () => {
        gitcodeCalls += 1
        throw new (await import('../src/auth/gitcode-identity.ts')).GatewayAuthError(401, 'INVALID_GITCODE_PAT', 'bad gitcode pat')
      },
      verifyGithubPatWithApi: async (pat) => {
        githubCalls += 1
        if (pat === 'ghp_valid_github_user_token') return { login: 'gh-alice', name: 'Alice GH' }
        throw new (await import('../src/auth/gitcode-identity.ts')).GatewayAuthError(401, 'INVALID_GITHUB_PAT', 'bad github pat')
      },
    })
    // First invalid GitCode/GitHub PAT triggers upstream once; second identical probe hits SHA-256 negative cache (0 extra upstream calls!)
    await assert.rejects(() => resolver.resolveIdentity('bad-probe-token-123', compiled1), /bad/)
    const callsAfterFirst = gitcodeCalls + githubCalls
    await assert.rejects(() => resolver.resolveIdentity('bad-probe-token-123', compiled1), /bad/)
    assert.equal(gitcodeCalls + githubCalls, callsAfterFirst, 'second identical invalid PAT must hit SHA-256 negative cache')
    // Valid GitHub PAT authenticates via GitHub upstream seamlessly
    const ghIdentity = await resolver.resolveIdentity('ghp_valid_github_user_token', compiled1)
    assert.equal(ghIdentity.login, 'gh-alice')
    assert.equal(ghIdentity.role, 'contributor')

    // 2. Multi-repo single-port routing + ci-doctor structured sharing + persisted receipts/generation
    const state2 = new InMemoryPolicyStateStore()
    const core2 = new PolicyEngineCore({ defaultRepoKey: 'org/repo-b', stateStore: state2 })
    const savedReceipts: unknown[] = []
    let persistedGen = 1
    const makeBridge = (repoKey: string, core: InstanceType<typeof PolicyEngineCore>, store: InstanceType<typeof InMemoryPolicyStateStore>) => ({
      stateStore: store,
      service: { core },
      getCompiled: () => core.getCompiled(repoKey),
      effectiveView: () => ({
        repoKey,
        effectiveYaml: 'version: 2\n',
        repoPolicy: { found: false, branch: 'main', commitSha: 'none' },
      }),
      listDrafts: () => [],
      startTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId,
        repoKey,
        operatorLogin,
        phase: 'handed_over' as const,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      resumeTakeover: (ticketId: string, operatorLogin: string) => {
        persistedGen += 1
        return {
          ticketId,
          repoKey,
          operatorLogin,
          phase: 'resumed' as const,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }
      },
      isTicketTakenOver: () => false,
      getTakeoverGeneration: () => persistedGen,
      saveAuditReceipt: (r: unknown) => { savedReceipts.unshift(r) },
      listAuditReceipts: () => savedReceipts as never,
    })

    const rtA = { store: { tickets: { open: () => [], get: () => undefined }, triggers: { get: () => undefined } } }
    const rtB = { store: { tickets: { open: () => [], get: () => undefined }, triggers: { get: () => undefined } } }
    const targetB = {
      runtime: rtB as never,
      policyEngine: makeBridge('org/repo-b', core2, state2),
      getForge: () => undefined,
      getRepository: () => 'org/repo-b',
      listCorpusItems: () => [{
        kind: 'pr' as const,
        number: 55,
        title: 'Fix NPU memory align',
        body: 'details',
        state: 'open' as const,
        author: 'zhangyujia77',
        labels: [],
        assignees: [],
        changedPaths: ['src/mem.cc'],
        stage: 'P2' as const,
        updatedAt: new Date().toISOString(),
      }],
      getCiDiagnosis: (prNum: number) => prNum === 55
        ? {
            kind: 'flaky_infra',
            jobName: 'npu-build-910b',
            gateRuleId: 'env:disk_full',
            summary: 'CI runner disk full (safe redacted)',
            suggestedFix: 'Trigger rerun after infra runner cleanup',
          }
        : undefined,
    }
    const targetA = {
      runtime: rtA as never,
      policyEngine: makeBridge('org/repo-a', core1, state1),
      getForge: () => undefined,
      getRepository: () => 'org/repo-a',
    }
    const mounted = mountForTest(t, {
      ...targetA,
      allowDemoPersonas: true,
      resolveProjectTarget: (sel) => {
        if (sel === 'repo-a' || sel === 'org/repo-a') return targetA
        if (sel === 'repo-b' || sel === 'org/repo-b') return targetB
        return undefined
      },
      listProjectTargets: () => [
        { id: 'repo-a', repository: 'org/repo-a', platform: 'gitcode' },
        { id: 'repo-b', repository: 'org/repo-b', platform: 'gitcode' },
      ],
      port: 0,
      bindHost: '127.0.0.1',
    })
    try {
      await checkListener(t, mounted.server)

      // Peer multi-repo health without selector: NO default repository promoted, lists all peer repos equally
      const hPeer = await gatewayCall(mounted.server, `/gateway/api/health`).then(r => r.json()) as any
      assert.equal(hPeer.mode, 'multi-repo')
      assert.equal(hPeer.repository, undefined, 'multi-repo gateway MUST NOT promote any repo as implicit default')
      assert.equal(hPeer.repositories.length, 2)

      // Dedicated `/gateway/api/repos` lists all equal peer repositories
      const reposResp = await gatewayCall(mounted.server, `/gateway/api/repos`).then(r => r.json()) as any
      assert.equal(reposResp.mode, 'multi-repo')
      assert.equal(reposResp.repositories.length, 2)

      // Repo-scoped REST endpoint WITHOUT repo selector returns 400 REPO_SELECTOR_REQUIRED (never silently picks a default!)
      const whoNoRepo = await gatewayCall(mounted.server, `/gateway/api/whoami`, {
        headers: { authorization: 'Bearer demo-pat-zhangyujia77' },
      })
      assert.equal(whoNoRepo.status, 400)
      assert.equal((await whoNoRepo.json() as any).code, 'REPO_SELECTOR_REQUIRED')

      // Repo-scoped MCP tools/call WITHOUT repo selector returns -32602 REPO_SELECTOR_REQUIRED
      const mcpNoRepo = await gatewayCall(mounted.server, `/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-zhangyujia77' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 900, method: 'tools/call', params: { name: 'community_whoami', arguments: {} } }),
      }).then(r => r.json()) as any
      assert.equal(mcpNoRepo.error.code, -32602)
      assert.equal(mcpNoRepo.error.data.code, 'REPO_SELECTOR_REQUIRED')
      assert.equal(mcpNoRepo.error.data.availableRepositories.length, 2)

      // Unknown JSON-RPC methods must not be reported as a missing repository selector
      const unknownMethod = await gatewayCall(mounted.server, `/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-zhangyujia77' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 9000, method: 'foo/bar', params: {} }),
      }).then(r => r.json()) as any
      assert.equal(unknownMethod.error.data.code, 'MCP_METHOD_NOT_FOUND')

      // `community_list_repositories` & `tools/list` work WITHOUT repo selector in multi-repo mode
      const listToolsNoRepo = await gatewayCall(mounted.server, `/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-zhangyujia77' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 9001, method: 'tools/list', params: {} }),
      }).then(r => r.json()) as any
      assert.ok(listToolsNoRepo.result.tools.some((t: any) => t.name === 'community_list_repositories'))
      const whoamiTool = listToolsNoRepo.result.tools.find((t: any) => t.name === 'community_whoami')
      assert.ok(whoamiTool.inputSchema.properties.repo, 'multi-repo tools/list exposes the repo argument')
      assert.deepEqual(whoamiTool.inputSchema.anyOf, [{ required: ['repo'] }, { required: ['repository'] }], 'a repository selector is required when no X-Community-Repo header selects a repository')

      const listReposRpc = await gatewayCall(mounted.server, `/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-zhangyujia77' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 9002, method: 'tools/call', params: { name: 'community_list_repositories', arguments: {} } }),
      }).then(r => r.json()) as any
      assert.equal(listReposRpc.result.structuredContent.repositories.length, 2)

      // Inline `arguments.repo` routes cleanly without requiring X-Community-Repo header!
      const inlineRepoCall = await gatewayCall(mounted.server, `/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-zhangyujia77' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 9003,
          method: 'tools/call',
          params: { name: 'community_whoami', arguments: { repo: 'org/repo-b' } },
        }),
      }).then(r => r.json()) as any
      assert.equal(inlineRepoCall.result.structuredContent.viewer.repository, 'org/repo-b')

      // Routed health via `X-Community-Repo: org/repo-b` hits repo-b on the SAME port!
      const hB = await gatewayCall(mounted.server, `/gateway/api/health`, {
        headers: { 'x-community-repo': 'org/repo-b' },
      }).then(r => r.json()) as any
      assert.equal(hB.repository, 'org/repo-b')

      // Unknown repo returns clean 404 UNKNOWN_COMMUNITY_REPO
      const hUnknown = await gatewayCall(mounted.server, `/gateway/api/health?repo=no-such-repo`)
      assert.equal(hUnknown.status, 404)
      assert.equal((await hUnknown.json() as any).code, 'UNKNOWN_COMMUNITY_REPO')

      // Structured SA ci-doctor diagnosis is surfaced over MCP on repo-b!
      const ciRes = await gatewayCall(mounted.server, `/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer demo-pat-zhangyujia77',
          'x-community-repo': 'repo-b',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 901,
          method: 'tools/call',
          params: { name: 'community_diagnose_my_pr_ci', arguments: { prNumber: 55 } },
        }),
      }).then(r => r.json()) as any
      const diag = ciRes.result.structuredContent.ciDiagnosis
      assert.equal(diag.category, 'flaky_infra')
      assert.equal(diag.gateRuleId, 'env:disk_full')
      assert.equal(diag.jobName, 'npu-build-910b')
      assert.ok(diag.suggestedFix.includes('infra runner cleanup'))

      // Persisted takeover generation increments cleanly via bridge
      const resumed = mounted.host.hub.writeLeases.resumeFromHandover({
        ticketId: 'TKT-GEN-1',
        operatorLogin: 'east_yang',
        operatorIsAuthorizedMaintainer: true,
      })
      assert.equal(resumed.generation, 2)
      mounted.host.recordAuditReceipt({
        receiptId: 'RCPT-901',
        actionKind: 'preempt_takeover',
        actorLogin: 'east_yang',
        createdAt: new Date().toISOString(),
        summary: 'Resumed TKT-GEN-1',
      } as never)
      assert.equal(mounted.host.listAuditReceipts().length, 1)
    } finally {
      await mounted.closeAsync()
    }
  })

  it('T21: SA-MCP alignment — generic repo precheck without false CANN blocks, live SA prCheck DCO/maxFiles/conflict alignment, corpus-synthesized guard/dedup/competing-PR inbox cards, and dual-host source routing', async (t) => {
    const { mountSaRuntimeMcpGateway } = await import('../src/bridges/sa-runtime-mount.ts')
    const { PolicyEngineCore, InMemoryPolicyStateStore } = await import('../../policy-engine/src/index.ts')

    const state = new InMemoryPolicyStateStore()
    const core = new PolicyEngineCore({
      defaultRepoKey: 'acme/web-app',
      initialPanelOverlay: {
        version: 2,
        service: { rbac: { maintainers: ['east_yang'] } },
      },
      stateStore: state,
    })
    const bridge = {
      stateStore: state,
      service: { core },
      getCompiled: () => core.getCompiled('acme/web-app'),
      effectiveView: () => ({
        repoKey: 'acme/web-app',
        effectiveYaml: 'version: 2\n',
        repoPolicy: { found: false, branch: 'main', commitSha: 'none' },
      }),
      listDrafts: () => [],
      startTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId, repoKey: 'acme/web-app', operatorLogin, phase: 'handed_over' as const,
        startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      }),
      resumeTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId, repoKey: 'acme/web-app', operatorLogin, phase: 'resumed' as const,
        startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      }),
      isTicketTakenOver: () => false,
    }
    const rt = { store: { tickets: { open: () => [], get: () => undefined }, triggers: { get: () => undefined } } }
    const corpusItems = [
      {
        kind: 'issue' as const, number: 11, title: 'Spam flood post', body: 'spam', state: 'open' as const,
        author: 'bot1', labels: ['needs-human-review'], assignees: [], changedPaths: [], stage: 'I0' as const,
        updatedAt: new Date().toISOString(),
      },
      {
        kind: 'issue' as const, number: 12, title: 'Duplicate login crash', body: 'dup', state: 'open' as const,
        author: 'dev2', labels: ['duplicate'], assignees: [], changedPaths: [], stage: 'I1' as const,
        updatedAt: new Date().toISOString(),
      },
      {
        kind: 'pr' as const, number: 21, title: 'Refactor auth middleware A', body: 'fix', state: 'open' as const,
        author: 'dev3', labels: [], assignees: [], changedPaths: ['src/auth.ts', 'src/session.ts'], stage: 'P2' as const,
        updatedAt: new Date().toISOString(),
      },
      {
        kind: 'pr' as const, number: 22, title: 'Refactor auth middleware B', body: 'fix', state: 'open' as const,
        author: 'dev4', labels: [], assignees: [], changedPaths: ['src/auth.ts'], stage: 'P2' as const,
        updatedAt: new Date().toISOString(),
      },
    ]

    const mounted = mountForTest(t, {
      runtime: rt as never,
      policyEngine: bridge,
      getForge: () => undefined,
      getRepository: () => 'acme/web-app',
      getPrimarySource: () => 'github',
      allowDemoPersonas: true,
      listCorpusItems: () => corpusItems,
      getPrecheckRules: () => ({
        requireLinkedIssue: true,
        minDescriptionChars: 30,
        blockSecretsAndSensitiveFiles: true,
        conflictWarningEnabled: true,
        requireDco: true,
        maxChangedFiles: 2,
      }),
      resolveProjectTarget: (sel) => sel === 'acme/web-app-gitcode'
        ? {
            runtime: rt as never,
            policyEngine: bridge,
            getForge: () => undefined,
            getRepository: () => 'acme/web-app-gitcode',
            getPrimarySource: () => 'gitcode',
          }
        : undefined,
      port: 0,
      bindHost: '127.0.0.1',
    })
    try {
      await checkListener(t, mounted.server)

      // 1. Generic non-CANN repo: normal Bug Issue MUST NOT be blocked for missing CANN/Ascend env!
      const issuePrecheck = await mounted.service.precheckSubmission('demo-pat-zhangyujia77', {
        kind: 'issue',
        title: 'Login redirect fails on Firefox',
        body: 'Steps to reproduce: open login page on Firefox 130, submit valid credentials, expected dashboard redirect but got 404.',
      })
      assert.equal(issuePrecheck.readyToSubmit, true)
      assert.equal(issuePrecheck.findings.some(f => f.code === 'ISSUE_MISSING_ENV_VERSION'), false)

      // 2. Live SA prCheck rules: missing DCO, missing linked issue, >maxChangedFiles, and concurrent PR file conflict!
      const prPrecheck = await mounted.service.precheckSubmission('demo-pat-zhangyujia77', {
        kind: 'pr',
        title: 'Update auth flow handling',
        body: 'This PR updates auth flow handling and improves session cleanup logic thoroughly.',
        changedPaths: ['src/auth.ts', 'src/login.ts', 'src/logout.ts'],
      })
      assert.equal(prPrecheck.readyToSubmit, false)
      const codes = prPrecheck.findings.map(f => f.code)
      assert.ok(codes.includes('PR_MISSING_LINKED_ISSUE'))
      assert.ok(codes.includes('PR_MISSING_DCO'))
      assert.ok(codes.includes('PR_TOO_MANY_FILES'))
      assert.ok(codes.includes('PR_CONCURRENT_FILE_CONFLICT'))

      // 3. Real SA corpus synthesizes guard, dedup, and competing-PR cards in maintainer inbox!
      const inbox = await mounted.service.getMaintainerInbox('demo-pat-east_yang')
      const cardIds = inbox.cards.map(c => c.cardId)
      assert.ok(cardIds.includes('CARD-GUARD-11'), `expected CARD-GUARD-11 in ${cardIds.join(',')}`)
      assert.ok(cardIds.includes('CARD-DEDUP-12'), `expected CARD-DEDUP-12 in ${cardIds.join(',')}`)
      assert.ok(cardIds.includes('CARD-COMPETING-PR-21'), `expected CARD-COMPETING-PR-21 in ${cardIds.join(',')}`)

      // 4. Dual-host switching on the SAME runtime switches repository cleanly!
      const hGh = await gatewayCall(mounted.server, `/gateway/api/health`).then(r => r.json()) as any
      assert.equal(hGh.repository, 'acme/web-app')
      const hGc = await gatewayCall(mounted.server, `/gateway/api/health`, {
        headers: { 'x-community-repo': 'acme/web-app-gitcode' },
      }).then(r => r.json()) as any
      assert.equal(hGc.repository, 'acme/web-app-gitcode')
    } finally {
      await mounted.closeAsync()
    }
  })

  it('T22: hides SA internal worker Ticket IDs completely from developers & maintainers and operates purely on community Issues/PRs', async (t) => {
    const { mountSaRuntimeMcpGateway } = await import('../src/bridges/sa-runtime-mount.ts')
    const { PolicyEngineCore, InMemoryPolicyStateStore } = await import('../../policy-engine/src/index.ts')

    const UNBOUND_SA_HEX = '6346f9ff37350883072debea820c4bcc'
    const BOUND_SA_HEX = '99887766554433221100aabbccddeeff'
    const activeTakeoverSet = new Set<string>()
    const startedIds: string[] = []
    const resumedIds: string[] = []
    const state = new InMemoryPolicyStateStore()
    const core = new PolicyEngineCore({
      defaultRepoKey: 'sunmao666/ops-math',
      initialPanelOverlay: {
        version: 2,
        service: { rbac: { maintainers: ['east_yang'] } },
      },
      stateStore: state,
    })
    const bridge = {
      stateStore: state,
      service: { core },
      getCompiled: () => core.getCompiled('sunmao666/ops-math'),
      effectiveView: () => ({
        repoKey: 'sunmao666/ops-math',
        effectiveYaml: 'version: 2\n',
        repoPolicy: { found: false, branch: 'master', commitSha: 'none' },
      }),
      listDrafts: () => [],
      startTakeover: (ticketId: string, operatorLogin: string) => {
        startedIds.push(ticketId)
        activeTakeoverSet.add(ticketId)
        const now = new Date().toISOString()
        const rec = { ticketId, repoKey: 'sunmao666/ops-math', operatorLogin, phase: 'handed_over' as const, startedAt: now, updatedAt: now }
        state.saveTakeoverSession(rec)
        return rec
      },
      resumeTakeover: (ticketId: string, operatorLogin: string) => {
        resumedIds.push(ticketId)
        activeTakeoverSet.delete(ticketId)
        const now = new Date().toISOString()
        const rec = { ticketId, repoKey: 'sunmao666/ops-math', operatorLogin, phase: 'resumed' as const, startedAt: now, updatedAt: now }
        state.saveTakeoverSession(rec)
        return rec
      },
      isTicketTakenOver: (ticketId: string) => state.isTicketTakenOver(ticketId),
      listActiveTakeoverTicketIds: () => [...activeTakeoverSet],
    }

    const rt = {
      store: {
        tickets: {
          open: () => [
            {
              id: UNBOUND_SA_HEX,
              title: 'Internal cron worker job without community target',
              channels: [{ source: 'feishu', thread: 'chat:internal', address: {} }],
              follows: [],
            },
            {
              id: BOUND_SA_HEX,
              title: 'Worker tracking Issue #10 matmul NaN',
              stage: 'I2',
              channels: [{ source: 'gitcode', thread: 'gitcode:issue:10', address: { number: '10', pr: '0' } }],
              follows: [{ thread: 'gitcode:issue:10', own: true }],
            },
          ],
          get: () => undefined,
        },
        triggers: { get: () => undefined },
      },
    }

    const corpusItems = [
      {
        kind: 'issue' as const, number: 10, title: 'MatMul fp16 NaN on Ascend 910B', body: 'Repro shape=[17, 63] fp16 NaN', state: 'open' as const,
        author: 'zhangyujia77', labels: ['bug'], assignees: ['east_yang'], changedPaths: [], stage: 'I2' as const,
        goalTicketId: BOUND_SA_HEX, updatedAt: new Date().toISOString(),
      },
      {
        kind: 'issue' as const, number: 12, title: 'Duplicate MatMul fp16 issue', body: 'Duplicate', state: 'open' as const,
        author: 'dev2', labels: ['duplicate'], assignees: [], changedPaths: [], stage: 'I1' as const,
        updatedAt: new Date().toISOString(),
      },
      {
        kind: 'pr' as const, number: 25, title: 'fix(matmul): guard fp16 tail block', body: 'Fixes #10', state: 'open' as const,
        author: 'zhangyujia77', labels: [], assignees: [], changedPaths: ['ops/matmul.cc'], stage: 'P2' as const,
        updatedAt: new Date().toISOString(),
      },
    ]

    const mounted = mountForTest(t, {
      runtime: rt as never,
      policyEngine: bridge,
      getForge: () => undefined,
      getRepository: () => 'sunmao666/ops-math',
      allowDemoPersonas: true,
      listCorpusItems: () => corpusItems,
      port: 0,
      bindHost: '127.0.0.1',
    })

    try {
      await checkListener(t, mounted.server)

      // 1. `/gateway/api/health` exposes community openIssues/openPulls and ZERO SA `openGoalTickets`
      const health = await gatewayCall(mounted.server, `/gateway/api/health`).then(r => r.json()) as any
      assert.equal(health.openIssues, 2)
      assert.equal(health.openPulls, 1)
      assert.equal('openGoalTickets' in health, false)

      // 2. Maintainer inbox hides unbound SA ticket AND exposes bound Issue #10 purely as community Issue #10 (`issue#10`)
      const inboxBefore = await mounted.service.getMaintainerInbox('demo-pat-east_yang')
      const inboxBeforeJson = JSON.stringify(inboxBefore)
      assert.equal(inboxBeforeJson.includes(UNBOUND_SA_HEX), false, 'unbound SA hex ticket leaked!')
      assert.equal(inboxBeforeJson.includes(BOUND_SA_HEX), false, 'bound SA hex ticket leaked!')
      assert.equal(inboxBeforeJson.includes('CARD-TICKET-'), false, 'CARD-TICKET- prefix leaked!')
      const issue10Card = inboxBefore.cards.find(c => c.cardId === 'CARD-ISSUE-10')
      assert.ok(issue10Card, 'expected community CARD-ISSUE-10')
      assert.equal(issue10Card!.goalTicketId, 'issue#10')

      // 3. Contributor work status & precheck collision redirection also expose ZERO SA hex ticket IDs
      const myStatus = await mounted.service.getMyWorkStatus('demo-pat-zhangyujia77')
      const statusJson = JSON.stringify(myStatus)
      assert.equal(statusJson.includes(UNBOUND_SA_HEX), false)
      assert.equal(statusJson.includes(BOUND_SA_HEX), false)

      const precheck = await mounted.service.precheckSubmission('demo-pat-zhangyujia77', {
        kind: 'issue',
        title: 'MatMul fp16 NaN on Ascend 910B repro',
        body: 'CANN 8.0 Ascend 910B shape=[17, 63] fp16 outputs NaN, expected finite result.',
      })
      const precheckJson = JSON.stringify(precheck)
      assert.equal(precheckJson.includes(UNBOUND_SA_HEX), false)
      assert.equal(precheckJson.includes(BOUND_SA_HEX), false)

      // 4. MCP `community_preempt_takeover` with community `{ targetKind: 'issue', targetNumber: 10 }` silently freezes
      //    BOTH `community:issue:10` AND bound internal SA ticket `BOUND_SA_HEX`, while returning ONLY public `Issue #10` / `issue#10`!
      const rpcTakeover = await gatewayCall(mounted.server, `/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer demo-pat-east_yang',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 91,
          method: 'tools/call',
          params: {
            name: 'community_preempt_takeover',
            arguments: { targetKind: 'issue', targetNumber: 10, mode: 'initiate', reason: 'Maintainer taking over Issue #10' },
          },
        }),
      }).then(r => r.json()) as any
      assert.equal(rpcTakeover.error, undefined)
      const takeoverOut = rpcTakeover.result.structuredContent
      assert.equal(takeoverOut.targetRef, 'Issue #10')
      assert.equal(takeoverOut.ticketId, 'issue#10')
      assert.equal(JSON.stringify(takeoverOut).includes(BOUND_SA_HEX), false)
      assert.ok(startedIds.includes('community:issue:10'))
      assert.ok(startedIds.includes(BOUND_SA_HEX))

      const inboxFrozen = await mounted.service.getMaintainerInbox('demo-pat-east_yang')
      assert.ok(inboxFrozen.activeTakeovers.some(t => t.ticketId === 'issue#10'))
      assert.equal(JSON.stringify(inboxFrozen).includes(BOUND_SA_HEX), false)
      assert.equal(inboxFrozen.cards.find(c => c.cardId === 'CARD-ISSUE-10')?.authorityStatus, 'Taken_Over_By_Human')

      // 5. Resume via `{ targetRef: 'issue#10', mode: 'resume' }` restores BOTH `community:issue:10` AND bound SA ticket cleanly!
      const rpcResume = await gatewayCall(mounted.server, `/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer demo-pat-east_yang',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 92,
          method: 'tools/call',
          params: {
            name: 'community_preempt_takeover',
            arguments: { targetRef: 'issue#10', mode: 'resume' },
          },
        }),
      }).then(r => r.json()) as any
      assert.equal(rpcResume.error, undefined)
      assert.ok(resumedIds.includes('community:issue:10'))
      assert.ok(resumedIds.includes(BOUND_SA_HEX))
      const inboxResumed = await mounted.service.getMaintainerInbox('demo-pat-east_yang')
      assert.equal(inboxResumed.activeTakeovers.length, 0)
    } finally {
      await mounted.closeAsync()
    }
  })

  it('T23: dual-host SA runtime scopes drafts & tickets strictly per platform (gitcode vs github) and falls back empty maintainers[] to admins', async () => {
    const { createSaPolicyEngineBridgeGatewayHost } = await import('../src/bridges/sa-runtime-mount.ts')
    const { PolicyEngineCore, InMemoryPolicyStateStore } = await import('../../policy-engine/src/index.ts')

    const stateStore = new InMemoryPolicyStateStore()
    const core = new PolicyEngineCore({ defaultRepoKey: 'SunMao666/dsh-superagent-prototype', stateStore })
    const baseCompiled = core.getCompiled('SunMao666/dsh-superagent-prototype')
    const compiledWithEmptyMaintainers = {
      ...baseCompiled,
      admission: {
        ...baseCompiled.admission,
        ownersMap: new Map<string, readonly string[]>(),
        sigRoster: undefined,
      },
      service: {
        ...baseCompiled.service,
        rbac: {
          ...baseCompiled.service?.rbac,
          maintainers: [],
          admins: ['guoqiangqi', 'stephen3zero'],
        },
      },
    }

    const sharedDrafts = [
      {
        draftId: 'draft_gitcode_25',
        repoKey: 'sunmao666/dsh-deepseek-prototype',
        actionId: 'egress-1',
        kind: 'post_comment' as const,
        scenarioId: 'issue_missing_info' as const,
        routedMaintainers: ['guoqiangqi'],
        payload: { op: 'comment', number: 25, targetNumber: 25, isPull: false, source: 'gitcode', body: 'GitCode #25 check' },
        status: 'pending' as const,
        createdAt: new Date().toISOString(),
      },
      {
        draftId: 'draft_github_99',
        repoKey: 'SunMao666/dsh-superagent-prototype',
        actionId: 'egress-2',
        kind: 'post_comment' as const,
        scenarioId: 'issue_missing_info' as const,
        routedMaintainers: ['guoqiangqi'],
        payload: { op: 'comment', number: 99, targetNumber: 99, isPull: false, source: 'github', body: 'GitHub #99 check' },
        status: 'pending' as const,
        createdAt: new Date().toISOString(),
      },
    ]
    const sharedTickets = [
      {
        id: 'tkt-gc-25',
        title: 'code #25: GitCode issue',
        channels: [{ source: 'gitcode', thread: 'gitcode:issue:25', address: { number: '25', pr: '0' } }],
        assignments: [{ id: 'a1' }],
      },
      {
        id: 'tkt-gh-99',
        title: 'code #99: GitHub issue',
        channels: [{ source: 'github', thread: 'github:issue:99', address: { number: '99', pr: '0' } }],
        assignments: [{ id: 'a2' }],
      },
    ]
    const bridge = {
      stateStore,
      service: { core },
      getCompiled: () => compiledWithEmptyMaintainers as never,
      effectiveView: () => ({
        repoKey: 'sunmao666/dsh-deepseek-prototype',
        effectiveYaml: 'version: 2\n',
        repoPolicy: { found: false, branch: 'main', commitSha: 'none' },
      }),
      listDrafts: (status?: string) => status === 'pending' ? sharedDrafts : sharedDrafts,
      startTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId,
        repoKey: 'sunmao666/dsh-deepseek-prototype',
        operatorLogin,
        phase: 'handed_over' as const,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      resumeTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId,
        repoKey: 'sunmao666/dsh-deepseek-prototype',
        operatorLogin,
        phase: 'resumed' as const,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      isTicketTakenOver: () => false,
    }
    const fakeRuntime = { store: { tickets: { open: () => sharedTickets } } }

    const gitcodeHost = createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => 'sunmao666/dsh-deepseek-prototype',
      getPrimarySource: () => 'gitcode',
      policyEngine: bridge,
      getForge: () => undefined,
      runtime: fakeRuntime as never,
      listCorpusItems: () => [],
    })
    const githubHost = createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => 'SunMao666/dsh-superagent-prototype',
      getPrimarySource: () => 'github',
      policyEngine: bridge,
      getForge: () => undefined,
      runtime: fakeRuntime as never,
      listCorpusItems: () => [],
    })

    // GitCode host sees ONLY GitCode draft (#25) and ONLY GitCode ticket (CARD-ISSUE-25), with admins fallback populated!
    assert.deepEqual(gitcodeHost.gatedForge.draftQueue.map(d => d.targetNumber), [25])
    const gcCards = await gitcodeHost.getStaticMaintainerCards()
    assert.deepEqual(gcCards.map(c => c.cardId), ['CARD-ISSUE-25'])
    assert.deepEqual(gcCards[0]!.routedMaintainers, ['guoqiangqi', 'stephen3zero'])

    // GitHub host sees ONLY GitHub draft (#99) and ONLY GitHub ticket (CARD-ISSUE-99)!
    assert.deepEqual(githubHost.gatedForge.draftQueue.map(d => d.targetNumber), [99])
    const ghCards = await githubHost.getStaticMaintainerCards()
    assert.deepEqual(ghCards.map(c => c.cardId), ['CARD-ISSUE-99'])
  })

  it('an already-assigned open PR is not kept as a reviewer-selection decision', async () => {
    const { createSaPolicyEngineBridgeGatewayHost } = await import('../src/bridges/sa-runtime-mount.ts')
    const { PolicyEngineCore, InMemoryPolicyStateStore } = await import('../../policy-engine/src/index.ts')
    const stateStore = new InMemoryPolicyStateStore()
    const core = new PolicyEngineCore({ defaultRepoKey: 'sunmao666/ops-math', stateStore })
    const bridge = {
      stateStore,
      service: { core },
      getCompiled: () => core.getCompiled('sunmao666/ops-math'),
      effectiveView: () => ({
        repoKey: 'sunmao666/ops-math',
        effectiveYaml: 'version: 2\n',
        repoPolicy: { found: false, branch: 'main', commitSha: 'none' },
      }),
      listDrafts: () => [],
      startTakeover: () => ({}) as never,
      resumeTakeover: () => ({}) as never,
      isTicketTakenOver: () => false,
    }
    const ticket = {
      id: 'code-pr-1',
      title: 'code #6 docs',
      assignments: [{ id: 'a1', state: 'running' }],
      channels: [{ source: 'gitcode', thread: 'gitcode:issue:6', address: { number: '6', pr: '0' } }],
      follows: [{ thread: 'gitcode:pull:1', own: true }],
    }
    const pull = (assignees: readonly string[]) => ({
      kind: 'pr' as const,
      number: 1,
      title: '[Docs] 补充 --pkg-type 参数说明并同步 --help 文案',
      body: '',
      state: 'open' as const,
      author: 'sunmao666',
      labels: [] as string[],
      assignees,
      changedPaths: ['docs/zh/install/build.md'],
      stage: 'P6' as const,
      updatedAt: '2026-12-15T02:19:50.108Z',
    })
    const hostFor = (assignees: readonly string[]) => createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => 'sunmao666/ops-math',
      getPrimarySource: () => 'gitcode' as const,
      policyEngine: bridge,
      getForge: () => undefined,
      runtime: { store: { tickets: { open: () => [ticket] } } } as never,
      listCorpusItems: () => [pull(assignees)],
    })
    const assigned = await hostFor(['stephen3zero-maintainer']).getStaticMaintainerCards()
    assert.equal(assigned.find(card => card.cardId === 'CARD-PR-1'), undefined)
    const pending = await hostFor([]).getStaticMaintainerCards()
    const card = pending.find(item => item.cardId === 'CARD-PR-1')
    assert.ok(card)
    assert.ok(card!.availableActions.includes('confirm_pr_selection'))
  })

  it('T24: getContributorStatuses refreshes live labels & extracts redacted remediation guidance even when local corpus cache is stale', async () => {
    const { createSaPolicyEngineBridgeGatewayHost } = await import('../src/bridges/sa-runtime-mount.ts')
    const { PolicyEngineCore, InMemoryPolicyStateStore } = await import('../../policy-engine/src/index.ts')

    const stateStore = new InMemoryPolicyStateStore()
    const core = new PolicyEngineCore({ defaultRepoKey: 'sunmao666/dsh-deepseek-prototype', stateStore })
    const bridge = {
      stateStore,
      service: { core },
      getCompiled: () => core.getCompiled('sunmao666/dsh-deepseek-prototype'),
      effectiveView: () => ({
        repoKey: 'sunmao666/dsh-deepseek-prototype',
        effectiveYaml: 'version: 2\n',
        repoPolicy: { found: false, branch: 'main', commitSha: 'none' },
      }),
      listDrafts: () => [],
      startTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId,
        repoKey: 'sunmao666/dsh-deepseek-prototype',
        operatorLogin,
        phase: 'handed_over' as const,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      resumeTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId,
        repoKey: 'sunmao666/dsh-deepseek-prototype',
        operatorLogin,
        phase: 'resumed' as const,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      isTicketTakenOver: () => false,
    }

    const fakeForge = {
      source: 'gitcode',
      hostLabel: 'GitCode',
      repository: 'sunmao666/dsh-deepseek-prototype',
      login: 'sunmao666',
      load: async (num: number) => ({
        number: num,
        title: '[DualRole-Test] matmul',
        body: 'short body',
        state: 'open',
        user: { login: 'stephen3zero' },
        labels: [{ name: 'issue-check-failed' }],
      }),
      comments: async () => ([
        {
          id: 'c-26',
          actor: 'sunmao666',
          text: 'This is by an automated agent, not a human.\n\n### 提交内容检查：未通过\n\n- **结论说明**：当前提交未匹配仓库规定的 Issue 模板。\n<details><summary>模板</summary>long template</details>\n**下一步建议**：请直接编辑当前 Issue 标题或正文补充上述缺失内容。\n<!-- dsh-superagent-issue-check -->',
        },
      ]),
      changedPaths: async () => [],
      maintainers: async () => '',
      comment: async () => {},
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      readFile: async () => undefined,
      listDirectory: async () => [],
      listRecent: async () => [],
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => {},
      prepareReviewWorktree: async () => ({ path: '/tmp', head: 'HEAD' }),
    }

    const host = createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => 'sunmao666/dsh-deepseek-prototype',
      getPrimarySource: () => 'gitcode',
      policyEngine: bridge,
      getForge: () => fakeForge as never,
      // Stale local corpus row STILL has empty `labels: []` and stage `I1`!
      listCorpusItems: () => [{
        kind: 'issue',
        number: 26,
        title: '[DualRole-Test] matmul',
        body: 'short body',
        state: 'open',
        author: 'stephen3zero',
        labels: [],
        assignees: [],
        changedPaths: [],
        stage: 'I1',
        updatedAt: new Date().toISOString(),
      }],
    })

    const statuses = await host.getContributorStatuses('stephen3zero')
    assert.equal(statuses.length, 1)
    assert.equal(statuses[0]!.stage, 'I0')
    assert.match(statuses[0]!.statusSummary, /未通过|待整改/)
    assert.match(statuses[0]!.waitingReason, /issue-check-failed/)
    assert.match(statuses[0]!.waitingReason, /未匹配仓库规定的 Issue 模板/)
    assert.match(statuses[0]!.nextContributorAction, /编辑标题与正文补齐/)
  })

  it('T25: renderConfirmedPublicComment preserves whitelisted SA plugin markers for in-place updates while stripping untrusted HTML comments and deduplicating plain agent disclosure', async () => {
    const { renderConfirmedPublicComment } = await import('../src/gateway/desensitize.ts')

    const originalSaBody = [
      'This is by an automated agent, not a human.',
      '',
      '### 提交内容检查：未通过',
      '请补充必填模板字段。',
      '',
      '<!-- dsh-superagent-issue-check -->',
    ].join('\n')

    const rendered = renderConfirmedPublicComment({
      markerId: 'egress-2',
      rawBody: `${originalSaBody}\n<!-- untrusted-injection -->`,
      footerLine: '_经维护者 @stephen3zero-maintainer 原位审阅确认发布_',
      preserveSaMarkersFrom: originalSaBody,
    })
    assert.equal(rendered.ok, true)
    if (!rendered.ok) return
    assert.ok(rendered.renderedBody.includes('<!-- dsh-superagent-confirm:egress-2 -->'))
    assert.ok(rendered.renderedBody.includes('<!-- dsh-superagent-issue-check -->'), 'whitelisted SA plugin marker must survive approval so SA can update comment in place on re-check')
    assert.equal(rendered.renderedBody.includes('<!-- untrusted-injection -->'), false, 'arbitrary HTML comments must still be stripped')
    const disclosureMatches = rendered.renderedBody.match(/This is by an automated agent, not a human\./gi) ?? []
    assert.equal(disclosureMatches.length, 1, 'agent disclosure line must appear exactly once')
  })

  it('T26: OutboundGovernanceReceipt records repository identity for multi-repo audit disambiguation', async () => {
    const demoHost = await createThursdayDemoHost()
    const auth = new GitcodeIdentityResolver({
      repository: demoHost.repository,
      allowDemoPersonas: true,
      now: () => '2026-12-09T11:30:00Z',
    })
    const svc = new CommunityMcpGatewayService({ host: demoHost, auth })
    const draft = demoHost.gatedForge.draftQueue[0]!
    assert.ok(draft)
    const reviewed = await svc.reviewHeldDraft('demo-pat-east_yang', {
      actionId: draft.actionId,
      decision: 'approve',
    })
    assert.equal(reviewed.receipt.repository, demoHost.repository)
    assert.equal(reviewed.receipt.platform, demoHost.platform)
    assert.equal(reviewed.receipt.targetNumber, draft.targetNumber)
    assert.equal(reviewed.receipt.targetKind, draft.isPull ? 'pr' : 'issue')
    assert.ok(reviewed.receipt.stepLabel && !reviewed.receipt.stepLabel.includes('治理评审'), 'receipt must retain the concrete step before the draft leaves the queue')
    const feed = await svc.getRoleNotifications('demo-pat-east_yang')
    assert.ok(feed.items.some(n => n.category === 'governance_decision_sync' && n.title.includes(reviewed.receipt.stepLabel!)))
    const inbox = await svc.getMaintainerInbox('demo-pat-east_yang')
    assert.ok(inbox.recentAuditReceipts.some(r => r.receiptId === reviewed.receipt.receiptId && r.repository === demoHost.repository))
  })

  it('T27: confirm_dedup_decision uses concise heading and omits empty related-issues field for single-issue cards', async () => {
    const demoHost = await createThursdayDemoHost()
    const baseCards = await demoHost.getStaticMaintainerCards()
    const singleIssueCard = {
      ...baseCards.find(c => c.category === 'root_cause_dedup')!,
      cardId: 'CARD-ISSUE-26',
      goalTicketId: 'issue#26',
      targetNumbers: [26],
    }
    const hostWithSingle = {
      ...demoHost,
      getStaticMaintainerCards: async () => [...(await demoHost.getStaticMaintainerCards()), singleIssueCard],
    }
    const svc = new CommunityMcpGatewayService({
      host: hostWithSingle,
      auth: new GitcodeIdentityResolver({ repository: demoHost.repository, allowDemoPersonas: true, now: () => '2026-12-09T11:30:00Z' }),
    })
    await svc.confirmCardDecision('demo-pat-east_yang', {
      cardId: 'CARD-ISSUE-26',
      action: 'confirm_dedup_decision',
    })
    const comments = await demoHost.gatedForge.comments(26, false)
    const latest = comments.at(-1)?.text ?? ''
    assert.ok(latest.includes('### 维护者确认跟踪'))
    assert.ok(latest.includes('Issue #26'))
    assert.equal(latest.includes('归并关联单：'), false, 'single-issue decision must not render an empty related-issues line')
  })

  it('T28: confirm_pr_selection pins a single PolicyGatedForge across withScope even when host.gatedForge returns a fresh wrapper per access', async () => {
    const { PolicyGatedForge } = await import('../../policy-engine/src/index.ts')
    const demoHost = await createThursdayDemoHost()
    const baseCards = await demoHost.getStaticMaintainerCards()
    const prCard = baseCards.find(c => c.category === 'competing_pr_selection')!
    assert.ok(prCard)
    const addedAssignees: string[] = []
    const postedComments: string[] = []
    const makeFreshGatedForge = () => new PolicyGatedForge({
      source: 'gitcode',
      hostLabel: 'GitCode',
      repository: demoHost.repository,
      login: 'sunmao666',
      load: async (n: number, p: boolean) => demoHost.gatedForge.load(n, p),
      comments: async () => [],
      changedPaths: async () => [],
      maintainers: async () => '',
      comment: async (_n: number, body: string) => { postedComments.push(body) },
      updateComment: async () => {},
      addAssignee: async (_n: number, login: string) => { addedAssignees.push(login) },
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      readFile: async () => undefined,
      listDirectory: async () => [],
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 1,
      prepareReviewWorktree: async () => '',
    }, {
      getCompiledPolicy: () => demoHost.hub.currentPolicy(),
      circuitBreaker: demoHost.hub.circuitBreaker,
      throwOnIntercept: false,
    })

    const dynamicHost = {
      ...demoHost,
      get gatedForge() {
        return makeFreshGatedForge()
      },
    }
    const svc = new CommunityMcpGatewayService({
      host: dynamicHost,
      auth: new GitcodeIdentityResolver({ repository: demoHost.repository, allowDemoPersonas: true, now: () => '2026-12-09T11:42:00Z' }),
    })
    const res = await svc.confirmCardDecision('demo-pat-east_yang', {
      cardId: prCard.cardId,
      action: 'confirm_pr_selection',
    })
    assert.equal(res.ok, true)
    assert.equal(addedAssignees.length, 1, 'addAssignee must execute immediately under explicit maintainer mandate, not degrade into a draft')
    assert.equal(postedComments.length, 1)
    assert.ok(postedComments[0]!.includes('### PR 评审指派确认'))
  })

  it('T29: confirm_pr_selection falls back gracefully when GitCode rejects PR assignee due to missing repo member privileges', async () => {
    const { PolicyGatedForge } = await import('../../policy-engine/src/index.ts')
    const demoHost = await createThursdayDemoHost()
    const baseCards = await demoHost.getStaticMaintainerCards()
    const prCard = baseCards.find(c => c.category === 'competing_pr_selection')!
    const postedComments: string[] = []
    const privilegedForge = new PolicyGatedForge({
      source: 'gitcode',
      hostLabel: 'GitCode',
      repository: demoHost.repository,
      login: 'sunmao666',
      load: async (n: number, p: boolean) => demoHost.gatedForge.load(n, p),
      comments: async () => [],
      changedPaths: async () => [],
      maintainers: async () => '',
      comment: async (_n: number, body: string) => { postedComments.push(body) },
      updateComment: async () => {},
      addAssignee: async (_n: number, login: string) => {
        throw new Error(`GitCode 400: {"error_code":400,"error_message":"The user must have matching operation privileges. Please check the following users: ${login}"}`)
      },
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      readFile: async () => undefined,
      listDirectory: async () => [],
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 1,
      prepareReviewWorktree: async () => '',
    }, {
      getCompiledPolicy: () => demoHost.hub.currentPolicy(),
      circuitBreaker: demoHost.hub.circuitBreaker,
      throwOnIntercept: false,
    })

    const svc = new CommunityMcpGatewayService({
      host: { ...demoHost, gatedForge: privilegedForge },
      auth: new GitcodeIdentityResolver({ repository: demoHost.repository, allowDemoPersonas: true, now: () => '2026-12-09T11:48:00Z' }),
    })
    const res = await svc.confirmCardDecision('demo-pat-east_yang', {
      cardId: prCard.cardId,
      action: 'confirm_pr_selection',
    })
    assert.equal(res.ok, true)
    assert.equal(postedComments.length, 1)
    assert.ok(postedComments[0]!.includes('### PR 评审指派确认'))
    assert.equal(postedComments[0]!.includes('暂无 PR Assignee 仓库成员权限'), false, 'internal platform privilege diagnostics must never leak into public PR comments')
    assert.ok(res.receipt.platformNote.includes('暂无 PR Assignee 仓库成员权限'), 'internal platform privilege diagnostics should still appear in private maintainer audit receipt')
  })

  it('T30: builds structured 4-part review form consolidating sibling drafts and forwards maintainer finalOutcome override', async () => {
    const demoHost = await createThursdayDemoHost()
    const capturedExecs: Array<{ actionId: string; override?: unknown }> = []
    demoHost.gatedForge.draftQueue.length = 0
    demoHost.gatedForge.draftQueue.push(
      {
        actionId: 'draft-lbl-26',
        kind: 'set_labels',
        targetNumber: 26,
        isPull: false,
        scenarioId: 'issue_missing_info',
        routedMaintainers: ['east_yang'],
        payload: { op: 'setLabels', number: 26, add: 'issue-check-failed', remove: 'issue-check-passed', source: 'gitcode' },
        createdAt: '2026-12-09T12:00:00Z',
        trace: {
          snapshotId: demoHost.hub.currentPolicy().snapshot.snapshotId,
          evaluatedDomainHash: 'h',
          baselineCommitSha: 'a'.repeat(40),
          gate: 'G3_EGRESS',
          effectiveMode: 'draft',
          circuitTripped: false,
          reasonCode: 'SCENARIO_DRAFT_MODE',
        },
      },
      {
        actionId: 'draft-cmt-26',
        kind: 'post_comment',
        targetNumber: 26,
        isPull: false,
        scenarioId: 'issue_missing_info',
        routedMaintainers: ['east_yang'],
        payload: { op: 'comment', number: 26, body: '### 提交内容检查：未通过\n请补充日志。', source: 'gitcode' },
        createdAt: '2026-12-09T12:00:01Z',
        trace: {
          snapshotId: demoHost.hub.currentPolicy().snapshot.snapshotId,
          evaluatedDomainHash: 'h',
          baselineCommitSha: 'a'.repeat(40),
          gate: 'G3_EGRESS',
          effectiveMode: 'draft',
          circuitTripped: false,
          reasonCode: 'SCENARIO_DRAFT_MODE',
        },
      },
    )

    const hostWithExec = {
      ...demoHost,
      async executeHeldDraftAction(params: { actionId: string; override?: unknown }) {
        capturedExecs.push({ actionId: params.actionId, override: params.override })
        return { ok: true, unblockedGate: true, cascadedCount: 1, note: '已按最终结论 (pass_and_continue) 执行并解除门禁阻塞。' }
      },
    }
    const svc = new CommunityMcpGatewayService({
      host: hostWithExec,
      auth: new GitcodeIdentityResolver({ repository: demoHost.repository, allowDemoPersonas: true, now: () => '2026-12-09T12:01:00Z' }),
    })

    const inbox = await svc.getMaintainerInbox('demo-pat-east_yang')
    const draftCards = inbox.cards.filter(c => c.category === 'held_draft')
    assert.equal(draftCards.length, 1, 'sibling set_labels + post_comment drafts for same issue+scenario must consolidate into 1 review card')
    const sr = draftCards[0]!.heldDraft!.structuredReview!
    assert.equal(sr.target.number, 26)
    assert.equal(sr.analysis.stepId, 'issue-check')
    assert.equal(sr.analysis.siblingDraftCount, 2)
    assert.equal(sr.decisionForm.defaultOutcome, 'confirm_block')
    assert.ok(sr.decisionForm.options.some(o => o.value === 'pass_and_continue' && o.unblocksFlow))
    assert.ok(sr.decisionForm.editableFields.some(f => f.key === 'addLabels' && f.value === 'issue-check-failed'))
    assert.ok(sr.decisionForm.editableFields.some(f => f.key === 'verdictResult' && f.value.includes('未通过')))
    assert.ok(sr.decisionForm.editableFields.some(f => f.key === 'conclusionReason' && f.value.includes('请补充日志')))

    const res = await svc.reviewHeldDraft('demo-pat-east_yang', {
      actionId: 'draft-cmt-26',
      decision: 'approve',
      finalOutcome: 'pass_and_continue',
      addLabels: 'issue-check-passed',
      removeLabels: 'issue-check-failed',
      note: '内容已足够明确，直接放行',
    })
    assert.equal(res.ok, true)
    assert.equal(capturedExecs.length, 1)
    assert.equal((capturedExecs[0]!.override as any)?.finalOutcome, 'pass_and_continue')
    assert.equal((capturedExecs[0]!.override as any)?.addLabels, 'issue-check-passed')
    assert.ok(res.receipt.platformNote.includes('pass_and_continue'))
  })

  it('T31: getContributorStatuses surfaces published PR review conclusions & findings to PR author sidebar inbox', async () => {
    const demoHost = await createThursdayDemoHost()
    const fakePolicyEngine = {
      stateStore: {} as any,
      service: { core: { getOrgBaseline: () => demoHost.getOrgBaseline!(), getCircuitBreaker: () => demoHost.hub.circuitBreaker, getStateStore: () => ({} as any) } },
      getCompiled: () => demoHost.hub.currentPolicy(),
      effectiveView: () => ({ repoKey: 'sunmao666/dsh-deepseek-prototype', effectiveYaml: '', repoPolicy: { found: false, branch: 'main', commitSha: 'a'.repeat(40) } }),
      listDrafts: () => [],
      startTakeover: () => ({}) as any,
      resumeTakeover: () => ({}) as any,
      isTicketTakenOver: () => false,
    }
    const fakeForge = {
      source: 'gitcode' as const,
      hostLabel: 'GitCode' as const,
      repository: 'sunmao666/dsh-deepseek-prototype',
      login: 'sunmao666',
      load: async () => ({
        number: 10,
        title: 'docs: add contributor troubleshooting notes',
        body: 'Fixes #26',
        state: 'open',
        user: { login: 'stephen3zero-contributor' },
        labels: [{ name: 'pr-check-passed' }],
        assignees: [],
        pullRequest: true,
      }),
      comments: async () => [
        {
          id: 1,
          actor: 'sunmao666',
          text: '<!-- dsh-superagent-confirm:CARD-PR-10 -->\n### PR 评审指派确认\n- **主审人**：@guoqiangqi',
          at: '2026-12-09T12:10:00Z',
        },
        {
          id: 2,
          actor: 'sunmao666',
          text: 'This is by an automated agent, not a human.\n\n**Correctness**\n\n第 2 节声称仓库没有 Python 源码与实际 `scripts/dsh-superagent` 不一致，建议修正。',
          at: '2026-12-09T12:15:00Z',
        },
        {
          id: 3,
          actor: 'stephen3zero-maintainer',
          text: '请同步更新文档开头的适用范围描述。',
          at: '2026-12-09T12:18:00Z',
        },
      ],
      changedPaths: async () => ['docs/gitcode-governance-troubleshooting.md'],
      maintainers: async () => '',
      comment: async () => {},
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      readFile: async () => undefined,
      listDirectory: async () => [],
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 1,
      prepareReviewWorktree: async () => '',
    }

    const host = createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => 'sunmao666/dsh-deepseek-prototype',
      getPrimarySource: () => 'gitcode',
      policyEngine: fakePolicyEngine,
      getForge: () => fakeForge,
      listCorpusItems: () => [{
        kind: 'pr',
        number: 10,
        title: 'docs: add contributor troubleshooting notes',
        body: 'Fixes #26',
        state: 'open',
        author: 'stephen3zero-contributor',
        labels: ['pr-check-passed'],
        assignees: [],
        changedPaths: ['docs/gitcode-governance-troubleshooting.md'],
        stage: 'P3',
        updatedAt: '2026-12-09T12:18:00Z',
      }],
    })

    const statuses = await host.getContributorStatuses('stephen3zero-contributor')
    assert.equal(statuses.length, 1)
    const pr = statuses[0]!
    assert.ok(pr.prReviewFeedback, 'published PR review feedback must surface in contributor work status')
    assert.equal(pr.prReviewFeedback!.verdict, 'changes_requested')
    assert.equal(pr.prReviewFeedback!.findingCount, 2, 'must include AI review + maintainer comment while filtering PR assignment boilerplate')
    assert.match(pr.statusSummary, /PR 代码评审意见/)
    assert.match(pr.nextContributorAction, /本地修改|Coding Agent/)
    assert.ok(pr.prReviewFeedback!.findings.some(f => f.category === 'Correctness'))
    assert.ok(pr.prReviewFeedback!.findings.some(f => f.reviewer === 'stephen3zero-maintainer'))
  })

  it('T32: parses governance Markdown report into editable conclusion fields and rebuilds clean comment preserving <details> template & SA marker', async () => {
    const demoHost = await createThursdayDemoHost()
    let deliveredBody = ''
    demoHost.gatedForge.draftQueue.length = 0
    demoHost.gatedForge.draftQueue.push({
      actionId: 'draft-struct-32',
      kind: 'post_comment',
      targetNumber: 32,
      isPull: false,
      scenarioId: 'issue_missing_info',
      routedMaintainers: ['east_yang'],
      payload: {
        op: 'comment',
        number: 32,
        source: 'gitcode',
        body: [
          'This is by an automated agent, not a human.',
          '',
          '### 提交内容检查：未通过',
          '',
          '| 检查项 | 检查结果 |',
          '| --- | --- |',
          '| **Issue 规范性检查（issue-check）** | **未通过（缺少日志）** |',
          '',
          '- **结论说明**：缺少最小复现日志与版本号。',
          '',
          '<details><summary>Bug Report 模板</summary>模板正文</details>',
          '',
          '**下一步建议**：请编辑原帖补充日志。',
          '',
          '<!-- dsh-superagent-issue-check -->',
        ].join('\n'),
      },
      createdAt: '2026-12-09T12:40:00Z',
      trace: {
        snapshotId: demoHost.hub.currentPolicy().snapshot.snapshotId,
        evaluatedDomainHash: 'h',
        baselineCommitSha: 'a'.repeat(40),
        gate: 'G3_EGRESS',
        effectiveMode: 'draft',
        circuitTripped: false,
        reasonCode: 'SCENARIO_DRAFT_MODE',
      },
    })

    const svc = new CommunityMcpGatewayService({
      host: {
        ...demoHost,
        async executeHeldDraftAction(params) {
          deliveredBody = params.editedBody ?? ''
          return { ok: true, note: '已按修改后的结构化结论发布。' }
        },
      },
      auth: new GitcodeIdentityResolver({ repository: demoHost.repository, allowDemoPersonas: true, now: () => '2026-12-09T12:40:00Z' }),
    })

    const inbox = await svc.getMaintainerInbox('demo-pat-east_yang')
    const card = inbox.cards.find(c => c.heldDraft?.actionId === 'draft-struct-32')!
    const sr = card.heldDraft!.structuredReview!
    assert.equal(sr.analysis.parsedConclusion?.verdict, '未通过（缺少日志）')
    assert.equal(sr.analysis.parsedConclusion?.hasDetailsTemplate, true)
    assert.ok(sr.decisionForm.editableFields.some(f => f.key === 'verdictResult' && f.value === '未通过（缺少日志）' && f.group === 'primary'))
    assert.ok(sr.decisionForm.editableFields.some(f => f.key === 'conclusionReason' && f.value.includes('缺少最小复现日志') && f.group === 'primary'))
    assert.ok(sr.decisionForm.editableFields.some(f => f.key === 'nextStep' && f.value === '请编辑原帖补充日志。' && f.group === 'primary'))
    assert.ok(sr.decisionForm.editableFields.some(f => f.key === 'editedBody' && f.group === 'advanced'))

    const res = await svc.reviewHeldDraft('demo-pat-east_yang', {
      actionId: 'draft-struct-32',
      decision: 'approve',
      finalOutcome: 'confirm_block',
      verdictResult: '未通过（仅需补充 CANN 版本）',
      conclusionReason: '复现步骤已清晰，只需补充 CANN 具体小版本号即可。',
      nextStep: '请在原帖补充 CANN 版本号，系统将自动复检通过。',
    })
    assert.equal(res.ok, true)
    assert.ok(deliveredBody.includes('未通过（仅需补充 CANN 版本）'))
    assert.ok(deliveredBody.includes('复现步骤已清晰，只需补充 CANN 具体小版本号即可。'))
    assert.ok(deliveredBody.includes('请在原帖补充 CANN 版本号，系统将自动复检通过。'))
    assert.ok(deliveredBody.includes('<details><summary>Bug Report 模板</summary>模板正文</details>'), 'must preserve standard template details block')
    assert.ok(deliveredBody.includes('<!-- dsh-superagent-issue-check -->'), 'must preserve SA plugin marker for in-place update')
  })

  it('T33: live Issue/PR close, merge, label removal, title edit, and new creation synchronize across Maintainer, Contributor, and Precheck roles', async () => {
    const stateStore = new InMemoryPolicyStateStore()
    const cordisSvc = createCordisPolicyEngineService({
      defaultRepoKey: 'cann/ops-nn',
      defaultBranch: 'master',
      sourceMode: 'hybrid',
      initialPanelOverlay: {
        version: 2,
        service: {
          rbac: { maintainers: ['east_yang'] },
          egress: { scenarios: { reviewer_recommendation: 'draft', issue_missing_info: 'draft' } },
        },
      },
      stateStore,
    })

    // Seed pending drafts for PR #70 (will merge) and Issue #71 (stays open, title+labels update)
    stateStore.enqueueDraft({
      draftId: 'draft-pr-70',
      actionId: 'draft-pr-70',
      repoKey: 'cann/ops-nn',
      kind: 'assign_reviewer',
      scenarioId: 'reviewer_recommendation',
      routedMaintainers: ['east_yang'],
      payload: { op: 'addAssignee', number: 70, targetNumber: 70, isPull: true, source: 'gitcode', login: 'east_yang' },
      status: 'pending',
      createdAt: '2026-12-09T10:00:00Z',
    })
    stateStore.enqueueDraft({
      draftId: 'draft-issue-71',
      actionId: 'draft-issue-71',
      repoKey: 'cann/ops-nn',
      kind: 'post_comment',
      scenarioId: 'issue_missing_info',
      routedMaintainers: ['east_yang'],
      payload: { op: 'comment', number: 71, targetNumber: 71, isPull: false, source: 'gitcode', body: '规范检查提醒' },
      status: 'pending',
      createdAt: '2026-12-09T10:01:00Z',
    })
    const activeTakeovers = new Set<string>(['community:pr:70'])
    stateStore.saveTakeoverSession({
      ticketId: 'community:pr:70',
      repoKey: 'cann/ops-nn',
      operatorLogin: 'east_yang',
      phase: 'handed_over',
      startedAt: '2026-12-09T10:00:00Z',
      updatedAt: '2026-12-09T10:00:00Z',
    })

    // Mutable remote platform state representing GitCode live ground truth
    const remoteItems = new Map<string, {
      number: number
      pull: boolean
      state: 'open' | 'closed' | 'merged'
      title: string
      author: string
      labels: string[]
      changedPaths: string[]
    }>([
      ['pr:70', { number: 70, pull: true, state: 'open', title: 'feat: initial pr 70', author: 'zhangyujia77', labels: ['pr-check-failed'], changedPaths: ['src/ops/matmul.cc'] }],
      ['issue:71', { number: 71, pull: false, state: 'open', title: 'Old Bug Title', author: 'zhangyujia77', labels: ['needs-human-review'], changedPaths: [] }],
    ])

    // Stale local corpus snapshot (lags behind live GitCode until synced!)
    const corpusItems: Array<{
      kind: 'issue' | 'pr'
      number: number
      title: string
      body: string
      state: 'open' | 'closed' | 'merged'
      author: string
      labels: string[]
      assignees: string[]
      changedPaths: string[]
      stage: 'P3' | 'I0'
      updatedAt: string
    }> = [
      { kind: 'pr', number: 70, title: 'feat: initial pr 70', body: 'Fixes #71', state: 'open', author: 'zhangyujia77', labels: ['pr-check-failed'], assignees: ['east_yang'], changedPaths: ['src/ops/matmul.cc'], stage: 'P3', updatedAt: '2026-12-09T10:00:00Z' },
      { kind: 'issue', number: 71, title: 'Old Bug Title', body: 'desc', state: 'open', author: 'zhangyujia77', labels: ['needs-human-review'], assignees: [], changedPaths: [], stage: 'I0', updatedAt: '2026-12-09T10:00:00Z' },
    ]

    const rawForge: SaForgeLike = {
      source: 'gitcode',
      hostLabel: 'GitCode',
      repository: 'cann/ops-nn',
      login: 'cann-bot',
      load: async (number, pull) => {
        const it = remoteItems.get(`${pull ? 'pr' : 'issue'}:${number}`)
        if (!it) throw new Error('not found')
        return {
          number: it.number,
          title: it.title,
          body: 'body',
          state: it.state,
          user: { login: it.author },
          labels: it.labels.map(name => ({ name })),
          assignees: [],
        }
      },
      comments: async () => [],
      changedPaths: async (num) => remoteItems.get(`pr:${num}`)?.changedPaths ?? [],
      maintainers: async () => 'east_yang\n',
      comment: async () => {},
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      readFile: async () => undefined,
      listDirectory: async () => [],
      listRecent: async () => [...remoteItems.values()].map(it => ({
        number: it.number,
        pull: it.pull,
        title: it.title,
        body: 'body',
        state: it.state,
        author: it.author,
        labels: it.labels,
        changedPaths: it.changedPaths,
        updatedAt: '2026-12-09T10:05:00Z',
      })),
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 1,
      prepareReviewWorktree: async () => '/tmp/wt',
    }

    const bridgeStub = {
      stateStore,
      service: { core: cordisSvc.core },
      getCompiled: () => cordisSvc.getCompiled('cann/ops-nn'),
      effectiveView: () => ({
        repoKey: 'cann/ops-nn',
        effectiveYaml: 'version: 2\nkind: RepoPolicy\n',
        repoPolicy: { found: false, branch: 'master', commitSha: 'a'.repeat(40) },
      }),
      listDrafts: (status?: 'pending' | 'approved' | 'rejected', limit = 100) =>
        stateStore.listDrafts({ repoKey: 'cann/ops-nn', ...(status ? { status } : {}), limit }),
      startTakeover: (ticketId: string, operatorLogin: string) => {
        const rec = { ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'handed_over' as const, startedAt: '2026-12-09T10:00:00Z', updatedAt: '2026-12-09T10:00:00Z' }
        stateStore.saveTakeoverSession(rec)
        activeTakeovers.add(ticketId)
        return rec
      },
      resumeTakeover: (ticketId: string, operatorLogin: string) => {
        const rec = { ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'resumed' as const, startedAt: '2026-12-09T10:00:00Z', updatedAt: '2026-12-09T10:05:00Z' }
        stateStore.saveTakeoverSession(rec)
        activeTakeovers.delete(ticketId)
        return rec
      },
      isTicketTakenOver: (ticketId: string) => stateStore.isTicketTakenOver(ticketId),
      listActiveTakeoverTicketIds: () => [...activeTakeovers],
      reconcileClosedTarget: (input: { targetNumber: number; isPull: boolean; state: 'closed' | 'merged' }) => {
        const closedDraftIds: string[] = []
        for (const d of stateStore.listDrafts({ repoKey: 'cann/ops-nn', status: 'pending', limit: 100 })) {
          if (d.payload?.targetNumber === input.targetNumber && Boolean(d.payload?.isPull) === input.isPull) {
            stateStore.updateDraftStatus(d.draftId, 'rejected', `system:target-${input.state}`)
            closedDraftIds.push(d.draftId)
          }
        }
        const releasedTakeoverKeys: string[] = []
        const key = `community:${input.isPull ? 'pr' : 'issue'}:${input.targetNumber}`
        if (stateStore.isTicketTakenOver(key)) {
          bridgeStub.resumeTakeover(key, `system:target-${input.state}`)
          releasedTakeoverKeys.push(key)
        }
        return { closedDraftIds, releasedTakeoverKeys }
      },
    }

    // Remote state transitions happen externally on GitCode:
    // 1) PR #70 is MERGED
    remoteItems.get('pr:70')!.state = 'merged'
    // 2) Issue #71 title is edited and `needs-human-review` label is removed
    remoteItems.get('issue:71')!.title = 'Fixed Bug Title After Edit'
    remoteItems.get('issue:71')!.labels = ['passed']
    // 3) Brand new Issue #72 is opened by contributor (not yet in local SA corpus!)
    remoteItems.set('issue:72', { number: 72, pull: false, state: 'open', title: 'Brand New Issue 72', author: 'zhangyujia77', labels: [], changedPaths: [] })

    const host = createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => 'cann/ops-nn',
      getPrimarySource: () => 'gitcode',
      policyEngine: bridgeStub,
      getForge: () => rawForge,
      runtime: {
        store: {
          tickets: {
            open: () => [{ id: 'T-PR-70', title: 'Track PR #70', pullNumber: 70 }],
          },
        },
      },
      listCorpusItems: () => corpusItems,
      syncObservedItemState: (obs) => {
        const existing = corpusItems.find(c => c.kind === obs.kind && c.number === obs.number)
        if (existing) {
          if (obs.state) existing.state = obs.state
          if (obs.title) existing.title = obs.title
          if (obs.labels) existing.labels = [...obs.labels]
        }
        if (obs.state === 'closed' || obs.state === 'merged') {
          return bridgeStub.reconcileClosedTarget({ targetNumber: obs.number, isPull: obs.kind === 'pr', state: obs.state })
        }
        return { closedDraftIds: [], releasedTakeoverKeys: [] }
      },
    })

    const svc = new CommunityMcpGatewayService({
      host,
      auth: new GitcodeIdentityResolver({ repository: 'cann/ops-nn', allowDemoPersonas: true }),
    })

    // 1. Maintainer Inbox: PR #70's stale draft, static card, and active takeover are auto-closed/removed;
    //    Issue #71's quarantine card disappears after label removal and its pending draft shows updated title!
    const inbox = await svc.getMaintainerInbox('demo-pat-east_yang')
    assert.equal(inbox.cards.some(c => c.targetNumbers.includes(70)), false, 'merged PR #70 must have no pending draft or static card')
    assert.equal(inbox.activeTakeovers.some(t => t.ticketId === 'pr#70'), false, 'merged PR #70 takeover must auto-release')
    assert.equal(inbox.cards.some(c => c.category === 'flood_anomaly_batch'), false, 'quarantine card must vanish after needs-human-review label removed')
    const draft71 = inbox.cards.find(c => c.heldDraft?.actionId === 'draft-issue-71')
    assert.ok(draft71, 'still-open Issue #71 draft must remain visible')
    assert.match(draft71!.title, /Fixed Bug Title After Edit/, 'draft card title must reflect live edited Issue title')
    assert.ok(inbox.recentAuditReceipts.some(r => r.action === 'target_state_reconcile' && r.targetRef === 'PR#70'), 'must record auto-reconcile audit receipt')

    // 2. Contributor Work Overview: sees newly opened Issue #72 immediately, sees updated title on Issue #71,
    //    and sees merged PR #70 in clean terminal state with zero stale action alerts!
    const work = await svc.getMyWorkStatus('demo-pat-zhangyujia77')
    const issue72 = work.items.find(i => i.kind === 'issue' && i.number === 72)
    assert.ok(issue72, 'brand new Issue #72 from forge.listRecent must appear immediately for contributor')
    assert.equal(issue72!.state, 'open')
    const issue71 = work.items.find(i => i.kind === 'issue' && i.number === 71)
    assert.equal(issue71?.title, 'Fixed Bug Title After Edit')
    const pr70 = work.items.find(i => i.kind === 'pr' && i.number === 70)
    assert.ok(pr70, 'recently merged PR #70 must appear as terminal status')
    assert.equal(pr70!.state, 'merged')
    assert.equal(pr70!.stage, 'P8')
    assert.deepEqual(pr70!.pendingApproverRoles, [])
    assert.deepEqual(pr70!.missingVerificationReceipts, [])
    assert.match(pr70!.statusSummary, /已合入/)
    assert.equal(pr70!.appealEntry.available, false)

    // 3. Coding Agent Precheck: merged PR #70 must NOT trigger PR_CONCURRENT_FILE_CONFLICT on src/ops/matmul.cc!
    const precheck = await svc.precheckSubmission('demo-pat-zhangyujia77', {
      kind: 'pr',
      title: 'feat: follow-up matmul optimization',
      body: 'Fixes #72 with clean follow-up optimization and unit tests.',
      changedPaths: ['src/ops/matmul.cc'],
    })
    assert.equal(precheck.findings.some(f => f.code === 'PR_CONCURRENT_FILE_CONFLICT'), false, 'merged PR must not trigger concurrent file conflict')

    cordisSvc.dispose()
  })

  it('T34: delivers proactive role-scoped notifications (assigned_to_me, author triage, PR review, remediation, unblocked, lifecycle, governance sync) via API and MCP tool', async () => {
    const stateStore = new InMemoryPolicyStateStore()
    const cordisSvc = createCordisPolicyEngineService({
      defaultRepoKey: 'cann/ops-nn',
      defaultBranch: 'master',
      sourceMode: 'hybrid',
      initialPanelOverlay: {
        version: 2,
        service: {
          rbac: { maintainers: ['east_yang'] },
          egress: { scenarios: { reviewer_recommendation: 'draft' } },
        },
      },
      stateStore,
    })

    // Seed an APPROVED assign_reviewer draft assigning PR #82 to contributor `zhangyujia77`
    // (simulating the case where platform Assignee field couldn't be written due to member privileges!)
    stateStore.enqueueDraft({
      draftId: 'draft-asg-82',
      actionId: 'draft-asg-82',
      repoKey: 'cann/ops-nn',
      kind: 'assign_reviewer',
      scenarioId: 'reviewer_recommendation',
      routedMaintainers: ['east_yang'],
      payload: { op: 'addAssignee', number: 82, targetNumber: 82, isPull: true, source: 'gitcode', login: 'zhangyujia77' },
      status: 'pending',
      createdAt: '2026-12-09T11:00:00Z',
    })
    stateStore.updateDraftStatus('draft-asg-82', 'approved', 'east_yang')

    const rawForge: SaForgeLike = {
      source: 'gitcode',
      hostLabel: 'GitCode',
      repository: 'cann/ops-nn',
      login: 'cann-bot',
      load: async (number, pull) => {
        if (!pull && number === 81) {
          return {
            number: 81,
            title: 'Issue 81 assigned to east_yang',
            body: 'body',
            state: 'open',
            user: { login: 'zhangyujia77' },
            labels: [{ name: 'issue-check-passed' }],
            assignees: [{ login: 'east_yang' }],
          }
        }
        if (pull && number === 82) {
          return {
            number: 82,
            title: 'PR 82 assigned via approved draft',
            body: 'Fixes #81',
            state: 'open',
            user: { login: 'east_yang' },
            labels: [],
            assignees: [],
          }
        }
        return {
          number,
          title: `Item #${number}`,
          body: 'body',
          state: 'open',
          user: { login: 'zhangyujia77' },
          labels: [],
          assignees: [],
        }
      },
      comments: async () => [],
      changedPaths: async () => ['src/ops/conv.cc'],
      maintainers: async () => 'east_yang\n',
      comment: async () => {},
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      readFile: async () => undefined,
      listDirectory: async () => [],
      listRecent: async () => [
        { number: 81, pull: false, title: 'Issue 81 assigned to east_yang', body: 'body', state: 'open', author: 'zhangyujia77', labels: ['issue-check-passed'], assignees: ['east_yang'], updatedAt: '2026-12-09T11:05:00Z' },
        { number: 82, pull: true, title: 'PR 82 assigned via approved draft', body: 'Fixes #81', state: 'open', author: 'east_yang', labels: [], assignees: [], changedPaths: ['src/ops/conv.cc'], updatedAt: '2026-12-09T11:06:00Z' },
        { number: 83, pull: true, title: 'PR 83 merged cleanly', body: 'done', state: 'merged', author: 'zhangyujia77', labels: [], assignees: ['east_yang'], updatedAt: '2026-12-09T11:07:00Z' },
      ],
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 1,
      prepareReviewWorktree: async () => '/tmp/wt',
    }

    const bridgeStub = {
      stateStore,
      service: { core: cordisSvc.core },
      getCompiled: () => cordisSvc.getCompiled('cann/ops-nn'),
      effectiveView: () => ({
        repoKey: 'cann/ops-nn',
        effectiveYaml: 'version: 2\nkind: RepoPolicy\n',
        repoPolicy: { found: false, branch: 'master', commitSha: 'a'.repeat(40) },
      }),
      listDrafts: (status?: 'pending' | 'approved' | 'rejected', limit = 100) =>
        stateStore.listDrafts({ repoKey: 'cann/ops-nn', ...(status ? { status } : {}), limit }),
      startTakeover: (ticketId: string, operatorLogin: string) => {
        const rec = { ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'handed_over' as const, startedAt: '2026-12-09T11:00:00Z', updatedAt: '2026-12-09T11:00:00Z' }
        stateStore.saveTakeoverSession(rec)
        return rec
      },
      resumeTakeover: (ticketId: string, operatorLogin: string) => {
        const rec = { ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'resumed' as const, startedAt: '2026-12-09T11:00:00Z', updatedAt: '2026-12-09T11:05:00Z' }
        stateStore.saveTakeoverSession(rec)
        return rec
      },
      isTicketTakenOver: (ticketId: string) => stateStore.isTicketTakenOver(ticketId),
      listActiveTakeoverTicketIds: () => [],
    }

    const host = createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => 'cann/ops-nn',
      getPrimarySource: () => 'gitcode',
      policyEngine: bridgeStub,
      getForge: () => rawForge,
      listCorpusItems: () => [],
    })
    // Record a peer maintainer audit receipt to verify governance_decision_sync isolation
    host.recordAuditReceipt({
      receiptId: 'RCPT-PEER-81',
      timestamp: '2026-12-09T11:08:00Z',
      repository: 'cann/ops-nn',
      operatorLogin: 'Nice_try',
      operatorRole: 'maintainer',
      action: 'approve_draft',
      targetRef: 'Issue#81',
      gateVerdict: 'EXECUTED',
      trace: {
        snapshotId: 'snap_1',
        evaluatedDomainHash: 'h',
        baselineCommitSha: 'a'.repeat(40),
        gate: 'G3_EGRESS',
        effectiveMode: 'draft',
        circuitTripped: false,
        reasonCode: 'APPROVED',
      },
      platformNote: '已发布 Issue #81 规范检查通过说明。',
    })

    const svc = new CommunityMcpGatewayService({
      host,
      auth: new GitcodeIdentityResolver({ repository: 'cann/ops-nn', allowDemoPersonas: true }),
    })
    const dispatcher = new McpProtocolDispatcher(svc)

    // 1. Maintainer (`east_yang`) receives `assigned_to_me` for Issue #81, `lifecycle_terminal` for assigned merged PR #83,
    //    `triage_assigned_author` for their PR #82 assigned to zhangyujia77, and `governance_decision_sync` for peer receipt!
    const maintInbox = await svc.getMaintainerInbox('demo-pat-east_yang')
    const maintNotices = maintInbox.notifications ?? []
    assert.ok(maintNotices.some(n => n.category === 'assigned_to_me' && n.targetKind === 'issue' && n.targetNumber === 81), 'maintainer must receive assigned_to_me for Issue #81')
    assert.ok(maintNotices.some(n => n.category === 'triage_assigned_author' && n.targetKind === 'pr' && n.targetNumber === 82), 'PR #82 author must be notified of assigned owner')
    assert.ok(maintNotices.some(n => n.category === 'lifecycle_terminal' && n.targetKind === 'pr' && n.targetNumber === 83), 'assignee must receive terminal notice when PR #83 merges')
    assert.ok(maintNotices.some(n => n.category === 'governance_decision_sync' && n.title.includes('@Nice_try')), 'maintainer must receive peer governance sync')

    // 2. Contributor (`zhangyujia77`) receives `assigned_to_me` for PR #82 (from approved draft fallback!),
    //    `triage_assigned_author` & `gate_unblocked_progress` for Issue #81, `lifecycle_terminal` for merged PR #83,
    //    and MUST NOT see internal maintainer `governance_decision_sync`!
    const contribFeed = await svc.getRoleNotifications('demo-pat-zhangyujia77')
    assert.ok(contribFeed.items.some(n => n.category === 'assigned_to_me' && n.targetKind === 'pr' && n.targetNumber === 82), 'contributor assigned via approved draft must receive assigned_to_me notice')
    assert.ok(contribFeed.items.some(n => n.category === 'triage_assigned_author' && n.targetKind === 'issue' && n.targetNumber === 81), 'contributor must be notified when Issue #81 is assigned to @east_yang')
    assert.ok(contribFeed.items.some(n => n.category === 'gate_unblocked_progress' && n.targetKind === 'issue' && n.targetNumber === 81), 'contributor must receive gate_unblocked_progress for issue-check-passed')
    assert.ok(contribFeed.items.some(n => n.category === 'lifecycle_terminal' && n.targetKind === 'pr' && n.targetNumber === 83), 'contributor must receive merged notification for PR #83')
    assert.equal(contribFeed.items.some(n => n.category === 'governance_decision_sync'), false, 'contributor must NOT see internal maintainer governance_decision_sync')

    // 3. MCP tool `community_my_notifications` with category filter works for Contributor
    const rpcRes = await dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 3401,
      method: 'tools/call',
      params: {
        name: 'community_my_notifications',
        arguments: { category: 'assigned_to_me' },
      },
    }, 'demo-pat-zhangyujia77')
    const structured = (rpcRes!.result as { structuredContent: { totalCount: number; items: Array<{ targetNumber?: number; category: string }> } }).structuredContent
    assert.equal(structured.totalCount, 1)
    assert.equal(structured.items[0]?.category, 'assigned_to_me')
    assert.equal(structured.items[0]?.targetNumber, 82)

    cordisSvc.dispose()
  })

  it('T35: aligns Committer visible vs writable scope, buckets Maintainer inbox, closes Contributor appeal loop, persists notification acks, and emits Admin read-only ops alerts', async () => {
    const stateStore = new InMemoryPolicyStateStore()
    const cordisSvc = createCordisPolicyEngineService({
      defaultRepoKey: 'cann/ops-nn',
      defaultBranch: 'master',
      sourceMode: 'hybrid',
      initialPanelOverlay: {
        version: 2,
        service: {
          rbac: {
            admins: ['east_yang'],
            maintainers: ['TaoAnqi'],
          },
          egress: {
            scenarios: {
              pr_incremental_review: 'draft',
            },
          },
        },
      },
      stateStore,
    })

    // Seed two pending PR drafts: PR #91 in `src/ops/matmul/` (owned by committer `matmul_owner`) and PR #92 in `src/runtime/` (outside committer scope)
    stateStore.enqueueDraft({
      draftId: 'draft-pr-91',
      actionId: 'draft-pr-91',
      repoKey: 'cann/ops-nn',
      kind: 'post_comment',
      scenarioId: 'pr_incremental_review',
      routedMaintainers: ['TaoAnqi'],
      payload: { op: 'comment', number: 91, targetNumber: 91, isPull: true, source: 'gitcode', body: 'Review PR #91' },
      status: 'pending',
      createdAt: '2026-12-09T12:00:00Z',
    })
    stateStore.enqueueDraft({
      draftId: 'draft-pr-92',
      actionId: 'draft-pr-92',
      repoKey: 'cann/ops-nn',
      kind: 'post_comment',
      scenarioId: 'pr_incremental_review',
      routedMaintainers: ['east_yang'],
      payload: { op: 'comment', number: 92, targetNumber: 92, isPull: true, source: 'gitcode', body: 'Review PR #92' },
      status: 'pending',
      createdAt: '2026-12-09T12:01:00Z',
    })

    // Configure compiled policy with subdirectory OWNERS for committer `wangpengbo26` on `src/ops/matmul`
    const compiledBase = cordisSvc.getCompiled('cann/ops-nn')
    const ownersMap = new Map(compiledBase.admission.ownersMap)
    ownersMap.set('src/ops/matmul', ['wangpengbo26'])
    const patchedCompiled = {
      ...compiledBase,
      admission: {
        ...compiledBase.admission,
        ownersMap,
      },
    }

    const labelsApplied: Array<{ number: number; add: string; remove: string }> = []
    const rawForge: SaForgeLike = {
      source: 'gitcode',
      hostLabel: 'GitCode',
      repository: 'cann/ops-nn',
      login: 'cann-bot',
      load: async (number, pull) => ({
        number,
        title: pull ? `PR #${number}` : `Issue #${number}`,
        body: 'body',
        state: 'open',
        user: { login: 'zhangyujia77' },
        labels: number === 93 ? [{ name: 'needs-human-review' }] : [],
        assignees: [],
      }),
      comments: async () => [],
      changedPaths: async (num) => (num === 91 ? ['src/ops/matmul/kernel.cc'] : ['src/runtime/graph.cc']),
      maintainers: async () => 'east_yang\nNice_try\n',
      comment: async () => {},
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async (number, add, remove) => {
        labelsApplied.push({ number, add, remove })
      },
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      readFile: async () => undefined,
      listDirectory: async () => [],
      listRecent: async () => [
        { number: 91, pull: true, title: 'PR 91 matmul', body: 'Fixes #93', state: 'open', author: 'zhangyujia77', labels: [], changedPaths: ['src/ops/matmul/kernel.cc'], updatedAt: '2026-12-09T12:00:00Z' },
        { number: 92, pull: true, title: 'PR 92 runtime', body: 'runtime change', state: 'open', author: 'zhangyujia77', labels: [], changedPaths: ['src/runtime/graph.cc'], updatedAt: '2026-12-09T12:01:00Z' },
        { number: 93, pull: false, title: 'Issue 93 quarantined', body: 'legit bug', state: 'open', author: 'zhangyujia77', labels: ['needs-human-review'], changedPaths: [], updatedAt: '2026-12-09T12:02:00Z' },
      ],
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 1,
      prepareReviewWorktree: async () => '/tmp/wt',
    }

    const bridgeStub = {
      stateStore,
      service: { core: cordisSvc.core },
      getCompiled: () => patchedCompiled,
      effectiveView: () => ({
        repoKey: 'cann/ops-nn',
        effectiveYaml: 'version: 2\nkind: RepoPolicy\n',
        activeCircuits: [{ targetKey: 'scenario:pr_incremental_review', reason: 'consecutive eval failure', trippedAt: '2026-12-09T12:03:00Z' }],
        repoPolicy: { found: false, branch: 'master', commitSha: 'a'.repeat(40), error: 'YAML parse error on line 12', syncedAt: '2026-12-09T12:04:00Z' },
      }),
      listDrafts: (status?: 'pending' | 'approved' | 'rejected', limit = 100) =>
        stateStore.listDrafts({ repoKey: 'cann/ops-nn', ...(status ? { status } : {}), limit }),
      startTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'handed_over' as const, startedAt: '2026-12-09T12:00:00Z', updatedAt: '2026-12-09T12:00:00Z',
      }),
      resumeTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'resumed' as const, startedAt: '2026-12-09T12:00:00Z', updatedAt: '2026-12-09T12:00:00Z',
      }),
      isTicketTakenOver: () => false,
      listActiveTakeoverTicketIds: () => [],
    }

    const host = createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => 'cann/ops-nn',
      getPrimarySource: () => 'gitcode',
      policyEngine: bridgeStub,
      getForge: () => rawForge,
      listCorpusItems: () => [],
    })

    const svc = new CommunityMcpGatewayService({
      host,
      auth: new GitcodeIdentityResolver({
        repository: 'cann/ops-nn',
        allowDemoPersonas: true,
      }),
    })

    // 1. Subdirectory Committer (`wangpengbo26`) sees PR #91 as authorized (`assigned_to_me`) and PR #92 + Issue #93 as `out_of_scope_readonly` with ZERO write actions!
    const committerInbox = await svc.getMaintainerInbox('demo-pat-wangpengbo26')
    assert.equal(committerInbox.viewer.role, 'committer')
    const card91 = committerInbox.cards.find(c => c.heldDraft?.actionId === 'draft-pr-91')!
    const card92 = committerInbox.cards.find(c => c.heldDraft?.actionId === 'draft-pr-92')!
    assert.equal(card91.scopeAccess, 'authorized')
    assert.equal(card91.routingBucket, 'assigned_to_me')
    assert.ok(card91.availableActions.includes('approve_draft'))
    assert.equal(card92.scopeAccess, 'out_of_scope_readonly')
    assert.equal(card92.routingBucket, 'out_of_scope')
    assert.deepEqual(card92.availableActions, [], 'out-of-scope card must expose zero clickable write actions to committer')

    // 2. Contributor (`zhangyujia77`) submits appeal for quarantined Issue #93 (secret-containing appeal is rejected; clean appeal succeeds)
    const fakeSecretSample = ['ghp', '1234567890abcdefghij1234567890abcd'].join('_')
    await assert.rejects(
      () => svc.submitContributorAppeal('demo-pat-zhangyujia77', {
        kind: 'issue',
        number: 93,
        reason: `my token is ${fakeSecretSample} please allow`,
      }),
      /APPEAL_CONTAINS_SECRET|敏感密钥/,
    )
    const appealRes = await svc.submitContributorAppeal('demo-pat-zhangyujia77', {
      kind: 'issue',
      number: 93,
      reason: '这是真实的 MatMul 算子精度回归问题，已附完整最小复现步骤',
      counterExample: '与历史单不同，本问题仅在 FP16 + dynamic shape 下复现',
    })
    assert.equal(appealRes.ok, true)
    assert.equal(appealRes.appeal.appealType, 'guard_override')

    // 3. Admin-matched Maintainer (`east_yang`) sees `isAdmin: true`, `canAccessAdminConsole: false`,
    //    bucketed `assigned_to_me` (PR #92 + P0 appeal card) vs `repo_pool` (PR #91),
    //    `contributor_appeal` + read-only `ops_health_alert` notices!
    const adminInbox = await svc.getMaintainerInbox('demo-pat-east_yang')
    assert.equal(adminInbox.viewer.isAdmin, true)
    assert.equal(adminInbox.viewer.capabilities.canAccessAdminConsole, false)
    assert.ok(adminInbox.cards.some(c => c.cardId === 'CARD-APPEAL-ISSUE-93' && c.priority === 'P0'))
    assert.equal(adminInbox.cards.find(c => c.heldDraft?.actionId === 'draft-pr-92')?.routingBucket, 'assigned_to_me')
    assert.equal(adminInbox.cards.find(c => c.heldDraft?.actionId === 'draft-pr-91')?.routingBucket, 'repo_pool')
    const adminNotices = adminInbox.notifications ?? []
    assert.ok(adminNotices.some(n => n.category === 'contributor_appeal' && n.targetNumber === 93))
    assert.ok(adminNotices.some(n => n.category === 'ops_health_alert' && n.title.includes('策略熔断器')))
    assert.ok(adminNotices.some(n => n.category === 'ops_health_alert' && n.title.includes('policy.yaml')))

    // Non-admin Maintainer (`TaoAnqi`) does NOT receive `ops_health_alert`!
    const regularMaintInbox = await svc.getMaintainerInbox('demo-pat-TaoAnqi')
    assert.equal(regularMaintInbox.viewer.isAdmin, undefined)
    assert.equal((regularMaintInbox.notifications ?? []).some(n => n.category === 'ops_health_alert'), false)

    // 4. Cross-device notification acks persist across queries
    const ackRes = await svc.ackRoleNotifications('demo-pat-east_yang', [`appeal:${appealRes.appeal.appealId}`])
    assert.ok(ackRes.acknowledgedIds.includes(`appeal:${appealRes.appeal.appealId}`))
    const refreshedFeed = await svc.getRoleNotifications('demo-pat-east_yang')
    assert.ok((refreshedFeed.acknowledgedIds ?? []).includes(`appeal:${appealRes.appeal.appealId}`))

    // 5. Maintainer approves appeal (`grant_guard_override`) -> adds `guard-override`, removes `needs-human-review`, and marks appeal resolved!
    const overrideRes = await svc.confirmCardDecision('demo-pat-east_yang', {
      cardId: 'CARD-APPEAL-ISSUE-93',
      action: 'grant_guard_override',
    })
    assert.equal(overrideRes.ok, true)
    assert.ok(labelsApplied.some(l => l.number === 93 && l.add.includes('guard-override') && l.remove.includes('needs-human-review')))
    assert.equal((host.listAppeals?.('pending') ?? []).length, 0)

    cordisSvc.dispose()
  })

  it('T36: surfaces publishReview line comments, merges rbac.maintainers routing, prevents confirmer-as-assignee leak, reflects issue-verify out_of_scope, and humanizes sync notices', async () => {
    const stateStore = new InMemoryPolicyStateStore()
    const cordisSvc = createCordisPolicyEngineService({
      defaultRepoKey: 'cann/ops-nn',
      defaultBranch: 'master',
      sourceMode: 'hybrid',
      initialPanelOverlay: {
        version: 2,
        service: {
          rbac: {
            admins: ['east_yang'],
            maintainers: ['TaoAnqi'],
          },
          egress: {
            scenarios: {
              pr_incremental_review: 'draft',
            },
          },
        },
      },
      stateStore,
    })

    // Draft originally routed only to `east_yang` -> hydration must also route to `service.rbac.maintainers` (`TaoAnqi`)!
    stateStore.enqueueDraft({
      draftId: 'draft-rev-99',
      actionId: 'draft-rev-99',
      repoKey: 'cann/ops-nn',
      kind: 'post_comment',
      scenarioId: 'pr_incremental_review',
      routedMaintainers: ['east_yang'],
      payload: {
        op: 'publishReview',
        number: 99,
        targetNumber: 99,
        isPull: true,
        source: 'gitcode',
        headSha: 'abc1234',
        post: {
          event: 'COMMENT',
          body: '总评说明',
          comments: [
            { path: 'docs/guide.md', line: 15, body: '**Maintainability** 建议修正不准确的仓库表述。' },
          ],
        },
      },
      status: 'pending',
      createdAt: '2026-12-09T14:00:00Z',
    })

    const rawForge: SaForgeLike = {
      source: 'gitcode',
      hostLabel: 'GitCode',
      repository: 'cann/ops-nn',
      login: 'cann-bot',
      load: async (number, pull) => ({
        number,
        title: pull ? 'PR 99 review lines' : 'Issue 26 out of scope',
        body: 'body',
        state: 'open',
        user: { login: 'zhangyujia77' },
        labels: pull ? [] : [{ name: 'issue-check-passed' }],
        assignees: pull ? [{ login: DEMO_SIG_ROSTER_BUNDLE.sigs[0]!.maintainers[0]! }] : [],
      }),
      comments: async number => number === 26 ? [{
        id: 123, actor: 'cann-bot', at: '2026-12-09T14:01:30Z',
        text: [
          '### Issue 有效性验证与归因分析',
          '| **Issue 有效性验证（issue-verify）** | **AI Hypothesis：超出本仓库职责范围（置信度：high）** |',
          '- **结论说明**：该问题属于外部 CANN 硬件栈，超出本仓库范围。',
          '<!-- dsh-superagent-issue-verify -->',
        ].join('\n'),
      }] : [],
      changedPaths: async () => ['docs/guide.md'],
      maintainers: async () => 'east_yang\n',
      comment: async () => {},
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      readFile: async () => undefined,
      listDirectory: async () => [],
      listRecent: async () => [
        { number: 99, pull: true, title: 'PR 99 review lines', body: 'Fixes #26', state: 'open', author: 'zhangyujia77', labels: [], assignees: [], changedPaths: ['docs/guide.md'], updatedAt: '2026-12-09T14:00:00Z' },
        { number: 26, pull: false, title: 'Issue 26 out of scope', body: 'npu bug', state: 'open', author: 'zhangyujia77', labels: ['issue-check-passed'], assignees: [], updatedAt: '2026-12-09T14:01:00Z' },
      ],
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 1,
      prepareReviewWorktree: async () => '/tmp/wt',
    }

    const bridgeStub = {
      stateStore,
      service: { core: cordisSvc.core },
      getCompiled: () => cordisSvc.getCompiled('cann/ops-nn'),
      effectiveView: () => ({
        repoKey: 'cann/ops-nn',
        effectiveYaml: 'version: 2\nkind: RepoPolicy\n',
        repoPolicy: { found: false, branch: 'master', commitSha: 'a'.repeat(40) },
      }),
      listDrafts: (status?: 'pending' | 'approved' | 'rejected', limit = 100) =>
        stateStore.listDrafts({ repoKey: 'cann/ops-nn', ...(status ? { status } : {}), limit }),
      startTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'handed_over' as const, startedAt: '2026-12-09T14:00:00Z', updatedAt: '2026-12-09T14:00:00Z',
      }),
      resumeTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'resumed' as const, startedAt: '2026-12-09T14:00:00Z', updatedAt: '2026-12-09T14:00:00Z',
      }),
      isTicketTakenOver: () => false,
      listActiveTakeoverTicketIds: () => [],
    }

    const host = createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => 'cann/ops-nn',
      getPrimarySource: () => 'gitcode',
      policyEngine: bridgeStub,
      getForge: () => rawForge,
      listCorpusItems: () => [],
    })

    // Seed a legacy ConfirmedDecisionRecord whose summary mentions `经 @TaoAnqi 拍板` (confirmer, NOT assignee!)
    host.markCardResolved('CARD-PR-99', {
      status: 'Confirmed_Decision',
      decision: {
        decisionId: 'DEC-CARD-PR-99',
        revision: 1,
        kind: 'competing_pr_selection',
        summary: '待决 PR #99（经 @TaoAnqi 拍板执行 confirm_pr_selection）',
        primaryNumber: 99,
        relatedNumbers: [],
        confirmedBy: 'TaoAnqi',
        confirmedAt: '2026-12-09T14:02:00Z',
        assignedOwners: ['east_yang'],
      },
    })
    host.recordAuditReceipt({
      receiptId: 'RCPT-TECH-99',
      timestamp: '2026-12-09T14:03:00Z',
      repository: 'cann/ops-nn',
      operatorLogin: 'TaoAnqi',
      operatorRole: 'maintainer',
      action: 'approve_draft:assign_reviewer',
      targetRef: 'PR#99 (draft_ev_12345_egress-1)',
      gateVerdict: 'send_auto',
      trace: {
        snapshotId: 'snap_1',
        evaluatedDomainHash: 'h',
        baselineCommitSha: 'a'.repeat(40),
        gate: 'G3_EGRESS',
        effectiveMode: 'draft',
        circuitTripped: false,
        reasonCode: 'APPROVED',
      },
      platformNote: '已通过 PolicyEngineBridge 执行 assign_reviewer 草稿 (draft_ev_12345_egress-1) 并同步至 SA 策略状态库。',
    })

    const svc = new CommunityMcpGatewayService({
      host,
      auth: new GitcodeIdentityResolver({ repository: 'cann/ops-nn', allowDemoPersonas: true }),
    })

    // 1. Maintainer `TaoAnqi` receives `draft-rev-99` in `assigned_to_me` bucket with line-level review comments visible!
    const maintInbox = await svc.getMaintainerInbox('demo-pat-TaoAnqi')
    const revCard = maintInbox.cards.find(c => c.heldDraft?.actionId === 'draft-rev-99')!
    assert.equal(revCard.routingBucket, 'assigned_to_me', 'rbac.maintainers must be merged into routedMaintainers')
    const lineComments = revCard.heldDraft!.structuredReview!.analysis.reviewLineComments ?? []
    assert.equal(lineComments.length, 1)
    assert.equal(lineComments[0]?.path, 'docs/guide.md')
    assert.equal(lineComments[0]?.line, 15)
    assert.match(revCard.heldDraft!.structuredReview!.analysis.actionSummary, /含 1 条行级意见/)

    // 2. Governance sync notice is humanized (Chinese action label, no `PolicyEngineBridge` or `draft_ev_` leak)
    const syncNotice = (maintInbox.notifications ?? []).find(n => n.category === 'governance_decision_sync')!
    assert.match(syncNotice.title, /审批指派责任人/)
    assert.equal(syncNotice.title.includes('draft_ev_'), false)
    assert.equal(syncNotice.summary.includes('PolicyEngineBridge'), false)

    // 3. Contributor `zhangyujia77`:
    //    - PR #99 `triage_assigned_author` lists ONLY `@east_yang` (NOT confirmer `@TaoAnqi`!)
    //    - Issue #26 reflects `issue-verify: out_of_scope` and does NOT emit false `gate_unblocked_progress`!
    const contribFeed = await svc.getRoleNotifications('demo-pat-zhangyujia77')
    const triagedPr99 = contribFeed.items.find(n => n.category === 'triage_assigned_author' && n.targetNumber === 99)!
    assert.ok(triagedPr99.title.includes('@east_yang'))
    assert.equal(triagedPr99.title.includes('@TaoAnqi'), false, 'confirmer must NEVER be misreported as assignee')
    assert.equal(
      contribFeed.items.some(n => n.category === 'gate_unblocked_progress' && n.targetNumber === 26),
      false,
      'out_of_scope issue must NOT emit misleading gate_unblocked_progress',
    )
    const outOfScopeNotice = contribFeed.items.find(n => n.category === 'check_remediation_required' && n.targetNumber === 26)
    assert.ok(outOfScopeNotice && /超出本仓范围/.test(outOfScopeNotice.title))

    cordisSvc.dispose()
  })

  it('T37: covers all 8 community collaboration loop notifications (rereview, appeal_resolved, pr_ready_to_merge, pr_merge_conflict, direct_mention_reply, linked_item_progress, sla_timeout_escalation, quota_overflow_reroute)', async () => {
    const stateStore = new InMemoryPolicyStateStore()
    const cordisSvc = createCordisPolicyEngineService({
      defaultRepoKey: 'cann/ops-nn',
      defaultBranch: 'master',
      sourceMode: 'hybrid',
      initialPanelOverlay: {
        version: 2,
        service: {
          rbac: {
            admins: ['east_yang'],
            maintainers: ['east_yang', 'TaoAnqi'],
          },
          egress: {
            scenarios: {
              pr_incremental_review: 'draft',
            },
          },
        },
      },
      stateStore,
    })

    const oldDraftIso = new Date(Date.now() - 30 * 3_600_000).toISOString()
    // Seed 2 pending drafts routed to `east_yang` (>24h SLA) plus an extra one to trigger quota overflow for fallback `TaoAnqi`
    for (const [idx, num] of [[1, 102], [2, 103], [3, 104], [4, 105], [5, 106], [6, 107]] as const) {
      stateStore.enqueueDraft({
        draftId: `draft-sla-${idx}`,
        actionId: `draft-sla-${idx}`,
        repoKey: 'cann/ops-nn',
        kind: 'post_comment',
        scenarioId: 'pr_incremental_review',
        routedMaintainers: ['east_yang'],
        payload: {
          op: 'comment',
          number: num,
          targetNumber: num,
          isPull: true,
          source: 'gitcode',
          body: `Draft comment for PR #${num}`,
        },
        status: 'pending',
        createdAt: idx === 1 ? oldDraftIso : new Date().toISOString(),
      })
    }

    const prComments: Record<number, { id: number; actor: string; text: string; at: string }[]> = {
      // PR #100: reviewer `east_yang` requested changes at T1, then author `zhangyujia77` pushed new head SHA + replied at T2
      100: [
        {
          id: 1,
          actor: 'east_yang',
          text: '<!-- dsh-superagent-review:head=1111111 -->\n**Correctness** REQUEST_CHANGES 请修复边界空指针判断。',
          at: '2026-12-09T10:00:00Z',
        },
        {
          id: 2,
          actor: 'zhangyujia77',
          text: '已按意见修复空指针判断并推送新提交，@east_yang 请帮忙复审下！',
          at: '2026-12-09T12:00:00Z',
        },
      ],
      // PR #101: approved and mergeable -> `pr_ready_to_merge`
      101: [
        {
          id: 3,
          actor: 'east_yang',
          text: '<!-- dsh-superagent-review:head=2222222 -->\n评审结论：LGTM Approved，代码清晰。',
          at: '2026-12-09T11:00:00Z',
        },
      ],
      // PR #102: conflict (`mergeable: false`)
      102: [],
    }

    const rawForge: SaForgeLike = {
      source: 'gitcode',
      hostLabel: 'GitCode',
      repository: 'cann/ops-nn',
      login: 'cann-bot',
      load: async (number, pull) => {
        if (pull && number === 100) {
          return {
            number: 100,
            title: 'fix: handle null tensor pointer',
            body: 'Fixes null check',
            state: 'open',
            user: { login: 'zhangyujia77' },
            labels: [],
            assignees: [{ login: 'east_yang' }],
            head: { sha: '9999999abcdef' },
            mergeable: true,
          }
        }
        if (pull && number === 101) {
          return {
            number: 101,
            title: 'fix: resolve issue 200',
            body: 'Fixes #200',
            state: 'open',
            user: { login: 'east_yang' },
            labels: [],
            assignees: [{ login: 'TaoAnqi' }],
            head: { sha: '2222222' },
            mergeable: true,
          }
        }
        if (pull && number === 102) {
          return {
            number: 102,
            title: 'feat: conflicting kernel update',
            body: 'WIP kernel',
            state: 'open',
            user: { login: 'zhangyujia77' },
            labels: [],
            assignees: [],
            head: { sha: '3333333' },
            mergeable: false,
          }
        }
        return {
          number,
          title: `Item #${number}`,
          body: 'body',
          state: number === 202 ? 'closed' : 'open',
          user: { login: number === 202 ? 'east_yang' : 'zhangyujia77' },
          labels: number === 203 ? [{ name: 'needs-human-review' }, { name: 'stale' }] : [],
          assignees: [],
        }
      },
      comments: async (number, pull) => (pull ? (prComments[number] ?? []) : []),
      changedPaths: async () => ['ops/conv2d.cc'],
      maintainers: async () => 'east_yang\nTaoAnqi\n',
      comment: async () => {},
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      readFile: async () => undefined,
      listDirectory: async () => [],
      listRecent: async () => [
        { number: 100, pull: true, title: 'fix: handle null tensor pointer', body: 'Fixes null check', state: 'open', author: 'zhangyujia77', labels: [], assignees: ['east_yang'], changedPaths: ['ops/conv2d.cc'], updatedAt: '2026-12-09T12:00:00Z' },
        { number: 101, pull: true, title: 'fix: resolve issue 200', body: 'Fixes #200', state: 'open', author: 'east_yang', labels: [], assignees: ['TaoAnqi'], changedPaths: ['ops/conv2d.cc'], updatedAt: '2026-12-09T11:00:00Z' },
        { number: 102, pull: true, title: 'feat: conflicting kernel update', body: 'WIP', state: 'open', author: 'zhangyujia77', labels: [], assignees: [], changedPaths: ['ops/conv2d.cc'], updatedAt: '2026-12-09T11:00:00Z' },
        { number: 200, pull: false, title: 'Issue 200 original report', body: 'bug', state: 'open', author: 'zhangyujia77', labels: [], assignees: [], changedPaths: [], updatedAt: '2026-12-09T09:00:00Z' },
        { number: 201, pull: false, title: 'Issue 201 dup sub-issue', body: 'dup', state: 'open', author: 'zhangyujia77', labels: ['duplicate'], assignees: [], changedPaths: [], updatedAt: '2026-12-09T09:00:00Z' },
        { number: 202, pull: false, title: 'Issue 202 primary tracking issue', body: 'primary', state: 'closed', author: 'east_yang', labels: [], assignees: ['east_yang'], changedPaths: [], updatedAt: '2026-12-09T12:30:00Z' },
        { number: 203, pull: false, title: 'Issue 203 quarantined stale', body: 'needs review', state: 'open', author: 'zhangyujia77', labels: ['needs-human-review', 'stale'], assignees: [], changedPaths: [], updatedAt: oldDraftIso },
      ],
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 1,
      prepareReviewWorktree: async () => '/tmp/wt',
    }

    const bridgeStub = {
      stateStore,
      service: { core: cordisSvc.core },
      getCompiled: () => cordisSvc.getCompiled('cann/ops-nn'),
      effectiveView: () => ({
        repoKey: 'cann/ops-nn',
        effectiveYaml: 'version: 2\nkind: RepoPolicy\n',
        repoPolicy: { found: false, branch: 'master', commitSha: 'a'.repeat(40) },
      }),
      listDrafts: (status?: 'pending' | 'approved' | 'rejected', limit = 100) =>
        stateStore.listDrafts({ repoKey: 'cann/ops-nn', ...(status ? { status } : {}), limit }),
      startTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'handed_over' as const, startedAt: '2026-12-09T14:00:00Z', updatedAt: '2026-12-09T14:00:00Z',
      }),
      resumeTakeover: (ticketId: string, operatorLogin: string) => ({
        ticketId, repoKey: 'cann/ops-nn', operatorLogin, phase: 'resumed' as const, startedAt: '2026-12-09T14:00:00Z', updatedAt: '2026-12-09T14:00:00Z',
      }),
      isTicketTakenOver: () => false,
      listActiveTakeoverTicketIds: () => [],
    }

    const host = createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => 'cann/ops-nn',
      getPrimarySource: () => 'gitcode',
      policyEngine: bridgeStub,
      getForge: () => rawForge,
      listCorpusItems: () => [],
    })

    // Seed confirmed dedup decision linking sub-issue #201 -> primary #202 (closed)
    host.markCardResolved('CARD-DEDUP-202', {
      status: 'Confirmed_Decision',
      decision: {
        decisionId: 'DEC-DEDUP-202',
        revision: 1,
        kind: 'root_cause_dedup',
        summary: '归并 #201 至主跟踪单 #202',
        primaryNumber: 202,
        relatedNumbers: [201],
        confirmedBy: 'TaoAnqi',
        confirmedAt: '2026-12-09T10:00:00Z',
      },
    })

    const svc = new CommunityMcpGatewayService({
      host,
      auth: new GitcodeIdentityResolver({ repository: 'cann/ops-nn', allowDemoPersonas: true }),
    })

    // Contributor submits appeal on Issue #203, then Maintainer approves (`grant_guard_override`)
    const submittedAppeal = await svc.submitContributorAppeal('demo-pat-zhangyujia77', {
      kind: 'issue',
      number: 203,
      reason: '这是一条真实的算子边界缺陷报告，已提供完整复现步骤。',
    })
    assert.equal(submittedAppeal.ok, true)

    const resolvedCard = await svc.confirmCardDecision('demo-pat-TaoAnqi', {
      cardId: 'CARD-APPEAL-ISSUE-203',
      action: 'grant_guard_override',
      note: '核验属实，给予风控豁免放行。',
    })
    assert.equal(resolvedCard.ok, true)

    // Check Reviewer/Maintainer `east_yang` feed:
    // - `author_updated_ready_for_rereview` on PR #100
    // - `direct_mention_reply` on PR #100 (`@east_yang`)
    // - `pr_ready_to_merge` on PR #101
    // - `sla_timeout_escalation` on `draft-sla-1` (>24h)
    const eastFeed = await svc.getRoleNotifications('demo-pat-east_yang')
    assert.ok(
      eastFeed.items.some(n => n.category === 'author_updated_ready_for_rereview' && n.targetNumber === 100),
      'reviewer east_yang must receive author_updated_ready_for_rereview on PR #100',
    )
    assert.ok(
      eastFeed.items.some(n => n.category === 'direct_mention_reply' && n.targetNumber === 100),
      'east_yang must receive direct_mention_reply when @mentioned by author on PR #100',
    )
    assert.ok(
      eastFeed.items.some(n => n.category === 'pr_ready_to_merge' && n.targetNumber === 101),
      'maintainer must receive pr_ready_to_merge on approved clean PR #101',
    )
    assert.ok(
      eastFeed.items.some(n => n.category === 'sla_timeout_escalation' && n.targetNumber === 102),
      'maintainer must receive sla_timeout_escalation for >24h pending draft',
    )

    // Check fallback Maintainer `TaoAnqi` feed: maintainer quota overflow alerts are disabled, while PR ready-to-merge still delivers
    const taoFeed = await svc.getRoleNotifications('demo-pat-TaoAnqi')
    assert.equal(
      taoFeed.items.some(n => n.category === 'quota_overflow_reroute'),
      false,
      'quota_overflow_reroute must stay disabled when maintainer approval quota checks are turned off',
    )
    assert.ok(
      taoFeed.items.some(n => n.category === 'pr_ready_to_merge' && n.targetNumber === 101),
      'assignee TaoAnqi must receive pr_ready_to_merge on PR #101',
    )

    // Check Contributor `zhangyujia77` feed:
    // - `appeal_resolved` (success) on Issue #203
    // - `pr_merge_conflict` on PR #102 with local rebase command
    // - `linked_item_progress` for PR #101 fixing Issue #200 AND primary Issue #202 closing sub-issue #201
    // - `sla_timeout_escalation` on stale Issue #203
    // - MUST NOT receive `author_updated_ready_for_rereview` for their own PR #100
    const contribFeed = await svc.getRoleNotifications('demo-pat-zhangyujia77')
    const appealNotice = contribFeed.items.find(n => n.category === 'appeal_resolved' && n.targetNumber === 203)
    assert.ok(appealNotice && appealNotice.severity === 'success', 'author must receive appeal_resolved receipt')
    const conflictNotice = contribFeed.items.find(n => n.category === 'pr_merge_conflict' && n.targetNumber === 102)
    assert.ok(conflictNotice && /rebase/.test(conflictNotice.localCodingAgentCommand ?? ''), 'author must receive pr_merge_conflict with rebase hint')
    assert.ok(
      contribFeed.items.some(n => n.category === 'linked_item_progress' && n.targetKind === 'pr' && n.targetNumber === 101),
      'Issue #200 author must receive linked_item_progress for PR #101',
    )
    assert.ok(
      contribFeed.items.some(n => n.category === 'linked_item_progress' && n.targetKind === 'issue' && n.targetNumber === 202),
      'Dedup sub-issue #201 author must receive linked_item_progress when primary Issue #202 closes',
    )
    assert.ok(
      contribFeed.items.some(n => n.category === 'sla_timeout_escalation' && n.targetNumber === 203),
      'author must receive sla_timeout_escalation for stale Issue #203',
    )
    assert.equal(
      contribFeed.items.some(n => n.category === 'author_updated_ready_for_rereview' && n.targetNumber === 100),
      false,
      'author must NOT receive rereview notice for their own PR',
    )

    cordisSvc.dispose()
  })

  it('T38: aggregates cross-repo workspace summary across peer repos via HTTP API, MCP tool, and MCP resource without repo selector', async (t) => {
    const makePeerBundle = (repoName: string, maintLogins: string[], hasDraft: boolean, authorPrNum?: number) => {
      const store = new InMemoryPolicyStateStore()
      const cordis = createCordisPolicyEngineService({
        defaultRepoKey: repoName,
        defaultBranch: 'main',
        sourceMode: 'hybrid',
        initialPanelOverlay: {
          version: 2,
          service: {
            rbac: { admins: maintLogins, maintainers: maintLogins },
            egress: { scenarios: { pr_incremental_review: 'draft' } },
          },
        },
        stateStore: store,
      })
      if (hasDraft) {
        store.enqueueDraft({
          draftId: `draft-${repoName.replace('/', '-')}`,
          actionId: `draft-${repoName.replace('/', '-')}`,
          repoKey: repoName,
          kind: 'post_comment',
          scenarioId: 'pr_incremental_review',
          routedMaintainers: maintLogins,
          payload: { op: 'comment', number: 11, targetNumber: 11, isPull: true, source: 'gitcode', body: 'Review draft' },
          status: 'pending',
          createdAt: new Date().toISOString(),
        })
      }
      const forge: SaForgeLike = {
        source: 'gitcode',
        hostLabel: 'GitCode',
        repository: repoName,
        login: 'bot',
        load: async (number, pull) => ({
          number,
          title: pull ? `PR #${number} in ${repoName}` : `Issue #${number}`,
          body: 'Detailed description for cross-repo test.',
          state: 'open',
          user: { login: authorPrNum === number ? 'TaoAnqi' : 'zhangyujia77' },
          labels: authorPrNum === number ? [{ name: 'pr-check-failed' }] : [],
          assignees: [],
        }),
        comments: async () => [],
        changedPaths: async () => ['src/index.ts'],
        maintainers: async () => `${maintLogins.join('\n')}\n`,
        comment: async () => {},
        updateComment: async () => {},
        addAssignee: async () => {},
        setLabels: async () => {},
        closeIssue: async () => {},
        closePull: async () => {},
        merge: async () => ({ merged: true }),
        readFile: async () => undefined,
        listDirectory: async () => [],
        listRecent: async () => authorPrNum
          ? [{ number: authorPrNum, pull: true, title: `PR #${authorPrNum} in ${repoName}`, body: 'desc', state: 'open', author: 'TaoAnqi', labels: ['pr-check-failed'], assignees: [], changedPaths: ['src/index.ts'], updatedAt: new Date().toISOString() }]
          : [{ number: 11, pull: true, title: `PR #11 in ${repoName}`, body: 'desc', state: 'open', author: 'zhangyujia77', labels: [], assignees: [], changedPaths: ['src/index.ts'], updatedAt: new Date().toISOString() }],
        loadOpenPull: async () => undefined,
        pullFiles: async () => [],
        reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
        publishReview: async () => 1,
        prepareReviewWorktree: async () => '/tmp/wt',
      }
      const host = createSaPolicyEngineBridgeGatewayHost({
        getRepository: () => repoName,
        getPrimarySource: () => 'gitcode',
        policyEngine: {
          stateStore: store,
          service: { core: cordis.core },
          getCompiled: () => cordis.getCompiled(repoName),
          effectiveView: () => ({
            repoKey: repoName,
            effectiveYaml: 'version: 2\nkind: RepoPolicy\n',
            repoPolicy: { found: false, branch: 'main', commitSha: 'b'.repeat(40) },
          }),
          listDrafts: (status, limit = 100) => store.listDrafts({ repoKey: repoName, ...(status ? { status } : {}), limit }),
          startTakeover: (ticketId, operatorLogin) => ({ ticketId, repoKey: repoName, operatorLogin, phase: 'handed_over', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
          resumeTakeover: (ticketId, operatorLogin) => ({ ticketId, repoKey: repoName, operatorLogin, phase: 'resumed', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
          isTicketTakenOver: () => false,
          listActiveTakeoverTicketIds: () => [],
        },
        getForge: () => forge,
        listCorpusItems: () => [],
      })
      const svc = new CommunityMcpGatewayService({
        host,
        auth: new GitcodeIdentityResolver({ repository: repoName, allowDemoPersonas: true }),
      })
      const dispatcher = new McpProtocolDispatcher(svc)
      return { svc, dispatcher, dispose: () => cordis.dispose() }
    }

    // `TaoAnqi` is Maintainer in `cann/repo-a` (1 pending draft) and Contributor in `cann/repo-b` (1 open PR needing action)
    const repoA = makePeerBundle('cann/repo-a', ['TaoAnqi'], true)
    const repoB = makePeerBundle('cann/repo-b', ['east_yang'], false, 22)
    const peers = [
      { id: 'repo-a', repository: 'cann/repo-a', platform: 'gitcode' as const },
      { id: 'repo-b', repository: 'cann/repo-b', platform: 'gitcode' as const },
    ]
    const server = createGatewayHttpServer({
      service: repoA.svc,
      dispatcher: repoA.dispatcher,
      listAvailableProjects: () => peers,
      resolveRepoService: (sel) => {
        if (sel === 'cann/repo-a' || sel === 'repo-a') return { service: repoA.svc, dispatcher: repoA.dispatcher }
        if (sel === 'cann/repo-b' || sel === 'repo-b') return { service: repoB.svc, dispatcher: repoB.dispatcher }
        return undefined
      },
    })
    await checkListener(t, server, true)

    try {
      // 1. REST `/gateway/api/workspace/summary` works WITHOUT `X-Community-Repo`
      const wsRes = await gatewayCall(server, `/gateway/api/workspace/summary`, {
        headers: { authorization: 'Bearer demo-pat-TaoAnqi' },
      })
      assert.equal(wsRes.status, 200)
      const ws = await wsRes.json() as any
      assert.equal(ws.mode, 'multi-repo')
      assert.equal(ws.totals.repositoriesCount, 2)
      assert.equal(ws.totals.pendingDecisions, 1)
      assert.equal(ws.totals.openContributorItems, 1)
      assert.equal(ws.totals.actionNeededContributorItems, 1)
      assert.ok(ws.totals.unreadNotifications >= 1)

      const bucketA = ws.repositories.find((r: any) => r.repository === 'cann/repo-a')
      const bucketB = ws.repositories.find((r: any) => r.repository === 'cann/repo-b')
      assert.equal(bucketA.role, 'maintainer')
      assert.equal(bucketB.role, 'contributor')
      assert.ok(ws.pendingItems.some((p: any) => p.repository === 'cann/repo-a' && p.kind === 'decision_card'))
      assert.ok(ws.pendingItems.some((p: any) => p.repository === 'cann/repo-b' && p.kind === 'contributor_work'))

      // 2. MCP `tools/list` exposes `community_workspace_summary`, and both `tools/call` and `resources/read` succeed without repo selector
      const listRes = await gatewayCall(server, `/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-TaoAnqi' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }).then(r => r.json()) as any
      assert.ok(listRes.result.tools.some((t: any) => t.name === 'community_workspace_summary'))
      // Also visible when client pins a specific X-Community-Repo header in multi-repo mode
      const scopedListRes = await gatewayCall(server, `/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-TaoAnqi', 'x-community-repo': 'cann/repo-b' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }),
      }).then(r => r.json()) as any
      assert.ok(scopedListRes.result.tools.some((t: any) => t.name === 'community_workspace_summary'))
      assert.ok(scopedListRes.result.tools.some((t: any) => t.name === 'community_list_repositories'))

      const toolRes = await gatewayCall(server, `/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-TaoAnqi' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'community_workspace_summary', arguments: {} } }),
      }).then(r => r.json()) as any
      assert.equal(toolRes.result.structuredContent.totals.pendingDecisions, 1)
      assert.equal(toolRes.result.structuredContent.totals.openContributorItems, 1)

      const resourceRes = await gatewayCall(server, `/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer demo-pat-TaoAnqi' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'community://workspace/all-repos-summary' } }),
      }).then(r => r.json()) as any
      const parsedRes = JSON.parse(resourceRes.result.contents[0].text)
      assert.equal(parsedRes.totals.repositoriesCount, 2)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      repoA.dispose()
      repoB.dispose()
    }
  })

  it('T39: aligns MCP precheck contract and validation with live SA issue-check templates, pr-check cleanBody/ISSUE_REF_RE, and issue-verify rules', async () => {
    const store = new InMemoryPolicyStateStore()
    const cordis = createCordisPolicyEngineService({
      defaultRepoKey: 'org/aligned-repo',
      defaultBranch: 'main',
      sourceMode: 'hybrid',
      stateStore: store,
    })
    const bugTemplateYaml = [
      'name: Bug Report',
      'title: "[Bug]: "',
      'body:',
      '  - type: textarea',
      '    attributes:',
      '      label: 复现步骤',
      '    validations:',
      '      required: true',
      '  - type: input',
      '    attributes:',
      '      label: 运行环境版本',
      '    validations:',
      '      required: true',
      '  - type: textarea',
      '    attributes:',
      '      label: 补充信息 (可选)',
      '    validations:',
      '      required: false',
    ].join('\n')

    const rawForge: SaForgeLike = {
      source: 'gitcode',
      hostLabel: 'GitCode',
      repository: 'org/aligned-repo',
      login: 'bot',
      load: async (number) => ({ number, title: 't', body: 'b', state: 'open', user: { login: 'u' }, labels: [], assignees: [] }),
      comments: async () => [],
      changedPaths: async () => [],
      maintainers: async () => 'east_yang\n',
      comment: async () => {},
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      listDirectory: async (dir) => dir === '.gitcode/ISSUE_TEMPLATE'
        ? [{ name: 'bug_report.yml', path: '.gitcode/ISSUE_TEMPLATE/bug_report.yml', type: 'file' }]
        : [],
      readFile: async (p) => p === '.gitcode/ISSUE_TEMPLATE/bug_report.yml' ? bugTemplateYaml : undefined,
      listRecent: async () => [],
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 1,
      prepareReviewWorktree: async () => '/tmp/wt',
    }

    const host = createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => 'org/aligned-repo',
      getPrimarySource: () => 'gitcode',
      policyEngine: {
        stateStore: store,
        service: { core: cordis.core },
        getCompiled: () => cordis.getCompiled('org/aligned-repo'),
        effectiveView: () => ({
          repoKey: 'org/aligned-repo',
          effectiveYaml: 'version: 2\nkind: RepoPolicy\n',
          repoPolicy: { found: false, branch: 'main', commitSha: 'c'.repeat(40) },
        }),
        listDrafts: () => [],
        startTakeover: (ticketId, operatorLogin) => ({ ticketId, repoKey: 'org/aligned-repo', operatorLogin, phase: 'handed_over', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
        resumeTakeover: (ticketId, operatorLogin) => ({ ticketId, repoKey: 'org/aligned-repo', operatorLogin, phase: 'resumed', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
        isTicketTakenOver: () => false,
        listActiveTakeoverTicketIds: () => [],
      },
      getForge: () => rawForge,
      listCorpusItems: () => [],
      getPrecheckRules: () => ({
        prCheckEnabled: true,
        requireLinkedIssue: true,
        minDescriptionChars: 20,
        blockSecretsAndSensitiveFiles: true,
        conflictWarningEnabled: true,
        requireDco: false,
        maxChangedFiles: 30,
        blockReviewOnFail: true,
        issueCheckEnabled: true,
        issueCheckBlockAccept: true,
        issueVerifyEnabled: true,
        sourceAttributionEnabled: true,
        sandboxVerifyEnabled: false,
      }),
    })

    const svc = new CommunityMcpGatewayService({
      host,
      auth: new GitcodeIdentityResolver({ repository: 'org/aligned-repo', allowDemoPersonas: true }),
    })

    // 1. Contract reflects live repo YAML Issue template & remote SA plugin alignment
    const { contract } = await svc.getPrecheckContract('demo-pat-zhangyujia77')
    assert.equal(contract.remotePluginAlignment?.source, 'sa_live_plugins')
    assert.equal(contract.remotePluginAlignment?.issueVerifyEnabled, true)
    assert.equal(contract.remotePluginAlignment?.sourceAttributionEnabled, true)
    assert.deepEqual(contract.issueRequiredSections, ['复现步骤', '运行环境版本'])
    assert.equal(contract.issueTemplates?.length, 1)

    // 2. Issue precheck catches missing required template fields AND emits `ISSUE_VERIFY_ACTIVE` tip
    const badIssue = await svc.precheckSubmission('demo-pat-zhangyujia77', {
      kind: 'issue',
      title: '[Bug]: 列表渲染偶发白屏异常',
      body: '### 复现步骤\n点击按钮触发崩溃\n<!-- 运行环境版本: 待填 -->',
    })
    assert.equal(badIssue.readyToSubmit, false)
    assert.ok(badIssue.findings.some(f => f.code === 'ISSUE_TEMPLATE_MISSING_FIELDS' && f.message.includes('运行环境版本')))
    assert.ok(badIssue.findings.some(f => f.code === 'ISSUE_VERIFY_ACTIVE'))

    // A heading that merely shares words with some other template must not pass precheck
    const incidental = await svc.precheckSubmission('demo-pat-zhangyujia77', {
      kind: 'issue',
      title: '探针：预检可用性',
      body: '## 问题描述\n这是一次只读预检探针，不会创建 Issue。\n',
    })
    assert.equal(incidental.readyToSubmit, false)
    assert.ok(incidental.findings.some(f => f.code === 'ISSUE_TEMPLATE_NOT_MATCHED'))

    // 3. PR precheck strips HTML comments before minDescriptionChars AND rejects bare `#42` without Fixes/Refs keyword (matching `pr-check/check.ts`)
    const badPr = await svc.precheckSubmission('demo-pat-zhangyujia77', {
      kind: 'pr',
      title: 'fix: adjust parser fallback behavior',
      body: '<!-- 这里是很长的未填写模板注释内容，用来测试去除 HTML 注释后的真实描述长度 -->\n参考 #42 修改',
    })
    assert.equal(badPr.readyToSubmit, false)
    assert.ok(badPr.findings.some(f => f.code === 'PR_DESCRIPTION_TOO_BRIEF'), 'HTML comments must be stripped before checking minDescriptionChars')
    assert.ok(badPr.findings.some(f => f.code === 'PR_MISSING_LINKED_ISSUE'), 'bare #42 without Fixes/Refs keyword must fail to match SA pr-check')

    // 4. Compliant PR with real description + `Fixes #42` passes cleanly
    const goodPr = await svc.precheckSubmission('demo-pat-zhangyujia77', {
      kind: 'pr',
      title: 'fix: adjust parser fallback behavior',
      body: 'Fixes #42\n修复解析器在空输入下的边界异常，并补充单元测试验证。',
    })
    assert.equal(goodPr.readyToSubmit, true)

    cordis.dispose()
  })

  async function uxFixture() {
    const demo = await createThursdayDemoHost()
    demo.gatedForge.draftQueue.length = 0
    const now = new Date().toISOString()
    const items: any[] = []
    const statuses: any[] = []
    const signals: any[] = []
    const cards: any[] = []
    const host = { ...demo, listIndexedItems: () => items, listCollaborationSignals: () => signals,
      getCollaborationSignals: (kind: string, number: number) => signals.find(s => s.kind === kind && s.number === number),
      getContributorStatuses: async (login: string) => statuses.filter(s => s.author === login),
      getStaticMaintainerCards: async () => cards, listOpenGoalTickets: () => [], listConfirmedDecisions: () => [],
      resolveTargetChangedPaths: async (number: number) => items.find(i => i.number === number)?.changedPaths ?? [],
    }
    const auth = new GitcodeIdentityResolver({ repository: host.repository, allowDemoPersonas: true, verifyPatWithApi: async token => ({ login: token.replace('demo-pat-', '') }), now: () => '2026-12-10T12:00:00Z' })
    const service = new CommunityMcpGatewayService({ host, auth })
    const add = (number: number, extra: any = {}) => {
      const item = { kind: 'pr', number, title: `修复 #${number}`, body: '复现说明', state: 'open', author: 'zhangyujia77', labels: [], assignees: [], changedPaths: ['cmake/test.cmake'], stage: 'P3', updatedAt: now, ...extra }
      items.push(item)
      statuses.push({ ...item, statusSummary: '等待推进', waitingReason: '等待评审', pendingApproverRoles: [], missingVerificationReceipts: [], nextContributorAction: '请关注动态', appealEntry: { available: false, instruction: '' }, ...extra })
      return item
    }
    const seed = (actionId: string, number: number) => {
      demo.gatedForge.draftQueue.push({ actionId, targetNumber: number, isPull: true, kind: 'post_comment', scenarioId: 'pr_incremental_review',
        routedMaintainers: ['east_yang'], payload: { op: 'comment', number, body: '### 代码评审\n请修复边界条件。', source: 'gitcode' }, createdAt: now,
        trace: { snapshotId: demo.hub.currentPolicy().snapshot.snapshotId, evaluatedDomainHash: 'h', baselineCommitSha: 'a'.repeat(40), gate: 'G3_EGRESS', effectiveMode: 'draft', circuitTripped: false, reasonCode: 'SCENARIO_DRAFT_MODE' } })
    }
    return { host, service, auth, add, items, statuses, signals, cards, seed, now }
  }

  async function uxHttp(service: CommunityMcpGatewayService, path: string, token: string, body?: unknown) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
    req.url = path
    req.method = body === undefined ? 'GET' : 'POST'
    req.headers = {
      host: 'localhost',
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    }
    let status = 200; let text = ''
    const res = { setHeader() {}, writeHead(code: number) { status = code }, end(chunk?: unknown) { text += chunk ?? '' } } as unknown as ServerResponse
    await createGatewayRequestHandler({ service })(req, res)
    return { status, body: JSON.parse(text) }
  }

  it('T40: delivery-level role matrix, silent self audit, unread counters and MCP category recount', async () => {
    const f = await uxFixture()
    const feedback = { verdict: 'changes_requested', verdictLabel: '请修改', reviewers: ['east_yang'], findingCount: 1, summary: '边界需要修正', findings: [{ reviewer: 'east_yang', excerpt: '修复空指针' }], localCodingAgentCommand: '修复' }
    f.add(381, { prReviewFeedback: feedback, mergeable: false, labels: ['pr-check-failed'], assignees: ['east_yang'],
      ciDiagnosis: { category: 'code_failure', gateRuleId: 'ci', jobName: 'test', summary: '测试失败', affectedFiles: [], suggestedFix: '请修复', localCodingAgentCommand: '修复' } })
    f.add(382, { prReviewFeedback: { ...feedback, verdict: 'approved' }, labels: ['issue-check-passed'] })
    f.add(383, { state: 'merged' })
    f.signals.push({ kind: 'pr', number: 381, directMentions: [{ mentionedLogin: 'zhangyujia77', actor: 'east_yang', excerpt: '请回复', at: f.now }, { mentionedLogin: 'east_yang', actor: 'zhangyujia77', excerpt: '请审阅', at: f.now }] })
    const appeal = await f.service.submitContributorAppeal('demo-pat-zhangyujia77', { kind: 'pr', number: 381, reason: '这是独立边界缺陷，请重新核验。' })
    f.cards.push({ cardId: 'CARD-APPEAL-PR-381', category: 'flood_anomaly_batch', priority: 'P0', stage: 'P3', title: '复议待决', summary: '需要核验', targetNumbers: [381],
      rawEventsCondensed: 1, savedDownstreamRuns: 0, savedNpuJobs: 0, routedMaintainers: ['east_yang'], pairedCoReviewers: ['TaoAnqi'], authorityStatus: 'Hypothesis_Pending_Human_Decision', availableActions: ['grant_guard_override'] })
    const contributor = await f.service.getRoleNotifications('demo-pat-zhangyujia77')
    for (const category of ['pr_review_feedback', 'ci_failure_alert', 'pr_merge_conflict', 'check_remediation_required', 'direct_mention_reply']) {
      assert.ok(contributor.items.some(n => n.category === category && n.targetNumber === 381 && n.deliveryLevel === 'urgent_popup'), category)
    }
    assert.equal(contributor.items.find(n => n.notificationId === `appeal-self:${appeal.appeal.appealId}`)?.deliveryLevel, 'unread_dot')
    assert.equal(contributor.items.find(n => n.category === 'pr_review_feedback' && n.targetNumber === 382)?.deliveryLevel, 'unread_dot')
    const progressItems = contributor.items.filter(n => ['triage_assigned_author', 'gate_unblocked_progress', 'lifecycle_terminal'].includes(n.category))
    assert.ok(progressItems.length > 0)
    for (const n of progressItems) assert.equal(n.deliveryLevel, 'unread_dot')
    f.seed('draft_ev_38', 381)
    const outcome = await f.service.reviewHeldDraft('demo-pat-east_yang', { actionId: 'draft_ev_38', decision: 'discard' })
    const own = await f.service.getRoleNotifications('demo-pat-east_yang')
    assert.equal(own.items.find(n => n.notificationId === `gov-sync:${outcome.receipt.receiptId}`)?.deliveryLevel, 'silent')
    assert.equal(own.items.find(n => n.category === 'assigned_to_me')?.deliveryLevel, 'unread_dot')
    assert.equal(own.items.find(n => n.category === 'contributor_appeal')?.deliveryLevel, 'urgent_popup')
    const peer = await f.service.getRoleNotifications('demo-pat-Nice_try')
    assert.equal(peer.items.find(n => n.notificationId === `gov-sync:${outcome.receipt.receiptId}`)?.deliveryLevel, 'unread_dot')
    const id = contributor.items.find(n => n.deliveryLevel === 'urgent_popup')!.notificationId
    await f.service.ackRoleNotifications('demo-pat-zhangyujia77', [id])
    const acknowledged = await f.service.getRoleNotifications('demo-pat-zhangyujia77')
    assert.equal(acknowledged.urgentPopupCount, contributor.urgentPopupCount - 1)
    assert.equal(own.urgentPopupCount + own.unreadDotCount, own.items.filter(n => n.deliveryLevel !== 'silent').length)
    const dispatcher = new McpProtocolDispatcher(f.service)
    const rpc = await dispatcher.dispatch({ jsonrpc: '2.0', id: 38, method: 'tools/call', params: { name: 'community_my_notifications', arguments: { category: 'pr_review_feedback' } } }, 'demo-pat-zhangyujia77')
    const filtered = (rpc!.result as any).structuredContent
    assert.equal(filtered.totalCount, 2)
    assert.equal(filtered.actionNeededCount, 1)
    assert.equal(filtered.urgentPopupCount, filtered.items.filter((n: any) => n.deliveryLevel === 'urgent_popup' && n.notificationId !== id).length)
    assert.equal(filtered.unreadDotCount, 1)
    // Use the actual resolver to expose admin health notices, including non-urgent health.
    const base = f.host.hub.currentPolicy()
    const adminCompiled = { ...base, service: { ...base.service, rbac: { admins: ['east_yang'], maintainers: [], strictCaseId: true } } } as any
    const adminHost = { ...f.host, hub: Object.assign(Object.create(f.host.hub), { currentPolicy: () => adminCompiled }), getOpsHealthAlerts: () => [
      { alertId: 'ops-info', severity: 'info' as const, title: '正在恢复', summary: '无待决', timestamp: f.now },
      { alertId: 'ops-act', severity: 'action_needed' as const, title: '需要检查', summary: '待处理', timestamp: f.now },
    ] }
    const admin = await new CommunityMcpGatewayService({ host: adminHost, auth: f.auth }).getRoleNotifications('demo-pat-east_yang')
    assert.equal(admin.items.find(n => n.notificationId === 'ops-info')?.deliveryLevel, 'unread_dot')
    assert.equal(admin.items.find(n => n.notificationId === 'ops-act')?.deliveryLevel, 'urgent_popup')
    const candidate = await f.service.getRoleNotifications('demo-pat-TaoAnqi')
    assert.equal(candidate.items.find(n => n.category === 'co_review_paired')?.deliveryLevel, 'unread_dot')
    const committer = await f.service.getRoleNotifications('demo-pat-qianzehong')
    assert.equal(committer.items.find(n => n.category === 'contributor_appeal')?.deliveryLevel, 'urgent_popup')
  })

  it('T41: review rounds, conflict epochs, stable remediation and quota recovery fingerprints', async () => {
    const f = await uxFixture()
    f.add(391, { mergeable: false, headSha: 'head-a', labels: ['pr-check-failed'] })
    const feedback: any = { verdict: 'changes_requested', verdictLabel: '需修改', reviewers: ['east_yang'], findingCount: 1, summary: '需要修改', findings: [{ reviewer: 'east_yang', excerpt: '第一轮' }], localCodingAgentCommand: '修复' }
    f.statuses[0].prReviewFeedback = feedback
    const read = () => f.service.getRoleNotifications('demo-pat-zhangyujia77')
    const id = (feed: any, category: string) => feed.items.find((n: any) => n.category === category)?.notificationId
    const first = await read()
    await f.service.ackRoleNotifications('demo-pat-zhangyujia77', first.items.map(n => n.notificationId))
    feedback.findings[0].excerpt = '第二轮同条数不同意见'
    f.statuses[0].statusSummary = '待整改：措辞微调'
    const second = await read()
    assert.notEqual(id(second, 'pr_review_feedback'), id(first, 'pr_review_feedback'))
    assert.equal(id(second, 'check_remediation_required'), id(first, 'check_remediation_required'))
    assert.equal(id(second, 'pr_merge_conflict'), id(first, 'pr_merge_conflict'))
    f.items[0].mergeable = true; f.statuses[0].mergeConflict = false
    assert.equal(id(await read(), 'pr_merge_conflict'), undefined)
    f.items[0].mergeable = false
    const sameSha = await read()
    assert.notEqual(id(sameSha, 'pr_merge_conflict'), id(first, 'pr_merge_conflict'))
    f.items[0].headSha = 'head-b'
    assert.notEqual(id(await read(), 'pr_merge_conflict'), id(sameSha, 'pr_merge_conflict'))
    // Full-source fingerprint changes even when the changed comment is outside the five displayed findings.
    const stateStore = new InMemoryPolicyStateStore()
    const forge = new InMemoryAtomGitForge(f.host.repository)
    forge.seedItem(391, true, { number: 391, title: '评审指纹', body: '详细说明', state: 'open', user: { login: 'zhangyujia77' }, labels: [], assignees: [], head: { sha: 'live-head' } } as any)
    const comments = Array.from({ length: 6 }, (_, n) => ({ id: n, actor: 'east_yang', at: f.now, text: `**Correctness**\n${'共同说明'.repeat(100)} 尾部 ${n}` }))
    forge.comments = async () => comments
    const bridge: any = { stateStore, getCompiled: () => f.host.hub.currentPolicy(), service: { core: { getOrgBaseline: () => f.host.getOrgBaseline?.(), getCircuitBreaker: () => f.host.hub.circuitBreaker, getStateStore: () => stateStore } },
      effectiveView: () => ({ repoKey: f.host.repository, effectiveYaml: '', repoPolicy: { found: false, branch: 'master', commitSha: 'sha' } }), listDrafts: () => [], isTicketTakenOver: () => false }
    const mount = () => createSaPolicyEngineBridgeGatewayHost({ policyEngine: bridge, getRepository: () => f.host.repository, getPrimarySource: () => 'gitcode', getForge: () => forge, listCorpusItems: () => f.items })
    const live1 = mount()
    const before = (await live1.getContributorStatuses('zhangyujia77'))[0]!.prReviewFeedback!
    assert.match(before.revisionFingerprint!, /^[a-f0-9]{12}$/)
    assert.equal(live1.listIndexedItems()[0]?.headSha, 'live-head')
    assert.equal(live1.listCollaborationSignals?.()[0]?.headSha, 'live-head')
    stateStore.enqueueDraft({ draftId: 'resolved-other-repo', actionId: 'same-legacy-action', routedMaintainers: ['east_yang'], repoKey: 'other/repo', kind: 'post_comment', payload: { source: 'gitcode', targetNumber: 391, isPull: true }, status: 'pending', createdAt: f.now })
    stateStore.updateDraftStatus('resolved-other-repo', 'approved', 'other-maintainer')
    assert.equal(live1.getDraftResolution?.('same-legacy-action'), undefined, 'same source but different repository must not disclose another resolution')
    stateStore.enqueueDraft({ draftId: 'resolved-other-source', actionId: 'same-legacy-action', routedMaintainers: ['east_yang'], repoKey: f.host.repository, kind: 'post_comment', payload: { source: 'github', targetNumber: 391, isPull: true }, status: 'pending', createdAt: f.now })
    stateStore.updateDraftStatus('resolved-other-source', 'approved', 'other-platform-maintainer')
    assert.equal(live1.getDraftResolution?.('same-legacy-action'), undefined, 'same repo name on another platform must not match')
    stateStore.enqueueDraft({ draftId: 'resolved-exact', actionId: 'same-legacy-action', routedMaintainers: ['east_yang'], repoKey: f.host.repository, kind: 'post_comment', payload: { source: 'gitcode', targetNumber: 391, isPull: true }, status: 'pending', createdAt: f.now })
    assert.equal(live1.getDraftResolution?.('same-legacy-action'), undefined)
    stateStore.updateDraftStatus('resolved-exact', 'approved', 'east_yang')
    assert.equal(live1.getDraftResolution?.('same-legacy-action')?.operatorLogin, 'east_yang')
    assert.equal(live1.getDraftResolution?.('resolved-exact')?.targetNumber, 391)
    comments[0]!.text += ' 第二轮不同尾部'
    const after = (await mount().getContributorStatuses('zhangyujia77'))[0]!.prReviewFeedback!
    assert.deepEqual(after.findings, before.findings)
    assert.notEqual(after.revisionFingerprint, before.revisionFingerprint)
    feedback.revisionFingerprint = 'full-source-1'
    const fingerprinted = await read()
    feedback.summary = '仅展示变化'
    assert.equal(id(await read(), 'pr_review_feedback'), id(fingerprinted, 'pr_review_feedback'))
    feedback.revisionFingerprint = 'full-source-2'
    assert.notEqual(id(await read(), 'pr_review_feedback'), id(fingerprinted, 'pr_review_feedback'))
    for (let n = 392; n < 399; n++) { f.add(n); f.seed(`quota-${n}`, n) }
    const quota = () => f.service.getRoleNotifications('demo-pat-Nice_try')
    const saturated = await quota()
    // Maintainer approval quota overflow reroute is disabled; must never emit quota_overflow_reroute.
    assert.equal(id(saturated, 'quota_overflow_reroute'), undefined)
  })

  it('T42: overlapping maintainers produce one remote write and structured HTTP/MCP 409, including late retry', async () => {
    const f = await uxFixture(); f.add(401); f.seed('draft_ev_overlap40', 401)
    let release!: () => void; let entered!: () => void
    const started = new Promise<void>(r => { entered = r }); const barrier = new Promise<void>(r => { release = r })
    let writes = 0
    const host = { ...f.host, executeHeldDraftAction: async () => { ++writes; entered(); await barrier; return { ok: true, note: '已发布评审结论。' } } }
    const svc = new CommunityMcpGatewayService({ host, auth: f.auth })
    const secondSvc = new CommunityMcpGatewayService({ host, auth: f.auth })
    const path = '/gateway/api/maintainer/drafts/draft_ev_overlap40'
    const first = uxHttp(svc, path, 'demo-pat-east_yang', { decision: 'approve' })
    await started
    const second = uxHttp(secondSvc, path, 'demo-pat-Nice_try', { decision: 'approve' })
    const conflict = await second
    assert.equal(conflict.status, 409); assert.equal(conflict.body.code, 'DRAFT_ALREADY_HANDLED')
    assert.equal(conflict.body.details.handledBy, 'east_yang')
    assert.match(conflict.body.error, /@east_yang.*处理中/); assert.doesNotMatch(conflict.body.error, /draft_ev_/)
    release()
    const results = await Promise.all([first, second])
    assert.deepEqual(results.map(r => r.status), [200, 409]); assert.equal(writes, 1)
    const late = await uxHttp(secondSvc, path, 'demo-pat-Nice_try', { decision: 'discard' })
    assert.equal(late.status, 409); assert.equal(late.body.code, 'DRAFT_ALREADY_HANDLED'); assert.match(late.body.error, /处理完成/)
    assert.equal((await uxHttp(secondSvc, path, 'demo-pat-zhangyujia77', { decision: 'approve' })).status, 403)
    const rpc = await new McpProtocolDispatcher(secondSvc).dispatch({ jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'community_review_draft', arguments: { actionId: 'draft_ev_overlap40', decision: 'approve' } } }, 'demo-pat-Nice_try')
    assert.equal((rpc!.error as any)?.data?.details?.handledBy, 'east_yang')
  })

  it('T43: receipt uniqueness across service restart, replay idempotency and clean user-facing/public output', async () => {
    const f = await uxFixture(); f.add(411); f.seed('draft_ev_restart41_a', 411)
    const first = await f.service.reviewHeldDraft('demo-pat-east_yang', { actionId: 'draft_ev_restart41_a', decision: 'approve' })
    f.seed('draft_ev_restart41_b', 411)
    const restarted = new CommunityMcpGatewayService({ host: f.host, auth: f.auth })
    const second = await restarted.reviewHeldDraft('demo-pat-Nice_try', { actionId: 'draft_ev_restart41_b', decision: 'discard' })
    assert.notEqual(first.receipt.receiptId, second.receipt.receiptId)
    assert.match(first.receipt.receiptId, /^rcpt_[a-z0-9]+_[a-f0-9-]+$/)
    assert.equal(f.host.listAuditReceipts().filter(r => [first.receipt.receiptId, second.receipt.receiptId].includes(r.receiptId)).length, 2)
    await assert.rejects(() => restarted.reviewHeldDraft('demo-pat-Nice_try', { actionId: 'draft_ev_restart41_a', decision: 'approve' }), (err: any) => err.code === 'DRAFT_ALREADY_HANDLED')
    const comments = await f.host.gatedForge.comments(411, true)
    assert.equal(comments.length, 1)
    const publicText = comments.map(c => c.text.replace(/<!--[\s\S]*?-->/g, '')).join('\n')
    assert.doesNotMatch(publicText, /draft_ev_|PolicyEngineBridge|evaluatedDomainHash|trust_profile|T=\d/)
    const notifications = (await restarted.getRoleNotifications('demo-pat-east_yang')).items
    assert.doesNotMatch(notifications.map(n => `${n.title} ${n.summary}`).join('\n'), /draft_ev_|PolicyEngineBridge|evaluatedDomainHash|trust_profile/)
    assert.ok(notifications.some(n => n.notificationId === `gov-sync:${second.receipt.receiptId}`))
  })

  it('T44: mixed-directory committer readonly, candidate expiry, answered mentions and duplicate pending appeals', async () => {
    const f = await uxFixture()
    f.add(421, { changedPaths: ['cmake/test.cmake', 'ops/unowned.cc'], labels: ['needs-human-review'] }); f.seed('draft_ev_mixed42', 421)
    const inbox = await f.service.getMaintainerInbox('demo-pat-qianzehong')
    const mixed = inbox.cards.find(c => c.heldDraft?.actionId === 'draft_ev_mixed42')!
    assert.equal(mixed.scopeAccess, 'out_of_scope_readonly'); assert.deepEqual(mixed.availableActions, [])
    await assert.rejects(() => f.service.reviewHeldDraft('demo-pat-qianzehong', { actionId: 'draft_ev_mixed42', decision: 'approve' }), (err: any) => err.statusCode === 403)
    const compiled = f.host.hub.currentPolicy()
    const activeTao = resolveRoleFromCompiledPolicy('TaoAnqi', compiled, '2026-12-10T12:00:00Z')
    assert.equal(activeTao.role, 'contributor')
    assert.ok(activeTao.candidateObservation)
    const expiredTao = resolveRoleFromCompiledPolicy('TaoAnqi', compiled, '2027-03-01T12:00:00Z')
    assert.equal(expiredTao.role, 'contributor')
    assert.equal(expiredTao.candidateObservation, undefined)
    f.signals.push({ kind: 'pr', number: 421, directMentions: [{ mentionedLogin: 'zhangyujia77', actor: 'east_yang', excerpt: '请补充', at: f.now }], latestCommentAtByActor: {} })
    assert.ok((await f.service.getRoleNotifications('demo-pat-zhangyujia77')).items.some(n => n.category === 'direct_mention_reply'))
    f.signals[0].latestCommentAtByActor.zhangyujia77 = new Date(Date.parse(f.now) + 1000).toISOString()
    assert.equal((await f.service.getRoleNotifications('demo-pat-zhangyujia77')).items.some(n => n.category === 'direct_mention_reply'), false)
    const [one, two] = await Promise.all([1, 2].map(() => f.service.submitContributorAppeal('demo-pat-zhangyujia77', { kind: 'pr', number: 421, reason: '独立根因有完整复现，请重新核验。' })))
    assert.equal(one.appeal.appealId, two.appeal.appealId)
    assert.equal(f.host.listAppeals?.('pending').length, 1)
  })

  it('T45: /gateway/api/workspace/summary aligns unread & urgent counts with deliveryLevel (excludes silent self-audit)', async (t) => {
    const f = await uxFixture()
    f.add(431, { labels: ['needs-human-review'] })
    f.seed('draft_ev_ws45', 431)
    // east_yang approves a draft -> generates a self-audit receipt (`deliveryLevel: 'silent'`) for east_yang
    await f.service.reviewHeldDraft('demo-pat-east_yang', { actionId: 'draft_ev_ws45', decision: 'approve' })
    // Add one unread_dot notice (direct mention to Nice_try, or assigned_to_me) and one urgent_popup notice (sla_timeout_escalation)
    f.signals.push({
      kind: 'pr',
      number: 431,
      directMentions: [{ mentionedLogin: 'east_yang', actor: 'zhangyujia77', excerpt: '请看下', at: f.now }],
      latestCommentAtByActor: {},
    })

    const dispatcher = new McpProtocolDispatcher(f.service)
    const server = createGatewayHttpServer({
      service: f.service,
      dispatcher,
      listAvailableProjects: () => [{ id: 'repo-a', repository: f.host.repository, platform: 'gitcode' }],
      resolveRepoService: () => ({ id: 'repo-a', repository: f.host.repository, service: f.service, dispatcher }),
    })
    await checkListener(t, server, true)
    try {
      const res = await gatewayCall(server, `/gateway/api/workspace/summary`, {
        headers: { authorization: 'Bearer demo-pat-east_yang' },
      })
      assert.equal(res.status, 200)
      const ws = await res.json() as any
      const selfSilent = ws.notifications.filter((n: any) => n.deliveryLevel === 'silent')
      assert.ok(selfSilent.length >= 1, 'should include east_yang silent self-audit receipt in notification history')
      const nonSilentUnread = ws.notifications.filter((n: any) => n.deliveryLevel !== 'silent')
      const expectedUrgent = nonSilentUnread.filter((n: any) => n.deliveryLevel === 'urgent_popup')
      assert.equal(ws.totals.unreadNotifications, nonSilentUnread.length, 'silent self-audit notices must not inflate cross-repo unread count')
      assert.equal(ws.totals.urgentNotifications, expectedUrgent.length, 'urgent count must strictly match deliveryLevel === urgent_popup')
      assert.ok(ws.totals.urgentNotifications >= 1, 'direct_mention_reply should count as urgent_popup')
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('P1-1: PR precheck passed labels override negative prose; failed and label-less failure keep blocking options', async () => {
    for (const [add, body, expected] of [
      ['pr-check-passed', '未发现失败；检查通过', 'publish'],
      ['pr-check-failed', '检查结果', 'confirm_block'],
      ['', '缺少关联 Issue，检查失败', 'confirm_block'],
    ]) {
      const f = await uxFixture(); f.add(501)
      f.seed('draft_ev_precheck', 501)
      const entry = f.host.gatedForge.draftQueue[0]!
      Object.assign(entry, { scenarioId: 'intake_coarse_screening', payload: { op: 'comment', number: 501, body: `### PR 检查\n${body}\n<details><summary>检查说明</summary>说明</details>`, source: 'gitcode' } })
      if (add) f.host.gatedForge.draftQueue.push({ ...entry, actionId: 'draft_ev_precheck_labels', kind: 'set_labels', payload: { op: 'setLabels', number: 501, add, remove: add === 'pr-check-passed' ? 'pr-check-failed' : 'pr-check-passed', source: 'gitcode' } })
      const inbox = await f.service.getMaintainerInbox('demo-pat-east_yang')
      const review = inbox.cards.find(c => c.heldDraft?.actionId === entry.actionId)!.heldDraft!.structuredReview!
      assert.equal(review.decisionForm.defaultOutcome, expected)
      assert.deepEqual(review.decisionForm.options.map(o => o.value), expected === 'publish' ? ['publish'] : ['confirm_block', 'pass_and_continue'])
      assert.equal(review.decisionForm.editableFields.find(f => f.key === 'verdictResult')?.value, expected === 'publish' ? 'PR 前置检查通过' : 'PR 前置检查未通过')
    }
  })

  async function liveFixFixture(comments: any[] = [], loaded: Record<string, unknown> = {}) {
    const f = await uxFixture(); f.add(502)
    const stateStore = new InMemoryPolicyStateStore()
    const forge = new InMemoryAtomGitForge(f.host.repository)
    forge.seedItem(502, true, { number: 502, title: 'PR review', body: '说明', state: 'open', user: { login: 'zhangyujia77' }, labels: [], assignees: [], ...loaded } as any)
    forge.comments = async () => comments
    const bridge: any = { stateStore, getCompiled: () => f.host.hub.currentPolicy(), service: { core: { getOrgBaseline: () => f.host.getOrgBaseline?.(), getCircuitBreaker: () => f.host.hub.circuitBreaker, getStateStore: () => stateStore } },
      effectiveView: () => ({ repoKey: f.host.repository, effectiveYaml: '', repoPolicy: { found: false, branch: 'main', commitSha: 'sha' } }), listDrafts: () => [], isTicketTakenOver: () => false }
    const host = createSaPolicyEngineBridgeGatewayHost({ policyEngine: bridge, getRepository: () => f.host.repository, getPrimarySource: () => 'gitcode', getForge: () => forge, listCorpusItems: () => f.items })
    return { host, service: new CommunityMcpGatewayService({ host, auth: f.auth }) }
  }

  it('P1-2: clause negation, headings, quotes and latest decisive review preserve three verdicts', async () => {
    const cases: [string[], string][] = [
      [['**Correctness**\n故未发现实质性问题\n**Security**\n无安全风险\n**Maintainability**\n暂无问题'], 'commented'],
      ...['未发现明显问题', '无实质性问题', '无明显缺陷', '无运行时或边界行为影响', '无安全风险', '暂无问题'].map(t => [[t], 'commented'] as [string[], string]),
      [['无安全风险，但存在空指针缺陷'], 'changes_requested'],
      [['未发现安全漏洞，LGTM'], 'approved'],
      ...['未发现', '未见', '无'].flatMap(prefix => ['安全漏洞', '漏洞', '问题', '缺陷', '隐患', '风险', '错误'].map(noun => [[`${prefix}${noun}，LGTM`], 'approved'] as [string[], string])),
      [['未发现实质性问题。另一处存在数据泄漏风险'], 'changes_requested'],
      [['> REQUEST_CHANGES 存在缺陷\n无安全风险'], 'commented'],
      [['REQUEST_CHANGES 存在缺陷', '> 请修改旧缺陷\nLGTM'], 'approved'],
      [['REQUEST_CHANGES 存在缺陷', '问题已解决，同意合入'], 'approved'],
      [['REQUEST_CHANGES 存在缺陷', '缺陷已修复'], 'approved'],
      [['REQUEST_CHANGES 存在缺陷', '缺陷已修复，但仍有数据泄漏风险'], 'changes_requested'],
      [['REQUEST_CHANGES：存在空指针缺陷', '部分问题已解决，剩余问题尚未解决'], 'changes_requested'],
      [['REQUEST_CHANGES：存在空指针缺陷', '并非所有问题已解决，仍有一项待处理'], 'changes_requested'],
      ...['部分问题已解决', '问题未完全解决，LGTM', '问题已解决，剩余一项待处理'].map(text => [['REQUEST_CHANGES：存在空指针缺陷', text], 'changes_requested'] as [string[], string]),
      [['REQUEST_CHANGES 存在缺陷', '补充说明'], 'changes_requested'],
      [['LGTM', '发现缺陷，请修改'], 'changes_requested'],
    ]
    for (const [bodies, expected] of cases) {
      const comments = bodies.map((text, i) => ({ id: i, actor: 'east_yang', at: `2026-12-10T10:0${i}:00Z`, text })).reverse()
      const f = await liveFixFixture(comments)
      const item = (await f.host.getContributorStatuses('zhangyujia77'))[0]!
      assert.equal(item.prReviewFeedback?.verdict, expected, bodies.join(' -> '))
      assert.equal(item.statusSummary, expected === 'changes_requested' ? '收到 PR 代码评审意见（待你修改处理）' : expected === 'approved' ? 'PR 代码评审已通过（知会）' : '收到 PR 评审意见（已评论·知会）')
      const notice = (await f.service.getRoleNotifications('demo-pat-zhangyujia77')).items.find(n => n.category === 'pr_review_feedback')!
      assert.equal(notice.severity, expected === 'changes_requested' ? 'action_needed' : expected === 'approved' ? 'success' : 'info')
      assert.equal(notice.deliveryLevel, expected === 'changes_requested' ? 'urgent_popup' : 'unread_dot')
    }
  })

  it('P1-3: pr-check-passed sends progress unless a blocker or verification failure takes precedence', async () => {
    for (const extra of [{}, ...['pr-check-failed', 'needs-human-review', 'duplicate'].map(label => ({ labels: ['pr-check-passed', label] })), { issueVerification: { verdict: 'out_of_scope' } }]) {
      const f = await uxFixture(); f.add(503, { labels: ['pr-check-passed'], ...extra })
      const notices = (await f.service.getRoleNotifications('demo-pat-zhangyujia77')).items
      const blocked = Object.keys(extra).length > 0
      assert.equal(notices.some(n => n.category === 'gate_unblocked_progress'), !blocked)
      assert.equal(notices.some(n => n.category === 'check_remediation_required'), blocked)
    }
  })

  it('P1-4: normalized Forge merged boolean and timestamps reach gateway terminal state and notification', async () => {
    for (const [loaded, expected] of [[{ state: 'closed', merged: true }, 'merged'], [{ state: 'closed', mergedAt: '2026-12-10T10:00:00Z' }, 'merged'], [{ state: 'closed', merged_at: '2026-12-10T10:00:00Z' }, 'merged'], [{ state: 'closed', merged: false, merged_at: null }, 'closed']] as const) {
      const f = await liveFixFixture([], loaded)
      const item = (await f.host.getContributorStatuses('zhangyujia77'))[0]!
      assert.equal(item.state, expected)
      assert.match(item.statusSummary, expected === 'merged' ? /已合入/ : /已关闭/)
      const notice = (await f.service.getRoleNotifications('demo-pat-zhangyujia77')).items.find(n => n.category === 'lifecycle_terminal')!
      assert.equal(notice.severity, expected === 'merged' ? 'success' : 'info')
      assert.match(notice.title, expected === 'merged' ? /已合入目标分支/ : /已关闭/)
    }
  })

  it('P2-6/P2-7: normal notices sort by time and cross-repo action totals match open actionable cards', async () => {
    const f = await uxFixture()
    const feedback = (verdict: string, at: string) => ({ verdict, verdictLabel: verdict, reviewers: ['east_yang'], findingCount: 1, summary: '评审意见', findings: [{ reviewer: 'east_yang', excerpt: '说明', updatedAt: at }], localCodingAgentCommand: '' })
    f.add(510, { prReviewFeedback: feedback('approved', '2026-12-10T10:00:00Z') })
    f.add(511, { statusSummary: '收到 PR 评审意见（已评论）', prReviewFeedback: feedback('commented', '2026-12-10T11:00:00Z') })
    f.add(512, { prReviewFeedback: feedback('changes_requested', '2026-12-10T09:00:00Z') })
    for (const [i, verdict] of ['out_of_scope', 'invalid', 'needs_info'].entries()) f.add(513 + i, { issueVerification: { verdict }, statusSummary: '等待核对' })
    f.add(516, { state: 'closed', issueVerification: { verdict: 'invalid' }, ciDiagnosis: {} })
    f.add(517, { mergeConflict: true }); f.add(518, { statusSummary: '待核对归属' })
    const notices = (await f.service.getRoleNotifications('demo-pat-zhangyujia77')).items.filter(n => n.category === 'pr_review_feedback')
    assert.deepEqual(notices.map(n => n.targetNumber), [512, 511, 510])
    const req = Readable.from([]) as unknown as IncomingMessage
    req.url = '/gateway/api/workspace/summary'; req.method = 'GET'; req.headers = { host: 'localhost', authorization: 'Bearer demo-pat-zhangyujia77' }
    let status = 200; let text = ''
    const res = { setHeader() {}, writeHead(n: number) { status = n }, end(chunk: string) { text += chunk ?? '' } } as unknown as ServerResponse
    const dispatcher = new McpProtocolDispatcher(f.service)
    await createGatewayRequestHandler({ service: f.service, dispatcher, listAvailableProjects: () => [{ id: 'repo-a', repository: f.host.repository, platform: 'gitcode' }], resolveRepoService: () => ({ id: 'repo-a', repository: f.host.repository, service: f.service, dispatcher }) })(req, res)
    assert.equal(status, 200)
    const ws = JSON.parse(text)
    assert.equal(ws.totals.actionNeededContributorItems, 6)
    assert.deepEqual(ws.notifications.filter((n: any) => n.category === 'pr_review_feedback').map((n: any) => n.targetNumber), [512, 511, 510])
  })

  it('P2-9: boilerplate and linked Issues are excluded; every collision redirects to its own matching target', () => {
    const item = (kind: 'issue' | 'pr', number: number, extra = {}) => ({ kind, number, title: 'tensorcache allocator corruption', body: '', state: 'open' as const, author: 'dev', labels: [], assignees: [], changedPaths: [], stage: 'I0' as const, updatedAt: '2026-12-10T10:00:00Z', ...extra })
    const unrelated = { stage: 'I0' as const, requiredDeliverables: [], ticketId: 'wrong-first-ticket', title: 'unrelated', neededContribution: 'unrelated' }
    const base = { kind: 'pr' as const, title: 'tensorcache allocator corruption', body: 'Fixes issue #42 关联 #43 closes owner/resolve#44', changedPaths: ['src/a.ts'], items: [item('issue', 42), item('issue', 43), item('issue', 44), item('pr', 42, { changedPaths: ['src/a.ts'] })], decisions: [], openTickets: [unrelated] }
    const hits = detectSubmissionCollisions(base)
    assert.deepEqual(hits.map(h => `${h.kind}#${h.number}`), ['issue#44', 'pr#42'])
    assert.deepEqual(hits.map(h => h.redirectGoalTicket?.ticketId), ['issue#44', 'pr#42'])
    assert.equal(hits[1]?.relation, 'overlapping_files')
    assert.equal(detectSubmissionCollisions({ ...base, kind: 'issue' }).some(h => h.number === 42 && h.kind === 'issue'), true)
    const template = 'and the for with from that this run check https http com gitcode github blob main master issue issues pull pulls documentation document mandatory section link 文档反馈 必填 文档链接 问题文档片段 修改建议 问题描述 重现步骤 预期结果 环境信息'
    assert.deepEqual(detectSubmissionCollisions({ ...base, title: template, body: '', changedPaths: [], items: [item('issue', 9, { title: template })] }), [])
    const matching = { stage: 'I0' as const, requiredDeliverables: [], ticketId: 'matching-ticket', title: 'actual goal', neededContribution: 'actual work' }
    for (const changedPaths of [[], ['src/a.ts']]) {
      const found = detectSubmissionCollisions({ ...base, body: '', changedPaths, items: [item('pr', 9, { goalTicketId: matching.ticketId, changedPaths: ['src/a.ts'] })], openTickets: [unrelated, matching] })
      assert.equal(found[0]?.redirectGoalTicket?.ticketId, matching.ticketId)
      assert.equal(found[0]?.redirectGoalTicket?.neededContribution, matching.neededContribution)
    }
    const decision = { decisionId: 'd1', revision: 1, kind: 'competing_pr_selection' as const, summary: 'tensorcache allocator corruption', primaryNumber: 91, relatedNumbers: [], confirmedBy: 'maintainer', confirmedAt: '2026-12-10' }
    assert.equal(detectSubmissionCollisions({ ...base, items: [item('pr', 91, { title: 'other' })], decisions: [decision] })[0]?.redirectGoalTicket?.ticketId, 'pr#91')
    assert.deepEqual(detectSubmissionCollisions({ ...base, items: [], decisions: [{ ...decision, goalTicketId: matching.ticketId }], openTickets: [unrelated, matching] })[0]?.redirectGoalTicket, { ticketId: matching.ticketId, title: matching.title, neededContribution: matching.neededContribution })
  })

  it('T46: mounts L1 corpus developer profile + L2 trust-gate & maintainer-triage by default on live SA bridge with SA-COMP-05 redaction', async () => {
    const repo = 'sunmao666/live-profile-demo'
    const store = new InMemoryPolicyStateStore()
    const cordis = createCordisPolicyEngineService({
      defaultRepoKey: repo,
      defaultBranch: 'main',
      sourceMode: 'hybrid',
      initialPanelOverlay: {
        version: 2,
        service: {
          rbac: {
            admins: ['east_yang'],
            maintainers: ['east_yang', 'Nice_try'],
          },
          egress: { scenarios: { pr_incremental_review: 'draft' } },
        },
      },
      stateStore: store,
    })
    store.enqueueDraft({
      draftId: 'draft-prof-pr-77',
      actionId: 'draft-prof-pr-77',
      repoKey: repo,
      kind: 'post_comment',
      scenarioId: 'pr_incremental_review',
      routedMaintainers: ['east_yang'],
      payload: { op: 'comment', number: 77, targetNumber: 77, isPull: true, source: 'gitcode', body: 'AI review draft body' },
      status: 'pending',
      createdAt: '2026-12-10T10:00:00Z',
    })
    const forge: SaForgeLike = {
      source: 'gitcode',
      hostLabel: 'GitCode',
      repository: repo,
      login: 'bot',
      load: async (num, isPull) => ({
        number: num, title: 'feat(ops): add helper', body: 'Fixes #12', state: 'open',
        user: { login: 'zhangyujia77' }, labels: [], assignees: [], ...(isPull ? { head: { sha: 'abc1234' } } : {}),
      }),
      comments: async () => [],
      changedPaths: async () => ['ops/helper.ts'],
      maintainers: async () => '',
      comment: async () => {},
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      readFile: async () => undefined,
      listDirectory: async () => [],
      listRecent: async () => [],
      listPage: async () => ({ items: [], hasMore: false }),
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 1,
      prepareReviewWorktree: async () => '/tmp/wt',
    }
    const items = [{
      kind: 'pr' as const, number: 77, title: 'feat(ops): add helper', body: 'Fixes #12',
      state: 'open' as const, author: 'zhangyujia77', labels: [], assignees: [],
      changedPaths: ['ops/helper.ts'], stage: 'P3' as const, updatedAt: '2026-12-10T10:00:00Z',
    }]
    const makeHost = (profileEnhancer?: false) => createSaPolicyEngineBridgeGatewayHost({
      getRepository: () => repo,
      getPrimarySource: () => 'gitcode',
      policyEngine: {
        stateStore: store,
        service: { core: cordis.core },
        getCompiled: () => cordis.getCompiled(repo),
        effectiveView: () => ({
          repoKey: repo, effectiveYaml: 'version: 2\nkind: RepoPolicy\n',
          repoPolicy: { found: false, branch: 'main', commitSha: 'c'.repeat(40) },
        }),
        listDrafts: (status, limit = 100) => store.listDrafts({ repoKey: repo, ...(status ? { status } : {}), limit }),
        startTakeover: (ticketId, operatorLogin) => ({ ticketId, repoKey: repo, operatorLogin, phase: 'handed_over', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
        resumeTakeover: (ticketId, operatorLogin) => ({ ticketId, repoKey: repo, operatorLogin, phase: 'resumed', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
        isTicketTakenOver: () => false,
        listActiveTakeoverTicketIds: () => [],
      },
      getForge: () => forge,
      listCorpusItems: () => items,
      getDeveloperProfile: (login) => login.toLowerCase() === 'zhangyujia77' ? {
        login: 'zhangyujia77', trustTier: 'newcomer', score: 50,
        issuesOpened: 1, prsOpened: 1, prsMerged: 0,
        duplicates: 0, spamHits: 0, injectionHits: 0, checkFailures: 0,
        windowCount: 1, burstCount: 1, updatedAt: '2026-12-10T10:00:00Z',
      } : undefined,
      ...(profileEnhancer === false ? { profileEnhancer: false } : {}),
    })

    try {
      // 1. Default live mount attaches BOTH L1 (`authorProfile`) and L2 (`cannTrustAdvisory` + `cannTriageAdvisory`) for Maintainer
      const liveHost = makeHost()
      const svc = new CommunityMcpGatewayService({
        host: liveHost,
        auth: new GitcodeIdentityResolver({ repository: repo, allowDemoPersonas: true }),
      })
      const inbox = await svc.getMaintainerInbox('demo-pat-east_yang')
      const card = inbox.cards.find(c => c.heldDraft?.actionId === 'draft-prof-pr-77')!
      assert.ok(card, 'expected PR #77 held draft card')
      assert.ok(card.authorProfile, 'L1 authorProfile must be populated')
      assert.equal(card.authorProfile.trustTier, 'newcomer')
      assert.equal(card.authorProfile.guidanceBadge, 'cold_start_newcomer')
      assert.equal(card.authorProfile.source, 'sa_corpus_plus_cann_l2')
      assert.ok(card.cannTrustAdvisory, 'L2 cannTrustAdvisory must be populated by default')
      assert.equal(card.cannTrustAdvisory.verdict, 'admit')
      assert.equal(card.cannTrustAdvisory.coldStartProtected, true)
      assert.ok(card.cannTriageAdvisory, 'L2 cannTriageAdvisory must be populated for PR card by default')
      assert.ok(card.cannTriageAdvisory.recommendedPrimary.length >= 1)

      // 2. SA-COMP-05: Contributor APIs never expose authorProfile / cannTrustAdvisory / trust_profile
      const myWork = await svc.getMyWorkStatus('demo-pat-zhangyujia77')
      const myNotifs = await svc.getRoleNotifications('demo-pat-zhangyujia77')
      const contribJson = JSON.stringify({ myWork, myNotifs })
      assert.doesNotMatch(contribJson, /authorProfile|cannTrustAdvisory|trustTier|trust_profile|S1_machine_burst/)

      // 3. Graceful L1-only degradation when L2 is explicitly disabled (`profileEnhancer: false`)
      const l1OnlySvc = new CommunityMcpGatewayService({
        host: makeHost(false),
        auth: new GitcodeIdentityResolver({ repository: repo, allowDemoPersonas: true }),
      })
      const l1Inbox = await l1OnlySvc.getMaintainerInbox('demo-pat-east_yang')
      const l1Card = l1Inbox.cards.find(c => c.heldDraft?.actionId === 'draft-prof-pr-77')!
      assert.ok(l1Card.authorProfile)
      assert.equal(l1Card.authorProfile.source, 'sa_live_corpus')
      assert.equal(l1Card.cannTrustAdvisory, undefined)
      assert.equal(l1Card.cannTriageAdvisory, undefined)
    } finally {
      cordis.dispose()
    }
  })

  it('T47: unified 4-role CANN model — SIG Maintainer spans multiple repos while whole-repo Committer (zero OWNERS) governs only their assigned repository', async () => {
    const cannSigBundle: SigRosterBundle = {
      sourceRepo: 'cann/community',
      sourceBranch: 'master',
      rosterCommitSha: 'sha_cann_4role_t47',
      orgMaintainers: [],
      sigs: [
        {
          sigName: 'ops-nn',
          maintainers: ['eyehwan'],
          committers: [],
          contributors: [],
          candidateCommitters: [],
          repositories: [
            {
              repos: ['cann/ops-nn'],
              maintainers: [],
              committers: ['ops_nn_repo_committer'],
              contributors: [],
              candidateCommitters: [],
              entryConfigs: [
                { paths: ['ops/foreach'], maintainers: [], committers: ['foreach_path_committer'], candidateCommitters: [] },
              ],
            },
            {
              repos: ['cann/ops-transformer'],
              maintainers: [],
              committers: ['transformer_repo_committer'],
              contributors: [],
              candidateCommitters: [],
            },
          ],
        },
      ],
    }

    const compiledOpsNn = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'sha_ops_nn_t47',
      sourceMode: 'repo-strict',
      ownersFilesContent: {}, // Zero OWNERS files in real CANN ops-nn!
      sigRosterBundle: cannSigBundle,
    })
    const compiledOpsTrans = compilePolicy({
      repoKey: 'atomgit:cann/ops-transformer',
      targetBranch: 'master',
      baselineCommitSha: 'sha_ops_trans_t47',
      sourceMode: 'repo-strict',
      ownersFilesContent: {},
      sigRosterBundle: cannSigBundle,
    })

    // 1. SIG Maintainer (@eyehwan) resolves as `maintainer` across BOTH SIG repositories
    assert.equal(resolveRoleFromCompiledPolicy('eyehwan', compiledOpsNn, '2026-12-10T12:00:00Z').role, 'maintainer')
    assert.equal(resolveRoleFromCompiledPolicy('eyehwan', compiledOpsTrans, '2026-12-10T12:00:00Z').role, 'maintainer')

    // 2. Whole-repo Committer (`ops_nn_repo_committer`) is `committer` (`repo_wide`) on `ops-nn`, and `contributor` on sibling `ops-transformer`!
    const opsNnCommOnOpsNn = resolveRoleFromCompiledPolicy('ops_nn_repo_committer', compiledOpsNn, '2026-12-10T12:00:00Z')
    assert.equal(opsNnCommOnOpsNn.role, 'committer')
    assert.equal(opsNnCommOnOpsNn.committerScope, 'repo_wide')
    const opsNnCommOnTrans = resolveRoleFromCompiledPolicy('ops_nn_repo_committer', compiledOpsTrans, '2026-12-10T12:00:00Z')
    assert.equal(opsNnCommOnTrans.role, 'contributor')

    // 3. Whole-repo Committer on `ops-nn` (with zero OWNERS files) can approve held drafts across `ops-nn` without false 403!
    const demoHost = await createThursdayDemoHost()
    demoHost.hub.applyProtectedBaselineUpdate(compiledOpsNn, [])
    const verifyFn = async (pat: string) => {
      if (pat === 'pat-repo-comm') return { login: 'ops_nn_repo_committer', name: 'OpsNN Repo Committer' }
      if (pat === 'pat-path-comm') return { login: 'foreach_path_committer', name: 'Foreach Path Committer' }
      throw new Error('401')
    }
    const svc = new CommunityMcpGatewayService({
      host: demoHost,
      auth: new GitcodeIdentityResolver({ repository: 'cann/ops-nn', verifyPatWithApi: verifyFn }),
    })
    const repoCommInbox = await svc.getMaintainerInbox('pat-repo-comm')
    assert.equal(repoCommInbox.viewer.role, 'committer')
    assert.equal(repoCommInbox.viewer.committerScope, 'repo_wide')
    assert.ok(repoCommInbox.cards.length > 0)
    assert.ok(repoCommInbox.cards.every(c => c.scopeAccess === 'authorized'))

    // Path-scoped `entry_configs` Committer stays strictly scoped to `ops/foreach`
    const pathCommInbox = await svc.getMaintainerInbox('pat-path-comm')
    assert.equal(pathCommInbox.viewer.role, 'committer')
    assert.equal(pathCommInbox.viewer.committerScope, 'path_scoped')
    assert.ok(pathCommInbox.cards.some(c => c.scopeAccess === 'out_of_scope_readonly'))
  })

  it('T48 · Active confirm_block receipt prevents false gate_unblocked_progress notification even if stale passed label exists', async () => {
    const demoHost = await createThursdayDemoHost()
    const issueNum = 505
    const author = 'ext_contributor_t48'
    const baseListItems = demoHost.listIndexedItems.bind(demoHost)
    const baseGetStatuses = demoHost.getContributorStatuses.bind(demoHost)
    const baseReceipts = demoHost.listAuditReceipts.bind(demoHost)
    demoHost.listIndexedItems = () => [
      ...baseListItems(),
      {
        kind: 'issue', number: issueNum, title: '[Documentation]: missing links', body: 'docs link feedback', state: 'open',
        author, labels: ['issue-check-passed'], assignees: [], changedPaths: [], stage: 'I1',
        updatedAt: '2026-12-14T09:19:02.000Z',
      },
    ]
    demoHost.getContributorStatuses = async (login: string) => [
      ...(await baseGetStatuses(login)),
      ...(login === author ? [{
        number: issueNum, kind: 'issue' as const, state: 'open' as const, updatedAt: '2026-12-14T09:19:02.000Z',
        title: '[Documentation]: missing links', author, stage: 'I1' as const,
        statusSummary: '在途推进中 (I1)', waitingReason: '已分诊', pendingApproverRoles: [],
        missingVerificationReceipts: [], nextContributorAction: '等待推进',
        appealEntry: { available: false, instruction: '' },
      }] : []),
    ]
    demoHost.listAuditReceipts = () => [
      ...baseReceipts(),
      {
        receiptId: 'rcpt-t48-block', timestamp: '2026-12-14T09:19:03.000Z', repository: demoHost.repository,
        targetKind: 'issue', targetNumber: issueNum, operatorLogin: 'eyehwan', operatorRole: 'maintainer',
        actionId: 'draft-t48', action: 'review_decision:confirm_block', targetRef: `Issue#${issueNum}`,
        gateVerdict: 'send_auto',
        trace: { snapshotId: 'snap', evaluatedDomainHash: 'h', baselineCommitSha: 'sha', gate: 'G3_EGRESS', effectiveMode: 'auto', circuitTripped: false, reasonCode: 'EXPLICIT_MAINTAINER_DRAFT_APPROVED' },
        platformNote: '已按维护者最终结论执行。',
      },
    ]
    const svc = new CommunityMcpGatewayService({
      host: demoHost,
      auth: new GitcodeIdentityResolver({
        repository: demoHost.repository,
        verifyPatWithApi: async pat => {
          if (pat === 'pat-t48') return { login: author, name: 'Ext T48' }
          throw new Error('401')
        },
      }),
    })
    const feed = await svc.getRoleNotifications('pat-t48')
    assert.ok(!feed.items.some(n => n.targetNumber === issueNum && n.category === 'gate_unblocked_progress'), 'must NOT emit 前置检查已通过 when confirm_block receipt is active')
    assert.ok(feed.items.some(n => n.targetNumber === issueNum && n.category === 'check_remediation_required'), 'must emit check_remediation_required instead')
  })

  it('T49 · Submitter receives submission_received notification, SA-configured token & fallback role align with SA config, and /mcp handles SSE GET 405 & __all__', async () => {
    const demoHost = await createThursdayDemoHost()
    const issueNum = 509
    const author = 'new_submitter_t49'
    const baseListItems = demoHost.listIndexedItems.bind(demoHost)
    const baseGetStatuses = demoHost.getContributorStatuses.bind(demoHost)
    demoHost.listIndexedItems = () => [
      ...baseListItems(),
      {
        kind: 'issue', number: issueNum, title: '[Bug]: fresh submission', body: 'fresh body', state: 'open',
        author, labels: [], assignees: [], changedPaths: [], stage: 'I0',
        updatedAt: '2026-12-15T01:00:00.000Z',
      },
    ]
    demoHost.getContributorStatuses = async (login: string) => [
      ...(await baseGetStatuses(login)),
      ...(login === author ? [{
        number: issueNum, kind: 'issue' as const, state: 'open' as const, updatedAt: '2026-12-15T01:00:00.000Z',
        title: '[Bug]: fresh submission', author, stage: 'I0' as const,
        statusSummary: '刚提交待受理 (I0)', waitingReason: '已进入自动检查与维护者分诊流程', pendingApproverRoles: ['maintainer'],
        missingVerificationReceipts: [], nextContributorAction: '等待系统检查与维护者确认',
        appealEntry: { available: false, instruction: '' },
      }] : []),
    ]

    let externalApiCalls = 0
    const auth = new GitcodeIdentityResolver({
      repository: demoHost.repository,
      resolveSaConfiguredToken: tok => tok === 'sa-configured-pat' ? { login: 'lsbtest_0001', name: 'SA Configured' } : undefined,
      verifyPatWithApi: async pat => {
        externalApiCalls += 1
        if (pat === 'pat-submitter-t49') return { login: author, name: 'Submitter T49' }
        throw new Error('401')
      },
    })
    const svc = new CommunityMcpGatewayService({ host: demoHost, auth })

    // 1. Submitter gets immediate `submission_received` notification even with no labels/assignees yet
    const feed = await svc.getRoleNotifications('pat-submitter-t49')
    const submittedNotice = feed.items.find(n => n.targetNumber === issueNum && n.category === 'submission_received')
    assert.ok(submittedNotice, 'submitter must receive submission_received notification immediately after submitting Issue/PR')
    assert.match(submittedNotice!.title, /Issue #509 已受理/)
    assert.match(submittedNotice!.summary, /结论：/)

    // 2. SA-configured token resolves directly without external API call; SA fallback grants maintainer (unless active candidate)
    const callsBeforeSa = externalApiCalls
    const baseCompiled = demoHost.hub.currentPolicy()
    const compiledWithFallback = {
      ...baseCompiled,
      service: {
        ...baseCompiled.service,
        egress: {
          ...baseCompiled.service.egress,
          attention: {
            ...baseCompiled.service.egress.attention,
            moduleFallbacks: { '*': ['lsbtest_0001'] },
          },
        },
      },
    }
    const saIdentity = await auth.resolveIdentity('sa-configured-pat', compiledWithFallback)
    assert.equal(externalApiCalls, callsBeforeSa, 'SA-configured token must resolve without external /user API call')
    assert.equal(saIdentity.login, 'lsbtest_0001')
    assert.equal(saIdentity.role, 'maintainer')

    // 3. HTTP /mcp handles GET Accept: text/event-stream -> 405, DELETE -> 204, and X-Community-Repo: __all__ cleanly
    const handler = createGatewayRequestHandler({
      service: svc,
      listAvailableProjects: () => [
        { id: 'repo-a', repository: demoHost.repository, platform: 'gitcode' },
        { id: 'repo-b', repository: 'sunmao666/ops-math', platform: 'gitcode' },
      ],
      resolveRepoService: sel => sel.includes('ops-nn') ? { service: svc, dispatcher: new McpProtocolDispatcher(svc) } : undefined,
    })
    const invoke = async (method: string, path: string, headers: Record<string, string>, body?: string) => {
      let statusCode = 0
      let resHeaders: Record<string, string | string[] | undefined> = {}
      let text = ''
      const req = {
        method,
        url: path,
        headers: { host: '127.0.0.1:3088', ...headers },
        async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(body) },
      }
      const res = {
        setHeader(k: string, v: string) { resHeaders[k.toLowerCase()] = v },
        writeHead(code: number, hdrs?: Record<string, string>) { statusCode = code; if (hdrs) for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = v },
        end(chunk?: string) { text += chunk ?? '' },
      }
      await handler(req as never, res as never)
      return { statusCode, headers: resHeaders, text }
    }
    const sseProbe = await invoke('GET', '/mcp', { accept: 'text/event-stream' })
    assert.equal(sseProbe.statusCode, 405)
    assert.match(String(sseProbe.headers.allow ?? ''), /POST/)
    const delRes = await invoke('DELETE', '/mcp', {})
    assert.equal(delRes.statusCode, 204)
    const allReposInit = await invoke(
      'POST',
      '/mcp',
      { 'content-type': 'application/json', authorization: 'Bearer pat-submitter-t49', 'x-community-repo': '__all__' },
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    )
    assert.equal(allReposInit.statusCode, 200)
    const parsedRpc = JSON.parse(allReposInit.text)
    assert.ok(Array.isArray(parsedRpc.result?.tools), 'X-Community-Repo: __all__ must normalize to multi-repo mode without UNKNOWN_COMMUNITY_REPO')
  })

  it('T50 · Aggregated item_activity_digest notifies submitter & maintainer of comments, label edits, and state changes without spam', async () => {
    const demoHost = await createThursdayDemoHost()
    const author = 'submitter_t50'
    const baseListItems = demoHost.listIndexedItems.bind(demoHost)
    const baseGetStatuses = demoHost.getContributorStatuses.bind(demoHost)

    const syntheticItems = Array.from({ length: 10 }, (_, idx) => {
      const num = 601 + idx
      return {
        kind: 'issue' as const,
        number: num,
        title: `Active issue #${num}`,
        body: 'body',
        state: num === 601 ? 'open' as const : (num === 602 ? 'closed' as const : 'open' as const),
        author,
        labels: ['bug'],
        assignees: [],
        changedPaths: [],
        stage: 'I1' as const,
        updatedAt: `2026-12-15T01:${String(30 - idx).padStart(2, '0')}:00.000Z`,
      }
    })
    demoHost.listIndexedItems = () => [...baseListItems(), ...syntheticItems]
    demoHost.getContributorStatuses = async (login: string) => [
      ...(await baseGetStatuses(login)),
      ...(login === author ? syntheticItems.map(item => ({
        number: item.number, kind: 'issue' as const, state: item.state, updatedAt: item.updatedAt,
        title: item.title, author, stage: item.stage,
        statusSummary: '在途推进中', waitingReason: '处理中', pendingApproverRoles: [],
        missingVerificationReceipts: [], nextContributorAction: '等待推进',
        appealEntry: { available: false, instruction: '' },
      })) : []),
    ]
    demoHost.listCollaborationSignals = () => syntheticItems.map(item => ({
      kind: 'issue' as const,
      number: item.number,
      activityDigest: {
        updatedAt: item.updatedAt,
        recentComments: item.number === 601
          ? [
              { actor: author, excerpt: '我自己的评论不应触发自己通知', at: '2026-12-15T01:09:00.000Z' },
              { actor: 'east_yang', excerpt: '请补充 CANN 版本与复现日志', at: '2026-12-15T01:10:00.000Z' },
              { actor: 'reviewer_b', excerpt: '已定位到算子边界问题', at: '2026-12-15T01:11:00.000Z' },
            ]
          : [{ actor: 'reviewer_b', excerpt: `更新 #${item.number}`, at: item.updatedAt }],
        addedLabels: item.number === 601 ? ['bug', 'priority/high'] : ['triage'],
        removedLabels: item.number === 601 ? ['needs-info'] : [],
        ...(item.number === 602 ? { stateChange: { from: 'open' as const, to: 'closed' as const, at: item.updatedAt } } : {}),
      },
    }))

    const svc = new CommunityMcpGatewayService({
      host: demoHost,
      auth: new GitcodeIdentityResolver({
        repository: demoHost.repository,
        allowDemoPersonas: true,
        verifyPatWithApi: async pat => {
          if (pat === 'pat-sub-t50') return { login: author, name: 'Submitter T50' }
          throw new Error('401')
        },
      }),
    })

    // 1. Submitter sees aggregated single digest for #601 (2 non-self comments + label edits), quiet unread_dot, and 10 items capped to 8 + 1 overflow digest
    const subFeed = await svc.getRoleNotifications('pat-sub-t50')
    const subDigests = subFeed.items.filter(n => n.category === 'item_activity_digest')
    assert.equal(subDigests.length, 9, '10 active items must cap to 8 individual digests + 1 folded overflow digest')
    const sub601 = subDigests.find(n => n.targetNumber === 601)
    assert.ok(sub601, 'submitter must receive aggregated digest for #601')
    assert.equal(sub601!.deliveryLevel, 'unread_dot', 'aggregated activity digest must stay quiet unread_dot (never urgent_popup)')
    assert.match(sub601!.title, /2 条新评论/)
    assert.match(sub601!.title, /标签调整/)
    assert.match(sub601!.summary, /\+bug、\+priority\/high、-needs-info/)
    assert.doesNotMatch(sub601!.summary, /我自己的评论/, 'self-authored comments must be filtered out')
    assert.ok(subDigests.some(n => n.targetKind === 'repo' && /另有 2 项/.test(n.title)), 'overflow items must fold into 1 compact digest')

    // 2. Maintainer sees aggregated digest including state change on #602 (closed) and #601 comments (excluding own comment by east_yang)
    const maintFeed = await svc.getRoleNotifications('demo-pat-east_yang')
    const maintDigests = maintFeed.items.filter(n => n.category === 'item_activity_digest')
    const maint601 = maintDigests.find(n => n.targetNumber === 601)
    assert.ok(maint601, 'maintainer must receive aggregated digest for #601')
    assert.match(maint601!.title, /2 条新评论/, 'maintainer sees submitter + reviewer_b comments, excluding east_yang own comment')
    const maint602 = maintDigests.find(n => n.targetNumber === 602)
    assert.ok(maint602, 'maintainer must receive state-change digest for closed #602')
    assert.match(maint602!.title, /状态已关闭/)
  })

  it('T51: notifications explicitly classify actionIntent (fyi / decision / modify), omit next-step for fyi, support MCP intent filter, and reviewConclusion parses new review footer accurately', async () => {
    const { reviewConclusion } = await import('../src/gateway/review-verdict.ts')
    assert.equal(
      reviewConclusion('This is by an automated agent, not a human.\n\n**correctness**\n\n逻辑清晰，未发现问题。\n\n---\n### 最终结论与下一步建议\n- **最终结论**：评审通过（未发现明显问题，具备合入条件）\n- **下一步动作建议**：提交者无需改动；请维护者核对门禁状态后推进合入。'),
      'approved',
      'approved review comment with structured conclusion footer must classify as approved',
    )
    assert.equal(
      reviewConclusion('This is by an automated agent, not a human.\n\n**correctness**\n\n空列表没有拦住。\n\n---\n### 最终结论与下一步建议\n- **最终结论**：建议修改（需先修复上述 1 项评审意见）\n- **下一步动作建议**：请提交者按行级/汇总意见完成修改并推送新提交，系统将自动触发增量复审。'),
      'changes_requested',
      'findings review comment with structured conclusion footer must classify as changes_requested',
    )

    const demoHost = await createThursdayDemoHost()
    const author = 'contrib_t51'
    const baseListItems = demoHost.listIndexedItems.bind(demoHost)
    const baseGetStatuses = demoHost.getContributorStatuses.bind(demoHost)
    const now = '2026-12-15T02:00:00.000Z'
    demoHost.listIndexedItems = () => [
      ...baseListItems(),
      {
        kind: 'pr', number: 701, title: 'PR needs fix', body: 'body', state: 'open',
        author, labels: [], assignees: ['east_yang'], changedPaths: ['src/a.ts'], stage: 'P5', updatedAt: now,
      },
      {
        kind: 'pr', number: 702, title: 'PR approved ready', body: 'body', state: 'open',
        author, labels: [], assignees: ['east_yang'], changedPaths: ['src/b.ts'], stage: 'P7', updatedAt: now,
      },
    ]
    demoHost.getContributorStatuses = async (login: string) => [
      ...(await baseGetStatuses(login)),
      ...(login === author ? [
        {
          number: 701, kind: 'pr' as const, state: 'open' as const, updatedAt: now,
          title: 'PR needs fix', author, stage: 'P5' as const,
          statusSummary: '需按评审意见修改', waitingReason: '评审发现空指针风险',
          pendingApproverRoles: [], missingVerificationReceipts: [],
          nextContributorAction: '修复空指针后重新推送提交',
          appealEntry: { available: false, instruction: '' },
          prReviewFeedback: {
            verdict: 'changes_requested' as const, verdictLabel: '需修改',
            reviewers: ['Correctness'], findingCount: 1, summary: '空列表未校验导致异常',
            findings: [{ reviewer: 'Correctness', path: 'src/a.ts', line: 12, excerpt: '未判空', updatedAt: now }],
            localCodingAgentCommand: '',
          },
        },
        {
          number: 702, kind: 'pr' as const, state: 'open' as const, updatedAt: now,
          title: 'PR approved ready', author, stage: 'P7' as const,
          statusSummary: '评审通过等待合入', waitingReason: '等待维护者合入',
          pendingApproverRoles: ['maintainer'], missingVerificationReceipts: [],
          nextContributorAction: '无需修改，等待合入',
          appealEntry: { available: false, instruction: '' },
          prReviewFeedback: {
            verdict: 'approved' as const, verdictLabel: '已通过',
            reviewers: ['Correctness'], findingCount: 0, summary: '逻辑清晰，具备合入条件',
            findings: [],
            localCodingAgentCommand: '',
          },
        },
      ] : []),
    ]
    demoHost.listCollaborationSignals = () => [
      {
        kind: 'pr', number: 702, mergeable: true,
        prReviewFeedback: {
          verdict: 'approved', verdictLabel: '已通过',
          reviewers: ['Correctness'], findingCount: 0, summary: '逻辑清晰，具备合入条件',
          findings: [],
          localCodingAgentCommand: '',
        },
      },
    ]

    const svc = new CommunityMcpGatewayService({
      host: demoHost,
      auth: new GitcodeIdentityResolver({
        repository: demoHost.repository,
        allowDemoPersonas: true,
        verifyPatWithApi: async pat => {
          if (pat === 'pat-t51') return { login: author, name: 'Contrib T51' }
          throw new Error('401')
        },
      }),
    })

    // Contributor view: changes_requested -> modify (with recommendedAction); approved & submission_received -> fyi (no recommendedAction)
    const subFeed = await svc.getRoleNotifications('pat-t51')
    const pr701Review = subFeed.items.find(n => n.category === 'pr_review_feedback' && n.targetNumber === 701)
    assert.ok(pr701Review)
    assert.equal(pr701Review!.actionIntent, 'modify')
    assert.ok(pr701Review!.recommendedAction, 'modify notification must include concrete next-step action')
    assert.match(pr701Review!.summary, /结论：.*评审方：.*要点：/)

    const pr702Review = subFeed.items.find(n => n.category === 'pr_review_feedback' && n.targetNumber === 702)
    assert.ok(pr702Review)
    assert.equal(pr702Review!.actionIntent, 'fyi')
    assert.equal(pr702Review!.recommendedAction, undefined, 'fyi notification must NOT carry recommendedAction')

    const subReceived = subFeed.items.find(n => n.category === 'submission_received' && n.targetNumber === 701)
    assert.ok(subReceived)
    assert.equal(subReceived!.actionIntent, 'fyi')
    assert.equal(subReceived!.recommendedAction, undefined)

    // Maintainer view: pr_ready_to_merge -> decision (with recommendedAction)
    const maintFeed = await svc.getRoleNotifications('demo-pat-east_yang')
    const readyMerge = maintFeed.items.find(n => n.category === 'pr_ready_to_merge' && n.targetNumber === 702)
    assert.ok(readyMerge)
    assert.equal(readyMerge!.actionIntent, 'decision')
    assert.ok(readyMerge!.recommendedAction, 'decision notification must include next decision action')

    // MCP protocol tool supports actionIntent filter
    const { McpProtocolDispatcher } = await import('../src/mcp/protocol.ts')
    const mcp = new McpProtocolDispatcher(svc)
    const rpcRes = await mcp.dispatch({
      jsonrpc: '2.0',
      id: 51,
      method: 'tools/call',
      params: { name: 'community_my_notifications', arguments: { actionIntent: 'modify' } },
    }, 'pat-t51')
    assert.ok(rpcRes && !('error' in rpcRes))
    const text = (rpcRes.result as { content: Array<{ text: string }> }).content[0]!.text
    const parsed = JSON.parse(text) as { items: Array<{ actionIntent?: string; targetNumber?: number }> }
    assert.ok(parsed.items.length >= 1)
    assert.ok(parsed.items.every(i => i.actionIntent === 'modify'))
    assert.ok(parsed.items.some(i => i.targetNumber === 701))
  })

  it('T52: issue_root_cause_dedup offers explicit next-step actions (keep_all_linked, close_current, keep_independent) and executes card close_current_duplicate_decision', async () => {
    const f = await uxFixture()
    f.items.push({
      number: 511, kind: 'issue', state: 'open', title: 'fix(rms_norm): duplicate check',
      author: 'zhangyujia77', labels: [], assignees: [], updatedAt: new Date().toISOString(),
    })
    f.seed('draft_ev_dedup_related', 511)
    const relatedDraft = f.host.gatedForge.draftQueue[0]!
    Object.assign(relatedDraft, {
      scenarioId: 'issue_root_cause_dedup',
      payload: {
        op: 'comment', number: 511, isPull: false, source: 'gitcode',
        body: '### 同根查重与归并\n\n| 检查项 | 检查结果 |\n| --- | --- |\n| **同根查重（intake-dedup）** | **存在关联历史单** |\n\n- **结论说明**：与 #122、#123 同根相关。\n\n**下一步建议**：请维护者判断是否需要归并。',
      },
    })
    const inbox1 = await f.service.getMaintainerInbox('demo-pat-east_yang')
    const rev1 = inbox1.cards.find(c => c.heldDraft?.actionId === relatedDraft.actionId)!.heldDraft!.structuredReview!
    assert.equal(rev1.decisionForm.defaultOutcome, 'keep_all_linked')
    assert.deepEqual(rev1.decisionForm.options.map(o => o.value), ['keep_all_linked', 'close_current', 'keep_independent'])

    // Add companion closeIssue draft -> default shifts to close_current
    f.host.gatedForge.draftQueue.push({
      ...relatedDraft,
      actionId: 'draft_ev_dedup_close',
      kind: 'close_or_merge',
      payload: { op: 'closeIssue', number: 511, isPull: false, source: 'gitcode', reason: 'not_planned' },
    })
    const inbox2 = await f.service.getMaintainerInbox('demo-pat-east_yang')
    const rev2 = inbox2.cards.find(c => c.heldDraft?.actionId === relatedDraft.actionId)!.heldDraft!.structuredReview!
    assert.equal(rev2.decisionForm.defaultOutcome, 'close_current')
    assert.deepEqual(rev2.decisionForm.options.map(o => o.value), ['close_current', 'keep_all_linked', 'keep_independent'])

    // Verify submit with close_current rewrites related text into duplicate-close comment and forwards finalOutcome
    let capturedExec: any
    f.host.executeHeldDraftAction = async (req: any) => {
      capturedExec = req
      return { ok: true, note: '已确认重复并关闭当前 Issue #511' }
    }
    const execClose = await f.service.reviewHeldDraft('demo-pat-east_yang', {
      actionId: relatedDraft.actionId,
      decision: 'approve',
      finalOutcome: 'close_current',
    })
    assert.equal(execClose.ok, true)
    assert.equal(capturedExec?.override?.finalOutcome, 'close_current')
    assert.match(String(capturedExec?.editedBody ?? ''), /重复单·已关闭当前单/)
    assert.match(String(capturedExec?.editedBody ?? ''), /#122/)

    // Verify standalone root_cause_dedup card supports close_current_duplicate_decision
    const demoHost = await createThursdayDemoHost()
    let closedNum = 0
    const rawForge = demoHost.gatedForge as any
    const origClose = rawForge.closeIssue?.bind(rawForge)
    rawForge.closeIssue = async (num: number, reason?: string) => {
      closedNum = num
      if (origClose) return origClose(num, reason)
    }
    const dedupSvc = new CommunityMcpGatewayService({
      host: demoHost,
      auth: new GitcodeIdentityResolver({ repository: demoHost.repository, allowDemoPersonas: true }),
    })
    const dedupInbox = await dedupSvc.getMaintainerInbox('demo-pat-east_yang')
    const dedupCard = dedupInbox.cards.find(c => c.category === 'root_cause_dedup')
    assert.ok(dedupCard)
    const closeCardRes = await dedupSvc.confirmCardDecision('demo-pat-east_yang', {
      cardId: dedupCard!.cardId,
      action: 'close_current_duplicate_decision',
      note: '确认与主单重复，关闭当前单',
    })
    assert.equal(closeCardRes.ok, true)
    assert.equal(closedNum, dedupCard!.targetNumbers[0])
    assert.match(closeCardRes.receipt.platformNote, /关闭当前单/)
  })

  it('T55: Issue auto-fix PR AI review feedback notifies its assigned responsible owner and avoids spamming unrelated maintainers', async () => {
    const f = await uxFixture()
    f.add(88, {
      kind: 'pr',
      author: 'sa-bot',
      assignees: ['Nice_try'],
      title: 'docs: auto-fix aclnnForeachAddScalarV2 README (Fixes #370)',
    })
    f.signals.push({
      kind: 'pr',
      number: 88,
      isAgentPr: true,
      headSha: 'feedface1234',
      prReviewFeedback: {
        verdict: 'changes_requested',
        verdictLabel: '需按评审意见修改',
        reviewers: ['Correctness', 'Maintainability'],
        findingCount: 2,
        revisionFingerprint: 'rev-88-feedface',
        summary: '补齐 DOUBLE/INT64 类型表格说明',
        findings: [
          { reviewer: 'Correctness', path: 'docs/README.md', excerpt: '补齐 DOUBLE/INT64 类型表格说明', updatedAt: '2026-12-18T16:45:00Z' },
        ],
        localCodingAgentCommand: '',
      },
    })
    // Assigned owner (`Nice_try`) receives the AI review feedback notice
    const ownerFeed = await f.service.getRoleNotifications('demo-pat-Nice_try')
    const ownerNotice = ownerFeed.items.find(n => n.notificationId === 'pr-review-maint:88:rev-88-feedface')
    assert.ok(ownerNotice, 'assigned PR owner must receive Issue auto-fix PR review feedback')
    assert.equal(ownerNotice?.audienceReason, '你是责任人（自动修复 PR）')

    // Unrelated maintainer (`east_yang`) must NOT be spammed when an explicit responsible owner is assigned
    const otherMaintainerFeed = await f.service.getRoleNotifications('demo-pat-east_yang')
    const leaked = otherMaintainerFeed.items.find(n => n.notificationId === 'pr-review-maint:88:rev-88-feedface')
    assert.equal(leaked, undefined, 'unrelated maintainer should not receive review feedback when PR already has an assigned owner')
  })

  it('T56: suppresses pure SA auto-pipeline label digests, stops broadcasting assigned item digests to unrelated maintainers, and suppresses contributor author notices on bot-authored auto-fix PRs', async () => {
    const f = await uxFixture()
    // 1. Issue #379 with pure SA auto-pipeline label edits (+area/foreach, +good-first-issue, +issue-check-passed, +kind/docs)
    f.add(379, {
      kind: 'issue',
      author: 'zhangyujia77',
      assignees: ['Nice_try'],
      labels: ['area/foreach', 'good-first-issue', 'issue-check-passed', 'kind/docs'],
      stage: 'I2',
    })
    f.signals.push({
      kind: 'issue',
      number: 379,
      activityDigest: {
        updatedAt: '2026-12-18T17:54:27Z',
        recentComments: [],
        addedLabels: ['area/foreach', 'good-first-issue', 'issue-check-passed', 'kind/docs'],
        removedLabels: [],
      },
    })
    // 2. Issue #380 assigned to Nice_try with a human comment -> author & assignee see it, unrelated maintainer east_yang does NOT
    f.add(380, {
      kind: 'issue',
      author: 'zhangyujia77',
      assignees: ['Nice_try'],
      labels: ['issue-check-passed'],
      stage: 'I1',
    })
    f.signals.push({
      kind: 'issue',
      number: 380,
      activityDigest: {
        updatedAt: '2026-12-18T17:55:00Z',
        recentComments: [{ actor: 'reviewer_x', excerpt: '请补充日志片段', at: '2026-12-18T17:55:00Z' }],
        addedLabels: [],
        removedLabels: [],
      },
    })
    // 3. Auto-fix PR #29 whose GitCode author happens to share maintainer PAT (`east_yang`)
    f.add(29, {
      kind: 'pr',
      author: 'east_yang',
      assignees: ['Nice_try'],
      stage: 'P1',
      prReviewFeedback: {
        verdict: 'changes_requested',
        verdictLabel: '需按评审意见修改',
        reviewers: ['Correctness'],
        findingCount: 1,
        revisionFingerprint: 'rev-29-bot',
        summary: '修正表格格式',
        findings: [{ reviewer: 'Correctness', path: 'docs/README.md', excerpt: '修正表格格式', updatedAt: '2026-12-18T17:56:00Z' }],
        localCodingAgentCommand: '',
      },
    })
    f.signals.push({
      kind: 'pr',
      number: 29,
      isAgentPr: true,
      headSha: 'abc123',
      prReviewFeedback: {
        verdict: 'changes_requested',
        verdictLabel: '需按评审意见修改',
        reviewers: ['Correctness'],
        findingCount: 1,
        revisionFingerprint: 'rev-29-bot',
        summary: '修正表格格式',
        findings: [{ reviewer: 'Correctness', path: 'docs/README.md', excerpt: '修正表格格式', updatedAt: '2026-12-18T17:56:00Z' }],
        localCodingAgentCommand: '',
      },
    })

    const contribFeed = await f.service.getRoleNotifications('demo-pat-zhangyujia77')
    const assigneeFeed = await f.service.getRoleNotifications('demo-pat-Nice_try')
    const otherMaintFeed = await f.service.getRoleNotifications('demo-pat-east_yang')

    // #379 pure auto-pipeline label digest must be suppressed for ALL three roles
    assert.equal(contribFeed.items.some(n => n.targetNumber === 379 && n.category === 'item_activity_digest'), false)
    assert.equal(assigneeFeed.items.some(n => n.targetNumber === 379 && n.category === 'item_activity_digest'), false)
    assert.equal(otherMaintFeed.items.some(n => n.targetNumber === 379 && n.category === 'item_activity_digest'), false)

    // #380 assigned issue comment digest reaches author & assignee, NOT unrelated maintainer east_yang
    assert.equal(contribFeed.items.some(n => n.targetNumber === 380 && n.category === 'item_activity_digest'), true)
    assert.equal(assigneeFeed.items.some(n => n.targetNumber === 380 && n.category === 'item_activity_digest'), true)
    assert.equal(otherMaintFeed.items.some(n => n.targetNumber === 380 && n.category === 'item_activity_digest'), false)

    // PR #29 (isAgentPr) must NOT emit contributor "你是作者" notices to east_yang, while assignee Nice_try gets pr-review-maint
    assert.equal(otherMaintFeed.items.some(n => n.targetNumber === 29 && (n.category === 'submission_received' || n.category === 'triage_assigned_author' || n.category === 'pr_review_feedback')), false)
    assert.equal(assigneeFeed.items.some(n => n.notificationId === 'pr-review-maint:29:rev-29-bot'), true)
  })

})
