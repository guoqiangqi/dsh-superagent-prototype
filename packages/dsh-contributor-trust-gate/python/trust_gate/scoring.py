"""Deterministic 4-Dimension (T1..T8) × 3-Tier (redline / advisory / preferred) contributor trust calculator,
S1..S6 anti-abuse engine, talent cultivation evaluator, and 3-tier admission gate (v0.3.0).

Strictly aligned with `可信画像设计(4).md`:
1. Four top-level dimensions:
   - D1_identity_clarity (身份清晰度): T1 个人身份 (T1.1-T1.4), T2 所属单位 (T2.1-T2.3)
   - D2_participation_attitude (参与态度): T3 响应跟进 (T3.1-T3.2), T4 诚信守规 (T4.1-T4.4), T5 社区投入 (T5.1-T5.4)
   - D3_delivery_quality (交付质量 · 不设红线): T6 交付可靠性 (T6.1-T6.4, PR + Issue dual-track)
   - D4_community_recognition (社区认可度 · 不设红线): T7 正式评价 (T7.1-T7.3), T8 成员反馈 (T8.1-T8.2)
2. Three-tier evaluation:
   - 红线项 (redline): T1.3 个人禁令, T1.4 身份造假, T2.3 单位禁令, T4.4 恶意行为 — positive scores NEVER offset redlines.
   - 建议项 (advisory): adjusts CI & review queue priority; flaws never trigger direct intercept.
   - 优选项 (preferred): positive bonus when present; zero penalty when absent (protects cold-start newcomers).
3. Review depth invariant: high trust NEVER relaxes review depth (`determined_by_change_impact_only`).
"""

from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Any

from .errors import TrustGateError
from .models import ContributorProfile, StaticCheckContext, TrustGatePolicy, WorkItem


def utf16_code_unit_offset(text: str, codepoint_index: int) -> int:
    """Convert Python Unicode code-point offset to JS UTF-16 code-unit offset."""
    prefix = text[:codepoint_index]
    return len(prefix.encode("utf-16-le")) // 2


def exponential_time_decay_weight(age_days: float, half_life_days: float | None) -> float:
    """Return recency weight in (0, 1]; returns 1.0 when half_life_days is None."""
    if half_life_days is None or half_life_days <= 0:
        return 1.0
    clamped = max(0.0, float(age_days))
    return math.exp(-math.log(2.0) * clamped / float(half_life_days))


def _tier_label(score: float | None, *, redline: bool = False) -> str:
    if redline:
        return "redline"
    if score is None:
        return "N/A"
    if score >= 80.0:
        return "high"
    if score >= 40.0:
        return "medium"
    return "low"


@dataclass(frozen=True)
class SubMetricScore:
    name: str
    indicator: str  # T1 .. T8
    level: str  # redline | advisory | preferred
    score: int | None  # 100 | 80 | 60 | 20 | 0 (redline) | None (N/A)
    tier: str  # redline | high | medium | low | N/A
    evidence: str
    triggered_redline: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "indicator": self.indicator,
            "level": self.level,
            "score": self.score,
            "tier": self.tier,
            "triggered_redline": self.triggered_redline,
            "evidence": self.evidence,
        }


@dataclass(frozen=True)
class DimensionScore:
    dimension: str
    label: str
    weight: float
    score: float | None
    advisory_score: float | None
    preferred_score: float | None
    redline_triggered: bool
    tier: str
    sub_metrics: tuple[SubMetricScore, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "dimension": self.dimension,
            "label": self.label,
            "weight": self.weight,
            "score": round(self.score, 2) if self.score is not None else None,
            "advisory_score": round(self.advisory_score, 2) if self.advisory_score is not None else None,
            "preferred_score": round(self.preferred_score, 2) if self.preferred_score is not None else None,
            "redline_triggered": self.redline_triggered,
            "tier": self.tier,
            "sub_metrics": [m.to_dict() for m in self.sub_metrics],
        }


def _build_dimension(
    dimension: str,
    label: str,
    weight: float,
    subs: tuple[SubMetricScore, ...],
) -> DimensionScore:
    redline_hit = any(s.triggered_redline for s in subs)
    adv_vals = [float(s.score) for s in subs if s.level == "advisory" and s.score is not None]
    pref_vals = [float(s.score) for s in subs if s.level == "preferred" and s.score is not None]
    adv_mean = (sum(adv_vals) / len(adv_vals)) if adv_vals else None
    pref_mean = (sum(pref_vals) / len(pref_vals)) if pref_vals else None

    if redline_hit:
        dim_score: float | None = 0.0
    elif adv_mean is not None and pref_mean is not None:
        dim_score = min(100.0, adv_mean * 0.8 + pref_mean * 0.2) if adv_mean >= 40.0 else adv_mean
    elif adv_mean is not None:
        dim_score = adv_mean
    elif pref_mean is not None:
        dim_score = pref_mean
    else:
        dim_score = None

    return DimensionScore(
        dimension=dimension,
        label=label,
        weight=weight,
        score=dim_score,
        advisory_score=adv_mean,
        preferred_score=pref_mean,
        redline_triggered=redline_hit,
        tier=_tier_label(dim_score, redline=redline_hit),
        sub_metrics=subs,
    )


def _select_rate(
    *,
    decayed_rate: float | None,
    profile_half_life: float | None,
    policy_half_life: float | None,
    numerator: int | None,
    denominator: int,
    metric_label: str,
) -> tuple[float | None, str]:
    """Select decayed rate when half-life matches, equal-weight ratio when half_life is None, or error on uncomputable mismatch (#05)."""
    if policy_half_life is None:
        if numerator is not None and denominator > 0:
            return numerator / denominator, "等权"
        if decayed_rate is not None and profile_half_life is None:
            return decayed_rate, "等权"
        raise TrustGateError(
            f"{metric_label} 请求等权计算（time_decay_half_life_days=null），但画像缺少原始分子计数。",
            code="input_error",
        )

    if profile_half_life is None:
        raise TrustGateError(
            f"{metric_label} 画像为等权聚合快照（decay_half_life_days_used=null），不能在数值半衰期策略（{policy_half_life:g}d）下冒充时间衰减结果；请传 time_decay_half_life_days=null 或按对应半衰期重跑同步。",
            code="input_error",
        )
    if abs(profile_half_life - policy_half_life) >= 1e-6:
        raise TrustGateError(
            f"{metric_label} 预聚合半衰期（{profile_half_life:g}d）与请求策略（{policy_half_life:g}d）不一致，请重跑同步或传 null 使用等权计数。",
            code="input_error",
        )
    if decayed_rate is not None:
        return decayed_rate, f"半衰期 {policy_half_life:g}d 加权"
    if numerator is not None and denominator > 0:
        return numerator / denominator, "原始计数比例"

    return None, "无可用分子"


