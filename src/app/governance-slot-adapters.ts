/**
 * Feature-flagged implementations of external/environment-dependent capabilities
 * defined in `docs/architecture.md` (1+10 Workflow Plugin Slots & Three-Stores-One-Profile).
 *
 * Every adapter checks its dedicated flag in `GovernanceFeatureFlags` FIRST.
 * Because all flags default to `false`, calling any adapter in default production mode
 * returns `{ enabled: false, skipped: true }` in O(1) without impacting the active main workflow.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { Forge, ForgeItem, ForgeMerge } from '../hosting/forge.ts'
import type { PolicyEngineBridge } from './policy-engine-bridge.ts'
import {
  WORKFLOW_PLUGIN_SLOT_REGISTRY,
  assertSlotPluginAssets,
  matchesAnyGlob,
  matchingVerificationRules,
  matchesTargetBranch,
  type CompiledPolicy,
  type PolicyScopeDiff,
  type SharedAssetSubStoreId,
  type SlotAssetWriteMode,
  type WorkflowPluginSlotId,
} from '@community-workflows/policy-engine'
import {
  resolveGovernanceFeatureFlags,
  type GovernanceFeatureFlagKey,
  type GovernanceFeatureFlags,
} from './governance-feature-flags.ts'
import type {
  PersistedCriterionCandidateRecord,
  PersistedVerificationEvidenceRecord,
  SqlitePolicyStateStore,
} from './policy-state-store.ts'

export function isNonUrgentGoodFirstIssue(labels: readonly string[]): boolean {
  return labels.some(label => /^good[- ]first[- ]issue$/i.test(label))
    && !labels.some(label => /(?:^|[^a-z0-9])(?:p[01]|critical|urgent|security|duplicate|invalid)(?:$|[^a-z0-9])/i.test(label))
}

/** Keep first-round profile comparisons in the bounded, internal shadow ledger. Never publish scores or mutate the actual decision. */
export function recordProfileShadow(
  policy: PolicyEngineBridge, forge: Forge, item: ForgeItem, pull: boolean,
  comparison: { plugin: 'trust-gate' | 'maintainer-triage'; agrees: boolean; evaluationSha256?: string },
): void {
  try {
    const snapshot = policy.getCompiled(forge.repository).snapshot
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([item.user.login, item.title, item.body, item.head?.sha])).digest('hex')
    policy.stateStore.appendShadow({
      id: randomUUID(), repoKey: forge.repository,
      actionId: [forge.source, forge.repository, pull ? 'pr' : 'issue', item.number, comparison.plugin, fingerprint].join(':'),
      kind: comparison.plugin === 'trust-gate' ? 'set_labels' : 'assign_reviewer',
      recordedAt: new Date().toISOString(),
      trace: {
        gate: 'G2_ORCHESTRATE', snapshotId: snapshot.snapshotId,
        evaluatedDomainHash: snapshot.domains.orchestration, baselineCommitSha: snapshot.baselineCommitSha,
        effectiveMode: 'shadow', ruleOrScenarioId: comparison.plugin, circuitTripped: false,
        reasonCode: comparison.agrees ? 'PROFILE_SHADOW_AGREE' : 'PROFILE_SHADOW_DISAGREE',
        ...(comparison.evaluationSha256 && /^[a-f0-9]{64}$/i.test(comparison.evaluationSha256) ? { diagnostics: [comparison.evaluationSha256] } : {}),
      },
    })
  } catch { /* A failed shadow comparison must never change the built-in decision. */ }
}

