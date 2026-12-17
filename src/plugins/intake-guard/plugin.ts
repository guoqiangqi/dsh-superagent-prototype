/** Independent Cordis plugin for developer profiling, rate limiting, and anti-spam/prompt-injection guard. */
import { Service, type Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import type { CorpusStore } from '../../analysis/corpus.ts'
import { recordDeveloperSignal, touchDeveloperProfile, type ProfileContext } from './profile.ts'
import { evaluateGuard, type GuardDecision } from './scan.ts'
import type { GuardSettings } from './settings.ts'

export { GUARD_MARKER, evaluateGuard, type GuardDecision, type GuardOutcome } from './scan.ts'
export { computeTrust, rateMultiplier, recordDeveloperSignal, touchDeveloperProfile, type ProfileContext } from './profile.ts'
export { GuardSettingsSchema, type GuardSettings } from './settings.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    superagentGuard: IntakeGuard
  }
}

/** Cordis service evaluating developer reputation profiles, tiered rate limits, anti-spam, and prompt-injection rules. */
export class IntakeGuard extends Service {
  constructor(ctx: Context) {
    super(ctx, 'superagentGuard')
  }

  check(
    store: CorpusStore,
    profileCtx: ProfileContext,
    input: { title: string; body: string; pull: boolean; isEdit?: boolean; autoCloseOnRateLimit?: boolean },
    settings: GuardSettings,
  ): { decision: GuardDecision; score: number; trustTier: string } {
    const isEdit = Boolean(input.isEdit)
    const profile = touchDeveloperProfile(store, profileCtx, input.pull, Date.now(), !isEdit, !isEdit)
    const decision = evaluateGuard({
      title: input.title,
      body: input.body,
      pull: input.pull,
      isEdit,
      ...(input.autoCloseOnRateLimit !== undefined ? { autoCloseOnRateLimit: input.autoCloseOnRateLimit } : {}),
      profile,
      settings,
    })
    if (decision.outcome === 'spam') {
      const updated = recordDeveloperSignal(store, profileCtx, { spamHits: 1 })
      return { decision, score: updated.score, trustTier: updated.trustTier }
    }
    if (decision.outcome === 'prompt_injection') {
      const updated = recordDeveloperSignal(store, profileCtx, { injectionHits: 1 })
      return { decision, score: updated.score, trustTier: updated.trustTier }
    }
    return { decision, score: profile.score, trustTier: profile.trustTier }
  }
}

export const name = 'dsh-superagent-intake-guard'
export const Config = s.object({})
export function apply(ctx: Context): void {
  ctx.plugin(IntakeGuard)
}
