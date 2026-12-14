/**
 * Incremental Delivery-Feedback Consumer for `dsh-contributor-trust-gate`.
 *
 * Pulls unacked `delivery_profile_feedback` receipts from SuperAgent (`GET /orchestrator/api/policy/delivery-feedback`),
 * idempotently updates `contributor_profiles` in the local SQLite profile store (compatible with independently synced
 * production SQLite databases), and acknowledges consumed receipts (`POST /orchestrator/api/policy/delivery-feedback/ack`).
 */
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const ENSURE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS contributor_profiles (
  repository TEXT NOT NULL,
  handle TEXT NOT NULL,
  profile_json TEXT NOT NULL,
  PRIMARY KEY (repository, handle)
);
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

function buildColdStartProfile(handle, outcome) {
  const merged = outcome === 'merged' ? 1 : 0
  const unmerged = outcome === 'closed_rejected' ? 1 : 0
  const closed = merged + unmerged
  return {
    handle,
    display_name: handle,
    account_created_at: null,
    community_role: 'external',
    role_active: true,
    affiliation_tier: 'unverified',
    affiliation_type: null,
    verified_external_expert: false,
    role_authoritative_source: null,
    total_prs_submitted: closed,
    open_prs_count: 0,
    closed_prs_total: closed,
    merged_prs_count: merged,
    closed_unmerged_prs_count: unmerged,
    pr_completion_rate_decayed: closed > 0 ? Number((merged / closed).toFixed(4)) : null,
    attributed_regressions_resolved: 0,
    attributed_regressions_unresolved: 0,
    total_issues_submitted: 0,
    open_issues_count: 0,
    closed_issues_total: 0,
    decided_issues_count: 0,
    valid_issues_count: 0,
    rejected_or_throttled_issues_count: 0,
    issue_validity_rate_decayed: null,
    actionable_review_items_count: 0,
    median_response_workdays: null,
    effective_responses_count: 0,
    followup_required_items_count: 0,
    followup_completed_items_count: 0,
    verifiable_declarations_count: null,
    inconsistent_declarations_count: null,
    compliance_status: 'clean',
    violation_notes: [],
    activity_types_count: null,
    activity_highest_depth: null,
    peer_help_comments_count: null,
    peer_help_accepted_count: null,
    peer_help_multi_thread_multi_week: null,
  }
}

/**
 * Applies a batch of `delivery_profile_feedback` receipts into a `dsh-contributor-trust-gate` SQLite database.
 * Strictly idempotent by `receiptId` and preserves all existing columns and unmeasured (`null` -> `N/A`) dimensions.
 */
