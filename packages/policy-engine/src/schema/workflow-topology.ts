/**
 * Canonical Community Agentic Collaboration Network Topology:
 * - Four Shared Asset Bases ("三库一画像": 仓库规范与 Skill 库 · 工程判据库 · 验证证据库 · 开发者画像库)
 *   and their 15 concrete sub-stores ("细化小方格");
 * - Canonical Workflow Plugin Slots (Client Precheck Skill + 4 ISSUE Slots + 6 PR Slots):
 *   every slot ships with built-in default plugins out-of-the-box and is openly replaceable per repository under Gate ② zero-write-token isolation;
 * - P3–P4 (CI) and P5–P6 (AI review) are stable stage identifiers; visual and plugin execution order
 *   follows `sequence`: AI code review before CI orchestration.
 * - Deterministic anti-poisoning write guards enforcing `Fact` auto-append vs `Criterion` maintainer-confirmed commit.
 */
import type {
  SharedAssetBaseDescriptor,
  SharedAssetBaseId,
  SharedAssetSubStoreDescriptor,
  SharedAssetSubStoreId,
  SlotAssetWriteMode,
  WorkflowPluginSlotDescriptor,
  WorkflowPluginSlotId,
  WorkflowStage,
} from '../types/index.ts'
import { PolicyInvariantError } from './l-sys.ts'

const RAW_SHARED_ASSET_BASES = {
  repo_spec_skill_store: {
    baseId: 'repo_spec_skill_store',
    displayName: '仓库规范与 Skill 库',
    writeAuthority: 'protected_branch_readonly',
    subStoreIds: [
      'spec_skill.issue_precheck_skill',
      'spec_skill.pr_precheck_skill',
      'spec_skill.coding_design_spec',
      'spec_skill.high_risk_verification_rule',
    ],
    summary: '由策略引擎统一管理挂载位置与底线：Skill 仅承载标准化工作流契约指导（其中 Issue/PR 规范化属 L-Org 项目底线 Skill 锁定不可改），具体定制规则与规范文件在各代码仓主干自主维护。',
  },
  engineering_criterion_store: {
    baseId: 'engineering_criterion_store',
    displayName: '工程判据库',
    writeAuthority: 'maintainer_confirmed_decision',
    subStoreIds: [
      'criterion.issue_root_cause',
      'criterion.pr_same_topic',
      'criterion.low_value_pattern',
      'criterion.code_review_rule',
      'criterion.ci_fault_boundary',
    ],
    summary: '经 Maintainer / Committer 确认后跨单生效的同根、同题、低价值、代码检视与 CI 故障定界判据（严禁外部交互自动改写防投毒）。',
  },
  verification_evidence_store: {
    baseId: 'verification_evidence_store',
    displayName: '验证证据库',
    writeAuthority: 'append_only_machine_fact',
    subStoreIds: [
      'evidence.sandbox_reproduction',
      'evidence.ci_build_log',
      'evidence.npu_hardware_receipt',
      'evidence.review_closure_record',
    ],
    summary: '只追加、不可篡改的客观运行与核验物证（沙箱复现证据、CI 构建与阶段日志、NPU 真机测试 SHA 回执、检视整改闭环记录）。',
  },
  developer_profile_store: {
    baseId: 'developer_profile_store',
    displayName: '开发者画像库',
    writeAuthority: 'derived_actor_profile',
    subStoreIds: [
      'profile.contributor',
      'profile.maintainer',
    ],
    summary: '按社区角色划分的贡献者画像（四维三级可信评估与高潜培养识别）与维护者画像（涵盖 Maintainer 与 Committer 专长、负荷与导师带教）。',
  },
} as const satisfies Record<SharedAssetBaseId, SharedAssetBaseDescriptor>

export const SHARED_ASSET_BASE_REGISTRY: Readonly<Record<SharedAssetBaseId, SharedAssetBaseDescriptor>> =
  Object.freeze(RAW_SHARED_ASSET_BASES)

