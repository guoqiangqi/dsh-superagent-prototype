import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { IssueCheckDispatch } from '../src/app/issue-check-dispatch.ts'
import { IssueConfirmation } from '../src/app/issue-confirm.ts'
import { Store } from '../src/app/store.ts'
import { WorkflowDispatch } from '../src/app/workflow-dispatch.ts'
import { Engine, type Ticket, type Trigger } from '../src/core/index.ts'
import { ticketExecution, triggerMessage } from '../src/executor/dsh.ts'
import { CliError, type Commands } from '../src/infra/commands.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { ForgeRegistry, type Forge, type ForgeItem } from '../src/hosting/forge.ts'
import { allowed, classify, contextFor, matchModulesByText, namedAssignees, parseCodeUpdateDecline, parseMentionAction, parseMentionReading, parseModules, requestsCodeUpdate, resolveOwner, resolveOwners } from '../src/workflow/task.ts'
import { classifyReviewComment, parseReviewCommentJudgment, readMention } from '../src/app/intent.ts'

const modules = parseModules(`
- guoqiangqi

## Modules
- inference | @guoqiangqi @other | paths: src/inference | labels: inference, model
- docs | @writer | paths: docs | labels: docs
`)

it('reads module owners and ignores the flat maintainer list', () => {
  expect(modules).toEqual([
    { name: 'inference', people: ['guoqiangqi', 'other'], paths: ['src/inference'], labels: ['inference', 'model'] },
    { name: 'docs', people: ['writer'], paths: ['docs'], labels: ['docs'] },
  ])
})

it('assigns a pull request by path, then label, then the fallback, and never the agent', () => {
  const base = { modules, fallback: ['fallback'], agent: 'SunMao666', prByPath: true, labels: [] as string[], paths: [] as string[] }
  expect(resolveOwner({ ...base, paths: ['src/inference/run.ts'] })).toBe('guoqiangqi')
  expect(resolveOwner({ ...base, paths: ['src/inference/run.ts'], modules: [{ ...modules[0]!, people: ['SunMao666', 'other'] }] })).toBe('other')
  expect(resolveOwner({ ...base, labels: ['model'] })).toBe('guoqiangqi')
  expect(resolveOwner({ ...base, prByPath: false, paths: ['src/inference/run.ts'], labels: ['docs'] })).toBe('writer')
  expect(resolveOwner(base)).toBe('fallback')
  expect(resolveOwner({ ...base, fallback: [] })).toBeUndefined()
})

it('classifies a mention and leaves a bare mention undecided', () => {
  expect(classify('@bot', 'issue')).toBeUndefined()
  expect(classify('@bot 解释一下边界', 'issue')).toBe('explain')
  expect(classify('@bot 这个设计不好，分析一下', 'issue')).toBe('explain')
  expect(classify('@bot 给出设计方案', 'issue')).toBe('design')
  expect(classify('@bot 按讨论开始改', 'issue')).toBe('code')
  expect(classify('@bot 启动开发', 'issue')).toBe('code')
  expect(classify('@bot 执行代码开发', 'issue')).toBe('code')
  expect(classify('@bot 立即执行', 'issue')).toBe('code')
  expect(classify('@bot 按讨论出个方案', 'issue')).toBe('design')
  expect(classify('@bot explain the implementation', 'issue')).toBe('explain')
  expect(classify('@bot please implement', 'issue')).toBe('code')
  expect(classify('@bot ？', 'issue')).toBeUndefined()
  expect(classify('@bot 关闭这个 issue', 'issue')).toBe('close')
  expect(classify('@bot 关闭', 'pull')).toBe('reject')
  expect(classify('@bot 关闭这条 PR', 'pull')).toBe('reject')
  expect(classify('@bot 关闭 #12', 'pull')).toBe('close')
  expect(classify('@bot 关闭关联 issue', 'pull')).toBe('close')
  expect(classify('@bot 合入', 'pull')).toBe('merge')
  expect(classify('@bot 合入', 'issue')).toBe('explain')
  expect(parseMentionAction('The comment asks to start.\ncode')).toBe('code')
  expect(parseMentionAction('none')).toBeUndefined()
  expect(parseMentionAction('explain.')).toBe('explain')
  expect(parseMentionAction('assign')).toBe('assign')
  expect(classify('@SunMao666 增加一个负责人 sunmao666', 'pull')).toBe('assign')
  expect(classify('@SunMao666 请帮我分析一下这个需求应该怎么实现', 'issue')).toBe('design')
  expect(classify('@SunMao666 请更新代码', 'pull')).toBe('explain')
  expect(requestsCodeUpdate('@SunMao666 请更新代码')).toBe(true)
  expect(requestsCodeUpdate('@SunMao666 根据评审意见调整实现')).toBe(true)
  expect(requestsCodeUpdate('@SunMao666 解释一下这次改动')).toBe(false)
  expect(requestsCodeUpdate('@SunMao666 如何更新代码')).toBe(false)
  expect(parseCodeUpdateDecline('unsuitable: 这条 PR 不是智能体提交的，代码更新应由提交者 @compass-contributor-test 本人完成。\ncode')).toBe('这条 PR 不是智能体提交的，代码更新应由提交者 @compass-contributor-test 本人完成。')
  expect(parseMentionReading('unsuitable: 这条 PR 不是智能体提交的，代码更新应由提交者 @compass-contributor-test 本人完成。\ncode')).toBe('code')
  expect(classify('@SunMao666 拒绝关闭这条 PR', 'pull')).toBe('reject')
  expect(parseMentionReading('Action: `design`')).toBe('design')
  expect(parseMentionReading('**reject**')).toBe('reject')
  expect(parseMentionReading('none')).toBe('none')
  expect(parseMentionReading('')).toBeUndefined()
  expect(namedAssignees('@SunMao666 增加一个负责人 sunmao666', 'SunMao666')).toEqual(['sunmao666'])
})

