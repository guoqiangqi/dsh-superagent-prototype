#!/usr/bin/env node
/**
 * Standard MCP `stdio` Server Entrypoint (`server-cli.ts`).
 *
 * Allows VS Code, Antigravity, Cursor, Claude Code, OpenCode, DSH, and CANNBot to mount
 * `@community-workflows/mcp-gateway` directly over `stdio`.
 *
 * Host Selection:
 * - When `COMMUNITY_MCP_HTTP_URL` is set (e.g. `http://127.0.0.1:3088/mcp` from a live `superagent` process),
 *   acts as a thin `stdio -> Streamable HTTP` bridge against that live SA host;
 * - Otherwise boots the standalone local host (`createThursdayDemoHost`).
 *
 * Framing:
 * - Supports both newline-delimited JSON-RPC (`\n`) and multi-header LSP/MCP `Content-Length` framing
 *   (regardless of whether `Content-Type` precedes or follows `Content-Length`).
 */
import { GitcodeIdentityResolver } from '../auth/gitcode-identity.ts'
import { createThursdayDemoHost } from '../bridges/demo-scenario-host.ts'
import { CommunityMcpGatewayService } from '../gateway/core-service.ts'
import { McpProtocolDispatcher } from './protocol.ts'

function resolveRemoteMcpEndpoint(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/mcp') ? trimmed : `${trimmed}/mcp`
}

function extractRpcRequestMeta(msg: unknown): {
  readonly id: string | number | null
  readonly isNotification: boolean
  readonly isValidObject: boolean
} {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { id: null, isNotification: false, isValidObject: false }
  }
  const rec = msg as Record<string, unknown>
  const hasId = Object.prototype.hasOwnProperty.call(rec, 'id') && rec.id !== undefined
  const rawId = rec.id
  const id = typeof rawId === 'string' || typeof rawId === 'number' || rawId === null
    ? rawId
    : null
  const isNotification = !hasId && typeof rec.method === 'string'
  return { id, isNotification, isValidObject: true }
}

async function createMessageDispatcher(token: string | undefined): Promise<(msg: unknown) => Promise<unknown>> {
  const remoteBase = process.env.COMMUNITY_MCP_HTTP_URL
  if (remoteBase && remoteBase.trim()) {
    const endpoint = resolveRemoteMcpEndpoint(remoteBase)
    return async (msg: unknown) => {
      const meta = extractRpcRequestMeta(msg)
      if (!meta.isValidObject) {
        return {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid JSON-RPC request payload' },
        }
      }
      let res: Response
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(msg),
        })
      } catch (err) {
        if (meta.isNotification) return null
        return {
          jsonrpc: '2.0',
          id: meta.id,
          error: {
            code: -32002,
            message: `Upstream MCP HTTP gateway unreachable: ${err instanceof Error ? err.message : String(err)}`,
          },
        }
      }

      if (res.status === 202 || res.status === 204 || meta.isNotification) return null

      let rawText = ''
      try {
        rawText = await res.text()
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id: meta.id,
          error: {
            code: -32002,
            message: `Upstream MCP HTTP response read failed: ${err instanceof Error ? err.message : String(err)}`,
            data: { httpStatus: res.status },
          },
        }
      }

      let parsed: unknown
      try {
        parsed = rawText ? JSON.parse(rawText) : undefined
      } catch {
        parsed = undefined
      }

      if (
        parsed
        && typeof parsed === 'object'
        && !Array.isArray(parsed)
        && (parsed as Record<string, unknown>).jsonrpc === '2.0'
        && ('result' in parsed || 'error' in parsed)
      ) {
        return parsed
      }

      const detail = (
        parsed
        && typeof parsed === 'object'
        && !Array.isArray(parsed)
        && typeof (parsed as Record<string, unknown>).error === 'string'
      )
        ? String((parsed as Record<string, unknown>).error)
        : (rawText.trim().slice(0, 240) || `HTTP ${res.status}`)

      return {
        jsonrpc: '2.0',
        id: meta.id,
        error: {
          code: -32002,
          message: `Upstream MCP HTTP ${res.status}: ${detail}`,
          data: { httpStatus: res.status },
        },
      }
    }
  }

  const allowDemo = process.env.COMMUNITY_MCP_DEMO !== '0'
  const host = await createThursdayDemoHost()
  const auth = new GitcodeIdentityResolver({
    repository: host.repository,
    platform: host.platform,
    allowDemoPersonas: allowDemo,
  })
  const service = new CommunityMcpGatewayService({ host, auth })
  const dispatcher = new McpProtocolDispatcher(service)
  return (msg: unknown) => dispatcher.dispatch(msg, token)
}

