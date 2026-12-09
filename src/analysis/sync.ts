/** Incremental watermark sync, rate-limited background backfill, eviction, and PR path enrichment for `CorpusStore`. */
import type { Forge } from '../hosting/forge.ts'
import { toUtcIso, type CorpusStore } from './corpus.ts'
import type { CorpusItem } from './retrieve.ts'

const PAGE_SIZE = 100
const SYNC_COOLDOWN_MS = 60_000
const MAX_INCREMENTAL_PAGES = 3
const MAX_BACKFILL_PAGES_PER_TICK = 2
const MAX_PR_PATHS_PER_TICK = 5
const MAX_CACHED_PATHS = 50
const IGNORED_PATH = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|go\.sum)$/

export function filterChangedPaths(paths: readonly string[]): string[] {
  return paths.filter(p => p && !IGNORED_PATH.test(p)).slice(0, MAX_CACHED_PATHS)
}

function newestTimestamp(items: readonly CorpusItem[], fallback: string | null): string | null {
  let best = toUtcIso(fallback)
  for (const item of items) {
    const ts = toUtcIso(item.updatedAt)
    if (!ts) continue
    if (!best || ts > best) best = ts
  }
  return best
}

/**
 * Coordinates persistent corpus lifecycle across restarts:
 * - Cold start (`watermark === null`): pulls page 1 immediately and records cursor `backfillPage = 2`.
 * - Warm restart / steady state: fetches ONLY incremental updates (`since = watermark`) without rebuilding,
 *   and resumes any unfinished historical backfill from the persisted `backfillPage`.
 * - Enforces `maxItems` by pruning oldest closed/merged rows while retaining all open items.
 * - Lazily enriches open PRs missing `changedPaths` within strict per-tick API budgets.
 */
export class CorpusSync {
  private readonly inflight = new Map<string, Promise<boolean>>()

  constructor(
    private readonly store: CorpusStore,
    private readonly log: (message: string) => void = () => {},
    private readonly onMergedPull?: (forge: Forge, item: CorpusItem) => void,
    private readonly onClosedItem?: (forge: Forge, item: CorpusItem) => void,
  ) {}

  private notifyStateTransitions(forge: Forge, items: readonly CorpusItem[]): void {
    for (const item of items) {
      if (this.onMergedPull && item.pull && item.state === 'merged' && item.author) {
        this.onMergedPull(forge, item)
      }
      if (this.onClosedItem && (item.state === 'closed' || item.state === 'merged')) {
        this.onClosedItem(forge, item)
      }
    }
  }

  /** Write-through: makes a freshly received Issue/PR immediately searchable to prevent concurrent duplicate races. */
  upsertItem(forge: Forge, item: CorpusItem): void {
    const cleanedPaths = item.changedPaths ? filterChangedPaths(item.changedPaths) : undefined
    this.store.upsert(forge.source, forge.repository, [{
      ...item,
      ...(cleanedPaths ? { changedPaths: cleanedPaths } : {}),
    }])
    if (this.onMergedPull && item.pull && item.state === 'merged' && item.author) {
      this.onMergedPull(forge, item)
    }
  }

  /**
   * Ensures the local corpus for `forge` is fresh. Returns `true` when backfill is complete (`backfillDone`).
   * Respects a 60s cooldown when `force` is false and backfill is already complete, avoiding redundant API calls on rapid restarts.
   */
  async ensureFresh(forge: Forge, maxItems: number, signal?: AbortSignal, force = false): Promise<boolean> {
    const key = `${forge.source}:${forge.repository}`
    const running = this.inflight.get(key)
    if (running) return running
    const state = this.store.getSyncState(forge.source, forge.repository)
    if (
      !force
      && state.backfillDone
      && state.lastSyncAt
      && Date.now() - Date.parse(state.lastSyncAt) < SYNC_COOLDOWN_MS
      && state.itemCount > 0
    ) {
      return true
    }
    const task = this.syncOnce(forge, maxItems, signal)
      .catch(error => {
        this.log(`corpus sync ${key} failed: ${error instanceof Error ? error.message : String(error)}`)
        return this.store.getSyncState(forge.source, forge.repository).backfillDone
      })
      .finally(() => { this.inflight.delete(key) })
    this.inflight.set(key, task)
    return task
  }

