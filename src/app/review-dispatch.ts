/** The state shown after a run. A posted review wins; a round cap with nothing left running waits for a maintainer. */
export function reviewProgress(posted: boolean, waiting: boolean, outcomes: readonly { status: string; reason?: string }[]): ReviewStatus['state'] {
  if (posted || outcomes.some(item => item.status === 'posted')) return 'posted'
  if (waiting && !outcomes.some(item => item.status === 'failed')) return 'waiting'
  if (outcomes.some(item => item.status === 'failed')) return 'failed'
  if (outcomes.length && outcomes.every(item => item.status === 'skipped' && item.reason === 'already-posted')) return 'posted'
  return 'skipped'
}

/** Schedules installed review agents for a pull request. The main Session and workers do not review. */
import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { z } from 'zod'
import { CliError } from '../infra/commands.ts'
import type { Commands } from '../infra/commands.ts'
import { KV, type ReviewStatus } from '../kv.ts'
import type { Settings } from '../policy.ts'
import { claudeBin, claudePrompt, claudeSections, discussionOf, profileRoutes, providerKey, providerRoute, reviewRepo, reviewWorktree, runClaude } from '../review/claude.ts'
import { parseOwnership } from '../review/owners.ts'
import { earlierReviews } from '../review/format.ts'
import { inheritReviewModel, reviewRounds, type ReviewAgent, type ReviewCause, type ReviewModel, type ReviewPlan, type ReviewRegistry, type ReviewWhen } from '../review/registry.ts'
import { reviewRelay, reviewSummaryRelay } from './notices.ts'
import { appliedReview } from '../review/settings.ts'
import type { Store } from './store.ts'

const PullSchema = z.object({
  number: z.number().int().positive(), title: z.string().optional(), body: z.string().nullish(), state: z.string(),
  head: z.object({ sha: z.string() }), base: z.object({ sha: z.string() }),
})
const FileSchema = z.object({ filename: z.string(), status: z.string(), patch: z.string().optional() })
const ReviewSchema = z.object({ id: z.number().int().optional(), body: z.string().nullish(), commit_id: z.string().optional() })
const CommentSchema = z.object({ pull_request_review_id: z.number().int().optional(), path: z.string(), line: z.number().int().nullish(), body: z.string().nullish() })

/**
 * Loads a pull request and asks `superagentReview` to comment on it.
 * A head already attempted under the current agent configuration is not loaded again for the same cause.
 * An identical progress relay is not sent to the main Session again.
 * The main Session starts one when an allowed person @mentions the account; it does not write the review.
 */
