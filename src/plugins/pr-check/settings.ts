/** Settings for the pr-check plugin (pre-review PR specification gate & concurrent PR conflict warning). */
import { z } from 'zod'

const Label = z.string().trim().min(1).max(50).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'A repository label name')

export const PrCheckSettingsSchema = z.object({
  maxDiffLines: z.number().int().nonnegative().optional(),
  allowedTitlePattern: z.string().optional(),
  roster: z.enum(['maintainers', 'owners', 'either']).optional(),
  enabled: z.boolean().default(false),
  /** Require PR description to reference an Issue (e.g. Fixes #123 / Refs #123). */
  requireIssueRef: z.boolean().default(false),
  /** Minimum meaningful PR description length (characters). */
  minDescriptionLength: z.number().int().min(0).max(500).default(20),
  /** Warn or fail when a PR touches more files than this threshold (encourages smaller PRs). */
  maxChangedFiles: z.number().int().min(5).max(500).default(50),
  /** Block PRs that add sensitive files (.env, private keys, credentials) or inline secret tokens. */
  blockSecrets: z.boolean().default(true),
  /** Require a `Signed-off-by:` DCO trailer in the PR description. */
  requireDco: z.boolean().default(false),
  /** Warn when changed paths overlap with other open PRs in `corpus.sqlite`. */
  conflictWarning: z.boolean().default(true),
  /** Short-circuit expensive multi-agent AI Review when mandatory PR checks fail. */
  blockReviewOnFail: z.boolean().default(true),
  passedLabel: Label.default('pr-check-passed'),
  failedLabel: Label.default('pr-check-failed'),
}).strict()
export type PrCheckSettings = z.infer<typeof PrCheckSettingsSchema>
