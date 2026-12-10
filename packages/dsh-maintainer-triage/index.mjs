import Schema from '@deepseek-ai/schemastery'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import {
  defaultLlmStageTimeoutMs,
  defaultTimeoutMs,
  MaintainerTriageError,
  recommendTriageAssignees,
} from './bridge.mjs'

export const name = 'community-maintainer-triage'
export const inject = ['tools', 'llm']

export const defaultAssistantModel = Object.freeze({
  provider: 'deepseek-official',
  model: 'deepseek-v4-pro',
  reasoningEffort: 'low',
})
const defaultFormatRetries = 1
const usageFields = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']
const formatErrors = ['empty_text', 'invalid_json', 'non_object']
const formatInstruction = '\n只输出一个符合上述结构的合法 JSON 对象。不加 Markdown 围栏或说明文字。'

export const Config = Schema.object({
  pythonPath: Schema.string().default('python3').description('Python 3.10+ interpreter executable'),
  timeoutMs: Schema.number().step(1).min(100).max(2_147_483_647).default(defaultTimeoutMs),
  llmStageTimeoutMs: Schema.number().step(1).min(50).max(600_000)
    .default(defaultLlmStageTimeoutMs)
    .description('Independent timeout budget per optional LLM stage before falling back to deterministic output'),
  llmMode: Schema.union(['hybrid', 'deterministic', 'infer_only', 'summary_only'])
    .default('hybrid')
    .description('Default execution mode when disableLlm is false'),
  disableLlm: Schema.boolean()
    .default(false)
    .description('Hard kill switch: when true, caller tool arguments cannot enable any LLM calls'),
  profileStorePath: Schema.string()
    .default('')
    .description('Trusted default read-only JSON or SQLite maintainer profile store path'),
  allowCallerStoreOverride: Schema.boolean()
    .default(true)
    .description('When false, rejects caller overrides to store_path / scope / profiles / owners_text / sig_roster / candidate_committers / strict_case_gitcode_id / known_modules / module_aliases / module_paths / evaluated_at'),
  allowCallerPolicyOverride: Schema.boolean()
    .default(true)
    .description('When false, rejects caller overrides to deterministic scoring policy'),
  provider: Schema.string()
    .default(defaultAssistantModel.provider)
    .description('Dedicated helper model provider; independent of the active chat model'),
  model: Schema.string()
    .default(defaultAssistantModel.model)
    .description('Dedicated helper model name'),
  reasoningEffort: Schema.union(['off', 'low', 'high', 'max'])
    .default(defaultAssistantModel.reasoningEffort),
  formatRetries: Schema.number().step(1).min(0).max(1)
    .default(defaultFormatRetries)
    .description('Retry once when a completed helper model reply is not a JSON object'),
})

const text = { type: 'string', required: true }
const optionalText = { type: 'string' }
const object = properties => ({ type: 'object', additionalProperties: false, properties })
const openObject = { type: 'object', additionalProperties: true }
const nullable = schema => ({ oneOf: [schema, { type: 'null' }] })

