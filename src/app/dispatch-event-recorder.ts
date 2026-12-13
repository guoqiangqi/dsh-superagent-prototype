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

/** Shared review conclusion parser; discussion is not approval. */
export function reviewConclusion(text: string, platformState?: string): 'approved' | 'changes_requested' | 'commented' {
  const state = platformState?.trim().toLowerCase().replace(/[ -]+/g, '_')
  if (state === 'approved') return 'approved'
  if (state === 'changes_requested' || state === 'request_changes') return 'changes_requested'
  if (state === 'commented' || state === 'dismissed' || state === 'pending') return 'commented'
  const body = text.replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*>.*$/gm, '').replace(/```[\s\S]*?```/g, '').replace(/This is by an automated agent,\s*not a human\./gi, '')
  const clauses = body.split(/[。！？!?；;，,\n]+|\bbut\b|但是|不过|然而|但/iu)
  const unresolved = clauses.some(c => /部分.*(?:解决|修复)|(?:并非|并未).*(?:解决|修复)|(?:尚未|未完全|未全部|未)(?:被)?(?:解决|修复)|待处理/.test(c)
    || (/(?:仍有|剩余)/.test(c) && !/(?:问题|缺陷|评审意见)(?:均|全部)?已(?:解决|修复)/.test(c)))
  const defect = clauses.some(c => {
    const remaining = c.replace(/(?:问题|缺陷|评审意见)(?:均|全部)?已(?:解决|修复)/g, '')
      .replace(/(?:未发现|未见|没有发现|没有|并无|暂无|无)(?:实质性问题|明显问题|明显缺陷|运行时或边界行为影响|安全漏洞|安全风险|漏洞|问题|缺陷|隐患|风险|错误)/g, '')
      .replace(/(?:\b(?:not|never|no|without)\b|未|不|没有|并非).{0,20}(?:request[ _]?changes|changes[ _]?requested|要求修改|需要修改|需修复)/gi, '')
    return /request[ _]?changes|changes[ _]?requested|要求修改|需要修改|缺陷|不一致|假陈述|漏|风险|建议修改|建议同时|请修改|需修复/i.test(remaining)
  })
  if (defect || unresolved) return 'changes_requested'
  const uncertain = /\b(?:not|never|cannot|can't|don't|pending|await|wait|if|after|once|unless|until|provided|when|subject)\b|\bno\s+(?:approval|approve)|(?:不|未|没(?:有)?|并非)[^。！？；;，,\n]{0,24}(?:批准|通过|approve|lgtm|合入)|尚未|未能|未予|不予|不应|不能|不要|暂不|没有|并非|评审未|评审尚未|未.*评审通过|待.*(?:测试|修复|确认)|(?:通过|合入).*(?:之后|以后|后再|前提)|(?:如果|若|仅当)/i.test(body)
  if (uncertain) return 'commented'
  return /\bAPPROVE(?:D)?\b|\bLGTM\b|评审通过|同意合入|looks good|(?:问题|缺陷|评审意见)(?:均|全部)?已(?:解决|修复)/i.test(body) ? 'approved' : 'commented'
}
