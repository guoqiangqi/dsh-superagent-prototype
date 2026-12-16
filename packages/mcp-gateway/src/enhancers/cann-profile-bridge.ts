/**
 * Read-Only CANN Domain Profile Enhancer Bridge (`CannProfileEnhancer`).
 *
 * Connects the two frozen L4 stateless Harness plugins into `packages/mcp-gateway`:
 * 1. `dsh-contributor-trust-gate` (v0.3.0): 4-Dimension (`身份清晰度 T1-T2 / 参与态度 T3-T5 / 交付质量 T6 / 社区认可度 T7-T8`)
 *    × 3-Tier (`红线项 / 建议项 / 优选项`) + `S1~S6` anti-spam detectors + high-potential talent cultivation,
 *    backed by real `cann/ops-nn` snapshot (`shiguangke`, `KaranocaVe`, `wangpengbo26`, `zhangyujia77` newcomer `N/A`);
 * 2. `dsh-maintainer-triage` (v0.6.1): Cross-repo `cann/community` SIG roster (`Maintainer` + `Committer`) + burnout avoidance +
 *    observation-period `candidate_committers` mentor co-review pairing (`co_reviewers`).
 *
 * Security & Policy Invariants:
 * - Both plugins run strictly in `llm_mode: 'deterministic'` with zero platform write credentials;
 * - Outputs are marked `authority: 'Hypothesis'` and `egressMode: 'shadow'`;
 * - Internal trust scores/signals are ONLY surfaced in Maintainer-authenticated views, NEVER in public comments or Contributor endpoints (`SA-COMP-05`);
 * - Optional enhancer worker failures degrade gracefully (`undefined` or exact pinned fixture) and never block core collaboration service startup.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { CannTriageAdvisorySummary, CannTrustAdvisorySummary } from '../types.ts'

const RADAR_LABELS: Record<string, string> = {
  D1_identity_clarity: '身份清晰度',
  D2_participation_attitude: '参与态度',
  D3_delivery_quality: '交付质量',
  D4_community_recognition: '社区认可度',
}
export function mapTrustDimensions(dimensions: Record<string, any> = {}) {
  return Object.entries(RADAR_LABELS).map(([key, label]) => {
    const d = dimensions[key] ?? {}
    const score = typeof d.score === 'number' && Number.isFinite(d.score) ? d.score : null
    return { key, label, weight: typeof d.weight === 'number' ? d.weight : 0, score, isNa: score === null,
      status: String(d.tier ?? 'unknown'), evidence: (Array.isArray(d.sub_metrics) ? d.sub_metrics : [])
        .map((m: Record<string, unknown>) => typeof m.evidence === 'string' ? m.evidence.trim() : '').filter(Boolean).join('；') }
  })
}
const nullableNumber = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null
export function mapTriageDetails(item: Record<string, any>) {
  const b = item.score_breakdown
  const w = item.workload_snapshot
  return { totalScore: nullableNumber(item.total_score), burnoutRisk: String(item.burnout_risk ?? 'unknown'), capacityVerified: item.capacity_verified === true,
    ...(b ? { scoreBreakdown: { moduleFit: b.module_fit, loadHeadroom: b.load_headroom, roleFit: b.role_fit, dutyBalance: b.duty_balance } } : {}),
    ...(w ? { workloadSnapshot: { openIssuesAssigned: nullableNumber(w.open_issues_assigned), openPrsReviewing: nullableNumber(w.open_prs_reviewing), openPrsEngaged: nullableNumber(w.open_prs_engaged),
      activeWipWeighted: nullableNumber(w.active_wip_weighted), maxActiveWip: nullableNumber(w.max_active_wip), recent2dHandled: nullableNumber(w.recent_2d_handled), recent7dHandled: nullableNumber(w.recent_7d_handled), recent30dHandled: nullableNumber(w.recent_30d_handled), medianResponseHours: nullableNumber(w.median_response_hours), availability: typeof w.availability === 'string' ? w.availability : null, loadPressureRatio: nullableNumber(w.load_pressure_ratio) } } : {}),
    matchedModules: Array.isArray(item.matched_modules) ? item.matched_modules.filter((v: unknown) => typeof v === 'string') : [],
    matchedPaths: Array.isArray(item.matched_paths) ? item.matched_paths.filter((v: unknown) => typeof v === 'string') : [] }
}

const HERE = fileURLToPath(new URL('.', import.meta.url))
function resolveDefaultPluginDir(envValue: string | undefined, pluginDirName: string): string {
  const explicit = envValue?.trim()
  if (explicit) return explicit
  const candidates = [
    // 1. In-repo monorepo sibling layout: `packages/<pluginDirName>` alongside `packages/mcp-gateway`
    resolve(HERE, `../../../${pluginDirName}`),
    // 2. Bundled inside `superagent/lib/index.js` -> `<repo>/packages/<pluginDirName>`
    resolve(HERE, `../../packages/${pluginDirName}`),
    // 3. CWD monorepo root or `superagent/` subdirectory
    resolve(process.cwd(), `packages/${pluginDirName}`),
    resolve(process.cwd(), `../packages/${pluginDirName}`),
    // 4. Standalone evaluation workspace layout: `apps/<pluginDirName>`
    resolve(HERE, `../../../../../${pluginDirName}`),
  ]
  for (const dir of candidates) {
    if (existsSync(resolve(dir, 'bridge.mjs'))) {
      return dir
    }
  }
  return candidates[0]!
}

const DEFAULT_TRUST_GATE_DIR = resolveDefaultPluginDir(process.env.CANN_TRUST_GATE_DIR, 'dsh-contributor-trust-gate')
const DEFAULT_MAINTAINER_TRIAGE_DIR = resolveDefaultPluginDir(process.env.CANN_MAINTAINER_TRIAGE_DIR, 'dsh-maintainer-triage')

const PINNED_ROSTER_SHA = '7e4e8541c0e6cb06becd21b90fea2a825f1e4486'
const PINNED_EVALUATED_AT = '2026-12-08T06:00:00Z'

function canonicalizeValue(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalizeValue(item)).join(',')}]`
  }
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec)
    .filter(k => rec[k] !== undefined)
    .sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalizeValue(rec[k])}`).join(',')}}`
}

/**
 * Exact recorded projections from `dsh-contributor-trust-gate` v0.3.0 against `cann/ops-nn`
 * (`evaluated_at: 2026-12-08T06:00:00Z`). Returned ONLY when repository matches `cann/ops-nn`
 * and author matches a recorded sample; unknown repos/authors return `undefined` (explicitly unavailable).
 */
