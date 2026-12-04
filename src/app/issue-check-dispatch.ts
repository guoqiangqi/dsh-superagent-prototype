/** Runs the issue-check plugin for one GitHub issue and writes the comment and labels. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { CliError, type Commands } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import type { Settings } from '../policy.ts'
import { CHECK_MARKER, analysisOf, decide, type Analysis } from '../issue-check/decide.ts'
import type { IssueCheck } from '../issue-check/plugin.ts'
import type { IssueCheckSettings } from '../issue-check/settings.ts'
import { parseTemplateFile, type IssueTemplate } from '../issue-check/templates.ts'
import { issueCheckRelay } from './notices.ts'
import type { Store } from './store.ts'

const DISCLOSURE = 'This is by an automated agent, not a human.'
/** Bump when a stored pass must be checked again. Older fingerprints are not treated as current. */
const CHECK_REVISION = '2'
const IssueSchema = z.object({ title: z.string(), body: z.string().nullish(), state: z.string(), pull_request: z.unknown().optional() })
const ListedSchema = z.object({ name: z.string(), path: z.string(), type: z.string() })
const CommentSchema = z.object({ id: z.number(), body: z.string().nullish(), created_at: z.string().optional(), user: z.object({ login: z.string() }).optional() })

/**
 * Scans an issue when its title or body changes, reminds the author, and keeps the pass and fail labels in step.
 * A passing issue is assigned by the workflow dispatcher, which reads the stored check result.
 */