const parameters = {
  work_item: {
    ...object({
      platform: { ...optionalText, description: 'Hosting platform name, e.g. atomgit, gitcode, github. Defaults to atomgit.' },
      repository: { ...text, description: 'Target repository as owner/repo.' },
      kind: { ...text, enum: ['issue', 'pr'], description: 'Work item type: issue (I1 triage) or pr (P5 review assignment).' },
      number: { type: 'integer', required: true, description: 'Positive platform Issue or PR number.' },
      title: { ...optionalText, description: 'Original Issue or PR title.' },
      body: { ...optionalText, description: 'Original Issue or PR body text.' },
      author: { ...nullable(optionalText), description: 'Canonical platform author handle; REQUIRED for PR to enforce self-review exclusion.' },
      labels: { type: 'array', items: optionalText, description: 'Existing platform labels.' },
      module_hints: { type: 'array', items: optionalText, description: 'Explicit module hints if already classified upstream.' },
      changed_files: { type: 'array', items: optionalText, description: 'Changed file paths for PR review matching.' },
    }),
    required: true,
    description: 'Waiting-for-assignment Issue or PR context.',
  },
  scope: {
    ...nullable(object({
      committers: { type: 'array', items: optionalText },
      maintainers: { type: 'array', items: optionalText },
      contributors: { type: 'array', items: optionalText },
      related_contributors: { type: 'array', items: optionalText },
    })),
    description: 'Authoritative inline candidate Scope lists (blocked if allowCallerStoreOverride is false).',
  },
  sig_roster: {
    ...nullable(openObject),
    description: 'Cross-repo community SIG roster (ResolvedRepoSigRoster pinned to roster_commit_sha; blocked if allowCallerStoreOverride is false).',
  },
  candidate_committers: {
    type: 'array',
    items: openObject,
    description: 'Probationary candidate committer entries requiring gitcode_id + mentor + paths + expires_at (blocked if allowCallerStoreOverride is false).',
  },
  strict_case_gitcode_id: {
    ...nullable({ type: 'boolean' }),
    description: 'Case-sensitive gitcode_id roster matching toggle (defaults to true when sig_roster is active; PR self-review remains case-insensitive; blocked if allowCallerStoreOverride is false).',
  },
  profiles: {
    type: 'array',
    items: openObject,
    description: 'Optional inline maintainer profile objects (blocked if allowCallerStoreOverride is false).',
  },
  store_path: {
    ...nullable(optionalText),
    description: 'Read-only path to local JSON/SQLite maintainer store (blocked if allowCallerStoreOverride is false).',
  },
  owners_text: {
    ...nullable(optionalText),
    description: 'Authoritative OWNERS or CANN sig-info.yaml text (blocked if allowCallerStoreOverride is false).',
  },
  known_modules: {
    type: 'array',
    items: optionalText,
    description: 'Optional known repository modules used for deterministic matching and bounded LLM inference (blocked if allowCallerStoreOverride is false).',
  },
  module_aliases: {
    ...openObject,
    description: 'Optional map of canonical module name to alias keywords (blocked if allowCallerStoreOverride is false).',
  },
  module_paths: {
    ...openObject,
    description: 'Optional map of canonical module name to directory/glob path patterns (blocked if allowCallerStoreOverride is false).',
  },
  evaluated_at: {
    ...nullable(optionalText),
    description: 'Optional ISO-8601 evaluation clock for deterministic offline replay (blocked if allowCallerStoreOverride is false).',
  },
  policy: {
    ...openObject,
    description: 'Optional deterministic scoring overrides (blocked if allowCallerPolicyOverride is false).',
  },
  llm_mode: {
    ...optionalText,
    enum: ['hybrid', 'deterministic', 'infer_only', 'summary_only'],
    description: 'Execution mode override (rejected when plugin config sets disableLlm: true and non-deterministic mode is requested).',
  },
}

