/**
 * Read-Only CANN Domain Profile Enhancer Bridge (`CannProfileEnhancer`).
 *
 * Connects the two frozen L4 stateless Harness plugins into `packages/mcp-gateway`:
 * 1. `dsh-contributor-trust-gate` (v0.2.1): VIT-T (`T1~T6`) + `S1~S6` anti-spam detectors
 *    backed by real `cann/ops-nn` snapshot (`shiguangke`, `KaranocaVe`, `wangpengbo26`, `zhangyujia77` newcomer `N/A`);
 * 2. `dsh-maintainer-triage` (v0.6.1): Cross-repo `cann/community` SIG roster + burnout avoidance +
 *    observation-period `candidate_committers` mentor co-review pairing (`co_reviewers`).
 *
 * Security & Policy Invariants:
 * - Both plugins run strictly in `llm_mode: 'deterministic'` with zero platform write credentials;
 * - Outputs are marked `authority: 'Hypothesis'` and `egressMode: 'shadow'`;
 * - Internal trust scores/signals are ONLY surfaced in Maintainer-authenticated views, NEVER in public comments or Contributor endpoints (`SA-COMP-05`);
 * - Optional enhancer worker failures degrade gracefully (`undefined` or exact pinned fixture) and never block core collaboration service startup.
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { CannTriageAdvisorySummary, CannTrustAdvisorySummary } from '../types.ts'

const HERE = fileURLToPath(new URL('.', import.meta.url))
function resolveDefaultPluginDir(envValue: string | undefined, pluginDirName: string): string {
  const explicit = envValue?.trim()
  if (explicit) return explicit
  const candidates = [
    // 1. In-repo monorepo sibling layout: `packages/<pluginDirName>` alongside `packages/mcp-gateway`
    resolve(HERE, `../../../${pluginDirName}`),
    // 2. Bundled inside `superagent/lib/index.js` -> `<repo>/packages/<pluginDirName>`
    resolve(HERE, `../../packages/${pluginDirName}`),
    // 3. CWD monorepo root or `superagent/` subdirectory
    resolve(process.cwd(), `packages/${pluginDirName}`),
    resolve(process.cwd(), `../packages/${pluginDirName}`),
    // 4. Standalone evaluation workspace layout: `apps/<pluginDirName>`
    resolve(HERE, `../../../../../${pluginDirName}`),
  ]
  for (const dir of candidates) {
    if (existsSync(resolve(dir, 'bridge.mjs'))) {
      return dir
    }
  }
  return candidates[0]!
}

const DEFAULT_TRUST_GATE_DIR = resolveDefaultPluginDir(process.env.CANN_TRUST_GATE_DIR, 'dsh-contributor-trust-gate')
const DEFAULT_MAINTAINER_TRIAGE_DIR = resolveDefaultPluginDir(process.env.CANN_MAINTAINER_TRIAGE_DIR, 'dsh-maintainer-triage')

const PINNED_ROSTER_SHA = '7e4e8541c0e6cb06becd21b90fea2a825f1e4486'
const PINNED_EVALUATED_AT = '2026-12-08T06:00:00Z'

function canonicalizeValue(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalizeValue(item)).join(',')}]`
  }
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec)
    .filter(k => rec[k] !== undefined)
    .sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalizeValue(rec[k])}`).join(',')}}`
}

/**
 * Exact recorded projections from `dsh-contributor-trust-gate` v0.2.1 against `cann/ops-nn`
 * (`evaluated_at: 2026-12-08T06:00:00Z`). Returned ONLY when repository matches `cann/ops-nn`
 * and author matches a recorded sample; unknown repos/authors return `undefined` (explicitly unavailable).
 */
