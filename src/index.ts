/** Main plugin entry: mounts the multi-repo CommunityManager control plane (embedding single-repo Runtimes) and unified HTTP router. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { CommunityManager } from './app/community-manager.ts'
import { registerCommunityHttp } from './app/http.ts'
import { Config, machineOf, type DeploymentConfig } from './deployment.ts'

export const name = 'dsh-superagent'
export const inject = ['agents', 'sessionController', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets', 'tools', 'systemPrompt', 'skills', 'webServer', 'llm', 'subprocess']
export { Config }
export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> {
  const machine = machineOf(config)
  // The management panel provides its own settings UI, so disable DSH's auto-generated settings page.
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  // Volatile limits update in place without a restart; account changes restart dsh-superagent.
  const restart = (): void => {
    ctx.fiber.restart().then(() => { ctx.get('settings')?.describe() }).catch((error: unknown) => { ctx.logger.error('dsh-superagent restart failed: %s', String(error)) })
  }
  const manager = new CommunityManager(ctx, machine, restart)
  const disposeHttp = ctx.webServer ? registerCommunityHttp(ctx, manager) : () => {}
  ctx.effect(() => async () => {
    disposeHttp()
    await manager.stop()
  })
  await manager.ready
  const primary = manager.defaultRuntime()
  const count = manager.listProjects().length
  ctx.logger.info(
    primary.configured()
      ? `dsh-superagent ready (${count} community project${count > 1 ? 's' : ''}); the Superagent sidebar entry opens the management panel`
      : `dsh-superagent is waiting for setup: ${primary.setupProblem?.detail ?? ''}`,
  )
}
export type { Deployment, DeploymentConfig } from './deployment.ts'
export * from './core/index.ts'
