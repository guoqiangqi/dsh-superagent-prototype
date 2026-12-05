/** Schedules the intake-dedup plugin before Issue Check / Triage and before PR Triage / Review across GitHub and GitCode. */
import type { Context } from '@deepseek-ai/cordis'
import { resolveAnalysisModel } from '../analysis/judge.ts'
import { retrieveCandidates, type CorpusItem } from '../analysis/retrieve.ts'
import { ForgeRegistry, type Forge, type ForgeComment, type ForgeSource } from '../hosting/forge.ts'
import { GithubForge } from '../hosting/github-forge.ts'
import type { Commands } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import type { Settings } from '../policy.ts'
import { DEDUP_MARKER } from '../plugins/intake-dedup/comment.ts'
import { decideDedup, dedupPrompt, parseDedupJudgment, type DedupVerdict } from '../plugins/intake-dedup/decide.ts'
import type { IntakeDedup } from '../plugins/intake-dedup/plugin.ts'
import type { DedupSettings } from '../plugins/intake-dedup/settings.ts'
import { dedupRelay } from './notices.ts'
import type { Store } from './store.ts'

const OVERRIDE_LABEL = 'dedup-override'
const CORPUS_TTL_MS = 60_000

export interface DedupRunOutcome {
  verdict: DedupVerdict
  blocked: boolean
  target?: number
}

/**
 * Runs pre-intake duplicate & relation analysis for one GitHub or GitCode Issue or PR.
 * Uses coarse multi-signal retrieval (`src/analysis/retrieve.ts`) first, calling the LLM only when candidates match.
 * Returns `{ blocked: true }` when the item was closed or marked duplicate and should not enter downstream checks/review.
 */
export class DedupDispatch {
  private readonly running = new Set<string>()
  private readonly corpusCache = new Map<string, { at: number; items: CorpusItem[] }>()
  private readonly forges: ForgeRegistry

  constructor(
    private readonly ctx: Context,
    commands: () => Commands,
    private readonly store: Pick<Store, 'get' | 'set'>,
    private readonly settings: () => Settings,
    private readonly signal: AbortSignal,
    private readonly log: (message: string) => void,
    private readonly tell?: (id: string, text: string) => void,
    forges?: ForgeRegistry,
  ) {
    this.forges = forges ?? new ForgeRegistry({ github: () => new GithubForge(commands) })
  }

  /** Evaluates Issue or PR `number` on `source`. Fails open (`blocked: false`) when disabled or on transient error. */
  async run(number: number, pull: boolean, source: ForgeSource = 'github'): Promise<DedupRunOutcome> {
    const config = this.settings().dedup
    if (!config.enabled) return { verdict: 'accept', blocked: false }
    const lockKey = `${source}:${pull ? 'pull' : 'issue'}:${number}`
    if (this.running.has(lockKey)) return { verdict: 'accept', blocked: false }
    const forge = this.forges.get(source)
    if (!forge || !forge.listRecent) return { verdict: 'accept', blocked: false }
    this.running.add(lockKey)
    try { return await this.once(forge, number, pull, config) }
    catch (error) {
      this.log(`intake-dedup ${source} ${pull ? 'PR' : 'issue'} #${number} failed: ${error instanceof Error ? error.message : String(error)}`)
      return { verdict: 'accept', blocked: false }
    } finally { this.running.delete(lockKey) }
  }