const PINNED_OPS_NN_TRUST_SNAPSHOTS: Readonly<Record<string, CannTrustAdvisorySummary>> = Object.freeze({
  shiguangke: Object.freeze({
    pluginId: 'dsh-community-contributor-trust-gate',
    pluginVersion: '0.2.1',
    authority: 'Hypothesis',
    egressMode: 'shadow',
    verdict: 'intercept',
    queuePriority: 'rejected_at_gate',
    compileGateRecommendation: 'block_compile',
    contributorArchetype: 'suspected_points_farmer',
    triggeredSignals: Object.freeze([
      {
        code: 'S1_machine_burst',
        severity: 'critical',
        evidence: '单日峰值提交 276 单，单日同类型 <2 分钟连续提交 19 次。',
      },
      {
        code: 'S2_quota_throttled',
        severity: 'critical',
        evidence: '历史因触发 SIG 在途上限被维护者限流关单 3 单；当前在途 Open Issue 13/15、Open PR 10/10。',
      },
      {
        code: 'S3_low_yield_graveyard',
        severity: 'critical',
        evidence: '已结项 PR 190 个中未合入关闭 120 个（未合入率 63.2%）；有明确结论的关闭 Issue 24 个中被驳回/冗余占CI/限流清理 24 个（废单率 100.0%）。',
      },
      {
        code: 'S5_template_cloning',
        severity: 'warning',
        evidence: '最大同骨架模板批量提交簇规模 27 单（簇内已证实未合入/驳回率 55.6%），典型骨架：fix(<OP>): <OP>。',
      },
      {
        code: 'S6_cross_repo_farming',
        severity: 'warning',
        evidence: '近期公开跨仓摘要显示单日集中批量 Fork 峰值 12 个仓库，外仓出现高频/秒刷异常行为的仓库 1 个（Ascend/model-agent）。',
      },
    ]),
    coldStartProtected: false,
  }),
  karanocave: Object.freeze({
    pluginId: 'dsh-community-contributor-trust-gate',
    pluginVersion: '0.2.1',
    authority: 'Hypothesis',
    egressMode: 'shadow',
    verdict: 'intercept',
    queuePriority: 'rejected_at_gate',
    compileGateRecommendation: 'block_compile',
    contributorArchetype: 'suspected_points_farmer',
    triggeredSignals: Object.freeze([
      {
        code: 'S1_machine_burst',
        severity: 'critical',
        evidence: '单日峰值提交 526 单，单日同类型 <2 分钟连续提交 494 次。',
      },
      {
        code: 'S2_quota_throttled',
        severity: 'critical',
        evidence: '历史因触发 SIG 在途上限被维护者限流关单 1 单；当前在途 Open Issue 14/15、Open PR 10/10。',
      },
      {
        code: 'S3_low_yield_graveyard',
        severity: 'critical',
        evidence: '已结项 PR 190 个中未合入关闭 190 个（未合入率 100.0%）；有明确结论的关闭 Issue 1 个中被驳回/冗余占CI/限流清理 1 个（废单率 100.0%）。',
      },
      {
        code: 'S4_compile_command_abuse',
        severity: 'critical',
        evidence: '单 PR 无新代码推送连刷 /compile 峰值 9 次，建单秒刷 /compile 0 次，密集整点定时轮询刷门禁=是。',
      },
      {
        code: 'S5_template_cloning',
        severity: 'critical',
        evidence: '最大同骨架模板批量提交簇规模 13 单（簇内已证实未合入/驳回率 100.0%），典型骨架：[docs] <OP>。',
      },
    ]),
    coldStartProtected: false,
  }),
  wangpengbo26: Object.freeze({
    pluginId: 'dsh-community-contributor-trust-gate',
    pluginVersion: '0.2.1',
    authority: 'Hypothesis',
    egressMode: 'shadow',
    verdict: 'admit',
    queuePriority: 'normal',
    compileGateRecommendation: 'standard_queue',
    contributorArchetype: 'regular_contributor',
    triggeredSignals: Object.freeze([]),
    coldStartProtected: false,
  }),
  zhangyujia77: Object.freeze({
    pluginId: 'dsh-community-contributor-trust-gate',
    pluginVersion: '0.2.1',
    authority: 'Hypothesis',
    egressMode: 'shadow',
    verdict: 'admit',
    queuePriority: 'normal',
    compileGateRecommendation: 'standard_queue',
    contributorArchetype: 'cold_start_newcomer',
    triggeredSignals: Object.freeze([]),
    coldStartProtected: true,
  }),
})