export const output = {
  schema: object({
    platform_object: {
      ...object({
        id: text,
        platform: text,
        repository: text,
        kind: { ...text, enum: ['issue', 'pr'] },
        number: { type: 'integer', required: true },
      }),
      required: true,
    },
    authority: { ...text, enum: ['Hypothesis'] },
    egress_mode_recommended: { ...text, enum: ['shadow'] },
    recommendation_status: {
      ...text,
      enum: ['recommended', 'fallback_only', 'no_eligible_candidate'],
    },
    resolved_modules: {
      type: 'array',
      required: true,
      items: object({
        module: text,
        confidence: { type: 'number', required: true },
        source: text,
        evidence_quote: { ...nullable(optionalText), required: true },
        evidence_field: { ...nullable(optionalText), required: true },
        evidence_span: {
          ...nullable({ type: 'array', items: { type: 'integer' } }),
          description: '0-based [start, end) Unicode code-point offsets into original unstripped work_item.<evidence_field> (Python str[start:end] / JS Array.from(str).slice(start, end)).',
        },
        evidence_span_utf16: {
          ...nullable({ type: 'array', items: { type: 'integer' } }),
          description: '0-based [start, end) UTF-16 code-unit offsets into original unstripped work_item.<evidence_field> (JS str.slice(start, end)).',
        },
        evidence_quote_shortened: {
          type: 'boolean',
          description: 'Present and true only when emergency output byte-budget compaction shortened evidence_quote to a contiguous verbatim prefix and updated both spans.',
        },
      }),
    },
    recommended_list: {
      type: 'array',
      required: true,
      items: openObject,
    },
    co_reviewers: {
      type: 'array',
      required: true,
      items: openObject,
    },
    avoided_overloaded: {
      type: 'array',
      required: true,
      items: openObject,
    },
    excluded: {
      type: 'array',
      required: true,
      items: object({
        handle: text,
        role: text,
        code: text,
        reason: text,
      }),
    },
    executive_summary: text,
    llm_advisory_note: { ...nullable(optionalText), required: true },
    summary_source: { ...text, enum: ['deterministic_template', 'deterministic_plus_llm_advisory'] },
    data_freshness: { ...openObject, required: true },
    trace: { ...openObject, required: true },
    analysis: {
      ...object({
        method: { ...text, enum: ['deterministic_only', 'hybrid_llm_assisted', 'deterministic_fallback'] },
        usage: object(Object.fromEntries(usageFields.map(key => [key, { type: 'integer' }]))),
        reviews: {
          type: 'array',
          items: object({
            stage: text,
            attempts: { type: 'integer', required: true },
            formatRecovered: { type: 'boolean', required: true },
            succeeded: { type: 'boolean', required: true },
            initialFormatError: { ...optionalText, enum: formatErrors },
            finalError: optionalText,
          }),
        },
        reviewer: object({ provider: text, model: text, reasoningEffort: text }),
        evaluation_sha256: optionalText,
      }),
      required: true,
    },
  }),
  render(_args, value) {
    const lines = [
      '分诊候选推荐已完成（Hypothesis / 建议由外层策略锁定 shadow 模式，插件零写权限）。',
      value.executive_summary,
    ]
    if (value.llm_advisory_note) {
      lines.push(`[模型补充建议] ${value.llm_advisory_note}`)
    }
    for (const item of value.recommended_list) {
      const cap = item.capacity_verified ? '' : ' · 容量待核'
      lines.push(
        `  #${item.rank} [${item.priority_tier}] @${item.handle} (${item.role_label}) · 综合分 ${item.total_score} · 过载风险 ${item.burnout_risk}${cap}`,
      )
    }
    if (Array.isArray(value.co_reviewers) && value.co_reviewers.length > 0) {
      lines.push(
        '  [候补观察期陪审 · 非放行计票] '
        + value.co_reviewers.map(c => `@${c.handle}(导师 @${c.mentor}, 至 ${c.expires_at})`).join(', '),
      )
    }
    if (Array.isArray(value.avoided_overloaded) && value.avoided_overloaded.length > 0) {
      lines.push(
        '  [过载避让名单] ' + value.avoided_overloaded.map(a => `@${a.handle}(原分${a.raw_score_before_guardrail}→避让)`).join(', '),
      )
    }
    return [{
      type: 'text',
      text: lines.join('\n') + '\n' + JSON.stringify(value),
    }]
  },
}

function parseModelResult(rawText) {
  const trimmed = rawText.trim()
  const fenced = /^\x60{3}(?:json)?\s*\n([\s\S]*?)\n\x60{3}$/i.exec(trimmed)
  const jsonText = fenced?.[1] ?? trimmed
  if (!jsonText) return { formatError: 'empty_text' }
  try {
    const parsed = JSON.parse(jsonText)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { result: parsed }
    return { formatError: 'non_object' }
  } catch {
    return { formatError: 'invalid_json' }
  }
}

function resolveRoute(config) {
  const route = Object.fromEntries(
    Object.entries(defaultAssistantModel).map(([key, value]) => [key, config[key] ?? value]),
  )
  if (!route.provider.trim() || !route.model.trim()
    || !['off', 'low', 'high', 'max'].includes(route.reasoningEffort)) {
    throw new MaintainerTriageError('model_route', '请在插件设置中配置有效的辅助模型 provider、model 和思考档位')
  }
  return Object.freeze(route)
}

