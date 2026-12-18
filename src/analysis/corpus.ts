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

export type TrustTier = 'maintainer' | 'trusted' | 'regular' | 'newcomer' | 'restricted'

export interface DeveloperProfileRecord {
  source: string
  repo: string
  login: string
  trustTier: TrustTier
  score: number
  issuesOpened: number
  prsOpened: number
  prsMerged: number
  duplicates: number
  spamHits: number
  injectionHits: number
  checkFailures: number
  windowStartAt: string | null
  windowCount: number
  burstStartAt: string | null
  burstCount: number
  lastSeenAt: string | null
  updatedAt: string
}

export interface PipelineEventInput {
  source: string
  repo: string
  plugin: string
  kind: 'issue' | 'pull'
  number: number
  outcome: string
  blocked: boolean
  savedWork?: boolean
  detail?: string
}

export interface StaleStateRecord {
  source: string
  repo: string
  kind: 'issue' | 'pull'
  number: number
  warnedAt: string | null
  closedAt: string | null
  updatedAt: string
}

export interface ConflictingPullMatch {
  item: CorpusItem
  sharedPaths: string[]
}

export interface CommunityInsightsReport {
  generatedAt: string
  windowDays: number
  summary: {
    indexedItems: number
    openIssues: number
    openPulls: number
    recentItems: number
    totalEvents: number
    blockedEvents: number
    savedDownstreamRuns: number
    dedupReopenRate: number
  }
  byPlugin: {
    plugin: string
    total: number
    blocked: number
    savedWork: number
    outcomes: Record<string, number>
  }[]
  hotPaths: { path: string; count: number }[]
  profiles: DeveloperProfileRecord[]
  repositories: CorpusStatusEntry[]
  weeklyHighlights: string[]
}

interface StoredRow {
  rowid: number
  number: number
  kind: 'issue' | 'pull'
  state: 'open' | 'closed' | 'merged'
  title: string
  body: string
  author: string
  original_author?: string | null
  labels_json: string
  assignees_json?: string | null
  paths_json: string
  created_at?: string | null
  updated_at: string | null
  head_ref?: string | null
  base_ref?: string | null
  head_sha?: string | null
  url: string | null
}

const RRF_K = 60
const CORPUS_SCHEMA_VERSION = 6

