/** Independent Cordis plugin for structured issue labeling (kind/area/priority/good-first-issue) and bug root-cause hints. */
import { Service, type Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import type { CorpusItem } from '../../analysis/retrieve.ts'
import { buildTriageLabelPlan, type TriageLabelPlan } from './classify.ts'
import type { TriageLabelSettings } from './settings.ts'

export { TRIAGE_CONTEXT_MARKER, buildTriageLabelPlan, type IssueKindLabel, type PriorityLabel, type TriageLabelPlan } from './classify.ts'
export { TriageLabelSettingsSchema, type TriageLabelSettings } from './settings.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    superagentTriageLabel: IssueTriageLabel
  }
}

/** Cordis service assigning structured kind/area/priority/good-first-issue labels and bug root-cause context hints. */
export class IssueTriageLabel extends Service {
  constructor(ctx: Context) {
    super(ctx, 'superagentTriageLabel')
  }

  plan(input: {
    item: Pick<CorpusItem, 'number' | 'title' | 'body' | 'labels'>
    moduleNames?: readonly string[]
    recentMerged?: readonly CorpusItem[]
    settings: TriageLabelSettings
  }): TriageLabelPlan {
    return buildTriageLabelPlan(input)
  }
}

export const name = 'dsh-superagent-triage-label'
export const Config = s.object({})
export function apply(ctx: Context): void {
  ctx.plugin(IssueTriageLabel)
}