function sumAttemptUsages(attemptUsages) {
  const total = {}
  for (const sample of attemptUsages) {
    if (!sample || typeof sample !== 'object') continue
    for (const key of usageFields) {
      const count = sample[key]
      if (Number.isSafeInteger(count) && count >= 0) total[key] = (total[key] ?? 0) + count
    }
  }
  return total
}

async function readModelResponse(ctx, request, onAttemptUsage) {
  const { signal } = request
  signal?.throwIfAborted()
  const assembler = new BlockAssembler()
  let finish
  try {
    for await (const chunk of ctx.llm.stream(request)) {
      if (finish) throw new MaintainerTriageError('model_protocol', 'Harness 模型在结束后继续返回内容')
      assembler.push(chunk)
      // R3-P2-A: Flush live usage immediately as chunks arrive so a subsequently stalled stream
      // never hides already-reported token consumption on stage_timeout!
      if (chunk.type === 'usage') onAttemptUsage?.(assembler.usage)
      if (chunk.type === 'finish') finish = chunk.reason.kind
      signal?.throwIfAborted()
    }
    signal?.throwIfAborted()
    if (finish === 'error' || finish === 'aborted') {
      throw new MaintainerTriageError('model_error', 'Harness 模型请求未完成', { retryable: true })
    }
    if (finish !== 'stop') {
      throw new MaintainerTriageError('invalid_output', 'Harness 模型没有完整返回辅助分析结果')
    }
    const blocks = assembler.blocks()
    if (blocks.some(block => block.type !== 'text' && block.type !== 'reasoning')) {
      throw new MaintainerTriageError('invalid_output', 'Harness 模型返回了预期协议之外的内容')
    }
    const combined = blocks.filter(block => block.type === 'text').map(block => block.text).join('')
    return parseModelResult(combined)
  } finally {
    onAttemptUsage?.(assembler.usage)
  }
}

/** Adapt the Harness one-shot LLM stream for bounded helper calls (module inference / structured advisory slots). */
export function createHarnessModel(ctx, config = {}, agent) {
  const reviewer = resolveRoute(config)
  const formatRetries = config.formatRetries ?? defaultFormatRetries
  if (formatRetries !== 0 && formatRetries !== 1) {
    throw new RangeError('formatRetries must be 0 or 1')
  }
  const assist = async ({ system, payload, signal, onUsage, onReview, onProgress }) => {
    const { provider, model, reasoningEffort } = reviewer
    const request = {
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(agent === undefined ? {} : { sessionId: agent.session.id }),
      signal,
      system,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      }],
    }
    const attemptUsages = []
    const maxAttempts = 1 + formatRetries
    let initialFormatError
    let lastFormatError
    let completedAttempts = 0
    const emitProgress = () => {
      onProgress?.({
        attempts: completedAttempts,
        ...(initialFormatError && { initialFormatError }),
        usage: sumAttemptUsages(attemptUsages),
      })
    }
    try {
      for (let attempts = 1; attempts <= maxAttempts; attempts += 1) {
        completedAttempts = attempts
        emitProgress()
        const attempt = await readModelResponse(
          ctx,
          attempts === 1 ? request : {
            ...request,
            system: request.system + formatInstruction,
          },
          sample => {
            if (sample && typeof sample === 'object') attemptUsages[attempts - 1] = { ...sample }
            emitProgress()
          },
        )
        const usage = sumAttemptUsages(attemptUsages)
        signal?.throwIfAborted()
        if (attempt.formatError) {
          initialFormatError ??= attempt.formatError
          lastFormatError = attempt.formatError
          emitProgress()
          continue
        }
        if (Object.keys(usage).length > 0) onUsage?.(usage)
        onReview?.({
          attempts,
          formatRecovered: attempts > 1,
          succeeded: true,
          ...(initialFormatError && { initialFormatError }),
        })
        return attempt.result
      }
    } catch (error) {
      const usage = sumAttemptUsages(attemptUsages)
      if (Object.keys(usage).length > 0) onUsage?.(usage)
      if (completedAttempts > 0) {
        onReview?.({
          attempts: completedAttempts,
          formatRecovered: false,
          succeeded: false,
          ...(initialFormatError && { initialFormatError }),
          finalError: error instanceof MaintainerTriageError ? error.code : 'aborted',
        })
      }
      throw error
    }
    const usage = sumAttemptUsages(attemptUsages)
    if (Object.keys(usage).length > 0) onUsage?.(usage)
    onReview?.({
      attempts: completedAttempts,
      formatRecovered: false,
      succeeded: false,
      ...(initialFormatError && { initialFormatError }),
      finalError: lastFormatError,
    })
    throw new MaintainerTriageError(
      'invalid_output',
      `辅助模型在 ${maxAttempts} 次请求后未返回合法 JSON（${lastFormatError}），已触发确定性回退。`,
      { retryable: true },
    )
  }
  assist.reviewer = reviewer
  return assist
}

