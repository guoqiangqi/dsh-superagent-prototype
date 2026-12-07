/** Independent Cordis plugin for CI failure diagnosis, flaky auto-rerun, and worker self-healing triggers. */
import { Service, type Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { completeAnalysis } from '../../analysis/judge.ts'
import { diagnoseCiFailure, type CiDiagnosis, type GateRuleHit, type GateRulesService } from './diagnose.ts'
import type { CiDoctorSettings } from './settings.ts'

export { CI_DOCTOR_MARKER, diagnoseCiFailure, type CiDiagnosis, type CiFailureKind, type GateRuleHit, type GateRulesService } from './diagnose.ts'
export { CiDoctorSettingsSchema, type CiDoctorSettings } from './settings.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    superagentCiDoctor: CiDoctorService
    gateRules?: GateRulesService
  }
}

/** Cordis service diagnosing CI failures, distinguishing flaky infrastructure from code defects and engineering faults, and advising fixes. */
export class CiDoctorService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'superagentCiDoctor')
  }

  async advise(model: { provider: string; model: string }, summary: string, signal?: AbortSignal): Promise<string> {
    return completeAnalysis(
      this.ctx,
      model,
      '你是资深的 CI 排障工程师。用不超过 3 条简洁中文要点给出最可能的根因和具体修复建议，不要编造不存在的文件。',
      summary.slice(0, 2500),
      800,
      signal,
    )
  }

  diagnose(input: {
    number: number
    summary: string
    priorReruns: number
    isAgentPr: boolean
    settings: CiDoctorSettings
    llmAdvice?: string
    gateHit?: GateRuleHit | null
  }): CiDiagnosis {
    return diagnoseCiFailure(input)
  }
}

export const name = 'dsh-superagent-ci-doctor'
export const inject = ['llm']
export const Config = s.object({})
export function apply(ctx: Context): void {
  ctx.plugin(CiDoctorService)
}
