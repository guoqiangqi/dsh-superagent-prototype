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

/** Durable SQLite-backed implementation of `PolicyStateStore` with bounded retention per table. */
export class SqlitePolicyStateStore implements PolicyStateStore {
  private readonly bounds: Required<PolicyStateStoreBounds>
  private readonly compiledLkg = new Map<string, CompiledPolicy>()

  constructor(private readonly db: DatabaseSync, bounds: PolicyStateStoreBounds = {}) {
    this.bounds = {
      maxSnapshotsPerRepo: Math.max(1, bounds.maxSnapshotsPerRepo ?? 20),
      maxDrafts: Math.max(1, bounds.maxDrafts ?? 500),
      maxShadowRecords: Math.max(1, bounds.maxShadowRecords ?? 1000),
      maxInterceptRecords: Math.max(1, bounds.maxInterceptRecords ?? 1000),
      maxTraces: Math.max(1, bounds.maxTraces ?? 2000),
      maxSeenDeliveries: Math.max(1, bounds.maxSeenDeliveries ?? 5000),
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
    `)
  }

  private trimTable(table: string, maxRows: number): void {
    this.db.prepare(
      `DELETE FROM ${table} WHERE seq NOT IN (SELECT seq FROM ${table} ORDER BY seq DESC LIMIT ?)`,
    ).run(maxRows)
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

  listActiveWriteLeases(repoKey?: string): readonly WriteLeaseRecord[] {
    const rows = repoKey
      ? this.db.prepare('SELECT payload FROM policy_write_leases WHERE repo_key = ? AND revoked = 0').all(repoKey)
      : this.db.prepare('SELECT payload FROM policy_write_leases WHERE revoked = 0').all()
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
    readonly repoKey?: string
    readonly status?: DraftQueueRecord['status']
    readonly limit?: number
  }): readonly DraftQueueRecord[] {
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (filter?.repoKey) { clauses.push('repo_key = ?'); params.push(filter.repoKey) }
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

  listShadows(repoKey?: string, limit?: number): readonly ShadowLedgerRecord[] {
    const params: (string | number)[] = []
    const where = repoKey ? 'WHERE repo_key = ?' : ''
    if (repoKey) params.push(repoKey)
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

  listIntercepts(repoKey?: string, limit?: number): readonly InterceptLedgerRecord[] {
    const params: (string | number)[] = []
    const where = repoKey ? 'WHERE repo_key = ?' : ''
    if (repoKey) params.push(repoKey)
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

  listTraces(repoKey?: string, limit?: number): readonly CausalTraceRecord[] {
    const params: (string | number)[] = []
    const where = repoKey ? 'WHERE repo_key = ?' : ''
    if (repoKey) params.push(repoKey)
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
}
