import * as visualizer from '../media/decision-visualizer.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire, registerHooks } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import vm from 'node:vm'
import { Readable } from 'node:stream'
import { buildAlertScopeKey, buildWorkspaceAlertSnapshot, countUnreadNotifications, evaluateAlerts, createRenderGate, isEditing, mergeAlertState } from '../media/alert-engine.mjs'

const notice = (id, level = 'urgent_popup', number = 7) => ({ notificationId: id, deliveryLevel: level, targetKind: 'pr', targetNumber: number, title: `请处理 ${id}` })
const card = (scopeAccess = 'authorized') => ({ cardId: 'card7', category: 'held_draft', heldDraft: { isPull: true, targetNumber: 7 }, title: '评审待决', authorityStatus: 'Hypothesis_Pending_Human_Decision', scopeAccess, availableActions: ['approve_draft'] })
const context = { gatewayUrl: 'http://localhost:3088', platform: 'atomgit', repository: 'org/repo', login: 'alice' }
const snapshot = (items = [], cards = []) => ({ repository: context.repository, items, cards })

test('scope includes gateway, platform, repo and exact login; silent/read items never count', () => {
  const key = buildAlertScopeKey(context)
  for (const field of Object.keys(context)) assert.notEqual(buildAlertScopeKey({ ...context, [field]: 'another' }), key)
  assert.equal(buildAlertScopeKey({ ...context, gatewayUrl: context.gatewayUrl + '/' }), key)
  assert.equal(countUnreadNotifications([notice('a'), notice('b', 'unread_dot'), notice('c', 'silent')], ['a']), 1)
})

test('baseline, incremental merge, same-target dedup, reconnect and reload persistence', () => {
  let state = evaluateAlerts({}, snapshot([notice('old')]))
  assert.equal(state.pendingUrgentAlert, null)
  state = evaluateAlerts(state, snapshot([notice('old'), notice('new'), notice('dot', 'unread_dot')], [card()]))
  assert.equal(state.pendingUrgentAlert.count, 1)
  assert.equal(state.pendingUrgentAlert.targetTab, 'inbox')
  assert.match(state.pendingUrgentAlert.summary, /org\/repo.*PR #7.*评审待决/)
  assert.equal(state.pendingUrgentAlert.eventIds.length, 2)
  assert.equal(evaluateAlerts(JSON.parse(JSON.stringify(state)), snapshot([notice('old'), notice('new')], [card()])).pendingUrgentAlert, null)
  // A failed poll does not call evaluateAlerts; the old baseline survives.
  const recovered = evaluateAlerts(state, snapshot([notice('after-disconnect', 'urgent_popup', 8), notice('another', 'urgent_popup', 9)]))
  assert.equal(recovered.pendingUrgentAlert.count, 2)
})

test('only actionable pending cards alert, including readonly -> authorized transitions', () => {
  let state = evaluateAlerts({}, snapshot([], [card('out_of_scope_readonly')]))
  state = evaluateAlerts(state, snapshot([], [card()]))
  assert.equal(state.pendingUrgentAlert.count, 1)
  state = evaluateAlerts(state, snapshot([], [card('out_of_scope_readonly')]))
  assert.equal(state.pendingUrgentAlert, null)
  state = evaluateAlerts(state, snapshot([], [card()]))
  assert.equal(state.pendingUrgentAlert.count, 1)
  for (const nonActionable of [{ ...card(), availableActions: [] }, { ...card(), authorityStatus: 'Confirmed_Decision' }]) {
    assert.equal(evaluateAlerts({}, snapshot([], [nonActionable])).urgentCount, 0)
  }
})

test('edit gate delays only DOM repaint and applies latest render on blur/submit', () => {
  let renders = 0; let pending = false
  const gate = createRenderGate(() => ++renders, value => { pending = value })
  gate.request(isEditing({ tagName: 'textarea' }))
  assert.equal(pending, true); assert.equal(renders, 0)
  gate.flush(true); assert.equal(renders, 0)
  gate.request(true); gate.flush(false)
  assert.equal(renders, 1); assert.equal(pending, false)
  gate.request(true); gate.flush(); assert.equal(renders, 2)
})

const warnings = []; const commands = []
const vscodeMock = {
  workspace: { getConfiguration: () => ({ get: () => context.gatewayUrl }) },
  Uri: { file: path => path },
  window: { showWarningMessage: async (...args) => { warnings.push(args); return '立即查看' }, showInformationMessage() {} },
  commands: { executeCommand: async (...args) => commands.push(args) },
}
globalThis.__sidebarVscodeMock = vscodeMock
const hooks = registerHooks({
  resolve(specifier, ctx, next) { return specifier === 'vscode' ? { url: 'mock:vscode', shortCircuit: true } : next(specifier, ctx) },
  load(url, ctx, next) { return url === 'mock:vscode' ? { format: 'module', source: 'const v = globalThis.__sidebarVscodeMock; export const workspace=v.workspace, Uri=v.Uri, window=v.window, commands=v.commands, ViewColumn={Beside:2}, env={clipboard:{writeText:async text=>v.env?.clipboard.writeText(text)}};', shortCircuit: true } : next(url, ctx) },
})
const { CommunitySidebarProvider, deactivate } = await import('../extension.mjs')
hooks.deregister()
delete globalThis.__sidebarVscodeMock
function eventSlot() {
  const listeners = new Set()
  return { on(fn) { listeners.add(fn); return { dispose() { listeners.delete(fn) } } }, async fire(arg) { for (const fn of [...listeners]) await fn(arg) }, listeners }
}
async function hostHarness() {
  const messages = eventSlot(); const visibility = eventSlot(); const disposal = eventSlot()
  const posted = []; const requests = []; const timers = new Map(); const workspaceData = new Map()
  let response = { items: [] }; let failure = false; let timerSeq = 0
  const view = { visible: true, badge: undefined, show() {},
    webview: { asWebviewUri: uri => uri, postMessage: msg => posted.push(msg), onDidReceiveMessage: fn => messages.on(fn) },
    onDidChangeVisibility: fn => visibility.on(fn), onDidDispose: fn => disposal.on(fn) }
  const provider = new CommunitySidebarProvider({ secrets: { get: async () => 'test-pat', store: async () => {} },
    workspaceState: { get: (key, fallback) => workspaceData.get(key) ?? fallback, update: async (key, value) => workspaceData.set(key, value) } }, {
    fetchImpl: async (url, init) => { requests.push({ url, init }); if (failure) throw new Error('offline'); return { ok: true, json: async () => response } },
    pollIntervalMs: 37, setIntervalImpl: (fn, ms) => { assert.equal(ms, 37); timers.set(++timerSeq, fn); return timerSeq }, clearIntervalImpl: id => timers.delete(id),
  })
  await provider.resolveWebviewView(view)
  const sync = async (state, extra = {}) => messages.fire({ type: 'syncAlertState', ...context, viewerLogin: context.login, canViewMaintainerInbox: true, ...state, ...extra })
  return { provider, view, posted, requests, timers, messages, visibility, disposal, sync, setResponse: data => { response = data }, setFailure: value => { failure = value } }
}

test('real extension host: visible and collapsed share one presenter; badge, authenticated single endpoint and cleanup', async () => {
  warnings.length = 0; commands.length = 0
  const h = await hostHarness()
  const initial = evaluateAlerts({}, snapshot())
  await h.sync(initial)
  assert.equal(h.timers.size, 0)
  await h.provider.probe(); assert.equal(h.requests.length, 0)
  const delta = evaluateAlerts(initial, snapshot([notice('visible')]))
  await h.sync(delta)
  await h.sync(delta)
  assert.equal(warnings.length, 1)
  assert.equal(h.view.badge.value, 1)
  assert.ok(h.posted.some(msg => msg.type === 'navigateToAlert' && msg.targetId === 'visible'))
  h.view.visible = false; await h.visibility.fire()
  assert.equal(h.timers.size, 1)
  h.setFailure(true); await h.provider.probe(); assert.equal(warnings.length, 1)
  h.setFailure(false); h.setResponse({ notifications: [notice('hidden')], cards: [] })
  await h.provider.probe()
  assert.equal(warnings.length, 2)
  assert.match(h.requests.at(-1).url, /\/gateway\/api\/maintainer\/inbox$/)
  assert.equal(h.requests.at(-1).init.headers.Authorization, 'Bearer test-pat')
  assert.equal(h.requests.at(-1).init.headers['X-Community-Repo'], 'org/repo')
  h.view.visible = true; await h.visibility.fire()
  const shared = h.posted.filter(m => m.type === 'syncAlertStateFromHost').at(-1).alertState
  await h.sync(evaluateAlerts(shared, snapshot([notice('hidden')])))
  assert.equal(warnings.length, 2); assert.equal(h.timers.size, 0)
  await h.sync(evaluateAlerts({}, snapshot()), { repository: 'org/second', canViewMaintainerInbox: false })
  h.view.visible = false; await h.visibility.fire(); h.setResponse({ items: [] })
  const count = h.requests.length; await h.provider.probe()
  assert.equal(h.requests.length, count + 1)
  assert.match(h.requests.at(-1).url, /\/gateway\/api\/notifications$/)
  assert.equal(h.requests.at(-1).init.headers['X-Community-Repo'], 'org/second')
  await h.messages.fire({ type: 'clearAlertContext' })
  assert.equal(h.timers.size, 0); assert.equal(h.view.badge, undefined)
  await h.disposal.fire(); assert.equal(h.messages.listeners.size, 0)
  h.provider.dispose(); deactivate()
})

test('real extension host rejects a stale hidden request after repository switch or dispose', async () => {
  const h = await hostHarness()
  await h.sync(evaluateAlerts({}, snapshot()))
  h.view.visible = false; await h.visibility.fire()
  let release
  h.provider.fetchImpl = () => new Promise(resolve => { release = resolve })
  const oldProbe = h.provider.probe()
  await h.sync(evaluateAlerts({}, snapshot()), { repository: 'org/new' })
  release({ ok: true, json: async () => ({ notifications: [notice('obsolete')] }) })
  await oldProbe
  assert.equal(h.view.badge, undefined)
  deactivate()
  assert.equal(h.timers.size, 0)
  assert.equal(h.messages.listeners.size, 0)
})

// Execute the real browser controller with a minimal DOM boundary. No copied refresh logic.
function browserHarness(overrides = {}) {
  const elements = new Map(); const globalEvents = new Map(); const documentEvents = new Map(); const intervals = []
  function element(id) {
    if (!elements.has(id)) elements.set(id, { id, textContent: '', innerHTML: '', hidden: true, style: {}, className: '', dataset: {}, value: '', classList: { add() {}, remove() {}, toggle() {} }, appendChild() {},
      addEventListener(type, fn) { this[type] = fn }, querySelectorAll() { return [] }, querySelector() { return null } })
    return elements.get(id)
  }
  const document = { hidden: false, activeElement: null, getElementById: element, createElement: () => element(Symbol()), querySelectorAll: () => [],
    addEventListener: (name, fn) => documentEvents.set(name, fn), body: { classList: { toggle() {}, add() {} } } }
  const storage = new Map()
  const sandbox = { ...visualizer, document, URLSearchParams, console, setTimeout, clearTimeout, setInterval: fn => intervals.push(fn),
    location: { search: '?repo=org/old', origin: context.gatewayUrl }, localStorage: { getItem: key => storage.get(key), setItem: (key, val) => storage.set(key, val) },
    sessionStorage: { getItem: () => '', setItem() {} }, addEventListener: (name, fn) => globalEvents.set(name, fn),
    buildAlertScopeKey, countUnread: countUnreadNotifications, evaluateAlerts, isEditing, createRenderGate, mergeAlertState,
    fetch: async () => { throw new Error('not configured') }, ...overrides }
  const source = readFileSync(new URL('../media/app.mjs', import.meta.url), 'utf8').replace(/^import .*\n/gm, '')
    .replace('void bootstrapInitialAuth()', '').replace('startAutoRefreshLoop()\n', '')
    + '\n;globalThis.app = { state, refreshAll, bootstrapInitialAuth, startAutoRefreshLoop, loadThreadModal, handleActionError, receiptDisplay };'
  // Keep production binding and rendering; suppress only initial network bootstrap and timer start.
  vm.runInNewContext(source, sandbox)
  return { sandbox, elements, element, document, intervals, events: globalEvents, app: sandbox.app }
}

test('real app snapshots repository/token and invalidates all stale refresh responses on switch', async () => {
  const h = browserHarness(); const requests = []; let resolveWho
  h.app.state.token = 'old-token'
  h.sandbox.fetch = async (url, init) => {
    requests.push({ url, init })
    if (url.endsWith('/whoami')) return new Promise(resolve => { resolveWho = resolve })
    throw new Error('old subrequest must not start after switching')
  }
  const old = h.app.refreshAll()
  h.app.state.threadModal = { old: true }
  h.app.state.token = ''
  await h.element('repoSelect').change({ target: { value: 'org/new' } })
  assert.equal(h.app.state.threadModal, null)
  resolveWho({ ok: true, json: async () => ({ viewer: { capabilities: { canViewMaintainerInbox: true } } }) })
  assert.equal((await old).superseded, true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].init.headers['x-community-repo'], 'org/old')
  assert.equal(h.app.state.viewer, null)
})

test('real app polls during editing, updates alerts, defers tab DOM; failures reconnect quietly', async () => {
  const h = browserHarness(); const requests = []
  const viewer = { login: 'alice', repository: 'org/old', displayName: 'Alice', role: 'contributor', capabilities: { canViewMaintainerInbox: false } }
  let feed = []; let fail = false
  h.sandbox.fetch = async (url, init) => {
    requests.push({ url, init })
    if (fail) throw new Error('offline')
    const data = url.endsWith('/whoami') ? { viewer } : url.endsWith('/mcp') ? { result: { tools: [] } }
      : url.endsWith('/notifications') ? { items: feed } : {}
    return { ok: true, json: async () => data }
  }
  h.app.state.token = 'token'; h.app.state.activeTab = 'notices'
  await h.app.refreshAll()
  const before = h.element('sidebarBody').innerHTML
  h.document.activeElement = { tagName: 'TEXTAREA' }; feed = [notice('editing')]
  await h.app.refreshAll({ background: true })
  assert.equal(h.element('sidebarBody').innerHTML, before)
  assert.equal(h.element('pendingUpdates').hidden, false)
  assert.equal(h.element('urgentAlert').hidden, false)
  assert.ok(requests.every(r => r.init.headers['x-community-repo'] === 'org/old'))
  fail = true; await h.app.refreshAll({ background: true })
  assert.equal(h.element('reconnectStatus').hidden, false)
  assert.notEqual(h.element('toastBar').className, 'toast-bar visible error')
  fail = false; await h.app.refreshAll({ background: true })
  assert.equal(h.element('reconnectStatus').hidden, true)
  h.document.activeElement = null; await h.app.refreshAll()
  assert.notEqual(h.element('sidebarBody').innerHTML, before)
})

test('gateway serves the exact alert-engine module with JavaScript content type', async () => {
  const { createGatewayRequestHandler } = await import('../../../packages/mcp-gateway/src/http/gateway-http.ts')
  const handler = createGatewayRequestHandler({ service: { listRepositories: () => [] } })
  const req = Readable.from([]); req.url = '/alert-engine.mjs'; req.method = 'GET'; req.headers = { host: 'localhost' }
  let status; const headers = {}; let body = ''
  const res = { setHeader(k, v) { headers[k.toLowerCase()] = v }, writeHead(code, values) { status = code; for (const [k,v] of Object.entries(values ?? {})) headers[k.toLowerCase()] = v }, end(value) { body += value ?? '' } }
  await handler(req, res)
  assert.equal(status, 200)
  assert.match(headers['content-type'], /javascript/)
  assert.equal(body, readFileSync(new URL('../media/alert-engine.mjs', import.meta.url), 'utf8'))
})


test('real app clears failed new-repo loads, rejects stale thread detail and only refreshes explicit handled conflicts', async () => {
  const h = browserHarness()
  h.app.state.token = 'token'
  let release
  h.sandbox.fetch = () => new Promise(resolve => { release = resolve })
  const old = h.app.loadThreadModal('pr', 7)
  h.app.state.token = ''
  await h.element('repoSelect').change({ target: { value: 'org/new' } })
  release({ ok: true, json: async () => ({ comments: [{ text: 'old repo detail' }] }) })
  await old
  assert.equal(h.app.state.threadModal, null)
  let requests = 0
  h.sandbox.fetch = async () => { ++requests; throw new Error('new repo denied') }
  await h.app.refreshAll()
  assert.equal(h.app.state.viewer, null)
  assert.equal(h.app.state.notificationsFeed, null)
  assert.equal(h.element('sidebarBody').innerHTML, '')
  const before = requests
  await h.app.handleActionError(Object.assign(new Error('其他失败'), { code: 'OTHER_CONFLICT' }))
  assert.equal(requests, before)
  await h.app.handleActionError(Object.assign(new Error('已处理'), { code: 'DRAFT_ALREADY_HANDLED' }))
  assert.equal(requests, before + 1)
  const clean = h.app.receiptDisplay({ action: 'approve_draft', targetRef: 'PR#7 (draft_ev_7)', platformNote: '已通过 PolicyEngineBridge 执行 assign_reviewer 草稿 (draft_ev_7) 并同步至 SA 策略状态库。' })
  assert.equal(clean.target, 'PR#7')
  assert.doesNotMatch(JSON.stringify(clean), /draft_ev_|PolicyEngineBridge|approve_draft/)
})

// Reuse SuperAgent's existing dev dependency (works in both monorepo and standalone prototype layouts).
const superagentPkgUrl = existsSync(new URL('../../../superagent/package.json', import.meta.url))
  ? new URL('../../../superagent/package.json', import.meta.url)
  : new URL('../../package.json', import.meta.url)
