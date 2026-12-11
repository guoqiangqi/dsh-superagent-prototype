/**
 * Service Rule Gate: Unified 4-Role CANN & Community RBAC (`admin` > `maintainer` > `committer` > `contributor`).
 * Single source of truth for actor role resolution (`resolveActorRole`) and declarative action
 * authorization (`authorizeAction`), enforcing L-Sys invariants, repository vs path Committer scoping, and full causal tracing.
 */
import { matchesAnyGlob } from '../compiler/glob.ts'
import { resolveOwnersForFile, resolveOwnersForPaths } from '../compiler/owners.ts'
import { findActiveCandidateCommitter, matchesRosterLogin } from '../compiler/sig-roster.ts'
import { L_SYS_MAINTAINER_ONLY_ACTIONS } from '../schema/policy-v2.ts'
import type {
  ActionAuthDecision,
  ActionAuthInput,
  ActorRoleInput,
  ActorRoleResolution,
  CommitterGovernanceScope,
  CommunityRole,
  CompiledPolicy,
  PolicyAction,
  PolicyTraceMeta,
} from '../types/index.ts'

const BOT_FORBIDDEN_ACTIONS: ReadonlySet<PolicyAction> = new Set<PolicyAction>([
  'pull.merge',
  'pull.close',
  'pull.code',
  'issue.code',
  'governance.pause',
  'governance.revoke',
  'governance.takeover',
  'governance.resume',
  'governance.circuit_reset',
  'governance.draft_approve',
  'governance.guard_override',
])

const AUTHOR_SELF_SERVICE_ACTIONS: ReadonlySet<PolicyAction> = new Set<PolicyAction>([
  'issue.close',
  'issue.assign',
  'issue.stop',
  'pull.reject',
  'pull.stop',
])

const READONLY_EXPLAIN_ACTIONS: ReadonlySet<PolicyAction> = new Set<PolicyAction>([
  'issue.explain',
  'issue.design',
  'pull.explain',
  'pull.design',
])

function buildRbacTrace(
  compiled: CompiledPolicy,
  reasonCode: string,
  ruleOrScenarioId?: string,
  diagnostics?: readonly string[],
): PolicyTraceMeta {
  return Object.freeze({
    snapshotId: compiled.snapshot.snapshotId,
    evaluatedDomainHash: compiled.snapshot.domainsV2?.serviceRbac ?? compiled.snapshot.domains.admission,
    baselineCommitSha: compiled.snapshot.baselineCommitSha,
    gate: 'G_RBAC' as const,
    ...(ruleOrScenarioId ? { ruleOrScenarioId } : {}),
    circuitTripped: false,
    reasonCode,
    ...(diagnostics && diagnostics.length > 0 ? { diagnostics: Object.freeze([...diagnostics]) } : {}),
  })
}

function loginsEqual(a: string, b: string, strictCase: boolean): boolean {
  return strictCase ? a.trim() === b.trim() : a.trim().toLowerCase() === b.trim().toLowerCase()
}

function isSynthesizedSigRootOwners(
  rootOwners: readonly string[] | undefined,
  sig: CompiledPolicy['admission']['sigRoster'],
): boolean {
  if (!rootOwners || !sig) return false
  const synthetic = [...new Set([...sig.maintainers, ...sig.committers])]
  return (
    synthetic.length > 0
    && rootOwners.length === synthetic.length
    && rootOwners.every((entry, idx) => entry === synthetic[idx])
  )
}

/**
 * Resolves a platform actor into the unified 4-role RBAC hierarchy (`admin` | `maintainer` | `committer` | `contributor`)
 * together with rich CANN community context (`committerScope: 'repo_wide' | 'path_scoped'`,
 * `isSigMaintainer`, `isSigCommitter`, `isPathOwner`, `isCandidateCommitter`, `isTrustedContributor`).
 */
