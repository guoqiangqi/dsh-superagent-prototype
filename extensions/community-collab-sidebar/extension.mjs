/**
 * VS Code / Antigravity / OpenCode Compatible Sidebar Extension Host (`extension.mjs`).
 *
 * Mounts the shared Webview UI (`media/index.html`) inside the IDE sidebar, stores GitCode PATs
 * exclusively in VS Code `SecretStorage`, forwards `@community-collab` repair/triage prompts directly
 * into the active IDE Coding Agent chat (or clipboard fallback), and opens `RepoPolicySchema`-validated
 * `.community-workflow/policy.yaml` drafts as untitled YAML documents for manual PR submission (`SA-COMP-06`).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as vscode from 'vscode'
import { buildAlertScopeKey, buildWorkspaceAlertSnapshot, evaluateAlerts, mergeAlertState } from './media/alert-engine.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const SECRET_KEY = 'communityCollab.gitcodePat'

const providers = new Set()
export class DecisionInspectorPanel {
  constructor(provider) { this.provider = provider; this.requestSeq = 0; this.ready = false; this.pending = null; this.panel = null; this.target = null }
  clear() {
    ++this.requestSeq; this.target = null; this.pending = null; this.allowedPrompts = new Set()
    this.panel?.webview.postMessage({ type: 'clearDecisionView' })
  }
  theme(mode) { this.panel?.webview.postMessage({ type: 'themeMode', mode }) }
  dispose() { this.clear(); const panel = this.panel; this.panel = null; panel?.dispose() }
  ensurePanel() {
    if (this.panel) { this.panel.reveal(vscode.ViewColumn.Beside); return }
    const mediaRoot = vscode.Uri.file(join(HERE, 'media'))
    const panel = vscode.window.createWebviewPanel('communityCollab.decisionInspector', '决策轨迹与依据', vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [mediaRoot] })
    this.panel = panel; this.ready = false
    const uri = file => String(panel.webview.asWebviewUri(vscode.Uri.file(join(HERE, 'media', file))))
    const css = uri('styles.css'); const renderer = uri('decision-visualizer.mjs')
    // Independent HTML: neither the bootstrap nor any credential is copied from the sidebar.
    panel.webview.html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="${css}"></head><body class="decision-inspector-body"><main id="inspector"></main><script type="module">
      import { mountDecisionVisualizer } from '${renderer}';
      const api = acquireVsCodeApi();
      let mode = 'system';
      function theme() { const light = mode === 'light' || (mode === 'system' && (document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light'))); document.documentElement.setAttribute('data-theme', light ? 'light' : 'dark'); document.documentElement.setAttribute('data-theme-mode', mode); }
      new MutationObserver(theme).observe(document.body, { attributes: true, attributeFilter: ['class'] });
      const renderer = mountDecisionVisualizer(document.getElementById('inspector'), { onRefresh: () => api.postMessage({ type: 'refreshDecisionInspector' }), onClose: () => api.postMessage({ type: 'closeDecisionInspector' }), onSendToAgent: prompt => api.postMessage({ type: 'sendToCodingAgent', prompt }) });
      window.addEventListener('message', ({data}) => { if (data.type === 'renderDecisionView') renderer.update(data.view, { focus: data.focus }); if (data.type === 'clearDecisionView') renderer.clear(); if (data.type === 'inspectorError') { renderer.clear(); document.getElementById('inspector').textContent = data.message; } if (data.type === 'themeMode') { mode = data.mode; theme(); } });
      theme(); api.postMessage({ type: 'inspectorReady' });
    </script></body></html>`
    panel.onDidDispose(() => { if (this.panel === panel) { this.clear(); this.panel = null; this.ready = false } })
    panel.webview.onDidReceiveMessage(async msg => {
      if (this.panel !== panel) return
      if (msg?.type === 'inspectorReady') {
        this.ready = true; this.theme(this.provider.themeStore().get('communityCollab.themeMode', 'system'))
        if (this.pending) panel.webview.postMessage(this.pending)
        this.pending = null
      } else if (msg?.type === 'refreshDecisionInspector' && this.target) await this.open(this.target)
      else if (msg?.type === 'closeDecisionInspector') this.dispose()
      else if (msg?.type === 'sendToCodingAgent' && typeof msg.prompt === 'string') {
        // Only prompts from the latest authorized payload may leave this panel.
        if (this.allowedPrompts?.has(msg.prompt)) await this.provider.sendToCodingAgent(msg.prompt)
      }
    })
  }
  async open(target) {
    const { repository, platform, kind, number } = target ?? {}
    const cleanPlatform = (platform === 'github' || platform === 'gitcode' || platform === 'atomgit') ? platform : undefined
    if (!['issue', 'pr'].includes(kind) || !Number.isSafeInteger(number) || number < 1
      || typeof repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || repository.split('/').some(p => p === '.' || p === '..')) return
    if (this.provider.alertContext && this.provider.alertContext.repository !== '__all__' && this.provider.alertContext.repository !== repository) return
    if (!this.provider.savedToken) {
      const readSeq = ++this.requestSeq; const readEpoch = this.provider.epoch
      const savedToken = await this.provider.context.secrets.get(SECRET_KEY) ?? ''
      if (readSeq !== this.requestSeq || readEpoch !== this.provider.epoch) return
      this.provider.savedToken = savedToken
    }
    if (!this.provider.savedToken) return
    this.ensurePanel()
    const focus = Object.fromEntries(['stepId', 'scenarioId', 'stepLabel']
      .filter(key => typeof target.focus?.[key] === 'string' && target.focus[key].trim())
      .map(key => [key, target.focus[key].slice(0, 160)]))
    this.target = { repository, ...(cleanPlatform ? { platform: cleanPlatform } : {}), kind, number,
      ...(Object.keys(focus).length ? { focus } : {}) }
    const seq = ++this.requestSeq; const epoch = this.provider.epoch; const token = this.provider.savedToken; const panel = this.panel
    this.allowedPrompts = new Set(); this.pending = null; panel.webview.postMessage({ type: 'clearDecisionView' })
    const current = () => seq === this.requestSeq && epoch === this.provider.epoch && token === this.provider.savedToken && this.panel === panel
    try {
      const baseUrl = this.provider.getGatewayUrl().replace(/\/+$/, '')
      const headers = { Authorization: `Bearer ${token}`, 'X-Community-Repo': repository, ...(cleanPlatform ? { 'X-Community-Platform': cleanPlatform } : {}) }
      const res = await this.provider.fetchImpl(`${baseUrl}/gateway/api/items/${kind}/${number}/decision-view`, { headers })
      if (!res.ok) {
        const errPayload = await res.json().catch(() => ({}))
        const detail = typeof errPayload?.error === 'string' && errPayload.error.trim() ? `：${errPayload.error.trim()}` : ''
        throw new Error(`决策轨迹加载失败（HTTP ${res.status}${detail}）`)
      }
      const view = await res.json()
      if (!current()) return
      this.allowedPrompts = new Set((view.nextActions ?? []).map(a => a.prompt))
      const message = { type: 'renderDecisionView', view, focus: this.target.focus }
      if (this.ready) panel.webview.postMessage(message); else this.pending = message
    } catch (error) {
      if (!current()) return
      const message = { type: 'inspectorError', message: error instanceof Error ? error.message : '决策轨迹加载失败' }
      if (this.ready) panel.webview.postMessage(message); else this.pending = message
    }
  }
}

export class CommunitySidebarProvider {
  constructor(context, { fetchImpl = globalThis.fetch, pollIntervalMs = 30_000, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval } = {}) {
    this.context = context
    this.inspector = new DecisionInspectorPanel(this)
    this.view = undefined
    this.fetchImpl = fetchImpl
    this.pollIntervalMs = pollIntervalMs
    this.setIntervalImpl = setIntervalImpl
    this.clearIntervalImpl = clearIntervalImpl
    this.alertScopes = context.workspaceState.get('communityCollab.alertScopes', {})
    this.alertContext = null
    this.savedToken = ''
    this.epoch = 0
    this.disposables = []
    this.pollBusy = false
    providers.add(this)
  }

  persist() { return this.context.workspaceState.update('communityCollab.alertScopes', this.alertScopes) }
  themeStore() { return this.context.globalState ?? this.context.workspaceState }
  setBadge(count) {
    if (this.view) this.view.badge = count > 0 ? { value: count, tooltip: `${count} 条未读社区动态` } : undefined
  }
  syncToWebview(rejected = false) {
    if (!this.alertContext || !this.view) return
    const scopeKey = buildAlertScopeKey(this.alertContext)
    this.view.webview.postMessage({ type: 'syncAlertStateFromHost', scopeKey, alertState: this.alertScopes[scopeKey] ?? {}, rejected })
  }
  async present(alert, scopeKey, previousSeen = []) {
    if (!alert?.eventIds?.some(id => !previousSeen.includes(id))) return
    const choice = await vscode.window.showWarningMessage(alert.summary, '立即查看')
    if (choice === '立即查看' && this.view && this.alertContext && scopeKey === buildAlertScopeKey(this.alertContext)) {
      await vscode.commands.executeCommand('communityCollab.sidebarView.focus')
      this.view.show?.(true)
      this.syncToWebview()
      this.view.webview.postMessage({
        type: 'navigateToAlert',
        scopeKey,
        targetTab: alert.targetTab,
        targetId: alert.targetId,
        targetKind: alert.targetKind ?? null,
        targetNumber: alert.targetNumber ?? null,
        targetRepository: alert.targetRepository ?? '',
        targetPlatform: alert.targetPlatform ?? '',
      })
    }
  }
  async receiveAlertState(msg) {
    if (!msg.gatewayUrl || !msg.repository || !msg.viewerLogin) return
    // A webview cannot redirect the SecretStorage credential to a different origin.
    if (msg.gatewayUrl.replace(/\/+$/, '') !== this.getGatewayUrl().replace(/\/+$/, '')) return
    const context = { gatewayUrl: msg.gatewayUrl, repository: msg.repository, platform: msg.platform ?? '', login: msg.viewerLogin,
      canViewMaintainerInbox: Boolean(msg.canViewMaintainerInbox) }
    const key = buildAlertScopeKey(context)
    if (!this.alertContext || key !== buildAlertScopeKey(this.alertContext)) { ++this.epoch; this.inspector.clear() }
    this.alertContext = context
    const previous = this.alertScopes[key] ?? {}
    // Compare-and-swap: delayed page snapshots cannot replace a newer host poll.
    if ((msg.baseRevision ?? 0) !== (previous.revision ?? 0)) {
      this.alertScopes[key] = mergeAlertState(previous, { ...previous, cardEpochs: msg.cardEpochs })
      this.persist()
      this.syncToWebview(true)
      this.updatePolling()
      return
    }
    this.alertScopes[key] = mergeAlertState(previous, { initialized: true, revision: (previous.revision ?? 0) + 1,
      activeCardIds: msg.activeCardIds ?? [], cardEpochs: msg.cardEpochs ?? {}, seenUrgentIds: msg.seenUrgentIds,
      unreadCount: msg.unreadCount, urgentCount: msg.urgentCount })
    this.setBadge(msg.unreadCount)
    this.persist()
    this.syncToWebview()
    this.updatePolling()
    await this.present(msg.pendingUrgentAlert, key, previous.seenUrgentIds)
  }
  updatePolling() {
    if (this.timer) { this.clearIntervalImpl(this.timer); this.timer = undefined }
    // On-demand activation is retained: polling only starts after the sidebar was first opened.
    if (this.view && !this.view.visible && this.savedToken && this.alertContext) {
      this.timer = this.setIntervalImpl(() => { void this.probe() }, this.pollIntervalMs)
    }
  }
  async probe() {
    if (this.pollBusy || !this.view || this.view.visible || !this.savedToken || !this.alertContext) return
    this.pollBusy = true
    const context = this.alertContext
    const key = buildAlertScopeKey(context)
    const epoch = this.epoch
    const token = this.savedToken
    const controller = new AbortController()
    this.probeController = controller
    const timeout = setTimeout(() => controller.abort(), 20_000)
    try {
      const isAllRepos = context.repository === '__all__'
      const endpoint = isAllRepos
        ? '/gateway/api/workspace/summary'
        : (context.canViewMaintainerInbox ? '/gateway/api/maintainer/inbox' : '/gateway/api/notifications')
      const res = await this.fetchImpl(`${context.gatewayUrl}${endpoint}`, { headers: {
        Authorization: `Bearer ${token}`,
        ...(isAllRepos ? {} : { 'X-Community-Repo': context.repository }),
        ...(!isAllRepos && context.platform ? { 'X-Community-Platform': context.platform } : {}),
      }, signal: controller.signal })
      if (!res.ok) return
      const data = await res.json()
      if (!this.view || this.view.visible || epoch !== this.epoch || token !== this.savedToken) return
      const previous = this.alertScopes[key] ?? {}
      const snapshot = isAllRepos
        ? buildWorkspaceAlertSnapshot(data)
        : { repository: context.repository, cards: data.cards ?? [],
            items: data.notifications ?? data.items ?? [], acknowledgedIds: data.acknowledgedNotificationIds ?? data.acknowledgedIds ?? [] }
      const next = evaluateAlerts(previous, snapshot)
      this.alertScopes[key] = { ...next, pendingUrgentAlert: null }
      this.setBadge(next.unreadCount)
      this.persist()
      await this.present(next.pendingUrgentAlert, key, previous.seenUrgentIds)
    } catch { /* Background reconnect is silent; keep the baseline and try next interval. */ }
    finally { clearTimeout(timeout); this.pollBusy = false; if (this.probeController === controller) this.probeController = undefined }
  }
  disposeView() {
    ++this.epoch
    this.inspector.clear()
    if (this.timer) this.clearIntervalImpl(this.timer)
    this.timer = undefined
    this.probeController?.abort()
    for (const disposable of this.disposables.splice(0)) disposable.dispose()
    this.view = undefined
  }
  dispose() { this.inspector.dispose(); this.disposeView(); providers.delete(this) }

  async sendToCodingAgent(prompt) {
        let chatOpened = false
        try {
          await vscode.commands.executeCommand('workbench.action.chat.open', { query: prompt })
          chatOpened = true
        } catch {
          chatOpened = false
        }
        try {
          await vscode.env.clipboard.writeText(prompt)
          if (!chatOpened) {
            vscode.window.showInformationMessage('协同指令已复制至剪贴板，请直接在当前 IDE Coding Agent 对话框粘贴执行。')
          }
        } catch (err) {
          if (!chatOpened) {
            const notify = vscode.window.showErrorMessage ?? vscode.window.showInformationMessage
            notify(`派发协同指令失败：${err instanceof Error ? err.message : String(err)}`)
          }
        }
  }

  getGatewayUrl() {
    return String(vscode.workspace.getConfiguration('communityCollab').get('gatewayUrl', 'http://127.0.0.1:3088') || '').replace(/\/+$/, '')
  }

  async resolveWebviewView(webviewView) {
    this.disposeView()
    this.view = webviewView
    const mediaRoot = vscode.Uri.file(join(HERE, 'media'))
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [mediaRoot],
    }

    const cssUri = webviewView.webview.asWebviewUri(vscode.Uri.file(join(HERE, 'media', 'styles.css')))
    const jsUri = webviewView.webview.asWebviewUri(vscode.Uri.file(join(HERE, 'media', 'app.mjs')))
    const savedToken = await this.context.secrets.get(SECRET_KEY) ?? ''
    this.savedToken = savedToken
    const gatewayUrl = this.getGatewayUrl()

    let html = readFileSync(join(HERE, 'media', 'index.html'), 'utf8')
    html = html
      .replace('./styles.css', String(cssUri))
      .replace('./app.mjs', String(jsUri))
      .replace(
        '<!--__VSCODE_BOOTSTRAP__-->',
        `<script>window.__COMMUNITY_BOOTSTRAP__ = ${JSON.stringify({
          embedMode: 'sidebar',
          gatewayUrl,
          initialToken: savedToken,
          alertScopes: this.alertScopes,
          themeMode: this.themeStore().get('communityCollab.themeMode', 'system'),
        })};</script>`,
      )

    webviewView.webview.html = html

    this.disposables.push(webviewView.onDidChangeVisibility(() => {
      ++this.epoch
      this.inspector.clear()
      if (webviewView.visible) this.syncToWebview()
      this.updatePolling()
    }), webviewView.onDidDispose(() => this.disposeView()))
    this.disposables.push(webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'openDecisionInspector') { await this.inspector.open(msg); return }
      if (msg.type === 'syncAlertState') { await this.receiveAlertState(msg); return }
      if (msg.type === 'saveThemeMode') {
        // Appearance is a per-user preference, kept across workspaces.
        if (['light', 'dark', 'system'].includes(msg.mode)) { await this.themeStore().update('communityCollab.themeMode', msg.mode); this.inspector.theme(msg.mode) }
        return
      }
      if (msg.type === 'requestAlertState') {
        if (this.alertContext && msg.scopeKey === buildAlertScopeKey(this.alertContext)) this.syncToWebview()
        return
      }
      if (msg.type === 'clearAlertContext') {
        ++this.epoch
        this.inspector.clear()
        this.alertContext = null
        this.probeController?.abort()
        this.setBadge(0)
        this.updatePolling()
        return
      }
      if (msg.type === 'savePat'  && typeof msg.token === 'string') {
        ++this.epoch
        this.inspector.clear()
        this.savedToken = msg.token.trim()
        await this.context.secrets.store(SECRET_KEY, this.savedToken)
        this.updatePolling()
        vscode.window.showInformationMessage('个人访问令牌 (PAT) 已安全保存至 IDE SecretStorage。')
      }

      if (msg.type === 'sendToCodingAgent' && typeof msg.prompt === 'string') {
        await this.sendToCodingAgent(msg.prompt)
      }

      if (msg.type === 'openYamlDraft' && typeof msg.yamlText === 'string') {
        try {
          const doc = await vscode.workspace.openTextDocument({
            language: 'yaml',
            content: msg.yamlText,
          })
          await vscode.window.showTextDocument(doc, { preview: false })
          vscode.window.showInformationMessage('已在编辑器打开通过 Schema 校验的 policy.yaml 草稿，请人工核对后提 PR 合入受保护主干。')
        } catch (err) {
          const notify = vscode.window.showErrorMessage ?? vscode.window.showInformationMessage
          notify(`打开 policy.yaml 草稿失败：${err instanceof Error ? err.message : String(err)}`)
        }
      }

      if (msg.type === 'copyText' && typeof msg.text === 'string') {
        await vscode.env.clipboard.writeText(msg.text)
        const noticeText = typeof msg.notice === 'string' && msg.notice.trim() ? msg.notice : '已复制到剪贴板。'
        vscode.window.showInformationMessage(noticeText)
      }
    }))
    this.updatePolling()
  }
}

