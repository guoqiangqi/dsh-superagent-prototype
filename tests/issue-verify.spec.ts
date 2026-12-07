import { describe, expect, it } from 'vitest'
import { AutoResponderSettingsSchema } from '../src/plugins/auto-responder/settings.ts'
import {
  ISSUE_VERIFY_MARKER, formatIssueVerificationComment, issueVerificationPrompt, parseIssueVerification, verdictLabel,
} from '../src/plugins/auto-responder/verify.ts'

describe('issue validity verification & attribution', () => {
  it('defaults verifyValidity, sourceAttribution, and sandboxVerify to false', () => {
    const parsed = AutoResponderSettingsSchema.parse({})
    expect(parsed.verifyValidity).toBe(false)
    expect(parsed.sourceAttribution).toBe(false)
    expect(parsed.sandboxVerify).toBe(false)
    expect(parsed.sandboxTimeoutSeconds).toBe(60)
    expect(parsed.sandboxCommand).toBe('')
  })

  it('builds grounded prompt, filters allowed PR numbers, and renders structured verification comment', () => {
    const prompt = issueVerificationPrompt({
      current: { number: 42, pull: false, title: 'Crash on empty config', body: 'Occurs in src/config.ts', state: 'open', author: 'alice', labels: [] },
      sourceSnippets: [{ path: 'src/config.ts', excerpt: 'export function load() { return JSON.parse(raw) }' }],
      recentMerged: [{ number: 39, pull: true, title: 'fix: guard empty config', body: '', state: 'merged', author: 'bob', labels: [] }],
      resolved: [],
      sandbox: { status: 'not_reproduced', exitCode: 0, output: 'All tests passed' },
    })
    expect(prompt).toContain('[Source src/config.ts]')
    expect(prompt).toContain('PR #39')
    expect(prompt).toContain('status=not_reproduced')

    const parsed = parseIssueVerification(JSON.stringify({
      verdict: 'already_fixed',
      confidence: 'high',
      summary: 'PR #39 已在主干修复空配置解析问题。',
      root_cause: 'src/config.ts 中 JSON.parse 缺少空值兜底。',
      suspect_files: ['src/config.ts'],
      related_prs: [39, 999],
    }), [39], { status: 'not_reproduced', exitCode: 0, output: 'All tests passed' })

    expect(parsed).not.toBeNull()
    expect(parsed!.verdict).toBe('already_fixed')
    expect(parsed!.relatedPrs).toEqual([39])
    expect(verdictLabel(parsed!.verdict)).toBe('already-fixed')

    const comment = formatIssueVerificationComment(parsed!)
    expect(comment).toContain('Issue 有效性验证与归因分析')
    expect(comment).toContain('疑似已在最新代码修复')
    expect(comment).toContain('`src/config.ts`')
    expect(comment).toContain('#39')
    expect(comment).toContain('当前主干未复现')
    expect(comment).toContain(ISSUE_VERIFY_MARKER)
  })
})