/** Shared merge path for workflow mentions, delegated merges and approval of delayed Gate 3 drafts. */
export async function mergeWithGovernance(
  forge: Forge, policy: PolicyEngineBridge | undefined, number: number, actor: string,
  expectedHeadSha?: string, requireCiWithoutPolicy = false, linkedIssueNumbers?: readonly number[],
): Promise<ForgeMerge & { linkedIssueNotices?: readonly { issueNumber: number; summary: string }[] }> {
  const compiled = policy?.getCompiled(forge.repository)
  const requireCi = compiled?.business.workflow.requireCiForMerge ?? requireCiWithoutPolicy
  if (requireCi) {
    const ci = await forge.checkStatus?.(number).catch(() => undefined)
    if (ci?.state !== 'success') {
      const status = ci?.state === 'failure' ? 'CI 检查未通过' : ci?.state === 'pending' ? 'CI 检查仍在运行中' : '尚未取得有效的 CI 通过结果'
      return { merged: false, message: `${status}${ci?.detail ? `（${ci.detail}）` : ''}，暂不合入。请在检查通过后重试。` }
    }
  }
  if (!policy || !compiled) return forge.merge(number, expectedHeadSha)
  if (!expectedHeadSha?.trim()) return { merged: false, message: '缺少已审核的提交版本，请重新发起合入。' }
  const current = await forge.load(number, true)
  if (current.state !== 'open' || current.draft || current.mergeable === false || current.head?.sha !== expectedHeadSha) {
    return { merged: false, message: 'PR 状态或提交版本已经变化，请重新检查后再发起合入。' }
  }
  const refusal = policy.checkMergeReadiness(forge, number, current)
  if (refusal) return { merged: false, message: refusal }
  const flags = policy.getFeatureFlags()
  if ((flags.strictWriteLeaseGuard || flags.npuShaHardwareReceiptGate) && (!current.baseRef?.trim() || !current.baseSha?.trim())) {
    return { merged: false, message: '未能确认 PR 的目标分支及基线提交，暂不合入。' }
  }
  const branch = current.baseRef || compiled.snapshot.targetBranch
  let npuVerification: 'passed' | 'not_required' | 'unchecked' = 'unchecked'
  if (flags.npuShaHardwareReceiptGate) {
    const paths = await forge.changedPaths(number).catch(() => [] as string[])
    const required = new Map<string, Set<string>>()
    for (const rule of matchingVerificationRules(compiled, branch, paths)) {
      for (const label of rule.requiredHardwareLabels) {
        const jobs = required.get(label) ?? new Set<string>()
        for (const job of rule.requiredCiJobs) jobs.add(job)
        required.set(label, jobs)
      }
    }
    const check = policy.slotAdapters.verifyNpuShaHardwareReceipt({
      repoKey: forge.repository, source: forge.source, prNumber: number, headSha: expectedHeadSha,
      requiredHardwareLabels: [...required.keys()], requiredJobsByHardware: required,
    })
    if (!check.enabled || !check.passed) {
      return { merged: false, message: `PR 合入验收缺少匹配当前提交 ${expectedHeadSha} 的 NPU 真机测试回执或必测用例通过记录，暂不合入。` }
    }
    npuVerification = required.size ? 'passed' : 'not_required'
  }
  // Distinct attempts even for the same PR must not hold simultaneous leases on one target ref.
  const lease = policy.acquireWriteLease({
    ticketId: `community:${forge.source}:pr:${number}:${randomUUID()}`,
    targetRef: `refs/heads/${branch}`, expectedParentSha: current.baseSha || compiled.snapshot.baselineCommitSha,
    holderActor: actor, repoKey: forge.repository, isExternalContributorFork: false, ttlMs: 5 * 60_000,
  })
  let result: ForgeMerge
  try {
    result = await forge.merge(number, expectedHeadSha)
  } finally {
    policy.revokeWriteLease(lease.leaseId)
  }
  if (result.merged === true && !result.unreadable && policy.getFeatureFlags().deliveryClosureAssetFeedback) {
    try {
      const feedback = policy.slotAdapters.runDeliveryClosureFeedback({
        source: forge.source, repoKey: forge.repository, prNumber: number,
        outcome: 'merged', headSha: expectedHeadSha, mergedSha: result.sha, authorLogin: current.user.login,
        reviewerLogins: current.user.login === actor ? [] : [actor], operatorLogin: actor,
        // Merge authorization alone is not consent to promote any criterion.
        confirmedByMaintainer: false, linkedIssueNumbers, npuVerification,
      })
      if (feedback.enabled) return { ...result, linkedIssueNotices: feedback.linkedIssueNotices }
    } catch { /* A local feedback failure cannot turn a completed host merge into a failed one. */ }
  }
  return result
}

export interface GatedAdapterDisabledResult {
  readonly enabled: false
  readonly skipped: true
  readonly flag: GovernanceFeatureFlagKey
  readonly reason: string
}

export interface ThirdPartyPluginManifest {
  readonly pluginId: string
  readonly version: string
  readonly slotId: WorkflowPluginSlotId
  readonly requiresWriteToken: false
  readonly readsFrom: readonly SharedAssetSubStoreId[]
  readonly writesTo: readonly { readonly subStoreId: SharedAssetSubStoreId; readonly writeMode: SlotAssetWriteMode }[]
}

export type ThirdPartySlotExecutor<TInput = unknown, TOutput = unknown> = (
  input: TInput,
  context: {
    readonly slotId: WorkflowPluginSlotId
    readonly repoKey: string
    readonly pluginId: string
    readonly version: string
  },
) => Promise<TOutput> | TOutput

