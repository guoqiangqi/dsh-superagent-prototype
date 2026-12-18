/** Unified governance dispatcher coordinating intake-guard, auto-responder, issue-triage-label, pr-check, ci-doctor, and stale-lifecycle plugins. */
import { scenarioForge } from './automatic-write.ts'
import { issueSandboxCopy, runIsolatedSandbox } from './isolated-sandbox.ts'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { CorpusStore, type CommunityInsightsReport } from '../analysis/corpus.ts'
import { completeAnalysis, resolveAnalysisModel } from '../analysis/judge.ts'
import { extractSignals } from '../analysis/normalize.ts'
import { formatGovernanceReport } from '../analysis/report.ts'
import type { CorpusItem } from '../analysis/retrieve.ts'
import { filterChangedPaths } from '../analysis/sync.ts'
import { ForgeRegistry, publishMarkedComment, type Forge, type ForgeComment, type ForgeItem, type ForgeSource } from '../hosting/forge.ts'
import { GithubForge } from '../hosting/github-forge.ts'
import { ExternalFileCache, resolveSourceRosterFiles, selectRosterPaths } from '../hosting/roster.ts'
import type { Commands } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { allowedSender, type Settings } from '../policy.ts'
import { parseOwnership } from '../plugins/review/owners.ts'
import { parseModules, withoutModulesSection } from '../workflow/task.ts'
import { isNonUrgentGoodFirstIssue, recordProfileShadow } from './governance-slot-adapters.ts'
import { buildCiPlan, type CiResult } from './trusted-ci.ts'
import { governanceRelay } from './notices.ts'
import type { PolicyEngineBridge } from './policy-engine-bridge.ts'
import {
  AUTO_RESPONDER_MARKER, autoResponderPrompt, formatAutoResponseComment, parseAutoResponse,
  type AutoResponder,
} from '../plugins/auto-responder/plugin.ts'
import {
  ISSUE_VERIFY_MARKER, formatIssueVerificationComment, issueVerificationPrompt, parseIssueVerification,
  redactSandboxOutput, verdictLabel, type IssueVerificationDraft, type SandboxVerificationOutcome,
} from '../plugins/auto-responder/verify.ts'
import { CI_DOCTOR_MARKER, diagnoseCiFailure, type CiDoctorService, type GateRuleHit, type GateRulesService } from '../plugins/ci-doctor/plugin.ts'
import { formatRateLimitComment } from '../plugins/intake-guard/scan.ts'
import {
  GUARD_MARKER, evaluateGuard, recordDeveloperSignal, touchDeveloperProfile,
  type GuardDecision, type IntakeGuard, type ProfileContext,
} from '../plugins/intake-guard/plugin.ts'
import {
  TRIAGE_CONTEXT_MARKER, buildTriageLabelPlan, type IssueTriageLabel,
} from '../plugins/issue-triage-label/plugin.ts'
import {
  PR_CHECK_MARKER, evaluatePrCheck, type PrCheckResult, type PrCheckService,
} from '../plugins/pr-check/plugin.ts'
import {
  STALE_MARKER, evaluateStale, type StaleLifecycleService,
} from '../plugins/stale-lifecycle/plugin.ts'


function matchesTwinFunnel(raw: unknown, repo: string, login: string, number: number): boolean {
  if (!raw || typeof raw !== 'object') return false
  const row = raw as Record<string, unknown>
  const nums = row.backgroundNumbers
  const boundNums = Array.isArray(row.boundNumbers) ? row.boundNumbers : []
  const numberMatches = row.number === number || boundNums.includes(number)
  const age = typeof row.createdAt === 'string' ? Date.now() - Date.parse(row.createdAt) : NaN
  return row.repo === repo && row.login === login && numberMatches
    && typeof row.runId === 'string' && /^golden-funnel-stage-[a-z0-9-]+-[a-f0-9-]{36}$/.test(row.runId)
    && age >= 0 && age < 600_000 && Array.isArray(nums) && nums.length === 4 && new Set(nums).size === 4
    && nums.every(n => Number.isSafeInteger(n) && n > 0 && n < number)
}

export interface StaleSweepSummary {
  scanned: number
  warned: number
  closed: number
  unstaled?: number
}

/**
 * Coordinates the modular community governance plugins on top of the shared `CorpusStore` and `ForgeRegistry`.
 * Every capability is guarded by its own independent settings switch and fails open on transient errors.
 */
export class CommunityDispatch {
  private readonly forges: ForgeRegistry
  private readonly docCache = new Map<string, { snippets: { path: string; excerpt: string }[]; at: number }>()
  private readonly rosterCache: ExternalFileCache
  private staleTimer?: ReturnType<typeof setInterval>
  private readonly ciQueues = new Map<string, Promise<void>>()
  onClaimWindowElapsed?: (number: number, source: ForgeSource) => Promise<void>

  constructor(
    private readonly ctx: Context,
    commands: () => Commands,
    private readonly corpus: CorpusStore,
    private readonly settings: () => Settings,
    private readonly signal: AbortSignal,
    private readonly log: (message: string) => void,
    private readonly tell?: (id: string, text: string) => void,
    forges?: ForgeRegistry,
    private readonly paused?: () => boolean,
    private readonly ensureCorpusFresh?: (source: ForgeSource) => Promise<void>,
    private readonly wakeWorker?: (source: ForgeSource, number: number, headSha: string, payload: Record<string, unknown>) => boolean,
    rosterCache?: ExternalFileCache,
    private readonly policyEngine?: PolicyEngineBridge,
    private readonly readTwinFunnel?: () => unknown,
  ) {
    this.forges = forges ?? new ForgeRegistry({ github: () => new GithubForge(commands) })
    this.rosterCache = rosterCache ?? new ExternalFileCache(180_000)
  }

  /** Idempotently credits a merged PR to its author's developer profile so contributors can graduate to `trusted`. */
  recordMergedPull(source: ForgeSource, number: number, author: string, repository?: string): void {
    const login = author.trim()
    if (!login) return
    const forge = this.forges.get(source)
    const repo = repository ?? forge?.repository
    if (!repo) return
    const cached = this.corpus.getPluginCache<{ merged: boolean }>(source, repo, 'profile-merged', 'pull', number)
    if (cached) return
    const config = this.settings().guard
    const existing = this.corpus.getDeveloperProfile(source, repo, login)
    const preserveRosterMaintainer = config.trustRoster !== 'none' && existing?.trustTier === 'maintainer'
    const resolvedRole = this.policyEngine?.resolveActorRole({ login, isHuman: true }, repo)
    const engineMaintainer = Boolean(resolvedRole?.isMaintainer || resolvedRole?.isCommitter)
    recordDeveloperSignal(this.corpus, {
      source,
      repo,
      login,
      isMaintainerOrAllowed: resolvedRole ? engineMaintainer : Boolean(allowedSender(this.settings(), { source, id: login })) || preserveRosterMaintainer,
      trustedLogins: config.trustedLogins,
    }, { prsMerged: 1 })
    this.corpus.setPluginCache(source, repo, 'profile-merged', 'pull', number, 'merged', { merged: true })
  }

  /**
   * 1. Pre-intake developer profile + rate-limit + anti-spam/prompt-injection guard.
   * Uses persistent `plugin_cache` keyed by content fingerprint so repeated poll cycles or dual check/triage entrypoints
   * never double-count developer profiles or events for unchanged items.
   */
  /** Resolves effective Intake Guard settings with Policy Engine L-Sys > L-Org > L-Repo clamping applied. */
  private effectiveGuardConfig(repoKey: string) {
    const base = this.settings().guard
    const engineGuard = this.policyEngine?.serviceRules(repoKey).ingress.guard
    if (!engineGuard) return base
    return {
      ...base,
      enabled: engineGuard.enabled,
      trustRoster: engineGuard.trustRoster,
      burstLimitPerTenMin: engineGuard.burstLimitPer10m,
      maxBurstLimitPerTenMin: this.policyEngine?.burstCeiling?.(),
      quarantineLabel: engineGuard.quarantineLabel,
      trustedLogins: [...engineGuard.trustedAuthors],
      blockedLogins: [...engineGuard.blockedAuthors],
      blockEmptyBody: engineGuard.blockEmptyBody,
      minBodyLength: engineGuard.minBodyLength,
      ...this.policyEngine?.configuredGuardLimits?.(repoKey),
    }
  }

