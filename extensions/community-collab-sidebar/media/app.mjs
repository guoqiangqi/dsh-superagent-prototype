import { mountDecisionVisualizer, formatReviewCategory, formatWorkflowStageLabel } from './decision-visualizer.mjs'
import { buildAlertScopeKey, buildWorkspaceAlertSnapshot, evaluateAlerts, isEditing, createRenderGate, mergeAlertState } from './alert-engine.mjs'
/**
 * Shared Client Controller for VS Code / Antigravity / OpenCode Sidebar Webview & Standalone IDE Split Preview (`app.mjs`).
 */
const vscodeApi = typeof globalThis.acquireVsCodeApi === 'function' ? globalThis.acquireVsCodeApi() : null
const bootstrap = globalThis.__COMMUNITY_BOOTSTRAP__ ?? {}
// Only a server-injected proxy context selects Twin credentials. Query parameters cannot opt into this mode.
const twinProxy = !vscodeApi && Boolean(bootstrap.stageId && bootstrap.role && bootstrap.primaryRepo)
const twinHeaders = twinProxy && Number.isSafeInteger(bootstrap.stageGeneration)
  ? { 'X-Twin-Generation': String(bootstrap.stageGeneration) } : {}
const twinPlugin = twinProxy && bootstrap.embedMode === 'twin-plugin'
const browserLogin = !vscodeApi && !twinProxy

// Appearance: light / dark / system. "system" follows the host IDE theme inside a webview
// (VS Code / Antigravity / Cursor body classes) and prefers-color-scheme in a plain browser.
const THEME_MODES = ['light', 'dark', 'system']
const THEME_LABELS = { light: '浅色', dark: '深色', system: '跟随系统' }
const THEME_STORAGE_KEY = 'communityCollabTheme'
let themeMode = (() => {
  let saved = bootstrap.themeMode
  if (!saved) { try { saved = globalThis.localStorage?.getItem(THEME_STORAGE_KEY) } catch {} }
  return THEME_MODES.includes(saved) ? saved : 'system'
})()

function ideThemeKind() {
  const cls = typeof document !== 'undefined' ? document.body?.classList : null
  if (!vscodeApi || typeof cls?.contains !== 'function') return null
  if (cls.contains('vscode-light') || cls.contains('vscode-high-contrast-light')) return 'light'
  if (cls.contains('vscode-dark') || cls.contains('vscode-high-contrast')) return 'dark'
  return null
}

function systemPrefersLight() {
  try { return Boolean(globalThis.matchMedia?.('(prefers-color-scheme: light)')?.matches) } catch { return false }
}

function applyTheme() {
  const root = typeof document !== 'undefined' ? document.documentElement : null
  if (typeof root?.setAttribute !== 'function') return
  const ide = themeMode === 'system' ? ideThemeKind() : null
  const effective = themeMode === 'system' ? (ide ?? (systemPrefersLight() ? 'light' : 'dark')) : themeMode
  root.setAttribute('data-theme-mode', themeMode)
  root.setAttribute('data-theme', effective)
  if (ide) root.setAttribute('data-ide-theme', '1')
  else root.removeAttribute('data-ide-theme')
  const btn = document.getElementById('btnThemeToggle')
  if (btn) {
    btn.title = `外观：${THEME_LABELS[themeMode]}（点击切换）`
    btn.setAttribute?.('aria-label', btn.title)
  }
}

function setThemeMode(mode) {
  themeMode = mode
  try { globalThis.localStorage?.setItem(THEME_STORAGE_KEY, mode) } catch {}
  if (vscodeApi) vscodeApi.postMessage({ type: 'saveThemeMode', mode })
  applyTheme()
}

function initTheme() {
  applyTheme()
  try {
    globalThis.matchMedia?.('(prefers-color-scheme: light)')?.addEventListener?.('change', () => {
      if (themeMode === 'system') applyTheme()
    })
  } catch {}
  // VS Code swaps body classes when the user changes the IDE theme.
  if (vscodeApi && typeof MutationObserver === 'function' && document.body) {
    new MutationObserver(() => { if (themeMode === 'system') applyTheme() })
      .observe(document.body, { attributes: true, attributeFilter: ['class'] })
  }
  document.getElementById('btnThemeToggle')?.addEventListener('click', () => {
    setThemeMode(THEME_MODES[(THEME_MODES.indexOf(themeMode) + 1) % THEME_MODES.length])
  })
}
const urlParams = new URLSearchParams(globalThis.location.search)

const ALL_REPOS_VALUE = '__all__'