export interface SlotExecutionResult<TOutput> {
  readonly executorKind: 'third_party' | 'builtin_default'
  readonly pluginId: string
  readonly fallbackTriggered: boolean
  readonly fallbackReason?: string
  readonly durationMs: number
  readonly output: TOutput
}

export interface SandboxReproExecutionInput {
  readonly repoKey: string
  readonly issueNumber: number
  readonly pluginId?: string
  readonly runner?: () => Promise<{
    readonly reproduced: boolean
    readonly summary: string
    readonly isGoodFirstIssue?: boolean
    readonly claimWindowHours?: number
    readonly envSnapshot?: Readonly<Record<string, unknown>>
  }>
}

export type SandboxReproExecutionResult =
  | GatedAdapterDisabledResult
  | {
      readonly enabled: true
      readonly skipped: false
      readonly reproduced: boolean
      readonly evidence: PersistedVerificationEvidenceRecord
      readonly goodFirstIssueClaimWindow?: { readonly eligible: boolean; readonly claimWindowHours: number }
    }

export type AssistedFixAutoClaimResult =
  | GatedAdapterDisabledResult
  | {
      readonly enabled: true
      readonly skipped: false
      readonly eligibleForAutoFix: boolean
      readonly elapsedHours: number
      readonly reason: string
    }

export type ExternalCiNpuPlanResult =
  | GatedAdapterDisabledResult
  | {
      readonly enabled: true
      readonly skipped: false
      readonly queuePriority: 'high' | 'standard' | 'low'
      readonly highRiskProtected: boolean
      readonly isDocOnlyExempt: boolean
      readonly requiredCiJobs: readonly string[]
      readonly requiredHardwareLabels: readonly string[]
      readonly allowBoundedFlakyRerun: boolean
      readonly maxFlakyReruns: number
      readonly evidence?: PersistedVerificationEvidenceRecord
    }

export type NpuShaHardwareReceiptCheckResult =
  | GatedAdapterDisabledResult
  | {
      readonly enabled: true
      readonly skipped: false
      readonly passed: boolean
      readonly headSha: string
      readonly requiredHardwareLabels: readonly string[]
      readonly matchedHardwareLabels: readonly string[]
      readonly missingHardwareLabels: readonly string[]
      readonly matchedEvidenceIds: readonly string[]
    }

export type DeliveryClosureFeedbackResult =
  | GatedAdapterDisabledResult
  | {
      readonly enabled: true
      readonly skipped: false
      readonly committedCriteria: readonly PersistedCriterionCandidateRecord[]
      readonly profileFeedbackDelta: {
        readonly authorLogin: string
        readonly reviewerLogins: readonly string[]
        readonly outcome: 'merged' | 'closed_rejected'
      }
      readonly linkedIssueNotices: readonly { readonly issueNumber: number; readonly summary: string }[]
    }

/**
 * Feature-flagged facade with 7 adapter methods for external workflow execution,
 * third-party slot loading and retroactive re-check planning.
 */
export class GovernanceSlotAdapters {
  private flags: GovernanceFeatureFlags
  private readonly thirdPartySlots = new Map<string, Map<string, ThirdPartyPluginManifest>>()
  private readonly thirdPartyExecutors = new Map<string, ThirdPartySlotExecutor>()

  constructor(
    private readonly stateStore: SqlitePolicyStateStore,
    flagOverrides?: Partial<GovernanceFeatureFlags>,
  ) {
    this.flags = resolveGovernanceFeatureFlags(flagOverrides)
  }

  getFeatureFlags(): GovernanceFeatureFlags {
    return this.flags
  }

  updateFeatureFlags(patch: Partial<GovernanceFeatureFlags>): GovernanceFeatureFlags {
    this.flags = resolveGovernanceFeatureFlags({ ...this.flags, ...patch })
    if (!this.flags.thirdPartySlotManifestLoader) {
      this.thirdPartySlots.clear()
      this.thirdPartyExecutors.clear()
    }
    return this.flags
  }

  private disabled(flag: GovernanceFeatureFlagKey, label: string): GatedAdapterDisabledResult {
    return Object.freeze({
      enabled: false,
      skipped: true,
      flag,
      reason: `特性开关 ${flag} 默认关闭（${label} 依赖外部环境/平台配合，未开启不影响主流程）`,
    })
  }

