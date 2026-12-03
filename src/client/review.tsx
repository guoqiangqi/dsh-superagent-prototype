/** Review settings: when a pull request is reviewed, and each agent's focus, model and auto-review switch. */
import type { Settings } from './api.ts'
import { InfoTip, Input, SegmentedControl, Switch } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { Field, Fields, ModelField, useBlockDraft, useSettings } from './settings-kit.tsx'
import { Section } from './widgets.tsx'

type ReviewSettings = Settings['review']
type ReviewAgent = ReviewSettings['agents'][number]
type When = ReviewSettings['when'][number]
const WHEN: readonly When[] = ['pr_bound', 'head_advanced']

export function ReviewSettingsPage() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.review
  const draft = useBlockDraft('review', block.value, block.revision)
  const value = draft.value
  const edit = (next: Partial<ReviewSettings>) => draft.edit({ ...value, ...next })
  const toggleWhen = (event: When, on: boolean) => {
    const when = on ? [...new Set([...value.when, event])] : value.when.filter(item => item !== event)
    if (when.length) edit({ when: WHEN.filter(item => when.includes(item)) })
  }
  const agent = (id: string, next: Partial<ReviewAgent>) => edit({ agents: value.agents.map(item => item.id === id ? { ...item, ...next } : item) })
  return <form className="dt-form dt-block" onSubmit={event => { void draft.submit(event) }}>
    <Fields disabled={draft.busy}>
      <h2 className="dt-block-title">{t('reviewTitle')}<InfoTip text={t('reviewIntro')} /></h2>
      <Section title={t('reviewWhen')} hint={t('reviewWhenHint')}>
        {WHEN.map(event => <div key={event} className="dt-switch-row">
          <div className="dt-field-head">{t(`reviewWhen.${event}`)}</div>
          <Switch checked={value.when.includes(event)} onChange={on => toggleWhen(event, on)} label={t(`reviewWhen.${event}`)} />
        </div>)}
      </Section>
      <Field label={t('reviewOwnership')} hint={t('reviewOwnershipHint')}>
        <SegmentedControl label={t('reviewOwnership')} value={value.ownership} onChange={ownership => edit({ ownership })}
          options={(['owners', 'maintainers', 'either'] as const).map(item => ({ value: item, label: t(`reviewOwnership.${item}`) }))} />
      </Field>
      <Field label={t('reviewOwnersFile')}><Input className="dt-mono" required spellCheck={false} value={value.ownersFile}
        onChange={event => edit({ ownersFile: event.target.value })} /></Field>
      <Field label={t('reviewMaintainersFile')}><Input className="dt-mono" required spellCheck={false} value={value.maintainersFile}
        onChange={event => edit({ maintainersFile: event.target.value })} /></Field>
      <div className="dt-switch-row">
        <div className="dt-field-head">{t('reviewRequireOwnership')}</div>
        <Switch checked={value.requireOwnership} onChange={requireOwnership => edit({ requireOwnership })} label={t('reviewRequireOwnership')} />
      </div>
      <Field label={t('reviewMaxRounds')} hint={t('reviewMaxRoundsHint')}>
        <Input type="number" min={1} max={10} required value={value.maxRounds}
          onChange={event => edit({ maxRounds: Number(event.target.value) })} />
      </Field>
      {value.agents.map(item => <Section key={item.id} title={item.name} hint={item.id}>
        <div className="dt-switch-row">
          <div className="dt-field-head">{t('reviewEnabled')}<InfoTip text={t('reviewEnabledHint')} /></div>
          <Switch checked={item.enabled} onChange={enabled => agent(item.id, { enabled })} label={t('reviewEnabled')} />
        </div>
        <Field label={t('reviewName')}><Input required maxLength={80} value={item.name} onChange={event => agent(item.id, { name: event.target.value })} /></Field>
        <Field label={t('reviewFocus')} hint={t('reviewFocusHint')}>
          <textarea className="dt-textarea" rows={4} required maxLength={4000} value={item.focus}
            onChange={event => agent(item.id, { focus: event.target.value })} />
        </Field>
        <ModelField id={`dt-review-${item.id}`} value={item.provider || item.model || item.reasoningEffort
          ? { provider: item.provider, model: item.model, ...item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {} } : null}
          onChange={model => agent(item.id, { provider: model?.provider ?? '', model: model?.model ?? '', reasoningEffort: model?.reasoningEffort ?? '' })} />
      </Section>)}
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}