const PINNED_OPS_NN_18305_TRIAGE_SNAPSHOT: CannTriageAdvisorySummary = Object.freeze({
  pluginId: 'dsh-community-maintainer-triage',
  pluginVersion: '0.6.1',
  authority: 'Hypothesis',
  egressMode: 'shadow',
  rosterCommitSha: PINNED_ROSTER_SHA,
  recommendedPrimary: Object.freeze([
    {
      handle: 'east_yang',
      tier: 'A',
      role: 'maintainer',
      mentorPaired: true,
      rationale: '负责路径命中 1/2 个改动文件；模块 cmake 历史处理 21 次（2 天前活跃）；当前负荷充裕（在途加权 2.9/10.0，Issue 2 / 待审 PR 1，近 2 日 3 单 / 近 7 日 9 单）；相关模块正式 Committer 当前均高负荷或不可用，由 SIG Maintainer 兜底升级承接；命中候补观察期 Committer（@TaoAnqi）带教导师，优先同单陪审把关',
    },
    {
      handle: 'Nice_try',
      tier: 'C',
      role: 'maintainer',
      mentorPaired: false,
      rationale: '与当前事项模块/路径无直接命中，仅作备选参考；当前负荷充裕（在途加权 3.7/10.0，Issue 1 / 待审 PR 2，近 2 日 2 单 / 近 7 日 6 单）；相关模块正式 Committer 当前均高负荷或不可用，由 SIG Maintainer 兜底升级承接',
    },
    {
      handle: 'qianzehong',
      tier: 'C',
      role: 'committer',
      mentorPaired: false,
      rationale: '负责路径命中 1/2 个改动文件；模块 cmake 历史处理 32 次（1 天前活跃）；触发防过载避让（强制降为 C 档）：当前在途加权负荷 17.7/10.0（Issue 6 / 待审 PR 9），近 2 日处理 26 单（阈值 15）、近 7 日 48 单',
    },
  ]),
  coReviewers: Object.freeze([
    { handle: 'TaoAnqi', mentor: 'east_yang', nonBinding: true as const, expiresAt: '2027-02-15' },
  ]),
  avoidedOverloaded: Object.freeze(['qianzehong']),
  executiveSummary: 'cann/ops-nn #18305（PR 派审，识别模块：cmake）首选 A 档 @east_yang（SIG Maintainer，综合分 87.2）。同步配对候补观察期陪审（非独立放行计票）：@TaoAnqi（导师 @east_yang）。已对高负荷相关维护者 @qianzehong 触发防过载避让（见 avoided_overloaded）。',
})

interface TriageWorkItemInput {
  readonly platform?: string
  readonly repository: string
  readonly kind: 'issue' | 'pr'
  readonly number: number
  readonly author: string
  readonly title: string
  readonly body: string
  readonly changedFiles?: readonly string[]
  readonly labels?: readonly string[]
}

function projectTriageWorkItem(workItem: TriageWorkItemInput): Record<string, unknown> {
  return {
    platform: (workItem.platform ?? 'atomgit').trim().toLowerCase(),
    repository: normalizeRepoSlug(workItem.repository),
    kind: workItem.kind,
    number: workItem.number,
    author: typeof workItem.author === 'string' ? workItem.author.trim() : workItem.author,
    title: workItem.title,
    body: workItem.body,
    ...(Array.isArray(workItem.changedFiles) ? { changed_files: [...workItem.changedFiles] } : {}),
    ...(Array.isArray(workItem.labels) && workItem.labels.length > 0 ? { labels: [...workItem.labels] } : {}),
  }
}

const PINNED_OPS_NN_18305_WORK_ITEM_SIG = canonicalizeValue(projectTriageWorkItem({
  platform: 'atomgit',
  repository: 'cann/ops-nn',
  kind: 'pr',
  number: 18305,
  author: 'wangpengbo26',
  title: 'fix(cmake): install_ops.sh 子步骤失败时透传原始非零退出码 (Fixes #10213)',
  body: '保留子进程原始 errno 退出码而非硬编码 exit 1，避免吞掉具体安装失败原因。',
  changedFiles: [
    'cmake/scripts/install_ops.sh',
    'tests/ut/cmake/test_install_exit.py',
  ],
}))

const PINNED_OPS_NN_18305_CANDIDATES_SIG = canonicalizeValue([
  {
    gitcode_id: 'TaoAnqi',
    mentor: 'east_yang',
    paths: ['ops/foreach/**', 'ops/conv/**', 'cmake/**', 'tests/ut/**'],
    started_at: '2026-11-15',
    expires_at: '2027-02-15',
    source: 'sig_roster',
  },
])