  /**
   * 1. `issue.sandbox-repro`: zero-credential container sandbox reproduction + append-only evidence record.
   */
  async runSandboxReproduction(input: SandboxReproExecutionInput): Promise<SandboxReproExecutionResult> {
    if (!this.flags.sandboxReproExecution) {
      return this.disabled('sandboxReproExecution', 'Issue 沙箱动态复现')
    }
    if (!input.runner) return { enabled: false, skipped: true, flag: 'sandboxReproExecution', reason: '未配置隔离沙箱 Runner，跳过复现。' }
    const outcome = await input.runner()
    const evidence = this.stateStore.appendVerificationEvidence({
      repoKey: input.repoKey,
      subStoreId: 'evidence.sandbox_reproduction',
      slotId: 'issue.sandbox-repro',
      targetKind: 'issue',
      targetNumber: input.issueNumber,
      pluginId: input.pluginId ?? 'sandbox-repro-adapter',
      summary: outcome.summary,
      payload: {
        reproduced: outcome.reproduced,
        ...(outcome.envSnapshot ? { envSnapshot: outcome.envSnapshot } : {}),
      },
    })
    return {
      enabled: true,
      skipped: false,
      reproduced: outcome.reproduced,
      evidence,
      ...(outcome.isGoodFirstIssue ? {
        goodFirstIssueClaimWindow: {
          eligible: true,
          claimWindowHours: outcome.claimWindowHours ?? 48,
        },
      } : {}),
    }
  }

  /**
   * 2. `issue.assisted-fix`: checks whether an unclaimed `good first issue` exceeded its claim window.
   */
  evaluateAssistedFixAutoClaim(input: {
    readonly isGoodFirstIssue: boolean
    readonly hasHumanAssignee: boolean
    readonly openedAtIso: string
    readonly claimWindowHours?: number
    readonly nowIso?: string
  }): AssistedFixAutoClaimResult {
    if (!this.flags.assistedFixAutoClaim) {
      return this.disabled('assistedFixAutoClaim', 'Issue 认领窗超时自动辅助修复')
    }
    const windowHours = Math.max(1, input.claimWindowHours ?? 48)
    const openedMs = Date.parse(input.openedAtIso)
    const nowMs = Date.parse(input.nowIso ?? new Date().toISOString())
    const elapsedHours = Number.isFinite(openedMs) && Number.isFinite(nowMs)
      ? Math.max(0, (nowMs - openedMs) / 3_600_000)
      : 0
    if (!input.isGoodFirstIssue) {
      return { enabled: true, skipped: false, eligibleForAutoFix: false, elapsedHours, reason: '非 good first issue，不自动抢领' }
    }
    if (input.hasHumanAssignee) {
      return { enabled: true, skipped: false, eligibleForAutoFix: false, elapsedHours, reason: '已有社区贡献者认领，尊重人工认领窗' }
    }
    const eligible = elapsedHours >= windowHours
    return {
      enabled: true,
      skipped: false,
      eligibleForAutoFix: eligible,
      elapsedHours,
      reason: eligible
        ? `超过 ${windowHours}h 认领窗无人认领，允许进入受控沙箱生成候选修复 PR`
        : `仍在 ${windowHours}h 社区认领窗内（已过 ${elapsedHours.toFixed(1)}h）`,
    }
  }

