/**
 * Zero-dependency `PolicyStateStore` persistence port & bounded `InMemoryPolicyStateStore` implementation.
 * Enables `superagent` (SQLite in Phase 2+) or standalone tests (in-memory) to persist
 * LKG snapshots, runtime circuits, write leases, human takeover sessions, drafts, shadow/intercept ledgers,
 * causal traces, and seen delivery IDs with strict bounded memory guarantees.
 */
import type {
  CircuitRecord,
  CompiledPolicy,
  EgressActionKind,
  EgressInterceptReason,
  PolicySnapshot,
  PolicyTraceMeta,
  ScenarioId,
} from '../types/index.ts'

export interface PersistedSnapshotRecord {
  readonly repoKey: string
  readonly snapshot: PolicySnapshot
  readonly effectiveYaml: string
  /** Keep protected inputs separate from projected settings, so deletion can remove only L-Repo. */
  readonly baseline?: {
    readonly yaml?: string
    readonly owners?: Readonly<Record<string, string>>
    readonly externalRoster?: Readonly<Record<string, string>>
    readonly sig?: import('../compiler/sig-roster.ts').SigRosterBundle
  }
  readonly savedAt: string
}

export interface WriteLeaseRecord {
  readonly leaseId: string
  readonly repoKey: string
  readonly ticketId: string
  readonly targetRef: string
  readonly expectedParentSha: string
  readonly holderActor: string
  readonly acquiredAt: string
  readonly expiresAt: string
  readonly revoked?: boolean
}

export interface TakeoverSessionRecord {
  readonly ticketId: string
  readonly repoKey: string
  readonly operatorLogin: string
  readonly phase: 'taking_over' | 'handed_over' | 'resumed'
  readonly deadlineAt?: string
  readonly pendingInFlightActions?: readonly string[]
  readonly timedOut?: boolean
  readonly startedAt: string
  readonly updatedAt: string
  readonly reason?: string
}

export interface DraftQueueRecord {
  readonly draftId: string
  readonly repoKey: string
  readonly ticketId?: string
  readonly actionId: string
  readonly kind: EgressActionKind
  readonly scenarioId?: ScenarioId
  readonly routedMaintainers: readonly string[]
  readonly coReviewers?: readonly string[]
  readonly payload: Readonly<Record<string, unknown>>
  readonly status: 'pending' | 'approved' | 'rejected' | 'expired'
  readonly createdAt: string
  readonly resolvedAt?: string
  readonly resolvedBy?: string
}

export interface ShadowLedgerRecord {
  readonly id: string
  readonly repoKey: string
  readonly actionId: string
  readonly kind: EgressActionKind
  readonly scenarioId?: ScenarioId
  readonly trace: PolicyTraceMeta
  readonly recordedAt: string
}

export interface InterceptLedgerRecord {
  readonly id: string
  readonly repoKey: string
  readonly actionId: string
  readonly kind: EgressActionKind
  readonly reason: EgressInterceptReason
  readonly trace: PolicyTraceMeta
  readonly recordedAt: string
}

export interface CausalTraceRecord {
  readonly id: string
  readonly repoKey: string
  readonly trace: PolicyTraceMeta
  readonly recordedAt: string
}

export interface PolicyStateStoreBounds {
  readonly maxSnapshotsPerRepo?: number
  readonly maxDrafts?: number
  readonly maxShadowRecords?: number
  readonly maxInterceptRecords?: number
  readonly maxTraces?: number
  readonly maxSeenDeliveries?: number
}

/**
 * Persistence port consumed by `PolicyEngineCore` & `PolicyGovernanceHub`.
 * All methods are synchronous-friendly or async-capable (`T | Promise<T>`) so both SQLite and in-memory stores fit cleanly.
 */
export interface PolicyStateStore {
  // LKG Snapshots (bounded per repo)
  saveSnapshot(record: PersistedSnapshotRecord): void
  getLatestSnapshot(repoKey: string): PersistedSnapshotRecord | undefined
  listSnapshots(repoKey: string, limit?: number): readonly PersistedSnapshotRecord[]

  // Runtime Circuits
  saveCircuit(record: CircuitRecord): void
  deleteCircuit(targetKey: string): void
  listCircuits(): readonly CircuitRecord[]

  // Write Leases
  saveWriteLease(lease: WriteLeaseRecord): void
  getWriteLease(leaseId: string): WriteLeaseRecord | undefined
  revokeWriteLease(leaseId: string): void
  listActiveWriteLeases(repoKey?: string): readonly WriteLeaseRecord[]

  // Human Takeover Sessions
  saveTakeoverSession(session: TakeoverSessionRecord): void
  getTakeoverSession(ticketId: string): TakeoverSessionRecord | undefined
  isTicketTakenOver(ticketId: string): boolean

