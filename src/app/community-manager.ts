/** Multi-repo community control plane that manages multiple isolated single-repo `Runtime` engines under one service & panel. */
import { unlinkSync, renameSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { isSafeRepoPolicyPath, parseCommunityPolicyYaml } from '@community-workflows/policy-engine'
import { z } from 'zod'
import type { Machine } from '../deployment.ts'
import { KV, type CommunitySource } from '../kv.ts'
import { sourceContext } from '../sources/host.ts'
import type { SourceKind } from '../sources/kind.ts'
import type { HttpHost } from './http.ts'
import type { PolicyEffectiveView } from './policy-engine-bridge.ts'
import { Runtime } from './runtime.ts'
import { Store } from './store.ts'

export const CommunityLocation = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/).refine(v => v.split('/').every(p => p !== '.' && p !== '..')).optional(),
  branch: z.string().max(120).regex(/^[A-Za-z0-9_][\w./-]*$/).refine(v =>
    !v.includes('..') && !v.endsWith('.') && v.split('/').every(p => p && !p.startsWith('.') && !p.endsWith('.lock'))).optional(),
  path: z.string().max(300).refine(isSafeRepoPolicyPath).regex(/^[\w./-]+$/),
}).strict()

function replaceFile(path: string, content: string) {
  writeFileSync(path + '.tmp', content, { mode: 0o600 })
  renameSync(path + '.tmp', path)
}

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
  /** Live Policy Engine summary for this repository project (when running). */
  policy?: {
    sourceMode: 'sa-panel' | 'hybrid' | 'repo-strict'
    revision: number
    snapshotId: string
    activeCircuits: number
    pendingDrafts: number
    repoPolicyFound: boolean
    repoPolicySyncedAt?: string
    usingOrgFallback?: boolean
    burstLimitPer10m?: number
    clampedCount?: number
    enabledWorkflows?: readonly string[]
    reviewMaxFiles?: number
    decisionCount?: number
    blockedDecisionCount?: number
    boundRepos?: readonly {
      repoKey: string
      platform?: 'github' | 'gitcode'
      found: boolean
      branch: string
      syncedAt?: string
      error?: string
    }[]
  }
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
  githubRepository?: string
  gitcodeRepository?: string
}

/**
 * Community-level control plane embedding single-repo `Runtime` instances as isolated core engines.
 * - Preserves 100% compatibility with existing single-repo deployments by mapping `default` to `<rootStateDir>`.
 * - Isolates additional repositories under `<rootStateDir>/projects/<id>` with their own SQLite stores, corpus, and queues.
 * - Supports hot adding, template cloning, toggling, removing projects, and community-wide aggregated reporting.
 */
export class CommunityManager {
  private readonly registryPath: string
  private readonly communityPolicyPath: string
  private readonly sourceFile: string
  private sharedSource?: CommunitySource
  private communityPolicyYaml = ''
  private projects: CommunityProject[] = []
  private readonly runtimes = new Map<string, Runtime>()
  private readonly sourceLoops = new Map<string, Map<string, { controller: AbortController; task: Promise<void>; unregister?: () => void }>>()
  private primarySourceUnsub?: () => void
  private spawnSeq = 0
  private opChain: Promise<unknown> = Promise.resolve()
  readonly ready: Promise<void>

  constructor(
    private readonly ctx: Context,
    private readonly rootMachine: Machine,
    private readonly restartDefault: () => void,
    private readonly options: {
      runtimeFactory?: (
        ctx: Context,
        machine: Machine,
        restart: () => void,
        extra?: { initialCommunityYaml?: string; isChildRuntime?: boolean; forwardPrimaryRelay?: (requestId: string, payload: string) => void },
      ) => Runtime
    } = {},
  ) {
    mkdirSync(rootMachine.stateDir, { recursive: true, mode: 0o700 })
    this.registryPath = join(rootMachine.stateDir, 'projects.json')
    this.communityPolicyPath = join(rootMachine.stateDir, 'community-policy.yaml')
    this.sourceFile = join(rootMachine.stateDir, 'community-policy-source.json')
    if (existsSync(this.sourceFile)) {
      this.sharedSource = CommunityLocation.extend({
        sourceKind: z.enum(['git', 'imported', 'builtin']), syncedAt: z.string().optional(), error: z.string().optional(),
      }).parse(JSON.parse(readFileSync(this.sourceFile, 'utf8')))
    }
    this.communityPolicyYaml = this.loadSharedCommunityPolicyYaml()
    this.projects = this.loadRegistry()
    this.ready = this.bootAll()
  }

