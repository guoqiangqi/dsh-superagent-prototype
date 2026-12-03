/** One review agent plugin. The bundle inserts it once per agent so each focus, model and switch is its own config. */
import type { Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { ReviewAgent } from './registry.ts'

export const name = 'dsh-superagent-reviewer'
export const inject = ['superagentReview']
const ReviewerSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
  name: z.string().trim().min(1).max(80),
  focus: z.string().trim().min(1).max(4000),
  enabled: z.boolean(),
  provider: z.string().trim().max(80),
  model: z.string().trim().max(120),
  reasoningEffort: z.string().trim().max(40).default(''),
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

/** Parses one reviewer plugin. A provider without a model, or the reverse, is refused. */
export function reviewerOf(config: { id: string; name: string; focus: string; enabled: boolean; provider: string; model: string; reasoningEffort?: string }): ReviewAgent {
  const parsed = ReviewerSchema.parse(config)
  if (!parsed.provider !== !parsed.model) throw new Error(`Reviewer ${parsed.id} needs both a provider and a model, or neither`)
  const { provider, model, reasoningEffort, ...agent } = parsed
  return { ...agent, model: provider && model ? { provider, model, ...reasoningEffort ? { reasoningEffort } : {} } : null }
}

export function apply(ctx: Context, config: ReturnType<typeof Config>): void {
  const agent = reviewerOf(config)
  ctx.effect(() => ctx.superagentReview.add(agent))
}
