import { matchesGlob } from 'node:path'
import { scenarioForge } from './automatic-write.ts'
import { reviewConclusion } from './dispatch-event-recorder.ts'
import type { PipelineEventInput } from '../analysis/corpus.ts'
import type { DecisionTargetBinding } from './policy-state-store.ts'
/** The state shown after a run. A posted review wins; a round cap with nothing left running waits for a maintainer. */
export function reviewProgress(posted: boolean, waiting: boolean, outcomes: readonly { status: string; reason?: string }[]): ReviewStatus['state'] {
  if (posted || outcomes.some(item => item.status === 'posted')) return 'posted'
  if (waiting && !outcomes.some(item => item.status === 'failed')) return 'waiting'
  if (outcomes.some(item => item.status === 'failed')) return 'failed'
  if (outcomes.length && outcomes.every(item => item.status === 'skipped' && item.reason === 'already-posted')) return 'posted'
  return 'skipped'
}

/** Schedules installed review agents for a pull request on GitHub or GitCode via the unified Forge contract. */
import type { Context } from '@deepseek-ai/cordis'
import type { Commands } from '../infra/commands.ts'
import { KV, type ReviewStatus } from '../kv.ts'
import type { Settings } from '../policy.ts'
import { ForgeRegistry, type Forge } from '../hosting/forge.ts'
import { GithubForge } from '../hosting/github-forge.ts'
import { GitcodeForge } from '../hosting/gitcode-forge.ts'
import { resolveReviewRosterFiles, selectRosterPaths } from '../hosting/roster.ts'
import { claudeBin, claudePrompt, claudeSections, discussionOf, profileRoutes, providerKey, providerRoute, runClaude } from '../plugins/review/claude.ts'
import { parseOwnership } from '../plugins/review/owners.ts'
import { inheritReviewModel, reviewRounds, type ReviewAgent, type ReviewCause, type ReviewModel, type ReviewPlan, type ReviewRegistry, type ReviewWhen } from '../plugins/review/registry.ts'
import { reviewRelay, reviewSummaryRelay, workflowRelay } from './notices.ts'
import { appliedReview } from '../plugins/review/settings.ts'
import { clientOf } from '../plugins/gitcode-watch/gitcode-channel.ts'
import type { Store } from './store.ts'

export interface ReviewRequestContext {
  readonly actor?: string
  readonly said?: string
}

/**
 * Loads a pull request through `ForgeRegistry` and asks `superagentReview` to comment on it.
 * GitHub and GitCode share one identical review pipeline: round cap, ownership coverage, resumed Claude Code sessions,
 * combined publishing, status recording, and deduplicated relays.
 */
