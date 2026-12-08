/** Policy Center panel: unified Service/Business rule snapshot, provenance badges, dual-mode YAML workbench, 3-role RBAC simulator, circuits, and draft approvals. */
import { useCallback, useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { usePanel } from './provider.tsx'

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

const SIM_ACTIONS: readonly PolicyAction[] = [
  'issue.explain', 'issue.design', 'issue.code', 'issue.close',
  'pull.explain', 'pull.code', 'pull.merge', 'pull.close',
  'governance.takeover', 'governance.circuit_reset', 'governance.draft_approve', 'governance.guard_override',
]

const ORIGIN_LABELS: Record<string, string> = {
  'l-sys': 'L-Sys 红线',
  'l-org': 'L-Org 社区',
  'l-repo-yaml': 'L-Repo YAML',
  panel: 'Panel 面板',
  circuit: 'Circuit 熔断',
}

export function PolicyCenterPage() {
  const { call, t } = usePanel()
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

  const provenanceRows = effective ? Object.entries(effective.provenance).slice(0, 30) : []
  const pendingDrafts = audit?.drafts.filter(d => d.status === 'pending') ?? []

  return <div className="dt-stack">
    <p className="dt-muted">{t('policyCenterIntro')}</p>
    {error && <div className="dt-banner dt-banner-error" role="alert">{error}</div>}
    {notice && <div className="dt-banner" role="status">{notice}</div>}

    {effective && <>
      {/* 1. Snapshot, Authority Mode & 6-Domain Hashes */}
      <section className="dt-card">
        <div className="dt-row-between">
          <h3>{t('policyCenterSnapshot')}</h3>
          <button type="button" className="dt-btn" disabled={busy} onClick={refreshBaseline}>{t('policyCenterRefresh')}</button>
        </div>
        <div className="dt-meta-grid">
          <div><strong>Repo</strong>: <code>{effective.repoKey}</code></div>
          <div><strong>Snapshot ID</strong>: <code>{effective.snapshot.snapshotId}</code></div>
          <div><strong>Baseline</strong>: <code>{effective.snapshot.targetBranch}@{effective.snapshot.baselineCommitSha}</code></div>
          <div><strong>Pending Drafts</strong>: <code>{effective.pendingDraftCount}</code></div>
        </div>
        <div className="dt-row" style={{ gap: '12px', marginTop: '10px', flexWrap: 'wrap' }}>
          <label>
            {t('policyCenterSourceMode')}:{' '}
            <select value={effective.sourceMode} disabled={busy}
              onChange={e => void changeMode({ sourceMode: e.target.value as 'sa-panel' | 'hybrid' | 'repo-strict' })}>
              <option value="sa-panel">sa-panel (面板主导)</option>
              <option value="hybrid">hybrid (仓库优先 + 面板补位)</option>
              <option value="repo-strict">repo-strict (受保护分支严格只读)</option>
            </select>
          </label>
          <label>
            <input type="checkbox" checked={effective.gate3Enforced} disabled={busy}
              onChange={e => void changeMode({ gate3Enforced: e.target.checked })} />{' '}
            {t('policyCenterGate3Toggle')}
          </label>
        </div>
        {effective.snapshot.domainsV2 && <div className="dt-meta-grid" style={{ marginTop: '10px' }}>
          <div><code>service.rbac</code>: {effective.snapshot.domainsV2.serviceRbac}</div>
          <div><code>service.ingress</code>: {effective.snapshot.domainsV2.serviceIngress}</div>
          <div><code>service.egress</code>: {effective.snapshot.domainsV2.serviceEgress}</div>
          <div><code>business.workflow</code>: {effective.snapshot.domainsV2.businessWorkflow}</div>
          <div><code>business.governance</code>: {effective.snapshot.domainsV2.businessGovernance}</div>
          <div><code>business.verification</code>: {effective.snapshot.domainsV2.businessVerification}</div>
        </div>}
        {effective.warnings.length > 0 && <ul className="dt-list" style={{ marginTop: '8px' }}>
          {effective.warnings.map((w, i) => <li key={i}><code>[{w.code}]</code> {w.message}</li>)}
        </ul>}
      </section>

      {/* 2. 3-Role RBAC Simulator */}
      <section className="dt-card">
        <h3>{t('policyCenterRbacSim')}</h3>
        <div className="dt-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
          <input type="text" placeholder="账号 login" value={simLogin} onChange={e => setSimLogin(e.target.value)} />
          <select value={simAction} onChange={e => setSimAction(e.target.value as PolicyAction)}>
            {SIM_ACTIONS.map(a => <option key={a} value={a}>{a}</option>)}
          </select>
          <input type="text" placeholder="PR/Issue 作者 (可选)" value={simAuthor} onChange={e => setSimAuthor(e.target.value)} />
          <input type="text" placeholder="变更路径,逗号分隔 (可选)" value={simPaths} onChange={e => setSimPaths(e.target.value)} />
          <label><input type="checkbox" checked={simQuarantined} onChange={e => setSimQuarantined(e.target.checked)} /> Quarantined</label>
          <button type="button" className="dt-btn" disabled={busy || !simLogin.trim()} onClick={simulateRbac}>{t('policyCenterSimulate')}</button>
        </div>
        {simResult && <div className="dt-meta-grid" style={{ marginTop: '10px' }}>
          <div><strong>Verdict</strong>: <code>{simResult.allowed ? 'ALLOW' : 'DENY'}</code></div>
          <div><strong>Role</strong>: <code>{simResult.role}</code></div>
          <div><strong>Reason</strong>: <code>{simResult.reasonCode}</code></div>
          <div><strong>Required</strong>: <code>{simResult.requiredRoles.join(', ')}</code></div>
          <div><strong>Sources</strong>: <code>{simResult.actorResolution.matchedSources.join(', ') || 'none'}</code></div>
        </div>}
      </section>

      {/* 3. Dual-Mode YAML Workbench (Validate / Export + Community L-Org) */}
      <section className="dt-card">
        <h3>{t('policyCenterYamlWorkbench')}</h3>
        <p className="dt-muted">{t('policyCenterYamlHint')}</p>
        <textarea rows={12} style={{ width: '100%', fontFamily: 'monospace' }} value={candidateYaml}
          onChange={e => setCandidateYaml(e.target.value)} />
        <div className="dt-row" style={{ gap: '8px', marginTop: '8px' }}>
          <button type="button" className="dt-btn" disabled={busy} onClick={validateYaml}>{t('policyCenterValidateYaml')}</button>
          <button type="button" className="dt-btn" onClick={() => setCandidateYaml(effective.effectiveYaml)}>{t('policyCenterExportYaml')}</button>
        </div>
        {validation && <div style={{ marginTop: '8px' }}>
          <strong>{validation.valid ? 'VALID' : 'INVALID'}</strong>
          {validation.errors.length > 0 && <ul className="dt-list">{validation.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>}
          {validation.warnings.length > 0 && <ul className="dt-list">{validation.warnings.map((w, i) => <li key={i}>[{w.code}] {w.message}</li>)}</ul>}
        </div>}

        <h4 style={{ marginTop: '16px' }}>{t('policyCenterCommunityYaml')}</h4>
        <textarea rows={8} style={{ width: '100%', fontFamily: 'monospace' }} value={communityYaml}
          placeholder={'version: 2\ncommunity_name: my-community\nlocked_floors:\n  max_egress_mode: draft\n  enforce_guard_enabled: true'}
          onChange={e => setCommunityYaml(e.target.value)} />
        <div className="dt-row" style={{ gap: '8px', marginTop: '8px' }}>
          <button type="button" className="dt-btn" disabled={busy} onClick={saveCommunityYaml}>{t('policyCenterSaveCommunity')}</button>
        </div>
      </section>

      {/* 4. Circuits & Draft Queue & Provenance */}
      <section className="dt-card">
        <h3>{t('policyCenterCircuitsAndDrafts')}</h3>
        <div className="dt-row" style={{ gap: '8px', flexWrap: 'wrap', marginBottom: '10px' }}>
          <input type="text" placeholder="操作维护者账号 (用于复位/审批)" value={operatorLogin} onChange={e => setOperatorLogin(e.target.value)} />
          <input type="text" value={tripTarget} onChange={e => setTripTarget(e.target.value)} />
          <select value={tripMode} onChange={e => setTripMode(e.target.value as 'draft' | 'shadow' | 'off')}>
            <option value="draft">draft</option>
            <option value="shadow">shadow</option>
            <option value="off">off</option>
          </select>
          <input type="text" placeholder="紧急降级原因" value={tripReason} onChange={e => setTripReason(e.target.value)} />
          <button type="button" className="dt-btn" disabled={busy || !tripReason.trim()} onClick={tripCircuit}>{t('policyCenterTripCircuit')}</button>
        </div>
        {effective.activeCircuits.length > 0 && <ul className="dt-list">
          {effective.activeCircuits.map(c => <li key={c.targetKey}>
            <code>{c.targetKey}</code> → <strong>{c.cappedMode}</strong> ({c.reason}){' '}
            <button type="button" className="dt-btn" disabled={busy} onClick={() => void resetCircuit(c.targetKey)}>Reset</button>
          </li>)}
        </ul>}
        {pendingDrafts.length > 0 && <div style={{ marginTop: '10px' }}>
          <h4>Pending Gate ③ Drafts ({pendingDrafts.length})</h4>
          <ul className="dt-list">
            {pendingDrafts.map(d => <li key={d.draftId}>
              <code>{d.draftId}</code> [{d.kind}] {d.scenarioId ?? ''}{' '}
              <button type="button" className="dt-btn" disabled={busy} onClick={() => void resolveDraft(d.draftId, 'approved')}>Approve</button>{' '}
              <button type="button" className="dt-btn" disabled={busy} onClick={() => void resolveDraft(d.draftId, 'rejected')}>Reject</button>
            </li>)}
          </ul>
        </div>}
        {audit && <div className="dt-meta-grid" style={{ marginTop: '10px' }}>
          <div><strong>LKG Snapshots</strong>: {audit.snapshots.length}</div>
          <div><strong>Shadow Ledger</strong>: {audit.shadows.length}</div>
          <div><strong>Intercept Ledger</strong>: {audit.intercepts.length}</div>
          <div><strong>Causal Traces</strong>: {audit.traces.length}</div>
        </div>}
      </section>

      {/* 5. Field Provenance */}
      <section className="dt-card">
        <h3>{t('policyCenterProvenance')}</h3>
        <div className="dt-meta-grid">
          {provenanceRows.map(([field, origin]) => <div key={field}>
            <code>{field}</code>: <strong>{ORIGIN_LABELS[origin] ?? origin}</strong>
          </div>)}
        </div>
      </section>
    </>}
  </div>
}