/** Extracts display-only original author from Twin Studio provenance markers (`twin-provenance:v1`) before `cleanSummary` strips HTML comments. */
function extractProvenanceOriginalAuthor(body: string | null | undefined): string | undefined {
  if (!body) return undefined
  const m = /<!--\s*twin-provenance(?::v\d+)?\s+([\s\S]*?)-->/i.exec(body)
  if (m?.[1]) {
    const block = m[1].trim()
    try {
      const parsed = JSON.parse(block) as { originalAuthor?: unknown; original_author?: unknown }
      const raw = typeof parsed?.originalAuthor === 'string'
        ? parsed.originalAuthor
        : (typeof parsed?.original_author === 'string' ? parsed.original_author : '')
      const cleaned = raw.trim().replace(/^@/, '')
      if (cleaned) return cleaned
    } catch {
      const attr = /\boriginal_author=([^\s;"'<>]+)/i.exec(block) ?? /\boriginalAuthor["']?\s*[:=]\s*["']?([^\s",;'<>}]+)/i.exec(block)
      const cleaned = attr?.[1]?.trim().replace(/^@/, '')
      if (cleaned) return cleaned
    }
  }
  const banner = /Original Author:\s*`?@([A-Za-z0-9][A-Za-z0-9._-]{0,63})`?/i.exec(body)
  return banner?.[1]?.trim() || undefined
}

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
  let assignees: string[] = []
  let paths: string[] = []
  try { labels = JSON.parse(row.labels_json) } catch { labels = [] }
  try { assignees = row.assignees_json ? JSON.parse(row.assignees_json) : [] } catch { assignees = [] }
  try { paths = JSON.parse(row.paths_json) } catch { paths = [] }
  return {
    number: row.number,
    pull: row.kind === 'pull',
    title: row.title,
    body: row.body,
    state: row.state,
    author: row.author,
    ...(row.original_author ? { originalAuthor: row.original_author } : {}),
    labels,
    assignees,
    ...(paths.length ? { changedPaths: paths } : {}),
    ...(row.created_at ? { createdAt: row.created_at } : {}),
    ...(row.updated_at ? { updatedAt: row.updated_at } : {}),
    ...(row.head_ref ? { headRef: row.head_ref } : {}),
    ...(row.base_ref ? { baseRef: row.base_ref } : {}),
    ...(row.head_sha ? { headSha: row.head_sha } : {}),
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
        original_author TEXT,
        labels_json TEXT NOT NULL,
        assignees_json TEXT NOT NULL DEFAULT '[]',
        paths_json TEXT NOT NULL,
        created_at TEXT,
        updated_at TEXT,
        head_ref TEXT,
        base_ref TEXT,
        head_sha TEXT,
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

      CREATE TABLE IF NOT EXISTS developer_profile (
        source TEXT NOT NULL,
        repo TEXT NOT NULL,
        login TEXT NOT NULL,
        trust_tier TEXT NOT NULL DEFAULT 'newcomer',
        score INTEGER NOT NULL DEFAULT 50,
        issues_opened INTEGER NOT NULL DEFAULT 0,
        prs_opened INTEGER NOT NULL DEFAULT 0,
        prs_merged INTEGER NOT NULL DEFAULT 0,
        duplicates INTEGER NOT NULL DEFAULT 0,
        spam_hits INTEGER NOT NULL DEFAULT 0,
        injection_hits INTEGER NOT NULL DEFAULT 0,
        check_failures INTEGER NOT NULL DEFAULT 0,
        window_start_at TEXT,
        window_count INTEGER NOT NULL DEFAULT 0,
        burst_start_at TEXT,
        burst_count INTEGER NOT NULL DEFAULT 0,
        last_seen_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (source, repo, login)
      );

      CREATE TABLE IF NOT EXISTS pipeline_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        repo TEXT NOT NULL,
        plugin TEXT NOT NULL,
        kind TEXT NOT NULL,
        number INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        blocked INTEGER NOT NULL DEFAULT 0,
        saved_work INTEGER NOT NULL DEFAULT 0,
        detail TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pipeline_event_time ON pipeline_event (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pipeline_event_plugin ON pipeline_event (plugin, created_at DESC);

      CREATE TABLE IF NOT EXISTS stale_state (
        source TEXT NOT NULL,
        repo TEXT NOT NULL,
        kind TEXT NOT NULL,
        number INTEGER NOT NULL,
        warned_at TEXT,
        closed_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (source, repo, kind, number)
      );

      CREATE TABLE IF NOT EXISTS plugin_cache (
        source TEXT NOT NULL,
        repo TEXT NOT NULL,
        plugin TEXT NOT NULL,
        kind TEXT NOT NULL,
        number INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        result_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (source, repo, plugin, kind, number)
      );
    `)

    const existingCols = new Set(
      (this.db.prepare('PRAGMA table_info(corpus_item)').all() as { name: string }[]).map(c => c.name),
    )
    const addCol = (name: string, ddl: string) => {
      if (!existingCols.has(name)) this.db.exec(`ALTER TABLE corpus_item ADD COLUMN ${name} ${ddl}`)
    }
    addCol('original_author', 'TEXT')
    addCol('assignees_json', "TEXT NOT NULL DEFAULT '[]'")
    addCol('created_at', 'TEXT')
    addCol('head_ref', 'TEXT')
    addCol('base_ref', 'TEXT')
    addCol('head_sha', 'TEXT')

    const currentVersion = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    if (currentVersion < 2) {
      this.migrateToV2()
    }
    if (currentVersion < CORPUS_SCHEMA_VERSION) {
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
      'SELECT rowid, paths_json, assignees_json FROM corpus_item WHERE source = ? AND repo = ? AND kind = ? AND number = ?',
    )
    const upsertItem = this.db.prepare(`
      INSERT INTO corpus_item (source, repo, kind, number, state, title, body, author, original_author, labels_json, assignees_json, paths_json, created_at, updated_at, head_ref, base_ref, head_sha, url, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, repo, kind, number) DO UPDATE SET
        state = excluded.state,
        title = excluded.title,
        body = excluded.body,
        author = excluded.author,
        original_author = COALESCE(excluded.original_author, corpus_item.original_author),
        labels_json = excluded.labels_json,
        assignees_json = excluded.assignees_json,
        paths_json = excluded.paths_json,
        created_at = COALESCE(excluded.created_at, corpus_item.created_at),
        updated_at = COALESCE(excluded.updated_at, corpus_item.updated_at),
        head_ref = COALESCE(excluded.head_ref, corpus_item.head_ref),
        base_ref = COALESCE(excluded.base_ref, corpus_item.base_ref),
        head_sha = COALESCE(excluded.head_sha, corpus_item.head_sha),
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
        const existing = selectExisting.get(source, repo, kind, item.number) as { rowid: number; paths_json: string; assignees_json?: string | null } | undefined
        let paths = item.changedPaths ?? []
        if (!paths.length && existing?.paths_json) {
          try { paths = JSON.parse(existing.paths_json) } catch { paths = [] }
        }
        let assignees: string[]
        if (item.assignees !== undefined) {
          assignees = [...new Set(item.assignees.map(a => a.trim()).filter(Boolean))]
        } else if (existing?.assignees_json) {
          try { assignees = JSON.parse(existing.assignees_json) } catch { assignees = [] }
        } else {
          assignees = []
        }
        const originalAuthor = item.originalAuthor?.trim() || extractProvenanceOriginalAuthor(item.body) || null
        const cleanedBody = cleanSummary(item.body, 4000)
        const createdUtc = toUtcIso(item.createdAt)
        const updatedUtc = toUtcIso(item.updatedAt)
        const result = upsertItem.run(
          source, repo, kind, item.number, item.state, item.title, cleanedBody,
          item.author, originalAuthor, JSON.stringify(item.labels ?? []), JSON.stringify(assignees), JSON.stringify(paths),
          createdUtc, updatedUtc, item.headRef ?? null, item.baseRef ?? null, item.headSha ?? null, item.url ?? null, now,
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

  /**
   * Immediately patches an existing corpus item's `labels`, `title`, and/or `state` (write-through cache update
   * after approved draft delivery, live platform refreshes, or governance mutations so contributor/maintainer views never lag behind).
   */
  patchItemMeta(
    source: string,
    repo: string,
    pull: boolean,
    number: number,
    patch: {
      readonly addLabels?: readonly string[]
      readonly removeLabels?: readonly string[]
      readonly replaceLabels?: readonly string[]
      readonly addAssignees?: readonly string[]
      readonly replaceAssignees?: readonly string[]
      readonly title?: string
      readonly state?: 'open' | 'closed' | 'merged'
    },
  ): boolean {
    if (this.closed || !number || number <= 0) return false
    const kind = pull ? 'pull' : 'issue'
    const row = this.db.prepare(
      'SELECT rowid, number, kind, state, title, body, author, labels_json, assignees_json, paths_json, created_at, updated_at, head_ref, base_ref, head_sha, url FROM corpus_item WHERE source = ? AND repo = ? AND kind = ? AND number = ?',
    ).get(source, repo, kind, number) as StoredRow | undefined
    if (!row) return false
    const item = rowToItem(row)
    let nextLabels: string[]
    if (patch.replaceLabels !== undefined) {
      nextLabels = [...new Set(patch.replaceLabels.map(l => l.trim()).filter(Boolean))]
    } else {
      const removeSet = new Set((patch.removeLabels ?? []).map(l => l.trim().toLowerCase()).filter(Boolean))
      nextLabels = item.labels.filter(l => !removeSet.has(l.trim().toLowerCase()))
      const existingLower = new Set(nextLabels.map(l => l.trim().toLowerCase()))
      for (const rawAdd of patch.addLabels ?? []) {
        const clean = rawAdd.trim()
        if (clean && !existingLower.has(clean.toLowerCase())) {
          existingLower.add(clean.toLowerCase())
          nextLabels.push(clean)
        }
      }
    }
    const prevAssignees = item.assignees ?? []
    let nextAssignees = prevAssignees
    if (patch.replaceAssignees !== undefined) {
      nextAssignees = [...new Set(patch.replaceAssignees.map(a => a.trim()).filter(Boolean))]
    } else if (patch.addAssignees?.length) {
      const seen = new Set(prevAssignees.map(a => a.toLowerCase()))
      nextAssignees = [...prevAssignees]
      for (const rawAdd of patch.addAssignees) {
        const clean = rawAdd.trim()
        if (clean && !seen.has(clean.toLowerCase())) {
          seen.add(clean.toLowerCase())
          nextAssignees.push(clean)
        }
      }
    }
    const nextTitle = typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim() : item.title
    const nextState = patch.state ?? item.state
    const sameLabels = nextLabels.length === item.labels.length && nextLabels.every((l, idx) => l === item.labels[idx])
    const sameAssignees = nextAssignees.length === prevAssignees.length && nextAssignees.every((a, idx) => a === prevAssignees[idx])
    if (nextState === item.state && nextTitle === item.title && sameLabels && sameAssignees) {
      return false
    }
    this.upsert(source, repo, [{
      ...item,
      title: nextTitle,
      labels: nextLabels,
      assignees: nextAssignees,
      state: nextState,
      updatedAt: new Date().toISOString(),
    }])
    return true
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

  /** Exact target lookup includes terminal items; absence is distinct from no observations. */
  getItem(source: string, repo: string, pull: boolean, number: number): CorpusItem | undefined {
    if (this.closed) return undefined
    const row = this.db.prepare('SELECT * FROM corpus_item WHERE source = ? AND repo = ? AND kind = ? AND number = ?')
      .get(source, repo, pull ? 'pull' : 'issue', number) as Omit<StoredRow, 'rowid'> | undefined
    return row ? rowToItem(row) : undefined
  }

  listPipelineEventsForTarget(source: string, repo: string, kind: 'issue' | 'pull', number: number, limit = 100) {
    if (this.closed) return { events: [], truncated: false }
    const bounded = Number.isFinite(limit) ? Math.max(1, Math.min(1000, Math.floor(limit))) : 100
    const rows = this.db.prepare('SELECT * FROM pipeline_event WHERE source = ? AND repo = ? AND kind = ? AND number = ? ORDER BY created_at ASC, id ASC LIMIT ?')
      .all(source, repo, kind, number, bounded + 1) as { id: number; plugin: string; outcome: string; blocked: number; saved_work: number; detail: string; created_at: string }[]
    return { events: rows.slice(0, bounded).map(r => ({ id: r.id, plugin: r.plugin, outcome: r.outcome,
      blocked: Boolean(r.blocked), savedWork: Boolean(r.saved_work), detail: r.detail, createdAt: r.created_at })), truncated: rows.length > bounded }
  }

  listPluginCachesForTarget(source: string, repo: string, kind: 'issue' | 'pull', number: number) {
    if (this.closed) return []
    const rows = this.db.prepare('SELECT * FROM plugin_cache WHERE source = ? AND repo = ? AND kind = ? AND number = ? ORDER BY plugin ASC')
      .all(source, repo, kind, number) as { plugin: string; fingerprint: string; result_json: string; updated_at: string }[]
    return rows.flatMap(r => {
      try { return [{ plugin: r.plugin, fingerprint: r.fingerprint, result: JSON.parse(r.result_json) as unknown, updatedAt: r.updated_at }] }
      catch { return [] }
    })
  }

  /** Lists all currently open Issues and/or PRs in a repository for lifecycle sweeps and conflict detection. */
  /** Scope rate checks to one repository and author, independent of stale sweep pagination. */
  intakeHistory(source: string, repo: string, author: string, kind: 'issue' | 'pull', number: number, since: string) {
    return this.db.prepare(
      "SELECT title, body, state, updated_at FROM corpus_item WHERE source = ? AND repo = ? AND author = ? COLLATE NOCASE AND NOT (kind = ? AND number = ?) AND (state = 'open' OR updated_at >= ?)",
    ).all(source, repo, author, kind, number, since) as { title: string; body: string; state: string; updated_at: string | null }[]
  }

  listOpen(source: string, repo: string, kind?: 'issue' | 'pull', limit = 500): CorpusItem[] {
    if (this.closed) return []
    const cols = 'number, kind, state, title, body, author, original_author, labels_json, assignees_json, paths_json, created_at, updated_at, head_ref, base_ref, head_sha, url'
    const rows = kind
      ? this.db.prepare(
        `SELECT ${cols} FROM corpus_item WHERE source = ? AND repo = ? AND kind = ? AND state = 'open' ORDER BY COALESCE(updated_at, '') ASC, number ASC LIMIT ?`,
      ).all(source, repo, kind, limit) as Omit<StoredRow, 'rowid'>[]
      : this.db.prepare(
        `SELECT ${cols} FROM corpus_item WHERE source = ? AND repo = ? AND state = 'open' ORDER BY COALESCE(updated_at, '') ASC, number ASC LIMIT ?`,
      ).all(source, repo, limit) as Omit<StoredRow, 'rowid'>[]
    return rows.map(rowToItem)
  }

  /** Lists the most recently updated Issues & PRs (open + closed/merged) directly from local SQLite without remote API calls. */
  listRecent(source: string, repo: string, limit = 60, includeClosed = true): CorpusItem[] {
    if (this.closed) return []
    const bounded = Number.isFinite(limit) ? Math.max(1, Math.min(300, Math.floor(limit))) : 60
    const cols = 'number, kind, state, title, body, author, original_author, labels_json, assignees_json, paths_json, created_at, updated_at, head_ref, base_ref, head_sha, url'
    const sql = includeClosed
      ? `SELECT ${cols} FROM corpus_item WHERE source = ? AND repo = ? ORDER BY COALESCE(updated_at, '') DESC, number DESC LIMIT ?`
      : `SELECT ${cols} FROM corpus_item WHERE source = ? AND repo = ? AND state = 'open' ORDER BY COALESCE(updated_at, '') DESC, number DESC LIMIT ?`
    const rows = this.db.prepare(sql).all(source, repo, bounded) as Omit<StoredRow, 'rowid'>[]
    return rows.map(rowToItem)
  }

  /** Finds other open PRs whose cached `changedPaths` overlap with `paths` (for concurrent PR conflict warning). */
  findConflictingPulls(source: string, repo: string, excludeNumber: number, paths: readonly string[], limit = 5): ConflictingPullMatch[] {
    if (this.closed || !paths.length) return []
    const normalized = [...new Set(paths.map(p => p.toLowerCase()))].slice(0, 40)
    const hitPaths = new Map<number, Set<string>>()
    const querySig = this.db.prepare(
      "SELECT number FROM corpus_signal WHERE source = ? AND repo = ? AND kind = 'pull' AND sig_type = 'path' AND sig_value = ? LIMIT 25",
    )
    for (const p of normalized) {
      const rows = querySig.all(source, repo, p) as { number: number }[]
      for (const r of rows) {
        if (r.number === excludeNumber) continue
        let set = hitPaths.get(r.number)
        if (!set) { set = new Set(); hitPaths.set(r.number, set) }
        set.add(p)
      }
    }
    if (!hitPaths.size) return []
    const selectPull = this.db.prepare(
      "SELECT number, kind, state, title, body, author, labels_json, paths_json, updated_at, url FROM corpus_item WHERE source = ? AND repo = ? AND kind = 'pull' AND number = ? AND state = 'open'",
    )
    const matches: ConflictingPullMatch[] = []
    for (const [num, shared] of [...hitPaths.entries()].sort((a, b) => b[1].size - a[1].size || b[0] - a[0])) {
      const row = selectPull.get(source, repo, num) as Omit<StoredRow, 'rowid'> | undefined
      if (!row) continue
      matches.push({ item: rowToItem(row), sharedPaths: [...shared] })
      if (matches.length >= limit) break
    }
    return matches
  }

  /** Finds recent merged PRs touching any of `paths` (for Bug root-cause context hints). */
  recentMergedByPaths(source: string, repo: string, paths: readonly string[], limit = 5): CorpusItem[] {
    if (this.closed || !paths.length) return []
    const normalized = [...new Set(paths.map(p => p.toLowerCase()))].slice(0, 20)
    const nums = new Set<number>()
    const querySig = this.db.prepare(
      "SELECT number FROM corpus_signal WHERE source = ? AND repo = ? AND kind = 'pull' AND sig_type = 'path' AND sig_value = ? LIMIT 20",
    )
    for (const p of normalized) {
      const rows = querySig.all(source, repo, p) as { number: number }[]
      for (const r of rows) nums.add(r.number)
    }
    if (!nums.size) return []
    const selectPull = this.db.prepare(
      "SELECT number, kind, state, title, body, author, labels_json, paths_json, updated_at, url FROM corpus_item WHERE source = ? AND repo = ? AND kind = 'pull' AND number = ? AND state = 'merged'",
    )
    const found: CorpusItem[] = []
    for (const num of nums) {
      const row = selectPull.get(source, repo, num) as Omit<StoredRow, 'rowid'> | undefined
      if (row) found.push(rowToItem(row))
    }
    return found.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || b.number - a.number).slice(0, limit)
  }

  /** Searches historical resolved (closed/merged) items for knowledge-base auto-response. */
  /**
   * Retrieves genuinely resolved historical items (prior resolved Issues or merged PRs) as references for
   * `issue-verify` and `auto-responder`. Strictly excludes:
   * - non-merged closed PRs (rejected/abandoned PRs are not fixes),
   * - items closed due to duplicate/flood/invalid/stale/check-failed/quarantine (closed without fixing),
   * - newer Issues (`number > target.number`) opened *after* the current Issue (e.g. a later duplicate child
   *   like #244 must never be treated as a historical resolution or root-cause reference for #243).
   */
  searchResolved(source: string, repo: string, target: CorpusItem, limit = 5): ScoredCandidate[] {
    const NON_RESOLUTION_LABELS = new Set([
      'duplicate',
      'rate-limited',
      'needs-human-review',
      'invalid',
      'wontfix',
      'out-of-scope',
      'stale',
      'issue-check-failed',
      'pr-check-failed',
      'spam',
    ])
    return this.searchHybrid(source, repo, target, { topK: Math.max(12, limit * 3), minScore: 0.14 })
      .filter(c => {
        if (c.item.state === 'open') return false
        if (c.item.pull && c.item.state !== 'merged') return false
        if (c.item.labels.some(l => NON_RESOLUTION_LABELS.has(l.trim().toLowerCase()))) return false
        if (!c.item.pull && !target.pull && target.number > 0 && c.item.number > target.number) return false
        return true
      })
      .slice(0, limit)
  }

  /** Reads one developer profile, or undefined when not yet recorded. */
  getDeveloperProfile(source: string, repo: string, login: string): DeveloperProfileRecord | undefined {
    if (this.closed) return undefined
    const row = this.db.prepare(
      'SELECT * FROM developer_profile WHERE source = ? AND repo = ? AND lower(login) = lower(?)',
    ).get(source, repo, login) as Record<string, unknown> | undefined
    if (!row) return undefined
    return {
      source: String(row.source),
      repo: String(row.repo),
      login: String(row.login),
      trustTier: row.trust_tier as TrustTier,
      score: Number(row.score),
      issuesOpened: Number(row.issues_opened),
      prsOpened: Number(row.prs_opened),
      prsMerged: Number(row.prs_merged),
      duplicates: Number(row.duplicates),
      spamHits: Number(row.spam_hits),
      injectionHits: Number(row.injection_hits),
      checkFailures: Number(row.check_failures),
      windowStartAt: row.window_start_at ? String(row.window_start_at) : null,
      windowCount: Number(row.window_count),
      burstStartAt: row.burst_start_at ? String(row.burst_start_at) : null,
      burstCount: Number(row.burst_count),
      lastSeenAt: row.last_seen_at ? String(row.last_seen_at) : null,
      updatedAt: String(row.updated_at),
    }
  }

  /** Persists an updated developer profile. */
  upsertDeveloperProfile(p: DeveloperProfileRecord): void {
    if (this.closed) return
    this.db.prepare(`
      INSERT INTO developer_profile (
        source, repo, login, trust_tier, score, issues_opened, prs_opened, prs_merged,
        duplicates, spam_hits, injection_hits, check_failures,
        window_start_at, window_count, burst_start_at, burst_count, last_seen_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, repo, login) DO UPDATE SET
        trust_tier = excluded.trust_tier,
        score = excluded.score,
        issues_opened = excluded.issues_opened,
        prs_opened = excluded.prs_opened,
        prs_merged = excluded.prs_merged,
        duplicates = excluded.duplicates,
        spam_hits = excluded.spam_hits,
        injection_hits = excluded.injection_hits,
        check_failures = excluded.check_failures,
        window_start_at = excluded.window_start_at,
        window_count = excluded.window_count,
        burst_start_at = excluded.burst_start_at,
        burst_count = excluded.burst_count,
        last_seen_at = excluded.last_seen_at,
        updated_at = excluded.updated_at
    `).run(
      p.source, p.repo, p.login.toLowerCase(), p.trustTier, p.score,
      p.issuesOpened, p.prsOpened, p.prsMerged, p.duplicates, p.spamHits, p.injectionHits, p.checkFailures,
      p.windowStartAt, p.windowCount, p.burstStartAt, p.burstCount, p.lastSeenAt, p.updatedAt,
    )
  }

  /** Lists developer profiles ordered by risk / activity for the governance dashboard. */
  listDeveloperProfiles(limit = 30): DeveloperProfileRecord[] {
    if (this.closed) return []
    const rows = this.db.prepare(
      'SELECT * FROM developer_profile ORDER BY updated_at DESC, score ASC LIMIT ?',
    ).all(limit) as Record<string, unknown>[]
    return rows.map(row => ({
      source: String(row.source),
      repo: String(row.repo),
      login: String(row.login),
      trustTier: row.trust_tier as TrustTier,
      score: Number(row.score),
      issuesOpened: Number(row.issues_opened),
      prsOpened: Number(row.prs_opened),
      prsMerged: Number(row.prs_merged),
      duplicates: Number(row.duplicates),
      spamHits: Number(row.spam_hits),
      injectionHits: Number(row.injection_hits),
      checkFailures: Number(row.check_failures),
      windowStartAt: row.window_start_at ? String(row.window_start_at) : null,
      windowCount: Number(row.window_count),
      burstStartAt: row.burst_start_at ? String(row.burst_start_at) : null,
      burstCount: Number(row.burst_count),
      lastSeenAt: row.last_seen_at ? String(row.last_seen_at) : null,
      updatedAt: String(row.updated_at),
    }))
  }

  /** Records one pipeline governance event for weekly community reports and ROI observability. */
  recordEvent(input: PipelineEventInput): void {
    if (this.closed) return
    this.db.prepare(`
      INSERT INTO pipeline_event (source, repo, plugin, kind, number, outcome, blocked, saved_work, detail, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.source, input.repo, input.plugin, input.kind, input.number, input.outcome,
      input.blocked ? 1 : 0, input.savedWork ? 1 : 0, (input.detail ?? '').slice(0, 300), new Date().toISOString(),
    )
  }

  /** Reads a persisted content-fingerprint cache entry for a governance plugin. */
  getPluginCache<T>(source: string, repo: string, plugin: string, kind: 'issue' | 'pull', number: number): { fingerprint: string; result: T } | undefined {
    if (this.closed) return undefined
    const row = this.db.prepare(
      'SELECT fingerprint, result_json FROM plugin_cache WHERE source = ? AND repo = ? AND plugin = ? AND kind = ? AND number = ?',
    ).get(source, repo, plugin, kind, number) as { fingerprint: string; result_json: string } | undefined
    if (!row) return undefined
    try { return { fingerprint: row.fingerprint, result: JSON.parse(row.result_json) as T } }
    catch { return undefined }
  }

  /** Persists a content-fingerprint cache entry for a governance plugin so polling rounds never double-count unchanged items. */
  setPluginCache(source: string, repo: string, plugin: string, kind: 'issue' | 'pull', number: number, fingerprint: string, result: unknown): void {
    if (this.closed) return
    this.db.prepare(`
      INSERT INTO plugin_cache (source, repo, plugin, kind, number, fingerprint, result_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, repo, plugin, kind, number) DO UPDATE SET
        fingerprint = excluded.fingerprint,
        result_json = excluded.result_json,
        updated_at = excluded.updated_at
    `).run(source, repo, plugin, kind, number, fingerprint, JSON.stringify(result), new Date().toISOString())
  }

  getStaleState(source: string, repo: string, kind: 'issue' | 'pull', number: number): StaleStateRecord | undefined {
    if (this.closed) return undefined
    const row = this.db.prepare(
      'SELECT source, repo, kind, number, warned_at, closed_at, updated_at FROM stale_state WHERE source = ? AND repo = ? AND kind = ? AND number = ?',
    ).get(source, repo, kind, number) as Record<string, unknown> | undefined
    if (!row) return undefined
    return {
      source: String(row.source),
      repo: String(row.repo),
      kind: row.kind as 'issue' | 'pull',
      number: Number(row.number),
      warnedAt: row.warned_at ? String(row.warned_at) : null,
      closedAt: row.closed_at ? String(row.closed_at) : null,
      updatedAt: String(row.updated_at),
    }
  }

  setStaleState(source: string, repo: string, kind: 'issue' | 'pull', number: number, patch: { warnedAt?: string | null; closedAt?: string | null }): void {
    if (this.closed) return
    const existing = this.getStaleState(source, repo, kind, number)
    const warnedAt = patch.warnedAt !== undefined ? patch.warnedAt : (existing?.warnedAt ?? null)
    const closedAt = patch.closedAt !== undefined ? patch.closedAt : (existing?.closedAt ?? null)
    this.db.prepare(`
      INSERT INTO stale_state (source, repo, kind, number, warned_at, closed_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, repo, kind, number) DO UPDATE SET
        warned_at = excluded.warned_at,
        closed_at = excluded.closed_at,
        updated_at = excluded.updated_at
    `).run(source, repo, kind, number, warnedAt, closedAt, new Date().toISOString())
  }

  /** Aggregates the weekly community operations report, end-to-end ROI metrics, hot paths, and developer profiles. */
  communityInsights(days = 7): CommunityInsightsReport {
    const windowDays = Math.min(90, Math.max(1, Math.round(days)))
    const sinceIso = new Date(Date.now() - windowDays * 86_400_000).toISOString()
    const repositories = this.status()
    const profiles = this.listDeveloperProfiles(30)
    if (this.closed) {
      return {
        generatedAt: new Date().toISOString(),
        windowDays,
        summary: { indexedItems: 0, openIssues: 0, openPulls: 0, recentItems: 0, totalEvents: 0, blockedEvents: 0, savedDownstreamRuns: 0, dedupReopenRate: 0 },
        byPlugin: [], hotPaths: [], profiles: [], repositories: [], weeklyHighlights: [],
      }
    }

    const indexedItems = (this.db.prepare('SELECT COUNT(*) as c FROM corpus_item').get() as { c: number }).c
    const openIssues = (this.db.prepare("SELECT COUNT(*) as c FROM corpus_item WHERE kind = 'issue' AND state = 'open'").get() as { c: number }).c
    const openPulls = (this.db.prepare("SELECT COUNT(*) as c FROM corpus_item WHERE kind = 'pull' AND state = 'open'").get() as { c: number }).c
    const recentItems = (this.db.prepare('SELECT COUNT(*) as c FROM corpus_item WHERE updated_at >= ?').get(sinceIso) as { c: number }).c

    const eventRows = this.db.prepare(
      'SELECT plugin, outcome, blocked, saved_work FROM pipeline_event WHERE created_at >= ?',
    ).all(sinceIso) as { plugin: string; outcome: string; blocked: number; saved_work: number }[]

    const pluginMap = new Map<string, { plugin: string; total: number; blocked: number; savedWork: number; outcomes: Record<string, number> }>()
    let blockedEvents = 0
    let savedDownstreamRuns = 0
    for (const ev of eventRows) {
      let bucket = pluginMap.get(ev.plugin)
      if (!bucket) {
        bucket = { plugin: ev.plugin, total: 0, blocked: 0, savedWork: 0, outcomes: {} }
        pluginMap.set(ev.plugin, bucket)
      }
      bucket.total += 1
      if (ev.blocked) { bucket.blocked += 1; blockedEvents += 1 }
      if (ev.saved_work) { bucket.savedWork += 1; savedDownstreamRuns += 1 }
      bucket.outcomes[ev.outcome] = (bucket.outcomes[ev.outcome] ?? 0) + 1
    }

    const hotPaths = this.db.prepare(`
      SELECT sig_value as path, COUNT(*) as count
      FROM corpus_signal
      WHERE sig_type = 'path'
      GROUP BY sig_value
      ORDER BY count DESC
      LIMIT 10
    `).all() as { path: string; count: number }[]

    let totalClosed = 0
    let totalReopened = 0
    for (const r of repositories) {
      totalClosed += r.metrics.closed
      totalReopened += r.metrics.reopened
    }
    const dedupReopenRate = totalClosed > 0 ? Number((totalReopened / totalClosed).toFixed(4)) : 0

    const weeklyHighlights: string[] = [
      `近 ${windowDays} 天活跃 Issue/PR ${recentItems} 条（当前累计索引 ${indexedItems} 条，待处理 Open Issue ${openIssues} 条、Open PR ${openPulls} 条）。`,
      `全链路治理插件共执行 ${eventRows.length} 次检查，前置拦截 ${blockedEvents} 次，直接节省下游高成本评审/检查/CI 算力 ${savedDownstreamRuns} 次。`,
    ]
    if (totalClosed > 0) {
      weeklyHighlights.push(`查重自动关闭 ${totalClosed} 单，人工重开率 ${(dedupReopenRate * 100).toFixed(1)}%（${totalReopened}/${totalClosed}）。`)
    }
    if (hotPaths.length) {
      weeklyHighlights.push(`高频变更/讨论热点路径：${hotPaths.slice(0, 3).map(h => `${h.path} (${h.count})`).join('、')}。`)
    }

    return {
      generatedAt: new Date().toISOString(),
      windowDays,
      summary: {
        indexedItems, openIssues, openPulls, recentItems,
        totalEvents: eventRows.length, blockedEvents, savedDownstreamRuns, dedupReopenRate,
      },
      byPlugin: [...pluginMap.values()].sort((a, b) => b.total - a.total),
      hotPaths,
      profiles,
      repositories,
      weeklyHighlights,
    }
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

  /** Removes a single deleted/ghost item from `corpus_item`, `corpus_fts`, and `corpus_signal`. */
  deleteItem(source: string, repo: string, pull: boolean, number: number): void {
    if (this.closed) return
    const kind = pull ? 'pull' : 'issue'
    this.db.exec('BEGIN')
    try {
      const rows = this.db.prepare('SELECT rowid FROM corpus_item WHERE source = ? AND repo = ? AND kind = ? AND number = ?').all(source, repo, kind, number) as { rowid: number }[]
      const delFts = this.db.prepare('DELETE FROM corpus_fts WHERE rowid = ?')
      for (const r of rows) delFts.run(r.rowid)
      this.db.prepare('DELETE FROM corpus_item WHERE source = ? AND repo = ? AND kind = ? AND number = ?').run(source, repo, kind, number)
      this.db.prepare('DELETE FROM corpus_signal WHERE source = ? AND repo = ? AND kind = ? AND number = ?').run(source, repo, kind, number)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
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
