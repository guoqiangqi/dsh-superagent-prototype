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
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { formatProjectDisplayName, formatProjectOptionLabel, formatProjectRepos, formatRepoWithPlatform, getActiveProject, setActiveProject } from './api.ts'
import {
  computeLineDiff,
  extractDraftPreview,
  splitCsv,
  type EgressMode,
} from './policy-center-utils.ts'
import { usePanel } from './provider.tsx'
import { policyCenterRoute, settingsRoute, type SettingsGroup } from './route.ts'
import { useOptionalSettings } from './settings-kit.tsx'

type EffectiveData = ApiResponse<'GET policy/effective'>
const yamlNames = { service: '服务', business: '业务', combined: '社区', repo: '仓库' }
const sourceTitles = {
  service: '社区服务层 · L-Org / infra (service)',
  business: '社区业务层 · L-Org / community (business)',
  repo: '代码仓库级 · L-Repo',
}
type YamlTarget = keyof typeof yamlNames
type AuditData = ApiResponse<'GET policy/audit'>
type CriterionQueue = ApiResponse<'GET policy/criteria'>
type ValidateData = ApiResponse<'POST policy/validate'>
type RbacSimData = ApiResponse<'POST policy/simulate-rbac'>
type ProjectRow = ApiResponse<'GET community/projects'>['items'][number]
type ScenarioKey =
  | 'issue_missing_info' | 'issue_root_cause_dedup' | 'issue_auto_response'
  | 'pr_competing_selection' | 'pr_ci_diagnosis' | 'pr_incremental_review'
  | 'reviewer_recommendation' | 'intake_coarse_screening' | 'stale_lifecycle'
type CircuitKey = `scenario:${ScenarioKey}` | `plugin:${string}`

const OPERATOR_STORAGE_KEY = 'dsh_policy_operator_login'
const BIZ_NODE_SCENARIO: Partial<Record<BusinessGroupId, ScenarioKey>> = {
  guard: 'intake_coarse_screening',
  dedup: 'issue_root_cause_dedup',
  check: 'issue_missing_info',
  verify: 'issue_auto_response',
  triage: 'issue_auto_response',
  workflow: 'reviewer_recommendation',
  review: 'pr_incremental_review',
  ci: 'pr_ci_diagnosis',
  stale: 'stale_lifecycle',
}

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

const TRIGGER_SHORT: Record<string, string> = {
  'issue.opened': '触发：新 Issue 提交',
  'pr.opened': '触发：新 PR 提交',
  'pr.review': '触发：PR 评审',
  'ci.failed': '触发：CI 失败',
  'command.mention': '触发：@指令',
  'schedule.stale': '触发：定时巡检',
}

