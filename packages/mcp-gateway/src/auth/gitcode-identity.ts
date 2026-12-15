/**
 * GitCode Personal Access Token (`/api/v5/user`) Authentication & Repository Role Resolver.
 *
 * Role Determination Precedence (aligned with `packages/policy-engine` & `cann-robot`):
 * 1. Target repo `OWNERS` / `MAINTAINERS` root or path owners -> `maintainer` / `committer`;
 * 2. Cross-repo `cann/community` `CANN/sigs` `ResolvedRepoSigRoster` (respecting `strictCaseGitcodeId`) -> `maintainer` / `committer`;
 * 3. Active observation-period `candidate_committers` (`started_at <= now <= expires_at`) -> `contributor` with `candidateCommitter` observation trait (read-only co-review, zero write/merge authority);
 * 4. Default authenticated user -> `contributor` (unified 4-role model: `admin > maintainer > committer > contributor`).
 *
 * Physical Isolation Invariant (`architecture.md` §3.1 L2):
 * `canAccessAdminConsole` is hardcoded to literal `false`. Even a repository `maintainer` cannot invoke
 * multi-repo Admin Panel operations through the user MCP Collaboration Gateway.
 */
import { createHash } from 'node:crypto'
import { isCandidateCommitterActive, type CompiledPolicy } from '../../../policy-engine/src/index.ts'
import type { CommunityUserRole, ResolvedCommunityIdentity } from '../types.ts'

export interface GitcodeUserApiResponse {
  readonly login: string
  readonly name?: string
}

export interface DemoPersonaPreset {
  readonly id: string
  readonly tokenAlias: string
  readonly login: string
  readonly displayName: string
  readonly expectedRole: CommunityUserRole
  readonly badge: string
  readonly description: string
}

export const DEMO_PERSONA_PRESETS: readonly DemoPersonaPreset[] = Object.freeze([
  {
    id: 'newcomer-contributor',
    tokenAlias: 'demo-pat-zhangyujia77',
    login: 'zhangyujia77',
    displayName: '张宇佳 (冷启动新贡献者)',
    expectedRole: 'contributor',
    badge: 'Contributor · 新人防误拦',
    description: '首次参与 CANN 社区的新贡献者：演示提交前生效仓规预检、查重避撞导流、非刷屏进度查询与 CI 原位诊断修复（样本不足记 N/A 正常放行，零误拦）。',
  },
  {
    id: 'active-contributor',
    tokenAlias: 'demo-pat-wangpengbo26',
    login: 'wangpengbo26',
    displayName: '王鹏博 (活跃外部贡献者)',
    expectedRole: 'contributor',
    badge: 'Contributor · 高履约开发者',
    description: '累计 28 笔合入 PR 的活跃外部贡献者：演示查看本人 PR 等待实机回执原因、竞争选稿透明进度及静态检查主动修复飞轮。',
  },
  {
    id: 'candidate-committer',
    tokenAlias: 'demo-pat-TaoAnqi',
    login: 'TaoAnqi',
    displayName: '陶安琪 (观察期带教陪审贡献者)',
    expectedRole: 'contributor',
    badge: 'Contributor · 导师带教陪审',
    description: '带有观察期陪审标签的 Contributor（导师 east_yang）：可查看考察目录同单陪审视图与辅助分析，但策略闸门硬拦截其写分支、审发 Draft 与合入关单操作。',
  },
  {
    id: 'sig-maintainer',
    tokenAlias: 'demo-pat-east_yang',
    login: 'east_yang',
    displayName: 'East Yang (CANN 核心维护者)',
    expectedRole: 'maintainer',
    badge: 'Maintainer · 配额聚合拍板',
    description: '仓库正式维护者：演示注意力令牌桶将 30 笔刷单洪峰与 5 单同根报告浓缩为高价值决策卡、原位审发 PolicyGatedForge 待审 Draft、一键确认 Decision、紧急抢占接管及只读三层 Policy / 校验生成 policy.yaml 草稿。',
  },
])

export class GatewayAuthError extends Error {
  readonly statusCode: 401 | 403
  readonly code: string

  constructor(statusCode: 401 | 403, code: string, message: string) {
    super(message)
    this.name = 'GatewayAuthError'
    this.statusCode = statusCode
    this.code = code
  }
}

