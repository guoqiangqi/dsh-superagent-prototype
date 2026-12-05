/** Turns a scan and an optional model reading into the label and the one reminder comment, aligned with CommunityGovAgent. */
import { z } from 'zod'
import { conflictComment, insufficientComment, issuesComment, passedComment, programComment, switchComment, unmatchedComment } from './comment.ts'
import { scanIssue, scanTemplate, sectionsOf, unanswered, type FieldGap, type Scan } from './scan.ts'
import { segmentBody, type BodySegment } from './segment.ts'
import { checkFields, fieldKey, type IssueField, type IssueTemplate } from './templates.ts'

export const CHECK_MARKER = '<!-- dsh-superagent-issue-check -->'
const DISCLOSURE = 'This is by an automated agent, not a human.'
const LINK_OR_MENTION = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'*+,;=%]+|@[A-Za-z0-9][A-Za-z0-9_-]*/gi
const CONFLICT_KINDS = new Set(['version_env', 'step_result', 'expectation_inverted'])

function plain(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  const cleaned = value.replace(LINK_OR_MENTION, ' ').replace(/\s+/g, ' ').trim()
  return cleaned.length > limit ? '' : cleaned
}

function describedField(field: IssueField): Record<string, unknown> {
  const base: Record<string, unknown> = {
    label: field.label.trim(),
    description: field.description ?? '',
    required: field.required,
    type: field.kind === 'text' ? 'textarea' : field.kind,
  }
  if (field.kind === 'dropdown' || field.kind === 'checkboxes') {
    base.options = field.options
    base.required_options = field.requiredOptions
  }
  return base
}

function closedFieldsOf(template: IssueTemplate) {
  return checkFields(template)
    .filter(field => (field.kind === 'dropdown' || field.kind === 'checkboxes') && (field.required || field.requiredOptions.length > 0))
    .map(field => ({
      label: field.label.trim(),
      type: field.kind,
      description: field.description ?? '',
      options: field.options,
      required_options: field.requiredOptions,
    }))
}

function textFieldsOf(template: IssueTemplate, body: string) {
  const gaps = scanTemplate(body, template)
  const byKey = new Map(gaps.map(gap => [fieldKey(gap.label), gap.reason]))
  return checkFields(template)
    .filter(field => field.kind === 'text' && field.required)
    .map(field => {
      const reason = byKey.get(fieldKey(field.label))
      const program = reason === '缺少此必填章节' ? 'missing' : reason ? 'empty' : 'filled'
      return { label: field.label.trim(), description: field.description ?? '', program }
    })
}

/**
 * Builds the structured JSON user payload sent to the check model, aligned with CommunityGovAgent's `review_payload`:
 * includes numbered body segments (`S1..Sn`), `current_template`, `program_status`, `text_fields`, `closed_fields`,
 * `pending_fields`, and candidate `templates` with descriptions and field specs.
 */
export function issueCheckPrompt(title: string, body: string, templates: readonly IssueTemplate[]): string {
  const segments = segmentBody(body)
  if (!templates.length) return JSON.stringify({ mode: 'conflicts', issue: { title, segments } })
  const scan = scanIssue(title, body, templates)
  const current = scan.template?.name ?? null
  const programStatus = !scan.template ? 'no_match' : (!scan.missing.length && !scan.titlePrefix ? 'pass' : 'partial_match')
  const reviewed = scan.template ? textFieldsOf(scan.template, body) : []
  const described = templates.map(template => ({
    name: template.name,
    description: template.description ?? '',
    title: template.title,
    fields: checkFields(template).map(describedField),
    text_fields: textFieldsOf(template, body),
  }))
  return JSON.stringify({
    mode: 'review',
    issue: { title, segments },
    current_template: current,
    program_status: programStatus,
    text_fields: reviewed,
    closed_fields: scan.template ? closedFieldsOf(scan.template) : [],
    pending_fields: reviewed.filter(item => item.program !== 'filled'),
    templates: described,
  })
}

export type CheckStatus = 'pass' | 'partial_match' | 'no_match' | 'template_error'
/** One field as the model reviewed it. `answered` already survived the evidence check. */
export interface FieldReview { label: string; status: 'answered' | 'absent'; ask: string }
export interface Analysis {
  templateFit: 'correct' | 'wrong' | 'not_applicable' | 'insufficient_info'
  templateName: string
  reason?: string
  maintainer?: string | null
  fields: FieldReview[]
  conflicts: string[]
}