const RAW_SHARED_ASSET_SUB_STORES = {
  'spec_skill.issue_precheck_skill': {
    subStoreId: 'spec_skill.issue_precheck_skill',
    baseId: 'repo_spec_skill_store',
    displayName: 'Issue 规范化 Skill',
    writeAuthority: 'protected_branch_readonly',
    summary: '项目级底线 Skill（L-Org 锁定不可删改）：承载 Issue 规范化工作流契约指导，通过仓库贡献指南牵引，支持本地仓预置或经 MCP 动态调取位置并结合目标仓模板执行预检。',
  },
  'spec_skill.pr_precheck_skill': {
    subStoreId: 'spec_skill.pr_precheck_skill',
    baseId: 'repo_spec_skill_store',
    displayName: 'PR 规范化 Skill',
    writeAuthority: 'protected_branch_readonly',
    summary: '项目级底线 Skill（L-Org 锁定不可删改）：承载 PR 规范化工作流契约指导，通过仓库贡献指南牵引，支持本地仓预置或经 MCP 动态调取位置并结合目标仓规则执行预检。',
  },
  'spec_skill.coding_design_spec': {
    subStoreId: 'spec_skill.coding_design_spec',
    baseId: 'repo_spec_skill_store',
    displayName: '模块设计与编码规范',
    writeAuthority: 'protected_branch_readonly',
    summary: '模块设计规格（SDD）、算子/运行时编码规范与领域开发 Skill。',
  },
  'spec_skill.high_risk_verification_rule': {
    subStoreId: 'spec_skill.high_risk_verification_rule',
    baseId: 'repo_spec_skill_store',
    displayName: '高危目录与必测规约',
    writeAuthority: 'protected_branch_readonly',
    summary: '构建/权限/核心算子等高危路径定义、必测 CI 作业矩阵、必需 NPU 型号标签与纯文档豁免规约。',
  },
  'criterion.issue_root_cause': {
    subStoreId: 'criterion.issue_root_cause',
    baseId: 'engineering_criterion_store',
    displayName: 'Issue 同根判据',
    writeAuthority: 'maintainer_confirmed_decision',
    summary: '经维护者确认的跨工单同根因缺陷特征与归并主单映射判据。',
  },
  'criterion.pr_same_topic': {
    subStoreId: 'criterion.pr_same_topic',
    baseId: 'engineering_criterion_store',
    displayName: 'PR 同题判据',
    writeAuthority: 'maintainer_confirmed_decision',
    summary: '同一修复目标下的重复提交判据与多候选补丁选优决定。',
  },
  'criterion.low_value_pattern': {
    subStoreId: 'criterion.low_value_pattern',
    baseId: 'engineering_criterion_store',
    displayName: '低价值识别判据',
    writeAuthority: 'maintainer_confirmed_decision',
    summary: '伪贡献、同骨架批量微改、冗余无效单测等低净价值提交识别判据。',
  },
  'criterion.code_review_rule': {
    subStoreId: 'criterion.code_review_rule',
    baseId: 'engineering_criterion_store',
    displayName: '代码检视判据',
    writeAuthority: 'maintainer_confirmed_decision',
    summary: '领域高频缺陷检视规则与经人工复核剔除的历史误报反例判据。',
  },
  'criterion.ci_fault_boundary': {
    subStoreId: 'criterion.ci_fault_boundary',
    baseId: 'engineering_criterion_store',
    displayName: 'CI 故障定界判据',
    writeAuthority: 'maintainer_confirmed_decision',
    summary: '区分提交代码缺陷、主干基线退化与平台/基础设施阶段故障的定界签名判据。',
  },
  'evidence.sandbox_reproduction': {
    subStoreId: 'evidence.sandbox_reproduction',
    baseId: 'verification_evidence_store',
    displayName: '沙箱复现证据',
    writeAuthority: 'append_only_machine_fact',
    summary: '隔离沙箱复现环境快照、最小复现脚本与报错堆栈物证。',
  },
  'evidence.ci_build_log': {
    subStoreId: 'evidence.ci_build_log',
    baseId: 'verification_evidence_store',
    displayName: 'CI 构建与日志证据',
    writeAuthority: 'append_only_machine_fact',
    summary: '流水线 Run/Job 执行回执、静态检查结果与失败阶段结构化日志摘要。',
  },
  'evidence.npu_hardware_receipt': {
    subStoreId: 'evidence.npu_hardware_receipt',
    baseId: 'verification_evidence_store',
    displayName: 'NPU 真机测试回执',
    writeAuthority: 'append_only_machine_fact',
    summary: '绑定实际检出代码 Commit SHA、物理 NPU 设备型号与执行用例清单的不可篡改实机回执。',
  },
  'evidence.review_closure_record': {
    subStoreId: 'evidence.review_closure_record',
    baseId: 'verification_evidence_store',
    displayName: '检视闭环记录',
    writeAuthority: 'append_only_machine_fact',
    summary: '多轮增量代码检视问题修复状态、静态检查履约闭环与人工豁免留痕。',
  },
  'profile.contributor': {
    subStoreId: 'profile.contributor',
    baseId: 'developer_profile_store',
    displayName: '贡献者画像',
    writeAuthority: 'derived_actor_profile',
    targetRoles: ['contributor'],
    summary: '面向 Contributor 的四维（身份清晰度/参与态度/交付质量/社区认可度）× 三级（红线项/建议项/优选项）可信画像，支撑初筛红线拦截、CI/检视资源优先级调度、合入辅助研判与高潜人才长期培养识别。',
  },
  'profile.maintainer': {
    subStoreId: 'profile.maintainer',
    baseId: 'developer_profile_store',
    displayName: '维护者画像',
    writeAuthority: 'derived_actor_profile',
    targetRoles: ['maintainer', 'committer'],
    summary: '统一覆盖 Maintainer（SIG 跨仓/全仓维护者）与 Committer（单仓/目录审核人）的模块专长、实时在途负荷与防过载状态、履职均衡度及观察期候补导师带教配对画像。',
  },
} as const satisfies Record<SharedAssetSubStoreId, SharedAssetSubStoreDescriptor>

