import { describe, expect, it } from 'vitest'
import {
  assertSlotAssetWriteSafety,
  compilePolicy,
  PolicyInvariantError,
  resolveExecutionPlan,
  resolveWorkflowPluginSlot,
  SHARED_ASSET_BASE_REGISTRY,
  SHARED_ASSET_BASES,
  SHARED_ASSET_SUB_STORE_REGISTRY,
  SHARED_ASSET_SUB_STORES,
  validatePluginManifest,
  WORKFLOW_PLUGIN_SLOT_IDS,
  WORKFLOW_PLUGIN_SLOT_REGISTRY,
  type PluginManifest,
} from '../src/index.ts'

describe('Canonical Workflow Plugin Slots & Shared Asset Base ("三库一画像") Contracts', () => {
  it('registers 4 orthogonal shared asset bases and 15 concrete sub-stores separated from Policy/Evaluation Engines', () => {
    expect(SHARED_ASSET_BASES).toHaveLength(4)
    expect(SHARED_ASSET_SUB_STORES).toHaveLength(15)

    for (const baseId of SHARED_ASSET_BASES) {
      const base = SHARED_ASSET_BASE_REGISTRY[baseId]
      expect(base.subStoreIds.length).toBeGreaterThan(0)
      for (const subId of base.subStoreIds) {
        expect(SHARED_ASSET_SUB_STORE_REGISTRY[subId].baseId).toBe(baseId)
        expect(SHARED_ASSET_SUB_STORE_REGISTRY[subId].writeAuthority).toBe(base.writeAuthority)
      }
    }

    // Maintainer profile explicitly covers both Maintainer and Committer roles
    expect(SHARED_ASSET_SUB_STORE_REGISTRY['profile.maintainer'].targetRoles).toEqual(['maintainer', 'committer'])
    expect(SHARED_ASSET_SUB_STORE_REGISTRY['profile.contributor'].targetRoles).toEqual(['contributor'])
  })

  it('registers client precheck + 4 Issue plugin slots + 6 PR plugin slots and maps existing built-in plugins', () => {
    expect(WORKFLOW_PLUGIN_SLOT_IDS).toHaveLength(11)
    const issueSlots = Object.values(WORKFLOW_PLUGIN_SLOT_REGISTRY).filter(s => s.workflow === 'issue')
    const prSlots = Object.values(WORKFLOW_PLUGIN_SLOT_REGISTRY).filter(s => s.workflow === 'pr')
    expect(issueSlots.map(s => s.sequence)).toEqual([1, 2, 3, 4])
    expect(prSlots.map(s => s.sequence)).toEqual([1, 2, 3, 4, 5, 6])

    expect(resolveWorkflowPluginSlot('issue-check', { kind: 'issue' })?.slotId).toBe('issue.intake-dedup')
    expect(resolveWorkflowPluginSlot('issue-verify', { kind: 'issue' })?.slotId).toBe('issue.sandbox-repro')
    expect(resolveWorkflowPluginSlot('dsh-community-maintainer-triage', { kind: 'issue' })?.slotId).toBe('issue.triage-assign')
    expect(resolveWorkflowPluginSlot('dsh-community-maintainer-triage', { kind: 'pr' })?.slotId).toBe('pr.merge-acceptance')
    expect(resolveWorkflowPluginSlot('dsh-community-contributor-trust-gate', { stage: 'P0' })?.slotId).toBe('pr.intake-dedup')
    expect(resolveWorkflowPluginSlot('dsh-community-contributor-trust-gate', { stage: 'P2' })?.slotId).toBe('pr.eval-dispatch')
    expect(resolveWorkflowPluginSlot('review', { kind: 'pr' })?.slotId).toBe('pr.code-review')
    expect(resolveWorkflowPluginSlot('ci-doctor', { kind: 'pr' })?.slotId).toBe('pr.ci-orchestrator')
    expect(resolveWorkflowPluginSlot('stale-lifecycle', { kind: 'pr' })?.slotId).toBe('pr.delivery-closure')
  })

  it('enforces anti-poisoning write boundaries: Evidence auto-appends while Criteria require Maintainer confirmation', () => {
    // 1. Runtime mutation of 仓库规范与 Skill 库 is strictly forbidden
    expect(() =>
      assertSlotAssetWriteSafety({
        slotId: 'issue.intake-dedup',
        subStoreId: 'spec_skill.issue_precheck_skill',
        writeMode: 'auto_append_fact',
        confirmedByMaintainer: true,
      }),
    ).toThrowError(PolicyInvariantError)

    // 2. Direct active write to 工程判据库 during contributor interaction is blocked (prevents poisoning)
    expect(() =>
      assertSlotAssetWriteSafety({
        slotId: 'pr.code-review',
        subStoreId: 'criterion.code_review_rule',
        writeMode: 'auto_append_fact',
        confirmedByMaintainer: false,
      }),
    ).toThrowError(/L_SYS_CRITERION_DIRECT_WRITE_FORBIDDEN/)

    expect(() =>
      assertSlotAssetWriteSafety({
        slotId: 'pr.delivery-closure',
        subStoreId: 'criterion.code_review_rule',
        writeMode: 'commit_confirmed_criterion',
        confirmedByMaintainer: false,
      }),
    ).toThrowError(/L_SYS_CRITERION_CONFIRMATION_REQUIRED/)

    // 3. Candidate criterion proposals and maintainer-confirmed commits succeed
    expect(() =>
      assertSlotAssetWriteSafety({
        slotId: 'pr.code-review',
        subStoreId: 'criterion.code_review_rule',
        writeMode: 'propose_candidate_criterion',
        confirmedByMaintainer: false,
      }),
    ).not.toThrow()

    expect(() =>
      assertSlotAssetWriteSafety({
        slotId: 'pr.delivery-closure',
        subStoreId: 'criterion.code_review_rule',
        writeMode: 'commit_confirmed_criterion',
        confirmedByMaintainer: true,
      }),
    ).not.toThrow()

    // 4. Objective machine evidence auto-appends cleanly
    expect(() =>
      assertSlotAssetWriteSafety({
        slotId: 'pr.ci-orchestrator',
        subStoreId: 'evidence.ci_build_log',
        writeMode: 'auto_append_fact',
        confirmedByMaintainer: false,
      }),
    ).not.toThrow()
  })

  it('allows third-party plugins to bind open ecosystem slots via PluginManifest.slotId under Gate ②', () => {
    const thirdPartyReviewManifest = validatePluginManifest({
      pluginId: 'cann-thirdparty-op-reviewer',
      version: '2.1.0',
      slotId: 'pr.code-review',
      triggersOnStages: ['P5', 'P6'],
      scenarioId: 'pr_incremental_review',
      readOnlyDataSources: ['git_tree', 'corpus_sqlite'],
      resourceLimits: { timeoutSeconds: 180, maxTokens: 32000 },
      requiresWriteToken: false,
    })

    const policy = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'abcdef1234567',
      sourceMode: 'repo-strict',
    })

    const plan = resolveExecutionPlan(
      policy,
      new Map<string, PluginManifest>([[thirdPartyReviewManifest.pluginId, thirdPartyReviewManifest]]),
      {
        ticketId: 'GT-101',
        stage: 'P5',
        targetBranch: 'master',
        changedPaths: ['ops/foreach/add.cpp'],
        mandate: {
          actorLogin: 'alice',
          strength: 'inferred',
          allowedActions: ['read_analyze'],
          pinnedSnapshot: policy.snapshot,
        },
        circuitState: new Map(),
      },
    )

    expect(plan.runnablePlugins).toHaveLength(1)
    expect(plan.runnablePlugins[0]?.pluginId).toBe('cann-thirdparty-op-reviewer')
    expect(plan.runnablePlugins[0]?.slotId).toBe('pr.code-review')
  })
})
