/**
 * Turnkey Thursday Demo Scenario Host (`createThursdayDemoHost`).
 *
 * Runs the REAL `@community-workflows/policy-engine` (`compilePolicy`, `PolicyGovernanceHub`,
 * `PolicyGatedForge`, `cann/community` SIG roster, `candidate_committers`) AND invokes the REAL
 * `dsh-contributor-trust-gate` (v0.3.0) & `dsh-maintainer-triage` (v0.6.1) engines against
 * authentic `cann/ops-nn` and `cann/catlass` datasets!
 *
 * Covers the complete 4-act Thursday Demo storyline:
 * 1. Flood & Anti-Spam Short-Circuit: `shiguangke` & `KaranocaVe` 30 submissions in 1h condensed into 1 batch card (saving 28 CI/NPU runs);
 * 2. Root-Cause Consolidation & Anti-False-Merge: 5 `ForeachAdd` bf16 precision Issues grouped into `GT-2026-104`, while distinguishing an independent counterexample (`#10819`);
 * 3. Competing PR Selection & Candidate Committer Co-Review: PR `#18301` vs `#18305` for `ops-nn #10213`, pairing mentor `east_yang` with observation-period candidate `TaoAnqi` (`non_binding: true`);
 * 4. Held `Draft` Inbox & Contributor Zero-False-Rejection Experience: `PolicyGatedForge` holds `draft` replies for one-click in-place review & publish; cold-start newcomer `zhangyujia77` (`N/A` normal admission) runs pre-submit contract check, collision redirection, transparent waiting status, and local Coding Agent `@` CI fix.
 */
import { parse as parseYaml } from 'yaml'
import {
  compilePolicy,
  PolicyGatedForge,
  PolicyGovernanceHub,
  RepoPolicySchema,
  type SaForgeCommentLike,
  type SaForgeItemLike,
  type SaForgeLike,
  type SaForgeMergeLike,
  type SigRosterBundle,
} from '../../../policy-engine/src/index.ts'
import { CannProfileEnhancer } from '../enhancers/cann-profile-bridge.ts'
import type {
  ContributorWorkItemStatus,
  ContributorAppealRecord,
  MaintainerInboxCard,
  OutboundGovernanceReceipt,
} from '../types.ts'
import type {
  ConfirmedDecisionRecord,
  IndexedCommunityItem,
  McpGatewayHost,
  OpenGoalTicketSummary,
} from './sa-runtime-host.ts'

export const DEMO_REPO_POLICY_YAML = `# .community-workflow/policy.yaml (cann/ops-nn 试点基线 · 仅合入受保护主干 master 后生效)
version: 1

admission:
  owners_files:
    - OWNERS
    - MAINTAINERS
  community_roster:
    enabled: true
    repo: "cann/community"
    branch: "master"
    sigs_dir: "CANN/sigs"
    org_info_path: "CANN/org-info.yaml"
    strict_case_gitcode_id: true
  candidate_committers:
    - gitcode_id: TaoAnqi
      mentor: east_yang
      paths:
        - "ops/foreach/**"
        - "ops/conv/**"
        - "cmake/**"
        - "tests/ut/**"
      started_at: "2026-11-15"
      expires_at: "2027-02-15"
  trusted_bots:
    - cann-robot
    - atomgit-ci-bot

orchestration:
  plugins:
    intake-guard:
      enabled: true
      burst_limit_per_10m: 5
    pr-check:
      enabled: true
      require_linked_issue: true
      conflict_warning: true
  skills_and_specs:
    - id: operator-abi-spec
      kind: spec
      path: "docs/specs/operator-abi-v2.md"
      applies_to_paths: ["ops/**"]
      stages: ["P0", "P1", "P6", "P8"]
      enforcement: enforced
    - id: cann-issue-triage-skill
      kind: skill
      path: ".community-workflow/skills/issue-triage/SKILL.md"
      applies_to_paths: ["**"]
      stages: ["I0", "I1", "I2"]
      enforcement: advisory

verification:
  doc_only_exempt_globs:
    - "docs/**"
    - "**/*.md"
  rules:
    - id: core-operator-npu-gate
      target_branches: ["master", "main"]
      paths: ["ops/**", "runtime/**"]
      required_ci_jobs:
        - "build-linux-aarch64"
        - "ut-operator-smoke"
      required_hardware_labels:
        - "npu:A2"
      optional_ci_jobs:
        - "perf-benchmark-nightly"
      retroactive: false
    - id: build-script-security-gate
      target_branches: ["master", "main"]
      paths: ["cmake/**", "scripts/**"]
      required_ci_jobs:
        - "security-static-scan"
        - "cmake-install-exitcode-test"
      required_hardware_labels: []
      retroactive: true

egress:
  scenarios:
    issue_missing_info: draft
    issue_root_cause_dedup: shadow
    issue_auto_response: shadow
    pr_competing_selection: shadow
    pr_ci_diagnosis: draft
    pr_incremental_review: shadow
    reviewer_recommendation: shadow
    intake_coarse_screening: shadow
    stale_lifecycle: shadow
  attention:
    max_pending_per_maintainer: 5
    batch_digest_minutes: 30
    module_fallbacks:
      "ops/**":
        - Nice_try
        - qianzehong
      "*":
        - Nice_try
`

