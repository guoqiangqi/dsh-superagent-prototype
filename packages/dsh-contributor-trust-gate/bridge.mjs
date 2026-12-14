import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const workerPath = fileURLToPath(new URL('./python/bridge.py', import.meta.url))
const KiB = 1024
const maxInputBytes = 512 * KiB
const maxFrameBytes = 2 * 1024 * KiB
const maxLlmStages = 2
export const defaultTimeoutMs = 60_000
export const defaultLlmStageTimeoutMs = 15_000

const usageFields = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']

export class ContributorTrustGateError extends Error {
  constructor(code, message, { cause, retryable = false } = {}) {
    super(message, { cause })
    this.name = 'ContributorTrustGateError'
    this.code = code
    this.retryable = retryable
  }
}

function record(value) {
  if (!value || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

function inputError(message) {
  throw new ContributorTrustGateError('input_error', message)
}

function assertWellFormedStrings(value, path) {
  if (typeof value === 'string') {
    if (!value.isWellFormed()) inputError(`${path} contains an unpaired UTF-16 surrogate`)
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) assertWellFormedStrings(value[i], `${path}[${i}]`)
    return
  }
  if (record(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (!k.isWellFormed()) inputError(`${path} key contains an unpaired UTF-16 surrogate`)
      assertWellFormedStrings(v, `${path}.${k}`)
    }
  }
}

function inputObject(value, allowed, path) {
  if (!record(value)) inputError(`${path} must be an object`)
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    inputError(`${path} contains an unrecognized field`)
  }
}

function inputText(value, maxBytes, path, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) {
    inputError(`${path} must be ${allowEmpty ? 'a string' : 'a non-empty string'}`)
  }
  if (Buffer.byteLength(value) > maxBytes) inputError(`${path} exceeds ${maxBytes} UTF-8 bytes`)
}

function inputStringArray(value, maxItems, maxItemBytes, path) {
  if (!Array.isArray(value) || value.length > maxItems) {
    inputError(`${path} must be an array of at most ${maxItems} items`)
  }
  for (const item of value) inputText(item, maxItemBytes, `${path} item`)
}

function validateInput(input) {
  inputObject(input, [
    'work_item', 'profile', 'profiles', 'store_path', 'require_repository_match', 'owners_text',
    'policy', 'llm_mode', 'evaluated_at',
  ], 'Trust gate input')

  inputObject(input.work_item, [
    'platform', 'repository', 'kind', 'number', 'author',
    'title', 'body', 'created_at', 'labels', 'changed_files', 'static_check',
  ], 'work_item')
  if (input.work_item.platform !== undefined) inputText(input.work_item.platform, 64, 'work_item.platform')
  inputText(input.work_item.repository, 512, 'work_item.repository')
  if (!['issue', 'pr'].includes(input.work_item.kind)) inputError('work_item.kind must be "issue" or "pr"')
  if (!Number.isSafeInteger(input.work_item.number) || input.work_item.number < 1) {
    inputError('work_item.number must be a positive integer')
  }
  if (typeof input.work_item.author !== 'string' || !input.work_item.author.replace(/^@+\s*/, '').trim()) {
    inputError('准入检查必须提供平台确认的 work_item.author 规范账号')
  }
  inputText(input.work_item.author, 256, 'work_item.author')
  if (input.work_item.title !== undefined) inputText(input.work_item.title, 4 * KiB, 'work_item.title', true)
  if (input.work_item.body !== undefined) inputText(input.work_item.body, 128 * KiB, 'work_item.body', true)
  if (input.work_item.created_at != null) inputText(input.work_item.created_at, 128, 'work_item.created_at')
  if (input.work_item.labels !== undefined) inputStringArray(input.work_item.labels, 100, 256, 'work_item.labels')
  if (input.work_item.changed_files !== undefined) inputStringArray(input.work_item.changed_files, 500, 1024, 'work_item.changed_files')
  if (input.work_item.static_check != null) {
    inputObject(input.work_item.static_check, [
      'status', 'findings_total', 'findings_resolved', 'findings_ignored', 'skill_id',
    ], 'work_item.static_check')
  }

  if (input.profile != null && !record(input.profile)) inputError('profile must be an object')
  if (input.profiles != null) {
    if (!Array.isArray(input.profiles) || input.profiles.length > 500) {
      inputError('profiles must be an array of at most 500 items')
    }
    for (const p of input.profiles) {
      if (!record(p)) inputError('Each profile in profiles must be an object')
    }
  }
  if (input.require_repository_match !== undefined && typeof input.require_repository_match !== 'boolean') {
    inputError('require_repository_match must be a boolean')
  }
  if (input.store_path != null) inputText(input.store_path, 4 * KiB, 'store_path')
  if (input.owners_text != null) inputText(input.owners_text, 128 * KiB, 'owners_text', true)
  if (input.evaluated_at != null) inputText(input.evaluated_at, 128, 'evaluated_at')
  if (input.llm_mode !== undefined && !['hybrid', 'deterministic', 'classify_only', 'advisory_only'].includes(input.llm_mode)) {
    inputError('llm_mode must be one of hybrid, deterministic, classify_only, advisory_only')
  }
  if (input.policy != null && !record(input.policy)) inputError('policy must be an object')
  assertWellFormedStrings(input, 'Trust gate input')

  let encoded
  try {
    encoded = JSON.stringify({ op: 'evaluate', input })
  } catch (error) {
    throw new ContributorTrustGateError('input_error', 'Trust gate input must be JSON-serializable', { cause: error })
  }
  if (Buffer.byteLength(encoded) > maxInputBytes) {
    inputError(`Trust gate input exceeds ${maxInputBytes} UTF-8 bytes`)
  }
  return encoded + '\n'
}