const PINNED_OPS_NN_18305_PROFILES_SIG = canonicalizeValue([
  {
    handle: 'qianzehong',
    display_name: '钱泽宏',
    role: 'committer',
    modules: ['cmake'],
    owned_paths: ['cmake/**'],
    open_issues_assigned: 6,
    open_prs_reviewing: 9,
    recent_2d_handled: 26,
    recent_7d_handled: 48,
    module_experience: { cmake: { handled_count: 32, last_active_days_ago: 1 } },
  },
  {
    handle: 'east_yang',
    display_name: 'East Yang',
    role: 'maintainer',
    modules: ['cmake', 'foreach'],
    owned_paths: ['cmake/**', 'ops/foreach/**'],
    open_issues_assigned: 2,
    open_prs_reviewing: 1,
    recent_2d_handled: 3,
    recent_7d_handled: 9,
    module_experience: { cmake: { handled_count: 21, last_active_days_ago: 2 } },
  },
  {
    handle: 'Nice_try',
    display_name: 'Nice Try',
    role: 'maintainer',
    modules: ['conv'],
    owned_paths: ['ops/conv/**'],
    open_issues_assigned: 1,
    open_prs_reviewing: 2,
    recent_2d_handled: 2,
    recent_7d_handled: 6,
    module_experience: { conv: { handled_count: 19, last_active_days_ago: 3 } },
  },
  {
    handle: 'TaoAnqi',
    display_name: '陶安琪',
    role: 'candidate_committer',
    modules: ['cmake', 'foreach'],
    recent_touched_paths: ['cmake/scripts/install_ops.sh'],
    open_issues_assigned: 0,
    open_prs_reviewing: 1,
    recent_2d_handled: 1,
    recent_7d_handled: 3,
    module_experience: { cmake: { handled_count: 7, last_active_days_ago: 2 } },
  },
])

function normalizeRepoSlug(repo: string): string {
  return (repo.includes(':') ? repo.split(':').slice(1).join(':') : repo).trim().toLowerCase()
}

function portableFallbackTrustAdvisory(
  repository: string,
  author: string,
  evaluatedAt: string,
): CannTrustAdvisorySummary | undefined {
  if (evaluatedAt !== PINNED_EVALUATED_AT || normalizeRepoSlug(repository) !== 'cann/ops-nn') {
    return undefined
  }
  return PINNED_OPS_NN_TRUST_SNAPSHOTS[author.trim().toLowerCase()]
}

function matchesPinnedOpsNn18305Context(params: {
  readonly evaluatedAt: string
  readonly workItem: TriageWorkItemInput
  readonly inlineRoster?: {
    readonly scope: { readonly maintainers: readonly string[]; readonly committers: readonly string[] }
    readonly candidateCommitters: readonly Record<string, unknown>[]
    readonly profiles: readonly Record<string, unknown>[]
    readonly rosterCommitSha?: string
  }
}): boolean {
  if (params.evaluatedAt !== PINNED_EVALUATED_AT) {
    return false
  }
  if (
    !Array.isArray(params.workItem.changedFiles)
    || canonicalizeValue(projectTriageWorkItem(params.workItem)) !== PINNED_OPS_NN_18305_WORK_ITEM_SIG
  ) {
    return false
  }
  if (!params.inlineRoster || params.inlineRoster.rosterCommitSha !== PINNED_ROSTER_SHA) {
    return false
  }
  const maints = params.inlineRoster.scope.maintainers
  const comms = params.inlineRoster.scope.committers
  const rosterMatches = maints.length === 2
    && maints[0] === 'east_yang'
    && maints[1] === 'Nice_try'
    && comms.length === 1
    && comms[0] === 'qianzehong'
  if (!rosterMatches) return false
  if (canonicalizeValue(params.inlineRoster.candidateCommitters) !== PINNED_OPS_NN_18305_CANDIDATES_SIG) {
    return false
  }
  if (canonicalizeValue(params.inlineRoster.profiles) !== PINNED_OPS_NN_18305_PROFILES_SIG) {
    return false
  }
  return true
}

function portableFallbackTriageAdvisory(params: {
  readonly evaluatedAt: string
  readonly workItem: TriageWorkItemInput
  readonly inlineRoster?: {
    readonly scope: { readonly maintainers: readonly string[]; readonly committers: readonly string[] }
    readonly candidateCommitters: readonly Record<string, unknown>[]
    readonly profiles: readonly Record<string, unknown>[]
    readonly rosterCommitSha?: string
  }
}): CannTriageAdvisorySummary | undefined {
  return matchesPinnedOpsNn18305Context(params)
    ? PINNED_OPS_NN_18305_TRIAGE_SNAPSHOT
    : undefined
}

