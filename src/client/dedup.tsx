/** Intake-dedup settings: duplicate/related Issue & PR detection before issue check and PR review. */
import { useCallback, useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { Settings } from './api.ts'
import { Button, InfoTip, Input, Switch } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { Field, Fields, ModelField, useBlockDraft, useSettings } from './settings-kit.tsx'

type DedupSettings = Settings['dedup']
type CorpusEntry = ApiResponse<'GET dedup/corpus'>['items'][number]

export function DedupSettingsPage() {
  const { t, call } = usePanel()
  const block = useSettings().settings.blocks.dedup
  const draft = useBlockDraft('dedup', block.value, block.revision)
  const value = draft.value
  const edit = (next: Partial<DedupSettings>) => draft.edit({ ...value, ...next })

  const [corpus, setCorpus] = useState<CorpusEntry[]>([])
  const [syncing, setSyncing] = useState(false)
  const loadCorpus = useCallback(async () => {
    try {
      const res = await call('GET dedup/corpus')
      setCorpus(res.items)
    } catch { /* ignore transient status read errors */ }
  }, [call])
  useEffect(() => { void loadCorpus() }, [loadCorpus])

  const trigger = async (route: 'POST dedup/corpus/sync' | 'POST dedup/corpus/reindex') => {
    setSyncing(true)
    try {
      const res = await call(route)
      setCorpus(res.items)
    } finally { setSyncing(false) }
  }

  return <>
    <form className="dt-form dt-block" onSubmit={event => { void draft.submit(event) }}>
      <Fields disabled={draft.busy}>
        <h2 className="dt-block-title">{t('dedupTitle')}<InfoTip text={t('dedupIntro')} /></h2>
        <div className="dt-switch-row">
          <div className="dt-field-head">{t('dedupEnabled')}</div>
          <Switch checked={value.enabled} onChange={enabled => edit({ enabled })} label={t('dedupEnabled')} />
        </div>
        <div className="dt-switch-row">
          <div className="dt-field-head">{t('dedupAutoCloseIssue')}<InfoTip text={t('dedupAutoCloseIssueHint')} /></div>
          <Switch checked={value.autoCloseDuplicateIssue} onChange={autoCloseDuplicateIssue => edit({ autoCloseDuplicateIssue })} label={t('dedupAutoCloseIssue')} />
        </div>
        <div className="dt-switch-row">
          <div className="dt-field-head">{t('dedupAutoConsolidateIssue')}<InfoTip text={t('dedupAutoConsolidateIssueHint')} /></div>
          <Switch checked={value.autoConsolidateIssue} onChange={autoConsolidateIssue => edit({ autoConsolidateIssue })} label={t('dedupAutoConsolidateIssue')} />
        </div>
        <div className="dt-switch-row">
          <div className="dt-field-head">{t('dedupAutoClosePull')}<InfoTip text={t('dedupAutoClosePullHint')} /></div>
          <Switch checked={value.autoCloseDuplicatePull} onChange={autoCloseDuplicatePull => edit({ autoCloseDuplicatePull })} label={t('dedupAutoClosePull')} />
        </div>
        <ModelField id="dt-intake-dedup" value={value.model} onChange={model => edit({ model })} />
        <Field label={t('dedupLookbackLimit')} hint={t('dedupLookbackLimitHint')}>
          <Input type="number" min={20} max={5000} required value={value.lookbackLimit}
            onChange={event => edit({ lookbackLimit: Number(event.target.value) })} />
        </Field>
        <Field label={t('dedupDuplicateLabel')}>
          <Input className="dt-mono" required maxLength={50} spellCheck={false} value={value.duplicateLabel}
            onChange={event => edit({ duplicateLabel: event.target.value })} />
        </Field>
      </Fields>
      <SaveBar {...draft} onDiscard={draft.discard} />
    </form>

    <section className="dt-block">
      <div className="dt-status-head">
        <h3 className="dt-block-title">{t('dedupCorpusTitle')}</h3>
        <div className="dt-actions">
          <Button type="button" disabled={syncing} onClick={() => { void trigger('POST dedup/corpus/sync') }}>{t('dedupCorpusSyncNow')}</Button>
          <Button type="button" disabled={syncing} onClick={() => { void trigger('POST dedup/corpus/reindex') }}>{t('dedupCorpusReindex')}</Button>
        </div>
      </div>
      {corpus.length === 0
        ? <p className="dt-muted">{t('dedupCorpusEmpty')}</p>
        : corpus.map(entry => <div key={`${entry.source}:${entry.repo}`} className="dt-card">
          <div className="dt-mono"><strong>{entry.source}</strong> / {entry.repo}</div>
          <div className="dt-muted">
            {entry.itemCount} items · {entry.backfillDone ? t('dedupCorpusDone') : `${t('dedupCorpusBackfilling')} (p.${entry.backfillPage})`}
            {entry.lastSyncAt ? ` · ${entry.lastSyncAt}` : ''}
          </div>
          <div className="dt-muted">
            evaluated: {entry.metrics.evaluated} · duplicate: {entry.metrics.duplicate} · consolidated: {entry.metrics.consolidated} · related: {entry.metrics.related} · closed: {entry.metrics.closed} · reopened: {entry.metrics.reopened}
          </div>
        </div>)}
    </section>
  </>
}
