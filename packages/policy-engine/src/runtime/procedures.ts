/**
 * Governance Procedure (SOP) Registry for `@community-workflows/policy-engine`.
 * Elevates the engine from static rule configuration to explicit, stage-ordered community governance
 * procedures whose per-step effective status (active / disabled / shadow / draft / clamped / circuit_tripped)
 * is compiled deterministically from the active 3-tier `CompiledPolicy` and runtime `CircuitBreaker`.
 */
import type {
  CircuitRecord,
  CompiledPolicy,
  CommunityRole,
  EgressMode,
  PolicyOriginLayer,
  ScenarioId,
} from '../types/index.ts'
import { resolveEffectiveEgressMode } from './circuit-breaker.ts'

export type ProcedureTrigger =
  | 'issue.opened'
  | 'pr.opened'
  | 'pr.review'
  | 'ci.failed'
  | 'command.mention'
  | 'schedule.stale'

export type ProcedureStageKey =
  | 'intake'
  | 'preprocess'
  | 'verify'
  | 'triage'
  | 'review'
  | 'merge'
  | 'lifecycle'

export type ProcedureStepLiveStatus =
  | 'active'
  | 'draft'
  | 'shadow'
  | 'disabled'
  | 'circuit_tripped'

export interface GovernanceProcedureStep {
  readonly id: string
  readonly order: number
  readonly stage: ProcedureStageKey
  readonly name: string
  readonly description: string
  readonly module: string
  readonly requiredRole?: CommunityRole
  readonly scenarioId?: ScenarioId
  readonly egressMode?: EgressMode
  readonly status: ProcedureStepLiveStatus
  readonly origin: PolicyOriginLayer
  readonly onFailure: 'continue' | 'quarantine' | 'hold_draft' | 'escalate_maintainer' | 'abort'
}

export interface GovernanceProcedure {
  readonly id: string
  readonly domain: 'service' | 'business'
  readonly trigger: ProcedureTrigger
  readonly name: string
  readonly summary: string
  readonly enabled: boolean
  readonly requiredEvidence: readonly string[]
  readonly escalationTarget: 'maintainer' | 'admin' | 'human_takeover'
  readonly steps: readonly GovernanceProcedureStep[]
}

function resolveScenarioStatus(
  compiled: CompiledPolicy,
  circuits: ReadonlyMap<string, CircuitRecord>,
  scenarioId: ScenarioId,
  featureEnabled: boolean,
): { status: ProcedureStepLiveStatus; egressMode: EgressMode; origin: PolicyOriginLayer } {
  const configured = compiled.service.egress.scenarios[scenarioId]
  const { effectiveMode, circuitTripped } = resolveEffectiveEgressMode(configured, circuits, scenarioId)
  const origin = circuitTripped ? 'circuit' : (compiled.provenance[`service.egress.scenarios.${scenarioId}`] ?? 'panel')
  if (!featureEnabled || effectiveMode === 'off') {
    return { status: 'disabled', egressMode: 'off', origin }
  }
  if (circuitTripped) {
    return { status: 'circuit_tripped', egressMode: effectiveMode, origin: 'circuit' }
  }
  if (effectiveMode === 'shadow') return { status: 'shadow', egressMode: 'shadow', origin }
  if (effectiveMode === 'draft') return { status: 'draft', egressMode: 'draft', origin }
  return { status: 'active', egressMode: 'auto', origin }
}

/**
 * Compiles the live set of community Governance Procedures (SOPs) from the active compiled policy & circuits.
 */