  async guardItem(number: number, pull: boolean, source: ForgeSource = 'github', preloaded?: ForgeItem): Promise<GuardDecision> {
    const forge = scenarioForge(this.forges.get(source), 'intake_coarse_screening')
    if (!forge) return { outcome: 'allow', blocked: false, quarantine: false, reason: 'no-forge' }
    const config = this.effectiveGuardConfig(forge.repository)
    if (!config.enabled) return { outcome: 'allow', blocked: false, quarantine: false, reason: 'disabled' }
    try {
      const item = preloaded ?? await forge.load(number, pull, this.signal)
      if (item.state !== 'open') return { outcome: 'allow', blocked: false, quarantine: false, reason: 'not-open' }
      if (config.blockedLogins?.some(id => sameName(id, item.user.login))) {
        return { outcome: 'spam', blocked: true, quarantine: true, reason: '账号受入口策略限制' }
      }
      const labels = (item.labels ?? []).map(l => l.name.toLowerCase())
      const kind = pull ? 'pull' : 'issue'
      const fingerprint = JSON.stringify([item.user.login, item.title, item.body, item.head?.sha, config, this.policyEngine?.getFeatureFlags().externalProfilePlugins])
      const cached = this.corpus.getPluginCache<GuardDecision>(forge.source, forge.repository, 'intake-guard', kind, number)
      if (labels.includes('guard-override')) {
        const allow: GuardDecision = { outcome: 'allow', blocked: false, quarantine: false, reason: 'guard-override' }
        if (cached?.result.blocked) {
          if (cached.result.outcome === 'rate_limited') {
            this.corpus.patchItemMeta(forge.source, forge.repository, pull, number, {
              state: 'open', replaceLabels: item.labels.map(l => l.name),
            })
          }
          this.corpus.setPluginCache(forge.source, forge.repository, 'intake-guard', kind, number, fingerprint, allow)
          await this.updateExisting(
            forge, number, pull, GUARD_MARKER,
            formatGovernanceReport({
              heading: '准入安全风控：已放行',
              checkName: '准入安全风控（intake-guard）',
              result: '已放行（维护者豁免）',
              summary: '维护者已添加 `guard-override` 标签放行，本单已重新进入自动化处理队列。',
              nextStep: '系统将自动继续执行后续查重、规范检查与治理流程。',
              marker: GUARD_MARKER,
            }),
          )
        }
        return allow
      }
      if (cached && cached.fingerprint === fingerprint) {
        if (!cached.result.blocked) return cached.result
        // Re-check whether the author is now recognized as a maintainer/trusted login (e.g. after Source roster or trustRoster config changed).
        if (!await this.isTrustedMaintainer(forge, item.user.login)) return cached.result
        const allow: GuardDecision = { outcome: 'allow', blocked: false, quarantine: false, reason: 'maintainer-roster' }
        touchDeveloperProfile(this.corpus, {
          source: forge.source,
          repo: forge.repository,
          login: item.user.login,
          isMaintainerOrAllowed: true,
          trustedLogins: config.trustedLogins,
        }, pull, Date.now(), false)
        this.corpus.setPluginCache(forge.source, forge.repository, 'intake-guard', kind, number, fingerprint, allow)
        if (cached.result.quarantine || (item.labels ?? []).some(l => sameName(l.name, config.quarantineLabel))) {
          await forge.setLabels(number, '', config.quarantineLabel, this.signal, pull).catch(() => {})
        }
        await this.updateExisting(
          forge, number, pull, GUARD_MARKER,
          formatGovernanceReport({
            heading: '准入安全风控：已放行',
            checkName: '准入安全风控（intake-guard）',
            result: '已放行（维护者身份复检通过）',
            summary: '当前提交者已命中最新维护者/可信名单，本单已自动放行进入后续治理流程。',
            nextStep: '系统将自动继续执行后续查重、规范检查与治理流程。',
            marker: GUARD_MARKER,
          }),
        )
        return allow
      }

      const login = item.user.login
      const gcConfig = this.settings().sources.gitcode
      // Historical Twin Mirror warm-up background seeds carry `twin-provenance:v1`; never rate-limit
      // replayed background seeds when a stage is re-warmed within 10 minutes.
      if (source === 'gitcode' && gcConfig?.enabled && gcConfig.config.twinMode === true
        && !pull && /<!--\s*twin-provenance:v1\b/i.test(item.body ?? '')) {
        const allow: GuardDecision = { outcome: 'allow', blocked: false, quarantine: false, reason: 'twin-mirror-seed' }
        this.corpus.setPluginCache(forge.source, forge.repository, 'intake-guard', kind, number, fingerprint, allow)
        return allow
      }
      const resolvedActor = this.policyEngine?.resolveActorRole({ login, isHuman: true }, forge.repository)
      const listedAllowed = resolvedActor ? resolvedActor.isMaintainer || resolvedActor.isCommitter
        : Boolean(allowedSender(this.settings(), { source: forge.source, id: login }))
      const inTrusted = config.trustedLogins.some(t => sameName(t, login))
      const inRoster = listedAllowed || inTrusted ? false : await this.isRosterMaintainer(forge, login)
      const profileCtx: ProfileContext = {
        source: forge.source,
        repo: forge.repository,
        login,
        isMaintainerOrAllowed: listedAllowed || inRoster,
        trustedLogins: config.trustedLogins,
      }
      const isEdit = Boolean(cached)
      const compiledPolicy = this.policyEngine?.getCompiled(forge.repository)
      const guardEgressMode = compiledPolicy?.egress?.scenarios?.intake_coarse_screening
      const willAutoCloseRateLimited = guardEgressMode === 'auto' && config.autoCloseOnRateLimit !== false
      const plugin = this.ctx.get('superagentGuard') as IntakeGuard | undefined
      let decision = plugin
        ? plugin.check(
            this.corpus,
            profileCtx,
            { title: item.title, body: item.body ?? '', pull, isEdit, autoCloseOnRateLimit: willAutoCloseRateLimited },
            config,
          ).decision
        : (() => {
          const profile = touchDeveloperProfile(this.corpus, profileCtx, pull, Date.now(), !isEdit, !isEdit)
          const res = evaluateGuard({
            title: item.title,
            body: item.body ?? '',
            pull,
            isEdit,
            autoCloseOnRateLimit: willAutoCloseRateLimited,
            profile,
            settings: config,
          })
          if (res.outcome === 'spam') recordDeveloperSignal(this.corpus, profileCtx, { spamHits: 1 })
          if (res.outcome === 'prompt_injection') recordDeveloperSignal(this.corpus, profileCtx, { injectionHits: 1 })
          return res
        })()

      if (!decision.blocked && !profileCtx.isMaintainerOrAllowed && !inTrusted
        && (config.duplicateWindowMinutes || config.maxPendingNonMaintainer)) {
        const since = new Date(Date.now() - (config.duplicateWindowMinutes ?? 0) * 60_000).toISOString()
        const history = this.corpus.intakeHistory(source, forge.repository, login, kind, number, since)
        const norm = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase()
        const title = norm(item.title)
        const body = norm(item.body ?? '')
        const duplicate = config.duplicateWindowMinutes && history.some(other => other.updated_at && other.updated_at >= since
          && ((title && norm(other.title) === title) || (body && norm(other.body) === body)))
        if (duplicate) {
          decision = { outcome: 'spam', blocked: true, quarantine: true, reason: '同一作者在限制窗口内提交了重复标题或正文' }
        } else if (config.maxPendingNonMaintainer && history.filter(other => other.state === 'open').length >= config.maxPendingNonMaintainer) {
          const reason = '同一作者的未处理条目已达上限 ' + config.maxPendingNonMaintainer
          decision = { outcome: 'rate_limited', blocked: true, quarantine: false, reason, comment: formatRateLimitComment(willAutoCloseRateLimited, reason) }
        }
        this.corpus.upsert(source, forge.repository, [{
          ...this.corpus.getItem(source, forge.repository, pull, number),
          number, pull, title: item.title, body: item.body ?? '', state: 'open', author: login,
          labels: item.labels.map(label => label.name), updatedAt: item.updatedAt ?? new Date().toISOString(),
        }])
      }

      // A verified Twin rehearsal can add a rate limit only. Never change trust, bypass an
      // existing denial, or attach a demo count to a different item or to an edit.
      const gc = this.settings().sources.gitcode
      if (this.readTwinFunnel && !decision.blocked && !pull && !isEdit && !profileCtx.isMaintainerOrAllowed
        && !inTrusted && source === 'gitcode' && gc?.enabled && gc.config.twinMode === true
        && gc.config.repository === forge.repository) {
        let receipt: unknown
        try { receipt = this.readTwinFunnel() } catch { /* No receipt, ordinary guard still applies. */ }
        if (matchesTwinFunnel(receipt, forge.repository, login, number) && config.burstLimitPerTenMin < 5) {
          const reason = '演练单在 10 分钟内提交 5 条，超过当前演练频控上限 ' + config.burstLimitPerTenMin + ' 条。'
          decision = {
            outcome: 'rate_limited', blocked: true, quarantine: false, reason,
            comment: formatRateLimitComment(willAutoCloseRateLimited, reason),
          }
        }
      }

      // First-round profile plugins are shadow-only. A comparison must never quarantine a contributor.
      if (!profileCtx.isMaintainerOrAllowed && !inTrusted && this.policyEngine?.getFeatureFlags().externalProfilePlugins) {
        const extTrust = await this.policyEngine.evaluateExternalContributorTrust({
          platform: forge.source,
          number,
          repository: forge.repository,
          itemType: pull ? 'pr' : 'issue',
          authorLogin: login,
          title: item.title,
          body: item.body ?? '',
        }).catch(() => undefined)
        if (extTrust) recordProfileShadow(this.policyEngine, forge, item, pull, {
          plugin: 'trust-gate',
          agrees: (extTrust.decision === 'intercept') === decision.blocked,
          evaluationSha256: extTrust.evaluationSha256,
        })
      }

      // Reserve the blocked decision before I/O, but do not cache an unconfirmed closure.
      const autoCloseComment = decision.outcome === 'rate_limited' && willAutoCloseRateLimited ? decision.comment : undefined
      if (autoCloseComment) decision = { ...decision, comment: formatRateLimitComment(false) }
      this.corpus.setPluginCache(forge.source, forge.repository, 'intake-guard', kind, number, fingerprint, decision)
      this.corpus.recordEvent({
        source: forge.source,
        repo: forge.repository,
        plugin: 'intake-guard',
        kind,
        number,
        outcome: decision.outcome,
        blocked: decision.blocked,
        savedWork: decision.blocked,
        detail: decision.reason,
      })

      if (decision.blocked) {
        this.policyEngine?.recordIngressDecision({
          trigger: pull ? 'pr.opened' : 'issue.opened',
          targetSource: forge.source, targetRepo: forge.repository, targetKind: pull ? 'pr' : 'issue', targetNumber: number,
          actorLogin: login,
          blocked: true,
          quarantine: decision.quarantine,
          reasonCode: `GUARD_${decision.outcome.toUpperCase()}`,
          summary: `入口风控拦截 ${forge.source} #${number}（${decision.outcome}）：${decision.reason}`,
          repoKey: forge.repository,
        })
        if (decision.quarantine) {
          await forge.setLabels(number, config.quarantineLabel, '', this.signal, pull).catch(() => {})
        }
        if (decision.comment) {
          const comments = await forge.comments(number, pull, this.signal).catch(() => [] as ForgeComment[])
          await this.publishOnce(forge, number, pull, comments, GUARD_MARKER, decision.comment)
            .catch(() => this.log(`intake-guard ${source} #${number} feedback failed`))
        }
        if (autoCloseComment && this.policyEngine && compiledPolicy && item.number === number) {
          const actor = this.policyEngine.resolveAutomatedPolicyActor(forge.repository, forge.login)
          const closed = await this.closeRateLimited(forge, item, pull, actor, this.policyEngine).catch(() => false)
          if (closed) {
            // Gate ③ only creates comments on open threads. Update our own original receipt after readback.
            const pending = decision.comment
            decision = { ...decision, comment: autoCloseComment }
            this.corpus.setPluginCache(forge.source, forge.repository, 'intake-guard', kind, number, fingerprint, decision)
            this.corpus.patchItemMeta(forge.source, forge.repository, pull, number, {
              state: 'closed', addLabels: ['rate-limited'],
            })
            const comments = await forge.comments(number, pull, this.signal).catch(() => [] as ForgeComment[])
            const own = comments.findLast(c => c.actor === forge.login && !c.replyTo
              && c.text.replace(/\r\n/g, '\n').trim() === pending?.trim())
            if (own) {
              await forge.updateComment(own.rawId ?? own.id, autoCloseComment, pull, this.signal, number)
                .catch(() => this.log(`intake-guard ${source} #${number} closure feedback failed`))
            }
          } else {
            this.log(`intake-guard auto-close ${source} #${number} not confirmed`)
          }
        }
        this.notifyMain({
          source: forge.source, plugin: 'intake-guard', place: kind, number,
          outcome: decision.outcome, blocked: true, detail: decision.reason,
        })
      } else if (cached?.result.blocked) {
        await this.updateExisting(
          forge, number, pull, GUARD_MARKER,
          formatGovernanceReport({
            heading: '准入安全风控：已放行',
            checkName: '准入安全风控（intake-guard）',
            result: '已放行（复检通过）',
            summary: '本单已通过放行复检，重新进入自动化处理队列。',
            nextStep: '系统将自动继续执行后续查重、规范检查与治理流程。',
            marker: GUARD_MARKER,
          }),
        )
      }
      return decision
    } catch (error) {
      this.log(`intake-guard ${source} #${number} failed: ${error instanceof Error ? error.message : String(error)}`)
      return { outcome: 'allow', blocked: false, quarantine: false, reason: 'error-fail-open' }
    }
  }

