/** Scoped runtime context exposed to each Source kind, isolating Sources from direct Store or Engine access. */
import type { EngineForSources, ReceiveResult, Trigger } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import type { Commands } from '../infra/commands.ts'
import type { SetupProblem } from '../setup.ts'
import type { ObservedSourceItem, SourceContext } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Outbox } from './outbox.ts'
import type { Store } from './store.ts'

export interface SourceContextDeps {
  readonly store: Pick<Store, 'atomic' | 'get' | 'set' | 'delete' | 'keys' | 'threads' | 'tickets' | 'triggers' | 'read'>
  readonly outbox: Pick<Outbox, 'send'>
  readonly engine: Pick<EngineForSources, 'bindThread' | 'threadClosed'>
  readonly commands: Commands
  readonly sources: SourceRegistry
  /** Throws when accessed before initial setup completes. */
  readonly deployment: Deployment
  readonly ready: Promise<void>
  configured(): boolean
  /** Setup problem whose `place` matches the Source kind receives it on `context.problem`. */
  readonly setupProblem?: SetupProblem | undefined
  /** Why setup found no Feishu bot even though the Feishu Source names a CLI. */
  readonly feishuProblem?: SetupProblem | undefined
  /** Why setup could not verify the GitCode account even though the GitCode Source is configured. */
  readonly gitcodeProblem?: SetupProblem | undefined
  /** Hands a Trigger to the Engine and schedules the pass that assesses it. */
  receive(trigger: Trigger): ReceiveResult | Promise<ReceiveResult>
  /** Schedules review plugins for a pull request. Sources do not review. */
  reviewPull?(number: number, when: 'pr_bound' | 'head_advanced', source?: string): void
  /** Runs the issue check before the Source receives the issue. */
  checkIssue?(number: number, source?: string): Promise<void> | void
  triageIssue?(number: number, source?: string): Promise<void> | void
  triagePull?(number: number, source?: string): Promise<void> | void
  delegate?(trigger: Trigger): Promise<void> | void
  /** Records a maintainer confirmation written on a pull request. */
  noteMerge?(number: number, actor: string, text: string, at: string, source?: string): Promise<void> | void
  /** Asks a maintainer to confirm merging a pull request whose ticket has reported ready. */
  askMerge?(number: number, source?: string): Promise<void> | void
  /** Writes observed Issue/PR snapshots from a Source poll pass straight into SA's local corpus. */
  observeItems?(items: readonly ObservedSourceItem[], source?: string): void
}

/**
 * Builds the context for one Source kind. Health reports are restricted to entries declared by the kind and
 * bound to the active registration, becoming no-ops once unregistered.
 */
export function sourceContextOf(deps: SourceContextDeps, kind: { kind: string; health: readonly string[] }): SourceContext {
  const { store } = deps
  const health = deps.sources.healthEntries(kind.health)
  return {
    get deployment() { return deps.deployment },
    commands: deps.commands,
    ready: deps.ready,
    configured: () => deps.configured(),
    get problem() { return [deps.feishuProblem, deps.gitcodeProblem, deps.setupProblem].find(problem => problem?.place === kind.kind) },
    config: <C extends Record<string, unknown>>(id: string) => {
      const instance = deps.sources.instance<C>(id)
      return instance?.enabled ? instance.config : undefined
    },
    receive: trigger => deps.receive(trigger),
    atomic: work => store.atomic(work),
    state: {
      get: name => store.get(name),
      set: (name, value) => { if (value === undefined) store.delete(name); else store.set(name, value) },
      keys: prefix => store.keys(prefix),
    },
    threads: {
      get: key => store.threads.get(key),
      subscribed: source => store.read.subscribedThreads(source),
      describe: (key, description) => store.threads.describe(key, description),
      patch: (key, meta) => { store.threads.patchMeta(key, meta) },
    },
    tickets: {
      get: id => store.tickets.get(id),
      open: () => store.tickets.open(),
      bindThread: (id, thread, own) => { deps.engine.bindThread(id, thread, own) },
      threadClosed: (thread, outcome, at) => { deps.engine.threadClosed(thread, outcome, at) },
    },
    triggers: { get: id => store.triggers.get(id), latest: thread => store.read.threadTriggers(thread, 1)[0] },
    notify: message => { deps.outbox.send(message) },
    report: (entry, value) => {
      if (!kind.health.includes(entry)) throw new Error(`The ${kind.kind} Source has no health entry ${entry}`)
      health.get(entry)?.set(value)
    },
    reviewPull: (number, when, source) => { deps.reviewPull?.(number, when, source) },
    checkIssue: (number, source) => deps.checkIssue?.(number, source),
    ...deps.triageIssue ? { triageIssue: (number: number, source?: string) => deps.triageIssue!(number, source) } : {},
    ...deps.triagePull ? { triagePull: (number: number, source?: string) => deps.triagePull!(number, source) } : {},
    ...deps.delegate ? { delegate: (trigger: Trigger) => deps.delegate!(trigger) } : {},
    noteMerge: (number, actor, text, at, source) => deps.noteMerge?.(number, actor, text, at, source),
    askMerge: (number, source) => deps.askMerge?.(number, source),
    ...(deps.observeItems ? { observeItems: (items: readonly ObservedSourceItem[], source?: string) => deps.observeItems!(items, source) } : {}),
    ...(typeof deps.sources.onPoke === 'function' ? { onPoke: (listener: () => void) => deps.sources.onPoke(kind.kind, listener) } : {}),
  }
}
