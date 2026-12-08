/**
 * Policy Center & Rule Inheritance Bar:
 * - `PolicyInheritanceBar`: rendered at the top of existing settings pages so each module clearly shows which
 *   Policy Engine rules it inherits/references (L-Sys / L-Org / L-Repo YAML / Panel) and offers one-click deep-link
 *   navigation into the exact section inside Policy Center.
 * - `PolicyCenterPage`: centralized 3-tier structured rule console (L-Sys Red-lines > L-Org Community Form/YAML >
 *   L-Repo 11 Structured Module Editors), 3-role RBAC simulator, dual-mode YAML workbench, circuits & draft approvals.
 */
import { useCallback, useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { usePanel } from './provider.tsx'
import { policyCenterRoute, settingsRoute, type SettingsGroup } from './route.ts'

type EffectiveData = ApiResponse<'GET policy/effective'>
type AuditData = ApiResponse<'GET policy/audit'>
type ValidateData = ApiResponse<'POST policy/validate'>
type RbacSimData = ApiResponse<'POST policy/simulate-rbac'>
type EgressMode = 'off' | 'shadow' | 'draft' | 'auto'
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
  | 'rbac' | 'guard' | 'egress' | 'dedup' | 'check' | 'verify' | 'triage' | 'workflow' | 'review' | 'ci' | 'stale'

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

const SCENARIO_LIST: readonly ScenarioKey[] = [
  'issue_missing_info', 'issue_root_cause_dedup', 'issue_auto_response',
  'pr_competing_selection', 'pr_ci_diagnosis', 'pr_incremental_review',
  'reviewer_recommendation', 'intake_coarse_screening', 'stale_lifecycle',
]

const SIM_ACTIONS: readonly PolicyAction[] = [
  'issue.explain', 'issue.design', 'issue.code', 'issue.close',
  'pull.explain', 'pull.code', 'pull.merge', 'pull.close',
  'governance.takeover', 'governance.circuit_reset', 'governance.draft_approve', 'governance.guard_override',
]

const ORIGIN_META: Record<string, { label: string; tone: 'danger' | 'warning' | 'info' | 'neutral' }> = {
  'l-sys': { label: 'L-Sys 红线', tone: 'danger' },
  'l-org': { label: 'L-Org 社区', tone: 'warning' },
  'l-repo-yaml': { label: 'L-Repo YAML', tone: 'info' },
  panel: { label: 'Panel 面板', tone: 'neutral' },
  circuit: { label: 'Circuit 熔断', tone: 'danger' },
}

const L_SYS_REDLINES: readonly { code: string; domain: string; desc: string }[] = [
  { code: 'L-SYS-SANDBOX-01', domain: 'service.egress', desc: '分析插件与执行沙箱零平台写凭据；所有外发必须经 Gate ③ 统一网关' },
  { code: 'L-SYS-RBAC-01', domain: 'service.rbac', desc: '外部 PR 作者永不可自合入；候补 Committer 仅非绑定陪审不可代码写/合入' },
  { code: 'L-SYS-INFERRED-01', domain: 'service.rbac', desc: '非显式委派（inferred）与 Bot 账号永不可获得分支写、合入或关单权限' },
  { code: 'L-SYS-BASELINE-01', domain: 'service.ingress', desc: '策略与名册仅从受保护分支基线读取，严禁加载未合入 PR 分支配置' },
  { code: 'L-SYS-SSRF-01', domain: 'service.rbac', desc: '跨仓名册路径（owner/repo:path@ref）严格受社区级 L-Org 白名单约束' },
  { code: 'L-SYS-CIRCUIT-01', domain: 'service.egress', desc: '运行期熔断仅允许单向向安全侧降级（auto → draft → shadow → off），禁止自动升级' },
  { code: 'L-SYS-TOOL-GUARD-01', domain: 'ctx.tools.guard', desc: 'DSH 单调工具守卫强制拦截强推保护分支、--admin 绕过、擅改策略/名册文件、凭据外传与接管期写操作' },
]

function filterSectionProvenance(
  provenance: Readonly<Record<string, string>>,
  prefixes: readonly string[],
): [string, string][] {
  return Object.entries(provenance).filter(([k]) => prefixes.some(p => k.startsWith(p)))
}

function splitCsv(text: string): string[] {
  return text.split(/[\n,]/).map(s => s.trim()).filter(Boolean)
}

function buildCommunityYamlFromForm(form: {
  communityName: string
  allowedRepos: string
  lockedAdmins: string
  maxEgressMode: '' | EgressMode
  maxBurst: string
  requireCiForMerge: boolean
  enforceGuardEnabled: boolean
}): string {
  const repos = splitCsv(form.allowedRepos)
  const admins = splitCsv(form.lockedAdmins)
  const burst = Number(form.maxBurst)
  const lines = [
    '# ============================================================================',
    '# community-policy.yaml — Community-Level Policy Baseline (L-Org · v2)',
    '# ============================================================================',
    'version: 2',
    'kind: CommunityPolicy',
    `community_name: ${form.communityName.trim() || 'default-community'}`,
    ...(repos.length ? ['allowed_roster_repos:', ...repos.map(r => `  - ${r}`)] : []),
    'locked_floors:',
    '  floor_plugins:',
    '    - intake-guard',
    ...(form.maxEgressMode ? [`  max_egress_mode: ${form.maxEgressMode}`] : []),
    ...(Number.isFinite(burst) && burst >= 1 ? [`  max_burst_limit_per_10m: ${Math.round(burst)}`] : []),
    `  require_ci_for_merge: ${form.requireCiForMerge}`,
    `  enforce_guard_enabled: ${form.enforceGuardEnabled}`,
    ...(admins.length ? ['  locked_admins:', ...admins.map(a => `    - ${a}`)] : []),
    '',
  ]
  return lines.join('\n')
}

/**
 * Compact inheritance & deep-link bar placed at the top of existing settings pages.
 * Keeps all original settings forms intact while showing live Policy Engine rule inheritance and offering
 * one-click jump directly to the corresponding section inside Policy Center.
 */
export function PolicyInheritanceBar({ group }: { group: SettingsGroup }) {
  const { call, navigate, t } = usePanel()
  const [effective, setEffective] = useState<EffectiveData>()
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

  const entries = effective ? filterSectionProvenance(effective.provenance, meta.prefixes) : []
  const origins = [...new Set(entries.map(([, o]) => o))]
  const moduleComparisons = effective?.fieldComparisons?.filter(c => c.module === meta.id) ?? []
  const clampedCount = moduleComparisons.filter(c => c.clamped).length
  const hasClamped = clampedCount > 0 || origins.includes('l-sys') || origins.includes('l-org')
  const isStrict = effective?.sourceMode === 'repo-strict'

  return <div className="dt-banner dt-policy-ref" role="region" aria-label={t('policyRefPrefix')}>
    <div className="dt-policy-ref-main">
      <div className="dt-policy-ref-head">
        <span className="dt-tag" data-tone={meta.kind === 'service' ? 'info' : 'neutral'}>
          {t(`policySection.${meta.id}`)}
        </span>
        {effective && <span className="dt-tag" data-tone={isStrict ? 'warning' : 'outline'}>
          {t('policyRefModeLabel')}: {effective.sourceMode} · Rev #{effective.revision}
        </span>}
        {clampedCount > 0 && <span className="dt-tag" data-tone="warning">
          {t('policyCenterFieldClamped')}: {clampedCount}
        </span>}
        {origins.map(origin => {
          const badge = ORIGIN_META[origin] ?? { label: origin, tone: 'neutral' as const }
          return <span key={origin} className="dt-tag" data-tone={badge.tone}>{badge.label}</span>
        })}
      </div>
      {isStrict && <div className="dt-hint">{t('policyRefReadOnlyHint')}</div>}
      {!isStrict && hasClamped && <div className="dt-hint">{t('policyRefClampedHint')}</div>}
    </div>
    <button
      type="button"
      className="dt-btn dt-btn-sm dt-btn-outline"
      onClick={() => navigate(policyCenterRoute(meta.id))}
    >
      {t('policyRefJump')} →
    </button>
  </div>
}

type CenterTab = 'layers' | 'rbac' | 'yaml' | 'runtime'

function parseInitialFocus(tabParam: string | undefined): { tab: CenterTab; section?: PolicyRuleSectionId } {
  if (!tabParam) return { tab: 'layers' }
  if (tabParam === 'layers' || tabParam === 'rbac' || tabParam === 'yaml' || tabParam === 'runtime') {
    return { tab: tabParam, ...(tabParam === 'rbac' ? { section: 'rbac' as const } : {}) }
  }
  const matched = POLICY_RULE_SECTIONS.find(s => s.id === tabParam)
  if (matched) return { tab: 'layers', section: matched.id }
  return { tab: 'layers' }
}

/** Structured inline rule editor rendered inside each L-Repo module section of Policy Center. */
function RepoModuleQuickEditor({
  sectionId,
  effective,
  disabled,
  onSavePatch,
}: {
  sectionId: PolicyRuleSectionId
  effective: EffectiveData
  disabled: boolean
  onSavePatch: (patch: Record<string, unknown>) => Promise<void>
}) {
  const { t } = usePanel()
  const svc = effective.service
  const biz = effective.business

  // Local controlled drafts keyed per module
  const [admins, setAdmins] = useState((svc.rbac?.admins ?? []).join(', '))
  const [maintainers, setMaintainers] = useState((svc.rbac?.maintainers ?? []).join(', '))
  const [maintFile, setMaintFile] = useState(svc.rbac?.maintainersFile ?? 'MAINTAINERS')
  const [ownersFile, setOwnersFile] = useState(svc.rbac?.ownersFile ?? 'OWNERS')

  const [guardEnabled, setGuardEnabled] = useState(svc.ingress?.guard?.enabled ?? true)
  const [guardRoster, setGuardRoster] = useState<'none' | 'maintainers' | 'owners' | 'either'>(svc.ingress?.guard?.trustRoster ?? 'either')
  const [guardBurst, setGuardBurst] = useState(String(svc.ingress?.guard?.burstLimitPer10m ?? 10))

  const [scenarios, setScenarios] = useState<Record<string, EgressMode>>(() => ({ ...(svc.egress?.scenarios ?? {}) }))
  const [maxPending, setMaxPending] = useState(String(svc.egress?.attention?.maxPendingPerMaintainer ?? 5))

  const [wfRoster, setWfRoster] = useState<'maintainers' | 'owners' | 'either'>(biz.workflow?.roster ?? 'maintainers')
  const [wfRequireCi, setWfRequireCi] = useState(biz.workflow?.requireCiForMerge ?? true)
  const [wfPrByPath, setWfPrByPath] = useState(biz.workflow?.prByPath ?? true)
  const [wfFallbackRoot, setWfFallbackRoot] = useState(biz.workflow?.fallbackToRoot ?? true)

  const [revEnabled, setRevEnabled] = useState(biz.review?.enabled ?? true)
  const [revRoster, setRevRoster] = useState<'maintainers' | 'owners' | 'either'>(biz.review?.roster ?? 'owners')
  const [revMaxFiles, setRevMaxFiles] = useState(String(biz.review?.maxFiles ?? 50))

  const [staleEnabled, setStaleEnabled] = useState(biz.stale?.enabled ?? false)
  const [staleDays, setStaleDays] = useState(String(biz.stale?.daysBeforeStale ?? 60))
  const [staleCloseDays, setStaleCloseDays] = useState(String(biz.stale?.daysBeforeClose ?? 14))

  const [dedupEnabled, setDedupEnabled] = useState(biz.dedup?.enabled ?? true)
  const [dedupThreshold, setDedupThreshold] = useState(String(biz.dedup?.similarityThreshold ?? 0.78))

  const [checkEnabled, setCheckEnabled] = useState(biz.issue?.check?.enabled ?? true)
  const [prCheckEnabled, setPrCheckEnabled] = useState(biz.prCheck?.enabled ?? true)
  const [verifyEnabled, setVerifyEnabled] = useState(biz.issue?.autoResponder?.enabled ?? true)
  const [verifyValidity, setVerifyValidity] = useState(biz.issue?.autoResponder?.verifyValidity ?? false)
  const [triageEnabled, setTriageEnabled] = useState(biz.issue?.triageLabel?.enabled ?? true)
  const [ciEnabled, setCiEnabled] = useState(biz.ciDoctor?.enabled ?? true)

  useEffect(() => {
    setAdmins((svc.rbac?.admins ?? []).join(', '))
    setMaintainers((svc.rbac?.maintainers ?? []).join(', '))
    setMaintFile(svc.rbac?.maintainersFile ?? 'MAINTAINERS')
    setOwnersFile(svc.rbac?.ownersFile ?? 'OWNERS')
    setGuardEnabled(svc.ingress?.guard?.enabled ?? true)
    setGuardRoster(svc.ingress?.guard?.trustRoster ?? 'either')
    setGuardBurst(String(svc.ingress?.guard?.burstLimitPer10m ?? 10))
    setScenarios({ ...(svc.egress?.scenarios ?? {}) })
    setMaxPending(String(svc.egress?.attention?.maxPendingPerMaintainer ?? 5))
    setWfRoster(biz.workflow?.roster ?? 'maintainers')
    setWfRequireCi(biz.workflow?.requireCiForMerge ?? true)
    setWfPrByPath(biz.workflow?.prByPath ?? true)
    setWfFallbackRoot(biz.workflow?.fallbackToRoot ?? true)
    setRevEnabled(biz.review?.enabled ?? true)
    setRevRoster(biz.review?.roster ?? 'owners')
    setRevMaxFiles(String(biz.review?.maxFiles ?? 50))
    setStaleEnabled(biz.stale?.enabled ?? false)
    setStaleDays(String(biz.stale?.daysBeforeStale ?? 60))
    setStaleCloseDays(String(biz.stale?.daysBeforeClose ?? 14))
    setDedupEnabled(biz.dedup?.enabled ?? true)
    setDedupThreshold(String(biz.dedup?.similarityThreshold ?? 0.78))
    setCheckEnabled(biz.issue?.check?.enabled ?? true)
    setPrCheckEnabled(biz.prCheck?.enabled ?? true)
    setVerifyEnabled(biz.issue?.autoResponder?.enabled ?? true)
    setVerifyValidity(biz.issue?.autoResponder?.verifyValidity ?? false)
    setTriageEnabled(biz.issue?.triageLabel?.enabled ?? true)
    setCiEnabled(biz.ciDoctor?.enabled ?? true)
  }, [effective, svc, biz])

  const saveBtn = (patch: Record<string, unknown>) => (
    <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={disabled}
      onClick={() => void onSavePatch(patch)}>
      {t('policyCenterSaveModule')}
    </button>
  )

  switch (sectionId) {
    case 'rbac':
      return <div className="dt-actions">
        <label>Admins: <input type="text" value={admins} disabled={disabled} onChange={e => setAdmins(e.target.value)} /></label>
        <label>Maintainers: <input type="text" value={maintainers} disabled={disabled} onChange={e => setMaintainers(e.target.value)} /></label>
        <label>MAINTAINERS: <input type="text" value={maintFile} disabled={disabled} onChange={e => setMaintFile(e.target.value)} /></label>
        <label>OWNERS: <input type="text" value={ownersFile} disabled={disabled} onChange={e => setOwnersFile(e.target.value)} /></label>
        {saveBtn({
          service: {
            rbac: {
              admins: splitCsv(admins),
              maintainers: splitCsv(maintainers),
              ...(maintFile.trim() ? { maintainers_file: maintFile.trim() } : {}),
              ...(ownersFile.trim() ? { owners_file: ownersFile.trim() } : {}),
            },
          },
        })}
      </div>
    case 'guard':
      return <div className="dt-actions">
        <label><input type="checkbox" checked={guardEnabled} disabled={disabled} onChange={e => setGuardEnabled(e.target.checked)} /> Enabled</label>
        <label>Roster:{' '}
          <select value={guardRoster} disabled={disabled} onChange={e => setGuardRoster(e.target.value as 'none' | 'maintainers' | 'owners' | 'either')}>
            <option value="none">none</option><option value="maintainers">maintainers</option><option value="owners">owners</option><option value="either">either</option>
          </select>
        </label>
        <label>Burst/10m: <input type="number" min={1} max={1000} style={{ width: '72px' }} value={guardBurst} disabled={disabled} onChange={e => setGuardBurst(e.target.value)} /></label>
        {saveBtn({
          service: {
            ingress: {
              guard: {
                enabled: guardEnabled,
                trust_roster: guardRoster,
                burst_limit_per_10m: Math.max(1, Number(guardBurst) || 5),
              },
            },
          },
        })}
      </div>
    case 'egress':
      return <div className="dt-section">
        <dl className="dt-kv">
          {SCENARIO_LIST.map(sc => <div key={sc} style={{ display: 'contents' }}>
            <dt><code>{sc}</code></dt>
            <dd>
              <select value={scenarios[sc] ?? 'shadow'} disabled={disabled}
                onChange={e => setScenarios(prev => ({ ...prev, [sc]: e.target.value as EgressMode }))}>
                <option value="off">off</option><option value="shadow">shadow</option><option value="draft">draft</option><option value="auto">auto</option>
              </select>
            </dd>
          </div>)}
          <dt>max_pending_per_maintainer</dt>
          <dd><input type="number" min={1} max={100} style={{ width: '72px' }} value={maxPending} disabled={disabled} onChange={e => setMaxPending(e.target.value)} /></dd>
        </dl>
        <div className="dt-actions">
          {saveBtn({
            service: {
              egress: {
                scenarios,
                attention: { max_pending_per_maintainer: Math.max(1, Number(maxPending) || 5) },
              },
            },
          })}
        </div>
      </div>
    case 'workflow':
      return <div className="dt-actions">
        <label>Roster:{' '}
          <select value={wfRoster} disabled={disabled} onChange={e => setWfRoster(e.target.value as 'maintainers' | 'owners' | 'either')}>
            <option value="maintainers">maintainers</option><option value="owners">owners</option><option value="either">either</option>
          </select>
        </label>
        <label><input type="checkbox" checked={wfRequireCi} disabled={disabled} onChange={e => setWfRequireCi(e.target.checked)} /> require_ci_for_merge</label>
        <label><input type="checkbox" checked={wfPrByPath} disabled={disabled} onChange={e => setWfPrByPath(e.target.checked)} /> pr_by_path</label>
        <label><input type="checkbox" checked={wfFallbackRoot} disabled={disabled} onChange={e => setWfFallbackRoot(e.target.checked)} /> fallback_to_root</label>
        {saveBtn({
          business: {
            workflow: { roster: wfRoster, require_ci_for_merge: wfRequireCi, pr_by_path: wfPrByPath, fallback_to_root: wfFallbackRoot },
          },
        })}
      </div>
    case 'review':
      return <div className="dt-actions">
        <label><input type="checkbox" checked={revEnabled} disabled={disabled} onChange={e => setRevEnabled(e.target.checked)} /> Enabled</label>
        <label>Roster:{' '}
          <select value={revRoster} disabled={disabled} onChange={e => setRevRoster(e.target.value as 'maintainers' | 'owners' | 'either')}>
            <option value="maintainers">maintainers</option><option value="owners">owners</option><option value="either">either</option>
          </select>
        </label>
        <label>max_files: <input type="number" min={1} max={500} style={{ width: '72px' }} value={revMaxFiles} disabled={disabled} onChange={e => setRevMaxFiles(e.target.value)} /></label>
        {saveBtn({
          business: { review: { enabled: revEnabled, roster: revRoster, max_files: Math.max(1, Number(revMaxFiles) || 50) } },
        })}
      </div>
    case 'dedup':
      return <div className="dt-actions">
        <label><input type="checkbox" checked={dedupEnabled} disabled={disabled} onChange={e => setDedupEnabled(e.target.checked)} /> Enabled</label>
        <label>similarity_threshold: <input type="number" step="0.05" min={0} max={1} style={{ width: '72px' }} value={dedupThreshold} disabled={disabled} onChange={e => setDedupThreshold(e.target.value)} /></label>
        {saveBtn({ business: { dedup: { enabled: dedupEnabled, similarity_threshold: Math.min(1, Math.max(0, Number(dedupThreshold) || 0.78)) } } })}
      </div>
    case 'check':
      return <div className="dt-actions">
        <label><input type="checkbox" checked={checkEnabled} disabled={disabled} onChange={e => setCheckEnabled(e.target.checked)} /> issue_check</label>
        <label><input type="checkbox" checked={prCheckEnabled} disabled={disabled} onChange={e => setPrCheckEnabled(e.target.checked)} /> pr_check</label>
        {saveBtn({ business: { issue: { check: { enabled: checkEnabled } }, pr_check: { enabled: prCheckEnabled } } })}
      </div>
    case 'verify':
      return <div className="dt-actions">
        <label><input type="checkbox" checked={verifyEnabled} disabled={disabled} onChange={e => setVerifyEnabled(e.target.checked)} /> auto_responder</label>
        <label><input type="checkbox" checked={verifyValidity} disabled={disabled} onChange={e => setVerifyValidity(e.target.checked)} /> verify_validity</label>
        {saveBtn({ business: { issue: { auto_responder: { enabled: verifyEnabled, verify_validity: verifyValidity } } } })}
      </div>
    case 'triage':
      return <div className="dt-actions">
        <label><input type="checkbox" checked={triageEnabled} disabled={disabled} onChange={e => setTriageEnabled(e.target.checked)} /> triage_label</label>
        {saveBtn({ business: { issue: { triage_label: { enabled: triageEnabled } } } })}
      </div>
    case 'ci':
      return <div className="dt-actions">
        <label><input type="checkbox" checked={ciEnabled} disabled={disabled} onChange={e => setCiEnabled(e.target.checked)} /> ci_doctor</label>
        {saveBtn({ business: { ci_doctor: { enabled: ciEnabled } } })}
      </div>
    case 'stale':
      return <div className="dt-actions">
        <label><input type="checkbox" checked={staleEnabled} disabled={disabled} onChange={e => setStaleEnabled(e.target.checked)} /> Enabled</label>
        <label>stale_days: <input type="number" min={1} max={3650} style={{ width: '72px' }} value={staleDays} disabled={disabled} onChange={e => setStaleDays(e.target.value)} /></label>
        <label>close_days: <input type="number" min={1} max={365} style={{ width: '72px' }} value={staleCloseDays} disabled={disabled} onChange={e => setStaleCloseDays(e.target.value)} /></label>
        {saveBtn({
          business: { stale: { enabled: staleEnabled, days_before_stale: Math.max(1, Number(staleDays) || 60), days_before_close: Math.max(1, Number(staleCloseDays) || 14) } },
        })}
      </div>
  }
}

/** Centralized Policy Engine console supporting 3-tier structured rule management, deep-linked module sections, RBAC simulator, YAML workbench, and circuits/drafts. */
export function PolicyCenterPage({ focus }: { focus?: string }) {
  const { call, navigate, t } = usePanel()
  const initial = parseInitialFocus(focus)
  const [activeTab, setActiveTab] = useState<CenterTab>(initial.tab)
  const [focusedSection, setFocusedSection] = useState<PolicyRuleSectionId | undefined>(initial.section)
  const [orgEditMode, setOrgEditMode] = useState<'form' | 'yaml'>('form')

  const [effective, setEffective] = useState<EffectiveData>()
  const [audit, setAudit] = useState<AuditData>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')

  // Structured L-Org form fields synced with communityYaml
  const [orgName, setOrgName] = useState('default-community')
  const [orgAllowedRepos, setOrgAllowedRepos] = useState('cann/community')
  const [orgLockedAdmins, setOrgLockedAdmins] = useState('')
  const [orgMaxEgress, setOrgMaxEgress] = useState<'' | EgressMode>('')
  const [orgMaxBurst, setOrgMaxBurst] = useState('')
  const [orgRequireCi, setOrgRequireCi] = useState(false)
  const [orgEnforceGuard, setOrgEnforceGuard] = useState(true)
  const [communityYaml, setCommunityYaml] = useState('')

  // Dual-mode Repo YAML workbench
  const [candidateYaml, setCandidateYaml] = useState('')
  const [validation, setValidation] = useState<ValidateData>()

  // 3-role RBAC simulator
  const [simLogin, setSimLogin] = useState('')
  const [simAction, setSimAction] = useState<PolicyAction>('pull.merge')
  const [simAuthor, setSimAuthor] = useState('')
  const [simPaths, setSimPaths] = useState('')
  const [simQuarantined, setSimQuarantined] = useState(false)
  const [simResult, setSimResult] = useState<RbacSimData>()

  // Circuit emergency trip
  const [tripTarget, setTripTarget] = useState('scenario:issue_auto_response')
  const [tripMode, setTripMode] = useState<'draft' | 'shadow' | 'off'>('shadow')
  const [tripReason, setTripReason] = useState('')
  const [operatorLogin, setOperatorLogin] = useState('')

  useEffect(() => {
    const parsed = parseInitialFocus(focus)
    setActiveTab(parsed.tab)
    if (parsed.section) setFocusedSection(parsed.section)
  }, [focus])

  const hydrateOrgForm = (eff: EffectiveData) => {
    const ob = eff.orgBaseline
    if (!ob) return
    setOrgName(ob.communityName)
    setOrgAllowedRepos(ob.allowedRosterRepos.join(', '))
    setOrgLockedAdmins(ob.lockedFloors.lockedAdmins.join(', '))
    setOrgMaxEgress(ob.lockedFloors.maxEgressMode ?? '')
    setOrgMaxBurst(ob.lockedFloors.maxBurstLimitPer10m !== undefined ? String(ob.lockedFloors.maxBurstLimitPer10m) : '')
    setOrgRequireCi(Boolean(ob.lockedFloors.requireCiForMerge))
    setOrgEnforceGuard(ob.lockedFloors.enforceGuardEnabled ?? true)
  }

  const reload = useCallback(async () => {
    setError('')
    try {
      const [eff, aud] = await Promise.all([
        call('GET policy/effective'),
        call('GET policy/audit', { query: { limit: 20 } }),
      ])
      setEffective(eff)
      setAudit(aud)
      hydrateOrgForm(eff)
      setCandidateYaml(eff.effectiveYaml)
      setCommunityYaml(eff.communityYaml)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [call])

  useEffect(() => { void reload() }, [reload])

  const changeMode = async (patch: { sourceMode?: 'sa-panel' | 'hybrid' | 'repo-strict'; gate3Enforced?: boolean }) => {
    setBusy(true); setError(''); setNotice('')
    try {
      const next = await call('PUT policy/source-mode', {
        body: { ...patch, ...(effective ? { expectedRevision: effective.revision } : {}) },
      })
      setEffective(next)
      setCandidateYaml(next.effectiveYaml)
      setNotice(t('policyCenterSaved'))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('REVISION_CONFLICT')) {
        setError(t('policyCenterRevisionConflict'))
        await reload()
      } else {
        setError(msg)
      }
    } finally { setBusy(false) }
  }

  const refreshBaseline = async () => {
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('POST policy/refresh', { body: { force: true } })
      setEffective(res.effective)
      setCandidateYaml(res.effective.effectiveYaml)
      setNotice(res.usedFallback ? `LKG Fallback: ${res.error ?? ''}` : `${t('policyCenterRefreshed')} (${res.changedDomains.join(', ') || 'unchanged'})`)
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const validateYaml = async () => {
    setBusy(true); setError('')
    try {
      const res = await call('POST policy/validate', { body: { yaml: candidateYaml } })
      setValidation(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const applyYaml = async () => {
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('POST policy/apply-yaml', {
        body: {
          yaml: candidateYaml,
          operatorLogin: operatorLogin.trim() || 'panel-admin',
          ...(effective ? { expectedRevision: effective.revision } : {}),
        },
      })
      if (!res.ok) {
        if (res.errorCode === 'REVISION_CONFLICT') {
          setError(t('policyCenterRevisionConflict'))
          await reload()
        } else {
          setError(res.errors?.join('; ') ?? res.errorCode ?? 'Apply YAML failed')
        }
        return
      }
      setNotice(t('policyCenterYamlApplied'))
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const saveModulePatch = async (patch: Record<string, unknown>) => {
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('POST policy/apply-patch', {
        body: {
          patch,
          operatorLogin: operatorLogin.trim() || 'panel-admin',
          ...(effective ? { expectedRevision: effective.revision } : {}),
        },
      })
      if (!res.ok) {
        if (res.errorCode === 'REVISION_CONFLICT') {
          setError(t('policyCenterRevisionConflict'))
          await reload()
        } else {
          setError(res.errors?.join('; ') ?? res.errorCode ?? 'Save failed')
        }
        return
      }
      setNotice(t('policyCenterModuleSaved'))
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const saveCommunityYaml = async (explicitYaml?: string) => {
    const yamlToSave = explicitYaml ?? (orgEditMode === 'form'
      ? buildCommunityYamlFromForm({
          communityName: orgName,
          allowedRepos: orgAllowedRepos,
          lockedAdmins: orgLockedAdmins,
          maxEgressMode: orgMaxEgress,
          maxBurst: orgMaxBurst,
          requireCiForMerge: orgRequireCi,
          enforceGuardEnabled: orgEnforceGuard,
        })
      : communityYaml)
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('PUT policy/community', {
        body: { yaml: yamlToSave, ...(effective ? { expectedRevision: effective.revision } : {}) },
      })
      if (!res.ok) {
        if (res.errorCode === 'REVISION_CONFLICT') {
          setError(t('policyCenterRevisionConflict'))
          await reload()
        } else {
          setError(res.error ?? 'Invalid community-policy.yaml')
        }
        return
      }
      if (res.effective) {
        setEffective(res.effective)
        hydrateOrgForm(res.effective)
        setCommunityYaml(res.effective.communityYaml)
        setCandidateYaml(res.effective.effectiveYaml)
      }
      setNotice(t('policyCenterCommunitySaved'))
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const simulateRbac = async () => {
    if (!simLogin.trim()) return
    setBusy(true); setError('')
    try {
      const res = await call('POST policy/simulate-rbac', {
        body: {
          login: simLogin.trim(),
          action: simAction,
          ...(simAuthor.trim() ? { authorLogin: simAuthor.trim() } : {}),
          ...(simPaths.trim() ? { changedPaths: simPaths.split(',').map(s => s.trim()).filter(Boolean) } : {}),
          isQuarantined: simQuarantined,
        },
      })
      setSimResult(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const tripCircuit = async () => {
    if (!tripReason.trim()) return
    setBusy(true); setError(''); setNotice('')
    try {
      await call('POST policy/circuits/trip', {
        body: { targetKey: tripTarget as CircuitKey, targetMode: tripMode, reason: tripReason.trim() },
      })
      setTripReason('')
      setNotice(t('policyCenterCircuitTripped'))
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const resetCircuit = async (targetKey: string) => {
    const op = operatorLogin.trim() || 'panel-admin'
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('POST policy/circuits/reset', {
        body: { targetKey: targetKey as CircuitKey, operatorLogin: op, auditReason: 'Reset via Policy Center', forceBeforeCooldown: true },
      })
      if (!res.ok) setError(`Reset failed: ${res.errorCode}`)
      else { setNotice(t('policyCenterCircuitReset')); await reload() }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const resolveDraft = async (draftId: string, decision: 'approved' | 'rejected') => {
    const op = operatorLogin.trim() || 'panel-admin'
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('POST policy/drafts/:id/resolve', {
        id: draftId,
        body: { decision, operatorLogin: op },
      })
      if (!res.ok) setError(res.error ?? 'Draft resolution failed')
      else { setNotice(`Draft ${draftId}: ${decision}`); await reload() }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const pendingDrafts = audit?.drafts.filter(d => d.status === 'pending') ?? []
  const isStrict = effective?.sourceMode === 'repo-strict'
  const caps = new Set(effective?.access?.capabilities ?? [])
  const canEditOrg = !effective?.access || caps.has('policy.edit.org')
  const canEditRepo = !effective?.access || caps.has('policy.edit.repo')
  const canTripCircuit = !effective?.access || caps.has('policy.circuit.trip')
  const canResetCircuit = !effective?.access || caps.has('policy.circuit.reset')
  const canResolveDraft = !effective?.access || caps.has('policy.draft.resolve')

  return <div className="dt-section">
    <p className="dt-hint">{t('policyCenterIntro')}</p>
    {error && <div className="dt-banner dt-danger" role="alert">{error}</div>}
    {notice && <div className="dt-banner" role="status">{notice}</div>}

    {/* Header: Snapshot, Authority Mode & Sub-tab Switcher */}
    {effective && <section className="dt-form dt-block">
      <div className="dt-head">
        <div className="dt-head-title">
          <h3 className="dt-block-title">{t('policyCenterSnapshot')}</h3>
          <span className="dt-tag" data-tone="outline">{t('policyCenterRevision')} #{effective.revision}</span>
          {effective.access && <span className="dt-tag" data-tone={effective.access.owner || effective.access.role === 'admin' ? 'info' : 'neutral'}>
            {t('policyCenterOperatorRole')}: {effective.access.role}
          </span>}
        </div>
        <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canEditRepo} onClick={refreshBaseline}>
          {t('policyCenterRefresh')}
        </button>
      </div>
      <dl className="dt-kv">
        <dt>Repo</dt><dd><code>{effective.repoKey}</code></dd>
        <dt>Snapshot</dt><dd><code>{effective.snapshot.snapshotId}</code> · <code>{effective.snapshot.targetBranch}@{effective.snapshot.baselineCommitSha}</code></dd>
        <dt>{t('policyCenterSourceMode')}</dt>
        <dd className="dt-actions">
          <select value={effective.sourceMode} disabled={busy || !canEditOrg}
            onChange={e => void changeMode({ sourceMode: e.target.value as 'sa-panel' | 'hybrid' | 'repo-strict' })}>
            <option value="sa-panel">sa-panel（面板主导 · 表单与 YAML 均可直接生效）</option>
            <option value="hybrid">hybrid（仓库 policy.yaml 优先 + 面板补位）</option>
            <option value="repo-strict">repo-strict（受保护分支严格只读）</option>
          </select>
          <label>
            <input type="checkbox" checked={effective.gate3Enforced} disabled={busy || !canEditOrg}
              onChange={e => void changeMode({ gate3Enforced: e.target.checked })} />{' '}
            {t('policyCenterGate3Toggle')}
          </label>
        </dd>
      </dl>
      {effective.warnings.length > 0 && <ul className="dt-list">
        {effective.warnings.map((w, i) => <li key={i} className="dt-hint"><code>[{w.code}]</code> {w.message}</li>)}
      </ul>}
    </section>}

    <div className="dt-segmented" role="tablist" style={{ gridTemplateColumns: 'repeat(4, 1fr)', maxWidth: '100%' }}>
      {([
        ['layers', 'policyCenterTabLayers'],
        ['rbac', 'policyCenterTabRbac'],
        ['yaml', 'policyCenterTabYaml'],
        ['runtime', 'policyCenterTabRuntime'],
      ] as const).map(([id, labelKey]) => (
        <button key={id} type="button" role="tab" className="dt-segment" aria-selected={activeTab === id}
          onClick={() => setActiveTab(id)}>
          {t(labelKey)}
        </button>
      ))}
    </div>

    {/* TAB 1: Tiered Rules (L-Sys / L-Org / L-Repo structured module editors) */}
    {effective && activeTab === 'layers' && <>
      {/* Tier 1: L-Sys Red-lines */}
      <section className="dt-form dt-block">
        <h3 className="dt-block-title">{t('policyCenterTierSys')}</h3>
        <ul className="dt-list">
          {L_SYS_REDLINES.map(item => <li key={item.code} className="dt-row">
            <span className="dt-tag" data-tone="danger">{item.code}</span>
            <span className="dt-tag" data-tone="outline">{item.domain}</span>
            <span className="dt-hint">{item.desc}</span>
          </li>)}
        </ul>
      </section>

      {/* Tier 2: L-Org Community Baseline & Locked Floors (Form <-> YAML) */}
      <section className="dt-form dt-block">
        <div className="dt-head">
          <h3 className="dt-block-title">{t('policyCenterTierOrg')}</h3>
          <div className="dt-actions">
            <button type="button" className={`dt-pill${orgEditMode === 'form' ? ' dt-pill-active' : ''}`}
              onClick={() => setOrgEditMode('form')}>{t('policyCenterModeForm')}</button>
            <button type="button" className={`dt-pill${orgEditMode === 'yaml' ? ' dt-pill-active' : ''}`}
              onClick={() => {
                setCommunityYaml(buildCommunityYamlFromForm({
                  communityName: orgName, allowedRepos: orgAllowedRepos, lockedAdmins: orgLockedAdmins,
                  maxEgressMode: orgMaxEgress, maxBurst: orgMaxBurst, requireCiForMerge: orgRequireCi, enforceGuardEnabled: orgEnforceGuard,
                }))
                setOrgEditMode('yaml')
              }}>{t('policyCenterModeYaml')}</button>
          </div>
        </div>
        {orgEditMode === 'form' ? <dl className="dt-kv">
          <dt>community_name</dt>
          <dd><input type="text" value={orgName} disabled={busy} onChange={e => setOrgName(e.target.value)} /></dd>
          <dt>allowed_roster_repos</dt>
          <dd><input type="text" style={{ width: '100%' }} value={orgAllowedRepos} disabled={busy} onChange={e => setOrgAllowedRepos(e.target.value)} /></dd>
          <dt>locked_floors.locked_admins</dt>
          <dd><input type="text" style={{ width: '100%' }} placeholder="org-admin1, org-admin2" value={orgLockedAdmins} disabled={busy} onChange={e => setOrgLockedAdmins(e.target.value)} /></dd>
          <dt>locked_floors.max_egress_mode</dt>
          <dd>
            <select value={orgMaxEgress} disabled={busy} onChange={e => setOrgMaxEgress(e.target.value as '' | EgressMode)}>
              <option value="">(不限制)</option><option value="off">off</option><option value="shadow">shadow</option><option value="draft">draft</option><option value="auto">auto</option>
            </select>
          </dd>
          <dt>locked_floors.max_burst_limit_per_10m</dt>
          <dd><input type="number" min={1} max={1000} placeholder="不限制" style={{ width: '100px' }} value={orgMaxBurst} disabled={busy} onChange={e => setOrgMaxBurst(e.target.value)} /></dd>
          <dt>locked_floors.switches</dt>
          <dd className="dt-actions">
            <label><input type="checkbox" checked={orgEnforceGuard} disabled={busy} onChange={e => setOrgEnforceGuard(e.target.checked)} /> enforce_guard_enabled</label>
            <label><input type="checkbox" checked={orgRequireCi} disabled={busy} onChange={e => setOrgRequireCi(e.target.checked)} /> require_ci_for_merge</label>
          </dd>
        </dl> : <textarea rows={10} className="dt-pre" style={{ width: '100%', boxSizing: 'border-box' }} value={communityYaml}
          onChange={e => setCommunityYaml(e.target.value)} />}
        <div className="dt-actions">
          <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy || !canEditOrg} onClick={() => void saveCommunityYaml()}>
            {t('policyCenterSaveCommunity')}
          </button>
        </div>
      </section>

      {/* Tier 3: L-Repo Module Rule Sections (deep-linkable + structured quick editor) */}
      <section className="dt-form dt-block">
        <div className="dt-head">
          <h3 className="dt-block-title">{t('policyCenterTierRepo')}</h3>
          <div className="dt-actions">
            {POLICY_RULE_SECTIONS.map(sec => (
              <button key={sec.id} type="button"
                className={`dt-pill${focusedSection === sec.id ? ' dt-pill-active' : ''}`}
                onClick={() => setFocusedSection(prev => prev === sec.id ? undefined : sec.id)}>
                {sec.id}
              </button>
            ))}
          </div>
        </div>
        {isStrict && <div className="dt-banner">{t('policyRefReadOnlyHint')}</div>}
        <div className="dt-section">
          {POLICY_RULE_SECTIONS.filter(sec => !focusedSection || sec.id === focusedSection).map(sec => {
            const fields = filterSectionProvenance(effective.provenance, sec.prefixes)
            const isHighlighted = focusedSection === sec.id
            return <div key={sec.id} className={`dt-event${isHighlighted ? ' dt-highlight' : ''}`} data-policy-section={sec.id}>
              <div className="dt-head">
                <div className="dt-head-title">
                  <span className="dt-tag" data-tone={sec.kind === 'service' ? 'info' : 'neutral'}>
                    {sec.kind === 'service' ? 'Service' : 'Business'}
                  </span>
                  <strong>{t(`policySection.${sec.id}`)}</strong>
                </div>
                <div className="dt-actions">
                  {focusedSection && <button type="button" className="dt-btn dt-btn-sm dt-btn-ghost" onClick={() => setFocusedSection(undefined)}>
                    {t('policyCenterShowAll')}
                  </button>}
                  <button type="button" className="dt-btn dt-btn-sm dt-btn-outline"
                    onClick={() => navigate(settingsRoute(sec.settingsGroup), true)}>
                    {t('policyRefBackToSetting')} →
                  </button>
                </div>
              </div>
              <RepoModuleQuickEditor
                sectionId={sec.id}
                effective={effective}
                disabled={busy || isStrict || !canEditRepo}
                onSavePatch={saveModulePatch}
              />
              {(effective.fieldComparisons?.filter(c => c.module === sec.id) ?? []).length > 0 && <div className="dt-actions">
                {effective.fieldComparisons.filter(c => c.module === sec.id).slice(0, 6).map(comp => {
                  const badge = ORIGIN_META[comp.origin] ?? { label: comp.origin, tone: 'neutral' as const }
                  const fmt = (v: unknown) => Array.isArray(v) ? `[${v.join(',')}]` : String(v)
                  return <span key={comp.field} className="dt-tag" data-tone={comp.clamped ? 'warning' : badge.tone}>
                    {comp.field.split('.').slice(-1)[0]}: {fmt(comp.effective)} ({t('policyCenterFieldInherited')}={fmt(comp.inherited)}
                    {comp.override !== undefined ? ` / ${t('policyCenterFieldOverride')}=${fmt(comp.override)}` : ''}
                    {comp.clamped ? ` · ${t('policyCenterFieldClamped')}` : ''})
                  </span>
                })}
              </div>}
              {fields.length > 0 && <div className="dt-actions">
                {fields.slice(0, 8).map(([field, origin]) => {
                  const badge = ORIGIN_META[origin] ?? { label: origin, tone: 'neutral' as const }
                  return <span key={field} className="dt-tag" data-tone={badge.tone}>
                    {field.split('.').slice(-2).join('.')}: {badge.label}
                  </span>
                })}
              </div>}
            </div>
          })}
        </div>
      </section>
    </>}

    {/* TAB 2: 3-Role RBAC & Simulator */}
    {effective && activeTab === 'rbac' && <section className="dt-form dt-block">
      <h3 className="dt-block-title">{t('policyCenterRbacSim')}</h3>
      <dl className="dt-kv">
        <dt>Admins</dt><dd><code>{effective.service.rbac.admins.join(', ') || '(none)'}</code></dd>
        <dt>Maintainers</dt><dd><code>{effective.service.rbac.maintainers.join(', ') || '(from OWNERS/MAINTAINERS)'}</code></dd>
        <dt>Roster Files</dt><dd><code>{effective.service.rbac.ownersFiles.join(', ')}</code></dd>
      </dl>
      <div className="dt-actions">
        <input type="text" placeholder="账号 login" value={simLogin} onChange={e => setSimLogin(e.target.value)} />
        <select value={simAction} onChange={e => setSimAction(e.target.value as PolicyAction)}>
          {SIM_ACTIONS.map(a => <option key={a} value={a}>{a}</option>)}
        </select>
        <input type="text" placeholder="PR/Issue 作者 (可选)" value={simAuthor} onChange={e => setSimAuthor(e.target.value)} />
        <input type="text" placeholder="变更路径,逗号分隔 (可选)" value={simPaths} onChange={e => setSimPaths(e.target.value)} />
        <label><input type="checkbox" checked={simQuarantined} onChange={e => setSimQuarantined(e.target.checked)} /> Quarantined</label>
        <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy || !simLogin.trim()} onClick={simulateRbac}>
          {t('policyCenterSimulate')}
        </button>
      </div>
      {simResult && <dl className="dt-kv">
        <dt>Verdict</dt><dd><span className="dt-tag" data-tone={simResult.allowed ? 'success' : 'danger'}>{simResult.allowed ? 'ALLOW' : 'DENY'}</span></dd>
        <dt>Role</dt><dd><code>{simResult.role}</code></dd>
        <dt>Reason</dt><dd><code>{simResult.reasonCode}</code></dd>
        <dt>Required</dt><dd><code>{simResult.requiredRoles.join(', ')}</code></dd>
        <dt>Sources</dt><dd><code>{simResult.actorResolution.matchedSources.join(', ') || 'none'}</code></dd>
      </dl>}
    </section>}

    {/* TAB 3: Dual-Mode YAML Workbench */}
    {effective && activeTab === 'yaml' && <section className="dt-form dt-block">
      <h3 className="dt-block-title">{t('policyCenterYamlWorkbench')}</h3>
      <p className="dt-hint">{t('policyCenterYamlHint')}</p>
      <textarea rows={18} className="dt-pre" style={{ width: '100%', boxSizing: 'border-box' }} value={candidateYaml}
        onChange={e => setCandidateYaml(e.target.value)} />
      <div className="dt-actions">
        <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy} onClick={validateYaml}>
          {t('policyCenterValidateYaml')}
        </button>
        <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy || isStrict || !canEditRepo} onClick={applyYaml}>
          {t('policyCenterApplyYaml')}
        </button>
        <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => setCandidateYaml(effective.effectiveYaml)}>
          {t('policyCenterExportYaml')}
        </button>
      </div>
      {validation && <div className="dt-section">
        <span className="dt-tag" data-tone={validation.valid ? 'success' : 'danger'}>{validation.valid ? 'VALID' : 'INVALID'}</span>
        {validation.errors.length > 0 && <ul className="dt-list">{validation.errors.map((e, i) => <li key={i} className="dt-error">{e}</li>)}</ul>}
        {validation.warnings.length > 0 && <ul className="dt-list">{validation.warnings.map((w, i) => <li key={i} className="dt-hint">[{w.code}] {w.message}</li>)}</ul>}
      </div>}
    </section>}

    {/* TAB 4: Runtime Circuits, Draft Queue & Audit Ledger */}
    {effective && activeTab === 'runtime' && <section className="dt-form dt-block">
      <h3 className="dt-block-title">{t('policyCenterCircuitsAndDrafts')}</h3>
      <div className="dt-actions">
        <input type="text" placeholder="操作维护者账号 (用于复位/审批)" value={operatorLogin} onChange={e => setOperatorLogin(e.target.value)} />
        <input type="text" value={tripTarget} onChange={e => setTripTarget(e.target.value)} />
        <select value={tripMode} onChange={e => setTripMode(e.target.value as 'draft' | 'shadow' | 'off')}>
          <option value="draft">draft</option>
          <option value="shadow">shadow</option>
          <option value="off">off</option>
        </select>
        <input type="text" placeholder="紧急降级原因" value={tripReason} onChange={e => setTripReason(e.target.value)} />
        <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canTripCircuit || !tripReason.trim()} onClick={tripCircuit}>
          {t('policyCenterTripCircuit')}
        </button>
      </div>
      {effective.activeCircuits.length > 0 && <ul className="dt-list">
        {effective.activeCircuits.map(c => <li key={c.targetKey} className="dt-row">
          <code>{c.targetKey}</code> → <strong>{c.cappedMode}</strong> ({c.reason})
          <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canResetCircuit} onClick={() => void resetCircuit(c.targetKey)}>Reset</button>
        </li>)}
      </ul>}
      {pendingDrafts.length > 0 && <div className="dt-section">
        <h4 className="dt-section-title">Pending Gate ③ Drafts ({pendingDrafts.length})</h4>
        <ul className="dt-list">
          {pendingDrafts.map(d => <li key={d.draftId} className="dt-row">
            <code>{d.draftId}</code> [{d.kind}] {d.scenarioId ?? ''}
            <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy || !canResolveDraft} onClick={() => void resolveDraft(d.draftId, 'approved')}>Approve</button>
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !canResolveDraft} onClick={() => void resolveDraft(d.draftId, 'rejected')}>Reject</button>
          </li>)}
        </ul>
      </div>}
      {audit && <dl className="dt-kv">
        <dt>LKG Snapshots</dt><dd>{audit.snapshots.length}</dd>
        <dt>Shadow Ledger</dt><dd>{audit.shadows.length}</dd>
        <dt>Intercept Ledger</dt><dd>{audit.intercepts.length}</dd>
        <dt>Causal Traces</dt><dd>{audit.traces.length}</dd>
      </dl>}
    </section>}
  </div>
}
