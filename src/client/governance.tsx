/** Community governance dashboard: live 9-stage pipeline strip, visual insights/ROI charts, multi-repo projects, and complete plugin settings. */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { formatProjectDisplayName, formatProjectOptionLabel, getActiveProject, setActiveProject, type Settings } from './api.ts'
import { Button, InfoTip, Input, SegmentedControl, Switch } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { policyCenterRoute, settingsRoute } from './route.ts'
import { Field, Fields, ModelField, useBlockDraft, useSettings } from './settings-kit.tsx'

type Insights = ApiResponse<'GET community/insights'>
type CommunityOverview = ApiResponse<'GET community/overview'>
type CorpusEntry = ApiResponse<'GET dedup/corpus'>['items'][number]
export type GovernanceStageGroup = 'guard' | 'dedup' | 'check' | 'verify' | 'triage' | 'workflow' | 'review' | 'ci' | 'stale'

const RECOMMENDED_GUARD: Settings['guard'] = {
  enabled: true,
  rateLimitPerHour: 10,
  burstLimitPerTenMin: 4,
  blockSpam: true,
  blockPromptInjection: true,
  trustedLogins: [],
  trustRoster: 'maintainers',
  quarantineLabel: 'needs-human-review',
}

const RECOMMENDED_AUTO_RESPONDER: Settings['autoResponder'] = {
  enabled: true,
  model: null,
  maxRefs: 3,
  scanDocs: true,
  verifyValidity: false,
  sourceAttribution: false,
  sandboxVerify: false,
  sandboxTimeoutSeconds: 60,
  sandboxCommand: '',
}

const RECOMMENDED_TRIAGE_LABEL: Settings['triageLabel'] = {
  enabled: true,
  model: null,
  autoPriority: true,
  autoGoodFirstIssue: true,
  rootCauseHints: false,
}

const RECOMMENDED_PR_CHECK: Settings['prCheck'] = {
  enabled: true,
  requireIssueRef: false,
  minDescriptionLength: 20,
  maxChangedFiles: 50,
  blockSecrets: true,
  requireDco: false,
  conflictWarning: true,
  blockReviewOnFail: true,
  passedLabel: 'pr-check-passed',
  failedLabel: 'pr-check-failed',
}

const RECOMMENDED_CI_DOCTOR: Settings['ciDoctor'] = {
  enabled: true,
  model: null,
  autoRerunFlaky: true,
  maxReruns: 2,
  autoWakeWorker: true,
}

const RECOMMENDED_STALE: Settings['stale'] = {
  enabled: true,
  issueWarnDays: 14,
  issueCloseDays: 21,
  prWarnDays: 14,
  prCloseDays: 30,
  checkFailedWarnDays: 5,
  checkFailedCloseDays: 10,
  staleLabel: 'stale',
  exemptLabels: ['pinned', 'security', 'keep-open'],
  scanIntervalMinutes: 60,
  maxActionsPerRun: 20,
}

const TRUST_TIERS = ['maintainer', 'trusted', 'regular', 'newcomer', 'restricted'] as const
const TIER_TONE: Record<string, string> = {
  maintainer: 'info',
  trusted: 'success',
  regular: 'neutral',
  newcomer: 'warning',
  restricted: 'danger',
}

