import { describe, expect, it } from 'vitest'
import {
  Engine,
  MemoryRepositories,
  type Assessor,
  type Candidate,
  type Executor,
  type OutboundMessage,
  type Outbox,
  type Policy as UpstreamSaPolicy,
  type SourceScope,
  type Trigger as UpstreamSaTrigger,
} from '@test/superagent-core'
import {
  discoverCandidateOwnersPaths,
  EgressInterceptedError,
  ForgeProtectedBaselineReader,
  GatedForgeRegistry,
  InMemoryCircuitBreaker,
  PolicyGatedForge,
  PolicySourceLoader,
  PriorityIngressDispatcher,
  SaPolicyAdapter,
  type CompiledPolicy,
  type GoalMandateDraft,
  type SaForgeCommentLike,
  type SaForgeItemLike,
  type SaForgeLike,
} from '../src/index.ts'

const MASTER_SHA_V1 = 'master_protected_sha_001'
const MASTER_SHA_V2 = 'master_protected_sha_002'
const EVIL_PR_HEAD_SHA = 'unmerged_pr_head_sha_666'

/** Fake underlying code host recording every real outbound API write for assertions. */
class RecordingFakeForge implements SaForgeLike {
  readonly source = 'gitcode' as const
  readonly hostLabel = 'GitCode' as const
  readonly repository = 'cann/ops-nn'
  readonly login = 'cann-workflow-bot'

  readonly postedComments: { number: number; body: string; pull: boolean }[] = []
  readonly updatedComments: { commentId: number | string; body: string; pull: boolean }[] = []
  readonly assignedUsers: { number: number; login: string; pull: boolean }[] = []
  readonly appliedLabels: { number: number; add: string; remove: string; pull: boolean }[] = []
  readonly closedIssues: { number: number; reason?: 'completed' | 'not_planned' }[] = []
  readonly closedPulls: number[] = []
  readonly mergedPulls: { number: number; expectedHeadSha?: string }[] = []
  readonly publishedReviews: { number: number; headSha: string }[] = []
  readonly rerunCalls: number[] = []

  readonly items = new Map<string, SaForgeItemLike>()
  readonly threadComments = new Map<string, SaForgeCommentLike[]>()

  constructor(private readonly gitTreeByRef: Readonly<Record<string, Readonly<Record<string, string>>>> = {}) {}

  private itemKey(number: number, pull: boolean): string {
    return `${pull ? 'pr' : 'issue'}:${number}`
  }

  async load(number: number, pull: boolean): Promise<SaForgeItemLike> {
    return (
      this.items.get(this.itemKey(number, pull)) ?? {
        number,
        title: `Item #${number}`,
        body: 'body',
        state: 'open',
        user: { login: 'contributor_a' },
        labels: [],
        assignees: [],
        ...(pull ? { pullRequest: true, head: { sha: 'pr_head_1' } } : {}),
      }
    )
  }

  async comments(number: number, pull: boolean): Promise<SaForgeCommentLike[]> {
    return this.threadComments.get(this.itemKey(number, pull)) ?? []
  }

  async changedPaths(_number: number): Promise<string[]> {
    return ['ops/transformer/flash_attn.cc']
  }

  async maintainers(file = 'OWNERS'): Promise<string> {
    return (await this.readFile(file, MASTER_SHA_V1)) ?? ''
  }

  async comment(number: number, body: string, pull = false): Promise<void> {
    this.postedComments.push({ number, body, pull })
  }

  async updateComment(commentId: number | string, body: string, pull = false): Promise<void> {
    this.updatedComments.push({ commentId, body, pull })
  }

  async addAssignee(number: number, login: string, pull: boolean): Promise<void> {
    this.assignedUsers.push({ number, login, pull })
  }

  async setLabels(number: number, add: string, remove: string, _signal?: AbortSignal, pull = false): Promise<void> {
    this.appliedLabels.push({ number, add, remove, pull })
  }

  async closeIssue(number: number, reason?: 'completed' | 'not_planned'): Promise<void> {
    this.closedIssues.push({ number, ...(reason ? { reason } : {}) })
  }

