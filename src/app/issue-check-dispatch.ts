import { scenarioForge } from './automatic-write.ts'
import type { PipelineEventInput } from '../analysis/corpus.ts'
import type { DecisionTargetBinding } from './policy-state-store.ts'
/** Runs the issue-check plugin for one GitHub or GitCode issue and writes the comment and labels via ForgeRegistry. */
import type { Context } from '@deepseek-ai/cordis'
import type { Commands } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import type { Settings } from '../policy.ts'
import { ForgeRegistry, publishMarkedComment, type Forge, type ForgeComment, type ForgeSource } from '../hosting/forge.ts'
import { GithubForge } from '../hosting/github-forge.ts'
import { CHECK_MARKER, analysisOf, buildSnapshot, decide, issueCheckPrompt, overlaySnapshot, type Analysis } from '../plugins/issue-check/decide.ts'
import type { IssueCheck } from '../plugins/issue-check/plugin.ts'
import type { IssueCheckSettings } from '../plugins/issue-check/settings.ts'
import { parseTemplateFile, type IssueTemplate } from '../plugins/issue-check/templates.ts'
import { issueCheckRelay } from './notices.ts'
import type { Store } from './store.ts'

const DISCLOSURE = 'This is by an automated agent, not a human.'
/** Bump when a stored pass must be checked again. Older fingerprints are not treated as current. */
const CHECK_REVISION = '2'
const TEMPLATE_CACHE_TTL_MS = 5 * 60_000
const TRANSIENT_RETRY_DELAYS_MS = [30_000, 65_000, 90_000] as const

function isTransientForgeError(message: string): boolean {
  return /\b429\b|too large|rate limit|timeout|timed out|\b50[0234]\b|ECONNRESET|ETIMEDOUT|fetch failed/i.test(message)
}

/**
 * Scans an issue on GitHub or GitCode when its title or body changes, reminds the author, and keeps the pass and fail labels in step.
 * Supports startup stale-fingerprint refresh, pending relay replay, template caching, transient-error retry, and per-source concurrency deduplication.
 */