export interface GitcodeIdentityResolverOptions {
  readonly repository: string
  /** Optional dynamic repository getter so live SA settings updates stay aligned. */
  readonly getRepository?: () => string
  readonly platform?: 'gitcode' | 'github' | 'atomgit'
  readonly gitcodeApiBase?: string
  /** Optional dynamic API base getter so live SA GitCode/AtomGit host updates stay aligned. */
  readonly getGitcodeApiBase?: () => string | undefined
  readonly allowDemoPersonas?: boolean
  /** Allow verifying GitHub PATs (`api.github.com/user`) in dual-host or GitHub-primary SA deployments. */
  readonly allowGithubAuth?: boolean
  /** Optional dynamic GitHub API base getter (defaults to `process.env.GITHUB_API_BASE` or `https://api.github.com`). */
  readonly getGithubApiBase?: () => string | undefined
  /** Optional active source hint (`gitcode` | `github`) to prefer the matching upstream on non-prefixed PATs. */
  readonly getPrimarySource?: () => 'gitcode' | 'github'
  readonly cacheTtlMs?: number
  /** Short TTL for invalid-PAT negative cache (SHA-256 hash only, never plaintext) to mitigate brute-force probes. */
  readonly negativeCacheTtlMs?: number
  readonly now?: () => string
  /** Optional custom fetcher for unit testing or offline enterprise proxy routing. */
  readonly verifyPatWithApi?: (pat: string, apiBase: string) => Promise<GitcodeUserApiResponse>
  /** Optional custom GitHub fetcher for unit testing. */
  readonly verifyGithubPatWithApi?: (pat: string, apiBase: string) => Promise<GitcodeUserApiResponse>
  /** Optional explicit collaborator role map synced from live platform collaborators endpoint. */
  readonly getRepoCollaboratorRoles?: () => ReadonlyMap<string, 'maintainer' | 'committer'>
  /** Optional SA-configured token identity resolver (constant-time match against SA's configured source token) so SA config is authoritative even under platform rate limits. */
  readonly resolveSaConfiguredToken?: (token: string) => GitcodeUserApiResponse | undefined
}

interface CachedTokenIdentity {
  readonly user: GitcodeUserApiResponse
  readonly expiresAtMs: number
}

interface CachedNegativeAuth {
  readonly code: string
  readonly message: string
  readonly expiresAtMs: number
}

const GITHUB_PAT_PREFIX_RE = /^(?:ghp_|github_pat_|gho_|ghu_|ghs_)/

function hashTokenForCache(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function matchesHandle(candidate: string, target: string, strictCase: boolean): boolean {
  return strictCase
    ? candidate.trim() === target.trim()
    : candidate.trim().toLowerCase() === target.trim().toLowerCase()
}

async function defaultVerifyPatWithGitcodeApi(
  pat: string,
  apiBase: string,
): Promise<GitcodeUserApiResponse> {
  const endpoint = `${apiBase.replace(/\/+$/, '')}/user`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8_000)
  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${pat}`,
      },
      signal: controller.signal,
    })
    if (res.status === 401 || res.status === 403) {
      throw new GatewayAuthError(401, 'INVALID_GITCODE_PAT', 'GitCode Personal Access Token 无效或已过期（/api/v5/user 鉴权未通过）')
    }
    if (!res.ok) {
      throw new GatewayAuthError(401, 'GITCODE_AUTH_UPSTREAM_ERROR', `GitCode 身份校验接口返回异常状态码 HTTP ${res.status}`)
    }
    const payload = await res.json() as Record<string, unknown>
    const login = typeof payload.login === 'string' ? payload.login.trim() : ''
    if (!login) {
      throw new GatewayAuthError(401, 'MALFORMED_GITCODE_USER', 'GitCode /api/v5/user 响应缺少规范 login 字段')
    }
    const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : login
    return { login, name }
  } finally {
    clearTimeout(timer)
  }
}

async function defaultVerifyPatWithGithubApi(
  pat: string,
  apiBase: string,
): Promise<GitcodeUserApiResponse> {
  const endpoint = `${apiBase.replace(/\/+$/, '')}/user`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8_000)
  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${pat}`,
        'user-agent': 'community-workflows-mcp-gateway',
      },
      signal: controller.signal,
    })
    if (res.status === 401 || res.status === 403) {
      throw new GatewayAuthError(401, 'INVALID_GITHUB_PAT', 'GitHub Personal Access Token 无效或已过期（/user 鉴权未通过）')
    }
    if (!res.ok) {
      throw new GatewayAuthError(401, 'GITHUB_AUTH_UPSTREAM_ERROR', `GitHub 身份校验接口返回异常状态码 HTTP ${res.status}`)
    }
    const payload = await res.json() as Record<string, unknown>
    const login = typeof payload.login === 'string' ? payload.login.trim() : ''
    if (!login) {
      throw new GatewayAuthError(401, 'MALFORMED_GITHUB_USER', 'GitHub /user 响应缺少规范 login 字段')
    }
    const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : login
    return { login, name }
  } finally {
    clearTimeout(timer)
  }
}

