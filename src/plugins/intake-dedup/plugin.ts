/** Intake-dedup plugin. Runs semantic duplicate/relation analysis for Issues and PRs using the shared analysis layer. */
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { completeAnalysis } from '../../analysis/judge.ts'

export const name = 'dsh-superagent-intake-dedup'
export const inject = ['llm']
export const Config = s.object({})

const SYSTEM = `你是开源社区的 Issue 与 PR 查重及关联分析助手。
输入是一个 JSON，包含 current（当前新提交或编辑的 Issue/PR）和 candidates（程序粗排召回的近期候选 Issue/PR）。
请判断 current 与 candidates 的关系，帮助社区减少重复任务、合并同根因上下文，同时严格避免误杀独立需求。

判断标准：
1. duplicate（重复）：current 与某个 candidate 报告的是完全相同的缺陷/需求，或 PR 试图解决完全相同的问题且改动高度重叠，几乎没有新信息。必须指定 target（candidate 的 number），且只有在高度确信时才给 confidence="high"。
2. consolidate（归并，仅限 Issue -> open Issue）：current 与某个 open Issue 属于同一根因或同一功能需求，但 current 提供了有价值的补充信息（如新复现环境、新报错日志、新边界场景）。必须指定 target，并在 incremental_summary 中用 1-3 句中文概括增量信息。
3. related（关联）：current 是独立的新问题/新需求/新 PR，但与一个或多个 candidate 相关（例如同模块、前后依赖、可能文件冲突、或 PR 修复了某个 Issue）。在 related 数组中列出相关 candidate 编号。
4. accept（全新独立）：与所有 candidate 无明显重复或强关联，直接放行。

严格规则：
- target 和 related 中的编号必须严格来自输入 candidates 列表，绝不能编造编号或填写 current 自己的编号。
- 宁可保守判为 related 或 accept，也不要在证据不足时给 duplicate/consolidate 的 high 置信度。
- reason 与 incremental_summary 使用简洁中文，不含链接和 @提及。
- 只输出一个 JSON 对象，不加代码围栏或其他文字：
{
  "verdict": "accept | related | consolidate | duplicate",
  "confidence": "high | medium | low",
  "target": 123 或 null,
  "related": [123],
  "reason": "1 到 2 句简洁中文说明",
  "incremental_summary": "仅 consolidate 时填写，其余为 null"
}`

declare module '@deepseek-ai/cordis' { interface Context { superagentDedup: IntakeDedup } }

/** Cordis service providing semantic duplicate/relation evaluation for Issues and PRs. */
export class IntakeDedup extends Service {
  constructor(ctx: Context) { super(ctx, 'superagentDedup') }
  async analyze(model: { provider: string; model: string }, user: string, signal?: AbortSignal): Promise<string> {
    return completeAnalysis(this.ctx, model, SYSTEM, user, 1200, signal)
  }
}

export function apply(ctx: Context, _config: ReturnType<typeof Config>): void {
  new IntakeDedup(ctx)
}
