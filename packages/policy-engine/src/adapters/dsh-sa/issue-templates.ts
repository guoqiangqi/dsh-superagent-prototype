/** Reads GitHub issue forms and Markdown templates into the fields a scan can check. */
import { parse } from 'yaml'
export { ISSUE_VERDICT_TITLES, isDocumentationIssue } from './issue-verification.ts'

export interface IssueField {
  kind: 'text' | 'dropdown' | 'checkboxes'
  label: string
  required: boolean
  options: string[]
  /** Checkbox labels the template marks required. */
  requiredOptions: string[]
  description?: string
  placeholder?: string
  /** Prefilled text, or the dropdown's default option. */
  value?: string
  /** A dropdown that accepts several options. */
  multiple?: boolean
  /** Prefilled Markdown copied whole, instead of one heading per field. */
  markdownBody?: string
  /** Fence language for a prefilled value the template asks to render as code. */
  render?: string
}
export interface IssueTemplate {
  name: string
  /** Purpose description of the template (YAML `description` or Markdown frontmatter `about`). */
  description?: string
  /** Title prefix, including its trailing space when the form has one. Empty when the template sets none. */
  title: string
  fields: IssueField[]
  /** Markdown template body, copied into the comment when the file is not a form. */
  markdown?: string
}

const OPTIONAL_HEADING = /(?:[（(\[]\s*(?:选填|可选|optional)\s*[）)\]]|(?:^|[：:])\s*(?:选填|可选|optional))\s*$/i
const INSTRUCTION = /^(?:填写说明|提交说明|使用说明|instructions|submissioninstructions)$/i
const HINT = '(?:必填|必选|选填|可选|required|mandatory|optional)'
const SECTION_SUFFIX = new RegExp(`(?:\\(${HINT}(?:[/|、]${HINT})*\\)|（${HINT}(?:[/／|、]${HINT})*）|\\[${HINT}(?:[/／|、]${HINT})*\\])+$`, 'i')
const NEGATION = /(?:非|不(?:是|为)?|无需|无须)\s*(?:必填|必选)|\b(?:not\s+(?:a\s+)?required|not\s+mandatory|non[- ](?:required|mandatory)|optional)\b/gi
const REQUIRED_MARK = /必填|必选|必须\s*(?:填写|填入|提供|选择|勾选)|\b(?:required|mandatory|must\s+(?:fill|provide|select|check))\b|^[*＊][^*＊\s]|[^*＊][*＊]\s*$/i
const ALL_REQUIRED = /(?:必须|务必|请)(?:全部|所有)(?:确认(?:且|并))?勾选/

/** Compares headings and labels with whitespace, case, and a trailing required or optional mark removed. */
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

/** Test whole options before separators, since an option itself can contain commas or enumeration marks. */
export function matchesDropdown(value: string, field: { options: readonly string[]; multiple?: boolean }): boolean {
  const answer = fieldKey(value.trim().replace(/\r?\n+/g, ','))
  const options = field.options.map(fieldKey).filter(Boolean).sort((a, b) => b.length - a.length)
  if (!field.multiple) return options.includes(answer)
  let offset = 0
  while (offset < answer.length) {
    const choice = options.find(option => answer.startsWith(option, offset)
      && (offset + option.length === answer.length || /[,，、]/.test(answer[offset + option.length]!)))
    if (!choice) return false
    offset += choice.length
    if (offset === answer.length) return true
    offset++
  }
  return false
}

/** Bilingual and slash-separated aliases of one section key. A bracketed qualifier stays whole. */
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
    const left = parenthetical[1]!, right = parenthetical[2]!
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

/** A label, description, or placeholder that explicitly says the field must be filled. */
function requiredHint(...texts: (string | undefined)[]): boolean {
  for (const text of texts) {
    if (!text) continue
    const plain = text.replace(/<!--|-->/g, '').replace(new RegExp(NEGATION.source, 'gi'), '')
    if (new RegExp(REQUIRED_MARK.source, 'i').test(plain)) return true
  }
  return false
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}
/** Keeps a template string exactly, including a trailing space or newline the author copies. Blank strings are omitted. */
function kept(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}
function listOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map(item => item.trim()) : []
}

