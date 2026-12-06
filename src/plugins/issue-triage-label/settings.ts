/** Settings for the issue-triage-label plugin (structured labels, priority, good-first-issue, and bug root-cause hints). */
import { z } from 'zod'

const ModelChoiceSchema = z.object({
  provider: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(120),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
}).strict()

export const TriageLabelSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  /** Optional model override for richer classification; works deterministically even when no model is available. */
  model: ModelChoiceSchema.nullable().default(null),
  /** Add `priority/P0`, `priority/P1`, or `priority/P2` labels. */
  autoPriority: z.boolean().default(true),
  /** Identify self-contained docs/small-fix issues as `good-first-issue`. */
  autoGoodFirstIssue: z.boolean().default(true),
  /** Post a root-cause context hint comment referencing suspect file paths & recent merged PRs for bug reports. */
  rootCauseHints: z.boolean().default(true),
}).strict()
export type TriageLabelSettings = z.infer<typeof TriageLabelSettingsSchema>
