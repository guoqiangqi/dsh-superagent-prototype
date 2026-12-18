// @vitest-environment jsdom
// The Settings groups, drafts, save bars and history.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Fields } from '../src/client/settings-kit.tsx'
import { expect, it, onTestFinished } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, settle, all, find, tab, click, type, text, field } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
it('keeps a person\'s own value where another save changed the same setting, and says so', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await type(field<HTMLInputElement>(zh.maxWorkers), '6')
  server.settings = { ...server.settings, executor: { ...server.settings.executor, maxWorkers: 4 } }
  server.revisions.executor = 1
  await click(zh.save)
  expect(document.querySelector('.dt-savebar [role="alert"]')?.textContent).toBe(zh.saveConflict)
  expect(field<HTMLInputElement>(zh.maxWorkers).value).toBe('6')
  await click(zh.save)
  expect(server.settings.executor.maxWorkers).toBe(6)
})

it('saves the Eval block on the Policy settings and the Executor with its execution environment on the Execution settings, each against its own revision', async () => {
  await mount()
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await click(zh['mode.auto'])
  await type(field<HTMLInputElement>(zh.evalTimeout), '180')
  const [provider, model] = all('.dt-model select')
  await type(provider as HTMLSelectElement, 'worker-provider'); await type(model as HTMLSelectElement, 'worker-model')
  await click(zh.save)
  expect(server.settings.eval).toEqual({ mode: 'auto', timeoutSeconds: 180, model: { provider: 'worker-provider', model: 'worker-model' } })
  await click(find(zh['promptPart.runtime/work'], '.dt-settings-link'))
  await type(field<HTMLInputElement>(zh.maxWorkers), '5')
  // An empty root uses the default directory, which the field names instead of looking set.
  expect(field<HTMLInputElement>(zh.executionDirectory).closest('.dt-field')!.querySelector('small')?.textContent).toBe('留空时用 /srv/dsh-superagent/work')
  await type(field<HTMLInputElement>(zh.executionDirectory), '/srv/work')
  // A variable picked from the list goes where the caret is in the prepare command.
  const prepare = field<HTMLTextAreaElement>(zh.prepareCommand)
  await type(prepare, 'git worktree add ')
  prepare.setSelectionRange(17, 17)
  await click('可用的环境变量 3')
  expect(all('.dt-table tbody tr').map(row => row.textContent)).toEqual(['DSH_SUPERAGENT_DIR工单的执行目录执行器', 'DSH_SUPERAGENT_NAME工单短名执行器',
    'DSH_SUPERAGENT_GITHUB_REPOSITORY仓库GitHub · 已关闭'])
  await click('DSH_SUPERAGENT_DIR')
  expect(field<HTMLTextAreaElement>(zh.prepareCommand).value).toBe('git worktree add "$DSH_SUPERAGENT_DIR"')
  await type(field<HTMLInputElement>(zh.blockedCommands), 'gh-personal  gh.other')
  const [workerProvider, workerModel, effort] = all('.dt-model select')
  await type(workerProvider as HTMLSelectElement, 'worker-provider'); await type(workerModel as HTMLSelectElement,
    'worker-model'); await type(effort as HTMLSelectElement, 'high')
  expect([...(effort as HTMLSelectElement).querySelectorAll('option')].map(option => option.getAttribute('value')).filter(Boolean)).toEqual(['high'])
  await click(zh.save)
  expect(server.settings.executor).toEqual({ maxWorkers: 5, directory: '/srv/work', defaultForge: 'github',
    prepare: 'git worktree add "$DSH_SUPERAGENT_DIR"', blockedCommands: ['gh-personal', 'gh.other'], model: { provider: 'worker-provider',
      model: 'worker-model', reasoningEffort: 'high' } })
  expect(server.requests.filter(request => request.method === 'PUT').map(request => request.path)).toEqual(['settings/eval',
    'settings/executor'])
})

it('loads configuration history on demand with localized changes, Source field labels and notified Tickets', async () => {
  server.history = { current: 3, policyVersion: 'abcdef1234567890', items: [{ revision: 3, savedAt: '2026-09-22T00:00:00Z',
    source: 'sync', policyVersion: 'abcdef1234567890', policyChanged: true, notified: [{ id: 't1', title: '修复回归' }], block: 'policy',
    changes: [{ code: 'mode', from: 'off', to: 'observe' }, { code: 'sourceRowsAdded', source: 'feishu', field: 'allowed', items: ['Bob'],
      part: true }, { code: 'sourceField', source: 'feishu', field: 'syncChat', from: '', to: 'oc_team', part: true }] }] }
  await mount()
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(server.requests.some(request => request.path === 'policy/history')).toBe(false)
  await click(zh.configHistory)
  for (const expected of ['第 3 次保存 · 从群同步', '生成策略版本 abcdef12', '接单模式：关闭 → 仅观察', '飞书 · 能发起工作的飞书用户 新增：Bob', '飞书 · 同步来源群：未设置 → oc_team',
    '因策略变更通知了 1 个进行中的工单：修复回归']) expect(text()).toContain(expected)
})

