/**
 * Policy Gate ①: Ingress Authentication, 3-Lane Priority Routing & Immutable Mandate Minting.
 */
import { resolveOwnersForFile } from '../compiler/owners.ts'
import { findActiveCandidateCommitter, matchesRosterLogin } from '../compiler/sig-roster.ts'
import type {
  AllowedAction,
  CompiledPolicy,
  EvaluateIngressFn,
  GoalMandateDraft,
  IngressDecision,
  IngressEventInput,
  PolicyTraceMeta,
} from '../types/index.ts'

const INFERRED_ALLOWED_ACTIONS: readonly AllowedAction[] = Object.freeze([
  'read_analyze',
  'post_comment',
  'sync_check_status',
  'propose_patch_only',
])

const EXPLICIT_MAINTAINER_ACTIONS: readonly AllowedAction[] = Object.freeze([
  'read_analyze',
  'post_comment',
  'sync_check_status',
  'manage_labels_assignees',
  'propose_patch_only',
  'write_protected_or_bot_branch',
])

const EXPLICIT_READONLY_ACTIONS: readonly AllowedAction[] = Object.freeze([
  'read_analyze',
  'post_comment',
])

function makeTrace(compiled: CompiledPolicy, reasonCode: string, diagnostics?: readonly string[]): PolicyTraceMeta {
  return Object.freeze({
    snapshotId: compiled.snapshot.snapshotId,
    evaluatedDomainHash: compiled.snapshot.domains.admission,
    baselineCommitSha: compiled.snapshot.baselineCommitSha,
    gate: 'G1_INGRESS' as const,
    circuitTripped: false,
    reasonCode,
    ...(diagnostics && diagnostics.length > 0 ? { diagnostics } : {}),
  })
}

function isSynthesizedSigRootMap(
  rootOwners: readonly string[] | undefined,
  sigRoster: CompiledPolicy['admission']['sigRoster'],
): boolean {
  if (!rootOwners || !sigRoster) return false
  const synthetic = [...new Set([...sigRoster.maintainers, ...sigRoster.committers])]
  return (
    synthetic.length > 0
    && rootOwners.length === synthetic.length
    && rootOwners.every((entry, idx) => entry === synthetic[idx])
  )
}

/** Checks whether the actor holds SIG Maintainer / Admin authority (eligible for preempt control: pause/revoke/takeover/resume). */
function isAuthorizedMaintainer(compiled: CompiledPolicy, input: IngressEventInput): boolean {
  if (!input.actor.isHuman || input.actor.platformRole === 'bot' || input.actor.platformRole === 'none') {
    return false
  }
  if (input.actor.platformRole === 'admin' || input.actor.platformRole === 'maintainer') {
    return true
  }
  const sigRoster = compiled.admission.sigRoster
  if (sigRoster && matchesRosterLogin(sigRoster.maintainers, input.actor.login, sigRoster.strictCaseGitcodeId)) {
    return true
  }
  const strictCase = sigRoster?.strictCaseGitcodeId ?? false
  const rootOwners = compiled.admission.ownersMap.get('')
  if (rootOwners && !isSynthesizedSigRootMap(rootOwners, sigRoster) && matchesRosterLogin(rootOwners, input.actor.login, strictCase)) {
    return true
  }
  return false
}

/** Checks whether the actor holds Maintainer OR in-scope Committer authority (eligible for workflow delegation, review & merge). */
function isAuthorizedCommitterOrMaintainer(compiled: CompiledPolicy, input: IngressEventInput): boolean {
  if (isAuthorizedMaintainer(compiled, input)) return true
  if (!input.actor.isHuman || input.actor.platformRole === 'bot' || input.actor.platformRole === 'none') {
    return false
  }
  const sigRoster = compiled.admission.sigRoster
  const strictCase = sigRoster?.strictCaseGitcodeId ?? false
  const rootOwners = compiled.admission.ownersMap.get('')
  const isSigCommitter = sigRoster
    ? matchesRosterLogin(sigRoster.committers, input.actor.login, sigRoster.strictCaseGitcodeId)
    : false

  // Repository-wide Committer (`repositories[repo].committers`) when not excluded by a local root OWNERS file
  if (isSigCommitter && (!rootOwners || matchesRosterLogin(rootOwners, input.actor.login, strictCase))) {
    return true
  }

  // Path-scoped Committer (`entry_configs` or subdirectory OWNERS) when EVERY changedPath falls within their owned path scope
  if (input.changedPaths && input.changedPaths.length > 0) {
    const allPathsOwned = input.changedPaths.every(fp => {
      const nearest = resolveOwnersForFile(fp, compiled.admission.ownersMap)
      return (
        nearest.matchedDir !== undefined
        && nearest.matchedDir !== ''
        && matchesRosterLogin(nearest.owners, input.actor.login, strictCase)
      )
    })
    if (allPathsOwned) {
      return true
    }
  } else if (!rootOwners && input.actor.platformRole === 'committer') {
    return true
  }

  if (
    (input.actor.platformRole === 'committer' || input.actor.platformRole === 'collaborator' || isSigCommitter)
    && input.boundTickets.some(t => matchesRosterLogin(t.assignees, input.actor.login, strictCase))
  ) {
    return true
  }
  return false
}

