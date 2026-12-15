import type { PipelineEventInput } from '../analysis/corpus.ts'
import type { RelayEgressState } from './policy-engine-bridge.ts'

/** Compresses verbose Markdown/table comment bodies into a concise single-line event summary for swimlane telemetry. */
function summarizeEventDetail(raw?: string): string {
  const cleaned = String(raw ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^\s*>?\s*This is by an automated agent,\s*not a human\.\s*/gim, ' ')
    .replace(/^\s*\|[\s\-:|]+\|\s*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > 160 ? `${cleaned.slice(0, 159)}…` : cleaned
}

/** A computed result is different from a public delivery; telemetry must preserve that distinction. */
export function recordDispatchEvent(event: PipelineEventInput, record: (event: PipelineEventInput) => void, delivery?: RelayEgressState): void {
  if (delivery?.deliveryState === 'shadow_only') return
  if (event.plugin === 'issue-check') {
    if (delivery?.deliveryState === 'intercepted') return
    const brief = summarizeEventDetail(event.detail)
    record({ ...event, detail: delivery?.deliveryState === 'pending_review_draft'
      ? `检查判定已完成，反馈暂存草稿待审发${brief ? `：${brief}` : ''}` : (brief || event.detail) })
    return
  }
  // A failed publication must not inherit a previous draft's delivery state.
  const outcome = event.outcome === 'failed' ? 'failed' : delivery?.deliveryState === 'pending_review_draft' ? 'held_draft'
    : delivery?.deliveryState === 'intercepted' ? 'failed' : event.outcome
  record({ ...event, outcome, blocked: outcome === 'changes_requested' })
}

export { reviewConclusion } from '@community-workflows/policy-engine/review-conclusion'
