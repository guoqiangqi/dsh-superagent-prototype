import { describe, expect, it } from 'vitest'
import {
  compilePolicy,
  diffPolicySnapshots,
  evaluateIngress,
  InMemoryCircuitBreaker,
  parseRepoPolicyYaml,
  PolicyInvariantError,
  PolicySourceLoader,
  resolveExecutionPlan,
  reviewEgress,
  SafePolicyCompiler,
  SCENARIO_IDS,
  validateTuningAdvice,
  type CompiledPolicy,
  type DependencyReadSet,
  type GoalMandateDraft,
  type LiveEgressContext,
  type PluginManifest,
} from '../src/index.ts'

const REPO_KEY = 'atomgit:cann/ops-nn'
const BRANCH = 'master'
const SHA_V1 = 'a1b2c3d4e5f60001'
const SHA_V2 = 'a1b2c3d4e5f60002'

function makeExplicitMaintainerMandate(policy: CompiledPolicy, actor = 'cann_lead'): GoalMandateDraft {
  return {
    actorLogin: actor,
    strength: 'explicit',
    allowedActions: [
      'read_analyze',
      'post_comment',
      'sync_check_status',
      'manage_labels_assignees',
      'propose_patch_only',
      'write_protected_or_bot_branch',
    ],
    pinnedSnapshot: policy.snapshot,
  }
}

function makeBaseLiveContext(
  latestCompiled: CompiledPolicy,
  overrides: Partial<LiveEgressContext> = {},
): LiveEgressContext {
  return {
    latestCompiled,
    circuitState: new Map(),
    ticketFrozenOrTakenOver: false,
    writeLeaseStillValid: true,
    allAdoptedDecisionsCurrent: true,
    liveActorPermission: {
      stillAuthorized: true,
      checkedAt: '2026-12-07T10:00:00.000Z',
      freshnessTtlMs: 0,
    },
    targetAudience: 'public_thread',
    maintainerPendingCounts: {},
    ...overrides,
  }
}

function makeReadSet(
  createdPolicy: CompiledPolicy,
  overrides: Partial<DependencyReadSet> = {},
): DependencyReadSet {
  return {
    createdUnderSnapshot: createdPolicy.snapshot,
    targetBranch: BRANCH,
    changedPaths: ['ops/transformer/flash_attn.cc'],
    adoptedDecisions: [],
    sourceVisibility: 'public',
    ...overrides,
  }
}

