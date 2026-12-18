/**
 * Unified 5-Gate Policy Decision Engine (`G1 Ingress -> G_RBAC -> G2 Procedure -> G3 Egress -> G0 ToolGuard`).
 * Answers the core runtime & simulation question: "Given this community event/action, which SOP procedure
 * applies, what does each gate decide, and what is the authoritative final verdict + causal trace?"
 */
import { authorizeAction } from '../gates/rbac-auth.ts'
import type {
  CircuitRecord,
  CompiledPolicy,
  EgressMode,
  PolicyAction,
  ScenarioId,
} from '../types/index.ts'
import { resolveEffectiveEgressMode } from './circuit-breaker.ts'
import { compileGovernanceProcedures, type GovernanceProcedure, type ProcedureTrigger } from './procedures.ts'
import { evaluateMonotonicToolGuard } from './tool-guard.ts'

export type PolicyDecisionVerdict =
  | 'allow_auto'
  | 'hold_draft'
  | 'record_shadow'
  | 'quarantine'
  | 'deny'

export interface PolicyGateStepVerdict {
  readonly gate: 'G1_INGRESS' | 'G_RBAC' | 'G2_PROCEDURE' | 'G3_EGRESS' | 'G0_TOOL_GUARD'
  readonly passed: boolean
  readonly reasonCode: string
  readonly summary: string
}

export interface PolicyDecisionRequest {
  readonly trigger: ProcedureTrigger
  readonly actorLogin: string
  readonly isHuman?: boolean
  readonly action?: PolicyAction
  readonly authorLogin?: string
  readonly changedPaths?: readonly string[]
  readonly scenarioId?: ScenarioId
  readonly isQuarantined?: boolean
  readonly burstCountIn10m?: number
  readonly mandateStrength?: 'explicit' | 'inferred'
  readonly ticketTakenOver?: boolean
  readonly repoPolicyPath?: string
  readonly communityPolicyPath?: string
  readonly protectedPolicyPaths?: readonly string[]
  readonly toolName?: string
  readonly toolArguments?: unknown
}

export interface PolicyDecisionResult {
  readonly verdict: PolicyDecisionVerdict
  readonly allowed: boolean
  readonly reasonCode: string
  readonly summary: string
  readonly effectiveRole?: string
  readonly effectiveEgressMode?: EgressMode
  readonly matchedProcedure?: GovernanceProcedure
  readonly gateChain: readonly PolicyGateStepVerdict[]
  readonly snapshotId: string
  readonly evaluatedAt: string
}

const DEFAULT_SCENARIO_BY_TRIGGER: Partial<Record<ProcedureTrigger, ScenarioId>> = {
  'issue.opened': 'issue_auto_response',
  'pr.opened': 'pr_incremental_review',
  'pr.review': 'pr_incremental_review',
  'ci.failed': 'pr_ci_diagnosis',
  'schedule.stale': 'stale_lifecycle',
}

/**
 * Deterministically evaluates all 5 policy gates in order and binds the matching Governance Procedure (SOP).
 */
