/** Standardized Chinese comments for duplicate, consolidated, and related Issues/PRs. */
import { formatGovernanceReport } from '../../analysis/report.ts'
import type { CorpusItem } from '../../analysis/retrieve.ts'

export const DEDUP_MARKER = '<!-- dsh-superagent-dedup -->'

function refLabel(item: { number: number; pull: boolean }): string {
  const kind = item.pull ? 'PR' : 'Issue'
  return `${kind} #${item.number}`
}

/** Comment posted on a duplicate Issue or PR pointing to the canonical target. */
export function duplicateComment(input: {
  pull: boolean
  target: CorpusItem
  reason: string
  closed: boolean
}): string {
  const kind = input.pull ? 'PR' : 'Issue'
  const result = input.closed
    ? `重复单（已自动关闭，指向 #${input.target.number}）`
    : input.pull
      ? `重复 PR（已暂缓自动评审，指向 #${input.target.number}）`
      : `疑似重复（指向 #${input.target.number}）`
  const nextStep = input.closed
    ? `为减少重复跟踪，当前 ${kind} 已自动关闭，请移步至 ${refLabel(input.target)} 继续讨论与跟进。若认为属于误判，请重新打开并由维护者添加 \`dedup-override\` 标签豁免查重，或由维护者/管理员 @ 智能体介入。`
    : input.pull
      ? `当前 PR 已标记为重复并暂缓自动评审；若属于误判，可由维护者添加 \`dedup-override\` 标签放行，或由负责人/管理员 @ 智能体处理。`
      : `当前 ${kind} 已标记为疑似重复且未阻断后续检查；请维护者判断是否需要合并关闭并移步至 ${refLabel(input.target)} 跟进，或保持独立跟踪（添加 \`dedup-override\` 豁免查重）。`
  return formatGovernanceReport({
    heading: `重复内容检测：与 #${input.target.number} 重复`,
    checkName: '查重与归并检测（intake-dedup）',
    result,
    summary: `检测到当前 ${kind} 与 ${refLabel(input.target)} 高度重复：${input.reason}`,
    details: [`**关联主单**：${refLabel(input.target)}（状态：${input.target.state}）`],
    nextStep,
    marker: DEDUP_MARKER,
  })
}

/** Comment posted on a consolidated secondary Issue pointing to the canonical Issue. */
export function consolidatedSourceComment(input: {
  target: CorpusItem
  reason: string
  closed: boolean
}): string {
  const nextStep = input.closed
    ? `已将本单中的补充信息整理同步至 ${refLabel(input.target)}，并自动关闭当前 Issue，请前往主单继续跟进。`
    : `已将本单中的补充信息整理同步至 ${refLabel(input.target)}，建议后续统一在主单讨论。`
  return formatGovernanceReport({
    heading: `相关任务归并：已关联至 #${input.target.number}`,
    checkName: '查重与归并检测（intake-dedup）',
    result: input.closed ? `已归并至 #${input.target.number} 并自动关闭` : `已归并上下文至 #${input.target.number}`,
    summary: `当前 Issue 与 ${refLabel(input.target)} 属于同一问题/需求且包含补充上下文：${input.reason}`,
    details: [`**关联主单**：${refLabel(input.target)}（状态：${input.target.state}）`],
    nextStep,
    marker: DEDUP_MARKER,
  })
}

/** Notice posted on the canonical target Issue/PR when a duplicate Issue/PR is closed or linked to it. */
export function duplicateTargetNoticeComment(input: {
  sourceNumber: number
  sourceTitle?: string
  author: string
  reason: string
  closed: boolean
  pull?: boolean
}): string {
  const kind = input.pull ? 'PR' : 'Issue'
  const titlePart = input.sourceTitle ? `（${input.sourceTitle}）` : ''
  return formatGovernanceReport({
    heading: `关联重复 ${kind} #${input.sourceNumber} 通知`,
    checkName: '查重与归并检测（intake-dedup）',
    result: input.closed ? `已关联并关闭重复 ${kind} #${input.sourceNumber}` : `已关联同根 ${kind} #${input.sourceNumber}`,
    summary: `来自 @${input.author} 提交的 ${kind} #${input.sourceNumber}${titlePart} 判定与本单同根重复：${input.reason}`,
    details: [
      `- **来源单**：${kind} #${input.sourceNumber}`,
      `- **处置状态**：${input.closed ? '已标记 duplicate 并关闭，后续讨论统一收拢至本主单' : '已标记关联，保持跟踪'}`,
    ],
    nextStep: '维护者与相关贡献者可直接在本主单统一跟进，无需在多单重复沟通。',
    marker: DEDUP_MARKER,
  })
}

/** Incremental context summary appended onto the canonical target Issue during consolidation. */
export function consolidatedTargetComment(input: {
  sourceNumber: number
  sourceTitle: string
  author: string
  summary: string
}): string {
  return formatGovernanceReport({
    heading: `归并自相关 Issue #${input.sourceNumber}`,
    checkName: '查重与归并检测（intake-dedup）',
    result: `已补充来自 #${input.sourceNumber} 的上下文`,
    summary: `来自 @${input.author} 提交的 Issue #${input.sourceNumber} 包含补充信息，已自动汇总至本主单：`,
    details: [`**补充摘要**：${input.summary}`],
    nextStep: '维护者与相关贡献者可直接在本主单统一跟进，无需分散讨论。',
    marker: DEDUP_MARKER,
  })
}

/** Comment posted on an accepted Issue or PR that has related or potentially conflicting items. */
export function relatedComment(input: {
  pull: boolean
  items: readonly { item: CorpusItem; note?: string }[]
  reason: string
  confidence?: 'high' | 'medium' | 'low'
}): string {
  const highConfidenceIssue = !input.pull && input.confidence === 'high'
  const heading = input.pull
    ? '关联上下文提示（可能相关或存在改动重叠）'
    : highConfidenceIssue
      ? '同根关联研判（高置信度 · 请维护者判断是否合并）'
      : '关联上下文提示'
  const details = input.items.map(({ item, note }) => `- ${refLabel(item)}（状态：${item.state}）${note ? `：${note}` : ''}`)
  const result = highConfidenceIssue
    ? '高置信度同根关联（已放行后续检查，待维护者判断是否合并）'
    : '存在关联上下文（已放行）'
  const nextStep = input.pull
    ? '当前 PR 未受阻断，将正常进入后续门禁与代码评审。请作者与维护者核对是否与上述关联条目存在改动重叠或方案冲突，如需合并或关闭请由维护者决策执行。'
    : highConfidenceIssue
      ? '当前 Issue 未受阻断，将继续推进后续规范性检查与治理流程；鉴于与上述历史/在途同根条目高度相似，请维护者判断是否需要合并/归并至主跟踪单（确认合并执行，或保持独立跟踪）。'
      : '当前 Issue 已保留开放并继续正常处理（未自动关闭）。若关联条目属于重复提交，系统将优先在较新单上自动归并/关闭，或由维护者人工合并；若关联 PR 已覆盖本诉求，欢迎前往对应 PR 协作。'
  return formatGovernanceReport({
    heading,
    checkName: '查重与关联检测（intake-dedup）',
    result,
    summary: input.reason || '检测到与当前条目相关的历史或进行中上下文，供协同参考。',
    details,
    nextStep,
    marker: DEDUP_MARKER,
  })
}
