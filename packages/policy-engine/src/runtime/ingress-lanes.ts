/**
 * L2 3-Lane Priority Isolation & Fairness Dispatcher (`PriorityIngressDispatcher`).
 * Enforces:
 * 1. `preempt` lane (pause / revoke / takeover): isolated capacity, always drained first;
 * 2. `committed` lane (explicit delegations & active GoalTicket follow-ups): bounded queue with deliveryId deduplication;
 * 3. `public_eval` lane (unaddressed public submissions): per-actor round-robin fairness + silent `Log-Only` degradation on overload.
 */
import { evaluateIngress } from '../gates/gate1-ingress.ts'
import type {
  CompiledPolicy,
  GoalMandateDraft,
  IngressDecision,
  IngressEventInput,
  IngressLane,
  PlatformObjectRef,
  PolicyTraceMeta,
} from '../types/index.ts'

export interface QueuedIngressItem {
  readonly event: IngressEventInput
  readonly lane: IngressLane
  readonly mandate?: GoalMandateDraft
  readonly persistFactOnly: boolean
  readonly trace: PolicyTraceMeta
  readonly enqueuedAt: string
}

export interface LogOnlyRecord {
  readonly deliveryId: string
  readonly object: PlatformObjectRef
  readonly actorLogin: string
  readonly reasonCode: string
  readonly recordedAt: string
  readonly trace: PolicyTraceMeta
}

export interface PriorityIngressOptions {
  readonly committedMaxQueueSize?: number
  readonly publicEvalMaxQueueSize?: number
  readonly maxLogOnlyHistory?: number
  readonly now?: () => string
  readonly onRecordOnly?: (record: LogOnlyRecord) => void
}

export class PriorityIngressDispatcher {
  private readonly committedMax: number
  private readonly publicEvalMax: number
  private readonly maxLogHistory: number
  private readonly nowFn: () => string
  private readonly onRecordOnly?: PriorityIngressOptions['onRecordOnly']

  private readonly seenDeliveryIds = new Set<string>()
  private readonly waiting = new Map<string, () => void>()
  private running = 0
  private readonly activeIds = new Set<string>()
  private mode?: 'manual' | 'automatic'
  private readonly preemptQueue: QueuedIngressItem[] = []
  private readonly committedQueue: QueuedIngressItem[] = []
  /** Per-actor FIFO buckets + actor round-robin ring so one bulk bot/account cannot starve other contributors. */
  private readonly publicBuckets = new Map<string, QueuedIngressItem[]>()
  private readonly publicActorRing: string[] = []
  private publicTotalCount = 0

  private readonly logOnlyRing: LogOnlyRecord[] = []

  constructor(options: PriorityIngressOptions = {}) {
    this.committedMax = options.committedMaxQueueSize ?? 128
    this.publicEvalMax = options.publicEvalMaxQueueSize ?? 64
    this.maxLogHistory = options.maxLogOnlyHistory ?? 500
    this.onRecordOnly = options.onRecordOnly
    this.nowFn = options.now ?? (() => new Date().toISOString())
  }

  /** Current live queue occupancy metrics. */
  stats(): {
    readonly preemptQueued: number
    readonly committedQueued: number
    readonly publicEvalQueued: number
    readonly committedFull: boolean
    readonly publicEvalQuotaExhausted: boolean
    readonly logOnlyCount: number
  } {
    return {
      preemptQueued: this.preemptQueue.length,
      committedQueued: this.committedQueue.length,
      publicEvalQueued: this.publicTotalCount,
      committedFull: this.committedQueue.length >= this.committedMax,
      publicEvalQuotaExhausted: this.publicTotalCount >= this.publicEvalMax,
      logOnlyCount: this.logOnlyRing.length,
    }
  }

  /** Evaluates an incoming event at Gate ① with real-time queue watermarks and enqueues admissible items into their isolated lane. */
  submit(
    compiled: CompiledPolicy,
    rawInput: IngressEventInput,
  ): { readonly duplicate: boolean; readonly decision: IngressDecision } {
    if (this.mode === 'automatic') throw new Error('Cannot mix manual and automatic ingress dispatch')
    this.mode = 'manual'
    return this.enqueue(compiled, rawInput)
  }

