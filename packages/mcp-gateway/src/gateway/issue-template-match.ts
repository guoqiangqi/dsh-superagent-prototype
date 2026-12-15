/**
 * Match an Issue title and body to repository templates the same way SA `issue-check` does.
 *
 * Title prefix wins. A body-only match is accepted only when it is unambiguous:
 * a titled template matches by body only if every required section is present and
 * there are at least two of them. A single incidental heading such as 「问题描述」
 * must not select a different template and mark the issue ready to submit.
 */
import type { RepoIssueTemplateSummary } from '../types.ts'

export interface IssueTemplateScan {
  readonly template?: RepoIssueTemplateSummary
  readonly matchedBy: 'title' | 'sections' | 'none'
  readonly missingFields: readonly string[]
  /** Set when the chosen template declares a title prefix the title does not use. */
  readonly titlePrefix?: string
}

const HINT = '(?:必填|必选|选填|可选|required|mandatory|optional)'
const SECTION_SUFFIX = new RegExp(`(?:\\(${HINT}(?:[/|、]${HINT})*\\)|（${HINT}(?:[/／|、]${HINT})*）|\\[${HINT}(?:[/／|、]${HINT})*\\])+$`, 'i')
const UNANSWERED = /^(?:无|没有|暂无|未知|不详|待定|略|待填|待补充|none|n\/?a|null|nil|tbd|todo|-+|\/)$/i
const PLACEHOLDERS = ['', '_noresponse_', 'noresponse', '请填写', '请在此填写']

interface IssueSection {
  readonly label: string
  readonly text: string
}

/** Compares headings and labels with whitespace, case, and a trailing required mark removed. */
export function fieldKey(text: string): string {
  let label = text.replace(/[*_`]/g, '').replace(/\s+/g, '').toLowerCase()
    .replaceAll('（', '(').replaceAll('）', ')').replaceAll('／', '/')
  while (label) {
    const stripped = label.replace(/[:：]+$/, '').replace(SECTION_SUFFIX, '')
    if (!stripped || stripped === label) return label
    label = stripped
  }
  return label
}

/** Bilingual and slash-separated aliases of one section key. */
export function sectionForms(key: string): Set<string> {
  const language = (part: string): 'zh' | 'en' | undefined => {
    if (/[()[\]]/.test(part)) return undefined
    const chinese = /[\u3400-\u9fff]/.test(part)
    const english = /[a-z]/.test(part)
    if (chinese && !english) return 'zh'
    if (english && !chinese) return 'en'
    return undefined
  }
  const forms = new Set<string>([key])
  let pair: [string, string] | undefined
  const parenthetical = /^([^()]+)\(([^()]+)\)$/.exec(key)
  if (parenthetical) {
    const left = parenthetical[1]!
    const right = parenthetical[2]!
    if (new Set([language(left), language(right)]).size === 2 && language(left) && language(right)) pair = [left, right]
  } else {
    const parts = key.split('/')
    const languages = parts.map(language)
    const switches = languages.flatMap((item, index) => index > 0 && item !== languages[index - 1] ? [index] : [])
    if (languages.every(item => item) && new Set(languages).size === 2 && switches.length === 1) {
      const cut = switches[0]!
      pair = [parts.slice(0, cut).join('/'), parts.slice(cut).join('/')]
    }
  }
  if (pair) {
    const [left, right] = pair
    for (const form of [left, right, `${left}/${right}`, `${right}/${left}`, `${left}(${right})`, `${right}(${left})`]) forms.add(form)
  }
  for (const form of [...forms]) {
    if (/[()[\]]/.test(form)) continue
    for (const part of form.split('/')) if (part) forms.add(part)
  }
  return forms
}

export function titleMatches(title: string, prefix: string): boolean {
  if (!prefix.trim()) return false
  const compact = (value: string) => value.replace(/\s+/g, '').toLowerCase()
  const titleKey = compact(title)
  const prefixKey = compact(prefix)
  if (titleKey.startsWith(prefixKey)) return true
  if (!/[:：]$/.test(prefixKey) || prefixKey.length < 2) return false
  const stem = prefixKey.slice(0, -1)
  return /[\]】)）]$/.test(stem) && titleKey.startsWith(stem)
}

function sectionsOf(body: string): IssueSection[] {
  const sections: IssueSection[] = []
  let fence = false
  let current: { label: string } | undefined
  const lines: string[] = []
  const flush = () => {
    if (!current) return
    sections.push({ label: current.label, text: lines.join('\n').trim() })
  }
  for (const line of body.split('\n')) {
    if (/^```/.test(line.trim())) {
      fence = !fence
      if (current) lines.push(line)
      continue
    }
    const heading = !fence ? /^#{1,6}\s+(.+?)\s*$/.exec(line) : undefined
    if (heading) {
      flush()
      lines.length = 0
      current = { label: heading[1]!.trim() }
      continue
    }
    if (current) lines.push(line)
  }
  flush()
  return sections
}

