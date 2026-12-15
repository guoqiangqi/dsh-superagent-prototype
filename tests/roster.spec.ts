import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CorpusStore } from '../src/analysis/corpus.ts'
import { CommunityDispatch } from '../src/app/community-dispatch.ts'
import { IssueConfirmation } from '../src/app/issue-confirm.ts'
import { ReviewDispatch } from '../src/app/review-dispatch.ts'
import { WorkflowDispatch } from '../src/app/workflow-dispatch.ts'
import { ForgeRegistry, type Forge, type ForgeItem } from '../src/hosting/forge.ts'
import { GitcodeClient } from '../src/hosting/gitcode-api.ts'
import { GitcodeForge } from '../src/hosting/gitcode-forge.ts'
import { GithubForge } from '../src/hosting/github-forge.ts'
import {
  ExternalFileCache,
  OptionalRosterPathSchema,
  RosterPathSchema,
  isExternalRosterPath,
  parseRosterPath,
  resolveReviewRosterFiles,
  resolveSourceRosterFiles,
  selectRosterPaths,
} from '../src/hosting/roster.ts'
import { CliError, type Commands } from '../src/infra/commands.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { githubKind } from '../src/plugins/github-watch/github.ts'
import { gitcodeKind } from '../src/plugins/gitcode-watch/gitcode.ts'
import { ancestorFiles, coverFiles, parseOwnership } from '../src/plugins/review/owners.ts'
import { ReviewRegistry } from '../src/plugins/review/registry.ts'
import { appliedReview } from '../src/plugins/review/settings.ts'
import type { Trigger } from '../src/core/index.ts'