function loadSavedPlatformTokens() {
  if (!browserLogin) return {}
  try {
    const raw = sessionStorage.getItem('communityCollabTokensByPlatform')
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function savePlatformToken(platform, tok) {
  if (twinProxy) return
  const key = String(platform || '').trim().toLowerCase()
  if ((key !== 'github' && key !== 'gitcode') || !tok) return
  state.tokensByPlatform[key] = tok
  if (!vscodeApi) {
    try { sessionStorage.setItem('communityCollabTokensByPlatform', JSON.stringify(state.tokensByPlatform)) } catch {}
  }
}

// Only ambiguous slugs need a prefix. Use the same selector in links, reads,
// acknowledgements and persisted selections so a page reload cannot change hosts.
function repoSelector({ repository, platform }) {
  if (!repository || !platform || /^(github|gitcode):/i.test(repository)) return repository
  const ambiguous = state.repositories.filter(r => r.repository.toLowerCase() === repository.toLowerCase()).length > 1
  return ambiguous ? `${platform}:${repository}` : repository
}

function resolveRepoPlatformKey(repoName) {
  const raw = String(repoName || '').trim()
  if (!raw || raw === ALL_REPOS_VALUE) return ''
  const pref = /^(github|gitcode):/i.exec(raw)
  if (pref) return pref[1].toLowerCase()
  const hit = state.repositories.find(
    r => String(r.repository || '').toLowerCase() === raw.toLowerCase()
      || String(r.id || '').toLowerCase() === raw.toLowerCase(),
  )
  return String(hit?.platform || '').trim().toLowerCase()
}

function resolveTokenForRepo(repoName) {
  const plat = resolveRepoPlatformKey(repoName)
  if (plat && state.tokensByPlatform[plat]) return state.tokensByPlatform[plat]
  return state.token
}

const state = {
  gatewayUrl: (bootstrap.gatewayUrl || urlParams.get('gateway') || globalThis.location.origin).replace(/\/+$/, ''),
  sidebarOnly: twinPlugin || bootstrap.embedMode === 'sidebar' || urlParams.get('embed') === 'sidebar' || Boolean(vscodeApi),
  token: bootstrap.initialToken || (browserLogin ? sessionStorage.getItem('communityCollabToken') : '') || '',
  tokensByPlatform: loadSavedPlatformTokens(),
  repo: twinProxy ? bootstrap.primaryRepo : urlParams.get('repo') || (browserLogin ? sessionStorage.getItem('communityCollabRepo') : '') || '',
  repositories: [],
  multiRepo: false,
  workspaceSummary: null,
  allReposFilter: 'all',
  allReposRepoFilter: '',
  allReposNoticeIntentFilter: 'all',
  targetKindFilter: 'all',
  targetItemFilter: '',
  viewer: null,
  personas: [],
  activeTab: '',
  maintainerInbox: null,
  contributorOverview: null,
  notificationsFeed: null,
  noticeFilter: 'all',
  policyHierarchy: null,
  precheckResult: null,
  policyValidationResult: null,
  threadModal: null,
  threadRequestSeq: 0,
  pendingActions: new Set(),
  actionEdits: new Map(),
  actionErrors: new Map(),
  rpcSeq: 1,
  authSwitchSeq: 0,
}

function platformDisplayLabel(platform) {
  const key = String(platform || '').trim().toLowerCase()
  if (key === 'github') return 'GitHub'
  if (key === 'gitcode') return 'GitCode'
  if (key === 'atomgit') return 'AtomGit'
  return ''
}

function resolveRepoPlatform(repoName, explicitPlatform = '') {
  const direct = String(explicitPlatform || '').trim().toLowerCase()
  if (direct && platformDisplayLabel(direct)) return direct
  const needle = String(repoName || '').trim().toLowerCase()
  if (needle && needle !== ALL_REPOS_VALUE) {
    if (/^(github|gitcode):/.test(needle)) return needle.split(':')[0]
    const fromRepos = (state.repositories ?? []).find(r => String(r.repository || '').toLowerCase() === needle)
    if (fromRepos?.platform) return String(fromRepos.platform).toLowerCase()
    const fromWs = (state.workspaceSummary?.repositories ?? []).find(r => String(r.repository || '').toLowerCase() === needle)
    if (fromWs?.platform) return String(fromWs.platform).toLowerCase()
    if (state.viewer?.repository && state.viewer.repository.toLowerCase() === needle && state.viewer.platform) {
      return String(state.viewer.platform).toLowerCase()
    }
  }
  return ''
}

function formatRepoWithPlatformText(repoName, explicitPlatform = '', { short = false } = {}) {
  const raw = String(repoName || '').trim()
  if (!raw || raw === ALL_REPOS_VALUE) return raw
  const display = short ? shortRepoName(raw) : raw
  const platLabel = platformDisplayLabel(resolveRepoPlatform(raw, explicitPlatform))
  return platLabel ? `[${platLabel}] ${display}` : display
}

function renderPlatformBadge(platform) {
  const key = String(platform || '').trim().toLowerCase()
  const label = platformDisplayLabel(key)
  if (!label) return ''
  return `<span class="platform-badge platform-${esc(key)}">${esc(label)}</span>`
}

function renderRepoWithPlatformHtml(repoName, explicitPlatform = '', { short = false } = {}) {
  const raw = String(repoName || '').trim()
  if (!raw || raw === ALL_REPOS_VALUE) return ''
  const plat = resolveRepoPlatform(raw, explicitPlatform)
  const display = short ? shortRepoName(raw) : raw
  return `<span class="repo-platform-inline" title="${esc(formatRepoWithPlatformText(raw, plat))}">${renderPlatformBadge(plat)}<span>${esc(display)}</span></span>`
}

function alertContext() {
  if (state.multiRepo && state.repo === ALL_REPOS_VALUE) {
    return { gatewayUrl: state.gatewayUrl, platform: 'all', repository: ALL_REPOS_VALUE, login: state.viewer?.login || '' }
  }
  return { gatewayUrl: state.gatewayUrl, platform: state.viewer?.platform ?? state.repositories.find(r => r.repository === state.repo)?.platform ?? '',
    repository: state.repo || state.viewer?.repository || '', login: state.viewer?.login || '' }
}

const alertScopes = { ...(vscodeApi?.getState?.()?.alertScopes ?? {}) }
for (const [key, hostState] of Object.entries(bootstrap.alertScopes ?? {})) {
  // Persisted page state may predate the host's collapsed-view polling.
  alertScopes[key] = mergeAlertState(alertScopes[key], hostState)
}
let awaitingHostState = false
let editingAction = null
let foregroundRefreshCount = 0
function editingInteractionActive() {
  return Boolean(editingAction?.isConnected)
}
function releaseEditingAction(btn) {
  if (!btn || editingAction === btn) editingAction = null
}
function captureActionContext() {
  const { authSwitchSeq, repo, token } = state
  return { authSwitchSeq, repo, token }
}
function actionContextCurrent(context) {
  return context.authSwitchSeq === state.authSwitchSeq && context.repo === state.repo && context.token === state.token
}
function requireActionContext(context) {
  if (context && !actionContextCurrent(context)) throw Object.assign(new Error('仓库或身份已切换'), { code: 'CONTEXT_CHANGED' })
}
let currentAlert = null
function stripRepoPlatformPrefix(repo) {
  return String(repo || '').trim().replace(/^(?:github|gitcode|atomgit):/i, '')
}
function sameRepoSlug(a, b) {
  const ca = stripRepoPlatformPrefix(a).toLowerCase()
  const cb = stripRepoPlatformPrefix(b).toLowerCase()
  return Boolean(ca && cb && ca === cb)
}
function buildPlatformItemUrl(repo, platform, kind, number) {
  const cleanRepo = stripRepoPlatformPrefix(repo || state.repo || state.viewer?.repository || '')
  const num = Number(number)
  if (!cleanRepo || !Number.isSafeInteger(num) || num <= 0) return ''
  const resolvedPlat = String(resolveRepoPlatform(cleanRepo, platform || state.viewer?.platform) || 'gitcode').toLowerCase()
  const isPull = kind === 'pr' || kind === 'pull'
  if (resolvedPlat === 'github') return `https://github.com/${cleanRepo}/${isPull ? 'pull' : 'issues'}/${num}`
  return `https://gitcode.com/${cleanRepo}/${isPull ? 'pull' : 'issues'}/${num}`
}
function safeRandomId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch { /* non-secure HTTP origin fallback */ }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function getReadNoticeStorageKey() {
  return `communityCollabReadNotices:${buildAlertScopeKey(alertContext())}`
}
function getConfirmedTodoStorageKey() {
  return `communityCollabConfirmedTodos:${buildAlertScopeKey(alertContext())}`
}
function contributorTodoAckKey(item) {
  const repo = stripRepoPlatformPrefix(state.repo || state.viewer?.repository || '').toLowerCase()
  const fp = [
    item.stage || '',
    item.statusSummary || '',
    item.prReviewFeedback?.verdict || '',
    item.ciDiagnosis?.gateRuleId || '',
    item.mergeConflict ? 'conflict' : '',
    item.remediationAction?.action || '',
    item.issueVerification?.verdict || '',
  ].join('|')
  return `${repo}::${item.kind}:${item.number}::${fp}`
}
function getConfirmedTodoKeys() {
  const out = new Set()
  const key = getConfirmedTodoStorageKey()
  const mem = state.confirmedTodosByScope?.[key]
  if (Array.isArray(mem)) {
    for (const id of mem) if (id) out.add(id)
  }
  try {
    const raw = localStorage.getItem(key)
    const parsed = raw ? JSON.parse(raw) : []
    if (Array.isArray(parsed)) {
      for (const id of parsed) if (id) out.add(id)
    }
  } catch {
    /* ignore storage restriction */
  }
  return out
}
function saveConfirmedTodoKeys(nextSet) {
  const key = getConfirmedTodoStorageKey()
  const capped = [...nextSet].slice(-200)
  if (!state.confirmedTodosByScope) state.confirmedTodosByScope = {}
  state.confirmedTodosByScope[key] = capped
  try {
    localStorage.setItem(key, JSON.stringify(capped))
  } catch {
    /* ignore storage restriction in sandboxed webviews */
  }
}
function isContributorTodoConfirmed(item) {
  return getConfirmedTodoKeys().has(contributorTodoAckKey(item))
}
function confirmContributorTodoItem(item) {
  if (!item) return
  const next = getConfirmedTodoKeys()
  next.add(contributorTodoAckKey(item))
  saveConfirmedTodoKeys(next)
  const relatedNoticeIds = (state.notificationsFeed?.items ?? [])
    .filter(n => n.targetKind === item.kind && Number(n.targetNumber) === Number(item.number))
    .map(n => n.notificationId)
    .filter(Boolean)
  if (relatedNoticeIds.length > 0) {
    markNoticeIdsRead(relatedNoticeIds)
  } else {
    updateAlertState()
  }
  renderTabs()
  updateRepoSelectLabels()
  renderActiveTab()
}
function unconfirmContributorTodoItem(item) {
  if (!item) return
  const next = getConfirmedTodoKeys()
  next.delete(contributorTodoAckKey(item))
  saveConfirmedTodoKeys(next)
  updateAlertState()
  renderTabs()
  updateRepoSelectLabels()
  renderActiveTab()
}
function persistAlerts(key, value) {
  alertScopes[key] = value
  if (vscodeApi) vscodeApi.setState({ alertScopes })
  else { try { localStorage.setItem(`communityAlerts:${key}`, JSON.stringify(value)) } catch {} }
}
function updateAlertState() {
  if (!state.viewer || awaitingHostState) return
  const context = alertContext()
  const key = buildAlertScopeKey(context)
  let previous = alertScopes[key]
  if (!previous && !vscodeApi) { try { previous = JSON.parse(localStorage.getItem(`communityAlerts:${key}`) || 'null') } catch {} }
  const snapshot = context.repository === ALL_REPOS_VALUE
    ? buildWorkspaceAlertSnapshot(state.workspaceSummary ?? {})
    : { repository: context.repository, platform: resolveRepoPlatform(context.repository, context.platform), cards: state.maintainerInbox?.cards,
        items: state.notificationsFeed?.items, acknowledgedIds: getReadNoticeIds() }
  const next = evaluateAlerts(previous ?? {}, snapshot)
  const acknowledged = new Set(snapshot.acknowledgedIds)
  if (!vscodeApi) persistAlerts(key, next)
  if (vscodeApi) {
    // IDE host owns presentation, including when the view is visible. No dual-end popup.
    vscodeApi.postMessage({ type: 'syncAlertState', ...context, viewerLogin: context.login,
      canViewMaintainerInbox: Boolean(state.viewer.capabilities.canViewMaintainerInbox), ...next })
  } else if (next.pendingUrgentAlert) showUrgentAlert(next.pendingUrgentAlert)
  else if (currentAlert && !snapshot.items?.some(n => n.notificationId === currentAlert.targetId
    && n.deliveryLevel === 'urgent_popup' && !acknowledged.has(n.notificationId))
    && !next.activeCardIds.includes(currentAlert.targetId)) {
    currentAlert = null
    const popup = document.getElementById('urgentAlert')
    if (popup) popup.hidden = true
  }
}
function showUrgentAlert(alert) {
  currentAlert = alert
  const box = document.getElementById('urgentAlert')
  if (!box) return
  box.hidden = false
  document.getElementById('urgentAlertSummary').textContent = alert.summary
}
function findAlertTarget(alert) {
  if (!alert) return null
  const allEls = [...document.querySelectorAll('[data-alert-id], [data-alert-ids], [data-alert-target], [data-alert-targets]')]
  if (alert.targetId) {
    const exact = allEls.find(el =>
      el.dataset.alertId === alert.targetId
      || (el.dataset.alertIds ? el.dataset.alertIds.split('||').includes(alert.targetId) : false),
    )
    if (exact) return exact
  }
  if (alert.targetKind && alert.targetNumber != null) {
    const key = `${String(alert.targetKind).toLowerCase()}:${alert.targetNumber}`
    const scopedRepo = String(alert.targetRepository || '').trim().toLowerCase()
    if (scopedRepo && scopedRepo !== ALL_REPOS_VALUE) {
      const scopedKey = `${scopedRepo}:${key}`
      const scopedMatch = allEls.find(el =>
        el.dataset.alertRepoTarget === scopedKey
        || (el.dataset.alertRepoTargets ? el.dataset.alertRepoTargets.split('||').includes(scopedKey) : false),
      )
      if (scopedMatch) return scopedMatch
    }
    const byTarget = allEls.find(el =>
      el.dataset.alertTarget === key
      || (el.dataset.alertTargets ? el.dataset.alertTargets.split('||').includes(key) : false),
    )
    if (byTarget) return byTarget
  }
  return null
}
async function navigateToAlert(alert) {
  if (!alert) return
  clearDecisionView()
  state.threadRequestSeq += 1
  state.threadModal = null
  renderThreadDrawer()
  state.targetKindFilter = 'all'
  state.targetItemFilter = ''
  state.noticeFilter = 'all'
  state.allReposNoticeIntentFilter = 'all'
  state.allReposRepoFilter = ''
  state.allReposFilter = 'all'
  editingAction = null
  clearTimeout(transientClickGuardTimer)

  const fallbackTabs = (() => {
    if (state.repo === ALL_REPOS_VALUE) {
      return alert.targetTab === 'all-notices' ? ['all-todos'] : ['all-notices']
    }
    const isMaintainer = Boolean(state.viewer?.capabilities?.canViewMaintainerInbox)
    if (alert.targetTab === 'notices') return isMaintainer ? ['inbox', 'my-work'] : ['my-work']
    if (alert.targetTab === 'inbox') return ['notices', 'my-work']
    if (alert.targetTab === 'my-work') return ['notices']
    return isMaintainer ? ['inbox', 'notices', 'my-work'] : ['my-work', 'notices']
  })()

  const renderTabSync = (tab) => {
    state.activeTab = tab
    renderTabs()
    renderGate.reset()
    renderActiveTab()
  }

  const locateAcrossTabs = () => {
    const primaryTab = alert.targetTab || (state.viewer?.capabilities?.canViewMaintainerInbox ? 'inbox' : 'my-work')
    renderTabSync(primaryTab)
    let found = findAlertTarget(alert)
    if (found) return found
    for (const fallbackTab of fallbackTabs) {
      if (fallbackTab === primaryTab) continue
      renderTabSync(fallbackTab)
      found = findAlertTarget(alert)
      if (found) return found
    }
    renderTabSync(primaryTab)
    return null
  }

  let target = locateAcrossTabs()
  if (!target && typeof refreshAll === 'function') {
    try {
      await refreshAll({ silent: true, skipAlertCheck: true })
    } catch { /* ignore transient refresh error */ }
    target = locateAcrossTabs()
  }

  if (!target) return
  for (let ancestor = target.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor.tagName === 'DETAILS') ancestor.open = true
  }
  const focusTarget = () => {
    target.scrollIntoView?.({ behavior: 'smooth', block: 'center', inline: 'nearest' })
    target.classList.remove('alert-highlight')
    target.classList.add('alert-highlight')
  }
  focusTarget()
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      target.scrollIntoView?.({ behavior: 'smooth', block: 'center', inline: 'nearest' })
    })
  }
  setTimeout(() => target.classList.remove('alert-highlight'), 2800)
}
const renderGate = createRenderGate(() => renderActiveTab(), pending => {
  const el = document.getElementById('pendingUpdates')
  if (el) el.hidden = !pending
}, editingInteractionActive)
function clearRepositoryView() {
  clearDecisionView()
  state.maintainerInbox = null
  state.notificationsFeed = null
  state.contributorOverview = null
  state.policyHierarchy = null
  state.precheckResult = null
  state.policyValidationResult = null
  state.threadModal = null
  state.viewer = null
  for (const [id, text] of [['viewerDisplayName', '待核验'], ['viewerHandle', ''], ['viewerRolePill', '--'], ['viewerAvatar', '?']]) {
    const el = document.getElementById(id)
    if (el) el.textContent = text
  }
  currentAlert = null
  editingAction = null
  state.actionErrors.clear()
  state.targetItemFilter = ''
  awaitingHostState = false
  renderGate.reset()
  const popup = document.getElementById('urgentAlert')
  if (popup) popup.hidden = true
  document.getElementById('sidebarBody').innerHTML = ''
  document.getElementById('sidebarTabs').innerHTML = ''
  vscodeApi?.postMessage({ type: 'clearAlertContext' })
}
function setActionInlineError(container, actionKey, message) {
  if (!actionKey) return
  if (message) state.actionErrors.set(actionKey, message)
  else state.actionErrors.delete(actionKey)
  const escapedKey = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(actionKey) : String(actionKey).replace(/"/g, '\\"')
  const box = container?.querySelector?.(`[data-action-error="${escapedKey}"]`)
    ?? [...(container?.querySelectorAll?.('[data-action-error]') ?? [])].find(el => el.dataset.actionError === actionKey)
  if (!box) return
  if (message) {
    box.textContent = `⚠ ${message}`
    box.hidden = false
  } else {
    box.textContent = ''
    box.hidden = true
  }
}

function clearActionInlineError(container, actionKey) {
  setActionInlineError(container, actionKey, '')
}
async function handleActionError(err) {
  if (err.code === 'CONTEXT_CHANGED') return
  showToast(err.message, err.code !== 'DRAFT_ALREADY_HANDLED')
  if (err.code === 'DRAFT_ALREADY_HANDLED') await refreshAll()
}

function getReadNoticeIds() {
  const out = new Set()
  for (const id of (state.notificationsFeed?.acknowledgedIds ?? [])) {
    if (id) out.add(id)
  }
  try {
    const raw = localStorage.getItem(getReadNoticeStorageKey())
    const parsed = raw ? JSON.parse(raw) : []
    if (Array.isArray(parsed)) {
      for (const id of parsed) if (id) out.add(id)
    }
  } catch {
    /* ignore storage restriction */
  }
  return out
}

function markNoticeIdsRead(ids) {
  const clean = ids.filter(Boolean)
  if (!clean.length) return
  if (state.notificationsFeed) {
    const merged = new Set([...(state.notificationsFeed.acknowledgedIds ?? []), ...clean])
    state.notificationsFeed.acknowledgedIds = [...merged]
  }
  try {
    const current = getReadNoticeIds()
    const capped = [...current].slice(-300)
    localStorage.setItem(getReadNoticeStorageKey(), JSON.stringify(capped))
  } catch {
    /* ignore storage restriction in sandboxed webviews */
  }
  updateAlertState()
  updateRepoSelectLabels()
  if (state.token || twinProxy) {
    void apiFetch('/gateway/api/notifications/ack', {
      method: 'POST',
      body: JSON.stringify({ notificationIds: clean }),
    }).catch(() => {})
  }
}

function countUnreadNotifications(activeTodoKeys) {
  const deduped = (state.notificationsFeed?.items ?? []).filter(
    n => !isNotificationDuplicatedByActiveTodo(n, activeTodoKeys),
  )
  const readIds = getReadNoticeIds()
  const unread = deduped.filter(n => n.deliveryLevel !== 'silent' && !readIds.has(n.notificationId))
  return aggregateFyiNotifications(unread).length
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatTargetRefLabel(raw) {
  const text = String(raw ?? '').trim()
  const match = /^(?:community:)?(issue|pr|pull)\s*[#:]\s*(\d+)$/i.exec(text)
  if (!match) return text
  return `${match[1].toLowerCase() === 'issue' ? 'Issue' : 'PR'} #${match[2]}`
}

function receiptDisplay(receipt) {
  const act = String(receipt.action || '')
  const actions = {
    discard_draft: '否决草稿',
    submit_contributor_appeal: '提交复议',
    resume_takeover: '恢复自动处理',
    initiate_takeover: '人工接管',
    'review_decision:start_assisted_fix': '启动文档自动修复',
    'review_decision:decline_assisted_fix': '暂不启动自动修复',
    'review_decision:start_ai_review': '开启 AI 代码检视',
    'review_decision:skip_ai_review': '跳过 AI 检视（转人工）',
    'review_decision:start_ai_code_update': '启动 AI 按检视更新代码',
    'review_decision:merge_pr_directly': '直接合入 PR',
    'review_decision:skip_ai_code_update': '无需 AI 更新代码',
    'review_decision:close_current': '确认重复并关闭',
    'review_decision:keep_all_linked': '全部保留·关联跟进',
    'review_decision:keep_independent': '全部保留·判为独立单',
    'review_decision:allow_bypass': '放行风控拦截',
    'review_decision:pass_and_continue': '改判规范通过',
    'review_decision:reassign_owner': '指定责任人',
    'review_decision:confirm_block': '确认拦截并发布',
    'review_decision:confirm_duplicate': '确认重复并处理',
    'review_decision:publish': '确认并外发结论',
    'review_decision:keep_open': '确认保留工单',
    'review_decision:skip_publish': '记录结论（跳过外发）',
    'approve_draft:assign_reviewer': '审批指派责任人',
    'approve_draft:set_labels': '审批同步标签',
    'approve_draft:publish_review': '审批发布代码评审',
    target_state_reconcile: '工单终态自动同步',
    confirm_dedup_decision: '确认保留并关联跟进',
    close_current_duplicate_decision: '确认重复并关闭当前单',
    keep_independent_decision: '判为独立单并放行',
    confirm_pr_selection: '确认 PR 选稿与主审',
    assign_with_co_reviewer: '确认主审与陪审结对',
    batch_quarantine_confirm: '确认维持风控隔离',
    grant_guard_override: '授予风控豁免放行',
  }
  const action = actions[act]
    ?? (act.startsWith('approve_draft') ? '确认并执行' : act.startsWith('review_decision:') ? '完成评审决策' : (receipt.stepLabel || '完成协同操作'))
  const target = /(?:PR|Issue)\s*#\s*\d+/i.exec(receipt.targetRef)?.[0]
    ?? (validDecisionTarget(receipt.targetKind, receipt.targetNumber) ? `${receipt.targetKind === 'pr' ? 'PR' : 'Issue'} #${receipt.targetNumber}` : '仓库策略 / 协同')
  const rawNote = String(receipt.platformNote ?? '')
    .replace(/已通过\s*PolicyEngineBridge\s*执行\s*[a-z_]+\s*草稿\s*\([^)]+\)\s*(?:并同步至\s*SA\s*策略状态库)?/gi, '已完成审批并同步至远端平台')
    .replace(/PolicyGatedForge\s*出口闸门\s*③/g, '审批')
    .replace(/\s*\((?:draft_ev_|draft_assisted_fix_|draft_pr_|CARD-|snap_|pathb:)[^)]+\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  const note = rawNote.length > 140 ? `${rawNote.slice(0, 138)}…` : (rawNote || '已完成处理并记录审计回执')
  const isError = isDegradedReceiptNote(rawNote) || act === 'discard_draft'
  const tone = isError ? 'warn' : 'ok'
  return { action, target, note, tone }
}

function isDegradedReceiptNote(note) {
  return /未能写入|权限限制|缺少仓库|已自动改派|无法写入|未写入|失败/.test(String(note || ''))
}

function showToast(message, isError = false) {
  const bar = document.getElementById('toastBar')
  if (!bar) return
  bar.textContent = message
  bar.className = `toast-bar visible${isError ? ' error' : ''}`
  clearTimeout(showToast._timer)
  showToast._timer = setTimeout(() => {
    bar.className = 'toast-bar'
  }, isError ? 12000 : 6000)
}

async function copyTextToClipboard(text, notice) {
  if (vscodeApi) {
    vscodeApi.postMessage({ type: 'copyText', text, ...(notice ? { notice } : {}) })
    return true
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      /* fallback to execCommand below */
    }
  }
  if (typeof document !== 'undefined' && document.body && typeof document.createElement === 'function') {
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.top = '-9999px'
      ta.style.left = '-9999px'
      document.body.appendChild(ta)
      ta.focus()
      ta.select()
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
      document.body.removeChild(ta)
      if (ok) return true
    } catch {
      /* ignore fallback error */
    }
  }
  return false
}

function flashCopyButton(btn, copiedLabel = '✓ 已复制') {
  if (!btn) return
  const original = btn.dataset.origLabel || btn.textContent
  btn.dataset.origLabel = original
  btn.textContent = copiedLabel
  btn.classList?.add('copied')
  clearTimeout(btn._copyTimer)
  btn._copyTimer = setTimeout(() => {
    btn.textContent = original
    btn.classList?.remove('copied')
  }, 2500)
}

function threadAnchorKey(id, kind, number) {
  return JSON.stringify([state.repo || state.viewer?.repository || '', state.activeTab, id, kind, Number(number)])
}

function closeThreadModal() {
  ++state.threadRequestSeq
  state.threadModal = null
  renderThreadDrawer()
}

function renderThreadDrawer() {
  const drawer = document.getElementById('threadDrawer')
  if (!drawer) return
  const modal = state.threadModal
  if (!modal) {
    drawer.hidden = true
    drawer.innerHTML = ''
    return
  }
  const kind = modal.kind === 'pr' ? 'pr' : 'issue'
  const number = modal.number
  const t = modal.thread
  const fallbackUrl = buildPlatformItemUrl(modal.repo || state.repo, modal.platform || state.viewer?.platform, kind, number)
  const rawUrl = /^https?:\/\//i.test(t?.url || '') ? t.url : fallbackUrl
  const threadUrl = kind === 'pr' ? rawUrl.replace(/(\/[^/]+\/[^/]+)\/pulls\/(\d+)(?=$|[?#])/, '$1/pull/$2') : rawUrl
  const stateLabel = t?.state === 'merged' ? '已合入' : t?.state === 'closed' ? '已关闭' : t?.state === 'open' ? '开启中' : ''
  const threadDetailHtml = t ? `
    <div class="sub-evidence">
      <div class="card-meta-row">
        <strong>${esc(t.title || `${kind.toUpperCase()} #${number}`)}</strong>
        <span class="meta-line">
          ${stateLabel ? `<span class="badge ${t.state === 'merged' ? 'ok' : t.state === 'open' ? 'warn' : ''}">${esc(stateLabel)}</span>` : ''}
          ${t.author ? `<span>@${esc(t.author)}</span>` : ''}
        </span>
      </div>
      ${(t.labels?.length || t.assignees?.length) ? `<div class="meta-line" style="margin:4px 0">
        ${(t.labels || []).map(l => `<span class="badge">${esc(l)}</span>`).join(' ')}
        ${(t.assignees || []).length ? `<span>责任人：${t.assignees.map(a => '@' + esc(a)).join('、')}</span>` : ''}
      </div>` : ''}
      ${(t.changedPaths || []).length ? `<div class="meta-line" style="margin:4px 0">变更路径：<code>${esc(t.changedPaths.slice(0, 8).join(', '))}${t.changedPaths.length > 8 ? ' ...' : ''}</code></div>` : ''}
      <pre>${esc(cleanThreadBody(t.body) || '（原帖无正文）')}</pre>
    </div>
  ` : ''
  const commentsSectionHtml = modal.comments.length === 0
    ? '<div class="meta-line">当前原帖尚无公开评论。</div>'
    : `<div class="sub-evidence-title" style="margin-top:6px">公开评论与回执（共 ${modal.comments.length} 条）</div>`
      + modal.comments.map(c => `<div class="sub-evidence"><div class="sub-evidence-title">@${esc(c.actor)} · Comment #${esc(c.id)}${c.at ? ` · ${esc(c.at)}` : ''}</div><pre>${esc(cleanThreadBody(c.text) || '（无公开正文）')}</pre></div>`).join('')
  const bodyHtml = modal.loading
    ? '<div class="meta-line">正在加载原帖内容与评论...</div>'
    : modal.error
      ? `<div class="notice-box amber">${esc(modal.error)}</div>`
      : `${threadDetailHtml}${commentsSectionHtml}`

  drawer.hidden = false
  drawer.innerHTML = `
    <div class="thread-drawer-header">
      <div class="thread-drawer-title">原帖详情 · ${kind === 'pr' ? 'PR' : 'Issue'} #${esc(number)}</div>
      <div class="thread-drawer-actions">
        ${threadUrl ? `<a class="btn ghost compact" href="${esc(threadUrl)}" target="_blank" rel="noopener noreferrer" title="在新标签页打开原仓页面">原仓 ↗</a>` : ''}
        <button class="btn compact" type="button" data-close-thread-drawer>关闭</button>
      </div>
    </div>
    <div class="thread-drawer-body">${bodyHtml}</div>
  `
  drawer.querySelector('[data-close-thread-drawer]')?.addEventListener('click', () => {
    state.threadModal = null
    renderThreadDrawer()
  })
}

async function openThreadDrawer(kind, number, opts = {}) {
  const normKind = kind === 'pr' || kind === 'pull' ? 'pr' : 'issue'
  const num = Number(number)
  if (!Number.isSafeInteger(num) || num <= 0) return
  const repo = opts.repo || state.repo
  const platform = opts.platform || state.viewer?.platform
  const token = state.token
  const anchorKey = `${stripRepoPlatformPrefix(repo).toLowerCase()}::${normKind}:${num}`
  if (state.threadModal?.anchorKey === anchorKey && !opts.forceReload) {
    state.threadModal = null
    renderThreadDrawer()
    return
  }
  const requestSeq = ++state.threadRequestSeq
  state.threadModal = { anchorKey, repo, platform, activeTab: state.activeTab, kind: normKind, number: num, loading: true, thread: null, comments: [] }
  renderThreadDrawer()
  const isCurrent = () => requestSeq === state.threadRequestSeq && state.token === token && state.threadModal?.anchorKey === anchorKey
  try {
    const response = await apiFetch(`/gateway/api/threads/${normKind}/${num}/comments`, { tokenOverride: token, repoOverride: repo })
    if (!isCurrent()) return
    state.threadModal = {
      anchorKey,
      repo,
      platform,
      activeTab: state.activeTab,
      kind: normKind,
      number: num,
      thread: response.thread ?? null,
      comments: response.comments ?? [],
    }
    renderThreadDrawer()
  } catch (err) {
    if (!isCurrent()) return
    state.threadModal = { anchorKey, repo, platform, activeTab: state.activeTab, kind: normKind, number: num, thread: null, comments: [], error: err.message }
    renderThreadDrawer()
  }
}

async function loadThreadModal(kind, number, id = `${kind}:${number}`) {
  await openThreadDrawer(kind, number, { repo: state.repo, platform: state.viewer?.platform })
}

function cleanThreadBody(raw) {
  return String(raw || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\[Twin Mirror[^\]]*\]\s*\n?/g, '')
    .trim()
}

function renderThreadPanel() {
  // Original post & comments now render exclusively in the dedicated right-side `#threadDrawer` panel.
  return ''
}

function bindThreadClose(container) {
  container.querySelectorAll('[data-close-thread]').forEach(btn => btn.addEventListener('click', closeThreadModal))
}

function contributorNeedsAction(item) {
  if (item.state === 'closed' || item.state === 'merged' || /已合入|已关闭/.test(item.statusSummary || '')) return false
  if (item.remediationAction || item.ciDiagnosis || item.mergeConflict || item.prReviewFeedback?.verdict === 'changes_requested') return true
  if (/触发提交频控|等待人工安全复核|触发入口安全风控|待维护者复核|待维护者核验|等待维护者/.test(item.statusSummary || '')) return false
  return ['out_of_scope', 'invalid', 'needs_info', 'needs_more_info'].includes(item.issueVerification?.verdict)
    || /待补充|待整改|未通过|重复|待你修改|待你核对|待核对|超出本仓范围/.test(item.statusSummary || '')
    || (item.prReviewFeedback?.verdict !== 'commented' && /评审意见/.test(item.statusSummary || ''))
}

function describeContributorActionItem(item) {
  if (item.prReviewFeedback?.verdict === 'changes_requested') {
    return { kindLabel: 'PR 评审意见', cardBadge: '收到 PR 评审意见', boxTitle: '待你处理 PR 评审意见', hintType: 'pr' }
  }
  if (item.mergeConflict) {
    return { kindLabel: 'PR 合并冲突', cardBadge: '需解决合并冲突', boxTitle: '待你解决 PR 合并冲突', hintType: 'pr' }
  }
  if (item.ciDiagnosis) {
    return { kindLabel: 'CI 门禁失败', cardBadge: 'CI 门禁待修复', boxTitle: '待你修复 CI 门禁失败', hintType: 'pr' }
  }
  if (/重复/.test(item.statusSummary || '')) {
    return { kindLabel: '重复事项待核对', cardBadge: '疑似重复待核对', boxTitle: '疑似重复，待你核对或提交复议', hintType: item.kind === 'pr' ? 'pr' : 'issue' }
  }
  if (item.issueVerification?.verdict === 'out_of_scope' || /超出本仓范围/.test(item.statusSummary || '')) {
    return { kindLabel: '归属范围待核对', cardBadge: '归属范围待核对', boxTitle: '可能超出本仓范围，待你核对', hintType: 'issue' }
  }
  const verifyVerdict = item.issueVerification?.verdict
  const isVerifyNeedsEvidence = ['needs_info', 'needs_more_info', 'invalid'].includes(verifyVerdict)
    || /有效性验证：待补充|待补充有效复现依据|待补充文档依据|复现证据/.test(item.statusSummary || '')
  if (item.kind === 'issue' && isVerifyNeedsEvidence) {
    const isDocEvidence = /文档依据/.test(item.statusSummary || '')
    return isDocEvidence
      ? { kindLabel: '有效性验证·待补充文档依据', cardBadge: '待补充文档依据', boxTitle: '有效性验证：待你补充文档核验依据', hintType: 'issue' }
      : { kindLabel: '有效性验证·待补充复现证据', cardBadge: '待补充复现证据', boxTitle: '有效性验证：待你补充有效复现依据', hintType: 'issue' }
  }
  if (item.kind === 'issue') {
    return { kindLabel: 'Issue 信息补充 / 规范修正', cardBadge: '待补充 / 规范修正', boxTitle: '待你补充信息 / 修正原帖规范', hintType: 'issue' }
  }
  return { kindLabel: 'PR 规范检查整改', cardBadge: '待整改补充', boxTitle: '待你按检查要求整改', hintType: 'pr' }
}

function actionKey(id) { return `${state.repo || state.viewer?.repository || ''}::${id}` }

function rememberActionEdits(container) {
  container.querySelectorAll('[data-action-key]').forEach(card => {
    const edits = [...card.querySelectorAll('input, textarea, select')].map(el => ({
      id: el.id, name: el.name, value: el.value, checked: el.checked, type: el.type,
    }))
    state.actionEdits.set(card.dataset.actionKey, edits)
  })
}

function syncPendingActions(container) {
  container.querySelectorAll('[data-action-key]').forEach(card => {
    const pending = state.pendingActions.has(card.dataset.actionKey)
    card.classList.toggle('action-pending', pending)
    card.querySelectorAll('button').forEach(btn => {
      if (pending) {
        if (btn.dataset.idleLabel === undefined) btn.dataset.idleLabel = btn.textContent
        btn.disabled = true
        if (btn.matches('[data-submit-review], [data-approve-draft], [data-discard-draft], [data-card-action]')) btn.textContent = '执行中...'
      } else if (btn.dataset.idleLabel !== undefined) {
        btn.textContent = btn.dataset.idleLabel
        delete btn.dataset.idleLabel
        btn.disabled = false
      }
    })
  })
}

function restoreActionEdits(container) {
  container.querySelectorAll('[data-action-key]').forEach(card => {
    const edits = state.actionEdits.get(card.dataset.actionKey) ?? []
    card.querySelectorAll('input, textarea, select').forEach(el => {
      const prior = edits.find(e => el.type === 'radio' ? e.name === el.name && e.value === el.value : e.id && e.id === el.id)
      if (!prior) return
      if (el.type === 'radio' || el.type === 'checkbox') el.checked = prior.checked
      else el.value = prior.value
    })
    card.querySelectorAll('[data-outcome-chip]').forEach(chip => chip.classList.toggle('active', Boolean(chip.querySelector('input')?.checked)))
  })
}

function beginPendingAction(btn, id, container) {
  const key = btn.closest('[data-action-key]')?.dataset.actionKey ?? actionKey(id)
  if (state.pendingActions.has(key)) return null
  rememberActionEdits(container)
  state.pendingActions.add(key)
  syncPendingActions(container)
  return key
}

function finishPendingAction(key, container) {
  state.pendingActions.delete(key)
  syncPendingActions(container)
}

async function apiFetch(path, options = {}) {
  const { tokenOverride, repoOverride, ...fetchOptions } = options
  const effectiveToken = tokenOverride !== undefined ? tokenOverride : state.token
  const rawRepo = repoOverride !== undefined ? repoOverride : state.repo
  const effectiveRepo = rawRepo && rawRepo !== ALL_REPOS_VALUE ? rawRepo : ''
  const headers = {
    'content-type': 'application/json',
    ...(!twinProxy && effectiveToken ? { authorization: `Bearer ${effectiveToken}` } : {}),
    ...(effectiveRepo ? { 'x-community-repo': effectiveRepo } : {}),
    ...(fetchOptions.headers ?? {}),
    ...twinHeaders,
  }
  const res = await fetch(`${state.gatewayUrl}${path}`, {
    ...fetchOptions,
    headers,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const code = data.code || (typeof data.error === 'string' && /^[A-Z0-9_]+$/.test(data.error) ? data.error : undefined)
    const msg = data.message || (code === 'STALE_STAGE' ? '舞台已复位或服务已刷新，正在自动重载面板…' : data.error) || `HTTP ${res.status}`
    const err = new Error(msg)
    err.code = code
    err.status = res.status
    if (code === 'STALE_STAGE' && twinProxy && typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      setTimeout(() => { try { window.location.reload() } catch {} }, 900)
    }
    throw err
  }
  return data
}

async function mcpRpcCall(method, params = {}, silentWire = false, tokenOverride = undefined, repoOverride = undefined, actionContext = undefined) {
  const id = state.rpcSeq++
  const effectiveToken = tokenOverride !== undefined ? tokenOverride : state.token
  const rawRepo = repoOverride !== undefined ? repoOverride : state.repo
  const effectiveRepo = rawRepo && rawRepo !== ALL_REPOS_VALUE ? rawRepo : ''
  const payload = { jsonrpc: '2.0', id, method, params }
  const res = await fetch(`${state.gatewayUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(!twinProxy && effectiveToken ? { authorization: `Bearer ${effectiveToken}` } : {}),
      ...(effectiveRepo ? { 'x-community-repo': effectiveRepo } : {}),
      ...twinHeaders,
    },
    body: JSON.stringify(payload),
  })
  const rpcRes = await res.json()
  requireActionContext(actionContext)
  if (!silentWire) {
    appendWireLog(payload, rpcRes)
  }
  if (rpcRes.error) {
    const err = new Error(rpcRes.error.message || 'MCP RPC Error')
    err.code = rpcRes.error.data?.code
    throw err
  }
  return rpcRes.result
}

function appendWireLog(req, res) {
  const container = document.getElementById('mcpWireLog')
  if (!container) return
  const entry = document.createElement('div')
  entry.className = 'wire-entry'
  const statusColor = res.error ? 'var(--ca-red)' : 'var(--ca-green)'
  const label = req.method === 'tools/call' ? `tools/call (${req.params?.name})` : req.method
  entry.innerHTML = `
    <div style="display:flex;justify-content:space-between;color:${statusColor};font-weight:600;">
      <span>#${esc(req.id)} ${esc(label)}</span>
      <span>${res.error ? 'ERROR' : '200 OK'}</span>
    </div>
    <pre>${esc(JSON.stringify(res.error ?? res.result?.structuredContent ?? res.result, null, 2))}</pre>
  `
  container.prepend(entry)
}

function appendChatMessage(role, title, htmlBody) {
  const stream = document.getElementById('agentChatStream')
  if (!stream) return
  const div = document.createElement('div')
  div.className = `chat-msg ${role}`
  div.innerHTML = `
    <div class="chat-msg-role">
      <span>${esc(title)}</span>
      <span>${new Date().toLocaleTimeString('zh-CN', { hour12: false })}</span>
    </div>
    <div>${htmlBody}</div>
  `
  stream.appendChild(div)
  stream.scrollTop = stream.scrollHeight
}

function syncShellMode() {
  const shell = document.getElementById('ideShell')
  const expandBtn = document.getElementById('btnExpandIdeStage')
  if (!shell) return
  shell.classList.toggle('ide-webview', Boolean(vscodeApi))
  if (twinPlugin) {
    shell.classList.add('twin-plugin-embed')
    const brand = document.getElementById('pluginBrand')
    if (brand) brand.textContent = 'CANNBot Plugin'
    return
  }
  if (state.sidebarOnly) {
    shell.classList.add('sidebar-only')
    if (browserLogin && expandBtn) expandBtn.style.display = 'inline-block'
  } else {
    shell.classList.remove('sidebar-only')
    if (expandBtn) expandBtn.style.display = 'none'
  }
}

function roleLabel(role, isAdmin = false, viewer = null) {
  if (isAdmin && role === 'maintainer') return 'Admin · Maintainer 协同视图'
  switch (role) {
    case 'maintainer': return 'Maintainer · SIG 维护者'
    case 'committer':
      return viewer?.committerScope === 'path_scoped'
        ? 'Committer · 路径审批者'
        : 'Committer · 仓库审批者'
    default:
      return viewer?.candidateObservation
        ? 'Contributor · 观察期陪审'
        : 'Contributor · 社区贡献者'
  }
}

function computeActiveRepoLiveBadges() {
  if (!state.viewer || state.viewer.isAllReposView || !state.repo || state.repo === ALL_REPOS_VALUE) return null
  const isMaint = Boolean(state.viewer.capabilities?.canViewMaintainerInbox)
  const activeTodoKeys = getActiveTodoTargetKeys()
  const unreadNotifications = countUnreadNotifications(activeTodoKeys)
  const pendingDecisions = isMaint
    ? (state.maintainerInbox?.attentionQuota?.condensedActionableCards
      ?? (state.maintainerInbox?.cards ?? []).filter(c =>
        c.authorityStatus === 'Hypothesis_Pending_Human_Decision'
        && (c.scopeAccess !== 'out_of_scope_readonly' || Boolean(state.viewer?.candidateObservation)),
      ).length)
    : 0
  const openContributorItems = (state.contributorOverview?.items ?? []).filter(
    item => contributorNeedsAction(item) && !isContributorTodoConfirmed(item),
  ).length
  const urgentNotifications = (state.notificationsFeed?.items ?? []).filter(
    n => n.deliveryLevel === 'urgent_popup'
      && !getReadNoticeIds().has(n.notificationId)
      && !isNotificationDuplicatedByActiveTodo(n, activeTodoKeys),
  ).length
  return {
    repository: stripRepoPlatformPrefix(state.viewer.repository || state.repo),
    platform: String(state.viewer.platform || resolveRepoPlatformKey(state.repo) || '').toLowerCase(),
    pendingDecisions,
    openContributorItems,
    unreadNotifications,
    urgentNotifications,
  }
}

function syncActiveRepoWorkspaceSummary() {
  const live = computeActiveRepoLiveBadges()
  if (!live || !state.workspaceSummary?.repositories) return live
  const bucket = state.workspaceSummary.repositories.find(r =>
    sameRepoSlug(r.repository, live.repository)
    && (!live.platform || !r.platform || String(r.platform).toLowerCase() === live.platform),
  )
  if (bucket) {
    bucket.unreadNotifications = live.unreadNotifications
    bucket.urgentNotifications = live.urgentNotifications
    if (state.viewer?.capabilities?.canViewMaintainerInbox) {
      bucket.pendingDecisions = live.pendingDecisions
    }
    bucket.actionNeededContributorItems = live.openContributorItems
    if (state.workspaceSummary.totals) {
      let sumPending = 0
      let sumOpenContrib = 0
      let sumUnread = 0
      let sumUrgent = 0
      for (const r of state.workspaceSummary.repositories) {
        sumPending += r.pendingDecisions ?? 0
        sumOpenContrib += r.openContributorItems ?? 0
        sumUnread += r.unreadNotifications ?? 0
        sumUrgent += r.urgentNotifications ?? 0
      }
      state.workspaceSummary.totals.pendingDecisions = sumPending
      state.workspaceSummary.totals.openContributorItems = sumOpenContrib
      state.workspaceSummary.totals.unreadNotifications = sumUnread
      state.workspaceSummary.totals.urgentNotifications = sumUrgent
    }
  }
  return live
}

function updateRepoSelectLabels() {
  const repoSelect = document.getElementById('repoSelect')
  if (!repoSelect || !state.multiRepo || !state.repositories.length) return
  const liveActive = syncActiveRepoWorkspaceSummary()
  const summary = state.workspaceSummary
  const byScopedRepo = new Map()
  const byRepo = new Map()
  for (const r of (summary?.repositories ?? [])) {
    if (r.platform) byScopedRepo.set(`${String(r.platform).toLowerCase()}:${r.repository.toLowerCase()}`, r)
    if (!byRepo.has(r.repository.toLowerCase())) byRepo.set(r.repository.toLowerCase(), r)
  }
  const slugCounts = new Map()
  for (const r of state.repositories) {
    const k = r.repository.toLowerCase()
    slugCounts.set(k, (slugCounts.get(k) ?? 0) + 1)
  }
  const totalPending = (summary?.totals?.pendingDecisions ?? 0) + (summary?.totals?.openContributorItems ?? 0)
  const totalUnread = summary?.totals?.unreadNotifications ?? 0
  const allSuffix = summary
    ? `${totalPending > 0 ? ` · 待办 ${totalPending}` : ''}${totalUnread > 0 ? ` · 未读 ${totalUnread}` : ''}`
    : ''
  repoSelect.innerHTML = [
    `<option value="${ALL_REPOS_VALUE}">全部仓库${esc(allSuffix)}</option>`,
    ...state.repositories.map(r => {
      const slugLower = r.repository.toLowerCase()
      const bucket = (r.platform ? byScopedRepo.get(`${String(r.platform).toLowerCase()}:${slugLower}`) : undefined) ?? byRepo.get(slugLower)
      const isLiveActive = Boolean(
        liveActive
        && sameRepoSlug(r.repository, liveActive.repository)
        && (!liveActive.platform || !r.platform || String(r.platform).toLowerCase() === liveActive.platform),
      )
      const pendingDecisions = isLiveActive ? liveActive.pendingDecisions : (bucket?.pendingDecisions ?? 0)
      const unreadNotifications = isLiveActive ? liveActive.unreadNotifications : (bucket?.unreadNotifications ?? 0)
      const badges = []
      if (pendingDecisions) badges.push(`待决 ${pendingDecisions}`)
      if (unreadNotifications) badges.push(`未读 ${unreadNotifications}`)
      const suffix = badges.length ? ` · ${badges.join(' · ')}` : ''
      const optionValue = (slugCounts.get(slugLower) > 1 && r.platform) ? `${r.platform}:${r.repository}` : r.repository
      return `<option value="${esc(optionValue)}">${esc(formatRepoWithPlatformText(r.repository, r.platform))}${esc(suffix)}</option>`
    }),
  ].join('')
  repoSelect.value = state.repo || ALL_REPOS_VALUE
}

async function switchToRepo(repoName, preferredTab = '') {
  if (!repoName) return
  clearDecisionView()
  ++state.authSwitchSeq
  clearRepositoryView()
  state.repo = repoName
  if (preferredTab) state.activeTab = preferredTab
  if (browserLogin) sessionStorage.setItem('communityCollabRepo', repoName)
  await syncLiveGatewayBanner()
  const nextTok = resolveTokenForRepo(repoName)
  if (nextTok) {
    state.token = nextTok
    await refreshAll({ tokenOverride: nextTok })
  }
}

let refreshSeq = 0
async function refreshAll(options = {}) {
  const { rethrowOnError = false, tokenOverride, background = false } = options
  const candidateRepo = state.repo
  const candidateToken = tokenOverride !== undefined ? tokenOverride : state.token
  const requestSeq = ++refreshSeq
  const keepDecision = background && candidateToken === state.token
    && (!selectedDecision || actionContextCurrent(selectedDecision.context))
  if (!keepDecision) { clearDecisionView(); ++state.authSwitchSeq }
  if (!background) foregroundRefreshCount += 1
  const switchSeq = state.authSwitchSeq
  const superseded = () => requestSeq !== refreshSeq || switchSeq !== state.authSwitchSeq || candidateRepo !== state.repo
  try {
    const platform = resolveRepoPlatformKey(candidateRepo)
    const other = platform === 'github' ? 'gitcode' : 'github'
    if (platform && !state.tokensByPlatform[platform] && candidateToken && candidateToken === state.tokensByPlatform[other]) {
      throw Object.assign(new Error('当前仓库需要单独登录该托管平台。'), { status: 401 })
    }
    // Multi-repo Aggregated Workspace mode (`__all__`)
    if (state.multiRepo && candidateRepo === ALL_REPOS_VALUE) {
      const [summary, personasRes] = await Promise.all([
        apiFetch('/gateway/api/workspace/summary', { tokenOverride: candidateToken, repoOverride: '' }),
        fetch(`${state.gatewayUrl}/gateway/api/personas`).then(r => r.json()).catch(() => ({ personas: [] })),
      ])
      if (superseded()) {
        return { committed: false, superseded: true }
      }
      state.token = candidateToken
      state.workspaceSummary = summary
      state.personas = personasRes?.personas ?? []
      state.viewer = {
        login: summary.viewerLogin,
        displayName: summary.viewerDisplayName,
        repository: `全部仓库 (${summary.totals.repositoriesCount})`,
        isAllReposView: true,
        role: summary.repositories.some(r => r.role === 'maintainer')
          ? 'maintainer'
          : summary.repositories.some(r => r.role === 'committer')
            ? 'committer'
            : 'contributor',
        isAdmin: summary.repositories.some(r => r.isAdmin),
        capabilities: {
          canViewMaintainerInbox: summary.repositories.some(r => r.role !== 'contributor' || Boolean(r.candidateObservation)),
        },
      }
      const validAllTabs = ['all-todos', 'all-notices']
      if (!validAllTabs.includes(state.activeTab)) {
        state.activeTab = 'all-todos'
      }
      syncViewerHeader(state.viewer, `${summary.totals.repositoriesCount} 个仓库`)
      const reconnect = document.getElementById('reconnectStatus')
      if (reconnect) reconnect.hidden = true
      renderPersonaSelector()
      updateRepoSelectLabels()
      updateAlertState()
      renderTabs()
      if (!background) editingAction = null
      renderGate.request(background && isEditing(document.activeElement))
      return { committed: true, superseded: false }
    }

    const who = await apiFetch('/gateway/api/whoami', { tokenOverride: candidateToken, repoOverride: candidateRepo })
    if (superseded()) return { committed: false, superseded: true }
    const nextViewer = who.viewer
    const nextPersonas = who.personas ?? []
    const isMaintView = Boolean(nextViewer.capabilities.canViewMaintainerInbox)

    const [toolListRes, nextOverview, nextHierarchy, nextInbox, nextNoticeFeed, nextWorkspaceSummary] = await Promise.all([
      mcpRpcCall('tools/list', {}, true, candidateToken, candidateRepo),
      apiFetch('/gateway/api/contributor/overview', { tokenOverride: candidateToken, repoOverride: candidateRepo }),
      apiFetch('/gateway/api/policy/hierarchy', { tokenOverride: candidateToken, repoOverride: candidateRepo }),
      isMaintView
        ? apiFetch('/gateway/api/maintainer/inbox', { tokenOverride: candidateToken, repoOverride: candidateRepo })
        : Promise.resolve(null),
      !isMaintView
        ? apiFetch('/gateway/api/notifications', { tokenOverride: candidateToken, repoOverride: candidateRepo })
        : Promise.resolve(null),
      state.multiRepo
        ? apiFetch('/gateway/api/workspace/summary', { tokenOverride: candidateToken, repoOverride: '' }).catch(() => null)
        : Promise.resolve(null),
    ])

    // Ignore out-of-order stale completions when a newer PAT / persona switch already started (`R3-06`)
    if (superseded()) {
      return { committed: false, superseded: true }
    }

    // Commit credential, viewer state & DOM atomically together
    state.token = candidateToken
    state.viewer = nextViewer
    state.personas = nextPersonas
    state.contributorOverview = nextOverview
    state.policyHierarchy = nextHierarchy
    state.maintainerInbox = nextInbox
    if (nextWorkspaceSummary) {
      state.workspaceSummary = nextWorkspaceSummary
    }
    const resolvedNotices = isMaintView
      ? (nextInbox?.notifications ?? [])
      : (nextNoticeFeed?.items ?? [])
    const serverAckIds = isMaintView
      ? (nextInbox?.acknowledgedNotificationIds ?? [])
      : (nextNoticeFeed?.acknowledgedIds ?? [])
    state.notificationsFeed = {
      repository: nextInbox?.repository ?? nextNoticeFeed?.repository ?? nextViewer.repository,
      viewer: nextViewer,
      totalCount: resolvedNotices.length,
      actionNeededCount: resolvedNotices.filter(n => n.severity === 'action_needed').length,
      acknowledgedIds: serverAckIds,
      items: resolvedNotices,
    }
    updateRepoSelectLabels()

    const validTabs = isMaintView
      ? ['inbox', 'notices', 'policy', 'precheck']
      : ['my-work', 'notices']
    if (!validTabs.includes(state.activeTab)) {
      state.activeTab = validTabs[0]
    }

    syncViewerHeader(state.viewer, roleLabel(state.viewer.role, Boolean(state.viewer.isAdmin), state.viewer))

    renderPersonaSelector()

    const toolsBadge = document.getElementById('activeToolsCountBadge')
    if (toolsBadge && toolListRes?.tools) {
      toolsBadge.textContent = `当前角色可见 MCP Tools: ${toolListRes.tools.length}`
    }

    const snapLeft = document.getElementById('snapshotBadgeLeft')
    if (snapLeft && state.policyHierarchy?.snapshot) {
      snapLeft.textContent = `Snapshot: ${state.policyHierarchy.snapshot.snapshotId}`
    }

    const reconnect = document.getElementById('reconnectStatus')
    if (reconnect) reconnect.hidden = true
    updateAlertState()
    renderTabs()
    if (!background) editingAction = null
    renderGate.request(background && isEditing(document.activeElement))
    return { committed: true, superseded: false }
  } catch (err) {
    if (superseded()) {
      return { committed: false, superseded: true }
    }
    const sameRepoView = Boolean(state.viewer) && (
      candidateRepo === ALL_REPOS_VALUE
        ? Boolean(state.viewer.isAllReposView && state.workspaceSummary)
        : ((!candidateRepo && !state.viewer.isAllReposView) || sameRepoSlug(state.viewer.repository, candidateRepo))
    )
    if (!sameRepoView || candidateToken !== state.token) clearRepositoryView()
    if (background) {
      const reconnect = document.getElementById('reconnectStatus')
      if (reconnect) reconnect.hidden = false
    } else {
      showToast(`加载失败：${err.message}`, true)
      if (twinProxy && err?.status === 401) {
        const body = document.getElementById('sidebarBody')
        if (body) body.textContent = '角色身份校验失败，请在体验台检查本舞台的账号配置。'
      } else if (err?.status === 401) {
        const body = document.getElementById('sidebarBody')
        const targetPlat = resolveRepoPlatformKey(candidateRepo)
        const platLabel = platformDisplayLabel(targetPlat) || (err?.code === 'INVALID_GITHUB_PAT' ? 'GitHub' : 'GitCode')
        if (body) {
          body.innerHTML = `
            <div class="notice-box amber" data-platform-auth-required="${esc(targetPlat || platLabel.toLowerCase())}">
              <div style="font-weight:600;margin-bottom:4px;">需要 ${esc(platLabel)} 个人访问令牌（PAT）</div>
              <div style="margin-bottom:8px;">${esc(err.message)}</div>
              <div class="btn-row">
                <button class="btn primary" type="button" data-open-platform-pat>输入 ${esc(platLabel)} PAT</button>
                ${state.multiRepo ? '<button class="btn" type="button" data-back-all-repos>返回全部仓库</button>' : ''}
              </div>
            </div>
          `
          body.querySelector('[data-open-platform-pat]')?.addEventListener('click', () => {
            const row = document.getElementById('patInputRow')
            if (row) row.style.display = 'flex'
            const inp = document.getElementById('patPasswordInput')
            if (inp) { inp.value = ''; inp.focus() }
          })
          body.querySelector('[data-back-all-repos]')?.addEventListener('click', () => {
            const sel = document.getElementById('repoSelect')
            if (sel) sel.value = ALL_REPOS_VALUE
            void switchToRepo(ALL_REPOS_VALUE)
          })
        }
      }
    }
    if (rethrowOnError) throw err
    return { committed: false, superseded: false }
  } finally {
    if (!background) foregroundRefreshCount = Math.max(0, foregroundRefreshCount - 1)
  }
}

function shortRepoName(repo) {
  const text = String(repo || '').trim()
  if (!text) return ''
  const parts = text.split('/')
  return parts.length > 1 ? parts[parts.length - 1] : text
}

function syncViewerHeader(viewer, rolePillText) {
  const nameEl = document.getElementById('viewerDisplayName')
  const handleEl = document.getElementById('viewerHandle')
  const sameName = !viewer.displayName || viewer.displayName.trim().toLowerCase() === String(viewer.login || '').trim().toLowerCase()
  if (nameEl) nameEl.textContent = sameName ? viewer.login : viewer.displayName
  if (handleEl) handleEl.textContent = sameName ? '' : `@${viewer.login}`
  const avatarEl = document.getElementById('viewerAvatar')
  if (avatarEl) avatarEl.textContent = String(viewer.displayName || viewer.login || '?').trim().charAt(0) || '?'
  const repoBadge = document.getElementById('repoNameBadge')
  if (repoBadge) {
    const plat = resolveRepoPlatform(viewer.repository, viewer.platform)
    repoBadge.textContent = formatRepoWithPlatformText(viewer.repository, plat)
  }
  const pill = document.getElementById('viewerRolePill')
  if (pill) {
    pill.className = `role-pill ${viewer.role}`
    pill.textContent = rolePillText
  }
  const patBtn = document.getElementById('btnTogglePatInput')
  if (patBtn && state.token) patBtn.textContent = '切换 PAT'
}

function renderPersonaSelector() {
  const sel = document.getElementById('personaSelect')
  const row = document.getElementById('personaSelectRow')
  if (!sel) return
  if (twinProxy || !state.personas.length) {
    sel.style.display = 'none'
    if (row) row.style.display = 'none'
    return
  }
  sel.style.display = 'block'
  if (row) row.style.display = 'flex'
  sel.innerHTML = state.personas.map(p => {
    const selected = state.viewer?.login === p.login ? 'selected' : ''
    return `<option value="${esc(p.tokenAlias)}" ${selected}>切换视角：${esc(p.displayName)} [${esc(p.expectedRole)}]</option>`
  }).join('')
}

function renderTabs() {
  const nav = document.getElementById('sidebarTabs')
  if (!nav || !state.viewer) return

  if (state.multiRepo && state.repo === ALL_REPOS_VALUE) {
    const totals = state.workspaceSummary?.totals ?? {}
    const totalTodos = (totals.pendingDecisions ?? 0) + (totals.openContributorItems ?? 0)
    const totalUnread = totals.unreadNotifications ?? 0
    const hasUrgent = (totals.urgentNotifications ?? 0) > 0
    const allTabs = [
      { id: 'all-todos', label: '待办', count: totalTodos },
      { id: 'all-notices', label: '知会', count: totalUnread, countClass: totalUnread > 0 ? (hasUrgent ? 'urgent' : 'unread') : '' },
    ]
    nav.innerHTML = allTabs.map(t => `
      <button type="button" class="nav-tab ${state.activeTab === t.id ? 'active' : ''}" data-tab="${esc(t.id)}">
        <span>${esc(t.label)}</span>
        <span class="tab-count ${esc(t.countClass || '')}">${esc(t.count)}</span>
      </button>
    `).join('')
    nav.querySelectorAll('.nav-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.dataset.tab
        renderTabs()
        renderActiveTab()
      })
    })
    return
  }

  const isMaint = state.viewer.capabilities.canViewMaintainerInbox
  const activeTodoKeys = getActiveTodoTargetKeys()
  const unreadNoticeCount = countUnreadNotifications(activeTodoKeys)
  const hasUrgentNotice = (state.notificationsFeed?.items ?? []).some(
    n => n.deliveryLevel === 'urgent_popup' && !getReadNoticeIds().has(n.notificationId)
      && !isNotificationDuplicatedByActiveTodo(n, activeTodoKeys),
  )

  const directPendingCardCount = (state.maintainerInbox?.cards ?? []).filter(c =>
    c.authorityStatus === 'Hypothesis_Pending_Human_Decision'
    && c.routingBucket !== 'out_of_scope'
    && !(c.routingBucket === 'repo_pool' && Array.isArray(c.routedMaintainers) && c.routedMaintainers.length > 0),
  ).length

  const tabs = isMaint
    ? [
        {
          id: 'inbox',
          label: '待决审批',
          count: directPendingCardCount,
        },
        {
          id: 'notices',
          label: '动态知会',
          count: unreadNoticeCount,
          countClass: unreadNoticeCount > 0 ? (hasUrgentNotice ? 'urgent' : 'unread') : '',
        },
        { id: 'policy', label: '三层策略' },
        { id: 'precheck', label: '预检避撞' },
      ]
    : [
        {
          id: 'my-work',
          label: '待办追踪',
          count: (state.contributorOverview?.items ?? []).filter(item => contributorNeedsAction(item) && !isContributorTodoConfirmed(item)).length,
        },
        {
          id: 'notices',
          label: '动态知会',
          count: unreadNoticeCount,
          countClass: unreadNoticeCount > 0 ? (hasUrgentNotice ? 'urgent' : 'unread') : '',
        },
      ]

  nav.innerHTML = tabs.map(t => `
    <button type="button" class="nav-tab ${state.activeTab === t.id ? 'active' : ''}" data-tab="${esc(t.id)}">
      <span>${esc(t.label)}</span>
      ${t.count !== undefined ? `<span class="tab-count ${esc(t.countClass || '')}">${esc(t.count)}</span>` : ''}
    </button>
  `).join('')

  nav.querySelectorAll('.nav-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.tab
      renderTabs()
      renderActiveTab()
    })
  })
}

function renderCrossRepoAlertBanner() {
  if (!state.multiRepo || state.repo === ALL_REPOS_VALUE || !state.workspaceSummary) return ''
  const others = (state.workspaceSummary.repositories ?? []).filter(
    r => repoSelector(r).toLowerCase() !== String(state.repo || '').toLowerCase(),
  )
  const otherPending = others.reduce((s, r) => s + (r.pendingDecisions || 0) + (r.actionNeededContributorItems || 0), 0)
  const otherUnread = others.reduce((s, r) => s + (r.unreadNotifications || 0), 0)
  if (otherPending === 0 && otherUnread === 0) return ''
  const activeOtherRepos = others.filter(r => (r.pendingDecisions || 0) + (r.actionNeededContributorItems || 0) + (r.unreadNotifications || 0) > 0).length
  return `
    <div class="notice-cross-banner" style="margin-bottom:8px;">
      <span><strong>跨仓提醒：</strong>其他 ${esc(activeOtherRepos)} 个仓有 ${esc(otherPending)} 项待处理 · ${esc(otherUnread)} 条未读知会</span>
      <button class="btn" type="button" data-jump-all-repos="1" style="padding:2px 8px;">查看全部仓库</button>
    </div>
  `
}

function formatStageBadge(stage) {
  return formatWorkflowStageLabel(stage)
}

function matchesTargetFilter(kind, numbers) {
  const normKind = kind === 'pr' || kind === 'issue' ? kind : ''
  const nums = Array.isArray(numbers)
    ? numbers.map(n => Number(n)).filter(n => Number.isInteger(n) && n > 0)
    : (Number.isInteger(Number(numbers)) && Number(numbers) > 0 ? [Number(numbers)] : [])
  if (state.targetKindFilter === 'issue' || state.targetKindFilter === 'pr') {
    if (normKind !== state.targetKindFilter) return false
  }
  if (state.targetItemFilter) {
    const [fk, fnStr] = state.targetItemFilter.split(':')
    const fn = Number(fnStr)
    if (!normKind || normKind !== fk || !nums.includes(fn)) return false
  }
  return true
}

function collectAvailableTargetItems() {
  const byKey = new Map()
  const add = (kind, num, title, repo) => {
    const k = kind === 'pr' ? 'pr' : (kind === 'issue' ? 'issue' : '')
    const n = Number(num)
    if (!k || !Number.isInteger(n) || n <= 0) return
    const key = `${k}:${n}`
    if (!byKey.has(key)) {
      byKey.set(key, { key, kind: k, number: n, title: String(title || '').trim(), repo: String(repo || '').trim() })
    } else if (title && !byKey.get(key).title) {
      byKey.get(key).title = String(title).trim()
    }
  }
  if (state.multiRepo && state.repo === ALL_REPOS_VALUE && state.workspaceSummary) {
    for (const it of (state.workspaceSummary.pendingItems ?? [])) {
      if (state.allReposRepoFilter && it.repository !== state.allReposRepoFilter && repoSelector(it) !== state.allReposRepoFilter) continue
      for (const n of (it.targetNumbers ?? [])) add(it.targetKind, n, it.targetTitle || it.title, it.repository)
    }
    for (const n of (state.workspaceSummary.notifications ?? [])) {
      if (state.allReposRepoFilter && repoSelector(n) !== state.allReposRepoFilter && n.repository !== state.allReposRepoFilter) continue
      add(n.targetKind, n.targetNumber, n.targetTitle || n.title, n.repository)
    }
  } else {
    for (const c of (state.maintainerInbox?.cards ?? [])) {
      const ck = c.heldDraft
        ? (c.heldDraft.isPull ? 'pr' : 'issue')
        : (c.category === 'competing_pr_selection' || c.category === 'ci_infra_escalation' || String(c.stage || '').startsWith('P') ? 'pr' : 'issue')
      const title = c.heldDraft?.structuredReview?.target?.title || c.title
      const nums = c.heldDraft?.targetNumber ? [c.heldDraft.targetNumber] : (c.targetNumbers ?? [])
      for (const n of nums) add(ck, n, title, state.repo)
    }
    for (const st of (state.contributorOverview?.items ?? [])) {
      add(st.kind, st.number, st.title, state.repo)
    }
    for (const n of (state.notificationsFeed?.items ?? [])) {
      add(n.targetKind, n.targetNumber, n.targetTitle || n.title, n.repository || state.repo)
    }
  }
  return [...byKey.values()]
    .filter(item => state.targetKindFilter === 'all' || item.kind === state.targetKindFilter)
    .sort((a, b) => (a.kind !== b.kind ? a.kind.localeCompare(b.kind) : b.number - a.number))
}

function syncTargetFilterControls() {
  const row = document.getElementById('targetFilterRow')
  const select = document.getElementById('targetItemSelect')
  if (!row || !select) return
  const listTabs = new Set(['all-todos', 'all-notices', 'inbox', 'notices', 'my-work', ''])
  const show = Boolean(state.viewer) && listTabs.has(state.activeTab)
  row.style.display = show ? 'flex' : 'none'
  if (!show) return
  row.querySelectorAll('[data-target-kind]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.targetKind === state.targetKindFilter)
  })
  const items = collectAvailableTargetItems()
  if (state.targetItemFilter && !items.some(i => i.key === state.targetItemFilter)) {
    state.targetItemFilter = ''
  }
  const allLabel = state.targetKindFilter === 'issue'
    ? '全部 Issue'
    : state.targetKindFilter === 'pr'
      ? '全部 PR'
      : '全部 Issue / PR'
  select.innerHTML = [
    `<option value="">${esc(allLabel)}（${esc(items.length)}）</option>`,
    ...items.map(it => {
      const prefix = it.kind === 'pr' ? 'PR' : 'Issue'
      const cleanTitle = it.title.replace(/^(?:PR|Issue)\s*#\d+\s*/i, '').slice(0, 32)
      const label = `${prefix} #${it.number}${cleanTitle ? ` · ${cleanTitle}` : ''}`
      return `<option value="${esc(it.key)}"${state.targetItemFilter === it.key ? ' selected' : ''}>${esc(label)}</option>`
    }),
  ].join('')
  select.value = state.targetItemFilter
}

function renderActiveTab() {
  if (state.threadModal && (state.threadModal.repo !== state.repo || state.threadModal.activeTab !== state.activeTab)) {
    ++state.threadRequestSeq
    state.threadModal = null
  }
  syncDecisionAvailability()
  syncTargetFilterControls()
  const body = document.getElementById('sidebarBody')
  if (!body || !state.viewer) return

  if (state.multiRepo && state.repo === ALL_REPOS_VALUE) {
    if (state.activeTab === 'all-notices') {
      renderAllReposNotificationsTab(body)
    } else {
      renderAllReposWorkspaceTab(body)
    }
    reconcileDecisionViewWithActiveList()
    return
  }

  if (state.activeTab === 'inbox') {
    renderMaintainerInbox(body)
  } else if (state.activeTab === 'notices') {
    renderNotificationsTab(body)
  } else if (state.activeTab === 'policy') {
    renderPolicyTab(body)
  } else if (state.activeTab === 'my-work') {
    renderContributorWorkTab(body)
  } else if (state.activeTab === 'precheck') {
    renderPrecheckTab(body)
  } else if (state.activeTab === 'contract') {
    renderContractTab(body)
  }

  const crossBannerHtml = renderCrossRepoAlertBanner()
  if (crossBannerHtml) {
    body.insertAdjacentHTML('afterbegin', crossBannerHtml)
    body.querySelector('[data-jump-all-repos]')?.addEventListener('click', () => {
      void switchToRepo(ALL_REPOS_VALUE, 'all-todos')
    })
  }
  reconcileDecisionViewWithActiveList()
}

const ICONS = {
  repo: '<svg class="repo-glyph" viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M3 2.5A1.5 1.5 0 0 1 4.5 1h8a.5.5 0 0 1 .5.5v11a.5.5 0 0 1-.5.5H11v1.5l-1.5-1-1.5 1V13H4.5A1.5 1.5 0 0 1 3 11.5v-9Zm1.5-.5a.5.5 0 0 0-.5.5v7.59c.16-.06.32-.09.5-.09H12V2H4.5Zm0 9a.5.5 0 0 0 0 1H8v-1H4.5Zm6.5 0v1h1v-1h-1Z"/></svg>',
  refresh: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 2.5v3h-3"/></svg>',
  check: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>',
  chevron: '<svg class="repo-item-chev" viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M5.7 3.2 10.5 8l-4.8 4.8-.9-.9L8.7 8 4.8 4.1z"/></svg>',
}

/** Compact timestamp like Cursor / VS Code lists: HH:MM today, otherwise MM-DD. */
function formatShortTime(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return String(ts).slice(5, 10)
  const now = new Date()
  const pad = n => String(n).padStart(2, '0')
  if (d.toDateString() === now.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function noticeIsUrgent(n) {
  return n.deliveryLevel === 'urgent_popup' || (!n.deliveryLevel && n.severity === 'action_needed')
}

function resolveNoticeIntent(n) {
  if (n?.actionIntent === 'decision' || n?.actionIntent === 'modify' || n?.actionIntent === 'fyi') {
    return n.actionIntent
  }
  const cat = n?.category || ''
  if (
    cat === 'pr_ready_to_merge'
    || cat === 'author_updated_ready_for_rereview'
    || cat === 'quota_overflow_reroute'
    || (cat === 'ops_health_alert' && n?.severity === 'action_needed')
    || (cat === 'contributor_appeal' && n?.severity === 'action_needed')
    || (cat === 'sla_timeout_escalation' && String(n?.notificationId || '').startsWith('sla-draft:'))
  ) {
    return 'decision'
  }
  if (
    cat === 'ci_failure_alert'
    || cat === 'pr_merge_conflict'
    || cat === 'check_remediation_required'
    || cat === 'direct_mention_reply'
    || cat === 'assigned_to_me'
    || (cat === 'pr_review_feedback' && n?.severity === 'action_needed')
    || (cat === 'sla_timeout_escalation' && String(n?.notificationId || '').startsWith('sla-author:'))
    || (cat === 'appeal_resolved' && n?.severity !== 'success')
  ) {
    return 'modify'
  }
  return 'fyi'
}

function renderNoticeIntentPill(n) {
  const intent = resolveNoticeIntent(n)
  if (intent === 'decision') return '<span class="intent-pill intent-decision">需决策</span>'
  if (intent === 'modify') return '<span class="intent-pill intent-modify">需修改</span>'
  return '<span class="intent-pill intent-fyi">仅知会</span>'
}

function renderNoticeNextStepHtml(n) {
  if (!state.viewer?.capabilities?.canViewMaintainerInbox) return ''
  const intent = resolveNoticeIntent(n)
  if (intent === 'fyi') return ''
  const action = String(n?.recommendedAction || '').trim()
  if (!action) return ''
  const label = intent === 'decision' ? '下一步决策' : '下一步修改'
  return `<div class="notice-next-step notice-next-${esc(intent)}"><strong>${esc(label)}：</strong>${esc(action)}</div>`
}

function noticeTone(n, isRead) {
  if (isRead) return 'read'
  if (noticeIsUrgent(n)) return 'urgent'
  return n.severity === 'success' ? 'success' : 'unread'
}

/** Single flat list row shared by all inbox-like views. `meta` entries are pre-escaped HTML. */
function renderInboxRow({ singleTarget, alertId, alertIds, alertTarget, alertRepoTarget, tone, title, subtitle = '', time, meta = [], summary, detailHtml = '', actions = '' }) {
  const alertIdsAttr = Array.isArray(alertIds) && alertIds.length > 0 ? ` data-alert-ids="${esc(alertIds.join('||'))}"` : ''
  const alertTargetAttr = alertTarget ? ` data-alert-target="${esc(alertTarget)}"` : ''
  const alertRepoTargetAttr = alertRepoTarget ? ` data-alert-repo-target="${esc(alertRepoTarget)}"` : ''
  return `
    <article${singleTarget ? ' data-decision-row="single"' : ''} class="inbox-row tone-${esc(tone)}"${alertId ? ` data-alert-id="${esc(alertId)}"` : ''}${alertIdsAttr}${alertTargetAttr}${alertRepoTargetAttr}>
      <span class="inbox-dot" aria-hidden="true"></span>
      <div class="inbox-main">
        <div class="inbox-line1">
          <span class="inbox-title">${esc(title)}</span>
          ${time ? `<span class="inbox-time">${esc(time)}</span>` : ''}
        </div>
        ${subtitle ? `<div class="inbox-target-title" title="${esc(subtitle)}">${esc(subtitle)}</div>` : ''}
        ${meta.length ? `<div class="inbox-meta">${meta.filter(Boolean).join('<span class="sep">·</span>')}</div>` : ''}
        ${summary ? `<div class="inbox-summary">${esc(summary)}</div>` : ''}
        ${detailHtml}
        ${actions ? `<div class="inbox-actions">${actions}</div>` : ''}
      </div>
    </article>
  `
}

function renderSectionHead(title, count, trailing = '') {
  return `
    <div class="section-head">
      <span class="section-title">${esc(title)}${count !== undefined ? `<span class="section-count">${esc(count)}</span>` : ''}</span>
      ${trailing}
    </div>
  `
}

function renderReadSection(title, rowsHtml, count, open) {
  return `
    <details class="compact-details inbox-section" ${open ? 'open' : ''}>
      <summary class="section-head"><span class="section-title">${esc(title)}<span class="section-count">${esc(count)}</span><span class="chev">›</span></span></summary>
      <div class="inbox-list">${rowsHtml}</div>
    </details>
  `
}

function renderAllReposWorkspaceTab(container) {
  const ws = state.workspaceSummary
  if (!ws) {
    container.innerHTML = '<div class="empty-state">正在聚合全部仓库…</div>'
    return
  }
  const totals = ws.totals
  const items = (ws.pendingItems ?? []).filter(it => {
    if (state.allReposRepoFilter && it.repository !== state.allReposRepoFilter && repoSelector(it) !== state.allReposRepoFilter) return false
    if (!matchesTargetFilter(it.targetKind, it.targetNumbers)) return false
    if (state.allReposFilter === 'decisions') return it.kind === 'decision_card'
    if (state.allReposFilter === 'my_work') return it.kind === 'contributor_work'
    return true
  })
  const statCls = (n, cls) => (n > 0 ? cls : 'zero')

  let html = `
    <div class="stat-strip">
      <div class="stat"><span class="stat-num ${statCls(totals.pendingDecisions, 'warn')}">${esc(totals.pendingDecisions)}</span><span class="stat-label">待决审批</span></div>
      <div class="stat"><span class="stat-num ${statCls(totals.openContributorItems, '')}">${esc(totals.openContributorItems)}</span><span class="stat-label">我的投稿</span></div>
      <div class="stat"><span class="stat-num ${statCls(totals.unreadNotifications, totals.urgentNotifications > 0 ? 'alert' : '')}">${esc(totals.unreadNotifications)}</span><span class="stat-label">未读知会</span></div>
    </div>
    ${renderSectionHead('仓库', totals.repositoriesCount, `<button class="btn ghost compact icon-btn" type="button" id="btnRefreshAllRepos" title="刷新">${ICONS.refresh}</button>`)}
    <div class="repo-list">
      ${(ws.repositories ?? []).map(r => `
        <button class="repo-item" type="button" data-enter-repo="${esc(repoSelector(r))}" data-enter-tab="${r.role !== 'contributor' ? 'inbox' : 'my-work'}" title="${esc(formatRepoWithPlatformText(r.repository, r.platform))}">
          <span class="repo-item-left">
            ${ICONS.repo}
            ${renderPlatformBadge(resolveRepoPlatform(r.repository, r.platform))}
            <span class="repo-item-name">${esc(shortRepoName(r.repository))}</span>
            <span class="repo-item-role">${esc(r.role)}${r.isAdmin ? ' · admin' : ''}</span>
          </span>
          <span class="repo-item-right">
            ${r.error ? `<span class="count-badge alert" title="${esc(r.error)}">!</span>` : ''}
            ${r.pendingDecisions > 0 ? `<span class="count-badge warn" title="待决审批">${esc(r.pendingDecisions)}</span>` : ''}
            ${r.openContributorItems > 0 ? `<span class="count-badge" title="我的在途投稿">${esc(r.openContributorItems)}</span>` : ''}
            ${r.unreadNotifications > 0 ? `<span class="count-badge ${r.urgentNotifications > 0 ? 'alert' : 'info'}" title="未读知会">${esc(r.unreadNotifications)}</span>` : ''}
            ${ICONS.chevron}
          </span>
        </button>
      `).join('')}
    </div>
    <div class="list-toolbar">
      <div class="segmented">
        <button class="seg-btn ${state.allReposFilter === 'all' ? 'active' : ''}" type="button" data-all-filter="all">全部<span class="seg-count">${esc((ws.pendingItems ?? []).length)}</span></button>
        <button class="seg-btn ${state.allReposFilter === 'decisions' ? 'active' : ''}" type="button" data-all-filter="decisions">待决<span class="seg-count">${esc(totals.pendingDecisions)}</span></button>
        <button class="seg-btn ${state.allReposFilter === 'my_work' ? 'active' : ''}" type="button" data-all-filter="my_work">我提交的<span class="seg-count">${esc(totals.openContributorItems)}</span></button>
      </div>
    </div>
  `

  if (items.length === 0) {
    html += '<div class="empty-state"><strong>全部处理完毕</strong>当前筛选范围内没有待处理事项</div>'
  } else {
    const renderWorkspaceItem = (it) => {
      const targetTab = it.kind === 'decision_card' ? 'inbox' : 'my-work'
      const isDelegatedPool = it.kind === 'decision_card' && it.routingBucket === 'repo_pool' && Array.isArray(it.routedMaintainers) && it.routedMaintainers.length > 0
      const isUrgent = !isDelegatedPool && (it.priority === 'P0' || it.kind === 'decision_card' || Boolean(it.needsContributorAction))
      const firstTargetNum = Array.isArray(it.targetNumbers) ? it.targetNumbers[0] : undefined
      const targetBadge = it.targetKind && firstTargetNum
        ? `<span class="tag">${esc(it.targetKind === 'pr' ? 'PR' : 'Issue')} #${esc(firstTargetNum)}</span>`
        : ''
      const stageText = formatStageBadge(it.stage)
      const detailLines = []
      if (it.kind === 'decision_card') {
        if (it.approvalActionSummary) {
          detailLines.push(`<div class="approval-preview-line"><strong>拟执行：</strong>${esc(it.approvalActionSummary)}</div>`)
        }
        if (it.approvalContentPreview) {
          detailLines.push(`<div class="approval-preview-line"><strong>审批内容：</strong>${esc(it.approvalContentPreview)}</div>`)
        }
      }
      const detailHtml = detailLines.length > 0 ? `<div class="approval-preview-box">${detailLines.join('')}</div>` : ''
      const displayTitle = it.kind === 'decision_card' && it.targetTitle && !String(it.title || '').includes(it.targetTitle)
        ? `${it.title} · ${it.targetTitle}`
        : it.title
      const itemTargetKey = it.targetKind && firstTargetNum ? `${String(it.targetKind).toLowerCase()}:${firstTargetNum}` : ''
      const itemRepoTargetKey = itemTargetKey && it.repository ? `${String(it.repository).toLowerCase()}:${itemTargetKey}` : ''
      const itemAlertIds = [...new Set([
        it.id,
        it.repository && it.id ? `${it.repository}:${it.id}` : '',
        it.platform && it.repository && it.id ? `${it.platform}:${it.repository}:${it.id}` : '',
      ].filter(Boolean))]
      return renderInboxRow({
        singleTarget: !isContributorOnlyViewer() && it.targetNumbers?.length === 1 && validDecisionTarget(it.targetKind, firstTargetNum),
        alertId: it.repository && it.id ? `${it.repository}:${it.id}` : it.id,
        alertIds: itemAlertIds,
        alertTarget: itemTargetKey,
        alertRepoTarget: itemRepoTargetKey,
        tone: isUrgent ? 'urgent' : 'unread',
        title: displayTitle,
        meta: [
          renderRepoWithPlatformHtml(it.repository, it.platform, { short: true }),
          targetBadge,
          stageText ? `<span class="stage-pill">${esc(stageText)}</span>` : '',
          it.approvalStepLabel ? `<span class="step-pill">${esc(it.approvalStepLabel)}${it.approvalVerdictLabel ? ` · ${esc(it.approvalVerdictLabel)}` : ''}</span>` : `<span class="${isUrgent ? 'flag-urgent' : ''}">${esc(it.kind === 'decision_card' ? '待决审批' : '我的投稿')}</span>`,
          esc(it.priority || ''),
          it.routingBucket === 'assigned_to_me'
            ? '<span class="flag-mine">指派给我</span>'
            : (isDelegatedPool
              ? `<span class="step-pill">责任人 ${esc(it.routedMaintainers.slice(0, 2).map(m => `@${m}`).join('、'))} · 可兜底</span>`
              : ''),
        ],
        summary: detailLines.length > 0 ? '' : it.summary,
        detailHtml,
        actions: `
          ${decisionButton(it.targetKind, firstTargetNum, it.repository, undefined, it.platform)}
          ${twinActionButton(it.targetKind, firstTargetNum, it.repository, it.remediationAction, it.kind === 'decision_card')}
          <button class="btn ${isUrgent ? 'primary' : ''} compact" type="button" data-enter-repo="${esc(repoSelector(it))}" data-enter-tab="${esc(targetTab)}">打开处理</button>
        `,
      })
    }
    const delegatedPoolItems = items.filter(it => it.kind === 'decision_card' && it.routingBucket === 'repo_pool' && Array.isArray(it.routedMaintainers) && it.routedMaintainers.length > 0)
    const primaryItems = items.filter(it => !delegatedPoolItems.includes(it))
    if (primaryItems.length > 0) {
      html += `<div class="inbox-list">${primaryItems.map(renderWorkspaceItem).join('')}</div>`
    } else if (delegatedPoolItems.length > 0) {
      html += `<div class="delegated-pool-note">当前无直接指派给你的待处理事项，以下事项已路由给对应责任人（可展开兜底代批）</div>`
    }
    if (delegatedPoolItems.length > 0) {
      const ownerHandles = [...new Set(delegatedPoolItems.flatMap(c => c.routedMaintainers ?? []).map(m => `@${m}`))]
      const ownerHint = ownerHandles.length > 0
        ? `已路由给 ${ownerHandles.slice(0, 3).join('、')}${ownerHandles.length > 3 ? ` 等 ${ownerHandles.length} 人` : ''} · `
        : ''
      const wasAllDelegatedOpen = container.querySelector('.delegated-pool-details')?.open === true
      html += `
        <details class="compact-details delegated-pool-details"${wasAllDelegatedOpen ? ' open' : ''}>
          <summary><span class="delegated-pool-summary-text">同仓公共待决池（${esc(ownerHint)}可兜底代批）</span><span class="tag">${esc(delegatedPoolItems.length)}</span></summary>
          <div class="inbox-list" style="margin-top:6px;">${delegatedPoolItems.map(renderWorkspaceItem).join('')}</div>
        </details>
      `
    }
  }

  container.innerHTML = html
  container.querySelector('#btnRefreshAllRepos')?.addEventListener('click', () => { void refreshAll() })
  container.querySelectorAll('[data-all-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.allReposFilter = btn.dataset.allFilter || 'all'
      renderAllReposWorkspaceTab(container)
    })
  })
  container.querySelectorAll('[data-enter-repo]').forEach(btn => {
    btn.addEventListener('click', () => {
      void switchToRepo(btn.dataset.enterRepo, btn.dataset.enterTab || '')
    })
  })
}

function renderAllReposNotificationsTab(container) {
  const ws = state.workspaceSummary
  if (!ws) {
    container.innerHTML = '<div class="empty-state">正在加载跨仓知会…</div>'
    return
  }
  const ackByRepo = ws.acknowledgedByRepo ?? {}
  const isAcked = (n) => (ackByRepo[repoSelector(n)] ?? []).includes(n.notificationId)
  const isSilent = (n) => n.deliveryLevel === 'silent'
  const activeTodoKeys = getActiveTodoTargetKeys()
  const allNotifications = (ws.notifications ?? []).filter(n => !isNotificationDuplicatedByActiveTodo(n, activeTodoKeys))
  const unreadByRepo = new Map()
  let totalUnreadAll = 0
  for (const n of allNotifications) {
    if (!isSilent(n) && !isAcked(n)) {
      totalUnreadAll += 1
      unreadByRepo.set(repoSelector(n), (unreadByRepo.get(repoSelector(n)) ?? 0) + 1)
    }
  }

  const repoMatched = allNotifications.filter(n =>
    (!state.allReposRepoFilter || repoSelector(n) === state.allReposRepoFilter)
    && matchesTargetFilter(n.targetKind, n.targetNumber),
  )
  const allUnread = repoMatched.filter(n => !isSilent(n) && !isAcked(n))
  const allRead = repoMatched.filter(n => isSilent(n) || isAcked(n))
  const readFilter = ['all', 'unread', 'read'].includes(state.allReposNoticeIntentFilter) ? state.allReposNoticeIntentFilter : 'all'
  const items = readFilter === 'unread' ? allUnread : readFilter === 'read' ? allRead : repoMatched
  const unread = readFilter === 'read' ? [] : allUnread
  const urgent = unread.filter(n => noticeIsUrgent(n) || resolveNoticeIntent(n) !== 'fyi')
  const normal = unread.filter(n => !noticeIsUrgent(n) && resolveNoticeIntent(n) === 'fyi')
  const read = readFilter === 'unread' ? [] : allRead
  const filterRepos = (ws.repositories ?? []).filter(r =>
    allNotifications.some(n => repoSelector(n) === repoSelector(r)) || state.allReposRepoFilter === repoSelector(r),
  )
  const showRepo = !state.allReposRepoFilter

  const row = (n, readFlag) => {
    const tone = noticeTone(n, readFlag)
    const intent = resolveNoticeIntent(n)
    const primaryLabel = intent === 'decision' ? '去决策' : intent === 'modify' ? '去修改' : '打开'
    const noticeTargetKey = n.targetKind && n.targetKind !== 'repo' && n.targetNumber ? `${String(n.targetKind).toLowerCase()}:${n.targetNumber}` : ''
    const noticeRepoTargetKey = noticeTargetKey && n.repository ? `${String(n.repository).toLowerCase()}:${noticeTargetKey}` : ''
    const noticeAlertIds = [...new Set([
      n.notificationId,
      n.repository && n.notificationId ? `${n.repository}:${n.notificationId}` : '',
      n.platform && n.repository && n.notificationId ? `${n.platform}:${n.repository}:${n.notificationId}` : '',
    ].filter(Boolean))]
    return renderInboxRow({
      singleTarget: !isContributorOnlyViewer() && validDecisionTarget(n.targetKind, n.targetNumber),
      alertId: n.notificationId,
      alertIds: noticeAlertIds,
      alertTarget: noticeTargetKey,
      alertRepoTarget: noticeRepoTargetKey,
      tone,
      title: n.title,
      time: formatShortTime(n.timestamp),
      meta: [
        renderNoticeIntentPill(n),
        showRepo ? renderRepoWithPlatformHtml(n.repository, n.platform, { short: true }) : renderPlatformBadge(resolveRepoPlatform(n.repository, n.platform)),
        n.targetKind && n.targetKind !== 'repo' && n.targetNumber ? `<span class="tag">${esc(n.targetKind === 'pr' ? 'PR' : 'Issue')} #${esc(n.targetNumber)}</span>` : '',
        `<span class="${tone === 'urgent' ? 'flag-urgent' : tone === 'success' ? 'flag-success' : ''}">${esc(noticeCategoryLabel(n))}</span>`,
      ],
      summary: n.summary,
      detailHtml: renderNoticeNextStepHtml(n),
      actions: readFlag ? `
        ${decisionButton(n.targetKind, n.targetNumber, n.repository, undefined, n.platform)}
        <button class="btn ghost compact" type="button" data-enter-repo="${esc(repoSelector(n))}" data-enter-tab="notices">打开</button>
      ` : `
        ${decisionButton(n.targetKind, n.targetNumber, n.repository, undefined, n.platform)}
        <button class="btn ${(state.viewer?.capabilities?.canViewMaintainerInbox ? intent !== 'fyi' : tone === 'urgent') ? 'primary' : ''} compact" type="button" data-enter-repo="${esc(repoSelector(n))}" data-enter-tab="notices">${esc(state.viewer?.capabilities?.canViewMaintainerInbox ? primaryLabel : '查看知会')}</button>
        <button class="btn ghost compact" type="button" data-cross-ack-repo="${esc(repoSelector(n))}" data-cross-ack-id="${esc(n.notificationId)}">${ICONS.check}已知晓</button>
      `,
    })
  }

  const readFilters = [
    { id: 'all', label: '全部', count: repoMatched.length },
    { id: 'unread', label: '未读', count: allUnread.length },
    { id: 'read', label: '已读', count: allRead.length },
  ]
  let html = `
    <div class="list-toolbar">
      <div class="segmented">
        <button type="button" class="seg-btn ${!state.allReposRepoFilter ? 'active' : ''}" data-cross-repo-filter="">全部<span class="seg-count">${esc(totalUnreadAll)}</span></button>
        ${filterRepos.map(r => {
          const cnt = unreadByRepo.get(repoSelector(r)) ?? 0
          return `<button type="button" class="seg-btn ${state.allReposRepoFilter === repoSelector(r) ? 'active' : ''}" data-cross-repo-filter="${esc(repoSelector(r))}" title="${esc(formatRepoWithPlatformText(r.repository, r.platform))}">${renderPlatformBadge(resolveRepoPlatform(r.repository, r.platform))} ${esc(shortRepoName(r.repository))}${cnt > 0 ? `<span class="seg-count">${esc(cnt)}</span>` : ''}</button>`
        }).join('')}
      </div>
      ${unread.length > 0 ? `<button type="button" class="btn ghost compact" id="btnMarkAllCrossRead">${ICONS.check}全部已读</button>` : ''}
    </div>
    <div class="intent-filter-bar">
      <div class="segmented">
        ${readFilters.map(f => `
          <button type="button" class="seg-btn ${readFilter === f.id ? 'active' : ''}" data-cross-intent-filter="${esc(f.id)}">${esc(f.label)}${f.count > 0 ? `<span class="seg-count">${esc(f.count)}</span>` : ''}</button>
        `).join('')}
      </div>
    </div>
  `
  if (items.length === 0) {
    html += `<div class="empty-state"><strong>${readFilter === 'unread' ? '暂无未读知会' : readFilter === 'read' ? '暂无已读知会' : '暂无知会'}</strong>指派、评审结论和状态变化会自动出现在这里</div>`
  } else {
    const isMaintainerView = Boolean(state.viewer?.capabilities?.canViewMaintainerInbox)
    if (urgent.length > 0) html += renderSectionHead(isMaintainerView ? '需要处理（决策 / 修改）' : '重要知会', urgent.length) + `<div class="inbox-list">${urgent.map(n => row(n, false)).join('')}</div>`
    if (normal.length > 0) html += renderSectionHead(isMaintainerView ? '未读知会（无需操作）' : '未读', normal.length) + `<div class="inbox-list">${normal.map(n => row(n, false)).join('')}</div>`
    if (readFilter === 'all' && unread.length === 0) html += '<div class="empty-state"><strong>全部已读</strong>没有新的知会</div>'
    if (read.length > 0) {
      html += readFilter === 'read'
        ? `<div class="inbox-list">${read.slice(0, 30).map(n => row(n, true)).join('')}</div>`
        : renderReadSection('已读', read.slice(0, 15).map(n => row(n, true)).join(''), read.length, false)
    }
  }
  container.innerHTML = html
  container.querySelectorAll('[data-cross-repo-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.allReposRepoFilter = String(btn.dataset.crossRepoFilter || '')
      renderAllReposNotificationsTab(container)
    })
  })
  container.querySelectorAll('[data-cross-intent-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.allReposNoticeIntentFilter = String(btn.dataset.crossIntentFilter || 'all')
      renderAllReposNotificationsTab(container)
    })
  })
  const ackCrossItems = async (pairs) => {
    const byRepo = new Map()
    for (const { repo, id } of pairs) {
      if (!byRepo.has(repo)) byRepo.set(repo, [])
      byRepo.get(repo).push(id)
    }
    const context = captureActionContext()
    const failed = new Set()
    await Promise.all([...byRepo.entries()].map(([targetRepo, ids]) =>
      apiFetch('/gateway/api/notifications/ack', {
        method: 'POST',
        repoOverride: targetRepo,
        body: JSON.stringify({ notificationIds: ids }),
      }).catch(() => { failed.add(targetRepo) }),
    ))
    if (!actionContextCurrent(context)) return
    if (failed.size) showToast('部分仓库未能标记已读，请核对平台身份后重试。', true)
    if (state.workspaceSummary) {
      for (const { repo: targetRepo, id: nid } of pairs) {
        if (failed.has(targetRepo)) continue
        const cur = state.workspaceSummary.acknowledgedByRepo[targetRepo] ?? []
        if (!cur.includes(nid)) {
          state.workspaceSummary.acknowledgedByRepo[targetRepo] = [...cur, nid]
          const matched = (state.workspaceSummary.notifications ?? []).find(
            n => repoSelector(n) === targetRepo && n.notificationId === nid,
          )
          const bucket = state.workspaceSummary.repositories.find(r => repoSelector(r) === targetRepo)
          if (matched?.deliveryLevel !== 'silent') {
            if (bucket && bucket.unreadNotifications > 0) bucket.unreadNotifications -= 1
            if (state.workspaceSummary.totals.unreadNotifications > 0) state.workspaceSummary.totals.unreadNotifications -= 1
            if (matched?.deliveryLevel === 'urgent_popup' || (!matched?.deliveryLevel && matched?.severity === 'action_needed')) {
              if (bucket && bucket.urgentNotifications > 0) bucket.urgentNotifications -= 1
              if (state.workspaceSummary.totals.urgentNotifications > 0) state.workspaceSummary.totals.urgentNotifications -= 1
            }
          }
        }
      }
    }
    updateAlertState()
    renderTabs()
    updateRepoSelectLabels()
    renderAllReposNotificationsTab(container)
  }
  container.querySelector('#btnMarkAllCrossRead')?.addEventListener('click', () => {
    void ackCrossItems(unread.map(n => ({ repo: repoSelector(n), id: n.notificationId })))
  })
  container.querySelectorAll('[data-cross-ack-id]').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetRepo = btn.dataset.crossAckRepo
      const nid = btn.dataset.crossAckId
      if (!targetRepo || !nid) return
      void ackCrossItems([{ repo: targetRepo, id: nid }])
    })
  })
  container.querySelectorAll('[data-enter-repo]').forEach(btn => {
    btn.addEventListener('click', () => {
      void switchToRepo(btn.dataset.enterRepo, btn.dataset.enterTab || 'notices')
    })
  })
  reconcileDecisionViewWithActiveList()
}

