import { generateKeyPairSync, sign } from 'node:crypto'
import { onTestFinished, vi } from 'vitest'

export const HEAD = 'a'.repeat(40)
export const BASE = 'b'.repeat(40)
export const CANDIDATE = 'c'.repeat(40)
export const TREE = 'd'.repeat(40)
export const FINAL = 'e'.repeat(40)
export const readCommit = async (sha: string) => ({ sha, parents: [BASE, HEAD], treeSha: TREE })

/** Real signing, synthetic provider. No network, tokens, CANN hardware or platform writes. */
export function mockCi(label = 'NPU-A2', job = 'smoke') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  vi.stubEnv('COMMUNITY_CI_NPU_URL', 'https://ci.example.test')
  vi.stubEnv('COMMUNITY_CI_NPU_PUBLIC_KEY', publicKey.export({ type: 'spki', format: 'pem' }).toString())
  vi.stubEnv('COMMUNITY_CI_NPU_TOKEN', 'ci-test-only')
  const control = {
    posts: [] as string[], attempts: 0, pending: false, invalid: false, unavailable: false, noResponse: true,
    overrides: {} as Record<string, unknown>,
  }
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (control.unavailable) throw new Error('offline')
    if (init?.method === 'POST') {
      control.posts.push(String(init.body))
      return new Response(null, { status: 202 })
    }
    if (control.noResponse || control.pending) return new Response(null, { status: 202 })
    const raw = JSON.stringify({
      version: 1, planId: String(url).split('/').at(-1), nonce: new Headers(init?.headers).get('X-Community-CI-Nonce'),
      runId: 'run-42', attempt: control.attempts, headSha: HEAD, checkoutSha: CANDIDATE,
      treeSha: TREE, passed: true, passedJobs: [job],
      hardware: [{ label, device: 'test-device', passed: true, passedJobs: [job] }],
      ...control.overrides,
    })
    const signature = sign(null, Buffer.from(raw), privateKey).toString('base64')
    return new Response(control.invalid ? raw + ' ' : raw, { headers: { 'X-Community-CI-Signature': signature } })
  })
  onTestFinished(() => { transport.mockRestore(); vi.unstubAllEnvs() })
  return {
    control, transport,
    respond(overrides: Record<string, unknown> = {}) {
      control.noResponse = false
      control.attempts++
      control.overrides = overrides
    },
  }
}
