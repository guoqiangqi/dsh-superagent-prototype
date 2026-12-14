/**
 * SQLite-backed implementation of `@community-workflows/policy-engine`'s `PolicyStateStore` persistence port.
 * Uses dedicated `policy_*` tables inside the existing `orchestrator.sqlite` database so schema migrations remain
 * 100% backward-compatible while guaranteeing durable bounded retention across restarts.
 */
import type { DatabaseSync } from 'node:sqlite'
import { AssistedFixLedger } from './assisted-fix.ts'
import { DeliveryProfiles, type DeliveryProfileFact } from './delivery-profile.ts'
import {
  assertSlotAssetWriteSafety,
  matchesAnyGlob,
  matchesRosterLogin,
  resolveActorRole,
  resolveOwnersForFile,
  WORKFLOW_PLUGIN_SLOT_REGISTRY,
  type CausalTraceRecord,
  type CircuitRecord,
  type CompiledPolicy,
  type DraftQueueRecord,
  type InterceptLedgerRecord,
  type PersistedSnapshotRecord,
  type PolicyStateStore,
  type PolicyStateStoreBounds,
  type ShadowLedgerRecord,
  type SharedAssetSubStoreId,
  type TakeoverSessionRecord,
  type WorkflowPluginSlotId,
  type WriteLeaseRecord,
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
  readonly targetKind?: 'issue' | 'pr'
  readonly targets?: readonly { readonly kind: 'issue' | 'pr'; readonly number: number }[]
  readonly decisionId: string
  readonly revision: number
  readonly kind: 'root_cause_dedup' | 'competing_pr_selection' | 'triage_assignment' | 'flood_quarantine'
  readonly summary: string
  readonly primaryNumber: number
  readonly relatedNumbers: readonly number[]
  readonly confirmedBy: string
  readonly confirmedAt: string
  readonly goalTicketId?: string
  readonly scopePaths?: readonly string[]
}

/** Durable `AdoptionEdge` linking a downstream Issue/PR/ticket to an adopted `Decision@revision` for targeted revision re-check. */
export interface PersistedAdoptionEdgeRecord {
  readonly repoKey: string
  readonly decisionId: string
  readonly decisionRevision: number
  readonly targetKind: 'issue' | 'pr'
  readonly targetNumber: number
  readonly ticketId?: string
  readonly adoptedAt: string
  readonly status: 'active' | 'invalidated'
  readonly invalidatedAt?: string
  readonly invalidatedReason?: string
}

/** Append-only objective verification evidence record (`verification_evidence_store`). */
export interface PersistedVerificationEvidenceRecord {
  readonly evidenceId: string
  readonly repoKey: string
  readonly subStoreId: SharedAssetSubStoreId
  readonly slotId: WorkflowPluginSlotId
  readonly targetKind: 'issue' | 'pr'
  readonly targetNumber: number
  readonly commitSha?: string
  readonly pluginId: string
  readonly summary: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly recordedAt: string
}

/** Criterion candidate proposed by a plugin; NEVER active until explicitly confirmed by a Maintainer/Committer. */
export interface PersistedCriterionCandidateRecord {
  readonly candidateId: string
  readonly repoKey: string
  readonly subStoreId: SharedAssetSubStoreId
  readonly slotId: WorkflowPluginSlotId
  readonly sourcePlugin: string
  readonly scopePaths: readonly string[]
  readonly summary: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly status: 'pending' | 'confirmed' | 'rejected'
  readonly confirmedBy?: string
  readonly confirmedAt?: string
  readonly createdAt: string
}

