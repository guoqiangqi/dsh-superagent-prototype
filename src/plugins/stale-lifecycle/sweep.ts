/** Deterministic stale-lifecycle evaluator for both open Issues and open PRs (two-stage warn -> close). */
import type { StaleStateRecord } from '../../analysis/corpus.ts'
import { formatGovernanceReport } from '../../analysis/report.ts'
import type { CorpusItem } from '../../analysis/retrieve.ts'
import type { StaleSettings } from './settings.ts'

export const STALE_MARKER = '<!-- dsh-superagent-stale -->'

export type StaleActionKind = 'none' | 'warn' | 'close' | 'unstale'

export interface StaleDecision {
  action: StaleActionKind
  inactiveDays: number
  reason: string
  comment?: string
}

const DAY_MS = 86_400_000

/**
 * Evaluates whether an open Issue or PR should be skipped, warned (`stale`), or auto-closed.
 * Always requires a prior warning before closing so contributors get a fair grace window.
 */
export function evaluateStale(input: {
  item: CorpusItem & { milestone?: { title: string } | null }
  state?: StaleStateRecord
  checkFailedLabel: string
  settings: StaleSettings
  nowMs?: number
}): StaleDecision {
  const { item, state, checkFailedLabel, settings, nowMs = Date.now() } = input
  if (item.state !== 'open') return { action: 'none', inactiveDays: 0, reason: 'not-open' }

  if (item.milestone && settings.exemptMilestones?.includes(item.milestone.title)) {
    return { action: 'none', inactiveDays: 0, reason: 'exempt-milestone' }
  }
  const exemptLower = new Set(settings.exemptLabels.map(l => l.toLowerCase()))
  if (item.labels.some(l => exemptLower.has(l.toLowerCase()))) {
    return { action: 'none', inactiveDays: 0, reason: 'exempt-label' }
  }

  const updatedMs = item.updatedAt ? Date.parse(item.updatedAt) : Number.NaN
  if (!Number.isFinite(updatedMs)) return { action: 'none', inactiveDays: 0, reason: 'missing-updated-at' }
  const inactiveDays = Math.floor((nowMs - updatedMs) / DAY_MS)

  const isCheckFailed = !item.pull && item.labels.some(l => l.toLowerCase() === checkFailedLabel.toLowerCase())
  const warnDays = item.pull
    ? settings.prWarnDays
    : isCheckFailed
      ? settings.checkFailedWarnDays
      : settings.issueWarnDays
  const closeDays = Math.max(
    warnDays + 1,
    item.pull
      ? settings.prCloseDays
      : isCheckFailed
        ? settings.checkFailedCloseDays
        : settings.issueCloseDays,
  )

  const kindText = item.pull ? 'PR' : 'Issue'
  const warnedMs = state?.warnedAt ? Date.parse(state.warnedAt) : Number.NaN
  const hasActiveWarning = Number.isFinite(warnedMs) && item.labels.some(l => l.toLowerCase() === settings.staleLabel.toLowerCase())
  const graceDays = Math.max(1, closeDays - warnDays)

  // Activity recovery: if human activity updated the item after our stale warning (beyond a 2-minute tolerance for the warning write itself), remove `stale`.
  if (hasActiveWarning && updatedMs > warnedMs + 120_000) {
    return {
      action: 'unstale',
      inactiveDays,
      reason: '检测到新的社区互动，已自动解除陈旧标记',
    }
  }

  // Stage 2: Close after the grace window (`closeDays - warnDays`, min 1 day) elapses since `warnedAt` without subsequent activity.
  // Measuring from `warnedMs` avoids the deadlock where our own warning label/comment refreshes `item.updatedAt` on GitHub/GitCode.
  if (hasActiveWarning && nowMs - warnedMs >= graceDays * DAY_MS) {
    if (item.pull && settings.closePr === false) return { action: 'none', inactiveDays, reason: 'pr-close-disabled' }
    const elapsedDays = Math.max(inactiveDays, warnDays + Math.floor((nowMs - warnedMs) / DAY_MS))
    const reason = isCheckFailed
      ? `规范检查未通过且提醒后超过 ${graceDays} 天未补充信息`
      : `提醒后连续 ${graceDays} 天仍无新动态（累计静默约 ${elapsedDays} 天）`
    return {
      action: 'close',
      inactiveDays: elapsedDays,
      reason,
      comment: formatGovernanceReport({
        heading: '陈旧单生命周期巡检：已自动关闭',
        checkName: '陈旧单生命周期巡检（stale-lifecycle）',
        result: '长期未活跃（已自动关闭）',
        summary: `当前 ${kindText} 因${reason}，已自动关闭以保持社区队列整洁。`,
        nextStep: '若后续仍需推进，欢迎随时重新打开并补充最新上下文。',
        marker: STALE_MARKER,
      }),
    }
  }

  // Stage 1: Warn when inactivity exceeds `warnDays` and not yet warned in this inactivity cycle.
  if (!hasActiveWarning && inactiveDays >= warnDays) {
    const remaining = Math.max(1, closeDays - inactiveDays)
    const reason = isCheckFailed
      ? `规范检查未通过且已 ${inactiveDays} 天未补充必填信息`
      : `已连续 ${inactiveDays} 天未更新`
    return {
      action: 'warn',
      inactiveDays,
      reason,
      comment: formatGovernanceReport({
        heading: '陈旧单生命周期巡检：活跃度提醒（Stale）',
        checkName: '陈旧单生命周期巡检（stale-lifecycle）',
        result: `陈旧预警（预计 ${remaining} 天后关闭）`,
        summary: `当前 ${kindText} ${reason}，已标记 \`${settings.staleLabel}\`。`,
        nextStep: `若在接下来 ${remaining} 天内有新回复或提交，系统将自动解除陈旧标记；如需长期保留，请添加 \`${settings.exemptLabels[0] ?? 'keep-open'}\` 标签或留言说明。`,
        marker: STALE_MARKER,
      }),
    }
  }

  return { action: 'none', inactiveDays, reason: 'active' }
}