export const DEMO_SIG_ROSTER_BUNDLE: SigRosterBundle = Object.freeze({
  sourceRepo: 'cann/community',
  sourceBranch: 'master',
  rosterCommitSha: '7e4e8541c0e6cb06becd21b90fea2a825f1e4486',
  orgMaintainers: ['zhouhao176'],
  sigs: [
    {
      sigName: 'ops-nn',
      maintainers: ['east_yang', 'Nice_try'],
      committers: ['qianzehong', 'triwooder', 'yuantao_'],
      contributors: ['wangpengbo26', 'liangyuhua'],
      candidateCommitters: [
        {
          gitcodeId: 'TaoAnqi',
          mentor: 'east_yang',
          paths: ['ops/foreach/**', 'ops/conv/**', 'cmake/**', 'tests/ut/**'],
          startedAt: '2026-11-15',
          expiresAt: '2027-02-15',
          source: 'sig_roster' as const,
        },
      ],
      repositories: [
        {
          repos: ['cann/ops-nn'],
          paths: ['ops/foreach/**', 'cmake/**'],
          maintainers: ['east_yang', 'Nice_try'],
          committers: ['qianzehong'],
          contributors: ['wangpengbo26', 'liangyuhua'],
          candidateCommitters: [],
        },
      ],
    },
  ],
})

/** In-memory AtomGit Forge recording every post-Gate-③ platform write for deterministic inspection & testing. */
export class InMemoryAtomGitForge implements SaForgeLike {
  readonly source = 'gitcode' as const
  readonly hostLabel = 'GitCode' as const
  readonly repository: string
  readonly login = 'cann-superagent-bot'

  private readonly items = new Map<string, SaForgeItemLike>()
  private readonly threadComments = new Map<string, SaForgeCommentLike[]>()
  private commentSeq = 5000

  constructor(repository = 'cann/ops-nn') {
    this.repository = repository
  }

  private key(number: number, pull: boolean): string {
    return `${pull ? 'pr' : 'issue'}:${number}`
  }

  seedItem(number: number, pull: boolean, item: SaForgeItemLike, initialComments: readonly SaForgeCommentLike[] = []): void {
    const k = this.key(number, pull)
    this.items.set(k, { ...item, labels: [...item.labels], assignees: [...item.assignees] })
    this.threadComments.set(k, [...initialComments])
  }

  async load(number: number, pull: boolean): Promise<SaForgeItemLike> {
    const found = this.items.get(this.key(number, pull))
    if (!found) {
      return {
        number,
        title: `#${number}`,
        body: '',
        state: 'open',
        user: { login: 'contributor' },
        labels: [],
        assignees: [],
        pullRequest: pull,
      }
    }
    return found
  }

  async comments(number: number, pull: boolean): Promise<SaForgeCommentLike[]> {
    return [...(this.threadComments.get(this.key(number, pull)) ?? [])]
  }

  async changedPaths(number: number): Promise<string[]> {
    if (number === 18301) return ['cmake/scripts/install_ops.sh']
    if (number === 18305) return ['cmake/scripts/install_ops.sh', 'tests/ut/cmake/test_install_exit.py']
    if (number === 18312) return ['ops/foreach/foreach_add_bf16.cc', 'tests/ut/ops/foreach/test_foreach_add.cc']
    return this.items.has(this.key(number, true)) ? ['ops/conv/conv2d_kernel.cc'] : []
  }

  async maintainers(): Promise<string> {
    return 'east_yang\nNice_try\nqianzehong\n'
  }

  async comment(number: number, body: string, pull = false): Promise<void> {
    const k = this.key(number, pull)
    const list = this.threadComments.get(k) ?? []
    this.commentSeq += 1
    list.push({
      id: this.commentSeq,
      actor: this.login,
      text: body,
      at: new Date().toISOString(),
    })
    this.threadComments.set(k, list)
  }

  async updateComment(commentId: number | string, body: string, pull = false): Promise<void> {
    for (const [k, list] of this.threadComments.entries()) {
      if ((pull && !k.startsWith('pr:')) || (!pull && !k.startsWith('issue:'))) continue
      const idx = list.findIndex(c => String(c.id) === String(commentId))
      if (idx >= 0) {
        list[idx] = { ...list[idx]!, text: body, at: new Date().toISOString() }
        return
      }
    }
  }

  async addAssignee(number: number, login: string, pull: boolean): Promise<void> {
    const item = await this.load(number, pull)
    if (!item.assignees.some(a => a.login === login)) {
      item.assignees.push({ login })
    }
    this.items.set(this.key(number, pull), item)
  }

  async setLabels(number: number, add: string, remove: string, _signal?: AbortSignal, pull = false): Promise<void> {
    const item = await this.load(number, pull)
    const removeSet = new Set(remove.split(',').map(s => s.trim()).filter(Boolean))
    const next = item.labels.filter(l => !removeSet.has(l.name))
    for (const name of add.split(',').map(s => s.trim()).filter(Boolean)) {
      if (!next.some(l => l.name === name)) next.push({ name })
    }
    item.labels = next
    this.items.set(this.key(number, pull), item)
  }

  async closeIssue(number: number): Promise<void> {
    const item = await this.load(number, false)
    item.state = 'closed'
    this.items.set(this.key(number, false), item)
  }

  async closePull(number: number): Promise<void> {
    const item = await this.load(number, true)
    item.state = 'closed'
    this.items.set(this.key(number, true), item)
  }

  async merge(number: number, expectedHeadSha?: string): Promise<SaForgeMergeLike> {
    const item = await this.load(number, true)
    if (expectedHeadSha && item.head?.sha && item.head.sha !== expectedHeadSha) {
      return { merged: false, message: 'Head SHA mismatch' }
    }
    item.state = 'merged'
    this.items.set(this.key(number, true), item)
    return { merged: true, sha: item.head?.sha ?? 'merged_sha_01' }
  }

  async readFile(path: string): Promise<string | undefined> {
    if (path === '.community-workflow/policy.yaml') return DEMO_REPO_POLICY_YAML
    if (path === 'OWNERS') return 'approvers:\n  - east_yang\n  - Nice_try\n'
    if (path === 'cmake/OWNERS') return 'approvers:\n  - qianzehong\n'
    return undefined
  }

  async listDirectory(): Promise<[]> {
    return []
  }

  async loadOpenPull(number: number) {
    const item = await this.load(number, true)
    if (item.state !== 'open') return undefined
    return {
      number,
      title: item.title,
      body: item.body ?? '',
      head: item.head?.sha ?? 'sha_head',
      base: 'master',
      state: item.state,
    }
  }

