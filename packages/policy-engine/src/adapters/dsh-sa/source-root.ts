import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The monorepo nests SuperAgent one level below the root. The standalone mirror does not. */
export function superagentSourceRoot(root = fileURLToPath(new URL('../../../../../', import.meta.url))): string {
  const candidates = [join(root, 'superagent'), root]
  const found = candidates.find(dir => existsSync(join(dir, 'src/core/index.ts')))
  if (!found) throw new Error('Cannot locate SuperAgent sources under ' + root)
  return found
}