export function applyDeliveryFeedbackToTrustStore(storePath, feedbackItems, nowIso = new Date().toISOString()) {
  const db = new DatabaseSync(storePath)
  try {
    db.exec(ENSURE_TABLES_SQL)
    const checkApplied = db.prepare('SELECT 1 FROM delivery_feedback_applied WHERE receipt_id = ?')
    const insertApplied = db.prepare(
      'INSERT INTO delivery_feedback_applied (receipt_id, repository, pr_number, outcome, applied_at) VALUES (?, ?, ?, ?, ?)',
    )
    const findProfile = db.prepare(
      'SELECT repository, handle, profile_json FROM contributor_profiles WHERE LOWER(repository) = LOWER(?) AND LOWER(handle) = LOWER(?) LIMIT 1',
    )
    const upsertProfile = db.prepare(
      'INSERT INTO contributor_profiles (repository, handle, profile_json) VALUES (?, ?, ?) ON CONFLICT(repository, handle) DO UPDATE SET profile_json = excluded.profile_json',
    )
    const upsertMeta = db.prepare(
      'INSERT INTO sync_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )

    const appliedReceiptIds = []
    const skippedReceiptIds = []
    const updatedHandles = []

    db.exec('BEGIN IMMEDIATE')
    try {
      for (const item of feedbackItems ?? []) {
        const receiptId = typeof item?.receiptId === 'string' ? item.receiptId.trim() : ''
        const repository = typeof item?.repository === 'string' ? item.repository.trim() : ''
        const prNumber = Number(item?.prNumber ?? 0)
        const delta = item?.profileFeedbackDelta
        const authorLogin = typeof delta?.authorLogin === 'string' ? delta.authorLogin.trim() : ''
        const outcome = delta?.outcome === 'merged' || delta?.outcome === 'closed_rejected' ? delta.outcome : null

        if (!receiptId || !repository || !authorLogin || !outcome) {
          if (receiptId) skippedReceiptIds.push(receiptId)
          continue
        }
        if (checkApplied.get(receiptId)) {
          skippedReceiptIds.push(receiptId)
          continue
        }

        const existing = findProfile.get(repository, authorLogin)
        let targetRepo = repository
        let targetHandle = authorLogin
        let profile
        if (existing) {
          targetRepo = String(existing.repository)
          targetHandle = String(existing.handle)
          profile = JSON.parse(String(existing.profile_json))
          const prevOpen = Number(profile.open_prs_count ?? 0)
          const prevClosed = Number(profile.closed_prs_total ?? 0)
          const prevMerged = Number(profile.merged_prs_count ?? 0)
          const prevUnmerged = Number(profile.closed_unmerged_prs_count ?? 0)
          const nextMerged = prevMerged + (outcome === 'merged' ? 1 : 0)
          const nextUnmerged = prevUnmerged + (outcome === 'closed_rejected' ? 1 : 0)
          const nextClosed = prevClosed + 1
          const nextOpen = Math.max(0, prevOpen - 1)
          const prevTotal = Number(profile.total_prs_submitted ?? 0)

          profile.open_prs_count = nextOpen
          profile.closed_prs_total = nextClosed
          profile.merged_prs_count = nextMerged
          profile.closed_unmerged_prs_count = nextUnmerged
          profile.total_prs_submitted = Math.max(prevTotal, nextOpen + nextClosed)
          const decided = nextMerged + nextUnmerged
          if (decided > 0) {
            profile.pr_completion_rate_decayed = Number((nextMerged / decided).toFixed(4))
          }
        } else {
          profile = buildColdStartProfile(authorLogin, outcome)
        }

        upsertProfile.run(targetRepo, targetHandle, JSON.stringify(profile))
        insertApplied.run(receiptId, targetRepo, Number.isFinite(prNumber) ? prNumber : 0, outcome, nowIso)
        appliedReceiptIds.push(receiptId)
        updatedHandles.push(`${targetRepo}:${targetHandle}`)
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
      updatedHandles: [...new Set(updatedHandles)],
    }
  } finally {
    db.close()
  }
}

/**
 * Pulls unacked delivery feedback from SuperAgent (`3082`), applies it idempotently to the local trust-gate SQLite store,
 * and acknowledges consumed receipts ONLY after local commit succeeds.
 */
export async function consumeDeliveryFeedback(options) {
  const apiBaseUrl = String(options.apiBaseUrl ?? 'http://127.0.0.1:3082/orchestrator/api').replace(/\/+$/, '')
  const storePath = options.storePath
  if (!storePath) throw new Error('storePath is required')
  const consumerId = options.consumerId?.trim() || 'trust-gate'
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
    return { fetchedCount: 0, appliedCount: 0, skippedCount: 0, ackedCount: 0, updatedHandles: [] }
  }

  const applyResult = applyDeliveryFeedbackToTrustStore(storePath, items, options.nowIso)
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
    updatedHandles: applyResult.updatedHandles,
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2)
  const getArg = (flag, fallback) => {
    const idx = args.indexOf(flag)
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback
  }
  const storePath = getArg('--store', process.env.CANN_CONTRIBUTOR_STORE_PATH)
  if (!storePath) {
    console.error('Usage: node feedback-consumer.mjs --store <sqlite-path> [--api-base <url>] [--repo <owner/repo>] [--consumer-id trust-gate]')
    process.exit(1)
  }
  consumeDeliveryFeedback({
    storePath,
    apiBaseUrl: getArg('--api-base', 'http://127.0.0.1:3082/orchestrator/api'),
    repoKey: getArg('--repo', undefined),
    consumerId: getArg('--consumer-id', 'trust-gate'),
    limit: Number(getArg('--limit', '50')),
  }).then(res => {
    console.log(JSON.stringify(res))
  }).catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