  async pullFiles(): Promise<[]> {
    return []
  }

  async reviewHistory() {
    return { markers: [], history: '', discussion: [] }
  }

  async publishReview(number: number, headSha: string, post: any): Promise<number> {
    await this.comment(number, `<!-- dsh-superagent-review:${headSha} -->\n${String(post?.body ?? post ?? '')}`, true)
    return this.commentSeq
  }

  async prepareReviewWorktree(): Promise<string> {
    return '/tmp/demo-review-worktree'
  }
}

export async function createThursdayDemoHost(options?: {
  readonly enhancer?: CannProfileEnhancer
}): Promise<McpGatewayHost> {
  const repository = 'cann/ops-nn'
  const targetBranch = 'master'
  const enhancer = options?.enhancer ?? new CannProfileEnhancer()

  const demoOwnersFilesContent: Readonly<Record<string, string>> = Object.freeze({
    OWNERS: 'approvers:\n  - east_yang\n  - Nice_try\n',
    'cmake/OWNERS': 'approvers:\n  - qianzehong\n',
  })
  const parsedRepoPolicy = RepoPolicySchema.parse(parseYaml(DEMO_REPO_POLICY_YAML))
  const initialCompiled = compilePolicy({
    repoKey: `atomgit:${repository}`,
    targetBranch,
    baselineCommitSha: 'bb7c91c6a43e',
    sourceMode: 'repo-strict',
    repoPolicy: parsedRepoPolicy,
    ownersFilesContent: demoOwnersFilesContent,
    sigRosterBundle: DEMO_SIG_ROSTER_BUNDLE,
  })

  const hub = new PolicyGovernanceHub({ initialPolicy: initialCompiled })
  const rawForge = new InMemoryAtomGitForge(repository)
  const baseAuthorizedCollaborators = ['east_yang', 'Nice_try', 'qianzehong', 'zhouhao176', 'triwooder', 'yuantao_']
  const resolveAuthorizedCollaborators = (): ReadonlySet<string> => {
    const dynamicSet = new Set<string>(baseAuthorizedCollaborators)
    for (const owners of hub.currentPolicy().admission.ownersMap.values()) {
      for (const login of owners) {
        dynamicSet.add(login)
      }
    }
    return dynamicSet
  }

  const maintainerPendingCounts: Record<string, number> = {
    east_yang: 3,
    Nice_try: 1,
    qianzehong: 2,
  }

  let indexedItems: IndexedCommunityItem[] = []
  const resolveBoundTicketId = (explicitTicketId?: string, targetNumber?: number, isPull?: boolean): string | undefined => {
    if (explicitTicketId) return explicitTicketId
    if (targetNumber === undefined) return undefined
    const item = indexedItems.find(i => i.number === targetNumber && (isPull === undefined || (i.kind === 'pr') === isPull))
    if (item?.goalTicketId) return item.goalTicketId
    if ([10811, 10813, 10814, 10815, 10817, 18312].includes(targetNumber)) return 'GT-2026-104'
    if ([10213, 18301, 18305].includes(targetNumber)) return 'GT-2026-101'
    return undefined
  }

  const gatedForge = new PolicyGatedForge(rawForge, {
    getCompiledPolicy: () => hub.currentPolicy(),
    circuitBreaker: hub.circuitBreaker,
    verifyLiveActorPermission: (actorLogin) => ({
      stillAuthorized: actorLogin === rawForge.login || resolveAuthorizedCollaborators().has(actorLogin),
      checkedAt: new Date().toISOString(),
      freshnessTtlMs: 0,
    }),
    isTicketFrozenOrTakenOver: (ticketId, targetNumber, isPull) => {
      const boundId = resolveBoundTicketId(ticketId, targetNumber, isPull)
      return boundId ? hub.writeLeases.isTicketFrozen(boundId) : false
    },
    isWriteLeaseValid: (leaseId) => hub.writeLeases.isLeaseValid(leaseId),
    getMaintainerPendingCounts: () => maintainerPendingCounts,
    getAuthorizedRepoCollaborators: resolveAuthorizedCollaborators,
    getPolicyDiffsSinceSnapshot: (snapId) => hub.diffsSinceSnapshot(snapId),
    throwOnIntercept: false,
  })

  // Evaluate REAL CANN contributor trust & maintainer triage advisories once at initialization (never blocks boot on shadow errors)!
  const demoTriageRoster = {
    scope: {
      maintainers: ['east_yang', 'Nice_try'],
      committers: ['qianzehong'],
    },
    candidateCommitters: [
      {
        gitcode_id: 'TaoAnqi',
        mentor: 'east_yang',
        paths: ['ops/foreach/**', 'ops/conv/**', 'cmake/**', 'tests/ut/**'],
        started_at: '2026-11-15',
        expires_at: '2027-02-15',
        source: 'sig_roster' as const,
      },
    ],
    profiles: [
      {
        handle: 'qianzehong',
        display_name: '钱泽宏',
        role: 'committer',
        modules: ['cmake'],
        owned_paths: ['cmake/**'],
        open_issues_assigned: 6,
        open_prs_reviewing: 9,
        recent_2d_handled: 26,
        recent_7d_handled: 48,
        module_experience: { cmake: { handled_count: 32, last_active_days_ago: 1 } },
      },
      {
        handle: 'east_yang',
        display_name: 'East Yang',
        role: 'maintainer',
        modules: ['cmake', 'foreach'],
        owned_paths: ['cmake/**', 'ops/foreach/**'],
        open_issues_assigned: 2,
        open_prs_reviewing: 1,
        recent_2d_handled: 3,
        recent_7d_handled: 9,
        module_experience: { cmake: { handled_count: 21, last_active_days_ago: 2 } },
      },
      {
        handle: 'Nice_try',
        display_name: 'Nice Try',
        role: 'maintainer',
        modules: ['conv'],
        owned_paths: ['ops/conv/**'],
        open_issues_assigned: 1,
        open_prs_reviewing: 2,
        recent_2d_handled: 2,
        recent_7d_handled: 6,
        module_experience: { conv: { handled_count: 19, last_active_days_ago: 3 } },
      },
      {
        handle: 'TaoAnqi',
        display_name: '陶安琪',
        role: 'candidate_committer',
        modules: ['cmake', 'foreach'],
        recent_touched_paths: ['cmake/scripts/install_ops.sh'],
        open_issues_assigned: 0,
        open_prs_reviewing: 1,
        recent_2d_handled: 1,
        recent_7d_handled: 3,
        module_experience: { cmake: { handled_count: 7, last_active_days_ago: 2 } },
      },
    ],
    rosterCommitSha: DEMO_SIG_ROSTER_BUNDLE.rosterCommitSha,
  }

  const [shiguangkeTrust, newcomerTrust, prSelectionTriage] = await Promise.all([
    enhancer.evaluateContributor({
      platform: 'gitcode',
      repository,
      kind: 'issue',
      number: 10750,
      author: 'shiguangke',
      title: '[Bug-Report|缺陷反馈]: ForeachMaximumList 比较脚本可能将错误结果判为通过',
      body: 'ForeachMaximumList 的 compare_data.py 打印比较结果，但未向 C++ UT 传递非零退出码，可能导致比较失败仍判为通过。',
      labels: ['Bug-Report'],
    }).catch(() => undefined),
    enhancer.evaluateContributor({
      platform: 'gitcode',
      repository,
      kind: 'pr',
      number: 18312,
      author: 'zhangyujia77',
      title: 'fix(foreach): 补充 ForeachAdd bf16 非对齐尾块边界保护与回归单测',
      body: '关联 Issue #10811，修复尾块 mask 越界读取并补充 Ascend910B (npu:A2) 冒烟单测。',
      changedFiles: ['ops/foreach/foreach_add_bf16.cc', 'tests/ut/ops/foreach/test_foreach_add.cc'],
    }).catch(() => undefined),
    enhancer.evaluateTriage({
      workItem: {
        platform: 'atomgit',
        repository,
        kind: 'pr',
        number: 18305,
        author: 'wangpengbo26',
        title: 'fix(cmake): install_ops.sh 子步骤失败时透传原始非零退出码 (Fixes #10213)',
        body: '保留子进程原始 errno 退出码而非硬编码 exit 1，避免吞掉具体安装失败原因。',
        changedFiles: ['cmake/scripts/install_ops.sh', 'tests/ut/cmake/test_install_exit.py'],
      },
      inlineRoster: demoTriageRoster,
    }).catch(() => undefined),
  ])
  void newcomerTrust

  let decisions: ConfirmedDecisionRecord[] = []
  let receipts: OutboundGovernanceReceipt[] = []
  const appeals = new Map<string, ContributorAppealRecord>()
  const acknowledgements = new Map<string, Set<string>>()
  let openGoalTickets: OpenGoalTicketSummary[] = []
  const cardStates = new Map<string, 'Confirmed_Decision' | 'Taken_Over_By_Human'>()

  const seedBaseline = async () => {
    cardStates.clear()
    decisions = [
      {
        decisionId: 'DEC-2026-089',
        revision: 1,
        kind: 'root_cause_dedup',
        summary: 'aclnn Init 环境变量 ASCEND_OPP_PATH 未生效系列报告已确认归并至主单 Issue #10680 (GT-2026-098)，仅在容器多卡挂载异构路径时保持独立跟踪。',
        primaryNumber: 10680,
        relatedNumbers: [10683, 10691],
        confirmedBy: 'east_yang',
        confirmedAt: '2026-12-08T01:40:00Z',
        goalTicketId: 'GT-2026-098',
      },
    ]
    receipts = []
    appeals.clear()
    acknowledgements.clear()
    gatedForge.draftQueue.length = 0
    gatedForge.shadowLedger.length = 0
    gatedForge.interceptLedger.length = 0

    // Issue an active WriteLease on `GT-2026-104` so human takeover (`preempt`) can demonstrate real lease revocation!
    if (hub.writeLeases.isTicketFrozen('GT-2026-104')) {
      hub.writeLeases.resumeFromHandover({
        ticketId: 'GT-2026-104',
        operatorLogin: 'east_yang',
        operatorIsAuthorizedMaintainer: true,
      })
    }
    hub.writeLeases.acquireLease({
      repoKey: `atomgit:${repository}`,
      targetRef: 'refs/heads/bot/fix-foreach-add-bf16',
      ticketId: 'GT-2026-104',
      isExternalContributorFork: false,
      expectedParentSha: 'bb7c91c6a43e',
    })

    openGoalTickets = [
      {
        ticketId: 'GT-2026-104',
        title: '修复 ForeachAdd 算子 bf16 非 32B 对齐尾块精度溢出并补齐 A2 实机回归测试',
        stage: 'P3',
        primaryIssueNumber: 10811,
        requiredDeliverables: ['算子尾块实现修复 PR (#18312)', 'npu:A2 多 shape 边界回归测试 PR (待认领)'],
        neededContribution: '急需补充 shape=[17, 63] 与空张量退化场景的 Python/C++ 回归单测 PR（可直接关联 GT-2026-104 免重复建单）',
      },
      {
        ticketId: 'GT-2026-101',
        title: '修复 install_ops.sh 构建安装失败时返回码被吞为 0 的门禁漏检缺陷 (#10213)',
        stage: 'P1',
        primaryIssueNumber: 10213,
        requiredDeliverables: ['保留原始非零退出码脚本修复 PR (#18305)', '安装失败负向用例校验'],
        neededContribution: '补充交叉编译环境权限不足时的退出码断言测试',
      },
    ]

    indexedItems = [
      {
        kind: 'issue',
        number: 10811,
        title: '[Bug-Report]: ForeachAdd 在 bf16 非对齐 shape=[13, 37] 下尾块输出 NaN',
        body: 'CANN 8.0.RC3 + Ascend 910B (npu:A2) 执行 ForeachAdd bf16 非 32 字节对齐张量时尾块出现 NaN。',
        state: 'open',
        author: 'wangpengbo26',
        labels: ['kind/bug', 'priority/P1', 'area/foreach', 'issue-check-passed'],
        assignees: ['east_yang'],
        changedPaths: ['ops/foreach/foreach_add_bf16.cc'],
        stage: 'I2',
        goalTicketId: 'GT-2026-104',
        updatedAt: '2026-12-08T05:10:00Z',
      },
      {
        kind: 'issue',
        number: 10820,
        title: '[Bug-Report]: MatMulV3 动态 shape 在某些输入下报错',
        body: '调用 MatMulV3 接口报错，麻烦看一下怎么解决。',
        state: 'open',
        author: 'zhangyujia77',
        labels: ['kind/bug'],
        assignees: [],
        changedPaths: [],
        stage: 'I0',
        updatedAt: '2026-12-08T05:45:00Z',
      },
      {
        kind: 'pr',
        number: 18312,
        title: 'fix(foreach): 补充 ForeachAdd bf16 非对齐尾块边界保护与冒烟测试',
        body: 'Fixes #10811\n修复 ForeachAdd bf16 尾块 mask 计算越界问题，本地 CPU 仿真已通过。',
        state: 'open',
        author: 'zhangyujia77',
        labels: ['area/foreach'],
        assignees: ['east_yang'],
        changedPaths: ['ops/foreach/foreach_add_bf16.cc', 'tests/ut/ops/foreach/test_foreach_add.cc'],
        stage: 'P3',
        goalTicketId: 'GT-2026-104',
        updatedAt: '2026-12-08T05:50:00Z',
      },
      {
        kind: 'pr',
        number: 18305,
        title: 'fix(cmake): install_ops.sh 子步骤失败时透传原始非零退出码 (Fixes #10213)',
        body: 'Fixes #10213\n捕获子命令真实退出码 rc 并 exit $rc，补充负向单元测试。',
        state: 'open',
        author: 'wangpengbo26',
        labels: ['area/cmake'],
        assignees: [],
        changedPaths: ['cmake/scripts/install_ops.sh', 'tests/ut/cmake/test_install_exit.py'],
        stage: 'P1',
        goalTicketId: 'GT-2026-101',
        updatedAt: '2026-12-08T05:30:00Z',
      },
      {
        kind: 'pr',
        number: 18301,
        title: 'fix: install_ops.sh 失败统一返回 exit 1 (Fixes #10213)',
        body: 'Fixes #10213\n给 install_ops.sh 增加 set -e 失败统一返回 1。',
        state: 'open',
        author: 'liangyuhua',
        labels: ['area/cmake'],
        assignees: [],
        changedPaths: ['cmake/scripts/install_ops.sh'],
        stage: 'P1',
        goalTicketId: 'GT-2026-101',
        updatedAt: '2026-12-08T05:20:00Z',
      },
      {
        kind: 'issue',
        number: 10750,
        title: '[Bug-Report|缺陷反馈]: ForeachMaximumList 比较脚本可能将错误结果判为通过',
        body: 'ForeachMaximumList 的 compare_data.py 打印比较结果，但未向 C++ UT 传递非零退出码（过去 1 小时同模板批量提交第 18/30 单）。',
        state: 'open',
        author: 'shiguangke',
        labels: ['needs-human-review'],
        assignees: [],
        changedPaths: [],
        stage: 'I0',
        updatedAt: '2026-12-08T05:55:00Z',
      },
    ]

    for (const item of indexedItems) {
      rawForge.seedItem(item.number, item.kind === 'pr', {
        number: item.number,
        title: item.title,
        body: item.body,
        state: item.state,
        user: { login: item.author },
        labels: item.labels.map(name => ({ name })),
        assignees: item.assignees.map(login => ({ login })),
        head: { sha: `sha_${item.number}` },
        pullRequest: item.kind === 'pr',
        updatedAt: item.updatedAt,
      })
    }

    // Trigger REAL Gate ③ `draft` holds via `PolicyGatedForge` (since `issue_missing_info: draft` & `pr_ci_diagnosis: draft`)!
    await gatedForge.comment(
      10820,
      [
        '<!-- dsh-superagent-issue-check -->',
        '> This is by an automated agent, not a human. (AI Hypothesis — 待维护者确认)',
        '',
        '感谢提交 MatMulV3 问题反馈！为便于模块负责人一次定位复现，请编辑原帖补充以下 2 项关键事实：',
        '1. **CANN 软件版本与驱动固件版本**（如 `8.0.RC3`）；',
        '2. **触发报错的具体输入张量 Shape / Dtype 及报错完整错误码（EZxxxx）**。',
        '',
        '补充后系统将自动复检并分诊至矩阵算子负责人。',
      ].join('\n'),
      false,
    )

    await gatedForge.comment(
      18312,
      [
        '<!-- dsh-superagent-ci-doctor -->',
        '> This is by an automated agent, not a human. (AI Hypothesis — 门禁故障定界草稿)',
        '',
        '### CI 门禁失败自动定界 (`ut-operator-smoke`)',
        '- **归因分类**：`code_failure`（命中门禁规则库 `GATE-CXX-109: AscendC UB 32B Alignment Assert`）',
        '- **涉事文件**：`ops/foreach/foreach_add_bf16.cc:142`',
        '- **建议动作**：`tailCount` 折算字节长度时未乘 `sizeof(bfloat16_t)`（应为 `tailElements * 2` 向上取整至 32B），修复后重推无需重排无关架构构建；`npu:A2` 真机队列待单测通过后自动续接。',
      ].join('\n'),
      true,
    )
    const pr18312DraftIdx = gatedForge.draftQueue.findIndex(d => d.isPull && d.targetNumber === 18312)
    if (pr18312DraftIdx >= 0) {
      gatedForge.draftQueue[pr18312DraftIdx] = Object.freeze({
        ...gatedForge.draftQueue[pr18312DraftIdx]!,
        ticketId: 'GT-2026-104',
      }) as any
    }

    // Trigger a REAL Gate ③ `shadow` record (`issue_root_cause_dedup: shadow`) so `shadowLedger` is authentically populated!
    await gatedForge.comment(
      10815,
      '<!-- dsh-superagent-dedup -->\n> This is by an automated agent, not a human. (AI Hypothesis)\n疑似与主单 #10811 同根（ForeachAdd bf16 尾块溢出）。',
      false,
    )
  }

  await seedBaseline()

  const decisionDemoItems: readonly IndexedCommunityItem[] = [
    { kind: 'issue', number: 10213, title: '构建安装失败返回码修复', body: '', state: 'open', author: 'wangpengbo26', labels: [], assignees: ['east_yang'], changedPaths: ['cmake/scripts/install_ops.sh'], stage: 'I2', goalTicketId: 'GT-2026-101', updatedAt: '2026-12-08T05:30:00Z' },
    { kind: 'issue', number: 10819, title: 'fp16 累加轴溢出（独立根因）', body: '', state: 'open', author: 'zhangyujia77', labels: [], assignees: [], changedPaths: ['ops/foreach/foreach_add.cc'], stage: 'I2', updatedAt: '2026-12-08T05:30:00Z' },
    { kind: 'issue', number: 10901, title: '洪峰代表事项（演示）', body: '', state: 'open', author: 'shiguangke', labels: ['needs-human-review'], assignees: [], changedPaths: [], stage: 'I0', updatedAt: '2026-12-08T05:55:00Z' },
    { kind: 'issue', number: 10212, title: '已闭环事项（演示）', body: '', state: 'closed', author: 'wangpengbo26', labels: [], assignees: [], changedPaths: [], stage: 'I3', updatedAt: '2026-12-08T05:00:00Z' },
  ]
  const decisionItem = (kind: 'issue' | 'pr', number: number) => [...indexedItems, ...decisionDemoItems].find(i => i.kind === kind && i.number === number)
  return {
    platform: 'atomgit',
    repository,
    targetBranch,
    hub,
    gatedForge,
    getRawPolicyYaml: () => DEMO_REPO_POLICY_YAML,
    getPolicyCompileContext: () => ({
      baselineCommitSha: 'bb7c91c6a43e',
      ownersFilesContent: demoOwnersFilesContent,
      sigRosterBundle: DEMO_SIG_ROSTER_BUNDLE,
      explicitLocalRootOwners: ['east_yang', 'Nice_try'],
    }),
    async resolveTargetChangedPaths(number: number, isPull: boolean): Promise<readonly string[]> {
      const found = indexedItems.find(item => item.number === number && (item.kind === 'pr') === isPull)
      if (found && found.changedPaths.length > 0) return found.changedPaths
      return isPull ? rawForge.changedPaths(number) : []
    },
    getIndexedItem: (kind, number) => decisionItem(kind, number),
    getTargetDecisionTrace: (kind, number) => {
      const item = decisionItem(kind, number)
      const held = gatedForge.draftQueue.filter(d => d.targetNumber === number && Boolean(d.isPull) === (kind === 'pr'))
      const plugins = kind === 'pr' ? ['pr-check', ...(number === 18312 ? ['ci-doctor'] : [])] : ['issue-check', ...(number === 10901 ? ['intake-guard'] : ['issue-verify'])]
      const events = item ? plugins.map((plugin, index) => ({ id: index + 1, plugin, outcome: (number === 10901 && plugin === 'intake-guard') || (number === 18312 && plugin === 'ci-doctor') ? 'failed' : 'passed', blocked: (number === 10901 && plugin === 'intake-guard') || (number === 18312 && plugin === 'ci-doctor'), savedWork: false, detail: '演示固定回执（非生产运行日志）', createdAt: item.updatedAt })) : []
      return { demo: true, pipelineEvents: { events, truncated: false }, pluginCaches: [], decisions: [], drafts: held.map(d => ({ draftId: d.actionId, actionId: d.actionId, kind: d.kind, status: 'pending', routedMaintainers: d.routedMaintainers, createdAt: d.createdAt })),
        ...(item?.goalTicketId && hub.writeLeases.isTicketFrozen(item.goalTicketId) ? { takeover: { active: true as const, takenOverBy: 'maintainer', reason: '演示人工接管', startedAt: '' } } : {}) }
    },
    async enrichDecisionCardProfiles(input) {
      const trust = await enhancer.evaluateContributor({ repository, kind: input.kind, number: input.number, author: input.author ?? '', title: input.title ?? '', body: input.body ?? '', changedFiles: input.changedPaths })
      return { authorProfile: input.card.authorProfile, cannTrustAdvisory: trust ?? input.card.cannTrustAdvisory,
        cannTriageAdvisory: input.number === 18305 && input.kind === 'pr' ? prSelectionTriage
          : await enhancer.evaluateTriage({ workItem: { repository, kind: input.kind, number: input.number, title: input.title ?? '', body: input.body ?? '', author: input.author ?? '', changedFiles: input.changedPaths }, inlineRoster: demoTriageRoster }) }
    },
    listIndexedItems: () => indexedItems,
    listConfirmedDecisions: () => decisions,
    listOpenGoalTickets: () => openGoalTickets,
    resetDemoScenario: seedBaseline,

    async getContributorStatuses(login: string): Promise<readonly ContributorWorkItemStatus[]> {
      const lower = login.toLowerCase()
      if (lower === 'zhangyujia77') {
        return [
          {
            number: 18312,
            updatedAt: '2026-12-08T05:50:00Z',
            kind: 'pr',
            title: 'fix(foreach): 补充 ForeachAdd bf16 非对齐尾块边界保护与冒烟测试',
            author: 'zhangyujia77',
            stage: 'P3',
            statusSummary: '常规编译通过 · 门禁单测待本地修复（冷启动新人 N/A 正常准入，零误拦）',
            waitingReason: 'ut-operator-smoke 检出 1 处 32B 对齐字节折算问题；为保护稀缺 npu:A2 实机池，系统在单测收敛前暂缓申请 A2 真机卡（无须在评论区催办）。',
            pendingApproverRoles: ['模块主审 @east_yang', '观察期陪审 @TaoAnqi (非计票)'],
            missingVerificationReceipts: ['ut-operator-smoke 通过回执', '最终合入树 SHA 对应的 npu:A2 实机冒烟回执'],
            nextContributorAction: '点击「@ 发送至本地 Coding Agent 修复」一键拉取下方脱敏诊断定位 foreach_add_bf16.cc:142，修复重推后自动续接。',
            appealEntry: {
              available: false,
              instruction: '当前 PR 处于正常准入通道（admit/normal），未被限流或拦截。',
            },
            linkedGoalTicketId: 'GT-2026-104',
            adjacentOpenGoalTickets: [
              {
                ticketId: 'GT-2026-104',
                title: '修复 ForeachAdd 算子 bf16 非 32B 对齐尾块精度溢出并补齐 A2 实机回归测试',
                neededContribution: '急需补充 shape=[17, 63] 与空张量退化场景的回归单测 PR（互补必需交付）',
              },
            ],
            ciDiagnosis: {
              category: 'code_failure',
              gateRuleId: 'GATE-CXX-109 (gate-rules-db 440 规则命中)',
              jobName: 'ut-operator-smoke',
              summary: 'ops/foreach/foreach_add_bf16.cc:142 处 DataCopyPad 尾块字节长度未乘 sizeof(bfloat16_t) 导致 32B 对齐断言失败。',
              affectedFiles: ['ops/foreach/foreach_add_bf16.cc', 'tests/ut/ops/foreach/test_foreach_add.cc'],
              suggestedFix: '将 DataCopyPad 尾块拷出长度从 tailElements 修正为 ALIGN_UP(tailElements * sizeof(bfloat16_t), 32) 并补齐奇数尾块断言。',
              localCodingAgentCommand: '@community-collab 请拉取 PR #18312 的 CI 门禁诊断（GATE-CXX-109）与 docs/specs/operator-abi-v2.md 仓规契约，修复 ops/foreach/foreach_add_bf16.cc:142 的 bf16 尾块字节对齐并在本地跑通单测。',
            },
          },
          {
            number: 10820,
            updatedAt: '2026-12-08T05:55:00Z',
            kind: 'issue',
            title: '[Bug-Report]: MatMulV3 动态 shape 在某些输入下报错',
            author: 'zhangyujia77',
            stage: 'I0',
            statusSummary: 'I0 受理预检中 · 待补充复现环境与 Shape 事实',
            waitingReason: '正文缺少 CANN 版本号与触发报错的输入张量 Shape/错误码，维护者审阅补证提示后将一次性集中告知缺项。',
            pendingApproverRoles: ['报告人补充必填事实后自动分诊至矩阵模块负责人'],
            missingVerificationReceipts: [],
            nextContributorAction: '可提前使用左侧「提交前仓规预检」核对必填模板项并编辑原帖正文，一次补清免往返。',
            appealEntry: {
              available: false,
              instruction: '规范性缺项提示仅帮助定位复现，补充事实后立即自动复检。',
            },
          },
        ]
      }

      return [
        {
          number: 18305,
          updatedAt: '2026-12-08T05:10:00Z',
          kind: 'pr',
          title: 'fix(cmake): install_ops.sh 子步骤失败时透传原始非零退出码 (Fixes #10213)',
          author: login,
          stage: 'P1',
          statusSummary: 'P1 竞争补丁选稿待维护者拍板（已完成前置门禁与密钥扫描）',
          waitingReason: '同一目标 GT-2026-101 下检测到另一份候选 PR #18301（统一返回 1 vs 本稿保留原始退出码）；为避免两稿重复跑 2×42 项全量流水线，正由主审 @east_yang 确认选稿决定。',
          pendingApproverRoles: ['主审 @east_yang (已配对候补陪审 @TaoAnqi)'],
          missingVerificationReceipts: ['cmake-install-exitcode-test 最终选稿确认'],
          nextContributorAction: '你的补丁保留了真实子进程错误码且附带负向测试，在行为比对中已被列为推荐主稿，无需重复推送触发 CI。',
          appealEntry: {
            available: true,
            instruction: '若选稿决定未覆盖你补丁中的独有修复场景，可附反例发起保留互补交付复议，或认领相邻开放 GoalTicket。',
          },
          linkedGoalTicketId: 'GT-2026-101',
          adjacentOpenGoalTickets: [
            {
              ticketId: 'GT-2026-104',
              title: '修复 ForeachAdd 算子 bf16 非 32B 对齐尾块精度溢出并补齐 A2 实机回归测试',
              neededContribution: '补充 shape=[17, 63] 与空张量退化回归测试 PR',
            },
          ],
        },
      ]
    },

    async getStaticMaintainerCards(): Promise<readonly MaintainerInboxCard[]> {
      const statusOf = (id: string): MaintainerInboxCard['authorityStatus'] => {
        if (id === 'CARD-DEDUP-10811' && hub.writeLeases.isTicketFrozen('GT-2026-104')) {
          return 'Taken_Over_By_Human'
        }
        return cardStates.get(id) ?? 'Hypothesis_Pending_Human_Decision'
      }

      return [
        {
          cardId: 'CARD-FLOOD-30',
          category: 'flood_anomaly_batch',
          priority: 'P0',
          stage: 'I0',
          title: '1 小时 30 笔疑似刷单/门禁连刷洪峰已前置短路隔离（shiguangke 18 单 · KaranocaVe 12 单）',
          rawEventsCondensed: 30,
          savedDownstreamRuns: 28,
          savedNpuJobs: 19,
          summary: '过去 60 分钟内检出同骨架克隆脚本报告（Foreach* compare_data.py 模板簇 18 单）及无新提交高频连刷 /compile（12 单）。SA intake-guard 已自动打标 needs-human-review 隔离并短路下游多专家评审与 NPU 排卡；CANN 可信画像插件（shadow 对照）命中 S1/S2/S3/S4/S5 复合信号建议 intercept。同窗口冷启动新人 zhangyujia77 记 N/A 正常放行（0 误拦）。',
          targetNumbers: [10750, 10751, 10752, 18142, 18226],
          routedMaintainers: ['east_yang'],
          pairedCoReviewers: [],
          authorityStatus: statusOf('CARD-FLOOD-30'),
          ...(shiguangkeTrust ? { cannTrustAdvisory: shiguangkeTrust } : {}),
          availableActions: ['batch_quarantine_confirm', 'grant_guard_override'],
        },
        {
          cardId: 'CARD-DEDUP-10811',
          category: 'root_cause_dedup',
          priority: 'P1',
          stage: 'I1',
          title: '5 个同根 Issue 归并建议：ForeachAdd bf16 非 32B 对齐尾块输出 NaN → 归入主单 #10811 (GT-2026-104)',
          rawEventsCondensed: 5,
          savedDownstreamRuns: 4,
          savedNpuJobs: 4,
          summary: '检索到 #10811、#10813、#10814、#10815、#10817 均由 ops/foreach/foreach_add_bf16.cc 尾块 DataCopyPad 字节折算漏乘 sizeof(bfloat16_t) 引起。确认后将生成带适用范围的同根 Decision 并建立 AdoptionEdge 统一验收回告。',
          counterExampleWarning: '防误归并保护：表象相似的 #10819（fp16 累加轴溢出）涉及独立根因，系统已自动排除在本归并簇外维持独立工单。',
          targetNumbers: [10811, 10813, 10814, 10815, 10817],
          goalTicketId: 'GT-2026-104',
          routedMaintainers: ['east_yang'],
          pairedCoReviewers: ['TaoAnqi'],
          authorityStatus: statusOf('CARD-DEDUP-10811'),
          availableActions: ['confirm_dedup_decision', 'close_current_duplicate_decision', 'keep_independent_decision', 'preempt_takeover'],
        },
        {
          cardId: 'CARD-COMPETE-10213',
          category: 'competing_pr_selection',
          priority: 'P1',
          stage: 'P1',
          title: '一题两稿竞争选稿 + 候补 Committer 导师陪审：Issue #10213 构建脚本退出码修复 (#18305 vs #18301)',
          rawEventsCondensed: 2,
          savedDownstreamRuns: 42,
          savedNpuJobs: 6,
          summary: '避免历史案例中两份竞争 PR 各跑完 42 个 CI 作业才人工判重：#18305 透传子命令真实非零退出码并含负向测试，#18301 固定返回 1 吞掉具体错误码。跨仓 cann/community SIG 名册识别 committer @qianzehong 当前过载（避免派单），自动配对未过载导师 @east_yang 主审 + 观察期候补 @TaoAnqi 非计票陪审。',
          targetNumbers: [18305, 18301],
          goalTicketId: 'GT-2026-101',
          routedMaintainers: ['east_yang'],
          pairedCoReviewers: ['TaoAnqi'],
          authorityStatus: statusOf('CARD-COMPETE-10213'),
          competingPrComparison: [
            {
              prNumber: 18305,
              author: 'wangpengbo26',
              headSha: 'sha_18305',
              behaviorSummary: '捕获子进程真实 rc 并 exit $rc，附带 cmake-install-exitcode-test 负向单测',
              ciJobsRun: 2,
              recommendation: 'select_primary',
            },
            {
              prNumber: 18301,
              author: 'liangyuhua',
              headSha: 'sha_18301',
              behaviorSummary: '仅加 set -e 统一返回 exit 1，无新增回归单测（可保留作者贡献记录并导流至 GT-2026-104 补单测）',
              ciJobsRun: 2,
              recommendation: 'close_redundant',
            },
          ],
          ...(prSelectionTriage ? { cannTriageAdvisory: prSelectionTriage } : {}),
          availableActions: ['confirm_pr_selection', 'assign_with_co_reviewer'],
        },
      ]
    },

    markCardResolved(cardId, resolution) {
      cardStates.set(cardId, resolution.status)
      if (resolution.decision) {
        decisions.unshift(resolution.decision)
      }
    },

    saveAppeal(appeal) { appeals.set(appeal.appealId, appeal) },
    listAppeals(status) { return [...appeals.values()].filter(a => !status || a.status === status) },
    ackNotifications(actor, ids) {
      const read = acknowledgements.get(actor) ?? new Set<string>()
      for (const id of ids) read.add(id)
      acknowledgements.set(actor, read)
    },
    listAckedNotificationIds(actor) { return [...(acknowledgements.get(actor) ?? [])] },
    getDraftResolution(actionId) {
      const receipt = receipts.find(r => r.actionId === actionId)
      if (!receipt) return undefined
      const target = /(?:PR|Issue)#(\d+)/i.exec(receipt.targetRef)
      return { status: receipt.action === 'discard_draft' ? 'discarded' : 'approved',
        operatorLogin: receipt.operatorLogin, resolvedAt: receipt.timestamp,
        ...(target ? { targetNumber: Number(target[1]), isPull: /PR#/i.test(receipt.targetRef) } : {}),
      }
    },
    recordAuditReceipt(receipt) {
      receipts.unshift(receipt)
    },

    listAuditReceipts: () => receipts,

    async listPlatformThreadComments(number: number, isPull: boolean) {
      return rawForge.comments(number, isPull)
    },
  }
}