const { JSDOM } = createRequire(superagentPkgUrl)('jsdom')
function domHarness({ hostState, savedState, twin, sidebarOnly } = {}) {
  const dom = new JSDOM(readFileSync(new URL('../media/index.html', import.meta.url), 'utf8'), {
    url: `${context.gatewayUrl}/?repo=org/repo`, runScripts: 'outside-only', pretendToBeVisual: true,
  })
  const { window } = dom
  const posted = []
  window.CSS = { escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`) }
  Object.assign(window, { ...visualizer, buildAlertScopeKey, buildWorkspaceAlertSnapshot, countUnread: countUnreadNotifications, evaluateAlerts, isEditing, createRenderGate, mergeAlertState,
    fetch: async () => { throw new Error('unexpected fetch') } })
  if (sidebarOnly) window.history.replaceState({}, '', '?embed=sidebar')
  if (twin) {
    window.__COMMUNITY_BOOTSTRAP__ = { ...twin, embedMode: 'twin-plugin', gatewayUrl: context.gatewayUrl }
    window.history.replaceState({}, '', '?contextId=15')
    Object.defineProperty(window, 'parent', { configurable: true, value: { postMessage: (msg, origin) => posted.push({ msg, origin }) } })
  }
  if (hostState) {
    window.__COMMUNITY_BOOTSTRAP__ = { gatewayUrl: context.gatewayUrl, alertScopes: { [buildAlertScopeKey(context)]: hostState } }
    window.acquireVsCodeApi = () => ({ getState: () => ({ alertScopes: { [buildAlertScopeKey(context)]: savedState } }), setState() {}, postMessage: msg => posted.push(msg) })
  }
  window.HTMLElement.prototype.scrollIntoView = function () { this.dataset.scrolled = 'true' }
  const source = readFileSync(new URL('../media/app.mjs', import.meta.url), 'utf8').replace(/^import .*\n/gm, '')
    .replace('void bootstrapInitialAuth()', '').replace('startAutoRefreshLoop()\n', '')
    + '\n;globalThis.app = {state, apiFetch, mcpRpcCall, renderActiveTab, renderGate, navigateToAlert, alertScopes, updateAlertState, openDecisionView, closeDecisionView, clearDecisionView, clearRepositoryView, refreshAll, loadThreadModal, closeThreadModal, renderTabs, updateRepoSelectLabels, syncLiveGatewayBanner};'
  vm.runInContext(source, dom.getInternalVMContext())
  Object.assign(window.app.state, { token: 'old-token', repo: context.repository, activeTab: 'precheck',
    viewer: { login: context.login, platform: context.platform, role: 'maintainer', capabilities: { canViewMaintainerInbox: true, canValidateRepoPolicyDraft: true } },
    policyHierarchy: { snapshot: {}, lSysRedlines: [], lOrgBaseline: { floorPlugins: [], allowedRosterRepos: [], symmetricCircuitGuardrails: [] },
      lRepoEffective: {}, currentRepoPolicyYaml: 'enabled: true' } })
  window.app.renderActiveTab()
  return { dom, window, document: window.document, app: window.app, posted }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 10))
const precheckResponse = { readyToSubmit: true, findings: [], collisions: [], codingAgentPromptHint: '完成', matchedVerification: { isDocOnlyExempt: false, requiredCiJobs: [], requiredHardwareLabels: [], mountedSpecs: [] } }

test('notification actions keep their layout before hover and wrap in narrow sidebars', () => {
  const h = domHarness()
  try {
    const stylesheet = h.document.createElement('style')
    stylesheet.textContent = readFileSync(new URL('../media/styles.css', import.meta.url), 'utf8')
    h.document.head.append(stylesheet)
    h.app.state.activeTab = 'notices'
    h.app.state.notificationsFeed = {
      items: Array.from({ length: 90 }, (_, i) => ({ ...notice('row-' + i, 'unread_dot', i + 1), severity: 'info', category: 'pr_review_feedback' })),
    }
    h.app.renderActiveTab()
    const button = h.document.querySelector('.inbox-row.tone-unread [data-open-decision="pr:42"]')
    assert.ok(button)
    const actions = h.window.getComputedStyle(button.closest('.inbox-actions'))
    assert.notEqual(actions.height, '0px')
    assert.notEqual(actions.opacity, '0')
    assert.notEqual(actions.overflow, 'hidden')
    assert.equal(actions.flexWrap, 'wrap')
  } finally {
    h.dom.window.close()
  }
})

test('F2 real DOM: edited input -> mousedown -> blur -> timer -> click submits unsaved values', async () => {
  const h = domHarness()
  try {
    const input = h.document.querySelector('#preTitle')
    const button = h.document.querySelector('#btnRunPrecheck')
    input.focus(); input.value = '尚未保存的标题'
    h.app.renderGate.request(true)
    button.dispatchEvent(new h.window.MouseEvent('mousedown', { bubbles: true }))
    button.focus() // jsdom emits blur/focusout before focusing the button.
    await tick()
    assert.equal(button.isConnected, true)
    assert.equal(h.document.querySelector('#preTitle').value, '尚未保存的标题')
    let payload; let release
    h.window.fetch = async (_url, init) => {
      payload = JSON.parse(init.body)
      return new Promise(resolve => { release = resolve })
    }
    button.click()
    h.app.renderGate.request(false) // A poll finishing while submit is in flight also waits.
    await tick()
    assert.equal(button.isConnected, true)
    assert.equal(payload.params.arguments.title, '尚未保存的标题')
    release({ ok: true, json: async () => ({ result: { structuredContent: precheckResponse } }) })
    await tick()
    assert.equal(h.app.state.precheckResult.readyToSubmit, true)
    assert.equal(h.document.querySelector('#pendingUpdates').hidden, true)
  } finally { h.dom.window.close() }
})

test('F3 real DOM: precheck/validation callbacks and errors cannot write after repo, token or sequence changes', async () => {
  for (const action of ['precheck', 'policy']) for (const changed of ['repo', 'token', 'authSwitchSeq']) for (const fail of [false, true]) {
    const h = domHarness()
    try {
      h.app.state.activeTab = action; h.app.renderActiveTab()
      const requests = []; let release; let reject
      h.window.fetch = (url, init) => {
        requests.push({ url, init })
        return new Promise((resolve, rejectPromise) => { release = resolve; reject = rejectPromise })
      }
      h.document.querySelector(action === 'precheck' ? '#btnRunPrecheck' : '#btnValidatePolicyYaml').click()
      assert.equal(requests.length, 1)
      assert.equal(requests[0].init.headers['x-community-repo'], context.repository)
      assert.equal(requests[0].init.headers.authorization, 'Bearer old-token')
      h.app.state[changed] = changed === 'authSwitchSeq' ? 1 : 'changed'
      const bodyBefore = h.document.querySelector('#sidebarBody').innerHTML
      const chatBefore = h.document.querySelector('#agentChatStream')?.innerHTML
      const wireBefore = h.document.querySelector('#mcpWireLog').innerHTML
      const toastBefore = h.document.querySelector('#toastBar').className
      if (fail) reject(new Error('旧仓请求失败'))
      else release({ ok: true, json: async () => action === 'precheck' ? { result: { structuredContent: precheckResponse } } : { valid: true, errors: [], warnings: [] } })
      await tick()
      assert.equal(h.app.state.precheckResult, null)
      assert.equal(h.app.state.policyValidationResult, null)
      assert.equal(h.document.querySelector('#sidebarBody').innerHTML, bodyBefore)
      assert.equal(h.document.querySelector('#agentChatStream')?.innerHTML, chatBefore)
      assert.equal(h.document.querySelector('#mcpWireLog').innerHTML, wireBefore)
      assert.equal(h.document.querySelector('#toastBar').className, toastBefore)
    } finally { h.dom.window.close() }
  }
})

test('F4 host round 3 survives stale webview round 1, then re-entry alerts at round 4', async () => {
  const h = await hostHarness()
  try {
    let initial = evaluateAlerts({}, snapshot())
    await h.sync(initial)
    const old = evaluateAlerts(initial, snapshot([], [card()]))
    await h.sync(old)
    h.view.visible = false; await h.visibility.fire()
    for (let round = 2; round <= 3; round++) {
      h.setResponse({ cards: [] }); await h.provider.probe()
      h.setResponse({ cards: [card()] }); await h.provider.probe()
    }
    const key = buildAlertScopeKey(context)
    const third = h.provider.alertScopes[key]
    assert.equal(third.cardEpochs.card7, 3)
    const warningCount = warnings.length
    await h.sync({ ...old, activeCardIds: [] })
    assert.equal(h.provider.alertScopes[key].revision, third.revision)
    assert.deepEqual(h.provider.alertScopes[key].activeCardIds, ['card7'])
    assert.equal(h.provider.alertScopes[key].cardEpochs.card7, 3)
    assert.equal(warnings.length, warningCount)
    h.setResponse({ cards: [] }); await h.provider.probe()
    h.setResponse({ cards: [card()] }); await h.provider.probe()
    assert.equal(h.provider.alertScopes[key].cardEpochs.card7, 4)
    assert.equal(warnings.length, warningCount + 1)
  } finally { h.provider.dispose() }
})

test('F4 real DOM: fresh host bootstrap wins over getState; visible page waits for host alignment', async () => {
  const key = buildAlertScopeKey(context)
  const third = { initialized: true, revision: 6, activeCardIds: ['card7'], cardEpochs: { card7: 3 }, seenUrgentIds: ['card:card7:actionable:3'] }
  const first = { initialized: true, revision: 2, activeCardIds: [], cardEpochs: { card7: 1 }, seenUrgentIds: [] }
  const h = domHarness({ hostState: third, savedState: first })
  try {
    assert.equal(h.app.alertScopes[key].cardEpochs.card7, 3)
    assert.deepEqual([...h.app.alertScopes[key].activeCardIds], ['card7'])
    h.document.dispatchEvent(new h.window.Event('visibilitychange'))
    assert.equal(h.posted.at(-1).type, 'requestAlertState')
    const count = h.posted.length
    h.app.updateAlertState()
    assert.equal(h.posted.length, count)
    // No fetch is needed for this assertion: hold the resume refresh at its first await.
    h.window.fetch = () => new Promise(() => {})
    h.window.dispatchEvent(new h.window.MessageEvent('message', { data: { type: 'syncAlertStateFromHost', scopeKey: key, alertState: { ...third, revision: 7, activeCardIds: [] } } }))
    h.app.state.maintainerInbox = { cards: [card()] }
    h.app.updateAlertState()
    const next = h.posted.at(-1)
    assert.equal(next.baseRevision, 7)
    assert.equal(next.cardEpochs.card7, 4)
    assert.ok(next.pendingUrgentAlert)
    h.window.dispatchEvent(new h.window.MessageEvent('message', { data: { type: 'syncAlertStateFromHost', scopeKey: key, alertState: first } }))
    assert.equal(h.app.alertScopes[key].revision, 7)
    assert.equal(h.app.alertScopes[key].cardEpochs.card7, 3)
  } finally { h.dom.window.close() }
})

test('H1 production-shaped PR appeal cards deduplicate with same-PR urgent notices', () => {
  for (const category of ['flood_anomaly_batch', 'root_cause_dedup']) {
    const appeal = { cardId: 'CARD-APPEAL-PR-7', category, priority: 'P0', stage: 'P0', title: '贡献者复议申诉：PR #7',
      targetNumbers: [7], goalTicketId: 'pr#7', routedMaintainers: ['alice'], pairedCoReviewers: [],
      authorityStatus: 'Hypothesis_Pending_Human_Decision', availableActions: ['grant_guard_override', 'preempt_takeover'] }
    for (const target of [{ goalTicketId: 'pr#7' }, { goalTicketId: undefined, targetKind: 'pr' }]) {
      const next = evaluateAlerts(evaluateAlerts({}, snapshot()), snapshot([notice('appeal')], [{ ...appeal, ...target }]))
      assert.equal(next.pendingUrgentAlert.count, 1)
      assert.equal(next.urgentCount, 1)
      assert.match(next.pendingUrgentAlert.summary, /PR #7.*贡献者复议申诉/)
      assert.doesNotMatch(next.pendingUrgentAlert.summary, /Issue/)
    }
  }
})

test('H2 real DOM: immediately view opens ancestor details before scrolling to read notice', () => {
  const h = domHarness()
  try {
    h.app.state.activeTab = 'notices'
    h.app.state.notificationsFeed = { items: [notice('unread'), notice('read')], acknowledgedIds: ['read'] }
    h.app.renderActiveTab()
    assert.equal(h.document.querySelector('details').open, false)
    let ancestorDetailsOpen = false
    h.window.HTMLElement.prototype.scrollIntoView = function () { ancestorDetailsOpen = this.closest('details').open }
    h.app.navigateToAlert({ targetTab: 'notices', targetId: 'read' })
    assert.equal(ancestorDetailsOpen, true)
    assert.equal(h.document.querySelector('[data-alert-id="read"]').classList.contains('alert-highlight'), true)
  } finally { h.dom.window.close() }
})

test('H2 real DOM: immediately view navigates to all-todos/all-notices rows and falls back to my-work for deduplicated contributor notices', () => {
  const h = domHarness()
  try {
    // 1. All-repos (__all__) mode: repo-prefixed targetId from buildWorkspaceAlertSnapshot jumps to exact row
    h.app.state.multiRepo = true
    h.app.state.repo = '__all__'
    h.app.state.activeTab = 'all-notices'
    h.app.state.workspaceSummary = {
      viewerLogin: 'alice',
      viewerDisplayName: 'Alice',
      totals: { repositoriesCount: 1, pendingDecisions: 1, openContributorItems: 0, unreadNotifications: 1, urgentNotifications: 1 },
      repositories: [{ repository: 'org/repo-a', platform: 'gitcode', role: 'maintainer', pendingDecisions: 1, openContributorItems: 0, unreadNotifications: 1, urgentNotifications: 1 }],
      pendingItems: [{ repository: 'org/repo-a', platform: 'gitcode', kind: 'decision_card', id: 'c7', priority: 'P0', title: 'A仓PR7待审', targetKind: 'pr', targetNumbers: [7], scopeAccess: 'authorized' }],
      notifications: [{ repository: 'org/repo-a', platform: 'gitcode', notificationId: 'n9', deliveryLevel: 'urgent_popup', targetKind: 'issue', targetNumber: 9, title: 'A仓紧急知会', summary: '需要立即处理', timestamp: '2026-12-17T10:00:00Z' }],
      acknowledgedByRepo: {},
    }
    h.app.navigateToAlert({ targetTab: 'all-todos', targetId: 'org/repo-a:c7', targetKind: 'pr', targetNumber: 7, targetRepository: 'org/repo-a' })
    assert.equal(h.app.state.activeTab, 'all-todos')
    assert.equal(h.document.querySelector('[data-alert-id="org/repo-a:c7"]')?.classList.contains('alert-highlight'), true)

    h.app.navigateToAlert({ targetTab: 'all-notices', targetId: 'org/repo-a:n9', targetKind: 'issue', targetNumber: 9, targetRepository: 'org/repo-a' })
    assert.equal(h.app.state.activeTab, 'all-notices')
    assert.equal(h.document.querySelector('[data-alert-id="n9"]')?.classList.contains('alert-highlight'), true)

    // 2. Single-repo contributor mode: urgent notice deduplicated by active Todo falls back from notices -> my-work
    h.app.state.repo = 'org/repo-a'
    h.app.state.viewer = { login: 'contrib', displayName: 'Contrib', role: 'contributor', capabilities: { canViewMaintainerInbox: false } }
    h.app.state.contributorOverview = {
      repository: 'org/repo-a',
      viewer: { login: 'contrib', displayName: 'Contrib' },
      items: [{
        kind: 'issue', number: 42, title: '文档待整改', state: 'open', stage: 'I1', needsContributorAction: true,
        statusSummary: '规范检查未通过', waitingReason: '缺少文档链接', nextContributorAction: '补齐后更新',
        pendingApproverRoles: [], missingVerificationReceipts: [],
        remediationAction: { action: 'fix_issue_template', platform: 'gitcode', repository: 'org/repo-a', kind: 'issue', number: 42 },
      }],
    }
    h.app.state.notificationsFeed = {
      repository: 'org/repo-a',
      items: [{ notificationId: 'n-dedup-42', deliveryLevel: 'urgent_popup', category: 'check_remediation_required', targetKind: 'issue', targetNumber: 42, title: 'Issue #42 待整改', summary: '缺少文档链接', timestamp: '2026-12-17T10:01:00Z' }],
      acknowledgedIds: [],
    }
    h.app.navigateToAlert({ targetTab: 'notices', targetId: 'n-dedup-42', targetKind: 'issue', targetNumber: 42, targetRepository: 'org/repo-a' })
    assert.equal(h.app.state.activeTab, 'my-work')
    assert.equal(h.document.querySelector('[data-alert-target="issue:42"]')?.classList.contains('alert-highlight'), true)
  } finally { h.dom.window.close() }
})

test('all-repos (__all__) alerts exclude silent notices, scope dedup per repo, and poll workspace/summary when collapsed', async () => {
  const summary1 = {
    viewerLogin: 'alice',
    viewerDisplayName: 'Alice',
    totals: { repositoriesCount: 2, pendingDecisions: 0, unreadNotifications: 0, urgentNotifications: 0 },
    repositories: [{ repository: 'org/repo-a', role: 'maintainer' }, { repository: 'org/repo-b', role: 'maintainer' }],
    pendingItems: [],
    notifications: [{ repository: 'org/repo-a', notificationId: 'self-audit', deliveryLevel: 'silent', targetKind: 'pr', targetNumber: 1, title: '本人同步记录' }],
    acknowledgedByRepo: {},
  }
  const summary2 = {
    ...summary1,
    pendingItems: [
      { repository: 'org/repo-a', kind: 'decision_card', id: 'c7', priority: 'P0', title: 'A仓PR7待审', targetKind: 'pr', targetNumbers: [7], scopeAccess: 'authorized' },
      { repository: 'org/repo-b', kind: 'decision_card', id: 'c7', priority: 'P0', title: 'B仓PR7待审', targetKind: 'pr', targetNumbers: [7], scopeAccess: 'authorized' },
    ],
    notifications: [
      ...summary1.notifications,
      { repository: 'org/repo-a', notificationId: 'n1', deliveryLevel: 'unread_dot', targetKind: 'issue', targetNumber: 2, title: 'A仓普通知会' },
      { repository: 'org/repo-b', notificationId: 'n2', deliveryLevel: 'urgent_popup', targetKind: 'pr', targetNumber: 9, title: 'B仓紧急冲突' },
    ],
  }
  const base = evaluateAlerts({}, buildWorkspaceAlertSnapshot(summary1))
  assert.equal(base.unreadCount, 0)
  assert.equal(base.pendingUrgentAlert, null)
  const delta = evaluateAlerts(base, buildWorkspaceAlertSnapshot(summary2))
  // Silent self-audit notice is excluded; 2 non-silent unread notices remain; PR #7 in repo-a & repo-b do NOT collide.
  assert.equal(delta.unreadCount, 2)
  assert.equal(delta.urgentCount, 3)
  assert.equal(delta.pendingUrgentAlert.count, 3)
  assert.equal(delta.pendingUrgentAlert.targetTab, 'all-todos')
  assert.match(delta.pendingUrgentAlert.summary, /全部仓库 有 3 项重要提醒/)

  // Collapsed IDE extension host probes /gateway/api/workspace/summary without X-Community-Repo
  warnings.length = 0
  const h = await hostHarness()
  await h.sync(base, { repository: '__all__', platform: 'all' })
  h.view.visible = false; await h.visibility.fire()
  h.setResponse(summary2)
  await h.provider.probe()
  assert.match(h.requests.at(-1).url, /\/gateway\/api\/workspace\/summary$/)
  assert.equal(h.requests.at(-1).init.headers['X-Community-Repo'], undefined)
  assert.equal(h.view.badge.value, 2)
  assert.equal(warnings.length, 1)
  await h.disposal.fire()
})

test('all-repos (__all__) background poll failure keeps view intact and shows reconnect status instead of clearing DOM', async () => {
  const h = domHarness({ hostState: {}, savedState: {} })
  try {
    h.app.state.multiRepo = true
    h.app.state.repo = '__all__'
    h.app.state.repositories = [{ repository: 'org/repo-a', platform: 'gitcode' }, { repository: 'org/repo-b', platform: 'gitcode' }]
    h.app.state.token = 'test-pat'
    const ws = {
      viewerLogin: 'alice',
      viewerDisplayName: 'Alice',
      totals: { repositoriesCount: 2, pendingDecisions: 1, openContributorItems: 0, unreadNotifications: 1, urgentNotifications: 0 },
      repositories: [
        { repository: 'org/repo-a', role: 'maintainer', pendingDecisions: 1, openContributorItems: 0, unreadNotifications: 1, urgentNotifications: 0 },
        { repository: 'org/repo-b', role: 'maintainer', pendingDecisions: 0, openContributorItems: 0, unreadNotifications: 0, urgentNotifications: 0 },
      ],
      pendingItems: [{ repository: 'org/repo-a', kind: 'decision_card', id: 'c1', priority: 'P1', title: '跨仓审批1', summary: '待决', targetKind: 'pr', targetNumbers: [1], scopeAccess: 'authorized' }],
      notifications: [
        { repository: 'org/repo-a', notificationId: 'silent1', deliveryLevel: 'silent', category: 'governance_sync', audienceReason: '本人记录', title: '静默审计', summary: '不计入未读' },
        { repository: 'org/repo-a', notificationId: 'dot1', deliveryLevel: 'unread_dot', category: 'assigned_to_me', audienceReason: '指派给你', title: '普通知会', summary: '计入未读' },
      ],
      acknowledgedByRepo: {},
    }
    let fail = false
    h.window.fetch = async (url) => {
      if (fail) throw new Error('network hiccup')
      if (String(url).includes('/workspace/summary')) return { ok: true, json: async () => ws }
      return { ok: true, json: async () => ({ personas: [] }) }
    }
    await h.app.refreshAll()
    assert.equal(h.app.state.viewer.isAllReposView, true)
    assert.match(h.document.getElementById('sidebarBody').textContent, /跨仓审批1/)
    assert.ok(h.posted.some(m => m.type === 'syncAlertState' && m.repository === '__all__' && m.unreadCount === 1))

    // Transient background poll failure must NOT clear the __all__ view!
    fail = true
    await h.app.refreshAll({ background: true })
    assert.ok(h.app.state.viewer, 'viewer must survive transient background failure in __all__ mode')
    assert.match(h.document.getElementById('sidebarBody').textContent, /跨仓审批1/)
    assert.equal(h.document.getElementById('reconnectStatus').hidden, false)
  } finally { h.dom.window.close() }
})

test('theme toggle cycles light -> dark -> system, persists the choice, and follows the IDE theme in system mode', async () => {
  const h = domHarness({ hostState: {}, savedState: {} })
  try {
    const root = h.document.documentElement
    const btn = h.document.getElementById('btnThemeToggle')
    assert.equal(root.getAttribute('data-theme-mode'), 'system')
    assert.equal(root.getAttribute('data-theme'), 'dark')
    assert.match(btn.title, /跟随系统/)

    // "System" inside an IDE webview follows the IDE body class, including live theme switches.
    h.document.body.classList.add('vscode-light')
    await tick()
    assert.equal(root.getAttribute('data-theme'), 'light')
    assert.equal(root.getAttribute('data-ide-theme'), '1')

    btn.click()
    assert.equal(root.getAttribute('data-theme-mode'), 'light')
    assert.equal(root.getAttribute('data-theme'), 'light')
    assert.equal(root.hasAttribute('data-ide-theme'), false)
    assert.match(btn.title, /浅色/)
    btn.click()
    assert.equal(root.getAttribute('data-theme-mode'), 'dark')
    assert.equal(root.getAttribute('data-theme'), 'dark')
    // Explicit dark ignores the light IDE theme.
    h.document.body.classList.replace('vscode-light', 'vscode-high-contrast-light')
    await tick()
    assert.equal(root.getAttribute('data-theme'), 'dark')
    btn.click()
    assert.equal(root.getAttribute('data-theme-mode'), 'system')
    assert.equal(root.getAttribute('data-theme'), 'light')
    assert.deepEqual(h.posted.filter(m => m.type === 'saveThemeMode').map(m => m.mode), ['light', 'dark', 'system'])
    assert.equal(h.window.localStorage.getItem('communityCollabTheme'), 'system')
  } finally { h.dom.window.close() }
})

test('extension host injects the saved theme mode and persists valid theme changes only', async () => {
  const h = await hostHarness()
  assert.match(h.view.webview.html, /"themeMode":"system"/)
  await h.messages.fire({ type: 'saveThemeMode', mode: 'light' })
  await h.messages.fire({ type: 'saveThemeMode', mode: 'neon' })
  assert.equal(h.provider.themeStore().get('communityCollab.themeMode'), 'light')
  await h.disposal.fire()
})

function workItem(number, extra = {}) {
  return { kind: 'pr', number, state: 'open', title: `work-${number}`, stage: 'P3', statusSummary: '等待推进', waitingReason: '等待评审', nextContributorAction: '查看动态', pendingApproverRoles: [], missingVerificationReceipts: [], ...extra }
}
function decisionCard(id, extra = {}) {
  return { cardId: id, category: 'held_draft', title: `card-${id}`, stage: 'P3', summary: '', priority: 'P1', authorityStatus: 'Hypothesis_Pending_Human_Decision', targetNumbers: [7], availableActions: ['approve_draft'], routedMaintainers: [], pairedCoReviewers: [], signals: [], savedDownstreamRuns: 0, savedNpuJobs: 0,
    heldDraft: { actionId: id, isPull: true, kind: 'post_comment', proposedBody: '原始草稿' }, ...extra }
}
function setInbox(h, cards) {
  h.app.state.activeTab = 'inbox'
  h.app.state.maintainerInbox = { viewer: h.app.state.viewer, repository: 'org/repo', cards, attentionQuota: { fallbackMaintainers: [] }, activeTakeovers: [], recentAuditReceipts: [] }
}
function setWork(h, items) {
  h.app.state.activeTab = 'my-work'
  h.app.state.contributorOverview = { viewer: h.app.state.viewer, repository: 'org/repo', items }
}

test('P2-5 real DOM: all three thread entry points anchor inline, toggle and move between distinct cards', async () => {
  const h = domHarness()
  try {
    h.window.fetch = async () => ({ ok: true, json: async () => ({ comments: [{ id: 1, actor: 'reviewer', text: '评论内容' }] }) })
    for (const view of ['work', 'notice', 'inbox']) {
      h.app.state.threadModal = null
      if (view === 'work') setWork(h, [
        workItem(7, { statusSummary: '前置规范检查未通过（待整改补充）' }),
        workItem(8, { statusSummary: '前置规范检查未通过（待整改补充）' }),
      ])
      if (view === 'inbox') setInbox(h, [decisionCard('a'), decisionCard('b')])
      if (view === 'notice') {
        h.app.state.activeTab = 'notices'
        h.app.state.notificationsFeed = { items: ['a', 'b'].map(id => ({ ...notice(id, 'unread_dot'), severity: 'info', category: 'pr_review_feedback', timestamp: '2026-12-10T10:00:00Z' })) }
      }
      h.app.renderActiveTab()
      const selector = view === 'work' ? '[data-contrib-open-origin]' : view === 'notice' ? '[data-notice-open-origin]' : '[data-open-origin]'
      const links = () => h.document.querySelectorAll(selector)
      assert.equal(links().length, 2, view)
      assert.equal(links()[0].textContent.trim(), '查看原帖', view)
      assert.equal(links()[0].getAttribute('target'), '_blank', view)
      assert.match(links()[0].getAttribute('href') || '', /^https:\/\/gitcode\.com\/.+\/(?:issues|pulls)\/\d+$/, view)
    }
  } finally { h.dom.window.close() }
})

test('P2-5 real DOM: terminal details stay open across redraws and show closed/merged item comments', async () => {
  const h = domHarness()
  try {
    for (const terminalState of ['closed', 'merged']) {
      h.app.state.threadModal = null
      setWork(h, [workItem(7, { state: terminalState })])
      h.app.renderActiveTab()
      const details = () => h.document.querySelector('#sidebarBody details.compact-details')
      details().open = true
      h.app.renderActiveTab()
      assert.equal(details().open, true, 'manual expansion survives redraw')
      let complete
      h.window.fetch = () => new Promise(resolve => { complete = resolve })
      const originLink = h.document.querySelector('[data-contrib-open-origin="pr:7"]')
      assert.ok(originLink, 'closed/merged card renders 查看原帖 direct link')
      assert.equal(originLink.textContent.trim(), '查看原帖')
      assert.match(originLink.getAttribute('href') || '', /\/pulls\/7$/)
      void h.app.loadThreadModal('pr', 7, 'pr:7')
      assert.equal(details().open, true, 'loading keeps the terminal list open')
      // The active thread must also reopen its parent if it was collapsed during loading.
      details().open = false
      complete({ ok: true, json: async () => ({ comments: [{ actor: 'reviewer', text: `${terminalState} 评论内容` }] }) })
      await tick()
      const panel = h.document.querySelector('.thread-panel')
      assert.equal(panel.closest('details').open, true)
      assert.equal(panel.closest('details:not([open]), [hidden]'), null)
      assert.match(panel.textContent, new RegExp(`${terminalState} 评论内容`))
    }
  } finally { h.dom.window.close() }
})

test('P2-5 real DOM: A-to-B out-of-order, close, tab switch and repository switch discard stale comments', async () => {
  const h = domHarness()
  try {
    setWork(h, [
      workItem(7, { statusSummary: '前置规范检查未通过（待整改补充）' }),
      workItem(8, { statusSummary: '前置规范检查未通过（待整改补充）' }),
    ])
    const requests = []
    h.window.fetch = () => new Promise(resolve => requests.push(resolve))
    const complete = (index, text) => requests[index]({ ok: true, json: async () => ({ comments: [{ actor: 'reviewer', text }] }) })
    const a = h.app.loadThreadModal('pr', 7, 'pr:7')
    const b = h.app.loadThreadModal('pr', 8, 'pr:8')
    complete(1, 'B comment'); await b; complete(0, 'A stale'); await a
    assert.match(h.document.querySelector('.thread-panel').textContent, /B comment/)
    assert.doesNotMatch(h.document.body.textContent, /A stale/)
    const c = h.app.loadThreadModal('pr', 7, 'pr:7'); h.app.closeThreadModal(); complete(2, 'closed stale'); await c
    assert.equal(h.app.state.threadModal, null)
    const d = h.app.loadThreadModal('pr', 7, 'pr:7'); h.app.state.activeTab = 'notices'; h.app.renderActiveTab(); complete(3, 'tab stale'); await d
    assert.equal(h.document.querySelector('.thread-panel'), null)
    h.app.state.activeTab = 'my-work'
    const e = h.app.loadThreadModal('pr', 7, 'pr:7'); h.app.state.repo = 'org/new'; h.app.clearRepositoryView(); complete(4, 'repo stale'); await e
    assert.equal(h.app.state.threadModal, null)
  } finally { h.dom.window.close() }
})

test('P1-2/P1-4/P2-7 real DOM: three review tones, verification warnings and terminal colors/counts agree', () => {
  const h = domHarness()
  try {
    const feedback = verdict => ({ verdict, verdictLabel: verdict, reviewers: ['alice'], findingCount: 1, findings: [{ reviewer: 'alice', excerpt: '说明' }] })
    setWork(h, [workItem(1, { prReviewFeedback: { ...feedback('commented'), summary: '可另行跟踪', findings: [
      { category: 'Maintainability', path: 'docs/指南.md', line: 73, reviewer: 'alice', excerpt: '可另行跟踪' },
    ] }, waitingReason: '已收到评审评论：可另行跟踪', statusSummary: '收到 PR 评审意见（已评论）' }), workItem(2, { prReviewFeedback: feedback('approved') }), workItem(3, { prReviewFeedback: feedback('changes_requested') }),
      ...['out_of_scope', 'invalid', 'needs_info'].map((verdict, i) => workItem(i + 4, { issueVerification: { verdict }, statusSummary: '待核对归属' })),
      workItem(7, { state: 'closed', issueVerification: { verdict: 'invalid' }, statusSummary: '已关闭' }), workItem(8, { state: 'merged', statusSummary: '已合入目标分支' })])
    h.app.renderActiveTab()
    const cards = [...h.document.querySelectorAll('article')]
    // FYI-only open items (PR #1 commented, PR #2 approved) belong in 动态知会 and must not appear in 待办追踪.
    assert.equal(h.document.querySelector('[data-fyi-open-items]'), null)
    assert.equal(cards.length, 6)
    const cardByPr = num => cards.find(c => c.textContent.includes(`PR #${num}`))
    assert.equal(cardByPr(1), undefined)
    assert.equal(cardByPr(2), undefined)
    for (const num of [3, 4, 5, 6]) assert.match(cardByPr(num).getAttribute('style'), /240,136,62/)
    assert.match(h.document.querySelector('#sidebarBody').textContent, /你有 4 项待处理/)
    assert.match(cardByPr(7).innerHTML, /var\(--ca-blue\)/)
    assert.match(cardByPr(8).innerHTML, /var\(--ca-green\)/)
  } finally { h.dom.window.close() }
})