  private async once(forge: Forge, number: number, pull: boolean, config: DedupSettings): Promise<DedupRunOutcome> {
    const item = await forge.load(number, pull, this.signal)
    if (item.state !== 'open') return { verdict: 'accept', blocked: false }
    const labels = (item.labels ?? []).map(label => label.name)
    if (labels.some(name => name.toLowerCase() === OVERRIDE_LABEL)) return { verdict: 'accept', blocked: false }

    const key = this.recordKey(forge.source, pull, number)
    const fingerprint = `${item.title}\n${item.body ?? ''}\n${item.head?.sha ?? ''}`
    const prior = this.store.get(key)
    if (prior?.fingerprint === fingerprint) {
      return { verdict: prior.verdict as DedupVerdict, blocked: prior.blocked, ...(prior.target ? { target: prior.target } : {}) }
    }
    // If we already closed this item once and a human reopened it, do not auto-close it again.
    const reopenedAfterClose = Boolean(prior?.closed)

    const paths = pull ? await forge.changedPaths(number, this.signal).catch(() => []) : []
    const current: CorpusItem = {
      number, pull, title: item.title, body: item.body ?? '', state: 'open',
      author: item.user.login, labels, ...(paths.length ? { changedPaths: paths } : {}),
    }
    const corpus = await this.recentCorpus(forge, config.lookbackLimit)
    const candidates = retrieveCandidates(current, corpus)
    if (!candidates.length) {
      this.store.set(key, { fingerprint, verdict: 'accept', blocked: false })
      return { verdict: 'accept', blocked: false }
    }

    const dedupPlugin = this.ctx.get('superagentDedup') as IntakeDedup | undefined
    const model = dedupPlugin ? await resolveAnalysisModel(this.ctx, config.model, this.settings, this.log) : null
    if (!dedupPlugin || !model) {
      this.store.set(key, { fingerprint, verdict: 'accept', blocked: false })
      return { verdict: 'accept', blocked: false }
    }

    const raw = await dedupPlugin.analyze(model, dedupPrompt(current, candidates), this.signal)
    const judgment = parseDedupJudgment(raw, number, candidates)
    const effectiveConfig: DedupSettings = reopenedAfterClose
      ? { ...config, autoCloseDuplicateIssue: false, autoConsolidateIssue: false, autoCloseDuplicatePull: false }
      : config
    const decision = decideDedup({ current, candidates, judgment, settings: effectiveConfig })

    if (decision.addDuplicateLabel && !pull) {
      await forge.setLabels(number, config.duplicateLabel, '', this.signal).catch(err =>
        this.log(`dedup label ${forge.source} #${number} failed: ${err instanceof Error ? err.message : String(err)}`))
    }
    if (decision.targetComment && decision.target) {
      await forge.comment(decision.target.number, decision.targetComment, decision.target.pull, this.signal).catch(err =>
        this.log(`dedup target comment #${decision.target!.number} failed: ${err instanceof Error ? err.message : String(err)}`))
    }
    if (decision.comment) {
      const comments = await forge.comments(number, pull, this.signal).catch(() => [] as ForgeComment[])
      await this.publishComment(forge, number, pull, comments, decision.comment)
    }
    if (decision.closeCurrent) {
      if (pull) await forge.closePull(number, this.signal)
      else await forge.closeIssue(number, 'not_planned', this.signal)
    }

    const targetNumber = decision.target?.number
    this.store.set(key, {
      fingerprint, verdict: decision.verdict, blocked: decision.blocked,
      ...(decision.closeCurrent ? { closed: true } : prior?.closed ? { closed: true } : {}),
      ...(targetNumber ? { target: targetNumber } : {}),
    })
    if (decision.verdict !== 'accept') {
      const relay = dedupRelay({
        source: forge.source, number, pull, verdict: decision.verdict, blocked: decision.blocked, closed: decision.closeCurrent,
        ...(targetNumber ? { target: targetNumber } : {}),
        related: decision.related.map(r => r.number),
        reason: decision.reason,
      })
      this.tell?.(relay.id, relay.text)
    }
    return { verdict: decision.verdict, blocked: decision.blocked, ...(targetNumber ? { target: targetNumber } : {}) }
  }

  private async recentCorpus(forge: Forge, limit: number): Promise<CorpusItem[]> {
    const cacheKey = `${forge.source}:${forge.repository}:${limit}`
    const cached = this.corpusCache.get(cacheKey)
    if (cached && Date.now() - cached.at < CORPUS_TTL_MS) return cached.items
    const items = await forge.listRecent!(limit, this.signal)
    this.corpusCache.set(cacheKey, { at: Date.now(), items })
    return items
  }

  private async publishComment(forge: Forge, number: number, pull: boolean, comments: readonly ForgeComment[], text: string): Promise<void> {
    const ours = comments.filter(comment => comment.text.includes(DEDUP_MARKER))
    const latest = ours.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '')).at(-1)
    const newer = Boolean(latest) && comments.some(c => c.id !== latest!.id && (c.at ?? '') > (latest!.at ?? ''))
    if (latest && !newer) await forge.updateComment(latest.rawId ?? latest.id, text, pull, this.signal)
    else await forge.comment(number, text, pull, this.signal)
  }

  private recordKey(source: ForgeSource, pull: boolean, number: number) {
    return source === 'gitcode' ? KV.gitcode.dedup(`${pull ? 'pull' : 'issue'}:${number}`) : KV.dedup.result(`${pull ? 'pull' : 'issue'}:${number}`)
  }
}
