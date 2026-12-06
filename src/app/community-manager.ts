/** Multi-repo community control plane that manages multiple isolated single-repo `Runtime` engines under one service & panel. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { Machine } from '../deployment.ts'
import type { HttpHost } from './http.ts'
import { Runtime } from './runtime.ts'
import { Store } from './store.ts'

export const DEFAULT_PROJECT_ID = 'default'
export const ProjectIdSchema = z.string().trim().min(1).max(40).regex(/^[a-z0-9][a-z0-9-]*$/, 'Lowercase alphanumeric and hyphens only')

export const CommunityProjectSchema = z.object({
  id: ProjectIdSchema,
  name: z.string().trim().min(1).max(80),
  stateDir: z.string().min(1),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
})
export type CommunityProject = z.infer<typeof CommunityProjectSchema>

const RegistryFileSchema = z.object({
  version: z.literal(1),
  projects: z.array(CommunityProjectSchema),
})

export interface CommunityProjectStatus {
  id: string
  name: string
  enabled: boolean
  running: boolean
  configured: boolean
  health: string
  githubRepo: string | null
  gitcodeRepo: string | null
  activeWorkers: number
  indexedItems: number
  openIssues: number
  openPulls: number
  createdAt: string
}

export interface CommunityOverview {
  generatedAt: string
  windowDays: number
  totals: {
    projects: number
    runningProjects: number
    indexedItems: number
    openIssues: number
    openPulls: number
    totalEvents: number
    blockedEvents: number
    savedDownstreamRuns: number
  }
  projects: CommunityProjectStatus[]
  weeklyHighlights: string[]
}

export interface CreateProjectInput {
  id: string
  name: string
  cloneFrom?: string
  githubRepository?: string
  gitcodeRepository?: string
}

export interface UpdateProjectInput {
  name?: string
  enabled?: boolean
}

/**
 * Community-level control plane embedding single-repo `Runtime` instances as isolated core engines.
 * - Preserves 100% compatibility with existing single-repo deployments by mapping `default` to `<rootStateDir>`.
 * - Isolates additional repositories under `<rootStateDir>/projects/<id>` with their own SQLite stores, corpus, and queues.
 * - Supports hot adding, template cloning, toggling, removing projects, and community-wide aggregated reporting.
 */
export class CommunityManager {
  private readonly registryPath: string
  private projects: CommunityProject[] = []
  private readonly runtimes = new Map<string, Runtime>()
  readonly ready: Promise<void>

  constructor(
    private readonly ctx: Context,
    private readonly rootMachine: Machine,
    private readonly restartDefault: () => void,
    private readonly options: { runtimeFactory?: (ctx: Context, machine: Machine, restart: () => void) => Runtime } = {},
  ) {
    mkdirSync(rootMachine.stateDir, { recursive: true, mode: 0o700 })
    this.registryPath = join(rootMachine.stateDir, 'projects.json')
    this.projects = this.loadRegistry()
    this.ready = this.bootAll()
  }

  private loadRegistry(): CommunityProject[] {
    if (existsSync(this.registryPath)) {
      try {
        const parsed = RegistryFileSchema.parse(JSON.parse(readFileSync(this.registryPath, 'utf8')))
        if (parsed.projects.some(p => p.id === DEFAULT_PROJECT_ID)) return parsed.projects
      } catch { /* fall through and recreate default entry */ }
    }
    const initial: CommunityProject[] = [{
      id: DEFAULT_PROJECT_ID,
      name: 'Default Project',
      stateDir: this.rootMachine.stateDir,
      enabled: true,
      createdAt: new Date().toISOString(),
    }]
    this.saveRegistry(initial)
    return initial
  }

  private saveRegistry(list: CommunityProject[]): void {
    writeFileSync(this.registryPath, JSON.stringify({ version: 1, projects: list }, null, 2), { mode: 0o600 })
  }

  private makeMachine(stateDir: string): Machine {
    return { ...this.rootMachine, stateDir }
  }

  private spawnRuntime(project: CommunityProject): Runtime {
    const machine = this.makeMachine(project.stateDir)
    const runtimeCtx = project.id === DEFAULT_PROJECT_ID ? this.ctx : this.ctx.extend()
    const restart = project.id === DEFAULT_PROJECT_ID
      ? this.restartDefault
      : () => { void this.restartProject(project.id) }
    const runtime = this.options.runtimeFactory
      ? this.options.runtimeFactory(runtimeCtx, machine, restart)
      : new Runtime(runtimeCtx, machine, restart, {
        mountHttp: false,
        ...(project.id !== DEFAULT_PROJECT_ID ? { serviceName: `orchestrator:${project.id}` } : {}),
      })
    this.runtimes.set(project.id, runtime)

    // Copy registered SourceKind definitions from default project so child projects immediately expose GitHub/GitCode/Feishu forms.
    if (project.id !== DEFAULT_PROJECT_ID) {
      const primary = this.runtimes.get(DEFAULT_PROJECT_ID)
      if (primary) {
        for (const decl of primary.sources.declarations()) {
          const kind = primary.sources.kind(decl.kind)
          if (kind && !runtime.sources.kind(decl.kind)) {
            try { runtime.sources.register(kind) } catch { /* ignore duplicate registration */ }
          }
        }
      }
    }
    return runtime
  }

