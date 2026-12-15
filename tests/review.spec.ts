import { reviewConclusion } from '@community-workflows/policy-engine/review-conclusion'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterAll, expect, it, vi } from 'vitest'
import { reviewProgress } from '../src/app/review-dispatch.ts'
import { implementHoldRelay, issueCheckRelay, reviewRelay, reviewSummaryRelay } from '../src/app/notices.ts'
import { judgeIntent } from '../src/app/intent.ts'
import { acceptConfirmed, confirmationIntent, confirmDecision, delegatedMerge, developmentAsk, implementConfirmed, intentYes, isConfirmation, isImplementationGo, mergeConfirmed, mergeRefusal } from '../src/plugins/review/confirm.ts'
import { coverFiles, parseOwnership } from '../src/plugins/review/owners.ts'
import { completeReview, rulesOf } from '../src/plugins/review/plugin.ts'
import { anthropicBase, claudeProject, claudePrompt, claudeResult, claudeSections, discussionOf, profileName, providerRoute, reviewRepo, runClaude } from '../src/plugins/review/claude.ts'
import { combineReviews, earlierReviews, reviewPost, type ReviewPost } from '../src/plugins/review/format.ts'
import { ReviewRegistry, inheritReviewModel, mentionedPull, reviewMarker, type ReviewAgent, type ReviewFile, type ReviewJob } from '../src/plugins/review/registry.ts'
import { reviewerOf } from '../src/plugins/review/reviewer.ts'
import { ReviewSettingsSchema, appliedReview } from '../src/plugins/review/settings.ts'

// Keep Claude fixture transcripts in an isolated temporary home, never the user's real profile.
const reviewTestHome = vi.hoisted(() => ({ path: '' }))
vi.mock('node:os', async importOriginal => {
  const os = await importOriginal<typeof import('node:os')>()
  const { mkdtempSync } = await import('node:fs')
  reviewTestHome.path = mkdtempSync(os.tmpdir() + '/sa-review-home-')
  return { ...os, homedir: () => reviewTestHome.path }
})
afterAll(() => { if (reviewTestHome.path) rmSync(reviewTestHome.path, { recursive: true, force: true }) })

const rule = { ownership: 'either' as const, ownersFile: 'OWNERS', maintainersFile: 'MAINTAINERS' }
const agent = (id: string, enabled = true, model: ReviewAgent['model'] = { provider: 'moark', model: 'flash' }): ReviewAgent =>
  ({ id, name: id, focus: `${id} only`, enabled, model })

function filesOf(text: Record<string, string>): Map<string, string> { return new Map(Object.entries(text)) }

it('sends the prepared model config, including defaults, into the review call', async () => {
  const prepared = { provider: 'moark', model: 'deepseek-v4.1-flash', maxTokens: 2000, reasoningEffort: 'high' as const }
  let streamed: Record<string, unknown> | undefined
  const llm = { prepareCall: async (config: Record<string, unknown>) => {
    expect(config).toMatchObject({ provider: 'moark', model: 'deepseek-v4.1-flash', maxTokens: 8000 })
    return { config: prepared, stream: async function* (options: Record<string, unknown>) { streamed = options; yield { type: 'text-delta', text: '没有问题。' } } }
  } }
  await expect(completeReview(llm as never, { provider: 'moark', model: 'deepseek-v4.1-flash' }, 'system', 'user')).resolves.toBe('没有问题。')
  expect(streamed).toMatchObject(prepared)
})

it('reads a maintainer reply as yes only when the model ends with yes', async () => {
  const llm = { prepareCall: async (config: Record<string, unknown>) => {
    expect(config).toMatchObject({ maxTokens: 2048 })
    return { config, stream: async function* () {
      yield { type: 'text-delta', text: 'no' }
    } }
  } }
  await expect(judgeIntent(llm as never, { provider: 'moark', model: 'flash' }, 'implement', '可以开始写代码了')).resolves.toBe(false)
})

it('tells the main session what a review and an issue check posted', () => {
  const review = JSON.parse(reviewRelay(7, 'abc', 'requested', [{ agentId: 'correctness', status: 'posted', text: '边界漏了。' }]).text) as { kind: string; agents: { comment: string }[] }
  expect(review).toMatchObject({ kind: 'review_report', number: 7, head: 'abc', when: 'requested', agents: [{ agent: 'correctness', status: 'posted', comment: '边界漏了。' }] })
  const check = JSON.parse(issueCheckRelay(4, 'partial_match', false, '请补充需求描述').text) as { kind: string }
  expect(check).toMatchObject({ kind: 'issue_check_report', number: 4, status: 'partial_match', passed: false, comment: '请补充需求描述' })
  const held = JSON.parse(implementHoldRelay('ticket', 10, ['guoqiangqi']).text) as { kind: string; note: string }
  expect(held).toMatchObject({ kind: 'implement_hold', ticket: 'ticket', number: 10, people: ['guoqiangqi'] })
  expect(held.note).toContain('确认')
  const summary = JSON.parse(reviewSummaryRelay(7, 'abc', 'requested', '**Correctness**\n\n边界漏了。', 1).text) as { kind: string }
  expect(summary).toMatchObject({ kind: 'review_summary', number: 7, comments: 1, comment: '**Correctness**\n\n边界漏了。' })
})

