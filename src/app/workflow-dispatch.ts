/** Assigns module owners and turns one @mention into one ticket, a close, a merge, or a refusal across GitHub and GitCode. */
import { scenarioForge } from './automatic-write.ts'
import { proposeAssistedFix } from './assisted-fix.ts'
import { formatGovernanceReport } from '../analysis/report.ts'
import { isDocumentationIssue } from '../plugins/auto-responder/verify.ts'
import type { Engine, Ticket, Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { KV } from '../kv.ts'
import { allowedSender, workflowFallback, type Settings } from '../policy.ts'
import { checkBlocksAccept } from '../plugins/issue-check/decide.ts'
import { parseOwnership } from '../plugins/review/owners.ts'
import { allowed, classify, contextFor, matchModulesByText, namedAssignees, parseModules, requestsCodeUpdate, resolveOwners, withoutModulesSection, type MentionAction, type MentionReading, type ModuleOwner, type TaskContext } from '../workflow/task.ts'
import { workflowRelay } from './notices.ts'
import { ForgeRegistry, publishMarkedComment, type Forge, type ForgeItem } from '../hosting/forge.ts'
import { GithubForge } from '../hosting/github-forge.ts'
import { resolveSourceRosterFiles, selectRosterPaths } from '../hosting/roster.ts'
import { withQuotedRequest } from '../plugins/github-watch/github-channel.ts'
import { githubChannel, githubPage } from '../plugins/github-watch/github-trigger.ts'
import { gitcodeChannel, gitcodePage, gitcodeThreadId, gitcodeThreadKey } from '../plugins/gitcode-watch/gitcode-trigger.ts'
import { isNonUrgentGoodFirstIssue, mergeWithGovernance, recordProfileShadow } from './governance-slot-adapters.ts'
import type { PolicyEngineBridge } from './policy-engine-bridge.ts'
import type { Store } from './store.ts'

const DISCLOSURE = 'This is by an automated agent, not a human.'
const MARKER = '<!-- dsh-superagent-triage -->'

/**
 * After a content check passes, assigns the module owner on the item's host and comments once.
 * A later mention opens or continues one ticket of the asked kind. Other tickets on that issue are not told.
 * Uses `ForgeRegistry` so GitHub and GitCode share one identical workflow implementation.
 */
export class WorkflowDispatch {
  private readonly forges: ForgeRegistry
  private readonly handledMentions = new Set<string>()
  private readonly inflightMentions = new Set<string>()
  private readonly closedLinkedIssuesByPr = new Set<string>()
  constructor(commands: () => Commands, private readonly store: Pick<Store, 'get' | 'set' | 'threads' | 'tickets'>,
    private readonly settings: () => Settings, private readonly engine: Pick<Engine, 'openTask' | 'steer'> & Partial<Pick<Engine, 'stopTicket'>>,
    private readonly agent: () => string, private readonly log: (message: string) => void,
    private readonly reviewPull?: (number: number, when: 'pr_bound' | 'head_advanced', source?: string) => void,
    private readonly tell?: (id: string, text: string) => void,
    private readonly read?: (text: string, place: 'issue' | 'pull', context?: { readonly agent?: string; readonly author?: string }) => Promise<MentionAction | MentionReading | undefined>,
    gitcode?: () => Forge | undefined,
    forges?: ForgeRegistry,
    private readonly matchModules?: (modules: readonly ModuleOwner[], title: string, body: string) => Promise<string[]>,
    private readonly onPullMerged?: (source: 'github' | 'gitcode', number: number, author: string) => void,
    private readonly policyEngine?: PolicyEngineBridge,
    private readonly onReviewRequest?: (number: number, source: string, replyContext?: { readonly actor?: string; readonly said?: string }) => void,
    private readonly onTargetClosed?: (source: 'github' | 'gitcode', repo: string, number: number, pull: boolean, state: 'closed' | 'merged', actor: string) => void) {
    this.forges = forges ?? new ForgeRegistry({
      github: () => new GithubForge(commands),
      ...(gitcode ? { gitcode } : {}),
    })
  }
  /** Assigns an issue once it has passed, or at once when the content check is off. A failed check assigns nobody. */
  async triageIssue(
    number: number,
    source = 'github',
    verificationCtx?: { readonly verifiedValid?: boolean; readonly suspectFiles?: readonly string[]; readonly verificationSummary?: string },
  ): Promise<void> {
    await this.assignIssue(number, source, verificationCtx)
  }
  private async assignIssue(
    number: number,
    source = 'github',
    verificationCtx?: { readonly verifiedValid?: boolean; readonly suspectFiles?: readonly string[]; readonly verificationSummary?: string },
  ): Promise<string[]> {
    const { issueCheck } = this.settings()
    const result = this.store.get(this.checkKey(number, source))
    if (issueCheck.enabled && !result?.passed) return []
    return this.assign(number, false, source, false, verificationCtx)
  }
  assignedOwner(number: number, pull: boolean, source = 'github'): string | undefined {
    const login = this.store.get(this.ownerKey(number, pull, source))?.login?.trim()
    return login || undefined
  }
  /** Starts an approved documentation automated-fix worker task using the maintainer's explicit approval mandate. */
  async startApprovedAssistedFix(params: {
    readonly source: string
    readonly number: number
    readonly operatorLogin: string
    readonly instruction?: string
  }): Promise<void> {
    const src = params.source === 'gitcode' ? 'gitcode' : 'github'
    const forge = this.forges.get(src)
    if (!forge) return
    const item = await forge.load(params.number, false)
    if (item.state !== 'open') return
    const text = params.instruction?.trim()
      || `经责任人 @${params.operatorLogin} 审批，请为文档类 Issue #${params.number}（${item.title}）执行代码仓文档自动修复并提交关联 PR（创建 PR 时请务必关联 Issue #${params.number} 并在正文包含 Fixes #${params.number}）。`
    const threadId = src === 'gitcode' ? gitcodeThreadId(params.number, false) : String(params.number)
    const itemUrl = src === 'gitcode'
      ? gitcodePage(forge.repository, params.number, false)
      : githubPage(forge.repository, params.number, false)
    const channel = src === 'gitcode'
      ? gitcodeChannel(params.number, itemUrl, undefined, false)
      : githubChannel(params.number, itemUrl)
    const trigger: Trigger = {
      id: `assisted-fix:${src}:${params.number}:${Date.now()}`,
      source: src,
      threads: [{ source: src, id: threadId }],
      actor: { source: src, id: params.operatorLogin },
      human: true,
      addressed: 'mention',
      text: `@${this.account(forge)} 代码开发：${text}`,
      at: new Date().toISOString(),
      channel,
      url: itemUrl,
      meta: { number: params.number, isPr: false, approvedAssistedFix: true },
    }
    if (this.policyEngine) {
      await this.policyEngine.withExplicitMandate(
        params.operatorLogin,
        { repoKey: forge.repository, targetNumber: params.number, isPull: false },
        () => this.delegate(forge, trigger, 'code', item),
      )
    } else {
      await this.delegate(forge, trigger, 'code', item)
    }
  }
  /** Starts an approved AI code-update worker task on an Issue auto-fix PR based on code review feedback. */
  async startApprovedPrCodeUpdate(params: {
    readonly source: string
    readonly number: number
    readonly operatorLogin: string
    readonly instruction?: string
  }): Promise<void> {
    const src = params.source === 'gitcode' ? 'gitcode' : 'github'
    const forge = this.forges.get(src)
    if (!forge) return
    const item = await forge.load(params.number, true)
    if (item.state !== 'open') return
    const text = params.instruction?.trim()
      || `经维护者 @${params.operatorLogin} 审批，请根据 PR #${params.number}（${item.title}）最新代码检视意见修改代码并推送更新提交。`
    const threadId = src === 'gitcode' ? gitcodeThreadId(params.number, true) : String(params.number)
    const itemUrl = src === 'gitcode'
      ? gitcodePage(forge.repository, params.number, true)
      : githubPage(forge.repository, params.number, true)
    const channel = src === 'gitcode'
      ? gitcodeChannel(params.number, itemUrl, undefined, true)
      : githubChannel(params.number, itemUrl)
    const trigger: Trigger = {
      id: `pr-ai-update:${src}:${params.number}:${Date.now()}`,
      source: src,
      threads: [{ source: src, id: threadId }],
      actor: { source: src, id: params.operatorLogin },
      human: true,
      addressed: 'mention',
      text: `@${this.account(forge)} 代码开发：${text}`,
      at: new Date().toISOString(),
      channel,
      url: itemUrl,
      meta: { number: params.number, isPr: true, approvedPrAiCodeUpdate: true },
    }
    if (this.policyEngine) {
      await this.policyEngine.withExplicitMandate(
        params.operatorLogin,
        { repoKey: forge.repository, targetNumber: params.number, isPull: true },
        () => this.delegate(forge, trigger, 'code', item),
      )
    } else {
      await this.delegate(forge, trigger, 'code', item)
    }
  }
  /** After a manual/draft Issue assignee approval completes, propose doc assisted-fix if the Issue is a documentation Issue. */
  async maybeProposeDocAssistedFix(params: {
    readonly source: string
    readonly number: number
    readonly assignees: readonly string[]
  }): Promise<void> {
    if (!this.policyEngine) return
    const src = params.source === 'gitcode' ? 'gitcode' : 'github'
    const forge = this.forges.get(src)
    if (!forge) return
    const item = await forge.load(params.number, false).catch(() => undefined)
    if (!item || item.state !== 'open') return
    const labels = (item.labels ?? []).map(l => l.name)
    if (!isDocumentationIssue({ title: item.title, body: item.body ?? '', labels })) return
    this.policyEngine.enqueueAssistedFixProposalDraft({
      repoKey: forge.repository,
      source: forge.source,
      number: params.number,
      assignees: params.assignees,
      title: item.title,
    })
  }
  /** Assigns a pull request from its changed paths or labels, then reviews a new head. */
  async triagePull(number: number, source = 'github'): Promise<void> {
    await this.assign(number, true, source)
  }
  /** Handles one mention. A comment that does not mention the agent never reaches this. */
  async mention(trigger: Trigger): Promise<void> {
    const number = Number(trigger.meta.number)
    if (!number) return
    const legacyKey = 'mention:' + trigger.id
    const deliveryKey = 'mention.v2:' + JSON.stringify([trigger.source, this.forges.get(trigger.source === 'gitcode' ? 'gitcode' : 'github')?.repository,
      trigger.meta.isPr === true, number, trigger.id])
    if (this.policyEngine?.stateStore.hasSeenDelivery(legacyKey)) return
    if (this.inflightMentions.has(deliveryKey) || this.handledMentions.has(deliveryKey) || this.policyEngine?.stateStore.hasSeenDelivery(deliveryKey)) {
      return
    }
    this.inflightMentions.add(deliveryKey)
    try {
      await this.handleMention(trigger, number)
      this.handledMentions.add(deliveryKey)
      this.policyEngine?.stateStore.markDeliverySeen(deliveryKey)
    } finally {
      this.inflightMentions.delete(deliveryKey)
    }
  }
  private async handleMention(trigger: Trigger, number: number): Promise<void> {
    const source = trigger.source === 'gitcode' ? 'gitcode' : 'github'
    const place = trigger.meta.isPr === true ? 'pull' : 'issue'
    const pull = place === 'pull'
    const actor = trigger.actor.id
    const said = this.said(trigger.text)
    const activeRepoKey = this.forges.get(source)?.repository
    const rbacRole = this.policyEngine?.resolveActorRole({ login: actor, isHuman: true }, activeRepoKey)
    const admin = rbacRole ? rbacRole.role === 'admin' : Boolean(allowedSender(this.settings(), { source, id: actor }))
    // Route explicit PR re-review mentions (e.g. `@agent 再次review`, `@agent 重新评审`) straight to ReviewDispatch.request
    // so unchanged PR commits receive a clear explanation instead of opening an unrelated `explain` worker ticket.
    const spokenForReview = trigger.text.replace(/\[?@[A-Za-z0-9_-]+\]?(?:\([^)]+\))?/g, '').trim()
    // A reserved authorization cannot fall through to an ordinary code worker.
    if (trigger.text.includes('授权辅助修复')) {
      const match = /^@([\w-]+)\s+授权辅助修复[ \t]+(\S+)[ \t]+([^\r\n]{1,500})$/u.exec(trigger.text.trim())
      const forge = this.forges.require(source)
      const host = this.policyEngine?.assistedFixHost()
      if (!this.policyEngine || !host || pull || !match || !sameName(match[1]!, forge.login)
        || !trigger.human || trigger.source !== source || trigger.actor.source !== source
        || checkBlocksAccept(this.settings().issueCheck.enabled, this.settings().issueCheck.blockAccept, this.store.get(this.checkKey(number, source))?.passed)) {
        this.progress(number, 'refused', { reason: 'assisted_fix_unavailable', actor, trigger: trigger.id }, source)
        return
      }
      const receipt = await proposeAssistedFix(this.policyEngine, host, forge, { source, repository: forge.repository,
        issue: number, actor, path: match[2]!, acceptance: match[3]!, triggerId: trigger.id })
      this.progress(number, 'opened', { task: 'assisted-fix', ticket: receipt.ticketId, pr: receipt.number, actor, trigger: trigger.id }, source)
      return
    }
    const isExplicitPrReviewAsk = pull
      && Boolean(this.onReviewRequest)
      && /^(?:请|麻烦|帮忙|帮我)?\s*(?:再次|重新|再|继续)?\s*(?:review|re-?review|评审|代码评审|code\s*review)(?:\s*(?:一下|一遍|下|这条\s*pr|本\s*pr))?[。！!？?]*$/i.test(spokenForReview)
    if (isExplicitPrReviewAsk) {
      const forge = this.forges.require(source)
      const loaded = await forge.load(number, true)
      const names = await this.ownerNames(forge)
      if ((rbacRole?.isMaintainer || rbacRole?.isCommitter) && !names.some(n => sameName(n, actor))) names.push(actor)
      const assignees = (loaded.assignees ?? []).map(person => person.login)
      const isAuthor = sameName(actor, loaded.user.login)
      const isMaintainer = names.some(n => sameName(n, actor))
      const isAssignee = assignees.some(person => sameName(person, actor))
      if (!admin && !isMaintainer && !isAssignee && !isAuthor) {
        await this.reply(number, '只有 PR 创建者、负责人、仓库维护者或管理员可以触发再次评审。', undefined, said, source, true)
        this.progress(number, 'refused', { reason: 'permission', action: 'review', actor, trigger: trigger.id, said }, source)
        return
      }
      if (this.policyEngine) {
        await this.policyEngine.withExplicitMandate(actor, { repoKey: forge.repository, targetNumber: number, isPull: true }, async () => {
          this.onReviewRequest!(number, source, { actor, said })
        })
      } else {
        this.onReviewRequest!(number, source, { actor, said })
      }
      return
    }
    const mentionFacts = pull ? await this.pullAuthorFacts(source, number) : undefined
    const reading = await this.actionOf(trigger.text, place, mentionFacts)
    const action = reading.action
    if (!action) {
      // Under PolicyEngine RBAC, silently ignore unclear chitchat mentions from unauthorized users (no public spam);
      // reply with usage guidance to admins/maintainers (and preserve legacy standalone behavior when no PolicyEngine is attached).
      if (!this.policyEngine || admin || rbacRole?.isMaintainer || rbacRole?.isCommitter) {
        await this.reply(number, '这条 @ 没有说明要做的事。常用指令示例：`解释原因`、`给出方案`、`停止任务`，或由负责人/维护者要求 `代码开发`、`转派给 @账号`、`关闭`、`合入`、`拒绝`。', undefined, said, source, pull)
      }
      this.progress(number, 'refused', { reason: 'unclear', actor, trigger: trigger.id, said }, source)
      return
    }
    const exemptFromCheck = admin || action === 'close' || action === 'reject' || action === 'assign' || action === 'stop'
    if (place === 'issue' && !exemptFromCheck && checkBlocksAccept(this.settings().issueCheck.enabled, this.settings().issueCheck.blockAccept, this.store.get(this.checkKey(number, source))?.passed)) {
      await this.reply(number, '规范检查还没通过，通过之后再 @ 智能体。', undefined, said, source, false)
      this.progress(number, 'refused', { reason: 'check', actor, trigger: trigger.id, said }, source)
      return
    }
    if (pull && await this.refuseForeignCodeUpdate(number, source, said, actor, trigger.id, trigger.text, reading, mentionFacts)) return
    const assigned = exemptFromCheck ? [] : pull ? await this.assign(number, true, source, true) : await this.assignIssue(number, source)
    const forge = this.forges.require(source)
    const loaded = await forge.load(number, pull)
    const people = loaded.assignees ?? []
    const addedAssignees = assigned.filter(login => !people.some(person => sameName(person.login, login))).map(login => ({ login }))
    const item = addedAssignees.length ? { ...loaded, assignees: [...people, ...addedAssignees] } : loaded
    const names = await this.ownerNames(forge)
    const localFileMaintainer = names.some(n => sameName(n, actor))
    if ((rbacRole?.isMaintainer || rbacRole?.isCommitter) && !localFileMaintainer) names.push(actor)
    const assignees = (item.assignees ?? []).map(person => person.login)
    const policyAction = (action === 'reject' ? 'pull.reject' : `${place}.${action}`) as Parameters<PolicyEngineBridge['authorizeAction']>[0]['action']
    const isAuthor = sameName(actor, item.user.login)
    const isAssignee = assignees.some(a => sameName(a, actor))
    const isMaintainer = names.some(n => sameName(n, actor))
    const authorSelfServiceActions = new Set(['issue.close', 'issue.assign', 'issue.stop', 'pull.reject', 'pull.stop'])
    const assigneeFollowupActions = new Set(['issue.explain', 'issue.design', 'issue.code', 'issue.stop', 'pull.explain', 'pull.design', 'pull.code', 'pull.stop'])
    const selfMergeBlocked = place === 'pull' && action === 'merge' && isAuthor && !admin
    let permitted: boolean
    if (this.policyEngine) {
      const compiled = this.policyEngine.getCompiled(forge.repository)
      const strictCase = compiled.admission.sigRoster?.strictCaseGitcodeId ?? true
      const nowIso = new Date().toISOString()
      const isObservationCandidate = !admin && !isMaintainer && compiled.admission.candidateCommitters.some(c =>
        (strictCase ? c.gitcodeId === actor : c.gitcodeId.toLowerCase() === actor.toLowerCase())
        && Date.parse(c.expiresAt) > Date.parse(nowIso),
      )
      const changedPaths = pull ? await forge.changedPaths(number).catch(() => [] as string[]) : []
      // Only fall back to platformRole='maintainer' for local MAINTAINERS/OWNERS files when PolicyEngine
      // has not already resolved a more specific role (e.g. committer from sigRoster / subdirectory OWNERS).
      const engineResolvedElevated = rbacRole !== undefined && rbacRole.role !== 'contributor'
      const rbacRes = this.policyEngine.authorizeAction({
        actor: {
          login: actor,
          isHuman: true,
          ...(admin
            ? { platformRole: 'admin' as const }
            : localFileMaintainer && !engineResolvedElevated
              ? { platformRole: 'maintainer' as const }
              : {}),
        },
        action: policyAction,
        authorLogin: item.user.login,
        ...(changedPaths.length > 0 ? { changedPaths } : {}),
        mandateStrength: 'explicit',
      }, {
        repoKey: forge.repository,
        targetSource: forge.source, targetRepo: forge.repository, targetKind: pull ? 'pr' : 'issue', targetNumber: number, targetLabel: `${forge.source} ${pull ? '!' : '#'}${number}`,
      })
      // When PolicyEngine RBAC is active, honor its configured 4-role matrix (`admin > maintainer > committer > contributor`)
      // while enforcing observation-period `candidate_committers` read-only limits, preserving author self-service &
      // assigned-owner follow-up rights, and blocking non-maintainer PR self-merge.
      const nativeAllowed = allowed(action, place, actor, item.user.login, assignees, names, admin)
      const candidateWriteBlocked = isObservationCandidate && !isAuthor && ['merge', 'close', 'reject', 'assign', 'code'].includes(action)
      permitted = !selfMergeBlocked
        && !candidateWriteBlocked
        && (
          rbacRes.allowed
          || (isAuthor && authorSelfServiceActions.has(policyAction) && nativeAllowed)
          || (isAssignee && assigneeFollowupActions.has(policyAction) && nativeAllowed)
        )
    } else {
      permitted = allowed(action, place, actor, item.user.login, assignees, names, admin)
    }
    if (!permitted) {
      await this.reply(number, this.refusal(action, assignees, place, isAuthor), undefined, said, source, pull)
      this.progress(number, 'refused', { reason: 'permission', action, actor, trigger: trigger.id, said }, source)
      return
    }
    const runScoped = async (fn: () => Promise<void>) => {
      if (this.policyEngine) {
        await this.policyEngine.withExplicitMandate(actor, {
          repoKey: forge.repository,
          targetNumber: number,
          isPull: pull,
          authorSelfService: isAuthor && authorSelfServiceActions.has(policyAction),
        }, fn)
      } else {
        await fn()
      }
    }
    if (action === 'close') { await runScoped(() => this.closeIssue(forge, number, place, item.body ?? '', said, actor, trigger.id)); return }
    if (action === 'reject') {
      await runScoped(async () => {
        await forge.closePull(number)
        const egressState = this.policyEngine?.latestEgressForRelay({ source: forge.source, place: 'pull', number })?.deliveryState
        if (!egressState || egressState === 'executed') {
          this.onTargetClosed?.(forge.source, forge.repository, number, true, 'closed', actor)
          if (this.policyEngine?.getFeatureFlags().deliveryClosureAssetFeedback) {
            try {
              const feedback = this.policyEngine.slotAdapters.runDeliveryClosureFeedback({
                repoKey: forge.repository, source: forge.source, prNumber: number, outcome: 'closed_rejected',
                headSha: item.head?.sha, authorLogin: item.user.login, reviewerLogins: isAuthor ? [] : [actor],
                confirmedByMaintainer: false, operatorLogin: actor,
                linkedIssueNumbers: isAuthor ? [] : this.linked(item.body ?? ''),
              })
              if (feedback.enabled) {
                for (const notice of feedback.linkedIssueNotices) {
                  await forge.comment(notice.issueNumber, notice.summary, false).catch(() => {})
                }
              }
            } catch { this.log(`delivery feedback for ${forge.source} #${number} unavailable`) }
          }
        } else {
          this.progress(number, 'close_pending', { actor, trigger: trigger.id, said, reason: egressState }, source)
          return
        }
        await this.reply(number, `已按 @${actor} 的要求关闭这条 PR。关联的 issue 不关闭。`, undefined, said, source, true)
        this.progress(number, 'rejected', { actor, trigger: trigger.id, said }, source)
      })
      return
    }
    if (action === 'merge') { await runScoped(() => this.merge(forge, number, actor, item.body ?? '', trigger.id, said, item.user.login, item)); return }
    if (action === 'assign') { await runScoped(() => this.addAssignee(forge, number, trigger.text, said, actor, trigger.id, pull)); return }
    if (action === 'stop') { await runScoped(() => this.stopTickets(forge, number, pull, said, actor, trigger.id)); return }
    await runScoped(() => this.delegate(forge, trigger, action, item))
  }
  private async assign(
    number: number,
    pull: boolean,
    source = 'github',
    skipIfPrCheckFailed = false,
    verificationCtx?: { readonly verifiedValid?: boolean; readonly suspectFiles?: readonly string[]; readonly verificationSummary?: string },
  ): Promise<string[]> {
    const key = this.ownerKey(number, pull, source)
    const saved = this.store.get(key)
    const forge = scenarioForge(this.forges.require(source), 'reviewer_recommendation')
    const item = await forge.load(number, pull)
    if (item.state && item.state !== 'open') return []
    if (skipIfPrCheckFailed && pull && (item.labels ?? []).some(l => sameName(l.name, this.settings().prCheck.failedLabel))) return []
    if (!pull && this.policyEngine?.getFeatureFlags().assistedFixAutoClaim && isNonUrgentGoodFirstIssue(item.labels.map(l => l.name))) {
      const claim = this.policyEngine.slotAdapters.evaluateAssistedFixAutoClaim({
        isGoodFirstIssue: true, hasHumanAssignee: item.assignees.length > 0, openedAtIso: item.updatedAt ?? '',
      })
      if (!claim.enabled || !claim.eligibleForAutoFix) return []
    }
    const sha = item.head?.sha
    const account = this.account(forge)
    if (saved?.login && (!pull || saved.sha === sha)) return []
    const { modules, rootMaintainers } = await this.loadRoster(forge)
    const fallback = workflowFallback(this.settings(), source)
    const names = [...rootMaintainers, ...modules.flatMap(mod => mod.people), ...fallback]
    const assignees = item.assignees ?? []
    const existingResponsible = assignees.map(person => person.login).filter(login => !sameName(login, account)
      && (!sameName(login, item.user.login) || names.some(name => sameName(name, login))))
    const labels = (item.labels ?? []).map(label => label.name)
    const paths = pull ? await forge.changedPaths(number) : []
    const wfRules = this.policyEngine?.businessRules().workflow
    const prByPath = wfRules ? wfRules.prByPath : this.settings().policy.workflow.prByPath
    const fallbackToRoot = wfRules ? wfRules.fallbackToRoot : this.settings().policy.workflow.fallbackToRoot
    let semanticModules: string[] = []
    if (!existingResponsible.length && !pull && modules.length && !labels.some(label => modules.some(mod => [mod.name, ...mod.labels].some(name => sameName(name, label))))) {
      semanticModules = matchModulesByText(modules, item.title, item.body ?? '')
      if (!semanticModules.length && this.matchModules) {
        try { semanticModules = await this.matchModules(modules, item.title, item.body ?? '') }
        catch (error) { this.log(`module classification for #${number} failed: ${error instanceof Error ? error.message : String(error)}`) }
      }
    }
    const inheritedIssue = pull && !existingResponsible.length
      ? await this.resolveInheritedIssueOwners(forge, number, source, item, account)
      : { owners: [] as string[] }
    const rawChosen = existingResponsible.length
      ? existingResponsible
      : inheritedIssue.owners.length
        ? inheritedIssue.owners
        : resolveOwners({ modules, labels, paths, fallback, agent: account, prByPath: pull && prByPath, semanticModules, rootMaintainers, fallbackToRoot })
    // On a PR, prefer non-author reviewers so hosts like GitCode do not reject self-assignment (`author cannot operate their own merge request`).
    const nonAuthorChosen = pull && !existingResponsible.length
      ? rawChosen.filter(candidate => !sameName(candidate, item.user.login))
      : rawChosen
    const builtInOwners = nonAuthorChosen.length ? nonAuthorChosen : rawChosen
    const chosen = !pull && !existingResponsible.length && this.policyEngine?.getFeatureFlags().thirdPartySlotManifestLoader
      ? await this.policyEngine.slotAdapters.chooseIssueOwners(this.policyEngine, {
          repoKey: forge.repository, source: forge.source, number, owners: builtInOwners,
        }) : builtInOwners
    // Compare against the actual slot decision. Profile advice has no assignment authority.
    if (!existingResponsible.length && this.policyEngine?.getFeatureFlags().externalProfilePlugins && builtInOwners.length > 0) {
      const extTriage = await this.policyEngine.evaluateExternalMaintainerTriage({
        platform: forge.source, number,
        repository: forge.repository,
        itemType: pull ? 'pr' : 'issue',
        authorLogin: item.user.login,
        title: item.title,
        changedPaths: paths,
        labels,
        candidateOwners: builtInOwners,
      }).catch(() => undefined)
      if (extTriage) {
        recordProfileShadow(this.policyEngine, forge, item, pull, {
          plugin: 'maintainer-triage', evaluationSha256: extTriage.evaluationSha256,
          agrees: chosen.length === extTriage.recommendedAssignees.length
            && chosen.every(owner => extTriage.recommendedAssignees.some(handle => sameName(handle, owner))),
        })
      }
    }
    const hasPendingReassignDraft = Boolean(this.policyEngine?.listDrafts('pending', 200).some(d =>
      d.repoKey === forge.repository
      && d.scenarioId === 'reviewer_recommendation'
      && (d.kind === 'assign_reviewer' || d.payload?.op === 'addAssignee')
      && Number(d.payload?.targetNumber ?? d.payload?.number) === number
      && Boolean(d.payload?.isPull ?? d.payload?.pull) === pull,
    ))
    const assigned: string[] = []
    let assignmentDeferred = hasPendingReassignDraft
    let placedOnPlatform = false
    let lastAssignError = ''
    if (!saved?.login && !hasPendingReassignDraft && chosen.length) {
      for (const candidate of chosen) {
        if (assignees.some(person => sameName(person.login, candidate))) { assigned.push(candidate); continue }
        try {
          await forge.addAssignee(number, candidate, pull)
          const state = this.policyEngine?.latestEgressForRelay({ source: forge.source, place: pull ? 'pull' : 'issue', number, scenarioId: 'reviewer_recommendation' })
          if (state && state.deliveryState !== 'executed') { assignmentDeferred = true; continue }
          assigned.push(candidate)
          placedOnPlatform = true
        } catch (error) {
          lastAssignError = error instanceof Error ? error.message : String(error)
          this.log(`assign #${number} to ${candidate} failed: ${lastAssignError}`)
        }
      }
    }
    const login = saved?.login || assigned[0] || ''
    const mentions = assigned.map(person => `@${person}`).join(' ')
    const placeLabel = pull ? 'PR' : 'issue'
    const noticeAlreadyDone = assigned.length > 0 && !placedOnPlatform && !assignmentDeferred && Boolean(this.policyEngine?.isGate3Enforced())
    if (!noticeAlreadyDone && !saved && (!assignmentDeferred || assigned.length)) {
      const selfAssignRejected = pull
        && chosen.length > 0
        && chosen.every(candidate => sameName(candidate, item.user.login))
        && /author cannot operate|cannot assign.*author|self/i.test(lastAssignError)
      const summary = assigned.length
        ? (pull && inheritedIssue.issueNumber
          ? `已沿用关联 Issue #${inheritedIssue.issueNumber} 的责任人 ${mentions} 负责这条自动修复 PR。`
          : `已指定 ${mentions} 负责这条 ${placeLabel}。`)
        : chosen.length
          ? (selfAssignRejected
            ? `唯一候选维护者 ${chosen.map(person => `@${person}`).join(' ')} 为当前 PR 作者，${forge.hostLabel} 禁止 PR 作者自指派为评审负责人。`
            : `找到 ${chosen.map(person => `@${person}`).join(' ')}，但 ${forge.hostLabel} 没有接受这次指派（该账号可能缺少对应仓库权限）。`)
          : `没有匹配的模块维护人，看板里也没有兜底负责人，所以这条 ${placeLabel} 还不能分配。`
      let reassignDraftQueued = false
      if (!assigned.length && this.policyEngine) {
        const queued = this.policyEngine.enqueueTriageReassignmentDraft({
          repoKey: forge.repository,
          source: forge.source,
          number,
          pull,
          failedCandidates: chosen,
          ...(lastAssignError ? { failureReason: lastAssignError.slice(0, 300) } : {}),
          summary,
          authorLogin: item.user.login,
        })
        reassignDraftQueued = Boolean(queued.draftId)
      }
      const result = assigned.length
        ? `已指派负责人（${mentions}）`
        : chosen.length
          ? (selfAssignRejected
            ? `暂无法自指派（作者即唯一候选维护者：${chosen.map(person => `@${person}`).join(' ')}）`
            : `指派未生效（候选：${chosen.map(person => `@${person}`).join(' ')}）`)
          : '未匹配到模块或兜底负责人'
      let assistedFixProposed = false
      const isDocIssue = !pull && isDocumentationIssue({ title: item.title, body: item.body ?? '', labels })
      if (!pull && assigned.length > 0 && isDocIssue && this.policyEngine) {
        const queuedFix = this.policyEngine.enqueueAssistedFixProposalDraft({
          repoKey: forge.repository,
          source: forge.source,
          number,
          assignees: assigned,
          ...(verificationCtx?.suspectFiles ? { suspectFiles: verificationCtx.suspectFiles } : {}),
          ...(verificationCtx?.verificationSummary ? { verificationSummary: verificationCtx.verificationSummary } : {}),
          title: item.title,
        })
        assistedFixProposed = Boolean(queuedFix.draftId)
      }
      const nextStep = assigned.length
        ? (!pull
          ? (isDocIssue
            ? (assistedFixProposed
              ? `自动修复说明：本 Issue 属于文档类问题且有效性验证通过，已向责任人 ${mentions} 推送自动修复启动审批（当前仅文档类 Issue 支持自动修复）；责任人在「待决审批」确认后将自动启动文档修复并提交 PR。`
              : '自动修复说明：本 Issue 属于文档类问题，支持启动自动修复；负责人或维护者可在评论区 `@ 智能体 代码开发` 启动自动文档修复。')
            : '自动修复说明：当前仅文档类 Issue 支持自动启动修复，本单为非文档类问题暂不自动启动修复；如需进一步委托分析、设计或开发，可由负责人或维护者在评论区 `@ 智能体` 说明诉求。')
          : `如需进一步委托分析、设计或开发，可由负责人或维护者在评论区 @ 智能体说明诉求。`)
        : reassignDraftQueued
          ? '已通知维护者在协同面板「待决审批」中指定其他具备仓库权限的负责人，或由维护者在评论区使用 `@智能体 转派给 @其他维护者`。'
          : chosen.length
            ? (selfAssignRejected
              ? '请由其他维护者在评论区介入评审，或使用 `@智能体 转派给 @其他维护者` 指定评审负责人。'
              : '如需继续，请检查仓库协作者权限，或由仓库维护者/管理员账号 @ 智能体介入。')
            : '建议在仓库 `MAINTAINERS` 中补充对应模块负责人，或在管理面板配置兜底负责人。'
      await this.publishTriage(forge, number, pull, formatGovernanceReport({
        heading: '维护者分诊与指派',
        checkName: '分诊与负责人指派（workflow-triage）',
        result,
        summary,
        nextStep,
        marker: MARKER,
      }))
      this.progress(number, assigned.length ? 'assigned' : chosen.length ? 'assign_failed' : 'unassigned', {
        place: pull ? 'pull' : 'issue',
        ...(assigned.length || chosen.length ? { login: (assigned.length ? assigned : chosen).join(',') } : {}),
        ...(!assigned.length && lastAssignError ? { reason: lastAssignError.slice(0, 200) } : {}),
      }, source)
    } else if (!noticeAlreadyDone && saved && !saved.login && !assigned.length && !assignmentDeferred && this.policyEngine) {
      const summary = chosen.length
        ? `找到 ${chosen.map(person => `@${person}`).join(' ')}，但 ${forge.hostLabel} 没有接受这次指派（该账号可能缺少对应仓库权限）。`
        : `没有匹配的模块维护人，看板里也没有兜底负责人，所以这条 ${placeLabel} 还不能分配。`
      this.policyEngine.enqueueTriageReassignmentDraft({
        repoKey: forge.repository,
        source: forge.source,
        number,
        pull,
        failedCandidates: chosen,
        ...(lastAssignError ? { failureReason: lastAssignError.slice(0, 300) } : {}),
        summary,
        authorLogin: item.user.login,
      })
    } else if (!noticeAlreadyDone && saved && assigned.length && !saved.login) {
      const isDocIssue = !pull && isDocumentationIssue({ title: item.title, body: item.body ?? '', labels })
      let assistedFixProposed = false
      if (!pull && isDocIssue && this.policyEngine) {
        const queuedFix = this.policyEngine.enqueueAssistedFixProposalDraft({
          repoKey: forge.repository,
          source: forge.source,
          number,
          assignees: assigned,
          ...(verificationCtx?.suspectFiles ? { suspectFiles: verificationCtx.suspectFiles } : {}),
          ...(verificationCtx?.verificationSummary ? { verificationSummary: verificationCtx.verificationSummary } : {}),
          title: item.title,
        })
        assistedFixProposed = Boolean(queuedFix.draftId)
      }
      await this.publishTriage(forge, number, pull, formatGovernanceReport({
        heading: '维护者分诊与指派',
        checkName: '分诊与负责人指派（workflow-triage）',
        result: `已指派负责人（${mentions}）`,
        summary: pull && inheritedIssue.issueNumber
          ? `已沿用关联 Issue #${inheritedIssue.issueNumber} 的责任人 ${mentions} 负责这条自动修复 PR。`
          : `已指定 ${mentions} 负责这条 ${placeLabel}。`,
        nextStep: !pull
          ? (isDocIssue && assistedFixProposed
            ? `自动修复说明：本 Issue 属于文档类问题且有效性验证通过，已向责任人 ${mentions} 推送自动修复启动审批（当前仅文档类 Issue 支持自动修复），责任人确认后将自动启动修复并提交 PR。`
            : '自动修复说明：当前仅文档类 Issue 支持自动启动修复，本单暂不自动启动修复；如需协助可由负责人或维护者在评论区 `@ 智能体` 说明诉求。')
          : '如需进一步委托分析、设计或开发，可由负责人或维护者在评论区 @ 智能体说明诉求。',
        marker: MARKER,
      }))
      this.progress(number, 'assigned', { login: assigned.join(','), place: pull ? 'pull' : 'issue' }, source)
    }
    const threadKeys = source === 'gitcode' ? [gitcodeThreadKey(number, pull), `gitcode:${number}`] : [`github:${number}`]
    const followed = this.store.tickets.open().some(ticket => ticket.follows?.some(follow => threadKeys.includes(follow.thread)))
    if (pull && sha && saved?.sha !== sha) {
      const compiled = this.policyEngine?.getCompiled(forge.repository)
      const reviewMode = compiled?.service.egress.scenarios.pr_incremental_review
      const reviewEnabled = compiled ? compiled.business.review.enabled : this.settings().review.agents.some(a => a.enabled)
      const effectiveOwners = assigned.length > 0 ? assigned : (login ? [login] : [])
      const isAgentPr = Boolean(account && sameName(item.user.login, account)) || followed
      if (this.policyEngine && reviewEnabled && reviewMode === 'draft') {
        this.policyEngine.enqueuePrReviewProposalDraft({
          repoKey: forge.repository,
          source: forge.source,
          number,
          headSha: sha,
          assignees: effectiveOwners,
          title: item.title,
          isAgentPr,
        })
      } else if (!followed) {
        this.reviewPull?.(number, saved?.sha ? 'head_advanced' : 'pr_bound', source)
      }
    }
    this.store.set(key, { login, ...sha ? { sha } : {} })
    return !saved?.login ? assigned : []
  }
  private async delegate(forge: Forge, trigger: Trigger, action: 'explain' | 'design' | 'code', item: ForgeItem): Promise<void> {
    const packed = contextFor(action, await this.context(forge, trigger, item), this.account(forge))
    const open = this.same(item.number, action, !!item.head, forge.source)
    const actor = trigger.actor.id
    if (open) {
      this.engine.steer(trigger, open, packed.scope)
      this.progress(item.number, 'continued', { task: action, ticket: open, actor, trigger: trigger.id, said: this.said(trigger.text) }, forge.source)
      return
    }
    const ticketId = this.engine.openTask(trigger, { kind: 'accept', title: packed.title, scope: packed.scope, reason: 'delegation',
      name: `${action}-${item.number}` }, action)
    if (ticketId) {
      this.log(`ticket ${ticketId} opened for #${item.number} ${action}`)
      this.progress(item.number, 'opened', { task: action, ticket: ticketId, actor, trigger: trigger.id, said: this.said(trigger.text) }, forge.source)
    }
  }
  private openTicketsOn(number: number, pull: boolean, source = 'github'): Ticket[] {
    const keys = source === 'gitcode' ? [gitcodeThreadKey(number, pull), `gitcode:${number}`] : [`github:${number}`]
    const ids = new Set(keys.flatMap(key => this.store.threads.get(key)?.subscriptions ?? []))
    return this.store.tickets.open().filter(ticket =>
      ids.has(ticket.id) || Boolean(ticket.follows?.some(follow => !follow.closed && keys.includes(follow.thread))),
    )
  }
  private same(number: number, action: 'explain' | 'design' | 'code', pull: boolean, source = 'github'): string | undefined {
    return this.openTicketsOn(number, pull, source).find(ticket => this.kind(ticket) === action)?.id
  }
  private async stopTickets(forge: Forge, number: number, pull: boolean, said: string, actor: string, trigger: string): Promise<void> {
    const open = this.openTicketsOn(number, pull, forge.source)
    if (!open.length) {
      await this.reply(number, '当前没有正在运行中的智能体工单，无需停止。', undefined, said, forge.source, pull)
      this.progress(number, 'refused', { reason: 'no_open_ticket', actor, trigger, said }, forge.source)
      return
    }
    const stopped: string[] = []
    for (const ticket of open) {
      try {
        this.engine.stopTicket?.(ticket.id, `Stopped by @${actor} via @mention`)
        this.policyEngine?.startTakeover(ticket.id, actor, `Stopped by @${actor} via @mention`)
        stopped.push(`\`${ticket.id.slice(0, 8)}\``)
      } catch (error) {
        this.log(`stop ticket ${ticket.id} on #${number} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (!stopped.length) {
      await this.reply(number, '未能停止当前运行中的工单，请在管理面板查看工单状态。', undefined, said, forge.source, pull)
      return
    }
    await this.reply(number, `已按 @${actor} 的要求停止当前运行中的工单（${stopped.join('、')}）。如需重新启动，可再次 @ 智能体说明任务。`, undefined, said, forge.source, pull)
    this.progress(number, 'stopped', { tickets: open.map(t => t.id).join(','), actor, trigger, said }, forge.source)
  }
  private kind(ticket: Ticket): string | undefined {
    return ticket.mandate.basis.via === 'delegation' ? ticket.mandate.basis.task : undefined
  }
  private async context(forge: Forge, trigger: Trigger, item: ForgeItem): Promise<TaskContext> {
    const pull = !!item.head || trigger.meta.isPr === true
    const discussion = await forge.comments(item.number, pull)
    const check = this.store.get(this.checkKey(item.number, forge.source))
    const replyTo = typeof trigger.meta.inReplyTo === 'number' ? trigger.meta.inReplyTo : undefined
    const paths = pull ? await forge.changedPaths(item.number) : undefined
    const externalFork = pull && !!item.headRepo && !!forge.repository && !sameName(item.headRepo, forge.repository) && item.maintainerCanModify !== true
    return {
      place: pull ? 'pull' : 'issue', number: item.number, title: item.title, body: item.body ?? '',
      author: item.user.login, assignees: (item.assignees ?? []).map(person => person.login),
      labels: (item.labels ?? []).map(label => label.name), ...paths ? { paths } : {}, host: forge.source,
      ...externalFork ? { externalFork: true } : {},
      ...check ? { check: { passed: check.passed, status: check.status } } : {}, comments: discussion, request: trigger.text, ...replyTo ? { replyTo } : {},
    }
  }
  private async closeIssue(forge: Forge, number: number, place: 'issue' | 'pull', body: string, said: string, actor: string, trigger: string): Promise<void> {
    const named = place === 'pull' ? [...new Set(this.numbers(said))].filter(item => forge.source === 'gitcode' || item !== number) : []
    const targets = place === 'issue' ? [number] : named.length ? named : this.linked(body, { prNumber: number, source: forge.source }).filter(item => forge.source === 'gitcode' || item !== number)
    if (!targets.length) {
      await this.reply(number, '这条评论没有指出要关闭的 issue。关闭 PR 本身请说拒绝，或说关闭这条 PR。', undefined, said, forge.source, place === 'pull')
      this.progress(number, 'refused', { reason: 'missing', actor, trigger, said }, forge.source)
      return
    }
    const closed: number[] = []
    for (const target of targets) {
      await forge.closeIssue(target, 'not_planned')
      const egressState = this.policyEngine?.latestEgressForRelay({ source: forge.source, place: 'issue', number: target })?.deliveryState
      if (!egressState || egressState === 'executed') {
        closed.push(target)
        this.onTargetClosed?.(forge.source, forge.repository, target, false, 'closed', actor)
      }
    }
    if (!closed.length) return
    await this.reply(number, `已关闭 issue ${closed.map(item => `#${item}`).join('、')}。`, undefined, said, forge.source, place === 'pull')
    this.progress(number, 'closed', { issues: closed.join(','), actor, trigger, said }, forge.source)
  }
  private async merge(forge: Forge, number: number, actor: string, body: string, trigger: string, said: string, author = '', item?: ForgeItem): Promise<void> {
    const prCheckCfg = this.settings().prCheck
    const prCheckEnabled = this.policyEngine ? this.policyEngine.businessRules().prCheck.enabled : prCheckCfg.enabled
    if (prCheckEnabled && item?.labels?.some(l => l.name.toLowerCase() === prCheckCfg.failedLabel.toLowerCase())) {
      await this.reply(number, `PR 前置规范检查未通过（当前带有 \`${prCheckCfg.failedLabel}\` 标签，请先修复描述、密钥或冲突问题），暂不合入。`, undefined, said, forge.source, true)
      this.progress(number, 'merge_blocked_pr_check', { actor, trigger, said }, forge.source)
      return
    }
    const reviewStatusKey = forge.source === 'gitcode' ? KV.gitcode.reviewStatus(String(number)) : KV.review.status(String(number))
    const reviewStatus = this.store.get(reviewStatusKey)
    if (reviewStatus?.state === 'running' && (!item?.head?.sha || !reviewStatus.head || reviewStatus.head === item.head.sha)) {
      await this.reply(number, '多专家代码评审仍在运行中，请等待评审完成后再 @ 智能体合入。', undefined, said, forge.source, true)
      this.progress(number, 'merge_blocked_review', { actor, trigger, said }, forge.source)
      return
    }
    const linkedIssues = this.linked(body, { title: item?.title, headRef: item?.head?.ref, prNumber: number, source: forge.source })
    let parsed
    try {
      parsed = await mergeWithGovernance(forge, this.policyEngine, number, actor, item?.head?.sha,
        this.settings().policy.workflow.requireCiForMerge, linkedIssues)
    } catch (error) {
      this.log(`merge #${number} on ${forge.source} failed: ${error instanceof Error ? error.message : String(error)}`)
      await this.reply(number, '暂时无法确认合入结果，请先在原帖核对当前状态。', undefined, said, forge.source, true)
      this.progress(number, 'merge_failed', { actor, trigger, said }, forge.source)
      return
    }
    if (parsed.unreadable || parsed.merged !== true) {
      const reason = parsed.message || `${forge.hostLabel} 没有返回明确的合入成功结果。`
      await this.reply(number, reason, undefined, said, forge.source, true)
      this.progress(number, 'merge_failed', { actor, trigger, said, reason: reason.slice(0, 200) }, forge.source)
      return
    }
    if (author && !parsed.deliveryUnverified) this.onPullMerged?.(forge.source, number, author)
    this.onTargetClosed?.(forge.source, forge.repository, number, true, 'merged', actor)
    const issueNoticeByNumber = new Map(parsed.linkedIssueNotices?.map(notice => [notice.issueNumber, notice.summary]))
    const closed: number[] = []
    for (const issue of linkedIssues) {
      try {
        const closureSummary = issueNoticeByNumber.get(issue)
        if (closureSummary) {
          await forge.comment(issue, closureSummary, false).catch(() => {})
        }
        if (parsed.deliveryUnverified) continue
        await forge.closeIssue(issue, 'completed')
        const state = this.policyEngine?.latestEgressForRelay({ source: forge.source, place: 'issue', number: issue })?.deliveryState
        if (state && state !== 'executed') continue
        closed.push(issue)
        this.onTargetClosed?.(forge.source, forge.repository, issue, false, 'closed', actor)
      } catch (error) {
        this.log(`close linked issue #${issue} after merging #${number} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const suffix = parsed.deliveryUnverified ? '最终合入代码树尚未核验通过，请重新验证。' : closed.length ? `已关闭关联 Issue ${closed.map(n => `#${n}`).join('、')}。` : ''
    try {
      await this.reply(number, `已按 @${actor} 的要求合入这条 PR。${suffix}`, undefined, said, forge.source, true)
    } catch (error) {
      // Hosts like GitCode may disallow commenting on a PR immediately after merge (HTTP 405).
      this.log(`post-merge reply on ${forge.source} #${number} skipped: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.progress(number, 'merged', { actor, trigger, said, ...(closed.length ? { issues: closed.join(',') } : {}) }, forge.source)
  }
  private said(text: string): string { return text.replace(/\s+/g, ' ').trim().slice(0, 180) }
  private async pullAuthorFacts(source: 'github' | 'gitcode', number: number): Promise<{ agent: string; author: string } | undefined> {
    try {
      const forge = this.forges.require(source)
      const item = await forge.load(number, true)
      return { agent: this.account(forge), author: item.user.login }
    } catch (error) {
      this.log(`pull author lookup failed: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }
  /** A code change on someone else's pull request stays with its author. The model supplies the reason; the word list covers a missing model. */
  private async refuseForeignCodeUpdate(
    number: number,
    source: 'github' | 'gitcode',
    said: string,
    actor: string,
    triggerId: string,
    text: string,
    reading: MentionReading,
    facts?: { agent: string; author: string },
  ): Promise<boolean> {
    const forge = this.forges.require(source)
    const author = facts?.author ?? (await forge.load(number, true)).user.login
    if (sameName(author, this.account(forge))) return false
    const asksCode = reading.source === 'model'
      ? Boolean(reading.declineCodeUpdate) || reading.action === 'code'
      : reading.action === 'code' || requestsCodeUpdate(text)
    if (!asksCode) return false
    const fallback = `这条 PR 不是智能体提交的，代码更新应由提交者 @${author} 本人完成。`
    const modelReason = reading.declineCodeUpdate?.includes(author) ? reading.declineCodeUpdate : undefined
    await this.reply(number, modelReason ?? fallback, undefined, said, source, true)
    this.progress(number, 'refused', { reason: 'not_agent_pull', action: 'code', actor, trigger: triggerId, said }, source)
    return true
  }
  private async actionOf(text: string, place: 'issue' | 'pull', context?: { readonly agent?: string; readonly author?: string }): Promise<MentionReading> {
    const spoken = text.replace(/@[A-Za-z0-9_-]+/g, '').trim()
    const fallback = (): MentionReading => {
      const action = classify(text, place)
      return { ...(action ? { action } : {}), source: 'fallback' }
    }
    if (!spoken || !/[A-Za-z0-9\u4e00-\u9fff]/.test(spoken)) return { source: 'fallback' }
    if (!this.read) return fallback()
    try {
      const read = await this.read(text, place, context)
      if (!read) return { source: 'model' }
      if (typeof read === 'string') return { action: read, source: 'model' }
      return { ...read, source: 'model' }
    } catch (error) {
      this.log(`mention reading failed, using the word list: ${error instanceof Error ? error.message : String(error)}`)
      return fallback()
    }
  }
  private progress(number: number, event: string, fields: Record<string, string | number | boolean> = {}, source = 'github'): void {
    if (!this.tell) return
    const relay = workflowRelay(number, event, fields, source)
    this.tell(relay.id, relay.text)
  }
  /** Closes any open Issue(s) linked to a merged PR (idempotent per repo+PR+Issue, works for P3/web/direct merges). */
  async closeLinkedIssuesForMergedPull(params: {
    readonly source: 'github' | 'gitcode'
    readonly number: number
    readonly actor: string
    readonly body?: string
    readonly title?: string
    readonly headRef?: string
  }): Promise<number[]> {
    const forge = this.forges.get(params.source)
    if (!forge) return []
    let body = params.body ?? ''
    let title = params.title ?? ''
    let headRef = params.headRef ?? ''
    if (!body && !headRef) {
      const loaded = await forge.load(params.number, true).catch(() => undefined)
      if (loaded) {
        body = loaded.body ?? ''
        title = loaded.title ?? ''
        headRef = loaded.head?.ref ?? ''
      }
    }
    const linkedIssues = this.linked(body, { title, headRef, prNumber: params.number, source: params.source })
    if (!linkedIssues.length) return []
    const closed: number[] = []
    for (const issue of linkedIssues) {
      const dedupKey = `${forge.source}:${forge.repository.toLowerCase()}:pr:${params.number}:issue:${issue}`
      if (this.closedLinkedIssuesByPr.has(dedupKey)) continue
      try {
        const issueItem = await forge.load(issue, false).catch(() => undefined)
        if (issueItem && issueItem.state && issueItem.state !== 'open') {
          this.closedLinkedIssuesByPr.add(dedupKey)
          continue
        }
        this.closedLinkedIssuesByPr.add(dedupKey)
        const closeBody = `<!-- dsh-superagent-merge:pr=${params.number} -->\n关联 PR #${params.number} 已合入目标分支，本 Issue 已自动关闭。`
        const runClose = async () => {
          await forge.closeIssue(issue, 'completed')
          const egressState = this.policyEngine?.latestEgressForRelay({ source: forge.source, place: 'issue', number: issue })?.deliveryState
          if (egressState && egressState !== 'executed') return false
          await forge.comment(issue, closeBody, false).catch(() => {})
          return true
        }
        const closeOk = this.policyEngine
          ? await this.policyEngine.withExplicitMandate(
              this.policyEngine.resolveAutomatedPolicyActor(forge.repository, params.actor || forge.login),
              { repoKey: forge.repository, targetNumber: issue, isPull: false },
              runClose,
            )
          : await runClose()
        if (!closeOk) {
          this.closedLinkedIssuesByPr.delete(dedupKey)
          continue
        }
        closed.push(issue)
        this.onTargetClosed?.(forge.source, forge.repository, issue, false, 'closed', params.actor)
      } catch (error) {
        this.closedLinkedIssuesByPr.delete(dedupKey)
        this.log(`auto-close linked issue #${issue} after PR #${params.number} merged failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return closed
  }
  private linked(
    body: string,
    extra?: { readonly title?: string; readonly headRef?: string; readonly prNumber?: number; readonly source?: string },
  ): number[] {
    const text = `${extra?.title ?? ''}\n${body ?? ''}`
    const found = [
      ...text.matchAll(/\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s*:?\s*(?:issue\s*)?#(\d+)/gi),
      ...text.matchAll(/(?:修复|关闭|解决|关联)[^\n#]{0,16}#(\d+)/gi),
      ...text.matchAll(/\/issues\/(\d+)\b/gi),
    ]
    const out = new Set<number>(found.map(match => Number(match[1])))
    if (extra?.headRef) {
      const refMatch = /(?:^|[\/_-])(?:code|assisted-(?:gitcode|github))[-_](\d+)(?=$|[^0-9])/i.exec(extra.headRef)
      if (refMatch) out.add(Number(refMatch[1]))
    }
    if (extra?.prNumber && extra?.source) {
      const threadKeys = extra.source === 'gitcode'
        ? [gitcodeThreadKey(extra.prNumber, true), `gitcode:${extra.prNumber}`]
        : [`github:${extra.prNumber}`]
      for (const ticket of this.store.tickets.open()) {
        if (!ticket.follows?.some(f => threadKeys.includes(f.thread))) continue
        for (const f of ticket.follows) {
          const m = extra.source === 'gitcode'
            ? /^gitcode:issue:(\d+)$/.exec(f.thread)
            : /^github:(\d+)$/.exec(f.thread)
          if (m && (extra.source === 'gitcode' || Number(m[1]) !== extra.prNumber)) out.add(Number(m[1]))
        }
      }
    }
    return [...out].filter(n => Number.isInteger(n) && n > 0 && (extra?.source === 'gitcode' || n !== extra?.prNumber))
  }
  private numbers(text: string): number[] {
    return [...text.matchAll(/#(\d+)/g)].map(match => Number(match[1]))
  }
  private refusal(action: MentionAction, assignees: readonly string[], place: 'issue' | 'pull' = 'issue', isAuthor = false): string {
    const who = assignees.map(person => `@${person}`).join(' ')
    const selfMergeNote = isAuthor ? '；外部提交者不能处理自己的 PR 合入' : ''
    if (!who) {
      if (action === 'assign') return '当前没有已指派的负责人。只有负责人、仓库维护者或管理员账号可以添加负责人。'
      if (action === 'explain' || action === 'close' || action === 'stop' || (place === 'pull' && action === 'design')) {
        return '当前没有已指派的负责人。只有创建者、负责人、仓库维护者或管理员账号可以 @ 智能体做这件事。'
      }
      if (action === 'code' || action === 'design') return `当前没有已指派的负责人。只有负责人、仓库维护者或管理员账号可以建立${action === 'code' ? '代码开发' : '方案'}工单。`
      if (action === 'reject') return '当前没有已指派的负责人。只有 PR 作者、负责人、仓库维护者或管理员账号可以 @ 智能体关闭（拒绝）这条 PR。'
      return `当前没有已指派的负责人。只有负责人或管理员账号可以 @ 智能体合入 PR${selfMergeNote}。`
    }
    if (action === 'assign') return `只有 ${who}、仓库维护者或管理员可以添加负责人。`
    if (action === 'explain' || action === 'close' || action === 'stop' || (place === 'pull' && action === 'design')) {
      return `只有创建者、仓库维护者或 ${who} 可以 @ 智能体做这件事。`
    }
    if (action === 'code' && place === 'pull') return `只有 ${who}、仓库维护者或管理员可以建立代码开发工单。`
    if (action === 'code' || action === 'design') {
      if (this.policyEngine) {
        return `只有仓库维护者、管理员或 ${who} 可以建立${action === 'code' ? '代码开发' : '方案'}工单（可在策略中心 RBAC 权限矩阵中调整角色授权）。`
      }
      return `只有 ${who} 可以建立${action === 'code' ? '代码开发' : '方案'}工单。`
    }
    if (action === 'reject') return `只有 PR 作者、仓库维护者、${who} 或管理员可以 @ 智能体关闭（拒绝）这条 PR。`
    return `只有 ${who} 或管理员可以 @ 智能体合入 PR${selfMergeNote}。`
  }
  private async addAssignee(forge: Forge, number: number, text: string, said: string, actor: string, trigger: string, pull: boolean): Promise<void> {
    const names = namedAssignees(text, this.account(forge))
    if (!names.length) {
      await this.reply(number, `没有写明要加上的 ${forge.hostLabel} 账号，请使用例如「\`转派给 @用户名\`」的格式指定目标负责人。`, undefined, said, forge.source, pull)
      this.progress(number, 'refused', { reason: 'unclear', actor, trigger, said }, forge.source)
      return
    }
    const added: string[] = []
    let deferred = false
    let lastError = ''
    for (const login of names) {
      try {
        await forge.addAssignee(number, login, pull)
        const state = this.policyEngine?.latestEgressForRelay({ source: forge.source, place: pull ? 'pull' : 'issue', number, scenarioId: 'reviewer_recommendation' })
        if (state && state.deliveryState !== 'executed') { deferred = true; continue }
        added.push(login)
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        this.log(`add assignee ${login} on #${number} failed: ${lastError}`)
      }
    }
    if (!added.length && deferred) return
    if (!added.length) {
      await this.reply(number, `${forge.hostLabel} 没有接受这次添加负责人。`, undefined, said, forge.source, pull)
      this.progress(number, 'assign_failed', { login: names.join(','), place: pull ? 'pull' : 'issue', actor, trigger, said, ...(lastError ? { reason: lastError.slice(0, 200) } : {}) }, forge.source)
      return
    }
    await this.reply(number, `已把 ${added.map(login => `@${login}`).join('、')} 加为负责人。`, undefined, said, forge.source, pull)
    this.progress(number, 'assigned', { login: added.join(','), place: pull ? 'pull' : 'issue', actor, trigger, said }, forge.source)
  }
  /** Loads the configured roster file(s) (`maintainers`, `owners`, or `either`) from the Source's unified paths. */
  private async loadRoster(forge: Forge): Promise<{ modules: ModuleOwner[]; rootMaintainers: string[] }> {
    const settings = this.settings()
    const files = resolveSourceRosterFiles(settings, forge.source)
    const paths = selectRosterPaths(settings.policy.workflow.roster, files)
    const texts = await Promise.all(paths.map(path => forge.maintainers(path).catch(() => '')))
    const modules: ModuleOwner[] = []
    const rootMaintainers: string[] = []
    const seen = new Set<string>()
    for (const text of texts) {
      if (!text) continue
      modules.push(...parseModules(text))
      for (const person of parseOwnership(withoutModulesSection(text)).people) {
        const key = person.toLowerCase()
        if (!seen.has(key)) { seen.add(key); rootMaintainers.push(person) }
      }
    }
    return { modules, rootMaintainers }
  }
  /** Repository roster people only. Fallback accounts only become responsible once the platform actually accepts them as assignees (or if listed as admins). */
  private async ownerNames(forge: Forge): Promise<string[]> {
    const { modules, rootMaintainers } = await this.loadRoster(forge)
    const seen = new Set<string>()
    const out: string[] = []
    for (const login of [...rootMaintainers, ...modules.flatMap(mod => mod.people)]) {
      const key = login.toLowerCase()
      if (!seen.has(key)) { seen.add(key); out.push(login) }
    }
    return out
  }
  private async publishTriage(forge: Forge, number: number, pull: boolean, body: string): Promise<void> {
    const comments = await forge.comments(number, pull).catch(() => [])
    await publishMarkedComment({ forge, number, pull, comments, marker: MARKER, body })
  }
  private async reply(number: number, text: string, marker = '<!-- dsh-superagent-delegation -->', request = '', source = 'github', pull = false): Promise<void> {
    const body = `${withQuotedRequest(`${DISCLOSURE}\n\n${text}`, request)}\n\n${marker}`
    await this.forges.require(source).comment(number, body, pull)
  }
  private async resolveInheritedIssueOwners(
    forge: Forge,
    number: number,
    source: string,
    item: ForgeItem,
    account: string,
  ): Promise<{ readonly issueNumber?: number; readonly owners: string[] }> {
    const threadKeys = source === 'gitcode' ? [gitcodeThreadKey(number, true), `gitcode:${number}`] : [`github:${number}`]
    const tickets = this.store.tickets.open()
    const boundTickets = tickets.filter(ticket => ticket.follows?.some(follow => threadKeys.includes(follow.thread)))
    const isAgentAuthored = Boolean(account && sameName(item.user.login, account))
    if (!isAgentAuthored && boundTickets.length === 0) return { owners: [] }

    const linkedIssueNumbers: number[] = []
    const addIssueNum = (n: number) => {
      if (Number.isInteger(n) && n > 0 && !linkedIssueNumbers.includes(n)) linkedIssueNumbers.push(n)
    }
    for (const ticket of boundTickets) {
      for (const follow of ticket.follows ?? []) {
        const m = source === 'gitcode'
          ? /^gitcode:issue:(\d+)$/.exec(follow.thread)
          : /^github:(\d+)$/.exec(follow.thread)
        if (m) {
          const parsed = Number(m[1])
          if (source === 'gitcode' || parsed !== number) addIssueNum(parsed)
        }
      }
      const metaIssue = /(?:^|\b)(?:code|design|explain)-(\d+)(?:\b|$)|#(\d+)/.exec(ticket.title ?? '')
      if (metaIssue) {
        const parsed = Number(metaIssue[1] ?? metaIssue[2])
        if (source === 'gitcode' || parsed !== number) addIssueNum(parsed)
      }
    }
    const text = `${item.title ?? ''}\n${item.body ?? ''}`
    for (const re of [
      /(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|修复|关闭|关联\s*(?:issue)?)\s*#(\d+)/gi,
      /\/issues\/(\d+)\b/gi,
    ]) {
      let match: RegExpExecArray | null
      while ((match = re.exec(text)) !== null) {
        const parsed = Number(match[1])
        if (source === 'gitcode' || parsed !== number) addIssueNum(parsed)
      }
    }

    for (const issueNum of linkedIssueNumbers) {
      const owners: string[] = []
      const pushOwner = (login: string | undefined) => {
        const clean = login?.trim()
        if (!clean) return
        if (account && sameName(clean, account)) return
        if (sameName(clean, item.user.login)) return
        if (!owners.some(existing => sameName(existing, clean))) owners.push(clean)
      }
      const parent = await forge.load(issueNum, false).catch(() => undefined)
      if (parent?.assignees?.length) {
        for (const a of parent.assignees) pushOwner(a.login)
      }
      if (!owners.length) {
        pushOwner(this.store.get(this.ownerKey(issueNum, false, source))?.login)
      }
      if (owners.length) return { issueNumber: issueNum, owners }
    }
    return { owners: [] }
  }
  private account(forge: Forge): string { return forge.login || this.agent() }
  private ownerKey(number: number, pull: boolean, source: string) {
    return source === 'gitcode' ? KV.gitcode.owner(`${pull ? 'pull' : 'issue'}:${number}`) : KV.workflow.owner(String(number))
  }
  private checkKey(number: number, source: string) {
    return source === 'gitcode' ? KV.gitcode.check(String(number)) : KV.issueCheck.result(String(number))
  }
}