export class IssueCheckDispatch {
  private readonly running = new Set<number>()
  constructor(private readonly ctx: Context, private readonly commands: () => Commands,
    private readonly store: Pick<Store, 'get' | 'set' | 'keys'>, private readonly settings: () => Settings,
    private readonly signal: AbortSignal, private readonly log: (message: string) => void,
    private readonly tell?: (id: string, text: string) => void) {}
  /** Re-checks a stored result from an older revision. A failed read keeps the old result and is tried again. */
  async refresh(): Promise<void> {
    if (!this.settings().issueCheck.enabled) return
    for (let attempt = 0; attempt < 6 && this.stale().length; attempt++) {
      for (const number of this.stale()) await this.run(number, true)
      if (!this.stale().length) return
      await new Promise(resolve => setTimeout(resolve, 3_000))
    }
  }
  private stale(): number[] {
    const prefix = KV.issueCheck.result.prefix
    return this.store.keys(prefix).flatMap(name => {
      const number = Number(name.slice(prefix.length))
      if (!Number.isInteger(number) || number <= 0) return []
      const prior = this.store.get(KV.issueCheck.result(String(number)))
      return prior && !prior.fingerprint.startsWith(`${CHECK_REVISION}\n`) ? [number] : []
    })
  }
  /** Sends stored results the main Session has not heard. An unchanged issue does not send them again. */
  pending(): void {
    if (!this.settings().issueCheck.enabled) return
    const prefix = KV.issueCheck.result.prefix
    for (const name of this.store.keys(prefix)) {
      const number = Number(name.slice(prefix.length))
      const prior = Number.isInteger(number) ? this.store.get(KV.issueCheck.result(String(number))) : undefined
      if (prior) this.report(number, prior.status, prior.passed, undefined, undefined, true)
    }
  }
  /** Checks issue `number` unless the switch is off, the issue is closed, or the text is unchanged. `quiet` skips telling the session about a read failure. */
  async run(number: number, quiet = false): Promise<void> {
    const config = this.settings().issueCheck
    if (!config.enabled || this.running.has(number)) return
    this.running.add(number)
    try { await this.once(number, config) }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.log(`issue check #${number} failed: ${message}`)
      if (!quiet) this.report(number, 'failed', false, undefined, message)
    }
    finally { this.running.delete(number) }
  }
  private async once(number: number, config: IssueCheckSettings): Promise<void> {
    const commands = this.commands().withSignal(this.signal)
    const issue = await commands.api(IssueSchema, `issues/${number}`)
    const prior = this.store.get(KV.issueCheck.result(String(number)))
    if (issue.pull_request || issue.state !== 'open') {
      if (prior && !prior.fingerprint.startsWith(`${CHECK_REVISION}\n`)) this.store.set(KV.issueCheck.result(String(number)), { ...prior, fingerprint: `${CHECK_REVISION}\n${prior.fingerprint}` })
      return
    }
    const title = issue.title, body = issue.body ?? ''
    const fingerprint = `${CHECK_REVISION}\n${title}\n${body}`
    if (prior?.fingerprint === fingerprint) {
      this.report(number, prior.status, prior.passed, undefined, undefined, true)
      return
    }
    const templates = await this.templates(commands)
    const comments = await commands.pages(CommentSchema, `issues/${number}/comments?per_page=100`)
    const previouslyCommented = comments.some(comment => comment.body?.includes(CHECK_MARKER))
    let analysis = await this.analysis(config, title, body, templates)
    let decision = decide({ title, body, templates, analysis, previouslyCommented })
    if (decision.retry) {
      analysis = await this.analysis(config, title, body, templates)
      decision = analysis ? decide({ title, body, templates, analysis, previouslyCommented }) : decision
    }
    if (decision.retry) throw new Error('the model called the selected template wrong and named that same template')
    await this.labels(commands, number, decision.passed ? config.passedLabel : config.failedLabel, decision.passed ? config.failedLabel : config.passedLabel)
    if (decision.text) await this.publish(commands, number, comments, decision.text)
    this.store.set(KV.issueCheck.result(String(number)), { fingerprint, passed: decision.passed, status: decision.status })
    this.report(number, decision.status, decision.passed, decision.text)
  }
  private async templates(commands: Commands): Promise<IssueTemplate[]> {
    let listed: z.infer<typeof ListedSchema>[]
    try { listed = await commands.api(z.array(ListedSchema), 'contents/.github/ISSUE_TEMPLATE') }
    catch (error) { if (error instanceof CliError && error.code === 404) return []; throw error }
    const files = listed.filter(item => item.type === 'file' && /\.(ya?ml|md)$/i.test(item.name))
    const parsed = await Promise.all(files.map(async file => {
      try {
        const text = await commands.api(`contents/${file.path.split('/').map(encodeURIComponent).join('/')}`, '-H', 'Accept: application/vnd.github.raw')
        return parseTemplateFile(file.name, text)
      } catch (error) {
        if (error instanceof CliError && error.code === 404) return undefined
        this.log(`issue template ${file.path} skipped: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    }))
    return parsed.filter((item): item is IssueTemplate => !!item)
  }
  private async analysis(config: IssueCheckSettings, title: string, body: string, templates: readonly IssueTemplate[]): Promise<Analysis | null> {
    if (!config.provider || !config.model) return null
    const checker = this.ctx.get('superagentIssueCheck') as IssueCheck | undefined
    if (!checker) return null
    const listed = templates.map(template => {
      const fields = template.fields.filter(field => field.required || field.requiredOptions.length)
        .map(field => `- ${field.label}${field.description ? `: ${field.description}` : ''}`).join('\n')
      return fields ? `${template.name}\n${fields}` : template.name
    }).join('\n\n')
    try { return analysisOf(await checker.analyze({ provider: config.provider, model: config.model }, [`Title: ${title}`, body, 'Templates:', listed || '(none)'].join('\n\n'), this.signal), templates, `${title}\n${body}`) }
    catch (error) { this.log(`issue check model failed: ${error instanceof Error ? error.message : String(error)}`); return null }
  }
  private async labels(commands: Commands, number: number, add: string, remove: string): Promise<void> {
    try { await commands.api(`issues/${number}/labels`, '--method', 'POST', '-f', `labels[]=${add}`) }
    catch (error) {
      if (!(error instanceof CliError) || (error.code !== 404 && error.code !== 422)) throw error
      await commands.api('labels', '--method', 'POST', '-f', `name=${add}`, '-f', 'color=ededed', '-f', 'description=Issue content check')
      await commands.api(`issues/${number}/labels`, '--method', 'POST', '-f', `labels[]=${add}`)
    }
    try { await commands.api(`issues/${number}/labels/${encodeURIComponent(remove)}`, '--method', 'DELETE') }
    catch (error) { if (!(error instanceof CliError) || error.code !== 404) throw error }
  }
  private async publish(commands: Commands, number: number, comments: z.infer<typeof CommentSchema>[], text: string): Promise<void> {
    const ours = comments.filter(comment => comment.body?.includes(CHECK_MARKER))
    const latest = ours.sort((left, right) => (left.created_at ?? '').localeCompare(right.created_at ?? '')).at(-1)
    const newer = !!latest && comments.some(comment => comment.id !== latest.id && (comment.created_at ?? '') > (latest.created_at ?? ''))
    if (latest && !newer) await commands.api(`issues/comments/${latest.id}`, '--method', 'PATCH', '-f', `body=${text}`)
    else await commands.api(`issues/${number}/comments`, '--method', 'POST', '-f', `body=${text}`)
  }
  private report(number: number, status: string, passed: boolean, comment?: string, error?: string, replay = false): void {
    const shown = comment?.replace(DISCLOSURE, '').replace(CHECK_MARKER, '').trim()
    const relay = issueCheckRelay(number, status, passed, shown, error)
    const record = KV.issueCheck.relay(String(number))
    const sent = this.store.get(record)
    if (sent === relay.id || (replay && sent)) return
    this.store.set(record, relay.id)
    this.tell?.(relay.id, relay.text)
  }
}