function parseList(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，\s]+/)) {
    const item = part.trim()
    if (item && !seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

function CommaListInput({ value, onChange, placeholder, id, 'aria-describedby': describedBy }: {
  value: string[]
  onChange: (items: string[]) => void
  placeholder?: string
  id?: string
  'aria-describedby'?: string
}) {
  const joined = value.join(', ')
  const [raw, setRaw] = useState(joined)
  useEffect(() => {
    if (parseList(raw).join(',') !== value.join(',')) setRaw(joined)
  }, [joined, value])
  return <Input
    id={id}
    aria-describedby={describedBy}
    className="dt-mono"
    placeholder={placeholder}
    value={raw}
    onChange={e => {
      const next = e.target.value
      setRaw(next)
      onChange(parseList(next))
    }}
  />
}

export function PipelineFlowBar({ activeGroup }: { activeGroup: GovernanceStageGroup }) {
  const { t, navigate } = usePanel()
  const { blocks } = useSettings().settings
  type StageNode = { group: GovernanceStageGroup; label: string; enabled: boolean; detail: string }
  const workflowCfg = blocks.policy.value.workflow
  const guardNode: StageNode = {
    group: 'guard',
    label: t('govStageGuard'),
    enabled: blocks.guard.value.enabled,
    detail: `${t('govStageGuard')} · ${blocks.guard.value.enabled ? t('govStageOn') : t('govStageOff')}`,
  }
  const dedupNode: StageNode = {
    group: 'dedup',
    label: t('govStageDedup'),
    enabled: blocks.dedup.value.enabled,
    detail: `${t('govStageDedup')} · ${blocks.dedup.value.enabled ? t('govStageOn') : t('govStageOff')}`,
  }
  const checkNode: StageNode = {
    group: 'check',
    label: t('govStageCheck'),
    enabled: blocks.issueCheck.value.enabled || blocks.prCheck.value.enabled,
    detail: `Issue: ${blocks.issueCheck.value.enabled ? t('govStageOn') : t('govStageOff')} · PR: ${blocks.prCheck.value.enabled ? t('govStageOn') : t('govStageOff')}`,
  }
  const verifyNode: StageNode = {
    group: 'verify',
    label: t('govStageVerify'),
    enabled: blocks.autoResponder.value.verifyValidity,
    detail: `有效性验证: ${blocks.autoResponder.value.verifyValidity ? t('govStageOn') : t('govStageOff')} · 源码归因: ${blocks.autoResponder.value.sourceAttribution ? t('govStageOn') : t('govStageOff')} · 沙箱复现: ${blocks.autoResponder.value.sandboxVerify ? t('govStageOn') : t('govStageOff')}`,
  }
  const triageNode: StageNode = {
    group: 'triage',
    label: t('govStageTriage'),
    enabled: blocks.autoResponder.value.enabled || blocks.triageLabel.value.enabled,
    detail: `首响: ${blocks.autoResponder.value.enabled ? t('govStageOn') : t('govStageOff')} · 打标: ${blocks.triageLabel.value.enabled ? t('govStageOn') : t('govStageOff')}`,
  }
  const workflowNode: StageNode = {
    group: 'workflow',
    label: t('govStageWorkflow'),
    enabled: true,
    detail: `${t('workflowRoster')}: ${t(`workflowRoster.${workflowCfg?.roster ?? 'maintainers'}`)} · CI门禁: ${workflowCfg?.requireCiForMerge ?? true ? t('govStageOn') : t('govStageOff')}`,
  }
  const reviewEnabled = blocks.review.value.when.length > 0 && blocks.review.value.agents.some(a => a.enabled)
  const reviewNode: StageNode = {
    group: 'review',
    label: t('govStageReview'),
    enabled: reviewEnabled,
    detail: `${t('govStageReview')} · ${reviewEnabled ? t('govStageOn') : t('govStageOff')}`,
  }
  const ciNode: StageNode = {
    group: 'ci',
    label: t('govStageCiDoctor'),
    enabled: blocks.ciDoctor.value.enabled,
    detail: `${t('govStageCiDoctor')} · ${blocks.ciDoctor.value.enabled ? t('govStageOn') : t('govStageOff')}`,
  }
  const staleNode: StageNode = {
    group: 'stale',
    label: t('govStageStale'),
    enabled: blocks.stale.value.enabled,
    detail: `${t('govStageStale')} · ${blocks.stale.value.enabled ? t('govStageOn') : t('govStageOff')}`,
  }
  const allNodes = [guardNode, dedupNode, checkNode, verifyNode, triageNode, workflowNode, reviewNode, ciNode, staleNode]
  const enabledCount = allNodes.filter(s => s.enabled).length
  const steps: readonly (readonly StageNode[])[] = [
    [guardNode],
    [dedupNode],
    [checkNode],
    [verifyNode, triageNode, workflowNode],
    [reviewNode],
    [ciNode],
    [staleNode],
  ]
  const renderNode = (stage: StageNode) => <button
    key={stage.group}
    type="button"
    className="dt-pipeline-node"
    data-enabled={stage.enabled ? 'true' : 'false'}
    data-active={stage.group === activeGroup ? 'true' : undefined}
    title={stage.detail}
    onClick={() => navigate(settingsRoute(stage.group), true)}
  >
    <span className="dt-state-dot" data-state={stage.enabled ? 'done' : 'idle'} aria-hidden="true" />
    <span>{stage.label}</span>
  </button>

  return <section className="dt-card dt-pipeline-card" aria-label={t('govPipelineTitle')}>
    <div className="dt-status-head">
      <strong className="dt-pipeline-heading">{t('govPipelineTitle')}</strong>
      <span className="dt-tag" data-tone={enabledCount === allNodes.length ? 'success' : 'neutral'}>
        {enabledCount}/{allNodes.length} {t('govStageOn')}
      </span>
    </div>
    <div className="dt-pipeline-strip">
      {steps.map((group, idx) => <div key={group.map(s => s.group).join('+')} className="dt-pipeline-item">
        {group.length > 1
          ? <div className="dt-pipeline-parallel">{group.map(renderNode)}</div>
          : renderNode(group[0]!)}
        {idx < steps.length - 1 && <span className="dt-pipeline-arrow" aria-hidden="true">→</span>}
      </div>)}
    </div>
  </section>
}

function DonutChart({ title, primary, secondary, primaryLabel, secondaryLabel, primaryTone = 'brand', centerLabel }: {
  title: string
  primary: number
  secondary: number
  primaryLabel: string
  secondaryLabel: string
  primaryTone?: 'brand' | 'warn' | 'success'
  centerLabel: string
}) {
  const total = primary + secondary
  const r = 34
  const c = 2 * Math.PI * r
  const primaryLen = total > 0 ? (primary / total) * c : 0
  return <div className="dt-donut-card">
    <div className="dt-donut-title">{title}</div>
    <div className="dt-donut-body">
      <svg className="dt-donut-svg" viewBox="0 0 88 88" role="img" aria-label={`${title}: ${centerLabel}`}>
        <circle className="dt-donut-bg" cx="44" cy="44" r={r} />
        {total > 0 && <circle
          className={`dt-donut-fg dt-donut-${primaryTone}`}
          cx="44"
          cy="44"
          r={r}
          strokeDasharray={`${primaryLen} ${c}`}
          transform="rotate(-90 44 44)"
        />}
        <text x="44" y="47" textAnchor="middle" className="dt-donut-center">{centerLabel}</text>
      </svg>
      <div className="dt-donut-legend">
        <div className="dt-donut-row">
          <i className={`dt-swatch dt-swatch-${primaryTone}`} />
          <span className="dt-muted">{primaryLabel}</span>
          <strong className="dt-mono">{primary}</strong>
        </div>
        <div className="dt-donut-row">
          <i className="dt-swatch dt-swatch-muted" />
          <span className="dt-muted">{secondaryLabel}</span>
          <strong className="dt-mono">{secondary}</strong>
        </div>
      </div>
    </div>
  </div>
}

export function CommunityProjectsSection() {
  const { t, call } = usePanel()
  const [overview, setOverview] = useState<CommunityOverview | null>(null)
  const [active, setActive] = useState(() => getActiveProject())
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [githubRepo, setGithubRepo] = useState('')
  const [gitcodeRepo, setGitcodeRepo] = useState('')
  const [cloneDefault, setCloneDefault] = useState(true)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [editGithub, setEditGithub] = useState('')
  const [editGitcode, setEditGitcode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    try { setOverview(await call('GET community/overview', { query: { days: 7 } })) }
    catch { /* ignore transient fetch error */ }
  }, [call])
  useEffect(() => { void load() }, [load])

  const switchTo = (projectId: string) => {
    setActiveProject(projectId)
    setActive(projectId)
    window.location.reload()
  }

  const create = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!id.trim() || !name.trim()) return
    setBusy(true); setError('')
    try {
      await call('POST community/projects', {
        body: {
          id: id.trim(),
          name: name.trim(),
          ...(cloneDefault ? { cloneFrom: 'default' } : {}),
          ...(githubRepo.trim() ? { githubRepository: githubRepo.trim() } : {}),
          ...(gitcodeRepo.trim() ? { gitcodeRepository: gitcodeRepo.trim() } : {}),
        },
      })
      setId(''); setName(''); setGithubRepo(''); setGitcodeRepo('')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  const toggle = async (projectId: string, enabled: boolean) => {
    setBusy(true); setError('')
    try {
      await call('PATCH community/projects/:id', { id: projectId, body: { enabled } })
      await load()
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setBusy(false) }
  }

  const remove = async (projectId: string) => {
    setBusy(true); setError('')
    try {
      await call('DELETE community/projects/:id', { id: projectId })
      if (active === projectId) switchTo('default')
      else await load()
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setBusy(false) }
  }

  const startEdit = (p: CommunityOverview['projects'][number]) => {
    setEditingId(p.id)
    setEditName(p.name)
    setEditGithub(p.githubRepo ?? '')
    setEditGitcode(p.gitcodeRepo ?? '')
    setError('')
  }

  const saveEdit = async (e: React.FormEvent, projectId: string) => {
    e.preventDefault()
    if (!editName.trim()) return
    setBusy(true); setError('')
    try {
      await call('PATCH community/projects/:id', {
        id: projectId,
        body: {
          name: editName.trim(),
          githubRepository: editGithub.trim(),
          gitcodeRepository: editGitcode.trim(),
        },
      })
      setEditingId(null)
      await load()
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setBusy(false) }
  }

  return <section className="dt-block">
    <div className="dt-gov-banner">{t('govProjectsIntro')}</div>
    {overview && <>
      <div className="dt-kpi-grid dt-kpi-grid-4">
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">{t('govProjectsTotal')}</div>
          <div className="dt-kpi-value">{overview.totals.projects}</div>
        </div>
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">{t('govProjectsRunning')}</div>
          <div className="dt-kpi-value">{overview.totals.runningProjects}</div>
        </div>
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">{t('govProjectsOpen')}</div>
          <div className="dt-kpi-value">{overview.totals.openIssues}I / {overview.totals.openPulls}P</div>
        </div>
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">{t('govProjectsSaved')}</div>
          <div className="dt-kpi-value">{overview.totals.savedDownstreamRuns}</div>
        </div>
      </div>
      <div className="dt-card">
        <strong>{t('govProjectsCompareTitle')}</strong>
        <div className="dt-bar-list">
          {(() => {
            const maxIndexed = Math.max(1, ...overview.projects.map(p => p.indexedItems))
            return overview.projects.map(p => <div key={p.id} className="dt-bar-row">
              <div className="dt-bar-head">
                <span className="dt-mono">{formatProjectOptionLabel(p)}</span>
                <span className="dt-muted dt-mono">{t('govKpiIndexed')}={p.indexedItems} · Open={p.openIssues}I/{p.openPulls}P</span>
              </div>
              <div className="dt-bar-track">
                <div className="dt-bar-fill dt-bar-fill-hot" style={{ width: `${Math.max(4, Math.round((p.indexedItems / maxIndexed) * 100))}%` }} />
              </div>
            </div>)
          })()}
        </div>
      </div>
      {overview.projects.map(p => <div key={p.id} className="dt-card dt-project-card" data-active={active === p.id ? 'true' : undefined}>
        <div className="dt-status-head">
          <div className="dt-mono">
            <strong>{formatProjectDisplayName(p)}</strong>{formatProjectDisplayName(p) !== p.id && ` (${p.id})`} {active === p.id && <span className="dt-tag" data-tone="info">{t('govProjectCurrent')}</span>}
          </div>
          <div className="dt-actions">
            <span className="dt-tag" data-tone={p.health === 'ready' ? 'success' : p.running ? 'warning' : 'neutral'}>{p.health}</span>
            <Button type="button" disabled={busy} onClick={() => editingId === p.id ? setEditingId(null) : startEdit(p)}>
              {editingId === p.id ? t('cancel') : t('govProjectEdit')}
            </Button>
            {active !== p.id && p.running && <Button type="button" onClick={() => switchTo(p.id)}>{t('govProjectSwitch')}</Button>}
            {p.id !== 'default' && <Button type="button" disabled={busy} onClick={() => { void toggle(p.id, !p.enabled) }}>{p.enabled ? t('govProjectDisable') : t('govProjectEnable')}</Button>}
            {p.id !== 'default' && <Button type="button" disabled={busy} onClick={() => { void remove(p.id) }}>{t('govProjectRemove')}</Button>}
          </div>
        </div>
        <div className="dt-project-repos">
          {p.githubRepo && <span className="dt-tag dt-mono" data-tone="outline">GitHub: {p.githubRepo}</span>}
          {p.gitcodeRepo && <span className="dt-tag dt-mono" data-tone="outline">GitCode: {p.gitcodeRepo}</span>}
          {!p.githubRepo && !p.gitcodeRepo && <span className="dt-tag" data-tone="quiet">{t('govProjectUnbound')}</span>}
          {p.policy && <span className="dt-tag dt-mono" data-tone={p.policy.activeCircuits > 0 ? 'warning' : 'outline'}>
            Policy: {p.policy.sourceMode} · Rev #{p.policy.revision}{p.policy.activeCircuits > 0 ? ` · 熔断 ${p.policy.activeCircuits}` : ''}
          </span>}
          {p.policy && <span className="dt-tag" data-tone={p.policy.repoPolicyFound ? 'success' : 'neutral'}>
            {p.policy.repoPolicyFound ? 'YAML 已接入' : '未接入 YAML'}
          </span>}
          <span className="dt-muted dt-mono">indexed={p.indexedItems} · open={p.openIssues}I/{p.openPulls}P · workers={p.activeWorkers}</span>
        </div>
        {editingId === p.id && <form className="dt-form" onSubmit={e => { void saveEdit(e, p.id) }}>
          <Fields disabled={busy}>
            <Field label={t('govProjectName')}><Input value={editName} onChange={e => setEditName(e.target.value)} /></Field>
            <Field label={t('govProjectGithub')}><Input className="dt-mono" placeholder="org/repo (optional)" value={editGithub} onChange={e => setEditGithub(e.target.value)} /></Field>
            <Field label={t('govProjectGitcode')}><Input className="dt-mono" placeholder="org/repo (optional)" value={editGitcode} onChange={e => setEditGitcode(e.target.value)} /></Field>
            <div className="dt-actions">
              <Button type="submit" variant="primary" disabled={busy || !editName.trim()}>{t('govProjectSave')}</Button>
              <Button type="button" disabled={busy} onClick={() => setEditingId(null)}>{t('cancel')}</Button>
            </div>
          </Fields>
        </form>}
      </div>)}
    </>}
    <form className="dt-card dt-form" onSubmit={e => { void create(e) }}>
      <strong>{t('govProjectAddCard')}</strong>
      <Fields disabled={busy}>
        <Field label={t('govProjectId')}><Input className="dt-mono" placeholder="sdk-python" value={id} onChange={e => setId(e.target.value)} /></Field>
        <Field label={t('govProjectName')}><Input placeholder="Python SDK" value={name} onChange={e => setName(e.target.value)} /></Field>
        <Field label={t('govProjectGithub')}><Input className="dt-mono" placeholder="org/repo (optional)" value={githubRepo} onChange={e => setGithubRepo(e.target.value)} /></Field>
        <Field label={t('govProjectGitcode')}><Input className="dt-mono" placeholder="org/repo (optional)" value={gitcodeRepo} onChange={e => setGitcodeRepo(e.target.value)} /></Field>
        <div className="dt-switch-row"><div className="dt-field-head">{t('govProjectClone')}</div>
          <Switch checked={cloneDefault} onChange={setCloneDefault} label={t('govProjectClone')} /></div>
        {error && <p className="dt-error-text">{error}</p>}
        <div className="dt-actions"><Button type="submit" disabled={busy || !id.trim() || !name.trim()}>{t('govProjectAdd')}</Button></div>
      </Fields>
    </form>
  </section>
}

function CorpusStatusSection() {
  const { t, call } = usePanel()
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

  return <div className="dt-card">
    <div className="dt-status-head">
      <strong>{t('dedupCorpusTitle')}</strong>
      <div className="dt-actions">
        <Button type="button" disabled={syncing} onClick={() => { void trigger('POST dedup/corpus/sync') }}>{t('dedupCorpusSyncNow')}</Button>
        <Button type="button" disabled={syncing} onClick={() => { void trigger('POST dedup/corpus/reindex') }}>{t('dedupCorpusReindex')}</Button>
      </div>
    </div>
    {corpus.length === 0
      ? <div className="dt-muted">{t('dedupCorpusEmpty')}</div>
      : corpus.map(entry => {
        const m = entry.metrics
        const total = Math.max(1, m.evaluated)
        const dupPct = Math.round((m.duplicate / total) * 100)
        const relPct = Math.round((m.related / total) * 100)
        const accPct = Math.max(0, 100 - dupPct - relPct)
        return <div key={`${entry.source}:${entry.repo}`} className="dt-block">
          <div className="dt-status-head">
            <div className="dt-mono"><strong>{entry.source}</strong> / {entry.repo}</div>
            <div className="dt-actions">
              <span className="dt-tag" data-tone={entry.backfillDone ? 'success' : 'warning'}>
                {entry.backfillDone ? t('dedupCorpusDone') : `${t('dedupCorpusBackfilling')} (p.${entry.backfillPage})`}
              </span>
              <span className="dt-tag dt-mono" data-tone="neutral">{entry.itemCount} items</span>
            </div>
          </div>
          <div className="dt-mini-kpi-grid">
            <div className="dt-mini-kpi"><span>{t('dedupMetricEvaluated')}</span><strong>{m.evaluated}</strong></div>
            <div className="dt-mini-kpi"><span>{t('dedupMetricDuplicate')}</span><strong>{m.duplicate}</strong></div>
            <div className="dt-mini-kpi"><span>{t('dedupMetricConsolidated')}</span><strong>{m.consolidated}</strong></div>
            <div className="dt-mini-kpi"><span>{t('dedupMetricRelated')}</span><strong>{m.related}</strong></div>
            <div className="dt-mini-kpi"><span>{t('dedupMetricClosed')}</span><strong>{m.closed}</strong></div>
            <div className="dt-mini-kpi"><span>{t('dedupMetricReopened')}</span><strong>{m.reopened}</strong></div>
          </div>
          {m.evaluated > 0 && <div className="dt-tier-bar" role="img" aria-label={`${entry.repo}: duplicate ${m.duplicate}, related ${m.related}`}>
            {dupPct > 0 && <div className="dt-tier-seg dt-tier-newcomer" style={{ width: `${dupPct}%` }} title={`${t('dedupMetricDuplicate')}: ${m.duplicate}`} />}
            {relPct > 0 && <div className="dt-tier-seg dt-tier-maintainer" style={{ width: `${relPct}%` }} title={`${t('dedupMetricRelated')}: ${m.related}`} />}
            {accPct > 0 && <div className="dt-tier-seg dt-tier-trusted" style={{ width: `${accPct}%` }} title={`${t('govChartPassed')}: ${Math.max(0, m.evaluated - m.duplicate - m.related)}`} />}
          </div>}
          {entry.lastSyncAt && <div className="dt-muted dt-mono">{entry.lastSyncAt}</div>}
        </div>
      })}
  </div>
}

export function InsightsDashboard() {
  const { t, call } = usePanel()
  const [days, setDays] = useState<7 | 30>(7)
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

  const maxPluginTotal = useMemo(() => {
    if (!report || report.byPlugin.length === 0) return 1
    return Math.max(1, ...report.byPlugin.map(p => p.total))
  }, [report])

  const maxHotPath = useMemo(() => {
    if (!report || report.hotPaths.length === 0) return 1
    return Math.max(1, ...report.hotPaths.map(h => h.count))
  }, [report])

  const tierCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const tier of TRUST_TIERS) counts[tier] = 0
    for (const p of report?.profiles ?? []) {
      counts[p.trustTier] = (counts[p.trustTier] ?? 0) + 1
    }
    return counts
  }, [report])

  const totalProfiles = report?.profiles.length ?? 0
  const blockRate = report && report.summary.totalEvents > 0
    ? ((report.summary.blockedEvents / report.summary.totalEvents) * 100).toFixed(1)
    : '0.0'
  const reopenRate = report ? (report.summary.dedupReopenRate * 100).toFixed(1) : '0.0'

  return <section className="dt-block">
    <div className="dt-status-head">
      <h3 className="dt-block-title">{t('govInsightsTitle')}</h3>
      <div className="dt-actions">
        <div className="dt-tabs dt-window-switch" role="group" aria-label={t('govInsightsTitle')}>
          <button type="button" className="dt-segment" aria-pressed={days === 7} onClick={() => setDays(7)}>{t('govWindow7d')}</button>
          <button type="button" className="dt-segment" aria-pressed={days === 30} onClick={() => setDays(30)}>{t('govWindow30d')}</button>
        </div>
        <Button type="button" disabled={sweeping} onClick={() => { void runSweep() }}>{t('govStaleSweepNow')}</Button>
      </div>
    </div>
    {sweepMsg && <p className="dt-muted dt-mono">{sweepMsg}</p>}
    {report && <>
      <div className="dt-kpi-grid">
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">{t('govKpiIndexed')}</div>
          <div className="dt-kpi-value">{report.summary.indexedItems}</div>
        </div>
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">{t('govKpiOpen')}</div>
          <div className="dt-kpi-value">{report.summary.openIssues}I / {report.summary.openPulls}P</div>
        </div>
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">{t('govKpiEvents')}</div>
          <div className="dt-kpi-value">{report.summary.totalEvents}</div>
        </div>
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">{t('govKpiBlockRate')}</div>
          <div className="dt-kpi-value">{blockRate}%</div>
        </div>
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">{t('govKpiSaved')}</div>
          <div className="dt-kpi-value">{report.summary.savedDownstreamRuns}</div>
        </div>
        <div className="dt-kpi-card">
          <div className="dt-kpi-label">{t('govKpiReopenRate')}</div>
          <div className="dt-kpi-value">{reopenRate}%</div>
        </div>
      </div>

      <div className="dt-donut-grid">
        <DonutChart
          title={`${t('govDonutFilterTitle')} (${report.windowDays}d)`}
          primary={report.summary.blockedEvents}
          secondary={Math.max(0, report.summary.totalEvents - report.summary.blockedEvents)}
          primaryLabel={t('govChartBlocked')}
          secondaryLabel={t('govChartPassed')}
          primaryTone="warn"
          centerLabel={`${blockRate}%`}
        />
        <DonutChart
          title={`${t('govDonutRoiTitle')} (${report.windowDays}d)`}
          primary={report.summary.savedDownstreamRuns}
          secondary={Math.max(0, report.summary.totalEvents - report.summary.savedDownstreamRuns)}
          primaryLabel={t('govChartSaved')}
          secondaryLabel={t('govChartDownstream')}
          primaryTone="success"
          centerLabel={report.summary.totalEvents > 0 ? `${Math.round((report.summary.savedDownstreamRuns / report.summary.totalEvents) * 100)}%` : '0%'}
        />
        <DonutChart
          title={t('govDonutOpenTitle')}
          primary={report.summary.openIssues}
          secondary={report.summary.openPulls}
          primaryLabel="Issues"
          secondaryLabel="PRs"
          primaryTone="brand"
          centerLabel={`${report.summary.openIssues + report.summary.openPulls}`}
        />
      </div>

      <div className="dt-card">
        <div className="dt-status-head">
          <strong>{t('govPluginRoi')}</strong>
          <div className="dt-chart-legend">
            <span className="dt-legend-item"><i className="dt-swatch dt-swatch-total" />{t('govChartTotal')}</span>
            <span className="dt-legend-item"><i className="dt-swatch dt-swatch-blocked" />{t('govChartBlocked')}</span>
            <span className="dt-legend-item"><i className="dt-swatch dt-swatch-saved" />{t('govChartSaved')}</span>
          </div>
        </div>
        {report.byPlugin.length === 0 ? <div className="dt-muted">{t('govNoData')}</div> : <div className="dt-bar-list">
          {report.byPlugin.map(p => {
            const totalPct = Math.max(4, Math.round((p.total / maxPluginTotal) * 100))
            const blockedWithinTotalPct = p.total > 0 ? Math.min(100, Math.round((p.blocked / p.total) * 100)) : 0
            const savedPct = p.savedWork > 0 ? Math.max(4, Math.min(100, Math.round((p.savedWork / maxPluginTotal) * 100))) : 0
            const outcomeEntries = Object.entries(p.outcomes ?? {})
            return <div key={p.plugin} className="dt-bar-row">
              <div className="dt-bar-head">
                <span className="dt-mono">{p.plugin}</span>
                <span className="dt-muted dt-mono">{t('govChartTotal')}={p.total} · {t('govChartBlocked')}={p.blocked} · {t('govChartSaved')}={p.savedWork}</span>
              </div>
              <div className="dt-bar-track" aria-label={`${p.plugin}: total ${p.total}, blocked ${p.blocked}`}>
                <div className="dt-bar-fill dt-bar-fill-total" style={{ width: `${totalPct}%` }}>
                  {blockedWithinTotalPct > 0 && <div className="dt-bar-fill-blocked" style={{ width: `${blockedWithinTotalPct}%` }} />}
                </div>
              </div>
              {savedPct > 0 && <div className="dt-bar-track dt-bar-track-sub" aria-label={`${p.plugin}: saved ${p.savedWork}`}>
                <div className="dt-bar-fill dt-bar-fill-saved" style={{ width: `${savedPct}%` }} />
              </div>}
              {outcomeEntries.length > 0 && <div className="dt-outcome-pills">
                {outcomeEntries.map(([outcome, count]) => <span key={outcome} className="dt-tag" data-tone="neutral">{outcome}: {count}</span>)}
              </div>}
            </div>
          })}
        </div>}
      </div>

      {report.hotPaths.length > 0 && <div className="dt-card">
        <strong>{t('govHotPaths')}</strong>
        <div className="dt-bar-list">
          {report.hotPaths.slice(0, 8).map(h => <div key={h.path} className="dt-bar-row">
            <div className="dt-bar-head">
              <span className="dt-mono">{h.path}</span>
              <span className="dt-muted dt-mono">{h.count}</span>
            </div>
            <div className="dt-bar-track">
              <div className="dt-bar-fill dt-bar-fill-hot" style={{ width: `${Math.max(6, Math.round((h.count / maxHotPath) * 100))}%` }} />
            </div>
          </div>)}
        </div>
      </div>}

      <div className="dt-card">
        <strong>{t('govDeveloperProfiles')}</strong>
        {totalProfiles === 0 ? <div className="dt-muted">{t('govNoData')}</div> : <>
          <div className="dt-tier-section">
            <div className="dt-muted">{t('govTierDistribution')} ({totalProfiles})</div>
            <div className="dt-tier-bar" role="img" aria-label={t('govTierDistribution')}>
              {TRUST_TIERS.map(tier => {
                const count = tierCounts[tier] ?? 0
                if (count === 0) return null
                return <div
                  key={tier}
                  className={`dt-tier-seg dt-tier-${tier}`}
                  style={{ width: `${(count / totalProfiles) * 100}%` }}
                  title={`${tier}: ${count}`}
                />
              })}
            </div>
            <div className="dt-outcome-pills">
              {TRUST_TIERS.map(tier => {
                const count = tierCounts[tier] ?? 0
                if (count === 0) return null
                return <span key={tier} className="dt-tag" data-tone={TIER_TONE[tier] ?? 'neutral'}>{tier}: {count}</span>
              })}
            </div>
          </div>
          <div className="dt-table-wrap">
            <table className="dt-table">
              <thead>
                <tr>
                  <th>{t('govColDev')}</th>
                  <th>{t('govColTier')}</th>
                  <th>{t('govColScore')}</th>
                  <th>{t('govColIssues')}</th>
                  <th>{t('govColPrs')}</th>
                  <th>{t('govColSignals')}</th>
                </tr>
              </thead>
              <tbody>
                {report.profiles.slice(0, 15).map(p => <tr key={`${p.source}:${p.repo}:${p.login}`}>
                  <td className="dt-mono">@{p.login}</td>
                  <td><span className="dt-tag" data-tone={TIER_TONE[p.trustTier] ?? 'neutral'}>{p.trustTier}</span></td>
                  <td>
                    <div className="dt-score-cell">
                      <div className="dt-score-bar"><div className="dt-score-fill" style={{ width: `${Math.max(0, Math.min(100, p.score))}%` }} /></div>
                      <span className="dt-mono">{p.score}</span>
                    </div>
                  </td>
                  <td className="dt-mono">{p.issuesOpened}</td>
                  <td className="dt-mono">{p.prsOpened}/{p.prsMerged}</td>
                  <td className="dt-mono">dup={p.duplicates} · spam={p.spamHits} · inj={p.injectionHits}</td>
                </tr>)}
              </tbody>
            </table>
          </div>
        </>}
      </div>
      <CorpusStatusSection />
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
      <div className="dt-block-head">
        <h3 className="dt-block-title">{t('govGuardTitle')}</h3>
        <Button type="button" onClick={() => draft.edit({ ...RECOMMENDED_GUARD })}>{t('govRestoreDefaults')}</Button>
      </div>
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
      <Field label={t('govGuardQuarantineLabel')} hint={t('govGuardQuarantineHint')}>
        <Input className="dt-mono" value={v.quarantineLabel} onChange={e => edit({ quarantineLabel: e.target.value })} />
      </Field>
      <Field label={t('govGuardTrustRoster')} hint={t('govGuardTrustRosterHint')}>
        <SegmentedControl label={t('govGuardTrustRoster')} value={v.trustRoster ?? 'maintainers'}
          onChange={trustRoster => edit({ trustRoster })}
          options={(['none', 'maintainers', 'owners', 'either'] as const).map(item => ({ value: item, label: t(`govGuardTrustRoster.${item}`) }))} />
      </Field>
      <Field label={t('govGuardTrustedLogins')} hint={t('govGuardTrustedHint')}>
        <CommaListInput value={v.trustedLogins} onChange={trustedLogins => edit({ trustedLogins })} placeholder="alice, bob" />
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
      <div className="dt-block-head">
        <h3 className="dt-block-title">{t('govAutoResponderTitle')}<InfoTip text={t('govAutoResponderLinkHint')} /></h3>
        <Button type="button" onClick={() => edit({
          enabled: RECOMMENDED_AUTO_RESPONDER.enabled,
          model: RECOMMENDED_AUTO_RESPONDER.model,
          maxRefs: RECOMMENDED_AUTO_RESPONDER.maxRefs,
          scanDocs: RECOMMENDED_AUTO_RESPONDER.scanDocs,
        })}>{t('govRestoreDefaults')}</Button>
      </div>
      <div className="dt-muted">{t('govAutoResponderLinkHint')}</div>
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
      <div className="dt-block-head">
        <h3 className="dt-block-title">{t('govTriageLabelTitle')}</h3>
        <Button type="button" onClick={() => draft.edit({ ...RECOMMENDED_TRIAGE_LABEL })}>{t('govRestoreDefaults')}</Button>
      </div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govEnabled')}</div>
        <Switch checked={v.enabled} onChange={enabled => edit({ enabled })} label={t('govTriageLabelTitle')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govTriagePriority')}</div>
        <Switch checked={v.autoPriority} onChange={autoPriority => edit({ autoPriority })} label={t('govTriagePriority')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govTriageGoodFirst')}</div>
        <Switch checked={v.autoGoodFirstIssue} onChange={autoGoodFirstIssue => edit({ autoGoodFirstIssue })} label={t('govTriageGoodFirst')} /></div>
      <ModelField id="dt-triage-label" value={v.model} onChange={model => edit({ model })} />
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

export function PrCheckBlock() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.prCheck
  const draft = useBlockDraft('prCheck', block.value, block.revision)
  const v = draft.value
  const edit = (next: Partial<Settings['prCheck']>) => draft.edit({ ...v, ...next })
  return <form className="dt-form dt-block" onSubmit={e => { void draft.submit(e) }}>
    <Fields disabled={draft.busy}>
      <div className="dt-block-head">
        <h3 className="dt-block-title">{t('govPrCheckTitle')}</h3>
        <Button type="button" onClick={() => draft.edit({ ...RECOMMENDED_PR_CHECK })}>{t('govRestoreDefaults')}</Button>
      </div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govEnabled')}</div>
        <Switch checked={v.enabled} onChange={enabled => edit({ enabled })} label={t('govPrCheckTitle')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govPrCheckIssueRef')}</div>
        <Switch checked={v.requireIssueRef} onChange={requireIssueRef => edit({ requireIssueRef })} label={t('govPrCheckIssueRef')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govPrCheckSecrets')}</div>
        <Switch checked={v.blockSecrets} onChange={blockSecrets => edit({ blockSecrets })} label={t('govPrCheckSecrets')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govPrCheckDco')}</div>
        <Switch checked={v.requireDco} onChange={requireDco => edit({ requireDco })} label={t('govPrCheckDco')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govPrCheckConflict')}</div>
        <Switch checked={v.conflictWarning} onChange={conflictWarning => edit({ conflictWarning })} label={t('govPrCheckConflict')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govPrCheckBlockReview')}</div>
        <Switch checked={v.blockReviewOnFail} onChange={blockReviewOnFail => edit({ blockReviewOnFail })} label={t('govPrCheckBlockReview')} /></div>
      <Field label={t('govPrCheckMinDesc')}>
        <Input type="number" min={0} max={500} value={v.minDescriptionLength} onChange={e => edit({ minDescriptionLength: Number(e.target.value) })} />
      </Field>
      <Field label={t('govPrCheckMaxFiles')}>
        <Input type="number" min={5} max={500} value={v.maxChangedFiles} onChange={e => edit({ maxChangedFiles: Number(e.target.value) })} />
      </Field>
      <Field label={t('govPrCheckPassedLabel')}>
        <Input className="dt-mono" value={v.passedLabel} onChange={e => edit({ passedLabel: e.target.value })} />
      </Field>
      <Field label={t('govPrCheckFailedLabel')}>
        <Input className="dt-mono" value={v.failedLabel} onChange={e => edit({ failedLabel: e.target.value })} />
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
      <div className="dt-block-head">
        <h3 className="dt-block-title">{t('govCiDoctorTitle')}</h3>
        <Button type="button" onClick={() => draft.edit({ ...RECOMMENDED_CI_DOCTOR })}>{t('govRestoreDefaults')}</Button>
      </div>
      <div className="dt-gov-banner">{t('govCiDoctorGateDbNote')}</div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govEnabled')}</div>
        <Switch checked={v.enabled} onChange={enabled => edit({ enabled })} label={t('govCiDoctorTitle')} /></div>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govCiDoctorRerun')}</div>
        <Switch checked={v.autoRerunFlaky} onChange={autoRerunFlaky => edit({ autoRerunFlaky })} label={t('govCiDoctorRerun')} /></div>
      <Field label={t('govCiDoctorMaxReruns')}>
        <Input type="number" min={1} max={5} value={v.maxReruns} onChange={e => edit({ maxReruns: Number(e.target.value) })} />
      </Field>
      <div className="dt-switch-row"><div className="dt-field-head">{t('govCiDoctorWake')}</div>
        <Switch checked={v.autoWakeWorker} onChange={autoWakeWorker => edit({ autoWakeWorker })} label={t('govCiDoctorWake')} /></div>
      <ModelField id="dt-ci-doctor" value={v.model} onChange={model => edit({ model })} />
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

function StaleBlock() {
  const { t, call } = usePanel()
  const block = useSettings().settings.blocks.stale
  const draft = useBlockDraft('stale', block.value, block.revision)
  const [sweeping, setSweeping] = useState(false)
  const [sweepMsg, setSweepMsg] = useState('')
  const v = draft.value
  const edit = (next: Partial<Settings['stale']>) => draft.edit({ ...v, ...next })

  const runSweep = async () => {
    setSweeping(true)
    setSweepMsg('')
    try {
      const res = await call('POST community/stale/sweep')
      setSweepMsg(`scanned ${res.scanned} · warned ${res.warned} · closed ${res.closed}`)
    } finally { setSweeping(false) }
  }

  return <form className="dt-form dt-block" onSubmit={e => { void draft.submit(e) }}>
    <Fields disabled={draft.busy}>
      <div className="dt-block-head">
        <h3 className="dt-block-title">{t('govStaleTitle')}</h3>
        <div className="dt-actions">
          <Button type="button" disabled={sweeping} onClick={() => { void runSweep() }}>{t('govStaleSweepNow')}</Button>
          <Button type="button" onClick={() => draft.edit({ ...RECOMMENDED_STALE })}>{t('govRestoreDefaults')}</Button>
        </div>
      </div>
      {sweepMsg && <p className="dt-muted dt-mono">{sweepMsg}</p>}
      <div className="dt-switch-row"><div className="dt-field-head">{t('govEnabled')}</div>
        <Switch checked={v.enabled} onChange={enabled => edit({ enabled })} label={t('govStaleTitle')} /></div>
      <Field label={t('govStaleIssueDays')}>
        <Input type="number" min={1} max={364} value={v.issueWarnDays} onChange={e => {
          const issueWarnDays = Number(e.target.value)
          edit({ issueWarnDays, issueCloseDays: Math.max(v.issueCloseDays, issueWarnDays + 1) })
        }} />
      </Field>
      <Field label={t('govStaleIssueCloseDays')}>
        <Input type="number" min={Math.max(2, v.issueWarnDays + 1)} max={365} value={v.issueCloseDays} onChange={e => edit({ issueCloseDays: Number(e.target.value) })} />
      </Field>
      <Field label={t('govStalePrDays')}>
        <Input type="number" min={1} max={364} value={v.prWarnDays} onChange={e => {
          const prWarnDays = Number(e.target.value)
          edit({ prWarnDays, prCloseDays: Math.max(v.prCloseDays, prWarnDays + 1) })
        }} />
      </Field>
      <Field label={t('govStalePrCloseDays')}>
        <Input type="number" min={Math.max(2, v.prWarnDays + 1)} max={365} value={v.prCloseDays} onChange={e => edit({ prCloseDays: Number(e.target.value) })} />
      </Field>
      <Field label={t('govStaleCheckFailedWarnDays')}>
        <Input type="number" min={1} max={89} value={v.checkFailedWarnDays} onChange={e => {
          const checkFailedWarnDays = Number(e.target.value)
          edit({ checkFailedWarnDays, checkFailedCloseDays: Math.max(v.checkFailedCloseDays, checkFailedWarnDays + 1) })
        }} />
      </Field>
      <Field label={t('govStaleCheckFailedCloseDays')}>
        <Input type="number" min={Math.max(2, v.checkFailedWarnDays + 1)} max={180} value={v.checkFailedCloseDays} onChange={e => edit({ checkFailedCloseDays: Number(e.target.value) })} />
      </Field>
      <Field label={t('govStaleLabel')}>
        <Input className="dt-mono" value={v.staleLabel} onChange={e => edit({ staleLabel: e.target.value })} />
      </Field>
      <Field label={t('govStaleExemptLabels')} hint={t('govStaleExemptHint')}>
        <CommaListInput value={v.exemptLabels} onChange={exemptLabels => edit({ exemptLabels })} placeholder="pinned, security, keep-open" />
      </Field>
      <Field label={t('govStaleScanInterval')}>
        <Input type="number" min={10} max={1440} value={v.scanIntervalMinutes} onChange={e => edit({ scanIntervalMinutes: Number(e.target.value) })} />
      </Field>
      <Field label={t('govStaleMaxActions')}>
        <Input type="number" min={1} max={100} value={v.maxActionsPerRun} onChange={e => edit({ maxActionsPerRun: Number(e.target.value) })} />
      </Field>
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

export function GuardSettingsPage() {
  return <GuardBlock />
}

export function IssueVerifySettingsPage() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.autoResponder
  const draft = useBlockDraft('autoResponder', block.value, block.revision)
  const v = draft.value
  const edit = (next: Partial<Settings['autoResponder']>) => draft.edit({ ...v, ...next })
  return <form className="dt-form dt-block" onSubmit={e => { void draft.submit(e) }}>
    <Fields disabled={draft.busy}>
      <div className="dt-block-head">
        <h3 className="dt-block-title">{t('govVerifySectionTitle')}</h3>
        <Button type="button" onClick={() => edit({ verifyValidity: false, sourceAttribution: false, sandboxVerify: false, sandboxTimeoutSeconds: 60, sandboxCommand: '' })}>
          {t('govRestoreDefaults')}
        </Button>
      </div>
      <div className="dt-switch-row">
        <div className="dt-field-head">{t('govVerifyValidity')}<InfoTip text={t('govVerifyValidityHint')} /></div>
        <Switch checked={v.verifyValidity} onChange={verifyValidity => edit({ verifyValidity })} label={t('govVerifyValidity')} />
      </div>
      {v.verifyValidity && <>
        <div className="dt-switch-row">
          <div className="dt-field-head">{t('govVerifySourceAttr')}<InfoTip text={t('govVerifySourceAttrHint')} /></div>
          <Switch checked={v.sourceAttribution} onChange={sourceAttribution => edit({ sourceAttribution })} label={t('govVerifySourceAttr')} />
        </div>
        <div className="dt-switch-row">
          <div className="dt-field-head">{t('govVerifySandbox')}<InfoTip text={t('govVerifySandboxHint')} /></div>
          <Switch checked={v.sandboxVerify} onChange={sandboxVerify => edit({ sandboxVerify })} label={t('govVerifySandbox')} />
        </div>
        {v.sandboxVerify && <>
          <Field label={t('govVerifySandboxTimeout')}>
            <Input type="number" min={10} max={300} value={v.sandboxTimeoutSeconds} onChange={e => edit({ sandboxTimeoutSeconds: Number(e.target.value) })} />
          </Field>
          <Field label={t('govVerifySandboxCmd')} hint={t('govVerifySandboxCmdHint')}>
            <Input className="dt-mono" placeholder="pnpm test -- --run" value={v.sandboxCommand} onChange={e => edit({ sandboxCommand: e.target.value })} />
          </Field>
        </>}
        <ModelField id="dt-issue-verify" value={v.model} onChange={model => edit({ model })} />
      </>}
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

export function TriageSettingsPage() {
  const { t } = usePanel()
  return <>
    <div className="dt-gov-banner">{t('govTriageOrderBanner')}</div>
    <AutoResponderBlock />
    <TriageLabelBlock />
  </>
}

export function WorkflowTriageSettingsPage() {
  const { t } = usePanel()
  const block = useSettings().settings.blocks.policy
  const draft = useBlockDraft('policy', block.value, block.revision)
  const policy = draft.value
  const workflow = {
    roster: policy.workflow?.roster ?? 'maintainers' as const,
    maintainersFile: policy.workflow?.maintainersFile ?? 'MAINTAINERS',
    prByPath: policy.workflow?.prByPath ?? true,
    requireCiForMerge: policy.workflow?.requireCiForMerge ?? true,
    fallbackToRoot: policy.workflow?.fallbackToRoot ?? false,
  }
  const editWorkflow = (next: Partial<typeof workflow>) => draft.edit({ ...policy, workflow: { ...workflow, ...next } })
  return <form className="dt-form dt-block" onSubmit={e => { void draft.submit(e) }}>
    <Fields disabled={draft.busy}>
      <div className="dt-block-head">
        <h3 className="dt-block-title">{t('workflowTriage')}<InfoTip text={t('workflowTriageHint')} /></h3>
        <Button type="button" onClick={() => editWorkflow({ roster: 'maintainers', maintainersFile: 'MAINTAINERS', prByPath: true, fallbackToRoot: false, requireCiForMerge: true })}>
          {t('govRestoreDefaults')}
        </Button>
      </div>
      <Field label={t('workflowRoster')} hint={t('workflowRosterHint')}>
        <SegmentedControl label={t('workflowRoster')} value={workflow.roster}
          onChange={roster => editWorkflow({ roster })}
          options={(['maintainers', 'owners', 'either'] as const).map(item => ({ value: item, label: t(`workflowRoster.${item}`) }))} />
      </Field>
      <div className="dt-switch-row">
        <div className="dt-field-head">{t('workflowPrByPath')}<InfoTip text={t('workflowPrByPathHint')} /></div>
        <Switch checked={workflow.prByPath} onChange={prByPath => editWorkflow({ prByPath })} label={t('workflowPrByPath')} />
      </div>
      <div className="dt-switch-row">
        <div className="dt-field-head">{t('workflowFallbackToRoot')}<InfoTip text={t('workflowFallbackToRootHint')} /></div>
        <Switch checked={workflow.fallbackToRoot} onChange={fallbackToRoot => editWorkflow({ fallbackToRoot })} label={t('workflowFallbackToRoot')} />
      </div>
      <div className="dt-switch-row">
        <div className="dt-field-head">{t('workflowRequireCiForMerge')}<InfoTip text={t('workflowRequireCiForMergeHint')} /></div>
        <Switch checked={workflow.requireCiForMerge} onChange={requireCiForMerge => editWorkflow({ requireCiForMerge })} label={t('workflowRequireCiForMerge')} />
      </div>
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

export function CiDoctorSettingsPage() {
  return <CiDoctorBlock />
}

export function StaleSettingsPage() {
  return <StaleBlock />
}

/** Slimmed non-policy operational tools page inside Settings: corpus indexing, manual stale sweep, and advanced plugin model/prompt links. */
export function GovernanceOpsPage() {
  const { t, call, navigate } = usePanel()
  const [sweeping, setSweeping] = useState(false)
  const [sweepMsg, setSweepMsg] = useState('')

  const runSweep = async () => {
    setSweeping(true)
    setSweepMsg('')
    try {
      const res = await call('POST community/stale/sweep')
      setSweepMsg(`已巡检 ${res.scanned} 条 · 提醒 ${res.warned} 条 · 关闭 ${res.closed} 条`)
    } finally { setSweeping(false) }
  }

  return <div className="dt-section">
    <div className="dt-banner dt-policy-ref">
      <div className="dt-policy-ref-main">
        <strong>治理规则与 9 节点社区治理流水线已统一收敛至「策略中心」管理</strong>
        <span className="dt-hint">本页仅保留语料库同步/重建索引、手动沉寂巡检以及多评审 Agent 提示词/模型等非策略运维工具。</span>
      </div>
      <button type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => navigate(policyCenterRoute('business'))}>
        前往策略中心 →
      </button>
    </div>

    <CorpusStatusSection />

    <section className="dt-card">
      <div className="dt-status-head">
        <div>
          <strong>沉寂单手动巡检</strong>
          <div className="dt-hint">立即扫描开放的 Issue/PR，按策略中心配置的沉寂规则执行提醒或关闭。</div>
        </div>
        <Button type="button" disabled={sweeping} onClick={() => { void runSweep() }}>{t('govStaleSweepNow')}</Button>
      </div>
      {sweepMsg && <p className="dt-hint dt-mono">{sweepMsg}</p>}
    </section>

    <section className="dt-card">
      <strong>插件模型与高级模板细项</strong>
      <p className="dt-hint">如需微调各插件专属的大模型选择、评审 Agent 提示词或自定义标签文案，可从下方进入对应细项页：</p>
      <div className="dt-actions">
        {([
          ['guard', '准入风控标签与白名单'],
          ['review', '多评审 Agent 提示词与模型'],
          ['dedup', '查重模型与标签'],
          ['check', 'Issue/PR 规范检查细项'],
          ['verify', '验证与沙箱命令'],
          ['triage', '首响与打标模型'],
          ['workflow', '分诊分流与工作流细项'],
          ['ci', 'CI 诊断模型'],
          ['stale', '沉寂标签与豁免'],
        ] as const).map(([grp, label]) => (
          <button key={grp} type="button" className="dt-btn dt-btn-sm dt-btn-outline" onClick={() => navigate(settingsRoute(grp), true)}>
            {label} →
          </button>
        ))}
      </div>
    </section>
  </div>
}