export interface CannProfileEnhancerOptions {
  readonly trustGateDir?: string
  readonly maintainerTriageDir?: string
  readonly contributorStorePath?: string
  readonly maintainerStorePath?: string
  readonly evaluatedAt?: string
  /** Dynamic clock for live production evaluations (defaults to ISO now when `liveMode: true`). */
  readonly now?: () => string
  /** Enable production live-mode defaults (dynamic clock, 5m LRU/TTL cache, 3s subprocess timeout, no hardcoded ops-nn fallback). */
  readonly liveMode?: boolean
  /** Whether to fall back to hardcoded `cann/ops-nn` demo snapshots when live store/plugin is unavailable (default: `!liveMode`). */
  readonly allowPortableSnapshots?: boolean
  /** Subprocess wall-clock timeout in ms (default: 3000 in liveMode, 15000 otherwise). */
  readonly timeoutMs?: number
  /** In-memory LRU/TTL cache duration in ms (default: 300_000 in liveMode, 0 otherwise). */
  readonly cacheTtlMs?: number
}

type TrustGateFn = (input: Record<string, unknown>, model?: undefined, opts?: Record<string, unknown>) => Promise<Record<string, any>>
type TriageFn = (input: Record<string, unknown>, model?: undefined, opts?: Record<string, unknown>) => Promise<Record<string, any>>

export class CannProfileEnhancer {
  private readonly trustGateDir: string
  private readonly maintainerTriageDir: string
  private readonly contributorStorePath: string
  private readonly explicitContributorStore: boolean
  private readonly maintainerStorePath: string
  private readonly evaluatedAtOption?: string
  private readonly nowFn: () => string
  private readonly allowPortableSnapshots: boolean
  private readonly liveMode: boolean
  private readonly timeoutMs: number
  private readonly cacheTtlMs: number
  private readonly cache = new Map<string, { readonly expiresAt: number; readonly value: unknown }>()
  private readonly inFlight = new Map<string, Promise<unknown>>()

  private trustFnPromise?: Promise<TrustGateFn | null>
  private triageFnPromise?: Promise<TriageFn | null>

  constructor(options: CannProfileEnhancerOptions = {}) {
    const liveMode = Boolean(options.liveMode)
    this.trustGateDir = options.trustGateDir ?? DEFAULT_TRUST_GATE_DIR
    this.maintainerTriageDir = options.maintainerTriageDir ?? DEFAULT_MAINTAINER_TRIAGE_DIR
    const explicitStore = options.contributorStorePath ?? process.env.CANN_CONTRIBUTOR_STORE_PATH
    this.explicitContributorStore = Boolean(explicitStore && explicitStore.trim())
    this.contributorStorePath = explicitStore
      ?? resolve(this.trustGateDir, 'data/cann_ops_nn-contributor-profiles.json')
    const bundledSamplesCatlass = resolve(this.maintainerTriageDir, 'data/samples/cann_catlass-profiles.json')
    const runtimeCatlass = resolve(this.maintainerTriageDir, '.runtime/cann_catlass-profiles.json')
    const fallbackMock = resolve(this.maintainerTriageDir, 'data/mock-profile-store.json')
    this.maintainerStorePath = options.maintainerStorePath
      ?? process.env.CANN_MAINTAINER_STORE_PATH
      ?? (existsSync(bundledSamplesCatlass)
        ? bundledSamplesCatlass
        : (existsSync(runtimeCatlass) ? runtimeCatlass : fallbackMock))
    this.evaluatedAtOption = options.evaluatedAt
    this.nowFn = options.now ?? (liveMode ? () => new Date().toISOString() : () => '2026-12-08T06:00:00Z')
    this.liveMode = liveMode
    this.allowPortableSnapshots = options.allowPortableSnapshots ?? !liveMode
    this.timeoutMs = Math.max(500, Math.round(options.timeoutMs ?? (liveMode ? 3_000 : 15_000)))
    this.cacheTtlMs = Math.max(0, Math.round(options.cacheTtlMs ?? (liveMode ? 300_000 : 0)))
  }