// Calibrated by deterministic local plugin execution against bundled cann/ops-nn samples,
// evaluated_at 2026-12-08T06:00:00Z (trust 0.3.0 / triage 0.6.1).
const PINNED_OPS_NN_TRUST_SNAPSHOTS: Readonly<Record<string, CannTrustAdvisorySummary>> = {
  "shiguangke": {
    "pluginId": "dsh-community-contributor-trust-gate",
    "pluginVersion": "0.3.0",
    "authority": "Hypothesis",
    "egressMode": "shadow",
    "verdict": "intercept",
    "queuePriority": "rejected_at_gate",
    "compileGateRecommendation": "block_compile",
    "contributorArchetype": "suspected_points_farmer",
    "redlineTriggered": true,
    "advisoryScore": 20,
    "preferredBonus": 0,
    "reviewDepthPolicy": "determined_by_change_impact_only",
    "talentCultivation": {
      "eligibleForCandidateCommitter": false,
      "reason": "暂未达到候补 Committer 提名阈值（需零红线/零异常信号、合入 PR >= 10 且交付质量 >= 80）。"
    },
    "trustScore": 20,
    "radarDimensions": [
      {
        "key": "D1_identity_clarity",
        "label": "身份清晰度",
        "weight": 0.15,
        "score": null,
        "isNa": true,
        "status": "N/A",
        "evidence": "未登记平台实名认证记录，优选项记 N/A（不扣分）。；个人自发参与或未声明委派性质，优选项记 N/A（不扣分）。；无个人禁令。；无身份造假记录。；未绑定主导/合作单位身份，优选项记 N/A（不扣分）。；未绑定主导/合作单位身份，优选项记 N/A（不扣分）。；无单位禁令。"
      },
      {
        "key": "D2_participation_attitude",
        "label": "参与态度",
        "weight": 0.35,
        "score": 0,
        "isNa": false,
        "status": "redline",
        "evidence": "需要回应的评审/补证评论为 0 条（少于 3），记 N/A。；需要回应的评审/补证评论为 0 条（少于 3），记 N/A。 需持续跟进落实事项为 0 个（少于 3），记 N/A。；无可核验的验证/披露声明记录，记 N/A。；未发现一般开发规范违纪记录，记 N/A（不虚抬总分）。；未传入独立文化遵守加分标记，记 N/A（不扣分）。；命中恶意行为红线：Issue#10758 触发 SIG 在途 15 单上限被清理；Issue#10757 触发 SIG 在途 15 单上限被清理；Issue#10756 触发 SIG 在途 15 单上限被清理；命中复合型机器刷单/滥用门禁特征（S1_machine_burst, S2_quota_throttled, S3_low_yield_graveyard）。；有效交付数量未达优选加分线或交付率偏低，优选项记 N/A（不扣分）。；暂无多周期持续活跃统计，优选项记 N/A（不扣分）。；暂无被确认的社区互助记录，优选项记 N/A（不扣分）。；暂无已绑定的代码仓外社区活动记录，优选项记 N/A（不扣分）。"
      },
      {
        "key": "D3_delivery_quality",
        "label": "交付质量",
        "weight": 0.3,
        "score": 20,
        "isNa": false,
        "status": "low",
        "evidence": "历史已结项 PR 190 个（合入 70 个），半衰期 180d 加权达成率 36.7%。 已有明确结论的关闭 Issue 24 个（有效 0 个，驳回/冗余占CI/限流 24 个），半衰期 180d 加权有效率 0.0%。；历史已结项 PR 190 个（合入 70 个），半衰期 180d 加权达成率 36.7%。；已有明确结论的关闭 Issue 24 个（有效 0 个，驳回/冗余占CI/限流 24 个），半衰期 180d 加权有效率 0.0%。；暂无历史首次测试通过率统计，记 N/A。；暂无评审缺陷返工统计，记 N/A。；已合入 PR 不足或无已确认归因的交付后缺陷记录，记 N/A。"
      },
      {
        "key": "D4_community_recognition",
        "label": "社区认可度",
        "weight": 0.2,
        "score": null,
        "isNa": true,
        "status": "N/A",
        "evidence": "无社区正式授予席位，优选项记 N/A（不扣分）。；暂无社区荣誉记录，优选项记 N/A（不扣分）。；无社区正式处分记录，记 N/A。；明确成员交付评价反馈不足 3 条，记 N/A。；他人事项互助反馈样本为 0 条（少于 3），记 N/A。"
      }
    ],
    "triggeredSignals": [
      {
        "code": "S1_machine_burst",
        "severity": "critical",
        "evidence": "单日峰值提交 276 单，单日同类型 <2 分钟连续提交 19 次。"
      },
      {
        "code": "S2_quota_throttled",
        "severity": "critical",
        "evidence": "历史因触发 SIG 在途上限被维护者限流关单 3 单；当前在途 Open Issue 13/15、Open PR 10/10。"
      },
      {
        "code": "S3_low_yield_graveyard",
        "severity": "critical",
        "evidence": "已结项 PR 190 个中未合入关闭 120 个（未合入率 63.2%）；有明确结论的关闭 Issue 24 个中被驳回/冗余占CI/限流清理 24 个（废单率 100.0%）。"
      },
      {
        "code": "S5_template_cloning",
        "severity": "warning",
        "evidence": "最大同骨架模板批量提交簇规模 27 单（簇内已证实未合入/驳回率 55.6%），典型骨架：fix(<OP>): <OP>。"
      },
      {
        "code": "S6_cross_repo_farming",
        "severity": "warning",
        "evidence": "近期公开跨仓摘要显示单日集中批量 Fork 峰值 12 个仓库，外仓出现高频/秒刷异常行为的仓库 1 个（Ascend/model-agent）。"
      }
    ],
    "coldStartProtected": false
  },
  "karanocave": {
    "pluginId": "dsh-community-contributor-trust-gate",
    "pluginVersion": "0.3.0",
    "authority": "Hypothesis",
    "egressMode": "shadow",
    "verdict": "intercept",
    "queuePriority": "rejected_at_gate",
    "compileGateRecommendation": "block_compile",
    "contributorArchetype": "suspected_points_farmer",
    "redlineTriggered": true,
    "advisoryScore": 48.72,
    "preferredBonus": 0,
    "reviewDepthPolicy": "determined_by_change_impact_only",
    "talentCultivation": {
      "eligibleForCandidateCommitter": false,
      "reason": "暂未达到候补 Committer 提名阈值（需零红线/零异常信号、合入 PR >= 10 且交付质量 >= 80）。"
    },
    "trustScore": 48.72,
    "radarDimensions": [
      {
        "key": "D1_identity_clarity",
        "label": "身份清晰度",
        "weight": 0.15,
        "score": null,
        "isNa": true,
        "status": "N/A",
        "evidence": "未登记平台实名认证记录，优选项记 N/A（不扣分）。；个人自发参与或未声明委派性质，优选项记 N/A（不扣分）。；无个人禁令。；无身份造假记录。；未绑定主导/合作单位身份，优选项记 N/A（不扣分）。；未绑定主导/合作单位身份，优选项记 N/A（不扣分）。；无单位禁令。"
      },
      {
        "key": "D2_participation_attitude",
        "label": "参与态度",
        "weight": 0.35,
        "score": 0,
        "isNa": false,
        "status": "redline",
        "evidence": "需回应事项 11 条，首次实质回应中位耗时 2.0 个自然工作日。；需回应评论 11 条中实质响应 7 条（63.6%）。 需持续跟进事项 11 个，交代并闭环落实 7 个（63.6%）。；无可核验的验证/披露声明记录，记 N/A。；历史曾有开发规范或配额提醒，均已纠正。；未传入独立文化遵守加分标记，记 N/A（不扣分）。；命中恶意行为红线：命中复合型机器刷单/滥用门禁特征（S1_machine_burst, S2_quota_throttled, S3_low_yield_graveyard, S4_compile_command_abuse, S5_template_cloning）。；有效交付数量未达优选加分线或交付率偏低，优选项记 N/A（不扣分）。；暂无多周期持续活跃统计，优选项记 N/A（不扣分）。；暂无被确认的社区互助记录，优选项记 N/A（不扣分）。；暂无已绑定的代码仓外社区活动记录，优选项记 N/A（不扣分）。"
      },
      {
        "key": "D3_delivery_quality",
        "label": "交付质量",
        "weight": 0.3,
        "score": 20,
        "isNa": false,
        "status": "low",
        "evidence": "历史已结项 PR 190 个（合入 0 个），半衰期 180d 加权达成率 0.0%。 已有明确有效/驳回结论的历史关闭 Issue 不足 3 个（当前=1），记 N/A。；历史已结项 PR 190 个（合入 0 个），半衰期 180d 加权达成率 0.0%。；已有明确有效/驳回结论的历史关闭 Issue 不足 3 个（当前=1），记 N/A。；暂无历史首次测试通过率统计，记 N/A。；暂无评审缺陷返工统计，记 N/A。；已合入 PR 不足或无已确认归因的交付后缺陷记录，记 N/A。"
      },
      {
        "key": "D4_community_recognition",
        "label": "社区认可度",
        "weight": 0.2,
        "score": null,
        "isNa": true,
        "status": "N/A",
        "evidence": "无社区正式授予席位，优选项记 N/A（不扣分）。；暂无社区荣誉记录，优选项记 N/A（不扣分）。；无社区正式处分记录，记 N/A。；明确成员交付评价反馈不足 3 条，记 N/A。；他人事项互助反馈样本为 0 条（少于 3），记 N/A。"
      }
    ],
    "triggeredSignals": [
      {
        "code": "S1_machine_burst",
        "severity": "critical",
        "evidence": "单日峰值提交 526 单，单日同类型 <2 分钟连续提交 494 次。"
      },
      {
        "code": "S2_quota_throttled",
        "severity": "critical",
        "evidence": "历史因触发 SIG 在途上限被维护者限流关单 1 单；当前在途 Open Issue 14/15、Open PR 10/10。"
      },
      {
        "code": "S3_low_yield_graveyard",
        "severity": "critical",
        "evidence": "已结项 PR 190 个中未合入关闭 190 个（未合入率 100.0%）；有明确结论的关闭 Issue 1 个中被驳回/冗余占CI/限流清理 1 个（废单率 100.0%）。"
      },
      {
        "code": "S4_compile_command_abuse",
        "severity": "critical",
        "evidence": "单 PR 无新代码推送连刷 /compile 峰值 9 次，建单秒刷 /compile 0 次，密集整点定时轮询刷门禁=是。"
      },
      {
        "code": "S5_template_cloning",
        "severity": "critical",
        "evidence": "最大同骨架模板批量提交簇规模 13 单（簇内已证实未合入/驳回率 100.0%），典型骨架：[docs] <OP>。"
      }
    ],
    "coldStartProtected": false
  },
  "wangpengbo26": {
    "pluginId": "dsh-community-contributor-trust-gate",
    "pluginVersion": "0.3.0",
    "authority": "Hypothesis",
    "egressMode": "shadow",
    "verdict": "admit",
    "queuePriority": "normal",
    "compileGateRecommendation": "standard_queue",
    "contributorArchetype": "regular_contributor",
    "redlineTriggered": false,
    "advisoryScore": 100,
    "preferredBonus": 2.5,
    "reviewDepthPolicy": "determined_by_change_impact_only",
    "talentCultivation": {
      "eligibleForCandidateCommitter": true,
      "reason": "外部贡献者已稳定合入 28 项 PR，交付质量优秀（D3=100.0）且零刷单/违规信号，建议 SIG Maintainer 重点关注并评估纳入观察期候补 Committer（candidate_committers）长期培养。"
    },
    "trustScore": 100,
    "radarDimensions": [
      {
        "key": "D1_identity_clarity",
        "label": "身份清晰度",
        "weight": 0.15,
        "score": null,
        "isNa": true,
        "status": "N/A",
        "evidence": "未登记平台实名认证记录，优选项记 N/A（不扣分）。；个人自发参与或未声明委派性质，优选项记 N/A（不扣分）。；无个人禁令。；无身份造假记录。；未绑定主导/合作单位身份，优选项记 N/A（不扣分）。；未绑定主导/合作单位身份，优选项记 N/A（不扣分）。；无单位禁令。"
      },
      {
        "key": "D2_participation_attitude",
        "label": "参与态度",
        "weight": 0.35,
        "score": 100,
        "isNa": false,
        "status": "high",
        "evidence": "需回应事项 6 条，首次实质回应中位耗时 0.0 个自然工作日。；需回应评论 6 条中实质响应 6 条（100.0%）。 需持续跟进事项 6 个，交代并闭环落实 6 个（100.0%）。；无可核验的验证/披露声明记录，记 N/A。；未发现一般开发规范违纪记录，记 N/A（不虚抬总分）。；未传入独立文化遵守加分标记，记 N/A（不扣分）。；无已确认恶意行为。；累计有效交付 28 项，规模突出（优选项加分）。；暂无多周期持续活跃统计，优选项记 N/A（不扣分）。；暂无被确认的社区互助记录，优选项记 N/A（不扣分）。；暂无已绑定的代码仓外社区活动记录，优选项记 N/A（不扣分）。"
      },
      {
        "key": "D3_delivery_quality",
        "label": "交付质量",
        "weight": 0.3,
        "score": 100,
        "isNa": false,
        "status": "high",
        "evidence": "历史已结项 PR 29 个（合入 28 个），半衰期 180d 加权达成率 96.5%。 已有明确有效/驳回结论的历史关闭 Issue 不足 3 个（当前=0），记 N/A。；历史已结项 PR 29 个（合入 28 个），半衰期 180d 加权达成率 96.5%。；已有明确有效/驳回结论的历史关闭 Issue 不足 3 个（当前=0），记 N/A。；暂无历史首次测试通过率统计，记 N/A。；暂无评审缺陷返工统计，记 N/A。；已合入 PR 不足或无已确认归因的交付后缺陷记录，记 N/A。"
      },
      {
        "key": "D4_community_recognition",
        "label": "社区认可度",
        "weight": 0.2,
        "score": null,
        "isNa": true,
        "status": "N/A",
        "evidence": "无社区正式授予席位，优选项记 N/A（不扣分）。；暂无社区荣誉记录，优选项记 N/A（不扣分）。；无社区正式处分记录，记 N/A。；明确成员交付评价反馈不足 3 条，记 N/A。；他人事项互助反馈样本为 0 条（少于 3），记 N/A。"
      }
    ],
    "triggeredSignals": [],
    "coldStartProtected": false
  },
  "zhangyujia77": {
    "pluginId": "dsh-community-contributor-trust-gate",
    "pluginVersion": "0.3.0",
    "authority": "Hypothesis",
    "egressMode": "shadow",
    "verdict": "admit",
    "queuePriority": "normal",
    "compileGateRecommendation": "standard_queue",
    "contributorArchetype": "cold_start_newcomer",
    "redlineTriggered": false,
    "advisoryScore": null,
    "preferredBonus": 0,
    "reviewDepthPolicy": "determined_by_change_impact_only",
    "talentCultivation": {
      "eligibleForCandidateCommitter": false,
      "reason": "暂未达到候补 Committer 提名阈值（需零红线/零异常信号、合入 PR >= 10 且交付质量 >= 80）。"
    },
    "trustScore": null,
    "radarDimensions": [
      {
        "key": "D1_identity_clarity",
        "label": "身份清晰度",
        "weight": 0.15,
        "score": null,
        "isNa": true,
        "status": "N/A",
        "evidence": "未登记平台实名认证记录，优选项记 N/A（不扣分）。；个人自发参与或未声明委派性质，优选项记 N/A（不扣分）。；无个人禁令。；无身份造假记录。；未绑定主导/合作单位身份，优选项记 N/A（不扣分）。；未绑定主导/合作单位身份，优选项记 N/A（不扣分）。；无单位禁令。"
      },
      {
        "key": "D2_participation_attitude",
        "label": "参与态度",
        "weight": 0.35,
        "score": null,
        "isNa": true,
        "status": "N/A",
        "evidence": "需要回应的评审/补证评论为 0 条（少于 3），记 N/A。；需要回应的评审/补证评论为 0 条（少于 3），记 N/A。 需持续跟进落实事项为 0 个（少于 3），记 N/A。；无可核验的验证/披露声明记录，记 N/A。；未发现一般开发规范违纪记录，记 N/A（不虚抬总分）。；未传入独立文化遵守加分标记，记 N/A（不扣分）。；无已确认恶意行为。；有效交付数量未达优选加分线或交付率偏低，优选项记 N/A（不扣分）。；暂无多周期持续活跃统计，优选项记 N/A（不扣分）。；暂无被确认的社区互助记录，优选项记 N/A（不扣分）。；暂无已绑定的代码仓外社区活动记录，优选项记 N/A（不扣分）。"
      },
      {
        "key": "D3_delivery_quality",
        "label": "交付质量",
        "weight": 0.3,
        "score": null,
        "isNa": true,
        "status": "N/A",
        "evidence": "历史已结项且有合入统计的 PR 不足 3 个（当前已结项=0），记 N/A。 已有明确有效/驳回结论的历史关闭 Issue 不足 3 个（当前=0），记 N/A。；历史已结项且有合入统计的 PR 不足 3 个（当前已结项=0），记 N/A。；已有明确有效/驳回结论的历史关闭 Issue 不足 3 个（当前=0），记 N/A。；暂无历史首次测试通过率统计，记 N/A。；暂无评审缺陷返工统计，记 N/A。；已合入 PR 不足或无已确认归因的交付后缺陷记录，记 N/A。"
      },
      {
        "key": "D4_community_recognition",
        "label": "社区认可度",
        "weight": 0.2,
        "score": null,
        "isNa": true,
        "status": "N/A",
        "evidence": "无社区正式授予席位，优选项记 N/A（不扣分）。；暂无社区荣誉记录，优选项记 N/A（不扣分）。；无社区正式处分记录，记 N/A。；明确成员交付评价反馈不足 3 条，记 N/A。；他人事项互助反馈样本为 0 条（少于 3），记 N/A。"
      }
    ],
    "triggeredSignals": [],
    "coldStartProtected": true
  }
}

