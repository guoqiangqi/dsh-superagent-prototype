/** Settings for the issue-triage-label plugin (structured labels, priority, good-first-issue, and bug root-cause hints). */
import { z } from 'zod'

const ModelChoiceSchema = z.object({
  provider: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(120),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
}).strict()

export const TriageLabelSettingsSchema = z.object({
  roster: z.enum(['maintainers', 'owners', 'either']).optional(),
  autoAssign: z.boolean().optional(),
  labelRules: z.record(z.string(), z.array(z.string())).optional(),
  defaultLabels: z.array(z.string()).optional(),
  enabled: z.boolean().default(false),
  /** Optional model override for richer classification; works deterministically even when no model is available. */
  model: ModelChoiceSchema.nullable().default(null),
  /** Add `priority/P0`, `priority/P1`, or `priority/P2` labels. */
  autoPriority: z.boolean().default(true),
  /** Identify self-contained docs/small-fix issues as `good-first-issue`. */
  autoGoodFirstIssue: z.boolean().default(true),
  /** Legacy static root-cause hint comment; defaults to false because root-cause attribution belongs to issue-verify. */
  rootCauseHints: z.boolean().default(false),
}).strict()
export type TriageLabelSettings = z.infer<typeof TriageLabelSettingsSchema>