export function resolveActorRole(
  compiled: CompiledPolicy,
  input: ActorRoleInput,
): ActorRoleResolution {
  const login = input.login.trim()
  const strictCase = compiled.service.rbac.strictCaseId
  const isHuman = input.isHuman ?? (input.platformRole !== 'bot')
  const isTrustedBot = !isHuman && compiled.service.rbac.trustedBots.has(login.toLowerCase())

  const matchedModules: string[] = []
  const matchedSources: string[] = []

  if (!isHuman || !login) {
    return Object.freeze({
      login,
      role: 'contributor' as const,
      isTrustedBot,
      isAdmin: false,
      isMaintainer: false,
      isCommitter: false,
      isSigMaintainer: false,
      isSigCommitter: false,
      isPathOwner: false,
      isCandidateCommitter: false,
      isTrustedContributor: false,
      matchedModules: Object.freeze([]),
      matchedSources: Object.freeze(isTrustedBot ? ['service.rbac.trusted_bots'] : []),
      trace: buildRbacTrace(compiled, isTrustedBot ? 'ROLE_TRUSTED_BOT' : 'ROLE_UNTRUSTED_BOT_OR_EMPTY'),
    })
  }

  // 1. Check Admin sources
  let isAdmin = false
  if (input.platformRole === 'admin') {
    isAdmin = true
    matchedSources.push('platform:admin')
  }
  if (matchesRosterLogin(compiled.service.rbac.admins, login, strictCase)) {
    isAdmin = true
    matchedSources.push('service.rbac.admins')
  }

  // 2. Check Maintainer & Committer sources
  let isSigMaintainer = false
  let isSigCommitter = false
  let isPathOwner = false
  let isExplicitMaintainer = false
  let isExplicitCommitter = false
  let isLocalRootOwner = false
  let ownsAnySubdir = false

  if (input.platformRole === 'maintainer') {
    isExplicitMaintainer = true
    matchedSources.push('platform:maintainer')
  } else if (input.platformRole === 'committer' || input.platformRole === 'collaborator') {
    isExplicitCommitter = true
    matchedSources.push('platform:committer')
  }
  if (matchesRosterLogin(compiled.service.rbac.maintainers, login, strictCase)) {
    isExplicitMaintainer = true
    matchedSources.push('service.rbac.maintainers')
  }

  const sig = compiled.admission.sigRoster
  if (sig) {
    if (matchesRosterLogin(sig.maintainers, login, sig.strictCaseGitcodeId)) {
      isSigMaintainer = true
      matchedSources.push(`sigRoster:${sig.sourceRepo}:maintainers`)
    }
    if (matchesRosterLogin(sig.committers, login, sig.strictCaseGitcodeId)) {
      isSigCommitter = true
      matchedSources.push(`sigRoster:${sig.sourceRepo}:committers`)
    }
  }

  // Check local root OWNERS/MAINTAINERS vs subdirectory / `sig-info.yaml` `entry_configs` path ownership
  const rootOwners = compiled.admission.ownersMap.get('')
  const rootIsSynthesizedSig = isSynthesizedSigRootOwners(rootOwners, sig)
  if (rootOwners && !rootIsSynthesizedSig && matchesRosterLogin(rootOwners, login, strictCase)) {
    isLocalRootOwner = true
    matchedSources.push('ownersMap:root')
  }

  for (const [dir, owners] of compiled.admission.ownersMap.entries()) {
    if (dir === '' || dir === '.' || dir === '*') continue
    if (matchesRosterLogin(owners, login, strictCase)) {
      ownsAnySubdir = true
      break
    }
  }

  // Check path-scoped OWNERS/MAINTAINERS and structured `## Modules`
  const changedPaths = input.changedPaths ?? []
  const inputLabelsLower = (input.labels ?? []).map(l => l.trim().toLowerCase())

  for (const mod of compiled.modules) {
    if (!matchesRosterLogin(mod.owners, login, strictCase)) continue
    const pathHit = changedPaths.length === 0 || mod.paths.length === 0 || changedPaths.some(p => matchesAnyGlob(mod.paths, p))
    const labelHit = inputLabelsLower.length === 0 || mod.labels.length === 0 || mod.labels.some(l => inputLabelsLower.includes(l.toLowerCase()))
    if (pathHit || labelHit) {
      matchedModules.push(mod.name)
      isPathOwner = true
      matchedSources.push(`module:${mod.source}:${mod.name}`)
    }
  }

  if (changedPaths.length > 0) {
    const ownersRes = resolveOwnersForPaths(changedPaths, compiled.admission.ownersMap)
    if (matchesRosterLogin(ownersRes.owners, login, strictCase)) {
      isPathOwner = true
      matchedSources.push('ownersMap:changedPaths')
    }
  } else {
    for (const [dir, owners] of compiled.admission.ownersMap.entries()) {
      if (matchesRosterLogin(owners, login, strictCase)) {
        isPathOwner = true
        matchedSources.push(dir ? `ownersMap:${dir}` : 'ownersMap:root')
        break
      }
    }
  }

  const hasMaintainerTier = isAdmin || isExplicitMaintainer || isSigMaintainer || isLocalRootOwner
  const hasRepoWideCommitter =
    !hasMaintainerTier
    && (isSigCommitter || (isExplicitCommitter && !ownsAnySubdir))
    && (!rootOwners || matchesRosterLogin(rootOwners, login, strictCase))
  const hasPathScopedCommitter =
    !hasMaintainerTier
    && !hasRepoWideCommitter
    && (ownsAnySubdir || isPathOwner || isSigCommitter || isExplicitCommitter)

  const isCommitter = hasRepoWideCommitter || hasPathScopedCommitter
  const committerScope: CommitterGovernanceScope | undefined = hasRepoWideCommitter
    ? 'repo_wide'
    : hasPathScopedCommitter
      ? 'path_scoped'
      : undefined
  const isMaintainer = isAdmin || hasMaintainerTier

  // 3. Check optional Candidate Committer & Registered Contributor traits on `contributor` role
  const activeCandidate = !isMaintainer && !isCommitter
    ? findActiveCandidateCommitter({
        candidates: compiled.admission.candidateCommitters,
        login,
        strictCase: sig?.strictCaseGitcodeId ?? strictCase,
        nowIso: input.nowIso,
        changedPaths: changedPaths.length > 0 ? changedPaths : undefined,
      })
    : undefined
  const isCandidateCommitter = Boolean(activeCandidate)
  if (isCandidateCommitter) {
    matchedSources.push(`candidate_committer:${activeCandidate!.source}`)
  }

  const isTrustedContributor =
    Boolean(sig && matchesRosterLogin(sig.contributors, login, sig.strictCaseGitcodeId))
    || matchesRosterLogin(compiled.service.ingress.guard.trustedAuthors, login, false)
  if (isTrustedContributor) {
    matchedSources.push('trusted_contributor')
  }

  const role: CommunityRole = isAdmin
    ? 'admin'
    : hasMaintainerTier
      ? 'maintainer'
      : isCommitter
        ? 'committer'
        : 'contributor'
  const reasonCode = isAdmin
    ? 'ROLE_ADMIN'
    : hasMaintainerTier
      ? 'ROLE_MAINTAINER'
      : isCommitter
        ? (committerScope === 'repo_wide' ? 'ROLE_COMMITTER_REPO_WIDE' : 'ROLE_COMMITTER_PATH_SCOPED')
        : isCandidateCommitter
          ? 'ROLE_CONTRIBUTOR_CANDIDATE_OBSERVATION'
          : isTrustedContributor
            ? 'ROLE_CONTRIBUTOR_REGISTERED'
            : 'ROLE_CONTRIBUTOR'

  return Object.freeze({
    login,
    role,
    isTrustedBot: false,
    isAdmin,
    isMaintainer,
    isCommitter,
    ...(committerScope ? { committerScope } : {}),
    isSigMaintainer,
    isSigCommitter,
    isPathOwner,
    isCandidateCommitter,
    isTrustedContributor,
    matchedModules: Object.freeze([...new Set(matchedModules)]),
    matchedSources: Object.freeze([...new Set(matchedSources)]),
    trace: buildRbacTrace(compiled, reasonCode, undefined, matchedSources),
  })
}