  // Bounded Draft Queue
  enqueueDraft(draft: DraftQueueRecord): void
  updateDraftStatus(draftId: string, status: DraftQueueRecord['status'], resolvedBy?: string, resolvedAt?: string): DraftQueueRecord | undefined
  listDrafts(filter?: { readonly repoKey?: string; readonly status?: DraftQueueRecord['status']; readonly limit?: number }): readonly DraftQueueRecord[]

  // Bounded Shadow & Intercept Ledgers + Causal Traces
  appendShadow(record: ShadowLedgerRecord): void
  listShadows(repoKey?: string, limit?: number): readonly ShadowLedgerRecord[]
  appendIntercept(record: InterceptLedgerRecord): void
  listIntercepts(repoKey?: string, limit?: number): readonly InterceptLedgerRecord[]
  appendTrace(record: CausalTraceRecord): void
  listTraces(repoKey?: string, limit?: number): readonly CausalTraceRecord[]

  // Bounded Delivery Deduplication
  markDeliverySeen(deliveryId: string): boolean
  hasSeenDelivery(deliveryId: string): boolean

  // Optional in-memory compiled LKG cache
  saveCompiledLkg?(repoKey: string, compiled: CompiledPolicy): void
  getCompiledLkg?(repoKey: string): CompiledPolicy | undefined
}

function pushBounded<T>(arr: T[], item: T, maxLen: number): void {
  arr.push(item)
  if (arr.length > maxLen) {
    arr.splice(0, arr.length - maxLen)
  }
}

/**
 * Default bounded in-memory implementation of `PolicyStateStore`.
 * Suitable for unit tests, ephemeral CLI runs, and cold-start fallback.
 */
export class InMemoryPolicyStateStore implements PolicyStateStore {
  private readonly bounds: Required<PolicyStateStoreBounds>
  private readonly snapshotsByRepo = new Map<string, PersistedSnapshotRecord[]>()
  private readonly compiledLkgByRepo = new Map<string, CompiledPolicy>()
  private readonly circuits = new Map<string, CircuitRecord>()
  private readonly writeLeases = new Map<string, WriteLeaseRecord>()
  private readonly takeovers = new Map<string, TakeoverSessionRecord>()
  private readonly drafts: DraftQueueRecord[] = []
  private readonly shadows: ShadowLedgerRecord[] = []
  private readonly intercepts: InterceptLedgerRecord[] = []
  private readonly traces: CausalTraceRecord[] = []
  private readonly seenDeliveries = new Set<string>()
  private readonly seenDeliveryOrder: string[] = []

  constructor(bounds: PolicyStateStoreBounds = {}) {
    this.bounds = {
      maxSnapshotsPerRepo: Math.max(1, bounds.maxSnapshotsPerRepo ?? 20),
      maxDrafts: Math.max(1, bounds.maxDrafts ?? 500),
      maxShadowRecords: Math.max(1, bounds.maxShadowRecords ?? 1000),
      maxInterceptRecords: Math.max(1, bounds.maxInterceptRecords ?? 1000),
      maxTraces: Math.max(1, bounds.maxTraces ?? 2000),
      maxSeenDeliveries: Math.max(1, bounds.maxSeenDeliveries ?? 5000),
    }
  }

  saveSnapshot(record: PersistedSnapshotRecord): void {
    const list = this.snapshotsByRepo.get(record.repoKey) ?? []
    pushBounded(list, Object.freeze(record), this.bounds.maxSnapshotsPerRepo)
    this.snapshotsByRepo.set(record.repoKey, list)
  }

  getLatestSnapshot(repoKey: string): PersistedSnapshotRecord | undefined {
    const list = this.snapshotsByRepo.get(repoKey)
    return list && list.length > 0 ? list[list.length - 1] : undefined
  }

  listSnapshots(repoKey: string, limit?: number): readonly PersistedSnapshotRecord[] {
    const list = this.snapshotsByRepo.get(repoKey) ?? []
    if (limit !== undefined && limit >= 0) {
      return Object.freeze(list.slice(-limit))
    }
    return Object.freeze([...list])
  }

  saveCompiledLkg(repoKey: string, compiled: CompiledPolicy): void {
    this.compiledLkgByRepo.set(repoKey, compiled)
  }

  getCompiledLkg(repoKey: string): CompiledPolicy | undefined {
    return this.compiledLkgByRepo.get(repoKey)
  }

  saveCircuit(record: CircuitRecord): void {
    this.circuits.set(record.targetKey, Object.freeze(record))
  }

  deleteCircuit(targetKey: string): void {
    this.circuits.delete(targetKey)
  }

