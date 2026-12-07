/** Independent Cordis plugin for pre-review PR specification gates and concurrent PR conflict warnings. */
import { Service, type Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import type { ConflictingPullMatch } from '../../analysis/corpus.ts'
import { evaluatePrCheck, type PrCheckResult } from './check.ts'
import type { PrCheckSettings } from './settings.ts'

export { PR_CHECK_MARKER, evaluatePrCheck, type PrCheckResult } from './check.ts'
export { PrCheckSettingsSchema, type PrCheckSettings } from './settings.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    superagentPrCheck: PrCheckService
  }
}

/** Cordis service running deterministic pre-review PR specification gates and concurrent open-PR conflict warnings. */
export class PrCheckService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'superagentPrCheck')
  }

  check(input: {
    number: number
    title: string
    body: string
    changedPaths: readonly string[]
    conflicts: readonly ConflictingPullMatch[]
    settings: PrCheckSettings
    authorTrustTier?: string
    authorScore?: number
  }): PrCheckResult {
    return evaluatePrCheck(input)
  }
}

export const name = 'dsh-superagent-pr-check'
export const Config = s.object({})
export function apply(ctx: Context): void {
  ctx.plugin(PrCheckService)
}