/** An operator's platform name alone is never proof of project or directory authority. */
export function canReviewCriterionCandidate(
  compiled: CompiledPolicy, candidate: PersistedCriterionCandidateRecord, login: string,
): boolean {
  if (compiled.snapshot.repoKey.toLowerCase() !== candidate.repoKey.toLowerCase()) return false
  if (!login.trim() || !isCriterionProposal(candidate.slotId, candidate.subStoreId)) return false
  const actor = resolveActorRole(compiled, { login, isHuman: true, changedPaths: candidate.scopePaths })
  if (actor.role === 'maintainer') return true
  if (actor.role !== 'committer') return false
  if (actor.committerScope === 'repo_wide') return true
  // A whole-repository rule, an ambiguous glob or even one unrelated path needs broader approval.
  const owns = (owners: readonly string[]) => matchesRosterLogin(owners, login, compiled.service.rbac.strictCaseId)
  return candidate.scopePaths.length > 0 && candidate.scopePaths.every(path => {
    if (/[\\*?\[\]{}]/.test(path) || path.split('/').some(part => !part || part === '..' || part === '.')) return false
    return owns(resolveOwnersForFile(path, compiled.admission.ownersMap).owners)
      || compiled.modules.some(mod => owns(mod.owners) && matchesAnyGlob(mod.paths, path))
  })
}

export function isCriterionProposal(slotId: WorkflowPluginSlotId, subStoreId: SharedAssetSubStoreId): boolean {
  return Object.hasOwn(WORKFLOW_PLUGIN_SLOT_REGISTRY, slotId) && WORKFLOW_PLUGIN_SLOT_REGISTRY[slotId].writesTo.some(
    entry => entry.subStoreId === subStoreId && entry.writeMode === 'propose_candidate_criterion',
  )
}

/** Durable SQLite-backed implementation of `PolicyStateStore` with bounded retention per table. */
export class SqlitePolicyStateStore implements PolicyStateStore {
  private readonly bounds: Required<PolicyStateStoreBounds> & { readonly maxDecisions: number }
  private readonly compiledLkg = new Map<string, CompiledPolicy>()
  readonly assistedFixes: AssistedFixLedger
  readonly deliveryProfiles: DeliveryProfiles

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
    this.assistedFixes = new AssistedFixLedger(db)
    this.deliveryProfiles = new DeliveryProfiles(db)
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

      CREATE TABLE IF NOT EXISTS policy_adoption_edges (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        repo_key TEXT NOT NULL,
        decision_id TEXT NOT NULL,
        decision_revision INTEGER NOT NULL,
        target_kind TEXT NOT NULL,
        target_number INTEGER NOT NULL,
        ticket_id TEXT,
        adopted_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        invalidated_at TEXT,
        invalidated_reason TEXT,
        UNIQUE (repo_key, decision_id, target_kind, target_number)
      );
      CREATE INDEX IF NOT EXISTS idx_policy_adoption_edges_decision ON policy_adoption_edges(repo_key, decision_id, status);
      CREATE INDEX IF NOT EXISTS idx_policy_adoption_edges_target ON policy_adoption_edges(repo_key, target_kind, target_number, status);

      CREATE TABLE IF NOT EXISTS policy_verification_evidence (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        evidence_id TEXT NOT NULL,
        repo_key TEXT NOT NULL,
        sub_store_id TEXT NOT NULL,
        slot_id TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        target_number INTEGER NOT NULL,
        commit_sha TEXT,
        plugin_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        UNIQUE(repo_key, evidence_id)
      );
      CREATE INDEX IF NOT EXISTS idx_policy_evidence_target ON policy_verification_evidence(repo_key, target_kind, target_number, seq DESC);
      CREATE INDEX IF NOT EXISTS idx_policy_evidence_substore ON policy_verification_evidence(repo_key, sub_store_id, seq DESC);