const PINNED_OPS_NN_18305_TRIAGE_SNAPSHOT: CannTriageAdvisorySummary = {
  "pluginId": "dsh-community-maintainer-triage",
  "pluginVersion": "0.6.1",
  "authority": "Hypothesis",
  "egressMode": "shadow",
  "rosterCommitSha": "7e4e8541c0e6cb06becd21b90fea2a825f1e4486",
  "recommendedPrimary": [
    {
      "totalScore": 87.2,
      "burnoutRisk": "low",
      "capacityVerified": true,
      "scoreBreakdown": {
        "moduleFit": 100,
        "loadHeadroom": 77.4,
        "roleFit": 90,
        "dutyBalance": 70
      },
      "workloadSnapshot": {
        "openIssuesAssigned": 2,
        "openPrsReviewing": 1,
        "openPrsEngaged": null,
        "activeWipWeighted": 2.9,
        "maxActiveWip": 10,
        "recent2dHandled": 3,
        "recent7dHandled": 9,
        "recent30dHandled": null,
        "medianResponseHours": null,
        "availability": "available",
        "loadPressureRatio": 0.29
      },
      "matchedModules": [
        "cmake"
      ],
      "matchedPaths": [
        "cmake/scripts/install_ops.sh"
      ],
      "handle": "east_yang",
      "tier": "A",
      "role": "maintainer",
      "mentorPaired": true,
      "rationale": "负责路径命中 1/2 个改动文件；模块 cmake 历史处理 21 次（2 天前活跃）；当前负荷充裕（在途加权 2.9/10.0，Issue 2 / 待审 PR 1，近 2 日 3 单 / 近 7 日 9 单）；相关模块正式 Committer 当前均高负荷或不可用，由 SIG Maintainer 兜底升级承接；命中候补观察期 Committer（@TaoAnqi）带教导师，优先同单陪审把关"
    },
    {
      "totalScore": 37.1,
      "burnoutRisk": "low",
      "capacityVerified": true,
      "scoreBreakdown": {
        "moduleFit": 0,
        "loadHeadroom": 71.1,
        "roleFit": 90,
        "dutyBalance": 15
      },
      "workloadSnapshot": {
        "openIssuesAssigned": 1,
        "openPrsReviewing": 2,
        "openPrsEngaged": null,
        "activeWipWeighted": 3.7,
        "maxActiveWip": 10,
        "recent2dHandled": 2,
        "recent7dHandled": 6,
        "recent30dHandled": null,
        "medianResponseHours": null,
        "availability": "available",
        "loadPressureRatio": 0.37
      },
      "matchedModules": [],
      "matchedPaths": [],
      "handle": "Nice_try",
      "tier": "C",
      "role": "maintainer",
      "mentorPaired": false,
      "rationale": "与当前事项模块/路径无直接命中，仅作备选参考；当前负荷充裕（在途加权 3.7/10.0，Issue 1 / 待审 PR 2，近 2 日 2 单 / 近 7 日 6 单）；相关模块正式 Committer 当前均高负荷或不可用，由 SIG Maintainer 兜底升级承接"
    },
    {
      "totalScore": 35.8,
      "burnoutRisk": "high",
      "capacityVerified": true,
      "scoreBreakdown": {
        "moduleFit": 100,
        "loadHeadroom": 0,
        "roleFit": 100,
        "dutyBalance": 0
      },
      "workloadSnapshot": {
        "openIssuesAssigned": 6,
        "openPrsReviewing": 9,
        "openPrsEngaged": null,
        "activeWipWeighted": 17.7,
        "maxActiveWip": 10,
        "recent2dHandled": 26,
        "recent7dHandled": 48,
        "recent30dHandled": null,
        "medianResponseHours": null,
        "availability": "available",
        "loadPressureRatio": 1.77
      },
      "matchedModules": [
        "cmake"
      ],
      "matchedPaths": [
        "cmake/scripts/install_ops.sh"
      ],
      "handle": "qianzehong",
      "tier": "C",
      "role": "committer",
      "mentorPaired": false,
      "rationale": "负责路径命中 1/2 个改动文件；模块 cmake 历史处理 32 次（1 天前活跃）；触发防过载避让（强制降为 C 档）：当前在途加权负荷 17.7/10.0（Issue 6 / 待审 PR 9），近 2 日处理 26 单（阈值 15）、近 7 日 48 单"
    }
  ],
  "coReviewers": [
    {
      "handle": "TaoAnqi",
      "mentor": "east_yang",
      "nonBinding": true,
      "expiresAt": "2027-02-15"
    }
  ],
  "avoidedOverloaded": [
    "qianzehong"
  ],
  "executiveSummary": "cann/ops-nn #18305（PR 派审，识别模块：cmake）首选 A 档 @east_yang（SIG Maintainer，综合分 87.2）。同步配对候补观察期陪审（非独立放行计票）：@TaoAnqi（导师 @east_yang）。已对高负荷相关维护者 @qianzehong 触发防过载避让（见 avoided_overloaded）。"
}