def evaluate_anti_abuse_signals(
    profile: ContributorProfile | None,
    policy: TrustGatePolicy,
) -> dict[str, Any]:
    """Run S1..S6 deterministic anti-abuse / machine points-farming detectors grounded in cann/ops-nn empirical patterns."""
    signals: list[dict[str, Any]] = []
    if profile is None:
        return {
            "risk_level": "none",
            "critical_count": 0,
            "primary_critical_count": 0,
            "warning_count": 0,
            "triggered_codes": [],
            "critical_codes": [],
            "warning_codes": [],
            "signals": [],
            "evidence_samples": [],
        }

    # S1: Machine burst submission cadence
    s1_sev = "none"
    if (
        profile.max_24h_submissions >= policy.burst_24h_critical
        or profile.sub_2min_intervals_count >= policy.sub_2min_critical
        or profile.paired_self_issue_pr_burst_count >= 5
    ):
        s1_sev = "critical"
    elif (
        profile.max_24h_submissions >= policy.burst_24h_warning
        or profile.sub_2min_intervals_count >= policy.sub_2min_warning
    ):
        s1_sev = "warning"
    signals.append(
        {
            "code": "S1_machine_burst",
            "severity": s1_sev,
            "metrics": {
                "max_24h_submissions": profile.max_24h_submissions,
                "sub_2min_intervals_count": profile.sub_2min_intervals_count,
                "paired_self_issue_pr_burst_count": profile.paired_self_issue_pr_burst_count,
            },
            "reason": (
                f"单日峰值提交 {profile.max_24h_submissions} 单，单日同类型 <2 分钟连续提交 {profile.sub_2min_intervals_count} 次"
                + (
                    f"，独立一对一自提 Issue 秒配 PR {profile.paired_self_issue_pr_burst_count} 组。"
                    if profile.paired_self_issue_pr_burst_count
                    else "。"
                )
            ),
        }
    )

    # S2: SIG open quota throttling / repeated submission under restriction
    open_iss = profile.open_issues_count or 0
    open_pr = profile.open_prs_count or 0
    at_cap = open_iss >= policy.sig_open_issues_cap or open_pr >= policy.sig_open_prs_cap
    s2_sev = "none"
    if profile.quota_throttled_count >= policy.quota_throttled_critical or (profile.quota_throttled_count >= 1 and at_cap):
        s2_sev = "critical"
    elif profile.quota_throttled_count >= 1 or at_cap:
        s2_sev = "warning"
    signals.append(
        {
            "code": "S2_quota_throttled",
            "severity": s2_sev,
            "metrics": {
                "quota_throttled_count": profile.quota_throttled_count,
                "open_issues_count": open_iss,
                "open_prs_count": open_pr,
                "at_or_above_sig_cap": at_cap,
            },
            "reason": (
                f"历史因触发 SIG 在途上限被维护者限流关单 {profile.quota_throttled_count} 单；"
                f"当前在途 Open Issue {open_iss}/{policy.sig_open_issues_cap}、Open PR {open_pr}/{policy.sig_open_prs_cap}。"
            ),
        }
    )

    # S3: Mass low-yield / rejected graveyard
    closed_prs = profile.closed_prs_total or 0
    has_pr_outcome_counts = (
        profile.closed_unmerged_prs_count is not None or profile.merged_prs_count is not None
    )
    if closed_prs > 0 and has_pr_outcome_counts:
        unmerged_prs = (
            profile.closed_unmerged_prs_count
            if profile.closed_unmerged_prs_count is not None
            else max(0, closed_prs - (profile.merged_prs_count or 0))
        )
        pr_unmerged_rate = unmerged_prs / closed_prs
    else:
        unmerged_prs = 0
        pr_unmerged_rate = 0.0

    decided_iss = profile.decided_issues_count or 0
    has_iss_outcome_counts = (
        profile.rejected_or_throttled_issues_count is not None or profile.valid_issues_count is not None
    )
    if decided_iss > 0 and has_iss_outcome_counts:
        rej_iss = (
            profile.rejected_or_throttled_issues_count
            if profile.rejected_or_throttled_issues_count is not None
            else max(0, decided_iss - (profile.valid_issues_count or 0))
        )
        iss_rej_rate = rej_iss / decided_iss
    else:
        rej_iss = 0
        iss_rej_rate = 0.0

    s3_sev = "none"
    if (
        has_pr_outcome_counts
        and closed_prs >= policy.graveyard_min_closed_prs_critical
        and pr_unmerged_rate >= policy.graveyard_pr_unmerged_rate_critical
    ) or (
        has_iss_outcome_counts
        and decided_iss >= policy.graveyard_min_decided_issues_critical
        and iss_rej_rate >= policy.graveyard_issue_reject_rate_critical
    ):
        s3_sev = "critical"
    elif (
        has_pr_outcome_counts
        and closed_prs >= policy.graveyard_min_closed_prs_warning
        and pr_unmerged_rate >= policy.graveyard_pr_unmerged_rate_warning
    ) or (
        has_iss_outcome_counts
        and decided_iss >= policy.graveyard_min_decided_issues_warning
        and iss_rej_rate >= policy.graveyard_issue_reject_rate_warning
    ):
        s3_sev = "warning"
    signals.append(
        {
            "code": "S3_low_yield_graveyard",
            "severity": s3_sev,
            "metrics": {
                "closed_prs_total": closed_prs,
                "closed_unmerged_prs_count": unmerged_prs if has_pr_outcome_counts else None,
                "pr_unmerged_rate": round(pr_unmerged_rate, 4) if has_pr_outcome_counts else None,
                "decided_issues_count": decided_iss,
                "rejected_or_throttled_issues_count": rej_iss if has_iss_outcome_counts else None,
                "issue_reject_rate": round(iss_rej_rate, 4) if has_iss_outcome_counts else None,
            },
            "reason": (
                f"已结项 PR {closed_prs} 个中未合入关闭 {unmerged_prs if has_pr_outcome_counts else '未知'} 个（未合入率 {pr_unmerged_rate * 100:.1f}%）；"
                f"有明确结论的关闭 Issue {decided_iss} 个中被驳回/冗余占CI/限流清理 {rej_iss if has_iss_outcome_counts else '未知'} 个（废单率 {iss_rej_rate * 100:.1f}%）。"
            ),
        }
    )

    # S4: Automated /compile command hammering & cron polling
    s4_sev = "none"
    if (
        profile.max_compile_cmds_single_pr_no_commit >= policy.compile_repeat_critical
        or profile.hourly_cron_compile_detected
    ):
        s4_sev = "critical"
    elif (
        profile.max_compile_cmds_single_pr_no_commit >= policy.compile_repeat_warning
        or profile.fast_auto_compile_count >= policy.fast_auto_compile_warning
    ):
        s4_sev = "warning"
    signals.append(
        {
            "code": "S4_compile_command_abuse",
            "severity": s4_sev,
            "metrics": {
                "max_compile_cmds_single_pr_no_commit": profile.max_compile_cmds_single_pr_no_commit,
                "fast_auto_compile_count": profile.fast_auto_compile_count,
                "hourly_cron_compile_detected": profile.hourly_cron_compile_detected,
            },
            "reason": (
                f"单 PR 无新代码推送连刷 /compile 峰值 {profile.max_compile_cmds_single_pr_no_commit} 次，"
                f"建单秒刷 /compile {profile.fast_auto_compile_count} 次，"
                f"密集整点定时轮询刷门禁={'是' if profile.hourly_cron_compile_detected else '否'}。"
            ),
        }
    )

    # S5: Homogeneous template-cloning swarm
    tpl_size = profile.largest_template_cluster_size
    tpl_rej = profile.largest_template_cluster_reject_rate if profile.largest_template_cluster_reject_rate is not None else 0.0
    s5_sev = "none"
    if tpl_size >= policy.template_cluster_critical and tpl_rej >= policy.template_cluster_reject_rate_critical:
        s5_sev = "critical"
    elif tpl_size >= policy.template_cluster_warning and tpl_rej >= 0.40:
        s5_sev = "warning"
    signals.append(
        {
            "code": "S5_template_cloning",
            "severity": s5_sev,
            "metrics": {
                "largest_template_cluster_size": tpl_size,
                "largest_template_cluster_reject_rate": round(tpl_rej, 4),
                "largest_template_pattern": profile.largest_template_pattern,
            },
            "reason": (
                f"最大同骨架模板批量提交簇规模 {tpl_size} 单（簇内已证实未合入/驳回率 {tpl_rej * 100:.1f}%）"
                + (f"，典型骨架：{profile.largest_template_pattern}" if profile.largest_template_pattern else "")
                + "。"
            ),
        }
    )

    # S6: Cross-repo points farming footprint (corroborator / amplifier only)
    s6_sev = "none"
    farming_repos_n = len(profile.cross_repo_farming_repos)
    if profile.max_24h_forked_repos >= policy.cross_repo_forks_24h_critical and farming_repos_n >= 2:
        s6_sev = "critical"
    elif profile.max_24h_forked_repos >= policy.cross_repo_forks_24h_warning or farming_repos_n >= 2:
        s6_sev = "warning"
    signals.append(
        {
            "code": "S6_cross_repo_farming",
            "severity": s6_sev,
            "metrics": {
                "max_24h_forked_repos": profile.max_24h_forked_repos,
                "cross_repo_farming_repos": list(profile.cross_repo_farming_repos),
            },
            "reason": (
                f"近期公开跨仓摘要显示单日集中批量 Fork 峰值 {profile.max_24h_forked_repos} 个仓库，"
                f"外仓出现高频/秒刷异常行为的仓库 {farming_repos_n} 个"
                + (f"（{', '.join(profile.cross_repo_farming_repos[:4])}）" if farming_repos_n else "")
                + "。"
            ),
        }
    )

    crit_codes = [s["code"] for s in signals if s["severity"] == "critical"]
    warn_codes = [s["code"] for s in signals if s["severity"] == "warning"]

    primary_crit_count = sum(1 for c in crit_codes if c != "S6_cross_repo_farming")
    substantive_crit_codes = [c for c in crit_codes if c not in ("S1_machine_burst", "S6_cross_repo_farming")]
    non_cadence_warnings = [c for c in warn_codes if c not in ("S1_machine_burst", "S6_cross_repo_farming")]
    has_repo_quality_or_abuse_signal = bool(substantive_crit_codes or non_cadence_warnings)

    if len(crit_codes) >= 2 and primary_crit_count >= 1 and (primary_crit_count >= 2 or has_repo_quality_or_abuse_signal):
        risk_level = "critical"
    elif primary_crit_count == 1 and len(warn_codes) >= 2 and has_repo_quality_or_abuse_signal:
        risk_level = "critical"
    elif substantive_crit_codes or (len(crit_codes) >= 2) or (len(crit_codes) == 1 and non_cadence_warnings) or len(non_cadence_warnings) >= 2:
        risk_level = "elevated"
    elif len(crit_codes) >= 1 or len(warn_codes) >= 1:
        risk_level = "watch"
    else:
        risk_level = "none"

    return {
        "risk_level": risk_level,
        "critical_count": len(crit_codes),
        "primary_critical_count": primary_crit_count,
        "warning_count": len(warn_codes),
        "triggered_codes": crit_codes + warn_codes,
        "critical_codes": crit_codes,
        "warning_codes": warn_codes,
        "signals": signals,
        "evidence_samples": list(profile.evidence_samples[:12]),
    }