  private async bootAll(): Promise<void> {
    const primary = this.projects.find(p => p.id === DEFAULT_PROJECT_ID)
    if (primary && primary.enabled) {
      const rt = this.spawnRuntime(primary)
      await rt.ready
    }
    for (const project of this.projects) {
      if (project.id === DEFAULT_PROJECT_ID || !project.enabled) continue
      try {
        const rt = this.spawnRuntime(project)
        await rt.ready
      } catch (error) {
        this.ctx.logger.warn('dsh-superagent project %s failed to start: %s', project.id, String(error))
      }
    }
  }

  /** Returns the primary (`default`) Runtime instance. */
  defaultRuntime(): Runtime {
    const rt = this.runtimes.get(DEFAULT_PROJECT_ID)
    if (!rt) throw new Error('Default project runtime is not running')
    return rt
  }

  /** Resolves an active project's `HttpHost` by project id (defaults to `default`). */
  resolveHost(projectId?: string | null): HttpHost | undefined {
    const id = (projectId ?? '').trim() || DEFAULT_PROJECT_ID
    return this.runtimes.get(id)?.httpHost()
  }

  /** Lists all registered community projects along with live runtime status and corpus counts. */
  listProjects(): CommunityProjectStatus[] {
    return this.projects.map(project => {
      const rt = this.runtimes.get(project.id)
      const host = typeof rt?.httpHost === 'function' ? rt.httpHost() : undefined
      const settings = host?.store.settings()
      const ghRepo = typeof settings?.sources.github?.config.repository === 'string' && settings.sources.github.config.repository.trim()
        ? settings.sources.github.config.repository.trim()
        : null
      const gcRepo = typeof settings?.sources.gitcode?.config.repository === 'string' && settings.sources.gitcode.config.repository.trim()
        ? settings.sources.gitcode.config.repository.trim()
        : null
      const insights = host?.community?.insights(7)
      return {
        id: project.id,
        name: project.name,
        enabled: project.enabled,
        running: Boolean(rt),
        configured: Boolean(rt?.configured()),
        health: rt ? (rt.health?.runtime?.state ?? 'ready') : 'stopped',
        githubRepo: ghRepo,
        gitcodeRepo: gcRepo,
        activeWorkers: host ? host.executor.activeCount() : 0,
        indexedItems: insights?.summary.indexedItems ?? 0,
        openIssues: insights?.summary.openIssues ?? 0,
        openPulls: insights?.summary.openPulls ?? 0,
        createdAt: project.createdAt,
      }
    })
  }

  /** Aggregates community-wide weekly highlights, ROI metrics, and active workload across all running projects. */
  overview(days = 7): CommunityOverview {
    const projects = this.listProjects()
    let indexedItems = 0
    let openIssues = 0
    let openPulls = 0
    let totalEvents = 0
    let blockedEvents = 0
    let savedDownstreamRuns = 0

    for (const p of this.projects) {
      const host = this.runtimes.get(p.id)?.httpHost()
      const ins = host?.community?.insights(days)
      if (!ins) continue
      indexedItems += ins.summary.indexedItems
      openIssues += ins.summary.openIssues
      openPulls += ins.summary.openPulls
      totalEvents += ins.summary.totalEvents
      blockedEvents += ins.summary.blockedEvents
      savedDownstreamRuns += ins.summary.savedDownstreamRuns
    }

    const runningProjects = projects.filter(p => p.running).length
    const weeklyHighlights = [
      `社区当前托管 ${projects.length} 个仓库项目（运行中 ${runningProjects} 个），累计索引历史 Issue/PR ${indexedItems} 条（待处理 Open Issue ${openIssues} 条、Open PR ${openPulls} 条）。`,
      `近 ${days} 天全社区治理插件累计执行 ${totalEvents} 次检查，前置拦截 ${blockedEvents} 次，直接节省下游高成本评审/检查/CI 算力 ${savedDownstreamRuns} 次。`,
    ]

    return {
      generatedAt: new Date().toISOString(),
      windowDays: days,
      totals: {
        projects: projects.length,
        runningProjects,
        indexedItems,
        openIssues,
        openPulls,
        totalEvents,
        blockedEvents,
        savedDownstreamRuns,
      },
      projects,
      weeklyHighlights,
    }
  }

