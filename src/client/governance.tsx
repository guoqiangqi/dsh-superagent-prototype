/** Community governance plugins (guard/profile, auto-responder, triage-label, pr-check, ci-doctor, stale) + weekly insights & ROI dashboard. */
import { useCallback, useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { Settings } from './api.ts'
import { Button, Input, Switch } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { Field, Fields, ModelField, useBlockDraft, useSettings } from './settings-kit.tsx'

type Insights = ApiResponse<'GET community/insights'>

function InsightsDashboard() {
  const { t, call } = usePanel()
  const [days, setDays] = useState(7)
  const [report, setReport] = useState<Insights | null>(null)
  const [sweeping, setSweeping] = useState(false)
  const [sweepMsg, setSweepMsg] = useState('')

  const load = useCallback(async (windowDays: number) => {
    try {
      const data = await call('GET community/insights', { query: { days: windowDays } })
      setReport(data)
    } catch { /* ignore transient error */ }
  }, [call])

  useEffect(() => { void load(days) }, [load, days])

  const runSweep = async () => {
    setSweeping(true)
    setSweepMsg('')
    try {
      const res = await call('POST community/stale/sweep')
      setSweepMsg(`scanned ${res.scanned} · warned ${res.warned} · closed ${res.closed}`)
      await load(days)
    } finally { setSweeping(false) }
  }

  return <section className="dt-block">
    <div className="dt-status-head">
      <h3 className="dt-block-title">{t('govInsightsTitle')}</h3>
      <div className="dt-actions">
        <Button type="button" onClick={() => setDays(days === 7 ? 30 : 7)}>{days === 7 ? '7d → 30d' : '30d → 7d'}</Button>
        <Button type="button" disabled={sweeping} onClick={() => { void runSweep() }}>{t('govStaleSweepNow')}</Button>
      </div>
    </div>
    {sweepMsg && <p className="dt-muted">{sweepMsg}</p>}
    {report && <>
      <div className="dt-card">
        <strong>{t('govWeeklySummary')} ({report.windowDays}d)</strong>
        {report.weeklyHighlights.map((line, idx) => <div key={idx} className="dt-muted">{line}</div>)}
      </div>
      {report.byPlugin.length > 0 && <div className="dt-card">
        <strong>{t('govPluginRoi')}</strong>
        {report.byPlugin.map(p => <div key={p.plugin} className="dt-muted dt-mono">
          {p.plugin}: total={p.total} · blocked={p.blocked} · saved={p.savedWork}
        </div>)}
      </div>}
      {report.profiles.length > 0 && <div className="dt-card">
        <strong>{t('govDeveloperProfiles')}</strong>
        {report.profiles.slice(0, 12).map(p => <div key={`${p.source}:${p.repo}:${p.login}`} className="dt-muted dt-mono">
          @{p.login} [{p.trustTier}] score={p.score} · issues={p.issuesOpened} · prs={p.prsOpened}/{p.prsMerged} · dup={p.duplicates} · spam={p.spamHits} · inj={p.injectionHits}
        </div>)}
      </div>}
    </>}
  </section>
}

function GuardBlock() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.guard
  const draft = useBlockDraft('guard', block.value, block.revision)
  const v = draft.value
  const edit = (next: Partial<Settings['guard']>) => draft.edit({ ...v, ...next })
  return <form className="dt-form dt-block" onSubmit={e => { void draft.submit(e) }}>
    <Fields disabled={draft.busy}>
      <h3 className="dt-block-title">{t('govGuardTitle')}</h3>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govEnabled')}</div>
        <Switch checked={v.enabled} onChange={enabled => edit({ enabled })} label={t('govGuardTitle')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govGuardSpam')}</div>
        <Switch checked={v.blockSpam} onChange={blockSpam => edit({ blockSpam })} label={t('govGuardSpam')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govGuardInjection')}</div>
        <Switch checked={v.blockPromptInjection} onChange={blockPromptInjection => edit({ blockPromptInjection })} label={t('govGuardInjection')} /></div>
      <Field label={t('govGuardRateHour')}>
        <Input type="number" min={2} max={200} value={v.rateLimitPerHour} onChange={e => edit({ rateLimitPerHour: Number(e.target.value) })} />
      </Field>
      <Field label={t('govGuardBurst')}>
        <Input type="number" min={1} max={50} value={v.burstLimitPerTenMin} onChange={e => edit({ burstLimitPerTenMin: Number(e.target.value) })} />
      </Field>
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

function AutoResponderBlock() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.autoResponder
  const draft = useBlockDraft('autoResponder', block.value, block.revision)
  const v = draft.value
  const edit = (next: Partial<Settings['autoResponder']>) => draft.edit({ ...v, ...next })
  return <form className="dt-form dt-block" onSubmit={e => { void draft.submit(e) }}>
    <Fields disabled={draft.busy}>
      <h3 className="dt-block-title">{t('govAutoResponderTitle')}</h3>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govEnabled')}</div>
        <Switch checked={v.enabled} onChange={enabled => edit({ enabled })} label={t('govAutoResponderTitle')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govAutoResponderDocs')}</div>
        <Switch checked={v.scanDocs} onChange={scanDocs => edit({ scanDocs })} label={t('govAutoResponderDocs')} /></div>
      <ModelField id="dt-auto-responder" value={v.model} onChange={model => edit({ model })} />
      <Field label={t('govAutoResponderRefs')}>
        <Input type="number" min={1} max={8} value={v.maxRefs} onChange={e => edit({ maxRefs: Number(e.target.value) })} />
      </Field>
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

function TriageLabelBlock() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.triageLabel
  const draft = useBlockDraft('triageLabel', block.value, block.revision)
  const v = draft.value
  const edit = (next: Partial<Settings['triageLabel']>) => draft.edit({ ...v, ...next })
  return <form className="dt-form dt-block" onSubmit={e => { void draft.submit(e) }}>
    <Fields disabled={draft.busy}>
      <h3 className="dt-block-title">{t('govTriageLabelTitle')}</h3>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govEnabled')}</div>
        <Switch checked={v.enabled} onChange={enabled => edit({ enabled })} label={t('govTriageLabelTitle')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govTriagePriority')}</div>
        <Switch checked={v.autoPriority} onChange={autoPriority => edit({ autoPriority })} label={t('govTriagePriority')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govTriageGoodFirst')}</div>
        <Switch checked={v.autoGoodFirstIssue} onChange={autoGoodFirstIssue => edit({ autoGoodFirstIssue })} label={t('govTriageGoodFirst')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govTriageRootCause')}</div>
        <Switch checked={v.rootCauseHints} onChange={rootCauseHints => edit({ rootCauseHints })} label={t('govTriageRootCause')} /></div>
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

function PrCheckBlock() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.prCheck
  const draft = useBlockDraft('prCheck', block.value, block.revision)
  const v = draft.value
  const edit = (next: Partial<Settings['prCheck']>) => draft.edit({ ...v, ...next })
  return <form className="dt-form dt-block" onSubmit={e => { void draft.submit(e) }}>
    <Fields disabled={draft.busy}>
      <h3 className="dt-block-title">{t('govPrCheckTitle')}</h3>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govEnabled')}</div>
        <Switch checked={v.enabled} onChange={enabled => edit({ enabled })} label={t('govPrCheckTitle')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govPrCheckIssueRef')}</div>
        <Switch checked={v.requireIssueRef} onChange={requireIssueRef => edit({ requireIssueRef })} label={t('govPrCheckIssueRef')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govPrCheckSecrets')}</div>
        <Switch checked={v.blockSecrets} onChange={blockSecrets => edit({ blockSecrets })} label={t('govPrCheckSecrets')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govPrCheckConflict')}</div>
        <Switch checked={v.conflictWarning} onChange={conflictWarning => edit({ conflictWarning })} label={t('govPrCheckConflict')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govPrCheckBlockReview')}</div>
        <Switch checked={v.blockReviewOnFail} onChange={blockReviewOnFail => edit({ blockReviewOnFail })} label={t('govPrCheckBlockReview')} /></div>
      <Field label={t('govPrCheckMaxFiles')}>
        <Input type="number" min={5} max={500} value={v.maxChangedFiles} onChange={e => edit({ maxChangedFiles: Number(e.target.value) })} />
      </Field>
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

function CiDoctorBlock() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.ciDoctor
  const draft = useBlockDraft('ciDoctor', block.value, block.revision)
  const v = draft.value
  const edit = (next: Partial<Settings['ciDoctor']>) => draft.edit({ ...v, ...next })
  return <form className="dt-form dt-block" onSubmit={e => { void draft.submit(e) }}>
    <Fields disabled={draft.busy}>
      <h3 className="dt-block-title">{t('govCiDoctorTitle')}</h3>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govEnabled')}</div>
        <Switch checked={v.enabled} onChange={enabled => edit({ enabled })} label={t('govCiDoctorTitle')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govCiDoctorRerun')}</div>
        <Switch checked={v.autoRerunFlaky} onChange={autoRerunFlaky => edit({ autoRerunFlaky })} label={t('govCiDoctorRerun')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govCiDoctorWake')}</div>
        <Switch checked={v.autoWakeWorker} onChange={autoWakeWorker => edit({ autoWakeWorker })} label={t('govCiDoctorWake')} /></div>
      <ModelField id="dt-ci-doctor" value={v.model} onChange={model => edit({ model })} />
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

function StaleBlock() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.stale
  const draft = useBlockDraft('stale', block.value, block.revision)
  const v = draft.value
  const edit = (next: Partial<Settings['stale']>) => draft.edit({ ...v, ...next })
  return <form className="dt-form dt-block" onSubmit={e => { void draft.submit(e) }}>
    <Fields disabled={draft.busy}>
      <h3 className="dt-block-title">{t('govStaleTitle')}</h3>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govEnabled')}</div>
        <Switch checked={v.enabled} onChange={enabled => edit({ enabled })} label={t('govStaleTitle')} /></div>
      <Field label={t('govStaleIssueDays')}>
        <Input type="number" min={1} max={365} value={v.issueWarnDays} onChange={e => edit({ issueWarnDays: Number(e.target.value) })} />
      </Field>
      <Field label={t('govStaleIssueCloseDays')}>
        <Input type="number" min={2} max={365} value={v.issueCloseDays} onChange={e => edit({ issueCloseDays: Number(e.target.value) })} />
      </Field>
      <Field label={t('govStalePrDays')}>
        <Input type="number" min={1} max={365} value={v.prWarnDays} onChange={e => edit({ prWarnDays: Number(e.target.value) })} />
      </Field>
      <Field label={t('govStalePrCloseDays')}>
        <Input type="number" min={2} max={365} value={v.prCloseDays} onChange={e => edit({ prCloseDays: Number(e.target.value) })} />
      </Field>
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

export function GovernanceSettingsPage() {
  return <>
    <InsightsDashboard />
    <GuardBlock />
    <AutoResponderBlock />
    <TriageLabelBlock />
    <PrCheckBlock />
    <CiDoctorBlock />
    <StaleBlock />
  </>
}