export class ReviewDispatch {
  private readonly done = new Set<string>()
  private readonly inflight = new Set<string>()
  private readonly cursorLane = new Map<string, Promise<unknown>>()
  private readonly forges: ForgeRegistry
  constructor(private readonly ctx: Context, private readonly commands: () => Commands, private readonly signal: AbortSignal,
    private readonly log: (message: string) => void, private readonly settings: () => Settings,
    private readonly store: Pick<Store, 'get' | 'set'>, private readonly tell?: (id: string, text: string) => void,
    private readonly stateDir?: () => string, forges?: ForgeRegistry,
    private readonly policyDecide?: (req: { trigger: 'pr.review'; actorLogin: string; scenarioId: 'pr_incremental_review' }, opts?: DecisionTargetBinding & { readonly repoKey?: string; readonly targetLabel?: string }) => { readonly allowed: boolean; readonly reasonCode: string },
    private readonly hasPendingReviewDraft?: (source: 'github' | 'gitcode', number: number, headSha: string) => boolean,
    private readonly recordEvent?: (event: PipelineEventInput) => void,
    private readonly onReviewCompleted?: (info: {
      readonly source: 'github' | 'gitcode'
      readonly repo: string
      readonly number: number
      readonly headSha: string
      readonly authorLogin: string
      readonly title: string
      readonly outcome: 'approved' | 'changes_requested' | 'commented' | 'held_draft'
      readonly summary: string
      readonly comments: number
    }) => void) {
    this.forges = forges ?? new ForgeRegistry({
      github: () => new GithubForge(commands),
      gitcode: () => {
        const config = settings().sources.gitcode?.config
        const client = clientOf(config)
        const repository = typeof config?.repository === 'string' ? config.repository : ''
        const token = typeof config?.token === 'string' ? config.token : ''
        const login = typeof config?.login === 'string' ? config.login : ''
        return client ? new GitcodeForge(client, login, { repository, token }) : undefined
      },
    })
  }
  /** Starts a review when the saved rule includes `when`. Returns without waiting for the model. `source` defaults to GitHub. */
  pull(number: number, when: ReviewWhen, source = 'github'): void {
    this.start(number, when, false, source)
  }
  /** Starts a review because an allowed person @mentioned the account or approved startPrReview. Auto-review being off does not skip it. */
  request(number: number, source = 'github', replyContext?: ReviewRequestContext): void {
    this.start(number, 'requested', true, source, replyContext)
  }
  /** Runs an explicit review and returns the underlying promise so explicit mandate scopes propagate across async execution. */
  requestNow(number: number, source = 'github', replyContext?: ReviewRequestContext): Promise<void> {
    const review = this.ctx.get('superagentReview') as ReviewRegistry | undefined
    if (!review) return Promise.resolve()
    const saved = this.settings().review
    const sourceRoster = resolveReviewRosterFiles(this.settings(), source)
    const plan = appliedReview(review.installed(), saved, this.settings().policy.workflow.maintainersFile, sourceRoster)
    const asked = { ...plan, agents: plan.agents.map(agent => ({ ...agent, enabled: true })) }
    return this.run(review, number, 'requested', asked, saved.maxRounds, source, replyContext).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      this.log(`review of ${source} #${number} failed: ${message}`)
      this.note(number, '', 'failed', [{ id: '*', name: '*', status: 'failed', reason: message.slice(0, 240) }], source)
      this.record(source, number, 'failed', message)
      this.report(number, '', 'requested', [{ agentId: '*', status: 'failed', reason: message }], source)
    })
  }
  private start(number: number, when: ReviewCause, force: boolean, source = 'github', replyContext?: ReviewRequestContext): void {
    const review = this.ctx.get('superagentReview') as ReviewRegistry | undefined
    if (!review) return
    const saved = this.settings().review
    if (!force && (saved.enabled === false || (when === 'pr_bound' && saved.autoReviewOnOpen === false)
      || (when === 'head_advanced' && saved.incrementalReview === false))) return
    const sourceRoster = resolveReviewRosterFiles(this.settings(), source)
    const plan = appliedReview(review.installed(), saved, this.settings().policy.workflow.maintainersFile, sourceRoster)
    if (!force && !plan.rules.when.includes(when as ReviewWhen)) return
    const asked = force ? { ...plan, agents: plan.agents.map(agent => ({ ...agent, enabled: true })) } : plan
    const running = this.run(review, number, when, asked, saved.maxRounds, source, replyContext)
    void running.catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      this.log(`review of ${source} #${number} failed: ${message}`)
      this.note(number, '', 'failed', [{ id: '*', name: '*', status: 'failed', reason: message.slice(0, 240) }], source)
      this.record(source, number, 'failed', message)
      this.report(number, '', when, [{ agentId: '*', status: 'failed', reason: message }], source)
    })
  }
  private async replyRequestNotice(forge: Forge, number: number, message: string, replyContext?: ReviewRequestContext): Promise<void> {
    const quotedLine = replyContext?.said?.trim() ? `> ${replyContext.said.replace(/\s+/g, ' ').trim().slice(0, 180)}\n\n` : ''
    const body = `This is by an automated agent, not a human.\n\n${quotedLine}${message}\n\n<!-- dsh-superagent-delegation -->`
    await forge.comment(number, body, true, this.signal).catch(err =>
      this.log(`review request reply on ${forge.source} #${number} failed: ${err instanceof Error ? err.message : String(err)}`))
  }
  private async run(review: ReviewRegistry, number: number, when: ReviewCause, plan: ReviewPlan, maxRounds: number, source: string, replyContext?: ReviewRequestContext): Promise<void> {
    const forge = scenarioForge(this.forges.get(source), 'pr_incremental_review')
    if (!forge) return
    const pull = await forge.loadOpenPull(number, this.signal)
    if (!pull) return
    const shortSha = pull.head.slice(0, 7)
    const using = await this.inherit(plan)
    const scope = when === 'requested' ? 'requested' : 'auto'
    const token = `${source}:${scope}:${pull.number}:${pull.head}:${review.stamp(using)}:${maxRounds}`
    if (this.inflight.has(token)) {
      if (when === 'requested') {
        await this.replyRequestNotice(forge, number, `当前 PR 最新提交（\`${shortSha}\`）正在代码评审中，请稍候查看评审结果。`, replyContext)
      }
      return
    }
    if (this.done.has(token)) {
      if (when === 'requested') {
        await this.replyRequestNotice(
          forge,
          number,
          `当前 PR 最新提交（\`${shortSha}\`）已完成代码评审，自上次评审以来暂无新的提交变更，因此未重复执行评审。如需再次评审，请推送新的 commit 后再 @ 智能体，或直接查看上方已发布的评审意见。`,
          replyContext,
        )
      }
      return
    }
    const persistedKey = forge.source === 'gitcode' ? KV.gitcode.reviewStatus(String(number)) : KV.review.status(String(number))
    const persistedStatus = this.store.get(persistedKey)
    const pendingDraftExists = Boolean(this.hasPendingReviewDraft?.(forge.source, number, pull.head))
    if (pendingDraftExists) {
      if (when === 'requested') {
        await this.replyRequestNotice(
          forge,
          number,
          `当前 PR 最新提交（\`${shortSha}\`）的代码评审结果已生成并暂存在维护者「待决审批」队列中，等待维护者审订发布，未重复执行评审。`,
          replyContext,
        )
      }
      this.remember(token)
      return
    }
    if (when !== 'requested' && persistedStatus?.head === pull.head && (persistedStatus.state === 'posted' || persistedStatus.state === 'skipped')) {
      this.remember(token)
      return
    }
    if (when !== 'requested' && this.policyDecide) {
      const dec = this.policyDecide(
        { trigger: 'pr.review', actorLogin: pull.author || 'external', scenarioId: 'pr_incremental_review' },
        { repoKey: forge.repository, targetSource: forge.source, targetRepo: forge.repository, targetKind: 'pr', targetNumber: number, targetLabel: `${forge.source} !${number}` },
      )
      if (!dec.allowed) {
        this.log(`review of ${source} #${number} skipped by policy decision (${dec.reasonCode})`)
        return
      }
    }
    this.inflight.add(token)
    try {
      const { maxFiles, ignoreGlobs, checklist, strictMode } = this.settings().review
      const changed = await forge.pullFiles(number, this.signal)
      const files = changed.filter(file => !ignoreGlobs?.some(pattern => matchesGlob(file.filename, pattern)))
      if (changed.length && !files.length) {
        this.record(source, number, 'skipped', '全部变更文件已按仓库规范忽略')
        return
      }
      const body = [pull.body,
        ...(strictMode ? ['严格评审模式。逐项核查变更风险、边界条件和测试证据。'] : []),
        ...(checklist?.length ? ['仓库评审清单', ...checklist.map(line => '- ' + line)] : []),
        ...(files.length !== changed.length ? ['仅评审以下文件', ...files.map(file => file.filename)] : []),
      ].join('\n')
      if (maxFiles && files.length > maxFiles) {
        this.record(source, number, 'skipped', '超过单次自动评审文件上限，请维护者拆分或人工评审')
        return
      }
      const hist = await forge.reviewHistory(number, this.signal)
      const limited = await this.limit(forge, number, using, maxRounds, hist.markers)
      const capped = using.agents.some(agent => agent.enabled) && !limited.agents.some(agent => agent.enabled)
      const active = limited.agents.filter(agent => agent.enabled)
      if (active.length) this.note(number, pull.head, 'running', active.map(agent => ({ id: agent.id, name: agent.name, status: 'running' })), source)
      let reviewOutcome: 'approved' | 'changes_requested' | 'commented' | 'held_draft' | undefined
      let combined: { summary: string; comments: number } | undefined
      const outcomes = limited.agents.some(agent => agent.enabled) ? await review.schedule({
        when, number: pull.number, head: pull.head, title: pull.title, body, files,
        read: path => forge.readFile(path, pull.base, this.signal),
        markers: async () => hist.markers,
        history: async () => hist.history,
        cursor: agents => this.enqueue(`${source}:${number}`, () => this.claudeReview(forge, number, pull.head, pull.base, pull.title, body, agents, hist.discussion)),
        publish: async post => {
          const posted = await forge.publishReview(number, pull.head, post, files, this.signal)
          const content = `${post.summary}\n${post.body}`
          reviewOutcome = this.hasPendingReviewDraft?.(forge.source, number, pull.head) ? 'held_draft'
            : reviewConclusion(content)
          combined = { summary: post.summary, comments: posted }
        },
      }, this.signal, limited) : []
      this.remember(token)
      for (const outcome of outcomes) {
        if (outcome.status === 'failed') this.log(`review ${outcome.agentId} on ${forge.hostLabel} #${number} failed: ${outcome.reason ?? ''}`)
      }
      if (outcomes.length || capped || combined) this.note(number, pull.head, reviewProgress(Boolean(combined), capped, outcomes), outcomes.map(outcome => ({
        id: outcome.agentId, name: using.agents.find(agent => agent.id === outcome.agentId)?.name ?? outcome.agentId, status: outcome.status,
        ...(outcome.reason ? { reason: outcome.reason.slice(0, 240) } : {}),
      })), source)
      const failed = outcomes.some(outcome => outcome.status === 'failed')
      // already-posted is a replay, not a newly produced review.
      if (failed) this.record(source, number, 'failed', [combined?.summary,
        ...outcomes.filter(o => o.status === 'failed').map(o => `${o.agentId}: ${o.reason ?? '评审执行失败'}`)].filter(Boolean).join('; '))
      else if (combined && reviewOutcome) this.record(source, number, reviewOutcome, combined.summary)
      if (!combined || failed) this.report(number, pull.head, when, outcomes, source)
      if (combined) {
        this.summarize(number, pull.head, when, combined.summary, combined.comments, source)
        if (reviewOutcome && reviewOutcome !== 'held_draft') {
          try {
            this.onReviewCompleted?.({
              source: forge.source,
              repo: forge.repository,
              number,
              headSha: pull.head,
              authorLogin: pull.author ?? '',
              title: pull.title ?? '',
              outcome: reviewOutcome,
              summary: combined.summary,
              comments: combined.comments,
            })
          } catch { /* best-effort post-review hook */ }
        }
      }
      if (when === 'requested' && !combined && !failed) {
        if (capped) {
          await this.replyRequestNotice(
            forge,
            number,
            `当前 PR 自动评审已达到轮次上限（${maxRounds} 轮），未再重复评审，请由仓库维护者决定合入或关闭。`,
            replyContext,
          )
        } else if (outcomes.length > 0 && outcomes.every(item => item.status === 'skipped' && item.reason === 'already-posted')) {
          await this.replyRequestNotice(
            forge,
            number,
            `当前 PR 最新提交（\`${shortSha}\`）已完成代码评审，自上次评审以来暂无新的提交变更，因此未重复执行评审。如需再次评审，请推送新的 commit 后再 @ 智能体，或直接查看上方已发布的评审意见。`,
            replyContext,
          )
        } else if (outcomes.length === 0 || outcomes.every(item => item.status === 'skipped')) {
          await this.replyRequestNotice(
            forge,
            number,
            `当前 PR 最新提交（\`${shortSha}\`）无可新增评审的变更内容，未重复生成评审意见。如需再次评审，请推送新的 commit 后再 @ 智能体。`,
            replyContext,
          )
        }
      }
    } finally { this.inflight.delete(token) }
  }
  private record(source: string, number: number, outcome: string, detail: string): void {
    const forge = this.forges.get(source)
    if (!forge) return
    try { this.recordEvent?.({ source: forge.source, repo: forge.repository, plugin: 'review', kind: 'pull', number, outcome, blocked: outcome === 'changes_requested', savedWork: false, detail }) }
    catch (error) { this.log(`review event write failed: ${String(error)}`) }
  }
  /** A reviewer left on the DSH default uses the deployment's current default model, falling back to eval/executor role models. */
  private async inherit(plan: ReviewPlan): Promise<ReviewPlan> {
    if (!plan.agents.some(agent => agent.enabled && !agent.model)) return plan
    let fallback: ReviewModel | null = null
    try {
      const selected = (await this.ctx.sessionController?.modelCatalog?.())?.default
      if (selected?.provider && selected.model) fallback = { provider: selected.provider, model: selected.model,
        ...(selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}) }
    } catch (error) { this.log(`review default model is unavailable: ${error instanceof Error ? error.message : String(error)}`) }
    if (!fallback) {
      const role = this.settings().eval.model ?? this.settings().executor.model
      if (role) fallback = { provider: role.provider, model: role.model, ...(role.reasoningEffort ? { reasoningEffort: role.reasoningEffort } : {}) }
    }
    return { ...plan, agents: plan.agents.map(agent => inheritReviewModel(agent, fallback)) }
  }
  private async limit(forge: Forge, number: number, plan: ReviewPlan, maxRounds: number, bodies: readonly string[]): Promise<ReviewPlan> {
    const agents = plan.agents.map(agent => agent.enabled && reviewRounds(bodies, agent.id) >= maxRounds ? { ...agent, enabled: false } : agent)
    if (plan.agents.some(agent => agent.enabled) && !agents.some(agent => agent.enabled)) await this.askMaintainer(forge, number, plan, maxRounds)
    return { ...plan, agents }
  }
  private async askMaintainer(forge: Forge, number: number, plan: ReviewPlan, maxRounds: number): Promise<void> {
    const record = forge.source === 'gitcode' ? KV.gitcode.reviewLimit(String(number)) : KV.review.limit(String(number))
    if (this.store.get(record)) return
    const rosterPaths = selectRosterPaths(plan.rules.ownership, plan.rules)
    const texts = await Promise.all(rosterPaths.map(path => forge.maintainers(path, this.signal).catch(() => '')))
    const seen = new Set<string>()
    const people: string[] = []
    for (const text of texts) {
      for (const person of parseOwnership(text).people) {
        const key = person.toLowerCase()
        if (!seen.has(key)) { seen.add(key); people.push(person) }
      }
    }
    const who = people.map(person => `@${person}`).join(' ')
    const rosterLabel = plan.rules.ownership === 'owners' ? 'OWNERS' : plan.rules.ownership === 'maintainers' ? 'MAINTAINERS' : 'OWNERS / MAINTAINERS'
    const line = people.length
      ? `自动评审已经进行了 ${maxRounds} 轮，仍未合入。请 ${who} 决定合入或关闭这条 PR。`
      : `自动评审已经进行了 ${maxRounds} 轮，仍未合入。请仓库的 ${rosterLabel} 决定合入或关闭这条 PR。`
    await forge.comment(number, `This is by an automated agent, not a human.\n\n${line}`, true, this.signal)
    this.store.set(record, { number })
    const relay = workflowRelay(number, 'review_limit', { place: 'pull', rounds: maxRounds, ...(people.length ? { login: people.join(',') } : {}) }, forge.source)
    this.tell?.(relay.id, relay.text)
  }
  /** One checkout per pull request. The three agent sessions resume independently on the next head. */
  private enqueue<T>(lane: string, task: () => Promise<T>): Promise<T> {
    const prior = this.cursorLane.get(lane) ?? Promise.resolve()
    const run = prior.then(task, task)
    this.cursorLane.set(lane, run.then(() => undefined, () => undefined))
    return run
  }
  private async claudeReview(forge: Forge, number: number, head: string, base: string, title: string, body: string, agents: readonly ReviewAgent[], discussionBodies: readonly string[]): Promise<{ id: string; text?: string; error?: string }[]> {
    const root = this.stateDir ? this.stateDir() : this.commands().deployment.stateDir
    const dir = await forge.prepareReviewWorktree(root, number, head, this.settings().executor.prepare, this.signal)
    const discussion = discussionOf(discussionBodies)
    const routes = profileRoutes()
    return Promise.all(agents.map(agent => this.claudeAgent(number, head, base, title, body, agent, discussion, dir, routes, forge.source)))
  }
  /** One agent's session. A failure here leaves the other agents' sessions running. */
  private async claudeAgent(number: number, head: string, base: string, title: string, body: string, agent: ReviewAgent, discussion: string, dir: string, routes: unknown, source = 'github'): Promise<{ id: string; text?: string; error?: string }> {
    try {
      const chosen = agent.model
      if (!chosen) throw new Error('The review has no model')
      const route = providerRoute(routes, chosen.provider)
      if (!route) throw new Error(`The review provider ${chosen.provider} has no endpoint`)
      const apiKey = providerKey(route.apiKeyEnv)
      if (!apiKey) throw new Error(`The review provider ${chosen.provider} has no API key`)
      const chat = source === 'gitcode' ? KV.gitcode.reviewChat(String(number), agent.id) : KV.review.chat(String(number), agent.id)
      const saved = this.store.get(chat)
      const prompt = claudePrompt({ number, head, base, title, body, agents: [agent], resumed: Boolean(saved?.id), previousHead: saved?.head, discussion })
      const result = await runClaude({ bin: claudeBin(), workspace: dir, sessionId: saved?.id, prompt, model: chosen.model, baseURL: route.baseURL, apiKey, signal: this.signal })
      this.store.set(chat, { id: result.sessionId, head })
      const text = claudeSections(result.text, [agent.id])[0]?.text
      return text ? { id: agent.id, text } : { id: agent.id, error: 'empty' }
    } catch (error) {
      return { id: agent.id, error: error instanceof Error ? error.message : String(error) }
    }
  }
  /** Records the review the Execution page shows. A later note for the same pull request replaces it. */
  private note(number: number, head: string, state: ReviewStatus['state'], agents: ReviewStatus['agents'], source = 'github'): void {
    const key = source === 'gitcode' ? KV.gitcode.reviewStatus(String(number)) : KV.review.status(String(number))
    this.store.set(key, { number, head, at: new Date().toISOString(), state, agents })
  }
  private report(number: number, head: string, when: string, outcomes: Parameters<typeof reviewRelay>[3], source = 'github'): void {
    this.deliver(number, 'report', reviewRelay(number, head, when, outcomes, source), source)
  }
  private summarize(number: number, head: string, when: string, summary: string, comments: number, source = 'github'): void {
    this.deliver(number, 'summary', reviewSummaryRelay(number, head, when, summary, comments, source), source)
  }
  /** Sends one progress relay. The same text for this pull request is kept and not sent again. */
  private deliver(number: number, kind: 'report' | 'summary', relay: { id: string; text: string }, source = 'github'): void {
    const record = source === 'gitcode' ? KV.gitcode.reviewReported(String(number)) : KV.review.reported(String(number))
    const saved = this.store.get(record)
    if (saved?.[kind] === relay.id) return
    this.store.set(record, { ...saved, [kind]: relay.id })
    this.tell?.(relay.id, relay.text)
  }
  private remember(token: string): void {
    this.done.add(token)
    if (this.done.size <= 500) return
    const oldest = this.done.values().next().value
    if (oldest) this.done.delete(oldest)
  }
}
