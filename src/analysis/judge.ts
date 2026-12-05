/** Reusable structured LLM judge helper shared by Issue/PR analysis plugins (model inheritance + JSON extraction). */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-llm'
import type { z } from 'zod'
import type { RoleModel, Settings } from '../policy.ts'

/** Resolves a plugin's configured model, falling back to the DSH default model and then eval/executor role models. */
export async function resolveAnalysisModel(
  ctx: Context,
  configured: RoleModel | null | undefined,
  settings: () => Settings,
  log?: (message: string) => void,
): Promise<{ provider: string; model: string } | null> {
  if (configured?.provider && configured.model) return { provider: configured.provider, model: configured.model }
  try {
    const selected = (await ctx.sessionController?.modelCatalog?.())?.default
    if (selected?.provider && selected.model) return { provider: selected.provider, model: selected.model }
  } catch (error) {
    log?.(`analysis default model is unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  const role = settings().eval.model ?? settings().executor.model
  return role ? { provider: role.provider, model: role.model } : null
}

/** Extracts and validates the first JSON object from a raw LLM response (tolerating optional Markdown fences). */
export function parseJsonObject<T>(raw: string, schema: z.ZodType<T>): T | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(raw)?.[1] ?? raw
  const start = fenced.indexOf('{'), end = fenced.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let value: unknown
  try { value = JSON.parse(fenced.slice(start, end + 1)) } catch { return null }
  const parsed = schema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/** Runs a single non-streaming-text completion call via DSH `ctx.llm` and returns trimmed text. */
export async function completeAnalysis(
  ctx: Context,
  model: { provider: string; model: string },
  system: string,
  user: string,
  maxTokens = 1600,
  signal?: AbortSignal,
): Promise<string> {
  const prepared = await ctx.llm.prepareCall({ provider: model.provider, model: model.model, maxTokens }, signal)
  let text = ''
  for await (const chunk of prepared.stream({
    ...prepared.config,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    signal,
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
      throw new Error(chunk.reason.failure.message)
    }
  }
  return text.trim()
}
