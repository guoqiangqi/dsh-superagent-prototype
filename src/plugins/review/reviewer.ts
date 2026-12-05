/** One review agent plugin. The bundle inserts it once per agent so each focus, model and switch is its own config. */
import type { Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { ReviewAgent, ReviewModel } from './registry.ts'

export const name = 'dsh-superagent-reviewer'
export const inject = ['superagentReview']
const ModelChoiceSchema = z.object({
  provider: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(120),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
}).strict()
const ReviewerSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
  name: z.string().trim().min(1).max(80),
  focus: z.string().trim().min(1).max(4000),
  enabled: z.boolean(),
  model: ModelChoiceSchema.nullable().default(null),
}).strict()
export const Config = s.object({
  id: s.string().required().description('Stable id used in an OWNERS or MAINTAINERS agents list.'),
  name: s.string().required().description('Name shown as the author of this agent\'s concern.'),
  focus: s.string().role('textarea').required().description('The only concern this agent reviews.'),
  enabled: s.boolean().default(false).description('Auto-review switch. Off skips the automatic schedule. An explicit @ request still runs the agent.'),
  provider: s.string().default('').description('Model provider route, such as the provider id in the profile.'),
  model: s.string().default('').description('Model id on that provider.'),
  reasoningEffort: s.string().default('').description('Reasoning effort id for that model. Empty uses the model default.'),
})

export type ReviewerInput =
  | { id: string; name: string; focus: string; enabled: boolean; model: ReviewModel | null }
  | { id: string; name: string; focus: string; enabled: boolean; provider: string; model: string; reasoningEffort?: string }

/** Parses one reviewer config (either unified `model: RoleModel | null` or Cordis plugin flat fields). */
export function reviewerOf(config: ReviewerInput): ReviewAgent {
  if ('provider' in config) {
    const provider = config.provider.trim(), model = config.model.trim(), effort = config.reasoningEffort?.trim()
    if (!provider !== !model) throw new Error(`Reviewer ${config.id} needs both a provider and a model, or neither`)
    const parsed = ReviewerSchema.parse({
      id: config.id, name: config.name, focus: config.focus, enabled: config.enabled,
      model: provider && model ? { provider, model, ...effort ? { reasoningEffort: effort } : {} } : null,
    })
    return parsed
  }
  return ReviewerSchema.parse(config)
}

export function apply(ctx: Context, config: ReturnType<typeof Config>): void {
  const agent = reviewerOf(config)
  ctx.effect(() => ctx.superagentReview.add(agent))
}
