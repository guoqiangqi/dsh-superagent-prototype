/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { CommunitySource, CommunitySync } from '../kv.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type {
  ActionAuthDecision,
  CommunityPolicyScope,
  CircuitCappedMode,
  CircuitRecord,
  CircuitTargetKey,
  DraftQueueRecord,
  PanelPatchResult,
  PolicyAccessSnapshot,
  PolicyAction,
  PolicyDecisionRequest,
  PolicyDecisionResult,
  PolicySourceMode,
  PolicyValidationResult,
  SharedAssetSubStoreId,
  WorkflowPluginSlotId,
  TakeoverSessionRecord,
} from '@community-workflows/policy-engine'
import type { CorpusItem } from '../analysis/retrieve.ts'
import type { CommunityInsightsReport, CorpusStatusEntry } from '../analysis/corpus.ts'
import type { StaleSweepSummary } from './community-dispatch.ts'
import type { CommunityOverview, CommunityProjectStatus, CreateProjectInput, UpdateProjectInput } from './community-manager.ts'
import type { PolicyAuditView, PolicyEffectiveView } from './policy-engine-bridge.ts'
import type { GovernanceFeatureFlags } from './governance-feature-flags.ts'
import type {
  PersistedCriterionCandidateRecord,
  PersistedVerificationEvidenceRecord,
} from './policy-state-store.ts'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface Api {
  'GET state': { response: StateView }
  'GET health': { response: {
    ready: boolean
    components: Record<string, 'starting' | 'ready' | 'paused' | 'error'>
    errors: Record<string, string>
  } }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'POST sources/:id/labels': { response: { added: string[] } }
  'POST sources/:id/poke': { body?: { reason?: string; debounceMs?: number; syncCorpus?: boolean }; response: { accepted: boolean; coalesced: boolean; watchers: number; corpusSyncTriggered: boolean } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'GET policy/access': { query?: { operator?: string }; response: PolicyAccessSnapshot }
  'GET policy/effective': { query?: { operator?: string; repo?: string }; response: PolicyEffectiveView }
  'PUT policy/source-mode': { body: { sourceMode?: PolicySourceMode; gate3Enforced?: boolean; expectedRevision?: number }; response: PolicyEffectiveView }
  'POST policy/validate': { body: { yaml: string; repoKey?: string; level?: 'community' | 'community-service' | 'community-business' | 'repo' }; response: PolicyValidationResult & { standardYaml?: string; previewYaml?: string } }
  'PUT policy/community-source': { body: Pick<CommunitySource, 'repo' | 'branch' | 'path'> & { scope?: CommunityPolicyScope }; response: { ok: boolean; source: CommunitySource } }
  'POST policy/pull-community': { body?: Pick<CommunitySource, 'repo' | 'branch' | 'path'> & { scope?: CommunityPolicyScope } | { scope?: CommunityPolicyScope }; response: { ok: boolean; error?: string; effective?: PolicyEffectiveView } }
  'PUT policy/repo-path': { body: { repoKey?: string; policyPath: string; refresh?: boolean }; response: { ok: boolean; error?: string; effective: PolicyEffectiveView } }
  'POST policy/import-repo-yaml': { body: { repoKey?: string; yaml: string; expectedRevision?: number; operatorLogin?: string }; response: PanelPatchResult }
  'POST policy/apply-yaml': { body: { yaml: string; operatorLogin?: string; expectedRevision?: number; repoKey?: string }; response: PanelPatchResult }
  'POST policy/apply-patch': { body: { patch: Record<string, unknown>; operatorLogin?: string; expectedRevision?: number; repoKey?: string }; response: PanelPatchResult }
  'PUT policy/community': { body: { scope?: CommunityPolicyScope; yaml: string; expectedRevision?: number }; response: { ok: boolean; errorCode?: 'REVISION_CONFLICT' | 'VALIDATION_FAILED'; currentRevision?: number; error?: string; effective?: PolicyEffectiveView; propagatedProjects?: readonly string[] } }
  'POST policy/refresh': { body?: { repoKey?: string; targetBranch?: string; baselineCommitSha?: string; force?: boolean }; response: { usedFallback: boolean; changed: boolean; changedDomains: readonly string[]; effective: PolicyEffectiveView; error?: string } }
  'POST policy/refresh-all': { response: { communitySync?: CommunitySync; items: ReadonlyArray<{ id: string; repoKey: string; platform?: 'github' | 'gitcode'; found: boolean; changed: boolean; usedFallback: boolean; error?: string }> } }
  'POST policy/sync-settings': { response: { ok: boolean; effective: PolicyEffectiveView } }
  'POST policy/simulate-rbac': { body: { login: string; action: PolicyAction; repoKey?: string; authorLogin?: string; changedPaths?: string[]; isQuarantined?: boolean; isHuman?: boolean }; response: ActionAuthDecision }
  'POST policy/decide': { body: PolicyDecisionRequest; response: PolicyDecisionResult }
  'GET policy/circuits': { response: { items: readonly CircuitRecord[] } }
  'POST policy/circuits/trip': { body: { targetKey: CircuitTargetKey; targetMode: CircuitCappedMode; reason: string }; response: { circuit: CircuitRecord } }
  'POST policy/circuits/reset': { body: { targetKey: CircuitTargetKey; operatorLogin: string; auditReason: string; forceBeforeCooldown?: boolean }; response: { ok: boolean; errorCode?: 'UNAUTHORIZED' | 'COOLDOWN_ACTIVE' } }
  'GET policy/drafts': { query?: { status?: DraftQueueRecord['status']; limit?: number }; response: { items: readonly DraftQueueRecord[] } }
  'POST policy/drafts/:id/resolve': { body: { decision: 'approved' | 'rejected'; operatorLogin: string }; response: { ok: boolean; draft?: DraftQueueRecord; error?: string } }
  'GET policy/audit': { query?: { limit?: number }; response: PolicyAuditView & { canEditFeatureFlags?: boolean } }
  'GET policy/feature-flags': { response: { flags: GovernanceFeatureFlags } }
  'POST policy/feature-flags': { body: Partial<GovernanceFeatureFlags>; response: { flags: GovernanceFeatureFlags } }
  'GET policy/criteria': {
    query?: { repoKey?: string; status?: 'pending' | 'confirmed' | 'rejected'; limit?: number }
    response: { items: readonly PersistedCriterionCandidateRecord[]; reviewerLogin?: string; reviewableIds: readonly string[] }
  }
  'POST policy/criteria/propose': { body: { repoKey?: string; subStoreId: SharedAssetSubStoreId; slotId: WorkflowPluginSlotId; sourcePlugin: string; summary: string; scopePaths?: string[]; payload?: Record<string, unknown> }; response: { candidate: PersistedCriterionCandidateRecord } }
  'POST policy/criteria/:id/confirm': { body: { repoKey?: string; operatorLogin?: string }; response: { ok: boolean; candidate?: PersistedCriterionCandidateRecord; error?: string } }
  'POST policy/criteria/:id/reject': { body: { repoKey?: string; operatorLogin?: string }; response: { ok: boolean; error?: string } }
  'GET policy/evidence': {
    query?: { repoKey?: string; subStoreId?: SharedAssetSubStoreId; targetKind?: 'issue' | 'pr'; targetNumber?: number; commitSha?: string; limit?: number }
    response: { items: readonly PersistedVerificationEvidenceRecord[] }
  }
  'POST policy/evidence/npu-receipt': {
    body: {
      evidenceId?: string
      repoKey?: string
      source?: 'github' | 'gitcode'
      prNumber: number
      commitSha: string
      hardwareLabels: string[]
      passed: boolean
      executedJobs?: string[]
      passedJobs?: string[]
      pluginId?: string
      summary?: string
    }
    response: { ok: true; evidence: PersistedVerificationEvidenceRecord }
  }
  'GET policy/delivery-feedback': {
    query?: { repoKey?: string; consumerId?: string; onlyUnacked?: string; limit?: number; cursor?: number }
    response: {
      consumerId: string
      unackedCount: number
      nextCursor?: number
      items: readonly (Readonly<Record<string, unknown>> & { readonly receiptId: string; readonly acked: boolean })[]
    }
  }
  'POST policy/delivery-feedback/ack': {
    body: { consumerId?: string; receiptIds: string[]; repoKey?: string }
    response: { ok: true; consumerId: string; ackedCount: number }
  }
  'POST policy/takeover': { body: { ticketId: string; action: 'start' | 'begin' | 'reconcile' | 'resume'; operatorLogin: string; reason?: string; timeoutMs?: number; pendingInFlightActions?: string[]; timedOut?: boolean }; response: { session: TakeoverSessionRecord } }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET dedup/corpus': { response: { items: CorpusStatusEntry[] } }
  'GET corpus/items': {
    query?: { limit?: number; includeClosed?: string; source?: string }
    response: { repository: string; source: 'gitcode' | 'github'; fetchedAt: string; items: CorpusItem[] }
  }
  'POST dedup/corpus/sync': { response: { items: CorpusStatusEntry[] } }
  'POST dedup/corpus/reindex': { response: { items: CorpusStatusEntry[] } }
  'GET community/insights': { query?: { days?: number }; response: CommunityInsightsReport }
  'POST community/stale/sweep': { response: StaleSweepSummary }
  'GET community/projects': { response: { items: CommunityProjectStatus[] } }
  'POST community/projects': { body: CreateProjectInput; response: CommunityProjectStatus }
  'PATCH community/projects/:id': { body: UpdateProjectInput; response: CommunityProjectStatus }
  'DELETE community/projects/:id': { response: { removed: boolean } }
  'GET community/overview': { query?: { days?: number }; response: CommunityOverview }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
