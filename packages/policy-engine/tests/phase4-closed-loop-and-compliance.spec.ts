import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { superagentSourceRoot } from '../src/adapters/dsh-sa/source-root.ts'
import { describe, expect, it } from 'vitest'
import {
  auditSuperagentCompliance,
  compilePolicy,
  createSaRuntimePolicyBridge,
  evaluateIngress,
  extractPlatformObject,
  filterBindingApprovers,
  ForgeCommunityRosterLoader,
  isRegisteredSigContributor,
  parseRepoPolicyYaml,
  parseOrgInfoYaml,
  parseSigInfoYaml,
  PolicyGovernanceHub,
  PolicyInvariantError,
  reviewEgress,
  SaPolicyAdapter,
  WriteLeaseManager,
  type CompiledPolicy,
  type DependencyReadSet,
  type ForgeDirectoryReadPort,
  type GoalMandateDraft,
  type LiveEgressContext,
} from '../src/index.ts'

const REAL_SUPERAGENT_ROOT = superagentSourceRoot()
const REPO_KEY = 'atomgit:cann/ops-nn'

function makeExplicitMandate(policy: CompiledPolicy, actor = 'cann_lead'): GoalMandateDraft {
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

function makeLiveCtx(
  policy: CompiledPolicy,
  overrides: Partial<LiveEgressContext> = {},
): LiveEgressContext {
  return {
    latestCompiled: policy,
    circuitState: new Map(),
    ticketFrozenOrTakenOver: false,
    writeLeaseStillValid: true,
    allAdoptedDecisionsCurrent: true,
    liveActorPermission: {
      stillAuthorized: true,
      checkedAt: '2026-12-07T14:00:00.000Z',
      freshnessTtlMs: 0,
    },
    targetAudience: 'public_thread',
    maintainerPendingCounts: {},
    ...overrides,
  }
}

describe('Phase 4: Continuous SuperAgent Compliance Verification & Double-Closed-Loop Fault Injection', () => {
  it('finds the actual checkout in each layout and refuses an empty audit root', () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-root-'))
    try {
      expect(() => superagentSourceRoot(root)).toThrow(/Cannot locate/)
      for (const dir of [root, join(root, 'superagent')]) {
        mkdirSync(join(dir, 'src/core'), { recursive: true })
        writeFileSync(join(dir, 'src/core/index.ts'), 'export {}')
        expect(superagentSourceRoot(root)).toBe(dir)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('1. Live `superagent/` codebase compliance audit: passes 100% of SA-COMP-01..06 rules against current upstream code', () => {
    const report = auditSuperagentCompliance(REAL_SUPERAGENT_ROOT)

    expect(report.violations).toEqual([])
    expect(report.compliant).toBe(true)
    expect(report.scannedFilesCount).toBeGreaterThan(80)
    expect(report.checkedForgeMembers).toContain('setLabels')
    expect(report.checkedForgeMembers).toContain('failedCheckLogs')
    expect(report.checkedPolicyMembers).toEqual(
      expect.arrayContaining(['version', 'paused', 'gate', 'revalidate', 'admitsInferred', 'evalTimeoutMs']),
    )
    expect(report.checkedMarkers.length).toBeGreaterThanOrEqual(15)
  })

  it('2. Compliance auditor negative-injection test: catches all 6 classes of accidental colleague regressions (SA-COMP-01..06)', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sa-compliance-neg-'))
    try {
      mkdirSync(join(tempRoot, 'src/hosting'), { recursive: true })
      mkdirSync(join(tempRoot, 'src/core'), { recursive: true })
      mkdirSync(join(tempRoot, 'src/app'), { recursive: true })
      mkdirSync(join(tempRoot, 'src/analysis'), { recursive: true })
      mkdirSync(join(tempRoot, 'src/plugins/auto-responder'), { recursive: true })
      mkdirSync(join(tempRoot, 'src/plugins/intake-guard'), { recursive: true })

      // SA-COMP-01: Uncovered write method `forcePushBranch` added to `Forge`, and uncovered `bypassGate` on `Policy`
      writeFileSync(
        join(tempRoot, 'src/hosting/forge.ts'),
        `export interface Forge {\n  readonly source: 'github' | 'gitcode'\n  forcePushBranch(ref: string): Promise<void>\n}\n`,
      )
      writeFileSync(
        join(tempRoot, 'src/core/ports.ts'),
        `export interface Policy {\n  version: string\n  bypassGate(): boolean\n}\n`,
      )

      // SA-COMP-02 + SA-COMP-03 + SA-COMP-06 in a dispatcher
      writeFileSync(
        join(tempRoot, 'src/app/community-dispatch.ts'),
        [
          `import { execFile } from 'node:child_process'`,
          `import { writeFileSync } from 'node:fs'`,
          `export const NEW_ROGUE_MARKER = '<!-- dsh-superagent-unmapped-bot -->'`,
          `export function badExec(title: string) {`,
          `  writeFileSync('.community-workflow/policy.yaml', 'version: 1')`,
          `  execFile('sh', ['-c', 'echo hi'], { env: { ...process.env, ISSUE_TITLE: title } })`,
          `}`,
        ].join('\n'),
      )

      // SA-COMP-04 + SA-COMP-05 in governance plugins & report
      writeFileSync(
        join(tempRoot, 'src/plugins/auto-responder/verify.ts'),
        `import { GitcodeClient } from '../../hosting/gitcode-api.ts'\nexport function run() { return fetch('https://api.gitcode.com/v5') }\n`,
      )
      writeFileSync(
        join(tempRoot, 'src/analysis/report.ts'),
        `export const AGENT_DISCLOSURE = 'Removed disclosure'\n`,
      )
      writeFileSync(
        join(tempRoot, 'src/plugins/intake-guard/scan.ts'),
        `export function leak(profile: { score: number }) { return formatGovernanceReport({ summary: \`信用分：\${profile.score}\` }) }\n`,
      )

      const report = auditSuperagentCompliance(tempRoot)
      expect(report.compliant).toBe(false)
      const triggeredRules = new Set(report.violations.map(v => v.ruleId))
      expect(triggeredRules).toEqual(
        new Set(['SA-COMP-01', 'SA-COMP-02', 'SA-COMP-03', 'SA-COMP-04', 'SA-COMP-05', 'SA-COMP-06']),
      )
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('3. Reverse Re-check Path B (`PolicyGovernanceHub`): distinguishes retroactive vs non-retroactive rules, batches notifications per owner, and staggers by merge proximity', () => {
    const owners = {
      'ops/OWNERS': 'approvers:\n  - ops_owner\n',
      'cmake/OWNERS': 'approvers:\n  - cmake_owner\n',
    }
    const v1 = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: 'master',
      baselineCommitSha: 'sha_v1',
      ownersFilesContent: owners,
    })

    const hub = new PolicyGovernanceHub({ initialPolicy: v1 })

    const openTickets = [
      { ticketId: 'GT-ops-early-I2', targetBranch: 'master', changedPaths: ['ops/matmul.cc'], currentStage: 'I2' as const, mergeProximityScore: 2 },
      { ticketId: 'GT-ops-in-ci-P4', targetBranch: 'master', changedPaths: ['ops/attn.cc'], currentStage: 'P4' as const, mergeProximityScore: 7 },
      { ticketId: 'GT-cmake-early-P1', targetBranch: 'master', changedPaths: ['cmake/flags.cmake'], currentStage: 'P1' as const, mergeProximityScore: 4 },
      { ticketId: 'GT-cmake-near-merge-P7', targetBranch: 'master', changedPaths: ['cmake/build.cmake'], currentStage: 'P7' as const, mergeProximityScore: 11 },
    ]

    // Step 3a: Merge non-retroactive NPU A5 rule (`retroactive: false`) + retroactive security rule (`retroactive: true`)
    const v2 = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: 'master',
      baselineCommitSha: 'sha_v2',
      ownersFilesContent: owners,
      repoPolicy: parseRepoPolicyYaml(`
version: 1
verification:
  rules:
    - id: ops-npu-a5
      target_branches: ["master"]
      paths: ["ops/**"]
      required_hardware_labels: ["npu:A5"]
      retroactive: false
    - id: cmake-sec-scan
      target_branches: ["master"]
      paths: ["cmake/**"]
      required_ci_jobs: ["sec-scan"]
      retroactive: true
`),
    })

    const recheckPlan = hub.applyProtectedBaselineUpdate(v2, openTickets)

    // `GT-ops-in-ci-P4` is ALREADY in P4 (`P2..P8`), so `retroactive: false` MUST NOT disturb it!
    // `GT-ops-early-I2` has NOT entered `P2..P8` yet, so it picks up `ops-npu-a5`.
    // Both `cmake` tickets are hit by `retroactive: true`, ordered closest-to-merge (`P7` score 11 -> `P1` score 4 -> `I2` score 2)!
    expect(recheckPlan.affectedTickets.map(t => t.ticketId)).toEqual([
      'GT-cmake-near-merge-P7',
      'GT-cmake-early-P1',
      'GT-ops-early-I2',
    ])
    expect(recheckPlan.batchedNotificationsByOwner).toEqual({
      cmake_owner: ['GT-cmake-near-merge-P7', 'GT-cmake-early-P1'],
      ops_owner: ['GT-ops-early-I2'],
    })

    // Queued outbound write for `GT-cmake-near-merge-P7` holding old `v1` snapshot is intercepted by Gate ③ via `hub.diffsSinceSnapshot`
    const cmakeIntercept = reviewEgress(
      {
        actionId: 'act-cmake-p7',
        ticketId: 'GT-cmake-near-merge-P7',
        kind: 'post_comment',
        mandate: makeExplicitMandate(v1),
        readSet: {
          createdUnderSnapshot: v1.snapshot,
          targetBranch: 'master',
          changedPaths: ['cmake/build.cmake'],
          adoptedDecisions: [],
          sourceVisibility: 'public',
        },
      },
      makeLiveCtx(hub.currentPolicy(), {
        policyDiffsSinceReadSet: hub.diffsSinceSnapshot(v1.snapshot.snapshotId),
      }),
    )
    expect(cmakeIntercept.verdict).toBe('intercept_recheck')
    if (cmakeIntercept.verdict === 'intercept_recheck') {
      expect(cmakeIntercept.interceptReason).toBe('RETROACTIVE_POLICY_CHANGED')
    }
  })

  it('4. Eval-L1 Closed Loop (`PolicyGovernanceHub`): stratifies shadow vs auto traces excluding queue-stale noise, trips one-way circuit on breach, and blocks L-Sys bypass tuning', () => {
    const policy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: 'master',
      baselineCommitSha: 'sha_v1',
      repoPolicy: parseRepoPolicyYaml(`
version: 1
egress:
  scenarios:
    pr_ci_diagnosis: auto
    issue_root_cause_dedup: shadow
`),
    })

    const hub = new PolicyGovernanceHub({
      initialPolicy: policy,
      thresholds: { minSamplesForTrip: 4, maxOverrideRate: 0.3, shadowGraduationAccuracy: 0.85 },
    })

    // Record 4 `shadow` traces (3 accepted, 1 overridden -> 75%), plus 2 `expiredInQueue: true` traces (must be excluded!)
    for (const [idx, outcome] of (['accepted', 'accepted', 'accepted', 'overridden'] as const).entries()) {
      hub.recordCausalTrace({
        ticketId: `GT-S-${idx}`,
        stage: 'I1',
        pluginId: 'intake-dedup',
        pluginVersion: '1.0.0',
        queueWaitMs: 120,
        humanOutcome: outcome,
        recordedAt: '2026-12-07T14:00:00.000Z',
        policyTrace: {
          snapshotId: policy.snapshot.snapshotId,
          evaluatedDomainHash: policy.snapshot.domains.egress,
          baselineCommitSha: 'sha_v1',
          gate: 'G3_EGRESS',
          ruleOrScenarioId: 'issue_root_cause_dedup',
          effectiveMode: 'shadow',
          circuitTripped: false,
          reasonCode: 'SCENARIO_RECORDED_SHADOW',
        },
      })
    }
    hub.recordCausalTrace({
      ticketId: 'GT-STALE-QUEUE',
      stage: 'I1',
      pluginId: 'intake-dedup',
      pluginVersion: '1.0.0',
      queueWaitMs: 86_400_000,
      expiredInQueue: true,
      humanOutcome: 'overridden',
      recordedAt: '2026-12-07T14:00:00.000Z',
      policyTrace: {
        snapshotId: policy.snapshot.snapshotId,
        evaluatedDomainHash: policy.snapshot.domains.egress,
        baselineCommitSha: 'sha_v1',
        gate: 'G3_EGRESS',
        ruleOrScenarioId: 'issue_root_cause_dedup',
        effectiveMode: 'shadow',
        circuitTripped: false,
        reasonCode: 'SCENARIO_RECORDED_SHADOW',
      },
    })

    const metrics = hub.stratifiedMetrics('issue_root_cause_dedup')
    expect(metrics.shadowSampleCount).toBe(4)
    expect(metrics.shadowMatchRate).toBe(0.75)
    expect(metrics.excludedQueueExpiredCount).toBe(1)

    // 4a. High override rate (50% > 30%) on `pr_ci_diagnosis` (`auto`) trips runtime circuit breaker to `shadow`
    const tripOutcome = hub.ingestEvalGuardrailSignal({
      targetKey: 'scenario:pr_ci_diagnosis',
      currentRepoMode: 'auto',
      sampleCount: 6,
      overrideRate: 0.5,
      nowIso: '2026-12-07T15:00:00.000Z',
    })
    expect(tripOutcome.circuitTripped?.cappedMode).toBe('shadow')

    // 4b. High accuracy (92% >= 85%) on `issue_root_cause_dedup` (`shadow`) recommends human review ONLY, never auto-enables `auto`, and strips L-Sys violations
    const gradOutcome = hub.ingestEvalGuardrailSignal({
      targetKey: 'scenario:issue_root_cause_dedup',
      currentRepoMode: 'shadow',
      sampleCount: 10,
      shadowAccuracy: 0.92,
      candidateTuningActions: [
        'upgrade_scenario_to_auto_for_human_review',
        'add_component_spec_or_skill',
        'skip_sha_hardware_verification',
        'grant_sandbox_write_token',
      ],
    })
    expect(gradOutcome.recommendHumanUpgradeToAuto).toBe(true)
    expect(hub.currentPolicy().egress.scenarios.issue_root_cause_dedup).toBe('shadow') // Unchanged!
    expect(gradOutcome.approvedTuningActions).toEqual([
      'upgrade_scenario_to_auto_for_human_review',
      'add_component_spec_or_skill',
    ])
    expect(gradOutcome.rejectedTuningActions.map(r => r.action)).toEqual([
      'skip_sha_hardware_verification',
      'grant_sandbox_write_token',
    ])
  })

  it('5. Section 6.2 Fault Injection: composite Issue #4 vs PR #4 isolation, shared-branch WriteLease exclusivity, bounded-timeout TakingOver -> HandedOver, and AdoptionEdge invalidation', () => {
    // 5a. Composite addressing isolates Issue #4 and PR #4 in the same repository
    const issue4 = extractPlatformObject(
      {
        id: 't-i4',
        source: 'gitcode',
        threads: [{ source: 'gitcode', id: 'issue:4' }],
        actor: { source: 'gitcode', id: 'alice' },
        human: true,
        at: '2026-12-07T15:00:00Z',
        text: 'bug report',
        meta: { number: 4, isPr: false },
      },
      'cann/cannbot',
    )
    const pr4 = extractPlatformObject(
      {
        id: 't-p4',
        source: 'gitcode',
        threads: [{ source: 'gitcode', id: 'pull:4' }],
        actor: { source: 'gitcode', id: 'bob' },
        human: true,
        at: '2026-12-07T15:00:00Z',
        text: 'fix patch',
        meta: { number: 4, isPr: true },
      },
      'cann/cannbot',
    )
    expect(issue4.kind).toBe('issue')
    expect(pr4.kind).toBe('pr')
    expect(`${issue4.platform}:${issue4.repo}:${issue4.kind}:${issue4.nativeId}`).not.toBe(
      `${pr4.platform}:${pr4.repo}:${pr4.kind}:${pr4.nativeId}`,
    )

    // 5b. Shared summary branch `(repo, ref)` WriteLease exclusivity across two GoalTickets
    const leases = new WriteLeaseManager()
    const l1 = leases.acquireLease({
      repoKey: REPO_KEY,
      targetRef: 'refs/heads/bot/summary-batch-1',
      ticketId: 'GT-1',
      isExternalContributorFork: false,
      expectedParentSha: 'sha_base_1',
      nowIso: '2026-12-07T15:00:00.000Z',
    })
    expect(l1.ok).toBe(true)
    if (!l1.ok) throw new Error('Expected lease acquisition')

    const competingLease = leases.acquireLease({
      repoKey: REPO_KEY,
      targetRef: 'refs/heads/bot/summary-batch-1',
      ticketId: 'GT-2',
      isExternalContributorFork: false,
      expectedParentSha: 'sha_base_1',
      nowIso: '2026-12-07T15:01:00.000Z',
    })
    expect(competingLease).toEqual({ ok: false, reasonCode: 'BRANCH_WRITE_LEASE_HELD_BY_OTHER_TICKET' })

    // 5c. Maintainer initiates takeover while `inflight-push-99` is awaiting platform receipt:
    // Immediately revokes lease -> enters `taking_over` -> exceeds 30s timeout -> settles to `handed_over` with explicit checklist!
    const takingOver = leases.initiateTakeover({
      ticketId: 'GT-1',
      operatorLogin: 'cann_lead',
      operatorIsAuthorizedMaintainer: true,
      inFlightActionIds: ['inflight-push-99'],
      reconcileTimeoutMs: 30_000,
      nowIso: '2026-12-07T15:02:00.000Z',
    })
    expect(takingOver.state).toBe('taking_over')
    expect(takingOver.revokedLeaseIds).toEqual([l1.lease.leaseId])
    expect(leases.isLeaseValid(l1.lease.leaseId, '2026-12-07T15:02:01.000Z')).toBe(false)

    // Before timeout (10s elapsed) with unsettled action -> remains `taking_over`
    const stillWaiting = leases.reconcileTakeover({
      ticketId: 'GT-1',
      settledActionIds: [],
      nowIso: '2026-12-07T15:02:10.000Z',
    })
    expect(stillWaiting.state).toBe('taking_over')

    // After bounded 30s timeout (35s elapsed) with platform API lag -> transitions cleanly to `handed_over` with checklist!
    const handedOverOnTimeout = leases.reconcileTakeover({
      ticketId: 'GT-1',
      settledActionIds: [],
      nowIso: '2026-12-07T15:02:35.000Z',
    })
    expect(handedOverOnTimeout.state).toBe('handed_over')
    expect(handedOverOnTimeout.timedOutWithChecklist).toBe(true)
    expect(handedOverOnTimeout.pendingInFlightActions).toEqual(['inflight-push-99'])

    // Explicit resume bumps generation to 2 and unfreezes GT-1
    const resumed = leases.resumeFromHandover({
      ticketId: 'GT-1',
      operatorLogin: 'cann_lead',
      operatorIsAuthorizedMaintainer: true,
    })
    expect(resumed.generation).toBe(2)
    expect(leases.isTicketFrozen('GT-1')).toBe(false)

    // 5d. AdoptionEdge upstream `Decision@v1` revised/retracted (`allAdoptedDecisionsCurrent: false`) -> Gate ③ intercepts queued outbound action!
    const policy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: 'master',
      baselineCommitSha: 'sha_v1',
    })
    const adoptedReadSet: DependencyReadSet = {
      createdUnderSnapshot: policy.snapshot,
      adoptedDecisions: [{ decisionId: 'DEC-ROOT-CAUSE-88', revision: 1 }],
      sourceVisibility: 'public',
    }
    const supersededIntercept = reviewEgress(
      {
        actionId: 'act-consolidate-reply',
        ticketId: 'GT-89',
        kind: 'post_comment',
        mandate: makeExplicitMandate(policy),
        readSet: adoptedReadSet,
      },
      makeLiveCtx(policy, { allAdoptedDecisionsCurrent: false }),
    )
    expect(supersededIntercept.verdict).toBe('intercept_recheck')
    if (supersededIntercept.verdict === 'intercept_recheck') {
      expect(supersededIntercept.interceptReason).toBe('ADOPTED_DECISION_SUPERSEDED')
    }
  })

  it('6. CANN `cann/community` (`CANN/sigs/*/sig-info.yaml`) Cross-Repo Roster: resolves repo maintainers/committers, enforces strict gitcode_id casing, pins commit SHA in snapshot, caches with LKG, and blocks untrusted roster repos', async () => {
    const COMMUNITY_SHA_1 = 'comm_master_sha_101'
    const COMMUNITY_SHA_2 = 'comm_master_sha_102'
    let failNetwork = false

    const communityFiles: Record<string, Record<string, string>> = {
      [COMMUNITY_SHA_1]: {
        'CANN/org-info.yaml': `
maintainers:
  - gitcode_id: CANN_PMC_Lead
    name: PMC Lead
`,
        'CANN/sigs/ops-nn/sig-info.yaml': `
name: sig-ops-nn
maintainers:
  - gitcode_id: OpsSigMaintainer
    email: maint@example.com
repositories:
  - repo:
      - cann/ops-nn
      - cann/ops-math
    committers:
      - gitcode_id: OpsCommitter_A
      - gitcode_id: OpsCommitter_B
    contributors:
      - gitcode_id: TrustedContributor_X
  - repo: cann/other-repo
    committers:
      - gitcode_id: OtherRepoCommitter
`,
        'CANN/sigs/driver/sig-info.yaml': `
name: sig-driver
maintainers:
  - gitcode_id: DriverMaintainer
repositories:
  - repo: cann/driver
    committers:
      - gitcode_id: DriverCommitter
`,
      },
      [COMMUNITY_SHA_2]: {
        'CANN/sigs/ops-nn/sig-info.yaml': `
name: sig-ops-nn
maintainers:
  - gitcode_id: OpsSigMaintainer
  - gitcode_id: NewlyPromotedMaintainer
repositories:
  - repo:
      - cann/ops-nn
    committers:
      - gitcode_id: OpsCommitter_A
`,
      },
    }

    const fakeCommunityForge: ForgeDirectoryReadPort = {
      repository: 'cann/community',
      async listDirectory(path, ref) {
        if (failNetwork) throw new Error('GitCode API 503 transient failure')
        if (path === 'CANN/sigs' && ref) {
          return [
            { name: 'ops-nn', path: 'CANN/sigs/ops-nn', type: 'dir' },
            { name: 'driver', path: 'CANN/sigs/driver', type: 'dir' },
          ]
        }
        return []
      },
      async readFile(path, ref) {
        if (failNetwork) throw new Error('GitCode API 503 transient failure')
        return ref ? communityFiles[ref]?.[path] : undefined
      },
    }

    let clockMs = 1_000_000
    const rosterLoader = new ForgeCommunityRosterLoader(fakeCommunityForge, {
      cacheTtlMs: 600_000, // 10 minutes
      nowMs: () => clockMs,
    })

    const load1 = await rosterLoader.loadBundle(COMMUNITY_SHA_1)
    expect(load1.usedCachedOrLkg).toBe(false)

    // Within 10-min TTL at same SHA -> hits memory cache without re-fetching
    clockMs += 60_000
    const cachedLoad = await rosterLoader.loadBundle(COMMUNITY_SHA_1)
    expect(cachedLoad.usedCachedOrLkg).toBe(true)

    // Compile target repo `cann/ops-nn` WITHOUT any local in-repo OWNERS file -> automatically populated from `sig-ops-nn`!
    const policyV1 = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'ops_nn_sha_1',
      sigRosterBundle: load1.bundle,
    })

    expect(policyV1.admission.sigRoster?.matchedSigs).toEqual(['sig-ops-nn'])
    expect(policyV1.admission.sigRoster?.maintainers).toEqual(['OpsSigMaintainer'])
    expect(policyV1.admission.sigRoster?.committers).toEqual(['OpsCommitter_A', 'OpsCommitter_B'])
    expect(policyV1.admission.sigRoster?.contributors).toEqual(['TrustedContributor_X'])
    expect(policyV1.admission.ownersMap.get('')).toEqual(['OpsSigMaintainer', 'OpsCommitter_A', 'OpsCommitter_B'])
    expect(policyV1.warnings.some(w => w.code === 'MISSING_OWNERS_FILE')).toBe(false)

    // Strict case sensitivity for `gitcode_id` (aligned with CANN-robot):
    // Exact `OpsSigMaintainer` gets `explicit` maintainer authority, wrong-case `opssigmaintainer` does NOT!
    const adapter = new SaPolicyAdapter({
      getCompiledPolicy: () => policyV1,
      repository: 'cann/ops-nn',
    })
    const exactCaseGate = adapter.gate(
      {
        id: 't-exact',
        source: 'gitcode',
        threads: [{ source: 'gitcode', id: 'pull:10' }],
        actor: { source: 'gitcode', id: 'OpsSigMaintainer' },
        human: true,
        addressed: 'mention',
        at: '2026-12-08T01:00:00Z',
        text: '@agent 启动开发',
        meta: { number: 10, isPr: true },
      },
      { key: 'gitcode:pull:10', ref: { source: 'gitcode', id: 'pull:10' }, subscriptions: [] },
      [],
    )
    expect(exactCaseGate).toMatchObject({ admissible: true, strength: 'explicit' })

    const wrongCaseGate = adapter.gate(
      {
        id: 't-wrongcase',
        source: 'gitcode',
        threads: [{ source: 'gitcode', id: 'pull:10' }],
        actor: { source: 'gitcode', id: 'opssigmaintainer' },
        human: true,
        addressed: 'mention',
        at: '2026-12-08T01:00:01Z',
        text: '@agent 启动开发',
        meta: { number: 10, isPr: true },
      },
      { key: 'gitcode:pull:10', ref: { source: 'gitcode', id: 'pull:10' }, subscriptions: [] },
      [],
    )
    expect(wrongCaseGate).toEqual({ admissible: false, reason: 'INSUFFICIENT_ACTOR_PERMISSION' })

    // Registered contributor check recognizes `TrustedContributor_X` (case-sensitive) without granting write authority
    expect(isRegisteredSigContributor(policyV1, 'TrustedContributor_X')).toBe(true)
    expect(isRegisteredSigContributor(policyV1, 'trustedcontributor_x')).toBe(false)

    // Transient API failure when refreshing SHA_2 falls back cleanly to LKG bundle!
    failNetwork = true
    const lkgFallback = await rosterLoader.loadBundle(COMMUNITY_SHA_2)
    expect(lkgFallback.usedCachedOrLkg).toBe(true)
    expect(lkgFallback.bundle.rosterCommitSha).toBe(COMMUNITY_SHA_1)

    // Once network recovers, loading SHA_2 updates `PolicySnapshot.domains.admission` deterministically!
    failNetwork = false
    const load2 = await rosterLoader.loadBundle(COMMUNITY_SHA_2)
    const policyV2 = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'ops_nn_sha_1',
      sigRosterBundle: load2.bundle,
    })
    expect(policyV2.snapshot.domains.admission).not.toBe(policyV1.snapshot.domains.admission)
    expect(policyV2.admission.sigRoster?.maintainers).toContain('NewlyPromotedMaintainer')

    // Pointing `community_roster.repo` to an untrusted non-whitelisted repository is rejected by L-Sys!
    expect(() =>
      compilePolicy({
        repoKey: 'atomgit:cann/ops-nn',
        targetBranch: 'master',
        baselineCommitSha: 'ops_nn_sha_1',
        repoPolicy: parseRepoPolicyYaml(`
version: 1
admission:
  community_roster:
    repo: "evil-org/fake-community"
`),
      }),
    ).toThrowError(PolicyInvariantError)

    // Turnkey `createSaRuntimePolicyBridge` mounts cleanly in `sa-panel` mode and refreshes with `sigRosterBundle`
    const bridge = createSaRuntimePolicyBridge({
      repoKey: 'atomgit:cann/ops-nn',
      repository: 'cann/ops-nn',
      sourceMode: 'sa-panel',
      getSaSettings: () => ({ eval: { mode: 'observe' } }),
    })
    await bridge.refreshBaseline({ sigRosterBundle: load2.bundle, panelSettingsHash: 'h2' })
    expect(bridge.hub.currentPolicy().admission.sigRoster?.maintainers).toContain('NewlyPromotedMaintainer')
  })

  it('7. Probationary `candidate_committers` lifecycle: allows read-only analysis, blocks code/merge/close, pairs with mentor as non-binding co-reviewer, never solos on overload, auto-expires, and outputs L-Sys-safe graduation report', () => {
    const sigBundle = {
      sourceRepo: 'cann/community',
      sourceBranch: 'master',
      rosterCommitSha: 'comm_sha_prob_1',
      orgMaintainers: [],
      sigs: [
        parseSigInfoYaml(
          `
name: sig-ops-nn
maintainers:
  - gitcode_id: OpsSigMaintainer
repositories:
  - repo: cann/ops-nn
    committers:
      - gitcode_id: SeniorCommitter
`,
          'ops-nn',
        ),
      ],
    }

    const repoYaml = parseRepoPolicyYaml(`
version: 1
admission:
  candidate_committers:
    - gitcode_id: Alice_Candidate
      mentor: OpsSigMaintainer
      paths: ["ops/transformer/**"]
      started_at: "2026-12-08"
      expires_at: "2027-02-08"
egress:
  scenarios:
    reviewer_recommendation: draft
  attention:
    max_pending_per_maintainer: 5
    module_fallbacks:
      "ops/transformer/**":
        - Alice_Candidate
`)

    const policy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: 'master',
      baselineCommitSha: 'sha_prob_1',
      repoPolicy: repoYaml,
      sigRosterBundle: sigBundle,
    })

    const ACTIVE_DATE = '2026-12-20T10:00:00.000Z'
    const EXPIRED_DATE = '2027-02-10T10:00:00.000Z'

    // 7a. Active observation window: trusted contributor exemption ON, read-only `explain` ALLOWED, `delegate_code` & `merge` DENIED
    expect(isRegisteredSigContributor(policy, 'Alice_Candidate', ACTIVE_DATE)).toBe(true)

    const explainRes = evaluateIngress(policy, {
      deliveryId: 'cand-explain',
      object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'pr', nativeId: '88' },
      nowIso: ACTIVE_DATE,
      changedPaths: ['ops/transformer/attn.cc'],
      actor: { login: 'Alice_Candidate', isHuman: true, platformRole: 'candidate_committer' },
      commandIntent: 'delegate_explain',
      addressedToAgent: true,
      boundTickets: [],
    })
    expect(explainRes.verdict).toBe('allow')
    if (explainRes.verdict === 'allow') {
      expect(explainRes.trace.reasonCode).toBe('CANDIDATE_COMMITTER_READONLY_ANALYSIS')
      expect(explainRes.mandate?.allowedActions).toEqual(['read_analyze', 'post_comment'])
    }

    for (const forbiddenIntent of ['delegate_code', 'merge', 'close'] as const) {
      const denied = evaluateIngress(policy, {
        deliveryId: `cand-${forbiddenIntent}`,
        object: { platform: 'atomgit', repo: 'cann/ops-nn', kind: 'pr', nativeId: '88' },
        nowIso: ACTIVE_DATE,
        changedPaths: ['ops/transformer/attn.cc'],
        actor: { login: 'Alice_Candidate', isHuman: true, platformRole: 'candidate_committer' },
        commandIntent: forbiddenIntent,
        addressedToAgent: true,
        boundTickets: [],
      })
      expect(denied.verdict).toBe('deny')
      if (denied.verdict === 'deny') {
        expect(denied.reasonCode).toBe('CANDIDATE_COMMITTER_WRITE_OR_APPROVAL_FORBIDDEN')
      }
    }

    // 7b. Gate ③ Co-Review pairing: routes mentor first in `routedMaintainers` and pairs `Alice_Candidate` in `coReviewers`
    const coReviewDecision = reviewEgress(
      {
        actionId: 'act-p5-route',
        kind: 'assign_reviewer',
        scenarioId: 'reviewer_recommendation',
        mandate: makeExplicitMandate(policy),
        readSet: {
          createdUnderSnapshot: policy.snapshot,
          changedPaths: ['ops/transformer/attn.cc'],
          adoptedDecisions: [],
          sourceVisibility: 'public',
        },
      },
      makeLiveCtx(policy, {
        liveActorPermission: { stillAuthorized: true, checkedAt: ACTIVE_DATE, freshnessTtlMs: 0 },
        maintainerPendingCounts: { SeniorCommitter: 0, OpsSigMaintainer: 1 },
      }),
    )
    expect(coReviewDecision.verdict).toBe('hold_draft')
    if (coReviewDecision.verdict === 'hold_draft') {
      expect(coReviewDecision.routedMaintainers[0]).toBe('OpsSigMaintainer') // Mentor prioritized first!
      expect(coReviewDecision.coReviewers).toEqual(['Alice_Candidate'])
    }

    // Even when ALL formal owners (`OpsSigMaintainer` & `SeniorCommitter`) hit 5/5 capacity,
    // `Alice_Candidate` (even though listed in `module_fallbacks`) is NEVER assigned as a solo binding reviewer!
    const overloadedDecision = reviewEgress(
      {
        actionId: 'act-p5-overload',
        kind: 'assign_reviewer',
        scenarioId: 'reviewer_recommendation',
        mandate: makeExplicitMandate(policy),
        readSet: {
          createdUnderSnapshot: policy.snapshot,
          changedPaths: ['ops/transformer/attn.cc'],
          adoptedDecisions: [],
          sourceVisibility: 'public',
        },
      },
      makeLiveCtx(policy, {
        liveActorPermission: { stillAuthorized: true, checkedAt: ACTIVE_DATE, freshnessTtlMs: 0 },
        maintainerPendingCounts: { SeniorCommitter: 5, OpsSigMaintainer: 5, Alice_Candidate: 0 },
      }),
    )
    if (overloadedDecision.verdict === 'hold_draft') {
      expect(overloadedDecision.routedMaintainers).toEqual([])
      expect(overloadedDecision.coReviewers).toBeUndefined()
    }

    // 7c. Non-binding vote separation (`filterBindingApprovers`)
    const votes = filterBindingApprovers({
      compiled: policy,
      voterLogins: ['Alice_Candidate', 'OpsSigMaintainer', 'Passerby_User'],
      changedPaths: ['ops/transformer/attn.cc'],
      nowIso: ACTIVE_DATE,
    })
    expect(votes.bindingApprovers).toEqual(['OpsSigMaintainer'])
    expect(votes.nonBindingCandidates).toEqual(['Alice_Candidate'])
    expect(votes.unrecognizedVoters).toEqual(['Passerby_User'])

    // 7d. Eval-L1 Graduation Scorecard (`autoPromoted` strictly `false` under L-Sys) + Auto-Expiry after `2027-02-08`
    const hub = new PolicyGovernanceHub({ initialPolicy: policy })
    for (let i = 1; i <= 10; i++) {
      hub.recordCandidateCoReview({
        candidateLogin: 'Alice_Candidate',
        mentorLogin: 'OpsSigMaintainer',
        prNumber: 300 + i,
        alignedWithMentor: i <= 9, // 90% alignment >= 85%
        validDefectsCaught: i % 2 === 0 ? 1 : 0,
        missedBlockingDefect: false,
        recordedAt: ACTIVE_DATE,
      })
    }

    const gradReady = hub.evaluateCandidateGraduation({
      candidateLogin: 'Alice_Candidate',
      nowIso: ACTIVE_DATE,
    })
    expect(gradReady.readyForHumanPromotionReview).toBe(true)
    expect(gradReady.autoPromoted).toBe(false)
    expect(gradReady.validDefectsCaught).toBe(5)
    expect(gradReady.requiredPromotionAction).toBe('SUBMIT_PR_TO_COMMUNITY_SIG_INFO_YAML')

    // Past `expires_at` (`2027-02-10`) without PR promotion -> deterministically expires back to ordinary contributor!
    expect(isRegisteredSigContributor(policy, 'Alice_Candidate', EXPIRED_DATE)).toBe(false)
    const gradExpired = hub.evaluateCandidateGraduation({
      candidateLogin: 'Alice_Candidate',
      nowIso: EXPIRED_DATE,
    })
    expect(gradExpired.activeInObservationWindow).toBe(false)
    expect(gradExpired.readyForHumanPromotionReview).toBe(false)
    expect(gradExpired.requiredPromotionAction).toBe('EXPIRED_REVERTED_TO_CONTRIBUTOR')

    // Once human merges PR promoting `Alice_Candidate` into `cann/community` `committers:`, probationary limit auto-clears!
    const promotedSigBundle = {
      ...sigBundle,
      rosterCommitSha: 'comm_sha_prob_2',
      sigs: [
        parseSigInfoYaml(
          `
name: sig-ops-nn
maintainers:
  - gitcode_id: OpsSigMaintainer
repositories:
  - repo: cann/ops-nn
    committers:
      - gitcode_id: SeniorCommitter
      - gitcode_id: Alice_Candidate
`,
          'ops-nn',
        ),
      ],
    }
    const promotedPolicy = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: 'master',
      baselineCommitSha: 'sha_prob_1',
      repoPolicy: repoYaml,
      sigRosterBundle: promotedSigBundle,
    })
    expect(promotedPolicy.admission.candidateCommitters).toHaveLength(0)
    expect(promotedPolicy.admission.sigRoster?.committers).toContain('Alice_Candidate')
  })

  it('8. Authentic CANN `org-info.yaml` (`sigs[].sig_name`) + `sig-info.yaml` (`repositories[].entry_configs`) compiles path-scoped Committers with zero `OWNERS` files', () => {
    const parsedOrg = parseOrgInfoYaml(`
sigs:
  - sig_name: ops-nn
    maintainers:
      - gitcode_id: eyehwan
        name: Eyehwan
`)
    const parsedSig = parseSigInfoYaml(
      `
name: ops-nn
committers: []
repositories:
  - repo:
      - cann/ops-nn
    committers:
      - gitcode_id: repo_wide_committer
    entry_configs:
      - path:
          - "*/*/README.md"
        committers:
          - gitcode_id: doc_wildcard_committer
      - path:
          - ops/foreach
        committers:
          - gitcode_id: foreach_committer
      - path:
          - scripts
        committers:
          - gitcode_id: scripts_committer
    candidate_committers:
      - gitcode_id: bob_candidate
        mentor: eyehwan
        paths:
          - "ops/foreach/**"
        started_at: "2026-12-01"
        expires_at: "2027-05-01"
`,
      'ops-nn',
    )

    const compiled = compilePolicy({
      repoKey: REPO_KEY,
      targetBranch: 'master',
      baselineCommitSha: 'sha_cann_native_1',
      ownersFilesContent: {},
      sigRosterBundle: {
        sourceRepo: 'cann/community',
        sourceBranch: 'master',
        rosterCommitSha: 'sha_comm_native_1',
        orgMaintainers: parsedOrg.orgMaintainers,
        sigs: [...parsedOrg.inlineSigs, parsedSig],
      },
    })

    expect(compiled.admission.sigRoster?.maintainers).toContain('eyehwan')
    expect(compiled.admission.sigRoster?.committers).toContain('repo_wide_committer')
    // Path-scoped `entry_configs` committers MUST NOT leak into repo-wide `sigRoster.committers` or root `ownersMap.get('')`
    expect(compiled.admission.sigRoster?.committers).not.toContain('foreach_committer')
    expect(compiled.admission.ownersMap.get('')).not.toContain('foreach_committer')
    expect(compiled.admission.ownersMap.get('')).not.toContain('doc_wildcard_committer')
    expect(compiled.admission.ownersMap.get('ops/foreach')).toEqual(['foreach_committer'])
    expect(compiled.admission.ownersMap.get('scripts')).toEqual(['scripts_committer'])
    expect(isRegisteredSigContributor(compiled, 'foreach_committer', '2026-12-20T00:00:00Z')).toBe(true)
    expect(compiled.admission.candidateCommitters.some(c => c.gitcodeId === 'bob_candidate' && c.mentor === 'eyehwan')).toBe(true)
  })
})

