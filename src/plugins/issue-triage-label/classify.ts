/** Deterministic + optional-LLM structured labeling (kind, area, priority, good-first-issue) and bug root-cause hints. */
import { extractSignals } from '../../analysis/normalize.ts'
import type { CorpusItem } from '../../analysis/retrieve.ts'
import type { TriageLabelSettings } from './settings.ts'

export const TRIAGE_CONTEXT_MARKER = '<!-- dsh-superagent-triage-context -->'
const DISCLOSURE = 'This is by an automated agent, not a human.'

export type IssueKindLabel = 'kind/bug' | 'kind/feature' | 'kind/docs' | 'kind/question'
export type PriorityLabel = 'priority/P0' | 'priority/P1' | 'priority/P2'

export interface TriageLabelPlan {
  kind: IssueKindLabel
  priority?: PriorityLabel
  areaLabels: string[]
  goodFirstIssue: boolean
  labelsToAdd: string[]
  suspectPaths: string[]
  rootCauseComment?: string
}

const BUG_RE = /(?:bug|crash|panic|error|exception|fail|broken|regression|缺陷|报错|崩溃|异常|失败|无法)/i
const DOCS_RE = /(?:doc|docs|readme|setup\.md|typo|translation|文档|说明|拼写|翻译)/i
const FEATURE_RE = /(?:feat|feature|enhancement|proposal|rfc|support\s+for|需求|建议|新增|支持)/i
const QUESTION_RE = /(?:question|help|how\s+to|请问|如何|怎么|咨询)/i
const P0_RE = /(?:\b(?:security\s+(?:vulnerability|bug|flaw|bypass|leak|hole|advisory|incident)|vulnerability|cve-\d{4}-\d+|data\s+loss|rce|crash\s+on\s+startup|production\s+down)\b|阻断|安全漏洞|数据丢失|线上故障)/i
const P1_RE = /(?:regression|broken|cannot|blocked|error|fail|无法|失败|异常|缺陷)/i

/** Classifies an Issue into structured kind/priority/area/good-first-issue labels and builds optional bug root-cause hints. */
export function buildTriageLabelPlan(input: {
  item: Pick<CorpusItem, 'number' | 'title' | 'body' | 'labels'>
  moduleNames?: readonly string[]
  recentMerged?: readonly CorpusItem[]
  settings: TriageLabelSettings
}): TriageLabelPlan {
  const { item, moduleNames = [], recentMerged = [], settings } = input
  const text = `${item.title}\n${item.body}`
  const sig = extractSignals(item.title, item.body)

  // 1. Kind classification
  let kind: IssueKindLabel = 'kind/feature'
  if (DOCS_RE.test(item.title) || (DOCS_RE.test(text) && !BUG_RE.test(item.title))) {
    kind = 'kind/docs'
  } else if (BUG_RE.test(text) || sig.errors.length > 0) {
    kind = 'kind/bug'
  } else if (QUESTION_RE.test(item.title) && !FEATURE_RE.test(item.title)) {
    kind = 'kind/question'
  } else if (FEATURE_RE.test(text)) {
    kind = 'kind/feature'
  }

  // 2. Priority estimation
  let priority: PriorityLabel | undefined
  if (settings.autoPriority) {
    if (P0_RE.test(text)) priority = 'priority/P0'
    else if (kind === 'kind/bug' && P1_RE.test(text)) priority = 'priority/P1'
    else priority = 'priority/P2'
  }

  // 3. Area labels aligned with repository modules or top-level paths
  const areaSet = new Set<string>()
  const lowerText = text.toLowerCase()
  for (const mod of moduleNames) {
    const clean = mod.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
    if (clean && lowerText.includes(clean)) areaSet.add(`area/${clean}`)
  }
  for (const p of sig.paths) {
    const seg = p.split('/').filter(Boolean)
    const dir = seg[0] === 'src' && seg[1] ? seg[1] : seg[0]
    if (dir && /^[a-z0-9._-]+$/i.test(dir) && dir.length <= 24) {
      areaSet.add(`area/${dir.toLowerCase()}`)
    }
    if (areaSet.size >= 2) break
  }
  const areaLabels = [...areaSet].slice(0, 2)

  // 4. Good first issue heuristic
  const goodFirstIssue = Boolean(
    settings.autoGoodFirstIssue
    && (kind === 'kind/docs' || (priority === 'priority/P2' && sig.paths.length <= 2 && sig.errors.length === 0 && item.body.length < 1200)),
  )

  const existingLower = new Set(item.labels.map(l => l.toLowerCase()))
  const matched = Object.entries(settings.labelRules ?? {})
    .filter(([, keywords]) => keywords.some(key => key.trim() && text.toLowerCase().includes(key.trim().toLowerCase())))
    .map(([label]) => label)
  const labelsToAdd = [
    ...(matched.length ? matched : settings.defaultLabels ?? []),
    kind,
    ...(priority ? [priority] : []),
    ...areaLabels,
    ...(goodFirstIssue ? ['good-first-issue'] : []),
  ].filter((label, i, all) => !existingLower.has(label.toLowerCase()) && all.indexOf(label) === i)

  // 5. Bug root-cause context hint (suspect paths + error fingerprints + recent merged PRs touching those paths)
  let rootCauseComment: string | undefined
  if (settings.rootCauseHints && kind === 'kind/bug' && (sig.paths.length > 0 || sig.errors.length > 0 || recentMerged.length > 0)) {
    const lines = [
      DISCLOSURE,
      '',
      '### 缺陷初诊上下文（供排障参考）',
      '',
    ]
    if (sig.paths.length) {
      lines.push(`- **疑似关联路径**：${sig.paths.slice(0, 6).map(p => `\`${p}\``).join('、')}`)
    }
    if (sig.errors.length) {
      lines.push(`- **提取到的错误特征**：${sig.errors.slice(0, 4).map(e => `\`${e}\``).join('、')}`)
    }
    if (recentMerged.length) {
      lines.push('- **近期涉及上述路径的已合入 PR**：')
      for (const pr of recentMerged.slice(0, 4)) {
        lines.push(`  - PR #${pr.number}（${pr.title}）`)
      }
    }
    lines.push('', TRIAGE_CONTEXT_MARKER)
    rootCauseComment = lines.join('\n')
  }

  return {
    kind,
    ...(priority ? { priority } : {}),
    areaLabels,
    goodFirstIssue,
    labelsToAdd,
    suspectPaths: sig.paths.slice(0, 10),
    ...(rootCauseComment ? { rootCauseComment } : {}),
  }
}
