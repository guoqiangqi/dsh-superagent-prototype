import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import {
  compilePolicy, evaluateIngress, computePolicyFieldComparisons, evaluateMonotonicToolGuard, exportCommunityPolicyYaml,
  exportPolicyYaml, isSafeRepoPolicyPath, normalizePolicyInput, parseCommunityPolicyYaml, parsePolicyYaml,
  PolicyEngineCore, PolicySourceLoader,
} from '../src/index.ts'

const target = { repoKey: 'cann/ops-nn', targetBranch: 'master', baselineCommitSha: 'sha' }
const example = (path: string) => readFileSync(new URL('../examples/' + path + '.yaml', import.meta.url), 'utf8')

it('rejects Forge selectors and protects both custom policy paths', async () => {
  const loader = new PolicySourceLoader()
  for (const path of ['org/demo:p.yaml@dev', 'org/demo:p.yaml', 'p@x.yml', '../p.yaml', '/p.yaml', 'a/../p.yml', 'http://x/p.yml', 'p.txt']) {
    expect(isSafeRepoPolicyPath(path)).toBe(false)
    expect(() => loader.setRepoPolicyPath(target.repoKey, path)).toThrow()
  }
  const ctx = { effectivePolicy: compilePolicy(target), repoPolicyPath: 'rules/p.yml', communityPolicyPath: 'g/org.yaml' }
  for (const path of [ctx.repoPolicyPath, ctx.communityPolicyPath]) {
    expect(isSafeRepoPolicyPath(path)).toBe(true)
    expect(evaluateMonotonicToolGuard({ ...ctx, toolName: 'edit', arguments: { path } }).allowed).toBe(false)
    for (const command of ['echo bad > ' + path, 'tee ' + path, 'sed -i s/a/b/ ' + path]) {
      expect(evaluateMonotonicToolGuard({ ...ctx, toolName: 'bash', arguments: { command } }).allowed).toBe(false)
    }
  }
})

it('enforces plugin and module switches and preserves requested values before clamping', () => {
  const org = parseCommunityPolicyYaml(`locked_floors: {floor_plugins: [review, intake-dedup], max_burst_limit_per_10m: 15}
defaults: {service: {ingress: {guard: {burst_limit_per_10m: 10}}}}`)
  const raw = normalizePolicyInput(parsePolicyYaml(`version: 2
service: {ingress: {guard: {burst_limit_per_10m: 50}}}
business: {review: {enabled: false}, dedup: {enabled: false}}`)).v2
  const compiled = compilePolicy({ ...target, orgBaseline: org, repoPolicy: raw })
  for (const key of ['review', 'dedup'] as const) {
    expect(compiled.business[key].enabled).toBe(true)
    expect(compiled.orchestration.plugins[key === 'review' ? key : 'intake-dedup']?.enabled).toBe(true)
    expect(compiled.provenance['business.' + key + '.enabled']).toBe('l-org')
  }
  expect(compiled.warnings.some(w => w.code === 'ORG_FLOOR_CLAMPED')).toBe(true)
  expect(computePolicyFieldComparisons(compiled, org, { parsedRepoV2: raw })).toContainEqual(expect.objectContaining({
    field: 'service.ingress.guard.burst_limit_per_10m', inherited: 10, override: 50, effective: 15, clamped: true, origin: 'l-repo-yaml',
  }))
})

it.each([['community-policy', 'repo-policy'], ['cann/community-policy', 'cann/ops-nn-policy']])('round trips %s and %s', (orgPath, repoPath) => {
  const org = parseCommunityPolicyYaml(example(orgPath))
  expect(parseCommunityPolicyYaml(exportCommunityPolicyYaml(org))).toEqual(org)
  const compile = (yaml?: string) => compilePolicy({ ...target, orgBaseline: org, repoPolicy: yaml ? parsePolicyYaml(yaml) : undefined })
  const policy = compile(example(repoPath))
  const exported = exportPolicyYaml(policy)
  const reloaded = compile(exported)
  expect(reloaded.business).toEqual(policy.business)
  expect(reloaded.service).toEqual(policy.service)
  expect(reloaded.orchestration.slotPlugins).toEqual(policy.orchestration.slotPlugins)
  if (repoPath.startsWith('cann/')) {
    expect(compile().verification.rules[0]?.id).toBe('common-ci')
    expect(compile('version: 2\nbusiness: {verification: {rules: []}}').verification.rules).toEqual([])
    expect(policy.service.egress.attention.moduleFallbacks).toEqual({ '*': ['cann-maintainer'], 'norm/**': ['ops-maintainer'] })
    expect(policy.verification.rules[1]?.requiredHardwareLabels).toContain('npu:A2')
    expect(reloaded.admission.communityRoster?.repo).toBe('oss-compass-cann-demo/community')
    expect(reloaded.orchestration.plugins['cann-ops-review']?.config.check_precision).toBe(true)
    const v1 = normalizePolicyInput(parsePolicyYaml(exported)).v1
    expect(normalizePolicyInput(v1).v2.business?.slot_plugins).toEqual(v1.orchestration?.slot_plugins)
    const changed = compile(example(repoPath).replace('1.0.0', '1.0.1'))
    expect(changed.snapshot.domains.orchestration).not.toBe(policy.snapshot.domains.orchestration)
    expect(changed.snapshot.snapshotId).not.toBe(policy.snapshot.snapshotId)
  }
})

