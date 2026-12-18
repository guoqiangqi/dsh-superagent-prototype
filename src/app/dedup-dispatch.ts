import { scenarioForge, completedWrite } from './automatic-write.ts'
import type { DecisionTargetBinding } from './policy-state-store.ts'
/** Schedules the intake-dedup plugin before Issue Check / Triage and before PR Triage / Review across GitHub and GitCode. */
import type { Context } from '@deepseek-ai/cordis'
import { CorpusStore, type CorpusStatusEntry } from '../analysis/corpus.ts'
import { resolveAnalysisModel } from '../analysis/judge.ts'
import type { CorpusItem } from '../analysis/retrieve.ts'
import { CorpusSync, filterChangedPaths } from '../analysis/sync.ts'
import { ForgeRegistry, publishMarkedComment, type Forge, type ForgeComment, type ForgeItem, type ForgeSource } from '../hosting/forge.ts'
import { GithubForge } from '../hosting/github-forge.ts'
import type { Commands } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import { allowedSender, type Settings } from '../policy.ts'
import { recordDeveloperSignal } from '../plugins/intake-guard/profile.ts'
import { DEDUP_MARKER, duplicateComment, relatedComment } from '../plugins/intake-dedup/comment.ts'
import type { PolicyEngineBridge } from './policy-engine-bridge.ts'
import { decideDedup, dedupPrompt, parseDedupJudgment, type DedupDecision, type DedupVerdict } from '../plugins/intake-dedup/decide.ts'
import type { IntakeDedup } from '../plugins/intake-dedup/plugin.ts'
import type { DedupSettings } from '../plugins/intake-dedup/settings.ts'
import { dedupRelay } from './notices.ts'
import type { Store } from './store.ts'

const OVERRIDE_LABEL = 'dedup-override'
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_500, 3_500]

function isTransientDedupError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '')
  return /\b(?:429|500|502|503|504)\b|rate.?limit|too large|timeout|timed out|ECONNRESET|ETIMEDOUT|fetch failed|network/i.test(msg)
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export interface DedupRunOutcome {
  verdict: DedupVerdict
  blocked: boolean
  target?: number
}

/**
 * Production-grade pre-intake duplicate & relation dispatcher for GitHub and GitCode Issues/PRs.
 * - Uses persistent SQLite `CorpusStore` (FTS5 BM25 + signal inverted index + RRF) and incremental `CorpusSync`.
 * - Serializes evaluations per repository to prevent concurrent duplicate pairs from closing each other.
 * - Performs live target verification before closing or consolidating, and tracks reopen metrics.
 */
export class DedupDispatch {
  private readonly running = new Set<string>()
  private readonly repoChains = new Map<string, Promise<unknown>>()
  private readonly forges: ForgeRegistry
  private readonly corpus: CorpusStore
  private readonly sync: CorpusSync
  private readonly ownsCorpus: boolean
  private backfillTimer?: ReturnType<typeof setInterval>

  constructor(
    private readonly ctx: Context,
    commands: () => Commands,
    private readonly store: Pick<Store, 'get' | 'set'>,
    private readonly settings: () => Settings,
    private readonly signal: AbortSignal,
    private readonly log: (message: string) => void,
    private readonly tell?: (id: string, text: string) => void,
    forges?: ForgeRegistry,
    corpus?: CorpusStore,
    onMergedPull?: (forge: Forge, item: CorpusItem) => void,
    private readonly isRosterMaintainer?: (forge: Forge, login: string) => Promise<boolean>,
    private readonly policyDecide?: (req: { trigger: 'issue.opened' | 'pr.opened'; actorLogin: string; scenarioId: 'issue_root_cause_dedup' }, opts?: DecisionTargetBinding & { readonly repoKey?: string; readonly targetLabel?: string }) => { readonly allowed: boolean; readonly reasonCode: string },
    onClosedItem?: (forge: Forge, item: CorpusItem) => void,
    private readonly policyEngine?: PolicyEngineBridge,
    private readonly retryDelaysMs: readonly number[] = DEFAULT_RETRY_DELAYS_MS,
  ) {
    this.forges = forges ?? new ForgeRegistry({ github: () => new GithubForge(commands) })
    this.ownsCorpus = !corpus
    this.corpus = corpus ?? new CorpusStore(':memory:')
    this.sync = new CorpusSync(this.corpus, log, onMergedPull, onClosedItem)
  }

