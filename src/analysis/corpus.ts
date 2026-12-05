/** Production-grade persistent SQLite corpus store (FTS5 rowid-bound + signal inverted index + metrics) for Issue/PR analysis plugins. */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { cleanSummary, extractSignals } from './normalize.ts'
import { scorePair, type CorpusItem, type RetrieveOptions, type ScoredCandidate } from './retrieve.ts'

export interface CorpusSyncState {
  source: string
  repo: string
  watermark: string | null
  backfillPage: number
  backfillDone: boolean
  lastSyncAt: string | null
  itemCount: number
}

export interface DedupMetricSnapshot {
  source: string
  repo: string
  evaluated: number
  duplicate: number
  consolidated: number
  related: number
  closed: number
  reopened: number
}

export interface CorpusStatusEntry extends CorpusSyncState {
  metrics: Omit<DedupMetricSnapshot, 'source' | 'repo'>
}

export interface DedupMetricDelta {
  evaluated?: number
  duplicate?: number
  consolidated?: number
  related?: number
  closed?: number
  reopened?: number
}

interface StoredRow {
  rowid: number
  number: number
  kind: 'issue' | 'pull'
  state: 'open' | 'closed' | 'merged'
  title: string
  body: string
  author: string
  labels_json: string
  paths_json: string
  updated_at: string | null
  url: string | null
}

const RRF_K = 60
const CORPUS_SCHEMA_VERSION = 2

/** Normalizes any valid ISO timestamp (including +08:00 local offsets from GitCode) to canonical UTC ISO-8601. */
export function toUtcIso(value: string | null | undefined): string | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/** Sanitizes and builds an FTS5 OR query from extracted tokens (English words + CJK bigrams). */
function buildFtsQuery(tokens: readonly string[], limit = 24): string {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of tokens) {
    const cleaned = raw.replace(/[^a-z0-9\u4e00-\u9fff_]/gi, '')
    if (cleaned.length < 2 || seen.has(cleaned)) continue
    seen.add(cleaned)
    unique.push(`"${cleaned}"`)
    if (unique.length >= limit) break
  }
  return unique.join(' OR ')
}

function rowToItem(row: Omit<StoredRow, 'rowid'>): CorpusItem {
  let labels: string[] = []
  let paths: string[] = []
  try { labels = JSON.parse(row.labels_json) } catch { labels = [] }
  try { paths = JSON.parse(row.paths_json) } catch { paths = [] }
  return {
    number: row.number,
    pull: row.kind === 'pull',
    title: row.title,
    body: row.body,
    state: row.state,
    author: row.author,
    labels,
    ...(paths.length ? { changedPaths: paths } : {}),
    ...(row.updated_at ? { updatedAt: row.updated_at } : {}),
    ...(row.url ? { url: row.url } : {}),
  }
}

/**
 * Isolated SQLite-backed corpus index (`corpus.sqlite`, WAL mode) shared across analysis plugins.
 * - Binds `corpus_fts.rowid` directly to `corpus_item.rowid` so FTS5 deletes/updates are O(log N) instead of full-table scans.
 * - Persists across restarts so startup performs incremental `since` updates rather than rebuilding from scratch.
 * - Combines FTS5 BM25 full-text recall and B-Tree inverted indexes for file paths, error fingerprints, and `#number` refs via RRF.
 */
export class CorpusStore {
  private readonly db: DatabaseSync
  private closed = false