  private async syncOnce(forge: Forge, maxItems: number, signal?: AbortSignal): Promise<boolean> {
    const source = forge.source
    const repo = forge.repository
    const now = new Date().toISOString()
    const state = this.store.getSyncState(source, repo)

    // Fallback when a Forge implementation only provides `listRecent` (e.g. lightweight test doubles).
    if (!forge.listPage) {
      if (!forge.listRecent) return true
      const items = await forge.listRecent(maxItems, signal)
      this.store.upsert(source, repo, items)
      this.notifyStateTransitions(forge, items)
      this.store.prune(source, repo, maxItems)
      this.store.setSyncState(source, repo, {
        watermark: newestTimestamp(items, state.watermark) ?? now,
        backfillDone: true,
        lastSyncAt: now,
      })
      return true
    }

    let watermark = state.watermark
    if (!watermark) {
      // Cold start: pull the most recently updated page first so dedup has immediate context.
      const page1 = await forge.listPage({ page: 1, perPage: Math.min(PAGE_SIZE, maxItems), sort: 'updated', direction: 'desc' }, signal)
      this.store.upsert(source, repo, page1.items)
      this.notifyStateTransitions(forge, page1.items)
      watermark = newestTimestamp(page1.items, null) ?? now
      const done = !page1.hasMore || this.store.count(source, repo) >= maxItems
      this.store.setSyncState(source, repo, {
        watermark,
        backfillPage: 2,
        backfillDone: done,
        lastSyncAt: now,
      })
    } else {
      // Warm incremental sync: fetch only items modified since persisted UTC watermark (never rebuilds from scratch).
      for (let page = 1; page <= MAX_INCREMENTAL_PAGES; page++) {
        const batch = await forge.listPage({ page, perPage: PAGE_SIZE, since: watermark, sort: 'updated', direction: 'asc' }, signal)
        if (!batch.items.length) break
        this.store.upsert(source, repo, batch.items)
        this.notifyStateTransitions(forge, batch.items)
        watermark = newestTimestamp(batch.items, watermark) ?? watermark
        if (!batch.hasMore) break
      }
      this.store.setSyncState(source, repo, { watermark, lastSyncAt: now })
    }

    // Rate-limited resumable background backfill: step forward by up to 2 pages per sync cycle until `hasMore === false` or `maxItems`.
    const afterInc = this.store.getSyncState(source, repo)
    if (!afterInc.backfillDone) {
      let page = Math.max(2, afterInc.backfillPage)
      let done = this.store.count(source, repo) >= maxItems
      for (let step = 0; !done && step < MAX_BACKFILL_PAGES_PER_TICK; step++) {
        const batch = await forge.listPage({ page, perPage: PAGE_SIZE, sort: 'updated', direction: 'desc' }, signal)
        if (!batch.items.length) { done = true; break }
        this.store.upsert(source, repo, batch.items)
        this.notifyStateTransitions(forge, batch.items)
        page += 1
        if (!batch.hasMore || this.store.count(source, repo) >= maxItems) done = true
      }
      this.store.setSyncState(source, repo, { backfillPage: page, backfillDone: done, lastSyncAt: new Date().toISOString() })
    }

    // Enforce bounded local storage while preserving all open items.
    this.store.prune(source, repo, maxItems)

    // Lazily enrich open PRs missing `changedPaths` so file-level PR dedup & conflict detection works.
    const missingPulls = this.store.pullsMissingPaths(source, repo, MAX_PR_PATHS_PER_TICK)
    for (const number of missingPulls) {
      if (signal?.aborted) break
      const rawPaths = await forge.changedPaths(number, signal).catch(() => [])
      const filtered = filterChangedPaths(rawPaths)
      if (filtered.length) this.store.updatePaths(source, repo, number, filtered)
    }

    return this.store.getSyncState(source, repo).backfillDone
  }
}