it('keeps imported YAML on 404, adopts valid Git content, retains LKG on errors and clears deleted Git overrides', async () => {
  let remote: string | undefined
  const core = new PolicyEngineCore({ defaultRepoKey: target.repoKey, sourceMode: 'repo-strict',
    baselineFetcher: { reader: { async readFileAtProtectedSha(path, sha) {
      expect(sha).toBe('sha')
      return path === 'policies/active.yml' ? remote : undefined
    } } } })
  core.setRepoPolicyPath(target.repoKey, 'policies/active.yml')
  core.importRepoYaml({ yamlText: 'version: 2\nbusiness: {review: {max_files: 23}}' })
  expect((await core.refreshBaseline(target)).error?.message).toContain('policies/active.yml')
  expect(core.getBusinessRules().review.maxFiles).toBe(23)
  remote = 'version: 2\nbusiness: {review: {max_files: 30}}'
  await core.refreshBaseline(target)
  expect(core.getRepoSourceKind()).toBe('git')
  remote = 'invalid: ['
  expect((await core.refreshBaseline(target)).usedFallback).toBe(true)
  expect(core.getBusinessRules().review.maxFiles).toBe(30)
  remote = undefined
  await core.refreshBaseline(target)
  expect(core.getRepoYaml()).toBeUndefined()
})

it('preserves explicit empty arrays, locked accounts and imported values across source-mode changes', () => {
  const org = parseCommunityPolicyYaml('version: 2\nlocked_floors: {locked_admins: [root]}\ndefaults: {service: {rbac: {admins: [former]}}, business: {review: {ignore_globs: ["old/**"]}}}')
  const core = new PolicyEngineCore({ defaultRepoKey: target.repoKey, orgBaseline: org, sourceMode: 'hybrid',
    initialPanelOverlay: { version: 2, business: { review: { max_files: 4 } } } })
  const next = core.importRepoYaml({ yamlText: 'version: 2\nservice: {rbac: {admins: []}}\nbusiness: {review: {ignore_globs: [], max_files: 20}}' })
  expect(next.service.rbac.admins).toEqual(['root'])
  expect(compilePolicy({ ...target, orgBaseline: org, repoPolicy: parsePolicyYaml(exportPolicyYaml(next)) }).business.review.ignoreGlobs).toEqual([])
  core.setSourceMode('sa-panel')
  expect(core.getBusinessRules().review.maxFiles).toBe(20)
  expect(() => core.importRepoYaml({ yamlText: '# empty' })).toThrow()
  expect(() => parseCommunityPolicyYaml('null')).toThrow()
})

it('normalizes plugin aliases and includes slots in effective v2 changes', async () => {
  const org = parseCommunityPolicyYaml('locked_floors: {floor_plugins: [issue-triage-label, stale-lifecycle]}')
  const doc = 'version: 2\nbusiness: {plugins: {triage-label: {enabled: false}, stale-lifecycle: {enabled: false}}}'
  const raw = normalizePolicyInput(parsePolicyYaml(doc)).v2
  const compiled = compilePolicy({ ...target, orgBaseline: org, repoPolicy: raw })
  expect(compiled.business.issue.triageLabel.enabled).toBe(true)
  expect(compiled.business.stale.enabled).toBe(true)
  for (const id of ['triage-label', 'stale']) expect(compiled.orchestration.plugins[id]?.enabled).toBe(true)
  for (const field of ['business.issue.triage_label.enabled', 'business.stale.enabled']) {
    expect(computePolicyFieldComparisons(compiled, org, { parsedRepoV2: raw })).toContainEqual(expect.objectContaining({
      field, override: false, clamped: true, effective: true,
    }))
  }
  let yaml = example('cann/ops-nn-policy')
  const core = new PolicyEngineCore({ defaultRepoKey: target.repoKey, orgBaseline: parseCommunityPolicyYaml(example('cann/community-policy')),
    baselineFetcher: { reader: { readFileAtProtectedSha: async path => path.endsWith('policy.yaml') ? yaml : undefined } } })
  await core.refreshBaseline(target)
  yaml = yaml.replace('1.0.0', '1.0.1')
  const change = await core.refreshBaseline(target)
  expect(change.changedDomains).toContain('business.governance')
  expect(change.changed).toBe(true)
})