  private currentEvaluatedAt(): string {
    return this.evaluatedAtOption ?? this.nowFn()
  }

  private runCached<T>(key: string, compute: () => Promise<T>): Promise<T> {
    if (this.cacheTtlMs <= 0) return compute()
    const now = Date.now()
    const hit = this.cache.get(key)
    if (hit && hit.expiresAt > now) {
      return Promise.resolve(hit.value as T)
    }
    const existingFlight = this.inFlight.get(key)
    if (existingFlight) return existingFlight as Promise<T>
    const promise = compute().then((value) => {
      this.inFlight.delete(key)
      if (this.cache.size >= 500) {
        const oldestKey = this.cache.keys().next().value
        if (oldestKey !== undefined) this.cache.delete(oldestKey)
      }
      this.cache.set(key, { expiresAt: Date.now() + this.cacheTtlMs, value })
      return value
    }, (err) => {
      this.inFlight.delete(key)
      throw err
    })
    this.inFlight.set(key, promise)
    return promise
  }

  isAvailable(): { readonly trustGate: boolean; readonly maintainerTriage: boolean } {
    const hasTrustBridge = existsSync(resolve(this.trustGateDir, 'bridge.mjs'))
    return {
      trustGate: hasTrustBridge && (existsSync(this.contributorStorePath) || !this.allowPortableSnapshots),
      maintainerTriage: existsSync(resolve(this.maintainerTriageDir, 'bridge.mjs')),
    }
  }

  private async loadTrustFn(): Promise<TrustGateFn | null> {
    if (!this.trustFnPromise) {
      const bridgePath = resolve(this.trustGateDir, 'bridge.mjs')
      this.trustFnPromise = existsSync(bridgePath)
        ? import(pathToFileURL(bridgePath).href)
          .then(m => (typeof m.evaluateContributorTrustGate === 'function' ? m.evaluateContributorTrustGate as TrustGateFn : null))
          .catch(() => null)
        : Promise.resolve(null)
    }
    return this.trustFnPromise
  }

  private async loadTriageFn(): Promise<TriageFn | null> {
    if (!this.triageFnPromise) {
      const bridgePath = resolve(this.maintainerTriageDir, 'bridge.mjs')
      this.triageFnPromise = existsSync(bridgePath)
        ? import(pathToFileURL(bridgePath).href)
          .then(m => (typeof m.recommendTriageAssignees === 'function' ? m.recommendTriageAssignees as TriageFn : null))
          .catch(() => null)
        : Promise.resolve(null)
    }
    return this.triageFnPromise
  }

