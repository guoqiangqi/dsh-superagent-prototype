/** Independent Cordis plugin for periodic stale-lifecycle governance across open Issues and PRs. */
import { Service, type Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import type { StaleStateRecord } from '../../analysis/corpus.ts'
import type { CorpusItem } from '../../analysis/retrieve.ts'
import { evaluateStale, type StaleDecision } from './sweep.ts'
import type { StaleSettings } from './settings.ts'

export { STALE_MARKER, evaluateStale, type StaleActionKind, type StaleDecision } from './sweep.ts'
export { StaleSettingsSchema, type StaleSettings } from './settings.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    superagentStale: StaleLifecycleService
  }
}

/** Cordis service evaluating two-stage stale warnings and auto-close decisions for inactive open Issues and PRs. */
export class StaleLifecycleService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'superagentStale')
  }

  evaluate(input: {
    item: CorpusItem
    state?: StaleStateRecord
    checkFailedLabel: string
    settings: StaleSettings
    nowMs?: number
  }): StaleDecision {
    return evaluateStale(input)
  }
}

export const name = 'dsh-superagent-stale-lifecycle'
export const Config = s.object({})
export function apply(ctx: Context): void {
  ctx.plugin(StaleLifecycleService)
}
