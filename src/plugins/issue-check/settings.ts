/** Issue-check settings saved from the management panel. The plugin only runs the check. */
import { z } from 'zod'

const Label = z.string().trim().min(1).max(50).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'A GitHub label name')
const ModelChoiceSchema = z.object({
  provider: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(120),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
}).strict()

export const IssueCheckSettingsSchema = z.object({
  requiredSections: z.array(z.string()).optional(),
  autoComment: z.boolean().optional(),
  enabled: z.boolean().default(false),
  /** Model override for issue checks; `null` inherits the DSH default model. */
  model: ModelChoiceSchema.nullable().default(null),
  passedLabel: Label.default('issue-check-passed'),
  failedLabel: Label.default('issue-check-failed'),
  /** While on, an issue cannot become a ticket until the latest check passed. */
  blockAccept: z.boolean().default(true),
}).strict()
export type IssueCheckSettings = z.infer<typeof IssueCheckSettingsSchema>
