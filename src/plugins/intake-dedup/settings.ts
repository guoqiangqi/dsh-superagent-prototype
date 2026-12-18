/** Settings for the intake-dedup plugin (duplicate/related Issue & PR detection before checks and review). */
import { z } from 'zod'

const Label = z.string().trim().min(1).max(50).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'A repository label name')
const ModelChoiceSchema = z.object({
  provider: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(120),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
}).strict()

export const DedupSettingsSchema = z.object({
  similarityThreshold: z.number().min(0).max(1).optional(),
  lookbackDays: z.number().int().nonnegative().optional(),
  maxCandidates: z.number().int().nonnegative().optional(),
  excludeLabels: z.array(z.string()).optional(),
  enabled: z.boolean().default(false),
  /** Model override for semantic duplicate/relation judgment; `null` inherits the DSH default model. */
  model: ModelChoiceSchema.nullable().default(null),
  /** Automatically close high-confidence duplicate Issues (and block subsequent issue-check/triage). */
  autoCloseDuplicateIssue: z.boolean().default(true),
  /** Automatically consolidate high-confidence incremental Issues into the canonical Issue and close the secondary one. */
  autoConsolidateIssue: z.boolean().default(true),
  /** Automatically close high-confidence duplicate PRs; when false, marks duplicate and skips auto-review without closing. */
  autoCloseDuplicatePull: z.boolean().default(false),
  /** Maximum historical repository Issues/PRs indexed in the local corpus for hybrid retrieval. */
  lookbackLimit: z.number().int().min(20).max(5000).default(500),
  /** Label added to duplicate or consolidated items. */
  duplicateLabel: Label.default('duplicate'),
}).strict()
export type DedupSettings = z.infer<typeof DedupSettingsSchema>
