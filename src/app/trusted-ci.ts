/** Dedicated CI endpoint. No forge credentials, repository code, comments or raw logs leave the host. */
import { createHash, createPublicKey, randomUUID, verify, type KeyObject } from 'node:crypto'
import { z } from 'zod'
import { matchingVerificationRules, type CompiledPolicy } from '@community-workflows/policy-engine'
import type { Forge, ForgeItem } from '../hosting/forge.ts'
import type { SqlitePolicyStateStore } from './policy-state-store.ts'

const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const unique = (items: string[]) => [...new Set(items)].sort()
const MAX_BYTES = 128 * 1024
const text = z.string().trim().min(1).max(256)
const receipt = z.object({
  version: z.literal(1), planId: z.string().regex(/^[a-f0-9]{64}$/), nonce: z.string().uuid(),
  runId: text, attempt: z.number().int().positive(), headSha: z.string().regex(sha),
  checkoutSha: z.string().regex(sha), treeSha: z.string().regex(sha), passed: z.boolean(),
  passedJobs: z.array(text).max(512),
  hardware: z.array(z.object({
    label: text, device: text, passed: z.boolean(), passedJobs: z.array(text).max(512),
  }).strict()).max(64),
}).strict()

type Receipt = z.infer<typeof receipt>
export type CiPlan = NonNullable<Awaited<ReturnType<typeof buildCiPlan>>>
export type CiStatus = 'not_configured' | 'not_required' | 'unavailable' | 'pending' | 'invalid' | 'failed' | 'passed'
export type CiResult = { status: CiStatus; planId?: string; evidenceId?: string }

/** Only a platform-reported prospective merge, with the actual base/head parents, is eligible. */
export async function buildCiPlan(forge: Forge, item: ForgeItem, compiled: CompiledPolicy, paths: readonly string[], signal?: AbortSignal) {
  const headSha = item.head?.sha
  const { baseSha, baseRef, mergeCommitSha } = item
  if (!headSha || !baseSha || !baseRef || !mergeCommitSha || !forge.readCommit
    || ![headSha, baseSha, mergeCommitSha].every(value => sha.test(value))) return
  const candidate = await forge.readCommit(mergeCommitSha, signal)
  if (!candidate || candidate.sha !== mergeCommitSha || !sha.test(candidate.treeSha)
    || candidate.parents.length !== 2 || candidate.parents[0] !== baseSha || candidate.parents[1] !== headSha) return
  const rules = matchingVerificationRules(compiled, baseRef, paths)
  const hardware = unique(rules.flatMap(rule => rule.requiredHardwareLabels)).map(label => ({
    label, jobs: unique(rules.filter(rule => rule.requiredHardwareLabels.includes(label)).flatMap(rule => rule.requiredCiJobs)),
  }))
  const binding = {
    version: 1, source: forge.source, repoKey: forge.repository, prNumber: item.number, headSha, baseSha, targetBranch: baseRef,
    checkoutSha: mergeCommitSha, treeSha: candidate.treeSha, verificationHash: compiled.snapshot.domains.verification,
    requiredCiJobs: unique(rules.flatMap(rule => rule.requiredCiJobs)), hardware,
  }
  return { ...binding, planId: digest(JSON.stringify(binding)) }
}

function signingKey(): KeyObject | undefined {
  try {
    const pem = process.env.COMMUNITY_CI_NPU_PUBLIC_KEY?.replace(/\\n/g, '\n').trim()
    if (!pem?.startsWith('-----BEGIN PUBLIC KEY-----')) return
    const key = createPublicKey(pem)
    return key.asymmetricKeyType === 'ed25519' ? key : undefined
  } catch { return }
}

function verifyProof(raw: unknown, signature: unknown, key: KeyObject, plan: CiPlan) {
  if (typeof raw !== 'string' || raw.length > MAX_BYTES || typeof signature !== 'string'
    || !/^[a-zA-Z0-9+/]{86}==$/.test(signature) || !verify(null, Buffer.from(raw), key, Buffer.from(signature, 'base64'))) return
  const parsed = receipt.safeParse(JSON.parse(raw))
  if (!parsed.success) return
  const r = parsed.data
  if (r.planId !== plan.planId || r.headSha !== plan.headSha || r.checkoutSha !== plan.checkoutSha || r.treeSha !== plan.treeSha) return
  if (new Set(r.hardware.map(h => h.label)).size !== r.hardware.length) return
  return r
}

export function matchingDevice(r: Receipt, label: string, jobs: readonly string[]): boolean {
  const device = r.hardware.find(row => row.label === label)
  return r.passed && !!device?.passed && device.passedJobs.length > 0 && jobs.every(job => device.passedJobs.includes(job))
}

function complete(r: Receipt, plan: CiPlan) {
  return r.passed && plan.requiredCiJobs.every(job => r.passedJobs.includes(job))
    && plan.hardware.every(device => matchingDevice(r, device.label, device.jobs))
}

async function readBounded(response: Response): Promise<string> {
  if (!response.body || Number(response.headers.get('content-length')) > MAX_BYTES) throw new Error('invalid receipt length')
  const reader = response.body.getReader()
  const pieces: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) throw new Error('receipt too large')
      pieces.push(part.value)
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(pieces))
  } finally { await reader.cancel().catch(() => {}) }
}