function formFields(body: unknown): IssueField[] {
  if (!Array.isArray(body)) return []
  const fields: IssueField[] = []
  let notice = ''
  for (const item of body) {
    if (!item || typeof item !== 'object') continue
    const row = item as { type?: unknown; attributes?: { label?: unknown; options?: unknown; description?: unknown; placeholder?: unknown; value?: unknown; multiple?: unknown; default?: unknown; render?: unknown }; validations?: { required?: unknown } }
    const type = textOf(row.type)
    if (type === 'markdown') { notice = textOf(row.attributes?.value).replace(/\s+/g, ''); continue }
    const label = textOf(row.attributes?.label)
    const groupRequired = ALL_REQUIRED.test(notice)
    notice = ''
    // GitCode forms may use one unlabeled textarea as a container for the Markdown sections.
    if (!label && type !== 'textarea') continue
    const description = kept(row.attributes?.description)
    const placeholder = kept(row.attributes?.placeholder)
    let required = row.validations?.required === true || requiredHint(label, description, placeholder)
    const hint = { ...description ? { description } : {}, ...placeholder ? { placeholder } : {} }
    if (type === 'dropdown') {
      const options = listOf(row.attributes?.options)
      const index = typeof row.attributes?.default === 'number' ? row.attributes.default : -1
      fields.push({ kind: 'dropdown', label, required, options, requiredOptions: [], ...hint,
        ...row.attributes?.multiple === true ? { multiple: true } : {},
        ...options[index] ? { value: options[index] } : {} })
    } else if (type === 'checkboxes') {
      const options = Array.isArray(row.attributes?.options) ? row.attributes.options.flatMap(option => {
        if (!option || typeof option !== 'object') return []
        const box = option as { label?: unknown; required?: unknown }
        const name = textOf(box.label)
        return name ? [{ name, required: groupRequired || box.required === true || requiredHint(name) }] : []
      }) : []
      fields.push({ kind: 'checkboxes', label, required, options: options.map(option => option.name),
        requiredOptions: options.filter(option => option.required).map(option => option.name), ...hint })
    } else if (type === 'textarea' || type === 'input') {
      const value = kept(row.attributes?.value)
      const render = type === 'textarea' ? kept(row.attributes?.render) : undefined
      if (!render && requiredHint(value)) required = true
      const markdownBody = value && !render && /^#{1,6}\s+\S/m.test(value) ? value : undefined
      if (!label && !markdownBody) continue
      fields.push({ kind: 'text', label, required, options: [], requiredOptions: [], ...hint,
        ...markdownBody ? { markdownBody } : value ? { value } : {}, ...render ? { render } : {} })
    }
  }
  return fields
}

/** Optional prompts in GitCode forms can delimit a section without a Markdown heading. */
export function issueSectionLabel(line: string): string | undefined {
  const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line)
  if (heading) return heading[2]!.trim()
  if (/^ {0,3}💡\s*\S/u.test(line) && OPTIONAL_HEADING.test(line)) return line.trim()
}

function markdownFields(body: string, required = true): IssueField[] {
  const lines = body.split('\n')
  const headings: { level: number; label: string; start: number }[] = []
  let fence = false
  lines.forEach((line, index) => {
    if (/^```/.test(line.trim())) { fence = !fence; return }
    if (fence || /^ {0,3}>/.test(line) || /^\s*[-*+]\s+#/.test(line)) return
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line)
    if (heading) headings.push({ level: heading[1]!.length, label: heading[2]!.trim(), start: index })
  })
  const fields: IssueField[] = []
  const parents: { level: number; optional: boolean; instruction: boolean; explicit: boolean }[] = []
  for (let index = 0; index < headings.length; index++) {
    const heading = headings[index]!
    const keptParents = parents.filter(parent => parent.level < heading.level)
    parents.length = 0
    parents.push(...keptParents)
    const optional = OPTIONAL_HEADING.test(heading.label) || parents.some(parent => parent.optional)
    const bare = heading.label.replace(OPTIONAL_HEADING, '').replace(/\s+/g, '')
    const instruction = INSTRUCTION.test(bare) || parents.some(parent => parent.instruction)
    const explicit = requiredHint(heading.label) || parents.some(parent => parent.explicit)
    parents.push({ level: heading.level, optional, instruction, explicit })
    const child = headings[index + 1] !== undefined && headings[index + 1]!.level > heading.level
    if (instruction || child) continue
    const end = headings[index + 1]?.start ?? lines.length
    const text = lines.slice(heading.start + 1, end).join('\n').trim()
    if (!(explicit || requiredHint(text) || (required && !optional)) || !heading.label) continue
    fields.push({ kind: 'text', label: heading.label, required: true, options: [], requiredOptions: [], ...text ? { placeholder: text } : {} })
  }
  return fields
}

/** Fields the scan checks. A textarea that already contains Markdown headings is checked section by section. */
export function checkFields(template: IssueTemplate): IssueField[] {
  return template.fields.flatMap(field => field.markdownBody ? markdownFields(field.markdownBody, field.required) : [field])
}

/** Parses one template file. `config.yml` and files without a name or a field are skipped. */
export function parseTemplateFile(filename: string, source: string): IssueTemplate | undefined {
  if (/(^|\/)config\.ya?ml$/i.test(filename)) return undefined
  const text = source.trim()
  if (!text) return undefined
  let document: unknown
  let markdown = ''
  if (text.startsWith('---')) {
    const end = text.indexOf('\n---', 3)
    if (end < 0) return undefined
    document = parse(text.slice(3, end))
    markdown = text.slice(end + 4)
  } else if (/\.md$/i.test(filename)) {
    document = {}
    markdown = text
  } else document = parse(text)
  if (!document || typeof document !== 'object') return undefined
  const row = document as { name?: unknown; description?: unknown; about?: unknown; title?: unknown; body?: unknown }
  const name = textOf(row.name) || filename.replace(/\.(ya?ml|md)$/i, '')
  const description = textOf(row.description) || textOf(row.about)
  const form = formFields(row.body)
  const fields = form.length ? form : markdownFields(markdown)
  if (!name || !fields.length) return undefined
  const title = kept(row.title) ?? ''
  const body = !form.length ? kept(markdown) : undefined
  return { name, ...description ? { description } : {}, title, fields, ...body ? { markdown: body } : {} }
}
