/**
 * Policy Center & Rule Inheritance Bar:
 * - `PolicyInheritanceBar`: rendered at the top of existing settings pages so each module clearly shows which
 *   Policy Engine rules it inherits/references (L-Sys / L-Org / L-Repo YAML / Panel) and offers one-click deep-link
 *   navigation into the exact section inside Policy Center.
 * - `PolicyCenterPage`: centralized 3-tier rule management (L-Sys Red-lines > L-Org Community > L-Repo Modules),
 *   3-role RBAC simulator, dual-mode YAML workbench, runtime circuit breakers, and Gate ③ draft approvals.
 */
import { useCallback, useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { usePanel } from './provider.tsx'
import { settingsRoute, type SettingsGroup } from './route.ts'

type EffectiveData = ApiResponse<'GET policy/effective'>
type AuditData = ApiResponse<'GET policy/audit'>
type ValidateData = ApiResponse<'POST policy/validate'>
type RbacSimData = ApiResponse<'POST policy/simulate-rbac'>
type CircuitKey = `scenario:${'issue_missing_info' | 'issue_root_cause_dedup' | 'issue_auto_response' | 'pr_competing_selection' | 'pr_ci_diagnosis' | 'pr_incremental_review' | 'reviewer_recommendation' | 'intake_coarse_screening' | 'stale_lifecycle'}` | `plugin:${string}`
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

const L_SYS_REDLINES: readonly { code: string; desc: string }[] = [
  { code: 'L-SYS-SANDBOX-01', desc: '分析插件与执行沙箱零平台写凭据；所有外发必须经 Gate ③ 统一网关' },
  { code: 'L-SYS-RBAC-01', desc: '外部 PR 作者永不可自合入；候补 Committer 仅非绑定陪审不可代码写/合入' },
  { code: 'L-SYS-INFERRED-01', desc: '非显式委派（inferred）与 Bot 账号永不可获得分支写、合入或关单权限' },
  { code: 'L-SYS-BASELINE-01', desc: '策略与名册仅从受保护分支基线读取，严禁加载未合入 PR 分支配置' },
  { code: 'L-SYS-SSRF-01', desc: '跨仓名册路径（owner/repo:path@ref）严格受社区级 L-Org 白名单约束' },
  { code: 'L-SYS-CIRCUIT-01', desc: '运行期熔断仅允许单向向安全侧降级（auto → draft → shadow → off），禁止自动升级' },
]

function filterSectionProvenance(
  provenance: Readonly<Record<string, string>>,
  prefixes: readonly string[],
): [string, string][] {
  return Object.entries(provenance).filter(([k]) => prefixes.some(p => k.startsWith(p)))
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
  const hasClamped = origins.includes('l-sys') || origins.includes('l-org')
  const isStrict = effective?.sourceMode === 'repo-strict'

  return <div className="dt-banner dt-policy-ref" role="region" aria-label={t('policyRefPrefix')}>
    <div className="dt-policy-ref-main">
      <div className="dt-policy-ref-head">
        <span className="dt-tag" data-tone={meta.kind === 'service' ? 'info' : 'neutral'}>
          {t(`policySection.${meta.id}`)}
        </span>
        {effective && <span className="dt-tag" data-tone={isStrict ? 'warning' : 'outline'}>
          {t('policyRefModeLabel')}: {effective.sourceMode}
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
      onClick={() => navigate(settingsRoute('policy-center', { tab: meta.id }), true)}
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

/** Centralized Policy Engine console supporting 3-tier rule management, deep-linked module sections, RBAC simulator, YAML workbench, and circuits/drafts. */
export function PolicyCenterPage({ focus }: { focus?: string }) {
  const { call, navigate, t } = usePanel()
  const initial = parseInitialFocus(focus)
  const [activeTab, setActiveTab] = useState<CenterTab>(initial.tab)
  const [focusedSection, setFocusedSection] = useState<PolicyRuleSectionId | undefined>(initial.section)

  const [effective, setEffective] = useState<EffectiveData>()
  const [audit, setAudit] = useState<AuditData>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')

  // Dual-mode YAML & Community L-Org editors
  const [candidateYaml, setCandidateYaml] = useState('')
  const [validation, setValidation] = useState<ValidateData>()
  const [communityYaml, setCommunityYaml] = useState('')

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

  const reload = useCallback(async () => {
    setError('')
    try {
      const [eff, aud] = await Promise.all([
        call('GET policy/effective'),
        call('GET policy/audit', { query: { limit: 20 } }),
      ])
      setEffective(eff)
      setAudit(aud)
      setCandidateYaml(prev => prev || eff.effectiveYaml)
      setCommunityYaml(prev => prev || eff.communityYaml)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [call])

  useEffect(() => { void reload() }, [reload])

  const changeMode = async (patch: { sourceMode?: 'sa-panel' | 'hybrid' | 'repo-strict'; gate3Enforced?: boolean }) => {
    setBusy(true); setError(''); setNotice('')
    try {
      const next = await call('PUT policy/source-mode', { body: patch })
      setEffective(next)
      setNotice(t('policyCenterSaved'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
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

  const saveCommunityYaml = async () => {
    setBusy(true); setError(''); setNotice('')
    try {
      const res = await call('PUT policy/community', { body: { yaml: communityYaml } })
      if (!res.ok) { setError(res.error ?? 'Invalid community-policy.yaml'); return }
      if (res.effective) setEffective(res.effective)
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

  return <div className="dt-section">
    <p className="dt-hint">{t('policyCenterIntro')}</p>
    {error && <div className="dt-banner dt-danger" role="alert">{error}</div>}
    {notice && <div className="dt-banner" role="status">{notice}</div>}

    {/* Header: Snapshot, Authority Mode & Sub-tab Switcher */}
    {effective && <section className="dt-form dt-block">
      <div className="dt-head">
        <h3 className="dt-block-title">{t('policyCenterSnapshot')}</h3>
        <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy} onClick={refreshBaseline}>
          {t('policyCenterRefresh')}
        </button>
      </div>
      <dl className="dt-kv">
        <dt>Repo</dt><dd><code>{effective.repoKey}</code></dd>
        <dt>Snapshot</dt><dd><code>{effective.snapshot.snapshotId}</code> · <code>{effective.snapshot.targetBranch}@{effective.snapshot.baselineCommitSha}</code></dd>
        <dt>{t('policyCenterSourceMode')}</dt>
        <dd className="dt-actions">
          <select value={effective.sourceMode} disabled={busy}
            onChange={e => void changeMode({ sourceMode: e.target.value as 'sa-panel' | 'hybrid' | 'repo-strict' })}>
            <option value="sa-panel">sa-panel（面板主导 · 原有配置页可直接编辑）</option>
            <option value="hybrid">hybrid（仓库 policy.yaml 优先 + 面板补位）</option>
            <option value="repo-strict">repo-strict（受保护分支严格只读）</option>
          </select>
          <label>
            <input type="checkbox" checked={effective.gate3Enforced} disabled={busy}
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

    {/* TAB 1: Tiered Rules (L-Sys / L-Org / L-Repo module sections) */}
    {effective && activeTab === 'layers' && <>
      {/* Tier 1: L-Sys Red-lines */}
      <section className="dt-form dt-block">
        <h3 className="dt-block-title">{t('policyCenterTierSys')}</h3>
        <ul className="dt-list">
          {L_SYS_REDLINES.map(item => <li key={item.code} className="dt-row">
            <span className="dt-tag" data-tone="danger">{item.code}</span>
            <span className="dt-hint">{item.desc}</span>
          </li>)}
        </ul>
      </section>

      {/* Tier 2: L-Org Community Baseline & Locked Floors */}
      <section className="dt-form dt-block">
        <h3 className="dt-block-title">{t('policyCenterTierOrg')}</h3>
        <p className="dt-hint">{t('policyCenterCommunityYaml')}</p>
        <textarea rows={7} className="dt-pre" style={{ width: '100%', boxSizing: 'border-box' }} value={communityYaml}
          placeholder={'version: 2\ncommunity_name: my-community\nlocked_floors:\n  max_egress_mode: draft\n  max_burst_limit_per_10m: 5\n  enforce_guard_enabled: true'}
          onChange={e => setCommunityYaml(e.target.value)} />
        <div className="dt-actions">
          <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy} onClick={saveCommunityYaml}>
            {t('policyCenterSaveCommunity')}
          </button>
        </div>
      </section>

      {/* Tier 3: L-Repo Module Rule Sections (deep-linkable from every existing settings page) */}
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
              <dl className="dt-kv">
                {fields.slice(0, 12).map(([field, origin]) => {
                  const badge = ORIGIN_META[origin] ?? { label: origin, tone: 'neutral' as const }
                  return <div key={field} style={{ display: 'contents' }}>
                    <dt><code>{field}</code></dt>
                    <dd><span className="dt-tag" data-tone={badge.tone}>{badge.label}</span></dd>
                  </div>
                })}
              </dl>
            </div>
          })}
        </div>
      </section>
    </>}

    {/* TAB 2: 3-Role RBAC & Simulator */}
    {effective && activeTab === 'rbac' && <>
      <section className="dt-form dt-block">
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
      </section>
    </>}

    {/* TAB 3: Dual-Mode YAML Workbench */}
    {effective && activeTab === 'yaml' && <section className="dt-form dt-block">
      <h3 className="dt-block-title">{t('policyCenterYamlWorkbench')}</h3>
      <p className="dt-hint">{t('policyCenterYamlHint')}</p>
      <textarea rows={14} className="dt-pre" style={{ width: '100%', boxSizing: 'border-box' }} value={candidateYaml}
        onChange={e => setCandidateYaml(e.target.value)} />
      <div className="dt-actions">
        <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy} onClick={validateYaml}>
          {t('policyCenterValidateYaml')}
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
        <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy || !tripReason.trim()} onClick={tripCircuit}>
          {t('policyCenterTripCircuit')}
        </button>
      </div>
      {effective.activeCircuits.length > 0 && <ul className="dt-list">
        {effective.activeCircuits.map(c => <li key={c.targetKey} className="dt-row">
          <code>{c.targetKey}</code> → <strong>{c.cappedMode}</strong> ({c.reason})
          <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy} onClick={() => void resetCircuit(c.targetKey)}>Reset</button>
        </li>)}
      </ul>}
      {pendingDrafts.length > 0 && <div className="dt-section">
        <h4 className="dt-section-title">Pending Gate ③ Drafts ({pendingDrafts.length})</h4>
        <ul className="dt-list">
          {pendingDrafts.map(d => <li key={d.draftId} className="dt-row">
            <code>{d.draftId}</code> [{d.kind}] {d.scenarioId ?? ''}
            <button type="button" className="dt-btn dt-btn-sm dt-btn-primary" disabled={busy} onClick={() => void resolveDraft(d.draftId, 'approved')}>Approve</button>
            <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" disabled={busy} onClick={() => void resolveDraft(d.draftId, 'rejected')}>Reject</button>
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
