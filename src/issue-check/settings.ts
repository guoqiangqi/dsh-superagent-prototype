/** Issue-check settings saved from the management panel. The plugin only runs the check. */
import { z } from 'zod'

const Label = z.string().trim().min(1).max(50).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'A GitHub label name')
export const IssueCheckSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  provider: z.string().trim().max(80).default(''),
  model: z.string().trim().max(120).default(''),
  passedLabel: Label.default('issue-check-passed'),
  failedLabel: Label.default('issue-check-failed'),
  /** While on, an issue cannot become a ticket until the latest check passed. */
  blockAccept: z.boolean().default(true),
}).strict().refine(value => !value.provider === !value.model, { message: 'Issue check needs both a provider and a model, or neither' })
export type IssueCheckSettings = z.infer<typeof IssueCheckSettingsSchema>
