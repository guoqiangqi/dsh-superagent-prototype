import type { CommunityPolicyScope } from '@community-workflows/policy-engine'

export type CommunitySources = Partial<Record<CommunityPolicyScope, CommunitySource>>
export type CommunitySyncResult = { ok: boolean; error?: string }
export type CommunitySync = CommunitySyncResult & Partial<Record<CommunityPolicyScope, CommunitySyncResult>>

export interface CommunitySource {
  repo?: string
  branch?: string
  path: string
  sourceKind: 'git' | 'imported' | 'builtin'
  syncedAt?: string
  lastApplied?: { repo: string; branch?: string; path: string }
  error?: string
}

/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */
import type { PromptVersion } from './app/prompts.ts'
import type { SettingsVersion } from './app/store.ts'
import type { AssessmentSnapshot } from './plugins/issue-check/decide.ts'
import type { SettingsSave } from './policy.ts'
import type { Retry } from './plugins/github-watch/github.ts'

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

/** One pull request's review, as the Execution page reads it. */
export interface ReviewStatus {
  number: number
  head: string
  at: string
  state: 'running' | 'posted' | 'failed' | 'waiting' | 'skipped'
  agents: { id: string; name: string; status: 'running' | 'posted' | 'skipped' | 'failed'; reason?: string }[]
}

