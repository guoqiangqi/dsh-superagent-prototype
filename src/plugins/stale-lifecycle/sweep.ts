/** Deterministic stale-lifecycle evaluator for both open Issues and open PRs (two-stage warn -> close). */
import type { StaleStateRecord } from '../../analysis/corpus.ts'
import type { CorpusItem } from '../../analysis/retrieve.ts'
import type { StaleSettings } from './settings.ts'

export const STALE_MARKER = '<!-- dsh-superagent-stale -->'
const DISCLOSURE = 'This is by an automated agent, not a human.'

export type StaleActionKind = 'none' | 'warn' | 'close'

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
  item: CorpusItem
  state?: StaleStateRecord
  checkFailedLabel: string
  settings: StaleSettings
  nowMs?: number
}): StaleDecision {
  const { item, state, checkFailedLabel, settings, nowMs = Date.now() } = input
  if (item.state !== 'open') return { action: 'none', inactiveDays: 0, reason: 'not-open' }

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

  // Stage 2: Close only after a warning was already posted AND total inactivity exceeds `closeDays` (and at least 1 day since warning).
  if (hasActiveWarning && inactiveDays >= closeDays && nowMs - warnedMs >= DAY_MS) {
    const reason = isCheckFailed
      ? `规范检查未通过且超过 ${closeDays} 天未补充信息`
      : `连续 ${inactiveDays} 天无新动态（已超过 ${closeDays} 天阈值）`
    return {
      action: 'close',
      inactiveDays,
      reason,
      comment: `${DISCLOSURE}\n\n### 长期未活跃自动关闭\n\n当前 ${kindText} 因${reason}，已自动关闭以保持社区队列整洁。若后续仍需推进，欢迎随时重新打开并补充最新上下文。\n\n${STALE_MARKER}`,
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
      comment: `${DISCLOSURE}\n\n### 活跃度提醒（Stale）\n\n当前 ${kindText} ${reason}，已标记 \`${settings.staleLabel}\`。若在接下来 ${remaining} 天内仍无新回复或提交，系统将自动关闭本单；如需长期保留，请添加 \`${settings.exemptLabels[0] ?? 'keep-open'}\` 标签或留言说明。\n\n${STALE_MARKER}`,
    }
  }

  return { action: 'none', inactiveDays, reason: 'active' }
}
