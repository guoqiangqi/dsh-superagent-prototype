import { join } from 'node:path'
import { defineConfig } from 'vitest/config'
import { superagentSourceRoot } from './src/adapters/dsh-sa/source-root.ts'

export default defineConfig({
  resolve: { alias: { '@test/superagent-core': join(superagentSourceRoot(), 'src/core/index.ts') } },
  test: {
    include: ['tests/**/*.spec.ts'],
  },
})
