/** The check comments, in the wording of the reference checker. */
import type { FieldGap } from './scan.ts'
import type { IssueField, IssueTemplate } from './templates.ts'

function visibleTemplateText(value: string): string {
  return value.replace(/<!--[\s\S]*?(?:-->|$)/g, '')
}

/** Turns model or template text into one comment line: no markup, links, or mentions. */
export function escapeComment(value: string): string {
  const flat = visibleTemplateText(value).replace(/\s+/g, ' ').trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/@/g, '@\u200b')
  return flat.replace(/([\\`*_{}[\]()!#>|~])/g, '\\$1')
}

function fence(text: string, kind: 'text' | 'markdown'): string {
  const longest = text.match(/`+/g)?.reduce((length, marks) => Math.max(length, marks.length), 0) ?? 0
  return '`'.repeat(Math.max(3, longest + 1)) + (kind === 'text' ? 'text' : 'markdown')
}

// Keep choice lists outside the copyable form so they cannot become the submitted answer.
function fieldGuide(template: IssueTemplate): string {
  const lines: string[] = []
  for (const field of template.fields) {
    const label = escapeComment(field.label)
    if (!label || field.markdownBody || template.markdown) continue
    const required = field.required || field.requiredOptions.length > 0
    const choices = field.kind === 'dropdown' ? field.options : field.requiredOptions
    const visible = choices.map(escapeComment).filter(Boolean)
    const kind = field.kind === 'checkboxes' ? '必选' : field.multiple ? '可多选' : '单选'
    lines.push(`- ${label}（${required ? '必填' : '选填'}）${visible.length ? ` ${kind}，${visible.join('、')}` : ''}`)
  }
  return lines.length ? ['**填写说明**', ...lines].join('\n') : ''
}

function formBody(template: IssueTemplate): string {
  return template.fields.map(field => {
    if (field.markdownBody) return visibleTemplateText(field.markdownBody)
    const label = visibleTemplateText(field.label).trim()
    return label ? `### ${label}\n${visibleTemplateText(fieldBody(field))}`.trimEnd() : ''
  }).filter(Boolean).join('\n\n')
}

function fieldBody(field: IssueField): string {
  if (field.kind === 'checkboxes') return field.options.map(visibleTemplateText).filter(Boolean).map(option => `- [ ] ${option}`).join('\n')
  let content = field.value ?? ''
  if (field.render) {
    const marks = '`'.repeat(Math.max(3, 1 + (content.match(/`+/g)?.reduce((length, run) => Math.max(length, run.length), 0) ?? 0)))
    content = `${marks}${field.render}\n${content}\n${marks}`
  }
  return content
}

/** Fold summary: collapse spaces and escape HTML only. Headings still use {@link escapeComment}. */
function summaryName(value: string): string {
  return visibleTemplateText(value).replace(/\s+/g, ' ').trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/@/g, '@\u200b')
}

/** A collapsible copy of one template. `name` labels it when several templates are listed. */
export function templateBlock(template: IssueTemplate, shown: { title?: boolean; body?: boolean; name?: boolean } = {}): string {
  const blocks: string[] = []
  if (shown.title !== false) {
    const title = visibleTemplateText(template.title ?? '')
    const marks = fence(title, 'text')
    blocks.push(`**模板标题**\n\n${marks}\n${title}\n${marks.slice(0, -4)}`)
  }
  if (shown.body !== false) {
    const guide = fieldGuide(template)
    if (guide) blocks.push(guide)
    const body = visibleTemplateText(template.markdown ?? formBody(template)).replace(/\r\n/g, '\n').replace(/\n(?:[ \t]*\n){2,}/g, '\n\n').trim()
    const marks = fence(body, 'markdown')
    blocks.push(`**模板正文（Markdown）**\n\n${marks}\n${body}\n${marks.slice(0, -'markdown'.length)}`)
  }
  const name = shown.name ? `${summaryName(template.name)}：` : ''
  return `<details>\n<summary>${name}点击展开</summary>\n\n${blocks.join('\n\n')}\n\n</details>`
}

function sections(gaps: readonly FieldGap[], conflicts: readonly string[]): string {
  const blocks: string[] = []
  if (gaps.length) blocks.push(`#### 待补充内容\n\n${gaps.map(gap => `- **${escapeComment(gap.label)}**：${escapeComment(gap.reason)}`).join('\n')}`)
  if (conflicts.length) blocks.push(`#### 前后描述不一致\n\n${conflicts.map(item => `- ${escapeComment(item)}`).join('\n')}`)
  return blocks.join('\n\n')
}

function checkTable(result: string): string {
  return `| 检查项 | 检查结果 |\n| --- | --- |\n| **Issue 规范性检查（issue-check）** | **${result}** |`
}

const NEXT_STEP_FAIL = '**下一步建议**：请直接编辑当前 Issue 标题或正文补充上述缺失内容，保存后系统将自动重新检查并继续后续处理。'
const NEXT_STEP_PASS = '**下一步建议**：当前 Issue 已符合仓库提交规范，将进入有效性验证（沙箱复现 / 依据核验），验证通过后再进入分诊与派单流程。'

/** Pass notice. */
export function passedComment(model: boolean): string {
  const heading = model ? '### 提交内容检查：通过' : '### 提交内容规范性检查：通过'
  const summary = model ? '当前提交内容符合要求，可以继续处理。' : '模板与必填项格式校验已通过。'
  return `${heading}\n\n${checkTable('通过')}\n\n- **结论说明**：${summary}\n\n${NEXT_STEP_PASS}`
}

/** Model reading: the template in use still has gaps or contradictions. */
export function issuesComment(name: string, gaps: readonly FieldGap[], conflicts: readonly string[]): string {
  const total = gaps.length + conflicts.length
  const spot = total === 1 ? '此处需要修改。' : '以下几处需要修改。'
  const intro = name ? `当前使用模板为 **${escapeComment(name)}**，${spot}` : spot
  return `### 提交内容检查：未通过\n\n${checkTable('未通过（信息待补充）')}\n\n- **结论说明**：${intro}\n\n${sections(gaps, conflicts)}\n\n${NEXT_STEP_FAIL}`
}

/** Model reading: use a different template, which itself still has gaps or contradictions. */
export function switchComment(reason: string, template: IssueTemplate, gaps: readonly FieldGap[], conflicts: readonly string[]): string {
  const why = escapeComment(reason) || '当前内容更适合使用其他模板。'
  const lead = `### 提交内容检查：未通过\n\n${checkTable('未通过（建议切换模板）')}\n\n- **结论说明**：${why}\n\n请改用模板 **${escapeComment(template.name)}**。展开以下模板，复制后按照章节要求填入现有正文，并按下方提示调整当前内容以适配新模板。\n\n${templateBlock(template)}`
  const extra = sections(gaps, conflicts)
  return extra ? `${lead}\n\n${extra}\n\n${NEXT_STEP_FAIL}` : `${lead}\n\n${NEXT_STEP_FAIL}`
}

/** The text does not say which template applies. Every template is attached. */
export function insufficientComment(reason: string, templates: readonly IssueTemplate[]): string {
  const why = escapeComment(reason) || '现有信息不足以判断应使用哪一份模板。'
  const blocks = templates.map(template => templateBlock(template, { name: true })).join('\n\n')
  return `### 提交内容检查：未通过\n\n${checkTable('未通过（信息不足）')}\n\n- **结论说明**：${why}\n\n请补充具体内容后，从以下模板中选择一份填写。\n\n${blocks}\n\n${NEXT_STEP_FAIL}`
}

/** No model, and no template matched. */
export function unmatchedComment(templates: readonly IssueTemplate[]): string {
  const blocks = templates.map(template => templateBlock(template, { name: true })).join('\n\n')
  return `### 提交内容检查：未通过\n\n${checkTable('未通过（未匹配模板）')}\n\n- **结论说明**：当前提交未匹配仓库规定的 Issue 模板。\n\n请使用以下模板提交内容。\n\n${blocks}\n\n${NEXT_STEP_FAIL}`
}

/** Contradictions only, with no template to point at. */
export function conflictComment(conflicts: readonly string[]): string {
  const lead = conflicts.length === 1 ? '正文里有一处描述不一致，请核对后修改：' : '正文里有几处描述不一致，请核对后修改：'
  return `### 提交内容检查：未通过\n\n${checkTable('未通过（描述存在矛盾）')}\n\n- **结论说明**：${lead}\n\n${conflicts.map(item => `- ${escapeComment(item)}`).join('\n')}\n\n${NEXT_STEP_FAIL}`
}

/** No model: the matched template still has a title or field problem, and the copyable template shows the failing part. */
export function programComment(template: IssueTemplate, gaps: readonly FieldGap[]): string {
  const problems = gaps.map(gap => `- ${escapeComment(gap.label)}：${escapeComment(gap.reason)}`).join('\n')
  const block = templateBlock(template, { title: gaps.some(gap => gap.label === 'title'), body: gaps.some(gap => gap.label !== 'title') })
  return `### 提交内容规范性检查：未通过\n\n${checkTable('未通过（部分匹配模板）')}\n\n#### 原因：部分匹配现有模板\n此 Issue 已使用 **${escapeComment(template.name)}** 模板，但仍有以下未匹配项：\n\n${problems}\n\n#### 模板完善建议：${escapeComment(template.name)}\n\n${block}\n\n${NEXT_STEP_FAIL}`
}