/**
 * Checks whether a human login is registered in the repository's resolved SIG roster
 * (`maintainers`, `committers`, `contributors`, or an active unexpired `candidate_committer`).
 */
export function isRegisteredSigContributor(compiled: CompiledPolicy, login: string, nowIso?: string): boolean {
  const sig = compiled.admission.sigRoster
  const strictCase = sig?.strictCaseGitcodeId ?? true
  if (
    findActiveCandidateCommitter({
      candidates: compiled.admission.candidateCommitters,
      login,
      strictCase,
      nowIso,
    })
  ) {
    return true
  }
  if (!sig) return false
  return (
    matchesRosterLogin(sig.maintainers, login, sig.strictCaseGitcodeId)
    || matchesRosterLogin(sig.committers, login, sig.strictCaseGitcodeId)
    || matchesRosterLogin(sig.contributors, login, sig.strictCaseGitcodeId)
    || Object.values(sig.pathOwners).some(owners => matchesRosterLogin(owners, login, sig.strictCaseGitcodeId))
  )
}

export const evaluateIngress: EvaluateIngressFn = (
  compiled: CompiledPolicy,
  input: IngressEventInput,
): IngressDecision => {
  const isMaintainer = isAuthorizedMaintainer(compiled, input)
  const isCommitterOrMaintainer = isAuthorizedCommitterOrMaintainer(compiled, input)
  const intent = input.commandIntent

  // 1. Preempt Control Lane (pause / revoke / takeover): ALWAYS highest priority, never blocked by queue load
  if (intent === 'pause' || intent === 'revoke' || intent === 'takeover') {
    if (!isMaintainer) {
      return {
        verdict: 'deny',
        reasonCode: 'UNAUTHORIZED_CONTROL_COMMAND',
        trace: makeTrace(compiled, 'UNAUTHORIZED_CONTROL_COMMAND'),
      }
    }
    const mandate: GoalMandateDraft = Object.freeze({
      actorLogin: input.actor.login,
      strength: 'explicit',
      allowedActions: EXPLICIT_MAINTAINER_ACTIONS,
      pinnedSnapshot: compiled.snapshot,
    })
    return {
      verdict: 'allow',
      lane: 'preempt',
      mandate,
      persistFactOnly: false,
      trace: makeTrace(compiled, 'PREEMPT_CONTROL_ACCEPTED'),
    }
  }

  // 2. Frozen Tickets (`taking_over` / `handed_over`) block automatic continuation until explicit human `resume`
  const hasFrozenTicket = input.boundTickets.some(t => t.status === 'taking_over' || t.status === 'handed_over')
  if (hasFrozenTicket) {
    if (intent === 'resume') {
      if (!isMaintainer) {
        return {
          verdict: 'deny',
          reasonCode: 'UNAUTHORIZED_RESUME',
          trace: makeTrace(compiled, 'UNAUTHORIZED_RESUME'),
        }
      }
      if (input.queueLoad?.committedFull) {
        return {
          verdict: 'require_recheck',
          reasonCode: 'COMMITTED_QUEUE_FULL',
          trace: makeTrace(compiled, 'COMMITTED_QUEUE_FULL'),
        }
      }
      return {
        verdict: 'allow',
        lane: 'committed',
        mandate: Object.freeze({
          actorLogin: input.actor.login,
          strength: 'explicit',
          allowedActions: EXPLICIT_MAINTAINER_ACTIONS,
          pinnedSnapshot: compiled.snapshot,
        }),
        persistFactOnly: false,
        trace: makeTrace(compiled, 'EXPLICIT_RESUME_AFTER_TAKEOVER'),
      }
    }
    return {
      verdict: 'deny',
      reasonCode: 'FROZEN_BY_TAKEOVER',
      trace: makeTrace(compiled, 'FROZEN_BY_TAKEOVER'),
    }
  }

  // 3. Machine / Bot / CI Triggers: capped strictly at `inferred` strength (zero branch write / zero merge authority)
  const isBotOrSystem = !input.actor.isHuman || input.actor.platformRole === 'bot'
  if (isBotOrSystem) {
    if (intent === 'delegate_code' || intent === 'merge' || intent === 'close' || intent === 'resume') {
      return {
        verdict: 'deny',
        reasonCode: 'L_SYS_BOT_EXPLICIT_COMMAND_FORBIDDEN',
        trace: makeTrace(compiled, 'L_SYS_BOT_EXPLICIT_COMMAND_FORBIDDEN'),
      }
    }
    const isSenderlessCi = !input.actor.login.trim() && (input.object.kind === 'ci_run' || input.object.kind === 'ci_job')
    const isTrustedBot = isSenderlessCi || compiled.admission.trustedBots.has(input.actor.login.toLowerCase())
    if (!isTrustedBot) {
      return {
        verdict: 'deny',
        reasonCode: 'UNLISTED_BOT',
        trace: makeTrace(compiled, 'UNLISTED_BOT'),
      }
    }

    const inferredMandate: GoalMandateDraft = Object.freeze({
      actorLogin: input.actor.login || 'system:ci',
      strength: 'inferred',
      allowedActions: INFERRED_ALLOWED_ACTIONS,
      pinnedSnapshot: compiled.snapshot,
    })

    const hasActiveTicket = input.boundTickets.some(t => t.status === 'active')
    if (hasActiveTicket) {
      if (input.queueLoad?.committedFull) {
        return {
          verdict: 'require_recheck',
          reasonCode: 'COMMITTED_QUEUE_FULL',
          trace: makeTrace(compiled, 'COMMITTED_QUEUE_FULL'),
        }
      }
      return {
        verdict: 'allow',
        lane: 'committed',
        persistFactOnly: true,
        trace: makeTrace(compiled, 'TRUSTED_BOT_FACT_RECORDED'),
      }
    }

    if (input.queueLoad?.publicEvalQuotaExhausted) {
      return {
        verdict: 'log_only',
        reasonCode: 'PUBLIC_QUOTA_LOG_ONLY',
        trace: makeTrace(compiled, 'PUBLIC_QUOTA_LOG_ONLY'),
      }
    }
    return {
      verdict: 'allow',
      lane: 'public_eval',
      mandate: inferredMandate,
      persistFactOnly: false,
      trace: makeTrace(compiled, 'TRUSTED_BOT_INFERRED_CANDIDATE'),
    }
  }

  const offCells = compiled.service.ingress.sourceAdmission.offCells
  if (offCells?.length) {
    const listed = isCommitterOrMaintainer || isRegisteredSigContributor(compiled, input.actor.login, input.nowIso)
    const addressed = input.addressedToAgent || intent !== undefined
    const cell = listed ? (addressed ? undefined : 'listedUnaddressed')
      : addressed ? 'unlistedAddressed' : 'unlistedUnaddressed'
    if (cell && offCells.includes(cell)) {
      return { verdict: 'deny', reasonCode: 'SOURCE_ADMISSION_OFF', trace: makeTrace(compiled, 'SOURCE_ADMISSION_OFF') }
    }
  }

  // 4. Explicit Addressed Human Commands (`@agent ...`)
  if (input.addressedToAgent || intent !== undefined) {
    const strictCase = compiled.admission.sigRoster?.strictCaseGitcodeId ?? true
    const activeCandidate = !isCommitterOrMaintainer
      ? (input.actor.platformRole === 'candidate_committer'
          ? (findActiveCandidateCommitter({
              candidates: compiled.admission.candidateCommitters,
              login: input.actor.login,
              strictCase,
              nowIso: input.nowIso,
            }) ?? { gitcodeId: input.actor.login, mentor: '', paths: ['**'], expiresAt: '9999-12-31', source: 'repo_policy' as const })
          : findActiveCandidateCommitter({
              candidates: compiled.admission.candidateCommitters,
              login: input.actor.login,
              strictCase,
              nowIso: input.nowIso,
              changedPaths: input.changedPaths,
            }))
      : undefined

    // Probationary candidate committers may invoke read-only `explain/design`, NEVER `delegate_code`, `merge`, or `close`
    if (activeCandidate && (intent === 'delegate_code' || intent === 'merge' || intent === 'close')) {
      return {
        verdict: 'deny',
        reasonCode: 'CANDIDATE_COMMITTER_WRITE_OR_APPROVAL_FORBIDDEN',
        trace: makeTrace(compiled, 'CANDIDATE_COMMITTER_WRITE_OR_APPROVAL_FORBIDDEN', [
          `mentor:${activeCandidate.mentor}`,
          `expiresAt:${activeCandidate.expiresAt}`,
        ]),
      }
    }

    const requiresMaintainerPrivilege = intent === 'delegate_code' || intent === 'merge'
    if (requiresMaintainerPrivilege && !isCommitterOrMaintainer) {
      return {
        verdict: 'deny',
        reasonCode: 'INSUFFICIENT_ACTOR_PERMISSION',
        trace: makeTrace(compiled, 'INSUFFICIENT_ACTOR_PERMISSION'),
      }
    }
    if (!isCommitterOrMaintainer && intent === 'close' && input.actor.platformRole === 'none') {
      return {
        verdict: 'deny',
        reasonCode: 'INSUFFICIENT_ACTOR_PERMISSION',
        trace: makeTrace(compiled, 'INSUFFICIENT_ACTOR_PERMISSION'),
      }
    }
    if (input.queueLoad?.committedFull) {
      return {
        verdict: 'require_recheck',
        reasonCode: 'COMMITTED_QUEUE_FULL',
        trace: makeTrace(compiled, 'COMMITTED_QUEUE_FULL'),
      }
    }
    const allowedActions = isCommitterOrMaintainer ? EXPLICIT_MAINTAINER_ACTIONS : EXPLICIT_READONLY_ACTIONS
    const reasonCode = isCommitterOrMaintainer
      ? 'EXPLICIT_MAINTAINER_DELEGATION'
      : activeCandidate
        ? 'CANDIDATE_COMMITTER_READONLY_ANALYSIS'
        : 'EXPLICIT_READONLY_REQUEST'
    return {
      verdict: 'allow',
      lane: 'committed',
      mandate: Object.freeze({
        actorLogin: input.actor.login,
        strength: 'explicit',
        allowedActions,
        pinnedSnapshot: compiled.snapshot,
      }),
      persistFactOnly: false,
      trace: makeTrace(compiled, reasonCode),
    }
  }

  // 5. Committed Ticket Follow-up (unaddressed comment/push on active GoalTicket; never amplifies Mandate)
  if (input.boundTickets.some(t => t.status === 'active')) {
    if (input.queueLoad?.committedFull) {
      return {
        verdict: 'require_recheck',
        reasonCode: 'COMMITTED_QUEUE_FULL',
        trace: makeTrace(compiled, 'COMMITTED_QUEUE_FULL'),
      }
    }
    return {
      verdict: 'allow',
      lane: 'committed',
      persistFactOnly: false,
      trace: makeTrace(compiled, 'ACTIVE_TICKET_FOLLOWUP'),
    }
  }

  // 6. Unaddressed Public New Submission -> Lane 3 (`public_eval`, degrades to `log_only` when overloaded)
  if (input.queueLoad?.publicEvalQuotaExhausted) {
    return {
      verdict: 'log_only',
      reasonCode: 'PUBLIC_QUOTA_LOG_ONLY',
      trace: makeTrace(compiled, 'PUBLIC_QUOTA_LOG_ONLY'),
    }
  }

  return {
    verdict: 'allow',
    lane: 'public_eval',
    mandate: Object.freeze({
      actorLogin: input.actor.login,
      strength: 'inferred',
      allowedActions: INFERRED_ALLOWED_ACTIONS,
      pinnedSnapshot: compiled.snapshot,
    }),
    persistFactOnly: false,
    trace: makeTrace(compiled, 'PUBLIC_EVAL_INFERRED_ADMITTED'),
  }
}