  /**
   * 3. `pr.eval-dispatch` & `pr.ci-orchestrator`: dynamic CI/NPU job trimming, priority tier & bounded flaky rerun.
   * High contributor trust NEVER exempts high-risk verification rules (`L-Sys` / `L-Org` invariant).
   */
  planExternalCiNpuOrchestration(input: {
    readonly repoKey: string
    readonly prNumber: number
    readonly headSha?: string
    readonly targetBranch: string
    readonly changedPaths: readonly string[]
    readonly compiled: CompiledPolicy
    readonly contributorTrustTier?: 'high' | 'standard' | 'low' | 'restricted'
    readonly flakyRerunCount?: number
    readonly failureCategory?: 'flaky_infra' | 'code_failure' | 'eng_infra_fault'
    readonly maxFlakyReruns?: number
  }): ExternalCiNpuPlanResult {
    if (!this.flags.externalCiNpuOrchestrator) {
      return this.disabled('externalCiNpuOrchestrator', '外部 CI/NPU 队列调度与动态裁剪')
    }
    const paths = input.changedPaths
    const rules = matchingVerificationRules(input.compiled, input.targetBranch, paths)
    const jobs = new Set(rules.flatMap(rule => rule.requiredCiJobs))
    const hw = new Set(rules.flatMap(rule => rule.requiredHardwareLabels))
    const highRiskProtected = hw.size > 0
    const isDocOnlyExempt = paths.length > 0
      && input.compiled.business.workflow.requireCiForMerge !== true
      && !jobs.size && !hw.size
      && paths.every(p => matchesAnyGlob(input.compiled.verification.docOnlyExemptGlobs, p))

    const queuePriority: 'high' | 'standard' | 'low' = highRiskProtected
      ? 'high'
      : input.contributorTrustTier === 'high'
        ? 'high'
        : input.contributorTrustTier === 'low' || input.contributorTrustTier === 'restricted'
          ? 'low'
          : 'standard'

    const maxFlakyReruns = Math.max(0, Math.min(2, Math.floor(input.maxFlakyReruns ?? 2)))
    const usedReruns = Math.max(0, input.flakyRerunCount ?? 0)
    const allowBoundedFlakyRerun = input.failureCategory === 'flaky_infra' && usedReruns < maxFlakyReruns

    const evidence = this.stateStore.appendVerificationEvidence({
      repoKey: input.repoKey,
      subStoreId: 'evidence.ci_build_log',
      slotId: 'pr.ci-orchestrator',
      targetKind: 'pr',
      targetNumber: input.prNumber,
      ...(input.headSha ? { commitSha: input.headSha } : {}),
      pluginId: 'ci-orchestrator-adapter',
      summary: isDocOnlyExempt
        ? '纯文档改动命中 NPU/CI 豁免策略'
        : `CI/NPU 编排计划：priority=${queuePriority}，jobs=${jobs.size}，hw=${[...hw].join(',') || 'none'}`,
      payload: {
        queuePriority,
        highRiskProtected,
        isDocOnlyExempt,
        requiredCiJobs: [...jobs],
        requiredHardwareLabels: [...hw],
        allowBoundedFlakyRerun,
      },
    })

    return {
      enabled: true,
      skipped: false,
      queuePriority,
      highRiskProtected,
      isDocOnlyExempt,
      requiredCiJobs: [...jobs],
      requiredHardwareLabels: [...hw],
      allowBoundedFlakyRerun,
      maxFlakyReruns,
      evidence,
    }
  }

  /**
   * 4. `pr.merge-acceptance`: verifies Commit-SHA-bound physical NPU hardware receipts before merge.
   */
  verifyNpuShaHardwareReceipt(input: {
    readonly repoKey: string
    readonly prNumber: number
    readonly headSha: string
    readonly requiredHardwareLabels: readonly string[]
    readonly source?: Forge['source']
    readonly requiredJobsByHardware?: ReadonlyMap<string, ReadonlySet<string>>
  }): NpuShaHardwareReceiptCheckResult {
    if (!this.flags.npuShaHardwareReceiptGate) {
      return this.disabled('npuShaHardwareReceiptGate', 'PR 合入 Commit SHA 绑定 NPU 真机回执门禁')
    }
    const required = [...new Set(input.requiredHardwareLabels.map(s => s.trim()).filter(Boolean))]
    if (required.length === 0) {
      return {
        enabled: true,
        skipped: false,
        passed: true,
        headSha: input.headSha,
        requiredHardwareLabels: [],
        matchedHardwareLabels: [],
        missingHardwareLabels: [],
        matchedEvidenceIds: [],
      }
    }
    const receipts = input.headSha.trim() ? this.stateStore.listVerificationEvidence({
      repoKey: input.repoKey,
      subStoreId: 'evidence.npu_hardware_receipt',
      targetKind: 'pr',
      targetNumber: input.prNumber,
      commitSha: input.headSha,
      limit: 50,
    }) : []
    const matchedLabels = new Set<string>()
    const matchedIds = new Set<string>()
    for (const label of required) {
      // Evidence is newest-first. A later failed or incomplete run invalidates a previous green receipt.
      const receipt = receipts.find(r => {
        if (input.source && r.payload.source !== input.source) return false
        if (!r.commitSha || r.commitSha !== input.headSha || r.slotId !== 'pr.ci-orchestrator') return false
        const labels = Array.isArray(r.payload.hardwareLabels) ? r.payload.hardwareLabels : [r.payload.hardwareLabel]
        return labels.some(value => typeof value === 'string' && value.trim().toLowerCase() === label.toLowerCase())
      })
      if (receipt?.payload.passed !== true) continue
      const requiredJobs = input.requiredJobsByHardware?.get(label)
      const passedJobs = Array.isArray(receipt.payload.passedJobs) ? receipt.payload.passedJobs : []
      if (requiredJobs && [...requiredJobs].some(job => !passedJobs.includes(job))) continue
      matchedLabels.add(label)
      matchedIds.add(receipt.evidenceId)
    }
    const missing = required.filter(label => !matchedLabels.has(label))
    return {
      enabled: true,
      skipped: false,
      passed: missing.length === 0,
      headSha: input.headSha,
      requiredHardwareLabels: required,
      matchedHardwareLabels: [...matchedLabels],
      missingHardwareLabels: missing,
      matchedEvidenceIds: [...matchedIds],
    }
  }

