import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IssueConfirmation } from '../src/app/issue-confirm.ts'
import { Store } from '../src/app/store.ts'
import { WorkflowDispatch } from '../src/app/workflow-dispatch.ts'
import { Engine, type Ticket, type Trigger } from '../src/core/index.ts'
import { ticketExecution, triggerMessage } from '../src/executor/dsh.ts'
import { CliError, type Commands } from '../src/infra/commands.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { ForgeRegistry, type Forge, type ForgeItem } from '../src/hosting/forge.ts'
import { allowed, classify, contextFor, matchModulesByText, namedAssignees, parseMentionAction, parseModules, resolveOwner, resolveOwners } from '../src/workflow/task.ts'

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
  expect(namedAssignees('@SunMao666 增加一个负责人 sunmao666', 'SunMao666')).toEqual(['sunmao666'])
})

it('lets the author explain or close, and only an assignee design, change code, merge or reject', () => {
  expect(allowed('explain', 'issue', 'author', 'author', [], [])).toBe(true)
  expect(allowed('code', 'issue', 'author', 'author', [], [])).toBe(false)
  expect(allowed('code', 'issue', 'owner', 'author', ['owner'], ['owner'])).toBe(true)
  expect(allowed('close', 'issue', 'author', 'author', ['owner'], ['owner'])).toBe(true)
  expect(allowed('merge', 'pull', 'author', 'author', ['author'], [])).toBe(false)
  expect(allowed('merge', 'pull', 'author', 'author', ['author'], ['author'])).toBe(true)
  expect(allowed('reject', 'pull', 'owner', 'author', ['owner'], ['owner'])).toBe(true)
  expect(allowed('explain', 'pull', 'author', 'author', ['author'], [])).toBe(false)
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
function world(options: { check?: boolean; fallback?: string[]; prByPath?: boolean; read?: (text: string, place: 'issue' | 'pull') => Promise<'explain' | 'design' | 'code' | 'assign' | 'close' | 'merge' | 'reject' | undefined> } = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'workflow-')), 'db'))
  stores.push(store)
  const git = new Git()
  const prefs = { check: options.check ?? false, fallback: options.fallback ?? ['guoqiangqi'], prByPath: options.prByPath ?? true }
  const current = (): Settings => SettingsSchema.parse({ issueCheck: { enabled: prefs.check, blockAccept: true },
    policy: { maintainer: { accept: true, implement: true, merge: true }, workflow: { fallback: prefs.fallback, prByPath: prefs.prByPath } } })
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
    expect(git.calls).toContainEqual({ method: 'PUT', path: 'pulls/8/merge', body: {} })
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
})
