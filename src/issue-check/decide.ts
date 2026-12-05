/** Turns a scan and an optional model reading into the label and the one reminder comment. */
import { z } from 'zod'
import { conflictComment, insufficientComment, issuesComment, passedComment, programComment, switchComment, unmatchedComment } from './comment.ts'
import { scanIssue, scanTemplate, unanswered, type FieldGap, type Scan } from './scan.ts'
import { checkFields, fieldKey, type IssueField, type IssueTemplate } from './templates.ts'

export const CHECK_MARKER = '<!-- dsh-superagent-issue-check -->'
/** The user text both hosts send to the check model. A field list is included only for required fields. */
export function issueCheckPrompt(title: string, body: string, templates: readonly IssueTemplate[]): string {
  const listed = templates.map(template => {
    const fields = template.fields.filter(field => field.required || field.requiredOptions.length)
      .map(field => `- ${field.label}${field.description ? `: ${field.description}` : ''}`).join('\n')
    return fields ? `${template.name}\n${fields}` : template.name
  }).join('\n\n')
  return [`Title: ${title}`, body, 'Templates:', listed || '(none)'].join('\n\n')
}
const DISCLOSURE = 'This is by an automated agent, not a human.'
export type CheckStatus = 'pass' | 'partial_match' | 'no_match' | 'template_error'
/** One field as the model reviewed it. `answered` already survived the evidence check. */
export interface FieldReview { label: string; status: 'answered' | 'absent'; ask: string }
export interface Analysis {
  templateFit: 'correct' | 'wrong' | 'not_applicable' | 'insufficient_info'
  templateName: string
  fields: FieldReview[]
  conflicts: string[]
}
const AnalysisSchema = z.object({
  template_fit: z.enum(['correct', 'wrong', 'not_applicable', 'insufficient_info']),
  template: z.string().optional().default(''),
  missing: z.array(z.string()).optional().default([]),
  fields: z.array(z.object({
    field: z.string(),
    status: z.enum(['answered', 'absent', 'partial']).optional(),
    evidence: z.string().optional().default(''),
    ask: z.string().optional().default(''),
  })).optional().default([]),
  conflicts: z.array(z.string()).optional().default([]),
})

/** True when `quote`, ignoring whitespace, occurs in `issue`. An answered field with no such quote does not count. */
function quoted(issue: string, quote: string): boolean {
  const needle = quote.replace(/\s+/g, '')
  return needle.length > 0 && issue.replace(/\s+/g, '').includes(needle)
}

/** Reads the model's JSON object. A template name outside the repository list is rejected so the scan stands. */
export function analysisOf(text: string, templates: readonly IssueTemplate[], issue = ''): Analysis | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1] ?? text
  const start = fenced.indexOf('{'), end = fenced.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let value: unknown
  try { value = JSON.parse(fenced.slice(start, end + 1)) } catch { return null }
  const parsed = AnalysisSchema.safeParse(value)
  if (!parsed.success) return null
  const templateName = parsed.data.template.trim()
  const named = templateName && templates.some(template => template.name === templateName)
  if (templateName && !named && (parsed.data.template_fit === 'correct' || parsed.data.template_fit === 'wrong')) return null
  const fields: FieldReview[] = []
  const seen = new Set<string>()
  const add = (label: string, status: 'answered' | 'absent', ask: string) => {
    const key = fieldKey(label)
    if (!key || seen.has(key)) return
    seen.add(key)
    fields.push({ label: label.trim(), status, ask })
  }
  for (const field of parsed.data.fields) {
    const label = field.field.trim()
    if (!label) continue
    const supported = field.status === 'answered' || field.status === 'partial'
    const evidence = field.evidence.trim()
    add(label, supported && quoted(issue, evidence) && !unanswered(evidence) ? 'answered' : 'absent', field.ask.trim())
  }
  for (const label of parsed.data.missing) add(label, 'absent', '')
  return { templateFit: parsed.data.template_fit, templateName, fields,
    conflicts: parsed.data.conflicts.map(item => item.replace(/https?:\/\/\S+|@\S+/g, '').trim()).filter(Boolean) }
}
export interface CheckInput {
  title: string
  body: string
  templates: readonly IssueTemplate[]
  analysis: Analysis | null
  /** True when this checker already commented on the issue. A later pass updates that comment. */
  previouslyCommented: boolean
}
export interface CheckDecision {
  status: CheckStatus
  passed: boolean
  /** The full comment to publish, or none when a passing issue has never been commented on. */
  text?: string
  /** The model called the scan's own template wrong. That reading is discarded and the check must run again. */
  retry?: boolean
}

