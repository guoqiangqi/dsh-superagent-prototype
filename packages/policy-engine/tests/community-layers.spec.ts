import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import {
  compileCommunityBaselineFromLayers as compile, parseCommunityPolicyYaml,
  compilePolicy, parsePolicyYaml, parseSigInfoYaml, evaluateMonotonicToolGuard, evaluatePolicyDecision, resolveVerificationRequirement,
  PolicyEngineCore, InMemoryPolicyStateStore,
  exportCommunityBusinessPolicyYaml, exportCommunityServicePolicyYaml,
  parseCommunityBusinessPolicyYaml, parseCommunityServicePolicyYaml,
} from '../src/index.ts'

const combinedYaml = `locked_floors: {locked_admins: [legacy], floor_skills: [legacy], max_egress_mode: shadow, max_burst_limit_per_10m: 3}
allowed_roster_repos: [legacy/community]
defaults: {service: {ingress: {paused: true}}, business: {review: {max_files: 5}}}`
const serviceYaml = 'locked_floors: {floor_plugins: [issue-triage-label], max_egress_mode: auto, max_burst_limit_per_10m: 10, enforce_guard_enabled: false}'
const businessYaml = 'locked_floors: {floor_plugins: [triage-label, review], max_egress_mode: draft, require_ci_for_merge: false}'

it('replaces only the selected domain until both layers exist', () => {
  expect(compile({ combinedYaml })).toEqual(parseCommunityPolicyYaml(combinedYaml))
  expect(compile({ combinedYaml, serviceYaml })).toMatchObject({
    allowedRosterRepos: ['legacy/community'], defaults: { business: { review: { max_files: 5 } } },
    lockedFloors: { maxEgressMode: 'shadow', maxBurstLimitPer10m: 10, floorSkillIds: expect.arrayContaining(['legacy']) },
  })
  expect(compile({ combinedYaml, businessYaml })).toMatchObject({
    defaults: { service: { ingress: { paused: true } } }, lockedFloors: { lockedAdmins: ['legacy'], maxBurstLimitPer10m: 3 },
  })
  const dual = compile({ combinedYaml, serviceYaml, businessYaml })
  expect(dual).toEqual(compile({ serviceYaml, businessYaml }))
  expect(dual.lockedFloors).toMatchObject({ floorPlugins: ['intake-guard', 'triage-label', 'review'],
    enforceGuardEnabled: true, maxEgressMode: 'draft', requireCiForMerge: false })
  expect(dual.lockedFloors?.floorSkillIds).not.toContain('legacy')
  expect(compile({ serviceYaml }).lockedFloors?.requireCiForMerge).toBeUndefined()
  expect(compile({ businessYaml, serviceYaml: 'locked_floors: {require_ci_for_merge: true}' }).lockedFloors?.requireCiForMerge).toBe(true)
})

it('rejects cross-domain declarations including nested roster overrides', () => {
  for (const yaml of [' ', 'null']) expect(() => parseCommunityPolicyYaml(yaml)).toThrow()
  for (const yaml of ['defaults: {service: {rbac: {community_roster: {enabled: true}}}}', 'locked_floors: {floor_skills: []}',
    'defaults: {business: {}}', 'allowed_roster_repos: [demo/community]', 'default_roster: {}', 'kind: CommunityBusinessPolicy']) {
    expect(() => parseCommunityServicePolicyYaml(yaml)).toThrow()
  }
  for (const yaml of ['defaults: {service: {}}', 'locked_floors: {locked_admins: []}', 'locked_floors: {max_burst_limit_per_10m: 5}',
    'locked_floors: {enforce_guard_enabled: false}', 'kind: CommunityServicePolicy']) expect(() => parseCommunityBusinessPolicyYaml(yaml)).toThrow()
})

const template = (name: string) => readFileSync(new URL('../examples/cann/' + name + '.yaml', import.meta.url), 'utf8')

it('exports independently valid scoped templates', () => {
  const service = parseCommunityServicePolicyYaml(template('infra-service-policy'))
  const business = parseCommunityBusinessPolicyYaml(template('community-business-policy'))
  expect(parseCommunityServicePolicyYaml(exportCommunityServicePolicyYaml(service))).toEqual(service)
  expect(parseCommunityBusinessPolicyYaml(exportCommunityBusinessPolicyYaml(business))).toEqual(business)
})

const repoKey = 'cann/doc'
const target = { repoKey, targetBranch: 'master', baselineCommitSha: 'sha' }

it('selects doc exemption only when the actual changes and hard floors permit it', () => {
  const serviceYaml = template('infra-service-policy')
  const businessYaml = template('community-business-policy')
  const repoPolicy = parsePolicyYaml(template('doc-pilot-policy'))
  const doc = compilePolicy({ ...target, orgBaseline: compile({ serviceYaml, businessYaml }), repoPolicy })
  expect(resolveVerificationRequirement(doc, 'master', ['docs/a.md']).isDocOnlyExempt).toBe(true)
  expect(resolveVerificationRequirement(doc, 'master', ['docs/a.md', 'scripts/check.sh'])).toMatchObject({
    isDocOnlyExempt: false, requiredCiJobs: ['doc-lint'],
  })
  const locked = compilePolicy({ ...target, orgBaseline: compile({ serviceYaml,
    businessYaml: businessYaml.replace('require_ci_for_merge: false', 'require_ci_for_merge: true') }), repoPolicy })
  expect(resolveVerificationRequirement(locked, 'master', ['docs/a.md']).isDocOnlyExempt).toBe(false)
  expect(evaluatePolicyDecision(doc, { trigger: 'issue.opened', actorLogin: 'user', burstCountIn10m: 12 }).verdict).toBe('quarantine')
})

