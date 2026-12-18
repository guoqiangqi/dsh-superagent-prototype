/** Settings for the ci-doctor plugin (CI failure classification, flaky auto-rerun, and worker self-healing). */
import { z } from 'zod'

const ModelChoiceSchema = z.object({
  provider: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(120),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
}).strict()

export const CiDoctorSettingsSchema = z.object({
  autoDiagnoseFailures: z.boolean().optional(),
  maxLogLines: z.number().int().nonnegative().optional(),
  ignoreJobs: z.array(z.string()).optional(),
  enabled: z.boolean().default(false),
  /** Optional model override for deep root-cause summaries; deterministic classification runs even without a model. */
  model: ModelChoiceSchema.nullable().default(null),
  /** Automatically re-run failed CI jobs classified as transient infrastructure / network / flaky errors. */
  autoRerunFlaky: z.boolean().default(true),
  /** Maximum automatic re-runs per PR head commit to prevent infinite retry loops. */
  maxReruns: z.number().int().min(1).max(5).default(2),
  /** Automatically notify/wake the orchestrator/worker to self-heal when an agent-owned PR fails CI due to code errors. */
  autoWakeWorker: z.boolean().default(true),
}).strict()
export type CiDoctorSettings = z.infer<typeof CiDoctorSettingsSchema>
