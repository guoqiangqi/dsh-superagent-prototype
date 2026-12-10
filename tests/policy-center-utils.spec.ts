import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import {
  computeLineDiff,
  extractDraftPreview,
  mergeCommunityYamlFromForm,
  resolveGroupProvenance,
  type CommunityFormState,
} from '../src/client/policy-center-utils.ts'

const baseForm: CommunityFormState = {
  communityName: 'cann-community',
  allowedRepos: 'cann/community',
  lockedAdmins: 'admin1',
  maxEgressMode: 'draft',
  maxBurst: '20',
  enforceRequireCiForMerge: false,
  enforceGuardEnabled: true,
  defGuardEnabled: true,
  defGuardBurst: '10',
  defGuardRoster: 'either',
  defMaxPending: '5',
  defScenarios: { pr_incremental_review: 'draft' },
  defDedupEnabled: true,
  defDedupThreshold: '0.78',
  defIssueCheckEnabled: true,
  defPrCheckEnabled: true,
  defVerifyEnabled: true,
  defVerifyValidity: true,
  defVerifyAttribution: false,
  defTriageEnabled: true,
  defWfRoster: 'maintainers',
  defWfPrByPath: true,
  defWfFallbackRoot: true,
  defWfRequireCi: true,
  defRevEnabled: true,
  defRevRoster: 'owners',
  defRevMaxFiles: '40',
  defCiEnabled: true,
  defStaleEnabled: false,
  defStaleDays: '60',
  defStaleCloseDays: '14',
}

describe('policy-center-utils', () => {
  it('merges community-policy.yaml losslessly while preserving custom keys, comments, and separate require_ci_for_merge floors/defaults', () => {
    const existing = [
      '# Custom community header comment',
      'version: 2',
      'kind: CommunityPolicy',
      'community_name: old-name',
      'locked_floors:',
      '  floor_plugins:',
      '    - intake-guard',
      '    - custom-security-scanner',
      '  require_ci_for_merge: true',
      'defaults:',
      '  service:',
      '    egress:',
      '      attention:',
      '        max_pending_per_maintainer: 5',
      '        module_fallbacks:',
      '          "*":',
      '            - fallback-maint',
      '  business:',
      '    pr_check:',
      '      enabled: true',
      '      require_dco: true',
      '',
    ].join('\n')

    const merged = mergeCommunityYamlFromForm(existing, baseForm)
    expect(merged).toContain('# Custom community header comment')
    const parsed = parseYaml(merged) as Record<string, any>
    expect(parsed.community_name).toBe('cann-community')
    expect(parsed.locked_floors.floor_plugins).toEqual(['intake-guard', 'custom-security-scanner'])
    expect(parsed.locked_floors.require_ci_for_merge).toBe(false)
    expect(parsed.defaults.business.workflow.require_ci_for_merge).toBe(true)
    expect(parsed.defaults.service.egress.attention.module_fallbacks).toEqual({ '*': ['fallback-maint'] })
    expect(parsed.defaults.business.pr_check.require_dco).toBe(true)
  })

  it('recognizes repo YAML overrides even when clamped by L-Org and aggregates multi-field provenance accurately', () => {
    const clampedRes = resolveGroupProvenance(
      ['service.ingress.guard.burst_limit_per_10m'],
      [{
        field: 'service.ingress.guard.burst_limit_per_10m',
        module: 'guard',
        effective: 20,
        inherited: 20,
        override: 50,
        origin: 'l-org',
        clamped: true,
      }],
      { 'service.ingress.guard.burst_limit_per_10m': 'l-org' },
    )
    expect(clampedRes.hasRepoYamlConfig).toBe(true)
    expect(clampedRes.clamped).toBe(true)
    expect(clampedRes.clampedHint).toContain('50')
    expect(clampedRes.clampedHint).toContain('20')

    const multiFieldRes = resolveGroupProvenance(
      ['business.review.enabled', 'business.review.max_files'],
      [
        { field: 'business.review.enabled', module: 'review', effective: true, inherited: true, origin: 'l-org', clamped: false },
        { field: 'business.review.max_files', module: 'review', effective: 20, inherited: 50, override: 20, origin: 'l-repo-yaml', clamped: false },
      ],
      { 'business.review.enabled': 'l-org', 'business.review.max_files': 'l-repo-yaml' },
    )
    expect(multiFieldRes.hasRepoYamlConfig).toBe(true)
    expect(multiFieldRes.origin).toBe('l-repo-yaml')
  })

  it('computes concise YAML line diffs and clean draft previews with line comment counts', () => {
    expect(computeLineDiff('a: 1\nb: 2', 'a: 1\nb: 2')).toEqual([])
    const diff = computeLineDiff('a: 1\nb: 2\nc: 3', 'a: 1\nb: 9\nc: 3')
    expect(diff.some(d => d.kind === 'del' && d.text === 'b: 2')).toBe(true)
    expect(diff.some(d => d.kind === 'add' && d.text === 'b: 9')).toBe(true)

    const preview = extractDraftPreview({
      kind: 'post_comment',
      payload: {
        op: 'publishReview',
        targetNumber: 9,
        isPull: true,
        post: {
          event: 'REQUEST_CHANGES',
          body: '<!-- dsh-superagent-review:head=abc -->\n> This is by an automated agent, not a human.\n请修正空指针边界检查。',
          comments: [{ path: 'src/a.ts', line: 12, body: 'missing null guard' }],
        },
      },
    })
    expect(preview.targetLabel).toBe('PR #9')
    expect(preview.opLabel).toContain('1 条行级意见')
    expect(preview.bodyPreview).toBe('请修正空指针边界检查。')
  })

  it('expands hand-written non-empty inline flow mappings into valid block YAML without losing keys', () => {
    const inlineYaml = [
      'version: 2',
      'kind: CommunityPolicy',
      'community_name: inline-community',
      'locked_floors: { max_egress_mode: draft, custom_floor_flag: keep_me }',
      'defaults:',
      '  service:',
      '    egress:',
      '      scenarios: { pr_incremental_review: draft, custom_unmodeled_key: shadow }',
      '',
    ].join('\n')

    const form = {
      ...baseForm,
      communityName: 'inline-community',
      maxEgressMode: 'draft' as const,
      enforceRequireCiForMerge: true,
      defScenarios: { ...baseForm.defScenarios, pr_incremental_review: 'auto' as const, issue_auto_response: 'draft' as const },
    }

    const merged = mergeCommunityYamlFromForm(inlineYaml, form)
    const parsed = parseYaml(merged) as any
    expect(parsed.locked_floors.max_egress_mode).toBe('draft')
    expect(parsed.locked_floors.custom_floor_flag).toBe('keep_me')
    expect(parsed.locked_floors.require_ci_for_merge).toBe(true)
    expect(parsed.defaults.service.egress.scenarios.pr_incremental_review).toBe('auto')
    expect(parsed.defaults.service.egress.scenarios.issue_auto_response).toBe('draft')
    expect(parsed.defaults.service.egress.scenarios.custom_unmodeled_key).toBe('shadow')
  })

  it('keeps browser client bundle free of non-platform external requires (no require("yaml"))', () => {
    const src = readFileSync(join(process.cwd(), 'src/client/policy-center-utils.ts'), 'utf8')
    expect(src).not.toMatch(/from\s+['"]yaml['"]/)
  })
})