function findHeaderSeparator(buf: Buffer): { readonly index: number; readonly sepLength: number } | undefined {
  const crlfIdx = buf.indexOf('\r\n\r\n')
  const lfIdx = buf.indexOf('\n\n')
  if (crlfIdx >= 0 && (lfIdx < 0 || crlfIdx <= lfIdx)) {
    return { index: crlfIdx, sepLength: 4 }
  }
  if (lfIdx >= 0) {
    return { index: lfIdx, sepLength: 2 }
  }
  return undefined
}

async function main(): Promise<void> {
  const hasRemoteHttp = Boolean(process.env.COMMUNITY_MCP_HTTP_URL?.trim())
  const token = process.env.GITCODE_PERSONAL_TOKEN
    || process.env.COMMUNITY_MCP_TOKEN
    || (hasRemoteHttp
      ? (process.env.COMMUNITY_MCP_DEMO === '1' ? 'demo-pat-east_yang' : undefined)
      : (process.env.COMMUNITY_MCP_DEMO !== '0' ? 'demo-pat-east_yang' : undefined))

  const dispatchOne = await createMessageDispatcher(token)

  let buffer = Buffer.alloc(0)
  let useContentLengthFraming = false

  const writeResponse = (payload: unknown) => {
    const serialized = JSON.stringify(payload)
    if (useContentLengthFraming) {
      const byteLen = Buffer.byteLength(serialized, 'utf8')
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${serialized}`)
    } else {
      process.stdout.write(`${serialized}\n`)
    }
  }

  const handleParsedMessage = async (msg: unknown) => {
    if (Array.isArray(msg)) {
      const responses = []
      for (const item of msg) {
        const res = await dispatchOne(item)
        if (res) responses.push(res)
      }
      if (responses.length > 0) writeResponse(responses)
      return
    }
    const response = await dispatchOne(msg)
    if (response) writeResponse(response)
  }

  let processingChain = Promise.resolve()

  process.stdin.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])

    while (buffer.length > 0) {
      // Strip inter-frame leading whitespace/newlines before inspecting frame start
      let firstNonWs = 0
      while (
        firstNonWs < buffer.length
        && (buffer[firstNonWs] === 0x20 || buffer[firstNonWs] === 0x09 || buffer[firstNonWs] === 0x0d || buffer[firstNonWs] === 0x0a)
      ) {
        firstNonWs += 1
      }
      if (firstNonWs > 0) {
        buffer = buffer.subarray(firstNonWs)
      }
      if (buffer.length === 0) break

      // Both LSP header blocks (`\r\n\r\n` / `\n\n`) and NDJSON frames (`\n`) contain at least one `\n`
      const firstNl = buffer.indexOf(0x0a)
      if (firstNl < 0) {
        if (buffer.length > 1_048_576) {
          buffer = Buffer.alloc(0)
          writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Frame line too large' } })
        }
        break
      }

      const firstLine = buffer.subarray(0, firstNl).toString('utf8').replace(/\r$/, '')
      const isHeaderBlock = /^[A-Za-z][A-Za-z0-9-]*:\s*\S/.test(firstLine)

      // Header-framed LSP/MCP block (e.g. `Content-Length: ...` or `Content-Type: ...\r\nContent-Length: ...`)
      if (isHeaderBlock) {
        const sep = findHeaderSeparator(buffer)
        if (!sep) {
          if (buffer.length > 16_384) {
            buffer = Buffer.alloc(0)
            writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Header block too large' } })
          }
          break
        }
        useContentLengthFraming = true
        const headerStr = buffer.subarray(0, sep.index).toString('utf8')
        const lenMatch = /(?:^|\r?\n)Content-Length:\s*(\d+)\s*(?:\r?\n|$)/i.exec(headerStr)
        if (!lenMatch) {
          buffer = buffer.subarray(sep.index + sep.sepLength)
          writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Missing Content-Length header' } })
          continue
        }
        const contentLen = Number(lenMatch[1])
        const bodyStart = sep.index + sep.sepLength
        if (buffer.length < bodyStart + contentLen) break

        const jsonBytes = buffer.subarray(bodyStart, bodyStart + contentLen)
        buffer = buffer.subarray(bodyStart + contentLen)
        try {
          const parsed = JSON.parse(jsonBytes.toString('utf8'))
          processingChain = processingChain
            .then(() => handleParsedMessage(parsed))
            .catch((err) => {
              writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } })
            })
        } catch {
          writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
        }
        continue
      }

      // Newline-delimited JSON-RPC frame (including bare JSON literals such as `null\n`, `true\n`, `123\n`)
      const line = firstLine.trim()
      buffer = buffer.subarray(firstNl + 1)
      if (!line) continue
      try {
        const parsed = JSON.parse(line)
        processingChain = processingChain
          .then(() => handleParsedMessage(parsed))
          .catch((err) => {
            writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } })
          })
      } catch {
        writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      }
    }
  })
}

main().catch((err) => {
  process.stderr.write(`[mcp-gateway] Fatal error: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
