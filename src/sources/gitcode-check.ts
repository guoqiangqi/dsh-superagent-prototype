/** The same issue check GitHub runs: template scan, then the configured model, then one comment and the pass or fail label. */
import { GitcodeClient, GitcodeError } from '../hosting/gitcode-api.ts'
import { CHECK_MARKER, analysisOf, decide, issueCheckPrompt, type Analysis } from '../issue-check/decide.ts'
import { parseTemplateFile, type IssueTemplate } from '../issue-check/templates.ts'
import { KV } from '../kv.ts'
import type { Settings } from '../policy.ts'

const REVISION = '2'
interface CheckStore { get<V>(key: { readonly __value?: V } & string): V | undefined; set<V>(key: { readonly __value?: V } & string, value: V): void }
interface Listed { name?: string; path?: string; type?: string; content?: string; encoding?: string }
interface Note { id?: number | string; body?: string | null; created_at?: string }
/** What the main Session is told. `replay` means the text did not change, so the same result is not posted again. */
export interface CheckOutcome { number: number; status: string; passed: boolean; comment?: string; error?: string; replay?: boolean }
/** Reads the check the same way the GitHub dispatcher does. Absent when no model is configured. */
export interface CheckReader { analyze(user: string, signal?: AbortSignal): Promise<string> }

/** Scans the issue when the check is on, stores the result, and reminds the author. A closed issue is left alone. */
export async function checkGitcode(store: CheckStore, client: GitcodeClient, number: number, settings: Settings, reader?: CheckReader, signal?: AbortSignal, log?: (message: string) => void): Promise<CheckOutcome | undefined> {
  const config = settings.issueCheck
  if (!config.enabled) return undefined
  const issue = await client.get<{ title?: string; body?: string | null; state?: string }>(`issues/${number}`)
  const state = (issue.state ?? '').toLowerCase()
  if (state && state !== 'open' && state !== 'opened') return undefined
  const title = issue.title ?? ''
  const body = issue.body ?? ''
  const fingerprint = `${REVISION}\n${title}\n${body}`
  const key = KV.gitcode.check(String(number))
  const prior = store.get(key)
  if (prior?.fingerprint === fingerprint) return { number, status: prior.status, passed: prior.passed, replay: true }
  const templates = await templateFiles(client)
  const comments = await client.list(`issues/${number}/comments`) as Note[]
  const previouslyCommented = comments.some(comment => comment.body?.includes(CHECK_MARKER))
  let analysis = await readModel(reader, title, body, templates, signal, log)
  let decision = decide({ title, body, templates, analysis, previouslyCommented })
  if (decision.retry) {
    analysis = await readModel(reader, title, body, templates, signal, log)
    decision = analysis ? decide({ title, body, templates, analysis, previouslyCommented }) : decision
  }
  if (decision.retry) throw new Error('the model called the selected template wrong and named that same template')
  await labels(client, number, decision.passed ? config.passedLabel : config.failedLabel, decision.passed ? config.failedLabel : config.passedLabel)
  if (decision.text) await publish(client, number, comments, decision.text)
  store.set(key, { fingerprint, passed: decision.passed, status: decision.status })
  return { number, status: decision.status, passed: decision.passed, ...decision.text ? { comment: decision.text } : {} }
}
async function readModel(reader: CheckReader | undefined, title: string, body: string, templates: readonly IssueTemplate[], signal?: AbortSignal, log?: (message: string) => void): Promise<Analysis | null> {
  if (!reader) return null
  try { return analysisOf(await reader.analyze(issueCheckPrompt(title, body, templates), signal), templates, `${title}\n${body}`) }
  catch (error) { log?.(`issue check model failed: ${error instanceof Error ? error.message : String(error)}`); return null }
}
/** Replaces the latest check comment when nothing newer has been written; otherwise posts a new one. */
async function publish(client: GitcodeClient, number: number, comments: readonly Note[], text: string): Promise<void> {
  const ours = comments.filter(comment => comment.body?.includes(CHECK_MARKER) && comment.id !== undefined)
  const latest = ours.sort((left, right) => (left.created_at ?? '').localeCompare(right.created_at ?? '')).at(-1)
  const newer = !!latest && comments.some(comment => comment.id !== latest.id && (comment.created_at ?? '') > (latest.created_at ?? ''))
  if (latest && !newer) await client.form('PATCH', `issues/comments/${latest.id}`, { body: text })
  else await client.form('POST', `issues/${number}/comments`, { body: text })
}
async function templateFiles(client: GitcodeClient): Promise<IssueTemplate[]> {
  let listed: Listed[]
  try { listed = await client.get<Listed[]>('contents/.github/ISSUE_TEMPLATE') }
  catch (error) { if (error instanceof GitcodeError && error.status === 404) return []; throw error }
  if (!Array.isArray(listed)) return []
  const files = listed.filter(item => (item.type === 'file' || item.name) && /\.(ya?ml|md)$/i.test(item.name ?? ''))
  const parsed = await Promise.all(files.map(async file => {
    const name = file.name ?? ''
    try {
      const text = file.content ? decode(file) : await client.get<string | Listed>(`contents/${name ? `.github/ISSUE_TEMPLATE/${name}` : file.path ?? ''}`)
      const source = typeof text === 'string' ? text : decode(text)
      return parseTemplateFile(name, source)
    } catch (error) {
      if (error instanceof GitcodeError && error.status === 404) return undefined
      return undefined
    }
  }))
  return parsed.filter((item): item is IssueTemplate => !!item)
}
function decode(file: Listed): string {
  if (file.encoding === 'base64' && file.content) return Buffer.from(file.content, 'base64').toString('utf8')
  return file.content ?? ''
}
/** Adds the pass or fail label and removes the other. A missing label API does not fail the check. */
async function labels(client: GitcodeClient, number: number, add: string, remove: string): Promise<void> {
  try { await client.json('POST', `issues/${number}/labels`, { labels: [add] }) }
  catch (error) {
    if (!(error instanceof GitcodeError) || (error.status !== 404 && error.status !== 422)) return
    try {
      await client.json('POST', 'labels', { name: add, color: 'ededed' })
      await client.json('POST', `issues/${number}/labels`, { labels: [add] })
    } catch { /* The comment and the stored result still record the decision. */ }
  }
  try { await client.remove(`issues/${number}/labels/${encodeURIComponent(remove)}`) }
  catch { /* Removing the other label is best effort. */ }
}