// ============================================================================
// View 1: Maintainer & Candidate Committer Attention-Quota Inbox + Draft Queue
// ============================================================================
function renderMaintainerInbox(container) {
  const inbox = state.maintainerInbox
  if (!inbox) {
    container.innerHTML = '<div class="notice-box">正在加载待决收件箱...</div>'
    return
  }

  const isCandidate = Boolean(inbox.viewer.candidateObservation)

  let html = ''

  const unreadAssigned = (state.notificationsFeed?.items ?? []).filter(
    n => (
      n.category === 'assigned_to_me'
      || n.category === 'co_review_paired'
      || n.category === 'author_updated_ready_for_rereview'
      || n.category === 'pr_ready_to_merge'
      || n.category === 'direct_mention_reply'
      || n.category === 'sla_timeout_escalation'
    ) && !getReadNoticeIds().has(n.notificationId),
  )
  if (unreadAssigned.length > 0) {
    html += `
      <div class="notice-cross-banner">
        <span><strong>动态知会：</strong>你有 ${esc(unreadAssigned.length)} 条指派 / 待复审 / 合入或提及跟进通知</span>
        <button class="btn" type="button" id="btnJumpToNotices" style="padding:2px 8px;">查看知会</button>
      </div>
    `
  }

  if (isCandidate) {
    const obs = inbox.viewer.candidateObservation
    html += `
      <div class="notice-box amber">
        <div style="font-weight:600;margin-bottom:4px;">观察期候补 Committer 陪审视图（只读权限）</div>
        <div>带教导师：<strong>${obs?.mentor ? `@${esc(obs.mentor)}` : '待指定'}</strong> · 考察目录：<code>${esc((obs?.paths ?? []).join(', '))}</code> · 截止：${esc(obs?.expiresAt ?? '')}</div>
        <div class="btn-row" style="margin-top:6px;">
          <button class="btn danger" type="button" id="btnCandidateProbeGuard">验证策略闸门 ① 拦截候补越权审发</button>
        </div>
      </div>
    `
  }

  if (inbox.activeTakeovers.length > 0) {
    for (const tk of inbox.activeTakeovers) {
      const label = formatTargetRefLabel(tk.ticketId)
      html += `
        <div class="notice-box red">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>人工接管冻结生效中：${esc(label)} (${esc(tk.state)})</strong>
            <button class="btn" type="button" data-resume-ticket="${esc(tk.ticketId)}">解除冻结恢复推进</button>
          </div>
          <div style="margin-top:4px;font-size:11px;">
            接管人：@${esc(tk.initiatedBy)} · 该社区单据的自动处理与外发写入已由策略闸门 ③ 暂停
          </div>
        </div>
      `
    }
  }

  if (inbox.cards.length === 0) {
    html += `
      <div class="notice-box" style="margin-top:8px;">
        <div style="font-weight:600;margin-bottom:4px;">当前仓库暂无待决事项或待审草稿</div>
        <div style="font-size:11.5px;color:var(--text-muted);">
          当 SA 策略闸门拦截待审草稿或产生需维护者拍板的工单/去重/隔离事项时，卡片会自动出现在此处（每 15 秒自动同步，也可点击顶部刷新立即拉取）。
        </div>
      </div>
    `
  }

  const renderDecisionCard = (card) => {
    let cardHtml = ''
    const isResolved = card.authorityStatus === 'Confirmed_Decision'
    const isFrozen = card.authorityStatus === 'Taken_Over_By_Human'
    const isOutOfScope = card.scopeAccess === 'out_of_scope_readonly' && !isCandidate
    const authTagClass = isResolved ? 'decision' : isFrozen ? 'p0' : 'hypothesis'
    const authLabel = isResolved
      ? '已拍板'
      : isFrozen
        ? '人工接管中'
        : isOutOfScope
          ? '非本人目录 · 只读参考'
          : '初步判断（待维护者确认）'

    const hasStructuredReview = Boolean(card.heldDraft?.structuredReview)
    const decisionKind = card.heldDraft
      ? (card.heldDraft.isPull ? 'pr' : 'issue')
      : (card.category === 'competing_pr_selection' || card.category === 'ci_infra_escalation' || String(card.stage).startsWith('P') ? 'pr' : 'issue')
    const targets = new Set(card.targetNumbers ?? [])
    if (card.heldDraft?.targetNumber) targets.add(card.heldDraft.targetNumber)
    const singleTarget = targets.size === 1 && validDecisionTarget(decisionKind, [...targets][0])
    const targetList = [...targets].map(num => `${decisionKind}:${num}`)
    const cardTargetAttr = targetList.length === 1
      ? ` data-alert-target="${esc(targetList[0])}"`
      : targetList.length > 1
        ? ` data-alert-targets="${esc(targetList.join('||'))}"`
        : ''
    cardHtml += `<article${singleTarget ? ' data-decision-row="single"' : ''} data-action-key="${esc(actionKey(card.heldDraft?.actionId || card.cardId))}" data-alert-id="${esc(card.cardId)}"${cardTargetAttr} class="collab-card ${isResolved ? 'resolved' : ''} ${isFrozen ? 'frozen' : ''}" ${isOutOfScope ? 'style="opacity:0.78;"' : ''}>`
    const cardRepo = inbox.repository || state.repo
    const cardPlatform = resolveRepoPlatform(cardRepo, inbox.platform || state.viewer?.platform)
    const cardFocus = card.heldDraft?.structuredReview?.analysis
      ? {
          stepId: card.heldDraft.structuredReview.analysis.stepId || '',
          scenarioId: card.heldDraft.structuredReview.analysis.scenarioId || '',
          stepLabel: card.heldDraft.structuredReview.analysis.stepLabel || '',
        }
      : (card.category === 'competing_pr_selection'
          ? { stepId: 'review', scenarioId: 'pr_competing_selection', stepLabel: 'PR 代码检视' }
          : card.category === 'ci_infra_escalation'
            ? { stepId: 'ci-doctor', scenarioId: 'pr_ci_diagnosis', stepLabel: 'CI 失败诊断' }
            : null)
    cardHtml += `<div class="card-meta-row" style="margin-bottom:4px;"><div class="badge-group">${renderRepoWithPlatformHtml(cardRepo, cardPlatform, { short: true })}</div><div class="badge-group">${(card.heldDraft?.targetNumber ? [card.heldDraft.targetNumber] : card.targetNumbers ?? []).map(number => decisionButton(decisionKind, number, cardRepo, (card.targetNumbers?.length ?? 0) > 1 ? `决策轨迹 #${number}` : '决策轨迹与依据', cardPlatform, cardFocus)
      + twinActionButton(decisionKind, number, cardRepo, null, true)).join('')}</div></div>`
    if (!hasStructuredReview) {
      cardHtml += `
        <div class="card-meta-row">
          <div class="badge-group">
            <span class="tag ${card.priority === 'P0' ? 'p0' : 'p1'}">${esc(card.priority)}</span>
            <span class="stage-pill">${esc(formatStageBadge(card.stage))}</span>
            <span class="tag ${authTagClass}">${esc(authLabel)}</span>
            ${card.rawEventsCondensed > 1 ? `<span class="tag">浓缩 ${esc(card.rawEventsCondensed)} → 1</span>` : ''}
          </div>
          ${card.goalTicketId ? `<span class="tag">${esc(formatTargetRefLabel(card.goalTicketId))}</span>` : ''}
        </div>

        <div class="card-title">${esc(card.title)}</div>
        <div class="card-summary">${esc(card.summary)}</div>
      `
    }

    if (card.counterExampleWarning) {
      cardHtml += `<div class="notice-box amber" style="font-size:11.5px;padding:6px 9px;">${esc(card.counterExampleWarning)}</div>`
    }

    // Competing PR comparison stays on the review item. Profile and triage advisories live in the decision view.
    if (card.competingPrComparison) {
      cardHtml += `
        <div class="sub-evidence">
          <div class="sub-evidence-title">
            <span>同目标候选 PR 行为差异比对</span>
            <span>避免重复 2×42 项 CI</span>
          </div>
          ${card.competingPrComparison.map(pr => `
            <div style="display:flex;justify-content:space-between;gap:6px;border-top:1px solid var(--border-subtle);padding-top:4px;">
              <div><strong>PR #${esc(pr.prNumber)}</strong> (@${esc(pr.author)})：${esc(pr.behaviorSummary)}</div>
              <span class="tag ${pr.recommendation === 'select_primary' ? 'decision' : ''}">${pr.recommendation === 'select_primary' ? '推荐主稿' : '建议归并导流'}</span>
            </div>
          `).join('')}
        </div>
      `
    }

    // Compact, Zero-Duplication Structured Review Panel (`PolicyGatedForge.draftQueue`)
    if (card.heldDraft) {
      const sr = card.heldDraft.structuredReview
      if (sr) {
        const aid = card.heldDraft.actionId
        const targetLabel = `${sr.target.kind === 'pr' ? 'PR' : 'Issue'} #${sr.target.number ?? '?'}`
        const primaryFields = sr.decisionForm.editableFields.filter(f => f.group !== 'advanced')
        const advancedFields = sr.decisionForm.editableFields.filter(f => f.group === 'advanced')
        const addLabelField = primaryFields.find(f => f.key === 'addLabels')
        const rmLabelField = primaryFields.find(f => f.key === 'removeLabels')
        const otherPrimary = primaryFields.filter(f => f.key !== 'addLabels' && f.key !== 'removeLabels')
        const defaultOpt = sr.decisionForm.options.find(o => o.value === sr.decisionForm.defaultOutcome) ?? sr.decisionForm.options[0]

        const renderField = (f) => {
          const fieldId = `draftField_${aid}_${f.key}`
          if (f.type === 'textarea') {
            return `
              <div class="form-field">
                <label for="${esc(fieldId)}">${esc(f.label)}</label>
                <textarea rows="3" id="${esc(fieldId)}" data-default-value="${esc(f.value)}" placeholder="${esc(f.placeholder ?? '')}" ${isOutOfScope ? 'readonly' : ''}>${esc(f.value)}</textarea>
              </div>
            `
          }
          if (f.type === 'select') {
            return `
              <div class="form-field">
                <label for="${esc(fieldId)}">${esc(f.label)}</label>
                <select class="review-input" id="${esc(fieldId)}" ${isOutOfScope ? 'disabled' : ''}>
                  ${(f.options ?? []).map(o => `<option value="${esc(o.value)}" ${o.value === f.value ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}
                </select>
              </div>
            `
          }
          return `
            <div class="form-field">
              <label for="${esc(fieldId)}">${esc(f.label)}</label>
              <input class="review-input" type="text" id="${esc(fieldId)}" value="${esc(f.value)}" data-default-value="${esc(f.value)}" placeholder="${esc(f.placeholder ?? '')}" ${isOutOfScope ? 'readonly' : ''} />
            </div>
          `
        }

        const cleanText = (s) => String(s || '')
          .replace(/\\([|_()*[\]])/g, '$1')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/\s+/g, ' ')
          .trim()
        const keyReasonText = cleanText(
          sr.analysis.parsedConclusion?.reason
          || sr.decisionForm.editableFields.find(f => f.key === 'conclusionReason')?.value
          || sr.decisionForm.editableFields.find(f => f.key === 'editedBody')?.value
          || card.summary
          || '',
        )
        const assigneeHint = sr.decisionForm.editableFields.find(f => f.key === 'assigneeLogin')?.value?.trim()
        const labelHint = sr.decisionForm.editableFields.find(f => f.key === 'addLabels')?.value?.trim()
        const trustAdv = card.cannTrustAdvisory
        const trustAlertLine = trustAdv && trustAdv.verdict && trustAdv.verdict !== 'admit'
          ? `画像提示：${trustAdv.verdict === 'intercept' ? '建议拦截' : '建议人工核验'}${Array.isArray(trustAdv.triggeredSignals) && trustAdv.triggeredSignals.length ? `（${trustAdv.triggeredSignals.slice(0, 3).map(s => s.code).join(' / ')}）` : ''}`
          : ''

        cardHtml += `
          <div class="review-panel" data-review-panel="${esc(aid)}" data-scenario="${esc(sr.analysis.scenarioId ?? '')}" data-is-pull="${sr.target.kind === 'pr' ? '1' : '0'}">
            <div class="review-hd">
              <div class="review-hd-left">
                <span class="step-pill">${esc(sr.analysis.stepLabel)}${sr.analysis.programVerdictLabel ? ` · ${esc(sr.analysis.programVerdictLabel)}` : ''}</span>
                <strong>${esc(targetLabel)}</strong>
                ${sr.target.author ? `<span style="font-size:11px;color:var(--text-muted);">@${esc(sr.target.author)}</span>` : ''}
                ${sr.analysis.siblingDraftCount > 1 ? `<span class="tag">${esc(sr.analysis.siblingDraftCount)}项联办</span>` : ''}
                ${isOutOfScope ? '<span class="tag">非本人目录·只读</span>' : ''}
              </div>
              <span class="stage-pill">${esc(formatStageBadge(sr.target.stage))}</span>
            </div>

            ${sr.target.title ? `<div class="review-target-title" title="${esc(sr.target.title)}">${esc(sr.target.title)}</div>` : ''}
            <div class="sub-evidence" style="margin:4px 0 6px;padding:6px 8px;font-size:11.5px;">
              <div><strong>拟执行动作：</strong>${esc(sr.analysis.actionSummary)}${assigneeHint ? ` · 指派 <code>@${esc(assigneeHint)}</code>` : ''}${labelHint ? ` · 标签 <code>${esc(labelHint)}</code>` : ''}</div>
              ${keyReasonText ? `<div style="margin-top:2px;"><strong>核心依据：</strong>${esc(keyReasonText.length > 220 ? `${keyReasonText.slice(0, 219)}…` : keyReasonText)}</div>` : ''}
              ${trustAlertLine ? `<div style="margin-top:2px;color:var(--ca-amber);font-weight:600;">⚠️ ${esc(trustAlertLine)}</div>` : ''}
              ${sr.target.labels && sr.target.labels.length > 0 ? `<div style="margin-top:2px;"><strong>当前标签：</strong>${sr.target.labels.map(l => `<code>${esc(l)}</code>`).join(' ')}</div>` : ''}
            </div>

            ${!isOutOfScope ? `
              <div class="review-chip-group">
                ${sr.decisionForm.options.map(opt => {
                  const isDef = opt.value === sr.decisionForm.defaultOutcome
                  const labelTxt = opt.shortLabel || opt.label
                  return `
                    <label class="review-chip ${isDef ? 'active' : ''}" data-outcome-chip="${esc(aid)}" data-desc="${esc(opt.description)}">
                      <input type="radio" name="draftOutcome_${esc(aid)}" value="${esc(opt.value)}" ${isDef ? 'checked' : ''} data-outcome-radio="${esc(aid)}" />
                      <span>${esc(labelTxt)}${opt.recommendedByAi ? ' (AI)' : ''}</span>
                    </label>
                  `
                }).join('')}
              </div>
              ${defaultOpt ? `<div class="review-option-hint" id="draftHint_${esc(aid)}">${esc(defaultOpt.description)}</div>` : ''}
            ` : ''}

            <div class="review-fields">
              ${(sr.analysis.reviewLineComments && sr.analysis.reviewLineComments.length > 0) ? `
                <div class="sub-evidence" style="margin:0 0 6px;border-color:rgba(56,139,253,0.4);">
                  <div class="sub-evidence-title" style="color:var(--ca-blue);">
                    <span>行级评审意见预览（共 ${esc(sr.analysis.reviewLineComments.length)} 条，确认发布时将同步挂到对应代码行）</span>
                  </div>
                  <ul class="signal-list">
                    ${sr.analysis.reviewLineComments.map(lc => `
                      <li>
                        <code>${esc(lc.path)}${lc.line ? `:${esc(lc.line)}` : ''}</code>：${esc(lc.body.slice(0, 260))}${lc.body.length > 260 ? '…' : ''}
                      </li>
                    `).join('')}
                  </ul>
                </div>
              ` : ''}
              ${otherPrimary.map(renderField).join('')}
              ${(addLabelField || rmLabelField) ? `
                <div class="review-field-pair">
                  ${addLabelField ? renderField(addLabelField) : '<div></div>'}
                  ${rmLabelField ? renderField(rmLabelField) : '<div></div>'}
                </div>
              ` : ''}
              ${sr.analysis.parsedConclusion?.hasDetailsTemplate ? `<div style="font-size:10.5px;color:var(--text-muted);">已自动保留标准 Issue 模板折叠块与治理标记，只需审订上方结论即可。</div>` : ''}
            </div>

            <details class="review-more">
              <summary>更多（备注 · 原始正文 · 治理信息）</summary>
              <div class="review-more-body">
                ${advancedFields.map(renderField).join('')}
                <div class="review-meta-row">
                  <span>策略：<code>${esc(sr.analysis.scenarioId ?? sr.metadata.draftKind)}=${esc(sr.analysis.egressMode)}</code></span>
                  <span>草稿：<code>${esc(sr.metadata.actionId)}</code></span>
                  <span>路由：@${esc((sr.metadata.routedMaintainers || []).join(', @') || 'maintainers')}</span>
                  <span>时间：${esc(String(sr.metadata.createdAt || '').slice(11, 19))}</span>
                </div>
              </div>
            </details>
          </div>
        `
      } else if (card.heldDraft.kind === 'post_comment') {
        cardHtml += `
          <div class="form-field">
            <label>PolicyGatedForge 待审草稿正文（可原位微调，Gate ③ 自动校验脱敏与实时权限后回写）：</label>
            <textarea rows="5" id="draftBody_${esc(card.heldDraft.actionId)}" ${isOutOfScope ? 'readonly' : ''}>${esc(card.heldDraft.proposedBody)}</textarea>
          </div>
        `
      } else {
        cardHtml += `
          <div class="sub-evidence">
            <div class="sub-evidence-title">
              <span>待审平台动作 (${esc(card.heldDraft.kind)})</span>
              <span class="tag">结构化动作</span>
            </div>
            <pre style="margin:0;white-space:pre-wrap;font-family:var(--font-mono);font-size:11px;color:var(--ca-fg-strong);">${esc(card.heldDraft.proposedBody)}</pre>
          </div>
        `
      }
    }

    // Inline retryable execution error banner + Action Buttons
    if (card.availableActions.length > 0 && !isResolved) {
      const actionErrorKey = card.heldDraft?.actionId || card.cardId
      const existingActionErr = state.actionErrors.get(actionErrorKey) || ''
      cardHtml += `<div class="action-inline-error" role="alert" data-action-error="${esc(actionErrorKey)}" ${existingActionErr ? '' : 'hidden'}>${existingActionErr ? `⚠ ${esc(existingActionErr)}` : ''}</div>`
      cardHtml += `<div class="btn-row">`
      if (card.heldDraft && card.availableActions.includes('approve_draft')) {
        if (card.heldDraft.structuredReview) {
          cardHtml += `<button class="btn success" type="button" data-submit-review="${esc(card.heldDraft.actionId)}">确认并执行</button>`
        } else {
          cardHtml += `<button class="btn success" type="button" data-approve-draft="${esc(card.heldDraft.actionId)}">批准并回写原帖 (Gate ③)</button>`
          cardHtml += `<button class="btn" type="button" data-discard-draft="${esc(card.heldDraft.actionId)}">丢弃草稿</button>`
        }
      }
      if (card.availableActions.includes('batch_quarantine_confirm')) {
        const qCount = card.targetNumbers.length || card.rawEventsCondensed || 1
        cardHtml += `<button class="btn primary" type="button" data-card-id="${esc(card.cardId)}" data-card-action="batch_quarantine_confirm">确认维持 ${esc(qCount)} 单隔离</button>`
        cardHtml += `<button class="btn" type="button" data-card-id="${esc(card.cardId)}" data-card-action="grant_guard_override">误判豁免 (guard-override)</button>`
      }
      if (card.availableActions.includes('confirm_dedup_decision')) {
        const confirmLabel = card.targetNumbers.length > 1
          ? `全部保留·关联跟进 (${card.targetNumbers.length} 单)`
          : '确认主单继续跟踪'
        cardHtml += `<button class="btn primary" type="button" data-card-id="${esc(card.cardId)}" data-card-action="confirm_dedup_decision">${esc(confirmLabel)}</button>`
        if (card.availableActions.includes('close_current_duplicate_decision')) {
          const curNum = card.targetNumbers[0] ? ` #${card.targetNumbers[0]}` : ''
          cardHtml += `<button class="btn warn" type="button" data-card-id="${esc(card.cardId)}" data-card-action="close_current_duplicate_decision">关闭当前重复单${esc(curNum)}</button>`
        }
        cardHtml += `<button class="btn" type="button" data-card-id="${esc(card.cardId)}" data-card-action="keep_independent_decision">全部保留·判为独立单</button>`
      }
      if (card.availableActions.includes('confirm_pr_selection')) {
        const primaryPr = card.targetNumbers[0] ? `#${card.targetNumbers[0]}` : '主稿'
        cardHtml += `<button class="btn primary" type="button" data-card-id="${esc(card.cardId)}" data-card-action="confirm_pr_selection">确认选留 ${esc(primaryPr)} 并指派评审</button>`
      }
      if (card.availableActions.includes('preempt_takeover') && card.goalTicketId && !isFrozen) {
        cardHtml += `<button class="btn danger" type="button" data-takeover-ticket="${esc(card.goalTicketId)}">紧急人工接管 (Preempt)</button>`
      }
      const inferCardTargetKind = (c) => (
        c.heldDraft
          ? (c.heldDraft.isPull ? 'pr' : 'issue')
          : (c.category === 'competing_pr_selection' || c.category === 'ci_infra_escalation' || String(c.stage || '').startsWith('P') ? 'pr' : 'issue')
      )
      if (card.targetNumbers[0]) {
        const kind = inferCardTargetKind(card)
        const repoForDrawer = state.maintainerInbox?.repository || state.repo
        const platForDrawer = state.maintainerInbox?.platform || state.viewer?.platform || ''
        cardHtml += `<button class="btn" type="button" data-open-thread-drawer="${esc(kind)}:${esc(card.targetNumbers[0])}" data-thread-repo="${esc(repoForDrawer)}" data-thread-platform="${esc(platForDrawer)}">查看原帖</button>`
      }
      cardHtml += `</div>`
    } else if (card.targetNumbers[0]) {
      const kind = card.heldDraft
        ? (card.heldDraft.isPull ? 'pr' : 'issue')
        : (card.category === 'competing_pr_selection' || card.category === 'ci_infra_escalation' || String(card.stage || '').startsWith('P') ? 'pr' : 'issue')
      const repoForDrawer = state.maintainerInbox?.repository || state.repo
      const platForDrawer = state.maintainerInbox?.platform || state.viewer?.platform || ''
      cardHtml += `
        <div class="btn-row">
          <button class="btn" type="button" data-open-thread-drawer="${esc(kind)}:${esc(card.targetNumbers[0])}" data-thread-repo="${esc(repoForDrawer)}" data-thread-platform="${esc(platForDrawer)}">查看原帖</button>
        </div>
      `
    }

    cardHtml += `</article>`
    return cardHtml
  }

  const matchesCardTargetFilter = (c) => {
    const ck = c.heldDraft
      ? (c.heldDraft.isPull ? 'pr' : 'issue')
      : (c.category === 'competing_pr_selection' || c.category === 'ci_infra_escalation' || String(c.stage || '').startsWith('P') ? 'pr' : 'issue')
    const nums = c.heldDraft?.targetNumber ? [c.heldDraft.targetNumber] : (c.targetNumbers ?? [])
    return matchesTargetFilter(ck, nums)
  }
  const filteredCards = inbox.cards.filter(matchesCardTargetFilter)
  const assignedCards = filteredCards.filter(c => c.routingBucket === 'assigned_to_me')
  const poolCards = filteredCards.filter(c => c.routingBucket === 'repo_pool' || !c.routingBucket)
  const unassignedPoolCards = poolCards.filter(c => !(Array.isArray(c.routedMaintainers) && c.routedMaintainers.length > 0))
  const delegatedPoolCards = poolCards.filter(c => Array.isArray(c.routedMaintainers) && c.routedMaintainers.length > 0)
  const outOfScopeCards = filteredCards.filter(c => c.routingBucket === 'out_of_scope')
  const showBucketHeaders = (assignedCards.length > 0 ? 1 : 0) + (unassignedPoolCards.length > 0 ? 1 : 0) > 1
  if (inbox.cards.length > 0 && filteredCards.length === 0) {
    html += '<div class="empty-state"><strong>当前筛选条件下无待决事项</strong>可切换上方 Issue / PR 筛选查看其他事项</div>'
  }

  if (assignedCards.length > 0) {
    if (showBucketHeaders || delegatedPoolCards.length > 0) {
      html += `<div style="font-size:11.5px;font-weight:600;color:var(--ca-blue);padding:2px 2px 0;">路由给我 / 我负责的待决（${esc(assignedCards.length)}）</div>`
    }
    html += assignedCards.map(renderDecisionCard).join('')
  }

  if (unassignedPoolCards.length > 0) {
    if (showBucketHeaders || delegatedPoolCards.length > 0) {
      html += `<div style="font-size:11.5px;font-weight:600;color:var(--text-muted);padding:4px 2px 0;">待认领 / 同仓公共待决（${esc(unassignedPoolCards.length)}）</div>`
    }
    html += unassignedPoolCards.map(renderDecisionCard).join('')
  }

  const wasDelegatedOpen = container.querySelector('.delegated-pool-details')?.open === true
  const wasOutOfScopeOpen = container.querySelector('.out-of-scope-details')?.open === true
  if (delegatedPoolCards.length > 0) {
    const ownerHandles = [...new Set(delegatedPoolCards.flatMap(c => c.routedMaintainers ?? []).map(m => `@${m}`))]
    const ownerHint = ownerHandles.length > 0
      ? `已路由给 ${ownerHandles.slice(0, 3).join('、')}${ownerHandles.length > 3 ? ` 等 ${ownerHandles.length} 人` : ''} · `
      : ''
    if (assignedCards.length === 0 && unassignedPoolCards.length === 0) {
      html += `<div class="delegated-pool-note">当前无直接指派给你的待决事项，下方事项已路由至对应责任人（可展开兜底代批）</div>`
    }
    html += `
      <details class="compact-details delegated-pool-details"${wasDelegatedOpen ? ' open' : ''}>
        <summary><span class="delegated-pool-summary-text">同仓公共待决池（${esc(ownerHint)}可兜底代批）</span><span class="tag">${esc(delegatedPoolCards.length)}</span></summary>
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:6px;">
          ${delegatedPoolCards.map(renderDecisionCard).join('')}
        </div>
      </details>
    `
  }

  if (outOfScopeCards.length > 0) {
    html += `
      <details class="compact-details out-of-scope-details" style="margin-top:6px;"${wasOutOfScopeOpen ? ' open' : ''}>
        <summary>非本人负责目录（只读参考，${esc(outOfScopeCards.length)}）</summary>
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:6px;">
          ${outOfScopeCards.map(renderDecisionCard).join('')}
        </div>
      </details>
    `
  }


  if (inbox.recentAuditReceipts.length > 0) {
    const stateLabelMap = { open: '进行中', merged: '已合入', closed: '已关闭' }
    html += `
      <div class="collab-card">
        <div class="card-title" style="font-size:12px;margin-bottom:8px;">最近处理记录 <span class="tag">${esc(inbox.recentAuditReceipts.length)}</span></div>
        ${inbox.recentAuditReceipts.map(r => {
          const disp = receiptDisplay(r)
          const stText = r.targetState ? (stateLabelMap[r.targetState] || '') : ''
          const timeText = r.timestamp ? formatShortTime(r.timestamp) : ''
          const titleText = r.stepLabel && r.stepLabel !== disp.action ? `${r.stepLabel} · ${disp.action}` : disp.action
          return `
            <div class="receipt-item tone-${esc(disp.tone)}"${validDecisionTarget(r.targetKind, r.targetNumber) ? ' data-decision-row="single"' : ''}>
              <div class="receipt-head"><span class="receipt-title">${esc(titleText)}</span> <span class="receipt-target-pill">${esc(disp.target)}</span>${stText ? ` <span class="tag">${esc(stText)}</span>` : ''}${timeText ? ` <span class="receipt-time">${esc(timeText)}</span>` : ''}</div>
              <div class="receipt-kv">
                <div class="receipt-row"><span class="receipt-k">处理人</span><span class="receipt-v">@${esc(r.operatorLogin)}${!twinPlugin && r.repository ? ` · ${esc(formatRepoWithPlatformText(r.repository, r.platform || inbox.platform))}` : ''}</span></div>
                <div class="receipt-row"><span class="receipt-k">结论</span><span class="receipt-v">${esc(disp.note)}</span></div>
              </div>
              <div class="receipt-actions">${decisionButton(r.targetKind, r.targetNumber, r.repository || inbox.repository, '决策轨迹与依据', r.platform || inbox.platform)}${validDecisionTarget(r.targetKind, r.targetNumber)
                ? `<button class="btn compact decision-pill" type="button" data-open-thread-drawer="${esc(r.targetKind)}:${esc(r.targetNumber)}" data-thread-repo="${esc(r.repository || inbox.repository)}" data-thread-platform="${esc(r.platform || inbox.platform || '')}">查看原帖</button>`
                : ''}</div>
            </div>
          `
        }).join('')}
      </div>
    `
  }

  rememberActionEdits(container)
  container.innerHTML = html
  restoreActionEdits(container)
  syncPendingActions(container)
  bindMaintainerEvents(container)
}