export function buildCapabilitiesForRole(
  role: CommunityUserRole,
  hasCandidateObservation = false,
): ResolvedCommunityIdentity['capabilities'] {
  const isFormalMaintainerOrCommitter = role === 'maintainer' || role === 'committer'
  const isCandidate = role === 'contributor' && hasCandidateObservation
  return Object.freeze({
    canPrecheckContract: true,
    canQueryOwnProgress: true,
    canViewMaintainerInbox: isFormalMaintainerOrCommitter || isCandidate,
    canViewCandidateCoReview: isFormalMaintainerOrCommitter || isCandidate,
    canApproveDraftAndDecision: isFormalMaintainerOrCommitter,
    canInitiatePreemptTakeover: role === 'maintainer',
    canValidateRepoPolicyDraft: isFormalMaintainerOrCommitter,
    canAccessAdminConsole: false as const,
  })
}

function isSynthesizedSigRoot(
  rootOwners: readonly string[],
  roster: NonNullable<CompiledPolicy['admission']['sigRoster']> | undefined,
): boolean {
  if (!roster) return false
  const synthetic = [...new Set([...roster.maintainers, ...roster.committers])]
  return synthetic.length > 0
    && rootOwners.length === synthetic.length
    && rootOwners.every((entry, idx) => entry === synthetic[idx])
}

