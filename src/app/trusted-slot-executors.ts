import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  validatePluginManifest, WORKFLOW_PLUGIN_SLOT_REGISTRY,
  type PluginManifest, type WorkflowPluginSlotId, type WorkflowStage,
} from '@community-workflows/policy-engine'
import type { ThirdPartyPluginManifest } from './governance-slot-adapters.ts'
import type { PolicyEngineBridge } from './policy-engine-bridge.ts'

export const REFERENCE_OWNER_MANIFEST: PluginManifest = {
  pluginId: 'reference-owner-rotation', slotId: 'issue.triage-assign', version: '1.0.0',
  scenarioId: 'reviewer_recommendation', triggersOnStages: ['I1'], resourceLimits: { timeoutSeconds: 2 },
  readOnlyDataSources: [], requiresWriteToken: false,
}

type SlotKey = { slotId?: WorkflowPluginSlotId; pluginId: string; version: string }
const key = (slot: SlotKey) => JSON.stringify([slot.slotId, slot.pluginId, slot.version])

interface InstalledWorker { readonly manifest: PluginManifest; readonly path: string }

/** This code-only catalogue is independent of repository manifests. No YAML value resolves to a path. */
export class TrustedSlotExecutors {
  private readonly installed = new Map<string, InstalledWorker>()

  constructor() {
    this.install(REFERENCE_OWNER_MANIFEST, new URL(import.meta.url.endsWith('.ts') ? './slot-worker.ts' : './slot-worker.js', import.meta.url))
  }

  install(raw: PluginManifest, module: URL): void {
    const manifest = validatePluginManifest(raw)
    const slot = manifest.slotId && WORKFLOW_PLUGIN_SLOT_REGISTRY[manifest.slotId]
    if (!slot?.openEcosystemSlot || !slot.replaceableSlot || !manifest.triggersOnStages.every(stage => slot.stages.includes(stage))
      || slot.defaultPluginIds.includes(manifest.pluginId) || manifest.readOnlyDataSources.length
      || module.protocol !== 'file:' || this.installed.has(key(manifest))) {
      throw new Error('L-Sys: invalid or duplicate trusted slot executor')
    }
    if (manifest.slotId === 'issue.triage-assign' && manifest.scenarioId !== 'reviewer_recommendation') {
      throw new Error('L-Sys: triage must use reviewer_recommendation')
    }
    this.installed.set(key(manifest), { manifest, path: fileURLToPath(module) })
  }

  async choose(policy: PolicyEngineBridge, binding: ThirdPartyPluginManifest, input: {
    repoKey: string; source: string; stage: WorkflowStage; number: number; candidateCount: number
  }): Promise<{ mode: 'auto' | 'draft' | 'shadow'; index: number } | undefined> {
    const worker = this.installed.get(key(binding))
    if (!worker || binding.readsFrom.length || binding.writesTo.length) return undefined
    const { manifest } = worker
    const compiled = policy.getCompiled(input.repoKey)
    const active = compiled.orchestration.slotPlugins?.[binding.slotId]
    if (!active || key(active) !== key(binding) || !manifest.triggersOnStages.includes(input.stage)) return undefined
    const plan = () => policy.resolveExecutionPlan(new Map([[manifest.pluginId, manifest]]), {
      stage: input.stage, changedPaths: [], targetBranch: compiled.snapshot.targetBranch,
      ticketId: [input.source, input.repoKey, binding.slotId, input.number].join(':'),
      mandate: { actorLogin: 'slot-host', strength: 'inferred', allowedActions: ['read_analyze'], pinnedSnapshot: compiled.snapshot },
      circuitState: policy.service.getCircuitBreaker().snapshot(),
    }, input.repoKey).runnablePlugins.find(plugin => key(plugin) === key(binding))
    const selected = plan()
    if (!selected || selected.effectiveEgressMode === 'off') return undefined

    const reply = await new Promise<string>((resolve, reject) => {
      // Fresh process for each call. No shell, inherited env, user-supplied argv or credential-bearing context.
      const child = execFile(process.execPath, [
        '--permission', '--allow-fs-read=' + worker.path, '--max-old-space-size=64', worker.path,
      ], { env: {}, timeout: Math.min(manifest.resourceLimits.timeoutSeconds * 1000, 5000),
        killSignal: 'SIGKILL', maxBuffer: 4096, encoding: 'utf8' },
      (error, output) => error ? reject(error) : resolve(output))
      child.stdin?.on('error', reject)
      child.stdin?.end(JSON.stringify({ number: input.number, candidateCount: input.candidateCount }))
    })
    const result = JSON.parse(reply)
    if (!result || key(result) !== key(binding) || !Number.isSafeInteger(result.index)
      || result.index < 0 || result.index >= input.candidateCount || Object.keys(result).length !== 4) {
      throw new Error('Invalid slot output')
    }
    // A version change, switch-off or circuit transition during execution invalidates this result.
    if (!policy.getFeatureFlags().thirdPartySlotManifestLoader
      || policy.getCompiled(input.repoKey).snapshot.snapshotId !== compiled.snapshot.snapshotId
      || plan()?.effectiveEgressMode !== selected.effectiveEgressMode) return undefined
    return { mode: selected.effectiveEgressMode, index: result.index }
  }
}