for (const action of ['submit-review', 'approve-draft', 'discard-draft', 'card-action']) {
  test(`P2-8 real DOM: ${action} survives polling, blocks sibling/double clicks and restores edits after failure`, async () => {
    const h = domHarness()
    try {
      const c = decisionCard('pending')
      if (action === 'submit-review') c.heldDraft.structuredReview = {
        metadata: { actionId: 'pending' },
        target: { kind: 'pr', number: 7 },
        step: { stepId: 'pr-check', label: 'PR 检查' },
        analysis: { programVerdictLabel: '通过', evidence: [], actionSummary: '更新标签' },
        decisionForm: { defaultOutcome: 'publish', options: [{ value: 'publish', label: '确认通过', description: '执行' }], editableFields: [{ key: 'editedBody', label: '正文', type: 'textarea', value: '原始草稿' }] },
      }
      if (action === 'card-action') { delete c.heldDraft; c.availableActions = ['confirm_dedup_decision'] }
      setInbox(h, [c]); h.app.renderActiveTab()
      const textarea = h.document.querySelector('textarea')
      if (textarea) textarea.value = '保留我的修改'
      let reject; let calls = 0
      h.window.fetch = async () => { calls++; return new Promise((_resolve, r) => { reject = r }) }
      const btn = h.document.querySelector(`[data-${action}]`)
      assert.ok(btn, action)
      btn.click(); btn.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true })); await tick()
      assert.equal(calls, 1)
      assert.equal(h.app.state.pendingActions.size, 1)
      h.app.renderActiveTab() // Same render used by the periodic refresh.
      const cardNode = h.document.querySelector('article')
      assert.ok(cardNode.classList.contains('action-pending'))
      assert.ok([...cardNode.querySelectorAll('button')].every(b => b.disabled))
      assert.equal(h.document.querySelector(`[data-${action}]`).textContent, '执行中...')
      if (textarea) assert.equal(h.document.querySelector('textarea').value, '保留我的修改')
      h.document.querySelector(`[data-${action}]`).dispatchEvent(new h.window.MouseEvent('click', { bubbles: true })); await tick()
      assert.equal(calls, 1)
      reject(new Error('回写失败')); await tick()
      assert.equal(h.app.state.pendingActions.size, 0)
      assert.equal(cardNode.classList.contains('action-pending'), false)
      assert.equal(h.document.querySelector(`[data-${action}]`).disabled, false)
      if (textarea) assert.equal(h.document.querySelector('textarea').value, '保留我的修改')
      // The key is scoped to the repository, so a pending old-repo card cannot disable another repo.
      h.app.state.pendingActions.add('other/repo::pending'); h.app.renderActiveTab()
      assert.equal(h.document.querySelector(`[data-${action}]`).disabled, false)
      let writes = 0
      const viewer = { ...h.app.state.viewer, repository: context.repository }
      const inbox = h.app.state.maintainerInbox
      h.window.fetch = async (url, init) => {
        if (init?.method === 'POST' && !url.endsWith('/mcp')) { writes++; return { ok: true, json: async () => ({ receipt: { platformNote: '执行成功' } }) } }
        const data = url.endsWith('/whoami') ? { viewer } : url.endsWith('/inbox') ? inbox : url.endsWith('/mcp') ? { result: { tools: [] } } : url.endsWith('/overview') ? { items: [] } : {}
        return { ok: true, json: async () => data }
      }
      h.document.querySelector(`[data-${action}]`).click(); await tick(); await tick()
      assert.equal(writes, 1)
      assert.equal(h.app.state.pendingActions.has('org/repo::pending'), false)
      assert.equal(h.document.querySelector(`[data-${action}]`).disabled, false)
      assert.doesNotMatch(h.document.querySelector(`[data-${action}]`).textContent, /执行中/)
    } finally { h.dom.window.close() }
  })
}

test('P2-10 real DOM: all-repo topbar and tab use complete totals, independent of truncated pending items', () => {
  const h = domHarness()
  try {
    Object.assign(h.app.state, { multiRepo: true, repo: '__all__', activeTab: 'all-todos', repositories: [{ repository: 'org/repo' }], workspaceSummary: { repositories: [], pendingItems: [{ id: 'only-one' }], totals: { pendingDecisions: 3, openContributorItems: 8, actionNeededContributorItems: 2 } } })
    h.app.updateRepoSelectLabels(); h.app.renderTabs()
    assert.match(h.document.querySelector('#repoSelect').textContent, /全部仓库 · 待办 11/)
    assert.match(h.document.querySelector('[data-tab="all-todos"]').textContent, /待办\s*11/)
  } finally { h.dom.window.close() }
})