/** True when an enabled check that blocks acceptance has not recorded a pass for this issue. */
export function checkBlocksAccept(enabled: boolean, blockAccept: boolean, passed: boolean | undefined): boolean {
  return enabled && blockAccept && passed !== true
}

function comment(body: string): string {
  return `${DISCLOSURE}\n\n${body}\n\n${CHECK_MARKER}`
}
function reviewOf(fields: readonly FieldReview[], label: string): FieldReview | undefined {
  const key = fieldKey(label)
  return fields.find(item => fieldKey(item.label) === key)
}
/**
 * Text gaps follow the model when it reviewed the field: a quote that shows the point is written clears a program gap,
 * and a program gap the model does not mention stays. Dropdowns and required checkboxes use the model only. With no model
 * reading, every program gap stands.
 */
function judgedGaps(template: IssueTemplate, scanMissing: readonly FieldGap[], fields: readonly FieldReview[] | null): FieldGap[] {
  return checkFields(template).flatMap(field => {
    const program = scanMissing.find(item => fieldKey(item.label) === fieldKey(field.label))
    const found = fields ? reviewOf(fields, field.label) : undefined
    if (field.kind === 'dropdown' || field.kind === 'checkboxes') {
      if (!fields) return program ? [program] : []
      if (!found || found.status === 'answered') return []
      return [{ label: field.label, reason: found.ask || program?.reason || '请按模板候选项填写' }]
    }
    return textGap(field, program, found, fields)
  })
}
function textGap(field: IssueField, program: FieldGap | undefined, found: FieldReview | undefined, fields: readonly FieldReview[] | null): FieldGap[] {
  if (!field.required) return []
  if (!fields) return program ? [program] : []
  if (found?.status === 'answered') return []
  if (!program && found?.status !== 'absent') return []
  return [{ label: field.label, reason: found?.ask || program?.reason || '请补充具体内容' }]
}
/**
 * Decides the tag and whether to remind the author.
 * A pass with no earlier comment stays silent. A pass after a failure replaces that reminder.
 * A model reading can clear a text gap by quoting text that is already in the issue, and it alone judges dropdowns and required checkboxes.
 */
export function decide(input: CheckInput): CheckDecision {
  const { templates, analysis } = input
  const scan: Scan = scanIssue(input.title, input.body, templates)
  const conflicts = (analysis?.conflicts ?? []).map(item => item.trim()).filter(Boolean)
  const publish = (passed: boolean, status: CheckStatus, text: string | undefined): CheckDecision =>
    ({ status, passed, ...text ? { text } : {} })
  const model = analysis !== null
  const pass = (status: CheckStatus = 'pass'): CheckDecision => publish(true, status, input.previouslyCommented && status !== 'template_error' ? comment(passedComment(model)) : undefined)
  if (!templates.length) {
    if (!conflicts.length) return pass('template_error')
    return publish(false, 'template_error', comment(conflictComment(conflicts)))
  }
  const named = analysis?.templateName ? templates.find(template => template.name === analysis.templateName) : undefined
  const fit = analysis?.templateFit
  if (fit === 'insufficient_info') return publish(false, 'no_match', comment(insufficientComment('', templates)))
  if (fit === 'not_applicable' || (fit === 'wrong' && !named)) {
    return conflicts.length ? publish(false, 'no_match', comment(conflictComment(conflicts))) : pass('no_match')
  }
  if (fit === 'wrong' && named && named === scan.template) return { status: 'no_match', passed: false, retry: true }
  if (fit === 'wrong' && named) {
    const missing = judgedGaps(named, scanTemplate(input.body, named), analysis?.fields ?? [])
    if (!missing.length && !conflicts.length) return pass()
    return publish(false, 'no_match', comment(switchComment('', named, missing, conflicts)))
  }
  if (!scan.template) return publish(false, 'no_match', comment(unmatchedComment(templates)))
  const title = !model && scan.titlePrefix ? [{ label: 'title', reason: `标题请以 ${scan.titlePrefix.trim()} 开头` }] : []
  const missing = [...title, ...judgedGaps(scan.template, scan.missing, model ? analysis.fields : null)]
  if (!missing.length && !conflicts.length) return pass(fit === 'wrong' ? 'no_match' : 'pass')
  if (!model) return publish(false, 'partial_match', comment(programComment(scan.template, missing)))
  return publish(false, 'partial_match', comment(issuesComment(scan.template.name, missing, conflicts)))
}
