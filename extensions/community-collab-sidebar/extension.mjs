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
export class CommunitySidebarProvider {
  constructor(context, { fetchImpl = globalThis.fetch, pollIntervalMs = 30_000, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval } = {}) {
    this.context = context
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
      this.view.webview.postMessage({ type: 'navigateToAlert', scopeKey, targetTab: alert.targetTab, targetId: alert.targetId })
    }
  }
  async receiveAlertState(msg) {
    if (!msg.gatewayUrl || !msg.repository || !msg.viewerLogin) return
    // A webview cannot redirect the SecretStorage credential to a different origin.
    if (msg.gatewayUrl.replace(/\/+$/, '') !== this.getGatewayUrl().replace(/\/+$/, '')) return
    const context = { gatewayUrl: msg.gatewayUrl, repository: msg.repository, platform: msg.platform ?? '', login: msg.viewerLogin,
      canViewMaintainerInbox: Boolean(msg.canViewMaintainerInbox) }
    const key = buildAlertScopeKey(context)
    if (!this.alertContext || key !== buildAlertScopeKey(this.alertContext)) ++this.epoch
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
    if (this.timer) this.clearIntervalImpl(this.timer)
    this.timer = undefined
    this.probeController?.abort()
    for (const disposable of this.disposables.splice(0)) disposable.dispose()
    this.view = undefined
  }
  dispose() { this.disposeView(); providers.delete(this) }

  getGatewayUrl() {
    return vscode.workspace.getConfiguration('communityCollab').get('gatewayUrl', 'http://127.0.0.1:3088')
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
      if (webviewView.visible) this.syncToWebview()
      this.updatePolling()
    }), webviewView.onDidDispose(() => this.disposeView()))
    this.disposables.push(webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'syncAlertState') { await this.receiveAlertState(msg); return }
      if (msg.type === 'saveThemeMode') {
        // Appearance is a per-user preference, kept across workspaces.
        if (['light', 'dark', 'system'].includes(msg.mode)) await this.themeStore().update('communityCollab.themeMode', msg.mode)
        return
      }
      if (msg.type === 'requestAlertState') {
        if (this.alertContext && msg.scopeKey === buildAlertScopeKey(this.alertContext)) this.syncToWebview()
        return
      }
      if (msg.type === 'clearAlertContext') {
        ++this.epoch
        this.alertContext = null
        this.probeController?.abort()
        this.setBadge(0)
        this.updatePolling()
        return
      }
      if (msg.type === 'savePat'  && typeof msg.token === 'string') {
        ++this.epoch
        this.savedToken = msg.token.trim()
        await this.context.secrets.store(SECRET_KEY, this.savedToken)
        this.updatePolling()
        vscode.window.showInformationMessage('GitCode 个人访问令牌已安全保存至 IDE SecretStorage。')
      }

      if (msg.type === 'sendToCodingAgent' && typeof msg.prompt === 'string') {
        let chatOpened = false
        try {
          await vscode.commands.executeCommand('workbench.action.chat.open', { query: msg.prompt })
          chatOpened = true
        } catch {
          chatOpened = false
        }
        try {
          await vscode.env.clipboard.writeText(msg.prompt)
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
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('communityCollab.sidebarView', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  )

  context.subscriptions.push(
    vscode.commands.registerCommand('communityCollab.setGitcodePat', async () => {
      const pat = await vscode.window.showInputBox({
        title: '设置 GitCode Personal Access Token',
        prompt: '用于调用 /api/v5/user 校验社区身份与 OWNERS / SIG 权限（仅存于本机 SecretStorage）',
        password: true,
        ignoreFocusOut: true,
      })
      if (pat !== undefined) {
        ++provider.epoch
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
      const gatewayUrl = provider.getGatewayUrl()
      const snippet = JSON.stringify({
        mcpServers: {
          'community-collab-gateway': {
            url: `${gatewayUrl}/mcp`,
            headers: {
              Authorization: 'Bearer ${env:GITCODE_PERSONAL_TOKEN}',
            },
          },
        },
      }, null, 2)
      await vscode.env.clipboard.writeText(snippet)
      vscode.window.showInformationMessage('已复制 MCP Server 接入配置（兼容 Antigravity / VS Code / Cursor / OpenCode）。')
    }),
  )

  context.subscriptions.push(
    vscode.commands.registerCommand('communityCollab.openStandalonePreview', async () => {
      await vscode.env.openExternal(vscode.Uri.parse(provider.getGatewayUrl()))
    }),
  )
}

export function deactivate() { for (const provider of [...providers]) provider.dispose() }
