/** Settings for the auto-responder plugin (knowledge-base & resolved-history automatic first response). */
import { z } from 'zod'

const ModelChoiceSchema = z.object({
  provider: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(120),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
}).strict()

export const AutoResponderSettingsSchema = z.object({
  confidenceThreshold: z.number().min(0).max(1).optional(),
  enabled: z.boolean().default(false),
  /** Model override for synthesizing troubleshooting replies; `null` inherits the DSH default model. */
  model: ModelChoiceSchema.nullable().default(null),
  /** Maximum resolved historical Issues/PRs included as references. */
  maxRefs: z.number().int().min(1).max(20).default(3),
  /** Whether to also scan repository docs (README.md / SETUP.md) for quick-answer snippets. */
  scanDocs: z.boolean().default(true),
  /** Enable Issue validity verification (valid / already fixed / expected behavior / out of scope). Default OFF. */
  verifyValidity: z.boolean().default(false),
  /** Enable read-only source-code root-cause attribution during Issue verification. Default OFF. */
  sourceAttribution: z.boolean().default(false),
  /** Enable isolated sandbox reproduction/verification command execution for Bug Issues. Default OFF. */
  sandboxVerify: z.boolean().default(false),
  /** Timeout in seconds for sandbox reproduction verification command. */
  sandboxTimeoutSeconds: z.number().int().min(10).max(300).default(60),
  /** Optional shell command template run during sandbox verification (receives ISSUE_NUMBER and ISSUE_TITLE env vars). */
  sandboxCommand: z.string().trim().max(300).default(''),
}).strict()
export type AutoResponderSettings = z.infer<typeof AutoResponderSettingsSchema>
