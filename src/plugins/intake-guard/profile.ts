/** Developer reputation & trust-tier profiling engine backed by `CorpusStore`. */
import type { CorpusStore, DeveloperProfileRecord, TrustTier } from '../../analysis/corpus.ts'

export interface ProfileContext {
  source: string
  repo: string
  login: string
  isMaintainerOrAllowed: boolean
  trustedLogins: readonly string[]
}

/**
 * Computes a developer's trust tier and reputation score (0-100) from their historical activity:
 * - `maintainer`: repo maintainer / policy allowed override / explicit trusted login (score >= 95)
 * - `trusted`: >= 2 merged PRs or score >= 75 with zero injection/spam hits
 * - `restricted`: repeated spam/injection hits or score < 25
 * - `regular`: established contributor (issues/PRs >= 3 and score >= 45)
 * - `newcomer`: first-time or low-history contributor
 */
export function computeTrust(profile: Pick<
  DeveloperProfileRecord,
  'issuesOpened' | 'prsOpened' | 'prsMerged' | 'duplicates' | 'spamHits' | 'injectionHits' | 'checkFailures'
>, privileged: boolean): { trustTier: TrustTier; score: number } {
  if (privileged) return { trustTier: 'maintainer', score: 100 }
  let score = 50
  score += Math.min(35, profile.prsMerged * 12)
  score += Math.min(10, profile.prsOpened * 2)
  score += Math.min(10, profile.issuesOpened)
  score -= profile.duplicates * 8
  score -= profile.checkFailures * 4
  score -= profile.spamHits * 25
  score -= profile.injectionHits * 35
  score = Math.max(0, Math.min(100, score))

  if (profile.injectionHits >= 1 || profile.spamHits >= 2 || score < 25) {
    return { trustTier: 'restricted', score }
  }
  if ((profile.prsMerged >= 2 || score >= 75) && profile.spamHits === 0 && profile.injectionHits === 0) {
    return { trustTier: 'trusted', score }
  }
  if (profile.issuesOpened + profile.prsOpened >= 3 && score >= 45) {
    return { trustTier: 'regular', score }
  }
  return { trustTier: 'newcomer', score }
}

/** Returns tier-based rate-limit multiplier (maintainers exempt, trusted 3x, regular 1.5x, newcomer 1x, restricted 0.4x). */
export function rateMultiplier(tier: TrustTier): number {
  switch (tier) {
    case 'maintainer': return Number.POSITIVE_INFINITY
    case 'trusted': return 3
    case 'regular': return 1.5
    case 'newcomer': return 1
    case 'restricted': return 0.4
  }
}

/** Loads or initializes a developer profile and refreshes their sliding-window submission counters. */
export function touchDeveloperProfile(
  store: CorpusStore,
  ctx: ProfileContext,
  pull: boolean,
  nowMs = Date.now(),
  countSubmission = true,
  countRate = true,
): DeveloperProfileRecord {
  const nowIso = new Date(nowMs).toISOString()
  const loginLower = ctx.login.toLowerCase()
  const privileged = ctx.isMaintainerOrAllowed || ctx.trustedLogins.some(t => t.toLowerCase() === loginLower)
  const existing = store.getDeveloperProfile(ctx.source, ctx.repo, ctx.login)

  const hourWindowExpired = !existing?.windowStartAt || nowMs - Date.parse(existing.windowStartAt) >= 3_600_000
  const burstWindowExpired = !existing?.burstStartAt || nowMs - Date.parse(existing.burstStartAt) >= 600_000
  const issueDelta = countSubmission && !pull ? 1 : 0
  const pullDelta = countSubmission && pull ? 1 : 0
  const rateDelta = countRate ? 1 : 0

  const base: DeveloperProfileRecord = existing
    ? {
      ...existing,
      issuesOpened: existing.issuesOpened + issueDelta,
      prsOpened: existing.prsOpened + pullDelta,
      windowStartAt: hourWindowExpired ? nowIso : existing.windowStartAt,
      windowCount: hourWindowExpired ? rateDelta : existing.windowCount + rateDelta,
      burstStartAt: burstWindowExpired ? nowIso : existing.burstStartAt,
      burstCount: burstWindowExpired ? rateDelta : existing.burstCount + rateDelta,
      lastSeenAt: nowIso,
      updatedAt: nowIso,
    }
    : {
      source: ctx.source,
      repo: ctx.repo,
      login: loginLower,
      trustTier: privileged ? 'maintainer' : 'newcomer',
      score: privileged ? 100 : 50,
      issuesOpened: issueDelta,
      prsOpened: pullDelta,
      prsMerged: 0,
      duplicates: 0,
      spamHits: 0,
      injectionHits: 0,
      checkFailures: 0,
      windowStartAt: nowIso,
      windowCount: rateDelta,
      burstStartAt: nowIso,
      burstCount: rateDelta,
      lastSeenAt: nowIso,
      updatedAt: nowIso,
    }

  const { trustTier, score } = computeTrust(base, privileged)
  const updated: DeveloperProfileRecord = { ...base, trustTier, score }
  store.upsertDeveloperProfile(updated)
  return updated
}

/** Applies a behavioral signal delta (e.g. duplicate, spam, injection, check failure, merged PR) to a developer's profile. */
export function recordDeveloperSignal(
  store: CorpusStore,
  ctx: ProfileContext,
  delta: Partial<Pick<DeveloperProfileRecord, 'prsMerged' | 'duplicates' | 'spamHits' | 'injectionHits' | 'checkFailures'>>,
): DeveloperProfileRecord {
  const nowIso = new Date().toISOString()
  const loginLower = ctx.login.toLowerCase()
  const privileged = ctx.isMaintainerOrAllowed || ctx.trustedLogins.some(t => t.toLowerCase() === loginLower)
  const existing = store.getDeveloperProfile(ctx.source, ctx.repo, ctx.login) ?? {
    source: ctx.source,
    repo: ctx.repo,
    login: loginLower,
    trustTier: privileged ? 'maintainer' as const : 'newcomer' as const,
    score: privileged ? 100 : 50,
    issuesOpened: 0,
    prsOpened: 0,
    prsMerged: 0,
    duplicates: 0,
    spamHits: 0,
    injectionHits: 0,
    checkFailures: 0,
    windowStartAt: null,
    windowCount: 0,
    burstStartAt: null,
    burstCount: 0,
    lastSeenAt: nowIso,
    updatedAt: nowIso,
  }
  const merged: DeveloperProfileRecord = {
    ...existing,
    prsMerged: existing.prsMerged + (delta.prsMerged ?? 0),
    duplicates: existing.duplicates + (delta.duplicates ?? 0),
    spamHits: existing.spamHits + (delta.spamHits ?? 0),
    injectionHits: existing.injectionHits + (delta.injectionHits ?? 0),
    checkFailures: existing.checkFailures + (delta.checkFailures ?? 0),
    updatedAt: nowIso,
  }
  const { trustTier, score } = computeTrust(merged, privileged)
  const updated: DeveloperProfileRecord = { ...merged, trustTier, score }
  store.upsertDeveloperProfile(updated)
  return updated
}