export const SHARED_ASSET_SUB_STORE_REGISTRY: Readonly<Record<SharedAssetSubStoreId, SharedAssetSubStoreDescriptor>> =
  Object.freeze(RAW_SHARED_ASSET_SUB_STORES)

const RAW_WORKFLOW_PLUGIN_SLOTS = {
  'client.precheck-skill': {
    slotId: 'client.precheck-skill',
    displayName: 'Issue / PR 规范化预检 Skill',
    shortName: '规范化预检 Skill',
    workflow: 'client',
    sequence: 0,
    stages: ['I0', 'P0'],
    readsFrom: [
      'spec_skill.issue_precheck_skill',
      'spec_skill.pr_precheck_skill',
      'criterion.issue_root_cause',
      'criterion.pr_same_topic',
    ],
    writesTo: [],
    defaultPluginIds: ['community-contributor-collab', 'mcp-precheck'],
    replaceableSlot: false,
    openEcosystemSlot: false,
    publicSurfacePolicy: 'client_local_only',
    summary: '项目级底线 Skill（L-Org 锁定不可替换）：经仓库贡献指南牵引，在端侧 Coding Agent 提交前通过本地预置或 MCP 动态寻址加载项目底线预检 Skill 与目标仓规则，完成自检与在途查重避撞。',
  },
  'issue.intake-dedup': {
    slotId: 'issue.intake-dedup',
    displayName: 'Issue 准入查重插件',
    shortName: 'Issue 准入查重',
    workflow: 'issue',
    sequence: 1,
    stages: ['I0', 'I1'],
    readsFrom: [
      'spec_skill.issue_precheck_skill',
      'criterion.issue_root_cause',
      'profile.contributor',
    ],
    writesTo: [
      { subStoreId: 'criterion.issue_root_cause', writeMode: 'propose_candidate_criterion' },
    ],
    defaultPluginIds: [
      'intake-guard',
      'issue-check',
      'intake-dedup',
      'dsh-community-contributor-trust-gate',
    ],
    replaceableSlot: true,
    openEcosystemSlot: true,
    publicSurfacePolicy: 'objective_facts_only',
    summary: '执行红线反刷单拦截、必填要素校验与跨单同根查重，在启动复现沙箱前低成本短路噪音并一次性通知补齐缺项。',
  },
  'issue.sandbox-repro': {
    slotId: 'issue.sandbox-repro',
    displayName: 'Issue 沙箱复现插件',
    shortName: 'Issue 沙箱复现',
    workflow: 'issue',
    sequence: 2,
    stages: ['I0', 'I2'],
    readsFrom: [
      'spec_skill.coding_design_spec',
      'evidence.sandbox_reproduction',
    ],
    writesTo: [
      { subStoreId: 'evidence.sandbox_reproduction', writeMode: 'auto_append_fact' },
    ],
    defaultPluginIds: ['issue-verify', 'auto-responder', 'reproduction'],
    replaceableSlot: true,
    openEcosystemSlot: true,
    publicSurfacePolicy: 'objective_facts_only',
    summary: '仅对非重复且要素齐备的缺陷单在无凭据沙箱执行最小复现并沉淀物证；简单可复现问题标记 good first issue 按分级认领窗推送贡献者认领。',
  },
  'issue.triage-assign': {
    slotId: 'issue.triage-assign',
    displayName: 'Issue 分诊派单插件',
    shortName: 'Issue 分诊派单',
    workflow: 'issue',
    sequence: 3,
    stages: ['I1'],
    readsFrom: [
      'evidence.sandbox_reproduction',
      'profile.maintainer',
    ],
    writesTo: [],
    defaultPluginIds: ['dsh-community-maintainer-triage', 'issue-triage-label'],
    replaceableSlot: true,
    openEcosystemSlot: true,
    publicSurfacePolicy: 'objective_facts_only',
    summary: '读取维护者画像（Maintainer / Committer 专长与实时在手负荷防过载），精准推荐承接责任人并附前置查重与复现上下文。',
  },
  'issue.assisted-fix': {
    slotId: 'issue.assisted-fix',
    displayName: 'Issue 辅助修复插件',
    shortName: 'Issue 辅助修复',
    workflow: 'issue',
    sequence: 4,
    stages: ['I2'],
    readsFrom: [
      'spec_skill.coding_design_spec',
      'evidence.sandbox_reproduction',
    ],
    writesTo: [],
    defaultPluginIds: ['workflow-dispatch', 'dsh-sandbox-fixer'],
    replaceableSlot: true,
    openEcosystemSlot: true,
    publicSurfacePolicy: 'objective_facts_only',
    summary: '针对认领窗超时未领的简单问题或经维护者显式授权的任务，在隔离沙箱生成候选修复补丁并经目标工单贯通转入 PR 工作流。',
  },
  'pr.intake-dedup': {
    slotId: 'pr.intake-dedup',
    displayName: 'PR 准入查重插件',
    shortName: 'PR 准入查重',
    workflow: 'pr',
    sequence: 1,
    stages: ['P0', 'P1'],
    readsFrom: [
      'spec_skill.pr_precheck_skill',
      'criterion.pr_same_topic',
      'profile.contributor',
    ],
    writesTo: [
      { subStoreId: 'criterion.pr_same_topic', writeMode: 'propose_candidate_criterion' },
    ],
    defaultPluginIds: [
      'intake-guard',
      'pr-check',
      'intake-dedup',
      'security-check',
      'dsh-community-contributor-trust-gate',
    ],
    replaceableSlot: true,
    openEcosystemSlot: true,
    publicSurfacePolicy: 'objective_facts_only',
    summary: '核验 PR 规范与敏感文件、拦截触及红线的恶意刷单、调用同题判据查重与多稿归拢，一次性通知作者补齐或劝退。',
  },
  'pr.eval-dispatch': {
    slotId: 'pr.eval-dispatch',
    displayName: 'PR 评估调度插件',
    shortName: 'PR 评估调度',
    workflow: 'pr',
    sequence: 2,
    stages: ['P1', 'P2'],
    readsFrom: [
      'spec_skill.high_risk_verification_rule',
      'criterion.low_value_pattern',
      'profile.contributor',
    ],
    writesTo: [
      { subStoreId: 'criterion.low_value_pattern', writeMode: 'propose_candidate_criterion' },
    ],
    defaultPluginIds: ['dsh-community-contributor-trust-gate', 'vit-resource-scheduler'],
    replaceableSlot: true,
    openEcosystemSlot: true,
    publicSurfacePolicy: 'objective_facts_only',
    summary: '结合低价值判据、高危目录规约与贡献者画像（建议项/优选项），编排 AI 代码检视与 CI/NPU 算力队列优先级（高可信绝不豁免高危深审）。',
  },
  'pr.code-review': {
    slotId: 'pr.code-review',
    displayName: 'AI 代码检视插件',
    shortName: 'AI 代码检视',
    workflow: 'pr',
    sequence: 3,
    stages: ['P5', 'P6'],
    readsFrom: [
      'spec_skill.coding_design_spec',
      'criterion.code_review_rule',
      'evidence.review_closure_record',
    ],
    writesTo: [
      { subStoreId: 'evidence.review_closure_record', writeMode: 'auto_append_fact' },
      { subStoreId: 'criterion.code_review_rule', writeMode: 'propose_candidate_criterion' },
    ],
    defaultPluginIds: ['review', 'reviewer'],
    replaceableSlot: true,
    openEcosystemSlot: true,
    publicSurfacePolicy: 'objective_facts_only',
    summary: '读取模块编码规范与代码检视判据开展多轮增量检视交互，自动记录检视闭环证据并提议候选新判据（待维护者确认入库）。',
  },
  'pr.ci-orchestrator': {
    slotId: 'pr.ci-orchestrator',
    displayName: 'CI 智能编排插件',
    shortName: 'CI 智能编排',
    workflow: 'pr',
    sequence: 4,
    stages: ['P3', 'P4'],
    readsFrom: [
      'spec_skill.high_risk_verification_rule',
      'criterion.ci_fault_boundary',
      'evidence.ci_build_log',
    ],
    writesTo: [
      { subStoreId: 'evidence.ci_build_log', writeMode: 'auto_append_fact' },
      { subStoreId: 'evidence.npu_hardware_receipt', writeMode: 'auto_append_fact' },
      { subStoreId: 'criterion.ci_fault_boundary', writeMode: 'propose_candidate_criterion' },
    ],
    defaultPluginIds: ['ci-doctor', 'gate-rules-db'],
    replaceableSlot: true,
    openEcosystemSlot: true,
    publicSurfacePolicy: 'objective_facts_only',
    summary: '按改动范围动态裁剪必测 Job 与 NPU 调用（如纯文档免 NPU）；结合 CI 故障定界判据对平台偶发抖动有界静默重跑，仅代码问题通知提交者。',
  },
  'pr.merge-acceptance': {
    slotId: 'pr.merge-acceptance',
    displayName: 'PR 合入验收插件',
    shortName: 'PR 合入验收',
    workflow: 'pr',
    sequence: 5,
    stages: ['P5', 'P7', 'P8'],
    readsFrom: [
      'spec_skill.high_risk_verification_rule',
      'criterion.low_value_pattern',
      'evidence.npu_hardware_receipt',
      'evidence.review_closure_record',
      'profile.contributor',
      'profile.maintainer',
    ],
    writesTo: [],
    defaultPluginIds: ['dsh-community-maintainer-triage', 'p8-sha-acceptance'],
    replaceableSlot: true,
    openEcosystemSlot: true,
    publicSurfacePolicy: 'objective_facts_only',
    summary: '对账最终待合入代码 Commit SHA 的真机验证证据与检视闭环，按维护者画像匹配 Committer / Maintainer 人工终审（插件端呈现画像等全量辅助信息，AtomGit 原帖仅展示客观工程核验结果）。',
  },
  'pr.delivery-closure': {
    slotId: 'pr.delivery-closure',
    displayName: 'PR 交付闭环插件',
    shortName: 'PR 交付闭环',
    workflow: 'pr',
    sequence: 6,
    stages: ['P8', 'I3'],
    readsFrom: [
      'evidence.npu_hardware_receipt',
      'evidence.review_closure_record',
    ],
    writesTo: [
      { subStoreId: 'criterion.issue_root_cause', writeMode: 'commit_confirmed_criterion' },
      { subStoreId: 'criterion.pr_same_topic', writeMode: 'commit_confirmed_criterion' },
      { subStoreId: 'criterion.low_value_pattern', writeMode: 'commit_confirmed_criterion' },
      { subStoreId: 'criterion.code_review_rule', writeMode: 'commit_confirmed_criterion' },
      { subStoreId: 'criterion.ci_fault_boundary', writeMode: 'commit_confirmed_criterion' },
      { subStoreId: 'profile.contributor', writeMode: 'record_profile_feedback' },
      { subStoreId: 'profile.maintainer', writeMode: 'record_profile_feedback' },
    ],
    defaultPluginIds: ['stale-lifecycle', 'delivery-closure'],
    replaceableSlot: true,
    openEcosystemSlot: true,
    publicSurfacePolicy: 'objective_facts_only',
    summary: '依据合入或拒绝终裁将经确认的判据正式写入工程判据库、履约事实回灌开发者画像，通知提交者与审核人并在关联 Issue 原帖汇总回告验证结论。',
  },
} as const satisfies Record<WorkflowPluginSlotId, WorkflowPluginSlotDescriptor>