  /** Gate ③ can defer a write without throwing. Require the label and final state on the same live item. */
  private async closeRateLimited(
    forge: Forge, item: ForgeItem, pull: boolean, actor: string, policy: PolicyEngineBridge,
  ): Promise<boolean> {
    const { number } = item
    const matches = (current: ForgeItem) => current.number === number && current.user.login === item.user.login
      && current.title === item.title && current.body === item.body && !current.merged
      && current.labels.some(l => sameName(l.name, 'rate-limited'))
      && !current.labels.some(l => sameName(l.name, 'guard-override'))
    await forge.setLabels(number, 'rate-limited', '', this.signal, pull)
    const labeled = await forge.load(number, pull, this.signal)
    if (!matches(labeled) || labeled.state !== 'open') return false
    await policy.withExplicitMandate(
      actor,
      { targetNumber: number, isPull: pull, repoKey: forge.repository, scenarioId: 'intake_coarse_screening' },
      () => pull ? forge.closePull(number, this.signal) : forge.closeIssue(number, 'not_planned', this.signal),
    )
    const closed = await forge.load(number, pull, this.signal)
    const ok = matches(closed) && closed.state === 'closed'
    if (ok) {
      this.corpus.upsert(forge.source, forge.repository, [{
        number,
        pull,
        title: closed.title,
        body: closed.body ?? '',
        state: 'closed',
        author: closed.user.login,
        labels: closed.labels.map(l => l.name),
        updatedAt: new Date().toISOString(),
      }])
    }
    return ok
  }

  /**
   * 1b. Comment / `@mention` security & rate-limit guard so attackers cannot bypass `intake-guard` via follow-up comments.
   */
  async guardComment(input: {
    source: ForgeSource
    number: number
    pull: boolean
    login: string
    text: string
  }): Promise<GuardDecision> {
    const forge = scenarioForge(this.forges.get(input.source), 'intake_coarse_screening')
    if (!forge) return { outcome: 'allow', blocked: false, quarantine: false, reason: 'no-forge' }
    const config = this.effectiveGuardConfig(forge.repository)
    if (!config.enabled) return { outcome: 'allow', blocked: false, quarantine: false, reason: 'disabled' }
    try {
      if (config.blockedLogins?.some(id => sameName(id, input.login))) {
        return { outcome: 'spam', blocked: true, quarantine: true, reason: '账号受入口策略限制' }
      }
      const resolvedCommentActor = this.policyEngine?.resolveActorRole({ login: input.login, isHuman: true }, forge.repository)
      const listedAllowed = resolvedCommentActor ? resolvedCommentActor.isMaintainer || resolvedCommentActor.isCommitter
        : Boolean(allowedSender(this.settings(), { source: forge.source, id: input.login }))
      const inTrusted = config.trustedLogins.some(t => sameName(t, input.login))
      const inRoster = listedAllowed || inTrusted ? false : await this.isRosterMaintainer(forge, input.login)
      const isMaintainer = listedAllowed || inTrusted || inRoster
      // Block non-maintainer @mentions on Issues or PRs still quarantined by intake-guard so malicious bodies cannot be smuggled into LLM context.
      if (!isMaintainer) {
        const parent = await forge.load(input.number, input.pull, this.signal).catch(() => undefined)
        const parentLabels = (parent?.labels ?? []).map(l => l.name.toLowerCase())
        if (parentLabels.includes(config.quarantineLabel.toLowerCase()) && !parentLabels.includes('guard-override')) {
          const reason = `当前条目处于 \`${config.quarantineLabel}\` 隔离状态，需由维护者人工核验放行后再 @ 智能体。`
          this.policyEngine?.recordIngressDecision({
            trigger: 'command.mention',
            targetSource: forge.source, targetRepo: forge.repository, targetKind: input.pull ? 'pr' : 'issue', targetNumber: input.number,
            actorLogin: input.login,
            blocked: true,
            quarantine: true,
            reasonCode: 'GUARD_QUARANTINED_MENTION',
            summary: `隔离区静默拦截 ${forge.source} #${input.number} 非维护者 @ 指令`,
            repoKey: forge.repository,
          })
          return {
            outcome: 'prompt_injection',
            blocked: true,
            quarantine: true,
            reason,
          }
        }
      }
      const profileCtx: ProfileContext = {
        source: forge.source,
        repo: forge.repository,
        login: input.login,
        isMaintainerOrAllowed: listedAllowed || inRoster,
        trustedLogins: config.trustedLogins,
      }
      // Refresh sliding-window rate-limit counters without inflating `issuesOpened`/`prsOpened`.
      const profile = touchDeveloperProfile(this.corpus, profileCtx, input.pull, Date.now(), false)
      const decision = evaluateGuard({
        title: '',
        body: input.text,
        pull: input.pull,
        isComment: true,
        profile,
        settings: config,
      })
      if (decision.outcome === 'spam') recordDeveloperSignal(this.corpus, profileCtx, { spamHits: 1 })
      if (decision.outcome === 'prompt_injection') recordDeveloperSignal(this.corpus, profileCtx, { injectionHits: 1 })
      if (decision.blocked) {
        this.policyEngine?.recordIngressDecision({
          trigger: 'command.mention',
          targetSource: forge.source, targetRepo: forge.repository, targetKind: input.pull ? 'pr' : 'issue', targetNumber: input.number,
          actorLogin: input.login,
          blocked: true,
          quarantine: decision.quarantine,
          reasonCode: `GUARD_COMMENT_${decision.outcome.toUpperCase()}`,
          summary: `入口风控拦截评论 ${forge.source} #${input.number}（${decision.outcome}）：${decision.reason}`,
          repoKey: forge.repository,
        })
        this.corpus.recordEvent({
          source: forge.source,
          repo: forge.repository,
          plugin: 'intake-guard',
          kind: input.pull ? 'pull' : 'issue',
          number: input.number,
          outcome: decision.outcome,
          blocked: true,
          savedWork: true,
          detail: `mention:${decision.reason}`,
        })
        if (decision.comment) {
          const comments = await forge.comments(input.number, input.pull, this.signal).catch(() => [] as ForgeComment[])
          await this.publishOnce(forge, input.number, input.pull, comments, GUARD_MARKER, decision.comment)
        }
        this.notifyMain({
          source: forge.source, plugin: 'intake-guard', place: input.pull ? 'pull' : 'issue', number: input.number,
          outcome: `mention:${decision.outcome}`, blocked: true, detail: decision.reason,
        })
      }
      return decision
    } catch (error) {
      this.log(`intake-guard mention ${input.source} #${input.number} failed: ${error instanceof Error ? error.message : String(error)}`)
      return { outcome: 'allow', blocked: false, quarantine: false, reason: 'error-fail-open' }
    }
  }

  /**
   * 2. Knowledge-base & resolved-history automatic first response.
   * Runs ONLY after `issue-check` passes (when enabled) so non-compliant issues must be revised before entering community response.
   */
  async autoRespondIssue(number: number, source: ForgeSource = 'github', preloaded?: ForgeItem): Promise<{
    readonly skipTriage: boolean
    readonly verifiedValid: boolean
    readonly suspectFiles?: readonly string[]
    readonly verificationSummary?: string
  }> {
    const s = this.settings()
    if (!s.autoResponder.enabled && !s.autoResponder.verifyValidity) return { skipTriage: false, verifiedValid: false }
    const forge = scenarioForge(this.forges.get(source), 'issue_auto_response')
    if (!forge) return { skipTriage: false, verifiedValid: false }
    try {
      const item = preloaded ?? await forge.load(number, false, this.signal)
      if (item.state !== 'open') return { skipTriage: false, verifiedValid: false }
      const labels = (item.labels ?? []).map(l => l.name)
      if (s.issueCheck.enabled && labels.some(l => l.toLowerCase() === s.issueCheck.failedLabel.toLowerCase())) {
        return { skipTriage: true, verifiedValid: false }
      }
      const corpusItem: CorpusItem = {
        number, pull: false, title: item.title, body: item.body ?? '', state: 'open', author: item.user.login, labels,
      }
      const verification = s.autoResponder.verifyValidity
        ? await this.runIssueVerification(forge, corpusItem, !s.autoResponder.enabled)
        : null
      if (s.autoResponder.enabled) {
        await this.runAutoResponder(forge, corpusItem, verification)
      }
      const hasPendingAutoRespDraft = Boolean(this.policyEngine?.listDrafts('pending', 200).some(d =>
        d.repoKey === forge.repository
        && d.scenarioId === 'issue_auto_response'
        && d.payload?.op !== 'startAssistedFix'
        && !Boolean(d.payload?.isPull ?? d.payload?.pull)
        && Number(d.payload?.targetNumber ?? d.payload?.number) === number,
      ))
      const verifiedValid = Boolean(!s.autoResponder.verifyValidity || verification?.verdict === 'valid')
      // Complete issue validity verification BEFORE entering triage/assignment:
      // when `verifyValidity` is enabled, any non-`valid` verdict (e.g. needs_more_info / invalid /
      // out_of_scope / already_fixed / expected_behavior), missing verdict, or held review draft blocks triage.
      const skipTriage = Boolean(
        hasPendingAutoRespDraft
        || (s.autoResponder.verifyValidity && verification?.verdict !== 'valid')
        || (verification?.verdict !== 'valid' && labels.some(l => l.toLowerCase() === 'invalid')),
      )
      return {
        skipTriage,
        verifiedValid,
        ...(verification?.suspectFiles?.length ? { suspectFiles: verification.suspectFiles } : {}),
        ...(verification?.summary ? { verificationSummary: verification.summary } : {}),
      }
    } catch (error) {
      this.log(`autoRespondIssue ${source} #${number} failed: ${error instanceof Error ? error.message : String(error)}`)
      return { skipTriage: s.autoResponder.verifyValidity, verifiedValid: false }
    }
  }