  private loadSharedCommunityPolicyYaml(): string {
    if (existsSync(this.communityPolicyPath)) {
      try {
        const text = readFileSync(this.communityPolicyPath, 'utf8')
        if (text.trim()) {
          parseCommunityPolicyYaml(text)
          return text
        }
      } catch { /* fall through */ }
    }
    return ''
  }

  private saveSharedCommunityPolicyYaml(yamlText: string): void {
    replaceFile(this.communityPolicyPath, yamlText)
    this.communityPolicyYaml = yamlText
  }

  saveCommunitySource(source: CommunitySource): void {
    replaceFile(this.sourceFile, JSON.stringify(source))
    this.sharedSource = source
    for (const [id] of this.runtimes) this.resolveHost(id)?.policyEngine?.setCommunitySource(source)
  }

  async pullCommunity(id = DEFAULT_PROJECT_ID) {
    const engine = this.resolveHost(id)?.policyEngine
    if (!engine) return { ok: false, error: '策略引擎未就绪' }
    return engine.pullCommunity(source => this.saveCommunitySource(source),
      yaml => this.broadcastCommunityPolicyYaml(yaml, undefined, id, 'git'))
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
      name: '主工作区',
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

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.catch(() => undefined).then(fn)
    this.opChain = next
    return next
  }