it('posts line comments on the diff and the same summary shape for every agent', async () => {
  const patch = '@@ -1,2 +1,3 @@\n line\n-old\n+new\n'
  const reviews = registry(async () => JSON.stringify({
    summary: '空列表没有拦住。',
    comments: [
      { path: 'src/a.ts', line: 2, side: 'RIGHT', body: '新增行没有处理空列表。' },
      { path: 'src/a.ts', line: 99, side: 'RIGHT', body: '这行不在 diff 里。' },
      { path: 'missing.ts', line: 1, side: 'RIGHT', body: '文件不在本次改动里。' },
    ],
  }))
  reviews.add(agent('correctness'))
  const current = job([{ filename: 'src/a.ts', status: 'modified', patch }], { OWNERS: 'reviewers:\n- ada\n' })
  const [outcome] = await reviews.schedule(current)
  expect(outcome).toMatchObject({ status: 'posted', text: '空列表没有拦住。\n\n- `src/a.ts`: 这行不在 diff 里。\n- `missing.ts`: 文件不在本次改动里。' })
  expect(current.published[0]?.body.startsWith('This is by an automated agent, not a human.\n\n**correctness**\n\n空列表没有拦住。')).toBe(true)
  expect(current.published[0]?.comments).toEqual([
    { path: 'src/a.ts', line: 2, side: 'RIGHT', body: '**correctness**\n\n新增行没有处理空列表。' },
  ])
})