it('shows save and discard only while a settings block has edits, at the end of that block', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(all('.dt-savebar')).toHaveLength(0)
  await type(field<HTMLInputElement>(zh.maxWorkers), '6')
  expect(all('.dt-savebar')).toHaveLength(1)
  await type(field<HTMLInputElement>(zh.maxWorkers), '3')
  expect(all('.dt-savebar')).toHaveLength(0)
  await type(field<HTMLInputElement>(zh.maxWorkers), '6')
  await click(zh.discard)
  expect(all('.dt-savebar')).toHaveLength(0)
  // A save submitted from a field keeps the focus there; one from the bar hands it to the block when the bar closes.
  const workers = field<HTMLInputElement>(zh.maxWorkers)
  await type(workers, '5')
  workers.focus()
  await act(async () => { workers.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.executor.maxWorkers).toBe(5)
  expect(document.activeElement).toBe(workers)
  await type(workers, '4')
  const save = find(zh.save)
  save.focus()
  await click(save)
  expect(all('.dt-savebar')).toHaveLength(0)
  expect(document.activeElement).toBe(workers.form)
  await click(find(zh['term.source'], '.dt-settings-link'))
  expect(all('.dt-savebar')).toHaveLength(0)
  const github = all('.dt-card').find(card => card.querySelector('.dt-card-title')?.textContent === 'GitHub')!
  await type(field<HTMLInputElement>('智能体的 GitHub CLI'), 'gh-other')
  expect(github.lastElementChild!.classList.contains('dt-savebar')).toBe(true)
  // The agent CLI is read by setup, so the bar warns that saving restarts dsh-superagent and interrupts running work.
  expect(github.lastElementChild!.textContent).toContain('2 个进行中的派工会中断')
})

it('gives the focus back to the field that had it once a block\'s save ends', async () => {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  onTestFinished(() => { act(() => { root.unmount() }); container.remove() })
  const render = (disabled: boolean) => act(async () => { root.render(<Fields disabled={disabled}><input aria-label="value" /></Fields>) })
  await render(false)
  const input = container.querySelector('input')!
  input.focus()
  await render(true)
  // jsdom does not blur a control when it becomes disabled; move focus away manually.
  const elsewhere = document.createElement('button'); document.body.append(elsewhere); elsewhere.focus(); elsewhere.remove()
  expect(document.activeElement).toBe(document.body)
  await render(false)
  expect(document.activeElement).toBe(input)
})

it('lists the settings groups stages first, opens each stage\'s group from its status, and returns to the last group opened',
  async () => {
  await mount()
  await click(tab(zh['tab.settings']))
  expect(all('.dt-settings-link').map(link => link.textContent)).toEqual(['来源', '评估', '执行', '提示词', '部署', '治理工具运维'])
  expect(all('.dt-nav-group').map(group => group.textContent)).toEqual([zh.settingsNavCore, zh.settingsNavSystem])
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['term.source'])
  for (const [tab, group] of [['来源', '来源'], ['评估', '评估'], ['执行', '执行']] as const) {
    await click(find(tab, '[role="tab"]'))
    await click(find(zh['tab.settings'], '.dt-status-head button'))
    expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(group)
  }
  // The Trigger stage has no settings, so its status offers none.
  await click(tab(zh['tab.trigger']))
  expect(all('.dt-status-head button').map(button => button.textContent)).not.toContain(zh['tab.settings'])
  await click(tab(zh['tab.settings']))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['promptPart.runtime/work'])
  await click(tab(zh['tab.trigger']))
  await remount()
  await click(tab(zh['tab.settings']))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['promptPart.runtime/work'])
})

