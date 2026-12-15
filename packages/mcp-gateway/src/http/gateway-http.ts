import { compareNotifications } from '../gateway/workflow-presentation.ts'
/**
 * Loopback User MCP Collaboration HTTP Server (`createGatewayHttpServer`).
 *
 * Exposes:
 * 1. `POST /mcp` — Standard Streamable HTTP MCP JSON-RPC 2.0 endpoint (consumed by Coding Agents & Webview MCP inspector);
 * 2. `/gateway/api/*` — Role-authenticated REST endpoints for the VS Code / Antigravity / OpenCode Sidebar Webview;
 * 3. `/` — Standalone & embeddable Sidebar Webview UI static assets;
 * 4. Hard physical isolation guard: explicitly blocks any `/orchestrator/*` Admin Panel path (`403 ADMIN_PANEL_PHYSICALLY_ISOLATED`).
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync, type Stats } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GatewayAuthError } from '../auth/gitcode-identity.ts'
import { CommunityMcpGatewayService, GatewayDomainError, type CardDecisionAction } from '../gateway/core-service.ts'
import { LIST_REPOSITORIES_TOOL, listMcpToolsForRank, McpProtocolDispatcher, roleRankOf, WORKSPACE_SUMMARY_TOOL, type JsonRpcRequest, type JsonRpcResponse } from '../mcp/protocol.ts'
import {
  MCP_GATEWAY_VERSION,
  type CrossRepoAggregatedWorkspaceView,
  type CrossRepoPendingItemSummary,
  type CrossRepoRepoBucketSummary,
  type RoleNotificationItem,
} from '../types.ts'

const HERE = fileURLToPath(new URL('.', import.meta.url))

function resolveDefaultWebviewMediaDir(): string {
  const explicit = process.env.COMMUNITY_MCP_MEDIA_DIR?.trim()
  if (explicit) return resolve(explicit)
  const candidates = [
    resolve(HERE, '../../../../extensions/community-collab-sidebar/media'),
    resolve(HERE, '../../extensions/community-collab-sidebar/media'),
    resolve(HERE, '../../../extensions/community-collab-sidebar/media'),
    resolve(process.cwd(), 'extensions/community-collab-sidebar/media'),
    resolve(process.cwd(), '../extensions/community-collab-sidebar/media'),
  ]
  for (const dir of candidates) {
    if (existsSync(resolve(dir, 'index.html'))) return dir
  }
  return candidates[0]!
}

const DEFAULT_WEBVIEW_MEDIA_DIR = resolveDefaultWebviewMediaDir()

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
}

export function resolveGatewayBindHost(explicitBindHost?: string): string {
  const candidate = (explicitBindHost ?? process.env.COMMUNITY_MCP_HOST ?? '').trim()
  return candidate || '127.0.0.1'
}

export function parseAllowedHostsEnv(rawEnv?: string): readonly string[] {
  const raw = rawEnv ?? process.env.COMMUNITY_MCP_ALLOWED_HOSTS ?? ''
  if (!raw.trim()) return []
  return raw
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean)
}

function parseHostHeaderParts(rawHost: string): { readonly full: string; readonly hostOnly: string; readonly bracketedHost: string } | undefined {
  const trimmed = rawHost.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']')
    if (closeIdx <= 1) return undefined
    const ipv6Body = trimmed.slice(1, closeIdx)
    const rest = trimmed.slice(closeIdx + 1)
    if (rest && !/^:\d{1,5}$/.test(rest)) return undefined
    return {
      full: trimmed.toLowerCase(),
      hostOnly: ipv6Body.toLowerCase(),
      bracketedHost: `[${ipv6Body.toLowerCase()}]`,
    }
  }
  const colonIdx = trimmed.lastIndexOf(':')
  if (colonIdx > 0 && /^\d{1,5}$/.test(trimmed.slice(colonIdx + 1))) {
    const hostPart = trimmed.slice(0, colonIdx)
    if (hostPart.includes(':')) return undefined
    return {
      full: trimmed.toLowerCase(),
      hostOnly: hostPart.toLowerCase(),
      bracketedHost: hostPart.toLowerCase(),
    }
  }
  if (trimmed.includes(':')) return undefined
  return {
    full: trimmed.toLowerCase(),
    hostOnly: trimmed.toLowerCase(),
    bracketedHost: trimmed.toLowerCase(),
  }
}

function isLoopbackHostOnly(hostOnly: string): boolean {
  return hostOnly === '127.0.0.1' || hostOnly === 'localhost' || hostOnly === '::1'
}

export function isAllowedGatewayHost(
  hostHeader: string,
  options?: {
    readonly bindHost?: string
    readonly allowedHosts?: readonly string[]
  },
): boolean {
  const parts = parseHostHeaderParts(hostHeader)
  if (!parts) return false
  if (isLoopbackHostOnly(parts.hostOnly)) {
    return true
  }

  const mergedAllowed = [
    ...(options?.allowedHosts ?? []),
    ...parseAllowedHostsEnv(),
  ]
  for (const rawRule of mergedAllowed) {
    const rule = rawRule.trim().toLowerCase()
    if (!rule) continue
    if (rule === '*') return true
    if (rule === parts.full || rule === parts.hostOnly || rule === parts.bracketedHost) {
      return true
    }
  }

  const bindHost = resolveGatewayBindHost(options?.bindHost).toLowerCase().replace(/^\[|\]$/g, '')
  if (!isLoopbackHostOnly(bindHost)) {
    if (bindHost === '0.0.0.0' || bindHost === '::') {
      // Direct IP:Port joint debugging (e.g. `http://192.168.x.x:3088/mcp`): permit numeric IP literals
      // while continuing to block arbitrary domain names (preserving DNS-rebinding protection).
      return isIP(parts.hostOnly) !== 0
    }
    if (parts.hostOnly === bindHost) {
      return true
    }
  }

  return false
}

function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  hostOptions: { readonly bindHost?: string; readonly allowedHosts?: readonly string[] },
): boolean {
  const origin = req.headers.origin
  if (origin) {
    let allowed = origin.startsWith('vscode-webview://')
    if (!allowed) {
      try {
        const parsedOrigin = new URL(origin)
        if (parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:') {
          allowed = isAllowedGatewayHost(parsedOrigin.host, hostOptions)
        }
      } catch {
        allowed = false
      }
    }
    if (!allowed) return false
    res.setHeader('access-control-allow-origin', origin)
    res.setHeader('vary', 'Origin')
    res.setHeader('access-control-allow-headers', 'authorization, content-type, accept, mcp-session-id, mcp-protocol-version, x-community-token, x-community-repo, x-community-platform')
    res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS')
  }
  return true
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

async function readJsonValue(req: IncomingMessage, maxBytes = 256 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new GatewayDomainError(400, 'PAYLOAD_TOO_LARGE', `请求体超过 ${maxBytes} 字节上限`)
    }
    chunks.push(buf)
  }
  if (total === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new GatewayDomainError(400, 'INVALID_JSON', '请求体不是合法的 JSON')
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<Record<string, unknown>> {
  const parsed = await readJsonValue(req, maxBytes)
  return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed as Record<string, unknown> : {}
}

function extractBearerToken(req: IncomingMessage, url: URL): string | undefined {
  const authHeader = req.headers.authorization
  if (typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, '').trim()
  }
  const customHeader = req.headers['x-community-token']
  if (typeof customHeader === 'string' && customHeader.trim()) {
    return customHeader.trim()
  }
  const queryToken = url.searchParams.get('token')
  return queryToken ? queryToken.trim() : undefined
}

export interface PeerRepositorySummary {
  readonly id: string
  readonly repository: string
  readonly platform?: 'gitcode' | 'github'
}

export interface CreateGatewayHttpServerOptions {
  readonly service: CommunityMcpGatewayService
  readonly dispatcher?: McpProtocolDispatcher
  /** Optional peer multi-repo router (`X-Community-Repo` header, `?repo=` query, or MCP tool argument `repo`). */
  readonly resolveRepoService?: (repoSelector: string) => {
    readonly service: CommunityMcpGatewayService
    readonly dispatcher: McpProtocolDispatcher
  } | undefined
  /** Optional list of all equal peer repositories exposed on `/gateway/api/repos`, `/gateway/api/health`, and `community_list_repositories`. */
  readonly listAvailableProjects?: () => readonly PeerRepositorySummary[]
  readonly mediaDir?: string
  readonly bindHost?: string
  readonly allowedHosts?: readonly string[]
}

