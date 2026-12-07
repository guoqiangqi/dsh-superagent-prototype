/** Settings tab shell routing between stage settings (Sources, Eval, Execution), Prompts, and Deployment. */
import { Fragment } from 'react'
import type { StateView } from './api.ts'
import { DeploymentPage, type DeploymentForm } from './deployment.tsx'
import { EvalSettings } from './eval.tsx'
import { ExecutionSettings } from './execution.tsx'
import { PromptsPage } from './prompts.tsx'
import { usePanel } from './provider.tsx'
import { settingsRoute, type SettingsGroup } from './route.ts'
import { SettingsProvider } from './settings-kit.tsx'
import { DedupSettingsPage } from './dedup.tsx'
import { CommunityProjectsSection, GovernanceSettingsPage, InsightsPage } from './governance.tsx'
import { IssueCheckSettingsPage } from './issue-check.tsx'
import { ReviewSettingsPage } from './review.tsx'
import { SourceSettings } from './source.tsx'

const STAGE_GROUPS: readonly SettingsGroup[] = ['projects', 'insights', 'source', 'eval', 'execution', 'dedup', 'check', 'review', 'governance']
const NAV_SECTIONS: readonly { label: 'settingsNavCommunity' | 'settingsNavCore' | 'settingsNavGovernance' | 'settingsNavSystem'; items: readonly SettingsGroup[] }[] = [
  { label: 'settingsNavCommunity', items: ['projects', 'insights'] },
  { label: 'settingsNavCore', items: ['source', 'eval', 'execution'] },
  { label: 'settingsNavGovernance', items: ['governance', 'dedup', 'check', 'review'] },
  { label: 'settingsNavSystem', items: ['prompts', 'deployment'] },
]

export function SettingsPage({ group, query, state, deploymentForm }: {
  group: SettingsGroup; query: { source?: string; version?: string; tab?: string }; state: StateView; deploymentForm: DeploymentForm
}) {
  const { t, navigate } = usePanel()
  const content = (() => {
    switch (group) {
      case 'projects': return <CommunityProjectsSection />
      case 'insights': return <SettingsProvider><InsightsPage /></SettingsProvider>
      case 'source': return <SettingsProvider><SourceSettings {...query.source ? { focus: query.source } : {}} /></SettingsProvider>
      case 'eval': return <SettingsProvider><EvalSettings version={query.version} /></SettingsProvider>
      case 'execution': return <SettingsProvider><ExecutionSettings /></SettingsProvider>
      case 'dedup': return <SettingsProvider><DedupSettingsPage /></SettingsProvider>
      case 'review': return <SettingsProvider><ReviewSettingsPage /></SettingsProvider>
      case 'check': return <SettingsProvider><IssueCheckSettingsPage /></SettingsProvider>
      case 'governance': return <SettingsProvider><GovernanceSettingsPage initialTab={query.tab} /></SettingsProvider>
      case 'prompts': return <PromptsPage />
      case 'deployment': return <DeploymentPage setup={state.setup} form={deploymentForm} />
    }
  })()
  return <div className="dt-settings">
    <nav className="dt-settings-nav" aria-label={t('tab.settings')}>
      {NAV_SECTIONS.map(section => <Fragment key={section.label}>
        <div className="dt-nav-group">{t(section.label)}</div>
        {section.items.map(value => <button key={value} type="button" className="dt-settings-link" data-stage={STAGE_GROUPS.includes(value)
          || undefined}
          aria-current={value === group ? 'page' : undefined} onClick={() => navigate(settingsRoute(value),
            true)}>{t(`settingsGroup.${value}`)}</button>)}
      </Fragment>)}
    </nav>
    <div className="dt-settings-body">
      <h2 className="dt-settings-title">{t(`settingsGroup.${group}`)}</h2>
      {content}
    </div>
  </div>
}