      CREATE TABLE IF NOT EXISTS policy_criterion_candidates (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        candidate_id TEXT UNIQUE NOT NULL,
        repo_key TEXT NOT NULL,
        sub_store_id TEXT NOT NULL,
        slot_id TEXT NOT NULL,
        source_plugin TEXT NOT NULL,
        scope_paths_json TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        confirmed_by TEXT,
        confirmed_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_policy_criterion_candidates_repo ON policy_criterion_candidates(repo_key, sub_store_id, status, seq DESC);
    `)
    this.migrateCompositeRepoKeys()
    const schema = this.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'policy_verification_evidence'").get()
    if (/evidence_id\s+TEXT\s+UNIQUE/i.test(String(schema?.sql))) {
      // Existing evidence IDs were globally unique. Preserve rows and original sequence numbers.
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.db.exec(`
          ALTER TABLE policy_verification_evidence RENAME TO policy_evidence_legacy;
          CREATE TABLE policy_verification_evidence (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, evidence_id TEXT NOT NULL, repo_key TEXT NOT NULL,
            sub_store_id TEXT NOT NULL, slot_id TEXT NOT NULL, target_kind TEXT NOT NULL,
            target_number INTEGER NOT NULL, commit_sha TEXT, plugin_id TEXT NOT NULL, summary TEXT NOT NULL,
            payload TEXT NOT NULL, recorded_at TEXT NOT NULL, UNIQUE(repo_key, evidence_id)
          );
          INSERT INTO policy_verification_evidence SELECT * FROM policy_evidence_legacy;
          DROP TABLE policy_evidence_legacy;
          CREATE INDEX idx_policy_evidence_target ON policy_verification_evidence(repo_key, target_kind, target_number, seq DESC);
          CREATE INDEX idx_policy_evidence_substore ON policy_verification_evidence(repo_key, sub_store_id, seq DESC);
          COMMIT;
        `)
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    }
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
    if (keys.length === 0) return { clause: '0', params: [] }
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
    // Claim and retention must commit together. A failed trim must leave the delivery retryable
    // without committing or rolling back any surrounding Store.atomic() transaction.
    this.db.exec('SAVEPOINT policy_delivery')
    try {
      const res = this.db.prepare('INSERT OR IGNORE INTO policy_deliveries (delivery_id) VALUES (?)').run(deliveryId)
      const accepted = Number(res.changes) > 0
      if (accepted) this.trimTable('policy_deliveries', this.bounds.maxSeenDeliveries)
      this.db.exec('RELEASE policy_delivery')
      return accepted
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK TO policy_delivery; RELEASE policy_delivery')
      throw error
    }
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

  getConfirmedDecision(repoKey: string, id: string): PersistedConfirmedDecisionRecord | undefined {
    const row = this.db.prepare('SELECT payload FROM policy_confirmed_decisions WHERE repo_key = ? AND decision_id = ?')
      .get(this.normalizeRepoKey(repoKey), id)
    return row ? JSON.parse(String(row.payload)) as PersistedConfirmedDecisionRecord : undefined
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
    // Confirmed revisions remain authoritative for adoption edges, including after cold restart.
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

  saveDeliveryFeedback(fact: DeliveryProfileFact): void {
    this.db.exec('SAVEPOINT profile_delivery')
    try {
      this.saveAuditReceipt(fact.repository, { ...fact })
      this.deliveryProfiles.enqueue(fact)
      this.db.exec('RELEASE profile_delivery')
    } catch (error) {
      this.db.exec('ROLLBACK TO profile_delivery; RELEASE profile_delivery')
      throw error
    }
    this.deliveryProfiles.replay()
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

  listAuditReceipts<T = Record<string, unknown>>(repoKey?: string | readonly string[], limit = 200, kind?: string): readonly T[] {
    const filter = this.repoWhere(repoKey)
    const params: (string | number)[] = [...filter.params]
    const clauses = filter.clause ? [filter.clause] : []
    if (kind) {
      clauses.push("json_valid(payload) = 1 AND json_extract(payload, '$.kind') = ?")
      params.push(kind)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const sql = limit >= 0
      ? `SELECT payload FROM policy_audit_receipts ${where} ORDER BY seq DESC LIMIT ?`
      : `SELECT payload FROM policy_audit_receipts ${where} ORDER BY seq DESC`
    if (limit >= 0) params.push(limit)
    return Object.freeze(this.db.prepare(sql).all(...params).flatMap(row => {
      try {
        return [JSON.parse(String(row.payload)) as T]
      } catch {
        return [] // Historical corrupt receipts must not break the audit view.
      }
    }))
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

  // ==========================================================================
  // Three-Stores-One-Profile L1 Ledgers (AdoptionEdge, Append-Only Evidence, Criterion Candidates)
  // ==========================================================================

  /** Records a downstream target adopting a confirmed `Decision@revision` for targeted invalidation on revision. */
  recordAdoptionEdge(input: {
    readonly repoKey: string
    readonly decisionId: string
    readonly decisionRevision: number
    readonly targetKind: 'issue' | 'pr'
    readonly targetNumber: number
    readonly ticketId?: string
    readonly adoptedAt?: string
  }): PersistedAdoptionEdgeRecord {
    const normRepo = this.normalizeRepoKey(input.repoKey)
    const adoptedAt = input.adoptedAt ?? new Date().toISOString()
    if ((this.getConfirmedDecision(normRepo, input.decisionId)?.revision ?? 0) > input.decisionRevision) {
      throw new Error('STALE_ADOPTION_REVISION')
    }
    this.db.prepare(`
      INSERT INTO policy_adoption_edges (repo_key, decision_id, decision_revision, target_kind, target_number, ticket_id, adopted_at, status, invalidated_at, invalidated_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL)
      ON CONFLICT(repo_key, decision_id, target_kind, target_number) DO UPDATE SET
        decision_revision = excluded.decision_revision,
        ticket_id = COALESCE(excluded.ticket_id, policy_adoption_edges.ticket_id),
        adopted_at = excluded.adopted_at,
        status = 'active',
        invalidated_at = NULL,
        invalidated_reason = NULL
    `).run(normRepo, input.decisionId, input.decisionRevision, input.targetKind, input.targetNumber, input.ticketId ?? null, adoptedAt)
    return Object.freeze({
      repoKey: normRepo,
      decisionId: input.decisionId,
      decisionRevision: input.decisionRevision,
      targetKind: input.targetKind,
      targetNumber: input.targetNumber,
      ...(input.ticketId ? { ticketId: input.ticketId } : {}),
      adoptedAt,
      status: 'active',
    })
  }

  /** Invalidates all active adoption edges referencing an older revision of a revised/retracted decision and returns affected edges. */
  invalidateAdoptionEdgesForDecision(input: {
    readonly repoKey: string
    readonly decisionId: string
    readonly newRevision?: number
    readonly reason?: string
    readonly invalidatedAt?: string
  }): readonly PersistedAdoptionEdgeRecord[] {
    const normRepo = this.normalizeRepoKey(input.repoKey)
    const invalidatedAt = input.invalidatedAt ?? new Date().toISOString()
    const reason = input.reason ?? 'Upstream Decision revised or retracted'
    const clauses = ['LOWER(repo_key) = ?', 'decision_id = ?', "status = 'active'"]
    const params: (string | number)[] = [normRepo, input.decisionId]
    if (typeof input.newRevision === 'number') {
      clauses.push('decision_revision < ?')
      params.push(input.newRevision)
    }
    const affectedRows = this.db.prepare(
      `SELECT repo_key, decision_id, decision_revision, target_kind, target_number, ticket_id, adopted_at FROM policy_adoption_edges WHERE ${clauses.join(' AND ')}`,
    ).all(...params) as Array<{
      repo_key: string; decision_id: string; decision_revision: number
      target_kind: 'issue' | 'pr'; target_number: number; ticket_id: string | null; adopted_at: string
    }>
    if (affectedRows.length === 0) return Object.freeze([])
    this.db.prepare(
      `UPDATE policy_adoption_edges SET status = 'invalidated', invalidated_at = ?, invalidated_reason = ? WHERE ${clauses.join(' AND ')}`,
    ).run(invalidatedAt, reason, ...params)
    return Object.freeze(affectedRows.map(r => Object.freeze({
      repoKey: r.repo_key,
      decisionId: r.decision_id,
      decisionRevision: r.decision_revision,
      targetKind: r.target_kind,
      targetNumber: r.target_number,
      ...(r.ticket_id ? { ticketId: r.ticket_id } : {}),
      adoptedAt: r.adopted_at,
      status: 'invalidated' as const,
      invalidatedAt,
      invalidatedReason: reason,
    })))
  }

  listAdoptionEdges(filter?: {
    readonly repoKey?: string | readonly string[]
    readonly decisionId?: string
    readonly targetKind?: 'issue' | 'pr'
    readonly targetNumber?: number
    readonly status?: 'active' | 'invalidated'
    readonly limit?: number
  }): readonly PersistedAdoptionEdgeRecord[] {
    const repoFilter = this.repoWhere(filter?.repoKey)
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (repoFilter.clause) { clauses.push(repoFilter.clause); params.push(...repoFilter.params) }
    if (filter?.decisionId) { clauses.push('decision_id = ?'); params.push(filter.decisionId) }
    if (filter?.targetKind) { clauses.push('target_kind = ?'); params.push(filter.targetKind) }
    if (typeof filter?.targetNumber === 'number') { clauses.push('target_number = ?'); params.push(filter.targetNumber) }
    if (filter?.status) { clauses.push('status = ?'); params.push(filter.status) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = filter?.limit ?? 200
    const sql = limit >= 0
      ? `SELECT repo_key, decision_id, decision_revision, target_kind, target_number, ticket_id, adopted_at, status, invalidated_at, invalidated_reason FROM policy_adoption_edges ${where} ORDER BY seq DESC LIMIT ?`
      : `SELECT repo_key, decision_id, decision_revision, target_kind, target_number, ticket_id, adopted_at, status, invalidated_at, invalidated_reason FROM policy_adoption_edges ${where} ORDER BY seq DESC`
    if (limit >= 0) params.push(limit)
    const rows = this.db.prepare(sql).all(...params) as Array<{
      repo_key: string; decision_id: string; decision_revision: number
      target_kind: 'issue' | 'pr'; target_number: number; ticket_id: string | null
      adopted_at: string; status: 'active' | 'invalidated'; invalidated_at: string | null; invalidated_reason: string | null
    }>
    return Object.freeze(rows.map(r => Object.freeze({
      repoKey: r.repo_key,
      decisionId: r.decision_id,
      decisionRevision: r.decision_revision,
      targetKind: r.target_kind,
      targetNumber: r.target_number,
      ...(r.ticket_id ? { ticketId: r.ticket_id } : {}),
      adoptedAt: r.adopted_at,
      status: r.status,
      ...(r.invalidated_at ? { invalidatedAt: r.invalidated_at } : {}),
      ...(r.invalidated_reason ? { invalidatedReason: r.invalidated_reason } : {}),
    })))
  }

  /**
   * Strictly append-only write into `verification_evidence_store` guarded at runtime by `assertSlotAssetWriteSafety`.
   * Rejects any attempt to write into `spec_skill.*` or `criterion.*` sub-stores (anti-poisoning boundary).
   */
  appendVerificationEvidence(input: {
    readonly evidenceId?: string
    readonly repoKey: string
    readonly subStoreId: SharedAssetSubStoreId
    readonly slotId: WorkflowPluginSlotId
    readonly targetKind: 'issue' | 'pr'
    readonly targetNumber: number
    readonly commitSha?: string
    readonly pluginId: string
    readonly summary: string
    readonly payload?: Readonly<Record<string, unknown>>
    readonly recordedAt?: string
  }): PersistedVerificationEvidenceRecord {
    assertSlotAssetWriteSafety({
      slotId: input.slotId,
      subStoreId: input.subStoreId,
      writeMode: 'auto_append_fact',
      confirmedByMaintainer: false,
    })
    const normRepo = this.normalizeRepoKey(input.repoKey)
    const recordedAt = input.recordedAt ?? new Date().toISOString()
    const evidenceId = input.evidenceId?.trim() || `evd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const payload = input.payload ?? {}
    // Return the stored fact on retries, never the incoming replacement payload.
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO policy_verification_evidence (
        evidence_id, repo_key, sub_store_id, slot_id, target_kind, target_number,
        commit_sha, plugin_id, summary, payload, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      evidenceId,
      normRepo,
      input.subStoreId,
      input.slotId,
      input.targetKind,
      input.targetNumber,
      input.commitSha ?? null,
      input.pluginId,
      input.summary,
      JSON.stringify(payload),
      recordedAt,
    )
    if (!result.changes) {
      const original = this.listVerificationEvidence({ repoKey: normRepo, evidenceId, limit: 1 })[0]
      if (!original) throw new Error('Evidence was not persisted')
      return original
    }
    return Object.freeze({
      evidenceId,
      repoKey: normRepo,
      subStoreId: input.subStoreId,
      slotId: input.slotId,
      targetKind: input.targetKind,
      targetNumber: input.targetNumber,
      ...(input.commitSha ? { commitSha: input.commitSha } : {}),
      pluginId: input.pluginId,
      summary: input.summary,
      payload,
      recordedAt,
    })
  }

