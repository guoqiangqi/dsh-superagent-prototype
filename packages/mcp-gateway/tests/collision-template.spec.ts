import assert from 'node:assert/strict'
import { test } from 'node:test'
import { detectSubmissionCollisions, type ConfirmedDecisionRecord, type IndexedCommunityItem } from '../src/bridges/sa-runtime-host.ts'

const repository = 'example/ops-demo'
const prefix = '[Experience Request|体验需求]: '
const guide = 'docs/zh/invocation/quick_op_invocation.md'
const link = (path: string) => `https://gitcode.com/${repository}/blob/master/${path}#L73`
const form = (stage: string, description: string, suggestion: string) => `### 体验活动所处阶段
${stage}
### 体验改进触点（问题出现在哪类内容或环节）
开发资料
### 详细描述
${description}
### 改进建议
${suggestion}`
const query = {
  repository, kind: 'issue' as const,
  title: prefix + '算子调用指南中 ops-legacy 下载指引用词与文档规范不一致',
  body: form('算子调用', `[算子调用指南第 73 行](${link(guide)}) 的 ops-legacy 静态库下载说明使用了“单击”。对照 docs/CONTRIBUTING_DOCS.md 第 74 行，项目规范要求统一用“点击”。`, '仅改这一处动词，保留链接地址、包名和命令。'),
  changedPaths: [], decisions: [], openTickets: [],
}
const issue = (number: number, title: string, body: string): IndexedCommunityItem => ({
  kind: 'issue', number, title, body, state: 'open', author: 'dev', stage: 'I0',
  labels: [], assignees: [], changedPaths: [], updatedAt: '',
})
const decision = (summary: string): ConfirmedDecisionRecord => ({
  decisionId: 'd', revision: 1, kind: 'root_cause_dedup', primaryNumber: 2, summary,
  relatedNumbers: [], confirmedBy: 'maintainer', confirmedAt: '',
})

test('common experience form fields and repository URL segments do not identify a shared problem', () => {
  const index = issue(1, prefix + '补充文档首页索引', form('算子调用', link('docs/README.md'), '增加跳转入口。'))
  const build = issue(2, prefix + '补全打包参数说明', form('算子编译', link('docs/zh/install/build.md'), '补充 --pkg-type 参数及互斥限制。'))
  const nearby = issue(3, '增加日志配置说明', form('算子调用', `${link('docs/zh/invocation/other.md')} 对照 docs/CONTRIBUTING_DOCS.md`, '补充配置样例。'))
  const unrelated = issue(4, 'ops-demo 编译环境说明', link(guide).replace(repository, 'elsewhere/other'))
  const hits = detectSubmissionCollisions({ ...query, items: [index, build, nearby, unrelated], decisions: [decision(build.title + '\n' + build.body)] })
  assert.deepEqual(hits, [])
})

test('headings, phase and touchpoint values alone do not match, even without a title prefix', () => {
  const stages = '算子调用\n环境安装部署\n感知学习（了解基础概念、查阅开发资料等）'
  const existing = issue(2, '改进编译器输出', form(stages, '崩溃堆栈', '补充说明'))
  const hits = detectSubmissionCollisions({
    ...query, title: '新增算子精度用例', body: form(stages, '浮点误差', '扩充测试'),
    items: [existing], decisions: [decision(existing.body)],
  })
  assert.deepEqual(hits, [])
})

test('optional form hints and HTML instructions are not problem descriptions', () => {
  const template = '#### 一、文档链接 （必填）\n<!-- 请给出有问题的文档链接 -->\n💡 存在的问题（选填）'
  const existing = issue(2, '[Documentation|文档反馈]: 链接失效', template)
  assert.deepEqual(detectSubmissionCollisions({
    ...query, title: '[Documentation|文档反馈]: 图示缺漏', body: template, items: [existing], decisions: [decision(template)],
  }), [])
})

test('a shared document, subject or confirmed decision still matches across different form wording', () => {
  const sameFile = issue(1, '修改静态库使用方法', `另见 docs/glossary.md，目标文件 ${guide} 第 90 行。`)
  const sameTopic = issue(2, 'ops-legacy 的压缩包链接有误', '下载步骤需修订。')
  const sameTitle = issue(3, query.title.slice(prefix.length), '')
  const hits = detectSubmissionCollisions({
    ...query, items: [sameFile, sameTopic, sameTitle],
    decisions: [decision('统一修订 ops-legacy 的下载文案')],
  })
  assert.deepEqual(hits.map(h => h.id), ['d@v1', 'Issue#1', 'Issue#2', 'Issue#3'])
  for (const hit of hits) assert.doesNotMatch(hit.summary, /体验需求|详细描述|开发资料|experience|request/i)
})

test('same repo file modifications, identical Chinese titles and operator symbols remain strong evidence', () => {
  const existing = issue(3, '无关标题', '')
  const changes = { ...existing, kind: 'pr' as const, changedPaths: [guide], stage: 'P1' as const }
  assert.equal(detectSubmissionCollisions({ ...query, kind: 'pr', changedPaths: [guide], items: [changes] })[0]?.relation, 'overlapping_files')
  for (const title of ['解析器崩溃', 'ForeachAdd', 'allocator overflow']) {
    const hits = detectSubmissionCollisions({ ...query, title: prefix + title, items: [issue(2, title, '')], decisions: [decision(title)] })
    assert.deepEqual(hits.map(h => h.kind), ['decision', 'issue'])
  }
})
