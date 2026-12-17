/** Probes repository and account CLIs/tokens, configures the worker execution environment and command shims, and tracks setup readiness. */
import type { Context } from '@deepseek-ai/cordis'
import { UserError } from '../core/index.ts'
import { SETUP_FIELDS, resolveDeployment, resolveFeishuBot, resolveGitcodeAccount, workerProbe, type Deployment, type Machine } from '../deployment.ts'
import { agentVariables, applyEnvironment, verifyEnvironment, withoutDirectory, workerBin, writeEnvironment } from '../infra/environment.ts'
import type { Settings, SettingsBlock } from '../policy.ts'
import { SetupError, type SetupProblem } from '../setup.ts'

export interface SetupHost {
  readonly context: Context
  readonly machine: Machine
  readonly lifetime: AbortSignal
  restart(): void
}

const setupFields = (settings: Settings) =>
  JSON.stringify(Object.entries(SETUP_FIELDS).map(([id, keys]) => keys.map(key => settings.sources[id]?.config[key] ?? '')))
export const setupChanged = (before: Settings, after: Settings): boolean => setupFields(before) !== setupFields(after)

/**
 * Resolves the target repositories (GitHub and/or GitCode) and optional Feishu bot by probing CLIs/APIs,
 * then writes and applies the isolated git and shim environment used by worker processes.
 * Supports GitHub-only, GitCode-only, and dual-host operation.
 */