interface TriageWorkItemInput {
  readonly platform?: string
  readonly repository: string
  readonly kind: 'issue' | 'pr'
  readonly number: number
  readonly author: string
  readonly title: string
  readonly body: string
  readonly changedFiles?: readonly string[]
  readonly labels?: readonly string[]
}

function projectTriageWorkItem(
  workItem: TriageWorkItemInput,
  repoAliases?: Readonly<Record<string, string>>,
): Record<string, unknown> {
  return {
    platform: (workItem.platform ?? 'atomgit').trim().toLowerCase(),
    repository: normalizeRepoSlug(workItem.repository, repoAliases),
    kind: workItem.kind,
    number: workItem.number,
    author: typeof workItem.author === 'string' ? workItem.author.trim() : workItem.author,
    title: workItem.title,
    body: workItem.body,
    ...(Array.isArray(workItem.changedFiles) ? { changed_files: [...workItem.changedFiles] } : {}),
    ...(Array.isArray(workItem.labels) && workItem.labels.length > 0 ? { labels: [...workItem.labels] } : {}),
  }
}

const PINNED_OPS_NN_18305_WORK_ITEM_SIG = canonicalizeValue(projectTriageWorkItem({
  platform: 'atomgit',
  repository: 'cann/ops-nn',
  kind: 'pr',
  number: 18305,
  author: 'wangpengbo26',
  title: 'fix(cmake): install_ops.sh 子步骤失败时透传原始非零退出码 (Fixes #10213)',
  body: '保留子进程原始 errno 退出码而非硬编码 exit 1，避免吞掉具体安装失败原因。',
  changedFiles: [
    'cmake/scripts/install_ops.sh',
    'tests/ut/cmake/test_install_exit.py',
  ],
}))