it('inherits partial roster fields and lets explicit repository RBAC replace old grants', () => {
  const org = parseCommunityPolicyYaml('allowed_roster_repos: [demo/community]\ndefault_roster: {repo: demo/community, branch: release, enabled: false}\nlocked_floors: {locked_admins: [root]}\ndefaults: {service: {rbac: {maintainers: [community]}}}')
  const p = compilePolicy({ ...target, orgBaseline: org, sourceMode: 'hybrid',
    panelOverlay: { version: 2, service: { rbac: { admins: ['old'], maintainers: ['old'] } } },
    repoPolicy: parsePolicyYaml('version: 2\nservice: {rbac: {admins: [], community_roster: {sig_names: [ops]}}}') })
  expect(p.service.rbac.admins).toEqual(['root'])
  expect(p.service.rbac.maintainers).toEqual(['community'])
  expect(p.admission.communityRoster).toMatchObject({ repo: 'demo/community', branch: 'release', enabled: false, sig_names: ['ops'] })
  for (const file of ['org/repo:OWNERS', 'OWNERS@dev']) {
    expect(() => parsePolicyYaml('version: 2\nservice: {rbac: {owners_files: ["' + file + '"]}}')).toThrow()
    expect(() => parsePolicyYaml('version: 1\nadmission: {owners_files: ["' + file + '"]}')).toThrow()
  }
})

it('round trips minimal and complete policies including 100 user assets with stable hashes', () => {
  const orgBaseline = parseCommunityPolicyYaml(example('cann/community-policy'))
  const compile = (yaml: string) => compilePolicy({ ...target, orgBaseline, repoPolicy: parsePolicyYaml(yaml) })
  const pattern = new RegExp(compile(example('cann/ops-nn-policy')).business.prCheck.allowedTitlePattern!)
  for (const title of ['fix: ok', 'fix(norm): resolve']) expect(pattern.test(title)).toBe(true)
  const many = JSON.stringify({ version: 2, business: { skills_and_specs: Array.from({ length: 100 }, (_, i) =>
    ({ id: 's' + i, path: 'docs/s' + i + '.md', kind: 'spec', stages: ['P3'], applies_to_paths: ['**'], enforcement: 'advisory' })) } })
  for (const yaml of ['version: 2', example('cann/ops-nn-policy'), many]) {
    const p = compile(yaml)
    const next = compile(exportPolicyYaml(p))
    expect(next.orchestration.plugins).toEqual(p.orchestration.plugins)
    expect(next.snapshot.domainsV2).toEqual(p.snapshot.domainsV2)
    expect(next.snapshot.snapshotId).toBe(p.snapshot.snapshotId)
  }
})

it('rejects explicit off in the human ingress matrix and preserves the legacy implicit cell on export', () => {
  const event = {
    deliveryId: 'd', object: { platform: 'atomgit', repo: target.repoKey, kind: 'issue', nativeId: '1' },
    actor: { login: 'newcomer', isHuman: true, platformRole: 'contributor' }, addressedToAgent: false, boundTickets: [],
  } as const
  const implicit = compilePolicy(target)
  expect(evaluateIngress(implicit, event).verdict).toBe('allow')
  const roundTrip = compilePolicy({ ...target, repoPolicy: parsePolicyYaml(exportPolicyYaml(implicit)) })
  expect(evaluateIngress(roundTrip, event).verdict).toBe('allow')
  const orgBaseline = parseCommunityPolicyYaml('defaults: {service: {ingress: {source_admission: {unlisted_unaddressed: off}}}}')
  const explicit = compilePolicy({ ...target, orgBaseline })
  expect(evaluateIngress(explicit, event)).toMatchObject({ verdict: 'deny', reasonCode: 'SOURCE_ADMISSION_OFF' })
  expect(explicit.snapshot.domainsV2!.serviceIngress).not.toBe(implicit.snapshot.domainsV2!.serviceIngress)
  const override = parsePolicyYaml('version: 2\nservice: {ingress: {source_admission: {unlisted_unaddressed: observe}}}')
  expect(evaluateIngress(compilePolicy({ ...target, orgBaseline, repoPolicy: override }), event).verdict).toBe('allow')
})