describe('roster path parsing, validation, and source-level resolution', () => {
  it('parses local relative paths and external repository paths (with optional @ref)', () => {
    expect(parseRosterPath('MAINTAINERS')).toEqual({ external: false, path: 'MAINTAINERS' })
    expect(parseRosterPath('docs/OWNERS.md')).toEqual({ external: false, path: 'docs/OWNERS.md' })
    expect(parseRosterPath('cann/community:sigs/sig-ops/OWNERS')).toEqual({
      external: true,
      repository: 'cann/community',
      owner: 'cann',
      repo: 'community',
      path: 'sigs/sig-ops/OWNERS',
    })
    expect(parseRosterPath('cann/community:sigs/sig-ops/sig-info.yaml@master')).toEqual({
      external: true,
      repository: 'cann/community',
      owner: 'cann',
      repo: 'community',
      path: 'sigs/sig-ops/sig-info.yaml',
      ref: 'master',
    })
    expect(isExternalRosterPath('cann/community:MAINTAINERS@main')).toBe(true)
    expect(isExternalRosterPath('MAINTAINERS')).toBe(false)
  })

  it('rejects traversal, URLs, absolute paths, and malformed external specs', () => {
    for (const bad of [
      '',
      '   ',
      '/etc/passwd',
      '../MAINTAINERS',
      'docs/../OWNERS',
      'https://github.com/org/community/blob/main/OWNERS',
      'http://evil.local/OWNERS',
      'org/community:../secret',
      'org/community:/etc/passwd',
      'org/community:OWNERS@../bad',
      'org/community:',
      'only-owner:OWNERS',
      'org/community:OWNERS?ref=main',
    ]) {
      expect(parseRosterPath(bad), bad).toBeNull()
      expect(RosterPathSchema.safeParse(bad).success, bad).toBe(false)
    }
    expect(OptionalRosterPathSchema.safeParse('').success).toBe(true)
    expect(OptionalRosterPathSchema.safeParse('org/community:sigs/ops/OWNERS@main').success).toBe(true)
  })

  it('prefers Source-configured paths over legacy settings, while preserving legacy fallbacks', () => {
    const legacy = SettingsSchema.parse({
      policy: { workflow: { maintainersFile: 'team/MAINTAINERS' } },
      review: { ownersFile: 'team/OWNERS', maintainersFile: 'review/MAINTAINERS' },
    })
    expect(resolveSourceRosterFiles(legacy, 'github')).toEqual({
      maintainersFile: 'team/MAINTAINERS',
      ownersFile: 'team/OWNERS',
    })
    expect(resolveReviewRosterFiles(legacy, 'github')).toEqual({
      maintainersFile: 'review/MAINTAINERS',
      ownersFile: 'team/OWNERS',
    })

    const unified = SettingsSchema.parse({
      sources: {
        github: {
          enabled: true,
          config: githubKind.schema.parse({
            maintainersFile: 'org/community:sigs/core/MAINTAINERS@main',
            ownersFile: 'org/community:sigs/core/OWNERS@main',
          }),
        },
        gitcode: {
          enabled: true,
          config: gitcodeKind.schema.parse({
            maintainersFile: 'cann/community:sig/ops/sig-info.yaml@master',
          }),
        },
      },
      policy: { workflow: { maintainersFile: 'team/MAINTAINERS' } },
      review: { ownersFile: 'team/OWNERS', maintainersFile: 'review/MAINTAINERS' },
    })
    expect(resolveSourceRosterFiles(unified, 'github')).toEqual({
      maintainersFile: 'org/community:sigs/core/MAINTAINERS@main',
      ownersFile: 'org/community:sigs/core/OWNERS@main',
    })
    expect(resolveReviewRosterFiles(unified, 'github')).toEqual({
      maintainersFile: 'org/community:sigs/core/MAINTAINERS@main',
      ownersFile: 'org/community:sigs/core/OWNERS@main',
    })
    expect(resolveSourceRosterFiles(unified, 'gitcode')).toEqual({
      maintainersFile: 'cann/community:sig/ops/sig-info.yaml@master',
      ownersFile: 'team/OWNERS',
    })
    expect(selectRosterPaths('either', { maintainersFile: 'A', ownersFile: 'A' })).toEqual(['A'])
    expect(selectRosterPaths('either', { maintainersFile: 'A', ownersFile: 'B' })).toEqual(['A', 'B'])
    expect(selectRosterPaths('none', { maintainersFile: 'A', ownersFile: 'B' })).toEqual([])
  })

  it('caches external file reads within TTL and falls back to Last-Known-Good on transient failures', async () => {
    const cache = new ExternalFileCache(50)
    let calls = 0
    const first = await cache.getOrFetch('k', async () => { calls += 1; return 'v1' })
    const second = await cache.getOrFetch('k', async () => { calls += 1; return 'v2' })
    expect(first).toBe('v1')
    expect(second).toBe('v1')
    expect(calls).toBe(1)

    await new Promise(resolve => setTimeout(resolve, 60))
    const lkg = await cache.getOrFetch('k', async () => { calls += 1; throw new Error('network down') })
    expect(lkg).toBe('v1')
    expect(calls).toBe(2)
  })
})