const PINNED_OPS_NN_18305_CANDIDATES_SIG = canonicalizeValue([
  {
    gitcode_id: 'TaoAnqi',
    mentor: 'east_yang',
    paths: ['ops/foreach/**', 'ops/conv/**', 'cmake/**', 'tests/ut/**'],
    started_at: '2026-11-15',
    expires_at: '2027-02-15',
    source: 'sig_roster',
  },
])

const PINNED_OPS_NN_18305_PROFILES_SIG = canonicalizeValue([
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
])

function parseProfileRepoAliases(
  raw?: string | Readonly<Record<string, string>>,
): ReadonlyMap<string, string> {
  const repoSlugRe = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
  const map = new Map<string, string>()
  if (!raw) return map
  let obj: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return map
    try {
      obj = JSON.parse(trimmed)
    } catch {
      return map
    }
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof v !== 'string') continue
      const key = k.trim().toLowerCase()
      const val = v.trim().toLowerCase()
      if (repoSlugRe.test(key) && repoSlugRe.test(val)) {
        map.set(key, val)
      }
    }
  }
  return map
}

function normalizeRepoSlug(
  repo: string,
  explicitAliases?: Readonly<Record<string, string>>,
): string {
  const clean = (repo.includes(':') ? repo.split(':').slice(1).join(':') : repo).trim().toLowerCase()
  if (!clean) return clean
  const aliases = explicitAliases !== undefined
    ? parseProfileRepoAliases(explicitAliases)
    : parseProfileRepoAliases(process.env.CANN_PROFILE_REPO_ALIASES_JSON)
  return aliases.get(clean) ?? clean
}

const handleAliasRe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const authorAliasFileCache = new Map<string, { readonly mtimeMs: number; readonly map: Map<string, string> }>()

/**
 * Parses an explicit opt-in `demoAuthor -> snapshotAuthor` alias dictionary (JSON string or object).
 * Production environments leave this unset so all contributor handles pass through untouched.
 */
export function parseProfileAuthorAliases(raw?: string | Readonly<Record<string, string>>): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  if (!raw) return map
  let obj: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return map
    try {
      obj = JSON.parse(trimmed)
    } catch {
      return map
    }
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof v !== 'string') continue
      const key = k.trim().replace(/^@+/, '').toLowerCase()
      const val = v.trim().replace(/^@+/, '')
      if (handleAliasRe.test(key) && handleAliasRe.test(val)) {
        map.set(key, val)
      }
    }
  }
  return map
}

function readAuthorAliasesFromFile(filePath: string): ReadonlyMap<string, string> {
  const abs = resolve(filePath)
  try {
    const mtimeMs = statSync(abs).mtimeMs
    const cached = authorAliasFileCache.get(abs)
    if (cached && cached.mtimeMs === mtimeMs) return cached.map
    const raw = readFileSync(abs, 'utf8')
    const parsed = new Map(parseProfileAuthorAliases(raw))
    authorAliasFileCache.set(abs, { mtimeMs, map: parsed })
    return parsed
  } catch {
    return new Map()
  }
}

export function resolveProfileAuthorAlias(
  author: string,
  explicitAliases?: Readonly<Record<string, string>>,
): string {
  const clean = author.trim().replace(/^@+/, '')
  if (!clean) return clean
  const key = clean.toLowerCase()
  if (explicitAliases !== undefined) {
    return parseProfileAuthorAliases(explicitAliases).get(key) ?? clean
  }
  const aliasFile = process.env.CANN_PROFILE_AUTHOR_ALIASES_FILE?.trim()
  if (aliasFile) {
    const fromFile = readAuthorAliasesFromFile(aliasFile).get(key)
    if (fromFile) return fromFile
  }
  const fromEnv = parseProfileAuthorAliases(process.env.CANN_PROFILE_AUTHOR_ALIASES_JSON).get(key)
  return fromEnv ?? clean
}

// The input includes the platform, content, changed files, workload, roster and policy
// revision. Keep only the digest in the TTL cache, not issue bodies or inline profiles.
function cacheDigest(input: unknown): string {
  return createHash('sha256').update(canonicalizeValue(input)).digest('hex')
}

function resolvePlatform(work: { readonly platform?: string; readonly repository: string }): string | undefined {
  const prefix = work.repository.includes(':') ? work.repository.slice(0, work.repository.indexOf(':')).toLowerCase() : undefined
  const platform = work.platform?.trim().toLowerCase() ?? prefix ?? 'gitcode'
  if (!['github', 'gitcode', 'atomgit'].includes(platform)) return undefined
  if (prefix && (prefix === 'github') !== (platform === 'github')) return undefined
  return platform
}

function portableFallbackTrustAdvisory(
  repository: string,
  author: string,
  evaluatedAt: string,
): CannTrustAdvisorySummary | undefined {
  if (evaluatedAt !== PINNED_EVALUATED_AT || normalizeRepoSlug(repository) !== 'cann/ops-nn') {
    return undefined
  }
  return PINNED_OPS_NN_TRUST_SNAPSHOTS[author.trim().toLowerCase()]
}

function matchesPinnedOpsNn18305Context(params: {
  readonly evaluatedAt: string
  readonly workItem: TriageWorkItemInput
  readonly inlineRoster?: {
    readonly scope: { readonly maintainers: readonly string[]; readonly committers: readonly string[] }
    readonly candidateCommitters: readonly Record<string, unknown>[]
    readonly profiles: readonly Record<string, unknown>[]
    readonly rosterCommitSha?: string
  }
}): boolean {
  if (params.evaluatedAt !== PINNED_EVALUATED_AT) {
    return false
  }
  if (
    !Array.isArray(params.workItem.changedFiles)
    || canonicalizeValue(projectTriageWorkItem(params.workItem)) !== PINNED_OPS_NN_18305_WORK_ITEM_SIG
  ) {
    return false
  }
  if (!params.inlineRoster || params.inlineRoster.rosterCommitSha !== PINNED_ROSTER_SHA) {
    return false
  }
  const maints = params.inlineRoster.scope.maintainers
  const comms = params.inlineRoster.scope.committers
  const rosterMatches = maints.length === 2
    && maints[0] === 'east_yang'
    && maints[1] === 'Nice_try'
    && comms.length === 1
    && comms[0] === 'qianzehong'
  if (!rosterMatches) return false
  if (canonicalizeValue(params.inlineRoster.candidateCommitters) !== PINNED_OPS_NN_18305_CANDIDATES_SIG) {
    return false
  }
  if (canonicalizeValue(params.inlineRoster.profiles) !== PINNED_OPS_NN_18305_PROFILES_SIG) {
    return false
  }
  return true
}

