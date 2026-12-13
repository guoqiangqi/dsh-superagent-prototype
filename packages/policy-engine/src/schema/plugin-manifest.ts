/**
 * Static PluginManifest Schema & L-Sys Zero-Write-Credential Validator.
 */
import { z } from 'zod'
import { SCENARIO_IDS, WORKFLOW_PLUGIN_SLOT_IDS, WORKFLOW_STAGES, type PluginManifest } from '../types/index.ts'
import { PolicyInvariantError } from './l-sys.ts'

export const PluginManifestSchema = z
  .object({
    pluginId: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    version: z.string().trim().min(1).max(64),
    slotId: z.enum(WORKFLOW_PLUGIN_SLOT_IDS).optional(),
    triggersOnStages: z.array(z.enum(WORKFLOW_STAGES)).min(1),
    scenarioId: z.enum(SCENARIO_IDS).optional(),
    readOnlyDataSources: z.array(z.enum(['platform_api', 'corpus_sqlite', 'ci_logs', 'git_tree', 'gate_rules_db'])),
    resourceLimits: z
      .object({
        timeoutSeconds: z.number().int().min(1).max(3600),
        maxTokens: z.number().int().min(1).optional(),
      })
      .strict(),
    requiresWriteToken: z.literal(false),
  })
  .strict()

/**
 * Validates and registers a static PluginManifest.
 * Explicitly rejects any manifest requesting external write credentials under L-Sys.
 */
export function validatePluginManifest(manifest: unknown): PluginManifest {
  if (
    typeof manifest === 'object'
    && manifest !== null
    && 'requiresWriteToken' in manifest
    && (manifest as { requiresWriteToken?: unknown }).requiresWriteToken !== false
  ) {
    throw new PolicyInvariantError(
      'L_SYS_PLUGIN_WRITE_TOKEN_FORBIDDEN',
      'Domain plugins are strictly forbidden from requesting platform write credentials (requiresWriteToken must be false)',
    )
  }
  const parsed = PluginManifestSchema.safeParse(manifest)
  if (!parsed.success) {
    const detail = parsed.error.issues.map(i => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ')
    throw new PolicyInvariantError('INVALID_PLUGIN_MANIFEST', `Invalid PluginManifest: ${detail}`)
  }
  return parsed.data
}