  private spawnRuntime(project: CommunityProject): Runtime {
    const machine = this.makeMachine(project.stateDir)
    const runtimeCtx = project.id === DEFAULT_PROJECT_ID ? this.ctx : this.ctx.extend()
    const restart = project.id === DEFAULT_PROJECT_ID
      ? this.restartDefault
      : () => { void this.restartProject(project.id) }
    const primary = this.runtimes.get(DEFAULT_PROJECT_ID)
    const listKinds = (src: Runtime['sources'] | undefined): SourceKind[] => {
      if (!src) return []
      if (typeof src.allKinds === 'function') return src.allKinds()
      return src.declarations()
        .map(decl => src.kind(decl.kind))
        .filter((kind): kind is SourceKind => Boolean(kind))
    }

    const beforeInit = (rt: Runtime) => {
      if (project.id === DEFAULT_PROJECT_ID || !primary) return
      // Register all installed SourceKinds synchronously BEFORE Runtime.initialize() runs setup.run().
      for (const kind of listKinds(primary.sources)) {
        if (!rt.sources.kind(kind.kind)) {
          try {
            rt.sources.register(kind)
          } catch { /* ignore duplicate registration */ }
        }
      }
    }

    const resolveProjectMcpTarget = (selector: string): Record<string, unknown> | undefined => {
      const key = selector.trim().toLowerCase()
      if (!key) return undefined
      // Explicit platform prefix (e.g. `gitcode:sunmao666/ops-math` or `github:SunMao666/dsh-superagent-prototype`)
      const platformPrefixMatch = /^(gitcode|github):(.+)$/.exec(key)
      if (platformPrefixMatch) {
        const [, prefPlatform, repoPart] = platformPrefixMatch as unknown as [string, 'gitcode' | 'github', string]
        for (const rt of this.runtimes.values()) {
          const s = rt.store.settings()
          const candidate = s.sources[prefPlatform]?.enabled !== false && typeof s.sources[prefPlatform]?.config?.repository === 'string'
            ? s.sources[prefPlatform]!.config.repository.trim().toLowerCase()
            : ''
          if (candidate && candidate === repoPart.trim()) return rt.mcpMountTarget(prefPlatform)
        }
      }
      // Explicit source suffix (e.g. `default:gitcode` / `default:github`)
      const colonIdx = key.lastIndexOf(':')
      if (colonIdx > 0) {
        const projPart = key.slice(0, colonIdx)
        const srcPart = key.slice(colonIdx + 1)
        if (srcPart === 'gitcode' || srcPart === 'github') {
          const rt = this.runtimes.get(projPart)
          if (rt) return rt.mcpMountTarget(srcPart)
        }
      }
      // Exact repository `owner/repo` match across ALL peer managed runtimes (no default repo bias)
      for (const rt of this.runtimes.values()) {
        const s = rt.store.settings()
        const gh = s.sources.github?.enabled !== false && typeof s.sources.github?.config?.repository === 'string'
          ? s.sources.github.config.repository.trim().toLowerCase()
          : ''
        const gc = s.sources.gitcode?.enabled !== false && typeof s.sources.gitcode?.config?.repository === 'string'
          ? s.sources.gitcode.config.repository.trim().toLowerCase()
          : ''
        if (gh && gh === key) return rt.mcpMountTarget('github')
        if (gc && gc === key) return rt.mcpMountTarget('gitcode')
      }
      // Fallback: match by project ID when that project hosts a single unambiguous repository
      const direct = this.runtimes.get(selector.trim()) ?? this.runtimes.get(key)
      if (direct) return direct.mcpMountTarget()
      for (const [id, rt] of this.runtimes.entries()) {
        if (id.toLowerCase() === key) return rt.mcpMountTarget()
      }
      return undefined
    }
    const listProjectMcpSummary = (): readonly { readonly id: string; readonly repository: string; readonly platform?: 'gitcode' | 'github' }[] => {
      const out: { id: string; repository: string; platform?: 'gitcode' | 'github' }[] = []
      for (const [id, rt] of this.runtimes.entries()) {
        const s = rt.store.settings()
        const gh = s.sources.github?.enabled !== false && typeof s.sources.github?.config?.repository === 'string'
          ? s.sources.github.config.repository.trim()
          : ''
        const gc = s.sources.gitcode?.enabled !== false && typeof s.sources.gitcode?.config?.repository === 'string'
          ? s.sources.gitcode.config.repository.trim()
          : ''
        if (gh && gc) {
          out.push({ id: `${id}:github`, repository: gh, platform: 'github' })
          out.push({ id: `${id}:gitcode`, repository: gc, platform: 'gitcode' })
        } else if (gc) {
          out.push({ id, repository: gc, platform: 'gitcode' })
        } else if (gh) {
          out.push({ id, repository: gh, platform: 'github' })
        } else {
          const target = rt.mcpMountTarget() as { getRepository?: () => string; getPrimarySource?: () => 'gitcode' | 'github' }
          const repo = target.getRepository?.()
          if (repo && repo !== 'default/repo') {
            out.push({ id, repository: repo, ...(target.getPrimarySource ? { platform: target.getPrimarySource() } : {}) })
          }
        }
      }
      return out
    }

    const forwardPrimaryRelay = project.id !== DEFAULT_PROJECT_ID
      ? (requestId: string, payload: string) => {
          const primaryRt = this.runtimes.get(DEFAULT_PROJECT_ID)
          if (!primaryRt) return
          try {
            primaryRt.relayExternal(`project:${project.id}:${requestId}`, payload)
          } catch { /* never disrupt child runtime on cross-project relay failure */ }
        }
      : undefined

    const extraPolicyOpts = {
      ...(this.communityPolicyYaml.trim() ? { initialCommunityYaml: this.communityPolicyYaml } : {}),
      ...(project.id !== DEFAULT_PROJECT_ID ? { isChildRuntime: true } : {}),
      ...(forwardPrimaryRelay ? { forwardPrimaryRelay } : {}),
    }
    const runtime = this.options.runtimeFactory
      ? this.options.runtimeFactory(runtimeCtx, machine, restart, extraPolicyOpts)
      : new Runtime(runtimeCtx, machine, restart, {
        mountHttp: false,
        ...extraPolicyOpts,
        ...(project.id === DEFAULT_PROJECT_ID ? { resolveProjectMcpTarget, listProjectMcpSummary } : {}),
        ...(project.id !== DEFAULT_PROJECT_ID ? { serviceName: `orchestrator:${project.id}:${++this.spawnSeq}`, beforeInit } : {}),
      })
    this.runtimes.set(project.id, runtime)
    if (this.sharedSource) this.resolveHost(project.id)?.policyEngine?.setCommunitySource(this.sharedSource)

    if (project.id === DEFAULT_PROJECT_ID) {
      // Cordis source plugins (e.g. dsh-superagent-github / dsh-superagent-gitcode) mount AFTER the
      // orchestrator service becomes ready. Propagate every late-registered SourceKind to all running
      // child runtimes so multi-repo projects immediately start independent polling loops after restart.
      this.primarySourceUnsub?.()
      this.primarySourceUnsub = typeof runtime.sources?.onRegister === 'function'
        ? runtime.sources.onRegister(kind => {
            const cleanups: (() => void)[] = []
            for (const [childId, childRt] of this.runtimes.entries()) {
              if (childId === DEFAULT_PROJECT_ID) continue
              cleanups.push(this.attachSourceKindToChild(childId, childRt, kind))
            }
            return () => {
              for (const dispose of cleanups.splice(0).reverse()) {
                try { dispose() } catch { /* ignore cleanup error */ }
              }
            }
          })
        : undefined
    } else if (primary) {
      // Launch independent source polling loops for already-installed SourceKinds on non-default child runtimes.
      for (const kind of listKinds(primary.sources)) {
        this.attachSourceKindToChild(project.id, runtime, kind)
      }
    }
    return runtime
  }