export class Setup {
  private resolved?: Deployment
  problem?: SetupProblem
  gitcodeProblem?: SetupProblem
  feishuProblem?: SetupProblem
  /** PATH with the worker shim directory removed so the host's own CLI calls invoke the real binaries. */
  private readonly path: string
  /** Environment variables pointing agent subprocesses at the isolated git config and command shims. */
  private readonly variables: Record<string, string | undefined>
  private restoreEnvironment?: () => void
  constructor(private readonly host: SetupHost) {
    this.path = withoutDirectory(process.env.PATH ?? '', workerBin(host.machine.stateDir))
    this.variables = agentVariables(host.machine.stateDir)
  }
  /** Host command environment with agent git variables applied and the worker shim directory excluded from PATH. */
  get commandEnvironment(): Record<string, string | undefined> { return { ...this.variables, PATH: this.path } }
  get deployment(): Deployment {
    if (!this.resolved) throw new Error(`dsh-superagent is waiting for setup: ${this.problem?.detail ?? 'setup has not run'}`)
    return this.resolved
  }
  configured(): boolean { return this.resolved !== undefined }
  /** Resolve deployment accounts and apply the worker environment, recording `SetupError` failures in `problem`/`gitcodeProblem`/`feishuProblem`. */
  async run(settings: Settings): Promise<boolean> {
    this.problem = undefined
    this.gitcodeProblem = undefined
    this.feishuProblem = undefined
    try { this.resolved = await this.resolve(settings); return true }
    catch (error) {
      if (!(error instanceof SetupError)) throw error
      this.problem = error.problem
      return false
    }
  }
  /** Trigger a restart to re-run setup, refusing if setup and all optional sources are already healthy so running assignments are not interrupted. */
  check(): void {
    if (this.configured() && !this.feishuProblem && !this.gitcodeProblem) throw new UserError('setupComplete')
    this.restart()
  }
  /** Defer the restart to the next macrotask so the current HTTP or tool caller receives its response first. */
  restart(): void { setTimeout(this.host.restart, 0) }
  /** Verify account CLIs or tokens for a modified source block before saving, ignoring setup errors belonging to other blocks. */
  async checkAccounts(block: SettingsBlock, settings: Settings): Promise<void> {
    const { machine, lifetime } = this.host
    const check = block === 'source:feishu'
      ? resolveFeishuBot(machine, settings.sources.feishu?.config, this.probe())
      : block === 'source:gitcode'
        ? resolveGitcodeAccount(settings.sources.gitcode?.config, { required: settings.sources.gitcode?.enabled === true, signal: lifetime })
        : resolveDeployment(machine, settings.sources.github?.config, this.probe())
    await check.catch((error: unknown) => { if (!(error instanceof SetupError) || error.place === block.slice(7)) throw error })
  }
  async blockCommands(blocked: readonly string[]): Promise<void> {
    if (this.resolved) await writeEnvironment(this.resolved, blocked)
  }
  restore(): void { this.restoreEnvironment?.(); this.restoreEnvironment = undefined }
  /** Probes CLIs the way worker shells run them, using `stateDir` as `cwd` since it exists even before the repository clone is valid. */
  private probe() {
    const { context, machine, lifetime } = this.host
    return workerProbe(context.subprocess, machine.stateDir, machine.stateDir, lifetime)
  }
  private async resolve(settings: Settings): Promise<Deployment> {
    const { context, machine, lifetime } = this.host
    const probe = this.probe()
    const githubEnabled = settings.sources.github?.enabled !== false
    const gitcodeEntry = settings.sources.gitcode
    const gitcodeEnabled = gitcodeEntry ? gitcodeEntry.enabled !== false : false
    const gitcodeHasConfig = Boolean(gitcodeEntry?.config?.repository || gitcodeEntry?.config?.token)

    let githubResult: Deployment | undefined
    let githubError: SetupError | undefined
    if (githubEnabled) {
      try { githubResult = await resolveDeployment(machine, settings.sources.github?.config, probe) }
      catch (error) {
        if (!(error instanceof SetupError)) throw error
        githubError = error
      }
    }

    let gitcodeAccount: Deployment['gitcode']
    let gitcodeError: SetupError | undefined
    if (gitcodeEnabled && (gitcodeHasConfig || !githubEnabled)) {
      try {
        gitcodeAccount = await resolveGitcodeAccount(gitcodeEntry?.config, {
          required: !githubEnabled,
          signal: lifetime,
          allowRateLimitedFallback: true,
          onRateLimited: detail => context.logger.warn('dsh-superagent: %s', detail),
        })
      }
      catch (error) {
        if (!(error instanceof SetupError)) throw error
        gitcodeError = error
      }
    }

    if (!githubResult && !gitcodeAccount) {
      const primaryError = (gitcodeHasConfig && gitcodeError && githubError?.code === 'repositoryUnset')
        ? gitcodeError
        : (githubError ?? gitcodeError)
      throw primaryError ?? new SetupError('noHostingSource')
    }
    if (gitcodeError) {
      this.gitcodeProblem = gitcodeError.problem
      context.logger.warn('dsh-superagent leaves GitCode out: %s', gitcodeError.message)
    }
    if (githubError && gitcodeAccount) {
      // GitCode is healthy while GitHub is enabled but unconfigured/failing: keep GitHub error visible without blocking GitCode.
      context.logger.warn('dsh-superagent leaves GitHub out: %s', githubError.message)
    }

    const feishu = await resolveFeishuBot(machine, settings.sources.feishu?.config, probe).catch((error: unknown) => {
      if (!(error instanceof SetupError)) throw error
      this.feishuProblem = error.problem
      context.logger.warn('dsh-superagent leaves Feishu out: %s', error.message)
      return undefined
    })

    const repository = githubResult?.repository ?? gitcodeAccount!.repository
    const resolved: Deployment = {
      ...machine,
      repository,
      ...(githubResult?.github ? { github: githubResult.github, githubRepository: githubResult.repository } : {}),
      ...(gitcodeAccount ? { gitcode: gitcodeAccount } : {}),
      ...(feishu ? { feishu } : {}),
    }
    const machineProblem = (error: unknown): never => {
      if (error instanceof SetupError) throw error
      throw new SetupError('environmentFailed', { output: error instanceof Error ? error.message : String(error) })
    }
    await writeEnvironment(resolved, settings.executor.blockedCommands).catch(machineProblem)
    this.restoreEnvironment = applyEnvironment(this.variables, machine.stateDir, this.path)
    await verifyEnvironment(resolved, context.subprocess, lifetime).catch((error: unknown) => {
      this.restore()
      machineProblem(error)
    })
    return resolved
  }
}