export function resolveRoleFromCompiledPolicy(
  login: string,
  compiled: CompiledPolicy,
  nowIso: string,
  collaboratorRoles?: ReadonlyMap<string, 'maintainer' | 'committer'>,
  explicitLocalRootOwners?: readonly string[],
): {
  role: CommunityUserRole
  isAdmin: boolean
  committerScope?: 'repo_wide' | 'path_scoped'
  candidateObservation?: ResolvedCommunityIdentity['candidateObservation']
} {
  const roster = compiled.admission.sigRoster
  const strictCase = roster?.strictCaseGitcodeId ?? compiled.service?.rbac?.strictCaseId ?? true

  let hasMaintainer = false
  let hasCommitter = false
  let isAdmin = false

  const isActiveCandidate = compiled.admission.candidateCommitters.some(
    rule => matchesHandle(rule.gitcodeId, login, strictCase) && isCandidateCommitterActive(rule, nowIso),
  )

  // 0. Collect PolicyV2 `service.rbac` admins & explicit maintainers (configured in SA Policy Center / Settings / L-Org)
  const rbac = compiled.service?.rbac
  if (rbac) {
    const rbacStrict = rbac.strictCaseId ?? strictCase
    if (rbac.admins.some(a => matchesHandle(a, login, rbacStrict))) {
      isAdmin = true
      hasMaintainer = true
    } else if (rbac.maintainers.some(m => matchesHandle(m, login, rbacStrict))) {
      hasMaintainer = true
    }
  }

  // 0b. SA-configured fallback owners (`policy.sources.<src>.fallback` -> `attention.moduleFallbacks['*']`)
  // grant maintainer role when not restricted by an active observation-period candidate_committer rule.
  if (!hasMaintainer && !isActiveCandidate) {
    const fallbackOwners = compiled.service?.egress?.attention?.moduleFallbacks?.['*'] ?? []
    const fallbackStrict = rbac?.strictCaseId ?? strictCase
    if (fallbackOwners.some(fb => matchesHandle(fb, login, fallbackStrict))) {
      hasMaintainer = true
    }
  }

  // 1. Collect explicit collaborator override roles if present
  if (collaboratorRoles) {
    for (const [handle, mappedRole] of collaboratorRoles.entries()) {
      if (matchesHandle(handle, login, strictCase)) {
        if (mappedRole === 'maintainer') hasMaintainer = true
        else if (mappedRole === 'committer') hasCommitter = true
      }
    }
  }

  // 2. Collect cross-repo SIG roster roles (maintainers vs committers preserved separately)
  if (roster) {
    if (roster.maintainers.some(m => matchesHandle(m, login, strictCase))) {
      hasMaintainer = true
    }
    if (roster.committers.some(c => matchesHandle(c, login, strictCase))) {
      hasCommitter = true
    }
  }

  // 3. Collect ALL local repository OWNERS matches (order-independent across root & subdirectories)
  for (const [dirKey, owners] of compiled.admission.ownersMap.entries()) {
    if (!owners.some(o => matchesHandle(o, login, strictCase))) continue
    const isRootDir = dirKey === '*' || dirKey === '.' || dirKey === ''
    if (!isRootDir) {
      hasCommitter = true
      continue
    }

    if (explicitLocalRootOwners !== undefined) {
      if (explicitLocalRootOwners.some(o => matchesHandle(o, login, strictCase))) {
        hasMaintainer = true
      }
    } else if (!isSynthesizedSigRoot(owners, roster)) {
      hasMaintainer = true
    }
  }

  if (hasMaintainer) {
    return { role: 'maintainer', isAdmin }
  }
  if (hasCommitter) {
    const rootOwners = compiled.admission.ownersMap.get('')
    const isSigRepoCommitter = Boolean(roster && roster.committers.some(c => matchesHandle(c, login, strictCase)))
    const isRepoWide = isSigRepoCommitter && (!rootOwners || rootOwners.some(o => matchesHandle(o, login, strictCase)))
    return {
      role: 'committer',
      isAdmin: false,
      committerScope: isRepoWide ? 'repo_wide' : 'path_scoped',
    }
  }

  // 4. Check optional observation-period `candidate_committers` trait on `contributor` (auto-clears once expired!)
  for (const rule of compiled.admission.candidateCommitters) {
    if (matchesHandle(rule.gitcodeId, login, strictCase) && isCandidateCommitterActive(rule, nowIso)) {
      return { role: 'contributor', isAdmin: false, candidateObservation: rule }
    }
  }

  return { role: 'contributor', isAdmin: false }
}

export class GitcodeIdentityResolver {
  private readonly tokenCache = new Map<string, CachedTokenIdentity>()
  /** Bounded negative cache keyed strictly by SHA-256 token digest (never plaintext) to absorb invalid-PAT floods. */
  private readonly negativeTokenCache = new Map<string, CachedNegativeAuth>()
  private readonly options: GitcodeIdentityResolverOptions

  constructor(options: GitcodeIdentityResolverOptions) {
    this.options = options
  }

  listDemoPersonas(): readonly DemoPersonaPreset[] {
    return this.options.allowDemoPersonas ? DEMO_PERSONA_PRESETS : []
  }