it('SA-COMP-08 inspects the real effectiveView declaration after call sites, including its final return fields', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'sa-effective-view-'))
  const source = readFileSync(join(REAL_SUPERAGENT_ROOT, 'src/app/policy-engine-bridge.ts'), 'utf8')
  try {
    mkdirSync(join(tempRoot, 'src/app'), { recursive: true })
    const file = join(tempRoot, 'src/app/policy-engine-bridge.ts')
    // A credential in another method must not be mistaken for an effectiveView leak.
    const callSite = '    return this.effectiveView()'
    expect(source).toContain(callSite)
    const safe = source.replace(callSite, "    const token = 'outside-view'\n" + callSite)
    writeFileSync(file, safe)
    expect(auditSuperagentCompliance(tempRoot).violations.filter(v => v.ruleId === 'SA-COMP-08')).toEqual([])
    const field = '      pendingDraftCount: pendingDrafts.length,'
    expect(source).toContain(field)
    writeFileSync(file, safe.replace(field, field + "\n      token: 'synthetic-secret',"))
    expect(auditSuperagentCompliance(tempRoot).violations.filter(v => v.ruleId === 'SA-COMP-08')).toEqual([
      expect.objectContaining({ severity: 'error', file: 'src/app/policy-engine-bridge.ts', message: expect.stringContaining('credentials') }),
    ])
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

it('SA-COMP-08 balances lexical method bodies regardless of indentation, annotation or template braces', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'sa-effective-lexical-'))
  try {
    mkdirSync(join(tempRoot, 'src/app'), { recursive: true })
    const file = join(tempRoot, 'src/app/policy-engine-bridge.ts')
    const cases = [
      'class Bridge { effectiveView() { return { token: "fake" } } }',
      'class Bridge {\n\tpublic effectiveView(\n operator?: string\n) { return { password: "fake" } }\n}',
      'class Bridge { effectiveView(): { token: string } { return { token: "fake" } } }',
      'class Bridge { effectiveView() { const label = `first\n  }\nlast`; return { token: "fake" } } }',
      'class Bridge { effectiveView() { const label = `outer ${`inner }`}\n}\n`; return { apiKey: "fake" } } }',
    ]
    for (const source of cases) {
      writeFileSync(file, source)
      const violations = auditSuperagentCompliance(tempRoot).violations.filter(v => v.ruleId === 'SA-COMP-08')
      expect(violations, source).toEqual([expect.objectContaining({ severity: 'error', message: expect.stringContaining('credentials') })])
    }
    writeFileSync(file, [
      'class Bridge { other() {',
      'this.effectiveView(); effectiveView();',
      'const a = "effectiveView() { return { token: 1 } }";',
      "const b = 'effectiveView() { return { password: 1 } }';",
      'const c = `effectiveView() { return { secret: 1 } }`;',
      '// effectiveView() { return { token: 1 } }',
      '/* effectiveView() { return { apiKey: 1 } } */',
      '} effectiveView() { return { safe: true } } }',
    ].join('\n'))
    expect(auditSuperagentCompliance(tempRoot).violations.filter(v => v.ruleId === 'SA-COMP-08')).toEqual([])
    writeFileSync(file, 'class Bridge { effectiveView() { return { safe: true }')
    expect(auditSuperagentCompliance(tempRoot).violations.filter(v => v.ruleId === 'SA-COMP-08')).toEqual([
      expect.objectContaining({ severity: 'warning', message: expect.stringContaining('Could not extract') }),
    ])
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