it('renders the governance pipeline strip, sub-tabs, KPI cards, and saves complete guard/ci-doctor/stale fields with recommended defaults',
  async () => {
  await mount()
  // Overview splits into Service Board (default) and Community Board (6 KPI cards + 3 SVG donut charts + local corpus stats).
  expect(find(zh.overviewServiceBoard, '.dt-subtab').getAttribute('aria-pressed')).toBe('true')
  await click(find(zh.overviewCommunityBoard, '.dt-subtab'))
  expect(all('.dt-kpi-card')).toHaveLength(6)
  expect(all('.dt-donut-card')).toHaveLength(3)
  expect(text()).toContain(zh.dedupCorpusTitle)
  await click(tab(zh['tab.settings']))
  // Open Governance Ops page -> jump into advanced Intake Guard detail page and verify the 9-node Governance Pipeline bar.
  await click(find(zh['settingsGroup.ops'], '.dt-settings-link'))
  expect(text()).toContain(zh.dedupCorpusTitle)
  await click(find('准入风控标签与白名单 →', 'button'))
  expect(all('.dt-pipeline-node')).toHaveLength(9)
  expect(all('.dt-pipeline-parallel .dt-pipeline-node').map(el => el.textContent)).toEqual([zh.govStageVerify, zh.govStageTriage, zh.govStageWorkflow])
  // Apply recommended defaults, edit quarantineLabel & trustedLogins, and save.
  await click(zh.govRestoreDefaults)
  await type(field<HTMLInputElement>(zh.govGuardQuarantineLabel), 'quarantine-review')
  await type(field<HTMLInputElement>(zh.govGuardTrustedLogins), 'alice, bob')
  await click(zh.save)
  expect(server.settings.guard).toMatchObject({
    enabled: true,
    quarantineLabel: 'quarantine-review',
    trustedLogins: ['alice', 'bob'],
  })
  // Jump to CI Doctor directly from the Governance Pipeline bar and verify maxReruns + gate-rules-db note.
  await click(find(zh.govStageCiDoctor, '.dt-pipeline-node'))
  expect(text()).toContain('gate-rules-db')
  await type(field<HTMLInputElement>(zh.govCiDoctorMaxReruns), '3')
  await click(zh.save)
  expect(server.settings.ciDoctor.maxReruns).toBe(3)
  // Jump to Stale Lifecycle and save exemptLabels & scanIntervalMinutes.
  await click(find(zh.govStageStale, '.dt-pipeline-node'))
  await type(field<HTMLInputElement>(zh.govStaleExemptLabels), 'pinned, vip')
  await type(field<HTMLInputElement>(zh.govStaleScanInterval), '120')
  await click(zh.save)
  expect(server.settings.stale.exemptLabels).toEqual(['pinned', 'vip'])
  expect(server.settings.stale.scanIntervalMinutes).toBe(120)
  // Verify & Analyze exposes default-OFF Issue validity verification, read-only source attribution, and sandbox verification.
  await click(find(zh.govStageVerify, '.dt-pipeline-node'))
  await click(zh.govVerifyValidity)
  await click(zh.govVerifySourceAttr)
  await click(zh.govVerifySandbox)
  await type(field<HTMLInputElement>(zh.govVerifySandboxTimeout), '90')
  await click(zh.save)
  expect(server.settings.autoResponder).toMatchObject({
    verifyValidity: true,
    sourceAttribution: true,
    sandboxVerify: true,
    sandboxTimeoutSeconds: 90,
  })
  // Spec Checks combines both Issue spec check and PR pre-review gate and also displays the Governance Pipeline bar.
  await click(find(zh.govStageCheck, '.dt-pipeline-node'))
  expect(all('.dt-pipeline-node')).toHaveLength(9)
  expect(text()).toContain(zh.checkTitle)
  expect(text()).toContain(zh.govPrCheckTitle)
  // Multi-repo Projects is unified inside Source settings as a dedicated sub-tab.
  await click(find(zh['settingsGroup.source'], '.dt-settings-link'))
  await click(find(zh.sourceSubtabProjects, '[role="tab"]'))
  expect(text()).toContain(zh.govProjectAddCard)
})