  async resolveIdentity(
    rawTokenOrPersona: string | undefined,
    compiled: CompiledPolicy,
    explicitLocalRootOwners?: readonly string[],
  ): Promise<ResolvedCommunityIdentity> {
    const primarySrc = this.options.getPrimarySource?.()
    const platform = this.options.platform ?? (primarySrc === 'github' || primarySrc === 'gitcode' ? primarySrc : 'atomgit')
    const activeRepository = this.options.getRepository?.() || this.options.repository

    const token = (rawTokenOrPersona ?? '').trim()
    if (!token) {
      const missingMsg = platform === 'github'
        ? '缺少 GitHub 个人访问令牌（请通过 Authorization: Bearer <GITHUB_PAT> 传入，或在演示模式下选择预设测试身份）'
        : '缺少 GitCode 个人访问令牌（请通过 Authorization: Bearer <GITCODE_PAT> 传入，或在演示模式下选择预设测试身份）'
      throw new GatewayAuthError(
        401,
        'MISSING_GITCODE_CREDENTIAL',
        missingMsg,
      )
    }

    const nowIso = this.options.now?.() ?? new Date().toISOString()

    // 1. Demo persona fast-switch support (explicitly opt-in via `allowDemoPersonas: true`)
    if (this.options.allowDemoPersonas) {
      const preset = DEMO_PERSONA_PRESETS.find(
        p => p.tokenAlias === token || p.id === token || `persona:${p.login}` === token,
      )
      if (preset) {
        const resolved = resolveRoleFromCompiledPolicy(
          preset.login,
          compiled,
          nowIso,
          this.options.getRepoCollaboratorRoles?.(),
          explicitLocalRootOwners,
        )
        return Object.freeze({
          login: preset.login,
          displayName: preset.displayName,
          platform,
          repository: activeRepository,
          role: resolved.role,
          ...(resolved.isAdmin ? { isAdmin: true } : {}),
          ...(resolved.committerScope ? { committerScope: resolved.committerScope } : {}),
          authMode: 'demo_persona',
          ...(resolved.candidateObservation ? { candidateObservation: resolved.candidateObservation } : {}),
          capabilities: buildCapabilitiesForRole(resolved.role, Boolean(resolved.candidateObservation)),
        })
      }
    }

    // 1b. SA-configured source token identity match (constant-time lookup provided by SA Runtime; immune to platform 429)
    const saMatchedUser = this.options.resolveSaConfiguredToken?.(token)
    if (saMatchedUser?.login) {
      const resolved = resolveRoleFromCompiledPolicy(
        saMatchedUser.login,
        compiled,
        nowIso,
        this.options.getRepoCollaboratorRoles?.(),
        explicitLocalRootOwners,
      )
      return Object.freeze({
        login: saMatchedUser.login,
        displayName: saMatchedUser.name ?? saMatchedUser.login,
        platform,
        repository: activeRepository,
        role: resolved.role,
        ...(resolved.isAdmin ? { isAdmin: true } : {}),
        ...(resolved.committerScope ? { committerScope: resolved.committerScope } : {}),
        authMode: 'gitcode_pat_verified',
        ...(resolved.candidateObservation ? { candidateObservation: resolved.candidateObservation } : {}),
        capabilities: buildCapabilitiesForRole(resolved.role, Boolean(resolved.candidateObservation)),
      })
    }

    // 2. Real GitCode / GitHub PAT verification with short-TTL positive & SHA-256 negative caches (never persisted to disk!)
    const nowMs = Date.now()
    const ttlMs = this.options.cacheTtlMs ?? 60_000
    const negTtlMs = this.options.negativeCacheTtlMs ?? 10_000
    const tokenDigest = platform + ':' + hashTokenForCache(token)
    const negEntry = this.negativeTokenCache.get(tokenDigest)
    if (negEntry) {
      if (negEntry.expiresAtMs > nowMs) {
        throw new GatewayAuthError(401, negEntry.code, negEntry.message)
      }
      this.negativeTokenCache.delete(tokenDigest)
    }

    let user = this.tokenCache.get(tokenDigest)?.expiresAtMs && this.tokenCache.get(tokenDigest)!.expiresAtMs > nowMs
      ? this.tokenCache.get(tokenDigest)!.user
      : undefined

    if (!user) {
      const verifyGitcode = this.options.verifyPatWithApi ?? defaultVerifyPatWithGitcodeApi
      const verifyGithub = this.options.verifyGithubPatWithApi ?? defaultVerifyPatWithGithubApi
      const resolvedGitcodeApiBase = this.options.getGitcodeApiBase?.()?.trim()
        || process.env.GITCODE_API_BASE?.trim()
        || this.options.gitcodeApiBase
        || 'https://api.gitcode.com/api/v5'
      const resolvedGithubApiBase = this.options.getGithubApiBase?.()?.trim()
        || process.env.GITHUB_API_BASE?.trim()
        || 'https://api.github.com'

      const isExplicitGithubToken = GITHUB_PAT_PREFIX_RE.test(token)
      const githubEnabled = Boolean(this.options.allowGithubAuth || this.options.verifyGithubPatWithApi)
      const strictPlatform: 'github' | 'gitcode' | undefined = platform === 'github' || platform === 'gitcode' ? platform : undefined
      const preferGithub = githubEnabled && (isExplicitGithubToken || this.options.getPrimarySource?.() === 'github')

      const recordNegative = (err: unknown) => {
        if (
          negTtlMs > 0
          && err instanceof GatewayAuthError
          && (err.code === 'INVALID_GITCODE_PAT' || err.code === 'INVALID_GITHUB_PAT')
        ) {
          if (this.negativeTokenCache.size >= 512) {
            for (const [k, v] of this.negativeTokenCache.entries()) {
              if (v.expiresAtMs <= nowMs) this.negativeTokenCache.delete(k)
            }
            if (this.negativeTokenCache.size >= 512) {
              const oldest = this.negativeTokenCache.keys().next().value
              if (oldest !== undefined) this.negativeTokenCache.delete(oldest)
            }
          }
          this.negativeTokenCache.set(tokenDigest, {
            code: err.code,
            message: err.message,
            expiresAtMs: nowMs + negTtlMs,
          })
        }
      }

      try {
        if (strictPlatform === 'github') {
          // Strict platform binding: a GitHub-hosted repository MUST authenticate strictly against GitHub
          // and NEVER accept a GitCode PAT (prevents cross-platform username spoofing).
          try {
            user = await verifyGithub(token, resolvedGithubApiBase)
          } catch (ghErr) {
            if (ghErr instanceof GatewayAuthError && ghErr.code === 'INVALID_GITHUB_PAT') {
              throw new GatewayAuthError(
                401,
                'INVALID_GITHUB_PAT',
                '当前仓库托管在 GitHub，请使用有效的 GitHub 个人访问令牌（PAT）登录。',
              )
            }
            throw ghErr
          }
        } else if (strictPlatform === 'gitcode') {
          // Strict platform binding: a GitCode-hosted repository MUST authenticate strictly against GitCode
          // and NEVER accept a GitHub PAT (prevents cross-platform username spoofing).
          if (isExplicitGithubToken) {
            throw new GatewayAuthError(
              401,
              'INVALID_GITCODE_PAT',
              '当前仓库托管在 GitCode，请使用有效的 GitCode 个人访问令牌（PAT）登录。',
            )
          }
          user = await verifyGitcode(token, resolvedGitcodeApiBase)
        } else if (preferGithub && !this.options.verifyPatWithApi) {
          try {
            user = await verifyGithub(token, resolvedGithubApiBase)
          } catch (ghErr) {
            // Unspecified/neutral platform fallback only when target platform is neither github nor gitcode.
            if (!isExplicitGithubToken && ghErr instanceof GatewayAuthError && ghErr.code === 'INVALID_GITHUB_PAT') {
              user = await verifyGitcode(token, resolvedGitcodeApiBase)
            } else {
              throw ghErr
            }
          }
        } else {
          try {
            user = await verifyGitcode(token, resolvedGitcodeApiBase)
          } catch (gcErr) {
            if (githubEnabled && gcErr instanceof GatewayAuthError && gcErr.code === 'INVALID_GITCODE_PAT') {
              user = await verifyGithub(token, resolvedGithubApiBase)
            } else {
              throw gcErr
            }
          }
        }
      } catch (err) {
        recordNegative(err)
        throw err
      }

      if (this.tokenCache.size >= 256) {
        for (const [k, v] of this.tokenCache.entries()) {
          if (v.expiresAtMs <= nowMs) this.tokenCache.delete(k)
        }
        if (this.tokenCache.size >= 256) {
          const oldestKey = this.tokenCache.keys().next().value
          if (oldestKey !== undefined) this.tokenCache.delete(oldestKey)
        }
      }
      this.tokenCache.set(tokenDigest, { user, expiresAtMs: nowMs + ttlMs })
    }

    const resolved = resolveRoleFromCompiledPolicy(
      user.login,
      compiled,
      nowIso,
      this.options.getRepoCollaboratorRoles?.(),
      explicitLocalRootOwners,
    )

    return Object.freeze({
      login: user.login,
      displayName: user.name ?? user.login,
      platform,
      repository: activeRepository,
      role: resolved.role,
      ...(resolved.isAdmin ? { isAdmin: true } : {}),
      ...(resolved.committerScope ? { committerScope: resolved.committerScope } : {}),
      authMode: 'gitcode_pat_verified',
      ...(resolved.candidateObservation ? { candidateObservation: resolved.candidateObservation } : {}),
      capabilities: buildCapabilitiesForRole(resolved.role, Boolean(resolved.candidateObservation)),
    })
  }
}