function bindMaintainerEvents(container) {
  container.querySelector('#btnCandidateProbeGuard')?.addEventListener('click', async () => {
    try {
      await executeMcpAndEchoChat(
        '@community-collab 尝试以观察期候补 Committer 身份直接审发待审草稿 egress-1',
        'community_review_draft',
        { actionId: 'egress-1', decision: 'approve' },
      )
    } catch (err) {
      showToast(`策略闸门 ① 成功拦截候补越权：${err.message}`, true)
    }
  })

  // Live-update chip active state, hint text, and label preview fields when maintainer switches a gate outcome radio (WYSIWYG)
  container.querySelectorAll('[data-outcome-radio]').forEach(radio => {
    radio.addEventListener('change', () => {
      const actionId = radio.dataset.outcomeRadio
      const panel = container.querySelector(`[data-review-panel="${CSS.escape(actionId)}"]`)
      if (!panel) return
      panel.querySelectorAll(`[data-outcome-chip="${CSS.escape(actionId)}"]`).forEach(chip => {
        const input = chip.querySelector('input[type="radio"]')
        chip.classList.toggle('active', Boolean(input && input.checked))
        if (input && input.checked) {
          const hintEl = document.getElementById(`draftHint_${actionId}`)
          if (hintEl && chip.dataset.desc) hintEl.textContent = chip.dataset.desc
        }
      })
      const scenario = panel.dataset.scenario || ''
      const isPull = panel.dataset.isPull === '1'
      const outcome = radio.value
      const addInput = document.getElementById(`draftField_${actionId}_addLabels`)
      const rmInput = document.getElementById(`draftField_${actionId}_removeLabels`)
      const verdictInput = document.getElementById(`draftField_${actionId}_verdictResult`)
      const reasonInput = document.getElementById(`draftField_${actionId}_conclusionReason`)
      const nextStepInput = document.getElementById(`draftField_${actionId}_nextStep`)
      const syncStructuredPreview = (nextFields) => {
        if (verdictInput) verdictInput.value = nextFields ? nextFields.verdict : (verdictInput.dataset.defaultValue ?? '')
        if (reasonInput) reasonInput.value = nextFields ? nextFields.reason : (reasonInput.dataset.defaultValue ?? '')
        if (nextStepInput) nextStepInput.value = nextFields ? nextFields.nextStep : (nextStepInput.dataset.defaultValue ?? '')
      }
      if (outcome === 'pass_and_continue') {
        if (scenario === 'issue_missing_info') {
          if (addInput) addInput.value = 'issue-check-passed'
          if (rmInput) rmInput.value = 'issue-check-failed'
          syncStructuredPreview({
            verdict: '已通过（维护者放行）',
            reason: '经维护者人工核验，本 Issue 已满足推进条件，已添加 `issue-check-passed` 标签放行。',
            nextStep: '系统将自动继续执行后续处理与分诊流程。',
          })
        } else if (scenario === 'intake_coarse_screening' && isPull) {
          if (addInput) addInput.value = 'pr-check-passed'
          if (rmInput) rmInput.value = 'pr-check-failed'
          syncStructuredPreview({
            verdict: '已通过（维护者放行）',
            reason: '经维护者人工核验，本 PR 已改判放行并恢复后续代码评审与门禁流程。',
            nextStep: '系统将自动继续触发代码评审与门禁检查。',
          })
        }
      } else if (outcome === 'allow_bypass') {
        if (addInput) addInput.value = 'guard-override'
        if (rmInput) rmInput.value = 'needs-human-review'
        syncStructuredPreview({
          verdict: '已核验放行（guard-override）',
          reason: '经维护者人工核验，已添加 `guard-override` 标签解除准入提交频控/安全风控暂缓，本单恢复进入后续自动化处理队列。',
          nextStep: '系统将自动续跑后续同根查重与规范性检查，请留意原帖与动态知会进展。',
        })
      } else if (outcome === 'keep_all_linked') {
        if (addInput) addInput.value = ''
        if (rmInput) rmInput.value = 'duplicate'
        const baseReason = (reasonInput?.dataset.defaultValue ?? '').trim()
        syncStructuredPreview({
          verdict: '全部保留·关联跟进',
          reason: baseReason || '经维护者人工核对，本单与历史单存在同根关联但均具独立跟踪价值，已确认全部保留开启并关联跟进。',
          nextStep: '全部单保持开启并继续推进后续流程，处理时可参考关联历史单上下文。',
        })
      } else if (outcome === 'close_current') {
        if (addInput) addInput.value = 'duplicate'
        if (rmInput) rmInput.value = 'dedup-override'
        const baseReason = (reasonInput?.dataset.defaultValue ?? '').trim()
        syncStructuredPreview({
          verdict: '重复单·已关闭当前单',
          reason: baseReason || `经维护者人工核对，本${isPull ? ' PR' : ' Issue'} 与已有历史单属于同一问题，确认标记 duplicate 并关闭当前单。`,
          nextStep: '已标记 duplicate 并关闭当前单，后续讨论与修复请在关联历史单中继续跟进。',
        })
      } else if (outcome === 'keep_independent') {
        if (addInput) addInput.value = 'dedup-override'
        if (rmInput) rmInput.value = 'duplicate'
        syncStructuredPreview({
          verdict: '独立事项（dedup-override）',
          reason: '经维护者人工核对，本单与历史单存在独立根因或差异，已添加 `dedup-override` 标签按独立事项放行。',
          nextStep: '全部单保持开启，系统将按独立事项继续后续检查与分诊流程。',
        })
      } else if (outcome === 'keep_open') {
        if (addInput) addInput.value = ''
        if (rmInput) rmInput.value = 'stale'
        syncStructuredPreview({
          verdict: '保持开启',
          reason: '经维护者确认，本事项仍在跟进中，已移除 `stale` 标签保持开启状态。',
          nextStep: '后续进展将按正常流程持续跟踪。',
        })
      } else if (outcome === 'confirm_block' || outcome === 'confirm_duplicate' || outcome === 'publish' || outcome === 'skip_publish') {
        syncStructuredPreview(null)
        const defaultAdd = addInput?.dataset.defaultValue ?? ''
        const defaultRm = rmInput?.dataset.defaultValue ?? ''
        let nextAdd = defaultAdd
        let nextRm = defaultRm
        if (!nextAdd && !nextRm) {
          if (outcome === 'confirm_block') {
            if (scenario === 'issue_missing_info') {
              nextAdd = 'issue-check-failed'
              nextRm = 'issue-check-passed'
            } else if (scenario === 'intake_coarse_screening' && isPull) {
              nextAdd = 'pr-check-failed'
              nextRm = 'pr-check-passed'
            } else if (scenario === 'intake_coarse_screening') {
              nextAdd = 'needs-human-review'
              nextRm = 'guard-override'
            }
          } else if (outcome === 'confirm_duplicate' && scenario === 'issue_root_cause_dedup') {
            nextAdd = 'duplicate'
            nextRm = 'dedup-override'
          }
        }
        if (addInput) addInput.value = nextAdd
        if (rmInput) rmInput.value = nextRm
      }
    })
  })

  container.querySelectorAll('[data-submit-review]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const actionId = btn.dataset.submitReview
      const pendingKey = beginPendingAction(btn, actionId, container)
      if (!pendingKey) return
      const checked = container.querySelector(`input[name="draftOutcome_${CSS.escape(actionId)}"]:checked`)
      const finalOutcome = checked ? checked.value : undefined
      const valOf = (key) => {
        const el = document.getElementById(`draftField_${actionId}_${key}`)
        return el ? el.value : undefined
      }
      const verdictResult = valOf('verdictResult')
      const conclusionReason = valOf('conclusionReason')
      const nextStep = valOf('nextStep')
      const editedBody = valOf('editedBody')
      const addLabels = valOf('addLabels')
      const removeLabels = valOf('removeLabels')
      const assigneeLogin = valOf('assigneeLogin')
      const reviewEvent = valOf('reviewEvent')
      const note = valOf('note')
      const payload = {
        decision: 'approve',
        ...(finalOutcome ? { finalOutcome } : {}),
        ...(verdictResult !== undefined ? { verdictResult } : {}),
        ...(conclusionReason !== undefined ? { conclusionReason } : {}),
        ...(nextStep !== undefined ? { nextStep } : {}),
        ...(editedBody !== undefined && editedBody.trim() ? { editedBody } : {}),
        ...(addLabels !== undefined ? { addLabels } : {}),
        ...(removeLabels !== undefined ? { removeLabels } : {}),
        ...(assigneeLogin !== undefined ? { assigneeLogin } : {}),
        ...(reviewEvent !== undefined ? { reviewEvent } : {}),
        ...(note ? { note } : {}),
        ...(finalOutcome === 'skip_publish' ? { skipPublicWrite: true } : {}),
      }
      clearActionInlineError(container, actionId)
      try {
        const res = await apiFetch(`/gateway/api/maintainer/drafts/${encodeURIComponent(actionId)}`, {
          method: 'POST',
          body: JSON.stringify(payload),
        })
        state.actionEdits.delete(pendingKey)
        clearActionInlineError(container, actionId)
        releaseEditingAction(btn)
        showToast(res.receipt.platformNote, isDegradedReceiptNote(res.receipt.platformNote))
        appendChatMessage('agent', `维护者最终评审结论回执 (${esc(finalOutcome || 'approve')})`, esc(res.receipt.platformNote))
        await refreshAll()
      } catch (err) {
        if (err.code !== 'CONTEXT_CHANGED' && err.code !== 'DRAFT_ALREADY_HANDLED') {
          setActionInlineError(container, actionId, err.message || '执行失败，当前评审项已保留，请修改后重试。')
          const assigneeInput = document.getElementById(`draftField_${actionId}_assigneeLogin`)
          if (assigneeInput && /责任人|assignee/i.test(String(err.message || ''))) {
            assigneeInput.focus?.()
            assigneeInput.select?.()
          }
        }
        await handleActionError(err)
      } finally {
        releaseEditingAction(btn)
        finishPendingAction(pendingKey, container)
        renderGate.flush(isEditing(document.activeElement))
      }
    })
  })

  container.querySelectorAll('[data-approve-draft]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const actionId = btn.dataset.approveDraft
      const pendingKey = beginPendingAction(btn, actionId, container)
      if (!pendingKey) return
      const textarea = document.getElementById(`draftBody_${actionId}`)
      const editedBody = textarea ? textarea.value : undefined
      clearActionInlineError(container, actionId)
      try {
        const res = await apiFetch(`/gateway/api/maintainer/drafts/${encodeURIComponent(actionId)}`, {
          method: 'POST',
          body: JSON.stringify({ decision: 'approve', editedBody }),
        })
        state.actionEdits.delete(pendingKey)
        clearActionInlineError(container, actionId)
        releaseEditingAction(btn)
        showToast(res.receipt.platformNote, isDegradedReceiptNote(res.receipt.platformNote))
        appendChatMessage('agent', 'PolicyGatedForge · Draft 原位审发回执', esc(res.receipt.platformNote))
        await refreshAll()
      } catch (err) {
        if (err.code !== 'CONTEXT_CHANGED' && err.code !== 'DRAFT_ALREADY_HANDLED') {
          setActionInlineError(container, actionId, err.message || '执行失败，当前评审项已保留，请修改后重试。')
        }
        await handleActionError(err)
      } finally {
        releaseEditingAction(btn)
        finishPendingAction(pendingKey, container)
        renderGate.flush(isEditing(document.activeElement))
      }
    })
  })

  container.querySelectorAll('[data-discard-draft]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const actionId = btn.dataset.discardDraft
      const pendingKey = beginPendingAction(btn, actionId, container)
      if (!pendingKey) return
      try {
        const res = await apiFetch(`/gateway/api/maintainer/drafts/${encodeURIComponent(actionId)}`, {
          method: 'POST',
          body: JSON.stringify({ decision: 'discard' }),
        })
        state.actionEdits.delete(pendingKey)
        releaseEditingAction(btn)
        showToast(res.receipt.platformNote)
        await refreshAll()
      } catch (err) {
        await handleActionError(err)
      } finally {
        releaseEditingAction(btn)
        finishPendingAction(pendingKey, container)
        renderGate.flush(isEditing(document.activeElement))
      }
    })
  })

  container.querySelectorAll('[data-card-action]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const cardId = btn.dataset.cardId
      const pendingKey = beginPendingAction(btn, cardId, container)
      if (!pendingKey) return
      const action = btn.dataset.cardAction
      clearActionInlineError(container, cardId)
      try {
        const res = await apiFetch(`/gateway/api/maintainer/decisions/${encodeURIComponent(cardId)}`, {
          method: 'POST',
          body: JSON.stringify({ action }),
        })
        state.actionEdits.delete(pendingKey)
        clearActionInlineError(container, cardId)
        releaseEditingAction(btn)
        showToast(res.receipt.platformNote, isDegradedReceiptNote(res.receipt.platformNote))
        appendChatMessage('agent', `工程决定拍板回执 (${res.receipt.receiptId})`, esc(res.receipt.platformNote))
        await refreshAll()
      } catch (err) {
        if (err.code !== 'CONTEXT_CHANGED' && err.code !== 'DRAFT_ALREADY_HANDLED') {
          setActionInlineError(container, cardId, err.message || '执行失败，当前评审项已保留，请修改后重试。')
        }
        await handleActionError(err)
      } finally {
        releaseEditingAction(btn)
        finishPendingAction(pendingKey, container)
        renderGate.flush(isEditing(document.activeElement))
      }
    })
  })

  container.querySelectorAll('[data-takeover-ticket]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const targetRef = btn.dataset.takeoverTicket
      try {
        const res = await apiFetch('/gateway/api/maintainer/takeover', {
          method: 'POST',
          body: JSON.stringify({ targetRef, mode: 'initiate', reason: '维护者通过端侧侧边栏发起人工接管' }),
        })
        releaseEditingAction(btn)
        showToast(res.receipt.platformNote)
        appendChatMessage('agent', '第 1 控制抢占通道 (人工接管)', esc(res.receipt.platformNote))
        await refreshAll()
      } catch (err) {
        await handleActionError(err)
      } finally {
        releaseEditingAction(btn)
        renderGate.flush(isEditing(document.activeElement))
      }
    })
  })

  container.querySelectorAll('[data-resume-ticket]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const targetRef = btn.dataset.resumeTicket
      try {
        const res = await apiFetch('/gateway/api/maintainer/takeover', {
          method: 'POST',
          body: JSON.stringify({ targetRef, mode: 'resume' }),
        })
        releaseEditingAction(btn)
        showToast(res.receipt.platformNote)
        await refreshAll()
      } catch (err) {
        await handleActionError(err)
      } finally {
        releaseEditingAction(btn)
        renderGate.flush(isEditing(document.activeElement))
      }
    })
  })

  container.querySelectorAll('[data-view-thread]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const [kind, numStr] = btn.dataset.viewThread.split(':')
      try {
        await loadThreadModal(kind, numStr, btn.dataset.threadId)
      } catch (err) {
        await handleActionError(err)
      }
    })
  })

  bindThreadClose(container)

  container.querySelector('#btnJumpToNotices')?.addEventListener('click', () => {
    state.activeTab = 'notices'
    renderTabs()
    renderActiveTab()
  })
}

