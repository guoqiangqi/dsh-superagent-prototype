#!/usr/bin/env node
/**
 * Standalone Loopback Launcher for `@community-workflows/mcp-gateway` + Sidebar Webview UI (`127.0.0.1:3088`).
 */
import { GitcodeIdentityResolver } from '../auth/gitcode-identity.ts'
import { createThursdayDemoHost } from '../bridges/demo-scenario-host.ts'
import { CommunityMcpGatewayService } from '../gateway/core-service.ts'
import { createGatewayHttpServer, resolveGatewayBindHost } from './gateway-http.ts'

async function start(): Promise<void> {
  const hostAddr = resolveGatewayBindHost()
  const port = Number(process.env.COMMUNITY_MCP_PORT || 3088)
  const allowDemo = process.env.COMMUNITY_MCP_DEMO !== '0'

  const host = await createThursdayDemoHost()
  const auth = new GitcodeIdentityResolver({
    repository: host.repository,
    platform: host.platform,
    allowDemoPersonas: allowDemo,
  })
  const service = new CommunityMcpGatewayService({ host, auth })
  const server = createGatewayHttpServer({ service, bindHost: hostAddr })

  server.listen(port, hostAddr, () => {
    process.stdout.write(
      [
        `[mcp-gateway] 原位无感协同网关已启动 (${host.repository} @ ${host.hub.currentPolicy().snapshot.snapshotId})`,
        `  • 端侧侧边栏 Webview 预览与 IDE 协同页 : http://${hostAddr}:${port}/`,
        `  • 纯侧边栏嵌入模式 (VS Code / OpenCode) : http://${hostAddr}:${port}/?embed=sidebar`,
        `  • Streamable HTTP MCP 端点              : http://${hostAddr}:${port}/mcp`,
        `  • 管理员运维台物理隔离保护              : /orchestrator/* -> 403 Isolated`,
      ].join('\n') + '\n',
    )
  })
}

start().catch((err) => {
  process.stderr.write(`[mcp-gateway] Failed to start: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