export function evaluatePolicyDecision(
  compiled: CompiledPolicy,
  request: PolicyDecisionRequest,
  circuits: ReadonlyMap<string, CircuitRecord> = new Map(),
): PolicyDecisionResult {
  const evaluatedAt = new Date().toISOString()
  const snapshotId = compiled.snapshot.snapshotId
  const gateChain: PolicyGateStepVerdict[] = []
  const procedures = compileGovernanceProcedures(compiled, circuits)
  const matchedProcedure = procedures.find(p => p.trigger === request.trigger)
    ?? (request.trigger === 'pr.review' ? procedures.find(p => p.trigger === 'pr.opened') : undefined)

  // -------------------------------------------------------------------------
  // Gate 1: Ingress (pause, bot guard, burst rate-limit, quarantine)
  // -------------------------------------------------------------------------
  if (compiled.service.ingress.paused && request.trigger !== 'command.mention') {
    gateChain.push({
      gate: 'G1_INGRESS',
      passed: false,
      reasonCode: 'INGRESS_PAUSED',
      summary: '全局策略处于暂停状态，主动治理流程已挂起。',
    })
    return {
      verdict: 'deny',
      allowed: false,
      reasonCode: 'INGRESS_PAUSED',
      summary: '策略引擎当前处于全局暂停态，阻断非人工显式触发的自动处理。',
      matchedProcedure,
      gateChain,
      snapshotId,
      evaluatedAt,
    }
  }

  const guard = compiled.service.ingress.guard
  const isTrusted = guard.trustedAuthors.some(u => u.toLowerCase() === request.actorLogin.toLowerCase())
  if (guard.enabled && !isTrusted && request.burstCountIn10m !== undefined && request.burstCountIn10m > guard.burstLimitPer10m) {
    gateChain.push({
      gate: 'G1_INGRESS',
      passed: false,
      reasonCode: 'GUARD_BURST_EXCEEDED',
      summary: `10 分钟提交频率 ${request.burstCountIn10m} 超过上限 ${guard.burstLimitPer10m}，触发隔离标签 ${guard.quarantineLabel}。`,
    })
    return {
      verdict: 'quarantine',
      allowed: false,
      reasonCode: 'GUARD_BURST_EXCEEDED',
      summary: `入口风控拦截：用户 ${request.actorLogin} 触发防刷限流（${request.burstCountIn10m}/${guard.burstLimitPer10m}），转入人工隔离队列。`,
      matchedProcedure,
      gateChain,
      snapshotId,
      evaluatedAt,
    }
  }
  gateChain.push({
    gate: 'G1_INGRESS',
    passed: true,
    reasonCode: 'INGRESS_ADMITTED',
    summary: `入口风控放行（paused=${compiled.service.ingress.paused}, guard=${guard.enabled ? `≤${guard.burstLimitPer10m}/10m` : 'off'}）。`,
  })

  // -------------------------------------------------------------------------
  // Gate RBAC: 3-Role Authorization + L-Sys invariants
  // -------------------------------------------------------------------------
  let effectiveRole: string | undefined
  if (request.action) {
    const auth = authorizeAction(compiled, {
      actor: { login: request.actorLogin, isHuman: request.isHuman ?? true },
      action: request.action,
      ...(request.authorLogin ? { authorLogin: request.authorLogin } : {}),
      ...(request.changedPaths ? { changedPaths: request.changedPaths } : {}),
      ...(request.isQuarantined !== undefined ? { isQuarantined: request.isQuarantined } : {}),
      ...(request.mandateStrength ? { mandateStrength: request.mandateStrength } : {}),
    })
    effectiveRole = auth.role
    gateChain.push({
      gate: 'G_RBAC',
      passed: auth.allowed,
      reasonCode: auth.reasonCode,
      summary: auth.allowed
        ? `角色 ${auth.role} 通过动作 ${request.action} 权限校验（来源：${auth.actorResolution.matchedSources.join(', ') || 'default'}）。`
        : `角色 ${auth.role} 执行 ${request.action} 被拒（${auth.reasonCode}，需角色：${auth.requiredRoles.join('/')}）。`,
    })
    if (!auth.allowed) {
      return {
        verdict: 'deny',
        allowed: false,
        reasonCode: auth.reasonCode,
        summary: `RBAC 鉴权拒绝：${request.actorLogin}（${auth.role}）不可执行 ${request.action}（${auth.reasonCode}）。`,
        effectiveRole,
        matchedProcedure,
        gateChain,
        snapshotId,
        evaluatedAt,
      }
    }
  }

  // -------------------------------------------------------------------------
  // Gate 2: Governance Procedure (SOP) Binding
  // -------------------------------------------------------------------------
  if (matchedProcedure) {
    const activeSteps = matchedProcedure.steps.filter(s => s.status !== 'disabled')
    gateChain.push({
      gate: 'G2_PROCEDURE',
      passed: matchedProcedure.enabled && activeSteps.length > 0,
      reasonCode: matchedProcedure.enabled ? 'PROCEDURE_MATCHED' : 'PROCEDURE_DISABLED',
      summary: `命中规程「${matchedProcedure.name}」：共 ${matchedProcedure.steps.length} 步，当前启用 ${activeSteps.length} 步。`,
    })
    if (!matchedProcedure.enabled || activeSteps.length === 0) {
      return {
        verdict: 'deny',
        allowed: false,
        reasonCode: 'PROCEDURE_DISABLED',
        summary: `对应治理规程「${matchedProcedure.name}」当前未启用或全部步骤已关闭。`,
        effectiveRole,
        matchedProcedure,
        gateChain,
        snapshotId,
        evaluatedAt,
      }
    }
  }

  // -------------------------------------------------------------------------
  // Gate 0 (P0): Monotonic Tool Guard (when tool execution is requested)
  // -------------------------------------------------------------------------
  if (request.toolName) {
    const toolDecision = evaluateMonotonicToolGuard({
      repoPolicyPath: request.repoPolicyPath,
      communityPolicyPath: request.communityPolicyPath,
      protectedPolicyPaths: request.protectedPolicyPaths,
      toolName: request.toolName,
      arguments: request.toolArguments,
      takenOver: request.ticketTakenOver,
      explicitMandate: request.mandateStrength === 'explicit',
      targetBranch: compiled.snapshot.targetBranch,
      effectivePolicy: compiled,
    })
    gateChain.push({
      gate: 'G0_TOOL_GUARD',
      passed: toolDecision.allowed,
      reasonCode: toolDecision.ruleId ?? 'TOOL_GUARD_PASS',
      summary: toolDecision.allowed
        ? `单调工具守卫放行工具 ${request.toolName}。`
        : (toolDecision.reason ?? `工具 ${request.toolName} 触发红线拦截。`),
    })
    if (!toolDecision.allowed) {
      return {
        verdict: 'deny',
        allowed: false,
        reasonCode: toolDecision.ruleId ?? 'L_SYS_TOOL_GUARD',
        summary: toolDecision.reason ?? `工具 ${request.toolName} 被单调守卫拦截。`,
        effectiveRole,
        matchedProcedure,
        gateChain,
        snapshotId,
        evaluatedAt,
      }
    }
  }

  // -------------------------------------------------------------------------
  // Gate 3: 4-State Egress & Runtime Circuit Breaker
  // -------------------------------------------------------------------------
  const scenarioId = request.scenarioId ?? DEFAULT_SCENARIO_BY_TRIGGER[request.trigger]
  if (scenarioId) {
    const configured = compiled.service.egress.scenarios[scenarioId]
    const circuit = circuits.get(`scenario:${scenarioId}`)
    const { effectiveMode } = resolveEffectiveEgressMode(configured, circuits, scenarioId)
    // A tripped circuit is active whenever its cap matches the monotonically effective mode (even when configured was already shadow, so observe-mode cannot bypass an explicit emergency trip).
    const activeCircuit = circuit && circuit.cappedMode === effectiveMode ? circuit : undefined
    if (effectiveMode === 'off') {
      gateChain.push({
        gate: 'G3_EGRESS',
        passed: false,
        reasonCode: activeCircuit ? 'CIRCUIT_TRIPPED_OFF' : 'EGRESS_SCENARIO_OFF',
        summary: `场景 ${scenarioId} 外发模式为 off${activeCircuit ? `（熔断：${activeCircuit.reason}）` : ''}，禁止执行。`,
      })
      return {
        verdict: 'deny',
        allowed: false,
        reasonCode: activeCircuit ? 'CIRCUIT_TRIPPED_OFF' : 'EGRESS_SCENARIO_OFF',
        summary: `外发门禁阻止：场景 ${scenarioId} 已关闭。`,
        effectiveRole,
        effectiveEgressMode: 'off',
        matchedProcedure,
        gateChain,
        snapshotId,
        evaluatedAt,
      }
    }
    if (effectiveMode === 'shadow') {
      gateChain.push({
        gate: 'G3_EGRESS',
        passed: true,
        reasonCode: activeCircuit ? 'CIRCUIT_CAPPED_SHADOW' : 'EGRESS_SHADOW_ONLY',
        summary: `场景 ${scenarioId} 处于影子模式（shadow），仅记录审计台账不对外发帖。`,
      })
      return {
        verdict: 'record_shadow',
        allowed: true,
        reasonCode: activeCircuit ? 'CIRCUIT_CAPPED_SHADOW' : 'EGRESS_SHADOW_ONLY',
        summary: `策略决策：按影子模式执行，结果仅写入影子审计台账，不触达外部社区。`,
        effectiveRole,
        effectiveEgressMode: 'shadow',
        matchedProcedure,
        gateChain,
        snapshotId,
        evaluatedAt,
      }
    }
    if (effectiveMode === 'draft') {
      gateChain.push({
        gate: 'G3_EGRESS',
        passed: true,
        reasonCode: activeCircuit ? 'CIRCUIT_CAPPED_DRAFT' : 'EGRESS_HOLD_DRAFT',
        summary: `场景 ${scenarioId} 处于草稿审批模式（draft），外发动作暂存待维护者审批。`,
      })
      return {
        verdict: 'hold_draft',
        allowed: true,
        reasonCode: activeCircuit ? 'CIRCUIT_CAPPED_DRAFT' : 'EGRESS_HOLD_DRAFT',
        summary: `策略决策：进入草稿审批队列，经维护者批准后再发布至外部社区。`,
        effectiveRole,
        effectiveEgressMode: 'draft',
        matchedProcedure,
        gateChain,
        snapshotId,
        evaluatedAt,
      }
    }
    gateChain.push({
      gate: 'G3_EGRESS',
      passed: true,
      reasonCode: 'EGRESS_AUTO_ALLOWED',
      summary: `场景 ${scenarioId} 处于自动模式（auto），允许直接执行并外发。`,
    })
    return {
      verdict: 'allow_auto',
      allowed: true,
      reasonCode: 'EGRESS_AUTO_ALLOWED',
      summary: `策略决策通过：允许按「${matchedProcedure?.name ?? request.trigger}」自动执行并外发。`,
      effectiveRole,
      effectiveEgressMode: 'auto',
      matchedProcedure,
      gateChain,
      snapshotId,
      evaluatedAt,
    }
  }

  return {
    verdict: 'allow_auto',
    allowed: true,
    reasonCode: 'DECISION_ALLOWED',
    summary: `策略决策通过：全部门禁校验通过，允许按「${matchedProcedure?.name ?? request.trigger}」执行。`,
    effectiveRole,
    matchedProcedure,
    gateChain,
    snapshotId,
    evaluatedAt,
  }
}