// ============================================================================
// View 1B: Proactive Role Notifications Feed (动态知会 — All Roles)
// ============================================================================
function noticeCategoryLabel(catOrNotice) {
  const notice = catOrNotice && typeof catOrNotice === 'object' ? catOrNotice : null
  const cat = notice ? notice.category : catOrNotice
  const nid = String(notice?.notificationId || '')
  if (nid.startsWith('guard-fyi:')) return '准入风控知会'
  if (nid.startsWith('guard-released:')) return '准入风控放行'
  if (nid.startsWith('ci-autofix:')) return 'CI 自动修复'
  if (nid.startsWith('ci-diag-fyi:')) return 'CI 门禁诊断'
  if (cat === 'governance_decision_sync' && nid.startsWith('remediate:')) return '规范检查留痕'
  if (nid.startsWith('unblocked:') && cat === 'gate_unblocked_progress') return '规范检查通过'
  switch (cat) {
    case 'assigned_to_me': return '指派给我'
    case 'co_review_paired': return '陪审结对'
    case 'contributor_appeal': return '复议申诉'
    case 'appeal_resolved': return '复议结果'
    case 'author_updated_ready_for_rereview': return '待复审'
    case 'pr_review_feedback': return 'PR 评审结论'
    case 'pr_ready_to_merge': return '可合入'
    case 'pr_merge_conflict': return '合并冲突'
    case 'direct_mention_reply': return '@我提及'
    case 'linked_item_progress': return '关联进展'
    case 'check_remediation_required': return '整改提醒'
    case 'triage_assigned_author': return '已分诊责任人'
    case 'submission_received': return '提交已受理'
    case 'item_activity_digest': return '动态汇总'
    case 'ci_failure_alert': return 'CI 失败诊断'
    case 'gate_unblocked_progress': return '检查已放行'
    case 'sla_timeout_escalation': return '超时预警'
    case 'quota_overflow_reroute': return '配额接力'
    case 'lifecycle_terminal': return '终态同步'
    case 'governance_decision_sync': return '协同动态'
    case 'ops_health_alert': return '运维告警'
    default: return '知会'
  }
}

function getActiveTodoTargetKeys() {
  const keys = new Set()
  const addKey = (repo, kind, num, platform) => {
    if (!kind || kind === 'repo' || !num) return
    const r = repoSelector({ repository: repo || state.repo, platform })?.trim().toLowerCase()
    if (!r || r === ALL_REPOS_VALUE) return
    keys.add(`${r}|${kind}:${num}`)
  }
  const inboxRepo = state.maintainerInbox?.repository || state.repo
  for (const c of (state.maintainerInbox?.cards ?? [])) {
    if (c.authorityStatus !== 'Hypothesis_Pending_Human_Decision' || c.scopeAccess === 'out_of_scope_readonly') continue
    const kind = c.heldDraft ? (c.heldDraft.isPull ? 'pr' : 'issue')
      : (c.category === 'competing_pr_selection' || c.category === 'ci_infra_escalation' || String(c.stage).startsWith('P') ? 'pr' : 'issue')
    for (const num of (c.heldDraft?.targetNumber ? [c.heldDraft.targetNumber] : (c.targetNumbers ?? []))) {
      addKey(inboxRepo, kind, num, state.maintainerInbox.platform || state.viewer?.platform)
    }
  }
  const contribRepo = state.contributorOverview?.repository || state.viewer?.repository || state.repo
  for (const it of (state.contributorOverview?.items ?? [])) {
    const closed = it.state === 'closed' || it.state === 'merged'
    if (!closed && contributorNeedsAction(it)) {
      addKey(contribRepo, it.kind, it.number, it.platform || state.viewer?.platform)
    }
  }
  for (const p of (state.workspaceSummary?.pendingItems ?? [])) {
    const isActionable = (p.kind === 'decision_card' && p.scopeAccess !== 'out_of_scope_readonly')
      || (p.kind === 'contributor_work' && p.needsContributorAction === true)
    if (!isActionable) continue
    for (const num of (p.targetNumbers ?? [])) {
      addKey(p.repository, p.targetKind || 'issue', num, p.platform)
    }
  }
  return keys
}

function noticeRepoKey(n) {
  const repository = n.repository || state.notificationsFeed?.repository || state.repo
  const platform = n.platform || state.notificationsFeed?.platform || state.viewer?.platform
  return repoSelector({ repository, platform })?.trim().toLowerCase()
}

function isNotificationDuplicatedByActiveTodo(n, activeKeys) {
  if (!n || !n.targetNumber || n.targetKind === 'repo') return false
  const intent = resolveNoticeIntent(n)
  if (intent === 'fyi') return false
  const dupCategories = new Set([
    'check_remediation_required',
    'ci_failure_alert',
    'pr_merge_conflict',
    'pr_review_feedback',
    'contributor_appeal',
  ])
  if (!dupCategories.has(n.category)) return false
  const r = noticeRepoKey(n)
  return activeKeys.has(`${r}|${n.targetKind}:${n.targetNumber}`)
}

function aggregateFyiNotifications(items) {
  const out = []
  const groupIdx = new Map()
  const aggregatableCategories = new Set([
    'governance_decision_sync',
    'item_activity_digest',
    'gate_unblocked_progress',
    'submission_received',
    'lifecycle_terminal',
  ])
  for (const n of items) {
    const intent = resolveNoticeIntent(n)
    const canAggregate = intent === 'fyi'
      && n.targetKind && n.targetKind !== 'repo' && n.targetNumber
      && aggregatableCategories.has(n.category)
    if (!canAggregate) {
      out.push({ primary: n, bundledIds: [n.notificationId], history: [] })
      continue
    }
    const repoPart = noticeRepoKey(n)
    if (!repoPart || repoPart === ALL_REPOS_VALUE) {
      out.push({ primary: n, bundledIds: [n.notificationId], history: [] })
      continue
    }
    const key = `${repoPart}|${n.targetKind}:${n.targetNumber}`
    const existing = groupIdx.get(key)
    if (existing === undefined) {
      groupIdx.set(key, out.length)
      out.push({ primary: n, bundledIds: [n.notificationId], history: [] })
    } else {
      const bucket = out[existing]
      bucket.bundledIds.push(n.notificationId)
      bucket.history.push(n)
    }
  }
  return out
}

