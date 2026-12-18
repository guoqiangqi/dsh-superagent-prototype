/** Shared, DOM-free alert policy for browser and IDE host. */
export function buildAlertScopeKey({ gatewayUrl = '', platform = '', repository = '', login = '' }) {
  return JSON.stringify([gatewayUrl.replace(/\/+$/, ''), platform, repository, login])
}

export function countUnreadNotifications(items = [], acknowledgedIds = []) {
  const read = new Set(acknowledgedIds)
  return items.filter(n => n.deliveryLevel !== 'silent' && !read.has(n.notificationId)).length
}

export function isEditing(element) {
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(element?.tagName?.toUpperCase())
}

/** Repainting is delayed, fetching and alert evaluation are never delayed. */
export function createRenderGate(render, showPending, interactionActive = () => false) {
  let pending = false
  return {
    request(editing) {
      pending = editing || interactionActive()
      showPending(pending)
      if (!pending) render()
    },
    flush(editing = false) {
      if (pending && !editing && !interactionActive()) { pending = false; showPending(false); render() }
    },
    reset() { pending = false; showPending(false) },
  }
}

/** Snapshot order is host-owned; epochs and delivered IDs never move backwards. */
export function mergeAlertState(previous = {}, incoming = {}) {
  const newest = (incoming.revision ?? 0) >= (previous.revision ?? 0) ? incoming : previous
  const cardEpochs = { ...(previous.cardEpochs ?? {}) }
  for (const [key, value] of Object.entries(incoming.cardEpochs ?? {})) cardEpochs[key] = Math.max(cardEpochs[key] ?? 0, value)
  return { ...newest, cardEpochs, seenUrgentIds: [...new Set([...(previous.seenUrgentIds ?? []), ...(incoming.seenUrgentIds ?? [])])] }
}

function platformDisplayName(platform) {
  const key = String(platform || '').trim().toLowerCase()
  if (key === 'github') return 'GitHub'
  if (key === 'gitcode') return 'GitCode'
  if (key === 'atomgit') return 'AtomGit'
  return ''
}

function formatRepoWithPlatform(repo, platform) {
  const label = platformDisplayName(platform)
  return label && repo && repo !== '__all__' ? `[${label}] ${repo}` : repo
}

/** Builds an `evaluateAlerts`-compatible snapshot from a `/gateway/api/workspace/summary` payload (`__all__` mode). */
export function buildWorkspaceAlertSnapshot(summary = {}) {
  const repoKey = item => item.platform && (summary.repositories ?? []).some(
    r => r.repository.toLowerCase() === item.repository.toLowerCase() && r.platform && r.platform !== item.platform,
  ) ? `${item.platform}:${item.repository}` : item.repository
  const cards = (summary.pendingItems ?? [])
    .filter(it => it.kind === 'decision_card' && it.scopeAccess !== 'out_of_scope_readonly')
    .map(it => ({
      cardId: `${repoKey(it)}:${it.id}`,
      repository: it.repository,
      ...(it.platform ? { platform: it.platform } : {}),
      authorityStatus: 'Hypothesis_Pending_Human_Decision',
      scopeAccess: it.scopeAccess ?? 'authorized',
      ...(it.routingBucket ? { routingBucket: it.routingBucket } : {}),
      ...(Array.isArray(it.routedMaintainers) ? { routedMaintainers: it.routedMaintainers } : {}),
      availableActions: ['open'],
      targetKind: it.targetKind,
      targetNumbers: it.targetNumbers,
      priority: it.priority,
      title: it.title,
      targetTab: 'all-todos',
    }))
  const items = (summary.notifications ?? []).map(n => ({
    ...n,
    notificationId: `${repoKey(n)}:${n.notificationId}`,
    targetTab: 'all-notices',
  }))
  const acknowledgedIds = []
  for (const [repo, ids] of Object.entries(summary.acknowledgedByRepo ?? {})) {
    for (const id of (ids ?? [])) acknowledgedIds.push(`${repo}:${id}`)
  }
  const erroredRepoPrefixes = (summary.repositories ?? [])
    .filter(r => Boolean(r.error))
    .map(r => `${repoKey(r)}:`)
  return { repository: '__all__', cards, items, acknowledgedIds, erroredRepoPrefixes }
}