  listCircuits(): readonly CircuitRecord[] {
    return Object.freeze([...this.circuits.values()])
  }

  saveWriteLease(lease: WriteLeaseRecord): void {
    this.writeLeases.set(lease.leaseId, Object.freeze(lease))
  }

  getWriteLease(leaseId: string): WriteLeaseRecord | undefined {
    return this.writeLeases.get(leaseId)
  }

  revokeWriteLease(leaseId: string): void {
    const existing = this.writeLeases.get(leaseId)
    if (existing) {
      this.writeLeases.set(leaseId, Object.freeze({ ...existing, revoked: true }))
    }
  }

  listActiveWriteLeases(repoKey?: string): readonly WriteLeaseRecord[] {
    const out: WriteLeaseRecord[] = []
    for (const lease of this.writeLeases.values()) {
      if (lease.revoked) continue
      if (repoKey && lease.repoKey !== repoKey) continue
      out.push(lease)
    }
    return Object.freeze(out)
  }

  saveTakeoverSession(session: TakeoverSessionRecord): void {
    this.takeovers.set(session.ticketId, Object.freeze(session))
  }

  getTakeoverSession(ticketId: string): TakeoverSessionRecord | undefined {
    return this.takeovers.get(ticketId)
  }

  isTicketTakenOver(ticketId: string): boolean {
    const s = this.takeovers.get(ticketId)
    return Boolean(s && (s.phase === 'taking_over' || s.phase === 'handed_over'))
  }

  enqueueDraft(draft: DraftQueueRecord): void {
    pushBounded(this.drafts, Object.freeze(draft), this.bounds.maxDrafts)
  }

  updateDraftStatus(
    draftId: string,
    status: DraftQueueRecord['status'],
    resolvedBy?: string,
    resolvedAt: string = new Date().toISOString(),
  ): DraftQueueRecord | undefined {
    const idx = this.drafts.findIndex(d => d.draftId === draftId)
    if (idx === -1) return undefined
    const updated: DraftQueueRecord = Object.freeze({
      ...this.drafts[idx]!,
      status,
      resolvedAt,
      ...(resolvedBy ? { resolvedBy } : {}),
    })
    this.drafts[idx] = updated
    return updated
  }

  listDrafts(filter?: {
    readonly repoKey?: string
    readonly status?: DraftQueueRecord['status']
    readonly limit?: number
  }): readonly DraftQueueRecord[] {
    let out = this.drafts.filter(d => {
      if (filter?.repoKey && d.repoKey !== filter.repoKey) return false
      if (filter?.status && d.status !== filter.status) return false
      return true
    })
    if (filter?.limit !== undefined && filter.limit >= 0) {
      out = out.slice(-filter.limit)
    }
    return Object.freeze(out)
  }

  appendShadow(record: ShadowLedgerRecord): void {
    pushBounded(this.shadows, Object.freeze(record), this.bounds.maxShadowRecords)
  }

  listShadows(repoKey?: string, limit?: number): readonly ShadowLedgerRecord[] {
    let out = repoKey ? this.shadows.filter(r => r.repoKey === repoKey) : [...this.shadows]
    if (limit !== undefined && limit >= 0) out = out.slice(-limit)
    return Object.freeze(out)
  }

  appendIntercept(record: InterceptLedgerRecord): void {
    pushBounded(this.intercepts, Object.freeze(record), this.bounds.maxInterceptRecords)
  }

  listIntercepts(repoKey?: string, limit?: number): readonly InterceptLedgerRecord[] {
    let out = repoKey ? this.intercepts.filter(r => r.repoKey === repoKey) : [...this.intercepts]
    if (limit !== undefined && limit >= 0) out = out.slice(-limit)
    return Object.freeze(out)
  }

  appendTrace(record: CausalTraceRecord): void {
    pushBounded(this.traces, Object.freeze(record), this.bounds.maxTraces)
  }

  listTraces(repoKey?: string, limit?: number): readonly CausalTraceRecord[] {
    let out = repoKey ? this.traces.filter(r => r.repoKey === repoKey) : [...this.traces]
    if (limit !== undefined && limit >= 0) out = out.slice(-limit)
    return Object.freeze(out)
  }

  markDeliverySeen(deliveryId: string): boolean {
    if (this.seenDeliveries.has(deliveryId)) return false
    this.seenDeliveries.add(deliveryId)
    this.seenDeliveryOrder.push(deliveryId)
    while (this.seenDeliveryOrder.length > this.bounds.maxSeenDeliveries) {
      const oldest = this.seenDeliveryOrder.shift()
      if (oldest) this.seenDeliveries.delete(oldest)
    }
    return true
  }

  hasSeenDelivery(deliveryId: string): boolean {
    return this.seenDeliveries.has(deliveryId)
  }
}
