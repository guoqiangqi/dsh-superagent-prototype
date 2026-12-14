/**
 * Feature-flagged implementations of external/environment-dependent capabilities
 * defined in `docs/architecture.md` (1+10 Workflow Plugin Slots & Three-Stores-One-Profile).
 *
 * Every adapter checks its dedicated flag in `GovernanceFeatureFlags` FIRST.
 * Because all flags default to `false`, calling any adapter in default production mode
 * returns `{ enabled: false, skipped: true }` in O(1) without impacting the active main workflow.
 */
import {
  WORKFLOW_PLUGIN_SLOT_REGISTRY,
  assertSlotAssetWriteSafety,
  matchesAnyGlob,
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
  private readonly thirdPartySlots = new Map<string, ThirdPartyPluginManifest>()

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
    const outcome = input.runner
      ? await input.runner()
      : { reproduced: false, summary: '已启用沙箱复现开关，但未注入外部无凭据沙箱 Runner。' }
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
    const isDocOnlyExempt = paths.length > 0
      && input.compiled.business.workflow.requireCiForMerge !== true
      && paths.every(p => matchesAnyGlob(input.compiled.verification.docOnlyExemptGlobs, p))
      && !input.compiled.verification.rules.some(rule =>
        matchesTargetBranch(rule.targetBranches, input.targetBranch)
        && (rule.requiredCiJobs.length > 0 || rule.requiredHardwareLabels.length > 0)
        && (rule.paths.length === 0 || paths.some(p => matchesAnyGlob(rule.paths, p))))

    const jobs = new Set<string>()
    const hw = new Set<string>()
    let highRiskProtected = false
    if (!isDocOnlyExempt) {
      for (const rule of input.compiled.verification.rules) {
        if (!matchesTargetBranch(rule.targetBranches, input.targetBranch)) continue
        const matched = paths.length === 0 || rule.paths.length === 0 || paths.some(p => matchesAnyGlob(rule.paths, p))
        if (matched) {
          for (const j of rule.requiredCiJobs) jobs.add(j)
          for (const h of rule.requiredHardwareLabels) hw.add(h)
          if (rule.requiredHardwareLabels.length > 0) highRiskProtected = true
        }
      }
    }

    const queuePriority: 'high' | 'standard' | 'low' = highRiskProtected
      ? 'high'
      : input.contributorTrustTier === 'high'
        ? 'high'
        : input.contributorTrustTier === 'low' || input.contributorTrustTier === 'restricted'
          ? 'low'
          : 'standard'

    const maxFlakyReruns = Math.max(0, Math.min(3, input.maxFlakyReruns ?? 2))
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
    const receipts = this.stateStore.listVerificationEvidence({
      repoKey: input.repoKey,
      subStoreId: 'evidence.npu_hardware_receipt',
      targetKind: 'pr',
      targetNumber: input.prNumber,
      commitSha: input.headSha,
      limit: 50,
    })
    const matchedLabels = new Set<string>()
    const matchedIds: string[] = []
    for (const r of receipts) {
      if (r.payload.passed !== true) continue
      const labels = Array.isArray(r.payload.hardwareLabels)
        ? r.payload.hardwareLabels.map(x => String(x).trim()).filter(Boolean)
        : (typeof r.payload.hardwareLabel === 'string' ? [r.payload.hardwareLabel.trim()] : [])
      let hit = false
      for (const lbl of labels) {
        if (required.some(req => req.toLowerCase() === lbl.toLowerCase())) {
          matchedLabels.add(lbl)
          hit = true
        }
      }
      if (hit) matchedIds.push(r.evidenceId)
    }
    const missing = required.filter(req => ![...matchedLabels].some(m => m.toLowerCase() === req.toLowerCase()))
    return {
      enabled: true,
      skipped: false,
      passed: missing.length === 0,
      headSha: input.headSha,
      requiredHardwareLabels: required,
      matchedHardwareLabels: [...matchedLabels],
      missingHardwareLabels: missing,
      matchedEvidenceIds: matchedIds,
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
          confirmedBy: input.operatorLogin,
          confirmedByMaintainer: true,
        })
        if (res) committed.push(res)
      }
    }
    const linkedIssueNotices = (input.linkedIssueNumbers ?? [])
      .filter(n => Number.isInteger(n) && n > 0)
      .map(issueNumber => ({
        issueNumber,
        summary: input.outcome === 'merged'
          ? `关联 PR #${input.prNumber} 已完成终审并合入主干，验收闭环已同步更新。`
          : `关联 PR #${input.prNumber} 已关闭未合入，请评估是否需要重新认领或提交新修复。`,
      }))
    return {
      enabled: true,
      skipped: false,
      committedCriteria: committed,
      profileFeedbackDelta: {
        authorLogin: input.authorLogin,
        reviewerLogins: [...new Set(input.reviewerLogins)],
        outcome: input.outcome,
      },
      linkedIssueNotices,
    }
  }

  /**
   * 6. Open Ecosystem Slot third-party `PluginManifest` validator & registry.
   * Enforces `openEcosystemSlot === true`, `requiresWriteToken === false`, and `assertSlotAssetWriteSafety`.
   */
  registerThirdPartyPluginManifest(manifest: ThirdPartyPluginManifest):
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
    for (const w of manifest.writesTo) {
      assertSlotAssetWriteSafety({
        slotId: manifest.slotId,
        subStoreId: w.subStoreId,
        writeMode: w.writeMode,
        confirmedByMaintainer: false,
      })
    }
    const registeredKey = `${manifest.slotId}:${manifest.pluginId}@${manifest.version}`
    this.thirdPartySlots.set(registeredKey, Object.freeze(manifest))
    return { enabled: true, skipped: false, registeredKey }
  }

  listRegisteredThirdPartyPlugins(): readonly ThirdPartyPluginManifest[] {
    return Object.freeze([...this.thirdPartySlots.values()])
  }

  /**
   * 7. Reverse Re-check Path B: matches open in-flight items against `retroactive=true` `PolicyScopeDiff` entries.
   * Disabled by default (`retroactiveSpecRecheckDispatch=false`) to prevent in-flight re-run storms until enabled.
   */
  planRetroactiveSpecRecheck(input: {
    readonly diffs: readonly PolicyScopeDiff[]
    readonly inFlightTargets: readonly {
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
          readonly targetKind: 'issue' | 'pr'
          readonly targetNumber: number
          readonly matchedRuleIds: readonly string[]
        }[]
      } {
    if (!this.flags.retroactiveSpecRecheckDispatch) {
      return this.disabled('retroactiveSpecRecheckDispatch', '反向重核路径 B 在途工单自动触发重检')
    }
    const retroDiffs = input.diffs.filter(d => d.retroactive)
    const matchedTargets: Array<{ readonly targetKind: 'issue' | 'pr'; readonly targetNumber: number; readonly matchedRuleIds: readonly string[] }> = []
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
        const stageOk = !target.stage
          || diff.scope.affectedStages.length === 0
          || (diff.scope.affectedStages as readonly string[]).includes(target.stage)
        if (!stageOk) continue
        ruleIds.push(diff.ruleId)
      }
      if (ruleIds.length > 0) {
        matchedTargets.push({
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