/**
 * Evaluates whether an actor is authorized to perform `input.action` under the compiled 4-role RBAC rules,
 * Committer repository/path scoping, and non-overridable L-Sys safety invariants.
 */
export function authorizeAction(
  compiled: CompiledPolicy,
  input: ActionAuthInput,
): ActionAuthDecision {
  const effectivePaths = input.changedPaths ?? input.actor.changedPaths
  const actorResolution = resolveActorRole(compiled, {
    ...input.actor,
    changedPaths: effectivePaths,
    labels: input.labels ?? input.actor.labels,
    nowIso: input.nowIso ?? input.actor.nowIso,
  })
  const requiredRoles = compiled.service.rbac.permissions[input.action] ?? (['maintainer', 'admin'] as const)

  const deny = (reasonCode: string, diagnostics?: readonly string[]): ActionAuthDecision => Object.freeze({
    allowed: false,
    role: actorResolution.role,
    requiredRoles,
    reasonCode,
    actorResolution,
    trace: buildRbacTrace(compiled, reasonCode, input.action, diagnostics),
  })

  const allow = (reasonCode: string): ActionAuthDecision => Object.freeze({
    allowed: true,
    role: actorResolution.role,
    requiredRoles,
    reasonCode,
    actorResolution,
    trace: buildRbacTrace(compiled, reasonCode, input.action, actorResolution.matchedSources),
  })

  // L-Sys 1: Bot accounts cannot perform high-impact / governance control actions
  if (input.actor.isHuman === false || input.actor.platformRole === 'bot') {
    if (BOT_FORBIDDEN_ACTIONS.has(input.action)) {
      return deny('L_SYS_BOT_ACTION_FORBIDDEN', [`bot=${actorResolution.login}`, `action=${input.action}`])
    }
    if (!actorResolution.isTrustedBot) {
      return deny('UNTRUSTED_BOT_DENIED', [`bot=${actorResolution.login}`])
    }
  }

  // L-Sys 2: Inferred mandates can NEVER execute write/code/merge/close/governance control actions
  if (input.mandateStrength === 'inferred' && L_SYS_MAINTAINER_ONLY_ACTIONS.has(input.action)) {
    return deny('L_SYS_INFERRED_WRITE_FORBIDDEN', [`action=${input.action}`])
  }

  // L-Sys 3: External PR author can NEVER self-merge
  if (
    input.action === 'pull.merge'
    && input.authorLogin
    && loginsEqual(actorResolution.login, input.authorLogin, false)
    && actorResolution.role !== 'admin'
  ) {
    return deny('L_SYS_SELF_MERGE_FORBIDDEN', [`actor=${actorResolution.login}`, `author=${input.authorLogin}`])
  }

  // L-Sys 4: Probationary candidate committers are strictly non-binding (cannot code/merge/close/governance-override)
  if (actorResolution.isCandidateCommitter && L_SYS_MAINTAINER_ONLY_ACTIONS.has(input.action)) {
    return deny('L_SYS_CANDIDATE_COMMITTER_NON_BINDING', [`candidate=${actorResolution.login}`, `action=${input.action}`])
  }

  // Quarantine guard: quarantined items block all ordinary contributor interactions
  if (input.isQuarantined && actorResolution.role === 'contributor') {
    return deny('QUARANTINED_ITEM_NON_MAINTAINER_BLOCKED', [`actor=${actorResolution.login}`, `action=${input.action}`])
  }

  // Explicit blocked author deny-list from intake-guard
  if (
    actorResolution.role === 'contributor'
    && matchesRosterLogin(compiled.service.ingress.guard.blockedAuthors, actorResolution.login, false)
  ) {
    return deny('BLOCKED_AUTHOR_DENIED', [`actor=${actorResolution.login}`])
  }

  // Declarative 4-role RBAC permission matrix check
  if (actorResolution.role === 'admin') {
    return allow('AUTHORIZED_ADMIN')
  }
  if (requiredRoles.includes(actorResolution.role)) {
    // Path-scoped Committer (`entry_configs` / subdirectory OWNERS) must stay within owned paths on write/approval actions
    if (
      actorResolution.role === 'committer'
      && actorResolution.committerScope === 'path_scoped'
      && !READONLY_EXPLAIN_ACTIONS.has(input.action)
    ) {
      const strictCase = compiled.service.rbac.strictCaseId
      const pathAuthorized =
        Boolean(effectivePaths && effectivePaths.length > 0)
        && effectivePaths!.every(fp => {
          const nearest = resolveOwnersForFile(fp, compiled.admission.ownersMap)
          return (
            nearest.matchedDir !== undefined
            && nearest.matchedDir !== ''
            && matchesRosterLogin(nearest.owners, actorResolution.login, strictCase)
          )
        })
      if (pathAuthorized) {
        return allow('AUTHORIZED_COMMITTER')
      }
      if (
        input.authorLogin
        && loginsEqual(actorResolution.login, input.authorLogin, false)
        && AUTHOR_SELF_SERVICE_ACTIONS.has(input.action)
      ) {
        return allow('AUTHORIZED_AUTHOR_SELF_SERVICE')
      }
      return deny('COMMITTER_OUT_OF_PATH_SCOPE', [
        `actor=${actorResolution.login}`,
        `action=${input.action}`,
      ])
    }

    return allow(
      actorResolution.role === 'maintainer'
        ? 'AUTHORIZED_MAINTAINER'
        : actorResolution.role === 'committer'
          ? 'AUTHORIZED_COMMITTER'
          : 'AUTHORIZED_CONTRIBUTOR',
    )
  }

  // Author self-service on their own non-quarantined, non-blocked item (placed strictly after all L-Sys, quarantine, and deny-list guards).
  if (
    input.authorLogin
    && loginsEqual(actorResolution.login, input.authorLogin, false)
    && AUTHOR_SELF_SERVICE_ACTIONS.has(input.action)
  ) {
    return allow('AUTHORIZED_AUTHOR_SELF_SERVICE')
  }

  return deny('RBAC_ROLE_INSUFFICIENT', [
    `actor=${actorResolution.login}`,
    `role=${actorResolution.role}`,
    `required=${requiredRoles.join('|')}`,
  ])
}