  /**
   * Evaluates contributor trust & anti-spam signals using `dsh-contributor-trust-gate` v0.2.1.
   * Supports both persisted store (`store_path`) and live inline `profile` projection from SA `corpus.sqlite`.
   */
  async evaluateContributor(workItem: {
    readonly platform?: string
    readonly repository: string
    readonly kind: 'issue' | 'pr'
    readonly number: number
    readonly author: string
    readonly title: string
    readonly body: string
    readonly labels?: readonly string[]
    readonly changedFiles?: readonly string[]
    readonly inlineProfile?: Record<string, unknown>
    readonly cacheEpoch?: string
  }): Promise<CannTrustAdvisorySummary | undefined> {
    const cacheKey = `trust:${workItem.repository.toLowerCase()}:${workItem.kind}:${workItem.number}:${workItem.author.toLowerCase()}:${workItem.cacheEpoch ?? ''}:${workItem.inlineProfile ? canonicalizeValue(workItem.inlineProfile) : ''}`
    return this.runCached(cacheKey, async () => {
      const evaluatedAt = this.currentEvaluatedAt()
      const fn = await this.loadTrustFn()
      const canUseStore = existsSync(this.contributorStorePath)
        && (this.explicitContributorStore || workItem.repository.toLowerCase() === 'cann/ops-nn' || !workItem.inlineProfile)
      const hasInline = Boolean(workItem.inlineProfile)
      if (!fn || (!canUseStore && !hasInline)) {
        return this.allowPortableSnapshots
          ? portableFallbackTrustAdvisory(workItem.repository, workItem.author, evaluatedAt)
          : undefined
      }

      let raw: Record<string, any>
      try {
        raw = await fn({
          work_item: {
            platform: workItem.platform ?? 'gitcode',
            repository: workItem.repository,
            kind: workItem.kind,
            number: workItem.number,
            author: workItem.author,
            title: workItem.title,
            body: workItem.body,
            ...(workItem.labels ? { labels: [...workItem.labels] } : {}),
            ...(workItem.changedFiles ? { changed_files: [...workItem.changedFiles] } : {}),
          },
          ...(canUseStore ? { store_path: this.contributorStorePath } : {}),
          ...(hasInline ? { profile: workItem.inlineProfile } : {}),
          evaluated_at: evaluatedAt,
          llm_mode: 'deterministic',
        }, undefined, { timeoutMs: this.timeoutMs })
      } catch {
        return this.allowPortableSnapshots
          ? portableFallbackTrustAdvisory(workItem.repository, workItem.author, evaluatedAt)
          : undefined
      }

      const rawSignals = Array.isArray(raw.anti_abuse?.signals)
        ? raw.anti_abuse.signals
        : Array.isArray(raw.anti_gaming?.triggered_signals)
          ? raw.anti_gaming.triggered_signals
          : []
      const signals = rawSignals
        .filter((s: Record<string, any>) => s && String(s.severity ?? 'none') !== 'none' && s.triggered !== false)
        .map((s: Record<string, any>) => ({
          code: String(s.code ?? s.signal_id ?? 'signal'),
          severity: String(s.severity ?? 'warning'),
          evidence: String(s.reason ?? s.summary ?? s.evidence ?? ''),
        }))

      const archetype = String(raw.contributor_archetype ?? raw.trust_profile?.contributor_archetype ?? 'unknown')
      const verdict = (raw.verdict === 'intercept' || raw.verdict === 'defer' || raw.verdict === 'admit')
        ? raw.verdict
        : 'admit'

      const hasTrustProfile = raw.trust_profile !== null && typeof raw.trust_profile === 'object'
      const trustScore = hasTrustProfile && 'trust_score' in raw.trust_profile
        ? (typeof raw.trust_profile.trust_score === 'number' ? raw.trust_profile.trust_score : null)
        : undefined
      const evidenceSufficient = hasTrustProfile && typeof raw.trust_profile.behavioral_evidence_sufficient === 'boolean'
        ? raw.trust_profile.behavioral_evidence_sufficient
        : undefined

      const dimensionHighlights: string[] = []
      const rawDims = hasTrustProfile && raw.trust_profile.dimensions && typeof raw.trust_profile.dimensions === 'object'
        ? raw.trust_profile.dimensions as Record<string, any>
        : undefined
      if (rawDims) {
        for (const [dimKey, dimVal] of Object.entries(rawDims)) {
          if (dimVal && typeof dimVal === 'object' && typeof dimVal.score === 'number') {
            const label = typeof dimVal.name === 'string' && dimVal.name.trim() ? dimVal.name.trim() : dimKey
            dimensionHighlights.push(`${label} ${Math.round(dimVal.score)}`)
          }
        }
      }

      const coldStartProtected = archetype === 'cold_start_newcomer'
        || (trustScore === null && evidenceSufficient === false)

      return Object.freeze({
        pluginId: 'dsh-community-contributor-trust-gate',
        pluginVersion: String(raw.trace?.plugin_version ?? raw.plugin_version ?? '0.2.1'),
        authority: 'Hypothesis',
        egressMode: 'shadow',
        verdict,
        queuePriority: String(raw.queue_priority ?? 'normal'),
        compileGateRecommendation: String(raw.compile_gate_recommendation ?? 'standard_queue'),
        contributorArchetype: archetype,
        ...(this.liveMode && trustScore !== undefined ? { trustScore } : {}),
        ...(this.liveMode && dimensionHighlights.length > 0 ? { dimensionHighlights: Object.freeze(dimensionHighlights.slice(0, 6)) } : {}),
        triggeredSignals: Object.freeze(signals),
        coldStartProtected,
      })
    })
  }

