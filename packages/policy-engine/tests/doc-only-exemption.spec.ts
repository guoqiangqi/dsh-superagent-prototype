import { expect, it } from 'vitest'
import { compilePolicy, resolveExecutionPlan, type CompiledPolicy } from '../src/index.ts'

it('Gate ② exempts only real documentation changes without applicable mandatory verification', () => {
  const base = compilePolicy({ repoKey: 'cann/ops-nn', targetBranch: 'main', baselineCommitSha: 'baseline' })
  for (const rulePaths of [['ops/**'], ['**'], ['*'], ['docs/**'], []]) {
    for (const requireCiForMerge of [false, true]) {
      for (const paths of [['docs/a.md'], []]) {
        for (const targetBranch of ['main', 'release']) {
          for (const required of ['job', 'hardware', 'optional']) {
            const compiled: CompiledPolicy = {
              ...base,
              business: { ...base.business, workflow: { ...base.business.workflow, requireCiForMerge } },
              verification: { docOnlyExemptGlobs: ['docs/**'], rules: [{
                id: 'matrix', paths: rulePaths, targetBranches: ['main'],
                requiredCiJobs: required === 'job' ? ['unit'] : [],
                requiredHardwareLabels: required === 'hardware' ? ['npu:A2'] : [],
                optionalCiJobs: ['lint'], retroactive: false,
              }] },
            }
            const plan = resolveExecutionPlan(compiled, new Map(), {
              ticketId: 'test', stage: 'P3', targetBranch, changedPaths: paths, circuitState: new Map(),
              mandate: { actorLogin: 'maintainer', strength: 'explicit', allowedActions: ['read_analyze'], pinnedSnapshot: compiled.snapshot },
            })
            const applicable = targetBranch === 'main' && (!paths.length || rulePaths[0] !== 'ops/**')
            const exempt = paths.length > 0 && !requireCiForMerge && (!applicable || required === 'optional')
            expect(plan.verification.matchedRuleIds).toEqual(applicable ? ['matrix'] : [])
            expect(plan.verification.isDocOnlyExempt).toBe(exempt)
            expect(plan.verification.requiredCiJobs).toEqual(applicable && required === 'job' ? ['unit'] : [])
            expect(plan.verification.requiredHardwareLabels).toEqual(applicable && required === 'hardware' ? ['npu:A2'] : [])
          }
        }
      }
    }
  }
})