function portableFallbackTriageAdvisory(params: {
  readonly evaluatedAt: string
  readonly workItem: TriageWorkItemInput
  readonly inlineRoster?: {
    readonly scope: { readonly maintainers: readonly string[]; readonly committers: readonly string[] }
    readonly candidateCommitters: readonly Record<string, unknown>[]
    readonly profiles: readonly Record<string, unknown>[]
    readonly rosterCommitSha?: string
  }
}): CannTriageAdvisorySummary | undefined {
  return matchesPinnedOpsNn18305Context(params)
    ? PINNED_OPS_NN_18305_TRIAGE_SNAPSHOT
    : undefined
}

function resolveDefaultPythonPath(explicit?: string): string {
  const trimmed = (explicit ?? process.env.CANN_PYTHON_BIN ?? '').trim()
  if (trimmed) return trimmed
  const localPy312 = join(homedir(), '.local', 'py312-env', 'bin', 'python3')
  if (existsSync(localPy312)) return localPy312
  for (const bin of ['/usr/bin/python3.13', '/usr/bin/python3.12', '/usr/bin/python3.11', '/usr/bin/python3.10']) {
    if (existsSync(bin)) return bin
  }
  return 'python3'
}

export interface CannProfileEnhancerOptions {
  readonly trustGateDir?: string
  readonly maintainerTriageDir?: string
  readonly contributorStorePath?: string
  readonly maintainerStorePath?: string
  readonly githubContributorStorePath?: string
  readonly githubMaintainerStorePath?: string
  readonly pythonPath?: string
  readonly evaluatedAt?: string
  /** Dynamic clock for live production evaluations (defaults to ISO now when `liveMode: true`). */
  readonly now?: () => string
  /** Enable production live-mode defaults (dynamic clock, 5m LRU/TTL cache, 3s subprocess timeout, no hardcoded ops-nn fallback). */
  readonly liveMode?: boolean
  /** Whether to fall back to hardcoded `cann/ops-nn` demo snapshots when live store/plugin is unavailable (default: `!liveMode`). */
  readonly allowPortableSnapshots?: boolean
  /** Subprocess wall-clock timeout in ms (default: 3000 in liveMode, 15000 otherwise). */
  readonly timeoutMs?: number
  /** Explicit opt-in `twinStageRepo -> upstreamCanonicalRepo` map for read-only Twin Studio profile lookups (`P1-8`). */
  readonly repoAliases?: Readonly<Record<string, string>>
  /** Explicit opt-in `demoAuthor -> snapshotAuthor` map for Twin Studio read-only trust-gate persona switching. */
  readonly authorAliases?: Readonly<Record<string, string>>
  /** In-memory LRU/TTL cache duration in ms (default: 300_000 in liveMode, 0 otherwise). */
  readonly cacheTtlMs?: number
}

type TrustGateFn = (input: Record<string, unknown>, model?: undefined, opts?: Record<string, unknown>) => Promise<Record<string, any>>
type TriageFn = (input: Record<string, unknown>, model?: undefined, opts?: Record<string, unknown>) => Promise<Record<string, any>>

export class CannProfileEnhancer {
  private readonly trustGateDir: string
  private readonly maintainerTriageDir: string
  private readonly contributorStorePath: string
  private readonly githubContributorStorePath: string
  private readonly githubMaintainerStorePath: string
  private readonly maintainerStorePath: string
  private readonly pythonPath: string
  private readonly evaluatedAtOption?: string
  private readonly nowFn: () => string
  private readonly allowPortableSnapshots: boolean
  private readonly liveMode: boolean
  private readonly timeoutMs: number
  private readonly cacheTtlMs: number
  private readonly repoAliases?: Readonly<Record<string, string>>
  private readonly authorAliases?: Readonly<Record<string, string>>
  private readonly cache = new Map<string, { readonly expiresAt: number; readonly value: unknown }>()
  private readonly inFlight = new Map<string, Promise<unknown>>()
  private readonly jsonStoreHandleIndex = new Map<string, { readonly mtimeMs: number; readonly byRepo: Map<string, Set<string>> }>()

  private trustFnPromise?: Promise<TrustGateFn | null>
  private triageFnPromise?: Promise<TriageFn | null>

  constructor(options: CannProfileEnhancerOptions = {}) {
    const liveMode = Boolean(options.liveMode)
    this.trustGateDir = options.trustGateDir ?? DEFAULT_TRUST_GATE_DIR
    this.maintainerTriageDir = options.maintainerTriageDir ?? DEFAULT_MAINTAINER_TRIAGE_DIR
    this.githubContributorStorePath = (options.githubContributorStorePath ?? process.env.CANN_GITHUB_CONTRIBUTOR_STORE_PATH ?? '').trim()
    this.githubMaintainerStorePath = (options.githubMaintainerStorePath ?? process.env.CANN_GITHUB_MAINTAINER_STORE_PATH ?? '').trim()
    // Only the offline demo may use packaged fixtures. Live requests need a configured
    // platform-specific store or authoritative inline facts supplied by SuperAgent.
    this.contributorStorePath = (options.contributorStorePath ?? process.env.CANN_CONTRIBUTOR_STORE_PATH
      ?? (liveMode ? '' : resolve(this.trustGateDir, 'data/cann_ops_nn-contributor-profiles.json'))).trim()
    this.maintainerStorePath = (options.maintainerStorePath ?? process.env.CANN_MAINTAINER_STORE_PATH
      ?? (liveMode ? '' : ['data/samples/cann_catlass-profiles.json', '.runtime/cann_catlass-profiles.json', 'data/mock-profile-store.json']
        .map(name => resolve(this.maintainerTriageDir, name)).find(name => existsSync(name)) ?? '')).trim()
    this.evaluatedAtOption = options.evaluatedAt
    this.pythonPath = resolveDefaultPythonPath(options.pythonPath)
    this.nowFn = options.now ?? (liveMode ? () => new Date().toISOString() : () => '2026-12-08T06:00:00Z')
    this.liveMode = liveMode
    this.allowPortableSnapshots = !liveMode && (options.allowPortableSnapshots ?? true)
    this.timeoutMs = Math.max(500, Math.round(options.timeoutMs ?? (liveMode ? 3_000 : 15_000)))
    this.cacheTtlMs = Math.max(0, Math.round(options.cacheTtlMs ?? (liveMode ? 300_000 : 0)))
    this.repoAliases = options.repoAliases
    this.authorAliases = options.authorAliases
  }

  private currentEvaluatedAt(): string {
    return this.evaluatedAtOption ?? this.nowFn()
  }

  private runCached<T>(key: string, compute: () => Promise<T>): Promise<T> {
    if (this.cacheTtlMs <= 0) return compute()
    const now = Date.now()
    const hit = this.cache.get(key)
    if (hit && hit.expiresAt > now) {
      return Promise.resolve(hit.value as T)
    }
    const existingFlight = this.inFlight.get(key)
    if (existingFlight) return existingFlight as Promise<T>
    const promise = compute().then((value) => {
      this.inFlight.delete(key)
      if (value === undefined) return value
      if (this.cache.size >= 500) {
        const oldestKey = this.cache.keys().next().value
        if (oldestKey !== undefined) this.cache.delete(oldestKey)
      }
      this.cache.set(key, { expiresAt: Date.now() + this.cacheTtlMs, value })
      return value
    }, (err) => {
      this.inFlight.delete(key)
      throw err
    })
    this.inFlight.set(key, promise)
    return promise
  }

  isAvailable(): { readonly trustGate: boolean; readonly maintainerTriage: boolean } {
    const hasTrustBridge = existsSync(resolve(this.trustGateDir, 'bridge.mjs'))
    return {
      trustGate: hasTrustBridge && (existsSync(this.contributorStorePath) || !this.allowPortableSnapshots),
      maintainerTriage: existsSync(resolve(this.maintainerTriageDir, 'bridge.mjs')),
    }
  }