  private attachSourceKindToChild(projectId: string, runtime: Runtime, kind: SourceKind): () => void {
    if (projectId === DEFAULT_PROJECT_ID) return () => {}
    let unregister: (() => void) | undefined
    if (!runtime.sources.kind(kind.kind)) {
      try {
        unregister = runtime.sources.register(kind)
      } catch {
        /* already registered */
      }
    }
    let loops = this.sourceLoops.get(projectId)
    if (!loops) {
      loops = new Map()
      this.sourceLoops.set(projectId, loops)
    }
    if (loops.has(kind.kind)) {
      return () => {
        try { unregister?.() } catch { /* ignore */ }
      }
    }
    const controller = new AbortController()
    const task = kind.watch
      ? runtime.ready.then(async () => {
          if (controller.signal.aborted || runtime.lifetime.aborted) return
          if (this.runtimes.get(projectId) !== runtime) return
          const ctx = sourceContext(runtime, kind)
          await kind.watch!(ctx, controller.signal)
        }).catch(error => {
          if (!controller.signal.aborted && !runtime.lifetime.aborted) {
            this.ctx.logger.warn('dsh-superagent project %s source %s loop failed: %s', projectId, kind.kind, String(error))
          }
        })
      : Promise.resolve()
    const entry = { controller, task, ...(unregister ? { unregister } : {}) }
    loops.set(kind.kind, entry)
    return () => {
      const currentLoops = this.sourceLoops.get(projectId)
      if (currentLoops?.get(kind.kind) === entry) {
        currentLoops.delete(kind.kind)
        if (currentLoops.size === 0) this.sourceLoops.delete(projectId)
      }
      controller.abort()
      try { unregister?.() } catch { /* ignore */ }
    }
  }

  private async stopProjectRuntime(id: string): Promise<void> {
    if (id === DEFAULT_PROJECT_ID) {
      this.primarySourceUnsub?.()
      this.primarySourceUnsub = undefined
    }
    const loops = this.sourceLoops.get(id)
    if (loops) {
      this.sourceLoops.delete(id)
      const tasks: Promise<void>[] = []
      for (const entry of loops.values()) {
        entry.controller.abort()
        tasks.push(entry.task)
        try { entry.unregister?.() } catch { /* ignore */ }
      }
      await Promise.allSettled(tasks)
    }
    const rt = this.runtimes.get(id)
    if (rt) {
      this.runtimes.delete(id)
      await rt.stop()
    }
  }