export const KV = {
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Settings: current revision, per-block revision, and saved settings snapshots (including the current one). */
  settings: { revision: record<number>('settings-revision'),
    block: family<number, [block: SettingsSave]>('settings-block-revision:'),
    version: family<SettingsVersion, [revision: number]>('settings-version:') },
  /** Prompts: current revision and saved prompt versions. */
  prompts: { revision: record<number>('prompt-revision'), version: family<PromptVersion, [revision: number]>('prompt-version:'),
    /** The built-in text of a prompt part an override was edited from, by its `base`, which shows what an upgrade changed. */
    builtIn: family<string, [base: string]>('prompt-built-in:') },
  /** Runtime: the main Session's ID. */
  runtime: { masterId: record<string>('master-id') },
  /** Sessions: prompt revisions each Session has worked under, ordered oldest first; the last entry (`.at(-1)`) is its active revision. */
  sessions: { prompts: family<number[], [session: string]>('session-prompts:') },
  /** Schema 11 migration: legacy main-Session queues imported into the effect table. */
  queues: { relays: record<{ id: string; text: string }[]>('relay-queue'), unsubscribed: record<string[]>('subscription-results'),
    prompts: record<number | null>('prompt-notification'), settings: record<number | null>('settings-notification') },
  /** Per-Source resolved display names mapping a named ID (such as a Feishu chat ID) to its display name. */
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  /**
   * GitHub Source: notification cursor and pending retries; per-Issue/PR read cursor shared by notification and polled reads;
   * per-stream cursor, start times by kind, and ETag; default-branch CI state; and per-PR CI fingerprint and revision (`revision`
   * counts reported CI changes so each produces a distinct Trigger ID).
   */
  github: { since: record<string>('github-since'), retries: record<Record<string, Retry>>('github-retry'),
    cursor: family<string, [number: number]>('github-cursor:'),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>('github-stream:'),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>('github-branch-ci'),
    ci: family<{ fingerprint: string; revision: number }, [number: number]>('github-ci:'),
    /** An origin issue already closed because the pull request the ticket opened has merged. */
    settled: family<number, [number: string]>('github-issue-settled:') },
  /** Triage: the owner already chosen for an issue or pull request, and the head last reviewed. */
  workflow: { owner: family<{ login: string; sha?: string }, [number: string]>('workflow-owner:') },
  /**
   * GitCode Source: poll cursor, per-issue read cursor, the owner already chosen, and the latest issue-check result.
   * These stay off the GitHub keys so issue 12 on one host is not issue 12 on the other.
   */
  gitcode: { since: record<string>('gitcode-since'),
    /** One verified, expiring Twin Studio rehearsal. Never supplied by an issue body. */
    twinFunnel: record<unknown>('twin-issue-funnel'),
    cursor: family<string, [number: string]>('gitcode-cursor:'),
    stream: family<{ since: string; started: Record<string, string> }, [stream: string]>('gitcode-stream:'),
    owner: family<{ login: string; sha?: string }, [number: string]>('gitcode-owner:'),
    check: family<{ fingerprint: string; passed: boolean; status: string; snapshot?: AssessmentSnapshot }, [number: string]>('gitcode-check:'),
    /** The issue-check progress relay already sent for one GitCode issue. */
    checkRelay: family<string, [number: string]>('gitcode-check-relay:'),
    /** Pre-intake duplicate/relation decision for one GitCode issue or PR. */
    dedup: family<{ fingerprint: string; verdict: string; blocked: boolean; closed?: boolean; target?: number; headSha?: string; relatedTargets?: number[] }, [target: string]>('gitcode-dedup:'),
    /** Pipeline status already reported for one pull request. The first observation is only a baseline. */
    ci: family<{ fingerprint: string; revision: number }, [number: string]>('gitcode-ci:'),
    /** Review state for one GitCode pull request. Separate from `review-status` so the same number on GitHub is a different pull request. */
    reviewStatus: family<ReviewStatus, [number: string]>('gitcode-review-status:'),
    reviewChat: family<{ id: string; head: string }, [number: string, agent: string]>('gitcode-review-chat:'),
    reviewLimit: family<{ number: number }, [number: string]>('gitcode-review-limit:'),
    reviewReported: family<{ report?: string; summary?: string }, [number: string]>('gitcode-review-reported:'),
    /** A maintainer confirmation on a GitCode pull request. Separate from the GitHub merge record of the same number. */
    merge: family<{ number: number; at: string }, [number: string]>('gitcode-merge:'),
    mergeAsk: family<{ number: number; at: string }, [number: string]>('gitcode-merge-ask:'),
    /** An origin issue already closed because the pull request the ticket opened has merged. */
    settled: family<number, [number: string]>('gitcode-issue-settled:') },
  /** Issue confirmation asks already posted: one before accept, keyed by the trigger, and one before implementation, keyed by the ticket. */
  review: { confirm: family<{ number: number }, [ticketId: string]>('review-confirm:'),
    /** The implement-hold relay already given to the main Session for one ticket. */
    held: family<string, [ticketId: string]>('implement-hold:'),
    /** The worker is up and may talk and inspect, and must not change code until development is authorized. */
    waiting: family<true, [ticketId: string]>('development-held:'),
    accept: family<{ number: number }, [triggerId: string]>('policy-accept:'),
    /** One note that automated review has reached its round cap and a maintainer should merge or close. */
    limit: family<{ number: number }, [number: string]>('review-limit:'),
    /** The Claude Code session resumed for later reviews of one agent on one pull request. */
    chat: family<{ id: string; head: string }, [number: string, agent: string]>('review-chat:'),
    /** The review the Execution page shows for one pull request: running, posted, failed, waiting on a maintainer, or skipped. */
    status: family<ReviewStatus, [number: string]>('review-status:'),
    /** Progress relay ids already given to the main Session for one pull request. An identical id is not sent again. */
    reported: family<{ report?: string; summary?: string }, [number: string]>('review-reported:'),
    /** A maintainer confirmation on a pull request, new enough to allow that pull request to merge. */
    merge: family<{ number: number; at: string }, [number: string]>('merge-confirm:'),
    /** The ask already posted for the current ready report of a pull request. */
    mergeAsk: family<{ number: number; at: string }, [number: string]>('merge-ask:') },
  /** Issue check: the latest title-and-body result, the one maintainer notice posted after a pass, and the progress relay already sent. */
  issueCheck: { result: family<{ fingerprint: string; passed: boolean; status: string; snapshot?: AssessmentSnapshot }, [number: string]>('issue-check:'),
    notice: family<{ number: number }, [number: string]>('issue-check-notice:'),
    relay: family<string, [number: string]>('issue-check-relay:') },
  /** Intake-dedup: pre-check duplicate/relation result for GitHub issues and PRs. */
  dedup: { result: family<{ fingerprint: string; verdict: string; blocked: boolean; closed?: boolean; target?: number; headSha?: string; relatedTargets?: number[] }, [target: string]>('dedup:') },
  /** Feishu Source: known chats (`true` for direct messages); per-chat history cursor and active topics mapped from topic ID
   * to last-seen timestamp; and per-polled-thread seen message IDs and initialization flag.
   */
  feishu: { chats: record<Record<string, boolean>>('feishu-chats'), history: family<string, [chat: string]>('feishu-history:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'), initialized: family<boolean, [thread: string]>('thread-initialized:') },
  /** Policy Engine: authoritative source mode, community-level L-Org YAML, persisted panel overlay YAML, Gate ③ enforcement switch, feature flags, and optimistic revision counter. */
  policyEngine: {
    sourceMode: record<'sa-panel' | 'hybrid' | 'repo-strict'>('policy-engine-source-mode'),
    communityServiceYaml: record<string>('policy-engine-community-service-yaml'),
    communityBusinessYaml: record<string>('policy-engine-community-business-yaml'),
    communityServiceSource: record<CommunitySource>('policy-engine-community-service-source'),
    communityBusinessSource: record<CommunitySource>('policy-engine-community-business-source'),
    communitySource: record<CommunitySource>('policy-engine-community-source'),
    lastAppliedRepoPolicyPath: record<Record<string, string>>('policy-engine-last-applied-repo-policy-path'),
    repoYamlPaths: record<Record<string, string>>('policy-engine-repo-yaml-paths'),
    importedRepoYamls: record<Record<string, { yaml: string; importedAt: string; operatorLogin: string }>>('policy-engine-imported-repo-yamls'),
    communityYaml: record<string>('policy-engine-community-yaml'),
    repoPanelPatches: record<Record<string, Record<string, unknown>>>('policy-engine-repo-panel-patches'),
    panelOverlayYaml: record<string>('policy-engine-panel-overlay-yaml'),
    gate3Enforced: record<boolean>('policy-engine-gate3-enforced'),
    featureFlags: record<Partial<Record<string, boolean>>>('policy-engine-feature-flags'),
    revision: record<number>('policy-engine-revision'),
  },
}

export const communityKeys = {
  combined: { yaml: KV.policyEngine.communityYaml, source: KV.policyEngine.communitySource },
  service: { yaml: KV.policyEngine.communityServiceYaml, source: KV.policyEngine.communityServiceSource },
  business: { yaml: KV.policyEngine.communityBusinessYaml, source: KV.policyEngine.communityBusinessSource },
}
export const communityScopes = ['combined', 'service', 'business'] as const
