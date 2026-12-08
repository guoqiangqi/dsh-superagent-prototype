/**
 * Policy Center & Rule Inheritance Bar:
 * - `PolicyInheritanceBar`: compact strip on Settings pages showing inherited Policy Engine mode/repo-YAML status
 *   and offering one-click deep-link jump into the matching section of Policy Center.
 * - `PolicyCenterPage`: Manager-facing multi-repo console preserving the clean 3-layer structure:
 *   - Top: Governance Overview (zero-reload repo switcher, 4 status KPIs, 2 plain controls, expandable Multi-Repo Matrix)
 *   - Layer 1: Service Security | Business Workflows | SOP & Decision Sim | Policy Files (YAML) | Emergency Circuits & Approvals
 *   - Layer 2: 4 Service Control Objects / 5 Governance Workflow Stages
 *   - Layer 3: 5-column comparison matrix (`Rule | Platform Red-Line | Community Floor & Fallback (Manager) | Repo Policy (YAML) | Effective`)
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { getActiveProject, setActiveProject } from './api.ts'
import { usePanel } from './provider.tsx'
import { policyCenterRoute, settingsRoute, type SettingsGroup } from './route.ts'
import { useOptionalSettings } from './settings-kit.tsx'

type EffectiveData = ApiResponse<'GET policy/effective'>
type AuditData = ApiResponse<'GET policy/audit'>
type ValidateData = ApiResponse<'POST policy/validate'>
type RbacSimData = ApiResponse<'POST policy/simulate-rbac'>
type DecisionData = ApiResponse<'POST policy/decide'>
type ProjectRow = ApiResponse<'GET community/projects'>['items'][number]
type EgressMode = 'off' | 'shadow' | 'draft' | 'auto'
type ProcedureTrigger = 'issue.opened' | 'pr.opened' | 'pr.review' | 'ci.failed' | 'command.mention' | 'schedule.stale'
type ScenarioKey =
  | 'issue_missing_info' | 'issue_root_cause_dedup' | 'issue_auto_response'
  | 'pr_competing_selection' | 'pr_ci_diagnosis' | 'pr_incremental_review'
  | 'reviewer_recommendation' | 'intake_coarse_screening' | 'stale_lifecycle'
type CircuitKey = `scenario:${ScenarioKey}` | `plugin:${string}`
type PolicyAction =
  | 'issue.explain' | 'issue.design' | 'issue.code' | 'issue.assign' | 'issue.close' | 'issue.stop'
  | 'pull.explain' | 'pull.design' | 'pull.code' | 'pull.assign' | 'pull.reject' | 'pull.close' | 'pull.merge' | 'pull.stop'
  | 'governance.guard_override' | 'governance.dedup_override' | 'governance.pause' | 'governance.revoke'
  | 'governance.takeover' | 'governance.resume' | 'governance.circuit_reset' | 'governance.draft_approve'

export type PolicyRuleSectionId =
  | 'rbac' | 'guard' | 'egress' | 'sandbox' | 'dedup' | 'check' | 'verify' | 'triage' | 'workflow' | 'review' | 'ci' | 'stale'

interface RuleSectionMeta {
  readonly id: PolicyRuleSectionId
  readonly kind: 'service' | 'business'
  readonly settingsGroup: SettingsGroup
  readonly prefixes: readonly string[]
}

export const POLICY_RULE_SECTIONS: readonly RuleSectionMeta[] = [
  { id: 'rbac', kind: 'service', settingsGroup: 'source', prefixes: ['service.rbac.'] },
  { id: 'guard', kind: 'service', settingsGroup: 'guard', prefixes: ['service.ingress.guard.'] },
  { id: 'egress', kind: 'service', settingsGroup: 'eval', prefixes: ['service.ingress.eval_', 'service.ingress.source_admission.', 'service.egress.'] },
  { id: 'sandbox', kind: 'service', settingsGroup: 'execution', prefixes: ['service.egress.'] },
  { id: 'dedup', kind: 'business', settingsGroup: 'dedup', prefixes: ['business.dedup.'] },
  { id: 'check', kind: 'business', settingsGroup: 'check', prefixes: ['business.issue.check.', 'business.pr_check.'] },
  { id: 'verify', kind: 'business', settingsGroup: 'verify', prefixes: ['business.issue.auto_responder.'] },
  { id: 'triage', kind: 'business', settingsGroup: 'triage', prefixes: ['business.issue.triage_label.'] },
  { id: 'workflow', kind: 'business', settingsGroup: 'workflow', prefixes: ['business.workflow.'] },
  { id: 'review', kind: 'business', settingsGroup: 'review', prefixes: ['business.review.'] },
  { id: 'ci', kind: 'business', settingsGroup: 'ci', prefixes: ['business.ci_doctor.', 'business.verification.'] },
  { id: 'stale', kind: 'business', settingsGroup: 'stale', prefixes: ['business.stale.'] },
]

export const SETTINGS_TO_POLICY_SECTION: Partial<Record<SettingsGroup, PolicyRuleSectionId>> = {
  source: 'rbac',
  eval: 'egress',
  execution: 'sandbox',
  guard: 'guard',
  dedup: 'dedup',
  check: 'check',
  verify: 'verify',
  triage: 'triage',
  workflow: 'workflow',
  review: 'review',
  ci: 'ci',
  stale: 'stale',
}

const SCENARIO_META: readonly { id: ScenarioKey; title: string; desc: string }[] = [
  { id: 'intake_coarse_screening', title: '入口风控粗筛', desc: '识别刷单、广告与异常注入并自动贴隔离标签' },
  { id: 'issue_root_cause_dedup', title: 'Issue 根因去重', desc: '检索历史 Issue/PR，命中重复时关联原单并止损' },
  { id: 'issue_missing_info', title: 'Issue 缺失要素提醒', desc: '模板必填项缺失时提醒作者补充复现环境与步骤' },
  { id: 'issue_auto_response', title: 'Issue 自动答疑与验证', desc: '结合文档、历史单与源码归因输出自动答复' },
  { id: 'reviewer_recommendation', title: '责任人 / 评审人推荐', desc: '按 OWNERS / MAINTAINERS 与代码路径分派责任人' },
  { id: 'pr_incremental_review', title: 'PR 增量代码评审', desc: '对 PR 变更文件自动给出结构化评审意见' },
  { id: 'pr_ci_diagnosis', title: 'PR CI 失败诊断', desc: '抓取失败门禁日志并匹配规则库输出修复建议' },
  { id: 'pr_competing_selection', title: '多 PR 竞合优选', desc: '同一 Issue 存在多个 PR 时给出对比优选建议' },
  { id: 'stale_lifecycle', title: '沉寂单自动提醒/关闭', desc: '定期提醒并关闭长期无响应的开放 Issue/PR' },
]

const WORKFLOW_PILL_LABELS: Record<string, string> = {
  guard: '风控',
  dedup: '去重',
  check: '规范',
  verify: '答疑',
  triage: '打标',
  review: '评审',
  ci: 'CI',
  stale: '沉寂',
}

const EGRESS_LABELS: Record<EgressMode, string> = {
  off: 'off（关闭）',
  shadow: 'shadow（影子仅记账）',
  draft: 'draft（草稿待审批）',
  auto: 'auto（自动外发）',
}

const SIM_ACTIONS: readonly { id: PolicyAction; label: string }[] = [
  { id: 'issue.explain', label: 'Issue 解释分析 (issue.explain)' },
  { id: 'issue.design', label: 'Issue 方案设计 (issue.design)' },
  { id: 'issue.code', label: 'Issue 自动修复写代码 (issue.code)' },
  { id: 'issue.close', label: '关闭 Issue (issue.close)' },
  { id: 'pull.explain', label: 'PR 变更解释 (pull.explain)' },
  { id: 'pull.code', label: 'PR 自动提交代码 (pull.code)' },
  { id: 'pull.merge', label: '合入 PR (pull.merge)' },
  { id: 'pull.close', label: '关闭 PR (pull.close)' },
  { id: 'governance.takeover', label: '人工接管工单 (governance.takeover)' },
  { id: 'governance.circuit_reset', label: '解除应急熔断 (governance.circuit_reset)' },
  { id: 'governance.draft_approve', label: '审批通过外发草稿 (governance.draft_approve)' },
  { id: 'governance.guard_override', label: '放行风控隔离单 (governance.guard_override)' },
]

const TRIGGER_LABELS: readonly { id: ProcedureTrigger; label: string }[] = [
  { id: 'issue.opened', label: '新 Issue 提交时' },
  { id: 'pr.opened', label: '新 PR 提交时' },
  { id: 'pr.review', label: 'PR 触发代码评审时' },
  { id: 'ci.failed', label: 'CI 门禁构建失败时' },
  { id: 'command.mention', label: '评论中 @ 智能体指令时' },
  { id: 'schedule.stale', label: '定时沉寂单巡检时' },
]

const TRIGGER_SHORT: Record<string, string> = {
  'issue.opened': '触发：新 Issue 提交',
  'pr.opened': '触发：新 PR 提交',
  'pr.review': '触发：PR 评审',
  'ci.failed': '触发：CI 失败',
  'command.mention': '触发：@指令',
  'schedule.stale': '触发：定时巡检',
}

const ROLE_LABELS: Record<string, string> = {
  owner: '社区管理者（本机）',
  admin: '社区管理员',
  maintainer: '仓库维护者',
  developer: '普通开发者',
}

const VERDICT_META: Record<string, { label: string; tone: 'success' | 'warning' | 'info' | 'danger' }> = {
  allow_auto: { label: '放行 · 自动执行', tone: 'success' },
  require_draft: { label: '拦截 · 转草稿待审批', tone: 'warning' },
  hold_draft: { label: '拦截 · 转草稿待审批', tone: 'warning' },
  shadow_only: { label: '影子演练 · 仅记录不外发', tone: 'info' },
  record_shadow: { label: '影子演练 · 仅记录不外发', tone: 'info' },
  quarantine: { label: '风控拦截 · 隔离待核查', tone: 'danger' },
  deny: { label: '拒绝执行', tone: 'danger' },
}

const DECISION_SOURCE_META: Record<string, { label: string; tone: 'info' | 'warning' | 'danger' | 'neutral' }> = {
  runtime: { label: '运行时', tone: 'info' },
  tool_guard: { label: '工具守卫', tone: 'danger' },
  egress: { label: '外发门禁', tone: 'warning' },
  rbac: { label: '权限校验', tone: 'warning' },
  simulation: { label: '模拟演练', tone: 'neutral' },
}

const GATE_LABELS: Record<string, string> = {
  G1_INGRESS: '① 入口风控',
  G_RBAC: '② 角色鉴权',
  G2_PROCEDURE: '③ 规程编排',
  G0_TOOL_GUARD: '④ 执行红线',
  G3_EGRESS: '⑤ 外发审批',
}

const ORIGIN_META: Record<string, { label: string; tone: 'danger' | 'warning' | 'info' | 'neutral' }> = {
  'l-sys': { label: '平台红线', tone: 'danger' },
  'l-org': { label: '社区底线/兜底', tone: 'warning' },
  'l-repo-yaml': { label: '仓库 YAML', tone: 'info' },
  panel: { label: '默认/面板', tone: 'neutral' },
  circuit: { label: '已熔断降级', tone: 'danger' },
}

const STEP_STATUS_META: Record<string, { label: string; tone: 'success' | 'warning' | 'info' | 'danger' | 'neutral' }> = {
  active: { label: '自动生效', tone: 'success' },
  draft: { label: '草稿待审', tone: 'warning' },
  shadow: { label: '影子记账', tone: 'info' },
  circuit_tripped: { label: '已熔断降级', tone: 'danger' },
  disabled: { label: '已关闭', tone: 'neutral' },
}

function filterSectionProvenance(
  provenance: Readonly<Record<string, string>>,
  prefixes: readonly string[],
): [string, string][] {
  return Object.entries(provenance).filter(([k]) => prefixes.some(p => k.startsWith(p)))
}

function splitCsv(text: string): string[] {
  return text.split(/[\n,]/).map(s => s.trim()).filter(Boolean)
}

interface CommunityFormState {
  communityName: string
  allowedRepos: string
  lockedAdmins: string
  maxEgressMode: '' | EgressMode
  maxBurst: string
  requireCiForMerge: boolean
  enforceGuardEnabled: boolean
  // Community fallback defaults (`defaults:` block) applied when a repo has no `.community-workflow/policy.yaml`
  defGuardEnabled: boolean
  defGuardBurst: string
  defGuardRoster: 'none' | 'maintainers' | 'owners' | 'either'
  defMaxPending: string
  defScenarios: Record<string, '' | EgressMode>
  defDedupEnabled: boolean
  defDedupThreshold: string
  defIssueCheckEnabled: boolean
  defPrCheckEnabled: boolean
  defVerifyEnabled: boolean
  defVerifyValidity: boolean
  defVerifyAttribution: boolean
  defTriageEnabled: boolean
  defWfRoster: 'maintainers' | 'owners' | 'either'
  defWfPrByPath: boolean
  defWfFallbackRoot: boolean
  defRevEnabled: boolean
  defRevRoster: 'maintainers' | 'owners' | 'either'
  defRevMaxFiles: string
  defCiEnabled: boolean
  defStaleEnabled: boolean
  defStaleDays: string
  defStaleCloseDays: string
}

function buildCommunityYamlFromForm(form: CommunityFormState): string {
  const repos = splitCsv(form.allowedRepos)
  const admins = splitCsv(form.lockedAdmins)
  const burstFloor = Number(form.maxBurst)
  const defBurst = Math.max(1, Math.round(Number(form.defGuardBurst) || 10))
  const defPending = Math.max(1, Math.round(Number(form.defMaxPending) || 5))
  const defThreshold = Math.min(1, Math.max(0.1, Number(form.defDedupThreshold) || 0.78))
  const defRevMax = Math.max(1, Math.round(Number(form.defRevMaxFiles) || 50))
  const defStaleWarn = Math.max(7, Math.round(Number(form.defStaleDays) || 60))
  const defStaleClose = Math.max(1, Math.round(Number(form.defStaleCloseDays) || 14))
  const explicitScenarios = Object.entries(form.defScenarios).filter(([, v]) => Boolean(v))

  return [
    '# ============================================================================',
    '# community-policy.yaml — 社区安全硬底线与无规则文件兜底默认规则 (L-Org · v2)',
    '# 生效顺序：L-Sys 平台红线 > L-Org 硬底线 > 仓库 policy.yaml > L-Org 兜底默认规则',
    '# ============================================================================',
    'version: 2',
    'kind: CommunityPolicy',
    `community_name: ${form.communityName.trim() || 'default-community'}`,
    ...(repos.length ? ['allowed_roster_repos:', ...repos.map(r => `  - ${r}`)] : []),
    'locked_floors:',
    '  floor_plugins:',
    '    - intake-guard',
    ...(form.maxEgressMode ? [`  max_egress_mode: ${form.maxEgressMode}`] : []),
    ...(Number.isFinite(burstFloor) && burstFloor >= 1 ? [`  max_burst_limit_per_10m: ${Math.round(burstFloor)}`] : []),
    `  require_ci_for_merge: ${form.requireCiForMerge}`,
    `  enforce_guard_enabled: ${form.enforceGuardEnabled}`,
    ...(admins.length ? ['  locked_admins:', ...admins.map(a => `    - ${a}`)] : []),
    'defaults:',
    '  service:',
    '    ingress:',
    '      guard:',
    `        enabled: ${form.defGuardEnabled}`,
    `        trust_roster: ${form.defGuardRoster}`,
    `        burst_limit_per_10m: ${defBurst}`,
    '    egress:',
    ...(explicitScenarios.length
      ? ['      scenarios:', ...explicitScenarios.map(([k, v]) => `        ${k}: ${v}`)]
      : []),
    '      attention:',
    `        max_pending_per_maintainer: ${defPending}`,
    '  business:',
    '    dedup:',
    `      enabled: ${form.defDedupEnabled}`,
    `      similarity_threshold: ${defThreshold}`,
    '    issue:',
    '      check:',
    `        enabled: ${form.defIssueCheckEnabled}`,
    '      auto_responder:',
    `        enabled: ${form.defVerifyEnabled}`,
    `        verify_validity: ${form.defVerifyValidity}`,
    `        source_attribution: ${form.defVerifyAttribution}`,
    '      triage_label:',
    `        enabled: ${form.defTriageEnabled}`,
    '    pr_check:',
    `      enabled: ${form.defPrCheckEnabled}`,
    '    workflow:',
    `      roster: ${form.defWfRoster}`,
    `      pr_by_path: ${form.defWfPrByPath}`,
    `      fallback_to_root: ${form.defWfFallbackRoot}`,
    `      require_ci_for_merge: ${form.requireCiForMerge}`,
    '    review:',
    `      enabled: ${form.defRevEnabled}`,
    `      roster: ${form.defRevRoster}`,
    `      max_files: ${defRevMax}`,
    '    ci_doctor:',
    `      enabled: ${form.defCiEnabled}`,
    '    stale:',
    `      enabled: ${form.defStaleEnabled}`,
    `      days_before_stale: ${defStaleWarn}`,
    `      days_before_close: ${defStaleClose}`,
    '',
  ].join('\n')
}

/**
 * Compact inheritance & deep-link bar placed at the top of existing settings pages.
 */
