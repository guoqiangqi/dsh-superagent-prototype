import type { DatabaseSync } from 'node:sqlite'

export interface DeliveryProfileFact {
  readonly kind: 'delivery_profile_feedback'
  readonly receiptId: string
  readonly repository: string
  readonly source?: string
  readonly prNumber: number
  readonly headSha?: string
  readonly mergedSha?: string
  readonly npuVerification?: string
  readonly profileFeedbackDelta: {
    readonly authorLogin: string
    readonly reviewerLogins: readonly string[]
    readonly outcome: 'merged' | 'closed_rejected'
  }
}

export interface DeliveryProfile {
  readonly login: string
  readonly merged: number
  readonly closedUnmerged: number
  /** Terminal PR decisions handled, not proof of a code review or current capacity. */
  readonly handled: number
}

function identity(platform: string, value: string): string {
  return platform === 'github' ? value.trim().toLowerCase() : value.trim()
}

/**
 * One confirmed terminal outcome per platform/repository/PR. This compact projection
 * outlives audit retention. It never writes back into the external profile snapshots.
 */
export class DeliveryProfiles {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS policy_profile_feed (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, receipt_id TEXT NOT NULL,
        payload TEXT NOT NULL, UNIQUE(repo, receipt_id)
      );
      CREATE INDEX IF NOT EXISTS idx_profile_feed_page ON policy_profile_feed(repo, seq);
      CREATE TABLE IF NOT EXISTS policy_profile_feed_ack (
        repo TEXT NOT NULL, consumer TEXT NOT NULL, receipt_id TEXT NOT NULL,
        PRIMARY KEY(repo, consumer, receipt_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS policy_profile_pending (
        receipt_id TEXT PRIMARY KEY, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS policy_profile_deliveries (
        platform TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, head TEXT NOT NULL,
        author TEXT NOT NULL, handlers TEXT NOT NULL, outcome TEXT NOT NULL, receipt_id TEXT NOT NULL,
        PRIMARY KEY (platform, repo, pr)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_profile_author ON policy_profile_deliveries(platform, repo, author);
    `)
    // Preserve historical receipts and consumer positions without inheriting audit/notification limits.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='policy_audit_receipts'").get()) {
      db.exec(`
        INSERT OR IGNORE INTO policy_profile_feed(repo,receipt_id,payload)
          SELECT lower(repo_key),receipt_id,payload FROM policy_audit_receipts
          WHERE CASE WHEN json_valid(payload) THEN json_extract(payload,'$.kind')='delivery_profile_feedback'
            AND lower(json_extract(payload,'$.repository'))=lower(repo_key)
            AND json_extract(payload,'$.receiptId')=receipt_id ELSE 0 END ORDER BY seq;
        INSERT OR IGNORE INTO policy_profile_feed(repo,receipt_id,payload)
          SELECT lower(json_extract(payload,'$.repository')),receipt_id,payload FROM policy_profile_pending
          WHERE json_valid(payload);
        INSERT OR IGNORE INTO policy_profile_feed(repo,receipt_id,payload)
          SELECT lower(repo),receipt_id,json_object('kind','delivery_profile_feedback','receiptId',receipt_id,
            'repository',repo,'source',platform,'prNumber',pr,'headSha',head,
            'profileFeedbackDelta',json_object('authorLogin',author,'reviewerLogins',json(handlers),'outcome',outcome))
          FROM policy_profile_deliveries;
        INSERT OR IGNORE INTO policy_profile_feed_ack(repo,consumer,receipt_id)
          SELECT f.repo,substr(n.actor_login,length('profile-consumer:')+1),f.receipt_id
          FROM policy_notification_acks n JOIN policy_profile_feed f ON f.repo=n.repo_key AND f.receipt_id=n.notification_id
          WHERE n.actor_login LIKE 'profile-consumer:%';
      `)
    }
  }

  page(repoKey: string, consumerId: string, onlyUnacked: boolean, limit: number, cursor: number) {
    const repo = repoKey.toLowerCase()
    const consumer = consumerId.toLowerCase()
    const from = `FROM policy_profile_feed f LEFT JOIN policy_profile_feed_ack a
      ON a.repo=f.repo AND a.receipt_id=f.receipt_id AND a.consumer=? WHERE f.repo=?`
    const unackedCount = Number(this.db.prepare('SELECT count(*) AS n ' + from + ' AND a.receipt_id IS NULL').get(consumer, repo)?.n)
    const rows = this.db.prepare(`SELECT f.seq,f.receipt_id,f.payload,a.receipt_id AS ack ${from}
      AND f.seq>? ${onlyUnacked ? 'AND a.receipt_id IS NULL' : ''} ORDER BY f.seq LIMIT ?`).all(consumer, repo, cursor, limit + 1)
    const items = rows.slice(0, limit).map(row => ({
      ...JSON.parse(String(row.payload)), receiptId: String(row.receipt_id), acked: row.ack !== null,
    }))
    return { consumerId, unackedCount, items, ...(rows.length > limit ? { nextCursor: Number(rows[limit - 1]!.seq) } : {}) }
  }

  acknowledge(repoKey: string, consumerId: string, ids: readonly string[]): number {
    return Number(this.db.prepare(`INSERT OR IGNORE INTO policy_profile_feed_ack(repo, consumer, receipt_id)
      SELECT repo, ?, receipt_id FROM policy_profile_feed WHERE repo=? AND receipt_id IN (SELECT value FROM json_each(?))`)
      .run(consumerId.toLowerCase(), repoKey.toLowerCase(), JSON.stringify(ids)).changes)
  }

  enqueue(fact: DeliveryProfileFact): void {
    this.db.prepare('INSERT OR IGNORE INTO policy_profile_feed(repo,receipt_id,payload) VALUES (?,?,?)')
      .run(fact.repository.trim().toLowerCase(), fact.receiptId, JSON.stringify(fact))
    this.db.prepare('INSERT OR IGNORE INTO policy_profile_pending(receipt_id, payload) VALUES (?, ?)')
      .run(fact.receiptId, JSON.stringify(fact))
  }

  // A crash after projection and before acknowledgement is harmless: consume is idempotent.
  replay(): { applied: number; pending: number } {
    let applied = 0
    const pending = this.db.prepare('SELECT receipt_id, payload FROM policy_profile_pending ORDER BY rowid LIMIT 64').all()
    for (const row of pending) {
      try {
        if (this.consume(JSON.parse(String(row.payload)))) applied++
        this.db.prepare('DELETE FROM policy_profile_pending WHERE receipt_id=?').run(row.receipt_id!)
      } catch {
        // Rotate failures so the head of the queue never prevents independent PRs from progressing.
        this.db.prepare('UPDATE policy_profile_pending SET rowid=(SELECT MAX(rowid)+1 FROM policy_profile_pending) WHERE receipt_id=?').run(row.receipt_id!)
      }
    }
    return { applied, pending: Number(this.db.prepare('SELECT COUNT(*) AS n FROM policy_profile_pending').get()?.n ?? 0) }
  }

  private consume(fact: DeliveryProfileFact): boolean {
    const { source, repository, prNumber, headSha, profileFeedbackDelta: delta } = fact
    if ((source !== 'github' && source !== 'gitcode') || !repository.trim() || !Number.isSafeInteger(prNumber)
      || prNumber < 1 || !headSha?.trim() || !delta.authorLogin?.trim()
      || !['merged', 'closed_rejected'].includes(delta.outcome)) return false
    const author = identity(source, delta.authorLogin)
    const handlers = [...new Set(delta.reviewerLogins.map(login => identity(source, login)))].filter(h => h && h !== author)
    // A reopened, later merged PR supersedes its closure. A duplicate, stale close or
    // conflicting author cannot increment either actor or overwrite a completed merge.
    return this.db.prepare(`
      INSERT INTO policy_profile_deliveries(platform, repo, pr, head, author, handlers, outcome, receipt_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(platform, repo, pr) DO UPDATE SET head=excluded.head, handlers=excluded.handlers,
        outcome=excluded.outcome, receipt_id=excluded.receipt_id
      WHERE policy_profile_deliveries.outcome='closed_rejected' AND excluded.outcome='merged'
        AND policy_profile_deliveries.author=excluded.author
    `).run(source, identity(source, repository), prNumber, headSha, author, JSON.stringify(handlers), delta.outcome, fact.receiptId).changes === 1
  }

  read(platform: string | undefined, repo: string, logins: readonly string[]): readonly DeliveryProfile[] {
    if ((platform !== 'github' && platform !== 'gitcode') || !repo.trim() || !logins.length) return []
    this.replay()
    const actors = new Map(logins.filter(Boolean).map(login => [identity(platform, login), login]))
    const rows = this.db.prepare(`
      WITH participants AS (
        SELECT author AS login, outcome FROM policy_profile_deliveries WHERE platform=? AND repo=?
        UNION ALL
        SELECT handler.value, 'handled' FROM policy_profile_deliveries d, json_each(d.handlers) handler
          WHERE d.platform=? AND d.repo=?
      )
      SELECT login, SUM(outcome='merged') AS merged, SUM(outcome='closed_rejected') AS closedUnmerged,
        SUM(outcome='handled') AS handled FROM participants
      WHERE login IN (SELECT value FROM json_each(?)) GROUP BY login
    `).all(platform, identity(platform, repo), platform, identity(platform, repo), JSON.stringify([...actors.keys()]))
    return rows.map(row => Object.freeze({
      login: actors.get(String(row.login))!, merged: Number(row.merged),
      closedUnmerged: Number(row.closedUnmerged), handled: Number(row.handled),
    }))
  }
}