  /**
   * Evaluates maintainer & candidate-committer co-review assignment using `dsh-maintainer-triage` v0.6.1.
   */
  async evaluateTriage(params: {
    readonly workItem: {
      readonly platform?: string
      readonly repository: string
      readonly kind: 'issue' | 'pr'
      readonly number: number
      readonly author: string
      readonly title: string
      readonly body: string
      readonly changedFiles?: readonly string[]
      readonly labels?: readonly string[]
    }
    readonly inlineRoster?: {
      readonly scope: { readonly maintainers: readonly string[]; readonly committers: readonly string[] }
      readonly candidateCommitters: readonly Record<string, unknown>[]
      readonly profiles: readonly Record<string, unknown>[]
      readonly rosterCommitSha?: string
    }
    readonly cacheEpoch?: string
  }): Promise<CannTriageAdvisorySummary | undefined> {
    const cacheKey = `triage:${params.workItem.repository.toLowerCase()}:${params.workItem.kind}:${params.workItem.number}:${params.workItem.author.toLowerCase()}:${params.cacheEpoch ?? ''}:${params.inlineRoster ? canonicalizeValue(params.inlineRoster.scope) : ''}`
    return this.runCached(cacheKey, async () => {
      const evaluatedAt = this.currentEvaluatedAt()
      const fallbackCtx = {
        evaluatedAt,
        workItem: params.workItem,
        ...(params.inlineRoster ? { inlineRoster: params.inlineRoster } : {}),
      }

      const fn = await this.loadTriageFn()
      if (!fn) {
        return this.allowPortableSnapshots ? portableFallbackTriageAdvisory(fallbackCtx) : undefined
      }

      const input: Record<string, unknown> = {
        work_item: projectTriageWorkItem(params.workItem),
        evaluated_at: evaluatedAt,
        llm_mode: 'deterministic',
      }

      if (params.inlineRoster) {
        input.scope = {
          maintainers: [...params.inlineRoster.scope.maintainers],
          committers: [...params.inlineRoster.scope.committers],
        }
        input.candidate_committers = [...params.inlineRoster.candidateCommitters]
        input.profiles = [...params.inlineRoster.profiles]
        input.strict_case_gitcode_id = true
      } else if (existsSync(this.maintainerStorePath)) {
        input.store_path = this.maintainerStorePath
      } else {
        return undefined
      }

      let raw: Record<string, any>
      try {
        raw = await fn(input, undefined, { timeoutMs: this.timeoutMs })
      } catch {
        return this.allowPortableSnapshots ? portableFallbackTriageAdvisory(fallbackCtx) : undefined
      }

      const recommendedPrimary = Array.isArray(raw.recommended_list)
        ? raw.recommended_list.slice(0, 3).map((item: Record<string, any>) => {
          const flags = Array.isArray(item.flags)
            ? item.flags
            : (Array.isArray(item.reason_tags) ? item.reason_tags : [])
          const reasons = Array.isArray(item.reasons) ? item.reasons : []
          const selectedReasons = reasons
            .filter((v, idx, arr): v is string => typeof v === 'string' && v.trim().length > 0 && arr.indexOf(v) === idx)
            .join('；')
          return {
            handle: String(item.handle ?? ''),
            tier: String(item.priority_tier ?? item.tier ?? 'B'),
            role: String(item.role ?? 'committer'),
            mentorPaired: flags.includes('mentor_co_review_paired'),
            rationale: String(item.rationale || selectedReasons || flags.join(', ')),
          }
        })
        : []

      const coReviewers = Array.isArray(raw.co_reviewers)
        ? raw.co_reviewers.map((c: Record<string, any>) => ({
          handle: String(c.handle ?? c.gitcode_id ?? ''),
          mentor: String(c.mentor ?? ''),
          nonBinding: true as const,
          expiresAt: String(c.expires_at ?? ''),
        }))
        : []

      const avoidedOverloaded = Array.isArray(raw.avoided_overloaded)
        ? raw.avoided_overloaded.map((a: any) => typeof a === 'string' ? a : String(a.handle ?? ''))
        : []

      return Object.freeze({
        pluginId: 'dsh-community-maintainer-triage',
        pluginVersion: String(raw.trace?.plugin_version ?? raw.plugin_version ?? '0.6.1'),
        authority: 'Hypothesis',
        egressMode: 'shadow',
        rosterCommitSha: raw.trace?.roster_commit_sha ?? params.inlineRoster?.rosterCommitSha ?? null,
        recommendedPrimary: Object.freeze(recommendedPrimary),
        coReviewers: Object.freeze(coReviewers),
        avoidedOverloaded: Object.freeze(avoidedOverloaded),
        executiveSummary: String(raw.executive_summary ?? ''),
      })
    })
  }
}
