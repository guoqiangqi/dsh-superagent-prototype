/**
 * Incremental Delivery-Feedback Consumer for `dsh-maintainer-triage`.
 *
 * Pulls unacked `delivery_profile_feedback` receipts from SuperAgent (`GET /orchestrator/api/policy/delivery-feedback`),
 * idempotently updates `maintainer_profiles` active workload & recent handled counts in the local SQLite profile store
 * (without fabricating maintainers outside the authoritative roster), and acknowledges consumed receipts.
 */
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const ENSURE_AUX_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS sync_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS delivery_feedback_applied (
  receipt_id TEXT PRIMARY KEY,
  repository TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
`

/**
 * Applies a batch of `delivery_profile_feedback` receipts into a `dsh-maintainer-triage` SQLite database.
 * Strictly idempotent by `receiptId`. Only updates existing authoritative `maintainer_profiles` rows.
 */
export function applyDeliveryFeedbackToTriageStore(storePath, feedbackItems, nowIso = new Date().toISOString()) {
  const db = new DatabaseSync(storePath)
  try {
    db.exec(ENSURE_AUX_TABLES_SQL)
    const hasMaintTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'maintainer_profiles'").get(),
    )
    if (!hasMaintTable) {
      throw new Error(`maintainer_profiles table not found in ${storePath}`)
    }

    const checkApplied = db.prepare('SELECT 1 FROM delivery_feedback_applied WHERE receipt_id = ?')
    const insertApplied = db.prepare(
      'INSERT INTO delivery_feedback_applied (receipt_id, repository, pr_number, outcome, applied_at) VALUES (?, ?, ?, ?, ?)',
    )
    const findMaint = db.prepare(
      'SELECT repository, handle FROM maintainer_profiles WHERE LOWER(repository) = LOWER(?) AND LOWER(handle) = LOWER(?) LIMIT 1',
    )
    const updateMaint = db.prepare(`
      UPDATE maintainer_profiles
      SET
        open_prs_reviewing = CASE WHEN open_prs_reviewing IS NULL THEN NULL ELSE MAX(0, open_prs_reviewing - 1) END,
        open_prs_engaged = CASE WHEN open_prs_engaged IS NULL THEN NULL ELSE MAX(0, open_prs_engaged - 1) END,
        recent_2d_handled = COALESCE(recent_2d_handled, 0) + 1,
        recent_7d_handled = COALESCE(recent_7d_handled, 0) + 1,
        recent_30d_handled = COALESCE(recent_30d_handled, 0) + 1
      WHERE repository = ? AND handle = ?
    `)
    const upsertMeta = db.prepare(
      'INSERT INTO sync_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )

    const appliedReceiptIds = []
    const skippedReceiptIds = []
    const updatedReviewers = []

    db.exec('BEGIN IMMEDIATE')
    try {
      for (const item of feedbackItems ?? []) {
        const receiptId = typeof item?.receiptId === 'string' ? item.receiptId.trim() : ''
        const repository = typeof item?.repository === 'string' ? item.repository.trim() : ''
        const prNumber = Number(item?.prNumber ?? 0)
        const delta = item?.profileFeedbackDelta
        const outcome = delta?.outcome === 'merged' || delta?.outcome === 'closed_rejected' ? delta.outcome : null
        const reviewerLogins = Array.isArray(delta?.reviewerLogins)
          ? [...new Set(delta.reviewerLogins.map(x => String(x).trim()).filter(Boolean))]
          : []

        if (!receiptId || !repository || !outcome) {
          if (receiptId) skippedReceiptIds.push(receiptId)
          continue
        }
        if (checkApplied.get(receiptId)) {
          skippedReceiptIds.push(receiptId)
          continue
        }

        for (const reviewer of reviewerLogins) {
          const existing = findMaint.get(repository, reviewer)
          if (!existing) continue // Never fabricate maintainers outside the authoritative roster
          updateMaint.run(String(existing.repository), String(existing.handle))
          updatedReviewers.push(`${existing.repository}:${existing.handle}`)
        }

        insertApplied.run(receiptId, repository, Number.isFinite(prNumber) ? prNumber : 0, outcome, nowIso)
        appliedReceiptIds.push(receiptId)
      }

      if (appliedReceiptIds.length > 0) {
        upsertMeta.run('last_delivery_feedback_at', nowIso)
        upsertMeta.run('last_delivery_receipt_id', appliedReceiptIds[appliedReceiptIds.length - 1])
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }

    return {
      appliedCount: appliedReceiptIds.length,
      skippedCount: skippedReceiptIds.length,
      appliedReceiptIds,
      skippedReceiptIds,
      updatedReviewers: [...new Set(updatedReviewers)],
    }
  } finally {
    db.close()
  }
}

/**
 * Pulls unacked delivery feedback from SuperAgent (`3082`), updates matching authoritative maintainer profiles
 * idempotently in SQLite, and acknowledges consumed receipts ONLY after local commit succeeds.
 */
export async function consumeDeliveryFeedback(options) {
  const apiBaseUrl = String(options.apiBaseUrl ?? 'http://127.0.0.1:3082/orchestrator/api').replace(/\/+$/, '')
  const storePath = options.storePath
  if (!storePath) throw new Error('storePath is required')
  const consumerId = options.consumerId?.trim() || 'maintainer-triage'
  const limit = Math.max(1, Math.min(200, Number(options.limit ?? 50)))
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const headers = {
    'x-orchestrator-request': '1',
    'content-type': 'application/json',
    ...(options.headers ?? {}),
  }

  const query = new URLSearchParams({ consumerId, onlyUnacked: 'true', limit: String(limit) })
  if (options.repoKey?.trim()) query.set('repoKey', options.repoKey.trim())

  const listRes = await fetchImpl(`${apiBaseUrl}/policy/delivery-feedback?${query.toString()}`, {
    method: 'GET',
    headers,
  })
  if (!listRes.ok) {
    throw new Error(`Failed to fetch delivery feedback: HTTP ${listRes.status}`)
  }
  const listJson = await listRes.json()
  const items = Array.isArray(listJson?.items) ? listJson.items : []
  if (items.length === 0) {
    return { fetchedCount: 0, appliedCount: 0, skippedCount: 0, ackedCount: 0, updatedReviewers: [] }
  }

  const applyResult = applyDeliveryFeedbackToTriageStore(storePath, items, options.nowIso)
  const receiptIdsToAck = [...new Set([...applyResult.appliedReceiptIds, ...applyResult.skippedReceiptIds])]
  let ackedCount = 0
  if (receiptIdsToAck.length > 0) {
    const ackRes = await fetchImpl(`${apiBaseUrl}/policy/delivery-feedback/ack`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        consumerId,
        receiptIds: receiptIdsToAck,
        ...(options.repoKey?.trim() ? { repoKey: options.repoKey.trim() } : {}),
      }),
    })
    if (!ackRes.ok) {
      throw new Error(`Failed to ack delivery feedback: HTTP ${ackRes.status}`)
    }
    const ackJson = await ackRes.json()
    ackedCount = Number(ackJson?.ackedCount ?? receiptIdsToAck.length)
  }

  return {
    fetchedCount: items.length,
    appliedCount: applyResult.appliedCount,
    skippedCount: applyResult.skippedCount,
    ackedCount,
    updatedReviewers: applyResult.updatedReviewers,
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2)
  const getArg = (flag, fallback) => {
    const idx = args.indexOf(flag)
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback
  }
  const storePath = getArg('--store', process.env.CANN_MAINTAINER_STORE_PATH)
  if (!storePath) {
    console.error('Usage: node feedback-consumer.mjs --store <sqlite-path> [--api-base <url>] [--repo <owner/repo>] [--consumer-id maintainer-triage]')
    process.exit(1)
  }
  consumeDeliveryFeedback({
    storePath,
    apiBaseUrl: getArg('--api-base', 'http://127.0.0.1:3082/orchestrator/api'),
    repoKey: getArg('--repo', undefined),
    consumerId: getArg('--consumer-id', 'maintainer-triage'),
    limit: Number(getArg('--limit', '50')),
  }).then(res => {
    console.log(JSON.stringify(res))
  }).catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
