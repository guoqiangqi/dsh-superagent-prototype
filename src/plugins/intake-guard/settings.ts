/** Settings for the intake-guard plugin (developer profiling, rate limiting, spam & prompt-injection defense). */
import { z } from 'zod'

const Label = z.string().trim().min(1).max(50).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'A repository label name')

export const GuardSettingsSchema = z.object({
  duplicateWindowMinutes: z.number().int().nonnegative().optional(),
  maxPendingNonMaintainer: z.number().int().nonnegative().optional(),
  blockEmptyBody: z.boolean().optional(),
  minBodyLength: z.number().int().nonnegative().optional(),
  blockedLogins: z.array(z.string()).optional(),
  enabled: z.boolean().default(false),
  /** Base hourly Issue/PR submission cap for regular/newcomer accounts (trusted/maintainer tiers get higher multipliers). */
  rateLimitPerHour: z.number().int().min(2).max(200).default(10),
  /** Short-window (10-minute) burst cap to stop automated flooding. */
  burstLimitPerTenMin: z.number().int().min(1).max(1000).default(4),
  /** Block obvious spam / promotional / empty-noise submissions before LLM pipelines run. */
  blockSpam: z.boolean().default(true),
  /** Detect and quarantine prompt-injection attempts embedded in Issue/PR bodies. */
  blockPromptInjection: z.boolean().default(true),
  /** Extra-trusted logins (in addition to repo maintainers / allowed overrides) exempt from rate limits. */
  trustedLogins: z.array(z.string().trim().min(1).max(80)).default([]),
  /** Source-configured roster file(s) automatically trusted as maintainers by intake-guard (`none`, `maintainers`, `owners`, or `either`). */
  trustRoster: z.enum(['none', 'maintainers', 'owners', 'either']).default('maintainers'),
  /** Label added when an item is quarantined by the security/anti-spam guard. */
  quarantineLabel: Label.default('needs-human-review'),
  /** When `intake_coarse_screening` egress is `auto`, automatically label and close flood/rate-limited items (defaults to true). */
  autoCloseOnRateLimit: z.boolean().optional(),
}).strict()
export type GuardSettings = z.infer<typeof GuardSettingsSchema>
