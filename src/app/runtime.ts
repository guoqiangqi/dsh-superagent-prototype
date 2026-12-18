import { recordDispatchEvent } from './dispatch-event-recorder.ts'
/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { lockSync } from 'proper-lockfile'
import { Engine, key, reasonText, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { draftReviewRelay, enrichRelayWithRepository, eventNotice, followupNotice, takeoverRelay, type RepositoryIdentity } from './notices.ts'
import { ForgeRegistry, type Forge, type ForgeItem } from '../hosting/forge.ts'
import { GithubForge } from '../hosting/github-forge.ts'
import { GitcodeForge } from '../hosting/gitcode-forge.ts'
import { gitcodeApiBase } from '../hosting/gitcode-api.ts'
import { ExternalFileCache } from '../hosting/roster.ts'
import { pullEndNotices } from '../plugins/github-watch/github-pull.ts'
import { readRepositoryPath } from '../plugins/github-watch/github-read.ts'
import { clientOf } from '../plugins/gitcode-watch/gitcode-channel.ts'
import { gitcodePullEndNotices } from '../plugins/gitcode-watch/gitcode-pr.ts'
import { gitcodeThreadKey } from '../plugins/gitcode-watch/gitcode-trigger.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../plugins/feishu-watch/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { CorpusStore } from '../analysis/corpus.ts'
import { resolveAnalysisModel } from '../analysis/judge.ts'
import { CommunityDispatch } from './community-dispatch.ts'
import { DedupDispatch } from './dedup-dispatch.ts'
import { IssueCheckDispatch } from './issue-check-dispatch.ts'
import { PolicyEngineBridge, type PolicyEngineBridgeOptions, type DraftResolutionEvent } from './policy-engine-bridge.ts'
import { WorkflowDispatch } from './workflow-dispatch.ts'
import { classifyModules, classifyReviewComment, judgeIntent, readMention } from './intent.ts'
import { classify } from '../workflow/task.ts'
import { IssueConfirmation } from './issue-confirm.ts'
import { ReviewDispatch } from './review-dispatch.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly policyEngine: PolicyEngineBridge
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  private readonly corpus: CorpusStore
  private readonly dedup: DedupDispatch
  private readonly community: CommunityDispatch
  private readonly mountHttp: boolean
  private readonly inFlight = new Set<Promise<unknown>>()
  private readonly itemCache = new Map<string, { item: ForgeItem; at: number }>()
  private readonly buildMcpTarget: (sourceOverride?: 'gitcode' | 'github') => Record<string, unknown>
  private mcpGateway?: { close(): void; closeAsync?: () => Promise<void> }
  private mcpGatewayMount?: Promise<void>
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(
    ctx: Context,
    readonly machine: Machine,
    restart: () => void,
    options: {
      mountHttp?: boolean
      serviceName?: string
      beforeInit?: (runtime: Runtime) => void
      initialCommunityYaml?: string
      initialCommunityLayers?: PolicyEngineBridgeOptions['initialCommunityLayers']
      initialCommunitySources?: PolicyEngineBridgeOptions['initialCommunitySources']
      isChildRuntime?: boolean
      forwardPrimaryRelay?: (requestId: string, payload: string) => void
      resolveProjectMcpTarget?: (selector: string) => Record<string, unknown> | undefined
      listProjectMcpSummary?: () => readonly { readonly id: string; readonly repository: string; readonly platform?: 'gitcode' | 'github' }[]
    } = {},
  ) {
    super(ctx, (options.serviceName ?? 'orchestrator') as 'orchestrator')
    this.mountHttp = options.mountHttp ?? true
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    let openedCorpus: CorpusStore | undefined
    let openedMcpGateway: { close(): void; closeAsync?: () => Promise<void> } | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const corpus = openedCorpus = this.corpus = new CorpusStore(join(machine.stateDir, 'corpus.sqlite'))
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const github = () => !setup.configured() || !!setup.deployment.github
      const gitcode = () => setup.configured() && !!setup.deployment.gitcode
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu, github, gitcode)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const rosterCache = new ExternalFileCache(180_000)
      let forgesRef: ForgeRegistry | undefined
      let recheckTail = Promise.resolve()
      let resumeAfterDraftUnblock: ((ev: DraftResolutionEvent) => void) | undefined
      let workflowRef: WorkflowDispatch | undefined
      let reviewsRef: ReviewDispatch | undefined
      const policyEngine = this.policyEngine = new PolicyEngineBridge({
        ctx,
        store,
        getRepository: () => {
          if (setup.configured()) return setup.deployment.githubRepository ?? setup.deployment.gitcode?.repository ?? setup.deployment.repository
          const gh = store.settings().sources.github?.config?.repository
          const gc = store.settings().sources.gitcode?.config?.repository
          return (typeof gh === 'string' && gh.trim()) ? gh.trim() : (typeof gc === 'string' && gc.trim()) ? gc.trim() : 'default/repo'
        },
        getForges: () => forgesRef,
        onDraftDelivered: (ev) => {
          if (!ev.targetNumber) return
          if (ev.op === 'setLabels' || ev.op === 'set_labels') {
            corpus.patchItemMeta(ev.source, ev.repo, ev.isPull, ev.targetNumber, {
              addLabels: ev.addLabels,
              removeLabels: ev.removeLabels,
            })
          } else if (ev.op === 'closeIssue' || ev.op === 'closePull') {
            corpus.patchItemMeta(ev.source, ev.repo, ev.isPull, ev.targetNumber, {
              state: 'closed',
              ...(ev.addLabels?.length ? { addLabels: ev.addLabels } : {}),
              ...(ev.removeLabels?.length ? { removeLabels: ev.removeLabels } : {}),
            })
          } else if (ev.op === 'merge') {
            corpus.patchItemMeta(ev.source, ev.repo, true, ev.targetNumber, {
              state: 'merged',
              ...(ev.addLabels?.length ? { addLabels: ev.addLabels } : {}),
              ...(ev.removeLabels?.length ? { removeLabels: ev.removeLabels } : {}),
            })
          }
        },
        listOpenTargets: (repoKey) => {
          const targetBranch = policyEngine?.getCompiled(repoKey).snapshot.targetBranch ?? 'main'
          const results: Array<{ source: 'github' | 'gitcode'; targetKind: 'issue' | 'pr'; targetNumber: number; targetBranch?: string; changedPaths: string[] }> = []
          for (const src of ['github', 'gitcode'] as const) {
            for (const item of corpus.listOpen(src, repoKey, undefined, -1)) {
              results.push({
                source: src,
                targetKind: item.pull ? 'pr' : 'issue',
                targetNumber: item.number,
                // The corpus does not persist a PR's base ref. Resolve it from the forge below.
                targetBranch: item.pull ? undefined : targetBranch,
                changedPaths: item.pull ? [] : [...(item.changedPaths ?? [])],
              })
            }
          }
          return results
        },
        onRetroactiveRecheck: plan => {
          // Refresh callbacks can arrive while a previous baseline is still being checked.
          // Serialize these batches, never route an ambiguous item to the primary forge.
          recheckTail = recheckTail.then(async () => {
            for (const target of plan.affectedTargets) {
              if (this.lifetime.aborted || this.paused() || !policyEngine.getFeatureFlags().retroactiveSpecRecheckDispatch) break
              const { source, targetNumber: number, targetKind } = target
              if (!source) continue
              const forge = forges.get(source)
              if (!forge || forge.repository.toLowerCase() !== plan.repoKey.toLowerCase()) continue
              const pull = targetKind === 'pr'
              if (policyEngine.isTicketOrTargetTakenOver(undefined, number, pull, plan.repoKey, source)) continue
              try {
                this.itemCache.delete(`${source}:${pull ? 'pull' : 'issue'}:${number}`)
                const item = await loadCachedItem(number, pull, source)
                if (!item || item.state !== 'open' || this.lifetime.aborted) continue
                let matchedRuleIds = target.matchedRuleIds
                if (pull) {
                  const paths = await forge.changedPaths(number, this.lifetime).catch(() => [])
                  const current = policyEngine.slotAdapters.planRetroactiveSpecRecheck({
                    diffs: plan.diffs, inFlightTargets: [{ ...target, targetBranch: item.baseRef, changedPaths: paths }],
                  })
                  if (!current.enabled || !current.matchedTargets.length) continue
                  matchedRuleIds = current.matchedTargets[0]!.matchedRuleIds
                }
                const admitted = await runGate(number, source, pull, item, async () => {
                  if (policyEngine.isTicketOrTargetTakenOver(undefined, number, pull, plan.repoKey, source)) return false
                  const guardRes = await community.guardItem(number, pull, source, item)
                  if (guardRes.blocked || guardRes.reason === 'twin-mirror-seed') return false
                  if (pull) {
                    if ((await community.checkPull(number, source, item, true)).blocked) return false
                    if ((await dedup.run(number, true, source, item)).blocked) return false
                  } else {
                    if ((await dedup.run(number, false, source, item)).blocked) return false
                    await checks.run(number, false, source, true)
                  }
                  return true
                })
                policyEngine.saveAuditReceipt({
                  kind: 'policy_recheck_dispatch', source, targetKind, targetNumber: number,
                  matchedRuleIds, admitted,
                }, plan.repoKey)
              } catch (error) {
                log(`policy recheck failed for ${source} ${targetKind} #${number}: ${error instanceof Error ? error.message : String(error)}`)
              }
            }
          }).catch(() => log('policy recheck batch interrupted'))
          track(recheckTail)
        },
        onDraftResolved: (ev) => {
          // Always relay real maintainer review state transitions to the main Session so it reflects
          // `待评审 -> 已审批执行 / 改判放行 / 跳过外发 / 否决` and exact executed actions!
          const reviewRelay = draftReviewRelay({
            source: ev.source,
            repository: ev.repo,
            place: ev.isPull ? 'pull' : 'issue',
            ...(ev.targetNumber !== undefined ? { number: ev.targetNumber } : {}),
            draftId: ev.draftId,
            ...(ev.scenarioId ? { scenarioId: ev.scenarioId } : {}),
            decision: ev.decision,
            ...(ev.outcome ? { outcome: ev.outcome } : {}),
            operatorLogin: ev.operatorLogin,
            executedAction: ev.executedAction,
            unblocksGate: ev.unblocksGate,
            skipPublicWrite: ev.skipPublicWrite,
            cascadedCount: ev.cascadedCount,
          })
          this.sessions?.relay(reviewRelay.id, reviewRelay.text)
          if (ev.targetNumber && ev.decision === 'approved' && !ev.skipPublicWrite
            && (ev.op === 'addAssignee' || ev.scenarioId === 'reviewer_recommendation') && ev.assignedLogin) {
            const ownerKind = ev.isPull ? 'pull' : 'issue'
            const ownerKey = ev.source === 'gitcode'
              ? KV.gitcode.owner(`${ownerKind}:${ev.targetNumber}`)
              : KV.workflow.owner(String(ev.targetNumber))
            const priorOwner = store.get(ownerKey)
            store.set(ownerKey, { ...(priorOwner ?? {}), login: ev.assignedLogin })
            this.itemCache.delete(`${ev.source}:${ownerKind}:${ev.targetNumber}`)
            if (!ev.isPull) {
              void workflowRef?.maybeProposeDocAssistedFix({
                source: ev.source,
                number: ev.targetNumber,
                assignees: [ev.assignedLogin],
              }).catch(err => log(`post-assign assisted-fix proposal #${ev.targetNumber} failed: ${err instanceof Error ? err.message : String(err)}`))
            }
          }
          if (ev.targetNumber && ev.decision === 'approved' && !ev.skipPublicWrite
            && ev.op === 'startAssistedFix' && ev.outcome !== 'decline_assisted_fix') {
            this.itemCache.delete(`${ev.source}:issue:${ev.targetNumber}`)
            void workflowRef?.startApprovedAssistedFix({
              source: ev.source,
              number: ev.targetNumber,
              operatorLogin: ev.operatorLogin,
              ...(ev.instruction ? { instruction: ev.instruction } : {}),
            }).catch(err => log(`approved assisted-fix #${ev.targetNumber} failed: ${err instanceof Error ? err.message : String(err)}`))
          }
          if (ev.targetNumber && ev.decision === 'approved' && !ev.skipPublicWrite
            && ev.op === 'startPrReview' && ev.outcome !== 'skip_ai_review') {
            this.itemCache.delete(`${ev.source}:pull:${ev.targetNumber}`)
            void policyEngine.withExplicitMandate(
              ev.operatorLogin,
              {
                repoKey: ev.repo,
                targetNumber: ev.targetNumber,
                isPull: true,
                scenarioId: 'pr_incremental_review',
                forceScenarioAuto: true,
              },
              async () => { await reviewsRef?.requestNow(ev.targetNumber!, ev.source) },
            ).catch(err => log(`approved startPrReview #${ev.targetNumber} failed: ${err instanceof Error ? err.message : String(err)}`))
          }
          if (ev.targetNumber && ev.decision === 'approved' && !ev.skipPublicWrite
            && ev.op === 'startPrAiCodeUpdate' && ev.outcome !== 'skip_ai_code_update' && ev.outcome !== 'merge_pr_directly') {
            this.itemCache.delete(`${ev.source}:pull:${ev.targetNumber}`)
            void workflowRef?.startApprovedPrCodeUpdate({
              source: ev.source,
              number: ev.targetNumber,
              operatorLogin: ev.operatorLogin,
              ...(ev.instruction ? { instruction: ev.instruction } : {}),
            }).catch(err => log(`approved startPrAiCodeUpdate #${ev.targetNumber} failed: ${err instanceof Error ? err.message : String(err)}`))
          }
          if (!ev.targetNumber || !ev.unblocksGate) return
          const kind = ev.isPull ? 'pull' : 'issue'
          this.itemCache.delete(`${ev.source}:${kind}:${ev.targetNumber}`)
          // Flip blocked plugin/store gate state to allowed/passed so maintainer's final decision immediately unblocks the flow.
          if (ev.scenarioId === 'intake_coarse_screening') {
            const guardCache = corpus.getPluginCache<{ outcome: string; blocked: boolean; quarantine: boolean; reason: string }>(ev.source, ev.repo, 'intake-guard', kind, ev.targetNumber)
            if (guardCache?.result.blocked) {
              corpus.setPluginCache(ev.source, ev.repo, 'intake-guard', kind, ev.targetNumber, guardCache.fingerprint, {
                outcome: 'allow', blocked: false, quarantine: false, reason: `maintainer-resolved:${ev.operatorLogin}`,
              })
            }
            if (ev.isPull) {
              const prCache = corpus.getPluginCache<{ passed: boolean; blocked: boolean; failures: string[]; warnings: string[]; conflicts: unknown[] }>(ev.source, ev.repo, 'pr-check', 'pull', ev.targetNumber)
              if (prCache && (!prCache.result.passed || prCache.result.blocked)) {
                corpus.setPluginCache(ev.source, ev.repo, 'pr-check', 'pull', ev.targetNumber, prCache.fingerprint, {
                  passed: true, blocked: false, failures: [], warnings: [], conflicts: [],
                })
              }
              corpus.patchItemMeta(ev.source, ev.repo, true, ev.targetNumber, { removeLabels: ['pr-check-failed', 'needs-human-review'] })
            } else {
              corpus.patchItemMeta(ev.source, ev.repo, false, ev.targetNumber, { removeLabels: ['needs-human-review'] })
            }
          } else if (ev.scenarioId === 'issue_root_cause_dedup') {
            const dedupKey = ev.source === 'gitcode'
              ? KV.gitcode.dedup(`${kind}:${ev.targetNumber}`)
              : KV.dedup.result(`${kind}:${ev.targetNumber}`)
            const priorDedup = store.get(dedupKey)
            if (priorDedup) {
              store.set(dedupKey, { ...priorDedup, verdict: 'accept', blocked: false, closed: false })
            }
            corpus.patchItemMeta(ev.source, ev.repo, ev.isPull, ev.targetNumber, { state: 'open', removeLabels: ['duplicate'] })
          } else if (ev.scenarioId === 'issue_missing_info' && !ev.isPull) {
            const checkKey = ev.source === 'gitcode'
              ? KV.gitcode.check(String(ev.targetNumber))
              : KV.issueCheck.result(String(ev.targetNumber))
            const priorCheck = store.get(checkKey)
            if (priorCheck && !priorCheck.passed) {
              store.set(checkKey, { ...priorCheck, passed: true, status: 'passed' })
            }
            corpus.patchItemMeta(ev.source, ev.repo, false, ev.targetNumber, {
              addLabels: ['issue-check-passed'],
              removeLabels: ['issue-check-failed'],
            })
          }
          resumeAfterDraftUnblock?.(ev)
        },
        health: board.claim('policy-engine', { state: 'starting', detail: 'Initializing policy engine' }),
        log: message => { ctx.logger.warn('dsh-superagent: %s', message) },
        initialCommunityLayers: options.initialCommunityLayers,
        initialCommunitySources: options.initialCommunitySources,
        ...(options.initialCommunityYaml ? { initialCommunityYaml: options.initialCommunityYaml } : {}),
        ...(options.isChildRuntime ? { isChildRuntime: true } : {}),
      })
      const resolveRepository = (sourceHint?: string): RepositoryIdentity | undefined => {
        const s = store.settings()
        const ghCfg = s.sources.github?.enabled !== false && typeof s.sources.github?.config?.repository === 'string'
          ? s.sources.github.config.repository.trim() : ''
        const gcCfg = s.sources.gitcode?.enabled !== false && typeof s.sources.gitcode?.config?.repository === 'string'
          ? s.sources.gitcode.config.repository.trim() : ''
        const ghRepo = (setup.configured() ? (setup.deployment.githubRepository ?? (setup.deployment.github ? setup.deployment.repository : undefined)) : undefined) || ghCfg
        const gcRepo = (setup.configured() ? setup.deployment.gitcode?.repository : undefined) || gcCfg
        const multiRepo = Boolean(options.isChildRuntime || (ghRepo && gcRepo) || process.env.COMMUNITY_MCP_PORT)
        if (sourceHint === 'gitcode') {
          return gcRepo ? { source: 'gitcode', repository: gcRepo, multiRepo } : undefined
        }
        if (sourceHint === 'github') {
          return ghRepo ? { source: 'github', repository: ghRepo, multiRepo } : undefined
        }
        if (s.executor.defaultForge === 'gitcode' && gcRepo) return { source: 'gitcode', repository: gcRepo, multiRepo }
        if (s.executor.defaultForge === 'github' && ghRepo) return { source: 'github', repository: ghRepo, multiRepo }
        if (gcRepo && !ghRepo) return { source: 'gitcode', repository: gcRepo, multiRepo }
        if (ghRepo) return { source: 'github', repository: ghRepo, multiRepo }
        if (gcRepo) return { source: 'gitcode', repository: gcRepo, multiRepo }
        return undefined
      }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, policyEngine, health: board.claim('models'), masterId,
        lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        resolveRepository,
        ...(options.forwardPrimaryRelay ? { forwardRelay: options.forwardPrimaryRelay } : {}),
        resolveEgressState: (query) => policyEngine.latestEgressForRelay({
          source: query.source,
          place: query.place,
          number: query.number,
          ...(query.scenarioId ? { scenarioId: query.scenarioId as Parameters<PolicyEngineBridge['latestEgressForRelay']>[0]['scenarioId'] } : {}),
        }),
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() },
        onSettingsSaved: (block, saved) => {
          if (block.startsWith('source:') || block === 'policy' || block === 'review' || block === 'guard') {
            rosterCache.clear()
          }
          policyEngine.syncFromSettings(saved)
          if (this.needsCorpusSync(saved)) this.dedup?.startBackgroundSync()
        } })
      const log = (message: string) => { ctx.logger.warn('dsh-superagent: %s', message) }
      const evalOrDefaultModel = () => resolveAnalysisModel(ctx, store.settings().eval.model, () => store.settings(), log)
      const tell = (id: string, text: string) => { sessions.relay(id, text) }
      const judge = async (action: Parameters<typeof judgeIntent>[2], text: string) => {
        const model = await evalOrDefaultModel()
        return model ? judgeIntent(ctx.llm, model, action, text, this.lifetime) : false
      }
      const splitCsv = (raw: string): string[] => raw.split(',').map(s => s.trim()).filter(Boolean)
      const withCorpusWriteThrough = (inner: Forge): Forge => new Proxy(inner, {
        get(target, prop, receiver) {
          if (prop === 'setLabels') {
            return async (number: number, add: string, remove: string, signal?: AbortSignal, pull = false) => {
              await target.setLabels(number, add, remove, signal, pull)
              corpus.patchItemMeta(target.source, target.repository, pull, number, {
                ...(add ? { addLabels: splitCsv(add) } : {}),
                ...(remove ? { removeLabels: splitCsv(remove) } : {}),
              })
            }
          }
          if (prop === 'addAssignee') {
            return async (number: number, login: string, pull = false, signal?: AbortSignal) => {
              await target.addAssignee(number, login, pull, signal)
              if (login) corpus.patchItemMeta(target.source, target.repository, pull, number, { addAssignees: [login] })
            }
          }
          if (prop === 'closeIssue') {
            return async (number: number, reason?: 'completed' | 'not_planned', signal?: AbortSignal) => {
              await target.closeIssue(number, reason, signal)
              corpus.patchItemMeta(target.source, target.repository, false, number, { state: 'closed' })
            }
          }
          if (prop === 'closePull') {
            return async (number: number, signal?: AbortSignal) => {
              await target.closePull(number, signal)
              corpus.patchItemMeta(target.source, target.repository, true, number, { state: 'closed' })
            }
          }
          if (prop === 'merge') {
            return async (number: number, expectedHeadSha?: string, signal?: AbortSignal) => {
              const res = await target.merge(number, expectedHeadSha, signal)
              if (res?.merged) corpus.patchItemMeta(target.source, target.repository, true, number, { state: 'merged' })
              return res
            }
          }
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      const forges = forgesRef = new ForgeRegistry({
        github: () => setup.configured() && setup.deployment.github ? policyEngine.wrapForge(withCorpusWriteThrough(new GithubForge(() => commands, rosterCache))) : undefined,
        gitcode: () => {
          const saved = store.settings().sources.gitcode?.config
          const client = clientOf(saved)
          const repository = typeof saved?.repository === 'string' ? saved.repository : (setup.configured() ? setup.deployment.gitcode?.repository ?? '' : '')
          const login = typeof saved?.login === 'string' && saved.login.trim() ? saved.login.trim() : (setup.configured() ? setup.deployment.gitcode?.login ?? '' : '')
          const token = typeof saved?.token === 'string' && saved.token.trim() ? saved.token.trim() : (setup.configured() ? setup.deployment.gitcode?.token : undefined)
          const trustedMirrorBots = Array.isArray(saved?.trustedMirrorBots)
            ? saved.trustedMirrorBots.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            : undefined
          return client ? policyEngine.wrapForge(withCorpusWriteThrough(new GitcodeForge(client, login, {
            repository,
            ...(token ? { token } : {}),
            ...(trustedMirrorBots?.length ? { trustedMirrorBots } : {}),
          }, rosterCache))) : undefined
        },
      })
      const confirmation = new IssueConfirmation(store, () => commands, message => { ctx.logger.warn('dsh-superagent: %s', message) }, tell, judge, undefined, forges,
        () => [...new Set([
          ...policyEngine.serviceRules().rbac.admins,
          ...policyEngine.serviceRules().rbac.maintainers,
          ...(policyEngine.getCompiled().admission?.sigRoster?.maintainers ?? []),
        ])])
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(),
        isTakenOver: ticketId => policyEngine.isTicketTakenOver(ticketId),
        environment, sourceLink: link,
        confirmIssue: ticket => confirmation.hold(ticket),
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.disposers.push(policyEngine.onTakeover((ticketId, session) => {
        if (session.phase === 'taking_over' || session.phase === 'handed_over') {
          this.executor.pauseForTakeover(ticketId, session.reason ?? `Human takeover by ${session.operatorLogin}`)
        } else if (session.phase === 'resumed') {
          this.executor.resumeFromTakeover(ticketId)
        }
        const repoInfo = resolveRepository()
        const tkRelay = takeoverRelay({
          ...(repoInfo?.source ? { source: repoInfo.source } : {}),
          ...(repoInfo?.repository ? { repository: repoInfo.repository } : {}),
          ticketId,
          phase: session.phase,
          operatorLogin: session.operatorLogin,
          ...(session.reason ? { reason: session.reason } : {}),
        })
        sessions.relay(tkRelay.id, tkRelay.text)
      }))
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        readRepositoryPath: async (trigger, path, kind, signal) => {
          const useGitcode = trigger.source === 'gitcode'
            || (trigger.source !== 'github' && (store.settings().executor.defaultForge === 'gitcode'
              || (setup.configured() && !setup.deployment.github && !!setup.deployment.gitcode)))
          if (useGitcode) {
            const forge = forges.get('gitcode')
            if (!forge) throw new Error('GitCode source is not configured')
            if (kind === 'directory') {
              const entries = await forge.listDirectory(path, undefined, signal)
              return JSON.stringify(entries.map(entry => ({ name: entry.name, path: entry.path, type: entry.type })))
            }
            const content = await forge.readFile(path, undefined, signal)
            if (content === undefined) throw new Error(`Path not found in repository: ${path}`)
            return content
          }
          return readRepositoryPath(commands.withSignal(signal), path, kind)
        },
        deliver: (id, text) => {
          const payload = enrichRelayWithRepository(text, resolveRepository)
          options.forwardPrimaryRelay?.(`assess:${id}`, payload)
          return sessions.prompt(masterId, id, payload, 'steer')
        }, candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => {
        const base = settingsPolicy(store.settings(), sources, (source, cell) => policyEngine.sourceAdmissionOff(source, cell))
        return {
          ...base,
          revalidate: (mandate: Parameters<typeof base.revalidate>[0]) => {
            if (mandate.scope && policyEngine.isTicketTakenOver(mandate.scope)) return false
            if (mandate.basis.via === 'delegation' && mandate.basis.task === 'code') {
              const role = policyEngine.resolveActorRole({ login: mandate.actor.id, isHuman: true })
              return role.role === 'admin' || role.role === 'maintainer' || role.role === 'committer'
            }
            return base.revalidate(mandate)
          },
        }
      }
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          // Clear active human takeover when a human follow-up explicitly resumes an ended ticket.
          if (event.type === 'ticket.resumed' && policyEngine.stateStore.isTicketTakenOver(event.data.ticketId)) {
            policyEngine.resumeTakeover(event.data.ticketId, 'human-followup', 'Resumed by human follow-up')
          }
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            if (setup.deployment.github) {
              for (const message of pullEndNotices(ended, request, setup.deployment.githubRepository ?? setup.deployment.repository)) outbox.send(message)
            }
            const savedGitcode = store.settings().sources.gitcode?.config
            const gitcodeRepo = setup.deployment.gitcode?.repository ?? (typeof savedGitcode?.repository === 'string' ? savedGitcode.repository : '')
            const gitcodeHost = setup.deployment.gitcode?.host ?? (typeof savedGitcode?.host === 'string' ? savedGitcode.host : undefined)
            if (gitcodeRepo) {
              for (const message of gitcodePullEndNotices(ended, request, gitcodeRepo, gitcodeHost)) outbox.send(message)
            }
          }
        } })
      const getActiveSource = (sourceOverride?: 'gitcode' | 'github'): 'gitcode' | 'github' => {
        if (sourceOverride) return sourceOverride
        const s = store.settings()
        const gcEnabled = s.sources.gitcode?.enabled !== false && typeof s.sources.gitcode?.config?.repository === 'string' && s.sources.gitcode.config.repository.trim().length > 0
        const ghEnabled = s.sources.github?.enabled !== false && typeof s.sources.github?.config?.repository === 'string' && s.sources.github.config.repository.trim().length > 0
        if (s.executor.defaultForge === 'github' && ghEnabled) return 'github'
        if (s.executor.defaultForge === 'gitcode' && gcEnabled) return 'gitcode'
        if (gcEnabled) return 'gitcode'
        if (ghEnabled) return 'github'
        return setup.configured() && setup.deployment.gitcode ? 'gitcode' : 'github'
      }
      const getActiveRepo = (sourceOverride?: 'gitcode' | 'github'): string => {
        const s = store.settings()
        const pref = getActiveSource(sourceOverride)
        const prefRepo = s.sources[pref]?.enabled !== false ? s.sources[pref]?.config?.repository : undefined
        if (typeof prefRepo === 'string' && prefRepo.trim()) return prefRepo.trim()
        if (sourceOverride) {
          return sourceOverride === 'gitcode'
            ? (setup.configured() ? (setup.deployment.gitcode?.repository ?? 'default/repo') : 'default/repo')
            : (setup.configured() ? (setup.deployment.githubRepository ?? setup.deployment.repository) : 'default/repo')
        }
        const other = pref === 'gitcode' ? 'github' : 'gitcode'
        const otherRepo = s.sources[other]?.enabled !== false ? s.sources[other]?.config?.repository : undefined
        if (typeof otherRepo === 'string' && otherRepo.trim()) return otherRepo.trim()
        return setup.configured()
          ? (setup.deployment.gitcode?.repository ?? setup.deployment.githubRepository ?? setup.deployment.repository)
          : 'default/repo'
      }
      const getGitcodeApiBase = () => {
        const cfg = store.settings().sources.gitcode?.config
        const host = typeof cfg?.host === 'string' && cfg.host.trim()
          ? cfg.host.trim()
          : (setup.configured() ? setup.deployment.gitcode?.host : undefined)
        const apiBase = typeof cfg?.apiBase === 'string' && cfg.apiBase.trim() ? cfg.apiBase.trim() : undefined
        return (host || apiBase) ? gitcodeApiBase(host, apiBase) : undefined
      }
      const getPrecheckRules = () => {
        const s = store.settings()
        const biz = policyEngine.businessRules()
        const flags = policyEngine.getFeatureFlags()
        return {
          intakeGuardEnabled: s.guard.enabled,
          dedupEnabled: biz.dedup.enabled ?? s.dedup.enabled,
          prCheckEnabled: biz.prCheck.enabled ?? s.prCheck.enabled,
          requireLinkedIssue: biz.prCheck.requireLinkedIssue ?? s.prCheck.requireIssueRef,
          minDescriptionChars: s.prCheck.minDescriptionLength,
          blockSecretsAndSensitiveFiles: s.prCheck.blockSecrets,
          conflictWarningEnabled: biz.prCheck.conflictWarning ?? s.prCheck.conflictWarning,
          requireDco: s.prCheck.requireDco,
          maxChangedFiles: s.prCheck.maxChangedFiles,
          blockReviewOnFail: s.prCheck.blockReviewOnFail,
          prCheckPassedLabel: s.prCheck.passedLabel,
          prCheckFailedLabel: s.prCheck.failedLabel,
          issueCheckEnabled: biz.issue.check.enabled ?? s.issueCheck.enabled,
          issueCheckBlockAccept: s.issueCheck.blockAccept,
          issueCheckPassedLabel: s.issueCheck.passedLabel,
          issueCheckFailedLabel: s.issueCheck.failedLabel,
          issueVerifyEnabled: biz.issue.autoResponder.verifyValidity ?? s.autoResponder.verifyValidity,
          autoResponderEnabled: biz.issue.autoResponder.enabled ?? s.autoResponder.enabled,
          triageLabelEnabled: biz.issue.triageLabel.enabled ?? s.triageLabel.enabled,
          reviewEnabled: biz.review.enabled ?? s.review.agents.some(a => a.enabled),
          ciDoctorEnabled: biz.ciDoctor.enabled ?? s.ciDoctor.enabled,
          staleLifecycleEnabled: biz.stale.enabled ?? s.stale.enabled,
          assistedFixEnabled: Boolean(flags.assistedFixAutoClaim),
          sourceAttributionEnabled: biz.issue.autoResponder.sourceAttribution ?? s.autoResponder.sourceAttribution,
          sandboxVerifyEnabled: s.autoResponder.sandboxVerify,
        }
      }
      const openTicketBindingMap = (filterSource?: 'gitcode' | 'github') => {
        const map = new Map<string, { readonly ticketId: string; readonly stage: 'I0' | 'I1' | 'I2' | 'I3' | 'P0' | 'P1' | 'P2' | 'P3' | 'P4' | 'P5' | 'P6' | 'P7' | 'P8' }>()
        const parseThread = (thread: string): { kind: 'issue' | 'pr'; num: number } | undefined => {
          const lower = thread.trim().toLowerCase()
          const src: 'gitcode' | 'github' | undefined = lower.startsWith('gitcode:') ? 'gitcode' : lower.startsWith('github:') ? 'github' : undefined
          if (filterSource && src && src !== filterSource) return undefined
          const m = /(?:^|:)(pull|pr|issue)s?:(\d+)$/i.exec(thread.trim())
          if (!m) return undefined
          const num = Number(m[2])
          return Number.isInteger(num) && num > 0
            ? { kind: m[1]!.toLowerCase().startsWith('issue') ? 'issue' : 'pr', num }
            : undefined
        }
        for (const t of store.tickets.open()) {
          if (t.ended) continue
          const bind = (kind: 'issue' | 'pr', num: number) => {
            const keyStr = `${kind}:${num}`
            if (map.has(keyStr)) return
            const isPull = kind === 'pr'
            const stage = t.delivery
              ? (isPull ? 'P8' : 'I3')
              : (t.attention || t.assignments.length > 0)
                ? (isPull ? 'P1' : 'I2')
                : (isPull ? 'P1' : 'I1')
            map.set(keyStr, { ticketId: t.id, stage })
          }
          for (const f of t.follows ?? []) {
            if (f.closed) continue
            const parsed = parseThread(f.thread)
            if (parsed) bind(parsed.kind, parsed.num)
          }
          for (const ch of t.channels ?? []) {
            if (filterSource && (ch.source === 'gitcode' || ch.source === 'github') && ch.source !== filterSource) continue
            const parsed = parseThread(ch.thread)
            if (parsed) bind(parsed.kind, parsed.num)
            const rawNum = Number(ch.address.number ?? ch.address.pull ?? ch.address.issue)
            if (Number.isInteger(rawNum) && rawNum > 0) {
              const addrIsPr = ch.address.pr === '1' || ch.address.pr === 'true' || ch.address.pull === '1' || ch.address.kind === 'pr' || ch.address.kind === 'pull'
              bind(addrIsPr ? 'pr' : 'issue', rawNum)
            }
          }
        }
        const scoped = getActiveSource(filterSource)
        for (const row of policyEngine.stateStore.assistedFixes.bindings(scoped, getActiveRepo(scoped))) {
          if (!map.has('issue:' + row.issue)) map.set('issue:' + row.issue, { ticketId: row.ticket, stage: 'I2' })
          if (!map.has('pr:' + row.pr)) map.set('pr:' + row.pr, { ticketId: row.ticket, stage: 'P1' })
        }
        return map
      }
      const reconcileTargetClosed = (
        source: 'gitcode' | 'github',
        repo: string,
        number: number,
        isPull: boolean,
        state: 'closed' | 'merged',
        actor?: string,
      ): { readonly closedDraftIds: readonly string[]; readonly releasedTakeoverKeys: readonly string[] } => {
        corpus.patchItemMeta(source, repo, isPull, number, { state })
        this.itemCache.delete(`${source}:${isPull ? 'pull' : 'issue'}:${number}`)
        const res = policyEngine.reconcileClosedTarget({
          source,
          repo,
          targetNumber: number,
          isPull,
          state,
          ...(actor ? { operatorLogin: actor } : {}),
        })
        if (res.closedDraftIds.length > 0 || res.releasedTakeoverKeys.length > 0) {
          const verb = state === 'merged' ? '已合入' : '已关闭'
          const targetLabel = `${isPull ? 'PR' : 'Issue'} #${number}`
          const parts: string[] = []
          if (res.closedDraftIds.length > 0) parts.push(`自动结单 ${res.closedDraftIds.length} 条滞留待审草稿`)
          if (res.releasedTakeoverKeys.length > 0) parts.push(`自动解除 ${res.releasedTakeoverKeys.length} 项人工接管冻结`)
          const relay = draftReviewRelay({
            source,
            repository: repo,
            place: isPull ? 'pull' : 'issue',
            number,
            draftId: res.closedDraftIds[0] ?? `target-${state}-${number}`,
            decision: 'rejected',
            outcome: `target_${state}`,
            operatorLogin: actor || `system:target-${state}`,
            executedAction: `${targetLabel} ${verb}，${parts.join('、')}`,
            unblocksGate: false,
            skipPublicWrite: true,
            cascadedCount: Math.max(0, res.closedDraftIds.length - 1),
          })
          this.sessions?.relay(relay.id, relay.text)
        }
        if (isPull && state === 'merged') {
          const cachedPr = corpus.getItem(source, repo, true, number)
          void workflowRef?.closeLinkedIssuesForMergedPull({
            source,
            number,
            actor: actor || 'system:pr-merged',
            ...(cachedPr?.body ? { body: cachedPr.body } : {}),
            ...(cachedPr?.title ? { title: cachedPr.title } : {}),
          }).catch(err => log(`auto-close linked issues for merged PR #${number} failed: ${err instanceof Error ? err.message : String(err)}`))
        }
        return res
      }
      const resolveIndexedTarget = (kind: 'issue' | 'pr', number: number, sourceOverride?: 'gitcode' | 'github') => {
        const primary = getActiveSource(sourceOverride)
        const sources = sourceOverride ? [primary] : [primary, primary === 'gitcode' ? 'github' as const : 'gitcode' as const]
        const pairs = sources.map(source => ({ source, repo: getActiveRepo(source) }))
        for (const pair of pairs) {
          const item = corpus.getItem(pair.source, pair.repo, kind === 'pr', number)
          if (item) return { ...pair, item }
        }
        return { ...pairs[0]!, item: undefined }
      }
      this.buildMcpTarget = (sourceOverride?: 'gitcode' | 'github') => ({
        runtime: this,
        policyEngine,
        getForge: () => {
          const pref = getActiveSource(sourceOverride)
          return sourceOverride ? forges.get(pref) : (forges.get(pref) ?? forges.get(pref === 'gitcode' ? 'github' : 'gitcode'))
        },
        getRepository: () => getActiveRepo(sourceOverride),
        getPrimarySource: () => getActiveSource(sourceOverride),
        classifyReviewComment: async (input: { readonly text: string }) => {
          const model = await evalOrDefaultModel()
          if (!model) return undefined
          return classifyReviewComment(ctx.llm, model, input.text, this.lifetime)
        },
        getGitcodeApiBase,
        resolveSaConfiguredToken: (candidateToken: string) => {
          const trimmed = candidateToken.trim()
          if (!trimmed) return undefined
          const pref = getActiveSource(sourceOverride)
          if (pref !== 'gitcode') return undefined
          const saved = store.settings().sources.gitcode?.config
          const configuredToken = typeof saved?.token === 'string' && saved.token.trim()
            ? saved.token.trim()
            : (setup.configured() ? setup.deployment.gitcode?.token?.trim() : '')
          const configuredLogin = typeof saved?.login === 'string' && saved.login.trim()
            ? saved.login.trim()
            : (setup.configured() ? setup.deployment.gitcode?.login?.trim() : '')
          if (!configuredToken || !configuredLogin) return undefined
          const a = createHash('sha256').update(trimmed).digest()
          const b = createHash('sha256').update(configuredToken).digest()
          return timingSafeEqual(a, b) ? { login: configuredLogin, name: configuredLogin } : undefined
        },
        getPrecheckRules,
        getIndexedItem: (kind: 'issue' | 'pr', number: number) => {
          const { source, repo, item } = resolveIndexedTarget(kind, number, sourceOverride)
          if (!item) return undefined
          const bound = openTicketBindingMap(source).get(`${kind}:${number}`)
          const lowerLabels = (item.labels ?? []).map(l => l.toLowerCase())
          const hasPendingAdmission = policyEngine.listDrafts('pending', 200).some(d =>
            d.repoKey === repo
            && Number(d.payload?.targetNumber) === number
            && Boolean(d.payload?.isPull) === (kind === 'pr')
            && (d.scenarioId === 'intake_coarse_screening'
              || d.scenarioId === 'issue_root_cause_dedup'
              || d.scenarioId === 'issue_missing_info'),
          )
          const issueCheckPassedLabel = store.settings().issueCheck.passedLabel.toLowerCase()
          const prCheckPassedLabel = store.settings().prCheck.passedLabel.toLowerCase()
          const closedAtIntake = item.state !== 'open'
            && (lowerLabels.includes('rate-limited') || lowerLabels.includes('duplicate'))
          const blockedAtIntake = lowerLabels.includes('needs-human-review')
            || lowerLabels.includes('rate-limited')
            || lowerLabels.includes('duplicate')
            || lowerLabels.includes('issue-check-failed')
            || lowerLabels.includes('pr-check-failed')
            || lowerLabels.includes('needs-confirm')
            || lowerLabels.includes('needs-confirmation')
            || lowerLabels.includes('needs-more-info')
            || hasPendingAdmission
          const passedIntake = kind === 'pr'
            ? lowerLabels.includes(prCheckPassedLabel)
            : lowerLabels.includes(issueCheckPassedLabel)
          const stage = item.state !== 'open'
            ? (closedAtIntake ? (kind === 'pr' ? 'P0' : 'I0') : (kind === 'pr' ? 'P8' : 'I3'))
            : (bound?.stage ?? (blockedAtIntake || !passedIntake ? (kind === 'pr' ? 'P0' : 'I0') : (kind === 'pr' ? 'P1' : 'I1')))
          return { ...item, kind, assignees: item.assignees ?? [], changedPaths: item.changedPaths ?? [],
            stage,
            goalTicketId: bound?.ticketId, updatedAt: item.updatedAt ?? '' }
        },
        getTargetDecisionTrace: (kind: 'issue' | 'pr', number: number, visibility?: 'public' | 'full') => {
          const { source, repo, item } = resolveIndexedTarget(kind, number, sourceOverride)
          const pipelineEvents = corpus.listPipelineEventsForTarget(source, repo, kind === 'pr' ? 'pull' : 'issue', number)
          if (visibility === 'public') return { pipelineEvents, pluginCaches: [], drafts: [], decisions: [] }
          const bound = openTicketBindingMap(source).get(`${kind}:${number}`)
          return { pipelineEvents,
            pluginCaches: corpus.listPluginCachesForTarget(source, repo, kind === 'pr' ? 'pull' : 'issue', number),
            ...policyEngine.getTargetDecisionTrace(source, repo, kind, number, bound?.ticketId),
            authorProfileRaw: item?.author ? corpus.getDeveloperProfile(source, repo, item.author) : undefined }
        },
        getDeveloperProfile: (login: string) => {
          const repo = getActiveRepo(sourceOverride)
          const primarySource = getActiveSource(sourceOverride)
          return corpus.getDeveloperProfile(primarySource, repo, login)
        },
        syncObservedItemState: (item: {
          readonly kind: 'issue' | 'pr'
          readonly number: number
          readonly state?: 'open' | 'closed' | 'merged'
          readonly title?: string
          readonly labels?: readonly string[]
          readonly assignees?: readonly string[]
          readonly author?: string
          readonly body?: string
          readonly changedPaths?: readonly string[]
          readonly updatedAt?: string
        }) => {
          const repo = getActiveRepo(sourceOverride)
          const primarySource = getActiveSource(sourceOverride)
          const isPull = item.kind === 'pr'
          const patched = corpus.patchItemMeta(primarySource, repo, isPull, item.number, {
            ...(item.state ? { state: item.state } : {}),
            ...(item.title ? { title: item.title } : {}),
            ...(item.labels ? { replaceLabels: item.labels } : {}),
            ...(item.assignees ? { replaceAssignees: item.assignees } : {}),
          })
          if (!patched && item.title && item.state === 'open') {
            corpus.upsert(primarySource, repo, [{
              number: item.number,
              pull: isPull,
              title: item.title,
              body: item.body ?? '',
              state: item.state,
              author: item.author ?? '',
              labels: [...(item.labels ?? [])],
              ...(item.assignees ? { assignees: [...item.assignees] } : {}),
              ...(item.changedPaths?.length ? { changedPaths: [...item.changedPaths] } : {}),
              updatedAt: item.updatedAt ?? new Date().toISOString(),
            }])
          }
          if (item.state === 'closed' || item.state === 'merged') {
            return reconcileTargetClosed(primarySource, repo, item.number, isPull, item.state)
          }
          return { closedDraftIds: [], releasedTakeoverKeys: [] }
        },
        preferLocalCorpus: true,
        listCorpusItems: () => {
          const repo = getActiveRepo(sourceOverride)
          const primarySource = getActiveSource(sourceOverride)
          const openRaw = corpus.listOpen(primarySource, repo, undefined, 200)
          const recentRaw = corpus.listRecent(primarySource, repo, 40, true)
          const effectiveSource = openRaw.length > 0 || recentRaw.length > 0 || sourceOverride
            ? primarySource
            : (primarySource === 'gitcode' ? 'github' : 'gitcode')
          const combined = new Map<string, (typeof openRaw)[number]>()
          for (const item of (effectiveSource === primarySource ? openRaw : corpus.listOpen(effectiveSource, repo, undefined, 200))) {
            combined.set(`${item.pull ? 'pr' : 'issue'}:${item.number}`, item)
          }
          for (const item of (effectiveSource === primarySource ? recentRaw : corpus.listRecent(effectiveSource, repo, 40, true))) {
            const key = `${item.pull ? 'pr' : 'issue'}:${item.number}`
            if (!combined.has(key)) combined.set(key, item)
          }
          const fallbackRaw = [...combined.values()]
          const bindings = openTicketBindingMap(sourceOverride)
          const pendingAdmissionKeys = new Set(
            policyEngine.listDrafts('pending', 200)
              .filter(d => d.repoKey === repo && (
                d.scenarioId === 'intake_coarse_screening'
                || d.scenarioId === 'issue_root_cause_dedup'
                || d.scenarioId === 'issue_missing_info'
              ))
              .map(d => `${d.payload?.isPull ? 'pr' : 'issue'}:${Number(d.payload?.targetNumber)}`),
          )
          const issueCheckPassedLabel = store.settings().issueCheck.passedLabel.toLowerCase()
          const prCheckPassedLabel = store.settings().prCheck.passedLabel.toLowerCase()
          return fallbackRaw.map(item => {
            const kind = (item.pull ? 'pr' : 'issue') as 'pr' | 'issue'
            const bound = bindings.get(`${kind}:${item.number}`)
            const lowerLabels = item.labels.map(l => l.toLowerCase())
            const closedAtIntake = item.state !== 'open'
              && (lowerLabels.includes('rate-limited') || lowerLabels.includes('duplicate'))
            const blockedAtIntake = lowerLabels.includes('needs-human-review')
              || lowerLabels.includes('rate-limited')
              || lowerLabels.includes('duplicate')
              || lowerLabels.includes('issue-check-failed')
              || lowerLabels.includes('pr-check-failed')
              || lowerLabels.includes('needs-confirm')
              || lowerLabels.includes('needs-confirmation')
              || lowerLabels.includes('needs-more-info')
              || pendingAdmissionKeys.has(`${kind}:${item.number}`)
            const passedIntake = item.pull
              ? lowerLabels.includes(prCheckPassedLabel)
              : lowerLabels.includes(issueCheckPassedLabel)
            const stage = item.state !== 'open'
              ? (closedAtIntake ? (item.pull ? 'P0' : 'I0') : (item.pull ? 'P8' : 'I3'))
              : (bound?.stage ?? (
                blockedAtIntake || !passedIntake
                  ? (item.pull ? 'P0' : 'I0')
                  : (item.pull ? 'P1' : 'I1')
              ))
            return {
              kind,
              number: item.number,
              title: item.title,
              body: item.body,
              state: item.state,
              author: item.author,
              labels: item.labels,
              assignees: (item.assignees ?? []) as readonly string[],
              changedPaths: item.changedPaths ?? [],
              stage,
              ...(bound ? { goalTicketId: bound.ticketId } : {}),
              updatedAt: item.updatedAt ?? new Date().toISOString(),
            }
          })
        },
        getCiDiagnosis: (prNumber: number) => {
          const repo = getActiveRepo(sourceOverride)
          const primarySource = getActiveSource(sourceOverride)
          const primary = corpus.getPluginCache<Record<string, unknown>>(primarySource, repo, 'ci-doctor', 'pull', prNumber)
          if (primary?.result || sourceOverride) return primary?.result
          const otherSource = primarySource === 'gitcode' ? 'github' : 'gitcode'
          const otherRepoRaw = store.settings().sources[otherSource]?.config?.repository
          const otherRepo = typeof otherRepoRaw === 'string' && otherRepoRaw.trim() ? otherRepoRaw.trim() : repo
          return corpus.getPluginCache<Record<string, unknown>>(otherSource, otherRepo, 'ci-doctor', 'pull', prNumber)?.result
        },
      })
      if (process.env.COMMUNITY_MCP_PORT && !options.isChildRuntime) {
        const mcpHealth = board.claim('mcp-gateway', { state: 'starting', detail: `Starting on port ${process.env.COMMUNITY_MCP_PORT}` })
        const resolveMcpModuleUrl = (): string | undefined => {
          const explicit = process.env.COMMUNITY_MCP_MODULE_PATH?.trim()
          if (explicit && existsSync(explicit)) return pathToFileURL(resolve(explicit)).href
          const here = dirname(fileURLToPath(import.meta.url))
          const candidates = [
            resolve(here, '../../../packages/mcp-gateway/src/index.ts'),
            resolve(here, '../../packages/mcp-gateway/src/index.ts'),
            resolve(here, '../../community-agentic-workflows/packages/mcp-gateway/src/index.ts'),
            resolve(process.cwd(), 'packages/mcp-gateway/src/index.ts'),
            resolve(process.cwd(), '../packages/mcp-gateway/src/index.ts'),
            resolve(process.cwd(), '../community-agentic-workflows/packages/mcp-gateway/src/index.ts'),
          ]
          for (const candidate of candidates) {
            if (existsSync(candidate)) return pathToFileURL(candidate).href
          }
          return undefined
        }
        const mcpModuleUrl = resolveMcpModuleUrl()
        if (!mcpModuleUrl) {
          const msg = 'mcp-gateway module not found; skipping optional MCP gateway mount'
          ctx.logger.warn('dsh-superagent: %s', msg)
          mcpHealth.set({ state: 'error', detail: msg })
        } else {
          // Lazy dynamic import: zero compile/bundle coupling when MCP is unused, and full fault isolation if mount fails.
          this.mcpGatewayMount = import(/* @vite-ignore */ mcpModuleUrl).then(async (mod: { mountSaRuntimeMcpGateway?: (opts: Record<string, unknown>) => { close(): void; closeAsync?: () => Promise<void>; bindHost: string; port: number; server?: { once(ev: string, fn: () => void): void; address(): unknown } } }) => {
            if (this.lifetime.aborted || this.closing()) return
            if (typeof mod?.mountSaRuntimeMcpGateway !== 'function') {
              const msg = 'mcp-gateway module does not export mountSaRuntimeMcpGateway'
              ctx.logger.warn('dsh-superagent: %s', msg)
              mcpHealth.set({ state: 'error', detail: msg })
              return
            }
            const mounted = this.mcpGateway = openedMcpGateway = mod.mountSaRuntimeMcpGateway({
              ...this.buildMcpTarget(),
              allowGithubAuth: true,
              ...(options.resolveProjectMcpTarget ? { resolveProjectTarget: options.resolveProjectMcpTarget } : {}),
              ...(options.listProjectMcpSummary ? { listProjectTargets: options.listProjectMcpSummary } : {}),
              disposers: this.disposers,
              lifetime: this.lifetime,
              onError: (err: Error) => {
                ctx.logger.warn('dsh-superagent: optional mcp-gateway server error (SA unaffected): %s', err.message)
                mcpHealth.set({ state: 'error', detail: err.message })
              },
            })
            if (this.lifetime.aborted || this.closing()) {
              if (mounted.closeAsync) await mounted.closeAsync().catch(() => {})
              else try { mounted.close() } catch { /* ignore */ }
              return
            }
            if (mounted.server && typeof mounted.server.once === 'function') {
              mounted.server.once('listening', () => {
                const addr = mounted.server?.address()
                const boundPort = addr && typeof addr === 'object' && 'port' in addr ? Number((addr as { port: number }).port) : mounted.port
                mcpHealth.set({ state: 'ready', detail: `Listening on ${mounted.bindHost}:${boundPort}` })
              })
            } else {
              mcpHealth.set({ state: 'ready', detail: `Listening on ${mounted.bindHost}:${mounted.port}` })
            }
          }).catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err)
            ctx.logger.warn('dsh-superagent: optional mcp-gateway failed to start (SA unaffected): %s', msg)
            mcpHealth.set({ state: 'error', detail: msg })
          })
        }
      }
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      const reviews = new ReviewDispatch(ctx, () => commands, this.lifetime, log, () => store.settings(), store, tell, () => machine.stateDir, forges,
        (req, opts) => policyEngine.decide(req, opts),
        (source, number, headSha) => policyEngine.hasPendingReviewDraft(source, number, headSha),
        event => {
          const delivery = policyEngine.latestEgressForRelay({ source: event.source, place: 'pull', number: event.number, scenarioId: 'pr_incremental_review' })
          recordDispatchEvent(event, event => corpus.recordEvent(event), delivery)
          try {
            policyEngine.appendVerificationEvidence({
              repoKey: event.repo,
              subStoreId: 'evidence.review_closure_record',
              slotId: 'pr.code-review',
              targetKind: 'pr',
              targetNumber: event.number,
              pluginId: event.plugin,
              summary: event.detail || `PR #${event.number} review outcome: ${event.outcome}`,
              payload: {
                source: event.source,
                outcome: event.outcome,
                blocked: event.blocked,
                ...(delivery ? { deliveryState: delivery.deliveryState } : {}),
              },
            })
            if (event.blocked || event.outcome === 'changes_requested') {
              policyEngine.proposeCriterionCandidate({
                repoKey: event.repo,
                subStoreId: 'criterion.code_review_rule',
                slotId: 'pr.code-review',
                sourcePlugin: event.plugin,
                summary: `[PR #${event.number}] ${event.detail || event.outcome}`,
                payload: { source: event.source, prNumber: event.number, outcome: event.outcome },
              })
            }
          } catch { /* best-effort L1 evidence ledger append */ }
        },
        info => {
          const forge = forges.get(info.source)
          const agentLogin = (forge?.login || '').trim().toLowerCase()
          const threadKeys = info.source === 'gitcode' ? [gitcodeThreadKey(info.number, true), `gitcode:${info.number}`] : [`github:${info.number}`]
          const hasBoundTicket = store.tickets.open().some(t => t.follows?.some(f => !f.closed && threadKeys.includes(f.thread)))
          const isAgentPr = Boolean((agentLogin && info.authorLogin.trim().toLowerCase() === agentLogin) || hasBoundTicket)
          if (!isAgentPr) return
          const indexed = corpus.getItem(info.source, info.repo, true, info.number)
          const savedOwner = workflowRef?.assignedOwner(info.number, true, info.source)
          const effectiveAssignees = [...new Set([
            ...(indexed?.assignees ?? []),
            ...(savedOwner ? [savedOwner] : []),
          ].map(x => x.trim()).filter(Boolean))]
          policyEngine.enqueuePrAiCodeUpdateDraft({
            repoKey: info.repo,
            source: info.source,
            number: info.number,
            headSha: info.headSha,
            assignees: effectiveAssignees,
            title: info.title,
            reviewSummary: info.summary,
            findingCount: info.comments,
          })
        })
      reviewsRef = reviews
      const dedup: DedupDispatch = this.dedup = new DedupDispatch(ctx, () => commands, store, () => store.settings(), this.lifetime, log, tell, forges, corpus,
        (forge, item) => { community.recordMergedPull(forge.source, item.number, item.author, forge.repository) },
        (forge, login) => community.isTrustedMaintainer(forge, login),
        (req, opts) => policyEngine.decide(req, opts),
        (forge, item) => {
          const closedState = item.state === 'merged' ? 'merged' : 'closed'
          reconcileTargetClosed(forge.source, forge.repository, item.number, Boolean(item.pull), closedState)
        },
        policyEngine)
      const wakeWorker = (source: 'github' | 'gitcode', number: number, headSha: string, payload: Record<string, unknown>): boolean => {
        const threadKeys = source === 'gitcode' ? [gitcodeThreadKey(number, true), `gitcode:${number}`] : [`github:${number}`]
        const subIds = new Set(threadKeys.flatMap(k => store.threads.get(k)?.subscriptions ?? []))
        const openTickets = store.tickets.open().filter(t =>
          subIds.has(t.id) || Boolean(t.follows?.some(f => !f.closed && threadKeys.includes(f.thread))),
        )
        if (!openTickets.length) return false
        const text = JSON.stringify(payload)
        let woken = false
        for (const ticket of openTickets) {
          if (policyEngine.isTicketTakenOver(ticket.id)) continue
          const reqId = `ci-doctor:${source}:${number}:${headSha}:${ticket.id}`
          void sessions.prompt(workerSessionId(ticket.id), reqId, text, 'steer').catch(err =>
            log(`ci-doctor worker wake ${ticket.id} failed: ${err instanceof Error ? err.message : String(err)}`))
          woken = true
        }
        return woken
      }
      const community: CommunityDispatch = this.community = new CommunityDispatch(ctx, () => commands, corpus, () => store.settings(), this.lifetime, log, tell, forges,
        () => this.paused(), source => dedup.ensureFresh(source), wakeWorker, rosterCache, policyEngine,
        () => store.get(KV.gitcode.twinFunnel))
      const checks = new IssueCheckDispatch(ctx, () => commands, store, () => store.settings(), this.lifetime, log, tell, forges,
        (req, opts) => policyEngine.decide(req, opts),
        event => {
          const delivery = policyEngine.latestEgressForRelay({ source: event.source, place: 'issue', number: event.number, scenarioId: 'issue_missing_info' })
          recordDispatchEvent(event, event => corpus.recordEvent(event), delivery)
        },
        async (number, source) => {
          await this.sourceDeps.checkIssue?.(number, source)
          await this.sourceDeps.triageIssue?.(number, source)
        })
      const loadCachedItem = async (number: number, pull: boolean, host: 'github' | 'gitcode'): Promise<ForgeItem | undefined> => {
        const cacheKey = `${host}:${pull ? 'pull' : 'issue'}:${number}`
        const hit = this.itemCache.get(cacheKey)
        if (hit && Date.now() - hit.at < 10_000) return hit.item
        const forge = forges.get(host)
        if (!forge) return undefined
        const item = await forge.load(number, pull, this.lifetime).catch(() => undefined)
        if (item) {
          this.itemCache.set(cacheKey, { item, at: Date.now() })
          if (this.itemCache.size > 200) {
            const oldest = this.itemCache.keys().next().value
            if (oldest !== undefined) this.itemCache.delete(oldest)
          }
        }
        return item
      }
      const track = (task: Promise<unknown>): void => {
        this.inFlight.add(task)
        void task.then(() => this.inFlight.delete(task), err => {
          this.inFlight.delete(task)
          log(`background workflow failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
      let gateSequence = 0
      const runGate = (
        number: number, host: 'github' | 'gitcode', pull: boolean, item: ForgeItem | undefined,
        work: () => Promise<boolean>,
        trigger?: { id: string; human: boolean; actor: { id: string } },
      ): Promise<boolean> => {
        const repo = forges.get(host)?.repository || policyEngine.getCompiled().snapshot.repoKey
        const login = trigger?.actor.id || item?.user?.login || 'external'
        const isHuman = trigger?.human ?? true
        const kind = pull ? 'pr' : 'issue'
        const platformRole = policyEngine.resolveActorRole({ login, isHuman }, repo).role
        const frozen = () => policyEngine.isTicketOrTargetTakenOver(undefined, number, pull, repo, host)
        if (frozen()) return Promise.resolve(false)
        const boundTickets = policyEngine.activeTargetTicketIds(number, pull, host).map(ticketId => ({
          ticketId, status: 'active' as const, assignees: item?.assignees.map(a => a.login) ?? [],
        }))
        return policyEngine.ingressDispatcher.run(policyEngine.getCompiled(repo), {
          deliveryId: `${host}:${repo}:${kind}:${number}:${trigger ? 'delegate:' + trigger.id : 'gate:' + ++gateSequence}`,
          object: { platform: host === 'github' ? 'github' : 'atomgit', repo, kind, nativeId: String(number) },
          actor: { login, isHuman, platformRole },
          addressedToAgent: Boolean(trigger),
          boundTickets,
        }, async () => !this.lifetime.aborted && !this.paused() && !frozen() && await work())
      }
      const runItemGate = (
        number: number, host: 'github' | 'gitcode', pull: boolean, item: ForgeItem | undefined, next: () => Promise<void>,
      ) => runGate(number, host, pull, item, async () => {
        const guardRes = await community.guardItem(number, pull, host, item)
        if (guardRes.blocked || guardRes.reason === 'twin-mirror-seed') return false
        if (pull) {
          // External PRs: guard -> pr-check -> dedup -> triage (agent-authored Issue auto-fix PRs skip pr-check & dedup).
          if ((await community.checkPull(number, host, item)).blocked) return false
          if ((await dedup.run(number, true, host, item)).blocked) return false
        } else {
          if ((await dedup.run(number, false, host, item)).blocked) return false
        }
        if (this.lifetime.aborted || this.paused()) return false
        await next()
        return true
      })
      const gatedReviewPull = (number: number, when: 'pr_bound' | 'head_advanced', source?: string) => {
        if (this.paused()) return
        const host = source === 'gitcode' ? 'gitcode' : 'github'
        const repo = forges.get(host)?.repository
        if (policyEngine.getCompiled(repo).service.egress.scenarios.pr_incremental_review === 'draft') {
          return
        }
        track((async () => {
          const item = await loadCachedItem(number, true, host)
          await runItemGate(number, host, true, item, async () => { reviews.pull(number, when, source) })
        })())
      }
      const workflow = new WorkflowDispatch(() => commands, store, () => store.settings(), engine,
        () => setup.configured() ? (setup.deployment.github?.login ?? setup.deployment.gitcode?.login ?? '') : '', log,
        gatedReviewPull, tell, async (text, place, context) => {
          const model = await evalOrDefaultModel()
          return model ? readMention(ctx.llm, model, place, text, this.lifetime, context) : classify(text, place)
        }, undefined, forges, async (modules, title, body) => {
          const model = await evalOrDefaultModel()
          return model ? classifyModules(ctx.llm, model, modules, title, body, this.lifetime) : []
        }, (source, number, author) => {
          community.recordMergedPull(source, number, author)
        }, policyEngine, (number, source, replyContext) => {
          reviews.request(number, source, replyContext)
        }, (source, repo, number, pull, state, actor) => {
          reconcileTargetClosed(source, repo, number, pull, state, actor)
        })
      workflowRef = workflow
      community.onClaimWindowElapsed = async (number, source) => {
        await this.sourceDeps.triageIssue?.(number, source)
      }
      void checks.refresh().then(() => checks.pending(), error => log(`issue check refresh failed: ${error instanceof Error ? error.message : String(error)}`))
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, get gitcodeProblem() { return setup.gitcodeProblem },
        receive: trigger => {
          const res = passes.receive(trigger)
          if (res === 'stored' && !this.paused() && trigger.meta?.ci && typeof trigger.meta.number === 'number') {
            const host = trigger.source === 'gitcode' ? 'gitcode' : 'github'
            const jobName = typeof trigger.meta.jobName === 'string' ? trigger.meta.jobName : undefined
            const prNum = trigger.meta.number
            const ciConclusion = typeof trigger.meta.ciConclusion === 'string' ? trigger.meta.ciConclusion : undefined
            if (ciConclusion === 'success') {
              const headSha = typeof trigger.meta.headSha === 'string' ? trigger.meta.headSha : undefined
              track(community.recordCiSuccess(prNum, headSha, host, jobName, trigger.text))
            } else if (ciConclusion === 'failure' || /(?:fail|error|timed_out)/i.test(trigger.text)) {
              const threadKeys = host === 'gitcode' ? [gitcodeThreadKey(prNum, true), `gitcode:${prNum}`] : [`github:${prNum}`]
              const subIds = new Set(threadKeys.flatMap(k => store.threads.get(k)?.subscriptions ?? []))
              const hasOpenWorker = store.tickets.open().some(t =>
                subIds.has(t.id) || Boolean(t.follows?.some(f => !f.closed && threadKeys.includes(f.thread))),
              )
              track(community.diagnoseCi(prNum, trigger.text, host, hasOpenWorker, jobName))
            }
          }
          return res
        },
        reviewPull: gatedReviewPull,
        checkIssue: async (number, source) => {
          if (this.paused()) return
          const host = source === 'gitcode' ? 'gitcode' : 'github'
          // Always invalidate short-TTL cache before reading an updated Issue so freshly edited bodies
          // (e.g. right after a draft resolution) are never masked by a stale cached snapshot.
          this.itemCache.delete(`${host}:issue:${number}`)
          const item = await loadCachedItem(number, false, host)
          await runItemGate(number, host, false, item, async () => {
            await checks.run(number, false, host)
            // Invalidate short-TTL cache because `checks.run` may have updated `issue-check-passed`/`issue-check-failed` labels.
            this.itemCache.delete(`${host}:issue:${number}`)
          })
        },
        triageIssue: async (number, source) => {
          if (this.paused()) return
          const host = source === 'gitcode' ? 'gitcode' : 'github'
          const issueCheck = store.settings().issueCheck
          if (issueCheck.enabled) {
            const checkKey = host === 'gitcode' ? KV.gitcode.check(String(number)) : KV.issueCheck.result(String(number))
            if (!store.get(checkKey)?.passed) return
          }
          // Never enter triage/auto-response while a pending admission/dedup/missing-info review exists for this Issue.
          const activeRepo = forges.get(host)?.repository?.toLowerCase()
          const hasPendingPreTriageDraft = policyEngine.listDrafts('pending').some(d =>
            (!activeRepo || d.repoKey.toLowerCase() === activeRepo)
            && (
              d.scenarioId === 'issue_root_cause_dedup'
              || d.scenarioId === 'intake_coarse_screening'
              || d.scenarioId === 'issue_missing_info'
            )
            && !Boolean(d.payload.isPull ?? d.payload.pull)
            && Number(d.payload.targetNumber ?? d.payload.number) === number,
          )
          if (hasPendingPreTriageDraft) return
          const item = await loadCachedItem(number, false, host)
          await runItemGate(number, host, false, item, async () => {
            const autoResp = await community.autoRespondIssue(number, host, item)
            this.itemCache.delete(`${host}:issue:${number}`)
            if (autoResp?.skipTriage) return
            await community.labelIssue(number, host)
            this.itemCache.delete(`${host}:issue:${number}`)
            await workflow.triageIssue(number, host, {
              verifiedValid: autoResp?.verifiedValid,
              ...(autoResp?.suspectFiles ? { suspectFiles: autoResp.suspectFiles } : {}),
              ...(autoResp?.verificationSummary ? { verificationSummary: autoResp.verificationSummary } : {}),
            })
          })
        },
        triagePull: async (number, source) => {
          if (this.paused()) return
          const host = source === 'gitcode' ? 'gitcode' : 'github'
          // Always invalidate short-TTL cache before triaging/re-checking an updated PR so freshly edited
          // descriptions (e.g. adding Fixes #N) or newly pushed fix commits are immediately visible.
          this.itemCache.delete(`${host}:pull:${number}`)
          const item = await loadCachedItem(number, true, host)
          await runItemGate(number, host, true, item, () => workflow.triagePull(number, host))
        },
        delegate: async trigger => {
          if (!trigger.human || this.paused()) return
          const number = Number(trigger.meta.number)
          if (number) {
            const host = trigger.source === 'gitcode' ? 'gitcode' : 'github'
            const pull = trigger.meta.isPr === true
            await runGate(number, host, pull, undefined, async () => {
              const decision = await community.guardComment({
                source: host, number, pull, login: trigger.actor.id, text: trigger.text,
              })
              if (decision.blocked) return false
              await workflow.mention(trigger)
              return true
            }, trigger)
            return
          }
          await workflow.mention(trigger)
        },
        noteMerge: (number, actor, text, at, source) => confirmation.noteMerge(number, actor, text, at, source),
        askMerge: (number, source) => confirmation.askMerge(number, source),
        observeItems: (items, source) => {
          const src: 'gitcode' | 'github' = source === 'github' ? 'github' : 'gitcode'
          const repo = getActiveRepo(src)
          if (!repo || !items.length) return
          corpus.upsert(src, repo, items.map(it => ({
            number: it.number,
            pull: it.pull,
            state: it.state,
            title: it.title,
            body: it.body,
            author: it.author,
            labels: [...it.labels],
            ...(it.assignees ? { assignees: [...it.assignees] } : {}),
            ...(it.createdAt ? { createdAt: it.createdAt } : {}),
            ...(it.updatedAt ? { updatedAt: it.updatedAt } : {}),
            ...(it.headRef ? { headRef: it.headRef } : {}),
            ...(it.baseRef ? { baseRef: it.baseRef } : {}),
            ...(it.headSha ? { headSha: it.headSha } : {}),
            ...(it.url ? { url: it.url } : {}),
          })))
          for (const it of items) {
            if (it.state === 'closed' || it.state === 'merged') {
              reconcileTargetClosed(src, repo, it.number, it.pull, it.state)
            }
          }
        } }
      resumeAfterDraftUnblock = (ev) => {
        if (this.paused() || !ev.targetNumber) return
        const num = ev.targetNumber
        const src = ev.source
        track((async () => {
          try {
            if (ev.isPull) {
              await this.sourceDeps.triagePull?.(num, src)
              this.sourceDeps.reviewPull?.(num, 'pr_bound', src)
            } else if (ev.scenarioId === 'issue_missing_info') {
              await this.sourceDeps.triageIssue?.(num, src)
            } else {
              await this.sourceDeps.checkIssue?.(num, src)
              await this.sourceDeps.triageIssue?.(num, src)
            }
          } catch (err) {
            log(`auto-resume after draft unblock ${src} #${num} failed: ${err instanceof Error ? err.message : String(err)}`)
          }
        })())
      }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        get gitcode() { return runtime.context({ kind: 'gitcode', health: ['gitcode'] }) },
        refuseAccept: triggerId => confirmation.refuseAccept(triggerId),
        developmentAsk: (text, triggerId) => confirmation.developmentAsk(text, triggerId),
        reviewRequest: (number, source, replyContext) => { reviews.request(number, source, replyContext) },
        mergePull: (number, actor, source) => policyEngine.withExplicitMandate(
          actor,
          { ...(source ? { repoKey: forges.get(source)?.repository } : {}), targetNumber: number, isPull: true },
          () => confirmation.mergePull(number, actor, source, policyEngine),
        ),
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        isPolicyAdmin: actor => policyEngine.resolveActorRole({ login: actor.id, isHuman: true }).role === 'admin',
        resumeTakeover: (ticketId, operatorLogin, reason) => {
          if (policyEngine.stateStore.isTicketTakenOver(ticketId)) {
            policyEngine.resumeTakeover(ticketId, operatorLogin, reason)
          }
        },
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      options.beforeInit?.(this)
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { openedMcpGateway?.close() } catch { /* ignore */ }
      try { openedCorpus?.close() } catch { /* ignore */ }
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  /** Why the GitCode account could not be verified even though the GitCode Source is configured. */
  get gitcodeProblem(): SetupProblem | undefined { return this.setup.gitcodeProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const savedGitcode = this.store.settings().sources.gitcode?.config
    const gitcodeRepository = resolved?.gitcode?.repository ?? (typeof savedGitcode?.repository === 'string' ? savedGitcode.repository : undefined)
    const gitcodeHost = resolved?.gitcode?.host ?? (typeof savedGitcode?.host === 'string' ? savedGitcode.host : undefined)
    const links = {
      ...(resolved ? { repository: resolved.githubRepository ?? resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}),
      ...(gitcodeRepository ? { gitcodeRepository } : {}),
      ...(gitcodeHost ? { gitcodeHost } : {}),
    }
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  listRecentCorpusItems(opts: { limit?: number; includeClosed?: boolean; source?: 'gitcode' | 'github' } = {}) {
    const s = this.store.settings()
    const defaultSource: 'gitcode' | 'github' = opts.source
      ?? (s.sources.gitcode?.enabled !== false && s.sources.gitcode?.config?.repository ? 'gitcode'
        : (this.setup.configured() && this.setup.deployment.gitcode?.repository ? 'gitcode' : 'github'))
    const repoFromSettings = (src: 'gitcode' | 'github'): string => {
      if (src === 'gitcode') {
        const cfgRepo = s.sources.gitcode?.config?.repository
        if (typeof cfgRepo === 'string' && cfgRepo.trim()) return cfgRepo.trim()
        return this.setup.configured() ? (this.setup.deployment.gitcode?.repository ?? '') : ''
      }
      const cfgRepo = s.sources.github?.config?.repository
      if (typeof cfgRepo === 'string' && cfgRepo.trim()) return cfgRepo.trim()
      return this.setup.configured() ? (this.setup.deployment.githubRepository ?? this.setup.deployment.repository ?? '') : ''
    }
    const repository = repoFromSettings(defaultSource)
    const items = repository
      ? this.corpus.listRecent(defaultSource, repository, opts.limit ?? 40, opts.includeClosed !== false)
      : []
    return { repository, source: defaultSource, fetchedAt: new Date().toISOString(), items }
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private needsCorpusSync(s: ReturnType<Store['settings']>): boolean {
    return s.dedup.enabled || s.autoResponder.enabled || s.triageLabel.enabled
      || (s.prCheck.enabled && s.prCheck.conflictWarning) || s.stale.enabled
  }
  private masterSessionTitle(): string {
    const repos: string[] = []
    const s = this.store.settings()
    const ghRepo = (this.setup.configured()
      ? (this.setup.deployment.githubRepository ?? (this.setup.deployment.github ? this.setup.deployment.repository : undefined))
      : undefined)
      ?? (s.sources.github?.enabled !== false && typeof s.sources.github?.config?.repository === 'string'
        ? s.sources.github.config.repository.trim()
        : undefined)
    const gcRepo = (this.setup.configured() ? this.setup.deployment.gitcode?.repository : undefined)
      ?? (s.sources.gitcode?.enabled !== false && typeof s.sources.gitcode?.config?.repository === 'string'
        ? s.sources.gitcode.config.repository.trim()
        : undefined)
    if (ghRepo) repos.push(ghRepo)
    if (gcRepo && !repos.includes(gcRepo)) repos.push(gcRepo)
    return repos.length > 0 ? `dsh-superagent · ${repos.join(' + ')}` : 'dsh-superagent orchestrator'
  }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    if (this.mountHttp) this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      if (this.setup.problem?.code === 'gitcodeRateLimited' && !this.closing()) {
        const retryTimer = setTimeout(() => {
          if (!this.closing()) this.setup.restart()
        }, 60_000)
        retryTimer.unref?.()
        this.disposers.push(() => clearTimeout(retryTimer))
      }
      return
    }
    this.sessions.install()
    this.executor.install()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, this.masterSessionTitle(), 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // Load repository OWNERS/MAINTAINERS and optional `.community-workflow/policy.yaml` from the live repo baseline.
    void this.policyEngine.refreshBaseline({ force: true }).catch(err =>
      this.ctx.logger.warn('dsh-superagent: initial policy baseline refresh failed: %s', String(err)))
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    if (this.needsCorpusSync(this.store.settings())) {
      this.dedup.startBackgroundSync()
    }
    this.community.startStaleTimer()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  /** Exposes this repo Runtime's optional MCP mount target so CommunityManager can route multi-repo & dual-host MCP requests on one port. */
  mcpMountTarget(sourceOverride?: 'gitcode' | 'github'): Record<string, unknown> { return this.buildMcpTarget(sourceOverride) }
  /** Enqueues an already-enriched cross-project relay directly into this primary Runtime's main Session. */
  relayExternal(requestId: string, text: string): void {
    if (this.closing()) return
    this.effects.enqueue('relay', requestId, { text })
  }
  /** Exposes this repo Runtime's HTTP host interface so a multi-repo CommunityManager can route requests to it. */
  httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, policyEngine, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes, dedup, community } = this
    return { store, sources, prompts, sessions, settings, policyEngine, engine, executor, health, machine, masterId, ready, sourceLinks, dedup, community,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, get gitcodeProblem() { return setup.gitcodeProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog(),
      listRecentCorpusItems: opts => runtime.listRecentCorpusItems(opts) }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...this.inFlight, ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      // Await optional MCP gateway server teardown (and keep-alive socket release) before returning so
      // in-process restarts (`ctx.fiber.restart()`) never hit EADDRINUSE on the same COMMUNITY_MCP_PORT.
      if (this.mcpGatewayMount) await this.mcpGatewayMount.catch(() => {})
      if (this.mcpGateway?.closeAsync) await this.mcpGateway.closeAsync().catch(() => {})
      else try { this.mcpGateway?.close() } catch { /* ignore */ }
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.policyEngine.dispose() } catch { /* ignore */ }
      try { this.community.close() } catch { /* ignore */ }
      try { this.dedup.close() } catch { /* ignore */ }
      try { this.corpus.close() } catch { /* ignore */ }
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