  /** Dynamically adds a new repository project to the community, optionally cloning governance/model settings from an existing project. */
  async createProject(input: CreateProjectInput): Promise<CommunityProjectStatus> {
    const id = ProjectIdSchema.parse(input.id)
    const name = z.string().trim().min(1).max(80).parse(input.name)
    if (this.projects.some(p => p.id === id)) throw new Error(`Project "${id}" already exists`)

    const stateDir = join(this.rootMachine.stateDir, 'projects', id)
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })

    // Optional template cloning: inherit model, policy rules, and governance switches while stripping repo-specific credentials/names.
    if (input.cloneFrom || input.githubRepository || input.gitcodeRepository) {
      const sourceRt = input.cloneFrom ? this.runtimes.get(input.cloneFrom) : undefined
      const store = new Store(join(stateDir, 'orchestrator.sqlite'))
      try {
        const base = sourceRt ? sourceRt.store.settings() : store.settings()
        const clonedSources: typeof base.sources = {}
        if (input.githubRepository?.trim()) {
          const baseGh = base.sources.github?.config ?? {}
          clonedSources.github = {
            enabled: true,
            config: { ...baseGh, repository: input.githubRepository.trim() },
          }
        }
        if (input.gitcodeRepository?.trim()) {
          const baseGc = base.sources.gitcode?.config ?? {}
          clonedSources.gitcode = {
            enabled: true,
            config: { ...baseGc, repository: input.gitcodeRepository.trim() },
          }
        }
        store.saveSettings({ ...base, sources: clonedSources })
      } finally {
        store.close()
      }
    }

    const entry: CommunityProject = {
      id,
      name,
      stateDir,
      enabled: true,
      createdAt: new Date().toISOString(),
    }
    this.projects = [...this.projects, entry]
    try {
      const rt = this.spawnRuntime(entry)
      await rt.ready
      this.saveRegistry(this.projects)
    } catch (error) {
      this.projects = this.projects.filter(p => p.id !== id)
      this.runtimes.delete(id)
      throw error
    }
    return this.listProjects().find(p => p.id === id)!
  }

  /** Renames or toggles (`enabled`) a community project live without restarting other repositories. */
  async updateProject(id: string, patch: UpdateProjectInput): Promise<CommunityProjectStatus> {
    const idx = this.projects.findIndex(p => p.id === id)
    if (idx < 0) throw new Error(`Project "${id}" not found`)
    const current = this.projects[idx]!
    if (id === DEFAULT_PROJECT_ID && patch.enabled === false) {
      throw new Error('The default project cannot be disabled')
    }
    const next: CommunityProject = {
      ...current,
      ...(patch.name?.trim() ? { name: patch.name.trim() } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    }
    this.projects[idx] = next
    this.saveRegistry(this.projects)

    if (patch.enabled === false && this.runtimes.has(id)) {
      const rt = this.runtimes.get(id)!
      this.runtimes.delete(id)
      await rt.stop()
    } else if (patch.enabled === true && !this.runtimes.has(id)) {
      const rt = this.spawnRuntime(next)
      await rt.ready
    }
    return this.listProjects().find(p => p.id === id)!
  }

  /** Stops and unregisters a non-default project (preserves on-disk data safely). */
  async removeProject(id: string): Promise<{ removed: boolean }> {
    if (id === DEFAULT_PROJECT_ID) throw new Error('The default project cannot be removed')
    const idx = this.projects.findIndex(p => p.id === id)
    if (idx < 0) throw new Error(`Project "${id}" not found`)
    const rt = this.runtimes.get(id)
    if (rt) {
      this.runtimes.delete(id)
      await rt.stop()
    }
    this.projects = this.projects.filter(p => p.id !== id)
    this.saveRegistry(this.projects)
    return { removed: true }
  }

  /** Restarts a single non-default project runtime in isolation without impacting other repositories. */
  async restartProject(id: string): Promise<void> {
    const project = this.projects.find(p => p.id === id)
    if (!project || !project.enabled) return
    const existing = this.runtimes.get(id)
    if (existing) {
      this.runtimes.delete(id)
      await existing.stop()
    }
    const rt = this.spawnRuntime(project)
    await rt.ready
  }

  /** Gracefully stops all managed repository runtimes. */
  async stop(): Promise<void> {
    const active = [...this.runtimes.values()]
    this.runtimes.clear()
    await Promise.allSettled(active.map(rt => rt.stop()))
  }
}
