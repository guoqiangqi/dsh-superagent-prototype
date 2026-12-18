import { issueCheckLabels } from './published-issue-check.ts'
import { isDocumentationIssue } from '../../../policy-engine/src/adapters/dsh-sa/issue-verification.ts'
import { matchIssueTemplate } from './issue-template-match.ts'
import { compareNotifications, compareWorkItems, effectiveItemStage, formatWorkflowStageLabel, parseTimestampMs } from './workflow-presentation.ts'
import { buildPublicItemDecisionView, buildFullItemDecisionView } from './item-decision-view.ts'
import type { IndexedCommunityItem, TargetCollaborationSignals } from '../bridges/sa-runtime-host.ts'
import type { ItemDecisionView, TargetDecisionTrace } from '../types.ts'
/**
 * Role-Adaptive Community MCP Collaboration Core Service (`CommunityMcpGatewayService`).
 *
 * Powers both the standard MCP JSON-RPC tools/resources and the Sidebar Webview HTTP API
 * with a single deterministic, policy-governed business core.
 */
import { createHash, randomUUID } from 'node:crypto'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import {
  compilePolicy,
  DEFAULT_L_ORG_BASELINE,
  diffPolicySnapshots,
  evaluateIngress,
  L_SYS_INVARIANTS,
  matchesAnyGlob,
  resolveVerificationRequirement,
  resolveEffectiveEgressMode,
  resolveOwnersForFile,
  PolicyV2Schema,
  RepoPolicySchema,
  SCENARIO_IDS,
  type CompiledPolicy,
  type DraftHeldEntry,
  type EgressReviewDecision,
  type GoalMandateDraft,
  type LOrgBaseline,
  type PolicyTraceMeta,
  type ScenarioId,
  type SigRosterBundle,
} from '../../../policy-engine/src/index.ts'
import { GatewayAuthError, GitcodeIdentityResolver } from '../auth/gitcode-identity.ts'
import {
  detectSubmissionCollisions,
  formatCommunityTargetRef,
  parseCommunityTargetRef,
  type McpGatewayHost,
} from '../bridges/sa-runtime-host.ts'
import type {
  ContributorAppealRecord,
  ContributorWorkItemStatus,
  IssueCheckResult,
  DraftDecisionOverrideInput,
  MaintainerInboxCard,
  MaintainerInboxView,
  OutboundGovernanceReceipt,
  PolicyHierarchyInspectionView,
  PrecheckFinding,
  PrecheckSubmissionInput,
  PrecheckSubmissionResult,
  PublicRepoPrecheckContract,
  ResolvedCommunityIdentity,
  RoleNotificationActionIntent,
  RoleNotificationFeed,
  RoleNotificationItem,
  StructuredDraftReview,
  ValidateRepoPolicyDraftResult,
} from '../types.ts'
import {
  detectPublicDesensitizationViolation,
  isValidGovernanceMarkerId,
  redactDiagnosticText,
  redactThreadText,
  renderConfirmedPublicComment,
  scanTextForSecrets,
} from './desensitize.ts'

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\.|$)/i,
  /\.(?:pem|key|p12|pfx)$/i,
  /(?:^|\/)id_(?:rsa|ed25519)$/i,
]

export const ALLOWED_CARD_DECISION_ACTIONS = [
  'confirm_dedup_decision',
  'close_current_duplicate_decision',
  'keep_independent_decision',
  'confirm_pr_selection',
  'assign_with_co_reviewer',
  'batch_quarantine_confirm',
  'grant_guard_override',
] as const

export type CardDecisionAction = (typeof ALLOWED_CARD_DECISION_ACTIONS)[number]
const ALLOWED_CARD_DECISION_SET: ReadonlySet<string> = new Set<string>(ALLOWED_CARD_DECISION_ACTIONS)

function matchesLogin(a: string, b: string, strictCase: boolean): boolean {
  return strictCase
    ? a.trim() === b.trim()
    : a.trim().toLowerCase() === b.trim().toLowerCase()
}

const shortFingerprint = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12)
function activityCommentKey(comment: { commentKey?: string; actor: string; at: string; excerpt: string }): string {
  return comment.commentKey ?? shortFingerprint([comment.actor, comment.at, comment.excerpt])
}
// Persisted drafts are identified by their durable row, even in hosts that
// still keep a process-local actionId on the queue entry.
function draftActionId(entry: DraftHeldEntry): string {
  return typeof entry.payload.__draftId === 'string' && entry.payload.__draftId ? entry.payload.__draftId : entry.actionId
}

function projectedDraft(entry: DraftHeldEntry): DraftHeldEntry {
  const actionId = draftActionId(entry)
  return actionId === entry.actionId ? entry : { ...entry, actionId }
}

// Shared by service instances in this process; SA's executor also claims its persisted draft.
const inFlightDraftActions = new Map<string, { operator: string; startedAt: string }>()

export class GatewayDomainError extends Error {
  readonly statusCode: 400 | 403 | 404 | 409 | 415
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(statusCode: 400 | 403 | 404 | 409 | 415, code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'GatewayDomainError'
    this.statusCode = statusCode
    this.code = code
    this.details = details
  }
}

export class CommunityMcpGatewayService {
  private readonly host: McpGatewayHost
  private readonly auth: GitcodeIdentityResolver
  private readonly startedAtMs = Date.now()
  private readonly conflictStates = new Map<number, { active: boolean; epoch: number }>()
  private readonly contributorNoticeHistory = new Map<string, Map<string, RoleNotificationItem>>()
  private quotaState = { active: false, epoch: 0 }

  constructor(params: {
    readonly host: McpGatewayHost
    readonly auth: GitcodeIdentityResolver
  }) {
    this.host = params.host
    this.auth = params.auth
  }

  listDemoPersonas() {
    return this.auth.listDemoPersonas()
  }