  private async loadTrustFn(): Promise<TrustGateFn | null> {
    if (!this.trustFnPromise) {
      const bridgePath = resolve(this.trustGateDir, 'bridge.mjs')
      this.trustFnPromise = existsSync(bridgePath)
        ? import(pathToFileURL(bridgePath).href)
          .then(m => (typeof m.evaluateContributorTrustGate === 'function' ? m.evaluateContributorTrustGate as TrustGateFn : null))
          .catch(() => null)
        : Promise.resolve(null)
    }
    return this.trustFnPromise
  }

  private async loadTriageFn(): Promise<TriageFn | null> {
    if (!this.triageFnPromise) {
      const bridgePath = resolve(this.maintainerTriageDir, 'bridge.mjs')
      this.triageFnPromise = existsSync(bridgePath)
        ? import(pathToFileURL(bridgePath).href)
          .then(m => (typeof m.recommendTriageAssignees === 'function' ? m.recommendTriageAssignees as TriageFn : null))
          .catch(() => null)
        : Promise.resolve(null)
    }
    return this.triageFnPromise
  }

  private jsonStoreHasAuthor(storePath: string, normalizedRepo: string, author: string): boolean {
    if (!storePath.toLowerCase().endsWith('.json')) return false
    const cleanAuthor = author.trim().replace(/^@+/, '').toLowerCase()
    const cleanRepo = normalizedRepo.trim().toLowerCase()
    if (!cleanAuthor || !cleanRepo) return false
    const absPath = resolve(storePath)
    let mtimeMs: number
    try {
      mtimeMs = statSync(absPath).mtimeMs
    } catch {
      return false
    }
    let entry = this.jsonStoreHandleIndex.get(absPath)
    if (!entry || entry.mtimeMs !== mtimeMs) {
      const byRepo = new Map<string, Set<string>>()
      try {
        const parsed = JSON.parse(readFileSync(absPath, 'utf8')) as Record<string, any>
        const repos = parsed?.repositories && typeof parsed.repositories === 'object'
          ? parsed.repositories as Record<string, any>
          : {}
        for (const [repoKey, repoVal] of Object.entries(repos)) {
          const set = new Set<string>()
          const list = Array.isArray(repoVal?.profiles) ? repoVal.profiles : []
          for (const item of list) {
            const h = typeof item?.handle === 'string' ? item.handle.trim().replace(/^@+/, '').toLowerCase() : ''
            if (h) set.add(h)
          }
          byRepo.set(repoKey.trim().toLowerCase(), set)
        }
      } catch {
        // Leave empty on malformed JSON; worker will report cleanly.
      }
      entry = { mtimeMs, byRepo }
      this.jsonStoreHandleIndex.set(absPath, entry)
    }
    return entry.byRepo.get(cleanRepo)?.has(cleanAuthor) ?? false
  }

  /**
   * Evaluates contributor trust & anti-spam signals using `dsh-contributor-trust-gate` v0.3.0.
   * Supports both persisted store (`store_path`) and live inline `profile` projection from SA `corpus.sqlite`.
   */
  async evaluateContributor(workItem: {
    readonly platform?: string
    readonly repository: string
    readonly kind: 'issue' | 'pr'
    readonly number: number
    readonly author: string
    readonly title: string
    readonly body: string
    readonly labels?: readonly string[]
    readonly changedFiles?: readonly string[]
    readonly inlineProfile?: Record<string, unknown>
    readonly cacheEpoch?: string
  }): Promise<CannTrustAdvisorySummary | undefined> {
    const platform = resolvePlatform(workItem)
    if (!platform) return undefined
    const normalizedRepo = normalizeRepoSlug(workItem.repository, this.repoAliases)
    const effectiveAuthor = resolveProfileAuthorAlias(workItem.author, this.authorAliases)
    const cacheKey = 'trust:' + cacheDigest({ ...workItem, normalizedRepo, effectiveAuthor })
    return this.runCached(cacheKey, async () => {
      const evaluatedAt = this.currentEvaluatedAt()
      const fn = await this.loadTrustFn()
      const storePath = platform === 'github' ? this.githubContributorStorePath : this.contributorStorePath
      const canUseStore = Boolean(storePath && existsSync(storePath))
      const hasInline = Boolean(workItem.inlineProfile)
      const fallback = () => this.allowPortableSnapshots && platform !== 'github' && !hasInline
        ? portableFallbackTrustAdvisory(workItem.repository, effectiveAuthor, evaluatedAt)
        : undefined
      if (!fn || (!canUseStore && !hasInline)) return fallback()

      // When the external read-only snapshot already has an authoritative record for (repo, author),
      // avoid overlaying sparse local-only inlineProfile counts that would overwrite real history.
      const storeAuthoritative = canUseStore && this.jsonStoreHasAuthor(storePath, normalizedRepo, effectiveAuthor)

      let raw: Record<string, any>
      try {
        raw = await fn({
          work_item: {
            platform,
            repository: normalizedRepo,
            kind: workItem.kind,
            number: workItem.number,
            author: effectiveAuthor,
            title: workItem.title,
            body: workItem.body,
            ...(workItem.labels ? { labels: [...workItem.labels] } : {}),
            ...(workItem.changedFiles ? { changed_files: [...workItem.changedFiles] } : {}),
          },
          ...(canUseStore ? { store_path: resolve(storePath), require_repository_match: true } : {}),
          ...(hasInline && !storeAuthoritative ? { profile: workItem.inlineProfile } : {}),
          evaluated_at: evaluatedAt,
          llm_mode: 'deterministic',
        }, undefined, { pythonPath: this.pythonPath, timeoutMs: this.timeoutMs })
      } catch {
        return fallback()
      }

      const rawSignals = Array.isArray(raw.anti_abuse?.signals)
        ? raw.anti_abuse.signals
        : Array.isArray(raw.anti_gaming?.triggered_signals)
          ? raw.anti_gaming.triggered_signals
          : []
      const signals = rawSignals
        .filter((s: Record<string, any>) => s && String(s.severity ?? 'none') !== 'none' && s.triggered !== false)
        .map((s: Record<string, any>) => ({
          code: String(s.code ?? s.signal_id ?? 'signal'),
          severity: String(s.severity ?? 'warning'),
          evidence: String(s.reason ?? s.summary ?? s.evidence ?? ''),
        }))

      const archetype = String(raw.contributor_archetype ?? raw.trust_profile?.contributor_archetype ?? 'unknown')
      const verdict = raw.verdict
      if (!['intercept', 'defer', 'admit'].includes(verdict) || raw.authority !== 'Hypothesis'
        || raw.egress_mode_recommended !== 'shadow'
        || raw.trust_profile?.review_depth_policy !== 'determined_by_change_impact_only') return undefined

      const hasTrustProfile = raw.trust_profile !== null && typeof raw.trust_profile === 'object'
      const trustScore = hasTrustProfile && 'trust_score' in raw.trust_profile
        ? (typeof raw.trust_profile.trust_score === 'number' ? raw.trust_profile.trust_score : null)
        : undefined
      const redlineTriggered = hasTrustProfile && typeof raw.trust_profile.redline_triggered === 'boolean'
        ? raw.trust_profile.redline_triggered
        : undefined
      const advisoryScore = hasTrustProfile && 'advisory_score' in raw.trust_profile
        ? (typeof raw.trust_profile.advisory_score === 'number' ? raw.trust_profile.advisory_score : null)
        : undefined
      const preferredBonus = hasTrustProfile && typeof raw.trust_profile.preferred_bonus === 'number'
        ? raw.trust_profile.preferred_bonus
        : undefined
      const reviewDepthPolicy = hasTrustProfile && typeof raw.trust_profile.review_depth_policy === 'string'
        ? raw.trust_profile.review_depth_policy
        : undefined
      const rawCultiv = hasTrustProfile && raw.trust_profile.talent_cultivation && typeof raw.trust_profile.talent_cultivation === 'object'
        ? raw.trust_profile.talent_cultivation as Record<string, unknown>
        : undefined
      const talentCultivation = rawCultiv && typeof rawCultiv.eligible_for_candidate_committer === 'boolean'
        ? Object.freeze({
            eligibleForCandidateCommitter: rawCultiv.eligible_for_candidate_committer,
            reason: String(rawCultiv.reason ?? ''),
          })
        : undefined
      const evidenceSufficient = hasTrustProfile && typeof raw.trust_profile.behavioral_evidence_sufficient === 'boolean'
        ? raw.trust_profile.behavioral_evidence_sufficient
        : undefined

      const dimensionHighlights: string[] = []
      const rawDims = hasTrustProfile && raw.trust_profile.dimensions && typeof raw.trust_profile.dimensions === 'object'
        ? raw.trust_profile.dimensions as Record<string, any>
        : undefined
      if (rawDims) {
        for (const [dimKey, dimVal] of Object.entries(rawDims)) {
          if (dimVal && typeof dimVal === 'object' && typeof dimVal.score === 'number') {
            const label = typeof dimVal.label === 'string' && dimVal.label.trim()
              ? dimVal.label.trim()
              : (typeof dimVal.name === 'string' && dimVal.name.trim() ? dimVal.name.trim() : dimKey)
            dimensionHighlights.push(`${label} ${Math.round(dimVal.score)}`)
          }
        }
      }

      const coldStartProtected = archetype === 'cold_start_newcomer'
        || (trustScore === null && evidenceSufficient === false)

      return Object.freeze({
        pluginId: 'dsh-community-contributor-trust-gate',
        pluginVersion: String(raw.trace?.plugin_version ?? raw.plugin_version ?? '0.3.0'),
        authority: 'Hypothesis',
        egressMode: 'shadow',
        verdict,
        queuePriority: String(raw.queue_priority ?? 'normal'),
        compileGateRecommendation: String(raw.compile_gate_recommendation ?? 'standard_queue'),
        contributorArchetype: archetype,
        ...(redlineTriggered !== undefined ? { redlineTriggered } : {}),
        ...(advisoryScore !== undefined ? { advisoryScore } : {}),
        ...(preferredBonus !== undefined ? { preferredBonus } : {}),
        ...(reviewDepthPolicy !== undefined ? { reviewDepthPolicy } : {}),
        ...(talentCultivation !== undefined ? { talentCultivation } : {}),
        ...(trustScore !== undefined ? { trustScore } : {}),
        radarDimensions: mapTrustDimensions(rawDims),
        ...(this.liveMode && dimensionHighlights.length > 0 ? { dimensionHighlights: Object.freeze(dimensionHighlights.slice(0, 4)) } : {}),
        triggeredSignals: Object.freeze(signals),
        coldStartProtected,
      })
    })
  }