describe('cross-repository roster reading on GitHub and GitCode', () => {
  it('reads external repo files on GitHub ignoring local PR ref, returns undefined on 404, and preserves LKG', async () => {
    const calls: { repository: string; filePath: string; ref?: string }[] = []
    let mode: 'ok' | '404' | 'fail' = 'ok'
    const commands = {
      deployment: { repository: 'acme/app', github: { login: 'bot', cli: 'gh', noreply: '' } },
      readRepoFile: async (repository: string, filePath: string, ref?: string) => {
        calls.push({ repository, filePath, ...(ref ? { ref } : {}) })
        if (mode === '404') throw new CliError('Not Found', 404)
        if (mode === 'fail') throw new Error('503')
        return 'maintainers:\n- alice\n'
      },
      api: vi.fn(async () => 'local-file'),
    } as unknown as Commands
    const forge = new GithubForge(() => commands)

    // Caller passes local PR base SHA — external read must ignore local SHA and use parsed @main!
    const text = await forge.readFile('acme/community:sigs/core/OWNERS@main', 'local-pr-base-sha')
    expect(text).toContain('alice')
    expect(calls).toEqual([{ repository: 'acme/community', filePath: 'sigs/core/OWNERS', ref: 'main' }])

    // Cached hit avoids duplicate API call
    await forge.readFile('acme/community:sigs/core/OWNERS@main', 'another-local-sha')
    expect(calls).toHaveLength(1)

    // Missing external file returns undefined
    mode = '404'
    expect(await forge.readFile('acme/community:missing/OWNERS')).toBeUndefined()

    // Local relative paths still hit current repository API
    expect(await forge.readFile('OWNERS', 'local-base-sha')).toBe('local-file')
    expect(commands.api).toHaveBeenCalledWith('contents/OWNERS?ref=local-base-sha', '-H', 'Accept: application/vnd.github.raw')
  })

  it('reads external repo files on GitCode via same-host API v5 without leaking local PR ref', async () => {
    const urls: string[] = []
    const fetch = (async (url: string) => {
      urls.push(url)
      if (url.includes('/repos/cann/community/contents/sigs/ops/OWNERS')) {
        return new Response(JSON.stringify({
          encoding: 'base64',
          content: Buffer.from('maintainers:\n- gitcode_id: ops-lead\n').toString('base64'),
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
    }) as typeof globalThis.fetch
    const forge = new GitcodeForge(new GitcodeClient({ owner: 'cann', repo: 'ops-nn', token: 'tok', fetch }), 'bot', { repository: 'cann/ops-nn' })

    const content = await forge.readFile('cann/community:sigs/ops/OWNERS@master', 'local-pr-base-sha')
    expect(content).toContain('ops-lead')
    expect(urls).toEqual(['https://api.gitcode.com/api/v5/repos/cann/community/contents/sigs/ops/OWNERS?ref=master'])
    expect(await forge.readFile('cann/community:nonexistent/OWNERS')).toBeUndefined()
  })
})

describe('community SIG YAML parsing & global external coverage in review', () => {
  it('parses committers, inline arrays, and CANN/openEuler sig-info.yaml without matching email domains', () => {
    const yaml = `
name: sig-ops
description: Operator development SIG
maintainers:
- gitee_id: alice
  name: Alice
  email: alice@example.com
committers:
- gitcode_id: bob
- github_id: carol
owners: [dave, erin]
agents: [correctness, security]
repositories:
- repo:
  - cann/ops-nn
`
    expect(parseOwnership(yaml)).toEqual({
      people: ['alice', 'bob', 'carol', 'dave', 'erin'],
      agents: ['correctness', 'security'],
    })
  })

  it('treats external repo roster paths as global coverage in ancestorFiles, coverFiles, and ReviewRegistry', async () => {
    const ext = 'org/community:sigs/ops/OWNERS@main'
    expect(ancestorFiles('src/ops/kernel.cc', ext)).toEqual([ext])
    const texts = new Map([[ext, 'approvers:\n- ops-lead\nagents:\n- security\n']])
    const cov = coverFiles(['src/ops/kernel.cc', 'tests/kernel_test.cc'], texts, {
      ownership: 'owners',
      ownersFile: ext,
      maintainersFile: 'MAINTAINERS',
    })
    expect(cov).toEqual({ covered: true, people: ['ops-lead'], agents: ['security'] })

    const readCalls: string[] = []
    const posted: string[] = []
    const ctx = new Context()
    const agents = [
      { id: 'correctness', name: 'Correctness', focus: 'c', enabled: true, model: { provider: 'p', model: 'm' } },
      { id: 'security', name: 'Security', focus: 's', enabled: true, model: { provider: 'p', model: 'm' } },
    ]
    const plan = appliedReview(
      agents,
      SettingsSchema.parse({ review: { ownership: 'owners', requireOwnership: true, agents } }).review,
      'MAINTAINERS',
      { ownersFile: ext, maintainersFile: 'MAINTAINERS' },
    )
    const registry = new ReviewRegistry(ctx, plan.rules, async () => JSON.stringify({ summary: 'Looks good.', comments: [] }))
    const outcomes = await registry.schedule({
      when: 'pr_bound',
      number: 10,
      head: 'abc',
      title: 'Fix op',
      body: '',
      files: [{ filename: 'src/ops/kernel.cc', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }],
      read: async path => { readCalls.push(path); return texts.get(path) },
      markers: async () => [],
      publish: async post => { posted.push(post.body) },
    }, undefined, plan)
    expect(readCalls).toEqual([ext])
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toMatchObject({ agentId: 'security', status: 'posted' })
    expect(posted).toHaveLength(1)
  })
})

describe('workflow triage, review dispatch, and intake-guard following unified source roster', () => {
  function makeForge(files: Record<string, string>, items: Record<number, ForgeItem>) {
    const assigned: { number: number; login: string }[] = []
    const comments: { number: number; body: string }[] = []
    const forge: Forge = {
      source: 'github',
      hostLabel: 'GitHub',
      repository: 'acme/app',
      login: 'bot',
      load: async n => items[n]!,
      comments: async () => [],
      changedPaths: async () => ['src/ops/a.ts'],
      maintainers: async (file = 'MAINTAINERS') => files[file] ?? '',
      comment: async (n, body) => { comments.push({ number: n, body }) },
      updateComment: async () => {},
      addAssignee: async (n, login) => { assigned.push({ number: n, login }) },
      setLabels: async () => {},
      closeIssue: async () => {},
      closePull: async () => {},
      merge: async () => ({ merged: true }),
      readFile: async file => files[file],
      listDirectory: async () => [],
      loadOpenPull: async n => ({ number: n, title: items[n]!.title, body: items[n]!.body ?? '', head: 'h1', base: 'b1', state: 'open' }),
      pullFiles: async () => [{ filename: 'src/ops/a.ts', status: 'modified', patch: '@@ -1 +1 @@\n-1\n+2' }],
      reviewHistory: async () => ({ markers: [], history: '', discussion: [] }),
      prepareReviewWorktree: async () => '/tmp',
      publishReview: async () => 0,
    }
    return { forge, assigned, comments }
  }

  it('WorkflowDispatch follows workflow.roster = "owners" using external community OWNERS path from Source', async () => {
    const extOwners = 'acme/community:sigs/ops/OWNERS@main'
    const { forge, assigned, comments } = makeForge(
      {
        [extOwners]: 'owners:\n- root-owner\n\n## Modules\n- ops | @ops-owner | paths: src/ops/\n',
        MAINTAINERS: '@ignored-maintainer\n',
      },
      {
        42: {
          number: 42, title: 'Fix ops', body: '', state: 'open',
          user: { login: 'contrib' }, labels: [], assignees: [], pullRequest: true, head: { sha: 'sha1' },
        },
      },
    )
    const kv = new Map<string, unknown>()
    const store = {
      get: (k: string) => kv.get(k),
      set: (k: string, v: unknown) => { kv.set(k, v) },
      threads: { get: () => undefined },
      tickets: { open: () => [] },
    }
    const settings: Settings = SettingsSchema.parse({
      sources: {
        github: {
          enabled: true,
          config: githubKind.schema.parse({ ownersFile: extOwners }),
        },
      },
      policy: {
        workflow: { roster: 'owners', prByPath: true },
      },
    })
    const opened: unknown[] = []
    const workflow = new WorkflowDispatch(
      () => ({}) as Commands,
      store as never,
      () => settings,
      { openTask: input => { opened.push(input); return 't1' }, steer: () => true },
      () => 'bot',
      () => {},
      undefined,
      undefined,
      async () => 'code',
      undefined,
      new ForgeRegistry({ github: () => forge }),
    )

    // 1. Triage assigns @ops-owner from external OWNERS (not MAINTAINERS)
    await workflow.triagePull(42, 'github')
    expect(assigned).toEqual([{ number: 42, login: 'ops-owner' }])
    expect(comments[0]?.body).toContain('@ops-owner')

    // Even an external OWNERS maintainer cannot ask the bot to modify a contributor's PR.
    const trigger: Trigger = {
      id: 'm1', source: 'github', threads: [{ source: 'github', id: '42' }],
      actor: { source: 'github', id: 'root-owner' }, human: true, at: new Date().toISOString(),
      text: '@bot 请开始代码开发', meta: { number: 42, isPr: true },
    }
    await workflow.mention(trigger)
    expect(opened).toHaveLength(0)
    expect(comments.at(-1)?.body).toContain('@contrib')
    // On the bot's own PR, external OWNERS still authorizes the same request.
    const item = await forge.load(42, true)
    const load = forge.load
    forge.load = async (n, pull) => n === 42 ? { ...item, user: { login: 'bot' } } : load(n, pull)
    await workflow.mention({ ...trigger, id: 'm2' })
    expect(opened).toHaveLength(1)
  })

  it('intake-guard trusts maintainers from Source external roster when guard.trustRoster is enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roster-guard-'))
    const corpus = new CorpusStore(join(dir, 'corpus.sqlite'))
    try {
      const extMaintainers = 'acme/community:sigs/core/MAINTAINERS@main'
      const { forge } = makeForge(
        { [extMaintainers]: 'maintainers:\n- gitcode_id: ext-maintainer\n' },
        {
          1: { number: 1, title: 'hi', body: 'ok', state: 'open', user: { login: 'ext-maintainer' }, labels: [], assignees: [] },
          2: { number: 2, title: 'hi', body: 'ok', state: 'open', user: { login: 'outsider' }, labels: [], assignees: [] },
          3: { number: 3, title: 'hi', body: 'ok', state: 'open', user: { login: 'outsider' }, labels: [], assignees: [] },
        },
      )
      const settings = SettingsSchema.parse({
        sources: {
          github: {
            enabled: true,
            config: githubKind.schema.parse({ maintainersFile: extMaintainers }),
          },
        },
        guard: {
          enabled: true,
          trustRoster: 'maintainers',
          burstLimitPerTenMin: 1,
          rateLimitPerHour: 2,
          blockSpam: true,
          blockPromptInjection: true,
        },
      })
      const dispatch = new CommunityDispatch(
        new Context(),
        () => ({}) as Commands,
        corpus,
        () => settings,
        new AbortController().signal,
        () => {},
        undefined,
        new ForgeRegistry({ github: () => forge }),
      )

      // External roster maintainer gets trustTier='maintainer' (exempt from gibberish/rate-limit)
      const maintainerRes = await dispatch.guardItem(1, false, 'github')
      expect(maintainerRes.blocked).toBe(false)
      expect(corpus.getDeveloperProfile('github', 'acme/app', 'ext-maintainer')?.trustTier).toBe('maintainer')

      // Outsider hits gibberish spam rule
      const outsiderRes = await dispatch.guardItem(2, false, 'github')
      expect(outsiderRes.blocked).toBe(true)
      expect(outsiderRes.outcome).toBe('spam')
    } finally {
      corpus.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('ReviewDispatch uses Source ownersFile when ownership="owners" and pings OWNERS on maxRounds', async () => {
    const extOwners = 'acme/community:sigs/ops/OWNERS@main'
    const { forge, comments } = makeForge(
      { [extOwners]: 'approvers:\n- review-lead\n' },
      {
        7: { number: 7, title: 'PR', body: '', state: 'open', user: { login: 'dev' }, labels: [], assignees: [], pullRequest: true, head: { sha: 'h1' } },
      },
    )
    const ctx = new Context()
    const registry = new ReviewRegistry(ctx, {
      when: ['pr_bound'],
      ownership: 'owners',
      ownersFile: 'OWNERS',
      maintainersFile: 'MAINTAINERS',
      requireOwnership: false,
    }, async () => '')
    registry.add({ id: 'correctness', name: 'Correctness', focus: 'c', enabled: true, model: { provider: 'p', model: 'm' } })
    const kv = new Map<string, unknown>()
    const store = { get: (k: string) => kv.get(k), set: (k: string, v: unknown) => { kv.set(k, v) } }
    const settings = SettingsSchema.parse({
      sources: { github: { enabled: true, config: githubKind.schema.parse({ ownersFile: extOwners }) } },
      review: {
        ownership: 'owners',
        maxRounds: 1,
        agents: [{ id: 'correctness', name: 'Correctness', focus: 'c', enabled: true, model: { provider: 'p', model: 'm' } }],
      },
    })
    forge.reviewHistory = async () => ({ markers: ['<!-- dsh-superagent-review:correctness:old -->'], history: '', discussion: [] })
    const dispatch = new ReviewDispatch(ctx, () => ({}) as Commands, new AbortController().signal, () => {}, () => settings, store as never, undefined, undefined, new ForgeRegistry({ github: () => forge }))
    dispatch.pull(7, 'pr_bound', 'github')
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(comments.some(c => c.body.includes('@review-lead'))).toBe(true)
  })

  it('shares ExternalFileCache across ForgeRegistry instances and invalidates cleanly on settings change', async () => {
    const sharedCache = new ExternalFileCache(180_000)
    let reads = 0
    let version = 'v1'
    const commands = {
      deployment: { repository: 'acme/app', github: { login: 'bot', cli: 'gh', noreply: '' } },
      readRepoFile: async () => { reads += 1; return `maintainers:\n- lead-${version}\n` },
    } as unknown as Commands
    const forges = new ForgeRegistry({ github: () => new GithubForge(() => commands, sharedCache) })

    // Two distinct ForgeRegistry.get() calls reuse the shared external cache (only 1 API call).
    expect(await forges.require('github').readFile('acme/community:MAINTAINERS@main')).toContain('lead-v1')
    expect(await forges.require('github').readFile('acme/community:MAINTAINERS@main')).toContain('lead-v1')
    expect(reads).toBe(1)

    // Simulating onSettingsSaved clearing the shared cache forces an immediate fresh read.
    version = 'v2'
    sharedCache.clear()
    expect(await forges.require('github').readFile('acme/community:MAINTAINERS@main')).toContain('lead-v2')
    expect(reads).toBe(2)
  })

  it('IssueConfirmation and triage-label follow Source external roster via workflow.roster', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roster-sync-'))
    const corpus = new CorpusStore(join(dir, 'corpus.sqlite'))
    try {
      const extOwners = 'acme/community:sigs/ops/OWNERS@main'
      const labelsAdded: string[] = []
      const { forge } = makeForge(
        { [extOwners]: 'owners:\n- confirm-lead\n\n## Modules\n- runtime-ops | @ops-owner | paths: src/ops/\n' },
        {
          11: { number: 11, title: 'Bug in runtime-ops module', body: 'src/ops/a.ts crashes', state: 'open', user: { login: 'dev' }, labels: [], assignees: [] },
        },
      )
      forge.setLabels = async (_n, add) => { if (add) labelsAdded.push(add) }
      const settings = SettingsSchema.parse({
        sources: { github: { enabled: true, config: githubKind.schema.parse({ ownersFile: extOwners }) } },
        policy: { workflow: { roster: 'owners' } },
        triageLabel: { enabled: true },
        autoResponder: { enabled: false },
      })

      // 1. IssueConfirmation.peopleOf reads from Source external OWNERS (via workflow.roster='owners')
      const confirm = new IssueConfirmation(
        { get: () => undefined, set: () => {}, delete: () => {}, triggers: { get: () => undefined }, settings: () => settings, tickets: { open: () => [] } } as never,
        () => ({}) as Commands,
        () => {},
        undefined,
        undefined,
        undefined,
        new ForgeRegistry({ github: () => forge }),
      )
      const people = await (confirm as unknown as { peopleOf(source: string): Promise<string[]> }).peopleOf('github')
      expect(people).toEqual(['confirm-lead', 'ops-owner'])

      // 2. CommunityDispatch.labelIssue -> runTriageLabel extracts module names from Source external OWNERS
      const dispatch = new CommunityDispatch(
        new Context(),
        () => ({}) as Commands,
        corpus,
        () => settings,
        new AbortController().signal,
        () => {},
        undefined,
        new ForgeRegistry({ github: () => forge }),
      )
      await dispatch.labelIssue(11, 'github')
      expect(labelsAdded).toContain('area/runtime-ops')
    } finally {
      corpus.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('parseOwnership accurately parses ## Modules without dropping co-maintainers or treating module names as logins', () => {
    const doc = [
      '# Maintainers',
      '- @root-lead, @root-backup',
      '',
      '## Modules',
      '- auth | @alice, @bob | paths: src/auth/ | labels: area/auth',
      '- ui | carol, dave | paths: src/ui/',
    ].join('\n')
    expect(parseOwnership(doc).people).toEqual(['root-lead', 'root-backup', 'alice', 'bob', 'carol', 'dave'])
  })

  it('WorkflowDispatch assigns flat external OWNERS/SIG maintainers even when fallbackToRoot is false', async () => {
    const extOwners = 'cann/community:sigs/ops/sig-info.yaml@master'
    const { forge, assigned } = makeForge(
      { [extOwners]: 'maintainers:\n- gitcode_id: sig-lead\ncommitters:\n- gitcode_id: sig-committer\n' },
      {
        55: {
          number: 55, title: 'Fix kernel', body: 'Details', state: 'open',
          user: { login: 'contrib' }, labels: [], assignees: [],
        },
      },
    )
    const kv = new Map<string, unknown>()
    const store = { get: (k: string) => kv.get(k), set: (k: string, v: unknown) => { kv.set(k, v) }, threads: { get: () => undefined }, tickets: { open: () => [] } }
    const settings = SettingsSchema.parse({
      sources: { github: { enabled: true, config: githubKind.schema.parse({ ownersFile: extOwners }) } },
      policy: { workflow: { roster: 'owners', fallbackToRoot: false } },
    })
    const workflow = new WorkflowDispatch(() => ({}) as Commands, store as never, () => settings,
      { openTask: () => 't1', steer: () => true }, () => 'bot', () => {}, undefined, undefined, undefined, undefined, new ForgeRegistry({ github: () => forge }))
    await workflow.triageIssue(55, 'github')
    expect(assigned).toEqual([{ number: 55, login: 'sig-lead' }, { number: 55, login: 'sig-committer' }])
  })

  it('preserves roster maintainer profile across pr-check/merge signals and unblocks stale guard cache when added to roster', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roster-profile-'))
    const corpus = new CorpusStore(join(dir, 'corpus.sqlite'))
    try {
      let rosterText = ''
      const { forge } = makeForge(
        {},
        {
          20: { number: 20, title: 'hi', body: 'ok', state: 'open', user: { login: 'future-lead' }, labels: [], assignees: [] },
          21: { number: 21, title: 'PR', body: '', state: 'open', user: { login: 'future-lead' }, labels: [], assignees: [], pullRequest: true, head: { sha: 's1' } },
        },
      )
      forge.maintainers = async () => rosterText
      const settings = SettingsSchema.parse({
        guard: { enabled: true, trustRoster: 'maintainers', blockSpam: true },
        prCheck: { enabled: true, requireIssueRef: true },
      })
      const dispatch = new CommunityDispatch(
        new Context(), () => ({}) as Commands, corpus, () => settings,
        new AbortController().signal, () => {}, undefined, new ForgeRegistry({ github: () => forge }),
      )

      // 1. Before being added to roster, short issue is blocked and cached
      expect((await dispatch.guardItem(20, false, 'github')).blocked).toBe(true)

      // 2. Added to roster + cache cleared -> guardItem immediately unblocks even with unchanged fingerprint
      rosterText = 'maintainers:\n- future-lead\n'
      dispatch.clearRosterCache()
      expect((await dispatch.guardItem(20, false, 'github')).blocked).toBe(false)
      expect(corpus.getDeveloperProfile('github', 'acme/app', 'future-lead')?.trustTier).toBe('maintainer')

      // 3. Failing pr-check and merging a PR never demotes the roster maintainer below maintainer/100
      await dispatch.checkPull(21, 'github')
      expect(corpus.getDeveloperProfile('github', 'acme/app', 'future-lead')).toMatchObject({ trustTier: 'maintainer', score: 100 })
      dispatch.recordMergedPull('github', 21, 'future-lead', 'acme/app')
      expect(corpus.getDeveloperProfile('github', 'acme/app', 'future-lead')).toMatchObject({ trustTier: 'maintainer', score: 100 })
    } finally {
      corpus.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