it('throws on truncated/empty reasoning-model output in readMention instead of falsely returning none', async () => {
  const truncatedLlm = {
    async prepareCall(opts: { maxTokens: number }) {
      expect(opts.maxTokens).toBeGreaterThanOrEqual(2048)
      return {
        config: opts,
        async *stream() {
          yield { type: 'finish', reason: { kind: 'length' } }
        },
      }
    },
  }
  await expect(readMention(truncatedLlm as never, { provider: 'moark', model: 'deepseek-v4.1-flash' }, 'pull', '@SunMao666 拒绝关闭这条 PR')).rejects.toThrow(/empty or unreadable/i)

  const semanticDesignLlm = {
    async prepareCall(opts: { maxTokens: number }) {
      return {
        config: opts,
        async *stream() {
          yield { type: 'text-delta', text: '**design**' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  await expect(readMention(semanticDesignLlm as never, { provider: 'moark', model: 'deepseek-v4.1-flash' }, 'issue', '@SunMao666 请帮我分析一下这个需求应该怎么实现')).resolves.toBe('design')

  const semanticNoneLlm = {
    async prepareCall(opts: { maxTokens: number }) {
      return {
        config: opts,
        async *stream() {
          yield { type: 'text-delta', text: 'none' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  await expect(readMention(semanticNoneLlm as never, { provider: 'moark', model: 'deepseek-v4.1-flash' }, 'issue', '@SunMao666 谢谢')).resolves.toBeUndefined()

  const unsuitableLlm = {
    async prepareCall() {
      return {
        config: {},
        async *stream() {
          yield { type: 'text-delta', text: 'unsuitable: 这条 PR 不是智能体提交的，代码更新应由提交者 @compass-contributor-test 本人完成。\ncode' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  await expect(readMention(unsuitableLlm as never, { provider: 'moark', model: 'deepseek-v4.1-flash' }, 'pull', '@SunMao666 请把实现调整一下', undefined, { agent: 'SunMao666', author: 'compass-contributor-test' })).resolves.toMatchObject({
    action: 'code',
    declineCodeUpdate: '这条 PR 不是智能体提交的，代码更新应由提交者 @compass-contributor-test 本人完成。',
    source: 'model',
  })
})

it('reads a model review judgment and rejects an unreadable reading', async () => {
  expect(parseReviewCommentJudgment('thinking\nchanges_requested')).toEqual({ review: true, verdict: 'changes_requested' })
  expect(parseReviewCommentJudgment('none')).toEqual({ review: false })
  expect(parseReviewCommentJudgment('commented.')).toEqual({ review: true, verdict: 'commented' })
  expect(parseReviewCommentJudgment('')).toBeUndefined()
  const llm = {
    async prepareCall(opts: { maxTokens: number }) {
      expect(opts.maxTokens).toBeGreaterThanOrEqual(2048)
      return {
        config: opts,
        async *stream() {
          yield { type: 'text-delta', text: 'approved' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  await expect(classifyReviewComment(llm as never, { provider: 'moark', model: 'deepseek-v4.1-flash' }, '评审通过')).resolves.toEqual({ review: true, verdict: 'approved' })
  const empty = {
    async prepareCall() {
      return { config: {}, async *stream() { yield { type: 'finish', reason: { kind: 'length' } } } }
    },
  }
  await expect(classifyReviewComment(empty as never, { provider: 'moark', model: 'deepseek-v4.1-flash' }, '看看')).rejects.toThrow(/unreadable/i)
})

it('lets the author explain or close, and only an assignee design, change code, merge or reject', () => {
  expect(allowed('explain', 'issue', 'author', 'author', [], [])).toBe(true)
  expect(allowed('code', 'issue', 'author', 'author', [], [])).toBe(false)
  expect(allowed('code', 'issue', 'owner', 'author', ['owner'], ['owner'])).toBe(true)
  expect(allowed('close', 'issue', 'author', 'author', ['owner'], ['owner'])).toBe(true)
  expect(allowed('merge', 'pull', 'author', 'author', ['author'], [])).toBe(false)
  expect(allowed('merge', 'pull', 'author', 'author', ['author'], ['author'])).toBe(true)
  expect(allowed('reject', 'pull', 'owner', 'author', ['owner'], ['owner'])).toBe(true)
  expect(allowed('explain', 'pull', 'author', 'author', ['author'], [])).toBe(true)
  expect(allowed('design', 'pull', 'author', 'author', [], [])).toBe(true)
  expect(allowed('explain', 'pull', 'owner', 'author', [], ['owner'])).toBe(true)
  expect(allowed('design', 'pull', 'owner', 'author', [], ['owner'])).toBe(true)
  expect(allowed('code', 'pull', 'author', 'author', ['author'], [])).toBe(false)
  expect(allowed('code', 'pull', 'owner', 'author', [], ['owner'])).toBe(true)
  expect(allowed('explain', 'pull', 'stranger', 'author', ['owner'], ['owner'])).toBe(false)
})

it('packs the human discussion into an explanation and a code ticket', () => {
  const input = { place: 'issue' as const, number: 12, title: 'Need moark', body: 'Add the gateway.', author: 'author',
    assignees: ['owner'], check: { passed: true, status: 'passed' }, request: '@bot 按讨论开始改',
    comments: [{ id: 1, actor: 'author', text: 'Use the existing client.' }, { id: 2, actor: 'owner', text: 'Another point.' }, { id: 3, actor: 'bot', text: 'check' }] }
  const code = contextFor('code', input, 'bot')
  expect(code.scope).toContain('Fixes #12')
  expect(code.scope).toContain('Use the existing client.')
  expect(code.scope).not.toContain('- bot: check')
  const explain = contextFor('explain', { ...input, request: '@bot 解释一下', replyTo: 1 }, 'bot')
  expect(explain.scope).toContain('Do not edit')
  expect(explain.scope).toContain('The reply is the explanation itself.')
  expect(explain.scope).toContain('Use the existing client.')
  expect(explain.scope).toContain('replies to author')
  expect(explain.scope).toContain('Another point.')
  expect(explain.scope).not.toContain('Fixes #12')
})

const MAINTAINERS = `- guoqiangqi

## Modules
- inference | @owner @SunMao666 | paths: src/inference | labels: inference
- docs | @writer | paths: docs | labels: docs
`
interface Row { number: number; title: string; body?: string; state: string; user: { login: string }; labels?: { name: string }[]; assignees?: { login: string }[]; head?: { sha: string } }
class Git {
  maintainers = MAINTAINERS
  missing = false
  items = new Map<number, Row>()
  comments = new Map<number, { id: number; body: string; user: { login: string } }[]>()
  files = new Map<number, { filename: string }[]>()
  calls: { method: string; path: string; body?: unknown }[] = []
  private next = 100
  /** The assignee posted on this turn stays off the next read, as a following GET can. */
  private pending: { number: number; login: string } | undefined
  failAssign = false
  readonly commands = {
    api: async (schemaOrPath: { parse: (value: unknown) => unknown } | string, ...rest: string[]) => {
      if (typeof schemaOrPath === 'string') {
        const value = this.read(schemaOrPath)
        return typeof value === 'string' ? value : JSON.stringify(value)
      }
      return schemaOrPath.parse(this.read(rest[0] ?? ''))
    },
    pages: async (schema: { safeParse: (value: unknown) => { success: boolean; data?: unknown } }, path: string) => {
      const value = this.read(path)
      return (Array.isArray(value) ? value : []).flatMap(item => { const parsed = schema.safeParse(item); return parsed.success ? [parsed.data] : [] })
    },
    post: async (path: string, body: unknown) => { this.calls.push({ method: 'POST', path, body }); return this.change('POST', path, body) },
    patch: async (path: string, body: unknown) => { this.calls.push({ method: 'PATCH', path, body }); return this.change('PATCH', path, body) },
    put: async (path: string, body: unknown) => { this.calls.push({ method: 'PUT', path, body }); return JSON.stringify({ merged: true, sha: 'merged' }) },
  } as unknown as Commands
  private read(path: string): unknown {
    const clean = path.split('?')[0]!
    if (/^commits\/[^/]+\/check-runs$/.test(clean)) return { check_runs: [{ name: 'unit', status: 'completed', conclusion: 'success' }] }
    if (/^commits\/[^/]+\/status$/.test(clean)) return { state: 'success', statuses: [] }
    if (clean === 'contents/MAINTAINERS') { if (this.missing) throw new CliError('missing', 404); return this.maintainers }
    const item = /^(?:issues|pulls)\/(\d+)$/.exec(clean)
    if (item) return this.view(Number(item[1]))
    const comments = /^issues\/(\d+)\/comments$/.exec(clean)
    if (comments) return this.comments.get(Number(comments[1])) ?? []
    if (/^pulls\/\d+\/comments$/.test(clean) || /^pulls\/\d+\/reviews$/.test(clean)) return []
    const files = /^pulls\/(\d+)\/files$/.exec(clean)
    if (files) return this.files.get(Number(files[1])) ?? []
    throw new Error(`unexpected GitHub read ${clean}`)
  }
  private view(number: number): Row {
    const item = this.items.get(number)
    if (!item) throw new CliError('missing', 404)
    const copy = { ...item, assignees: [...item.assignees ?? []] }
    if (this.pending?.number === number) {
      item.assignees = [...item.assignees ?? [], { login: this.pending.login }]
      this.pending = undefined
    }
    return copy
  }
  private change(method: string, path: string, body: unknown): string {
    const assignees = /^issues\/(\d+)\/assignees$/.exec(path)
    if (method === 'POST' && assignees) {
      if (this.failAssign) throw new CliError('rejected', 422)
      this.pending = { number: Number(assignees[1]), login: (body as { assignees: string[] }).assignees[0]! }
      return ''
    }
    const comments = /^issues\/(\d+)\/comments$/.exec(path)
    if (method === 'POST' && comments) {
      const number = Number(comments[1])
      const list = this.comments.get(number) ?? []
      list.push({ id: this.next++, body: (body as { body: string }).body, user: { login: 'SunMao666' } })
      this.comments.set(number, list)
      return ''
    }
    const issue = /^issues\/(\d+)$/.exec(path)
    if (method === 'PATCH' && issue) {
      const item = this.items.get(Number(issue[1]))
      if (item) item.state = (body as { state: string }).state
      return ''
    }
    const pull = /^pulls\/(\d+)$/.exec(path)
    if (method === 'PATCH' && pull) {
      const item = this.items.get(Number(pull[1]))
      if (item) item.state = (body as { state: string }).state
      return ''
    }
    throw new Error(`unexpected GitHub ${method} ${path}`)
  }
}
const stores: Store[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })
function mention(id: string, number: number, actor: string, text: string, pr = false, inReplyTo?: number): Trigger {
  return { id, source: 'github', threads: [{ source: 'github', id: String(number) }], actor: { source: 'github', id: actor }, human: true,
    at: '2026-09-09T00:00:00.000Z', text, channel: { source: 'github', thread: `github:${number}`, address: { number: String(number) } },
    meta: { number, isPr: pr, ...inReplyTo ? { inReplyTo } : {} } }
}
function world(options: {
  check?: boolean
  fallback?: string[]
  prByPath?: boolean
  read?: ConstructorParameters<typeof WorkflowDispatch>[8]
} = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'workflow-')), 'db'))
  stores.push(store)
  const git = new Git()
  const prefs = { check: options.check ?? false, fallback: options.fallback ?? ['guoqiangqi'], prByPath: options.prByPath ?? true }
  const current = (): Settings => SettingsSchema.parse({ issueCheck: { enabled: prefs.check, blockAccept: true },
    policy: {
      sources: { github: { allowed: [], fallback: prefs.fallback.map(id => ({ id })) } },
      maintainer: { accept: true, implement: true, merge: true },
      workflow: { prByPath: prefs.prByPath },
    } })
  store.saveSettings(current())
  const started: Ticket[] = []
  const sent: string[] = []
  const reviews: string[] = []
  const progress: Record<string, unknown>[] = []
  let engine: Engine
  // Mark the assignment running, as a launch does, so a later mention is delivered instead of launching the ticket again.
  const executor = { start: (ticket: Ticket, assignment: { id: string }) => { started.push(ticket); engine.assignmentStarted(ticket.id, assignment.id) },
    deliver: () => {}, stop: () => {} }
  engine = new Engine({ repo: store, scope: { scope: () => ({ listened: true, observed: false }) },
    policy: () => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'delegated' }),
      revalidate: () => true, admitsInferred: () => false }),
    assessor: { request: () => {} }, executor,
    outbox: { send: message => { sent.push(message.text) }, status: () => undefined, withdraw: () => {} },
    prepareTicket: (ticket, outcome) => ({ ...ticket, execution: ticketExecution(ticket, outcome, current(), '/tmp/dsh-work') }) })
  const workflow = new WorkflowDispatch(() => git.commands, store, current, engine, () => 'SunMao666', () => {},
    (number, when) => { reviews.push(`${number}:${when}`) }, (id, text) => { void id; progress.push(JSON.parse(text) as Record<string, unknown>) }, options.read)
  return { store, git, prefs, workflow, started, sent, reviews, progress }
}
const bodies = (git: Git, number: number) => (git.comments.get(number) ?? []).map(item => item.body).join('\n')

describe('workflow dispatch', () => {
  it('assigns only after a passing check, and a pass does not open a ticket', async () => {
    const { store, git, workflow, started, progress } = world({ check: true, fallback: [] })
    git.items.set(12, { number: 12, title: 'Need moark', body: 'Add the gateway.', state: 'open', user: { login: 'author' }, labels: [{ name: 'inference' }] })
    store.set(KV.issueCheck.result('12'), { fingerprint: 'x', passed: false, status: 'failed' })
    await workflow.mention(mention('m1', 12, 'author', '@SunMao666 解释一下'))
    expect(started).toEqual([])
    expect(git.calls.filter(call => call.path.endsWith('/assignees'))).toEqual([])
    expect(bodies(git, 12)).toContain('规范检查还没通过')
    expect(bodies(git, 12)).toContain('> @SunMao666 解释一下')
    expect(progress).toContainEqual(expect.objectContaining({ kind: 'workflow_report', number: 12, event: 'refused', reason: 'check' }))
    store.set(KV.issueCheck.result('12'), { fingerprint: 'y', passed: true, status: 'passed' })
    await workflow.triageIssue(12)
    expect(git.calls).toContainEqual({ method: 'POST', path: 'issues/12/assignees', body: { assignees: ['owner'] } })
    expect(bodies(git, 12)).toContain('已指定 @owner')
    expect((git.comments.get(12) ?? []).find(item => item.body.includes('已指定'))?.body).not.toContain('SunMao666')
    expect(started).toEqual([])
  })

  it('adds the named person when the mention asks for an assignee', async () => {
    const { git, workflow, started } = world({ read: async () => 'assign' })
    git.items.set(17, { number: 17, title: 'Gemini', body: 'Fixes #16', state: 'open', user: { login: 'SunMao666' }, assignees: [{ login: 'owner' }] })
    await workflow.mention(mention('m1', 17, 'owner', '@SunMao666 增加一个负责人 sunmao666', true))
    expect(started).toEqual([])
    expect(git.calls).toContainEqual({ method: 'POST', path: 'issues/17/assignees', body: { assignees: ['sunmao666'] } })
    expect(bodies(git, 17)).toContain('已把 @sunmao666 加为负责人')
    expect(bodies(git, 17)).not.toContain('如需立即执行代码开发')
  })

  it('opens a code ticket when the reading says the mention starts development', async () => {
    const { git, workflow, started } = world({ read: async () => 'code' })
    git.items.set(12, { number: 12, title: 'Need moark', body: 'Add the gateway.', state: 'open', user: { login: 'author' }, assignees: [{ login: 'owner' }] })
    await workflow.mention(mention('m1', 12, 'owner', '@SunMao666 启动开发'))
    expect(started[0]?.mandate.basis).toMatchObject({ via: 'delegation', task: 'code' })
  })

  it('refuses a code update on a pull request the agent did not open and still accepts one on its own pull request', async () => {
    const { git, workflow, started } = world({ read: async () => 'code' })
    git.items.set(2, { number: 2, title: 'Docs wording', body: '', state: 'open', user: { login: 'compass-contributor-test' }, assignees: [{ login: 'owner' }], head: { sha: 'sha-2' } })
    await workflow.mention(mention('m-pr', 2, 'owner', '@SunMao666 请更新代码', true))
    expect(started).toEqual([])
    expect(bodies(git, 2)).toContain('这条 PR 不是智能体提交的，代码更新应由提交者 @compass-contributor-test 本人完成。')
    git.items.set(9, { number: 9, title: 'Agent PR', body: '', state: 'open', user: { login: 'SunMao666' }, assignees: [{ login: 'owner' }], head: { sha: 'sha-9' } })
    await workflow.mention(mention('m-agent', 9, 'owner', '@SunMao666 请更新代码', true))
    expect(started.at(-1)?.mandate.basis).toMatchObject({ via: 'delegation', task: 'code' })
  })

  it('uses the model reason when a code change on someone else\'s pull request is unsuitable', async () => {
    const reason = '这条 PR 不是智能体提交的，代码更新应由提交者 @compass-contributor-test 本人完成。'
    const { git, workflow, started } = world({ read: async () => ({ action: 'code', declineCodeUpdate: reason, source: 'model' }) })
    git.items.set(2, { number: 2, title: 'Docs wording', body: '', state: 'open', user: { login: 'compass-contributor-test' }, assignees: [{ login: 'owner' }], head: { sha: 'sha-2' } })
    await workflow.mention(mention('m-model', 2, 'stranger', '@SunMao666 请把实现调整一下', true))
    expect(started).toEqual([])
    expect(bodies(git, 2)).toContain(reason)
  })

  it('trusts a model reading that the comment is an explanation and still refuses from the word list when no model is configured', async () => {
    const explained = world({ read: async () => 'explain' })
    explained.git.items.set(2, { number: 2, title: 'Docs wording', body: '', state: 'open', user: { login: 'compass-contributor-test' }, assignees: [{ login: 'owner' }], head: { sha: 'sha-2' } })
    await explained.workflow.mention(mention('m-explain', 2, 'owner', '@SunMao666 请更新代码', true))
    expect(explained.started.at(-1)?.mandate.basis).toMatchObject({ via: 'delegation', task: 'explain' })
    const listed = world()
    listed.git.items.set(3, { number: 3, title: 'Docs wording', body: '', state: 'open', user: { login: 'compass-contributor-test' }, assignees: [{ login: 'owner' }], head: { sha: 'sha-3' } })
    await listed.workflow.mention(mention('m-list', 3, 'owner', '@SunMao666 请更新代码', true))
    expect(listed.started).toEqual([])
    expect(bodies(listed.git, 3)).toContain('这条 PR 不是智能体提交的，代码更新应由提交者 @compass-contributor-test 本人完成。')
  })

  it('does not use the word list when a reading says the mention asks for nothing', async () => {
    const { git, workflow, started } = world({ read: async () => undefined })
    git.items.set(12, { number: 12, title: 'Need moark', body: 'Add the gateway.', state: 'open', user: { login: 'author' } })
    await workflow.mention(mention('m1', 12, 'author', '@SunMao666 解释一下'))
    expect(started).toEqual([])
    expect(bodies(git, 12)).toContain('没有说明要做的事')
  })

  it('opens one ticket for the mention, packs the discussion into the assignment, and steers only that ticket', async () => {
    const { store, git, workflow, started, sent, progress } = world({ check: true })
    git.items.set(12, { number: 12, title: 'Need moark', body: 'Add the gateway.', state: 'open', user: { login: 'author' }, labels: [{ name: 'inference' }] })
    git.comments.set(12, [{ id: 1, body: 'Use the existing client.', user: { login: 'author' } }, { id: 2, body: 'Another point.', user: { login: 'owner' } }])
    store.set(KV.issueCheck.result('12'), { fingerprint: 'y', passed: true, status: 'passed' })
    await workflow.mention(mention('m1', 12, 'author', '@SunMao666 解释一下边界', false, 1))
    expect(started).toHaveLength(1)
    const explain = started[0]!
    expect(explain.mandate.basis).toMatchObject({ via: 'delegation', task: 'explain' })
    expect(explain.execution?.assignment).toContain('Use the existing client.')
    expect(explain.execution?.assignment).toContain('Another point.')
    expect(explain.execution?.assignment).toContain('Do not edit')
    expect(explain.execution?.assignment).toContain('The reply is the explanation itself.')
    expect(explain.execution?.assignment).toContain('Answer this request by itself')
    expect(explain.execution?.assignment).toBe(explain.mandate.scope)
    expect(sent).toEqual([])
    expect(progress).toContainEqual(expect.objectContaining({ kind: 'workflow_report', event: 'opened', task: 'explain', actor: 'author', said: '@SunMao666 解释一下边界' }))
    await workflow.mention(mention('m2', 12, 'author', '@SunMao666 按讨论开始改'))
    expect(started).toHaveLength(1)
    expect(bodies(git, 12)).toContain('只有 @owner 可以建立代码开发工单')
    await workflow.mention(mention('m3', 12, 'owner', '@SunMao666 按讨论开始改'))
    expect(started).toHaveLength(2)
    const code = started[1]!
    expect(code.mandate.basis).toMatchObject({ via: 'delegation', task: 'code' })
    expect(code.execution?.assignment).toContain('Fixes #12')
    expect(code.execution?.assignment).toContain('Use the existing client.')
    expect(code.execution?.assignment).toContain('Another point.')
    expect(code.execution?.assignment).toContain('Assignees: owner')
    expect(code.execution?.assignment).not.toContain('已指定 @owner')
    const confirm = new IssueConfirmation(store, () => { throw new Error('a delegation ticket does not ask again') }, () => {})
    expect(await confirm.hold(store.tickets.get(explain.id)!)).toBe(true)
    expect(await confirm.hold(store.tickets.get(code.id)!)).toBe(false)
    await workflow.mention(mention('m4', 12, 'author', '@SunMao666 按最新讨论再解释'))
    const explained = store.tickets.get(explain.id)!
    const coding = store.tickets.get(code.id)!
    expect(explained.inputs.filter(input => input.kind === 'trigger')).toHaveLength(1)
    expect(explained.inputs.find(input => input.kind === 'trigger')).toMatchObject({ note: expect.stringContaining('按最新讨论再解释') })
    expect(coding.inputs).toEqual([])
    expect(triggerMessage(mention('m4', 12, 'author', '@SunMao666 按最新讨论再解释'), {}, 'packed discussion', undefined, 'assignment'))
      .toMatchObject({ text: '@SunMao666 按最新讨论再解释', assignment: 'packed discussion' })
    await workflow.mention(mention('m5', 12, 'author', '@SunMao666'))
    expect(started).toHaveLength(2)
    expect(bodies(git, 12)).toContain('没有说明要做的事')
  })

  it('keeps a real assignee, adds a module owner beside an external author, and retries an empty fallback', async () => {
    const { git, prefs, workflow, reviews } = world({ fallback: [] })
    git.items.set(3, { number: 3, title: 'Docs', body: '', state: 'open', user: { login: 'author' }, labels: [{ name: 'docs' }], assignees: [{ login: 'writer' }] })
    await workflow.triageIssue(3)
    expect(git.calls.filter(call => call.path.endsWith('/assignees'))).toEqual([])
    expect(bodies(git, 3)).toContain('已指定 @writer')
    git.items.set(8, { number: 8, title: 'Inference', body: 'Fixes #4\n修复 #5', state: 'open', user: { login: 'outsider' }, assignees: [{ login: 'outsider' }], head: { sha: 'sha-1' } })
    git.files.set(8, [{ filename: 'src/inference/run.ts' }])
    await workflow.triagePull(8)
    expect(git.calls).toContainEqual({ method: 'POST', path: 'issues/8/assignees', body: { assignees: ['owner'] } })
    expect(reviews).toEqual(['8:pr_bound'])
    await workflow.triagePull(8)
    expect(reviews).toEqual(['8:pr_bound'])
    git.items.get(8)!.head = { sha: 'sha-2' }
    await workflow.triagePull(8)
    expect(reviews).toEqual(['8:pr_bound', '8:head_advanced'])
    git.items.set(9, { number: 9, title: 'Elsewhere', body: '', state: 'open', user: { login: 'author' }, labels: [{ name: 'unmatched' }] })
    await workflow.triageIssue(9)
    expect(bodies(git, 9)).toContain('还不能分配')
    expect(git.calls.filter(call => call.path === 'issues/9/assignees')).toEqual([])
    prefs.fallback = ['SunMao666', 'guoqiangqi']
    await workflow.triageIssue(9)
    expect(git.calls).toContainEqual({ method: 'POST', path: 'issues/9/assignees', body: { assignees: ['guoqiangqi'] } })
    git.missing = true
    git.items.set(10, { number: 10, title: 'No file', body: '', state: 'open', user: { login: 'author' } })
    await workflow.triageIssue(10)
    expect(git.calls).toContainEqual({ method: 'POST', path: 'issues/10/assignees', body: { assignees: ['guoqiangqi'] } })
  })

  it('lets an assignee merge or reject a pull request, and closes the issue a comment names', async () => {
    const { store, git, workflow, reviews } = world()
    git.items.set(8, { number: 8, title: 'Inference', body: 'Fixes #4\n修复 #5', state: 'open', user: { login: 'outsider' }, assignees: [{ login: 'owner' }], head: { sha: 'sha-1' } })
    git.files.set(8, [{ filename: 'src/inference/run.ts' }])
    git.items.set(4, { number: 4, title: 'Linked', body: '', state: 'open', user: { login: 'author' } })
    git.items.set(5, { number: 5, title: 'Also', body: '', state: 'open', user: { login: 'author' } })
    await workflow.mention(mention('p1', 8, 'outsider', '@SunMao666 合入', true))
    expect(git.calls.filter(call => call.method === 'PUT')).toEqual([])
    expect(bodies(git, 8)).toContain('外部提交者不能处理自己的 PR')
    await workflow.mention(mention('p2', 8, 'owner', '@SunMao666 合入', true))
    expect(git.calls).toContainEqual({ method: 'PUT', path: 'pulls/8/merge', body: { sha: 'sha-1' } })
    expect(git.calls).toContainEqual({ method: 'PATCH', path: 'issues/4', body: { state: 'closed', state_reason: 'completed' } })
    expect(git.calls).toContainEqual({ method: 'PATCH', path: 'issues/5', body: { state: 'closed', state_reason: 'completed' } })
    expect(git.items.get(8)!.state).toBe('open')
    git.items.get(4)!.state = 'open'
    git.items.get(5)!.state = 'open'
    git.items.set(7, { number: 7, title: 'Reject me', body: 'Fixes #4', state: 'open', user: { login: 'outsider' }, assignees: [{ login: 'owner' }], head: { sha: 'sha-1' } })
    await workflow.mention(mention('p3', 7, 'owner', '@SunMao666 拒绝', true))
    expect(git.calls).toContainEqual({ method: 'PATCH', path: 'pulls/7', body: { state: 'closed' } })
    expect(git.items.get(4)!.state).toBe('open')
    expect(git.items.get(5)!.state).toBe('open')
    await workflow.mention(mention('p4', 7, 'owner', '@SunMao666 关闭 #4', true))
    expect(git.calls).toContainEqual({ method: 'PATCH', path: 'issues/4', body: { state: 'closed', state_reason: 'not_planned' } })
    expect(git.calls.filter(call => call.path === 'pulls/7' && call.body && (call.body as { state?: string }).state === 'closed')).toHaveLength(1)
    store.tickets.save({ id: 'followed', title: 'followed', decisionId: 'd', mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' },
      actor: { source: 'github', id: 'owner' }, scope: '' }, channels: [], assignments: [], inputs: [], undelivered: [],
      createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', origin: { triggerId: 'x', triggerIds: ['x'] },
      follows: [{ thread: 'github:8', own: true }] })
    reviews.length = 0
    git.items.get(8)!.head = { sha: 'sha-9' }
    await workflow.triagePull(8)
    expect(reviews).toEqual([])
    git.items.set(6, { number: 6, title: 'Closed', body: '', state: 'closed', user: { login: 'author' }, head: { sha: 'sha-1' } })
    await workflow.triagePull(6)
    expect(bodies(git, 6)).toBe('')
  })

  it('uses labels when path matching is off', async () => {
    const { git, workflow } = world({ prByPath: false, fallback: [] })
    git.items.set(8, { number: 8, title: 'Docs in code', body: '', state: 'open', user: { login: 'outsider' }, labels: [{ name: 'docs' }], head: { sha: 'sha-1' } })
    git.files.set(8, [{ filename: 'src/inference/run.ts' }])
    await workflow.triagePull(8)
    expect(git.calls).toContainEqual({ method: 'POST', path: 'issues/8/assignees', body: { assignees: ['writer'] } })
  })

  it('does not ask for a merge confirmation when only a mention ticket follows the pull request', async () => {
    const { store, git, workflow, started } = world()
    git.items.set(12, { number: 12, title: 'Need moark', body: 'Add the gateway.', state: 'open', user: { login: 'author' }, labels: [{ name: 'inference' }], assignees: [{ login: 'owner' }] })
    await workflow.mention(mention('m1', 12, 'owner', '@SunMao666 按讨论开始改'))
    const code = store.tickets.get(started[0]!.id)!
    code.follows = [{ thread: 'github:12', own: true }]
    code.assignments = [{ id: 'a', state: 'running', createdAt: '2026-09-09T00:00:00.000Z', report: { state: 'ready', summary: 'done', at: '2026-09-09T01:00:00.000Z' } }]
    store.tickets.save(code)
    const posts: string[] = []
    const confirm = new IssueConfirmation(store, () => ({
      api: async (path: string, ...rest: string[]) => { if (rest.includes('--method')) posts.push(String(path)); return '[]' },
      pages: async () => [],
    }) as unknown as Commands, () => {})
    await confirm.askMerge(12)
    expect(posts).toEqual([])
    code.mandate = { ...code.mandate, basis: { via: 'listed' } }
    store.tickets.save(code)
    await confirm.askMerge(12)
    expect(posts).toContain('issues/12/comments')
  })

  it('assigns ALL maintainers of a multi-owner module and ALL maintainers across cross-module PRs', () => {
    const base = { modules, fallback: ['fb'], agent: 'SunMao666', prByPath: true, labels: [] as string[], paths: [] as string[] }
    expect(resolveOwners({ ...base, paths: ['src/inference/run.ts'] })).toEqual(['guoqiangqi', 'other'])
    expect(resolveOwners({ ...base, paths: ['src/inference/run.ts', 'docs/guide.md'] })).toEqual(['guoqiangqi', 'other', 'writer'])
    expect(resolveOwners({ ...base, rootMaintainers: ['root-owner'], fallbackToRoot: true })).toEqual(['root-owner'])
    expect(resolveOwners({ ...base, rootMaintainers: ['root-owner'], fallbackToRoot: false })).toEqual(['fb'])
  })

  it('matches unlabeled issues via template module fields and supports reassign wording', () => {
    expect(matchModulesByText(modules, 'Bug', '所属模块: inference\n详情')).toEqual(['inference'])
    expect(matchModulesByText(modules, '[docs] typo', 'fix typo')).toEqual(['docs'])
    expect(classify('@SunMao666 转派给 @writer', 'issue')).toBe('assign')
    expect(namedAssignees('@SunMao666 转派给 @writer', 'SunMao666')).toEqual(['writer'])
    expect(allowed('reject', 'pull', 'external', 'external', ['owner'], ['owner'])).toBe(true)
    expect(allowed('merge', 'pull', 'external', 'external', ['owner'], ['owner'])).toBe(false)
    expect(allowed('close', 'issue', 'root', 'external', [], ['root'])).toBe(true)
  })

  it('allows closing an issue before the content check passes, blocks merge on failing CI, and guides external fork PR degradation', async () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'wf-new-')), 'db'))
    stores.push(store)
    const current = (): Settings => SettingsSchema.parse({
      issueCheck: { enabled: true, blockAccept: true },
      policy: { workflow: { fallback: ['fb'], prByPath: true, requireCiForMerge: true, fallbackToRoot: true } },
    })
    store.saveSettings(current())
    let ciState: 'failure' | 'success' = 'failure'
    let closedIssue: number | undefined
    let mergedPr: number | undefined
    const comments: string[] = []
    const itemMap = new Map<number, ForgeItem>([
      [20, { number: 20, title: 'Bad issue', body: 'empty', state: 'open', user: { login: 'author' }, labels: [], assignees: [] }],
      [21, { number: 21, title: 'Fix', body: 'Fixes #20', state: 'open', user: { login: 'outsider' }, labels: [], assignees: [{ login: 'owner' }], head: { sha: 's1' }, headRepo: 'outsider/demo', maintainerCanModify: false, pullRequest: true }],
    ])
    const forge: Forge = {
      source: 'github', hostLabel: 'GitHub', repository: 'acme/demo', login: 'SunMao666',
      load: async n => itemMap.get(n)!,
      comments: async () => [],
      changedPaths: async () => [],
      maintainers: async () => '- owner\n',
      readFile: async () => undefined,
      listDirectory: async () => [],
      comment: async (_n, body) => { comments.push(body) },
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async () => {},
      closeIssue: async n => { closedIssue = n },
      closePull: async () => {},
      merge: async n => { mergedPr = n; return { merged: true } },
      checkStatus: async () => ({ state: ciState, detail: ciState === 'failure' ? 'unit-tests' : undefined }),
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 0,
      prepareReviewWorktree: async () => '/tmp',
    }
    const started: Ticket[] = []
    let engine: Engine
    const executor = { start: (ticket: Ticket) => { started.push(ticket); engine.assignmentStarted(ticket.id, 'a') }, deliver: () => {}, stop: () => {} }
    engine = new Engine({ repo: store, scope: { scope: () => ({ listened: true, observed: false }) },
      policy: () => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'delegated' }),
        revalidate: () => true, admitsInferred: () => false }),
      assessor: { request: () => {} }, executor, outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
      prepareTicket: (ticket, outcome) => ({ ...ticket, execution: ticketExecution(ticket, outcome, current(), '/tmp/dsh-work') }) })
    const workflow = new WorkflowDispatch(() => ({}) as Commands, store, current, engine, () => 'SunMao666', () => {}, undefined, undefined, undefined, undefined, new ForgeRegistry({ github: () => forge }))
    // 1. Author can close issue #20 even before issue check passes.
    await workflow.mention(mention('c1', 20, 'author', '@SunMao666 关闭'))
    expect(closedIssue).toBe(20)
    // 2. Merge is blocked while CI is failing, then succeeds and closes linked issue when CI passes.
    await workflow.mention(mention('m-fail', 21, 'owner', '@SunMao666 合入', true))
    expect(mergedPr).toBeUndefined()
    expect(comments.at(-1)).toContain('CI 检查未通过')
    ciState = 'success'
    closedIssue = undefined
    await workflow.mention(mention('m-ok', 21, 'owner', '@SunMao666 合入', true))
    expect(mergedPr).toBe(21)
    expect(closedIssue).toBe(20)
    // 3. External fork PR code modification includes graceful degradation instruction.
    const forkContext = contextFor('code', { place: 'pull', number: 21, title: 'Fix', body: '', author: 'outsider', assignees: ['owner'], comments: [], request: '@SunMao666 修改代码', externalFork: true }, 'SunMao666')
    expect(forkContext.scope).toContain('external fork without maintainer push permission')
  })

  it.each(['github', 'gitcode'] as const)('verifies the full end-to-end workflow lifecycle on %s', async source => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), `wf-e2e-${source}-`)), 'db'))
    stores.push(store)
    const prefs = { prByPath: true, requireCiForMerge: true, fallbackToRoot: false }
    const current = (): Settings => SettingsSchema.parse({
      issueCheck: { enabled: true, blockAccept: true, passedLabel: 'issue-passed', failedLabel: 'needs-more-info' },
      policy: {
        sources: { github: { allowed: [], fallback: [{ id: 'gh-fb' }] }, gitcode: { allowed: [], fallback: [{ id: 'gc-fb' }] } },
        workflow: prefs,
      },
    })
    store.saveSettings(current())

    const maintainersDoc = [
      '- root-lead',
      '',
      '## Modules',
      '- inference | @alice @bob | paths: src/inference | labels: inference',
      '- docs | @carol | paths: docs | labels: docs',
    ].join('\n')

    const items = new Map<string, ForgeItem>()
    const commentsByItem = new Map<string, { id: number; actor: string; text: string; at: string }[]>()
    const filesByPull = new Map<number, string[]>()
    const closedIssues: { number: number; reason?: string }[] = []
    const closedPulls: number[] = []
    const mergedPulls: number[] = []
    const reviewsTriggered: { number: number; when: string; source?: string }[] = []
    let nextCommentId = 1
    let ciState: 'failure' | 'pending' | 'success' = 'failure'
    let hasMaintainers = true
    const keyOf = (n: number, pull: boolean) => `${pull ? 'pull' : 'issue'}:${n}`
    const ensureComments = (n: number, pull: boolean) => {
      const k = keyOf(n, pull)
      if (!commentsByItem.has(k)) commentsByItem.set(k, [])
      return commentsByItem.get(k)!
    }

    const forge: Forge = {
      source, hostLabel: source === 'gitcode' ? 'GitCode' : 'GitHub', repository: 'acme/demo', login: 'SunMao666',
      load: async (n, pull) => {
        const found = items.get(keyOf(n, pull))
        if (!found) throw new Error(`missing ${keyOf(n, pull)}`)
        return { ...found, labels: [...found.labels], assignees: [...found.assignees] }
      },
      comments: async (n, pull) => [...ensureComments(n, pull)],
      changedPaths: async n => filesByPull.get(n) ?? [],
      maintainers: async () => hasMaintainers ? maintainersDoc : '',
      readFile: async path => path.endsWith('bug.md') ? '---\nname: Bug\n---\n## 问题描述\n\n## 复现步骤\n' : undefined,
      listDirectory: async dir => dir.includes('ISSUE_TEMPLATE') ? [{ name: 'bug.md', path: `${dir}/bug.md`, type: 'file' }] : [],
      comment: async (n, body, pull = false) => {
        ensureComments(n, pull).push({ id: nextCommentId++, actor: 'SunMao666', text: body, at: new Date().toISOString() })
      },
      updateComment: async (id, body, pull = false) => {
        for (const list of commentsByItem.values()) {
          const hit = list.find(item => item.id === id)
          if (hit) { hit.text = body; return }
        }
        void pull
      },
      addAssignee: async (n, login, pull) => {
        const found = items.get(keyOf(n, pull))!
        if (!found.assignees.some(p => p.login.toLowerCase() === login.toLowerCase())) found.assignees.push({ login })
      },
      setLabels: async (n, add, remove) => {
        const found = items.get(keyOf(n, false))!
        found.labels = found.labels.filter(l => l.name !== remove)
        if (!found.labels.some(l => l.name === add)) found.labels.push({ name: add })
      },
      closeIssue: async (n, reason) => {
        const found = items.get(keyOf(n, false))
        if (found) found.state = 'closed'
        closedIssues.push({ number: n, ...(reason ? { reason } : {}) })
      },
      closePull: async n => {
        const found = items.get(keyOf(n, true))
        if (found) found.state = 'closed'
        closedPulls.push(n)
      },
      merge: async n => {
        const found = items.get(keyOf(n, true))
        if (found) found.state = 'closed'
        mergedPulls.push(n)
        return { merged: true, sha: 'merged-sha' }
      },
      checkStatus: async () => ({ state: ciState, detail: ciState === 'success' ? undefined : `ci-${ciState}` }),
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 0,
      prepareReviewWorktree: async () => '/tmp',
    }
    const forges = new ForgeRegistry({ [source]: () => forge })
    const started: Ticket[] = []
    const steered: { ticketId: string; text: string }[] = []
    let engine: Engine
    const executor = {
      start: (ticket: Ticket) => { started.push(ticket); engine.assignmentStarted(ticket.id, ticket.assignments.at(-1)!.id) },
      deliver: (ticket: Ticket) => { steered.push({ ticketId: ticket.id, text: 'delivered' }) },
      stop: () => {},
    }
    engine = new Engine({
      repo: store, scope: { scope: () => ({ listened: true, observed: false }) },
      policy: () => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'delegated' }), revalidate: () => true, admitsInferred: () => false }),
      assessor: { request: () => {} }, executor, outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
      prepareTicket: (ticket, outcome) => ({ ...ticket, execution: ticketExecution(ticket, outcome, current(), '/tmp/dsh-work') }),
    })
    const checks = new IssueCheckDispatch(new Context(), () => ({}) as Commands, store, current, new AbortController().signal, () => {}, undefined, forges)
    const workflow = new WorkflowDispatch(() => ({}) as Commands, store, current, engine, () => 'SunMao666', () => {},
      (n, when, src) => { reviewsTriggered.push({ number: n, when, source: src }) }, undefined, undefined, undefined, forges)
    const trig = (id: string, number: number, actor: string, text: string, isPr = false): Trigger => {
      const threadId = source === 'gitcode' ? `${isPr ? 'pull' : 'issue'}:${number}` : String(number)
      return {
        id, source, threads: [{ source, id: threadId }], actor: { source, id: actor }, human: true, at: '2026-09-09T00:00:00.000Z', text,
        channel: { source, thread: `${source}:${threadId}`, address: { number: String(number), ...(isPr ? { isPr: 'true' } : {}) } },
        meta: { number, isPr },
      }
    }

    // Stage 1: Developer submits an incomplete Issue #10 -> check fails -> label & reminder posted -> triage skips.
    items.set(keyOf(10, false), { number: 10, title: 'hi', body: 'broken', state: 'open', user: { login: 'dev' }, labels: [], assignees: [] })
    await checks.run(10, false, source)
    await workflow.triageIssue(10, source)
    expect(items.get(keyOf(10, false))!.labels.map(l => l.name)).toContain('needs-more-info')
    expect(items.get(keyOf(10, false))!.assignees).toEqual([])
    // Mention before check passes is refused for explain, but allowed for close!
    await workflow.mention(trig('e-blocked', 10, 'dev', '@SunMao666 解释一下'))
    expect(started).toHaveLength(0)

    // Stage 2: Developer edits Issue #10 to complete template (with module field, no labels) -> check passes -> triage assigns ALL module maintainers (@alice & @bob).
    items.get(keyOf(10, false))!.title = 'Inference crash on empty batch'
    items.get(keyOf(10, false))!.body = '所属模块: inference\n\n## 问题描述\nCalling run() with an empty batch throws TypeError.\n\n## 复现步骤\n1. Run inference with [].\n2. Observe crash.'
    await checks.run(10, false, source)
    await workflow.triageIssue(10, source)
    expect(items.get(keyOf(10, false))!.labels.map(l => l.name)).toContain('issue-passed')
    expect(items.get(keyOf(10, false))!.labels.map(l => l.name)).not.toContain('needs-more-info')
    expect(items.get(keyOf(10, false))!.assignees.map(p => p.login)).toEqual(['alice', 'bob'])
    expect(ensureComments(10, false).some(c => c.text.includes('@alice @bob'))).toBe(true)

    // Stage 3: Discussion & Design permissions + Reassign.
    // Issue creator may explain, may NOT design or code.
    await workflow.mention(trig('e-ok', 10, 'dev', '@SunMao666 分析一下原因'))
    expect(started.at(-1)?.mandate.basis).toMatchObject({ via: 'delegation', task: 'explain' })
    const countAfterExplain = started.length
    await workflow.mention(trig('c-denied', 10, 'dev', '@SunMao666 启动开发'))
    expect(started).toHaveLength(countAfterExplain)
    // Maintainer may design and reassign.
    await workflow.mention(trig('d-ok', 10, 'alice', '@SunMao666 出个方案'))
    expect(started.at(-1)?.mandate.basis).toMatchObject({ via: 'delegation', task: 'design' })
    await workflow.mention(trig('reassign', 10, 'alice', '@SunMao666 转派给 @carol'))
    expect(items.get(keyOf(10, false))!.assignees.map(p => p.login)).toContain('carol')

    // Stage 4: Code development ticket + PR reuse via ticket.follows.
    await workflow.mention(trig('code-ok', 10, 'bob', '@SunMao666 启动开发'))
    const codeTicket = started.at(-1)!
    expect(codeTicket.mandate.basis).toMatchObject({ via: 'delegation', task: 'code' })
    // Simulate PR #10 (same number as Issue #10 — tests GitCode Issue/PR separation too!) bound to codeTicket.
    const prThreadKey = source === 'gitcode' ? 'gitcode:pull:10' : 'github:10'
    const storedCode = store.tickets.get(codeTicket.id)!
    storedCode.follows = [{ thread: prThreadKey, own: true }]
    store.tickets.save(storedCode)
    items.set(keyOf(10, true), { number: 10, title: 'Fix empty batch', body: 'Fixes #10', state: 'open', user: { login: 'SunMao666' }, labels: [], assignees: [{ login: 'alice' }, { login: 'bob' }], head: { sha: 'sha-pr10' }, headRepo: 'acme/demo', pullRequest: true })
    // PR-stage @superagent code modification reuses the open codeTicket instead of opening a duplicate.
    const beforePrCode = started.length
    await workflow.mention(trig('pr-mod', 10, 'alice', '@SunMao666 改代码加个单测', true))
    expect(started).toHaveLength(beforePrCode)
    expect(steered.some(s => s.ticketId === codeTicket.id)).toBe(true)

    // Stage 4b: Direct external cross-module PR #30 -> assigns ALL maintainers across BOTH hit modules + triggers auto review.
    items.set(keyOf(30, true), { number: 30, title: 'Cross-module PR', body: 'Fixes #10', state: 'open', user: { login: 'external' }, labels: [], assignees: [], head: { sha: 'sha-30' }, headRepo: 'external/demo', maintainerCanModify: false, pullRequest: true })
    filesByPull.set(30, ['src/inference/a.ts', 'docs/readme.md'])
    await workflow.triagePull(30, source)
    expect(items.get(keyOf(30, true))!.assignees.map(p => p.login)).toEqual(['alice', 'bob', 'carol'])
    expect(reviewsTriggered).toContainEqual({ number: 30, when: 'pr_bound', source })

    // Stage 5: External PR creator can reject their own PR (without closing Issue #10), cannot merge.
    await workflow.mention(trig('ext-merge', 30, 'external', '@SunMao666 合入', true))
    expect(mergedPulls).toEqual([])
    await workflow.mention(trig('ext-reject', 30, 'external', '@SunMao666 拒绝', true))
    expect(closedPulls).toEqual([30])
    expect(closedIssues).toEqual([]) // Linked issue #10 stays open!

    // Stage 5b: Responsible maintainer merges PR #10 -> blocked on failing/pending CI -> succeeds on passing CI and closes Issue #10!
    await workflow.mention(trig('merge-fail', 10, 'alice', '@SunMao666 合入', true))
    expect(mergedPulls).toEqual([])
    ciState = 'pending'
    await workflow.mention(trig('merge-pend', 10, 'alice', '@SunMao666 合入', true))
    expect(mergedPulls).toEqual([])
    ciState = 'success'
    await workflow.mention(trig('merge-ok', 10, 'alice', '@SunMao666 合入', true))
    expect(mergedPulls).toEqual([10])
    expect(closedIssues).toEqual([{ number: 10, reason: 'completed' }])

    // Stage 6: Fallback rule when repo has no MAINTAINERS file (per-host fallback!).
    hasMaintainers = false
    items.set(keyOf(40, false), { number: 40, title: 'No maintainers repo', body: 'body', state: 'open', user: { login: 'dev' }, labels: [], assignees: [] })
    store.set(source === 'gitcode' ? KV.gitcode.check('40') : KV.issueCheck.result('40'), { fingerprint: 'ok', passed: true, status: 'passed' })
    await workflow.triageIssue(40, source)
    expect(items.get(keyOf(40, false))!.assignees.map(p => p.login)).toEqual([source === 'gitcode' ? 'gc-fb' : 'gh-fb'])
  })

  it('supports admin override at any stage, per-host fallback, and denies planned assignee when platform assign fails', async () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'wf-admin-')), 'db'))
    stores.push(store)
    const current = (): Settings => SettingsSchema.parse({
      issueCheck: { enabled: true, blockAccept: true },
      policy: {
        sources: { github: { allowed: [{ id: 'boss' }], fallback: [{ id: 'planned-fb' }] }, gitcode: { allowed: [], fallback: [{ id: 'gc-fb' }] } },
        workflow: { prByPath: true, requireCiForMerge: false, fallbackToRoot: false },
      },
    })
    store.saveSettings(current())
    const items = new Map<number, ForgeItem>([
      [50, { number: 50, title: 'PR', body: '', state: 'open', user: { login: 'outsider' }, labels: [], assignees: [], head: { sha: 's1' }, pullRequest: true }],
      [51, { number: 51, title: 'Unchecked', body: 'x', state: 'open', user: { login: 'dev' }, labels: [], assignees: [] }],
    ])
    let merged = 0
    const forge: Forge = {
      source: 'github', hostLabel: 'GitHub', repository: 'acme/demo', login: 'SunMao666',
      load: async n => ({ ...items.get(n)!, assignees: [...items.get(n)!.assignees] }),
      comments: async () => [],
      changedPaths: async () => [],
      maintainers: async () => '',
      readFile: async () => undefined,
      listDirectory: async () => [],
      comment: async () => {},
      updateComment: async () => {},
      addAssignee: async () => { throw new Error('GitHub rejected assignee') },
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async n => { merged = n; return { merged: true } },
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 0,
      prepareReviewWorktree: async () => '/tmp',
    }
    const started: Ticket[] = []
    let engine: Engine
    const executor = { start: (ticket: Ticket) => { started.push(ticket); engine.assignmentStarted(ticket.id, ticket.assignments.at(-1)!.id) }, deliver: () => {}, stop: () => {} }
    engine = new Engine({ repo: store, scope: { scope: () => ({ listened: true, observed: false }) },
      policy: () => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'delegated' }), revalidate: () => true, admitsInferred: () => false }),
      assessor: { request: () => {} }, executor, outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
      prepareTicket: (ticket, outcome) => ({ ...ticket, execution: ticketExecution(ticket, outcome, current(), '/tmp/dsh-work') }) })
    const workflow = new WorkflowDispatch(() => ({}) as Commands, store, current, engine, () => 'SunMao666', () => {}, undefined, undefined, undefined, undefined, new ForgeRegistry({ github: () => forge }))
    // Planned fallback owner failed to be assigned on GitHub -> MUST NOT be able to merge PR #50.
    await workflow.triagePull(50, 'github')
    await workflow.mention(mention('fb-merge', 50, 'planned-fb', '@SunMao666 合入', true))
    expect(merged).toBe(0)
    // Admin account ('boss' in policy.sources.github.allowed) CAN merge PR #50 and CAN start code work on unchecked issue #51!
    await workflow.mention(mention('admin-merge', 50, 'boss', '@SunMao666 合入', true))
    expect(merged).toBe(50)
    await workflow.mention(mention('admin-code', 51, 'boss', '@SunMao666 启动开发', false))
    expect(started.at(-1)?.mandate.basis).toMatchObject({ via: 'delegation', task: 'code' })
  })

  it('supports @mention stop to cancel an active ticket, blocks CI-failing merge, and replies cleanly on merge error', async () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'wf-stop-')), 'db'))
    stores.push(store)
    const current = () => SettingsSchema.parse({
      policy: {
        sources: { github: { allowed: [{ id: 'boss' }] } },
        workflow: { requireCiForMerge: true },
      },
      issueCheck: { enabled: false },
    })
    const replies: string[] = []
    let ciState: 'failure' | 'pending' | 'success' = 'failure'
    let mergeMode: 'ok' | 'reject403' = 'reject403'
    const closedIssues: number[] = []
    const forge: Forge = {
      source: 'github', hostLabel: 'GitHub', repository: 'acme/app', login: 'SunMao666',
      load: async (number, pull) => ({
        number, title: pull ? 'PR fix' : 'Issue task', body: pull ? 'Fixes #60' : 'desc',
        state: 'open', user: { login: 'author' }, labels: [], assignees: [], ...(pull ? { head: { sha: 'abc' }, pullRequest: true } : {}),
      }),
      comments: async () => [],
      changedPaths: async () => ['src/a.ts'],
      maintainers: async () => 'root-owner\n',
      readFile: async () => undefined,
      listDirectory: async () => [],
      comment: async (_n, body) => { replies.push(body) },
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async () => {},
      closeIssue: async n => { closedIssues.push(n) },
      closePull: async () => {},
      checkStatus: async () => ({ state: ciState, detail: ciState === 'success' ? undefined : 'unit-test' }),
      merge: async () => mergeMode === 'ok'
        ? { merged: true, sha: 'm1' }
        : { merged: false, message: 'refusing to allow PAT to update workflow without workflow scope (HTTP 403)' },
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 0,
      prepareReviewWorktree: async () => '/tmp',
    }
    const stoppedIds: string[] = []
    let engine: Engine
    const executor = {
      start: (ticket: Ticket) => { engine.assignmentStarted(ticket.id, ticket.assignments.at(-1)!.id) },
      deliver: () => {},
      stop: (ticket: Ticket) => { stoppedIds.push(ticket.id) },
    }
    engine = new Engine({ repo: store, scope: { scope: () => ({ listened: true, observed: false }) },
      policy: () => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'delegated' }), revalidate: () => true, admitsInferred: () => false }),
      assessor: { request: () => {} }, executor, outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
      prepareTicket: (ticket, outcome) => ({ ...ticket, execution: ticketExecution(ticket, outcome, current(), '/tmp/dsh-work') }) })
    const workflow = new WorkflowDispatch(() => ({}) as Commands, store, current, engine, () => 'SunMao666', () => {}, undefined, undefined, undefined, undefined, new ForgeRegistry({ github: () => forge }))

    // 1. Open a design ticket on Issue #60, then test bystander refusal vs author stop
    await workflow.mention(mention('open-60', 60, 'boss', '@SunMao666 出个方案', false))
    expect(store.tickets.open()).toHaveLength(1)
    await workflow.mention(mention('bystander-stop', 60, 'stranger', '@SunMao666 停止任务', false))
    expect(store.tickets.open()).toHaveLength(1)
    expect(replies.at(-1)).toContain('只有')
    await workflow.mention(mention('author-stop', 60, 'author', '@SunMao666 停止当前任务', false))
    expect(store.tickets.open()).toHaveLength(0)
    expect(stoppedIds).toHaveLength(1)
    expect(replies.at(-1)).toContain('已按 @author 的要求停止当前运行中的工单')
    // Repeating stop with no open ticket gives a friendly no-op reply
    await workflow.mention(mention('noop-stop', 60, 'author', '@SunMao666 停止', false))
    expect(replies.at(-1)).toContain('当前没有正在运行中的智能体工单')

    // 2. CI-gated merge: blocked on failure -> blocked on pending -> replies cleanly on 403 -> merges & closes #60 on success!
    await workflow.mention(mention('merge-fail', 61, 'boss', '@SunMao666 合入', true))
    expect(replies.at(-1)).toContain('CI 检查未通过（unit-test）')
    ciState = 'pending'
    await workflow.mention(mention('merge-pend', 61, 'boss', '@SunMao666 合入', true))
    expect(replies.at(-1)).toContain('CI 检查仍在运行中（unit-test）')
    ciState = 'success'
    await workflow.mention(mention('merge-403', 61, 'boss', '@SunMao666 合入', true))
    expect(replies.at(-1)).toContain('workflow scope (HTTP 403)')
    expect(closedIssues).toEqual([])
    mergeMode = 'ok'
    await workflow.mention(mention('merge-ok', 61, 'boss', '@SunMao666 合入', true))
    expect(replies.at(-1)).toContain('已按 @boss 的要求合入这条 PR。已关闭关联 Issue #60。')
    expect(closedIssues).toEqual([60])
  })
})