const ConflictObjectSchema = z.object({
  kind: z.string(),
  left: z.string(),
  right: z.string(),
  note: z.string(),
})

const AnalysisSchema = z.object({
  template_fit: z.enum(['correct', 'wrong', 'not_applicable', 'insufficient_info']).optional(),
  template: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  maintainer: z.string().nullable().optional(),
  missing: z.array(z.string()).optional().default([]),
  fields: z.array(z.object({
    field: z.string(),
    status: z.enum(['answered', 'absent', 'partial']).optional(),
    evidence: z.union([z.array(z.string()), z.string()]).optional().default([]),
    ask: z.string().nullable().optional(),
  })).optional().default([]),
  conflicts: z.array(z.union([ConflictObjectSchema, z.string()])).optional().default([]),
})

/** True when `quote`, ignoring whitespace, occurs in `issue`. */
function quoted(issue: string, quote: string): boolean {
  const needle = quote.replace(/\s+/g, '')
  return needle.length > 0 && issue.replace(/\s+/g, '').includes(needle)
}

/** Reads the model's JSON object. Validates segment IDs, template names, and conflict structures against the issue body. */
export function analysisOf(text: string, templates: readonly IssueTemplate[], issue = '', segments?: readonly BodySegment[]): Analysis | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1] ?? text
  const start = fenced.indexOf('{'), end = fenced.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let value: unknown
  try { value = JSON.parse(fenced.slice(start, end + 1)) } catch { return null }
  const parsed = AnalysisSchema.safeParse(value)
  if (!parsed.success) return null
  const segs = segments ?? segmentBody(issue)
  const byId = new Map(segs.map(seg => [seg.id, seg.text]))

  const conflicts: string[] = []
  for (const item of parsed.data.conflicts) {
    if (typeof item === 'string') {
      const note = plain(item, 200)
      if (note) conflicts.push(note)
      continue
    }
    if (!CONFLICT_KINDS.has(item.kind) || item.left === item.right || !byId.has(item.left) || !byId.has(item.right)) continue
    const note = plain(item.note, 200)
    if (note) conflicts.push(note)
  }

  if (!templates.length) {
    return { templateFit: 'not_applicable', templateName: '', reason: '', maintainer: null, fields: [], conflicts }
  }
  const fit = parsed.data.template_fit
  if (!fit) return null
  const templateName = (parsed.data.template ?? '').trim()
  const named = Boolean(templateName) && templates.some(template => template.name === templateName)
  if (fit === 'correct' && !named) return null
  if (fit === 'wrong' && templateName && !named) return null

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
    let hasEvidence = false
    if (Array.isArray(field.evidence)) {
      const cited = field.evidence.map(id => byId.get(id)).filter((seg): seg is string => typeof seg === 'string' && seg.trim().length > 0)
      hasEvidence = cited.length > 0 && cited.some(seg => !unanswered(seg))
    } else {
      const evidence = field.evidence.trim()
      hasEvidence = quoted(issue, evidence) && !unanswered(evidence)
    }
    const ask = plain(field.ask ?? '', 200)
    add(label, supported && hasEvidence ? 'answered' : 'absent', ask)
  }
  for (const label of parsed.data.missing) add(label, 'absent', '')

  const reason = plain(parsed.data.reason ?? '', 500)
  const maintainer = parsed.data.maintainer ? plain(parsed.data.maintainer, 500) || null : null
  return { templateFit: fit, templateName: named ? templateName : '', ...(reason ? { reason } : {}), ...(maintainer ? { maintainer } : {}), fields, conflicts }
}

export interface AssessmentSnapshot {
  template: string
  sections: Record<string, string>
  fields: Record<string, { label: string; status: 'answered' | 'absent'; ask: string }>
}

function requiredSectionTexts(template: IssueTemplate, body: string): Record<string, string> {
  const byKey = new Map(sectionsOf(body).map(section => [fieldKey(section.label), section.text.replace(/\s+/g, ' ').trim()]))
  const out: Record<string, string> = {}
  for (const field of checkFields(template)) {
    if (field.kind !== 'text' || !field.required) continue
    const key = fieldKey(field.label)
    out[key] = byKey.get(key) ?? ''
  }
  return out
}

