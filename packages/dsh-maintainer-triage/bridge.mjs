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

export class MaintainerTriageError extends Error {
  constructor(code, message, { cause, retryable = false } = {}) {
    super(message, { cause })
    this.name = 'MaintainerTriageError'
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
  throw new MaintainerTriageError('input_error', message)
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
    'work_item', 'scope', 'profiles', 'store_path', 'require_repository_match', 'owners_text',
    'sig_roster', 'candidate_committers', 'strict_case_gitcode_id',
    'known_modules', 'module_aliases', 'module_paths', 'policy', 'llm_mode', 'evaluated_at',
  ], 'Triage input')

  inputObject(input.work_item, [
    'platform', 'repository', 'kind', 'number', 'title', 'body',
    'author', 'labels', 'module_hints', 'changed_files',
  ], 'work_item')
  if (input.work_item.platform !== undefined) inputText(input.work_item.platform, 64, 'work_item.platform')
  inputText(input.work_item.repository, 512, 'work_item.repository')
  if (!['issue', 'pr'].includes(input.work_item.kind)) inputError('work_item.kind must be "issue" or "pr"')
  if (!Number.isSafeInteger(input.work_item.number) || input.work_item.number < 1) {
    inputError('work_item.number must be a positive integer')
  }
  if (input.work_item.title !== undefined) inputText(input.work_item.title, 4 * KiB, 'work_item.title', true)
  if (input.work_item.body !== undefined) inputText(input.work_item.body, 128 * KiB, 'work_item.body', true)
  if (input.work_item.kind === 'pr') {
    if (typeof input.work_item.author !== 'string' || !input.work_item.author.replace(/^@+/, '').trim()) {
      inputError('PR 派审必须提供平台确认的 work_item.author 规范账号')
    }
    inputText(input.work_item.author, 256, 'work_item.author')
  } else if (input.work_item.author != null) {
    inputText(input.work_item.author, 256, 'work_item.author', true)
  }
  if (input.work_item.labels !== undefined) inputStringArray(input.work_item.labels, 100, 256, 'work_item.labels')
  if (input.work_item.module_hints !== undefined) inputStringArray(input.work_item.module_hints, 50, 256, 'work_item.module_hints')
  if (input.work_item.changed_files !== undefined) inputStringArray(input.work_item.changed_files, 500, 1024, 'work_item.changed_files')

  if (input.require_repository_match !== undefined && typeof input.require_repository_match !== 'boolean') {
    inputError('require_repository_match must be a boolean')
  }
  if (input.store_path != null) inputText(input.store_path, 4 * KiB, 'store_path')
  if (input.owners_text != null) inputText(input.owners_text, 128 * KiB, 'owners_text', true)
  if (input.evaluated_at != null) inputText(input.evaluated_at, 128, 'evaluated_at')
  if (input.llm_mode !== undefined && !['hybrid', 'deterministic', 'infer_only', 'summary_only'].includes(input.llm_mode)) {
    inputError('llm_mode must be one of hybrid, deterministic, infer_only, summary_only')
  }
  if (input.scope != null) {
    if (!record(input.scope)) inputError('scope must be an object')
    if ('potential_candidates' in input.scope) {
      inputError('scope.potential_candidates 已在 v0.6.0 下线，请改用带 gitcode_id、mentor、paths、expires_at 的 candidate_committers')
    }
    inputObject(input.scope, ['committers', 'maintainers', 'contributors', 'related_contributors'], 'scope')
    for (const key of ['committers', 'maintainers', 'contributors', 'related_contributors']) {
      if (input.scope[key] !== undefined) inputStringArray(input.scope[key], 200, 256, `scope.${key}`)
    }
  }
  if (input.sig_roster != null && !record(input.sig_roster)) {
    inputError('sig_roster must be an object')
  }
  if (input.candidate_committers != null) {
    if (!Array.isArray(input.candidate_committers) || input.candidate_committers.length > 200) {
      inputError('candidate_committers must be an array of at most 200 items')
    }
    for (const cand of input.candidate_committers) {
      if (!record(cand)) inputError('Each candidate_committer must be an object')
    }
  }
  if (input.strict_case_gitcode_id != null && typeof input.strict_case_gitcode_id !== 'boolean') {
    inputError('strict_case_gitcode_id must be a boolean')
  }
  if (input.profiles != null) {
    if (!Array.isArray(input.profiles) || input.profiles.length > 300) {
      inputError('profiles must be an array of at most 300 items')
    }
    for (const profile of input.profiles) {
      if (!record(profile)) inputError('Each profile must be an object')
    }
  }
  if (input.known_modules != null) inputStringArray(input.known_modules, 200, 256, 'known_modules')
  if (input.module_aliases != null && !record(input.module_aliases)) inputError('module_aliases must be an object')
  if (input.module_paths != null && !record(input.module_paths)) inputError('module_paths must be an object')
  if (input.policy != null && !record(input.policy)) inputError('policy must be an object')

  let encoded
  try {
    encoded = JSON.stringify({ op: 'recommend', input })
  } catch (error) {
    throw new MaintainerTriageError('input_error', 'Triage input must be JSON-serializable', { cause: error })
  }
  if (Buffer.byteLength(encoded) > maxInputBytes) {
    inputError(`Triage input exceeds ${maxInputBytes} UTF-8 bytes`)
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
  return new MaintainerTriageError('worker_protocol', 'The maintainer triage worker returned an invalid protocol message')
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
  // Always reserve buffer time so Python can finish deterministic fallback and emit its result frame.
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

  // P1-10: Give each optional LLM stage its own bounded abort signal without killing the Worker,
  // and re-check timeout state after Promise.race so callbacks resolving inside `abort` NEVER bypass stage_timeout.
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
    const err = new MaintainerTriageError('stage_timeout', `Optional LLM stage ${frame.stage} timed out`, { retryable: true })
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
        ?? new MaintainerTriageError('stage_timeout', `Optional LLM stage ${frame.stage} timed out`, { retryable: true })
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
      : (error instanceof MaintainerTriageError ? error.code : 'model_error')
    // R3-P2-A: If the stream hung after reporting usage chunks (so `for await` never returned),
    // commit the live usage ledger and failed review outcome immediately upon stage settlement!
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

/**
 * Run maintainer-profile triage recommendation via the Python engine.
 * `model` is optional: omit it or pass `llm_mode: 'deterministic'` for pure deterministic execution.
 */
export async function recommendTriageAssignees(input, model, {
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
    deadline.abort(new MaintainerTriageError('timeout', 'Maintainer triage recommendation timed out', { retryable: true }))
  }, timeoutMs)

  try {
    await Promise.race([writeMessage(child.stdin, line), cancelled]).catch(error => {
      if (signal.aborted) throw signal.reason
      if (!['EPIPE', 'ERR_STREAM_DESTROYED'].includes(error.code)) throw error
    })
    const stopped = Promise.race([
      cancelled,
      closed.then(() => {
        throw new MaintainerTriageError('worker_error', 'The maintainer triage worker exited unexpectedly')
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
        throw new MaintainerTriageError(frame.error.code, frame.error.message, {
          retryable: frame.error.retryable === true,
        })
      } else {
        throw invalidFrame()
      }
    }

    const { code } = await closed
    signal.throwIfAborted()
    if (spawnError) {
      throw new MaintainerTriageError('worker_start', 'Could not start the configured Python interpreter', { cause: spawnError })
    }
    if (code !== 0 || !result) {
      throw new MaintainerTriageError('worker_error', 'The maintainer triage worker exited without a complete result')
    }

    // P2-01: Bind effective policy_sha256, full-content snapshot_sha256, and freshness state into evaluation_sha256.
    const evaluation = await evaluationFingerprint(model?.reviewer, {
      policy_sha256: result.trace?.policy_sha256 ?? null,
      snapshot_sha256: result.trace?.snapshot_sha256 ?? null,
      roster_commit_sha: result.trace?.roster_commit_sha ?? null,
      strict_case_gitcode_id: result.trace?.strict_case_gitcode_id ?? false,
      llm_mode: result.trace?.llm_mode ?? normalizedInput.llm_mode,
      synced_at_status: result.data_freshness?.synced_at_status ?? null,
      is_stale: result.data_freshness?.is_stale ?? false,
    })

    // P2-02: Report `hybrid_llm_assisted` whenever ANY LLM stage succeeded and contributed;
    // only report `deterministic_fallback` when every attempted LLM stage fell back.
    const anyLlmSucceeded = Boolean(result.trace?.module_inference_used_llm)
      || result.summary_source === 'deterministic_plus_llm_advisory'
    const method = llmStageCount === 0
      ? 'deterministic_only'
      : anyLlmSucceeded
        ? 'hybrid_llm_assisted'
        : 'deterministic_fallback'

    return {
      ...result,
      analysis: {
        method,
        ...(Object.keys(usage).length > 0 ? { usage } : {}),
        ...(reviews.length > 0 ? { reviews } : {}),
        ...(model?.reviewer ? { reviewer: { ...model.reviewer } } : {}),
        evaluation_sha256: evaluation,
      },
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason
    if (spawnError) {
      throw new MaintainerTriageError('worker_start', 'Could not start the configured Python interpreter', { cause: spawnError })
    }
    if (error instanceof MaintainerTriageError) throw error
    throw new MaintainerTriageError('worker_error', 'Could not exchange data with the maintainer triage worker', { cause: error })
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
}
