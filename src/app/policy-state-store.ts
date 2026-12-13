/**
 * SQLite-backed implementation of `@community-workflows/policy-engine`'s `PolicyStateStore` persistence port.
 * Uses dedicated `policy_*` tables inside the existing `orchestrator.sqlite` database so schema migrations remain
 * 100% backward-compatible while guaranteeing durable bounded retention across restarts.
 */
import type { DatabaseSync } from 'node:sqlite'
import type {
  CausalTraceRecord,
  CircuitRecord,
  CompiledPolicy,
  DraftQueueRecord,
  InterceptLedgerRecord,
  PersistedSnapshotRecord,
  PolicyStateStore,
  PolicyStateStoreBounds,
  ShadowLedgerRecord,
  TakeoverSessionRecord,
  WriteLeaseRecord,
} from '@community-workflows/policy-engine'

/** Compact per-gate step captured on every Policy Engine decision. */
export interface PersistedDecisionGateStep {
  readonly gate: string
  readonly passed: boolean
  readonly reasonCode: string
  readonly summary: string
}

/** Exact target identity carried by bridge callers; persisted in the existing JSON payload. */
export interface DecisionTargetBinding {
  readonly targetSource?: string
  readonly targetRepo?: string
  readonly targetKind?: 'issue' | 'pr'
  readonly targetNumber?: number
  readonly ticketId?: string
}

/** Durable Policy Engine decision record stored in SQLite for the Policy Center Decision Panel. */
export interface PersistedDecisionRecord extends DecisionTargetBinding {
  readonly scenarioId?: string
  readonly actionKind?: string
  readonly draftId?: string
  readonly plugin?: string
  readonly id: string
  readonly repoKey: string
  readonly source: 'runtime' | 'simulation' | 'tool_guard' | 'egress' | 'rbac'
  readonly trigger: string
  readonly actorLogin: string
  readonly verdict: 'allow_auto' | 'hold_draft' | 'record_shadow' | 'quarantine' | 'deny'
  readonly allowed: boolean
  readonly reasonCode: string
  readonly summary: string
  readonly effectiveRole?: string
  readonly effectiveEgressMode?: string
  readonly blockingGate?: string
  readonly gateChain: readonly PersistedDecisionGateStep[]
  readonly snapshotId: string
  readonly recordedAt: string
}

/** Aggregated live statistics for the Policy Center Decision sub-panel. */
export interface PolicyDecisionStats {
  readonly total: number
  readonly runtimeTotal: number
  readonly simulationTotal: number
  readonly byVerdict: {
    readonly allow_auto: number
    readonly hold_draft: number
    readonly record_shadow: number
    readonly quarantine: number
    readonly deny: number
  }
  readonly byBlockingGate: Readonly<Record<string, number>>
  readonly lastDecisionAt?: string
}

/** Durable maintainer-confirmed collaboration decision persisted across SA restarts. */
export interface PersistedConfirmedDecisionRecord {
  readonly decisionId: string
  readonly revision: number
  readonly kind: 'root_cause_dedup' | 'competing_pr_selection' | 'triage_assignment' | 'flood_quarantine'
  readonly summary: string
  readonly primaryNumber: number
  readonly relatedNumbers: readonly number[]
  readonly confirmedBy: string
  readonly confirmedAt: string
  readonly goalTicketId?: string
}

/** Durable SQLite-backed implementation of `PolicyStateStore` with bounded retention per table. */
export class SqlitePolicyStateStore implements PolicyStateStore {
  private readonly bounds: Required<PolicyStateStoreBounds> & { readonly maxDecisions: number }
  private readonly compiledLkg = new Map<string, CompiledPolicy>()

  constructor(private readonly db: DatabaseSync, bounds: PolicyStateStoreBounds = {}) {
    this.bounds = {
      maxSnapshotsPerRepo: Math.max(1, bounds.maxSnapshotsPerRepo ?? 20),
      maxDrafts: Math.max(1, bounds.maxDrafts ?? 500),
      maxShadowRecords: Math.max(1, bounds.maxShadowRecords ?? 1000),
      maxInterceptRecords: Math.max(1, bounds.maxInterceptRecords ?? 1000),
      maxTraces: Math.max(1, bounds.maxTraces ?? 2000),
      maxSeenDeliveries: Math.max(1, bounds.maxSeenDeliveries ?? 5000),
      maxDecisions: 1000,
    }
    this.ensureTables()
  }

