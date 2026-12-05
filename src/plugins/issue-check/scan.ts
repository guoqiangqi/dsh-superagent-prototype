/** Deterministic scan of an issue title and body against parsed templates. It does not call a model. */
import { checkFields, fieldKey, sectionForms, type IssueField, type IssueTemplate } from './templates.ts'

const PLACEHOLDERS = ['', '_No response_', 'No response']
/** A whole answer that names no fact. A sentence that merely contains one of these words still counts. */
const UNANSWERED = /^(?:无|没有|暂无|未知|不详|待定|略|none|n\/?a|null|nil|tbd|todo|-+|\/)$/i

/** True when `value` is only a refusal to answer, such as 无 or N/A, after trailing punctuation is removed. */
export function unanswered(value: string): boolean {
  const key = value.replace(/\s+/g, '').replace(/[。．.！!？?，,、；;：:]+$/g, '')
  return UNANSWERED.test(key)
}
export interface IssueSection { label: string; text: string; checks: { label: string; checked: boolean }[] }
export interface FieldGap { label: string; reason: string }
export interface Scan {
  template?: IssueTemplate
  matchedBy: 'title' | 'sections' | 'none'
  missing: FieldGap[]
  /** Set when the chosen template has a title prefix and the issue title does not use it. */
  titlePrefix?: string
}