  listVerificationEvidence(filter?: {
    readonly evidenceId?: string
    readonly repoKey?: string | readonly string[]
    readonly subStoreId?: SharedAssetSubStoreId
    readonly targetKind?: 'issue' | 'pr'
    readonly targetNumber?: number
    readonly commitSha?: string
    readonly pluginId?: string
    readonly planId?: string
    readonly limit?: number
  }): readonly PersistedVerificationEvidenceRecord[] {
    const repoFilter = this.repoWhere(filter?.repoKey)
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (repoFilter.clause) { clauses.push(repoFilter.clause); params.push(...repoFilter.params) }
    if (filter?.evidenceId) { clauses.push('evidence_id = ?'); params.push(filter.evidenceId) }
    if (filter?.subStoreId) { clauses.push('sub_store_id = ?'); params.push(filter.subStoreId) }
    if (filter?.targetKind) { clauses.push('target_kind = ?'); params.push(filter.targetKind) }
    if (typeof filter?.targetNumber === 'number') { clauses.push('target_number = ?'); params.push(filter.targetNumber) }
    if (filter?.commitSha) { clauses.push('commit_sha = ?'); params.push(filter.commitSha) }
    if (filter?.pluginId) { clauses.push('plugin_id = ?'); params.push(filter.pluginId) }
    if (filter?.planId) { clauses.push("json_extract(payload, '$.planId') = ?"); params.push(filter.planId) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = filter?.limit ?? 100
    const sql = limit >= 0
      ? `SELECT evidence_id, repo_key, sub_store_id, slot_id, target_kind, target_number, commit_sha, plugin_id, summary, payload, recorded_at FROM policy_verification_evidence ${where} ORDER BY seq DESC LIMIT ?`
      : `SELECT evidence_id, repo_key, sub_store_id, slot_id, target_kind, target_number, commit_sha, plugin_id, summary, payload, recorded_at FROM policy_verification_evidence ${where} ORDER BY seq DESC`
    if (limit >= 0) params.push(limit)
    const rows = this.db.prepare(sql).all(...params) as Array<{
      evidence_id: string; repo_key: string; sub_store_id: SharedAssetSubStoreId; slot_id: WorkflowPluginSlotId
      target_kind: 'issue' | 'pr'; target_number: number; commit_sha: string | null
      plugin_id: string; summary: string; payload: string; recorded_at: string
    }>
    return Object.freeze(rows.map(r => Object.freeze({
      evidenceId: r.evidence_id,
      repoKey: r.repo_key,
      subStoreId: r.sub_store_id,
      slotId: r.slot_id,
      targetKind: r.target_kind,
      targetNumber: r.target_number,
      ...(r.commit_sha ? { commitSha: r.commit_sha } : {}),
      pluginId: r.plugin_id,
      summary: r.summary,
      payload: JSON.parse(r.payload) as Readonly<Record<string, unknown>>,
      recordedAt: r.recorded_at,
    })))
  }

  /**
   * Proposes a candidate criterion (`status = 'pending'`) into `engineering_criterion_store`.
   * Guarded at runtime by `assertSlotAssetWriteSafety(..., 'propose_candidate_criterion')`; never auto-activates.
   */
  proposeCriterionCandidate(input: {
    readonly candidateId?: string
    readonly repoKey: string
    readonly subStoreId: SharedAssetSubStoreId
    readonly slotId: WorkflowPluginSlotId
    readonly sourcePlugin: string
    readonly scopePaths?: readonly string[]
    readonly summary: string
    readonly payload?: Readonly<Record<string, unknown>>
    readonly createdAt?: string
  }): PersistedCriterionCandidateRecord {
    assertSlotAssetWriteSafety({
      slotId: input.slotId,
      subStoreId: input.subStoreId,
      writeMode: 'propose_candidate_criterion',
      confirmedByMaintainer: false,
    })
    const normRepo = this.normalizeRepoKey(input.repoKey)
    const createdAt = input.createdAt ?? new Date().toISOString()
    const candidateId = input.candidateId?.trim() || `crit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const scopePaths = [...(input.scopePaths ?? [])]
    const payload = input.payload ?? {}
    // A reviewer must approve exactly the content displayed. A revision requires a new candidate ID.
    const inserted = this.db.prepare(`
      INSERT INTO policy_criterion_candidates (
        candidate_id, repo_key, sub_store_id, slot_id, source_plugin,
        scope_paths_json, summary, payload, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      ON CONFLICT(candidate_id) DO NOTHING
    `).run(
      candidateId,
      normRepo,
      input.subStoreId,
      input.slotId,
      input.sourcePlugin,
      JSON.stringify(scopePaths),
      input.summary,
      JSON.stringify(payload),
      createdAt,
    )
    if (inserted.changes === 0) throw new Error('Criterion candidate ID already exists')
    // Untrusted proposals must never evict an approved decision, or another repository's pending queue.
    this.db.prepare(`
      DELETE FROM policy_criterion_candidates WHERE seq IN (
        SELECT seq FROM policy_criterion_candidates
        WHERE repo_key = ? AND status != 'confirmed' ORDER BY seq DESC LIMIT -1 OFFSET 500
      )
    `).run(normRepo)
    return Object.freeze({
      candidateId,
      repoKey: normRepo,
      subStoreId: input.subStoreId,
      slotId: input.slotId,
      sourcePlugin: input.sourcePlugin,
      scopePaths,
      summary: input.summary,
      payload,
      status: 'pending',
      createdAt,
    })
  }

  getCriterionCandidate(candidateId: string): PersistedCriterionCandidateRecord | undefined {
    return this.listCriterionCandidates({ candidateId, limit: 1 })[0]
  }

  /** A terminal decision is immutable, including its original human approver and timestamp. */
  confirmCriterionCandidate(input: {
    readonly candidateId: string
    readonly repoKey?: string
    readonly confirmedBy: string
    readonly confirmedByMaintainer: boolean
    readonly confirmedAt?: string
  }): PersistedCriterionCandidateRecord | undefined {
    const row = this.getCriterionCandidate(input.candidateId)
    if (!row || row.status !== 'pending' || (input.repoKey !== undefined && row.repoKey !== this.normalizeRepoKey(input.repoKey))) return undefined
    if (!isCriterionProposal(row.slotId, row.subStoreId)) return undefined
    assertSlotAssetWriteSafety({
      slotId: 'pr.delivery-closure',
      subStoreId: row.subStoreId,
      writeMode: 'commit_confirmed_criterion',
      confirmedByMaintainer: input.confirmedByMaintainer && !!input.confirmedBy.trim(),
    })
    const confirmedAt = input.confirmedAt ?? new Date().toISOString()
    const result = this.db.prepare(`
      UPDATE policy_criterion_candidates
      SET status = 'confirmed', confirmed_by = ?, confirmed_at = ?
      WHERE candidate_id = ? AND repo_key = ? AND status = 'pending'
    `).run(input.confirmedBy, confirmedAt, input.candidateId, row.repoKey)
    if (!result.changes) return undefined
    return Object.freeze({ ...row, status: 'confirmed', confirmedBy: input.confirmedBy, confirmedAt })
  }

  rejectCriterionCandidate(candidateId: string, operatorLogin: string, rejectedAt: string = new Date().toISOString(), repoKey?: string): boolean {
    if (!operatorLogin.trim()) return false
    const target = repoKey ?? this.getCriterionCandidate(candidateId)?.repoKey
    if (!target) return false
    const res = this.db.prepare(`
      UPDATE policy_criterion_candidates
      SET status = 'rejected', confirmed_by = ?, confirmed_at = ?
      WHERE candidate_id = ? AND repo_key = ? AND status = 'pending'
    `).run(operatorLogin, rejectedAt, candidateId, this.normalizeRepoKey(target))
    return Number(res.changes ?? 0) > 0
  }

  listCriterionCandidates(filter?: {
    readonly repoKey?: string | readonly string[]
    readonly candidateId?: string
    readonly subStoreId?: SharedAssetSubStoreId
    readonly status?: 'pending' | 'confirmed' | 'rejected'
    readonly limit?: number
  }): readonly PersistedCriterionCandidateRecord[] {
    const repoFilter = this.repoWhere(filter?.repoKey)
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (repoFilter.clause) { clauses.push(repoFilter.clause); params.push(...repoFilter.params) }
    if (filter?.candidateId !== undefined) { clauses.push('candidate_id = ?'); params.push(filter.candidateId) }
    if (filter?.subStoreId) { clauses.push('sub_store_id = ?'); params.push(filter.subStoreId) }
    if (filter?.status) { clauses.push('status = ?'); params.push(filter.status) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = filter?.limit ?? 100
    const sql = limit >= 0
      ? `SELECT candidate_id, repo_key, sub_store_id, slot_id, source_plugin, scope_paths_json, summary, payload, status, confirmed_by, confirmed_at, created_at FROM policy_criterion_candidates ${where} ORDER BY seq DESC LIMIT ?`
      : `SELECT candidate_id, repo_key, sub_store_id, slot_id, source_plugin, scope_paths_json, summary, payload, status, confirmed_by, confirmed_at, created_at FROM policy_criterion_candidates ${where} ORDER BY seq DESC`
    if (limit >= 0) params.push(limit)
    const rows = this.db.prepare(sql).all(...params) as Array<{
      candidate_id: string; repo_key: string; sub_store_id: SharedAssetSubStoreId; slot_id: WorkflowPluginSlotId
      source_plugin: string; scope_paths_json: string; summary: string; payload: string
      status: 'pending' | 'confirmed' | 'rejected'; confirmed_by: string | null; confirmed_at: string | null; created_at: string
    }>
    return Object.freeze(rows.map(r => Object.freeze({
      candidateId: r.candidate_id,
      repoKey: r.repo_key,
      subStoreId: r.sub_store_id,
      slotId: r.slot_id,
      sourcePlugin: r.source_plugin,
      scopePaths: JSON.parse(r.scope_paths_json) as string[],
      summary: r.summary,
      payload: JSON.parse(r.payload) as Readonly<Record<string, unknown>>,
      status: r.status,
      ...(r.confirmed_by ? { confirmedBy: r.confirmed_by } : {}),
      ...(r.confirmed_at ? { confirmedAt: r.confirmed_at } : {}),
      createdAt: r.created_at,
    })))
  }
}