it('protects custom paths at both G0 entry points', () => {
  const effectivePolicy = compilePolicy(target)
  const protectedPolicyPaths = ['governance/infra.yml', 'rules/biz.yaml']
  for (const path of protectedPolicyPaths) {
    expect(evaluateMonotonicToolGuard({ effectivePolicy, protectedPolicyPaths, toolName: 'edit', arguments: { path } }).allowed).toBe(false)
    const decision = evaluatePolicyDecision(effectivePolicy, { trigger: 'command.mention', actorLogin: 'author',
      protectedPolicyPaths, toolName: 'edit', toolArguments: { path } })
    expect(decision.gateChain).toContainEqual(expect.objectContaining({ gate: 'G0_TOOL_GUARD', passed: false }))
  }
})

it.each(['repo', 'branch', 'sigs_dir', 'org_info_path'])('discards stale SIG data on %s change, including after restart and rollback', field => {
  const stateStore = new InMemoryPolicyStateStore()
  const yamlText = 'version: 2\nbusiness: {review: {max_files: 17}}'
  const initialSigRosterBundle = { sourceRepo: 'cann/community', sourceBranch: 'master', sigsDir: 'CANN/sigs',
    orgInfoPath: 'CANN/org-info.yaml', rosterCommitSha: 'old', orgMaintainers: ['old'], sigs: [] }
  const core = new PolicyEngineCore({ defaultRepoKey: repoKey, stateStore, initialSigRosterBundle,
    orgBaseline: compile({ businessYaml: 'default_roster: {enabled: true}' }) })
  core.importRepoYaml({ yamlText })
  const businessYaml = field === 'repo'
    ? 'allowed_roster_repos: [demo/community]\ndefault_roster: {repo: demo/community, enabled: true}'
    : 'default_roster: {enabled: true, ' + field + ': next}'
  const orgBaseline = compile({ businessYaml })
  const reopen = () => new PolicyEngineCore({ defaultRepoKey: repoKey, orgBaseline, stateStore })
  const original = stateStore.getLatestSnapshot(repoKey)?.baseline
  expect(original?.sig).toEqual(initialSigRosterBundle)
  const restarted = reopen()
  expect(restarted.getRepoYaml()).toBe(yamlText)
  expect(restarted.getCompiled().business.review.maxFiles).toBe(17)
  expect(restarted.getCompiled().admission.sigRoster).toBeUndefined()
  expect(stateStore.getLatestSnapshot(repoKey)?.baseline?.sig).toBeUndefined()
  expect(stateStore.getLatestSnapshot(repoKey)?.baseline?.yaml).toBe(yamlText)
  const rollback = core.captureCommunityRollback()
  core.commitOrgBaseline(core.previewOrgBaseline(orgBaseline))
  expect(stateStore.getLatestSnapshot(repoKey)?.baseline?.sig).toBeUndefined()
  expect(reopen().getRepoYaml()).toBe(yamlText)
  rollback()
  expect(stateStore.getLatestSnapshot(repoKey)?.baseline).toEqual(original)
})

it('keeps the inherited roster through service-first migration only', () => {
  const combinedYaml = 'defaults: {service: {rbac: {community_roster: {enabled: true, branch: stable}}}}'
  expect(compile({ combinedYaml, serviceYaml }).defaults?.service?.rbac?.community_roster).toMatchObject({ branch: 'stable' })
  expect(compile({ combinedYaml, serviceYaml, businessYaml }).defaults?.service?.rbac?.community_roster).toBeUndefined()
  expect(compile({ combinedYaml, businessYaml }).defaults?.service?.rbac?.community_roster).toBeUndefined()
})

it.each(['sigs_dir', 'org_info_path'])('rejects unsafe default_roster.%s during parsing', field => {
  for (const value of ['../sigs', '/tmp/sigs', 'https://host/sigs', 'org/repo:dir', 'dir@main']) {
    const yaml = 'default_roster: {' + field + ': "' + value + '"}'
    expect(() => parseCommunityBusinessPolicyYaml(yaml)).toThrow()
    expect(() => parseCommunityPolicyYaml(yaml)).toThrow()
  }
})

it.each(['sigsDir', 'orgInfoPath'] as const)('drops historical grants without %s proof but restores repository rules', field => {
  const stateStore = new InMemoryPolicyStateStore()
  const options = { defaultRepoKey: repoKey, stateStore, orgBaseline: compile({ businessYaml: 'default_roster: {enabled: true}' }) }
  const yamlText = 'version: 2\nbusiness: {review: {max_files: 17}}'
  const sig = { sourceRepo: 'cann/community', sourceBranch: 'master', sigsDir: 'CANN/sigs',
    orgInfoPath: 'CANN/org-info.yaml', rosterCommitSha: 'old', orgMaintainers: [],
    sigs: [parseSigInfoYaml('maintainers: [old]\nrepositories: [{repo: [cann/doc]}]', 'sig-doc')] }
  const core = new PolicyEngineCore({ ...options, initialSigRosterBundle: sig })
  core.importRepoYaml({ yamlText })
  const actor = { login: 'old', isHuman: true }
  expect(core.resolveActorRole(actor).role).toBe('maintainer')
  const record = stateStore.getLatestSnapshot(repoKey)!
  stateStore.saveSnapshot({ ...record, baseline: { ...record.baseline!, sig: { ...sig, [field]: undefined } } })
  const restored = new PolicyEngineCore(options)
  expect(restored.resolveActorRole(actor).role).toBe('contributor')
  expect(restored.getRepoYaml()).toBe(yamlText)
  expect(restored.getCompiled().admission.sigRoster).toBeUndefined()
  expect(stateStore.getLatestSnapshot(repoKey)?.baseline?.sig).toBeUndefined()
})
