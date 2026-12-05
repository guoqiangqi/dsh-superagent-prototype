/** Review registry plugin: the rule superagent schedules, and the model call each registered agent uses. */
import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { ReviewRegistry, type ReviewModel } from './registry.ts'

export const name = 'dsh-superagent-review'
export const inject = ['llm']
const When = z.enum(['pr_bound', 'head_advanced'])
const RulesSchema = z.object({
  when: z.array(When).min(1),
  ownership: z.enum(['owners', 'maintainers', 'either']),
  ownersFile: z.string().regex(/^[A-Za-z0-9_./-]+$/).refine(path => !path.split('/').includes('..'), 'A relative path'),
  maintainersFile: z.string().regex(/^[A-Za-z0-9_./-]+$/).refine(path => !path.split('/').includes('..'), 'A relative path'),
  requireOwnership: z.boolean(),
}).strict()
export const Config = s.object({
  when: s.string().default('pr_bound,head_advanced').description('Comma-separated events that schedule a review: pr_bound, head_advanced.'),
  ownership: s.string().default('either').description('Which file must cover a changed path: owners, maintainers, or either.'),
  ownersFile: s.string().default('OWNERS').description('OWNERS filename, nearest directory toward the repository root.'),
  maintainersFile: s.string().default('MAINTAINERS').description('MAINTAINERS filename, nearest directory toward the repository root.'),
  requireOwnership: s.boolean().default(true).description('Skip a pull request when no ownership file covers its changed paths.'),
})

/** Parses the registry plugin config. An unknown event or ownership value fails the plugin load. */
export function rulesOf(config: { when: string; ownership: string; ownersFile: string; maintainersFile: string; requireOwnership: boolean }) {
  const when = config.when.split(',').map(item => item.trim()).filter(Boolean)
  return RulesSchema.parse({ ...config, when })
}

/** One model call for a review agent. The text is the comment; thinking and tool calls are ignored. */
export async function completeReview(llm: Context['llm'], model: ReviewModel, system: string, user: string, signal?: AbortSignal): Promise<string> {
  const prepared = await llm.prepareCall({ provider: model.provider, model: model.model, maxTokens: 8000,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) }, signal)
  let text = ''
  let finish = ''
  // The stream must reuse the prepared config. Defaults such as reasoning effort are filled in there, and a different maxTokens is rejected.
  for await (const chunk of prepared.stream({ ...prepared.config,
    system, messages: [{ role: 'user', content: [{ type: 'text', text: user }] }], signal })) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'finish') {
      finish = chunk.reason.kind
      if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') throw new Error(chunk.reason.failure.message)
    }
  }
  const written = text.trim()
  if (!written) throw new Error(finish === 'max-tokens' ? 'empty: the model stopped at the token limit' : 'empty')
  return written
}

export function apply(ctx: Context, config: ReturnType<typeof Config>): void {
  new ReviewRegistry(ctx, rulesOf(config), (model, system, user, signal) => completeReview(ctx.llm, model, system, user, signal))
}