export class ReviewDispatch {
  private readonly done = new Set<string>()
  private readonly inflight = new Set<string>()
  private readonly cursorLane = new Map<number, Promise<unknown>>()
  constructor(private readonly ctx: Context, private readonly commands: () => Commands, private readonly signal: AbortSignal,
    private readonly log: (message: string) => void, private readonly settings: () => Settings,
    private readonly store: Pick<Store, 'get' | 'set'>, private readonly tell?: (id: string, text: string) => void) {}
  /** Starts a review when the saved rule includes `when`. Returns without waiting for the model. */
  pull(number: number, when: ReviewWhen): void {
    this.start(number, when, false)
  }
  /** Starts a review because an allowed person @mentioned the account. Auto-review being off does not skip it. */
  request(number: number): void {
    this.start(number, 'requested', true)
  }
  private start(number: number, when: ReviewCause, force: boolean): void {
    const review = this.ctx.get('superagentReview') as ReviewRegistry | undefined
    if (!review) return
    const saved = this.settings().review
    const plan = appliedReview(review.installed(), saved)
    if (!force && !plan.rules.when.includes(when as ReviewWhen)) return
    const asked = force ? { ...plan, agents: plan.agents.map(agent => ({ ...agent, enabled: true })) } : plan
    void this.run(review, number, when, asked, saved.maxRounds).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      this.log(`review of #${number} failed: ${message}`)
      this.note(number, '', 'failed', [{ id: '*', name: '*', status: 'failed', reason: message.slice(0, 240) }])
      this.report(number, '', when, [{ agentId: '*', status: 'failed', reason: message }])
    })
  }
  private async run(review: ReviewRegistry, number: number, when: ReviewCause, plan: ReviewPlan, maxRounds: number): Promise<void> {
    const commands = this.commands()
    const pull = await commands.api(PullSchema, `pulls/${number}`)
    if (pull.state !== 'open') return
    const using = await this.inherit(plan)
    const token = `${when}:${pull.number}:${pull.head.sha}:${review.stamp(using)}:${maxRounds}`
    if (this.done.has(token) || this.inflight.has(token)) return
    this.inflight.add(token)
    try {
      const files = await commands.pages(FileSchema, `pulls/${number}/files?per_page=100`)
      const listed = await commands.pages(ReviewSchema, `pulls/${number}/reviews?per_page=100`)
      const limited = await this.limit(commands, number, using, maxRounds, listed.map(item => item.body ?? ''))
      const capped = using.agents.some(agent => agent.enabled) && !limited.agents.some(agent => agent.enabled)
      const active = limited.agents.filter(agent => agent.enabled)
      if (active.length) this.note(number, pull.head.sha, 'running', active.map(agent => ({ id: agent.id, name: agent.name, status: 'running' })))
      let combined: { summary: string; comments: number } | undefined
      const outcomes = limited.agents.some(agent => agent.enabled) ? await review.schedule({
        when, number: pull.number, head: pull.head.sha, title: pull.title ?? '', body: pull.body ?? '', files,
        read: path => this.read(commands, path, pull.base.sha),
        markers: async () => listed.map(item => item.body ?? ''),
        history: async () => earlierReviews(listed, await commands.pages(CommentSchema, `pulls/${number}/comments?per_page=100`)),
        cursor: agents => this.enqueue(number, () => this.claudeReview(commands, number, pull.head.sha, pull.base.sha, pull.title ?? '', pull.body ?? '', agents, listed.map(item => item.body ?? ''))),
        publish: async post => {
          const path = `pulls/${number}/reviews`
          const body = { commit_id: pull.head.sha, event: 'COMMENT' as const, body: post.body }
          let postedComments = post.comments.length
          try { await commands.post(path, { ...body, ...(post.comments.length ? { comments: post.comments } : {}) }) }
          catch (error) {
            // 400 is a malformed request; 422 is a line GitHub will not accept. Either way the summary still has to land.
            if (!(error instanceof CliError) || (error.code !== 400 && error.code !== 422) || !post.comments.length) throw error
            await commands.post(path, body)
            postedComments = 0
          }
          combined = { summary: post.summary, comments: postedComments }
        },
      }, this.signal, limited) : []
      this.remember(token)
      for (const outcome of outcomes) {
        if (outcome.status === 'failed') this.log(`review ${outcome.agentId} on #${number} failed: ${outcome.reason ?? ''}`)
      }
      if (outcomes.length || capped || combined) this.note(number, pull.head.sha, reviewProgress(Boolean(combined), capped, outcomes), outcomes.map(outcome => ({
        id: outcome.agentId, name: using.agents.find(agent => agent.id === outcome.agentId)?.name ?? outcome.agentId, status: outcome.status,
        ...(outcome.reason ? { reason: outcome.reason.slice(0, 240) } : {}),
      })))
      this.report(number, pull.head.sha, when, outcomes)
      if (combined) this.summarize(number, pull.head.sha, when, combined.summary, combined.comments)
    } finally { this.inflight.delete(token) }
  }
  /** A reviewer left on the DSH default uses the deployment's current default model. */
  private async inherit(plan: ReviewPlan): Promise<ReviewPlan> {
    if (!plan.agents.some(agent => agent.enabled && !agent.model)) return plan
    let fallback: ReviewModel | null = null
    try {
      const selected = (await this.ctx.sessionController.modelCatalog()).default
      if (selected?.provider && selected.model) fallback = { provider: selected.provider, model: selected.model,
        ...(selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}) }
    } catch (error) { this.log(`review default model is unavailable: ${error instanceof Error ? error.message : String(error)}`) }
    return { ...plan, agents: plan.agents.map(agent => inheritReviewModel(agent, fallback)) }
  }
  private async limit(commands: Commands, number: number, plan: ReviewPlan, maxRounds: number, bodies: readonly string[]): Promise<ReviewPlan> {
    const agents = plan.agents.map(agent => agent.enabled && reviewRounds(bodies, agent.id) >= maxRounds ? { ...agent, enabled: false } : agent)
    if (plan.agents.some(agent => agent.enabled) && !agents.some(agent => agent.enabled)) await this.askMaintainer(commands, number, plan, maxRounds)
    return { ...plan, agents }
  }
  private async askMaintainer(commands: Commands, number: number, plan: ReviewPlan, maxRounds: number): Promise<void> {
    if (this.store.get(KV.review.limit(String(number)))) return
    let text: string | undefined
    try { text = await commands.api(`contents/${plan.rules.maintainersFile.split('/').map(encodeURIComponent).join('/')}`, '-H', 'Accept: application/vnd.github.raw') }
    catch (error) { if (!(error instanceof CliError) || error.code !== 404) throw error }
    const people = parseOwnership(text ?? '').people
    const who = people.map(person => `@${person}`).join(' ')
    const line = people.length
      ? `自动评审已经进行了 ${maxRounds} 轮，仍未合入。请 ${who} 决定合入或关闭这条 PR。`
      : `自动评审已经进行了 ${maxRounds} 轮，仍未合入。请仓库的 MAINTAINERS 决定合入或关闭这条 PR。`
    await commands.api(`issues/${number}/comments`, '--method', 'POST', '-f', 'body=This is by an automated agent, not a human.\n\n' + line)
    this.store.set(KV.review.limit(String(number)), { number })
  }
  private async read(commands: Commands, path: string, ref: string): Promise<string | undefined> {
    try { return await commands.api(`contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`, '-H', 'Accept: application/vnd.github.raw') }
    catch (error) { if (error instanceof CliError && error.code === 404) return undefined; throw error }
  }
  /** One checkout per pull request. The three agent sessions resume independently on the next head. */
  private enqueue<T>(number: number, task: () => Promise<T>): Promise<T> {
    const prior = this.cursorLane.get(number) ?? Promise.resolve()
    const run = prior.then(task, task)
    this.cursorLane.set(number, run.then(() => undefined, () => undefined))
    return run
  }
  private async claudeReview(commands: Commands, number: number, head: string, base: string, title: string, body: string, agents: readonly ReviewAgent[], reviews: readonly string[]): Promise<{ id: string; text?: string; error?: string }[]> {
    const { repo, ssh } = reviewRepo(this.settings().executor.prepare)
    if (!repo) throw new Error('The review checkout is not configured')
    const dir = join(commands.deployment.stateDir, 'review-worktrees', String(number))
    await reviewWorktree(repo, dir, head, ssh, this.signal)
    const notes = await commands.pages(z.object({ body: z.string().nullish() }), `issues/${number}/comments?per_page=100`)
    const lines = await commands.pages(CommentSchema, `pulls/${number}/comments?per_page=100`)
    const discussion = discussionOf([...reviews, ...lines.map(item => item.body ?? ''), ...notes.map(item => item.body ?? '')])
    const routes = profileRoutes()
    return Promise.all(agents.map(agent => this.claudeAgent(number, head, base, title, body, agent, discussion, dir, routes)))
  }
  /** One agent's session. A failure here leaves the other agents' sessions running. */
  private async claudeAgent(number: number, head: string, base: string, title: string, body: string, agent: ReviewAgent, discussion: string, dir: string, routes: unknown): Promise<{ id: string; text?: string; error?: string }> {
    try {
      const chosen = agent.model
      if (!chosen) throw new Error('The review has no model')
      const route = providerRoute(routes, chosen.provider)
      if (!route) throw new Error(`The review provider ${chosen.provider} has no endpoint`)
      const apiKey = providerKey(route.apiKeyEnv)
      if (!apiKey) throw new Error(`The review provider ${chosen.provider} has no API key`)
      const saved = this.store.get(KV.review.chat(String(number), agent.id))
      const prompt = claudePrompt({ number, head, base, title, body, agents: [agent], resumed: Boolean(saved?.id), previousHead: saved?.head, discussion })
      const result = await runClaude({ bin: claudeBin(), workspace: dir, sessionId: saved?.id, prompt, model: chosen.model, baseURL: route.baseURL, apiKey, signal: this.signal })
      this.store.set(KV.review.chat(String(number), agent.id), { id: result.sessionId, head })
      const text = claudeSections(result.text, [agent.id])[0]?.text
      return text ? { id: agent.id, text } : { id: agent.id, error: 'empty' }
    } catch (error) {
      return { id: agent.id, error: error instanceof Error ? error.message : String(error) }
    }
  }
  /** Records the review the Execution page shows. A later note for the same pull request replaces it. */
  private note(number: number, head: string, state: ReviewStatus['state'], agents: ReviewStatus['agents']): void {
    this.store.set(KV.review.status(String(number)), { number, head, at: new Date().toISOString(), state, agents })
  }
  private report(number: number, head: string, when: string, outcomes: Parameters<typeof reviewRelay>[3]): void {
    this.deliver(number, 'report', reviewRelay(number, head, when, outcomes))
  }
  private summarize(number: number, head: string, when: string, summary: string, comments: number): void {
    this.deliver(number, 'summary', reviewSummaryRelay(number, head, when, summary, comments))
  }
  /** Sends one progress relay. The same text for this pull request is kept and not sent again. */
  private deliver(number: number, kind: 'report' | 'summary', relay: { id: string; text: string }): void {
    const record = KV.review.reported(String(number))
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