export class IssueCheckDispatch {
  private readonly running = new Set<string>()
  private readonly templateCache = new Map<string, { readonly at: number; readonly templates: readonly IssueTemplate[] }>()
  private readonly retryTimers = new Map<string, { readonly attempts: number; readonly timer: ReturnType<typeof setTimeout> }>()
  private readonly forges: ForgeRegistry
  constructor(private readonly ctx: Context, commands: () => Commands,
    private readonly store: Pick<Store, 'get' | 'set' | 'keys'>, private readonly settings: () => Settings,
    private readonly signal: AbortSignal, private readonly log: (message: string) => void,
    private readonly tell?: (id: string, text: string) => void, forges?: ForgeRegistry,
    private readonly policyDecide?: (req: { trigger: 'issue.opened'; actorLogin: string; scenarioId: 'issue_missing_info' }, opts?: DecisionTargetBinding & { readonly repoKey?: string; readonly targetLabel?: string }) => { readonly allowed: boolean; readonly reasonCode: string },
    private readonly recordEvent?: (event: PipelineEventInput) => void,
    private readonly onTransientRetry?: (number: number, source: ForgeSource) => Promise<void>) {
    this.forges = forges ?? new ForgeRegistry({ github: () => new GithubForge(commands) })
    this.signal.addEventListener('abort', () => {
      for (const entry of this.retryTimers.values()) clearTimeout(entry.timer)
      this.retryTimers.clear()
    }, { once: true })
  }
  /** Re-checks stored results from older revisions across all configured code hosts. */
  async refresh(): Promise<void> {
    if (!this.settings().issueCheck.enabled) return
    for (let attempt = 0; attempt < 6 && this.stale().length; attempt++) {
      for (const { source, number } of this.stale()) await this.run(number, true, source)
      if (!this.stale().length) return
      await new Promise(resolve => setTimeout(resolve, 3_000))
    }
  }
  private stale(): { source: ForgeSource; number: number }[] {
    const sources: ForgeSource[] = ['github', 'gitcode']
    return sources.flatMap(source => {
      if (!this.forges.get(source)) return []
      const family = this.resultFamily(source)
      return this.store.keys(family.prefix).flatMap(name => {
        const number = Number(name.slice(family.prefix.length))
        if (!Number.isInteger(number) || number <= 0) return []
        const prior = this.store.get(family(String(number)))
        return prior && !prior.fingerprint.startsWith(`${CHECK_REVISION}\n`) ? [{ source, number }] : []
      })
    })
  }
  /** Sends stored results the main Session has not heard across both GitHub and GitCode. */
  pending(): void {
    if (!this.settings().issueCheck.enabled) return
    for (const source of ['github', 'gitcode'] as const) {
      const family = this.resultFamily(source)
      for (const name of this.store.keys(family.prefix)) {
        const number = Number(name.slice(family.prefix.length))
        const prior = Number.isInteger(number) ? this.store.get(family(String(number))) : undefined
        if (prior) this.report(number, prior.status, prior.passed, undefined, undefined, true, source)
      }
    }
  }
  /** Checks issue `number` on `source` unless the switch is off, the issue is closed, or the text is unchanged. */
  async run(number: number, quiet = false, source: ForgeSource = 'github', forceRecheck = false): Promise<void> {
    const config = this.settings().issueCheck
    const lockKey = `${source}:${number}`
    if (!config.enabled || this.running.has(lockKey)) return
    const forge = scenarioForge(this.forges.get(source), 'issue_missing_info')
    if (!forge) return
    this.running.add(lockKey)
    try {
      await this.once(forge, number, config, forceRecheck)
      const pendingRetry = this.retryTimers.get(lockKey)
      if (pendingRetry) {
        clearTimeout(pendingRetry.timer)
        this.retryTimers.delete(lockKey)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.log(`issue check ${source} #${number} failed: ${message}`)
      if (!quiet) this.report(number, 'failed', false, undefined, message, false, source)
      if (isTransientForgeError(message) && !this.signal.aborted) {
        this.scheduleTransientRetry(number, source)
      }
    }
    finally { this.running.delete(lockKey) }
  }
  private scheduleTransientRetry(number: number, source: ForgeSource): void {
    const lockKey = `${source}:${number}`
    const prev = this.retryTimers.get(lockKey)
    const attempt = (prev?.attempts ?? 0) + 1
    if (attempt > TRANSIENT_RETRY_DELAYS_MS.length) return
    if (prev) clearTimeout(prev.timer)
    const delayMs = TRANSIENT_RETRY_DELAYS_MS[attempt - 1]!
    this.log(`issue check ${source} #${number}: scheduling transient retry #${attempt} in ${Math.round(delayMs / 1000)}s`)
    const timer = setTimeout(() => {
      if (this.signal.aborted) return
      const current = this.retryTimers.get(lockKey)
      if (current?.timer !== timer) return
      this.retryTimers.delete(lockKey)
      const runner = this.onTransientRetry
        ? this.onTransientRetry(number, source)
        : this.run(number, false, source)
      void runner.catch(err => this.log(`issue check transient retry ${source} #${number} failed: ${err instanceof Error ? err.message : String(err)}`))
    }, delayMs)
    timer.unref?.()
    this.retryTimers.set(lockKey, { attempts: attempt, timer })
  }
  private async once(forge: Forge, number: number, config: IssueCheckSettings, forceRecheck: boolean): Promise<void> {
    const resultKey = this.resultFamily(forge.source)(String(number))
    const issue = await forge.load(number, false, this.signal)
    const prior = forceRecheck ? undefined : this.store.get(resultKey)
    if (issue.pullRequest || issue.state !== 'open') {
      if (prior && !prior.fingerprint.startsWith(`${CHECK_REVISION}\n`)) this.store.set(resultKey, { ...prior, fingerprint: `${CHECK_REVISION}\n${prior.fingerprint}` })
      return
    }
    const title = issue.title, body = issue.body ?? ''
    const sections = config.requiredSections ?? []
    const fingerprint = `${CHECK_REVISION}\n${sections.length ? JSON.stringify(sections) + '\n' : ''}${title}\n${body}`
    if (prior?.fingerprint === fingerprint) {
      this.report(number, prior.status, prior.passed, undefined, undefined, true, forge.source)
      return
    }
    if (this.policyDecide) {
      const dec = this.policyDecide(
        { trigger: 'issue.opened', actorLogin: issue.user?.login || 'external', scenarioId: 'issue_missing_info' },
        { repoKey: forge.repository, targetSource: forge.source, targetRepo: forge.repository, targetKind: 'issue', targetNumber: number, targetLabel: `${forge.source} #${number}` },
      )
      if (!dec.allowed) {
        this.log(`issue check ${forge.source} #${number} skipped by policy decision (${dec.reasonCode})`)
        return
      }
    }
    const templates = await this.templates(forge)
    const comments = await forge.comments(number, false, this.signal)
    const previouslyCommented = comments.some(comment => comment.text.includes(CHECK_MARKER))
    let analysis = overlaySnapshot(await this.analysis(config, title, body, templates), prior?.snapshot, templates, body)
    let decision = decide({ title, body, templates, analysis, previouslyCommented })
    if (decision.retry) {
      analysis = overlaySnapshot(await this.analysis(config, title, body, templates), prior?.snapshot, templates, body)
      decision = analysis ? decide({ title, body, templates, analysis, previouslyCommented }) : decision
    }
    if (decision.retry) throw new Error('the model called the selected template wrong and named that same template')
    const headings = body.split(/\r?\n/).map(line => line.replace(/^\s*#+\s*/, '').trim().toLowerCase())
    const missing = sections.filter(name => !headings.includes(name.toLowerCase()))
    if (missing.length) {
      decision = { passed: false, status: 'no_match', text: CHECK_MARKER + '\n请补充以下章节：' + missing.join('、') }
    }
    await forge.setLabels(number, decision.passed ? config.passedLabel : config.failedLabel, decision.passed ? config.failedLabel : config.passedLabel, this.signal)
    if (decision.text && config.autoComment !== false) await this.publish(forge, number, comments, decision.text)
    const activeTemplate = analysis?.templateName ? templates.find(item => item.name === analysis.templateName) : undefined
    const snapshot = buildSnapshot(activeTemplate, body, analysis)
    this.store.set(resultKey, { fingerprint, passed: decision.passed, status: decision.status, ...(snapshot ? { snapshot } : {}) })
    // Record the completed check once; replay and failed publication never create a success event.
    try { this.recordEvent?.({ source: forge.source, repo: forge.repository, plugin: 'issue-check', kind: 'issue', number, outcome: decision.passed ? 'passed' : 'blocked', blocked: !decision.passed, savedWork: false, detail: decision.text || decision.status }) }
    catch (error) { this.log(`issue check event write failed: ${String(error)}`) }
    this.report(number, decision.status, decision.passed, decision.text, undefined, false, forge.source, analysis?.maintainer ?? undefined)
  }
  private async templates(forge: Forge): Promise<IssueTemplate[]> {
    const cacheKey = `${forge.source}:${forge.repository.toLowerCase()}`
    const now = Date.now()
    const cached = this.templateCache.get(cacheKey)
    if (cached && now - cached.at < TEMPLATE_CACHE_TTL_MS) {
      return [...cached.templates]
    }
    const dirs = forge.source === 'gitcode' ? ['.gitcode/ISSUE_TEMPLATE', '.github/ISSUE_TEMPLATE'] : ['.github/ISSUE_TEMPLATE']
    let lastError: unknown
    for (const dir of dirs) {
      let listed: readonly { name: string; path: string; type: string }[]
      try {
        listed = await forge.listDirectory(dir, undefined, this.signal)
      } catch (error) {
        lastError = error
        continue
      }
      const files = listed.filter(item => item.type === 'file' && /\.(ya?ml|md)$/i.test(item.name) && !/^config\.ya?ml$/i.test(item.name))
      if (!files.length) continue
      const parsed = await Promise.all(files.map(async file => {
        try {
          const text = await forge.readFile(file.path, undefined, this.signal)
          return text ? parseTemplateFile(file.name, text) : undefined
        } catch (error) {
          this.log(`issue template ${file.path} skipped: ${error instanceof Error ? error.message : String(error)}`)
          return undefined
        }
      }))
      const valid = parsed.filter((item): item is IssueTemplate => !!item)
      if (valid.length) {
        this.templateCache.set(cacheKey, { at: now, templates: valid })
        return valid
      }
    }
    if (lastError) {
      if (cached) {
        this.log(`issue template fetch failed for ${cacheKey}, reusing cached templates: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
        return [...cached.templates]
      }
      throw lastError
    }
    return []
  }
  private async resolveModel(config: IssueCheckSettings): Promise<{ provider: string; model: string } | null> {
    if (config.model) return { provider: config.model.provider, model: config.model.model }
    try {
      const selected = (await this.ctx.sessionController?.modelCatalog?.())?.default
      if (selected?.provider && selected.model) return { provider: selected.provider, model: selected.model }
    } catch (error) {
      this.log(`issue check default model is unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
    const role = this.settings().eval.model ?? this.settings().executor.model
    return role ? { provider: role.provider, model: role.model } : null
  }
  private async analysis(config: IssueCheckSettings, title: string, body: string, templates: readonly IssueTemplate[]): Promise<Analysis | null> {
    const checker = this.ctx.get('superagentIssueCheck') as IssueCheck | undefined
    if (!checker) return null
    const model = await this.resolveModel(config)
    if (!model) return null
    try { return analysisOf(await checker.analyze(model, issueCheckPrompt(title, body, templates), this.signal), templates, body) }
    catch (error) { this.log(`issue check model failed: ${error instanceof Error ? error.message : String(error)}`); return null }
  }
  private async publish(forge: Forge, number: number, comments: readonly ForgeComment[], text: string): Promise<void> {
    await publishMarkedComment({ forge, number, pull: false, comments, marker: CHECK_MARKER, body: text, signal: this.signal })
  }
  private resultFamily(source: ForgeSource) { return source === 'gitcode' ? KV.gitcode.check : KV.issueCheck.result }
  private relayFamily(source: ForgeSource) { return source === 'gitcode' ? KV.gitcode.checkRelay : KV.issueCheck.relay }
  private report(number: number, status: string, passed: boolean, comment?: string, error?: string, replay = false, source: ForgeSource = 'github', maintainer?: string): void {
    const shown = comment?.replace(DISCLOSURE, '').replace(CHECK_MARKER, '').trim()
    const relay = issueCheckRelay(number, status, passed, shown, error, source, maintainer)
    const record = this.relayFamily(source)(String(number))
    const sent = this.store.get(record)
    if (sent === relay.id || (replay && sent)) return
    this.store.set(record, relay.id)
    this.tell?.(relay.id, relay.text)
  }
}