export function evaluateAlerts(previous = {}, { repository = '', platform = '', cards = [], items = [], acknowledgedIds = [], erroredRepoPrefixes = [] }) {
  const read = new Set(acknowledgedIds)
  const events = []
  const activeCardIds = []
  const cardEpochs = { ...(previous.cardEpochs ?? {}) }
  // Preserve prior activeCardIds for repositories that transiently failed (e.g. during service restart) so recovery does not bump cardEpochs and re-popup old cards.
  if (erroredRepoPrefixes.length > 0) {
    for (const prevId of (previous.activeCardIds ?? [])) {
      if (erroredRepoPrefixes.some(pref => String(prevId).startsWith(pref)) && !activeCardIds.includes(prevId)) {
        activeCardIds.push(prevId)
      }
    }
  }
  for (const card of cards) {
    if (card.authorityStatus !== 'Hypothesis_Pending_Human_Decision'
      || card.scopeAccess === 'out_of_scope_readonly' || !(card.availableActions?.length > 0)) continue
    // Backup `repo_pool` cards that are already explicitly routed to another responsible owner
    // remain accessible for maintainer fallback approval, but must not interrupt non-owners with urgent popups.
    const isDelegatedBackupPool = card.routingBucket === 'repo_pool'
      && Array.isArray(card.routedMaintainers)
      && card.routedMaintainers.length > 0
    if (isDelegatedBackupPool) continue
    activeCardIds.push(card.cardId)
    if (!(previous.activeCardIds ?? []).includes(card.cardId)) cardEpochs[card.cardId] = (cardEpochs[card.cardId] ?? 0) + 1
    const targetRef = /^(PR|Issue)\s*#\s*(\d+)$/i.exec(card.goalTicketId ?? '')
    const targetNumber = card.heldDraft?.targetNumber ?? (targetRef ? Number(targetRef[2]) : card.targetNumbers?.[0])
    const targetKind = card.targetKind ?? (targetRef ? targetRef[1].toLowerCase()
      : card.heldDraft ? (card.heldDraft.isPull ? 'pr' : 'issue')
        : card.category === 'competing_pr_selection' || card.category === 'ci_infra_escalation' ? 'pr' : 'issue')
    events.push({ id: `card:${card.cardId}:actionable:${cardEpochs[card.cardId]}`, repository: card.repository || repository,
      platform: card.platform || platform || '',
      targetKind, targetNumber, reason: card.title, targetTab: card.targetTab || 'inbox', targetId: card.cardId,
      priority: ({ P0: 0, P1: 1, P2: 2 })[card.priority] ?? 0 })
  }
  for (const notice of items) {
    if (notice.deliveryLevel !== 'urgent_popup' || read.has(notice.notificationId)) continue
    events.push({ id: `notice:${notice.notificationId}`, repository: notice.repository || repository,
      platform: notice.platform || platform || '',
      targetKind: notice.targetKind, targetNumber: notice.targetNumber, reason: notice.title,
      targetTab: notice.targetTab || 'notices', targetId: notice.notificationId, priority: 3 })
  }
  const seen = new Set(previous.seenUrgentIds ?? [])
  const fresh = previous.initialized ? events.filter(e => !seen.has(e.id)) : []
  for (const event of events) seen.add(event.id)
  // Deduplicate one target within this delivery (scoped per repository when aggregating `__all__`); keep all event IDs to prevent replay.
  const targetKey = (event) => {
    if (event.targetNumber == null) return event.id
    const repoScope = repository === '__all__' && event.repository ? `${event.platform}:${event.repository}:` : ''
    return `${repoScope}${event.targetKind}:${event.targetNumber}`
  }
  const unique = new Map()
  for (const event of fresh.sort((a, b) => a.priority - b.priority)) {
    const key = targetKey(event)
    if (!unique.has(key)) unique.set(key, event)
  }
  const first = [...unique.values()][0]
  const rawDisplayRepo = first?.repository && first.repository !== '__all__'
    ? first.repository
    : (repository === '__all__' ? '全部仓库' : repository)
  const displayRepo = rawDisplayRepo === '全部仓库'
    ? rawDisplayRepo
    : formatRepoWithPlatform(rawDisplayRepo, first?.platform || platform)
  const summaryPrefix = repository === '__all__' ? '全部仓库' : displayRepo
  const label = first?.targetNumber == null ? displayRepo : `${displayRepo} · ${first.targetKind === 'pr' ? 'PR' : 'Issue'} #${first.targetNumber}`
  const pendingUrgentAlert = first ? {
    count: unique.size, eventIds: fresh.map(e => e.id), repository,
    summary: unique.size === 1 ? `${label}：${first.reason}` : `${summaryPrefix} 有 ${unique.size} 项重要提醒：${label} ${first.reason}`,
    targetTab: first.targetTab, targetId: first.targetId,
    targetKind: first.targetKind ?? null,
    targetNumber: first.targetNumber ?? null,
    targetRepository: first.repository || repository,
    targetPlatform: first.platform || platform || '',
  } : null
  return { initialized: true, baseRevision: previous.revision ?? 0, revision: (previous.revision ?? 0) + 1, activeCardIds, cardEpochs, seenUrgentIds: [...seen],
    unreadCount: countUnreadNotifications(items, read), urgentCount: new Set(events.map(targetKey)).size,
    pendingUrgentAlert }
}