export function apply(ctx, config = {}) {
  if (Boolean(config.provider) !== Boolean(config.model)) {
    throw new Error('请同时配置维护者分诊插件的 provider 和 model')
  }
  const disableLlm = config.disableLlm === true
  const allowCallerStoreOverride = config.allowCallerStoreOverride !== false
  const allowCallerPolicyOverride = config.allowCallerPolicyOverride !== false

  const tool = defineTool({
    name: 'community_recommend_triage_assignees',
    description: 'Recommend strict Top-K (A/B/C) maintainer triage assignees for an open-source Issue (I1) or PR (P5) '
      + 'with unknown-capacity guardrails, separate avoided_overloaded list, PR author self-review exclusion, and optional '
      + 'bounded LLM assistance (quote-verified module hints + fact-locked advisory note). Strictly read-only (Hypothesis / shadow).',
    parameters,
    output,
    async execute(args, exec) {
      try {
        // P1-09: Enforce trusted configuration boundaries against untrusted caller arguments.
        if (disableLlm && args.llm_mode && args.llm_mode !== 'deterministic') {
          throw new ToolArgsError(['插件配置已启用 disableLlm，不允许调用方开启模型模式。'])
        }
        if (!allowCallerStoreOverride) {
          // P1-09: Lock ALL data, governance, module dictionary/alias/path, and replay clock overrides!
          const forbiddenStoreArgs = [
            'store_path',
            'scope',
            'profiles',
            'owners_text',
            'sig_roster',
            'candidate_committers',
            'strict_case_gitcode_id',
            'known_modules',
            'module_aliases',
            'module_paths',
            'evaluated_at',
          ].filter(key => args[key] != null)
          if (forbiddenStoreArgs.length > 0) {
            throw new ToolArgsError([
              `插件配置已锁定受信数据源与模块映射（allowCallerStoreOverride=false），禁止调用方覆盖：${forbiddenStoreArgs.join(', ')}`,
            ])
          }
        }
        if (!allowCallerPolicyOverride && args.policy != null) {
          throw new ToolArgsError(['插件配置已锁定受信策略（allowCallerPolicyOverride=false），禁止调用方覆盖 policy。'])
        }

        const effectiveMode = disableLlm ? 'deterministic' : (args.llm_mode ?? config.llmMode ?? 'hybrid')
        const effectiveStore = allowCallerStoreOverride
          ? (args.store_path ?? (config.profileStorePath || undefined))
          : (config.profileStorePath || undefined)
        const request = {
          ...args,
          llm_mode: effectiveMode,
          ...(effectiveStore ? { store_path: effectiveStore } : {}),
        }
        const model = effectiveMode === 'deterministic'
          ? null
          : createHarnessModel(ctx, config, exec.agent)
        return await recommendTriageAssignees(request, model, {
          pythonPath: config.pythonPath ?? 'python3',
          timeoutMs: config.timeoutMs ?? defaultTimeoutMs,
          llmStageTimeoutMs: config.llmStageTimeoutMs ?? defaultLlmStageTimeoutMs,
          signal: exec.signal,
        })
      } catch (error) {
        if (error instanceof ToolArgsError) throw error
        if (error?.code === 'input_error') throw new ToolArgsError([error.message])
        throw error
      }
    },
  })
  tool.parameters.additionalProperties = false
  ctx.tools.register(tool)
}