  private enqueue(compiled: CompiledPolicy, rawInput: IngressEventInput): { duplicate: boolean; decision: IngressDecision } {
    if (this.seenDeliveryIds.has(rawInput.deliveryId) || this.activeIds.has(rawInput.deliveryId)) {
      return {
        duplicate: true,
        decision: {
          verdict: 'deny',
          reasonCode: 'DUPLICATE_DELIVERY_ID',
          trace: {
            snapshotId: compiled.snapshot.snapshotId,
            evaluatedDomainHash: compiled.snapshot.domains.admission,
            baselineCommitSha: compiled.snapshot.baselineCommitSha,
            gate: 'G1_INGRESS',
            circuitTripped: false,
            reasonCode: 'DUPLICATE_DELIVERY_ID',
          },
        },
      }
    }

    const currentStats = this.stats()
    const inputWithLoad: IngressEventInput = {
      ...rawInput,
      queueLoad: {
        committedFull: rawInput.queueLoad?.committedFull || currentStats.committedFull,
        publicEvalQuotaExhausted: rawInput.queueLoad?.publicEvalQuotaExhausted || currentStats.publicEvalQuotaExhausted,
      },
    }

    const decision = evaluateIngress(compiled, inputWithLoad)

    // `require_recheck` (e.g. committed queue temporarily full) is NOT marked seen so caller/cursor can retry cleanly
    if (decision.verdict === 'require_recheck') {
      return { duplicate: false, decision }
    }

    this.seenDeliveryIds.add(rawInput.deliveryId)
    // Keep a bounded recent delivery window, without evicting queued work.
    if (this.seenDeliveryIds.size > 8192) {
      for (const key of this.seenDeliveryIds) {
        if (!this.waiting.has(key)) { this.seenDeliveryIds.delete(key); break }
      }
    }

    const factOnly = decision.verdict === 'allow' && decision.persistFactOnly && this.mode === 'automatic'
    if (decision.verdict !== 'allow' || factOnly) {
      if (decision.verdict === 'log_only' || factOnly) {
        this.recordLogOnly({
          deliveryId: rawInput.deliveryId,
          object: rawInput.object,
          actorLogin: rawInput.actor.login,
          reasonCode: decision.trace.reasonCode,
          recordedAt: this.nowFn(),
          trace: decision.trace,
        })
      }
      return { duplicate: false, decision }
    }

    const item: QueuedIngressItem = Object.freeze({
      event: inputWithLoad,
      lane: decision.lane,
      ...(decision.mandate ? { mandate: decision.mandate } : {}),
      persistFactOnly: decision.persistFactOnly,
      trace: decision.trace,
      enqueuedAt: this.nowFn(),
    })

    this.activeIds.add(rawInput.deliveryId)
    if (decision.lane === 'preempt') {
      this.preemptQueue.push(item)
    } else if (decision.lane === 'committed') {
      this.committedQueue.push(item)
    } else {
      const actorKey = (rawInput.actor.login || '__anonymous__').toLowerCase()
      let bucket = this.publicBuckets.get(actorKey)
      if (!bucket) {
        bucket = []
        this.publicBuckets.set(actorKey, bucket)
        this.publicActorRing.push(actorKey)
      }
      bucket.push(item)
      this.publicTotalCount += 1
    }

    return { duplicate: false, decision }
  }

  /**
   * Dequeues the next highest-priority item strictly following `preempt > committed > public_eval (fair round-robin)`.
   */
  dequeueNext(): QueuedIngressItem | undefined {
    if (this.mode === 'automatic') throw new Error('Cannot mix manual and automatic ingress dispatch')
    const item = this.takeNext()
    if (item) this.activeIds.delete(item.event.deliveryId)
    return item
  }

  private takeNext(): QueuedIngressItem | undefined {
    if (this.preemptQueue.length > 0) {
      return this.preemptQueue.shift()
    }
    if (this.committedQueue.length > 0) {
      return this.committedQueue.shift()
    }
    while (this.publicActorRing.length > 0) {
      const actorKey = this.publicActorRing.shift()!
      const bucket = this.publicBuckets.get(actorKey)
      if (!bucket || bucket.length === 0) {
        this.publicBuckets.delete(actorKey)
        continue
      }
      const nextItem = bucket.shift()!
      this.publicTotalCount -= 1
      if (bucket.length > 0) {
        this.publicActorRing.push(actorKey)
      } else {
        this.publicBuckets.delete(actorKey)
      }
      return nextItem
    }
    return undefined
  }

  /**
   * Execute the work that was actually dequeued. Runtime uses this API exclusively,
   * while the submit/dequeue pair remains available to manually drained consumers.
   */
  async run(
    compiled: CompiledPolicy, event: IngressEventInput, work: () => Promise<boolean>,
  ): Promise<boolean> {
    if (this.mode === 'manual') throw new Error('Cannot mix manual and automatic ingress dispatch')
    this.mode = 'automatic'
    const { decision } = this.enqueue(compiled, event)
    if (decision.verdict === 'require_recheck') throw new Error(decision.reasonCode)
    if (decision.verdict !== 'allow' || decision.persistFactOnly) return false
    return new Promise<boolean>((resolve, reject) => {
      this.waiting.set(event.deliveryId, () => {
        this.running++
        void Promise.resolve().then(work).finally(() => {
          this.activeIds.delete(event.deliveryId)
          this.running--
          this.drainReady()
        }).then(resolve, error => {
          this.seenDeliveryIds.delete(event.deliveryId)
          reject(error)
        })
      })
      this.drainReady()
    })
  }

  private drainReady(): void {
    // Reserve capacity for explicit work even when slow public checks fill the pool.
    while (this.running < (this.preemptQueue.length ? 6 : this.committedQueue.length ? 5 : 4)) {
      const item = this.takeNext()
      if (!item) return
      const id = item.event.deliveryId
      const start = this.waiting.get(id)
      this.waiting.delete(id)
      start?.()
    }
  }

  logOnlyRecords(): readonly LogOnlyRecord[] {
    return [...this.logOnlyRing]
  }

  private recordLogOnly(record: LogOnlyRecord): void {
    if (this.logOnlyRing.length >= this.maxLogHistory) {
      this.logOnlyRing.shift()
    }
    this.logOnlyRing.push(Object.freeze(record))
    try { this.onRecordOnly?.(record) }
    catch (error) {
      this.seenDeliveryIds.delete(record.deliveryId)
      throw error
    }
  }
}