/** Splits Markdown into headings, ignoring headings inside fences. */
export function sectionsOf(body: string): IssueSection[] {
  const sections: IssueSection[] = []
  let fence = false
  let current: IssueSection | undefined
  const lines: string[] = []
  const flush = () => {
    if (!current) return
    const raw = lines.join('\n')
    const text = raw.replace(/<!--[\s\S]*?-->/g, '').trim()
    const checks = [...raw.matchAll(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/gm)].map(match => ({ label: match[2]!.replace(/<!--[\s\S]*?-->/g, '').trim(), checked: match[1]!.toLowerCase() === 'x' }))
    sections.push({ ...current, text, checks })
  }
  for (const line of body.split('\n')) {
    if (/^```/.test(line.trim())) { fence = !fence; lines.push(line); continue }
    const heading = !fence ? /^#{1,6}\s+(.+?)\s*$/.exec(line) : undefined
    if (heading) { flush(); lines.length = 0; current = { label: heading[1]!.trim(), text: '', checks: [] }; continue }
    if (current) lines.push(line)
  }
  flush()
  return sections
}

function compact(value: string): string {
  return value.replace(/\s+/g, '')
}

/** Maps a section key to the template field it fills. One alias may match; two different fields may not. */
function sectionMap(sections: readonly IssueSection[], template: IssueTemplate): Map<string, IssueSection> {
  const keys = checkFields(template).map(field => fieldKey(field.label))
  const candidates = new Map<string, Set<string>>()
  for (const key of keys) {
    for (const form of sectionForms(key)) {
      const targets = candidates.get(form) ?? new Set<string>()
      targets.add(key)
      candidates.set(form, targets)
    }
  }
  const names = new Map<string, string>()
  for (const [form, targets] of candidates) if (targets.size === 1) names.set(form, [...targets][0]!)
  for (const key of keys) names.set(key, key)
  const found = new Map<string, IssueSection>()
  for (const section of sections) {
    const key = fieldKey(section.label)
    let resolved = names.get(key)
    if (!resolved) {
      const targets = new Set([...sectionForms(key)].flatMap(form => {
        const name = names.get(form)
        return name ? [name] : []
      }))
      if (targets.size === 1) resolved = [...targets][0]
    }
    if (!resolved) continue
    const prior = found.get(resolved)
    found.set(resolved, prior ? { label: prior.label, text: `${prior.text}\n${section.text}`.trim(), checks: [...prior.checks, ...section.checks] } : { ...section })
  }
  return found
}

/** Title prefix match. A prefix ending in a colon may drop that colon when a bracket already closes it. */
export function titleMatches(title: string, prefix: string): boolean {
  if (!prefix) return false
  const compact = (value: string) => value.replace(/\s+/g, '')
  const titleKey = compact(title), prefixKey = compact(prefix)
  if (titleKey.startsWith(prefixKey)) return true
  if (!/[:：]$/.test(prefixKey) || prefixKey.length < 2) return false
  const stem = prefixKey.slice(0, -1)
  if (/[\]】)）]$/.test(stem)) return titleKey.startsWith(stem)
  const pattern = stem.split('').map(char => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*')
  return new RegExp(`^\\s*${pattern}(?=\\s|[:：]|$)`).test(title)
}

function requiredFields(template: IssueTemplate): IssueField[] {
  return checkFields(template).filter(field => field.required || field.requiredOptions.length)
}

function bodyMatch(sections: readonly IssueSection[], template: IssueTemplate): boolean {
  const map = sectionMap(sections, template)
  const required = requiredFields(template)
  if (required.length >= 2 && required.every(field => map.get(fieldKey(field.label)))) return true
  return !template.title && checkFields(template).some(field => map.get(fieldKey(field.label)))
}

function matchTemplate(title: string, sections: readonly IssueSection[], templates: readonly IssueTemplate[]): Pick<Scan, 'template' | 'matchedBy'> {
  const titled = templates.filter(template => titleMatches(title, template.title))
  if (titled.length) {
    const complete = titled.find(template => !fieldGaps(sections, template).length)
    return { template: complete ?? titled[0], matchedBy: 'title' }
  }
  const found = templates.filter(template => bodyMatch(sections, template))
  if (found.length !== 1) return { matchedBy: 'none' }
  return { template: found[0], matchedBy: 'sections' }
}

function blank(value: string, field: IssueField): boolean {
  const key = compact(value)
  if (field.kind === 'dropdown' && field.options.some(option => compact(option) === key)) return false
  if (key && field.value && compact(field.value) === key) return false
  if (unanswered(value)) return true
  return [field.placeholder ?? '', ...PLACEHOLDERS].some(item => compact(item) === key)
}

function gaps(field: IssueField, section: IssueSection | undefined): FieldGap[] {
  if (!field.required && !field.requiredOptions.length && !(field.kind === 'dropdown' && section)) return []
  if (!section) return [{ label: field.label, reason: '缺少此必填章节' }]
  if (field.kind === 'text') {
    const value = section.text.replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1').trim()
    return blank(value, field) ? [{ label: field.label, reason: '此必填章节为空或仅含占位内容' }] : []
  }
  if (field.kind === 'dropdown') {
    const value = section.text.split('\n').map(line => line.trim()).find(Boolean) ?? ''
    if (blank(value, field)) return field.required ? [{ label: field.label, reason: '此必填章节为空或仅含占位内容' }] : []
    const options = new Set(field.options.map(option => fieldKey(option)))
    if (!options.size || options.has(fieldKey(value))) return []
    const listed = field.options.join('、')
    return [{ label: field.label, reason: field.multiple ? `请从 ${listed} 中选择。` : `请从 ${listed} 中选择一项。` }]
  }
  const selected = (option: string) => section.checks.some(check => check.checked && fieldKey(check.label) === fieldKey(option))
  const missing = field.requiredOptions.filter(option => !selected(option)).map(option => ({ label: field.label, reason: `请勾选必选项：${option}` }))
  if (field.required && !field.options.some(selected)) missing.unshift({ label: field.label, reason: '请至少勾选一个选项' })
  return missing
}

function fieldGaps(sections: readonly IssueSection[], template: IssueTemplate): FieldGap[] {
  const map = sectionMap(sections, template)
  return checkFields(template).flatMap(field => gaps(field, map.get(fieldKey(field.label))))
}

/** Checks `body` against one template whether or not the title selected it. */
export function scanTemplate(body: string, template: IssueTemplate): FieldGap[] {
  return fieldGaps(sectionsOf(body), template)
}

/** Matches one template and lists the required fields that are missing, empty, or not selected. */
export function scanIssue(title: string, body: string, templates: readonly IssueTemplate[]): Scan {
  const sections = sectionsOf(body)
  const matched = matchTemplate(title, sections, templates)
  if (!matched.template) return { matchedBy: 'none', missing: [] }
  const titlePrefix = matched.template.title && !titleMatches(title, matched.template.title) ? matched.template.title : undefined
  return { ...matched, missing: fieldGaps(sections, matched.template), ...titlePrefix ? { titlePrefix } : {} }
}