/** The runner must honor Idempotency-Key. A fresh signed nonce is required on each read.
 * Identical retries leave a single immutable receipt. An older or conflicting attempt cannot replace it. */
export class TrustedCiQueue {
  private readonly pending = new Map<string, Promise<CiResult>>()
  constructor(private readonly store: SqlitePolicyStateStore) {}

  latest(plan: CiPlan) {
    const key = signingKey()
    if (!key) return
    const records = this.store.listVerificationEvidence({
      repoKey: plan.repoKey, targetNumber: plan.prNumber, targetKind: 'pr', commitSha: plan.headSha,
      subStoreId: plan.hardware.length ? 'evidence.npu_hardware_receipt' : 'evidence.ci_build_log',
      pluginId: 'trusted-ci', planId: plan.planId, limit: 1,
    })
    for (const row of records) {
      if (row.pluginId !== 'trusted-ci' || row.slotId !== 'pr.ci-orchestrator' || row.payload.planId !== plan.planId) continue
      const proof = verifyProof(row.payload.raw, row.payload.signature, key, plan)
      if (proof) return { proof, evidenceId: row.evidenceId, passed: complete(proof, plan) }
    }
  }

  async sync(plan: CiPlan, dispatch: boolean, priority = 'standard', signal?: AbortSignal): Promise<CiResult> {
    if (!plan.hardware.length && !plan.requiredCiJobs.length) return { status: 'not_required' }
    const existing = this.pending.get(plan.planId)
    if (existing) {
      if (dispatch) return existing
      await existing
    }
    const work = this.exchange(plan, dispatch, priority, signal).catch((): CiResult => ({ status: 'unavailable', planId: plan.planId }))
    this.pending.set(plan.planId, work)
    try { return await work } finally { if (this.pending.get(plan.planId) === work) this.pending.delete(plan.planId) }
  }

  private async exchange(plan: CiPlan, dispatch: boolean, priority: string, signal?: AbortSignal): Promise<CiResult> {
    const { planId } = plan
    const key = signingKey()
    const base = process.env.COMMUNITY_CI_NPU_URL
    if (!base || !key) return { status: 'not_configured', planId }
    const endpoint = new URL(base)
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return { status: 'invalid', planId }
    const runs = endpoint.href.replace(/\/$/, '') + '/runs'
    const timeout = AbortSignal.timeout(8_000)
    const options = { redirect: 'error' as const, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
    const token = process.env.COMMUNITY_CI_NPU_TOKEN
    const headers: Record<string, string> = token ? { Authorization: 'Bearer ' + token } : {}
    const identity = { repoKey: plan.repoKey, targetKind: 'pr' as const, targetNumber: plan.prNumber, commitSha: plan.headSha }
    const evidence = { ...identity, pluginId: 'trusted-ci', slotId: 'pr.ci-orchestrator' as const }
    const ackId = 'ci:dispatch:' + digest(runs + planId)
    const submitted = this.store.listVerificationEvidence({ ...identity, subStoreId: 'evidence.ci_build_log', evidenceId: ackId, limit: 1 })
      .some(row => row.evidenceId === ackId)
    if (dispatch && !submitted) {
      const response = await fetch(runs, { ...options, method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': planId },
        body: JSON.stringify({ ...plan, priority }),
      })
      await response.body?.cancel()
      if (!response.ok && response.status !== 409) return { status: 'unavailable', planId }
      this.store.appendVerificationEvidence({ ...evidence, evidenceId: ackId, subStoreId: 'evidence.ci_build_log',
        summary: 'CI execution request accepted', payload: { planId, source: plan.source, checkoutSha: plan.checkoutSha } })
    }
    const nonce = randomUUID()
    const response = await fetch(runs + '/' + planId, { ...options, cache: 'no-store', headers: { ...headers, 'X-Community-CI-Nonce': nonce } })
    if (response.status !== 200) {
      await response.body?.cancel()
      return { status: response.status === 202 ? 'pending' : 'unavailable', planId }
    }
    const signature = response.headers.get('x-community-ci-signature')
    const raw = await readBounded(response)
    const proof = verifyProof(raw, signature, key, plan)
    if (!proof || proof.nonce !== nonce) return { status: 'invalid', planId }
    const previous = this.latest(plan)
    const id = 'ci:receipt:' + digest(JSON.stringify({ ...proof, nonce: undefined }))
    if (previous && (previous.proof.attempt > proof.attempt
      || (previous.proof.attempt === proof.attempt && previous.evidenceId !== id))) return { status: 'invalid', planId }
    this.store.appendVerificationEvidence({
      ...evidence, evidenceId: id, subStoreId: plan.hardware.length ? 'evidence.npu_hardware_receipt' : 'evidence.ci_build_log',
      summary: complete(proof, plan) ? 'CI receipt verified' : 'CI verification failed or incomplete',
      payload: { planId, source: plan.source, raw, signature, checkoutSha: plan.checkoutSha, treeSha: plan.treeSha },
    })
    const latest = this.latest(plan)
    if (latest?.evidenceId !== id) return { status: 'invalid', planId }
    return { status: latest.passed ? 'passed' : 'failed', planId, evidenceId: id }
  }
}