it('shows PolicyInheritanceBar on existing pages, deep-links into the matching Policy Center section, and runs RBAC/YAML tools', async () => {
  await mount()
  await click(tab(zh['tab.settings']))
  // Open Governance Ops -> Intake Guard detail page and verify PolicyInheritanceBar shows synced status, live effective summary, Sync Now, Decision jump, and deep-link jump
  await click(find(zh['settingsGroup.ops'], '.dt-settings-link'))
  await click(find('准入风控标签与白名单 →', 'button'))
  expect(text()).toContain(zh.policyRefPrefix)
  expect(text()).toContain('准入风控底线')
  expect(text()).toContain(zh.policyRefEffectiveSummary)
  expect(text()).toContain('burst_limit_per_10m=10')
  expect(text()).toContain(zh.policyRefSyncNow)
  expect(text()).toContain(`${zh.policyRefOpenSop} →`)
  await click(find(zh.policyRefSyncNow, 'button'))
  expect(server.requests.some(r => r.method === 'POST' && r.path === 'policy/sync-settings')).toBe(true)
  await click(find(`${zh.policyRefJump} →`, 'button'))
  // Deep-linked directly into top-level Policy Center tab (right after Settings), Service tab highlighting `guard`
  expect(tab(zh['tab.policy-center']).getAttribute('aria-selected')).toBe('true')
  const guardSection = document.querySelector('[data-policy-section="guard"]')
  expect(guardSection).toBeTruthy()
  expect(guardSection?.textContent).toContain('仓库 YAML')
  // Horizontal multi-tier comparison columns (L-Sys | L-Org | L-Repo | Effective)
  expect(guardSection?.textContent).toContain(zh.policyCenterColSys)
  expect(guardSection?.textContent).toContain(zh.policyCenterColOrg)
  expect(guardSection?.textContent).toContain(zh.policyCenterColRepo)
  expect(guardSection?.textContent).toContain(zh.policyCenterColEffective)
  expect(text()).toContain(`${zh.policyCenterRevision} #1`)
  expect(text()).not.toContain('社区管理者（本机）')
  // Switch to Business Policies sub-view inside Rule Config and verify the 9-node Community Governance Pipeline with tier badges
  await click(find(zh.policyCenterTabBusiness, 'button'))
  expect(all('.dt-pipeline-node')).toHaveLength(9)
  expect(all('.dt-pipeline-parallel .dt-pipeline-node')).toHaveLength(3)
  expect(text()).toContain(zh.govStageDedup)
  expect(text()).toContain(zh.govStageStale)
  expect(text()).toContain('兜底默认')
  expect(text()).toContain('硬底线')
  // Clicking a pipeline node filters the comparison matrix to that exact node (node also displays its source tier badge)
  const reviewNode = all('.dt-pipeline-node').find(el => el.textContent?.includes(zh.govStageReview))!
  expect(reviewNode).toBeTruthy()
  expect(reviewNode.querySelector('.dt-tag')).toBeTruthy()
  await click(reviewNode)
  expect(document.querySelector('[data-policy-section="review"]')).toBeTruthy()
  expect(document.querySelector('[data-policy-section="dedup"]')).toBeNull()
  // Round-trip jump back to Settings from Rule Config -> Service -> execution
  await click(find(zh.policyCenterTabService, 'button'))
  await click(find(`${zh.policyRefBackToSetting} →`, 'button'))
  // Execution settings page also links into Policy Center -> Rule Config -> sandbox tool guard section
  await click(find(zh['settingsGroup.execution'], '.dt-settings-link'))
  expect(text()).toContain('单调工具守卫与沙箱隔离')
  await click(find(`${zh.policyRefJump} →`, 'button'))
  expect(document.querySelector('[data-policy-section="sandbox"]')).toBeTruthy()
  // Re-enter Policy Center from top-level tab and test Decision Board (Stats & Details) + Rule Config (SOP & YAML Workbench)
  await click(tab(zh['tab.policy-center']))
  // SOP lives inside Rule Config
  await click(find(zh.policyCenterDecisionTabSop, 'button'))
  expect(text()).toContain('Issue 接入、核验与分级响应规程')
  // YAML Workbench lives inside Rule Config
  await click(find(zh.policyCenterTabYaml, 'button'))
  await click(zh.policyCenterValidateYaml)
  expect(text()).toContain('VALID')
  await click(zh.policyCenterLoadRawRepoYaml)
  expect(text()).toContain('snap_test')
  // Decision Board focuses strictly on decision stats & live decision details (no simulator clutter)
  await click(find(zh.policyCenterSectionDecisions, '[role="tab"]'))
  expect(text()).toContain(zh.policyCenterDecisionsOverview)
  expect(text()).toContain(zh.policyCenterDecisionGatesTitle)
  expect(text()).toContain(zh.policyCenterDecisionLogTitle)
  expect(text()).toContain('dev-bob')
  expect(text()).not.toContain(zh.policyCenterDecisionQuickSim)
  expect(text()).not.toContain(zh.policyCenterRunDecision)
})

