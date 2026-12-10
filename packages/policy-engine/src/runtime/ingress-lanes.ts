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
}

export class PriorityIngressDispatcher {
  private readonly committedMax: number
  private readonly publicEvalMax: number
  private readonly maxLogHistory: number
  private readonly nowFn: () => string

  private readonly seenDeliveryIds = new Set<string>()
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
    if (this.seenDeliveryIds.has(rawInput.deliveryId)) {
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

    if (decision.verdict !== 'allow') {
      if (decision.verdict === 'log_only') {
        this.recordLogOnly({
          deliveryId: rawInput.deliveryId,
          object: rawInput.object,
          actorLogin: rawInput.actor.login,
          reasonCode: decision.reasonCode,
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

  logOnlyRecords(): readonly LogOnlyRecord[] {
    return [...this.logOnlyRing]
  }

  private recordLogOnly(record: LogOnlyRecord): void {
    if (this.logOnlyRing.length >= this.maxLogHistory) {
      this.logOnlyRing.shift()
    }
    this.logOnlyRing.push(Object.freeze(record))
  }
}