test('L1 + L2 real DOM: maintainer decision card displays author profile badge, L2 trust verdict/signals and L2 triage advice', () => {
  const h = domHarness()
  try {
    h.app.state.activeTab = 'inbox'
    h.app.state.maintainerInbox = {
      viewer: { login: 'east_yang', role: 'maintainer', capabilities: { canViewMaintainerInbox: true } },
      attentionQuota: { condensedActionableCards: 1, assignedToMeCount: 1, repoPoolCount: 0, outOfScopeCount: 0, maxPendingPerMaintainer: 5, currentPendingForViewer: 1, quotaSaturated: false, fallbackMaintainers: [], rawIncomingLastHour: 1, attentionReductionRatio: '1 → 1' },
      cards: [{
        cardId: 'card-l2', category: 'held_draft', priority: 'P1', stage: 'P3',
        title: 'PR 评审 → PR #77', summary: '待审', targetNumbers: [77],
        routedMaintainers: ['east_yang'], pairedCoReviewers: [],
        authorityStatus: 'Hypothesis_Pending_Human_Decision', scopeAccess: 'authorized', routingBucket: 'assigned_to_me',
        rawEventsCondensed: 1, savedDownstreamRuns: 1, savedNpuJobs: 1, availableActions: ['approve_draft'],
        authorProfile: {
          login: 'zhangyujia77', trustTier: 'newcomer', prsMerged: 0, prsOpened: 1, issuesOpened: 1,
          recentRiskHits: { duplicates: 0, checkFailures: 0, guardHits: 0 },
          guidanceBadge: 'cold_start_newcomer', guidanceText: '首次/冷启动贡献者，建议温和引导', source: 'sa_corpus_plus_cann_l2',
        },
        cannTrustAdvisory: {
          pluginId: 'dsh-community-contributor-trust-gate', pluginVersion: '0.2.1',
          authority: 'Hypothesis', egressMode: 'shadow', verdict: 'admit',
          queuePriority: 'normal', compileGateRecommendation: 'standard_queue', reviewDepthPolicy: 'determined_by_change_impact_only',
          contributorArchetype: 'cold_start_newcomer', coldStartProtected: true, triggeredSignals: [],
        },
        cannTriageAdvisory: {
          pluginId: 'dsh-community-maintainer-triage', pluginVersion: '0.6.1',
          authority: 'Hypothesis', egressMode: 'shadow', rosterCommitSha: null,
          recommendedPrimary: [
            { handle: 'east_yang', tier: 'A', role: 'maintainer', mentorPaired: false, rationale: '核心维护者' },
            { handle: 'qianzehong', tier: 'C', role: 'committer', mentorPaired: false, rationale: '过载' },
            { handle: 'TaoAnqi', tier: 'B', role: 'candidate_committer', mentorPaired: false, rationale: '非正式' },
          ],
          coReviewers: [{ handle: 'TaoAnqi', mentor: 'east_yang', nonBinding: true, expiresAt: '2027-02-15' }],
          avoidedOverloaded: ['qianzehong'], executiveSummary: '推荐 @east_yang 主审',
        },
      }],
      notifications: [], acknowledgedNotificationIds: [], activeTakeovers: [], recentAuditReceipts: [],
    }
    h.app.renderActiveTab()
    const reviewCard = h.document.querySelector('[data-alert-id="card-l2"]')
    assert.ok(reviewCard)
    assert.equal(reviewCard.querySelector('[data-profile-card], [data-triage-card], [data-profile-advisory], [data-triage-advisory]'), null)
    assert.doesNotMatch(reviewCard.textContent, /开发者画像参考|L2 维护者分诊建议/)
    const card = h.app.state.maintainerInbox.cards[0]
    const advisoryView = {
      visibility: 'maintainer_full', kind: 'pr', number: 77, title: 'PR 评审', stage: 'P3', repository: 'org/repo',
      swimlanes: [], nextActions: [], truncated: false,
      evaluations: [
        { id: 'trust', title: '贡献者可信画像', axes: [], authorProfile: card.authorProfile, pluginVersion: card.cannTrustAdvisory.pluginVersion, verdict: card.cannTrustAdvisory.verdict, queuePriority: card.cannTrustAdvisory.queuePriority, compileGateRecommendation: card.cannTrustAdvisory.compileGateRecommendation, reviewDepthPolicy: card.cannTrustAdvisory.reviewDepthPolicy, coldStartProtected: card.cannTrustAdvisory.coldStartProtected, signals: [] },
        { id: 'triage', title: '维护者分诊推荐', axes: [], pluginVersion: card.cannTriageAdvisory.pluginVersion, candidates: card.cannTriageAdvisory.recommendedPrimary, coReviewers: card.cannTriageAdvisory.coReviewers, avoidedOverloaded: card.cannTriageAdvisory.avoidedOverloaded },
      ],
    }
    // Swimlanes tab must stay uncluttered; profile & triage advisories live inside their respective evaluation tabs.
    h.document.getElementById('decisionStage').innerHTML = visualizer.renderDecisionViewHtml(advisoryView)
    assert.equal(h.document.querySelector('[data-profile-advisory]'), null)
    assert.equal(h.document.querySelector('[data-triage-advisory]'), null)
    h.document.getElementById('decisionStage').innerHTML = visualizer.renderDecisionViewHtml(advisoryView, { tab: 'evaluation', evaluation: 'trust' })
    const profBox = h.document.querySelector('[data-profile-advisory]')
    assert.ok(profBox, 'profile reference belongs in the 贡献者可信画像 evaluation view')
    assert.match(profBox.textContent, /开发者画像参考/)
    assert.match(profBox.textContent, /新人冷启动保护/)
    assert.match(profBox.textContent, /L2 建议放行 \(ADMIT\)/)
    assert.match(profBox.textContent, /检视深度仅由改动影响决定/)
    assert.match(profBox.textContent, /冷启动 N\/A/)
    h.document.getElementById('decisionStage').innerHTML = visualizer.renderDecisionViewHtml(advisoryView, { tab: 'evaluation', evaluation: 'triage' })
    const triageBox = h.document.querySelector('[data-triage-advisory]')
    assert.ok(triageBox, 'triage advice belongs in the 维护者分诊推荐 evaluation view')
    assert.match(triageBox.textContent, /L2 维护者分诊建议/)
    assert.match(triageBox.textContent, /@east_yang/)
    assert.match(triageBox.textContent, /@TaoAnqi/)
    assert.match(triageBox.textContent, /建议避让过载人员：@qianzehong/)
    assert.doesNotMatch(triageBox.querySelector('[data-primary-reviewers]').textContent, /qianzehong|TaoAnqi/)
    card.cannTriageAdvisory.recommendedPrimary.shift()
    advisoryView.evaluations[1].candidates = card.cannTriageAdvisory.recommendedPrimary
    h.document.getElementById('decisionStage').innerHTML = visualizer.renderDecisionViewHtml(advisoryView, { tab: 'evaluation', evaluation: 'triage' })
    assert.match(h.document.querySelector('[data-primary-reviewers]').textContent, /无合适的主审推荐/)
    const publicHtml = visualizer.renderDecisionViewHtml({ ...advisoryView, visibility: 'contributor_public' }, { tab: 'evaluation', evaluation: 'trust' })
    assert.doesNotMatch(publicHtml, /开发者画像参考|L2 维护者分诊建议|authorProfile/)
  } finally { h.dom.window.close() }
})