function mapsTo(sectionLabel: string, fieldLabel: string): boolean {
  const forms = sectionForms(fieldKey(fieldLabel))
  const sectionKey = fieldKey(sectionLabel)
  if (forms.has(sectionKey)) return true
  for (const form of sectionForms(sectionKey)) {
    if (forms.has(form)) return true
  }
  return false
}

function assignedSections(
  sections: readonly IssueSection[],
  template: RepoIssueTemplateSummary,
): Map<string, string> {
  const found = new Map<string, string>()
  for (const section of sections) {
    const hits = template.requiredFields.filter(field => mapsTo(section.label, field))
    if (hits.length !== 1) continue
    const field = hits[0]!
    const prior = found.get(field)
    found.set(field, prior ? `${prior}\n${section.text}`.trim() : section.text)
  }
  return found
}

function filled(text: string): boolean {
  const value = text.replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1').trim()
  const compact = value.replace(/\s+/g, '')
  if (UNANSWERED.test(compact.replace(/[。．.！!？?，,、；;：:]+$/g, ''))) return false
  if (PLACEHOLDERS.includes(compact.toLowerCase())) return false
  return compact.replace(/[-*_`>]/g, '').length >= 3
}

function missingFields(sections: readonly IssueSection[], template: RepoIssueTemplateSummary): string[] {
  const assigned = assignedSections(sections, template)
  return template.requiredFields.filter(field => {
    const text = assigned.get(field)
    return text === undefined || !filled(text)
  })
}

function bodyMatch(sections: readonly IssueSection[], template: RepoIssueTemplateSummary): boolean {
  const assigned = assignedSections(sections, template)
  const required = template.requiredFields
  if (required.length >= 2 && required.every(field => assigned.has(field) && filled(assigned.get(field) ?? ''))) return true
  return !template.titlePrefix && required.some(field => assigned.has(field) && filled(assigned.get(field) ?? ''))
}

export function matchIssueTemplate(
  title: string,
  body: string,
  templates: readonly RepoIssueTemplateSummary[],
): IssueTemplateScan {
  const sections = sectionsOf(body)
  const titled = templates.filter(template => template.titlePrefix && titleMatches(title, template.titlePrefix))
  if (titled.length > 0) {
    const complete = titled.find(template => missingFields(sections, template).length === 0)
    const template = complete ?? titled[0]!
    return { template, matchedBy: 'title', missingFields: missingFields(sections, template) }
  }
  const found = templates.filter(template => bodyMatch(sections, template))
  if (found.length !== 1) return { matchedBy: 'none', missingFields: [] }
  const template = found[0]!
  const titlePrefix = template.titlePrefix && !titleMatches(title, template.titlePrefix) ? template.titlePrefix : undefined
  return {
    template,
    matchedBy: 'sections',
    missingFields: missingFields(sections, template),
    ...(titlePrefix ? { titlePrefix } : {}),
  }
}
