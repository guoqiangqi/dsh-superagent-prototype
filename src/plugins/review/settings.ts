/** Review settings the management panel saves. They override the installed agents when a pull request is reviewed. */
import { z } from 'zod'
import { OptionalRosterPathSchema, RosterPathSchema } from '../../hosting/roster.ts'
import type { ReviewAgent, ReviewRules } from './registry.ts'
import { reviewerOf } from './reviewer.ts'
const ModelChoiceSchema = z.object({
  provider: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(120),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
}).strict()
const ReviewAgentSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
  name: z.string().trim().min(1).max(80),
  focus: z.string().trim().min(1).max(4000),
  enabled: z.boolean(),
  /** Model override for this reviewer; `null` inherits the DSH default model. */
  model: ModelChoiceSchema.nullable().default(null),
}).strict()

const CORRECTNESS = 'Whether the change does what it claims, including regressions, boundary conditions, error handling, and tests that should cover the new behavior. Ignore style except where it changes behavior.'
const SECURITY = 'Secrets, injection, authorization, unsafe defaults, and untrusted input that reaches a privileged operation. Ignore formatting and naming.'
const MAINTAINABILITY = 'Whether the change fits the owners of the touched paths, keeps interfaces stable, and avoids unrelated edits, duplication, and names that hide behavior. The OWNERS or MAINTAINERS people are the owners of those paths.'

/** The three agents the bundle installs, off and inheriting the DSH default model until enabled/overridden. */
export const DEFAULT_REVIEW_AGENTS = [
  { id: 'correctness', name: 'Correctness', focus: CORRECTNESS, enabled: false, model: null },
  { id: 'security', name: 'Security', focus: SECURITY, enabled: false, model: null },
  { id: 'maintainability', name: 'Maintainability', focus: MAINTAINABILITY, enabled: false, model: null },
] as const

export const ReviewSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  autoReviewOnOpen: z.boolean().optional(),
  incrementalReview: z.boolean().optional(),
  strictMode: z.boolean().optional(),
  maxFiles: z.number().int().nonnegative().optional(),
  ignoreGlobs: z.array(z.string()).optional(),
  checklist: z.array(z.string()).optional(),
  when: z.array(z.enum(['pr_bound', 'head_advanced'])).min(1).default(['pr_bound', 'head_advanced']),
  ownership: z.enum(['owners', 'maintainers', 'either']).default('either'),
  /** Legacy fallback path used when the Source does not configure `ownersFile`. */
  ownersFile: RosterPathSchema.default('OWNERS'),
  /** Legacy optional override; empty string inherits the Source or workflow `maintainersFile`. */
  maintainersFile: OptionalRosterPathSchema.default(''),
  /** When false, pull requests are reviewed even in repositories without OWNERS/MAINTAINERS files. */
  requireOwnership: z.boolean().default(false),
  /** Automated comments from one agent on one pull request. After this, that agent stops and a maintainer is asked to merge or close. */
  maxRounds: z.number().int().min(1).max(10).default(3),
  agents: z.array(ReviewAgentSchema).refine(agents => new Set(agents.map(agent => agent.id)).size === agents.length, 'Duplicate reviewer ids')
    .default(() => DEFAULT_REVIEW_AGENTS.map(agent => ({ ...agent }))),
}).strict()
export type ReviewSettings = z.infer<typeof ReviewSettingsSchema>

/**
 * The rule and agents a review uses. A saved row replaces the installed agent with the same id.
 * An installed agent with no saved row keeps the plugin values.
 */
export function appliedReview(
  installed: readonly ReviewAgent[],
  saved: ReviewSettings,
  workflowMaintainersFile = 'MAINTAINERS',
  sourceRoster?: { maintainersFile?: string; ownersFile?: string },
): { rules: ReviewRules; agents: ReviewAgent[] } {
  const rows = new Map(saved.agents.map(agent => [agent.id, agent]))
  const ownersFile = sourceRoster?.ownersFile?.trim() || saved.ownersFile
  const maintainersFile = sourceRoster?.maintainersFile?.trim() || saved.maintainersFile || workflowMaintainersFile
  return {
    rules: {
      when: saved.when,
      ownership: saved.ownership,
      ownersFile,
      maintainersFile,
      requireOwnership: saved.requireOwnership,
    },
    agents: installed.map(agent => { const row = rows.get(agent.id); return row ? reviewerOf(row) : agent }),
  }
}