export async function evaluationFingerprint(reviewer, extraBinding = {}) {
  const hash = createHash('sha256').update(JSON.stringify({
    reviewer: reviewer ?? { mode: 'deterministic' },
    ...extraBinding,
  }))
  async function visit(relative) {
    const entries = await readdir(new URL(relative, import.meta.url), { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const name = relative + entry.name
      if (entry.isDirectory() && entry.name !== '__pycache__') await visit(name + '/')
      else if (entry.isFile() && /\.(py|json|ya?ml)$/.test(entry.name)) {
        hash.update(name).update('\0').update(await readFile(new URL(name, import.meta.url))).update('\0')
      }
    }
  }
  for (const name of ['./index.mjs', './bridge.mjs', './plugin-manifest.json']) {
    hash.update(name).update('\0').update(await readFile(new URL(name, import.meta.url))).update('\0')
  }
  await visit('./python/')
  return hash.digest('hex')
}

function invalidFrame() {
  return new ContributorTrustGateError('worker_protocol', 'The contributor trust gate worker returned an invalid protocol message')
}

async function* frames(stream) {
  let pending = []
  let size = 0
  for await (const chunk of stream) {
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline
      size += end - start
      if (size > maxFrameBytes) throw invalidFrame()
      pending.push(chunk.subarray(start, end))
      if (newline < 0) break
      let frame
      try {
        frame = JSON.parse(Buffer.concat(pending, size).toString('utf8'))
      } catch {
        throw invalidFrame()
      }
      if (!record(frame)) throw invalidFrame()
      yield frame
      pending = []
      size = 0
      start = end + 1
    }
  }
  if (size !== 0) throw invalidFrame()
}

function writeMessage(stdin, line) {
  return new Promise((resolve, reject) => {
    stdin.write(line, error => error ? reject(error) : resolve())
  })
}

