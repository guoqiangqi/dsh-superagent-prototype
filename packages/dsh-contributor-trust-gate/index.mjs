import Schema from '@deepseek-ai/schemastery'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import {
  ContributorTrustGateError,
  defaultLlmStageTimeoutMs,
  defaultTimeoutMs,
  evaluateContributorTrustGate,
} from './bridge.mjs'

export const name = 'community-contributor-trust-gate'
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
  llmMode: Schema.union(['hybrid', 'deterministic', 'classify_only', 'advisory_only'])
    .default('hybrid')
    .description('Default execution mode when disableLlm is false'),
  disableLlm: Schema.boolean()
    .default(false)
    .description('Hard kill switch: when true, caller tool arguments cannot enable any LLM calls'),
  profileStorePath: Schema.string()
    .default('')
    .description('Trusted default read-only JSON or SQLite contributor trust profile store path'),
  allowCallerStoreOverride: Schema.boolean()
    .default(true)
    .description('When false, rejects caller overrides to store_path / profile / profiles / owners_text / evaluated_at'),
  allowCallerPolicyOverride: Schema.boolean()
    .default(true)
    .description('When false, rejects caller overrides to deterministic trust & anti-abuse policy'),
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
      platform: { ...optionalText, description: 'Hosting platform name, e.g. gitcode, atomgit, github. Defaults to gitcode.' },
      repository: { ...text, description: 'Target repository as owner/repo, e.g. cann/ops-nn.' },
      kind: { ...text, enum: ['issue', 'pr'], description: 'Submitted work item type: issue or pr.' },
      number: { type: 'integer', required: true, description: 'Positive platform Issue or PR number.' },
      author: { ...text, description: 'Canonical platform contributor handle; REQUIRED for trust & anti-abuse gating.' },
      title: { ...optionalText, description: 'Original Issue or PR title.' },
      body: { ...optionalText, description: 'Original Issue or PR body text.' },
      created_at: { ...nullable(optionalText), description: 'Optional ISO-8601 creation timestamp.' },
      labels: { type: 'array', items: optionalText, description: 'Existing platform labels.' },
      changed_files: { type: 'array', items: optionalText, description: 'Changed file paths for PR.' },
      static_check: {
        ...nullable(object({
          status: {
            ...optionalText,
            enum: ['not_run', 'passed_first_try', 'remediated_pass', 'failed_pending', 'ignored_all_bot_findings'],
            description: 'Current static scan / Review Skill remediation fulfillment state.',
          },
          findings_total: { ...nullable({ type: 'integer' }) },
          findings_resolved: { ...nullable({ type: 'integer' }) },
          findings_ignored: { ...nullable({ type: 'integer' }) },
          skill_id: { ...nullable(optionalText) },
        })),
        description: 'Optional static check remediation fulfillment snapshot for Compile queue credit flywheel.',
      },
    }),
    required: true,
    description: 'Incoming Issue or PR waiting for admission or Compile queue gating.',
  },
  profile: {
    ...nullable(openObject),
    description: 'Optional inline contributor trust profile object for work_item.author (blocked if allowCallerStoreOverride is false).',
  },
  profiles: {
    type: 'array',
    items: openObject,
    description: 'Optional inline contributor profile array (blocked if allowCallerStoreOverride is false).',
  },
  store_path: {
    ...nullable(optionalText),
    description: 'Read-only path to local JSON/SQLite contributor profile store (blocked if allowCallerStoreOverride is false).',
  },
  owners_text: {
    ...nullable(optionalText),
    description: 'Authoritative OWNERS or CANN sig-info.yaml text locking T1 roles (blocked if allowCallerStoreOverride is false).',
  },
  evaluated_at: {
    ...nullable(optionalText),
    description: 'Optional ISO-8601 evaluation clock for deterministic offline replay (blocked if allowCallerStoreOverride is false).',
  },
  policy: {
    ...openObject,
    description: 'Optional deterministic VIT-T & anti-abuse threshold overrides (blocked if allowCallerPolicyOverride is false).',
  },
  llm_mode: {
    ...optionalText,
    enum: ['hybrid', 'deterministic', 'classify_only', 'advisory_only'],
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
        author: text,
      }),
      required: true,
    },
    authority: { ...text, enum: ['Hypothesis'] },
    egress_mode_recommended: { ...text, enum: ['shadow'] },
    verdict: { ...text, enum: ['intercept', 'defer', 'admit'] },
    queue_priority: { ...text, enum: ['rejected_at_gate', 'lowest_defer', 'normal', 'expedite'] },
    compile_gate_recommendation: {
      ...text,
      enum: ['block_compile', 'hold_manual_review', 'standard_queue', 'prioritize_compile'],
    },
    contributor_archetype: text,
    static_check_credit_applied: { type: 'boolean', required: true },
    decision_reasons: { type: 'array', required: true, items: optionalText },
    trust_profile: { ...openObject, required: true },
    anti_abuse: { ...openObject, required: true },
    maintainer_queue_digest: { ...openObject, required: true },
    submission_cues: {
      type: 'array',
      required: true,
      items: object({
        cue_type: text,
        confidence: { type: 'number', required: true },
        evidence_field: text,
        evidence_quote: text,
        evidence_span: { type: 'array', required: true, items: { type: 'integer' } },
        evidence_span_utf16: { type: 'array', required: true, items: { type: 'integer' } },
        evidence_quote_shortened: { type: 'boolean' },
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
      '贡献者可信画像准入评估已完成（Hypothesis / 建议外层策略运行于 shadow 对照或人工确认模式，插件零写权限）。',
      value.executive_summary,
    ]
    if (value.llm_advisory_note) {
      lines.push(`[模型补充建议] ${value.llm_advisory_note}`)
    }
    const triggered = value.anti_abuse?.triggered_codes ?? []
    if (triggered.length > 0) {
      lines.push(`  [反刷单信号] risk=${value.anti_abuse.risk_level} · ${triggered.join(', ')}`)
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
    throw new ContributorTrustGateError('model_route', '请在插件设置中配置有效的辅助模型 provider、model 和思考档位')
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
      if (finish) throw new ContributorTrustGateError('model_protocol', 'Harness 模型在结束后继续返回内容')
      assembler.push(chunk)
      if (chunk.type === 'usage') onAttemptUsage?.(assembler.usage)
      if (chunk.type === 'finish') finish = chunk.reason.kind
      signal?.throwIfAborted()
    }
    signal?.throwIfAborted()
    if (finish === 'error' || finish === 'aborted') {
      throw new ContributorTrustGateError('model_error', 'Harness 模型请求未完成', { retryable: true })
    }
    if (finish !== 'stop') {
      throw new ContributorTrustGateError('invalid_output', 'Harness 模型没有完整返回辅助分析结果')
    }
    const blocks = assembler.blocks()
    if (blocks.some(block => block.type !== 'text' && block.type !== 'reasoning')) {
      throw new ContributorTrustGateError('invalid_output', 'Harness 模型返回了预期协议之外的内容')
    }
    const combined = blocks.filter(block => block.type === 'text').map(block => block.text).join('')
    return parseModelResult(combined)
  } finally {
    onAttemptUsage?.(assembler.usage)
  }
}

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
          finalError: error instanceof ContributorTrustGateError ? error.code : 'aborted',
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
    throw new ContributorTrustGateError(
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
    throw new Error('请同时配置贡献者可信画像准入插件的 provider 和 model')
  }
  const disableLlm = config.disableLlm === true
  const allowCallerStoreOverride = config.allowCallerStoreOverride !== false
  const allowCallerPolicyOverride = config.allowCallerPolicyOverride !== false

  const tool = defineTool({
    name: 'community_evaluate_contributor_trust_gate',
    description: 'Evaluate an open-source Issue or PR contributor trust profile across 4 dimensions (身份清晰度 T1-T2, 参与态度 T3-T5, '
      + '交付质量 T6, 社区认可度 T7-T8) × 3 tiers (红线项 redline, 建议项 advisory, 优选项 preferred) plus S1-S6 anti-abuse signals '
      + 'to recommend intercept / defer / admit, review & Compile queue priority, and candidate committer cultivation. Strictly read-only (Hypothesis / shadow).',
    parameters,
    output,
    async execute(args, exec) {
      try {
        if (disableLlm && args.llm_mode && args.llm_mode !== 'deterministic') {
          throw new ToolArgsError(['插件配置已启用 disableLlm，不允许调用方开启模型模式。'])
        }
        if (!allowCallerStoreOverride) {
          const forbiddenStoreArgs = [
            'store_path',
            'profile',
            'profiles',
            'owners_text',
            'evaluated_at',
          ].filter(key => args[key] != null)
          if (forbiddenStoreArgs.length > 0) {
            throw new ToolArgsError([
              `插件配置已锁定受信画像数据源（allowCallerStoreOverride=false），禁止调用方覆盖：${forbiddenStoreArgs.join(', ')}`,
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
        return await evaluateContributorTrustGate(request, model, {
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
