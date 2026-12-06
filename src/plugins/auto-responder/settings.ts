/** Settings for the auto-responder plugin (knowledge-base & resolved-history automatic first response). */
import { z } from 'zod'

const ModelChoiceSchema = z.object({
  provider: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(120),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
}).strict()

export const AutoResponderSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  /** Model override for synthesizing troubleshooting replies; `null` inherits the DSH default model. */
  model: ModelChoiceSchema.nullable().default(null),
  /** Maximum resolved historical Issues/PRs included as references. */
  maxRefs: z.number().int().min(1).max(8).default(3),
  /** Whether to also scan repository docs (README.md / SETUP.md) for quick-answer snippets. */
  scanDocs: z.boolean().default(true),
}).strict()
export type AutoResponderSettings = z.infer<typeof AutoResponderSettingsSchema>