/** Captures normalized required-section texts and field verdicts so unchanged sections stay stable across edits. */
export function buildSnapshot(template: IssueTemplate | undefined, body: string, analysis: Analysis | null): AssessmentSnapshot | undefined {
  if (!template || !analysis || analysis.templateFit !== 'correct' || analysis.templateName !== template.name) return undefined
  const sections = requiredSectionTexts(template, body)
  const fields: AssessmentSnapshot['fields'] = {}
  for (const field of analysis.fields) {
    const key = fieldKey(field.label)
    if (!(key in sections)) continue
    fields[key] = { label: field.label, status: field.status, ask: field.ask }
  }
  return { template: template.name, sections, fields }
}

/** Carries forward previously confirmed verdicts on required sections whose text did not change. */
export function overlaySnapshot(analysis: Analysis | null, snapshot: AssessmentSnapshot | undefined, templates: readonly IssueTemplate[], body: string): Analysis | null {
  if (!analysis || !snapshot || analysis.templateFit !== 'correct' || analysis.templateName !== snapshot.template) return analysis
  const template = templates.find(item => item.name === snapshot.template)
  if (!template) return analysis
  const current = requiredSectionTexts(template, body)
  const fields = [...analysis.fields]
  const index = new Map(fields.map((item, pos) => [fieldKey(item.label), pos]))
  for (const [key, prior] of Object.entries(snapshot.fields)) {
    if (current[key] !== snapshot.sections[key]) continue
    const pos = index.get(key)
    if (prior.status === 'answered' && current[key]) {
      const carried: FieldReview = { label: prior.label, status: 'answered', ask: '' }
      if (pos !== undefined) fields[pos] = carried
      else { index.set(key, fields.length); fields.push(carried) }
    } else if (prior.status === 'absent' && pos === undefined) {
      index.set(key, fields.length)
      fields.push({ label: prior.label, status: 'absent', ask: prior.ask })
    }
  }
  return { ...analysis, fields }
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
  const exact = fields.find(item => item.label === label)
  if (exact) return exact
  const key = fieldKey(label)
  return fields.find(item => fieldKey(item.label) === key)
}
/**
 * Text gaps follow the model when it reviewed the field: valid evidence clears a program gap,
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
      return [{ label: field.label, reason: found.ask || field.description || program?.reason || '请按模板候选项填写' }]
    }
    return textGap(field, program, found, fields)
  })
}
function textGap(field: IssueField, program: FieldGap | undefined, found: FieldReview | undefined, fields: readonly FieldReview[] | null): FieldGap[] {
  if (!field.required) return []
  if (!fields) return program ? [program] : []
  if (found?.status === 'answered') return []
  if (!program && found?.status !== 'absent') return []
  return [{ label: field.label, reason: found?.ask || field.description || program?.reason || '请补充具体内容' }]
}

/**
 * Decides the tag and whether to remind the author, aligned with CommunityGovAgent's `decide_review`.
 * A pass with no earlier comment stays silent. A pass after a failure replaces that reminder.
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
  if (fit === 'insufficient_info') return publish(false, 'no_match', comment(insufficientComment(analysis?.reason ?? '', templates)))
  if (fit === 'not_applicable' || (fit === 'wrong' && !named)) {
    return conflicts.length ? publish(false, 'no_match', comment(conflictComment(conflicts))) : pass('no_match')
  }
  if (fit === 'wrong' && named && named === scan.template) return { status: 'no_match', passed: false, retry: true }
  if (fit === 'wrong' && named) {
    const missing = judgedGaps(named, scanTemplate(input.body, named), analysis?.fields ?? [])
    if (!missing.length && !conflicts.length) return pass()
    return publish(false, 'no_match', comment(switchComment(analysis?.reason ?? '', named, missing, conflicts)))
  }
  const active = fit === 'correct' && named ? named : scan.template
  if (!active) return publish(false, 'no_match', comment(unmatchedComment(templates)))
  const baseMissing = active === scan.template ? scan.missing : scanTemplate(input.body, active)
  const title = !model && scan.titlePrefix ? [{ label: 'title', reason: `标题请以 ${scan.titlePrefix.trim()} 开头` }] : []
  const missing = [...title, ...judgedGaps(active, baseMissing, model ? analysis.fields : null)]
  if (!missing.length && !conflicts.length) return pass('pass')
  if (!model) return publish(false, 'partial_match', comment(programComment(active, missing)))
  return publish(false, 'partial_match', comment(issuesComment(active.name, missing, conflicts)))
}