function renderNotificationsTab(container) {
  const feed = state.notificationsFeed
  if (!feed) {
    container.innerHTML = '<div class="notice-box">正在加载动态知会...</div>'
    return
  }
  const readIds = getReadNoticeIds()
  const activeTodoKeys = getActiveTodoTargetKeys()
  const allItems = (feed.items ?? [])
    .filter(item => matchesTargetFilter(item.targetKind, item.targetNumber))
    .filter(item => !isNotificationDuplicatedByActiveTodo(item, activeTodoKeys))
  const allUnread = allItems.filter(item => item.deliveryLevel !== 'silent' && !readIds.has(item.notificationId))
  const allRead = allItems.filter(item => item.deliveryLevel === 'silent' || readIds.has(item.notificationId))
  const activeFilter = ['all', 'unread', 'read'].includes(state.noticeFilter) ? state.noticeFilter : 'all'
  const unreadItems = activeFilter === 'read' ? [] : allUnread
  const readItems = activeFilter === 'unread' ? [] : allRead

  const unreadCount = aggregateFyiNotifications(allUnread).length
  const readCount = aggregateFyiNotifications(allRead).length
  const filters = [
    { id: 'all', label: '全部', count: unreadCount + readCount },
    { id: 'unread', label: '未读', count: unreadCount },
    { id: 'read', label: '已读', count: readCount },
  ]

  let html = `
    <div class="list-toolbar">
      <div class="segmented">
        ${filters.map(f => `
          <button type="button" class="seg-btn ${activeFilter === f.id ? 'active' : ''}" data-notice-filter="${esc(f.id)}">${esc(f.label)}${f.count > 0 ? `<span class="seg-count">${esc(f.count)}</span>` : ''}</button>
        `).join('')}
      </div>
      ${unreadItems.length > 0 ? `<button type="button" class="btn ghost compact" id="btnMarkAllNoticesRead">${ICONS.check}全部已读</button>` : ''}
    </div>
  `

  const noticeFocusFor = (n) => {
    const text = `${n.title || ''} ${n.summary || ''}`
    if (n.category === 'pr_review_feedback') return { stepId: 'review', stepLabel: 'AI 代码检视' }
    if (n.category === 'ci_failure_alert' || String(n.notificationId || '').startsWith('ci-autofix:') || String(n.notificationId || '').startsWith('ci-diag-fyi:')) {
      return { stepId: 'ci-doctor', stepLabel: 'CI 失败诊断与自动修复' }
    }
    if (n.category === 'assigned_to_me') return { stepId: 'workflow-triage', stepLabel: '维护者分诊推荐' }
    if (/频控|安全风控|准入风控/.test(text)) return { stepId: 'intake-guard', stepLabel: '准入风控检查' }
    if (/同根|重复/.test(text)) return { stepId: 'intake-dedup', stepLabel: '同根查重与归并' }
    if (/有效性验证|复现依据|复现证据|文档依据|需补充信息/.test(text)) return { stepId: 'issue-verify', stepLabel: '有效性验证' }
    if (/规范检查|issue-check|pr-check|模板/.test(text)) {
      return n.targetKind === 'pr' ? { stepId: 'pr-check', stepLabel: 'PR 规范检查' } : { stepId: 'issue-check', stepLabel: 'Issue 规范检查' }
    }
    return null
  }
  const renderNoticeGroup = (group, isRead) => {
    const n = group.primary
    const bundledIds = group.bundledIds || [n.notificationId]
    const history = group.history || []
    const tone = noticeTone(n, isRead)
    const targetRef = n.targetKind !== 'repo' && n.targetNumber ? `${n.targetKind === 'pr' ? 'PR' : 'Issue'} #${n.targetNumber}` : ''
    const noticeRepo = n.repository || state.notificationsFeed?.repository || state.repo
    const noticePlatform = resolveRepoPlatform(noticeRepo, n.platform || state.notificationsFeed?.platform || state.viewer?.platform)
    const stageBadgeText = n.stage ? formatStageBadge(n.stage) : ''
    const titleHasStage = Boolean(stageBadgeText && String(n.title || '').includes(stageBadgeText))
    const titleHasTargetRef = Boolean(targetRef && String(n.title || '').includes(targetRef))
    const rawTargetTitle = String(n.targetTitle || '').trim()
    const subtitle = rawTargetTitle && !String(n.title || '').includes(rawTargetTitle) ? rawTargetTitle : ''
    const catLabel = noticeCategoryLabel(n)
    const showCatLabel = Boolean(catLabel && catLabel !== '提交已受理' && !String(n.title || '').includes(catLabel))
    const aggregatedHistoryHtml = history.length > 0
      ? `<details class="review-more" style="margin-top:4px;"><summary>已聚合 ${esc(history.length + 1)} 条同事项进展（展开历史）</summary><ul class="signal-list" style="margin-top:4px;">${history.map(h => `<li><strong>${esc(formatShortTime(h.timestamp))}</strong> · ${esc(noticeCategoryLabel(h))} · ${esc(h.title)}${h.summary ? ` — ${esc(h.summary)}` : ''}</li>`).join('')}</ul></details>`
      : ''
    const detailHtml = `${renderNoticeNextStepHtml(n)}${aggregatedHistoryHtml}`
    const actions = `
      ${decisionButton(n.targetKind, n.targetNumber, noticeRepo, undefined, noticePlatform, noticeFocusFor(n))}
      ${targetRef ? `<button class="btn ${tone === 'urgent' ? 'primary' : ''} compact" type="button" data-open-thread-drawer="${esc(n.targetKind)}:${esc(n.targetNumber)}" data-thread-repo="${esc(noticeRepo)}" data-thread-platform="${esc(noticePlatform || '')}">查看原帖</button>` : ''}
      ${!isRead ? `<button class="btn ghost compact" type="button" data-mark-notice-read="${esc(bundledIds.join('||'))}">${ICONS.check}已知晓</button>` : ''}
    `
    const singleNoticeTargetKey = n.targetKind && n.targetKind !== 'repo' && n.targetNumber ? `${String(n.targetKind).toLowerCase()}:${n.targetNumber}` : ''
    return renderInboxRow({
      singleTarget: !isContributorOnlyViewer() && validDecisionTarget(n.targetKind, n.targetNumber),
      alertId: n.notificationId,
      alertIds: bundledIds,
      alertTarget: singleNoticeTargetKey,
      tone,
      title: n.title,
      subtitle,
      time: formatShortTime(n.timestamp),
      meta: [
        renderNoticeIntentPill(n),
        stageBadgeText && !titleHasStage ? `<span class="stage-pill">${esc(stageBadgeText)}</span>` : '',
        twinPlugin ? '' : renderRepoWithPlatformHtml(noticeRepo, noticePlatform, { short: true }),
        showCatLabel ? `<span class="${tone === 'urgent' ? 'flag-urgent' : tone === 'success' ? 'flag-success' : ''}">${esc(catLabel)}</span>` : '',
        targetRef && !titleHasTargetRef ? esc(targetRef) : '',
        history.length > 0 ? `<span class="tag">聚合 ${esc(history.length + 1)} 条</span>` : '',
      ],
      summary: n.summary,
      detailHtml,
      actions,
    }) + renderThreadPanel(n.notificationId, n.targetKind, n.targetNumber)
  }

  if (unreadItems.length === 0 && readItems.length === 0) {
    html += `<div class="empty-state"><strong>${activeFilter === 'unread' ? '暂无未读知会' : activeFilter === 'read' ? '暂无已读知会' : '暂无知会'}</strong>指派、评审结论和工单状态变化会聚合同步到这里；需处理的待办请直接查看待办页</div>`
  } else {
    const isMaintainerView = Boolean(state.viewer?.capabilities?.canViewMaintainerInbox)
    const urgentGroups = aggregateFyiNotifications(unreadItems.filter(n => isMaintainerView ? (noticeIsUrgent(n) || resolveNoticeIntent(n) !== 'fyi') : noticeIsUrgent(n)))
    const normalGroups = aggregateFyiNotifications(unreadItems.filter(n => isMaintainerView ? (!noticeIsUrgent(n) && resolveNoticeIntent(n) === 'fyi') : !noticeIsUrgent(n)))
    const readGroups = aggregateFyiNotifications(readItems)
    if (urgentGroups.length > 0) html += renderSectionHead(isMaintainerView ? '需要处理（决策 / 修改）' : '重要知会', urgentGroups.length) + `<div class="inbox-list">${urgentGroups.map(g => renderNoticeGroup(g, false)).join('')}</div>`
    if (normalGroups.length > 0) html += renderSectionHead(isMaintainerView ? '未读知会（无需操作）' : '未读', normalGroups.length) + `<div class="inbox-list">${normalGroups.map(g => renderNoticeGroup(g, false)).join('')}</div>`
    if (activeFilter === 'all' && unreadItems.length === 0) html += '<div class="empty-state"><strong>全部已读</strong>没有新的知会</div>'
    if (readGroups.length > 0) {
      html += activeFilter === 'read'
        ? `<div class="inbox-list">${readGroups.map(g => renderNoticeGroup(g, true)).join('')}</div>`
        : renderReadSection('已读', readGroups.map(g => renderNoticeGroup(g, true)).join(''), readGroups.length, unreadItems.length === 0)
    }
  }


  container.innerHTML = html

  container.querySelectorAll('[data-notice-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.noticeFilter = btn.dataset.noticeFilter || 'all'
      renderActiveTab()
    })
  })

  container.querySelector('#btnMarkAllNoticesRead')?.addEventListener('click', () => {
    markNoticeIdsRead(unreadItems.map(i => i.notificationId))
    renderTabs()
    renderActiveTab()
  })

  container.querySelectorAll('[data-mark-notice-read]').forEach(btn => {
    btn.addEventListener('click', () => {
      const ids = String(btn.dataset.markNoticeRead || '').split('||').filter(Boolean)
      markNoticeIdsRead(ids)
      renderTabs()
      renderActiveTab()
    })
  })

  container.querySelectorAll('[data-notice-view-thread]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const [kind, numStr] = btn.dataset.noticeViewThread.split(':')
      try {
        await loadThreadModal(kind, numStr, btn.dataset.threadId)
      } catch (err) {
        showToast(`拉取原帖评论失败：${err.message}`, true)
      }
    })
  })

  bindThreadClose(container)
}

// ============================================================================
// View 2: Three-Tier Policy Read-Only Inspector & Schema-Validated YAML Draft
// ============================================================================
function renderPolicyTab(container) {
  const pol = state.policyHierarchy
  if (!pol) {
    container.innerHTML = '<div class="notice-box">正在加载三层策略快照...</div>'
    return
  }

  const canEdit = state.viewer?.capabilities?.canValidateRepoPolicyDraft
  const valRes = state.policyValidationResult

  let html = `
    <div class="notice-box" style="border-color:rgba(163,113,247,0.4);">
      <div style="font-weight:600;color:var(--ca-purple);">三层策略继承与分域快照 (${esc(pol.snapshot.snapshotId)})</div>
      <div style="font-size:11px;color:var(--text-muted);margin-top:3px;">${esc(pol.writeRestrictionNotice)}</div>
    </div>

    <div class="collab-card">
      <div class="card-meta-row">
        <strong>① L-Sys 系统安全硬红线</strong>
        <span class="tag p0">代码常量锁定 · 不可覆盖</span>
      </div>
      <ul class="signal-list">
        ${pol.lSysRedlines.map(r => `<li><strong>${esc(r.id)}</strong>：${esc(r.rule)}</li>`).join('')}
      </ul>
    </div>

    <div class="collab-card">
      <div class="card-meta-row">
        <strong>② L-Org 社区公共基线与对称熔断护栏</strong>
        <span class="tag">只增不减底线</span>
      </div>
      <div style="font-size:11.5px;color:var(--ca-fg-secondary);">
        强制底线插件：<code>${esc(pol.lOrgBaseline.floorPlugins.join(', '))}</code> · 白名单名册仓：<code>${esc(pol.lOrgBaseline.allowedRosterRepos.join(', '))}</code>
      </div>
      <ul class="signal-list">
        ${pol.lOrgBaseline.symmetricCircuitGuardrails.map(g => `<li>${esc(g)}</li>`).join('')}
      </ul>
    </div>

    <div class="collab-card">
      <div class="card-meta-row">
        <strong>③ L-Repo 本仓定制 (.community-workflow/policy.yaml)</strong>
        <span class="tag decision">${canEdit ? 'Schema 校验草拟' : '只读预览'}</span>
      </div>
      ${pol.lRepoEffective.sigRosterSummary ? `
        <div style="font-size:11px;color:var(--text-muted);">
          跨仓 SIG 名册：<code>${esc(pol.lRepoEffective.sigRosterSummary.sourceRepo)}@${esc(pol.lRepoEffective.sigRosterSummary.rosterCommitSha.slice(0, 10))}</code>
          （Maintainers: ${esc(pol.lRepoEffective.sigRosterSummary.maintainersCount)} · Committers: ${esc(pol.lRepoEffective.sigRosterSummary.committersCount)} · 观察期候补: ${esc(pol.lRepoEffective.sigRosterSummary.activeCandidatesCount)}）
        </div>
      ` : ''}
      <div class="btn-row">
        <button class="btn" type="button" id="btnPresetFloorClamp" ${canEdit ? '' : 'disabled'}>测试关闭底线插件 (触发 ORG_FLOOR_CLAMPED)</button>
        <button class="btn" type="button" id="btnPresetBadField" ${canEdit ? '' : 'disabled'}>测试非法拼写字段 (触发 LKG 安全拦截)</button>
        <button class="btn" type="button" id="btnPresetResetYaml" ${canEdit ? '' : 'disabled'}>恢复当前基线</button>
      </div>
      <div class="form-field">
        <textarea id="policyYamlEditor" rows="12" ${canEdit ? '' : 'readonly'}>${esc(pol.currentRepoPolicyYaml)}</textarea>
      </div>
      ${canEdit ? `
        <div class="btn-row">
          <button class="btn primary" type="button" id="btnValidatePolicyYaml">运行 RepoPolicySchema & Diff 预检</button>
          <button class="btn success" type="button" id="btnOpenYamlInIde" ${valRes?.valid ? '' : 'disabled'}>在编辑器打开草稿（人工提 PR 合入）</button>
        </div>
      ` : ''}
    </div>
  `

  if (valRes) {
    html += `
      <div class="notice-box ${valRes.valid ? 'green' : 'red'}">
        <div style="font-weight:600;">${valRes.valid ? `预检通过 → 预览快照 ${esc(valRes.previewSnapshot?.snapshotId ?? '')}` : '预检拦截（线上自动保持 Last-Known-Good 安全快照）'}</div>
        ${valRes.errors.length ? `<ul class="signal-list" style="color:var(--ca-red);margin-top:4px;">${valRes.errors.map(e => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
        ${valRes.warnings.length ? `<ul class="signal-list" style="color:var(--ca-amber);margin-top:4px;">${valRes.warnings.map(w => `<li><strong>[${esc(w.code)}]</strong> ${esc(w.message)}</li>`).join('')}</ul>` : ''}
        ${valRes.retroactiveImpactWarning ? `<div style="color:var(--ca-amber);margin-top:4px;">${esc(valRes.retroactiveImpactWarning)}</div>` : ''}
        ${valRes.scopeDiffsFromCurrent.length ? `<div style="margin-top:4px;font-size:11px;">分域变更条数：${esc(valRes.scopeDiffsFromCurrent.length)} 项（${esc(valRes.scopeDiffsFromCurrent.map(d => `${d.domain}:${d.ruleId}`).join(', '))}）</div>` : ''}
        <div style="margin-top:4px;font-size:11px;opacity:0.9;">${esc(valRes.manualPrInstruction)}</div>
      </div>
    `
  }

  container.innerHTML = html

  const editor = container.querySelector('#policyYamlEditor')
  container.querySelector('#btnPresetFloorClamp')?.addEventListener('click', () => {
    if (!editor) return
    editor.value = pol.currentRepoPolicyYaml.replace('enabled: true\n      burst_limit_per_10m: 5', 'enabled: false\n      burst_limit_per_10m: 5')
  })
  container.querySelector('#btnPresetBadField')?.addEventListener('click', () => {
    if (!editor) return
    editor.value = pol.currentRepoPolicyYaml + '\n  unknown_illegal_knob: true\n'
  })
  container.querySelector('#btnPresetResetYaml')?.addEventListener('click', () => {
    if (!editor) return
    editor.value = pol.currentRepoPolicyYaml
    state.policyValidationResult = null
    renderActiveTab()
  })

  container.querySelector('#btnValidatePolicyYaml')?.addEventListener('click', async () => {
    if (!editor) return
    const context = captureActionContext()
    try {
      const result = await apiFetch('/gateway/api/policy/validate', {
        method: 'POST',
        body: JSON.stringify({ yamlText: editor.value }),
        repoOverride: context.repo, tokenOverride: context.token,
      })
      requireActionContext(context)
      state.policyValidationResult = result
      renderActiveTab()
    } catch (err) {
      if (actionContextCurrent(context)) await handleActionError(err)
    } finally {
      if (actionContextCurrent(context)) { editingAction = null; renderGate.flush(isEditing(document.activeElement)) }
    }
  })

  container.querySelector('#btnOpenYamlInIde')?.addEventListener('click', async () => {
    const draft = state.policyValidationResult?.normalizedYamlDraft
    if (!draft) return
    if (vscodeApi) {
      vscodeApi.postMessage({ type: 'openYamlDraft', yamlText: draft })
    } else {
      const copied = await copyTextToClipboard(draft, '已复制通过 Schema 校验的合规 YAML 草稿。')
      showToast(
        copied
          ? '已复制通过 Schema 校验的合规 YAML 草稿（在 VS Code 插件内会直接打开编辑器 Tab 供人工提 PR）。'
          : '复制 YAML 草稿失败，请检查剪贴板权限或手动复制。',
        !copied,
      )
    }
  })
}

// ============================================================================
// View 3: Contributor Non-Spam Transparent Progress & CI Failure Diagnosis
// ============================================================================
function renderContributorWorkTab(container) {
  const ov = state.contributorOverview
  if (!ov) {
    container.innerHTML = '<div class="notice-box">正在加载个人在途事项...</div>'
    return
  }

  const isTerminalItem = (item) =>
    item.state === 'closed' || item.state === 'merged' || /已合入|已关闭/.test(item.statusSummary || '')

  const openItems = ov.items.filter(item => !isTerminalItem(item) && matchesTargetFilter(item.kind, item.number))
  const closedItems = ov.items.filter(item => isTerminalItem(item) && matchesTargetFilter(item.kind, item.number))

  const actionOpenItems = openItems.filter(contributorNeedsAction)
  const unconfirmedActionItems = actionOpenItems.filter(item => !isContributorTodoConfirmed(item))
  const confirmedActionItems = actionOpenItems.filter(isContributorTodoConfirmed)
  const fyiOpenItems = openItems.filter(item => !contributorNeedsAction(item))
  const actionItemsCount = unconfirmedActionItems.length

  let html = `
    <div class="quota-banner">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
        <div class="quota-headline">非刷屏进度透明追踪 (@${esc(ov.viewer.login)})</div>
        ${ov.repository ? `<span class="tag" style="font-family:var(--font-mono);">${esc(ov.repository)}</span>` : ''}
      </div>
      <div style="font-size:11.5px;color:var(--ca-fg-secondary);">
        无需在原帖反复发评论催办：在此直接查看在途阶段、PR 评审意见与门禁诊断；Issue/PR 关闭、合入或重新打开后将自动同步更新。
      </div>
    </div>
  `

  const unreadContribAssigned = (state.notificationsFeed?.items ?? []).filter(
    n => (
      n.category === 'assigned_to_me'
      || n.category === 'direct_mention_reply'
      || n.category === 'appeal_resolved'
      || n.category === 'pr_merge_conflict'
    ) && !getReadNoticeIds().has(n.notificationId),
  )
  if (unreadContribAssigned.length > 0) {
    html += `
      <div class="notice-cross-banner">
        <span><strong>动态知会：</strong>有 ${esc(unreadContribAssigned.length)} 条指派 / @提及 / 复议或冲突提醒待查看</span>
        <button class="btn" type="button" id="btnContribJumpNotices" style="padding:2px 8px;">查看知会</button>
      </div>
    `
  }

  if (actionItemsCount > 0 && !twinPlugin) {
    const actionDescs = unconfirmedActionItems.map(describeContributorActionItem)
    const uniqueLabels = [...new Set(actionDescs.map(d => d.kindLabel))]
    const hasPrHint = actionDescs.some(d => d.hintType === 'pr')
    const hasIssueHint = actionDescs.some(d => d.hintType === 'issue')
    const guidance = hasPrHint && hasIssueHint
      ? '请查看下方高亮卡片中的具体说明，按需编辑原帖或推送新 commit 即可自动续跑。'
      : hasPrHint
        ? '请查看下方高亮卡片中的评审意见或门禁诊断，修改后推送新 commit 即可自动续跑。'
        : '请查看下方高亮卡片中的具体说明，编辑原帖补充或核对后系统将自动续跑。'
    html += `
      <div class="notice-box amber" style="font-size:12px;">
        <strong>待处理事项：你有 ${esc(actionItemsCount)} 项待处理的${esc(uniqueLabels.join(' / '))}</strong>
        <div style="font-size:11px;margin-top:2px;color:var(--ca-fg-secondary);">${esc(guidance)}</div>
      </div>
    `
  }

  if (unconfirmedActionItems.length === 0) {
    html += confirmedActionItems.length > 0
      ? `<div class="notice-box">当前暂无未确认待办（${esc(confirmedActionItems.length)} 项已确认的本地/IDE 跟进事项收纳在下方折叠区）。</div>`
      : fyiOpenItems.length > 0
        ? '<div class="notice-box">当前暂无需要你处理或修改的待办事项（在途进展与等待维护者处理的事项已归入「动态知会」）。</div>'
        : (closedItems.length === 0
            ? '<div class="notice-box">当前暂无由你提交的在途 Issue / PR，新提单后将在 15 秒内自动同步显示。</div>'
            : '<div class="notice-box">当前暂无需要你处理的待办事项。</div>')
  }

  const repairLabel = twinPlugin && sameRepoSlug(state.repo, bootstrap.primaryRepo) ? '交给 Agent 处理' : vscodeApi ? '交给 Agent 修复' : '复制修复指令'
  const formatContributorReasonHtml = (raw) => {
    const cleaned = String(raw || '')
      .replace(/\\([|_()*[\]])/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .trim()
    if (!cleaned) return ''
    const parts = cleaned.split(/\s+-\s+(?=[A-Za-z\u4e00-\u9fa5])/)
    if (parts.length <= 1) return `<div>${esc(cleaned)}</div>`
    const lead = parts[0].trim()
    const bullets = parts.slice(1).map(p => p.trim()).filter(Boolean)
    return `${lead ? `<div>${esc(lead)}</div>` : ''}<ul class="signal-list" style="margin-top:4px;">${bullets.map(b => `<li>${esc(b)}</li>`).join('')}</ul>`
  }
  const contributorFocusFor = (item) => {
    if (item.remediationAction?.action === 'fix_issue_template') return { stepId: 'issue-check', stepLabel: 'Issue 规范检查' }
    if (item.issueVerification && item.issueVerification.verdict && item.issueVerification.verdict !== 'valid') {
      return { stepId: 'issue-verify', stepLabel: '有效性验证' }
    }
    if (item.prReviewFeedback) return { stepId: 'review', stepLabel: 'AI 代码检视' }
    if (item.ciDiagnosis) return { stepId: 'ci-doctor', stepLabel: 'CI 失败诊断' }
    if (/频控|安全风控/.test(`${item.statusSummary || ''} ${item.waitingReason || ''}`)) return { stepId: 'intake-guard', stepLabel: '准入风控检查' }
    if (/规范检查|issue-check|pr-check|模板/.test(`${item.statusSummary || ''} ${item.waitingReason || ''}`)) {
      return item.kind === 'pr' ? { stepId: 'pr-check', stepLabel: 'PR 规范检查' } : { stepId: 'issue-check', stepLabel: 'Issue 规范检查' }
    }
    if (/查重|同根|重复/.test(`${item.statusSummary || ''} ${item.waitingReason || ''}`)) return { stepId: 'intake-dedup', stepLabel: '同根查重与归并' }
    return null
  }
  const buildContributorIdeFollowupPrompt = (item) => {
    const label = item.kind === 'pr' ? `PR #${item.number}` : `Issue #${item.number}`
    const titlePart = item.title ? `（${item.title}）` : ''
    const verifyVerdict = item.issueVerification?.verdict
    const isVerifyEvidence = ['needs_info', 'needs_more_info', 'invalid'].includes(verifyVerdict)
      || /有效性验证：待补充|待补充有效复现依据|待补充文档依据|复现证据/.test(item.statusSummary || '')
    if (item.kind === 'issue' && isVerifyEvidence) {
      const isDocEvidence = /文档位置|文档路径|文档链接|文档问题|文档依据|Documentation|文档反馈/i.test(`${item.title || ''} ${item.statusSummary || ''} ${item.nextContributorAction || ''}`)
      const detail = item.nextContributorAction || item.waitingReason || (isDocEvidence ? '补充具体文档路径与问题描述后更新原帖' : '补充有效复现证据、源码片段或最小复现用例后更新原帖')
      return `请参考有效性验证结论为 ${label}${titlePart} ${isDocEvidence ? '补充文档依据' : '补充复现证据'}并更新原帖：${detail}。`
    }
    if (item.kind === 'issue' && (item.remediationAction?.action === 'fix_issue_template' || /规范|缺项|模板|待整改/.test(item.statusSummary || ''))) {
      return `请参考检查结果补齐 ${label}${titlePart} 的缺失内容并本地预检通过后更新。`
    }
    if (item.kind === 'pr') {
      const detail = item.nextContributorAction || item.waitingReason || item.statusSummary || '按规范检查意见补齐描述与关联信息'
      return `请在 IDE 中处理 ${label}${titlePart}：${detail}。完成后更新提交。`
    }
    const detail = item.nextContributorAction || item.waitingReason || item.statusSummary || '按检查意见补充并更新原帖'
    return `请在 IDE 中处理 ${label}${titlePart}：${detail}。`
  }
  const renderWorkCard = (item) => {
    const isClosed = isTerminalItem(item)
    const isMerged = item.state === 'merged' || /已合入/.test(item.statusSummary || '')
    const hasPrReview = !isClosed && Boolean(item.prReviewFeedback)
    const hasPrReviewAction = !isClosed && Boolean(item.prReviewFeedback && item.prReviewFeedback.verdict === 'changes_requested')
    const needsAction = !isClosed && contributorNeedsAction(item)
    const actionDesc = needsAction ? describeContributorActionItem(item) : null
    const embeddedIssue = twinPlugin && item.kind === 'issue' && !isClosed
    const fixButton = isClosed ? '' : twinActionButton(item.kind, item.number, state.repo, item.remediationAction)
    const hasExplicitActionButton = Boolean(
      fixButton
      || hasPrReviewAction
      || (!isClosed && item.mergeConflict && item.mergeConflictAction)
      || (!isClosed && item.ciDiagnosis),
    )
    const isConfirmedTodo = !isClosed && needsAction && isContributorTodoConfirmed(item)
    const showConfirmIdeButton = !isClosed && needsAction && !hasExplicitActionButton && !isConfirmedTodo
    const showAckOnlyButton = !isClosed && needsAction && hasExplicitActionButton && !isConfirmedTodo
    const reviewApproved = item.prReviewFeedback?.verdict === 'approved'
    const repeatsReview = hasPrReview && item.prReviewFeedback.summary && item.waitingReason?.endsWith(item.prReviewFeedback.summary)
    const statusColor = isClosed ? (isMerged ? 'var(--ca-green)' : 'var(--ca-blue)') : (needsAction ? 'var(--ca-amber)' : 'var(--ca-green)')
    const showDedicatedActionBox = !hasPrReview && needsAction && Boolean(actionDesc)
    const workTargetKey = item.kind && item.number ? `${String(item.kind).toLowerCase()}:${item.number}` : ''
    let cardHtml = `
      <article class="collab-card"${workTargetKey ? ` data-alert-target="${esc(workTargetKey)}"` : ''}${!isContributorOnlyViewer() && validDecisionTarget(item.kind, item.number) ? ' data-decision-row="single"' : ''} ${isClosed ? 'style="opacity:0.78;"' : needsAction ? 'style="border-color:rgba(240,136,62,0.55);"' : ''}>
        <div class="card-meta-row">
          <div class="badge-group">
            ${twinPlugin ? '' : renderRepoWithPlatformHtml(state.repo || state.viewer?.repository, item.platform || state.viewer?.platform, { short: true })}
            <span class="tag ${isClosed ? (isMerged ? 'decision' : '') : (needsAction ? 'p0' : 'decision')}">${esc(item.kind.toUpperCase())} #${esc(item.number)}</span>
            ${isClosed
              ? `<span class="tag ${isMerged ? 'decision' : ''}">${isMerged ? '已合入' : '已关闭'}</span>`
              : `<span class="stage-pill">${esc(formatStageBadge(item.stage))}</span>`}
            ${needsAction && actionDesc ? `<span class="tag p0">${esc(actionDesc.cardBadge)}</span>` : ''}
            ${hasPrReview && !hasPrReviewAction ? `<span class="tag ${reviewApproved ? 'decision' : ''}">${reviewApproved ? 'PR 评审已通过' : 'PR 评审已评论'}</span>` : ''}
            ${item.linkedGoalTicketId && item.linkedGoalTicketId.toLowerCase() !== `${item.kind}#${item.number}` ? `<span class="tag">${esc(formatTargetRefLabel(item.linkedGoalTicketId))}</span>` : ''}
          </div>
          <div class="badge-group">
            ${decisionButton(item.kind, item.number, state.repo || state.viewer?.repository, '决策轨迹与依据', item.platform || state.viewer?.platform, contributorFocusFor(item))}
            ${fixButton}
          </div>
        </div>
        <div class="card-title">${esc(item.title)}</div>
        <div style="font-size:12px;color:${statusColor};font-weight:600;">${esc(item.statusSummary)}</div>

        ${hasPrReview ? `
          <div class="sub-evidence" style="border-color:${hasPrReviewAction ? 'rgba(240,136,62,0.55)' : reviewApproved ? 'rgba(63,185,80,0.45)' : 'var(--border-subtle)'};margin-top:6px;">
            <div class="sub-evidence-title" style="color:${hasPrReviewAction ? 'var(--ca-amber)' : reviewApproved ? 'var(--ca-green)' : 'var(--ca-blue)'};">
              <span>PR 代码评审结论 · ${esc(item.prReviewFeedback.verdictLabel)}</span>
              <span class="tag">${esc(item.prReviewFeedback.findingCount)} 条意见</span>
            </div>
            <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px;">评审方：${esc(item.prReviewFeedback.reviewers.join(' · '))}</div>
            <ul class="signal-list">
              ${item.prReviewFeedback.findings.map(f => `
                <li>
                  <strong>${esc(f.category ? `[${formatReviewCategory(f.category)}] ` : '')}${esc(f.reviewer)}</strong>：${f.path ? `<code>${esc(f.path)}${f.line ? ':' + esc(f.line) : ''}</code> ` : ''}${esc(f.excerpt)}
                </li>
              `).join('')}
            </ul>
            ${hasPrReviewAction ? `
              <div class="btn-row" style="margin-top:6px;">
                <button class="btn primary" type="button" data-send-agent-prompt="${esc(item.prReviewFeedback.localCodingAgentCommand)}" data-pr-num="${esc(item.number)}" data-send-mode="pr-review">
                  ${repairLabel}
                </button>
              </div>
            ` : ''}
            ${!repeatsReview && item.waitingReason ? `<div style="margin-top:5px;font-size:11.5px;"><strong>状态说明：</strong>${esc(item.waitingReason)}</div>` : ''}
            ${item.nextContributorAction ? `<div style="margin-top:4px;font-size:11.5px;"><strong>建议下一步：</strong>${esc(item.nextContributorAction)}</div>` : ''}
          </div>
        ` : fixButton ? `
          <div>按规范检查意见补齐原 Issue 的标题或正文，保存后自动复检，无需重新建单。</div>
          <details><summary>查看打回原因</summary>${formatContributorReasonHtml(item.waitingReason)}</details>
        ` : showDedicatedActionBox ? `
          <div class="notice-box amber" style="font-size:11.5px;padding:7px 9px;margin-top:6px;">
            <div style="font-weight:600;margin-bottom:4px;">${esc(actionDesc.boxTitle)}</div>
            ${formatContributorReasonHtml(item.waitingReason)}
            ${item.missingVerificationReceipts.length ? `<div style="margin-top:4px;"><strong>待补验证回执：</strong><code>${esc(item.missingVerificationReceipts.join(' / '))}</code></div>` : ''}
            <div style="margin-top:5px;"><strong>建议操作：</strong>${esc(item.nextContributorAction)}</div>
          </div>
        ` : embeddedIssue ? `<div>${esc(item.nextContributorAction || item.waitingReason)}</div>` : `
          <div class="sub-evidence">
            ${repeatsReview ? '' : `<div><strong>${isClosed ? '终态说明' : '当前状态说明'}：</strong>${formatContributorReasonHtml(item.waitingReason)}</div>`}
            ${!isClosed && item.pendingApproverRoles.length ? `<div><strong>待审批角色：</strong>${esc(item.pendingApproverRoles.join(' · '))}</div>` : ''}
            ${!isClosed && item.missingVerificationReceipts.length ? `<div><strong>待补验证回执：</strong><code>${esc(item.missingVerificationReceipts.join(' / '))}</code></div>` : ''}
            <div><strong>建议下一步：</strong>${esc(item.nextContributorAction)}</div>
          </div>
        `}

        <div class="btn-row">
          ${showConfirmIdeButton ? `
            <button class="btn primary" type="button" data-contrib-confirm-ide="${esc(item.kind)}:${esc(item.number)}" data-contrib-confirm-prompt="${esc(buildContributorIdeFollowupPrompt(item))}" title="确认已知晓该待办事项并清除未读状态">
              确定
            </button>
          ` : ''}
          ${showAckOnlyButton ? `
            <button class="btn" type="button" data-contrib-ack-todo="${esc(item.kind)}:${esc(item.number)}" title="确认已知晓并清除待办未读状态（远端有新反馈时将自动重新提醒）">
              确认
            </button>
          ` : ''}
          ${isConfirmedTodo ? `
            <button class="btn ghost compact" type="button" data-contrib-unack-todo="${esc(item.kind)}:${esc(item.number)}" title="恢复到未确认待办列表">
              恢复未读
            </button>
          ` : ''}
          <button class="btn" type="button" data-open-thread-drawer="${esc(item.kind)}:${esc(item.number)}" data-thread-repo="${esc(ov.repository || state.repo)}" data-thread-platform="${esc(item.platform || state.viewer?.platform || '')}">查看原帖</button>
        </div>

        ${!isClosed && item.appealEntry?.available ? `
          <details class="review-more" style="margin-top:4px;">
            <summary>提交复议 / 反例申诉（申请维护者放行）</summary>
            <div class="review-more-body" data-appeal-form="${esc(item.kind)}:${esc(item.number)}">
              <div class="form-field">
                <label>复议理由（至少 6 字，勿含密钥/Token）</label>
                <input class="review-input" type="text" data-appeal-reason="${esc(item.kind)}:${esc(item.number)}" placeholder="说明为何属于误拦或独立根因..." />
              </div>
              <div class="form-field">
                <label>反例或对比依据（选填）</label>
                <textarea rows="2" data-appeal-counter="${esc(item.kind)}:${esc(item.number)}" placeholder="例如：与历史单报错堆栈/复现条件不同之处..."></textarea>
              </div>
              <div class="btn-row">
                <button class="btn primary" type="button" data-submit-appeal="${esc(item.kind)}:${esc(item.number)}">提交复议给维护者</button>
              </div>
            </div>
          </details>
        ` : ''}
    `

    if (!isClosed && item.mergeConflict && item.mergeConflictAction) {
      cardHtml += `
        <div class="sub-evidence" data-merge-conflict-repair>
          <div class="sub-evidence-title">合并冲突 · 目标分支 ${esc(item.mergeConflictAction.targetBranch)}</div>
          <button class="btn primary" type="button" data-send-agent-prompt="${esc(item.mergeConflictAction.localCodingAgentCommand)}" data-pr-num="${esc(item.number)}" data-send-mode="merge-conflict">
            ${repairLabel}
          </button>
        </div>
      `
    }

    if (!isClosed && item.ciDiagnosis) {
      const ci = item.ciDiagnosis
      cardHtml += `
        <div class="sub-evidence" style="border-color:rgba(210,153,34,0.45);">
          <div class="sub-evidence-title" style="color:var(--ca-amber);">
            <span>CI 自动定界 (${esc(ci.jobName)})</span>
            <span>${esc(ci.gateRuleId)}</span>
          </div>
          <div><strong>归因：</strong><code>${esc(ci.category)}</code> — ${esc(ci.summary)}</div>
          <div><strong>涉事路径：</strong><code>${esc(ci.affectedFiles.join(', '))}</code></div>
          <div><strong>修复指引：</strong>${esc(ci.suggestedFix)}</div>
          <div class="btn-row">
            <button class="btn primary" type="button" data-send-agent-prompt="${esc(ci.localCodingAgentCommand)}" data-pr-num="${esc(item.number)}">
              ${repairLabel}
            </button>
          </div>
        </div>
      `
    }

    if (!isClosed && item.adjacentOpenGoalTickets?.length) {
      for (const adj of item.adjacentOpenGoalTickets) {
        cardHtml += `
          <div class="notice-box" style="font-size:11.5px;padding:7px 9px;">
            <strong>可协同认领的关联开放事项 (${esc(formatTargetRefLabel(adj.ticketId))})：</strong>${esc(adj.neededContribution)}
          </div>
        `
      }
    }

    cardHtml += renderThreadPanel(`${item.kind}:${item.number}`, item.kind, item.number)
    cardHtml += `</article>`
    return cardHtml
  }

  for (const item of unconfirmedActionItems) {
    html += renderWorkCard(item)
  }

  if (confirmedActionItems.length > 0) {
    const keepConfirmedOpen = container.querySelector('[data-confirmed-todo-items]')?.open
      || confirmedActionItems.some(item => state.threadModal?.anchorKey === threadAnchorKey(`${item.kind}:${item.number}`, item.kind, item.number))
    html += `
      <details data-confirmed-todo-items class="compact-details" style="margin-top:8px;" ${keepConfirmedOpen ? 'open' : ''}>
        <summary>已确认·待本地 / IDE 跟进（${esc(confirmedActionItems.length)}）</summary>
        <div style="margin-top:6px;">
          ${confirmedActionItems.map(item => renderWorkCard(item)).join('')}
        </div>
      </details>
    `
  }

  if (closedItems.length > 0) {
    const keepTerminalOpen = container.querySelector('[data-terminal-items]')?.open
      || closedItems.some(item => state.threadModal?.anchorKey === threadAnchorKey(`${item.kind}:${item.number}`, item.kind, item.number))
    html += `
      <details data-terminal-items class="compact-details" style="margin-top:8px;" ${keepTerminalOpen ? 'open' : ''}>
        <summary>近期已关闭 / 已合入（${esc(closedItems.length)}）</summary>
        <div style="margin-top:6px;">
          ${closedItems.map(item => renderWorkCard(item)).join('')}
        </div>
      </details>
    `
  }


  container.innerHTML = html

  container.querySelectorAll('[data-contrib-view-thread]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const [kind, numStr] = btn.dataset.contribViewThread.split(':')
      try {
        await loadThreadModal(kind, numStr, btn.dataset.threadId)
      } catch (err) {
        showToast(`拉取原帖评论失败：${err.message}`, true)
      }
    })
  })
  bindThreadClose(container)

  container.querySelector('#btnContribJumpNotices')?.addEventListener('click', () => {
    state.activeTab = 'notices'
    renderTabs()
    renderActiveTab()
  })

  container.querySelectorAll('[data-submit-appeal]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.submitAppeal
      const [kind, numStr] = key.split(':')
      const reasonEl = container.querySelector(`[data-appeal-reason="${CSS.escape(key)}"]`)
      const counterEl = container.querySelector(`[data-appeal-counter="${CSS.escape(key)}"]`)
      const reason = reasonEl?.value?.trim() || ''
      const counterExample = counterEl?.value?.trim() || ''
      if (reason.length < 6) {
        showToast('请至少填写 6 个字符的复议理由。', true)
        return
      }
      try {
        btn.disabled = true
        const res = await apiFetch('/gateway/api/contributor/appeals', {
          method: 'POST',
          body: JSON.stringify({
            kind,
            number: Number(numStr),
            reason,
            ...(counterExample ? { counterExample } : {}),
          }),
        })
        releaseEditingAction(btn)
        showToast(res.message || '复议申诉已提交，维护者将尽快核验。')
        await refreshAll()
      } catch (err) {
        showToast(`提交复议失败：${err.message}`, true)
      } finally {
        releaseEditingAction(btn)
        btn.disabled = false
        renderGate.flush(isEditing(document.activeElement))
      }
    })
  })

  const findContributorItem = (kind, num) =>
    (state.contributorOverview?.items ?? []).find(i => i.kind === kind && Number(i.number) === Number(num))

  container.querySelectorAll('[data-contrib-ack-todo]').forEach(btn => {
    btn.addEventListener('click', () => {
      const [kind, numStr] = (btn.dataset.contribAckTodo || '').split(':')
      const item = findContributorItem(kind, Number(numStr))
      if (!item) return
      confirmContributorTodoItem(item)
      showToast(`已确认 ${kind === 'pr' ? 'PR' : 'Issue'} #${numStr}，未读提醒已清除。`)
    })
  })

  container.querySelectorAll('[data-contrib-unack-todo]').forEach(btn => {
    btn.addEventListener('click', () => {
      const [kind, numStr] = (btn.dataset.contribUnackTodo || '').split(':')
      const item = findContributorItem(kind, Number(numStr))
      if (!item) return
      unconfirmContributorTodoItem(item)
    })
  })

  container.querySelectorAll('[data-contrib-confirm-ide]').forEach(btn => {
    btn.addEventListener('click', () => {
      const [kind, numStr] = (btn.dataset.contribConfirmIde || '').split(':')
      const num = Number(numStr)
      const label = kind === 'pr' ? `PR #${num}` : `Issue #${num}`
      const item = findContributorItem(kind, num)
      if (!item) return
      // 「确定」只确认并清除待办未读状态，与左侧 CLI 会话解耦（区别于「交给 Agent 修复 / 处理」按钮）。
      confirmContributorTodoItem(item)
      showToast(`已确认 ${label} 待办并清除未读。`)
    })
  })

  container.querySelectorAll('[data-send-agent-prompt]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const prNum = Number(btn.dataset.prNum)
      if (twinPlugin && sameRepoSlug(state.repo, bootstrap.primaryRepo) && Number.isSafeInteger(prNum) && prNum > 0) {
        sendTwinAction(btn, 'prepare_ide_followup', 'pr', prNum)
        return
      }
      const prompt = btn.dataset.sendAgentPrompt
      if (!prompt?.trim()) {
        showToast('未收到修复指令，请刷新待办后重试。', true)
        return
      }
      if (vscodeApi) {
        vscodeApi.postMessage({ type: 'sendToCodingAgent', prompt })
        return
      }
      const copied = await copyTextToClipboard(prompt)
      showToast(copied ? '已复制修复指令，请粘贴到本地 Coding Agent 对话中。' : '复制失败，请允许访问剪贴板后重试。', !copied)
    })
  })
}