export function createGatewayRequestHandler(
  options: CreateGatewayHttpServerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const fallbackService = options.service
  const fallbackDispatcher = options.dispatcher ?? new McpProtocolDispatcher(fallbackService)
  const gatewayStartedAtMs = Date.now()
  const resolvedMediaRoot = resolve(options.mediaDir ?? DEFAULT_WEBVIEW_MEDIA_DIR)
  const hostCheckOptions = {
    ...(options.bindHost !== undefined ? { bindHost: options.bindHost } : {}),
    ...(options.allowedHosts !== undefined ? { allowedHosts: options.allowedHosts } : {}),
  }

  const listPeerRepos = (): readonly PeerRepositorySummary[] => options.listAvailableProjects?.() ?? []
  const WORKSPACE_SUMMARY_CACHE_TTL_MS = 8_000
  const workspaceSummaryCache = new Map<string, { readonly expiresAt: number; readonly value: CrossRepoAggregatedWorkspaceView }>()
  const workspaceSummaryInFlight = new Map<string, Promise<CrossRepoAggregatedWorkspaceView>>()
  const invalidateWorkspaceSummaryCache = (): void => {
    workspaceSummaryCache.clear()
  }
  const workspaceSummaryKey = (token: string | undefined, peerRepos: readonly PeerRepositorySummary[]): string => {
    const tokenHash = createHash('sha256').update(token ?? '').digest('hex').slice(0, 16)
    const repoKey = peerRepos.map(r => `${r.platform ?? ''}:${r.repository.toLowerCase()}`).join('|')
    return `${tokenHash}::${repoKey}`
  }

  const extractInlineRepoSelector = (rpcItem: unknown): { readonly repo?: string; readonly stripped: unknown } => {
    if (!rpcItem || typeof rpcItem !== 'object') return { stripped: rpcItem }
    const reqObj = rpcItem as Record<string, unknown>
    const params = reqObj.params
    if (!params || typeof params !== 'object') return { stripped: rpcItem }
    const paramsObj = params as Record<string, unknown>
    const qualify = (rawRepo: string, rawPlatform?: unknown): string => {
      const repoTrimmed = rawRepo.trim()
      if (!repoTrimmed || /^(?:github|gitcode|atomgit):/i.test(repoTrimmed)) return repoTrimmed
      const plat = typeof rawPlatform === 'string' ? rawPlatform.trim().toLowerCase() : ''
      return (plat === 'github' || plat === 'gitcode' || plat === 'atomgit') ? `${plat}:${repoTrimmed}` : repoTrimmed
    }
    const pickRepoField = (obj: Record<string, unknown>): { readonly selector?: string; readonly rest: Record<string, unknown> } => {
      const rawRepo = typeof obj.repo === 'string' && obj.repo.trim()
        ? obj.repo.trim()
        : (typeof obj.repository === 'string' && obj.repository.trim() ? obj.repository.trim() : '')
      if (!rawRepo && typeof obj.platform !== 'string') return { rest: obj }
      const { repo: _r, repository: _rep, platform: rawPlatform, ...rest } = obj
      return {
        ...(rawRepo ? { selector: qualify(rawRepo, rawPlatform) } : {}),
        rest,
      }
    }
    const fromParams = pickRepoField(paramsObj)
    if (fromParams.selector) {
      return { repo: fromParams.selector, stripped: { ...reqObj, params: fromParams.rest } }
    }
    if ((reqObj.method === 'tools/call' || reqObj.method === 'prompts/get') && paramsObj.arguments && typeof paramsObj.arguments === 'object') {
      const argsObj = paramsObj.arguments as Record<string, unknown>
      const fromArgs = pickRepoField(argsObj)
      if (fromArgs.selector || fromArgs.rest !== argsObj) {
        return {
          ...(fromArgs.selector ? { repo: fromArgs.selector } : {}),
          stripped: { ...reqObj, params: { ...paramsObj, arguments: fromArgs.rest } },
        }
      }
    }
    return { stripped: rpcItem }
  }

  const buildCrossRepoWorkspaceSummary = async (
    token: string | undefined,
    isMultiRepo: boolean,
    peerRepos: readonly PeerRepositorySummary[],
  ): Promise<CrossRepoAggregatedWorkspaceView> => {
    const cacheKey = workspaceSummaryKey(token, peerRepos)
    const cached = workspaceSummaryCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) return cached.value
    const pending = workspaceSummaryInFlight.get(cacheKey)
    if (pending) return pending

    const task = (async (): Promise<CrossRepoAggregatedWorkspaceView> => {
    const targets: readonly PeerRepositorySummary[] = peerRepos.length > 0 && options.resolveRepoService
      ? peerRepos
      : [{ id: 'single', repository: fallbackService.getHealthSnapshot().repository }]

    const slugCounts = new Map<string, number>()
    for (const p of targets) {
      const k = p.repository.toLowerCase()
      slugCounts.set(k, (slugCounts.get(k) ?? 0) + 1)
    }

    const resolveTargetService = (item: PeerRepositorySummary): CommunityMcpGatewayService => {
      if (peerRepos.length > 0 && options.resolveRepoService) {
        const ambiguous = (slugCounts.get(item.repository.toLowerCase()) ?? 0) > 1
        const qualified = item.platform ? `${item.platform}:${item.repository}` : undefined
        if (ambiguous) {
          return (qualified ? options.resolveRepoService(qualified)?.service : undefined)
            ?? options.resolveRepoService(item.id)?.service
            ?? options.resolveRepoService(item.repository)?.service
            ?? fallbackService
        }
        return options.resolveRepoService(item.repository)?.service
          ?? options.resolveRepoService(item.id)?.service
          ?? (qualified ? options.resolveRepoService(qualified)?.service : undefined)
          ?? fallbackService
      }
      return fallbackService
    }

    const perRepoResults = await Promise.all(targets.map(async (item) => {
      const svc = resolveTargetService(item)
      try {
        const viewer = await svc.authenticate(token)
        const isMaint = viewer.capabilities.canViewMaintainerInbox
        const [inbox, myWork, notifFeed] = await Promise.all([
          isMaint ? svc.getMaintainerInbox(token, { summaryOnly: true }) : Promise.resolve(undefined),
          svc.getMyWorkStatus(token),
          !isMaint ? svc.getRoleNotifications(token) : Promise.resolve(undefined),
        ])

        const ackIds = isMaint
          ? (inbox?.acknowledgedNotificationIds ?? [])
          : (notifFeed?.acknowledgedIds ?? [])
        const ackSet = new Set(ackIds)
        const rawNotifs: readonly RoleNotificationItem[] = isMaint
          ? (inbox?.notifications ?? [])
          : (notifFeed?.items ?? [])
        const unreadNotifs = rawNotifs.filter(n => n.deliveryLevel !== 'silent' && !ackSet.has(n.notificationId))
        const urgentUnread = unreadNotifs.filter(n => n.deliveryLevel === 'urgent_popup' || (!n.deliveryLevel && n.severity === 'action_needed'))

        const unresolvedCards = (inbox?.cards ?? []).filter(
          c => c.authorityStatus === 'Hypothesis_Pending_Human_Decision'
            && (c.scopeAccess !== 'out_of_scope_readonly' || Boolean(viewer.candidateObservation)),
        )
        const assignedDecisions = unresolvedCards.filter(c => c.routingBucket === 'assigned_to_me')

        const openMyItems = (myWork.items ?? []).filter(i => i.state !== 'closed' && i.state !== 'merged' && !/已合入|已关闭/.test(i.statusSummary))
        const actionMyItems = openMyItems.filter(i =>
          Boolean(i.ciDiagnosis)
          || Boolean(i.mergeConflict)
          || Boolean(i.prReviewFeedback && i.prReviewFeedback.verdict === 'changes_requested')
          || ['out_of_scope', 'invalid', 'needs_info'].includes(i.issueVerification?.verdict ?? '')
          || /待补充|待整改|未通过|复核|重复|待你修改|待你核对|待核对|超出本仓范围/.test(i.statusSummary)
          || (i.prReviewFeedback?.verdict !== 'commented' && /评审意见/.test(i.statusSummary)),
        )

        const resolvedPlatform = item.platform ?? (viewer.platform as 'gitcode' | 'github' | 'atomgit' | undefined)
        const pendingItems: CrossRepoPendingItemSummary[] = [
          ...unresolvedCards.map(c => {
            const isPull = c.category === 'competing_pr_selection' || Boolean(c.heldDraft?.isPull)
            const sr = c.heldDraft?.structuredReview
            const rawPreview = (
              sr?.analysis.parsedConclusion?.reason
              || sr?.analysis.parsedConclusion?.nextStep
              || (c.heldDraft?.proposedBody
                ? c.heldDraft.proposedBody
                    .replace(/<!--[\s\S]*?-->/g, ' ')
                    .replace(/<details>[\s\S]*?<\/details>/gi, ' ')
                    .replace(/[#*_`>|]/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim()
                : '')
            )
            const approvalContentPreview = rawPreview
              ? (rawPreview.length > 140 ? `${rawPreview.slice(0, 139)}…` : rawPreview)
              : undefined
            const targetTitle = sr?.target.title
            return {
              repository: item.repository,
              ...(resolvedPlatform ? { platform: resolvedPlatform } : {}),
              kind: 'decision_card' as const,
              id: c.cardId,
              priority: c.priority,
              title: c.title,
              summary: c.summary,
              targetKind: isPull ? 'pr' as const : 'issue' as const,
              targetNumbers: c.targetNumbers,
              ...(targetTitle ? { targetTitle } : {}),
              ...(c.routingBucket ? { routingBucket: c.routingBucket } : {}),
              ...(c.scopeAccess ? { scopeAccess: c.scopeAccess } : {}),
              stage: c.stage,
              ...(sr?.analysis.stepLabel ? { approvalStepLabel: sr.analysis.stepLabel } : {}),
              ...(sr?.analysis.programVerdictLabel ? { approvalVerdictLabel: sr.analysis.programVerdictLabel } : {}),
              ...(sr?.analysis.actionSummary ? { approvalActionSummary: sr.analysis.actionSummary } : {}),
              ...(approvalContentPreview ? { approvalContentPreview } : {}),
            }
          }),
          ...openMyItems.map(st => {
            const needsAction = actionMyItems.some(a => a.kind === st.kind && a.number === st.number)
            return {
              repository: item.repository,
              ...(resolvedPlatform ? { platform: resolvedPlatform } : {}),
              kind: 'contributor_work' as const,
              id: `${st.kind}#${st.number}`,
              priority: needsAction ? 'P1' as const : 'P2' as const,
              title: `${st.kind === 'pr' ? 'PR' : 'Issue'} #${st.number} ${st.title}`,
              summary: `${st.statusSummary} — ${st.waitingReason}`,
              targetKind: st.kind,
              targetNumbers: [st.number],
              targetTitle: st.title,
              stage: st.stage,
              needsContributorAction: needsAction,
            }
          }),
        ]

        const bucket: CrossRepoRepoBucketSummary = {
          id: item.id,
          repository: item.repository,
          ...(resolvedPlatform ? { platform: resolvedPlatform } : {}),
          role: viewer.role,
          ...(viewer.isAdmin ? { isAdmin: true } : {}),
          pendingDecisions: unresolvedCards.length,
          assignedToMeDecisions: assignedDecisions.length,
          openContributorItems: openMyItems.length,
          actionNeededContributorItems: actionMyItems.length,
          unreadNotifications: unreadNotifs.length,
          urgentNotifications: urgentUnread.length,
          activeTakeovers: (inbox?.activeTakeovers ?? []).length,
        }

        const taggedNotifs = rawNotifs.map(n => (n.platform || !resolvedPlatform) ? n : { ...n, platform: resolvedPlatform })
        return { ok: true as const, viewer, bucket, pendingItems, notifications: taggedNotifs, ackIds }
      } catch (err) {
        const isAuthErr = err instanceof GatewayAuthError
        const platformLabel = item.platform === 'github' ? 'GitHub' : item.platform === 'gitcode' ? 'GitCode' : '对应平台'
        const bucket: CrossRepoRepoBucketSummary = {
          id: item.id,
          repository: item.repository,
          ...(item.platform ? { platform: item.platform } : {}),
          role: 'contributor',
          pendingDecisions: 0,
          assignedToMeDecisions: 0,
          openContributorItems: 0,
          actionNeededContributorItems: 0,
          unreadNotifications: 0,
          urgentNotifications: 0,
          activeTakeovers: 0,
          error: isAuthErr
            ? `该仓库托管在 ${platformLabel}，需使用 ${platformLabel} PAT 访问`
            : (err instanceof Error ? err.message : String(err)),
        }
        return {
          ok: false as const,
          ...(isAuthErr ? { authError: err } : {}),
          bucket,
          pendingItems: [] as CrossRepoPendingItemSummary[],
          notifications: [] as RoleNotificationItem[],
          ackIds: [] as string[],
        }
      }
    }))

    const firstViewer = perRepoResults.find(r => r.ok)?.viewer
    if (!firstViewer) {
      let firstAuthErr: GatewayAuthError | undefined
      for (const r of perRepoResults) {
        if (!r.ok && 'authError' in r && r.authError) {
          firstAuthErr = r.authError
          break
        }
      }
      if (firstAuthErr) throw firstAuthErr
      const authFallback = await fallbackService.authenticate(token)
      return {
        mode: isMultiRepo ? 'multi-repo' : 'single-repo',
        viewerLogin: authFallback.login,
        viewerDisplayName: authFallback.displayName,
        authMode: authFallback.authMode,
        generatedAt: new Date().toISOString(),
        totals: {
          repositoriesCount: targets.length,
          pendingDecisions: 0,
          assignedToMeDecisions: 0,
          openContributorItems: 0,
          actionNeededContributorItems: 0,
          unreadNotifications: 0,
          urgentNotifications: 0,
        },
        repositories: perRepoResults.map(r => r.bucket),
        pendingItems: [],
        notifications: [],
        acknowledgedByRepo: {},
      }
    }

    const repositories = perRepoResults.map(r => r.bucket)
    const prioRank: Record<'P0' | 'P1' | 'P2', number> = { P0: 0, P1: 1, P2: 2 }
    const pendingItems = perRepoResults
      .flatMap(r => r.pendingItems)
      .sort((a, b) => {
        if (prioRank[a.priority] !== prioRank[b.priority]) return prioRank[a.priority] - prioRank[b.priority]
        const aAssigned = a.routingBucket === 'assigned_to_me' || a.needsContributorAction ? 0 : 1
        const bAssigned = b.routingBucket === 'assigned_to_me' || b.needsContributorAction ? 0 : 1
        if (aAssigned !== bAssigned) return aAssigned - bAssigned
        if (a.kind !== b.kind) return a.kind === 'decision_card' ? -1 : 1
        return a.repository.localeCompare(b.repository)
      })
      .slice(0, 60)

    const seenNotif = new Set<string>()
    const notifications = perRepoResults
      .flatMap(r => r.notifications)
      .filter(n => {
        const key = `${(n.platform ?? '').toLowerCase()}::${n.repository.toLowerCase()}::${n.notificationId}`
        if (seenNotif.has(key)) return false
        seenNotif.add(key)
        return true
      })
      .sort(compareNotifications)
      .slice(0, 60)

    const acknowledgedByRepo: Record<string, readonly string[]> = {}
    for (const r of perRepoResults) {
      if (r.bucket.platform) {
        acknowledgedByRepo[`${r.bucket.platform}:${r.bucket.repository}`] = r.ackIds
      }
      if (!acknowledgedByRepo[r.bucket.repository]) {
        acknowledgedByRepo[r.bucket.repository] = r.ackIds
      }
    }

    return {
      mode: isMultiRepo ? 'multi-repo' : 'single-repo',
      viewerLogin: firstViewer.login,
      viewerDisplayName: firstViewer.displayName,
      authMode: firstViewer.authMode,
      generatedAt: new Date().toISOString(),
      totals: {
        repositoriesCount: repositories.length,
        pendingDecisions: repositories.reduce((s, r) => s + r.pendingDecisions, 0),
        assignedToMeDecisions: repositories.reduce((s, r) => s + r.assignedToMeDecisions, 0),
        openContributorItems: repositories.reduce((s, r) => s + r.openContributorItems, 0),
        actionNeededContributorItems: repositories.reduce((s, r) => s + r.actionNeededContributorItems, 0),
        unreadNotifications: repositories.reduce((s, r) => s + r.unreadNotifications, 0),
        urgentNotifications: repositories.reduce((s, r) => s + r.urgentNotifications, 0),
      },
      repositories,
      pendingItems,
      notifications,
      acknowledgedByRepo,
    }
    })()
    workspaceSummaryInFlight.set(cacheKey, task)
    try {
      const value = await task
      workspaceSummaryCache.set(cacheKey, { expiresAt: Date.now() + WORKSPACE_SUMMARY_CACHE_TTL_MS, value })
      if (workspaceSummaryCache.size > 64) {
        const oldest = workspaceSummaryCache.keys().next().value
        if (oldest !== undefined) workspaceSummaryCache.delete(oldest)
      }
      return value
    } finally {
      if (workspaceSummaryInFlight.get(cacheKey) === task) {
        workspaceSummaryInFlight.delete(cacheKey)
      }
    }
  }

  const dispatchSingleRpc = async (
    rpcItem: unknown,
    token: string | undefined,
    httpRepoSelector: string,
    isMultiRepo: boolean,
    peerRepos: readonly PeerRepositorySummary[],
  ): Promise<JsonRpcResponse | null> => {
    if (!rpcItem || typeof rpcItem !== 'object') {
      return fallbackDispatcher.dispatch(rpcItem, token)
    }
    const reqObj = rpcItem as JsonRpcRequest
    const hasId = Object.prototype.hasOwnProperty.call(reqObj, 'id') && reqObj.id !== undefined
    const id = reqObj.id ?? null
    if (reqObj.jsonrpc !== '2.0' || typeof reqObj.method !== 'string') {
      return fallbackDispatcher.dispatch(rpcItem, token)
    }
    if (!hasId || reqObj.method.startsWith('notifications/')) {
      return null
    }

    // Protocol-level handshake methods work identically regardless of repo selector
    if (reqObj.method === 'initialize' || reqObj.method === 'ping') {
      const res = await fallbackDispatcher.dispatch(rpcItem, token)
      if (res && reqObj.method === 'initialize' && isMultiRepo && res.result && typeof res.result === 'object') {
        ;(res.result as Record<string, unknown>).instructions =
          '面向开源社区贡献者与维护者的原位无感协同 MCP 网关（当前同等托管多个仓库，不存在默认仓；请先调用 community_list_repositories 查看可用仓库，并通过 X-Community-Repo 请求头、?repo= 参数或工具参数 repo 指定目标仓库）。'
      }
      return res
    }

    const paramsObj = (reqObj.params && typeof reqObj.params === 'object') ? reqObj.params : {}
    // Peer repository discovery tool works without any repo selector (all repos are equal peers)
    if (reqObj.method === 'tools/call' && paramsObj.name === 'community_list_repositories') {
      try {
        const entries: Array<Record<string, unknown>> = []
        const targets = peerRepos.length > 0 && options.resolveRepoService
          ? peerRepos
          : [{ id: 'single', repository: fallbackService.getHealthSnapshot().repository }]
        let verifiedLogin: string | undefined
        let verifiedAuthMode: string | undefined
        let firstAuthErr: GatewayAuthError | undefined
        const slugCounts = new Map<string, number>()
        for (const t of targets) {
          const k = t.repository.toLowerCase()
          slugCounts.set(k, (slugCounts.get(k) ?? 0) + 1)
        }
        for (const item of targets) {
          const ambiguous = (slugCounts.get(item.repository.toLowerCase()) ?? 0) > 1
          const qualified = item.platform ? `${item.platform}:${item.repository}` : undefined
          const svc = (peerRepos.length > 0 && options.resolveRepoService)
            ? (ambiguous
              ? ((qualified ? options.resolveRepoService(qualified)?.service : undefined)
                ?? options.resolveRepoService(item.id)?.service
                ?? options.resolveRepoService(item.repository)?.service
                ?? fallbackService)
              : (options.resolveRepoService(item.repository)?.service
                ?? options.resolveRepoService(item.id)?.service
                ?? (qualified ? options.resolveRepoService(qualified)?.service : undefined)
                ?? fallbackService))
            : fallbackService
          try {
            const viewer = await svc.authenticate(token)
            verifiedLogin = viewer.login
            verifiedAuthMode = viewer.authMode
            entries.push({
              id: item.id,
              repository: item.repository,
              ...(item.platform ? { platform: item.platform } : {}),
              accessible: true,
              role: viewer.role,
              capabilities: viewer.capabilities,
            })
          } catch (repoErr) {
            if (repoErr instanceof GatewayAuthError) {
              firstAuthErr ??= repoErr
              entries.push({
                id: item.id,
                repository: item.repository,
                ...(item.platform ? { platform: item.platform } : {}),
                accessible: false,
                role: 'unauthenticated',
                authHint: repoErr.message,
              })
              continue
            }
            throw repoErr
          }
        }
        if (!verifiedLogin && firstAuthErr) {
          throw firstAuthErr
        }
        const output = {
          mode: isMultiRepo ? 'multi-repo' : 'single-repo',
          login: verifiedLogin,
          authMode: verifiedAuthMode,
          repositories: entries,
          usage: isMultiRepo
            ? '各仓库完全同等、无默认仓。调用其他工具时请通过 X-Community-Repo 请求头、?repo= 参数或工具参数 repo 明确指定目标仓库。'
            : '当前仅托管单个仓库，可直接调用全部工具。',
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
            structuredContent: output,
            isError: false,
          },
        }
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return { jsonrpc: '2.0', id, error: { code: -32001, message: err.message, data: { code: err.code, status: err.statusCode } } }
        }
        return { jsonrpc: '2.0', id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } }
      }
    }

    // Cross-repo workspace aggregation tool & resource work without any repo selector
    if (
      (reqObj.method === 'tools/call' && paramsObj.name === 'community_workspace_summary')
      || (reqObj.method === 'resources/read' && paramsObj.uri === 'community://workspace/all-repos-summary')
    ) {
      try {
        const summary = await buildCrossRepoWorkspaceSummary(token, isMultiRepo, peerRepos)
        if (reqObj.method === 'resources/read') {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [{
                uri: 'community://workspace/all-repos-summary',
                mimeType: 'application/json',
                text: JSON.stringify(summary, null, 2),
              }],
            },
          }
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
            structuredContent: summary,
            isError: false,
          },
        }
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return { jsonrpc: '2.0', id, error: { code: -32001, message: err.message, data: { code: err.code, status: err.statusCode } } }
        }
        return { jsonrpc: '2.0', id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } }
      }
    }

    const { repo: inlineRepo, stripped } = extractInlineRepoSelector(rpcItem)
    // Explicit per-call inline `repo`/`repository` overrides connection-level `X-Community-Repo` default header.
    const effectiveSelector = inlineRepo || httpRepoSelector || ''

    // Multi-repo `resources/list` and `prompts/list` without a repo selector must succeed cleanly for standard MCP client handshakes
    const WORKSPACE_SUMMARY_RESOURCE = {
      uri: 'community://workspace/all-repos-summary',
      name: 'All-Repos Governance Workspace Summary',
      description: '跨仓待办、通知与角色权限聚合视图（无需指定单仓）',
      mimeType: 'application/json',
    }
    if ((reqObj.method === 'resources/list' || reqObj.method === 'prompts/list') && isMultiRepo && !effectiveSelector && options.resolveRepoService) {
      try {
        let maxRank = 0
        let firstAuthErr: GatewayAuthError | undefined
        const slugCounts = new Map<string, number>()
        for (const p of peerRepos) {
          const k = p.repository.toLowerCase()
          slugCounts.set(k, (slugCounts.get(k) ?? 0) + 1)
        }
        for (const item of peerRepos) {
          const ambiguous = (slugCounts.get(item.repository.toLowerCase()) ?? 0) > 1
          const qualified = item.platform ? `${item.platform}:${item.repository}` : undefined
          const svc = ambiguous
            ? ((qualified ? options.resolveRepoService(qualified)?.service : undefined)
              ?? options.resolveRepoService(item.id)?.service
              ?? options.resolveRepoService(item.repository)?.service)
            : (options.resolveRepoService(item.repository)?.service
              ?? options.resolveRepoService(item.id)?.service
              ?? (qualified ? options.resolveRepoService(qualified)?.service : undefined))
          if (!svc) continue
          try {
            const viewer = await svc.authenticate(token)
            maxRank = Math.max(maxRank, roleRankOf(viewer))
          } catch (repoErr) {
            if (repoErr instanceof GatewayAuthError) {
              firstAuthErr ??= repoErr
              continue
            }
            throw repoErr
          }
        }
        if (maxRank === 0) {
          if (firstAuthErr) throw firstAuthErr
          const viewer = await fallbackService.authenticate(token)
          maxRank = roleRankOf(viewer)
        }
        if (reqObj.method === 'resources/list') {
          return {
            jsonrpc: '2.0',
            id,
            result: { resources: [WORKSPACE_SUMMARY_RESOURCE] },
          }
        }
        const repoArg = { name: 'repo', description: '目标仓库（如 owner/repo 或 platform:owner/repo；多仓模式下未设置 X-Community-Repo 时必填）', required: true }
        const prompts = [
          {
            name: 'precheck-before-pr',
            description: '推送代码前自动拉取目标仓生效仓规快照、检查敏感密钥并检索在途工作避撞',
            arguments: [
              repoArg,
              { name: 'title', description: '拟提交 PR 标题', required: true },
              { name: 'changedPaths', description: '逗号分隔的改动文件路径', required: false },
            ],
          },
          {
            name: 'fix-my-pr-ci',
            description: '拉取本人指定 PR 的脱敏 CI 失败规则诊断与挂载 SDD 规格，在本地完成修复',
            arguments: [
              repoArg,
              { name: 'prNumber', description: 'PR 编号', required: true },
            ],
          },
          ...(maxRank >= 3 ? [{
            name: 'triage-maintainer-inbox',
            description: '按维护者注意力配额汇总当前待决洪峰/同根归并卡片与待审 Draft 草稿，逐项辅助拍板',
            arguments: [repoArg],
          }] : []),
        ]
        return { jsonrpc: '2.0', id, result: { prompts } }
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return { jsonrpc: '2.0', id, error: { code: -32001, message: err.message, data: { code: err.code, status: err.statusCode } } }
        }
        return { jsonrpc: '2.0', id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } }
      }
    }

    // Multi-repo `tools/list` without a repo selector returns union of tools across peer repos + `community_list_repositories`
    if (reqObj.method === 'tools/list' && isMultiRepo && !effectiveSelector && options.resolveRepoService) {
      try {
        let maxRank = 0
        let firstAuthErr: GatewayAuthError | undefined
        const slugCounts = new Map<string, number>()
        for (const p of peerRepos) {
          const k = p.repository.toLowerCase()
          slugCounts.set(k, (slugCounts.get(k) ?? 0) + 1)
        }
        for (const item of peerRepos) {
          const ambiguous = (slugCounts.get(item.repository.toLowerCase()) ?? 0) > 1
          const qualified = item.platform ? `${item.platform}:${item.repository}` : undefined
          const svc = ambiguous
            ? ((qualified ? options.resolveRepoService(qualified)?.service : undefined)
              ?? options.resolveRepoService(item.id)?.service
              ?? options.resolveRepoService(item.repository)?.service)
            : (options.resolveRepoService(item.repository)?.service
              ?? options.resolveRepoService(item.id)?.service
              ?? (qualified ? options.resolveRepoService(qualified)?.service : undefined))
          if (!svc) continue
          try {
            const viewer = await svc.authenticate(token)
            maxRank = Math.max(maxRank, roleRankOf(viewer))
          } catch (repoErr) {
            if (repoErr instanceof GatewayAuthError) {
              firstAuthErr ??= repoErr
              continue
            }
            throw repoErr
          }
        }
        if (maxRank === 0) {
          if (firstAuthErr) throw firstAuthErr
          const viewer = await fallbackService.authenticate(token)
          maxRank = roleRankOf(viewer)
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: listMcpToolsForRank(maxRank, { includeRepoArg: true, includeListReposTool: true }),
          },
        }
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return { jsonrpc: '2.0', id, error: { code: -32001, message: err.message, data: { code: err.code, status: err.statusCode } } }
        }
        return { jsonrpc: '2.0', id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } }
      }
    }

    // Resolve target peer repository cleanly (NO implicit default repo when multiple peer repos exist!)
    if (effectiveSelector && options.resolveRepoService) {
      const effectiveBare = effectiveSelector.trim().toLowerCase()
      const effectiveHasPlatform = /^(?:github|gitcode|atomgit):/i.test(effectiveBare)
      const ambiguousPeerMatches = !effectiveHasPlatform
        ? peerRepos.filter(p => p.repository.toLowerCase() === effectiveBare)
        : []
      if (ambiguousPeerMatches.length > 1) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: `仓库 "${effectiveSelector}" 同时托管在多个平台（${ambiguousPeerMatches.map(m => `${m.platform ?? 'unknown'}:${m.repository}`).join('、')}），请通过 platform 参数或 platform:owner/repo 明确指定目标平台。`,
            data: { code: 'AMBIGUOUS_COMMUNITY_REPO', repo: effectiveSelector, candidates: ambiguousPeerMatches },
          },
        }
      }
      const matched = options.resolveRepoService(effectiveSelector)
      if (!matched) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: `未找到匹配的多仓项目或仓库: ${effectiveSelector}`,
            data: { code: 'UNKNOWN_COMMUNITY_REPO', repo: effectiveSelector, availableRepositories: peerRepos },
          },
        }
      }
      const dispatched = await matched.dispatcher.dispatch(stripped, token)
      if (reqObj.method === 'tools/call' && typeof paramsObj.name === 'string' && /^community_(?:submit_appeal|review_draft|confirm_decision|preempt_takeover)$/.test(paramsObj.name)) {
        invalidateWorkspaceSummaryCache()
      }
      // In multi-repo mode, keep cross-repo workspace resource discoverable in `resources/list` too
      if (isMultiRepo && reqObj.method === 'resources/list' && dispatched && 'result' in dispatched) {
        const resultObj = dispatched.result as { resources?: Array<{ readonly uri: string }> } | undefined
        if (Array.isArray(resultObj?.resources) && !resultObj.resources.some(r => r.uri === WORKSPACE_SUMMARY_RESOURCE.uri)) {
          return { ...dispatched, result: { ...resultObj, resources: [WORKSPACE_SUMMARY_RESOURCE, ...resultObj.resources] } }
        }
      }
      // In multi-repo mode, keep cross-repo discovery & aggregation tools visible even when a default X-Community-Repo header is pinned
      if (isMultiRepo && reqObj.method === 'tools/list' && dispatched && 'result' in dispatched) {
        const resultObj = dispatched.result as { tools?: Array<{ readonly name: string }> } | undefined
        if (Array.isArray(resultObj?.tools)) {
          const existingNames = new Set(resultObj.tools.map(t => t.name))
          const extras = [LIST_REPOSITORIES_TOOL, WORKSPACE_SUMMARY_TOOL]
            .filter(t => !existingNames.has(t.name))
            .map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
          if (extras.length > 0) {
            return { ...dispatched, result: { ...resultObj, tools: [...extras, ...resultObj.tools] } }
          }
        }
      }
      return dispatched
    }

    if (isMultiRepo) {
      const repoScoped = reqObj.method === 'tools/call'
        || reqObj.method === 'resources/read'
        || reqObj.method === 'prompts/get'
        || reqObj.method === 'resources/subscribe'
        || reqObj.method === 'resources/unsubscribe'
      if (repoScoped) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: '当前网关同等托管多个仓库，不存在默认仓。请通过 X-Community-Repo 请求头、?repo= 查询参数或工具参数 repo 指定目标仓库（可先调用 community_list_repositories 获取完整仓库列表）。',
            data: { code: 'REPO_SELECTOR_REQUIRED', availableRepositories: peerRepos },
          },
        }
      }
    }

    return fallbackDispatcher.dispatch(stripped, token)
  }

  return async (req, res) => {
    if ('host' in req.headers) {
      const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : ''
      if (!isAllowedGatewayHost(hostHeader, hostCheckOptions)) {
        sendJson(res, 403, {
          error: '拒绝未授权 Host 请求头访问用户协同网关（跨机联调请设置 COMMUNITY_MCP_HOST=0.0.0.0 或配置 COMMUNITY_MCP_ALLOWED_HOSTS）。',
          code: 'HOST_NOT_ALLOWED',
        })
        return
      }
    }

    if (!applyCorsHeaders(req, res, hostCheckOptions)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request', code: 'CORS_ORIGIN_DENIED' })
      return
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const method = req.method ?? 'GET'
    const token = extractBearerToken(req, url)

    // Physical isolation invariant (`architecture.md` §1.2 & §3.1 L2):
    // User MCP Gateway NEVER serves or proxies Admin Panel `/orchestrator/*` routes.
    if (pathname.startsWith('/orchestrator')) {
      sendJson(res, 403, {
        error: '管理员治理与归因控制台（Admin Panel）与用户原位协同 MCP 网关物理权限隔离，请从运维专用管理面访问。',
        code: 'ADMIN_PANEL_PHYSICALLY_ISOLATED',
      })
      return
    }

    const peerRepos = listPeerRepos()
    const isMultiRepo = Boolean(options.resolveRepoService) && peerRepos.length > 1
    const normalizeAllReposSelector = (raw: string): string => {
      const trimmed = raw.trim()
      return (!trimmed || trimmed === '__all__' || trimmed === '__ALL_REPOS__' || trimmed === '*' || trimmed.toLowerCase() === 'all') ? '' : trimmed
    }
    const repoSelectorHeader = typeof req.headers['x-community-repo'] === 'string' ? normalizeAllReposSelector(req.headers['x-community-repo']) : ''
    const repoSelectorQuery = normalizeAllReposSelector(url.searchParams.get('repo') ?? '')
    const rawRepoSelector = repoSelectorHeader || repoSelectorQuery
    const platformHeader = typeof req.headers['x-community-platform'] === 'string' ? req.headers['x-community-platform'].trim().toLowerCase() : ''
    const platformQuery = (url.searchParams.get('platform')?.trim() ?? '').toLowerCase()
    const platformSelector = (platformHeader === 'github' || platformHeader === 'gitcode' || platformHeader === 'atomgit')
      ? platformHeader
      : (platformQuery === 'github' || platformQuery === 'gitcode' || platformQuery === 'atomgit')
        ? platformQuery
        : ''
    const hasAmbiguousRepoSlug = rawRepoSelector
      ? peerRepos.filter(p => p.repository.toLowerCase() === rawRepoSelector.toLowerCase()).length > 1
      : false
    const rawHasPlatformPrefix = /^(?:github|gitcode|atomgit):/i.test(rawRepoSelector)
    if (rawRepoSelector && hasAmbiguousRepoSlug && !platformSelector && !rawHasPlatformPrefix) {
      const candidates = peerRepos.filter(p => p.repository.toLowerCase() === rawRepoSelector.toLowerCase())
      sendJson(res, 400, {
        error: `仓库 "${rawRepoSelector}" 同时托管在多个平台（${candidates.map(c => `${c.platform ?? 'unknown'}:${c.repository}`).join('、')}），请通过 ?platform=、X-Community-Platform 请求头或 platform:owner/repo 明确指定目标平台。`,
        code: 'AMBIGUOUS_COMMUNITY_REPO',
        repo: rawRepoSelector,
        candidates,
        availableRepositories: peerRepos,
      })
      return
    }
    const repoSelector = (rawRepoSelector && platformSelector && !rawHasPlatformPrefix)
      ? `${platformSelector}:${rawRepoSelector}`
      : rawRepoSelector

    let service: CommunityMcpGatewayService | undefined
    if (repoSelector && options.resolveRepoService) {
      const bareMatchesRequestedPlatform = Boolean(
        platformSelector
        && rawRepoSelector
        && !hasAmbiguousRepoSlug
        && peerRepos.some(p =>
          (p.repository.toLowerCase() === rawRepoSelector.toLowerCase() || p.id.toLowerCase() === rawRepoSelector.toLowerCase())
          && (!p.platform || p.platform.toLowerCase() === platformSelector)),
      )
      const matched = options.resolveRepoService(repoSelector)
        ?? (bareMatchesRequestedPlatform ? options.resolveRepoService(rawRepoSelector) : undefined)
      if (!matched) {
        sendJson(res, 404, {
          error: `未找到匹配的多仓项目或仓库: ${repoSelector}`,
          code: 'UNKNOWN_COMMUNITY_REPO',
          repo: repoSelector,
          availableProjects: peerRepos,
          availableRepositories: peerRepos,
        })
        return
      }
      service = matched.service
    } else if (!isMultiRepo) {
      if (peerRepos.length === 1 && options.resolveRepoService) {
        const only = peerRepos[0]!
        const qualified = only.platform ? `${only.platform}:${only.repository}` : undefined
        service = (qualified ? options.resolveRepoService(qualified)?.service : undefined)
          ?? options.resolveRepoService(only.id)?.service
          ?? options.resolveRepoService(only.repository)?.service
          ?? fallbackService
      } else {
        service = fallbackService
      }
    }

    const requirePeerService = (): CommunityMcpGatewayService | undefined => {
      if (service) return service
      sendJson(res, 400, {
        error: '当前网关同等托管多个仓库，不存在默认仓。请通过 X-Community-Repo 请求头或 ?repo= 参数指定目标仓库。',
        code: 'REPO_SELECTOR_REQUIRED',
        availableRepositories: peerRepos,
      })
      return undefined
    }

    try {
      // 1. Streamable HTTP MCP JSON-RPC 2.0 endpoint
      if (pathname === '/mcp') {
        if (method === 'DELETE') {
          res.writeHead(204)
          res.end()
          return
        }
        if (method === 'GET') {
          const accept = String(req.headers.accept ?? '').toLowerCase()
          const wantsSseOnly = accept.includes('text/event-stream') && !accept.includes('application/json')
          if (wantsSseOnly) {
            res.writeHead(405, {
              allow: 'POST, DELETE, OPTIONS',
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(JSON.stringify({
              error: 'This stateless Streamable HTTP MCP server does not expose a standalone GET SSE stream; send JSON-RPC requests via POST /mcp.',
              code: 'SSE_STREAM_NOT_OFFERED',
            }))
            return
          }
          sendJson(res, 200, {
            name: '@community-workflows/mcp-gateway',
            version: MCP_GATEWAY_VERSION,
            transport: 'streamable-http',
            endpoint: '/mcp',
            physicalIsolation: 'admin_panel_excluded',
            mode: isMultiRepo ? 'multi-repo' : 'single-repo',
            ...(isMultiRepo ? {
              repoSelector: { header: 'X-Community-Repo', query: 'repo', toolArgument: 'repo' },
              repositories: peerRepos,
            } : {}),
          })
          return
        }
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method Not Allowed' })
          return
        }
        const rpcBody = await readJsonValue(req)
        if (Array.isArray(rpcBody)) {
          if (rpcBody.length === 0) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32600, message: 'Invalid Request: empty JSON-RPC batch' },
            })
            return
          }
          const batchResponses = []
          for (const item of rpcBody) {
            const itemRes = await dispatchSingleRpc(item, token, repoSelector, isMultiRepo, peerRepos)
            if (itemRes !== null) batchResponses.push(itemRes)
          }
          if (batchResponses.length === 0) {
            res.writeHead(202)
            res.end()
            return
          }
          sendJson(res, 200, batchResponses)
          return
        }
        const rpcRes = await dispatchSingleRpc(rpcBody, token, repoSelector, isMultiRepo, peerRepos)
        if (rpcRes === null) {
          res.writeHead(202)
          res.end()
          return
        }
        sendJson(res, 200, rpcRes)
        return
      }

      // 2. Peer repository discovery & health endpoints (no default repo assumed in multi-repo mode!)
      if (pathname === '/gateway/api/repos' && method === 'GET') {
        const snap = fallbackService.getHealthSnapshot()
        const repos = peerRepos.length > 0
          ? peerRepos
          : [{ id: 'single', repository: snap.repository, platform: snap.platform }]
        sendJson(res, 200, {
          ok: true,
          mode: isMultiRepo ? 'multi-repo' : 'single-repo',
          repositories: repos,
        })
        return
      }

      if (pathname === '/gateway/api/health' && method === 'GET') {
        if (!service && isMultiRepo) {
          sendJson(res, 200, {
            ok: true,
            service: '@community-workflows/mcp-gateway',
            version: MCP_GATEWAY_VERSION,
            mode: 'multi-repo',
            demoPersonasEnabled: fallbackService.listDemoPersonas().length > 0,
            repositories: peerRepos,
            projects: peerRepos,
            uptimeSec: Math.max(0, Math.floor((Date.now() - gatewayStartedAtMs) / 1000)),
          })
          return
        }
        const activeSvc = service ?? fallbackService
        sendJson(res, 200, {
          ok: true,
          service: '@community-workflows/mcp-gateway',
          version: MCP_GATEWAY_VERSION,
          mode: isMultiRepo ? 'multi-repo' : 'single-repo',
          ...activeSvc.getHealthSnapshot(),
          ...(peerRepos.length > 0 ? { repositories: peerRepos, projects: peerRepos } : {}),
        })
        return
      }

      if (pathname === '/gateway/api/personas' && method === 'GET') {
        sendJson(res, 200, { personas: (service ?? fallbackService).listDemoPersonas() })
        return
      }

      // Cross-repo workspace summary works WITHOUT `X-Community-Repo` (aggregates all peer repos for the authenticated user)
      if (pathname === '/gateway/api/workspace/summary' && method === 'GET') {
        const summary = await buildCrossRepoWorkspaceSummary(token, isMultiRepo, peerRepos)
        sendJson(res, 200, summary)
        return
      }

      if (pathname.startsWith('/gateway/api/')) {
        const activeSvc = requirePeerService()
        if (!activeSvc) return

        if (method === 'GET' && pathname.startsWith('/gateway/api/items/')) {
          const target = /^\/gateway\/api\/items\/(issue|pr)\/([1-9]\d*)\/decision-view$/.exec(pathname)
          if (!target || !Number.isSafeInteger(Number(target[2]))) {
            await activeSvc.authenticate(token)
            sendJson(res, 400, { error: 'INVALID_TARGET' }); return
          }
          sendJson(res, 200, await activeSvc.getItemDecisionView(token, target[1] as 'issue' | 'pr', Number(target[2])))
          return
        }

        if (pathname === '/gateway/api/whoami' && method === 'GET') {
          const viewer = await activeSvc.authenticate(token)
          sendJson(res, 200, { viewer, personas: activeSvc.listDemoPersonas() })
          return
        }

        if (pathname === '/gateway/api/contributor/overview' && method === 'GET') {
          const [contractRes, statusRes] = await Promise.all([
            activeSvc.getPrecheckContract(token),
            activeSvc.getMyWorkStatus(token),
          ])
          sendJson(res, 200, {
            viewer: contractRes.viewer,
            contract: contractRes.contract,
            items: statusRes.items,
          })
          return
        }

        if (pathname === '/gateway/api/contributor/precheck' && method === 'POST') {
          const body = await readJsonBody(req)
          const result = await activeSvc.precheckSubmission(token, {
            kind: body.kind === 'issue' ? 'issue' : 'pr',
            title: typeof body.title === 'string' ? body.title : '',
            body: typeof body.body === 'string' ? body.body : '',
            ...(typeof body.targetBranch === 'string' ? { targetBranch: body.targetBranch } : {}),
            ...(Array.isArray(body.changedPaths) ? { changedPaths: body.changedPaths.map(String) } : {}),
            ...(typeof body.addedDiffPreview === 'string' ? { addedDiffPreview: body.addedDiffPreview } : {}),
          })
          sendJson(res, 200, result)
          return
        }

        if (pathname === '/gateway/api/contributor/appeals' && method === 'POST') {
          const body = await readJsonBody(req)
          const outcome = await activeSvc.submitContributorAppeal(token, {
            kind: body.kind === 'pr' ? 'pr' : 'issue',
            number: Number(body.number),
            reason: typeof body.reason === 'string' ? body.reason : '',
            ...(typeof body.counterExample === 'string' && body.counterExample.trim()
              ? { counterExample: body.counterExample.trim() }
              : {}),
          })
          invalidateWorkspaceSummaryCache()
          sendJson(res, 200, outcome)
          return
        }

        if (pathname === '/gateway/api/notifications' && method === 'GET') {
          const feed = await activeSvc.getRoleNotifications(token)
          sendJson(res, 200, feed)
          return
        }

        if (pathname === '/gateway/api/notifications/ack' && method === 'POST') {
          const body = await readJsonBody(req)
          const ids = Array.isArray(body.notificationIds) ? body.notificationIds.map(String) : []
          const outcome = await activeSvc.ackRoleNotifications(token, ids)
          invalidateWorkspaceSummaryCache()
          sendJson(res, 200, outcome)
          return
        }

        if (pathname === '/gateway/api/maintainer/inbox' && method === 'GET') {
          const inbox = await activeSvc.getMaintainerInbox(token)
          sendJson(res, 200, inbox)
          return
        }

        const draftMatch = /^\/gateway\/api\/maintainer\/drafts\/([^/]+)$/.exec(pathname)
        if (draftMatch && method === 'POST') {
          const actionId = decodeURIComponent(draftMatch[1]!)
          const body = await readJsonBody(req)
          const decision = body.decision
          if (decision !== 'approve' && decision !== 'discard') {
            sendJson(res, 400, { error: 'INVALID_DRAFT_DECISION' })
            return
          }
          const editedBody = typeof body.editedBody === 'string' ? body.editedBody : undefined
          const finalOutcome = typeof body.finalOutcome === 'string' && body.finalOutcome.trim() ? body.finalOutcome.trim() : undefined
          const addLabels = typeof body.addLabels === 'string' ? body.addLabels : undefined
          const removeLabels = typeof body.removeLabels === 'string' ? body.removeLabels : undefined
          const assigneeLogin = typeof body.assigneeLogin === 'string' ? body.assigneeLogin : undefined
          const reviewEvent = typeof body.reviewEvent === 'string' ? body.reviewEvent : undefined
          const verdictResult = typeof body.verdictResult === 'string' ? body.verdictResult : undefined
          const conclusionReason = typeof body.conclusionReason === 'string' ? body.conclusionReason : undefined
          const nextStep = typeof body.nextStep === 'string' ? body.nextStep : undefined
          const note = typeof body.note === 'string' ? body.note : undefined
          const skipPublicWrite = typeof body.skipPublicWrite === 'boolean' ? body.skipPublicWrite : undefined
          const outcome = await activeSvc.reviewHeldDraft(token, {
            actionId,
            decision,
            ...(editedBody !== undefined ? { editedBody } : {}),
            ...(finalOutcome !== undefined ? { finalOutcome } : {}),
            ...(addLabels !== undefined ? { addLabels } : {}),
            ...(removeLabels !== undefined ? { removeLabels } : {}),
            ...(assigneeLogin !== undefined ? { assigneeLogin } : {}),
            ...(reviewEvent !== undefined ? { reviewEvent } : {}),
            ...(verdictResult !== undefined ? { verdictResult } : {}),
            ...(conclusionReason !== undefined ? { conclusionReason } : {}),
            ...(nextStep !== undefined ? { nextStep } : {}),
            ...(note !== undefined ? { note } : {}),
            ...(skipPublicWrite !== undefined ? { skipPublicWrite } : {}),
          })
          invalidateWorkspaceSummaryCache()
          sendJson(res, 200, outcome)
          return
        }

        const decisionMatch = /^\/gateway\/api\/maintainer\/decisions\/([^/]+)$/.exec(pathname)
        if (decisionMatch && method === 'POST') {
          const cardId = decodeURIComponent(decisionMatch[1]!)
          const body = await readJsonBody(req)
          const outcome = await activeSvc.confirmCardDecision(token, {
            cardId,
            action: String(body.action ?? '') as CardDecisionAction,
            ...(typeof body.note === 'string' ? { note: body.note } : {}),
          })
          invalidateWorkspaceSummaryCache()
          sendJson(res, 200, outcome)
          return
        }

        if (pathname === '/gateway/api/maintainer/takeover' && method === 'POST') {
          const body = await readJsonBody(req)
          const targetKind = body.targetKind === 'issue' || body.targetKind === 'pr' ? body.targetKind : undefined
          const rawTargetNumber = typeof body.targetNumber === 'number'
            ? body.targetNumber
            : (typeof body.targetNumber === 'string' && /^\d+$/.test(body.targetNumber.trim()) ? Number(body.targetNumber.trim()) : undefined)
          const outcome = await activeSvc.preemptTakeover(token, {
            ...(targetKind ? { targetKind } : {}),
            ...(rawTargetNumber !== undefined ? { targetNumber: rawTargetNumber } : {}),
            ...(typeof body.targetRef === 'string' && body.targetRef.trim() ? { targetRef: body.targetRef.trim() } : {}),
            ...(typeof body.ticketId === 'string' && body.ticketId.trim() ? { ticketId: body.ticketId.trim() } : {}),
            mode: body.mode === 'resume' ? 'resume' : 'initiate',
            ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
          })
          invalidateWorkspaceSummaryCache()
          sendJson(res, 200, outcome)
          return
        }

        if (pathname === '/gateway/api/policy/hierarchy' && method === 'GET') {
          sendJson(res, 200, await activeSvc.inspectPolicyHierarchy(token))
          return
        }

        if (pathname === '/gateway/api/policy/validate' && method === 'POST') {
          const body = await readJsonBody(req)
          const yamlText = typeof body.yamlText === 'string' ? body.yamlText : ''
          sendJson(res, 200, await activeSvc.validateRepoPolicyDraft(token, yamlText))
          return
        }

        const threadMatch = /^\/gateway\/api\/threads\/(issue|pr)\/(\d+)\/comments$/.exec(pathname)
        if (threadMatch && method === 'GET') {
          const isPull = threadMatch[1] === 'pr'
          const num = Number(threadMatch[2])
          const comments = await activeSvc.getThreadComments(token, num, isPull)
          sendJson(res, 200, { kind: threadMatch[1], number: num, comments })
          return
        }

        if (pathname === '/gateway/api/demo/reset' && method === 'POST') {
          invalidateWorkspaceSummaryCache()
          sendJson(res, 200, await activeSvc.resetDemo(token))
          return
        }
      }

      // 3. Static Sidebar Webview UI assets (`/` -> `index.html`)
      if (method === 'GET' && !pathname.startsWith('/gateway/')) {
        const relFile = pathname === '/' || pathname === '/sidebar' ? 'index.html' : pathname.replace(/^\/+/, '')
        const safePath = resolve(resolvedMediaRoot, relFile)
        const withinRoot = safePath !== resolvedMediaRoot && safePath.startsWith(`${resolvedMediaRoot}${sep}`)
        if (!withinRoot || !existsSync(safePath)) {
          sendJson(res, 404, { error: 'Static asset not found' })
          return
        }
        let st: Stats | undefined
        try {
          st = statSync(safePath)
        } catch {
          st = undefined
        }
        if (!st || !st.isFile()) {
          sendJson(res, 404, { error: 'Static asset not found' })
          return
        }
        const fileContent = readFileSync(safePath)
        const mime = MIME_BY_EXT[extname(safePath)] ?? 'application/octet-stream'
        res.writeHead(200, {
          'content-type': mime,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(fileContent)
        return
      }

      sendJson(res, 404, { error: `Unknown route: ${method} ${pathname}` })
    } catch (error) {
      if (error instanceof GatewayAuthError) {
        sendJson(res, error.statusCode, { error: error.message, code: error.code })
        return
      }
      if (error instanceof GatewayDomainError) {
        sendJson(res, error.statusCode, { error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) })
        return
      }
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error), code: 'INTERNAL_ERROR' })
    }
  }
}

export function createGatewayHttpServer(options: CreateGatewayHttpServerOptions): Server {
  const handler = createGatewayRequestHandler(options)
  return createServer((req, res) => {
    void handler(req, res)
  })
}
