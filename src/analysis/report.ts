/** Unified structured Markdown report renderer for all community governance checks, gates, and diagnostics. */

export const AGENT_DISCLOSURE = 'This is by an automated agent, not a human.'

export interface GovernanceReportInput {
  /** Top-level Markdown H3 heading (without leading `### `). */
  heading: string
  /** Standardized check/stage name displayed in the summary table. */
  checkName: string
  /** Standardized check outcome displayed in the summary table. */
  result: string
  /** Concise conclusion or explanation for contributors and maintainers. */
  summary: string
  /** Optional structured detail lines (each item rendered as a bullet or preformatted line). */
  details?: readonly string[]
  /** Optional additional Markdown sections (e.g., collapsible template suggestion or troubleshooting steps). */
  extraBlocks?: readonly string[]
  /** Actionable next-step guidance telling author/maintainer what happens next or what to do. */
  nextStep?: string
  /** Optional trailing callout/disclaimer note (e.g. AI Hypothesis boundary). */
  note?: string
  /** Hidden HTML comment marker used for idempotent in-place updates. */
  marker: string
}

/**
 * Formats a consistent, scannable governance comment across all pipeline stages:
 * disclosure → heading → (checkName / result) table → summary → details → extraBlocks → nextStep → note → marker.
 */
export function formatGovernanceReport(input: GovernanceReportInput): string {
  const lines: string[] = [
    AGENT_DISCLOSURE,
    '',
    `### ${input.heading}`,
    '',
    '| 检查项 | 检查结果 |',
    '| --- | --- |',
    `| **${input.checkName}** | **${input.result}** |`,
    '',
    `- **结论说明**：${input.summary}`,
  ]

  if (input.details?.length) {
    for (const line of input.details) {
      if (!line.trim()) continue
      lines.push(line.startsWith('- ') || line.startsWith('  ') ? line : `- ${line}`)
    }
  }

  if (input.extraBlocks?.length) {
    for (const block of input.extraBlocks) {
      const trimmed = block.trim()
      if (trimmed) lines.push('', trimmed)
    }
  }

  if (input.nextStep?.trim()) {
    lines.push('', `**下一步建议**：${input.nextStep.trim()}`)
  }

  if (input.note?.trim()) {
    lines.push('', `> ${input.note.trim()}`)
  }

  lines.push('', input.marker)
  return lines.join('\n')
}