export function PolicyInheritanceBar({ group }: { group: SettingsGroup }) {
  const { call, navigate, notify, t } = usePanel()
  const settingsCtx = useOptionalSettings()
  const [effective, setEffective] = useState<EffectiveData>()
  const [syncing, setSyncing] = useState(false)
  const activeProject = getActiveProject()
  const sectionId = SETTINGS_TO_POLICY_SECTION[group]
  const meta = POLICY_RULE_SECTIONS.find(s => s.id === sectionId)

  useEffect(() => {
    if (!sectionId) return
    let active = true
    void call('GET policy/effective')
      .then(data => { if (active) setEffective(data) })
      .catch(() => { /* Keep existing settings page usable even if Policy Engine route is unavailable */ })
    return () => { active = false }
  }, [call, sectionId])

  if (!meta) return null

  const syncFromPolicyCenter = async () => {
    setSyncing(true)
    try {
      const res = await call('POST policy/sync-settings')
      if (res.effective) setEffective(res.effective)
      await settingsCtx?.reload()
      notify(t('policyRefSynced'))
    } catch {
      const latest = await call('GET policy/effective').catch(() => undefined)
      if (latest) setEffective(latest)
      await settingsCtx?.reload()
    } finally {
      setSyncing(false)
    }
  }

  const entries = effective ? filterSectionProvenance(effective.provenance, meta.prefixes) : []
  const origins = [...new Set(entries.map(([, o]) => o))]
  const moduleComparisons = effective?.fieldComparisons?.filter(c => c.module === meta.id) ?? []
  const clampedCount = moduleComparisons.filter(c => c.clamped).length
  const hasClamped = clampedCount > 0 || origins.includes('l-sys') || origins.includes('l-org')
  const isGitOps = effective?.sourceMode !== 'sa-panel'
  const fmt = (v: unknown) => Array.isArray(v) ? (v.length ? v.join(',') : '空') : String(v)

  return <div className="dt-banner dt-policy-ref" role="region" aria-label={t('policyRefPrefix')}>
    <div className="dt-policy-ref-main">
      <div className="dt-policy-ref-head">
        <span className="dt-tag" data-tone="info">{t('policyRefPrefix')}</span>
        <span className="dt-tag" data-tone={meta.kind === 'service' ? 'info' : 'neutral'}>
          {t(`policySection.${meta.id}`)}
        </span>
        {effective?.repoPolicy && <span className="dt-tag" data-tone={effective.repoPolicy.found ? 'success' : 'warning'}>
          {effective.repoPolicy.found ? t('policyRefRepoYamlLoaded') : t('policyCenterUsingFallback')}
        </span>}
        {effective && <span className="dt-tag" data-tone="outline">
          {t('policyCenterRevision')} #{effective.revision}
        </span>}
        {activeProject !== 'default' && <span className="dt-tag" data-tone="info">
          {t('policyCenterScopeRepo', { project: activeProject })}
        </span>}
        {clampedCount > 0 && <span className="dt-tag" data-tone="warning">
          {t('policyCenterFieldClamped')}: {clampedCount}
        </span>}
      </div>
      {moduleComparisons.length > 0 && <div className="dt-hint">
        {t('policyRefEffectiveSummary')}：
        {moduleComparisons.slice(0, 3).map(c =>
          `${c.field.split('.').slice(-1)[0]}=${fmt(c.effective)}${c.clamped ? ` (${t('policyCenterFieldClamped')})` : ''}`,
        ).join(' · ')}
      </div>}
      {isGitOps && <div className="dt-hint">{t('policyRefReadOnlyHint')}</div>}
      {!isGitOps && hasClamped && <div className="dt-hint">{t('policyRefClampedHint')}</div>}
    </div>
    <div className="dt-actions">
      <button
        type="button"
        className="dt-btn dt-btn-sm dt-btn-ghost"
        disabled={syncing}
        onClick={() => void syncFromPolicyCenter()}
      >
        {t('policyRefSyncNow')}
      </button>
      <button
        type="button"
        className="dt-btn dt-btn-sm dt-btn-ghost"
        onClick={() => navigate(policyCenterRoute('decisions'))}
      >
        {t('policyRefOpenSop')} →
      </button>
      <button
        type="button"
        className="dt-btn dt-btn-sm dt-btn-outline"
        onClick={() => navigate(policyCenterRoute(meta.id))}
      >
        {t('policyRefJump')} →
      </button>
    </div>
  </div>
}

type PrimarySection = 'rules' | 'decisions'
type RuleSubTab = 'service' | 'business' | 'yaml'
type DecisionSubTab = 'status' | 'sop' | 'sim' | 'runtime'
type ServiceGroupId = 'rbac' | 'guard' | 'egress' | 'sandbox'
type BusinessGroupId = 'stage1' | 'stage2' | 'stage3' | 'stage4' | 'stage5'

interface MatrixRow {
  readonly id: string
  readonly name: string
  readonly desc: string
  readonly lSys: ReactNode
  readonly lOrg: ReactNode
  readonly lRepo: ReactNode
  readonly effectiveValue: ReactNode
  readonly origin?: string
  readonly clamped?: boolean
}

function PolicyComparisonTable({ rows }: { rows: readonly MatrixRow[] }) {
  const { t } = usePanel()
  return <div className="dt-policy-matrix-wrap">
    <table className="dt-policy-matrix">
      <thead>
        <tr>
          <th style={{ width: '25%' }}>{t('policyCenterColRule')}</th>
          <th style={{ width: '15%' }}>{t('policyCenterColSys')}</th>
          <th style={{ width: '24%' }}>{t('policyCenterColOrg')}</th>
          <th style={{ width: '19%' }}>{t('policyCenterColRepo')}</th>
          <th style={{ width: '17%' }}>{t('policyCenterColEffective')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(row => {
          const badge = row.origin ? (ORIGIN_META[row.origin] ?? { label: row.origin, tone: 'neutral' as const }) : undefined
          return <tr key={row.id}>
            <td>
              <span className="dt-policy-rule-name">{row.name}</span>
              <span className="dt-policy-rule-desc">{row.desc}</span>
            </td>
            <td>{row.lSys}</td>
            <td>{row.lOrg}</td>
            <td>{row.lRepo}</td>
            <td>
              <div className="dt-policy-cell-eff">
                <strong>{row.effectiveValue}</strong>
                {badge && <span className="dt-tag" data-tone={row.clamped ? 'warning' : badge.tone}>
                  {row.clamped ? `${badge.label} · ${t('policyCenterFieldClamped')}` : badge.label}
                </span>}
              </div>
            </td>
          </tr>
        })}
      </tbody>
    </table>
  </div>
}

function parseInitialFocus(tabParam: string | undefined): {
  primary: PrimarySection
  ruleSub: RuleSubTab
  decisionSub: DecisionSubTab
  serviceGroup?: ServiceGroupId
  businessGroup?: BusinessGroupId
  section?: PolicyRuleSectionId
} {
  if (!tabParam || tabParam === 'rules' || tabParam === 'service') return { primary: 'rules', ruleSub: 'service', decisionSub: 'status' }
  if (tabParam === 'business') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status' }
  if (tabParam === 'yaml') return { primary: 'rules', ruleSub: 'yaml', decisionSub: 'status' }
  if (tabParam === 'decisions') return { primary: 'decisions', ruleSub: 'service', decisionSub: 'status' }
  if (tabParam === 'runtime') return { primary: 'decisions', ruleSub: 'service', decisionSub: 'runtime' }
  if (tabParam === 'rbac') return { primary: 'rules', ruleSub: 'service', decisionSub: 'status', serviceGroup: 'rbac', section: 'rbac' }
  if (tabParam === 'guard') return { primary: 'rules', ruleSub: 'service', decisionSub: 'status', serviceGroup: 'guard', section: 'guard' }
  if (tabParam === 'egress') return { primary: 'rules', ruleSub: 'service', decisionSub: 'status', serviceGroup: 'egress', section: 'egress' }
  if (tabParam === 'sandbox') return { primary: 'rules', ruleSub: 'service', decisionSub: 'status', serviceGroup: 'sandbox', section: 'sandbox' }
  if (tabParam === 'dedup' || tabParam === 'check') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status', businessGroup: 'stage1', section: tabParam }
  if (tabParam === 'verify') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status', businessGroup: 'stage2', section: 'verify' }
  if (tabParam === 'triage' || tabParam === 'workflow') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status', businessGroup: 'stage3', section: tabParam }
  if (tabParam === 'review' || tabParam === 'ci') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status', businessGroup: 'stage4', section: tabParam }
  if (tabParam === 'stale') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status', businessGroup: 'stage5', section: 'stale' }
  return { primary: 'rules', ruleSub: 'service', decisionSub: 'status' }
}

/**
 * Manager-facing Multi-Repo Policy Center Console:
 * - Top Overview Card: 4 community KPIs (Decision-first) + fixed-height scrollable repo list
 * - Two clear top-level sections:
 *   1. Rule Config (`规则配置`): Service Security | Business Workflows | Policy Files (YAML)
 *   2. Decision Board (`决策看板`): Live Decision Telemetry | Governance Procedures (SOP) | Simulator & RBAC | Emergency Circuits & Approvals
 */
