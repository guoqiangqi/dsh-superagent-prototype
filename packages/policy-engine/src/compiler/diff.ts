/**
 * Reverse Re-check Path B: Structured Scope Diffing between two CompiledPolicy instances.
 * Powers targeted in-flight GoalTicket matching without global broadcast storms.
 */
import {
  SCENARIO_IDS,
  WORKFLOW_STAGES,
  type CompiledPolicy,
  type DiffPolicySnapshotsFn,
  type PolicyScopeDiff,
  type WorkflowStage,
} from '../types/index.ts'
import { canonicalJson } from './snapshot.ts'

const VERIFICATION_STAGES: readonly WorkflowStage[] = Object.freeze(['P2', 'P3', 'P4', 'P8'])
const ALL_STAGES: readonly WorkflowStage[] = WORKFLOW_STAGES

export const diffPolicySnapshots: DiffPolicySnapshotsFn = (
  previous: CompiledPolicy,
  next: CompiledPolicy,
): readonly PolicyScopeDiff[] => {
  const diffs: PolicyScopeDiff[] = []

  // 1. Verification domain structured rule diff
  if (previous.snapshot.domains.verification !== next.snapshot.domains.verification) {
    const prevRules = new Map(previous.verification.rules.map(r => [r.id, r]))
    const nextRules = new Map(next.verification.rules.map(r => [r.id, r]))

    for (const [id, nextRule] of nextRules.entries()) {
      const prevRule = prevRules.get(id)
      if (!prevRule) {
        diffs.push({
          domain: 'verification',
          changeKind: 'added',
          ruleId: id,
          scope: {
            targetBranches: nextRule.targetBranches,
            pathGlobs: nextRule.paths,
            affectedStages: VERIFICATION_STAGES,
          },
          retroactive: nextRule.retroactive,
          summary: `Added verification rule "${id}" (retroactive=${String(nextRule.retroactive)})`,
        })
      } else if (canonicalJson(prevRule) !== canonicalJson(nextRule)) {
        diffs.push({
          domain: 'verification',
          changeKind: 'modified',
          ruleId: id,
          scope: {
            targetBranches: nextRule.targetBranches,
            pathGlobs: nextRule.paths,
            affectedStages: VERIFICATION_STAGES,
          },
          retroactive: nextRule.retroactive,
          summary: `Modified verification rule "${id}" (retroactive=${String(nextRule.retroactive)})`,
        })
      }
    }

    for (const [id, prevRule] of prevRules.entries()) {
      if (!nextRules.has(id)) {
        diffs.push({
          domain: 'verification',
          changeKind: 'removed',
          ruleId: id,
          scope: {
            targetBranches: prevRule.targetBranches,
            pathGlobs: prevRule.paths,
            affectedStages: VERIFICATION_STAGES,
          },
          retroactive: false,
          summary: `Removed verification rule "${id}"`,
        })
      }
    }
  }

  // 2. Orchestration domain diff (specifically enforced semantic specs/skills & plugins)
  if (previous.snapshot.domains.orchestration !== next.snapshot.domains.orchestration) {
    const prevAssets = new Map(previous.orchestration.skillsAndSpecs.map(a => [a.id, a]))
    const nextAssets = new Map(next.orchestration.skillsAndSpecs.map(a => [a.id, a]))

    for (const [id, nextAsset] of nextAssets.entries()) {
      const prevAsset = prevAssets.get(id)
      const prevStructural = prevAsset ? { ...prevAsset, baselineCommitSha: '' } : undefined
      const nextStructural = { ...nextAsset, baselineCommitSha: '' }

      if (!prevStructural) {
        diffs.push({
          domain: 'orchestration',
          changeKind: 'added',
          ruleId: `asset:${id}`,
          scope: {
            targetBranches: [next.snapshot.targetBranch],
            pathGlobs: nextAsset.appliesToPaths,
            affectedStages: nextAsset.stages,
          },
          retroactive: nextAsset.enforcement === 'enforced',
          summary: `Added ${nextAsset.enforcement} ${nextAsset.kind} "${id}"`,
        })
      } else if (canonicalJson(prevStructural) !== canonicalJson(nextStructural)) {
        diffs.push({
          domain: 'orchestration',
          changeKind: 'modified',
          ruleId: `asset:${id}`,
          scope: {
            targetBranches: [next.snapshot.targetBranch],
            pathGlobs: nextAsset.appliesToPaths,
            affectedStages: nextAsset.stages,
          },
          retroactive: nextAsset.enforcement === 'enforced',
          summary: `Modified ${nextAsset.enforcement} ${nextAsset.kind} "${id}"`,
        })
      }
    }

    for (const [id, prevAsset] of prevAssets.entries()) {
      if (!nextAssets.has(id)) {
        diffs.push({
          domain: 'orchestration',
          changeKind: 'removed',
          ruleId: `asset:${id}`,
          scope: {
            targetBranches: [previous.snapshot.targetBranch],
            pathGlobs: prevAsset.appliesToPaths,
            affectedStages: prevAsset.stages,
          },
          retroactive: false,
          summary: `Removed ${prevAsset.kind} "${id}"`,
        })
      }
    }
  }

  // 3. Admission domain diff
  if (previous.snapshot.domains.admission !== next.snapshot.domains.admission) {
    diffs.push({
      domain: 'admission',
      changeKind: 'modified',
      ruleId: 'admission:owners_or_bots',
      scope: {
        targetBranches: [next.snapshot.targetBranch],
        pathGlobs: ['**'],
        affectedStages: ALL_STAGES,
      },
      retroactive: true,
      summary: 'Admission OWNERS mapping or trusted bot list changed',
    })
  }

  // 4. Egress domain diff
  if (previous.snapshot.domains.egress !== next.snapshot.domains.egress) {
    for (const scenarioId of SCENARIO_IDS) {
      const beforeMode = previous.egress.scenarios[scenarioId]
      const afterMode = next.egress.scenarios[scenarioId]
      if (beforeMode !== afterMode) {
        diffs.push({
          domain: 'egress',
          changeKind: 'modified',
          ruleId: `scenario:${scenarioId}`,
          scope: {
            targetBranches: [next.snapshot.targetBranch],
            pathGlobs: ['**'],
            affectedStages: ALL_STAGES,
          },
          retroactive: false,
          summary: `Scenario "${scenarioId}" egress mode changed from ${beforeMode} to ${afterMode}`,
        })
      }
    }
  }

  return Object.freeze(diffs)
}
