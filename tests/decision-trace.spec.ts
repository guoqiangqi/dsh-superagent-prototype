import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { CorpusStore } from '../src/analysis/corpus.ts'
import { PolicyEngineBridge } from '../src/app/policy-engine-bridge.ts'
import { Store } from '../src/app/store.ts'
import { startRuntime } from './fixtures/host.ts'
import type { Forge } from '../src/hosting/forge.ts'
import type { DecisionTargetBinding } from '../src/app/policy-state-store.ts'
it('corpus target lookups isolate source/repo/kind, include closed/merged, order events and mark truncation', () => {
  const corpus = new CorpusStore()
  try {
    for (const [source, repo, pull, state] of [['gitcode', 'a/b', true, 'merged'], ['github', 'a/b', true, 'open'], ['gitcode', 'a/c', true, 'open'], ['gitcode', 'a/b', false, 'closed']] as const) {
      corpus.upsert(source, repo, [{ number: 1, pull, state, title: state, body: '', author: 'alice', labels: [] }])
      corpus.recordEvent({ source, repo, kind: pull ? 'pull' : 'issue', number: 1, plugin: 'pr-check', outcome: state, blocked: false })
      corpus.setPluginCache(source, repo, 'pr-check', pull ? 'pull' : 'issue', 1, state, { state })
    }
    corpus.recordEvent({ source: 'gitcode', repo: 'a/b', kind: 'pull', number: 1, plugin: 'review', outcome: 'approved', blocked: false })
    expect(corpus.getItem('gitcode', 'a/b', true, 1)?.state).toBe('merged')
    expect(corpus.getItem('gitcode', 'a/b', false, 1)?.state).toBe('closed')
    expect(corpus.getItem('gitcode', 'a/b', true, 999)).toBeUndefined()
    const first = corpus.listPipelineEventsForTarget('gitcode', 'a/b', 'pull', 1, 1)
    expect(first.truncated).toBe(true); expect(first.events.map(e => e.outcome)).toEqual(['merged'])
    const all = corpus.listPipelineEventsForTarget('gitcode', 'a/b', 'pull', 1)
    expect(all.truncated).toBe(false); expect(all.events.map(e => e.plugin)).toEqual(['pr-check', 'review'])
    expect(corpus.listPluginCachesForTarget('gitcode', 'a/b', 'pull', 1)).toMatchObject([{ plugin: 'pr-check', fingerprint: 'merged', result: { state: 'merged' } }])
  } finally { corpus.close() }
})
it('policy trace associates exact repository, source, kind and #1 without #10 or summary guessing', () => {
  const directory = mkdtempSync(join(tmpdir(), 'decision-trace-'))
  const store = new Store(join(directory, 'store.sqlite'))
  const bridge = new PolicyEngineBridge({ store, getRepository: () => 'a/b' })
  try {
    const makeDraft = (id: string, repoKey: string, payload: Record<string, unknown>) => bridge.stateStore.enqueueDraft({ draftId: id, actionId: id, repoKey, payload, kind: 'post_comment', status: 'pending', routedMaintainers: [], createdAt: '2026-12-10T00:00:00Z' })
    makeDraft('yes', 'a/b', { targetNumber: 1, isPull: true, source: 'gitcode' })
    makeDraft('legacy', 'a/b', { number: 1, pull: true })
    makeDraft('repo', 'a/c', { targetNumber: 1, isPull: true })
    makeDraft('source', 'a/b', { targetNumber: 1, isPull: true, source: 'github' })
    makeDraft('kind', 'a/b', { targetNumber: 1, isPull: false })
    for (const [id, repoKey, trigger] of [['one', 'a/b', 'plugin:pr#1'], ['ten', 'a/b', 'pr#10'], ['issue', 'a/b', 'issue#1'], ['repo', 'a/c', 'pr#1'], ['summary', 'a/b', 'no binding']] ) bridge.stateStore.appendDecision({ id: id!, repoKey: repoKey!, trigger: trigger!, source: 'runtime', actorLogin: 'm', verdict: 'hold_draft', allowed: false, reasonCode: 'DRAFT', gateChain: [], snapshotId: '', summary: 'pr#1 internal reasoning', recordedAt: '2026-12-10T00:00:00Z' })
    bridge.stateStore.saveTakeoverSession({ ticketId: 'community:pr:1', repoKey: 'a/b', operatorLogin: 'maintainer', phase: 'handed_over', startedAt: '', updatedAt: '' })
    const trace = bridge.getTargetDecisionTrace('gitcode', 'a/b', 'pr', 1)
    expect(trace.drafts.map(d => d.draftId).sort()).toEqual(['legacy', 'yes'])
    expect(trace.decisions).toEqual([])
    const binding = { ticketId: 'bound-ticket' }
    bridge.decide({ trigger: 'pr.review', actorLogin: 'alice' }, { ...binding, repoKey: 'a/b' })
    expect(bridge.getTargetDecisionTrace('gitcode', 'a/b', 'pr', 1).decisions).toEqual([])
    expect(bridge.getTargetDecisionTrace('gitcode', 'a/b', 'pr', 1, 'bound-ticket').decisions).toHaveLength(1)
    expect(bridge.getTargetDecisionTrace('gitcode', 'a/c', 'pr', 1, 'bound-ticket').decisions).toEqual([])
    expect(trace.takeover?.takenOverBy).toBe('maintainer')
    expect(JSON.stringify(trace.drafts)).not.toContain('payload')
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

it('F2/H2 real bridge writes read back through runtime with exact source/repo/kind/number, including secondary terminal items', async () => {
  const h = await startRuntime()
  const corpus = new CorpusStore(join(h.directory, 'corpus.sqlite'))
  try {
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, defaultForge: 'github' }, sources: { ...settings.sources,
      github: { ...settings.sources.github!, enabled: true, config: { ...settings.sources.github?.config, repository: 'acme/widgets' } },
      gitcode: { enabled: true, config: { repository: 'cann/ops-nn' } } } })
    const bridge = h.runtime.policyEngine
    bridge.setGate3Enforced(true)
    const identities = [
      { source: 'github', repo: 'acme/widgets', kind: 'pr', number: 1, author: 'alice', state: 'merged' },
      { source: 'gitcode', repo: 'cann/ops-nn', kind: 'pr', number: 1, author: 'bob', state: 'merged' },
      { source: 'gitcode', repo: 'cann/ops-nn', kind: 'issue', number: 1, author: 'bob', state: 'closed' },
      { source: 'gitcode', repo: 'cann/ops-nn', kind: 'pr', number: 10, author: 'bob', state: 'merged' },
      { source: 'github', repo: 'cann/ops-nn', kind: 'pr', number: 10, author: 'wrong-source', state: 'merged' },
    ] as const
    for (const identity of identities) {
      const { source, repo, kind, number, author, state } = identity
      corpus.upsert(source, repo, [{ number, pull: kind === 'pr', state, author, title: `${source}/${repo}/${kind}/${number}`, body: '', labels: [] }])
      corpus.recordEvent({ source, repo, kind: kind === 'pr' ? 'pull' : 'issue', number, plugin: 'review', outcome: author, blocked: false })
      corpus.setPluginCache(source, repo, 'review', kind === 'pr' ? 'pull' : 'issue', number, author, { verdict: author })
      corpus.upsertDeveloperProfile({ source, repo, login: author, trustTier: 'regular', score: 50, issuesOpened: 1, prsOpened: 1, prsMerged: 1, duplicates: 0, spamHits: 0, injectionHits: 0, checkFailures: 0, windowStartAt: null, windowCount: 0, burstStartAt: null, burstCount: 0, lastSeenAt: null, updatedAt: '' })
      const binding: DecisionTargetBinding = { targetSource: source, targetRepo: repo, targetKind: kind, targetNumber: number }
      bridge.decide({ trigger: 'pr.review', actorLogin: author, scenarioId: 'pr_incremental_review' }, { repoKey: repo, ...binding })
      bridge.recordIngressDecision({ trigger: kind === 'pr' ? 'pr.opened' : 'issue.opened', actorLogin: author, blocked: true, quarantine: true, reasonCode: 'TEST', summary: 'exact gate1 target', repoKey: repo, ...binding })
      // Real PolicyGatedForge evaluation + durable onDecision persistence; only external Forge IO is stubbed.
      const forge = { source, repository: repo, login: 'agent-bot', comment: async () => {}, load: async () => ({ number, state: 'open' }), comments: async () => [] } as unknown as Forge
      await bridge.wrapForge(forge).comment(number, '<!-- dsh:review --> review evidence', kind === 'pr')
      bridge.stateStore.enqueueDraft({ draftId: `${source}/${repo}/${kind}/${number}`, actionId: 'manual', repoKey: repo, kind: 'post_comment', status: 'pending', payload: { source, targetNumber: number, isPull: kind === 'pr' }, routedMaintainers: [], createdAt: '' })
    }
    type Target = { getIndexedItem(kind: 'issue' | 'pr', number: number): { title: string; state: string } | undefined; getTargetDecisionTrace(kind: 'issue' | 'pr', number: number): ReturnType<PolicyEngineBridge['getTargetDecisionTrace']> & { pipelineEvents: { events: { outcome: string }[] }; pluginCaches: { fingerprint: string }[]; authorProfileRaw?: { login: string } } }
    for (const [override, kind, number, source, repo, author, state] of [
      [undefined, 'pr', 1, 'github', 'acme/widgets', 'alice', 'merged'],
      ['gitcode', 'pr', 1, 'gitcode', 'cann/ops-nn', 'bob', 'merged'],
      [undefined, 'issue', 1, 'gitcode', 'cann/ops-nn', 'bob', 'closed'],
      [undefined, 'pr', 10, 'gitcode', 'cann/ops-nn', 'bob', 'merged'],
    ] as const) {
      const target = h.runtime.mcpMountTarget(override) as unknown as Target
      expect(target.getIndexedItem(kind, number)).toMatchObject({ title: `${source}/${repo}/${kind}/${number}`, state })
      const trace = target.getTargetDecisionTrace(kind, number)
      expect(trace.pipelineEvents.events.map(e => e.outcome)).toEqual([author])
      expect(trace.pluginCaches.map(e => e.fingerprint)).toEqual([author])
      expect(trace.authorProfileRaw?.login).toBe(author)
      expect(trace.decisions.map(d => d.trigger).sort()).toEqual(['egress:post_comment', kind === 'pr' ? 'pr.opened' : 'issue.opened', 'pr.review'].sort())
      expect(trace.drafts.some(d => d.draftId === `${source}/${repo}/${kind}/${number}`)).toBe(true)
      for (const draft of trace.drafts) {
        const stored = bridge.stateStore.listDrafts({ repoKey: repo }).find(d => d.draftId === draft.draftId)!
        expect(stored.repoKey).toBe(repo)
        expect(stored.payload.source).toBe(source)
        expect(stored.payload.targetNumber ?? stored.payload.number).toBe(number)
        expect(Boolean(stored.payload.isPull ?? stored.payload.pull)).toBe(kind === 'pr')
      }
      const persisted = bridge.stateStore.listDecisionsForTarget(source, repo, kind, number)
      expect(persisted).toHaveLength(3)
      expect(persisted.every(d => d.targetSource === source && d.targetRepo === repo && d.targetKind === kind && d.targetNumber === number)).toBe(true)
    }
    expect((h.runtime.mcpMountTarget('github') as unknown as Target).getIndexedItem('pr', 10)).toBeUndefined()
  } finally { corpus.close(); await h.stop() }
})
