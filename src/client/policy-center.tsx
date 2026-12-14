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
  mergeCommunityYamlFromForm,
  resolveGroupProvenance,
  splitCsv,
  type CommunityFormState,
  type EgressMode,
} from './policy-center-utils.ts'
import { usePanel } from './provider.tsx'
import { policyCenterRoute, settingsRoute, type SettingsGroup } from './route.ts'
import { useOptionalSettings } from './settings-kit.tsx'

type EffectiveData = ApiResponse<'GET policy/effective'>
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

  // L-Org Community Floors & Fallback Defaults form state (`community-policy.yaml`)
  const [communityYaml, setCommunityYaml] = useState('')
  const [orgForm, setOrgForm] = useState<CommunityFormState>({
    communityName: 'default-community',
    allowedRepos: 'cann/community',
    lockedAdmins: '',
    maxEgressMode: '',
    maxBurst: '',
    enforceRequireCiForMerge: true,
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
    defWfRequireCi: true,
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

  const hydrateForms = (eff: EffectiveData) => {
    const org = eff.orgBaseline
    const d = org?.defaults
    const nextOrg: CommunityFormState = {
      communityName: org?.communityName ?? 'default-community',
      allowedRepos: (org?.allowedRosterRepos ?? []).join(', '),
      lockedAdmins: (org?.lockedFloors?.lockedAdmins ?? []).join(', '),
      maxEgressMode: org?.lockedFloors?.maxEgressMode ?? '',
      maxBurst: org?.lockedFloors?.maxBurstLimitPer10m !== undefined ? String(org.lockedFloors.maxBurstLimitPer10m) : '',
      enforceRequireCiForMerge: org?.lockedFloors?.requireCiForMerge ?? true,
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
      defWfRequireCi: d?.workflow?.requireCiForMerge ?? true,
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
      hydrateForms(eff)
      setCandidateYaml(eff.repoPolicy?.rawYaml || eff.effectiveYaml)
      setCommunityYaml(eff.communityYaml)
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
    if (savedOrgSnapshot && JSON.stringify(orgForm) !== savedOrgSnapshot) {
      if (!window.confirm('当前社区策略表单有未保存修改，切换仓库将放弃这些修改，确认继续？')) return
    }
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
      if (!window.confirm('关闭 AI 外发拦截后，所有草稿/影子场景将不再拦截外发，确认关闭？')) return
    }
    if (patch.sourceMode && patch.sourceMode !== effective?.sourceMode) {
      const modeDesc = patch.sourceMode === 'repo-strict'
        ? '仅仓库 YAML（面板只读）'
        : patch.sourceMode === 'hybrid'
          ? '仓库 YAML 优先（推荐）'
          : '面板兼容模式'
      if (!window.confirm(`确认将「${formatPolicyRepo(effective?.repoKey) || inspectedProject}」的策略来源切换为「${modeDesc}」？`)) return
    }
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
      const res = await call('POST policy/refresh', {
        project: inspectedProject,
        body: { force: true, ...(inspectedRepoKey ? { repoKey: inspectedRepoKey } : {}) },
      })
      setEffective(res.effective)
      setCandidateYaml(res.effective.repoPolicy?.rawYaml || res.effective.effectiveYaml)
      setNotice(res.usedFallback ? `回退上次有效快照：${res.error ?? ''}` : `${t('policyCenterRefreshed')} (${res.changedDomains.join(', ') || '无变更'})`)
      await reload(inspectedProject, undefined, inspectedRepoKey)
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
          operatorLogin: panelOperator,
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
    const yamlToSave = explicitYaml ?? mergeCommunityYamlFromForm(communityYaml, orgForm)
    const repoCount = Math.max(1, projects.length || 1)
    if (repoCount > 1) {
      if (!window.confirm(`确认保存社区底线与兜底规则，并同步广播至全部 ${repoCount} 个纳管仓库？`)) return
    }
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
          operatorLogin: panelOperator,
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
  const isStrict = effective?.sourceMode === 'repo-strict'
  const isGitOpsMode = effective?.sourceMode !== 'sa-panel'
  const activeRepoLabel = formatPolicyRepo(effective?.repoKey) || effective?.repoKey || inspectedProject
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
  const provOf = (fields: string | readonly string[]) =>
    resolveGroupProvenance(Array.isArray(fields) ? fields : [fields], effective?.fieldComparisons, effective?.provenance)
  const egressBadgeFor = (scenarioId: ScenarioKey | undefined): MatrixRow['egressBadge'] => {
    if (!effective || !scenarioId) return undefined
    const tripped = effective.activeCircuits.find(c => c.targetKey === `scenario:${scenarioId}`)
    if (tripped) return { label: `熔断→${tripped.cappedMode}`, tone: 'danger' }
    if (!effective.gate3Enforced) return { label: '外发未拦', tone: 'neutral' }
    const mode = effective.service.egress?.scenarios?.[scenarioId] ?? 'shadow'
    const tone = mode === 'auto' ? 'success' : mode === 'draft' ? 'warning' : mode === 'shadow' ? 'info' : 'neutral'
    return { label: `外发:${mode}`, tone }
  }
  const repoReadCell = (fields: string | readonly string[], summary: string, legacyEditor: ReactNode): ReactNode => {
    if (!isGitOpsMode) return legacyEditor
    const p = provOf(fields)
    const firstField = Array.isArray(fields) ? fields[0]! : fields
    const rawOverride = compOf(firstField)?.override
    const displaySummary = p.clamped && rawOverride !== undefined
      ? (typeof rawOverride === 'boolean' ? (rawOverride ? '开启' : '关闭') : String(rawOverride))
      : summary
    return <div className="dt-policy-cell-eff">
      <span>{p.hasRepoYamlConfig ? displaySummary : '未配置'}</span>
      <span className="dt-tag" data-tone={p.hasRepoYamlConfig ? (p.clamped ? 'warning' : 'info') : 'neutral'}>
        {p.hasRepoYamlConfig ? (p.clamped ? '仓库 YAML · 被钳制' : '仓库 YAML') : '沿用社区兜底'}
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
      name: '维护者 / Committer 名册与跨仓 SIG 花名册',
      desc: '维护者（SIG/全仓）与 Committer（单仓/目录）通过 OWNERS / MAINTAINERS 或跨仓 SIG 名册生效；维护者有权审批草稿、触发熔断与合入他人 PR。',
      lSys: <span className="dt-tag" data-tone="danger">严禁外部 PR 作者自合入</span>,
      lOrg: <input type="text" placeholder="跨仓名册白名单 (如 cann/community)" value={orgForm.allowedRepos} disabled={orgDisabled}
        onChange={e => setOrgForm(f => ({ ...f, allowedRepos: e.target.value }))} style={{ width: '100%' }} />,
      lRepo: repoReadCell(
        'service.rbac.maintainers',
        effective.repoPolicy?.sigRoster
          ? `SIG 名册 ${effective.repoPolicy.sigRoster.sourceRepo}@${effective.repoPolicy.sigRoster.sourceBranch} (${effective.repoPolicy.sigRoster.matchedSigs.join(', ') || '全部'})`
          : ((effective.service.rbac?.maintainers ?? []).join(', ') || `${repoMaintFile} / ${repoOwnersFile}`),
        <div className="dt-actions">
          <input type="text" placeholder="维护者 login" value={repoMaintainers} disabled={repoDisabled} onChange={e => setRepoMaintainers(e.target.value)} />
          <input type="text" placeholder="MAINTAINERS" value={repoMaintFile} disabled={repoDisabled} onChange={e => setRepoMaintFile(e.target.value)} style={{ width: '110px' }} />
          <input type="text" placeholder="OWNERS" value={repoOwnersFile} disabled={repoDisabled} onChange={e => setRepoOwnersFile(e.target.value)} style={{ width: '90px' }} />
        </div>,
      ),
      effectiveValue: effective.repoPolicy?.sigRoster
        ? `Maintainers(${effective.repoPolicy.sigRoster.maintainers.length}) · Committers(${effective.repoPolicy.sigRoster.committers.length}) · 观察期候补(${effective.repoPolicy.sigRoster.activeCandidatesCount})`
        : ((effective.service.rbac?.maintainers ?? []).join(', ') || `文件: ${(effective.service.rbac?.ownersFiles ?? ['OWNERS']).join(', ')}`),
      origin: originOf('service.rbac.maintainers'),
    },
    {
      id: 'rbac-community',
      name: '社区组织名称与四角色边界（Admin > Maintainer > Committer > Contributor）',
      desc: '统一四角色体系；观察期候补 Committer（candidate_committers）属于 Contributor 培养特征，仅非绑定陪审，不可独立写代码或合入。',
      lSys: <span className="dt-tag" data-tone="danger">候补 Committer 禁写/合入</span>,
      lOrg: <input type="text" value={orgForm.communityName} disabled={orgDisabled}
        onChange={e => setOrgForm(f => ({ ...f, communityName: e.target.value }))} style={{ width: '100%' }} />,
      lRepo: <span className="dt-hint">继承社区基线</span>,
      effectiveValue: effective.orgBaseline?.communityName ?? 'default-community',
      origin: 'l-org',
    },
  ] : []

  const guardRows: MatrixRow[] = effective ? [
    (() => {
      const p = provOf('service.ingress.guard.enabled')
      return {
        id: 'guard-enabled',
        name: '入口防刷与异常拦截',
        desc: '新 Issue/PR 自动防刷与提示词注入检测，异常隔离。',
        lSys: <span className="dt-tag" data-tone="danger">仅读受保护分支</span>,
        lOrg: <div className="dt-policy-tier-stack">
          <div className="dt-policy-tier-row dt-policy-tier-floor">
            <span className="dt-policy-tier-tag">硬底线</span>
            <label><input type="checkbox" checked={orgForm.enforceGuardEnabled} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, enforceGuardEnabled: e.target.checked }))} /> 强制开启</label>
          </div>
          <div className="dt-policy-tier-row dt-policy-tier-fallback">
            <span className="dt-policy-tier-tag">兜底默认</span>
            <label><input type="checkbox" checked={orgForm.defGuardEnabled} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defGuardEnabled: e.target.checked }))} /> 默认开启</label>
          </div>
        </div>,
        lRepo: repoReadCell(
          'service.ingress.guard.enabled',
          guardEnabled ? '开启' : '关闭',
          <label><input type="checkbox" checked={guardEnabled} disabled={repoDisabled} onChange={e => setGuardEnabled(e.target.checked)} /> 启用入口风控</label>,
        ),
        effectiveValue: effective.service.ingress?.guard?.enabled ? '开启' : '关闭',
        origin: p.origin,
        clamped: p.clamped,
        clampedHint: p.clampedHint,
        egressBadge: egressBadgeFor('intake_coarse_screening'),
      }
    })(),
    (() => {
      const p = provOf('service.ingress.guard.burst_limit_per_10m')
      return {
        id: 'guard-burst',
        name: '10 分钟提交限流上限',
        desc: '非可信账号 10 分钟内超出此条数即触发隔离标签。',
        lSys: <span className="dt-hint">必须 ≥ 1</span>,
        lOrg: <div className="dt-policy-tier-stack">
          <div className="dt-policy-tier-row dt-policy-tier-floor">
            <span className="dt-policy-tier-tag">硬上限</span>
            <input type="number" min={1} max={1000} placeholder="不限" value={orgForm.maxBurst} disabled={orgDisabled}
              onChange={e => setOrgForm(f => ({ ...f, maxBurst: e.target.value }))} style={{ width: '68px' }} />
          </div>
          <div className="dt-policy-tier-row dt-policy-tier-fallback">
            <span className="dt-policy-tier-tag">兜底默认</span>
            <input type="number" min={1} max={500} value={orgForm.defGuardBurst} disabled={orgDisabled}
              onChange={e => setOrgForm(f => ({ ...f, defGuardBurst: e.target.value }))} style={{ width: '68px' }} />
          </div>
        </div>,
        lRepo: repoReadCell(
          'service.ingress.guard.burst_limit_per_10m',
          `${guardBurst} 条 / 10m`,
          <input type="number" min={1} max={500} value={guardBurst} disabled={repoDisabled} onChange={e => setGuardBurst(e.target.value)} style={{ width: '86px' }} />,
        ),
        effectiveValue: `${effective.service.ingress?.guard?.burstLimitPer10m ?? 10} 条 / 10m`,
        origin: p.origin,
        clamped: p.clamped,
        clampedHint: p.clampedHint,
      }
    })(),
    {
      id: 'guard-roster',
      name: '风控免检可信名册',
      desc: '命中维护者 / OWNERS 名册的账号免受限流隔离。',
      lSys: <span className="dt-hint">—</span>,
      lOrg: <div className="dt-policy-tier-row dt-policy-tier-fallback">
        <span className="dt-policy-tier-tag">兜底默认</span>
        <select value={orgForm.defGuardRoster} disabled={orgDisabled}
          onChange={e => setOrgForm(f => ({ ...f, defGuardRoster: e.target.value as 'none' | 'maintainers' | 'owners' | 'either' }))}>
          <option value="either">either（任一）</option><option value="maintainers">maintainers</option><option value="owners">owners</option><option value="none">none</option>
        </select>
      </div>,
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
      name: '自动化上限与维护者配额',
      desc: '硬底线限制全社区最高外发级别；单维护者待审超额自动降级。',
      lSys: <span className="dt-tag" data-tone="danger">熔断仅单向降级</span>,
      lOrg: <div className="dt-policy-tier-stack">
        <div className="dt-policy-tier-row dt-policy-tier-floor">
          <span className="dt-policy-tier-tag">硬上限</span>
          <select value={orgForm.maxEgressMode} disabled={orgDisabled}
            onChange={e => setOrgForm(f => ({ ...f, maxEgressMode: e.target.value as '' | EgressMode }))}>
            <option value="">不限</option><option value="off">off</option><option value="shadow">shadow</option><option value="draft">draft</option><option value="auto">auto</option>
          </select>
        </div>
        <div className="dt-policy-tier-row dt-policy-tier-fallback">
          <span className="dt-policy-tier-tag">兜底配额</span>
          <input type="number" min={1} max={100} value={orgForm.defMaxPending} disabled={orgDisabled}
            onChange={e => setOrgForm(f => ({ ...f, defMaxPending: e.target.value }))} style={{ width: '64px' }} />
        </div>
      </div>,
      lRepo: repoReadCell(
        'service.egress.attention.max_pending_per_maintainer',
        `配额 ${maxPending}`,
        <label>配额: <input type="number" min={1} max={100} value={maxPending} disabled={repoDisabled} onChange={e => setMaxPending(e.target.value)} style={{ width: '68px' }} /></label>,
      ),
      effectiveValue: `上限 ${orgFloor?.maxEgressMode ?? '不限'} · 配额 ${effective.service.egress?.attention?.maxPendingPerMaintainer ?? 5}`,
      origin: orgFloor?.maxEgressMode ? 'l-org' : originOf('service.egress.attention.max_pending_per_maintainer'),
    },
    ...SCENARIO_META.map(sc => {
      const field = `service.egress.scenarios.${sc.id}`
      const p = provOf(field)
      const liveMode = effective.service.egress?.scenarios?.[sc.id] ?? 'shadow'
      const tripped = effective.activeCircuits.find(c => c.targetKey === `scenario:${sc.id}`)
      return {
        id: `egress-${sc.id}`,
        name: sc.title,
        desc: sc.desc,
        lSys: <span className="dt-hint">经外发门禁</span>,
        lOrg: <div className="dt-policy-tier-row dt-policy-tier-fallback">
          <span className="dt-policy-tier-tag">兜底默认</span>
          <select value={orgForm.defScenarios[sc.id] ?? ''} disabled={orgDisabled}
            onChange={e => setOrgForm(f => ({ ...f, defScenarios: { ...f.defScenarios, [sc.id]: e.target.value as '' | EgressMode } }))}>
            <option value="">内置 (shadow)</option>
            <option value="off">off（关闭）</option>
            <option value="shadow">shadow（影子）</option>
            <option value="draft">draft（草稿）</option>
            <option value="auto">auto（自动）</option>
          </select>
        </div>,
        lRepo: repoReadCell(
          field,
          EGRESS_LABELS[scenarios[sc.id] ?? liveMode],
          <select value={scenarios[sc.id] ?? liveMode} disabled={repoDisabled}
            onChange={e => setScenarios(prev => ({ ...prev, [sc.id]: e.target.value as EgressMode }))}>
            <option value="off">off（关闭）</option><option value="shadow">shadow（影子）</option><option value="draft">draft（草稿）</option><option value="auto">auto（自动）</option>
          </select>,
        ),
        effectiveValue: tripped ? `${EGRESS_LABELS[tripped.cappedMode]}（已熔断）` : EGRESS_LABELS[liveMode],
        origin: tripped ? 'circuit' : p.origin,
        clamped: Boolean(tripped) || p.clamped,
        clampedHint: tripped ? `熔断原因：${tripped.reason}` : p.clampedHint,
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
  // Layer 2 Groups for Business Policies (9-Node Community Governance Pipeline)
  // L-Org column edits community fallback defaults (`defaults.business.*`) & floors
  // ============================================================================
  const tierBadgeOf = (fields: readonly string[], hardFloor = false): { label: string; tone: 'danger' | 'warning' | 'info' | 'neutral' } => {
    if (fields.some(f => originOf(f) === 'l-sys')) return { label: '红线', tone: 'danger' }
    if (fields.some(f => compOf(f)?.clamped)) return { label: '底线锁定', tone: 'warning' }
    if (fields.some(f => originOf(f) === 'l-repo-yaml')) return { label: 'YAML', tone: 'info' }
    if (hardFloor) return { label: '底线', tone: 'warning' }
    return { label: '兜底', tone: 'neutral' }
  }

  const dedupRows: MatrixRow[] = effective ? [
    (() => {
      const fields = ['business.dedup.enabled', 'business.dedup.similarity_threshold'] as const
      const p = provOf(fields)
      return {
        id: 'biz-dedup',
        name: '历史根因去重识别',
        desc: '检索历史 Issue/PR，命中同根重复单时关联原单并止损。',
        lSys: <span className="dt-hint">—</span>,
        lOrg: <div className="dt-policy-tier-row dt-policy-tier-fallback">
          <span className="dt-policy-tier-tag">兜底默认</span>
          <label><input type="checkbox" checked={orgForm.defDedupEnabled} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defDedupEnabled: e.target.checked }))} /> 开启</label>
          <label>阈值:<input type="number" step="0.01" min={0.1} max={1} value={orgForm.defDedupThreshold} disabled={orgDisabled}
            onChange={e => setOrgForm(f => ({ ...f, defDedupThreshold: e.target.value }))} style={{ width: '64px' }} /></label>
        </div>,
        lRepo: repoReadCell(
          fields,
          dedupEnabled ? `开启（阈值 ${dedupThreshold}）` : '关闭',
          <div className="dt-actions">
            <label><input type="checkbox" checked={dedupEnabled} disabled={repoDisabled} onChange={e => setDedupEnabled(e.target.checked)} /> 开启</label>
            <label>阈值: <input type="number" step="0.01" min={0.1} max={1} value={dedupThreshold} disabled={repoDisabled} onChange={e => setDedupThreshold(e.target.value)} style={{ width: '70px' }} /></label>
          </div>,
        ),
        effectiveValue: effective.business.dedup?.enabled ? `开启（阈值 ${effective.business.dedup.similarityThreshold}）` : '关闭',
        origin: p.origin,
        clamped: p.clamped,
        clampedHint: p.clampedHint,
        egressBadge: egressBadgeFor('issue_root_cause_dedup'),
      }
    })(),
  ] : []

  const checkRows: MatrixRow[] = effective ? [
    (() => {
      const p = provOf('business.issue.check.enabled')
      return {
        id: 'biz-issue-check',
        name: 'Issue 模板规范检查',
        desc: '校验复现步骤与环境信息，缺失时贴标引导补充。',
        lSys: <span className="dt-hint">—</span>,
        lOrg: <div className="dt-policy-tier-row dt-policy-tier-fallback">
          <span className="dt-policy-tier-tag">兜底默认</span>
          <label><input type="checkbox" checked={orgForm.defIssueCheckEnabled} disabled={orgDisabled}
            onChange={e => setOrgForm(f => ({ ...f, defIssueCheckEnabled: e.target.checked }))} /> 开启</label>
        </div>,
        lRepo: repoReadCell(
          'business.issue.check.enabled',
          checkEnabled ? '开启' : '关闭',
          <label><input type="checkbox" checked={checkEnabled} disabled={repoDisabled} onChange={e => setCheckEnabled(e.target.checked)} /> 开启</label>,
        ),
        effectiveValue: effective.business.issue?.check?.enabled ? '开启' : '关闭',
        origin: p.origin,
        clamped: p.clamped,
        clampedHint: p.clampedHint,
        egressBadge: egressBadgeFor('issue_missing_info'),
      }
    })(),
    (() => {
      const p = provOf('business.pr_check.enabled')
      return {
        id: 'biz-pr-check',
        name: 'PR 预检（冲突 / 关联单）',
        desc: '进入代码评审前校验 PR 关联单、冲突与描述规范。',
        lSys: <span className="dt-hint">—</span>,
        lOrg: <div className="dt-policy-tier-row dt-policy-tier-fallback">
          <span className="dt-policy-tier-tag">兜底默认</span>
          <label><input type="checkbox" checked={orgForm.defPrCheckEnabled} disabled={orgDisabled}
            onChange={e => setOrgForm(f => ({ ...f, defPrCheckEnabled: e.target.checked }))} /> 开启</label>
        </div>,
        lRepo: repoReadCell(
          'business.pr_check.enabled',
          prCheckEnabled ? '开启' : '关闭',
          <label><input type="checkbox" checked={prCheckEnabled} disabled={repoDisabled} onChange={e => setPrCheckEnabled(e.target.checked)} /> 开启</label>,
        ),
        effectiveValue: effective.business.prCheck?.enabled ? '开启' : '关闭',
        origin: p.origin,
        clamped: p.clamped,
        clampedHint: p.clampedHint,
        egressBadge: egressBadgeFor('pr_incremental_review'),
      }
    })(),
  ] : []

  const verifyRows: MatrixRow[] = effective ? [
    (() => {
      const fields = ['business.issue.auto_responder.verify_validity', 'business.issue.auto_responder.source_attribution'] as const
      const p = provOf(fields)
      return {
        id: 'biz-verify-validity',
        name: 'Issue 有效性验证与源码归因',
        desc: '只读核验问题是否有效/属于本仓，并定位源码根因。',
        lSys: <span className="dt-tag" data-tone="danger">只读源码 · 零写凭据</span>,
        lOrg: <div className="dt-policy-tier-row dt-policy-tier-fallback">
          <span className="dt-policy-tier-tag">兜底默认</span>
          <label><input type="checkbox" checked={orgForm.defVerifyValidity} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defVerifyValidity: e.target.checked }))} /> 验证</label>
          <label><input type="checkbox" checked={orgForm.defVerifyAttribution} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defVerifyAttribution: e.target.checked }))} /> 归因</label>
        </div>,
        lRepo: repoReadCell(
          fields,
          `验证=${verifyValidity ? '开' : '关'} · 归因=${verifyAttribution ? '开' : '关'}`,
          <div className="dt-actions">
            <label><input type="checkbox" checked={verifyValidity} disabled={repoDisabled} onChange={e => setVerifyValidity(e.target.checked)} /> 有效性验证</label>
            <label><input type="checkbox" checked={verifyAttribution} disabled={repoDisabled} onChange={e => setVerifyAttribution(e.target.checked)} /> 源码归因</label>
          </div>,
        ),
        effectiveValue: `验证=${effective.business.issue?.autoResponder?.verifyValidity ? '开' : '关'} · 归因=${effective.business.issue?.autoResponder?.sourceAttribution ? '开' : '关'}`,
        origin: p.origin,
        clamped: p.clamped,
        clampedHint: p.clampedHint,
        egressBadge: egressBadgeFor('issue_auto_response'),
      }
    })(),
  ] : []

  const triageRows: MatrixRow[] = effective ? [
    (() => {
      const p = provOf('business.issue.auto_responder.enabled')
      return {
        id: 'biz-auto-responder',
        name: 'Issue 自动答疑与首响',
        desc: '结合文档与历史单输出首响排查建议。',
        lSys: <span className="dt-hint">受外发门禁约束</span>,
        lOrg: <div className="dt-policy-tier-row dt-policy-tier-fallback">
          <span className="dt-policy-tier-tag">兜底默认</span>
          <label><input type="checkbox" checked={orgForm.defVerifyEnabled} disabled={orgDisabled}
            onChange={e => setOrgForm(f => ({ ...f, defVerifyEnabled: e.target.checked }))} /> 开启</label>
        </div>,
        lRepo: repoReadCell(
          'business.issue.auto_responder.enabled',
          verifyEnabled ? '开启' : '关闭',
          <label><input type="checkbox" checked={verifyEnabled} disabled={repoDisabled} onChange={e => setVerifyEnabled(e.target.checked)} /> 开启</label>,
        ),
        effectiveValue: effective.business.issue?.autoResponder?.enabled ? '开启' : '关闭',
        origin: p.origin,
        clamped: p.clamped,
        clampedHint: p.clampedHint,
        egressBadge: egressBadgeFor('issue_auto_response'),
      }
    })(),
    (() => {
      const p = provOf('business.issue.triage_label.enabled')
      return {
        id: 'biz-triage-label',
        name: 'Issue 智能分类打标',
        desc: '按语义自动贴分类标签（bug / feature / question 等）。',
        lSys: <span className="dt-hint">—</span>,
        lOrg: <div className="dt-policy-tier-row dt-policy-tier-fallback">
          <span className="dt-policy-tier-tag">兜底默认</span>
          <label><input type="checkbox" checked={orgForm.defTriageEnabled} disabled={orgDisabled}
            onChange={e => setOrgForm(f => ({ ...f, defTriageEnabled: e.target.checked }))} /> 开启</label>
        </div>,
        lRepo: repoReadCell(
          'business.issue.triage_label.enabled',
          triageEnabled ? '开启' : '关闭',
          <label><input type="checkbox" checked={triageEnabled} disabled={repoDisabled} onChange={e => setTriageEnabled(e.target.checked)} /> 开启</label>,
        ),
        effectiveValue: effective.business.issue?.triageLabel?.enabled ? '开启' : '关闭',
        origin: p.origin,
        clamped: p.clamped,
        clampedHint: p.clampedHint,
        egressBadge: egressBadgeFor('reviewer_recommendation'),
      }
    })(),
  ] : []

  const workflowRows: MatrixRow[] = effective ? [
    (() => {
      const fields = ['business.workflow.roster', 'business.workflow.pr_by_path', 'business.workflow.fallback_to_root'] as const
      const p = provOf(fields)
      return {
        id: 'biz-workflow-routing',
        name: '责任人路由与路径匹配',
        desc: '按变更路径从 OWNERS / MAINTAINERS 自动分派责任人。',
        lSys: <span className="dt-hint">仅采信受保护分支</span>,
        lOrg: <div className="dt-policy-tier-row dt-policy-tier-fallback">
          <span className="dt-policy-tier-tag">兜底默认</span>
          <select value={orgForm.defWfRoster} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defWfRoster: e.target.value as 'maintainers' | 'owners' | 'either' }))}>
            <option value="maintainers">maintainers</option><option value="owners">owners</option><option value="either">either</option>
          </select>
          <label><input type="checkbox" checked={orgForm.defWfPrByPath} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defWfPrByPath: e.target.checked }))} /> 按路径</label>
          <label><input type="checkbox" checked={orgForm.defWfFallbackRoot} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defWfFallbackRoot: e.target.checked }))} /> 根回退</label>
        </div>,
        lRepo: repoReadCell(
          fields,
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
        origin: p.origin,
        clamped: p.clamped,
        clampedHint: p.clampedHint,
        egressBadge: egressBadgeFor('reviewer_recommendation'),
      }
    })(),
    (() => {
      const p = provOf('business.workflow.require_ci_for_merge')
      return {
        id: 'biz-require-ci',
        name: 'PR 合入前强制 CI 通过',
        desc: '未通过必选 CI 的 PR 禁止通过 @合入 指令合入。',
        lSys: <span className="dt-tag" data-tone="danger">禁止 --admin 绕过</span>,
        lOrg: <div className="dt-policy-tier-stack">
          <div className="dt-policy-tier-row dt-policy-tier-floor">
            <span className="dt-policy-tier-tag">硬底线</span>
            <label><input type="checkbox" checked={orgForm.enforceRequireCiForMerge} disabled={orgDisabled}
              onChange={e => setOrgForm(f => ({ ...f, enforceRequireCiForMerge: e.target.checked }))} /> 全社区强制 CI</label>
          </div>
          <div className="dt-policy-tier-row dt-policy-tier-fallback">
            <span className="dt-policy-tier-tag">兜底默认</span>
            <label><input type="checkbox" checked={orgForm.defWfRequireCi} disabled={orgDisabled}
              onChange={e => setOrgForm(f => ({ ...f, defWfRequireCi: e.target.checked }))} /> 默认要求 CI</label>
          </div>
        </div>,
        lRepo: repoReadCell(
          'business.workflow.require_ci_for_merge',
          wfRequireCi ? '要求 CI 通过' : '可选',
          <label><input type="checkbox" checked={wfRequireCi} disabled={repoDisabled} onChange={e => setWfRequireCi(e.target.checked)} /> 要求 CI 通过</label>,
        ),
        effectiveValue: effective.business.workflow?.requireCiForMerge ? '强制通过' : '可选',
        origin: p.origin,
        clamped: p.clamped,
        clampedHint: p.clampedHint,
      }
    })(),
  ] : []

  const reviewRows: MatrixRow[] = effective ? [
    (() => {
      const fields = ['business.review.enabled', 'business.review.roster', 'business.review.max_files'] as const
      const p = provOf(fields)
      return {
        id: 'biz-review',
        name: 'PR 增量代码评审与上限',
        desc: 'PR 新建/更新时触发评审，限制单次最大文件数。',
        lSys: <span className="dt-hint">—</span>,
        lOrg: <div className="dt-policy-tier-row dt-policy-tier-fallback">
          <span className="dt-policy-tier-tag">兜底默认</span>
          <label><input type="checkbox" checked={orgForm.defRevEnabled} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defRevEnabled: e.target.checked }))} /> 开启</label>
          <label>上限:<input type="number" min={1} max={500} value={orgForm.defRevMaxFiles} disabled={orgDisabled}
            onChange={e => setOrgForm(f => ({ ...f, defRevMaxFiles: e.target.value }))} style={{ width: '62px' }} /></label>
        </div>,
        lRepo: repoReadCell(
          fields,
          revEnabled ? `开启（${revRoster} · ≤${revMaxFiles} 文件）` : '关闭',
          <div className="dt-actions">
            <label><input type="checkbox" checked={revEnabled} disabled={repoDisabled} onChange={e => setRevEnabled(e.target.checked)} /> 开启</label>
            <select value={revRoster} disabled={repoDisabled} onChange={e => setRevRoster(e.target.value as 'maintainers' | 'owners' | 'either')}>
              <option value="maintainers">maintainers</option><option value="owners">owners</option><option value="either">either</option>
            </select>
            <label>上限: <input type="number" min={1} max={500} value={revMaxFiles} disabled={repoDisabled} onChange={e => setRevMaxFiles(e.target.value)} style={{ width: '68px' }} /></label>
          </div>,
        ),
        effectiveValue: effective.business.review?.enabled ? `开启（≤${effective.business.review.maxFiles} 文件）` : '关闭',
        origin: p.origin,
        clamped: p.clamped,
        clampedHint: p.clampedHint,
        egressBadge: egressBadgeFor('pr_incremental_review'),
      }
    })(),
  ] : []

  const ciRows: MatrixRow[] = effective ? [
    (() => {
      const p = provOf('business.ci_doctor.enabled')
      return {
        id: 'biz-ci-doctor',
        name: 'CI 失败日志诊断（CI Doctor）',
        desc: '流水线失败时自动分析日志并匹配规则库输出修复建议。',
        lSys: <span className="dt-hint">—</span>,
        lOrg: <div className="dt-policy-tier-row dt-policy-tier-fallback">
          <span className="dt-policy-tier-tag">兜底默认</span>
          <label><input type="checkbox" checked={orgForm.defCiEnabled} disabled={orgDisabled}
            onChange={e => setOrgForm(f => ({ ...f, defCiEnabled: e.target.checked }))} /> 开启</label>
        </div>,
        lRepo: repoReadCell(
          'business.ci_doctor.enabled',
          ciEnabled ? '开启' : '关闭',
          <label><input type="checkbox" checked={ciEnabled} disabled={repoDisabled} onChange={e => setCiEnabled(e.target.checked)} /> 开启</label>,
        ),
        effectiveValue: effective.business.ciDoctor?.enabled ? '开启' : '关闭',
        origin: p.origin,
        clamped: p.clamped,
        clampedHint: p.clampedHint,
        egressBadge: egressBadgeFor('pr_ci_diagnosis'),
      }
    })(),
  ] : []

  const staleRows: MatrixRow[] = effective ? [
    (() => {
      const fields = ['business.stale.enabled', 'business.stale.days_before_stale', 'business.stale.days_before_close'] as const
      const p = provOf(fields)
      return {
        id: 'biz-stale',
        name: '沉寂单提醒与自动关闭',
        desc: '长期无互动的开放单先贴 stale 提醒，超期后自动关闭。',
        lSys: <span className="dt-hint">—</span>,
        lOrg: <div className="dt-policy-tier-row dt-policy-tier-fallback">
          <span className="dt-policy-tier-tag">兜底默认</span>
          <label><input type="checkbox" checked={orgForm.defStaleEnabled} disabled={orgDisabled} onChange={e => setOrgForm(f => ({ ...f, defStaleEnabled: e.target.checked }))} /> 开启</label>
          <label>提醒:<input type="number" min={7} max={365} value={orgForm.defStaleDays} disabled={orgDisabled}
            onChange={e => setOrgForm(f => ({ ...f, defStaleDays: e.target.value }))} style={{ width: '56px' }} /></label>
          <label>关闭:<input type="number" min={1} max={180} value={orgForm.defStaleCloseDays} disabled={orgDisabled}
            onChange={e => setOrgForm(f => ({ ...f, defStaleCloseDays: e.target.value }))} style={{ width: '56px' }} /></label>
        </div>,
        lRepo: repoReadCell(
          fields,
          staleEnabled ? `开启（${staleDays}d / +${staleCloseDays}d）` : '关闭',
          <div className="dt-actions">
            <label><input type="checkbox" checked={staleEnabled} disabled={repoDisabled} onChange={e => setStaleEnabled(e.target.checked)} /> 开启</label>
            <label>提醒天: <input type="number" min={7} max={365} value={staleDays} disabled={repoDisabled} onChange={e => setStaleDays(e.target.value)} style={{ width: '64px' }} /></label>
            <label>关闭天: <input type="number" min={1} max={180} value={staleCloseDays} disabled={repoDisabled} onChange={e => setStaleCloseDays(e.target.value)} style={{ width: '64px' }} /></label>
          </div>,
        ),
        effectiveValue: effective.business.stale?.enabled
          ? `开启（${effective.business.stale.daysBeforeStale}d / +${effective.business.stale.daysBeforeClose}d）`
          : '关闭',
        origin: p.origin,
        clamped: p.clamped,
        clampedHint: p.clampedHint,
        egressBadge: egressBadgeFor('stale_lifecycle'),
      }
    })(),
  ] : []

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
    { id: 'egress', label: '③ 外发自动化', enabled: effective.gate3Enforced, badge: tierBadgeOf(SCENARIO_META.map(s => `service.egress.scenarios.${s.id}`), Boolean(orgFloor?.maxEgressMode)) },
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
        <label title="开启后按 9 场景自动化等级拦截外发；关闭则仅记录不拦截">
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
          {t('policyCenterSaveCommunity')}{totalRepos > 1 ? `（广播 ${totalRepos} 仓）` : ''}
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
            {totalRepos > 1 ? t('policyCenterRefreshAll') : t('policyCenterRefresh')}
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
                {effective.gate3Enforced ? '严格拦截已启用' : '仅观察记录'}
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
      {renderControlPlaneBar()}
      {renderHierarchyLegend()}

      <div className="dt-pipeline-card">
        <div className="dt-head">
          <div className="dt-actions">
            <span className="dt-pipeline-heading">服务安全防线</span>
            <span className="dt-tag" data-tone="outline">{activeRepoLabel}</span>
            <button type="button" className={`dt-pill${!serviceGroup ? ' dt-pill-active' : ''}`} onClick={() => setServiceGroup(undefined)}>全部</button>
          </div>
          {isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-ghost" onClick={() => setRuleSubTab('yaml')}>
            {t('policyCenterOpenYamlTemplate')} →
          </button>}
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
    {/* SECTION 1 · RULE CONFIG: BUSINESS POLICIES -> 9-Node Pipeline         */}
    {/* ===================================================================== */}
    {effective && primarySection === 'rules' && ruleSubTab === 'business' && <section className="dt-form dt-block">
      {renderControlPlaneBar()}
      {renderHierarchyLegend()}

      <div className="dt-pipeline-card">
        <div className="dt-head">
          <div className="dt-actions">
            <span className="dt-pipeline-heading">{t('govPipelineTitle')}（已启用 {bizEnabledCount} / {bizAllNodes.length}）</span>
            <span className="dt-tag" data-tone="outline">{activeRepoLabel}</span>
            <button type="button" className={`dt-pill${!businessGroup ? ' dt-pill-active' : ''}`} onClick={() => setBusinessGroup(undefined)}>全部节点</button>
          </div>
          {isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-ghost" onClick={() => setRuleSubTab('yaml')}>
            {t('policyCenterOpenYamlTemplate')} →
          </button>}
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
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                service: { ingress: { guard: { enabled: guardEnabled, trust_roster: guardRoster, burst_limit_per_10m: Math.max(1, Number(guardBurst) || 10) } } },
              })}>{t('policyCenterSaveModule')}</button>}
          </div>
        </div>
        <PolicyComparisonTable rows={guardRows} />
      </div>}

      {(!businessGroup || businessGroup === 'dedup') && <div className="dt-section" data-policy-section="dedup">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageDedup')}</h4>
          <div className="dt-actions">
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                business: { dedup: { enabled: dedupEnabled, similarity_threshold: Math.min(1, Math.max(0.1, Number(dedupThreshold) || 0.78)) } },
              })}>{t('policyCenterSaveModule')}</button>}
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
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                business: { issue: { check: { enabled: checkEnabled } }, pr_check: { enabled: prCheckEnabled } },
              })}>{t('policyCenterSaveModule')}</button>}
          </div>
        </div>
        <PolicyComparisonTable rows={checkRows} />
      </div>}

      {(!businessGroup || businessGroup === 'verify') && <div className="dt-section" data-policy-section="verify">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageVerify')}（有效性验证 / 源码归因）</h4>
          <div className="dt-actions">
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                business: { issue: { auto_responder: { enabled: verifyEnabled, verify_validity: verifyValidity, source_attribution: verifyAttribution } } },
              })}>{t('policyCenterSaveModule')}</button>}
          </div>
        </div>
        <PolicyComparisonTable rows={verifyRows} />
      </div>}

      {(!businessGroup || businessGroup === 'triage') && <div className="dt-section" data-policy-section="triage">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageTriage')}（自动答疑 / 智能打标）</h4>
          <div className="dt-actions">
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                business: { issue: { auto_responder: { enabled: verifyEnabled }, triage_label: { enabled: triageEnabled } } },
              })}>{t('policyCenterSaveModule')}</button>}
          </div>
        </div>
        <PolicyComparisonTable rows={triageRows} />
      </div>}

      {(!businessGroup || businessGroup === 'workflow') && <div className="dt-section" data-policy-section="workflow">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageWorkflow')}（责任人路由 / 合入 CI 底线）</h4>
          <div className="dt-actions">
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                business: { workflow: { roster: wfRoster, pr_by_path: wfPrByPath, fallback_to_root: wfFallbackRoot, require_ci_for_merge: wfRequireCi } },
              })}>{t('policyCenterSaveModule')}</button>}
          </div>
        </div>
        <PolicyComparisonTable rows={workflowRows} />
      </div>}

      {(!businessGroup || businessGroup === 'review') && <div className="dt-section" data-policy-section="review">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageReview')}（PR 增量评审）</h4>
          <div className="dt-actions">
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                business: { review: { enabled: revEnabled, roster: revRoster, max_files: Math.max(1, Number(revMaxFiles) || 50) } },
              })}>{t('policyCenterSaveModule')}</button>}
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
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({ business: { ci_doctor: { enabled: ciEnabled } } })}>{t('policyCenterSaveModule')}</button>}
          </div>
        </div>
        <PolicyComparisonTable rows={ciRows} />
      </div>}

      {(!businessGroup || businessGroup === 'stale') && <div className="dt-section" data-policy-section="stale">
        <div className="dt-head">
          <h4 className="dt-section-title">{t('govStageStale')}（沉寂清理）</h4>
          <div className="dt-actions">
            {!isGitOpsMode && <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={repoDisabled}
              onClick={() => void saveModulePatch({
                business: { stale: { enabled: staleEnabled, days_before_stale: Math.max(7, Number(staleDays) || 60), days_before_close: Math.max(1, Number(staleCloseDays) || 14) } },
              })}>{t('policyCenterSaveModule')}</button>}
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
    {effective && primarySection === 'rules' && ruleSubTab === 'yaml' && (() => {
      const repoDiff = showYamlDiff ? computeLineDiff(effective.effectiveYaml, candidateYaml) : []
      return <>
        <section className="dt-form dt-block">
          <div className="dt-head">
            <h3 className="dt-block-title">{t('policyCenterCommunityYaml')}</h3>
            <span className="dt-tag" data-tone="warning">广播范围：{Math.max(1, totalRepos)} 仓</span>
          </div>
          <p className="dt-hint">维护 <code>locked_floors</code>（强制底线）与 <code>defaults</code>（无 YAML 兜底）；表单保存仅增量更新对应字段，不丢失自定义配置。</p>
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
            <h3 className="dt-block-title">{t('policyCenterYamlWorkbench')} — {activeRepoLabel}</h3>
            <div className="dt-actions">
              <span className="dt-hint">快照 <code>{effective.snapshot.snapshotId}</code></span>
              <button type="button" className="dt-btn dt-btn-sm dt-btn-ghost" onClick={() => {
                void navigator.clipboard?.writeText('.community-workflow/policy.yaml')
                setNotice('已复制文件路径：.community-workflow/policy.yaml')
              }}>复制路径</button>
            </div>
          </div>
          <p className="dt-hint">{t('policyCenterYamlHint')}</p>
          <textarea rows={16} className="dt-pre" style={{ width: '100%', boxSizing: 'border-box' }} value={candidateYaml}
            onChange={e => setCandidateYaml(e.target.value)} />
          <div className="dt-actions">
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy} onClick={validateYaml}>
              {t('policyCenterValidateYaml')}
            </button>
            <button type="button" className={`dt-btn dt-btn-sm ${showYamlDiff ? 'dt-btn-primary' : 'dt-btn-outline'}`}
              onClick={() => setShowYamlDiff(v => !v)}>
              {showYamlDiff ? '隐藏 Diff' : '对比生效 Diff'}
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
          {showYamlDiff && <div className="dt-section">
            {repoDiff.length === 0
              ? <p className="dt-hint">候选 YAML 与当前生效 YAML 无差异。</p>
              : <pre className="dt-policy-diff">{repoDiff.map((line, i) => (
                  <span key={i} className={line.kind === 'add' ? 'dt-policy-diff-add' : line.kind === 'del' ? 'dt-policy-diff-del' : 'dt-policy-diff-ctx'}>
                    {line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  '}{line.text}
                  </span>
                ))}</pre>}
          </div>}
          {validation && <div className="dt-section">
            <span className="dt-tag" data-tone={validation.valid ? 'success' : 'danger'}>{validation.valid ? '校验通过 (VALID)' : '校验未通过 (INVALID)'}</span>
            {validation.errors.length > 0 && <ul className="dt-list">{validation.errors.map((e, i) => <li key={i} className="dt-error">{e}</li>)}</ul>}
            {validation.warnings.length > 0 && <ul className="dt-list">{validation.warnings.map((w, i) => <li key={i} className="dt-hint">[{w.code}] {w.message}</li>)}</ul>}
          </div>}
        </section>
      </>
    })()}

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