  private async bootAll(): Promise<void> {
    const primary = this.projects.find(p => p.id === DEFAULT_PROJECT_ID)
    if (primary && primary.enabled) {
      const rt = this.spawnRuntime(primary)
      await rt.ready
      // Migrate existing single-repo community-policy.yaml from default SQLite into shared <rootStateDir>/community-policy.yaml.
      if (!this.communityPolicyYaml.trim()) {
        const persisted = rt.store?.get?.(KV.policyEngine.communityYaml)?.trim()
        if (persisted) {
          try {
            parseCommunityPolicyYaml(persisted)
            this.saveSharedCommunityPolicyYaml(persisted)
          } catch { /* ignore invalid legacy yaml */ }
        }
      }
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

  /**
   * Community-wide L-Org update: validates `community-policy.yaml`, persists it to `<rootStateDir>/community-policy.yaml`,
   * and atomically hot-reloads it across ALL running repository runtimes.
   */
  broadcastCommunityPolicyYaml(
    yamlText: string,
    expectedRevision?: number,
    originProjectId: string = DEFAULT_PROJECT_ID,
    sourceKind: 'imported' | 'git' = 'imported',
  ): {
    readonly ok: boolean
    readonly errorCode?: 'REVISION_CONFLICT' | 'VALIDATION_FAILED'
    readonly currentRevision?: number
    readonly error?: string
    readonly effective?: PolicyEffectiveView
    readonly propagatedProjects?: readonly string[]
  } {
    // 1. Validate YAML syntax & schema before mutating any repository.
    try {
      parseCommunityPolicyYaml(yamlText)
    } catch (err) {
      return { ok: false, errorCode: 'VALIDATION_FAILED', error: err instanceof Error ? err.message : String(err) }
    }

    // 2. Check optimistic revision against the originating repository first.
    const originHost = this.resolveHost(originProjectId)
    if (originHost?.policyEngine && expectedRevision !== undefined && originHost.policyEngine.getRevision() !== expectedRevision) {
      return {
        ok: false,
        errorCode: 'REVISION_CONFLICT',
        currentRevision: originHost.policyEngine.getRevision(),
        error: `Revision conflict on project "${originProjectId}": expected rev #${expectedRevision}, current is rev #${originHost.policyEngine.getRevision()}.`,
      }
    }

    const previous = this.communityPolicyYaml
    const previousSource = this.sharedSource
    const propagated: string[] = []
    const undo: Array<() => void> = []
    const files = [this.communityPolicyPath, this.sourceFile].map(path => ({
      path, text: existsSync(path) ? readFileSync(path, 'utf8') : undefined,
    }))
    try {
      const engines = [...this.runtimes.keys()].map(id => ({ id, engine: this.resolveHost(id)?.policyEngine }))
      for (const { engine } of engines) engine?.previewCommunity(yamlText)
      for (const { engine } of engines) if (engine) undo.push(engine.communityRollback())
      for (const { id, engine } of engines) {
        if (!engine) continue
        const res = engine.updateCommunityPolicyYaml(yamlText, undefined, sourceKind)
        if (!res.ok) throw new Error(res.error)
        propagated.push(id)
      }
      this.saveSharedCommunityPolicyYaml(yamlText)
      if (originHost?.policyEngine) this.saveCommunitySource(originHost.policyEngine.communitySource())
    } catch (err) {
      for (const rollback of undo.reverse()) rollback()
      this.communityPolicyYaml = previous
      this.sharedSource = previousSource
      for (const { path, text } of files) {
        if (text === undefined) {
          if (existsSync(path)) unlinkSync(path)
        } else if (!existsSync(path) || readFileSync(path, 'utf8') !== text) replaceFile(path, text)
      }
      return { ok: false, errorCode: 'VALIDATION_FAILED', error: String(err) }
    }
    return {
      ok: true,
      currentRevision: originHost?.policyEngine?.getRevision(),
      effective: originHost?.policyEngine?.effectiveView(),
      propagatedProjects: propagated,
    }
  }

  /**
   * Manager-level multi-repo GitOps sync: refreshes `.community-workflow/policy.yaml` and OWNERS/MAINTAINERS
   * from each running repository's protected branch in parallel.
   */
  async refreshAllBaselines(origin = DEFAULT_PROJECT_ID): Promise<{
    readonly communitySync?: { ok: boolean; error?: string }
    readonly items: ReadonlyArray<{
      readonly id: string
      readonly repoKey: string
      readonly platform?: 'github' | 'gitcode'
      readonly found: boolean
      readonly changed: boolean
      readonly usedFallback: boolean
      readonly error?: string
    }>
  }> {
    const communitySync = this.sharedSource?.repo ? await this.pullCommunity(origin) : undefined
    const entries = [...this.runtimes.entries()]
    const nested = await Promise.all(entries.map(async ([id, rt]) => {
      const engine = rt.policyEngine ?? (typeof rt.httpHost === 'function' ? rt.httpHost()?.policyEngine : undefined)
      if (!engine) {
        return [{ id, repoKey: id, found: false, changed: false, usedFallback: false }]
      }
      const bindings = engine.boundRepoBindings()
      if (bindings.length > 1) {
        return Promise.all(bindings.map(async b => {
          const res = await engine.refreshBaseline({ repoKey: b.repoKey, force: true })
          const eff = engine.effectiveView(undefined, b.repoKey)
          return {
            id: `${id}:${b.platform}`,
            repoKey: eff.repoKey,
            platform: b.platform,
            found: eff.repoPolicy.found,
            changed: res.changed,
            usedFallback: res.usedFallback,
            ...(res.error ? { error: res.error.message } : {}),
          }
        }))
      }
      const res = await engine.refreshBaseline({ force: true })
      const eff = engine.effectiveView()
      const singlePlatform = bindings[0]?.platform
      return [{
        id,
        repoKey: eff.repoKey,
        ...(singlePlatform ? { platform: singlePlatform } : {}),
        found: eff.repoPolicy.found,
        changed: res.changed,
        usedFallback: res.usedFallback,
        ...(res.error ? { error: res.error.message } : {}),
      }]
    }))
    return { items: nested.flat(), communitySync }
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
      const policyEff = host?.policyEngine?.effectiveView()
      const decisionStats = host?.policyEngine?.auditView(1)?.decisionStats
      const boundRepos = policyEff?.boundRepos ?? []
      const anyRepoPolicyFound = boundRepos.length > 0
        ? boundRepos.some(r => r.found)
        : Boolean(policyEff?.repoPolicy.found)
      const normalizedName = (/^default project$/i.test(project.name.trim()) && (ghRepo || gcRepo))
        ? [ghRepo ? `[GitHub] ${ghRepo}` : '', gcRepo ? `[GitCode] ${gcRepo}` : ''].filter(Boolean).join(' · ')
        : project.name
      return {
        id: project.id,
        name: normalizedName,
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
        ...(policyEff ? {
          policy: {
            sourceMode: policyEff.sourceMode,
            revision: policyEff.revision,
            snapshotId: policyEff.snapshot.snapshotId,
            activeCircuits: policyEff.activeCircuits.length,
            pendingDrafts: policyEff.pendingDraftCount,
            repoPolicyFound: anyRepoPolicyFound,
            ...(policyEff.repoPolicy.syncedAt ? { repoPolicySyncedAt: policyEff.repoPolicy.syncedAt } : {}),
            usingOrgFallback: !anyRepoPolicyFound,
            ...(boundRepos.length > 0 ? { boundRepos } : {}),
            burstLimitPer10m: policyEff.service.ingress.guard.burstLimitPer10m,
            clampedCount: policyEff.fieldComparisons.filter(c => c.clamped).length,
            reviewMaxFiles: policyEff.business.review.maxFiles,
            decisionCount: decisionStats?.total ?? 0,
            blockedDecisionCount: (decisionStats?.byVerdict.deny ?? 0) + (decisionStats?.byVerdict.quarantine ?? 0),
            enabledWorkflows: [
              ...(policyEff.service.ingress.guard.enabled ? ['guard'] : []),
              ...(policyEff.business.dedup.enabled ? ['dedup'] : []),
              ...(policyEff.business.issue.check.enabled ? ['check'] : []),
              ...(policyEff.business.issue.autoResponder.enabled ? ['verify'] : []),
              ...(policyEff.business.issue.triageLabel.enabled ? ['triage'] : []),
              ...(policyEff.business.review.enabled ? ['review'] : []),
              ...(policyEff.business.ciDoctor.enabled ? ['ci'] : []),
              ...(policyEff.business.stale.enabled ? ['stale'] : []),
            ],
          },
        } : {}),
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
    return this.serialize(async () => {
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
          // Inherit shared community-level L-Org policy and, when cloning, also copy Policy Engine mode/gate3/overlay.
          if (this.communityPolicyYaml.trim()) {
            store.set(KV.policyEngine.communityYaml, this.communityPolicyYaml)
          }
          if (sourceRt) {
            const srcMode = sourceRt.store.get(KV.policyEngine.sourceMode)
            const srcGate3 = sourceRt.store.get(KV.policyEngine.gate3Enforced)
            const srcOverlay = sourceRt.store.get(KV.policyEngine.panelOverlayYaml)
            if (srcMode) store.set(KV.policyEngine.sourceMode, srcMode)
            if (srcGate3 !== undefined) store.set(KV.policyEngine.gate3Enforced, srcGate3)
            if (srcOverlay) store.set(KV.policyEngine.panelOverlayYaml, srcOverlay)
          }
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
        await this.stopProjectRuntime(id)
        throw error
      }
      return this.listProjects().find(p => p.id === id)!
    })
  }

  /** Renames, toggles (`enabled`), or updates GitHub/GitCode repository bindings for a community project live. */
  async updateProject(id: string, patch: UpdateProjectInput): Promise<CommunityProjectStatus> {
    return this.serialize(async () => {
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

      const repoChanged = patch.githubRepository !== undefined || patch.gitcodeRepository !== undefined
      if (repoChanged) {
        const runningRt = this.runtimes.get(id)
        const defaultSettings = this.runtimes.get(DEFAULT_PROJECT_ID)?.store.settings()
        const applyRepoPatch = (store: Store) => {
          const cur = store.settings()
          const sources = { ...cur.sources }
          if (patch.githubRepository !== undefined) {
            const repo = patch.githubRepository.trim()
            const baseCfg = sources.github?.config ?? defaultSettings?.sources.github?.config ?? {}
            sources.github = { enabled: Boolean(repo), config: { ...baseCfg, repository: repo } }
          }
          if (patch.gitcodeRepository !== undefined) {
            const repo = patch.gitcodeRepository.trim()
            const baseCfg = sources.gitcode?.config ?? defaultSettings?.sources.gitcode?.config ?? {}
            sources.gitcode = { enabled: Boolean(repo), config: { ...baseCfg, repository: repo } }
          }
          store.saveSettings({ ...cur, sources })
        }
        if (runningRt) {
          applyRepoPatch(runningRt.store)
        } else {
          const store = new Store(join(next.stateDir, 'orchestrator.sqlite'))
          try { applyRepoPatch(store) } finally { store.close() }
        }
      }

      if (patch.enabled === false && this.runtimes.has(id)) {
        await this.stopProjectRuntime(id)
      } else if (patch.enabled === true && !this.runtimes.has(id)) {
        const rt = this.spawnRuntime(next)
        await rt.ready
      } else if (repoChanged && next.enabled) {
        if (id === DEFAULT_PROJECT_ID) {
          this.restartDefault()
        } else if (this.runtimes.has(id)) {
          await this.stopProjectRuntime(id)
          const rt = this.spawnRuntime(next)
          await rt.ready
        }
      }
      return this.listProjects().find(p => p.id === id)!
    })
  }

  /** Stops and unregisters a non-default project (preserves on-disk data safely). */
  async removeProject(id: string): Promise<{ removed: boolean }> {
    return this.serialize(async () => {
      if (id === DEFAULT_PROJECT_ID) throw new Error('The default project cannot be removed')
      const idx = this.projects.findIndex(p => p.id === id)
      if (idx < 0) throw new Error(`Project "${id}" not found`)
      await this.stopProjectRuntime(id)
      this.projects = this.projects.filter(p => p.id !== id)
      this.saveRegistry(this.projects)
      return { removed: true }
    })
  }

  /** Restarts a single non-default project runtime in isolation without impacting other repositories. */
  async restartProject(id: string): Promise<void> {
    return this.serialize(async () => {
      const project = this.projects.find(p => p.id === id)
      if (!project || !project.enabled) return
      await this.stopProjectRuntime(id)
      const rt = this.spawnRuntime(project)
      await rt.ready
    })
  }

  /** Gracefully stops all managed repository runtimes and their source polling loops. */
  async stop(): Promise<void> {
    this.primarySourceUnsub?.()
    this.primarySourceUnsub = undefined
    const ids = [...new Set([...this.sourceLoops.keys(), ...this.runtimes.keys()])]
    await Promise.allSettled(ids.map(id => this.stopProjectRuntime(id)))
  }
}