export function activate(context) {
  const provider = new CommunitySidebarProvider(context)
  context.subscriptions.push(provider)
  context.subscriptions.push(vscode.commands.registerCommand('communityCollab.openDecisionInspector', target => provider.inspector.open(target)))
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('communityCollab.sidebarView', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  )

  context.subscriptions.push(
    vscode.commands.registerCommand('communityCollab.setGitcodePat', async () => {
      const pat = await vscode.window.showInputBox({
        title: '设置 GitCode / GitHub Personal Access Token',
        prompt: '用于调用 /api/v5/user 校验社区身份与 OWNERS / SIG 权限（仅存于本机 SecretStorage）',
        password: true,
        ignoreFocusOut: true,
      })
      if (pat !== undefined) {
        ++provider.epoch
        provider.inspector.clear()
        provider.savedToken = pat.trim()
        provider.alertContext = null
        provider.setBadge(0)
        provider.updatePolling()
        await context.secrets.store(SECRET_KEY, pat.trim())
        provider.view?.webview.postMessage({ type: 'tokenUpdated', token: pat.trim() })
      }
    }),
  )

  context.subscriptions.push(
    vscode.commands.registerCommand('communityCollab.copyMcpConfig', async () => {
      const gatewayUrl = provider.getGatewayUrl().replace(/\/+$/, '')
      const savedToken = (provider.savedToken || '').trim()
      const snippet = JSON.stringify({
        mcpServers: {
          'community-collab-gateway': {
            url: `${gatewayUrl}/mcp`,
            headers: {
              Authorization: savedToken ? `Bearer ${savedToken}` : 'Bearer <YOUR_PERSONAL_ACCESS_TOKEN>',
            },
          },
        },
      }, null, 2)
      await vscode.env.clipboard.writeText(snippet)
      const hint = savedToken
        ? '已复制 MCP Server 接入配置（已填入当前已认证令牌，直接粘贴即可使用，注意勿提交到代码库）。'
        : '已复制 MCP Server 接入配置，请将 <YOUR_PERSONAL_ACCESS_TOKEN> 替换为你的个人访问令牌后再保存。'
      vscode.window.showInformationMessage(hint)
    }),
  )

  context.subscriptions.push(
    vscode.commands.registerCommand('communityCollab.openStandalonePreview', async () => {
      await vscode.env.openExternal(vscode.Uri.parse(provider.getGatewayUrl()))
    }),
  )
}

export function deactivate() { for (const provider of [...providers]) provider.dispose() }
