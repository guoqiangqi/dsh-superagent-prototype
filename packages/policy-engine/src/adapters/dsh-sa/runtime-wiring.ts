/**
 * Turnkey Runtime Mounting Helper (`createSaRuntimePolicyBridge`) for `superagent/src/app/runtime.ts`.
 *
 * Encapsulates `PolicyGovernanceHub`, `SaPolicyAdapter` (Gate ①), and `PolicyGatedForge` (Gate ③)
 * into a single factory so mounting the entire Policy Engine into `superagent/src/app/runtime.ts`
 * takes ~15 lines at two exact hook points (`ForgeRegistry` + `Engine({ policy })`).
 */
import { compilePolicy } from '../../compiler/merge.ts'
import type { SigRosterBundle } from '../../compiler/sig-roster.ts'
import { PolicyGovernanceHub } from '../../runtime/governance-hub.ts'
import { fromSaSettings, PolicySourceLoader, type LegacySaSettingsLike } from '../../runtime/loader.ts'
import type { PolicySourceMode } from '../../types/index.ts'
import { ForgeProtectedBaselineReader } from './baseline-reader.ts'
import { PolicyGatedForge, type PolicyGatedForgeOptions, type SaForgeLike } from './gated-forge.ts'
import { SaPolicyAdapter, type SaPolicyAdapterOptions, type SaSourceScopeLike } from './sa-policy-adapter.ts'

export interface SaRuntimePolicyBridgeConfig {
  readonly repoKey: string
  readonly repository: string
  readonly targetBranch?: string
  readonly sourceMode?: PolicySourceMode
  readonly getSaSettings: () => LegacySaSettingsLike
  readonly sourceScope?: SaSourceScopeLike
  readonly paused?: () => boolean
  readonly resolveActorRole?: SaPolicyAdapterOptions['resolveActorRole']
  readonly verifyLiveActorPermission?: PolicyGatedForgeOptions['verifyLiveActorPermission']
  readonly getMaintainerPendingCounts?: PolicyGatedForgeOptions['getMaintainerPendingCounts']
  readonly getAuthorizedRepoCollaborators?: PolicyGatedForgeOptions['getAuthorizedRepoCollaborators']
  /** When false, intercepted proactive plugin writes log silently instead of throwing into CommunityDispatch. */
  readonly throwOnIntercept?: boolean
}

export interface SaRuntimePolicyBridge {
  readonly hub: PolicyGovernanceHub
  readonly policyPort: SaPolicyAdapter
  wrapForge<TForge extends SaForgeLike>(rawForge: TForge): PolicyGatedForge
  /** Refreshes active policy from either `sa-panel` settings or `targetBranchCommitSha` + optional `SigRosterBundle`. */
  refreshBaseline(params?: {
    readonly targetBranchCommitSha?: string
    readonly baselineForge?: SaForgeLike
    readonly ownersCandidatePaths?: readonly string[]
    readonly sigRosterBundle?: SigRosterBundle
    readonly panelSettingsHash?: string
  }): Promise<void>
}

export function createSaRuntimePolicyBridge(config: SaRuntimePolicyBridgeConfig): SaRuntimePolicyBridge {
  const targetBranch = config.targetBranch ?? 'master'
  const sourceMode: PolicySourceMode = config.sourceMode ?? 'sa-panel'
  const loader = new PolicySourceLoader(sourceMode)

  const initialCompiled = compilePolicy({
    repoKey: config.repoKey,
    targetBranch,
    baselineCommitSha: sourceMode === 'sa-panel' ? 'panel:boot' : 'bootstrap:l-org',
    sourceMode,
    repoPolicy: sourceMode === 'sa-panel' ? fromSaSettings(config.getSaSettings()) : undefined,
  })

  const hub = new PolicyGovernanceHub({ initialPolicy: initialCompiled })

  const policyPort = new SaPolicyAdapter({
    getCompiledPolicy: () => hub.currentPolicy(),
    repository: config.repository,
    circuitBreaker: hub.circuitBreaker,
    sourceScope: config.sourceScope,
    paused: config.paused,
    resolveActorRole: config.resolveActorRole,
    isTicketTakenOver: ticketId => hub.writeLeases.isTicketFrozen(ticketId),
  })

  function wrapForge<TForge extends SaForgeLike>(rawForge: TForge): PolicyGatedForge {
    return new PolicyGatedForge(rawForge, {
      getCompiledPolicy: () => hub.currentPolicy(),
      circuitBreaker: hub.circuitBreaker,
      verifyLiveActorPermission: config.verifyLiveActorPermission,
      isTicketFrozenOrTakenOver: ticketId => hub.writeLeases.isTicketFrozen(ticketId),
      isWriteLeaseValid: leaseId => hub.writeLeases.isLeaseValid(leaseId),
      getMaintainerPendingCounts: config.getMaintainerPendingCounts,
      getAuthorizedRepoCollaborators: config.getAuthorizedRepoCollaborators,
      getPolicyDiffsSinceSnapshot: snapId => hub.diffsSinceSnapshot(snapId),
      throwOnIntercept: config.throwOnIntercept ?? false,
    })
  }

  async function refreshBaseline(params?: {
    readonly targetBranchCommitSha?: string
    readonly baselineForge?: SaForgeLike
    readonly ownersCandidatePaths?: readonly string[]
    readonly sigRosterBundle?: SigRosterBundle
    readonly panelSettingsHash?: string
  }): Promise<void> {
    const loaded = await loader.load({
      repoKey: config.repoKey,
      targetBranch,
      targetBranchCommitSha: params?.targetBranchCommitSha ?? '',
      reader: params?.baselineForge ? new ForgeProtectedBaselineReader(params.baselineForge) : undefined,
      ownersCandidatePaths: params?.ownersCandidatePaths,
      sigRosterBundle: params?.sigRosterBundle,
      saSettings: config.getSaSettings(),
      panelSettingsHash: params?.panelSettingsHash,
    })
    hub.applyProtectedBaselineUpdate(loaded.policy, [])
  }

  return {
    hub,
    policyPort,
    wrapForge,
    refreshBaseline,
  }
}