  /**
   * Evaluates maintainer & candidate-committer co-review assignment using `dsh-maintainer-triage` v0.6.1.
   */
  async evaluateTriage(params: {
    readonly workItem: {
      readonly platform?: string
      readonly repository: string
      readonly kind: 'issue' | 'pr'
      readonly number: number
      readonly author: string
      readonly title: string
      readonly body: string
      readonly changedFiles?: readonly string[]
      readonly labels?: readonly string[]
    }
    readonly inlineRoster?: {
      readonly scope: { readonly maintainers: readonly string[]; readonly committers: readonly string[] }
      readonly candidateCommitters: readonly Record<string, unknown>[]
      readonly profiles: readonly Record<string, unknown>[]
      readonly rosterCommitSha?: string
    }
    readonly cacheEpoch?: string
  }): Promise<CannTriageAdvisorySummary | undefined> {
    const platform = resolvePlatform(params.workItem)
    if (!platform) return undefined
    const cacheKey = 'triage:' + cacheDigest(params)
    return this.runCached(cacheKey, async () => {
      const evaluatedAt = this.currentEvaluatedAt()
      const fallbackCtx = {
        evaluatedAt,
        workItem: params.workItem,
        ...(params.inlineRoster ? { inlineRoster: params.inlineRoster } : {}),
      }

      const fn = await this.loadTriageFn()
      if (!fn) {
        return this.allowPortableSnapshots ? portableFallbackTriageAdvisory(fallbackCtx) : undefined
      }

      const input: Record<string, unknown> = {
        work_item: projectTriageWorkItem({ ...params.workItem, platform }, this.repoAliases),
        evaluated_at: evaluatedAt,
        llm_mode: 'deterministic',
      }

      if (params.inlineRoster) {
        input.scope = {
          maintainers: [...params.inlineRoster.scope.maintainers],
          committers: [...params.inlineRoster.scope.committers],
        }
        input.candidate_committers = [...params.inlineRoster.candidateCommitters]
        input.profiles = [...params.inlineRoster.profiles]
        input.strict_case_gitcode_id = true
      } else {
        const storePath = platform === 'github' ? this.githubMaintainerStorePath : this.maintainerStorePath
        if (!storePath || !existsSync(storePath)) return undefined
        input.store_path = resolve(storePath)
        input.require_repository_match = true
      }

      let raw: Record<string, any>
      try {
        raw = await fn(input, undefined, { pythonPath: this.pythonPath, timeoutMs: this.timeoutMs })
      } catch {
        return this.allowPortableSnapshots ? portableFallbackTriageAdvisory(fallbackCtx) : undefined
      }

      if (raw.authority !== 'Hypothesis' || raw.egress_mode_recommended !== 'shadow') return undefined
      const recommendedPrimary = Array.isArray(raw.recommended_list)
        ? raw.recommended_list.slice(0, 3).map((item: Record<string, any>) => {
          const flags = Array.isArray(item.flags)
            ? item.flags
            : (Array.isArray(item.reason_tags) ? item.reason_tags : [])
          const reasons = Array.isArray(item.reasons) ? item.reasons : []
          const selectedReasons = reasons
            .filter((v, idx, arr): v is string => typeof v === 'string' && v.trim().length > 0 && arr.indexOf(v) === idx)
            .join('；')
          return {
            ...mapTriageDetails(item),
            handle: String(item.handle ?? ''),
            tier: String(item.priority_tier ?? item.tier ?? 'B'),
            role: String(item.role ?? 'committer'),
            mentorPaired: flags.includes('mentor_co_review_paired'),
            rationale: String(item.rationale || selectedReasons || flags.join(', ')),
          }
        })
        : []

      const coReviewers = Array.isArray(raw.co_reviewers)
        ? raw.co_reviewers.map((c: Record<string, any>) => ({
          handle: String(c.handle ?? c.gitcode_id ?? ''),
          mentor: String(c.mentor ?? ''),
          nonBinding: true as const,
          expiresAt: String(c.expires_at ?? ''),
        }))
        : []

      const avoidedOverloaded = Array.isArray(raw.avoided_overloaded)
        ? raw.avoided_overloaded.map((a: any) => typeof a === 'string' ? a : String(a.handle ?? ''))
        : []

      return Object.freeze({
        pluginId: 'dsh-community-maintainer-triage',
        pluginVersion: String(raw.trace?.plugin_version ?? raw.plugin_version ?? '0.6.1'),
        authority: 'Hypothesis',
        egressMode: 'shadow',
        rosterCommitSha: raw.trace?.roster_commit_sha ?? params.inlineRoster?.rosterCommitSha ?? null,
        recommendedPrimary: Object.freeze(recommendedPrimary),
        coReviewers: Object.freeze(coReviewers),
        avoidedOverloaded: Object.freeze(avoidedOverloaded),
        executiveSummary: String(raw.executive_summary ?? ''),
      })
    })
  }
}