  private ensureTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS policy_snapshots (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        repo_key TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        saved_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_policy_snapshots_repo ON policy_snapshots(repo_key, seq DESC);

      CREATE TABLE IF NOT EXISTS policy_circuits (
        target_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS policy_write_leases (
        lease_id TEXT PRIMARY KEY,
        repo_key TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_policy_leases_repo ON policy_write_leases(repo_key, revoked);

      CREATE TABLE IF NOT EXISTS policy_takeovers (
        ticket_id TEXT PRIMARY KEY,
        phase TEXT NOT NULL,
        payload TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS policy_drafts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        draft_id TEXT UNIQUE NOT NULL,
        repo_key TEXT NOT NULL,
        status TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_policy_drafts_repo_status ON policy_drafts(repo_key, status, seq DESC);

      CREATE TABLE IF NOT EXISTS policy_shadows (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        repo_key TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_policy_shadows_repo ON policy_shadows(repo_key, seq DESC);

      CREATE TABLE IF NOT EXISTS policy_intercepts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        repo_key TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_policy_intercepts_repo ON policy_intercepts(repo_key, seq DESC);

      CREATE TABLE IF NOT EXISTS policy_traces (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        repo_key TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_policy_traces_repo ON policy_traces(repo_key, seq DESC);

      CREATE TABLE IF NOT EXISTS policy_deliveries (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        delivery_id TEXT UNIQUE NOT NULL
      );

      CREATE TABLE IF NOT EXISTS policy_decisions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        repo_key TEXT NOT NULL,
        source TEXT NOT NULL,
        verdict TEXT NOT NULL,
        blocking_gate TEXT,
        recorded_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_policy_decisions_repo ON policy_decisions(repo_key, seq DESC);

      CREATE TABLE IF NOT EXISTS policy_confirmed_decisions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        decision_id TEXT NOT NULL,
        repo_key TEXT NOT NULL,
        confirmed_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        UNIQUE (repo_key, decision_id)
      );
      CREATE INDEX IF NOT EXISTS idx_policy_confirmed_decisions_repo ON policy_confirmed_decisions(repo_key, seq DESC);

      CREATE TABLE IF NOT EXISTS policy_card_states (
        repo_key TEXT NOT NULL,
        card_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (repo_key, card_id)
      );
      CREATE INDEX IF NOT EXISTS idx_policy_card_states_repo ON policy_card_states(repo_key, updated_at DESC);

      CREATE TABLE IF NOT EXISTS policy_audit_receipts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        receipt_id TEXT UNIQUE NOT NULL,
        repo_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_policy_audit_receipts_repo ON policy_audit_receipts(repo_key, seq DESC);

      CREATE TABLE IF NOT EXISTS policy_takeover_generations (
        repo_key TEXT NOT NULL,
        ticket_id TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (repo_key, ticket_id)
      );

      CREATE TABLE IF NOT EXISTS policy_appeals (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        appeal_id TEXT UNIQUE NOT NULL,
        repo_key TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_policy_appeals_repo_status ON policy_appeals(repo_key, status, seq DESC);

      CREATE TABLE IF NOT EXISTS policy_notification_acks (
        repo_key TEXT NOT NULL,
        actor_login TEXT NOT NULL,
        notification_id TEXT NOT NULL,
        acked_at TEXT NOT NULL,
        PRIMARY KEY (repo_key, actor_login, notification_id)
      );
      CREATE INDEX IF NOT EXISTS idx_policy_notification_acks_lookup ON policy_notification_acks(repo_key, actor_login, acked_at DESC);
    `)
    this.migrateCompositeRepoKeys()
  }

  /**
   * Losslessly upgrades legacy single-column primary/unique keys on dual-host shared tables
   * (`policy_card_states`, `policy_confirmed_decisions`, `policy_takeover_generations`)
   * to composite `(repo_key, ...)` keys so concurrent dual-repo items with the same number
   * never overwrite each other.
   */
  private migrateCompositeRepoKeys(): void {
    // 1. policy_card_states: legacy `card_id TEXT PRIMARY KEY` -> `PRIMARY KEY (repo_key, card_id)`
    const cardCols = this.db.prepare('PRAGMA table_info(policy_card_states)').all() as Array<{ name: string; pk: number }>
    if (cardCols.filter(c => c.pk > 0).length < 2) {
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE policy_card_states_v2 (
          repo_key TEXT NOT NULL,
          card_id TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (repo_key, card_id)
        );
        INSERT OR REPLACE INTO policy_card_states_v2 (repo_key, card_id, status, updated_at)
        SELECT LOWER(TRIM(COALESCE(NULLIF(repo_key, ''), 'default/repo'))), card_id, status, updated_at
        FROM policy_card_states
        ORDER BY updated_at ASC;
        DROP TABLE policy_card_states;
        ALTER TABLE policy_card_states_v2 RENAME TO policy_card_states;
        CREATE INDEX IF NOT EXISTS idx_policy_card_states_repo ON policy_card_states(repo_key, updated_at DESC);
        COMMIT;
      `)
    }

    // 2. policy_confirmed_decisions: legacy `decision_id TEXT UNIQUE` -> `UNIQUE (repo_key, decision_id)`
    const decSchema = this.db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'policy_confirmed_decisions'",
    ).get() as { sql?: string } | undefined
    if (decSchema?.sql && /decision_id\s+TEXT\s+UNIQUE/i.test(decSchema.sql)) {
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE policy_confirmed_decisions_v2 (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          decision_id TEXT NOT NULL,
          repo_key TEXT NOT NULL,
          confirmed_at TEXT NOT NULL,
          payload TEXT NOT NULL,
          UNIQUE (repo_key, decision_id)
        );
        INSERT OR REPLACE INTO policy_confirmed_decisions_v2 (seq, decision_id, repo_key, confirmed_at, payload)
        SELECT seq, decision_id, LOWER(TRIM(COALESCE(NULLIF(repo_key, ''), 'default/repo'))), confirmed_at, payload
        FROM policy_confirmed_decisions
        ORDER BY seq ASC;
        DROP TABLE policy_confirmed_decisions;
        ALTER TABLE policy_confirmed_decisions_v2 RENAME TO policy_confirmed_decisions;
        CREATE INDEX IF NOT EXISTS idx_policy_confirmed_decisions_repo ON policy_confirmed_decisions(repo_key, seq DESC);
        COMMIT;
      `)
    }

    // 3. policy_takeover_generations: legacy `ticket_id TEXT PRIMARY KEY` -> `PRIMARY KEY (repo_key, ticket_id)`
    const genCols = this.db.prepare('PRAGMA table_info(policy_takeover_generations)').all() as Array<{ name: string; pk: number }>
    if (!genCols.some(c => c.name === 'repo_key')) {
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE policy_takeover_generations_v2 (
          repo_key TEXT NOT NULL,
          ticket_id TEXT NOT NULL,
          generation INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (repo_key, ticket_id)
        );
        INSERT OR REPLACE INTO policy_takeover_generations_v2 (repo_key, ticket_id, generation, updated_at)
        SELECT 'default/repo', ticket_id, generation, updated_at
        FROM policy_takeover_generations;
        DROP TABLE policy_takeover_generations;
        ALTER TABLE policy_takeover_generations_v2 RENAME TO policy_takeover_generations;
        COMMIT;
      `)
    }
  }

  private normalizeRepoKey(repoKey?: string): string {
    const trimmed = repoKey?.trim().toLowerCase()
    return trimmed || 'default/repo'
  }

  private trimTable(table: string, maxRows: number): void {
    this.db.prepare(
      `DELETE FROM ${table} WHERE seq NOT IN (SELECT seq FROM ${table} ORDER BY seq DESC LIMIT ?)`,
    ).run(maxRows)
  }

  private repoWhere(repoKey?: string | readonly string[]): { clause: string; params: string[] } {
    if (!repoKey) return { clause: '', params: [] }
    if (typeof repoKey === 'string') {
      const norm = repoKey.trim().toLowerCase()
      return norm ? { clause: 'LOWER(repo_key) = ?', params: [norm] } : { clause: '', params: [] }
    }
    const keys = [...new Set(repoKey.map(k => k.trim().toLowerCase()).filter(Boolean))]
    if (keys.length === 0) return { clause: '', params: [] }
    if (keys.length === 1) return { clause: 'LOWER(repo_key) = ?', params: [keys[0]!] }
    return { clause: `LOWER(repo_key) IN (${keys.map(() => '?').join(', ')})`, params: keys }
  }

  // ==========================================================================
  // LKG Snapshots
  // ==========================================================================

  saveSnapshot(record: PersistedSnapshotRecord): void {
    this.db.prepare(
      'INSERT INTO policy_snapshots (repo_key, snapshot_id, saved_at, payload) VALUES (?, ?, ?, ?)',
    ).run(record.repoKey, record.snapshot.snapshotId, record.savedAt, JSON.stringify(record))
    this.db.prepare(
      'DELETE FROM policy_snapshots WHERE repo_key = ? AND seq NOT IN (SELECT seq FROM policy_snapshots WHERE repo_key = ? ORDER BY seq DESC LIMIT ?)',
    ).run(record.repoKey, record.repoKey, this.bounds.maxSnapshotsPerRepo)
  }

  getLatestSnapshot(repoKey: string): PersistedSnapshotRecord | undefined {
    const row = this.db.prepare(
      'SELECT payload FROM policy_snapshots WHERE repo_key = ? ORDER BY seq DESC LIMIT 1',
    ).get(repoKey)
    return row ? JSON.parse(String(row.payload)) as PersistedSnapshotRecord : undefined
  }

  listSnapshots(repoKey: string, limit?: number): readonly PersistedSnapshotRecord[] {
    const rows = limit !== undefined && limit >= 0
      ? this.db.prepare(
          'SELECT payload FROM (SELECT seq, payload FROM policy_snapshots WHERE repo_key = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC',
        ).all(repoKey, limit)
      : this.db.prepare(
          'SELECT payload FROM policy_snapshots WHERE repo_key = ? ORDER BY seq ASC',
        ).all(repoKey)
    return Object.freeze(rows.map(r => JSON.parse(String(r.payload)) as PersistedSnapshotRecord))
  }

  saveCompiledLkg(repoKey: string, compiled: CompiledPolicy): void {
    this.compiledLkg.set(repoKey, compiled)
  }

  getCompiledLkg(repoKey: string): CompiledPolicy | undefined {
    return this.compiledLkg.get(repoKey)
  }

  // ==========================================================================
  // Runtime Circuits
  // ==========================================================================

  saveCircuit(record: CircuitRecord): void {
    this.db.prepare(
      'INSERT INTO policy_circuits (target_key, payload) VALUES (?, ?) ON CONFLICT(target_key) DO UPDATE SET payload = excluded.payload',
    ).run(record.targetKey, JSON.stringify(record))
  }

  deleteCircuit(targetKey: string): void {
    this.db.prepare('DELETE FROM policy_circuits WHERE target_key = ?').run(targetKey)
  }

  listCircuits(): readonly CircuitRecord[] {
    const rows = this.db.prepare('SELECT payload FROM policy_circuits ORDER BY target_key ASC').all()
    return Object.freeze(rows.map(r => JSON.parse(String(r.payload)) as CircuitRecord))
  }

  // ==========================================================================
  // Write Leases
  // ==========================================================================

  saveWriteLease(lease: WriteLeaseRecord): void {
    this.db.prepare(
      'INSERT INTO policy_write_leases (lease_id, repo_key, revoked, payload) VALUES (?, ?, ?, ?) ON CONFLICT(lease_id) DO UPDATE SET revoked = excluded.revoked, payload = excluded.payload',
    ).run(lease.leaseId, lease.repoKey, lease.revoked ? 1 : 0, JSON.stringify(lease))
  }

  getWriteLease(leaseId: string): WriteLeaseRecord | undefined {
    const row = this.db.prepare('SELECT payload FROM policy_write_leases WHERE lease_id = ?').get(leaseId)
    return row ? JSON.parse(String(row.payload)) as WriteLeaseRecord : undefined
  }

  revokeWriteLease(leaseId: string): void {
    const existing = this.getWriteLease(leaseId)
    if (!existing) return
    const updated: WriteLeaseRecord = Object.freeze({ ...existing, revoked: true })
    this.saveWriteLease(updated)
  }

  listActiveWriteLeases(repoKey?: string | readonly string[]): readonly WriteLeaseRecord[] {
    const filter = this.repoWhere(repoKey)
    const where = filter.clause ? `WHERE ${filter.clause} AND revoked = 0` : 'WHERE revoked = 0'
    const rows = this.db.prepare(`SELECT payload FROM policy_write_leases ${where}`).all(...filter.params)
    return Object.freeze(rows.map(r => JSON.parse(String(r.payload)) as WriteLeaseRecord))
  }

  // ==========================================================================
  // Human Takeover Sessions
  // ==========================================================================

  saveTakeoverSession(session: TakeoverSessionRecord): void {
    this.db.prepare(
      'INSERT INTO policy_takeovers (ticket_id, phase, payload) VALUES (?, ?, ?) ON CONFLICT(ticket_id) DO UPDATE SET phase = excluded.phase, payload = excluded.payload',
    ).run(session.ticketId, session.phase, JSON.stringify(session))
  }

  getTakeoverSession(ticketId: string): TakeoverSessionRecord | undefined {
    const row = this.db.prepare('SELECT payload FROM policy_takeovers WHERE ticket_id = ?').get(ticketId)
    return row ? JSON.parse(String(row.payload)) as TakeoverSessionRecord : undefined
  }

  isTicketTakenOver(ticketId: string): boolean {
    const row = this.db.prepare('SELECT phase FROM policy_takeovers WHERE ticket_id = ?').get(ticketId)
    const phase = row ? String(row.phase) : ''
    return phase === 'taking_over' || phase === 'handed_over'
  }

  listActiveTakeoverTicketIds(): readonly string[] {
    const rows = this.db.prepare(
      "SELECT ticket_id FROM policy_takeovers WHERE phase IN ('taking_over', 'handed_over')",
    ).all()
    return Object.freeze(rows.map(r => String(r.ticket_id)))
  }

  // ==========================================================================
  // Bounded Draft Queue
  // ==========================================================================

  enqueueDraft(draft: DraftQueueRecord): void {
    this.db.prepare(
      'INSERT INTO policy_drafts (draft_id, repo_key, status, payload) VALUES (?, ?, ?, ?) ON CONFLICT(draft_id) DO UPDATE SET status = excluded.status, payload = excluded.payload',
    ).run(draft.draftId, draft.repoKey, draft.status, JSON.stringify(draft))
    this.trimTable('policy_drafts', this.bounds.maxDrafts)
  }

  updateDraftStatus(
    draftId: string,
    status: DraftQueueRecord['status'],
    resolvedBy?: string,
    resolvedAt: string = new Date().toISOString(),
  ): DraftQueueRecord | undefined {
    const row = this.db.prepare('SELECT payload FROM policy_drafts WHERE draft_id = ?').get(draftId)
    if (!row) return undefined
    const existing = JSON.parse(String(row.payload)) as DraftQueueRecord
    const updated: DraftQueueRecord = Object.freeze({
      ...existing,
      status,
      resolvedAt,
      ...(resolvedBy ? { resolvedBy } : {}),
    })
    this.db.prepare('UPDATE policy_drafts SET status = ?, payload = ? WHERE draft_id = ?')
      .run(status, JSON.stringify(updated), draftId)
    return updated
  }

  listDrafts(filter?: {
    readonly repoKey?: string | readonly string[]
    readonly status?: DraftQueueRecord['status']
    readonly limit?: number
  }): readonly DraftQueueRecord[] {
    const clauses: string[] = []
    const params: (string | number)[] = []
    const repoFilter = this.repoWhere(filter?.repoKey)
    if (repoFilter.clause) { clauses.push(repoFilter.clause); params.push(...repoFilter.params) }
    if (filter?.status) { clauses.push('status = ?'); params.push(filter.status) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const sql = filter?.limit !== undefined && filter.limit >= 0
      ? `SELECT payload FROM (SELECT seq, payload FROM policy_drafts ${where} ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC`
      : `SELECT payload FROM policy_drafts ${where} ORDER BY seq ASC`
    if (filter?.limit !== undefined && filter.limit >= 0) params.push(filter.limit)
    const rows = this.db.prepare(sql).all(...params)
    return Object.freeze(rows.map(r => JSON.parse(String(r.payload)) as DraftQueueRecord))
  }

  // ==========================================================================
  // Bounded Shadow / Intercept / Causal Traces
  // ==========================================================================

  appendShadow(record: ShadowLedgerRecord): void {
    this.db.prepare('INSERT INTO policy_shadows (id, repo_key, payload) VALUES (?, ?, ?)')
      .run(record.id, record.repoKey, JSON.stringify(record))
    this.trimTable('policy_shadows', this.bounds.maxShadowRecords)
  }

  listShadows(repoKey?: string | readonly string[], limit?: number): readonly ShadowLedgerRecord[] {
    const filter = this.repoWhere(repoKey)
    const params: (string | number)[] = [...filter.params]
    const where = filter.clause ? `WHERE ${filter.clause}` : ''
    const sql = limit !== undefined && limit >= 0
      ? `SELECT payload FROM (SELECT seq, payload FROM policy_shadows ${where} ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC`
      : `SELECT payload FROM policy_shadows ${where} ORDER BY seq ASC`
    if (limit !== undefined && limit >= 0) params.push(limit)
    return Object.freeze(this.db.prepare(sql).all(...params).map(r => JSON.parse(String(r.payload)) as ShadowLedgerRecord))
  }

  appendIntercept(record: InterceptLedgerRecord): void {
    this.db.prepare('INSERT INTO policy_intercepts (id, repo_key, payload) VALUES (?, ?, ?)')
      .run(record.id, record.repoKey, JSON.stringify(record))
    this.trimTable('policy_intercepts', this.bounds.maxInterceptRecords)
  }

  listIntercepts(repoKey?: string | readonly string[], limit?: number): readonly InterceptLedgerRecord[] {
    const filter = this.repoWhere(repoKey)
    const params: (string | number)[] = [...filter.params]
    const where = filter.clause ? `WHERE ${filter.clause}` : ''
    const sql = limit !== undefined && limit >= 0
      ? `SELECT payload FROM (SELECT seq, payload FROM policy_intercepts ${where} ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC`
      : `SELECT payload FROM policy_intercepts ${where} ORDER BY seq ASC`
    if (limit !== undefined && limit >= 0) params.push(limit)
    return Object.freeze(this.db.prepare(sql).all(...params).map(r => JSON.parse(String(r.payload)) as InterceptLedgerRecord))
  }

  appendTrace(record: CausalTraceRecord): void {
    this.db.prepare('INSERT INTO policy_traces (id, repo_key, payload) VALUES (?, ?, ?)')
      .run(record.id, record.repoKey, JSON.stringify(record))
    this.trimTable('policy_traces', this.bounds.maxTraces)
  }

  listTraces(repoKey?: string | readonly string[], limit?: number): readonly CausalTraceRecord[] {
    const filter = this.repoWhere(repoKey)
    const params: (string | number)[] = [...filter.params]
    const where = filter.clause ? `WHERE ${filter.clause}` : ''
    const sql = limit !== undefined && limit >= 0
      ? `SELECT payload FROM (SELECT seq, payload FROM policy_traces ${where} ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC`
      : `SELECT payload FROM policy_traces ${where} ORDER BY seq ASC`
    if (limit !== undefined && limit >= 0) params.push(limit)
    return Object.freeze(this.db.prepare(sql).all(...params).map(r => JSON.parse(String(r.payload)) as CausalTraceRecord))
  }

  // ==========================================================================
  // Bounded Delivery Deduplication
  // ==========================================================================

  markDeliverySeen(deliveryId: string): boolean {
    const res = this.db.prepare('INSERT OR IGNORE INTO policy_deliveries (delivery_id) VALUES (?)').run(deliveryId)
    if (res.changes === 0) return false
    this.trimTable('policy_deliveries', this.bounds.maxSeenDeliveries)
    return true
  }

  hasSeenDelivery(deliveryId: string): boolean {
    const row = this.db.prepare('SELECT 1 FROM policy_deliveries WHERE delivery_id = ?').get(deliveryId)
    return row !== undefined
  }

  // ==========================================================================
  // Bounded Policy Decisions Ledger & Telemetry
  // ==========================================================================

  appendDecision(record: PersistedDecisionRecord): void {
    this.db.prepare(
      'INSERT INTO policy_decisions (id, repo_key, source, verdict, blocking_gate, recorded_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      record.id,
      record.repoKey,
      record.source,
      record.verdict,
      record.blockingGate ?? null,
      record.recordedAt,
      JSON.stringify(record),
    )
    this.trimTable('policy_decisions', this.bounds.maxDecisions)
  }

  listDecisions(repoKey?: string | readonly string[], limit = 50): readonly PersistedDecisionRecord[] {
    const filter = this.repoWhere(repoKey)
    const params: (string | number)[] = [...filter.params]
    const where = filter.clause ? `WHERE ${filter.clause}` : ''
    const sql = limit >= 0
      ? `SELECT payload FROM policy_decisions ${where} ORDER BY seq DESC LIMIT ?`
      : `SELECT payload FROM policy_decisions ${where} ORDER BY seq DESC`
    if (limit >= 0) params.push(limit)
    return Object.freeze(this.db.prepare(sql).all(...params).map(r => JSON.parse(String(r.payload)) as PersistedDecisionRecord))
  }

  listDecisionsForTarget(source: string, repo: string, kind: 'issue' | 'pr', number: number, ticketId?: string): readonly PersistedDecisionRecord[] {
    return this.listDecisions(repo, 10000).filter(d => {
      if (d.repoKey !== repo) return false
      const hasTarget = d.targetSource !== undefined || d.targetRepo !== undefined || d.targetKind !== undefined || d.targetNumber !== undefined
      if (hasTarget) return d.targetSource === source && d.targetRepo === repo && d.targetKind === kind && d.targetNumber === number
      return Boolean(ticketId && d.ticketId === ticketId)
    })
  }

  summarizeDecisions(repoKey?: string | readonly string[]): PolicyDecisionStats {
    const filter = this.repoWhere(repoKey)
    const where = filter.clause ? `WHERE ${filter.clause}` : ''
    const rows = this.db.prepare(
      `SELECT source, verdict, blocking_gate, recorded_at FROM policy_decisions ${where} ORDER BY seq DESC`,
    ).all(...filter.params) as Array<{ source: string; verdict: string; blocking_gate: string | null; recorded_at: string }>
    const byVerdict = {
      allow_auto: 0,
      hold_draft: 0,
      record_shadow: 0,
      quarantine: 0,
      deny: 0,
    }
    const byBlockingGate: Record<string, number> = {}
    let runtimeTotal = 0
    let simulationTotal = 0
    for (const row of rows) {
      if (row.source === 'simulation') simulationTotal += 1
      else runtimeTotal += 1
      if (row.verdict in byVerdict) {
        byVerdict[row.verdict as keyof typeof byVerdict] += 1
      }
      if (row.blocking_gate) {
        byBlockingGate[row.blocking_gate] = (byBlockingGate[row.blocking_gate] ?? 0) + 1
      }
    }
    return {
      total: rows.length,
      runtimeTotal,
      simulationTotal,
      byVerdict,
      byBlockingGate,
      ...(rows[0]?.recorded_at ? { lastDecisionAt: rows[0].recorded_at } : {}),
    }
  }

  saveConfirmedDecision(repoKey: string, record: PersistedConfirmedDecisionRecord): void {
    const normRepo = this.normalizeRepoKey(repoKey)
    this.db.prepare(`
      INSERT INTO policy_confirmed_decisions (decision_id, repo_key, confirmed_at, payload)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(repo_key, decision_id) DO UPDATE SET
        confirmed_at = excluded.confirmed_at,
        payload = excluded.payload
    `).run(record.decisionId, normRepo, record.confirmedAt, JSON.stringify(record))
    this.trimTable('policy_confirmed_decisions', 500)
  }

  listConfirmedDecisions(repoKey?: string | readonly string[], limit = 200): readonly PersistedConfirmedDecisionRecord[] {
    const filter = this.repoWhere(repoKey)
    const params: (string | number)[] = [...filter.params]
    const where = filter.clause ? `WHERE ${filter.clause}` : ''
    const sql = limit >= 0
      ? `SELECT payload FROM policy_confirmed_decisions ${where} ORDER BY seq DESC LIMIT ?`
      : `SELECT payload FROM policy_confirmed_decisions ${where} ORDER BY seq DESC`
    if (limit >= 0) params.push(limit)
    return Object.freeze(this.db.prepare(sql).all(...params).map(r => JSON.parse(String(r.payload)) as PersistedConfirmedDecisionRecord))
  }

  saveCardState(cardId: string, repoKey: string, status: 'Confirmed_Decision' | 'Taken_Over_By_Human', updatedAt: string = new Date().toISOString()): void {
    const normRepo = this.normalizeRepoKey(repoKey)
    this.db.prepare(`
      INSERT INTO policy_card_states (repo_key, card_id, status, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(repo_key, card_id) DO UPDATE SET
        status = excluded.status,
        updated_at = excluded.updated_at
    `).run(normRepo, cardId, status, updatedAt)
    this.db.prepare(
      'DELETE FROM policy_card_states WHERE rowid NOT IN (SELECT rowid FROM policy_card_states ORDER BY updated_at DESC LIMIT 1000)',
    ).run()
  }

  listCardStates(repoKey?: string | readonly string[]): Readonly<Record<string, 'Confirmed_Decision' | 'Taken_Over_By_Human'>> {
    const filter = this.repoWhere(repoKey)
    const where = filter.clause ? `WHERE ${filter.clause}` : ''
    const rows = this.db.prepare(`SELECT card_id, status FROM policy_card_states ${where}`).all(...filter.params) as Array<{ card_id: string; status: string }>
    const out: Record<string, 'Confirmed_Decision' | 'Taken_Over_By_Human'> = {}
    for (const row of rows) {
      if (row.status === 'Confirmed_Decision' || row.status === 'Taken_Over_By_Human') {
        out[row.card_id] = row.status
      }
    }
    return out
  }

  saveAuditReceipt(repoKey: string, receipt: Readonly<Record<string, unknown>>): void {
    const receiptId = typeof receipt.receiptId === 'string' && receipt.receiptId.trim()
      ? receipt.receiptId.trim()
      : `rcpt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const createdAt = typeof receipt.createdAt === 'string' ? receipt.createdAt : new Date().toISOString()
    this.db.prepare(`
      INSERT INTO policy_audit_receipts (receipt_id, repo_key, created_at, payload)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(receipt_id) DO UPDATE SET
        repo_key = excluded.repo_key,
        created_at = excluded.created_at,
        payload = excluded.payload
    `).run(receiptId, repoKey, createdAt, JSON.stringify(receipt))
    this.trimTable('policy_audit_receipts', 500)
  }

  listAuditReceipts<T = Record<string, unknown>>(repoKey?: string | readonly string[], limit = 200): readonly T[] {
    const filter = this.repoWhere(repoKey)
    const params: (string | number)[] = [...filter.params]
    const where = filter.clause ? `WHERE ${filter.clause}` : ''
    const sql = limit >= 0
      ? `SELECT payload FROM policy_audit_receipts ${where} ORDER BY seq DESC LIMIT ?`
      : `SELECT payload FROM policy_audit_receipts ${where} ORDER BY seq DESC`
    if (limit >= 0) params.push(limit)
    return Object.freeze(this.db.prepare(sql).all(...params).map(r => JSON.parse(String(r.payload)) as T))
  }

  getTakeoverGeneration(ticketId: string, repoKey?: string): number {
    const normRepo = this.normalizeRepoKey(repoKey)
    const row = this.db.prepare(
      'SELECT generation FROM policy_takeover_generations WHERE LOWER(repo_key) = ? AND ticket_id = ?',
    ).get(normRepo, ticketId) as { generation?: number } | undefined
    if (typeof row?.generation === 'number' && row.generation >= 1) return row.generation
    if (normRepo !== 'default/repo') {
      const legacy = this.db.prepare(
        "SELECT generation FROM policy_takeover_generations WHERE repo_key = 'default/repo' AND ticket_id = ?",
      ).get(ticketId) as { generation?: number } | undefined
      if (typeof legacy?.generation === 'number' && legacy.generation >= 1) return legacy.generation
    }
    return 1
  }

  incrementTakeoverGeneration(ticketId: string, repoKey?: string): number {
    const normRepo = this.normalizeRepoKey(repoKey)
    const next = this.getTakeoverGeneration(ticketId, normRepo) + 1
    this.db.prepare(`
      INSERT INTO policy_takeover_generations (repo_key, ticket_id, generation, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(repo_key, ticket_id) DO UPDATE SET
        generation = excluded.generation,
        updated_at = excluded.updated_at
    `).run(normRepo, ticketId, next, new Date().toISOString())
    return next
  }

  saveAppeal(repoKey: string, appeal: Readonly<Record<string, unknown>>): void {
    const appealId = typeof appeal.appealId === 'string' && appeal.appealId.trim()
      ? appeal.appealId.trim()
      : `appeal_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const status = typeof appeal.status === 'string' ? appeal.status : 'pending'
    const createdAt = typeof appeal.createdAt === 'string' ? appeal.createdAt : new Date().toISOString()
    this.db.prepare(`
      INSERT INTO policy_appeals (appeal_id, repo_key, status, created_at, payload)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(appeal_id) DO UPDATE SET
        repo_key = excluded.repo_key,
        status = excluded.status,
        payload = excluded.payload
    `).run(appealId, repoKey, status, createdAt, JSON.stringify(appeal))
    this.trimTable('policy_appeals', 300)
  }

  listAppeals<T = Record<string, unknown>>(repoKey?: string | readonly string[], status?: string, limit = 100): readonly T[] {
    const filter = this.repoWhere(repoKey)
    const clauses: string[] = []
    const params: (string | number)[] = [...filter.params]
    if (filter.clause) clauses.push(filter.clause)
    if (status) {
      clauses.push('status = ?')
      params.push(status)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const sql = limit >= 0
      ? `SELECT payload FROM policy_appeals ${where} ORDER BY seq DESC LIMIT ?`
      : `SELECT payload FROM policy_appeals ${where} ORDER BY seq DESC`
    if (limit >= 0) params.push(limit)
    return Object.freeze(this.db.prepare(sql).all(...params).map(r => JSON.parse(String(r.payload)) as T))
  }

  ackNotifications(repoKey: string, actorLogin: string, notificationIds: readonly string[], ackedAt: string = new Date().toISOString()): void {
    const normRepo = this.normalizeRepoKey(repoKey)
    const normActor = actorLogin.trim().toLowerCase()
    if (!normActor || notificationIds.length === 0) return
    const stmt = this.db.prepare(`
      INSERT INTO policy_notification_acks (repo_key, actor_login, notification_id, acked_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(repo_key, actor_login, notification_id) DO UPDATE SET acked_at = excluded.acked_at
    `)
    for (const rawId of notificationIds) {
      const id = rawId.trim()
      if (id) stmt.run(normRepo, normActor, id, ackedAt)
    }
    this.db.prepare(`
      DELETE FROM policy_notification_acks
      WHERE LOWER(repo_key) = ? AND actor_login = ? AND notification_id NOT IN (
        SELECT notification_id FROM policy_notification_acks
        WHERE LOWER(repo_key) = ? AND actor_login = ?
        ORDER BY acked_at DESC LIMIT 400
      )
    `).run(normRepo, normActor, normRepo, normActor)
  }

  listAckedNotificationIds(repoKey: string | readonly string[], actorLogin: string): readonly string[] {
    const normActor = actorLogin.trim().toLowerCase()
    if (!normActor) return []
    const filter = this.repoWhere(repoKey)
    const clauses = ['actor_login = ?']
    const params: (string | number)[] = [normActor]
    if (filter.clause) {
      clauses.push(filter.clause)
      params.push(...filter.params)
    }
    const rows = this.db.prepare(
      `SELECT DISTINCT notification_id FROM policy_notification_acks WHERE ${clauses.join(' AND ')} ORDER BY acked_at DESC LIMIT 400`,
    ).all(...params) as Array<{ notification_id: string }>
    return Object.freeze(rows.map(r => r.notification_id))
  }
}
