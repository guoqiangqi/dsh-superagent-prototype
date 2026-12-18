import { AsyncLocalStorage } from 'node:async_hooks'
import type { ScenarioId } from '@community-workflows/policy-engine'
import type { Forge } from '../hosting/forge.ts'

/** Bind automatic writes by dispatch origin, independently of label names and comment markers. */
export const automaticScenario = new AsyncLocalStorage<ScenarioId>()
export const writeReceipt = new AsyncLocalStorage<{ permitted: boolean }>()

export function scenarioForge(forge: Forge, scenario: ScenarioId): Forge
export function scenarioForge(forge: Forge | undefined, scenario: ScenarioId): Forge | undefined
export function scenarioForge(forge: Forge | undefined, scenario: ScenarioId): Forge | undefined {
  if (!forge) return undefined
  return new Proxy(forge, {
    get(target, key) {
      const value = Reflect.get(target, key)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => automaticScenario.run(scenario, () => Reflect.apply(value, target, args))
    },
  })
}

/** A gated no-op also resolves Promise<void>. Only a completed and permitted call changed the platform. */
export async function completedWrite(write: () => Promise<void>): Promise<boolean> {
  const receipt = { permitted: true }
  await writeReceipt.run(receipt, write)
  return receipt.permitted
}
