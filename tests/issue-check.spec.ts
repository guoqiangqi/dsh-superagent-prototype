/** Issue template scanning and the reminder a failed check posts. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { IssueCheckDispatch } from '../src/app/issue-check-dispatch.ts'
import { ForgeRegistry, publishMarkedComment, type Forge, type ForgeComment } from '../src/hosting/forge.ts'
import type { Commands } from '../src/infra/commands.ts'
import { SettingsSchema } from '../src/policy.ts'
import { analysisOf, buildSnapshot, checkBlocksAccept, decide, issueCheckPrompt, overlaySnapshot } from '../src/plugins/issue-check/decide.ts'
import { issueCheckRelay } from '../src/app/notices.ts'
import { segmentBody } from '../src/plugins/issue-check/segment.ts'
import { parseTemplateFile, type IssueTemplate } from '../src/plugins/issue-check/templates.ts'
import { reviewRounds } from '../src/plugins/review/registry.ts'

const FORM = `name: 需求申请
title: "[需求]: "
body:
  - type: markdown
    attributes:
      value: 说明
  - type: textarea
    attributes:
      label: 需求描述
    validations:
      required: true
  - type: dropdown
    attributes:
      label: 优先级
      options: ["高", "低"]
    validations:
      required: true
  - type: checkboxes
    attributes:
      label: 确认
      options:
        - label: 我已检索过已有 Issue
          required: true
`
const templates = (): IssueTemplate[] => [parseTemplateFile('feature.yml', FORM)!]

it.each([false, true])('validates every dropdown choice including multi-line answers (multiple=%s)', multiple => {
  const template = parseTemplateFile('experience.yml', `name: 体验需求
title: "[体验需求]: "
body:
  - type: dropdown
    attributes:
      label: 阶段
      multiple: ${multiple}
      options:
        - 感知学习（了解基础概念、查阅开发资料等）
        - 算子编译
    validations:
      required: true`)!
  const check = (choice: string) => decide({ title: '[体验需求]: 查阅示例', body: '### 阶段\n' + choice,
    templates: [template], previouslyCommented: false, analysis: null }).passed
  expect(check('算子调用')).toBe(false)
  expect(check('算子编译')).toBe(true)
  expect(check('算子编译\n算子调用')).toBe(false)
  expect(check('感知学习（了解基础概念、查阅开发资料等）, 算子编译')).toBe(multiple)
  expect(check('感知学习（了解基础概念、查阅开发资料等）\n算子编译')).toBe(multiple)
})

it('checks required Markdown fields inside an unlabeled documentation textarea and ignores optional hints', () => {
  const body = `####  一、文档链接 （必填）
<!-- 请给出有问题的文档链接 -->

####  二、问题文档片段 （必填）
<!-- 请给出问题文档片段或截图 -->

💡 存在的问题（选填）`
  const template = parseTemplateFile('documentation.yml', `name: Documentation|文档反馈
title: "[Documentation|文档反馈]: "
body:
  - type: textarea
    attributes:
      label:
      description: 提供尽可能多的信息描述产生了什么问题
      value: |
${body.replace(/^/gm, '        ')}
    validations:
      required: true`)
  expect(template).toBeDefined()
  const check = (body: string) => decide({ title: '[Documentation|文档反馈]: 文档公式有误', body,
    templates: [template!], analysis: null, previouslyCommented: false })
  const empty = check(body)
  expect(empty.passed).toBe(false)
  expect(empty.text).toContain('一、文档链接')
  expect(empty.text).toContain('二、问题文档片段')
  const linked = body.replace('<!-- 请给出有问题的文档链接 -->', 'https://example.org/docs')
  expect(check(linked + '\n这里是选填的修改建议').passed).toBe(false)
  expect(check(linked.replace('<!-- 请给出问题文档片段或截图 -->', '将索引范围写成了闭区间')).passed).toBe(true)
})

const filled = `## 需求描述\n导出 CSV\n## 优先级\n高\n## 确认\n- [x] 我已检索过已有 Issue\n`

it('records a wrong title prefix without a model, and ignores that prefix once a model accepts the template', () => {
  const program = decide({ title: '增加导出', body: filled, templates: templates(), analysis: null, previouslyCommented: false })
  expect(program).toMatchObject({ passed: false, status: 'partial_match' })
  expect(program.text).toContain('### 提交内容规范性检查：未通过')
  expect(program.text).toContain('标题请以')
  expect(program.text).toContain('```text\n[需求]: \n```')
  expect(program.text).toContain('<details>')
  const model = decide({ title: '增加导出', body: filled, templates: templates(), analysis: {
    templateFit: 'correct', templateName: '需求申请', fields: [], conflicts: [],
  }, previouslyCommented: false })
  expect(model).toMatchObject({ passed: true, status: 'pass' })
  expect(model.text).toBeUndefined()
})

it('reminds the author when a required section is only a placeholder, and replaces that reminder after a pass', () => {
  const failed = decide({ title: '[需求]: 增加导出', body: filled.replace('导出 CSV', '_No response_'), templates: templates(), analysis: null, previouslyCommented: false })
  expect(failed.passed).toBe(false)
  expect(failed.text).toContain('### 提交内容规范性检查：未通过')
  expect(failed.text).toContain('需求描述')
  expect(failed.text).toContain('#### 模板完善建议：')
  expect(failed.text).toContain('<!-- dsh-superagent-issue-check -->')
  const passed = decide({ title: '[需求]: 增加导出', body: filled, templates: templates(), analysis: null, previouslyCommented: true })
  expect(passed.text).toContain('### 提交内容规范性检查：通过')
  expect(passed.text).not.toContain('当前提交内容符合要求')
  const reviewed = decide({ title: '[需求]: 增加导出', body: filled, templates: templates(), analysis: {
    templateFit: 'correct', templateName: '需求申请', fields: [], conflicts: [],
  }, previouslyCommented: true })
  expect(reviewed.text).toContain('### 提交内容检查：通过')
  expect(reviewed.text).toContain('当前提交内容符合要求，可以继续处理。')
})

it('keeps placeholder instructions out of the copyable template', () => {
  const form = `name: 缺陷
title: "[Bug]: "
body:
  - type: textarea
    attributes:
      label: 环境
      placeholder: |
        - 版本：
        - Source：GitHub（选填）
    validations:
      required: true
`
  const decision = decide({ title: '[Bug]: 启动失败', body: '', templates: [parseTemplateFile('bug.yml', form)!], analysis: null, previouslyCommented: false })
  expect(decision.text).toContain('环境（必填）')
  expect(decision.text).not.toContain('Source：GitHub')
})

it('asks for a template when the title and body match none', () => {
  const decision = decide({ title: 'hello', body: 'just text', templates: templates(), analysis: null, previouslyCommented: false })
  expect(decision.passed).toBe(false)
  expect(decision.text).toContain('请使用以下模板提交内容。')
  expect(decision.text).toContain('需求申请：点击展开')
})

it('keeps a missing text field the scan found when the model names another gap', () => {
  const decision = decide({ title: '[需求]: 增加导出', body: filled.replace('导出 CSV', ''), templates: templates(), analysis: {
    templateFit: 'correct', templateName: '需求申请', fields: [{ label: '优先级', status: 'absent', ask: '' }], conflicts: ['步骤写已完成，结果写无法复现'],
  }, previouslyCommented: false })
  expect(decision.text).toContain('### 提交内容检查：未通过')
  expect(decision.text).toContain('当前使用模板为')
  expect(decision.text).toContain('需求描述')
  expect(decision.text).toContain('优先级')
  expect(decision.text).toContain('#### 前后描述不一致')
  expect(decision.text).not.toContain('@')
})

it('lets a quoted model reading clear a text gap, and ignores an unmatched dropdown unless the model rejects it', () => {
  const rewritten = filled.replace('## 需求描述\n导出 CSV\n', '## 背景\n导出 CSV\n')
  const cleared = decide({ title: '[需求]: 增加导出', body: rewritten, templates: templates(), analysis: {
    templateFit: 'correct', templateName: '需求申请', fields: [{ label: '需求描述', status: 'answered', ask: '' }], conflicts: [],
  }, previouslyCommented: false })
  expect(cleared).toMatchObject({ passed: true, status: 'pass' })
  const wrongChoice = filled.replace('\n高\n', '\n中\n')
  const silent = decide({ title: '[需求]: 增加导出', body: wrongChoice, templates: templates(), analysis: {
    templateFit: 'correct', templateName: '需求申请', fields: [], conflicts: [],
  }, previouslyCommented: false })
  expect(silent.passed).toBe(true)
  const rejected = decide({ title: '[需求]: 增加导出', body: wrongChoice, templates: templates(), analysis: {
    templateFit: 'correct', templateName: '需求申请', fields: [{ label: '优先级', status: 'absent', ask: '请从候选项中选择' }], conflicts: [],
  }, previouslyCommented: false })
  expect(rejected.text).toContain('优先级')
  expect(decide({ title: '[需求]: 增加导出', body: wrongChoice, templates: templates(), analysis: null, previouslyCommented: false }).text).toContain('优先级')
})

it('discards a model result that says the already selected template is the wrong one', () => {
  const decision = decide({ title: '[需求]: 增加导出', body: filled, templates: templates(), analysis: {
    templateFit: 'wrong', templateName: '需求申请', fields: [], conflicts: [],
  }, previouslyCommented: false })
  expect(decision.retry).toBe(true)
  expect(decision.text).toBeUndefined()
})

it('counts an answered field only when its quote appears in the issue', () => {
  const quoted = analysisOf('{"template_fit":"correct","template":"需求申请","fields":[{"field":"需求描述","status":"answered","evidence":"导出 CSV"}],"conflicts":[]}', templates(), '导出 CSV')
  expect(quoted?.fields).toEqual([{ label: '需求描述', status: 'answered', ask: '' }])
  const bare = analysisOf('{"template_fit":"correct","template":"需求申请","fields":[{"field":"需求描述","status":"answered","evidence":"没写过"}],"conflicts":[]}', templates(), '导出 CSV')
  expect(bare?.fields).toEqual([{ label: '需求描述', status: 'absent', ask: '' }])
})

it('passes silently when the repository has no templates and the text does not contradict itself', () => {
  expect(decide({ title: 'hello', body: 'just text', templates: [], analysis: null, previouslyCommented: false }).text).toBeUndefined()
})

it('rejects a model template that the repository does not list', () => {
  expect(analysisOf('{"template_fit":"correct","template":"不存在","fields":[],"conflicts":[]}', templates())).toBeNull()
})

it('blocks acceptance until a stored check has passed', () => {
  expect(checkBlocksAccept(true, true, undefined)).toBe(true)
  expect(checkBlocksAccept(true, true, false)).toBe(true)
  expect(checkBlocksAccept(true, true, true)).toBe(false)
  expect(checkBlocksAccept(false, true, false)).toBe(false)
  expect(checkBlocksAccept(true, false, false)).toBe(false)
})

it('keeps a pipe in the fold name and escapes it in the heading', () => {
  const form = `name: "Requirement | 需求建议"
title: "[需求]: "
body:
  - type: textarea
    attributes:
      label: 需求描述
    validations:
      required: true
`
  const template = parseTemplateFile('feature.yml', form)!
  const failed = decide({ title: '[需求]: 增加导出', body: '## 需求描述\n_No response_\n', templates: [template], analysis: null, previouslyCommented: false })
  expect(failed.text).toContain('此 Issue 已使用 **Requirement \\| 需求建议** 模板')
  expect(failed.text).toContain('#### 模板完善建议：Requirement \\| 需求建议')
  expect(failed.text).toContain('<summary>点击展开</summary>')
  const unmatched = decide({ title: 'hello', body: 'just text', templates: [template], analysis: null, previouslyCommented: false })
  expect(unmatched.text).toContain('<summary>Requirement | 需求建议：点击展开</summary>')
  expect(unmatched.text).not.toContain('Requirement \\| 需求建议：点击展开')
})

it('rejects a required section that only says there is no answer, and keeps a sentence that uses the same word', () => {
  const form = `name: 需求
title: "[需求]: "
body:
  - type: textarea
    attributes:
      label: "Origin / 信息来源 (Mandatory / 必填)"
    validations:
      required: true
`
  const template = parseTemplateFile('feature.yml', form)!
  const empty = decide({ title: '[需求]: 接入', body: '## 信息来源\n无\n', templates: [template], analysis: null, previouslyCommented: false })
  expect(empty.passed).toBe(false)
  expect(empty.text).toContain('信息来源')
  expect(empty.text).toContain('此必填章节为空或仅含占位内容')
  const told = decide({ title: '[需求]: 接入', body: '## 信息来源\n目前没有外部用户提出，是维护者自己的需求\n', templates: [template], analysis: null, previouslyCommented: false })
  expect(told.passed).toBe(true)
  const quoted = analysisOf('{"template_fit":"correct","template":"需求","fields":[{"field":"Origin / 信息来源 (Mandatory / 必填)","status":"answered","evidence":"无"}],"conflicts":[]}', [template], '无')
  expect(quoted?.fields[0]?.status).toBe('absent')
})

it('copies a prefilled markdown value whole and checks its headings', () => {
  const form = `name: 方案
title: "[需求]: "
body:
  - type: textarea
    attributes:
      label: 方案
      description: 按章节填写
      value: |
        ## 背景
        请填写背景
    validations:
      required: true
`
  const decision = decide({ title: '[需求]: 接入', body: '## 方案\n还没写\n', templates: [parseTemplateFile('plan.yml', form)!], analysis: null, previouslyCommented: false })
  expect(decision.text).toContain('缺少此必填章节')
  expect(decision.text).toContain('背景')
  expect(decision.text).not.toContain('按章节填写')
  expect(decision.text).toContain('## 背景\n请填写背景')
  expect(decision.text).not.toContain('### 方案')
})

it('marks every checkbox required when the preceding note says to check them all', () => {
  const form = `name: 确认单
title: "[需求]: "
body:
  - type: markdown
    attributes:
      value: 请全部勾选
  - type: checkboxes
    attributes:
      label: 确认
      options:
        - label: 已阅读
  - type: textarea
    attributes:
      label: 说明
    validations:
      required: true
`
  const decision = decide({ title: 'hello', body: 'just text', templates: [parseTemplateFile('check.yml', form)!], analysis: null, previouslyCommented: false })
  expect(decision.text).toContain('确认（必填） 必选，已阅读')
  expect(decision.text).toContain('- [ ] 已阅读\n')
})

it('asks the model path to add concrete content when a text gap has no question', () => {
  const decision = decide({ title: '[需求]: 增加导出', body: filled, templates: templates(), analysis: {
    templateFit: 'correct', templateName: '需求申请', fields: [{ label: '需求描述', status: 'absent', ask: '' }], conflicts: [],
  }, previouslyCommented: false })
  expect(decision.text).toContain('请补充具体内容')
})

it('counts review comments per agent across commits', () => {
  const bodies = ['<!-- dsh-superagent-review:correctness:aaa -->', '<!-- dsh-superagent-review:correctness:bbb -->', '<!-- dsh-superagent-review:security:aaa -->']
  expect(reviewRounds(bodies, 'correctness')).toBe(2)
  expect(reviewRounds(bodies, 'security')).toBe(1)
  expect(reviewRounds(bodies, 'maintainability')).toBe(0)
})

it('inherits the DSH default model in IssueCheckDispatch when provider and model are empty', async () => {
  const ctx = new Context()
  const called: { provider: string; model: string }[] = []
  ctx.reflect.provide('sessionController', { modelCatalog: async () => ({ default: { provider: 'moark', model: 'deepseek-v4.1-flash' } }) })
  ctx.reflect.provide('superagentIssueCheck', {
    analyze: async (model: { provider: string; model: string }) => {
      called.push(model)
      return JSON.stringify({ template_fit: 'correct', template_name: 'Bug', fields: [], conflicts: [] })
    },
  })
  const kv = new Map<string, unknown>()
  const forge: Forge = {
    source: 'github', hostLabel: 'GitHub', repository: 'acme/demo', login: 'bot',
    load: async () => ({ number: 1, title: '[Bug]: crash', body: '## 问题描述\nboom', state: 'open', user: { login: 'dev' }, labels: [], assignees: [] }),
    comments: async () => [], changedPaths: async () => [], maintainers: async () => '',
    readFile: async () => '---\nname: Bug\n---\n## 问题描述\n',
    listDirectory: async () => [{ name: 'bug.md', path: '.github/ISSUE_TEMPLATE/bug.md', type: 'file' }],
    comment: async () => {}, updateComment: async () => {}, addAssignee: async () => {}, setLabels: async () => {},
    closeIssue: async () => {}, closePull: async () => {}, merge: async () => ({ merged: true }),
    loadOpenPull: async () => undefined, pullFiles: async () => [],
    reviewHistory: async () => ({ markers: [], history: '', discussion: [] }), publishReview: async () => 0,
    prepareReviewWorktree: async () => '/tmp',
  }
  const dispatch = new IssueCheckDispatch(
    ctx, () => ({}) as Commands,
    { get: k => kv.get(String(k)) as never, set: (k, v) => { kv.set(String(k), v) }, keys: () => [] },
    () => SettingsSchema.parse({ issueCheck: { enabled: true, model: null } }),
    new AbortController().signal, () => {}, undefined, new ForgeRegistry({ github: () => forge }),
  )
  await dispatch.run(1, false, 'github')
  expect(called).toEqual([{ provider: 'moark', model: 'deepseek-v4.1-flash' }])
})

it('builds CommunityGovAgent-aligned segmented JSON payload and parses segment-id evidence, structured conflicts, and reasons', () => {
  const form = `name: 缺陷报告
description: 提交程序缺陷和复现步骤
title: "[Bug]: "
body:
  - type: textarea
    attributes:
      label: 问题描述
      description: 说明触发条件与实际报错
    validations:
      required: true
  - type: dropdown
    attributes:
      label: 严重程度
      options: ["高", "低"]
    validations:
      required: true
`
  const tmpl = parseTemplateFile('bug.yml', form)!
  expect(tmpl.description).toBe('提交程序缺陷和复现步骤')
  const body = '## 背景\n点击导出后报错 500。\n\n```sh\nnpm test\n```\n\n- 步骤一\n- 步骤二'
  const segs = segmentBody(body)
  expect(segs.map(s => [s.id, s.kind])).toEqual([['S1', 'heading'], ['S2', 'paragraph'], ['S3', 'code'], ['S4', 'list']])
  const payload = JSON.parse(issueCheckPrompt('导出失败', body, [tmpl])) as Record<string, unknown>
  expect(payload).toMatchObject({ mode: 'review', current_template: null, program_status: 'no_match' })
  expect((payload.templates as { description: string }[])[0]?.description).toBe('提交程序缺陷和复现步骤')
  const parsed = analysisOf(JSON.stringify({
    template_fit: 'correct',
    template: '缺陷报告',
    reason: '正文已在背景中说明报错',
    maintainer: null,
    fields: [
      { field: '问题描述', status: 'answered', evidence: ['S2'], ask: '' },
      { field: '严重程度', status: 'absent', evidence: [], ask: '请选择问题严重程度' },
    ],
    conflicts: [
      { kind: 'step_result', left: 'S2', right: 'S4', note: '参见 https://example.com/a此处前后矛盾' },
      { kind: 'step_result', left: 'S2', right: 'S2', note: '同片段应被忽略' },
    ],
  }), [tmpl], body)
  expect(parsed).toMatchObject({
    templateFit: 'correct',
    templateName: '缺陷报告',
    reason: '正文已在背景中说明报错',
    fields: [
      { label: '问题描述', status: 'answered', ask: '' },
      { label: '严重程度', status: 'absent', ask: '请选择问题严重程度' },
    ],
    conflicts: ['参见 此处前后矛盾'],
  })
  // Even when scan.template is undefined, fit='correct' uses the model's template and reports its gaps/conflicts.
  const decision = decide({ title: '导出失败', body, templates: [tmpl], analysis: parsed, previouslyCommented: false })
  expect(decision.passed).toBe(false)
  expect(decision.status).toBe('partial_match')
  expect(decision.text).toContain('当前使用模板为 **缺陷报告**')
  expect(decision.text).toContain('请选择问题严重程度')
  expect(decision.text).toContain('此处前后矛盾')
  // Propagates model reason into insufficient_info and switch comments.
  const insuf = decide({ title: 'hi', body: 'hi', templates: [tmpl], analysis: {
    templateFit: 'insufficient_info', templateName: '', reason: '未说明是缺陷还是需求', fields: [], conflicts: [],
  }, previouslyCommented: false })
  expect(insuf.text).toContain('未说明是缺陷还是需求')
  const sw = decide({ title: 'hi', body: '想要新功能', templates: [tmpl], analysis: {
    templateFit: 'wrong', templateName: '缺陷报告', reason: '正文描述的是崩溃缺陷，建议改用缺陷报告模板', fields: [{ label: '问题描述', status: 'absent', ask: '' }], conflicts: [],
  }, previouslyCommented: false })
  expect(sw.text).toContain('正文描述的是崩溃缺陷，建议改用缺陷报告模板')
  expect(sw.text).toContain('说明触发条件与实际报错')
})

it('preserves unchanged answered sections via AssessmentSnapshot and relays maintainer suggestions', () => {
  const [tmpl] = templates()
  const firstBody = '## 需求描述\n导出 CSV\n## 优先级\n'
  const firstAnalysis = { templateFit: 'correct' as const, templateName: '需求申请', fields: [{ label: '需求描述', status: 'answered' as const, ask: '' }], conflicts: [] }
  const snapshot = buildSnapshot(tmpl, firstBody, firstAnalysis)
  expect(snapshot?.sections).toMatchObject({ 需求描述: '导出 CSV' })
  // Author edits 优先级 only; even if model flips 需求描述 to absent, overlaySnapshot keeps it answered.
  const secondBody = '## 需求描述\n导出 CSV\n## 优先级\n高'
  const flipped = { templateFit: 'correct' as const, templateName: '需求申请', fields: [{ label: '需求描述', status: 'absent' as const, ask: '再写详细点' }], conflicts: [] }
  const overlaid = overlaySnapshot(flipped, snapshot, [tmpl!], secondBody)
  expect(overlaid?.fields.find(f => f.label === '需求描述')?.status).toBe('answered')
  const relay = JSON.parse(issueCheckRelay(9, 'no_match', true, undefined, undefined, 'gitcode', '建议新增文档反馈模板').text) as Record<string, unknown>
  expect(relay).toMatchObject({ kind: 'issue_check_report', source: 'gitcode', number: 9, maintainer: '建议新增文档反馈模板' })
})

it('updates marked governance comments in-place only when newest, and appends chronologically after intervening discussion', async () => {
  const created: string[] = []
  const updated: { id: number | string; body: string; itemNumber?: number }[] = []
  const forge = {
    comment: async (_n: number, body: string) => { created.push(body) },
    updateComment: async (id: number | string, body: string, _pull?: boolean, _signal?: AbortSignal, itemNumber?: number) => { updated.push({ id, body, itemNumber }) },
  }
  const marker = '<!-- dsh-superagent-issue-check -->'

  // 1. Marked comment is the newest comment -> updates in-place (avoids spam)
  const solo: ForgeComment[] = [
    { id: 101, actor: 'bot', text: `未通过\n${marker}`, at: '2026-12-07T12:44:02Z' },
  ]
  expect(await publishMarkedComment({ forge, number: 74, pull: false, comments: solo, marker, body: `通过\n${marker}` })).toBe('updated')
  expect(updated).toEqual([{ id: 101, body: `通过\n${marker}`, itemNumber: 74 }])
  expect(created).toHaveLength(0)

  // 2. Identical content -> skipped (no redundant write)
  expect(await publishMarkedComment({ forge, number: 74, pull: false, comments: solo, marker, body: `未通过\n${marker}` })).toBe('skipped')
  expect(updated).toHaveLength(1)
  expect(created).toHaveLength(0)

  // 3. Newer discussion/refusal exists after the failed check -> appends a new comment at the bottom to preserve timeline chronology!
  const withDiscussion: ForgeComment[] = [
    { id: 101, actor: 'bot', text: `未通过\n${marker}`, at: '2026-12-07T12:44:02Z' },
    { id: 102, actor: 'dev', text: '@bot 请分析', at: '2026-12-07T12:44:43Z' },
    { id: 103, actor: 'bot', text: '规范检查还没通过，通过之后再 @ 智能体。', at: '2026-12-07T12:46:35Z' },
  ]
  expect(await publishMarkedComment({ forge, number: 74, pull: false, comments: withDiscussion, marker, body: `通过\n${marker}` })).toBe('created')
  expect(created).toEqual([`通过\n${marker}`])
  expect(updated).toHaveLength(1)

  // 4. onlyIfExisting skips when no prior marked comment exists
  expect(await publishMarkedComment({ forge, number: 74, pull: false, comments: [], marker, body: `放行\n${marker}`, onlyIfExisting: true })).toBe('skipped')
  expect(created).toHaveLength(1)
})

it('shows dropdown choices outside the copyable form and never turns hidden template comments into public hints', () => {
  const template = parseTemplateFile('experience.yml', `name: 体验需求
title: "[体验需求]: "
body:
  - type: dropdown
    attributes:
      label: 阶段
      description: "hidden description"
      multiple: true
      options: ["算子编译", "环境安装部署<!-- hidden choice note -->"]
    validations:
      required: true
  - type: dropdown
    attributes:
      label: 触点
      options: ["开发资料", "算子接口"]
    validations:
      required: true
  - type: textarea
    attributes:
      label: 说明
      value: |
        ### 详细描述
        <!-- hidden instruction -->



        ### 改进建议
        <!-- hidden unfinished
`)!
  const result = decide({ title: '[体验需求]: 调用指南', body: '', templates: [template], analysis: null, previouslyCommented: false })
  const details = result.text!.match(/<details>[\s\S]*?<\/details>/)?.[0] ?? ''
  expect(details).toContain('阶段（必填） 可多选，算子编译、环境安装部署')
  expect(details).toContain('触点（必填） 单选，开发资料、算子接口')
  expect(details).not.toMatch(/hidden|<!--|&lt;!--|\n{3,}/)
  const body = /\x60{3}markdown\n([\s\S]*?)\n\x60{3}/.exec(details)?.[1]
  expect(body).toBe('### 阶段\n\n### 触点\n\n### 详细描述\n\n### 改进建议')
})
