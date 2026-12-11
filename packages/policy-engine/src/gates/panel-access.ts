/**
 * Role-based Policy Panel Access Control inspired by DeepSeek Harness `@deepseek-ai/dsh-api-remote-access`.
 * Maps `ActorRoleResolution` (`admin > maintainer > committer > contributor`) + local `owner` principal to panel
 * capabilities and produces a deterministic `PolicyAccessSnapshot` for both gateway enforcement and UI gating.
 */
import type { ActorRoleResolution, CommunityRole } from '../types/index.ts'

export const POLICY_PANEL_CAPABILITIES = [
  'policy.read',
  'policy.simulate',
  'policy.edit.repo',
  'policy.edit.org',
  'policy.circuit.trip',
  'policy.circuit.reset',
  'policy.draft.resolve',
  'policy.takeover',
] as const

export type PolicyPanelCapability = typeof POLICY_PANEL_CAPABILITIES[number]

export type PanelEffectiveRole = 'owner' | CommunityRole

export interface PolicyAccessSnapshot {
  readonly principal: string
  readonly owner: boolean
  readonly role: PanelEffectiveRole
  readonly capabilities: readonly PolicyPanelCapability[]
  readonly matchedSources: readonly string[]
}

export interface PolicyAccessDecision {
  readonly allowed: boolean
  readonly capability: PolicyPanelCapability
  readonly role: PanelEffectiveRole
  readonly reasonCode: 'ALLOWED_OWNER' | 'ALLOWED_ROLE' | 'DENIED_ROLE'
  readonly reason: string
}

const CAPABILITIES_BY_ROLE: Readonly<Record<PanelEffectiveRole, readonly PolicyPanelCapability[]>> = Object.freeze({
  owner: [...POLICY_PANEL_CAPABILITIES],
  admin: [...POLICY_PANEL_CAPABILITIES],
  // Maintainers customize repository-level rules via `.community-workflow/policy.yaml` PRs (GitOps),
  // not via Policy Center form mutations; Policy Center editing is reserved for Managers (owner / admin).
  maintainer: [
    'policy.read',
    'policy.simulate',
    'policy.circuit.trip',
    'policy.draft.resolve',
    'policy.takeover',
  ],
  committer: [
    'policy.read',
    'policy.simulate',
    'policy.draft.resolve',
  ],
  contributor: [
    'policy.read',
    'policy.simulate',
  ],
})

/**
 * Builds the capability snapshot for a panel caller (analogous to DSH `RemoteAccessService.snapshotFor`).
 */
export function buildPanelAccessSnapshot(input: {
  readonly principal: string
  readonly isOwner: boolean
  readonly roleResolution?: ActorRoleResolution
}): PolicyAccessSnapshot {
  if (input.isOwner) {
    return Object.freeze({
      principal: input.principal,
      owner: true,
      role: 'owner',
      capabilities: CAPABILITIES_BY_ROLE.owner,
      matchedSources: ['local-owner'],
    })
  }
  const role: CommunityRole = input.roleResolution?.role ?? 'contributor'
  return Object.freeze({
    principal: input.principal,
    owner: false,
    role,
    capabilities: CAPABILITIES_BY_ROLE[role],
    matchedSources: input.roleResolution?.matchedSources ?? ['default-contributor'],
  })
}

/**
 * Evaluates whether a snapshot grants a specific Policy Center panel capability (fail-closed).
 */
export function evaluatePanelAccess(
  snapshot: PolicyAccessSnapshot,
  capability: PolicyPanelCapability,
): PolicyAccessDecision {
  if (snapshot.owner) {
    return {
      allowed: true,
      capability,
      role: 'owner',
      reasonCode: 'ALLOWED_OWNER',
      reason: 'Local host owner holds full policy management access.',
    }
  }
  if (snapshot.capabilities.includes(capability)) {
    return {
      allowed: true,
      capability,
      role: snapshot.role,
      reasonCode: 'ALLOWED_ROLE',
      reason: `Role "${snapshot.role}" grants "${capability}".`,
    }
  }
  return {
    allowed: false,
    capability,
    role: snapshot.role,
    reasonCode: 'DENIED_ROLE',
    reason: `Role "${snapshot.role}" (principal "${snapshot.principal}") is not permitted to perform "${capability}".`,
  }
}
