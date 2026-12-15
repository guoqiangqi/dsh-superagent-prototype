const advisory = /非阻塞|不阻塞|\bnon[ -]?blocking\b|\bnit(?:pick)?s?\b/i
const neutralFooter = /^\s*[-*]?\s*\*{0,2}最终结论\*{0,2}\s*[:：]\s*已评审[（(]仅有非阻塞建议[，,]\s*请维护者复核[）)]\s*$/m

function prose(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*>.*$/gm, '').replace(/```[\s\S]*?```/g, '').replace(/This is by an automated agent,\s*not a human\./gi, '')
}

/** A mandatory instruction still takes precedence in a mixed review with optional suggestions. */
export function hasExplicitChangeRequest(text: string): boolean {
  const unnegated = prose(text)
    .replace(/\b(?:not|never|no|without)\b[^。！？;；,，\n]{0,20}(?:request[ _-]?changes|changes[ _-]?requested|must (?:fix|change))/gi, '')
    .replace(/(?:未发现|未见|没(?:有)?发现|不存在|暂无|未|不|没有|并非|无需|不必|无)(?:再|额外|任何)?(?:要求|需要|需|请|建议|必须)?(?:作者|提交者)?(?:先|立即)?(?:修改|修复|整改|request[ _-]?changes|changes[ _-]?requested)/gi, '')
  return /request[ _-]?changes|changes[ _-]?requested|\bmust\s+(?:be\s+)?(?:fix|change)|(?:要求|需要|请|务必|必须|需)(?:作者|提交者)?(?:先|立即)?(?:修改|修复|整改)|建议修改后再合入|合入前(?:必须|需要|请|需)?(?:先)?(?:修改|修复)|(?:阻塞合入|阻塞项)[:：]/i.test(unnegated)
}

function hasUnresolvedFinding(body: string): boolean {
  const clauses = body.split(/[。！？!?；;，,\n]+|\bbut\b|但是|不过|然而|但/iu)
  return clauses.some(c => {
    const remaining = c.replace(/(?:问题|缺陷|评审意见)(?:均|全部)?已(?:解决|修复)/g, '')
      .replace(/(?:未发现|未见|未引入|未产生|没(?:有)?发现|没有|并无|暂无|不存在|无)(?:任何|实质性|明显|新的?|额外)?的?(?:安全)?(?:漏洞|问题|缺陷|隐患|风险|错误|不一致)/g, '')
      .replace(/(?<!未|没有|不|需要|请|必须)(?:修复|修正|解决|消除|纠正)了(?:原有|原先|此前)?的?(?:不一致|缺陷|风险|漏洞)/g, '')
      .replace(/(?:未|不|无需|没有|并非)(?:建议修改|需修复)/g, '')
    return /部分.*(?:解决|修复)|(?:并非|并未).*(?:解决|修复)|(?:尚未|未完全|未全部|未)(?:被)?(?:解决|修复)|待处理/.test(c)
      || (/(?:仍有|剩余)/.test(c) && !/(?:问题|缺陷|评审意见)(?:均|全部)?已(?:解决|修复)/.test(c))
      || /缺陷|不一致|假陈述|漏|风险|建议修改|建议同时/.test(remaining)
  })
}

/** An advisory only qualifies its own sentence. Do not hide an unrelated blocker. */
export function isNonBlockingReview(text: string): boolean {
  const body = prose(text)
  // Keep “仍有 …，但这超出本 PR 的范围，不构成本次改动的问题” together before splitting at 但.
  // Only discard the qualified observation. Check explicit requests against the original text.
  const scoped = body.replace(/(?:仍有|剩余)[^。！？!?；;，,但\n]{1,160}[，,][ \t]*(?:但是?|不过|然而)?(?:这|该项|此处)?(?:超出(?:了)?|不在|不属于)(?:本次?|当前|此)[ \t]*(?:PR|改动|变更|提交)[ \t]*(?:声明|涉及|覆盖)?的?范围(?:内)?[，,][ \t]*(?:并)?不构成(?:对)?(?:本次?|当前|此)[ \t]*(?:PR|改动|变更|提交)[ \t]*的?(?:正确性|安全性|可维护性)?(?:问题|缺陷|阻塞)/gi, '')
  if ((scoped === body && !advisory.test(body)) || hasExplicitChangeRequest(body)) return false
  if (neutralFooter.test(body)) return true
  const other = scoped.split(/[。！？!?；;\n]+|\bbut\b|但是|不过|然而|但/iu).filter(s => !advisory.test(s))
  return !other.some(hasUnresolvedFinding)
}

/** Shared by dispatch telemetry and the public platform adapter. Discussion is not approval. */
export function reviewConclusion(text: string, platformState?: string, allowCleanSummary = false): 'approved' | 'changes_requested' | 'commented' {
  const state = platformState?.trim().toLowerCase().replace(/[ -]+/g, '_')
  if (state === 'approved' || state === 'approve') return 'approved'
  if (state === 'changes_requested' || state === 'request_changes') return 'changes_requested'
  if (state === 'commented' || state === 'comment' || state === 'dismissed' || state === 'pending') return 'commented'
  const body = prose(text)
  if (isNonBlockingReview(body)) return 'commented'
  if (hasExplicitChangeRequest(body) || hasUnresolvedFinding(body)) return 'changes_requested'
  // Only the draft formatter may describe a clean summary. Published reviews
  // require an explicit approval, including when the summary reports no issues.
  const cleanNoIssue = /(?:未发现|未见|没有发现|没有|并无|暂无|无|没)(?:任何|实质性|明显|新的)?(?:问题|缺陷|隐患|风险|异常|错误)|\bno\s+(?:issues?|bugs?|problems?|defects?)\s+found\b/i
  const strippedForUncertain = allowCleanSummary ? body.replace(new RegExp(cleanNoIssue.source, 'gi'), '') : body
  // Scope negation and conditions to the whole statement, including a condition after LGTM.
  const uncertain = /\b(?:not|never|cannot|can't|don't|pending|await|wait|if|after|once|unless|until|provided|when|subject)\b|\bno\s+(?:approval|approve)|(?:不|未|没(?:有)?|并非)[^。！？；;，,\n]{0,24}(?:批准|通过|approve|lgtm|合入)|尚未|未能|未予|不予|不应|不能|不要|暂不|没有|并非|评审未|评审尚未|未.*评审通过|待.*(?:测试|修复|确认)|(?:通过|合入).*(?:之后|以后|后再|前提)|(?:如果|若|仅当)/i.test(strippedForUncertain)
  if (uncertain) return 'commented'
  return /\bAPPROVE(?:D)?\b|\bLGTM\b|评审通过|同意合入|looks good|(?:问题|缺陷|评审意见)(?:均|全部)?已(?:解决|修复)/i.test(body)
    || (allowCleanSummary && cleanNoIssue.test(body))
    ? 'approved'
    : 'commented'
}