function workerEnvironment() {
  const env = { PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' }
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return env
}

function mergeUsage(target, sample) {
  if (!record(sample)) return
  for (const key of usageFields) {
    const count = sample[key]
    if (Number.isSafeInteger(count) && count >= 0) target[key] = (target[key] ?? 0) + count
  }
}

function resolveStageBudgetMs(timeoutMs, requestedStageTimeoutMs, startedAtMs) {
  const remainingMs = timeoutMs - (Date.now() - startedAtMs)
  const reserveMs = Math.min(2_000, Math.max(80, Math.floor(timeoutMs * 0.25)))
  const maxSafeBudget = Math.max(20, remainingMs - reserveMs)
  return Math.min(requestedStageTimeoutMs, maxSafeBudget)
}

async function handleModelRequest(frame, model, {
  parentSignal,
  stageTimeoutMs,
  stopped,
  onUsage,
  onReview,
}) {
  if (typeof frame.stage !== 'string' || typeof frame.system !== 'string' || !record(frame.payload)) {
    throw invalidFrame()
  }
  if (typeof model !== 'function') {
    return JSON.stringify({
      type: 'model_error',
      code: 'model_unavailable',
      message: 'No Harness model callback was supplied',
    }) + '\n'
  }

  const stageController = new AbortController()
  const stageSignal = AbortSignal.any([parentSignal, stageController.signal])
  let stageTimedOut = false
  let stageSettled = false
  let stageUsageCommitted = false
  let stageReviewCommitted = false
  let liveUsageSnapshot = null
  let liveProgress = { attempts: 0, initialFormatError: undefined }
  let rejectStageTimeout
  const stageTimeoutPromise = new Promise((_, reject) => { rejectStageTimeout = reject })
  stageTimeoutPromise.catch(() => {})

  const stageTimer = setTimeout(() => {
    stageTimedOut = true
    const err = new ContributorTrustGateError('stage_timeout', `Optional LLM stage ${frame.stage} timed out`, { retryable: true })
    rejectStageTimeout(err)
    stageController.abort(err)
  }, stageTimeoutMs)

  try {
    const result = await Promise.race([
      model({
        stage: frame.stage,
        system: frame.system,
        payload: frame.payload,
        signal: stageSignal,
        onProgress: snap => {
          if (stageSettled || !record(snap)) return
          if (Number.isSafeInteger(snap.attempts) && snap.attempts > 0) {
            liveProgress = { attempts: snap.attempts, initialFormatError: snap.initialFormatError }
          }
          if (record(snap.usage) && Object.keys(snap.usage).length > 0) {
            liveUsageSnapshot = { ...snap.usage }
          }
        },
        onUsage: sample => {
          if (!stageSettled) {
            stageUsageCommitted = true
            onUsage(sample)
          }
        },
        onReview: outcome => {
          if (!stageSettled && (!stageTimedOut || outcome?.succeeded === false)) {
            stageReviewCommitted = true
            onReview({ stage: frame.stage, ...outcome })
          }
        },
      }),
      stageTimeoutPromise,
      stopped,
    ])
    if (parentSignal.aborted) throw parentSignal.reason
    if (stageTimedOut || stageController.signal.aborted) {
      throw stageController.signal.reason
        ?? new ContributorTrustGateError('stage_timeout', `Optional LLM stage ${frame.stage} timed out`, { retryable: true })
    }
    if (!record(result)) {
      return JSON.stringify({
        type: 'model_error',
        code: 'invalid_output',
        message: 'The Harness model did not return a JSON object',
      }) + '\n'
    }
    const line = JSON.stringify({ type: 'model_response', result })
    if (Buffer.byteLength(line) > maxFrameBytes) {
      return JSON.stringify({
        type: 'model_error',
        code: 'output_too_large',
        message: 'The Harness model response exceeded the frame size limit',
      }) + '\n'
    }
    return line + '\n'
  } catch (error) {
    if (parentSignal.aborted) throw parentSignal.reason
    const code = stageTimedOut
      ? 'stage_timeout'
      : (error instanceof ContributorTrustGateError ? error.code : 'model_error')
    if (!stageUsageCommitted && liveUsageSnapshot && Object.keys(liveUsageSnapshot).length > 0) {
      stageUsageCommitted = true
      onUsage(liveUsageSnapshot)
    }
    if (!stageReviewCommitted && liveProgress.attempts > 0) {
      stageReviewCommitted = true
      onReview({
        stage: frame.stage,
        attempts: liveProgress.attempts,
        formatRecovered: false,
        succeeded: false,
        ...(liveProgress.initialFormatError && { initialFormatError: liveProgress.initialFormatError }),
        finalError: code,
      })
    }
    return JSON.stringify({
      type: 'model_error',
      code,
      message: error?.message || 'Optional LLM assist failed',
    }) + '\n'
  } finally {
    stageSettled = true
    clearTimeout(stageTimer)
  }
}

export async function evaluateContributorTrustGate(input, model, {
  pythonPath = 'python3',
  timeoutMs = defaultTimeoutMs,
  llmStageTimeoutMs = defaultLlmStageTimeoutMs,
  signal: callerSignal,
} = {}) {
  callerSignal?.throwIfAborted()
  if (model != null && typeof model !== 'function') {
    throw new TypeError('model must be a function when provided')
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError('timeoutMs must be a positive supported timer duration')
  }
  if (!Number.isInteger(llmStageTimeoutMs) || llmStageTimeoutMs < 1 || llmStageTimeoutMs > 2_147_483_647) {
    throw new RangeError('llmStageTimeoutMs must be a positive supported timer duration')
  }

  const normalizedInput = {
    ...input,
    llm_mode: input?.llm_mode ?? (model ? 'hybrid' : 'deterministic'),
  }
  const line = validateInput(normalizedInput)
  const startedAtMs = Date.now()

  const deadline = new AbortController()
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline.signal]) : deadline.signal
  const child = spawn(pythonPath, [workerPath], {
    env: workerEnvironment(),
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  })
  let spawnError
  child.on('error', error => { spawnError = error })
  child.stdin.on('error', () => {})
  const closed = new Promise(resolve => {
    child.once('close', (code, reason) => resolve({ code, reason }))
  })
  let rejectOnAbort
  const cancelled = new Promise((_, reject) => { rejectOnAbort = reject })
  const abort = () => {
    child.kill('SIGKILL')
    rejectOnAbort(signal.reason)
  }
  cancelled.catch(() => {})
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => {
    deadline.abort(new ContributorTrustGateError('timeout', 'Contributor trust gate evaluation timed out', { retryable: true }))
  }, timeoutMs)

  try {
    await Promise.race([writeMessage(child.stdin, line), cancelled]).catch(error => {
      if (signal.aborted) throw signal.reason
      if (!['EPIPE', 'ERR_STREAM_DESTROYED'].includes(error.code)) throw error
    })
    const stopped = Promise.race([
      cancelled,
      closed.then(() => {
        throw new ContributorTrustGateError('worker_error', 'The contributor trust gate worker exited unexpectedly')
      }),
    ])
    stopped.catch(() => {})

    let result
    const usage = {}
    const reviews = []
    let llmStageCount = 0

    for await (const frame of frames(child.stdout)) {
      signal.throwIfAborted()
      if (result) throw invalidFrame()
      if (frame.type === 'model_request') {
        llmStageCount += 1
        if (llmStageCount > maxLlmStages) throw invalidFrame()
        const stageBudgetMs = resolveStageBudgetMs(timeoutMs, llmStageTimeoutMs, startedAtMs)
        const responseLine = await handleModelRequest(frame, model, {
          parentSignal: signal,
          stageTimeoutMs: stageBudgetMs,
          stopped,
          onUsage: sample => mergeUsage(usage, sample),
          onReview: outcome => reviews.push(outcome),
        })
        await Promise.race([writeMessage(child.stdin, responseLine), cancelled])
      } else if (frame.type === 'result' && record(frame.result)) {
        result = frame.result
        child.stdin.end()
      } else if (frame.type === 'error' && record(frame.error)
        && typeof frame.error.message === 'string' && typeof frame.error.code === 'string') {
        throw new ContributorTrustGateError(frame.error.code, frame.error.message, {
          retryable: frame.error.retryable === true,
        })
      } else {
        throw invalidFrame()
      }
    }

    const { code } = await closed
    signal.throwIfAborted()
    if (spawnError) {
      throw new ContributorTrustGateError('worker_start', 'Could not start the configured Python interpreter', { cause: spawnError })
    }
    if (code !== 0 || !result) {
      throw new ContributorTrustGateError('worker_error', 'The contributor trust gate worker exited without a complete result')
    }

    const evaluation = await evaluationFingerprint(model?.reviewer, {
      snapshot_sha256: result.data_freshness?.snapshot_sha256 ?? null,
      llm_mode: result.trace?.llm_mode_requested ?? normalizedInput.llm_mode,
      snapshot_fresh: result.data_freshness?.snapshot_fresh ?? null,
    })

    // #27: Only count LLM assist as `hybrid_llm_assisted` when Python semantic validation accepted Stage 1 or Stage 3!
    const anyLlmSucceeded = Boolean(result.trace?.stage1_semantic_accepted)
      || Boolean(result.trace?.stage3_semantic_accepted)
    const method = llmStageCount === 0
      ? 'deterministic_only'
      : anyLlmSucceeded
        ? 'hybrid_llm_assisted'
        : 'deterministic_fallback'

    // Reflect semantic rejection in review items so format-ok-but-semantically-rejected replies are transparent
    const reconciledReviews = reviews.map(r => {
      if (!r.succeeded) return r
      if (r.stage === 'classify_submission_cues' && !result.trace?.stage1_semantic_accepted) {
        return { ...r, succeeded: false, finalError: 'semantic_rejected' }
      }
      if (r.stage === 'summarize_gate_advisory' && !result.trace?.stage3_semantic_accepted) {
        return { ...r, succeeded: false, finalError: 'semantic_rejected' }
      }
      return r
    })

    return {
      ...result,
      analysis: {
        method,
        ...(Object.keys(usage).length > 0 ? { usage } : {}),
        ...(reconciledReviews.length > 0 ? { reviews: reconciledReviews } : {}),
        ...(model?.reviewer ? { reviewer: { ...model.reviewer } } : {}),
        evaluation_sha256: evaluation,
      },
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason
    if (spawnError) {
      throw new ContributorTrustGateError('worker_start', 'Could not start the configured Python interpreter', { cause: spawnError })
    }
    if (error instanceof ContributorTrustGateError) throw error
    throw new ContributorTrustGateError('worker_error', 'Could not exchange data with the contributor trust gate worker', { cause: error })
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
}
