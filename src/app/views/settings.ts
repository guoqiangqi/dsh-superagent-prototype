/** Settings view combining versioned configuration blocks, per-source forms and policy metadata, and execution environment details. */
import { SETUP_FIELDS } from '../../deployment.ts'
import { KV } from '../../kv.ts'
import { policyVersion } from '../../policy.ts'
import type { SourceRegistry } from '../../sources/registry.ts'
import { declaredVariables, executionRoot } from '../execution-environment.ts'
import { REDACTED_SECRET } from '../settings.ts'
import type { Store } from '../store.ts'
import { problemOf, sourceHealth, type HealthMap, type SetupState } from './sources.ts'

function policyOf(sources: SourceRegistry, id: string, health: HealthMap) {
  const policy = sources.kind(id)?.policy
  if (!policy) return {}
  const part = sources.policyPart(id)!
  const config = sources.instance(id)?.config ?? {}
  const sync = policy.sync && { label: policy.sync.label, ready: policy.sync.ready(part), health: health[`sync:${id}`] }
  return { policy: { fields: policy.fields, explicit: policy.explicit, ...policy.rows ? { rows: policy.rows(config) } : {}, ...sync
    ? { sync } : {} } }
}
/**
 * Builds the settings view by block (`{ value, revision }`), per-Source configuration and restart-sensitive fields,
 * and execution environment details (`stateDir` provides the default ticket working directory root).
 */
export function settingsView(store: Store, sources: SourceRegistry, health: HealthMap, setup: SetupState, stateDir: string) {
  const settings = store.settings()
  const block = <V>(
    name: 'policy' | 'eval' | 'executor' | 'review' | 'issueCheck' | 'dedup' | 'guard' | 'autoResponder' | 'triageLabel' | 'prCheck' | 'ciDoctor' | 'stale',
    value: V,
  ) => ({ value, revision: store.blockRevision(name) })
  return {
    policyVersion: policyVersion(settings),
    blocks: {
      policy: block('policy', settings.policy), eval: block('eval', settings.eval), executor: block('executor', settings.executor),
      review: block('review', settings.review), issueCheck: block('issueCheck', settings.issueCheck), dedup: block('dedup', settings.dedup),
      guard: block('guard', settings.guard), autoResponder: block('autoResponder', settings.autoResponder),
      triageLabel: block('triageLabel', settings.triageLabel), prCheck: block('prCheck', settings.prCheck),
      ciDoctor: block('ciDoctor', settings.ciDoctor), stale: block('stale', settings.stale),
    },
    sources: sources.instances(settings).map(instance => {
      const kind = sources.kind(instance.kind)
      const problem = problemOf(instance.id, setup)
      const { id, title } = sourceHealth(sources, instance, health)
      const fields = kind?.fields ?? []
      const config = { ...instance.config }
      for (const field of fields) {
        if (field.type === 'text' && field.secret && typeof config[field.key] === 'string' && (config[field.key] as string).trim()) {
          config[field.key] = REDACTED_SECRET
        }
      }
      return { id, kind: instance.kind, title, description: kind?.description ?? { zh: '', en: '' }, installed: instance.installed,
        value: { enabled: instance.enabled, config }, revision: store.blockRevision(`source:${instance.id}`),
        restarts: SETUP_FIELDS[instance.id] ?? [], fields, facts: kind?.facts?.(setup.deployment) ?? {},
        labels: store.get(KV.sources.labels(instance.id)) ?? {}, ...problem ? { problem } : {}, ...policyOf(sources, instance.id, health) }
    }),
    environment: { root: executionRoot(settings, stateDir), variables: declaredVariables(sources, settings) },
  }
}
export type SettingsView = ReturnType<typeof settingsView>
export type SourceSettingsView = SettingsView['sources'][number]