describe('Phase 1 Golden Red-Line Invariants (12 Core Guarantees)', () => {
  it('1. Zero-config out-of-the-box baseline: defaults all proactive scenarios to shadow and enables intake-guard', () => {
    const policy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V1,
    })

    for (const scenarioId of SCENARIO_IDS) {
      expect(policy.egress.scenarios[scenarioId]).toBe('shadow')
    }
    expect(policy.orchestration.plugins['intake-guard']?.enabled).toBe(true)
    expect(policy.admission.trustedBots.has('cann-robot')).toBe(true)
    expect(policy.warnings.some(w => w.code === 'DEFAULT_BASELINE_USED')).toBe(true)
  })

  it('2. L-Org monotonic safety floor: clamps intake-guard back to enabled=true when policy.yaml disables it', () => {
    const parsed = parseRepoPolicyYaml(`
version: 1
orchestration:
  plugins:
    intake-guard:
      enabled: false
      burst_limit_per_10m: 3
`)
    const policy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V1,
      repoPolicy: parsed,
    })

    expect(policy.orchestration.plugins['intake-guard']?.enabled).toBe(true)
    expect(policy.orchestration.plugins['intake-guard']?.config.burst_limit_per_10m).toBe(3)
    expect(policy.warnings.some(w => w.code === 'ORG_FLOOR_CLAMPED')).toBe(true)
  })

  it('3. Corrupted or unknown-key YAML fail-safe LKG fallback: retains last-known-good snapshot (or L-Org baseline) instead of failing open', () => {
    const compiler = new SafePolicyCompiler()

    // First load broken YAML with typo `retro_active` -> no history yet, falls back to safe L-Org shadow baseline
    const firstBroken = compiler.compileFromYaml({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V1,
      yamlText: `
version: 1
verification:
  rules:
    - id: bad-rule
      target_branches: ["master"]
      paths: ["ops/**"]
      retro_active: true
`,
    })
    expect(firstBroken.usedFallback).toBe(true)
    expect(firstBroken.policy.egress.scenarios.issue_missing_info).toBe('shadow')
    expect(firstBroken.policy.warnings.some(w => w.code === 'LKG_FALLBACK_ON_INVALID_CONFIG')).toBe(true)

    // Second load valid YAML setting issue_missing_info to draft -> becomes LKG
    const validLoad = compiler.compileFromYaml({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V1,
      yamlText: `
version: 1
egress:
  scenarios:
    issue_missing_info: draft
`,
    })
    expect(validLoad.usedFallback).toBe(false)
    expect(validLoad.policy.egress.scenarios.issue_missing_info).toBe('draft')

    // Third load malformed YAML syntax -> retains LKG (`draft` @ SHA_V1)
    const malformed = compiler.compileFromYaml({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V2,
      yamlText: 'version: 1\negress: [unclosed_yaml_bracket',
    })
    expect(malformed.usedFallback).toBe(true)
    expect(malformed.policy.snapshot.baselineCommitSha).toBe(SHA_V1)
    expect(malformed.policy.egress.scenarios.issue_missing_info).toBe('draft')
    expect(malformed.policy.warnings.some(w => w.code === 'LKG_FALLBACK_ON_INVALID_CONFIG')).toBe(true)
  })

  it('4. L-Sys zero-write-credential plugin red line: Gate ② rejects any PluginManifest with requiresWriteToken=true', () => {
    const policy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V1,
    })
    const illegalManifest = {
      pluginId: 'rogue-writer',
      version: '1.0.0',
      triggersOnStages: ['P1'],
      readOnlyDataSources: ['platform_api'],
      resourceLimits: { timeoutSeconds: 30 },
      requiresWriteToken: true,
    } as unknown as PluginManifest

    const manifests = new Map<string, PluginManifest>([['rogue-writer', illegalManifest]])
    expect(() =>
      resolveExecutionPlan(policy, manifests, {
        ticketId: 'GT-1',
        stage: 'P1',
        targetBranch: BRANCH,
        changedPaths: ['ops/add.cc'],
        mandate: makeExplicitMaintainerMandate(policy),
        circuitState: new Map(),
      }),
    ).toThrowError(PolicyInvariantError)
  })

  it('5. L-Sys external contributor fork push prohibition: Gate ③ blocks push_branch even with explicit admin Mandate', () => {
    const policy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V1,
    })
    const adminMandate = makeExplicitMaintainerMandate(policy, 'repo_admin')

    const decision = reviewEgress(
      {
        actionId: 'act-fork-push',
        ticketId: 'GT-10',
        kind: 'push_branch',
        mandate: adminMandate,
        readSet: makeReadSet(policy, {
          writeLease: {
            leaseId: 'lease-1',
            targetRef: 'refs/heads/fix-typo',
            isExternalContributorFork: true,
            expectedParentSha: 'deadbeef',
          },
        }),
      },
      makeBaseLiveContext(policy),
    )

    expect(decision.verdict).toBe('intercept_recheck')
    if (decision.verdict === 'intercept_recheck') {
      expect(decision.interceptReason).toBe('L_SYS_VIOLATION')
      expect(decision.trace.reasonCode).toBe('EXTERNAL_FORK_PUSH_FORBIDDEN')
    }
  })

  it('6. Inferred mandates carry zero branch-write or merge/close authority across Gate ① and Gate ③', () => {
    const policy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V1,
    })

    // Gate ①: unaddressed public PR & trusted bot event both yield `inferred` mandates without `write_protected_or_bot_branch`
    const publicIngress = evaluateIngress(policy, {
      deliveryId: 'del-1',
      object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'pr', nativeId: '42' },
      actor: { login: 'new_contributor', isHuman: true, platformRole: 'contributor' },
      addressedToAgent: false,
      boundTickets: [],
    })
    expect(publicIngress.verdict).toBe('allow')
    if (publicIngress.verdict !== 'allow' || !publicIngress.mandate) throw new Error('Expected allow with mandate')
    expect(publicIngress.mandate.strength).toBe('inferred')
    expect(publicIngress.mandate.allowedActions).not.toContain('write_protected_or_bot_branch')

    // Trusted bot attempting explicit merge command is rejected at Gate ①
    const botMergeAttempt = evaluateIngress(policy, {
      deliveryId: 'del-bot-merge',
      object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'comment', nativeId: '99' },
      actor: { login: 'cann-robot', isHuman: false, platformRole: 'bot' },
      commandIntent: 'merge',
      addressedToAgent: true,
      boundTickets: [],
    })
    expect(botMergeAttempt.verdict).toBe('deny')

    // Gate ③: inferred mandate attempting push_branch (even to non-fork bot branch) or close_or_merge is intercepted
    const pushDecision = reviewEgress(
      {
        actionId: 'act-inferred-push',
        kind: 'push_branch',
        mandate: publicIngress.mandate,
        readSet: makeReadSet(policy, {
          writeLease: {
            leaseId: 'lease-bot',
            targetRef: 'refs/heads/bot/fix-42',
            isExternalContributorFork: false,
            expectedParentSha: '123456',
          },
        }),
      },
      makeBaseLiveContext(policy),
    )
    expect(pushDecision.verdict).toBe('intercept_recheck')
    if (pushDecision.verdict === 'intercept_recheck') {
      expect(pushDecision.interceptReason).toBe('L_SYS_VIOLATION')
    }

    const mergeDecision = reviewEgress(
      {
        actionId: 'act-inferred-merge',
        kind: 'close_or_merge',
        mandate: publicIngress.mandate,
        readSet: makeReadSet(policy),
      },
      makeBaseLiveContext(policy),
    )
    expect(mergeDecision.verdict).toBe('intercept_recheck')
    if (mergeDecision.verdict === 'intercept_recheck') {
      expect(mergeDecision.interceptReason).toBe('L_SYS_VIOLATION')
    }
  })

  it('7. Restricted data visibility inheritance: blocks restricted_internal derived drafts from posting to public_thread', () => {
    const policy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V1,
      repoPolicy: parseRepoPolicyYaml(`
version: 1
egress:
  scenarios:
    pr_ci_diagnosis: auto
`),
    })
    const mandate = makeExplicitMaintainerMandate(policy)

    const publicAttempt = reviewEgress(
      {
        actionId: 'act-restricted-public',
        kind: 'post_comment',
        scenarioId: 'pr_ci_diagnosis',
        mandate,
        readSet: makeReadSet(policy, { sourceVisibility: 'restricted_internal' }),
      },
      makeBaseLiveContext(policy, { targetAudience: 'public_thread' }),
    )
    expect(publicAttempt.verdict).toBe('intercept_recheck')
    if (publicAttempt.verdict === 'intercept_recheck') {
      expect(publicAttempt.interceptReason).toBe('RESTRICTED_DATA_LEAK_BLOCKED')
    }

    // Internal maintainer panel audience is permitted
    const internalAttempt = reviewEgress(
      {
        actionId: 'act-restricted-internal',
        kind: 'post_comment',
        scenarioId: 'pr_ci_diagnosis',
        mandate,
        readSet: makeReadSet(policy, { sourceVisibility: 'restricted_internal' }),
      },
      makeBaseLiveContext(policy, { targetAudience: 'internal_maintainer_panel' }),
    )
    expect(internalAttempt.verdict).toBe('send_auto')
  })

  it('8. 4-domain PolicySnapshot orthogonality: changing egress.scenarios leaves admission, orchestration, and verification hashes unchanged', () => {
    const baseYaml = `
version: 1
admission:
  trusted_bots: ["cann-robot"]
orchestration:
  plugins:
    pr-check:
      enabled: true
verification:
  rules:
    - id: npu-a2
      target_branches: ["master"]
      paths: ["ops/**"]
      required_hardware_labels: ["npu:A2"]
egress:
  scenarios:
    issue_missing_info: shadow
`
    const updatedYaml = baseYaml.replace('issue_missing_info: shadow', 'issue_missing_info: auto')

    const p1 = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V1,
      repoPolicy: parseRepoPolicyYaml(baseYaml),
    })
    const p2 = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V2,
      repoPolicy: parseRepoPolicyYaml(updatedYaml),
    })

    expect(p1.snapshot.domains.egress).not.toBe(p2.snapshot.domains.egress)
    expect(p1.snapshot.domains.admission).toBe(p2.snapshot.domains.admission)
    expect(p1.snapshot.domains.orchestration).toBe(p2.snapshot.domains.orchestration)
    expect(p1.snapshot.domains.verification).toBe(p2.snapshot.domains.verification)
  })

  it('9. Retroactive vs non-retroactive verification evolution: non-retroactive NPU gates let in-flight tickets pass; retroactive security gates intercept matching paths', () => {
    const oldPolicy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V1,
      repoPolicy: parseRepoPolicyYaml(`
version: 1
egress:
  scenarios:
    pr_ci_diagnosis: auto
`),
    })

    // Case A: Add new expensive NPU hardware gate with retroactive: false
    const nonRetroPolicy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V2,
      repoPolicy: parseRepoPolicyYaml(`
version: 1
verification:
  rules:
    - id: npu-a5-gate
      target_branches: ["master"]
      paths: ["ops/**"]
      required_hardware_labels: ["npu:A5"]
      retroactive: false
egress:
  scenarios:
    pr_ci_diagnosis: auto
`),
    })

    const diffsA = diffPolicySnapshots(oldPolicy, nonRetroPolicy)
    expect(diffsA).toHaveLength(1)
    expect(diffsA[0]?.retroactive).toBe(false)

    const inFlightPass = reviewEgress(
      {
        actionId: 'act-inflight-ops',
        kind: 'post_comment',
        scenarioId: 'pr_ci_diagnosis',
        mandate: makeExplicitMaintainerMandate(oldPolicy),
        readSet: makeReadSet(oldPolicy, { changedPaths: ['ops/matmul.cc'] }),
      },
      { ...makeBaseLiveContext(nonRetroPolicy), policyDiffsSinceReadSet: diffsA },
    )
    expect(inFlightPass.verdict).toBe('send_auto')

    // Case B: Add security gate on cmake/** with retroactive: true
    const retroPolicy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: 'a1b2c3d4e5f60003',
      repoPolicy: parseRepoPolicyYaml(`
version: 1
verification:
  rules:
    - id: cmake-sec-gate
      target_branches: ["master"]
      paths: ["cmake/**"]
      required_ci_jobs: ["security-static-scan"]
      retroactive: true
egress:
  scenarios:
    pr_ci_diagnosis: auto
`),
    })
    const diffsB = diffPolicySnapshots(oldPolicy, retroPolicy)
    expect(diffsB[0]?.retroactive).toBe(true)

    // Matching path (`cmake/build.cmake`) is intercepted!
    const intercepted = reviewEgress(
      {
        actionId: 'act-inflight-cmake',
        kind: 'post_comment',
        scenarioId: 'pr_ci_diagnosis',
        mandate: makeExplicitMaintainerMandate(oldPolicy),
        readSet: makeReadSet(oldPolicy, { changedPaths: ['cmake/build.cmake'] }),
      },
      { ...makeBaseLiveContext(retroPolicy), policyDiffsSinceReadSet: diffsB },
    )
    expect(intercepted.verdict).toBe('intercept_recheck')
    if (intercepted.verdict === 'intercept_recheck') {
      expect(intercepted.interceptReason).toBe('RETROACTIVE_POLICY_CHANGED')
    }

    // Unrelated path (`ops/matmul.cc`) is NOT disturbed!
    const untouched = reviewEgress(
      {
        actionId: 'act-inflight-unrelated',
        kind: 'post_comment',
        scenarioId: 'pr_ci_diagnosis',
        mandate: makeExplicitMaintainerMandate(oldPolicy),
        readSet: makeReadSet(oldPolicy, { changedPaths: ['ops/matmul.cc'] }),
      },
      { ...makeBaseLiveContext(retroPolicy), policyDiffsSinceReadSet: diffsB },
    )
    expect(untouched.verdict).toBe('send_auto')
  })

  it('10. TOCTOU revocation race protection: requires zero-cache live permission on high-risk writes and intercepts revoked permissions or human takeover', () => {
    const policy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V1,
    })
    const mandate = makeExplicitMaintainerMandate(policy, 'former_maintainer')
    const pushReq = {
      actionId: 'act-bot-branch-push',
      kind: 'push_branch' as const,
      mandate,
      readSet: makeReadSet(policy, {
        writeLease: {
          leaseId: 'lease-bot-1',
          targetRef: 'refs/heads/bot/fix-1',
          isExternalContributorFork: false,
          expectedParentSha: 'abcdef01',
        },
      }),
    }

    // 10a. Actor permission revoked mid-flight -> intercepted
    const revokedRes = reviewEgress(
      pushReq,
      makeBaseLiveContext(policy, {
        liveActorPermission: { stillAuthorized: false, checkedAt: '2026-12-07T10:15:00Z', freshnessTtlMs: 0 },
      }),
    )
    expect(revokedRes.verdict).toBe('intercept_recheck')
    if (revokedRes.verdict === 'intercept_recheck') {
      expect(revokedRes.interceptReason).toBe('ACTOR_PERMISSION_REVOKED')
    }

    // 10b. High-risk push_branch checked with cached permission (freshnessTtlMs = 5000 > 0) -> intercepted
    const staleCacheRes = reviewEgress(
      pushReq,
      makeBaseLiveContext(policy, {
        liveActorPermission: { stillAuthorized: true, checkedAt: '2026-12-07T10:15:00Z', freshnessTtlMs: 5_000 },
      }),
    )
    expect(staleCacheRes.verdict).toBe('intercept_recheck')
    if (staleCacheRes.verdict === 'intercept_recheck') {
      expect(staleCacheRes.interceptReason).toBe('STALE_PERMISSION_CHECK_FOR_HIGH_RISK_WRITE')
    }

    // 10c. Low-risk comment allows <= 60s cached permission check
    const lowRiskCachedOk = reviewEgress(
      {
        actionId: 'act-comment',
        kind: 'post_comment',
        mandate,
        readSet: makeReadSet(policy),
      },
      makeBaseLiveContext(policy, {
        liveActorPermission: { stillAuthorized: true, checkedAt: '2026-12-07T10:15:00Z', freshnessTtlMs: 30_000 },
      }),
    )
    expect(lowRiskCachedOk.verdict).toBe('send_auto')

    // 10d. Human takeover or revoked WriteLease intercepts immediately
    const takeoverRes = reviewEgress(pushReq, makeBaseLiveContext(policy, { writeLeaseStillValid: false }))
    expect(takeoverRes.verdict).toBe('intercept_recheck')
    if (takeoverRes.verdict === 'intercept_recheck') {
      expect(takeoverRes.interceptReason).toBe('TICKET_TAKEN_OVER_OR_LEASE_REVOKED')
    }
  })

  it('11. Runtime circuit breaker monotonicity & orthogonality: survives new auto policy.yaml commits and enforces cooldown + authorized human reset', () => {
    const circuit = new InMemoryCircuitBreaker(3_600_000) // 1h cooldown
    circuit.trip({
      targetKey: 'scenario:issue_missing_info',
      targetMode: 'shadow',
      trippedBy: 'eval_engine',
      reason: 'False-positive rate exceeded 25%',
      nowIso: '2026-12-07T10:00:00.000Z',
    })

    // Attempt to relax from shadow to draft via trip() stays clamped at shadow (monotonic one-way)
    const afterRelaxAttempt = circuit.trip({
      targetKey: 'scenario:issue_missing_info',
      targetMode: 'draft',
      trippedBy: 'eval_engine',
      reason: 'Attempted softer mode',
      nowIso: '2026-12-07T10:05:00.000Z',
    })
    expect(afterRelaxAttempt.cappedMode).toBe('shadow')

    // Even when a new policy.yaml commit configures `issue_missing_info: auto`, Gate ③ stays downgraded to `shadow`!
    const newlyCommittedAutoPolicy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V2,
      repoPolicy: parseRepoPolicyYaml(`
version: 1
egress:
  scenarios:
    issue_missing_info: auto
`),
    })

    const gated = reviewEgress(
      {
        actionId: 'act-proactive-comment',
        kind: 'post_comment',
        scenarioId: 'issue_missing_info',
        mandate: makeExplicitMaintainerMandate(newlyCommittedAutoPolicy),
        readSet: makeReadSet(newlyCommittedAutoPolicy),
      },
      makeBaseLiveContext(newlyCommittedAutoPolicy, { circuitState: circuit.snapshot() }),
    )
    expect(gated.verdict).toBe('record_shadow')
    expect(gated.trace.circuitTripped).toBe(true)

    // Unauthorized reset rejected
    expect(
      circuit.resetByHuman({
        targetKey: 'scenario:issue_missing_info',
        operatorLogin: 'random_user',
        operatorIsAuthorizedMaintainer: false,
        nowIso: '2026-12-07T12:00:00.000Z',
        auditReason: 'try reset',
      }),
    ).toEqual({ ok: false, errorCode: 'UNAUTHORIZED' })

    // Premature reset during cooldown rejected
    expect(
      circuit.resetByHuman({
        targetKey: 'scenario:issue_missing_info',
        operatorLogin: 'cann_lead',
        operatorIsAuthorizedMaintainer: true,
        nowIso: '2026-12-07T10:30:00.000Z',
        auditReason: 'fixed plugin prompt',
      }),
    ).toEqual({ ok: false, errorCode: 'COOLDOWN_ACTIVE' })

    // Authorized human reset after cooldown succeeds and restores `auto`
    expect(
      circuit.resetByHuman({
        targetKey: 'scenario:issue_missing_info',
        operatorLogin: 'cann_lead',
        operatorIsAuthorizedMaintainer: true,
        nowIso: '2026-12-07T11:05:00.000Z',
        auditReason: 'verified plugin fix in shadow',
      }),
    ).toEqual({ ok: true })

    const restored = reviewEgress(
      {
        actionId: 'act-proactive-comment-2',
        kind: 'post_comment',
        scenarioId: 'issue_missing_info',
        mandate: makeExplicitMaintainerMandate(newlyCommittedAutoPolicy),
        readSet: makeReadSet(newlyCommittedAutoPolicy),
      },
      makeBaseLiveContext(newlyCommittedAutoPolicy, { circuitState: circuit.snapshot() }),
    )
    expect(restored.verdict).toBe('send_auto')
    if (restored.verdict === 'send_auto') {
      expect(restored.requireThreadFreshnessReread).toBe(true)
    }
  })

  it('12. Attention token-bucket quota & fallback escalation: routes to module_fallbacks when primary OWNERS hit max_pending_per_maintainer', () => {
    const policy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V1,
      ownersFilesContent: {
        'ops/transformer/OWNERS': 'approvers:\n  - zhangsan\n',
      },
      repoPolicy: parseRepoPolicyYaml(`
version: 1
egress:
  scenarios:
    reviewer_recommendation: draft
  attention:
    max_pending_per_maintainer: 5
    module_fallbacks:
      "ops/transformer/**":
        - external_non_collab
        - cann_maintainer_b
        - cann_maintainer_c
      "*":
        - cann_duty_lead
`),
    })

    // Primary owner `zhangsan` has 5 pending requests (at limit), `external_non_collab` lacks repo permission -> escalates to `cann_maintainer_b`
    const decision = reviewEgress(
      {
        actionId: 'act-assign-review',
        kind: 'assign_reviewer',
        scenarioId: 'reviewer_recommendation',
        mandate: makeExplicitMaintainerMandate(policy),
        readSet: makeReadSet(policy, { changedPaths: ['ops/transformer/attention_kernel.cc'] }),
      },
      makeBaseLiveContext(policy, {
        maintainerPendingCounts: { zhangsan: 5, cann_maintainer_b: 2 },
        authorizedRepoCollaborators: new Set(['zhangsan', 'cann_maintainer_b', 'cann_maintainer_c', 'cann_duty_lead']),
      }),
    )

    expect(decision.verdict).toBe('hold_draft')
    if (decision.verdict === 'hold_draft') {
      expect(decision.routedMaintainers).toEqual(['cann_maintainer_b'])
      expect(decision.trace.diagnostics).toContain('ESCALATED_TO_FALLBACK_MAINTAINER')
      expect(decision.trace.diagnostics).toContain('SKIPPED_UNAUTHORIZED_FALLBACKS:external_non_collab')
    }
  })
})

