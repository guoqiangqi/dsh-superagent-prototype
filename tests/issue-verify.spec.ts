import { describe, expect, it } from 'vitest'
import { AutoResponderSettingsSchema } from '../src/plugins/auto-responder/settings.ts'
import { AUTO_RESPONDER_MARKER, autoResponderPrompt, formatAutoResponseComment } from '../src/plugins/auto-responder/respond.ts'
import {
  ISSUE_VERIFY_MARKER, formatIssueVerificationComment, issueVerificationPrompt, parseIssueVerification,
  redactSandboxOutput, sanitizedSandboxEnv, verdictLabel,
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

  it('builds grounded prompt with docs/source/PRs, filters allowed PR numbers, and merges cleanly into unified first response', () => {
    const prompt = issueVerificationPrompt({
      current: { number: 42, pull: false, title: 'Crash on empty config', body: 'Occurs in src/config.ts', state: 'open', author: 'alice', labels: [] },
      docSnippets: [{ path: 'README.md', excerpt: 'Set config.json before starting.' }],
      sourceSnippets: [{ path: 'src/config.ts', excerpt: 'export function load() { return JSON.parse(raw) }' }],
      recentMerged: [{ number: 39, pull: true, title: 'fix: guard empty config', body: '', state: 'merged', author: 'bob', labels: [] }],
      resolved: [],
      sandbox: { status: 'not_reproduced', exitCode: 0, output: 'All tests passed' },
    })
    expect(prompt).toContain('[Doc README.md]')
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

    // Standalone comment (when autoResponder is OFF, only verifyValidity is ON)
    const standalone = formatIssueVerificationComment(parsed!)
    expect(standalone).toContain('Issue 有效性验证与归因分析')
    expect(standalone).toContain(ISSUE_VERIFY_MARKER)

    // Unified single first-response comment (when both verifyValidity and autoResponder are ON)
    const merged = formatAutoResponseComment(
      { answerable: true, confidence: 'high', summary: '请升级至包含 PR #39 的版本。', steps: ['拉取最新 main 分支', '重新运行构建'], refNumbers: [] },
      [],
      ['README.md'],
      parsed,
    )
    expect(merged).toContain('### Issue 有效性验证与归因分析')
    expect(merged).toContain('### 自助排查与参考方案')
    expect(merged).toContain('`src/config.ts`')
    expect(merged).toContain('拉取最新 main 分支')
    expect(merged).toContain(AUTO_RESPONDER_MARKER)

    // Pure KB first response (when verifyValidity is OFF)
    const kbOnly = formatAutoResponseComment(
      { answerable: true, confidence: 'high', summary: '请参考 README 配置。', steps: ['检查 config.json'], refNumbers: [] },
      [],
      ['README.md'],
      null,
    )
    expect(kbOnly).not.toContain('### Issue 有效性验证与归因分析')
    expect(kbOnly).toContain('### 自助排查与参考方案')

    // Security redlines: public comments must never expose raw sandbox stdout/stderr and must carry Hypothesis framing
    expect(standalone).toContain('AI Hypothesis')
    expect(standalone).not.toContain('All tests passed')
    expect(merged).toContain('AI Hypothesis')
    expect(merged).not.toContain('All tests passed')
  })

  it('strips platform tokens and API keys from sandbox env and redacts secret patterns in output', () => {
    const env = sanitizedSandboxEnv(63, {
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      GITHUB_TOKEN: 'ghp_secret1234567890abcdef',
      GITCODE_TOKEN: 'secret-gitcode-token',
      MOARK_API_KEY: 'sk-secretapikey1234567890',
      DEEPSEEK_API_KEY: 'sk-deepseek1234567890',
      CUSTOM_SECRET: 'top-secret',
    })
    expect(env).toEqual({ ISSUE_NUMBER: '63', PATH: '/usr/bin', HOME: '/tmp/home' })
    expect(env).not.toHaveProperty('GITHUB_TOKEN')
    expect(env).not.toHaveProperty('MOARK_API_KEY')
    expect(env).not.toHaveProperty('ISSUE_TITLE')

    const redacted = redactSandboxOutput(
      'GITHUB_TOKEN=abc123 Bearer eyJhbGciOiJIUzI1NiJ9.payload ghp_1234567890abcdefghij sk-1234567890abcdefghij https://user:pass@example.com/repo',
    )
    expect(redacted).not.toContain('abc123')
    expect(redacted).not.toContain('eyJhbGci')
    expect(redacted).not.toContain('ghp_1234567890')
    expect(redacted).not.toContain('sk-1234567890')
    expect(redacted).not.toContain('user:pass')
  })
})

it('keeps document locations intact in prompts and asks for missing documentary evidence only', () => {
  const current = {
    number: 7, pull: false, state: 'open' as const, author: 'dev', labels: [],
    title: '[Experience Request|体验需求]: 算子调用指南下载指引用词与文档规范不一致',
    body: '[指南](https://gitcode.com/org/repo/blob/master/docs/zh/invocation/quick_op_invocation.md#L73) 对照 \x60docs/CONTRIBUTING_DOCS.md\x60 第 74 行。<!-- hidden note --> https://example.org/a?private=123',
  }
  for (const prompt of [
    issueVerificationPrompt({ current, sourceSnippets: [], recentMerged: [], resolved: [] }),
    autoResponderPrompt(current, [], []),
  ]) {
    expect(prompt).toContain('docs/zh/invocation/quick_op_invocation.md 第 73 行')
    expect(prompt).toContain('docs/CONTRIBUTING_DOCS.md 第 74 行')
    expect(prompt).toContain('文档反馈')
    expect(prompt).not.toMatch(/CONTRIBUTING DOCS|private=123|hidden note|https:/)
  }
  const draft = parseIssueVerification('{"verdict":"needs_more_info","summary":"目前无法核实。"}', [])!
  for (const text of [formatIssueVerificationComment(draft, current), formatAutoResponseComment(null, [], [], draft, current)]) {
    expect(text).toContain('文档版本、章节或原文片段')
    expect(text).not.toMatch(/复现步骤|环境信息|错误日志|欢迎直接关闭/)
  }
  const bug = { ...current, title: '按指南操作后进程崩溃' }
  expect(formatAutoResponseComment(null, [], ['README.md'], draft, bug)).toContain('复现步骤')
})
