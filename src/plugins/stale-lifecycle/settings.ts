/** Settings for the stale-lifecycle plugin (periodic stale reminder & auto-close governance for both Issues and PRs). */
import { z } from 'zod'

const Label = z.string().trim().min(1).max(50).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'A repository label name')

export const StaleSettingsSchema = z.object({
  closePr: z.boolean().optional(),
  exemptMilestones: z.array(z.string()).optional(),
  enabled: z.boolean().default(false),
  /** Days of inactivity before warning a normal open Issue. */
  issueWarnDays: z.number().int().min(1).max(3650).default(14),
  /** Days after warning (total inactivity) before auto-closing an inactive Issue. */
  issueCloseDays: z.number().int().min(1).max(365).default(21),
  /** Days of inactivity before warning an open Pull Request. */
  prWarnDays: z.number().int().min(1).max(365).default(14),
  /** Days of inactivity before auto-closing an abandoned Pull Request. */
  prCloseDays: z.number().int().min(2).max(365).default(30),
  /** Shorter inactivity threshold for Issues failing `issue-check-failed` awaiting author clarification. */
  checkFailedWarnDays: z.number().int().min(1).max(90).default(5),
  checkFailedCloseDays: z.number().int().min(2).max(180).default(10),
  /** Label added when an Issue or PR is marked stale. */
  staleLabel: Label.default('stale'),
  /** Items carrying any of these labels are never warned or closed by stale governance. */
  exemptLabels: z.array(Label).default(['pinned', 'security', 'keep-open']),
  /** Periodic sweep interval in minutes. */
  scanIntervalMinutes: z.number().int().min(10).max(1440).default(60),
  /** Maximum warn/close actions per sweep to stay well within platform API budgets. */
  maxActionsPerRun: z.number().int().min(1).max(100).default(20),
}).strict()
export type StaleSettings = z.infer<typeof StaleSettingsSchema>
