/** Intake-dedup settings: duplicate/related detection before issue check and PR review. */
import type { Settings } from './api.ts'
import { InfoTip, Input, Switch } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { Field, Fields, ModelField, useBlockDraft, useSettings } from './settings-kit.tsx'

type DedupSettings = Settings['dedup']

export function DedupSettingsPage() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.dedup
  const draft = useBlockDraft('dedup', block.value, block.revision)
  const value = draft.value
  const edit = (next: Partial<DedupSettings>) => draft.edit({ ...value, ...next })
  return <form className="dt-form dt-block" onSubmit={event => { void draft.submit(event) }}>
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
        <Input type="number" min={20} max={200} required value={value.lookbackLimit}
          onChange={event => edit({ lookbackLimit: Number(event.target.value) })} />
      </Field>
      <Field label={t('dedupDuplicateLabel')}>
        <Input className="dt-mono" required maxLength={50} spellCheck={false} value={value.duplicateLabel}
          onChange={event => edit({ duplicateLabel: event.target.value })} />
      </Field>
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}
