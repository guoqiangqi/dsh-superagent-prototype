/** Issue-check settings: the switch, the model, the labels, and whether a failed check blocks acceptance. */
import type { Settings } from './api.ts'
import { InfoTip, Input, Switch } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { Field, Fields, ModelField, useBlockDraft, useSettings } from './settings-kit.tsx'

type IssueCheckSettings = Settings['issueCheck']

export function IssueCheckSettingsPage() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.issueCheck
  const draft = useBlockDraft('issueCheck', block.value, block.revision)
  const value = draft.value
  const edit = (next: Partial<IssueCheckSettings>) => draft.edit({ ...value, ...next })
  return <form className="dt-form dt-block" onSubmit={event => { void draft.submit(event) }}>
    <Fields disabled={draft.busy}>
      <h2 className="dt-block-title">{t('checkTitle')}<InfoTip text={t('checkIntro')} /></h2>
      <div className="dt-switch-row">
        <div className="dt-field-head">{t('checkEnabled')}</div>
        <Switch checked={value.enabled} onChange={enabled => edit({ enabled })} label={t('checkEnabled')} />
      </div>
      <div className="dt-switch-row">
        <div className="dt-field-head">{t('checkBlockAccept')}<InfoTip text={t('checkBlockAcceptHint')} /></div>
        <Switch checked={value.blockAccept} onChange={blockAccept => edit({ blockAccept })} label={t('checkBlockAccept')} />
      </div>
      <ModelField id="dt-issue-check" value={value.provider || value.model ? { provider: value.provider, model: value.model } : null}
        onChange={model => edit({ provider: model?.provider ?? '', model: model?.model ?? '' })} />
      <Field label={t('checkPassedLabel')}><Input className="dt-mono" required maxLength={50} spellCheck={false} value={value.passedLabel}
        onChange={event => edit({ passedLabel: event.target.value })} /></Field>
      <Field label={t('checkFailedLabel')}><Input className="dt-mono" required maxLength={50} spellCheck={false} value={value.failedLabel}
        onChange={event => edit({ failedLabel: event.target.value })} /></Field>
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}
