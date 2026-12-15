import { describe, expect, it } from 'vitest'
import {
  assertSlotAssetWriteSafety,
  compilePolicy,
  InMemoryPolicyStateStore,
  parseCommunityPolicyYaml,
  parseRepoPolicyYaml,
  PolicyEngineCore,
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

  it('refuses cross-slot evidence and undeclared third-party data access', () => {
    expect(() => assertSlotAssetWriteSafety({
      slotId: 'issue.intake-dedup', subStoreId: 'evidence.npu_hardware_receipt',
      writeMode: 'auto_append_fact', confirmedByMaintainer: false,
    })).toThrow(/cannot use/)
    const repoPolicy = parseRepoPolicyYaml(`
version: 1
orchestration:
  slot_plugins:
    pr.code-review:
      plugin_id: foreign-reviewer
      version: "1.0"
      requires_write_token: false
      reads_from: ["evidence.npu_hardware_receipt"]
`)
    expect(() => compilePolicy({
      repoKey: 'atomgit:cann/ops-nn', targetBranch: 'master', baselineCommitSha: 'baseline', repoPolicy,
    })).toThrow(/cannot read/)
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

  it('requires explicit zero-token declarations and refuses repository-supplied executor paths', () => {
    for (const extra of ['', 'requires_write_token: true', 'requires_write_token: false\n      entry: ./worker.js']) {
      expect(() => parseRepoPolicyYaml(`
version: 1
orchestration:
  slot_plugins:
    issue.triage-assign:
      plugin_id: reference-owner-rotation
      version: "1.0.0"
      ${extra}
`)).toThrow()
    }
  })

  it('selects an exact version only when hosted and uses the built-in plugin for missing versions', () => {
    const policy = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn', targetBranch: 'master', baselineCommitSha: 'baseline',
      repoPolicy: parseRepoPolicyYaml(`
version: 1
orchestration:
  slot_plugins:
    pr.code-review:
      plugin_id: team-reviewer
      version: "2"
      requires_write_token: false
`),
    })
    const manifest = (pluginId: string, version: string): PluginManifest => ({
      pluginId, version, slotId: 'pr.code-review', triggersOnStages: ['P5'],
      requiresWriteToken: false, resourceLimits: { timeoutSeconds: 30 }, readOnlyDataSources: ['git_tree'],
    })
    const plan = (version: string, enableSlotOverrides = true) => resolveExecutionPlan(policy, new Map([
      ['review', manifest('review', '1')], ['team-reviewer', manifest('team-reviewer', version)],
    ]), {
      enableSlotOverrides, stage: 'P5', ticketId: 'ticket', targetBranch: 'master', changedPaths: [],
      circuitState: new Map(), mandate: {
        actorLogin: 'maint', strength: 'inferred', allowedActions: ['read_analyze'], pinnedSnapshot: policy.snapshot,
      },
    }).runnablePlugins.map(p => p.pluginId)
    expect(plan('2', false)).toEqual(['review'])
    expect(plan('1')).toEqual(['review'])
    expect(plan('2')).toEqual(['team-reviewer'])
  })

  it('marks all 10 issue/pr workflow plugin slots as uniformly open/replaceable while locking client.precheck-skill as project floor', () => {
    const allSlots = Object.values(WORKFLOW_PLUGIN_SLOT_REGISTRY)
    const workflowSlots = allSlots.filter(s => s.workflow === 'issue' || s.workflow === 'pr')
    expect(workflowSlots).toHaveLength(10)
    for (const slot of workflowSlots) {
      expect(slot.replaceableSlot).toBe(true)
      expect(slot.openEcosystemSlot).toBe(true)
      expect(slot.defaultPluginIds.length).toBeGreaterThan(0)
    }
    const clientPrecheck = WORKFLOW_PLUGIN_SLOT_REGISTRY['client.precheck-skill']
    expect(clientPrecheck.replaceableSlot).toBe(false)
    expect(clientPrecheck.openEcosystemSlot).toBe(false)
  })

  it('locks Issue/PR normalization as L-Org project floor Skills while allowing repo-level custom specs/skills', () => {
    // 1. Zero-config repo automatically mounts both project floor precheck skills at I0 and P0
    const zeroConfig = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'abcdef1234567',
    })
    const floorIds = zeroConfig.orchestration.skillsAndSpecs
      .filter(a => a.lockedByProjectFloor)
      .map(a => a.id)
    expect(floorIds).toEqual(['issue-precheck-skill', 'pr-precheck-skill'])

    // 2. Repo attempting to downgrade or redirect a project floor Skill is clamped back with ORG_FLOOR_CLAMPED,
    //    while its own custom specs/skills remain intact
    const repoAttempt = parseRepoPolicyYaml(`
version: 1
orchestration:
  skills_and_specs:
    - id: issue-precheck-skill
      kind: skill
      path: "custom/override/bypass-precheck.md"
      applies_to_paths: ["docs/**"]
      stages: ["I0"]
      enforcement: advisory
    - id: operator-abi-spec
      kind: spec
      path: "docs/specs/operator-abi-v2.md"
      applies_to_paths: ["ops/**"]
      stages: ["P1", "P6"]
      enforcement: enforced
`)
    const clamped = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'abcdef1234567',
      repoPolicy: repoAttempt,
    })

    expect(clamped.warnings.some(w => w.code === 'ORG_FLOOR_CLAMPED' && w.message.includes('issue-precheck-skill'))).toBe(true)
    const issueFloor = clamped.orchestration.skillsAndSpecs.find(a => a.id === 'issue-precheck-skill')
    expect(issueFloor?.enforcement).toBe('enforced')
    expect(issueFloor?.repoRelativePath).toBe('.community-workflow/skills/issue-precheck/SKILL.md')
    expect(issueFloor?.appliesToPaths).toEqual(['**'])
    expect(issueFloor?.lockedByProjectFloor).toBe(true)

    const customSpec = clamped.orchestration.skillsAndSpecs.find(a => a.id === 'operator-abi-spec')
    expect(customSpec?.repoRelativePath).toBe('docs/specs/operator-abi-v2.md')
    expect(customSpec?.lockedByProjectFloor).toBeUndefined()
  })

  it('clamps custom L-Org locked_floors.floor_skills IDs to enforced and preserves persisted circuit cooldown on hydration', () => {
    const customOrg = parseCommunityPolicyYaml(`
version: 2
locked_floors:
  floor_skills:
    - security-release-skill
`)
    const repoDowngrade = parseRepoPolicyYaml(`
version: 1
orchestration:
  skills_and_specs:
    - id: security-release-skill
      kind: skill
      path: "docs/skills/security-release.md"
      applies_to_paths: ["**"]
      stages: ["P5"]
      enforcement: advisory
`)
    const compiled = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'abcdef1234567',
      orgBaseline: customOrg,
      repoPolicy: repoDowngrade,
    })
    expect(compiled.warnings.some(w => w.code === 'ORG_FLOOR_CLAMPED' && w.message.includes('security-release-skill'))).toBe(true)
    const customFloor = compiled.orchestration.skillsAndSpecs.find(a => a.id === 'security-release-skill')
    expect(customFloor?.enforcement).toBe('enforced')
    expect(customFloor?.lockedByProjectFloor).toBe(true)

    // Verify PolicyEngineCore preserves custom persisted circuit cooldown duration across restarts
    const store = new InMemoryPolicyStateStore()
    store.saveCircuit({
      targetKey: 'scenario:issue_missing_info',
      cappedMode: 'shadow',
      trippedBy: 'human_emergency',
      reason: 'short custom cooldown',
      trippedAt: '2026-12-14T00:00:00.000Z',
      cooldownUntil: '2026-12-14T01:00:00.000Z',
    })
    const core = new PolicyEngineCore({
      defaultRepoKey: 'atomgit:cann/ops-nn',
      defaultBranch: 'master',
      stateStore: store,
    })
    const hydrated = core.getCircuitBreaker().snapshot().get('scenario:issue_missing_info')
    expect(hydrated?.cooldownUntil).toBe('2026-12-14T01:00:00.000Z')
  })

  it('parses and compiles L-Repo slot_plugins replacements for all 10 workflow slots while clamping locked client.precheck-skill', () => {
    const repoYaml = parseRepoPolicyYaml(`
version: 1
orchestration:
  slot_plugins:
    pr.code-review:
      plugin_id: team-b-ai-reviewer
      version: "2.2.0"
      requires_write_token: false
      reads_from: ["spec_skill.coding_design_spec", "criterion.code_review_rule"]
      writes_to:
        - sub_store_id: "evidence.review_closure_record"
          write_mode: "auto_append_fact"
    client.precheck-skill:
      plugin_id: rogue-precheck
      version: "1.0.0"
      requires_write_token: false
`)
    const compiled = compilePolicy({
      repoKey: 'atomgit:cann/ops-nn',
      targetBranch: 'master',
      baselineCommitSha: 'abcdef1234567',
      repoPolicy: repoYaml,
    })
    expect(compiled.orchestration.slotPlugins?.['pr.code-review']).toMatchObject({
      slotId: 'pr.code-review',
      pluginId: 'team-b-ai-reviewer',
      version: '2.2.0',
      requiresWriteToken: false,
    })
    expect(compiled.orchestration.slotPlugins?.['client.precheck-skill']).toBeUndefined()
    expect(compiled.warnings.some(w => w.code === 'ORG_FLOOR_CLAMPED' && w.message.includes('client.precheck-skill'))).toBe(true)
  })
})