function decisionFixture(number = 7) {
  const axes = [
    ['D1_identity_clarity', '身份清晰度'],
    ['D2_participation_attitude', '参与态度'],
    ['D3_delivery_quality', '交付质量'],
    ['D4_community_recognition', '社区认可度'],
  ].map(([key, label], i) => ({ key, label, score: i === 0 ? null : 60 + i, isNa: i === 0, evidence: `真实维度依据 ${i}` }))
  return { repository: context.repository, kind: 'pr', number, title: '实际事项', stage: 'P3', visibility: 'maintainer_full', truncated: false,
    swimlanes: Array.from({ length: 5 }, (_, i) => ({ id: `lane-${i}`, title: `阶段 ${i}`, subtitle: '仓库协作', cards: [{ id: `card-${i}`, title: '检查插件', status: i === 0 ? 'pending_approval' : 'unknown', authority: 'Hypothesis', egressMode: 'shadow', level: 'plugin', summary: '真实执行记录', evidence: [] }] })),
    evaluations: [{ id: 'trust', title: '贡献者可信画像', axes }, { id: 'triage', title: '维护者分诊推荐', axes: [], candidates: [
      { handle: 'alice', tier: 'A', totalScore: 80, scoreBreakdown: { moduleFit: 90, loadHeadroom: 80, roleFit: 70, dutyBalance: 60 }, workloadSnapshot: { openIssuesAssigned: null }, matchedPaths: ['src/a'], rationale: '候选一' },
      { handle: 'bob', tier: 'B', totalScore: 70, scoreBreakdown: { moduleFit: 40, loadHeadroom: 50, roleFit: 60, dutyBalance: 70 }, workloadSnapshot: { openIssuesAssigned: 2 }, matchedPaths: ['src/b'], rationale: '候选二' },
    ], coReviewers: [{ handle: 'candidate', mentor: 'alice', expiresAt: '2027-01-01' }], avoidedOverloaded: ['overloaded'] }, { id: 'process', title: '事项过程质量评估', axes }], nextActions: [{ label: '交给 Coding Agent 处理', prompt: '请检查 PR #7 并运行本地检查' }] }
}
test('shared native renderer: five lanes, mixed N/A radar, evidence linkage and candidate switch with nullable load', () => {
  const dom = new JSDOM('<main></main>'); const container = dom.window.document.querySelector('main')
  const sent = []; const renderer = visualizer.mountDecisionVisualizer(container, { onSendToAgent: prompt => sent.push(prompt) })
  renderer.update(decisionFixture())
  assert.equal(container.querySelectorAll('.decision-lane').length, 5)
  assert.match(container.textContent, /Hypothesis · shadow/)
  container.querySelector('[data-decision-tab="evaluation"]').click()
  assert.equal(container.querySelectorAll('svg .radar-na').length, 1)
  assert.equal(container.querySelector('svg .radar-area'), null)
  assert.match(container.textContent, /冷启动保护.*N\/A.*不按低分/)
  container.querySelector('[data-evidence-key="D1_identity_clarity"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  assert.equal(container.querySelector('[data-axis-evidence="D1_identity_clarity"]').open, true)
  container.querySelector('[data-evaluation="triage"]').click()
  assert.equal(container.querySelector('.decision-workload dd').textContent, '—')
  container.querySelector('[data-candidate="bob"]').click()
  assert.equal(container.querySelector('.decision-workload dd').textContent, '2')
  assert.match(container.textContent, /候选二/); assert.match(container.textContent, /src\/b/)
  container.querySelector('[data-decision-action]').click(); assert.deepEqual(sent, [decisionFixture().nextActions[0].prompt])
  assert.doesNotMatch(visualizer.renderRadarSvg(decisionFixture().evaluations[0].axes.map(a => ({ ...a, score: null, isNa: true }))), /class="radar-area"/)
  renderer.dispose(); dom.window.close()
})
test('browser workbench: real detail fetch, late repository/PAT/sequence responses ignored, drawer Escape restores focus', async () => {
  const h = domHarness()
  try {
    assert.ok(h.document.querySelector('.collab-workbench'))
    assert.equal(h.document.querySelector('.ide-left-stage'), null)
    assert.ok(h.document.querySelector('.pane-resizer'))
    const trigger = h.document.createElement('button'); trigger.dataset.openDecision = 'pr:7'; h.document.querySelector('#sidebarBody').appendChild(trigger)
    const requests = []
    h.window.fetch = (url, init) => new Promise(resolve => requests.push({ url, init, resolve }))
    const open = h.app.openDecisionView('pr', 7, trigger)
    assert.equal(requests[0].init.headers['x-community-repo'], context.repository)
    requests[0].resolve({ ok: true, json: async () => decisionFixture() }); await open
    assert.equal(h.document.querySelectorAll('.decision-lane').length, 5)
    h.document.querySelector('[data-decision-tab="evaluation"]').click()
    assert.ok(h.document.querySelector('.decision-radar'))
    h.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    assert.equal(h.document.activeElement, trigger)
    assert.equal(h.document.querySelector('#decisionStage').classList.contains('decision-open'), false)
    for (const changed of ['repo', 'token', 'authSwitchSeq']) {
      const pending = h.app.openDecisionView('pr', 7, trigger); const request = requests.at(-1)
      h.app.state[changed] = changed === 'authSwitchSeq' ? h.app.state.authSwitchSeq + 1 : 'changed'
      h.app.clearRepositoryView()
      request.resolve({ ok: true, json: async () => decisionFixture(999) }); await pending
      assert.doesNotMatch(h.document.querySelector('#decisionStage').textContent, /999/)
      h.app.state.repo = context.repository
    }
    h.app.state.repo = '__all__'; await h.app.openDecisionView('pr', 7, trigger)
    assert.equal(requests.length, 4)
  } finally { h.dom.window.close() }
})
test('IDE inspector reuses panel, queues first payload until ready, rejects out-of-order/PAT responses and never sends PAT', async () => {
  const h = await hostHarness(); const panels = []; const clipboard = []
  vscodeMock.ViewColumn = { Beside: 2 }; vscodeMock.env = { clipboard: { writeText: async text => clipboard.push(text) } }
  vscodeMock.window.createWebviewPanel = (...args) => {
    const messages = eventSlot(); const disposal = eventSlot(); const posted = []
    const panel = { args, posted, messages, reveal() {}, dispose() { void disposal.fire() }, onDidDispose: fn => disposal.on(fn), webview: { asWebviewUri: p => p, postMessage: m => posted.push(m), onDidReceiveMessage: fn => messages.on(fn) } }
    panels.push(panel); return panel
  }
  try {
    const requests = []
    h.provider.fetchImpl = (url, init) => new Promise(resolve => requests.push({ url, init, resolve }))
    const focus = { stepId: 'pr-check', stepLabel: 'PR 规范检查' }
    const first = h.messages.fire({ type: 'openDecisionInspector', repository: context.repository, kind: 'pr', number: 7,
      focus: { ...focus, unrelated: 'test-pat' } })
    assert.equal(panels.length, 1)
    assert.equal(requests[0].init.headers.Authorization, 'Bearer test-pat')
    requests[0].resolve({ ok: true, json: async () => decisionFixture() }); await first
    const panel = panels[0]
    assert.equal(panel.posted.some(m => m.type === 'renderDecisionView'), false)
    await panel.messages.fire({ type: 'inspectorReady' })
    assert.equal(panel.posted.filter(m => m.type === 'renderDecisionView').length, 1)
    assert.deepEqual(panel.posted.find(m => m.type === 'renderDecisionView').focus, focus)
    assert.deepEqual(h.provider.inspector.target.focus, focus)
    assert.doesNotMatch(panel.webview.html + JSON.stringify(panel.posted), /test-pat|initialToken/)
    await panel.messages.fire({ type: 'sendToCodingAgent', prompt: decisionFixture().nextActions[0].prompt })
    assert.equal(clipboard.at(-1), decisionFixture().nextActions[0].prompt)
    const a = h.provider.inspector.open({ repository: context.repository, kind: 'pr', number: 8 })
    const b = h.provider.inspector.open({ repository: context.repository, kind: 'pr', number: 9 })
    requests[2].resolve({ ok: true, json: async () => decisionFixture(9) }); await b
    requests[1].resolve({ ok: true, json: async () => decisionFixture(8) }); await a
    assert.equal(panels.length, 1); assert.equal(panel.posted.filter(m => m.type === 'renderDecisionView').at(-1).view.number, 9)
    const stale = h.provider.inspector.open({ repository: context.repository, kind: 'pr', number: 10 })
    await h.messages.fire({ type: 'savePat', token: 'new-pat' })
    requests[3].resolve({ ok: true, json: async () => decisionFixture(10) }); await stale
    assert.equal(panel.posted.some(m => m.view?.number === 10), false)
    await h.messages.fire({ type: 'saveThemeMode', mode: 'light' }); assert.equal(panel.posted.at(-1).mode, 'light')
    await h.provider.inspector.open({ repository: '../bad', kind: 'pr', number: 1 }); assert.equal(requests.length, 4)
  } finally { h.provider.dispose(); delete vscodeMock.window.createWebviewPanel }
})

test('F3 background refresh retains selected detail, evaluation, candidate, expanded evidence and narrow drawer', async () => {
  const h = domHarness()
  try {
    Object.defineProperty(h.window, 'innerWidth', { value: 700, configurable: true })
    const viewer = h.app.state.viewer
    h.window.fetch = async url => ({ ok: true, json: async () => {
      if (String(url).includes('/decision-view')) return decisionFixture()
      if (String(url).includes('/whoami')) return { viewer, personas: [] }
      if (String(url).includes('/maintainer/inbox')) return { repository: context.repository, cards: [], notifications: [] }
      if (String(url).includes('/mcp')) return { result: { tools: [] } }
      return {}
    } })
    await h.app.openDecisionView('pr', 7)
    h.document.querySelector('[data-decision-tab="evaluation"]').click()
    h.document.querySelector('[data-evaluation="triage"]').click()
    h.document.querySelector('[data-candidate="bob"]').click()
    const evidence = h.document.querySelector('#decisionStage details')
    assert.ok(evidence); evidence.open = true
    const stage = h.document.querySelector('#decisionStage')
    const before = stage.innerHTML
    const authSeq = h.app.state.authSwitchSeq
    const result = await h.app.refreshAll({ background: true })
    assert.equal(result.committed, true)
    assert.equal(h.app.state.authSwitchSeq, authSeq)
    assert.equal(stage.innerHTML, before)
    assert.equal(stage.classList.contains('decision-open'), true)
    assert.equal(evidence.open, true)
    assert.match(stage.textContent, /候选二/)
    // A real credential switch must still invalidate the same open detail.
    await h.app.refreshAll({ tokenOverride: 'replacement-pat' })
    assert.equal(stage.classList.contains('decision-open'), false)
    assert.doesNotMatch(stage.textContent, /候选二/)
  } finally { h.dom.window.close() }
})

test('platform badges render in repo selector, cross-repo alerts, and decision drawer; cross-repo decision button opens with repoOverride', async () => {
  // 1. Cross-repo alert summary carries [GitHub]/[GitCode] platform prefix when platform is provided
  const initWs = evaluateAlerts({}, buildWorkspaceAlertSnapshot({ pendingItems: [], notifications: [] }))
  const withPlatform = evaluateAlerts(initWs, buildWorkspaceAlertSnapshot({
    pendingItems: [{ repository: 'sunmao666/ops-math', platform: 'gitcode', kind: 'decision_card', id: 'c1', priority: 'P0', targetKind: 'issue', targetNumbers: [3], title: '规范待决' }],
    notifications: [],
  }))
  assert.match(withPlatform.pendingUrgentAlert.summary, /\[GitCode\] sunmao666\/ops-math · Issue #3/)

  // 2. Decision visualizer renders platform badge + repository header
  const html = visualizer.renderDecisionViewHtml({ ...decisionFixture(12), repository: 'SunMao666/dsh-superagent-prototype', platform: 'github' })
  assert.match(html, /platform-github/)
  assert.match(html, /GitHub/)
  assert.match(html, /SunMao666\/dsh-superagent-prototype/)

  // 3. Cross-repo (`__all__`) view renders platform badges and opens decision view using repoOverride
  const h = domHarness()
  try {
    h.app.state.multiRepo = true
    h.app.state.repo = '__all__'
    h.app.state.repositories = [
      { id: 'default:github', repository: 'SunMao666/dsh-superagent-prototype', platform: 'github' },
      { id: 'ops-math', repository: 'sunmao666/ops-math', platform: 'gitcode' },
    ]
    h.app.state.workspaceSummary = {
      totals: { repositoriesCount: 2, pendingDecisions: 1, openContributorItems: 0, unreadNotifications: 0, urgentNotifications: 0 },
      repositories: [
        { id: 'default:github', repository: 'SunMao666/dsh-superagent-prototype', platform: 'github', role: 'maintainer', pendingDecisions: 0, openContributorItems: 0, unreadNotifications: 0, urgentNotifications: 0 },
        { id: 'ops-math', repository: 'sunmao666/ops-math', platform: 'gitcode', role: 'maintainer', pendingDecisions: 1, openContributorItems: 0, unreadNotifications: 0, urgentNotifications: 0 },
      ],
      pendingItems: [
        { repository: 'sunmao666/ops-math', platform: 'gitcode', kind: 'decision_card', id: 'multi', priority: 'P0', title: '聚合', targetKind: 'issue', targetNumbers: [4, 5] },
        { repository: 'sunmao666/ops-math', platform: 'gitcode', kind: 'decision_card', id: 'c-3', priority: 'P0', title: 'Issue #3 待决', summary: '摘要', targetKind: 'issue', targetNumbers: [3] },
      ],
      notifications: [],
      acknowledgedByRepo: {},
    }
    h.app.state.activeTab = 'all-todos'
    h.app.updateRepoSelectLabels()
    const repoSelectText = h.document.querySelector('#repoSelect')?.textContent || ''
    assert.match(repoSelectText, /\[GitHub\] SunMao666\/dsh-superagent-prototype/)
    assert.match(repoSelectText, /\[GitCode\] sunmao666\/ops-math/)
    h.app.renderActiveTab()
    const btn = h.document.querySelector('[data-open-decision="issue:3"]')
    assert.ok(btn, 'cross-repo pending item should render decision button')
    assert.equal(btn.dataset.openDecisionRepo, 'sunmao666/ops-math')
    const reqs = []
    h.window.fetch = async (url, init) => {
      reqs.push({ url, headers: init.headers })
      return { ok: true, json: async () => ({ ...decisionFixture(3), kind: 'issue', repository: 'sunmao666/ops-math', platform: 'gitcode' }) }
    }
    const multi = h.document.querySelector('[data-open-decision="issue:4"]').closest('.inbox-row')
    assert.equal(multi.querySelectorAll('[data-open-decision]').length, 1)
    multi.querySelector('.inbox-title').click()
    assert.equal(reqs.length, 0)
    btn.closest('.inbox-row').querySelector('.inbox-title').click()
    await tick()
    assert.equal(reqs.length, 1)
    assert.match(String(reqs[0].url), /\/gateway\/api\/items\/issue\/3\/decision-view$/)
    assert.equal(reqs[0].headers['x-community-repo'], 'sunmao666/ops-math')
    assert.match(h.document.querySelector('#decisionStage').textContent, /GitCode/)
    assert.match(h.document.querySelector('#decisionStage').textContent, /sunmao666\/ops-math/)
  } finally { h.dom.window.close() }
})

test('walkthrough: contributor and multi-target navigation use top-row capsules, receipt links keep repository identity', async () => {
  const h = domHarness()
  try {
    h.app.state.viewer = { login: 'contrib-a', platform: 'gitcode', role: 'contributor', capabilities: {} }
    setWork(h, [workItem(7, { statusSummary: '存在前置规范检查阻塞' })])
    h.app.renderActiveTab()
    assert.equal(h.document.querySelector('[data-open-decision="pr:7"]'), null, 'contributor board must hide 决策轨迹与依据')
    h.app.state.viewer = { login: 'alice', platform: 'gitcode', role: 'maintainer', capabilities: { canViewMaintainerInbox: true } }
    setInbox(h, [decisionCard('multi', { targetNumbers: [18305, 18301] })])
    h.app.state.maintainerInbox.recentAuditReceipts = [{ receiptId: 'r', action: 'approve_draft', stepLabel: 'PR 代码评审', targetRef: 'PR#12', targetKind: 'pr', targetNumber: 12, targetState: 'merged', targetUrl: 'https://github.com/other/repo/pull/12', repository: 'other/repo', platform: 'github', operatorLogin: 'alice', platformNote: '已发布' }]
    h.app.renderActiveTab()
    for (const number of [18305, 18301]) {
      const button = h.document.querySelector(`[data-open-decision="pr:${number}"]`)
      assert.equal(button.textContent, `决策轨迹 #${number}`)
      assert.ok(button.classList.contains('decision-pill'))
    }
    const receipt = h.document.querySelector('.receipt-item')
    assert.match(receipt.textContent, /PR 代码评审.*已合入/)
    assert.equal(receipt.querySelector('a').href, 'https://github.com/other/repo/pull/12')
    const requests = []
    h.window.fetch = async (url, init) => { requests.push({ url, init }); return { ok: true, json: async () => ({ ...decisionFixture(12), repository: 'other/repo', platform: 'github' }) } }
    const button = receipt.querySelector('[data-open-decision]')
    assert.equal(button.dataset.openDecisionPlatform, 'github')
    button.click(); await tick()
    assert.equal(requests[0].init.headers['x-community-repo'], 'other/repo')
    assert.match(h.document.querySelector('#decisionStage').textContent, /GitHub/)
  } finally { h.dom.window.close() }
})
test('walkthrough: radar explanations distinguish trust/process/triage and tolerate null axes', () => {
  const axes = ['a', 'b', 'c'].map(key => ({ key, label: key, score: null, isNa: true }))
  for (const [evaluationType, expected] of [['trust', /冷启动保护/], ['process', /暂未采集到该维度公开验证结果/], ['triage', /部分评分维度缺少实时数据/]]) {
    const html = visualizer.renderRadarSvg(axes, { evaluationType })
    assert.match(html, expected)
    if (evaluationType !== 'trust') assert.doesNotMatch(html, /冷启动保护/)
  }
  assert.match(visualizer.renderRadarSvg(null), /暂无可绘制/)
  assert.match(visualizer.renderRadarSvg([null, ...axes], { evaluationType: 'process' }), /暂未采集/)
})
test('walkthrough: Chinese conclusions, readable local timestamps, workload wording, and narrow-layout rules', () => {
  const view = decisionFixture(7)
  const when = '2026-12-11T02:30:16Z'
  const html = visualizer.renderSwimlanesHtml([{ title: '提交与初筛', cards: [{ id: 'a', title: 'Issue 规范检查', summary: 'ok', status: 'done', updatedAt: when }] }])
  assert.match(html, /decision-node-summary.*检查已完成，结果通过/)
  assert.doesNotMatch(html, /2026-12-11T/)
  const date = new Date(when)
  assert.ok(html.includes(`12-11 ${String(date.getHours()).padStart(2, '0')}:30:16`))
  const triage = { ...view, evaluations: [{ id: 'triage', title: '维护者分诊推荐', candidates: [{ handle: 'alice', burnoutRisk: 'critical', rationale: 'recent_2d_handled=1 recent_7d_handled=2 recent_30d_handled=3 median_response_hours=4' }] }] }
  const rendered = visualizer.renderDecisionViewHtml(triage, { tab: 'evaluation' })
  assert.match(rendered, /过载风险：严重/)
  for (const word of ['近 2 日处理量', '近 7 日处理量', '近 30 日处理量', '响应中位数']) assert.ok(rendered.includes(word))
  assert.doesNotMatch(rendered, /recent_2d_handled|median_response_hours/)
  const css = readFileSync(new URL('../media/styles.css', import.meta.url), 'utf8')
  assert.match(css, /\.decision-repo-meta\s*\{\s*display:flex;[^}]*margin-bottom:/)
  assert.match(css, /#btnTogglePatInput\s*\{[^}]*white-space:nowrap;[^}]*flex-shrink:0;/)
  assert.match(css, /\.urgent-alert\s*\{\s*position:fixed;/)
  assert.match(css, /grid-template-columns:repeat\(auto-fit,minmax\(78px,1fr\)\)/)
})

test('H3: complete evaluation renderer shares null-safe axes with radar and evidence list', () => {
  const view = { ...decisionFixture(7), evaluations: [{ id: 'process', title: '过程评估', axes: [null, { key: 'b', label: 'b', score: null }, { key: 'c', label: 'c', score: null }] }] }
  const html = visualizer.renderDecisionViewHtml(view, { tab: 'evaluation' })
  assert.match(html, /data-axis-evidence="b"/)
  assert.match(html, /data-axis-evidence="c"/)
  assert.doesNotMatch(html, /data-axis-evidence="undefined"/)
  assert.match(html, /N\/A/)
})

test('4D trust profile & 10-slot topology render slotDisplayName and maintainer-only talentCultivation banner', () => {
  const view = {
    ...decisionFixture(42),
    swimlanes: [{
      id: 'lane-0',
      title: 'PR 准入查重',
      subtitle: '社区准入',
      cards: [{
        id: 'card-1',
        title: 'PR 规范检查',
        slotId: 'pr.intake-dedup',
        slotDisplayName: 'PR 准入查重插件',
        level: 'plugin',
        status: 'done',
        authority: 'System',
        summary: '检查已通过',
        evidence: [],
      }],
    }],
    evaluations: [{
      id: 'trust',
      title: '贡献者可信画像',
      pluginVersion: '0.3.0',
      verdict: 'admit',
      redlineTriggered: false,
      reviewDepthPolicy: 'determined_by_change_impact_only',
      talentCultivation: {
        eligibleForCandidateCommitter: true,
        reason: '外部贡献者已稳定合入 28 项 PR，交付质量优秀，建议评估纳入观察期候补 Committer。',
      },
      axes: [
        { key: 'D1_identity_clarity', label: '身份清晰度', score: 95, isNa: false, evidence: '历史清晰' },
        { key: 'D2_participation_attitude', label: '参与态度', score: 92, isNa: false, evidence: '响应积极' },
        { key: 'D3_delivery_quality', label: '交付质量', score: 98, isNa: false, evidence: '高合入率' },
        { key: 'D4_community_recognition', label: '社区认可度', score: 90, isNa: false, evidence: '多次认可' },
      ],
    }],
  }
  const laneHtml = visualizer.renderDecisionViewHtml(view, { tab: 'lanes' })
  assert.match(laneHtml, /PR 准入查重插件/)
  assert.match(laneHtml, /pr\.intake-dedup/)
  const evalHtml = visualizer.renderDecisionViewHtml(view, { tab: 'evaluation' })
  assert.match(evalHtml, /高潜 Committer 培养/)
  assert.match(evalHtml, /检视深度仅由改动影响决定/)
})

test('renderDecisionViewHtml renders structured PR reviewFeedback findings, avoids @ on CJK names, translates categories, and auto-selects active swimlane card', () => {
  const view = {
    ...decisionFixture(9),
    kind: 'pr',
    swimlanes: [
      { id: 'lane-0', title: 'PR 准入查重', subtitle: '社区准入', cards: [{ id: 'c0', level: 'repository', title: '尚未观测', status: 'unknown', authority: 'System', summary: '未找到该阶段的执行记录', evidence: [] }] },
      { id: 'lane-2', title: 'AI 代码检视', subtitle: '代码检视', cards: [{ id: 'c3', level: 'plugin', title: 'AI 代码评审', status: 'blocked', authority: 'System', summary: '评审要求修改', evidence: [] }] },
    ],
    reviewFeedback: {
      verdict: 'changes_requested',
      verdictLabel: '待修改后复审',
      findingCount: 2,
      reviewers: ['guoqiangqi', 'AI 评审专家'],
      findings: [
        {
          reviewer: 'guoqiangqi',
          category: 'Security',
          path: 'src/auth.ts',
          line: 42,
          excerpt: '请补充 token 边界校验，避免空值透传。',
        },
        {
          reviewer: 'AI 评审专家',
          category: 'Maintainability',
          excerpt: '建议统一文档开头适用范围描述。',
        },
      ],
    },
  }
  const html = visualizer.renderDecisionViewHtml(view, { tab: 'lanes' })
  assert.match(html, /只读检查 · AI 代码评审/)
  assert.doesNotMatch(html, /只读检查 · 尚未观测/)
  assert.match(html, /data-review-feedback="true"/)
  assert.match(html, /检视结论 · 待修改后复审/)
  assert.match(html, /@guoqiangqi、AI 评审专家/)
  assert.doesNotMatch(html, /@AI 评审专家/)
  assert.match(html, /<code>src\/auth\.ts:42<\/code>/)
  assert.match(html, /安全性/)
  assert.match(html, /可维护性/)
  assert.match(html, /请补充 token 边界校验/)
})

test('cross-platform repo switch renders actionable platform auth card instead of blank body and preserves per-platform PATs', async () => {
  const h = browserHarness()
  h.app.state.multiRepo = true
  h.app.state.repositories = [
    { id: 'default:github', repository: 'SunMao666/dsh-superagent-prototype', platform: 'github' },
    { id: 'default:gitcode', repository: 'sunmao666/dsh-deepseek-prototype', platform: 'gitcode' },
  ]
  h.app.state.repo = 'SunMao666/dsh-superagent-prototype'
  h.app.state.token = 'gitcode-pat-only'
  h.sandbox.fetch = async () => ({
    ok: false,
    status: 401,
    json: async () => ({
      code: 'INVALID_GITHUB_PAT',
      error: '当前仓库托管在 GitHub，请使用有效的 GitHub 个人访问令牌（PAT）登录。',
    }),
  })
  await h.app.refreshAll()
  const bodyHtml = h.element('sidebarBody').innerHTML
  assert.match(bodyHtml, /data-platform-auth-required="github"/)
  assert.match(bodyHtml, /输入 GitHub PAT/)
  assert.match(bodyHtml, /返回全部仓库/)
  assert.equal(h.app.state.token, 'gitcode-pat-only', 'switching to unauthenticated other-platform repo must NOT erase existing GitCode PAT')
})

test('decision renderer preserves all five Issue and PR lanes in the canonical visual sequence', () => {
  const lanes = {
    issue: ['Issue 准入查重', 'Issue 沙箱复现', 'Issue 分诊派单', 'Issue 辅助修复', '验收与交付闭环'],
    pr: ['PR 准入查重', 'PR 评估调度', 'AI 代码检视', 'CI 智能编排', 'PR 合入验收与交付闭环'],
  }
  for (const [kind, titles] of Object.entries(lanes)) {
    const view = { ...decisionFixture(42), kind, swimlanes: titles.map((title, index) => ({
      id: `lane-${index}`, title, subtitle: '', cards: [],
    })) }
    const html = visualizer.renderDecisionViewHtml(view, { tab: 'lanes' })
    let previous = -1
    for (const title of titles) {
      const position = html.indexOf(title)
      assert.ok(position > previous, `${kind}: ${title} follows its previous lane`)
      previous = position
    }
  }
})

test('CommunitySidebarProvider.probe forwards X-Community-Platform header on single-repo collapsed polling', async () => {
  const h = await hostHarness()
  await h.sync(evaluateAlerts({}, snapshot()), { repository: 'cann/ops-nn', platform: 'gitcode', canViewMaintainerInbox: false })
  h.view.visible = false
  await h.visibility.fire()
  h.setResponse({ items: [] })
  await h.provider.probe()
  assert.equal(h.requests.at(-1).init.headers['X-Community-Repo'], 'cann/ops-nn')
  assert.equal(h.requests.at(-1).init.headers['X-Community-Platform'], 'gitcode')
  h.provider.dispose()
  deactivate()
})

test('same-slug platform survives restoration and all workspace navigation targets retain the platform', async () => {
  const h = domHarness()
  try {
    const repos = ['gitcode', 'github'].map(platform => ({ id: platform + '-peer', repository: 'org/shared', platform }))
    h.window.fetch = async url => ({ ok: true, json: async () => url.endsWith('/repos') ? { repositories: repos } : {} })
    h.app.state.repo = 'github:org/shared'
    h.app.state.token = 'gc-fixture'
    h.app.state.tokensByPlatform = { github: 'gh-fixture', gitcode: 'gc-fixture' }
    await h.app.syncLiveGatewayBanner()
    assert.equal(h.app.state.repo, 'github:org/shared')
    assert.equal(h.document.querySelector('#repoSelect').value, 'github:org/shared')
    h.app.state.repo = '__all__'
    h.app.state.workspaceSummary = {
      totals: { repositoriesCount: 2, pendingDecisions: 2, openContributorItems: 0, unreadNotifications: 1, urgentNotifications: 1 },
      repositories: repos.map(r => ({ ...r, role: 'maintainer', pendingDecisions: 1 })),
      pendingItems: repos.map(r => ({ ...r, kind: 'decision_card', id: 'c', priority: 'P0', title: 'Issue', targetKind: 'issue', targetNumbers: [3] })),
      notifications: repos.map(r => ({ ...r, notificationId: 'n', deliveryLevel: 'urgent_popup', title: '核验', targetKind: 'issue', targetNumber: 3 })),
      acknowledgedByRepo: { 'gitcode:org/shared': ['n'], 'github:org/shared': [], 'org/shared': ['n'] },
    }
    h.app.state.activeTab = 'all-todos'
    h.app.renderActiveTab()
    const selectors = [...h.document.querySelectorAll('[data-open-decision]')].map(btn => btn.dataset.openDecisionRepo)
    assert.deepEqual(selectors, ['gitcode:org/shared', 'github:org/shared'])
    assert.ok(h.document.querySelector('[data-enter-repo="github:org/shared"]'))
    h.app.state.activeTab = 'all-notices'
    h.app.renderActiveTab()
    assert.equal(h.document.querySelector('[data-cross-ack-id="n"]').dataset.crossAckRepo, 'github:org/shared')
    const snapshot = buildWorkspaceAlertSnapshot(h.app.state.workspaceSummary)
    assert.equal(new Set(snapshot.cards.map(c => c.cardId)).size, 2)
    assert.equal(new Set(snapshot.items.map(n => n.notificationId)).size, 2)
    assert.equal(countUnreadNotifications(snapshot.items, snapshot.acknowledgedIds), 1)
  } finally { h.dom.window.close() }
})

test('switching review outcome back to confirm_block restores blocking labels and clicking confirm auto-refreshes without manual reload', async () => {
  const h = domHarness()
  try {
    const c = decisionCard('egress-2')
    c.heldDraft.scenarioId = 'issue_missing_info'
    c.heldDraft.structuredReview = {
      metadata: { actionId: 'egress-2' },
      target: { kind: 'issue', number: 5, title: 'Docs issue', stage: 'I1', labels: [] },
      analysis: { stepLabel: 'Issue 规范检查', scenarioId: 'issue_missing_info', programVerdictLabel: '未通过规范检查', actionSummary: '标签 +issue-check-failed -issue-check-passed · 发布结论评论', siblingDraftCount: 2 },
      decisionForm: {
        defaultOutcome: 'confirm_block',
        options: [
          { value: 'confirm_block', label: '维持不通过·退回整改', shortLabel: '不通过·退回整改', description: '打 failed 标签并发布整改引导', recommendedByAi: true },
          { value: 'pass_and_continue', label: '改为通过·直接放行', shortLabel: '改为通过·放行', description: '打 passed 标签并立即续跑首响与分诊', unblocksFlow: true },
        ],
        editableFields: [
          { key: 'addLabels', label: '添加标签', type: 'text', value: 'issue-check-failed', group: 'primary' },
          { key: 'removeLabels', label: '移除标签', type: 'text', value: 'issue-check-passed', group: 'primary' },
        ],
      },
    }
    setInbox(h, [c])
    h.app.state.token = 'pat-maint'
    h.app.state.repo = 'sunmao666/ops-math'
    h.app.renderActiveTab()

    const passRadio = h.document.querySelector('input[name="draftOutcome_egress-2"][value="pass_and_continue"]')
    const blockRadio = h.document.querySelector('input[name="draftOutcome_egress-2"][value="confirm_block"]')
    const addInput = h.document.querySelector('#draftField_egress-2_addLabels')
    const rmInput = h.document.querySelector('#draftField_egress-2_removeLabels')
    assert.equal(addInput.value, 'issue-check-failed')
    assert.equal(rmInput.value, 'issue-check-passed')

    // Switch to pass_and_continue, then switch back to confirm_block
    passRadio.checked = true
    passRadio.dispatchEvent(new h.window.Event('change', { bubbles: true }))
    assert.equal(addInput.value, 'issue-check-passed')
    assert.equal(rmInput.value, 'issue-check-failed')

    blockRadio.checked = true
    blockRadio.dispatchEvent(new h.window.Event('change', { bubbles: true }))
    assert.equal(addInput.value, 'issue-check-failed')
    assert.equal(rmInput.value, 'issue-check-passed')

    // Focus an input inside the card, then mousedown + click confirm (simulating real browser interaction)
    blockRadio.focus()
    let submittedPayload = null
    let approved = false
    h.window.fetch = async (url, init = {}) => {
      if (url.includes('/gateway/api/maintainer/drafts/egress-2')) {
        submittedPayload = JSON.parse(init.body)
        approved = true
        return { ok: true, json: async () => ({ ok: true, receipt: { receiptId: 'r1', platformNote: '已按维护者最终结论执行。' } }) }
      }
      if (url.includes('/gateway/api/whoami')) {
        return { ok: true, json: async () => ({ viewer: h.app.state.viewer, personas: [] }) }
      }
      if (url.includes('/gateway/api/maintainer/inbox')) {
        return { ok: true, json: async () => ({ ...h.app.state.maintainerInbox, cards: approved ? [] : [c], recentAuditReceipts: approved ? [{ receiptId: 'r1', stepLabel: 'Issue 规范检查', action: 'review_decision:confirm_block', targetKind: 'issue', targetNumber: 5, operatorLogin: 'maint', platformNote: '已执行' }] : [] }) }
      }
      if (url.includes('/gateway/api/contributor/overview')) {
        return { ok: true, json: async () => ({ items: [] }) }
      }
      if (url.includes('/gateway/api/policy/hierarchy')) {
        return { ok: true, json: async () => ({ snapshot: { snapshotId: 'snap-1' } }) }
      }
      return { ok: true, json: async () => ({ tools: [] }) }
    }

    const submitBtn = h.document.querySelector('[data-submit-review="egress-2"]')
    submitBtn.dispatchEvent(new h.window.MouseEvent('mousedown', { bubbles: true }))
    submitBtn.click()
    for (let i = 0; i < 8; i++) await tick()

    assert.equal(submittedPayload.finalOutcome, 'confirm_block')
    assert.equal(submittedPayload.addLabels, 'issue-check-failed')
    assert.equal(submittedPayload.removeLabels, 'issue-check-passed')
    // Must auto-refresh immediately after confirm without manual refresh or pendingUpdates banner
    assert.equal(h.document.querySelector('[data-submit-review="egress-2"]'), null)
    assert.equal(h.document.querySelector('#pendingUpdates')?.hidden, true)
  } finally { h.dom.window.close() }
})

test('renderSwimlanesHtml displays maintainer action labels inside concrete capability cards', () => {
  const html = visualizer.renderSwimlanesHtml([
    {
      id: 'lane-0', title: 'Issue 准入查重', subtitle: '社区准入',
      cards: [{
        id: 'event-2', title: 'Issue 规范检查', level: 'plugin', status: 'blocked', authority: 'Hypothesis',
        egressMode: 'draft', summary: '未通过（未匹配模板）',
        maintainerLabels: ['待维护者审发 · 发布回复', '待维护者审发 · 更新标签'],
        evidence: [{ key: 'draft-1', label: '维护者审发 · 发布回复', evidence: '待维护者审发' }],
      }],
    },
  ])
  assert.match(html, /Issue 规范检查/)
  assert.match(html, /data-maintainer-label>待维护者审发 · 发布回复/)
  assert.match(html, /data-maintainer-label>待维护者审发 · 更新标签/)
  assert.match(html, /维护者动作：/)
})

test('renderSwimlanesHtml renders muted placeholders with toggle and short-circuited/disabled execution states', () => {
  const html = visualizer.renderSwimlanesHtml([
    {
      id: 'lane-0', title: 'Issue 准入查重', subtitle: '社区准入',
      cards: [
        {
          id: 'event-45', title: '准入风控检查', level: 'plugin', status: 'blocked',
          enabled: true, executionState: 'executed', authority: 'Hypothesis',
          summary: '触发频控限额', evidence: [],
        },
        {
          id: 'placeholder-intake-dedup', title: '同根查重与归并', level: 'plugin', status: 'skipped',
          enabled: true, executionState: 'short_circuited', authority: 'System',
          summary: '前置能力「准入风控检查」触发门禁阻断，已被前置拦截短路（未执行）', evidence: [],
        },
        {
          id: 'placeholder-issue-verify', title: '有效性核验', level: 'plugin', status: 'skipped',
          enabled: false, executionState: 'disabled', authority: 'System',
          summary: '当前策略已关闭该能力，本次未执行', evidence: [],
        },
      ],
    },
  ], 'placeholder-intake-dedup')
  assert.match(html, /decision-node is-muted/)
  assert.match(html, /data-capability-toggle="enabled">已开启/)
  assert.match(html, /data-capability-toggle="disabled">已关闭/)
  assert.match(html, /● 未执行 \/ 已被前置拦截短路/)
  assert.match(html, /● 未执行（能力已关闭）/)
  assert.match(html, /开关状态：已开启 · 执行状态：未执行 \/ 已被前置拦截短路/)
})

test('secondary Issue/PR filter filters pending items, renders approval content & human-readable stage, and guards restart flicker', async () => {
  const h = domHarness()
  try {
    h.app.state.multiRepo = true
    h.app.state.repo = '__all__'
    h.app.state.viewer = { login: 'east_yang', role: 'maintainer', capabilities: { canViewMaintainerInbox: true } }
    h.app.state.activeTab = 'all-todos'
    h.app.state.workspaceSummary = {
      totals: { repositoriesCount: 1, pendingDecisions: 2, openContributorItems: 0, unreadNotifications: 0, urgentNotifications: 0 },
      repositories: [{ id: 'ops-math', repository: 'sunmao666/ops-math', platform: 'gitcode', role: 'maintainer', pendingDecisions: 2, openContributorItems: 0, unreadNotifications: 0, urgentNotifications: 0 }],
      pendingItems: [
        {
          repository: 'sunmao666/ops-math', platform: 'gitcode', kind: 'decision_card', id: 'card-i6',
          priority: 'P1', title: 'Issue #6 规范检查待审', summary: '待审',
          targetKind: 'issue', targetNumbers: [6], targetTitle: '算子文档链接缺失',
          stage: 'I1', approvalStepLabel: 'Issue 规范检查', approvalVerdictLabel: '未通过规范检查',
          approvalActionSummary: '标签 +issue-check-failed · 发布整改回复', approvalContentPreview: '缺少复现步骤与环境版本信息',
        },
        {
          repository: 'sunmao666/ops-math', platform: 'gitcode', kind: 'decision_card', id: 'card-p9',
          priority: 'P0', title: 'PR #9 评审待审', summary: '待审',
          targetKind: 'pr', targetNumbers: [9], targetTitle: 'Fix bf16 cast',
          stage: 'P5', approvalStepLabel: 'PR 代码评审', approvalVerdictLabel: '建议修改',
          approvalActionSummary: '发布 2 条行级评审意见', approvalContentPreview: '边界检查缺失可能导致越界读取',
        },
      ],
      notifications: [],
      acknowledgedByRepo: {},
    }
    h.app.renderActiveTab()

    // Verify swimlane-aligned stage & concrete approval content are rendered
    const bodyHtml = h.document.querySelector('#sidebarBody').innerHTML
    assert.match(bodyHtml, /I1 · Issue 分诊派单/)
    assert.match(bodyHtml, /P5 · AI 代码检视/)
    assert.match(bodyHtml, /标签 \+issue-check-failed/)
    assert.match(bodyHtml, /缺少复现步骤与环境版本信息/)

    // Filter to PR only via secondary kind filter
    h.document.querySelector('[data-target-kind="pr"]').click()
    const prOnlyText = h.document.querySelector('#sidebarBody').textContent
    assert.match(prOnlyText, /PR #9/)
    assert.doesNotMatch(prOnlyText, /Issue #6/)

    // Reset to all and select specific Issue #6 via dropdown
    h.document.querySelector('[data-target-kind="all"]').click()
    const sel = h.document.querySelector('#targetItemSelect')
    sel.value = 'issue:6'
    sel.dispatchEvent(new h.window.Event('change', { bubbles: true }))
    const issue6Only = h.document.querySelector('#sidebarBody').textContent
    assert.match(issue6Only, /Issue #6/)
    assert.doesNotMatch(issue6Only, /PR #9/)

    // Partial repo error during restart must not bump cardEpochs and trigger duplicate popup on recovery
    const baseline = evaluateAlerts({}, buildWorkspaceAlertSnapshot(h.app.state.workspaceSummary))
    assert.equal(baseline.pendingUrgentAlert, null)
    const partialOutage = evaluateAlerts(baseline, buildWorkspaceAlertSnapshot({
      ...h.app.state.workspaceSummary,
      repositories: [{ ...h.app.state.workspaceSummary.repositories[0], error: '502 restart' }],
      pendingItems: [],
    }))
    const recovered = evaluateAlerts(partialOutage, buildWorkspaceAlertSnapshot(h.app.state.workspaceSummary))
    assert.equal(recovered.pendingUrgentAlert, null, 'recovering from a transient partial repo error must NOT re-popup existing cards')
  } finally { h.dom.window.close() }
})

test('notifications tab distinguishes decision / modify / fyi pills, hides next-step for fyi, and filters by read status', async () => {
  const h = domHarness()
  try {
    h.app.state.multiRepo = false
    h.app.state.repo = 'sunmao666/ops-math'
    h.app.state.viewer = { login: 'east_yang', role: 'maintainer', capabilities: { canViewMaintainerInbox: true } }
    h.app.state.activeTab = 'notices'
    h.app.state.noticeFilter = 'all'
    h.app.state.notificationsFeed = {
      repository: 'sunmao666/ops-math',
      platform: 'gitcode',
      items: [
        {
          notificationId: 'n-decision',
          category: 'pr_ready_to_merge',
          severity: 'action_needed',
          deliveryLevel: 'unread_dot',
          actionIntent: 'decision',
          targetKind: 'pr',
          targetNumber: 12,
          title: 'PR #12 评审通过，具备合入条件',
          summary: '评审方 Correctness 已通过，无冲突。',
          recommendedAction: '请维护者核对门禁并合入。',
          timestamp: '2026-12-15T02:00:00.000Z',
        },
        {
          notificationId: 'n-modify',
          category: 'pr_review_feedback',
          severity: 'action_needed',
          deliveryLevel: 'urgent_popup',
          actionIntent: 'modify',
          targetKind: 'pr',
          targetNumber: 13,
          title: 'PR #13 收到 1 条评审意见 · 需修改',
          summary: '结论：需修改｜评审方：Correctness｜要点：空列表未校验',
          recommendedAction: '请按评审意见修改代码并重新推送。',
          timestamp: '2026-12-15T02:01:00.000Z',
        },
        {
          notificationId: 'n-fyi',
          category: 'submission_received',
          severity: 'info',
          deliveryLevel: 'unread_dot',
          actionIntent: 'fyi',
          targetKind: 'issue',
          targetNumber: 14,
          title: '已收到你提交的 Issue #14',
          summary: '已进入 I1 规范检查阶段。',
          recommendedAction: '不应渲染的提示',
          timestamp: '2026-12-15T02:02:00.000Z',
        },
      ],
    }
    h.app.renderActiveTab()

    const bodyHtml = h.document.querySelector('#sidebarBody').innerHTML
    assert.match(bodyHtml, /intent-decision[^>]*>需决策/)
    assert.match(bodyHtml, /intent-modify[^>]*>需修改/)
    assert.match(bodyHtml, /intent-fyi[^>]*>仅知会/)
    assert.match(bodyHtml, /下一步决策：.*请维护者核对门禁并合入/)
    assert.match(bodyHtml, /下一步修改：.*请按评审意见修改代码并重新推送/)
    assert.doesNotMatch(bodyHtml, /不应渲染的提示/, 'fyi notifications must never display next-step box')

    // Click '已读' filter -> initially empty before acking any item
    h.document.querySelector('[data-notice-filter="read"]').click()
    assert.match(h.document.querySelector('#sidebarBody').textContent, /暂无已读知会/)

    // Click '未读' filter -> all 3 unread notices shown; mark Issue #14 as read
    h.document.querySelector('[data-notice-filter="unread"]').click()
    const unreadText = h.document.querySelector('#sidebarBody').textContent
    assert.match(unreadText, /PR #12/)
    assert.match(unreadText, /PR #13/)
    assert.match(unreadText, /Issue #14/)
    h.document.querySelector('[data-mark-notice-read="n-fyi"]').click()
    assert.doesNotMatch(h.document.querySelector('#sidebarBody').textContent, /Issue #14/)

    // Click '已读' filter -> Issue #14 now appears in read view
    h.document.querySelector('[data-notice-filter="read"]').click()
    const readText = h.document.querySelector('#sidebarBody').textContent
    assert.match(readText, /Issue #14/)
    assert.doesNotMatch(readText, /PR #12/)
    assert.doesNotMatch(readText, /PR #13/)
  } finally { h.dom.window.close() }
})

const pr2Action = '请在本地补充空值检查、运行测试后推送更新。'
const pr2Command = '@community-collab 目标 platform=gitcode repository=sunmao666/ops-math PR #2：修复空值检查'
const pr2Notice = () => ({
  ...notice('pr2-review', 'urgent_popup', 2), repository: 'sunmao666/ops-math', platform: 'gitcode',
  category: 'pr_review_feedback', severity: 'action_needed', title: 'PR #2 收到 1 条评审意见 · 需修改',
  summary: '评审方：sunmao666。共 1 条评审意见，结论：需修改。',
  recommendedAction: pr2Action, localCodingAgentCommand: pr2Command,
})
const pr2Work = () => workItem(2, {
  nextContributorAction: pr2Action, waitingReason: '空值检查缺失，需要修复后复审。',
  prReviewFeedback: { verdict: 'changes_requested', verdictLabel: '需修改', findingCount: 1,
    reviewers: ['sunmao666'], findings: [{ reviewer: 'sunmao666', excerpt: '需要补充空值检查。' }],
    localCodingAgentCommand: pr2Command },
})

test('PR2 A real DOM: single-repo and all-repo notices show facts without action text or agent buttons, including read notices', () => {
  const h = domHarness()
  try {
    for (const allRepos of [false, true]) {
      Object.assign(h.app.state, {
        repo: allRepos ? '__all__' : 'sunmao666/ops-math',
        activeTab: allRepos ? 'all-notices' : 'notices',
        viewer: { login: pr2AuthorForDom, platform: 'gitcode', role: 'contributor', capabilities: {} },
      })
      const notices = [pr2Notice(), { ...pr2Notice(), notificationId: 'pr2-read' }]
      h.app.state.notificationsFeed = { repository: 'sunmao666/ops-math', platform: 'gitcode', items: notices, acknowledgedIds: ['pr2-read'] }
      h.app.state.workspaceSummary = { repositories: [{ repository: 'sunmao666/ops-math', platform: 'gitcode' }], notifications: notices, acknowledgedByRepo: { 'sunmao666/ops-math': ['pr2-read'] } }
      h.app.renderActiveTab()
      const body = h.document.querySelector('#sidebarBody')
      for (const id of ['pr2-review', 'pr2-read']) {
        const row = body.querySelector(`[data-alert-id="${id}"]`)
        assert.ok(row, `${allRepos ? 'all' : 'single'}: ${id}`)
        assert.ok(row.textContent.includes(pr2Notice().summary))
        assert.equal(row.textContent.includes(pr2Action), false)
        assert.equal(row.innerHTML.includes(pr2Command), false)
        assert.doesNotMatch(row.textContent, /交给 Agent 修复|立即处理|去修复/)
        assert.equal(row.querySelector('[data-notice-send-agent], [data-send-agent-prompt]'), null)
        assert.equal(row.querySelector('[data-open-decision]'), null, 'contributor notices must hide decision trace button')
      }
      assert.match(body.textContent, /重要知会/)
      assert.ok(body.querySelector('[data-mark-notice-read], [data-cross-ack-id]'))
      if (!allRepos) assert.ok(body.querySelector('[data-notice-open-origin], [data-notice-view-thread]'))
    }
  } finally { h.dom.window.close() }
})

test('PR2 A: single/all-repo alert engine and actual popup DOM contain event facts only', () => {
  const h = domHarness()
  try {
    for (const allRepos of [false, true]) {
      const notifications = [pr2Notice(), { ...pr2Notice(), notificationId: 'pr3-review', targetNumber: 3, title: 'PR #3 收到评审意见' }]
      const makeSnapshot = items => allRepos
        ? buildWorkspaceAlertSnapshot({ notifications: items, repositories: [{ repository: 'sunmao666/ops-math', platform: 'gitcode' }] })
        : { repository: 'sunmao666/ops-math', platform: 'gitcode', items }
      const state = evaluateAlerts(evaluateAlerts({}, makeSnapshot([])), makeSnapshot(notifications))
      assert.match(state.pendingUrgentAlert.summary, /收到.*评审意见/)
      assert.doesNotMatch(state.pendingUrgentAlert.summary, /紧急待办|交给 Agent 修复|请在本地|修复空值检查/)
      Object.assign(h.app.state, { repo: allRepos ? '__all__' : 'sunmao666/ops-math', activeTab: allRepos ? 'all-notices' : 'notices',
        viewer: { login: pr2AuthorForDom, platform: 'gitcode', role: 'contributor', capabilities: {} } })
      h.app.state.notificationsFeed = { items: [] }
      h.app.state.workspaceSummary = { notifications: [], repositories: [{ repository: 'sunmao666/ops-math', platform: 'gitcode' }] }
      h.app.updateAlertState()
      h.app.state.notificationsFeed.items = notifications
      h.app.state.workspaceSummary.notifications = notifications
      h.app.updateAlertState()
      const popup = h.document.querySelector('#urgentAlert')
      assert.equal(popup.hidden, false)
      assert.match(popup.textContent, /收到.*评审意见/)
      assert.doesNotMatch(popup.textContent, /交给 Agent 修复|请在本地|修复空值检查/)
      assert.equal(popup.querySelector('[data-send-agent-prompt], [data-notice-send-agent]'), null)
    }
  } finally { h.dom.window.close() }
})
const pr2AuthorForDom = 'compass-contributor-test'

test('PR2 A real DOM: todo tracking retains full next action, remediation detail and working agent handoff', () => {
  const h = domHarness({ hostState: {} })
  try {
    setWork(h, [pr2Work()])
    h.app.renderActiveTab()
    const body = h.document.querySelector('#sidebarBody')
    assert.ok(body.textContent.includes(pr2Action))
    assert.match(body.textContent, /空值检查缺失，需要修复后复审/)
    assert.match(body.textContent, /需要补充空值检查/)
    const button = body.querySelector('[data-send-agent-prompt]')
    assert.match(button.textContent, /交给 Agent 修复/)
    assert.equal(button.dataset.sendAgentPrompt, pr2Command)
    button.click()
    assert.ok(h.posted.some(m => m.type === 'sendToCodingAgent' && m.prompt === pr2Command))
  } finally { h.dom.window.close() }
})

const conflictAction = '请在本地同步 release/next 分支、解决合并冲突并验证后推送更新。'
const conflictCommand = '@community-collab 目标 platform=gitcode repository=sunmao666/ops-math PR #2：请先核对目标仓库一致，执行 git fetch origin && git rebase origin/release/next，解决合并冲突并跑通单测后推送更新'
function pureConflictWork() {
  return workItem(2, { mergeConflict: true, statusSummary: 'PR 与目标分支 release/next 存在合并冲突',
    waitingReason: '当前分支与目标分支 release/next 存在冲突，无法自动合并。', nextContributorAction: conflictAction,
    mergeConflictAction: { targetBranch: 'release/next', localCodingAgentCommand: conflictCommand } })
}

for (const conflict of [false, true]) test(`PR2 A/F4 real DOM: all-todos opens ${conflict ? 'pure conflict' : 'review'} repair with working handoff`, async () => {
  const h = domHarness({ hostState: {} })
  const work = conflict ? pureConflictWork() : pr2Work()
  const action = conflict ? conflictAction : pr2Action
  const command = conflict ? conflictCommand : pr2Command
  try {
    Object.assign(h.app.state, { repo: '__all__', activeTab: 'all-todos', multiRepo: true, tokensByPlatform: { gitcode: 'test-pat' },
      repositories: [{ id: 'ops', repository: 'sunmao666/ops-math', platform: 'gitcode' }] })
    h.app.state.workspaceSummary = {
      totals: { repositoriesCount: 1, pendingDecisions: 0, openContributorItems: 1, unreadNotifications: 1, urgentNotifications: 1 },
      repositories: [{ repository: 'sunmao666/ops-math', platform: 'gitcode', role: 'contributor' }],
      pendingItems: [{ repository: 'sunmao666/ops-math', platform: 'gitcode', kind: 'contributor_work', id: 'pr#2',
        targetKind: 'pr', targetNumbers: [2], priority: 'P1', needsContributorAction: true, title: 'PR #2', summary: work.waitingReason }],
    }
    const requests = []
    h.window.fetch = async url => { requests.push(url); return { ok: true, json: async () => {
      if (url.endsWith('/whoami')) return { viewer: { login: pr2AuthorForDom, platform: 'gitcode', role: 'contributor', capabilities: {} }, personas: [] }
      if (url.endsWith('/contributor/overview')) return { viewer: { login: pr2AuthorForDom }, repository: 'sunmao666/ops-math', items: [work] }
      if (url.endsWith('/notifications')) return { items: [pr2Notice()] }
      if (url.endsWith('/policy/hierarchy')) return { snapshot: {}, lSysRedlines: [], lOrgBaseline: { floorPlugins: [], allowedRosterRepos: [], symmetricCircuitGuardrails: [] }, lRepoEffective: {} }
      if (url.endsWith('/repos')) return { repositories: h.app.state.repositories }
      return {}
    } } }
    h.app.renderActiveTab()
    const entry = h.document.querySelector('[data-enter-repo="sunmao666/ops-math"][data-enter-tab="my-work"]')
    assert.ok(entry)
    entry.click()
    for (let i = 0; i < 5; i++) await tick()
    assert.equal(h.app.state.activeTab, 'my-work')
    const body = h.document.querySelector('#sidebarBody')
    assert.ok(body.textContent.includes(action), JSON.stringify({ body: body.textContent, viewer: h.app.state.viewer, requests, toast: h.document.querySelector('#toastBar')?.textContent }))
    const button = body.querySelector('[data-send-agent-prompt]')
    assert.match(button.textContent, /交给 Agent 修复/)
    assert.equal(button.dataset.sendAgentPrompt, command)
    button.click()
    assert.ok(h.posted.some(m => m.type === 'sendToCodingAgent' && m.prompt === command))
  } finally { h.dom.window.close() }
})

for (const ide of [true, false]) test(`F4 real DOM: pure conflict repair stays in todo and uses ${ide ? 'IDE' : 'browser clipboard'} handoff`, async () => {
  const h = domHarness(ide ? { hostState: {} } : {})
  try {
    const work = pureConflictWork()
    assert.equal(work.prReviewFeedback, undefined)
    assert.equal(work.ciDiagnosis, undefined)
    h.app.state.activeTab = 'notices'
    h.app.state.viewer = { login: pr2AuthorForDom, platform: 'gitcode', role: 'contributor', capabilities: {} }
    h.app.state.notificationsFeed = { items: [{ ...pr2Notice(), category: 'pr_merge_conflict', title: 'PR #2 与目标分支 release/next 存在合并冲突',
      summary: work.waitingReason, recommendedAction: conflictAction, localCodingAgentCommand: conflictCommand }] }
    h.app.renderActiveTab()
    const body = h.document.querySelector('#sidebarBody')
    assert.doesNotMatch(body.textContent, /交给 Agent 修复|git rebase|请在本地/)
    assert.equal(body.querySelector('[data-send-agent-prompt], [data-notice-send-agent]'), null)
    setWork(h, [work])
    h.app.renderActiveTab()
    assert.ok(body.textContent.includes(conflictAction))
    assert.match(body.textContent, /合并冲突/)
    const button = body.querySelector('[data-send-mode="merge-conflict"]')
    assert.ok(button)
    assert.match(button.textContent, ide ? /交给 Agent 修复/ : /复制修复指令/)
    assert.equal(button.dataset.sendAgentPrompt, conflictCommand)
    const copied = []
    Object.defineProperty(h.window.navigator, 'clipboard', { value: { writeText: async text => copied.push(text) } })
    button.click()
    await tick()
    if (ide) {
      assert.ok(h.posted.some(m => m.type === 'sendToCodingAgent' && m.prompt === conflictCommand))
      assert.deepEqual(copied, [])
    } else {
      assert.deepEqual(copied, [conflictCommand])
      assert.match(h.document.querySelector('#toastBar').textContent, /已复制修复指令/)
    }
    assert.doesNotMatch(h.document.querySelector('#toastBar').textContent, /注入/)
    setWork(h, [{ ...work, state: 'closed' }])
    h.app.renderActiveTab()
    assert.equal(body.querySelector('[data-send-mode="merge-conflict"]'), null)
  } finally { h.dom.window.close() }
})


test('browser repair actions copy the actual review or CI prompt and report clipboard refusal', async () => {
  const h = domHarness()
  try {
    const copied = []
    const clipboard = { writeText: async text => copied.push(text) }
    Object.defineProperty(h.window.navigator, 'clipboard', { value: clipboard })
    setWork(h, [{ ...pr2Work(), ciDiagnosis: { jobName: 'lint', affectedFiles: ['README.md'],
      category: 'lint', summary: '格式检查失败', suggestedFix: '请修正格式', localCodingAgentCommand: '检查本次修改的文档格式' } }])
    h.app.renderActiveTab()
    const buttons = [...h.document.querySelectorAll('[data-send-agent-prompt]')]
    assert.equal(buttons.length, 2)
    for (const button of buttons) {
      assert.match(button.textContent, /复制修复指令/)
      button.click()
      await tick()
    }
    assert.deepEqual(copied, [pr2Command, '检查本次修改的文档格式'])
    clipboard.writeText = async () => { throw new Error('permission denied') }
    buttons[0].click()
    await tick()
    assert.match(h.document.querySelector('#toastBar').textContent, /复制失败/)
    assert.doesNotMatch(h.document.querySelector('#toastBar').textContent, /注入|已复制/)
  } finally { h.dom.window.close() }
})


test('Twin plugin ignores stale tabs and token updates, preserving browser Basic authentication', async () => {
  const stored = []
  const primaryRepo = 'demo/ops-nn-stage-b'
  const h = browserHarness({
    __COMMUNITY_BOOTSTRAP__: { embedMode: 'twin-plugin', stageId: 'stage-b', role: 'contributor', primaryRepo,
      gatewayUrl: 'http://localhost/proxy/stage-b/contributor', initialToken: 'twin-proxy-token-contributor' },
    sessionStorage: { getItem(k) { stored.push(k); return '{"gitcode":"shared"}' }, setItem(k) { stored.push(k) } },
  })
  const calls = []
  h.sandbox.fetch = async (url, init) => {
    calls.push([url, init])
    if (url.endsWith('/repos')) return Response.json({ mode: 'multi-repo', repositories: [
      { repository: 'demo/community', platform: 'gitcode' }, { repository: primaryRepo, platform: 'gitcode' },
    ] })
    if (url.endsWith('/health')) return Response.json({})
    return Response.json({ error: 're-authenticate' }, { status: 401 })
  }
  await h.app.bootstrapInitialAuth()
  assert.deepEqual(stored, [])
  assert.equal(h.app.state.repo, primaryRepo)
  const who = calls.find(([url]) => url.endsWith('/whoami'))
  assert.equal(who[1].headers.authorization, undefined)
  assert.equal(who[1].headers['x-community-repo'], primaryRepo)
  assert.doesNotMatch(h.element('sidebarBody').innerHTML, /data-open-platform-pat/)
  await h.events.get('message')({ data: { type: 'tokenUpdated', token: 'other-role' } })
  assert.equal(calls.filter(([url]) => url.endsWith('/whoami')).length, 1)
})

test('Twin plugin sends structured, current Issue actions, waits for matching receipts and clears resolved alerts', async () => {
  const twin = { role: 'contributor', stageId: 'stage-b', primaryRepo: context.repository }
  const h = domHarness({ twin })
  const { window, app, posted, document } = h
  try {
    const target = { action: 'fix_issue_template', kind: 'issue', number: 19, platform: 'gitcode', repository: context.repository }
    const issue = { kind: 'issue', number: 19, state: 'open', stage: 'I0', title: '样本', pendingApproverRoles: [], missingVerificationReceipts: [], remediationAction: target }
    const viewer = { login: 'alice', platform: 'gitcode', role: 'contributor', capabilities: {} }
    Object.assign(app.state, { viewer, activeTab: 'my-work', contributorOverview: { viewer, repository: context.repository, items: [issue] },
      notificationsFeed: { items: [], acknowledgedIds: [] } })
    app.updateAlertState()
    app.state.notificationsFeed.items = [{ ...notice('remediate:issue:19:test'), targetKind: 'issue', targetNumber: 19, remediationAction: target }]
    app.updateAlertState()
    app.renderActiveTab()
    assert.equal(document.getElementById('urgentAlert').hidden, false)
    const button = document.querySelector('[data-twin-action="fix_issue_template"]')
    assert.match(document.querySelector('#sidebarBody').textContent, /补齐原 Issue/)
    assert.doesNotMatch(document.querySelector('#sidebarBody').textContent, /待审批角色|推送新 commit/)
    button.click()
    button.click()
    assert.equal(posted.length, 1)
    assert.equal(posted[0].origin, context.gatewayUrl)
    const task = posted[0].msg
    assert.deepEqual(JSON.parse(JSON.stringify(task.target)), target)
    assert.equal(task.type, 'twin:dispatch')
    assert.equal(task.contextId, '15')
    const receipt = { type: 'twin:receipt', contextId: '15', stageId: 'stage-b', role: 'contributor', requestId: task.requestId, accepted: true }
    function reply(data, origin = context.gatewayUrl) {
      window.dispatchEvent(new window.MessageEvent('message', { source: window.parent, origin, data }))
    }
    reply(receipt, 'https://unrelated.invalid')
    reply({ ...receipt, contextId: '14' })
    assert.doesNotMatch(document.getElementById('toastBar').textContent, /已接单/)
    reply(receipt)
    assert.match(document.getElementById('toastBar').textContent, /已接单/)
    // Contributor board hides decision view panel even when openDecisionView is invoked
    await app.openDecisionView('issue', 19, button, context.repository, 'gitcode')
    assert.equal(document.querySelector('#decisionStage').classList.contains('decision-open'), false)
    // The same milestone id remains in the timeline. Its old actionable popup must disappear.
    app.state.notificationsFeed.items = [{
      ...notice('remediate:issue:19:test', 'unread_dot', 19), targetKind: 'issue',
      severity: 'info', category: 'governance_decision_sync', actionIntent: 'fyi',
    }]
    delete issue.remediationAction
    issue.statusSummary = '规范检查通过'
    app.updateAlertState()
    app.renderActiveTab()
    assert.equal(document.getElementById('urgentAlert').hidden, true)
    assert.equal(document.querySelector('[data-twin-action="fix_issue_template"]'), null)
    assert.equal(document.querySelector('[data-fyi-open-items]'), null, 'FYI open items must live in 动态知会 rather than 待办追踪')
    assert.match(document.querySelector('#sidebarBody').textContent, /已归入「动态知会」/)
  } finally { window.close() }
})


test('Twin uses only its server-provided generation on REST and MCP, including generation zero', async () => {
  for (const generation of [0, 7, undefined]) {
    const twin = generation === undefined ? undefined
      : { stageGeneration: generation, role: 'contributor', stageId: 'stage-b', primaryRepo: context.repository }
    const h = domHarness({ twin })
    try {
      const requests = []
      h.window.fetch = async (url, init) => { requests.push(init); return Response.json({ result: {} }) }
      h.window.history.replaceState({}, '', '?stageGeneration=8888')
      await h.app.apiFetch('/gateway/api/maintainer/drafts/test', { method: 'POST', body: '{}' })
      await h.app.mcpRpcCall('tools/call', {}, true)
      assert.equal(requests.length, 2)
      for (const { headers } of requests) {
        assert.equal(headers['X-Twin-Generation'], twin ? String(generation) : undefined)
        assert.equal(headers['content-type'], 'application/json')
        if (twin) assert.equal(headers.authorization, undefined)
      }
    } finally { h.dom.window.close() }
  }
})

test('a guard hold stays FYI while a structured fix remains actionable, and raw mirror markers stay hidden', async () => {
  const h = domHarness()
  try {
    const item = workItem(42, { kind: 'issue', statusSummary: '触发提交频控，等待人工安全复核' })
    setWork(h, [item, { ...item, number: 43, title: '规范整改', remediationAction: { action: 'fix_issue_template' } }])
    h.app.renderActiveTab()
    assert.equal(h.document.querySelector('[data-fyi-open-items]'), null, 'guard-hold FYI items belong in 动态知会, not 待办追踪')
    assert.doesNotMatch(h.document.querySelector('#sidebarBody').textContent, /work-42/)
    assert.match(h.document.querySelector('#sidebarBody').textContent, /规范整改/)
    assert.match(h.document.querySelector('#sidebarBody').textContent, /你有 1 项待处理/)
    h.window.fetch = async () => Response.json({
      thread: { title: '原始问题', state: 'open', author: 'alice', body: '[Twin Mirror] 内容<!--hidden-->',
        labels: ['needs-human-review'], url: 'javascript:alert(1)' },
      comments: [{ id: 2, actor: 'bob', text: '<!--hidden-->' }],
    })
    const link43 = h.document.querySelector('[data-contrib-open-origin="issue:43"]')
    assert.ok(link43 && link43.textContent.trim() === '查看原帖')
    await h.app.loadThreadModal('issue', 43, 'issue:43')
    await tick()
    const panel = h.document.querySelector('.thread-panel')
    assert.match(panel.textContent, /原始问题/)
    assert.match(panel.textContent, /内容/)
    assert.doesNotMatch(panel.textContent, /Twin Mirror|hidden/)
    assert.equal(panel.querySelector('a'), null)
  } finally { h.dom.window.close() }
})

test('guard hold, manual release, historical remediation and norm pass keep distinct labels after read filtering', () => {
  const h = domHarness()
  try {
    h.app.state.activeTab = 'notices'
    const rows = [
      ['guard-fyi:issue:42:rate_limited', 'governance_decision_sync'],
      ['guard-released:issue:42:receipt', 'governance_decision_sync'],
      ['remediate:issue:42:prev', 'governance_decision_sync'],
      ['unblocked:issue:42', 'gate_unblocked_progress'],
    ]
    h.app.state.notificationsFeed = { items: rows.map(([id, category], i) => ({
      ...notice(id, i === 3 ? 'unread_dot' : 'silent', 42), category, targetKind: 'issue', severity: 'info', actionIntent: 'fyi',
    })) }
    h.app.renderActiveTab()
    h.document.querySelector('[data-notice-filter="unread"]').click()
    const body = h.document.querySelector('#sidebarBody')
    assert.match(body.textContent, /规范检查通过/)
    assert.doesNotMatch(body.textContent, /准入风控|整改提醒|规范检查留痕/)
    h.document.querySelector('[data-notice-filter="read"]').click()
    assert.match(body.textContent, /准入风控知会/)
    assert.match(body.textContent, /准入风控放行/)
    assert.match(body.textContent, /规范检查留痕/)
    assert.doesNotMatch(body.textContent, /规范检查通过|整改提醒/)
  } finally { h.dom.window.close() }
})

test('Twin decision focus keeps verified remediation, toggles scope and survives refresh', async () => {
  const h = domHarness({ twin: { role: 'maintainer', stageId: 'stage-b', primaryRepo: context.repository } })
  try {
    const target = { action: 'fix_issue_template', platform: 'gitcode', repository: context.repository, kind: 'issue', number: 12 }
    h.app.state.viewer = { login: 'eyehwan', platform: 'gitcode', role: 'maintainer', capabilities: { canViewMaintainerInbox: true } }
    setInbox(h, [decisionCard('d12', {
      targetNumbers: [12],
      heldDraft: {
        actionId: 'd12', isPull: false, targetNumber: 12, kind: 'post_comment', proposedBody: '检查',
        structuredReview: {
          metadata: { actionId: 'd12' },
          target: { kind: 'issue', number: 12 },
          step: { stepId: 'issue-check', label: 'Issue 规范检查' },
          analysis: { stepId: 'issue-check', scenarioId: 'issue_missing_info', stepLabel: 'Issue 规范检查', programVerdictLabel: '待补齐', evidence: [], actionSummary: '补齐字段' },
          decisionForm: { defaultOutcome: 'confirm_block', options: [], editableFields: [] },
        },
      },
    })])
    h.app.renderActiveTab()
    const view = { ...decisionFixture(12), kind: 'issue', remediationAction: target, platform: 'gitcode',
      visibility: 'maintainer_full', evaluations: [] }
    view.swimlanes[0].cards[0].title = 'Issue 规范检查'
    h.window.fetch = async () => Response.json(view)
    h.document.querySelector('[data-open-decision="issue:12"][data-focus-step-id="issue-check"]').click()
    await tick()
    const stage = h.document.querySelector('#decisionStage')
    assert.equal(stage.querySelectorAll('.decision-lane').length, 1)
    assert.match(stage.querySelector('.decision-inspection h3').textContent, /决策依据.*Issue 规范检查/)
    stage.querySelector('[data-decision-toggle-scope="all"]').click()
    assert.equal(stage.querySelectorAll('.decision-lane').length, 5)
    stage.querySelector('[data-decision-toggle-scope="focused"]').click()
    delete view.remediationAction
    stage.querySelector('[data-decision-refresh]').click()
    await tick()
    assert.equal(stage.querySelectorAll('.decision-lane').length, 1)
    assert.equal(stage.querySelector('[data-twin-action="fix_issue_template"]'), null)
  } finally { h.window.close() }
})

test('FYI history and active-todo suppression are scoped by host, repository and Issue/PR kind', () => {
  const h = domHarness()
  try {
    const repository = 'org/repo'
    const row = { targetKind: 'issue', targetNumber: 42, repository, platform: 'gitcode', severity: 'info',
      actionIntent: 'fyi', deliveryLevel: 'unread_dot', category: 'governance_decision_sync' }
    const action = { ...row, actionIntent: 'modify', category: 'check_remediation_required', deliveryLevel: 'urgent_popup' }
    Object.assign(h.app.state, {
      activeTab: 'notices',
      repositories: [{ repository, platform: 'gitcode' }, { repository, platform: 'github' }],
      viewer: { platform: 'gitcode', login: 'alice', role: 'contributor', capabilities: {} },
      contributorOverview: { repository, items: [workItem(42, { kind: 'issue', remediationAction: { action: 'fix_issue_template' } })] },
      notificationsFeed: { repository, items: [
        { ...action, notificationId: 'duplicate', title: 'already shown' },
        { ...row, notificationId: 'a', title: 'first' },
        { ...row, notificationId: 'b', title: 'second' },
        { ...action, notificationId: 'other-repo', repository: 'org/other', title: 'another project' },
        { ...action, notificationId: 'other-host', platform: 'github', title: 'another platform' },
        { ...action, notificationId: 'other-kind', targetKind: 'pr', title: 'another kind' },
      ] },
    })
    h.app.renderTabs()
    h.app.renderActiveTab()
    const body = h.document.querySelector('#sidebarBody')
    assert.equal(h.document.querySelector('[data-tab="notices"] .tab-count').textContent, '4')
    assert.equal(body.querySelector('[data-notice-filter="unread"] .seg-count').textContent, '4')
    assert.doesNotMatch(body.textContent, /already shown/)
    assert.match(body.textContent, /聚合 2 条/)
    for (const id of ['other-repo', 'other-host', 'other-kind']) assert.ok(body.querySelector('[data-alert-id="' + id + '"]'))
    body.querySelector('[data-mark-notice-read="a||b"]').click()
    assert.deepEqual([...h.app.state.notificationsFeed.acknowledgedIds], ['a', 'b'])
    body.querySelector('[data-notice-filter="unread"]').click()
    assert.equal(body.querySelectorAll('[data-mark-notice-read]').length, 3)
  } finally { h.window.close() }
})

test('desktop, sidebar-only and Twin stack decision detail and resize relative to the shell', async () => {
  const css = readFileSync(new URL('../media/styles.css', import.meta.url), 'utf8')
  for (const options of [{}, { sidebarOnly: true }, { twin: { role: 'maintainer', stageId: 'stage-b', primaryRepo: context.repository } }]) {
    const { app, document, window } = domHarness(options)
    try {
      document.head.appendChild(document.createElement('style')).textContent = css
      const shell = document.querySelector('#ideShell')
      assert.equal(shell.classList.contains('sidebar-only'), !!options.sidebarOnly)
      const bar = shell.querySelector('.pane-resizer')
      const stage = shell.querySelector('#decisionStage')
      const style = el => window.getComputedStyle(el)
      assert.equal(style(stage).display, 'none')
      assert.equal(style(bar).display, 'none')
      assert.equal(bar.getAttribute('aria-orientation'), 'horizontal')
      window.fetch = async () => Response.json({ ...decisionFixture(), kind: 'issue' })
      await app.openDecisionView('issue', 7)
      assert.equal(style(shell).display, 'grid')
      assert.match(style(shell).gridTemplateRows, /44%.*6px.*1fr/)
      assert.equal(style(bar).cursor, 'row-resize')
      assert.equal(style(stage).display, 'block')
      assert.notEqual(style(stage).position, 'fixed')
      assert.equal(!!stage.querySelector('[data-decision-action]'), !options.twin)
      const key = key => bar.dispatchEvent(new window.KeyboardEvent('keydown', { key }))
      key('ArrowUp')
      assert.equal(bar.getAttribute('aria-valuenow'), '40')
      key('ArrowDown')
      assert.equal(bar.getAttribute('aria-valuenow'), '44')
      shell.getBoundingClientRect = () => ({ top: 100, height: 500 })
      let captured = false
      bar.setPointerCapture = () => { captured = true }
      bar.hasPointerCapture = () => captured
      bar.releasePointerCapture = () => { captured = false }
      const fire = (name, clientY) => bar.dispatchEvent(Object.assign(new window.MouseEvent(name, { clientY }), { pointerId: 1 }))
      for (const end of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        fire('pointerdown', 300)
        fire('pointermove', 400)
        assert.equal(shell.style.getPropertyValue('--twin-top-height'), '60%')
        fire(end, 400)
        fire('pointermove', 100)
        assert.equal(bar.getAttribute('aria-valuenow'), '60')
        assert.equal(captured, false)
      }
      app.closeDecisionView()
      assert.equal(style(stage).display, 'none')
    } finally { window.close() }
  }
})

test('only a concrete row opens from its title or padding, never its controls or selected text', async () => {
  const h = domHarness()
  const { window, document, app } = h
  try {
    const requests = []
    window.fetch = async url => { requests.push(url); return Response.json(decisionFixture()) }
    setWork(h, [workItem(7, { statusSummary: '待整改' })])
    app.renderActiveTab()
    const row = document.querySelector('[data-open-decision="pr:7"]').closest('.collab-card')
    const controls = row.appendChild(document.createElement('div'))
    controls.innerHTML = '<button></button><input><a></a><select></select><textarea></textarea><details><summary></summary></details><label></label><span role="button"></span><span contenteditable="true"></span><div data-appeal-form></div>'
    for (const control of controls.querySelectorAll('*')) control.click()
    const title = row.querySelector('.card-title')
    window.getSelection().selectAllChildren(title)
    title.click()
    assert.equal(requests.length, 0)
    window.getSelection().removeAllRanges()
    title.click()
    await tick()
    assert.equal(requests.length, 1)
    assert.ok(document.querySelector('#decisionStage.decision-open'))
    app.closeDecisionView()
    row.click()
    await tick()
    assert.equal(requests.length, 2)
    app.closeDecisionView()
    setInbox(h, [decisionCard('one'), decisionCard('two', { targetNumbers: [7,8] })])
    app.renderActiveTab()
    document.querySelector('[data-alert-id="two"]').click()
    assert.equal(requests.length, 2)
    document.querySelector('[data-alert-id="one"]').click()
    await tick()
    assert.equal(requests.length, 3)
  } finally { window.close() }
})

test('same decision keeps candidate, a different number, kind or repository resets the tab and candidate', () => {
  const dom = new JSDOM('<main></main>')
  const root = dom.window.document.querySelector('main')
  const renderer = visualizer.mountDecisionVisualizer(root)
  let view = decisionFixture()
  renderer.update(view)
  for (const change of [{ number: 8 }, { repository: 'other/repo' }, { kind: 'issue' }]) {
    root.querySelector('[data-decision-tab="evaluation"]').click()
    root.querySelector('[data-evaluation="triage"]').click()
    root.querySelector('[data-candidate="bob"]').click()
    renderer.update({ ...view })
    assert.match(root.textContent, /候选二/)
    view = { ...view, ...change }
    renderer.update(view)
    assert.equal(root.querySelectorAll('.decision-lane').length, 5)
    root.querySelector('[data-decision-tab="evaluation"]').click()
    assert.ok(root.querySelector('.decision-radar'))
    root.querySelector('[data-evaluation="triage"]').click()
    assert.match(root.textContent, /候选一/)
  }
  renderer.dispose()
  dom.window.close()
})

test('a surrounding disclosure allows row clicks, a disclosure inside the row does not', async () => {
  const h = domHarness()
  const { window, document, app } = h
  try {
    const requests = []
    window.fetch = async url => { requests.push(url); return Response.json(decisionFixture()) }
    app.state.viewer = { login: 'alice', platform: 'gitcode', role: 'maintainer', capabilities: { canViewMaintainerInbox: true } }
    setWork(h, [workItem(7, { state: 'closed' })])
    app.renderActiveTab()
    const group = document.querySelector('details[data-terminal-items]')
    group.open = true
    const row = group.querySelector('[data-decision-row="single"]')
    const detail = row.appendChild(document.createElement('details'))
    detail.innerHTML = '<summary>反馈</summary><span>正文</span>'
    detail.querySelector('summary').click()
    detail.querySelector('span').click()
    assert.equal(requests.length, 0)
    for (const target of [row.querySelector('.card-title'), row]) {
      target.click()
      await tick()
      assert.ok(document.querySelector('#decisionStage.decision-open'))
      app.closeDecisionView()
    }
    assert.equal(requests.length, 2)
    assert.ok(requests.every(url => url.endsWith('/items/pr/7/decision-view')))
  } finally { window.close() }
})

test('decision view links tightly with active list: switches on click, auto-closes when item disappears or tab switches', async () => {
  const h = domHarness()
  const { window, document, app } = h
  try {
    const requested = []
    window.fetch = async url => {
      requested.push(String(url))
      const m = /\/items\/(issue|pr)\/(\d+)\/decision-view/.exec(String(url))
      return Response.json(decisionFixture({ kind: m?.[1] || 'pr', number: Number(m?.[2] || 7), title: `Item #${m?.[2] || 7}` }))
    }
    app.state.viewer = { login: 'alice', platform: 'gitcode', role: 'maintainer', capabilities: { canViewMaintainerInbox: true } }
    setInbox(h, [
      decisionCard('c7', { targetNumbers: [7], heldDraft: { actionId: 'c7', isPull: true, targetNumber: 7, kind: 'post_comment', proposedBody: 'a' } }),
      decisionCard('c8', { targetNumbers: [8], heldDraft: { actionId: 'c8', isPull: true, targetNumber: 8, kind: 'post_comment', proposedBody: 'b' } }),
    ])
    app.renderActiveTab()

    // Click item #7 -> opens decision view and highlights row #7
    const btn7 = document.querySelector('[data-open-decision="pr:7"]')
    btn7.click()
    await tick()
    assert.ok(document.querySelector('#decisionStage.decision-open'))
    assert.ok(btn7.closest('[data-decision-row="single"]').classList.contains('decision-active-row'))

    // Switch to item #8 -> switches decision view and moves active highlight to #8
    const btn8 = document.querySelector('[data-open-decision="pr:8"]')
    btn8.click()
    await tick()
    assert.ok(requested.some(u => u.includes('/items/pr/8/decision-view')))
    assert.ok(!btn7.closest('[data-decision-row="single"]').classList.contains('decision-active-row'))
    assert.ok(btn8.closest('[data-decision-row="single"]').classList.contains('decision-active-row'))

    // Remove item #8 (e.g. closed/resolved) -> decision view auto-closes
    setInbox(h, [
      decisionCard('c7', { targetNumbers: [7], heldDraft: { actionId: 'c7', isPull: true, targetNumber: 7, kind: 'post_comment', proposedBody: 'a' } }),
    ])
    app.renderActiveTab()
    assert.ok(!document.querySelector('#decisionStage.decision-open'), 'evidence card must auto-close when active item leaves the list')

    // Re-open item #7, then switch to non-item tab ('precheck') -> decision view auto-closes
    document.querySelector('[data-open-decision="pr:7"]').click()
    await tick()
    assert.ok(document.querySelector('#decisionStage.decision-open'))
    app.state.activeTab = 'precheck'
    app.renderActiveTab()
    assert.ok(!document.querySelector('#decisionStage.decision-open'), 'evidence card must auto-close on non-item tabs')
  } finally { window.close() }
})

test('contributor todo items without an explicit action button provide a 确定 button for IDE follow-up', async () => {
  // 1) VS Code IDE mode: Issue/PR pending contributor IDE action renders 确定 and sends prompt to Coding Agent
  const hIde = domHarness({ hostState: {} })
  try {
    const { document, app, posted } = hIde
    const viewer = { login: 'alice', platform: 'gitcode', role: 'contributor', capabilities: {} }
    Object.assign(app.state, {
      viewer,
      activeTab: 'my-work',
      notificationsFeed: { items: [], acknowledgedIds: [] },
      contributorOverview: {
        viewer,
        repository: context.repository,
        items: [
          {
            kind: 'issue',
            number: 88,
            state: 'open',
            stage: 'I0',
            title: '缺少重现步骤与日志',
            statusSummary: '规范检查未通过，待补充必填项',
            waitingReason: '缺少环境信息与重现步骤',
            pendingApproverRoles: [],
            missingVerificationReceipts: [],
            nextContributorAction: '请补齐必填项后更新原帖',
            appealEntry: { available: false, instruction: '' },
          },
          {
            kind: 'pr',
            number: 89,
            state: 'open',
            stage: 'P1',
            title: 'fix: missing linked issue',
            statusSummary: 'PR 规范检查未通过，待整改',
            waitingReason: '缺少关联 Issue 说明',
            pendingApproverRoles: [],
            missingVerificationReceipts: [],
            nextContributorAction: '请补充 Fixes #N 关联单号',
            appealEntry: { available: false, instruction: '' },
          },
          {
            kind: 'pr',
            number: 90,
            state: 'open',
            stage: 'P3',
            title: 'has ci diagnosis already',
            statusSummary: 'CI 失败待修复',
            waitingReason: 'GATE-CXX-109 失败',
            pendingApproverRoles: [],
            missingVerificationReceipts: [],
            nextContributorAction: '修复对齐问题',
            appealEntry: { available: false, instruction: '' },
            ciDiagnosis: {
              category: 'code_failure',
              gateRuleId: 'GATE-CXX-109',
              jobName: 'ut',
              summary: 'alignment fail',
              affectedFiles: ['a.cpp'],
              suggestedFix: 'align 32B',
              localCodingAgentCommand: 'fix a.cpp',
            },
          },
        ],
      },
    })
    app.renderActiveTab()
    const btn88 = document.querySelector('[data-contrib-confirm-ide="issue:88"]')
    const btn89 = document.querySelector('[data-contrib-confirm-ide="pr:89"]')
    const btn90 = document.querySelector('[data-contrib-confirm-ide="pr:90"]')
    const ackBtn90 = document.querySelector('[data-contrib-ack-todo="pr:90"]')
    assert.ok(btn88, 'Issue todo without explicit action must show 确定 button')
    assert.equal(btn88.textContent.trim(), '确定')
    assert.ok(btn89, 'PR todo without explicit action must show 确定 button')
    assert.equal(btn90, null, 'PR todo that already has a CI fix action button should not duplicate 确定')
    assert.ok(ackBtn90, 'PR todo with CI fix action must also offer a 确认 button to clear unread state')

    // Seed an unread notification for issue #88 and confirm that clicking 确定 clears both todo unread badge and notice unread state
    app.state.notificationsFeed = {
      items: [{ ...notice('remediate:issue:88:init'), targetKind: 'issue', targetNumber: 88 }],
      acknowledgedIds: [],
    }
    app.renderTabs()
    assert.equal(document.querySelector('[data-tab="my-work"] .tab-count').textContent.trim(), '3')

    btn88.click()
    const sent = posted.find(m => m.type === 'sendToCodingAgent')
    assert.ok(sent, 'clicking 确定 in VS Code mode should send prompt to IDE Coding Agent')
    assert.match(sent.prompt, /Issue #88/)
    assert.match(sent.prompt, /预检通过后更新/)
    assert.equal(document.querySelector('[data-tab="my-work"] .tab-count').textContent.trim(), '2', 'confirming issue #88 must decrement unread todo badge')
    assert.ok(app.state.notificationsFeed.acknowledgedIds.includes('remediate:issue:88:init'), 'confirming todo must mark linked notice as read')
    assert.ok(document.querySelector('[data-confirmed-todo-items]'), 'confirmed todo moves into collapsible confirmed section')

    // Confirm PR #90 via its 确认 button -> unread badge decrements to 1
    document.querySelector('[data-contrib-ack-todo="pr:90"]').click()
    assert.equal(document.querySelector('[data-tab="my-work"] .tab-count').textContent.trim(), '1')

    // Contributor tabs exclude 提交预检 and 生效仓规
    assert.equal(document.querySelector('[data-tab="precheck"]'), null, 'contributor board must hide 提交预检 tab')
    assert.equal(document.querySelector('[data-tab="contract"]'), null, 'contributor board must hide 生效仓规 tab')

    // If issue #88 receives a new remote verification status (fingerprint changes), it automatically resurfaces as unread todo
    // and displays exact verification evidence copy instead of 规范修正
    app.state.contributorOverview.items[0].issueVerification = { verdict: 'needs_info', summary: '缺少源码证据' }
    app.state.contributorOverview.items[0].statusSummary = '有效性验证：待补充有效复现依据'
    app.renderTabs()
    app.renderActiveTab()
    assert.equal(document.querySelector('[data-tab="my-work"] .tab-count').textContent.trim(), '2')
    const sidebarText = document.querySelector('#sidebarBody').textContent
    assert.match(sidebarText, /待补充复现证据/)
    assert.match(sidebarText, /有效性验证：待你补充有效复现依据/)
    assert.doesNotMatch(sidebarText, /待你补充信息 \/ 修正原帖规范/)
  } finally { hIde.window.close() }

  // 2) Twin Studio embedded mode: PR todo without explicit action dispatches structured prepare_ide_followup to CLI
  const twin = { stageGeneration: 1, role: 'contributor', stageId: 'stage-a', primaryRepo: context.repository }
  const hTwin = domHarness({ twin })
  try {
    const { document, app, posted } = hTwin
    const viewer = { login: 'alice', platform: 'gitcode', role: 'contributor', capabilities: {} }
    Object.assign(app.state, {
      viewer,
      activeTab: 'my-work',
      notificationsFeed: { items: [], acknowledgedIds: [] },
      contributorOverview: {
        viewer,
        repository: context.repository,
        items: [
          {
            kind: 'pr',
            number: 91,
            state: 'open',
            stage: 'P1',
            title: 'unprechecked PR',
            statusSummary: 'PR 规范检查未通过，待整改',
            waitingReason: '缺少关联 Issue',
            pendingApproverRoles: [],
            missingVerificationReceipts: [],
            nextContributorAction: '请补齐 PR 描述并关联 Issue',
            appealEntry: { available: false, instruction: '' },
          },
        ],
      },
    })
    app.renderActiveTab()
    const btn91 = document.querySelector('[data-contrib-confirm-ide="pr:91"]')
    assert.ok(btn91, 'Twin Studio PR todo without explicit action must show 确定 button')
    btn91.click()
    assert.equal(posted.length, 1)
    assert.equal(posted[0].msg.type, 'twin:dispatch')
    assert.deepEqual(JSON.parse(JSON.stringify(posted[0].msg.target)), {
      action: 'prepare_ide_followup',
      kind: 'pr',
      number: 91,
      platform: 'gitcode',
      repository: context.repository,
    })
  } finally { hTwin.window.close() }
})

test('delegated repo_pool backup cards do not trigger urgent popups for non-owners while assigned_to_me and unassigned repo_pool cards still alert', () => {
  const base = evaluateAlerts({}, snapshot())
  // Card routed to another owner (`compass-committer-test`) appearing in non-owner Maintainer's `repo_pool`
  const delegatedPool = {
    ...card(),
    cardId: 'card-delegated',
    routingBucket: 'repo_pool',
    routedMaintainers: ['compass-committer-test'],
  }
  const quiet = evaluateAlerts(base, snapshot([], [delegatedPool]))
  assert.equal(quiet.pendingUrgentAlert, null, 'delegated repo_pool backup card must not trigger an urgent popup')
  assert.equal(quiet.urgentCount, 0)

  // Unassigned `repo_pool` card (`routedMaintainers: []`) still alerts maintainers
  const unassignedPool = {
    ...card(),
    cardId: 'card-unassigned',
    routingBucket: 'repo_pool',
    routedMaintainers: [],
  }
  const alerted = evaluateAlerts(quiet, snapshot([], [delegatedPool, unassignedPool]))
  assert.equal(alerted.pendingUrgentAlert?.targetId, 'card-unassigned')
  assert.equal(alerted.urgentCount, 1)

  // Card routed directly to viewer (`assigned_to_me`) always alerts
  const mine = {
    ...card(),
    cardId: 'card-mine',
    routingBucket: 'assigned_to_me',
    routedMaintainers: ['alice'],
  }
  const mineAlerted = evaluateAlerts(base, snapshot([], [mine]))
  assert.equal(mineAlerted.pendingUrgentAlert?.targetId, 'card-mine')
  assert.equal(mineAlerted.urgentCount, 1)
})