export function PolicyCenterPage({ focus, initialTab }: { focus?: string; initialTab?: string } = {}) {
  const { call, navigate, t } = usePanel()
  const targetTab = focus ?? initialTab
  const parsed = parseInitialFocus(targetTab)

  const [primarySection, setPrimarySection] = useState<PrimarySection>(parsed.primary)
  const [ruleSubTab, setRuleSubTab] = useState<RuleSubTab>(parsed.ruleSub)
  const [serviceGroup, setServiceGroup] = useState<ServiceGroupId | undefined>(parsed.serviceGroup)
  const [businessGroup, setBusinessGroup] = useState<BusinessGroupId | undefined>(parsed.businessGroup)
  const [decisionSubTab, setDecisionSubTab] = useState<DecisionSubTab>(parsed.decisionSub)
  const [decisionFilter, setDecisionFilter] = useState<'all' | 'runtime' | 'blocked'>('all')
  const [inspectedProject, setInspectedProject] = useState<string>(() => getActiveProject())

  const [effective, setEffective] = useState<EffectiveData>()
  const [audit, setAudit] = useState<AuditData>()
  const [projects, setProjects] = useState<ProjectRow[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // L-Org Community Floors & Fallback Defaults form state (`community-policy.yaml`)
  const [communityYaml, setCommunityYaml] = useState('')
  const [orgForm, setOrgForm] = useState<CommunityFormState>({
    communityName: 'default-community',
    allowedRepos: 'cann/community',
    lockedAdmins: '',
    maxEgressMode: '',
    maxBurst: '',
    requireCiForMerge: true,
    enforceGuardEnabled: true,
    defGuardEnabled: true,
    defGuardBurst: '10',
    defGuardRoster: 'either',
    defMaxPending: '5',
    defScenarios: {},
    defDedupEnabled: true,
    defDedupThreshold: '0.78',
    defIssueCheckEnabled: true,
    defPrCheckEnabled: true,
    defVerifyEnabled: false,
    defVerifyValidity: false,
    defVerifyAttribution: false,
    defTriageEnabled: false,
    defWfRoster: 'maintainers',
    defWfPrByPath: true,
    defWfFallbackRoot: true,
    defRevEnabled: true,
    defRevRoster: 'owners',
    defRevMaxFiles: '50',
    defCiEnabled: false,
    defStaleEnabled: false,
    defStaleDays: '60',
    defStaleCloseDays: '14',
  })
  const [savedOrgSnapshot, setSavedOrgSnapshot] = useState('')

  // Legacy sa-panel inline override state (only rendered when repo explicitly uses `sa-panel`)
  const [repoAdmins, setRepoAdmins] = useState('')
  const [repoMaintainers, setRepoMaintainers] = useState('')
  const [repoMaintFile, setRepoMaintFile] = useState('MAINTAINERS')
  const [repoOwnersFile, setRepoOwnersFile] = useState('OWNERS')
  const [guardEnabled, setGuardEnabled] = useState(true)
  const [guardRoster, setGuardRoster] = useState<'none' | 'maintainers' | 'owners' | 'either'>('either')
  const [guardBurst, setGuardBurst] = useState('10')
  const [scenarios, setScenarios] = useState<Record<string, EgressMode>>({})
  const [maxPending, setMaxPending] = useState('5')
  const [dedupEnabled, setDedupEnabled] = useState(true)
  const [dedupThreshold, setDedupThreshold] = useState('0.78')
  const [checkEnabled, setCheckEnabled] = useState(true)
  const [prCheckEnabled, setPrCheckEnabled] = useState(true)
  const [verifyEnabled, setVerifyEnabled] = useState(false)
  const [verifyValidity, setVerifyValidity] = useState(false)
  const [verifyAttribution, setVerifyAttribution] = useState(false)
  const [triageEnabled, setTriageEnabled] = useState(false)
  const [wfRoster, setWfRoster] = useState<'maintainers' | 'owners' | 'either'>('maintainers')
  const [wfPrByPath, setWfPrByPath] = useState(true)
  const [wfFallbackRoot, setWfFallbackRoot] = useState(true)
  const [wfRequireCi, setWfRequireCi] = useState(true)
  const [revEnabled, setRevEnabled] = useState(true)
  const [revRoster, setRevRoster] = useState<'maintainers' | 'owners' | 'either'>('owners')
  const [revMaxFiles, setRevMaxFiles] = useState('50')
  const [ciEnabled, setCiEnabled] = useState(false)
  const [staleEnabled, setStaleEnabled] = useState(false)
  const [staleDays, setStaleDays] = useState('60')
  const [staleCloseDays, setStaleCloseDays] = useState('14')

  // YAML workbench
  const [candidateYaml, setCandidateYaml] = useState('')
  const [validation, setValidation] = useState<ValidateData>()

  // Decision & RBAC simulator
  const [decTrigger, setDecTrigger] = useState<ProcedureTrigger>('issue.opened')
  const [decActor, setDecActor] = useState('ext-dev')
  const [decAction, setDecAction] = useState<'' | PolicyAction>('')
  const [decAuthor, setDecAuthor] = useState('')
  const [decBurst, setDecBurst] = useState('1')
  const [decToolCmd, setDecToolCmd] = useState('')
  const [decTakenOver, setDecTakenOver] = useState(false)
  const [decResult, setDecResult] = useState<DecisionData>()

  const [simLogin, setSimLogin] = useState('')
  const [simAction, setSimAction] = useState<PolicyAction>('pull.merge')
  const [simAuthor, setSimAuthor] = useState('')
  const [simPaths, setSimPaths] = useState('')
  const [simQuarantined, setSimQuarantined] = useState(false)
  const [simResult, setSimResult] = useState<RbacSimData>()

  // Circuits & Drafts
  const [tripTarget, setTripTarget] = useState('scenario:issue_auto_response')
  const [tripMode, setTripMode] = useState<'draft' | 'shadow' | 'off'>('shadow')
  const [tripReason, setTripReason] = useState('')
  const [operatorLogin, setOperatorLogin] = useState('')

  useEffect(() => {
    const next = parseInitialFocus(targetTab)
    setPrimarySection(next.primary)
    setRuleSubTab(next.ruleSub)
    setDecisionSubTab(next.decisionSub)
    setServiceGroup(next.serviceGroup)
    setBusinessGroup(next.businessGroup)
  }, [targetTab])

  const hydrateForms = (eff: EffectiveData) => {
    const org = eff.orgBaseline
    const d = org?.defaults
    const nextOrg: CommunityFormState = {
      communityName: org?.communityName ?? 'default-community',
      allowedRepos: (org?.allowedRosterRepos ?? []).join(', '),
      lockedAdmins: (org?.lockedFloors?.lockedAdmins ?? []).join(', '),
      maxEgressMode: org?.lockedFloors?.maxEgressMode ?? '',
      maxBurst: org?.lockedFloors?.maxBurstLimitPer10m !== undefined ? String(org.lockedFloors.maxBurstLimitPer10m) : '',
      requireCiForMerge: org?.lockedFloors?.requireCiForMerge ?? true,
      enforceGuardEnabled: org?.lockedFloors?.enforceGuardEnabled ?? true,
      defGuardEnabled: d?.guard?.enabled ?? true,
      defGuardBurst: String(d?.guard?.burstLimitPer10m ?? 10),
      defGuardRoster: d?.guard?.trustRoster ?? 'either',
      defMaxPending: String(d?.maxPendingPerMaintainer ?? 5),
      defScenarios: { ...(d?.scenarios ?? {}) },
      defDedupEnabled: d?.dedup?.enabled ?? true,
      defDedupThreshold: String(d?.dedup?.similarityThreshold ?? 0.78),
      defIssueCheckEnabled: d?.issueCheck?.enabled ?? true,
      defPrCheckEnabled: d?.prCheck?.enabled ?? true,
      defVerifyEnabled: d?.autoResponder?.enabled ?? false,
      defVerifyValidity: d?.autoResponder?.verifyValidity ?? false,
      defVerifyAttribution: d?.autoResponder?.sourceAttribution ?? false,
      defTriageEnabled: d?.triageLabel?.enabled ?? false,
      defWfRoster: d?.workflow?.roster ?? 'maintainers',
      defWfPrByPath: d?.workflow?.prByPath ?? true,
      defWfFallbackRoot: d?.workflow?.fallbackToRoot ?? true,
      defRevEnabled: d?.review?.enabled ?? true,
      defRevRoster: d?.review?.roster ?? 'owners',
      defRevMaxFiles: String(d?.review?.maxFiles ?? 50),
      defCiEnabled: d?.ciDoctor?.enabled ?? false,
      defStaleEnabled: d?.stale?.enabled ?? false,
      defStaleDays: String(d?.stale?.daysBeforeStale ?? 60),
      defStaleCloseDays: String(d?.stale?.daysBeforeClose ?? 14),
    }
    setOrgForm(nextOrg)
    setSavedOrgSnapshot(JSON.stringify(nextOrg))

    const svc = eff.service
    const biz = eff.business
    setRepoAdmins((svc.rbac?.admins ?? []).join(', '))
    setRepoMaintainers((svc.rbac?.maintainers ?? []).join(', '))
    setRepoMaintFile(svc.rbac?.maintainersFile ?? 'MAINTAINERS')
    setRepoOwnersFile(svc.rbac?.ownersFile ?? 'OWNERS')
    setGuardEnabled(svc.ingress?.guard?.enabled ?? true)
    setGuardRoster(svc.ingress?.guard?.trustRoster ?? 'either')
    setGuardBurst(String(svc.ingress?.guard?.burstLimitPer10m ?? 10))
    setScenarios({ ...(svc.egress?.scenarios ?? {}) })
    setMaxPending(String(svc.egress?.attention?.maxPendingPerMaintainer ?? 5))
    setDedupEnabled(biz.dedup?.enabled ?? true)
    setDedupThreshold(String(biz.dedup?.similarityThreshold ?? 0.78))
    setCheckEnabled(biz.issue?.check?.enabled ?? true)
    setPrCheckEnabled(biz.prCheck?.enabled ?? true)
    setVerifyEnabled(biz.issue?.autoResponder?.enabled ?? false)
    setVerifyValidity(biz.issue?.autoResponder?.verifyValidity ?? false)
    setVerifyAttribution(biz.issue?.autoResponder?.sourceAttribution ?? false)
    setTriageEnabled(biz.issue?.triageLabel?.enabled ?? false)
    setWfRoster(biz.workflow?.roster ?? 'maintainers')
    setWfPrByPath(biz.workflow?.prByPath ?? true)
    setWfFallbackRoot(biz.workflow?.fallbackToRoot ?? true)
    setWfRequireCi(biz.workflow?.requireCiForMerge ?? true)
    setRevEnabled(biz.review?.enabled ?? true)
    setRevRoster(biz.review?.roster ?? 'owners')
    setRevMaxFiles(String(biz.review?.maxFiles ?? 50))
    setCiEnabled(biz.ciDoctor?.enabled ?? false)
    setStaleEnabled(biz.stale?.enabled ?? false)
    setStaleDays(String(biz.stale?.daysBeforeStale ?? 60))
    setStaleCloseDays(String(biz.stale?.daysBeforeClose ?? 14))
  }

  const reload = useCallback(async (targetProject?: string) => {
    const proj = targetProject ?? inspectedProject
    setError('')
    try {
      const [eff, aud, list] = await Promise.all([
        call('GET policy/effective', { project: proj }),
        call('GET policy/audit', { query: { limit: 30 }, project: proj }),
        call('GET community/projects').catch(() => ({ items: [] as ProjectRow[] })),
      ])
      setEffective(eff)
      setAudit(aud)
      setProjects(list.items)
      hydrateForms(eff)
      setCandidateYaml(eff.repoPolicy?.rawYaml || eff.effectiveYaml)
      setCommunityYaml(eff.communityYaml)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [call, inspectedProject])

  useEffect(() => { void reload(inspectedProject) }, [reload, inspectedProject])

  /** Zero-reload switch of the currently inspected repository inside Policy Center. */
  const inspectRepo = (projectId: string) => {
    setInspectedProject(projectId)
    setDecResult(undefined)
    setSimResult(undefined)
    setValidation(undefined)
  }

  const changeMode = async (patch: { sourceMode?: 'sa-panel' | 'hybrid' | 'repo-strict'; gate3Enforced?: boolean }) => {
    setBusy(true); setError(''); setNotice('')
    try {
      const next = await call('PUT policy/source-mode', {
        project: inspectedProject,
        body: { ...patch, ...(effective ? { expectedRevision: effective.revision } : {}) },
      })
      setEffective(next)
      setCandidateYaml(next.repoPolicy?.rawYaml || next.effectiveYaml)
      setNotice(t('policyCenterSaved'))
      await reload(inspectedProject)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('REVISION_CONFLICT')) { setError(t('policyCenterRevisionConflict')); await reload(inspectedProject) }
      else setError(msg)
    } finally { setBusy(false) }
  }

  const refreshBaseline = async () => {
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('POST policy/refresh', { project: inspectedProject, body: { force: true } })
      setEffective(res.effective)
      setCandidateYaml(res.effective.repoPolicy?.rawYaml || res.effective.effectiveYaml)
      setNotice(res.usedFallback ? `回退上次有效快照：${res.error ?? ''}` : `${t('policyCenterRefreshed')} (${res.changedDomains.join(', ') || '无变更'})`)
      await reload(inspectedProject)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const refreshAllBaselines = async () => {
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('POST policy/refresh-all')
      const found = res.items.filter(item => item.found).length
      setNotice(t('policyCenterRefreshAllDone', { count: res.items.length, found }))
      await reload(inspectedProject)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const saveModulePatch = async (patch: Record<string, unknown>) => {
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('POST policy/apply-patch', {
        project: inspectedProject,
        body: {
          patch,
          operatorLogin: operatorLogin.trim() || 'panel-admin',
          ...(effective ? { expectedRevision: effective.revision } : {}),
        },
      })
      if (!res.ok) {
        if (res.errorCode === 'REVISION_CONFLICT') { setError(t('policyCenterRevisionConflict')); await reload(inspectedProject) }
        else setError(res.errors?.join('; ') ?? res.errorCode ?? 'Save failed')
        return
      }
      setNotice(t('policyCenterModuleSaved'))
      await reload(inspectedProject)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const saveCommunityYaml = async (explicitYaml?: string) => {
    const yamlToSave = explicitYaml ?? buildCommunityYamlFromForm(orgForm)
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('PUT policy/community', {
        project: inspectedProject,
        body: { yaml: yamlToSave, ...(effective ? { expectedRevision: effective.revision } : {}) },
      })
      if (!res.ok) {
        if (res.errorCode === 'REVISION_CONFLICT') { setError(t('policyCenterRevisionConflict')); await reload(inspectedProject) }
        else setError(res.error ?? 'Invalid community-policy.yaml')
        return
      }
      setNotice(
        res.propagatedProjects?.length
          ? t('policyCenterCommunityPropagated', { count: res.propagatedProjects.length, projects: res.propagatedProjects.join(', ') })
          : t('policyCenterCommunitySaved'),
      )
      await reload(inspectedProject)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const validateYaml = async () => {
    setBusy(true); setError('')
    try {
      setValidation(await call('POST policy/validate', { project: inspectedProject, body: { yaml: candidateYaml } }))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const applyYaml = async () => {
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('POST policy/apply-yaml', {
        project: inspectedProject,
        body: {
          yaml: candidateYaml,
          operatorLogin: operatorLogin.trim() || 'panel-admin',
          ...(effective ? { expectedRevision: effective.revision } : {}),
        },
      })
      if (!res.ok) {
        if (res.errorCode === 'REVISION_CONFLICT') { setError(t('policyCenterRevisionConflict')); await reload(inspectedProject) }
        else setError(res.errors?.join('; ') ?? res.errorCode ?? 'Apply YAML failed')
        return
      }
      setNotice(t('policyCenterYamlApplied'))
      await reload(inspectedProject)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const runDecisionSim = async () => {
    setBusy(true); setError('')
    try {
      const burst = Number(decBurst)
      setDecResult(await call('POST policy/decide', {
        project: inspectedProject,
        body: {
          trigger: decTrigger,
          actorLogin: decActor.trim() || 'ext-dev',
          ...(decAction ? { action: decAction } : {}),
          ...(decAuthor.trim() ? { authorLogin: decAuthor.trim() } : {}),
          ...(Number.isFinite(burst) && burst >= 0 ? { burstCountIn10m: burst } : {}),
          ticketTakenOver: decTakenOver,
          ...(decToolCmd.trim() ? { toolName: 'bash', toolArguments: { command: decToolCmd.trim() } } : {}),
        },
      }))
      const freshAudit = await call('GET policy/audit', { query: { limit: 30 }, project: inspectedProject }).catch(() => undefined)
      if (freshAudit) setAudit(freshAudit)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const simulateRbac = async () => {
    if (!simLogin.trim()) return
    setBusy(true); setError('')
    try {
      setSimResult(await call('POST policy/simulate-rbac', {
        project: inspectedProject,
        body: {
          login: simLogin.trim(),
          action: simAction,
          ...(simAuthor.trim() ? { authorLogin: simAuthor.trim() } : {}),
          ...(simPaths.trim() ? { changedPaths: simPaths.split(',').map(s => s.trim()).filter(Boolean) } : {}),
          isQuarantined: simQuarantined,
        },
      }))
      const freshAudit = await call('GET policy/audit', { query: { limit: 30 }, project: inspectedProject }).catch(() => undefined)
      if (freshAudit) setAudit(freshAudit)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const tripCircuit = async () => {
    if (!tripReason.trim()) return
    setBusy(true); setError(''); setNotice('')
    try {
      await call('POST policy/circuits/trip', {
        project: inspectedProject,
        body: { targetKey: tripTarget as CircuitKey, targetMode: tripMode, reason: tripReason.trim() },
      })
      setTripReason('')
      setNotice(t('policyCenterCircuitTripped'))
      await reload(inspectedProject)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const resetCircuit = async (targetKey: string) => {
    const op = operatorLogin.trim() || 'panel-admin'
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('POST policy/circuits/reset', {
        project: inspectedProject,
        body: { targetKey: targetKey as CircuitKey, operatorLogin: op, auditReason: 'Reset via Policy Center', forceBeforeCooldown: true },
      })
      if (!res.ok) setError(`恢复失败：${res.errorCode}`)
      else { setNotice(t('policyCenterCircuitReset')); await reload(inspectedProject) }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const resolveDraft = async (draftId: string, decision: 'approved' | 'rejected') => {
    const op = operatorLogin.trim() || 'panel-admin'
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('POST policy/drafts/:id/resolve', {
        project: inspectedProject,
        id: draftId,
        body: { decision, operatorLogin: op },
      })
      if (!res.ok) setError(res.error ?? '草稿处理失败')
      else { setNotice(`草稿 ${draftId}：${decision === 'approved' ? '已批准发送' : '已驳回'}`); await reload(inspectedProject) }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const pendingDrafts = audit?.drafts.filter(d => d.status === 'pending') ?? []
  const isStrict = effective?.sourceMode === 'repo-strict'
  const isGitOpsMode = effective?.sourceMode !== 'sa-panel'
  const caps = new Set(effective?.access?.capabilities ?? [])
  const canEditOrg = !effective?.access || caps.has('policy.edit.org')
  const canEditRepo = !effective?.access || caps.has('policy.edit.repo')
  const canTripCircuit = !effective?.access || caps.has('policy.circuit.trip')
  const canResetCircuit = !effective?.access || caps.has('policy.circuit.reset')
  const canResolveDraft = !effective?.access || caps.has('policy.draft.resolve')
  const repoDisabled = busy || isStrict || !canEditRepo
  const orgDisabled = busy || !canEditOrg
  const orgDirty = Boolean(savedOrgSnapshot && JSON.stringify(orgForm) !== savedOrgSnapshot)

  const compOf = (field: string) => effective?.fieldComparisons?.find(c => c.field === field)
  const originOf = (field: string) => compOf(field)?.origin ?? effective?.provenance?.[field] ?? 'panel'
  const repoReadCell = (field: string, summary: string, legacyEditor: ReactNode): ReactNode => {
    if (!isGitOpsMode) return legacyEditor
    const fromRepoYaml = originOf(field) === 'l-repo-yaml'
    return <div className="dt-policy-cell-eff">
      <span>{fromRepoYaml ? summary : '未配置'}</span>
      <span className="dt-tag" data-tone={fromRepoYaml ? 'info' : 'neutral'}>
        {fromRepoYaml ? '仓库 YAML' : '沿用社区兜底'}
      </span>
    </div>
  }

  const overviewProjects: ProjectRow[] = projects.length > 0
    ? projects
    : effective
      ? [{
          id: inspectedProject,
          name: inspectedProject === 'default' ? '默认仓库' : inspectedProject,
          enabled: true,
          running: true,
          configured: true,
          health: 'ready',
          githubRepo: effective.repoKey,
          gitcodeRepo: null,
          activeWorkers: 0,
          indexedItems: 0,
          openIssues: 0,
          openPulls: 0,
          createdAt: effective.snapshot.compiledAt,
          policy: {
            sourceMode: effective.sourceMode,
            revision: effective.revision,
            snapshotId: effective.snapshot.snapshotId,
            activeCircuits: effective.activeCircuits.length,
            pendingDrafts: effective.pendingDraftCount,
            repoPolicyFound: effective.repoPolicy?.found ?? false,
            ...(effective.repoPolicy?.syncedAt ? { repoPolicySyncedAt: effective.repoPolicy.syncedAt } : {}),
            usingOrgFallback: !(effective.repoPolicy?.found ?? false),
            burstLimitPer10m: effective.service.ingress?.guard?.burstLimitPer10m ?? 10,
            clampedCount: (effective.fieldComparisons ?? []).filter(c => c.clamped).length,
            reviewMaxFiles: effective.business.review?.maxFiles ?? 50,
            enabledWorkflows: [
              ...(effective.service.ingress?.guard?.enabled ? ['guard'] : []),
              ...(effective.business.dedup?.enabled ? ['dedup'] : []),
              ...(effective.business.issue?.check?.enabled ? ['check'] : []),
              ...(effective.business.issue?.autoResponder?.enabled ? ['verify'] : []),
              ...(effective.business.issue?.triageLabel?.enabled ? ['triage'] : []),
              ...(effective.business.review?.enabled ? ['review'] : []),
              ...(effective.business.ciDoctor?.enabled ? ['ci'] : []),
              ...(effective.business.stale?.enabled ? ['stale'] : []),
            ],
          },
        }]
      : []

  const totalRepos = overviewProjects.length
  const runningRepos = overviewProjects.filter(p => p.running).length
  const onboardedYamlCount = overviewProjects.filter(p => p.policy?.repoPolicyFound).length
  const fallbackRepoCount = Math.max(0, totalRepos - onboardedYamlCount)
  const totalCircuits = overviewProjects.reduce((sum, p) => sum + (p.policy?.activeCircuits ?? 0), 0)
  const totalDrafts = overviewProjects.reduce((sum, p) => sum + (p.policy?.pendingDrafts ?? 0), 0)
  const decisionStats = audit?.decisionStats ?? {
    total: 0,
    runtimeTotal: 0,
    simulationTotal: 0,
    byVerdict: { allow_auto: 0, hold_draft: 0, record_shadow: 0, quarantine: 0, deny: 0 },
    byBlockingGate: {} as Record<string, number>,
  }
  const decisionList = audit?.decisions ?? []
  const filteredDecisions = decisionList.filter(d => {
    if (decisionFilter === 'runtime') return d.source !== 'simulation'
    if (decisionFilter === 'blocked') return !d.allowed
    return true
  })
  const communityDecisionTotal = overviewProjects.reduce((sum, p) => sum + (p.policy?.decisionCount ?? 0), 0) || decisionStats.total
  const communityBlockedTotal = overviewProjects.reduce((sum, p) => sum + (p.policy?.blockedDecisionCount ?? 0), 0)
    || (decisionStats.byVerdict.deny + decisionStats.byVerdict.quarantine + decisionStats.byVerdict.hold_draft)
  const orgFloor = effective?.orgBaseline?.lockedFloors

  // ============================================================================
  // Layer 2 Groups for Service Policies (4 Control Objects)
  // L-Org column edits BOTH hard floors (`locked_floors`) & fallback defaults (`defaults`)
  // ============================================================================
  const rbacRows: MatrixRow[] = effective ? [
    {
      id: 'rbac-admins',
      name: '管理员账号列表（Admin）',
      desc: '拥有社区底线编辑、熔断复位及全部治理权限的最高角色。',
      lSys: <span className="dt-tag" data-tone="danger">Bot/非显式委派不可提权</span>,
      lOrg: <input type="text" placeholder="社区锁定管理员 (逗号分隔)" value={orgForm.lockedAdmins} disabled={orgDisabled}
        onChange={e => setOrgForm(f => ({ ...f, lockedAdmins: e.target.value }))} style={{ width: '100%' }} />,
      lRepo: repoReadCell(
        'service.rbac.admins',
        (effective.service.rbac?.admins ?? []).join(', ') || '(未指定)',
        <input type="text" placeholder="仓库管理员" value={repoAdmins} disabled={repoDisabled} onChange={e => setRepoAdmins(e.target.value)} style={{ width: '100%' }} />,
      ),
      effectiveValue: (effective.service.rbac?.admins ?? []).join(', ') || '(空)',
      origin: originOf('service.rbac.admins'),
    },
    {
      id: 'rbac-maintainers',
      name: '维护者名单与花名册文件（Maintainer）',
      desc: '维护者通过仓库 YAML 定制规则，有权审批草稿、触发熔断与合入他人 PR。',
      lSys: <span className="dt-tag" data-tone="danger">严禁外部 PR 作者自合入</span>,
      lOrg: <input type="text" placeholder="跨仓名册白名单 (如 cann/community)" value={orgForm.allowedRepos} disabled={orgDisabled}
        onChange={e => setOrgForm(f => ({ ...f, allowedRepos: e.target.value }))} style={{ width: '100%' }} />,
      lRepo: repoReadCell(
        'service.rbac.maintainers',
        (effective.service.rbac?.maintainers ?? []).join(', ') || `${repoMaintFile} / ${repoOwnersFile}`,
        <div className="dt-actions">
          <input type="text" placeholder="维护者 login" value={repoMaintainers} disabled={repoDisabled} onChange={e => setRepoMaintainers(e.target.value)} />
          <input type="text" placeholder="MAINTAINERS" value={repoMaintFile} disabled={repoDisabled} onChange={e => setRepoMaintFile(e.target.value)} style={{ width: '110px' }} />
          <input type="text" placeholder="OWNERS" value={repoOwnersFile} disabled={repoDisabled} onChange={e => setRepoOwnersFile(e.target.value)} style={{ width: '90px' }} />
        </div>,
      ),
      effectiveValue: (effective.service.rbac?.maintainers ?? []).join(', ') || `文件: ${(effective.service.rbac?.ownersFiles ?? ['OWNERS']).join(', ')}`,
      origin: originOf('service.rbac.maintainers'),
    },
    {
      id: 'rbac-community',
      name: '社区组织名称与三角色边界',
      desc: 'Developer 仅可解释/设计，候补 Committer 仅非绑定陪审，不可写代码或合入。',
      lSys: <span className="dt-tag" data-tone="danger">候补 Committer 禁写/合入</span>,
      lOrg: <input type="text" value={orgForm.communityName} disabled={orgDisabled}
        onChange={e => setOrgForm(f => ({ ...f, communityName: e.target.value }))} style={{ width: '100%' }} />,
      lRepo: <span className="dt-hint">继承社区基线</span>,
      effectiveValue: effective.orgBaseline?.communityName ?? 'default-community',
      origin: 'l-org',
    },
  ] : []

  const guardRows: MatrixRow[] = effective ? [
    {
      id: 'guard-enabled',
      name: '入口防刷与异常内容拦截',
      desc: '新 Issue/PR 进入时先做防刷与提示词注入检查，异常单自动隔离。',
      lSys: <span className="dt-tag" data-tone="danger">仅读取受保护分支基线</span>,
      lOrg: <div className="dt-actions">
        <label><input type="checkbox" checked={orgForm.enforceGuardEnabled} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, enforceGuardEnabled: e.target.checked }))} /> 硬底线：强制开启</label>
        <label><input type="checkbox" checked={orgForm.defGuardEnabled} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defGuardEnabled: e.target.checked }))} /> 兜底默认开启</label>
      </div>,
      lRepo: repoReadCell(
        'service.ingress.guard.enabled',
        guardEnabled ? '开启' : '关闭',
        <label><input type="checkbox" checked={guardEnabled} disabled={repoDisabled} onChange={e => setGuardEnabled(e.target.checked)} /> 启用入口风控</label>,
      ),
      effectiveValue: effective.service.ingress?.guard?.enabled ? '开启' : '关闭',
      origin: originOf('service.ingress.guard.enabled'),
      clamped: compOf('service.ingress.guard.enabled')?.clamped,
    },
    {
      id: 'guard-burst',
      name: '单用户 10 分钟提交限流上限',
      desc: '同一非可信用户在 10 分钟内超过此条数将触发隔离标签。',
      lSys: <span className="dt-hint">必须 ≥ 1</span>,
      lOrg: <div className="dt-actions">
        <label>硬上限: <input type="number" min={1} max={1000} placeholder="不限" value={orgForm.maxBurst} disabled={orgDisabled}
          onChange={e => setOrgForm(f => ({ ...f, maxBurst: e.target.value }))} style={{ width: '70px' }} /></label>
        <label>兜底值: <input type="number" min={1} max={500} value={orgForm.defGuardBurst} disabled={orgDisabled}
          onChange={e => setOrgForm(f => ({ ...f, defGuardBurst: e.target.value }))} style={{ width: '70px' }} /></label>
      </div>,
      lRepo: repoReadCell(
        'service.ingress.guard.burst_limit_per_10m',
        `${guardBurst} 条 / 10 分钟`,
        <input type="number" min={1} max={500} value={guardBurst} disabled={repoDisabled} onChange={e => setGuardBurst(e.target.value)} style={{ width: '90px' }} />,
      ),
      effectiveValue: `${effective.service.ingress?.guard?.burstLimitPer10m ?? 10} 条 / 10 分钟`,
      origin: originOf('service.ingress.guard.burst_limit_per_10m'),
      clamped: compOf('service.ingress.guard.burst_limit_per_10m')?.clamped,
    },
    {
      id: 'guard-roster',
      name: '风控免检可信名册来源',
      desc: '命中维护者/OWNERS 名册的账号免受限流隔离。',
      lSys: <span className="dt-hint">—</span>,
      lOrg: <label>兜底：<select value={orgForm.defGuardRoster} disabled={orgDisabled}
        onChange={e => setOrgForm(f => ({ ...f, defGuardRoster: e.target.value as 'none' | 'maintainers' | 'owners' | 'either' }))}>
        <option value="either">either（任一）</option><option value="maintainers">maintainers</option><option value="owners">owners</option><option value="none">none</option>
      </select></label>,
      lRepo: repoReadCell(
        'service.ingress.guard.trust_roster',
        guardRoster,
        <select value={guardRoster} disabled={repoDisabled} onChange={e => setGuardRoster(e.target.value as 'none' | 'maintainers' | 'owners' | 'either')}>
          <option value="none">none（不免检）</option><option value="maintainers">maintainers</option><option value="owners">owners</option><option value="either">either（任一命中）</option>
        </select>,
      ),
      effectiveValue: effective.service.ingress?.guard?.trustRoster ?? 'either',
      origin: originOf('service.ingress.guard.trust_roster'),
    },
  ] : []

  const egressRows: MatrixRow[] = effective ? [
    {
      id: 'egress-ceiling',
      name: '全社区最高自动化等级上限与注意力配额',
      desc: '社区硬底线限制全社区最高外发级别；单维护者待审超额时自动降级。',
      lSys: <span className="dt-tag" data-tone="danger">熔断仅单向降级</span>,
      lOrg: <div className="dt-actions">
        <label>硬上限：<select value={orgForm.maxEgressMode} disabled={orgDisabled}
          onChange={e => setOrgForm(f => ({ ...f, maxEgressMode: e.target.value as '' | EgressMode }))}>
          <option value="">不限</option><option value="off">off</option><option value="shadow">shadow</option><option value="draft">draft</option><option value="auto">auto</option>
        </select></label>
        <label>兜底配额：<input type="number" min={1} max={100} value={orgForm.defMaxPending} disabled={orgDisabled}
          onChange={e => setOrgForm(f => ({ ...f, defMaxPending: e.target.value }))} style={{ width: '64px' }} /></label>
      </div>,
      lRepo: repoReadCell(
        'service.egress.attention.max_pending_per_maintainer',
        `单维护者配额 ${maxPending}`,
        <label>单维护者配额: <input type="number" min={1} max={100} value={maxPending} disabled={repoDisabled} onChange={e => setMaxPending(e.target.value)} style={{ width: '70px' }} /></label>,
      ),
      effectiveValue: `上限: ${orgFloor?.maxEgressMode ?? '不限'} · 配额 ${effective.service.egress?.attention?.maxPendingPerMaintainer ?? 5}`,
      origin: orgFloor?.maxEgressMode ? 'l-org' : originOf('service.egress.attention.max_pending_per_maintainer'),
    },
    ...SCENARIO_META.map(sc => {
      const field = `service.egress.scenarios.${sc.id}`
      const liveMode = effective.service.egress?.scenarios?.[sc.id] ?? 'shadow'
      const tripped = effective.activeCircuits.find(c => c.targetKey === `scenario:${sc.id}`)
      return {
        id: `egress-${sc.id}`,
        name: sc.title,
        desc: sc.desc,
        lSys: <span className="dt-hint">经外发门禁校验</span>,
        lOrg: <label>兜底：<select value={orgForm.defScenarios[sc.id] ?? ''} disabled={orgDisabled}
          onChange={e => setOrgForm(f => ({ ...f, defScenarios: { ...f.defScenarios, [sc.id]: e.target.value as '' | EgressMode } }))}>
          <option value="">内置 (shadow)</option>
          <option value="off">off（关闭）</option>
          <option value="shadow">shadow（影子）</option>
          <option value="draft">draft（草稿）</option>
          <option value="auto">auto（自动）</option>
        </select></label>,
        lRepo: repoReadCell(
          field,
          EGRESS_LABELS[scenarios[sc.id] ?? liveMode],
          <select value={scenarios[sc.id] ?? liveMode} disabled={repoDisabled}
            onChange={e => setScenarios(prev => ({ ...prev, [sc.id]: e.target.value as EgressMode }))}>
            <option value="off">off（关闭）</option><option value="shadow">shadow（影子）</option><option value="draft">draft（草稿）</option><option value="auto">auto（自动）</option>
          </select>,
        ),
        effectiveValue: tripped ? `${EGRESS_LABELS[tripped.cappedMode]}（已熔断）` : EGRESS_LABELS[liveMode],
        origin: tripped ? 'circuit' : originOf(field),
        clamped: Boolean(tripped) || compOf(field)?.clamped,
      }
    }),
  ] : []

  const sandboxRows: MatrixRow[] = effective ? [
    {
      id: 'sandbox-tool-guard',
      name: '单调工具红线守卫（L-SYS-TOOL-GUARD-01）',
      desc: '在 Agent 调用 Shell/写文件前强制拦截强推主干、--admin 合入、篡改策略/名册文件、凭据外传及人工接管期写操作。',
      lSys: <span className="dt-tag" data-tone="danger">硬锁定 · 不可关闭</span>,
      lOrg: <span className="dt-hint">不可放宽</span>,
      lRepo: <span className="dt-hint">不可覆盖</span>,
      effectiveValue: '强制生效（ctx.tools.guard）',
      origin: 'l-sys',
    },
    {
      id: 'sandbox-session',
      name: '执行器沙箱与 Issue 复现隔离模式',
      desc: '当社区硬底线将最高外发收紧至 off/shadow 时，执行器自动降级为 workspace-write；Issue 复现始终 read-only。',
      lSys: <span className="dt-tag" data-tone="danger">分析插件零写凭据</span>,
      lOrg: <span className="dt-hint">随社区外发上限联动</span>,
      lRepo: <span className="dt-hint">自动跟随收紧</span>,
      effectiveValue: (orgFloor?.maxEgressMode === 'off' || orgFloor?.maxEgressMode === 'shadow')
        ? '执行器: workspace-write / 复现: read-only'
        : '执行器: danger-full-access / 复现: read-only',
      origin: (orgFloor?.maxEgressMode === 'off' || orgFloor?.maxEgressMode === 'shadow') ? 'l-org' : 'l-sys',
    },
  ] : []

  // ============================================================================
  // Layer 2 Groups for Business Policies (5 Governance Workflow Stages)
  // L-Org column edits community fallback defaults (`defaults.business.*`) & floors
  // ============================================================================
  const stage1Rows: MatrixRow[] = effective ? [
    {
      id: 'biz-dedup',
      name: '历史根因去重识别',
      desc: '比对历史 Issue/PR 语料，识别重复单并阻断下游重复分析。',
      lSys: <span className="dt-hint">—</span>,
      lOrg: <div className="dt-actions">
        <label><input type="checkbox" checked={orgForm.defDedupEnabled} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defDedupEnabled: e.target.checked }))} /> 兜底开启</label>
        <label>阈值:<input type="number" step="0.01" min={0.1} max={1} value={orgForm.defDedupThreshold} disabled={orgDisabled}
          onChange={e => setOrgForm(f => ({ ...f, defDedupThreshold: e.target.value }))} style={{ width: '66px' }} /></label>
      </div>,
      lRepo: repoReadCell(
        'business.dedup.enabled',
        dedupEnabled ? `开启（阈值 ${dedupThreshold}）` : '关闭',
        <div className="dt-actions">
          <label><input type="checkbox" checked={dedupEnabled} disabled={repoDisabled} onChange={e => setDedupEnabled(e.target.checked)} /> 开启</label>
          <label>阈值: <input type="number" step="0.01" min={0.1} max={1} value={dedupThreshold} disabled={repoDisabled} onChange={e => setDedupThreshold(e.target.value)} style={{ width: '72px' }} /></label>
        </div>,
      ),
      effectiveValue: effective.business.dedup?.enabled ? `开启（阈值 ${effective.business.dedup.similarityThreshold}）` : '关闭',
      origin: originOf('business.dedup.enabled'),
    },
    {
      id: 'biz-issue-check',
      name: 'Issue 模板要素规范检查',
      desc: '校验复现步骤、版本环境等必填信息，不完整时打标签引导补充。',
      lSys: <span className="dt-hint">—</span>,
      lOrg: <label><input type="checkbox" checked={orgForm.defIssueCheckEnabled} disabled={orgDisabled}
        onChange={e => setOrgForm(f => ({ ...f, defIssueCheckEnabled: e.target.checked }))} /> 兜底默认开启</label>,
      lRepo: repoReadCell(
        'business.issue.check.enabled',
        checkEnabled ? '开启' : '关闭',
        <label><input type="checkbox" checked={checkEnabled} disabled={repoDisabled} onChange={e => setCheckEnabled(e.target.checked)} /> 开启</label>,
      ),
      effectiveValue: effective.business.issue?.check?.enabled ? '开启' : '关闭',
      origin: originOf('business.issue.check.enabled'),
    },
    {
      id: 'biz-pr-check',
      name: 'PR 预检（冲突提示 / 关联 Issue）',
      desc: '进入 AI 代码评审前检查 PR 是否存在合入冲突及合规描述。',
      lSys: <span className="dt-hint">—</span>,
      lOrg: <label><input type="checkbox" checked={orgForm.defPrCheckEnabled} disabled={orgDisabled}
        onChange={e => setOrgForm(f => ({ ...f, defPrCheckEnabled: e.target.checked }))} /> 兜底默认开启</label>,
      lRepo: repoReadCell(
        'business.pr_check.enabled',
        prCheckEnabled ? '开启' : '关闭',
        <label><input type="checkbox" checked={prCheckEnabled} disabled={repoDisabled} onChange={e => setPrCheckEnabled(e.target.checked)} /> 开启</label>,
      ),
      effectiveValue: effective.business.prCheck?.enabled ? '开启' : '关闭',
      origin: originOf('business.pr_check.enabled'),
    },
  ] : []

  const stage2Rows: MatrixRow[] = effective ? [
    {
      id: 'biz-auto-responder',
      name: 'Issue 自动答疑（文档与历史案例）',
      desc: '结合仓库文档与已解决历史单给出可验证排查建议。',
      lSys: <span className="dt-hint">受外发等级约束</span>,
      lOrg: <label><input type="checkbox" checked={orgForm.defVerifyEnabled} disabled={orgDisabled}
        onChange={e => setOrgForm(f => ({ ...f, defVerifyEnabled: e.target.checked }))} /> 兜底默认开启</label>,
      lRepo: repoReadCell(
        'business.issue.auto_responder.enabled',
        verifyEnabled ? '开启' : '关闭',
        <label><input type="checkbox" checked={verifyEnabled} disabled={repoDisabled} onChange={e => setVerifyEnabled(e.target.checked)} /> 开启</label>,
      ),
      effectiveValue: effective.business.issue?.autoResponder?.enabled ? '开启' : '关闭',
      origin: originOf('business.issue.auto_responder.enabled'),
    },
    {
      id: 'biz-verify-validity',
      name: 'Issue 有效性验证与源码归因',
      desc: '判断问题是否有效/已修复，并只读源码定位根因。',
      lSys: <span className="dt-tag" data-tone="danger">只读源码 · 零写凭据</span>,
      lOrg: <div className="dt-actions">
        <label><input type="checkbox" checked={orgForm.defVerifyValidity} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defVerifyValidity: e.target.checked }))} /> 兜底验证</label>
        <label><input type="checkbox" checked={orgForm.defVerifyAttribution} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defVerifyAttribution: e.target.checked }))} /> 兜底归因</label>
      </div>,
      lRepo: repoReadCell(
        'business.issue.auto_responder.verify_validity',
        `验证=${verifyValidity ? '开' : '关'} · 归因=${verifyAttribution ? '开' : '关'}`,
        <div className="dt-actions">
          <label><input type="checkbox" checked={verifyValidity} disabled={repoDisabled} onChange={e => setVerifyValidity(e.target.checked)} /> 有效性验证</label>
          <label><input type="checkbox" checked={verifyAttribution} disabled={repoDisabled} onChange={e => setVerifyAttribution(e.target.checked)} /> 源码归因</label>
        </div>,
      ),
      effectiveValue: `验证=${effective.business.issue?.autoResponder?.verifyValidity ? '开' : '关'} · 归因=${effective.business.issue?.autoResponder?.sourceAttribution ? '开' : '关'}`,
      origin: originOf('business.issue.auto_responder.verify_validity'),
    },
  ] : []

  const stage3Rows: MatrixRow[] = effective ? [
    {
      id: 'biz-triage-label',
      name: 'Issue 智能分类打标',
      desc: '按内容语义自动贴分类标签（bug / feature / question 等）。',
      lSys: <span className="dt-hint">—</span>,
      lOrg: <label><input type="checkbox" checked={orgForm.defTriageEnabled} disabled={orgDisabled}
        onChange={e => setOrgForm(f => ({ ...f, defTriageEnabled: e.target.checked }))} /> 兜底默认开启</label>,
      lRepo: repoReadCell(
        'business.issue.triage_label.enabled',
        triageEnabled ? '开启' : '关闭',
        <label><input type="checkbox" checked={triageEnabled} disabled={repoDisabled} onChange={e => setTriageEnabled(e.target.checked)} /> 开启</label>,
      ),
      effectiveValue: effective.business.issue?.triageLabel?.enabled ? '开启' : '关闭',
      origin: originOf('business.issue.triage_label.enabled'),
    },
    {
      id: 'biz-workflow-routing',
      name: '责任人路由与路径归属匹配',
      desc: '根据变更文件路径自动从 OWNERS / MAINTAINERS 匹配责任人与评审人。',
      lSys: <span className="dt-hint">仅采信受保护分支名册</span>,
      lOrg: <div className="dt-actions">
        <select value={orgForm.defWfRoster} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defWfRoster: e.target.value as 'maintainers' | 'owners' | 'either' }))}>
          <option value="maintainers">maintainers</option><option value="owners">owners</option><option value="either">either</option>
        </select>
        <label><input type="checkbox" checked={orgForm.defWfPrByPath} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defWfPrByPath: e.target.checked }))} /> 按路径</label>
        <label><input type="checkbox" checked={orgForm.defWfFallbackRoot} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defWfFallbackRoot: e.target.checked }))} /> 根回退</label>
      </div>,
      lRepo: repoReadCell(
        'business.workflow.roster',
        `${wfRoster}（路径=${wfPrByPath ? '开' : '关'} · 根回退=${wfFallbackRoot ? '开' : '关'}）`,
        <div className="dt-actions">
          <select value={wfRoster} disabled={repoDisabled} onChange={e => setWfRoster(e.target.value as 'maintainers' | 'owners' | 'either')}>
            <option value="maintainers">maintainers</option><option value="owners">owners</option><option value="either">either</option>
          </select>
          <label><input type="checkbox" checked={wfPrByPath} disabled={repoDisabled} onChange={e => setWfPrByPath(e.target.checked)} /> 按路径</label>
          <label><input type="checkbox" checked={wfFallbackRoot} disabled={repoDisabled} onChange={e => setWfFallbackRoot(e.target.checked)} /> 根回退</label>
        </div>,
      ),
      effectiveValue: `${effective.business.workflow?.roster ?? 'maintainers'}（路径=${effective.business.workflow?.prByPath ? '开' : '关'}）`,
      origin: originOf('business.workflow.roster'),
    },
  ] : []

  const stage4Rows: MatrixRow[] = effective ? [
    {
      id: 'biz-review',
      name: 'PR 自动代码评审与文件上限',
      desc: '新提交或更新 PR 时触发增量代码评审，限制单次最大文件数避免超载。',
      lSys: <span className="dt-hint">—</span>,
      lOrg: <div className="dt-actions">
        <label><input type="checkbox" checked={orgForm.defRevEnabled} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defRevEnabled: e.target.checked }))} /> 兜底开启</label>
        <label>上限:<input type="number" min={1} max={500} value={orgForm.defRevMaxFiles} disabled={orgDisabled}
          onChange={e => setOrgForm(f => ({ ...f, defRevMaxFiles: e.target.value }))} style={{ width: '64px' }} /></label>
      </div>,
      lRepo: repoReadCell(
        'business.review.enabled',
        revEnabled ? `开启（${revRoster} · ≤${revMaxFiles} 文件）` : '关闭',
        <div className="dt-actions">
          <label><input type="checkbox" checked={revEnabled} disabled={repoDisabled} onChange={e => setRevEnabled(e.target.checked)} /> 开启</label>
          <select value={revRoster} disabled={repoDisabled} onChange={e => setRevRoster(e.target.value as 'maintainers' | 'owners' | 'either')}>
            <option value="maintainers">maintainers</option><option value="owners">owners</option><option value="either">either</option>
          </select>
          <label>上限: <input type="number" min={1} max={500} value={revMaxFiles} disabled={repoDisabled} onChange={e => setRevMaxFiles(e.target.value)} style={{ width: '70px' }} /></label>
        </div>,
      ),
      effectiveValue: effective.business.review?.enabled ? `开启（≤${effective.business.review.maxFiles} 文件）` : '关闭',
      origin: originOf('business.review.enabled'),
    },
    {
      id: 'biz-ci-doctor',
      name: 'CI 失败日志诊断（CI Doctor）',
      desc: 'PR 流水线失败时自动分析日志并匹配 gate-rules-db 给出修复建议。',
      lSys: <span className="dt-hint">—</span>,
      lOrg: <label><input type="checkbox" checked={orgForm.defCiEnabled} disabled={orgDisabled}
        onChange={e => setOrgForm(f => ({ ...f, defCiEnabled: e.target.checked }))} /> 兜底默认开启</label>,
      lRepo: repoReadCell(
        'business.ci_doctor.enabled',
        ciEnabled ? '开启' : '关闭',
        <label><input type="checkbox" checked={ciEnabled} disabled={repoDisabled} onChange={e => setCiEnabled(e.target.checked)} /> 开启</label>,
      ),
      effectiveValue: effective.business.ciDoctor?.enabled ? '开启' : '关闭',
      origin: originOf('business.ci_doctor.enabled'),
    },
    {
      id: 'biz-require-ci',
      name: 'PR 合入前强制要求 CI 通过',
      desc: '未通过必选 CI 检查的 PR 不允许通过 @合入 指令合并。',
      lSys: <span className="dt-tag" data-tone="danger">禁止 --admin 绕过</span>,
      lOrg: <label><input type="checkbox" checked={orgForm.requireCiForMerge} disabled={orgDisabled}
        onChange={e => setOrgForm(f => ({ ...f, requireCiForMerge: e.target.checked }))} /> 硬底线：社区强制 CI</label>,
      lRepo: repoReadCell(
        'business.workflow.require_ci_for_merge',
        wfRequireCi ? '要求 CI 通过' : '可选',
        <label><input type="checkbox" checked={wfRequireCi} disabled={repoDisabled} onChange={e => setWfRequireCi(e.target.checked)} /> 要求 CI 通过</label>,
      ),
      effectiveValue: effective.business.workflow?.requireCiForMerge ? '强制通过' : '可选',
      origin: originOf('business.workflow.require_ci_for_merge'),
      clamped: compOf('business.workflow.require_ci_for_merge')?.clamped,
    },
  ] : []

  const stage5Rows: MatrixRow[] = effective ? [
    {
      id: 'biz-stale',
      name: '沉寂 Issue/PR 定期提醒与自动关闭',
      desc: '长期无互动的开放单先贴沉寂标签提醒，超期后自动关闭。',
      lSys: <span className="dt-hint">—</span>,
      lOrg: <div className="dt-actions">
        <label><input type="checkbox" checked={orgForm.defStaleEnabled} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defStaleEnabled: e.target.checked }))} /> 兜底开启</label>
        <label>提醒:<input type="number" min={7} max={365} value={orgForm.defStaleDays} disabled={orgDisabled}
          onChange={e => setOrgForm(f => ({ ...f, defStaleDays: e.target.value }))} style={{ width: '58px' }} /></label>
        <label>关闭:<input type="number" min={1} max={180} value={orgForm.defStaleCloseDays} disabled={orgDisabled}
          onChange={e => setOrgForm(f => ({ ...f, defStaleCloseDays: e.target.value }))} style={{ width: '58px' }} /></label>
      </div>,
      lRepo: repoReadCell(
        'business.stale.enabled',
        staleEnabled ? `开启（${staleDays}d / +${staleCloseDays}d）` : '关闭',
        <div className="dt-actions">
          <label><input type="checkbox" checked={staleEnabled} disabled={repoDisabled} onChange={e => setStaleEnabled(e.target.checked)} /> 开启</label>
          <label>提醒天: <input type="number" min={7} max={365} value={staleDays} disabled={repoDisabled} onChange={e => setStaleDays(e.target.value)} style={{ width: '65px' }} /></label>
          <label>关闭天: <input type="number" min={1} max={180} value={staleCloseDays} disabled={repoDisabled} onChange={e => setStaleCloseDays(e.target.value)} style={{ width: '65px' }} /></label>
        </div>,
      ),
      effectiveValue: effective.business.stale?.enabled
        ? `开启（${effective.business.stale.daysBeforeStale}d 提醒 / +${effective.business.stale.daysBeforeClose}d 关闭）`
        : '关闭',
      origin: originOf('business.stale.enabled'),
    },
  ] : []

  return <div className="dt-section">
    <p className="dt-hint">{t('policyCenterIntro')}</p>
    {error && <div className="dt-banner dt-danger" role="alert">{error}</div>}
    {notice && <div className="dt-banner" role="status">{notice}</div>}

    {/* Top Overview Card: Pure Community Stats + Fixed-Height Scrollable Repo/Project List */}
    {effective && <section className="dt-form dt-block">
      <div className="dt-head">
        <div className="dt-head-title">
          <h3 className="dt-block-title">{t('policyCenterSnapshot')}</h3>
          {effective.access && <span className="dt-tag" data-tone={effective.access.owner || effective.access.role === 'admin' ? 'info' : 'neutral'}>
            {ROLE_LABELS[effective.access.role] ?? effective.access.role}
          </span>}
        </div>
        <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canEditOrg} onClick={() => void refreshAllBaselines()}>
          {totalRepos > 1 ? t('policyCenterRefreshAll') : t('policyCenterRefresh')}
        </button>
      </div>

      {/* 4 Crisp Community-Wide KPI Cards (Decision-first) */}
      <div className="dt-kpi-grid dt-kpi-grid-4">
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">策略决策</div>
          <div className="dt-kpi-value">{communityDecisionTotal} 次</div>
          <div className="dt-hint">放行 {decisionStats.byVerdict.allow_auto} · 降级 {decisionStats.byVerdict.hold_draft + decisionStats.byVerdict.record_shadow} · 拦截 {communityBlockedTotal}</div>
        </div>
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">纳管仓库</div>
          <div className="dt-kpi-value">{totalRepos} 个</div>
          <div className="dt-hint">运行中 {runningRepos} 个</div>
        </div>
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">YAML 接入</div>
          <div className="dt-kpi-value">{onboardedYamlCount} / {totalRepos}</div>
          <div className="dt-hint">{fallbackRepoCount > 0 ? `${fallbackRepoCount} 个走社区兜底` : '已全部接入'}</div>
        </div>
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">安全与底线</div>
          <div>
            <span className="dt-tag" data-tone={totalCircuits > 0 || totalDrafts > 0 ? 'warning' : 'success'}>
              {totalCircuits === 0 && totalDrafts === 0 ? '运行正常' : `熔断 ${totalCircuits} · 待审 ${totalDrafts}`}
            </span>
          </div>
          <div className="dt-hint">{t('policyCenterRevision')} #{effective.revision} · 限流{orgFloor?.maxBurstLimitPer10m !== undefined ? `≤${orgFloor.maxBurstLimitPer10m}` : '不限'}</div>
        </div>
      </div>

      {/* Fixed-Height Scrollable Repo & Project List */}
      <div className="dt-policy-repo-scroll">
        <table className="dt-policy-matrix">
          <thead>
            <tr>
              <th>仓库 / 项目</th>
              <th>{t('policyCenterRepoYamlColHeader')}</th>
              <th>决策 / 拦截</th>
              <th>策略摘要</th>
              <th>状态</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {overviewProjects.map(p => {
              const pol = p.policy
              const isSelected = p.id === inspectedProject
              const repoDecisions = pol?.decisionCount ?? (isSelected ? decisionStats.total : 0)
              const repoBlocked = pol?.blockedDecisionCount ?? (isSelected ? (decisionStats.byVerdict.deny + decisionStats.byVerdict.quarantine + decisionStats.byVerdict.hold_draft) : 0)
              return <tr key={p.id}>
                <td>
                  <strong>{p.name}</strong> <span className="dt-hint"><code>{p.githubRepo ?? p.gitcodeRepo ?? p.id}</code></span>
                </td>
                <td>
                  {pol
                    ? <span className="dt-tag" data-tone={pol.repoPolicyFound ? 'success' : 'warning'}>
                        {pol.repoPolicyFound ? t('policyRefRepoYamlLoaded') : t('policyCenterUsingFallback')}
                      </span>
                    : <span className="dt-hint">未运行</span>}
                </td>
                <td>
                  {pol
                    ? <span><strong>{repoDecisions}</strong> 次 <span className="dt-hint">/ {repoBlocked} 拦</span></span>
                    : <span className="dt-hint">—</span>}
                </td>
                <td>
                  {pol
                    ? <span className="dt-hint">
                        限流 {pol.burstLimitPer10m ?? 10}/10m · 评审 ≤{pol.reviewMaxFiles ?? 50}
                        {(pol.enabledWorkflows?.length ?? 0) > 0 ? ` · ${pol.enabledWorkflows!.slice(0, 4).map(w => WORKFLOW_PILL_LABELS[w] ?? w).join('/')}` : ''}
                      </span>
                    : <span className="dt-hint">—</span>}
                </td>
                <td>
                  {pol
                    ? <span className="dt-tag" data-tone={pol.activeCircuits > 0 || pol.pendingDrafts > 0 ? 'warning' : 'success'}>
                        {pol.activeCircuits === 0 && pol.pendingDrafts === 0 ? '正常' : `熔断 ${pol.activeCircuits} · 待审 ${pol.pendingDrafts}`}
                      </span>
                    : <span className="dt-tag" data-tone="neutral">{p.health}</span>}
                </td>
                <td>
                  {isSelected
                    ? <span className="dt-tag" data-tone="info">已选中</span>
                    : p.running && (
                      <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => inspectRepo(p.id)}>
                        查看
                      </button>
                    )}
                </td>
              </tr>
            })}
          </tbody>
        </table>
      </div>
    </section>}

    {/* LAYER 1: Two Clear Top-Level Sections — Rule Config | Decision Board */}
    <div className="dt-segmented" role="tablist" style={{ gridTemplateColumns: 'repeat(2, 1fr)', maxWidth: '100%' }}>
      {([
        ['rules', 'policyCenterSectionRules'],
        ['decisions', 'policyCenterSectionDecisions'],
      ] as const).map(([id, labelKey]) => (
        <button key={id} type="button" role="tab" className="dt-segment" aria-selected={primarySection === id}
          onClick={() => setPrimarySection(id)}>
          {t(labelKey)}
        </button>
      ))}
    </div>

    {/* Sub-navigation bar inside Section 1: Rule Config */}
    {effective && primarySection === 'rules' && <div className="dt-actions">
      {([
        ['service', 'policyCenterTabService'],
        ['business', 'policyCenterTabBusiness'],
        ['yaml', 'policyCenterTabYaml'],
      ] as const).map(([id, labelKey]) => (
        <button key={id} type="button" className={`dt-pill${ruleSubTab === id ? ' dt-pill-active' : ''}`}
          onClick={() => setRuleSubTab(id)}>
          {t(labelKey)}
        </button>
      ))}
    </div>}

    {/* ===================================================================== */}
    {/* SECTION 1 · RULE CONFIG: SERVICE POLICIES -> 4 Control Objects        */}
    {/* ===================================================================== */}
    {effective && primarySection === 'rules' && ruleSubTab === 'service' && <section className="dt-form dt-block">
      {/* Compact 1-line Control Plane Bar */}
      <div className="dt-head">
        <div className="dt-actions">
          <label>{t('policyCenterSourceMode')}：
            <select value={effective.sourceMode} disabled={busy || !canEditOrg}
              onChange={e => void changeMode({ sourceMode: e.target.value as 'sa-panel' | 'hybrid' | 'repo-strict' })}>
              <option value="hybrid">仓库 YAML 优先（推荐）</option>
              <option value="repo-strict">仅仓库 YAML（只读）</option>
              <option value="sa-panel">面板兼容模式</option>
            </select>
          </label>
          <label title="草稿模式进入待审批队列，影子模式仅内部记账不对外发布">
            <input type="checkbox" checked={effective.gate3Enforced} disabled={busy || !canEditOrg}
              onChange={e => void changeMode({ gate3Enforced: e.target.checked })} />{' '}
            {t('policyCenterGate3Toggle')}
          </label>
          <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canEditRepo} onClick={refreshBaseline}>
            {t('policyCenterRefresh')}
          </button>
        </div>
        <div className="dt-actions">
          {orgDirty && <span className="dt-tag" data-tone="warning">{t('policyCenterOrgUnsaved')}</span>}
          <button type="button" className={`dt-btn dt-btn-sm ${orgDirty ? 'dt-btn-primary' : 'dt-btn-outline'}`} disabled={orgDisabled} onClick={() => void saveCommunityYaml()}>
            {t('policyCenterSaveCommunity')}
          </button>
        </div>
      </div>

      <div className="dt-head">
        <div className="dt-actions">
          <button type="button" className={`dt-pill${!serviceGroup ? ' dt-pill-active' : ''}`} onClick={() => setServiceGroup(undefined)}>全部服务</button>
          <button type="button" className={`dt-pill${serviceGroup === 'rbac' ? ' dt-pill-active' : ''}`} onClick={() => setServiceGroup('rbac')}>1. 权限与角色</button>
          <button type="button" className={`dt-pill${serviceGroup === 'guard' ? ' dt-pill-active' : ''}`} onClick={() => setServiceGroup('guard')}>2. 入口风控</button>
          <button type="button" className={`dt-pill${serviceGroup === 'egress' ? ' dt-pill-active' : ''}`} onClick={() => setServiceGroup('egress')}>3. 外发自动化</button>
          <button type="button" className={`dt-pill${serviceGroup === 'sandbox' ? ' dt-pill-active' : ''}`} onClick={() => setServiceGroup('sandbox')}>4. 执行沙箱</button>
        </div>
        {isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-ghost" onClick={() => setRuleSubTab('yaml')}>
          {t('policyCenterOpenYamlTemplate')} →
        </button>}
      </div>
      <p className="dt-hint" style={{ margin: 0 }}>{t('policyCenterGitOpsBanner')}</p>
      {effective.warnings.length > 0 && <ul className="dt-list">
        {effective.warnings.map((w, i) => <li key={i} className="dt-hint"><code>[{w.code}]</code> {w.message}</li>)}
      </ul>}

      {(!serviceGroup || serviceGroup === 'rbac') && <div className="dt-section" data-policy-section="rbac">
        <div className="dt-head">
          <h4 className="dt-section-title">1. 权限与角色（RBAC & 花名册）</h4>
          <div className="dt-actions">
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                service: {
                  rbac: {
                    admins: splitCsv(repoAdmins),
                    maintainers: splitCsv(repoMaintainers),
                    ...(repoMaintFile.trim() ? { maintainers_file: repoMaintFile.trim() } : {}),
                    ...(repoOwnersFile.trim() ? { owners_file: repoOwnersFile.trim() } : {}),
                  },
                },
              })}>{t('policyCenterSaveModule')}</button>}
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('source'), true) }}>
              {t('policyRefBackToSetting')} →
            </button>
          </div>
        </div>
        <PolicyComparisonTable rows={rbacRows} />
      </div>}

      {(!serviceGroup || serviceGroup === 'guard') && <div className="dt-section" data-policy-section="guard">
        <div className="dt-head">
          <h4 className="dt-section-title">2. 入口风控与准入（Ingress & Guard）</h4>
          <div className="dt-actions">
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                service: {
                  ingress: {
                    guard: { enabled: guardEnabled, trust_roster: guardRoster, burst_limit_per_10m: Math.max(1, Number(guardBurst) || 10) },
                  },
                },
              })}>{t('policyCenterSaveModule')}</button>}
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('guard'), true) }}>
              {t('policyRefBackToSetting')} →
            </button>
          </div>
        </div>
        <PolicyComparisonTable rows={guardRows} />
      </div>}

      {(!serviceGroup || serviceGroup === 'egress') && <div className="dt-section" data-policy-section="egress">
        <div className="dt-head">
          <h4 className="dt-section-title">3. 外发门禁与 9 场景自动化等级（含无 YAML 兜底默认值）</h4>
          <div className="dt-actions">
            <button type="button" className="dt-btn dt-btn-sm dt-btn-ghost" disabled={orgDisabled}
              onClick={() => setOrgForm(f => ({ ...f, defScenarios: Object.fromEntries(SCENARIO_META.map(s => [s.id, 'shadow' as const])) }))}>
              兜底全设影子
            </button>
            <button type="button" className="dt-btn dt-btn-sm dt-btn-ghost" disabled={orgDisabled}
              onClick={() => setOrgForm(f => ({ ...f, defScenarios: Object.fromEntries(SCENARIO_META.map(s => [s.id, 'draft' as const])) }))}>
              兜底全设草稿
            </button>
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                service: {
                  egress: { scenarios, attention: { max_pending_per_maintainer: Math.max(1, Number(maxPending) || 5) } },
                },
              })}>{t('policyCenterSaveModule')}</button>}
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('eval'), true) }}>
              {t('policyRefBackToSetting')} →
            </button>
          </div>
        </div>
        <PolicyComparisonTable rows={egressRows} />
      </div>}

      {(!serviceGroup || serviceGroup === 'sandbox') && <div className="dt-section" data-policy-section="sandbox">
        <div className="dt-head">
          <h4 className="dt-section-title">4. 执行安全、单调守卫与沙箱</h4>
          <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('execution'), true) }}>
            {t('policyRefBackToSetting')} →
          </button>
        </div>
        <PolicyComparisonTable rows={sandboxRows} />
      </div>}
    </section>}

    {/* ===================================================================== */}
    {/* SECTION 1 · RULE CONFIG: BUSINESS POLICIES -> 5 Workflow Stages       */}
    {/* ===================================================================== */}
    {effective && primarySection === 'rules' && ruleSubTab === 'business' && <section className="dt-form dt-block">
      <div className="dt-head">
        <div className="dt-actions">
          <button type="button" className={`dt-pill${!businessGroup ? ' dt-pill-active' : ''}`} onClick={() => setBusinessGroup(undefined)}>全部治理阶段</button>
          <button type="button" className={`dt-pill${businessGroup === 'stage1' ? ' dt-pill-active' : ''}`} onClick={() => setBusinessGroup('stage1')}>阶段 1 · 准入预处理</button>
          <button type="button" className={`dt-pill${businessGroup === 'stage2' ? ' dt-pill-active' : ''}`} onClick={() => setBusinessGroup('stage2')}>阶段 2 · 验证与答疑</button>
          <button type="button" className={`dt-pill${businessGroup === 'stage3' ? ' dt-pill-active' : ''}`} onClick={() => setBusinessGroup('stage3')}>阶段 3 · 分类与路由</button>
          <button type="button" className={`dt-pill${businessGroup === 'stage4' ? ' dt-pill-active' : ''}`} onClick={() => setBusinessGroup('stage4')}>阶段 4 · 评审与合入</button>
          <button type="button" className={`dt-pill${businessGroup === 'stage5' ? ' dt-pill-active' : ''}`} onClick={() => setBusinessGroup('stage5')}>阶段 5 · 长周期治理</button>
        </div>
        <div className="dt-actions">
          {orgDirty && <span className="dt-tag" data-tone="warning">{t('policyCenterOrgUnsaved')}</span>}
          <button type="button" className={`dt-btn dt-btn-sm ${orgDirty ? 'dt-btn-primary' : 'dt-btn-outline'}`} disabled={orgDisabled} onClick={() => void saveCommunityYaml()}>
            {t('policyCenterSaveCommunity')}
          </button>
        </div>
      </div>
      <div className="dt-head">
        <p className="dt-hint" style={{ margin: 0 }}>{t('policyCenterGitOpsBanner')}</p>
        {isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-ghost" onClick={() => setRuleSubTab('yaml')}>
          {t('policyCenterOpenYamlTemplate')} →
        </button>}
      </div>

      {(!businessGroup || businessGroup === 'stage1') && <div className="dt-section" data-policy-section={parsed.section === 'check' ? 'check' : 'dedup'}>
        <div className="dt-head">
          <h4 className="dt-section-title">阶段 1 · 准入预处理（去重 / Issue 规范 / PR 预检）</h4>
          <div className="dt-actions">
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                business: {
                  dedup: { enabled: dedupEnabled, similarity_threshold: Math.min(1, Math.max(0.1, Number(dedupThreshold) || 0.78)) },
                  issue: { check: { enabled: checkEnabled } },
                  pr_check: { enabled: prCheckEnabled },
                },
              })}>{t('policyCenterSaveModule')}</button>}
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('dedup'), true) }}>
              {t('settingsGroup.dedup')} →
            </button>
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('check'), true) }}>
              {t('settingsGroup.check')} →
            </button>
          </div>
        </div>
        <PolicyComparisonTable rows={stage1Rows} />
      </div>}

      {(!businessGroup || businessGroup === 'stage2') && <div className="dt-section" data-policy-section="verify">
        <div className="dt-head">
          <h4 className="dt-section-title">阶段 2 · 验证与答疑（有效性验证 / 源码归因 / 自动答疑）</h4>
          <div className="dt-actions">
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                business: {
                  issue: { auto_responder: { enabled: verifyEnabled, verify_validity: verifyValidity, source_attribution: verifyAttribution } },
                },
              })}>{t('policyCenterSaveModule')}</button>}
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('verify'), true) }}>
              {t('policyRefBackToSetting')} →
            </button>
          </div>
        </div>
        <PolicyComparisonTable rows={stage2Rows} />
      </div>}

      {(!businessGroup || businessGroup === 'stage3') && <div className="dt-section" data-policy-section={parsed.section === 'triage' ? 'triage' : 'workflow'}>
        <div className="dt-head">
          <h4 className="dt-section-title">阶段 3 · 分类与路由（智能打标 / 责任人路径分派）</h4>
          <div className="dt-actions">
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                business: {
                  issue: { triage_label: { enabled: triageEnabled } },
                  workflow: { roster: wfRoster, pr_by_path: wfPrByPath, fallback_to_root: wfFallbackRoot },
                },
              })}>{t('policyCenterSaveModule')}</button>}
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('triage'), true) }}>
              {t('settingsGroup.triage')} →
            </button>
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('workflow'), true) }}>
              {t('settingsGroup.workflow')} →
            </button>
          </div>
        </div>
        <PolicyComparisonTable rows={stage3Rows} />
      </div>}

      {(!businessGroup || businessGroup === 'stage4') && <div className="dt-section" data-policy-section={parsed.section === 'ci' ? 'ci' : 'review'}>
        <div className="dt-head">
          <h4 className="dt-section-title">阶段 4 · 评审与合入（AI 评审 / CI 诊断 / 合入门禁）</h4>
          <div className="dt-actions">
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                business: {
                  review: { enabled: revEnabled, roster: revRoster, max_files: Math.max(1, Number(revMaxFiles) || 50) },
                  ci_doctor: { enabled: ciEnabled },
                  workflow: { require_ci_for_merge: wfRequireCi },
                },
              })}>{t('policyCenterSaveModule')}</button>}
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('review'), true) }}>
              {t('settingsGroup.review')} →
            </button>
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('ci'), true) }}>
              {t('settingsGroup.ci')} →
            </button>
          </div>
        </div>
        <PolicyComparisonTable rows={stage4Rows} />
      </div>}

      {(!businessGroup || businessGroup === 'stage5') && <div className="dt-section" data-policy-section="stale">
        <div className="dt-head">
          <h4 className="dt-section-title">阶段 5 · 长周期治理（沉寂清理）</h4>
          <div className="dt-actions">
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                business: {
                  stale: { enabled: staleEnabled, days_before_stale: Math.max(7, Number(staleDays) || 60), days_before_close: Math.max(1, Number(staleCloseDays) || 14) },
                },
              })}>{t('policyCenterSaveModule')}</button>}
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('stale'), true) }}>
              {t('policyRefBackToSetting')} →
            </button>
          </div>
        </div>
        <PolicyComparisonTable rows={stage5Rows} />
      </div>}
    </section>}

    {/* ===================================================================== */}
    {/* SECTION 1 · RULE CONFIG: DUAL YAML WORKBENCH                          */}
    {/* ===================================================================== */}
    {effective && primarySection === 'rules' && ruleSubTab === 'yaml' && <>
      <section className="dt-form dt-block">
        <h3 className="dt-block-title">{t('policyCenterCommunityYaml')}</h3>
        <p className="dt-hint">包含社区硬底线（<code>locked_floors</code>）与无规则文件兜底默认规则（<code>defaults</code>），保存后自动广播至全部 {Math.max(1, totalRepos)} 个仓库。</p>
        <textarea rows={14} className="dt-pre" style={{ width: '100%', boxSizing: 'border-box' }} value={communityYaml}
          onChange={e => setCommunityYaml(e.target.value)} />
        <div className="dt-actions">
          <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={orgDisabled}
            onClick={() => void saveCommunityYaml(communityYaml)}>
            {t('policyCenterSaveCommunity')}
          </button>
        </div>
      </section>

      <section className="dt-form dt-block">
        <div className="dt-head">
          <h3 className="dt-block-title">{t('policyCenterYamlWorkbench')} — {effective.repoKey}</h3>
          <span className="dt-hint">快照 <code>{effective.snapshot.snapshotId}</code></span>
        </div>
        <p className="dt-hint">{t('policyCenterYamlHint')}</p>
        <textarea rows={18} className="dt-pre" style={{ width: '100%', boxSizing: 'border-box' }} value={candidateYaml}
          onChange={e => setCandidateYaml(e.target.value)} />
        <div className="dt-actions">
          <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy} onClick={validateYaml}>
            {t('policyCenterValidateYaml')}
          </button>
          {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled} onClick={applyYaml}>
            {t('policyCenterApplyYaml')}
          </button>}
          {effective.repoPolicy?.rawYaml && <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => setCandidateYaml(effective.repoPolicy.rawYaml!)}>
            {t('policyCenterLoadRawRepoYaml')}
          </button>}
          <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => setCandidateYaml(effective.effectiveYaml)}>
            {t('policyCenterExportYaml')}
          </button>
        </div>
        {validation && <div className="dt-section">
          <span className="dt-tag" data-tone={validation.valid ? 'success' : 'danger'}>{validation.valid ? '校验通过 (VALID)' : '校验未通过 (INVALID)'}</span>
          {validation.errors.length > 0 && <ul className="dt-list">{validation.errors.map((e, i) => <li key={i} className="dt-error">{e}</li>)}</ul>}
          {validation.warnings.length > 0 && <ul className="dt-list">{validation.warnings.map((w, i) => <li key={i} className="dt-hint">[{w.code}] {w.message}</li>)}</ul>}
        </div>}
      </section>
    </>}

    {/* ===================================================================== */}
    {/* SECTION 2 · DECISION BOARD (Telemetry / SOP / Simulator / Runtime)    */}
    {/* ===================================================================== */}
    {effective && primarySection === 'decisions' && <>
      {/* Repo Selector & Decision Board Sub-Nav */}
      <section className="dt-form dt-block">
        <div className="dt-head">
          <div className="dt-actions">
            <strong>{t('policyCenterInspectRepoLabel')}：</strong>
            <select aria-label={t('policyCenterInspectRepoLabel')} value={inspectedProject} onChange={e => inspectRepo(e.target.value)}>
              {overviewProjects.map(p => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.githubRepo ?? p.gitcodeRepo ?? p.id}) · {p.policy?.repoPolicyFound ? '已接入 YAML' : '走社区兜底'}
                </option>
              ))}
            </select>
            <span className="dt-tag" data-tone={effective.repoPolicy?.found ? 'success' : 'warning'}>
              {effective.repoPolicy?.found ? t('policyRefRepoYamlLoaded') : t('policyCenterUsingFallback')}
            </span>
            <span className="dt-tag" data-tone="outline">{t('policyCenterRevision')} #{effective.revision}</span>
          </div>
          <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canEditRepo} onClick={refreshBaseline}>
            {t('policyCenterRefresh')}
          </button>
        </div>

        <div className="dt-actions">
          <button type="button" className={`dt-pill${decisionSubTab === 'status' ? ' dt-pill-active' : ''}`} onClick={() => setDecisionSubTab('status')}>
            {t('policyCenterDecisionTabStatus')}
          </button>
          <button type="button" className={`dt-pill${decisionSubTab === 'sop' ? ' dt-pill-active' : ''}`} onClick={() => setDecisionSubTab('sop')}>
            {t('policyCenterDecisionTabSop')}
          </button>
          <button type="button" className={`dt-pill${decisionSubTab === 'sim' ? ' dt-pill-active' : ''}`} onClick={() => setDecisionSubTab('sim')}>
            {t('policyCenterDecisionTabSim')}
          </button>
          <button type="button" className={`dt-pill${decisionSubTab === 'runtime' ? ' dt-pill-active' : ''}`} onClick={() => setDecisionSubTab('runtime')}>
            {t('policyCenterTabRuntime')}
          </button>
        </div>
      </section>

      {/* Sub-view 1: Live Decision Telemetry, 5-Gate Visual Pipeline & Quick Decision Check */}
      {decisionSubTab === 'status' && <>
        <section className="dt-form dt-block">
          <div className="dt-pipeline-card">
            <div className="dt-head">
              <span className="dt-pipeline-heading">{t('policyCenterDecisionGatesTitle')}</span>
              <span className="dt-hint">事件与 AI 动作依次经过 5 道门禁判定，点击门禁可直达对应规则</span>
            </div>
            <div className="dt-pipeline-strip">
              {[
                { key: 'G1_INGRESS', label: GATE_LABELS.G1_INGRESS, enabled: Boolean(effective.service.ingress?.guard?.enabled), count: decisionStats.byBlockingGate.G1_INGRESS ?? 0, onClick: () => { setPrimarySection('rules'); setRuleSubTab('service'); setServiceGroup('guard') } },
                { key: 'G_RBAC', label: GATE_LABELS.G_RBAC, enabled: true, count: decisionStats.byBlockingGate.G_RBAC ?? 0, onClick: () => { setPrimarySection('rules'); setRuleSubTab('service'); setServiceGroup('rbac') } },
                { key: 'G2_PROCEDURE', label: GATE_LABELS.G2_PROCEDURE, enabled: (effective.procedures ?? []).some(p => p.enabled), count: effective.activeCircuits.length, onClick: () => setDecisionSubTab('sop') },
                { key: 'G0_TOOL_GUARD', label: GATE_LABELS.G0_TOOL_GUARD, enabled: true, count: decisionStats.byBlockingGate.G0_TOOL_GUARD ?? 0, onClick: () => { setPrimarySection('rules'); setRuleSubTab('service'); setServiceGroup('sandbox') } },
                { key: 'G3_EGRESS', label: GATE_LABELS.G3_EGRESS, enabled: effective.gate3Enforced, count: decisionStats.byBlockingGate.G3_EGRESS ?? 0, onClick: () => { setPrimarySection('rules'); setRuleSubTab('service'); setServiceGroup('egress') } },
              ].map((gate, idx, arr) => (
                <span key={gate.key} className="dt-pipeline-item">
                  <button type="button" className="dt-pipeline-node" data-enabled={gate.enabled ? 'true' : undefined} onClick={gate.onClick}>
                    <span>{gate.label}</span>
                    {gate.count > 0 && <span className="dt-tag" data-tone="warning">{gate.count}</span>}
                  </button>
                  {idx < arr.length - 1 && <span className="dt-pipeline-arrow" aria-hidden="true">→</span>}
                </span>
              ))}
            </div>
          </div>

          <div className="dt-kpi-grid dt-kpi-grid-4">
            <div className="dt-kpi-card">
              <div className="dt-kpi-label">累计决策</div>
              <div className="dt-kpi-value">{decisionStats.total} 次</div>
              <div className="dt-hint">运行时 {decisionStats.runtimeTotal} · 模拟 {decisionStats.simulationTotal}</div>
            </div>
            <div className="dt-kpi-card">
              <div className="dt-kpi-label">自动放行</div>
              <div className="dt-kpi-value">{decisionStats.byVerdict.allow_auto} 次</div>
              <div className="dt-hint">通过全部 5 道门禁</div>
            </div>
            <div className="dt-kpi-card">
              <div className="dt-kpi-label">草稿 / 影子降级</div>
              <div className="dt-kpi-value">{decisionStats.byVerdict.hold_draft + decisionStats.byVerdict.record_shadow} 次</div>
              <div className="dt-hint">待审草稿 {effective.pendingDraftCount} 条</div>
            </div>
            <div className="dt-kpi-card">
              <div className="dt-kpi-label">拦截与隔离</div>
              <div className="dt-kpi-value">{decisionStats.byVerdict.deny + decisionStats.byVerdict.quarantine} 次</div>
              <div className="dt-hint">隔离 {decisionStats.byVerdict.quarantine} · 拒绝 {decisionStats.byVerdict.deny}</div>
            </div>
          </div>

          <table className="dt-policy-matrix">
            <thead>
              <tr>
                <th>决策门禁</th>
                <th>运行状态</th>
                <th>当前约束摘要</th>
                <th>累计拦截</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>{GATE_LABELS.G1_INGRESS}</strong></td>
                <td><span className="dt-tag" data-tone={effective.service.ingress?.guard?.enabled ? 'success' : 'neutral'}>{effective.service.ingress?.guard?.enabled ? '运行中' : '已关闭'}</span></td>
                <td><span className="dt-hint">限流 {effective.service.ingress?.guard?.burstLimitPer10m ?? 10}/10m · 信任名册 {effective.service.ingress?.guard?.trustRoster ?? 'either'}</span></td>
                <td><strong>{decisionStats.byBlockingGate.G1_INGRESS ?? 0} 次</strong></td>
              </tr>
              <tr>
                <td><strong>{GATE_LABELS.G_RBAC}</strong></td>
                <td><span className="dt-tag" data-tone="success">运行中</span></td>
                <td><span className="dt-hint">管理员 {effective.service.rbac?.admins?.length ?? 0} 人 · 维护者 {effective.service.rbac?.maintainers?.length ?? 0} 人</span></td>
                <td><strong>{decisionStats.byBlockingGate.G_RBAC ?? 0} 次</strong></td>
              </tr>
              <tr>
                <td><strong>{GATE_LABELS.G2_PROCEDURE}</strong></td>
                <td><span className="dt-tag" data-tone={effective.activeCircuits.length > 0 ? 'warning' : 'success'}>{effective.activeCircuits.length > 0 ? `已熔断 ${effective.activeCircuits.length} 项` : '正常编排'}</span></td>
                <td><span className="dt-hint">{(effective.procedures ?? []).filter(p => p.enabled).length} / {(effective.procedures ?? []).length} 条治理规程已启用</span></td>
                <td><strong>{decisionStats.byBlockingGate.G2_PROCEDURE ?? 0} 次</strong></td>
              </tr>
              <tr>
                <td><strong>{GATE_LABELS.G0_TOOL_GUARD}</strong></td>
                <td><span className="dt-tag" data-tone="danger">硬锁定</span></td>
                <td><span className="dt-hint">拦截强推主分支、--admin 绕过、敏感路径越权与接管期写入</span></td>
                <td><strong>{decisionStats.byBlockingGate.G0_TOOL_GUARD ?? 0} 次</strong></td>
              </tr>
              <tr>
                <td><strong>{GATE_LABELS.G3_EGRESS}</strong></td>
                <td><span className="dt-tag" data-tone={effective.gate3Enforced ? 'info' : 'warning'}>{effective.gate3Enforced ? '严格拦截' : '仅观察'}</span></td>
                <td><span className="dt-hint">按 9 场景自动化等级决定自动外发、转草稿待审或影子记账</span></td>
                <td><strong>{decisionStats.byBlockingGate.G3_EGRESS ?? 0} 次</strong></td>
              </tr>
            </tbody>
          </table>
        </section>

        {/* Inline 1-Line Quick Decision Check */}
        <section className="dt-form dt-block">
          <div className="dt-head">
            <h3 className="dt-block-title">{t('policyCenterDecisionQuickSim')}</h3>
            <button type="button" className="dt-btn dt-btn-sm dt-btn-ghost" onClick={() => setDecisionSubTab('sim')}>
              高级模拟与权限速查 →
            </button>
          </div>
          <div className="dt-actions">
            <select value={decTrigger} onChange={e => setDecTrigger(e.target.value as ProcedureTrigger)}>
              {TRIGGER_LABELS.map(tr => <option key={tr.id} value={tr.id}>{tr.label}</option>)}
            </select>
            <input type="text" placeholder="触发人账号" value={decActor} onChange={e => setDecActor(e.target.value)} style={{ width: '130px' }} />
            <input type="text" placeholder="模拟命令 (可选，如 git push -f)" value={decToolCmd} onChange={e => setDecToolCmd(e.target.value)} style={{ width: '210px' }} />
            <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy} onClick={runDecisionSim}>
              {t('policyCenterRunDecision')}
            </button>
          </div>
          {decResult && <div className="dt-section">
            <div className="dt-head-title">
              <span className="dt-tag" data-tone={VERDICT_META[decResult.verdict]?.tone ?? (decResult.allowed ? 'success' : 'danger')}>
                {VERDICT_META[decResult.verdict]?.label ?? decResult.verdict}
              </span>
              <span>{decResult.summary}</span>
              <span className="dt-hint"><code>{decResult.reasonCode}</code></span>
            </div>
            <div className="dt-pipeline-strip">
              {decResult.gateChain.map((g, idx) => (
                <span key={idx} className="dt-pipeline-item">
                  <span className="dt-tag" data-tone={g.passed ? 'success' : 'danger'}>
                    {GATE_LABELS[g.gate] ?? g.gate} · {g.passed ? '通过' : '拦截'}
                  </span>
                  {idx < decResult.gateChain.length - 1 && <span className="dt-pipeline-arrow" aria-hidden="true">→</span>}
                </span>
              ))}
            </div>
          </div>}
        </section>

        <section className="dt-form dt-block">
          <div className="dt-head">
            <h3 className="dt-block-title">{t('policyCenterDecisionLogTitle')}（{filteredDecisions.length}）</h3>
            <div className="dt-actions">
              <button type="button" className={`dt-pill${decisionFilter === 'all' ? ' dt-pill-active' : ''}`} onClick={() => setDecisionFilter('all')}>全部</button>
              <button type="button" className={`dt-pill${decisionFilter === 'runtime' ? ' dt-pill-active' : ''}`} onClick={() => setDecisionFilter('runtime')}>仅运行时</button>
              <button type="button" className={`dt-pill${decisionFilter === 'blocked' ? ' dt-pill-active' : ''}`} onClick={() => setDecisionFilter('blocked')}>仅拦截</button>
              <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy} onClick={() => void reload(inspectedProject)}>
                刷新
              </button>
            </div>
          </div>

          {filteredDecisions.length === 0
            ? <p className="dt-hint">{t('policyCenterDecisionEmpty')}</p>
            : <div className="dt-policy-repo-scroll">
                <table className="dt-policy-matrix">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>来源</th>
                      <th>触发与账号</th>
                      <th>判定结果</th>
                      <th>依据与门禁链</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredDecisions.map(rec => {
                      const src = DECISION_SOURCE_META[rec.source] ?? { label: rec.source, tone: 'neutral' as const }
                      const v = VERDICT_META[rec.verdict] ?? { label: rec.verdict, tone: rec.allowed ? 'success' as const : 'danger' as const }
                      return <tr key={rec.id}>
                        <td><span className="dt-hint">{rec.recordedAt.slice(11, 19)}</span></td>
                        <td><span className="dt-tag" data-tone={src.tone}>{src.label}</span></td>
                        <td>
                          <strong>{TRIGGER_SHORT[rec.trigger] ?? rec.trigger}</strong>
                          <div className="dt-hint">@{rec.actorLogin}{rec.effectiveRole ? ` (${ROLE_LABELS[rec.effectiveRole] ?? rec.effectiveRole})` : ''}</div>
                        </td>
                        <td><span className="dt-tag" data-tone={v.tone}>{v.label}</span></td>
                        <td>
                          <div>{rec.summary}</div>
                          {rec.gateChain.length > 0 && <details>
                            <summary className="dt-hint"><code>{rec.reasonCode}</code> · 查看门禁链（{rec.gateChain.length} 步）</summary>
                            {rec.gateChain.map((g, idx) => (
                              <div key={idx} className="dt-hint">
                                {GATE_LABELS[g.gate] ?? g.gate}：{g.passed ? '通过' : '拦截'} — {g.summary}
                              </div>
                            ))}
                          </details>}
                        </td>
                      </tr>
                    })}
                  </tbody>
                </table>
              </div>}
        </section>
      </>}

      {/* Sub-view 2: Compiled Governance Procedures (SOP) */}
      {decisionSubTab === 'sop' && <section className="dt-form dt-block">
        <h3 className="dt-block-title">{t('policyCenterProceduresTitle')}</h3>
        <p className="dt-hint">以下标准规程由「{effective.repoKey}」当前生效的平台红线、社区底线/兜底与仓库策略实时编排生成。</p>
        <div className="dt-section">
          {(effective.procedures ?? []).map(proc => (
            <div key={proc.id} className="dt-event">
              <div className="dt-head">
                <div className="dt-head-title">
                  <span className="dt-tag" data-tone={proc.domain === 'service' ? 'info' : 'neutral'}>
                    {proc.domain === 'service' ? '服务规程' : '业务规程'}
                  </span>
                  <strong>{proc.name}</strong>
                  <span className="dt-tag" data-tone="outline">{TRIGGER_SHORT[proc.trigger] ?? proc.trigger}</span>
                </div>
                <span className="dt-tag" data-tone={proc.enabled ? 'success' : 'neutral'}>
                  {proc.enabled ? '已启用' : '已暂停/关闭'}
                </span>
              </div>
              <p className="dt-hint">{proc.summary}</p>
              <div className="dt-section">
                {proc.steps.map(step => {
                  const st = STEP_STATUS_META[step.status] ?? { label: step.status, tone: 'neutral' as const }
                  return <div key={step.id} className="dt-policy-sop-step">
                    <span className="dt-tag" data-tone="outline">第 {step.order} 步</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <strong>{step.name}</strong>
                      <div className="dt-hint">{step.description}</div>
                    </div>
                    <span className="dt-tag" data-tone={st.tone}>{st.label}</span>
                  </div>
                })}
              </div>
            </div>
          ))}
        </div>
      </section>}

      {/* Sub-view 3: Interactive 5-Gate Simulator & RBAC Quick-Check */}
      {decisionSubTab === 'sim' && <>
        <section className="dt-form dt-block">
          <h3 className="dt-block-title">{t('policyCenterDecisionSimTitle')}</h3>
          <p className="dt-hint">针对「{effective.repoKey}」输入模拟事件，即时演练 5 道门禁如何判定放行、转草稿或拦截，结果同步写入决策流水。</p>
          <div className="dt-actions">
            <select value={decTrigger} onChange={e => setDecTrigger(e.target.value as ProcedureTrigger)}>
              {TRIGGER_LABELS.map(tr => <option key={tr.id} value={tr.id}>{tr.label}</option>)}
            </select>
            <input type="text" placeholder="触发人账号" value={decActor} onChange={e => setDecActor(e.target.value)} style={{ width: '130px' }} />
            <select value={decAction} onChange={e => setDecAction(e.target.value as '' | PolicyAction)}>
              <option value="">不限定具体动作</option>
              {SIM_ACTIONS.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
            </select>
            <input type="text" placeholder="PR 作者 (可选)" value={decAuthor} onChange={e => setDecAuthor(e.target.value)} style={{ width: '120px' }} />
            <label>10分钟内提交数: <input type="number" min={0} max={500} value={decBurst} onChange={e => setDecBurst(e.target.value)} style={{ width: '64px' }} /></label>
            <input type="text" placeholder="模拟命令 (如 git push -f)" value={decToolCmd} onChange={e => setDecToolCmd(e.target.value)} style={{ width: '190px' }} />
            <label><input type="checkbox" checked={decTakenOver} onChange={e => setDecTakenOver(e.target.checked)} /> 人工接管中</label>
            <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy} onClick={runDecisionSim}>
              {t('policyCenterRunDecision')}
            </button>
          </div>
          {decResult && <div className="dt-section">
            <div className="dt-head-title">
              <span className="dt-tag" data-tone={VERDICT_META[decResult.verdict]?.tone ?? (decResult.allowed ? 'success' : 'danger')}>
                {VERDICT_META[decResult.verdict]?.label ?? decResult.verdict}
              </span>
              <span>{decResult.summary}</span>
              <span className="dt-hint"><code>{decResult.reasonCode}</code></span>
            </div>
            <div className="dt-section">
              {decResult.gateChain.map((g, idx) => (
                <div key={idx} className="dt-policy-sop-step">
                  <span className="dt-tag" data-tone={g.passed ? 'success' : 'danger'}>{GATE_LABELS[g.gate] ?? g.gate}</span>
                  <span>{g.summary}</span>
                  <span className="dt-hint"><code>{g.reasonCode}</code></span>
                </div>
              ))}
            </div>
          </div>}
        </section>

        <section className="dt-form dt-block">
          <h3 className="dt-block-title">{t('policyCenterRbacSim')}</h3>
          <div className="dt-actions">
            <input type="text" placeholder="账号 login" value={simLogin} onChange={e => setSimLogin(e.target.value)} />
            <select value={simAction} onChange={e => setSimAction(e.target.value as PolicyAction)}>
              {SIM_ACTIONS.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
            </select>
            <input type="text" placeholder="PR/Issue 作者 (可选)" value={simAuthor} onChange={e => setSimAuthor(e.target.value)} />
            <input type="text" placeholder="变更路径,逗号分隔 (可选)" value={simPaths} onChange={e => setSimPaths(e.target.value)} />
            <label><input type="checkbox" checked={simQuarantined} onChange={e => setSimQuarantined(e.target.checked)} /> 已风控隔离</label>
            <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy || !simLogin.trim()} onClick={simulateRbac}>
              {t('policyCenterSimulate')}
            </button>
          </div>
          {simResult && <dl className="dt-kv">
            <dt>判定结果</dt><dd><span className="dt-tag" data-tone={simResult.allowed ? 'success' : 'danger'}>{simResult.allowed ? '允许执行' : '拒绝执行'}</span></dd>
            <dt>识别角色</dt><dd><strong>{ROLE_LABELS[simResult.role] ?? simResult.role}</strong> <code>({simResult.role})</code></dd>
            <dt>判定依据</dt><dd><code>{simResult.reasonCode}</code></dd>
            <dt>所需最低角色</dt><dd>{simResult.requiredRoles.map(r => ROLE_LABELS[r] ?? r).join(' / ')}</dd>
            <dt>名册命中来源</dt><dd><code>{simResult.actorResolution.matchedSources.join(', ') || '默认开发者'}</code></dd>
          </dl>}
        </section>
      </>}

      {/* Sub-view 4: Emergency Circuits, Draft Approval Queue & Audit Ledger */}
      {decisionSubTab === 'runtime' && <section className="dt-form dt-block">
        <h3 className="dt-block-title">{t('policyCenterCircuitsAndDrafts')} — {effective.repoKey}</h3>
        <p className="dt-hint">当某个 AI 自动化场景在当前仓库出现误判或异常时，可立即单向降级熔断（仅人工核查后可恢复），并集中审批待发草稿。</p>
        <div className="dt-actions">
          <select value={tripTarget} onChange={e => setTripTarget(e.target.value)}>
            {SCENARIO_META.map(sc => <option key={sc.id} value={`scenario:${sc.id}`}>{sc.title}</option>)}
          </select>
          <select value={tripMode} onChange={e => setTripMode(e.target.value as 'draft' | 'shadow' | 'off')}>
            <option value="draft">降级为草稿（需审批后发送）</option>
            <option value="shadow">降级为影子（仅记录不外发）</option>
            <option value="off">完全暂停关闭</option>
          </select>
          <input type="text" placeholder="填写熔断原因（必填）" value={tripReason} onChange={e => setTripReason(e.target.value)} />
          <input type="text" placeholder="操作人账号（用于恢复/审批）" value={operatorLogin} onChange={e => setOperatorLogin(e.target.value)} />
          <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canTripCircuit || !tripReason.trim()} onClick={tripCircuit}>
            {t('policyCenterTripCircuit')}
          </button>
        </div>
        {effective.activeCircuits.length > 0 && <div className="dt-section">
          <h4 className="dt-section-title">当前已触发熔断（{effective.activeCircuits.length} 项）</h4>
          <ul className="dt-list">
            {effective.activeCircuits.map(c => {
              const scTitle = SCENARIO_META.find(s => `scenario:${s.id}` === c.targetKey)?.title ?? c.targetKey
              return <li key={c.targetKey} className="dt-row">
                <strong>{scTitle}</strong> → <span className="dt-tag" data-tone="danger">{EGRESS_LABELS[c.cappedMode]}</span>（原因：{c.reason}）
                <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canResetCircuit} onClick={() => void resetCircuit(c.targetKey)}>人工恢复</button>
              </li>
            })}
          </ul>
        </div>}
        {pendingDrafts.length > 0 && <div className="dt-section">
          <h4 className="dt-section-title">待审批外发草稿（{pendingDrafts.length} 条）</h4>
          <ul className="dt-list">
            {pendingDrafts.map(d => <li key={d.draftId} className="dt-row">
              <code>{d.draftId}</code> [{d.kind}] {SCENARIO_META.find(s => s.id === d.scenarioId)?.title ?? d.scenarioId ?? ''}
              <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy || !canResolveDraft} onClick={() => void resolveDraft(d.draftId, 'approved')}>批准发送</button>
              <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canResolveDraft} onClick={() => void resolveDraft(d.draftId, 'rejected')}>驳回</button>
            </li>)}
          </ul>
        </div>}
        {audit && <dl className="dt-kv">
          <dt>策略快照记录</dt><dd>{audit.snapshots.length} 条</dd>
          <dt>影子演练记录</dt><dd>{audit.shadows.length} 条</dd>
          <dt>安全拦截记录</dt><dd>{audit.intercepts.length} 条</dd>
          <dt>决策审计追踪</dt><dd>{audit.traces.length} 条</dd>
        </dl>}
      </section>}
    </>}
  </div>
}
