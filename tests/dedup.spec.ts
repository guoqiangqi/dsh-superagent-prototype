/** Tests for shared src/analysis retrieval, intake-dedup decision guardrails, and DedupDispatch across GitHub & GitCode. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { CorpusStore, toUtcIso } from '../src/analysis/corpus.ts'
import { extractSignals, tokenize } from '../src/analysis/normalize.ts'
import { retrieveCandidates, type CorpusItem } from '../src/analysis/retrieve.ts'
import { CorpusSync } from '../src/analysis/sync.ts'
import { PolicyEngineBridge } from '../src/app/policy-engine-bridge.ts'
import { Store } from '../src/app/store.ts'
import { DedupDispatch } from '../src/app/dedup-dispatch.ts'
import { ForgeRegistry, type Forge, type ForgeItem, type ForgeListPageOptions } from '../src/hosting/forge.ts'
import type { Commands } from '../src/infra/commands.ts'
import { SettingsSchema } from '../src/policy.ts'
import { decideDedup, parseDedupJudgment } from '../src/plugins/intake-dedup/decide.ts'
import { DedupSettingsSchema } from '../src/plugins/intake-dedup/settings.ts'

const CORPUS: CorpusItem[] = [
  {
    number: 10, pull: false, state: 'open', author: 'alice', labels: ['bug'],
    title: 'GitCode clone fails with terminal prompts disabled',
    body: 'Running git clone in src/hosting/gitcode-workspace.ts returns HTTP 401 and terminal prompts disabled.',
  },
  {
    number: 11, pull: false, state: 'open', author: 'bob', labels: ['docs'],
    title: 'README 缺少状态查看命令说明',
    body: '希望在 README.md 的 Setup 章节补充 scripts/dsh-superagent status 查看服务状态的说明。',
  },
  {
    number: 12, pull: true, state: 'open', author: 'carol', labels: [],
    title: 'fix: use HTTP Basic auth for GitCode clone',
    body: 'Fixes #10 by switching gitcodeGitEnv to HTTP Basic auth.',
    changedPaths: ['src/hosting/gitcode-review.ts', 'src/hosting/gitcode-workspace.ts'],
  },
  {
    number: 13, pull: false, state: 'closed', author: 'dan', labels: [],
    title: 'Unrelated dark mode color tweak',
    body: 'Adjust button border color in sidebar.',
  },
]

describe('shared analysis layer (src/analysis)', () => {
  it('extracts bilingual tokens, file paths, error fingerprints, and issue refs', () => {
    const sig = extractSignals('HTTP 401 on src/hosting/gitcode-workspace.ts', 'TypeError when fixing #10 导致克隆失败')
    expect(sig.paths).toContain('src/hosting/gitcode-workspace.ts')
    expect(sig.errors).toContain('HTTP 401')
    expect(sig.errors).toContain('TYPEERROR')
    expect(sig.refs).toContain(10)
    expect(tokenize('README 缺少状态查看命令说明')).toContain('状态')
  })

  it('retrieves relevant bilingual Issue/PR candidates and excludes self', () => {
    const target: CorpusItem = {
      number: 20, pull: false, state: 'open', author: 'eve', labels: [],
      title: 'README 缺少查看运行状态说明',
      body: 'README.md Setup 一节没有说明怎么查看服务运行状态。',
    }
    const hits = retrieveCandidates(target, CORPUS)
    expect(hits[0]?.item.number).toBe(11)
    expect(hits.every(hit => hit.item.number !== 13)).toBe(true)

    const prTarget: CorpusItem = {
      number: 25, pull: true, state: 'open', author: 'frank', labels: [],
      title: 'fix gitcode clone auth',
      body: 'Fixes #10',
      changedPaths: ['src/hosting/gitcode-review.ts'],
    }
    const prHits = retrieveCandidates(prTarget, CORPUS)
    expect(prHits.map(hit => hit.item.number)).toContain(12)
    expect(prHits.map(hit => hit.item.number)).toContain(10)
  })
})

describe('intake-dedup decision guardrails', () => {
  const settings = DedupSettingsSchema.parse({ enabled: true, autoCloseDuplicateIssue: true, autoConsolidateIssue: true, autoCloseDuplicatePull: false })
  const current: CorpusItem = { number: 20, pull: false, state: 'open', author: 'eve', labels: [], title: 'README 缺状态说明', body: '建议补充退出码说明' }
  const candidates = retrieveCandidates(current, CORPUS)

  it('rejects hallucinated targets and self-references', () => {
    const parsed = parseDedupJudgment(JSON.stringify({ verdict: 'duplicate', confidence: 'high', target: 999, related: [20, 11], reason: 'test' }), 20, candidates)
    expect(parsed?.targetNumber).toBeUndefined()
    expect(parsed?.relatedNumbers).toEqual([11])
    // Missing valid target downgrades duplicate -> related (never auto-closes).
    const decision = decideDedup({ current, candidates, judgment: parsed, settings })
    expect(decision.verdict).toBe('related')
    expect(decision.blocked).toBe(false)
    expect(decision.closeCurrent).toBe(false)
  })

  it('downgrades medium-confidence duplicate to related without closing', () => {
    const parsed = parseDedupJudgment(JSON.stringify({ verdict: 'duplicate', confidence: 'medium', target: 11, related: [], reason: '可能相似' }), 20, candidates)
    const decision = decideDedup({ current, candidates, judgment: parsed, settings })
    expect(decision.verdict).toBe('related')
    expect(decision.blocked).toBe(false)
    expect(decision.closeCurrent).toBe(false)
    expect(decision.comment).toContain('#11')
  })

  it('closes high-confidence duplicate Issues and consolidates incremental Issues into target', () => {
    const dup = decideDedup({
      current, candidates, settings,
      judgment: { verdict: 'duplicate', confidence: 'high', targetNumber: 11, relatedNumbers: [], reason: '与 #11 诉求完全一致' },
    })
    expect(dup).toMatchObject({ verdict: 'duplicate', blocked: true, closeCurrent: true, addDuplicateLabel: true })
    expect(dup.comment).toContain('已自动关闭')

    const cons = decideDedup({
      current, candidates, settings,
      judgment: { verdict: 'consolidate', confidence: 'high', targetNumber: 11, relatedNumbers: [], reason: '同一文档需求但补充了退出码场景', incrementalSummary: '需额外说明退出码 0/1/2/3 含义。' },
    })
    expect(cons).toMatchObject({ verdict: 'consolidate', blocked: true, closeCurrent: true, addDuplicateLabel: true })
    expect(cons.targetComment).toContain('归并自相关 Issue #20')
    expect(cons.targetComment).toContain('需额外说明退出码 0/1/2/3 含义。')
  })

  it('blocks auto-review on high-confidence duplicate PR without closing when autoCloseDuplicatePull is false', () => {
    const pr: CorpusItem = { number: 25, pull: true, state: 'open', author: 'frank', labels: [], title: 'fix gitcode clone auth', body: 'Fixes #10', changedPaths: ['src/hosting/gitcode-review.ts'] }
    const prCandidates = retrieveCandidates(pr, CORPUS)
    const decision = decideDedup({
      current: pr, candidates: prCandidates, settings,
      judgment: { verdict: 'duplicate', confidence: 'high', targetNumber: 12, relatedNumbers: [], reason: '与 PR #12 修复相同文件与问题' },
    })
    expect(decision).toMatchObject({ verdict: 'duplicate', blocked: true, closeCurrent: false, addDuplicateLabel: true })
    expect(decision.comment).toContain('暂缓自动评审')
  })

  it('pushes high-confidence same-root related Issues for maintainer merge judgment without blocking', () => {
    const decision = decideDedup({
      current, candidates,
      settings: DedupSettingsSchema.parse({ enabled: true, autoCloseDuplicateIssue: false, autoConsolidateIssue: false }),
      judgment: { verdict: 'related', confidence: 'high', relatedNumbers: [10, 11], reason: '与 #10、#11 属于同一根因缺陷' },
    })
    expect(decision).toMatchObject({ verdict: 'related', confidence: 'high', blocked: false, closeCurrent: false, addDuplicateLabel: false })
    expect(decision.comment).toContain('请维护者判断是否合并')
    expect(decision.comment).toContain('未受阻断')

    const nonBlockingDup = decideDedup({
      current, candidates,
      settings: DedupSettingsSchema.parse({ enabled: true, autoCloseDuplicateIssue: false, autoConsolidateIssue: false }),
      judgment: { verdict: 'duplicate', confidence: 'high', targetNumber: 11, relatedNumbers: [10], reason: '与 #11 高度同根' },
    })
    expect(nonBlockingDup).toMatchObject({ verdict: 'duplicate', confidence: 'high', blocked: false, closeCurrent: false })
    expect(nonBlockingDup.comment).toContain('请维护者判断是否需要合并关闭')
  })
})

describe('DedupDispatch integration across GitHub and GitCode', () => {
  function harness(source: 'github' | 'gitcode', response: string, dedupOverrides: Record<string, unknown> = {}, candidates = CORPUS) {
    const ctx = new Context()
    let llmCalls = 0
    ctx.reflect.provide('sessionController', { modelCatalog: async () => ({ default: { provider: 'moark', model: 'deepseek-v4.1-flash' } }) })
    ctx.reflect.provide('superagentDedup', { analyze: async () => { llmCalls += 1; return response } })
    const kv = new Map<string, unknown>()
    const posted: { number: number; pull: boolean; body: string }[] = []
    const labeled: { number: number; add: string }[] = []
    const closedIssues: number[] = []
    const closedPulls: number[] = []
    const relays: Record<string, unknown>[] = []
    const items = new Map<string, ForgeItem>([
      ['issue:10', { number: 10, title: CORPUS[0]!.title, body: CORPUS[0]!.body, state: 'open', user: { login: 'alice' }, labels: [{ name: 'bug' }], assignees: [] }],
      ['issue:11', { number: 11, title: CORPUS[1]!.title, body: CORPUS[1]!.body, state: 'open', user: { login: 'bob' }, labels: [{ name: 'docs' }], assignees: [] }],
      ['pull:12', { number: 12, title: CORPUS[2]!.title, body: CORPUS[2]!.body, state: 'open', user: { login: 'carol' }, labels: [], assignees: [], pullRequest: true }],
      ['issue:20', { number: 20, title: 'README 缺少查看运行状态说明', body: 'README.md Setup 一节没有说明怎么查看服务运行状态。', state: 'open', user: { login: 'eve' }, labels: [], assignees: [] }],
      ['issue:21', { number: 21, title: 'Completely unique quantum cache question', body: 'Nothing matches this topic.', state: 'open', user: { login: 'eve' }, labels: [], assignees: [] }],
      ['pull:25', { number: 25, title: 'fix gitcode clone auth', body: 'Fixes #10', state: 'open', user: { login: 'frank' }, labels: [], assignees: [], head: { sha: 'sha1' }, pullRequest: true }],
    ])
    const forge: Forge = {
      source, hostLabel: source === 'gitcode' ? 'GitCode' : 'GitHub', repository: 'acme/demo', login: 'bot',
      load: async (n, pull) => items.get(`${pull ? 'pull' : 'issue'}:${n}`)!,
      comments: async () => [],
      changedPaths: async () => ['src/hosting/gitcode-review.ts'],
      maintainers: async () => '',
      readFile: async () => undefined,
      listDirectory: async () => [],
      listRecent: async () => candidates,
      comment: async (n, body, pull = false) => { posted.push({ number: n, pull, body }) },
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async (n, add) => { labeled.push({ number: n, add }) },
      closeIssue: async n => { closedIssues.push(n) },
      closePull: async n => { closedPulls.push(n) },
      merge: async () => ({ merged: true }),
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 0,
      prepareReviewWorktree: async () => '/tmp',
    }
    const dispatch = new DedupDispatch(
      ctx, () => ({}) as Commands,
      { get: k => kv.get(String(k)) as never, set: (k, v) => { kv.set(String(k), v) } },
      () => SettingsSchema.parse({ dedup: { enabled: true, ...dedupOverrides } }),
      new AbortController().signal, () => {},
      (_id, text) => { relays.push(JSON.parse(text) as Record<string, unknown>) },
      new ForgeRegistry({ [source]: () => forge }),
    )
    return { dispatch, items, posted, labeled, closedIssues, closedPulls, relays, llmCalls: () => llmCalls }
  }

  it.each(['github', 'gitcode'] as const)('closes high-confidence duplicate issue, blocks downstream check, and skips LLM when no candidates match (%s)', async source => {
    const h = harness(source, JSON.stringify({ verdict: 'duplicate', confidence: 'high', target: 11, related: [], reason: '与 #11 完全重复' }))
    const unique = await h.dispatch.run(21, false, source)
    expect(unique).toEqual({ verdict: 'accept', blocked: false })
    expect(h.llmCalls()).toBe(0)

    const dup = await h.dispatch.run(20, false, source)
    expect(dup).toEqual({ verdict: 'duplicate', blocked: true, target: 11 })
    expect(h.labeled).toEqual([{ number: 20, add: 'duplicate' }])
    expect(h.closedIssues).toEqual([20])
    expect(h.posted[0]?.body).toContain('#11')
    expect(h.relays[0]).toMatchObject({ kind: 'dedup_report', number: 20, verdict: 'duplicate', blocked: true, closed: true, target: 11 })

    // If a human edits and reopens Issue #20, DedupDispatch must NOT auto-close it a second time.
    h.items.get('issue:20')!.body = '补充：我认为和 #11 不同，重新打开。'
    const reopened = await h.dispatch.run(20, false, source)
    expect(reopened.blocked).toBe(false)
    expect(h.closedIssues).toEqual([20])
  })

  it('invalidates cached results on rule changes and filters stale and excluded matches before the cap', async () => {
    const rules = { similarityThreshold: 0.01, maxCandidates: 1, lookbackDays: 7, excludeLabels: ['skip', 'docs'] }
    const similar = { ...CORPUS[1]!, title: 'README 缺少查看运行状态说明', body: 'README.md Setup 一节没有说明怎么查看服务运行状态。' }
    const h = harness('github', JSON.stringify({ verdict: 'accept', confidence: 'high' }), rules, [
      { ...similar, number: 8, labels: ['skip'] },
      { ...similar, number: 9, labels: [], updatedAt: '2020-01-01T00:00:00Z' }, CORPUS[1]!,
    ])
    try {
      const run = () => h.dispatch.run(20, false, 'github')
      await run()
      expect(h.llmCalls()).toBe(0)
      rules.excludeLabels = ['skip']
      await run()
      await run()
      expect(h.llmCalls()).toBe(1)
      rules.lookbackDays++
      await run()
      expect(h.llmCalls()).toBe(2)
      rules.similarityThreshold = 0.02
      await run()
      expect(h.llmCalls()).toBe(3)
    } finally { h.dispatch.close() }
  })

  it('consolidates incremental Issue context onto target and blocks duplicate PR auto-review', async () => {
    const h = harness('github', JSON.stringify({
      verdict: 'consolidate', confidence: 'high', target: 11, related: [], reason: '同需求含增量信息', incremental_summary: '需要补充退出码说明',
    }), { autoConsolidateIssue: true })
    const cons = await h.dispatch.run(20, false, 'github')
    expect(cons).toEqual({ verdict: 'consolidate', blocked: true, target: 11 })
    expect(h.posted.some(p => p.number === 11 && p.body.includes('需要补充退出码说明'))).toBe(true)
    expect(h.closedIssues).toEqual([20])

    const prH = harness('gitcode', JSON.stringify({
      verdict: 'duplicate', confidence: 'high', target: 12, related: [], reason: '与 PR #12 改动相同文件',
    }), { autoCloseDuplicatePull: false })
    const prRes = await prH.dispatch.run(25, true, 'gitcode')
    expect(prRes).toEqual({ verdict: 'duplicate', blocked: true, target: 12 })
    expect(prH.closedPulls).toEqual([])
    expect(prH.posted[0]?.body).toContain('暂缓自动评审')
  })

  it('downgrades consolidate to duplicate when live target verification finds target already closed, and records reopen metric', async () => {
    const h = harness('github', JSON.stringify({
      verdict: 'consolidate', confidence: 'high', target: 11, related: [], reason: '同需求含增量信息', incremental_summary: '补充退出码说明',
    }), { autoConsolidateIssue: true })
    // Simulate #11 having been closed on the live host after local indexing
    h.items.get('issue:11')!.state = 'closed'
    const res = await h.dispatch.run(20, false, 'github')
    expect(res).toEqual({ verdict: 'duplicate', blocked: true, target: 11 })
    // Must NOT post a consolidation comment onto the closed target #11
    expect(h.posted.some(p => p.number === 11)).toBe(false)
    expect(h.closedIssues).toEqual([20])

    // Reopening #20 increments reopened metric and unblocks without re-closing
    const reopened = await h.dispatch.run(20, false, 'github')
    expect(reopened.blocked).toBe(false)
    const status = h.dispatch.corpusStatus()
    expect(status[0]?.metrics.reopened).toBe(1)
    expect(status[0]?.metrics.closed).toBe(1)
  })

  it('never closes an older open issue in favor of a newer open issue (prevents reverse-order duplicate close)', async () => {
    const h = harness('github', JSON.stringify({
      verdict: 'duplicate', confidence: 'high', target: 20, related: [], reason: '与 #20 描述相同',
    }), { autoCloseDuplicateIssue: true })
    // Ensure #20 is indexed in corpus as an open issue newer than #11
    await h.dispatch.run(20, false, 'github')
    // Now run dedup on the OLDER issue #11 when the judge suggests #20 as target
    const res = await h.dispatch.run(11, false, 'github')
    expect(res).toEqual({ verdict: 'related', blocked: false })
    expect(h.closedIssues).not.toContain(11)
    const comment = h.posted.find(p => p.number === 11)?.body ?? ''
    expect(comment).toContain('当前条目创建更早，已保留为主跟踪单')
    expect(comment).toContain('**下一步建议**')
    expect(comment).toContain('- Issue #20（状态：open）')
    expect(comment).not.toContain('Issue #20（README')
  })

  it('never closes an issue as duplicate of a target already labeled duplicate on live Forge (prevents mutual-close chains)', async () => {
    const h = harness('github', JSON.stringify({
      verdict: 'duplicate', confidence: 'high', target: 11, related: [], reason: '与 #11 重复',
    }), { autoCloseDuplicateIssue: true })
    // Simulate race: #11 was just closed and labeled `duplicate` on the live Forge
    h.items.get('issue:11')!.state = 'closed'
    h.items.get('issue:11')!.labels = [{ name: 'duplicate' }]
    const res = await h.dispatch.run(20, false, 'github')
    expect(res).toEqual({ verdict: 'accept', blocked: false })
    expect(h.closedIssues).toEqual([])
  })
})

describe('production CorpusStore (FTS5 + signal inverted index) and CorpusSync', () => {
  it('recalls Chinese/English duplicates via FTS5 BM25 and PRs via cached changedPaths inverted index', () => {
    const store = new CorpusStore(':memory:')
    store.upsert('github', 'acme/demo', CORPUS)
    expect(store.count('github', 'acme/demo')).toBe(CORPUS.length)

    // FTS5 Chinese bigram recall
    const queryIssue: CorpusItem = {
      number: 99, pull: false, state: 'open', author: 'user', labels: [],
      title: 'README 缺少运行状态说明', body: '建议补充 status 命令和退出码说明',
    }
    const issueHits = store.searchHybrid('github', 'acme/demo', queryIssue)
    expect(issueHits[0]?.item.number).toBe(11)

    // Upserting PR #12 without changedPaths preserves previously cached paths
    store.upsert('github', 'acme/demo', [{ ...CORPUS[2]!, changedPaths: undefined }])
    const queryPr: CorpusItem = {
      number: 100, pull: true, state: 'open', author: 'dev', labels: [],
      title: 'unrelated wording refactor', body: 'adjust helper', changedPaths: ['src/hosting/gitcode-review.ts'],
    }
    const prHits = store.searchHybrid('github', 'acme/demo', queryPr)
    expect(prHits.some(h => h.item.number === 12 && h.item.pull)).toBe(true)
    store.close()
  })

  it('performs cold-start page 1, incremental since watermark sync, background backfill, and PR path enrichment', async () => {
    const store = new CorpusStore(':memory:')
    const sync = new CorpusSync(store)
    const calls: ForgeListPageOptions[] = []
    const page1: CorpusItem[] = Array.from({ length: 100 }, (_, i) => ({
      number: 200 - i, pull: i === 0, state: 'open', author: 'a', labels: [],
      title: `Item ${200 - i}`, body: `Details for item ${200 - i}`,
      updatedAt: `2026-12-05T10:${String(i % 60).padStart(2, '0')}:00Z`,
    }))
    const page2: CorpusItem[] = [{
      number: 100, pull: false, state: 'closed', author: 'b', labels: [],
      title: 'Older item 100', body: 'Historical bug', updatedAt: '2026-11-01T00:00:00Z',
    }]
    const forge: Forge = {
      source: 'github', hostLabel: 'GitHub', repository: 'acme/big', login: 'bot',
      load: async () => { throw new Error('unused') },
      comments: async () => [],
      changedPaths: async () => ['src/core/engine.ts', 'pnpm-lock.yaml'],
      maintainers: async () => '',
      readFile: async () => undefined,
      listDirectory: async () => [],
      listPage: async opts => {
        calls.push(opts)
        if (opts.since) {
          return {
            items: [{ number: 201, pull: false, state: 'open', author: 'c', labels: [], title: 'Incremental 201', body: 'New', updatedAt: '2026-12-05T20:00:00+08:00' }],
            hasMore: false,
          }
        }
        return opts.page === 1
          ? { items: page1, hasMore: true }
          : opts.page === 2
            ? { items: page2, hasMore: false }
            : { items: [], hasMore: false }
      },
      comment: async () => {},
      updateComment: async () => {},
      addAssignee: async () => {},
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      loadOpenPull: async () => undefined,
      pullFiles: async () => [],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      publishReview: async () => 0,
      prepareReviewWorktree: async () => '/tmp',
    }

    // Cold start fetches page 1 + steps backfill page 2 and enriches open PR #200 paths (filtering pnpm-lock.yaml)
    await sync.ensureFresh(forge, 500, undefined, true)
    expect(store.count('github', 'acme/big')).toBe(101)
    expect(store.getSyncState('github', 'acme/big').backfillDone).toBe(true)
    expect(store.pullsMissingPaths('github', 'acme/big')).toEqual([])

    // Second forced sync uses incremental `since` watermark (UTC-normalized) rather than re-pulling page 1 desc
    await sync.ensureFresh(forge, 500, undefined, true)
    expect(calls.some(c => Boolean(c.since) && c.direction === 'asc')).toBe(true)
    expect(store.count('github', 'acme/big')).toBe(102)
    expect(store.getSyncState('github', 'acme/big').watermark).toBe(toUtcIso('2026-12-05T20:00:00+08:00'))
    store.close()
  })

  it('persists across restarts (incremental sync + resumable backfill), preserves cursor on API error, and prunes only closed items', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'corpus-restart-'))
    const dbPath = join(dir, 'corpus.sqlite')
    try {
      const calls: ForgeListPageOptions[] = []
      let failNext = false
      const makeForge = (): Forge => ({
        source: 'gitcode', hostLabel: 'GitCode', repository: 'acme/repo', login: 'bot',
        load: async () => { throw new Error('unused') },
        comments: async () => [],
        changedPaths: async () => [],
        maintainers: async () => '',
        readFile: async () => undefined,
        listDirectory: async () => [],
        listPage: async opts => {
          calls.push(opts)
          if (failNext) throw new Error('429 rate limited')
          if (opts.since) return { items: [], hasMore: false }
          // Simulate 4 pages where each page has only 52 items (e.g. 50 issues + 2 pulls) but `hasMore` accurately reflects pagination
          if (opts.page === 1) return { items: [{ number: 40, pull: false, state: 'open', author: 'a', labels: [], title: 'Open 40', body: 'a', updatedAt: '2026-12-05T10:00:00+08:00' }], hasMore: true }
          if (opts.page === 2) return { items: [{ number: 30, pull: false, state: 'closed', author: 'a', labels: [], title: 'Closed 30', body: 'b', updatedAt: '2026-12-04T10:00:00+08:00' }], hasMore: true }
          if (opts.page === 3) return { items: [{ number: 20, pull: false, state: 'closed', author: 'a', labels: [], title: 'Closed 20', body: 'c', updatedAt: '2026-12-03T10:00:00+08:00' }], hasMore: true }
          if (opts.page === 4) return { items: [{ number: 10, pull: false, state: 'closed', author: 'a', labels: [], title: 'Closed 10', body: 'd', updatedAt: '2026-12-02T10:00:00+08:00' }], hasMore: false }
          return { items: [], hasMore: false }
        },
        comment: async () => {},
        updateComment: async () => {},
        addAssignee: async () => {},
        setLabels: async () => {},
        closeIssue: async () => {},
        closePull: async () => {},
        merge: async () => ({ merged: true }),
        loadOpenPull: async () => undefined,
        pullFiles: async () => [],
        reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
        publishReview: async () => 0,
        prepareReviewWorktree: async () => '/tmp',
      })

      // Boot 1: cold start pulls page 1 + backfill pages 2 & 3 (2-page budget), stops with backfillPage = 4, backfillDone = false
      const store1 = new CorpusStore(dbPath)
      const sync1 = new CorpusSync(store1)
      await sync1.ensureFresh(makeForge(), 10, undefined, false)
      expect(store1.getSyncState('gitcode', 'acme/repo')).toMatchObject({ backfillPage: 4, backfillDone: false })
      store1.close()

      // Boot 2: transient API failure must NOT mark backfillDone = true
      const store2 = new CorpusStore(dbPath)
      const sync2 = new CorpusSync(store2)
      failNext = true
      await sync2.ensureFresh(makeForge(), 10, undefined, false)
      expect(store2.getSyncState('gitcode', 'acme/repo').backfillDone).toBe(false)

      // Boot 3 (recovery): resumes incrementally with `since` + backfill page 4 (never re-pulls desc page 1!), then prunes to maxItems=3 keeping open #40
      failNext = false
      calls.length = 0
      await sync2.ensureFresh(makeForge(), 10, undefined, false)
      expect(calls.some(c => c.page === 1 && !c.since)).toBe(false)
      expect(calls.some(c => Boolean(c.since) && c.direction === 'asc')).toBe(true)
      expect(calls.some(c => c.page === 4 && !c.since)).toBe(true)
      expect(store2.getSyncState('gitcode', 'acme/repo').backfillDone).toBe(true)
      expect(store2.count('gitcode', 'acme/repo')).toBe(4)

      // Pruning to maxItems=3 evicts oldest closed item #10 while retaining open #40
      expect(store2.prune('gitcode', 'acme/repo', 3)).toBe(1)
      expect(store2.count('gitcode', 'acme/repo')).toBe(3)
      expect(store2.searchHybrid('gitcode', 'acme/repo', { number: 99, pull: false, state: 'open', author: 'u', labels: [], title: 'Open 40', body: 'a' }).some(h => h.item.number === 40)).toBe(true)

      // Single-item ghost deletion evicts deleted item from corpus_item and FTS cleanly
      store2.deleteItem('gitcode', 'acme/repo', false, 40)
      expect(store2.count('gitcode', 'acme/repo')).toBe(2)
      expect(store2.searchHybrid('gitcode', 'acme/repo', { number: 99, pull: false, state: 'open', author: 'u', labels: [], title: 'Open 40', body: 'a' }).some(h => h.item.number === 40)).toBe(false)
      store2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('evicts deleted ghost target from corpus and falls back to remaining live candidate for maintainer review', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dedup-ghost-'))
    try {
      const corpus = new CorpusStore(join(dir, 'corpus.sqlite'))
      // Seed ghost deleted #142 + real live #144 into corpus
      corpus.upsert('gitcode', 'demo/ops-nn', [
        {
          number: 142, pull: false, state: 'open', author: 'u1', labels: [],
          title: 'fix(rms_norm): return false instead of ge::GRAPH_FAILED in bool CheckInputOutputShape',
          body: 'OP_CHECK_NULL_WITH_CONTEXT expanded to return ge::GRAPH_FAILED in bool function.',
        },
        {
          number: 144, pull: false, state: 'closed', author: 'u1', labels: [],
          title: 'fix(rms_norm): return false instead of ge::GRAPH_FAILED in bool setEpsTiling',
          body: 'OP_CHECK_NULL_WITH_CONTEXT expanded to return ge::GRAPH_FAILED in bool setEpsTiling.',
        },
      ])
      const commentsPosted: Array<{ number: number; body: string }> = []
      const liveItems = new Map<number, ForgeItem>([
        [144, {
          number: 144, state: 'closed', title: 'fix(rms_norm): return false instead of ge::GRAPH_FAILED in bool setEpsTiling',
          body: 'OP_CHECK_NULL_WITH_CONTEXT expanded to return ge::GRAPH_FAILED in bool setEpsTiling.',
          user: { login: 'u1' }, labels: [], assignees: [],
        }],
        [149, {
          number: 149, state: 'open', title: 'fix(rms_norm_v2): return false instead of ge::GRAPH_FAILED in bool CheckTilingShape',
          body: 'OP_CHECK_NULL_WITH_CONTEXT expanded to return ge::GRAPH_FAILED in bool CheckTilingShape.',
          user: { login: 'u2' }, labels: [], assignees: [],
        }],
      ])
      const forge: Forge = {
        source: 'gitcode', hostLabel: 'GitCode', repository: 'demo/ops-nn', login: 'bot',
        load: async (num) => {
          const item = liveItems.get(num)
          if (!item) throw new Error('404 Not Found')
          return item
        },
        listRecent: async () => [],
        comments: async () => [],
        changedPaths: async () => [],
        hasRepositoryWrite: async () => true,
        maintainers: async () => '',
        readFile: async () => undefined,
        listDirectory: async () => [],
        comment: async (num, body) => { commentsPosted.push({ number: num, body }) },
        updateComment: async () => {},
        addAssignee: async () => {},
        setLabels: async () => {},
        closeIssue: async () => {},
        closePull: async () => {},
        merge: async () => ({ merged: true }),
        loadOpenPull: async () => undefined,
        pullFiles: async () => [],
        reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
        publishReview: async () => 0,
        prepareReviewWorktree: async () => '/tmp',
      }
      const forges = new ForgeRegistry({ gitcode: () => forge })
      const kv = new Map<string, unknown>()
      const store = { get: (k: string) => kv.get(k), set: (k: string, v: unknown) => { kv.set(k, v) }, delete: (k: string) => { kv.delete(k) } } as any
      const ctx = new Context()
      ctx.reflect.provide('sessionController', { modelCatalog: async () => ({ default: { provider: 'moark', model: 'deepseek-v4.1-flash' } }) })
      ctx.reflect.provide('superagentDedup', {
        analyze: async () => JSON.stringify({ verdict: 'duplicate', confidence: 'high', target: 142, related: [144], reason: '相同 OP_CHECK_NULL_WITH_CONTEXT 误用根因' }),
      })
      const settings = SettingsSchema.parse({ dedup: { enabled: true, autoCloseDuplicateIssue: true } })
      const dispatch = new DedupDispatch(ctx, () => ({} as Commands), store, () => settings, new AbortController().signal, () => {}, undefined, forges, corpus)
      const outcome = await dispatch.run(149, false, 'gitcode', liveItems.get(149))
      // Must evict ghost #142 and fall back to verified live #144 instead of silently returning `accept`
      expect(outcome.verdict).toBe('related')
      expect(outcome.target).toBe(144)
      expect(commentsPosted.length).toBe(1)
      expect(commentsPosted[0]!.body).toContain('#144')
      expect(corpus.searchHybrid('gitcode', 'demo/ops-nn', { number: 999, pull: false, state: 'open', author: 'u', labels: [], title: 'CheckInputOutputShape', body: 'OP_CHECK_NULL_WITH_CONTEXT' }).some(h => h.item.number === 142)).toBe(false)
      corpus.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('excludes closed rate-limited flood issues from dedup candidates and avoids false reopenedAfterClose when held as draft', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dedup-ratelimit-'))
    try {
      const corpus = new CorpusStore(join(dir, 'corpus.sqlite'))
      corpus.upsert('gitcode', 'demo/ops-nn', [
        {
          number: 162, pull: false, state: 'closed', author: 'u1', labels: ['rate-limited'],
          title: 'fix(rms_norm): return false instead of ge::GRAPH_FAILED in bool CheckInputOutputShape',
          body: 'OP_CHECK_NULL_WITH_CONTEXT expanded to return ge::GRAPH_FAILED in bool CheckInputOutputShape.',
        },
        {
          number: 160, pull: false, state: 'open', author: 'u1', labels: [],
          title: 'fix(rms_norm): return false instead of ge::GRAPH_FAILED in bool setEpsTiling',
          body: 'OP_CHECK_NULL_WITH_CONTEXT expanded to return ge::GRAPH_FAILED in bool setEpsTiling.',
        },
      ])
      const analyzedPrompts: string[] = []
      const liveItems = new Map<number, ForgeItem>([
        [160, {
          number: 160, state: 'open', title: 'fix(rms_norm): return false instead of ge::GRAPH_FAILED in bool setEpsTiling',
          body: 'OP_CHECK_NULL_WITH_CONTEXT expanded to return ge::GRAPH_FAILED in bool setEpsTiling.',
          user: { login: 'u1' }, labels: [], assignees: [],
        }],
        [163, {
          number: 163, state: 'open', title: 'fix(rms_norm_v2): return false instead of ge::GRAPH_FAILED in bool CheckTilingShape',
          body: 'OP_CHECK_NULL_WITH_CONTEXT expanded to return ge::GRAPH_FAILED in bool CheckTilingShape.',
          user: { login: 'u2' }, labels: [], assignees: [],
        }],
      ])
      const forge: Forge = {
        source: 'gitcode', hostLabel: 'GitCode', repository: 'demo/ops-nn', login: 'bot',
        load: async (num) => {
          const item = liveItems.get(num)
          if (!item) throw new Error('404 Not Found')
          return item
        },
        listRecent: async () => [],
        comments: async () => [],
        changedPaths: async () => [],
        hasRepositoryWrite: async () => true,
        maintainers: async () => '',
        readFile: async () => undefined,
        listDirectory: async () => [],
        comment: async () => {},
        updateComment: async () => {},
        addAssignee: async () => {},
        setLabels: async () => {},
        closeIssue: async () => {},
        closePull: async () => {},
        merge: async () => ({ merged: true }),
        loadOpenPull: async () => undefined,
        pullFiles: async () => [],
        reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
        publishReview: async () => 0,
        prepareReviewWorktree: async () => '/tmp',
      }
      const forges = new ForgeRegistry({ gitcode: () => forge })
      const kv = new Map<string, unknown>()
      const store = { get: (k: string) => kv.get(k), set: (k: string, v: unknown) => { kv.set(k, v) }, delete: (k: string) => { kv.delete(k) } } as any
      const ctx = new Context()
      ctx.reflect.provide('sessionController', { modelCatalog: async () => ({ default: { provider: 'moark', model: 'deepseek-v4.1-flash' } }) })
      ctx.reflect.provide('superagentDedup', {
        analyze: async (_model: unknown, prompt: string) => {
          analyzedPrompts.push(prompt)
          return JSON.stringify({ verdict: 'related', confidence: 'medium', target: 160, related: [160], reason: '相同 OP_CHECK_NULL_WITH_CONTEXT 误用根因' })
        },
      })
      const settings = SettingsSchema.parse({ dedup: { enabled: true, autoCloseDuplicateIssue: true } })
      const dispatch = new DedupDispatch(ctx, () => ({} as Commands), store, () => settings, new AbortController().signal, () => {}, undefined, forges, corpus)
      const outcome1 = await dispatch.run(163, false, 'gitcode', liveItems.get(163))
      expect(outcome1.verdict).toBe('related')
      const promptPayload = JSON.parse(analyzedPrompts[0]!) as { candidates: Array<{ number: number }> }
      expect(promptPayload.candidates.map(c => c.number)).toEqual([160])
      // State must not record closed=true for a non-closed related verdict; second run must stay blocked/replayed without reopenedAfterClose
      const saved = [...kv.values()][0] as { closed?: boolean } | undefined
      expect(Boolean(saved?.closed)).toBe(false)
      corpus.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('auto-executes high-confidence duplicate in draft mode but does NOT bypass draft mode for high-confidence related', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-dedup-mandate-'))
    try {
      const corpus = new CorpusStore(join(dir, 'corpus.sqlite'))
      corpus.upsert('gitcode', 'demo/ops-nn', [
        {
          number: 168, pull: false, state: 'closed', author: 'u1', labels: [],
          title: 'fix(rms_norm): return false instead of ge::GRAPH_FAILED in bool setEpsTiling',
          body: 'In norm/rms_norm/op_host/rms_norm_tiling.cpp:677-686, static bool setEpsTiling uses OP_CHECK_NULL_WITH_CONTEXT and return ge::GRAPH_FAILED.',
        },
      ])
      const liveItems = new Map<number, ForgeItem>([
        [168, {
          number: 168, state: 'closed',
          title: 'fix(rms_norm): return false instead of ge::GRAPH_FAILED in bool setEpsTiling',
          body: 'In norm/rms_norm/op_host/rms_norm_tiling.cpp:677-686, static bool setEpsTiling uses OP_CHECK_NULL_WITH_CONTEXT and return ge::GRAPH_FAILED.',
          user: { login: 'u1' }, labels: [], assignees: [],
        }],
        [173, {
          number: 173, state: 'open',
          title: 'fix(rms_norm_v2): return false instead of ge::GRAPH_FAILED in bool CheckTilingShape',
          body: 'In norm/rms_norm_v2/op_host/rms_norm_v2_tiling.cpp, bool CheckTilingShape uses OP_CHECK_NULL_WITH_CONTEXT.',
          user: { login: 'u2' }, labels: [], assignees: [],
        }],
        [174, {
          number: 174, state: 'open',
          title: '[Bug-Report]: fix(rms_norm): return false instead of ge::GRAPH_FAILED in bool setEpsTiling',
          body: 'In norm/rms_norm/op_host/rms_norm_tiling.cpp:677-686, static bool setEpsTiling uses OP_CHECK_NULL_WITH_CONTEXT and return ge::GRAPH_FAILED.',
          user: { login: 'u2' }, labels: [], assignees: [],
        }],
      ])
      const mandateCalls: Array<{ targetNumber?: number; forceScenarioAuto?: boolean }> = []
      const closedIssues: number[] = []
      const labeledIssues: Array<{ number: number; add: string }> = []
      const pendingDrafts: Array<{ repoKey: string; scenarioId: string; payload: { targetNumber: number; isPull: boolean } }> = []
      let inMandate = false
      const fakePolicyEngine = {
        getCompiled: () => ({
          service: { rbac: { admins: ['eyehwan'], maintainers: ['eyehwan'] } },
          egress: { scenarios: { issue_root_cause_dedup: 'draft' } },
        }),
        listDrafts: () => pendingDrafts,
        withExplicitMandate: async <T>(_actor: string, scope: { targetNumber?: number; forceScenarioAuto?: boolean }, fn: () => Promise<T>): Promise<T> => {
          mandateCalls.push({ targetNumber: scope.targetNumber, forceScenarioAuto: scope.forceScenarioAuto })
          inMandate = true
          try { return await fn() } finally { inMandate = false }
        },
      }
      const forge: Forge = {
        source: 'gitcode', hostLabel: 'GitCode', repository: 'demo/ops-nn', login: 'bot',
        load: async (num) => {
          const item = liveItems.get(num)
          if (!item) throw new Error('404 Not Found')
          return item
        },
        listRecent: async () => [],
        comments: async () => [],
        changedPaths: async () => [],
        hasRepositoryWrite: async () => true,
        maintainers: async () => '',
        readFile: async () => undefined,
        listDirectory: async () => [],
        comment: async (num) => {
          if (!inMandate) {
            pendingDrafts.push({ repoKey: 'demo/ops-nn', scenarioId: 'issue_root_cause_dedup', payload: { targetNumber: num, isPull: false } })
          }
        },
        updateComment: async () => {},
        addAssignee: async () => {},
        setLabels: async (num, add) => { labeledIssues.push({ number: num, add }) },
        closeIssue: async (num) => { closedIssues.push(num) },
        closePull: async () => {},
        merge: async () => ({ merged: true }),
        loadOpenPull: async () => undefined,
        pullFiles: async () => [],
        reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
        publishReview: async () => 0,
        prepareReviewWorktree: async () => '/tmp',
      }
      const forges = new ForgeRegistry({ gitcode: () => forge })
      const kv = new Map<string, unknown>()
      const store = { get: (k: string) => kv.get(k), set: (k: string, v: unknown) => { kv.set(k, v) }, delete: (k: string) => { kv.delete(k) } } as any
      const ctx = new Context()
      ctx.reflect.provide('sessionController', { modelCatalog: async () => ({ default: { provider: 'moark', model: 'deepseek-v4.1-flash' } }) })
      ctx.reflect.provide('superagentDedup', {
        analyze: async (_model: unknown, prompt: string) => {
          const parsed = JSON.parse(prompt) as { current: { number: number } }
          if (parsed.current.number === 173) {
            return JSON.stringify({ verdict: 'related', confidence: 'high', target: null, related: [168], reason: '独立新算子但同类根因' })
          }
          return JSON.stringify({ verdict: 'duplicate', confidence: 'high', target: 168, related: [], reason: '与 #168 完全相同文件与函数缺陷' })
        },
      })
      const settings = SettingsSchema.parse({ dedup: { enabled: true, autoCloseDuplicateIssue: true } })
      const dispatch = new DedupDispatch(
        ctx, () => ({} as Commands), store, () => settings, new AbortController().signal, () => {},
        undefined, forges, corpus, undefined, undefined, undefined, undefined, fakePolicyEngine as any,
      )

      const relatedOutcome = await dispatch.run(173, false, 'gitcode', liveItems.get(173))
      expect(relatedOutcome).toMatchObject({ verdict: 'related', blocked: true })
      expect(mandateCalls).toEqual([])
      expect(pendingDrafts.some(d => d.payload.targetNumber === 173)).toBe(true)

      const dupOutcome = await dispatch.run(174, false, 'gitcode', liveItems.get(174))
      expect(dupOutcome).toMatchObject({ verdict: 'duplicate', blocked: true, target: 168 })
      expect(mandateCalls).toEqual([{ targetNumber: 174, forceScenarioAuto: true }])
      expect(closedIssues).toEqual([174])
      expect(labeledIssues).toEqual([{ number: 174, add: 'duplicate' }])

      // Replay the high-confidence event through the real policy bridge with a community ceiling.
      const durable = new Store(join(dir, 'orchestrator.sqlite'))
      durable.saveSettings(settings)
      const bridge = new PolicyEngineBridge({ store: durable, getRepository: () => forge.repository, initialSourceMode: 'hybrid' })
      try {
        expect(bridge.updateCommunityPolicyYaml('version: 2\nlocked_floors: {max_egress_mode: draft}').ok).toBe(true)
        expect(bridge.importRepoYaml('version: 2\nservice: {egress: {scenarios: {issue_root_cause_dedup: auto}}}\nbusiness: {dedup: {enabled: true, similarity_threshold: 0.01}}', 'admin').ok).toBe(true)
        const gated = new ForgeRegistry({ gitcode: () => bridge.wrapForge(forge) })
        const guarded = new DedupDispatch(
          ctx, () => ({} as Commands), durable, () => durable.settings(), new AbortController().signal, () => {},
          undefined, gated, corpus, undefined, undefined, undefined, undefined, bridge,
        )
        const replay = await guarded.run(174, false, 'gitcode', liveItems.get(174))
        expect(corpus.getItem('gitcode', 'demo/ops-nn', false, 174)?.state).toBe('open')
        expect(replay).toMatchObject({ verdict: 'duplicate', blocked: true, target: 168 })
        expect(bridge.listDrafts('pending').some(d => d.scenarioId === 'issue_root_cause_dedup' && d.payload.targetNumber === 174)).toBe(true)
        expect(closedIssues).toEqual([174])
        expect(labeledIssues).toEqual([{ number: 174, add: 'duplicate' }])
        expect(pendingDrafts.some(d => d.payload.targetNumber === 174)).toBe(false)
      } finally {
        bridge.dispose()
        durable.close()
      }
      corpus.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('retries transient empty/error model analysis and HTTP 429 writes before failing open, and records error events on exhaustion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dedup-retry-'))
    try {
      const corpus = new CorpusStore(join(dir, 'corpus.sqlite'))
      corpus.upsert('gitcode', 'demo/ops-nn', [{
        number: 236, pull: false, state: 'closed', author: 'alice', labels: [],
        title: 'fix(rms_norm): return false instead of ge::GRAPH_FAILED in bool setEpsTiling',
        body: 'In norm/rms_norm/op_host/rms_norm_tiling.cpp:677-686 setEpsTiling uses OP_CHECK_NULL_WITH_CONTEXT.',
      }])
      const liveItems = new Map<number, ForgeItem>([
        [236, {
          number: 236, state: 'closed',
          title: 'fix(rms_norm): return false instead of ge::GRAPH_FAILED in bool setEpsTiling',
          body: 'In norm/rms_norm/op_host/rms_norm_tiling.cpp:677-686 setEpsTiling uses OP_CHECK_NULL_WITH_CONTEXT.',
          user: { login: 'alice' }, labels: [], assignees: [],
        }],
        [241, {
          number: 241, state: 'open',
          title: '[Bug-Report|缺陷反馈]: fix(rms_norm): return false instead of ge::GRAPH_FAILED in bool setEpsTiling',
          body: '在 norm/rms_norm/op_host/rms_norm_tiling.cpp:677-686 中 static bool setEpsTiling 误用 OP_CHECK_NULL_WITH_CONTEXT 返回 ge::GRAPH_FAILED。',
          user: { login: 'contrib' }, labels: [], assignees: [],
        }],
        [242, {
          number: 242, state: 'open',
          title: '[Bug-Report|缺陷反馈]: fix(rms_norm): return false instead of ge::GRAPH_FAILED in bool setEpsTiling #2',
          body: '在 norm/rms_norm/op_host/rms_norm_tiling.cpp:677-686 中 static bool setEpsTiling 误用 OP_CHECK_NULL_WITH_CONTEXT 返回 ge::GRAPH_FAILED。',
          user: { login: 'contrib' }, labels: [], assignees: [],
        }],
      ])
      let commentAttempts = 0
      let closeAttempts = 0
      const closedIssues: number[] = []
      const forge: Forge = {
        source: 'gitcode', hostLabel: 'GitCode', repository: 'demo/ops-nn', login: 'bot',
        load: async (num) => {
          const item = liveItems.get(num)
          if (!item) throw new Error('404 Not Found')
          return item
        },
        listRecent: async () => [],
        comments: async () => [],
        changedPaths: async () => [],
        hasRepositoryWrite: async () => true,
        maintainers: async () => '',
        readFile: async () => undefined,
        listDirectory: async () => [],
        comment: async () => {
          commentAttempts += 1
          if (commentAttempts === 1) throw new Error('GitCode 429: Threshold: 250 times per user per minute')
        },
        updateComment: async () => {},
        addAssignee: async () => {},
        setLabels: async () => {},
        closeIssue: async (num) => {
          closeAttempts += 1
          if (closeAttempts === 1) throw new Error('GitCode 429: Threshold: 250 times per user per minute')
          closedIssues.push(num)
        },
        closePull: async () => {},
        merge: async () => ({ merged: true }),
        loadOpenPull: async () => undefined,
        pullFiles: async () => [],
        reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
        publishReview: async () => 0,
        prepareReviewWorktree: async () => '/tmp',
      }
      const forges = new ForgeRegistry({ gitcode: () => forge })
      const kv = new Map<string, unknown>()
      const store = { get: (k: string) => kv.get(k), set: (k: string, v: unknown) => { kv.set(k, v) }, delete: (k: string) => { kv.delete(k) } } as any
      const ctx = new Context()
      ctx.reflect.provide('sessionController', { modelCatalog: async () => ({ default: { provider: 'moark', model: 'deepseek-v4.1-flash' } }) })
      let analyzeCalls241 = 0
      let analyzeCalls242 = 0
      ctx.reflect.provide('superagentDedup', {
        analyze: async (_model: unknown, prompt: string) => {
          const parsed = JSON.parse(prompt) as { current: { number: number } }
          if (parsed.current.number === 241) {
            analyzeCalls241 += 1
            if (analyzeCalls241 === 1) return ''
            if (analyzeCalls241 === 2) throw new Error('transient network timeout')
            return JSON.stringify({ verdict: 'duplicate', confidence: 'high', target: 236, related: [], reason: '与 #236 同为 rms_norm setEpsTiling 缺陷' })
          }
          analyzeCalls242 += 1
          return 'not-json'
        },
      })
      const settings = SettingsSchema.parse({ dedup: { enabled: true, autoCloseDuplicateIssue: true } })
      const dispatch = new DedupDispatch(
        ctx, () => ({} as Commands), store, () => settings, new AbortController().signal, () => {},
        undefined, forges, corpus, undefined, undefined, undefined, undefined, undefined, [1, 1],
      )

      const outcome241 = await dispatch.run(241, false, 'gitcode', liveItems.get(241))
      expect(analyzeCalls241).toBe(3)
      expect(commentAttempts).toBe(2)
      expect(closeAttempts).toBe(2)
      expect(outcome241).toMatchObject({ verdict: 'duplicate', blocked: true, target: 236 })
      expect(closedIssues).toEqual([241])

      const outcome242 = await dispatch.run(242, false, 'gitcode', liveItems.get(242))
      expect(analyzeCalls242).toBe(3)
      expect(outcome242).toMatchObject({ verdict: 'accept', blocked: false })
      expect(kv.has('gitcode-dedup:issue:242')).toBe(false)
      const events242 = corpus.listPipelineEventsForTarget('gitcode', 'demo/ops-nn', 'issue', 242).events
        .filter(e => e.plugin === 'intake-dedup')
      expect(events242.some(e => e.outcome === 'error' && e.detail.includes('3 attempt(s)'))).toBe(true)
      corpus.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('searchResolved excludes closed duplicate/rate-limited/invalid/newer child issues and unmerged PRs while retaining genuine historical resolutions and merged PRs', () => {
    const corpus = new CorpusStore(':memory:')
    const sharedBody = 'foreach/foreach_add_scalar/README.md 中 aclnnForeachAddScalarV2 scalar 参数类型说明缺少 DOUBLE/INT64 支持'
    corpus.upsert('gitcode', 'demo/ops-nn', [
      { number: 120, pull: false, state: 'closed', author: 'alice', labels: ['documentation'], title: 'aclnnForeachAddScalarV2 README scalar 类型说明补充', body: sharedBody, updatedAt: '2026-12-01T00:00:00Z' },
      { number: 243, pull: false, state: 'open', author: 'bob', labels: ['issue-check-passed'], title: '[Documentation|文档反馈]: aclnnForeachAddScalarV2 README 中 scalar 参数类型说明缺少 DOUBLE/INT64 支持', body: sharedBody, updatedAt: '2026-12-17T16:04:00Z' },
      { number: 244, pull: false, state: 'closed', author: 'bob', labels: ['duplicate'], title: '[Documentation|文档反馈]: aclnnForeachAddScalarV2 README 中 scalar 参数类型说明缺少 DOUBLE/INT64 支持', body: sharedBody, updatedAt: '2026-12-17T16:04:26Z' },
      { number: 245, pull: false, state: 'closed', author: 'bob', labels: [], title: '[Documentation|文档反馈]: aclnnForeachAddScalarV2 README 中 scalar 参数类型说明缺少 DOUBLE/INT64 支持', body: sharedBody, updatedAt: '2026-12-17T16:05:00Z' },
      { number: 200, pull: false, state: 'closed', author: 'bob', labels: ['rate-limited'], title: 'aclnnForeachAddScalarV2 README scalar 参数类型说明缺少 DOUBLE/INT64', body: sharedBody, updatedAt: '2026-12-15T00:00:00Z' },
      { number: 201, pull: false, state: 'closed', author: 'bob', labels: ['invalid'], title: 'aclnnForeachAddScalarV2 README scalar 参数类型说明缺少 DOUBLE/INT64', body: sharedBody, updatedAt: '2026-12-15T01:00:00Z' },
      { number: 250, pull: true, state: 'closed', author: 'carol', labels: [], title: 'docs: update aclnnForeachAddScalarV2 README scalar DOUBLE/INT64 (rejected)', body: sharedBody, updatedAt: '2026-12-17T16:06:00Z' },
      { number: 251, pull: true, state: 'merged', author: 'carol', labels: [], title: 'docs: add DOUBLE/INT64 scalar type to aclnnForeachAddScalarV2 README', body: sharedBody, updatedAt: '2026-12-17T16:07:00Z' },
    ])
    const target: CorpusItem = {
      number: 243, pull: false, state: 'open', author: 'bob', labels: ['issue-check-passed'],
      title: '[Documentation|文档反馈]: aclnnForeachAddScalarV2 README 中 scalar 参数类型说明缺少 DOUBLE/INT64 支持',
      body: sharedBody,
    }
    const resolved = corpus.searchResolved('gitcode', 'demo/ops-nn', target, 10)
    const nums = resolved.map(c => `${c.item.pull ? 'pr' : 'issue'}:${c.item.number}`)
    expect(nums).toContain('issue:120')
    expect(nums).toContain('pr:251')
    expect(nums).not.toContain('issue:244')
    expect(nums).not.toContain('issue:245')
    expect(nums).not.toContain('issue:200')
    expect(nums).not.toContain('issue:201')
    expect(nums).not.toContain('pr:250')
    corpus.close()
  })
})