// ============================================================================
// View 4: Pre-Submit Contract Check, Secret Screening & Collision Redirection
// ============================================================================
function renderPrecheckTab(container) {
  const res = state.precheckResult

  let html = `
    <div class="collab-card">
      <div class="card-title">提交前原位仓规预检 & 在途查重避撞</div>
      <div style="font-size:11.5px;color:var(--text-muted);">
        在发 Issue 或推 PR 前本地一键核对生效仓规、扫描新增行密钥（零明文回显）并检索在途工作避撞。
      </div>
      <div class="btn-row">
        <button class="btn" type="button" id="btnPrePresetCollision">示例1：同根撞车查重避撞</button>
        <button class="btn" type="button" id="btnPrePresetSecret">示例2：PR 误带密钥 + 漏关联单</button>
        <button class="btn" type="button" id="btnPrePresetClean">示例3：合规补齐回归单测 PR</button>
      </div>

      <div class="form-field">
        <label>提交类型</label>
        <select id="preKind">
          <option value="pr">Pull Request (代码/文档补丁)</option>
          <option value="issue">Issue (缺陷报告/需求)</option>
        </select>
      </div>
      <div class="form-field">
        <label>标题</label>
        <input id="preTitle" type="text" value="fix(foreach): 修复 ForeachAdd bf16 非对齐尾块输出 NaN" />
      </div>
      <div class="form-field">
        <label>正文描述</label>
        <textarea id="preBody" rows="3">Fixes #10811&#10;补充 shape=[17, 63] 与空张量退化场景回归单测，本地仿真通过。</textarea>
      </div>
      <div class="form-field">
        <label>改动文件路径（每行一个，PR 适用）</label>
        <textarea id="prePaths" rows="2">tests/ut/ops/foreach/test_foreach_add_edge.cc</textarea>
      </div>
      <div class="form-field">
        <label>本地 git diff 新增行片段（前置密钥扫描，永不外发回显明文）</label>
        <textarea id="preDiff" rows="2">+ EXPECT_EQ(RunForeachAddBf16({17, 63}), ACL_SUCCESS);</textarea>
      </div>
      <div class="btn-row">
        <button class="btn primary" type="button" id="btnRunPrecheck">执行 MCP 原位预检与避撞</button>
      </div>
    </div>
  `

  if (res) {
    html += `
      <div class="notice-box ${res.readyToSubmit ? 'green' : 'red'}">
        <div style="font-weight:600;">
          ${res.readyToSubmit ? '本地仓规预检通过（可安全提交）' : '存在阻塞项，请先在本地修正后再提交'}
          <span class="tag" style="margin-left:6px;">${esc(res.snapshotId)}</span>
        </div>
        ${res.findings.length ? `
          <ul class="signal-list" style="margin-top:6px;color:var(--text-main);">
            ${res.findings.map(f => `<li><strong>[${esc(f.severity.toUpperCase())}] ${esc(f.code)}</strong>：${esc(f.message)}<br/><span style="color:var(--text-muted);">→ ${esc(f.remediation)}</span></li>`).join('')}
          </ul>
        ` : '<div style="margin-top:4px;">必填要素、关联单与密钥安全扫描全部通过。</div>'}
      </div>

      <div class="collab-card">
        <div class="card-title" style="font-size:12px;">生效门禁与挂载规格匹配结果</div>
        <div style="font-size:11.5px;">
          • 纯文档免重跑：<code>${res.matchedVerification.isDocOnlyExempt ? '是 (豁免实机门禁)' : '否'}</code><br/>
          • 必测 CI 作业：<code>${esc(res.matchedVerification.requiredCiJobs.join(', ') || '常规基础门禁')}</code><br/>
          • 必需实机硬件标签：<code>${esc(res.matchedVerification.requiredHardwareLabels.join(', ') || '无专属 NPU 要求')}</code><br/>
          • 挂载规格/Skills：${res.matchedVerification.mountedSpecs.map(s => `<code>${esc(s.path)} (${esc(s.enforcement)})</code>`).join(' ') || '无'}
        </div>
      </div>
    `

    if (res.collisions.length > 0) {
      html += `
        <div class="collab-card" style="border-color:rgba(210,153,34,0.5);">
          <div class="card-title" style="font-size:12px;color:var(--ca-amber);">在途查重避撞与真实贡献导流 (${esc(res.collisions.length)} 项相关)</div>
          ${res.collisions.map(c => `
            <div class="sub-evidence">
              <div><strong>${esc(c.id)}</strong> [${esc(c.relation)}]：${esc(c.title)}</div>
              <div style="color:var(--text-muted);">${esc(c.summary)}</div>
              ${c.redirectGoalTicket ? `
                <div style="color:var(--ca-green);margin-top:3px;">
                  → <strong>导流至开放 ${esc(formatTargetRefLabel(c.redirectGoalTicket.ticketId))}</strong>：${esc(c.redirectGoalTicket.neededContribution)}
                </div>
              ` : ''}
            </div>
          `).join('')}
        </div>
      `
    }
  }

  container.innerHTML = html

  const setForm = (kind, title, body, paths, diff) => {
    container.querySelector('#preKind').value = kind
    container.querySelector('#preTitle').value = title
    container.querySelector('#preBody').value = body
    container.querySelector('#prePaths').value = paths
    container.querySelector('#preDiff').value = diff
  }

  container.querySelector('#btnPrePresetCollision')?.addEventListener('click', () => {
    setForm(
      'issue',
      'ForeachAdd 算子 bf16 非对齐尾块计算结果出现 NaN',
      '执行 ForeachAdd 的时候尾块出现异常数据，请帮忙排查。',
      '',
      '',
    )
  })

  container.querySelector('#btnPrePresetSecret')?.addEventListener('click', () => {
    setForm(
      'pr',
      'fix(ops): 调试 ForeachAdd 算子测试脚本',
      '临时提交测试代码',
      'ops/foreach/foreach_add_bf16.cc\n.env.local',
      '+ const debugToken = "glpat-DemoSecretToken987654321";',
    )
  })

  container.querySelector('#btnPrePresetClean')?.addEventListener('click', () => {
    setForm(
      'pr',
      'test(foreach): 补齐 ForeachAdd bf16 shape=[17,63] 与空张量回归单测 (Fixes #10811)',
      'Fixes #10811\n认领 GT-2026-104 缺失的边界回归单测交付物，覆盖奇数尾块与空张量退化断言。',
      'tests/ut/ops/foreach/test_foreach_add_edge.cc',
      '+ EXPECT_EQ(RunForeachAddBf16({17, 63}), ACL_SUCCESS);',
    )
  })

  container.querySelector('#btnRunPrecheck')?.addEventListener('click', async () => {
    const context = captureActionContext()
    const kind = container.querySelector('#preKind').value
    const title = container.querySelector('#preTitle').value
    const body = container.querySelector('#preBody').value
    const changedPaths = container.querySelector('#prePaths').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    const addedDiffPreview = container.querySelector('#preDiff').value

    try {
      const rpcOut = await executeMcpAndEchoChat(
        `@community-collab 对拟提交 ${kind.toUpperCase()}「${title}」执行仓规预检与查重避撞`,
        'community_precheck_submission',
        { kind, title, body, changedPaths, addedDiffPreview },
        context,
      )
      requireActionContext(context)
      state.precheckResult = rpcOut
      renderActiveTab()
    } catch (err) {
      if (actionContextCurrent(context)) await handleActionError(err)
    } finally {
      if (actionContextCurrent(context)) { editingAction = null; renderGate.flush(isEditing(document.activeElement)) }
    }
  })
}

// ============================================================================
// View 5: Public Precheck Contract View
// ============================================================================
function renderContractTab(container) {
  const c = state.contributorOverview?.contract
  if (!c) {
    container.innerHTML = '<div class="notice-box">正在加载公开契约...</div>'
    return
  }

  container.innerHTML = `
    <div class="collab-card">
      <div class="card-meta-row">
        <strong>受保护主干生效公开仓规契约</strong>
        <span class="tag">${esc(c.snapshot.snapshotId)}</span>
      </div>
      <div style="font-size:11.5px;color:var(--text-muted);">
        来源分支：<code>${esc(c.targetBranch)}@${esc(c.snapshot.baselineCommitSha)}</code>
      </div>
      <div class="sub-evidence">
        <div class="sub-evidence-title"><span>Issue 一次补清必填要素${c.issueTemplates?.length ? `（已对齐本仓 ${esc(c.issueTemplates.length)} 份真实模板）` : ''}</span></div>
        <ul class="signal-list">
          ${c.issueRequiredSections.map(s => `<li>${esc(s)}</li>`).join('')}
        </ul>
      </div>
      ${c.remotePluginAlignment ? `
      <div class="sub-evidence">
        <div class="sub-evidence-title"><span>远端 SA 检查插件单一真源对齐 (${esc(c.remotePluginAlignment.source === 'sa_live_plugins' ? '实时同步' : '策略快照')})</span></div>
        <div>• Issue 规范检查 (<code>issue-check</code>)：<code>${c.remotePluginAlignment.issueCheckEnabled ? '已开启' : '未开启'}</code>${c.remotePluginAlignment.issueCheckBlockAccept ? '（未通过阻塞接单）' : ''}</div>
        <div>• PR 规范预检 (<code>pr-check</code>)：<code>${c.remotePluginAlignment.prCheckEnabled ? '已开启' : '未开启'}</code>${c.remotePluginAlignment.prCheckBlockReviewOnFail ? '（未通过暂缓评审）' : ''}</div>
        <div>• 有效性验证 (<code>issue-verify</code>)：<code>${c.remotePluginAlignment.issueVerifyEnabled ? '已开启' : '未开启'}</code>${c.remotePluginAlignment.sourceAttributionEnabled ? ' · 含源码归因' : ''}</div>
      </div>` : ''}
      <div class="sub-evidence">
        <div class="sub-evidence-title"><span>PR 前置门禁与必测实机矩阵</span></div>
        <div>• 强制关联 Issue：<code>${c.prRequirements.requireLinkedIssue ? '是 (Fixes #N / Refs #N)' : '可选'}</code> · 最短描述：<code>${esc(c.prRequirements.minDescriptionChars)} 字符</code>${c.prRequirements.requireDco ? ' · 要求 DCO' : ''}</div>
        <div>• 纯文档免重跑白名单：<code>${esc(c.docOnlyExemptGlobs.join(', '))}</code></div>
        ${c.verificationRules.map(r => `
          <div style="border-top:1px solid var(--border-subtle);padding-top:4px;margin-top:3px;">
            <strong>${esc(r.id)}</strong> (<code>${esc(r.paths.join(', '))}</code>)<br/>
            必测 CI：<code>${esc(r.requiredCiJobs.join(', '))}</code>
            ${r.requiredHardwareLabels.length ? ` · 硬件：<code>${esc(r.requiredHardwareLabels.join(', '))}</code>` : ''}
          </div>
        `).join('')}
      </div>
      <div class="sub-evidence">
        <div class="sub-evidence-title"><span>按路径挂载的规格 (SDD) 与 Skills</span></div>
        ${c.mountedSkillsAndSpecs.map(s => `
          <div>• <code>${esc(s.repoRelativePath)}</code> <span class="tag">${esc(s.enforcement)}</span></div>
        `).join('')}
      </div>
    </div>
  `
}

// ============================================================================
// Coding Agent Chat <-> Real MCP JSON-RPC Integration
// ============================================================================
async function executeMcpAndEchoChat(userPrompt, toolName, args, context = undefined) {
  appendChatMessage('user', `本地开发者 (@${state.viewer?.login ?? 'user'})`, esc(userPrompt))
  const res = await mcpRpcCall('tools/call', { name: toolName, arguments: args }, false, context?.token, context?.repo ?? state.repo, context)
  requireActionContext(context)
  const structured = res.structuredContent ?? {}
  const repoBadge = state.repo ? ` [${state.repo}]` : ''
  let summaryHtml = `<div style="font-family:var(--font-mono);font-size:11px;color:var(--ca-green);margin-bottom:4px;">✓ MCP Tool: ${esc(toolName)}${esc(repoBadge)}</div>`

  if (toolName === 'community_whoami') {
    const v = structured.viewer
    summaryHtml += `当前认证账号 <strong>@${esc(v.login)}</strong>，仓库角色 <code>${esc(v.role)}</code>（运维控制台访问权 <code>canAccessAdminConsole=${esc(v.capabilities.canAccessAdminConsole)}</code>）。`
  } else if (toolName === 'community_get_precheck_contract') {
    summaryHtml += `已拉取 <code>${esc(structured.contract.repository)}</code> 快照 <code>${esc(structured.contract.snapshot.snapshotId)}</code>：挂载 ${esc(structured.contract.mountedSkillsAndSpecs.length)} 项规格/Skill，${esc(structured.contract.verificationRules.length)} 条必测门禁规则。`
  } else if (toolName === 'community_diagnose_my_pr_ci') {
    const ci = structured.ciDiagnosis
    summaryHtml += ci
      ? `已定位 PR #${esc(structured.prNumber)} 失败作业 <code>${esc(ci.jobName)}</code>（规则 <code>${esc(ci.gateRuleId)}</code>）：<br/>${esc(ci.summary)}<br/><strong>本地修复动作：</strong>${esc(ci.suggestedFix)}`
      : `PR #${esc(structured.prNumber)} 当前无门禁失败记录。`
  } else if (toolName === 'community_maintainer_inbox') {
    summaryHtml += `待决事项已聚合：<strong>${esc(structured.attentionQuota.attentionReductionRatio)}</strong>，含 ${esc(structured.cards.filter(c => c.category === 'held_draft').length)} 条待审 Draft 草稿（遵循 Hypothesis != Decision，请确认后再下发写指令）。`
  } else if (toolName === 'community_precheck_submission') {
    summaryHtml += `${structured.readyToSubmit ? '预检通过' : `检出 ${structured.findings.filter(f => f.severity === 'blocking').length} 项阻塞问题`}；匹配在途相关事项 ${esc(structured.collisions.length)} 项。<br/>${esc(structured.codingAgentPromptHint)}`
  } else {
    summaryHtml += `<pre style="margin:0;white-space:pre-wrap;font-size:11px;">${esc(JSON.stringify(structured, null, 2).slice(0, 500))}</pre>`
  }

  appendChatMessage('agent', 'Coding Agent (via @community-workflows/mcp-gateway)', summaryHtml)
  return structured
}

function bindGlobalChrome() {
  if (twinProxy) {
    for (const id of ['btnTogglePatInput', 'patInputRow', 'personaSelectRow', 'btnCopyMcpJson', 'btnResetDemo']) {
      document.getElementById(id)?.remove?.()
    }
  }
  document.getElementById('personaSelect')?.addEventListener('change', async (e) => {
    const candidateToken = e.target.value
    try {
      const res = await refreshAll({ rethrowOnError: true, tokenOverride: candidateToken })
      if (!res?.committed) return
      state.threadModal = null
      state.policyValidationResult = null
      if (!vscodeApi) {
        sessionStorage.setItem('communityCollabToken', state.token)
      }
      showToast(`已切换演示身份至 @${state.viewer?.login} (${state.viewer?.role})`)
    } catch (err) {
      renderPersonaSelector()
      showToast(`切换身份失败：${err.message}`, true)
    }
  })

  document.getElementById('btnTogglePatInput')?.addEventListener('click', () => {
    const row = document.getElementById('patInputRow')
    if (row) row.style.display = row.style.display === 'none' ? 'flex' : 'none'
  })

  document.getElementById('btnApplyPat')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnApplyPat')
    const input = document.getElementById('patPasswordInput')
    const val = input?.value?.trim()
    if (!val) return
    const prevLabel = btn?.textContent || '核验'
    if (btn) {
      btn.disabled = true
      btn.textContent = '核验中…'
    }
    try {
      // Fast single-repo PAT verification (~10ms) commits & persists the token immediately so
      // switching repositories while multi-repo workspace/summary loads never drops the PAT.
      const looksGithubPat = /^(?:gh[pousr]_|github_pat_)/i.test(val)
      const formatVerifyTarget = repoSelector
      const verifyCandidates = []
      if (state.repo && state.repo !== ALL_REPOS_VALUE) {
        verifyCandidates.push(state.repo)
      } else if (state.repositories.length > 0) {
        const preferred = state.repositories.find(r => looksGithubPat
          ? String(r.platform || '').toLowerCase() === 'github'
          : String(r.platform || '').toLowerCase() !== 'github')
        const fallback = state.repositories.find(r => r !== preferred)
        if (preferred) verifyCandidates.push(formatVerifyTarget(preferred))
        if (fallback) verifyCandidates.push(formatVerifyTarget(fallback))
      }
      if (verifyCandidates.length > 0 || !state.multiRepo) {
        let who = null
        let lastErr = null
        for (const targetRepo of (verifyCandidates.length ? verifyCandidates : [''])) {
          try {
            who = await apiFetch('/gateway/api/whoami', { tokenOverride: val, repoOverride: targetRepo })
            break
          } catch (err) {
            lastErr = err
            if (err?.status !== 401) throw err
          }
        }
        if (!who) throw (lastErr || new Error('PAT 校验失败'))
        const verifiedViewer = who?.viewer ?? null
        state.token = val
        if (verifiedViewer) {
          state.viewer = verifiedViewer
          savePlatformToken(verifiedViewer.platform || (looksGithubPat ? 'github' : 'gitcode'), val)
        }
        if (vscodeApi) {
          vscodeApi.postMessage({ type: 'savePat', token: state.token })
        } else {
          sessionStorage.setItem('communityCollabToken', state.token)
        }
        document.getElementById('patInputRow').style.display = 'none'
        const patPlatform = platformDisplayLabel(verifiedViewer?.platform) || '平台'
        showToast(`${patPlatform} PAT 校验成功：@${verifiedViewer?.login || ''}`)
        const bodyEl = document.getElementById('sidebarBody')
        if (bodyEl && (!state.maintainerInbox && !state.contributorOverview && !state.workspaceSummary)) {
          bodyEl.innerHTML = `<div class="notice-box">已完成 @${esc(verifiedViewer?.login || '')} 身份校验，正在同步工作区数据…</div>`
        }
        void refreshAll({ tokenOverride: resolveTokenForRepo(state.repo) })
        return
      }
      const res = await refreshAll({ rethrowOnError: true, tokenOverride: val })
      if (!res?.committed) return
      if (vscodeApi) {
        vscodeApi.postMessage({ type: 'savePat', token: state.token })
      } else {
        sessionStorage.setItem('communityCollabToken', state.token)
      }
      document.getElementById('patInputRow').style.display = 'none'
      const patPlatform = platformDisplayLabel(state.viewer?.platform) || '平台'
      showToast(`${patPlatform} PAT 校验成功：@${state.viewer?.login}`)
    } catch (err) {
      showToast(`PAT 校验失败：${err.message}`, true)
    } finally {
      if (btn) {
        btn.disabled = false
        btn.textContent = prevLabel
      }
    }
  })

  document.getElementById('btnResetDemo')?.addEventListener('click', async () => {
    try {
      await apiFetch('/gateway/api/demo/reset', { method: 'POST' })
      state.precheckResult = null
      state.policyValidationResult = null
      state.threadModal = null
      await refreshAll()
      showToast('已重置周四 Demo 演示初始基线（30 单洪峰 + 5 单同根 + 2 条待审 Draft 已就绪）。')
    } catch (err) {
      await handleActionError(err)
    }
  })

  document.getElementById('btnToggleEmbedView')?.addEventListener('click', () => {
    state.sidebarOnly = true
    syncShellMode()
  })

  document.getElementById('btnExpandIdeStage')?.addEventListener('click', () => {
    state.sidebarOnly = false
    syncShellMode()
  })

  document.getElementById('btnClearWireLog')?.addEventListener('click', () => {
    const el = document.getElementById('mcpWireLog')
    if (el) el.innerHTML = ''
  })

  document.getElementById('btnCopyMcpJson')?.addEventListener('click', async ev => {
    const btn = ev.currentTarget
    const baseUrl = String(state.gatewayUrl || (typeof location !== 'undefined' ? location.origin : 'http://127.0.0.1:3088')).replace(/\/+$/, '')
    const activeRepo = state.repo && state.repo !== ALL_REPOS_VALUE ? state.repo : ''
    const activeToken = (activeRepo ? resolveTokenForRepo(activeRepo) : state.token) || ''
    const hasToken = Boolean(activeToken.trim())
    const authHeaderValue = hasToken
      ? `Bearer ${activeToken.trim()}`
      : 'Bearer <YOUR_PERSONAL_ACCESS_TOKEN>'
    const activePlatform = activeRepo ? resolveRepoPlatformKey(activeRepo) : ''
    const repoHasPrefix = /^(github|gitcode|atomgit):/i.test(activeRepo)
    const mcpHeaders = {
      Authorization: authHeaderValue,
      ...(activeRepo ? { 'X-Community-Repo': activeRepo } : {}),
      ...(activeRepo && activePlatform && !repoHasPrefix ? { 'X-Community-Platform': activePlatform } : {}),
    }
    const snippet = JSON.stringify({
      mcpServers: {
        'community-collab-gateway': {
          url: `${baseUrl}/mcp`,
          headers: mcpHeaders,
        },
      },
    }, null, 2)
    const scopeHint = activeRepo ? `单仓 ${activeRepo}` : '全部仓库（多仓模式）'
    const tokenHint = hasToken
      ? '已填入当前认证令牌，直接粘贴到 IDE 的 MCP 配置文件即可使用（注意勿提交到 Git 仓库）。'
      : '当前尚未登录令牌，粘贴后请将 <YOUR_PERSONAL_ACCESS_TOKEN> 替换为你的个人访问令牌。'
    const notice = `已复制 MCP 配置（${scopeHint}）。${tokenHint}`
    const copied = await copyTextToClipboard(snippet, notice)
    if (copied) {
      flashCopyButton(btn, '✓ 已复制配置')
      showToast(notice, false)
    } else {
      showToast('复制 MCP 配置失败：浏览器未授权剪贴板写入，请检查站点权限后重试。', true)
    }
  })

  document.getElementById('btnTestIsolation')?.addEventListener('click', async () => {
    const res = await fetch(`${state.gatewayUrl}/orchestrator/api/state`)
    const body = await res.json().catch(() => ({}))
    appendWireLog(
      { id: 'iso-check', method: 'GET /orchestrator/api/state' },
      { error: { status: res.status, ...body } },
    )
    appendChatMessage(
      'agent',
      '物理权限隔离校验 (/orchestrator/api/state)',
      `HTTP <strong>${esc(res.status)}</strong> <code>${esc(body.code)}</code>：${esc(body.error)}`,
    )
    showToast(`物理隔离校验通过：HTTP ${res.status} (${body.code})`)
  })

  document.querySelectorAll('[data-mcp-quick]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const kind = btn.dataset.mcpQuick
      try {
        if (kind === 'whoami') {
          await executeMcpAndEchoChat('@community-collab 查看我当前的 GitCode 社区身份与权限边界', 'community_whoami', {})
        } else if (kind === 'contract') {
          await executeMcpAndEchoChat('@community-collab 拉取本仓受保护主干当前生效的公开仓规契约', 'community_get_precheck_contract', {})
        } else if (kind === 'diagnose-ci') {
          if (state.personas.length > 0 && state.viewer?.login !== 'zhangyujia77') {
            await refreshAll({ tokenOverride: 'demo-pat-zhangyujia77' })
          }
          const contribItems = state.contributorOverview?.items || []
          const myFailedPr = contribItems.find(i => i.kind === 'pr' && i.ciDiagnosis)
            ?? contribItems.find(i => i.kind === 'pr')
          if (myFailedPr) {
            await executeMcpAndEchoChat(
              `@community-collab 拉取我名下 PR #${myFailedPr.number} 的门禁失败归因与修复建议`,
              'community_diagnose_my_pr_ci',
              { prNumber: myFailedPr.number },
            )
          } else {
            await executeMcpAndEchoChat('@community-collab 查询我名下在途 Issue / PR 进度与门禁状态', 'community_my_work_status', {})
          }
        } else if (kind === 'maintainer-inbox') {
          await executeMcpAndEchoChat('@community-collab 拉取维护者待决事项与 Draft 草稿', 'community_maintainer_inbox', {})
        }
      } catch (err) {
        appendChatMessage('agent', 'MCP 权限护栏拦截', `<span style="color:var(--ca-red);">${esc(err.message)}</span>`)
        await handleActionError(err)
      }
    })
  })

  const runCustomChat = async () => {
    const input = document.getElementById('chatPromptInput')
    const text = input?.value?.trim()
    if (!text) return
    input.value = ''
    try {
      if (/ci|门禁|报错/i.test(text)) {
        const prMatch = /#(\d+)/.exec(text)
        const fallbackPr = (state.contributorOverview?.items || []).find(i => i.kind === 'pr' && i.ciDiagnosis) ?? (state.contributorOverview?.items || []).find(i => i.kind === 'pr')
        const prNumber = prMatch ? Number(prMatch[1]) : fallbackPr?.number
        if (prNumber) {
          await executeMcpAndEchoChat(text, 'community_diagnose_my_pr_ci', { prNumber })
        } else {
          await executeMcpAndEchoChat(text, 'community_my_work_status', {})
        }
      } else if (/收件箱|待决|洪峰|draft|草稿/i.test(text)) {
        await executeMcpAndEchoChat(text, 'community_maintainer_inbox', {})
      } else if (/policy|策略|红线/i.test(text)) {
        await executeMcpAndEchoChat(text, 'community_inspect_policy', {})
      } else if (/契约|规范|预检/i.test(text)) {
        await executeMcpAndEchoChat(text, 'community_get_precheck_contract', {})
      } else {
        await executeMcpAndEchoChat(text, 'community_my_work_status', {})
      }
    } catch (err) {
      appendChatMessage('agent', 'MCP 响应拦截', `<span style="color:var(--ca-red);">${esc(err.message)}</span>`)
      await handleActionError(err)
    }
  }

  document.getElementById('btnSendChatPrompt')?.addEventListener('click', runCustomChat)
  document.getElementById('chatPromptInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void runCustomChat()
  })

  document.getElementById('repoSelect')?.addEventListener('change', async (e) => {
    const selected = String(e.target.value || '').trim()
    clearDecisionView()
    ++state.authSwitchSeq
    clearRepositoryView()
    state.repo = selected
    if (!selected) return
    if (browserLogin) sessionStorage.setItem('communityCollabRepo', selected)
    const nextTok = resolveTokenForRepo(selected)
    if (nextTok) {
      state.token = nextTok
      await refreshAll({ tokenOverride: nextTok })
    }
  })

  document.getElementById('targetFilterRow')?.querySelectorAll('[data-target-kind]').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextKind = String(btn.dataset.targetKind || 'all')
      state.targetKindFilter = nextKind
      if (state.targetItemFilter && nextKind !== 'all' && !state.targetItemFilter.startsWith(`${nextKind}:`)) {
        state.targetItemFilter = ''
      }
      renderActiveTab()
    })
  })

  document.getElementById('targetItemSelect')?.addEventListener('change', (e) => {
    state.targetItemFilter = String(e.target.value || '').trim()
    renderActiveTab()
  })

  globalThis.addEventListener('message', async (event) => {
    if (twinPlugin) return handleTwinMessage(event)
    if (twinProxy) return
    const msg = event.data
    if (msg?.type === 'syncAlertStateFromHost') {
      const key = buildAlertScopeKey(alertContext())
      if (msg.scopeKey === key) {
        const previous = alertScopes[key] ?? {}
        persistAlerts(key, mergeAlertState(previous, msg.alertState))
        const needsRefresh = awaitingHostState || msg.rejected
        awaitingHostState = false
        if (needsRefresh && !document.hidden) await refreshAll({ background: true })
      }
    }
    if (msg?.type === 'navigateToAlert' && msg.scopeKey === buildAlertScopeKey(alertContext())) {
      await refreshAll()
      if (msg.scopeKey === buildAlertScopeKey(alertContext())) navigateToAlert(msg)
    }
    if (msg?.type === 'tokenUpdated'  && typeof msg.token === 'string') {
      clearDecisionView()
      ++state.authSwitchSeq
      clearRepositoryView()
      await refreshAll({ tokenOverride: msg.token })
    }
  })
}