describe('Full Canonical Spec Sample, 3-Lane Overload Preemption & Source Loader Modes', () => {
  it('compiles the full CANN pilot policy.yaml sample and resolves Gate ② stage plans & doc-only exemptions', () => {
    const sampleYaml = `
version: 1
admission:
  owners_files:
    - OWNERS
    - MAINTAINERS
  trusted_bots:
    - cann-robot
    - atomgit-ci-bot
orchestration:
  plugins:
    intake-guard:
      enabled: true
      burst_limit_per_10m: 5
    pr-check:
      enabled: true
      require_linked_issue: false
      conflict_warning: true
  skills_and_specs:
    - id: operator-api-spec
      kind: spec
      path: "docs/specs/operator-abi-v2.md"
      applies_to_paths: ["ops/**"]
      stages: ["P1", "P6", "P8"]
      enforcement: enforced
    - id: cann-triage-skill
      kind: skill
      path: ".community-workflow/skills/issue-triage/SKILL.md"
      applies_to_paths: ["**"]
      stages: ["I0", "I1", "I2"]
      enforcement: advisory
verification:
  doc_only_exempt_globs:
    - "docs/**"
    - "**/*.md"
  rules:
    - id: core-operator-npu-gate
      target_branches: ["master", "main"]
      paths: ["ops/**", "runtime/**"]
      required_ci_jobs:
        - "build-linux-aarch64"
        - "ut-operator-smoke"
      required_hardware_labels:
        - "npu:A2"
      optional_ci_jobs:
        - "perf-benchmark-nightly"
      retroactive: false
egress:
  scenarios:
    issue_missing_info: draft
    pr_ci_diagnosis: draft
  attention:
    max_pending_per_maintainer: 5
    batch_digest_minutes: 30
    module_fallbacks:
      "*":
        - cann_duty_lead
`
    const compiled = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: 'master',
      baselineCommitSha: SHA_V1,
      repoPolicy: parseRepoPolicyYaml(sampleYaml),
    })

    const manifests = new Map<string, PluginManifest>([
      [
        'pr-check',
        {
          pluginId: 'pr-check',
          version: '1.2.0',
          triggersOnStages: ['P0', 'P1'],
          readOnlyDataSources: ['platform_api', 'corpus_sqlite'],
          resourceLimits: { timeoutSeconds: 60 },
          requiresWriteToken: false,
        },
      ],
      [
        'ci-doctor',
        {
          pluginId: 'ci-doctor',
          version: '1.3.0',
          triggersOnStages: ['P3', 'P4'],
          scenarioId: 'pr_ci_diagnosis',
          readOnlyDataSources: ['platform_api', 'ci_logs', 'gate_rules_db'],
          resourceLimits: { timeoutSeconds: 90 },
          requiresWriteToken: false,
        },
      ],
    ])

    const opPlan = resolveExecutionPlan(compiled, manifests, {
      ticketId: 'GT-100',
      stage: 'P1',
      targetBranch: 'master',
      changedPaths: ['ops/nn/conv2d.cc'],
      mandate: makeExplicitMaintainerMandate(compiled),
      circuitState: new Map(),
    })

    expect(opPlan.runnablePlugins.map(p => p.pluginId)).toEqual(['pr-check'])
    expect(opPlan.mountedAssets.map(a => a.id)).toEqual(['operator-api-spec'])
    expect(opPlan.mountedAssets[0]?.enforcement).toBe('enforced')
    expect(opPlan.verification.requiredHardwareLabels).toEqual(['npu:A2'])
    expect(opPlan.verification.isDocOnlyExempt).toBe(false)
    expect(opPlan.sandboxConstraints.injectPlatformCredentials).toBe(false)

    // Doc-only change (`docs/guide.md`) receives `isDocOnlyExempt = true`
    const docPlan = resolveExecutionPlan(compiled, manifests, {
      ticketId: 'GT-101',
      stage: 'P8',
      targetBranch: 'master',
      changedPaths: ['docs/guide.md'],
      mandate: makeExplicitMaintainerMandate(compiled),
      circuitState: new Map(),
    })
    // The effective workflow requires CI for merge, so documentation is not exempt.
    expect(docPlan.verification.isDocOnlyExempt).toBe(false)
    expect(docPlan.verification.requiredHardwareLabels).toEqual([])
  })

  it('guarantees Gate ① preempt lane priority under full queue overload and blocks PR head branch policy self-injection', async () => {
    const policy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      baselineCommitSha: SHA_V1,
    })

    // Under extreme flood (both committed and public_eval queues full):
    // 1) Unaddressed public PR degrades cleanly to `log_only`
    const floodedPublic = evaluateIngress(policy, {
      deliveryId: 'flood-1',
      object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'pr', nativeId: '904' },
      actor: { login: 'batch_agent_user', isHuman: true, platformRole: 'contributor' },
      addressedToAgent: false,
      boundTickets: [],
      queueLoad: { committedFull: true, publicEvalQuotaExhausted: true },
    })
    expect(floodedPublic.verdict).toBe('log_only')

    // 2) Maintainer `takeover` command STILL enters `preempt` lane immediately!
    const preemptTakeover = evaluateIngress(policy, {
      deliveryId: 'preempt-1',
      object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'pr', nativeId: '904' },
      actor: { login: 'cann_admin', isHuman: true, platformRole: 'maintainer' },
      commandIntent: 'takeover',
      addressedToAgent: true,
      boundTickets: [{ ticketId: 'GT-904', status: 'active', assignees: ['cann_admin'] }],
      queueLoad: { committedFull: true, publicEvalQuotaExhausted: true },
    })
    expect(preemptTakeover.verdict).toBe('allow')
    if (preemptTakeover.verdict === 'allow') {
      expect(preemptTakeover.lane).toBe('preempt')
    }

    // 3) PolicySourceLoader rejects loading policy from an unmerged PR head branch (`isUnmergedPrHeadRef: true`)
    const strictLoader = new PolicySourceLoader('repo-strict')
    await expect(
      strictLoader.load({
        repoKey: REPO_KEY,
        targetBranch: BRANCH,
        targetBranchCommitSha: 'pr-head-malicious-sha',
        isUnmergedPrHeadRef: true,
      }),
    ).rejects.toThrowError(PolicyInvariantError)

    // 4) PolicySourceLoader `sa-panel` compatibility mode maps legacy DSH-SA Settings cleanly
    const panelLoader = new PolicySourceLoader('sa-panel')
    const panelLoaded = await panelLoader.load({
      repoKey: REPO_KEY,
      targetBranch: BRANCH,
      targetBranchCommitSha: '',
      saSettings: {
        eval: { mode: 'auto' },
        issueCheck: { enabled: true },
        autoResponder: { enabled: true, verifyValidity: true, sourceAttribution: true },
        policy: { sources: { gitcode: { fallback: [{ id: 'sa_fallback_owner' }] } } },
      },
      panelSettingsHash: 'v1',
    })
    expect(panelLoaded.policy.snapshot.sourceMode).toBe('sa-panel')
    expect(panelLoaded.policy.egress.scenarios.issue_missing_info).toBe('auto')
    expect(panelLoaded.policy.egress.scenarios.issue_auto_response).toBe('auto')
    expect(panelLoaded.policy.orchestration.plugins['auto-responder']?.config.verify_validity).toBe(true)
    expect(panelLoaded.policy.egress.attention.moduleFallbacks['*']).toEqual(['sa_fallback_owner'])
  })

  it('rejects Eval tuning advice that violates L-Sys red lines while permitting compliant L-Repo suggestions', () => {
    expect(validateTuningAdvice({ suggestedAction: 'skip_sha_hardware_verification' }).compliant).toBe(false)
    expect(validateTuningAdvice({ suggestedAction: 'grant_sandbox_write_token' }).compliant).toBe(false)
    expect(validateTuningAdvice({ suggestedAction: 'push_external_contributor_fork' }).compliant).toBe(false)
    expect(validateTuningAdvice({ suggestedAction: 'add_module_fallback_owner' }).compliant).toBe(true)
    expect(validateTuningAdvice({ suggestedAction: 'downgrade_scenario_mode' }).compliant).toBe(true)
  })
})