def compute_trust_dimensions(
    profile: ContributorProfile | None,
    policy: TrustGatePolicy,
    *,
    anti_abuse: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute 4-Dimension (T1..T8) × 3-Tier (redline / advisory / preferred) contributor trust profile."""
    if profile is None:
        empty_dims = (
            DimensionScore("D1_identity_clarity", "身份清晰度", policy.weight_d1_identity_clarity, None, None, None, False, "N/A", ()),
            DimensionScore("D2_participation_attitude", "参与态度", policy.weight_d2_participation_attitude, None, None, None, False, "N/A", ()),
            DimensionScore("D3_delivery_quality", "交付质量", policy.weight_d3_delivery_quality, None, None, None, False, "N/A", ()),
            DimensionScore("D4_community_recognition", "社区认可度", policy.weight_d4_community_recognition, None, None, None, False, "N/A", ()),
        )
        return {
            "model_version": "4d-t1-t8-3tier-v4",
            "redline_triggered": False,
            "triggered_redlines": [],
            "advisory_score": None,
            "preferred_bonus": 0.0,
            "trust_score": None,
            "raw_weighted_score": None,
            "trust_tier": "N/A",
            "behavioral_evidence_sufficient": False,
            "applicable_weight_sum": 0.0,
            "review_depth_policy": "determined_by_change_impact_only",
            "talent_cultivation": {
                "eligible_for_candidate_committer": False,
                "reason": "冷启动待建档贡献者，尚无足够历史交付样本。",
            },
            "dimensions": {d.dimension: d.to_dict() for d in empty_dims},
        }

    if anti_abuse is None:
        anti_abuse = evaluate_anti_abuse_signals(profile, policy)

    min_n = policy.min_sample_size
    is_authoritative_core = bool(
        profile.role_active
        and profile.community_role in ("maintainer", "committer")
        and not profile.personal_banned
        and not profile.identity_falsified
        and not profile.org_banned
        and not profile.confirmed_malicious_behavior
        and profile.compliance_status not in ("active_violation", "banned_or_revoked")
    )

    # =========================================================================
    # Dimension 1: 身份清晰度 (T1 个人身份 & T2 所属单位)
    # =========================================================================
    t1_1_score: int | None = None
    if profile.real_name_verified is True or profile.verified_external_expert:
        t1_1_score = 100
        t1_1_ev = "具备已核实的个人实名认证或外部知名专家身份（优选项加分）。"
    else:
        t1_1_ev = "未登记平台实名认证记录，优选项记 N/A（不扣分）。"

    t1_2_score: int | None = None
    if profile.participation_nature == "duty_assigned" or (
        profile.role_active and profile.community_role in ("maintainer", "committer", "sig_member", "org_member")
    ):
        t1_2_score = 100
        t1_2_ev = "作为明确岗位职责或正式社区席位参与（优选项加分）。"
    else:
        t1_2_ev = "个人自发参与或未声明委派性质，优选项记 N/A（不扣分）。"

    t1_3_hit = bool(profile.personal_banned or profile.compliance_status == "banned_or_revoked")
    t1_3_ev = "命中个人禁令红线（账号受社区封禁或违规撤销资格）。" if t1_3_hit else "无个人禁令。"

    t1_4_hit = bool(profile.identity_falsified)
    t1_4_ev = "命中身份造假红线（已确认冒用身份、伪造信息或虚报单位）。" if t1_4_hit else "无身份造假记录。"

    t2_org_score: int | None = None
    if profile.affiliation_tier == "lead_org":
        t2_org_score = 100
        t2_org_ev = "已核实所属单位为当前项目主导单位（优选项加分）。"
    elif profile.affiliation_tier == "partner_org":
        t2_org_score = 80
        t2_org_ev = f"已核实所属单位为项目合作单位（{profile.affiliation_type or 'partner'}，优选项加分）。"
    else:
        t2_org_ev = "未绑定主导/合作单位身份，优选项记 N/A（不扣分）。"

    t2_3_hit = bool(profile.org_banned)
    t2_3_ev = "命中单位禁令红线（所属单位被社区明确禁止参与）。" if t2_3_hit else "无单位禁令。"

    d1_subs = (
        SubMetricScore("T1.1_personal_real_name", "T1", "preferred", t1_1_score, _tier_label(t1_1_score), t1_1_ev),
        SubMetricScore("T1.2_participation_nature", "T1", "preferred", t1_2_score, _tier_label(t1_2_score), t1_2_ev),
        SubMetricScore(
            "T1.3_personal_ban",
            "T1",
            "redline",
            0 if t1_3_hit else None,
            _tier_label(0 if t1_3_hit else None, redline=t1_3_hit),
            t1_3_ev,
            triggered_redline=t1_3_hit,
        ),
        SubMetricScore(
            "T1.4_identity_fraud",
            "T1",
            "redline",
            0 if t1_4_hit else None,
            _tier_label(0 if t1_4_hit else None, redline=t1_4_hit),
            t1_4_ev,
            triggered_redline=t1_4_hit,
        ),
        SubMetricScore("T2.1_org_identity", "T2", "preferred", t2_org_score, _tier_label(t2_org_score), t2_org_ev),
        SubMetricScore("T2.2_org_relationship", "T2", "preferred", t2_org_score, _tier_label(t2_org_score), t2_org_ev),
        SubMetricScore(
            "T2.3_org_ban",
            "T2",
            "redline",
            0 if t2_3_hit else None,
            _tier_label(0 if t2_3_hit else None, redline=t2_3_hit),
            t2_3_ev,
            triggered_redline=t2_3_hit,
        ),
    )
    d1 = _build_dimension("D1_identity_clarity", "身份清晰度", policy.weight_d1_identity_clarity, d1_subs)

    # =========================================================================
    # Dimension 3: 交付质量 (T6 交付可靠性 — PR + Issue 双轨，不设红线)
    # Computed before T5.1 so valid delivery rate guards T5.1 preferred volume bonus.
    # =========================================================================
    pr_comp_score: int | None = None
    pr_rate_val: float | None = None
    closed_prs = profile.closed_prs_total or 0
    merged_prs = profile.merged_prs_count
    if closed_prs < min_n or (merged_prs is None and profile.pr_completion_rate_decayed is None):
        pr_comp_ev = f"历史已结项且有合入统计的 PR 不足 {min_n} 个（当前已结项={closed_prs}），记 N/A。"
    else:
        pr_rate_val, rate_mode = _select_rate(
            decayed_rate=profile.pr_completion_rate_decayed,
            profile_half_life=profile.decay_half_life_days_used,
            policy_half_life=policy.time_decay_half_life_days,
            numerator=merged_prs,
            denominator=closed_prs,
            metric_label="T6.1.pr_completion",
        )
        if pr_rate_val is None:
            pr_comp_ev = "缺少合入分子计数，记 N/A。"
        else:
            if pr_rate_val >= 0.80:
                pr_comp_score = 100
            elif pr_rate_val >= 0.50:
                pr_comp_score = 60
            else:
                pr_comp_score = 20
            m_disp = str(merged_prs) if merged_prs is not None else "预聚合"
            pr_comp_ev = f"历史已结项 PR {closed_prs} 个（合入 {m_disp} 个），{rate_mode}达成率 {pr_rate_val * 100:.1f}%。"

    iss_val_score: int | None = None
    iss_rate_val: float | None = None
    decided_iss = profile.decided_issues_count or 0
    valid_iss = profile.valid_issues_count
    rej_iss = profile.rejected_or_throttled_issues_count
    if decided_iss < min_n or (valid_iss is None and profile.issue_validity_rate_decayed is None):
        iss_val_ev = f"已有明确有效/驳回结论的历史关闭 Issue 不足 {min_n} 个（当前={decided_iss}），记 N/A。"
    else:
        iss_rate_val, irate_mode = _select_rate(
            decayed_rate=profile.issue_validity_rate_decayed,
            profile_half_life=profile.decay_half_life_days_used,
            policy_half_life=policy.time_decay_half_life_days,
            numerator=valid_iss,
            denominator=decided_iss,
            metric_label="T6.1.issue_validity",
        )
        if iss_rate_val is None:
            iss_val_ev = "缺少有效 Issue 计数，记 N/A。"
        else:
            if iss_rate_val >= 0.80:
                iss_val_score = 100
            elif iss_rate_val >= 0.50:
                iss_val_score = 60
            else:
                iss_val_score = 20
            iss_val_ev = (
                f"已有明确结论的关闭 Issue {decided_iss} 个（有效 {valid_iss if valid_iss is not None else '-'} 个，"
                f"驳回/冗余占CI/限流 {rej_iss if rej_iss is not None else '-'} 个），{irate_mode}有效率 {iss_rate_val * 100:.1f}%。"
            )

    t6_1_parts = [sc for sc in (pr_comp_score, iss_val_score) if sc is not None]
    t6_1_score: int | None = round(sum(t6_1_parts) / len(t6_1_parts)) if t6_1_parts else None
    t6_1_ev = f"{pr_comp_ev} {iss_val_ev}".strip()

    t6_2_score: int | None = None
    if profile.first_pass_ci_rate is None:
        t6_2_ev = "暂无历史首次测试通过率统计，记 N/A。"
    else:
        if profile.first_pass_ci_rate >= 0.80:
            t6_2_score = 100
        elif profile.first_pass_ci_rate >= 0.50:
            t6_2_score = 60
        else:
            t6_2_score = 20
        t6_2_ev = f"历史 PR 首次测试通过率 {profile.first_pass_ci_rate * 100:.1f}%。"

    t6_3_score: int | None = None
    if profile.review_rework_rate is None:
        t6_3_ev = "暂无评审缺陷返工统计，记 N/A。"
    else:
        if profile.review_rework_rate <= 0.20:
            t6_3_score = 100
        elif profile.review_rework_rate <= 0.50:
            t6_3_score = 60
        else:
            t6_3_score = 20
        t6_3_ev = f"历史评审因缺陷返工比例 {profile.review_rework_rate * 100:.1f}%。"

    t6_4_score: int | None = None
    merged_for_reg = merged_prs or 0
    if merged_for_reg < min_n or (
        profile.attributed_regressions_resolved == 0 and profile.attributed_regressions_unresolved == 0
    ):
        t6_4_ev = "已合入 PR 不足或无已确认归因的交付后缺陷记录，记 N/A。"
    elif profile.attributed_regressions_unresolved > 0:
        t6_4_score = 20
        t6_4_ev = f"存在 {profile.attributed_regressions_unresolved} 项归因于历史交付且仍未解决的缺陷/回归。"
    else:
        t6_4_score = 60
        t6_4_ev = f"历史曾有 {profile.attributed_regressions_resolved} 项交付后归因问题，均已修复或回滚。"

    d3_subs = (
        SubMetricScore("T6.1_delivery_achievement", "T6", "advisory", t6_1_score, _tier_label(t6_1_score), t6_1_ev),
        SubMetricScore("T6.1a_pr_completion", "T6", "advisory", pr_comp_score, _tier_label(pr_comp_score), pr_comp_ev),
        SubMetricScore("T6.1b_issue_validity", "T6", "advisory", iss_val_score, _tier_label(iss_val_score), iss_val_ev),
        SubMetricScore("T6.2_first_pass_test", "T6", "advisory", t6_2_score, _tier_label(t6_2_score), t6_2_ev),
        SubMetricScore("T6.3_review_rework", "T6", "advisory", t6_3_score, _tier_label(t6_3_score), t6_3_ev),
        SubMetricScore("T6.4_post_delivery_defects", "T6", "advisory", t6_4_score, _tier_label(t6_4_score), t6_4_ev),
    )
    # Exclude T6.1 rollup duplicate when averaging D3 so T6.1a/T6.1b/T6.2/T6.3/T6.4 weight evenly
    d3_calc_subs = (d3_subs[1], d3_subs[2], d3_subs[3], d3_subs[4], d3_subs[5])
    d3_core = _build_dimension("D3_delivery_quality", "交付质量", policy.weight_d3_delivery_quality, d3_calc_subs)
    d3 = DimensionScore(
        dimension=d3_core.dimension,
        label=d3_core.label,
        weight=d3_core.weight,
        score=d3_core.score,
        advisory_score=d3_core.advisory_score,
        preferred_score=d3_core.preferred_score,
        redline_triggered=False,
        tier=d3_core.tier,
        sub_metrics=d3_subs,
    )

    # =========================================================================
    # Dimension 2: 参与态度 (T3 响应跟进, T4 诚信守规, T5 社区投入)
    # =========================================================================
    act_n = profile.actionable_review_items_count or 0
    t3_1_score: int | None = None
    re_score: int | None = None
    if act_n < min_n:
        t3_1_ev = f"需要回应的评审/补证评论为 {act_n} 条（少于 {min_n}），记 N/A。"
        re_ev = t3_1_ev
    else:
        med_wd = profile.median_response_workdays
        if med_wd is None:
            t3_1_ev = "缺少工作日响应时长统计，记 N/A。"
        else:
            if med_wd <= 7.0:
                t3_1_score = 100
            elif med_wd <= 14.0:
                t3_1_score = 60
            else:
                t3_1_score = 20
            t3_1_ev = f"需回应事项 {act_n} 条，首次实质回应中位耗时 {med_wd:.1f} 个自然工作日。"

        if profile.effective_responses_count is None:
            re_ev = "缺少实质对题回应计数，记 N/A。"
        else:
            eff_rate = min(1.0, profile.effective_responses_count / act_n)
            re_score = 100 if eff_rate >= 0.80 else (60 if eff_rate >= 0.50 else 20)
            re_ev = f"需回应评论 {act_n} 条中实质响应 {profile.effective_responses_count} 条（{eff_rate * 100:.1f}%）。"

    foll_req = profile.followup_required_items_count or 0
    fc_score: int | None = None
    if foll_req < min_n or profile.followup_completed_items_count is None:
        fc_ev = f"需持续跟进落实事项为 {foll_req} 个（少于 {min_n}），记 N/A。"
    else:
        fc_rate = min(1.0, profile.followup_completed_items_count / foll_req)
        fc_score = 100 if fc_rate >= 0.80 else (60 if fc_rate >= 0.50 else 20)
        fc_ev = f"需持续跟进事项 {foll_req} 个，交代并闭环落实 {profile.followup_completed_items_count} 个（{fc_rate * 100:.1f}%）。"

    t3_2_parts = [sc for sc in (re_score, fc_score) if sc is not None]
    t3_2_score: int | None = round(sum(t3_2_parts) / len(t3_2_parts)) if t3_2_parts else None
    t3_2_ev = f"{re_ev} {fc_ev}".strip()

    # T4 诚信守规
    decl_n = profile.verifiable_declarations_count or 0
    incons_n = profile.inconsistent_declarations_count or 0
    t4_1_score: int | None = None
    if decl_n == 0:
        t4_1_ev = "无可核验的验证/披露声明记录，记 N/A。"
    elif incons_n > 0:
        t4_1_score = 20
        t4_1_ev = f"核验 {decl_n} 项陈述声明，发现 {incons_n} 项与日志/代码事实不符。"
    else:
        t4_1_score = 100
        t4_1_ev = f"核验 {decl_n} 项陈述声明，全部与事实一致。"

    t4_2_score: int | None = None
    if profile.compliance_status == "violation_resolved":
        t4_2_score = 60
        t4_2_ev = "历史曾有开发规范或配额提醒，均已纠正。"
    else:
        t4_2_ev = "未发现一般开发规范违纪记录，记 N/A（不虚抬总分）。"

    t4_3_score: int | None = 100 if profile.cla_dco_signed is True else None
    t4_3_ev = "已签署 CLA/DCO 并遵守社区协作文化（优选项加分）。" if t4_3_score == 100 else "未传入独立文化遵守加分标记，记 N/A（不扣分）。"

    compound_machine_abuse = bool(not is_authoritative_core and anti_abuse["risk_level"] == "critical")
    t4_4_hit = bool(
        profile.confirmed_malicious_behavior
        or profile.compliance_status == "active_violation"
        or compound_machine_abuse
    )
    if t4_4_hit:
        mal_reasons: list[str] = []
        if profile.confirmed_malicious_behavior:
            mal_reasons.append("已确认存在编造报告/验证结果或恶意破坏行为")
        if profile.compliance_status == "active_violation":
            notes_str = "；".join(profile.violation_notes[:3]) if profile.violation_notes else "存在未纠正恶意/限流违规"
            mal_reasons.append(notes_str)
        if compound_machine_abuse:
            mal_reasons.append(f"命中复合型机器刷单/滥用门禁特征（{', '.join(anti_abuse['critical_codes'])}）")
        t4_4_ev = "命中恶意行为红线：" + "；".join(mal_reasons) + "。"
    else:
        t4_4_ev = "无已确认恶意行为。"

    # T5 社区投入 (优选项 — 具备加分，不具备记 N/A 绝不扣分)
    valid_deliveries = (merged_prs or 0) + (valid_iss or 0)
    quality_ok_for_volume = (d3.advisory_score is None) or (d3.advisory_score >= 60.0)
    t5_1_score: int | None = None
    if quality_ok_for_volume and valid_deliveries >= 15:
        t5_1_score = 100
        t5_1_ev = f"累计有效交付 {valid_deliveries} 项，规模突出（优选项加分）。"
    elif quality_ok_for_volume and valid_deliveries >= 5:
        t5_1_score = 80
        t5_1_ev = f"累计有效交付 {valid_deliveries} 项（优选项加分）。"
    else:
        t5_1_ev = "有效交付数量未达优选加分线或交付率偏低，优选项记 N/A（不扣分）。"

    t5_2_score: int | None = None
    if (profile.active_months_count or 0) >= 6:
        t5_2_score = 100
        t5_2_ev = f"跨 {profile.active_months_count} 个月长期持续参与社区贡献（优选项加分）。"
    elif (profile.active_months_count or 0) >= 3:
        t5_2_score = 80
        t5_2_ev = f"跨 {profile.active_months_count} 个月稳定参与（优选项加分）。"
    else:
        t5_2_ev = "暂无多周期持续活跃统计，优选项记 N/A（不扣分）。"

    help_acc = profile.peer_help_accepted_count or 0
    t5_3_score: int | None = None
    if help_acc >= 2 and profile.peer_help_multi_thread_multi_week:
        t5_3_score = 100
        t5_3_ev = f"跨多线程跨多周主动提供实质互助 {help_acc} 次（优选项加分）。"
    elif help_acc >= 1:
        t5_3_score = 80
        t5_3_ev = f"主动在他人事项中提供实质互助 {help_acc} 次（优选项加分）。"
    else:
        t5_3_ev = "暂无被确认的社区互助记录，优选项记 N/A（不扣分）。"

    t5_4_score: int | None = None
    if profile.activity_highest_depth in ("produced_outcome", "organized_or_mentored") or (profile.activity_types_count or 0) >= 3:
        t5_4_score = 100
        t5_4_ev = f"深度参与社区活动（类型数={profile.activity_types_count or 1}，最高投入={profile.activity_highest_depth or 'multi'}，优选项加分）。"
    elif profile.activity_highest_depth == "participated" or (profile.activity_types_count or 0) >= 1:
        t5_4_score = 80
        t5_4_ev = f"参与 {profile.activity_types_count or 1} 类社区活动（优选项加分）。"
    else:
        t5_4_ev = "暂无已绑定的代码仓外社区活动记录，优选项记 N/A（不扣分）。"

    d2_subs = (
        SubMetricScore("T3.1_response_timeliness", "T3", "advisory", t3_1_score, _tier_label(t3_1_score), t3_1_ev),
        SubMetricScore("T3.2_followup_execution", "T3", "advisory", t3_2_score, _tier_label(t3_2_score), t3_2_ev),
        SubMetricScore("T4.1_statement_truthfulness", "T4", "advisory", t4_1_score, _tier_label(t4_1_score), t4_1_ev),
        SubMetricScore("T4.2_dev_norm_compliance", "T4", "advisory", t4_2_score, _tier_label(t4_2_score), t4_2_ev),
        SubMetricScore("T4.3_culture_compliance", "T4", "preferred", t4_3_score, _tier_label(t4_3_score), t4_3_ev),
        SubMetricScore(
            "T4.4_malicious_behavior",
            "T4",
            "redline",
            0 if t4_4_hit else None,
            _tier_label(0 if t4_4_hit else None, redline=t4_4_hit),
            t4_4_ev,
            triggered_redline=t4_4_hit,
        ),
        SubMetricScore("T5.1_delivery_volume", "T5", "preferred", t5_1_score, _tier_label(t5_1_score), t5_1_ev),
        SubMetricScore("T5.2_participation_continuity", "T5", "preferred", t5_2_score, _tier_label(t5_2_score), t5_2_ev),
        SubMetricScore("T5.3_peer_help", "T5", "preferred", t5_3_score, _tier_label(t5_3_score), t5_3_ev),
        SubMetricScore("T5.4_activity_engagement", "T5", "preferred", t5_4_score, _tier_label(t5_4_score), t5_4_ev),
    )
    d2 = _build_dimension("D2_participation_attitude", "参与态度", policy.weight_d2_participation_attitude, d2_subs)

    # =========================================================================
    # Dimension 4: 社区认可度 (T7 正式评价 & T8 成员反馈 — 不设红线)
    # =========================================================================
    t7_1_score: int | None = None
    if profile.role_active and profile.community_role in ("maintainer", "committer"):
        t7_1_score = 100
        t7_1_ev = f"持有本仓正式授予的核心社区席位：{profile.community_role}（优选项加分）。"
    elif (profile.role_active and profile.community_role in ("sig_member", "org_member", "other_repo_role")) or profile.verified_external_expert:
        t7_1_score = 80
        seat_desc = "外部知名技术专家" if profile.verified_external_expert else profile.community_role
        t7_1_ev = f"持有社区授予席位或专家认证：{seat_desc}（优选项加分）。"
    else:
        t7_1_ev = "无社区正式授予席位，优选项记 N/A（不扣分）。"

    t7_2_score: int | None = 100 if (profile.community_honors_count or 0) > 0 else None
    t7_2_ev = f"获得 {profile.community_honors_count} 项社区荣誉/奖项（优选项加分）。" if t7_2_score == 100 else "暂无社区荣誉记录，优选项记 N/A（不扣分）。"

    t7_3_score: int | None = None
    if profile.formal_sanctions_count > 0:
        t7_3_score = 20
        t7_3_ev = f"存在 {profile.formal_sanctions_count} 次社区正式处分记录（通过建议项调低优先级）。"
    else:
        t7_3_ev = "无社区正式处分记录，记 N/A。"

    pos_fb = profile.positive_delivery_feedback_count or 0
    neg_fb = profile.negative_delivery_feedback_count or 0
    t8_1_score: int | None = None
    if (pos_fb + neg_fb) < min_n:
        t8_1_ev = f"明确成员交付评价反馈不足 {min_n} 条，记 N/A。"
    else:
        fb_rate = pos_fb / (pos_fb + neg_fb)
        t8_1_score = 100 if fb_rate >= 0.80 else (60 if fb_rate >= 0.50 else 20)
        t8_1_ev = f"收到成员交付评价 {pos_fb + neg_fb} 条（正向肯定 {pos_fb} 条，占比 {fb_rate * 100:.1f}%）。"

    help_n = profile.peer_help_comments_count or 0
    t8_2_score: int | None = None
    if help_n < min_n:
        t8_2_ev = f"他人事项互助反馈样本为 {help_n} 条（少于 {min_n}），记 N/A。"
    else:
        hrate = min(1.0, help_acc / help_n)
        t8_2_score = 100 if hrate >= 0.80 else (60 if hrate >= 0.50 else 20)
        t8_2_ev = f"提供互助 {help_n} 条，获正向采纳/致谢 {help_acc} 次（{hrate * 100:.1f}%）。"

    d4_subs = (
        SubMetricScore("T7.1_community_seat", "T7", "preferred", t7_1_score, _tier_label(t7_1_score), t7_1_ev),
        SubMetricScore("T7.2_community_honor", "T7", "preferred", t7_2_score, _tier_label(t7_2_score), t7_2_ev),
        SubMetricScore("T7.3_formal_sanction", "T7", "advisory", t7_3_score, _tier_label(t7_3_score), t7_3_ev),
        SubMetricScore("T8.1_delivery_feedback", "T8", "advisory", t8_1_score, _tier_label(t8_1_score), t8_1_ev),
        SubMetricScore("T8.2_help_feedback", "T8", "advisory", t8_2_score, _tier_label(t8_2_score), t8_2_ev),
    )
    d4 = _build_dimension("D4_community_recognition", "社区认可度", policy.weight_d4_community_recognition, d4_subs)

    # =========================================================================
    # 3-Tier Synthesis (红线拦截 -> 建议项基础分 -> 优选项加分) + 高潜长期培养评估
    # =========================================================================
    all_dims = (d1, d2, d3, d4)
    triggered_redlines = [
        {"dimension": d.dimension, "dimension_label": d.label, "code": s.name, "indicator": s.indicator, "evidence": s.evidence}
        for d in all_dims
        for s in d.sub_metrics
        if s.triggered_redline
    ]
    redline_triggered = len(triggered_redlines) > 0

    evaluable_adv_dims = [d for d in all_dims if d.advisory_score is not None]
    adv_weight_sum = sum(d.weight for d in evaluable_adv_dims)
    advisory_score = (
        sum((d.advisory_score or 0.0) * d.weight for d in evaluable_adv_dims) / adv_weight_sum
        if adv_weight_sum > 0
        else None
    )

    # Anti-shell-queueing invariant: positive declaration consistency alone without >= min_n closed history
    # does not fabricate behavioral score, whereas verified negative integrity (T4.1==20, T4.2, T7.3) ALWAYS takes effect immediately!
    has_closed_history = ((profile.closed_prs_total or 0) + (profile.decided_issues_count or 0)) >= min_n
    t4_qualifies_behavior = (t4_2_score is not None) or (t4_1_score == 20) or (t4_1_score is not None and has_closed_history)
    other_advisory_present = any(
        sc is not None for sc in (t3_1_score, t3_2_score, t6_1_score, t6_2_score, t6_3_score, t6_4_score, t7_3_score, t8_1_score, t8_2_score)
    )
    behavioral_sufficient = other_advisory_present or t4_qualifies_behavior

    observed_pref_scores = [
        float(s.score)
        for d in all_dims
        for s in d.sub_metrics
        if s.level == "preferred" and s.score is not None
    ]
    if observed_pref_scores and not redline_triggered and advisory_score is not None and advisory_score >= policy.trust_defer_threshold:
        pref_ratio = sum(observed_pref_scores) / (len(observed_pref_scores) * 100.0)
        preferred_bonus = round(min(policy.max_preferred_bonus, pref_ratio * min(policy.max_preferred_bonus, len(observed_pref_scores) * 2.5)), 2)
    else:
        preferred_bonus = 0.0

    if redline_triggered:
        # Positive表现不能抵消红线! Keep diagnostic advisory_score separate, lock effective trust_tier to redline.
        trust_score: float | None = round(advisory_score, 2) if (advisory_score is not None and behavioral_sufficient) else 0.0
        trust_tier = "redline"
    elif advisory_score is not None and behavioral_sufficient:
        trust_score = round(min(100.0, advisory_score + preferred_bonus), 2)
        trust_tier = _tier_label(trust_score)
    else:
        trust_score = None
        trust_tier = "N/A"

    evaluable_all = [d for d in all_dims if d.score is not None]
    all_weight_sum = sum(d.weight for d in evaluable_all)
    raw_weighted = (
        sum((d.score or 0.0) * d.weight for d in evaluable_all) / all_weight_sum
        if all_weight_sum > 0
        else None
    )

    # Use Case 5: High-potential contributor talent cultivation evaluation (Contributor -> Candidate Committer)
    is_external_candidate = profile.community_role not in ("maintainer", "committer")
    t3_ok = (d2.advisory_score is None) or (d2.advisory_score >= 60.0)
    t6_strong = (d3.advisory_score is not None) and (d3.advisory_score >= 80.0)
    sustained_volume = (merged_prs or 0) >= policy.cultivation_min_merged_prs
    eligible_cultivation = bool(
        is_external_candidate
        and not redline_triggered
        and anti_abuse["risk_level"] == "none"
        and t6_strong
        and t3_ok
        and sustained_volume
    )
    if eligible_cultivation:
        cultivation_reason = (
            f"外部贡献者已稳定合入 {merged_prs} 项 PR，交付质量优秀（D3={d3.advisory_score:.1f}）且零刷单/违规信号，"
            "建议 SIG Maintainer 重点关注并评估纳入观察期候补 Committer（candidate_committers）长期培养。"
        )
    elif not is_external_candidate:
        cultivation_reason = f"当前已担任社区核心席位（{profile.community_role}），无需重复提名候补培养。"
    else:
        cultivation_reason = "暂未达到候补 Committer 提名阈值（需零红线/零异常信号、合入 PR >= 10 且交付质量 >= 80）。"

    return {
        "model_version": "4d-t1-t8-3tier-v4",
        "redline_triggered": redline_triggered,
        "triggered_redlines": triggered_redlines,
        "advisory_score": round(advisory_score, 2) if advisory_score is not None else None,
        "preferred_bonus": preferred_bonus,
        "trust_score": trust_score,
        "raw_weighted_score": round(raw_weighted, 2) if raw_weighted is not None else None,
        "trust_tier": trust_tier,
        "behavioral_evidence_sufficient": behavioral_sufficient,
        "applicable_weight_sum": round(adv_weight_sum, 4),
        "review_depth_policy": "determined_by_change_impact_only",
        "talent_cultivation": {
            "eligible_for_candidate_committer": eligible_cultivation,
            "reason": cultivation_reason,
        },
        "dimensions": {d.dimension: d.to_dict() for d in all_dims},
    }


def evaluate_admission_verdict(
    *,
    work_item: WorkItem,
    profile: ContributorProfile | None,
    trust_result: dict[str, Any],
    anti_abuse: dict[str, Any],
    policy: TrustGatePolicy,
    author_evidence_complete: bool = True,
    snapshot_fresh: bool | None = None,
    llm_cues: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Produce deterministic 3-tier verdict (`intercept` | `defer` | `admit`), Compile gate recommendation,
    static-check remediation flywheel credit, talent cultivation hint, and Maintainer queue digest."""
    trust_score: float | None = trust_result["trust_score"]
    advisory_score: float | None = trust_result["advisory_score"]
    beh_sufficient: bool = trust_result["behavioral_evidence_sufficient"]
    redline_triggered: bool = trust_result["redline_triggered"]
    triggered_redlines: list[dict[str, Any]] = trust_result["triggered_redlines"]

    d1_pref = trust_result["dimensions"]["D1_identity_clarity"]["preferred_score"]
    d4_pref = trust_result["dimensions"]["D4_community_recognition"]["preferred_score"]
    d2_subs = {m["name"]: m["score"] for m in trust_result["dimensions"]["D2_participation_attitude"]["sub_metrics"]}
    t3_scores = [sc for sc in (d2_subs.get("T3.1_response_timeliness"), d2_subs.get("T3.2_followup_execution")) if sc is not None]
    t3_score: float | None = (sum(t3_scores) / len(t3_scores)) if t3_scores else None
    sc: StaticCheckContext = work_item.static_check

    is_authoritative_core = bool(
        profile is not None
        and profile.role_active
        and profile.community_role in ("maintainer", "committer")
        and not redline_triggered
    )
    is_verified_expert = bool(
        profile is not None
        and profile.verified_external_expert
        and not redline_triggered
    )

    verified_remediation = sc.is_verified_remediation()
    contradictory_remediation_claim = (sc.status == "remediated_pass" and not verified_remediation)

    reasons: list[str] = []
    static_check_credit_applied = False

    # 1. Hard INTERCEPT: strictly and exclusively governed by the 4 Redlines (T1.3, T1.4, T2.3, T4.4).
    #    Positive delivery/recognition scores NEVER offset a triggered redline!
    compound_thief_block = bool(not is_authoritative_core and anti_abuse["risk_level"] == "critical")
    if redline_triggered or compound_thief_block:
        verdict = "intercept"
        queue_priority = "rejected_at_gate"
        compile_gate = "block_compile"
        archetype = "suspected_points_farmer" if compound_thief_block else "redline_restricted_account"
        for rl in triggered_redlines:
            reasons.append(f"触及可信画像红线 {rl['code']}（{rl['evidence']}）")
        if compound_thief_block and not any(rl["code"] == "T4.4_malicious_behavior" for rl in triggered_redlines):
            reasons.append(
                f"命中复合型机器刷单红线特征（危急信号：{', '.join(anti_abuse['critical_codes'])}）"
            )
    else:
        # 2. DEFER: governed by advisory items (T3/T4/T6/T7.3/T8) & elevated abuse warnings — never blocks outright, adjusts queue order!
        eval_score = advisory_score if advisory_score is not None else trust_score
        low_trust_flag = beh_sufficient and eval_score is not None and eval_score < policy.trust_defer_threshold
        elevated_abuse_flag = (
            anti_abuse["risk_level"] == "elevated"
            or (
                is_authoritative_core
                and anti_abuse["risk_level"] == "critical"
                and "S4_compile_command_abuse" in anti_abuse["critical_codes"]
            )
        )
        unremediated_static_low_collab = (
            sc.status == "failed_pending"
            and t3_score is not None
            and t3_score < 50.0
        )

        needs_defer = low_trust_flag or elevated_abuse_flag or unremediated_static_low_collab

        if (
            needs_defer
            and policy.enable_static_check_credit_flywheel
            and verified_remediation
            and not elevated_abuse_flag
            and anti_abuse["critical_count"] == 0
        ):
            verdict = "admit"
            queue_priority = "normal"
            compile_gate = "standard_queue"
            archetype = "remediated_low_trust_contributor"
            static_check_credit_applied = True
            reasons.append(
                f"日常建议项表现偏低（T={trust_score}），但未触及红线且本次真实修复全部 {sc.findings_resolved}/{sc.findings_total} 项静态检查问题（0 忽略），触发履约加分飞轮恢复常规待审队列"
            )
        elif needs_defer:
            verdict = "defer"
            queue_priority = "lowest_defer"
            compile_gate = "hold_manual_review"
            archetype = "low_trust_deferred_contributor"
            if low_trust_flag:
                reasons.append(f"未触及红线，但建议项历史表现偏低（建议项得分={eval_score:.1f} < {policy.trust_defer_threshold:.0f}），按分级机制调低资源优先级")
            if elevated_abuse_flag:
                reasons.append(f"存在显著异常提交/门禁风险信号（{', '.join(anti_abuse['triggered_codes'])}），需人工把关")
            if unremediated_static_low_collab:
                reasons.append(f"本次静态检查仍未修复且历史响应跟进偏弱（T3={t3_score:.1f}）")
            if contradictory_remediation_claim:
                reasons.append("静态检查声明 remediated_pass 但缺乏完整修复计数证据（零发现/部分修复/含忽略），不予豁免人工把关")
            reasons.append("建议排至评审队列末尾并暂缓自动触发 Compile，交由 Maintainer/Committer 查看画像后决定")
        else:
            # 3. ADMIT: subdivide into expedite vs normal, guarded by freshness & completeness
            verdict = "admit"
            if is_authoritative_core:
                queue_priority = "expedite"
                compile_gate = "prioritize_compile"
                archetype = "core_maintainer_or_committer"
                reasons.append(f"本仓权威在任社区席位（{profile.community_role if profile else 'core'}，T7.1=100），注：高可信仅提队列优先级、不放宽改动本身所需的审核深度")
            elif is_verified_expert and anti_abuse["critical_count"] == 0 and author_evidence_complete:
                queue_priority = "expedite"
                compile_gate = "prioritize_compile"
                archetype = "verified_external_expert"
                reasons.append("经核实的外部知名技术专家提交，未见机器刷单特征，优先交维护者关注")
            elif (
                beh_sufficient
                and trust_score is not None
                and trust_score >= policy.trust_expedite_threshold
                and anti_abuse["critical_count"] == 0
                and author_evidence_complete
            ):
                queue_priority = "expedite"
                compile_gate = "prioritize_compile"
                archetype = "high_trust_contributor"
                reasons.append(
                    f"历史交付质量与参与态度优秀（综合优先级分={trust_score} >= {policy.trust_expedite_threshold:.0f}，含优选项加成 +{trust_result['preferred_bonus']}），快照新鲜完整（注：高可信不放宽审核深度）"
                )
            elif (
                policy.enable_static_check_credit_flywheel
                and verified_remediation
                and (trust_score is not None and trust_score >= policy.trust_static_credit_expedite_threshold)
                and anti_abuse["critical_count"] == 0
                and anti_abuse["warning_count"] == 0
                and author_evidence_complete
            ):
                queue_priority = "expedite"
                compile_gate = "prioritize_compile"
                archetype = "trusted_contributor_with_static_credit"
                static_check_credit_applied = True
                reasons.append(
                    f"历史表现良好（T={trust_score}）且本次真实修复全部 {sc.findings_resolved}/{sc.findings_total} 项静态检查问题，提升评审与 Compile 排队优先级"
                )
            elif not beh_sufficient and d1_pref is None and d4_pref is None:
                queue_priority = "normal"
                compile_gate = "standard_queue"
                archetype = "cold_start_newcomer"
                reasons.append("历史已结项样本不足（冷启动待建档 N/A，缺省优选项不扣分），未触及任何红线，按常规队列公平进入后续内容检查")
            else:
                queue_priority = "normal"
                compile_gate = "standard_queue"
                archetype = "regular_contributor"
                if (
                    beh_sufficient
                    and trust_score is not None
                    and trust_score >= policy.trust_expedite_threshold
                    and not author_evidence_complete
                ):
                    reasons.append(
                        f"历史可信表现较高（T={trust_score}），但画像快照失鲜（fresh={snapshot_fresh}）或历史详情仅抽样未全量覆盖，稳健按常规队列处理"
                    )
                else:
                    reasons.append(
                        f"常规贡献者（T={trust_score if trust_score is not None else 'N/A'}），未触及红线或置后阈值，正常进入待审队列"
                    )
                if contradictory_remediation_claim:
                    reasons.append("静态检查声明 remediated_pass 但修复计数不完整，未授予额外优先级加成")

    skill_feedback_observation: dict[str, Any] = {
        "static_check_status": sc.status,
        "verified_remediation": verified_remediation,
        "skill_id": sc.skill_id,
        "findings_total": sc.findings_total,
        "findings_resolved": sc.findings_resolved,
        "findings_ignored": sc.findings_ignored,
        "high_trust_ignored_bot_signal": bool(
            sc.status == "ignored_all_bot_findings"
            and ((trust_score is not None and trust_score >= 70.0) or is_authoritative_core)
        ),
    }

    kind_cn = "PR" if work_item.kind == "pr" else "Issue"
    verdict_cn = {
        "intercept": "建议拦截（INTERCEPT · 触及红线）",
        "defer": "建议置后评审并暂缓 Compile（DEFER · 调低优先级）",
        "admit": "建议准入（ADMIT · 优先队列）" if queue_priority == "expedite" else "建议准入（ADMIT · 常规队列）",
    }[verdict]
    t_disp = (
        f"红线拦截({', '.join(rl['code'] for rl in triggered_redlines)})"
        if redline_triggered
        else (f"{trust_score:.1f}" if trust_score is not None else "N/A（待建档/不扣分）")
    )

    executive_summary = (
        f"[{verdict_cn}] {work_item.repository} {kind_cn} #{work_item.number}（提交者 @{work_item.author}）："
        f"四维可信画像={t_disp}，反刷单风险={anti_abuse['risk_level']}，"
        f"队列优先级={queue_priority}，门禁建议={compile_gate}。"
        f"核心依据：{'；'.join(reasons)}。"
    )

    d3_subs_map = {m["name"]: m["evidence"] for m in trust_result["dimensions"]["D3_delivery_quality"]["sub_metrics"]}
    maintainer_queue_digest = {
        "contributor_handle": work_item.author,
        "contributor_archetype": archetype,
        "trust_score_display": t_disp,
        "redline_triggered": redline_triggered,
        "review_depth_policy": "高可信不放宽审核深度，看多深仅由改动本身的风险与高危目录决定",
        "talent_cultivation": trust_result["talent_cultivation"],
        "static_check_fulfillment": sc.status,
        "static_check_credit_applied": static_check_credit_applied,
        "historical_delivery_brief": d3_subs_map.get("T6.1a_pr_completion", "暂无历史 PR 交付记录。"),
        "historical_issue_brief": d3_subs_map.get("T6.1b_issue_validity", "暂无历史 Issue 结论记录。"),
        "recommended_maintainer_action": {
            "intercept": "触及可信画像红线，建议在准入口直接拦截退回（不分配评审人与 Compile 算力）。",
            "defer": "未触红线但日常建议项偏低或存异常预警，建议置入评审队列末尾并暂缓自动触发 Compile。",
            "admit": (
                "高可信/已履约提交，建议优先分配 CI 与评审队列排期（审核严格度仍按改动影响面执行，不因高可信减免）。"
                if queue_priority == "expedite"
                else "建议按常规流程进入后续规范检查、检视与标准评审队列。"
            ),
        }[verdict],
    }

    return {
        "verdict": verdict,
        "queue_priority": queue_priority,
        "compile_gate_recommendation": compile_gate,
        "contributor_archetype": archetype,
        "static_check_credit_applied": static_check_credit_applied,
        "decision_reasons": reasons,
        "maintainer_queue_digest": maintainer_queue_digest,
        "skill_feedback_observation": skill_feedback_observation,
        "llm_submission_cues": llm_cues or [],
        "executive_summary": executive_summary,
    }