it('lets one Claude Code session review every concern without pasting the diff', async () => {
  const prompt = claudePrompt({ number: 7, head: 'abc', base: 'def', title: '修复边界', body: '请看空列表。', agents: [{ id: 'correctness', name: 'Correctness', focus: '边界。' }], resumed: false, discussion: '' })
  expect(prompt).toContain('git diff --stat def...HEAD')
  expect(prompt).toContain('Do not install dependencies, run the test suite, read node_modules, or inspect anything outside this checkout.')
  expect(prompt).toContain('"id":"correctness"')
  expect(prompt).not.toContain('@@')
  const again = claudePrompt({ number: 7, head: 'fff', base: 'def', title: '修复边界', body: '', agents: [{ id: 'correctness', name: 'Correctness', focus: '边界。' }], resumed: true, previousHead: 'abc', discussion: '请再看一眼' })
  expect(again).toContain('Continue this review')
  expect(again).toContain('If the diff is already in this session, reply with the JSON now.')
  expect(again).toContain('previously abc')
  expect(discussionOf(['This is by an automated agent, not a human.\n\n意见 <!-- dsh-superagent-review:correctness:abc -->', '请再看一眼'])).toBe('请再看一眼')
  expect(reviewRepo('GIT_SSH_COMMAND="ssh -i /k" git -C /repo fetch')).toEqual({ repo: '/repo', ssh: 'ssh -i /k' })
  expect(anthropicBase('https://api.moark.com/v1')).toBe('https://api.moark.com')
  expect(providerRoute([{ config: { providers: { moark: { baseURL: 'https://api.moark.com/v1', apiKeyEnv: 'MOARK_API_KEY', api: 'openai-completions' } } } }], 'moark')?.apiKeyEnv).toBe('MOARK_API_KEY')
  const session = '11111111-1111-4111-8111-111111111111'
  const transcript = join(homedir(), '.dsh', 'state', profileName(), 'review-claude', 'home', 'projects', claudeProject('/repo'), `${session}.jsonl`)
  mkdirSync(join(transcript, '..'), { recursive: true })
  writeFileSync(transcript, '{}\n')
  const calls: string[][] = []
  const previous = { base: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_API_KEY, token: process.env.ANTHROPIC_AUTH_TOKEN }
  process.env.ANTHROPIC_BASE_URL = 'https://open.bigmodel.cn/api/anthropic'
  process.env.ANTHROPIC_API_KEY = 'unrelated-key'
  process.env.ANTHROPIC_AUTH_TOKEN = 'unrelated-token'
  let result: Awaited<ReturnType<typeof runClaude>>
  try {
    result = await runClaude({ bin: 'claude', workspace: '/repo', sessionId: session, prompt: 'review', model: 'deepseek-v4.1-flash', baseURL: 'https://api.moark.com/v1', apiKey: 'test-key' }, async (file, args, env) => {
      calls.push([file, ...args])
      expect(env.ANTHROPIC_BASE_URL).toBe('https://api.moark.com')
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('test-key')
      expect(env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined()
      expect(env.CLAUDE_CONFIG_DIR).toBe(join(homedir(), '.dsh', 'state', profileName(), 'review-claude', 'home'))
      expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1')
      expect(env.DISABLE_AUTOUPDATER).toBe('1')
      expect(env.API_TIMEOUT_MS).toBe('600000')
      expect(args.join('\n')).not.toContain('test-key')
      return JSON.stringify({ session_id: session, result: JSON.stringify({ agents: [{ id: 'correctness', summary: '没问题。', comments: [] }] }) })
    })
  } finally {
    rmSync(transcript, { force: true })
    if (previous.base === undefined) delete process.env.ANTHROPIC_BASE_URL
    else process.env.ANTHROPIC_BASE_URL = previous.base
    if (previous.key === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previous.key
    if (previous.token === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN
    else process.env.ANTHROPIC_AUTH_TOKEN = previous.token
  }
  expect(claudeProject('/root/.dsh/state/superagent/review-worktrees/11')).toBe('-root--dsh-state-superagent-review-worktrees-11')
  expect(result).toMatchObject({ sessionId: session })
  expect(calls[0]).toEqual(expect.arrayContaining(['--bare', '--max-turns', '12', '--resume', session, '--model', 'deepseek-v4.1-flash', '--permission-mode', 'plan']))
  expect(calls[0]).not.toContain('--settings')
  expect(calls[0]).not.toContain('sonnet')
  const fresh = '22222222-2222-4222-8222-222222222222'
  await runClaude({ bin: 'claude', workspace: '/repo', sessionId: fresh, prompt: 'review', model: 'm', baseURL: 'https://api.example.com/v1', apiKey: 'k' }, async (_file, args) => {
    expect(args).toContain('--session-id')
    expect(args).not.toContain('--resume')
    expect(args[args.indexOf('--session-id') + 1]).toBe(fresh)
    return JSON.stringify({ session_id: fresh, result: '{"agents":[{"id":"correctness","summary":"新会话。","comments":[]}]}' })
  })
  expect(claudeSections('{"agents":[{"id":"","summary":"范围合适。","comments":[]}]}', ['maintainability'])[0]?.text).toContain('范围合适。')
  expect(calls[0]).not.toContain('--dangerously-skip-permissions')
  expect(claudeSections(result.text, ['correctness'])[0]?.text).toContain('没问题。')
  expect(claudeResult('noise\n{"result":"hello","session_id":"s"}')).toEqual({ text: 'hello', sessionId: 's' })
  expect(claudeResult(JSON.stringify({ is_error: true, subtype: 'error_max_turns', session_id: 's', result: '{"agents":[{"id":"correctness","summary":"还在。","comments":[]}]}' })).text).toContain('还在。')
  const recovered = await runClaude({ bin: 'claude', workspace: '/repo', sessionId: '33333333-3333-4333-8333-333333333333', prompt: 'review', model: 'm', baseURL: 'https://api.example.com/v1', apiKey: 'k' }, async (_file, args) => {
    if (args[args.indexOf('--max-turns') + 1] === '1') {
      expect(args.at(-1)).toContain('Do not call tools')
      return JSON.stringify({ session_id: '33333333-3333-4333-8333-333333333333', result: '{"agents":[{"id":"correctness","summary":"补上了。","comments":[]}]}' })
    }
    expect(args).toContain('--max-turns')
    return JSON.stringify({ session_id: '33333333-3333-4333-8333-333333333333', is_error: true, subtype: 'error_max_turns', result: '' })
  })
  expect(recovered.text).toContain('补上了。')
  await expect(runClaude({ bin: 'claude', workspace: '/repo', prompt: 'p', model: 'm', baseURL: 'https://api.example.com/v1', apiKey: 'k' }, async () => { throw new Error('invalid api key') })).rejects.toThrow('rejected the review model credentials')
  const timed = new Error('Command failed: claude --bare --model deepseek-v4.1-flash') as Error & { killed: boolean; stderr: string }
  timed.killed = true
  timed.stderr = '[claude-code:unrecognized_model] {"model":"deepseek-v4.1-flash","query_source":"sdk"}'
  await expect(runClaude({ bin: 'claude', workspace: '/repo', prompt: 'p', model: 'm', baseURL: 'https://api.example.com/v1', apiKey: 'k' }, async () => { throw timed })).rejects.toThrow('timed out before it returned a result')
  const warned = new Error('claude exited with code 1: [claude-code:unrecognized_model]') as Error & { stdout: string }
  warned.stdout = JSON.stringify({ session_id: session, result: JSON.stringify({ agents: [{ id: 'security', summary: '没有密钥。', comments: [] }] }) })
  await expect(runClaude({ bin: 'claude', workspace: '/repo', prompt: 'p', model: 'm', baseURL: 'https://api.example.com/v1', apiKey: 'k' }, async () => { throw warned })).resolves.toMatchObject({ text: expect.stringContaining('没有密钥。') })
  let callsToModel = 0
  const reviews = registry(async () => { callsToModel += 1; return 'unused' })
  reviews.add(agent('correctness'))
  reviews.add(agent('security'))
  const current = job([{ filename: 'a.ts', status: 'modified', patch: '+x' }], { OWNERS: 'reviewers:\n- ada\n' })
  current.cursor = async agents => agents.map(item => ({ id: item.id, text: JSON.stringify({ summary: `${item.id} 没问题。`, comments: [] }) }))
  const outcomes = await reviews.schedule(current)
  expect(callsToModel).toBe(0)
  expect(outcomes.map(item => item.status)).toEqual(['posted', 'posted'])
  expect(current.published).toHaveLength(1)
  expect(current.published[0]?.body).toContain('**correctness**')
  expect(current.published[0]?.body).toContain('**security**')
  const partial = job([{ filename: 'a.ts', status: 'modified', patch: '+x' }], { OWNERS: 'reviewers:\n- ada\n' })
  partial.cursor = async agents => agents.map(item => item.id === 'security'
    ? { id: item.id, error: 'Claude Code rejected the review model credentials' }
    : { id: item.id, text: JSON.stringify({ summary: `${item.id} 没问题。`, comments: [] }) })
  const mixed = await reviews.schedule(partial)
  expect(mixed).toEqual(expect.arrayContaining([
    { agentId: 'correctness', status: 'posted', text: 'correctness 没问题。' },
    { agentId: 'security', status: 'failed', reason: 'Claude Code rejected the review model credentials' },
  ]))
  expect(partial.published).toHaveLength(1)
})

it('carries earlier reviews into the next review of a new commit', async () => {
  let seen = ''
  const reviews = registry(async (_system, user) => { seen = user; return '空列表已经补上。' })
  reviews.add(agent('correctness'))
  const current = job([{ filename: 'a.ts', status: 'modified', patch: '+x' }], { OWNERS: 'reviewers:\n- ada\n' })
  current.history = async () => earlierReviews(
    [{ id: 1, commit_id: 'abc111111111', body: `This is by an automated agent, not a human.\n\n**correctness**\n\n空列表没有拦住。\n\n${reviewMarker('correctness', 'abc111111111')}` }],
    [{ pull_request_review_id: 1, path: 'src/a.ts', line: 2, body: '**correctness**\n\n新增行没有处理空列表。' }],
  )
  await reviews.schedule(current)
  expect(seen).toContain('空列表没有拦住。')
  expect(seen).toContain('src/a.ts:2')
  expect(seen).toContain('abc111111111'.slice(0, 12))
  expect(seen).not.toContain('dsh-superagent-review')
})

it('retries a review once when the model returns no text', async () => {
  let calls = 0
  const reviews = registry(async () => {
    calls += 1
    if (calls === 1) throw new Error('empty: the model stopped at the token limit')
    return '没有问题。'
  })
  reviews.add(agent('correctness'))
  const current = job([{ filename: 'a.ts', status: 'modified', patch: '+x' }], { OWNERS: 'reviewers:\n- ada\n' })
  expect(await reviews.schedule(current)).toEqual([{ agentId: 'correctness', status: 'posted', text: '没有问题。' }])
  expect(calls).toBe(2)
})

it('reads OWNERS people and an agents list, and MAINTAINERS mentions', () => {
  expect(parseOwnership('reviewers:\n- ada\nagents:\n- security\n- correctness\n')).toEqual({ people: ['ada'], agents: ['security', 'correctness'] })
  expect(parseOwnership('# Maintainers\n- Grace Hopper (@grace)\n')).toEqual({ people: ['grace'] })
  expect(parseOwnership('agents:\n')).toEqual({ people: [], agents: [] })
})

it('uses the nearest ownership file and lets a file without agents admit every agent', () => {
  const files = filesOf({
    OWNERS: 'reviewers:\n- root\n',
    'src/OWNERS': 'reviewers:\n- bob\nagents:\n- security\n',
    MAINTAINERS: '- Ann (@ann)\n',
  })
  expect(coverFiles(['src/app.ts'], files, rule)).toEqual({ covered: true, people: ['bob', 'ann'], agents: undefined })
  expect(coverFiles(['src/app.ts'], files, { ...rule, ownership: 'owners' })).toEqual({ covered: true, people: ['bob'], agents: ['security'] })
  expect(coverFiles(['README.md'], files, { ...rule, ownership: 'owners' })).toEqual({ covered: true, people: ['root'] })
  expect(coverFiles(['other.ts'], filesOf({}), rule)).toEqual({ covered: false, people: [] })
})

function registry(complete: (system: string, user: string) => Promise<string> = async () => 'No issue in this concern.') {
  return new ReviewRegistry(new Context(), rulesOf({ when: 'pr_bound,head_advanced', ownership: 'either', ownersFile: 'OWNERS', maintainersFile: 'MAINTAINERS', requireOwnership: true }),
    (_model, system, user) => complete(system, user))
}

function job(files: ReviewFile[], read: Record<string, string>, bodies: string[] = []): ReviewJob & { published: ReviewPost[] } {
  const published: ReviewPost[] = []
  return { when: 'pr_bound', number: 7, head: 'abc', title: '修复边界', body: '请看空列表。', files, published,
    read: async path => read[path], markers: async () => bodies, publish: async post => { published.push(post) } }
}

it('posts one comment per enabled agent the ownership file selects, and skips the others', async () => {
  const reviews = registry(async system => system.includes('security only') ? '这里有一个权限问题。' : '没有问题。')
  reviews.add(agent('correctness'))
  reviews.add(agent('security'))
  reviews.add(agent('maintainability', false))
  const current = job([{ filename: 'src/a.ts', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' }],
    { 'src/OWNERS': 'reviewers:\n- ada\nagents:\n- correctness\n- security\n- maintainability\n' })
  const outcomes = await reviews.schedule(current)
  expect(outcomes.map(item => item.agentId).sort()).toEqual(['correctness', 'security'])
  expect(outcomes.every(item => item.status === 'posted')).toBe(true)
  expect(current.published).toHaveLength(1)
  const post = current.published[0]
  expect(post?.body.startsWith('This is by an automated agent, not a human.\n\n**correctness**')).toBe(true)
  expect(post?.body).toContain('**security**')
  expect(post?.body).toContain('这里有一个权限问题。')
  expect(post?.body).toContain(reviewMarker('correctness', 'abc'))
  expect(post?.body).toContain(reviewMarker('security', 'abc'))
  expect(post?.comments).toEqual([])
})

it('skips a pull request the ownership files do not cover, a disabled switch, a missing model and a comment already posted', async () => {
  const reviews = registry()
  reviews.add(agent('correctness', false))
  expect(await reviews.schedule(job([{ filename: 'a.ts', status: 'added' }], {}))).toEqual([{ agentId: '*', status: 'skipped', reason: 'none-enabled' }])
  reviews.add(agent('correctness', true))
  expect((await reviews.schedule(job([{ filename: 'a.ts', status: 'added' }], {})))[0]).toMatchObject({ reason: 'not-covered' })
  reviews.add(agent('security', true, null))
  const uncovered = rulesOf({ when: 'head_advanced', ownership: 'either', ownersFile: 'OWNERS', maintainersFile: 'MAINTAINERS', requireOwnership: false })
  const open = new ReviewRegistry(new Context(), uncovered, async () => 'ok')
  open.add(agent('security', true, null))
  const missing = job([{ filename: 'a.ts', status: 'added' }], {})
  missing.when = 'head_advanced'
  expect(await open.schedule(missing)).toEqual([{ agentId: 'security', status: 'skipped', reason: 'no-model' }])
  expect(inheritReviewModel(agent('security', true, null), { provider: 'moark', model: 'flash' }).model).toEqual({ provider: 'moark', model: 'flash' })
  expect(inheritReviewModel(agent('security'), { provider: 'other', model: 'other' }).model).toEqual({ provider: 'moark', model: 'flash' })
  const mention = { human: true, addressed: 'mention', text: '@SunMao666 请评审', meta: { isPr: true, number: 7 } }
  expect(mentionedPull(mention, 7)).toBe(true)
  expect(mentionedPull({ ...mention, meta: { isPr: false, number: 3 }, text: '@SunMao666 看一下 #9' }, 9)).toBe(true)
  expect(mentionedPull({ ...mention, human: false }, 7)).toBe(false)
  expect(mentionedPull({ ...mention, addressed: undefined }, 7)).toBe(false)
})

it('reviews when the main session was asked, even if the auto-review switch is off', async () => {
  const reviews = registry()
  reviews.add(agent('correctness', false))
  const asked = job([{ filename: 'a.ts', status: 'modified', patch: '+x' }], { OWNERS: 'reviewers:\n- ada\n' })
  asked.when = 'requested'
  expect(await reviews.schedule(asked)).toEqual([{ agentId: 'correctness', status: 'posted', text: 'No issue in this concern.' }])
  const posted = registry()
  posted.add(agent('correctness'))
  const again = job([{ filename: 'a.ts', status: 'modified', patch: '+x' }], { OWNERS: 'reviewers:\n- ada\n' }, [reviewMarker('correctness', 'abc')])
  expect(await posted.schedule(again)).toEqual([{ agentId: 'correctness', status: 'skipped', reason: 'already-posted' }])
  expect(again.published).toEqual([])
})

it('keeps going when one agent fails and ignores an event the rule does not list', async () => {
  const reviews = new ReviewRegistry(new Context(), rulesOf({ when: 'pr_bound', ownership: 'owners', ownersFile: 'OWNERS', maintainersFile: 'MAINTAINERS', requireOwnership: true }),
    async (_model, system) => { if (system.includes('security only')) throw new Error('offline'); return 'Fine.' })
  reviews.add(agent('correctness'))
  reviews.add(agent('security'))
  const current = job([{ filename: 'a.ts', status: 'modified', patch: '+x' }], { OWNERS: 'reviewers:\n- ada\n' })
  const outcomes = await reviews.schedule(current)
  expect(outcomes).toEqual(expect.arrayContaining([
    { agentId: 'correctness', status: 'posted', text: 'Fine.' },
    { agentId: 'security', status: 'failed', reason: 'offline' },
  ]))
  expect(current.published).toHaveLength(1)
  current.when = 'head_advanced'
  expect(await reviews.schedule(current)).toEqual([{ agentId: '*', status: 'skipped', reason: 'event' }])
})

it('refuses a reviewer model that is only half set', () => {
  expect(reviewerOf({ id: 'security', name: 'Security', focus: 'Secrets.', enabled: true, provider: 'moark', model: 'flash' }).model).toEqual({ provider: 'moark', model: 'flash' })
  expect(reviewerOf({ id: 'security', name: 'Security', focus: 'Secrets.', enabled: true, provider: 'moark', model: 'flash', reasoningEffort: 'high' }).model).toEqual({ provider: 'moark', model: 'flash', reasoningEffort: 'high' })
  expect(() => reviewerOf({ id: 'security', name: 'Security', focus: 'Secrets.', enabled: false, provider: 'moark', model: '' })).toThrow(/both a provider and a model/)
})

it('uses a saved review row in place of the installed agent with the same id', () => {
  const installed = [agent('security', false, null), agent('correctness', true)]
  const saved = ReviewSettingsSchema.parse({ agents: [{ id: 'security', name: 'Security', focus: 'secrets only', enabled: true, model: { provider: 'moark', model: 'flash' } }] })
  const plan = appliedReview(installed, saved)
  expect(plan.agents).toEqual([
    { id: 'security', name: 'Security', focus: 'secrets only', enabled: true, model: { provider: 'moark', model: 'flash' } },
    installed[1],
  ])
  expect(plan.rules).toMatchObject({ when: ['pr_bound', 'head_advanced'], requireOwnership: false, maintainersFile: 'MAINTAINERS' })
})

it('holds an issue ticket until a core person confirms, and lets the requester through when they are one', () => {
  expect(isConfirmation('@ada 确认')).toBe(true)
  expect(isConfirmation('先不要确认')).toBe(false)
  expect(isConfirmation('confirmed the plan')).toBe(false)
  const people = ['ada']
  expect(confirmDecision({ enabled: true, isIssue: true, requester: 'guoqiangqi', people, comments: [] })).toEqual({ hold: true, reason: 'needs-core', people })
  expect(confirmDecision({ enabled: true, isIssue: true, requester: 'Ada', people, comments: [] })).toEqual({ hold: false })
  expect(confirmDecision({ enabled: true, isIssue: true, requester: 'guoqiangqi', people, comments: [{ actor: 'ada', text: '@bot 确认' }] })).toEqual({ hold: false })
  expect(confirmDecision({ enabled: true, isIssue: true, requester: 'guoqiangqi', people: [], comments: [] })).toMatchObject({ hold: true, reason: 'no-core' })
  expect(confirmDecision({ enabled: true, isIssue: false, requester: 'guoqiangqi', people, comments: [] })).toEqual({ hold: false })
  expect(confirmDecision({ enabled: false, isIssue: true, requester: 'guoqiangqi', people, comments: [] })).toEqual({ hold: false })
  expect(acceptConfirmed(people, 'guoqiangqi', [])).toBe(false)
  expect(acceptConfirmed(people, 'Ada', [])).toBe(true)
  expect(acceptConfirmed(people, 'guoqiangqi', [{ actor: 'ada', text: '确认' }])).toBe(true)
  const opened = [{ actor: 'ada', text: '确认', origin: true }]
  expect(developmentAsk('收到，开始处理。', false, ['ada'])).toBe('收到，开始处理。')
  expect(developmentAsk('收到。如需立即执行代码开发，请再确认。', false, ['ada'])).toBe('收到。')
  expect(developmentAsk('收到，开始处理。', true, ['ada'])).toBe('收到，开始处理。 如需立即执行代码开发，请 @ada 再回复一次，说明可以开始，并 @ 智能体。')
  expect(confirmationIntent('可以开始写代码了', 'implement')).toBe('ask')
  expect(confirmationIntent('先不要做', 'implement')).toBe('no')
  expect(confirmationIntent('@SunMao666 启动开发', 'merge')).toBe('ask')
  expect(intentYes('先想一下\nyes')).toBe(true)
  expect(intentYes('yes, start')).toBe(false)
  expect(developmentAsk('收到。', true, [])).toContain('MAINTAINERS 里的人')
  expect(isImplementationGo('@SunMao666 启动开发')).toBe(true)
  expect(isConfirmation('@SunMao666 启动开发')).toBe(false)
  expect(implementConfirmed(people, [{ actor: 'ada', text: '@bot 启动开发' }], true)).toBe(true)
  expect(implementConfirmed(people, opened, true)).toBe(false)
  expect(implementConfirmed(people, [...opened, { actor: 'ada', text: '确认' }], true)).toBe(true)
  expect(implementConfirmed(people, opened, false)).toBe(true)
  const ready = '2026-12-03T08:00:00.000Z'
  expect(mergeConfirmed(people, [{ actor: 'ada', text: '确认', at: '2026-12-03T07:00:00.000Z' }], ready)).toBeUndefined()
  expect(mergeConfirmed(people, [{ actor: 'ada', text: '确认', at: ready }], ready)).toBe(ready)
  expect(mergeConfirmed(people, [{ actor: 'guoqiangqi', text: '确认', at: ready }], ready)).toBeUndefined()
  const confirmed = (number: number) => number === 7
  expect(mergeRefusal('git merge origin/main', true, confirmed)).toBeUndefined()
  expect(mergeRefusal('gh pr merge 7 --disable-auto', true, () => false)).toBeUndefined()
  expect(mergeRefusal('gh pr merge 7 --auto', false, () => false)).toBeUndefined()
  expect(mergeRefusal('gh pr merge 7 --auto', true, confirmed)).toBeUndefined()
  expect(mergeRefusal('gh pr merge 8 --auto && gh api repos/a/b/pulls/8/merge', true, confirmed)).toMatch(/#8/)
  expect(mergeRefusal('gh pr merge --auto', true, confirmed)).toMatch(/the pull request/)
  expect(delegatedMerge(false, 'guoqiangqi', [], false)).toBeUndefined()
  expect(delegatedMerge(true, 'Ada', people, false)).toBeUndefined()
  expect(delegatedMerge(true, 'guoqiangqi', people, true)).toBeUndefined()
  expect(delegatedMerge(true, 'guoqiangqi', people, false)).toMatch(/MAINTAINERS/)
  expect(delegatedMerge(true, 'guoqiangqi', [], false)).toMatch(/names no account/)
})

it('shows a posted review ahead of a failure, and a round cap as waiting', () => {
  expect(reviewProgress(true, false, [{ status: 'failed' }, { status: 'posted' }])).toBe('posted')
  expect(reviewProgress(false, true, [])).toBe('waiting')
  expect(reviewProgress(false, false, [{ status: 'failed', reason: 'timed out' }])).toBe('failed')
  expect(reviewProgress(false, false, [{ status: 'skipped', reason: 'already-posted' }])).toBe('posted')
  expect(reviewProgress(false, false, [{ status: 'skipped', reason: 'not-covered' }])).toBe('skipped')
})

it('appends structured final conclusion and next-step advice to single and combined PR review comments', () => {
  const patch = '@@ -1,2 +1,3 @@\n line\n-old\n+new\n'
  const files: ReviewFile[] = [{ filename: 'src/a.ts', status: 'modified', patch }]

  // 1. Findings present -> changes_requested conclusion + contributor fix advice
  const fixPost = reviewPost(
    agent('correctness'),
    JSON.stringify({
      summary: '空列表没有拦住。',
      comments: [{ path: 'src/a.ts', line: 2, side: 'RIGHT', body: '新增行没有处理空列表。' }],
    }),
    'sha-1',
    files,
  )!
  expect(fixPost.body).toContain('### 最终结论与下一步建议')
  expect(fixPost.body).toContain('**最终结论**：建议修改后再合入（共 1 条意见）')
  expect(fixPost.body).toContain('**下一步动作建议**：请提交者按上述评审意见修改代码并推送新提交')

  // 2. Approved (clean) -> approved conclusion without defect keywords that would mislead reviewConclusion()
  const okPost = reviewPost(
    agent('correctness'),
    JSON.stringify({ summary: '逻辑清晰，未发现问题。', comments: [] }),
    'sha-2',
    files,
  )!
  expect(okPost.body).toContain('### 最终结论与下一步建议')
  expect(okPost.body).toContain('**最终结论**：评审通过（未发现明显问题，具备合入条件）')
  expect(okPost.body).toContain('**下一步动作建议**：提交者无需改动；请维护者核对门禁状态后推进合入。')

  // 3. Explicit conclusion/nextStep from model JSON are preserved
  const customPost = reviewPost(
    agent('testing'),
    JSON.stringify({
      summary: '核心逻辑正确，建议补充一条单测。',
      conclusion: '建议修改（缺少空输入回归测试）',
      nextStep: '请提交者在 tests/a.spec.ts 补充空数组用例并重新推送。',
      comments: [],
    }),
    'sha-3',
    files,
  )!
  expect(customPost.body).toContain('**最终结论**：建议修改（缺少空输入回归测试）')
  expect(customPost.body).toContain('**下一步动作建议**：请提交者在 tests/a.spec.ts 补充空数组用例并重新推送。')

  // 4. Combined multi-agent review merges conclusions into one unified footer
  const combined = combineReviews(
    [
      { agent: agent('correctness'), post: okPost },
      { agent: agent('security'), post: fixPost },
    ],
    'sha-4',
  )!
  expect(combined.body).toContain('### 最终结论与下一步建议')
  expect(combined.body).toContain('**最终结论**：建议修改后再合入（共 1 条意见）')
  expect(combined.body).toContain('<!-- dsh-superagent-review:correctness:sha-4 -->')
  expect(combined.body).toContain('<!-- dsh-superagent-review:security:sha-4 -->')
})

it('keeps a cross-guide follow-up as a comment when combining three favorable review summaries', () => {
  const path = 'docs/zh/invocation/quick_op_invocation.md'
  const files = [{ filename: path, status: 'modified', patch: '@@ -73 +73 @@\n-单击\n+点击' }]
  const body = '术语对齐正确且仅此一处，与 CONTRIBUTING_DOCS.md 第 74 行“统一使用点击而非单击”一致。补充说明（非阻塞）：同一术语在仓库内仍有重复差异，docs/zh/install/quick_install.md 第 27、31 行仍写作“单击”，建议在 issue #7 中另行跟踪，避免扩散范围。'
  const parts = ['correctness', 'security', 'maintainability'].map(id => {
    const reviewer = agent(id)
    const comments = id === 'maintainability' ? [{ path, line: 73, body }] : []
    const post = reviewPost(reviewer, JSON.stringify({ summary: '本次改动正确，未发现问题。', comments }), 'abc', files)!
    return { agent: reviewer, post }
  })
  const combined = combineReviews(parts, 'abc')
  for (const post of [parts[2]!.post, combined]) {
    expect(post.body).toContain('已评审（仅有非阻塞建议，请维护者复核）')
    expect(post.body).not.toMatch(/建议修改后再合入|请提交者按上述评审意见|评审通过|具备合入条件/)
    expect(post.comments[0]?.body).toContain(body)
    expect(post).not.toHaveProperty('event')
    expect(reviewConclusion(post.body)).toBe('commented')
  }
  expect(combined).not.toHaveProperty('assessment')
  expect(reviewConclusion(combined.body, 'COMMENT')).toBe('commented')
  expect(reviewConclusion(combined.body, 'REQUEST_CHANGES')).toBe('changes_requested')
  expect(reviewConclusion(combined.body, 'APPROVE')).toBe('approved')
})

it('preserves blockers on the same line, in a distinct concern, or in the summary alongside optional advice', () => {
  const path = 'src/a.ts'
  const files = [{ filename: path, status: 'modified', patch: '@@ -2 +2 @@\n-old\n+new' }]
  const optional = { path, line: 2, body: '后续可补充示例。', blocking: false }
  const required = { path, line: 2, body: '未处理空列表。' }
  const part = (comments: unknown[], summary = 'LGTM', conclusion = '') => {
    const reviewer = agent('correctness')
    return { agent: reviewer, post: reviewPost(reviewer, JSON.stringify({ summary, conclusion, comments }), 'abc', files)! }
  }
  const advice = part([optional])
  expect(advice.post.comments[0]?.body).toContain('非阻塞建议：后续可补充示例。')
  for (const parts of [
    [part([optional, required])],
    [advice, part([required])],
    [advice, part([], '还有安全风险，合入前必须修复。')],
    [part([optional], '请核对边界。', 'REQUEST_CHANGES')],
    [part([optional, { ...required, blocking: false, body: '非阻塞建议之外，必须修复空列表崩溃。' }])],
  ]) {
    const combined = combineReviews(parts, 'abc')
    expect(combined.comments).toHaveLength(1)
    expect(combined.body).toContain('建议修改后再合入（仅需处理阻塞项）')
    expect(combined.body).not.toContain('评审通过')
    expect(reviewConclusion(combined.body)).toBe('changes_requested')
  }
  expect(part([optional, required]).post.comments[0]?.body).toContain(required.body)
})

it('preserves advisory and required findings moved outside the diff', () => {
  const reviewer = agent('maintainability')
  for (const [body, expected] of [
    ['Non-blocking: consider adding a link in a follow-up.', 'commented'],
    ['Nit: consider renaming the example.', 'commented'],
    ['The example silently drops empty input.', 'changes_requested'],
  ] as const) {
    const post = reviewPost(reviewer, JSON.stringify({ summary: 'LGTM', comments: [{ path: 'old.md', body, line: 99 }] }), 'abc', [])!
    const combined = combineReviews([{ agent: reviewer, post }], 'abc')
    expect(combined.comments).toHaveLength(0)
    expect(combined.summary).toContain(body)
    expect(reviewConclusion(combined.body)).toBe(expected)
  }
})

it('keeps an explicitly out-of-scope observation neutral without masking current PR findings', () => {
  const note = '本仓库其他文件（如 docs/zh/invocation/quick_op_invocation.md 第 73 行）仍有“单击”，但这超出本 PR 声明的范围，不构成对本次改动的正确性问题。'
  const review = [
    '**Correctness**', '本次改动与 PR 描述相符。' + note,
    '**Security**', '从安全维度看无实质问题，无需提出意见。',
    '**Maintainability**', '该改动不存在可维护性层面的问题。',
  ].join('\n\n')
  expect(reviewConclusion(review)).toBe('commented')
  expect(reviewConclusion(review, 'REQUEST_CHANGES')).toBe('changes_requested')
  expect(reviewConclusion(review, 'APPROVE')).toBe('approved')
  for (const mixed of [
    '本次修改仍有越界风险，' + note,
    note + '但本次修改仍有越界风险。',
    review + '\n合入前必须修复当前文件。',
    note.replace('超出本 PR 声明的范围，不构成', '属于本 PR 声明的范围，构成'),
    '本次修改仍有缺陷。另一个文件超出本 PR 声明的范围，不构成对本次改动的正确性问题。',
  ]) {
    expect(reviewConclusion(mixed)).toBe('changes_requested')
  }
})