export const WORKFLOW_PLUGIN_SLOT_REGISTRY: Readonly<Record<WorkflowPluginSlotId, WorkflowPluginSlotDescriptor>> =
  Object.freeze(RAW_WORKFLOW_PLUGIN_SLOTS)

/**
 * Deterministically resolves a concrete `pluginId` (built-in atomic plugin or 3rd-party manifest)
 * to its canonical `WorkflowPluginSlotDescriptor` given optional workflow kind / stage context.
 */
export function resolveWorkflowPluginSlot(
  pluginId: string,
  context?: {
    readonly kind?: 'issue' | 'pr'
    readonly stage?: WorkflowStage
    readonly explicitSlotId?: WorkflowPluginSlotId
  },
): WorkflowPluginSlotDescriptor | undefined {
  if (context?.explicitSlotId) {
    return WORKFLOW_PLUGIN_SLOT_REGISTRY[context.explicitSlotId]
  }
  const normalized = pluginId.trim().toLowerCase()
  const inferredKind: 'issue' | 'pr' | undefined =
    context?.kind
    ?? (context?.stage?.startsWith('I') ? 'issue' : context?.stage?.startsWith('P') ? 'pr' : undefined)

  if (normalized === 'intake-guard' || normalized === 'intake-dedup') {
    return inferredKind === 'pr'
      ? WORKFLOW_PLUGIN_SLOT_REGISTRY['pr.intake-dedup']
      : WORKFLOW_PLUGIN_SLOT_REGISTRY['issue.intake-dedup']
  }
  if (normalized === 'dsh-community-contributor-trust-gate' || normalized === 'dsh-contributor-trust-gate') {
    if (context?.stage === 'P2' || context?.stage === 'P1') {
      return WORKFLOW_PLUGIN_SLOT_REGISTRY['pr.eval-dispatch']
    }
    return inferredKind === 'pr'
      ? WORKFLOW_PLUGIN_SLOT_REGISTRY['pr.intake-dedup']
      : WORKFLOW_PLUGIN_SLOT_REGISTRY['issue.intake-dedup']
  }
  if (normalized === 'dsh-community-maintainer-triage' || normalized === 'dsh-maintainer-triage') {
    return inferredKind === 'pr'
      ? WORKFLOW_PLUGIN_SLOT_REGISTRY['pr.merge-acceptance']
      : WORKFLOW_PLUGIN_SLOT_REGISTRY['issue.triage-assign']
  }
  if (normalized === 'stale-lifecycle') {
    return WORKFLOW_PLUGIN_SLOT_REGISTRY['pr.delivery-closure']
  }

  for (const slot of Object.values(WORKFLOW_PLUGIN_SLOT_REGISTRY)) {
    if (inferredKind && slot.workflow !== 'client' && slot.workflow !== inferredKind) continue
    if (slot.defaultPluginIds.includes(normalized)) {
      return slot
    }
  }
  for (const slot of Object.values(WORKFLOW_PLUGIN_SLOT_REGISTRY)) {
    if (slot.defaultPluginIds.includes(normalized)) {
      return slot
    }
  }
  return undefined
}

