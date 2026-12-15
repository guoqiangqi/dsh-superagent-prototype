import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  compilePolicy, computePolicyFieldComparisons, createCordisPolicyEngineService, InMemoryPolicyStateStore,
  parseCommunityPolicyYaml, parsePolicyYaml,
} from '../../policy-engine/src/index.ts'
import {
  buildCapabilitiesForRole, CommunityMcpGatewayService, createSaPolicyEngineBridgeGatewayHost,
  GitcodeIdentityResolver, InMemoryAtomGitForge, McpProtocolDispatcher, type PolicyHierarchyInspectionView,
} from '../src/index.ts'

function fixture(mode: 'current' | 'stale' | 'peer' | 'legacy' = 'current') {
  const repoKey = 'org/sample'
  const org = parseCommunityPolicyYaml(`version: 2
allowed_roster_repos: [internal/roster]
locked_floors:
  max_egress_mode: draft
  locked_admins: [private-admin]
defaults:
  service:
    egress:
      scenarios:
        issue_auto_response: off`)
  const rawYaml = `version: 2
service:
  rbac:
    maintainers: [private-maintainer]
  egress:
    scenarios:
      issue_auto_response: auto`
  const compiled = compilePolicy({ repoKey, targetBranch: 'master', baselineCommitSha: 'base',
    orgBaseline: org, repoPolicy: parsePolicyYaml(rawYaml) })
  const fieldComparisons = computePolicyFieldComparisons(compiled, org, { maxEgressScenarios: { issue_auto_response: 'auto' } })
  const stateStore = new InMemoryPolicyStateStore()
  const service = createCordisPolicyEngineService({ defaultRepoKey: repoKey, defaultBranch: 'master', stateStore, orgBaseline: org })
  const forge = new InMemoryAtomGitForge(repoKey)
  const reads: string[] = []
  const host = createSaPolicyEngineBridgeGatewayHost({
    getRepository: () => repoKey, getPrimarySource: () => 'gitcode', getForge: () => forge,
    policyEngine: {
      stateStore, service, getCompiled: () => compiled,
      effectiveView: (_login, targetRepoKey) => {
        reads.push(targetRepoKey ?? '')
        return {
          repoKey: mode === 'peer' ? 'org/peer' : repoKey, effectiveYaml: rawYaml,
          repoPolicy: { found: true, branch: 'master', commitSha: 'base', rawYaml },
          ...(mode === 'legacy' ? {} : { fieldComparisons, snapshot: { ...compiled.snapshot,
            snapshotId: mode === 'stale' ? 'old' : compiled.snapshot.snapshotId } }),
        }
      },
      listDrafts: () => [], isTicketTakenOver: () => false,
      startTakeover: () => { throw new Error('unexpected takeover') },
      resumeTakeover: () => { throw new Error('unexpected takeover') },
    },
  })
  const auth = new GitcodeIdentityResolver({ repository: repoKey })
  auth.resolveIdentity = async user => {
    const role = user === 'maintainer' || user === 'committer' ? user : 'contributor'
    return {
      login: user!, displayName: user!, role, repository: repoKey, platform: 'gitcode', authMode: 'demo_persona',
      isAdmin: user === 'admin', capabilities: buildCapabilitiesForRole(role, user === 'candidate'),
    }
  }
  const rpc = new McpProtocolDispatcher(new CommunityMcpGatewayService({ host, auth }))
  async function inspect(user: string) {
    const response = await rpc.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'community_inspect_policy', arguments: {} } }, user)
    assert.ok(response?.result, JSON.stringify(response?.error))
    return (response.result as { structuredContent: PolicyHierarchyInspectionView }).structuredContent
  }
  return { inspect, reads, compiled, fieldComparisons, host }
}

test('MCP shows the current target snapshot, origin, clamp and per-scenario organization defaults', async () => {
  const { inspect, reads, compiled, fieldComparisons } = fixture()
  for (const user of ['maintainer', 'committer']) {
    const view = await inspect(user)
    assert.deepEqual(view.provenance, compiled.provenance)
    assert.deepEqual(view.fieldComparisons, fieldComparisons)
    const comparison = view.fieldComparisons?.find(row => row.field === 'service.egress.scenarios.issue_auto_response')
    assert.equal(comparison?.origin, 'l-org')
    assert.equal(comparison?.clamped, true)
    assert.equal(comparison?.effective, 'draft')
    assert.equal(view.lOrgBaseline.defaultScenarioModes?.issue_auto_response, 'off')
    assert.equal(view.lOrgBaseline.defaultScenarioModes?.issue_missing_info, 'shadow')
    assert.equal(view.lOrgBaseline.defaultScenarioMode, undefined)
    assert.doesNotMatch(JSON.stringify(view), /SA-COMP-/)
  }
  assert.deepEqual(reads, ['org/sample', 'org/sample'])
})

test('MCP does not read or disclose private policy settings for contributors, observers or admin-only identities', async () => {
  const { inspect, reads } = fixture()
  for (const user of ['contributor', 'candidate', 'admin']) {
    const view = await inspect(user)
    assert.ok(view.snapshot.snapshotId)
    assert.equal(view.currentRepoPolicyYaml, '')
    assert.doesNotMatch(JSON.stringify(view), /private-admin|private-maintainer|internal\/roster|fieldComparisons|provenance|moduleFallbacks|trustedBots|issue_auto_response/)
  }
  assert.deepEqual(reads, [])
})

test('MCP never invents comparisons for a missing, stale or foreign policy snapshot', async () => {
  for (const mode of ['stale', 'peer', 'legacy'] as const) {
    const { inspect, compiled } = fixture(mode)
    const view = await inspect('maintainer')
    assert.deepEqual(view.provenance, compiled.provenance)
    assert.equal(view.fieldComparisons, undefined)
    if (mode !== 'legacy') assert.equal(view.currentRepoPolicyYaml, '')
  }
})

test('MCP retains a single default only for a known uniform organization baseline', async () => {
  const { inspect, host } = fixture('legacy')
  const org = host.getOrgBaseline!()
  const modes = Object.fromEntries(Object.keys(org.defaultScenarioModes).map(id => [id, 'off'])) as typeof org.defaultScenarioModes
  host.getOrgBaseline = () => ({ ...org, defaultScenarioModes: modes, defaultService: undefined })
  const uniform = await inspect('committer')
  assert.equal(uniform.lOrgBaseline.defaultScenarioMode, 'off')
  assert.deepEqual(uniform.lOrgBaseline.defaultScenarioModes, modes)
  delete host.getOrgBaseline
  const unknown = await inspect('committer')
  assert.equal(unknown.lOrgBaseline.defaultScenarioMode, undefined)
  assert.equal(unknown.lOrgBaseline.defaultScenarioModes, undefined)
  assert.equal(unknown.lOrgBaseline.defaultMaxPendingPerMaintainer, undefined)
})