  /**
   * 3. Structured triage labeling & bug root-cause hints (runs after issue-check passes so draft/failed issues aren't mislabeled).
   */
  async labelIssue(number: number, source: ForgeSource = 'github', preloaded?: ForgeItem): Promise<void> {
    const s = this.settings()
    if (!s.triageLabel.enabled) return
    const forge = scenarioForge(this.forges.get(source), 'reviewer_recommendation')
    if (!forge) return
    try {
      const item = preloaded ?? await forge.load(number, false, this.signal)
      if (item.state !== 'open') return
      const labels = (item.labels ?? []).map(l => l.name)
      if (s.issueCheck.enabled && labels.some(l => l.toLowerCase() === s.issueCheck.failedLabel.toLowerCase())) return
      const corpusItem: CorpusItem = {
        number, pull: false, title: item.title, body: item.body ?? '', state: 'open', author: item.user.login, labels,
      }
      await this.runTriageLabel(forge, corpusItem)
    } catch (error) {
      this.log(`labelIssue ${source} #${number} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Convenience helper running both auto-responder and triage labeling (kept for backwards compatibility & tests). */
  async enrichIssue(number: number, source: ForgeSource = 'github', preloaded?: ForgeItem): Promise<void> {
    await this.autoRespondIssue(number, source, preloaded)
    await this.labelIssue(number, source, preloaded)
  }

  private async loadDocSnippets(forge: Forge): Promise<{ path: string; excerpt: string }[]> {
    const config = this.settings().autoResponder
    if (!config.scanDocs) return []
    const docKey = `${forge.source}:${forge.repository}`
    const hit = this.docCache.get(docKey)
    if (hit && Date.now() - hit.at < 300_000) return hit.snippets
    const docSnippets: { path: string; excerpt: string }[] = []
    for (const docPath of ['README.md', 'SETUP.md', 'FAQ.md']) {
      const text = await forge.readFile(docPath, undefined, this.signal).catch(() => undefined)
      if (text) docSnippets.push({ path: docPath, excerpt: text.slice(0, 1500) })
    }
    this.docCache.set(docKey, { snippets: docSnippets, at: Date.now() })
    return docSnippets
  }

  private async runIssueVerification(forge: Forge, current: CorpusItem, publishStandalone: boolean): Promise<IssueVerificationDraft | null> {
    const config = this.settings().autoResponder
    const sandboxEnabled = config.sandboxVerify && this.policyEngine?.getFeatureFlags().sandboxReproExecution === true
    let sandbox: SandboxVerificationOutcome | undefined
    const nonDefect = current.labels.some(label => /^(?:kind[/: -])?(?:question|docs?|feature|enhancement|duplicate|invalid)$/i.test(label))
    const defect = current.labels.some(label => /(?:^|[/: -])(?:bug|defect|regression|crash|缺陷)$/i.test(label))
      || /(?:\b(?:bug|defect|regression|crash|error|exception|traceback|failed|failure)\b|报错|缺陷|异常|失败|崩溃)/i.test(`${current.title}\n${current.body}`)
    let copy: ReturnType<typeof issueSandboxCopy>
    let isolation: string | undefined
    const run = sandboxEnabled && this.policyEngine && !nonDefect && defect && config.sandboxCommand.trim()
    if (run) {
      try { copy = issueSandboxCopy(forge.source, forge.repository, current.number) }
      catch { sandbox = { status: 'error' } }
    }
    const inputSha256 = copy?.sha256
    const verifyLabels = current.labels
      .map(l => l.trim().toLowerCase())
      .filter(l => l && !/^(?:(?:kind|area|priority|sig|triage)\/|good-first-issue$|issue-check-(?:passed|failed)$|pr-check-(?:passed|failed)$|needs-more-info$|needs-confirm(?:ation)?$|confirmed$|question$|needs-human-review$|guard-override$|dedup-override$|duplicate$|stale$|verified$|already-fixed$|out-of-scope$|invalid$)/i.test(l))
      .sort()
    const fingerprint = createHash('sha256').update(JSON.stringify([current.title, current.body, verifyLabels, config.sourceAttribution,
      sandboxEnabled, config.sandboxCommand, config.sandboxTimeoutSeconds, inputSha256])).digest('hex')
    try {
      const cached = this.corpus.getPluginCache<{ done: boolean; draft?: IssueVerificationDraft }>(forge.source, forge.repository, 'issue-verify', 'issue', current.number)
      if (cached && cached.fingerprint === fingerprint) return cached.result.draft ?? null
      if (run && this.policyEngine && copy) {
        const result = await runIsolatedSandbox({
          policy: this.policyEngine, workspaceRoot: copy.root, mode: 'read-only', signal: this.signal,
          issueNumber: current.number, timeoutMs: config.sandboxTimeoutSeconds * 1000, argv: ['/bin/sh', '-c', run],
        })
        isolation = result.isolation
        // Raw fixture output never enters model prompts, public comments or evidence.
        sandbox = result.status === 'completed'
          ? { status: result.exitCode === 0 ? 'not_reproduced' : 'reproduced', exitCode: result.exitCode }
          : { status: result.status === 'skipped' ? 'skipped' : 'error' }
      } else if (run && !sandbox) sandbox = { status: 'skipped' }
    } finally { copy?.dispose() }

    // Record the runner's observed result independently of any model opinion or availability.
    if (this.policyEngine?.getFeatureFlags().sandboxReproExecution
      && (sandbox?.status === 'reproduced' || sandbox?.status === 'not_reproduced')) {
      const { status, exitCode } = sandbox
      await this.policyEngine.slotAdapters.runSandboxReproduction({
        repoKey: forge.repository,
        issueNumber: current.number,
        runner: async () => ({
          reproduced: status === 'reproduced',
          summary: `Sandbox: ${status} (exit ${exitCode})`,
          isGoodFirstIssue: isNonUrgentGoodFirstIssue(current.labels),
          envSnapshot: {
            source: forge.source, exitCode, enforcement: 'full', isolation, inputSha256,
            commandSha256: createHash('sha256').update(config.sandboxCommand).digest('hex'),
          },
        }),
      }).catch(() => this.log(`issue-verify ${forge.source} #${current.number}: sandbox evidence unavailable`))
    }

    await this.ensureCorpusFresh?.(forge.source).catch(() => {})
    const sig = extractSignals(current.title, current.body)
    const resolved = this.corpus.searchResolved(forge.source, forge.repository, current, config.maxRefs)
    const docSnippets = await this.loadDocSnippets(forge)
    const recentMerged = sig.paths.length
      ? this.corpus.recentMergedByPaths(forge.source, forge.repository, sig.paths, 4)
      : []

    const sourceSnippets: { path: string; excerpt: string }[] = []
    if (config.sourceAttribution && sig.paths.length > 0) {
      for (const relPath of sig.paths.slice(0, 4)) {
        const content = await forge.readFile(relPath, undefined, this.signal).catch(() => undefined)
        if (content) sourceSnippets.push({ path: relPath, excerpt: content.slice(0, 2500) })
      }
    }

    const model = await resolveAnalysisModel(this.ctx, config.model, this.settings, this.log)
    if (!model) {
      this.log(`issue-verify ${forge.source} #${current.number}: no analysis model available`)
      return null
    }
    const prompt = issueVerificationPrompt({ current, docSnippets, sourceSnippets, recentMerged, resolved, sandbox })
    const raw = await completeAnalysis(
      this.ctx,
      model,
      '你是开源社区资深维护者，严格基于给定的知识库文档、源码片段、历史 PR 和沙箱输出进行 Issue 有效性验证与归因，只输出 JSON，绝不编造文件或 PR。',
      prompt,
      2400,
      this.signal,
    )
    const allowedPrs = [...recentMerged.map(p => p.number), ...resolved.filter(c => c.item.pull).map(c => c.item.number)]
    const draft = parseIssueVerification(raw, allowedPrs, sandbox)
    if (!draft) {
      this.log(`issue-verify ${forge.source} #${current.number}: unparseable model response (${raw.length} chars); skipping cache so next run can retry`)
      return null
    }
    if (!run || isolation) {
      this.corpus.setPluginCache(forge.source, forge.repository, 'issue-verify', 'issue', current.number, fingerprint, { done: true, draft })
    }

    // Hypothesis != Decision guardrail: apply `needs-confirm` whenever verification requests more info, and other verdict labels on high confidence.
    // Always clear stale negative verdict labels (e.g. `needs-confirm` / `needs-confirmation`) once a re-verified Issue reaches `valid`.
    const currentLabelSet = new Set(current.labels.map(l => l.toLowerCase()))
    const allVerdictLabels = ['confirmed', 'verified', 'needs-confirm', 'needs-confirmation', 'already-fixed', 'out-of-scope', 'invalid', 'question', 'needs-more-info']
    if (draft.confidence === 'high' || draft.verdict === 'needs_more_info') {
      const addLabel = verdictLabel(draft.verdict)
      const staleToRemove = allVerdictLabels
        .filter(l => l !== addLabel.toLowerCase() && currentLabelSet.has(l))
        .join(',')
      await forge.setLabels(current.number, addLabel, staleToRemove, this.signal).catch(() => {})
    } else if (draft.verdict === 'valid') {
      const staleNegative = ['needs-confirm', 'needs-confirmation', 'already-fixed', 'out-of-scope', 'invalid', 'question', 'needs-more-info']
        .filter(l => currentLabelSet.has(l))
        .join(',')
      if (staleNegative) {
        await forge.setLabels(current.number, '', staleNegative, this.signal).catch(() => {})
      }
    }
    if (publishStandalone) {
      const comments = await forge.comments(current.number, false, this.signal).catch(() => [] as ForgeComment[])
      await this.publishOnce(forge, current.number, false, comments, ISSUE_VERIFY_MARKER, formatIssueVerificationComment(draft, current))
      this.notifyMain({
        source: forge.source, plugin: 'issue-verify', place: 'issue', number: current.number,
        outcome: draft.verdict, blocked: false, detail: draft.summary,
      })
    }
    this.corpus.recordEvent({
      source: forge.source, repo: forge.repository, plugin: 'issue-verify', kind: 'issue',
      number: current.number, outcome: draft.verdict,
      blocked: draft.verdict === 'already_fixed' || draft.verdict === 'out_of_scope',
      savedWork: draft.verdict !== 'needs_more_info',
      detail: draft.summary,
    })
    return draft
  }

  private async runAutoResponder(forge: Forge, current: CorpusItem, verification?: IssueVerificationDraft | null): Promise<void> {
    const config = this.settings().autoResponder
    const meetsThreshold = (level: 'high' | 'medium' | 'low') =>
      ({ high: 1, medium: 0.5, low: 0 })[level] >= (config.confidenceThreshold ?? 0.5)
    if (verification && !meetsThreshold(verification.confidence)) verification = null
    const fingerprint = String(config.confidenceThreshold) + `${current.title}\n${current.body}\nverify=${verification?.verdict ?? 'off'}`
    const cached = this.corpus.getPluginCache<{ done: boolean }>(forge.source, forge.repository, 'auto-responder', 'issue', current.number)
    if (cached && cached.fingerprint === fingerprint) return
    if (this.policyEngine) {
      const dec = this.policyEngine.decide(
        { trigger: 'issue.opened', actorLogin: current.author || 'external', scenarioId: 'issue_auto_response' },
        { repoKey: forge.repository, targetSource: forge.source, targetRepo: forge.repository, targetKind: 'issue', targetNumber: current.number, targetLabel: `${forge.source} #${current.number}` },
      )
      if (!dec.allowed) {
        this.log(`auto-responder ${forge.source} #${current.number} skipped by policy decision (${dec.reasonCode})`)
        return
      }
    }

    await this.ensureCorpusFresh?.(forge.source).catch(() => {})
    const resolved = this.corpus.searchResolved(forge.source, forge.repository, current, config.maxRefs)
    const docSnippets = await this.loadDocSnippets(forge)

    let draft: ReturnType<typeof parseAutoResponse> = null
    if (resolved.length || docSnippets.length) {
      const model = await resolveAnalysisModel(this.ctx, config.model, this.settings, this.log)
      if (model) {
        const plugin = this.ctx.get('superagentAutoResponder') as AutoResponder | undefined
        const prompt = autoResponderPrompt(current, resolved, docSnippets, verification)
        const raw = plugin
          ? await plugin.synthesize(model, prompt, this.signal)
          : await completeAnalysis(
            this.ctx,
            model,
            '你是开源社区技术支持助手。严格基于给出的参考资料与验证结论输出 JSON，绝不编造命令、参数或链接。',
            prompt,
            2000,
            this.signal,
          )
        const parsed = parseAutoResponse(raw, resolved)
        if (parsed && parsed.answerable && meetsThreshold(parsed.confidence) && parsed.summary) {
          draft = parsed
        }
      } else {
        this.log(`auto-responder ${forge.source} #${current.number}: no analysis model available`)
      }
    }

    this.corpus.setPluginCache(forge.source, forge.repository, 'auto-responder', 'issue', current.number, fingerprint, { done: true })
    if (!draft && !verification) {
      this.corpus.recordEvent({
        source: forge.source, repo: forge.repository, plugin: 'auto-responder', kind: 'issue',
        number: current.number, outcome: 'skipped', blocked: false, savedWork: false,
      })
      return
    }
    const comments = await forge.comments(current.number, false, this.signal).catch(() => [] as ForgeComment[])
    const body = formatAutoResponseComment(draft, resolved, docSnippets.map(d => d.path), verification, current)
    await this.publishOnce(forge, current.number, false, comments, AUTO_RESPONDER_MARKER, body)
    this.corpus.recordEvent({
      source: forge.source, repo: forge.repository, plugin: 'auto-responder', kind: 'issue',
      number: current.number, outcome: draft ? 'answered' : 'verified_reply', blocked: false, savedWork: true,
      detail: draft?.summary ?? verification?.summary ?? '',
    })
    this.notifyMain({
      source: forge.source, plugin: 'auto-responder', place: 'issue', number: current.number,
      outcome: draft ? 'answered' : 'verified_reply', blocked: false,
      detail: draft?.summary ?? verification?.summary ?? '',
    })
  }

  private async runTriageLabel(forge: Forge, current: CorpusItem): Promise<void> {
    const fingerprint = JSON.stringify(this.settings().triageLabel) + `${current.title}\n${current.body}`
    const cached = this.corpus.getPluginCache<{ done: boolean }>(forge.source, forge.repository, 'issue-triage-label', 'issue', current.number)
    if (cached && cached.fingerprint === fingerprint) return
    if (this.policyEngine) {
      const dec = this.policyEngine.decide(
        { trigger: 'issue.opened', actorLogin: current.author || 'external', scenarioId: 'reviewer_recommendation' },
        { repoKey: forge.repository, targetSource: forge.source, targetRepo: forge.repository, targetKind: 'issue', targetNumber: current.number, targetLabel: `${forge.source} #${current.number}` },
      )
      if (!dec.allowed) {
        this.log(`issue-triage-label ${forge.source} #${current.number} skipped by policy decision (${dec.reasonCode})`)
        return
      }
    }

    const settings = this.settings()
    const config = settings.triageLabel
    const rosterFiles = resolveSourceRosterFiles(settings, forge.source)
    const rosterPaths = selectRosterPaths(settings.policy.workflow.roster, rosterFiles)
    const moduleSet = new Set<string>()
    for (const path of rosterPaths) {
      const text = await this.readRosterText(forge, path)
      if (!text) continue
      for (const mod of parseModules(text)) moduleSet.add(mod.name)
      for (const m of text.matchAll(/^##?\s+([A-Za-z0-9._/-]+)/gm)) {
        if (m[1] && m[1].toLowerCase() !== 'modules') moduleSet.add(m[1])
      }
    }
    const moduleNames = [...moduleSet].slice(0, 30)

    const plugin = this.ctx.get('superagentTriageLabel') as IssueTriageLabel | undefined
    const preliminary = plugin
      ? plugin.plan({ item: current, moduleNames, settings: config })
      : buildTriageLabelPlan({ item: current, moduleNames, settings: config })

    const recentMerged = preliminary.suspectPaths.length
      ? this.corpus.recentMergedByPaths(forge.source, forge.repository, preliminary.suspectPaths, 4)
      : []

    const plan = recentMerged.length
      ? (plugin
        ? plugin.plan({ item: current, moduleNames, recentMerged, settings: config })
        : buildTriageLabelPlan({ item: current, moduleNames, recentMerged, settings: config }))
      : preliminary

    // Suppress contradictory feature/priority/good-first-issue labels when issue-verify already concluded invalid/out-of-scope/already-fixed.
    const verifyDraft = this.settings().autoResponder.verifyValidity
      ? this.corpus.getPluginCache<{ done: boolean; draft?: IssueVerificationDraft }>(forge.source, forge.repository, 'issue-verify', 'issue', current.number)?.result?.draft
      : undefined
    const verified = Boolean(verifyDraft)
    const isVerifiedInvalid = Boolean(
      verifyDraft
      && verifyDraft.confidence === 'high'
      && (verifyDraft.verdict === 'out_of_scope' || verifyDraft.verdict === 'already_fixed' || verifyDraft.verdict === 'expected_behavior'),
    ) || current.labels.some(l => l.toLowerCase() === 'invalid')
    const labelsToApply = isVerifiedInvalid
      ? plan.labelsToAdd.filter(label => !/^(?:good-first-issue|priority\/|kind\/)/i.test(label))
      : plan.labelsToAdd

    if (labelsToApply.length > 0) {
      await forge.setLabels(current.number, labelsToApply.join(','), '', this.signal).catch(() => {})
    }
    if (plan.rootCauseComment && !verified) {
      const comments = await forge.comments(current.number, false, this.signal).catch(() => [] as ForgeComment[])
      await this.publishOnce(forge, current.number, false, comments, TRIAGE_CONTEXT_MARKER, plan.rootCauseComment)
    }
    this.corpus.setPluginCache(forge.source, forge.repository, 'issue-triage-label', 'issue', current.number, fingerprint, { done: true })
    this.corpus.recordEvent({
      source: forge.source, repo: forge.repository, plugin: 'issue-triage-label', kind: 'issue',
      number: current.number, outcome: isVerifiedInvalid ? 'skipped_invalid' : plan.kind, blocked: false, savedWork: labelsToApply.length > 0 || Boolean(plan.rootCauseComment && !verified),
      detail: labelsToApply.join(','),
    })
  }

  private async scheduleCi(forge: Forge, item: ForgeItem, paths: string[], fingerprint: string, refresh: boolean) {
    const policy = this.policyEngine
    if (!policy?.getFeatureFlags().externalCiNpuOrchestrator || this.signal.aborted || this.paused?.()) return
    const number = item.number
    try {
      const prior = this.corpus.getPluginCache<{ syncedAt: number; execution?: CiResult }>(
        forge.source, forge.repository, 'ci-orchestrator', 'pull', number,
      )
      if (!refresh && prior?.fingerprint === fingerprint && Date.now() - prior.result.syncedAt < 30_000) return
      const compiled = policy.getCompiled(forge.repository)
      const tier = this.corpus.getDeveloperProfile(forge.source, forge.repository, item.user.login)?.trustTier
      const plan = policy.slotAdapters.planExternalCiNpuOrchestration({
        repoKey: forge.repository, prNumber: number, targetBranch: item.baseRef || compiled.snapshot.targetBranch,
        headSha: item.head?.sha, changedPaths: paths, compiled,
        contributorTrustTier: tier === 'maintainer' || tier === 'trusted' ? 'high' : tier === 'restricted' ? 'restricted' : 'standard',
      })
      if (!plan.enabled) return
      let execution: CiResult = { status: 'not_required' }
      if (plan.requiredCiJobs.length || plan.requiredHardwareLabels.length) {
        const request = await buildCiPlan(forge, item, compiled, paths, this.signal).catch(() => undefined)
        if (this.signal.aborted || this.paused?.() || !policy.getFeatureFlags().externalCiNpuOrchestrator
          || policy.isTicketOrTargetTakenOver?.(undefined, number, true, forge.repository, forge.source)) return
        execution = request ? await policy.slotAdapters.trustedCi.sync(request, true, plan.queuePriority, this.signal)
          : { status: 'unavailable' }
      }
      this.corpus.setPluginCache(forge.source, forge.repository, 'ci-orchestrator', 'pull', number, fingerprint,
        { ...plan, execution, syncedAt: Date.now() })
      if (['unavailable', 'invalid', 'not_configured'].includes(execution.status)) {
        this.log(`ci-orchestrator ${forge.source} #${number}: ${execution.status}`)
      }
    } catch { this.log(`ci-orchestrator ${forge.source} #${number}: scheduling unavailable`) }
  }

  /**
   * 4. Pre-review PR specification gate & concurrent open-PR file conflict warning.
   * Uses persistent `plugin_cache` keyed by `(title, body, headSha, changedPaths)` so polling rounds never double-count unchanged PRs.
   */
  async checkPull(number: number, source: ForgeSource = 'github', preloaded?: ForgeItem, forceRecheck = false): Promise<PrCheckResult> {
    const config = this.settings().prCheck
    const forge = scenarioForge(this.forges.get(source), 'intake_coarse_screening')
    const unavailable = (): PrCheckResult => ({
      passed: false, blocked: true, failures: ['未能完成 PR 前置检查，等待重新检查'], warnings: [], conflicts: [],
    })
    if (!forge) return unavailable()
    const enabled = this.policyEngine ? this.policyEngine.businessRules(forge.repository).prCheck.enabled : config.enabled
    const externalCi = !!this.policyEngine?.getFeatureFlags().externalCiNpuOrchestrator
    if (!enabled && !externalCi) return { passed: true, blocked: false, failures: [], warnings: [], conflicts: [] }
    try {
      const item = preloaded ?? await forge.load(number, true, this.signal)
      if (item.state !== 'open') return unavailable()
      // Silently hold Draft PRs (no failure label/comment, but block premature triage & AI review until ready for review).
      if (item.draft) {
        return { passed: true, blocked: true, failures: [], warnings: [], conflicts: [] }
      }
      // Exempt PRs authored by the agent itself so automated worker PRs proceed directly to review.
      if (!enabled || (forge.login && item.user.login.toLowerCase() === forge.login.toLowerCase())) {
        if (externalCi) {
          const paths = await forge.changedPaths(number, this.signal).catch(() => [] as string[])
          const verification = this.policyEngine?.getCompiled(forge.repository).snapshot.domains.verification
          await this.scheduleCi(forge, item, paths, JSON.stringify([item.head?.sha, item.baseSha, item.mergeCommitSha, verification]), forceRecheck)
        }
        return { passed: true, blocked: false, failures: [], warnings: [], conflicts: [] }
      }
      // Platform totals cover truncated patches. Fall back to the visible diff when totals are unavailable.
      const diffLines = item.additions !== undefined && item.deletions !== undefined ? item.additions + item.deletions : undefined
      const pullFiles = (config.blockSecrets || (config.maxDiffLines && diffLines === undefined)) && typeof forge.pullFiles === 'function'
        ? await forge.pullFiles(number, this.signal).catch(() => undefined)
        : undefined
      const rawPaths = pullFiles?.length ? pullFiles.map(f => f.filename) : await forge.changedPaths(number, this.signal).catch(() => [])
      const paths = filterChangedPaths(rawPaths)
      const patches = pullFiles?.map(f => ({ path: f.filename, ...(f.patch ? { patch: f.patch } : {}) }))
      const flags = this.policyEngine?.getFeatureFlags()
      const verification = (flags?.retroactiveSpecRecheckDispatch || flags?.externalCiNpuOrchestrator) ? this.policyEngine?.getCompiled(forge.repository).snapshot.domains.verification : ''
      const fingerprint = JSON.stringify([item.title, item.body, item.head?.sha, item.baseRef, rawPaths, diffLines, config, verification, flags?.externalCiNpuOrchestrator])
      const cached = this.corpus.getPluginCache<PrCheckResult>(forge.source, forge.repository, 'pr-check', 'pull', number)
      const ciFingerprint = JSON.stringify([fingerprint, item.baseSha, item.mergeCommitSha])
      if (!forceRecheck && cached && cached.fingerprint === fingerprint) {
        if (externalCi && cached.result.passed && !cached.result.blocked) await this.scheduleCi(forge, item, rawPaths, ciFingerprint, false)
        return cached.result
      }

      if (config.conflictWarning) {
        await this.ensureCorpusFresh?.(forge.source).catch(() => {})
      }
      const conflicts = config.conflictWarning
        ? this.corpus.findConflictingPulls(forge.source, forge.repository, number, paths, 5)
        : []
      const profile = this.corpus.getDeveloperProfile(forge.source, forge.repository, item.user.login)

      const plugin = this.ctx.get('superagentPrCheck') as PrCheckService | undefined
      const checkInput = {
        number,
        title: item.title,
        body: item.body ?? '',
        changedPaths: paths,
        ...(diffLines !== undefined ? { diffLines } : {}),
        ...(patches?.length ? { patches } : {}),
        conflicts,
        settings: config,
        ...(profile ? { authorTrustTier: profile.trustTier, authorScore: profile.score } : {}),
      }
      const result = plugin ? plugin.check(checkInput) : evaluatePrCheck(checkInput)

      if (externalCi && result.passed && !result.blocked) await this.scheduleCi(forge, item, rawPaths, ciFingerprint, true)

      await forge.setLabels(
        number,
        result.passed ? config.passedLabel : config.failedLabel,
        result.passed ? config.failedLabel : config.passedLabel,
        this.signal,
        true,
      ).catch(() => {})

      if (result.comment) {
        const comments = await forge.comments(number, true, this.signal).catch(() => [] as ForgeComment[])
        await this.publishOnce(forge, number, true, comments, PR_CHECK_MARKER, result.comment)
      } else if (result.passed && cached && !cached.result.passed) {
        await this.updateExisting(
          forge, number, true, PR_CHECK_MARKER,
          formatGovernanceReport({
            heading: 'PR 前置规范检查：已通过',
            checkName: 'PR 前置规范检查（pr-check）',
            result: '通过',
            summary: `前置规范复检已通过，已自动切换为 \`${config.passedLabel}\` 标签。`,
            nextStep: '当前 PR 已解除暂缓，继续进入分诊与多专家代码评审流程。',
            marker: PR_CHECK_MARKER,
          }),
        )
      }
      if (!result.passed) {
        const privileged = await this.isTrustedMaintainer(forge, item.user.login)
        recordDeveloperSignal(this.corpus, {
          source: forge.source, repo: forge.repository, login: item.user.login,
          isMaintainerOrAllowed: privileged,
          trustedLogins: this.settings().guard.trustedLogins,
        }, { checkFailures: 1 })
      }
      this.corpus.setPluginCache(forge.source, forge.repository, 'pr-check', 'pull', number, fingerprint, result)
      this.corpus.recordEvent({
        source: forge.source, repo: forge.repository, plugin: 'pr-check', kind: 'pull',
        number, outcome: result.passed ? (result.conflicts.length ? 'passed_with_conflict' : 'passed') : 'failed',
        blocked: result.blocked, savedWork: result.blocked || result.conflicts.length > 0,
        detail: result.failures[0] ?? result.warnings[0] ?? '',
      })
      if (!result.passed || result.conflicts.length > 0) {
        this.notifyMain({
          source: forge.source, plugin: 'pr-check', place: 'pull', number,
          outcome: result.passed ? 'passed_with_conflict' : 'failed',
          blocked: result.blocked,
          detail: result.failures[0] ?? result.warnings[0] ?? '',
        })
      }
      return result
    } catch (error) {
      this.log(`pr-check ${source} #${number} unavailable, holding for retry`)
      return unavailable()
    }
  }

  /**
   * 5. CI failure automatic diagnosis, flaky auto-rerun, and worker self-healing wake-up.
   * Queries optional `ctx.gateRules` (`@local/gate-rules-db`, 440 rules across code/eng/env) when installed,
   * falling back seamlessly to built-in regex patterns. Persists rerun count & fingerprint in `plugin_cache`.
   */
  async diagnoseCi(number: number, summary: string, source: ForgeSource = 'github', isAgentPr = false, jobName?: string): Promise<void> {
    // Serialize concurrent webhook deliveries for the same PR before reading the persisted retry count.
    const key = `${source}:${number}`
    const previous = this.ciQueues.get(key) ?? Promise.resolve()
    const pending = previous.then(() => this.runCiDiagnosis(number, summary, source, isAgentPr, jobName))
    this.ciQueues.set(key, pending)
    try { await pending } finally {
      if (this.ciQueues.get(key) === pending) this.ciQueues.delete(key)
    }
  }

  private async runCiDiagnosis(number: number, summary: string, source: ForgeSource, isAgentPr: boolean, jobName?: string): Promise<void> {
    if (this.signal.aborted || this.paused?.()) return
    const config = this.settings().ciDoctor
    const enabled = this.policyEngine ? this.policyEngine.businessRules().ciDoctor.enabled : config.enabled
    if (!enabled || config.autoDiagnoseFailures === false || (jobName && config.ignoreJobs?.includes(jobName))) return
    const forge = scenarioForge(this.forges.get(source), 'pr_ci_diagnosis')
    if (!forge) return
    try {
      const pr = await forge.load(number, true, this.signal)
      if (pr.state !== 'open' || !pr.head?.sha) return
      const headSha = pr.head.sha
      // Enrich summary & jobName with real failing check annotations / Actions log excerpts when supported by the Forge.
      const fetchedLogs = forge.failedCheckLogs ? await forge.failedCheckLogs(number, this.signal).catch(() => undefined) : undefined
      const effectiveJobName = jobName || fetchedLogs?.jobName
      if (fetchedLogs?.jobName && config.ignoreJobs?.includes(fetchedLogs.jobName)) return
      const redacted = redactSandboxOutput(fetchedLogs?.detail ? `${summary.trim()}\n\n${fetchedLogs.detail}` : summary)
      const effectiveSummary = config.maxLogLines === undefined ? redacted
        : redacted.split(/\r?\n/).slice(0, config.maxLogLines).join('\n')
      const fingerprint = `${headSha}\n${effectiveJobName ?? ''}\n${effectiveSummary.trim()}`
      const cached = this.corpus.getPluginCache<{ headSha: string; reruns: number }>(forge.source, forge.repository, 'ci-doctor', 'pull', number)
      if (cached && cached.fingerprint === fingerprint) return
      if (this.policyEngine) {
        const dec = this.policyEngine.decide(
          { trigger: 'ci.failed', actorLogin: pr.user?.login || 'ci-runner', scenarioId: 'pr_ci_diagnosis' },
          { repoKey: forge.repository, targetSource: forge.source, targetRepo: forge.repository, targetKind: 'pr', targetNumber: number, targetLabel: `${forge.source} !${number}` },
        )
        if (!dec.allowed) {
          this.log(`ci-doctor ${source} #${number} skipped by policy decision (${dec.reasonCode})`)
          return
        }
      }
      const priorReruns = cached && cached.result.headSha === headSha ? cached.result.reruns : 0

      // Optional `@local/gate-rules-db` integration (fail-open if not installed or on transient error).
      // Prefer exact log/override matches (`via !== 'job'`) over weak job-name fallback hits (`via === 'job'`)
      // so a `code` job_pattern fallback never shadows an exact `env`/`eng` log match (e.g. disk full in a Build job).
      let gateHit: GateRuleHit | null = null
      try {
        const gateRules = this.ctx.get('gateRules') as GateRulesService | undefined
        if (gateRules && typeof gateRules.match === 'function') {
          const matches = gateRules.match(effectiveSummary, effectiveJobName ? { jobName: effectiveJobName } : undefined)
          gateHit = matches.find(m => m.via !== 'job') ?? matches[0] ?? null
        } else if (gateRules && typeof gateRules.findFirst === 'function') {
          gateHit = gateRules.findFirst(effectiveSummary, effectiveJobName ? { jobName: effectiveJobName } : undefined)
        }
      } catch (err) {
        this.log(`gate-rules-db lookup failed (falling back to built-in rules): ${err instanceof Error ? err.message : String(err)}`)
      }

      const plugin = this.ctx.get('superagentCiDoctor') as CiDoctorService | undefined
      let llmAdvice: string | undefined
      if (plugin) {
        const model = await resolveAnalysisModel(this.ctx, config.model, this.settings, this.log)
        if (model) {
          llmAdvice = await plugin.advise(model, effectiveSummary, this.signal).catch(() => undefined)
        }
      }
      const diagInput = {
        number,
        summary: effectiveSummary,
        priorReruns,
        isAgentPr: isAgentPr || pr.user.login.toLowerCase() === forge.login.toLowerCase(),
        settings: config,
        ...(llmAdvice ? { llmAdvice } : {}),
        ...(gateHit ? { gateHit } : {}),
      }
      const diagnosis = plugin ? plugin.diagnose(diagInput) : diagnoseCiFailure(diagInput)

      let nextReruns = priorReruns
      let boundedRerunAllowed = diagnosis.shouldRerun && diagnosis.kind === 'flaky_infra' && priorReruns < 2
      // Adapter #3 (`pr.ci-orchestrator`, gated by `COMMUNITY_ENABLE_EXTERNAL_CI_NPU`, default OFF)
      if (this.policyEngine?.getFeatureFlags().externalCiNpuOrchestrator) {
        try {
          const compiled = this.policyEngine.getCompiled(forge.repository)
          const changedPaths = typeof forge.changedPaths === 'function'
            ? await forge.changedPaths(number, this.signal).catch(() => [] as string[])
            : []
          const ciPlan = this.policyEngine.slotAdapters.planExternalCiNpuOrchestration({
            repoKey: forge.repository,
            prNumber: number,
            targetBranch: pr.baseRef || compiled.snapshot.targetBranch,
            headSha,
            changedPaths,
            compiled,
            failureCategory: diagnosis.kind,
            flakyRerunCount: priorReruns,
          })
          boundedRerunAllowed &&= ciPlan.enabled && ciPlan.allowBoundedFlakyRerun
        } catch { boundedRerunAllowed = false }
      }
      if (boundedRerunAllowed && forge.rerunFailedChecks) {
        const rerunFn = () => forge.rerunFailedChecks!(number, this.signal)
        const triggered = await (this.policyEngine
          ? this.policyEngine.withExplicitMandate(
              this.policyEngine.resolveAutomatedPolicyActor(forge.repository, forge.login),
              { repoKey: forge.repository, targetNumber: number, isPull: true, scenarioId: 'pr_ci_diagnosis' },
              rerunFn,
            )
          : rerunFn()).catch(() => false)
        if (triggered) nextReruns = priorReruns + 1
      }
      const extractedGateRuleId = (() => {
        if (diagnosis.gateHit) return `${diagnosis.gateHit.category}:${diagnosis.gateHit.subcategory}`
        const receiptJson = /<!--\s*twin-ci-receipt:v1\s+(\{[\s\S]*?\})\s*-->/.exec(effectiveSummary)
        if (receiptJson?.[1]) {
          try {
            const parsed = JSON.parse(receiptJson[1]) as { gateRuleId?: string }
            if (typeof parsed.gateRuleId === 'string' && parsed.gateRuleId.trim()) return parsed.gateRuleId.trim()
          } catch { /* ignore */ }
        }
        const tokenMatch = /\b((?:GATE|NPU-POOL|INFRA)-[A-Z0-9-]+)\b/.exec(effectiveSummary)
        return tokenMatch?.[1] || 'SA-CI-DOCTOR'
      })()
      this.corpus.setPluginCache(forge.source, forge.repository, 'ci-doctor', 'pull', number, fingerprint, {
        headSha,
        reruns: nextReruns,
        kind: diagnosis.kind,
        jobName: effectiveJobName ?? 'ci-gate',
        gateRuleId: extractedGateRuleId,
        summary: diagnosis.summary,
        errorSignals: diagnosis.errorSignals.slice(0, 8),
        suggestedFix: llmAdvice || diagnosis.gateHit?.description || diagnosis.summary,
        updatedAt: new Date().toISOString(),
      })
      if (diagnosis.kind === 'code_failure') {
        const comments = await forge.comments(number, true, this.signal).catch(() => [] as ForgeComment[])
        await this.publishOnce(forge, number, true, comments, CI_DOCTOR_MARKER, diagnosis.comment)
      }

      let wokeWorker = false
      if (diagnosis.kind === 'code_failure' && diagnosis.shouldWakeWorker) {
        const healPayload = {
          kind: 'ci_doctor_self_heal',
          source,
          number,
          headSha,
          summary: diagnosis.summary,
          errorSignals: diagnosis.errorSignals,
          ...(diagnosis.gateHit ? { gateHit: diagnosis.gateHit } : {}),
          note: 'CI failed on your pull request with a code or test error. Inspect the failure signals, push a fix commit, and do not post duplicate diagnosis comments.',
        }
        if (this.wakeWorker) {
          wokeWorker = this.wakeWorker(source, number, headSha, healPayload)
        } else if (this.tell) {
          this.tell(`ci-doctor:${source}:${number}:${headSha}`, JSON.stringify(healPayload))
          wokeWorker = true
        }
      }
      const detail = diagnosis.gateHit
        ? `[${diagnosis.gateHit.category}:${diagnosis.gateHit.subcategory}] ${diagnosis.gateHit.description}`
        : diagnosis.summary
      if (diagnosis.kind === 'code_failure') this.notifyMain({
        source: forge.source, plugin: 'ci-doctor', place: 'pull', number,
        outcome: diagnosis.kind, blocked: false, detail,
        extra: { reran: nextReruns > priorReruns, wokeWorker, headSha },
      })
      this.corpus.recordEvent({
        source: forge.source, repo: forge.repository, plugin: 'ci-doctor', kind: 'pull',
        number, outcome: diagnosis.kind, blocked: false, savedWork: nextReruns > priorReruns || wokeWorker,
        detail,
      })
      try {
        this.policyEngine?.appendVerificationEvidence({
          repoKey: forge.repository,
          subStoreId: 'evidence.ci_build_log',
          slotId: 'pr.ci-orchestrator',
          targetKind: 'pr',
          targetNumber: number,
          commitSha: headSha,
          pluginId: 'ci-doctor',
          summary: detail,
          payload: {
            source: forge.source,
            kind: diagnosis.kind,
            jobName: effectiveJobName ?? 'ci-gate',
            reran: nextReruns > priorReruns,
            wokeWorker,
          },
        })
        // Propose a pending (unconfirmed) CI fault-boundary candidate criterion when an unmatched recurring signal is seen
        if (!diagnosis.gateHit && diagnosis.errorSignals.length > 0 && this.policyEngine) {
          this.policyEngine.proposeCriterionCandidate({
            repoKey: forge.repository,
            subStoreId: 'criterion.ci_fault_boundary',
            slotId: 'pr.ci-orchestrator',
            sourcePlugin: 'ci-doctor',
            summary: `[PR #${number}] ${diagnosis.kind}: ${diagnosis.errorSignals[0]}`,
            payload: {
              prNumber: number,
              kind: diagnosis.kind,
              jobName: effectiveJobName ?? 'ci-gate',
              signals: diagnosis.errorSignals.slice(0, 5),
            },
          })
        }
      } catch { /* best-effort L1 evidence ledger append */ }
    } catch (error) {
      this.log(`ci-doctor ${source} #${number} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Records a subsequent CI PASS receipt for a PR so prior `ci-doctor` failure caches transition cleanly
   * to `resolved: true` / `autoFixed: true`, clearing stale failure alerts and notifying maintainers.
   */
  async recordCiSuccess(number: number, headSha: string | undefined, source: ForgeSource = 'gitcode', jobName?: string, summaryText?: string): Promise<void> {
    if (this.signal.aborted || this.paused?.()) return
    const forge = this.forges.get(source)
    if (!forge) return
    try {
      const pr = await forge.load(number, true, this.signal).catch(() => undefined)
      const resolvedHeadSha = headSha || pr?.head?.sha || ''
      const cached = this.corpus.getPluginCache<{
        headSha?: string
        reruns?: number
        kind?: string
        jobName?: string
        gateRuleId?: string
        summary?: string
        errorSignals?: string[]
        suggestedFix?: string
        resolved?: boolean
        autoFixed?: boolean
        resolvedHeadSha?: string
      }>(forge.source, forge.repository, 'ci-doctor', 'pull', number)
      if (!cached || (cached.result.resolved && cached.result.resolvedHeadSha === resolvedHeadSha)) return
      const priorGateRule = cached.result.gateRuleId || 'SA-CI-DOCTOR'
      const priorFailedSha = cached.result.headSha || ''
      const resolvedJob = jobName || cached.result.jobName || 'ci-gate'
      const nowIso = new Date().toISOString()
      const detail = `PR #${number} 门禁故障（${priorGateRule}）已自动修复并在 ${resolvedHeadSha ? resolvedHeadSha.slice(0, 10) : '最新提交'} 复跑通过（${resolvedJob} · PASS）`
      this.corpus.setPluginCache(
        forge.source,
        forge.repository,
        'ci-doctor',
        'pull',
        number,
        `resolved:${resolvedHeadSha || 'head'}:${resolvedJob}`,
        {
          ...cached.result,
          headSha: resolvedHeadSha || cached.result.headSha,
          resolved: true,
          autoFixed: true,
          resolvedHeadSha,
          previousFailedHeadSha: priorFailedSha,
          previousGateRuleId: priorGateRule,
          resolvedJobName: resolvedJob,
          resolvedAt: nowIso,
          summary: summaryText ? `${detail}：${summaryText.replace(/<!--[\s\S]*?-->/g, '').trim().slice(0, 160)}` : detail,
          updatedAt: nowIso,
        },
      )
      this.corpus.recordEvent({
        source: forge.source,
        repo: forge.repository,
        plugin: 'ci-doctor',
        kind: 'pull',
        number,
        outcome: 'auto_fixed',
        blocked: false,
        savedWork: true,
        detail,
      })
      try {
        this.policyEngine?.appendVerificationEvidence({
          repoKey: forge.repository,
          subStoreId: 'evidence.ci_build_log',
          slotId: 'pr.ci-orchestrator',
          targetKind: 'pr',
          targetNumber: number,
          ...(resolvedHeadSha ? { commitSha: resolvedHeadSha } : {}),
          pluginId: 'ci-doctor',
          summary: detail,
          payload: {
            source: forge.source,
            outcome: 'auto_fixed',
            previousGateRuleId: priorGateRule,
            previousFailedHeadSha: priorFailedSha,
            resolvedHeadSha,
            jobName: resolvedJob,
          },
        })
      } catch { /* best-effort L1 evidence append */ }
    } catch (error) {
      this.log(`ci-doctor recordCiSuccess ${source} #${number} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * 6. Periodic stale-lifecycle sweep across open Issues and PRs on all configured Forges.
   * Performs live `forge.load()` verification before closing so recently active items are never closed by mistake.
   */
  async sweepStale(nowMs = Date.now()): Promise<StaleSweepSummary> {
    const config = this.settings().stale
    const enabled = this.policyEngine ? this.policyEngine.businessRules().stale.enabled : config.enabled
    const claimsEnabled = this.policyEngine?.getFeatureFlags().assistedFixAutoClaim === true
    if (!enabled && !claimsEnabled) return { scanned: 0, warned: 0, closed: 0, unstaled: 0 }
    if (enabled && this.policyEngine) {
      const dec = this.policyEngine.decide(
        { trigger: 'schedule.stale', actorLogin: 'stale-bot', scenarioId: 'stale_lifecycle' },
        { targetLabel: 'stale-sweep' },
      )
      if (!dec.allowed) {
        this.log(`stale-lifecycle sweep skipped by policy decision (${dec.reasonCode})`)
        return { scanned: 0, warned: 0, closed: 0, unstaled: 0 }
      }
    }
    const checkFailedLabel = this.settings().issueCheck.failedLabel
    const plugin = this.ctx.get('superagentStale') as StaleLifecycleService | undefined

    let scanned = 0
    let warned = 0
    let closed = 0
    let unstaled = 0
    let invitations = 0
    const eligibleLabels = (labels: readonly string[]) => isNonUrgentGoodFirstIssue(labels)
      && !labels.some(l => sameName(l, checkFailedLabel) || sameName(l, this.settings().guard.quarantineLabel))

    for (const source of this.forges.available()) {
      const forge = scenarioForge(this.forges.get(source), 'stale_lifecycle')
      if (!forge) continue
      await this.ensureCorpusFresh?.(source).catch(() => {})
      const openItems = this.corpus.listOpen(forge.source, forge.repository)
      for (const item of openItems) {
        if (this.signal.aborted || warned + closed + invitations >= config.maxActionsPerRun) break
        scanned += 1
        const kind = item.pull ? 'pull' : 'issue'
        const state = this.corpus.getStaleState(forge.source, forge.repository, kind, item.number)
        const considerClaim = claimsEnabled && !item.pull && eligibleLabels(item.labels)
        if (!enabled && !considerClaim) continue
        const decision = plugin
          ? plugin.evaluate({ item, ...(state ? { state } : {}), checkFailedLabel, settings: config, nowMs })
          : evaluateStale({ item, ...(state ? { state } : {}), checkFailedLabel, settings: config, nowMs })
        if (decision.action === 'none' && !considerClaim) continue

        // Live verification before warning/closing/unstaling so recent human activity is honored immediately.
        const live = await forge.load(item.number, item.pull, this.signal).catch(() => undefined)
        if (!live) continue
        if (live.state !== 'open') {
          this.corpus.upsert(forge.source, forge.repository, [{ ...item, state: 'closed', updatedAt: live.updatedAt ?? new Date(nowMs).toISOString() }])
          continue
        }
        const liveLabels = (live.labels ?? []).map(l => l.name)
        const effectiveDecision = evaluateStale({
          item: { ...item, labels: liveLabels, updatedAt: live.updatedAt ?? item.updatedAt, milestone: live.milestone },
          ...(state ? { state } : {}), checkFailedLabel, settings: config, nowMs,
        })
        const nowIso = new Date(nowMs).toISOString()
        if (considerClaim && this.policyEngine && (this.tell || this.onClaimWindowElapsed) && live.updatedAt && eligibleLabels(liveLabels)
          && (!enabled || effectiveDecision.action !== 'close')) {
          const claim = this.policyEngine.slotAdapters.evaluateAssistedFixAutoClaim({
            isGoodFirstIssue: true,
            hasHumanAssignee: live.assignees.length > 0,
            openedAtIso: live.updatedAt,
            nowIso,
          })
          const previous = this.corpus.getPluginCache(forge.source, forge.repository, 'issue-assisted-fix', 'issue', item.number)
          if (claim.enabled && claim.eligibleForAutoFix && previous?.fingerprint !== live.updatedAt) {
            // Resume ordinary triage. Generating a patch still requires explicit maintainer authorization.
            await this.onClaimWindowElapsed?.(item.number, forge.source)
            this.tell?.(`assisted-fix:${forge.source}:${forge.repository}:${item.number}:${live.updatedAt}`, JSON.stringify({
              source: forge.source, repo: forge.repository, kind: 'assisted_fix_candidate', number: item.number,
              detail: claim.reason, note: '等待维护者明确授权，尚未自动认领或提交修复。',
            }))
            this.corpus.setPluginCache(forge.source, forge.repository, 'issue-assisted-fix', 'issue', item.number, live.updatedAt, { notifiedAt: nowIso })
            invitations += 1
          }
        }
        if (!enabled || effectiveDecision.action === 'none') continue

        if (effectiveDecision.action === 'unstale') {
          await forge.setLabels(item.number, '', config.staleLabel, this.signal, item.pull).catch(() => {})
          const nextLabels = liveLabels.filter(l => l.toLowerCase() !== config.staleLabel.toLowerCase())
          this.corpus.upsert(forge.source, forge.repository, [{ ...item, labels: nextLabels, updatedAt: live.updatedAt ?? nowIso }])
          this.corpus.setStaleState(forge.source, forge.repository, kind, item.number, { warnedAt: null })
          this.corpus.recordEvent({
            source: forge.source, repo: forge.repository, plugin: 'stale-lifecycle', kind,
            number: item.number, outcome: 'unstaled', blocked: false, savedWork: false, detail: effectiveDecision.reason,
          })
          this.notifyMain({
            source: forge.source, plugin: 'stale-lifecycle', place: kind, number: item.number,
            outcome: 'unstaled', blocked: false, detail: effectiveDecision.reason,
          })
          unstaled += 1
        } else if (effectiveDecision.action === 'warn') {
          await forge.setLabels(item.number, config.staleLabel, '', this.signal, item.pull).catch(() => {})
          if (effectiveDecision.comment) {
            const comments = await forge.comments(item.number, item.pull, this.signal).catch(() => [] as ForgeComment[])
            await this.publishOnce(forge, item.number, item.pull, comments, STALE_MARKER, effectiveDecision.comment)
          }
          const nextLabels = liveLabels.some(l => l.toLowerCase() === config.staleLabel.toLowerCase())
            ? liveLabels
            : [...liveLabels, config.staleLabel]
          this.corpus.upsert(forge.source, forge.repository, [{ ...item, labels: nextLabels, updatedAt: nowIso }])
          this.corpus.setStaleState(forge.source, forge.repository, kind, item.number, { warnedAt: nowIso })
          this.corpus.recordEvent({
            source: forge.source, repo: forge.repository, plugin: 'stale-lifecycle', kind,
            number: item.number, outcome: 'warned', blocked: false, savedWork: true, detail: effectiveDecision.reason,
          })
          this.notifyMain({
            source: forge.source, plugin: 'stale-lifecycle', place: kind, number: item.number,
            outcome: 'warned', blocked: false, detail: effectiveDecision.reason,
          })
          warned += 1
        } else if (effectiveDecision.action === 'close') {
          if (effectiveDecision.comment) {
            const comments = await forge.comments(item.number, item.pull, this.signal).catch(() => [] as ForgeComment[])
            await this.publishOnce(forge, item.number, item.pull, comments, STALE_MARKER, effectiveDecision.comment)
          }
          const runStaleClose = () => item.pull
            ? forge.closePull(item.number, this.signal)
            : forge.closeIssue(item.number, 'not_planned', this.signal)
          if (this.policyEngine) {
            await this.policyEngine.withExplicitMandate(
              this.policyEngine.resolveAutomatedPolicyActor(forge.repository, forge.login),
              { repoKey: forge.repository, targetNumber: item.number, isPull: item.pull, scenarioId: 'stale_lifecycle' },
              runStaleClose,
            )
          } else {
            await runStaleClose()
          }
          const delivery = this.policyEngine?.latestEgressForRelay({ source: forge.source, place: kind, number: item.number })
          if (delivery && delivery.deliveryState !== 'executed') continue
          this.corpus.upsert(forge.source, forge.repository, [{ ...item, state: 'closed', updatedAt: nowIso }])
          this.corpus.setStaleState(forge.source, forge.repository, kind, item.number, { closedAt: nowIso })
          this.corpus.recordEvent({
            source: forge.source, repo: forge.repository, plugin: 'stale-lifecycle', kind,
            number: item.number, outcome: 'closed', blocked: true, savedWork: true, detail: effectiveDecision.reason,
          })
          this.notifyMain({
            source: forge.source, plugin: 'stale-lifecycle', place: kind, number: item.number,
            outcome: 'closed', blocked: true, detail: effectiveDecision.reason,
          })
          closed += 1
        }
      }
    }
    return { scanned, warned, closed, unstaled }
  }

  /** Starts the periodic stale-lifecycle sweep timer (auto-respects `stale.enabled` and `paused`). */
  startStaleTimer(): void {
    if (this.staleTimer) return
    const intervalMs = Math.max(10, this.settings().stale.scanIntervalMinutes) * 60_000
    this.staleTimer = setInterval(() => {
      if (this.signal.aborted || this.paused?.()) return
      void this.sweepStale().catch(err => this.log(`stale-lifecycle sweep failed: ${err instanceof Error ? err.message : String(err)}`))
    }, intervalMs)
    this.staleTimer.unref?.()
  }

  /** Returns the unified weekly community report, ROI metrics, hot paths, and developer profiles. */
  insights(days = 7): CommunityInsightsReport {
    return this.corpus.communityInsights(days)
  }

  close(): void {
    if (this.staleTimer) {
      clearInterval(this.staleTimer)
      this.staleTimer = undefined
    }
  }

  /** True when `login` is an admin (`allowedSender` or `service.rbac`), in `guard.trustedLogins`, or listed in the Source roster selected by `guard.trustRoster`. */
  async isTrustedMaintainer(forge: Forge, login: string): Promise<boolean> {
    if (!this.policyEngine && allowedSender(this.settings(), { source: forge.source, id: login })) return true
    const resolvedTrust = this.policyEngine?.resolveActorRole({ login, isHuman: true }, forge.repository)
    if (resolvedTrust?.isMaintainer || resolvedTrust?.isCommitter) return true
    if (this.effectiveGuardConfig(forge.repository).trustedLogins.some(t => sameName(t, login))) return true
    return this.isRosterMaintainer(forge, login)
  }

  /** Clears cached roster lookups (invoked when Source roster paths or governance policy settings change). */
  clearRosterCache(): void {
    this.rosterCache.clear()
  }

  private async readRosterText(forge: Forge, path: string): Promise<string> {
    const cacheKey = `roster:${forge.source}:${forge.repository}:${path}`
    return (await this.rosterCache.getOrFetch(cacheKey, () => forge.maintainers(path, this.signal)).catch(() => '')) ?? ''
  }

  /** Checks whether `login` is listed in the Source's configured roster file(s) or compiled PolicyEngine SIG/OWNERS roster selected by `guard.trustRoster`. Fails closed (false) on fetch errors. */
  private async isRosterMaintainer(forge: Forge, login: string): Promise<boolean> {
    const settings = this.settings()
    const choice = settings.guard.trustRoster
    if (choice === 'none') return false
    const resolved = this.policyEngine?.resolveActorRole({ login, isHuman: true }, forge.repository)
    if (resolved?.isMaintainer || resolved?.isCommitter) return true
    const files = resolveSourceRosterFiles(settings, forge.source)
    const paths = selectRosterPaths(choice, files)
    for (const path of paths) {
      const text = await this.readRosterText(forge, path)
      if (!text) continue
      const people = [
        ...parseOwnership(withoutModulesSection(text)).people,
        ...parseModules(text).flatMap(mod => mod.people),
      ]
      if (people.some(person => sameName(person, login))) return true
    }
    return false
  }

  private notifyMain(input: Parameters<typeof governanceRelay>[0]): void {
    if (!this.tell) return
    const relay = governanceRelay(input)
    this.tell(relay.id, relay.text)
  }

  private async publishOnce(
    forge: Forge,
    number: number,
    pull: boolean,
    comments: readonly ForgeComment[],
    marker: string,
    body: string,
  ): Promise<void> {
    await publishMarkedComment({ forge, number, pull, comments, marker, body, signal: this.signal })
  }

  /** Publishes a status update when a prior marked comment exists (in-place if newest, otherwise appended chronologically). */
  private async updateExisting(
    forge: Forge,
    number: number,
    pull: boolean,
    marker: string,
    body: string,
  ): Promise<void> {
    const comments = await forge.comments(number, pull, this.signal).catch(() => [] as ForgeComment[])
    await publishMarkedComment({ forge, number, pull, comments, marker, body, signal: this.signal, onlyIfExisting: true }).catch(() => {})
  }
}
