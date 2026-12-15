/**
 * Policy Gate ②: PluginManifest Zero-Credential Verification, Asset Mounting & Verification Matrix Resolution.
 */
import { matchesAnyGlob, matchesTargetBranch } from '../compiler/glob.ts'
import { validatePluginManifest } from '../schema/plugin-manifest.ts'
import { resolveWorkflowPluginSlot } from '../schema/workflow-topology.ts'
import { resolveEffectiveEgressMode } from '../runtime/circuit-breaker.ts'
import type {
  CompiledPolicy,
  ExecutionPlan,
  ExecutionPlanInput,
  MountedSemanticAsset,
  PluginManifest,
  ResolveExecutionPlanFn,
  VerificationRequirement,
  WorkflowPluginSlotId,
} from '../types/index.ts'

function uniqueStrings(items: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(items)])
}

// The planning and acceptance paths must agree. An unknown diff cannot waive a required job.
export function matchingVerificationRules(compiled: CompiledPolicy, branch: string, paths: readonly string[]) {
  return compiled.verification.rules.filter(rule =>
    matchesTargetBranch(rule.targetBranches, branch)
    && (!paths.length || !rule.paths.length || paths.some(path => matchesAnyGlob(rule.paths, path))))
}

/** A missing PR diff cannot waive branch checks. An Issue with no files does not schedule PR verification. */
export function resolveVerificationRequirement(
  compiled: CompiledPolicy,
  branch: string,
  paths: readonly string[],
  kind: 'pr' | 'issue' = 'pr',
): VerificationRequirement {
  const rules = kind === 'issue' && !paths.length ? [] : matchingVerificationRules(compiled, branch, paths)
  const requiredCiJobs = uniqueStrings(rules.flatMap(rule => rule.requiredCiJobs))
  const requiredHardwareLabels = uniqueStrings(rules.flatMap(rule => rule.requiredHardwareLabels))
  const isDocOnlyExempt = kind === 'pr' && paths.length > 0
    && compiled.business.workflow.requireCiForMerge !== true
    && !requiredCiJobs.length && !requiredHardwareLabels.length
    && paths.every(path => matchesAnyGlob(compiled.verification.docOnlyExemptGlobs, path))
  return Object.freeze({
    matchedRuleIds: uniqueStrings(rules.map(rule => rule.id)),
    requiredCiJobs,
    requiredHardwareLabels,
    optionalCiJobs: uniqueStrings(rules.flatMap(rule => rule.optionalCiJobs)),
    isDocOnlyExempt,
  })
}

export const resolveExecutionPlan: ResolveExecutionPlanFn = (
  compiled: CompiledPolicy,
  manifests: ReadonlyMap<string, PluginManifest>,
  input: ExecutionPlanInput,
): ExecutionPlan => {
  // 1. Validate all registered PluginManifests against L-Sys (requiresWriteToken === false)
  const validatedManifests: PluginManifest[] = []
  for (const rawManifest of manifests.values()) {
    validatedManifests.push(validatePluginManifest(rawManifest))
  }

  // 2. Select runnable plugins for current stage
  const runnablePlugins: {
    readonly pluginId: string
    readonly version: string
    readonly slotId?: WorkflowPluginSlotId
    readonly config: Readonly<Record<string, unknown>>
    readonly effectiveEgressMode: 'off' | 'shadow' | 'draft' | 'auto'
  }[] = []
  let anyCircuitTripped = false

  for (const manifest of validatedManifests) {
    if (!manifest.triggersOnStages.includes(input.stage)) continue

    const isFloor = compiled.orchestration.floorPlugins.has(manifest.pluginId)
    const pluginPolicy = compiled.orchestration.plugins[manifest.pluginId]
    const enabled = isFloor ? true : (pluginPolicy?.enabled ?? true)
    if (!enabled) continue

    const repoMode = manifest.scenarioId
      ? compiled.egress.scenarios[manifest.scenarioId]
      : 'auto'
    const { effectiveMode, circuitTripped } = resolveEffectiveEgressMode(
      repoMode,
      input.circuitState,
      manifest.scenarioId,
      manifest.pluginId,
    )
    if (circuitTripped) anyCircuitTripped = true

    // Skip non-floor plugins whose effective egress mode is `off` to avoid wasted LLM/CI work
    if (effectiveMode === 'off' && !isFloor) continue

    const resolvedSlot = resolveWorkflowPluginSlot(manifest.pluginId, {
      stage: input.stage,
      explicitSlotId: manifest.slotId,
    })

    const binding = resolvedSlot && compiled.orchestration.slotPlugins?.[resolvedSlot.slotId]
    // Only select a replacement that the host actually supplied for this slot, version and stage.
    // Keep the built-in fallback when the replacement is absent or disabled. Floors always run.
    if (binding && !isFloor && !input.enableSlotOverrides && !resolvedSlot!.defaultPluginIds.includes(manifest.pluginId)) continue
    if (binding && !isFloor && input.enableSlotOverrides) {
      const selected = validatedManifests.find(m => m.slotId === binding.slotId
        && m.pluginId === binding.pluginId && m.version === binding.version
        && m.triggersOnStages.includes(input.stage)
        && compiled.orchestration.plugins[m.pluginId]?.enabled !== false
        && resolveEffectiveEgressMode(m.scenarioId ? compiled.egress.scenarios[m.scenarioId] : 'auto',
          input.circuitState, m.scenarioId, m.pluginId).effectiveMode !== 'off')
      if (selected ? selected !== manifest : !resolvedSlot!.defaultPluginIds.includes(manifest.pluginId)) continue
    }

    runnablePlugins.push(
      Object.freeze({
        pluginId: manifest.pluginId,
        version: manifest.version,
        ...(resolvedSlot ? { slotId: resolvedSlot.slotId } : {}),
        config: pluginPolicy?.config ?? Object.freeze({}),
        effectiveEgressMode: effectiveMode,
      }),
    )
  }

  // 3. Resolve semantic assets (Skill / SDD metadata pinned to protected baselineCommitSha)
  const mountedAssets: MountedSemanticAsset[] = compiled.orchestration.skillsAndSpecs.filter(asset => {
    if (!asset.stages.includes(input.stage)) return false
    if (input.changedPaths.length === 0) {
      return asset.appliesToPaths.includes('**') || asset.appliesToPaths.includes('*')
    }
    return input.changedPaths.some(filePath => matchesAnyGlob(asset.appliesToPaths, filePath))
  })

  // 4. Resolve verification matrix (required CI jobs, NPU hardware tags, doc-only exemption)
  return Object.freeze({
    runnablePlugins: Object.freeze(runnablePlugins),
    mountedAssets: Object.freeze(mountedAssets),
    verification: resolveVerificationRequirement(compiled, input.targetBranch, input.changedPaths, input.stage.startsWith('P') ? 'pr' : 'issue'),
    sandboxConstraints: Object.freeze({
      injectPlatformCredentials: false,
      allowPushExternalFork: false,
      networkIsolated: true,
    }),
    trace: Object.freeze({
      snapshotId: compiled.snapshot.snapshotId,
      evaluatedDomainHash: compiled.snapshot.domains.orchestration,
      baselineCommitSha: compiled.snapshot.baselineCommitSha,
      gate: 'G2_ORCHESTRATE',
      circuitTripped: anyCircuitTripped,
      reasonCode: 'EXECUTION_PLAN_RESOLVED',
    }),
  })
}