  /** Non-sensitive operational health & runtime observability snapshot for `/gateway/api/health`. */
  getHealthSnapshot(): {
    readonly repository: string
    readonly platform: 'gitcode' | 'github' | 'atomgit'
    readonly targetBranch: string
    readonly demoPersonasEnabled: boolean
    readonly policySnapshotId: string
    readonly pendingDrafts: number
    readonly confirmedDecisions: number
    readonly openIssues: number
    readonly openPulls: number
    readonly uptimeSec: number
  } {
    const compiled = this.host.hub.currentPolicy()
    const indexed = this.host.listIndexedItems()
    return {
      repository: this.host.repository,
      platform: this.host.platform,
      targetBranch: this.host.targetBranch,
      demoPersonasEnabled: this.auth.listDemoPersonas().length > 0,
      policySnapshotId: compiled.snapshot.snapshotId,
      pendingDrafts: this.host.gatedForge.draftQueue.length,
      confirmedDecisions: this.host.listConfirmedDecisions().length,
      openIssues: indexed.filter(i => i.state === 'open' && i.kind === 'issue').length,
      openPulls: indexed.filter(i => i.state === 'open' && i.kind === 'pr').length,
      uptimeSec: Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000)),
    }
  }

  async authenticate(token: string | undefined): Promise<ResolvedCommunityIdentity> {
    const explicitRoot = this.host.getPolicyCompileContext?.().explicitLocalRootOwners
    return this.auth.resolveIdentity(token, this.host.hub.currentPolicy(), explicitRoot)
  }

  async refreshIssueCheck(token: string | undefined, number: number): Promise<IssueCheckResult> {
    const viewer = await this.authenticate(token)
    if (!Number.isSafeInteger(number) || number < 1) throw new GatewayDomainError(400, 'INVALID_TARGET', 'Issue 编号无效')
    if (this.host.platform !== 'gitcode' || viewer.platform !== 'gitcode' || viewer.authMode !== 'gitcode_pat_verified'
      || viewer.role !== 'contributor' || viewer.capabilities.canViewMaintainerInbox
      || viewer.repository.toLowerCase() !== this.host.repository.toLowerCase() || !this.host.refreshIssueCheck) {
      throw new GatewayDomainError(403, 'ISSUE_REFRESH_UNAVAILABLE', '请使用当前舞台的独立贡献者身份。')
    }
    return this.host.refreshIssueCheck(number, viewer.login)
  }

  async getItemDecisionView(token: string | undefined, kind: 'issue' | 'pr', number: number): Promise<ItemDecisionView> {
    const viewer = await this.authenticate(token)
    if (!['issue', 'pr'].includes(kind) || !Number.isSafeInteger(number) || number <= 0) throw new GatewayDomainError(400, 'INVALID_TARGET', '事项类型或编号无效')
    let item = await this.host.getIndexedItem?.(kind, number)
      ?? this.host.listIndexedItems().find(i => i.kind === kind && i.number === number)
    const cards = await this.host.getStaticMaintainerCards()
    const card = cards.find(c => (c.heldDraft?.targetNumber === number || c.targetNumbers.includes(number))
      && (c.heldDraft ? Boolean(c.heldDraft.isPull) : c.stage.startsWith('P')) === (kind === 'pr'))
    let internalTitle: string | undefined
    if (!item) {
      const status = (await this.host.getContributorStatuses(viewer.login)).find(i => i.kind === kind && i.number === number)
      const draftQueue = this.host.gatedForge?.draftQueue ?? []
      const draft = draftQueue.find(d => {
        return d.targetNumber === number && Boolean(d.isPull) === (kind === 'pr')
      })
      if (!status?.title) internalTitle = card?.title
      if (status || card || draft) item = { kind, number, title: status?.title || `${kind === 'pr' ? 'PR' : 'Issue'} #${number}`, body: '',
        author: status?.author ?? '', state: status?.state ?? 'open', stage: status?.stage ?? card?.stage ?? (kind === 'pr' ? 'P0' : 'I0'), labels: [], assignees: [], changedPaths: [], updatedAt: '' }
    }
    if (!item) throw new GatewayDomainError(404, 'TARGET_NOT_FOUND', '目标事项不存在')
    item = { ...item, stage: effectiveItemStage(item) }
    const compiled = this.host.hub.currentPolicy()
    let full = viewer.role === 'maintainer' || (viewer.role === 'committer' && (viewer.committerScope === 'repo_wide' || this.isRepoWideCommitter(viewer.login, compiled)))
    if (!full && viewer.role === 'committer') {
      const context = await this.resolveTargetContext([number], kind === 'pr')
      const paths = [...new Set([...item.changedPaths, ...context.changedPaths])]
      full = paths.length > 0 && paths.every(path => {
        if (path.startsWith('/') || path.split('/').includes('..')) return false
        const nearest = resolveOwnersForFile(path, compiled.admission.ownersMap)
        return nearest.matchedDir !== undefined && nearest.owners.some(o => matchesLogin(o, viewer.login, compiled.admission.sigRoster?.strictCaseGitcodeId ?? true))
      })
    }
    const trace: TargetDecisionTrace = await this.host.getTargetDecisionTrace?.(kind, number, full ? 'full' : 'public')
      ?? { pipelineEvents: { events: [], truncated: false }, pluginCaches: [], drafts: [], decisions: [] }
    if (!full) {
      const result = kind === 'issue' && item.author === viewer.login && !viewer.capabilities.canViewMaintainerInbox
        ? this.host.getIssueCheck?.(number, viewer.login) : undefined
      return buildPublicItemDecisionView(item, this.host.repository, trace, this.host.platform,
        result?.status === 'failed' ? result.action : undefined)
    }
    const seed: MaintainerInboxCard = card ?? { cardId: `trace-${kind}-${number}`, category: 'held_draft', priority: 'P2', stage: item.stage,
      title: item.title, summary: '', rawEventsCondensed: 0, savedDownstreamRuns: 0, savedNpuJobs: 0, targetNumbers: [number], routedMaintainers: [], pairedCoReviewers: [], authorityStatus: 'Hypothesis_Pending_Human_Decision', availableActions: [] }
    const profiles = await this.host.enrichDecisionCardProfiles?.({ card: seed, ...item, includeTriage: true }) ?? seed
    const hostRules = this.host.getPrecheckRules?.()
    const pluginFlag = (pluginId: string, hostVal: boolean | undefined, fallback: boolean): boolean => {
      if (compiled.orchestration.floorPlugins.has(pluginId)) return true
      if (typeof hostVal === 'boolean') return hostVal
      const pol = compiled.orchestration.plugins[pluginId]
      return typeof pol?.enabled === 'boolean' ? pol.enabled : fallback
    }
    const capabilityEnabled: Readonly<Record<string, boolean>> = {
      'intake-guard': pluginFlag('intake-guard', hostRules?.intakeGuardEnabled, true),
      'intake-dedup': pluginFlag('intake-dedup', hostRules?.dedupEnabled, true),
      'issue-check': pluginFlag('issue-check', hostRules?.issueCheckEnabled, true),
      'pr-check': pluginFlag('pr-check', hostRules?.prCheckEnabled, true),
      'dsh-contributor-trust-gate': pluginFlag('dsh-contributor-trust-gate', undefined, true),
      'issue-verify': pluginFlag('issue-verify', hostRules?.issueVerifyEnabled, true),
      'auto-responder': pluginFlag('auto-responder', hostRules?.autoResponderEnabled, true),
      'issue-triage-label': pluginFlag('issue-triage-label', hostRules?.triageLabelEnabled, true),
      'dsh-maintainer-triage': pluginFlag('dsh-maintainer-triage', undefined, true),
      'assisted-fix': hostRules?.assistedFixEnabled
        ?? compiled.orchestration.plugins['workflow-dispatch']?.enabled
        ?? compiled.orchestration.plugins['dsh-sandbox-fixer']?.enabled
        ?? false,
      review: pluginFlag('review', hostRules?.reviewEnabled, true),
      'ci-doctor': pluginFlag('ci-doctor', hostRules?.ciDoctorEnabled, true),
      'stale-lifecycle': pluginFlag('stale-lifecycle', hostRules?.staleLifecycleEnabled, false),
    }
    return buildFullItemDecisionView(item, this.host.repository, trace, profiles, internalTitle, this.host.platform, capabilityEnabled)
  }

  // ==========================================================================
  // 1. Contributor Pre-Submit Contract, Precheck, Collision Avoidance & Status
  // ==========================================================================

  private isCannDomainRepository(compiled: CompiledPolicy): boolean {
    if (/\b(?:cann|ascend|ops-nn|npu)\b/i.test(this.host.repository)) return true
    if (compiled.admission.sigRoster?.sourceRepo.toLowerCase().includes('cann')) return true
    if (compiled.verification.rules.some(r => r.requiredHardwareLabels.length > 0)) return true
    return false
  }

  private resolveEffectivePrRules(compiled: CompiledPolicy): {
    readonly prCheckEnabled: boolean
    readonly requireLinkedIssue: boolean
    readonly minDescriptionChars: number
    readonly blockSecretsAndSensitiveFiles: boolean
    readonly conflictWarningEnabled: boolean
    readonly requireDco: boolean
    readonly maxChangedFiles: number
    readonly blockReviewOnFail: boolean
    readonly issueCheckEnabled: boolean
    readonly issueCheckBlockAccept: boolean
    readonly issueVerifyEnabled: boolean
    readonly sourceAttributionEnabled: boolean
    readonly sandboxVerifyEnabled: boolean
    readonly hasLiveHostRules: boolean
  } {
    const legacy = compiled.orchestration.plugins['pr-check']?.config ?? {}
    const hostRules = this.host.getPrecheckRules?.()
    return {
      prCheckEnabled: hostRules?.prCheckEnabled ?? (compiled.orchestration.plugins['pr-check']?.enabled ?? true),
      requireLinkedIssue: hostRules?.requireLinkedIssue ?? Boolean(legacy.require_linked_issue ?? false),
      minDescriptionChars: hostRules?.minDescriptionChars ?? (typeof legacy.min_description_chars === 'number' ? legacy.min_description_chars : 24),
      blockSecretsAndSensitiveFiles: hostRules?.blockSecretsAndSensitiveFiles ?? true,
      conflictWarningEnabled: hostRules?.conflictWarningEnabled ?? Boolean(legacy.conflict_warning ?? true),
      requireDco: hostRules?.requireDco ?? Boolean(legacy.require_dco ?? false),
      maxChangedFiles: hostRules?.maxChangedFiles ?? (typeof legacy.max_changed_files === 'number' ? legacy.max_changed_files : 30),
      blockReviewOnFail: hostRules?.blockReviewOnFail ?? true,
      issueCheckEnabled: hostRules?.issueCheckEnabled ?? (compiled.orchestration.plugins['issue-check']?.enabled ?? true),
      issueCheckBlockAccept: hostRules?.issueCheckBlockAccept ?? true,
      issueVerifyEnabled: hostRules?.issueVerifyEnabled ?? false,
      sourceAttributionEnabled: hostRules?.sourceAttributionEnabled ?? false,
      sandboxVerifyEnabled: hostRules?.sandboxVerifyEnabled ?? false,
      hasLiveHostRules: Boolean(hostRules),
    }
  }

  async getPrecheckContract(token: string | undefined): Promise<{
    readonly viewer: ResolvedCommunityIdentity
    readonly contract: PublicRepoPrecheckContract
  }> {
    const viewer = await this.authenticate(token)
    const compiled = this.host.hub.currentPolicy()
    const prRules = this.resolveEffectivePrRules(compiled)
    const isCannRepo = this.isCannDomainRepository(compiled)
    const issueTemplates = (await this.host.loadRepoIssueTemplates?.().catch(() => [])) ?? []
    const templateSections = [...new Set(issueTemplates.flatMap(t => t.requiredFields))].slice(0, 8)

    return {
      viewer,
      contract: {
        repository: this.host.repository,
        targetBranch: this.host.targetBranch,
        snapshot: compiled.snapshot,
        issueRequiredSections: templateSections.length > 0
          ? templateSections
          : isCannRepo
            ? [
                'CANN / 运行环境与硬件型号（如 Ascend 910B / npu:A2）',
                '最小复现步骤、输入 Shape/Dtype 或报错错误码',
                '预期行为与实际异常输出对比',
              ]
            : [
                '问题背景、复现步骤或功能诉求说明',
                '运行环境 / 版本信息或关键报错日志（如适用）',
                '预期行为与实际结果对比',
              ],
        ...(issueTemplates.length > 0 ? { issueTemplates } : {}),
        prRequirements: {
          requireLinkedIssue: prRules.requireLinkedIssue,
          minDescriptionChars: prRules.minDescriptionChars,
          blockSecretsAndSensitiveFiles: prRules.blockSecretsAndSensitiveFiles,
          conflictWarningEnabled: prRules.conflictWarningEnabled,
          requireDco: prRules.requireDco,
          maxChangedFiles: prRules.maxChangedFiles,
        },
        remotePluginAlignment: {
          source: prRules.hasLiveHostRules ? 'sa_live_plugins' : 'compiled_policy_fallback',
          issueCheckEnabled: prRules.issueCheckEnabled,
          issueCheckBlockAccept: prRules.issueCheckBlockAccept,
          prCheckEnabled: prRules.prCheckEnabled,
          prCheckBlockReviewOnFail: prRules.blockReviewOnFail,
          issueVerifyEnabled: prRules.issueVerifyEnabled,
          sourceAttributionEnabled: prRules.sourceAttributionEnabled,
          sandboxVerifyEnabled: prRules.sandboxVerifyEnabled,
        },
        mountedSkillsAndSpecs: compiled.orchestration.skillsAndSpecs,
        verificationRules: compiled.verification.rules,
        docOnlyExemptGlobs: compiled.verification.docOnlyExemptGlobs,
      },
    }
  }

  async precheckSubmission(
    token: string | undefined,
    input: PrecheckSubmissionInput,
  ): Promise<PrecheckSubmissionResult> {
    await this.authenticate(token)
    await this.host.syncLiveStates?.()
    const compiled = this.host.hub.currentPolicy()
    const findings: PrecheckFinding[] = []
    const title = (input.title ?? '').trim()
    const body = (input.body ?? '').trim()
    // Strip HTML template comments exactly like SA `pr-check/check.ts` so unfilled comments never fool length checks
    const cleanBody = body.replace(/<!--[\s\S]*?-->/g, '').trim()
    const combinedText = `${title}\n${cleanBody}`
    const targetBranch = (input.targetBranch ?? this.host.targetBranch).trim() || this.host.targetBranch
    const changedPaths = (input.changedPaths ?? []).map(p => p.trim()).filter(Boolean)
    const prRules = this.resolveEffectivePrRules(compiled)

    if (title.length < 8) {
      findings.push({
        severity: 'blocking',
        code: 'TITLE_TOO_SHORT',
        message: '标题过短，难以定位涉及模块或问题现象。',
        remediation: '请在标题中写明算子/组件名与核心现象（不少于 8 个字符）。',
      })
    }

    // Always pre-screen Issue & PR title/body for accidentally pasted credentials (zero raw echo!)
    findings.push(...scanTextForSecrets(`${title}\n${body}`, 'BODY_SECRET'))

    if (input.kind === 'issue') {
      const isCannRepo = this.isCannDomainRepository(compiled)
      const documentationSubmission = isDocumentationIssue({ title, body: cleanBody })
      const repoTemplates = (await this.host.loadRepoIssueTemplates?.().catch(() => [])) ?? []

      if (prRules.issueCheckEnabled && repoTemplates.length > 0) {
        // Same match rules as SA `issue-check`: title prefix first, body-only only when unambiguous.
        const scan = matchIssueTemplate(title, cleanBody, repoTemplates)
        const severity = prRules.issueCheckBlockAccept ? 'blocking' as const : 'warning' as const
        if (!scan.template) {
          const prefixes = repoTemplates
            .map(tpl => tpl.titlePrefix?.trim())
            .filter((prefix): prefix is string => Boolean(prefix))
          findings.push({
            severity,
            code: 'ISSUE_TEMPLATE_NOT_MATCHED',
            message: prefixes.length > 0
              ? `标题未使用仓库 Issue 模板前缀，正文也没有唯一对上某一模板的必填章节。可用前缀：${prefixes.join('、')}。`
              : '正文没有唯一对上仓库 Issue 模板的必填章节。',
            remediation: prefixes.length > 0
              ? `请把标题改成以「${prefixes[0]}」等模板前缀开头，并按该模板补齐必填章节。`
              : '请按仓库 Issue 模板补齐必填章节后再提交。',
          })
        } else {
          if (scan.titlePrefix) {
            findings.push({
              severity,
              code: 'ISSUE_TEMPLATE_TITLE_PREFIX',
              message: `正文对上了模板「${scan.template.name}」，但标题未以 ${scan.titlePrefix.trim()} 开头（提交后 issue-check 会判为部分匹配）。`,
              remediation: `请把标题改为以「${scan.titlePrefix.trim()}」开头。`,
            })
          }
          if (scan.missingFields.length > 0) {
            const choices = scan.template.dropdowns?.filter(field => scan.missingFields.includes(field.label))
              .map(field => `「${field.label}」${field.multiple ? '可多选' : '限单选'}，可选值为${field.options.join('、')}。`) ?? []
            findings.push({
              severity,
              code: 'ISSUE_TEMPLATE_MISSING_FIELDS',
              missingFields: scan.missingFields,
              message: `仓库 Issue 模板「${scan.template.name}」中，以下必填项缺失或填写有误：${scan.missingFields.join('、')}。`,
              remediation: `请按模板补齐或更正上述内容后再提交。${choices.join('')}`,
            })
          }
        }
      } else if (isCannRepo && !documentationSubmission) {
        const hasEnvOrVersion = /\b(?:cann|8\.0|7\.0|ascend|910|310|npu|linux|aarch64|x86_64|python|pytorch|torch_npu)\b/i.test(combinedText)
        const hasReproOrError = /\b(?:shape|dtype|bf16|fp16|fp32|报错|error|ez\d+|nan|复现|步骤|调用|traceback|assert)\b/i.test(combinedText)
        const hasExpected = /(?:预期|期望|expected|应该|正常应)/i.test(combinedText)

        if (!hasEnvOrVersion) {
          findings.push({
            severity: 'blocking',
            code: 'ISSUE_MISSING_ENV_VERSION',
            message: '未检测到 CANN 软件版本或硬件环境信息（提交后将触发 issue-check 补证拦截）。',
            remediation: '请补充软件版本（如 CANN 8.0.RC3）与运行设备型号（如 Ascend 910B / npu:A2）。',
          })
        }
        if (!hasReproOrError) {
          findings.push({
            severity: 'blocking',
            code: 'ISSUE_MISSING_REPRO_FACTS',
            message: '缺少可复现的输入参数（Shape / Dtype）或具体报错特征。',
            remediation: '请补充触发问题的算子输入规模、数据类型与关键报错码，便于一次分诊到位。',
          })
        }
        if (!hasExpected) {
          findings.push({
            severity: 'warning',
            code: 'ISSUE_MISSING_EXPECTED_RESULT',
            message: '未显式写明预期结果。',
            remediation: '建议补充一句话说明预期输出或精度容差标准。',
          })
        }
      } else {
        if (cleanBody.length < 20) {
          findings.push({
            severity: prRules.issueCheckEnabled ? 'blocking' : 'warning',
            code: 'ISSUE_DESCRIPTION_TOO_BRIEF',
            message: `Issue 有效正文过短（去除模板注释后仅 ${cleanBody.length} 字符），缺少足够上下文信息。`,
            remediation: documentationSubmission
              ? '请补充文档位置、原文片段和具体问题（不少于 20 字符）。'
              : '请补充问题背景、复现步骤或需求描述（不少于 20 字符），便于维护者与 SA 准确分诊。',
          })
        }
        const hasContextSignal = /(?:复现|步骤|报错|日志|预期|期望|背景|场景|建议|repro|steps|error|expected|actual|traceback|version|环境)/i.test(combinedText)
        if (!documentationSubmission && cleanBody.length >= 20 && cleanBody.length < 80 && !hasContextSignal) {
          findings.push({
            severity: 'warning',
            code: 'ISSUE_MISSING_REPRO_OR_CONTEXT',
            message: '未检测到明显的复现步骤、报错现象或预期说明。',
            remediation: '建议对照仓库 Issue 模板补充复现步骤、环境版本或期望行为，减少提交后补证往返。',
          })
        }
      }

      if (prRules.issueVerifyEnabled) {
        findings.push({
          severity: 'info',
          code: 'ISSUE_VERIFY_ACTIVE',
          message: `本仓已开启远端有效性验证${prRules.sourceAttributionEnabled ? '与源码归因' : ''}（issue-verify）。`,
          remediation: documentationSubmission
            ? '请在正文保留文档路径、章节或行号。若仍无法定位，只补充原文片段，不必提供运行日志。'
            : '建议写明受影响的模块、文件路径或关键报错，避免被误判为不属于本仓库。',
        })
      }
    } else {
      // Align exact regex with SA `pr-check/check.ts` (`ISSUE_REF_RE`) so bare `#123` never causes local/remote mismatch
      const hasIssueRef = /(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|related\s+to|关联|修复)\s*#(\d+)/i.test(combinedText)

      if (prRules.prCheckEnabled && prRules.requireLinkedIssue && !hasIssueRef) {
        findings.push({
          severity: 'blocking',
          code: 'PR_MISSING_LINKED_ISSUE',
          message: '本仓生效策略要求 PR 显式关联目标 Issue（与远端 pr-check 口径一致，需带 Fixes/Refs/关联 前缀）。',
          remediation: '请在 PR 描述中添加 `Fixes #<Issue编号>` 或 `Refs #<Issue编号>`，或先通过查重关联到已有开放社区 Issue。',
        })
      }
      if (prRules.prCheckEnabled && prRules.minDescriptionChars > 0 && cleanBody.length < prRules.minDescriptionChars) {
        findings.push({
          severity: 'blocking',
          code: 'PR_DESCRIPTION_TOO_BRIEF',
          message: `PR 有效描述过短（去除模板注释后仅 ${cleanBody.length} 字符，本仓要求至少 ${prRules.minDescriptionChars} 字符），缺少改动根因与自测说明。`,
          remediation: `请简述修复根因、影响范围及本地自检结果（不少于 ${prRules.minDescriptionChars} 字符）。`,
        })
      }
      if (prRules.prCheckEnabled && prRules.requireDco && !/^Signed-off-by:\s+.+<[^>]+>/im.test(body)) {
        findings.push({
          severity: 'blocking',
          code: 'PR_MISSING_DCO',
          message: '本仓生效策略要求包含 DCO 签署行（pr-check: requireDco=true）。',
          remediation: '请在 PR 描述或提交信息中补充 `Signed-off-by: Your Name <you@example.com>`。',
        })
      }
      if (prRules.prCheckEnabled && prRules.maxChangedFiles > 0 && changedPaths.length > prRules.maxChangedFiles) {
        findings.push({
          severity: 'warning',
          code: 'PR_TOO_MANY_FILES',
          message: `本次 PR 变更了 ${changedPaths.length} 个文件（超过本仓建议上限 ${prRules.maxChangedFiles}）。`,
          remediation: '建议按模块拆分为更小的独立 PR，以加快评审与门禁合入速度。',
        })
      }
      if (prRules.conflictWarningEnabled && changedPaths.length > 0) {
        const pathSet = new Set(changedPaths)
        const overlappingPrs = this.host.listIndexedItems().filter(
          item => item.kind === 'pr' && item.state === 'open' && item.changedPaths.some(p => pathSet.has(p)),
        )
        for (const conflictPr of overlappingPrs.slice(0, 3)) {
          const shared = conflictPr.changedPaths.filter(p => pathSet.has(p))
          findings.push({
            severity: 'warning',
            code: 'PR_CONCURRENT_FILE_CONFLICT',
            message: `与进行中的 PR #${conflictPr.number}（${conflictPr.title}）存在 ${shared.length} 个重叠修改文件：${shared.slice(0, 3).join(', ')}。`,
            remediation: `建议与 PR #${conflictPr.number} 协调整合顺序，避免合入冲突或重复返工。`,
          })
        }
      }

      if (prRules.blockSecretsAndSensitiveFiles) {
        for (const filePath of changedPaths) {
          if (SENSITIVE_FILE_PATTERNS.some(rx => rx.test(filePath))) {
            findings.push({
              severity: 'blocking',
              code: 'PR_SENSITIVE_FILE_DETECTED',
              message: `改动列表包含敏感凭据/环境文件：${filePath}`,
              remediation: '请从提交中移除私钥或 .env 文件并加入 .gitignore。',
            })
          }
          if (filePath === '.community-workflow/policy.yaml') {
            findings.push({
              severity: 'info',
              code: 'POLICY_YAML_PROTECTED_BRANCH_NOTICE',
              message: '检测到修改 .community-workflow/policy.yaml：根据 L-Sys 红线，待审 PR 源分支内的策略修改在合入受保护主干前零权限生效。',
              remediation: '请确保已通过维护者策略 Schema 校验并在 PR 描述说明规约变更范围与 retroactive 影响。',
            })
          }
        }
      }

      if (prRules.blockSecretsAndSensitiveFiles && input.addedDiffPreview) {
        const addedLines = input.addedDiffPreview
          .split(/\r?\n/)
          .filter(line => !line.startsWith('+++') && (line.startsWith('+') || !input.addedDiffPreview!.includes('\n+')))
          .join('\n')
        findings.push(...scanTextForSecrets(addedLines, 'PR_DIFF_SECRET'))
      }
    }

    // Match verification rules & mounted specs from CompiledPolicy
    const { isDocOnlyExempt, requiredCiJobs, requiredHardwareLabels } =
      resolveVerificationRequirement(compiled, targetBranch, changedPaths, input.kind)

    const mountedSpecs = compiled.orchestration.skillsAndSpecs
      .filter(asset => changedPaths.length === 0 || changedPaths.some(p => matchesAnyGlob(asset.appliesToPaths, p)))
      .map(asset => ({
        id: asset.id,
        path: asset.repoRelativePath,
        enforcement: asset.enforcement,
        ...(asset.lockedByProjectFloor ? { lockedByProjectFloor: true } : {}),
      }))

    const collisions = detectSubmissionCollisions({
      repository: this.host.repository,
      kind: input.kind,
      title,
      body,
      changedPaths,
      items: this.host.listIndexedItems(),
      decisions: this.host.listConfirmedDecisions(),
      openTickets: this.host.listOpenGoalTickets(),
    })

    const hasBlocking = findings.some(f => f.severity === 'blocking')
    const redirectRef = collisions[0]?.redirectGoalTicket
      ? (parseCommunityTargetRef(collisions[0].redirectGoalTicket.ticketId)?.displayLabel ?? collisions[0].redirectGoalTicket.ticketId)
      : undefined
    const redirectHint = collisions[0]?.redirectGoalTicket
      ? `检测到在途关联社区事项 ${redirectRef}（${collisions[0].redirectGoalTicket.neededContribution}），可直接协同认领避免重复撞车。`
      : '未发现高风险在途冲突。'

    return {
      repository: this.host.repository,
      snapshotId: compiled.snapshot.snapshotId,
      readyToSubmit: !hasBlocking,
      findings,
      matchedVerification: {
        isDocOnlyExempt,
        requiredCiJobs,
        requiredHardwareLabels,
        mountedSpecs,
      },
      collisions,
      codingAgentPromptHint: hasBlocking
        ? `@community-collab 目标 platform=${this.host.platform ?? 'gitcode'} repository=${this.host.repository}：请按仓规预检发现的 ${findings.filter(f => f.severity === 'blocking').length} 项阻塞项补齐内容或移除敏感凭据后再提交。${redirectHint}`
        : `@community-collab 目标 platform=${this.host.platform ?? 'gitcode'} repository=${this.host.repository}：本地仓规预检已通过（快照 ${compiled.snapshot.snapshotId}）。${redirectHint}`,
    }
  }

  async getMyWorkStatus(
    token: string | undefined,
    filterNumber?: number,
    filterKind?: 'issue' | 'pr',
  ): Promise<{
    readonly viewer: ResolvedCommunityIdentity
    readonly items: readonly ContributorWorkItemStatus[]
  }> {
    const viewer = await this.authenticate(token)
    const all = await this.host.getContributorStatuses(viewer.login)
    const agentPrNumbers = new Set(
      (this.host.listCollaborationSignals?.() ?? [])
        .filter(s => s.kind === 'pr' && s.isAgentPr)
        .map(s => s.number),
    )
    const filtered = all.filter(i => (filterNumber === undefined || i.number === filterNumber)
      && (filterKind === undefined || i.kind === filterKind)
      && !(i.kind === 'pr' && agentPrNumbers.has(i.number) && viewer.capabilities.canViewMaintainerInbox))
    // Enforce contributor-facing CI diagnostic redaction across all host implementations
    const items = [...filtered].sort(compareWorkItems).map(item => (
      item.ciDiagnosis
        ? {
          ...item,
          ciDiagnosis: {
            ...item.ciDiagnosis,
            summary: redactDiagnosticText(item.ciDiagnosis.summary, 280),
          },
        }
        : item
    ))
    if (viewer.capabilities.canViewMaintainerInbox) {
      return { viewer, items: items.map(({ remediationAction: _, ...item }) => item) }
    }
    return { viewer, items }
  }

  // ==========================================================================
  // 2. Maintainer Attention-Quota Inbox, Draft Review, Decision & Takeover
  // ==========================================================================

  private assertCanViewMaintainerInbox(viewer: ResolvedCommunityIdentity): void {
    if (!viewer.capabilities.canViewMaintainerInbox) {
      throw new GatewayDomainError(
        403,
        'MAINTAINER_OR_CANDIDATE_REQUIRED',
        `当前登录账号 @${viewer.login} 在 ${this.host.repository} 角色为 ${viewer.role}，无权访问维护者待决收件箱。`,
      )
    }
  }

  private async resolveTargetContext(
    targetNumbers: readonly number[],
    isPullHint?: boolean,
  ): Promise<{
    readonly changedPaths: readonly string[]
    readonly goalTicketId?: string
  }> {
    const indexed = this.host.listIndexedItems()
    const staticCards = await this.host.getStaticMaintainerCards()
    const openTickets = this.host.listOpenGoalTickets()
    const pathSet = new Set<string>()
    let goalTicketId: string | undefined

    for (const num of targetNumbers) {
      if (!num) continue
      const item = indexed.find(
        i => i.number === num && (isPullHint === undefined || (i.kind === 'pr') === isPullHint),
      ) ?? (isPullHint === undefined ? indexed.find(i => i.number === num) : undefined)

      if (item) {
        if (!goalTicketId && item.goalTicketId) goalTicketId = item.goalTicketId
        for (const p of item.changedPaths) {
          if (p.trim()) pathSet.add(p.trim())
        }
      }

      if (!goalTicketId) {
        const linkedCard = staticCards.find(c => {
          if (!c.goalTicketId || !c.targetNumbers.includes(num)) return false
          if (isPullHint === undefined) return true
          const cardIsPull = c.category === 'competing_pr_selection' || Boolean(c.heldDraft?.isPull)
          return cardIsPull === isPullHint
        })
        if (linkedCard?.goalTicketId) goalTicketId = linkedCard.goalTicketId
      }

      if (!goalTicketId) {
        const linkedTicket = openTickets.find(t => {
          if (t.boundTargets && t.boundTargets.length > 0) {
            return t.boundTargets.some(
              b => b.number === num && (isPullHint === undefined || (b.kind === 'pr') === isPullHint),
            )
          }
          const nums = t.targetNumbers ?? (t.primaryIssueNumber !== undefined ? [t.primaryIssueNumber] : [])
          if (!nums.includes(num)) return false
          if (isPullHint === undefined || !t.targetKind) return true
          return (t.targetKind === 'pr') === isPullHint
        })
        if (linkedTicket) goalTicketId = linkedTicket.ticketId
      }

      if (pathSet.size === 0 || isPullHint === true || item?.kind === 'pr') {
        const pullFlag = isPullHint ?? (item?.kind === 'pr')
        if (pullFlag) {
          const livePaths = this.host.resolveTargetChangedPaths
            ? await this.host.resolveTargetChangedPaths(num, true)
            : await this.host.gatedForge.changedPaths(num).catch(() => [])
          for (const p of livePaths) {
            if (p.trim()) pathSet.add(p.trim())
          }
        }
      }
    }

    return {
      changedPaths: [...pathSet],
      ...(goalTicketId ? { goalTicketId } : {}),
    }
  }

  private collectCommitterOwnedDirs(login: string, compiled: CompiledPolicy): readonly string[] {
    const strictCase = compiled.admission.sigRoster?.strictCaseGitcodeId ?? true
    const dirs: string[] = []

    for (const [dirKey, owners] of compiled.admission.ownersMap.entries()) {
      if (dirKey === '' || dirKey === '.' || dirKey === '*') continue
      if (owners.some(o => matchesLogin(o, login, strictCase))) {
        dirs.push(dirKey.replace(/^\/+|\/+$/g, ''))
      }
    }

    return dirs
  }

  private isRepoWideCommitter(login: string, compiled: CompiledPolicy): boolean {
    const sig = compiled.admission.sigRoster
    const strictCase = sig?.strictCaseGitcodeId ?? true
    if (!sig || !sig.committers.some(c => matchesLogin(c, login, strictCase))) {
      return false
    }
    const rootOwners = compiled.admission.ownersMap.get('')
    return !rootOwners || rootOwners.some(o => matchesLogin(o, login, strictCase))
  }

  private assertAuthorizedForTargetScope(
    viewer: ResolvedCommunityIdentity,
    targetPaths: readonly string[],
    actionLabel: string,
  ): void {
    // Repo-level Maintainers have repository-wide governance authority
    if (viewer.role === 'maintainer') return

    const compiled = this.host.hub.currentPolicy()
    const strictCase = compiled.admission.sigRoster?.strictCaseGitcodeId ?? true

    // Whole-repository CANN Committer (`sig-info.yaml` `repositories[repo].committers`) holds single-repo approval authority
    if (viewer.role === 'committer' && (viewer.committerScope === 'repo_wide' || this.isRepoWideCommitter(viewer.login, compiled))) {
      return
    }

    // Unpathed / repository-wide items (e.g. flood batches or unpathed Issues) require a repo-level Maintainer
    if (targetPaths.length === 0) {
      throw new GatewayDomainError(
        403,
        'DIRECTORY_SCOPE_MAINTAINER_REQUIRED',
        `动作「${actionLabel}」涉及全仓级或尚未定界具体目录的事项，须由仓级 Maintainer 审批（当前 @${viewer.login} 为目录级 Committer）。`,
      )
    }

    const ownedDirs = this.collectCommitterOwnedDirs(viewer.login, compiled)
    if (ownedDirs.length === 0) {
      throw new GatewayDomainError(
        403,
        'DIRECTORY_SCOPE_UNAUTHORIZED',
        `当前 Committer (@${viewer.login}) 在有效合并 OWNERS 中未持有任何子目录所有权，无权执行「${actionLabel}」。`,
      )
    }

    for (const filePath of targetPaths) {
      // Evaluate strictly against the nearest effective merged OWNERS entry for each file:
      // local in-repo OWNERS overrides stale SIG pathOwners and overrides ancestor directory wildcards.
      const nearest = resolveOwnersForFile(filePath, compiled.admission.ownersMap)
      const nearestNonRootMatches = Boolean(
        nearest.matchedDir !== undefined
        && nearest.matchedDir !== ''
        && nearest.owners.some(o => matchesLogin(o, viewer.login, strictCase)),
      )

      if (!nearestNonRootMatches) {
        const nearestDesc = nearest.matchedDir !== undefined
          ? `${nearest.matchedDir || '<root>'}: [${nearest.owners.join(', ')}]`
          : '无匹配子目录 OWNERS'
        throw new GatewayDomainError(
          403,
          'DIRECTORY_SCOPE_UNAUTHORIZED',
          `目录权限不匹配：目标路径 "${filePath}" 的最近有效 OWNERS (${nearestDesc}) 不包含 @${viewer.login}（当前持有目录：[${ownedDirs.join(', ')}]），拒绝执行「${actionLabel}」。`,
        )
      }
    }
  }

  private assertCanMutateMaintainerDecision(
    viewer: ResolvedCommunityIdentity,
    actionLabel: string,
    changedPaths?: readonly string[],
  ): GoalMandateDraft {
    if (!viewer.capabilities.canApproveDraftAndDecision) {
      const hint = viewer.candidateObservation
        ? `观察期带教陪审贡献者 (@${viewer.login}，带教导师 @${viewer.candidateObservation.mentor || 'mentor'}) 仅享有同单辅助检视与非计票陪审权限，策略闸门 ① 禁止直接执行「${actionLabel}」。`
        : `贡献者账号 (@${viewer.login}) 无权执行维护者裁决动作「${actionLabel}」。`
      throw new GatewayDomainError(403, 'EXPLICIT_MAINTAINER_AUTHORITY_REQUIRED', hint)
    }

    const compiled = this.host.hub.currentPolicy()
    const ingress = evaluateIngress(compiled, {
      deliveryId: `mcp-${Date.now()}-${viewer.login}`,
      object: {
        platform: this.host.platform,
        repo: this.host.repository,
        kind: 'comment',
        nativeId: `mcp-action:${actionLabel}`,
      },
      actor: {
        login: viewer.login,
        isHuman: true,
        platformRole: viewer.role === 'maintainer' ? 'maintainer' : 'committer',
      },
      commandIntent: 'delegate_explain',
      addressedToAgent: true,
      boundTickets: [],
      ...(changedPaths && changedPaths.length > 0 ? { changedPaths } : {}),
    })

    if (ingress.verdict !== 'allow' || !ingress.mandate || ingress.mandate.strength !== 'explicit') {
      throw new GatewayDomainError(
        403,
        'GATE1_INGRESS_DENIED',
        `策略引擎准入闸门 ① 拒绝签发显式授权 Mandate (${ingress.verdict === 'allow' ? 'INFERRED_ONLY' : ingress.reasonCode})`,
      )
    }

    return ingress.mandate
  }

  private formatNonCommentDraftSummary(entry: DraftHeldEntry): string {
    const p = entry.payload
    const op = typeof p.op === 'string' ? p.op : entry.kind
    if (op === 'setLabels' || entry.kind === 'set_labels') {
      const add = typeof p.add === 'string' && p.add ? `+${p.add}` : ''
      const remove = typeof p.remove === 'string' && p.remove ? `-${p.remove}` : ''
      return `[标签变更 set_labels] ${[add, remove].filter(Boolean).join(' ') || '(无变更)'}`
    }
    if (op === 'startAssistedFix') {
      const files = Array.isArray(p.suspectFiles) ? p.suspectFiles.map(String).filter(Boolean) : []
      return `[文档类自动修复启动审批] ${files.length ? `目标文档：${files.join(', ')}` : '审批通过后启动文档自动修复并提交 PR'}`
    }
    if (op === 'startPrReview') {
      return `[AI 代码检视启动审批] ${String(p.reason ?? 'PR 已分配责任人，待维护者决策是否开启 AI 代码检视')}`
    }
    if (op === 'startPrAiCodeUpdate') {
      return `[AI 按检视意见更新代码审批] ${String(p.reason ?? 'Issue 自动修复 PR 已完成代码检视，待维护者决策是否启动 AI 更新代码')}`
    }
    if (op === 'addAssignee' || entry.kind === 'assign_reviewer') {
      const login = String(p.login ?? '').trim()
      return login ? `[指派责任人 assign_reviewer] @${login}` : '[指派责任人 assign_reviewer] 待手动指定负责人'
    }
    if (op === 'publishReview') {
      return `[发布代码评审 publishReview] headSha=${String(p.headSha ?? '')}`
    }
    if (op === 'closeIssue' || op === 'closePull') {
      return `[关闭单据 ${op}] reason=${String(p.reason ?? 'default')}`
    }
    if (op === 'merge') {
      return `[合入 PR merge] expectedHeadSha=${String(p.expectedHeadSha ?? 'latest')}`
    }
    return JSON.stringify(p, null, 2)
  }

  /** Parses SA governance Markdown comments into clean editable conclusion fields, stripping watermark & `<details>` noise. */
  private parseStructuredGovernanceComment(rawBody: string): {
    readonly heading?: string
    readonly checkName?: string
    readonly verdict?: string
    readonly reason?: string
    readonly nextStep?: string
    readonly detailsBlocks: readonly string[]
    readonly hasDetailsTemplate: boolean
    readonly cleanPlainText: string
  } {
    const detailsBlocks = rawBody.match(/<details[\s\S]*?<\/details>/gi) ?? []
    const stripped = rawBody
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<details[\s\S]*?<\/details>/gi, '')
      .replace(/^>?\s*This is by an automated agent,\s*not a human\.\s*$/gim, '')
      .replace(/^_经维护者[\s\S]*?_$/gim, '')
      .trim()

    const heading = /^###\s+(.+)$/m.exec(stripped)?.[1]?.trim()
    const tableMatch = /^\|\s*\*\*([^*|\n]+?)\*\*\s*\|\s*\*\*([^*|\n]+?)\*\*\s*\|$/m.exec(stripped)
    const checkName = tableMatch?.[1]?.trim()
    const verdict = tableMatch?.[2]?.trim()
    const nextStep = /\*\*下一步建议\*\*[:：]\s*([^\n]+)/.exec(stripped)?.[1]?.trim()

    const reasonParts: string[] = []
    const bulletRx = /^-\s*\*\*([^*：\n:]+)\*\*[:：]\s*(.+)$/gm
    let m: RegExpExecArray | null
    while ((m = bulletRx.exec(stripped)) !== null) {
      const k = m[1]!.trim()
      const v = m[2]!.trim()
      if (!v) continue
      reasonParts.push(k === '结论说明' ? v : `${k}：${v}`)
    }

    const cleanPlainText = stripped
      .replace(/^###\s+.+$/gm, '')
      .replace(/^\|[^\n]*\|$/gm, '')
      .replace(/^>\s*以上验证结论属于.*$/gm, '')
      .replace(/^\*\*下一步建议\*\*[:：].*$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()

    const reason = reasonParts.length > 0 ? reasonParts.join('\n') : (cleanPlainText || undefined)
    return {
      ...(heading ? { heading } : {}),
      ...(checkName ? { checkName } : {}),
      ...(verdict ? { verdict } : {}),
      ...(reason ? { reason } : {}),
      ...(nextStep ? { nextStep } : {}),
      detailsBlocks,
      hasDetailsTemplate: detailsBlocks.length > 0,
      cleanPlainText: cleanPlainText || stripped,
    }
  }

  /** Rebuilds standardized governance Markdown from maintainer-edited structured conclusion fields while preserving `<details>` templates. */
  private rebuildGovernanceCommentFromFields(
    originalBody: string | undefined,
    edits: { readonly verdictResult?: string; readonly conclusionReason?: string; readonly nextStep?: string },
  ): string {
    const parsed = originalBody ? this.parseStructuredGovernanceComment(originalBody) : {
      detailsBlocks: [] as readonly string[],
      hasDetailsTemplate: false,
      cleanPlainText: '',
    }
    const verdict = (edits.verdictResult ?? parsed.verdict ?? '').trim()
    const reason = (edits.conclusionReason ?? parsed.reason ?? '').trim()
    const nextStep = (edits.nextStep ?? parsed.nextStep ?? '').trim()
    const heading = parsed.heading || '治理评审结论'
    const checkName = parsed.checkName

    const lines: string[] = []
    if (checkName || verdict) {
      lines.push(`### ${heading}`)
      lines.push('')
      lines.push('| 检查项 | 结论 |')
      lines.push('| --- | --- |')
      lines.push(`| **${checkName || heading}** | **${verdict || '已确认'}** |`)
      lines.push('')
    } else if (parsed.heading) {
      lines.push(`### ${parsed.heading}`)
      lines.push('')
    }

    if (reason) {
      lines.push(`- **结论说明**：${reason.replace(/\n+/g, '\n  ')}`)
      lines.push('')
    }
    if (parsed.detailsBlocks.length > 0) {
      lines.push(parsed.detailsBlocks.join('\n\n'))
      lines.push('')
    }
    if (nextStep) {
      lines.push(`**下一步建议**：${nextStep}`)
    }
    return lines.join('\n').trim()
  }

  private buildStructuredDraftReview(
    entry: DraftHeldEntry,
    siblings: readonly DraftHeldEntry[],
    compiled: CompiledPolicy,
    indexedItem?: IndexedCommunityItem,
  ): StructuredDraftReview {
    const num = entry.targetNumber ?? 0
    const isPull = Boolean(entry.isPull)
    const allEntries = [entry, ...siblings]
    const commentEntry = allEntries.find(e => e.kind === 'post_comment' && typeof e.payload.body === 'string')
    const labelEntry = allEntries.find(e => e.kind === 'set_labels' || e.payload.op === 'setLabels')
    const assigneeEntry = allEntries.find(e => e.kind === 'assign_reviewer' || e.payload.op === 'addAssignee')
    const reviewEntry = allEntries.find(e => e.payload.op === 'publishReview')
    const closeEntry = allEntries.find(e => e.payload.op === 'closeIssue' || e.payload.op === 'closePull')

    const bodyText = typeof commentEntry?.payload.body === 'string'
      ? commentEntry.payload.body
      : (typeof entry.payload.body === 'string' ? entry.payload.body : '')
    const parsedComment = bodyText ? this.parseStructuredGovernanceComment(bodyText) : undefined
    const addLabels = typeof labelEntry?.payload.add === 'string' ? labelEntry.payload.add : ''
    const removeLabels = typeof labelEntry?.payload.remove === 'string' ? labelEntry.payload.remove : ''
    const assigneeLogin = typeof assigneeEntry?.payload.login === 'string' ? assigneeEntry.payload.login : ''
    const reviewPost = (reviewEntry?.payload.post && typeof reviewEntry.payload.post === 'object')
      ? reviewEntry.payload.post as { event?: string; body?: string; comments?: readonly { path?: string; line?: number; body?: string }[] }
      : undefined
    const reviewEvent = typeof reviewPost?.event === 'string' ? reviewPost.event : 'COMMENT'
    const reviewBody = typeof reviewPost?.body === 'string' ? reviewPost.body : bodyText
    const cleanReviewBody = reviewBody ? this.parseStructuredGovernanceComment(reviewBody).cleanPlainText : ''
    const reviewLineComments = Array.isArray(reviewPost?.comments)
      ? reviewPost!.comments
          .map(c => ({
            path: typeof c?.path === 'string' ? c.path.trim() : '',
            ...(typeof c?.line === 'number' && c.line > 0 ? { line: c.line } : {}),
            body: typeof c?.body === 'string'
              ? c.body.replace(/<!--[\s\S]*?-->/g, ' ').replace(/\s+/g, ' ').trim()
              : '',
          }))
          .filter(c => c.path && c.body)
      : []

    const scenario = entry.scenarioId
    const rawSource = entry.payload.source === 'github' ? 'github' : 'gitcode'
    const egressMode = scenario ? (compiled.egress.scenarios[scenario] ?? 'draft') : 'draft'
    const actionParts: string[] = []
    if (addLabels || removeLabels) {
      actionParts.push(`标签 ${[addLabels ? `+${addLabels}` : '', removeLabels ? `-${removeLabels}` : ''].filter(Boolean).join(' ')}`)
    }
    if (assigneeLogin) actionParts.push(`指派 @${assigneeLogin}`)
    if (commentEntry) actionParts.push('发布结论评论')
    if (reviewEntry) {
      actionParts.push(
        reviewLineComments.length > 0
          ? `发布评审 (${reviewEvent} · 含 ${reviewLineComments.length} 条行级意见)`
          : `发布评审 (${reviewEvent})`,
      )
    }
    if (closeEntry) actionParts.push(`关闭${isPull ? ' PR' : ' Issue'}`)
    const actionSummary = actionParts.length > 0 ? actionParts.join(' · ') : this.formatNonCommentDraftSummary(entry)

    let stepId: string = scenario ?? entry.kind
    let stepLabel = `治理评审 (${entry.kind})`
    let programVerdictLabel = parsedComment?.verdict || '建议执行拟定动作'
    let defaultOutcome = 'publish'
    let options: StructuredDraftReview['decisionForm']['options'] = [
      { value: 'publish', label: '认可并执行', shortLabel: '认可并执行', description: '按当前字段执行并同步平台', recommendedByAi: true },
    ]
    const editableFields: StructuredDraftReview['decisionForm']['editableFields'][number][] = []

    const pushStructuredCommentFields = (fallbackVerdict?: string): void => {
      if (!commentEntry && !bodyText) return
      const hasStruct = Boolean(parsedComment && (parsedComment.verdict || parsedComment.heading || parsedComment.nextStep))
      if (hasStruct && parsedComment) {
        editableFields.push({
          key: 'verdictResult',
          label: '检查/判定结论',
          type: 'text',
          value: parsedComment.verdict || fallbackVerdict || parsedComment.heading || '',
          placeholder: '直接修改该步骤的最终判定结论',
          group: 'primary',
        })
        editableFields.push({
          key: 'conclusionReason',
          label: '核心依据与说明',
          type: 'textarea',
          value: parsedComment.reason || parsedComment.cleanPlainText || '',
          placeholder: '修改给社区用户展示的判定依据',
          group: 'primary',
        })
        editableFields.push({
          key: 'nextStep',
          label: '下一步建议',
          type: 'text',
          value: parsedComment.nextStep || '',
          placeholder: '可选：补充给作者/维护者的下一步指引',
          group: 'primary',
        })
        editableFields.push({
          key: 'editedBody',
          label: '原始 Markdown 正文（高级微调，留空则按上方结构化字段自动组装）',
          type: 'textarea',
          value: '',
          placeholder: '留空即自动根据上方「结论 / 依据 / 下一步」生成规范 Markdown 并保留模板',
          group: 'advanced',
        })
      } else {
        editableFields.push({
          key: 'editedBody',
          label: '发布内容（可修改）',
          type: 'textarea',
          value: parsedComment?.cleanPlainText || bodyText,
          group: 'primary',
        })
      }
    }

    if (scenario === 'issue_missing_info') {
      stepId = 'issue-check'
      stepLabel = 'Issue 规范检查'
      const isFailed = addLabels.includes('failed') || /未通过|不通过|未匹配|缺少/.test(bodyText)
      if (isFailed) {
        programVerdictLabel = parsedComment?.verdict || '未通过规范检查'
        defaultOutcome = 'confirm_block'
        options = [
          { value: 'confirm_block', label: '维持不通过·退回整改', shortLabel: '不通过·退回整改', description: '打 failed 标签并发布整改引导', recommendedByAi: true },
          { value: 'pass_and_continue', label: '改为通过·直接放行', shortLabel: '改为通过·放行', description: '打 passed 标签并立即续跑首响与分诊', unblocksFlow: true },
        ]
      } else {
        programVerdictLabel = parsedComment?.verdict || '规范检查通过'
        defaultOutcome = 'publish'
        options = [
          { value: 'publish', label: '确认通过', shortLabel: '确认通过', description: '同步通过标签并继续后续流程', recommendedByAi: true },
        ]
      }
      pushStructuredCommentFields(isFailed ? '未通过（需补充必填项）' : '通过')
      editableFields.push(
        { key: 'addLabels', label: '添加标签', type: 'text', value: addLabels, placeholder: 'issue-check-failed / passed', group: 'primary' },
        { key: 'removeLabels', label: '移除标签', type: 'text', value: removeLabels, placeholder: '需移除的标签', group: 'primary' },
      )
    } else if (scenario === 'intake_coarse_screening') {
      if (isPull) {
        stepId = 'pr-check'
        stepLabel = 'PR 前置规范检查'
        const isFailed = addLabels.includes('failed') || (!addLabels.includes('passed') && /未通过|不通过|未匹配|缺少|失败/.test(bodyText))
        if (isFailed) {
          programVerdictLabel = parsedComment?.verdict || 'PR 检查未通过'
          defaultOutcome = 'confirm_block'
          options = [
            { value: 'confirm_block', label: '维持未通过·暂缓评审', shortLabel: '未通过·暂缓', description: '打 pr-check-failed 并通知整改', recommendedByAi: true },
            { value: 'pass_and_continue', label: '改为通过·启动评审', shortLabel: '通过·启动评审', description: '放行 PR 并立即触发分诊与评审', unblocksFlow: true },
          ]
        } else {
          programVerdictLabel = parsedComment?.verdict || 'PR 前置检查通过'
          defaultOutcome = 'publish'
          options = [
            { value: 'publish', label: '确认通过', shortLabel: '确认通过', description: '同步通过标签并继续后续评审', recommendedByAi: true },
          ]
        }
        pushStructuredCommentFields(isFailed ? 'PR 前置检查未通过' : 'PR 前置检查通过')
      } else {
        stepId = 'intake-guard'
        stepLabel = '入口安全风控'
        const isRateLimitedDraft = /提交频控|频率超限|提交频率/.test(bodyText)
        programVerdictLabel = parsedComment?.verdict || (isRateLimitedDraft ? '已暂缓（提交频率超限）' : '命中风控·建议隔离')
        defaultOutcome = 'confirm_block'
        options = isRateLimitedDraft
          ? [
              { value: 'confirm_block', label: '确认暂缓', shortLabel: '确认暂缓', description: '发布提交频控暂缓说明，暂不进入后续检查', recommendedByAi: true },
              { value: 'allow_bypass', label: '核验放行', shortLabel: '核验放行', description: '打 guard-override 并立即续跑同根查重与规范检查', unblocksFlow: true },
            ]
          : [
              { value: 'confirm_block', label: '维持隔离', shortLabel: '维持隔离', description: '打 needs-human-review 隔离复核', recommendedByAi: true },
              { value: 'allow_bypass', label: '误判放行', shortLabel: '误判放行', description: '打 guard-override 并立即续跑后续流程', unblocksFlow: true },
            ]
      }
      if (!isPull) pushStructuredCommentFields('触发风控隔离')
      editableFields.push(
        { key: 'addLabels', label: '添加标签', type: 'text', value: addLabels, placeholder: isPull ? 'pr-check-failed / passed' : 'needs-human-review / guard-override', group: 'primary' },
        { key: 'removeLabels', label: '移除标签', type: 'text', value: removeLabels, placeholder: '需移除的标签', group: 'primary' },
      )
    } else if (scenario === 'issue_root_cause_dedup') {
      stepId = 'intake-dedup'
      stepLabel = '同根查重与归并'
      const recommendsClose = Boolean(closeEntry) || /重复单|重复问题|建议归并关闭|高置信度重复/.test(bodyText)
      programVerdictLabel = parsedComment?.verdict || (recommendsClose ? '重复单·建议关闭当前单' : '存在同根关联历史单')
      defaultOutcome = recommendsClose ? 'close_current' : 'keep_all_linked'
      const optCloseCurrent: StructuredDraftReview['decisionForm']['options'][number] = {
        value: 'close_current',
        label: `关闭当前重复${isPull ? 'PR' : '单'}`,
        shortLabel: '关闭当前单',
        description: `贴 duplicate 标签、发布同根重复说明并关闭当前 ${isPull ? 'PR' : 'Issue'}`,
        ...(recommendsClose ? { recommendedByAi: true } : {}),
      }
      const optKeepAllLinked: StructuredDraftReview['decisionForm']['options'][number] = {
        value: 'keep_all_linked',
        label: '全部保留·关联跟进',
        shortLabel: '全部保留(关联)',
        description: '发布同根关联说明，全部单保持开启并继续推进后续流程',
        ...(!recommendsClose ? { recommendedByAi: true } : {}),
        unblocksFlow: true,
      }
      const optKeepIndependent: StructuredDraftReview['decisionForm']['options'][number] = {
        value: 'keep_independent',
        label: '全部保留·判为独立单',
        shortLabel: '独立单·放行',
        description: '认定非同根，打 dedup-override 豁免标签并保留全部单独立推进',
        unblocksFlow: true,
      }
      options = recommendsClose
        ? [optCloseCurrent, optKeepAllLinked, optKeepIndependent]
        : [optKeepAllLinked, optCloseCurrent, optKeepIndependent]
      pushStructuredCommentFields(recommendsClose ? '重复单·建议关闭当前单' : '存在同根关联历史单')
      editableFields.push(
        { key: 'addLabels', label: '添加标签', type: 'text', value: addLabels, placeholder: 'duplicate / dedup-override', group: 'primary' },
        { key: 'removeLabels', label: '移除标签', type: 'text', value: removeLabels, placeholder: '需移除的标签', group: 'primary' },
      )
    } else if (entry.payload.op === 'startAssistedFix') {
      stepId = 'assisted-fix'
      stepLabel = '文档类自动修复 · 启动审批'
      const files = Array.isArray(entry.payload.suspectFiles)
        ? entry.payload.suspectFiles.map(v => String(v ?? '').trim()).filter(Boolean)
        : []
      const defaultInstruction = typeof entry.payload.instruction === 'string' ? entry.payload.instruction.trim() : ''
      programVerdictLabel = files.length > 0
        ? `文档类 Issue 核验有效（涉及 ${files.slice(0, 2).join('、')}），建议启动自动修复`
        : '文档类 Issue 有效性验证通过，建议启动自动修复'
      defaultOutcome = 'start_assisted_fix'
      options = [
        {
          value: 'start_assisted_fix',
          label: '审批通过·启动自动修复',
          shortLabel: '启动自动修复',
          description: '确认启动文档类自动修复任务，修复后自动提交 PR 供维护者评审',
          recommendedByAi: true,
        },
        {
          value: 'decline_assisted_fix',
          label: '暂不启动·人工跟进',
          shortLabel: '暂不启动',
          description: '关闭本次自动修复提议，由负责人人工处理',
        },
      ]
      editableFields.push({
        key: 'note',
        label: '自动修复指引与目标文档范围',
        type: 'textarea',
        value: defaultInstruction,
        placeholder: '可补充修复要求或限定需要修改的文档路径',
        group: 'primary',
      })
    } else if (entry.payload.op === 'startPrReview') {
      stepId = 'review'
      stepLabel = 'AI 代码检视 · 启动审批'
      const isAgentPr = Boolean(entry.payload.isAgentPr)
      const owners = Array.isArray(entry.payload.assignees)
        ? entry.payload.assignees.map(v => String(v ?? '').trim()).filter(Boolean)
        : []
      programVerdictLabel = isAgentPr
        ? `Issue 自动修复 PR 已分配责任人${owners.length ? `（@${owners.join(', @')}）` : ''}，建议开启 AI 代码检视`
        : `PR 已通过准入与规范检查并分配责任人${owners.length ? `（@${owners.join(', @')}）` : ''}，建议开启 AI 代码检视`
      defaultOutcome = 'start_ai_review'
      options = [
        {
          value: 'start_ai_review',
          label: '开启 AI 代码检视',
          shortLabel: '开启 AI 检视',
          description: isAgentPr
            ? '确认立即执行多专家 AI 增量代码检视，结果将知会维护者并支持决策是否启动 AI 更新代码'
            : '确认立即执行多专家 AI 增量代码检视，结果将直接知会提交者并继续接入 CI 门禁',
          recommendedByAi: true,
        },
        {
          value: 'skip_ai_review',
          label: '暂不开启·人工检视',
          shortLabel: '跳过 AI 检视',
          description: '跳过本次 AI 代码检视，转由责任人直接人工检视',
        },
      ]
    } else if (entry.payload.op === 'startPrAiCodeUpdate') {
      stepId = 'review'
      stepLabel = '代码检视整改 · 启动 AI 更新代码'
      const defaultInstruction = typeof entry.payload.instruction === 'string' ? entry.payload.instruction.trim() : ''
      const findingCount = typeof entry.payload.findingCount === 'number' ? entry.payload.findingCount : 0
      programVerdictLabel = findingCount > 0
        ? `Issue 自动修复 PR 代码检视产出 ${findingCount} 条意见，建议审批启动 AI 更新代码`
        : 'Issue 自动修复 PR 已完成代码检视，请决策是否启动 AI 按检视意见更新代码'
      defaultOutcome = 'start_ai_code_update'
      options = [
        {
          value: 'start_ai_code_update',
          label: '审批通过·启动 AI 更新代码',
          shortLabel: '启动 AI 更新',
          description: '唤醒修复 Worker 根据本次代码检视意见自动修改代码并推送更新提交至本 PR 分支',
          recommendedByAi: true,
        },
        {
          value: 'merge_pr_directly',
          label: '直接合入 PR',
          shortLabel: '直接合入 PR',
          description: '确认当前 PR 已满足合入条件，跳过 AI 代码更新并直接合入目标分支（合入后自动关闭关联 Issue）',
        },
        {
          value: 'skip_ai_code_update',
          label: '无需 AI 更新·人工处理',
          shortLabel: '暂不更新',
          description: '关闭本次 AI 整改提议，由责任人直接人工处理或稍后合入',
        },
      ]
      editableFields.push({
        key: 'note',
        label: 'AI 更新代码指引',
        type: 'textarea',
        value: defaultInstruction,
        placeholder: '可补充需要重点采纳或忽略的代码检视意见',
        group: 'primary',
      })
    } else if (scenario === 'reviewer_recommendation') {
      stepId = 'workflow-triage'
      const rawFailed = assigneeEntry?.payload.failedCandidates
      const failedCandidates = Array.isArray(rawFailed)
        ? rawFailed.map(v => String(v ?? '').trim()).filter(Boolean)
        : []
      const failureReason = typeof assigneeEntry?.payload.failureReason === 'string'
        ? assigneeEntry.payload.failureReason.trim()
        : ''
      const draftReason = typeof assigneeEntry?.payload.reason === 'string'
        ? assigneeEntry.payload.reason.trim()
        : ''
      const isTriageFailure = Boolean(failureReason || failedCandidates.length > 0 || /没有接受这次指派|不能分配|暂无法自指派|指派未生效/.test(draftReason))
      stepLabel = isTriageFailure ? '分诊指派失败 · 指定负责人' : '分诊与指派'
      programVerdictLabel = isTriageFailure
        ? (failedCandidates.length > 0
          ? `自动指派 ${failedCandidates.map(c => `@${c}`).join('、')} 失败，请指定其他负责人`
          : '未匹配到模块负责人，请手动指定负责人')
        : (assigneeLogin ? `建议指派 @${assigneeLogin}` : (parsedComment?.verdict || '发布分诊通知'))
      defaultOutcome = 'publish'
      options = [
        {
          value: 'publish',
          label: isTriageFailure ? '确认并指派负责人' : '确认指派',
          shortLabel: isTriageFailure ? '指派负责人' : '确认指派',
          description: isTriageFailure
            ? '将当前事项指派给下方指定的有效仓库负责人'
            : '按当前指派对象执行',
          recommendedByAi: true,
        },
      ]
      if (assigneeEntry) {
        editableFields.push({
          key: 'assigneeLogin',
          label: isTriageFailure ? '指定其他负责人' : '指派责任人',
          type: 'text',
          value: assigneeLogin,
          placeholder: '输入具备仓库权限的账号（不含 @）',
          group: 'primary',
        })
      }
      if (isTriageFailure) {
        const reasonLine = [
          draftReason || (failedCandidates.length > 0 ? `自动指派 ${failedCandidates.map(c => `@${c}`).join('、')} 未生效。` : '当前未匹配到可自动指派的负责人。'),
          failureReason ? `平台返回：${failureReason}` : '',
        ].filter(Boolean).join(' ')
        editableFields.push({
          key: 'note',
          label: '分诊失败说明 / 改派备注',
          type: 'textarea',
          value: reasonLine,
          placeholder: '可选：补充改派原因',
          group: 'advanced',
        })
      }
      pushStructuredCommentFields(isTriageFailure ? programVerdictLabel : (assigneeLogin ? `已指派 @${assigneeLogin}` : '分诊确认'))
    } else if (scenario === 'pr_incremental_review') {
      stepId = 'review'
      stepLabel = 'PR 代码评审'
      programVerdictLabel = `评审结论：${reviewEvent}`
      defaultOutcome = 'publish'
      options = [
        { value: 'publish', label: '发布评审意见', shortLabel: '发布评审', description: '按当前评审级别与意见发布并通知作者', recommendedByAi: true },
      ]
      if (reviewEntry) {
        editableFields.push({
          key: 'reviewEvent',
          label: '评审结论级别',
          type: 'select',
          value: reviewEvent,
          group: 'primary',
          options: [
            { value: 'COMMENT', label: 'COMMENT（评审意见）' },
            { value: 'REQUEST_CHANGES', label: 'REQUEST_CHANGES（要求修改）' },
            { value: 'APPROVE', label: 'APPROVE（通过）' },
          ],
        })
      }
      editableFields.push({ key: 'editedBody', label: '评审意见正文', type: 'textarea', value: cleanReviewBody || reviewBody, group: 'primary' })
    } else if (scenario === 'issue_auto_response') {
      const isLabelOnly = !commentEntry && Boolean(labelEntry)
      stepId = isLabelOnly ? 'issue-triage-label' : 'auto-responder'
      stepLabel = isLabelOnly ? 'Issue 自动打标' : '首响与有效性验证'
      programVerdictLabel = isLabelOnly
        ? `建议标签：${addLabels || '见下方'}`
        : (parsedComment?.verdict || '首响与归因分析')
      defaultOutcome = 'publish'
      options = [
        { value: 'publish', label: '认可并发布', shortLabel: '认可并发布', description: '回写当前结论/标签至原帖', recommendedByAi: true },
      ]
      pushStructuredCommentFields('有效性验证')
      if (labelEntry) {
        editableFields.push(
          { key: 'addLabels', label: '添加标签', type: 'text', value: addLabels, group: 'primary' },
          { key: 'removeLabels', label: '移除标签', type: 'text', value: removeLabels, group: 'primary' },
        )
      }
    } else if (scenario === 'pr_ci_diagnosis') {
      stepId = 'ci-doctor'
      stepLabel = 'CI 失败诊断'
      programVerdictLabel = parsedComment?.verdict || '已定位 CI 失败根因'
      defaultOutcome = 'publish'
      options = [
        { value: 'publish', label: '发布诊断建议', shortLabel: '发布诊断', description: '回写脱敏诊断与修复指引', recommendedByAi: true },
      ]
      pushStructuredCommentFields('CI 失败诊断')
    } else if (scenario === 'stale_lifecycle') {
      stepId = 'stale-lifecycle'
      stepLabel = '陈旧单治理'
      programVerdictLabel = closeEntry ? '长期无响应·建议关闭' : '建议发送陈旧提醒'
      defaultOutcome = 'publish'
      options = [
        { value: 'publish', label: '认可并执行', shortLabel: '认可执行', description: '按建议提醒或关闭', recommendedByAi: true },
        { value: 'keep_open', label: '保持活跃', shortLabel: '保持活跃', description: '移除 stale 标签不关闭', unblocksFlow: true },
      ]
      pushStructuredCommentFields('陈旧治理')
    } else {
      if (assigneeEntry) editableFields.push({ key: 'assigneeLogin', label: '指派责任人', type: 'text', value: assigneeLogin, group: 'primary' })
      pushStructuredCommentFields()
      if (labelEntry) {
        editableFields.push(
          { key: 'addLabels', label: '添加标签', type: 'text', value: addLabels, group: 'primary' },
          { key: 'removeLabels', label: '移除标签', type: 'text', value: removeLabels, group: 'primary' },
        )
      }
    }

    if (!editableFields.some(f => f.key === 'note')) {
      editableFields.push({ key: 'note', label: '维护者备注（选填，仅写入内部审计回执）', type: 'text', value: '', placeholder: '可选备注', group: 'advanced' })
    }

    return {
      target: {
        repository: this.host.repository,
        source: rawSource,
        kind: isPull ? 'pr' : 'issue',
        ...(num ? { number: num } : {}),
        ...(indexedItem?.title ? { title: indexedItem.title } : {}),
        ...(indexedItem?.author ? { author: indexedItem.author } : {}),
        ...(indexedItem?.labels ? { labels: indexedItem.labels } : {}),
        stage: indexedItem ? effectiveItemStage(indexedItem) : isPull ? 'P0' : 'I0',
      },
      analysis: {
        stepId,
        stepLabel,
        ...(scenario ? { scenarioId: scenario } : {}),
        egressMode,
        programVerdictLabel,
        actionSummary,
        siblingDraftCount: allEntries.length,
        ...(parsedComment ? {
          parsedConclusion: {
            ...(parsedComment.heading ? { heading: parsedComment.heading } : {}),
            ...(parsedComment.checkName ? { checkName: parsedComment.checkName } : {}),
            ...(parsedComment.verdict ? { verdict: parsedComment.verdict } : {}),
            ...(parsedComment.reason ? { reason: parsedComment.reason } : {}),
            ...(parsedComment.nextStep ? { nextStep: parsedComment.nextStep } : {}),
            hasDetailsTemplate: parsedComment.hasDetailsTemplate,
          },
        } : {}),
        ...(reviewLineComments.length > 0 ? { reviewLineComments } : {}),
      },
      decisionForm: {
        defaultOutcome,
        options,
        editableFields,
      },
      metadata: {
        actionId: entry.actionId,
        draftKind: entry.kind,
        routedMaintainers: entry.routedMaintainers,
        createdAt: entry.createdAt,
      },
    }
  }

  private async buildHeldDraftCard(
    entry: DraftHeldEntry,
    compiled: CompiledPolicy,
    siblings: readonly DraftHeldEntry[] = [],
  ): Promise<MaintainerInboxCard> {
    const num = entry.targetNumber ?? 0
    const isPull = Boolean(entry.isPull)
    const isCommentDraft = entry.kind === 'post_comment' && entry.payload.op !== 'updateComment' && entry.payload.op !== 'startPrReview'
    const bodyText = isCommentDraft && typeof entry.payload.body === 'string'
      ? entry.payload.body
      : (typeof entry.payload.body === 'string' && entry.payload.op === 'updateComment'
        ? entry.payload.body
        : this.formatNonCommentDraftSummary(entry))

    const targetCtx = num ? await this.resolveTargetContext([num], isPull) : { changedPaths: [] as readonly string[] }
    const indexedItem = num
      ? this.host.listIndexedItems().find(i => i.number === num && (i.kind === 'pr') === isPull)
      : undefined
    const strictCase = compiled.admission.sigRoster?.strictCaseGitcodeId ?? true
    const pairedCoReviewers: string[] = []

    if (targetCtx.changedPaths.length > 0) {
      for (const cand of compiled.admission.candidateCommitters) {
        const mentorPaired = entry.routedMaintainers.some(m => matchesLogin(m, cand.mentor, strictCase))
        const pathsCovered = targetCtx.changedPaths.every(p => matchesAnyGlob(cand.paths, p))
        if (mentorPaired && pathsCovered) {
          pairedCoReviewers.push(cand.gitcodeId)
        }
      }
    }

    const communityTargetRef = num ? formatCommunityTargetRef(isPull ? 'pr' : 'issue', num) : undefined
    const effectiveGoalTicketId = targetCtx.goalTicketId ?? communityTargetRef
    const frozen = Boolean(
      (targetCtx.goalTicketId && this.host.hub.writeLeases.isTicketFrozen(targetCtx.goalTicketId))
      || (communityTargetRef && this.host.hub.writeLeases.isTicketFrozen(communityTargetRef)),
    )
    const structuredReview = this.buildStructuredDraftReview(entry, siblings, compiled, indexedItem)

    const draftOpForStage = typeof entry.payload?.op === 'string' ? entry.payload.op : undefined
    const effectiveCardStage = (draftOpForStage === 'startPrReview' || draftOpForStage === 'startPrAiCodeUpdate')
      ? 'P5'
      : draftOpForStage === 'startAssistedFix'
        ? 'I2'
        : (indexedItem ? effectiveItemStage(indexedItem) : isPull ? 'P0' : 'I0')

    return {
      cardId: `DRAFT-${entry.actionId}`,
      category: 'held_draft',
      priority: entry.scenarioId === 'pr_ci_diagnosis' ? 'P1' : 'P2',
      stage: effectiveCardStage,
      title: `${structuredReview.analysis.stepLabel} → ${isPull ? 'PR' : 'Issue'} #${num}${indexedItem?.title ? `：${indexedItem.title}` : ''}`,
      rawEventsCondensed: 1 + siblings.length,
      savedDownstreamRuns: 1 + siblings.length,
      savedNpuJobs: isPull ? 1 : 0,
      summary: `${structuredReview.analysis.programVerdictLabel} · 拟执行：${structuredReview.analysis.actionSummary}。请核对或修改下方决策项并提交最终评审结论。`,
      targetNumbers: num ? [num] : [],
      ...(effectiveGoalTicketId ? { goalTicketId: effectiveGoalTicketId } : {}),
      routedMaintainers: entry.routedMaintainers,
      pairedCoReviewers,
      authorityStatus: frozen ? 'Taken_Over_By_Human' : 'Hypothesis_Pending_Human_Decision',
      heldDraft: {
        actionId: entry.actionId,
        kind: entry.kind,
        ...(entry.scenarioId ? { scenarioId: entry.scenarioId } : {}),
        ...(entry.targetNumber !== undefined ? { targetNumber: entry.targetNumber } : {}),
        ...(entry.isPull !== undefined ? { isPull: entry.isPull } : {}),
        proposedBody: bodyText,
        createdAt: entry.createdAt,
        structuredReview,
      },
      availableActions: frozen ? [] : ['approve_draft', 'discard_draft'],
    }
  }

  async getMaintainerInbox(token: string | undefined, options: { summaryOnly?: boolean } = {}): Promise<MaintainerInboxView> {
    const viewer = await this.authenticate(token)
    this.assertCanViewMaintainerInbox(viewer)
    await this.host.syncLiveStates?.()

    const compiled = this.host.hub.currentPolicy()
    const strictCase = compiled.admission.sigRoster?.strictCaseGitcodeId ?? true
    const maxPending = compiled.egress.attention.maxPendingPerMaintainer
    const fallbacks = compiled.egress.attention.moduleFallbacks['*'] ?? []

    // Consolidate sibling drafts for the exact same (targetNumber, isPull, scenarioId) into one structured review card
    // (preferring `post_comment` / `publishReview` as primary and surfacing companion labels/close actions in the same form).
    const groupedDrafts = new Map<string, DraftHeldEntry[]>()
    for (const raw of this.host.gatedForge.draftQueue) {
      const d = projectedDraft(raw)
      const groupKey = d.payload?.op === 'startAssistedFix' && d.targetNumber !== undefined
        ? `issue:${d.targetNumber}:assisted_fix`
        : d.payload?.op === 'startPrReview' && d.targetNumber !== undefined
          ? `pr:${d.targetNumber}:start_pr_review`
          : d.payload?.op === 'startPrAiCodeUpdate' && d.targetNumber !== undefined
            ? `pr:${d.targetNumber}:start_pr_ai_update`
            : (d.targetNumber !== undefined && d.scenarioId)
              ? `${d.isPull ? 'pr' : 'issue'}:${d.targetNumber}:${d.scenarioId}`
              : `single:${d.actionId}`
      const bucket = groupedDrafts.get(groupKey)
      if (bucket) bucket.push(d)
      else groupedDrafts.set(groupKey, [d])
    }
    const assignmentNoticeAlreadyDone = (entry: DraftHeldEntry): boolean => {
      if (entry.scenarioId !== 'reviewer_recommendation' || entry.kind === 'assign_reviewer' || entry.payload.op === 'addAssignee') return false
      const body = typeof entry.payload.body === 'string' ? entry.payload.body : ''
      if (!/已指定|已指派/.test(body)) return false
      const item = this.host.listIndexedItems().find(i => i.number === entry.targetNumber && (i.kind === 'pr') === Boolean(entry.isPull))
      const mentions = [...body.matchAll(/@([A-Za-z0-9][A-Za-z0-9._-]*)/g)].map(match => match[1]!.toLowerCase())
      return Boolean(item && mentions.length > 0 && mentions.every(name => item.assignees.some(assignee => assignee.toLowerCase() === name)))
    }
    const heldDraftCards = await Promise.all(
      [...groupedDrafts.values()].flatMap(bucket => {
        if (bucket.every(assignmentNoticeAlreadyDone)) return []
        const primary = bucket.find(d => d.kind === 'post_comment')
          ?? bucket.find(d => d.payload.op === 'publishReview')
          ?? bucket[0]!
        const siblings = bucket.filter(d => d.actionId !== primary.actionId)
        return [this.buildHeldDraftCard(primary, compiled, siblings)]
      }),
    )
    const staticCards = await this.host.getStaticMaintainerCards()
    let combined: MaintainerInboxCard[] = [...heldDraftCards, ...staticCards]

    const repositoryPendingCards = combined.filter(c => c.authorityStatus === 'Hypothesis_Pending_Human_Decision')

    // Candidate Committer strictly sees ONLY cards within active observation paths AND paired with their mentor!
    const indexedAll = this.host.listIndexedItems()
    const isAssignedToViewer = (kind: 'issue' | 'pr', nums: readonly number[]): boolean => {
      for (const n of nums) {
        const it = indexedAll.find(i => i.kind === kind && i.number === n)
        if (it && it.assignees.some(a => matchesLogin(a, viewer.login, strictCase))) return true
      }
      return false
    }

    const isCandidateObserver = viewer.role === 'contributor' && Boolean(viewer.candidateObservation)

    if (isCandidateObserver) {
      const obs = viewer.candidateObservation
      if (!obs) {
        combined = []
      } else {
        const filtered: MaintainerInboxCard[] = []
        for (const card of combined) {
          const isPairedToViewer = card.pairedCoReviewers.some(c => matchesLogin(c, viewer.login, strictCase))
          const hasPairedMentor = card.routedMaintainers.some(m => matchesLogin(m, obs.mentor, strictCase))
          if (!isPairedToViewer || !hasPairedMentor) continue

          const isPull = card.category === 'competing_pr_selection' || Boolean(card.heldDraft?.isPull)
          const targetCtx = await this.resolveTargetContext(card.targetNumbers, isPull ? true : undefined)
          if (targetCtx.changedPaths.length === 0) continue
          if (!targetCtx.changedPaths.every(p => matchesAnyGlob(obs.paths, p))) continue

          // Strip all write actions and omit internal trust/triage dossiers (`authorProfile`, `cannTrustAdvisory`, `cannTriageAdvisory`)
          const { cannTrustAdvisory: _omittedTrust, cannTriageAdvisory: _omittedTriage, authorProfile: _omittedProfile, ...restCard } = card
          void _omittedTrust
          void _omittedTriage
          void _omittedProfile
          filtered.push({
            ...restCard,
            scopeAccess: 'out_of_scope_readonly',
            routingBucket: 'assigned_to_me',
            availableActions: [],
          })
        }
        combined = filtered
      }
    } else if (viewer.role === 'committer' && !(viewer.committerScope === 'repo_wide' || this.isRepoWideCommitter(viewer.login, compiled))) {
      // Path-scoped Committer (`entry_configs` / subdirectory OWNERS): align visible actions with exact directory scope
      const scopedCards: MaintainerInboxCard[] = []
      const ownedDirs = this.collectCommitterOwnedDirs(viewer.login, compiled)
      for (const card of combined) {
        const isPull = card.category === 'competing_pr_selection' || Boolean(card.heldDraft?.isPull)
        const isRoutedIssueTriageOrFix = !isPull
          && Boolean(card.heldDraft)
          && card.routedMaintainers.some(m => matchesLogin(m, viewer.login, strictCase))
        const isRoutedPrOwnerProposal = isPull
          && Boolean(card.heldDraft)
          && (card.heldDraft?.actionId.startsWith('draft_pr_review_') || card.heldDraft?.actionId.startsWith('draft_pr_ai_update_'))
          && (card.routedMaintainers.some(m => matchesLogin(m, viewer.login, strictCase)) || isAssignedToViewer('pr', card.targetNumbers))
        const targetCtx = await this.resolveTargetContext(card.targetNumbers, isPull ? true : undefined)
        const inOwnedScope = isRoutedIssueTriageOrFix || isRoutedPrOwnerProposal || (ownedDirs.length > 0
          && targetCtx.changedPaths.length > 0
          && targetCtx.changedPaths.every(filePath => {
            const nearest = resolveOwnersForFile(filePath, compiled.admission.ownersMap)
            return Boolean(
              nearest.matchedDir !== undefined
              && nearest.matchedDir !== ''
              && nearest.owners.some(o => matchesLogin(o, viewer.login, strictCase)),
            )
          }))
        if (inOwnedScope) {
          scopedCards.push({
            ...card,
            scopeAccess: 'authorized',
            routingBucket: 'assigned_to_me',
          })
        } else {
          scopedCards.push({
            ...card,
            scopeAccess: 'out_of_scope_readonly',
            routingBucket: 'out_of_scope',
            availableActions: [],
          })
        }
      }
      combined = scopedCards
    } else {
      // SIG Maintainer OR Whole-Repository Committer (`repositories[repo].committers`): bucket into `assigned_to_me` vs `repo_pool`
      combined = combined.map(card => {
        const isPull = card.category === 'competing_pr_selection' || Boolean(card.heldDraft?.isPull)
        const kind: 'issue' | 'pr' = isPull ? 'pr' : 'issue'
        const directlyRouted = card.routedMaintainers.some(m => matchesLogin(m, viewer.login, strictCase))
          || isAssignedToViewer(kind, card.targetNumbers)
        return {
          ...card,
          scopeAccess: 'authorized' as const,
          routingBucket: directlyRouted ? 'assigned_to_me' as const : 'repo_pool' as const,
        }
      })
    }

    const bucketOrder: Record<NonNullable<MaintainerInboxCard['routingBucket']>, number> = {
      assigned_to_me: 0,
      repo_pool: 1,
      out_of_scope: 2,
    }
    combined.sort((a, b) => {
      const ba = bucketOrder[a.routingBucket ?? 'repo_pool']
      const bb = bucketOrder[b.routingBucket ?? 'repo_pool']
      if (ba !== bb) return ba - bb
      return 0
    })

    const actionableCards = combined.filter(c => c.scopeAccess !== 'out_of_scope_readonly' || isCandidateObserver)
    const unresolvedCards = actionableCards.filter(c => c.authorityStatus === 'Hypothesis_Pending_Human_Decision')
    const assignedToMeCount = unresolvedCards.filter(c => c.routingBucket === 'assigned_to_me').length
    const repoPoolCount = unresolvedCards.filter(c => c.routingBucket === 'repo_pool').length
    const outOfScopeCount = combined.filter(c => c.routingBucket === 'out_of_scope').length
    const viewerPersonalPending = assignedToMeCount > 0 ? assignedToMeCount : unresolvedCards.length
    // Maintainer approval quota checks & overflow alerts are disabled.
    const quotaBoundedCards = combined
    const rawTotal = combined.reduce((acc, c) => acc + c.rawEventsCondensed, 0)
    const reductionPct = rawTotal > 0
      ? Math.max(0, Math.round(((rawTotal - unresolvedCards.length) / rawTotal) * 1000) / 10)
      : 0

    const visibleTicketIds = new Set(combined.map(c => c.goalTicketId).filter((id): id is string => Boolean(id)))
    const visibleCardIds = new Set(combined.map(c => c.cardId))
    const visibleExactTargetRefs = new Set<string>()
    for (const c of combined) {
      const isPull = c.category === 'competing_pr_selection'
        || (c.category === 'held_draft' && Boolean(c.heldDraft?.isPull))
      const prefix = isPull ? 'PR' : 'Issue'
      for (const num of c.targetNumbers) {
        visibleExactTargetRefs.add(`${prefix}#${num}`)
      }
    }

    const activeTakeoversMap = new Map<string, MaintainerInboxView['activeTakeovers'][number]>()
    const addActiveTakeover = (session: MaintainerInboxView['activeTakeovers'][number] | undefined): void => {
      if (!session) return
      if (isCandidateObserver && !visibleTicketIds.has(session.ticketId)) return
      if (!activeTakeoversMap.has(session.ticketId)) {
        activeTakeoversMap.set(session.ticketId, session)
      }
    }
    if (this.host.listActiveTakeovers) {
      for (const session of this.host.listActiveTakeovers()) {
        addActiveTakeover(session)
      }
    }
    for (const ticket of this.host.listOpenGoalTickets()) {
      if (isCandidateObserver && !visibleTicketIds.has(ticket.ticketId)) continue
      addActiveTakeover(this.host.hub.writeLeases.takeoverStatus(ticket.ticketId))
    }
    for (const tid of visibleTicketIds) {
      addActiveTakeover(this.host.hub.writeLeases.takeoverStatus(tid))
    }
    const activeTakeovers = [...activeTakeoversMap.values()]

    const matchesVisibleCandidateReceipt = (targetRef: string | undefined): boolean => {
      if (typeof targetRef !== 'string') return false
      const trimmed = targetRef.trim()
      if (visibleTicketIds.has(trimmed) || visibleCardIds.has(trimmed)) return true
      const parenId = /\(([^)]+)\)\s*$/.exec(trimmed)?.[1]?.trim()
      if (parenId && (visibleCardIds.has(parenId) || visibleTicketIds.has(parenId))) return true
      const exactItem = /^(PR|Issue)#(\d+)(?!\d)/.exec(trimmed)
      if (exactItem && visibleExactTargetRefs.has(`${exactItem[1]}#${exactItem[2]}`)) return true
      return false
    }

    const allReceipts = this.host.listAuditReceipts()
    const recentAuditReceipts = (isCandidateObserver
      ? allReceipts.filter(r => matchesVisibleCandidateReceipt(r.targetRef))
      : allReceipts
    ).slice(0, 15)

    // Maintainer approval quota enforcement & overflow notifications are disabled.
    const saturatedMaintainers: string[] = []
    const overflowDetected = false

    const notifications = await this.buildRoleNotificationsForViewer(viewer, {
      compiled,
      visibleCards: quotaBoundedCards,
      activeTakeovers,
      recentAuditReceipts,
      quotaContext: {
        quotaSaturated: false,
        fallbackMaintainers: fallbacks,
        repoPoolCount,
        maxPendingPerMaintainer: maxPending,
        saturatedMaintainers,
        overflowDetected,
      },
    })

    const acknowledgedNotificationIds = this.host.listAckedNotificationIds?.(viewer.login) ?? []

    const enrichedCards: MaintainerInboxCard[] = await Promise.all(quotaBoundedCards.map(async (card) => {
      // Strictly strip internal developer profile, trust & triage load dossiers from candidate observers & out_of_scope_readonly cards (`SA-COMP-05`)
      if (options.summaryOnly || isCandidateObserver || card.scopeAccess === 'out_of_scope_readonly') {
        if (!card.authorProfile && !card.cannTrustAdvisory && !card.cannTriageAdvisory) return card
        const { authorProfile: _ap, cannTrustAdvisory: _ct, cannTriageAdvisory: _tr, ...clean } = card
        void _ap
        void _ct
        void _tr
        return clean
      }
      if (card.authorityStatus !== 'Hypothesis_Pending_Human_Decision' || !this.host.enrichDecisionCardProfiles) {
        return card
      }
      const isPull = card.category === 'competing_pr_selection' || Boolean(card.heldDraft?.isPull)
      const num = card.heldDraft?.targetNumber ?? card.targetNumbers[0]
      if (num === undefined) return card
      const matchedItem = indexedAll.find(i => i.kind === (isPull ? 'pr' : 'issue') && i.number === num)
      const author = card.heldDraft?.structuredReview?.target.author || matchedItem?.author
      const includeTriage = isPull
        || card.heldDraft?.scenarioId === 'reviewer_recommendation'
      try {
        const enriched = await this.host.enrichDecisionCardProfiles({
          card,
          kind: isPull ? 'pr' : 'issue',
          number: num,
          ...(author ? { author } : {}),
          ...(matchedItem?.title ? { title: matchedItem.title } : {}),
          ...(matchedItem?.body ? { body: matchedItem.body } : {}),
          ...(matchedItem?.labels ? { labels: matchedItem.labels } : {}),
          ...(matchedItem?.changedPaths ? { changedPaths: matchedItem.changedPaths } : {}),
          ...(matchedItem?.updatedAt ? { updatedAt: matchedItem.updatedAt } : {}),
          includeTriage,
        })
        return {
          ...card,
          ...(enriched.authorProfile ? { authorProfile: enriched.authorProfile } : {}),
          ...(enriched.cannTrustAdvisory ? { cannTrustAdvisory: enriched.cannTrustAdvisory } : {}),
          ...(enriched.cannTriageAdvisory ? { cannTriageAdvisory: enriched.cannTriageAdvisory } : {}),
        }
      } catch {
        return card
      }
    }))

    return {
      repository: this.host.repository,
      platform: this.host.platform,
      viewer,
      attentionQuota: {
        maxPendingPerMaintainer: maxPending,
        currentPendingForViewer: viewerPersonalPending,
        quotaSaturated: false,
        fallbackMaintainers: fallbacks,
        rawIncomingLastHour: rawTotal,
        condensedActionableCards: unresolvedCards.length,
        assignedToMeCount,
        repoPoolCount,
        outOfScopeCount,
        attentionReductionRatio: `${rawTotal} 条原始事件 → ${unresolvedCards.length} 张待决卡（降噪 ${reductionPct}%）`,
      },
      cards: enrichedCards,
      notifications,
      acknowledgedNotificationIds,
      activeTakeovers,
      recentAuditReceipts,
    }
  }

  /**
   * Proactive role-scoped notification feed (`动态知会`) for ALL roles (Maintainer, Committer, Candidate, Contributor).
   * Covers assignments (`assigned_to_me`), co-review pairing, contributor appeals, PR review conclusions, check remediations,
   * author triage updates, CI failure alerts, gate unblocks, lifecycle closes/merges, peer governance sync, and Admin read-only ops alerts.
   */
  async getRoleNotifications(token: string | undefined): Promise<RoleNotificationFeed> {
    const viewer = await this.authenticate(token)
    await this.host.syncLiveStates?.()
    const compiled = this.host.hub.currentPolicy()
    const isMaintRole = viewer.capabilities.canViewMaintainerInbox
    let acknowledgedIds = this.host.listAckedNotificationIds?.(viewer.login) ?? []
    let visibleCards: readonly MaintainerInboxCard[] = []
    let activeTakeovers: MaintainerInboxView['activeTakeovers'] = []
    let recentAuditReceipts: readonly OutboundGovernanceReceipt[] = []
    if (isMaintRole) {
      const inbox = await this.getMaintainerInbox(token, { summaryOnly: true })
      const items = inbox.notifications ?? []
      acknowledgedIds = inbox.acknowledgedNotificationIds ?? acknowledgedIds
      return {
        repository: this.host.repository,
        viewer,
        totalCount: items.length,
        actionNeededCount: items.filter(n => n.severity === 'action_needed').length,
        urgentPopupCount: items.filter(n => n.deliveryLevel === 'urgent_popup' && !acknowledgedIds.includes(n.notificationId)).length,
        unreadDotCount: items.filter(n => n.deliveryLevel === 'unread_dot' && !acknowledgedIds.includes(n.notificationId)).length,
        acknowledgedIds: inbox.acknowledgedNotificationIds ?? acknowledgedIds,
        items,
      }
    }
    const items = await this.buildRoleNotificationsForViewer(viewer, {
      compiled,
      visibleCards,
      activeTakeovers,
      recentAuditReceipts,
    })
    return {
      repository: this.host.repository,
      platform: this.host.platform,
      viewer,
      totalCount: items.length,
      actionNeededCount: items.filter(n => n.severity === 'action_needed').length,
      urgentPopupCount: items.filter(n => n.deliveryLevel === 'urgent_popup' && !acknowledgedIds.includes(n.notificationId)).length,
      unreadDotCount: items.filter(n => n.deliveryLevel === 'unread_dot' && !acknowledgedIds.includes(n.notificationId)).length,
      acknowledgedIds,
      items,
    }
  }

  /** Persists cross-device read acknowledgements for the authenticated user's notifications. */
  async ackRoleNotifications(
    token: string | undefined,
    notificationIds: readonly string[],
  ): Promise<{ readonly ok: true; readonly acknowledgedIds: readonly string[] }> {
    const viewer = await this.authenticate(token)
    const clean = notificationIds.map(id => String(id ?? '').trim()).filter(Boolean).slice(0, 200)
    if (clean.length > 0) {
      this.host.ackNotifications?.(viewer.login, clean)
    }
    return {
      ok: true,
      acknowledgedIds: this.host.listAckedNotificationIds?.(viewer.login) ?? clean,
    }
  }

  /**
   * Contributor structured appeal submission (`community_submit_appeal` / `POST /gateway/api/contributor/appeals`).
   * Routes a sanitized counter-example appeal directly into Maintainer「待决审批」(`CARD-APPEAL-*`) &「动态知会」.
   */
  async submitContributorAppeal(
    token: string | undefined,
    params: {
      readonly kind: 'issue' | 'pr'
      readonly number: number
      readonly reason: string
      readonly counterExample?: string
    },
  ): Promise<{
    readonly ok: true
    readonly appeal: ContributorAppealRecord
    readonly message: string
  }> {
    const viewer = await this.authenticate(token)
    await this.host.syncLiveStates?.()
    const num = Number(params.number)
    if (!Number.isInteger(num) || num <= 0) {
      throw new GatewayDomainError(400, 'INVALID_APPEAL_TARGET', '请提供有效的 Issue / PR 编号。')
    }
    const reason = (params.reason ?? '').trim()
    const counterExample = (params.counterExample ?? '').trim()
    if (reason.length < 6) {
      throw new GatewayDomainError(400, 'APPEAL_REASON_TOO_SHORT', '请至少填写 6 个字符的复议理由或独立根因说明。')
    }
    const secretHits = [
      ...scanTextForSecrets(reason, 'BODY_SECRET'),
      ...(counterExample ? scanTextForSecrets(counterExample, 'BODY_SECRET') : []),
    ]
    if (secretHits.length > 0) {
      throw new GatewayDomainError(400, 'APPEAL_CONTAINS_SECRET', '复议内容疑似包含敏感密钥或 Token，请移除后再提交。')
    }

    const compiled = this.host.hub.currentPolicy()
    const strictCase = compiled.admission.sigRoster?.strictCaseGitcodeId ?? true
    const targetItem = this.host.listIndexedItems().find(i => i.kind === params.kind && i.number === num)
    if (!targetItem) {
      throw new GatewayDomainError(404, 'APPEAL_TARGET_NOT_FOUND', `未在当前仓库找到 ${params.kind === 'pr' ? 'PR' : 'Issue'} #${num}。`)
    }
    if (targetItem.state !== 'open') {
      throw new GatewayDomainError(409, 'APPEAL_TARGET_CLOSED', `${params.kind === 'pr' ? 'PR' : 'Issue'} #${num} 当前状态为 ${targetItem.state}，已关闭/合入的工单无需复议。`)
    }
    const isAuthor = matchesLogin(targetItem.author, viewer.login, strictCase)
    if (!isAuthor && viewer.role !== 'maintainer') {
      throw new GatewayDomainError(403, 'APPEAL_AUTHOR_REQUIRED', `仅原帖作者 @${targetItem.author} 或仓级维护者可对 #${num} 提交复议。`)
    }

    const lowerLabels = targetItem.labels.map(l => l.toLowerCase())
    const isGuard = lowerLabels.includes('needs-human-review')
    const isDup = lowerLabels.includes('duplicate')
    const isCheckFailed = lowerLabels.includes('issue-check-failed') || lowerLabels.includes('pr-check-failed')
    if (!isGuard && !isDup && !isCheckFailed) {
      throw new GatewayDomainError(
        409,
        'APPEAL_NOT_NEEDED',
        `${params.kind === 'pr' ? 'PR' : 'Issue'} #${num} 当前未被风控隔离、查重或规范拦截，无需提交复议。`,
      )
    }

    // No await between the pending check and save: duplicate submissions share one pending appeal.
    const pending = this.host.listAppeals?.('pending').find(a => a.repository === this.host.repository && a.kind === params.kind && a.number === num)
    if (pending) return { ok: true, appeal: pending, message: '该事项已有待审复议，请等待维护者处理。' }

    const appealType: ContributorAppealRecord['appealType'] = isGuard
      ? 'guard_override'
      : isDup
        ? 'dedup_override'
        : 'check_recheck'
    const nowIso = new Date().toISOString()
    const appeal: ContributorAppealRecord = {
      appealId: `APPEAL-${params.kind.toUpperCase()}-${num}-${randomUUID()}`,
      repository: this.host.repository,
      kind: params.kind,
      number: num,
      appealType,
      authorLogin: viewer.login,
      reason: redactDiagnosticText(reason, 360),
      ...(counterExample ? { counterExample: redactDiagnosticText(counterExample, 360) } : {}),
      status: 'pending',
      createdAt: nowIso,
    }
    this.host.saveAppeal?.(appeal)

    this.recordReceipt({
      viewer,
      action: 'submit_contributor_appeal',
      targetRef: `${params.kind === 'pr' ? 'PR' : 'Issue'}#${num} (${appeal.appealId})`,
      gateVerdict: 'PENDING_MAINTAINER_REVIEW',
      trace: {
        snapshotId: compiled.snapshot.snapshotId,
        evaluatedDomainHash: compiled.snapshot.domains.egress,
        baselineCommitSha: compiled.snapshot.baselineCommitSha,
        gate: 'G3_EGRESS',
        effectiveMode: 'draft',
        circuitTripped: false,
        reasonCode: 'CONTRIBUTOR_APPEAL_SUBMITTED',
      },
      platformNote: `作者 @${viewer.login} 已对 ${params.kind === 'pr' ? 'PR' : 'Issue'} #${num} 提交结构化复议（${appealType}），已推送至维护者待决审批队列。`,
    })

    return {
      ok: true,
      appeal,
      message: `已提交 ${params.kind === 'pr' ? 'PR' : 'Issue'} #${num} 的结构化复议申诉，维护者将在「待决审批」与「动态知会」中第一时间收到并核验放行。`,
    }
  }

  private async buildRoleNotificationsForViewer(
    viewer: ResolvedCommunityIdentity,
    ctx: {
      readonly compiled: CompiledPolicy
      readonly visibleCards: readonly MaintainerInboxCard[]
      readonly activeTakeovers: MaintainerInboxView['activeTakeovers']
      readonly recentAuditReceipts: readonly OutboundGovernanceReceipt[]
      readonly quotaContext?: {
        readonly quotaSaturated: boolean
        readonly fallbackMaintainers: readonly string[]
        readonly repoPoolCount: number
        readonly maxPendingPerMaintainer: number
        readonly saturatedMaintainers: readonly string[]
        readonly overflowDetected: boolean
      }
    },
  ): Promise<readonly RoleNotificationItem[]> {
    const repo = this.host.repository
    const strictCase = ctx.compiled.admission.sigRoster?.strictCaseGitcodeId ?? true
    // Reading the author's statuses may refresh the live platform overlay.
    const myStatuses = await this.host.getContributorStatuses(viewer.login)
    const issueLabels = issueCheckLabels(this.host.getPrecheckRules?.())
    const indexed = this.host.listIndexedItems()
    const indexedMap = new Map(indexed.map(i => [`${i.kind}:${i.number}`, i]))
    const approvedAssignments = this.host.listApprovedAssignments?.() ?? []
    const confirmedDecisions = this.host.listConfirmedDecisions()
    const collabSignals = this.host.listCollaborationSignals?.() ?? []
    const collabSignalMap = new Map(collabSignals.map(s => [`${s.kind}:${s.number}`, s]))
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()

    const byId = new Map<string, RoleNotificationItem>()
    const inferActionIntent = (
      item: Omit<RoleNotificationItem, 'deliveryLevel'> & { deliveryLevel?: RoleNotificationItem['deliveryLevel'] },
    ): RoleNotificationActionIntent => {
      if (item.actionIntent) return item.actionIntent
      if (
        item.category === 'pr_ready_to_merge'
        || item.category === 'author_updated_ready_for_rereview'
        || item.category === 'quota_overflow_reroute'
        || (item.category === 'ops_health_alert' && item.severity === 'action_needed')
        || (item.category === 'contributor_appeal' && item.severity === 'action_needed')
        || (item.category === 'sla_timeout_escalation' && item.notificationId.startsWith('sla-draft:'))
        || (item.category === 'assigned_to_me' && viewer.capabilities.canViewMaintainerInbox && !viewer.candidateObservation)
        || (item.category === 'direct_mention_reply' && viewer.capabilities.canViewMaintainerInbox && !viewer.candidateObservation)
      ) {
        return 'decision'
      }
      if (
        item.category === 'ci_failure_alert'
        || item.category === 'pr_merge_conflict'
        || item.category === 'check_remediation_required'
        || item.category === 'direct_mention_reply'
        || item.category === 'assigned_to_me'
        || (item.category === 'pr_review_feedback' && item.severity === 'action_needed')
        || (item.category === 'sla_timeout_escalation' && item.notificationId.startsWith('sla-author:'))
        || (item.category === 'appeal_resolved' && item.severity !== 'success')
      ) {
        return 'modify'
      }
      return 'fyi'
    }
    const pushNotice = (item: Omit<RoleNotificationItem, 'deliveryLevel'> & { deliveryLevel?: RoleNotificationItem['deliveryLevel'] }): void => {
      const maintUrgent = ['sla_timeout_escalation', 'quota_overflow_reroute', 'direct_mention_reply']
      const authorUrgent = ['ci_failure_alert', 'pr_merge_conflict', 'check_remediation_required', 'sla_timeout_escalation', 'direct_mention_reply']
      const urgent = (viewer.capabilities.canViewMaintainerInbox && !viewer.candidateObservation && maintUrgent.includes(item.category))
        || (item.category === 'contributor_appeal' && item.severity === 'action_needed')
        || authorUrgent.includes(item.category)
        || (item.category === 'pr_review_feedback' && item.severity === 'action_needed')
        || (item.category === 'ops_health_alert' && item.severity === 'action_needed')
      const deliveryLevel = item.deliveryLevel ?? (urgent ? 'urgent_popup' : 'unread_dot')
      const actionIntent = inferActionIntent(item)
      if (!byId.has(item.notificationId)) {
        const { recommendedAction, ...rest } = item
        byId.set(item.notificationId, {
          ...rest,
          ...(actionIntent !== 'fyi' && recommendedAction ? { recommendedAction } : {}),
          ...(item.platform ? {} : { platform: this.host.platform }),
          deliveryLevel,
          actionIntent,
        })
      }
    }

    // Only the current platform roster establishes responsibility. An unconfirmed
    // internal handoff may warrant an FYI but cannot qualify anyone for reviewer alerts.
    const pendingAssignments = new Map<string, {
      kind: 'issue' | 'pr'; number: number; login: string; at: string
    }>()
    const recordPending = (kind: 'issue' | 'pr', number: number, login: string, at: string) => {
      const key = `${kind}:${number}`
      const item = indexedMap.get(key)
      if (item && (item.state !== 'open' || item.assignees.length > 0)) return
      // A later platform update with no owners supersedes an older handoff.
      if (item && (!parseTimestampMs(item.updatedAt) || parseTimestampMs(at) <= parseTimestampMs(item.updatedAt))) return
      const prior = pendingAssignments.get(key)
      if (!prior || parseTimestampMs(at) >= parseTimestampMs(prior.at)) {
        pendingAssignments.set(key, { kind, number, login: login.trim(), at })
      }
    }
    for (const asg of approvedAssignments) {
      if (asg.source !== 'approved_draft') continue
      recordPending(asg.kind, asg.number, asg.assigneeLogin, asg.assignedAt)
    }
    for (const dec of confirmedDecisions) {
      if (dec.kind !== 'triage_assignment' && dec.kind !== 'competing_pr_selection') continue
      const kind = dec.targetKind ?? (dec.kind === 'competing_pr_selection' ? 'pr' : 'issue')
      // Older PR decisions also included a non-voting observer after the primary reviewer.
      recordPending(kind, dec.primaryNumber, dec.assignedOwners?.[0] ?? '', dec.confirmedAt)
    }

    // 1. Notify current owners, keeping internal handoffs separate even in acknowledgement IDs.
    for (const item of indexed) {
      if (item.state !== 'open' || !item.assignees.some(a => matchesLogin(a, viewer.login, strictCase))) continue
      const label = `${item.kind === 'pr' ? 'PR' : 'Issue'} #${item.number}`
      const assignedCollab = collabSignalMap.get(`${item.kind}:${item.number}`)
      const assignedStage = effectiveItemStage(item)
      const assignedStageLabel = formatWorkflowStageLabel(assignedStage)
      const sourceText = item.kind === 'pr' && assignedCollab?.isAgentPr
        ? '来源：Issue 自动修复 PR（AI Bot）'
        : `来源：平台指派。${item.author ? `提交人 @${item.author}` : '社区投稿'}`
      pushNotice({
        notificationId: `assigned:${item.kind}:${item.number}:${viewer.login.toLowerCase()}`,
        category: 'assigned_to_me',
        severity: 'action_needed',
        audienceReason: '你是责任人',
        targetKind: item.kind,
        targetNumber: item.number,
        targetTitle: item.title,
        stage: assignedStage,
        title: `${label} 已指派给你跟进${item.title ? `：${item.title}` : ''}`,
        summary: `${sourceText}，当前阶段 ${assignedStageLabel}。`,
        recommendedAction: item.kind === 'pr'
          ? '请跟进代码评审、门禁检查与合入结论。'
          : '请跟进问题定界、方案确认或关联修复 PR。',
        timestamp: item.updatedAt || nowIso,
        repository: repo,
      })
    }
    for (const entry of pendingAssignments.values()) {
      if (!entry.login || !matchesLogin(entry.login, viewer.login, strictCase)) continue
      const label = `${entry.kind === 'pr' ? 'PR' : 'Issue'} #${entry.number}`
      pushNotice({
        notificationId: `assignment-pending:${entry.kind}:${entry.number}:${entry.at}`,
        category: 'assigned_to_me',
        severity: 'info',
        actionIntent: 'fyi',
        audienceReason: '内部分诊提醒',
        targetKind: entry.kind,
        targetNumber: entry.number,
        title: `${label} 分诊记录提到了你，平台指派待核实`,
        summary: '尚未从平台确认指派，当前无需操作。',
        timestamp: entry.at || nowIso,
        repository: repo,
      })
    }

    // 2. `co_review_paired`: Candidate Committer co-review notifications & mentor awareness
    for (const card of ctx.visibleCards) {
      if (card.authorityStatus === 'Confirmed_Decision' || card.pairedCoReviewers.length === 0) continue
      const num = card.targetNumbers[0]
      const isPull = card.category === 'competing_pr_selection' || Boolean(card.heldDraft?.isPull)
      const label = num ? `${isPull ? 'PR' : 'Issue'} #${num}` : card.cardId
      const isCandidateSelf = card.pairedCoReviewers.some(c => matchesLogin(c, viewer.login, strictCase))
      const isMentorSelf = !viewer.candidateObservation
        && card.routedMaintainers.some(m => matchesLogin(m, viewer.login, strictCase))
      if (isCandidateSelf) {
        pushNotice({
          notificationId: `coreview:${card.cardId}:${viewer.login.toLowerCase()}`,
          category: 'co_review_paired',
          severity: 'info',
          audienceReason: '陪审结对',
          targetKind: num ? (isPull ? 'pr' : 'issue') : 'repo',
          ...(num ? { targetNumber: num } : {}),
          targetTitle: card.title,
          title: `陪审结对通知：${label} 已配对给你观察学习`,
          summary: `带教导师 @${card.routedMaintainers.join(', @')} 负责该事项，你可在只读陪审视图跟踪评审思路与仓规依据。`,
          recommendedAction: '查阅原帖变更与评审要点，与导师同步复盘。',
          timestamp: card.heldDraft?.createdAt ?? nowIso,
          repository: repo,
        })
      } else if (isMentorSelf) {
        pushNotice({
          notificationId: `mentor-coreview:${card.cardId}`,
          category: 'co_review_paired',
          severity: 'info',
          audienceReason: '带教导师知会',
          targetKind: num ? (isPull ? 'pr' : 'issue') : 'repo',
          ...(num ? { targetNumber: num } : {}),
          targetTitle: card.title,
          title: `陪审结对知会：观察期候补 @${card.pairedCoReviewers.join(', @')} 已配对 ${label}`,
          summary: `该候补处于考察目录内，已自动开启只读陪审视图（无写权限）。`,
          timestamp: card.heldDraft?.createdAt ?? nowIso,
          repository: repo,
        })
      }
    }

    // 3. Author-centric notifications (PR review feedback, remediation, CI failure, triage assigned, gate unblocked, terminal state)
    for (const st of myStatuses) {
      const label = `${st.kind === 'pr' ? 'PR' : 'Issue'} #${st.number}`
      const rawItem = indexedMap.get(`${st.kind}:${st.number}`)
      const ts = rawItem?.updatedAt ?? nowIso

      const collabForSelf = collabSignalMap.get(`${st.kind}:${st.number}`)
      if (st.kind === 'pr' && collabForSelf?.isAgentPr) {
        // Issue auto-fix PRs are opened by the SA bot account (which may share a maintainer PAT).
        // Never emit fake "你是作者" open or terminal notices to the bot/maintainer account.
        continue
      }

      if (st.state === 'closed' || st.state === 'merged') {
        const lowerClosedLabels = (rawItem?.labels ?? []).map(l => l.toLowerCase())
        const isRateLimitAutoClosed = st.state === 'closed' && lowerClosedLabels.includes('rate-limited')
        const isDuplicateClosed = st.state === 'closed' && lowerClosedLabels.includes('duplicate')
        pushNotice({
          notificationId: `terminal:${st.kind}:${st.number}:${st.state}`,
          category: 'lifecycle_terminal',
          severity: st.state === 'merged' ? 'success' : 'info',
          deliveryLevel: 'unread_dot',
          actionIntent: 'fyi',
          audienceReason: '你是作者',
          targetKind: st.kind,
          targetNumber: st.number,
          targetTitle: st.title,
          stage: (isRateLimitAutoClosed || isDuplicateClosed)
            ? (st.kind === 'pr' ? 'P0' : 'I0')
            : (st.kind === 'pr' ? 'P8' : 'I3'),
          title: isRateLimitAutoClosed
            ? `${label} 触发提交频控红线，已自动拦截并关闭`
            : isDuplicateClosed
              ? `${label} 命中重复单，已归并关闭`
              : `${label} ${st.state === 'merged' ? '已合入目标分支' : '已关闭'}`,
          summary: isRateLimitAutoClosed
            ? '原因：短时间内提交频率超出红线（已贴 rate-limited），系统已自动拦截并关闭；如属正常反馈，可联系维护者添加 guard-override 放行重开。'
            : isDuplicateClosed
              ? '原因：同根查重判定本单与历史单重复（已贴 duplicate），已自动归并关闭并同步知会。'
              : st.state === 'merged'
                ? '原因：PR 已合入目标分支，相关评审与门禁待办已自动收口。'
                : '原因：工单已在代码托管平台关闭，相关在途待办已同步结单。',
          timestamp: ts,
          repository: repo,
        })
        continue
      }

      const lowerLabels = (rawItem?.labels ?? []).map(l => l.toLowerCase())
      const hasBlockingLabel = lowerLabels.includes(issueLabels.failed)
        || lowerLabels.includes('pr-check-failed')
        || lowerLabels.includes('needs-human-review')
        || lowerLabels.includes('duplicate')
      const verifyVerdict = st.issueVerification?.verdict?.trim().toLowerCase()
      const verifyNeedsAttention = verifyVerdict === 'out_of_scope' || verifyVerdict === 'invalid' || verifyVerdict === 'already_fixed' || verifyVerdict === 'expected_behavior' || verifyVerdict === 'needs_info' || verifyVerdict === 'needs_more_info'
      const auditSource = ctx.recentAuditReceipts.length > 0 ? ctx.recentAuditReceipts : this.host.listAuditReceipts()
      const targetReceipts = auditSource
        .filter(r => r.targetKind === st.kind && r.targetNumber === st.number && (!r.repository || r.repository.toLowerCase() === repo.toLowerCase()))
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
      const latestReviewReceipt = targetReceipts.find(r => typeof r.action === 'string' && r.action.startsWith('review_decision:'))
      const isGuardConfirmBlockReceipt = Boolean(
        latestReviewReceipt
        && latestReviewReceipt.action === 'review_decision:confirm_block'
        && /风控|频控|guard/i.test(latestReviewReceipt.stepLabel ?? ''),
      )
      const hasActiveConfirmBlockReceipt = Boolean(
        latestReviewReceipt
        && !isGuardConfirmBlockReceipt
        && !(st.kind === 'issue' && latestReviewReceipt.action === 'review_decision:confirm_block'
          && this.host.getIssueCheck?.(st.number, viewer.login).status === 'passed')
        && (latestReviewReceipt.action === 'review_decision:confirm_block'
          || latestReviewReceipt.action === 'review_decision:confirm_duplicate'
          || latestReviewReceipt.action === 'review_decision:close_current')
        && (!Number.isFinite(Date.parse(ts)) || Date.parse(ts) <= Date.parse(latestReviewReceipt.timestamp) + 5_000),
      )
      const isGuardRateLimited = !lowerLabels.includes('guard-override') && (
        /频控|频率超限/.test(st.statusSummary) || /提交频控/.test(st.waitingReason)
      )
      const isGuardOnlyHold = !lowerLabels.includes('guard-override') && (
        isGuardRateLimited
        || isGuardConfirmBlockReceipt
        || lowerLabels.includes('needs-human-review')
        || /安全复核|安全风控/.test(st.statusSummary)
      ) && !lowerLabels.includes(issueLabels.failed)
        && !lowerLabels.includes('pr-check-failed')
        && !lowerLabels.includes('duplicate')
        && !verifyNeedsAttention
      const pendingDedupDraft = this.host.gatedForge.draftQueue.find(d =>
        d.scenarioId === 'issue_root_cause_dedup'
        && Number(d.payload?.targetNumber) === st.number
        && Boolean(d.payload?.isPull) === (st.kind === 'pr'),
      )
      const hasPendingDedupDraft = Boolean(pendingDedupDraft)
      const effectiveNoticeStage = (hasPendingDedupDraft || isGuardOnlyHold || hasBlockingLabel)
        ? (st.kind === 'pr' ? 'P0' : 'I0')
        : st.stage
      const willEmitRemediate = !isGuardOnlyHold && !hasPendingDedupDraft && (
        hasBlockingLabel
        || verifyNeedsAttention
        || hasActiveConfirmBlockReceipt
        || (!/待维护者复核|待维护者核验|等待维护者/.test(st.statusSummary) && /待补充|待整改|未通过|重复|超出本仓范围/.test(st.statusSummary))
      )
      const willEmitUnblocked = !isGuardOnlyHold && !hasPendingDedupDraft && !willEmitRemediate && (
        lowerLabels.includes(issueLabels.passed)
        || lowerLabels.includes('pr-check-passed')
        || lowerLabels.includes('passed')
      )

      // Legacy hosts may include the stage suffix in the summary as well.
      const statusSummary = st.statusSummary.replace(/\s*[（(](?:当前阶段\s*)?[IP]\d+[)）]\s*$/, '').trim()
      const stageLabel = formatWorkflowStageLabel(effectiveNoticeStage) || effectiveNoticeStage
      if (hasPendingDedupDraft) {
        const draftPayload = pendingDedupDraft?.payload as Record<string, unknown> | undefined
        const draftReason = typeof draftPayload?.reason === 'string' && draftPayload.reason.trim()
          ? draftPayload.reason.trim()
          : (typeof draftPayload?.actionSummary === 'string' && draftPayload.actionSummary.trim()
              ? draftPayload.actionSummary.trim()
              : '')
        pushNotice({
          notificationId: `dedup-pending:${st.kind}:${st.number}`,
          category: 'governance_decision_sync',
          severity: 'info',
          deliveryLevel: 'unread_dot',
          actionIntent: 'fyi',
          audienceReason: '你是作者',
          targetKind: st.kind,
          targetNumber: st.number,
          targetTitle: st.title,
          stage: effectiveNoticeStage,
          title: `${label} 命中疑似同根，待维护者裁决 · ${stageLabel}`,
          summary: draftReason
            ? `结论：系统检测到与历史单疑似同根（${draftReason}），已暂停后续检查并转交维护者裁决归并或保留，无需重复提交。`
            : '结论：系统检测到与历史单疑似同根，已暂停后续检查并转交维护者裁决归并或保留，无需重复提交。',
          timestamp: ts,
          repository: repo,
        })
      }
      // Avoid emitting a duplicate receipt card when a more specific intake/gate status notice
      // (guard hold, pending dedup review, remediation block, or gate unblocked) already reports the exact same state.
      if (st.prReviewFeedback || (!isGuardOnlyHold && !hasPendingDedupDraft && !willEmitRemediate && !willEmitUnblocked)) {
        const conciseWait = st.waitingReason
          .replace(/^Issue\s*已进入自动化治理队列[，,。]?\s*/i, '')
          .replace(/^PR\s*已进入自动化治理队列[，,。]?\s*/i, '')
          .trim()
        const leadStatus = statusSummary && !/^(?:Issue|PR)\s*已提交$/i.test(statusSummary)
          ? `${statusSummary}（${stageLabel}）`
          : `已受理并进入 ${stageLabel}`
        const conclusionText = st.prReviewFeedback
          ? `结论：已进入 ${stageLabel}，代码评审意见已生成。`
          : `结论：${leadStatus}${conciseWait ? `；${conciseWait}` : ''}`
        pushNotice({
          notificationId: `submitted:${st.kind}:${st.number}`,
          category: 'submission_received',
          severity: 'info',
          audienceReason: '你是作者',
          targetKind: st.kind,
          targetNumber: st.number,
          targetTitle: st.title,
          stage: effectiveNoticeStage,
          title: `${label} 已受理 · ${stageLabel}`,
          // Keep receipt text distinct from the dedicated review notice, including after a refresh.
          summary: conclusionText,
          ...(!st.prReviewFeedback ? { recommendedAction: st.nextContributorAction } : {}),
          timestamp: ts,
          repository: repo,
        })
      }

      if (st.prReviewFeedback) {
        const fb = st.prReviewFeedback
        const needFix = fb.verdict === 'changes_requested'
        const touchedFiles = [...new Set((fb.findings ?? []).map(f => f.path ? `${f.path}${f.line ? `:${f.line}` : ''}` : '').filter(Boolean))].slice(0, 3)
        pushNotice({
          notificationId: `pr-review:${st.number}:${fb.verdict}:${fb.revisionFingerprint ?? shortFingerprint([fb.findings, fb.summary])}`,
          category: 'pr_review_feedback',
          severity: needFix ? 'action_needed' : fb.verdict === 'approved' ? 'success' : 'info',
          actionIntent: needFix ? 'modify' : 'fyi',
          audienceReason: needFix ? '需处理评审意见' : '评审知会',
          targetKind: 'pr',
          targetNumber: st.number,
          targetTitle: st.title,
          stage: st.stage,
          title: needFix
            ? `PR #${st.number} 评审要求修改，需处理`
            : `PR #${st.number} 评审知会 · ${fb.verdictLabel}`,
          summary: `结论：${fb.verdictLabel}｜评审方：${fb.reviewers.join('、')}｜要点：共 ${fb.findingCount} 条评审意见${touchedFiles.length ? `｜涉事位置：${touchedFiles.join(', ')}` : ''}`,
          ...(needFix ? { recommendedAction: st.nextContributorAction || '请按评审意见修改代码并推送新提交，系统将自动触发增量复审。' } : {}),
          ...(needFix ? { localCodingAgentCommand: fb.localCodingAgentCommand } : {}),
          timestamp: fb.findings[0]?.updatedAt ?? ts,
          repository: repo,
        })
      }

      if (st.ciDiagnosis) {
        const ci = st.ciDiagnosis
        const affected = ci.affectedFiles?.length ? `｜涉事文件：${ci.affectedFiles.slice(0, 3).join(', ')}` : ''
        pushNotice({
          notificationId: `ci-fail:${st.number}:${ci.jobName}`,
          category: 'ci_failure_alert',
          severity: 'action_needed',
          audienceReason: '你是作者',
          targetKind: 'pr',
          targetNumber: st.number,
          targetTitle: st.title,
          stage: st.stage,
          title: `PR #${st.number} CI 门禁失败（${ci.jobName} · ${ci.category}）`,
          summary: `结论：CI 作业 ${ci.jobName} 失败（${ci.category}）${affected}。`,
          recommendedAction: redactDiagnosticText(ci.suggestedFix, 180),
          localCodingAgentCommand: ci.localCodingAgentCommand,
          timestamp: ts,
          repository: repo,
        })
      }

      const hasMergeConflict = st.kind === 'pr' && (
        Boolean(st.mergeConflict)
        || rawItem?.mergeable === false
        || collabForSelf?.mergeable === false
        || lowerLabels.includes('merge-conflict')
        || lowerLabels.includes('conflict')
      )
      const previousConflict = this.conflictStates.get(st.number)
      const conflictEpoch = (previousConflict?.epoch ?? 0) + (hasMergeConflict && !previousConflict?.active ? 1 : 0)
      if (st.kind === 'pr') this.conflictStates.set(st.number, { active: hasMergeConflict, epoch: conflictEpoch })
      if (hasMergeConflict) {
        const targetBranch = st.mergeConflictAction?.targetBranch || this.host.targetBranch || 'main'
        const epochSuffix = conflictEpoch > 1 ? `:r${conflictEpoch}` : ''
        pushNotice({
          notificationId: `pr-conflict:${st.number}:${collabForSelf?.headSha ?? rawItem?.headSha ?? 'unknown'}:${collabForSelf?.conflictEpoch ?? rawItem?.conflictEpoch ?? ''}${epochSuffix}`,
          category: 'pr_merge_conflict',
          severity: 'action_needed',
          audienceReason: '你是作者',
          targetKind: 'pr',
          targetNumber: st.number,
          targetTitle: st.title,
          stage: st.stage,
          title: `PR #${st.number} 与目标分支 ${targetBranch} 存在合并冲突`,
          summary: `结论：当前分支与目标分支 ${targetBranch} 存在冲突，无法自动合并。`,
          recommendedAction: `请在本地同步 ${targetBranch} 分支、解决冲突并强制推送分支更新。`,
          localCodingAgentCommand: st.mergeConflictAction?.localCodingAgentCommand ?? `@community-collab 目标 platform=${this.host.platform ?? 'gitcode'} repository=${repo} PR #${st.number}：请先核对目标仓库一致，执行 git fetch origin && git rebase origin/${targetBranch}，解决合并冲突并跑通单测后推送更新`,
          timestamp: ts,
          repository: repo,
        })
      }

      if (isGuardOnlyHold) {
        const confirmedByMaintainer = isGuardConfirmBlockReceipt || /维护者已确认/.test(st.statusSummary)
        pushNotice({
          notificationId: `guard-fyi:${st.kind}:${st.number}:${isGuardRateLimited ? 'rate_limited' : 'guard_hold'}${confirmedByMaintainer ? ':confirmed' : ''}`,
          category: 'check_remediation_required',
          severity: 'info',
          deliveryLevel: 'unread_dot',
          actionIntent: 'fyi',
          audienceReason: '你是作者',
          targetKind: st.kind,
          targetNumber: st.number,
          targetTitle: st.title,
          stage: effectiveNoticeStage,
          title: isGuardRateLimited
            ? `${label} 触发提交频控（${confirmedByMaintainer ? '维护者已确认' : '已自动拦停'}）`
            : `${label} 触发入口安全风控（${confirmedByMaintainer ? '维护者已确认暂缓' : '已转维护者复核'}）`,
          summary: `结论：${st.waitingReason}`,
          timestamp: ts,
          repository: repo,
        })
      } else if (willEmitRemediate) {
        const verificationOnly = verifyNeedsAttention && !hasBlockingLabel && !hasActiveConfirmBlockReceipt
        const blockedTitle = lowerLabels.includes('duplicate')
          ? `${label} 命中重复事项`
          : verificationOnly
            ? `${label} 核验结论：${verifyVerdict === 'out_of_scope' ? '可能超出本仓范围' : verifyVerdict === 'already_fixed' ? '主干可能已修复' : (verifyVerdict === 'expected_behavior' || verifyVerdict === 'invalid') ? '与当前设计/预期行为一致' : '需补充信息'}`
            : `${label} 规范检查未通过，需补充`
        pushNotice({
          notificationId: `remediate:${st.kind}:${st.number}:${shortFingerprint([lowerLabels.filter(l => [issueLabels.failed, 'pr-check-failed', 'needs-human-review', 'duplicate'].includes(l)).sort(), verifyVerdict ?? '', hasActiveConfirmBlockReceipt ? latestReviewReceipt!.action : '', hasBlockingLabel || verifyNeedsAttention ? '' : effectiveNoticeStage])}`,
          category: 'check_remediation_required',
          ...(!viewer.capabilities.canViewMaintainerInbox && st.remediationAction ? { remediationAction: st.remediationAction } : {}),
          severity: 'action_needed',
          audienceReason: '你是作者',
          targetKind: st.kind,
          targetNumber: st.number,
          targetTitle: st.title,
          stage: effectiveNoticeStage,
          title: blockedTitle,
          summary: hasActiveConfirmBlockReceipt
            ? '结论：维护者已确认前置规范检查未通过。'
            : verificationOnly
              ? `结论：${statusSummary}`
              : `结论：${statusSummary || '前置检查未通过'}（${stageLabel}）。`,
          recommendedAction: st.nextContributorAction,
          timestamp: ts,
          repository: repo,
        })
      } else if (willEmitUnblocked) {
        const isIssueUnblock = st.kind === 'issue'
        pushNotice({
          notificationId: `unblocked:${st.kind}:${st.number}`,
          category: 'gate_unblocked_progress',
          severity: 'success',
          audienceReason: '你是作者',
          targetKind: st.kind,
          targetNumber: st.number,
          targetTitle: st.title,
          stage: isIssueUnblock ? 'I0' : 'P0',
          title: isIssueUnblock
            ? `${label} 规范检查通过 · 进入有效性核验`
            : `${label} 前置规范检查通过`,
          summary: isIssueUnblock
            ? '结论：前置规范检查已通过并放行，将进入有效性核验（沙箱复现 / 依据核验），核验通过后再进入分诊与派单。'
            : '结论：PR 前置规范检查已通过并放行，已进入后续同根查重、分诊与代码评审流程。',
          timestamp: ts,
          repository: repo,
        })
      }

      // Also surface historical guard-override release when the service restarted after release
      // so the contributor keeps a clean timeline from rate-limit/guard hold -> maintainer release -> subsequent checks.
      const guardReleaseReceipt = targetReceipts.find(
        r => r.action === 'review_decision:allow_bypass' || r.action === 'grant_guard_override',
      )
      if (guardReleaseReceipt) {
        pushNotice({
          notificationId: `guard-released:${st.kind}:${st.number}:${guardReleaseReceipt.receiptId}`,
          category: 'governance_decision_sync',
          severity: 'info',
          deliveryLevel: 'unread_dot',
          actionIntent: 'fyi',
          audienceReason: '你是作者',
          targetKind: st.kind,
          targetNumber: st.number,
          targetTitle: st.title,
          stage: effectiveNoticeStage,
          title: `${label} 准入风控已由维护者核验放行`,
          summary: `维护者 @${guardReleaseReceipt.operatorLogin} 已放行先前的准入风控暂缓，本单已进入后续自动化处理流程。`,
          timestamp: guardReleaseReceipt.timestamp,
          repository: repo,
        })
      }

      // Author stale / long-pending remediation warning (`sla_timeout_escalation`)
      const updatedMs = Date.parse(ts)
      const authorWaitHours = Number.isFinite(updatedMs) ? (nowMs - updatedMs) / 3_600_000 : 0
      const isStaleMarked = lowerLabels.includes('stale')
      if (isStaleMarked || ((hasBlockingLabel || verifyNeedsAttention) && authorWaitHours >= 48)) {
        const waitDesc = isStaleMarked
          ? '已被标记为 stale（长期无更新）'
          : `已等待补充/整改超过 ${Math.floor(authorWaitHours)} 小时`
        pushNotice({
          notificationId: `sla-author:${st.kind}:${st.number}:${isStaleMarked ? 'stale' : Math.floor(authorWaitHours / 24)}`,
          category: 'sla_timeout_escalation',
          severity: 'action_needed',
          audienceReason: '超时预警',
          targetKind: st.kind,
          targetNumber: st.number,
          targetTitle: st.title,
          title: `${label} ${waitDesc}`,
          stage: effectiveNoticeStage,
          summary: `结论：${waitDesc}（${stageLabel}）。`,
          recommendedAction: st.nextContributorAction,
          timestamp: ts,
          repository: repo,
        })
      }

      // Notify author when their open Issue/PR has been triaged & assigned to an owner (other than self)
      const otherOwners = [...new Set(rawItem?.assignees ?? [])].filter(a => !matchesLogin(a, viewer.login, strictCase))
      const pending = pendingAssignments.get(`${st.kind}:${st.number}`)
      const confirmed = rawItem?.state === 'open' && otherOwners.length > 0
      if (confirmed || (pending?.login && !matchesLogin(pending.login, viewer.login, strictCase))) {
        pushNotice({
          notificationId: confirmed
            ? `author-triaged:${st.kind}:${st.number}:${otherOwners.join(',').toLowerCase()}`
            : `author-triage-pending:${st.kind}:${st.number}:${pending?.at}`,
          category: 'triage_assigned_author',
          severity: 'info',
          audienceReason: '你是作者',
          targetKind: st.kind,
          targetNumber: st.number,
          targetTitle: st.title,
          title: confirmed ? `${label} 已分诊指派责任人：@${otherOwners.join(', @')}` : `${label} 平台指派待核实`,
          summary: confirmed ? '责任人已确认，后续评审与推进进度将自动同步至侧边栏。' : '尚未从平台确认指派，当前无需操作。',
          timestamp: confirmed ? ts : pending?.at || nowIso,
          repository: repo,
        })
      }
    }

    // 4. Lifecycle terminal notices for recently closed/merged items that were assigned to viewer (non-author)
    for (const item of indexed) {
      if (item.state !== 'closed' && item.state !== 'merged') continue
      const isAssignee = item.assignees.some(a => matchesLogin(a, viewer.login, strictCase))
      const isAuthor = matchesLogin(item.author, viewer.login, strictCase)
      if (!isAssignee || isAuthor) continue
      const label = `${item.kind === 'pr' ? 'PR' : 'Issue'} #${item.number}`
      pushNotice({
        notificationId: `assignee-terminal:${item.kind}:${item.number}:${item.state}`,
        category: 'lifecycle_terminal',
        severity: item.state === 'merged' ? 'success' : 'info',
        audienceReason: '你是责任人',
        targetKind: item.kind,
        targetNumber: item.number,
        targetTitle: item.title,
        title: `你负责的 ${label} ${item.state === 'merged' ? '已合入' : '已关闭'}`,
        summary: `该工单已进入终态，相关待办与草稿已自动结单。`,
        timestamp: item.updatedAt || nowIso,
        repository: repo,
      })
    }

    // 5. Pending contributor appeals (`contributor_appeal`) -> notify Maintainers (action_needed) & submitting author (info)
    const pendingAppeals = this.host.listAppeals?.('pending') ?? []
    for (const appeal of pendingAppeals) {
      const targetItem = indexedMap.get(`${appeal.kind}:${appeal.number}`)
      if (targetItem && targetItem.state !== 'open') continue
      const label = `${appeal.kind === 'pr' ? 'PR' : 'Issue'} #${appeal.number}`
      const isAppealAuthor = matchesLogin(appeal.authorLogin, viewer.login, strictCase)
      const canReviewAppeal = viewer.role === 'maintainer' || (viewer.role === 'committer' && ctx.visibleCards.some(card =>
        card.cardId === `CARD-APPEAL-${appeal.kind.toUpperCase()}-${appeal.number}`
        && card.scopeAccess !== 'out_of_scope_readonly' && card.availableActions.length > 0))
      if (canReviewAppeal) {
        pushNotice({
          notificationId: `appeal:${appeal.appealId}`,
          category: 'contributor_appeal',
          severity: 'action_needed',
          audienceReason: '贡献者复议申诉',
          targetKind: appeal.kind,
          targetNumber: appeal.number,
          ...(targetItem?.title ? { targetTitle: targetItem.title } : {}),
          title: `收到复议申诉：${label}（@${appeal.authorLogin} 申请重新核验）`,
          summary: `${appeal.reason}${appeal.counterExample ? `｜反例依据：${appeal.counterExample}` : ''}`,
          recommendedAction: '请前往「待决审批」核验反例并一键放行或维持原判。',
          timestamp: appeal.createdAt,
          repository: repo,
        })
      } else if (isAppealAuthor) {
        pushNotice({
          notificationId: `appeal-self:${appeal.appealId}`,
          category: 'contributor_appeal',
          severity: 'info',
          audienceReason: '我的复议申诉',
          targetKind: appeal.kind,
          targetNumber: appeal.number,
          ...(targetItem?.title ? { targetTitle: targetItem.title } : {}),
          title: `已提交 ${label} 的复议申诉，等待维护者核验`,
          summary: `复议理由：${appeal.reason}`,
          timestamp: appeal.createdAt,
          repository: repo,
        })
      }
    }

    // 5B. Resolved contributor appeals (`appeal_resolved`) -> explicit resolution receipt back to the submitting author
    const resolvedAppeals = (this.host.listAppeals?.('resolved') ?? []).slice(0, 15)
    for (const appeal of resolvedAppeals) {
      if (!matchesLogin(appeal.authorLogin, viewer.login, strictCase)) continue
      const resolvedAt = appeal.resolvedAt ?? appeal.createdAt
      const resolvedMs = Date.parse(resolvedAt)
      if (Number.isFinite(resolvedMs) && nowMs - resolvedMs > 14 * 24 * 3_600_000) continue
      const targetItem = indexedMap.get(`${appeal.kind}:${appeal.number}`)
      const label = `${appeal.kind === 'pr' ? 'PR' : 'Issue'} #${appeal.number}`
      const approved = appeal.resolutionOutcome === 'approved'
      const outcomeLabel = approved ? '复议已通过并放行' : '复议已核验（维持原判）'
      const bySuffix = appeal.resolvedBy ? `（处理人 @${appeal.resolvedBy}）` : ''
      pushNotice({
        notificationId: `appeal-resolved:${appeal.appealId}:${appeal.resolutionOutcome ?? 'resolved'}`,
        category: 'appeal_resolved',
        severity: approved ? 'success' : 'info',
        audienceReason: '复议结果回执',
        targetKind: appeal.kind,
        targetNumber: appeal.number,
        ...(targetItem?.title ? { targetTitle: targetItem.title } : {}),
        title: `${label} ${outcomeLabel}${bySuffix}`,
        summary: approved
          ? '维护者已采纳反例依据，复议已通过并放行。'
          : '维护者已核验反例依据，复议已结束并维持原判。',
        recommendedAction: approved
          ? '门禁已放行，后续推进将自动同步至侧边栏。'
          : '请按维护者核验结论调整方案或在原帖补充新的技术证据。',
        timestamp: resolvedAt,
        repository: repo,
      })
    }

    // 5C. Bidirectional collaboration loop signals:
    //     - `author_updated_ready_for_rereview` (author updated/pushed after review -> notify reviewer/assignee)
    //     - `pr_ready_to_merge` (PR approved + clean mergeable + no blocking labels -> notify assignee/maintainer)
    //     - `direct_mention_reply` (human directly `@mentioned` viewer on an open thread and viewer hasn't replied yet)
    //     - `item_activity_digest` (aggregated per-item comments, label adjustments, and state transitions -> quiet unread_dot)
    const activityDigestCandidates: Array<{
      readonly sig: TargetCollaborationSignals
      readonly targetItem: IndexedCommunityItem | undefined
      readonly label: string
      readonly isTargetAuthor: boolean
      readonly isAssignedToViewer: boolean
      readonly isPriorReviewer: boolean
      readonly updatedAt: string
      readonly title: string
      readonly summary: string
      readonly fingerprint: string
    }> = []
    for (const sig of collabSignals) {
      const targetItem = indexedMap.get(`${sig.kind}:${sig.number}`)
      const isOpenItem = !targetItem || targetItem.state === 'open'
      const label = `${sig.kind === 'pr' ? 'PR' : 'Issue'} #${sig.number}`
      const targetAuthor = targetItem?.author ?? ''
      const isTargetAuthor = Boolean(targetAuthor && matchesLogin(targetAuthor, viewer.login, strictCase))
      const isAssignedToViewer = Boolean(
        isOpenItem && targetItem?.assignees.some(a => matchesLogin(a, viewer.login, strictCase)),
      )
      const isPriorReviewer = Boolean(
        sig.reviewers?.some(r => matchesLogin(r, viewer.login, strictCase)),
      )

      // A reply or read acknowledgement must not make the same @mention reappear as a digest.
      // Other viewers still receive the comment as ordinary activity.
      const viewerMentions = (sig.directMentions ?? []).filter(m =>
        matchesLogin(m.mentionedLogin, viewer.login, strictCase) && !matchesLogin(m.actor, viewer.login, strictCase))
      const mentionedComments = new Set(viewerMentions.map(activityCommentKey))

      // Pre-triage events (before triage/assignment completes) should NOT notify maintainers unless
      // they require an explicit maintainer decision (handled via pending cards/appeals/mentions).
      const hasMaintainerDecisionCardForTarget = ctx.visibleCards.some(c =>
        c.authorityStatus === 'Hypothesis_Pending_Human_Decision'
        && c.targetNumbers.includes(sig.number)
        && ((c.heldDraft ? Boolean(c.heldDraft.isPull) : c.category === 'competing_pr_selection' || String(c.stage).startsWith('P')) === (sig.kind === 'pr')),
      )
      const isPreTriageForMaintainer = (() => {
        if (!targetItem) return true
        if (targetItem.assignees.length > 0) return false
        const stg = effectiveItemStage(targetItem)
        const low = targetItem.labels.map(l => l.toLowerCase())
        const hasPreTriageLabel = low.includes('rate-limited')
          || low.includes('duplicate')
          || low.includes('issue-check-failed')
          || low.includes('pr-check-failed')
          || low.includes('needs-human-review')
          || low.includes('needs-confirm')
          || low.includes('needs-confirmation')
          || low.includes('needs-more-info')
          || low.includes('invalid')
          || low.includes('already-fixed')
          || low.includes('out-of-scope')
          || low.includes('question')
        if (hasPreTriageLabel) return true
        if (sig.kind === 'issue') {
          // Suppress non-decision Maintainer notifications (including label edits such as `issue-check-passed`)
          // while sandbox/validity verification is enabled and has not yet confirmed `valid` + triaged.
          if (stg === 'I0') return true
          if (sig.issueVerification && sig.issueVerification.verdict !== 'valid') return true
          const verifyActive = Boolean(this.host.getPrecheckRules?.().issueVerifyEnabled)
          if ((verifyActive || low.includes(issueLabels.passed)) && (!sig.issueVerification || sig.issueVerification.verdict !== 'valid')) {
            return true
          }
          return false
        }
        return stg === 'P0'
      })()

      // (d) Aggregated per-item activity digest (`item_activity_digest`): comments + label edits + status transitions
      if (sig.activityDigest) {
        const digest = sig.activityDigest
        const isMaintViewer = viewer.capabilities.canViewMaintainerInbox
        const maintainerAllowedForPreTriage = !isPreTriageForMaintainer
        const hasExplicitTargetOwner = Boolean(targetItem?.assignees.length || (sig.reviewers && sig.reviewers.length > 0))
        const eligibleViewer = isTargetAuthor
          || isAssignedToViewer
          || isPriorReviewer
          || (isMaintViewer && maintainerAllowedForPreTriage && !hasExplicitTargetOwner)
        if (eligibleViewer) {
          const nonSelfComments = digest.recentComments.filter(c =>
            !matchesLogin(c.actor, viewer.login, strictCase) && !mentionedComments.has(activityCommentKey(c)))
          const hasLabelChanges = digest.addedLabels.length > 0 || digest.removedLabels.length > 0
          const AUTO_PIPELINE_LABELS = new Set([
            'guard-override',
            'dedup-override',
            'issue-check-failed',
            'issue-check-passed',
            'pr-check-failed',
            'pr-check-passed',
            'rate-limited',
            'needs-human-review',
            'needs-confirm',
            'needs-confirmation',
            'needs-more-info',
            'duplicate',
            'stale',
            'good-first-issue',
            'invalid',
            'already-fixed',
            'out-of-scope',
            'question',
          ])
          const isAutoPipelineLabel = (raw: string): boolean => {
            const low = raw.trim().toLowerCase()
            return AUTO_PIPELINE_LABELS.has(low)
              || low.startsWith('area/')
              || low.startsWith('kind/')
              || low.startsWith('sig/')
              || low.startsWith('priority/')
              || low.startsWith('component/')
              || low.startsWith('module/')
              || low.startsWith('triage/')
          }
          const onlyAutoPipelineLabels = hasLabelChanges
            && [...digest.addedLabels, ...digest.removedLabels].every(isAutoPipelineLabel)
          // Avoid duplicating terminal close/merge when the viewer already received `lifecycle_terminal` with no other updates
          const alreadyHasTerminalNotice = Boolean(
            digest.stateChange
            && (digest.stateChange.to === 'closed' || digest.stateChange.to === 'merged')
            && (isTargetAuthor || Boolean(targetItem?.assignees.some(a => matchesLogin(a, viewer.login, strictCase)))),
          )
          const includeStateChange = Boolean(
            digest.stateChange && (!alreadyHasTerminalNotice || nonSelfComments.length > 0 || (hasLabelChanges && !onlyAutoPipelineLabels)),
          )
          // Suppress redundant SA automated label-only digests (norm-check/triage/verify labels are already surfaced by dedicated events).
          const suppressInternalLabelNoise = nonSelfComments.length === 0 && !includeStateChange && onlyAutoPipelineLabels
          if (!suppressInternalLabelNoise && (nonSelfComments.length > 0 || hasLabelChanges || includeStateChange)) {
            const titleParts: string[] = []
            const detailParts: string[] = []
            if (nonSelfComments.length > 0) {
              titleParts.push(`${nonSelfComments.length} 条新评论`)
              const uniqueActors: string[] = []
              for (const c of nonSelfComments) {
                if (!uniqueActors.some(a => a.toLowerCase() === c.actor.toLowerCase())) uniqueActors.push(c.actor)
              }
              const shownActors = uniqueActors.slice(0, 3).map(a => `@${a}`).join('、')
              const actorSuffix = uniqueActors.length > 3 ? `${shownActors} 等 ${uniqueActors.length} 人` : shownActors
              const latestComment = nonSelfComments[nonSelfComments.length - 1]!
              detailParts.push(`新增 ${nonSelfComments.length} 条评论（${actorSuffix}）：“${latestComment.excerpt}”`)
            }
            if (hasLabelChanges) {
              titleParts.push('标签调整')
              const labelTokens = [
                ...digest.addedLabels.slice(0, 4).map(l => `+${l}`),
                ...digest.removedLabels.slice(0, 4).map(l => `-${l}`),
              ]
              const extraLabelCount = Math.max(0, digest.addedLabels.length - 4) + Math.max(0, digest.removedLabels.length - 4)
              detailParts.push(`标签调整：${labelTokens.join('、')}${extraLabelCount > 0 ? ` 等共 ${digest.addedLabels.length + digest.removedLabels.length} 项` : ''}`)
            }
            if (includeStateChange && digest.stateChange) {
              const stateText = digest.stateChange.to === 'merged'
                ? '已合入'
                : digest.stateChange.to === 'closed'
                  ? '已关闭'
                  : '已重新打开'
              titleParts.push(`状态${stateText}`)
              detailParts.push(`状态变更：${stateText}`)
            }
            const addedLower = new Set(digest.addedLabels.map(l => l.trim().toLowerCase()))
            const removedLower = new Set(digest.removedLabels.map(l => l.trim().toLowerCase()))
            const currentLower = new Set((targetItem?.labels ?? []).map(l => l.trim().toLowerCase()))
            const reasonNotes: string[] = []
            if (addedLower.has('rate-limited') || (digest.stateChange?.to === 'closed' && currentLower.has('rate-limited'))) {
              reasonNotes.push('触发准入提交频控红线，系统已自动拦截并关闭')
            } else if (addedLower.has('duplicate') || (digest.stateChange?.to === 'closed' && currentLower.has('duplicate'))) {
              reasonNotes.push('同根查重判定为重复单，已标记并归并关闭')
            } else if (addedLower.has('needs-human-review')) {
              reasonNotes.push('触发入口安全风控阈值，已隔离等待维护者复核')
            } else if (addedLower.has('guard-override') || (removedLower.has('rate-limited') && digest.stateChange?.to === 'open')) {
              reasonNotes.push('维护者已放行风控拦截并恢复自动化处理')
            } else if (addedLower.has('dedup-override')) {
              reasonNotes.push('维护者已裁定为独立事项并解除同根拦截')
            } else if (addedLower.has('issue-check-failed') || addedLower.has('pr-check-failed')) {
              reasonNotes.push('前置规范检查未通过，待作者补齐必填要素后自动复检')
            } else if (addedLower.has('issue-check-passed') || addedLower.has('pr-check-passed')) {
              reasonNotes.push('前置规范检查已通过，已解锁下游分诊/评审流程')
            } else if (addedLower.has('needs-confirm') || addedLower.has('needs-confirmation') || addedLower.has('needs-more-info')) {
              reasonNotes.push('有效性核验待补充复现依据，待作者补充后自动复核')
            } else if (addedLower.has('confirmed')) {
              reasonNotes.push('有效性核验通过，已进入分诊派单流程')
            } else if (addedLower.has('already-fixed')) {
              reasonNotes.push('核验判定主干可能已修复该问题')
            } else if (addedLower.has('out-of-scope')) {
              reasonNotes.push('核验判定该事项可能超出本仓维护范围')
            } else if (addedLower.has('invalid')) {
              reasonNotes.push('核验判定与当前预期行为一致或非有效缺陷')
            } else if (addedLower.has('good-first-issue')) {
              reasonNotes.push('已识别为适合新手参与的入门友好任务（GFI）')
            } else if (digest.stateChange?.to === 'merged') {
              reasonNotes.push('PR 已合入目标分支，相关在途待办同步收口')
            } else if (digest.stateChange?.to === 'closed' && nonSelfComments.length === 0) {
              reasonNotes.push('工单已在平台关闭，相关待办同步结单')
            }
            const digestSummary = reasonNotes.length > 0
              ? `原因：${reasonNotes.join('；')}｜${detailParts.join('｜')}`
              : detailParts.join('｜')
            activityDigestCandidates.push({
              sig,
              targetItem,
              label,
              isTargetAuthor,
              isAssignedToViewer,
              isPriorReviewer,
              updatedAt: digest.updatedAt || targetItem?.updatedAt || nowIso,
              title: `${label} 动态汇总（${titleParts.join(' · ')}）`,
              summary: digestSummary,
              fingerprint: shortFingerprint([
                nonSelfComments.map(activityCommentKey),
                digest.addedLabels,
                digest.removedLabels,
                includeStateChange && digest.stateChange ? `${digest.stateChange.from}->${digest.stateChange.to}` : '',
                reasonNotes,
              ]),
            })
          }
        }
      }

      if (!isOpenItem) continue

      // (a0) Automated CI diagnosis & self-heal notifications (FYI to Maintainer/Committer & PR author, no blocking approval needed)
      if (sig.kind === 'pr' && sig.ciAutoFixResolved) {
        const ciFix = sig.ciAutoFixResolved
        const canSeeCiFix = isTargetAuthor
          || isAssignedToViewer
          || isPriorReviewer
          || viewer.capabilities.canViewMaintainerInbox
        if (canSeeCiFix) {
          const shaShort = ciFix.fixedHeadSha ? ciFix.fixedHeadSha.slice(0, 10) : '最新提交'
          pushNotice({
            notificationId: `ci-autofix:${sig.number}:${ciFix.fixedHeadSha || 'pass'}`,
            category: 'gate_unblocked_progress',
            severity: 'success',
            deliveryLevel: 'unread_dot',
            actionIntent: 'fyi',
            audienceReason: isTargetAuthor ? '你是作者' : (isAssignedToViewer ? '你是责任人' : 'CI 自动修复知会'),
            targetKind: 'pr',
            targetNumber: sig.number,
            ...(targetItem?.title ? { targetTitle: targetItem.title } : {}),
            stage: 'P4',
            title: `${label} CI 门禁故障已自动修复并复跑通过（${ciFix.gateRuleId} → PASS）`,
            summary: `原因：ci-doctor 已自动定位 ${ciFix.gateRuleId} 并推送修复提交（${shaShort}），复跑门禁 ${ciFix.jobName} 已通过；当前 PR 可评审合入。`,
            timestamp: ciFix.resolvedAt || targetItem?.updatedAt || nowIso,
            repository: repo,
          })
        }
      } else if (
        sig.kind === 'pr'
        && sig.ciAutoFixInProgress
        && !hasMaintainerDecisionCardForTarget
        && !isTargetAuthor
        && (isAssignedToViewer || isPriorReviewer || viewer.capabilities.canViewMaintainerInbox)
      ) {
        const ciDiag = sig.ciAutoFixInProgress
        pushNotice({
          notificationId: `ci-diag-fyi:${sig.number}:${ciDiag.headSha || 'fail'}`,
          category: 'governance_decision_sync',
          severity: 'info',
          deliveryLevel: 'unread_dot',
          actionIntent: 'fyi',
          audienceReason: isAssignedToViewer ? '你是责任人' : 'CI 门禁诊断知会',
          targetKind: 'pr',
          targetNumber: sig.number,
          ...(targetItem?.title ? { targetTitle: targetItem.title } : {}),
          stage: 'P4',
          title: `${label} 检测到门禁报错（${ciDiag.gateRuleId}），已启动自动诊断与修复`,
          summary: `原因：门禁作业 ${ciDiag.jobName} 触发 ${ciDiag.gateRuleId}，ci-doctor 已自动诊断并回写原帖，正在推进自动修复与复跑（无需维护者手动触发）。`,
          timestamp: ciDiag.updatedAt || targetItem?.updatedAt || nowIso,
          repository: repo,
        })
      }

      // (a1) Issue auto-fix PR code review completed -> notify the PR's responsible owner (and prior reviewers;
      // fallback to Maintainer inbox only when the PR has no assigned owner yet). External PRs notify submitter in Section 3.
      const hasExplicitPrOwner = Boolean(targetItem?.assignees.length || (sig.reviewers && sig.reviewers.length > 0))
      if (
        sig.kind === 'pr'
        && sig.isAgentPr
        && sig.prReviewFeedback
        && (isAssignedToViewer || isPriorReviewer || (!hasExplicitPrOwner && viewer.capabilities.canViewMaintainerInbox))
      ) {
        const fb = sig.prReviewFeedback
        const touchedFiles = [...new Set(fb.findings.map(f => f.path).filter(Boolean))].slice(0, 3)
        pushNotice({
          notificationId: `pr-review-maint:${sig.number}:${fb.revisionFingerprint || sig.headSha || fb.verdict}`,
          category: 'pr_review_feedback',
          severity: fb.verdict === 'approved' ? 'success' : 'info',
          deliveryLevel: 'unread_dot',
          actionIntent: 'fyi',
          audienceReason: isAssignedToViewer ? '你是责任人（自动修复 PR）' : '自动修复 PR 检视知会',
          targetKind: 'pr',
          targetNumber: sig.number,
          ...(targetItem?.title ? { targetTitle: targetItem.title } : {}),
          stage: 'P5',
          title: `${label}（Issue 自动修复）AI 代码检视完成 · ${fb.verdictLabel}`,
          summary: `结论：${fb.verdictLabel}｜评审方：${fb.reviewers.join('、')}｜要点：共 ${fb.findingCount} 条检视意见${touchedFiles.length ? `｜涉事位置：${touchedFiles.join(', ')}` : ''}；可在「待决审批」决策是否启动 AI 更新代码。`,
          timestamp: fb.findings[0]?.updatedAt ?? targetItem?.updatedAt ?? nowIso,
          repository: repo,
        })
      }

      // (a) `author_updated_ready_for_rereview`
      const authorRespondedAfterReview = Boolean(
        sig.authorPushedNewCommit
        || (sig.latestAuthorActivityAt && sig.latestReviewOrRemediationAt && sig.latestAuthorActivityAt > sig.latestReviewOrRemediationAt),
      )
      if (
        authorRespondedAfterReview
        && !isTargetAuthor
        && (
          isAssignedToViewer
          || isPriorReviewer
          || (viewer.role === 'maintainer' && !isPreTriageForMaintainer && !targetItem?.assignees.length && (!sig.reviewers || sig.reviewers.length === 0))
        )
      ) {
        const updateKind = sig.authorPushedNewCommit ? '已推送新提交' : '已回应并更新内容'
        const activityTs = sig.latestAuthorActivityAt ?? targetItem?.updatedAt ?? nowIso
        pushNotice({
          notificationId: `rereview:${sig.kind}:${sig.number}:${activityTs.slice(0, 16)}:${sig.authorPushedNewCommit ? 'sha' : 'reply'}`,
          category: 'author_updated_ready_for_rereview',
          severity: 'action_needed',
          audienceReason: isPriorReviewer ? '你是原评审人' : isAssignedToViewer ? '你是责任人' : '仓库维护者',
          targetKind: sig.kind,
          targetNumber: sig.number,
          ...(targetItem?.title ? { targetTitle: targetItem.title } : {}),
          title: `${label} 作者${updateKind}，可进行复审`,
          summary: `作者${targetAuthor ? ` @${targetAuthor}` : ''} 在你上次评审/整改反馈后${updateKind}，请复核修改是否满足要求。`,
          recommendedAction: sig.kind === 'pr'
            ? '请查看最新提交差异并确认评审结论，避免作者长时间等待。'
            : '请复核作者补充的复现信息或方案回应并推进下一步。',
          timestamp: activityTs,
          repository: repo,
        })
      }

      // (b) `pr_ready_to_merge`
      if (sig.kind === 'pr' && (isAssignedToViewer || viewer.role === 'maintainer')) {
        const lowerTargetLabels = (targetItem?.labels ?? []).map(l => l.toLowerCase())
        const hasBlocker = lowerTargetLabels.includes('pr-check-failed')
          || lowerTargetLabels.includes('needs-human-review')
          || lowerTargetLabels.includes('duplicate')
          || lowerTargetLabels.includes('merge-conflict')
          || lowerTargetLabels.includes('conflict')
          || sig.mergeable === false
          || targetItem?.mergeable === false
        if (sig.prReviewFeedback?.verdict === 'approved' && !sig.authorPushedNewCommit && !hasBlocker) {
          pushNotice({
            notificationId: `pr-ready-merge:${sig.number}:${sig.headSha ?? ''}:${sig.prReviewFeedback.revisionFingerprint ?? ''}`,
            category: 'pr_ready_to_merge',
            severity: 'action_needed',
            audienceReason: isAssignedToViewer ? '你是责任人' : '维护者合入权限',
            targetKind: 'pr',
            targetNumber: sig.number,
            ...(targetItem?.title ? { targetTitle: targetItem.title } : {}),
            title: `PR #${sig.number} 评审通过且无冲突，已具备合入条件`,
            summary: `评审方 ${sig.prReviewFeedback.reviewers.join('、')} 已给出通过结论，当前无阻塞标签与合并冲突。`,
            recommendedAction: '请确认门禁状态后执行最终合入，避免长期搁置产生新的主干冲突。',
            timestamp: sig.prReviewFeedback.findings[0]?.updatedAt ?? targetItem?.updatedAt ?? nowIso,
            repository: repo,
          })
        }
      }

      // (c) `direct_mention_reply`
      const viewerLastReplyAt = sig.latestCommentAtByActor?.[viewer.login.toLowerCase()]
      for (const m of viewerMentions) {
        if (viewerLastReplyAt && parseTimestampMs(viewerLastReplyAt) >= parseTimestampMs(m.at)) continue
        pushNotice({
          notificationId: `mention:${sig.kind}:${sig.number}:${m.actor.toLowerCase()}:${activityCommentKey(m)}`,
          category: 'direct_mention_reply',
          severity: 'action_needed',
          audienceReason: `@${m.actor} 提及了你`,
          targetKind: sig.kind,
          targetNumber: sig.number,
          ...(targetItem?.title ? { targetTitle: targetItem.title } : {}),
          title: `@${m.actor} 在 ${label} 中 @了你`,
          summary: `@${m.actor} 在 ${label} 评论区直接提及了你。`,
          recommendedAction: '点击查看原帖对话并回复确认，避免阻塞当前协作。',
          timestamp: m.at,
          repository: repo,
        })
      }
    }

    // Emit bounded, aggregated `item_activity_digest` notifications (quiet unread_dot; fold overflow beyond 8 active items into 1 repo digest)
    if (activityDigestCandidates.length > 0) {
      activityDigestCandidates.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      const MAX_INDIVIDUAL_DIGESTS = 8
      const topDigests = activityDigestCandidates.slice(0, MAX_INDIVIDUAL_DIGESTS)
      const overflowDigests = activityDigestCandidates.slice(MAX_INDIVIDUAL_DIGESTS)
      for (const entry of topDigests) {
        pushNotice({
          notificationId: `activity:${entry.sig.kind}:${entry.sig.number}:${entry.fingerprint}`,
          category: 'item_activity_digest',
          severity: 'info',
          deliveryLevel: 'unread_dot',
          audienceReason: entry.isTargetAuthor
            ? '你是作者'
            : entry.isAssignedToViewer
              ? '你是责任人'
              : entry.isPriorReviewer
                ? '你是原评审人'
                : '仓库动态汇总',
          targetKind: entry.sig.kind,
          targetNumber: entry.sig.number,
          ...(entry.targetItem?.title ? { targetTitle: entry.targetItem.title } : {}),
          title: entry.title,
          summary: entry.summary,
          recommendedAction: '点击查看原帖最新评论、标签与状态变更，按需回复或推进。',
          timestamp: entry.updatedAt,
          repository: repo,
        })
      }
      if (overflowDigests.length > 0) {
        const refs = overflowDigests.slice(0, 6).map(d => d.label).join('、')
        const overflowFp = shortFingerprint(overflowDigests.map(d => `${d.sig.kind}:${d.sig.number}:${d.fingerprint}`))
        pushNotice({
          notificationId: `activity-overflow:${repo}:${overflowFp}`,
          category: 'item_activity_digest',
          severity: 'info',
          deliveryLevel: 'unread_dot',
          audienceReason: '仓库动态聚合',
          targetKind: 'repo',
          title: `另有 ${overflowDigests.length} 项 Issue/PR 有新评论、标签或状态变更`,
          summary: `已自动折叠避免刷屏：${refs}${overflowDigests.length > 6 ? ` 等 ${overflowDigests.length} 项` : ''}。`,
          timestamp: overflowDigests[0]!.updatedAt,
          repository: repo,
        })
      }
    }

    // 5D. Cross-item linked progress (`linked_item_progress`):
    //     (a) PR references `Fixes/Closes/Resolves #N` -> notify Issue #N author (if different from PR author)
    //     (b) Confirmed `root_cause_dedup` decision -> notify duplicate sub-issue authors of primary issue progress
    const linkedIssueRx = /(?:fixes|closes|resolves|fix|close|resolve|关联|修复)\s*(?:issue\s*)?#(\d+)/gi
    for (const prItem of indexed) {
      if (prItem.kind !== 'pr' || !prItem.body) continue
      if (matchesLogin(prItem.author, viewer.login, strictCase)) continue
      const seenLinked = new Set<number>()
      let m: RegExpExecArray | null
      linkedIssueRx.lastIndex = 0
      while ((m = linkedIssueRx.exec(prItem.body)) !== null) {
        const issueNum = Number(m[1])
        if (!Number.isInteger(issueNum) || issueNum <= 0 || seenLinked.has(issueNum)) continue
        seenLinked.add(issueNum)
        const issueItem = indexedMap.get(`issue:${issueNum}`)
        if (!issueItem || !matchesLogin(issueItem.author, viewer.login, strictCase)) continue
        const prStateDesc = prItem.state === 'merged'
          ? '已合入目标分支'
          : prItem.state === 'closed'
            ? '已关闭'
            : '正在推进中'
        pushNotice({
          notificationId: `linked-pr:${issueNum}:pr:${prItem.number}:${prItem.state}`,
          category: 'linked_item_progress',
          severity: prItem.state === 'merged' ? 'success' : 'info',
          audienceReason: '关联 Issue 进展',
          targetKind: 'pr',
          targetNumber: prItem.number,
          targetTitle: prItem.title,
          title: `你提交的 Issue #${issueNum} 关联 PR #${prItem.number} ${prStateDesc}`,
          summary: `由 @${prItem.author} 提交的 PR #${prItem.number}（${prItem.title}）已关联修复你的 Issue #${issueNum}。`,
          recommendedAction: prItem.state === 'merged'
            ? '修复代码已合入，欢迎验证是否已彻底解决原问题。'
            : `可关注 PR #${prItem.number} 的评审进展或补充验收反馈。`,
          timestamp: prItem.updatedAt || nowIso,
          repository: repo,
        })
      }
    }
    for (const dec of confirmedDecisions) {
      if (dec.kind !== 'root_cause_dedup' || dec.relatedNumbers.length === 0) continue
      const primaryItem = indexedMap.get(`issue:${dec.primaryNumber}`)
      if (!primaryItem || matchesLogin(primaryItem.author, viewer.login, strictCase)) continue
      const primaryClosed = primaryItem.state === 'closed' || primaryItem.state === 'merged'
      const primaryAssignees = primaryItem.assignees
      if (!primaryClosed && primaryAssignees.length === 0) continue
      for (const dupNum of dec.relatedNumbers) {
        const dupItem = indexedMap.get(`issue:${dupNum}`)
        if (!dupItem || !matchesLogin(dupItem.author, viewer.login, strictCase)) continue
        const statusDesc = primaryClosed
          ? `主跟踪单 Issue #${dec.primaryNumber} 已闭环（${primaryItem.state}）`
          : `主跟踪单 Issue #${dec.primaryNumber} 已由 @${primaryAssignees.join(', @')} 接手推进`
        pushNotice({
          notificationId: `linked-dedup:${dupNum}:primary:${dec.primaryNumber}:${primaryItem.state}`,
          category: 'linked_item_progress',
          severity: primaryClosed ? 'success' : 'info',
          audienceReason: '同根主单进展同步',
          targetKind: 'issue',
          targetNumber: dec.primaryNumber,
          targetTitle: primaryItem.title,
          title: `你归并的 Issue #${dupNum} 所属${statusDesc}`,
          summary: `同根主单：Issue #${dec.primaryNumber}（${primaryItem.title}）。`,
          recommendedAction: primaryClosed
            ? '主跟踪单已完结，请验证原问题是否已解决。'
            : '后续修复进展将持续同步，无需重复跟踪。',
          timestamp: primaryItem.updatedAt || dec.confirmedAt || nowIso,
          repository: repo,
        })
      }
    }

    if (ctx.quotaContext) {
      const active = ctx.quotaContext.overflowDetected
      this.quotaState = { active, epoch: this.quotaState.epoch + (active && !this.quotaState.active ? 1 : 0) }
    }
    // 5E. Maintainer SLA draft timeout escalation (`sla_timeout_escalation`) & Quota overflow reroute (`quota_overflow_reroute`)
    if (viewer.capabilities.canViewMaintainerInbox && !viewer.candidateObservation) {
      const fallbacks = ctx.quotaContext?.fallbackMaintainers ?? []
      const isFallbackViewer = fallbacks.some(f => matchesLogin(f, viewer.login, strictCase))
      for (const card of ctx.visibleCards) {
        if (card.authorityStatus !== 'Hypothesis_Pending_Human_Decision' || card.scopeAccess === 'out_of_scope_readonly' || !card.heldDraft?.createdAt) continue
        const draftMs = Date.parse(card.heldDraft.createdAt)
        const ageHours = Number.isFinite(draftMs) ? (nowMs - draftMs) / 3_600_000 : 0
        if (ageHours < 24) continue
        const isRouted = card.routedMaintainers.some(m => matchesLogin(m, viewer.login, strictCase))
        if (!isRouted && !isFallbackViewer && viewer.role !== 'maintainer') continue
        const num = card.heldDraft.targetNumber ?? card.targetNumbers[0]
        const isPull = Boolean(card.heldDraft.isPull)
        const label = num ? `${isPull ? 'PR' : 'Issue'} #${num}` : card.cardId
        pushNotice({
          notificationId: `sla-draft:${card.heldDraft.actionId}:${Math.floor(ageHours / 24)}`,
          category: 'sla_timeout_escalation',
          severity: 'action_needed',
          audienceReason: isRouted ? '审批超时预警' : '备选维护者超时升级',
          targetKind: num ? (isPull ? 'pr' : 'issue') : 'repo',
          ...(num ? { targetNumber: num } : {}),
          targetTitle: card.title,
          title: `待审草稿超时预警：${label} 已等待审批 ${Math.floor(ageHours)} 小时`,
          summary: '该待审事项已超过 24 小时未处理，可能阻塞开发进度。',
          recommendedAction: '请前往「待决审批」尽快拍板放行或改判，防止贡献者长时等待。',
          timestamp: card.heldDraft.createdAt,
          repository: repo,
        })
      }

      // Maintainer approval quota overflow reroute alerts are currently disabled.
    }

    // 6. Read-only Ops Health Alerts ONLY for PolicyV2 `rbac.admins` (never exposes Admin Panel write endpoints!)
    if (viewer.isAdmin) {
      for (const alert of this.host.getOpsHealthAlerts?.() ?? []) {
        pushNotice({
          notificationId: alert.alertId,
          category: 'ops_health_alert',
          severity: alert.severity,
          audienceReason: '管理员只读运维知会',
          targetKind: 'repo',
          title: alert.title,
          summary: alert.summary,
          recommendedAction: 'MCP 网关与运维后台物理隔离，请前往 SA Admin Panel (3082) 核查处理。',
          timestamp: alert.timestamp,
          repository: repo,
        })
      }
    }

    // 7. Maintainer / Committer / scoped Candidate governance sync notifications (peer decisions, takeovers, auto-reconcile)
    if (viewer.capabilities.canViewMaintainerInbox) {
      for (const tk of ctx.activeTakeovers) {
        const parsed = parseCommunityTargetRef(tk.ticketId)
        const label = parsed ? `${parsed.kind === 'pr' ? 'PR' : 'Issue'} #${parsed.number}` : tk.ticketId
        pushNotice({
          notificationId: `takeover:${tk.ticketId}:${tk.generation}`,
          category: 'governance_decision_sync',
          severity: 'info',
          deliveryLevel: matchesLogin(tk.initiatedBy, viewer.login, strictCase) ? 'silent' : 'unread_dot',
          audienceReason: matchesLogin(tk.initiatedBy, viewer.login, strictCase) ? '你已接管' : '同仓维护协同',
          targetKind: parsed ? parsed.kind : 'repo',
          ...(parsed ? { targetNumber: parsed.number } : {}),
          title: `人工接管生效中：${label}（接管人 @${tk.initiatedBy}）`,
          summary: `该工单的自动处理与外发写入已由策略闸门 ③ 暂停，避免与人工介入冲突。`,
          timestamp: tk.initiatedAt,
          repository: repo,
        })
      }

      const formatGovernanceActionChinese = (action: string): string => {
        if (action === 'approve_draft:assign_reviewer') return '审批指派责任人'
        if (action === 'approve_draft:set_labels') return '审批同步标签'
        if (action === 'approve_draft:publish_review') return '审批发布代码评审'
        if (action.startsWith('approve_draft')) return '审批发布治理结论'
        if (action === 'discard_draft') return '否决待审草稿'
        if (action === 'review_decision:pass_and_continue') return '改判通过并放行'
        if (action === 'review_decision:allow_bypass') return '误判豁免放行'
        if (action === 'review_decision:close_current') return '确认重复并关闭当前单'
        if (action === 'review_decision:keep_all_linked') return '确认全部保留并关联跟进'
        if (action === 'review_decision:keep_independent') return '全部保留·判为独立单并放行'
        if (action === 'review_decision:start_assisted_fix') return '批准启动文档自动修复'
        if (action === 'review_decision:decline_assisted_fix') return '暂不启动文档自动修复'
        if (action === 'review_decision:start_ai_review') return '开启 AI 代码检视'
        if (action === 'review_decision:skip_ai_review') return '暂不开启 AI 代码检视'
        if (action === 'review_decision:start_ai_code_update') return '启动 AI 按检视意见更新代码'
        if (action === 'review_decision:merge_pr_directly') return '直接合入 PR'
        if (action === 'review_decision:skip_ai_code_update') return '暂不启动 AI 更新代码'
        if (action === 'review_decision:skip_publish') return '记录评审结论（跳过外发）'
        if (action.startsWith('review_decision:')) return '提交步骤评审结论'
        if (action === 'confirm_dedup_decision') return '确认全部保留并关联跟进'
        if (action === 'close_current_duplicate_decision') return '确认重复并关闭当前单'
        if (action === 'keep_independent_decision') return '全部保留·判为独立单（dedup-override）'
        if (action === 'confirm_pr_selection') return '确认 PR 选稿与主审'
        if (action === 'assign_with_co_reviewer') return '确认主审与陪审结对'
        if (action === 'batch_quarantine_confirm') return '确认维持风控隔离'
        if (action === 'grant_guard_override') return '授予风控豁免放行'
        if (action === 'resume_takeover') return '解除人工接管并恢复推进'
        return '治理操作'
      }
      const cleanUserFacingNote = (note: string | undefined): string =>
        redactDiagnosticText(
          (note ?? '')
            .replace(/已通过\s*PolicyEngineBridge\s*执行\s*[a-z_]+\s*草稿\s*\([^)]+\)\s*(?:并同步至\s*SA\s*策略状态库)?/gi, '已完成审批并同步至远端平台')
            .replace(/\s*\(draft_ev_[^)]+\)/gi, '')
            .replace(/\s*\(CARD-[^)]+\)/gi, '')
            .trim(),
          220,
        )

      for (const rcpt of ctx.recentAuditReceipts.slice(0, 10)) {
        if (typeof rcpt.targetRef !== 'string' || typeof rcpt.action !== 'string') continue
        const parsedTarget = /^(PR|Issue)#(\d+)/i.exec(rcpt.targetRef)
        const targetKind: 'issue' | 'pr' | 'repo' = parsedTarget
          ? (parsedTarget[1]!.toLowerCase() === 'pr' ? 'pr' : 'issue')
          : 'repo'
        const targetNumber = parsedTarget ? Number(parsedTarget[2]) : undefined
        const cleanTargetRef = parsedTarget ? `${parsedTarget[1]} #${parsedTarget[2]}` : rcpt.targetRef.replace(/\s*\([^)]+\)\s*$/, '')
        if (rcpt.action === 'target_state_reconcile') {
          const targetItemForReconcile = targetNumber && targetKind !== 'repo'
            ? indexedMap.get(`${targetKind}:${targetNumber}`)
            : undefined
          const reconcileLowLabels = (targetItemForReconcile?.labels ?? []).map(l => l.toLowerCase())
          const reconcilePreTriageBlocked = reconcileLowLabels.some(l =>
            l === 'rate-limited' || l === 'duplicate' || l === 'issue-check-failed' || l === 'pr-check-failed'
            || l === 'needs-human-review' || l === 'invalid' || l === 'needs-confirm' || l === 'needs-confirmation' || l === 'needs-more-info',
          )
          const suppressPreTriageReconcile = viewer.capabilities.canViewMaintainerInbox
            && targetItemForReconcile
            && !matchesLogin(targetItemForReconcile.author, viewer.login, strictCase)
            && targetItemForReconcile.assignees.length === 0
            && (
              effectiveItemStage(targetItemForReconcile) === 'I0'
              || effectiveItemStage(targetItemForReconcile) === 'P0'
              || reconcilePreTriageBlocked
            )
          if (!suppressPreTriageReconcile) {
            pushNotice({
              notificationId: `reconcile:${rcpt.receiptId}`,
              category: 'lifecycle_terminal',
              severity: 'info',
              audienceReason: '状态自动同步',
              targetKind,
              ...(targetNumber ? { targetNumber } : {}),
              title: `工单终态自动同步：${cleanTargetRef}`,
              summary: cleanUserFacingNote(rcpt.platformNote),
              timestamp: rcpt.timestamp,
              repository: repo,
            })
          }
        } else if (
          rcpt.action.startsWith('approve_draft')
          || rcpt.action.startsWith('review_decision:')
          || rcpt.action === 'discard_draft'
          || rcpt.action === 'confirm_dedup_decision'
          || rcpt.action === 'close_current_duplicate_decision'
          || rcpt.action === 'confirm_pr_selection'
          || rcpt.action === 'assign_with_co_reviewer'
          || rcpt.action === 'batch_quarantine_confirm'
          || rcpt.action === 'grant_guard_override'
          || rcpt.action === 'keep_independent_decision'
          || rcpt.action === 'resume_takeover'
        ) {
          const isSelf = matchesLogin(rcpt.operatorLogin, viewer.login, strictCase)
          const actionSummaryLabel = formatGovernanceActionChinese(rcpt.action)
          const cleanedNote = cleanUserFacingNote(rcpt.platformNote)
          const cleanDecisionSummary = cleanedNote
            ? `结论：${actionSummaryLabel}｜${cleanedNote}`
            : `结论：${actionSummaryLabel}。`
          pushNotice({
            notificationId: `gov-sync:${rcpt.receiptId}`,
            category: 'governance_decision_sync',
            severity: 'info',
            deliveryLevel: isSelf ? 'silent' : 'unread_dot',
            actionIntent: 'fyi',
            audienceReason: isSelf ? '我的操作留痕' : '同仓维护协同',
            targetKind,
            ...(targetNumber ? { targetNumber } : {}),
            title: `@${rcpt.operatorLogin} 已完成「${rcpt.stepLabel ?? actionSummaryLabel}」（${cleanTargetRef}）`,
            summary: cleanDecisionSummary,
            timestamp: rcpt.timestamp,
            repository: repo,
          })
        }
      }
    }

    // Retain prior milestone notices per contributor/target so newer phase notices (e.g. norm check)
    // do not erase earlier timeline notices (e.g. intake rate-limit hold). Superseded notices are
    // downgraded to historical read-only FYI entries so they never produce stale urgent popups.
    const isRetainableMilestone = (n: RoleNotificationItem): boolean => Boolean(
      n.targetKind !== 'repo'
      && n.targetNumber
      && (
        n.notificationId.startsWith('guard-fyi:')
        || n.notificationId.startsWith('guard-released:')
        || n.notificationId.startsWith('remediate:')
        || n.notificationId.startsWith('unblocked:')
        || n.notificationId.startsWith('author-triaged:')
        || n.notificationId.startsWith('appeal-resolved:')
      ),
    )
    const historyKey = `${viewer.platform}::${repo.toLowerCase()}::${viewer.role}::${viewer.login}`
    let viewerHistory = this.contributorNoticeHistory.get(historyKey)
    if (!viewerHistory) {
      viewerHistory = new Map<string, RoleNotificationItem>()
      this.contributorNoticeHistory.set(historyKey, viewerHistory)
    }
    const activeTargetKeys = new Set<string>()
    for (const n of byId.values()) {
      if (n.targetKind !== 'repo' && n.targetNumber) {
        activeTargetKeys.add(`${n.targetKind}:${n.targetNumber}`)
      }
      if (isRetainableMilestone(n)) {
        viewerHistory.set(n.notificationId, n)
      }
    }
    // Cap history size per viewer to prevent unbounded growth.
    if (viewerHistory.size > 120) {
      const oldestKeys = [...viewerHistory.entries()]
        .sort((a, b) => Date.parse(a[1].timestamp) - Date.parse(b[1].timestamp))
        .slice(0, viewerHistory.size - 120)
        .map(([k]) => k)
      for (const k of oldestKeys) viewerHistory.delete(k)
    }
    for (const [histId, prev] of viewerHistory.entries()) {
      if (byId.has(histId)) continue
      if (prev.targetKind === 'repo' || !prev.targetNumber) continue
      const tKey = `${prev.targetKind}:${prev.targetNumber}`
      if (!activeTargetKeys.has(tKey)) continue
      // Once an item has reached a terminal closed/merged notice, do not keep resurfacing superseded open-phase cards.
      const hasTerminalForTarget = [...byId.values()].some(
        cur => cur.targetKind === prev.targetKind && cur.targetNumber === prev.targetNumber && cur.category === 'lifecycle_terminal',
      )
      if (hasTerminalForTarget) continue
      const hasNewerMilestoneForTarget = [...byId.values()].some(
        cur => cur.targetKind === prev.targetKind && cur.targetNumber === prev.targetNumber && cur.notificationId !== histId,
      )
      if (!hasNewerMilestoneForTarget) continue
      const { recommendedAction: _dropAction, localCodingAgentCommand: _dropCmd, remediationAction: _dropRepair, ...restPrev } = prev
      byId.set(histId, {
        ...restPrev,
        category: 'governance_decision_sync',
        severity: 'info',
        deliveryLevel: 'unread_dot',
        actionIntent: 'fyi',
      })
    }

    return [...byId.values()]
      .sort(compareNotifications)
      .slice(0, 50)
  }

  async reviewHeldDraft(
    token: string | undefined,
    params: {
      readonly actionId: string
      readonly decision: 'approve' | 'discard'
      readonly editedBody?: string
      readonly finalOutcome?: string
      readonly addLabels?: string
      readonly removeLabels?: string
      readonly assigneeLogin?: string
      readonly reviewEvent?: string
      readonly verdictResult?: string
      readonly conclusionReason?: string
      readonly nextStep?: string
      readonly note?: string
      readonly skipPublicWrite?: boolean
    },
  ): Promise<{
    readonly ok: true
    readonly decision: 'approve' | 'discard'
    readonly receipt: OutboundGovernanceReceipt
  }> {
    const viewer = await this.authenticate(token)
    if (!isValidGovernanceMarkerId(params.actionId)) {
      throw new GatewayDomainError(400, 'INVALID_GOVERNANCE_MARKER_ID', `草稿标识 "${params.actionId}" 含非法字符。`)
    }
    const preAuthMandate = this.assertCanMutateMaintainerDecision(viewer, `审发待审草稿 ${params.actionId}`)

    const queue = this.host.gatedForge.draftQueue
    const idx = queue.findIndex(entry => draftActionId(entry) === params.actionId)
    const resolution = this.host.getDraftResolution?.(params.actionId)
    const receipt = this.host.listAuditReceipts().find(r => r.actionId === params.actionId && (!r.repository || r.repository === this.host.repository))
    const parsed = receipt && typeof receipt.targetRef === 'string'
      ? parseCommunityTargetRef(receipt.targetRef.replace(/\s*\([^)]+\)$/, ''))
      : undefined
    const resolvedTarget = resolution?.targetNumber ?? parsed?.number
    if (idx < 0) {
      if (resolution || receipt) {
        // Recheck target authorization before disclosing who handled a removed card.
        if (resolvedTarget) {
          const resolvedIsPull = resolution?.isPull ?? parsed?.kind === 'pr'
          const context = await this.resolveTargetContext([resolvedTarget], resolvedIsPull)
          if (resolvedIsPull || viewer.role !== 'committer') {
            this.assertAuthorizedForTargetScope(viewer, context.changedPaths, '查看待审事项处理状态')
          }
        } else if (viewer.role !== 'maintainer') {
          throw new GatewayDomainError(403, 'TARGET_SCOPE_REQUIRED', '无法确认该事项的授权范围。')
        }
        throw this.draftHandledError(resolution?.operatorLogin ?? receipt?.operatorLogin, resolution?.resolvedAt ?? receipt?.timestamp, resolution?.status ?? (receipt?.action === 'discard_draft' ? 'discarded' : 'approved'))
      }
      throw new GatewayDomainError(404, 'DRAFT_NOT_FOUND', '待审事项不存在，请刷新列表。')
    }
    const entry = projectedDraft(queue[idx]!)
    if (!isValidGovernanceMarkerId(entry.actionId)) {
      throw new GatewayDomainError(400, 'INVALID_GOVERNANCE_MARKER_ID', '队列中草稿 actionId 非法，拒绝拼接治理标记。')
    }

    const targetNum = entry.targetNumber ?? 0
    const isPull = Boolean(entry.isPull)
    const targetCtx = targetNum
      ? await this.resolveTargetContext([targetNum], isPull)
      : { changedPaths: [] as readonly string[] }

    const compiledPolicyForDraft = this.host.hub.currentPolicy()
    const strictCaseForDraft = compiledPolicyForDraft.admission.sigRoster?.strictCaseGitcodeId ?? true
    const draftOpName = typeof entry.payload?.op === 'string' ? entry.payload.op : undefined
    const targetIndexedItem = this.host.listIndexedItems().find(i => i.number === targetNum && (i.kind === 'pr') === isPull)
    const isAssignedOwner = Boolean(
      entry.routedMaintainers.some(m => matchesLogin(m, viewer.login, strictCaseForDraft))
      || targetIndexedItem?.assignees.some(a => matchesLogin(a, viewer.login, strictCaseForDraft)),
    )
    const isRoutedCommitterOwnerDraft = viewer.role === 'committer'
      && isAssignedOwner
      && (!isPull || draftOpName === 'startPrReview' || draftOpName === 'startPrAiCodeUpdate')
    if (!isRoutedCommitterOwnerDraft) {
      this.assertAuthorizedForTargetScope(
        viewer,
        targetCtx.changedPaths,
        `审发 ${isPull ? 'PR' : 'Issue'} #${targetNum} 待审草稿`,
      )
    }
    const mandate = !isRoutedCommitterOwnerDraft && targetCtx.changedPaths.length > 0 && viewer.role !== 'maintainer'
      ? this.assertCanMutateMaintainerDecision(viewer, `审发待审草稿 ${params.actionId}`, targetCtx.changedPaths)
      : preAuthMandate

    const stepLabel = this.buildStructuredDraftReview(entry, [], this.host.hub.currentPolicy(), this.host.listIndexedItems().find(i => i.number === targetNum && (i.kind === 'pr') === isPull)).analysis.stepLabel
    const canonicalActionId = entry.actionId
    const lockKey = `${this.host.gatedForge.source}:${this.host.repository}:${canonicalActionId}`
    const busy = inFlightDraftActions.get(lockKey)
    if (busy) throw this.draftHandledError(busy.operator, busy.startedAt, 'processing')
    const completed = this.host.getDraftResolution
      ? this.host.getDraftResolution(canonicalActionId)
      : this.host.listAuditReceipts().find(r => r.actionId === canonicalActionId)
    if (completed) {
      throw this.draftHandledError(completed.operatorLogin,
        'resolvedAt' in completed ? completed.resolvedAt : 'timestamp' in completed ? completed.timestamp : undefined,
        'status' in completed ? completed.status : completed.action === 'discard_draft' ? 'discarded' : 'approved')
    }
    inFlightDraftActions.set(lockKey, { operator: viewer.login, startedAt: new Date().toISOString() })
    try {
      const override: DraftDecisionOverrideInput | undefined = (
        params.finalOutcome !== undefined
        || params.addLabels !== undefined
        || params.removeLabels !== undefined
        || params.assigneeLogin !== undefined
        || params.reviewEvent !== undefined
        || params.verdictResult !== undefined
        || params.conclusionReason !== undefined
        || params.nextStep !== undefined
        || params.note !== undefined
        || params.skipPublicWrite !== undefined
      )
        ? {
            ...(params.finalOutcome !== undefined ? { finalOutcome: params.finalOutcome } : {}),
            ...(params.addLabels !== undefined ? { addLabels: params.addLabels } : {}),
            ...(params.removeLabels !== undefined ? { removeLabels: params.removeLabels } : {}),
            ...(params.assigneeLogin !== undefined ? { assigneeLogin: params.assigneeLogin } : {}),
            ...(params.reviewEvent !== undefined ? { reviewEvent: params.reviewEvent } : {}),
            ...(params.verdictResult !== undefined ? { verdictResult: params.verdictResult } : {}),
            ...(params.conclusionReason !== undefined ? { conclusionReason: params.conclusionReason } : {}),
            ...(params.nextStep !== undefined ? { nextStep: params.nextStep } : {}),
            ...(params.note !== undefined ? { note: params.note } : {}),
            ...(params.skipPublicWrite !== undefined ? { skipPublicWrite: params.skipPublicWrite } : {}),
          }
        : undefined
      const UNBLOCK_OUTCOMES = new Set(['pass_and_continue', 'allow_bypass', 'keep_independent', 'keep_all_linked', 'keep_open'])
      const isFlipUnblock = Boolean(override?.finalOutcome && UNBLOCK_OUTCOMES.has(override.finalOutcome))
      const rawDraftBody = typeof entry.payload.body === 'string' ? entry.payload.body : undefined
      const parsedOriginalDraft = rawDraftBody ? this.parseStructuredGovernanceComment(rawDraftBody) : undefined
      const normField = (v: string | undefined) => (v ?? '').replace(/\s+/g, ' ').trim()
      const buildUnblockConclusion = (
        outcome: string,
        scenarioId: string | undefined,
        pull: boolean,
      ): { heading: string; checkName: string; verdict: string; reason: string; nextStep: string } => {
        if (outcome === 'allow_bypass') {
          return {
            heading: '准入安全风控：维护者已核验放行',
            checkName: '准入安全风控（intake-guard）',
            verdict: '已核验放行（guard-override）',
            reason: '经维护者人工核验，已添加 `guard-override` 标签解除准入提交频控/安全风控暂缓，本单恢复进入后续自动化处理队列。',
            nextStep: '系统将自动续跑后续同根查重与规范性检查，请留意原帖与动态知会进展。',
          }
        }
        if (outcome === 'keep_all_linked') {
          const baseReason = parsedOriginalDraft?.reason?.trim()
          return {
            heading: '同根查重与归并：维护者确认全部保留并关联跟进',
            checkName: '同根查重（intake-dedup）',
            verdict: '全部保留·关联跟进',
            reason: baseReason
              ? `${baseReason}（经维护者核对，确认保留当前单与历史关联单全部开启并关联跟进）`
              : '经维护者人工核对，本单与历史单存在同根关联但均具独立跟踪价值，已确认全部保留开启并关联跟进。',
            nextStep: '当前单与历史关联单全部保持开启，系统将继续推进后续检查与分诊流程。',
          }
        }
        if (outcome === 'keep_independent') {
          return {
            heading: '同根查重与归并：维护者判为独立单放行',
            checkName: '同根查重（intake-dedup）',
            verdict: '独立事项（dedup-override）',
            reason: '经维护者人工核对，本单与历史单存在独立根因或差异，已添加 `dedup-override` 标签按独立事项放行。',
            nextStep: '全部单保持开启，系统将按独立事项继续后续检查与分诊流程。',
          }
        }
        if (outcome === 'keep_open') {
          return {
            heading: '生命周期追踪：维护者确认保持开启',
            checkName: '生命周期追踪（stale-lifecycle）',
            verdict: '保持开启',
            reason: '经维护者确认，本事项仍在跟进中，已移除 `stale` 标签保持开启状态。',
            nextStep: '后续进展将按正常流程持续跟踪。',
          }
        }
        if (pull || scenarioId === 'intake_coarse_screening') {
          return {
            heading: 'PR 前置规范检查：维护者改判放行',
            checkName: 'PR 规范检查（pr-check）',
            verdict: '已通过（维护者放行）',
            reason: '经维护者人工核验，本 PR 已改判放行并恢复后续代码评审与门禁流程。',
            nextStep: '系统将自动继续触发代码评审与门禁检查。',
          }
        }
        return {
          heading: 'Issue 规范检查：维护者改判放行',
          checkName: 'Issue 规范检查（issue-check）',
          verdict: '已通过（维护者放行）',
          reason: '经维护者人工核验，本 Issue 已满足推进条件，已添加 `issue-check-passed` 标签放行。',
          nextStep: '系统将自动继续执行后续处理与分诊流程。',
        }
      }
      const submittedMatchesOriginalBlockedDraft = Boolean(
        isFlipUnblock
        && parsedOriginalDraft
        && (!params.verdictResult?.trim() || normField(params.verdictResult) === normField(parsedOriginalDraft.verdict))
        && (!params.conclusionReason?.trim() || normField(params.conclusionReason) === normField(parsedOriginalDraft.reason || parsedOriginalDraft.cleanPlainText))
        && (!params.nextStep?.trim() || normField(params.nextStep) === normField(parsedOriginalDraft.nextStep)),
      )
      const hasStructuredConclusionEdits = Boolean(
        (params.verdictResult !== undefined && params.verdictResult.trim())
        || (params.conclusionReason !== undefined && params.conclusionReason.trim())
        || (params.nextStep !== undefined && params.nextStep.trim()),
      )
      const isDedupClosingDraft = Boolean(rawDraftBody && /重复单|重复问题|已自动关闭|建议关闭|归并关闭/.test(rawDraftBody))
      const preserveOriginalRelatedDraft = Boolean(
        override?.finalOutcome === 'keep_all_linked'
        && rawDraftBody
        && !isDedupClosingDraft
        && !hasStructuredConclusionEdits,
      )
      const shouldRewriteAsCloseCurrent = Boolean(
        override?.finalOutcome === 'close_current'
        && entry.scenarioId === 'issue_root_cause_dedup'
        && !isDedupClosingDraft
        && !hasStructuredConclusionEdits,
      )
      // If maintainer edited structured conclusion fields without manually overriding raw Markdown, rebuild clean standardized Markdown!
      // When flipping a blocked draft to an unblock outcome without editing the old blocked text, auto-generate the release conclusion so we never post stale "blocked" text on a released item.
      const effectiveEditedBody = (params.editedBody !== undefined && params.editedBody.trim())
        ? params.editedBody
        : (shouldRewriteAsCloseCurrent
            ? (() => {
                const baseReason = parsedOriginalDraft?.reason?.trim()
                return [
                  '### 同根查重与归并：维护者确认重复并关闭当前单',
                  '',
                  '| 检查项 | 结论 |',
                  '| --- | --- |',
                  '| **同根查重（intake-dedup）** | **重复单·已关闭当前单** |',
                  '',
                  `- **结论说明**：${baseReason ? `${baseReason}（经维护者核对确认为重复单，已关闭当前${isPull ? ' PR' : ' Issue'}）` : `经维护者人工核对，本${isPull ? ' PR' : ' Issue'} 与已有历史单属于同一问题，已标记 duplicate 并关闭当前单。`}`,
                  '',
                  '**下一步建议**：已标记 `duplicate` 并关闭当前单，后续讨论与修复请在关联历史单中继续跟进。',
                ].join('\n')
              })()
            : (preserveOriginalRelatedDraft
                ? rawDraftBody
                : (isFlipUnblock && (submittedMatchesOriginalBlockedDraft || !hasStructuredConclusionEdits)
                    ? (() => {
                        const u = buildUnblockConclusion(override!.finalOutcome!, entry.scenarioId, isPull)
                        return [
                          `### ${u.heading}`,
                          '',
                          '| 检查项 | 结论 |',
                          '| --- | --- |',
                          `| **${u.checkName}** | **${u.verdict}** |`,
                          '',
                          `- **结论说明**：${u.reason}`,
                          '',
                          `**下一步建议**：${u.nextStep}`,
                        ].join('\n')
                      })()
                    : (hasStructuredConclusionEdits
                        ? this.rebuildGovernanceCommentFromFields(rawDraftBody, {
                            verdictResult: params.verdictResult,
                            conclusionReason: params.conclusionReason,
                            nextStep: params.nextStep,
                          })
                        : undefined))))
      // Never leak pre-filled AI execution prompts (`请针对文档类 Issue #...` / `请根据 PR #...`) into user-facing audit notes
      // or into unrelated outcomes such as `merge_pr_directly`, `skip_ai_code_update`, `decline_assisted_fix`, `skip_ai_review`.
      const isInstructionPromptNote = (entry.payload.op === 'startAssistedFix' || entry.payload.op === 'startPrAiCodeUpdate')
        && Boolean(params.note?.trim())
      const suppressesNoteInReceipt = isInstructionPromptNote
        || override?.finalOutcome === 'merge_pr_directly'
        || override?.finalOutcome === 'skip_ai_code_update'
        || override?.finalOutcome === 'decline_assisted_fix'
        || override?.finalOutcome === 'skip_ai_review'
      const noteSuffix = (!suppressesNoteInReceipt && params.note?.trim()) ? `（维护者备注：${params.note.trim()}）` : ''
      const isSkipPublic = Boolean(
        override?.skipPublicWrite
        || override?.finalOutcome === 'skip_publish'
        || (entry.payload.op === 'startAssistedFix' && override?.finalOutcome === 'decline_assisted_fix')
        || (entry.payload.op === 'startPrReview' && override?.finalOutcome === 'skip_ai_review')
        || (entry.payload.op === 'startPrAiCodeUpdate' && override?.finalOutcome === 'skip_ai_code_update'),
      )

      if (params.decision === 'discard') {
        let discardNote = `维护者已否决并跳过该步骤草稿，平台保持零发帖${noteSuffix}。`
        if (this.host.executeHeldDraftAction) {
          const execRes = await this.host.executeHeldDraftAction({
            actionId: entry.actionId,
            kind: entry.kind,
            operatorLogin: viewer.login,
            decision: 'discard',
            ...(override ? { override } : {}),
            ...(targetCtx.changedPaths.length > 0 ? { changedPaths: targetCtx.changedPaths } : {}),
          })
          if (!execRes.ok) throw new GatewayDomainError(409, execRes.code ?? 'DRAFT_ACTION_EXECUTION_FAILED', execRes.error ?? '草稿处理失败', execRes.details)
          if (execRes.ok && execRes.note) discardNote = `${execRes.note}${noteSuffix}`
        } else {
          this.host.onHeldDraftResolved?.(entry.actionId, 'discard', viewer.login)
        }
        const stillIdx = queue.findIndex(item => draftActionId(item) === canonicalActionId)
        if (stillIdx >= 0) queue.splice(stillIdx, 1)
        const receipt = this.recordReceipt({
          viewer,
          actionId: canonicalActionId,
          stepLabel,
          action: 'discard_draft',
          targetRef: `${isPull ? 'PR' : 'Issue'}#${targetNum || '?'} (${entry.actionId})`,
          gateVerdict: 'discarded_by_maintainer',
          trace: entry.trace,
          platformNote: discardNote,
        })
        return { ok: true, decision: 'discard', receipt }
      }

      // Non-comment held drafts (e.g. `set_labels`, `assign_reviewer`, `publishReview`, `updateComment`, `closeIssue`, `merge`)
      // OR structured override/skip-publish decisions route through the host's typed executor.
      const communityTargetRef = targetNum ? formatCommunityTargetRef(isPull ? 'pr' : 'issue', targetNum) : undefined
      const frozenRef = (targetCtx.goalTicketId && this.host.hub.writeLeases.isTicketFrozen(targetCtx.goalTicketId))
        ? targetCtx.goalTicketId
        : (communityTargetRef && this.host.hub.writeLeases.isTicketFrozen(communityTargetRef) ? communityTargetRef : undefined)

      if (isSkipPublic) {
        let skipNote = `维护者已完成本步骤评审（仅记录结论，跳过平台外发）${noteSuffix}。`
        if (this.host.executeHeldDraftAction) {
          const execRes = await this.host.executeHeldDraftAction({
            actionId: entry.actionId,
            kind: entry.kind,
            operatorLogin: viewer.login,
            decision: 'approve',
            override: { ...override, skipPublicWrite: true },
            ...(targetCtx.changedPaths.length > 0 ? { changedPaths: targetCtx.changedPaths } : {}),
          })
          if (!execRes.ok) {
            throw new GatewayDomainError(409, execRes.code ?? 'DRAFT_ACTION_EXECUTION_FAILED', execRes.error ?? '记录评审结论失败', execRes.details)
          }
          if (execRes.note) skipNote = `${execRes.note}${noteSuffix}`
        } else {
          this.host.onHeldDraftResolved?.(entry.actionId, 'approve', viewer.login)
        }
        const stillIdx = queue.findIndex(item => draftActionId(item) === canonicalActionId)
        if (stillIdx >= 0) queue.splice(stillIdx, 1)
        const receipt = this.recordReceipt({
          viewer,
          actionId: canonicalActionId,
          stepLabel,
          action: `review_decision:${override?.finalOutcome ?? 'skip_publish'}`,
          targetRef: `${isPull ? 'PR' : 'Issue'}#${targetNum || '?'} (${entry.actionId})`,
          gateVerdict: 'reviewed_no_public_write',
          trace: entry.trace,
          platformNote: skipNote,
        })
        return { ok: true, decision: 'approve', receipt }
      }

      const isStandardCommentDraft = entry.kind === 'post_comment' && entry.payload.op !== 'updateComment' && entry.payload.op !== 'startPrReview'
      if (!isStandardCommentDraft || isFlipUnblock) {
        if (frozenRef) {
          const frozenLabel = parseCommunityTargetRef(frozenRef)?.displayLabel ?? frozenRef
          throw new GatewayDomainError(
            409,
            'GATE3_INTERCEPT_TICKET_TAKEN_OVER_OR_LEASE_REVOKED',
            `出口策略闸门 ③ 截停回写：${frozenLabel} 当前处于人工接管冻结状态。`,
          )
        }
        if (!this.host.executeHeldDraftAction) {
          throw new GatewayDomainError(
            400,
            'UNSUPPORTED_NON_COMMENT_DRAFT',
            `草稿 ${entry.actionId} 属于非评论类或改判动作 (${override?.finalOutcome ?? entry.kind})，当前宿主未配置对应执行器，请通过 SA 策略中心审批执行。`,
          )
        }
        let safeEditedBody: string | undefined
        const originalDraftBody = typeof entry.payload.body === 'string' ? entry.payload.body : undefined
        if (effectiveEditedBody !== undefined && effectiveEditedBody.trim()) {
          const rendered = renderConfirmedPublicComment({
            markerId: entry.actionId,
            rawBody: effectiveEditedBody.trim(),
            footerLine: `_经维护者 @${viewer.login} 原位评审确认发布_`,
            ...(originalDraftBody ? { preserveSaMarkersFrom: originalDraftBody } : {}),
          })
          if (!rendered.ok) {
            throw new GatewayDomainError(400, rendered.errorCode, rendered.message)
          }
          safeEditedBody = rendered.renderedBody
        }
        const execRes = await this.host.executeHeldDraftAction({
          actionId: entry.actionId,
          kind: entry.kind,
          operatorLogin: viewer.login,
          decision: 'approve',
          ...(safeEditedBody !== undefined ? { editedBody: safeEditedBody } : {}),
          ...(override ? { override } : {}),
          ...(targetCtx.changedPaths.length > 0 ? { changedPaths: targetCtx.changedPaths } : {}),
        })
        if (!execRes.ok) {
          throw new GatewayDomainError(409, execRes.code ?? 'DRAFT_ACTION_EXECUTION_FAILED', execRes.error ?? '草稿执行失败', execRes.details)
        }
        const stillIdx = queue.findIndex(item => draftActionId(item) === canonicalActionId)
        if (stillIdx >= 0) queue.splice(stillIdx, 1)
        this.host.onHeldDraftResolved?.(entry.actionId, 'approve', viewer.login)
        const receipt = this.recordReceipt({
          viewer,
          actionId: canonicalActionId,
          stepLabel,
          action: override?.finalOutcome ? `review_decision:${override.finalOutcome}` : `approve_draft:${entry.kind}`,
          targetRef: `${isPull ? 'PR' : 'Issue'}#${targetNum || '?'} (${entry.actionId})`,
          gateVerdict: 'send_auto',
          trace: {
            snapshotId: mandate.pinnedSnapshot.snapshotId,
            evaluatedDomainHash: mandate.pinnedSnapshot.domains.egress,
            baselineCommitSha: mandate.pinnedSnapshot.baselineCommitSha,
            gate: 'G3_EGRESS',
            effectiveMode: 'auto',
            circuitTripped: false,
            reasonCode: 'EXPLICIT_MAINTAINER_DRAFT_APPROVED',
          },
          platformNote: `${execRes.note ?? `已执行 ${entry.kind} 待审草稿 (${entry.actionId})。`}${noteSuffix}`,
        })
        return { ok: true, decision: 'approve', receipt }
      }

      const originalDraftBody = typeof entry.payload.body === 'string' ? entry.payload.body : undefined
      const rawBody = (effectiveEditedBody ?? originalDraftBody ?? '').trim()
      // Preserve exact whitelisted SA plugin markers (e.g. `<!-- dsh-superagent-issue-check -->`) ONLY when
      // delivering through the real SA PolicyEngineBridge executor (which uses the unwrapped raw forge after RBAC
      // approval so the marker cannot re-trigger Gate ③ draft-holding, while allowing SA plugins to update their
      // own comments in place on subsequent edits).
      const shouldPreserveSaMarkers = Boolean(this.host.executeHeldDraftAction && originalDraftBody)
      const rendered = renderConfirmedPublicComment({
        markerId: entry.actionId,
        rawBody,
        footerLine: `_经维护者 @${viewer.login} 原位审阅确认发布_`,
        ...(shouldPreserveSaMarkers ? { preserveSaMarkersFrom: originalDraftBody } : {}),
      })
      if (!rendered.ok) {
        throw new GatewayDomainError(400, rendered.errorCode, rendered.message)
      }

      // Unified SA execution path (Fix 4): when the host provides `executeHeldDraftAction` (i.e. real SA PolicyEngineBridge),
      // always execute approved comment drafts via `PolicyEngineBridge.resolveDraft()` with the sanitized/rendered body
      // (after enforcing takeover freeze here) so 3088 and 3082 have 100% identical delivery semantics even on circuit-tripped
      // or dual-host scenarios. Standalone/in-memory hosts without `executeHeldDraftAction` fall through to `gatedForge.withScope`.
      const draftOriginSource = typeof entry.payload.source === 'string' ? entry.payload.source : undefined
      if (this.host.executeHeldDraftAction) {
        if (frozenRef) {
          const frozenLabel = parseCommunityTargetRef(frozenRef)?.displayLabel ?? frozenRef
          throw new GatewayDomainError(
            409,
            'GATE3_INTERCEPT_TICKET_TAKEN_OVER_OR_LEASE_REVOKED',
            `出口策略闸门 ③ 截停回写：${frozenLabel} 当前处于人工接管冻结状态。`,
          )
        }
        const execRes = await this.host.executeHeldDraftAction({
          actionId: entry.actionId,
          kind: entry.kind,
          operatorLogin: viewer.login,
          decision: 'approve',
          editedBody: rendered.renderedBody,
          ...(override ? { override } : {}),
          ...(targetCtx.changedPaths.length > 0 ? { changedPaths: targetCtx.changedPaths } : {}),
        })
        if (!execRes.ok) {
          throw new GatewayDomainError(409, execRes.code ?? 'DRAFT_ACTION_EXECUTION_FAILED', execRes.error ?? '评论草稿执行失败', execRes.details)
        }
        const stillIdx = queue.findIndex(item => draftActionId(item) === canonicalActionId)
        if (stillIdx >= 0) queue.splice(stillIdx, 1)
        this.host.onHeldDraftResolved?.(entry.actionId, 'approve', viewer.login)
        const targetPrefix = draftOriginSource && draftOriginSource !== this.host.gatedForge.source
          ? `${draftOriginSource}:`
          : ''
        const receipt = this.recordReceipt({
          viewer,
          actionId: canonicalActionId,
          stepLabel,
          action: override?.finalOutcome ? `review_decision:${override.finalOutcome}` : 'approve_draft',
          targetRef: `${targetPrefix}${isPull ? 'PR' : 'Issue'}#${targetNum} (${entry.actionId})`,
          gateVerdict: 'send_auto',
          trace: {
            snapshotId: mandate.pinnedSnapshot.snapshotId,
            evaluatedDomainHash: mandate.pinnedSnapshot.domains.egress,
            baselineCommitSha: mandate.pinnedSnapshot.baselineCommitSha,
            gate: 'G3_EGRESS',
            effectiveMode: 'auto',
            circuitTripped: false,
            reasonCode: 'EXPLICIT_MAINTAINER_DRAFT_APPROVED',
          },
          platformNote: `${execRes.note ?? `已通过 ${draftOriginSource ?? this.host.gatedForge.source} Forge 回写 ${isPull ? 'PR' : 'Issue'} #${targetNum} 原帖留痕。`}${noteSuffix}`,
        })
        return { ok: true, decision: 'approve', receipt }
      }

      let capturedDecision: EgressReviewDecision | undefined
      // Pin a single PolicyGatedForge instance for the entire withScope transaction so dynamic host getters
      // (e.g. SA ForgeRegistry returning a fresh wrapper per call) never lose AsyncLocalStorage explicit mandate scope.
      const gatedForge = this.host.gatedForge

      await gatedForge.withScope(
        {
          actionId: `confirm-${entry.actionId}`,
          ...(targetCtx.goalTicketId ? { ticketId: targetCtx.goalTicketId } : {}),
          mandate,
          readSet: {
            createdUnderSnapshot: mandate.pinnedSnapshot,
            ...(targetCtx.changedPaths.length > 0 ? { changedPaths: targetCtx.changedPaths } : {}),
          },
          targetAudience: 'public_thread',
        },
        async () => {
          const beforeIntercepts = gatedForge.interceptLedger.length
          const beforeShadows = gatedForge.shadowLedger.length
          const beforeDrafts = gatedForge.draftQueue.length

          await gatedForge.comment(targetNum, rendered.renderedBody, isPull)

          if (gatedForge.interceptLedger.length > beforeIntercepts) {
            const latest = gatedForge.interceptLedger[gatedForge.interceptLedger.length - 1]!
            throw new GatewayDomainError(
              409,
              `GATE3_INTERCEPT_${latest.interceptReason}`,
              `出口策略闸门 ③ 截停回写：${latest.interceptReason} (${latest.trace.reasonCode})`,
            )
          }
          if (
            gatedForge.shadowLedger.length > beforeShadows
            || gatedForge.draftQueue.length > beforeDrafts
          ) {
            throw new GatewayDomainError(
              409,
              'GATE3_ACTION_DEFERRED_BY_POLICY',
              '出口策略闸门 ③ 当前处于熔断或影子降级状态，草稿未实际回写原帖。',
            )
          }

          capturedDecision = {
            verdict: 'send_auto',
            requireThreadFreshnessReread: false,
            routedMaintainers: [viewer.login],
            trace: {
              snapshotId: mandate.pinnedSnapshot.snapshotId,
              evaluatedDomainHash: mandate.pinnedSnapshot.domains.egress,
              baselineCommitSha: mandate.pinnedSnapshot.baselineCommitSha,
              gate: 'G3_EGRESS',
              effectiveMode: 'auto',
              circuitTripped: false,
              reasonCode: 'EXPLICIT_MAINTAINER_DRAFT_APPROVED',
            },
          }
        },
      )

      const resolvedIdx = queue.findIndex(item => draftActionId(item) === canonicalActionId)
      if (resolvedIdx >= 0) queue.splice(resolvedIdx, 1)
      this.host.onHeldDraftResolved?.(entry.actionId, 'approve', viewer.login)
      const receipt = this.recordReceipt({
        viewer,
        actionId: canonicalActionId,
        stepLabel,
        action: 'approve_draft',
        targetRef: `${isPull ? 'PR' : 'Issue'}#${targetNum} (${entry.actionId})`,
        gateVerdict: capturedDecision?.verdict ?? 'send_auto',
        trace: capturedDecision!.trace,
        platformNote: `已回写 ${this.host.repository} ${isPull ? 'PR' : 'Issue'} #${targetNum} 原帖留痕。`,
      })

      return { ok: true, decision: 'approve', receipt }
    } finally {
      inFlightDraftActions.delete(lockKey)
    }
  }

  async confirmCardDecision(
    token: string | undefined,
    params: {
      readonly cardId: string
      readonly action: CardDecisionAction
      readonly note?: string
    },
  ): Promise<{
    readonly ok: true
    readonly cardId: string
    readonly receipt: OutboundGovernanceReceipt
  }> {
    const viewer = await this.authenticate(token)
    if (!ALLOWED_CARD_DECISION_SET.has(params.action)) {
      throw new GatewayDomainError(
        400,
        'INVALID_DECISION_ACTION',
        `不支持的卡片裁决动作 "${String(params.action)}"（允许值：${ALLOWED_CARD_DECISION_ACTIONS.join(', ')}）。`,
      )
    }

    const preAuthMandate = this.assertCanMutateMaintainerDecision(viewer, `${params.cardId}:${params.action}`)

    const cards = await this.host.getStaticMaintainerCards()
    const card = cards.find(c => c.cardId === params.cardId)
    if (!card) {
      throw new GatewayDomainError(404, 'CARD_NOT_FOUND', `待决卡片 ${params.cardId} 不存在。`)
    }
    if (!isValidGovernanceMarkerId(card.cardId)) {
      throw new GatewayDomainError(400, 'INVALID_GOVERNANCE_MARKER_ID', `卡片标识 "${card.cardId}" 非法。`)
    }
    if (!card.availableActions.includes(params.action)) {
      throw new GatewayDomainError(
        400,
        'ACTION_NOT_ALLOWED_FOR_CARD',
        `卡片 ${card.cardId} 不支持动作 "${params.action}"（当前允许动作：[${card.availableActions.join(', ')}]）。`,
      )
    }
    if (card.authorityStatus === 'Confirmed_Decision') {
      throw new GatewayDomainError(409, 'CARD_ALREADY_CONFIRMED', `卡片 ${card.cardId} 已确认完成，请勿重复提交。`)
    }

    if (params.note !== undefined && params.note.trim().length > 0) {
      const noteCheck = detectPublicDesensitizationViolation(params.note)
      if (noteCheck.violated) {
        throw new GatewayDomainError(
          400,
          'SA_COMP_05_PUBLIC_DESENSITIZATION_BLOCKED',
          '公开决定备注严禁包含内部信用分、反刷阈值或敏感凭据字段（SA-COMP-05 脱敏红线拦截）。',
        )
      }
    }

    const primaryNum = card.targetNumbers[0]
    if (!primaryNum || primaryNum <= 0) {
      throw new GatewayDomainError(
        400,
        'CARD_TARGET_UNBOUND',
        `卡片 ${card.cardId} 尚未绑定明确的平台 Issue / PR 编号，保持只读，禁止回写远端线程。`,
      )
    }
    const indexed = this.host.listIndexedItems()
    const targetHint = parseCommunityTargetRef(card.goalTicketId ?? '')
    const targets = card.targets ?? card.targetNumbers.map(number => ({
      number,
      kind: indexed.find(item => item.number === number && (!targetHint || item.kind === targetHint.kind))?.kind
        ?? targetHint?.kind
        ?? (card.category === 'competing_pr_selection' ? 'pr' : 'issue'),
    }))
    const primaryTarget = targets.find(target => target.number === primaryNum)
    if (!primaryTarget) {
      throw new GatewayDomainError(400, 'CARD_TARGET_UNBOUND', `卡片 ${card.cardId} 的类型化目标未包含主单 #${primaryNum}。`)
    }
    const isPull = primaryTarget.kind === 'pr'
    const contexts = await Promise.all(targets.map(target => this.resolveTargetContext([target.number], target.kind === 'pr')))
    const targetCtx = {
      changedPaths: [...new Set(contexts.flatMap(context => context.changedPaths))],
      goalTicketId: contexts.find(context => context.goalTicketId)?.goalTicketId,
    }
    const ticketId = card.goalTicketId ?? targetCtx.goalTicketId

    this.assertAuthorizedForTargetScope(
      viewer,
      targetCtx.changedPaths,
      `确认卡片 ${card.cardId} (${params.action})`,
    )
    const mandate = targetCtx.changedPaths.length > 0 && viewer.role !== 'maintainer'
      ? this.assertCanMutateMaintainerDecision(viewer, `${params.cardId}:${params.action}`, targetCtx.changedPaths)
      : preAuthMandate

    // Pin a single PolicyGatedForge instance for the entire withScope transaction so dynamic host getters
    // (e.g. SA ForgeRegistry returning a fresh PolicyGatedForge per call) preserve explicit mandate AsyncLocalStorage scope.
    const gatedForge = this.host.gatedForge
    const beforeIntercepts = gatedForge.interceptLedger.length
    const beforeShadows = gatedForge.shadowLedger.length
    const beforeDrafts = gatedForge.draftQueue.length
    let assignedOwnersForDecision: string[] = []
    let platformNote = ''

    // Only an existing, unambiguous route can be confirmed. Shadow rankings contain
    // fallback-only (including overloaded) candidates and never authorize a write.
    const { admission } = this.host.hub.currentPolicy()
    const strictCase = admission.sigRoster?.strictCaseGitcodeId ?? true
    const eligiblePrimaryReviewers = card.routedMaintainers
      .map(m => m.trim())
      .filter(m => Boolean(m)
        && !card.pairedCoReviewers.some(login => matchesLogin(login, m, strictCase))
        && !admission.candidateCommitters.some(c => matchesLogin(c.gitcodeId, m, strictCase)))
    const routedAssignee = eligiblePrimaryReviewers.length === 1 ? eligiblePrimaryReviewers[0] : undefined
    const confirmingReviewer = params.action === 'confirm_pr_selection' || params.action === 'assign_with_co_reviewer'
    if (confirmingReviewer && !routedAssignee) {
      throw new GatewayDomainError(409, 'PRIMARY_REVIEWER_REQUIRED', '请先明确一名正式主审人，再确认选稿或陪审结对。当前未执行指派。')
    }

    const postOrUpdateConfirmComment = async (targetNum: number, renderedBody: string, isPullTarget: boolean): Promise<void> => {
      const marker = `<!-- dsh-superagent-confirm:${card.cardId} -->`
      const existingComments = await gatedForge.comments(targetNum, isPullTarget).catch(() => [])
      const existingMatch = existingComments.find(c => typeof c.text === 'string' && c.text.includes(marker))
      if (existingMatch) {
        if (existingMatch.text.trim() === renderedBody.trim()) return
        if (typeof gatedForge.updateComment === 'function') {
          await gatedForge.updateComment(existingMatch.id, renderedBody, isPullTarget)
          return
        }
      }
      await gatedForge.comment(targetNum, renderedBody, isPullTarget)
    }

    await gatedForge.withScope(
      {
        actionId: `decision-${card.cardId}-${Date.now()}`,
        ...(ticketId ? { ticketId } : {}),
        candidateMaintainers: card.routedMaintainers,
        mandate,
        readSet: {
          createdUnderSnapshot: mandate.pinnedSnapshot,
          ...(targetCtx.changedPaths.length > 0 ? { changedPaths: targetCtx.changedPaths } : {}),
        },
        targetAudience: 'public_thread',
      },
      async () => {
        if (params.action === 'confirm_dedup_decision') {
          const relatedNums = card.targetNumbers.slice(1)
          const rawDecisionBody = relatedNums.length > 0
            ? [
                '### 同根问题归并确认',
                `- **确认人**：@${viewer.login}`,
                `- **主跟踪单**：Issue #${primaryNum}`,
                `- **归并关联单**：${relatedNums.map(n => `#${n}`).join('、')}`,
                ...(card.counterExampleWarning ? [`- **排除范围**：${card.counterExampleWarning}`] : []),
                ...(params.note?.trim() ? [`- **说明**：${params.note.trim()}`] : []),
              ].join('\n')
            : [
                '### 维护者确认跟踪',
                `- **确认人**：@${viewer.login}`,
                `- **跟踪单**：Issue #${primaryNum}`,
                '- **结论**：确认为独立主跟踪单（无归并关联单）',
                ...(params.note?.trim() ? [`- **说明**：${params.note.trim()}`] : []),
              ].join('\n')
          const rendered = renderConfirmedPublicComment({
            markerId: card.cardId,
            rawBody: rawDecisionBody,
          })
          if (!rendered.ok) {
            throw new GatewayDomainError(400, rendered.errorCode, rendered.message)
          }
          await postOrUpdateConfirmComment(primaryNum, rendered.renderedBody, false)
          platformNote = relatedNums.length > 0
            ? `已在主单 Issue #${primaryNum} 确认归并 ${relatedNums.map(n => `#${n}`).join('、')}。`
            : `已在 Issue #${primaryNum} 确认作为独立主跟踪单继续推进。`
        } else if (params.action === 'close_current_duplicate_decision') {
          const relatedNums = card.targetNumbers.slice(1)
          const rawCloseBody = [
            '### 同根重复确认并关闭当前单',
            `- **确认人**：@${viewer.login}`,
            `- **当前关闭单**：${isPull ? 'PR' : 'Issue'} #${primaryNum}`,
            ...(relatedNums.length > 0 ? [`- **关联保留单**：${relatedNums.map(n => `#${n}`).join('、')}`] : []),
            '- **执行动作**：已添加 `duplicate` 标签并关闭当前单，请在关联单中继续跟进。',
            ...(params.note?.trim() ? [`- **说明**：${params.note.trim()}`] : []),
          ].join('\n')
          const rendered = renderConfirmedPublicComment({
            markerId: card.cardId,
            rawBody: rawCloseBody,
          })
          if (!rendered.ok) {
            throw new GatewayDomainError(400, rendered.errorCode, rendered.message)
          }
          await postOrUpdateConfirmComment(primaryNum, rendered.renderedBody, isPull)
          await gatedForge.setLabels(primaryNum, 'duplicate', 'dedup-override', undefined, isPull)
          if (isPull) await gatedForge.closePull(primaryNum)
          else await gatedForge.closeIssue(primaryNum, 'not_planned')
          platformNote = relatedNums.length > 0
            ? `已确认 ${isPull ? 'PR' : 'Issue'} #${primaryNum} 为重复单（关联 ${relatedNums.map(n => `#${n}`).join('、')}），已打标 duplicate 并关闭当前单。`
            : `已确认 ${isPull ? 'PR' : 'Issue'} #${primaryNum} 为重复单，已打标 duplicate 并关闭当前单。`
        } else if (params.action === 'keep_independent_decision') {
          await gatedForge.setLabels(primaryNum, 'dedup-override', '', undefined, false)
          platformNote = `已为 Issue #${primaryNum} 添加 dedup-override 豁免标签并保持各单独立跟踪。`
        } else if (confirmingReviewer && routedAssignee) {
          const relatedPrs = card.targetNumbers.slice(1)
          let assigned = false
          try {
            await gatedForge.addAssignee(primaryNum, routedAssignee, true)
            assigned = true
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            if (!/matching operation privileges|not a collaborator|not assignable/i.test(msg)) throw err
          }
          const coRev = assigned ? card.pairedCoReviewers[0] : undefined
          const rawPrBody = [
            '### PR 评审指派确认',
            `- **确认人**：@${viewer.login}`,
            `- **主线 PR**：#${primaryNum}`,
            assigned ? `- **主审人**：@${routedAssignee}` : '- **主审人**：待人工指派',
            ...(coRev ? [`- **陪审人**：@${coRev}（观察期非计票）`] : []),
            ...(relatedPrs.length > 0 ? [`- **其他候选 PR**：${relatedPrs.map(n => `#${n}`).join('、')}（保留分析记录，建议认领相邻开放任务）`] : []),
            ...(params.note?.trim() ? [`- **说明**：${params.note.trim()}`] : []),
          ].join('\n')
          const rendered = renderConfirmedPublicComment({
            markerId: card.cardId,
            rawBody: rawPrBody,
          })
          if (!rendered.ok) {
            throw new GatewayDomainError(400, rendered.errorCode, rendered.message)
          }
          await postOrUpdateConfirmComment(primaryNum, rendered.renderedBody, true)
          if (assigned) {
            assignedOwnersForDecision = [routedAssignee]
            platformNote = `已确认 PR #${primaryNum} 为主线候选稿，主审 @${routedAssignee}${coRev ? `，陪审 @${coRev}` : ''}。`
          } else {
            platformNote = `已确认 PR #${primaryNum} 为主线候选稿。@${routedAssignee} 暂无 PR Assignee 仓库成员权限，主审待人工指派。`
          }
        } else if (params.action === 'batch_quarantine_confirm') {
          await gatedForge.setLabels(primaryNum, 'needs-human-review', '', undefined, isPull)
          platformNote = `已确认维持 ${card.rawEventsCondensed} 笔异常洪峰投稿的 needs-human-review 隔离短路状态（保护下游评审与 NPU 门禁队列）。`
        } else if (params.action === 'grant_guard_override') {
          await gatedForge.setLabels(primaryNum, 'guard-override', 'needs-human-review', undefined, isPull)
          platformNote = `已添加 guard-override 显式放行标签并解除 #${primaryNum} 隔离。`
        }
      },
    )

    if (gatedForge.interceptLedger.length > beforeIntercepts) {
      const latest = gatedForge.interceptLedger[gatedForge.interceptLedger.length - 1]!
      throw new GatewayDomainError(
        409,
        `GATE3_INTERCEPT_${latest.interceptReason}`,
        `出口策略闸门 ③ 拦截动作（工单可能处于人工接管冻结或权限变更）：${latest.interceptReason}`,
      )
    }

    if (
      gatedForge.shadowLedger.length > beforeShadows
      || gatedForge.draftQueue.length > beforeDrafts
    ) {
      throw new GatewayDomainError(
        409,
        'GATE3_ACTION_NOT_EXECUTED',
        '出口策略闸门 ③ 将平台写动作降级为 shadow/draft，未在远端实际执行，卡片保持待决状态。',
      )
    }

    // A guard override writes only the primary target; related quarantined items remain pending.
    const affectedTargets = params.action === 'grant_guard_override' ? [primaryTarget] : targets
    const decisionId = `DEC-${card.cardId}`
    const previous = this.host.getConfirmedDecision
      ? this.host.getConfirmedDecision(decisionId)
      : this.host.listConfirmedDecisions().find(decision => decision.decisionId === decisionId)
    const decisionRecord = {
      decisionId,
      revision: (previous?.revision ?? 0) + 1,
      kind: card.category === 'root_cause_dedup'
        ? 'root_cause_dedup' as const
        : card.category === 'competing_pr_selection'
          ? 'competing_pr_selection' as const
          : card.category === 'flood_anomaly_batch'
            ? 'flood_quarantine' as const
            : 'triage_assignment' as const,
      summary: params.action === 'grant_guard_override'
        ? `${primaryTarget.kind === 'pr' ? 'PR' : 'Issue'} #${primaryNum} 已解除隔离（经 @${viewer.login} 拍板执行 grant_guard_override）`
        : `${card.title}（经 @${viewer.login} 拍板执行 ${params.action}）`,
      primaryNumber: primaryNum,
      targetKind: primaryTarget.kind,
      targets: affectedTargets,
      relatedNumbers: affectedTargets.filter(target => target !== primaryTarget).map(target => target.number),
      confirmedBy: viewer.login,
      confirmedAt: new Date().toISOString(),
      ...(assignedOwnersForDecision.length > 0 ? { assignedOwners: assignedOwnersForDecision } : {}),
      ...(ticketId ? { goalTicketId: ticketId } : {}),
    }
    this.host.markCardResolved(card.cardId, {
      status: 'Confirmed_Decision',
      decision: decisionRecord,
    })

    // Auto-close redundant pending Gate ③ drafts covering the exact same target & step as this card decision
    const scenariosToClose: ('reviewer_recommendation' | 'intake_coarse_screening' | 'issue_root_cause_dedup')[] =
      (params.action === 'confirm_pr_selection' || params.action === 'assign_with_co_reviewer')
        ? ['reviewer_recommendation']
        : (params.action === 'grant_guard_override' || params.action === 'batch_quarantine_confirm')
          ? ['intake_coarse_screening']
          : (params.action === 'keep_independent_decision' || params.action === 'confirm_dedup_decision' || params.action === 'close_current_duplicate_decision')
            ? ['issue_root_cause_dedup']
            : []
    if (scenariosToClose.length > 0) {
      for (const kind of ['issue', 'pr'] as const) {
        const targetNumbers = affectedTargets.filter(target => target.kind === kind).map(target => target.number)
        if (targetNumbers.length === 0) continue
        this.host.reconcileDraftsAfterCardDecision?.({
          targetNumbers,
          isPull: kind === 'pr',
          scenarios: scenariosToClose,
          operatorLogin: viewer.login,
        })
      }
    }

    // Resolve any pending contributor appeals targeting this card's Issue/PR numbers
    const appealApproved = params.action === 'grant_guard_override' || params.action === 'keep_independent_decision'
    const matchingAppeals = (this.host.listAppeals?.('pending') ?? []).filter(
      a => affectedTargets.some(target => target.kind === a.kind && target.number === a.number),
    )
    for (const ap of matchingAppeals) {
      this.host.saveAppeal?.({
        ...ap,
        status: 'resolved',
        resolvedBy: viewer.login,
        resolvedAt: new Date().toISOString(),
        resolutionOutcome: appealApproved ? 'approved' : 'upheld',
        resolutionNote: redactDiagnosticText(platformNote, 240),
      })
    }

    const trace: PolicyTraceMeta = {
      snapshotId: mandate.pinnedSnapshot.snapshotId,
      evaluatedDomainHash: mandate.pinnedSnapshot.domains.egress,
      baselineCommitSha: mandate.pinnedSnapshot.baselineCommitSha,
      gate: 'G3_EGRESS',
      effectiveMode: 'auto',
      circuitTripped: false,
      reasonCode: `EXPLICIT_DECISION_${params.action.toUpperCase()}`,
    }
    const receipt = this.recordReceipt({
      viewer,
      action: params.action,
      targetRef: `${isPull ? 'PR' : 'Issue'}#${primaryNum} (${card.cardId})`,
      gateVerdict: 'send_auto',
      trace,
      platformNote,
    })

    return { ok: true, cardId: card.cardId, receipt }
  }

  async preemptTakeover(
    token: string | undefined,
    params: {
      readonly targetKind?: 'issue' | 'pr'
      readonly targetNumber?: number
      readonly targetRef?: string
      readonly ticketId?: string
      readonly mode: 'initiate' | 'resume'
      readonly reason?: string
    },
  ): Promise<{
    readonly ok: true
    readonly lane: 'preempt'
    readonly targetRef: string
    readonly ticketId: string
    readonly state: 'taking_over' | 'handed_over' | 'active'
    readonly revokedLeaseIds: readonly string[]
    readonly receipt: OutboundGovernanceReceipt
  }> {
    const viewer = await this.authenticate(token)
    if (!viewer.capabilities.canInitiatePreemptTakeover) {
      throw new GatewayDomainError(
        403,
        'MAINTAINER_TAKEOVER_ONLY',
        `紧急抢占与人工接管（第 1 控制抢占通道）仅限仓库正式 Maintainer 执行（当前 @${viewer.login} 为 ${viewer.role}）。`,
      )
    }

    let resolvedTargetId = ''
    if (params.targetKind && typeof params.targetNumber === 'number' && Number.isInteger(params.targetNumber) && params.targetNumber > 0) {
      resolvedTargetId = formatCommunityTargetRef(params.targetKind, params.targetNumber)
    } else if (typeof params.targetRef === 'string' && params.targetRef.trim()) {
      const parsed = parseCommunityTargetRef(params.targetRef)
      resolvedTargetId = parsed ? parsed.canonicalId : params.targetRef.trim()
    } else if (typeof params.ticketId === 'string' && params.ticketId.trim()) {
      const parsed = parseCommunityTargetRef(params.ticketId)
      resolvedTargetId = parsed ? parsed.canonicalId : params.ticketId.trim()
    }
    if (!resolvedTargetId) {
      throw new GatewayDomainError(
        400,
        'TAKEOVER_TARGET_REQUIRED',
        '请指定需要接管或恢复的社区 Issue / PR（例如 targetKind="issue", targetNumber=10 或 targetRef="issue#10"）。',
      )
    }
    const parsedTarget = parseCommunityTargetRef(resolvedTargetId)
    const displayLabel = parsedTarget ? parsedTarget.displayLabel : resolvedTargetId
    const objectKind: 'issue' | 'pr' = parsedTarget?.kind ?? 'issue'

    const compiled = this.host.hub.currentPolicy()
    const ingress = evaluateIngress(compiled, {
      deliveryId: `preempt-${Date.now()}-${resolvedTargetId}`,
      object: {
        platform: this.host.platform,
        repo: this.host.repository,
        kind: objectKind,
        nativeId: resolvedTargetId,
      },
      actor: {
        login: viewer.login,
        isHuman: true,
        platformRole: 'maintainer',
      },
      commandIntent: params.mode === 'initiate' ? 'takeover' : 'resume',
      addressedToAgent: true,
      boundTickets: [{
        ticketId: resolvedTargetId,
        status: this.host.hub.writeLeases.isTicketFrozen(resolvedTargetId) ? 'handed_over' : 'active',
        assignees: [viewer.login],
      }],
      // Even under saturated queues, Gate ① MUST admit human takeover (`initiate`) into `preempt` lane!
      ...(params.mode === 'initiate' ? { queueLoad: { committedFull: true, publicEvalQuotaExhausted: true } } : {}),
    })

    const expectedLane = params.mode === 'initiate' ? 'preempt' : 'committed'
    if (ingress.verdict !== 'allow' || ingress.lane !== expectedLane) {
      throw new GatewayDomainError(403, 'PREEMPT_GATE_REJECTED', '策略闸门 ① 未放行控制抢占或恢复请求。')
    }

    if (params.mode === 'initiate') {
      const session = this.host.hub.writeLeases.initiateTakeover({
        ticketId: resolvedTargetId,
        operatorLogin: viewer.login,
        operatorIsAuthorizedMaintainer: true,
      })
      const receipt = this.recordReceipt({
        viewer,
        action: 'preempt_takeover_initiate',
        targetRef: displayLabel,
        gateVerdict: `lane:${ingress.lane} -> ${session.state}`,
        trace: ingress.trace,
        platformNote: `已通过第 1 控制抢占通道接管并冻结 ${displayLabel}，后续自动处理与外发写入已立即暂停，交由维护者人工跟进。${params.reason ? `原因：${params.reason}` : ''}`,
      })
      return {
        ok: true,
        lane: 'preempt',
        targetRef: displayLabel,
        ticketId: session.ticketId,
        state: session.state,
        revokedLeaseIds: session.revokedLeaseIds,
        receipt,
      }
    }

    const resumed = this.host.hub.writeLeases.resumeFromHandover({
      ticketId: resolvedTargetId,
      operatorLogin: viewer.login,
      operatorIsAuthorizedMaintainer: true,
    })
    const receipt = this.recordReceipt({
      viewer,
      action: 'preempt_takeover_resume',
      targetRef: displayLabel,
      gateVerdict: `lane:preempt -> active (gen ${resumed.generation})`,
      trace: ingress.trace,
      platformNote: `维护者 @${viewer.login} 已解除 ${displayLabel} 的人工接管冻结（generation=${resumed.generation}），恢复受控协同推进。`,
    })
    return {
      ok: true,
      lane: 'preempt',
      targetRef: displayLabel,
      ticketId: resolvedTargetId,
      state: 'active',
      revokedLeaseIds: [],
      receipt,
    }
  }

  // ==========================================================================
  // 3. Three-Layer Policy Read-Only Inspection & Schema-Validated Draft Preview
  // ==========================================================================

  async inspectPolicyHierarchy(token: string | undefined): Promise<PolicyHierarchyInspectionView> {
    const viewer = await this.authenticate(token)
    if (!viewer.capabilities.canViewMaintainerInbox && !viewer.capabilities.canPrecheckContract) {
      throw new GatewayDomainError(403, 'AUTH_REQUIRED', '需登录后查看生效策略层级。')
    }

    const compiled = this.host.hub.currentPolicy()
    const identity = { repository: this.host.repository, platform: this.host.platform, snapshot: compiled.snapshot }
    const canInspect = (viewer.role === 'maintainer' || viewer.role === 'committer')
      && viewer.capabilities.canValidateRepoPolicyDraft && !viewer.candidateObservation
    if (!canInspect) {
      return {
        ...identity,
        lSysRedlines: [],
        lOrgBaseline: { floorPlugins: [], allowedRosterRepos: [], symmetricCircuitGuardrails: [] },
        lRepoEffective: {},
        currentRepoPolicyYaml: '',
        writeRestrictionNotice: '当前身份可查看仓库策略快照。提交要求请通过仓库预检查看。',
      }
    }
    const details = this.host.getPolicyInspection?.(compiled.snapshot)
    const circuitSnapshot = this.host.hub.circuitBreaker.snapshot()
    const scenariosView = {} as Record<ScenarioId, {
      readonly repoConfigured: 'off' | 'shadow' | 'draft' | 'auto'
      readonly effectiveMode: 'off' | 'shadow' | 'draft' | 'auto'
      readonly circuitTripped: boolean
    }>

    for (const id of SCENARIO_IDS) {
      const repoConfigured = compiled.egress.scenarios[id]
      const eff = resolveEffectiveEgressMode(repoConfigured, circuitSnapshot, id)
      scenariosView[id] = {
        repoConfigured,
        effectiveMode: eff.effectiveMode,
        circuitTripped: eff.circuitTripped,
      }
    }

    const roster = compiled.admission.sigRoster
    const org = this.host.getOrgBaseline?.()
    const defaultScenarioModes = org ? { ...org.defaultScenarioModes, ...org.defaultService?.egress?.scenarios } : undefined
    const modes = new Set(defaultScenarioModes && SCENARIO_IDS.map(id => defaultScenarioModes[id]))

    return {
      ...identity,
      provenance: compiled.provenance,
      ...(details?.fieldComparisons ? {
        fieldComparisons: details.fieldComparisons.filter(row => compiled.provenance[row.field] === row.origin),
      } : {}),
      lSysRedlines: [
        { id: 'L-SYS-01', rule: `领域插件与执行沙箱强制零平台写凭据 (allowPluginWriteToken=${L_SYS_INVARIANTS.allowPluginWriteToken})`, immutable: true },
        { id: 'L-SYS-02', rule: `严禁代推外部贡献者个人 Fork 分支 (allowPushExternalContributorFork=${L_SYS_INVARIANTS.allowPushExternalContributorFork})`, immutable: true },
        { id: 'L-SYS-03', rule: '规约与 OWNERS 仅从目标受保护分支已合入基线读取，待审 PR 源分支零权限生效', immutable: true },
        { id: 'L-SYS-04', rule: 'auto 主动评论仅作带机器声明的 AI Hypothesis，绝不自动升格为权威 Decision，且严禁外泄内部信用分', immutable: true },
        { id: 'L-SYS-05', rule: '任何 Agent / 插件 / MCP 网关禁止自动修改或提交 .community-workflow/policy.yaml', immutable: true },
      ],
      lOrgBaseline: {
        floorPlugins: [...compiled.orchestration.floorPlugins],
        allowedRosterRepos: org?.allowedRosterRepos ?? [],
        ...(org ? {
          defaultScenarioModes,
          ...(modes.size === 1 ? { defaultScenarioMode: [...modes][0] } : {}),
          defaultMaxPendingPerMaintainer: org.defaultService?.egress?.maxPendingPerMaintainer ?? org.defaultMaxPendingPerMaintainer,
        } : {}),
        symmetricCircuitGuardrails: [
          '维护者防过载护栏：主动提示人工推翻率超标或评审负荷集中度越界时，单向熔断退回 shadow/off',
          '贡献者防误拦对称护栏：新贡献者与有效补丁误退率越界时，单向熔断退回 shadow/off',
        ],
      },
      lRepoEffective: {
        ownersFiles: compiled.admission.ownersFiles,
        trustedBots: [...compiled.admission.trustedBots],
        ...(roster ? {
          sigRosterSummary: {
            sourceRepo: roster.sourceRepo,
            rosterCommitSha: roster.rosterCommitSha,
            matchedSigs: roster.matchedSigs,
            maintainersCount: roster.maintainers.length,
            committersCount: roster.committers.length,
            activeCandidatesCount: compiled.admission.candidateCommitters.length,
          },
        } : {}),
        scenarios: scenariosView,
        verificationRules: compiled.verification.rules,
        attention: compiled.egress.attention,
      },
      currentRepoPolicyYaml: details?.currentRepoPolicyYaml ?? this.host.getRawPolicyYaml(),
      writeRestrictionNotice: '系统红线和社区底线只读。仓库策略预检仅生成 YAML 草稿，须由维护者审阅并通过 PR 合入受保护分支。MCP 网关和 Agent 不会改写仓库策略文件。',
    }
  }

  async validateRepoPolicyDraft(
    token: string | undefined,
    yamlText: string,
  ): Promise<ValidateRepoPolicyDraftResult> {
    const viewer = await this.authenticate(token)
    if (!viewer.capabilities.canValidateRepoPolicyDraft) {
      throw new GatewayDomainError(
        403,
        'MAINTAINER_POLICY_VALIDATION_ONLY',
        `仓库级策略草案校验与生成仅对正式 Maintainer / Committer 开放（当前 @${viewer.login} 为 ${viewer.role}）。`,
      )
    }

    const current = this.host.hub.currentPolicy()
    let rawObj: unknown
    try {
      rawObj = parseYaml(yamlText)
    } catch (err) {
      return {
        valid: false,
        usedLkgFallback: true,
        errors: [`YAML 语法解析失败（线上若合入将触发 LKG 安全回退保持旧快照 ${current.snapshot.snapshotId}）：${err instanceof Error ? err.message : String(err)}`],
        warnings: [],
        scopeDiffsFromCurrent: [],
        normalizedYamlDraft: yamlText,
        manualPrInstruction: '请修正 YAML 缩进或语法错误后重新预检。',
      }
    }

    const isV2Input = Boolean(
      rawObj
      && typeof rawObj === 'object'
      && !Array.isArray(rawObj)
      && (rawObj as Record<string, unknown>).version === 2,
    )
    const parsed = isV2Input
      ? PolicyV2Schema.safeParse(rawObj)
      : RepoPolicySchema.safeParse(rawObj ?? {})
    if (!parsed.success) {
      const errors = parsed.error.issues.map(
        iss => `字段 "${iss.path.join('.') || '<root>'}": ${iss.message}`,
      )
      return {
        valid: false,
        usedLkgFallback: true,
        errors,
        warnings: [],
        scopeDiffsFromCurrent: [],
        normalizedYamlDraft: yamlText,
        manualPrInstruction: `Schema 严格白名单校验未通过（策略引擎拒绝未知或越权字段，线上会保持 LKG 快照 ${current.snapshot.snapshotId}）。请按错误提示修正字段。`,
      }
    }

    try {
      const hostCtx = this.host.getPolicyCompileContext?.() ?? {}
      const resolvedOrgBaseline: LOrgBaseline | undefined = this.host.getOrgBaseline?.()
      const resolvedOwnersFilesContent = hostCtx.ownersFilesContent
        ?? this.reconstructOwnersFilesContentFromPolicy(current)
      const resolvedSigRosterBundle = hostCtx.sigRosterBundle
        ?? this.reconstructSigRosterBundleFromPolicy(current)
      const previewCompiled = compilePolicy({
        repoKey: current.snapshot.repoKey,
        targetBranch: current.snapshot.targetBranch,
        baselineCommitSha: hostCtx.baselineCommitSha ?? current.snapshot.baselineCommitSha,
        sourceMode: current.snapshot.sourceMode === 'sa-panel' ? 'repo-strict' : current.snapshot.sourceMode,
        ...(resolvedOrgBaseline ? { orgBaseline: resolvedOrgBaseline } : {}),
        repoPolicy: parsed.data,
        ...(resolvedOwnersFilesContent ? { ownersFilesContent: resolvedOwnersFilesContent } : {}),
        ...(resolvedSigRosterBundle ? { sigRosterBundle: resolvedSigRosterBundle } : {}),
      })
      const diffs = diffPolicySnapshots(current, previewCompiled)
      const retroCount = diffs.filter(d => d.retroactive).length
      const schemaLabel = isV2Input ? 'PolicyV2Schema' : 'RepoPolicySchema'
      const normalized = `# Validated by @community-workflows/policy-engine ${schemaLabel} (preview by @${viewer.login})\n${stringifyYaml(parsed.data)}`

      return {
        valid: true,
        usedLkgFallback: false,
        errors: [],
        warnings: previewCompiled.warnings,
        previewSnapshot: previewCompiled.snapshot,
        scopeDiffsFromCurrent: diffs,
        ...(retroCount > 0 ? {
          retroactiveImpactWarning: `注意：本次修改包含 ${retroCount} 项规则域的追溯（retroactive=true 或准入/强制规格）策略变更，合入受保护主干后将触发横向反向重核路径 B 重新校验匹配范围的在途社区 Issue / PR。`,
        } : {}),
        normalizedYamlDraft: normalized,
        manualPrInstruction: '校验通过！请将生成的 YAML 草稿保存至本地工作区文件，人工检查 Diff 后自行提交 PR 合入受保护主干分支（系统遵守 SA-COMP-06 绝不自动代推该文件）。',
      }
    } catch (err) {
      return {
        valid: false,
        usedLkgFallback: true,
        errors: [err instanceof Error ? err.message : String(err)],
        warnings: [],
        scopeDiffsFromCurrent: [],
        normalizedYamlDraft: yamlText,
        manualPrInstruction: '触发 L-Sys / L-Org 硬安全红线拦截，请移除违规配置项。',
      }
    }
  }

  async getThreadComments(token: string | undefined, number: number, isPull: boolean) {
    return (await this.getThreadDetail(token, number, isPull)).comments
  }

  async getThreadDetail(token: string | undefined, number: number, isPull: boolean, selector?: string) {
    const viewer = await this.authenticate(token)
    if (!Number.isSafeInteger(number) || number <= 0) throw new GatewayDomainError(400, 'INVALID_TARGET', '事项编号无效')
    const { repository, platform } = this.host
    const kind: 'issue' | 'pr' = isPull ? 'pr' : 'issue'
    const mismatch = () => new GatewayDomainError(403, 'REPO_OUT_OF_SCOPE', '原帖与当前仓库或目标不匹配')
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || repository.split('/').some(part => part === '.' || part === '..')
      || viewer.repository.toLowerCase() !== repository.toLowerCase() || viewer.platform !== platform
      || (selector && selector.toLowerCase() !== (platform + ':' + repository).toLowerCase())) throw mismatch()

    // Hosts without a platform reader can serve their own public index. Never use a stale copy on access errors.
    const [item, rows] = await Promise.all([
      this.host.getPlatformThreadDetail
        ? this.host.getPlatformThreadDetail(number, isPull)
        : this.host.listIndexedItems().find(i => i.kind === kind && i.number === number),
      this.host.listPlatformThreadComments(number, isPull),
    ]).catch(() => { throw new GatewayDomainError(404, 'THREAD_UNAVAILABLE', '当前无法读取原帖') })
    if (repository !== this.host.repository || platform !== this.host.platform
      || (item && (item.kind !== kind || item.number !== number
        || ('repository' in item && item.repository.toLowerCase() !== repository.toLowerCase())))) throw mismatch()
    const url = platform === 'github'
      ? `https://github.com/${repository}/${isPull ? 'pull' : 'issues'}/${number}`
      : `https://gitcode.com/${repository}/${isPull ? 'pull' : 'issues'}/${number}`
    // Explicit projection: no private host properties, arbitrary links, local file names or draft comments.
    const thread = item ? {
      kind, number, repository, url,
      title: redactThreadText(item.title),
      body: redactThreadText(item.body),
      state: item.state,
      author: redactThreadText(item.author),
      labels: item.labels.map(redactThreadText),
      assignees: item.assignees.map(redactThreadText),
      changedPaths: item.changedPaths.filter(path => !/^(?:[\\/]|[a-z]:)/i.test(path)
        && !path.split(/[\\/]/).includes('..') && !SENSITIVE_FILE_PATTERNS.some(rx => rx.test(path))).map(redactThreadText),
      ...(item.updatedAt ? { updatedAt: redactThreadText(item.updatedAt) } : {}),
    } : null
    const comments = rows.flatMap(row => {
      const { state, reviewState } = row as { state?: string; reviewState?: string }
      if (/^(pending|draft|dismissed|deleted)$/i.test(reviewState ?? state ?? '')) return []
      return [{
        id: row.id, actor: redactThreadText(row.actor), text: redactThreadText(row.text),
        ...(row.at ? { at: redactThreadText(row.at) } : {}),
        ...(row.replyTo != null ? { replyTo: row.replyTo } : {}),
      }]
    })
    return { thread, comments }
  }

  async resetDemo(token: string | undefined) {
    const viewer = await this.authenticate(token)
    if (!this.host.resetDemoScenario) {
      throw new GatewayDomainError(400, 'DEMO_RESET_UNSUPPORTED', '当前连接的真实 SA 运行时不支持演示基线重置。')
    }
    await this.host.resetDemoScenario()
    return { ok: true, resetBy: viewer.login, snapshotId: this.host.hub.currentPolicy().snapshot.snapshotId }
  }

  private reconstructOwnersFilesContentFromPolicy(
    current: CompiledPolicy,
  ): Readonly<Record<string, string>> | undefined {
    if (current.admission.ownersMap.size === 0) return undefined
    const primaryFile = current.admission.ownersFiles[0] ?? 'OWNERS'
    const roster = current.admission.sigRoster
    const synthesizedRoot = roster
      ? [...new Set([...roster.maintainers, ...roster.committers])]
      : undefined
    const out: Record<string, string> = {}
    for (const [dir, logins] of current.admission.ownersMap.entries()) {
      if (logins.length === 0) continue
      if (
        dir === ''
        && synthesizedRoot
        && logins.length === synthesizedRoot.length
        && logins.every((v, i) => v === synthesizedRoot[i])
      ) {
        continue
      }
      if (
        roster
        && dir !== ''
        && roster.pathOwners[dir]
        && logins.length === roster.pathOwners[dir]!.length
        && logins.every((v, i) => v === roster.pathOwners[dir]![i])
      ) {
        continue
      }
      const pathKey = dir ? `${dir}/${primaryFile}` : primaryFile
      out[pathKey] = `approvers:\n${logins.map(l => `  - ${l}`).join('\n')}\n`
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  private reconstructSigRosterBundleFromPolicy(
    current: CompiledPolicy,
  ): SigRosterBundle | undefined {
    const r = current.admission.sigRoster
    if (!r) return undefined
    const rawRepo = current.snapshot.repoKey
    const cleanRepo = (rawRepo.includes(':') ? rawRepo.split(':').slice(1).join(':') : rawRepo)
      .trim()
      .replace(/\.git$/, '')
    const maintSet = new Set(r.maintainers)
    const primarySig = r.matchedSigs[0] ?? 'sig-default'
    const pathRules = Object.entries(r.pathOwners).map(([dir, owners]) => ({
      repos: [cleanRepo],
      ...(dir && dir !== '*' ? { paths: [`${dir}/**`] } : {}),
      maintainers: owners.filter(o => maintSet.has(o)),
      committers: owners.filter(o => !maintSet.has(o)),
      contributors: [] as readonly string[],
      candidateCommitters: [],
    }))
    return {
      sourceRepo: r.sourceRepo,
      sourceBranch: 'master',
      rosterCommitSha: r.rosterCommitSha,
      orgMaintainers: [],
      sigs: [
        {
          sigName: primarySig,
          maintainers: [...r.maintainers],
          committers: [...r.committers],
          contributors: [...r.contributors],
          candidateCommitters: [...r.candidateCommitters],
          repositories: [
            {
              repos: [cleanRepo],
              maintainers: [],
              committers: [],
              contributors: [],
              candidateCommitters: [],
            },
            ...pathRules,
          ],
        },
        ...r.matchedSigs.slice(1).map(sigName => ({
          sigName,
          maintainers: [] as readonly string[],
          committers: [] as readonly string[],
          contributors: [] as readonly string[],
          candidateCommitters: [],
          repositories: [
            {
              repos: [cleanRepo],
              maintainers: [] as readonly string[],
              committers: [] as readonly string[],
              contributors: [] as readonly string[],
              candidateCommitters: [],
            },
          ],
        })),
      ],
    }
  }

  private draftHandledError(operator?: string, at?: string, decision?: string): GatewayDomainError {
    const who = operator ? `@${operator}` : '其他维护者'
    return new GatewayDomainError(409, 'DRAFT_ALREADY_HANDLED', decision === 'processing'
      ? `该待审事项正由 ${who} 处理中，请稍候刷新查看最新状态。`
      : `该待审事项已由 ${who} 处理完成，无需重复操作。`, {
      ...(operator ? { handledBy: operator } : {}), ...(at ? { handledAt: at } : {}),
      ...(decision ? { handledDecision: decision } : {}),
    })
  }

  private recordReceipt(params: {
    readonly stepLabel?: string
    readonly actionId?: string
    readonly viewer: ResolvedCommunityIdentity
    readonly action: string
    readonly targetRef: string
    readonly gateVerdict: string
    readonly trace: PolicyTraceMeta
    readonly platformNote: string
  }): OutboundGovernanceReceipt {
    const target = /^(PR|Issue)#(\d+)/i.exec(params.targetRef)
    const receipt: OutboundGovernanceReceipt = Object.freeze({
      receiptId: `rcpt_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      repository: this.host.repository,
      platform: this.host.platform,
      ...(params.stepLabel ? { stepLabel: params.stepLabel } : {}),
      ...(target ? { targetKind: target[1]!.toLowerCase() === 'pr' ? 'pr' as const : 'issue' as const, targetNumber: Number(target[2]) } : {}),
      operatorLogin: params.viewer.login,
      operatorRole: params.viewer.role,
      ...(params.actionId ? { actionId: params.actionId } : {}),
      action: params.action,
      targetRef: params.targetRef,
      gateVerdict: params.gateVerdict,
      trace: params.trace,
      platformNote: params.platformNote,
    })
    this.host.recordAuditReceipt(receipt)
    return receipt
  }
}