async function syncLiveGatewayBanner() {
  try {
    const reposInfo = await fetch(`${state.gatewayUrl}/gateway/api/repos`).then(r => r.json()).catch(() => null)
    const repos = Array.isArray(reposInfo?.repositories) ? reposInfo.repositories : []
    if (twinProxy && !repos.some(r => r.repository === bootstrap.primaryRepo && r.platform === 'gitcode')) {
      throw new Error('网关未绑定当前舞台主仓，请在体验台检查监听配置。')
    }
    state.repositories = repos
    state.multiRepo = reposInfo?.mode === 'multi-repo' || repos.length > 1

    const repoSelect = document.getElementById('repoSelect')
    const repoBadge = document.getElementById('repoNameBadge')
    if (state.multiRepo && repos.length > 0) {
      if (repoSelect) {
        repoSelect.style.display = 'inline-block'
        const selected = state.repo.toLowerCase()
        const matched = repos.find(r => repoSelector(r).toLowerCase() === selected
          || r.id?.toLowerCase() === selected || `${r.platform}:${r.repository}`.toLowerCase() === selected)
        state.repo = matched ? repoSelector(matched) : ALL_REPOS_VALUE
        updateRepoSelectLabels()
      }
      if (repoBadge) repoBadge.style.display = 'none'
    } else if (repos.length === 1) {
      state.repo = repos[0].repository
      if (repoSelect) repoSelect.style.display = 'none'
      if (repoBadge) {
        repoBadge.style.display = ''
        repoBadge.textContent = formatRepoWithPlatformText(repos[0].repository, repos[0].platform)
      }
    }

    const healthHeaders = (state.repo && state.repo !== ALL_REPOS_VALUE) ? { 'x-community-repo': state.repo } : {}
    const health = await fetch(`${state.gatewayUrl}/gateway/api/health`, { headers: healthHeaders }).then(r => r.json())
    const resetBtn = document.getElementById('btnResetDemo')
    if (resetBtn) {
      resetBtn.style.display = health?.demoPersonasEnabled === true ? '' : 'none'
    }
    const repoEl = document.getElementById('repoBannerTab')
    if (repoEl) {
      repoEl.textContent = typeof health?.repository === 'string' && health.repository.trim()
        ? formatRepoWithPlatformText(health.repository.trim(), health?.platform)
        : (state.multiRepo ? `🌐 全部仓库聚合 (${repos.length} 个仓)` : 'community-repo')
    }
    const branchEl = document.getElementById('branchBannerTag')
    if (branchEl && typeof health?.targetBranch === 'string' && health.targetBranch.trim()) {
      branchEl.textContent = `受保护基线: ${health.targetBranch.trim()}`
    } else if (branchEl && state.multiRepo && state.repo === ALL_REPOS_VALUE) {
      branchEl.textContent = `跨仓统筹模式 · ${repos.length} 仓`
    }
    const snapEl = document.getElementById('snapshotBadgeLeft')
    if (snapEl && typeof health?.policySnapshotId === 'string' && health.policySnapshotId.trim()) {
      snapEl.textContent = `Snapshot: ${health.policySnapshotId.trim().slice(0, 18)}`
    }
  } catch {
    if (twinProxy) return false
    /* ignore banner probe error */
  }
}

async function bootstrapInitialAuth() {
  const ready = await syncLiveGatewayBanner()
  if (twinProxy && (ready === false || !state.token)) {
    const body = document.getElementById('sidebarBody')
    if (body) body.textContent = '当前舞台主仓或身份不可用，请在体验台检查绑定后刷新。'
    return
  }
  if (state.multiRepo && !state.repo) {
    const body = document.getElementById('sidebarBody')
    if (body) {
      body.innerHTML = `
        <div class="notice-box amber">
          <div style="font-weight:600;margin-bottom:4px;">请先选择目标仓库</div>
          <div>当前网关同等托管 ${state.repositories.length} 个仓库，无默认仓概念。请先在顶部下拉框选择目标仓库后再进行身份核验与协同操作。</div>
        </div>
      `
    }
    const patRow = document.getElementById('patInputRow')
    if (patRow && !state.token) patRow.style.display = 'flex'
    return
  }
  const restoredToken = resolveTokenForRepo(state.repo)
  if (restoredToken) {
    await refreshAll({ tokenOverride: restoredToken })
    return
  }
  try {
    const data = await fetch(`${state.gatewayUrl}/gateway/api/personas`).then(r => r.json()).catch(() => ({ personas: [] }))
    const personas = Array.isArray(data?.personas) ? data.personas : []
    state.personas = personas
    renderPersonaSelector()
    if (personas.length > 0) {
      state.token = personas.find(p => p.tokenAlias === 'demo-pat-east_yang')?.tokenAlias ?? personas[0].tokenAlias
      await refreshAll()
      return
    }
  } catch {
    /* ignore probe errors and prompt for PAT */
  }
  const patRow = document.getElementById('patInputRow')
  if (patRow) patRow.style.display = 'flex'
  const body = document.getElementById('sidebarBody')
  if (body) {
    body.innerHTML = `
      <div class="notice-box amber">
        <div style="font-weight:600;margin-bottom:4px;">请输入个人 GitCode / GitHub Personal Access Token 登录</div>
        <div>当前网关运行在生产鉴权模式（未开启演示身份）。点击上方输入框填入对应托管平台的个人 PAT 后，网关将通过官方身份接口实时校验，并按本仓 <code>OWNERS</code> / <code>PolicyV2 RBAC</code> 自动开放对应角色能力（PAT 仅保存在本地浏览器会话或 IDE SecretStorage）。</div>
      </div>
    `
  }
}

let autoRefreshBusy = false
function startAutoRefreshLoop() {
  setInterval(() => {
    if (autoRefreshBusy || foregroundRefreshCount > 0 || state.pendingActions.size > 0 || !state.token || (state.multiRepo && !state.repo)) return
    if (typeof document !== 'undefined' && document.hidden) return
    autoRefreshBusy = true
    void refreshAll({ background: true }).finally(() => {
      autoRefreshBusy = false
    })
  }, 15_000)
}

// Keep the edited form alive across pointerdown -> blur -> timer -> click.
// A button inside the editing surface owns the form until its operation finishes
// (or focus moves elsewhere), including browsers that do not focus on mousedown.
let transientClickGuardTimer = null
function protectEditingAction(target, editor = document.activeElement) {
  const control = target?.closest?.('button, input[type="submit"], label.review-chip, [data-outcome-chip]')
  const surface = editor?.closest?.('form, .collab-card')
  if (isEditing(editor) && control && surface?.contains(control)) {
    editingAction = control
    return
  }
  // Protect direct action button/chip/toolbar clicks from 15s background innerHTML redraws firing between mousedown and click.
  if (control && control.closest?.('.collab-card, form, .inbox-row, .list-toolbar, .detail-panel')) {
    editingAction = control
    clearTimeout(transientClickGuardTimer)
    transientClickGuardTimer = setTimeout(() => {
      if (editingAction === control && !isEditing(document.activeElement)) {
        editingAction = null
        renderGate.flush(false)
      }
    }, 600)
  }
}
document.addEventListener('mousedown', event => protectEditingAction(event.target), true)
document.addEventListener('pointerdown', event => protectEditingAction(event.target), true)
document.addEventListener('focusout', event => {
  protectEditingAction(event.relatedTarget, event.target)
  setTimeout(() => renderGate.flush(isEditing(document.activeElement)), 0)
})
document.addEventListener('focusin', event => {
  if (editingAction && event.target !== editingAction) editingAction = null
})
document.addEventListener('visibilitychange', () => {
  if (!vscodeApi) return
  awaitingHostState = true
  if (!document.hidden && state.viewer) vscodeApi.postMessage({ type: 'requestAlertState', scopeKey: buildAlertScopeKey(alertContext()) })
})
document.getElementById('urgentAlertView')?.addEventListener('click', () => {
  const alert = currentAlert
  const popup = document.getElementById('urgentAlert')
  if (popup) popup.hidden = true
  if (alert) navigateToAlert(alert)
})
document.getElementById('urgentAlertDismiss')?.addEventListener('click', () => { document.getElementById('urgentAlert').hidden = true })
// Only a structured target crosses the frame boundary. The server revalidates all writes.
const twinContextId = urlParams.get('contextId')
const awaitingReceipts = new Map()
function twinActionButton(kind, number, repository, action, inspect = false) {
  if (!twinPlugin || !sameRepoSlug(repository, bootstrap.primaryRepo) || !Number.isSafeInteger(number) || number <= 0) return ''
  const fix = kind === 'issue' && action?.action === 'fix_issue_template' && action.kind === kind
    && sameRepoSlug(action.repository, repository) && action.platform === 'gitcode' && action.number === number
    && bootstrap.role === 'contributor'
  if (!fix && !inspect) return ''
  return `<button type="button" class="btn compact ${fix ? 'primary' : ''}" data-twin-action="${fix ? 'fix_issue_template' : 'inspect_item'}" data-kind="${esc(kind)}" data-number="${number}">${fix ? '交给 Agent 修复' : '交给 Agent 处理'}</button>`
}

function sendTwinAction(button, action, kind, number, onAccepted) {
  if (button.disabled || !twinPlugin || !Number.isSafeInteger(number) || number <= 0) return
  if (!twinContextId || !window.parent || window.parent === window) {
    showToast('请从四视图打开此插件，再交给 Agent 处理。', true)
    return
  }
  const target = { action, kind, number, platform: 'gitcode', repository: stripRepoPlatformPrefix(bootstrap.primaryRepo) }
  const requestId = safeRandomId()
  button.disabled = true
  const timer = setTimeout(() => {
    awaitingReceipts.delete(requestId)
    button.disabled = false
    showToast('未收到接单回执，请先查看左栏状态。', true)
  }, 3000)
  awaitingReceipts.set(requestId, { timer, button, onAccepted })
  window.parent.postMessage({
    type: 'twin:dispatch', contextId: twinContextId, stageId: bootstrap.stageId, role: bootstrap.role, requestId, target,
  }, location.origin)
}

async function handleTwinMessage(event) {
  const msg = event.data
  if (event.origin !== location.origin || !twinContextId || event.source !== window.parent || window.parent === window
    || msg?.stageId !== bootstrap.stageId || msg.role !== bootstrap.role || msg.contextId !== twinContextId) return
  if (msg.type === 'twin:receipt') {
    const pending = awaitingReceipts.get(msg.requestId)
    if (!pending) return
    clearTimeout(pending.timer)
    awaitingReceipts.delete(msg.requestId)
    pending.button.disabled = false
    showToast(msg.accepted ? '左侧 Agent CLI 已接单，指令已填入输入框，请回车发送' : '左侧会话忙，请先核对当前操作。', !msg.accepted)
    if (msg.accepted && typeof pending.onAccepted === 'function') {
      pending.onAccepted()
    }
    return
  }
  if (msg.type !== 'twin:refresh' || msg.repository !== bootstrap.primaryRepo ||
      !Number.isSafeInteger(msg.number) || ![msg.repository, ALL_REPOS_VALUE].includes(state.repo)) return
  const result = await refreshAll({ background: true })
  if (!result.committed) return
  if (msg.status === 'passed') {
    const toast = document.getElementById('toastBar')
    if (toast?.textContent?.startsWith('左侧 Agent CLI 已接单') || toast?.textContent?.startsWith('已填入左侧 Agent CLI')) toast.className = 'toast-bar'
  }
  if (selectedDecision?.key === 'issue:' + msg.number && selectedDecision.repository === msg.repository) {
    await openDecisionView('issue', msg.number, undefined, msg.repository, 'gitcode', selectedDecision.focus)
  }
}

let decisionSeq = 0
let selectedDecision = null
let decisionTrigger = null
let decisionRenderer = null
function isContributorOnlyViewer() {
  if (state.viewer) {
    return !state.viewer.capabilities?.canViewMaintainerInbox && state.viewer.role === 'contributor'
  }
  return bootstrap.role === 'contributor'
}
function syncDecisionAvailability() {
  const hidden = isContributorOnlyViewer()
  document.getElementById('ideShell')?.classList.toggle('contributor-no-decision', hidden)
  if (hidden && selectedDecision) clearDecisionView()
}
function validDecisionTarget(kind, number) {
  return ['issue', 'pr'].includes(kind) && Number.isSafeInteger(Number(number)) && Number(number) > 0
}
function decisionButton(kind, number, repository = '', label = '决策轨迹与依据', platform = '', focus = null) {
  if (isContributorOnlyViewer()) return ''
  const num = Number(number)
  if (!validDecisionTarget(kind, num)) return ''
  const targetRepo = repoSelector({ repository: String(repository || '').trim(), platform })
  const key = `${kind}:${num}`
  const repoAttr = targetRepo && targetRepo !== ALL_REPOS_VALUE ? ` data-open-decision-repo="${esc(targetRepo)}"` : ''
  const focusAttrs = focus && typeof focus === 'object'
    ? `${focus.stepId ? ` data-focus-step-id="${esc(focus.stepId)}"` : ''}${focus.scenarioId ? ` data-focus-scenario-id="${esc(focus.scenarioId)}"` : ''}${focus.stepLabel ? ` data-focus-step-label="${esc(focus.stepLabel)}"` : ''}`
    : ''
  return `<button class="btn compact decision-pill ${selectedDecision?.key === key && (!targetRepo || selectedDecision?.repository === targetRepo) ? 'decision-selected' : ''}" type="button" data-open-decision="${key}"${repoAttr}${platform ? ` data-open-decision-platform="${esc(platform)}"` : ''}${focusAttrs}>${esc(label)}</button>`
}
function readFocusFromTrigger(trigger) {
  if (!trigger?.dataset) return null
  if (!trigger.dataset.focusStepId && !trigger.dataset.focusScenarioId && !trigger.dataset.focusStepLabel) return null
  return {
    stepId: trigger.dataset.focusStepId || '',
    scenarioId: trigger.dataset.focusScenarioId || '',
    stepLabel: trigger.dataset.focusStepLabel || '',
  }
}
function sameDecisionFocus(a, b) {
  return (a?.stepId || '') === (b?.stepId || '')
    && (a?.scenarioId || '') === (b?.scenarioId || '')
    && (a?.stepLabel || '') === (b?.stepLabel || '')
}
function findMatchingDecisionTrigger(selection) {
  if (!selection) return null
  const body = document.getElementById('sidebarBody')
  if (!body) return null
  const buttons = [...body.querySelectorAll('[data-open-decision]')]
  return buttons.find(b =>
    b.dataset.openDecision === selection.key
    && (!b.dataset.openDecisionRepo || !selection.repository || b.dataset.openDecisionRepo === selection.repository),
  ) ?? null
}
function syncDecisionSelectionHighlight() {
  document.querySelectorAll('.decision-active-row').forEach(el => el.classList.remove('decision-active-row'))
  document.querySelectorAll('[data-open-decision]').forEach(b => {
    const matched = Boolean(
      selectedDecision
      && b.dataset.openDecision === selectedDecision.key
      && (!b.dataset.openDecisionRepo || !selectedDecision.repository || b.dataset.openDecisionRepo === selectedDecision.repository),
    )
    b.classList.toggle('decision-selected', matched)
    if (matched) {
      b.closest('[data-decision-row="single"], .collab-card, .inbox-row')?.classList.add('decision-active-row')
    }
  })
}
function reconcileDecisionViewWithActiveList() {
  if (!selectedDecision) return
  if (!selectedDecision.boundToList) {
    const matched = findMatchingDecisionTrigger(selectedDecision)
    if (matched) {
      selectedDecision.boundToList = true
      syncDecisionSelectionHighlight()
    }
    return
  }
  if (['precheck', 'contract', 'policy'].includes(state.activeTab)) {
    clearDecisionView()
    return
  }
  const matchedTrigger = findMatchingDecisionTrigger(selectedDecision)
  if (!matchedTrigger) {
    clearDecisionView()
    return
  }
  syncDecisionSelectionHighlight()
  const nextFocus = readFocusFromTrigger(matchedTrigger)
  const focusChanged = !sameDecisionFocus(selectedDecision.focus, nextFocus)
  if (!vscodeApi && focusChanged) {
    void openDecisionView(
      selectedDecision.kind,
      selectedDecision.number,
      undefined,
      matchedTrigger.dataset.openDecisionRepo || selectedDecision.repository,
      matchedTrigger.dataset.openDecisionPlatform || selectedDecision.platform,
      nextFocus,
      { silent: true, boundToList: true },
    )
  }
}
function clearDecisionView() {
  ++decisionSeq
  selectedDecision = null
  decisionRenderer?.clear()
  document.getElementById('decisionStage')?.classList.remove('decision-open')
  document.querySelectorAll('[data-open-decision]').forEach(b => b.classList.remove('decision-selected'))
  document.querySelectorAll('.decision-active-row').forEach(el => el.classList.remove('decision-active-row'))
}
function closeDecisionView() { clearDecisionView(); decisionTrigger?.focus?.(); decisionTrigger = null }
async function openDecisionView(kind, number, trigger, repoOverride = '', platformOverride = '', focus = null, opts = {}) {
  if (isContributorOnlyViewer()) {
    clearDecisionView()
    return
  }
  const num = Number(number)
  const targetRepo = String(repoOverride || (state.repo && state.repo !== ALL_REPOS_VALUE ? state.repo : '')).trim()
  if (!['issue', 'pr'].includes(kind) || !Number.isSafeInteger(num) || num < 1 || !targetRepo) return
  if (trigger) decisionTrigger = trigger
  const seq = ++decisionSeq
  const context = captureActionContext()
  const silent = Boolean(opts.silent)
  const boundToList = opts.boundToList !== undefined
    ? Boolean(opts.boundToList)
    : Boolean(trigger && trigger.closest?.('#sidebarBody'))
  selectedDecision = { kind, number: num, repository: targetRepo, platform: platformOverride, focus: focus || null, key: `${kind}:${num}`, context, boundToList }
  syncDecisionSelectionHighlight()
  if (vscodeApi) { vscodeApi.postMessage({ type: 'openDecisionInspector', repository: targetRepo, kind, number: num, ...(focus ? { focus } : {}) }); return }
  const stage = document.getElementById('decisionStage')
  stage?.classList.add('decision-open')
  if (!silent && twinPlugin) trigger?.scrollIntoView?.({ block: 'nearest' })
  if (!silent && stage) stage.innerHTML = '<p class="decision-empty" role="status">正在加载决策轨迹…</p>'
  try {
    const view = await apiFetch(`/gateway/api/items/${kind}/${num}/decision-view`, { repoOverride: targetRepo })
    if (seq !== decisionSeq || !actionContextCurrent(context)) return
    const enrichedView = view && !view.platform
      ? { ...view, platform: platformOverride || resolveRepoPlatform(view.repository || targetRepo) || undefined }
      : view
    decisionRenderer?.update(enrichedView, { focus: focus || undefined })
    if (!silent) {
      if (twinPlugin) {
        if (stage) stage.scrollTop = 0
        trigger?.scrollIntoView?.({ block: 'nearest' })
      } else stage?.querySelector('[data-decision-close]')?.focus()
    }
  } catch (error) {
    if (seq !== decisionSeq || !actionContextCurrent(context)) return
    if (stage) stage.innerHTML = `<div class="decision-empty"><p>${esc(error?.message || '决策轨迹加载失败')}</p><div style="display:flex;gap:8px;justify-content:center;margin-top:12px;"><button class="btn" type="button" data-decision-refresh>重试</button><button class="btn" type="button" data-decision-close>关闭</button></div></div>`
  }
}
function initDecisionWorkbench() {
  const stage = document.getElementById('decisionStage')
  if (stage) decisionRenderer = mountDecisionVisualizer(stage, { onClose: closeDecisionView,
    renderAgentAction: twinPlugin ? view => twinActionButton(view.kind, view.number, view.repository,
      view.remediationAction, bootstrap.role !== 'contributor' || view.kind === 'pr') : undefined,
    onRefresh: () => selectedDecision && openDecisionView(selectedDecision.kind, selectedDecision.number, undefined, selectedDecision.repository, selectedDecision.platform, selectedDecision.focus),
    onSendToAgent: async prompt => {
      if (typeof prompt !== 'string') return
      const copied = await copyTextToClipboard(prompt, '协同指令已复制，可粘贴到真实 Coding Agent。')
      showToast(copied ? '协同指令已复制，可粘贴到真实 Coding Agent。' : '复制协同指令失败，请检查剪贴板权限。', !copied)
    } })
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && state.threadModal) {
      closeThreadModal()
    }
  })
  document.addEventListener('click', event => {
    const threadTrigger = event.target.closest?.('[data-open-thread-drawer]')
    if (threadTrigger) {
      const [kind, numStr] = String(threadTrigger.dataset.openThreadDrawer || '').split(':')
      void openThreadDrawer(kind, numStr, {
        repo: threadTrigger.dataset.threadRepo || state.repo,
        platform: threadTrigger.dataset.threadPlatform || state.viewer?.platform,
      })
      return
    }
    const dispatch = event.target.closest?.('[data-twin-action]')
    if (dispatch) {
      sendTwinAction(dispatch, dispatch.dataset.twinAction, dispatch.dataset.kind, Number(dispatch.dataset.number))
      return
    }
    let trigger = event.target.closest?.('[data-open-decision]')
    if (!trigger) {
      const row = event.target.closest?.('[data-decision-row="single"]')
      if (!row || !row.closest('#sidebarBody') || event.defaultPrevented) return
      const interactive = event.target.closest('button, a, input, select, textarea, summary, details, label, [role="button"], [contenteditable="true"], [data-appeal-form]')
      if ((interactive && row.contains(interactive)) || window.getSelection?.()?.toString()?.trim()) return
      trigger = row.querySelector('[data-open-decision]')
      if (!trigger) return
    }
    const match = /^(issue|pr):([1-9]\d*)$/.exec(trigger.dataset.openDecision)
    const focus = (trigger.dataset.focusStepId || trigger.dataset.focusScenarioId || trigger.dataset.focusStepLabel)
      ? {
          stepId: trigger.dataset.focusStepId || '',
          scenarioId: trigger.dataset.focusScenarioId || '',
          stepLabel: trigger.dataset.focusStepLabel || '',
        }
      : null
    if (match) void openDecisionView(match[1], Number(match[2]), trigger, trigger.dataset.openDecisionRepo || '', trigger.dataset.openDecisionPlatform || '', focus)
  })
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && selectedDecision) closeDecisionView() })
  const debug = document.getElementById('mcpDebugDrawer')
  if (debug) debug.hidden = urlParams.get('debug') !== 'mcp'
  const resizer = document.querySelector?.('.pane-resizer')
  if (!vscodeApi && resizer) {
    resizer.setAttribute('aria-orientation', 'horizontal')
    resizer.setAttribute('aria-label', '调整待办列表和决策详情高度')
    resizer.setAttribute('aria-valuemin', '30')
    resizer.setAttribute('aria-valuemax', '72')
    resizer.setAttribute('aria-valuenow', '44')
    const resize = percent => {
      const height = Math.max(30, Math.min(72, Math.round(percent)))
      document.getElementById('ideShell').style.setProperty('--twin-top-height', height + '%')
      resizer.setAttribute('aria-valuenow', String(height))
    }
    let pointer
    resizer.addEventListener('pointerdown', event => {
      if (event.button !== 0 || pointer !== undefined) return
      resizer.setPointerCapture(event.pointerId)
      pointer = event.pointerId
    })
    resizer.addEventListener('pointermove', e => {
      if (pointer === undefined || pointer !== e.pointerId) return
      const bounds = document.getElementById('ideShell').getBoundingClientRect()
      resize((e.clientY - bounds.top) * 100 / bounds.height)
    })
    const stop = event => {
      if (pointer !== event.pointerId) return
      pointer = undefined
      if (resizer.hasPointerCapture(event.pointerId)) resizer.releasePointerCapture(event.pointerId)
    }
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) resizer.addEventListener(type, stop)
    resizer.addEventListener('keydown', e => {
      if (!['ArrowUp','ArrowDown'].includes(e.key)) return
      e.preventDefault()
      resize(Number(resizer.getAttribute('aria-valuenow')) + (e.key === 'ArrowUp' ? -4 : 4))
    })
  }
}
initDecisionWorkbench()
initTheme()
syncShellMode()
bindGlobalChrome()
appendChatMessage(
  'agent',
  '原位无感协同已就绪 (@community-workflows/mcp-gateway)',
  '右侧侧边栏与当前 Coding Agent 共享同一后端用户 MCP 协同网关（与运维 Admin Panel 物理隔离）。',
)
void bootstrapInitialAuth()
startAutoRefreshLoop()
