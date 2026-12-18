import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'tsdown'
// `?raw` imports a file as its text, as Vite and vitest do; tsdown refuses `.css` ids without @tsdown/css, so this loads them.
const raw = { name: 'raw',
  resolveId: (source: string, importer?: string) => source.endsWith('?raw') && importer ? resolve(dirname(importer), source) : undefined,
  load: (id: string) => id.endsWith('?raw') ? { code: `export default ${JSON.stringify(readFileSync(id.slice(0, -4), 'utf8'))}`, moduleType: 'js' as const }
    : undefined }
const linkedPolicySrc = existsSync(resolve('node_modules/@community-workflows/policy-engine/src'))
  ? `${realpathSync(resolve('node_modules/@community-workflows/policy-engine'))}/src/**/*.ts`
  : existsSync(resolve('packages/policy-engine/src'))
    ? 'packages/policy-engine/src/**/*.ts'
    : '../packages/policy-engine/src/**/*.ts'
export default defineConfig([
  // Include linked policy sources in one declaration program instead of rebuilding it for each external file.
  { entry: { index: 'src/index.ts', 'slot-worker': 'src/app/slot-worker.ts', 'github-watch': 'src/plugins/github-watch/github.ts', 'gitcode-watch': 'src/plugins/gitcode-watch/gitcode.ts', 'feishu-watch': 'src/plugins/feishu-watch/feishu.ts', review: 'src/plugins/review/plugin.ts', reviewer: 'src/plugins/review/reviewer.ts', 'issue-check': 'src/plugins/issue-check/plugin.ts', 'intake-dedup': 'src/plugins/intake-dedup/plugin.ts', 'intake-guard': 'src/plugins/intake-guard/plugin.ts', 'auto-responder': 'src/plugins/auto-responder/plugin.ts', 'issue-triage-label': 'src/plugins/issue-triage-label/plugin.ts', 'pr-check': 'src/plugins/pr-check/plugin.ts', 'ci-doctor': 'src/plugins/ci-doctor/plugin.ts', 'stale-lifecycle': 'src/plugins/stale-lifecycle/plugin.ts' }, outDir: 'lib', format: 'esm', fixedExtension: false, platform: 'node', target: 'es2024',
    dts: { eager: true, tsconfigRaw: { include: ['src/**/*.ts', linkedPolicySrc] } },
    clean: true, deps: { neverBundle: [/^@deepseek-ai\//, 'zod', 'proper-lockfile'] } },
  { entry: { client: 'src/client/index.tsx' }, outDir: 'lib', format: 'cjs', platform: 'browser', dts: false, clean: false, plugins: [raw],
    deps: { neverBundle: ['react', 'react/jsx-runtime', 'react-dom'] },
    outputOptions: { entryFileNames: 'client.js', banner: 'window.__ModuleLoader__.load({ id: "dsh-superagent", factory: (require) => {', footer: 'return module.exports; } });', intro: 'var module = { exports: {} }; var exports = module.exports;' } },
])