export function compileGovernanceProcedures(
  compiled: CompiledPolicy,
  circuits: ReadonlyMap<string, CircuitRecord> = new Map(),
): readonly GovernanceProcedure[] {
  const svc = compiled.service
  const biz = compiled.business
  const paused = svc.ingress.paused

  const dedup = resolveScenarioStatus(compiled, circuits, 'issue_root_cause_dedup', biz.dedup.enabled)
  const missingInfo = resolveScenarioStatus(compiled, circuits, 'issue_missing_info', biz.issue.check.enabled)
  const autoResp = resolveScenarioStatus(compiled, circuits, 'issue_auto_response', biz.issue.autoResponder.enabled)
  const reviewerRec = resolveScenarioStatus(compiled, circuits, 'reviewer_recommendation', biz.issue.triageLabel.enabled)
  const prReview = resolveScenarioStatus(compiled, circuits, 'pr_incremental_review', biz.review.enabled)
  const ciDiag = resolveScenarioStatus(compiled, circuits, 'pr_ci_diagnosis', biz.ciDoctor.enabled)
  const stale = resolveScenarioStatus(compiled, circuits, 'stale_lifecycle', biz.stale.enabled)
  const coarse = resolveScenarioStatus(compiled, circuits, 'intake_coarse_screening', svc.ingress.guard.enabled)

  const freezeProc = (proc: GovernanceProcedure): GovernanceProcedure =>
    Object.freeze({ ...proc, steps: Object.freeze(proc.steps.map(s => Object.freeze(s))) })

  const procedures: GovernanceProcedure[] = [
    freezeProc({
      id: 'sop.issue.intake',
      domain: 'business',
      trigger: 'issue.opened',
      name: 'Issue 接入、核验与分级响应规程',
      summary: '新 Issue 进入社区后依次执行防刷准入、根因去重、模板规范核验、有效性/源码归因验证及自动答疑路由。',
      enabled: !paused,
      requiredEvidence: ['issue_body', 'corpus_similarity', 'source_attribution_or_docs'],
      escalationTarget: 'maintainer',
      steps: [
        {
          id: 'issue.step.guard',
          order: 1,
          stage: 'intake',
          name: '入口风控与防刷准入',
          description: `10 分钟单用户限流 ≤ ${svc.ingress.guard.burstLimitPer10m}，超限或可疑注入自动贴隔离标签 ${svc.ingress.guard.quarantineLabel}。`,
          module: 'guard',
          scenarioId: 'intake_coarse_screening',
          egressMode: coarse.egressMode,
          status: paused ? 'disabled' : (svc.ingress.guard.enabled ? coarse.status : 'disabled'),
          origin: compiled.provenance['service.ingress.guard.enabled'] ?? 'l-org',
          onFailure: 'quarantine',
        },
        {
          id: 'issue.step.dedup',
          order: 2,
          stage: 'preprocess',
          name: '历史根因去重识别',
          description: `相似度阈值 ${biz.dedup.similarityThreshold}（回溯 ${biz.dedup.lookbackDays} 天），命中重复时关联原单并阻断下游重复消耗。`,
          module: 'dedup',
          scenarioId: 'issue_root_cause_dedup',
          egressMode: dedup.egressMode,
          status: paused ? 'disabled' : dedup.status,
          origin: dedup.origin,
          onFailure: 'continue',
        },
        {
          id: 'issue.step.check',
          order: 3,
          stage: 'preprocess',
          name: 'Issue 模板与要素规范检查',
          description: `检查复现步骤/环境等必填要素，缺失时贴 ${biz.issue.check.missingInfoLabel} 并引导补充。`,
          module: 'check',
          scenarioId: 'issue_missing_info',
          egressMode: missingInfo.egressMode,
          status: paused ? 'disabled' : missingInfo.status,
          origin: missingInfo.origin,
          onFailure: 'continue',
        },
        {
          id: 'issue.step.verify_respond',
          order: 4,
          stage: 'verify',
          name: '有效性验证、源码归因与自动答疑',
          description: `有效性验证=${biz.issue.autoResponder.verifyValidity ? '开' : '关'}，源码归因=${biz.issue.autoResponder.sourceAttribution ? '开' : '关'}，高置信度才贴结论标签。`,
          module: 'verify',
          scenarioId: 'issue_auto_response',
          egressMode: autoResp.egressMode,
          status: paused ? 'disabled' : autoResp.status,
          origin: autoResp.origin,
          onFailure: 'hold_draft',
        },
        {
          id: 'issue.step.triage',
          order: 5,
          stage: 'triage',
          name: '智能打标与维护者路由分派',
          description: `按 ${biz.issue.triageLabel.roster} 花名册分派责任人（autoAssign=${biz.issue.triageLabel.autoAssign ? '开' : '关'}）。`,
          module: 'triage',
          scenarioId: 'reviewer_recommendation',
          egressMode: reviewerRec.egressMode,
          status: paused ? 'disabled' : reviewerRec.status,
          origin: reviewerRec.origin,
          onFailure: 'escalate_maintainer',
        },
      ],
    }),
    freezeProc({
      id: 'sop.pr.review_merge',
      domain: 'business',
      trigger: 'pr.opened',
      name: 'PR 预检、代码评审与安全合入规程',
      summary: 'PR 提交或更新后执行规范预检、路径责任人分派、增量代码评审，并在合入前强校验 CI 与非自合入红线。',
      enabled: !paused,
      requiredEvidence: ['pr_diff', 'ci_status', 'maintainer_approval'],
      escalationTarget: 'maintainer',
      steps: [
        {
          id: 'pr.step.precheck',
          order: 1,
          stage: 'preprocess',
          name: 'PR 预检（冲突 / 关联 Issue）',
          description: `冲突告警=${biz.prCheck.conflictWarning ? '开' : '关'}，强制关联 Issue=${biz.prCheck.requireLinkedIssue ? '开' : '关'}。`,
          module: 'check',
          status: paused || !biz.prCheck.enabled ? 'disabled' : 'active',
          origin: compiled.provenance['business.pr_check.enabled'] ?? 'panel',
          onFailure: 'continue',
        },
        {
          id: 'pr.step.routing',
          order: 2,
          stage: 'triage',
          name: '按变更路径匹配 OWNERS / MAINTAINERS',
          description: `花名册来源=${biz.workflow.roster}，按路径匹配=${biz.workflow.prByPath ? '开' : '关'}，根回退=${biz.workflow.fallbackToRoot ? '开' : '关'}。`,
          module: 'workflow',
          status: paused ? 'disabled' : 'active',
          origin: compiled.provenance['business.workflow.roster'] ?? 'panel',
          onFailure: 'escalate_maintainer',
        },
        {
          id: 'pr.step.review',
          order: 3,
          stage: 'review',
          name: 'AI 增量代码评审',
          description: `单次最大评审文件数 ${biz.review.maxFiles}，花名册=${biz.review.roster}，评审意见经 Gate ③ 外发。`,
          module: 'review',
          scenarioId: 'pr_incremental_review',
          egressMode: prReview.egressMode,
          status: paused ? 'disabled' : prReview.status,
          origin: prReview.origin,
          onFailure: 'hold_draft',
        },
        {
          id: 'pr.step.merge_gate',
          order: 4,
          stage: 'merge',
          name: 'CI 门禁与维护者非自合入审批',
          description: `合入前要求 CI=${biz.workflow.requireCiForMerge ? '强制' : '可选'}；L-Sys 永久禁止外部 PR 作者自合入及 --admin 绕过。`,
          module: 'workflow',
          requiredRole: 'maintainer',
          status: 'active',
          origin: compiled.provenance['business.workflow.require_ci_for_merge'] ?? 'l-org',
          onFailure: 'abort',
        },
      ],
    }),
    freezeProc({
      id: 'sop.ci.diagnosis',
      domain: 'business',
      trigger: 'ci.failed',
      name: 'CI 门禁失败诊断与处置规程',
      summary: 'PR 流水线失败时自动抓取日志、匹配门禁规则库并按 Gate ③ 自动化等级输出根因与修复建议。',
      enabled: !paused && biz.ciDoctor.enabled,
      requiredEvidence: ['failed_check_logs', 'gate_rule_match'],
      escalationTarget: 'maintainer',
      steps: [
        {
          id: 'ci.step.diagnose',
          order: 1,
          stage: 'review',
          name: '日志采集与门禁规则库归因',
          description: `自动收集失败 Job 日志并给出可操作修复建议（模式=${ciDiag.egressMode}）。`,
          module: 'ci',
          scenarioId: 'pr_ci_diagnosis',
          egressMode: ciDiag.egressMode,
          status: paused ? 'disabled' : ciDiag.status,
          origin: ciDiag.origin,
          onFailure: 'continue',
        },
      ],
    }),
    freezeProc({
      id: 'sop.command.execution',
      domain: 'service',
      trigger: 'command.mention',
      name: '@指令鉴权、单调守卫与沙箱执行规程',
      summary: '任何人在 Issue/PR 中 @机器人 发起指令时，依次完成四角色 RBAC 鉴权、显式授权核验、接管冻结与工具红线守卫。',
      enabled: true,
      requiredEvidence: ['actor_role_resolution', 'explicit_mandate', 'tool_guard_pass'],
      escalationTarget: 'human_takeover',
      steps: [
        {
          id: 'cmd.step.rbac',
          order: 1,
          stage: 'intake',
          name: '四角色 RBAC 与红线资格判定',
          description: '校验 Admin > Maintainer > Committer > Contributor 权限矩阵与仓库/路径范围，拦截非显式委派写操作、候补越权与隔离单非维护者操作。',
          module: 'rbac',
          status: 'active',
          origin: 'l-sys',
          onFailure: 'abort',
        },
        {
          id: 'cmd.step.tool_guard',
          order: 2,
          stage: 'review',
          name: 'DSH 单调工具守卫与沙箱隔离',
          description: '在每次工具执行前强制拦截强推保护分支、--admin 合入、篡改策略/名册文件、凭据外传及人工接管期写操作。',
          module: 'sandbox',
          status: 'active',
          origin: 'l-sys',
          onFailure: 'abort',
        },
      ],
    }),
    freezeProc({
      id: 'sop.stale.lifecycle',
      domain: 'business',
      trigger: 'schedule.stale',
      name: '沉寂 Issue/PR 定期提醒与清理规程',
      summary: '定期扫描长期无响应的开放条目，跳过免清理标签后先提醒再关闭。',
      enabled: !paused && biz.stale.enabled,
      requiredEvidence: ['last_activity_at', 'exempt_labels_check'],
      escalationTarget: 'maintainer',
      steps: [
        {
          id: 'stale.step.sweep',
          order: 1,
          stage: 'lifecycle',
          name: '沉寂标记与超期关闭',
          description: `无活动 ${biz.stale.daysBeforeStale} 天标记 ${biz.stale.staleLabel}，再过 ${biz.stale.daysBeforeClose} 天关闭（免清理：${biz.stale.exemptLabels.join(', ') || '无'}）。`,
          module: 'stale',
          scenarioId: 'stale_lifecycle',
          egressMode: stale.egressMode,
          status: paused ? 'disabled' : stale.status,
          origin: stale.origin,
          onFailure: 'continue',
        },
      ],
    }),
  ]
  return Object.freeze(procedures)
}