  /** Evaluates Issue or PR `number` on `source`. Fails open (`blocked: false`) when disabled or on transient error. */
  async run(number: number, pull: boolean, source: ForgeSource = 'github', preloaded?: ForgeItem): Promise<DedupRunOutcome> {
    const config = this.settings().dedup
    if (!config.enabled) return { verdict: 'accept', blocked: false }
    const lockKey = `${source}:${pull ? 'pull' : 'issue'}:${number}`
    if (this.running.has(lockKey)) return { verdict: 'accept', blocked: false }
    const forge = scenarioForge(this.forges.get(source), 'issue_root_cause_dedup')
    if (!forge || (!forge.listPage && !forge.listRecent)) return { verdict: 'accept', blocked: false }
    this.running.add(lockKey)

    // Serialize per (source, repository) so concurrent duplicate items in one poll batch never mutually close each other.
    const chainKey = `${forge.source}:${forge.repository}`
    const prev = this.repoChains.get(chainKey) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(async () => {
      try { return await this.once(forge, number, pull, config, preloaded) }
      catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error)
        this.log(`intake-dedup ${source} ${pull ? 'PR' : 'issue'} #${number} failed: ${errMsg}`)
        try {
          this.corpus.recordEvent({
            source: forge.source,
            repo: forge.repository,
            plugin: 'intake-dedup',
            kind: pull ? 'pull' : 'issue',
            number,
            outcome: 'error',
            blocked: false,
            savedWork: false,
            detail: errMsg.slice(0, 300),
          })
        } catch { /* ignore audit write failure */ }
        return { verdict: 'accept' as const, blocked: false }
      } finally {
        this.running.delete(lockKey)
      }
    })
    this.repoChains.set(chainKey, next)
    next.finally(() => { if (this.repoChains.get(chainKey) === next) this.repoChains.delete(chainKey) })
    return next
  }

  /** Returns local corpus sync progress and dedup effectiveness metrics across all indexed repositories. */
  corpusStatus(): CorpusStatusEntry[] {
    return this.corpus.status()
  }

  /** Ensures local corpus for `source` is incrementally up-to-date (respects 60s cooldown & inflight coalescing). */
  async ensureFresh(source: ForgeSource): Promise<void> {
    const forge = this.forges.get(source)
    if (!forge || (!forge.listPage && !forge.listRecent)) return
    await this.sync.ensureFresh(forge, this.settings().dedup.lookbackLimit, this.signal, false)
  }

  /** Triggers an immediate incremental sync + backfill step for the given source or all configured sources. */
  async syncNow(source?: ForgeSource): Promise<CorpusStatusEntry[]> {
    const limit = this.settings().dedup.lookbackLimit
    const sources: ForgeSource[] = source ? [source] : this.forges.available()
    for (const s of sources) {
      const forge = this.forges.get(s)
      if (forge && (forge.listPage || forge.listRecent)) {
        await this.sync.ensureFresh(forge, limit, this.signal, true)
      }
    }
    return this.corpus.status()
  }

  /** Resets indexed items and sync cursors (preserving historical metrics) and triggers a fresh sync. */
  async reindex(source?: ForgeSource): Promise<CorpusStatusEntry[]> {
    if (source) {
      const forge = this.forges.get(source)
      this.corpus.reset(source, forge?.repository)
    } else {
      this.corpus.reset()
    }
    return this.syncNow(source)
  }

  /**
   * Starts incremental startup sync (reusing persisted SQLite corpus & watermark without rebuilding)
   * and schedules a low-frequency background backfill timer that automatically stops once all repos finish backfill.
   * Runs whenever any corpus-backed governance feature (`dedup`, `autoResponder`, `triageLabel`, `prCheck.conflictWarning`, or `stale`) is enabled.
   */
  startBackgroundSync(intervalMs = 120_000): void {
    const needsCorpus = () => {
      const s = this.settings()
      return s.dedup.enabled || s.autoResponder.enabled || s.triageLabel.enabled
        || (s.prCheck.enabled && s.prCheck.conflictWarning) || s.stale.enabled
    }
    const step = async () => {
      if (this.signal.aborted || !needsCorpus()) return
      const limit = this.settings().dedup.lookbackLimit
      let allDone = true
      for (const s of this.forges.available()) {
        const forge = this.forges.get(s)
        if (!forge || (!forge.listPage && !forge.listRecent)) continue
        const done = await this.sync.ensureFresh(forge, limit, this.signal, false)
        if (!done) allDone = false
      }
      if (allDone && this.backfillTimer) {
        clearInterval(this.backfillTimer)
        this.backfillTimer = undefined
      }
    }
    void step().then(() => {
      if (this.signal.aborted || this.backfillTimer || !needsCorpus()) return
      const pending = this.corpus.status().some(s => !s.backfillDone)
      if (!pending) return
      this.backfillTimer = setInterval(() => { void step() }, intervalMs)
      this.backfillTimer.unref?.()
    })
  }

  /** Closes the underlying SQLite corpus store if owned by this dispatcher and stops background timers. */
  close(): void {
    if (this.backfillTimer) {
      clearInterval(this.backfillTimer)
      this.backfillTimer = undefined
    }
    if (this.ownsCorpus) this.corpus.close()
  }

  private async once(forge: Forge, number: number, pull: boolean, config: DedupSettings, preloaded?: ForgeItem): Promise<DedupRunOutcome> {
    const item = preloaded ?? await forge.load(number, pull, this.signal)
    if (item.state !== 'open') return { verdict: 'accept', blocked: false }
    // PRs launched directly by SA from an approved Issue (e.g. assisted-fix) are already bound to their origin Issue;
    // only externally opened contributor PRs need pre-intake dedup analysis.
    if (pull && forge.login && item.user?.login && item.user.login.toLowerCase() === forge.login.toLowerCase()) {
      return { verdict: 'accept', blocked: false }
    }
    const labels = (item.labels ?? []).map(label => label.name)
    if (labels.some(name => name.toLowerCase() === OVERRIDE_LABEL)) return { verdict: 'accept', blocked: false }

    const key = this.recordKey(forge.source, pull, number)
    const prior = this.store.get(key)
    const hasPendingDedupDraftNow = () => Boolean(this.policyEngine?.listDrafts('pending', 200).some(d =>
      d.repoKey === forge.repository
      && d.scenarioId === 'issue_root_cause_dedup'
      && Number(d.payload?.targetNumber) === number
      && Boolean(d.payload?.isPull) === pull,
    ))
    const pendingDraftActive = hasPendingDedupDraftNow()
    const reopenedAfterClose = Boolean(prior?.closed) && !pendingDraftActive
    const rules = JSON.stringify([config.similarityThreshold, config.lookbackDays, config.maxCandidates, config.excludeLabels])
    const baseFingerprint = rules + '\n' + `${item.title}\n${item.body ?? ''}`
    const headSha = item.head?.sha ?? ''
    // Fast-path cache hit when title/body and headSha are unchanged (avoids redundant changedPaths API calls).
    if (prior && (prior.fingerprint === `${baseFingerprint}\n${headSha}` || (prior.headSha === headSha && prior.fingerprint.startsWith(`${baseFingerprint}\n`)))) {
      if (pendingDraftActive) {
        return { verdict: prior.verdict as DedupVerdict, blocked: true, ...(prior.target ? { target: prior.target } : {}) }
      }
      if (reopenedAfterClose && prior.blocked) {
        this.corpus.recordMetric(forge.source, forge.repository, { reopened: 1 })
        this.store.set(key, { ...prior, blocked: false })
        return { verdict: prior.verdict as DedupVerdict, blocked: false, ...(prior.target ? { target: prior.target } : {}) }
      }
      return { verdict: prior.verdict as DedupVerdict, blocked: prior.blocked, ...(prior.target ? { target: prior.target } : {}) }
    }
    const rawPaths = pull ? await forge.changedPaths(number, this.signal).catch(() => []) : []
    const paths = filterChangedPaths(rawPaths)
    // Content-stable fingerprint for PRs: pushing follow-up commits that touch the same files does not re-trigger dedup spam.
    const fingerprint = pull
      ? `${baseFingerprint}\n${[...paths].sort().join(',')}`
      : `${baseFingerprint}\n`
    if (prior?.fingerprint === fingerprint) {
      if (headSha && prior.headSha !== headSha) {
        this.store.set(key, { ...prior, headSha })
      }
      if (reopenedAfterClose && prior.blocked) {
        this.corpus.recordMetric(forge.source, forge.repository, { reopened: 1 })
        this.store.set(key, { ...prior, ...(headSha ? { headSha } : {}), blocked: false })
        return { verdict: prior.verdict as DedupVerdict, blocked: false, ...(prior.target ? { target: prior.target } : {}) }
      }
      return { verdict: prior.verdict as DedupVerdict, blocked: prior.blocked, ...(prior.target ? { target: prior.target } : {}) }
    }
    if (reopenedAfterClose) {
      this.corpus.recordMetric(forge.source, forge.repository, { reopened: 1 })
    }

    if (this.policyDecide) {
      const dec = this.policyDecide(
        {
          trigger: pull ? 'pr.opened' : 'issue.opened',
          actorLogin: item.user.login || 'external',
          scenarioId: 'issue_root_cause_dedup',
        },
        { repoKey: forge.repository, targetSource: forge.source, targetRepo: forge.repository, targetKind: pull ? 'pr' : 'issue', targetNumber: number, targetLabel: `${forge.source} ${pull ? '!' : '#'}${number}` },
      )
      if (!dec.allowed) {
        this.log(`intake-dedup ${forge.source} ${pull ? 'PR' : 'issue'} #${number} skipped by policy decision (${dec.reasonCode})`)
        return { verdict: 'accept', blocked: false }
      }
    }

    const current: CorpusItem = {
      number, pull, title: item.title, body: item.body ?? '', state: 'open',
      author: item.user.login, labels, ...(paths.length ? { changedPaths: paths } : {}),
    }

    // Write-through current item & ensure local SQLite corpus is synced before hybrid recall.
    this.sync.upsertItem(forge, current)
    await this.sync.ensureFresh(forge, config.lookbackLimit, this.signal)

    const rawCandidates = this.corpus.searchHybrid(forge.source, forge.repository, current, {
      minScore: config.similarityThreshold, topK: Infinity,
    })
    // Keep dedup same-kind (Issue↔Issue, open PR↔open PR), and never treat a closed
    // flood/rate-limited rejection, an already-closed duplicate child, or a non-open PR as a canonical target.
    const dupLabelLower = config.duplicateLabel.toLowerCase()
    const cutoff = Date.now() - (config.lookbackDays ?? Infinity) * 86_400_000
    const candidates = rawCandidates.filter(c => {
      const { item } = c
      if (item.pull !== current.pull) return false
      if (item.pull && item.state !== 'open') return false
      if (item.updatedAt && Date.parse(item.updatedAt) < cutoff) return false
      if (item.labels.some(l => config.excludeLabels?.includes(l))) return false
      if (item.labels.some(l => l.toLowerCase() === dupLabelLower)) return false
      if (item.state !== 'open' && item.labels.some(l => l.toLowerCase() === 'rate-limited')) return false
      return true
    }).slice(0, config.maxCandidates ?? 8)
    if (!candidates.length) {
      this.corpus.recordMetric(forge.source, forge.repository, { evaluated: 1 })
      this.store.set(key, { fingerprint, verdict: 'accept', blocked: false })
      return { verdict: 'accept', blocked: false }
    }

    const dedupPlugin = this.ctx.get('superagentDedup') as IntakeDedup | undefined
    const model = dedupPlugin ? await resolveAnalysisModel(this.ctx, config.model, this.settings, this.log) : null
    if (!dedupPlugin || !model) {
      // Fail open without permanently caching `accept` so transient model/plugin unavailability can be re-evaluated later.
      return { verdict: 'accept', blocked: false }
    }

    const prompt = dedupPrompt(current, candidates)
    let judgment: ReturnType<typeof parseDedupJudgment> = null
    let lastAnalyzeFailure = ''
    const totalAttempts = 1 + this.retryDelaysMs.length
    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      if (this.signal.aborted) break
      try {
        const raw = await dedupPlugin.analyze(model, prompt, this.signal)
        judgment = parseDedupJudgment(raw, number, candidates)
        if (judgment) break
        lastAnalyzeFailure = `empty or unparseable model output (${raw.length} chars)`
      } catch (err) {
        if (this.signal.aborted) throw err
        lastAnalyzeFailure = err instanceof Error ? err.message : String(err)
      }
      if (attempt < this.retryDelaysMs.length) {
        const waitMs = this.retryDelaysMs[attempt] ?? 1_500
        this.log(`intake-dedup ${forge.source} ${pull ? 'PR' : 'issue'} #${number} attempt ${attempt + 1}/${totalAttempts} failed (${lastAnalyzeFailure}); retrying in ${waitMs}ms`)
        await sleepWithAbort(waitMs, this.signal)
      }
    }
    if (!judgment) {
      // Unparseable/empty model output or transient model failure after retries:
      // record observable error event and fail open without permanently caching `accept`.
      const detail = `analyze failed after ${totalAttempts} attempt(s): ${lastAnalyzeFailure || 'unparseable output'}`.slice(0, 300)
      this.log(`intake-dedup ${forge.source} ${pull ? 'PR' : 'issue'} #${number} ${detail}`)
      this.corpus.recordEvent({
        source: forge.source,
        repo: forge.repository,
        plugin: 'intake-dedup',
        kind: pull ? 'pull' : 'issue',
        number,
        outcome: 'error',
        blocked: false,
        savedWork: false,
        detail,
      })
      return { verdict: 'accept', blocked: false }
    }
    const effectiveConfig: DedupSettings = reopenedAfterClose
      ? { ...config, autoCloseDuplicateIssue: false, autoConsolidateIssue: false, autoCloseDuplicatePull: false }
      : config
    let decision = decideDedup({ current, candidates, judgment, settings: effectiveConfig })

    // Live target verification before mutating/closing so stale/deleted local index entries never cause wrong closes or silent misses.
    if (decision.target && (decision.verdict === 'duplicate' || decision.verdict === 'consolidate')) {
      decision = await this.verifyLiveTarget(forge, current, decision, effectiveConfig, candidates)
    } else if (decision.verdict === 'related' && decision.related.length > 0) {
      decision = await this.verifyLiveRelated(forge, current, decision, candidates)
    }

    const compiledPolicy = this.policyEngine?.getCompiled(forge.repository)
    const dedupEgressMode = compiledPolicy?.egress?.scenarios?.issue_root_cause_dedup
    // Only high-confidence `duplicate` / `consolidate` auto-executes through Gate ③;
    // `related` always respects the configured `issue_root_cause_dedup` egress mode (e.g. `draft` review).
    const autoExecuteHighConfidence = Boolean(
      (decision.verdict === 'duplicate' || decision.verdict === 'consolidate')
      && decision.confidence === 'high'
      && this.policyEngine
      && !this.policyEngine.hasEgressCeiling?.()
      && (dedupEgressMode === 'auto' || dedupEgressMode === 'draft'),
    )
    const policyActor = this.policyEngine?.resolveAutomatedPolicyActor(forge.repository, forge.login)
      ?? compiledPolicy?.service.rbac.admins[0]
      ?? compiledPolicy?.service.rbac.maintainers[0]
      ?? forge.login
      ?? 'system-policy'
    const runWithHighConfidenceMandate = async <T>(
      targetNum: number,
      targetPull: boolean,
      fn: () => Promise<T>,
    ): Promise<T> => {
      if (!autoExecuteHighConfidence || !this.policyEngine) return fn()
      return this.policyEngine.withExplicitMandate(
        policyActor,
        { repoKey: forge.repository, targetNumber: targetNum, isPull: targetPull, scenarioId: 'issue_root_cause_dedup', forceScenarioAuto: true },
        fn,
      )
    }

    const relatedTargets = [...new Set(decision.related.map(r => r.number))].sort((a, b) => a - b)
    const priorRelated = [...new Set(prior?.relatedTargets ?? [])].sort((a, b) => a - b)
    const sameRelatedHint = (
      decision.verdict === 'related'
      && prior?.verdict === 'related'
      && relatedTargets.length > 0
      && relatedTargets.every(num => priorRelated.includes(num))
    ) || (
      decision.verdict === 'duplicate'
      && !decision.closeCurrent
      && prior?.verdict === 'duplicate'
      && Boolean(decision.target?.number)
      && prior?.target === decision.target?.number
    )
    const withTransientRetry = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
      let lastErr: unknown
      for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt++) {
        try { return await fn() }
        catch (err) {
          lastErr = err
          if (this.signal.aborted || !isTransientDedupError(err) || attempt >= this.retryDelaysMs.length) throw err
          const waitMs = this.retryDelaysMs[attempt] ?? 1_500
          this.log(`dedup ${label} ${forge.source} #${number} hit transient error; retrying in ${waitMs}ms`)
          await sleepWithAbort(waitMs, this.signal)
        }
      }
      throw lastErr
    }
    let closeDelivered = false
    await runWithHighConfidenceMandate(number, pull, async () => {
      if (decision.closeCurrent) {
        // Pre-mark local corpus as closed before mutating remote platform so local SA readers (sidebar/mirror)
        // never observe a transient `open + duplicate` window.
        const nextLabels = decision.addDuplicateLabel && !current.labels.some(l => l.toLowerCase() === config.duplicateLabel.toLowerCase())
          ? [...current.labels, config.duplicateLabel]
          : current.labels
        this.sync.upsertItem(forge, { ...current, state: 'closed', labels: nextLabels })
        // Post the duplicate explanation comment BEFORE closing on the platform so Gate ③'s
        // `requireThreadFreshnessReread` (which suppresses comments on already-closed items) never drops it,
        // then close + apply `duplicate` label together in one concurrent step.
        if (decision.comment && !sameRelatedHint) {
          const comments = await forge.comments(number, pull, this.signal).catch(() => [] as ForgeComment[])
          await withTransientRetry('comment', () => this.publishComment(forge, number, pull, comments, decision.comment!))
        }
        let labelDelivered = false
        await Promise.all([
          completedWrite(() => pull
            ? withTransientRetry('closePull', () => forge.closePull(number, this.signal))
            : withTransientRetry('closeIssue', () => forge.closeIssue(number, 'not_planned', this.signal)))
            .then(ok => { closeDelivered = ok }),
          decision.addDuplicateLabel
            ? completedWrite(() => withTransientRetry('label', () => forge.setLabels(number, config.duplicateLabel, '', this.signal, pull)))
              .then(ok => { labelDelivered = ok })
              .catch(err => this.log(`dedup label ${forge.source} #${number} failed: ${err instanceof Error ? err.message : String(err)}`))
            : Promise.resolve(),
        ])
        // If Gate ③ intercepted the close (into draft, shadow, or deny), restore local corpus state to `open`.
        if (!closeDelivered || hasPendingDedupDraftNow()) {
          this.sync.upsertItem(forge, { ...current, state: 'open', labels: labelDelivered ? nextLabels : current.labels })
        }
      } else {
        if (decision.addDuplicateLabel) {
          await withTransientRetry('label', () => forge.setLabels(number, config.duplicateLabel, '', this.signal, pull)).catch(err =>
            this.log(`dedup label ${forge.source} #${number} failed: ${err instanceof Error ? err.message : String(err)}`))
        }
        if (decision.comment && !sameRelatedHint) {
          const comments = await forge.comments(number, pull, this.signal).catch(() => [] as ForgeComment[])
          await withTransientRetry('comment', () => this.publishComment(forge, number, pull, comments, decision.comment!))
        }
      }
    })
    if (decision.targetComment && decision.target) {
      await runWithHighConfidenceMandate(decision.target.number, decision.target.pull, async () => {
        await forge.comment(decision.target!.number, decision.targetComment!, decision.target!.pull, this.signal).catch(err =>
          this.log(`dedup target comment #${decision.target!.number} failed: ${err instanceof Error ? err.message : String(err)}`))
      })
    }

    // Low/medium-confidence dedup awaiting Maintainer review in `draft` mode (or any held dedup draft)
    // blocks downstream `issue-check` & `triageIssue` until the Maintainer decides whether to close or keep the item.
    const heldAsPendingDraft = hasPendingDedupDraftNow()
    const actuallyClosed = closeDelivered && !heldAsPendingDraft
    const pendingHumanReviewBlock = Boolean(
      (heldAsPendingDraft || (decision.requiresReview && dedupEgressMode === 'draft'))
      && decision.verdict !== 'accept'
      && !actuallyClosed,
    )
    const effectiveBlocked = decision.blocked || pendingHumanReviewBlock

    this.corpus.recordMetric(forge.source, forge.repository, {
      evaluated: 1,
      ...(decision.verdict === 'duplicate' ? { duplicate: 1 } : {}),
      ...(decision.verdict === 'consolidate' ? { consolidated: 1 } : {}),
      ...(decision.verdict === 'related' ? { related: 1 } : {}),
      ...(actuallyClosed ? { closed: 1 } : {}),
    })
    this.corpus.recordEvent({
      source: forge.source,
      repo: forge.repository,
      plugin: 'intake-dedup',
      kind: pull ? 'pull' : 'issue',
      number,
      outcome: decision.verdict,
      blocked: effectiveBlocked,
      savedWork: effectiveBlocked,
      detail: decision.reason,
    })
    if (decision.verdict === 'duplicate') {
      const privileged = Boolean(allowedSender(this.settings(), { source: forge.source, id: item.user.login }))
        || Boolean(await this.isRosterMaintainer?.(forge, item.user.login).catch(() => false))
      recordDeveloperSignal(this.corpus, {
        source: forge.source,
        repo: forge.repository,
        login: item.user.login,
        isMaintainerOrAllowed: privileged,
        trustedLogins: this.settings().guard.trustedLogins,
      }, { duplicates: 1 })
    }

    const targetNumber = decision.target?.number
    this.store.set(key, {
      fingerprint, verdict: decision.verdict, blocked: effectiveBlocked,
      ...(headSha ? { headSha } : {}),
      ...(relatedTargets.length ? { relatedTargets } : {}),
      ...(actuallyClosed ? { closed: true } : (!heldAsPendingDraft && prior?.closed) ? { closed: true } : {}),
      ...(targetNumber ? { target: targetNumber } : {}),
    })
    if (decision.verdict !== 'accept') {
      const relay = dedupRelay({
        source: forge.source, number, pull, verdict: decision.verdict, blocked: effectiveBlocked, closed: actuallyClosed,
        ...(targetNumber ? { target: targetNumber } : {}),
        related: decision.related.map(r => r.number),
        reason: decision.reason,
      })
      this.tell?.(relay.id, relay.text)
    }
    return { verdict: decision.verdict, blocked: effectiveBlocked, ...(targetNumber ? { target: targetNumber } : {}) }
  }

  /**
   * Re-checks the chosen target item against the live Forge before executing a duplicate/consolidate action.
   * - If the target disappeared (e.g. deleted on Forge), evicts the ghost entry from `corpus.sqlite` and falls back
   *   to verifying the next live candidate as a Maintainer-reviewed `related` match instead of silently dropping to `accept`.
   * - If `consolidate` was chosen but the target is no longer open, downgrades to `duplicate` (without target comment) or `related`.
   */
  private async verifyLiveTarget(
    forge: Forge,
    current: CorpusItem,
    decision: DedupDecision,
    settings: DedupSettings,
    allCandidates: readonly { readonly item: CorpusItem; readonly score: number }[] = [],
  ): Promise<DedupDecision> {
    const target = decision.target!
    const isNotFoundErr = (err: unknown): boolean => {
      const msg = err instanceof Error ? err.message : String(err ?? '')
      return /\b404\b|\b410\b|not found/i.test(msg)
    }
    let live
    try {
      live = await forge.load(target.number, target.pull, this.signal)
    } catch (err) {
      if (!isNotFoundErr(err)) {
        // Transient platform error (e.g. HTTP 429 rate limit): never evict the indexed item or silently downgrade to `accept`.
        return decision
      }
      // Evict stale/deleted ghost item from local corpus so future searches never hit it again.
      this.corpus.deleteItem(forge.source, forge.repository, target.pull, target.number)
      const dupLabel = settings.duplicateLabel.toLowerCase()
      const seen = new Set<string>([`${target.pull ? 'pull' : 'issue'}:${target.number}`, `${current.pull ? 'pull' : 'issue'}:${current.number}`])
      const fallbackPool: CorpusItem[] = []
      for (const cand of [...decision.related, ...allCandidates.map(c => c.item)]) {
        const k = `${cand.pull ? 'pull' : 'issue'}:${cand.number}`
        if (seen.has(k)) continue
        seen.add(k)
        fallbackPool.push(cand)
      }
      const verifiedLive: CorpusItem[] = []
      for (const cand of fallbackPool.slice(0, 4)) {
        try {
          const loaded = await forge.load(cand.number, cand.pull, this.signal)
          const refreshed: CorpusItem = {
            ...cand,
            title: loaded.title || cand.title,
            body: loaded.body ?? cand.body,
            state: loaded.state === 'open' ? 'open' : 'closed',
            labels: (loaded.labels ?? []).map(l => l.name),
          }
          this.sync.upsertItem(forge, refreshed)
          if (!refreshed.labels.some(l => l.toLowerCase() === dupLabel)) {
            verifiedLive.push(refreshed)
            if (verifiedLive.length >= 2) break
          }
        } catch (candErr) {
          if (isNotFoundErr(candErr)) {
            this.corpus.deleteItem(forge.source, forge.repository, cand.pull, cand.number)
          }
        }
      }
      if (verifiedLive.length > 0) {
        const reason = decision.reason || `命中相似历史单 #${verifiedLive[0]!.number}，建议维护者审核确认是否同根归并。`
        return {
          verdict: 'related',
          confidence: 'medium',
          blocked: false,
          closeCurrent: false,
          requiresReview: true,
          addDuplicateLabel: false,
          target: verifiedLive[0],
          related: verifiedLive,
          comment: relatedComment({ pull: current.pull, items: verifiedLive.map(item => ({ item })), reason, confidence: 'medium' }),
          reason,
        }
      }
      return { verdict: 'accept', confidence: 'low', blocked: false, closeCurrent: false, addDuplicateLabel: false, related: [], reason: decision.reason }
    }
    const liveState = live.state === 'open' ? 'open' : (target.pull && live.merged ? 'merged' : 'closed')
    const refreshedTarget: CorpusItem = {
      ...target,
      title: live.title || target.title,
      body: live.body ?? target.body,
      state: liveState,
      labels: (live.labels ?? []).map(l => l.name),
    }
    this.sync.upsertItem(forge, refreshedTarget)

    // Never block a new PR as a duplicate of an already-closed or already-merged PR.
    if (current.pull && refreshedTarget.pull && liveState !== 'open') {
      return { verdict: 'accept', confidence: 'low', blocked: false, closeCurrent: false, addDuplicateLabel: false, related: [], reason: decision.reason }
    }

    // Never close/mark current as duplicate of an item that is itself already labeled duplicate (live race guard).
    // Instead, follow its canonical target (from KV) or fall back to the next non-duplicate candidate so duplicates are not missed.
    const dupLabel = settings.duplicateLabel.toLowerCase()
    if (refreshedTarget.labels.some(label => label.toLowerCase() === dupLabel)) {
      const priorTargetRec = this.store.get(this.recordKey(forge.source, refreshedTarget.pull, refreshedTarget.number))
      const canonicalNum = priorTargetRec?.target
      const fallbackOrder: CorpusItem[] = []
      const seenFallback = new Set<string>([
        `${refreshedTarget.pull ? 'pull' : 'issue'}:${refreshedTarget.number}`,
        `${current.pull ? 'pull' : 'issue'}:${current.number}`,
      ])
      if (canonicalNum && canonicalNum > 0) {
        const canonicalInPool = [...decision.related, ...allCandidates.map(c => c.item)]
          .find(c => c.pull === refreshedTarget.pull && c.number === canonicalNum)
        fallbackOrder.push(canonicalInPool ?? {
          number: canonicalNum,
          pull: refreshedTarget.pull,
          title: '',
          body: '',
          state: 'open',
          author: '',
          labels: [],
        })
        seenFallback.add(`${refreshedTarget.pull ? 'pull' : 'issue'}:${canonicalNum}`)
      }
      for (const cand of [...decision.related, ...allCandidates.map(c => c.item)]) {
        const k = `${cand.pull ? 'pull' : 'issue'}:${cand.number}`
        if (seenFallback.has(k) || cand.pull !== current.pull) continue
        if (cand.labels.some(l => l.toLowerCase() === dupLabel)) continue
        seenFallback.add(k)
        fallbackOrder.push(cand)
      }
      for (const cand of fallbackOrder.slice(0, 3)) {
        try {
          const loaded = await forge.load(cand.number, cand.pull, this.signal)
          const candLabels = (loaded.labels ?? []).map(l => l.name)
          if (candLabels.some(l => l.toLowerCase() === dupLabel)) continue
          const candState = loaded.state === 'open' ? 'open' : (cand.pull && loaded.merged ? 'merged' : 'closed')
          if (current.pull && cand.pull && candState !== 'open') continue
          const refreshedCand: CorpusItem = {
            ...cand,
            title: loaded.title || cand.title,
            body: loaded.body ?? cand.body,
            state: candState,
            labels: candLabels,
          }
          this.sync.upsertItem(forge, refreshedCand)
          const redirectedReason = decision.reason
            ? `${decision.reason}（已自动归并至规范主单 #${refreshedCand.number}）`
            : `与规范主单 #${refreshedCand.number} 同根重复。`
          return {
            ...decision,
            target: refreshedCand,
            related: [refreshedCand],
            reason: redirectedReason,
            ...(decision.comment ? {
              comment: decision.verdict === 'related'
                ? relatedComment({ pull: current.pull, items: [{ item: refreshedCand }], reason: redirectedReason, confidence: decision.confidence })
                : duplicateComment({
                    pull: current.pull,
                    target: refreshedCand,
                    reason: redirectedReason,
                    closed: decision.closeCurrent,
                  }),
            } : {}),
          }
        } catch { /* try next fallback candidate */ }
      }
      return { verdict: 'accept', confidence: 'low', blocked: false, closeCurrent: false, addDuplicateLabel: false, related: [], reason: decision.reason }
    }
    // Never close an older open item in favor of a newer open item.
    if (liveState === 'open' && refreshedTarget.number > current.number) {
      const suffix = '当前条目创建更早，已保留为主跟踪单。'
      const reason = decision.reason
        ? (decision.reason.includes('主跟踪单') ? decision.reason : `${decision.reason}（${suffix}）`)
        : `与 #${refreshedTarget.number} 高度相关，${suffix}`
      return {
        verdict: 'related',
        confidence: decision.confidence,
        blocked: false,
        closeCurrent: false,
        addDuplicateLabel: false,
        related: [refreshedTarget],
        comment: relatedComment({ pull: current.pull, items: [{ item: refreshedTarget }], reason }),
        reason,
      }
    }

    if (decision.verdict === 'consolidate' && liveState !== 'open') {
      if (!current.pull && settings.autoCloseDuplicateIssue) {
        return {
          verdict: 'duplicate',
          confidence: decision.confidence,
          blocked: true,
          closeCurrent: true,
          addDuplicateLabel: true,
          target: refreshedTarget,
          related: [refreshedTarget],
          comment: duplicateComment({ pull: current.pull, target: refreshedTarget, reason: decision.reason, closed: true }),
          reason: decision.reason,
        }
      }
      return {
        verdict: 'related',
        confidence: decision.confidence,
        blocked: false,
        closeCurrent: false,
        addDuplicateLabel: false,
        related: [refreshedTarget],
        comment: relatedComment({ pull: current.pull, items: [{ item: refreshedTarget }], reason: decision.reason }),
        reason: decision.reason,
      }
    }
    return { ...decision, target: refreshedTarget }
  }

  /** Prunes any deleted/ghost items from a `related` decision before posting comments or raising a Maintainer draft. */
  private async verifyLiveRelated(
    forge: Forge,
    current: CorpusItem,
    decision: DedupDecision,
    allCandidates: readonly { readonly item: CorpusItem; readonly score: number }[] = [],
  ): Promise<DedupDecision> {
    const verified: CorpusItem[] = []
    const checked = new Set<string>([`${current.pull ? 'pull' : 'issue'}:${current.number}`])
    const tryList = [...decision.related, ...allCandidates.map(c => c.item)]
    for (const cand of tryList) {
      const k = `${cand.pull ? 'pull' : 'issue'}:${cand.number}`
      if (checked.has(k)) continue
      checked.add(k)
      try {
        const loaded = await forge.load(cand.number, cand.pull, this.signal)
        const refreshed: CorpusItem = {
          ...cand,
          title: loaded.title || cand.title,
          body: loaded.body ?? cand.body,
          state: loaded.state === 'open' ? 'open' : (cand.pull && loaded.merged ? 'merged' : 'closed'),
          labels: (loaded.labels ?? []).map(l => l.name),
        }
        this.sync.upsertItem(forge, refreshed)
        if (current.pull && refreshed.pull && refreshed.state !== 'open') continue
        verified.push(refreshed)
        if (verified.length >= Math.max(1, Math.min(decision.related.length, 3))) break
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? '')
        if (/\b404\b|\b410\b|not found/i.test(msg)) {
          this.corpus.deleteItem(forge.source, forge.repository, cand.pull, cand.number)
        } else {
          verified.push(cand)
          if (verified.length >= Math.max(1, Math.min(decision.related.length, 3))) break
        }
      }
    }
    if (!verified.length) {
      return { verdict: 'accept', confidence: 'low', blocked: false, closeCurrent: false, addDuplicateLabel: false, related: [], reason: decision.reason }
    }
    const reason = decision.reason || `检测到与历史单 #${verified[0]!.number} 疑似同根，供维护者审核确认。`
    return {
      ...decision,
      ...(decision.target ? { target: verified[0] } : {}),
      related: verified,
      comment: relatedComment({ pull: current.pull, items: verified.map(item => ({ item })), reason, confidence: decision.confidence }),
      reason,
    }
  }

  private async publishComment(forge: Forge, number: number, pull: boolean, comments: readonly ForgeComment[], text: string): Promise<void> {
    await publishMarkedComment({ forge, number, pull, comments, marker: DEDUP_MARKER, body: text, signal: this.signal })
  }

  private recordKey(source: ForgeSource, pull: boolean, number: number) {
    return source === 'gitcode' ? KV.gitcode.dedup(`${pull ? 'pull' : 'issue'}:${number}`) : KV.dedup.result(`${pull ? 'pull' : 'issue'}:${number}`)
  }
}