  constructor(path: string = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    if (path !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;')
    }
    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS corpus_item (
        source TEXT NOT NULL,
        repo TEXT NOT NULL,
        kind TEXT NOT NULL,
        number INTEGER NOT NULL,
        state TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        author TEXT NOT NULL,
        labels_json TEXT NOT NULL,
        paths_json TEXT NOT NULL,
        updated_at TEXT,
        url TEXT,
        indexed_at TEXT NOT NULL,
        PRIMARY KEY (source, repo, kind, number)
      );
      CREATE INDEX IF NOT EXISTS idx_corpus_item_updated ON corpus_item (source, repo, updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS corpus_fts USING fts5(
        source UNINDEXED,
        repo UNINDEXED,
        kind UNINDEXED,
        number UNINDEXED,
        title_tokens,
        body_tokens,
        tokenize = 'unicode61'
      );

      CREATE TABLE IF NOT EXISTS corpus_signal (
        source TEXT NOT NULL,
        repo TEXT NOT NULL,
        kind TEXT NOT NULL,
        number INTEGER NOT NULL,
        sig_type TEXT NOT NULL,
        sig_value TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_corpus_signal_lookup ON corpus_signal (source, repo, sig_type, sig_value);
      CREATE INDEX IF NOT EXISTS idx_corpus_signal_item ON corpus_signal (source, repo, kind, number);

      CREATE TABLE IF NOT EXISTS corpus_sync (
        source TEXT NOT NULL,
        repo TEXT NOT NULL,
        watermark TEXT,
        backfill_page INTEGER NOT NULL DEFAULT 1,
        backfill_done INTEGER NOT NULL DEFAULT 0,
        last_sync_at TEXT,
        PRIMARY KEY (source, repo)
      );

      CREATE TABLE IF NOT EXISTS dedup_metric (
        source TEXT NOT NULL,
        repo TEXT NOT NULL,
        evaluated INTEGER NOT NULL DEFAULT 0,
        duplicate INTEGER NOT NULL DEFAULT 0,
        consolidated INTEGER NOT NULL DEFAULT 0,
        related INTEGER NOT NULL DEFAULT 0,
        closed INTEGER NOT NULL DEFAULT 0,
        reopened INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (source, repo)
      );
    `)

    const currentVersion = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    if (currentVersion < CORPUS_SCHEMA_VERSION) {
      this.migrateToV2()
      this.db.exec(`PRAGMA user_version = ${CORPUS_SCHEMA_VERSION}`)
    }
  }

  /**
   * Locally aligns `corpus_fts.rowid` with `corpus_item.rowid` and normalizes stored timestamps to UTC
   * without re-fetching any data from remote APIs.
   */
  private migrateToV2(): void {
    const rows = this.db.prepare(
      'SELECT rowid, source, repo, kind, number, title, body, paths_json, updated_at FROM corpus_item',
    ).all() as { rowid: number; source: string; repo: string; kind: string; number: number; title: string; body: string; paths_json: string; updated_at: string | null }[]
    const syncRows = this.db.prepare('SELECT source, repo, watermark FROM corpus_sync').all() as { source: string; repo: string; watermark: string | null }[]

    this.db.exec('BEGIN')
    try {
      this.db.exec('DELETE FROM corpus_fts')
      const insFts = this.db.prepare(
        'INSERT INTO corpus_fts (rowid, source, repo, kind, number, title_tokens, body_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      const updTs = this.db.prepare('UPDATE corpus_item SET updated_at = ? WHERE rowid = ?')
      for (const row of rows) {
        let paths: string[] = []
        try { paths = JSON.parse(row.paths_json) } catch { paths = [] }
        const titleTokens = extractSignals(row.title, '').tokens
        const fullSig = extractSignals(row.title, row.body, paths)
        insFts.run(row.rowid, row.source, row.repo, row.kind, row.number, titleTokens.join(' '), fullSig.tokens.join(' '))
        const utc = toUtcIso(row.updated_at)
        if (utc && utc !== row.updated_at) updTs.run(utc, row.rowid)
      }
      const updWatermark = this.db.prepare('UPDATE corpus_sync SET watermark = ? WHERE source = ? AND repo = ?')
      for (const s of syncRows) {
        const utc = toUtcIso(s.watermark)
        if (utc && utc !== s.watermark) updWatermark.run(utc, s.source, s.repo)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Batch upserts Issues/PRs into the corpus using O(log N) rowid-bound FTS5 updates, preserving cached `changedPaths`. */
  upsert(source: string, repo: string, items: readonly CorpusItem[]): number {
    if (this.closed || !items.length) return 0
    const now = new Date().toISOString()
    const selectExisting = this.db.prepare(
      'SELECT rowid, paths_json FROM corpus_item WHERE source = ? AND repo = ? AND kind = ? AND number = ?',
    )
    const upsertItem = this.db.prepare(`
      INSERT INTO corpus_item (source, repo, kind, number, state, title, body, author, labels_json, paths_json, updated_at, url, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, repo, kind, number) DO UPDATE SET
        state = excluded.state,
        title = excluded.title,
        body = excluded.body,
        author = excluded.author,
        labels_json = excluded.labels_json,
        paths_json = excluded.paths_json,
        updated_at = COALESCE(excluded.updated_at, corpus_item.updated_at),
        url = COALESCE(excluded.url, corpus_item.url),
        indexed_at = excluded.indexed_at
    `)
    const delFtsByRowid = this.db.prepare('DELETE FROM corpus_fts WHERE rowid = ?')
    const insFts = this.db.prepare(
      'INSERT INTO corpus_fts (rowid, source, repo, kind, number, title_tokens, body_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    const delSig = this.db.prepare('DELETE FROM corpus_signal WHERE source = ? AND repo = ? AND kind = ? AND number = ?')
    const insSig = this.db.prepare(
      'INSERT INTO corpus_signal (source, repo, kind, number, sig_type, sig_value) VALUES (?, ?, ?, ?, ?, ?)',
    )

    this.db.exec('BEGIN')
    try {
      for (const item of items) {
        if (!item.number || item.number <= 0) continue
        const kind = item.pull ? 'pull' : 'issue'
        const existing = selectExisting.get(source, repo, kind, item.number) as { rowid: number; paths_json: string } | undefined
        let paths = item.changedPaths ?? []
        if (!paths.length && existing?.paths_json) {
          try { paths = JSON.parse(existing.paths_json) } catch { paths = [] }
        }
        const cleanedBody = cleanSummary(item.body, 4000)
        const updatedUtc = toUtcIso(item.updatedAt)
        const result = upsertItem.run(
          source, repo, kind, item.number, item.state, item.title, cleanedBody,
          item.author, JSON.stringify(item.labels ?? []), JSON.stringify(paths),
          updatedUtc, item.url ?? null, now,
        )
        const rowid = existing ? existing.rowid : Number(result.lastInsertRowid)

        const titleTokens = extractSignals(item.title, '').tokens
        const fullSig = extractSignals(item.title, cleanedBody, paths)
        if (existing) delFtsByRowid.run(rowid)
        insFts.run(rowid, source, repo, kind, item.number, titleTokens.join(' '), fullSig.tokens.join(' '))

        delSig.run(source, repo, kind, item.number)
        for (const p of fullSig.paths) insSig.run(source, repo, kind, item.number, 'path', p)
        for (const e of fullSig.errors) insSig.run(source, repo, kind, item.number, 'error', e)
        for (const r of fullSig.refs) insSig.run(source, repo, kind, item.number, 'ref', String(r))
      }
      this.db.exec('COMMIT')
      return items.length
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Prunes the oldest closed/merged items when a repository exceeds `maxItems`.
   * All `open` items are always retained so active issues/PRs are never evicted.
   */
  prune(source: string, repo: string, maxItems: number): number {
    if (this.closed) return 0
    const total = this.count(source, repo)
    const excess = total - maxItems
    if (excess <= 0) return 0
    const victims = this.db.prepare(`
      SELECT rowid, kind, number FROM corpus_item
      WHERE source = ? AND repo = ? AND state != 'open'
      ORDER BY COALESCE(updated_at, '') ASC, number ASC
      LIMIT ?
    `).all(source, repo, excess) as { rowid: number; kind: string; number: number }[]
    if (!victims.length) return 0

    const delItem = this.db.prepare('DELETE FROM corpus_item WHERE rowid = ?')
    const delFts = this.db.prepare('DELETE FROM corpus_fts WHERE rowid = ?')
    const delSig = this.db.prepare('DELETE FROM corpus_signal WHERE source = ? AND repo = ? AND kind = ? AND number = ?')
    this.db.exec('BEGIN')
    try {
      for (const v of victims) {
        delFts.run(v.rowid)
        delSig.run(source, repo, v.kind, v.number)
        delItem.run(v.rowid)
      }
      this.db.exec('COMMIT')
      return victims.length
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Caches PR changed file paths into an existing corpus row and refreshes its `path` inverted index. */
  updatePaths(source: string, repo: string, number: number, paths: readonly string[]): void {
    if (this.closed || !paths.length) return
    const row = this.db.prepare(
      "SELECT rowid, number, kind, state, title, body, author, labels_json, paths_json, updated_at, url FROM corpus_item WHERE source = ? AND repo = ? AND kind = 'pull' AND number = ?",
    ).get(source, repo, number) as StoredRow | undefined
    if (!row) return
    const item = rowToItem(row)
    this.upsert(source, repo, [{ ...item, changedPaths: [...paths] }])
  }

  /** Returns open PR numbers in this repo that do not yet have `changedPaths` cached. */
  pullsMissingPaths(source: string, repo: string, limit = 5): number[] {
    if (this.closed) return []
    const rows = this.db.prepare(`
      SELECT number FROM corpus_item
      WHERE source = ? AND repo = ? AND kind = 'pull' AND state = 'open' AND paths_json = '[]'
      ORDER BY updated_at DESC, number DESC LIMIT ?
    `).all(source, repo, limit) as { number: number }[]
    return rows.map(r => r.number)
  }

  /**
   * Hybrid multi-channel candidate retrieval combining:
   * 1. SQLite FTS5 BM25 full-text recall (with CJK bigrams + English tokens)
   * 2. B-Tree exact inverted index recall on file paths, error fingerprints, and `#number` cross-refs
   * Fused via Reciprocal Rank Fusion (RRF) and re-scored with `scorePair`.
   */
  searchHybrid(source: string, repo: string, target: CorpusItem, options: RetrieveOptions = {}): ScoredCandidate[] {
    if (this.closed) return []
    const topK = options.topK ?? 8
    const minScore = options.minScore ?? 0.16
    const targetSig = extractSignals(target.title, target.body, target.changedPaths)
    const targetKind = target.pull ? 'pull' : 'issue'
    const keyOf = (kind: string, number: number) => `${kind}:${number}`

    const rrfScores = new Map<string, number>()
    const addRank = (kind: string, number: number, rank: number, weight: number) => {
      if (kind === targetKind && number === target.number) return
      const k = keyOf(kind, number)
      rrfScores.set(k, (rrfScores.get(k) ?? 0) + weight / (RRF_K + rank))
    }

    // Channel 1: FTS5 BM25 recall
    const ftsQuery = buildFtsQuery([...extractSignals(target.title, '').tokens, ...targetSig.tokens], 24)
    if (ftsQuery) {
      try {
        const ftsRows = this.db.prepare(`
          SELECT kind, number FROM corpus_fts
          WHERE source = ? AND repo = ? AND corpus_fts MATCH ?
          ORDER BY bm25(corpus_fts, 0.0, 0.0, 0.0, 0.0, 2.5, 1.0)
          LIMIT 35
        `).all(source, repo, ftsQuery) as { kind: string; number: number }[]
        ftsRows.forEach((row, idx) => addRank(row.kind, row.number, idx + 1, 1.0))
      } catch {
        // Ignore malformed FTS query edge cases; fall through to signal channel.
      }
    }

    // Channel 2: Structured hard signals (paths, error fingerprints, #refs, direct refs)
    const signalHits = new Map<string, number>()
    const querySignal = this.db.prepare(
      'SELECT kind, number FROM corpus_signal WHERE source = ? AND repo = ? AND sig_type = ? AND sig_value = ? LIMIT 30',
    )
    const bumpSignal = (sigType: string, values: readonly string[], weight: number) => {
      for (const value of values) {
        const rows = querySignal.all(source, repo, sigType, value) as { kind: string; number: number }[]
        for (const row of rows) {
          if (row.kind === targetKind && row.number === target.number) continue
          const k = keyOf(row.kind, row.number)
          signalHits.set(k, (signalHits.get(k) ?? 0) + weight)
        }
      }
    }
    bumpSignal('path', targetSig.paths.slice(0, 25), 3)
    bumpSignal('error', targetSig.errors.slice(0, 10), 4)
    bumpSignal('ref', targetSig.refs.filter(n => n !== target.number).map(String), 4)
    bumpSignal('ref', [String(target.number)], 5)
    for (const refNum of targetSig.refs) {
      if (refNum === target.number) continue
      const directRows = this.db.prepare(
        'SELECT kind, number FROM corpus_item WHERE source = ? AND repo = ? AND number = ?',
      ).all(source, repo, refNum) as { kind: string; number: number }[]
      for (const row of directRows) {
        const k = keyOf(row.kind, row.number)
        signalHits.set(k, (signalHits.get(k) ?? 0) + 5)
      }
    }

    const rankedSignals = [...signalHits.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30)
    rankedSignals.forEach(([k], idx) => {
      const [kind, numStr] = k.split(':')
      addRank(kind!, Number(numStr), idx + 1, 1.2)
    })

    if (!rrfScores.size) return []

    const topKeys = [...rrfScores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40)
    const selectItem = this.db.prepare(
      'SELECT number, kind, state, title, body, author, labels_json, paths_json, updated_at, url FROM corpus_item WHERE source = ? AND repo = ? AND kind = ? AND number = ?',
    )
    const scored: ScoredCandidate[] = []
    for (const [k, rrf] of topKeys) {
      const [kind, numStr] = k.split(':')
      const row = selectItem.get(source, repo, kind!, Number(numStr)) as Omit<StoredRow, 'rowid'> | undefined
      if (!row) continue
      const item = rowToItem(row)
      const pair = scorePair(target, targetSig, item)
      const blended = Math.min(1, Number((pair.score + Math.min(0.08, rrf * 2.5)).toFixed(4)))
      if (blended >= minScore) scored.push({ item, score: blended, reasons: pair.reasons })
    }

    return scored
      .sort((a, b) => b.score - a.score || b.item.number - a.item.number)
      .slice(0, topK)
  }

  count(source: string, repo: string): number {
    if (this.closed) return 0
    const row = this.db.prepare('SELECT COUNT(*) as c FROM corpus_item WHERE source = ? AND repo = ?').get(source, repo) as { c: number }
    return row.c
  }

  getSyncState(source: string, repo: string): CorpusSyncState {
    if (this.closed) return { source, repo, watermark: null, backfillPage: 1, backfillDone: false, lastSyncAt: null, itemCount: 0 }
    const row = this.db.prepare('SELECT watermark, backfill_page, backfill_done, last_sync_at FROM corpus_sync WHERE source = ? AND repo = ?')
      .get(source, repo) as { watermark: string | null; backfill_page: number; backfill_done: number; last_sync_at: string | null } | undefined
    return {
      source,
      repo,
      watermark: row?.watermark ?? null,
      backfillPage: row?.backfill_page ?? 1,
      backfillDone: Boolean(row?.backfill_done),
      lastSyncAt: row?.last_sync_at ?? null,
      itemCount: this.count(source, repo),
    }
  }

  setSyncState(source: string, repo: string, patch: Partial<Omit<CorpusSyncState, 'source' | 'repo' | 'itemCount'>>): void {
    if (this.closed) return
    const current = this.getSyncState(source, repo)
    const next = {
      watermark: patch.watermark !== undefined ? toUtcIso(patch.watermark) : current.watermark,
      backfillPage: patch.backfillPage !== undefined ? patch.backfillPage : current.backfillPage,
      backfillDone: patch.backfillDone !== undefined ? patch.backfillDone : current.backfillDone,
      lastSyncAt: patch.lastSyncAt !== undefined ? patch.lastSyncAt : current.lastSyncAt,
    }
    this.db.prepare(`
      INSERT INTO corpus_sync (source, repo, watermark, backfill_page, backfill_done, last_sync_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, repo) DO UPDATE SET
        watermark = excluded.watermark,
        backfill_page = excluded.backfill_page,
        backfill_done = excluded.backfill_done,
        last_sync_at = excluded.last_sync_at
    `).run(source, repo, next.watermark, next.backfillPage, next.backfillDone ? 1 : 0, next.lastSyncAt)
  }

  recordMetric(source: string, repo: string, delta: DedupMetricDelta): void {
    if (this.closed) return
    this.db.prepare(`
      INSERT INTO dedup_metric (source, repo, evaluated, duplicate, consolidated, related, closed, reopened)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, repo) DO UPDATE SET
        evaluated = dedup_metric.evaluated + excluded.evaluated,
        duplicate = dedup_metric.duplicate + excluded.duplicate,
        consolidated = dedup_metric.consolidated + excluded.consolidated,
        related = dedup_metric.related + excluded.related,
        closed = dedup_metric.closed + excluded.closed,
        reopened = dedup_metric.reopened + excluded.reopened
    `).run(
      source, repo,
      delta.evaluated ?? 0, delta.duplicate ?? 0, delta.consolidated ?? 0,
      delta.related ?? 0, delta.closed ?? 0, delta.reopened ?? 0,
    )
  }

  /** Returns sync progress and dedup metrics for all indexed repositories. */
  status(): CorpusStatusEntry[] {
    if (this.closed) return []
    const repos = this.db.prepare(`
      SELECT source, repo FROM corpus_sync
      UNION SELECT source, repo FROM corpus_item
      UNION SELECT source, repo FROM dedup_metric
      ORDER BY source, repo
    `).all() as { source: string; repo: string }[]
    const selectMetric = this.db.prepare(
      'SELECT evaluated, duplicate, consolidated, related, closed, reopened FROM dedup_metric WHERE source = ? AND repo = ?',
    )
    return repos.map(({ source, repo }) => {
      const sync = this.getSyncState(source, repo)
      const m = selectMetric.get(source, repo) as Omit<DedupMetricSnapshot, 'source' | 'repo'> | undefined
      return {
        ...sync,
        metrics: m ?? { evaluated: 0, duplicate: 0, consolidated: 0, related: 0, closed: 0, reopened: 0 },
      }
    })
  }

  /** Clears indexed items and sync cursors (preserving historical dedup metrics) so a fresh backfill can run. */
  reset(source?: string, repo?: string): void {
    if (this.closed) return
    this.db.exec('BEGIN')
    try {
      if (source && repo) {
        const ids = this.db.prepare('SELECT rowid FROM corpus_item WHERE source = ? AND repo = ?').all(source, repo) as { rowid: number }[]
        const delFts = this.db.prepare('DELETE FROM corpus_fts WHERE rowid = ?')
        for (const r of ids) delFts.run(r.rowid)
        this.db.prepare('DELETE FROM corpus_item WHERE source = ? AND repo = ?').run(source, repo)
        this.db.prepare('DELETE FROM corpus_signal WHERE source = ? AND repo = ?').run(source, repo)
        this.db.prepare('DELETE FROM corpus_sync WHERE source = ? AND repo = ?').run(source, repo)
      } else if (source) {
        const ids = this.db.prepare('SELECT rowid FROM corpus_item WHERE source = ?').all(source) as { rowid: number }[]
        const delFts = this.db.prepare('DELETE FROM corpus_fts WHERE rowid = ?')
        for (const r of ids) delFts.run(r.rowid)
        this.db.prepare('DELETE FROM corpus_item WHERE source = ?').run(source)
        this.db.prepare('DELETE FROM corpus_signal WHERE source = ?').run(source)
        this.db.prepare('DELETE FROM corpus_sync WHERE source = ?').run(source)
      } else {
        this.db.exec('DELETE FROM corpus_item; DELETE FROM corpus_fts; DELETE FROM corpus_signal; DELETE FROM corpus_sync;')
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
