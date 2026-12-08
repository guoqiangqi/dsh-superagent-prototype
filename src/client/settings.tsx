/** Settings tab shell routing between stage settings (Sources, Eval, Execution), Prompts, and Deployment. */
import { Fragment } from 'react'
import type { StateView } from './api.ts'
import { DeploymentPage, type DeploymentForm } from './deployment.tsx'
import { EvalSettings } from './eval.tsx'
import { ExecutionSettings } from './execution.tsx'
import { PolicyCenterPage } from './policy-center.tsx'
import { PromptsPage } from './prompts.tsx'
import { usePanel } from './provider.tsx'
import { settingsRoute, type SettingsGroup } from './route.ts'
import { SettingsProvider } from './settings-kit.tsx'
import { DedupSettingsPage } from './dedup.tsx'
import { CiDoctorSettingsPage, GuardSettingsPage, IssueVerifySettingsPage, PipelineFlowBar, StaleSettingsPage, TriageSettingsPage, WorkflowTriageSettingsPage, type GovernanceStageGroup } from './governance.tsx'
import { IssueCheckSettingsPage } from './issue-check.tsx'
import { ReviewSettingsPage } from './review.tsx'
import { SourceSettings } from './source.tsx'

const GOVERNANCE_STAGES: readonly GovernanceStageGroup[] = ['guard', 'dedup', 'check', 'verify', 'triage', 'workflow', 'review', 'ci', 'stale']
const STAGE_GROUPS: readonly SettingsGroup[] = ['source', 'eval', 'execution', ...GOVERNANCE_STAGES]
const NAV_SECTIONS: readonly { label: 'settingsNavInfra' | 'settingsNavServiceRules' | 'settingsNavBusinessRules' | 'settingsNavPolicyCenter'; items: readonly SettingsGroup[] }[] = [
  { label: 'settingsNavInfra', items: ['source', 'execution', 'prompts', 'deployment'] },
  { label: 'settingsNavServiceRules', items: ['guard', 'eval'] },
  { label: 'settingsNavBusinessRules', items: ['dedup', 'check', 'verify', 'triage', 'workflow', 'review', 'ci', 'stale'] },
  { label: 'settingsNavPolicyCenter', items: ['policy-center'] },
]

export function SettingsPage({ group, query, state, deploymentForm }: {
  group: SettingsGroup; query: { source?: string; version?: string; tab?: string }; state: StateView; deploymentForm: DeploymentForm
}) {
  const { t, navigate } = usePanel()
  const renderGovernance = (stage: GovernanceStageGroup, body: React.ReactNode) => (
    <SettingsProvider>
      <PipelineFlowBar activeGroup={stage} />
      {body}
    </SettingsProvider>
  )
  const content = (() => {
    switch (group) {
      case 'source': return <SettingsProvider><SourceSettings {...query.source ? { focus: query.source } : {}} /></SettingsProvider>
      case 'eval': return <SettingsProvider><EvalSettings version={query.version} /></SettingsProvider>
      case 'execution': return <SettingsProvider><ExecutionSettings /></SettingsProvider>
      case 'guard': return renderGovernance('guard', <GuardSettingsPage />)
      case 'dedup': return renderGovernance('dedup', <DedupSettingsPage />)
      case 'check': return renderGovernance('check', <IssueCheckSettingsPage />)
      case 'verify': return renderGovernance('verify', <IssueVerifySettingsPage />)
      case 'triage': return renderGovernance('triage', <TriageSettingsPage />)
      case 'workflow': return renderGovernance('workflow', <WorkflowTriageSettingsPage />)
      case 'review': return renderGovernance('review', <ReviewSettingsPage />)
      case 'ci': return renderGovernance('ci', <CiDoctorSettingsPage />)
      case 'stale': return renderGovernance('stale', <StaleSettingsPage />)
      case 'policy-center': return <PolicyCenterPage />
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