it('policy center splits cleanly into two top sections (Rule Config & Decision Board), each with its own dedicated overview', async () => {
  await mount()
  await click(tab(zh['tab.policy-center']))
  // Top-level two-section switcher is first: Rule Config & Decision Board
  expect(find(zh.policyCenterSectionRules, '[role="tab"]').getAttribute('aria-selected')).toBe('true')
  expect(find(zh.policyCenterSectionDecisions, '[role="tab"]').getAttribute('aria-selected')).toBe('false')
  // Rule Config shows Rules Overview + fixed-height scrollable repo list
  expect(text()).toContain(zh.policyCenterRulesOverview)
  expect(document.querySelector('.dt-policy-repo-scroll')).toBeTruthy()
  expect(text()).toContain('已选中')
  expect(text()).toContain(zh.policyRefRepoYamlLoaded)
  expect(document.querySelector('[data-policy-section] :is(input,select,textarea)')).toBeNull()
  expect(text()).not.toContain(zh.policyCenterSaveCommunity)
  expect(text()).not.toContain(zh.policyCenterSaveModule)
  await click(find(zh.policyCenterRefresh, 'button'))
  expect(server.requests.find(r => r.path === 'policy/refresh')?.body).toMatchObject({ repoKey: 'owner/repo' })
  const path = field<HTMLInputElement>('仓库 YAML 路径')
  await type(path, 'missing.yaml')
  const reads = () => server.requests.filter(r => r.path.startsWith('policy/effective')).length
  const before = reads()
  await click(document.querySelector<HTMLElement>('[data-source="repo"] button')!)
  expect(text()).toContain('file missing')
  expect(reads()).toBe(before)
  expect(path.value).toBe('missing.yaml')
  await type(path, 'rules/ops.yaml')
  await click(document.querySelector<HTMLElement>('[data-source="repo"] button')!)
  expect(server.requests.some(r => r.method === 'PUT' && r.path === 'policy/repo-path')).toBe(true)
  await click(find(zh.policyCenterTabBusiness, 'button'))
  expect(document.querySelector('[data-policy-section] :is(input,select,textarea)')).toBeNull()
  await click(find(zh.policyCenterTabYaml, 'button'))
  await click(find('导入当前仓库', 'button'))
  expect(server.requests.some(r => r.method === 'POST' && r.path === 'policy/import-repo-yaml')).toBe(true)
  await click(find('导入并广播全仓', 'button'))
  expect(text()).toContain('已保存并广播至 1 个仓库：default')
  // Switch to Decision Board and verify Decisions Overview + 5-gate pipeline, repo selector & live decision details
  await click(find(zh.policyCenterSectionDecisions, '[role="tab"]'))
  expect(text()).toContain(zh.policyCenterDecisionsOverview)
  expect(text()).toContain(zh.policyCenterDecisionGatesTitle)
  expect(text()).toContain(zh.policyCenterDecisionLogTitle)
  expect(document.querySelector(`select[aria-label="${zh.policyCenterInspectRepoLabel}"]`)).toBeTruthy()
})

it('uses the returned revision after a failed repository path change', async () => {
  await mount()
  await click(tab(zh['tab.policy-center']))
  await type(field<HTMLInputElement>('仓库 YAML 路径'), 'missing.yaml')
  await click(document.querySelector<HTMLElement>('[data-source="repo"] button')!)
  expect(text()).toContain('file missing')
  await click(find(zh.policyCenterTabYaml, 'button'))
  await click(find('导入当前仓库', 'button'))
  expect(server.requests.find(r => r.path === 'policy/import-repo-yaml')?.body).toMatchObject({ expectedRevision: 87 })
})

it('sends independent source scopes and validates each community editor', async () => {
  await mount()
  await click(tab(zh['tab.policy-center']))
  expect(all('.dt-policy-source').map(row => row.getAttribute('data-source'))).toEqual(['service', 'business', 'repo'])
  for (const [scope, name, repo] of [['service', '服务', 'cann/infrastructure'], ['business', '业务', 'cann/community']] as const) {
    await type(field<HTMLInputElement>(name + '层仓库'), repo)
    await click(document.querySelector<HTMLElement>('[data-source="' + scope + '"] button')!)
    expect(server.requests.filter(r => r.path === 'policy/pull-community').at(-1)?.body).toMatchObject({ scope, repo })
  }
  await click(find(zh.policyCenterTabYaml, 'button'))
  for (const [scope, name] of [['service', '服务'], ['business', '业务']]) {
    await click(find('校验' + name + ' YAML', 'button'))
    expect(server.requests.filter(r => r.path === 'policy/validate').at(-1)?.body).toMatchObject({ level: 'community-' + scope })
    await click(find('导入' + name + '层并广播', 'button'))
    expect(server.requests.filter(r => r.path === 'policy/community').at(-1)?.body).toMatchObject({ scope })
  }
})