  /**
   * 5. `pr.delivery-closure`: post-merge/reject asset feedback (confirmed criteria commit + profile delta + linked Issue summary).
   */
  runDeliveryClosureFeedback(input: {
    readonly repoKey: string
    readonly prNumber: number
    readonly outcome: 'merged' | 'closed_rejected'
    readonly authorLogin: string
    readonly reviewerLogins: readonly string[]
    readonly confirmedByMaintainer: boolean
    readonly operatorLogin: string
    readonly source?: Forge['source']
    readonly headSha?: string
    readonly mergedSha?: string
    readonly npuVerification?: 'passed' | 'not_required' | 'unchecked'
    readonly approvedCandidateIds?: readonly string[]
    readonly linkedIssueNumbers?: readonly number[]
  }): DeliveryClosureFeedbackResult {
    if (!this.flags.deliveryClosureAssetFeedback) {
      return this.disabled('deliveryClosureAssetFeedback', 'PR 终裁资产回灌与关联 Issue 闭环回告')
    }
    const committed: PersistedCriterionCandidateRecord[] = []
    if (input.confirmedByMaintainer && input.approvedCandidateIds?.length) {
      for (const id of input.approvedCandidateIds) {
        const res = this.stateStore.confirmCriterionCandidate({
          candidateId: id,
          repoKey: input.repoKey,
          confirmedBy: input.operatorLogin,
          confirmedByMaintainer: true,
        })
        if (res) committed.push(res)
      }
    }
    const profileFeedbackDelta = {
      authorLogin: input.authorLogin,
      reviewerLogins: [...new Set(input.reviewerLogins)],
      outcome: input.outcome,
    }
    const receiptId = ['delivery', input.source, input.repoKey, input.prNumber, input.headSha, input.outcome].join(':')
    this.stateStore.saveAuditReceipt(input.repoKey, {
      kind: 'delivery_profile_feedback', receiptId, source: input.source,
      repository: input.repoKey, prNumber: input.prNumber, headSha: input.headSha, mergedSha: input.mergedSha,
      npuVerification: input.npuVerification, profileFeedbackDelta,
    })
    const pr = `PR ${input.source === 'gitcode' ? '!' : '#'}${input.prNumber}`
    const verification = input.npuVerification === 'passed' ? '受审提交的 NPU 真机必测回执已核验通过。'
      : input.npuVerification === 'not_required' ? '本次改动未命中 NPU 必测规则。' : '未核验 NPU 真机回执。'
    const linkedIssueNotices = (input.linkedIssueNumbers ?? [])
      .filter(n => Number.isInteger(n) && n > 0)
      .map(issueNumber => ({
        issueNumber,
        summary: input.outcome === 'merged'
          ? `关联 ${pr} 已合入目标分支。${input.mergedSha ? `合入提交：\`${input.mergedSha}\`。` : ''}${input.headSha ? `受审提交：\`${input.headSha}\`。` : ''}${verification}详细验证结果请查看该 PR 的检查记录。`
          : `关联 ${pr} 已关闭未合入，请评估是否需要重新认领或提交新修复。`,
      }))
    return {
      enabled: true,
      skipped: false,
      committedCriteria: committed,
      profileFeedbackDelta,
      linkedIssueNotices,
    }
  }

  /**
   * 6. Open Ecosystem Slot third-party `PluginManifest` validator & registry.
   * Enforces `openEcosystemSlot === true`, `requiresWriteToken === false`, and `assertSlotAssetWriteSafety`.
   */
  registerThirdPartyPluginManifest(manifest: ThirdPartyPluginManifest, repoKey = ''):
    | GatedAdapterDisabledResult
    | { readonly enabled: true; readonly skipped: false; readonly registeredKey: string } {
    if (!this.flags.thirdPartySlotManifestLoader) {
      return this.disabled('thirdPartySlotManifestLoader', '第三方开放生态插件 Manifest 动态接入')
    }
    if (manifest.requiresWriteToken !== false) {
      throw new Error(`L-Sys violation: third-party plugin "${manifest.pluginId}" must declare requiresWriteToken=false`)
    }
    const slot = WORKFLOW_PLUGIN_SLOT_REGISTRY[manifest.slotId]
    if (!slot) {
      throw new Error(`Unknown workflow plugin slot: ${manifest.slotId}`)
    }
    if (!slot.replaceableSlot || !slot.openEcosystemSlot) {
      throw new Error(`Slot "${manifest.slotId}" is locked as an L-Org project floor precheck Skill and does not allow third-party plugin replacement`)
    }
    assertSlotPluginAssets(manifest.slotId, manifest.readsFrom, manifest.writesTo)
    const registeredKey = `${manifest.slotId}:${manifest.pluginId}@${manifest.version}`
    const key = repoKey.trim().toLowerCase()
    const slots = this.thirdPartySlots.get(key) ?? new Map<string, ThirdPartyPluginManifest>()
    slots.set(manifest.slotId, Object.freeze({
      ...manifest,
      readsFrom: Object.freeze([...manifest.readsFrom]),
      writesTo: Object.freeze(manifest.writesTo.map(w => Object.freeze({ ...w }))),
    }))
    this.thirdPartySlots.set(key, slots)
    return { enabled: true, skipped: false, registeredKey }
  }

  clearRepoPlugins(repoKey: string): void {
    const key = repoKey.trim().toLowerCase()
    this.thirdPartySlots.delete(key)
    for (const execKey of [...this.thirdPartyExecutors.keys()]) {
      if (execKey.startsWith(`${key}::`)) this.thirdPartyExecutors.delete(execKey)
    }
  }

  listRegisteredThirdPartyPlugins(repos?: readonly string[]): readonly ThirdPartyPluginManifest[] {
    const keys = repos?.map(repo => repo.trim().toLowerCase()) ?? [...this.thirdPartySlots.keys()]
    return Object.freeze(keys.flatMap(key => [...(this.thirdPartySlots.get(key)?.values() ?? [])]))
  }

  /**
   * Registers an executable runtime handler for an already validated third-party plugin manifest.
   * Refuses unregistered manifests so L-Sys `requiresWriteToken=false` and asset safety checks can never be bypassed.
   */
  registerThirdPartySlotExecutor<TInput = unknown, TOutput = unknown>(input: {
    readonly repoKey?: string
    readonly slotId: WorkflowPluginSlotId
    readonly pluginId: string
    readonly executor: ThirdPartySlotExecutor<TInput, TOutput>
  }): GatedAdapterDisabledResult | { readonly enabled: true; readonly skipped: false; readonly executorKey: string } {
    if (!this.flags.thirdPartySlotManifestLoader) {
      return this.disabled('thirdPartySlotManifestLoader', '第三方开放生态插件执行器动态绑定')
    }
    const key = (input.repoKey ?? '').trim().toLowerCase()
    const manifest = this.thirdPartySlots.get(key)?.get(input.slotId)
    if (!manifest || manifest.pluginId !== input.pluginId) {
      throw new Error(`Third-party executor requires a pre-validated manifest for slot "${input.slotId}" and plugin "${input.pluginId}"`)
    }
    const executorKey = `${key}::${input.slotId}`
    this.thirdPartyExecutors.set(executorKey, input.executor as ThirdPartySlotExecutor)
    return { enabled: true, skipped: false, executorKey }
  }

  /**
   * Executes a workflow slot via its registered third-party executor with bounded timeout and fault isolation,
   * automatically falling back to the built-in default plugin if disabled, unregistered, timed out, or throwing.
   */
  async executeSlotWithFallback<TInput, TOutput>(input: {
    readonly slotId: WorkflowPluginSlotId
    readonly repoKey: string
    readonly payload: TInput
    readonly timeoutMs?: number
    readonly builtinPluginId?: string
    readonly fallback: () => Promise<TOutput> | TOutput
  }): Promise<SlotExecutionResult<TOutput>> {
    const started = Date.now()
    const builtinId = input.builtinPluginId ?? `builtin:${input.slotId}`
    const repoNorm = input.repoKey.trim().toLowerCase()
    const manifest = this.flags.thirdPartySlotManifestLoader
      ? (this.thirdPartySlots.get(repoNorm)?.get(input.slotId) ?? this.thirdPartySlots.get('')?.get(input.slotId))
      : undefined
    const executor = manifest
      ? (this.thirdPartyExecutors.get(`${repoNorm}::${input.slotId}`) ?? this.thirdPartyExecutors.get(`::${input.slotId}`))
      : undefined

    if (!manifest || !executor) {
      const output = await input.fallback()
      return {
        executorKind: 'builtin_default',
        pluginId: builtinId,
        fallbackTriggered: false,
        durationMs: Math.max(0, Date.now() - started),
        output,
      }
    }

    const timeoutMs = Math.max(20, Math.min(30_000, input.timeoutMs ?? 5000))
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        Promise.resolve(executor(input.payload, {
          slotId: input.slotId,
          repoKey: input.repoKey,
          pluginId: manifest.pluginId,
          version: manifest.version,
        })),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Third-party slot plugin "${manifest.pluginId}" timed out after ${timeoutMs}ms`)), timeoutMs)
        }),
      ])
      if (result === undefined) {
        throw new Error(`Third-party slot plugin "${manifest.pluginId}" returned undefined`)
      }
      return {
        executorKind: 'third_party',
        pluginId: manifest.pluginId,
        fallbackTriggered: false,
        durationMs: Math.max(0, Date.now() - started),
        output: result as TOutput,
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      try {
        this.stateStore.saveAuditReceipt(input.repoKey, {
          kind: 'third_party_slot_fallback',
          receiptId: `3p-fallback:${repoNorm}:${input.slotId}:${manifest.pluginId}:${Date.now()}`,
          slotId: input.slotId,
          pluginId: manifest.pluginId,
          version: manifest.version,
          reason,
        })
      } catch { /* best-effort fallback audit */ }
      const output = await input.fallback()
      return {
        executorKind: 'builtin_default',
        pluginId: builtinId,
        fallbackTriggered: true,
        fallbackReason: reason,
        durationMs: Math.max(0, Date.now() - started),
        output,
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * 7. Reverse Re-check Path B: matches open in-flight items against `retroactive=true` `PolicyScopeDiff` entries.
   * Disabled by default (`retroactiveSpecRecheckDispatch=false`) to prevent in-flight re-run storms until enabled.
   */
  planRetroactiveSpecRecheck(input: {
    readonly diffs: readonly PolicyScopeDiff[]
    readonly inFlightTargets: readonly {
      readonly source?: 'github' | 'gitcode'
      readonly targetKind: 'issue' | 'pr'
      readonly targetNumber: number
      readonly targetBranch?: string
      readonly changedPaths?: readonly string[]
      readonly stage?: string
    }[]
  }):
    | GatedAdapterDisabledResult
    | {
        readonly enabled: true
        readonly skipped: false
        readonly retroactiveDiffCount: number
        readonly matchedTargets: readonly {
          readonly source?: 'github' | 'gitcode'
          readonly targetKind: 'issue' | 'pr'
          readonly targetNumber: number
          readonly matchedRuleIds: readonly string[]
        }[]
      } {
    if (!this.flags.retroactiveSpecRecheckDispatch) {
      return this.disabled('retroactiveSpecRecheckDispatch', '反向重核路径 B 在途工单自动触发重检')
    }
    const retroDiffs = input.diffs.filter(d => d.retroactive)
    const matchedTargets: Array<{ readonly source?: 'github' | 'gitcode'; readonly targetKind: 'issue' | 'pr'; readonly targetNumber: number; readonly matchedRuleIds: readonly string[] }> = []
    for (const target of input.inFlightTargets) {
      const ruleIds: string[] = []
      for (const diff of retroDiffs) {
        const branchOk = !target.targetBranch
          || diff.scope.targetBranches.length === 0
          || matchesTargetBranch(diff.scope.targetBranches, target.targetBranch)
        if (!branchOk) continue
        const pathOk = !diff.scope.pathGlobs.length
          || !target.changedPaths?.length
          || target.changedPaths.some(p => matchesAnyGlob(diff.scope.pathGlobs, p))
        if (!pathOk) continue
        if (diff.scope.affectedStages.length && !diff.scope.affectedStages.some(stage =>
          stage.startsWith(target.targetKind === 'issue' ? 'I' : 'P'))) continue
        const stageOk = !target.stage
          || diff.scope.affectedStages.length === 0
          || (diff.scope.affectedStages as readonly string[]).includes(target.stage)
        if (!stageOk) continue
        ruleIds.push(diff.ruleId)
      }
      if (ruleIds.length > 0) {
        matchedTargets.push({
          ...(target.source ? { source: target.source } : {}),
          targetKind: target.targetKind,
          targetNumber: target.targetNumber,
          matchedRuleIds: [...new Set(ruleIds)],
        })
      }
    }
    return {
      enabled: true,
      skipped: false,
      retroactiveDiffCount: retroDiffs.length,
      matchedTargets,
    }
  }
}
