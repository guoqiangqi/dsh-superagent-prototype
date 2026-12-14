/**
 * Explicit Feature Flags for external/environment-dependent governance capabilities
 * aligned with `docs/architecture.md` (1+10 workflow plugin slots & Three-Stores-One-Profile).
 *
 * ALL flags default to `false` (OFF) so the current production main workflow remains
 * 100% deterministic and unaffected until external CI/NPU/Sandbox/3rd-party infra is ready.
 */

export interface GovernanceFeatureFlags {
  /** `issue.sandbox-repro`: zero-credential container sandbox reproduction + `good first issue` claim window. */
  readonly sandboxReproExecution: boolean
  /** `issue.assisted-fix`: recheck unclaimed `good first issue` after the claim window and request authorization. */
  readonly assistedFixAutoClaim: boolean
  /** `pr.eval-dispatch` & `pr.ci-orchestrator`: external CI/NPU priority queue, job trimming & bounded flaky rerun. */
  readonly externalCiNpuOrchestrator: boolean
  /** `pr.merge-acceptance`: mandatory Commit-SHA-bound physical NPU hardware receipt check before merge. */
  readonly npuShaHardwareReceiptGate: boolean
  /** `pr.delivery-closure`: post-terminal criterion commit, dual-profile feedback & linked Issue closure summary. */
  readonly deliveryClosureAssetFeedback: boolean
  /** Open Ecosystem Slots: third-party `PluginManifest` dynamic slot registration & validation. */
  readonly thirdPartySlotManifestLoader: boolean
  /** Reverse Re-check Path B: automatically dispatch/wake matching in-flight tickets on `retroactive=true` policy changes. */
  readonly retroactiveSpecRecheckDispatch: boolean
  /** Automatic workflow integration with external Python profile plugins (`dsh-contributor-trust-gate` & `dsh-maintainer-triage`). */
  readonly externalProfilePlugins: boolean
  /** Strict WriteLease enforcement on worker branch-push CLI commands (`git push` / `gitcode push`). */
  readonly strictWriteLeaseGuard: boolean
  /** Live platform collaborator API check on high-risk Gate ③ egress writes (when OFF, uses local compiled RBAC). */
  readonly livePlatformPermissionCheck: boolean
}

export type GovernanceFeatureFlagKey = keyof GovernanceFeatureFlags

export const GOVERNANCE_FEATURE_FLAG_ENV_MAP: Readonly<Record<GovernanceFeatureFlagKey, string>> = Object.freeze({
  sandboxReproExecution: 'COMMUNITY_ENABLE_SANDBOX_REPRO',
  assistedFixAutoClaim: 'COMMUNITY_ENABLE_ASSISTED_FIX_AUTO_CLAIM',
  externalCiNpuOrchestrator: 'COMMUNITY_ENABLE_EXTERNAL_CI_NPU',
  npuShaHardwareReceiptGate: 'COMMUNITY_ENABLE_NPU_SHA_RECEIPT_GATE',
  deliveryClosureAssetFeedback: 'COMMUNITY_ENABLE_DELIVERY_ASSET_FEEDBACK',
  thirdPartySlotManifestLoader: 'COMMUNITY_ENABLE_3P_SLOT_PLUGINS',
  retroactiveSpecRecheckDispatch: 'COMMUNITY_ENABLE_RETROACTIVE_RECHECK_DISPATCH',
  externalProfilePlugins: 'COMMUNITY_ENABLE_PROFILE_PLUGINS',
  strictWriteLeaseGuard: 'COMMUNITY_ENABLE_STRICT_WRITE_LEASE_GUARD',
  livePlatformPermissionCheck: 'COMMUNITY_ENABLE_LIVE_PLATFORM_PERM_CHECK',
})

export const DEFAULT_GOVERNANCE_FEATURE_FLAGS: GovernanceFeatureFlags = Object.freeze({
  sandboxReproExecution: false,
  assistedFixAutoClaim: false,
  externalCiNpuOrchestrator: false,
  npuShaHardwareReceiptGate: false,
  deliveryClosureAssetFeedback: false,
  thirdPartySlotManifestLoader: false,
  retroactiveSpecRecheckDispatch: false,
  externalProfilePlugins: false,
  strictWriteLeaseGuard: false,
  livePlatformPermissionCheck: false,
})

function parseEnvFlag(value: string | undefined): boolean {
  if (!value) return false
  const norm = value.trim().toLowerCase()
  return norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on'
}

/**
 * Resolves governance feature flags from environment variables with optional explicit overrides.
 * Every flag defaults to `false` unless explicitly enabled.
 */
export function resolveGovernanceFeatureFlags(
  overrides?: Partial<GovernanceFeatureFlags>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): GovernanceFeatureFlags {
  return Object.freeze({
    sandboxReproExecution: overrides?.sandboxReproExecution ?? parseEnvFlag(env[GOVERNANCE_FEATURE_FLAG_ENV_MAP.sandboxReproExecution]),
    assistedFixAutoClaim: overrides?.assistedFixAutoClaim ?? parseEnvFlag(env[GOVERNANCE_FEATURE_FLAG_ENV_MAP.assistedFixAutoClaim]),
    externalCiNpuOrchestrator: overrides?.externalCiNpuOrchestrator ?? parseEnvFlag(env[GOVERNANCE_FEATURE_FLAG_ENV_MAP.externalCiNpuOrchestrator]),
    npuShaHardwareReceiptGate: overrides?.npuShaHardwareReceiptGate ?? parseEnvFlag(env[GOVERNANCE_FEATURE_FLAG_ENV_MAP.npuShaHardwareReceiptGate]),
    deliveryClosureAssetFeedback: overrides?.deliveryClosureAssetFeedback ?? parseEnvFlag(env[GOVERNANCE_FEATURE_FLAG_ENV_MAP.deliveryClosureAssetFeedback]),
    thirdPartySlotManifestLoader: overrides?.thirdPartySlotManifestLoader ?? parseEnvFlag(env[GOVERNANCE_FEATURE_FLAG_ENV_MAP.thirdPartySlotManifestLoader]),
    retroactiveSpecRecheckDispatch: overrides?.retroactiveSpecRecheckDispatch ?? parseEnvFlag(env[GOVERNANCE_FEATURE_FLAG_ENV_MAP.retroactiveSpecRecheckDispatch]),
    externalProfilePlugins: overrides?.externalProfilePlugins ?? parseEnvFlag(env[GOVERNANCE_FEATURE_FLAG_ENV_MAP.externalProfilePlugins]),
    strictWriteLeaseGuard: overrides?.strictWriteLeaseGuard ?? parseEnvFlag(env[GOVERNANCE_FEATURE_FLAG_ENV_MAP.strictWriteLeaseGuard]),
    livePlatformPermissionCheck: overrides?.livePlatformPermissionCheck ?? parseEnvFlag(env[GOVERNANCE_FEATURE_FLAG_ENV_MAP.livePlatformPermissionCheck]),
  })
}