/**
 * Enforces anti-poisoning write boundaries across the four shared asset bases ("三库一画像"):
 * 1. `repo_spec_skill_store` (`spec_skill.*`) is strictly read-only at ticket runtime;
 * 2. `engineering_criterion_store` (`criterion.*`) NEVER allows direct active writes without human Maintainer/Committer confirmation;
 * 3. `verification_evidence_store` (`evidence.*`) accepts append-only machine facts (`auto_append_fact`).
 */
export function assertSlotAssetWriteSafety(input: {
  readonly slotId: WorkflowPluginSlotId
  readonly subStoreId: SharedAssetSubStoreId
  readonly writeMode: SlotAssetWriteMode
  readonly confirmedByMaintainer: boolean
}): void {
  const subStore = SHARED_ASSET_SUB_STORE_REGISTRY[input.subStoreId]
  if (!subStore) {
    throw new PolicyInvariantError('INVALID_ASSET_SUB_STORE', `Unknown shared asset sub-store: ${input.subStoreId}`)
  }

  if (subStore.writeAuthority === 'protected_branch_readonly') {
    throw new PolicyInvariantError(
      'L_SYS_SPEC_SKILL_RUNTIME_READONLY',
      `Slot "${input.slotId}" cannot mutate "${input.subStoreId}" at runtime; 仓库规范与 Skill 库 is only updated via protected branch PR merge`,
    )
  }

  if (subStore.writeAuthority === 'maintainer_confirmed_decision') {
    if (input.writeMode === 'auto_append_fact') {
      throw new PolicyInvariantError(
        'L_SYS_CRITERION_DIRECT_WRITE_FORBIDDEN',
        `Slot "${input.slotId}" cannot auto-write active criterion "${input.subStoreId}" without maintainer confirmation (anti-poisoning boundary)`,
      )
    }
    if (input.writeMode === 'commit_confirmed_criterion' && !input.confirmedByMaintainer) {
      throw new PolicyInvariantError(
        'L_SYS_CRITERION_CONFIRMATION_REQUIRED',
        `Committing active criterion into "${input.subStoreId}" requires explicit Maintainer / Committer confirmation`,
      )
    }
  }

  if (subStore.writeAuthority === 'append_only_machine_fact' && input.writeMode !== 'auto_append_fact') {
    throw new PolicyInvariantError(
      'L_SYS_EVIDENCE_APPEND_ONLY',
      `Verification evidence sub-store "${input.subStoreId}" only accepts objective machine fact appends (auto_append_fact)`,
    )
  }
  const slot = WORKFLOW_PLUGIN_SLOT_REGISTRY[input.slotId]
  if (!slot?.writesTo?.some(w => w.subStoreId === input.subStoreId && w.writeMode === input.writeMode)) {
    throw new PolicyInvariantError('SLOT_ASSET_WRITE_DENIED',
      `Slot "${input.slotId}" cannot use "${input.writeMode}" on "${input.subStoreId}"`)
  }
}

/** A replacement inherits at most its slot's permissions, never those of the orchestration host. */
export function assertSlotPluginAssets(
  slotId: WorkflowPluginSlotId,
  reads: readonly SharedAssetSubStoreId[],
  writes: readonly { readonly subStoreId: SharedAssetSubStoreId; readonly writeMode: SlotAssetWriteMode }[],
): void {
  const slot = WORKFLOW_PLUGIN_SLOT_REGISTRY[slotId]
  for (const subStoreId of reads) {
    if (!slot?.readsFrom?.includes(subStoreId)) {
      throw new PolicyInvariantError('SLOT_ASSET_READ_DENIED', `Slot "${slotId}" cannot read "${subStoreId}"`)
    }
  }
  for (const { subStoreId, writeMode } of writes) {
    assertSlotAssetWriteSafety({ slotId, subStoreId, writeMode, confirmedByMaintainer: false })
    if (writeMode === 'record_profile_feedback') {
      throw new PolicyInvariantError('SLOT_DIRECT_PROFILE_WRITE_DENIED', 'Only the host may record confirmed profile feedback')
    }
  }
}
