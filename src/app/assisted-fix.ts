/** Explicit issue mandate to a verified draft PR on a dedicated bot branch. */
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isSafeRepoRelativePath, reviewEgress } from '@community-workflows/policy-engine'
import type { Forge } from '../hosting/forge.ts'
import type { PolicyEngineBridge } from './policy-engine-bridge.ts'
import { runIsolatedSandbox } from './isolated-sandbox.ts'

type Repo = { source: 'github' | 'gitcode'; repository: string }
type Target = Repo & { issue: number; path: string; actor: string; acceptance: string; triggerId: string }
type Request = Target & { ticketId: string; baseRef: string; baseSha: string; targetRef: string }
type Draft = { number: number; headSha: string }
type Receipt = Draft & { ticketId: string; contentSha256: string; baseSha: string }

/** Trusted host only. Compare-and-create a bot ref, never update a user branch or publish from the runner. */
export interface AssistedFixHost {
  plan(repo: Repo): { allowedPaths: readonly string[]; generate: readonly string[]; verify: readonly string[] }
  tip(repo: Repo, baseRef: string, signal: AbortSignal): Promise<string>
  /** Must return the same PR for the same ticket, including after a lost acknowledgement. */
  createDraft(request: Readonly<Request & { content: string; contentSha256: string; draft: true }>, signal: AbortSignal): Promise<Draft>
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const validText = (s: unknown): s is string => typeof s === 'string' && !!s.trim() &&
  !s.includes('\0') && Buffer.byteLength(s) <= 96 * 1024
function ensure(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error('ASSISTED_FIX_' + code)
}

/** Keep mandates and verified digests in SQLite. Raw source stays in the disposable workspace. */
export class AssistedFixLedger {
  constructor(private readonly db: DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS assisted_fix_candidates (' +
      'ticket TEXT PRIMARY KEY, source TEXT NOT NULL, repo TEXT NOT NULL, issue INTEGER NOT NULL, ' +
      'pr INTEGER NOT NULL, mandate TEXT NOT NULL, receipt TEXT NOT NULL, UNIQUE(source, repo, pr))')
  }
  get(ticketId: string): Receipt | undefined {
    const row = this.db.prepare('SELECT receipt FROM assisted_fix_candidates WHERE ticket=?').get(ticketId)
    return row && JSON.parse(String(row.receipt)) as Receipt
  }
  bindings(source: string, repo: string) {
    return this.db.prepare('SELECT issue, pr, ticket FROM assisted_fix_candidates WHERE source=? AND repo=? ORDER BY rowid DESC LIMIT 500')
      .all(source, repo) as Array<{ issue: number; pr: number; ticket: string }>
  }
  record(request: Request, receipt: Receipt) {
    this.db.prepare('INSERT INTO assisted_fix_candidates VALUES (?,?,?,?,?,?,?)').run(
      request.ticketId, request.source, request.repository, request.issue, receipt.number,
      JSON.stringify(request), JSON.stringify(receipt))
  }
}

export async function proposeAssistedFix(policy: PolicyEngineBridge, host: AssistedFixHost, forge: Forge, target: Target) {
  const { actor, source, repository, issue, path, acceptance, triggerId } = target
  const repo = { source, repository }
  const authorize = () => {
    const role = policy.resolveActorRole({ login: actor, isHuman: true }, repository)
    const compiled = policy.getCompiled(repository)
    ensure(policy.assistedFixHost() === host && (role.role === 'admin' || role.isMaintainer || role.isCommitter)
      && !compiled.service.ingress.guard.blockedAuthors.some(user => user.toLowerCase() === actor.toLowerCase())
      && policy.authorizeAction({ actor: { login: actor, isHuman: true }, action: 'issue.code',
        changedPaths: [path], mandateStrength: 'explicit' }, { repoKey: repository, targetSource: source,
        targetRepo: repository, targetKind: 'issue', targetNumber: issue }).allowed, 'DENIED')
    return compiled
  }
  ensure(forge.source === source && forge.repository === repository && Number.isSafeInteger(issue) && issue > 0
    && triggerId && actor && acceptance.trim() && acceptance.length <= 500 && isSafeRepoRelativePath(path)
    && path.split('/').every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part)), 'TARGET')
  ensure(!policy.isAmbiguousRepository(repository), 'AMBIGUOUS_PLATFORM')
  const snapshot = authorize().snapshot
  const id = digest(JSON.stringify([source, repository, issue, triggerId, actor, path, acceptance]))
  const ticketId = ['community', source, 'issue', issue, 'assisted', id].join(':')
  const ledger = policy.stateStore.assistedFixes
  const previous = ledger.get(ticketId)
  if (previous) return previous
  const plan = host.plan(repo)
  ensure(plan.allowedPaths.includes(path) && plan.generate.length && plan.verify.length, 'PATH')
  const signal = AbortSignal.timeout(90_000)
  const baseRef = snapshot.targetBranch
  const baseSha = await host.tip(repo, baseRef, signal)
  ensure(/^[a-f0-9]{40}$/.test(baseSha), 'BASE')
  const targetRef = 'refs/heads/agent/assisted-' + source + '-' + issue
  const request = { ...target, ticketId, baseRef, baseSha, targetRef }
  const checkLive = async () => {
    const item = await forge.load(issue, false, signal)
    ensure(item.number === issue && item.state === 'open' && !item.pullRequest && !item.head
      && !item.assignees.some(person => person.login !== actor && person.login !== forge.login), 'ISSUE_CHANGED')
    ensure(await forge.hasRepositoryWrite?.(actor, signal), 'REVOKED')
    ensure(!policy.isTicketOrTargetTakenOver(ticketId, issue, false, repository, source)
      && authorize().snapshot.snapshotId === snapshot.snapshotId, 'STALE')
    signal.throwIfAborted()
  }
  await checkLive()
  const before = await forge.readFile(path, baseSha, signal)
  ensure(validText(before), 'SOURCE')
  const lease = policy.acquireWriteLease({ ticketId, targetRef, expectedParentSha: baseSha, holderActor: actor, repoKey: repository, ttlMs: 120_000 })
  try {
    const saved = ledger.get(ticketId)
    if (saved) return saved
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'assisted-fix-'))
    let content: string
    try {
      const input = JSON.stringify({ path, acceptance })
      const execute = (argv: readonly string[]) => runIsolatedSandbox({ policy, workspaceRoot, mode: 'read-only',
        argv: [...argv], timeoutMs: 30_000, issueNumber: issue, signal, stdin: input })
      const file = join(workspaceRoot, 'source.txt')
      await writeFile(file, before, { mode: 0o600, flag: 'wx' })
      const baseline = await execute(plan.verify)
      ensure(baseline.status === 'completed' && baseline.exitCode === 1, 'NO_REPRODUCTION')
      const generated = await execute(plan.generate)
      ensure(generated.status === 'completed' && generated.exitCode === 0
        && validText(generated.stdout) && generated.stdout !== before, 'GENERATION')
      content = generated.stdout
      await writeFile(file, content, { mode: 0o600 })
      const checked = await execute(plan.verify)
      ensure(checked.status === 'completed' && checked.exitCode === 0, 'ACCEPTANCE')
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true })
    }
    ensure(await host.tip(repo, baseRef, signal) === baseSha, 'STALE_BASE')
    await checkLive()
    const current = policy.stateStore.getWriteLease(lease.leaseId)
    const decision = reviewEgress({
      actionId: id, ticketId, kind: 'push_branch',
      mandate: { actorLogin: actor, strength: 'explicit', allowedActions: ['propose_patch_only', 'write_protected_or_bot_branch'], pinnedSnapshot: snapshot },
      readSet: { createdUnderSnapshot: snapshot, targetBranch: baseRef, changedPaths: [path], pluginId: 'issue.assisted-fix',
        adoptedDecisions: [], sourceVisibility: 'public',
        writeLease: { leaseId: lease.leaseId, targetRef, expectedParentSha: baseSha, isExternalContributorFork: false } },
    }, {
      latestCompiled: policy.getCompiled(repository), circuitState: policy.service.getCircuitBreaker().snapshot(),
      ticketFrozenOrTakenOver: policy.isTicketOrTargetTakenOver(ticketId, issue, false, repository, source),
      writeLeaseStillValid: !!current && !current.revoked && current.ticketId === ticketId && current.expectedParentSha === baseSha
        && current.targetRef === targetRef && current.holderActor === actor && current.repoKey === repository && Date.parse(current.expiresAt) > Date.now(),
      allAdoptedDecisionsCurrent: true, liveActorPermission: { stillAuthorized: true, checkedAt: new Date().toISOString(), freshnessTtlMs: 0 },
      targetAudience: 'public_thread', maintainerPendingCounts: {},
    })
    ensure(decision.verdict === 'send_auto', 'EGRESS')
    const contentSha256 = digest(content)
    const { number, headSha } = await host.createDraft({ ...request, content, contentSha256, draft: true }, signal)
    ensure(Number.isSafeInteger(number) && number > 0 && /^[a-f0-9]{40}$/.test(headSha), 'DRAFT')
    const pr = await forge.load(number, true, signal)
    const commit = await forge.readCommit?.(headSha, signal)
    const files = await forge.changedPaths(number, signal)
    ensure(pr.number === number && pr.draft === true && pr.state === 'open' && pr.headRepo === repository
      && pr.head?.sha === headSha && pr.baseSha === baseSha && pr.baseRef === baseRef && commit?.sha === headSha
      && commit.parents.length === 1 && commit.parents[0] === baseSha && files.length === 1 && files[0] === path
      && await forge.readFile(path, headSha, signal) === content, 'READBACK')
    const receipt = { ticketId, number, baseSha, headSha, contentSha256 }
    ledger.record(request, receipt)
    return receipt
  } finally {
    policy.revokeWriteLease(lease.leaseId)
  }
}