const ROLE_LABELS: Record<string, string> = {
  owner: '系统管理者（本机）',
  admin: 'Admin · 系统管理员',
  maintainer: 'Maintainer · SIG 维护者',
  committer: 'Committer · 仓库审批者',
  contributor: 'Contributor · 社区贡献者',
  developer: 'Contributor · 社区贡献者',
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
    void call('GET policy/effective', { project: activeProject })
      .then(data => { if (active) setEffective(data) })
      .catch(() => { /* Keep existing settings page usable even if Policy Engine route is unavailable */ })
    return () => { active = false }
  }, [call, sectionId, activeProject])

  if (!meta) return null

  const syncFromPolicyCenter = async () => {
    setSyncing(true)
    try {
      const res = await call('POST policy/sync-settings', { project: activeProject })
      if (res.effective) setEffective(res.effective)
      await settingsCtx?.reload()
      notify(t('policyRefSynced'))
    } catch {
      const latest = await call('GET policy/effective', { project: activeProject }).catch(() => undefined)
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
        {effective?.repoKey && <span className="dt-tag" data-tone="info">
          {t('policyCenterScopeRepo', { project: effective.repoKey })}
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
type RuleSubTab = 'service' | 'business' | 'sop' | 'yaml'
type DecisionSubTab = 'status' | 'sim' | 'runtime'
type ServiceGroupId = 'rbac' | 'guard' | 'egress' | 'sandbox'
type BusinessGroupId = 'guard' | 'dedup' | 'check' | 'verify' | 'triage' | 'workflow' | 'review' | 'ci' | 'stale'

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
  readonly clampedHint?: string
  readonly egressBadge?: { readonly label: string; readonly tone: 'success' | 'warning' | 'info' | 'danger' | 'neutral' }
}

function PolicyComparisonTable({ rows }: { rows: readonly MatrixRow[] }) {
  const { t } = usePanel()
  return <div className="dt-policy-matrix-wrap">
    <table className="dt-policy-matrix">
      <thead>
        <tr>
          <th style={{ width: '24%' }}>{t('policyCenterColRule')}</th>
          <th style={{ width: '14%' }}>{t('policyCenterColSys')}</th>
          <th style={{ width: '25%' }}>{t('policyCenterColOrg')}</th>
          <th style={{ width: '18%' }}>{t('policyCenterColRepo')}</th>
          <th style={{ width: '19%' }}>{t('policyCenterColEffective')}</th>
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
                <div className="dt-policy-cell-meta">
                  {badge && <span className="dt-tag" data-tone={row.clamped ? 'warning' : badge.tone}>
                    {row.clamped ? `${badge.label} · 钳制` : badge.label}
                  </span>}
                  {row.egressBadge && <span className="dt-tag" data-tone={row.egressBadge.tone}>
                    {row.egressBadge.label}
                  </span>}
                </div>
                {row.clampedHint && <span className="dt-policy-rule-desc">{row.clampedHint}</span>}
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
  if (tabParam === 'sop') return { primary: 'rules', ruleSub: 'sop', decisionSub: 'status' }
  if (tabParam === 'yaml') return { primary: 'rules', ruleSub: 'yaml', decisionSub: 'status' }
  if (tabParam === 'decisions') return { primary: 'decisions', ruleSub: 'service', decisionSub: 'status' }
  if (tabParam === 'runtime') return { primary: 'decisions', ruleSub: 'service', decisionSub: 'runtime' }
  if (tabParam === 'rbac') return { primary: 'rules', ruleSub: 'service', decisionSub: 'status', serviceGroup: 'rbac', section: 'rbac' }
  if (tabParam === 'guard') return { primary: 'rules', ruleSub: 'service', decisionSub: 'status', serviceGroup: 'guard', section: 'guard' }
  if (tabParam === 'egress') return { primary: 'rules', ruleSub: 'service', decisionSub: 'status', serviceGroup: 'egress', section: 'egress' }
  if (tabParam === 'sandbox') return { primary: 'rules', ruleSub: 'service', decisionSub: 'status', serviceGroup: 'sandbox', section: 'sandbox' }
  if (tabParam === 'dedup') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status', businessGroup: 'dedup', section: 'dedup' }
  if (tabParam === 'check') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status', businessGroup: 'check', section: 'check' }
  if (tabParam === 'verify') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status', businessGroup: 'verify', section: 'verify' }
  if (tabParam === 'triage') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status', businessGroup: 'triage', section: 'triage' }
  if (tabParam === 'workflow') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status', businessGroup: 'workflow', section: 'workflow' }
  if (tabParam === 'review') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status', businessGroup: 'review', section: 'review' }
  if (tabParam === 'ci') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status', businessGroup: 'ci', section: 'ci' }
  if (tabParam === 'stale') return { primary: 'rules', ruleSub: 'business', decisionSub: 'status', businessGroup: 'stale', section: 'stale' }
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
  const [auditLimit, setAuditLimit] = useState<30 | 100>(30)
  const [inspectedProject, setInspectedProject] = useState<string>(() => getActiveProject())
  const [inspectedRepoKey, setInspectedRepoKey] = useState<string | undefined>(undefined)

  const [effective, setEffective] = useState<EffectiveData>()
  const [audit, setAudit] = useState<AuditData>()
  const [criteria, setCriteria] = useState<CriterionQueue>()
  const requestId = useRef(0)
  const [projects, setProjects] = useState<ProjectRow[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [locations, setLocations] = useState<EffectiveData['communitySources']>()
  const [repoPath, setRepoPath] = useState('')
  const [level, setLevel] = useState<YamlTarget>('repo')
  const [drafts, setDrafts] = useState({ service: '', business: '', combined: '', repo: '' })
  const [validation, setValidation] = useState<ValidateData>()
  const [showYamlDiff, setShowYamlDiff] = useState(false)

  // Circuits, Drafts & RBAC Simulator
  const [tripTarget, setTripTarget] = useState('scenario:issue_auto_response')
  const [tripMode, setTripMode] = useState<'draft' | 'shadow' | 'off'>('shadow')
  const [tripReason, setTripReason] = useState('')
  const [resetReason, setResetReason] = useState('')
  const [forceResetCooldown, setForceResetCooldown] = useState(false)
  const [operatorLogin, setOperatorLogin] = useState(() => {
    try { return localStorage.getItem(OPERATOR_STORAGE_KEY) ?? '' } catch { return '' }
  })
  const [simLogin, setSimLogin] = useState('')
  const [simAction, setSimAction] = useState<'pull.merge' | 'pull.assign' | 'pull.code' | 'issue.design' | 'issue.code' | 'issue.explain' | 'governance.draft_approve' | 'governance.guard_override'>('pull.merge')
  const [simAuthor, setSimAuthor] = useState('')
  const [simPaths, setSimPaths] = useState('')
  const [simQuarantined, setSimQuarantined] = useState(false)
  const [simResult, setSimResult] = useState<RbacSimData>()

  const boundOperator = criteria?.reviewerLogin ?? (effective?.access && !effective.access.owner ? effective.access.principal : undefined)
  const panelOperator = boundOperator || operatorLogin.trim() || 'panel-admin'

  const updateOperatorLogin = (val: string) => {
    setOperatorLogin(val)
    try { localStorage.setItem(OPERATOR_STORAGE_KEY, val) } catch { /* ignore */ }
  }

  useEffect(() => {
    const next = parseInitialFocus(targetTab)
    setPrimarySection(next.primary)
    setRuleSubTab(next.ruleSub)
    setDecisionSubTab(next.decisionSub)
    setServiceGroup(next.serviceGroup)
    setBusinessGroup(next.businessGroup)
  }, [targetTab])

  const reload = useCallback(async (targetProject?: string, limitOverride?: 30 | 100, targetRepoKey?: string) => {
    const proj = targetProject ?? inspectedProject
    const lim = limitOverride ?? auditLimit
    const repoArg = targetRepoKey !== undefined ? targetRepoKey : inspectedRepoKey
    const request = ++requestId.current
    setError('')
    try {
      const [eff, aud, list, pending] = await Promise.all([
        call('GET policy/effective', { project: proj, ...(repoArg ? { query: { repo: repoArg } } : {}) }),
        call('GET policy/audit', { query: { limit: lim }, project: proj }),
        call('GET community/projects').catch(() => ({ items: [] as ProjectRow[] })),
        call('GET policy/criteria', { query: { status: 'pending', limit: 500, repoKey: repoArg }, project: proj }),
      ])
      if (request !== requestId.current) return
      setEffective(eff)
      setAudit(aud)
      setCriteria(pending)
      setProjects(list.items)
      setLocations(eff.communitySources)
      setRepoPath(eff.repoPolicy.path)
      setValidation(undefined)
      setShowYamlDiff(false)
      setDrafts({ combined: eff.communityYaml, service: eff.communityServiceYaml, business: eff.communityBusinessYaml,
        repo: eff.repoPolicy.rawYaml || eff.effectiveYaml })
    } catch (err) {
      if (request !== requestId.current) return
      setCriteria(undefined)
      setAudit(undefined)
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [call, inspectedProject, inspectedRepoKey, auditLimit])

  useEffect(() => { void reload(inspectedProject, undefined, inspectedRepoKey) }, [reload, inspectedProject, inspectedRepoKey])

  /** Zero-reload switch of the currently inspected repository inside Policy Center (with unsaved-edit protection). */
  const inspectRepo = (projectId: string, repoKey?: string) => {
    if (projectId === inspectedProject && repoKey === inspectedRepoKey) return
    if (busy) return
    setEffective(undefined)
    ++requestId.current
    setCriteria(undefined)
    setAudit(undefined)
    setInspectedProject(projectId)
    setInspectedRepoKey(repoKey)
    setValidation(undefined)
    setSimResult(undefined)
  }

  const formatPolicyRepo = (repoKey?: string, explicitSource?: string): string => {
    const clean = (repoKey ?? '').trim()
    if (!clean) return ''
    if (explicitSource === 'github' || explicitSource === 'gitcode' || explicitSource === 'atomgit') {
      return formatRepoWithPlatform(clean, explicitSource)
    }
    const lower = clean.toLowerCase()
    const matched = projects.find(p =>
      p.githubRepo?.trim().toLowerCase() === lower || p.gitcodeRepo?.trim().toLowerCase() === lower,
    )
    if (matched) {
      const hasGh = matched.githubRepo?.trim().toLowerCase() === lower
      const hasGc = matched.gitcodeRepo?.trim().toLowerCase() === lower
      if (hasGh && !hasGc) return formatRepoWithPlatform(clean, 'github')
      if (hasGc && !hasGh) return formatRepoWithPlatform(clean, 'gitcode')
    }
    return clean
  }

  const changeMode = async (patch: { sourceMode?: 'sa-panel' | 'hybrid' | 'repo-strict'; gate3Enforced?: boolean }) => {
    if (patch.gate3Enforced === false && effective?.gate3Enforced) {
      if (!window.confirm('关闭常规外发拦截？社区硬上限、严格模式与熔断仍然生效。')) return
    }
    if (patch.sourceMode && patch.sourceMode !== effective?.sourceMode) {
      const modeDesc = patch.sourceMode === 'repo-strict'
        ? '仅仓库 YAML（面板只读）'
        : patch.sourceMode === 'hybrid'
          ? '仓库 YAML 优先（推荐）'
          : '面板兼容模式'
      if (!window.confirm(`确认将当前项目（全部绑定仓库）的策略来源切换为「${modeDesc}」？`)) return
    }
    setBusy(true); setError(''); setNotice('')
    try {
      const next = await call('PUT policy/source-mode', {
        project: inspectedProject,
        body: { ...patch, ...(effective ? { expectedRevision: effective.revision } : {}) },
      })
      setEffective(next)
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
      const res = await call('POST policy/refresh', {
        project: inspectedProject,
        body: { force: true, repoKey: inspectedRepoKey || effective?.repoKey },
      })
      if (res.usedFallback) throw new Error(res.error || '回退上次有效快照')
      setEffective(res.effective)
      setNotice(`${t('policyCenterRefreshed')} (${res.changedDomains.join(', ') || '无变更'})`)
      await reload(inspectedProject, undefined, inspectedRepoKey)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const refreshAllBaselines = async () => {
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('POST policy/refresh-all', { project: inspectedProject })
      const found = res.items.filter(item => item.found).length
      const issues = [res.communitySync?.error, ...res.items.map(item => item.error)].filter(Boolean)
      await reload(inspectedProject)
      setNotice(t('policyCenterRefreshAllDone', { count: res.items.length, found }))
      if (issues.length) setError('部分同步失败 · ' + issues.join(' · '))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const repoKey = inspectedRepoKey ?? effective?.repoKey
  const applyYaml = async (target: YamlTarget, yaml: string) => {
    setBusy(true); setError(''); setNotice('')
    try {
      const expectedRevision = effective?.revision
      if (target !== 'repo') {
        const res = await call('PUT policy/community', { project: inspectedProject,
          body: { yaml, expectedRevision, scope: target === 'combined' ? undefined : target } })
        if (!res.ok) throw new Error(res.error)
        setNotice(res.propagatedProjects?.length
          ? t('policyCenterCommunityPropagated', { count: res.propagatedProjects.length, projects: res.propagatedProjects.join(', ') })
          : t('policyCenterCommunitySaved'))
      } else {
        const res = await call('POST policy/import-repo-yaml', { project: inspectedProject, body: { repoKey, yaml, expectedRevision } })
        if (!res.ok) throw new Error(res.errors?.join(' · ') ?? res.errorCode)
        setNotice(t('policyCenterYamlApplied'))
      }
      await reload()
    } catch (err) { setError(String(err)) } finally { setBusy(false) }
  }

  const pull = async (target: keyof typeof sourceTitles) => {
    const location = target === 'repo' ? undefined : locations?.[target]
    setBusy(true); setError(''); setNotice('')
    try {
      const res = target !== 'repo' && location
        ? await call('POST policy/pull-community', { project: inspectedProject, body: {
            scope: target, repo: location.repo?.trim(), branch: location.branch?.trim() || undefined, path: location.path.trim(),
          } })
        : await call('PUT policy/repo-path', { project: inspectedProject, body: { repoKey, policyPath: repoPath.trim(), refresh: true } })
      if (!res.ok) {
        if (target !== 'repo') await reload()
        else if (res.effective) setEffective(res.effective)
        throw new Error(res.error)
      }
      await reload()
      setNotice(target === 'repo' && !res.effective?.repoPolicy.found ? '远端未找到仓库 YAML，沿用社区兜底' : '路径已保存，策略已同步')
    } catch (err) { setError(String(err)) } finally { setBusy(false) }
  }

  const updateText = (target: YamlTarget, text: string) => {
    setDrafts(previous => ({ ...previous, [target]: text }))
    setLevel(target)
    setValidation(undefined)
    setShowYamlDiff(false)
  }

  const picker = (target: YamlTarget, immediate: boolean) => {
    const org = target !== 'repo'
    const name = yamlNames[target]
    return <label className="dt-btn dt-btn-sm dt-btn-outline dt-policy-picker">
      {immediate ? '导入本地' : '载入'}{name} YAML
      <input type="file" accept=".yaml,.yml" disabled={busy || (immediate && !(org ? canEditOrg : canEditRepo))}
        onChange={async e => {
          const file = e.currentTarget.files?.[0]
          e.currentTarget.value = ''
          if (!file) return
          setBusy(true)
          try {
            if (!/\.ya?ml$/i.test(file.name) || file.size > 256 * 1024) throw new Error('请选择不超过 256 KiB 的 YAML 文件')
            const text = await file.text()
            if (immediate) await applyYaml(target, text)
            else updateText(target, text)
          } catch (err) { setError(String(err)) } finally { setBusy(false) }
        }} />
    </label>
  }

  const validateYaml = async (target: YamlTarget, action: 'validate' | 'diff' | 'export') => {
    setBusy(true); setError('')
    try {
      const org = target !== 'repo'
      const result = await call('POST policy/validate', { project: inspectedProject, body: {
        level: target === 'combined' ? 'community' : target === 'repo' ? 'repo' : `community-${target}`,
        repoKey, yaml: drafts[target],
      } })
      setLevel(target)
      setValidation(result)
      setShowYamlDiff(action === 'diff' && result.valid)
      const text = org ? result.standardYaml : result.previewYaml
      if (action === 'export' && text && result.valid) {
        const link = document.createElement('a')
        link.href = URL.createObjectURL(new Blob([text], { type: 'application/yaml' }))
        link.download = target === 'repo' ? 'policy.yaml' : target === 'combined' ? 'community-policy.yaml' : `community-${target}-policy.yaml`
        link.click()
        URL.revokeObjectURL(link.href)
      }
    } catch (err) { setError(String(err)) } finally { setBusy(false) }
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
    const op = panelOperator
    const reason = resetReason.trim() || 'Reset via Policy Center'
    if (forceResetCooldown && !window.confirm(`确认跳过冷却期强制恢复「${targetKey}」？`)) return
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('POST policy/circuits/reset', {
        project: inspectedProject,
        body: {
          targetKey: targetKey as CircuitKey,
          operatorLogin: op,
          auditReason: reason,
          ...(forceResetCooldown ? { forceBeforeCooldown: true } : {}),
        },
      })
      if (!res.ok) {
        setError(res.errorCode === 'COOLDOWN_ACTIVE'
          ? '熔断处于冷却期内；如确认故障已排除，可勾选「跳过冷却期」后重试。'
          : `恢复失败：${res.errorCode}`)
      } else {
        setResetReason('')
        setForceResetCooldown(false)
        setNotice(t('policyCenterCircuitReset'))
        await reload(inspectedProject)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const runRbacSim = async () => {
    if (!simLogin.trim()) return
    setBusy(true); setError('')
    try {
      const res = await call('POST policy/simulate-rbac', {
        project: inspectedProject,
        body: {
          login: simLogin.trim(),
          action: simAction,
          ...(simAuthor.trim() ? { authorLogin: simAuthor.trim() } : {}),
          ...(simPaths.trim() ? { changedPaths: splitCsv(simPaths) } : {}),
          isQuarantined: simQuarantined,
          isHuman: true,
        },
      })
      setSimResult(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const resolveDraft = async (draftId: string, decision: 'approved' | 'rejected') => {
    const op = audit?.featureFlags.livePlatformPermissionCheck ? boundOperator : panelOperator
    if (!op) { setError('请先绑定本机操作人账号'); return }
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

  const handleCriterion = async ({ candidateId, repoKey }: CriterionQueue['items'][number], action: 'confirm' | 'reject') => {
    if (!criteria?.reviewableIds.includes(candidateId)) return
    setBusy(true); setError(''); setNotice('')
    try {
      const res = action === 'confirm'
        ? await call('POST policy/criteria/:id/confirm', { project: inspectedProject, id: candidateId, body: { repoKey } })
        : await call('POST policy/criteria/:id/reject', { project: inspectedProject, id: candidateId, body: { repoKey } })
      if (!res.ok) setError(res.error ?? '候选判据处理失败')
      else { setNotice(`候选判据 ${candidateId}：${action === 'confirm' ? '已由维护者确认晋升入工程判据库' : '已驳回'}`); await reload(inspectedProject) }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const toggleFeatureFlag = async (key: string, nextVal: boolean) => {
    if (!audit?.canEditFeatureFlags || !window.confirm(`确认${nextVal ? '开启' : '关闭'} ${key}？将影响当前项目全部绑定仓库，并在重启后保留。`)) return
    setBusy(true); setError(''); setNotice('')
    try {
      await call('POST policy/feature-flags', { project: inspectedProject, body: { [key]: nextVal } })
      setNotice(`特性开关 ${key} 已切换为 ${nextVal ? '开启' : '关闭'}`)
      await reload(inspectedProject)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const pendingDrafts = audit?.drafts.filter(d => d.status === 'pending' && d.repoKey.toLowerCase() === effective?.repoKey.toLowerCase()) ?? []
  const pendingCriteria = criteria?.items.filter(c => c.repoKey.toLowerCase() === effective?.repoKey.toLowerCase()) ?? []
  const reviewableIds = new Set(criteria?.reviewableIds)
  const activeRepoLabel = formatPolicyRepo(effective?.repoKey) || effective?.repoKey || inspectedProject
  const caps = new Set(effective?.access?.capabilities ?? [])
  const canEditOrg = !effective?.access || caps.has('policy.edit.org')
  const canEditRepo = !effective?.access || caps.has('policy.edit.repo')
  const canTripCircuit = !effective?.access || caps.has('policy.circuit.trip')
  const canResetCircuit = !effective?.access || caps.has('policy.circuit.reset')
  const canResolveDraft = !effective?.access || caps.has('policy.draft.resolve')
  const compOf = (field: string) => effective?.fieldComparisons?.find(c => c.field === field)
  const originOf = (field: string) => compOf(field)?.origin ?? effective?.provenance?.[field] ?? 'panel'
  const egressBadgeFor = (scenarioId: ScenarioKey | undefined): MatrixRow['egressBadge'] => {
    if (!effective || !scenarioId) return undefined
    const tripped = effective.activeCircuits.find(c => c.targetKey === `scenario:${scenarioId}`)
    if (tripped) return { label: `熔断→${tripped.cappedMode}`, tone: 'danger' }
    if (!effective.gate3Enforced && effective.sourceMode !== 'repo-strict' && (!orgFloor?.maxEgressMode || orgFloor.maxEgressMode === 'auto')) return { label: '外发未拦', tone: 'neutral' }
    const mode = effective.service.egress?.scenarios?.[scenarioId] ?? 'shadow'
    const tone = mode === 'auto' ? 'success' : mode === 'draft' ? 'warning' : mode === 'shadow' ? 'info' : 'neutral'
    return { label: `外发:${mode}`, tone }
  }
  const display = (value: unknown): string => {
    if (value === undefined || value === null) return '—'
    if (typeof value === 'boolean') return value ? '开启' : '关闭'
    if (Array.isArray(value)) return value.map(display).join('、') || '空列表'
    if (typeof value !== 'object') return String(value)
    return Object.entries(value).map(([key, item]) => key + ' · ' + display(item)).join('，') || '空配置'
  }
  const repoReadCell = (field: string) => {
    const c = compOf(field)
    const explicit = c?.origin === 'l-repo-yaml' && c.override !== undefined
    return <div className="dt-policy-cell-eff">
      {explicit && <span>{display(c.override)}</span>}
      <span className="dt-tag" data-tone={explicit ? (c.clamped ? 'warning' : 'info') : 'neutral'}>
        {explicit ? (c.clamped ? '仓库 YAML · 被钳制' : '仓库 YAML') : '沿用社区兜底'}
      </span>
    </div>
  }

  const overviewProjects: ProjectRow[] = projects.length > 0
    ? projects
    : effective
      ? [{
          id: inspectedProject,
          name: formatPolicyRepo(effective.repoKey) || inspectedProject,
          enabled: true,
          running: true,
          configured: true,
          health: 'ready',
          githubRepo: effective.boundRepos?.find(b => b.platform === 'github')?.repoKey ?? (effective.boundRepos?.length ? null : effective.repoKey),
          gitcodeRepo: effective.boundRepos?.find(b => b.platform === 'gitcode')?.repoKey ?? null,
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
  const row = (field: string, name: string, options: {
    floor?: unknown; ceiling?: unknown; plugin?: string; redLine?: string; scenario?: ScenarioKey; desc?: string
  } = {}): MatrixRow => {
    const c = compOf(field)
    const floor = options.plugin && orgFloor?.floorPlugins.includes(options.plugin) ? true : options.floor
    const cap = options.ceiling
    return {
      id: field, name, desc: options.desc ?? field.split('.').at(-1)!,
      lSys: options.redLine ?? '—',
      lOrg: <div className="dt-policy-tier-stack">
        {floor !== undefined && <span className="dt-policy-tier-row dt-policy-tier-floor"><span className="dt-policy-tier-tag">硬底线</span>{display(floor)}</span>}
        {cap !== undefined && <span className="dt-policy-tier-row dt-policy-tier-floor"><span className="dt-policy-tier-tag">硬上限</span>{display(cap)}</span>}
        <span className="dt-policy-tier-row dt-policy-tier-fallback"><span className="dt-policy-tier-tag">兜底默认</span>{display(c?.inherited)}</span>
      </div>,
      lRepo: repoReadCell(field), effectiveValue: display(c?.effective),
      origin: c?.origin, clamped: c?.clamped, clampedHint: c?.clampedHint,
      egressBadge: egressBadgeFor(options.scenario),
    }
  }
  const rbacRows = [
    row('service.rbac.admins', '管理员账号', { floor: orgFloor?.lockedAdmins.length ? orgFloor.lockedAdmins : undefined }),
    row('service.rbac.maintainers', '维护者', { redLine: '禁止自合入' }),
    row('service.rbac.community_roster', '跨仓 SIG 花名册', { redLine: '只允许白名单仓库', desc: effective?.orgBaseline.allowedRosterRepos.join('、') }),
    row('service.rbac.candidate_committers', '候补 Committer', { redLine: '禁止提权' }),
    row('service.rbac.owners_files', '责任人文件'),
  ]
  const guardRows = [
    row('service.ingress.guard.enabled', '入口防刷与异常拦截', { plugin: 'intake-guard', floor: orgFloor?.enforceGuardEnabled || undefined }),
    row('service.ingress.guard.burst_limit_per_10m', '10 分钟提交限流上限', { redLine: '至少 1 次', ceiling: orgFloor?.maxBurstLimitPer10m }),
    row('service.ingress.guard.trust_roster', '可信名册'),
    row('service.ingress.guard.blocked_authors', '拦截账号'),
  ]
  const egressRows = [
    ...SCENARIO_META.map(sc => row('service.egress.scenarios.' + sc.id, sc.title, {
      desc: sc.desc, scenario: sc.id, ceiling: orgFloor?.maxEgressMode, redLine: '熔断仅降级',
    })),
    row('service.egress.attention.max_pending_per_maintainer', '每人待办上限'),
    row('service.egress.attention.batch_digest_minutes', '摘要间隔（分钟）'),
    row('service.egress.attention.module_fallbacks', '模块替补路由'),
  ]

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
  const tierBadgeOf = (fields: readonly string[], hardFloor = false): { label: string; tone: 'danger' | 'warning' | 'info' | 'neutral' } => {
    if (fields.some(f => originOf(f) === 'l-sys')) return { label: '红线', tone: 'danger' }
    if (fields.some(f => compOf(f)?.clamped)) return { label: '底线锁定', tone: 'warning' }
    if (fields.some(f => originOf(f) === 'l-repo-yaml')) return { label: 'YAML', tone: 'info' }
    if (hardFloor) return { label: '底线', tone: 'warning' }
    return { label: '兜底', tone: 'neutral' }
  }

  const dedupRows = [
    row('business.dedup.enabled', '历史根因去重', { plugin: 'intake-dedup', scenario: 'issue_root_cause_dedup' }),
    row('business.dedup.similarity_threshold', '相似度阈值'),
    row('business.dedup.max_candidates', '候选单上限'),
  ]
  const checkRows = [
    row('business.issue.check.enabled', 'Issue 规范检查', { plugin: 'issue-check', scenario: 'issue_missing_info' }),
    row('business.issue.check.required_sections', '必填章节'),
    row('business.pr_check.enabled', 'PR 预检', { plugin: 'pr-check' }),
    row('business.pr_check.max_diff_lines', '变更行数上限'),
  ]
  const verifyRows = [
    row('business.issue.auto_responder.verify_validity', 'Issue 有效性验证'),
    row('business.issue.auto_responder.source_attribution', '源码归因', { redLine: '只读源码' }),
  ]
  const triageRows = [
    row('business.issue.auto_responder.enabled', '自动答疑', { plugin: 'auto-responder', scenario: 'issue_auto_response' }),
    row('business.issue.triage_label.enabled', '分诊打标', { plugin: 'triage-label' }),
  ]
  const workflowRows = [
    row('business.workflow.roster', '责任人路由'),
    row('business.workflow.require_ci_for_merge', '合入前 CI 必须通过', { floor: orgFloor?.requireCiForMerge || undefined, redLine: '禁止绕过审核' }),
    row('business.slot_plugins', '插槽插件', { redLine: '零写凭据' }),
    row('business.skills_and_specs', '仓库规范与 Skill 库', { redLine: '底线 Skill 不可替换' }),
  ]
  const reviewRows = [
    row('business.review.enabled', '代码评审', { plugin: 'review', scenario: 'pr_incremental_review' }),
    row('business.review.incremental_review', '增量评审'),
    row('business.review.max_files', '单次评审文件上限'),
  ]
  const ciRows = [
    row('business.ci_doctor.enabled', 'CI 失败诊断', { plugin: 'ci-doctor', scenario: 'pr_ci_diagnosis' }),
    row('business.verification.rules', '验收任务与硬件标签', { redLine: '按合入提交核验' }),
  ]
  const staleRows = [
    row('business.stale.enabled', '沉寂单治理', { plugin: 'stale', scenario: 'stale_lifecycle' }),
    row('business.stale.days_before_stale', '提醒天数'),
    row('business.stale.days_before_close', '关闭天数'),
  ]

  // Live 9-node Community Governance Pipeline derived directly from compiled Policy Engine state
  type BizPipeNode = {
    id: BusinessGroupId
    label: string
    enabled: boolean
    badge: { label: string; tone: 'danger' | 'warning' | 'info' | 'neutral' }
  }
  const bizPipelineSteps: readonly (readonly BizPipeNode[])[] = effective ? [
    [{
      id: 'guard',
      label: t('govStageGuard'),
      enabled: Boolean(effective.service.ingress?.guard?.enabled),
      badge: tierBadgeOf(['service.ingress.guard.enabled', 'service.ingress.guard.burst_limit_per_10m'], Boolean(orgFloor?.enforceGuardEnabled || orgFloor?.maxBurstLimitPer10m !== undefined)),
    }],
    [{
      id: 'dedup',
      label: t('govStageDedup'),
      enabled: Boolean(effective.business.dedup?.enabled),
      badge: tierBadgeOf(['business.dedup.enabled', 'business.dedup.similarity_threshold']),
    }],
    [{
      id: 'check',
      label: t('govStageCheck'),
      enabled: Boolean(effective.business.issue?.check?.enabled || effective.business.prCheck?.enabled),
      badge: tierBadgeOf(['business.issue.check.enabled', 'business.pr_check.enabled']),
    }],
    [
      {
        id: 'verify',
        label: t('govStageVerify'),
        enabled: Boolean(effective.business.issue?.autoResponder?.verifyValidity || effective.business.issue?.autoResponder?.sourceAttribution),
        badge: tierBadgeOf(['business.issue.auto_responder.verify_validity', 'business.issue.auto_responder.source_attribution']),
      },
      {
        id: 'triage',
        label: t('govStageTriage'),
        enabled: Boolean(effective.business.issue?.autoResponder?.enabled || effective.business.issue?.triageLabel?.enabled),
        badge: tierBadgeOf(['business.issue.auto_responder.enabled', 'business.issue.triage_label.enabled']),
      },
      {
        id: 'workflow',
        label: t('govStageWorkflow'),
        enabled: true,
        badge: tierBadgeOf(['business.workflow.roster', 'business.workflow.require_ci_for_merge'], Boolean(orgFloor?.requireCiForMerge)),
      },
    ],
    [{
      id: 'review',
      label: t('govStageReview'),
      enabled: Boolean(effective.business.review?.enabled),
      badge: tierBadgeOf(['business.review.enabled', 'business.review.max_files']),
    }],
    [{
      id: 'ci',
      label: t('govStageCiDoctor'),
      enabled: Boolean(effective.business.ciDoctor?.enabled),
      badge: tierBadgeOf(['business.ci_doctor.enabled']),
    }],
    [{
      id: 'stale',
      label: t('govStageStale'),
      enabled: Boolean(effective.business.stale?.enabled),
      badge: tierBadgeOf(['business.stale.enabled', 'business.stale.days_before_stale']),
    }],
  ] : []
  const bizAllNodes = bizPipelineSteps.flat()
  const bizEnabledCount = bizAllNodes.filter(n => n.enabled).length

  const svcPipelineNodes: readonly { id: ServiceGroupId; label: string; enabled: boolean; badge: { label: string; tone: 'danger' | 'warning' | 'info' | 'neutral' } }[] = effective ? [
    { id: 'rbac', label: '① 权限与角色', enabled: true, badge: tierBadgeOf(['service.rbac.admins', 'service.rbac.maintainers'], (orgFloor?.lockedAdmins?.length ?? 0) > 0) },
    { id: 'guard', label: '② 入口风控', enabled: Boolean(effective.service.ingress?.guard?.enabled), badge: tierBadgeOf(['service.ingress.guard.enabled', 'service.ingress.guard.burst_limit_per_10m'], Boolean(orgFloor?.enforceGuardEnabled || orgFloor?.maxBurstLimitPer10m !== undefined)) },
    { id: 'egress', label: '③ 外发自动化', enabled: effective.gate3Enforced || effective.sourceMode === 'repo-strict'
      || Boolean(orgFloor?.maxEgressMode && orgFloor.maxEgressMode !== 'auto'), badge: tierBadgeOf(SCENARIO_META.map(s => `service.egress.scenarios.${s.id}`), Boolean(orgFloor?.maxEgressMode)) },
    { id: 'sandbox', label: '④ 执行沙箱', enabled: true, badge: { label: '红线', tone: 'danger' } },
  ] : []

  const renderControlPlaneBar = () => effective ? (
    <div className="dt-head">
      <div className="dt-actions">
        {(effective.boundRepos?.length ?? 0) > 1 && <div className="dt-actions" role="group" aria-label="切换项目内仓库">
          {effective.boundRepos!.map(b => {
            const active = b.repoKey.toLowerCase() === effective.repoKey.toLowerCase()
            return <button
              key={`${b.platform ?? 'repo'}:${b.repoKey}`}
              type="button"
              className={`dt-pill${active ? ' dt-pill-active' : ''}`}
              onClick={() => inspectRepo(inspectedProject, b.repoKey)}
            >
              {formatRepoWithPlatform(b.repoKey, b.platform)}
            </button>
          })}
        </div>}
        <label>{t('policyCenterSourceMode')}：
          <select value={effective.sourceMode} disabled={busy || !canEditOrg}
            onChange={e => void changeMode({ sourceMode: e.target.value as 'sa-panel' | 'hybrid' | 'repo-strict' })}>
            <option value="hybrid">仓库 YAML 优先（推荐）</option>
            <option value="repo-strict">仅仓库 YAML（只读）</option>
            <option value="sa-panel">面板兼容模式</option>
          </select>
        </label>
        <label title="社区硬上限、严格模式与熔断始终生效">
          <input type="checkbox" checked={effective.gate3Enforced} disabled={busy || !canEditOrg}
            onChange={e => void changeMode({ gate3Enforced: e.target.checked })} />{' '}
          {t('policyCenterGate3Toggle')}
        </label>
        <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canEditRepo} onClick={refreshBaseline}>
          {t('policyCenterRefresh')}
        </button>
      </div>
    </div>
  ) : null

  const renderHierarchyLegend = () => (
    <div className="dt-policy-hierarchy" role="note" aria-label="规则生效优先级">
      <strong>生效优先级：</strong>
      <span className="dt-tag" data-tone="danger">① 平台红线（不可覆盖）</span>
      <span aria-hidden="true">›</span>
      <span className="dt-tag" data-tone="warning">② 社区硬底线（强制钳制）</span>
      <span aria-hidden="true">›</span>
      <span className="dt-tag" data-tone="info">③ 仓库 YAML</span>
      <span aria-hidden="true">›</span>
      <span className="dt-tag" data-tone="neutral">④ 社区兜底（无 YAML 生效）</span>
    </div>
  )

  return <div className="dt-section">
    {/* LAYER 1: Top-Level Board Switcher (identical to Service Board / Community Board in Overview) */}
    <div className="dt-subtabs" role="tablist" aria-label={t('tab.policy-center')}>
      {([
        ['rules', 'policyCenterSectionRules'],
        ['decisions', 'policyCenterSectionDecisions'],
      ] as const).map(([id, labelKey]) => (
        <button key={id} type="button" role="tab" className="dt-subtab" aria-selected={primarySection === id}
          onClick={() => setPrimarySection(id)}>
          {t(labelKey)}
        </button>
      ))}
    </div>
    {error && <div className="dt-banner dt-danger" role="alert">{error}</div>}
    {notice && <div className="dt-banner" role="status">{notice}</div>}
    {effective?.repoPolicy?.error && <div className="dt-banner dt-danger" role="alert">
      <strong>仓库 YAML 同步异常（已自动保持上次有效快照 LKG）：</strong>{effective.repoPolicy.error}
      {effective.repoPolicy.syncedAt ? ` · 最近同步 ${effective.repoPolicy.syncedAt.slice(0, 19).replace('T', ' ')}` : ''}
    </div>}

    {/* ===================================================================== */}
    {/* SECTION 1 · RULE CONFIG: Rules Overview + Service / Business / YAML   */}
    {/* ===================================================================== */}
    {effective && primarySection === 'rules' && <>
      {/* Rules Overview Card */}
      <section className="dt-form dt-block">
        <div className="dt-head">
          <div className="dt-head-title">
            <h3 className="dt-block-title">{t('policyCenterRulesOverview')}</h3>
          </div>
          <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canEditOrg} onClick={() => void refreshAllBaselines()}>
            {t('policyCenterRefreshAll')}
          </button>
        </div>

        <div className="dt-kpi-grid dt-kpi-grid-4">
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
            <div className="dt-kpi-label">社区底线</div>
            <div className="dt-kpi-value">{t('policyCenterRevision')} #{effective.revision}</div>
            <div className="dt-hint">
              限流{orgFloor?.maxBurstLimitPer10m !== undefined ? `≤${orgFloor.maxBurstLimitPer10m}` : '不限'}
              {' · '}外发{orgFloor?.maxEgressMode ? `≤${orgFloor.maxEgressMode}` : '不限'}
            </div>
          </div>
          <div className="dt-kpi-card">
            <div className="dt-kpi-label">外发门禁</div>
            <div>
              <span className="dt-tag" data-tone={effective.gate3Enforced ? 'info' : 'warning'}>
                {effective.gate3Enforced || effective.sourceMode === 'repo-strict' ? '严格拦截已启用'
                  : orgFloor?.maxEgressMode && orgFloor.maxEgressMode !== 'auto' ? '社区硬上限生效' : '仅观察记录'}
              </span>
            </div>
            <div className="dt-hint">平台红线已启用</div>
          </div>
        </div>

        <div className="dt-policy-repo-scroll">
          <table className="dt-policy-matrix">
            <thead>
              <tr>
                <th>仓库 / 项目</th>
                <th>{t('policyCenterRepoYamlColHeader')}</th>
                <th>策略摘要</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {overviewProjects.map(p => {
                const pol = p.policy
                const isSelected = p.id === inspectedProject
                const displayName = formatProjectDisplayName(p)
                const reposText = formatProjectRepos(p)
                return <tr key={p.id}>
                  <td>
                    <strong>{displayName}</strong>{reposText && displayName !== reposText && <> <span className="dt-hint"><code>{reposText}</code></span></>}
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
                      ? <span className="dt-hint">
                          限流 {pol.burstLimitPer10m ?? 10}/10m · 评审 ≤{pol.reviewMaxFiles ?? 50}
                          {(pol.enabledWorkflows?.length ?? 0) > 0 ? ` · ${pol.enabledWorkflows!.slice(0, 4).map(w => WORKFLOW_PILL_LABELS[w] ?? w).join('/')}` : ''}
                        </span>
                      : <span className="dt-hint">—</span>}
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
      </section>

      <section className="dt-block dt-form dt-policy-sources">
        <h3 className="dt-block-title">YAML 策略源路径与一键导入</h3>
        {renderControlPlaneBar()}
        {locations && (['service', 'business', 'repo'] as const).map(target => {
          const org = target !== 'repo'
          const source = org ? effective.communitySources[target] : effective.repoPolicy
          const location = org ? locations[target] : undefined
          const disabled = busy || !(org ? canEditOrg : canEditRepo)
          const name = yamlNames[target]
          const update = (field: 'repo' | 'branch' | 'path', value: string) => {
            if (org) setLocations({ ...locations, [target]: { ...location, [field]: value } })
            else setRepoPath(value)
          }
          const applied = org && effective.communitySources[target].lastApplied
          return <div key={target} className="dt-policy-source" data-source={target}>
            <div className="dt-actions">
              <strong>{sourceTitles[target]}</strong>
              <span className="dt-tag" data-tone={source.error ? 'danger' : source.sourceKind === 'git' ? 'success' : 'info'}>
                {source.error ? '同步失败' : source.sourceKind === 'git' ? 'Git 同步' : source.sourceKind === 'imported' ? '本地导入'
                  : org ? effective.communityPolicy?.sourceKind === 'builtin' ? '内置默认' : '沿用合并文件' : '沿用社区兜底'}
              </span>
              <span className="dt-hint">{org ? '应用到所有运行仓库' : activeRepoLabel}</span>
              {source.error && <span className="dt-error">{source.error}</span>}
              {applied && (source.error || applied.path !== location?.path || applied.repo !== location.repo || applied.branch !== location.branch)
                && <span className="dt-hint">上次生效 {applied.repo} · {applied.branch || '默认分支'} · {applied.path}</span>}
            </div>
            <div className="dt-actions dt-policy-fields">
              {location && <>
                <input aria-label={name + '层仓库'} placeholder={target === 'service' ? 'cann/infrastructure' : 'cann/community'}
                  value={location.repo ?? ''} disabled={disabled} onChange={e => update('repo', e.target.value)} />
                <input className="dt-policy-branch" aria-label={name + '层分支'} placeholder="默认分支" value={location.branch ?? ''}
                  disabled={disabled} onChange={e => update('branch', e.target.value)} />
              </>}
              <input className="dt-policy-path" aria-label={name + ' YAML 路径'} value={location?.path ?? repoPath}
                disabled={disabled} onChange={e => update('path', e.target.value)} />
              <button type="button" className="dt-btn dt-btn-sm dt-btn-primary"
                disabled={disabled || (org && !location?.repo?.trim())} onClick={() => void pull(target)}>保存路径并拉取</button>
              {picker(target, true)}
            </div>
          </div>
        })}
      </section>

      {/* Sub-navigation bar inside Section 1: Rule Config */}
      <div className="dt-actions">
        {([
          ['service', 'policyCenterTabService'],
          ['business', 'policyCenterTabBusiness'],
          ['sop', 'policyCenterDecisionTabSop'],
          ['yaml', 'policyCenterTabYaml'],
        ] as const).map(([id, labelKey]) => (
          <button key={id} type="button" className={`dt-pill${ruleSubTab === id ? ' dt-pill-active' : ''}`}
            onClick={() => setRuleSubTab(id)}>
            {t(labelKey)}
          </button>
        ))}
      </div>
    </>}

    {/* ===================================================================== */}
    {/* SECTION 1 · RULE CONFIG: SERVICE POLICIES -> 4 Control Objects        */}
    {/* ===================================================================== */}
    {effective && primarySection === 'rules' && ruleSubTab === 'service' && <section className="dt-form dt-block">
      {renderHierarchyLegend()}

      <div className="dt-pipeline-card">
        <div className="dt-head">
          <div className="dt-actions">
            <span className="dt-pipeline-heading">服务安全防线</span>
            <span className="dt-tag" data-tone="outline">{activeRepoLabel}</span>
            <button type="button" className={`dt-pill${!serviceGroup ? ' dt-pill-active' : ''}`} onClick={() => setServiceGroup(undefined)}>全部</button>
          </div>
          <button type="button" className="dt-btn dt-btn-sm dt-btn-ghost" onClick={() => setRuleSubTab('yaml')}>
            {t('policyCenterOpenYamlTemplate')} →
          </button>
        </div>
        <div className="dt-pipeline-strip">
          {svcPipelineNodes.map((node, idx) => (
            <span key={node.id} className="dt-pipeline-item">
              <button
                type="button"
                className="dt-pipeline-node"
                data-enabled={node.enabled ? 'true' : undefined}
                data-active={serviceGroup === node.id ? 'true' : undefined}
                onClick={() => setServiceGroup(serviceGroup === node.id ? undefined : node.id)}
              >
                <span>{node.label}</span>
                <span className="dt-tag" data-tone={node.badge.tone}>{node.badge.label}</span>
              </button>
              {idx < svcPipelineNodes.length - 1 && <span className="dt-pipeline-arrow" aria-hidden="true">→</span>}
            </span>
          ))}
        </div>
      </div>
      {effective.warnings.length > 0 && <ul className="dt-list">
        {effective.warnings.map((w, i) => <li key={i} className="dt-hint"><code>[{w.code}]</code> {w.message}</li>)}
      </ul>}

      {(!serviceGroup || serviceGroup === 'rbac') && <div className="dt-section" data-policy-section="rbac">
        <div className="dt-head">
          <h4 className="dt-section-title">1. 权限与角色（RBAC & 花名册）</h4>
          <div className="dt-actions">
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
    {/* SECTION 1 · RULE CONFIG: BUSINESS POLICIES -> 9-Node Pipeline         */}
    {/* ===================================================================== */}
    {effective && primarySection === 'rules' && ruleSubTab === 'business' && <section className="dt-form dt-block">
      {renderHierarchyLegend()}

      <div className="dt-pipeline-card">
        <div className="dt-head">
          <div className="dt-actions">
            <span className="dt-pipeline-heading">{t('govPipelineTitle')}（已启用 {bizEnabledCount} / {bizAllNodes.length}）</span>
            <span className="dt-tag" data-tone="outline">{activeRepoLabel}</span>
            <button type="button" className={`dt-pill${!businessGroup ? ' dt-pill-active' : ''}`} onClick={() => setBusinessGroup(undefined)}>全部节点</button>
          </div>
          <button type="button" className="dt-btn dt-btn-sm dt-btn-ghost" onClick={() => setRuleSubTab('yaml')}>
            {t('policyCenterOpenYamlTemplate')} →
          </button>
        </div>

        <div className="dt-pipeline-strip" role="group" aria-label={t('govPipelineTitle')}>
          {bizPipelineSteps.map((group, idx) => (
            <span key={idx} className="dt-pipeline-item">
              {group.length > 1
                ? <span className="dt-pipeline-parallel">
                    {group.map(node => {
                      const eg = egressBadgeFor(BIZ_NODE_SCENARIO[node.id])
                      return <button
                        key={node.id}
                        type="button"
                        className="dt-pipeline-node"
                        data-enabled={node.enabled ? 'true' : undefined}
                        data-active={businessGroup === node.id ? 'true' : undefined}
                        onClick={() => setBusinessGroup(businessGroup === node.id ? undefined : node.id)}
                      >
                        <span>{node.label}</span>
                        <span className="dt-tag" data-tone={node.badge.tone}>{node.badge.label}</span>
                        {eg && <span className="dt-tag" data-tone={eg.tone}>{eg.label}</span>}
                      </button>
                    })}
                  </span>
                : group.map(node => {
                    const eg = egressBadgeFor(BIZ_NODE_SCENARIO[node.id])
                    return <button
                      key={node.id}
                      type="button"
                      className="dt-pipeline-node"
                      data-enabled={node.enabled ? 'true' : undefined}
                      data-active={businessGroup === node.id ? 'true' : undefined}
                      onClick={() => setBusinessGroup(businessGroup === node.id ? undefined : node.id)}
                    >
                      <span>{node.label}</span>
                      <span className="dt-tag" data-tone={node.badge.tone}>{node.badge.label}</span>
                      {eg && <span className="dt-tag" data-tone={eg.tone}>{eg.label}</span>}
                    </button>
                  })}
              {idx < bizPipelineSteps.length - 1 && <span className="dt-pipeline-arrow" aria-hidden="true">→</span>}
            </span>
          ))}
        </div>
      </div>

      {(!businessGroup || businessGroup === 'guard') && <div className="dt-section" data-policy-section="guard">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageGuard')}（入口风控底线）</h4>
          <div className="dt-actions">
          </div>
        </div>
        <PolicyComparisonTable rows={guardRows} />
      </div>}

      {(!businessGroup || businessGroup === 'dedup') && <div className="dt-section" data-policy-section="dedup">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageDedup')}</h4>
          <div className="dt-actions">
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('ops'), true) }}>
              语料库与运维 →
            </button>
          </div>
        </div>
        <PolicyComparisonTable rows={dedupRows} />
      </div>}

      {(!businessGroup || businessGroup === 'check') && <div className="dt-section" data-policy-section="check">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageCheck')}（Issue 规范 / PR 预检）</h4>
          <div className="dt-actions">
          </div>
        </div>
        <PolicyComparisonTable rows={checkRows} />
      </div>}

      {(!businessGroup || businessGroup === 'verify') && <div className="dt-section" data-policy-section="verify">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageVerify')}（有效性验证 / 源码归因）</h4>
          <div className="dt-actions">
          </div>
        </div>
        <PolicyComparisonTable rows={verifyRows} />
      </div>}

      {(!businessGroup || businessGroup === 'triage') && <div className="dt-section" data-policy-section="triage">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageTriage')}（自动答疑 / 智能打标）</h4>
          <div className="dt-actions">
          </div>
        </div>
        <PolicyComparisonTable rows={triageRows} />
      </div>}

      {(!businessGroup || businessGroup === 'workflow') && <div className="dt-section" data-policy-section="workflow">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageWorkflow')}（责任人路由 / 合入 CI 底线）</h4>
          <div className="dt-actions">
          </div>
        </div>
        <PolicyComparisonTable rows={workflowRows} />
      </div>}

      {(!businessGroup || businessGroup === 'review') && <div className="dt-section" data-policy-section="review">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageReview')}（PR 增量评审）</h4>
          <div className="dt-actions">
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('review'), true) }}>
              评审 Agent 提示词 →
            </button>
          </div>
        </div>
        <PolicyComparisonTable rows={reviewRows} />
      </div>}

      {(!businessGroup || businessGroup === 'ci') && <div className="dt-section" data-policy-section="ci">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageCiDoctor')}</h4>
          <div className="dt-actions">
          </div>
        </div>
        <PolicyComparisonTable rows={ciRows} />
      </div>}

      {(!businessGroup || businessGroup === 'stale') && <div className="dt-section" data-policy-section="stale">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageStale')}（沉寂清理）</h4>
          <div className="dt-actions">
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => { setActiveProject(inspectedProject); navigate(settingsRoute('ops'), true) }}>
              手动巡检与运维 →
            </button>
          </div>
        </div>
        <PolicyComparisonTable rows={staleRows} />
      </div>}
    </section>}

    {/* ===================================================================== */}
    {/* SECTION 1 · RULE CONFIG: GOVERNANCE PROCEDURES (SOP)                  */}
    {/* ===================================================================== */}
    {effective && primarySection === 'rules' && ruleSubTab === 'sop' && <section className="dt-form dt-block">
      <div className="dt-head">
        <h3 className="dt-block-title">{t('policyCenterProceduresTitle')} — {activeRepoLabel}</h3>
        <span className="dt-tag" data-tone={effective.repoPolicy?.found ? 'success' : 'warning'}>
          {effective.repoPolicy?.found ? t('policyRefRepoYamlLoaded') : t('policyCenterUsingFallback')}
        </span>
      </div>
      <p className="dt-hint">以下标准规程由「{activeRepoLabel}」当前生效的平台红线、社区底线/兜底与仓库策略实时编排生成。</p>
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

    {/* ===================================================================== */}
    {/* SECTION 1 · RULE CONFIG: DUAL YAML WORKBENCH                          */}
    {/* ===================================================================== */}
    {effective && primarySection === 'rules' && ruleSubTab === 'yaml' && (['service', 'business', 'combined', 'repo'] as const).map(target => {
      const org = target !== 'repo'
      const yaml = drafts[target]
      const result = target === level ? validation : undefined
      const diff = showYamlDiff && result?.previewYaml ? computeLineDiff(effective.effectiveYaml, result.previewYaml) : undefined
      return <section key={target} className="dt-form dt-block">
        <div className="dt-head">
          <h3 className="dt-block-title">{target === 'combined' ? '合并社区 YAML · 导入将替换双源配置' : target === 'repo' ? '仓库策略 · ' + activeRepoLabel : sourceTitles[target]}</h3>
          <span className="dt-hint">快照 {effective.snapshot.snapshotId}</span>
        </div>
        <textarea rows={14} className="dt-pre" aria-label={yamlNames[target] + ' YAML'} disabled={busy}
          value={yaml} onChange={e => updateText(target, e.target.value)} />
        <div className="dt-actions">
          {picker(target, false)}
          <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy} onClick={() => void validateYaml(target, 'validate')}>
            {org ? '校验' + yamlNames[target] + ' YAML' : t('policyCenterValidateYaml')}
          </button>
          <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy} onClick={() => void validateYaml(target, 'diff')}>对比生效 Diff</button>
          <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy || !(org ? canEditOrg : canEditRepo)}
            onClick={() => void applyYaml(target, yaml)}>{target === 'combined' ? '导入并广播全仓' : org ? '导入' + yamlNames[target] + '层并广播' : '导入当前仓库'}</button>
          <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy} onClick={() => void validateYaml(target, 'export')}>导出标准 v2 YAML</button>
          {!org && effective.repoPolicy.rawYaml && <button type="button" className="dt-btn dt-btn-sm dt-btn-outline"
            onClick={() => updateText('repo', effective.repoPolicy.rawYaml!)}>{t('policyCenterLoadRawRepoYaml')}</button>}
        </div>
        {result && <div className="dt-section">
          <span className="dt-tag" data-tone={result.valid ? 'success' : 'danger'}>{result.valid ? '校验通过 (VALID)' : '校验未通过 (INVALID)'}</span>
          {result.errors.map((e, i) => <p key={i} className="dt-error">{e}</p>)}
          {result.warnings.map((w, i) => <p key={i} className="dt-hint">{w.message}</p>)}
        </div>}
        {diff && <pre className="dt-policy-diff">{diff.length ? diff.map((line, i) =>
          <span key={i} className={line.kind === 'add' ? 'dt-policy-diff-add' : line.kind === 'del' ? 'dt-policy-diff-del' : 'dt-policy-diff-ctx'}>{line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  '}{line.text}</span>
        ) : '与当前生效规则一致'}</pre>}
      </section>
    })}

    {/* ===================================================================== */}
    {/* SECTION 2 · DECISION BOARD: Decisions Overview + Telemetry/SOP/Sim    */}
    {/* ===================================================================== */}
    {effective && primarySection === 'decisions' && <>
      {/* Decisions Overview Card */}
      <section className="dt-form dt-block">
        <div className="dt-head">
          <div className="dt-head-title">
            <h3 className="dt-block-title">{t('policyCenterDecisionsOverview')}</h3>
            <span className="dt-tag" data-tone={totalCircuits > 0 || totalDrafts > 0 ? 'warning' : 'success'}>
              {totalCircuits === 0 && totalDrafts === 0 ? '运行正常' : `熔断 ${totalCircuits} · 待审 ${totalDrafts}`}
            </span>
          </div>
          <div className="dt-actions">
            <select aria-label={t('policyCenterInspectRepoLabel')} value={inspectedProject} onChange={e => inspectRepo(e.target.value)}>
              {overviewProjects.map(p => (
                <option key={p.id} value={p.id}>
                  {formatProjectOptionLabel(p)}
                </option>
              ))}
            </select>
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy} onClick={() => void reload(inspectedProject)}>
              刷新
            </button>
          </div>
        </div>

        <div className="dt-kpi-grid dt-kpi-grid-4">
          <div className="dt-kpi-card">
            <div className="dt-kpi-label">累计决策</div>
            <div className="dt-kpi-value">{decisionStats.total} 次</div>
            <div className="dt-hint">全社区 {communityDecisionTotal} 次 · 运行时 {decisionStats.runtimeTotal} / 模拟 {decisionStats.simulationTotal}</div>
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

        {decisionStats.total > 0 && <div className="dt-funnel" aria-hidden="true">
          {[
            { label: '自动放行', val: decisionStats.byVerdict.allow_auto, cls: 'dt-bar-fill-saved' },
            { label: '草稿 / 影子', val: decisionStats.byVerdict.hold_draft + decisionStats.byVerdict.record_shadow, cls: 'dt-bar-fill-total' },
            { label: '拦截 / 隔离', val: decisionStats.byVerdict.deny + decisionStats.byVerdict.quarantine, cls: 'dt-bar-fill-blocked' },
          ].map(item => <div key={item.label} className="dt-funnel-row">
            <span className="dt-funnel-label">{item.label}</span>
            <div className="dt-bar-track dt-bar-track-sub">
              <div className={`dt-bar-fill ${item.cls}`} style={{ width: `${item.val > 0 ? Math.max(4, Math.round((item.val / decisionStats.total) * 100)) : 0}%` }} />
            </div>
            <span className="dt-funnel-val dt-mono">{item.val}</span>
          </div>)}
        </div>}

        <div className="dt-policy-repo-scroll">
          <table className="dt-policy-matrix">
            <thead>
              <tr>
                <th>仓库 / 项目</th>
                <th>累计决策</th>
                <th>拦截次数</th>
                <th>熔断 / 待审</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {overviewProjects.map(p => {
                const pol = p.policy
                const isSelected = p.id === inspectedProject
                const repoDecisions = pol?.decisionCount ?? (isSelected ? decisionStats.total : 0)
                const repoBlocked = pol?.blockedDecisionCount ?? (isSelected ? (decisionStats.byVerdict.deny + decisionStats.byVerdict.quarantine + decisionStats.byVerdict.hold_draft) : 0)
                const displayName = formatProjectDisplayName(p)
                const reposText = formatProjectRepos(p)
                return <tr key={p.id}>
                  <td>
                    <strong>{displayName}</strong>{reposText && displayName !== reposText && <> <span className="dt-hint"><code>{reposText}</code></span></>}
                  </td>
                  <td>{pol ? <strong>{repoDecisions} 次</strong> : <span className="dt-hint">—</span>}</td>
                  <td>{pol ? <span>{repoBlocked} 次</span> : <span className="dt-hint">—</span>}</td>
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
      </section>

      {/* Sub-navigation bar inside Section 2: Decision Board */}
      <div className="dt-actions">
        <button type="button" className={`dt-pill${decisionSubTab === 'status' ? ' dt-pill-active' : ''}`} onClick={() => setDecisionSubTab('status')}>
          {t('policyCenterDecisionTabStatus')}
        </button>
        <button type="button" className={`dt-pill${decisionSubTab === 'sim' ? ' dt-pill-active' : ''}`} onClick={() => setDecisionSubTab('sim')}>
          {t('policyCenterDecisionTabSim')}
        </button>
        <button type="button" className={`dt-pill${decisionSubTab === 'runtime' ? ' dt-pill-active' : ''}`} onClick={() => setDecisionSubTab('runtime')}>
          {t('policyCenterTabRuntime')}{pendingDrafts.length + pendingCriteria.length > 0 ? ` (${pendingDrafts.length + pendingCriteria.length})` : ''}
        </button>
      </div>

      {/* Sub-view 1: Decision Stats & Details (5-Gate Pipeline + Live Decision Log) */}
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
                { key: 'G2_PROCEDURE', label: GATE_LABELS.G2_PROCEDURE, enabled: (effective.procedures ?? []).some(p => p.enabled), count: effective.activeCircuits.length, onClick: () => { setPrimarySection('rules'); setRuleSubTab('sop') } },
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

        <section className="dt-form dt-block">
          <div className="dt-head">
            <h3 className="dt-block-title">{t('policyCenterDecisionLogTitle')}（{filteredDecisions.length}）</h3>
            <div className="dt-actions">
              <button type="button" className={`dt-pill${decisionFilter === 'all' ? ' dt-pill-active' : ''}`} onClick={() => setDecisionFilter('all')}>全部</button>
              <button type="button" className={`dt-pill${decisionFilter === 'runtime' ? ' dt-pill-active' : ''}`} onClick={() => setDecisionFilter('runtime')}>仅运行时</button>
              <button type="button" className={`dt-pill${decisionFilter === 'blocked' ? ' dt-pill-active' : ''}`} onClick={() => setDecisionFilter('blocked')}>仅拦截</button>
              <select aria-label="拉取条数" value={auditLimit} onChange={e => {
                const nextLim = (Number(e.target.value) === 100 ? 100 : 30) as 30 | 100
                setAuditLimit(nextLim)
                void reload(inspectedProject, nextLim)
              }}>
                <option value={30}>最近 30 条</option>
                <option value={100}>最近 100 条</option>
              </select>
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
                          <div className="dt-hint">
                            @{rec.actorLogin}{rec.effectiveRole ? ` (${ROLE_LABELS[rec.effectiveRole] ?? rec.effectiveRole})` : ''}
                            {rec.repoKey ? <> · <code>{formatPolicyRepo(rec.repoKey, (rec as { targetSource?: string }).targetSource)}</code></> : null}
                          </div>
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

      {/* Sub-view 2: RBAC & Path Permission Quick Simulator */}
      {decisionSubTab === 'sim' && <section className="dt-form dt-block">
        <div className="dt-head">
          <h3 className="dt-block-title">{t('policyCenterRbacSim')} — {activeRepoLabel}</h3>
          <span className="dt-hint">只读演练，不写平台</span>
        </div>
        <div className="dt-actions">
          <input type="text" placeholder="账号 login（如 stephen3zero）" value={simLogin} onChange={e => setSimLogin(e.target.value)} />
          <select value={simAction} onChange={e => setSimAction(e.target.value as typeof simAction)}>
            <option value="pull.merge">合入 PR (pull.merge)</option>
            <option value="pull.assign">指派/管理 PR (pull.assign)</option>
            <option value="pull.code">派发改 PR 代码 (pull.code)</option>
            <option value="issue.design">生成设计方案 (issue.design)</option>
            <option value="issue.code">派发实现代码 (issue.code)</option>
            <option value="issue.explain">解释问题 (issue.explain)</option>
            <option value="governance.draft_approve">审批外发草稿 (governance.draft_approve)</option>
            <option value="governance.guard_override">风控豁免放行 (governance.guard_override)</option>
          </select>
          <input type="text" placeholder="作者 login（可选，测自合入拦截）" value={simAuthor} onChange={e => setSimAuthor(e.target.value)} />
          <input type="text" placeholder="改动路径（逗号分隔，可选）" value={simPaths} onChange={e => setSimPaths(e.target.value)} />
          <label><input type="checkbox" checked={simQuarantined} onChange={e => setSimQuarantined(e.target.checked)} /> 处于隔离态</label>
          <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy || !simLogin.trim()} onClick={() => void runRbacSim()}>
            {t('policyCenterSimulate')}
          </button>
        </div>
        {simResult && <div className="dt-policy-draft-card">
          <div className="dt-actions">
            <span className="dt-tag" data-tone={simResult.allowed ? 'success' : 'danger'}>
              {simResult.allowed ? '放行 (ALLOW)' : '拒绝 (DENY)'}
            </span>
            <span className="dt-tag" data-tone="info">角色：{ROLE_LABELS[simResult.role] ?? simResult.role}</span>
            <code>{simResult.reasonCode}</code>
          </div>
          <div className="dt-hint">
            需要角色：{simResult.requiredRoles.map(r => ROLE_LABELS[r] ?? r).join(' / ') || '任意'} · 门禁：{GATE_LABELS[simResult.trace.gate] ?? simResult.trace.gate}
          </div>
        </div>}
      </section>}

      {/* Sub-view 3: Emergency Circuits, Draft Approval Queue & Audit Ledger */}
      {decisionSubTab === 'runtime' && <section className="dt-form dt-block">
        <h3 className="dt-block-title">{t('policyCenterCircuitsAndDrafts')} — {activeRepoLabel}</h3>
        <p className="dt-hint">场景异常时可单向降级熔断（默认遵守冷却期），并在审批前展开预览草稿正文避免误发。</p>
        <div className="dt-actions">
          <select value={tripTarget} onChange={e => setTripTarget(e.target.value)}>
            {SCENARIO_META.map(sc => <option key={sc.id} value={`scenario:${sc.id}`}>{sc.title}</option>)}
          </select>
          <select value={tripMode} onChange={e => setTripMode(e.target.value as 'draft' | 'shadow' | 'off')}>
            <option value="draft">降级为草稿（需审批）</option>
            <option value="shadow">降级为影子（仅记录）</option>
            <option value="off">完全关闭</option>
          </select>
          <input type="text" placeholder="熔断原因（必填）" value={tripReason} onChange={e => setTripReason(e.target.value)} />
          <input type="text" placeholder="操作人账号（自动记忆）" value={boundOperator ?? operatorLogin} disabled={!!boundOperator} onChange={e => updateOperatorLogin(e.target.value)} />
          <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canTripCircuit || !tripReason.trim()} onClick={tripCircuit}>
            {t('policyCenterTripCircuit')}
          </button>
        </div>
        {effective.activeCircuits.length > 0 && <div className="dt-section">
          <div className="dt-head">
            <h4 className="dt-section-title">当前已触发熔断（{effective.activeCircuits.length} 项）</h4>
            <div className="dt-actions">
              <input type="text" placeholder="恢复审计说明（可选）" value={resetReason} onChange={e => setResetReason(e.target.value)} />
              <label title="默认等待冷却期结束；勾选后需二次确认强制恢复">
                <input type="checkbox" checked={forceResetCooldown} onChange={e => setForceResetCooldown(e.target.checked)} /> 跳过冷却期
              </label>
            </div>
          </div>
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
          <div className="dt-section">
            {pendingDrafts.map(d => {
              const preview = extractDraftPreview(d)
              const scTitle = SCENARIO_META.find(s => s.id === d.scenarioId)?.title ?? d.scenarioId ?? ''
              return <div key={d.draftId} className="dt-policy-draft-card">
                <div className="dt-head">
                  <div className="dt-actions">
                    {preview.targetLabel && <span className="dt-tag" data-tone="info">{preview.targetLabel}</span>}
                    <strong>{preview.opLabel}</strong>
                    {scTitle && <span className="dt-tag" data-tone="neutral">{scTitle}</span>}
                    {d.repoKey && <span className="dt-hint"><code>{formatPolicyRepo(d.repoKey, typeof d.payload?.source === 'string' ? d.payload.source : undefined)}</code></span>}
                  </div>
                  <div className="dt-actions">
                    <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy || !canResolveDraft} onClick={() => void resolveDraft(d.draftId, 'approved')}>批准发送</button>
                    <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canResolveDraft} onClick={() => void resolveDraft(d.draftId, 'rejected')}>驳回</button>
                  </div>
                </div>
                {preview.bodyPreview && <pre className="dt-policy-draft-preview">{preview.bodyPreview}</pre>}
              </div>
            })}
          </div>
        </div>}
        {pendingCriteria.length > 0 && <div className="dt-section">
          <h4 className="dt-section-title">待审批候选判据（工程判据库防投毒闸门 · {pendingCriteria.length} 条）</h4>
          <p className="dt-hint">{criteria?.reviewerLogin
            ? `本机绑定账号 @${criteria.reviewerLogin}，仅可审批有维护权限的仓库和目录。请核对适用范围和判据内容。`
            : '当前仅供查看。请在单人运维台启动前通过 COMMUNITY_PANEL_OPERATOR_LOGIN 绑定维护者账号。'}</p>
          <div className="dt-section">
            {pendingCriteria.map(c => (
              <div key={c.candidateId} className="dt-policy-draft-card">
                <div className="dt-head">
                  <div className="dt-actions">
                    <span className="dt-tag" data-tone="info">{c.subStoreId}</span>
                    <strong>{c.sourcePlugin}</strong>
                    <span>{c.repoKey}</span>
                    <span className="dt-tag" data-tone="neutral">{c.slotId}</span>
                  </div>
                  <div className="dt-actions">
                    <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy || !reviewableIds.has(c.candidateId)} onClick={() => void handleCriterion(c, 'confirm')}>确认入库</button>
                    <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !reviewableIds.has(c.candidateId)} onClick={() => void handleCriterion(c, 'reject')}>驳回</button>
                  </div>
                </div>
                <p className="dt-hint">{c.summary}</p>
                <p className="dt-hint">适用范围　{c.scopePaths.join('、') || '整个仓库'}</p>
                {Object.keys(c.payload).length > 0 && <details>
                  <summary>查看判据内容</summary>
                  <pre>{JSON.stringify(c.payload, null, 2)}</pre>
                </details>}
              </div>
            ))}
          </div>
        </div>}
        {audit?.featureFlags && <div className="dt-section">
          <h4 className="dt-section-title">外部环境与高影响特性开关</h4>
          <p className="dt-hint">更改会影响当前项目的全部绑定仓库，重启后保留。开启外部能力前请核实所需环境已就绪。</p>
          <ul className="dt-list">
            {Object.entries(audit.featureFlags).map(([flagKey, enabled]) => (
              <li key={flagKey} className="dt-row">
                <span><code>{flagKey}</code></span>
                <span className="dt-tag" data-tone={enabled ? 'ok' : 'neutral'}>{enabled ? '已开启' : '已关闭'}</span>
                <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !audit.canEditFeatureFlags} onClick={() => void toggleFeatureFlag(flagKey, !enabled)}>
                  {enabled ? '关闭' : '开启'}
                </button>
              </li>
            ))}
          </ul>
        </div>}
        {audit && <div className="dt-section">
          <dl className="dt-kv">
            <dt>策略快照记录</dt><dd>{audit.snapshots.length} 条</dd>
            <dt>影子演练记录</dt><dd>{audit.shadows.length} 条</dd>
            <dt>安全拦截记录</dt><dd>{audit.intercepts.length} 条</dd>
            <dt>决策审计追踪</dt><dd>{audit.traces.length} 条</dd>
            <dt>活跃分支写租约</dt><dd>{audit.activeLeases.length} 个</dd>
            <dt>工程判据候选 / 物证</dt><dd>{audit.criterionCandidates.length} 条候选 · {audit.verificationEvidence.length} 条物证</dd>
            {audit.ingress && <><dt>三通道准入过载降级（Log-Only）</dt><dd>{audit.ingress.logOnlyCount} 条</dd></>}
            {audit.registeredSlotPlugins && <><dt>已注册第三方插槽替换</dt><dd>{audit.registeredSlotPlugins.length} 个</dd></>}
          </dl>
          {audit.snapshots.length > 0 && <details>
            <summary className="dt-hint">查看最近策略快照历史（{Math.min(audit.snapshots.length, 10)} 条）</summary>
            <ul className="dt-list">
              {audit.snapshots.slice(0, 10).map((s, idx) => (
                <li key={idx} className="dt-hint">
                  <code>{s.snapshot.snapshotId}</code> · {s.savedAt?.slice(0, 19).replace('T', ' ')} · <code>{formatPolicyRepo(s.repoKey)}</code>
                </li>
              ))}
            </ul>
          </details>}
        </div>}
      </section>}
    </>}
  </div>
}
