/** Terminology shared by published Issue reports and their readers. */
export const ISSUE_VERDICT_TITLES = {
  valid: '已确认有效',
  already_fixed: '疑似已在最新代码修复',
  expected_behavior: '属于预期行为或配置问题',
  out_of_scope: '超出本仓库职责范围',
  needs_more_info: '需补充信息后确认',
} as const

/** An experience request covers both documentation and product behavior. Look at the selected touchpoint, not the stage examples. */
export function isDocumentationIssue(issue: { title: string; body: string; labels?: readonly string[] }): boolean {
  if (issue.labels?.some(label => /^(?:(?:kind|area)[/: -])?(?:docs?|documentation|文档)$/i.test(label))) return true
  const body = issue.body.replace(/<!--[\s\S]*?-->/g, '')
  const touchpoint = /^#{1,6}\s*体验改进触点[^\n]*\n\s*([^\r\n]+)/m.exec(body)?.[1]?.trim()
  if (touchpoint && /^(?:安装资料|开发资料|文档)/.test(touchpoint)) return true
  if (touchpoint?.startsWith('运行时反馈')) return false
  if (/文档反馈|文档规范|文档纠错|错别字|\btypo\b/i.test(issue.title)) return true
  if (/报错|失败|崩溃|异常|错误码|\b(?:error|failure|crash|exception)\b/i.test(issue.title)) return false
  if (/用词|措辞/i.test(issue.title) && !touchpoint) return true
  return /文档|指南|手册|教程|开发资料|\.md\b|\b(?:docs?|documentation)\b/i.test(issue.title)
    || /(?:体验需求|experience request)/i.test(issue.title) && /(?:^|[\s/(])docs\/[^\s)]+\.md\b/i.test(body)
}
