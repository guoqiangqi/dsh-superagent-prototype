import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { matchIssueTemplate } from '../src/gateway/issue-template-match.ts'
import type { RepoIssueTemplateSummary } from '../src/types.ts'

const liveTemplates: readonly RepoIssueTemplateSummary[] = [
  {
    fileName: 'bug-report.yml',
    name: 'Bug-Report|缺陷反馈',
    titlePrefix: '[Bug-Report|缺陷反馈]:',
    requiredFields: [
      'Describe the current behavior / 问题描述 (Mandatory / 必填)',
      'Describe the expected behavior / 预期结果 (Mandatory / 必填)',
    ],
  },
  {
    fileName: 'question.yml',
    name: 'Question|问题咨询',
    titlePrefix: '[Question|问题咨询]:',
    requiredFields: ['问题描述'],
  },
]

describe('issue template matching', () => {
  it('does not treat one incidental heading as a completed question template', () => {
    const scan = matchIssueTemplate(
      '探针：预检可用性',
      '## 问题描述\n这是一次只读预检探针，不会创建 Issue。\n',
      liveTemplates,
    )
    assert.equal(scan.matchedBy, 'none')
    assert.equal(scan.template, undefined)
  })

  it('accepts a title prefix and still reports the unfilled required section', () => {
    const scan = matchIssueTemplate(
      '[Bug-Report|缺陷反馈]: 列表偶发空白',
      '## 问题描述\n打开列表后整页空白，刷新无法恢复。\n',
      liveTemplates,
    )
    assert.equal(scan.matchedBy, 'title')
    assert.equal(scan.template?.name, 'Bug-Report|缺陷反馈')
    assert.deepEqual(scan.missingFields, ['Describe the expected behavior / 预期结果 (Mandatory / 必填)'])
  })

  it('matches a complete bug report by both required sections and asks for the title prefix', () => {
    const scan = matchIssueTemplate(
      '列表偶发空白',
      '## 问题描述\n打开列表后整页空白。\n## 预期结果\n列表应渲染已有数据。\n',
      liveTemplates,
    )
    assert.equal(scan.matchedBy, 'sections')
    assert.equal(scan.template?.name, 'Bug-Report|缺陷反馈')
    assert.deepEqual(scan.missingFields, [])
    assert.equal(scan.titlePrefix, '[Bug-Report|缺陷反馈]:')
  })
})
