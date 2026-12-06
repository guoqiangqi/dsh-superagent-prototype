/** Independent Cordis plugin for knowledge-base & resolved-history automatic first response. */
import { Service, type Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { completeAnalysis } from '../../analysis/judge.ts'

export { AUTO_RESPONDER_MARKER, autoResponderPrompt, formatAutoResponseComment, isAutoRespondCandidate, parseAutoResponse, type AutoResponseDraft } from './respond.ts'
export { AutoResponderSettingsSchema, type AutoResponderSettings } from './settings.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    superagentAutoResponder: AutoResponder
  }
}

/** Cordis service synthesizing knowledge-base and historical-resolution first responses for incoming Issues. */
export class AutoResponder extends Service {
  constructor(ctx: Context) {
    super(ctx, 'superagentAutoResponder')
  }

  async synthesize(model: { provider: string; model: string }, prompt: string, signal?: AbortSignal): Promise<string> {
    return completeAnalysis(
      this.ctx,
      model,
      '你是开源社区技术支持助手。严格基于给出的参考资料输出 JSON，绝不编造命令、参数或链接。',
      prompt,
      1200,
      signal,
    )
  }
}

export const name = 'dsh-superagent-auto-responder'
export const inject = ['llm']
export const Config = s.object({})
export function apply(ctx: Context): void {
  ctx.plugin(AutoResponder)
}