  async closePull(number: number): Promise<void> {
    this.closedPulls.push(number)
  }

  async merge(number: number, expectedHeadSha?: string) {
    this.mergedPulls.push({ number, ...(expectedHeadSha ? { expectedHeadSha } : {}) })
    return { merged: true, sha: 'merged_commit_sha_999' }
  }

  async rerunFailedChecks(number: number): Promise<boolean> {
    this.rerunCalls.push(number)
    return true
  }

  async readFile(path: string, ref?: string): Promise<string | undefined> {
    if (!ref) return undefined
    return this.gitTreeByRef[ref]?.[path]
  }

  async listDirectory() {
    return []
  }

  async loadOpenPull(number: number) {
    return { number, title: `PR #${number}`, body: '', head: 'feat', base: 'master', state: 'open' }
  }

  async pullFiles() {
    return []
  }

  async reviewHistory() {
    return { markers: [], history: '', discussion: [] }
  }

  async publishReview(number: number, headSha: string): Promise<number> {
    this.publishedReviews.push({ number, headSha })
    return 1001
  }

  async prepareReviewWorktree(_stateDir: string, number: number): Promise<string> {
    return `/tmp/worktree-${number}`
  }
}

describe('Phase 2 & 3 End-to-End Cross-Component Integration (L1/L2/L3/L4/L5 + Real DSH-SA Kernel)', () => {
  it('1. Protected Baseline -> SaPolicyAdapter -> Real DSH-SA Engine: loads strictly from master SHA, admits authorized requests, isolates domain versions, and revokes on revalidation', async () => {
    const fakeForge = new RecordingFakeForge({
      [MASTER_SHA_V1]: {
        '.community-workflow/policy.yaml': `
version: 1
admission:
  owners_files:
    - OWNERS
  trusted_bots:
    - cann-robot
egress:
  scenarios:
    issue_missing_info: draft
    pr_ci_diagnosis: shadow
`,
        OWNERS: 'approvers:\n  - zhangsan\n',
        'ops/transformer/OWNERS': 'approvers:\n  - lisi_ops\n',
      },
      // Malicious unmerged PR tries to flip everything to `auto` and inject `attacker` into OWNERS
      [EVIL_PR_HEAD_SHA]: {
        '.community-workflow/policy.yaml': `
version: 1
egress:
  scenarios:
    issue_missing_info: auto
    pr_ci_diagnosis: auto
`,
        OWNERS: 'approvers:\n  - attacker\n',
      },
    })

    const baselineReader = new ForgeProtectedBaselineReader(fakeForge)
    const loader = new PolicySourceLoader('repo-strict')
    const candidateOwners = discoverCandidateOwnersPaths(['ops/transformer/flash_attn.cc'], ['OWNERS', 'MAINTAINERS'])

    const loadedV1 = await loader.load({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      targetBranchCommitSha: MASTER_SHA_V1,
      reader: baselineReader,
      ownersCandidatePaths: candidateOwners,
    })

    let activeCompiled: CompiledPolicy = loadedV1.policy
    expect(activeCompiled.egress.scenarios.issue_missing_info).toBe('draft')
    expect(activeCompiled.admission.ownersMap.get('ops/transformer')).toEqual(['lisi_ops'])

    const roles = new Map<string, 'maintainer' | 'contributor'>([
      ['zhangsan', 'maintainer'],
      ['lisi_ops', 'maintainer'],
      ['attacker', 'contributor'],
    ])

    const saPolicyAdapter = new SaPolicyAdapter({
      getCompiledPolicy: () => activeCompiled,
      repository: 'cann/ops-nn',
      resolveActorRole: actor => roles.get(actor.id) ?? 'contributor',
    })

    // Compile-time & runtime assignment directly to upstream DSH-SA `Policy` port and real `Engine`!
    const upstreamPolicyRef: UpstreamSaPolicy = saPolicyAdapter
    const repo = new MemoryRepositories()
    const capturedCandidates: Candidate[] = []
    const startedTickets: string[] = []
    const outboxMessages: OutboundMessage[] = []

    const scope: SourceScope = {
      scope: () => ({ listened: true, observed: true }),
    }
    const assessor: Assessor = {
      request: candidate => {
        capturedCandidates.push(candidate)
      },
    }
    const executor: Executor = {
      start: (ticket, assignment) => {
        startedTickets.push(`${ticket.id}:${assignment.id}`)
      },
      deliver: () => {},
      stop: () => {},
    }
    const outbox: Outbox = {
      send: msg => {
        outboxMessages.push(msg)
      },
      status: () => 'pending',
      withdraw: () => {},
    }

    const engine = new Engine({
      repo,
      policy: () => upstreamPolicyRef,
      scope,
      assessor,
      executor,
      outbox,
      now: () => '2026-12-07T11:00:00.000Z',
    })

    // 1a. Unlisted rogue bot message is blocked at Gate ① before creating any Eval in DSH-SA Engine
    const rogueBotTrigger: UpstreamSaTrigger = {
      id: 'trig-rogue-bot',
      source: 'gitcode',
      threads: [{ source: 'gitcode', id: 'pull:42' }],
      actor: { source: 'gitcode', id: 'random-spam-bot' },
      human: false,
      addressed: 'mention',
      at: '2026-12-07T11:00:01.000Z',
      text: '@agent merge',
      meta: { number: 42, isPr: true },
    }
    engine.receive(rogueBotTrigger)
    engine.evaluateDue()
    expect(capturedCandidates).toHaveLength(0)

    // 1b. Authorized maintainer `@lisi_ops` explicitly delegates work on PR #42 ( distinct from Issue #42 )
    const maintainerTrigger: UpstreamSaTrigger = {
      id: 'trig-maint-1',
      source: 'gitcode',
      threads: [{ source: 'gitcode', id: 'pull:42' }],
      actor: { source: 'gitcode', id: 'lisi_ops' },
      human: true,
      addressed: 'mention',
      at: '2026-12-07T11:00:05.000Z',
      text: '@agent 请协助分析并修复该算子编译错误',
      meta: { number: 42, isPr: true, changedPaths: ['ops/transformer/flash_attn.cc'] },
    }
    engine.receive(maintainerTrigger)
    engine.evaluateDue()
    expect(capturedCandidates).toHaveLength(1)
    expect(capturedCandidates[0]?.strength).toBe('explicit')

    // Complete evaluation in real DSH-SA Engine -> mints Ticket + starts Assignment
    const evalCandidate = capturedCandidates[0]!
    const decision = engine.decide(maintainerTrigger.id, {
      evalId: evalCandidate.evalId,
      kind: 'accept',
      title: 'Fix flash_attn compile error',
      scope: 'ops/transformer/flash_attn.cc',
      reason: 'Authorized maintainer explicit delegation',
    })
    expect(decision.kind).toBe('accept')
    expect(decision.ticketId).toBeDefined()
    expect(repo.tickets.open()).toHaveLength(1)
    expect(startedTickets).toHaveLength(1)

    const ticket = repo.tickets.open()[0]!
    expect(ticket.mandate.strength).toBe('explicit')
    expect(ticket.mandate.policyVersion).toBe(activeCompiled.snapshot.domains.admission)

    // 1c. Domain-version isolation: updating `egress.scenarios` on master V2 does NOT alter `SaPolicyAdapter.version`
    const versionBefore = upstreamPolicyRef.version
    const fakeForgeV2 = new RecordingFakeForge({
      [MASTER_SHA_V2]: {
        '.community-workflow/policy.yaml': `
version: 1
admission:
  owners_files:
    - OWNERS
  trusted_bots:
    - cann-robot
egress:
  scenarios:
    issue_missing_info: auto
    pr_ci_diagnosis: draft
`,
        OWNERS: 'approvers:\n  - zhangsan\n',
        'ops/transformer/OWNERS': 'approvers:\n  - lisi_ops\n',
      },
    })
    const loadedV2 = await loader.load({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      targetBranchCommitSha: MASTER_SHA_V2,
      reader: new ForgeProtectedBaselineReader(fakeForgeV2),
      ownersCandidatePaths: candidateOwners,
    })
    activeCompiled = loadedV2.policy
    expect(upstreamPolicyRef.version).toBe(versionBefore)
    expect(upstreamPolicyRef.revalidate(ticket.mandate)).toBe(true)

    // 1d. Revoking `lisi_ops` maintainer status immediately causes `revalidate(ticket.mandate)` to return false!
    roles.set('lisi_ops', 'contributor')
    expect(upstreamPolicyRef.revalidate(ticket.mandate)).toBe(false)
  })

  it('executes only admitted deliveries and reserves capacity for delegations and takeover', async () => {
    const { policy } = await new PolicySourceLoader('repo-strict').load({
      repoKey: 'atomgit:cann/ops-nn', targetBranch: 'master', targetBranchCommitSha: MASTER_SHA_V1,
    })
    const recorded: string[] = []
    const dispatcher = new PriorityIngressDispatcher({
      publicEvalMaxQueueSize: 1, onRecordOnly: entry => recorded.push(entry.reasonCode),
    })
    const event = (id: string) => ({
      deliveryId: id,
      object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'pr', nativeId: id },
      actor: { login: 'alice', isHuman: true, platformRole: 'contributor' },
      addressedToAgent: false, boundTickets: [],
    } as const)
    const calls: string[] = []
    let release!: () => void
    const wait = new Promise<void>(done => { release = done })
    const slow = ['1', '2', '3', '4', '5'].map(id => dispatcher.run(policy, event(id), async () => {
      calls.push(id)
      await wait
      return true
    }))
    const denied = async () => { throw new Error('unexpected delivery') }
    expect(await dispatcher.run(policy, event('6'), denied)).toBe(false)
    expect(await dispatcher.run(policy, event('5'), denied)).toBe(false)
    const maintainer = { login: 'maint', isHuman: true, platformRole: 'admin' } as const
    const delegation = dispatcher.run(policy, {
      ...event('7'), actor: maintainer, commandIntent: 'delegate_explain', addressedToAgent: true,
    }, async () => { calls.push('7'); await wait; return true })
    await dispatcher.run(policy, {
      ...event('8'), actor: maintainer, commandIntent: 'takeover', addressedToAgent: true,
      boundTickets: [{ ticketId: 'GT-8', assignees: ['maint'], status: 'active' }],
    }, async () => { calls.push('8'); return true })
    expect(calls).toEqual(['1', '2', '3', '4', '7', '8'])
    release()
    await Promise.all([...slow, delegation])
    expect(calls.at(-1)).toBe('5')
    await expect(dispatcher.run(policy, event('9'), denied)).rejects.toThrow('unexpected delivery')
    expect(await dispatcher.run(policy, event('9'), async () => true)).toBe(true)
    expect(dispatcher.stats().publicEvalQueued).toBe(0)
    expect(await dispatcher.run(policy, {
      ...event('10'), actor: { login: '', isHuman: false, platformRole: 'bot' },
      object: { ...event('10').object, kind: 'ci_run' },
      boundTickets: [{ ticketId: 'GT-8', status: 'active', assignees: ['maint'] }],
    }, denied)).toBe(false)
    expect(recorded).toEqual(['PUBLIC_QUOTA_LOG_ONLY', 'TRUSTED_BOT_FACT_RECORDED'])
  })

  it('2. L2 PriorityIngressDispatcher: isolates preempt control commands from flood, enforces per-author round-robin, and degrades excess public traffic to Log-Only', async () => {
    const loader = new PolicySourceLoader('repo-strict')
    const { policy } = await loader.load({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      targetBranchCommitSha: MASTER_SHA_V1,
    })

    const dispatcher = new PriorityIngressDispatcher({
      committedMaxQueueSize: 2,
      publicEvalMaxQueueSize: 3,
      now: () => '2026-12-07T12:00:00.000Z',
    })

    // Bulk account submits 2 public PRs, newcomer submits 1 public PR, 4th public PR exceeds quota -> Log-Only!
    const subBulk1 = dispatcher.submit(policy, {
      deliveryId: 'd-bulk-1',
      object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'pr', nativeId: '101' },
      actor: { login: 'bulk_agent', isHuman: true, platformRole: 'contributor' },
      addressedToAgent: false,
      boundTickets: [],
    })
    const subBulk2 = dispatcher.submit(policy, {
      deliveryId: 'd-bulk-2',
      object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'pr', nativeId: '102' },
      actor: { login: 'bulk_agent', isHuman: true, platformRole: 'contributor' },
      addressedToAgent: false,
      boundTickets: [],
    })
    const subAlice = dispatcher.submit(policy, {
      deliveryId: 'd-alice-1',
      object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'pr', nativeId: '103' },
      actor: { login: 'alice_newcomer', isHuman: true, platformRole: 'contributor' },
      addressedToAgent: false,
      boundTickets: [],
    })
    const subOverflow = dispatcher.submit(policy, {
      deliveryId: 'd-overflow-4',
      object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'pr', nativeId: '104' },
      actor: { login: 'bulk_agent', isHuman: true, platformRole: 'contributor' },
      addressedToAgent: false,
      boundTickets: [],
    })

    expect(subBulk1.decision.verdict).toBe('allow')
    expect(subBulk2.decision.verdict).toBe('allow')
    expect(subAlice.decision.verdict).toBe('allow')
    expect(subOverflow.decision.verdict).toBe('log_only')
    expect(dispatcher.logOnlyRecords()).toHaveLength(1)
    expect(dispatcher.logOnlyRecords()[0]?.object.nativeId).toBe('104')

    // Duplicate deliveryId is rejected idempotently
    expect(
      dispatcher.submit(policy, {
        deliveryId: 'd-alice-1',
        object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'pr', nativeId: '103' },
        actor: { login: 'alice_newcomer', isHuman: true, platformRole: 'contributor' },
        addressedToAgent: false,
        boundTickets: [],
      }).duplicate,
    ).toBe(true)

    // Now an explicit committed delegation AND a maintainer `takeover` command arrive AFTER public flood!
    dispatcher.submit(policy, {
      deliveryId: 'd-commit-1',
      object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'issue', nativeId: '42' },
      actor: { login: 'cann_maint', isHuman: true, platformRole: 'maintainer' },
      commandIntent: 'delegate_explain',
      addressedToAgent: true,
      boundTickets: [],
    })
    dispatcher.submit(policy, {
      deliveryId: 'd-preempt-takeover',
      object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'pr', nativeId: '42' },
      actor: { login: 'cann_admin', isHuman: true, platformRole: 'admin' },
      commandIntent: 'takeover',
      addressedToAgent: true,
      boundTickets: [{ ticketId: 'GT-42', status: 'active', assignees: ['cann_admin'] }],
    })

    // Dequeue order MUST strictly be:
    // 1st: preempt (`d-preempt-takeover`)
    // 2nd: committed (`d-commit-1`)
    // 3rd: public round-robin actor 1 (`d-bulk-1`)
    // 4th: public round-robin actor 2 (`d-alice-1` -- NOT starved behind `d-bulk-2`!)
    // 5th: public round-robin actor 1 remaining (`d-bulk-2`)
    const drainedIds: string[] = []
    let next = dispatcher.dequeueNext()
    while (next) {
      drainedIds.push(next.event.deliveryId)
      next = dispatcher.dequeueNext()
    }
    expect(drainedIds).toEqual([
      'd-preempt-takeover',
      'd-commit-1',
      'd-bulk-1',
      'd-alice-1',
      'd-bulk-2',
    ])
  })

  it('3. L4/L5 PolicyGatedForge inside real ForgeRegistry: enforces shadow zero-post, draft + fallback routing, Hypothesis!=Decision close block, freshness re-read, and runtime circuit breaker', async () => {
    const innerForge = new RecordingFakeForge({
      [MASTER_SHA_V1]: {
        '.community-workflow/policy.yaml': `
version: 1
admission:
  owners_files:
    - OWNERS
egress:
  scenarios:
    issue_auto_response: shadow
    issue_missing_info: draft
    reviewer_recommendation: auto
    pr_ci_diagnosis: auto
  attention:
    max_pending_per_maintainer: 5
    module_fallbacks:
      "*":
        - backup_reviewer
`,
        OWNERS: 'approvers:\n  - busy_owner\n',
      },
    })

    const loader = new PolicySourceLoader('repo-strict')
    const { policy } = await loader.load({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      targetBranchCommitSha: MASTER_SHA_V1,
      reader: new ForgeProtectedBaselineReader(innerForge),
      ownersCandidatePaths: ['OWNERS'],
    })

    const circuit = new InMemoryCircuitBreaker()
    let actorStillAuthorized = true
    let ticketTakenOver = false

    const gatedForge = new PolicyGatedForge(innerForge, {
      getCompiledPolicy: () => policy,
      circuitBreaker: circuit,
      verifyLiveActorPermission: async (_actor, _highRisk) => ({
        stillAuthorized: actorStillAuthorized,
        checkedAt: '2026-12-07T12:30:00.000Z',
        freshnessTtlMs: 0,
      }),
      isTicketFrozenOrTakenOver: () => ticketTakenOver,
      getMaintainerPendingCounts: () => ({ busy_owner: 5, backup_reviewer: 1 }),
      getAuthorizedRepoCollaborators: () => new Set(['busy_owner', 'backup_reviewer']),
      isCommentSupersededOnFreshReread: ({ latestComments }) =>
        latestComments.some(c => c.actor === 'cann-robot' && c.text.includes('CI failure already diagnosed')),
    })

    // Assign into DSH-SA compatible `GatedForgeRegistry`!
    const upstreamForgeCheck: SaForgeLike = gatedForge
    const registry = new GatedForgeRegistry({ gitcode: () => upstreamForgeCheck })
    const forge = registry.require('gitcode')

    // 3a. `shadow` mode (`issue_auto_response`): `issue-verify` posts comment & `confirmed` label -> ZERO calls to innerForge, recorded in shadowLedger!
    await forge.comment(
      105,
      '### Issue 有效性验证与归因分析\n- **初步验证建议（AI Hypothesis）**：已确认有效\n<!-- dsh-superagent-issue-verify -->',
      false,
    )
    await forge.setLabels(105, 'confirmed', '', undefined, false)

    expect(innerForge.postedComments).toHaveLength(0)
    expect(innerForge.appliedLabels).toHaveLength(0)
    expect(gatedForge.shadowLedger).toHaveLength(2)
    expect(gatedForge.shadowLedger[0]?.scenarioId).toBe('issue_auto_response')

    // 3b. `draft` mode (`issue_missing_info`): `issue-check` posts missing-info prompt -> held in `draftQueue`, escalated from overloaded `busy_owner` (5/5) to `backup_reviewer`!
    await forge.comment(
      106,
      '请补充 CANN 版本号与 NPU 型号。\n<!-- dsh-superagent-issue-check -->',
      false,
    )
    expect(innerForge.postedComments).toHaveLength(0)
    expect(gatedForge.draftQueue).toHaveLength(1)
    expect(gatedForge.draftQueue[0]?.routedMaintainers).toEqual(['backup_reviewer'])

    // 3c. `Hypothesis != Decision` guardrail: un-scoped proactive `intake-dedup` tries to auto-close Issue #107 -> blocked by Gate ③ (`inferred` mandate cannot close/merge)!
    await expect(forge.closeIssue(107, 'not_planned')).rejects.toThrowError(EgressInterceptedError)
    expect(innerForge.closedIssues).toHaveLength(0)
    expect(gatedForge.interceptLedger[0]?.trace.reasonCode).toBe('INFERRED_MANDATE_CLOSE_OR_MERGE_FORBIDDEN')

    // When an explicit human maintainer mandate is scoped via `withScope`, `closeIssue` succeeds!
    const explicitMandate: GoalMandateDraft = {
      actorLogin: 'busy_owner',
      strength: 'explicit',
      allowedActions: ['read_analyze', 'post_comment', 'manage_labels_assignees', 'write_protected_or_bot_branch'],
      pinnedSnapshot: policy.snapshot,
    }
    await gatedForge.withScope({ ticketId: 'GT-107', mandate: explicitMandate }, async () => {
      await forge.closeIssue(107, 'completed')
    })
    expect(innerForge.closedIssues).toEqual([{ number: 107, reason: 'completed' }])

    // 3d. Attention quota routing on `addAssignee` (`reviewer_recommendation: auto`): `busy_owner` is at 5/5 capacity -> escalates assignee on host to `backup_reviewer`!
    await forge.addAssignee(201, 'busy_owner', true)
    expect(innerForge.assignedUsers).toEqual([{ number: 201, login: 'backup_reviewer', pull: true }])

    // 3e. Pre-send freshness re-read (`pr_ci_diagnosis: auto`):
    // First, thread PR #202 already has a `cann-robot` diagnosis comment -> suppressed by freshness re-read!
    innerForge.threadComments.set('pr:202', [
      { id: 1, actor: 'cann-robot', text: 'CI failure already diagnosed by cann-robot' },
    ])
    await forge.comment(202, 'CI 失败定界分析\n<!-- dsh-superagent-ci-doctor -->', true)
    expect(innerForge.postedComments).toHaveLength(0)
    expect(gatedForge.freshnessSuppressedCount.total).toBe(1)

    // On PR #203 (open, not yet answered), `auto` comment goes out cleanly!
    await forge.comment(203, 'CI 失败定界分析\n<!-- dsh-superagent-ci-doctor -->', true)
    expect(innerForge.postedComments).toHaveLength(1)
    expect(innerForge.postedComments[0]?.number).toBe(203)

    // 3f. Eval-L1 trips runtime one-way circuit breaker on `pr_ci_diagnosis` -> immediately downgrades next comment to `shadow` without touching policy.yaml!
    circuit.trip({
      targetKey: 'scenario:pr_ci_diagnosis',
      targetMode: 'shadow',
      trippedBy: 'eval_engine',
      reason: 'CI diagnosis override rate spiked above threshold',
    })
    await forge.comment(204, 'CI 失败定界分析\n<!-- dsh-superagent-ci-doctor -->', true)
    expect(innerForge.postedComments).toHaveLength(1) // still 1!
    expect(gatedForge.shadowLedger).toHaveLength(3)
    expect(gatedForge.shadowLedger[2]?.trace.circuitTripped).toBe(true)

    // 3g. TOCTOU revocation & human takeover interception on explicit mandate action:
    actorStillAuthorized = false
    await expect(
      gatedForge.withScope({ ticketId: 'GT-205', mandate: explicitMandate }, () => forge.merge(205, 'head_sha_205')),
    ).rejects.toThrowError(EgressInterceptedError)
    expect(innerForge.mergedPulls).toHaveLength(0)

    actorStillAuthorized = true
    ticketTakenOver = true
    await expect(
      gatedForge.withScope({ ticketId: 'GT-205', mandate: explicitMandate }, () => forge.merge(205, 'head_sha_205')),
    ).rejects.toThrowError(EgressInterceptedError)
    expect(innerForge.mergedPulls).toHaveLength(0)

    // 3h. Explicit human commands (`closeIssue('not_planned')`, `addAssignee`) MUST NOT be swallowed by proactive shadow/draft scenarios:
    ticketTakenOver = false
    await gatedForge.withScope({ ticketId: 'GT-206', mandate: explicitMandate }, async () => {
      await forge.closeIssue(206, 'not_planned')
      await forge.addAssignee(206, 'explicit_target_user', false)
    })
    expect(innerForge.closedIssues).toContainEqual({ number: 206, reason: 'not_planned' })
    expect(innerForge.assignedUsers).toContainEqual({ number: 206, login: 'explicit_target_user', pull: false })
  })
})
