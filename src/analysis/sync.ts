/** Incremental watermark sync, rate-limited background backfill, and PR path enrichment for `CorpusStore`. */
import type { Forge } from '../hosting/forge.ts'
import type { CorpusStore } from './corpus.ts'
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
  let best = fallback
  for (const item of items) {
    if (!item.updatedAt) continue
    if (!best || item.updatedAt > best) best = item.updatedAt
  }
  return best
}

/**
 * Coordinates cold-start pagination backfill, incremental `since` watermark updates,
 * real-time write-through upserts, and lazy PR `changedPaths` enrichment without exceeding API rate budgets.
 */
export class CorpusSync {
  private readonly inflight = new Map<string, Promise<void>>()

  constructor(
    private readonly store: CorpusStore,
    private readonly log: (message: string) => void = () => {},
  ) {}

  /** Write-through: makes a freshly received Issue/PR immediately searchable to prevent concurrent duplicate races. */
  upsertItem(forge: Forge, item: CorpusItem): void {
    const cleanedPaths = item.changedPaths ? filterChangedPaths(item.changedPaths) : undefined
    this.store.upsert(forge.source, forge.repository, [{
      ...item,
      ...(cleanedPaths ? { changedPaths: cleanedPaths } : {}),
    }])
  }

  /**
   * Ensures the local corpus for `forge` is reasonably fresh (respecting a 60s cooldown unless `force` is true).
   * - Cold start: fetches page 1 immediately and schedules incremental backfill for remaining pages up to `maxItems`.
   * - Warm state: fetches only items updated since `watermark`, then advances background backfill by up to 2 pages.
   * - Lazily enriches up to 5 open PRs missing `changedPaths`.
   */
  async ensureFresh(forge: Forge, maxItems: number, signal?: AbortSignal, force = false): Promise<void> {
    const key = `${forge.source}:${forge.repository}`
    const running = this.inflight.get(key)
    if (running) return running
    const state = this.store.getSyncState(forge.source, forge.repository)
    if (!force && state.lastSyncAt && Date.now() - Date.parse(state.lastSyncAt) < SYNC_COOLDOWN_MS && state.itemCount > 0) {
      return
    }
    const task = this.syncOnce(forge, maxItems, signal)
      .catch(error => {
        this.log(`corpus sync ${key} failed: ${error instanceof Error ? error.message : String(error)}`)
      })
      .finally(() => { this.inflight.delete(key) })
    this.inflight.set(key, task)
    return task
  }

  private async syncOnce(forge: Forge, maxItems: number, signal?: AbortSignal): Promise<void> {
    const source = forge.source
    const repo = forge.repository
    const now = new Date().toISOString()
    const state = this.store.getSyncState(source, repo)

    // Fallback when a Forge implementation only provides `listRecent` (e.g. lightweight test doubles).
    if (!forge.listPage) {
      if (!forge.listRecent) return
      const items = await forge.listRecent(maxItems, signal)
      this.store.upsert(source, repo, items)
      this.store.setSyncState(source, repo, {
        watermark: newestTimestamp(items, state.watermark) ?? now,
        backfillDone: true,
        lastSyncAt: now,
      })
      return
    }

    let watermark = state.watermark
    if (!watermark) {
      // Cold start: pull the most recently updated page first so dedup has immediate context.
      const firstPage = await forge.listPage({ page: 1, perPage: Math.min(PAGE_SIZE, maxItems), sort: 'updated', direction: 'desc' }, signal)
      this.store.upsert(source, repo, firstPage)
      watermark = newestTimestamp(firstPage, null) ?? now
      const done = firstPage.length < Math.min(PAGE_SIZE, maxItems) || this.store.count(source, repo) >= maxItems
      this.store.setSyncState(source, repo, {
        watermark,
        backfillPage: 2,
        backfillDone: done,
        lastSyncAt: now,
      })
    } else {
      // Incremental sync: fetch only items modified since watermark.
      for (let page = 1; page <= MAX_INCREMENTAL_PAGES; page++) {
        const batch = await forge.listPage({ page, perPage: PAGE_SIZE, since: watermark, sort: 'updated', direction: 'asc' }, signal)
        if (!batch.length) break
        this.store.upsert(source, repo, batch)
        watermark = newestTimestamp(batch, watermark) ?? watermark
        if (batch.length < PAGE_SIZE) break
      }
      this.store.setSyncState(source, repo, { watermark, lastSyncAt: now })
    }

    // Rate-limited background backfill: step forward by up to 2 pages per sync cycle until `maxItems` or end of history.
    const afterInc = this.store.getSyncState(source, repo)
    if (!afterInc.backfillDone) {
      let page = Math.max(2, afterInc.backfillPage)
      let done = this.store.count(source, repo) >= maxItems
      for (let step = 0; !done && step < MAX_BACKFILL_PAGES_PER_TICK; step++) {
        const batch = await forge.listPage({ page, perPage: PAGE_SIZE, sort: 'updated', direction: 'desc' }, signal)
        if (!batch.length) { done = true; break }
        this.store.upsert(source, repo, batch)
        page += 1
        if (batch.length < PAGE_SIZE || this.store.count(source, repo) >= maxItems) done = true
      }
      this.store.setSyncState(source, repo, { backfillPage: page, backfillDone: done, lastSyncAt: new Date().toISOString() })
    }

    // Lazily enrich open PRs missing `changedPaths` so file-level PR dedup & conflict detection works.
    const missingPulls = this.store.pullsMissingPaths(source, repo, MAX_PR_PATHS_PER_TICK)
    for (const number of missingPulls) {
      if (signal?.aborted) break
      const rawPaths = await forge.changedPaths(number, signal).catch(() => [])
      const filtered = filterChangedPaths(rawPaths)
      if (filtered.length) this.store.updatePaths(source, repo, number, filtered)
    }
  }
}
